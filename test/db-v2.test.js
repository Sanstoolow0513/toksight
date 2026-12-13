import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { parseArgs } from '../src/args.js';
import { collectAll } from '../src/collect.js';
import { createUsageDatabase } from '../src/database.js';
import { pruneHistory, runDatabaseTransfer } from '../src/dbcommand.js';
import { readDatabaseBackup } from '../src/dbtransfer.js';
import { identifyUsage, usageRows } from '../src/usageidentity.js';
import { readStoredUsage } from '../src/usageimports.js';
import { createWebDataService } from '../src/webservice.js';

const v1 = readFileSync(new URL('./fixtures/database/v1.sql', import.meta.url), 'utf8');
const csv = readFileSync(new URL('./fixtures/xai/unified-usage.csv', import.meta.url));
const opts = { offline: true, clients: null, since: null, until: null, top: 20 };
const entry = (overrides = {}) => ({
  client: 'claude', sessionId: 'same', title: 'Session', directory: '/fixture', model: 'example',
  timestamp: new Date(2026, 8, 1, 12).getTime(), inputTokens: 10, outputTokens: 3,
  reasoningTokens: 2, cacheReadTokens: 4, cacheWriteTokens: 2, costUsd: null, ...overrides,
});
const price = (input) => ({ source: 'user', input, output: 0, cacheRead: 0, cacheWrite: 0 });
const scan = (id, entries, status = 'ok') => ({ id, entries, status, warnings: status === 'ok' ? [] : ['read failed'] });
const observed = (...scans) => ({
  scans, entries: scans.flatMap(s => s.entries), warnings: scans.flatMap(s => s.warnings),
  pricing: { priceFor: () => null, sources: {}, configDir: '/fixture' },
});

function fixture(t) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'toksight-db-v2-'));
  const file = path.join(home, 'usage.sqlite');
  const context = { file, env: { TOKSIGHT_CONFIG_DIR: home }, home };
  const handles = [];
  t.after(() => {
    for (const db of handles.reverse()) {
      if (db.isOpen !== false) db.close();
    }
    rmSync(home, { recursive: true, force: true });
  });
  const track = db => { handles.push(db); return db; };
  return { ...context, sql: () => track(new DatabaseSync(file)),
    open: (name = file) => track(createUsageDatabase({ ...context, file: name })) };
}

function seed(db, rows, imports = []) {
  db.exec(v1);
  const local = db.prepare('INSERT INTO entries VALUES(?,?,?,?,?)');
  rows.forEach((e, i) => local.run(i, e.client, e.timestamp, JSON.stringify(e), 0));
  db.prepare('UPDATE snapshot_meta SET entry_count=?').run(rows.length);
  const put = db.prepare('INSERT INTO usage_imports VALUES(?,?,?,?)');
  for (const row of usageRows(imports)) {
    put.run(row.fingerprint, JSON.stringify(row.entry), row.reported_cost ?? 0, JSON.stringify(row.price ?? null));
  }
}

test('streaming SQLite reads keep the underlying statement alive across garbage collection', () => {
  const helper = new URL('../src/sqliterows.js', import.meta.url);
  const result = execFileSync(process.execPath, ['--expose-gc', '--input-type=module', '--eval', `
    import { DatabaseSync } from 'node:sqlite';
    import { sqliteRows } from ${JSON.stringify(helper.href)};
    const db = new DatabaseSync(':memory:');
    let count = 0;
    for (const row of sqliteRows(db, 'WITH RECURSIVE xs(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM xs WHERE x<?) SELECT x FROM xs', 8000)) {
      if (row.x % 1000 === 1) global.gc();
      count++;
    }
    db.close();
    console.log(count);
  `], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(result.trim(), '8000');
});

test('v1 in WAL is read without writes, backed up once and migrated as a lossless union', async t => {
  const ctx = fixture(t), legacy = ctx.sql();
  legacy.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
  const e = entry({ providerId: 'anthropic', cacheWrite1hTokens: 1 });
  const unknown = entry({ title: null, sessionId: null, directory: null, timestamp: null });
  const importedOnly = entry({ client: 'opencode', sessionId: 'other', costUsd: 0 });
  seed(legacy, [e, e, unknown], [
    { entry: { ...e, costUsd: 7 }, reported_cost: 1, price: price(1) },
    { entry: e, price: price(1) }, { entry: importedOnly, reported_cost: 1, price: price(1) },
  ]);
  legacy.exec(`ALTER TABLE model_prices DROP COLUMN metadata_json;
    CREATE TABLE price_preferences(id INTEGER PRIMARY KEY, sources_json TEXT);
    INSERT INTO price_preferences VALUES(1,'[]');
    CREATE TABLE web_setup(id INTEGER PRIMARY KEY, completed_at TEXT, auto_update INTEGER);
    INSERT INTO web_setup VALUES(1,'2026-08-31T00:00:00Z',0);
    UPDATE snapshot_meta SET warnings_json='["legacy"]'`);
  const cli = await collectAll(opts, ctx);
  assert.equal(cli.entries.length, 4);
  const exportFile = path.join(ctx.home, 'old-version.sqlite');
  const exported = await runDatabaseTransfer(parseArgs(['export-db', exportFile]), ctx);
  assert.equal(exported.entries, 4);
  assert.equal(readDatabaseBackup(readFileSync(exportFile)).meta.schema_version, 1);
  const invalid = path.join(ctx.home, 'invalid.sqlite');
  writeFileSync(invalid, 'bad input');
  await assert.rejects(runDatabaseTransfer(parseArgs(['import-db', invalid]), ctx), { code: 'BAD_DATABASE' });
  assert.equal(legacy.prepare('SELECT schema_version FROM snapshot_meta').get().schema_version, 1);
  assert.throws(() => pruneHistory({}, ctx), /refresh/);
  assert.equal(existsSync(path.join(ctx.home, 'backups')), false);

  const db = ctx.open();
  assert.match(path.basename(db.migrationBackup), /^before-v2-.*\.sqlite$/);
  const original = readDatabaseBackup(readFileSync(db.migrationBackup));
  assert.equal(original.meta.schema_version, 1);
  assert.equal(original.meta.entry_count, 3);
  assert.equal(original.rows.length, 4);
  const current = db.read();
  assert.deepEqual(current.warnings, ['legacy']);
  assert.deepEqual(current.entries.map(e => e.costUsd), [7, 10, null, 0]);
  assert.deepEqual(current.entries.map(e => current.reportedCosts.has(e)), [true, false, false, true]);
  assert.deepEqual(current.entries[1], { ...e, costUsd: 10 });
  assert.deepEqual(current.entries[2], unknown);
  assert.deepEqual(db.priceStatus().selectedSources, []);
  assert.equal(db.priceStatus().autoUpdate, false);
  assert.equal(legacy.prepare('PRAGMA user_version').get().user_version, 2);
  assert.equal(legacy.prepare('PRAGMA foreign_key_check').get(), undefined);
  assert.equal(legacy.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('entries','usage_imports')").get(), undefined);
  assert.deepEqual(['usage_events', 'usage_sources', 'usage_sessions', 'import_prices'].map(table =>
    legacy.prepare('SELECT count(*) AS n FROM ' + table).get().n), [4, 4, 2, 1]);
  assert.throws(() => legacy.exec('UPDATE snapshot_meta SET schema_version=1'), /CHECK/);
  assert.equal(ctx.open().migrationBackup, null);
  assert.equal(readdirSync(path.dirname(db.migrationBackup)).length, 1);
  const target = ctx.open(':memory:');
  assert.equal(target.importDatabase(readFileSync(db.migrationBackup)).imported, 4);
  assert.equal(target.importDatabase(db.exportDatabase()).duplicates, 4);
  assert.deepEqual(target.read().entries, current.entries);
});

test('failed safety backup or migration preserves every v1 table, record and version', t => {
  const ctx = fixture(t), sql = ctx.sql();
  seed(sql, [entry()]);
  const directory = path.join(ctx.home, 'backups');
  writeFileSync(directory, 'not a directory');
  assert.throws(() => ctx.open(), /EEXIST|ENOTDIR/);
  rmSync(directory);
  const before = sql.prepare('SELECT * FROM entries').all();
  for (const [damage, message, repair] of [
    ['UPDATE snapshot_meta SET entry_count=2', /incomplete snapshot/, 'UPDATE snapshot_meta SET entry_count=1'],
    ["UPDATE snapshot_meta SET warnings_json='{}'", /metadata/, "UPDATE snapshot_meta SET warnings_json='[]'"],
    ["UPDATE entries SET data_json='{}'", /usage record/, null],
    ["INSERT INTO price_history VALUES('x','x','x','not json')", /JSON|Unexpected token/, 'DELETE FROM price_history'],
    // Fails while installing the catalog, after usage tables have been copied and dropped.
    ['CREATE TABLE web_setup(oops TEXT)', /no such column/, 'DROP TABLE web_setup'],
  ]) {
    sql.exec(damage);
    assert.throws(() => ctx.open(), message);
    assert.equal(sql.prepare('SELECT schema_version FROM snapshot_meta').get().schema_version, 1);
    assert.equal(sql.prepare('PRAGMA user_version').get().user_version, 0);
    assert.equal(sql.prepare("SELECT name FROM sqlite_master WHERE name='usage_events'").get(), undefined);
    if (repair) sql.exec(repair);
    else sql.prepare('UPDATE entries SET data_json=?').run(before[0].data_json);
    assert.deepEqual(sql.prepare('SELECT * FROM entries').all(), before);
  }
  sql.exec('PRAGMA user_version=3');
  assert.throws(() => ctx.open(), /unsupported/);
  assert.deepEqual(sql.prepare('SELECT * FROM entries').all(), before);
});

test('CLI and Web honor event-specific fallback rates, including after refresh, backup and price reset', async t => {
  const ctx = fixture(t), sql = ctx.sql();
  seed(sql, [], [1, 2, 1].map((input, i) => ({ entry: entry({ sessionId: String(i) }), price: price(input) })));
  sql.prepare('UPDATE snapshot_meta SET model_prices_json=?').run(JSON.stringify([['example', price(3)]]));
  const db = ctx.open();
  const verify = async () => {
    const cli = await collectAll(opts, ctx);
    for (const result of [cli, db.read()]) {
      assert.deepEqual(result.entries.map(e => e.costUsd), [10, 20, 10]);
      assert.deepEqual(result.entries.map(e => result.pricing.priceFor(e.model, e.client, e).input), [1, 2, 1]);
    }
    assert.equal(sql.prepare('SELECT count(*) AS n FROM import_prices').get().n, 2);
  };
  await verify();
  db.replace(observed(scan('claude', [])));
  await verify();
  const restored = ctx.open(':memory:');
  restored.importDatabase(db.exportDatabase());
  assert.deepEqual(restored.read().entries, db.read().entries);
  db.resetPrices();
  assert.equal(sql.prepare('SELECT count(*) AS n FROM import_prices').get().n, 0);
  assert.deepEqual((await collectAll(opts, ctx)).entries.map(e => e.costUsd), [null, null, null]);
  assert.deepEqual(db.read().entries.map(e => e.costUsd), [null, null, null]);
});

test('one corrected message replaces only its own occurrence; CLI reads stay non-mutating', async t => {
  const ctx = fixture(t), database = ctx.open();
  const service = createWebDataService(opts, { ...ctx, database });
  t.after(() => service.close());
  const project = path.join(ctx.home, '.claude', 'projects', 'test');
  mkdirSync(project, { recursive: true });
  const file = path.join(project, 'log.jsonl');
  const message = (id, n) => JSON.stringify({
    sessionId: 'real', timestamp: '2026-09-01T00:00:00Z', type: 'assistant',
    message: { id, model: 'example', usage: { input_tokens: n, output_tokens: 1 } },
  });
  writeFileSync(file, [message('a', 5), message('b', 5)].join('\n'));
  assert.equal((await service.refresh()).entries, 2);
  const original = database.exportDatabase();
  writeFileSync(file, message('b', 5));
  await service.refresh();
  const sql = ctx.sql();
  const origins = () => sql.prepare('SELECT local_state FROM usage_sources ORDER BY event_id').all().map(r => r.local_state);
  assert.deepEqual(origins(), ['history', 'current']);
  assert.equal((await service()).snapshot.historyEntries, 1);
  assert.equal((await service.calendar()).snapshot.historyEntries, 1);
  writeFileSync(file, message('b', 12));
  const live = await collectAll(opts, ctx);
  assert.deepEqual(live.entries.map(e => e.inputTokens), [12, 5]);
  assert.equal((await service()).totals.inputTokens, 10);
  await service.refresh();
  assert.deepEqual(database.read().entries.map(e => e.inputTokens), [5, 12]);
  assert.deepEqual(origins(), ['history', 'current']);
  writeFileSync(file, [message('b', 12), message('a', 12)].join('\n'));
  await service.refresh();
  assert.deepEqual(origins(), ['current', 'current']);
  assert.equal(database.importDatabase(original).duplicates, 2);
  assert.equal((await service()).totals.inputTokens, 24);
  writeFileSync(file, message('b', 3));
  assert.equal((await collectAll(opts, ctx)).entries.reduce((n, e) => n + e.inputTokens, 0), 24);
  await service.refresh();
  assert.equal((await service()).totals.inputTokens, 24, 'an older partial cannot roll back a completed message');
  assert.equal(readDatabaseBackup(database.exportDatabase()).rows.length, 2);
  rmSync(file);
  await service.refresh();
  assert.equal(pruneHistory({ confirm: true }, ctx).removed, 0, 'a backup protects both events');
  assert.equal((await collectAll(opts, ctx)).entries.length, 2);
});

test('trusted charges survive local edits; older backups cannot reverse a corrected token count', t => {
  const ctx = fixture(t), db = ctx.open(), prior = ctx.open(':memory:');
  const data = (inputTokens, costUsd = null) => observed(scan('opencode', [
    identifyUsage(entry({ inputTokens, costUsd, client: 'opencode' }), 'stable-id'),
  ]));
  prior.replace(data(5, 3));
  db.replace(data(9));
  assert.equal(db.importDatabase(prior.exportDatabase()).updated, 1);
  assert.equal(db.read().entries[0].inputTokens, 9);
  db.replace(data(11));
  assert.equal(db.read().entries[0].costUsd, 3);
  assert.equal(db.read().entries[0].inputTokens, 11);
  assert.equal(db.read().reportedCosts.has(db.read().entries[0]), true);
  assert.equal(readDatabaseBackup(db.exportDatabase()).rows.length, 1);
});

test('a corrected model drops its previous fallback without leaking it into another client', t => {
  const ctx = fixture(t), source = ctx.open(':memory:'), db = ctx.open();
  const message = model => identifyUsage(entry({ client: 'opencode', model }), 'request');
  const first = observed(scan('opencode', [message('example')]));
  first.pricing.priceFor = () => price(1);
  source.replace(first);
  const old = source.exportDatabase();
  db.replace(observed(scan('claude', [entry()])));
  db.importDatabase(old);
  assert.deepEqual(db.read().entries.map(e => e.costUsd), [null, 10]);
  db.replace(observed(scan('opencode', [message('corrected')])));
  assert.equal(db.importDatabase(old).duplicates, 1);
  assert.deepEqual(db.read().entries.map(e => [e.model, e.costUsd]), [['example', null], ['corrected', null]]);
  assert.equal(ctx.sql().prepare('SELECT count(*) AS n FROM import_prices').get().n, 0);
});

test('a Codex archive missing the turn header does not double-count retained usage or lose its model', async t => {
  const ctx = fixture(t), db = ctx.open();
  const service = createWebDataService(opts, { ...ctx, database: db });
  t.after(() => service.close());
  const text = readFileSync(new URL('./fixtures/codex/sessions/2026/08/29/rollout-1.jsonl', import.meta.url), 'utf8');
  const [meta, context, first, second] = text.trim().split(/\r?\n/);
  const log = path.join(ctx.home, '.codex', 'sessions', 'a.jsonl');
  const archive = path.join(ctx.home, '.codex', 'archived_sessions', 'b.jsonl');
  for (const file of [log, archive]) mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(log, [meta, context, first, first, second].join('\n'));
  assert.equal((await service.refresh()).entries, 3);
  const before = db.read().entries;
  rmSync(log);
  writeFileSync(archive, [meta, first, second].join('\n'));
  assert.deepEqual((await collectAll(opts, ctx)).entries.map(e => e.model), ['gpt-5.2', 'gpt-5.2', 'gpt-5.2']);
  await service.refresh();
  assert.deepEqual(db.read().entries, before);
  assert.equal(db.read().historyEntries, 1);
  assert.equal(db.importDatabase(db.exportDatabase()).duplicates, 3);
});

test('scoped SQL reads preserve date warnings, trusted charges and native corrections across boundaries', async t => {
  const ctx = fixture(t), db = ctx.open();
  const stamp = Date.parse('2026-09-01T12:00:00Z');
  const changed = identifyUsage(entry({ timestamp: stamp - 1, costUsd: 4 }), 'in');
  const removed = identifyUsage(entry({ timestamp: stamp, inputTokens: 3 }), 'out');
  const kept = entry({ timestamp: stamp + 1 });
  db.replace(observed(scan('claude', [changed, removed, kept, entry({ timestamp: null })]),
    scan('codex', [entry({ timestamp: stamp, client: 'codex' })])));
  const dir = path.join(ctx.home, '.claude', 'projects');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'sample.jsonl'), [['in', stamp], ['out', stamp + 2]].map(([id, time]) =>
    JSON.stringify({ type: 'assistant', sessionId: 'same', timestamp: new Date(time).toISOString(),
      message: { id, model: 'example', usage: { input_tokens: 25 } } })).join('\n'));
  const filters = { ...opts, clients: ['claude'], since: stamp, until: stamp + 1 };
  const stored = readStoredUsage(ctx.file, [], filters);
  assert.deepEqual(stored.map(r => r.entry.timestamp), [stamp, stamp + 1, null]);
  const scoped = await collectAll(filters, { ...ctx, reportOnly: true });
  const full = await collectAll(filters, ctx);
  assert.deepEqual(scoped.entries, full.entries);
  assert.deepEqual(scoped.warnings, full.warnings);
  assert.match(scoped.warnings.at(-1), /1 entry without a timestamp/);
  assert.deepEqual(scoped.entries.map(e => [e.timestamp, e.costUsd]), [[stamp, 4], [stamp + 1, null]]);
  assert.equal(scoped.reportedCosts.has(scoped.entries[0]), true);
  assert.equal(full.perClient.find(c => c.id === 'codex').entries.length, 1);
});

test('partial and failed scans keep current rows and last success, without blocking other clients', async t => {
  const ctx = fixture(t), db = ctx.open();
  const at = '2026-09-01T12:00:00.000Z';
  db.replace(observed(scan('claude', [entry()]), scan('codex', [entry({ client: 'codex' })])), at);
  assert.throws(() => db.replace(observed(scan('codex', [entry()]))), /scanned client/);
  assert.throws(() => db.replace(observed(scan('xai', []))), /scanned client/);
  assert.equal(db.read().refreshedAt, at);
  const next = '2026-09-02T12:00:00.000Z';
  db.replace(observed(scan('claude', [entry({ sessionId: 'new' })], 'partial'), scan('codex', [])), next);
  assert.equal(db.read().entries.length, 3);
  assert.equal(db.read().historyEntries, 1);
  assert.equal(pruneHistory({}, ctx).matched, 1);
  db.replace(observed(scan('codex', [], 'failed')));
  assert.equal(pruneHistory({}, ctx).matched, 0);
  assert.deepEqual(db.read().scans.map(s => [s.client, s.status, s.lastSuccessAt]), [
    ['claude', 'partial', at], ['codex', 'failed', next],
  ]);
  const home = path.join(ctx.home, '.codex');
  mkdirSync(home);
  writeFileSync(path.join(home, 'sessions'), 'not a directory');
  const project = path.join(ctx.home, '.claude', 'projects');
  mkdirSync(project, { recursive: true });
  writeFileSync(path.join(project, 'bad.jsonl'), JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: -1 } } }));
  const raw = await collectAll(opts, { ...ctx, forSnapshot: true });
  db.replace(raw);
  for (const id of ['codex', 'claude']) {
    assert.equal(db.read().scans.find(s => s.client === id).status, 'partial');
  }
  assert.equal(db.read().entries.length, 3);
  assert.equal(pruneHistory({ confirm: true }, ctx).removed, 0);
});

test('prune-history filters only archived local events, defaults to preview, and rolls back on error', t => {
  const ctx = fixture(t);
  assert.equal(pruneHistory({}, ctx).matched, 0);
  assert.equal(existsSync(ctx.file), false);
  const db = ctx.open(), other = ctx.open(':memory:');
  const live = entry({ sessionId: 'live' }), old = entry({ sessionId: 'old' });
  const saved = entry({ sessionId: 'saved' }), missingDate = entry({ timestamp: null, sessionId: 'missing' });
  const codex = entry({ client: 'codex', sessionId: 'other' });
  db.replace(observed(scan('claude', [live, saved, old, missingDate]), scan('codex', [codex])));
  other.replace(observed(scan('claude', [saved])));
  db.importDatabase(other.exportDatabase());
  db.importXai(csv);
  db.replace(observed(scan('claude', [live]), scan('codex', [])));
  const initial = db.read();
  assert.equal(initial.entries.length, 13);
  assert.equal(initial.historyEntries, 3);
  const scope = ['prune-history', '--client=claude', '--since=2026-09-01', '--until=2026-09-01'];
  const preview = pruneHistory(parseArgs(scope), ctx);
  assert.deepEqual(preview, { database: ctx.file, preview: true, matched: 1, removed: 0, totalTokens: 19 });
  assert.strictEqual(db.read(), initial);
  const sql = ctx.sql();
  sql.exec("CREATE TRIGGER abort_prune BEFORE UPDATE ON snapshot_meta BEGIN SELECT RAISE(ABORT,'simulate rollback'); END");
  assert.throws(() => pruneHistory({ confirm: true }, ctx), /simulate rollback/);
  assert.equal(db.read().entries.length, 13);
  sql.exec('DROP TRIGGER abort_prune');
  assert.equal(pruneHistory(parseArgs([...scope, '--confirm']), ctx).removed, 1);
  assert.equal(pruneHistory(parseArgs(scope), ctx).matched, 0);
  assert.equal(sql.prepare("SELECT 1 FROM usage_sessions WHERE session_id='old'").get(), undefined);
  assert.equal(pruneHistory({ confirm: true }, ctx).removed, 2);
  assert.equal(pruneHistory({ confirm: true }, ctx).removed, 0);
  assert.deepEqual(db.read().entries.filter(e => e.client !== 'xai').map(e => e.sessionId), ['live', 'saved']);
  assert.equal(db.importXai(csv).duplicates, 8);
  assert.equal(readDatabaseBackup(db.exportDatabase()).rows.length, 10);
  assert.equal(sql.prepare('PRAGMA foreign_key_check').get(), undefined);
  assert.throws(() => parseArgs(['prune-history', '--client=', '--confirm']), /non-empty/);
  assert.throws(() => parseArgs(['prune-history', '--top=1', '--confirm']), /--top/);
  assert.throws(() => parseArgs(['prune-history', '--confirm=false']), /takes no value/);
  assert.throws(() => parseArgs(['refresh', '--confirm']), /only for prune-history/);
  assert.throws(() => parseArgs(['prune-history', '--since=2026-09-02', '--until=2026-09-01']), /since/);
});

test('v2 rejects invalid source, session, version, price, and identity data before merging anything', t => {
  const ctx = fixture(t), source = ctx.open(':memory:'), target = ctx.open(':memory:');
  source.replace(observed(scan('claude', [identifyUsage(entry(), 'example')])));
  target.replace(observed(scan('codex', [entry({ client: 'codex' })])));
  const before = target.read(), bytes = source.exportDatabase();
  for (const corrupt of [
    'DELETE FROM usage_sources', 'UPDATE usage_events SET session_ref=42',
    "UPDATE usage_sessions SET client='codex'", 'PRAGMA user_version=1',
    "UPDATE usage_sources SET source_key='codex:' || substr(source_key,8)",
    "UPDATE usage_sources SET replay_key='codex:' || substr(source_key,8)",
    "UPDATE usage_events SET extra_json='{\"inputTokens\":10}'",
    "UPDATE usage_events SET fingerprint=fingerprint||'01'",
    "INSERT INTO import_prices VALUES(1,'not json'); UPDATE usage_sources SET import_kind='backup', price_id=1",
  ]) {
    writeFileSync(ctx.file, bytes);
    const bad = new DatabaseSync(ctx.file);
    try { bad.exec('PRAGMA foreign_keys=OFF; ' + corrupt); } finally { bad.close(); }
    assert.throws(() => target.importDatabase(readFileSync(ctx.file)), { code: 'BAD_DATABASE' }, corrupt);
    assert.strictEqual(target.read(), before);
  }
});
