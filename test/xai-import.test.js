import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { xaiRateLabel, xaiSelection } from '../frontend/lib/xaiImport.js';
import { parseXaiCsv } from '../src/clients/xai.js';
import { collectAll } from '../src/collect.js';
import { createUsageDatabase } from '../src/database.js';
import { readDatabaseBackup } from '../src/dbtransfer.js';
import { createPriceLookup, priceRecord, storedPriceFor } from '../src/pricecatalog.js';
import { createWebDataService } from '../src/webservice.js';

const sample = readFileSync(new URL('./fixtures/xai/unified-usage.csv', import.meta.url));
const [header, first, second] = sample.toString().split(/\r?\n/);
const base = { offline: true, clients: null, since: null, until: null, top: 20 };
const raw = (records = []) => ({
  entries: [], warnings: [], pricing: { sources: {}, records, priceFor: createPriceLookup(records), configDir: '/fixture' },
});
const rate = (name, provider, input) => priceRecord({
  source: provider ? 'litellm' : 'user', name, provider, input, output: input * 2, cacheRead: input / 10, cacheWrite: input * 3,
});
const grok = rate('xai/grok-4.7', 'xai', 1);
const opus = rate('claude-opus-5-5', 'anthropic', 2);
const gemini = rate('gemini/gemini-4-neon', 'google', 3);
const build = rate('xai/grok-build-latest', 'xai', 4);
const prices = [grok, opus, gemini, build];

function fixture(t) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'toksight-xai-'));
  const context = { env: { TOKSIGHT_CONFIG_DIR: home }, home };
  const database = createUsageDatabase(context);
  t.after(() => { database.close(); rmSync(home, { recursive: true, force: true }); });
  return { database, ...context };
}

test('unified export accepts BOM, reordered columns, CRLF, quoted lines, numbers and explicit offsets', () => {
  const csv = Buffer.from('\ufeffUsage,Model,Event Time,Product,Charge Category,Billing Item ID,Extra\r\n\r\n' +
    '"{""Prompt text tokens"":1,\r\n""Cached prompt text tokens"":""5""}",grok-4.7,2026-03-08T01:30:00-08:00,grok-chat,usage,bill-1,"a, ""b"""\r\n' +
    '"{""Completion text tokens"":4}",named-model,2026-03-08T10:00:00Z,grok-build,usage,bill-2,');
  const { rows } = parseXaiCsv(csv);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].entry.timestamp, Date.parse('2026-03-08T09:30:00Z'));
  assert.equal(rows[0].entry.cacheReadTokens, 5);
  assert.equal(rows[1].entry.outputTokens, 4);
  assert.equal(rows[1].entry.model, 'named-model');
});

test('xAI skips malformed and unsupported records; structural errors reject the entire file', () => {
  const result = parseXaiCsv(Buffer.from([
    header, first, second.replace('sample-b', ''), second.replace('2026-08-29', '2026-02-30'),
    second.replace('20:20:10.123Z', '20:20:10'), second.replace('""8""', '""-1""'), second.replace('""8""', '1.2'),
    second.replace('""8""', 'null'), second.replace('""8""', '9007199254740992'), second.replace('""8""', '""1e2""'),
    second.replace('""8""', 'invalid'), second.replace('cached-prompt-text-tokens', 'Prompt text tokens'),
    'truncated,record', second.replace('usage,included', 'credit,included'), second.replace('cursor', 'unsupported'),
  ].join('\n')));
  assert.equal(result.rows.length, 1);
  assert.deepEqual(result.skipped, { invalid: 11, unsupported: 2, empty: 0 });
  for (const bad of [Buffer.from([0xff]), '', 'bad,csv', header.replace('Usage,', 'Model,'), header + '\n' + first + '\n"broken',
    header + '\n"unexpected"data', header + '\nbad"quotes']) {
    assert.throws(() => parseXaiCsv(Buffer.from(bad)), { status: 400, code: 'BAD_XAI_CSV' });
  }
});

test('xAI reference prices stay client- and provider-scoped, with user and exact effort prices first', () => {
  const lookup = createPriceLookup(prices);
  for (const [model, expected] of [
    ['grok-bot-default', opus], ['claude-opus-5-5-medium', opus], ['gemini-4-neon-xhigh', gemini], ['grok-4.7-xhigh', grok],
  ]) {
    assert.equal(lookup(model, 'xai'), expected);
    assert.equal(storedPriceFor(model, expected, null, 'xai'), null, 'an old snapshot cannot supply a missing current rate');
    assert.equal(lookup(model, 'opencode'), null);
    assert.equal(lookup(model, 'xai', { providerId: 'proxy' }), null);
    assert.equal(createPriceLookup([rate(expected.name.split('/').at(-1), 'openai', 10)])(model, 'xai'), null);
  }
  const override = rate('claude-opus-5-5', null, 10);
  const exact = rate('xai/grok-4.7-xhigh', 'xai', 10);
  const priced = createPriceLookup([...prices, override, exact]);
  assert.equal(priced('grok-bot-default', 'xai'), override);
  assert.equal(priced('grok-4.7-xhigh', 'xai'), exact);
  assert.equal(priced('other/grok-4.7-xhigh', 'xai'), null);
  assert.equal(priced('grok-4.7-fast', 'xai'), null);
});

test('preview is read-only, selected imports are atomic and duplicates use billing IDs, not token counts', async (t) => {
  const ctx = fixture(t);
  const db = ctx.database;
  const initial = db.replace(raw(prices));
  const get = createWebDataService(base, { ...ctx, now: () => Date.parse('2026-09-01T12:00Z') });
  const observer = createUsageDatabase({ file: db.file });
  try {
    assert.equal(observer.read().entries.length, 0);
    const preview = await get.importXai(sample, new URLSearchParams('preview=1'));
    assert.equal(db.read(), initial);
    assert.equal(preview.imported, 0);
    assert.equal(preview.newEntries, 8);
    assert.doesNotMatch(JSON.stringify(preview), /sample-a|demo@|example-user|billingItemHash/);
    const totals = xaiSelection(preview.products, preview.products.map((p) => p.id));
    assert.equal(totals.totalTokens, 253);
    assert.equal(totals.pricedRequests, 7);
    assert.equal(totals.firstAt, preview.firstAt);
    assert.equal(totals.latestAt, preview.latestAt);
    assert.deepEqual(totals.unpricedModels, ['composer-2.5']);
    assert.equal(xaiSelection(preview.products, []).firstAt, null);
    assert.equal(xaiSelection(preview.products, ['grok-chat']).totalTokens, 104);
    const chat = await get.importXai(sample, new URLSearchParams('products=grok-chat'));
    assert.deepEqual([chat.imported, chat.excluded], [2, 6]);
    assert.equal(observer.read().entries.length, 2);
    const confirmed = await get.importXai(sample);
    assert.deepEqual([confirmed.imported, confirmed.duplicates], [6, 2]);
    const repeated = await get.importXai(Buffer.from([header, second, first, first.replace('""40""', '""400""')].join('\n')));
    assert.deepEqual([repeated.imported, repeated.duplicates], [0, 3]);
    assert.equal(observer.read().entries.length, 8);
    const report = await get(new URLSearchParams('client=xai&timezone=America/Los_Angeles'));
    assert.deepEqual(Object.keys(report.clients), ['xai']);
    assert.deepEqual(report.sessions, []);
    assert.deepEqual(report.daily.map((r) => [r.date, r.requests]), [['2026-08-28', 2], ['2026-08-29', 1], ['2026-08-30', 5]]);
    assert.deepEqual((await get.calendar(new URLSearchParams('timezone=America/Los_Angeles'))).daily, report.daily);
    assert.equal(report.cacheHitRate, 166 / (42 + 166));
    assert.equal(report.totals.totalTokens, 253);
    assert.equal(report.totals.costUsd, totals.costUsd);
    assert.equal(report.costCoverage.sources.reported.requests, 0);
    assert.equal(report.costCoverage.sources.litellm.requests, 7);
    assert.equal(report.costCoverage.unpricedRequests, 1);
    assert.equal(report.models.find((m) => m.model === 'grok-bot-default').costUsd, 58);
    assert.equal(report.models.find((m) => m.model === 'grok-build-latest').costUsd, 100);
    assert.equal(report.models.find((m) => m.model === 'Gemini 4 Neon').costUsd, 36.9);
    assert.deepEqual(report.models.find((m) => m.model === 'Grok 4.7').modelIds, ['grok-4.7', 'grok-4.7-xhigh']);
    const hints = report.pricing.modelRates.map((rate) => xaiRateLabel(rate, (key) => key)).filter(Boolean);
    assert.deepEqual(hints, ['xaiOpusPrice', 'xaiBuildPrice']);
    assert.equal(xaiRateLabel({ client: 'xai', model: 'grok-bot-default', modelId: 'grok-bot-default', source: 'user' }, (key) => key), null);
    assert.deepEqual(db.priceCatalog().models.find((m) => m.names.includes('claude-opus-5-5')).usedAs,
      ['claude-opus-5-5-medium', 'grok-bot-default']);
    for (const query of ['preview=0', 'products=', 'products=cursor,unknown', 'products=cursor&products=grok-bot', 'unknown=1']) {
      await assert.rejects(get.importXai(sample, new URLSearchParams(query)), { code: 'BAD_QUERY' });
    }
    await assert.rejects(get.importXai(Buffer.from('bad csv')), { code: 'BAD_XAI_CSV' });
    assert.equal(db.read().entries.length, 8);
  } finally { observer.close(); get.close(); }
});

test('current prices, not CSV charges or price history, drive xAI estimates across refresh, CLI, backup and restart', async (t) => {
  const ctx = fixture(t);
  const db = ctx.database;
  db.replace(raw(prices), '2026-08-01T00:00:00.000Z');
  assert.equal(db.importXai(sample).imported, 8);
  const changed = [...prices.filter((r) => r !== opus), rate('claude-opus-5-5', 'anthropic', 8)];
  db.updatePriceCatalog({ records: changed, sources: ['litellm'] }, '2026-10-01T00:00:00.000Z');
  const bot = (entries) => entries.find((e) => e.model === 'grok-bot-default');
  assert.equal(bot(db.read().entries).costUsd, 232);
  assert.equal(db.read().pricing.priceFor('claude-opus-5-5', 'claude', bot(db.read().entries)).input, 2);
  const collected = await collectAll({ ...base, clients: ['xai'] }, ctx);
  assert.equal(collected.entries.length, 8);
  assert.equal(bot(collected.entries).costUsd, 232);
  assert.equal(collected.reportedCosts.has(bot(collected.entries)), false);
  assert.equal(db.replace(collected).entries.length, 8);
  const sql = new DatabaseSync(db.file, { readOnly: true });
  try {
    assert.equal(sql.prepare("SELECT count(*) AS n FROM usage_events WHERE client='xai'").get().n, 8);
    assert.equal(sql.prepare("SELECT count(*) AS n FROM usage_sources WHERE local_state IS NULL AND import_kind='xai' AND price_id IS NULL").get().n, 8);
  } finally { sql.close(); }
  const backup = db.exportDatabase();
  assert.equal(readDatabaseBackup(backup).rows.length, 8);
  for (const text of ['sample-a', 'example-user', 'demo@example.invalid', 'Billing Item ID']) assert.equal(backup.includes(text), false);
  const target = createUsageDatabase({ file: ':memory:' });
  try {
    assert.equal(target.importDatabase(backup).imported, 8);
    assert.equal(target.importXai(sample).duplicates, 8);
    assert.equal(target.importDatabase(backup).duplicates, 8);
    assert.equal(bot(target.read().entries).costUsd, 232);
    target.updatePriceCatalog({ records: [grok], sources: ['litellm'] });
    assert.equal(bot(target.read().entries).costUsd, null, 'do not reuse the historical or backup price if Opus leaves the catalog');
    target.resetPrices();
    assert.equal(target.read().entries.length, 8);
    assert.ok(target.read().entries.every((e) => e.costUsd === null));
  } finally { target.close(); }
  db.close();
  const reopened = createUsageDatabase(ctx);
  try {
    assert.equal(reopened.read().entries.length, 8);
    assert.equal(reopened.importXai(sample).duplicates, 8);
  } finally { reopened.close(); }
});

test('an xAI import waits for a running scan and never replaces other agents or expands the startup scope', async (t) => {
  const ctx = fixture(t);
  const local = {
    client: 'codex', model: 'fixture', sessionId: 'local', directory: null, title: null,
    timestamp: Date.parse('2026-08-29T04:00:00Z'), inputTokens: 11, outputTokens: 1,
    cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: null,
  };
  let finish;
  const scan = new Promise((resolve) => { finish = resolve; });
  const get = createWebDataService({ ...base, clients: ['codex'] }, { ...ctx, collect: () => scan });
  try {
    const refreshing = get.refresh();
    const importing = get.importXai(sample);
    await Promise.resolve();
    assert.equal(ctx.database.read(), null);
    finish({ ...raw(prices), entries: [local] });
    assert.equal((await refreshing).entries, 1);
    assert.equal((await importing).imported, 8);
    assert.equal((await get()).totals.totalTokens, 12);
    assert.equal((await get(new URLSearchParams('client=xai'))).totals.requests, 0);
    assert.equal((await get.refresh()).entries, 9);
    const all = await collectAll(base, ctx);
    assert.equal(all.entries.length, 9, 'CLI keeps the last local record alongside imported history');
    assert.equal(all.perClient.find((client) => client.id === 'xai').entries.length, 8);
  } finally { get.close(); }
});

test('empty and duplicate-only imports are no-ops, and bad writes roll back every row', (t) => {
  const { database: db } = fixture(t);
  assert.equal(db.importXai(Buffer.from(header)).imported, 0);
  assert.equal(db.read(), null);
  const sql = new DatabaseSync(db.file);
  try {
    sql.exec("CREATE TRIGGER fail_import BEFORE INSERT ON usage_sources WHEN (SELECT count(*) FROM usage_sources) = 1 BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
    assert.throws(() => db.importXai(sample), /test rollback/);
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM usage_events').get().n, 0);
    sql.exec('DROP TRIGGER fail_import');
  } finally { sql.close(); }
  const result = db.importXai(Buffer.from([header, first, first].join('\n')));
  assert.deepEqual([result.imported, result.duplicates], [1, 1]);
  const initial = db.read();
  assert.equal(initial.entries.length, 1);
  assert.equal(db.importXai(Buffer.from([header, first].join('\n'))).imported, 0);
  assert.equal(db.read(), initial);
});

test('backups reject a tampered xAI identity or reported cost before merging', (t) => {
  const { database: db, home } = fixture(t);
  db.importXai(sample);
  const original = db.exportDatabase();
  const file = path.join(home, 'changed.sqlite');
  for (const update of [
    "SET extra_json = json_set(extra_json, '$.billingItemHash', 'bad')",
    "SET extra_json = json_set(extra_json, '$.billingItemHash', lower(hex(randomblob(32))))",
    "SET cost_usd = 10, reported_cost = 1",
  ]) {
    writeFileSync(file, original);
    const sql = new DatabaseSync(file);
    try { sql.exec('UPDATE usage_events ' + update); } finally { sql.close(); }
    assert.throws(() => db.importDatabase(readFileSync(file)), { code: 'BAD_DATABASE' });
  }
  assert.equal(db.read().entries.length, 8);
});
