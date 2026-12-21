// A cumulative-only Codex request is a difference, not an independent
// measurement. Keep its baseline time and the four counters needed to split
// that difference if another segment turns up. Never expose them as usage.
const checkpoints = new WeakMap();
const fields = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens'];
const valid = n => Number.isSafeInteger(n) && n >= 0;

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
  if (entry.timestamp == null || !total) return;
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
  return entry.client === 'codex' && typeof entry.sessionId === 'string' && Number.isSafeInteger(entry.timestamp) &&
    Array.isArray(checkpoint?.total) && checkpoint.total.length === fields.length && checkpoint.total.every(valid) &&
    Object.keys(checkpoint).every(k => k === 'total' || k === 'from') &&
    (!Object.hasOwn(checkpoint, 'from') || (Number.isSafeInteger(checkpoint.from) &&
      checkpoint.from >= -8640000000000000 && checkpoint.from <= entry.timestamp));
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
    timeline.sort((a, b) => a.row.entry.timestamp - b.row.entry.timestamp);
    let previous;
    for (const item of timeline) {
      const { row } = item;
      const { entry, codex } = row;
      const time = previous?.row.entry.timestamp;
      if (time < entry.timestamp && (codex.from === null || time > codex.from)) {
        const baseline = previous.row.codex.total;
        const tokens = tokenFields(codex.total, baseline);
        if (tokens) {
          item.row = { ...row, fingerprint: null, entry: { ...entry, ...tokens }, codex: { ...codex, from: time } };
          item.keepExisting = false;
          if (item.archived) corrections.set(item.prior, item);
        } else if (codex.from != null && codex.total.every((n, i) => n === baseline[i])) {
          // A repeated total normally yields no request. If rotation produced
          // a positive delta on just one side, associate it with the earlier
          // measurement instead of billing both. Never merge two explicit lasts.
          const saved = item.archived ? item : previous;
          const active = item.archived ? previous : item;
          if (saved.archived && !active.prior && !used.has(saved.prior)) {
            used.add(saved.prior);
            active.prior = saved.prior;
            if (saved === previous) {
              active.keepExisting = saved.row === saved.prior;
              if (!active.keepExisting) {
                corrections.delete(saved.prior);
                active.row = saved.row;
              }
            }
          }
        }
      }
      previous = item;
    }
  }
  return [...corrections.values()];
}
