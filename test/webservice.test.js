import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, cp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createWebDataService as createService } from '../src/webservice.js';
import { resolveWebQuery } from '../src/webquery.js';
import { buildCostCoverage } from '../src/costcoverage.js';
import { getPricing } from '../src/pricing.js';
import { parseArgs } from '../src/args.js';
import { calendarDaysBetween, parseDateArg } from '../src/dates.js';
import { localDate } from '../src/aggregate.js';
import { createWebServer } from '../src/webserver.js';
import { createUsageDatabase } from '../src/database.js';

const base = parseArgs(['--offline']);
const now = () => new Date(2026, 8, 8, 12).getTime();
const at = (day) => new Date(2026, 8, day, 12).getTime();
const entry = (over = {}) => ({ client: 'claude', model: 'model-a', sessionId: 's1', timestamp: at(8), inputTokens: 100, outputTokens: 10, reasoningTokens: 0, cacheReadTokens: 50, cacheWriteTokens: 0, costUsd: 1, directory: null, title: null, ...over });
const raw = (entries) => ({ entries, warnings: [], perClient: [], reportedCosts: new WeakSet(), pricing: { priceFor: () => ({ source: 'user' }), sources: { user: true }, configDir: '/fixture' } });
const memoryDatabase = () => { const database = createUsageDatabase({ file: ':memory:' }); database.completeSetup(); return database; };
const createWebDataService = (base, options) => createService(base, { genericPricing: async ({ now }) => ({ records: [], warnings: [],
  sourceDetails: { litellm: { fetchedAt: new Date(now()).toISOString(), state: 'fresh', url: 'https://example.test/litellm' } } }), ...options });
const service = (entries, opts = base) => createWebDataService(opts, { collect: async () => raw(entries), database: memoryDatabase(), now });
const query = (text) => new URLSearchParams(text);

test('calendar daily rows and footer match the scoped report across DST and midnight', async (t) => {
  let time = Date.parse('2026-11-02T07:59:59Z');
  const start = Date.parse('2026-11-01T08:30:00Z');
  const end = Date.parse('2026-11-02T08:30:00Z');
  const get = createWebDataService({ ...base, since: start, until: end, clients: ['claude'] }, {
    database: memoryDatabase(), now: () => time, collect: async () => raw([
      entry({ timestamp: start - 1 }), entry({ timestamp: start }), entry({ timestamp: start + 3600000 }),
      entry({ client: 'codex', timestamp: start }), entry({ timestamp: null }),
      entry({ timestamp: end }), entry({ timestamp: end + 1 }),
    ]),
  });
  t.after(() => get.close());
  const zone = query('timezone=America/Los_Angeles');
  const calendar = await get.calendar(zone);
  const report = await get(query('period=custom&since=2026-11-01&until=2026-11-01&timezone=America/Los_Angeles'));
  for (const key of ['daily', 'scopeRange', 'timezone', 'version', 'snapshot', 'warnings']) assert.deepEqual(calendar[key], report[key]);
  for (const key of ['updates', 'unpricedModels']) assert.deepEqual(calendar.pricing[key], report.pricing[key]);
  assert.deepEqual(calendar.view.availableClients, report.view.availableClients);
  assert.deepEqual(calendar.scopeRange, { firstAt: start, lastAt: end });
  assert.equal(calendar.daily[0].requests, 2);
  assert.equal(calendar.daily[0].sessions, 1);
  const again = await get.calendar(zone);
  assert.deepEqual(again.daily, calendar.daily);
  assert.notEqual(again.daily, calendar.daily, 'each request owns its daily rows');
  const tokyo = await get.calendar(query('timezone=Asia/Tokyo'));
  assert.equal(tokyo.view.today, '2026-11-02');
  assert.deepEqual(tokyo.daily.map((r) => r.requests), [2, 1]);
  assert.deepEqual((await get.calendar(zone)).daily, calendar.daily);
  time = Date.parse('2026-11-02T08:00:00Z');
  assert.deepEqual((await get.calendar(zone)).daily.map((r) => r.requests), [2, 1]);
  for (const params of ['timezone=', 'timezone=bogus', 'timezone=UTC&timezone=UTC', 'period=all']) {
    await assert.rejects(get.calendar(query(params)), { status: 400, code: 'BAD_QUERY' });
  }
});

test('calendar and selection wait for the same automatic price update before reading usage', async (t) => {
  let time = Date.parse('2026-10-01T12:00:00Z'), calls = 0;
  const usage = entry({ client: 'codex', model: 'gpt-test', timestamp: time, costUsd: null });
  const rate = { scope: 'default', source: 'litellm', provider: 'openai', modelId: usage.model, name: usage.model,
    input: 0.01, cacheRead: 0, cacheWrite: 0, output: 0 };
  const get = createWebDataService(parseArgs([]), {
    database: memoryDatabase(), now: () => time, collect: async () => raw([usage]),
    genericPricing: async () => {
      calls++;
      return { records: calls === 1 ? [] : [rate], sourceDetails: { litellm: { fetchedAt: new Date(time).toISOString(), state: 'fresh' } } };
    },
  });
  t.after(() => get.close());
  await get.initialize();
  const zone = query('timezone=UTC');
  assert.equal((await get.calendar(zone)).daily[0].pricedRequests, 0);
  time = Date.parse('2026-10-09T12:00:00Z');
  const [calendar, selection] = await Promise.all([
    get.calendar(zone),
    get(query('period=custom&since=2026-10-01&until=2026-10-01&timezone=UTC')),
  ]);
  assert.equal(calls, 2);
  assert.equal(calendar.daily[0].costUsd, 1);
  assert.deepEqual(calendar.daily, selection.daily);
  assert.deepEqual(calendar.pricing.updates, selection.pricing.updates);
  assert.deepEqual(calendar.pricing.unpricedModels, []);
  time = Date.parse('2026-10-17T12:00:00Z');
  await get.calendar(zone);
  assert.equal(calls, 3, 'the calendar also checks for updates without a selection request');
});

test('both reports wait for in-flight manual pricing even when automatic updates are off', async (t) => {
  const database = memoryDatabase();
  database.completeSetup({ autoUpdate: false });
  const get = createWebDataService(parseArgs([]), { database, now, collect: async () => raw([entry()]) });
  t.after(() => get.close());
  await get.initialize();
  assert.deepEqual((await get.calendar()).pricing.updates, {});
  const [update, report, calendar] = await Promise.all([get.updatePrices(), get(), get.calendar()]);
  assert.equal(update.updates.litellm.fetchedAt, new Date(now()).toISOString());
  assert.deepEqual(report.pricing.updates, update.updates);
  assert.deepEqual(calendar.pricing.updates, update.updates);
});

test('calendar reads the new committed snapshot even if its refresh timestamp is unchanged', async (t) => {
  const db = memoryDatabase();
  const get = createWebDataService(base, { database: db, now });
  t.after(() => get.close());
  const refreshedAt = new Date(now()).toISOString();
  db.replace(raw([]), refreshedAt);
  const empty = await get.calendar();
  assert.deepEqual(empty.daily, []);
  assert.deepEqual(empty.scopeRange, { firstAt: null, lastAt: null });
  db.replace(raw([entry()]), refreshedAt);
  const filled = await get.calendar();
  assert.equal(filled.snapshot.refreshedAt, empty.snapshot.refreshedAt);
  assert.equal(filled.daily[0].totalTokens, 160);
  db.updatePriceCatalog({ records: [], sources: [], sourceDetails: { litellm: { fetchedAt: refreshedAt, state: 'fresh' } } }, refreshedAt);
  assert.equal((await get.calendar()).pricing.updates.litellm.fetchedAt, refreshedAt);
  const donor = memoryDatabase();
  t.after(() => donor.close());
  const imported = raw([entry({ timestamp: at(7), sessionId: 'imported', costUsd: null })]);
  imported.pricing.priceFor = () => null;
  donor.replace(imported);
  await get.importDatabase(donor.exportDatabase());
  assert.deepEqual((await get.calendar()).daily.map((r) => r.totalTokens), [160, 160]);
});

test('timezone queries align filtering, daily/hourly series and comparisons without sharing zone state', async () => {
  const time = Date.parse('2026-09-30T01:00:00Z');
  const get = createWebDataService(base, { database: memoryDatabase(), now: () => time, collect: async () => raw([
    entry({ timestamp: Date.parse('2026-09-29T15:59:59Z'), inputTokens: 1 }),
    entry({ timestamp: Date.parse('2026-09-29T16:00:00Z'), inputTokens: 2 }),
    entry({ timestamp: time, inputTokens: 4 }),
    entry({ timestamp: Date.parse('2026-09-30T16:00:00Z'), inputTokens: 8 }),
  ]) });
  try {
    const [shanghai, la] = await Promise.all([
      get(query('period=today&timezone=Asia%2FShanghai')),
      get(query('period=today&timezone=America%2FLos_Angeles')),
    ]);
    assert.equal(shanghai.timezone, 'Asia/Shanghai');
    assert.equal(shanghai.view.today, '2026-09-30');
    assert.equal(shanghai.totals.requests, 2);
    assert.equal(shanghai.totals.inputTokens, 6);
    assert.deepEqual(shanghai.daily.map((r) => r.date), ['2026-09-30']);
    assert.equal(shanghai.hourly[0].requests, 1);
    assert.equal(shanghai.hourly[9].requests, 1);
    assert.equal(shanghai.selection.rows[0].requests, 2);
    assert.equal(shanghai.comparison.previous.totals.requests, 1);
    assert.equal(la.view.today, '2026-09-29');
    assert.equal(la.totals.requests, 3);
    assert.deepEqual(la.daily.map((r) => r.date), ['2026-09-29']);
    assert.equal(la.hourly[18].requests, 1);
    const month = await get(query('period=month&timezone=Asia%2FShanghai'));
    assert.deepEqual(month.monthly.map((r) => r.month), ['2026-09']);
    const again = await get(query('period=today&timezone=Asia%2FShanghai'));
    assert.deepEqual(again.hourly, shanghai.hourly);
    for (const q of ['timezone=bogus', 'timezone=', 'timezone=UTC&timezone=Asia%2FShanghai']) {
      await assert.rejects(get(query(q)), (err) => err.status === 400 && err.code === 'BAD_QUERY');
    }
  } finally { get.close(); }
});

test('a 25-hour reporting day includes both repeated hours and keeps startup scope', async () => {
  const get = createWebDataService(base, { database: memoryDatabase(), now: () => Date.parse('2026-11-01T20:00:00Z'), collect: async () => raw([
    entry({ timestamp: Date.parse('2026-11-01T08:30:00Z') }),
    entry({ timestamp: Date.parse('2026-11-01T09:30:00Z') }),
    entry({ timestamp: Date.parse('2026-11-02T07:59:59Z') }),
    entry({ timestamp: Date.parse('2026-11-02T08:00:00Z') }),
  ]) });
  try {
    const data = await get(query('period=custom&since=2026-11-01&until=2026-11-01&timezone=America%2FLos_Angeles'));
    assert.equal(data.totals.requests, 3);
    assert.equal(data.hourly.length, 24);
    assert.equal(data.hourly[1].requests, 2);
    assert.equal(data.hourly[23].requests, 1);
    assert.equal(data.comparison.days, 1);
    const scoped = resolveWebQuery(query('period=today&timezone=Asia%2FShanghai'), { ...base, since: Date.parse('2026-09-30T00:00:00Z') }, Date.parse('2026-09-30T01:00:00Z'));
    assert.equal(scoped.since, Date.parse('2026-09-30T00:00:00Z'));
  } finally { get.close(); }
});

test('concurrent initial requests share collection; later reads use the committed snapshot until refresh', async () => {
  let count = 0, release;
  const gate = new Promise((resolve) => { release = resolve; });
  const get = createWebDataService(base, { now, database: memoryDatabase(), collect: async () => {
    count++; await gate;
    return raw([entry(), entry({ client: 'codex', costUsd: 3, sessionId: 's2' })]);
  } });
  const a = get(query('client=claude')), b = get(query('client=codex'));
  await Promise.resolve(); release();
  const [claude, codex] = await Promise.all([a, b]);
  assert.equal(count, 1);
  assert.deepEqual(Object.keys(claude.clients), ['claude']);
  assert.deepEqual(Object.keys(codex.clients), ['codex']);
  assert.equal(claude.totals.costUsd, 1); assert.equal(codex.totals.costUsd, 3);
  await get(query('client=claude')); assert.equal(count, 1);
  await get.refresh(); assert.equal(count, 2);
  await get(query('client=claude')); assert.equal(count, 2);
  assert.ok((await get()).snapshot.refreshedAt);
  get.close();
});

test('LiteLLM updates weekly, manual updates bypass the interval and failures retain saved rates', async () => {
  let time = Date.parse('2026-09-24T12:00:00Z');
  let genericCalls = 0, fail = false;
  const database = memoryDatabase();
  const get = createWebDataService(parseArgs([]), {
    now: () => time, database, collect: async () => raw([]),
    genericPricing: async ({ selectedSources }) => {
      assert.deepEqual(selectedSources, ['litellm']);
      genericCalls++;
      if (fail) throw new Error('offline upstream');
      return { records: [{ scope: 'default', source: 'litellm', provider: 'openai', modelId: 'gpt-test', name: 'gpt-test',
        input: 1e-6, cacheRead: 1e-6, cacheWrite: 1e-6, output: 1e-6 }],
      sourceDetails: { litellm: { fetchedAt: new Date(time).toISOString(), state: 'refreshed', url: 'https://example.test/litellm' } }, warnings: [] };
    },
  });
  try {
    await get.initialize();
    assert.equal(genericCalls, 1);
    time += 6 * 24 * 60 * 60 * 1000;
    await get(); assert.equal(genericCalls, 1);
    time += 2 * 24 * 60 * 60 * 1000;
    await get(); assert.equal(genericCalls, 2);
    await get.updatePrices(); assert.equal(genericCalls, 3);
    time += 8 * 24 * 60 * 60 * 1000;
    fail = true;
    const failed = await get.updatePrices();
    assert.match(failed.warnings[0], /LiteLLM pricing unavailable/);
    assert.equal(database.read().pricing.priceFor('gpt-test', 'codex').input, 1e-6);
    assert.equal(database.read().pricing.updates.litellm.state, 'unavailable');
    const attempts = genericCalls;
    await get(); assert.equal(genericCalls, attempts, 'failed automatic updates back off for an hour');
    time += 60 * 60 * 1000;
    await get(); assert.equal(genericCalls, attempts + 1);
  } finally { get.close(); }
});

test('offline web sessions reject a manual network price update', async () => {
  const get = service([]);
  try {
    await assert.rejects(get.updatePrices(), (err) => err.status === 400 && err.code === 'PRICE_OFFLINE');
  } finally { get.close(); }
});

test('a failed refresh keeps the previous committed snapshot', async () => {
  let count = 0;
  const get = createWebDataService(base, { now, database: memoryDatabase(), collect: async () => {
    if (++count === 2) throw new Error('fixture failure');
    return raw([entry({ costUsd: count })]);
  } });
  await get.initialize();
  await assert.rejects(get.refresh(), /fixture failure/);
  assert.equal((await get()).totals.requests, 1);
  assert.equal((await get()).totals.costUsd, 1);
  await get.refresh();
  assert.equal((await get()).totals.costUsd, 3);
  get.close();
});

test('invalid dates, ranges, agents and duplicate parameters fail before collection', async () => {
  let count = 0;
  const get = createWebDataService(base, { now, database: memoryDatabase(), collect: async () => { count++; return raw([]); } });
  for (const value of ['period=bad', 'since=2026-02-30', 'since=2026-13-01', 'since=2026-09-09&until=2026-09-08', 'client=unknown', 'client=constructor', 'client=__proto__', 'client=', 'period=custom', 'period=7d&since=2026-09-01', 'since=2026-09-01&since=2026-09-02', 'offline=true']) {
    await assert.rejects(get(query(value)), (err) => err.status === 400 && err.code === 'BAD_QUERY', value);
  }
  await assert.rejects(get.calendar(query('period=all')), { status: 400, code: 'BAD_QUERY' });
  assert.equal(count, 0);
  assert.throws(() => parseDateArg('2026-02-30', 'start'), /invalid date/);
  get.close();
});

test('filters intersect the startup scope; previous periods outside it are unavailable', async () => {
  const opts = parseArgs(['--offline', '--client', 'claude', '--since', '2026-09-05', '--until', '2026-09-07']);
  const get = service([entry({ timestamp: at(4) }), entry({ timestamp: at(6) }), entry({ client: 'codex', timestamp: at(6) }), entry({ timestamp: at(8) })], opts);
  const data = await get(query('period=30d'));
  assert.equal(data.totals.requests, 1);
  assert.deepEqual(data.view.availableClients.map((agent) => agent.id), ['claude']);
  assert.equal(data.view.since, '2026-09-05'); assert.equal(data.view.until, '2026-09-07');
  assert.equal(data.comparison.reason, 'startup-range');
  assert.equal((await get(query('client=codex'))).totals.requests, 0);
  const empty = await get(query('since=2026-09-08'));
  assert.equal(empty.totals.requests, 0); assert.equal(empty.comparison.reason, 'empty-range');
});

test('scopeRange spans the whole startup scope regardless of the requested period', async () => {
  const opts = parseArgs(['--offline', '--since', '2026-09-02']);
  const get = service([entry({ timestamp: at(1) }), entry({ timestamp: at(3) }), entry({ client: 'codex', timestamp: at(7) }), entry({ timestamp: null })], opts);
  const month = await get(query('period=custom&since=2026-09-05&until=2026-09-30'));
  assert.equal(month.totals.requests, 1);
  assert.equal(month.activityRange.firstAt, at(7));
  assert.deepEqual(month.scopeRange, { firstAt: at(3), lastAt: at(7) });
  assert.deepEqual((await get(query('client=claude'))).scopeRange, { firstAt: at(3), lastAt: at(3) });
  assert.deepEqual((await service([])()).scopeRange, { firstAt: null, lastAt: null });
});

test('historical selected charts agree with all filtered slices and missing timestamps warn', async () => {
  const entries = [entry({ timestamp: at(1) }), entry({ timestamp: at(2) }), entry({ timestamp: at(3) }), entry({ timestamp: null }), entry({ client: 'codex', timestamp: at(1) })];
  const data = await service(entries)(query('client=claude&period=custom&since=2026-09-01&until=2026-09-02'));
  assert.equal(data.totals.requests, 2);
  assert.equal(data.models[0].requests, 2);
  assert.equal(data.clients.claude.requests, 2);
  assert.equal(data.monthly[0].requests, 2);
  assert.equal(data.topSessions[0].requests, 2);
  assert.deepEqual(data.selection.rows.map((row) => row.date), ['2026-09-01', '2026-09-02']);
  assert.equal(data.selection.rows.reduce((sum, row) => sum + row.tokens, 0), data.totals.totalTokens);
  assert.equal(data.selection.heatmap.days.reduce((sum, row) => sum + row.tokens, 0), data.totals.totalTokens);
  assert.equal(data.costCoverage.requests, 2);
  assert.ok(data.warnings.some((warning) => warning.includes('without a timestamp')));
});

test('long selected charts are capped without capping totals or comparison', async () => {
  const data = await service([entry({ timestamp: new Date(2024, 0, 1).getTime() }), entry()])(query('since=2024-01-01&until=2026-09-08'));
  assert.equal(data.totals.requests, 2);
  assert.equal(data.selection.rows.length, 366);
  assert.equal(data.selection.truncated, true);
  assert.ok(data.comparison.days > 366);
});

test('comparison includes discontinued and newly used models and reconciles their deltas', async () => {
  const entries = [entry({ timestamp: at(1), model: 'old-only', costUsd: 4 }), entry({ timestamp: at(7), model: 'new-only', costUsd: 9 }), entry({ client: 'codex', timestamp: at(1), costUsd: 2 }), entry({ client: 'codex', timestamp: at(7), costUsd: 1 })];
  const { comparison: c } = await service(entries)(query('period=7d'));
  assert.equal(c.days, 7);
  assert.equal(localDate(c.current.since), '2026-09-02');
  assert.equal(localDate(c.previous.since), '2026-08-26');
  assert.equal(localDate(c.previous.until), '2026-09-01');
  assert.equal(c.delta.costUsd, 4);
  assert.equal(c.byClient.reduce((sum, row) => sum + row.costDelta, 0), 4);
  assert.equal(c.byModel.reduce((sum, row) => sum + row.costDelta, 0), 4);
  assert.equal(c.byModel.find((row) => row.model === 'old-only').costDelta, -4);
  assert.equal(c.partialCurrent, true);
});

test('zero baseline, missing records, unknown costs and pooled cache ratios are explicit', async () => {
  const data = await service([entry({ timestamp: at(7), costUsd: null }), entry({ timestamp: at(8), inputTokens: 50, cacheReadTokens: 150 }), entry({ timestamp: null })])(query('period=7d'));
  assert.equal(data.comparison.costChangePercent, null);
  assert.equal(data.comparison.previous.totals.requests, 0);
  assert.equal(data.comparison.current.costCoverage.unpricedRequests, 1);
  assert.equal(data.comparison.current.cacheHitRate, 200 / 350);
  assert.equal(data.comparison.delta.cacheHitRate, null);
  assert.equal(data.costCoverage.unpricedRequests, 1);
});

test('rounding noise is not reported as a cost change', async () => {
  const data = await service([entry({ timestamp: at(1), costUsd: 0.1 }), entry({ timestamp: at(1), costUsd: 0.2 }), entry({ costUsd: 0.3 })])(query('period=7d'));
  assert.equal(data.comparison.delta.costUsd, 0);
  assert.equal(data.comparison.costChangePercent, 0);
  assert.equal(data.comparison.byModel[0].costDelta, 0);
});

test('real collection preserves agent-reported cost provenance alongside computed estimates', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'toksight-provenance-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { TOKSIGHT_CONFIG_DIR: path.join(home, 'pricing'), OPENCODE_PATH: path.join(home, 'opencode') };
  const messages = path.join(env.OPENCODE_PATH, 'storage', 'message', 'sess1');
  await mkdir(messages, { recursive: true });
  await cp(new URL('./fixtures/opencode/storage/message/sess1/msg1.json', import.meta.url), path.join(messages, 'msg1.json'));
  const project = path.join(home, '.claude', 'projects', 'fixture');
  await mkdir(project, { recursive: true });
  await writeFile(path.join(project, 'session.jsonl'), JSON.stringify({ type: 'assistant', sessionId: 'claude-fixture', timestamp: '2026-09-08T10:00:00Z', message: { id: 'm', model: 'claude-sonnet-4', usage: { input_tokens: 100, output_tokens: 10 } } }));
  await mkdir(env.TOKSIGHT_CONFIG_DIR, { recursive: true });
  await writeFile(path.join(env.TOKSIGHT_CONFIG_DIR, 'pricing.json'), JSON.stringify({ 'claude-sonnet-4': { input: 3, output: 15 } }));
  const get = createWebDataService(base, { home, env, now });
  const data = await get();
  assert.ok(data.costCoverage.sources.reported.requests > 0);
  assert.equal(data.costCoverage.sources.user.requests, 1);
  assert.equal(data.costCoverage.sources.reported.costUsd, data.clients.opencode.costUsd);
  get.close();
});

test('calendar comparisons keep equal day counts through DST', async (t) => {
  const previousTZ = process.env.TZ;
  process.env.TZ = 'America/New_York';
  t.after(() => { if (previousTZ == null) delete process.env.TZ; else process.env.TZ = previousTZ; });
  const spring = new Date(2026, 2, 9, 12).getTime();
  assert.equal(calendarDaysBetween(new Date(2026, 2, 7), new Date(2026, 2, 9)), 2);
  const get = createWebDataService(base, { database: memoryDatabase(), collect: async () => raw([]), now: () => spring });
  const data = await get(query('since=2026-03-07&until=2026-03-09'));
  assert.equal(data.comparison.days, 3);
  assert.equal(localDate(data.comparison.previous.since), '2026-03-04');
  assert.equal(localDate(data.comparison.previous.until), '2026-03-06');
  assert.equal(data.selection.rows.length, 3);
  assert.notEqual(data.comparison.current.until - data.comparison.current.since, data.comparison.previous.until - data.comparison.previous.since);
  get.close();
});

test('cost coverage separates reports, estimates, unpriced requests and actual cache fallbacks', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'toksight-cost-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { TOKSIGHT_CONFIG_DIR: home };
  await writeFile(path.join(home, 'pricing.json'), JSON.stringify({ custom: { input: 2, output: 4 }, explicit: { input: 2, output: 4, cacheRead: 2, cacheWrite: 2 } }));
  await mkdir(path.join(home, 'cache'));
  await writeFile(path.join(home, 'cache', 'litellm-pricing.json'), JSON.stringify({ fetchedAt: Date.now(), data: { remote: { mode: 'chat', litellm_provider: 'openai', input_cost_per_token: 0.000002, output_cost_per_token: 0.000004 } } }));
  const pricing = await getPricing({ home, env, selectedSources: ['litellm'] }); // Fresh local fixture: no fetch.
  const reported = entry({ client: 'opencode', model: 'custom', costUsd: 7 });
  const coverage = buildCostCoverage([
    reported, entry({ model: 'custom' }), entry({ model: 'explicit' }), entry({ client: 'codex', model: 'remote' }), entry({ model: 'claude-sonnet-4', cacheReadTokens: 0 }), entry({ costUsd: null }),
  ], { pricing, reportedCosts: new WeakSet([reported]) });
  assert.equal(coverage.sources.reported.costUsd, 7);
  assert.equal(coverage.sources.user.requests, 2);
  assert.equal(coverage.sources.litellm.requests, 1);
  assert.equal(coverage.sources.unknown.requests, 1); // claude-sonnet-4 has no fetched or user price.
  assert.equal(coverage.cacheFallbackRequests, 2); // explicit equal prices and reported costs are not fallbacks.
  assert.equal(coverage.unpricedRequests, 1);
});

test('web API forwards filters and returns useful 400 errors', async () => {
  const server = createWebServer({ port: 0, outDir: os.tmpdir(), getData: service([entry(), entry({ client: 'codex' })]) });
  const { url } = await server.start();
  try {
    const selected = await fetch(url + '/api/data?client=codex&period=7d');
    assert.equal(selected.status, 200);
    assert.deepEqual(Object.keys((await selected.json()).clients), ['codex']);
    const invalid = await fetch(url + '/api/data?since=2026-02-30');
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).code, 'BAD_QUERY');
  } finally { await server.close(); }
});

test('days= keeps only the listed local days of the range, in the report time zone', async () => {
  const get = createWebDataService(base, { database: memoryDatabase(), now: () => Date.parse('2026-09-10T12:00:00Z'), collect: async () => raw([
    entry({ timestamp: Date.parse('2026-09-01T10:00:00Z'), inputTokens: 1 }),
    entry({ timestamp: Date.parse('2026-09-03T10:00:00Z'), inputTokens: 2 }),
    entry({ timestamp: Date.parse('2026-09-05T10:00:00Z'), inputTokens: 4 }),
    // 2026-09-06 in Shanghai, 2026-09-05 in Los Angeles.
    entry({ timestamp: Date.parse('2026-09-05T20:00:00Z'), inputTokens: 8 }),
  ]) });
  try {
    const all = await get(query('period=custom&since=2026-09-01&until=2026-09-06&timezone=Asia%2FShanghai'));
    assert.equal(all.totals.inputTokens, 15);
    assert.equal(all.view.days, null);
    const picked = await get(query('period=custom&since=2026-09-01&until=2026-09-06&timezone=Asia%2FShanghai&days=2026-09-06,2026-09-01,2026-09-01'));
    assert.equal(picked.totals.inputTokens, 9);
    assert.deepEqual(picked.daily.map((r) => r.date), ['2026-09-01', '2026-09-06']);
    assert.deepEqual(picked.view.days, ['2026-09-01', '2026-09-06'], 'sorted and de-duplicated');
    assert.deepEqual(picked.selection.rows.map((row) => row.requests), [1, 0, 0, 0, 0, 1]);
    assert.deepEqual(picked.selection.byAgent.map((row) => row.clients), [{ claude: 61 }, {}, {}, {}, {}, { claude: 68 }]);
    assert.deepEqual(picked.trend.filter((row) => row.requests), picked.selection.rows.filter((row) => row.requests));
    assert.deepEqual(picked.trendByAgent[30].filter((row) => row.tokens), picked.selection.byAgent.filter((row) => row.tokens));
    assert.deepEqual(picked.heatmap.days.filter((row) => row.requests), picked.selection.heatmap.days.filter((row) => row.requests));
    const la = await get(query('period=custom&since=2026-09-01&until=2026-09-06&timezone=America%2FLos_Angeles&days=2026-09-05'));
    assert.equal(la.totals.inputTokens, 12, 'days follow the requested zone');
    const outside = await get(query('period=custom&since=2026-09-01&until=2026-09-02&days=2026-09-05'));
    assert.equal(outside.totals.requests, 0, 'days never widen since/until');
    for (const value of ['days=', 'days=2026-09-31', 'days=2026-9-01', 'days=2026-09-01,', 'days=2026-09-01&days=2026-09-02', 'days=2026-09-01,x',
      'days=' + Array.from({ length: 4001 }, () => '2026-09-01').join(',')]) {
      await assert.rejects(get(query('period=custom&since=2026-09-01&until=2026-09-06&' + value)), (err) => err.status === 400 && err.code === 'BAD_QUERY', value.slice(0, 40));
    }
  } finally { get.close(); }
  assert.deepEqual(resolveWebQuery(query('period=all'), base).days, null);
});

test('web API returns 400 for a malformed days list', async () => {
  const server = createWebServer({ port: 0, outDir: os.tmpdir(), getData: service([entry()]) });
  const { url } = await server.start();
  try {
    const bad = await fetch(url + '/api/data?period=custom&since=2026-09-01&until=2026-09-08&days=2026-02-30');
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).code, 'BAD_QUERY');
    const ok = await fetch(url + '/api/data?period=custom&since=2026-09-01&until=2026-09-08&days=2026-09-08');
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).totals.requests, 1);
  } finally { await server.close(); }
});
