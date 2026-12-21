// The collection pipeline shared by the CLI, `--json` and the web API:
// pricing + every client parser + filters, with env/home threaded through
// so tests can point the whole pipeline at fixtures. No rendering, no
// command dispatch, no HTTP — importable without loading the web stack.

import os from 'node:os';

import { clients } from './clients/index.js';
import { computeCost, getPricing } from './pricing.js';
import { priceEnabled } from './priceselection.js';
import { databasePath } from './database.js';
import { readStoredUsage, readStoredPriceFor } from './usageimports.js';
import { mergeLiveRows, sourceKey, usageRows } from './usageidentity.js';
import { codexCounters } from './codexcounters.js';
import { validateUsage } from './dbtransfer.js';
import { bindProvider, readProviderBindings } from './providerbindings.js';

// Collects every client, applies filters, prices the result. `env`/`home` are
// threaded through to the parsers and pricing config so tests can point the
// whole pipeline at fixtures. Entries are never mutated here: pricing produces
// copies, so the per-client entry lists keep their pre-estimation amounts.
export async function collectAll(opts, { env = process.env, home = os.homedir(), forSnapshot = false, reportOnly = false } = {}) {
  const warnings = [];
  const savedPriceFor = readStoredPriceFor(databasePath({ env, home }), warnings);
  const basePricing = await getPricing({ offline: opts.offline || savedPriceFor.hasLocalPrices, env, home, selectedSources: savedPriceFor.selectedSources });
  warnings.push(...basePricing.warnings);
  const fallbacks = new WeakMap();
  const currentPriceFor = (model, client, entry) => {
    const current = basePricing.priceFor(model, client, entry);
    return current?.source === 'user' ? current : savedPriceFor(model, client, entry, fallbacks.get(entry)) ?? current;
  };

  const ids = Object.keys(clients);
  // Roots are resolved with the same injected env/home the collectors see,
  // then passed in and echoed through perClient: the `env` command and the
  // empty-state page render exactly what was scanned, without re-asking the
  // registry with process defaults.
  const rootsById = new Map(ids.map((id) => [id, clients[id].sourceRoots({ env, home })]));
  const results = await Promise.allSettled(
    ids.map(async (id) => {
      let invalid = 0;
      const result = await clients[id].collect({
        env, home, roots: rootsById.get(id), includeBaselines: true, onInvalid: () => { invalid++; },
      });
      return { ...result, invalid };
    }),
  );

  const perClient = [];
  const scans = [];
  const all = [];
  ids.forEach((id, i) => {
    const r = results[i];
    let entries = [], problems = [];
    if (r.status === 'fulfilled') {
      problems = [...r.value.warnings];
      const seen = new Set();
      let invalid = r.value.invalid;
      for (const entry of r.value.entries) {
        try {
          validateUsage(entry, entry.costUsd == null ? 0 : 1);
          if (entry.client !== id) { invalid++; continue; }
          const key = sourceKey(entry);
          if (key && seen.has(key)) continue;
          if (key) seen.add(key);
          entries.push(entry);
        } catch { invalid++; }
      }
      if (invalid) problems.push(`${id}: skipped ${invalid} invalid record${invalid === 1 ? '' : 's'}`);
    } else {
      const reason = r.reason instanceof Error ? r.reason.message : String(r.reason);
      problems.push(`${id}: collection failed (${reason})`);
    }
    warnings.push(...problems);
    if (id !== 'xai') scans.push({ id, entries, warnings: problems,
      status: r.status === 'rejected' ? 'failed' : problems.length ? 'partial' : 'ok' });
    perClient.push({ id, label: clients[id].label, roots: rootsById.get(id), entries });
  });

  // A writer reconciles under BEGIN IMMEDIATE. The CLI merges in memory
  // without writing. Only the report dispatcher opts out of loading history
  // outside its filters; env and general callers need complete perClient data.
  const stored = new Map();
  if (!forSnapshot) {
    const filters = reportOnly ? { clients: opts.clients, since: opts.since, until: opts.until } : {};
    if (filters.since != null || filters.until != null) {
      filters.sourceKeys = [];
      const earlier = new Set();
      for (const client of perClient) {
        for (const entry of filterEntries(client.entries, opts).entries) {
          const key = sourceKey(entry);
          if (key) filters.sourceKeys.push(key);
          const from = codexCounters(entry)?.from;
          if (filters.since != null && from !== undefined) earlier.add(entry.sessionId);
        }
      }
      if (!opts.clients || opts.clients.includes('codex')) filters.codexSessions = [...earlier];
    }
    for (const row of readStoredUsage(databasePath({ env, home }), warnings, filters)) {
      if (!stored.has(row.entry.client)) stored.set(row.entry.client, []);
      stored.get(row.entry.client).push(row);
    }
  }
  for (const client of perClient) {
    const { id, entries } = client;
    if (stored.has(id)) {
      const observed = usageRows(entries.map((entry) => ({ entry, reported_cost: entry.costUsd == null ? 0 : 1 })));
      client.entries = mergeLiveRows(stored.get(id), observed).map((row) => {
        const entry = !row.reported_cost && row.entry.costUsd != null ? { ...row.entry, costUsd: null } : row.entry;
        if (priceEnabled(row.price, savedPriceFor.selectedSources)) fallbacks.set(entry, row.price);
        return entry;
      });
    } else if (id === 'codex') {
      // Keep provisional counters in scans for the transaction, never in reports.
      client.entries = entries.filter(entry => codexCounters(entry)?.from !== null);
    }
    // Loop, not spread: `all.push(...entries)` hits the ~65k argument limit
    // on machines with very large histories.
    for (const e of client.entries) all.push(e);
  }

  const pricing = {
    ...basePricing,
    priceFor: currentPriceFor,
    sourceDetails: { ...basePricing.sourceDetails, ...savedPriceFor.sourceDetails },
    sources: { ...basePricing.sources, ...Object.fromEntries(Object.entries(savedPriceFor.sourceDetails ?? {}).map(([source, detail]) => [source, detail.state])) },
  };
  // The snapshot writer persists only original observations. Binding and
  // estimating happen once when it reads the committed union, not twice.
  if (forSnapshot) return { entries: all, warnings, pricing, perClient, scans };
  const bindings = readProviderBindings({ env, home }, warnings);
  const filteredResult = filterEntries(all.map((entry) => {
    const bound = bindProvider(entry, bindings);
    if (fallbacks.has(entry)) fallbacks.set(bound, fallbacks.get(entry));
    return bound;
  }), opts);
  warnings.push(...filteredResult.warnings);
  const reportedCosts = new WeakSet();
  const entries = filteredResult.entries.map((e) => {
    if (e.costUsd != null) reportedCosts.add(e);
    const price = pricing.priceFor(e.model, e.client, e);
    const costUsd = computeCost(e, price);
    if (costUsd === e.costUsd) return e;
    const priced = { ...e, costUsd };
    if (fallbacks.has(e)) fallbacks.set(priced, fallbacks.get(e));
    return priced;
  });

  return { entries, warnings, pricing, perClient, reportedCosts };
}

// Shared by collection and request-scoped dashboard views. No pricing or mutation.
export function filterEntries(all, opts) {
  const warnings = [];
  let filtered = all;
  if (opts.clients) filtered = filtered.filter((e) => opts.clients.includes(e.client));
  if (opts.since != null || opts.until != null) {
    let noTimestamp = 0;
    filtered = filtered.filter((e) => {
      // NaN counts as "no timestamp": `NaN < since` is false, so a numeric
      // null-check would let malformed timestamps through every window.
      if (!Number.isFinite(e.timestamp)) {
        noTimestamp += 1;
        return false;
      }
      if (opts.since != null && e.timestamp < opts.since) return false;
      if (opts.until != null && e.timestamp > opts.until) return false;
      return true;
    });
    // Silent exclusion would look like "no data" — say it instead.
    if (noTimestamp > 0) {
      const noun = noTimestamp === 1 ? 'entry' : 'entries';
      warnings.push(`${noTimestamp} ${noun} without a timestamp were excluded by --since/--until date filtering`);
    }
  }

  return { entries: filtered, warnings };
}
