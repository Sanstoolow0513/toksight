// Web-dashboard aggregations for `toksight web`.
// Pure functions over normalized entries — no I/O, no CLI coupling, so they are
// trivially testable. Day/hour bucketing uses the requested zone, or the machine default,
// matching the `daily`/`monthly` grouping in aggregate.js.

import { summarize, cacheHitRate, localDate, localMonth, bySession } from './aggregate.js';
import { calendarDaysBetween, dateParts, dayKeyToTs, eachDay, endOfDay, groupingTimezone, localTimezone, startOfDay, stepDay, weekday } from './dates.js';

function roundUsd(v) {
  return Math.round(v * 1e6) / 1e6;
}

function zeroDay(date) {
  return { date, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, tokens: 0, costUsd: 0, requests: 0, sessions: 0 };
}

// The selected range and all rolling charts share these buckets for one
// request. Untimestamped entries cannot be assigned to a day.
function buildDayBuckets(entries, timezone) {
  const zone = groupingTimezone(timezone);
  const buckets = new Map();
  for (const e of entries) {
    if (!Number.isFinite(e.timestamp)) continue;
    const key = localDate(e.timestamp, zone);
    let b = buckets.get(key);
    if (!b) {
      b = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, costUsd: 0, requests: 0, sessions: new Set(), clients: new Map() };
      buckets.set(key, b);
    }
    b.input += e.inputTokens;
    b.cacheRead += e.cacheReadTokens;
    b.cacheWrite += e.cacheWriteTokens;
    b.output += e.outputTokens;
    if (e.costUsd != null) b.costUsd += e.costUsd;
    b.requests += 1;
    if (e.sessionId != null) b.sessions.add(e.sessionId);
    const tokens = e.inputTokens + e.outputTokens + e.cacheReadTokens + e.cacheWriteTokens;
    b.clients.set(e.client, (b.clients.get(e.client) ?? 0) + tokens);
  }
  return buckets;
}

function bucketRow(b, date) {
  return {
    date,
    input: b.input,
    cacheRead: b.cacheRead,
    cacheWrite: b.cacheWrite,
    output: b.output,
    tokens: b.input + b.cacheRead + b.cacheWrite + b.output,
    costUsd: roundUsd(b.costUsd),
    requests: b.requests,
    sessions: b.sessions.size,
  };
}

// Zero-filled per-day windows come from dates.eachDay (shared with the CLI
// windows) — see dates.js for why day stepping must walk local midnights.

// GitHub-style grid: whole weeks starting on Sunday, ending at today. The last
// column is partial (only up to today's weekday), so days.length is
// (weeks - 1) * 7 + weekdayOf(now) + 1.
export function buildHeatmap(entries, { weeks = 53, now = Date.now(), timezone, buckets } = {}) {
  buckets ??= buildDayBuckets(entries, timezone);
  const todayStart = startOfDay(now, timezone);
  const gridStart = stepDay(todayStart, -((weeks - 1) * 7 + weekday(now, timezone)), timezone);
  const days = [];
  let maxTokens = 0;
  for (const ts of eachDay(gridStart, todayStart, timezone)) {
    const date = localDate(ts, timezone);
    const row = buckets.has(date) ? bucketRow(buckets.get(date), date) : zeroDay(date);
    if (row.tokens > maxTokens) maxTokens = row.tokens;
    days.push(row);
  }
  return { days, weeks, maxTokens, start: localDate(gridStart, timezone), end: localDate(todayStart, timezone) };
}

// Zero-filled per-day rows for the recent-trend chart, with token classes kept
// separate so the UI can stack fresh input / cache reads / output.
export function buildTrend(entries, { days = 30, now = Date.now(), timezone, buckets } = {}) {
  buckets ??= buildDayBuckets(entries, timezone);
  const todayStart = startOfDay(now, timezone);
  const rows = [];
  for (const ts of eachDay(stepDay(todayStart, -(days - 1), timezone), todayStart, timezone)) {
    const date = localDate(ts, timezone);
    rows.push(buckets.has(date) ? bucketRow(buckets.get(date), date) : zeroDay(date));
  }
  return rows;
}

// Same daily zero-filled window, but split per agent so the trend chart can
// cross time × agent. Each row is `{ date, tokens, costUsd, sessions,
// clients: {id: tokens} }`; agents absent on a day are simply missing from
// the map (treated as 0). cost/sessions are day totals shared with the
// class-split trend rows.
export function buildTrendByAgent(entries, { days = 30, now = Date.now(), timezone, buckets } = {}) {
  buckets ??= buildDayBuckets(entries, timezone);
  const todayStart = startOfDay(now, timezone);
  const rows = [];
  for (const ts of eachDay(stepDay(todayStart, -(days - 1), timezone), todayStart, timezone)) {
    const date = localDate(ts, timezone);
    const b = buckets.get(date);
    rows.push({
      date,
      tokens: b ? b.input + b.cacheRead + b.cacheWrite + b.output : 0,
      costUsd: b ? roundUsd(b.costUsd) : 0,
      sessions: b ? b.sessions.size : 0,
      clients: b ? Object.fromEntries(b.clients) : {},
    });
  }
  return rows;
}

export function buildHourly(entries, timezone) {
  const zone = groupingTimezone(timezone);
  const hours = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    costUsd: 0,
    requests: 0,
    sessions: new Set(),
  }));
  for (const e of entries) {
    if (!Number.isFinite(e.timestamp)) continue;
    const h = hours[dateParts(e.timestamp, zone).hour];
    h.input += e.inputTokens;
    h.cacheRead += e.cacheReadTokens;
    h.cacheWrite += e.cacheWriteTokens;
    h.output += e.outputTokens;
    if (e.costUsd != null) h.costUsd += e.costUsd;
    h.requests += 1;
    if (e.sessionId != null) h.sessions.add(e.sessionId);
  }
  return hours.map(({ sessions, ...h }) => ({
    ...h,
    tokens: h.input + h.cacheRead + h.cacheWrite + h.output,
    costUsd: roundUsd(h.costUsd),
    sessions: sessions.size,
  }));
}

// Idle gaps longer than this don't count toward a session's active time: a
// wall-clock span (first→last entry) happily counts overnight/lunch breaks, so
// a session resumed the next morning would look like a 12h+ run. The 5-minute
// timeout is the usual coding-agent convention; single requests contribute no
// measurable time.
export const ACTIVE_GAP_CAP_MS = 5 * 60 * 1000;

function activeMsOf(timestamps) {
  const ts = timestamps.filter(Number.isFinite).sort((a, b) => a - b);
  let active = 0;
  for (let i = 1; i < ts.length; i++) active += Math.min(ts[i] - ts[i - 1], ACTIVE_GAP_CAP_MS);
  return active;
}

function sessionRow(r, activeMs) {
  // firstAt/lastAt are null when the session has no finite timestamps
  // (aggregate emits null, not sentinels).
  const startedAt = r.firstAt;
  const endedAt = r.lastAt;
  return {
    client: r.client,
    sessionId: r.sessionId,
    directory: r.directory,
    title: r.title,
    models: r.models,
    requests: r.totals.requests,
    inputTokens: r.totals.inputTokens,
    outputTokens: r.totals.outputTokens,
    reasoningTokens: r.totals.reasoningTokens,
    cacheReadTokens: r.totals.cacheReadTokens,
    cacheWriteTokens: r.totals.cacheWriteTokens,
    totalTokens: r.totals.totalTokens,
    costUsd: roundUsd(r.totals.costUsd),
    pricedRequests: r.totals.pricedRequests,
    cacheHitRate: cacheHitRate(r.totals),
    startedAt,
    endedAt,
    durationMs: startedAt != null && endedAt != null ? endedAt - startedAt : null,
    activeMs,
  };
}

// Top sessions ranked by tokens (the CLI `sessions` command ranks by cost),
// plus the single longest session ranked by ACTIVE time (idle-capped), not by
// wall-clock span. `durationMs` keeps the raw span for backwards compat.
export function buildSessionRows(entries, { top = 20 } = {}) {
  const stamps = new Map();
  for (const e of entries) {
    if (e.sessionId == null) continue;
    const key = `${e.client}/${e.sessionId}`;
    if (!stamps.has(key)) stamps.set(key, []);
    stamps.get(key).push(e.timestamp);
  }
  const rows = bySession(entries).map((r) => sessionRow(r, activeMsOf(stamps.get(`${r.client}/${r.sessionId}`) ?? [])));
  rows.sort((a, b) => b.totalTokens - a.totalTokens || (b.endedAt ?? 0) - (a.endedAt ?? 0));
  const longestSession = rows
    .filter((r) => r.durationMs != null)
    .reduce(
      (best, r) =>
        best == null || r.activeMs > best.activeMs || (r.activeMs === best.activeMs && r.durationMs > best.durationMs)
          ? r
          : best,
      null,
    );
  return { topSessions: rows.slice(0, top), longestSession };
}

function rangeStats(entries, pred) {
  const t = summarize(entries.filter(pred));
  return {
    tokens: t.totalTokens,
    costUsd: roundUsd(t.costUsd),
    requests: t.requests,
    sessions: t.sessions,
    pricedRequests: t.pricedRequests,
  };
}

export function activityRange(entries) {
  let firstAt = null;
  let lastAt = null;
  for (const e of entries) {
    if (!Number.isFinite(e.timestamp)) continue;
    if (firstAt == null || e.timestamp < firstAt) firstAt = e.timestamp;
    if (lastAt == null || e.timestamp > lastAt) lastAt = e.timestamp;
  }
  return { firstAt, lastAt };
}

// Consecutive active-day runs over ALL history (not just the heatmap window).
// `current` may end yesterday: a day still in progress shouldn't reset it.
function computeStreaks(activeDates, now, timezone) {
  const active = new Set(activeDates);
  let longest = 0;
  let run = 0;
  let prev = null;
  for (const date of activeDates) {
    const ts = dayKeyToTs(date, timezone);
    run = prev != null && stepDay(prev, 1, timezone) === ts ? run + 1 : 1;
    if (run > longest) longest = run;
    prev = ts;
  }
  let cursor = startOfDay(now, timezone);
  if (!active.has(localDate(cursor, timezone))) cursor = stepDay(cursor, -1, timezone);
  let current = 0;
  while (active.has(localDate(cursor, timezone))) {
    current += 1;
    cursor = stepDay(cursor, -1, timezone);
  }
  return { current, longest };
}

// Per-day rows over the FULL history (heatmap only covers the recent window).
function allDayRows(buckets) {
  return [...buckets]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, b]) => bucketRow(b, date));
}

// Limit only the displayed window; totals and comparisons cover the entire selection.
function buildSelection(entries, { since, until, firstAt, now, timezone, buckets }) {
  if (since == null && until == null) return null;
  const end = until ?? endOfDay(now, timezone);
  const start = startOfDay(since ?? firstAt ?? end, timezone);
  if (start > end) return null;
  const fullDays = calendarDaysBetween(start, end, timezone) + 1;
  const days = Math.min(fullDays, 366);
  const shownStart = stepDay(end, -(days - 1), timezone);
  const weeks = Math.ceil((days + weekday(shownStart, timezone)) / 7);
  const window = { now: end, timezone, buckets };
  return {
    since: shownStart, until: end, truncated: fullDays > days,
    rows: buildTrend(entries, { ...window, days }),
    byAgent: buildTrendByAgent(entries, { ...window, days }),
    heatmap: buildHeatmap(entries, { ...window, weeks }),
  };
}

// Everything the dashboard needs beyond the `--json` payload. `top` mirrors the
// CLI --top limit for the sessions table.
export function buildWebExtras(entries, { top = 20, weeks = 53, now = Date.now(), timezone, since, until } = {}) {
  const { topSessions, longestSession } = buildSessionRows(entries, { top });
  const range = activityRange(entries);
  const buckets = buildDayBuckets(entries, timezone);
  const charts = { now, timezone, buckets };
  const zone = groupingTimezone(timezone);
  const todayStart = startOfDay(now, timezone);
  const today = localDate(now, timezone), month = localMonth(now, timezone);
  const last7Start = stepDay(todayStart, -6, timezone), last30Start = stepDay(todayStart, -29, timezone);
  const activeDays = allDayRows(buckets).filter((d) => d.tokens > 0);
  const peakDay = activeDays.reduce(
    (best, d) => (best == null || d.tokens > best.tokens ? { date: d.date, tokens: d.tokens, costUsd: d.costUsd } : best),
    null,
  );
  return {
    timezone: timezone ?? localTimezone(),
    activityRange: range,
    selection: buildSelection(entries, { ...charts, since, until, firstAt: range.firstAt }),
    heatmap: buildHeatmap(entries, { ...charts, weeks }),
    trend: buildTrend(entries, { ...charts, days: 30 }),
    trend7: buildTrend(entries, { ...charts, days: 7 }),
    trend90: buildTrend(entries, { ...charts, days: 90 }),
    trendByAgent: {
      7: buildTrendByAgent(entries, { ...charts, days: 7 }),
      30: buildTrendByAgent(entries, { ...charts, days: 30 }),
      90: buildTrendByAgent(entries, { ...charts, days: 90 }),
    },
    hourly: buildHourly(entries, timezone),
    today: rangeStats(entries, (e) => Number.isFinite(e.timestamp) && localDate(e.timestamp, zone) === today),
    last7Days: rangeStats(entries, (e) => Number.isFinite(e.timestamp) && e.timestamp >= last7Start),
    last30Days: rangeStats(entries, (e) => Number.isFinite(e.timestamp) && e.timestamp >= last30Start),
    thisMonth: rangeStats(entries, (e) => Number.isFinite(e.timestamp) && localMonth(e.timestamp, zone) === month),
    activeDays: activeDays.length,
    streaks: computeStreaks(
      activeDays.map((d) => d.date),
      now, timezone,
    ),
    peakDay,
    topSessions,
    longestSession,
  };
}
