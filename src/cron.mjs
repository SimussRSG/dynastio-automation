import { DEFAULT_TIMEZONE } from './server-state.mjs';

const FIELD_LIMITS = Object.freeze([
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'dayOfMonth', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'dayOfWeek', min: 0, max: 7 },
]);

const WEEKDAY_MAP = Object.freeze({
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
});

/**
 * Parses a single cron field into a Set of matching integers.
 * Supports: *, * /n, n, a-b, a-b/n, and comma-separated lists.
 * @param {string} field
 * @param {number} min
 * @param {number} max
 * @param {string} fieldName
 * @param {boolean} [isDow]
 * @returns {Set<number>}
 */
function parseField(field, min, max, fieldName, isDow = false) {
  const result = new Set();
  const parts = field.split(',');

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) {
      throw new Error(`Invalid empty segment in cron ${fieldName} field: "${field}"`);
    }

    const slashSegments = part.split('/');
    if (slashSegments.length > 2) {
      throw new Error(`Invalid step syntax in cron ${fieldName} field: "${part}"`);
    }

    const [rangePart, stepPart] = slashSegments;
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) {
        throw new Error(`Invalid step value "${stepPart}" in cron ${fieldName} field`);
      }
      step = Number(stepPart);
      if (step <= 0) {
        throw new Error(`Step must be > 0 in cron ${fieldName} field`);
      }
    }

    let start;
    let end;

    if (rangePart === '*') {
      start = min;
      end = isDow ? 6 : max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) {
        throw new Error(`Invalid range "${rangePart}" in cron ${fieldName} field`);
      }
      start = Number(bounds[0]);
      end = Number(bounds[1]);
      if (start < min || end > max || start > end) {
        throw new Error(`Range "${rangePart}" out of bounds [${min}-${max}] in cron ${fieldName} field`);
      }
    } else {
      if (!/^\d+$/.test(rangePart)) {
        throw new Error(`Invalid value "${rangePart}" in cron ${fieldName} field`);
      }
      start = Number(rangePart);
      if (start < min || start > max) {
        throw new Error(`Value ${start} out of bounds [${min}-${max}] in cron ${fieldName} field`);
      }
      end = stepPart !== undefined ? (isDow ? 6 : max) : start;
    }

    for (let v = start; v <= end; v += step) {
      result.add(isDow && v === 7 ? 0 : v);
    }
  }

  return result;
}

/**
 * Parses a standard 5-field cron expression: "min hour dom month dow".
 * @param {string} expr
 * @returns {{
 *   expr: string,
 *   minute: Set<number>,
 *   hour: Set<number>,
 *   dayOfMonth: Set<number>,
 *   month: Set<number>,
 *   dayOfWeek: Set<number>,
 *   domWildcard: boolean,
 *   dowWildcard: boolean,
 * }}
 */
export function parseCronExpression(expr) {
  if (typeof expr !== 'string' || !expr.trim()) {
    throw new Error('Cron expression must be a non-empty string');
  }

  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Cron expression must have exactly 5 fields (got ${fields.length}): "${expr}"`);
  }

  const parsed = {
    expr: fields.join(' '),
    domWildcard: fields[2] === '*',
    dowWildcard: fields[4] === '*',
  };

  for (let i = 0; i < FIELD_LIMITS.length; i += 1) {
    const spec = FIELD_LIMITS[i];
    parsed[spec.name] = parseField(fields[i], spec.min, spec.max, spec.name, spec.name === 'dayOfWeek');
  }

  return parsed;
}

/**
 * Validates a 5-field cron expression without throwing.
 * @param {string} expr
 * @returns {{ valid: boolean, error?: string }}
 */
export function validateCronExpression(expr) {
  try {
    parseCronExpression(expr);
    return { valid: true };
  } catch (err) {
    return { valid: false, error: err instanceof Error ? err.message : 'Invalid cron expression' };
  }
}

/**
 * Extracts minute, hour, day, month, and dayOfWeek in the specified timezone.
 * @param {Date} date
 * @param {string} [timezone]
 * @returns {{ minute: number, hour: number, dayOfMonth: number, month: number, dayOfWeek: number, minuteKey: string }}
 */
function getZonedDateParts(date, timezone) {
  if (!timezone) {
    const year = date.getFullYear();
    const month = date.getMonth() + 1;
    const dayOfMonth = date.getDate();
    const hour = date.getHours();
    const minute = date.getMinutes();
    const dayOfWeek = date.getDay();
    return {
      minute,
      hour,
      dayOfMonth,
      month,
      dayOfWeek,
      minuteKey: `${year}-${month}-${dayOfMonth} ${hour}:${minute}`,
    };
  }

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
    hour12: false,
  }).formatToParts(date);

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hourRaw = Number(map.hour);
  const hour = hourRaw === 24 ? 0 : hourRaw;
  const minute = Number(map.minute);
  const dayOfMonth = Number(map.day);
  const month = Number(map.month);
  const dayOfWeek = WEEKDAY_MAP[map.weekday] ?? 0;

  return {
    minute,
    hour,
    dayOfMonth,
    month,
    dayOfWeek,
    minuteKey: `${map.year}-${month}-${dayOfMonth} ${hour}:${minute}`,
  };
}

/**
 * Returns true if the given Date matches the 5-field cron expression.
 * @param {string|ReturnType<typeof parseCronExpression>} exprOrParsed
 * @param {Date} [date]
 * @param {string} [timezone]
 * @returns {boolean}
 */
export function matchesCron(exprOrParsed, date = new Date(), timezone = undefined) {
  const parsed = typeof exprOrParsed === 'string'
    ? parseCronExpression(exprOrParsed)
    : exprOrParsed;

  const parts = getZonedDateParts(date, timezone);

  if (!parsed.minute.has(parts.minute)) return false;
  if (!parsed.hour.has(parts.hour)) return false;
  if (!parsed.month.has(parts.month)) return false;

  const domMatch = parsed.dayOfMonth.has(parts.dayOfMonth);
  const dowMatch = parsed.dayOfWeek.has(parts.dayOfWeek);

  // Standard Vixie cron semantics: if both DOM and DOW are restricted, either match triggers.
  if (!parsed.domWildcard && !parsed.dowWildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

/**
 * Lightweight scheduler supporting both 5-field cron expressions and fixed-interval triggers.
 */
export class IntervalScheduler {
  /**
   * @param {{
   *   timezone?: string,
   *   tickMs?: number,
   *   getJobs: () => Array<{ id: string, enabled?: boolean, trigger?: Record<string, unknown> }>,
   *   onTrigger: (job: Record<string, unknown>, now: Date) => Promise<unknown> | unknown,
   * }} options
   */
  constructor(options) {
    this.timezone = options.timezone || DEFAULT_TIMEZONE;
    this.tickMs = Number.isFinite(options.tickMs) && options.tickMs >= 100 ? options.tickMs : 15000;
    this.getJobs = options.getJobs;
    this.onTrigger = options.onTrigger;
    this.timer = null;
    this.lastCronMinute = new Map();
    this.lastIntervalRun = new Map();
    this.runningIds = new Set();
  }

  /**
   * Evaluates all scheduled jobs against `now` and triggers those that are due.
   * Safe for deterministic unit tests.
   * @param {Date} [now]
   * @returns {Promise<string[]>} List of triggered job IDs
   */
  async tick(now = new Date()) {
    const jobs = this.getJobs();
    const triggered = [];
    const nowMs = now.getTime();
    const zoned = getZonedDateParts(now, this.timezone);

    for (const job of jobs) {
      if (!job || job.enabled === false || !job.trigger) continue;
      if (this.runningIds.has(job.id)) continue;

      let shouldRun = false;

      if (job.trigger.type === 'cron' && typeof job.trigger.expr === 'string') {
        const prevKey = this.lastCronMinute.get(job.id);
        if (prevKey !== zoned.minuteKey) {
          try {
            if (matchesCron(job.trigger.expr, now, this.timezone)) {
              this.lastCronMinute.set(job.id, zoned.minuteKey);
              shouldRun = true;
            }
          } catch {
            // Skip malformed cron expressions safely
          }
        }
      } else if (job.trigger.type === 'interval') {
        const everyMs = Number(job.trigger.every_ms)
          || (Number(job.trigger.every_sec) * 1000)
          || 0;
        if (everyMs > 0) {
          const lastMs = this.lastIntervalRun.get(job.id) ?? 0;
          if (lastMs === 0 || nowMs - lastMs >= everyMs) {
            this.lastIntervalRun.set(job.id, nowMs);
            shouldRun = true;
          }
        }
      }

      if (shouldRun) {
        triggered.push(job.id);
        this.runningIds.add(job.id);
        try {
          await this.onTrigger(job, now);
        } finally {
          this.runningIds.delete(job.id);
        }
      }
    }

    return triggered;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick(new Date()).catch(() => {});
    }, this.tickMs);
    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
