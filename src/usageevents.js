// One physical request, one source state. A request can be both imported and
// local; only a successful scan can move a missing local request into history.
import { reconcileUsage } from './usageidentity.js';
import { validCounters } from './codexcounters.js';
import { sqliteRows } from './sqliterows.js';

export const SCHEMA_VERSION = 2;
export const EVENT_TABLES = ['usage_events', 'usage_sources', 'usage_sessions', 'import_prices', 'collection_runs'];

export function createEventTables(db) {
  db.exec(`
    CREATE TABLE usage_sessions (
      id INTEGER PRIMARY KEY, client TEXT NOT NULL, session_id TEXT, directory TEXT, title TEXT
    );
    CREATE INDEX sessions_client_id ON usage_sessions(client, session_id);
    CREATE TABLE import_prices (
      id INTEGER PRIMARY KEY, price_json TEXT NOT NULL UNIQUE
    );
    CREATE TABLE usage_events (
      id INTEGER PRIMARY KEY,
      fingerprint TEXT NOT NULL UNIQUE,
      client TEXT NOT NULL,
      session_ref INTEGER REFERENCES usage_sessions(id),
      timestamp INTEGER, model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL CHECK(input_tokens >= 0),
      output_tokens INTEGER NOT NULL CHECK(output_tokens >= 0),
      reasoning_tokens INTEGER NOT NULL CHECK(reasoning_tokens >= 0),
      cache_read_tokens INTEGER NOT NULL CHECK(cache_read_tokens >= 0),
      cache_write_tokens INTEGER NOT NULL CHECK(cache_write_tokens >= 0),
      cost_usd REAL CHECK(cost_usd >= 0),
      reported_cost INTEGER NOT NULL CHECK(reported_cost IN (0,1)),
      extra_json TEXT,
      CHECK(reported_cost = 0 OR cost_usd IS NOT NULL)
    );
    CREATE INDEX events_client_timestamp ON usage_events(client, timestamp);
    CREATE INDEX events_timestamp ON usage_events(timestamp);
    CREATE TABLE usage_sources (
      event_id INTEGER PRIMARY KEY REFERENCES usage_events(id) ON DELETE CASCADE,
      source_key TEXT, replay_key TEXT,
      local_state TEXT CHECK(local_state IN ('current', 'history')),
      import_kind TEXT CHECK(import_kind IN ('backup', 'xai')),
      price_id INTEGER REFERENCES import_prices(id),
      CHECK(local_state IS NOT NULL OR import_kind IS NOT NULL),
      CHECK(price_id IS NULL OR import_kind IS NOT NULL),
      CHECK(import_kind IS NOT 'xai' OR (local_state IS NULL AND source_key IS NULL AND replay_key IS NULL))
    );
    CREATE UNIQUE INDEX native_source ON usage_sources(source_key) WHERE source_key IS NOT NULL;
    CREATE INDEX saved_history ON usage_sources(event_id) WHERE local_state = 'history' AND import_kind IS NULL;
    CREATE TABLE collection_runs (
      client TEXT PRIMARY KEY, attempted_at TEXT NOT NULL, last_success_at TEXT,
      status TEXT NOT NULL CHECK(status IN ('ok','partial','failed')),
      entry_count INTEGER NOT NULL CHECK(entry_count >= 0), warnings_json TEXT NOT NULL
    );
  `);
}

// Bind all filters, including client IDs. Dates are already converted to
// inclusive local-day boundaries by dates.js.
export function eventScope({ clients, since, until } = {}) {
  const clauses = [], args = [];
  if (clients) {
    clauses.push(clients.length ? 'e.client IN (' + clients.map(() => '?').join(',') + ')' : '0');
    args.push(...clients);
  }
  if (since != null) { clauses.push('e.timestamp >= ?'); args.push(since); }
  if (until != null) { clauses.push('e.timestamp <= ?'); args.push(until); }
  return { where: clauses.join(' AND ') || '1', args };
}

function reportScope(filters) {
  const selection = eventScope(filters);
  if (filters.since == null && filters.until == null) return selection;
  // Include unknown timestamps for the existing CLI warning, and native
  // matches whose timestamp was corrected into the requested window.
  const byClient = eventScope({ clients: filters.clients });
  const parts = [
    'SELECT e.id FROM usage_events e WHERE ' + selection.where,
    'SELECT e.id FROM usage_events e WHERE e.timestamp IS NULL AND ' + byClient.where,
  ];
  const args = [...selection.args, ...byClient.args];
  if (filters.sourceKeys?.length) {
    parts.push('SELECT event_id FROM usage_sources WHERE source_key IN (SELECT value FROM json_each(?))');
    args.push(JSON.stringify(filters.sourceKeys));
  }
  // A cumulative delta can need earlier increments or a baseline saved
  // only in a later difference that crosses the end of the report.
  if (filters.codexSessions) {
    const outside = [];
    if (filters.since != null) {
      outside.push('e.timestamp < ?');
      args.push(filters.since);
    }
    if (filters.until != null) {
      outside.push(`(e.timestamp > ? AND (COALESCE(json_extract(e.extra_json, '$.codexCounters.anchor.time'),
        json_extract(e.extra_json, '$.codexCounters.from')) <= ? OR json_extract(e.extra_json, '$.codexCounters.backupStart.time') <= ?))`);
      args.push(filters.until, filters.until, filters.until);
    }
    parts.push(`SELECT e.id FROM usage_events e JOIN usage_sessions t ON t.id = e.session_ref
      WHERE e.client = 'codex' AND (${outside.join(' OR ')}) AND t.session_id IN (
        SELECT value FROM json_each(?)
        UNION ALL
        SELECT t.session_id FROM usage_events e JOIN usage_sessions t ON t.id = e.session_ref
        WHERE e.client = 'codex' AND ${selection.where} AND json_type(e.extra_json, '$.codexCounters.from') = 'integer'
      )`);
    args.push(JSON.stringify(filters.codexSessions), ...selection.args);
  }
  return { where: 'e.id IN (' + parts.join(' UNION ALL ') + ')', args };
}

export function readEventRows(db, filters = {}) {
  const { where, args } = reportScope(filters);
  const sessions = new Map(db.prepare('SELECT * FROM usage_sessions').all().map((s) => [s.id, s]));
  const prices = new Map(db.prepare('SELECT * FROM import_prices').all().map((p) =>
    [p.id, { price: JSON.parse(p.price_json), price_json: p.price_json }]));
  const rows = [];
  for (const r of sqliteRows(db, `SELECT e.*, s.source_key, s.replay_key, s.local_state, s.import_kind, s.price_id
    FROM usage_events e JOIN usage_sources s ON s.event_id = e.id WHERE ${where} ORDER BY e.id`, ...args)) {
    const session = sessions.get(r.session_ref);
    if (r.session_ref != null && session?.client !== r.client) throw new Error('invalid usage session reference');
    const price = prices.get(r.price_id);
    if (r.price_id != null && !price) throw new Error('invalid usage price reference');
    const entry = {
      client: r.client, sessionId: session?.session_id ?? null, directory: session?.directory ?? null,
      title: session?.title ?? null, timestamp: r.timestamp, model: r.model,
      inputTokens: r.input_tokens, outputTokens: r.output_tokens, reasoningTokens: r.reasoning_tokens,
      cacheReadTokens: r.cache_read_tokens, cacheWriteTokens: r.cache_write_tokens, costUsd: r.cost_usd,
    };
    let codex;
    if (r.extra_json != null) {
      const extra = JSON.parse(r.extra_json);
      if (!extra || typeof extra !== 'object' || Array.isArray(extra) ||
        Object.keys(extra).some((k) => k === '__proto__' || Object.hasOwn(entry, k))) throw new Error('invalid usage extension');
      if (Object.hasOwn(extra, 'codexCounters')) {
        codex = extra.codexCounters;
        if (!r.replay_key || !validCounters(entry, codex) || (codex.backupStart && r.import_kind !== 'backup')) {
          throw new Error('invalid Codex counters');
        }
        delete extra.codexCounters;
      }
      Object.assign(entry, extra);
    }
    rows.push({
      id: r.id, price_id: r.price_id, entry, codex, fingerprint: r.fingerprint, source_key: r.source_key,
      replay_key: r.replay_key, reported_cost: r.reported_cost,
      local_state: r.local_state, import_kind: r.import_kind, price: price?.price ?? null, price_json: price?.price_json ?? 'null',
    });
  }
  return rows;
}

const sessionKey = (client, id, directory, title) => JSON.stringify([client, id, directory, title]);

// Intern context and prices once per transaction. Never cache SQLite IDs
// across rollbacks, other processes' commits, or a price reset.
export function eventWriter(db) {
  const sessions = new Map(db.prepare('SELECT * FROM usage_sessions').all()
    .map((s) => [sessionKey(s.client, s.session_id, s.directory, s.title), s.id]));
  const prices = new Map(db.prepare('SELECT * FROM import_prices').all().map((r) => [r.price_json, r.id]));
  const putSession = db.prepare('INSERT INTO usage_sessions (client,session_id,directory,title) VALUES (?,?,?,?)');
  const putPrice = db.prepare('INSERT INTO import_prices (price_json) VALUES (?)');
  function sessionId(e) {
    if (e.sessionId == null && e.directory == null && e.title == null) return null;
    const key = sessionKey(e.client, e.sessionId, e.directory, e.title);
    if (!sessions.has(key)) sessions.set(key, putSession.run(e.client, e.sessionId, e.directory, e.title).lastInsertRowid);
    return sessions.get(key);
  }
  function priceId(json) {
    if (!json || json === 'null') return null;
    if (!prices.has(json)) prices.set(json, putPrice.run(json).lastInsertRowid);
    return prices.get(json);
  }
  const fields = ['fingerprint', 'client', 'session_ref', 'timestamp', 'model', 'input_tokens', 'output_tokens',
    'reasoning_tokens', 'cache_read_tokens', 'cache_write_tokens', 'cost_usd', 'reported_cost', 'extra_json'];
  const put = db.prepare(`INSERT INTO usage_events (id, ${fields.join(',')}) VALUES (?,${fields.map(() => '?').join(',')})
    ON CONFLICT(id) DO UPDATE SET ${fields.map((k) => k + '=excluded.' + k).join(',')}
    WHERE ${fields.map((k) => k + ' IS NOT excluded.' + k).join(' OR ')}`);
  const putSource = db.prepare(`INSERT INTO usage_sources(event_id, source_key, replay_key, local_state, import_kind, price_id) VALUES(?,?,?,?,?,?)
    ON CONFLICT(event_id) DO UPDATE SET source_key = excluded.source_key, replay_key = excluded.replay_key, local_state = excluded.local_state,
      import_kind = excluded.import_kind, price_id = excluded.price_id
    WHERE source_key IS NOT excluded.source_key OR replay_key IS NOT excluded.replay_key OR local_state IS NOT excluded.local_state
      OR import_kind IS NOT excluded.import_kind OR price_id IS NOT excluded.price_id`);
  const setCharge = db.prepare('UPDATE usage_events SET cost_usd=?, reported_cost=1 WHERE id=? AND reported_cost=0');
  function write(row, prior = null, keepExisting = false) {
    let id = prior?.id;
    if (keepExisting && prior) {
      // A stale backup may add a trusted charge, but must not replace the
      // tokens, model or session of an already corrected local observation.
      if (row.reported_cost && !prior.reported_cost) setCharge.run(row.entry.costUsd, id);
    } else {
      const { client, sessionId: sid, directory, title, timestamp, model, inputTokens, outputTokens, reasoningTokens,
        cacheReadTokens, cacheWriteTokens, costUsd, ...extra } = row.entry;
      const keepCharge = prior?.reported_cost && (row.import_kind || !row.reported_cost);
      if (row.codex) extra.codexCounters = row.codex;
      const result = put.run(id ?? null, row.fingerprint, client, sessionId(row.entry), timestamp, model,
        inputTokens, outputTokens, reasoningTokens, cacheReadTokens, cacheWriteTokens,
        keepCharge ? prior.entry.costUsd : costUsd, keepCharge ? 1 : row.reported_cost,
        Object.keys(extra).length ? JSON.stringify(extra) : null);
      id ??= result.lastInsertRowid;
    }
    const primary = keepExisting ? prior : row, secondary = keepExisting ? row : prior;
    // A corrected model must not inherit the old model's fallback rate.
    const sameModel = !prior || prior.entry.model === row.entry.model;
    const fallback = sameModel ? prior?.price_id ?? priceId(row.price_json) : keepExisting ? prior.price_id : priceId(row.price_json);
    putSource.run(id, primary?.source_key ?? secondary?.source_key ?? null,
      primary?.replay_key ?? secondary?.replay_key ?? null, row.local_state ?? prior?.local_state ?? null,
      prior?.import_kind ?? row.import_kind ?? null, fallback);
  }
  return write;
}

// A backfilled predecessor can also split a delta whose own file is gone.
// This is a correction, not evidence that the successor was scanned/imported.
export function reconcileEvents(db, write, clients, rows, options) {
  const stored = readEventRows(db, { clients });
  const result = reconcileUsage(stored, rows, options);
  if (result.aliases.length) {
    // Both callers hold the write transaction. The replacement carries
    // both sources, so failure to write it also rolls back this coalescing.
    const removeAlias = db.prepare('DELETE FROM usage_events WHERE id = ? AND fingerprint = ?');
    for (const { duplicate } of result.aliases) {
      if (removeAlias.run(duplicate.id, duplicate.fingerprint).changes !== 1) throw new Error('usage alias changed');
    }
  }
  for (const { row, prior, fingerprint } of result.corrections) write({ ...row, fingerprint }, prior);
  return result;
}

export function applyScan(db, rows, scans, at) {
  const write = eventWriter(db);
  const { matches, missing } = reconcileEvents(db, write, scans.map(s => s.id), rows);
  const archive = db.prepare("UPDATE usage_sources SET local_state='history' WHERE event_id=?");
  const complete = new Set(scans.filter((s) => s.status === 'ok').map((s) => s.id));
  for (const prior of missing) {
    if (prior.local_state === 'current' && complete.has(prior.entry.client)) archive.run(prior.id);
  }
  const observed = new Map();
  for (const { row, prior, origin, fingerprint, keepExisting } of matches) {
    write({ ...row, fingerprint, local_state: 'current' }, prior ?? origin, keepExisting);
    observed.set(row.entry.client, (observed.get(row.entry.client) ?? 0) + 1);
  }
  const putRun = db.prepare(`INSERT INTO collection_runs
    (client, attempted_at, last_success_at, status, entry_count, warnings_json) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(client) DO UPDATE SET attempted_at = excluded.attempted_at,
      last_success_at = COALESCE(excluded.last_success_at, last_success_at), status = excluded.status,
      entry_count = excluded.entry_count, warnings_json = excluded.warnings_json`);
  for (const scan of scans) {
    putRun.run(scan.id, at, scan.status === 'ok' ? at : null, scan.status, observed.get(scan.id) ?? 0, JSON.stringify(scan.warnings));
  }
  removeUnusedContext(db);
}

export function removeUnusedContext(db) {
  db.exec('DELETE FROM usage_sessions WHERE id NOT IN (SELECT session_ref FROM usage_events WHERE session_ref IS NOT NULL)');
  db.exec('DELETE FROM import_prices WHERE id NOT IN (SELECT price_id FROM usage_sources WHERE price_id IS NOT NULL)');
}
