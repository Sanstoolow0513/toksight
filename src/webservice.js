import { collectAll, filterEntries } from './collect.js';
import { activityRange, buildWebExtras } from './webdata.js';
import { buildComparison } from './comparison.js';
import { buildCostCoverage } from './costcoverage.js';
import { resolveWebQuery } from './webquery.js';
import { dateKey, endOfDay, groupingTimezone, localTimezone } from './dates.js';
import { localDate, unpricedModels } from './aggregate.js';
import { createUsageDatabase } from './database.js';
import { getPricing, PRICE_REFRESH_MS } from './pricing.js';
import { PRICE_SOURCES, validPriceSources } from './priceselection.js';
import { resetPriceDatabase } from './pricereset.js';
import { buildPayload, dailyRows, reportVersion } from './payload.js';
import { createGitHubBackup } from './ghsync.js';
import { xaiImportOptions } from './xaiimport.js';

const calendarOptions = new Set(['timezone']);

// The database is loaded before serving. Requests reuse its in-memory snapshot;
// refreshes share a single collection/write and swap only after commit.
export function createWebDataService(base, { collect = collectAll, env, home, database = createUsageDatabase({ env, home }), now = Date.now, genericPricing = getPricing,
  setIntervalImpl = setInterval, clearIntervalImpl = clearInterval, syncFetch, syncApiBase, syncGh } = {}) {
  let inflightRefresh = null;
  let inflightPrices = null;
  let initialized = false;
  let startupPricingWarnings = [];
  let timer = null, closed = false, inflightSetup = null;
  const assertOpen = () => { if (closed) throw new Error('web service is closed'); };
  function autoUpdateEnabled() {
    const { completed, autoUpdate } = database.priceStatus();
    return completed && autoUpdate;
  }
  function schedule() {
    if (timer) clearIntervalImpl(timer);
    timer = null;
    if (!base.offline && autoUpdateEnabled()) {
      timer = setIntervalImpl(() => {
        if (autoUpdateEnabled()) {
          void updatePrices().catch((err) => { if (!closed) startupPricingWarnings = [err.message]; });
        }
      }, 60 * 60 * 1000);
      timer?.unref?.();
    }
  }
  async function refresh() {
    if (!inflightRefresh) {
      const run = Promise.resolve()
        .then(() => collect({ ...base, offline: true, clients: null, since: null, until: null }, { env, home, forSnapshot: true }))
        .then((raw) => { assertOpen(); return database.replace(raw); })
        .then((current) => {
          if (!String(current.pricing.sources.litellm).startsWith('unavailable')) startupPricingWarnings = [];
          return current;
        });
      inflightRefresh = run;
      run.then(() => { if (inflightRefresh === run) inflightRefresh = null; }, () => { if (inflightRefresh === run) inflightRefresh = null; });
    }
    const raw = await inflightRefresh;
    return { refreshedAt: raw.refreshedAt, entries: raw.entries.length, database: database.file, warnings: raw.warnings };
  }
  async function updatePrices(force = false) {
    assertOpen();
    if (force && base.offline) {
      const err = new Error('price updates require an online web session');
      err.status = 400; err.code = 'PRICE_OFFLINE'; throw err;
    }
    if (inflightPrices) return inflightPrices;
    const run = (async () => {
      let current = database.read();
      if (!current) { await refresh(); current = database.read(); }
      const time = now();
      const updates = current.pricing.updates ?? {};
      const selectedSources = database.priceStatus().selectedSources;
      const due = (source) => {
        const fetched = Date.parse(updates[source]?.fetchedAt ?? '');
        const checked = Date.parse(updates[source]?.checkedAt ?? '');
        if (Number.isFinite(checked) && time - checked < 60 * 60 * 1000 && !force) return false;
        return !Number.isFinite(fetched) || time - fetched >= PRICE_REFRESH_MS;
      };
      if (!force && !selectedSources.some(due)) return { updated: false, updates, warnings: [] };
      const records = [], sources = [], details = {}, warnings = [];
      try {
        const generic = await genericPricing({ offline: base.offline, force, env, home, now, selectedSources });
        records.push(...(generic.records ?? []));
        sources.push('user');
        if (records.some((record) => record.source === 'litellm')) sources.push('litellm');
        Object.assign(details, generic.sourceDetails);
        warnings.push(...(generic.warnings ?? []));
      } catch (err) {
        warnings.push(`LiteLLM pricing unavailable; keeping saved prices (${err?.message || err})`);
        details.litellm = { fetchedAt: null, url: null, state: 'unavailable' };
      }
      assertOpen();
      const latest = database.updatePriceCatalog({ records, sourceDetails: details, sources }, new Date(time).toISOString());
      startupPricingWarnings = warnings;
      return { updated: true, updates: latest.pricing.updates, warnings };
    })();
    inflightPrices = run;
    try { return await run; }
    finally { if (inflightPrices === run) inflightPrices = null; }
  }
  async function initialize() {
    if (!database.read()) await refresh();
    if (autoUpdateEnabled()) await updatePrices();
    initialized = true;
    schedule();
  }
  async function snapshot() {
    const current = database.read();
    if (current) return current;
    await refresh();
    return database.read();
  }
  function snapshotInfo(raw) {
    return {
      refreshedAt: raw.refreshedAt, entries: raw.entries.length, historyEntries: raw.historyEntries,
      scans: raw.scans?.filter(scan => !base.clients || base.clients.includes(scan.client)),
    };
  }
  async function reportContext(params, allowed) {
    const time = now();
    let opts;
    try { opts = resolveWebQuery(params, base, time, allowed); }
    catch (err) { err.status = 400; err.code = 'BAD_QUERY'; throw err; }
    // The grid and the selection must both read after any due price update.
    if (inflightPrices) await inflightPrices;
    else if (initialized && autoUpdateEnabled()) await updatePrices();
    const raw = await snapshot();
    const scope = filterEntries(raw.entries, { ...base, clients: opts.clients }).entries;
    return { time, opts, raw, scope };
  }
  const getData = async (params = new URLSearchParams()) => {
    const { time, opts, raw, scope } = await reportContext(params);
    const timezone = opts.timezone;
    const filtered = filterEntries(raw.entries, opts);
    if (opts.days) {
      const wanted = new Set(opts.days);
      const zone = groupingTimezone(timezone);
      filtered.entries = filtered.entries.filter((entry) => wanted.has(dateKey(entry.timestamp, zone)));
    }
    const ctx = { ...raw, opts, entries: filtered.entries, warnings: [...raw.warnings, ...filtered.warnings, ...startupPricingWarnings] };
    return {
      ...buildPayload(ctx),
      ...buildWebExtras(ctx.entries, { top: opts.top, now: time, timezone, since: opts.since, until: opts.until }),
      priceDatabase: { ...database.priceStatus(), offline: Boolean(base.offline), updating: Boolean(inflightPrices) },
      snapshot: snapshotInfo(raw),
      scopeRange: activityRange(scope),
      costCoverage: buildCostCoverage(ctx.entries, raw),
      comparison: buildComparison(scope, opts, base, raw, time),
      view: {
        period: opts.period, today: localDate(time, timezone), availableClients: opts.availableClients,
        since: opts.since == null ? null : localDate(opts.since, timezone), until: opts.until == null ? null : localDate(opts.until, timezone),
        days: opts.days,
        startup: { clients: base.clients, since: base.since == null ? null : localDate(base.since, timezone), until: base.until == null ? null : localDate(base.until, timezone) },
      },
    };
  };
  getData.calendar = async (params = new URLSearchParams()) => {
    const { time, opts, raw, scope } = await reportContext(params, calendarOptions);
    const timezone = opts.timezone ?? localTimezone();
    const until = Math.min(opts.until ?? Infinity, endOfDay(time, timezone));
    const { entries, warnings } = filterEntries(raw.entries, { ...opts, until });
    return {
      version: reportVersion, timezone, view: { today: localDate(time, timezone), availableClients: opts.availableClients },
      scopeRange: activityRange(scope),
      snapshot: snapshotInfo(raw),
      daily: dailyRows(entries, timezone),
      pricing: { updates: raw.pricing.updates ?? {}, unpricedModels: unpricedModels(entries, raw.pricing.priceFor) },
      warnings: [...raw.warnings, ...warnings, ...startupPricingWarnings],
    };
  };
  getData.initialize = initialize;
  getData.refresh = refresh;
  getData.updatePrices = () => updatePrices(true);
  getData.resetPrices = () => {
    assertOpen();
    if (inflightRefresh || inflightPrices || inflightSetup) {
      const err = new Error('Wait for the current refresh, import or price update before resetting prices');
      err.status = 409; err.code = 'PRICE_BUSY'; throw err;
    }
    resetPriceDatabase(database, { env, home });
    startupPricingWarnings = [];
    schedule();
    return getData.priceStatus();
  };
  getData.priceStatus = () => ({ ...database.priceStatus(), availableSources: PRICE_SOURCES, offline: Boolean(base.offline), updating: Boolean(inflightPrices), warnings: startupPricingWarnings });
  getData.prices = (params = new URLSearchParams()) => {
    assertOpen();
    const keys = [...params.keys()], key = params.get('key');
    if (keys.some((name) => name !== 'key') || keys.length > 1 || (key != null && (!key || key.length > 8192))) {
      const err = new Error('invalid price query'); err.status = 400; err.code = 'BAD_QUERY'; throw err;
    }
    return { ...database.priceCatalog(key), offline: Boolean(base.offline), updating: Boolean(inflightPrices), warnings: startupPricingWarnings };
  };
  getData.setup = (options = {}) => {
    if (inflightSetup) return inflightSetup;
    if (typeof options !== 'object' || options == null || Array.isArray(options) ||
      Object.keys(options).some((key) => !['offline', 'autoUpdate', 'selectedSources'].includes(key)) ||
      ['offline', 'autoUpdate'].some((key) => Object.hasOwn(options, key) && typeof options[key] !== 'boolean') ||
      (Object.hasOwn(options, 'selectedSources') && !validPriceSources(options.selectedSources))) {
      const err = new Error('invalid setup options'); err.status = 400; err.code = 'BAD_SETUP'; return Promise.reject(err);
    }
    const run = (async () => {
      await snapshot();
      if (inflightPrices) await inflightPrices;
      if (options.selectedSources) database.selectPriceSources(options.selectedSources);
      let result = { warnings: [] };
      if (!options.offline && !base.offline) result = await updatePrices(true);
      else if (!database.priceStatus().completed && !base.offline) {
        // Continuing locally must not trigger an immediate download on the
        // very next report GET. Automatic checks can start after one hour.
        database.updatePriceCatalog({ records: [], sources: [], sourceDetails: {
          litellm: { fetchedAt: null, state: 'deferred', url: null },
        } }, new Date(now()).toISOString());
      }
      if (options.offline || base.offline) {
        const local = await genericPricing({ offline: true, env, home, selectedSources: [] });
        assertOpen();
        database.updatePriceCatalog({ records: (local.records ?? []).filter((record) => record.source === 'user'),
          sources: ['user'], sourceDetails: {} }, new Date(now()).toISOString());
        result.warnings.push(...(local.warnings ?? []));
      }
      assertOpen();
      database.completeSetup({ autoUpdate: options.autoUpdate ?? database.priceStatus().autoUpdate }, new Date(now()).toISOString());
      schedule();
      return { ...getData.priceStatus(), warnings: result.warnings };
    })();
    inflightSetup = run;
    run.then(() => { if (inflightSetup === run) inflightSetup = null; }, () => { if (inflightSetup === run) inflightSetup = null; });
    return run;
  };
  getData.exportDatabase = async () => {
    await snapshot();
    return database.exportDatabase();
  };
  getData.importDatabase = async (bytes) => {
    // A running scan commits first. Imported events are then protected
    // independently of which log files are still present.
    if (inflightRefresh) await inflightRefresh;
    return database.importDatabase(bytes);
  };
  getData.importXai = async (bytes, params = new URLSearchParams()) => {
    const options = xaiImportOptions(params);
    if (inflightRefresh) await inflightRefresh;
    if (inflightPrices) await inflightPrices;
    assertOpen();
    return database.importXai(bytes, options);
  };
  // GitHub backup: status and settings are local; upload and restore are
  // explicit user actions. Restore waits for a running scan like an import.
  const githubBackup = createGitHubBackup({ env, home, database, now, offline: Boolean(base.offline),
    ...(syncFetch ? { fetchImpl: syncFetch } : {}), ...(syncApiBase ? { apiBase: syncApiBase } : {}), ...(syncGh ? { ghRunner: syncGh } : {}) });
  getData.syncStatus = (params = new URLSearchParams()) => { assertOpen(); return githubBackup.status({ refresh: params.get('refresh') === '1' }); };
  getData.syncConfig = (input) => { assertOpen(); return githubBackup.configure(input); };
  getData.syncUpload = async () => { assertOpen(); await snapshot(); return githubBackup.upload(); };
  getData.syncRestore = async () => {
    assertOpen();
    await snapshot();
    if (inflightRefresh) await inflightRefresh;
    return githubBackup.restore({ importDatabase: (bytes) => { assertOpen(); return database.importDatabase(bytes); } });
  };
  getData.close = () => { closed = true; if (timer) clearIntervalImpl(timer); timer = null; database.close(); };
  return getData;
}
