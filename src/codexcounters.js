// A cumulative-only Codex request is a difference, not an independent
// measurement. Keep its baseline time and the four counters needed to split
// that difference if another segment turns up. Never expose them as usage.
const checkpoints = new WeakMap();
const fields = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens'];
const valid = n => Number.isSafeInteger(n) && n >= 0;
const validTotal = a => Array.isArray(a) && a.length === fields.length && a.every(valid);
const covers = (total, amount) => total.every((n, i) => n >= amount[i]);
const subtract = (total, amount) => total.map((n, i) => n - amount[i]);

// The input counter includes cache reads. Output already includes reasoning.
const vector = e => [e.inputTokens + e.cacheReadTokens, e.cacheReadTokens, e.outputTokens, e.reasoningTokens];
const size = e => e.inputTokens + e.cacheReadTokens + e.outputTokens;
const counterSize = values => values[0] + values[2];
export const addCounters = (a, b) => a.map((n, i) => n + b[i]);

// A baseline inferred from increments can contradict a later measured
// total. Never use a clamped or impossible difference to narrow a charge.
function measuredDelta(total, baseline) {
  const delta = subtract(total, baseline.total);
  if (baseline.anchor && (!validTotal(delta) || delta[1] > delta[0] || delta[3] > delta[2])) return null;
  return tokenFields(delta);
}

// Only a confirmed duplicate at this exact starting counter can undo
// a deduction. Other gaps may be filled in the same scan, so this is an
// upper bound, also limited by the observed increase in each counter.
function recoveryLimit({ entry, codex }, combined, billed) {
  const { anchor, total, deducted } = codex;
  if (!anchor) return null;
  // The original row(s) can be gone after cleanup. A newly observed
  // request can independently prove the deduction, but only if its
  // identity, timestamp and confirmed total all match.
  const proof = deducted
    ? billed.findLast(({ row }) => row.replay_key === deducted && row.codex.from === undefined && row.codex.total)?.row
    : combined;
  if (!proof || anchor.time !== proof.entry.timestamp || compareCounters(anchor.total, proof.codex.total) !== 0) return null;
  return addCounters(vector(entry), vector(proof.entry)).map((n, i) => Math.min(n, total[i] - anchor.total[i]));
}

// For an equal timestamp and total, account for an explicit request
// before its cumulative-only repetition, independent of file order.
export function compareCounters(a, b, explicitA = false, explicitB = false) {
  if (!a || !b) return 0;
  return counterSize(a) - counterSize(b) || a[1] - b[1] || a[3] - b[3] || a[0] - b[0] ||
    Number(explicitB) - Number(explicitA);
}

export function codexMeasurement(row, prior) {
  const old = prior.codex?.from, next = row.codex?.from;
  if (!row.codex || next === null || (old != null && next == null)) return prior;
  // A subsequent copy of a last-only request may lack the immediately
  // following snapshot that confirmed its cumulative total.
  if (!row.codex.total && prior.codex?.total && row.replay_key === prior.replay_key) return prior;
  // A later timestamp can refer to a last-only increment on top of an
  // earlier, smaller total. For the same endpoint prefer the narrower
  // measurement rather than letting such a baseline enlarge the delta.
  if (next != null && row.replay_key === prior.replay_key) {
    if (size(prior.entry) < size(row.entry)) return prior;
    if (size(row.entry) < size(prior.entry) && covers(vector(prior.entry), vector(row.entry))) return row;
  }
  return old != null && old > next ? prior : row;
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

function withAnchor(checkpoint, entry, anchor) {
  // 'from' is the last observation subtracted. If that was an increment,
  // also retain the actual cumulative reading on which it was based.
  if (checkpoint.from != null && anchor?.time != null && anchor.time <= checkpoint.from && validTotal(anchor.total) &&
      covers(subtract(checkpoint.total, vector(entry)), anchor.total)) checkpoint.anchor = anchor;
  return checkpoint;
}

export function rememberCounters(entry, total, from, anchor) {
  if (entry.timestamp == null) return;
  // A null total means an explicit last-only increment. Unlike old data
  // without checkpoints we know it must advance the next baseline.
  const checkpoint = { total };
  // A null baseline is pending; it must be resolved or dropped before
  // returning a report or committing the scan. Explicit last usage omits it.
  if (from === null || (from != null && from <= entry.timestamp)) checkpoint.from = from;
  checkpoints.set(entry, withAnchor(checkpoint, entry, anchor));
}

export function codexCounters(entry) {
  return checkpoints.get(entry);
}

export function validCounters(entry, checkpoint) {
  if (entry.client !== 'codex' || typeof entry.sessionId !== 'string' || !Number.isSafeInteger(entry.timestamp)) return false;
  if (checkpoint?.total === null) return Object.keys(checkpoint).length === 1;
  const validTime = t => Number.isSafeInteger(t) && t >= -8640000000000000 && t <= entry.timestamp;
  const validStart = start => validTime(start?.time) && validTotal(start.total) && Object.keys(start).length === 2 &&
    covers(subtract(checkpoint.total, vector(entry)), start.total);
  return validTotal(checkpoint?.total) && Object.keys(checkpoint).every(k => ['total', 'from', 'anchor', 'backupStart', 'deducted'].includes(k)) &&
    (!Object.hasOwn(checkpoint, 'from') || validTime(checkpoint.from)) &&
    (!Object.hasOwn(checkpoint, 'anchor') || (checkpoint.from != null && validStart(checkpoint.anchor) &&
      checkpoint.anchor.time <= checkpoint.from)) &&
    (!Object.hasOwn(checkpoint, 'backupStart') || validStart(checkpoint.backupStart)) &&
    (!Object.hasOwn(checkpoint, 'deducted') || (checkpoint.anchor != null && typeof checkpoint.deducted === 'string' &&
      /^codex:[a-f0-9]{64}$/.test(checkpoint.deducted)));
}

// Last-only observations advance the preceding counter. If its file has
// already gone, recover the old baseline from the saved delta. Increments
// at or before that baseline are already accounted for.
function baselineFor({ entry, codex }, previous, increments) {
  let total = previous?.row.codex.total, anchor, deducted;
  const checkpoint = previous?.row;
  for (const increment of increments) {
    const time = increment.row.entry.timestamp;
    if (codex.from != null && time > codex.from && (!previous || previous.row.entry.timestamp <= codex.from)) {
      const delta = vector(entry);
      const saved = subtract(codex.total, delta);
      if (!total || previous.row.entry.timestamp < codex.from || compareCounters(saved, total) > 0) {
        total = saved;
        anchor = codex.anchor ?? { time: codex.from, total };
        deducted = codex.deducted;
      }
    }
    if (total) {
      anchor ??= { time: previous.row.entry.timestamp, total };
      // Preserve evidence of an actual second subtraction. A subsequent
      // cleanup can remove the later increments needed to reconstruct it.
      if (checkpoint?.codex.from != null && time === anchor.time && time === checkpoint.entry.timestamp &&
          compareCounters(vector(increment.row.entry), vector(checkpoint.entry)) === 0) {
        deducted = increment.row.replay_key;
      }
      total = addCounters(total, vector(increment.row.entry));
      previous = increment;
    }
  }
  return { previous, total, anchor, deducted };
}

function intervalStart({ entry, codex }) {
  if (codex?.from == null) return null;
  if (codex.anchor) return codex.anchor;
  const total = subtract(codex.total, vector(entry));
  return validTotal(total) ? { time: codex.from, total } : null;
}

// A first total has no charge of its own, so it might only survive as
// the starting point of a saved difference. Restore known boundaries in
// chronological order without creating requests or reviving pruned rows.
function includeStarts(timeline) {
  const key = (time, total) => time + ':' + total.join(',');
  const present = new Set();
  for (const { row } of timeline) {
    if (row.codex.total) present.add(key(row.entry.timestamp, row.codex.total));
  }
  function include(start) {
    if (!start) return;
    const id = key(start.time, start.total);
    if (present.has(id)) return;
    present.add(id);
    timeline.push({ baseline: true, row: { entry: { timestamp: start.time }, codex: { total: start.total } } });
  }
  for (let i = timeline.length - 1; i >= 0; i--) {
    const item = timeline[i];
    if (!item.archived) {
      const current = item.observation ?? item.row;
      include(intervalStart(current));
      include(current.codex?.backupStart);
    }
    if (item.prior) {
      include(intervalStart(item.prior));
      include(item.prior.codex?.backupStart);
    }
  }
}

// An explicit request can confirm a later total while an earlier part
// of a restored interval is still missing. Remember the lower bound on
// the surviving checkpoint until the gap is filled. A stored boundary
// isn't a billable request and cannot by itself restore missing tokens.
function protectBackupSpan(source, { billed, corrections }) {
  const { total, backupStart } = source.codex;
  const start = backupStart ?? intervalStart(source);
  if (!start) return;
  let cursor = total, owner, gap = false;
  for (let i = billed.length - 1; i >= 0; i--) {
    const part = billed[i];
    const { entry, codex } = part.row;
    if (entry.timestamp < start.time) break;
    const end = codex.total ?? cursor;
    const before = subtract(end, vector(entry));
    if (!covers(cursor, end) || !covers(before, start.total)) break;
    if (codex.total) owner ??= part;
    if (!covers(end, cursor)) gap = true;
    if (!part.prior?.import_kind && !part.row.import_kind) {
      part.row = { ...part.row, import_kind: 'backup' };
      if (part.archived) corrections.set(part.prior, part);
    }
    cursor = before;
    if (covers(start.total, cursor)) break;
  }
  if (!owner || (!gap && covers(start.total, cursor))) return;
  const { row } = owner;
  if (row.codex.backupStart && covers(start.total, row.codex.backupStart.total)) return;
  owner.row = { ...row, codex: { ...row.codex, backupStart: start } };
  owner.keepExisting = false;
  if (owner.archived) corrections.set(owner.prior, owner);
}

// Equal tokens alone do not identify an earlier request. Check both
// counter bounds as well as the time (including ties at the start).
function inInterval(part, start, end) {
  return !start || (part.entry.timestamp >= start.time && (!part.codex.total ||
    (covers(end, part.codex.total) && covers(subtract(part.codex.total, vector(part.entry)), start.total))));
}

// A start restored from the other scan is not itself a billed event.
// Removing the part of a wider delta explained by the new observations
// can leave usage before that boundary. Keep that portion at the original
// endpoint until an actual request accounts for it.
function earlierGap(source, parts, boundary) {
  if (!boundary?.baseline || !source) return null;
  const start = intervalStart(source);
  if (!start || start.time > boundary.row.entry.timestamp) return null;
  const gap = subtract(boundary.row.codex.total, start.total);
  if (!validTotal(gap) || !counterSize(gap)) return null;
  let amount = vector(source.entry);
  for (let i = parts.length - 1; i >= 0 && inInterval(parts[i].row, start, source.codex.total); i--) {
    amount = subtract(amount, vector(parts[i].row.entry));
    if (!validTotal(amount) || !counterSize(amount)) return null;
  }
  if (!covers(gap, amount)) return null;
  if (counterSize(amount) === size(source.entry)) return source;
  const entry = { ...source.entry, ...tokenFields(amount) };
  const from = Math.max(source.codex.from, parts.at(-1).row.entry.timestamp);
  return { ...source, entry, fingerprint: null, codex: { ...source.codex, from, anchor: start } };
}

// The part resolved by new observations is the original amount minus
// the remaining charge. All four counters have to agree.
function coveredParts(parts, source, remainder, backed, state) {
  const { entry, codex } = source;
  if (remainder && size(entry) <= size(remainder)) return [];
  const remaining = remainder ? subtract(vector(entry), vector(remainder)) : vector(entry);
  const start = intervalStart(source);
  let eligible = false;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i].row;
    if (!inInterval(part, start, codex?.total)) break;
    const amount = vector(part.entry);
    eligible = true;
    for (let j = 0; j < remaining.length; j++) remaining[j] -= amount[j];
    if (remaining.every(n => n === 0)) return parts.splice(i);
    if (remaining.some(n => n < 0)) break;
  }
  if (backed && codex && !codex.backupStart) protectBackupSpan(source, state);
  // Only a confirmed repetition can be an alias of a single earlier
  // request even when one side lacks a complete starting counter.
  return remainder || !eligible ? [] : parts.splice(-1);
}

function linkSaved(match, saved, { used, corrections }) {
  used.add(saved.prior);
  match.prior = saved.prior;
  match.keepExisting = saved.row === saved.prior;
  corrections.delete(saved.prior);
  if (!match.keepExisting || match.row.codex?.from === null) match.row = saved.row;
}

// A last-only observation and a total can be seen in separate scans.
// Persist their ordering as soon as the combined timeline confirms it,
// even when the increment belongs to an archived segment.
function confirmIncrement(increment, total, corrections) {
  increment.row = { ...increment.row, codex: { total } };
  increment.keepExisting = false;
  if (increment.archived) corrections.set(increment.prior, increment);
}

function reviseDelta(item, tokens, codex, corrections) {
  const { row } = item;
  item.row = { ...row, fingerprint: null, entry: { ...row.entry, ...tokens }, codex };
  item.keepExisting = false;
  if (item.archived) corrections.set(item.prior, item);
}

// A live or restored explicit request must confirm the same time,
// endpoint and charge as the saved or incoming difference.
function confirmedAlias(item, actual) {
  if (item.row.codex.from == null || !actual.prior || actual.archived) return false;
  const { codex, entry } = actual.row;
  // An increment at the same time was already subtracted from this
  // delta. An equal amount can represent a gap before that increment.
  const agrees = row => row.codex?.from != null && !(row.codex.anchor && row.codex.from === entry.timestamp) &&
    entry.timestamp === row.entry.timestamp && compareCounters(codex.total, row.codex.total) === 0 &&
    compareCounters(vector(entry), vector(row.entry)) === 0;
  return codex.from === undefined && codex.total && agrees(item.row) && (!item.prior || agrees(item.prior)) &&
    (item.observation?.codex?.from == null || agrees(item.observation));
}

function splitDelta(item, observation, repeated, state, anchor) {
  const { fresh, retained, matches, used, importing, corrections } = state;
  const remainder = repeated ? null : item.row.entry;
  const savedGap = repeated ? earlierGap(item.prior, fresh, anchor) : null;
  const currentGap = repeated && !item.archived ? earlierGap(observation, retained, anchor) : null;
  let unmatched;
  // Carry the saved backup's protection through each partial split. Only
  // reuse its physical row once no charge remains at the original time.
  if (item.prior && (repeated || item.prior.import_kind)) {
    const parts = coveredParts(fresh, item.prior, savedGap?.entry ?? remainder, item.prior.import_kind, state);
    if (savedGap) {
      unmatched = item.prior;
      if (savedGap !== item.prior) corrections.set(unmatched, { row: savedGap, prior: unmatched });
    } else if (repeated) {
      const active = parts.shift();
      if (active) {
        used.add(item.prior);
        active.prior = item.prior;
      } else unmatched = item.prior;
    }
    if (repeated || !importing) {
      const { entry, import_kind, local_state, price_id, price } = item.prior;
      for (const part of parts) part.origin = { entry, import_kind, local_state, price_id, price };
    }
  }
  // In the opposite direction a wider backup can cover saved requests.
  // A wider local delta alone must not make missing history current.
  if (item.archived || (!repeated && !importing)) return;
  const parts = observation.codex?.from == null ? [] :
    coveredParts(retained, observation, currentGap?.entry ?? remainder, importing, state);
  if (currentGap) {
    item.row = currentGap;
    item.prior = unmatched ?? null;
    item.keepExisting = false;
    if (unmatched) corrections.delete(unmatched);
  }
  if (repeated && !parts.length) {
    if (savedGap && !currentGap) {
      item.row = savedGap;
      item.keepExisting = savedGap === unmatched;
      corrections.delete(unmatched);
    } else if (!unmatched && !currentGap) {
      // The saved delta may have gone entirely to other requests. An
      // incoming positive delta with no replacement still represents a
      // different gap. A provisional observation remains unbillable.
      item.prior = null;
      item.row = observation;
      item.keepExisting = false;
    }
    return;
  }
  // The two deltas can refer to disjoint gaps. If the saved one has no
  // replacement, keep it separately rather than transferring its origin.
  if (unmatched && !currentGap) used.delete(unmatched);
  for (const [i, saved] of parts.entries()) {
    const match = repeated && !currentGap && i === 0 ? item : { row: saved.row, supplemental: true };
    if (match.supplemental) matches.push(match);
    linkSaved(match, saved, state);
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
          const tiedBaseline = counts.length === 1 && (codex.from === entry.timestamp ||
            count.prior?.codex?.from === entry.timestamp || count.observation?.codex?.from === entry.timestamp);
          const own = count.baseline || tiedBaseline ? 0 : (known || codex.from === undefined ? size(entry) : 1);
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
export function reconcileCounters(matches, stored, used, importing) {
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
  const corrections = new Map(), aliases = [];
  for (const timeline of sessions.values()) {
    if (!timeline.some(item => item.row.codex.from !== undefined ||
        item.row.codex.backupStart || item.prior?.codex?.backupStart)) continue;
    includeStarts(timeline);
    orderTimeline(timeline);
    let anchor, combined;
    const increments = [], fresh = [], retained = [];
    const state = { fresh, retained, matches, used, corrections, importing, billed: [] };
    for (const item of timeline) {
      if (item.baseline) {
        anchor = item;
        increments.length = 0;
        continue;
      }
      const observation = item.observation ?? item.row;
      const restored = recoveryLimit(item.row, combined, state.billed);
      if (restored && item.row.codex.deducted) {
        // Remove only the proven duplicate, retaining the time and
        // subtraction of any later (possibly pruned) increments.
        const { deducted, ...next } = item.row.codex;
        reviseDelta(item, tokenFields(restored), next, corrections);
      }
      const { entry, codex } = item.row;
      const baseline = codex.from !== undefined ? baselineFor(item.row, anchor, increments) : null;
      const time = baseline?.previous?.row.entry.timestamp;
      let repeated = false;
      if (time != null && (codex.from == null || time >= codex.from)) {
        const tokens = measuredDelta(codex.total, baseline);
        if (tokens && (codex.from === null || size(tokens) < size(entry) || (restored && covers(restored, vector(tokens))))) {
          const next = withAnchor({ total: codex.total, from: time }, tokens, baseline.anchor);
          if (codex.backupStart) next.backupStart = codex.backupStart;
          if (next.anchor && baseline.deducted) next.deducted = baseline.deducted;
          reviseDelta(item, tokens, next, corrections);
        } else repeated = codex.total.every((n, i) => n === baseline.total[i]);
      }
      if (!repeated && item.row.codex.from !== null) state.billed.push(item);
      if (item.prior?.codex?.backupStart) protectBackupSpan(item.prior, state);
      if (importing && !item.archived && observation.codex?.backupStart) protectBackupSpan(observation, state);
      if (repeated && time === entry.timestamp && !baseline.previous.row.codex.total) {
        confirmIncrement(baseline.previous, codex.total, corrections);
      }
      if (repeated && confirmedAlias(item, baseline.previous)) {
        combined = baseline.previous.row;
        if (item.prior) {
          used.add(item.prior);
          aliases.push({ match: baseline.previous, duplicate: item.prior });
        }
        if (!item.archived) {
          baseline.previous.copy = observation;
          item.redundant = true;
        }
      } else if (codex.from != null) splitDelta(item, observation, repeated, state, anchor);
      else if (repeated && !increments.length && anchor?.row.codex.from != null && retained.at(-1) === anchor) {
        // A rollout can rotate down to just a repeat of the saved
        // difference. Its total is still present, so it isn't stale.
        linkSaved(item, retained.pop(), state);
      }
      if (repeated) continue;
      if (codex.total) {
        anchor = item;
        increments.length = 0;
      } else increments.push(item);
      // Another difference can still refer to a gap before the latest
      // checkpoint. Its own interval bounds the eligible observations.
      if (item.archived) retained.push(item);
      else if (!item.prior && item.row.codex.from !== null) fresh.push(item);
    }
  }
  return { corrections: [...corrections.values()], aliases };
}
