import http from 'node:http';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { AutomationEngine } from './engine.mjs';
import { LicenseGate } from './license-gate.mjs';
import { DEFAULT_TIMEZONE, renderServerState } from './server-state.mjs';

export const SERVICE_NAME = 'dynastio-automation';
export const SERVICE_VERSION = '1.0.0';
const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

class HttpError extends Error {
  /**
   * @param {number} statusCode
   * @param {string} errorCode
   * @param {string} message
   * @param {Record<string, unknown>} [extra]
   */
  constructor(statusCode, errorCode, message, extra = {}) {
    super(message);
    this.statusCode = statusCode;
    this.errorCode = errorCode;
    this.extra = extra;
  }
}

/**
 * Reads and parses a JSON request body with strict byte limit.
 * @param {http.IncomingMessage} req
 * @param {number} maxBytes
 * @returns {Promise<Record<string, unknown>>}
 */
function readJsonBody(req, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    req.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        req.pause();
        fail(new HttpError(413, 'payload_too_large', `Request body exceeds ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', () => {
      fail(new HttpError(400, 'invalid_request_stream', 'Failed to read request body'));
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new HttpError(400, 'invalid_json', 'Request body must be a JSON object'));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, 'invalid_json', 'Malformed JSON body'));
      }
    });
  });
}

/**
 * Sends a JSON HTTP response with security headers.
 * @param {http.ServerResponse} res
 * @param {number} statusCode
 * @param {Record<string, unknown>} payload
 */
function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * Creates the dynastio-automation HTTP server and wires engine + license gate.
 * @param {{
 *   dataFile?: string,
 *   timezone?: string,
 *   defaultLabel?: string,
 *   defaultMaxPlayers?: number,
 *   playerStatsUrl?: string,
 *   licenseApiUrl?: string,
 *   licenseKey?: string,
 *   deviceId?: string,
 *   licenseCacheTtlMs?: number,
 *   dynastioApiUrl?: string,
 *   dynastioApiToken?: string,
 *   discordWebhookUrl?: string,
 *   backupHookUrl?: string,
 *   dynctlBin?: string,
 *   schedulerTickMs?: number,
 *   timeoutMs?: number,
 *   maxBodyBytes?: number,
 *   fetchImpl?: typeof fetch,
 *   execFileImpl?: Function,
 *   onServerState?: Function,
 *   onSysmsg?: Function,
 *   onBackup?: Function,
 * }} [options]
 */
export function createAutomationServer(options = {}) {
  const timezone = options.timezone || process.env.TIMEZONE || DEFAULT_TIMEZONE;
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? options.timeoutMs
    : (Number(process.env.HTTP_TIMEOUT_MS) || 5000);
  const maxBodyBytes = Number.isFinite(options.maxBodyBytes)
    ? options.maxBodyBytes
    : DEFAULT_MAX_BODY_BYTES;

  const playerStatsUrl = options.playerStatsUrl ?? process.env.PLAYER_STATS_URL ?? '';
  const defaultLabel = options.defaultLabel ?? process.env.SERVER_LABEL ?? 'Dynast.io Main';
  const defaultMaxPlayers = Number.isFinite(options.defaultMaxPlayers)
    ? options.defaultMaxPlayers
    : (Number(process.env.SERVER_MAX_PLAYERS) || 100);
  const processStartMs = Date.now();

  const licenseGate = new LicenseGate({
    licenseApiUrl: options.licenseApiUrl ?? process.env.LICENSE_API_URL ?? '',
    licenseKey: options.licenseKey ?? process.env.LICENSE_KEY ?? '',
    deviceId: options.deviceId ?? process.env.DEVICE_ID ?? 'dynastio-automation',
    cacheTtlMs: options.licenseCacheTtlMs ?? (Number(process.env.LICENSE_CACHE_TTL_MS) || 60000),
    timeoutMs,
    fetchImpl: options.fetchImpl,
  });

  const engine = new AutomationEngine({
    dataFile: options.dataFile ?? process.env.DATA_FILE ?? 'data/macros.json',
    timezone,
    schedulerTickMs: options.schedulerTickMs ?? (Number(process.env.SCHEDULER_TICK_MS) || 15000),
    runtime: {
      timezone,
      defaultLabel,
      defaultMaxPlayers,
      processStartMs,
      playerStatsUrl,
      dynastioApiUrl: options.dynastioApiUrl ?? process.env.DYNASTIO_API_URL ?? '',
      dynastioApiToken: options.dynastioApiToken ?? process.env.DYNASTIO_API_TOKEN ?? '',
      discordWebhookUrl: options.discordWebhookUrl ?? process.env.DISCORD_WEBHOOK_URL ?? '',
      backupHookUrl: options.backupHookUrl ?? process.env.BACKUP_HOOK_URL ?? '',
      dynctlBin: options.dynctlBin ?? process.env.DYNCTL_BIN ?? 'dynctl',
      timeoutMs,
      fetchImpl: options.fetchImpl,
      execFileImpl: options.execFileImpl,
      onServerState: options.onServerState,
      onSysmsg: options.onSysmsg,
      onBackup: options.onBackup,
    },
  });

  const extractLicenseOverride = (req) => {
    const headerKey = req.headers['x-license-key'];
    const headerDevice = req.headers['x-device-id'];
    return {
      licenseKey: typeof headerKey === 'string' && headerKey.trim() ? headerKey.trim() : undefined,
      deviceId: typeof headerDevice === 'string' && headerDevice.trim() ? headerDevice.trim() : undefined,
    };
  };

  const server = http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    let pathname = '/';
    let searchParams = new URLSearchParams();

    try {
      const parsedUrl = new URL(req.url || '/', 'http://localhost');
      pathname = parsedUrl.pathname;
      searchParams = parsedUrl.searchParams;
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid_url', message: 'Malformed request URL' });
      return;
    }

    try {
      // GET /health
      if (pathname === '/health') {
        if (method !== 'GET') {
          throw new HttpError(405, 'method_not_allowed', 'Use GET for /health');
        }
        sendJson(res, 200, {
          ok: true,
          service: SERVICE_NAME,
          version: SERVICE_VERSION,
        });
        return;
      }

      // GET /api/v1/macros & POST /api/v1/macros
      if (pathname === '/api/v1/macros') {
        if (method === 'GET') {
          const override = extractLicenseOverride(req);
          const entitlement = await licenseGate.getEntitlement(override);
          const macros = engine.listMacros();
          sendJson(res, 200, {
            ok: true,
            macros,
            count: macros.length,
            edition: entitlement.edition,
            limits: {
              max_macros: entitlement.max_macros,
              max_actions_per_macro: entitlement.max_actions_per_macro,
              chains_allowed: entitlement.chains_allowed,
              feature: entitlement.feature,
              verified: entitlement.verified,
            },
          });
          return;
        }

        if (method === 'POST') {
          const body = await readJsonBody(req, maxBodyBytes);
          let prepared;
          try {
            prepared = engine.prepareMacroInput(body);
          } catch (err) {
            throw new HttpError(400, 'invalid_input', err instanceof Error ? err.message : 'Invalid macro');
          }

          const override = extractLicenseOverride(req);
          const gate = await licenseGate.checkMacroCreation({
            currentMacroCount: engine.listMacros().length,
            actionsCount: prepared.actions.length,
            licenseKey: override.licenseKey,
            deviceId: override.deviceId,
          });

          if (!gate.allowed) {
            sendJson(res, gate.statusCode || 403, {
              ok: false,
              error: gate.error || 'PRO_REQUIRED',
              message: gate.message,
              edition: gate.entitlement.edition,
              limits: {
                max_macros: gate.entitlement.max_macros,
                max_actions_per_macro: gate.entitlement.max_actions_per_macro,
                chains_allowed: gate.entitlement.chains_allowed,
              },
            });
            return;
          }

          const macro = engine.createMacro(prepared);
          sendJson(res, 201, {
            ok: true,
            macro,
            edition: gate.entitlement.edition,
          });
          return;
        }

        throw new HttpError(405, 'method_not_allowed', 'Use GET or POST for /api/v1/macros');
      }

      // POST /api/v1/macros/:id/run
      const runMatch = /^\/api\/v1\/macros\/([^/]+)\/run$/.exec(pathname);
      if (runMatch) {
        if (method !== 'POST') {
          throw new HttpError(405, 'method_not_allowed', 'Use POST for /api/v1/macros/:id/run');
        }
        const macroId = decodeURIComponent(runMatch[1]);
        const body = await readJsonBody(req, maxBodyBytes);
        const context = body.context && typeof body.context === 'object' ? body.context : body;
        const execution = await engine.runMacro(macroId, context);
        if (!execution) {
          throw new HttpError(404, 'macro_not_found', `Macro "${macroId}" not found`);
        }
        sendJson(res, 200, {
          ok: execution.ok,
          execution,
        });
        return;
      }

      // DELETE /api/v1/macros/:id
      const macroItemMatch = /^\/api\/v1\/macros\/([^/]+)$/.exec(pathname);
      if (macroItemMatch) {
        const macroId = decodeURIComponent(macroItemMatch[1]);
        if (method === 'DELETE') {
          const deleted = engine.deleteMacro(macroId);
          if (!deleted) {
            throw new HttpError(404, 'macro_not_found', `Macro "${macroId}" not found`);
          }
          sendJson(res, 200, {
            ok: true,
            deleted: true,
            id: macroId,
          });
          return;
        }
        if (method === 'GET') {
          const macro = engine.getMacro(macroId);
          if (!macro) {
            throw new HttpError(404, 'macro_not_found', `Macro "${macroId}" not found`);
          }
          sendJson(res, 200, { ok: true, macro });
          return;
        }
        throw new HttpError(405, 'method_not_allowed', 'Use GET or DELETE for /api/v1/macros/:id');
      }

      // POST /api/v1/server-state/render
      if (pathname === '/api/v1/server-state/render') {
        if (method !== 'POST') {
          throw new HttpError(405, 'method_not_allowed', 'Use POST for /api/v1/server-state/render');
        }
        const body = await readJsonBody(req, maxBodyBytes);
        if (typeof body.template !== 'string' || !body.template.length) {
          throw new HttpError(400, 'invalid_input', '"template" must be a non-empty string');
        }
        const context = body.context && typeof body.context === 'object' && !Array.isArray(body.context)
          ? body.context
          : {};
        const result = await renderServerState(body.template, {
          context,
          playerStatsUrl,
          timezone: typeof body.timezone === 'string' ? body.timezone : timezone,
          defaultLabel,
          defaultMaxPlayers,
          processStartMs,
          timeoutMs,
          fetchImpl: options.fetchImpl,
        });
        sendJson(res, 200, {
          ok: true,
          rendered: result.rendered,
          variables: result.variables,
          stats_source: result.stats_source,
          timezone: result.timezone,
        });
        return;
      }

      // POST /api/v1/events/player-join
      if (pathname === '/api/v1/events/player-join') {
        if (method !== 'POST') {
          throw new HttpError(405, 'method_not_allowed', 'Use POST for /api/v1/events/player-join');
        }
        const body = await readJsonBody(req, maxBodyBytes);
        if (typeof body.player_name !== 'string' || !body.player_name.trim()) {
          throw new HttpError(400, 'invalid_input', '"player_name" must be a non-empty string');
        }
        if (typeof body.account_id !== 'string' || !body.account_id.trim()) {
          throw new HttpError(400, 'invalid_input', '"account_id" must be a non-empty string');
        }
        const result = await engine.dispatchPlayerJoin({
          ...body,
          player_name: body.player_name.trim(),
          account_id: body.account_id.trim(),
        });
        sendJson(res, 200, result);
        return;
      }

      // GET /api/v1/history
      if (pathname === '/api/v1/history') {
        if (method !== 'GET') {
          throw new HttpError(405, 'method_not_allowed', 'Use GET for /api/v1/history');
        }
        const limit = Number(searchParams.get('limit')) || 50;
        sendJson(res, 200, {
          ok: true,
          history: engine.getHistory(limit),
        });
        return;
      }

      sendJson(res, 404, {
        ok: false,
        error: 'not_found',
        message: `Route ${method} ${pathname} not found`,
      });
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.statusCode, {
          ok: false,
          error: err.errorCode,
          message: err.message,
          ...err.extra,
        });
        return;
      }
      sendJson(res, 500, {
        ok: false,
        error: 'internal_error',
        message: err instanceof Error ? err.message : 'Unexpected server error',
      });
    }
  });

  return { server, engine, licenseGate };
}

const isDirectEntry = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT) || 3102;
  const { server, engine } = createAutomationServer();

  server.listen(port, host, () => {
    engine.start();
    console.log(`[${SERVICE_NAME}] v${SERVICE_VERSION} listening on http://${host}:${port}`);
  });

  const shutdown = () => {
    engine.stop();
    server.close(() => {
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
