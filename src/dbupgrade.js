// Migrate the local database only on a writable open. CLI reports and
// uploaded databases use the read-only adapters, never this path.
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { readBackupPricing, readLegacyUsage, snapshotPrices } from './dbtransfer.js';
import { readPriceSources } from './priceselection.js';
import { createEventTables, EVENT_TABLES, eventWriter, readEventRows, SCHEMA_VERSION } from './usageevents.js';

function inspect(db) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
  const version = db.prepare('PRAGMA user_version').get().user_version;
  const metadata = tables.has('snapshot_meta') ? db.prepare('SELECT * FROM snapshot_meta LIMIT 2').all() : [];
  const [meta] = metadata;
  if (metadata.length > 1 || (meta && meta.id !== 1)) throw new Error('invalid snapshot metadata');
  if (![0, 1, SCHEMA_VERSION].includes(version) || (meta && ![1, SCHEMA_VERSION].includes(meta.schema_version))) {
    throw new Error('unsupported toksight database schema; upgrade toksight before opening this file');
  }
  if (version === SCHEMA_VERSION) {
    if (!tables.has('snapshot_meta') || (meta && meta.schema_version !== version) ||
      !EVENT_TABLES.every((name) => tables.has(name))) {
      throw new Error('incomplete v2 database');
    }
    return { version, tables, meta };
  }
  if (meta?.schema_version === SCHEMA_VERSION || EVENT_TABLES.some((name) => tables.has(name))) {
    throw new Error('inconsistent toksight database version');
  }
  const legacy = tables.has('entries') || tables.has('usage_imports') || tables.has('snapshot_meta');
  if (!legacy && tables.size && !['cursor_imports', 'model_prices', 'price_updates'].some(name => tables.has(name))) {
    throw new Error('not a toksight database');
  }
  if (legacy && (!tables.has('snapshot_meta') || !tables.has('entries'))) throw new Error('incomplete v1 database');
  if (legacy && !meta && ['entries', 'usage_imports'].some((name) =>
    tables.has(name) && db.prepare('SELECT 1 FROM ' + name + ' LIMIT 1').get())) {
    throw new Error('v1 usage exists without snapshot metadata');
  }
  return { version: legacy ? 1 : 0, tables, meta };
}

function saveOriginal(db, filename) {
  const directory = path.join(path.dirname(filename), 'backups');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, 'before-v2-' + randomUUID() + '.sqlite');
  // Includes WAL commits; do not copy the main file in isolation.
  db.prepare('VACUUM INTO ?').run(file);
  if (process.platform !== 'win32') chmodSync(file, 0o600);
  const copy = new DatabaseSync(file, { readOnly: true });
  try {
    if (copy.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('invalid pre-migration backup');
  } finally { copy.close(); }
  return file;
}

function migrate(db, { meta, tables }) {
  const legacy = meta ? readLegacyUsage(db, meta, tables) : [];
  const write = eventWriter(db);
  for (const row of legacy) write(row);
  const copied = readEventRows(db);
  if (copied.length !== legacy.length || copied.some((r, i) => {
    const old = legacy[i];
    return r.fingerprint !== old.fingerprint || r.reported_cost !== old.reported_cost ||
      r.local_state !== old.local_state || r.import_kind !== (old.import_kind ?? null) ||
      !isDeepStrictEqual(r.entry, old.entry) || r.price_json !== (old.price_json ?? 'null');
  })) throw new Error('v2 migration verification failed');
  // Retired Cursor rows may lack the modern usage contract. Keep them out
  // of reports without throwing away the original records.
  for (const name of ['entries', 'usage_imports']) {
    if (!tables.has(name)) continue;
    const retired = "json_extract(data_json, '$.client') = 'cursor'";
    if (db.prepare('SELECT 1 FROM ' + name + ' WHERE ' + retired + ' LIMIT 1').get()) {
      db.exec('CREATE TABLE retired_' + name + ' AS SELECT * FROM ' + name + ' WHERE ' + retired);
    }
    db.exec('DROP TABLE ' + name);
  }
  if (meta) db.prepare('INSERT INTO snapshot_meta VALUES(1,?,?,?,?,?,?,?)').run(
    SCHEMA_VERSION, meta.refreshed_at, copied.length, meta.warnings_json,
    meta.pricing_sources_json, meta.pricing_config_dir, meta.model_prices_json);
}

export function installSchema(db, filename, installCatalog) {
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF');
  const dataVersion = () => db.prepare('PRAGMA data_version').get().data_version;
  const initial = dataVersion();
  const before = inspect(db);
  const backup = before.version === 1 && filename !== ':memory:' ? saveOriginal(db, filename) : null;
  db.exec('BEGIN IMMEDIATE');
  let upgraded = false;
  try {
    const current = inspect(db);
    if (current.version === 1 && (before.version !== 1 || dataVersion() !== initial)) {
      throw new Error('usage changed during migration; retry with the latest snapshot');
    }
    if (current.version === SCHEMA_VERSION) {
      const expected = current.meta?.entry_count ?? 0;
      if (['usage_events', 'usage_sources'].some(name => db.prepare('SELECT count(*) AS n FROM ' + name).get().n !== expected)) {
        throw new Error('incomplete v2 snapshot');
      }
    } else {
      if (current.meta) snapshotPrices(current.meta);
      // A v1 refresh must fail its metadata write, not silently downgrade a
      // live v2 database opened by two different versions of the CLI.
      if (current.version === 1) db.exec('DROP TABLE snapshot_meta');
      db.exec(`CREATE TABLE snapshot_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        schema_version INTEGER NOT NULL CHECK (schema_version >= 2),
        refreshed_at TEXT NOT NULL,
        entry_count INTEGER NOT NULL CHECK (entry_count >= 0),
        warnings_json TEXT NOT NULL,
        pricing_sources_json TEXT NOT NULL,
        pricing_config_dir TEXT NOT NULL,
        model_prices_json TEXT NOT NULL
      )`);
      createEventTables(db);
      if (current.version === 1) { migrate(db, current); upgraded = true; }
      db.exec('PRAGMA user_version=' + SCHEMA_VERSION);
      if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('invalid migrated references');
    }
    installCatalog();
    if (upgraded) {
      readBackupPricing(db, current.tables);
      readPriceSources(db);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  db.exec('PRAGMA journal_mode=WAL');
  // The transaction above is authoritative. Compaction is optional: another
  // process holding a read lock must not turn a successful upgrade into failure.
  if (upgraded) { try { db.exec('VACUUM'); } catch { /* free pages remain reusable */ } }
  return upgraded ? backup : null;
}
