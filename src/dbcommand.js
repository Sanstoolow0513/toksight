import { readFile, writeFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { createUsageDatabase, databasePath } from './database.js';
import { eventScope, SCHEMA_VERSION } from './usageevents.js';
import { exportDatabaseBytes, MAX_DATABASE_BYTES, readDatabaseBackup } from './dbtransfer.js';

// Only historical local events not protected by an import are eligible.
// The preview is read-only even for an old installation: never migrate on a
// dry run. Re-evaluate the same predicate under the write lock at confirmation.
export function pruneHistory({ clients, since, until, confirm = false }, context = {}) {
  const file = context.file ?? databasePath(context);
  const result = { database: file, preview: !confirm, matched: 0, removed: 0, totalTokens: 0 };
  if (!existsSync(file)) return result;
  const db = new DatabaseSync(file, { readOnly: !confirm });
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON');
    db.exec(confirm ? 'BEGIN IMMEDIATE' : 'BEGIN');
    if (db.prepare('PRAGMA user_version').get().user_version !== SCHEMA_VERSION) {
      throw new Error('Run toksight refresh with the current version before pruning history');
    }
    const { where, args } = eventScope({ clients, since, until });
    const scope = `FROM usage_events e JOIN usage_sources s ON e.id=s.event_id
      JOIN collection_runs r ON e.client=r.client WHERE s.local_state='history'
      AND s.import_kind IS NULL AND r.status='ok' AND ${where}`;
    const meta = db.prepare('SELECT schema_version, entry_count FROM snapshot_meta WHERE id=1').get();
    const count = db.prepare('SELECT COUNT(*) AS n FROM usage_events').get().n;
    if (count !== (meta?.entry_count ?? 0) || (meta && meta.schema_version !== SCHEMA_VERSION) ||
        count !== db.prepare('SELECT COUNT(*) AS n FROM usage_sources').get().n ||
        db.prepare('PRAGMA foreign_key_check').get()) {
      throw new Error('incomplete usage snapshot; refusing cleanup');
    }
    const summary = db.prepare(`SELECT COUNT(*) AS matched, COALESCE(SUM(
      input_tokens + output_tokens + cache_read_tokens + cache_write_tokens),0) AS totalTokens ${scope}`).get(...args);
    Object.assign(result, summary);
    if (confirm && result.matched) {
      result.removed = db.prepare(`DELETE FROM usage_events WHERE id IN (SELECT e.id ${scope})`).run(...args).changes;
      if (result.removed !== result.matched) throw new Error('usage changed during cleanup');
      db.exec('DELETE FROM usage_sessions WHERE id NOT IN (SELECT session_ref FROM usage_events WHERE session_ref IS NOT NULL)');
      db.prepare('UPDATE snapshot_meta SET entry_count=?, refreshed_at=? WHERE id=1').run(count - result.removed, new Date().toISOString());
    }
    db.exec('COMMIT');
    return result;
  } finally { db.close(); } // An unfinished transaction rolls back on close.
}

export async function runDatabaseTransfer(opts, context = {}) {
  const file = path.resolve(opts.file);
  if (opts.command === 'export-db') {
    // Allow a pre-upgrade export without opening the source for writing.
    const source = context.file ?? databasePath(context);
    if (!existsSync(source)) throw new Error('No usage snapshot; run toksight refresh first');
    const db = new DatabaseSync(source, { readOnly: true });
    let bytes;
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000');
      bytes = exportDatabaseBytes(db);
    } finally { db.close(); }
    const entries = readDatabaseBackup(bytes).rows.length;
    // Existing files, including the live DB and its WAL, are never replaced.
    await writeFile(file, bytes, { flag: 'wx' });
    return { file, bytes: bytes.length, entries };
  }
  // Do not create or migrate a destination for an invalid input file.
  if ((await stat(file)).size > MAX_DATABASE_BYTES) throw new Error('Database is larger than 256 MB');
  const backup = readDatabaseBackup(await readFile(file));
  const database = createUsageDatabase(context);
  try { return { file, ...database.importValidatedBackup(backup) }; }
  finally { database.close(); }
}
