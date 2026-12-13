import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createUsageDatabase } from '../src/database.js';
import { readDatabaseBackup } from '../src/dbtransfer.js';
import { runDatabaseTransfer } from '../src/dbcommand.js';
import { parseArgs } from '../src/args.js';
import { collectAll } from '../src/collect.js';
import { priceRecord } from '../src/pricecatalog.js';
import { buildCostCoverage } from '../src/costcoverage.js';
import { createWebDataService } from '../src/webservice.js';
import { readStoredPriceFor } from '../src/usageimports.js';
import { historyPriceKey, priceSignature } from '../src/pricehistory.js';

const rate = { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0.001, source: 'user' };
const entry = (extra = {}) => ({ client: 'opencode', sessionId: 'one', model: 'backup-only', timestamp: Date.parse('2026-08-12T12:00:00Z'),
  inputTokens: 100, outputTokens: 20, reasoningTokens: 0, cacheReadTokens: 10, cacheWriteTokens: 0,
  costUsd: 0.141, directory: 'C:\\project', title: 'portable', ...extra });
const collected = (entries, reported = []) => ({ entries, warnings: [], reportedCosts: new WeakSet(reported),
  pricing: { sources: { user: true }, configDir: '/fixture', priceFor: () => rate,
    records: [priceRecord({ ...rate, name: 'backup-only' })] } });
async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'toksight-transfer-test-'));
  const cleanup = [];
  t.after(async () => { for (const close of cleanup) close(); await rm(dir, { recursive: true, force: true }); });
  const file = path.join(dir, 'usage.sqlite');
  const env = { TOKSIGHT_CONFIG_DIR: dir, CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), CODEX_HOME: path.join(dir, 'codex'),
    OPENCODE_PATH: path.join(dir, 'opencode'), ZCODE_HOME: path.join(dir, 'zcode'), KIMI_CODE_HOME: path.join(dir, 'kimi') };
  return { dir, file, env, home: dir, cleanup };
}

test('SQLite backup includes WAL and prices; merging is durable, idempotent and portable again', async (t) => {
  const ctx = await fixture(t);
  const source = createUsageDatabase({ file: path.join(ctx.dir, 'source.sqlite') });
  const target = createUsageDatabase({ file: ctx.file });
  const observer = createUsageDatabase({ file: ctx.file });
  const third = createUsageDatabase({ file: ':memory:' });
  ctx.cleanup.push(() => { source.close(); target.close(); observer.close(); third.close(); });
  const reported = entry({ sessionId: 'reported', costUsd: 4 });
  source.replace(collected([entry(), entry(), reported], [reported]));
  const local = entry({ sessionId: 'target-only', costUsd: 7 });
  target.replace(collected([local, entry()], [local]));
  assert.equal(observer.read().entries.length, 2);
  const bytes = source.exportDatabase();
  assert.equal(bytes.subarray(0, 16).toString(), 'SQLite format 3\0');
  const first = target.importDatabase(bytes);
  assert.deepEqual([first.imported, first.duplicates, first.entries], [2, 1, 4]);
  assert.equal(observer.read().entries.length, 4);
  assert.deepEqual([target.importDatabase(bytes).imported, target.read().entries.length], [0, 4]);
  target.replace(collected([]));
  assert.equal(target.read().entries.length, 4, 'both local and imported history survive an empty scan');
  assert.equal(target.read().historyEntries, 1, 'only the non-imported local record is eligible for cleanup');
  assert.equal(target.read().reportedCosts.has(target.read().entries.find((e) => e.sessionId === 'reported')), true);
  assert.equal(third.importDatabase(target.exportDatabase()).entries, 4);
  assert.equal(third.importDatabase(bytes).duplicates, 3);

  const cli = await collectAll({ offline: true, clients: null, since: null, until: null }, ctx);
  assert.equal(cli.entries.length, 4);
  assert.equal(buildCostCoverage(cli.entries, cli).sources.reported.requests, 2);
  assert.equal(cli.perClient.find((c) => c.id === 'opencode').entries.length, 4);
  const filtered = await collectAll({ offline: true, clients: ['opencode'], since: null, until: null }, ctx);
  assert.equal(filtered.entries.length, 4);
});

test('overlapping backups preserve identical occurrences and known charges; a reported cost fills an estimate', () => {
  const a = createUsageDatabase({ file: ':memory:' }), b = createUsageDatabase({ file: ':memory:' });
  try {
    const charged = entry({ costUsd: 2 });
    a.replace(collected([charged], [charged]));
    b.replace(collected([entry()]));
    assert.equal(b.importDatabase(a.exportDatabase()).updated, 1);
    assert.equal(b.read().entries[0].costUsd, 2);
    const newer = entry({ costUsd: 3 });
    a.replace(collected([newer], [newer]));
    assert.equal(b.importDatabase(a.exportDatabase()).duplicates, 1);
    assert.equal(b.read().entries[0].costUsd, 2);
  } finally { a.close(); b.close(); }
});

test('Gemini CLI and Antigravity CLI usage survives backup and repeated import', async t => {
  const ctx = await fixture(t);
  const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
  ctx.env.GEMINI_CLI_HOME = path.join(fixtures, 'gemini');
  ctx.env.ANTIGRAVITY_CLI_DIR = path.join(fixtures, 'antigravity');
  const source = createUsageDatabase({ file: ':memory:' });
  const target = createUsageDatabase({ file: ':memory:' });
  ctx.cleanup.push(() => source.close(), () => target.close());
  const raw = await collectAll({ offline: true }, ctx);
  source.replace(raw);
  const bytes = source.exportDatabase();
  assert.equal(target.importDatabase(bytes).imported, 5);
  assert.equal(target.importDatabase(bytes).duplicates, 5);
  const entries = target.read().entries;
  assert.equal(entries.filter(e => e.client === 'gemini').length, 3);
  assert.equal(entries.filter(e => e.client === 'antigravity').length, 2);
});

test('upgraded databases and legacy backups ignore retired clients and non-first-party rates without discarding reported charges', async (t) => {
  const ctx = await fixture(t);
  const sourceFile = path.join(ctx.dir, 'legacy.sqlite');
  const target = createUsageDatabase({ file: ':memory:' });
  ctx.cleanup.push(() => target.close());
  const entries = ['old-public', 'old-reseller', 'old-builtin', 'gpt-example', 'charged'].map((model) =>
    entry({ model, sessionId: model, costUsd: model === 'charged' ? 7 : 0.141 }));
  const native = priceRecord({ ...rate, name: 'gpt-example', source: 'litellm', provider: 'openai' });
  const retired = { ...native, source: 'openai', name: 'old-public', modelId: 'old-public' };
  const reseller = { ...native, provider: 'azure', name: 'old-reseller', modelId: 'old-reseller' };
  const builtin = { ...native, source: 'builtin', name: 'old-builtin', modelId: 'old-builtin' };
  const legacy = new DatabaseSync(sourceFile);
  try {
    legacy.exec(readFileSync(new URL('./fixtures/database/v1.sql', import.meta.url), 'utf8'));
    entries.forEach((e, i) => legacy.prepare('INSERT INTO entries VALUES (?,?,?,?,?)')
      .run(i, e.client, e.timestamp, JSON.stringify(e), e === entries.at(-1) ? 1 : 0));
    legacy.prepare('UPDATE snapshot_meta SET entry_count=?').run(entries.length);
    legacy.exec("DELETE FROM model_prices WHERE source = 'user'; CREATE TABLE cursor_imports (fingerprint TEXT, data_json TEXT)");
    legacy.prepare('INSERT INTO cursor_imports VALUES (?, ?)').run('old:0', 'retired format');
    legacy.prepare('INSERT INTO entries VALUES (?, ?, ?, ?, ?)').run(99, 'cursor', null, '{"client":"cursor"}', 0);
    legacy.prepare('INSERT INTO usage_imports VALUES (?, ?, ?, ?)').run('old-cursor:0', '{"client":"cursor"}', 0, 'null');
    legacy.prepare('UPDATE snapshot_meta SET entry_count = entry_count + 1, model_prices_json = ?, pricing_sources_json = ?').run(
      JSON.stringify([[retired.name, retired], [reseller.name, reseller], [builtin.name, builtin], [native.name, native], ['cursor\u0000retired', native]]),
      JSON.stringify({ openai: 'fresh', cursor: 'fresh', litellm: 'fresh' }));
    const putPrice = legacy.prepare(`INSERT INTO model_prices (scope, source, model_id, name, provider, pool,
      input_usd_per_token, cache_read_usd_per_token, cache_write_usd_per_token, output_usd_per_token,
      cache_read_fallback, cache_write_fallback, metadata_json) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 0, 0, ?)`);
    for (const row of [retired, reseller, builtin, { ...native, scope: 'cursor', source: 'cursor', name: 'retired' }]) {
      putPrice.run(row.scope, row.source, row.modelId, row.name, row.provider, row.input, row.cacheRead, row.cacheWrite, row.output, 'retired metadata');
    }
    const putHistory = legacy.prepare('INSERT INTO price_history VALUES (?, ?, ?, ?)');
    putPrice.run(native.scope, native.source, native.modelId, native.name, native.provider,
      native.input, native.cacheRead, native.cacheWrite, native.output, 'null');
    putHistory.run(historyPriceKey(native), '2026-09-01T00:00:00.000Z', priceSignature(native), JSON.stringify(native));
    for (const row of [retired, reseller, builtin]) {
      putHistory.run(historyPriceKey(row), '2026-09-01T00:00:00.000Z', priceSignature(row), JSON.stringify(row));
    }
  } finally { legacy.close(); }
  assert.equal(readDatabaseBackup(readFileSync(sourceFile)).rows.length, 5);
  const source = createUsageDatabase({ file: sourceFile });
  ctx.cleanup.push(() => source.close());
  assert.deepEqual(source.read().entries.map(r => r.costUsd == null ? null : Number(r.costUsd.toFixed(6))), [null, null, null, 0.141, 7]);
  assert.deepEqual(source.priceCatalog().records.map(r => r.name), ['gpt-example']);
  assert.equal(source.priceStatus().revisions, 1);
  assert.deepEqual(source.priceCatalog(historyPriceKey(retired)).history, []);
  const stored = readStoredPriceFor(sourceFile);
  assert.equal(stored('old-public', 'codex'), null);
  assert.equal(stored('old-reseller', 'codex'), null);
  assert.equal(stored('old-builtin', 'codex'), null);
  const backup = readDatabaseBackup(source.exportDatabase());
  assert.equal(backup.rows.length, 5);
  assert.equal(backup.history.length, 1);
  assert.deepEqual(backup.catalog.map(r => r.name), ['gpt-example']);
  assert.equal(target.importDatabase(source.exportDatabase()).entries, 5);
  assert.deepEqual(target.read().entries.map(r => r.costUsd == null ? null : Number(r.costUsd.toFixed(6))), [null, null, null, 0.141, 7]);
  assert.equal(target.read().reportedCosts.has(target.read().entries.at(-1)), true);
  assert.equal(readDatabaseBackup(target.exportDatabase()).rows.length, 5);
});

test('invalid, future-version and incomplete databases fail before changing committed usage', async (t) => {
  const ctx = await fixture(t);
  const db = createUsageDatabase({ file: ':memory:' });
  ctx.cleanup.push(() => db.close());
  db.replace(collected([entry()]));
  const initial = db.read();
  assert.throws(() => db.importDatabase(Buffer.from('not sqlite')), { code: 'BAD_DATABASE' });
  for (const sql of [
    'UPDATE snapshot_meta SET schema_version = 99',
    'UPDATE snapshot_meta SET entry_count = 9',
    "UPDATE usage_events SET input_tokens = 999",
    'CREATE VIEW malicious AS SELECT * FROM usage_events',
  ]) {
    const file = path.join(ctx.dir, 'invalid.sqlite');
    await writeFile(file, db.exportDatabase());
    const broken = new DatabaseSync(file);
    broken.exec(sql); broken.close();
    assert.throws(() => db.importDatabase(readFileSync(file)), { code: 'BAD_DATABASE' });
    assert.strictEqual(db.read(), initial);
  }
});

test('CLI transfer accepts paths, rejects filters and refuses to overwrite existing files', async (t) => {
  const ctx = await fixture(t);
  const db = createUsageDatabase({ file: ctx.file });
  db.replace(collected([entry()])); db.close();
  const file = path.join(ctx.dir, 'backup with spaces.sqlite');
  const out = await runDatabaseTransfer(parseArgs(['export-db', file, '--json']), ctx);
  assert.equal(out.entries, 1);
  assert.equal(readDatabaseBackup(await readFile(file)).rows.length, 1);
  await assert.rejects(runDatabaseTransfer(parseArgs(['export-db', file]), ctx), { code: 'EEXIST' });
  const merged = await runDatabaseTransfer(parseArgs(['import-db', file]), ctx);
  assert.equal(merged.duplicates, 1);
  assert.throws(() => parseArgs(['import-db']), /requires a file/);
  assert.throws(() => parseArgs(['export-db', file, '--client=claude']), /filters are not supported/);
  assert.equal(parseArgs(['export-db', '--help']).help, true);
});

test('web database export includes every agent and date regardless of report startup scope', async (t) => {
  const db = createUsageDatabase({ file: ':memory:' });
  db.replace(collected([entry(), entry({ client: 'codex', sessionId: 'elsewhere', timestamp: Date.parse('2025-01-01') })]));
  const service = createWebDataService({ offline: true, clients: ['opencode'], since: Date.parse('2026-01-01'), until: null, top: 20 }, { database: db });
  t.after(() => service.close());
  assert.equal((await service()).totals.requests, 1);
  assert.deepEqual((await service()).snapshot.scans.map(s => s.client), ['opencode']);
  assert.deepEqual((await service.calendar()).snapshot.scans.map(s => s.client), ['opencode']);
  assert.equal(readDatabaseBackup(await service.exportDatabase()).rows.length, 2);
});

test('a write failure rolls the entire import back and a concurrent web refresh preserves imported history', async (t) => {
  const ctx = await fixture(t);
  const target = createUsageDatabase({ file: ctx.file }), source = createUsageDatabase({ file: ':memory:' });
  ctx.cleanup.push(() => { target.close(); source.close(); });
  target.replace(collected([entry({ sessionId: 'original' })]));
  source.replace(collected([entry({ sessionId: 'first' }), entry({ sessionId: 'reject' })]));
  const sql = new DatabaseSync(ctx.file);
  sql.exec(`CREATE TRIGGER fail_import BEFORE INSERT ON usage_events
    WHEN (SELECT session_id FROM usage_sessions WHERE id=NEW.session_ref) = 'reject'
    BEGIN SELECT RAISE(ABORT, 'injected write failure'); END`);
  assert.throws(() => target.importDatabase(source.exportDatabase()), /injected write failure/);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM usage_sources WHERE import_kind IS NOT NULL').get().n, 0);
  assert.deepEqual(target.read().entries.map((e) => e.sessionId), ['original']);
  sql.exec('DROP TRIGGER fail_import'); sql.close();
  let finish;
  const get = createWebDataService({ offline: true }, { database: target, collect: () => new Promise((resolve) => { finish = resolve; }) });
  const refresh = get.refresh();
  await Promise.resolve();
  const importing = get.importDatabase(source.exportDatabase());
  finish(collected([entry({ sessionId: 'rescanned' })]));
  await refresh;
  assert.equal((await importing).entries, 4);
  assert.deepEqual(new Set(target.read().entries.map((e) => e.sessionId)), new Set(['original', 'rescanned', 'first', 'reject']));
});
