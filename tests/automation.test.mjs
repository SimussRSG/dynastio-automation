import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  renderServerState,
  formatUptime,
  SERVER_STATE_VARIABLES,
} from '../src/server-state.mjs';
import {
  parseCronExpression,
  validateCronExpression,
  matchesCron,
  IntervalScheduler,
} from '../src/cron.mjs';
import {
  executeAction,
  executeActionChain,
} from '../src/actions.mjs';
import { AutomationEngine } from '../src/engine.mjs';
import { createAutomationServer } from '../src/server.mjs';

function makeTempFile(prefix = 'dynastio-auto-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    file: path.join(dir, 'macros.json'),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function listenServer(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

async function readReqJson(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

// ============================================================================
// 1. Unit Tests: server-state.mjs
// ============================================================================

test('server-state: renders all 7 required variables with Europe/Moscow timezone', async () => {
  assert.deepEqual(SERVER_STATE_VARIABLES, [
    'label',
    'online',
    'max_players',
    'time',
    'date',
    'uptime',
    'top_player',
  ]);

  // 2026-06-15T12:30:00Z -> Europe/Moscow is UTC+3 => 15:30, 2026-06-15
  const fixedNow = new Date('2026-06-15T12:30:00.000Z');
  const template = '[{label}] {online}/{max_players} | Top: {top_player} | Up: {uptime} | {date} {time}';

  const res = await renderServerState(template, {
    now: fixedNow,
    timezone: 'Europe/Moscow',
    context: {
      label: 'EU-1 Hardcore',
      online: 42,
      max_players: 80,
      uptime: 90060, // 1d 1h 1m
      top_player: 'DragonSlayer',
    },
  });

  assert.equal(res.variables.label, 'EU-1 Hardcore');
  assert.equal(res.variables.online, '42');
  assert.equal(res.variables.max_players, '80');
  assert.equal(res.variables.time, '15:30');
  assert.equal(res.variables.date, '2026-06-15');
  assert.equal(res.variables.uptime, '1d 1h 1m');
  assert.equal(res.variables.top_player, 'DragonSlayer');
  assert.equal(
    res.rendered,
    '[EU-1 Hardcore] 42/80 | Top: DragonSlayer | Up: 1d 1h 1m | 2026-06-15 15:30',
  );
  assert.equal(res.timezone, 'Europe/Moscow');
});

test('server-state: graceful fallback when PLAYER_STATS_URL is unreachable', async () => {
  const res = await renderServerState('{label}: {online}/{max_players} ({top_player})', {
    playerStatsUrl: 'http://127.0.0.1:1',
    timeoutMs: 250,
    defaultLabel: 'FallbackSrv',
    defaultMaxPlayers: 64,
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });

  assert.equal(res.stats_source, 'fallback');
  assert.equal(res.rendered, 'FallbackSrv: 0/64 (None)');
  assert.equal(formatUptime(3660), '1h 01m');
  assert.equal(formatUptime(125), '2m 05s');
});

// ============================================================================
// 2. Unit Tests: cron.mjs
// ============================================================================

test('cron: matches *, */n, ranges a-b, lists a,b, and Sunday as 0 or 7', () => {
  // 2026-06-14 is Sunday (dow=0)
  const sunday1015Utc = new Date('2026-06-14T10:15:00.000Z');
  const monday0930Utc = new Date('2026-06-15T09:30:00.000Z');

  assert.equal(matchesCron('* * * * *', sunday1015Utc, 'UTC'), true);
  assert.equal(matchesCron('*/15 10 * * 7', sunday1015Utc, 'UTC'), true);
  assert.equal(matchesCron('*/15 10 * * 0', sunday1015Utc, 'UTC'), true);
  assert.equal(matchesCron('0,15,30,45 8-12 14 6 *', sunday1015Utc, 'UTC'), true);
  assert.equal(matchesCron('*/10 10 * * *', sunday1015Utc, 'UTC'), false);
  assert.equal(matchesCron('30 9 * * 1-5', monday0930Utc, 'UTC'), true);
  assert.equal(matchesCron('30 9 * * 6-7', monday0930Utc, 'UTC'), false);

  // Timezone check: 10:15 UTC is 13:15 in Europe/Moscow
  assert.equal(matchesCron('15 13 * * 0', sunday1015Utc, 'Europe/Moscow'), true);
  assert.equal(matchesCron('15 10 * * 0', sunday1015Utc, 'Europe/Moscow'), false);

  const parsed = parseCronExpression('5-10/2 * * * *');
  assert.deepEqual([...parsed.minute], [5, 7, 9]);

  assert.equal(validateCronExpression('*/5 * * * *').valid, true);
  assert.equal(validateCronExpression('invalid cron').valid, false);
  assert.equal(validateCronExpression('65 * * * *').valid, false);
  assert.equal(validateCronExpression('*/0 * * * *').valid, false);
});

test('cron: IntervalScheduler deduplicates cron ticks within same minute and triggers intervals', async () => {
  const fired = [];
  const jobs = [
    { id: 'cron-job', enabled: true, trigger: { type: 'cron', expr: '15 13 * * *' } },
    { id: 'interval-job', enabled: true, trigger: { type: 'interval', every_ms: 5000 } },
    { id: 'disabled-job', enabled: false, trigger: { type: 'cron', expr: '* * * * *' } },
  ];

  const scheduler = new IntervalScheduler({
    timezone: 'Europe/Moscow',
    getJobs: () => jobs,
    onTrigger: (job) => {
      fired.push(job.id);
    },
  });

  // 10:15:00Z => 13:15 Moscow
  const t1 = new Date('2026-06-14T10:15:00.000Z');
  const t2 = new Date('2026-06-14T10:15:03.000Z');
  const t3 = new Date('2026-06-14T10:15:06.000Z');

  await scheduler.tick(t1);
  assert.deepEqual(fired, ['cron-job', 'interval-job']);

  // Same minute & only 3s later -> neither fires again
  await scheduler.tick(t2);
  assert.deepEqual(fired, ['cron-job', 'interval-job']);

  // Same minute & 6s later -> only interval-job fires
  await scheduler.tick(t3);
  assert.deepEqual(fired, ['cron-job', 'interval-job', 'interval-job']);
});

// ============================================================================
// 3. Unit Tests: actions.mjs
// ============================================================================

test('actions: executes backup via dynctl CLI mock and respects chain stop-on-error', async () => {
  const calls = [];
  const runtime = {
    dynctlBin: 'dynctl',
    execFileImpl: async (bin, args) => {
      calls.push({ bin, args });
      return { stdout: JSON.stringify({ ok: true, backup_id: 'bkp_001' }), stderr: '' };
    },
    onSysmsg: async (payload) => ({ accepted: true, message: payload.message }),
  };

  const single = await executeAction({ type: 'backup' }, {}, runtime);
  assert.equal(single.ok, true);
  assert.equal(single.delivery, 'dynctl');
  assert.equal(single.output.backup_id, 'bkp_001');
  assert.equal(calls[0].bin, 'dynctl');
  assert.deepEqual(calls[0].args, ['module', 'install', 'backup', '--json']);

  // Chain with failing middle step (webhook without URL) stops early by default
  const chainStop = await executeActionChain(
    [
      { type: 'sysmsg', message: 'Step 1 for {player_name}' },
      { type: 'webhook', content: 'Missing URL' },
      { type: 'backup' },
    ],
    { player_name: 'Knight' },
    runtime,
    { continueOnError: false },
  );
  assert.equal(chainStop.ok, false);
  assert.equal(chainStop.executed_steps, 2);
  assert.equal(chainStop.steps[0].ok, true);
  assert.equal(chainStop.steps[0].message, 'Step 1 for Knight');
  assert.equal(chainStop.steps[1].ok, false);

  // With continueOnError: true, executes all 3 steps
  const chainContinue = await executeActionChain(
    [
      { type: 'sysmsg', message: 'Step 1' },
      { type: 'webhook', content: 'Missing URL' },
      { type: 'backup' },
    ],
    {},
    runtime,
    { continueOnError: true },
  );
  assert.equal(chainContinue.ok, false);
  assert.equal(chainContinue.executed_steps, 3);
  assert.equal(chainContinue.steps[2].ok, true);
});

// ============================================================================
// 4. Integration HTTP Tests with Mock player-stats, license-api, and webhook/game-API
// ============================================================================

test('integration: Free vs Premium gating, live player-stats render, macro run & player_join chain', async (t) => {
  const tmp = makeTempFile();
  t.after(() => tmp.cleanup());

  const received = {
    licenseChecks: [],
    serverStates: [],
    sysmsgs: [],
    webhooks: [],
    backups: [],
  };

  // Mock 1: player-stats server (/api/v1/stats/current)
  const mockStatsServer = http.createServer((req, res) => {
    if (req.url === '/api/v1/stats/current' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        label: 'Dynast RU-1',
        online: 37,
        max_players: 60,
        top_player: 'SimussKing',
        uptime_sec: 7320, // 2h 02m
      }));
      return;
    }
    res.writeHead(404).end();
  });

  // Mock 2: license-api server (/api/v1/licenses/verify)
  const mockLicenseServer = http.createServer(async (req, res) => {
    if (req.url === '/api/v1/licenses/verify' && req.method === 'POST') {
      const body = await readReqJson(req);
      received.licenseChecks.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });

      if (body.key === 'DYN-PRO-VALID-KEY') {
        res.end(JSON.stringify({
          ok: true,
          valid: true,
          edition: 'premium',
          features: ['macros.single', 'macros.unlimited'],
          feature_allowed: true,
          revoked: false,
          expires_at: '2027-01-01T00:00:00.000Z',
        }));
        return;
      }

      res.end(JSON.stringify({
        ok: true,
        valid: false,
        edition: 'free',
        features: ['macros.single'],
        feature_allowed: false,
        revoked: false,
        reason: 'free_edition',
      }));
      return;
    }
    res.writeHead(404).end();
  });

  // Mock 3: Dynast.io Game API + Discord Webhook + Backup Hook receiver
  const mockReceiverServer = http.createServer(async (req, res) => {
    const body = await readReqJson(req);
    if (req.url === '/api/v1/server-state' && req.method === 'POST') {
      received.serverStates.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, updated: true }));
      return;
    }
    if (req.url === '/api/v1/sysmsg' && req.method === 'POST') {
      received.sysmsgs.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, sent: true }));
      return;
    }
    if (req.url === '/webhook' && req.method === 'POST') {
      received.webhooks.push(body);
      res.writeHead(204).end();
      return;
    }
    if (req.url === '/backup-hook' && req.method === 'POST') {
      received.backups.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, snapshot: 'snap_123' }));
      return;
    }
    res.writeHead(404).end();
  });

  const statsUrl = await listenServer(mockStatsServer);
  const licenseUrl = await listenServer(mockLicenseServer);
  const receiverUrl = await listenServer(mockReceiverServer);

  const { server: autoServer, engine } = createAutomationServer({
    dataFile: tmp.file,
    timezone: 'Europe/Moscow',
    playerStatsUrl: statsUrl,
    licenseApiUrl: licenseUrl,
    licenseKey: '', // starts in Free tier by default
    licenseCacheTtlMs: 0,
    dynastioApiUrl: receiverUrl,
    discordWebhookUrl: `${receiverUrl}/webhook`,
    backupHookUrl: `${receiverUrl}/backup-hook`,
  });

  const autoUrl = await listenServer(autoServer);

  t.after(async () => {
    engine.stop();
    await closeServer(autoServer);
    await closeServer(mockStatsServer);
    await closeServer(mockLicenseServer);
    await closeServer(mockReceiverServer);
  });

  // 4.1 Health check
  const healthRes = await fetch(`${autoUrl}/health`);
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), {
    ok: true,
    service: 'dynastio-automation',
    version: '1.0.0',
  });

  // 4.2 Render server_state pulling live stats from mock player-stats
  const renderRes = await fetch(`${autoUrl}/api/v1/server-state/render`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      template: '{label} | Online {online}/{max_players} | Top: {top_player} | Up: {uptime}',
    }),
  });
  assert.equal(renderRes.status, 200);
  const renderJson = await renderRes.json();
  assert.equal(renderJson.ok, true);
  assert.equal(renderJson.stats_source, 'live');
  assert.equal(renderJson.variables.online, '37');
  assert.equal(renderJson.variables.max_players, '60');
  assert.equal(renderJson.variables.top_player, 'SimussKing');
  assert.equal(renderJson.rendered, 'Dynast RU-1 | Online 37/60 | Top: SimussKing | Up: 2h 02m');

  // 4.3 Free tier: rejects multi-step action chain even on 1st macro (HTTP 403 PRO_REQUIRED)
  const freeChainRes = await fetch(`${autoUrl}/api/v1/macros`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Chain Attempt on Free',
      trigger: { type: 'manual' },
      actions: [
        { type: 'sysmsg', message: 'Hello 1' },
        { type: 'webhook', content: 'Hello 2' },
      ],
    }),
  });
  assert.equal(freeChainRes.status, 403);
  const freeChainJson = await freeChainRes.json();
  assert.equal(freeChainJson.ok, false);
  assert.equal(freeChainJson.error, 'PRO_REQUIRED');

  // 4.4 Free tier: allows 1st single-action macro
  const freeFirstRes = await fetch(`${autoUrl}/api/v1/macros`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Live Server State',
      trigger: { type: 'cron', expr: '*/5 * * * *' },
      actions: [
        {
          type: 'server_state',
          template: '{label} [{online}/{max_players}] Top: {top_player}',
        },
      ],
    }),
  });
  assert.equal(freeFirstRes.status, 201);
  const freeFirstJson = await freeFirstRes.json();
  assert.equal(freeFirstJson.ok, true);
  assert.equal(freeFirstJson.edition, 'free');
  const firstMacroId = freeFirstJson.macro.id;

  // 4.5 Free tier: rejects 2nd macro with HTTP 403 PRO_REQUIRED
  const freeSecondRes = await fetch(`${autoUrl}/api/v1/macros`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Second Macro Blocked',
      trigger: { type: 'manual' },
      actions: [{ type: 'sysmsg', message: 'Should fail' }],
    }),
  });
  assert.equal(freeSecondRes.status, 403);
  const freeSecondJson = await freeSecondRes.json();
  assert.equal(freeSecondJson.ok, false);
  assert.equal(freeSecondJson.error, 'PRO_REQUIRED');

  // 4.6 Run 1st macro immediately and verify server_state delivered to mock game API
  const runFirstRes = await fetch(`${autoUrl}/api/v1/macros/${firstMacroId}/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(runFirstRes.status, 200);
  const runFirstJson = await runFirstRes.json();
  assert.equal(runFirstJson.ok, true);
  assert.equal(received.serverStates.length, 1);
  assert.equal(received.serverStates[0].state, 'Dynast RU-1 [37/60] Top: SimussKing');

  // 4.7 Premium tier (with valid License API key): allows 2nd macro WITH multi-step action chain!
  const proChainRes = await fetch(`${autoUrl}/api/v1/macros`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-License-Key': 'DYN-PRO-VALID-KEY',
    },
    body: JSON.stringify({
      name: 'Welcome Player Chain',
      trigger: { type: 'player_join' },
      actions: [
        { type: 'sysmsg', message: 'Welcome, {player_name} ({account_id})!' },
        { type: 'webhook', content: 'Player joined: {player_name} [{account_id}]' },
      ],
    }),
  });
  assert.equal(proChainRes.status, 201);
  const proChainJson = await proChainRes.json();
  assert.equal(proChainJson.ok, true);
  assert.equal(proChainJson.edition, 'premium');
  assert.equal(proChainJson.macro.actions.length, 2);

  // Verify License API was called with feature: "macros.unlimited"
  assert.equal(received.licenseChecks.length >= 1, true);
  assert.equal(received.licenseChecks[0].feature, 'macros.unlimited');
  assert.equal(received.licenseChecks[0].key, 'DYN-PRO-VALID-KEY');

  // 4.8 Trigger player_join event -> executes sysmsg + webhook chain!
  const joinRes = await fetch(`${autoUrl}/api/v1/events/player-join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      player_name: 'Simuss',
      account_id: 'acc_9942',
    }),
  });
  assert.equal(joinRes.status, 200);
  const joinJson = await joinRes.json();
  assert.equal(joinJson.ok, true);
  assert.equal(joinJson.matched, 1);
  assert.equal(joinJson.executions.length, 1);
  assert.equal(joinJson.executions[0].executed_steps, 2);
  assert.equal(received.sysmsgs.length, 1);
  assert.equal(received.sysmsgs[0].message, 'Welcome, Simuss (acc_9942)!');
  assert.equal(received.webhooks.length, 1);
  assert.equal(received.webhooks[0].content, 'Player joined: Simuss [acc_9942]');

  // 4.9 GET /api/v1/macros returns both macros and edition limit info
  const listRes = await fetch(`${autoUrl}/api/v1/macros`, {
    headers: { 'X-License-Key': 'DYN-PRO-VALID-KEY' },
  });
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.equal(listJson.count, 2);
  assert.equal(listJson.edition, 'premium');
  assert.equal(listJson.limits.chains_allowed, true);

  // 4.10 DELETE /api/v1/macros/:id removes macro and persists atomically
  const delRes = await fetch(`${autoUrl}/api/v1/macros/${firstMacroId}`, {
    method: 'DELETE',
  });
  assert.equal(delRes.status, 200);
  const delJson = await delRes.json();
  assert.equal(delJson.ok, true);
  assert.equal(delJson.deleted, true);

  // Verify persistence across new AutomationEngine instance
  const reloadedEngine = new AutomationEngine({ dataFile: tmp.file });
  assert.equal(reloadedEngine.listMacros().length, 1);
  assert.equal(reloadedEngine.listMacros()[0].name, 'Welcome Player Chain');
});
