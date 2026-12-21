import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { summarize } from '../src/aggregate.js';
import { collectAll } from '../src/collect.js';
import { createUsageDatabase } from '../src/database.js';
import { pruneHistory } from '../src/dbcommand.js';
import { readDatabaseBackup } from '../src/dbtransfer.js';
import { createWebDataService } from '../src/webservice.js';

// Exercise the same log changes first as a read-only CLI query, then as a
// refresh. No test reads the developer's actual logs, prices, or database.
function fixture(t) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'toksight-history-'));
  const ctx = { home, env: { TOKSIGHT_CONFIG_DIR: home } };
  const db = createUsageDatabase(ctx);
  const opts = { offline: true, top: 20 };
  const web = createWebDataService(opts, { ...ctx, database: db });
  t.after(() => {
    web.close();
    rmSync(home, { recursive: true, force: true });
  });
  function write(name, ...rows) {
    const file = path.join(home, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, rows.map(r => typeof r === 'string' ? r : JSON.stringify(r)).join('\n'));
    return file;
  }
  const cli = async filters => (await collectAll({ ...opts, ...filters }, { ...ctx, reportOnly: true })).entries;
  async function check(verify) {
    verify(await cli());
    await web.refresh();
    verify(db.read().entries);
    assert.deepEqual((await web()).totals, summarize(db.read().entries));
  }
  return { ctx, home, db, web, write, cli, check };
}

const claudeFile = '.claude/projects/test/session.jsonl';
const message = (id, output) => ({
  type: 'assistant', sessionId: 'session', timestamp: '2026-08-29T10:00:00Z',
  message: { id, model: 'example', usage: { input_tokens: 10, output_tokens: output } },
});

test('a truncated log saves healthy rows but cannot make any history for that client removable', async t => {
  const { ctx, db, web, write } = fixture(t);
  const first = message('one', 7), second = message('two', 11);
  write(claudeFile, first, second, message('old', 3));
  await web.refresh();
  write(claudeFile, first, second);
  await web.refresh();
  assert.equal(pruneHistory({}, ctx).matched, 1);
  const scan = () => db.read().scans.find(s => s.client === 'claude');
  const success = scan().lastSuccessAt;

  write(claudeFile, first, JSON.stringify(second).slice(0, -1), message('new', 12));
  const report = await web.refresh();
  assert.equal(scan().status, 'partial');
  assert.equal(scan().lastSuccessAt, success);
  assert.equal(scan().entries, 2);
  assert.match(report.warnings.join(' '), /claude: skipped 1 invalid/);
  assert.equal(report.entries, 4);
  assert.equal(db.read().historyEntries, 1, 'the unparseable request is still current');
  assert.equal(pruneHistory({}, ctx).matched, 0);
  assert.equal(pruneHistory({ confirm: true }, ctx).removed, 0);

  write(claudeFile, first, second, message('new', 12));
  await web.refresh();
  assert.equal(scan().status, 'ok');
  assert.equal(pruneHistory({ confirm: true }, ctx).removed, 1);
  assert.deepEqual(db.read().entries.map(e => e.outputTokens), [7, 11, 12]);
});

test('an unreadable OpenCode JSON record does not turn saved usage into stale history', async t => {
  const { ctx, db, web, write } = fixture(t);
  const file = '.local/share/opencode/storage/message/s/one.json';
  write(file, { id: 'one', role: 'assistant', tokens: { input: 9 } });
  await web.refresh();
  write(file, '{"id":');
  await web.refresh();
  assert.equal(db.read().scans.find(s => s.client === 'opencode').status, 'partial');
  assert.equal(db.read().entries.length, 1);
  assert.equal(pruneHistory({ confirm: true }, ctx).removed, 0);
});

test('a malformed Claude snapshot cannot hide a valid one or authorize cleanup', async t => {
  const { ctx, db, web, write, cli } = fixture(t);
  const valid = message('same', 1);
  const malformed = message('same', 2);
  malformed.message.usage.input_tokens = '100';
  const broken = message('other', 3);
  write(claudeFile, valid, broken);
  await web.refresh();
  broken.message.usage = 'damaged';
  write(claudeFile, valid, malformed, broken);
  assert.deepEqual((await cli()).map(e => e.outputTokens), [1, 3]);
  const report = await web.refresh();
  assert.match(report.warnings.join(' '), /claude: skipped 2 invalid records/);
  const scan = db.read().scans.find(s => s.client === 'claude');
  assert.deepEqual([scan.status, scan.entries], ['partial', 1]);
  assert.equal(pruneHistory({ confirm: true }, ctx).removed, 0);
  write(claudeFile, valid, { type: 'assistant', message: {} },
    { type: 'assistant', message: { usage: { input_tokens: 0, output_tokens: 0 } } });
  await web.refresh();
  assert.equal(db.read().scans.find(s => s.client === 'claude').status, 'ok');
  assert.equal(pruneHistory({}, ctx).matched, 1);
});

test('malformed OpenCode SQLite payloads protect history while other rows still refresh', async t => {
  const { ctx, home, db, web } = fixture(t);
  const dir = path.join(home, '.local/share/opencode');
  mkdirSync(dir, { recursive: true });
  const sql = new DatabaseSync(path.join(dir, 'opencode.db'));
  try {
    sql.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT)');
    const put = sql.prepare("INSERT OR REPLACE INTO message VALUES (?, 's', ?)");
    put.run('a', JSON.stringify({ role: 'assistant', tokens: { input: 5 } }));
    await web.refresh();
    put.run('a', '{');
    put.run('b', JSON.stringify({ role: 'assistant', tokens: { input: 6 } }));
    await web.refresh();
    assert.equal(db.read().scans.find(s => s.client === 'opencode').status, 'partial');
    assert.deepEqual(db.read().entries.map(e => e.inputTokens), [5, 6]);
    assert.equal(pruneHistory({ confirm: true }, ctx).removed, 0);
  } finally { sql.close(); }
});

test('successive Claude backups converge on the largest imported message, without replacing local corrections', async t => {
  const source = fixture(t);
  async function backup(output) {
    source.write(claudeFile, message('same', output));
    await source.web.refresh();
    return source.db.exportDatabase();
  }
  const small = await backup(2), large = await backup(90);
  for (const [a, b] of [[small, large], [large, small]]) {
    const { db, cli, web } = fixture(t);
    assert.equal(db.importDatabase(a).imported, 1);
    const merged = db.importDatabase(b);
    assert.deepEqual([merged.updated, merged.duplicates], b === large ? [1, 0] : [0, 1]);
    assert.equal(db.importDatabase(a).duplicates, 1);
    assert.equal(db.importDatabase(b).duplicates, 1);
    await web.refresh();
    assert.deepEqual((await cli()).map(e => e.outputTokens), [90]);
    assert.equal(readDatabaseBackup(db.exportDatabase()).rows[0].entry.outputTokens, 90);
  }
  const local = fixture(t);
  local.write(claudeFile, message('same', 10));
  await local.web.refresh();
  assert.equal(local.db.importDatabase(large).duplicates, 1);
  assert.equal(local.db.read().entries[0].outputTokens, 10);
});

const rollout = new URL('./fixtures/codex/sessions/2026/08/29/rollout-1.jsonl', import.meta.url);
const [meta, turn, first, middle, end] = readFileSync(rollout, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
const frames = [first, middle, end];
const segment = n => '.codex/sessions/segment-' + n + '.jsonl';
const tokenCounts = entries => entries.map(e => summarize([e]).totalTokens).sort((a, b) => a - b);
const counter = (day, total, last) => ({
  type: 'token_count', timestamp: new Date(2026, 7, day + 1, 12).toISOString(),
  info: {
    ...(total ? { total_token_usage: { input_tokens: total } } : {}),
    ...(last ? { last_token_usage: { input_tokens: last } } : {}),
  },
});

test('a missing or backfilled Codex segment must not be billed inside its successor as well', async t => {
  const { web, db, write, check } = fixture(t);
  const files = frames.map((frame, i) => write(segment(i), meta, turn, frame));
  const verify = entries => assert.deepEqual(tokenCounts(entries), [110, 180, 270]);
  await web.refresh();
  verify(db.read().entries);
  rmSync(files[1]);
  await check(verify);
  assert.equal(db.read().historyEntries, 1);
  const before = db.exportDatabase();
  write(segment(1), meta, turn, middle);
  await check(verify);
  assert.equal(db.importDatabase(before).duplicates, 3);
  verify(db.read().entries);

  const partial = fixture(t);
  partial.write(segment(0), meta, turn, first);
  partial.write(segment(2), meta, turn, end);
  await partial.web.refresh();
  assert.deepEqual(tokenCounts(partial.db.read().entries), [110, 450]);
  partial.write(segment(1), meta, turn, middle);
  await partial.check(verify);
});

test('Codex can use a retained predecessor for a newly observed cumulative event across a date filter', async t => {
  const { write, web, check, cli } = fixture(t);
  write(segment(0), meta, turn, first);
  const file = write(segment(1), meta, turn, middle);
  await web.refresh();
  rmSync(file);
  write(segment(2), meta, turn, end);
  const since = Date.parse(end.timestamp);
  assert.deepEqual(tokenCounts(await cli({ since, clients: ['codex'] })), [270]);
  await check(entries => assert.deepEqual(tokenCounts(entries), [110, 180, 270]));
});

test('same-millisecond Codex checkpoints stay ordered through rotation, backfill and repeated restore', async t => {
  for (const timestamp of [first.timestamp, end.timestamp]) {
    const { write, web, check, db } = fixture(t);
    const tied = { ...middle, timestamp };
    const verify = entries => assert.deepEqual(tokenCounts(entries), [110, 180, 270]);
    write(segment(0), meta, turn, first, tied, end);
    await web.refresh();
    const complete = db.exportDatabase();
    write(segment(0), meta, turn, first, end);
    await check(verify);
    const late = fixture(t);
    late.write(segment(0), meta, turn, first, end);
    await late.web.refresh();
    const partial = late.db.exportDatabase();
    late.write(segment(0), meta, turn, tied);
    await late.check(verify);
    for (const backup of [partial, complete, partial]) {
      db.importDatabase(backup);
      verify(db.read().entries);
    }
  }
});

test('last-only Codex usage is subtracted from overlapping cumulative deltas exactly once', async t => {
  const onlyLast = structuredClone(middle);
  delete onlyLast.payload.info.total_token_usage;
  const verify = entries => assert.deepEqual(tokenCounts(entries), [110, 180, 270]);
  for (const [a, b] of [[end, onlyLast], [onlyLast, end]]) {
    const { ctx, write, web, db, check, cli } = fixture(t);
    write(segment(0), meta, turn, first, a);
    await web.refresh();
    write(segment(0), meta, turn, first, b);
    assert.deepEqual(tokenCounts(await cli({ since: Date.parse(end.timestamp) })), [270]);
    await check(verify);
    await check(verify);
    write(segment(0), meta, turn, first, onlyLast, end);
    await check(verify);
    write(segment(0), meta, turn, first, end);
    await check(verify);
    assert.equal(pruneHistory({ confirm: true }, ctx).totalTokens, 180);
    await check(entries => assert.deepEqual(tokenCounts(entries), [110, 270]));
    assert.equal(db.importDatabase(db.exportDatabase()).duplicates, 2);
  }
});

test('last-only increments tied with a Codex counter keep their position when logs rotate', async t => {
  const before = structuredClone(middle);
  delete before.payload.info.total_token_usage;
  before.timestamp = end.timestamp;
  const split = fixture(t);
  split.write(segment(0), meta, turn, first, before);
  await split.web.refresh();
  split.write(segment(0), meta, turn, first, end);
  await split.check(entries => assert.deepEqual(tokenCounts(entries), [110, 180, 270]));

  // The increment can also be *after* the cumulative request. Its tokens
  // were not in that counter, so losing the increment's file must not
  // retroactively reduce the saved difference.
  const full = fixture(t);
  full.write(segment(0), meta, turn, first, end, before);
  await full.web.refresh();
  full.write(segment(0), meta, turn, first, end);
  await full.check(entries => assert.deepEqual(tokenCounts(entries), [110, 180, 450]));
});

test('a scoped Codex query includes earlier increments even when the last visible baseline is in range', async t => {
  const { write, web, cli, check } = fixture(t);
  const a = counter(0, 10, 10), b = counter(1, null, 10), c = counter(2, null, 10), d = counter(3, 40);
  write(segment(0), meta, turn, a, b);
  await web.refresh();
  write(segment(0), meta, turn, a, c, d);
  const since = Date.parse(c.timestamp);
  assert.deepEqual(tokenCounts(await cli({ since })), [10, 10]);
  await check(entries => assert.deepEqual(tokenCounts(entries), [10, 10, 10, 10]));

  // Reverse the order: the cumulative tail is now only in saved history.
  const other = fixture(t);
  other.write(segment(0), meta, turn, a, c, d);
  await other.web.refresh();
  other.write(segment(0), meta, turn, b);
  assert.deepEqual(tokenCounts(await other.cli({ since: Date.parse(d.timestamp) })), [10]);
  await other.check(entries => assert.deepEqual(tokenCounts(entries), [10, 10, 10, 10]));
});

test('a newer last-only increment cannot bring back a previously pruned charge', async t => {
  const { ctx, write, web, check } = fixture(t);
  const increment = (second, input) => ({
    type: 'token_count', timestamp: new Date(2026, 7, 29, 12, 0, second).toISOString(),
    info: { last_token_usage: { input_tokens: input } },
  });
  const start = increment(1, 10), tail = increment(4, 0);
  start.info.total_token_usage = { input_tokens: 10 };
  tail.info = { total_token_usage: { input_tokens: 57 } };
  write(segment(0), meta, turn, start, increment(2, 30), tail);
  await web.refresh();
  write(segment(0), meta, turn, start, tail);
  await web.refresh();
  assert.equal(pruneHistory({ confirm: true }, ctx).totalTokens, 30);
  write(segment(0), meta, turn, start, increment(3, 5), tail);
  for (let i = 0; i < 2; i++) await check(entries => assert.deepEqual(tokenCounts(entries), [5, 10, 12]));
});

test('a cumulative-only tail still present in the logs is not prunable if its baseline rotates out', async t => {
  const { ctx, write, web, db, check, cli } = fixture(t);
  write(segment(0), meta, turn, end);
  await check(entries => assert.equal(entries.length, 0, 'no invented charge for the first counter'));
  write(segment(0), meta, turn, first, middle);
  await web.refresh();
  write(segment(0), meta, turn, end);
  assert.deepEqual(tokenCounts(await cli({ since: Date.parse(end.timestamp) })), [270]);
  await check(entries => assert.deepEqual(tokenCounts(entries), [110, 180, 270]));
  assert.equal(db.read().scans.find(s => s.client === 'codex').entries, 1);
  assert.equal(pruneHistory({ confirm: true }, ctx).removed, 2);
  await check(entries => assert.deepEqual(tokenCounts(entries), [270]));
  assert.equal(pruneHistory({}, ctx).matched, 0);
});

test('pruning an absent middle segment cannot resurrect its tokens in a cumulative tail', async t => {
  const { ctx, write, web, db, check } = fixture(t);
  write(segment(0), meta, turn, ...frames);
  await web.refresh();
  write(segment(0), meta, turn, first, end);
  await web.refresh();
  assert.equal(pruneHistory({ confirm: true }, ctx).totalTokens, 180);
  await check(entries => assert.deepEqual(tokenCounts(entries), [110, 270]));
  const other = fixture(t);
  other.db.importDatabase(db.exportDatabase());
  other.write(segment(0), meta, turn, first, end);
  await other.check(entries => assert.deepEqual(tokenCounts(entries), [110, 270]));
});

test('a late Codex checkpoint also splits an already archived cumulative delta', async t => {
  const { write, web, db, check } = fixture(t);
  write(segment(0), meta, turn, first);
  const tail = write(segment(2), meta, turn, end);
  await web.refresh();
  rmSync(tail);
  write(segment(1), meta, turn, middle);
  await check(entries => assert.deepEqual(tokenCounts(entries), [110, 180, 270]));
  assert.equal(db.read().historyEntries, 1);
  assert.deepEqual(tokenCounts(readDatabaseBackup(db.exportDatabase()).rows.map(r => r.entry)), [110, 180, 270]);
});

test('backup order cannot change a Codex cumulative delta or expose private counters in reports', async t => {
  const source = fixture(t);
  source.write(segment(0), meta, turn, first, end);
  await source.web.refresh();
  const outer = source.db.exportDatabase();
  source.write(segment(0), meta, turn, ...frames);
  await source.web.refresh();
  const full = source.db.exportDatabase();
  for (const [a, b] of [[outer, full], [full, outer]]) {
    const { db, cli, web } = fixture(t);
    db.importDatabase(a);
    db.importDatabase(b);
    assert.equal(db.importDatabase(full).duplicates, 3);
    assert.equal(db.importDatabase(outer).duplicates, 2);
    assert.deepEqual(tokenCounts(await cli()), [110, 180, 270]);
    assert.equal((await web()).totals.totalTokens, 560);
    assert.doesNotMatch(JSON.stringify([await cli(), await web(), db.read().entries]), /codexCounters|replay_key/);
  }
});

test('invalid private Codex metadata cannot be imported or used as a baseline', async t => {
  const source = fixture(t), target = fixture(t);
  source.write(segment(0), meta, turn, ...frames);
  await source.web.refresh();
  const bytes = source.db.exportDatabase();
  for (const [i, counters] of [
    { total: [1, 2, 3] }, { total: [1, -1, 0, 0] }, { total: [1, 0, 0, 0], from: null },
    { total: [1, 0, 0, 0], from: Date.parse(end.timestamp) + 1 }, { total: [1, 0, 0, 0], raw: 'not allowed' },
    { total: [1000, 500, 100, 100], backupStart: { time: 0, total: [-1, 0, 0, 0] } },
    { total: [1000, 500, 100, 100], backupStart: { time: 0, total: [1000, 500, 100, 100] } },
    { total: [1000, 500, 100, 100], backupStart: { time: 0, total: [0, 0, 0, 0], raw: 1 } },
    { total: [1000, 500, 100, 100], anchor: { time: 0, total: [0, 0, 0, 0] } },
    { total: [1000, 500, 100, 100], from: 0, anchor: { time: 1, total: [0, 0, 0, 0] } },
    { total: [1000, 500, 100, 100], from: 1, anchor: { time: 0, total: [1000, 500, 100, 100] } },
    { total: [1000, 500, 100, 100], from: 1, deducted: 'codex:' + '0'.repeat(64) },
    { total: [1000, 500, 100, 100], from: 1, anchor: { time: 0, total: [0, 0, 0, 0] }, deducted: 'raw' },
  ].entries()) {
    const file = path.join(source.home, 'invalid-' + i + '.sqlite');
    writeFileSync(file, bytes);
    const sql = new DatabaseSync(file);
    try {
      if (counters.backupStart) sql.exec("UPDATE usage_sources SET import_kind='backup'");
      sql.prepare('UPDATE usage_events SET extra_json = ?').run(JSON.stringify({ codexCounters: counters }));
    } finally { sql.close(); }
    assert.throws(() => target.db.importDatabase(readFileSync(file)), { code: 'BAD_DATABASE' });
    assert.equal(target.db.read(), null);
  }
});

test('a repeated cumulative counter is not another charge when the original segment rotates', async t => {
  const repeated = { ...end, info: { total_token_usage: middle.payload.info.total_token_usage } };
  for (const [a, b] of [[middle, repeated], [repeated, middle]]) {
    const { write, web, db, check } = fixture(t);
    write(segment(0), meta, turn, first, a);
    await web.refresh();
    const backup = db.exportDatabase();
    write(segment(0), meta, turn, first, b);
    await check(entries => assert.deepEqual(tokenCounts(entries), [110, 180]));
    assert.equal(db.read().entries[1].timestamp, Date.parse(middle.timestamp));
    assert.equal(db.importDatabase(backup).duplicates, 2);
    assert.equal(db.read().entries.length, 2);
  }
});

test('a repeated Codex total can cover an earlier gap before a last-only increment', async t => {
  const a = counter(0, 10, 10), c = counter(2, null, 30), d = counter(3, 60);
  for (const b of [counter(1, 30, 20), counter(1, null, 20)]) {
    const verify = entries => assert.deepEqual(entries.map(e => [e.timestamp, e.inputTokens]).sort(),
      [a, b, c].map((e, i) => [Date.parse(e.timestamp), (i + 1) * 10]));
    const complete = [a, b, c, d], partial = [a, c, d];
    const backups = [];
    for (const [start, next] of [[complete, partial], [partial, complete]]) {
      const { write, check, cli, web, db } = fixture(t);
      write(segment(0), meta, turn, ...start);
      await web.refresh();
      backups.push(db.exportDatabase());
      write(segment(0), meta, turn, ...next);
      assert.deepEqual(tokenCounts(await cli({ since: Date.parse(c.timestamp) })), [30]);
      await check(verify);
      write(segment(0), meta, turn, ...start);
      await check(verify);
    }
    for (const [one, two] of [backups, backups.toReversed()]) {
      const { db, ctx, web, write } = fixture(t);
      db.importDatabase(one);
      db.importDatabase(two);
      verify(db.read().entries);
      for (const bytes of backups) assert.equal(db.importDatabase(bytes).duplicates, 3);
      write(segment(0), meta, turn, ...complete);
      await web.refresh();
      write(segment(0), meta, turn);
      await web.refresh();
      assert.equal(pruneHistory({ confirm: true }, ctx).removed, 0);
      verify(db.read().entries);
    }
    // A wider backup can have just one difference for both missing
    // requests. Both remain protected once their logs are available.
    const source = fixture(t);
    source.write(segment(0), meta, turn, a, d);
    await source.web.refresh();
    const outer = source.db.exportDatabase();
    for (const restoreFirst of [true, false]) {
      const { db, ctx, web, write } = fixture(t);
      if (restoreFirst) db.importDatabase(outer);
      write(segment(0), meta, turn, ...complete, counter(4, 100, 40));
      await web.refresh();
      if (!restoreFirst) assert.equal(db.importDatabase(outer).duplicates, 2);
      write(segment(0), meta, turn);
      await web.refresh();
      assert.equal(pruneHistory({ confirm: true }, ctx).totalTokens, 40);
      verify(db.read().entries);
    }
  }
});

test('a repeated total tied with an explicit Codex request does not depend on file order', async t => {
  const { check, write } = fixture(t);
  const a = counter(0, 10, 10), b = counter(1, 30, 20), repeat = counter(1, 30);
  write(segment(0), meta, turn, a, repeat);
  const original = write(segment(1), meta, turn, b);
  const verify = entries => assert.deepEqual(tokenCounts(entries), [10, 20]);
  await check(verify);
  rmSync(original);
  await check(verify);
  const single = fixture(t);
  single.write(segment(0), meta, turn, a, repeat, b);
  await single.check(verify);
});

test('an imported Codex delta protects requests found in stages, not unrelated local records', async t => {
  const a = counter(0, 10, 10), b = counter(1, 30, 20), c = counter(2, null, 30);
  const d = counter(3, 60), later = counter(4, 100, 40);
  const source = fixture(t);
  source.write(segment(0), meta, turn, a, d);
  await source.web.refresh();
  const outer = source.db.exportDatabase();
  for (const firstScan of [[a, b, d], [a, c, d], [b], [c]]) {
    for (const restoreFirst of [true, false]) {
      const { ctx, db, web, write, check } = fixture(t);
      if (restoreFirst) db.importDatabase(outer);
      write(segment(0), meta, turn, ...firstScan);
      await web.refresh();
      if (!restoreFirst) db.importDatabase(outer);
      const split = readDatabaseBackup(db.exportDatabase()).rows;
      assert.equal(split.length, 3);
      assert.ok(split.every(r => r.import_kind === 'backup'));
      write(segment(0), meta, turn, a, b, c, d, later);
      await check(entries => assert.deepEqual(tokenCounts(entries), [10, 20, 30, 40]));
      write(segment(0), meta, turn);
      await web.refresh();
      assert.equal(pruneHistory({ confirm: true }, ctx).totalTokens, 40);
      assert.equal(db.importDatabase(outer).duplicates, 2);
      assert.deepEqual(tokenCounts(db.read().entries), [10, 20, 30]);
    }
  }
});

test('a later explicit checkpoint does not discard backup coverage for an unresolved earlier gap', async t => {
  const a = counter(0, 10, 10), b = counter(1, 30, 20), c = counter(2, 60, 30);
  for (const d of [counter(3, 60), counter(3, 100)]) {
    const source = fixture(t);
    source.write(segment(0), meta, turn, a, d);
    await source.web.refresh();
    const outer = source.db.exportDatabase();
    for (const restoreFirst of [true, false]) {
      const { ctx, db, web, write } = fixture(t);
      if (restoreFirst) db.importDatabase(outer);
      write(segment(0), meta, turn, a, c, d);
      await web.refresh();
      if (!restoreFirst) db.importDatabase(outer);
      assert.ok(readDatabaseBackup(db.exportDatabase()).rows.every(r => r.import_kind === 'backup'));
      assert.equal(db.importDatabase(outer).duplicates, 2);
      assert.doesNotMatch(JSON.stringify(await web()), /backupStart|codexCounters/);
      const intermediate = db.exportDatabase();
      const replica = fixture(t);
      replica.db.importDatabase(intermediate);
      for (const target of [{ ctx, db, web, write }, replica]) {
        target.write(segment(0), meta, turn, a, b, c, d);
        await target.web.refresh();
        target.write(segment(0), meta, turn);
        await target.web.refresh();
        assert.equal(pruneHistory({ confirm: true }, target.ctx).removed, 0);
        assert.equal(summarize(target.db.read().entries).totalTokens, d.info.total_token_usage.input_tokens);
      }
    }
  }
});

test('the last-only increment before a same-time repeated counter is counted once after backfill', async t => {
  const a = counter(0, 10, 10), b = counter(1, 30, 20);
  const c = counter(2, null, 30), d = counter(2, 60);
  const all = [a, b, c, d];
  const verify = entries => assert.deepEqual(tokenCounts(entries), [10, 20, 30]);
  for (const gap of [[a, c, d], [a, b, d]]) {
    const backups = [];
    for (const [start, next] of [[gap, all], [all, gap]]) {
      const { db, web, write, check } = fixture(t);
      write(segment(0), meta, turn, ...start);
      await web.refresh();
      backups.push(db.exportDatabase());
      write(segment(0), meta, turn, ...next);
      await check(verify);
      await check(verify);
    }
    for (const [one, two] of [backups, backups.toReversed()]) {
      const { db } = fixture(t);
      db.importDatabase(one);
      db.importDatabase(two);
      verify(db.read().entries);
      assert.equal(db.importDatabase(one).duplicates, 3);
      assert.equal(db.importDatabase(two).duplicates, 3);
    }
  }
});

test('a repeated first observation cannot overwrite or orphan a saved Codex interval', async t => {
  const early = counter(0, null, 20), start = counter(1, 100);
  const pending = counter(2, 150), tail = counter(3, 150);
  const original = fixture(t);
  original.write(segment(0), meta, turn, start, tail);
  await original.web.refresh();
  const backup = original.db.exportDatabase();
  for (const imported of [false, true]) {
    for (const before of [[], [early]]) {
      const { ctx, db, web, write, check } = fixture(t);
      if (imported) db.importDatabase(backup);
      else {
        write(segment(0), meta, turn, start, tail);
        await web.refresh();
      }
      write(segment(0), meta, turn, ...before, pending, tail);
      const verify = entries => assert.deepEqual(tokenCounts(entries), before.length ? [20, 50] : [50]);
      await check(verify);
      await check(verify);
      assert.equal(pruneHistory({ confirm: true }, ctx).removed, 0);
      verify(db.read().entries);
      write(segment(0), meta, turn, ...before, tail);
      await check(verify);
      assert.equal(pruneHistory({ confirm: true }, ctx).removed, 0);
    }
  }
});

test('a same-sized request before the backup baseline cannot take protection from the real gap', async t => {
  const early = counter(0, null, 20), start = counter(1, 100);
  const gap = counter(2, 120);
  for (const rest of [[counter(4, 150)], [counter(3, null, 30), counter(4, 180)]]) {
    const source = fixture(t);
    source.write(segment(0), meta, turn, start, ...rest);
    await source.web.refresh();
    const backup = source.db.exportDatabase();
    assert.deepEqual(tokenCounts(source.db.read().entries), rest.length === 1 ? [50] : [30, 50]);
    for (const importFirst of [true, false]) {
      const { ctx, db, web, write, check, cli } = fixture(t);
      if (importFirst) db.importDatabase(backup);
      write(segment(0), meta, turn, early, gap, ...rest);
      if (importFirst) {
        const until = Date.parse(gap.timestamp);
        assert.deepEqual(tokenCounts(await cli({ clients: ['codex'], since: until, until })), [20]);
        assert.deepEqual(tokenCounts(await cli({ until })), [20, 20]);
      }
      await web.refresh();
      if (!importFirst) db.importDatabase(backup);
      const origins = () => readDatabaseBackup(db.exportDatabase()).rows
        .map(r => [r.entry.timestamp, r.import_kind]).sort(([a], [b]) => a - b);
      const local = [Date.parse(early.timestamp), null];
      const later = rest.map(e => [Date.parse(e.timestamp), 'backup']);
      // During a scan the pending gap can already use the restored
      // starting counter. A backup contains only committed requests.
      const restored = [Date.parse(gap.timestamp), 'backup'];
      assert.deepEqual(origins(), importFirst ? [local, restored, ...later] : [local, ...later]);
      // Both orders can now resolve the same first observation even
      // before the log containing the original starting total returns.
      const verify = entries => assert.deepEqual(tokenCounts(entries), rest.length === 1 ? [20, 20, 30] : [20, 20, 30, 30]);
      await check(verify);
      write(segment(0), meta, turn, early, start, gap, ...rest);
      await check(verify);
      const protectedRows = [restored, ...later];
      assert.deepEqual(origins(), [local, ...protectedRows]);
      write(segment(0), meta, turn);
      await web.refresh();
      assert.equal(pruneHistory({ confirm: true }, ctx).removed, 1);
      assert.deepEqual(origins(), protectedRows);
    }
  }
});

test('a later last-only baseline cannot outweigh a narrower imported Codex interval', async t => {
  const early = counter(0, 20, 20), start = counter(1, 100);
  const increment = counter(2, null, 30), tail = counter(3, 160);
  const source = fixture(t);
  source.write(segment(0), meta, turn, start, tail);
  await source.web.refresh();
  const backup = source.db.exportDatabase();
  for (const importFirst of [true, false]) {
    const { ctx, db, web, write, check } = fixture(t);
    if (importFirst) db.importDatabase(backup);
    write(segment(0), meta, turn, early, increment, tail);
    await web.refresh();
    if (!importFirst) db.importDatabase(backup);
    assert.deepEqual(tokenCounts(db.read().entries), [20, 30, 30]);
    write(segment(0), meta, turn, early, start, increment, tail);
    await check(entries => assert.deepEqual(tokenCounts(entries), [20, 30, 30, 80]));
    write(segment(0), meta, turn);
    await web.refresh();
    assert.equal(pruneHistory({ confirm: true }, ctx).totalTokens, 100);
    assert.deepEqual(db.read().entries.map(e => e.timestamp).sort(),
      [Date.parse(increment.timestamp), Date.parse(tail.timestamp)]);
  }
});

test('a backup ending at the same total can cover a different set of increments', async t => {
  const early = counter(0, 10, 10), start = counter(1, 30);
  const b = counter(2, null, 30), c = counter(3, null, 40), tail = counter(4, 100);
  const source = fixture(t);
  source.write(segment(0), meta, turn, start, tail);
  await source.web.refresh();
  const backup = source.db.exportDatabase();
  const local = [early, b, c, tail];
  const verify = entries => assert.deepEqual(tokenCounts(entries), [10, 20, 30, 40]);
  const other = fixture(t);
  other.write(segment(0), meta, turn, ...local);
  await other.web.refresh();
  const second = other.db.exportDatabase();
  for (const [one, two] of [[backup, second], [second, backup]]) {
    const { db, web, write, ctx } = fixture(t);
    db.importDatabase(one);
    db.importDatabase(two);
    verify(db.read().entries);
    assert.equal(db.importDatabase(backup).duplicates, 1);
    assert.equal(db.importDatabase(second).duplicates, 4);
    write(segment(0), meta, turn, early, start, b, c, tail);
    await web.refresh();
    write(segment(0), meta, turn);
    await web.refresh();
    assert.equal(pruneHistory({ confirm: true }, ctx).removed, 0);
  }
  source.write(segment(0), meta, turn, ...local);
  assert.deepEqual(tokenCounts(await source.cli({ since: Date.parse(tail.timestamp) })), [20]);
  await source.check(verify);
  await source.check(verify);
  for (const importFirst of [true, false]) {
    const { db, ctx, write, web, check } = fixture(t);
    if (importFirst) db.importDatabase(backup);
    write(segment(0), meta, turn, early, b, c, tail);
    await web.refresh();
    if (!importFirst) db.importDatabase(backup);
    write(segment(0), meta, turn, early, start, b, c, tail);
    await check(entries => assert.deepEqual(tokenCounts(entries), [10, 20, 30, 40]));
    write(segment(0), meta, turn);
    await web.refresh();
    assert.equal(pruneHistory({ confirm: true }, ctx).totalTokens, 30);
    assert.deepEqual(tokenCounts(db.read().entries), [30, 40]);
  }
});

test('one saved difference can split into new details and a smaller unobserved gap', async t => {
  const a = counter(0, 10, 10), start = counter(1, 30), b = counter(2, null, 30);
  const c = counter(3, null, 40), tail = counter(4, 100);
  const backups = [];
  for (const frames of [[a, b, tail], [start, c, tail]]) {
    const { db, web, write } = fixture(t);
    write(segment(0), meta, turn, ...frames);
    await web.refresh();
    backups.push(db.exportDatabase());
  }
  for (const [one, two] of [backups, backups.toReversed()]) {
    const { db, web, write, check } = fixture(t);
    db.importDatabase(one);
    db.importDatabase(two);
    const verify = entries => assert.deepEqual(tokenCounts(entries), [10, 20, 30, 40]);
    verify(db.read().entries);
    for (const bytes of backups) assert.equal(db.importDatabase(bytes).imported, 0);
    verify(db.read().entries);
    write(segment(0), meta, turn, a, start, b, c, tail);
    await check(verify);
    await web.refresh();
    verify(db.read().entries);
  }
});

test('an older same-time increment stays before a repeated total after filling the gap', async t => {
  const a = counter(0, 10, 10), c = counter(2, null, 30), d = counter(2, 60);
  for (const b of [counter(1, 30, 20), counter(1, null, 20)]) {
    const { write, web, check, cli } = fixture(t);
    write(segment(0), meta, turn, a, c, d);
    await web.refresh();
    write(segment(0), meta, turn, b, d);
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(tokenCounts(await cli({ since: Date.parse(c.timestamp) })), [30]);
      await check(entries => assert.deepEqual(tokenCounts(entries), [10, 20, 30]));
    }
  }
});

test('a confirmed same-time duplicate coalesces two previously separate saved rows', async t => {
  const a = counter(0, 10, 10), c = counter(1, null, 30), d = counter(1, 40);
  const source = fixture(t);
  source.write(segment(0), meta, turn, a, d);
  await source.web.refresh();
  const charges = new DatabaseSync(source.db.file);
  try {
    charges.prepare('UPDATE usage_events SET reported_cost = 1, cost_usd = 0.42 WHERE timestamp = ?').run(Date.parse(d.timestamp));
  } finally { charges.close(); }
  const backup = source.db.exportDatabase();
  for (const imported of [true, false]) {
    const { write, web, db, ctx, check } = fixture(t);
    write(segment(0), meta, turn, a, c);
    await web.refresh();
    if (imported) db.importDatabase(backup);
    else {
      write(segment(0), meta, turn, a, d);
      await web.refresh();
    }
    write(segment(0), meta, turn, a, c, d);
    const verify = entries => {
      assert.deepEqual(tokenCounts(entries), [10, 30]);
      if (imported) assert.equal(entries.find(e => e.inputTokens === 30).costUsd, 0.42);
    };
    if (imported) {
      const sql = new DatabaseSync(db.file);
      try {
        const original = sql.prepare('SELECT * FROM usage_events JOIN usage_sources ON event_id = id ORDER BY id');
        const before = original.all();
        assert.equal(before.length, 3);
        sql.exec("CREATE TRIGGER reject_alias BEFORE UPDATE ON usage_events BEGIN SELECT RAISE(ABORT, 'reject alias'); END");
        await assert.rejects(web.refresh(), /reject alias/);
        assert.deepEqual(original.all(), before);
        sql.exec('DROP TRIGGER reject_alias');
      } finally { sql.close(); }
    }
    await check(verify);
    await check(verify);
    assert.equal(readDatabaseBackup(db.exportDatabase()).rows.length, 2);
    write(segment(0), meta, turn);
    await web.refresh();
    assert.equal(pruneHistory({ confirm: true }, ctx).removed, imported ? 0 : 2);
  }
});

test('an equal last-only charge already subtracted from a difference cannot replace the gap', async t => {
  const a = counter(0, 10, 10), b = counter(1, 30);
  for (const amount of [20, 30]) {
    const c = counter(2, null, amount), d = counter(2, 30 + amount);
    const batch = [a, c, d], full = [a, b, c, d];
    const source = fixture(t);
    source.write(segment(0), meta, turn, ...batch);
    await source.web.refresh();
    const backup = source.db.exportDatabase();
    for (const imported of [true, false]) {
      const { write, web, db, check, ctx } = fixture(t);
      write(segment(0), meta, turn, b, d);
      await web.refresh();
      if (imported) db.importDatabase(backup);
      else {
        write(segment(0), meta, turn, ...batch);
        await web.refresh();
      }
      const verify = entries => assert.deepEqual(tokenCounts(entries), [10, 20, amount]);
      verify(db.read().entries);
      write(segment(0), meta, turn, c);
      await check(verify);
      await check(verify);
      if (imported) assert.equal(pruneHistory({ confirm: true }, ctx).removed, 0);
      write(segment(0), meta, turn, ...full);
      await check(verify);
      await check(verify);
      const byTime = db.read().entries.sort((x, y) => x.timestamp - y.timestamp);
      assert.deepEqual(byTime.map(e => e.timestamp), [a, b, c].map(e => Date.parse(e.timestamp)));
      if (imported) assert.ok(readDatabaseBackup(db.exportDatabase()).rows.every(r => r.import_kind === 'backup'));
    }
  }
});

test('confirming the order of tied Codex requests undoes any extra subtraction from the next delta', async t => {
  const a = counter(0, 10, 10), b = counter(1, null, 20), d = counter(1, 30);
  const c = counter(2, null, 40), end = counter(3, 120);
  const { write, web, check, cli, db } = fixture(t);
  write(segment(0), meta, turn, b);
  await web.refresh();
  write(segment(0), meta, turn, a, d, c, end);
  await web.refresh();
  const ambiguous = db.exportDatabase();
  write(segment(0), meta, turn, a, b, d, c, end);
  const verify = entries => assert.deepEqual(tokenCounts(entries), [10, 20, 40, 50]);
  assert.deepEqual(tokenCounts(await cli({ since: Date.parse(end.timestamp) })), [50]);
  await check(verify);
  await check(verify);
  const confirmed = db.exportDatabase();
  for (const [one, two] of [[confirmed, ambiguous], [ambiguous, confirmed]]) {
    const target = fixture(t);
    target.db.importDatabase(one);
    target.db.importDatabase(two);
    verify(target.db.read().entries);
    assert.equal(target.db.importDatabase(ambiguous).duplicates, 5);
    assert.equal(target.db.importDatabase(confirmed).duplicates, 4);
    verify(target.db.read().entries);
  }
});

test('a tied Codex correction respects input, cache, output and reasoning independently', async t => {
  const usage = ([input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens]) =>
    ({ input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens });
  const frame = (i, total, last) => ({
    ...counter(i), info: {
      ...(total && { total_token_usage: usage(total) }),
      ...(last && { last_token_usage: usage(last) }),
    },
  });
  const a = frame(0, [10, 2, 3, 1], [10, 2, 3, 1]);
  const b = frame(1, null, [20, 10, 5, 3]), repeat = frame(1, [30, 12, 8, 4]);
  for (const [total, tail] of [
    [[80, 12, 9, 4], [50, 0, 1, 0]], // output and cache smaller than the repeated request
    [[70, 42, 12, 5], [10, 30, 4, 1]],
    [[65, 40, 18, 9], [7, 28, 10, 5]], // an extra deduction would leave cache > input
    [[85, 25, 15, 10], [42, 13, 7, 6]], // or reasoning > output
  ]) {
    const end = frame(2, total);
    const { write, db, web, check, cli } = fixture(t);
    write(segment(0), meta, turn, b);
    await web.refresh();
    write(segment(0), meta, turn, a, repeat, end);
    await web.refresh();
    const partial = db.exportDatabase();
    write(segment(0), meta, turn, a, b, repeat, end);
    const verify = entries => {
      const e = entries.find(e => e.timestamp === Date.parse(end.timestamp));
      assert.deepEqual([e.inputTokens, e.cacheReadTokens, e.outputTokens, e.reasoningTokens], tail);
      assert.equal(summarize(entries).totalTokens, total[0] + total[2]);
    };
    assert.equal((await cli({ since: Date.parse(end.timestamp) }))[0].outputTokens, tail[2]);
    await check(verify);
    await check(verify);
    const full = db.exportDatabase();
    for (const [one, two] of [[partial, full], [full, partial]]) {
      const target = fixture(t);
      target.db.importDatabase(one);
      target.db.importDatabase(two);
      verify(target.db.read().entries);
      assert.equal(target.db.importDatabase(partial).duplicates, 4);
      verify(target.db.read().entries);
    }
  }
  // Resolving the duplicate and discovering another increment can happen
  // in one scan. Only the part not explained by that increment returns.
  const c = frame(2, null, [40, 30, 4, 1]), late = frame(3, null, [8, 7, 1, 0]);
  const end = frame(4, [114, 71, 17, 8]);
  const { write, web, check } = fixture(t);
  write(segment(0), meta, turn, b);
  await web.refresh();
  write(segment(0), meta, turn, a, repeat, c, end);
  await web.refresh();
  write(segment(0), meta, turn, a, b, repeat, c, late, end);
  await check(entries => {
    const tail = entries.find(e => e.timestamp === Date.parse(end.timestamp));
    assert.deepEqual([tail.inputTokens, tail.cacheReadTokens, tail.outputTokens, tail.reasoningTokens], [14, 22, 4, 3]);
    assert.equal(summarize(entries).totalTokens, 131);
  });
});

test('confirming a Codex duplicate undoes only the extra deduction even after pruning an increment', async t => {
  const a = counter(0, 10, 10), b = counter(1, null, 20), d = counter(1, 30);
  const end = counter(3, 120);
  for (const doubleCounted of [true, false]) {
    const { ctx, db, web, write, check, cli } = fixture(t);
    const refresh = async (...events) => {
      write(segment(0), meta, turn, ...events);
      await web.refresh();
    };
    // Both histories have an end delta of 30 and the same baseline time
    // after cleanup. Only the first had already deducted B alongside D.
    const removed = doubleCounted ? 40 : 60;
    const f = counter(2, null, removed);
    if (doubleCounted) await refresh(b);
    await refresh(a, d, f, end);
    await refresh(a, d, end);
    const time = Date.parse(f.timestamp);
    assert.equal(pruneHistory({ since: time, until: time }, ctx).totalTokens, removed);
    assert.equal(pruneHistory({ since: time, until: time, confirm: true }, ctx).removed, 1);
    if (!doubleCounted) await refresh(b);
    const before = db.exportDatabase();
    write(segment(0), meta, turn, a, b, d, end);
    const tail = 90 - removed;
    assert.deepEqual(tokenCounts(await cli({ since: Date.parse(end.timestamp) })), [tail]);
    await check(entries => assert.deepEqual(tokenCounts(entries), [10, 20, tail]));
    const snapshot = db.exportDatabase();
    assert.equal(db.importDatabase(snapshot).duplicates, 3);
    for (const [one, two] of [[before, snapshot], [snapshot, before]]) {
      const target = fixture(t);
      target.db.importDatabase(one);
      target.db.importDatabase(two);
      assert.deepEqual(tokenCounts(target.db.read().entries), [10, 20, tail]);
      assert.equal(target.db.importDatabase(before).duplicates, 4);
      assert.doesNotMatch(JSON.stringify(await target.web()), /codexCounters|deducted|replay_key/);
    }
    write(segment(0), meta, turn, a, b, d, f, end);
    for (let i = 0; i < 2; i++) {
      await check(entries => assert.equal(summarize(entries).totalTokens, 120));
    }
  }
});

test('a returning Codex request can confirm an old deduction after either or both copies were pruned', async t => {
  const a = counter(0, 10, 10), b = counter(1, null, 20), d = counter(1, 30);
  for (const middle of [[], [counter(2, null, 40)]]) {
    const end = counter(3, middle.length ? 120 : 80);
    for (const kept of [[d], [b], []]) {
      const { ctx, db, web, write, check, cli } = fixture(t);
      write(segment(0), meta, turn, b);
      await web.refresh();
      write(segment(0), meta, turn, a, d, ...middle, end);
      await web.refresh();
      write(segment(0), meta, turn, a, ...kept, end);
      await web.refresh();
      const pruned = pruneHistory({ confirm: true }, ctx);
      assert.equal(pruned.removed, 2 - kept.length + middle.length);
      const before = db.exportDatabase();
      write(segment(0), meta, turn, a, b, d, end);
      assert.deepEqual(tokenCounts(await cli({ since: Date.parse(end.timestamp) })), [50]);
      const verify = entries => assert.deepEqual(tokenCounts(entries), [10, 20, 50]);
      await check(verify);
      await check(verify);
      const confirmed = db.exportDatabase();
      const replica = fixture(t);
      replica.db.importDatabase(before);
      replica.write(segment(0), meta, turn, a, b, d, end);
      await replica.check(verify);
      for (const [one, two] of [[before, confirmed], [confirmed, before]]) {
        const restored = fixture(t);
        restored.db.importDatabase(one);
        restored.db.importDatabase(two);
        verify(restored.db.read().entries);
        assert.equal(restored.db.importDatabase(confirmed).duplicates, 3);
      }
      write(segment(0), meta, turn, a, b, d, ...middle, end);
      await check(entries => assert.equal(summarize(entries).totalTokens, middle.length ? 120 : 80));
    }
  }
});

test('a headerless request replacing a Codex difference keeps its billing channel and known model', async t => {
  const a = counter(0, 10, 10), c = counter(1, null, 30), d = counter(1, 40);
  const id = '12345678-abcd-1234-abcd-123456789abc';
  const file = '.codex/sessions/rollout-2026-08-29T00-00-00-' + id + '.jsonl';
  const header = { type: 'session_meta', payload: { id, cwd: 'C:/proj', model_provider: 'my_proxy' } };
  for (const exists of [false, true]) {
    for (const context of [[turn], []]) {
      const { db, write, web, check } = fixture(t);
      write('cache/litellm-pricing.json', { fetchedAt: Date.now(), data: {
        'gpt-5.2': { mode: 'chat', litellm_provider: 'openai', input_cost_per_token: 1, output_cost_per_token: 1 },
      } });
      if (exists) {
        write(file, ...context, a, c);
        await web.refresh();
      }
      write(file, header, turn, a, d);
      await web.refresh();
      write(file, ...context, a, c, d);
      const verify = entries => {
        assert.deepEqual(tokenCounts(entries), [10, 30]);
        for (const e of entries) {
          assert.deepEqual([e.providerId, e.directory, e.model, e.costUsd], ['my_proxy', 'C:/proj', 'gpt-5.2', null]);
        }
      };
      await check(verify);
      await check(verify);
      const other = fixture(t);
      const bytes = db.exportDatabase();
      assert.equal(other.db.importDatabase(bytes).imported, 2);
      assert.equal(other.db.importDatabase(bytes).duplicates, 2);
      verify(other.db.read().entries);
    }
  }
});

test('overlapping backups can fill different gaps at the same repeated counter', async t => {
  const a = counter(0, 10, 10), b = counter(1, 30, 20);
  const c = counter(2, null, 30), d = counter(3, null, 40), repeat = counter(4, 100);
  const left = [a, c, d, repeat], right = [a, b, repeat];
  for (const [local, remote] of [[left, right], [right, left]]) {
    const source = fixture(t);
    source.write(segment(0), meta, turn, ...remote);
    await source.web.refresh();
    const bytes = source.db.exportDatabase();
    const { write, web, db, ctx } = fixture(t);
    write(segment(0), meta, turn, ...local);
    await web.refresh();
    const result = db.importDatabase(bytes);
    assert.equal(result.imported + result.updated + result.duplicates, remote.length);
    assert.ok(readDatabaseBackup(db.exportDatabase()).rows.every(r => r.import_kind === 'backup'));
    assert.equal(db.importDatabase(bytes).duplicates, remote.length);
    write(segment(0), meta, turn);
    await web.refresh();
    assert.equal(pruneHistory({ confirm: true }, ctx).removed, 0);
    assert.deepEqual(tokenCounts(db.read().entries), [10, 20, 30, 40]);
  }
});

test('a late checkpoint narrows a saved difference even when the last increment shares its timestamp', async t => {
  const { write, check, web } = fixture(t);
  write(segment(0), meta, turn, counter(0, 10, 10), counter(2, null, 30), counter(2, 100));
  await web.refresh();
  write(segment(0), meta, turn, counter(1, 30, 20));
  const verify = entries => assert.deepEqual(tokenCounts(entries), [10, 20, 30, 40]);
  await check(verify);
  await check(verify);
});

test('Codex last-only replays in a headerless archive retain their model and multiplicity', async t => {
  const { write, web, check, db } = fixture(t);
  const event = structuredClone(first);
  delete event.payload.info.total_token_usage;
  const file = write(segment(0), meta, turn, event, event);
  await web.refresh();
  rmSync(file);
  write('.codex/archived_sessions/log.jsonl', meta, event);
  await check(entries => {
    assert.deepEqual(entries.map(e => e.model), ['gpt-5.2', 'gpt-5.2']);
    assert.deepEqual(tokenCounts(entries), [110, 110]);
  });
  assert.equal(db.read().historyEntries, 1);
});

test('Codex equal per-request tokens at the same time do not collapse distinct cumulative snapshots', async t => {
  const { write, web, db, check } = fixture(t);
  const other = structuredClone(first);
  other.payload.info.total_token_usage.input_tokens += 100;
  other.payload.info.total_token_usage.total_tokens += 100;
  write(segment(0), meta, turn, first);
  await web.refresh();
  const old = db.exportDatabase();
  write(segment(0), meta, turn, other);
  await check(entries => assert.deepEqual(tokenCounts(entries), [110, 110]));
  assert.equal(db.read().historyEntries, 1);
  write(segment(0), meta, turn, other, first);
  await check(entries => assert.deepEqual(tokenCounts(entries), [110, 110]));
  assert.equal(db.read().historyEntries, 0);
  assert.equal(db.importDatabase(old).duplicates, 1);
  assert.equal(db.importDatabase(db.exportDatabase()).duplicates, 2);
});

test('a Codex archive missing session_meta keeps the known directory and custom billing channel', async t => {
  const { write, web, db, check } = fixture(t);
  const id = '12345678-abcd-1234-abcd-123456789abc';
  const name = 'rollout-2026-08-29T00-00-00-' + id + '.jsonl';
  write('cache/litellm-pricing.json', { fetchedAt: Date.now(), data: {
    'gpt-5.2': { mode: 'chat', litellm_provider: 'openai', input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 },
  } });
  const file = write('.codex/sessions/' + name,
    { ...meta, payload: { ...meta.payload, id, model_provider: 'my_proxy' } }, turn, first);
  await web.refresh();
  assert.equal(db.read().entries[0].costUsd, null);
  rmSync(file);
  write('.codex/archived_sessions/' + name, turn, first);
  await check(entries => {
    assert.equal(entries.length, 1);
    const [entry] = entries;
    assert.deepEqual([entry.providerId, entry.directory, entry.costUsd], ['my_proxy', meta.payload.cwd, null]);
  });
});

const zcode = JSON.parse(readFileSync(new URL('./fixtures/zcode/cli/rollout/model-io-sess_z1.jsonl', import.meta.url), 'utf8').split('\n')[0]);
function zcodeDb(home, reasoning) {
  const dir = path.join(home, '.zcode/cli/db');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'db.sqlite');
  const sql = new DatabaseSync(file);
  try {
    sql.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT);
      CREATE TABLE model_usage (session_id TEXT, model_id TEXT, started_at INTEGER, completed_at INTEGER,
        input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
        cache_creation_input_tokens INTEGER, cache_read_input_tokens INTEGER)`);
    sql.prepare('INSERT INTO session VALUES (?,?,?)').run(zcode.sessionId, '/test', 'zcode');
    const put = sql.prepare('INSERT INTO model_usage VALUES (?,?,?,?,?,?,?,?,?)');
    const usage = zcode.response.usage;
    for (const count of reasoning) put.run(zcode.sessionId, zcode.model.modelId, Date.parse(zcode.startedAt),
      Date.parse(zcode.completedAt), usage.inputTokens, usage.outputTokens, count, usage.cacheWriteTokens, usage.cacheReadTokens);
  } finally { sql.close(); }
  return file;
}

test('ZCode database and rollout copies match in both directions while retaining each occurrence', async t => {
  const { home, write, web, db, check } = fixture(t);
  write('.zcode/cli/rollout/model-io-test.jsonl', zcode, zcode);
  await web.refresh();
  const logBackup = db.exportDatabase();
  const sqlFile = zcodeDb(home, [10, 20]);
  const verify = entries => {
    assert.deepEqual(tokenCounts(entries), [1150, 1150]);
    assert.deepEqual(entries.map(e => e.reasoningTokens).sort((a, b) => a - b), [10, 20]);
    assert.ok(entries.every(e => e.directory === '/test' && e.providerId === zcode.model.providerId));
  };
  await check(verify);
  const sqlBackup = db.exportDatabase();
  rmSync(sqlFile);
  await check(verify);
  assert.equal(db.read().historyEntries, 0);
  zcodeDb(home, [20, 10]);
  await check(verify);
  for (const [a, b] of [[logBackup, sqlBackup], [sqlBackup, logBackup]]) {
    const target = fixture(t);
    assert.equal(target.db.importDatabase(a).imported, 2);
    assert.equal(target.db.importDatabase(b).entries, 2);
    assert.equal(target.db.importDatabase(b).duplicates, 2);
    verify(target.db.read().entries);
  }
});
