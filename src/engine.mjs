import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { validateCronExpression, IntervalScheduler } from './cron.mjs';
import { normalizeActions, executeActionChain } from './actions.mjs';
import { DEFAULT_TIMEZONE } from './server-state.mjs';

export const SUPPORTED_TRIGGER_TYPES = Object.freeze([
  'manual',
  'cron',
  'interval',
  'player_join',
]);

const DEFAULT_MAX_HISTORY = 200;

/**
 * Validates and normalizes a macro trigger definition.
 * @param {unknown} triggerInput
 */
export function normalizeTrigger(triggerInput) {
  if (triggerInput === undefined || triggerInput === null) {
    return { type: 'manual' };
  }
  if (typeof triggerInput !== 'object' || Array.isArray(triggerInput)) {
    throw new Error('trigger must be an object');
  }
  const type = typeof triggerInput.type === 'string' ? triggerInput.type.trim() : 'manual';
  if (!SUPPORTED_TRIGGER_TYPES.includes(type)) {
    throw new Error(
      `Unsupported trigger type "${type}". Allowed: ${SUPPORTED_TRIGGER_TYPES.join(', ')}`,
    );
  }

  if (type === 'cron') {
    const expr = typeof triggerInput.expr === 'string' ? triggerInput.expr.trim() : '';
    const check = validateCronExpression(expr);
    if (!check.valid) {
      throw new Error(`Invalid cron trigger: ${check.error}`);
    }
    return { type: 'cron', expr };
  }

  if (type === 'interval') {
    const everyMs = Number(triggerInput.every_ms)
      || (Number(triggerInput.every_sec) * 1000)
      || 0;
    if (!Number.isFinite(everyMs) || everyMs < 1000) {
      throw new Error('Interval trigger requires every_ms >= 1000 (or every_sec >= 1)');
    }
    return { type: 'interval', every_ms: Math.floor(everyMs) };
  }

  if (type === 'player_join') {
    const normalized = { type: 'player_join' };
    if (typeof triggerInput.player_name === 'string' && triggerInput.player_name.trim()) {
      normalized.player_name = triggerInput.player_name.trim();
    }
    if (typeof triggerInput.account_id === 'string' && triggerInput.account_id.trim()) {
      normalized.account_id = triggerInput.account_id.trim();
    }
    return normalized;
  }

  return { type: 'manual' };
}

/**
 * Core macro persistence, scheduler, action runner, event dispatcher, and history log.
 */
export class AutomationEngine {
  /**
   * @param {{
   *   dataFile?: string,
   *   timezone?: string,
   *   schedulerTickMs?: number,
   *   maxHistory?: number,
   *   runtime?: Record<string, unknown>,
   * }} [options]
   */
  constructor(options = {}) {
    this.dataFile = path.resolve(options.dataFile || 'data/macros.json');
    this.timezone = options.timezone || DEFAULT_TIMEZONE;
    this.maxHistory = Number.isFinite(options.maxHistory) && options.maxHistory > 0
      ? options.maxHistory
      : DEFAULT_MAX_HISTORY;
    this.runtime = {
      timezone: this.timezone,
      processStartMs: Date.now(),
      ...(options.runtime || {}),
    };

    /** @type {Array<Record<string, unknown>>} */
    this.macros = [];
    /** @type {Array<Record<string, unknown>>} */
    this.history = [];

    this.loadFromDisk();

    this.scheduler = new IntervalScheduler({
      timezone: this.timezone,
      tickMs: options.schedulerTickMs,
      getJobs: () => this.macros,
      onTrigger: (macro, now) => this.runMacro(String(macro.id), {
        trigger_source: macro.trigger?.type || 'scheduler',
        triggered_at: now.toISOString(),
      }),
    });
  }

  loadFromDisk() {
    if (!fs.existsSync(this.dataFile)) {
      this.macros = [];
      return;
    }
    try {
      const raw = fs.readFileSync(this.dataFile, 'utf8').trim();
      if (!raw) {
        this.macros = [];
        return;
      }
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.macros = parsed;
      } else if (parsed && Array.isArray(parsed.macros)) {
        this.macros = parsed.macros;
      } else {
        this.macros = [];
      }
    } catch {
      this.macros = [];
    }
  }

  /**
   * Atomically persists macros to disk via temp file + rename.
   */
  saveToDisk() {
    const dir = path.dirname(this.dataFile);
    fs.mkdirSync(dir, { recursive: true });
    const tmpFile = `${this.dataFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const payload = JSON.stringify(
      {
        version: 1,
        updated_at: new Date().toISOString(),
        macros: this.macros,
      },
      null,
      2,
    );
    fs.writeFileSync(tmpFile, payload, 'utf8');
    fs.renameSync(tmpFile, this.dataFile);
  }

  listMacros() {
    return this.macros.map((m) => structuredClone(m));
  }

  getMacro(id) {
    const found = this.macros.find((m) => m.id === id);
    return found ? structuredClone(found) : null;
  }

  /**
   * Validates and parses a macro input without persisting it (used before license gating).
   * @param {Record<string, unknown>} input
   */
  prepareMacroInput(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('Macro payload must be a JSON object');
    }
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 120) {
      throw new Error('Macro "name" must be a non-empty string (max 120 chars)');
    }

    const trigger = normalizeTrigger(input.trigger);
    const actionsInput = input.actions !== undefined ? input.actions : input.action;
    const actions = normalizeActions(actionsInput);
    const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
    const continueOnError = Boolean(input.continue_on_error);

    return {
      name,
      trigger,
      actions,
      enabled,
      continue_on_error: continueOnError,
    };
  }

  /**
   * Creates and persists a new macro.
   * @param {Record<string, unknown>} input
   */
  createMacro(input) {
    const prepared = this.prepareMacroInput(input);
    const nowIso = new Date().toISOString();
    const macro = {
      id: `mac_${crypto.randomBytes(8).toString('hex')}`,
      name: prepared.name,
      enabled: prepared.enabled,
      trigger: prepared.trigger,
      actions: prepared.actions,
      continue_on_error: prepared.continue_on_error,
      created_at: nowIso,
      updated_at: nowIso,
      last_run_at: null,
      run_count: 0,
    };

    this.macros.push(macro);
    this.saveToDisk();
    return structuredClone(macro);
  }

  /**
   * Deletes a macro by ID.
   * @param {string} id
   * @returns {boolean}
   */
  deleteMacro(id) {
    const idx = this.macros.findIndex((m) => m.id === id);
    if (idx === -1) return false;
    this.macros.splice(idx, 1);
    this.saveToDisk();
    return true;
  }

  /**
   * Records an execution entry in the bounded history ring buffer.
   * @param {Record<string, unknown>} entry
   */
  recordHistory(entry) {
    this.history.unshift(entry);
    if (this.history.length > this.maxHistory) {
      this.history.length = this.maxHistory;
    }
  }

  getHistory(limit = 50) {
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.min(limit, this.maxHistory) : 50;
    return this.history.slice(0, safeLimit).map((item) => structuredClone(item));
  }

  /**
   * Runs a macro by ID immediately and records execution history.
   * @param {string} id
   * @param {Record<string, unknown>} [context]
   */
  async runMacro(id, context = {}) {
    const macro = this.macros.find((m) => m.id === id);
    if (!macro) {
      return null;
    }

    const startedAt = new Date().toISOString();
    const result = await executeActionChain(
      macro.actions,
      { macro_id: macro.id, macro_name: macro.name, ...context },
      this.runtime,
      { continueOnError: Boolean(macro.continue_on_error) },
    );

    macro.last_run_at = startedAt;
    macro.run_count = Number(macro.run_count || 0) + 1;
    macro.updated_at = new Date().toISOString();
    this.saveToDisk();

    const record = {
      execution_id: `exec_${crypto.randomBytes(6).toString('hex')}`,
      macro_id: macro.id,
      macro_name: macro.name,
      trigger_type: macro.trigger?.type || 'manual',
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      ok: result.ok,
      total_steps: result.total_steps,
      executed_steps: result.executed_steps,
      duration_ms: result.duration_ms,
      steps: result.steps,
    };

    this.recordHistory(record);
    return record;
  }

  /**
   * Dispatches a player_join event to all matching enabled macros.
   * @param {{ player_name: string, account_id: string, [key: string]: unknown }} event
   */
  async dispatchPlayerJoin(event) {
    const playerName = typeof event?.player_name === 'string' ? event.player_name.trim() : '';
    const accountId = typeof event?.account_id === 'string' ? event.account_id.trim() : '';

    const matching = this.macros.filter((macro) => {
      if (macro.enabled === false) return false;
      if (macro.trigger?.type !== 'player_join') return false;
      if (macro.trigger.player_name && macro.trigger.player_name !== playerName) return false;
      if (macro.trigger.account_id && macro.trigger.account_id !== accountId) return false;
      return true;
    });

    const executions = [];
    for (const macro of matching) {
      const execResult = await this.runMacro(String(macro.id), {
        ...event,
        event: 'player_join',
        player_name: playerName,
        account_id: accountId,
      });
      if (execResult) {
        executions.push(execResult);
      }
    }

    return {
      ok: executions.every((e) => e.ok),
      event: 'player_join',
      player_name: playerName,
      account_id: accountId,
      matched: matching.length,
      executions,
    };
  }

  async tick(now = new Date()) {
    return this.scheduler.tick(now);
  }

  start() {
    this.scheduler.start();
  }

  stop() {
    this.scheduler.stop();
  }
}
