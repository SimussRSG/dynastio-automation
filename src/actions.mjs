import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { renderServerState } from './server-state.mjs';

const execFileAsync = promisify(execFile);

export const SUPPORTED_ACTION_TYPES = Object.freeze([
  'server_state',
  'sysmsg',
  'backup',
  'webhook',
]);

const DEFAULT_TIMEOUT_MS = 5000;

/**
 * Replaces `{key}` placeholders in a string with values from context.
 * @param {string} text
 * @param {Record<string, unknown>} context
 * @returns {string}
 */
export function interpolateText(text, context = {}) {
  if (typeof text !== 'string') return '';
  return text.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key) => {
    const val = context[key];
    if (val === undefined || val === null) return match;
    return String(val);
  });
}

/**
 * Recursively interpolates string values inside a JSON-compatible object or array.
 * @param {unknown} value
 * @param {Record<string, unknown>} context
 * @returns {unknown}
 */
function interpolatePayload(value, context) {
  if (typeof value === 'string') {
    return interpolateText(value, context);
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolatePayload(item, context));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = interpolatePayload(v, context);
    }
    return out;
  }
  return value;
}

/**
 * Validates a single action definition.
 * @param {unknown} action
 * @param {number} [index]
 */
export function validateAction(action, index = 0) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) {
    throw new Error(`Action at index ${index} must be an object`);
  }
  const type = action.type;
  if (!SUPPORTED_ACTION_TYPES.includes(type)) {
    throw new Error(
      `Action at index ${index} has unsupported type "${String(type)}". Allowed: ${SUPPORTED_ACTION_TYPES.join(', ')}`,
    );
  }

  if (type === 'server_state' && (typeof action.template !== 'string' || !action.template.trim())) {
    throw new Error(`Action[${index}] (server_state) requires a non-empty "template" string`);
  }

  if (type === 'sysmsg') {
    const msg = action.message ?? action.text;
    if (typeof msg !== 'string' || !msg.trim()) {
      throw new Error(`Action[${index}] (sysmsg) requires a non-empty "message" string`);
    }
  }

  if (type === 'webhook' && action.url !== undefined) {
    if (typeof action.url !== 'string' || !/^https?:\/\//i.test(action.url.trim())) {
      throw new Error(`Action[${index}] (webhook) "url" must be a valid http(s) URL`);
    }
  }
}

/**
 * Normalizes and validates an action array (accepts either `actions: [...]` or single `action: {...}`).
 * @param {unknown} actionsInput
 * @returns {Array<Record<string, unknown>>}
 */
export function normalizeActions(actionsInput) {
  const list = Array.isArray(actionsInput) ? actionsInput : (actionsInput ? [actionsInput] : []);
  if (list.length === 0) {
    throw new Error('Macro must define at least one action');
  }
  for (let i = 0; i < list.length; i += 1) {
    validateAction(list[i], i);
  }
  return list;
}

/**
 * Sends a JSON POST request with timeout & optional bearer token.
 * @param {string} url
 * @param {Record<string, unknown>} payload
 * @param {{ timeoutMs?: number, token?: string, fetchImpl?: typeof fetch }} [options]
 */
async function postJson(url, payload, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const fetchFn = options.fetchImpl || globalThis.fetch;
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }

  const response = await fetchFn(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await response.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }

  if (!response.ok) {
    const err = new Error(`HTTP ${response.status} from ${url}`);
    err.status = response.status;
    err.responseBody = body;
    throw err;
  }

  return { status: response.status, body };
}

/**
 * Executes a single macro action.
 * @param {Record<string, unknown>} action
 * @param {Record<string, unknown>} [context]
 * @param {{
 *   dynastioApiUrl?: string,
 *   dynastioApiToken?: string,
 *   playerStatsUrl?: string,
 *   discordWebhookUrl?: string,
 *   backupHookUrl?: string,
 *   dynctlBin?: string,
 *   timezone?: string,
 *   defaultLabel?: string,
 *   defaultMaxPlayers?: number,
 *   processStartMs?: number,
 *   timeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 *   execFileImpl?: typeof execFileAsync,
 *   onServerState?: (payload: Record<string, unknown>) => Promise<unknown> | unknown,
 *   onSysmsg?: (payload: Record<string, unknown>) => Promise<unknown> | unknown,
 *   onBackup?: (payload: Record<string, unknown>) => Promise<unknown> | unknown,
 * }} [runtime]
 */
export async function executeAction(action, context = {}, runtime = {}) {
  const startedAt = Date.now();
  const timeoutMs = Number.isFinite(runtime.timeoutMs) ? runtime.timeoutMs : DEFAULT_TIMEOUT_MS;

  try {
    if (action.type === 'server_state') {
      const renderedResult = await renderServerState(String(action.template), {
        context: {
          ...(action.context && typeof action.context === 'object' ? action.context : {}),
          ...context,
        },
        playerStatsUrl: runtime.playerStatsUrl,
        timezone: action.timezone || runtime.timezone,
        defaultLabel: runtime.defaultLabel,
        defaultMaxPlayers: runtime.defaultMaxPlayers,
        processStartMs: runtime.processStartMs,
        timeoutMs,
        fetchImpl: runtime.fetchImpl,
      });

      const payload = {
        state: renderedResult.rendered,
        variables: renderedResult.variables,
        stats_source: renderedResult.stats_source,
      };

      let delivery = 'rendered_only';
      let response = null;

      if (typeof runtime.onServerState === 'function') {
        response = await runtime.onServerState(payload);
        delivery = 'callback';
      } else if (runtime.dynastioApiUrl) {
        const baseUrl = runtime.dynastioApiUrl.replace(/\/+$/, '');
        response = await postJson(`${baseUrl}/api/v1/server-state`, payload, {
          timeoutMs,
          token: runtime.dynastioApiToken,
          fetchImpl: runtime.fetchImpl,
        });
        delivery = 'dynastio_api';
      }

      return {
        type: 'server_state',
        ok: true,
        duration_ms: Date.now() - startedAt,
        delivery,
        rendered: renderedResult.rendered,
        variables: renderedResult.variables,
        stats_source: renderedResult.stats_source,
        response,
      };
    }

    if (action.type === 'sysmsg') {
      const rawMessage = String(action.message ?? action.text ?? '');
      const message = interpolateText(rawMessage, context);
      const payload = {
        message,
        channel: typeof action.channel === 'string' ? action.channel : 'global',
        ...(context.player_name ? { player_name: String(context.player_name) } : {}),
        ...(context.account_id ? { account_id: String(context.account_id) } : {}),
      };

      let delivery = 'dry_run';
      let response = null;

      if (typeof runtime.onSysmsg === 'function') {
        response = await runtime.onSysmsg(payload);
        delivery = 'callback';
      } else if (runtime.dynastioApiUrl) {
        const baseUrl = runtime.dynastioApiUrl.replace(/\/+$/, '');
        response = await postJson(`${baseUrl}/api/v1/sysmsg`, payload, {
          timeoutMs,
          token: runtime.dynastioApiToken,
          fetchImpl: runtime.fetchImpl,
        });
        delivery = 'dynastio_api';
      }

      return {
        type: 'sysmsg',
        ok: true,
        duration_ms: Date.now() - startedAt,
        delivery,
        message,
        response,
      };
    }

    if (action.type === 'backup') {
      const payload = {
        target: typeof action.target === 'string' ? action.target : 'default',
        triggered_at: new Date().toISOString(),
        context,
      };

      if (typeof runtime.onBackup === 'function') {
        const response = await runtime.onBackup(payload);
        return {
          type: 'backup',
          ok: true,
          duration_ms: Date.now() - startedAt,
          delivery: 'callback',
          response,
        };
      }

      const hookUrl = (typeof action.hook_url === 'string' && action.hook_url.trim())
        || (runtime.backupHookUrl || '').trim();

      if (hookUrl) {
        const response = await postJson(hookUrl, payload, {
          timeoutMs,
          token: runtime.dynastioApiToken,
          fetchImpl: runtime.fetchImpl,
        });
        return {
          type: 'backup',
          ok: true,
          duration_ms: Date.now() - startedAt,
          delivery: 'backup_hook',
          response,
        };
      }

      const bin = runtime.dynctlBin || 'dynctl';
      const args = Array.isArray(action.args) && action.args.length > 0
        ? action.args.map(String)
        : ['module', 'install', 'backup', '--json'];
      const runner = runtime.execFileImpl || execFileAsync;
      const { stdout, stderr } = await runner(bin, args, {
        timeout: timeoutMs,
        windowsHide: true,
      });

      let parsedStdout = stdout ? stdout.trim() : '';
      try {
        parsedStdout = parsedStdout ? JSON.parse(parsedStdout) : {};
      } catch {
        // Keep plain text output if not valid JSON
      }

      return {
        type: 'backup',
        ok: true,
        duration_ms: Date.now() - startedAt,
        delivery: 'dynctl',
        command: `${bin} ${args.join(' ')}`,
        output: parsedStdout,
        stderr: stderr ? stderr.trim() : '',
      };
    }

    if (action.type === 'webhook') {
      const url = (typeof action.url === 'string' && action.url.trim())
        || (runtime.discordWebhookUrl || '').trim();

      if (!url) {
        throw new Error('Webhook action requires action.url or DISCORD_WEBHOOK_URL');
      }

      let bodyPayload;
      if (action.payload && typeof action.payload === 'object' && !Array.isArray(action.payload)) {
        bodyPayload = interpolatePayload(action.payload, context);
      } else {
        const content = interpolateText(
          String(action.content ?? action.message ?? 'Dynast.io automation notification'),
          context,
        );
        bodyPayload = {
          content,
          ...(action.username ? { username: interpolateText(String(action.username), context) } : {}),
          ...(Array.isArray(action.embeds) ? { embeds: interpolatePayload(action.embeds, context) } : {}),
        };
      }

      const response = await postJson(url, bodyPayload, {
        timeoutMs: Number.isFinite(action.timeout_ms) ? action.timeout_ms : timeoutMs,
        fetchImpl: runtime.fetchImpl,
      });

      return {
        type: 'webhook',
        ok: true,
        duration_ms: Date.now() - startedAt,
        delivery: 'webhook',
        url,
        payload: bodyPayload,
        status: response.status,
      };
    }

    throw new Error(`Unsupported action type: ${String(action.type)}`);
  } catch (err) {
    return {
      type: String(action?.type || 'unknown'),
      ok: false,
      duration_ms: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Executes a sequential chain of actions.
 * Stops on first failure unless `continueOnError` is true.
 * @param {Array<Record<string, unknown>>} actions
 * @param {Record<string, unknown>} [context]
 * @param {Record<string, unknown>} [runtime]
 * @param {{ continueOnError?: boolean }} [options]
 */
export async function executeActionChain(actions, context = {}, runtime = {}, options = {}) {
  const startedAt = Date.now();
  const steps = [];
  let allOk = true;
  const continueOnError = Boolean(options.continueOnError);

  for (let i = 0; i < actions.length; i += 1) {
    const result = await executeAction(actions[i], context, runtime);
    steps.push({ step: i, ...result });
    if (!result.ok) {
      allOk = false;
      if (!continueOnError) {
        break;
      }
    }
  }

  return {
    ok: allOk,
    total_steps: actions.length,
    executed_steps: steps.length,
    duration_ms: Date.now() - startedAt,
    steps,
  };
}
