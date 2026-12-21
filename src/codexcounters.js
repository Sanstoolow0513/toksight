// A cumulative-only Codex request is a difference, not an independent
// measurement. Keep its baseline time and the four counters needed to split
// that difference if another segment turns up. Never expose them as usage.
const checkpoints = new WeakMap();
const fields = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens'];
const valid = n => Number.isSafeInteger(n) && n >= 0;

// The input counter includes cache reads. Output already includes reasoning.
const vector = e => [e.inputTokens + e.cacheReadTokens, e.cacheReadTokens, e.outputTokens, e.reasoningTokens];
const size = e => e.inputTokens + e.cacheReadTokens + e.outputTokens;
const counterSize = values => values[0] + values[2];
export const addCounters = (a, b) => a.map((n, i) => n + b[i]);

// For an equal timestamp and total, account for an explicit request
// before its cumulative-only repetition, independent of file order.
export function compareCounters(a, b, explicitA = false, explicitB = false) {
  if (!a || !b) return 0;
  return counterSize(a) - counterSize(b) || a[1] - b[1] || a[3] - b[3] || a[0] - b[0] ||
    Number(explicitB) - Number(explicitA);
}

export function codexMeasurement(row, prior) {
  const old = prior.codex?.from, next = row.codex?.from;
  if (!row.codex || next === null || (old != null && (next == null || old > next))) return prior;
  // Same-millisecond predecessors can have different totals. For the same
  // raw counter, keep the narrower delta even if the earlier v2 observation
  // predates stored checkpoints. Never apply that rule to explicit last usage.
  if (next != null && row.replay_key === prior.replay_key &&
      size(prior.entry) < size(row.entry)) return prior;
  return row;
}

export function counters(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const values = fields.map(k => usage[k] ?? 0);
  return values.every(valid) ? values : null;
}

export function tokenFields(values, previous) {
  const [input, cached, output, reasoning] = previous ? values.map((n, i) => n - previous[i]) : values;
  if (input <= 0 && output <= 0 && cached <= 0) return null;
  return {
    inputTokens: Math.max(0, input - cached), cacheReadTokens: Math.max(0, cached),
    outputTokens: Math.max(0, output), reasoningTokens: Math.max(0, reasoning),
  };
}

export function rememberCounters(entry, total, from) {
  if (entry.timestamp == null) return;
  // A null total means an explicit last-only increment. Unlike old data
  // without checkpoints we know it must advance the next baseline.
  const checkpoint = { total };
  // A null baseline is pending; it must be resolved or dropped before
  // returning a report or committing the scan. Explicit last usage omits it.
  if (from === null || (from != null && from <= entry.timestamp)) checkpoint.from = from;
  checkpoints.set(entry, checkpoint);
}

export function codexCounters(entry) {
  return checkpoints.get(entry);
}

export function validCounters(entry, checkpoint) {
  if (entry.client !== 'codex' || typeof entry.sessionId !== 'string' || !Number.isSafeInteger(entry.timestamp)) return false;
  if (checkpoint?.total === null) return Object.keys(checkpoint).length === 1;
  return Array.isArray(checkpoint?.total) && checkpoint.total.length === fields.length && checkpoint.total.every(valid) &&
    Object.keys(checkpoint).every(k => k === 'total' || k === 'from') &&
    (!Object.hasOwn(checkpoint, 'from') || (Number.isSafeInteger(checkpoint.from) &&
      checkpoint.from >= -8640000000000000 && checkpoint.from <= entry.timestamp));
}

// Last-only observations advance the preceding counter. If its file has
// already gone, recover the old baseline from the saved delta. Increments
// at or before that baseline are already accounted for.
function baselineFor({ entry, codex }, previous, increments) {
  let total = previous?.row.codex.total;
  for (const increment of increments) {
    const time = increment.row.entry.timestamp;
    if (codex.from != null && time > codex.from && (!previous || previous.row.entry.timestamp <= codex.from)) {
      const delta = vector(entry);
      const saved = codex.total.map((n, i) => n - delta[i]);
      if (!total || previous.row.entry.timestamp < codex.from || compareCounters(saved, total) > 0) total = saved;
    }
    if (total) {
      total = addCounters(total, vector(increment.row.entry));
      previous = increment;
    }
  }
  return { previous, total };
}

// A repeated total can have a positive delta in one scan if that scan
// missed earlier requests. Find the gap on each side independently. Only
// transfer an origin to multiple requests when all four counters agree.
function coveredParts(parts, entry) {
  const remaining = vector(entry);
  for (let i = parts.length - 1; i >= 0; i--) {
    const amount = vector(parts[i].row.entry);
    for (let j = 0; j < remaining.length; j++) remaining[j] -= amount[j];
    if (remaining.every(n => n === 0)) return parts.splice(i);
    if (remaining.some(n => n < 0)) break;
  }
  return parts.splice(-1);
}

function matchRepeated(item, fresh, retained, matches, used, corrections) {
  if (item.prior) {
    // Reuse the saved delta's row for one of its actual requests, and
    // carry its source state (not its ID or charge) to the others.
    const [active, ...others] = coveredParts(fresh, item.prior.entry);
    if (!active) return;
    used.add(item.prior);
    active.prior = item.prior;
    const { entry, import_kind, local_state, price_id, price } = item.prior;
    for (const part of others) part.origin = { entry, import_kind, local_state, price_id, price };
  }
  if (item.archived) return;
  // Conversely, a new aggregate can stand for several saved requests.
  // Preserve their individual times, models, and any narrower deltas.
  const parts = coveredParts(retained, item.incomingDelta ?? item.row.entry);
  if (!parts.length) item.redundant = true;
  for (const [i, saved] of parts.entries()) {
    const match = i === 0 ? item : { row: saved.row, supplemental: true };
    if (i) matches.push(match);
    used.add(saved.prior);
    match.prior = saved.prior;
    match.keepExisting = saved.row === saved.prior;
    corrections.delete(saved.prior);
    if (!match.keepExisting) match.row = saved.row;
  }
}

// Across two scans we no longer have file order for equal timestamps.
// Order known counters by their totals. Place a last-only increment before
// a counter only when the gap can also contain that counter's own request.
function orderTimeline(timeline) {
  timeline.sort((a, b) => a.row.entry.timestamp - b.row.entry.timestamp);
  let consumed;
  for (let start = 0; start < timeline.length;) {
    let end = start + 1;
    while (end < timeline.length && timeline[end].row.entry.timestamp === timeline[start].row.entry.timestamp) end++;
    if (end > start + 1) {
      const tied = timeline.slice(start, end);
      const counts = tied.filter(t => t.row.codex.total).sort((a, b) =>
        compareCounters(a.row.codex.total, b.row.codex.total,
          a.row.codex.from === undefined, b.row.codex.from === undefined));
      const last = tied.filter(t => !t.row.codex.total);
      const known = tied.every(t => t.prior);
      if (!last.length || known || (tied.some(t => t.archived) && tied.some(t => !t.archived))) {
        let pos = start, index = 0, base = consumed ?? 0;
        for (const count of counts) {
          const next = counterSize(count.row.codex.total);
          // A saved delta normally excludes all earlier increments. If
          // its baseline was a last-only event in this very millisecond,
          // a newly discovered predecessor can still shrink that delta.
          const { entry, codex } = count.row;
          const tiedBaseline = counts.length === 1 && codex.from === entry.timestamp;
          const own = codex.from === undefined || (known && !tiedBaseline) ? size(entry) : 1;
          while (index < last.length && base + size(last[index].row.entry) <= next - own) {
            base += size(last[index].row.entry);
            timeline[pos++] = last[index++];
          }
          timeline[pos++] = count;
          base = next;
        }
        while (index < last.length) timeline[pos++] = last[index++];
      }
    }
    for (let i = start; i < end; i++) {
      const { entry, codex } = timeline[i].row;
      if (codex.total) consumed = counterSize(codex.total);
      else if (consumed != null) consumed += size(entry);
    }
    start = end;
  }
}

// Include retained events as well as this scan. Only move a baseline forward:
// a rotated (or explicitly pruned) predecessor must never enlarge a delta.
export function reconcileCounters(matches, stored, used) {
  const sessions = new Map();
  function add(item) {
    const { entry, codex } = item.row;
    if (!codex) return;
    if (!sessions.has(entry.sessionId)) sessions.set(entry.sessionId, []);
    sessions.get(entry.sessionId).push(item);
  }
  for (const match of matches) add(match);
  for (const prior of stored) {
    if (prior.codex && !used.has(prior)) add({ row: prior, prior, archived: true });
  }
  const corrections = new Map();
  for (const timeline of sessions.values()) {
    if (!timeline.some(item => item.row.codex.from !== undefined)) continue;
    orderTimeline(timeline);
    let anchor;
    const increments = [], fresh = [], retained = [];
    for (const item of timeline) {
      const { row } = item;
      const { entry, codex } = row;
      const baseline = codex.from !== undefined ? baselineFor(row, anchor, increments) : null;
      const time = baseline?.previous?.row.entry.timestamp;
      if (time != null && (codex.from == null || time >= codex.from)) {
        const tokens = tokenFields(codex.total, baseline.total);
        if (tokens && (codex.from === null || size(tokens) < size(entry))) {
          item.row = { ...row, fingerprint: null, entry: { ...entry, ...tokens }, codex: { ...codex, from: time } };
          item.keepExisting = false;
          if (item.archived) corrections.set(item.prior, item);
        } else if (codex.total.every((n, i) => n === baseline.total[i])) {
          if (codex.from != null) matchRepeated(item, fresh, retained, matches, used, corrections);
          continue;
        }
      }
      if (codex.total) {
        anchor = item;
        increments.length = 0;
        // Each side's next delta starts at its own last known total.
        if (item.prior) fresh.length = 0;
        if (!item.archived) retained.length = 0;
      } else increments.push(item);
      if (item.archived) retained.push(item);
      else if (!item.prior && item.row.codex.from !== null) fresh.push(item);
    }
  }
  return [...corrections.values()];
}
