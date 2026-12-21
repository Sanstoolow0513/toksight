import os from 'node:os';
import path from 'node:path';
import { walkFilesMany, readJsonl } from '../fsutils.js';
import { identifyReplay } from '../usageidentity.js';
import { addCounters, compareCounters, counters, rememberCounters, tokenFields } from '../codexcounters.js';
import { usageObject } from './fields.js';

export const id = 'codex';
export const label = 'Codex CLI';

export function sourceRoots({ env = process.env, home = os.homedir() } = {}) {
  const base = env.CODEX_HOME || path.join(home, '.codex');
  return [path.join(base, 'sessions'), path.join(base, 'archived_sessions')];
}

const rolloutThread = /^rollout-.*-([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i;

async function readRollout(file, onInvalid) {
  const basename = path.basename(file).replace(/\.jsonl(?:\.zst)?$/, '');
  const fileId = rolloutThread.exec(basename)?.[1].toLowerCase();
  let sessionId = fileId;
  let directory = null;
  let providerId = null;
  let model = null;
  const events = [];

  await readJsonl(file, (o) => {
    if (!o) return;
    const payload = o.payload;
    const type = payload?.type || o.type;
    if (type === 'session_meta') {
      const headerId = payload?.id;
      if (typeof headerId === 'string' && headerId.trim()) {
        sessionId ??= headerId;
        // Forks can replay another thread's header in the middle of this file.
        if ((fileId ? headerId.toLowerCase() : headerId) !== sessionId) return;
      }
      if (payload?.cwd) directory = payload.cwd;
      if (typeof payload?.model_provider === 'string') providerId = payload.model_provider;
    } else if (type === 'turn_context') {
      if (payload?.model) model = payload.model;
    } else if (type === 'token_count') {
      const info = payload?.info ?? o.info;
      if (!usageObject(info, onInvalid)) return;
      const total = info.total_token_usage;
      const last = info.last_token_usage;
      if (total == null && last == null) return;
      const cumulative = counters(total), current = counters(last);
      if ((total != null && !cumulative) || (last != null && !current)) {
        onInvalid?.();
        return;
      }
      const time = o.timestamp ? Date.parse(o.timestamp) : null;
      events.push({
        time: Number.isFinite(time) ? time : null, rawTime: o.timestamp,
        model, directory, providerId, total, last, cumulative, current,
      });
    }
  }, onInvalid);
  return { sessionId: sessionId ?? basename, events };
}

// Snapshots in a plain rollout and its archived copy may serialize keys in
// different orders. Keep every token field, including cumulative counters.
function snapshotKey(usage) {
  return usage && Object.keys(usage).sort().map(key => [key, usage[key]]);
}

function mergeSegments(segments) {
  if (segments.length === 1) return segments[0];
  const events = [];
  const kept = new Map();
  for (const segment of segments) {
    const counts = new Map();
    for (const event of segment) {
      const key = JSON.stringify([event.time ?? event.rawTime, snapshotKey(event.total), snapshotKey(event.last)]);
      const index = counts.get(key) ?? 0;
      counts.set(key, index + 1);
      if (!kept.has(key)) kept.set(key, []);
      const copies = kept.get(key);
      const existing = copies[index];
      if (existing) {
        // A segment can start after the original turn context or session header.
        existing.model ??= event.model;
        existing.directory ??= event.directory;
        existing.providerId ??= event.providerId;
      } else {
        copies.push(event);
        events.push(event);
      }
    }
  }
  return events.sort((a, b) => (a.time ?? Infinity) - (b.time ?? Infinity) ||
    compareCounters(a.cumulative, b.cumulative, !!a.current, !!b.current));
}

function appendUsage(entries, sessionId, events, includeBaselines) {
  let previous, derived;
  for (const event of events) {
    const { time, model, directory, providerId, total, last, cumulative, current } = event;
    const baseline = previous;
    // A counter with no known predecessor, including each repetition of
    // it, can still identify a saved charge. Keep those observations for
    // reconciliation without inventing a request for the first total.
    const pending = !current && (!baseline || (baseline.pending && compareCounters(cumulative, baseline.cumulative) === 0));
    if (cumulative) previous = { time, cumulative, pending };
    else if (baseline) previous = {
      time, cumulative: addCounters(baseline.cumulative, current),
      anchor: baseline.anchor ?? { time: baseline.time, total: baseline.cumulative },
    };
    if (pending && (!includeBaselines || time == null)) continue;
    const tokens = pending ? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 }
      : current ? tokenFields(current) : tokenFields(cumulative, baseline.cumulative);
    if (!tokens) {
      // A zero delta normally leaves no row. If it immediately confirms
      // the previous increment at the same millisecond, retain that total
      // on the increment so rotation cannot reverse their known order.
      if (!current && baseline?.increment && time != null && time === baseline.time &&
          compareCounters(baseline.cumulative, cumulative) === 0) {
        rememberCounters(baseline.increment, cumulative);
      }
      continue;
    }
    // A single rollout keeps its original file order. The explicit last
    // can immediately follow the same snapshot without a last field.
    if (derived && current && cumulative && time != null && derived.time === time &&
        compareCounters(derived.cumulative, cumulative) === 0) entries.pop();
    derived = current ? undefined : event;
    const entry = {
      client: id,
      sessionId,
      model: model ?? 'unknown',
      ...(providerId ? { providerId } : {}),
      timestamp: time,
      ...tokens,
      cacheWriteTokens: 0,
      costUsd: null,
      directory,
      title: null,
    };
    if (time != null) identifyReplay(entry, [sessionId, time, snapshotKey(total), snapshotKey(last)]);
    rememberCounters(entry, cumulative, current ? undefined : pending ? null : baseline.time ?? undefined, baseline?.anchor);
    if (!cumulative && previous) previous.increment = entry;
    entries.push(entry);
  }
}

export async function collect({ env, home, roots, onInvalid, includeBaselines = false } = {}) {
  const { files, warnings } = await walkFilesMany(roots ?? sourceRoots({ env, home }), {
    filter: name => /\.jsonl(?:\.zst)?$/.test(name),
  });
  const threads = new Map();
  for (const file of files) {
    try {
      const { sessionId, events } = await readRollout(file, onInvalid);
      if (!threads.has(sessionId)) threads.set(sessionId, []);
      threads.get(sessionId).push(events);
    } catch (err) {
      warnings.push(`codex: cannot read ${file} (${err.message})`);
    }
  }
  const entries = [];
  for (const [sessionId, segments] of threads) {
    appendUsage(entries, sessionId, mergeSegments(segments), includeBaselines);
  }
  return { entries, warnings };
}
