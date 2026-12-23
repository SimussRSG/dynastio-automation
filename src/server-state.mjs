export const DEFAULT_TIMEZONE = 'Europe/Moscow';
export const DEFAULT_TIMEOUT_MS = 4000;

export const SERVER_STATE_VARIABLES = Object.freeze([
  'label',
  'online',
  'max_players',
  'time',
  'date',
  'uptime',
  'top_player',
]);

/**
 * Formats an uptime duration (in seconds) into a human-readable string like "2d 4h 15m".
 * @param {number|string|null|undefined} uptimeInput
 * @returns {string}
 */
export function formatUptime(uptimeInput) {
  if (typeof uptimeInput === 'string' && uptimeInput.trim().length > 0) {
    return uptimeInput.trim();
  }
  const totalSec = Number(uptimeInput);
  if (!Number.isFinite(totalSec) || totalSec < 0) {
    return '0m';
  }
  const whole = Math.floor(totalSec);
  const days = Math.floor(whole / 86400);
  const hours = Math.floor((whole % 86400) / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const seconds = whole % 60;

  if (days > 0) {
    return `${days}d ${hours}h ${minutes}m`;
  }
  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  }
  return `${seconds}s`;
}

/**
 * Formats date and time parts in the given IANA timezone.
 * Falls back to Europe/Moscow (and then UTC) if an invalid timezone is passed.
 * @param {Date} now
 * @param {string} [timezone]
 * @returns {{ time: string, date: string, timezone: string }}
 */
export function formatDateTimeInTimezone(now = new Date(), timezone = DEFAULT_TIMEZONE) {
  const safeDate = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  let resolvedTz = typeof timezone === 'string' && timezone.trim() ? timezone.trim() : DEFAULT_TIMEZONE;

  const formatWith = (tz) => {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(safeDate);

    const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    const hour = map.hour === '24' ? '00' : map.hour;
    return {
      time: `${hour}:${map.minute}`,
      date: `${map.year}-${map.month}-${map.day}`,
      timezone: tz,
    };
  };

  try {
    return formatWith(resolvedTz);
  } catch {
    resolvedTz = DEFAULT_TIMEZONE;
    try {
      return formatWith(resolvedTz);
    } catch {
      return formatWith('UTC');
    }
  }
}

/**
 * Normalizes various player-stats payload shapes into standard fields.
 * @param {Record<string, unknown>} raw
 * @returns {Record<string, unknown>}
 */
function normalizeStatsPayload(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const data = raw.stats && typeof raw.stats === 'object'
    ? raw.stats
    : (raw.current && typeof raw.current === 'object' ? raw.current : raw);

  const online = data.online ?? data.players_online ?? data.player_count ?? data.playersOnline;
  const maxPlayers = data.max_players ?? data.maxPlayers ?? data.capacity;
  const label = data.label ?? data.server_label ?? data.server_name;

  let topPlayer = data.top_player ?? data.topPlayer;
  if (topPlayer && typeof topPlayer === 'object') {
    topPlayer = topPlayer.name ?? topPlayer.player_name ?? topPlayer.nickname ?? null;
  }
  if (!topPlayer && Array.isArray(data.leaderboard) && data.leaderboard.length > 0) {
    const first = data.leaderboard[0];
    topPlayer = typeof first === 'string' ? first : (first?.name ?? first?.player_name ?? null);
  }
  if (!topPlayer && Array.isArray(data.top_players) && data.top_players.length > 0) {
    const first = data.top_players[0];
    topPlayer = typeof first === 'string' ? first : (first?.name ?? first?.player_name ?? null);
  }

  let uptime = data.uptime;
  if (uptime === undefined || uptime === null) {
    if (data.uptime_sec !== undefined) {
      uptime = data.uptime_sec;
    } else if (data.uptime_seconds !== undefined) {
      uptime = data.uptime_seconds;
    } else if (typeof data.started_at === 'string') {
      const startedMs = Date.parse(data.started_at);
      if (Number.isFinite(startedMs)) {
        uptime = Math.max(0, Math.floor((Date.now() - startedMs) / 1000));
      }
    }
  }

  const normalized = {};
  if (label !== undefined && label !== null) normalized.label = String(label);
  if (online !== undefined && online !== null) normalized.online = Number(online);
  if (maxPlayers !== undefined && maxPlayers !== null) normalized.max_players = Number(maxPlayers);
  if (topPlayer !== undefined && topPlayer !== null && String(topPlayer).trim()) {
    normalized.top_player = String(topPlayer).trim();
  }
  if (uptime !== undefined && uptime !== null) normalized.uptime = uptime;
  return normalized;
}

/**
 * Fetches live stats from PLAYER_STATS_URL/api/v1/stats/current with timeout and graceful fallback.
 * @param {string|null|undefined} playerStatsUrl
 * @param {{ timeoutMs?: number, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<{ ok: boolean, data: Record<string, unknown>, error?: string }>}
 */
export async function fetchLivePlayerStats(playerStatsUrl, options = {}) {
  if (!playerStatsUrl || typeof playerStatsUrl !== 'string' || !playerStatsUrl.trim()) {
    return { ok: false, data: {}, error: 'player_stats_url_not_configured' };
  }

  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const fetchFn = options.fetchImpl || globalThis.fetch;
  const baseUrl = playerStatsUrl.trim().replace(/\/+$/, '');
  const url = `${baseUrl}/api/v1/stats/current`;

  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      return { ok: false, data: {}, error: `stats_http_${response.status}` };
    }

    const payload = await response.json();
    return { ok: true, data: normalizeStatsPayload(payload) };
  } catch (err) {
    return {
      ok: false,
      data: {},
      error: err instanceof Error ? err.message : 'stats_fetch_failed',
    };
  }
}

/**
 * Renders a server_state template string with all 7 supported variables:
 * {label}, {online}, {max_players}, {time}, {date}, {uptime}, {top_player}.
 *
 * Precedence: explicit context > live player-stats > defaults.
 *
 * @param {string} template
 * @param {{
 *   context?: Record<string, unknown>,
 *   playerStatsUrl?: string,
 *   timezone?: string,
 *   defaultLabel?: string,
 *   defaultMaxPlayers?: number,
 *   processStartMs?: number,
 *   now?: Date,
 *   timeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 * }} [options]
 * @returns {Promise<{ rendered: string, variables: Record<string, string>, stats_source: string, timezone: string }>}
 */
export async function renderServerState(template, options = {}) {
  if (typeof template !== 'string') {
    throw new TypeError('template must be a string');
  }

  const ctx = options.context && typeof options.context === 'object' ? options.context : {};
  const now = options.now instanceof Date ? options.now : new Date();
  const timezone = typeof ctx.timezone === 'string' && ctx.timezone.trim()
    ? ctx.timezone.trim()
    : (options.timezone || DEFAULT_TIMEZONE);

  const dt = formatDateTimeInTimezone(now, timezone);

  let statsSource = 'context';
  let liveStats = {};
  if (options.playerStatsUrl) {
    const fetched = await fetchLivePlayerStats(options.playerStatsUrl, {
      timeoutMs: options.timeoutMs,
      fetchImpl: options.fetchImpl,
    });
    if (fetched.ok) {
      liveStats = fetched.data;
      statsSource = 'live';
    } else {
      statsSource = 'fallback';
    }
  }

  const defaultUptimeSec = options.processStartMs
    ? Math.max(0, Math.floor((now.getTime() - options.processStartMs) / 1000))
    : Math.floor(process.uptime());

  const resolvedLabel = ctx.label ?? liveStats.label ?? options.defaultLabel ?? 'Dynast.io Server';
  const resolvedOnline = ctx.online ?? liveStats.online ?? 0;
  const resolvedMaxPlayers = ctx.max_players ?? liveStats.max_players ?? options.defaultMaxPlayers ?? 100;
  const resolvedTime = ctx.time ?? dt.time;
  const resolvedDate = ctx.date ?? dt.date;
  const resolvedUptime = formatUptime(ctx.uptime ?? liveStats.uptime ?? defaultUptimeSec);
  const resolvedTopPlayer = ctx.top_player ?? liveStats.top_player ?? 'None';

  const variables = {
    label: String(resolvedLabel),
    online: String(resolvedOnline),
    max_players: String(resolvedMaxPlayers),
    time: String(resolvedTime),
    date: String(resolvedDate),
    uptime: String(resolvedUptime),
    top_player: String(resolvedTopPlayer),
  };

  // Preserve any extra custom string/number context keys for convenience
  const lookup = { ...variables };
  for (const [key, val] of Object.entries(ctx)) {
    if (!(key in lookup) && (typeof val === 'string' || typeof val === 'number')) {
      lookup[key] = String(val);
    }
  }

  const rendered = template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key) => {
    if (Object.prototype.hasOwnProperty.call(lookup, key)) {
      return lookup[key];
    }
    return match;
  });

  return {
    rendered,
    variables,
    stats_source: statsSource,
    timezone: dt.timezone,
  };
}
