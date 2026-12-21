import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { codexCounters, codexMeasurement, reconcileCounters } from './codexcounters.js';

// Source IDs identify successive versions of a request. Keep the opaque hash
// separate from public usage fields and from the portable v1 fingerprint.
const sourceKeys = new WeakMap();
const replayKeys = new WeakMap();
const hash = (values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');

export function identifyUsage(entry, id) {
  if ((typeof id === 'string' && id) || Number.isSafeInteger(id)) {
    sourceKeys.set(entry, entry.client + ':' + hash([entry.client, entry.sessionId, id]));
  }
  return entry;
}

export function sourceKey(entry) {
  return sourceKeys.get(entry) ?? null;
}

// Replays can cross session boundaries (Gemini imports), or lack a turn
// header (Codex archives). They are not unique IDs: preserve multiplicity.
export function identifyReplay(entry, identity, copy = false) {
  replayKeys.set(entry, entry.client + (copy ? '-copy:' : ':') + hash(identity));
  return entry;
}

export function xaiFingerprint(entry) {
  return 'xai:' + entry.billingItemHash;
}

export function usageIdentity(entry) {
  return hash([
    entry.client, entry.sessionId, entry.timestamp, entry.model,
    entry.inputTokens, entry.outputTokens, entry.reasoningTokens,
    entry.cacheReadTokens, entry.cacheWriteTokens,
  ]);
}

// The rollout omits the reasoning subset of output. Keep the full portable
// fingerprint, and match on the four billable counters only across layouts.
export function zcodeReplayKey(entry, rollout) {
  return (rollout ? 'zcode-rollout:' : 'zcode:') + usageIdentity({ ...entry, reasoningTokens: 0 });
}

export function identifyZcode(entry, rollout) {
  replayKeys.set(entry, zcodeReplayKey(entry, rollout));
  return entry;
}

function replayKey(row) {
  if (row.replay_key || row.entry.client !== 'zcode') return row.replay_key;
  // v1 did not tag layouts. Non-zero reasoning and session metadata only
  // came from SQLite; an older rollout has neither.
  const { reasoningTokens, directory, title } = row.entry;
  return zcodeReplayKey(row.entry, !reasoningTokens && directory == null && title == null);
}

export function usageRows(rows) {
  const counts = new Map();
  return rows.map((row) => {
    const { entry } = row;
    if (entry.client === 'xai') return { ...row, entry, fingerprint: xaiFingerprint(entry) };
    const identity = usageIdentity(entry);
    const occurrence = counts.get(identity) ?? 0;
    counts.set(identity, occurrence + 1);
    return { ...row, entry, source_key: row.source_key ?? sourceKey(entry),
      replay_key: row.replay_key ?? replayKeys.get(entry) ?? null,
      codex: row.codex ?? codexCounters(entry),
      fingerprint: identity + ':' + occurrence };
  });
}

// A v1 scan could include rows from usage_imports. Preserve the union and
// reported-cost priority, and remember both origins rather than copying data.
export function mergeLegacyRows(local, imported) {
  const merged = new Map(usageRows(local).map((r) => [r.fingerprint, r.entry.client === 'xai'
    ? { ...r, local_state: null, import_kind: 'xai' } : { ...r, local_state: 'current' }]));
  for (const row of imported) {
    const previous = merged.get(row.fingerprint);
    const selected = previous && (previous.reported_cost || !row.reported_cost) ? previous : row;
    merged.set(row.fingerprint, { ...selected, price_json: row.price_json, price: row.price,
      local_state: previous?.local_state ?? null, import_kind: row.entry.client === 'xai' ? 'xai' : 'backup' });
  }
  return [...merged.values()];
}

const totalTokens = (entry) => entry.inputTokens + entry.outputTokens + entry.cacheReadTokens + entry.cacheWriteTokens;

function replayContext(first, other) {
  const providerId = first.providerId ?? other.providerId;
  return {
    model: first.model === 'unknown' ? other.model : first.model,
    directory: first.directory ?? other.directory, title: first.title ?? other.title,
    ...(providerId != null ? { providerId } : {}),
  };
}

function mergeReplay(row, prior, importing) {
  // Prefer SQLite across ZCode layouts, but accept refreshed metadata in
  // the same layout. Either Codex segment can lack session or turn headers.
  const isCodex = row.entry.client === 'codex';
  const wasDb = replayKey(prior)?.startsWith('zcode:');
  const isDb = replayKey(row)?.startsWith('zcode:');
  const keepContext = !isCodex && wasDb !== isDb ? wasDb : importing;
  const primary = keepContext ? prior : row;
  const first = primary.entry, other = keepContext ? row.entry : prior.entry;
  const measurement = isCodex ? codexMeasurement(row, prior) : primary;
  const keepCost = importing && (prior.reported_cost || !row.reported_cost);
  const entry = {
    ...measurement.entry, ...replayContext(first, other), costUsd: keepCost ? prior.entry.costUsd : row.entry.costUsd,
  };
  return {
    ...row, entry, codex: measurement.codex,
    fingerprint: entry.model === measurement.entry.model ? measurement.fingerprint : null,
    replay_key: isCodex ? row.replay_key ?? prior.replay_key : replayKey(primary),
    ...(entry.model !== row.entry.model ? { price: null, price_json: 'null' } : {}),
  };
}

function selectObservation(match, importing) {
  const { row, prior } = match;
  if (!prior) return;
  match.keepExisting = importing;
  if (row.entry.client === 'claude' && row.source_key && row.source_key === prior.source_key) {
    // A backup may complete an earlier imported streaming partial, but
    // must not replace corrected observations from this machine.
    const growth = totalTokens(row.entry) - totalTokens(prior.entry);
    match.keepExisting = importing ? Boolean(prior.local_state) || growth <= 0 : growth < 0;
  } else if (row.entry.client === 'zcode' || row.entry.client === 'codex') {
    // Keep each side's original baseline and amount when combining them.
    if (row.codex) match.observation = row;
    match.row = mergeReplay(row, prior, importing);
    match.keepExisting = false;
  } else if (row.replay_key?.startsWith('gemini-copy:') && prior.replay_key?.startsWith('gemini:')) {
    match.keepExisting = true;
  } else if (row.replay_key?.startsWith('gemini:') &&
      prior.replay_key === row.replay_key.replace(':', '-copy:')) {
    // Once an original arrives, consume the copy. Otherwise another real
    // session with the same message and counters could claim it again.
    match.keepExisting = false;
  }
}

// A difference and its explicit replacement have different replay keys.
// Preserve the replacement's measurement, but complete its session headers
// just as we would for a direct replay. A model change needs a new identity.
function fillCounterContext(match, source) {
  const selected = match.keepExisting ? match.prior : match.row;
  const context = replayContext(selected.entry, source.entry);
  if (Object.keys(context).every(k => selected.entry[k] === context[k])) return;
  const takeCharge = match.keepExisting && source.reported_cost && !selected.reported_cost;
  match.row = {
    ...selected,
    entry: { ...selected.entry, ...context, ...(takeCharge ? { costUsd: source.entry.costUsd } : {}) },
    ...(takeCharge ? { reported_cost: 1 } : {}),
    ...(selected.entry.model !== context.model ? {
      fingerprint: null, price: source.price ?? null, price_json: source.price_json ?? 'null',
    } : {}),
  };
  match.keepExisting = false;
}

// Fold provenance before retiring a confirmed pair of Codex aliases.
// Prefer the explicit request's identity and keep any trusted charge.
function combineOrigins({ match, duplicate }) {
  fillCounterContext(match, duplicate);
  const prior = match.prior;
  const usePrice = prior.price_id == null && prior.entry.model === duplicate.entry.model;
  match.prior = {
    ...prior,
    import_kind: prior.import_kind ?? duplicate.import_kind,
    local_state: duplicate.local_state === 'current' ? 'current' : prior.local_state ?? duplicate.local_state,
    ...(usePrice ? { price_id: duplicate.price_id, price: duplicate.price } : {}),
    ...(!prior.reported_cost && duplicate.reported_cost ? {
      reported_cost: 1, entry: { ...prior.entry, costUsd: duplicate.entry.costUsd },
    } : {}),
  };
  match.keepExisting = false;
}

// A native ID or a Codex snapshot is stronger evidence than the normalized
// counters. Older records with neither may still match by fingerprint.
const hasIdentity = row => row.source_key || (row.entry.client === 'codex' && row.replay_key);

// Reserve native matches first. A truncated log may contain only the second
// of two identical requests. Never use a content match to steal its sibling.
export function reconcileUsage(stored, incoming, { importing = false } = {}) {
  const byKey = new Map(), byId = new Map(), used = new Set();
  const groups = new Map(), replays = new Map();
  for (const row of stored) {
    if (row.source_key) byKey.set(row.source_key, row);
    const key = replayKey(row);
    if (key) {
      if (!replays.has(key)) replays.set(key, []);
      replays.get(key).push(row);
    }
    byId.set(row.fingerprint, row);
    const base = row.fingerprint.split(':')[0];
    if (base === 'xai') continue;
    if (!groups.has(base)) groups.set(base, { rows: [], any: 0, unkeyed: 0 });
    groups.get(base).rows.push(row);
  }
  for (const group of replays.values()) group.reverse();
  function takeReplay(key) {
    const group = replays.get(key);
    while (group?.length) {
      const candidate = group.pop();
      if (!used.has(candidate)) return candidate;
    }
    return null;
  }
  let matches = incoming.map((row) => {
    const prior = row.entry.client === 'codex' && row.replay_key ? takeReplay(row.replay_key)
      : row.source_key && byKey.get(row.source_key);
    if (prior) {
      if (used.has(prior)) throw new Error('Duplicate native usage identity');
      used.add(prior);
    }
    return { row, prior: prior || null, keepExisting: false };
  });
  for (const match of matches) {
    const { row } = match;
    const base = row.fingerprint.split(':')[0];
    if (!match.prior) {
      const eligible = (r) => r && !used.has(r) && (!hasIdentity(r) || !hasIdentity(row));
      const exact = byId.get(row.fingerprint);
      if (eligible(exact)) match.prior = exact;
      else {
        // Advance each search only once through a group, even for long runs
        // of identical, timestamp-less requests with different source IDs.
        const group = groups.get(base), index = hasIdentity(row) ? 'unkeyed' : 'any';
        while (group && group[index] < group.rows.length) {
          const candidate = group.rows[group[index]++];
          if (eligible(candidate)) { match.prior = candidate; break; }
        }
      }
      if (match.prior) used.add(match.prior);
    }
  }
  // Only relax identity across layouts / imported copies once all exact
  // occurrences have been reserved. Independent Gemini originals stay separate.
  for (const match of matches) {
    if (!match.prior) {
      const key = replayKey(match.row);
      if (key?.startsWith('gemini-copy:')) match.prior = takeReplay(key.replace('-copy:', ':')) ?? takeReplay(key);
      else if (key?.startsWith('gemini:')) match.prior = takeReplay(key.replace(':', '-copy:'));
      else if (key?.startsWith('zcode-rollout:')) match.prior = takeReplay(key.replace('-rollout:', ':'));
      else if (key?.startsWith('zcode:')) match.prior = takeReplay(key.replace(':', '-rollout:'));
      if (match.prior) used.add(match.prior);
    }
    selectObservation(match, importing);
  }
  const { corrections, aliases } = reconcileCounters(matches, stored, used, importing);
  const missing = stored.filter(row => !used.has(row));
  matches = matches.filter(match => !match.redundant && match.row.codex?.from !== null);
  // The final counters, including unresolved backup ranges, are known
  // only after the whole session has been reconciled.
  for (const match of matches) {
    const { prior, origin, copy } = match;
    if (copy) {
      fillCounterContext(match, copy);
      if (copy.reported_cost && !prior?.reported_cost && !match.row.reported_cost) {
        match.row = { ...match.row, reported_cost: 1, entry: { ...match.row.entry, costUsd: copy.entry.costUsd } };
        match.keepExisting = false;
      }
    }
    const source = prior ?? origin;
    if (source && match.row.entry.client === 'codex' && source.replay_key !== match.row.replay_key) {
      fillCounterContext(match, match.keepExisting ? match.row : source);
    }
    const { row } = match;
    if (importing && prior && !match.keepExisting && (row.entry.client === 'codex' || row.entry.client === 'zcode')) {
      match.keepExisting = isDeepStrictEqual(row.entry, prior.entry) &&
        isDeepStrictEqual(row.codex, prior.codex) && row.replay_key === prior.replay_key;
    }
  }
  for (const alias of aliases) combineOrigins(alias);
  const assigned = new Set(byId.keys()), next = new Map();
  function assignFingerprint(match) {
    const { row } = match;
    const fingerprint = row.fingerprint ?? usageIdentity(row.entry) + ':0';
    const base = fingerprint.split(':')[0];
    if (match.prior && (match.keepExisting || match.prior.fingerprint.split(':')[0] === base)) {
      match.fingerprint = match.prior.fingerprint;
    } else if (assigned.has(fingerprint)) {
      let occurrence = next.get(base) ?? 0;
      while (assigned.has(base + ':' + occurrence)) occurrence++;
      match.fingerprint = base + ':' + occurrence;
      next.set(base, occurrence + 1);
    } else match.fingerprint = fingerprint;
    assigned.add(match.fingerprint);
  }
  for (const match of matches) assignFingerprint(match);
  for (const correction of corrections) assignFingerprint(correction);
  return { matches, missing, corrections, aliases };
}

export function mergeLiveRows(stored, incoming) {
  const { matches, missing, corrections } = reconcileUsage(stored, incoming);
  const merged = matches.map(({ prior, origin, row, keepExisting }) => {
    if (keepExisting) return prior;
    const retainCost = prior?.reported_cost && !row.reported_cost;
    const source = prior ?? origin;
    const price = source?.entry.model === row.entry.model ? source.price : row.price ?? null;
    return { ...row, price, ...(retainCost ? {
      entry: { ...row.entry, costUsd: prior.entry.costUsd }, reported_cost: 1,
    } : {}) };
  });
  const revised = new Map(corrections.map(({ prior, row }) => [prior, row]));
  return merged.concat(missing.map(row => revised.get(row) ?? row));
}
