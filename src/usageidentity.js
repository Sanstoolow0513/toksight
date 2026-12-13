import { createHash } from 'node:crypto';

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

// Reserve native matches first. A truncated log may contain only the second
// of two identical requests. Never use a content match to steal its sibling.
export function reconcileUsage(stored, incoming) {
  const byKey = new Map(), byId = new Map(), used = new Set();
  const groups = new Map(), replays = new Map();
  for (const row of stored) {
    if (row.source_key) byKey.set(row.source_key, row);
    if (row.replay_key) {
      if (!replays.has(row.replay_key)) replays.set(row.replay_key, []);
      replays.get(row.replay_key).push(row);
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
  const matches = incoming.map((row) => {
    const prior = row.source_key && byKey.get(row.source_key);
    if (prior) {
      if (used.has(prior)) throw new Error('Duplicate native usage identity');
      used.add(prior);
    }
    // Claude can leave only an earlier streaming partial when logs rotate.
    // Apply the collector's largest-observation rule across scans, too.
    const keepExisting = Boolean(prior && row.entry.client === 'claude' &&
      (prior.total_tokens ?? totalTokens(prior.entry)) > totalTokens(row.entry));
    return { row, prior: prior || null, fingerprint: row.fingerprint, keepExisting };
  });
  const assigned = new Set(byId.keys()), next = new Map();
  for (const match of matches) {
    const { row } = match;
    const base = row.fingerprint.split(':')[0];
    if (!match.prior) {
      const eligible = (r) => r && !used.has(r) && (!r.source_key || !row.source_key);
      const exact = byId.get(row.fingerprint);
      if (eligible(exact)) match.prior = exact;
      else {
        // Advance each search only once through a group, even for long runs
        // of identical, timestamp-less requests with different source IDs.
        const group = groups.get(base), index = row.source_key ? 'unkeyed' : 'any';
        while (group && group[index] < group.rows.length) {
          const candidate = group.rows[group[index]++];
          if (eligible(candidate)) { match.prior = candidate; break; }
        }
      }
      if (!match.prior && row.replay_key) {
        const key = row.replay_key;
        // Two independent Gemini sessions may use the exact same message
        // ID and counters. Cross sessions only for a marked import copy.
        if (key.startsWith('gemini-copy:')) match.prior = takeReplay(key.replace('-copy:', ':')) ?? takeReplay(key);
        else if (key.startsWith('gemini:')) match.prior = takeReplay(key.replace(':', '-copy:'));
        else match.prior = takeReplay(key);
        if (match.prior) {
          const knownModel = match.prior.entry?.model ?? match.prior.model;
          match.keepExisting = (key.startsWith('gemini-copy:') && match.prior.replay_key.startsWith('gemini:')) ||
            (row.entry.client === 'codex' && row.entry.model === 'unknown' && knownModel !== 'unknown');
        }
      }
      if (match.prior) used.add(match.prior);
    }
    if (match.prior && match.prior.fingerprint.split(':')[0] === base) {
      match.fingerprint = match.prior.fingerprint;
    } else if (assigned.has(row.fingerprint)) {
      let occurrence = next.get(base) ?? 0;
      while (assigned.has(base + ':' + occurrence)) occurrence++;
      match.fingerprint = base + ':' + occurrence;
      next.set(base, occurrence + 1);
    }
    assigned.add(match.fingerprint);
  }
  return { matches, missing: stored.filter((row) => !used.has(row)) };
}

export function mergeLiveRows(stored, incoming) {
  const { matches, missing } = reconcileUsage(stored, incoming);
  const merged = matches.map(({ prior, row, keepExisting }) => {
    if (keepExisting) return prior;
    const retainCost = prior?.reported_cost && !row.reported_cost;
    const price = prior?.entry.model === row.entry.model ? prior.price : null;
    return { ...row, price, ...(retainCost ? {
      entry: { ...row.entry, costUsd: prior.entry.costUsd }, reported_cost: 1,
    } : {}) };
  });
  return merged.concat(missing);
}
