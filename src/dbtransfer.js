// Backups are standalone SQLite files. Import reads only known tables from an
// isolated, read-only copy; no SQL from the uploaded schema runs in the live DB.
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { clients } from './clients/index.js';
import { mergeLegacyRows, usageIdentity, usageRows, xaiFingerprint, zcodeReplayKey } from './usageidentity.js';
import { EVENT_TABLES, readEventRows, SCHEMA_VERSION } from './usageevents.js';
import { decodePriceRecord } from './pricecatalog.js';
import { validContextTiers } from './contextpricing.js';
import { historyPriceKey, priceSignature, validOfficialPrice } from './pricehistory.js';
import { PRICE_SOURCES, priceEnabled } from './priceselection.js';
import { sqliteRows } from './sqliterows.js';

export const MAX_DATABASE_BYTES = 256 * 1024 * 1024;
const HEADER = Buffer.from('SQLite format 3\0');
const tokenFields = ['inputTokens', 'outputTokens', 'reasoningTokens', 'cacheReadTokens', 'cacheWriteTokens'];
const rateFields = ['input', 'output', 'cacheRead', 'cacheWrite'];
const fields = ['client', 'sessionId', 'model', 'timestamp', ...tokenFields, 'costUsd', 'directory', 'title'];
const object = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const nullableText = (v) => v === null || typeof v === 'string';
const nonnegative = (v) => Number.isFinite(v) && v >= 0;
const bit = (v) => v === 0 || v === 1;
function check(ok, message) { if (!ok) throw new Error(message); }
function price(value) {
  check(value === null || (object(value) && rateFields.every((key) => nonnegative(value[key]))), 'invalid model price');
  if (value) check(validContextTiers(value.contextTiers), 'invalid context price metadata');
  if (value) check(validOfficialPrice(value.official), 'invalid official price metadata');
  return value;
}
export function validateUsage(entry, reported) {
  check(object(entry), 'invalid usage record');
  const allowedFields = [...fields, 'providerId', 'pricingProvider', 'providerEndpoint', 'cacheWrite1hTokens'];
  if (entry?.client === 'xai') {
    allowedFields.push('billingItemHash');
    check(typeof entry.billingItemHash === 'string' && /^[a-f0-9]{64}$/.test(entry.billingItemHash), 'invalid xAI billing identity');
    check(reported === 0, 'xAI usage must use catalog pricing');
  }
  for (const key of ['providerId', 'pricingProvider', 'providerEndpoint']) if (Object.hasOwn(entry, key)) check(nullableText(entry[key]), 'invalid provider');
  if (Object.hasOwn(entry, 'cacheWrite1hTokens')) check(Number.isSafeInteger(entry.cacheWrite1hTokens) && entry.cacheWrite1hTokens >= 0 && entry.cacheWrite1hTokens <= entry.cacheWriteTokens, 'invalid cache duration token count');
  check(object(entry) && fields.every((field) => Object.hasOwn(entry, field)) &&
    Object.keys(entry).every((field) => allowedFields.includes(field)), 'invalid usage record');
  check(typeof entry.client === 'string' && Object.hasOwn(clients, entry.client), 'invalid agent');
  check(typeof entry.model === 'string' && nullableText(entry.sessionId) && nullableText(entry.title) && nullableText(entry.directory), 'invalid usage text');
  check(entry.timestamp === null || (Number.isSafeInteger(entry.timestamp) && Math.abs(entry.timestamp) <= 8640000000000000), 'invalid timestamp');
  check(tokenFields.every((key) => Number.isSafeInteger(entry[key]) && entry[key] >= 0), 'invalid token count');
  check(entry.costUsd === null || nonnegative(entry.costUsd), 'invalid cost');
  check(bit(reported) && (!reported || entry.costUsd !== null), 'invalid cost provenance');
}

export function snapshotPrices(meta) {
  check(Number.isFinite(Date.parse(meta.refreshed_at)), 'invalid snapshot date');
  const warnings = JSON.parse(meta.warnings_json), sources = JSON.parse(meta.pricing_sources_json);
  check(Array.isArray(warnings) && warnings.every((s) => typeof s === 'string') && object(sources) &&
    typeof meta.pricing_config_dir === 'string', 'invalid snapshot metadata');
  const stored = JSON.parse(meta.model_prices_json);
  check(Array.isArray(stored) && stored.every((p) => Array.isArray(p) && p.length === 2 && typeof p[0] === 'string'), 'invalid prices');
  const prices = stored.filter(([key, rate]) => !key.startsWith('cursor\u0000') && priceEnabled(rate, PRICE_SOURCES));
  for (const [, rate] of prices) price(rate);
  return prices;
}

// Shared by v1 backup import, in-place migration, and read-only CLI reports.
export function readLegacyUsage(db, meta, tables) {
  const rows = [], imports = [];
  let count = 0;
  for (const row of sqliteRows(db, 'SELECT client,timestamp,data_json,reported_cost FROM entries ORDER BY seq')) {
    count++;
    const entry = JSON.parse(row.data_json);
    if (entry?.client === 'cursor') continue;
    validateUsage(entry, row.reported_cost);
    check(entry.client === row.client && entry.timestamp === row.timestamp, 'inconsistent usage index');
    rows.push({ entry, reported_cost: row.reported_cost });
  }
  check(count === meta.entry_count, 'incomplete snapshot');
  if (tables.has('usage_imports')) {
    const rates = new Map();
    for (const row of sqliteRows(db, 'SELECT fingerprint,data_json,reported_cost,price_json FROM usage_imports ORDER BY rowid')) {
      const entry = JSON.parse(row.data_json);
      if (entry?.client === 'cursor') continue;
      validateUsage(entry, row.reported_cost);
      if (!rates.has(row.price_json)) {
        const rate = JSON.parse(row.price_json);
        const valid = priceEnabled(rate, PRICE_SOURCES) ? price(rate) : null;
        rates.set(row.price_json, { price: valid, price_json: JSON.stringify(valid) });
      }
      imports.push({ entry, fingerprint: row.fingerprint, reported_cost: row.reported_cost, ...rates.get(row.price_json) });
    }
  }
  const canonical = usageRows(imports);
  canonical.forEach((row, i) => check(row.fingerprint === imports[i].fingerprint, 'invalid imported usage identity'));
  return mergeLegacyRows(rows, canonical);
}

function readV2Usage(db, meta, tables) {
  check(EVENT_TABLES.every((name) => tables.has(name)), 'missing v2 usage table');
  check(db.prepare('PRAGMA user_version').get().user_version === SCHEMA_VERSION, 'inconsistent database version');
  check(!db.prepare('PRAGMA foreign_key_check').get(), 'invalid database references');
  const rows = readEventRows(db);
  check(rows.length === meta.entry_count && ['usage_sources', 'usage_events'].every((name) =>
    db.prepare('SELECT count(*) AS n FROM ' + name).get().n === rows.length), 'incomplete snapshot');
  const ids = new Set(), sources = new Set(), rates = new Map();
  for (const row of rows) {
    const { entry, fingerprint, source_key, replay_key, local_state, import_kind } = row;
    validateUsage(entry, row.reported_cost);
    check(!ids.has(fingerprint) && typeof fingerprint === 'string', 'invalid usage identity');
    ids.add(fingerprint);
    if (entry.client === 'xai') {
      check(fingerprint === xaiFingerprint(entry) && source_key === null && local_state === null && import_kind === 'xai',
        'invalid xAI billing identity');
    } else {
      const occurrence = fingerprint.slice(65);
      check(fingerprint.startsWith(usageIdentity(entry) + ':') && /^(?:0|[1-9]\d*)$/.test(occurrence) &&
        Number.isSafeInteger(Number(occurrence)),
        'invalid usage identity');
      check([null, 'current', 'history'].includes(local_state) && [null, 'backup'].includes(import_kind)
        && (local_state || import_kind), 'invalid usage origin');
    }
    if (source_key != null) {
      check(typeof source_key === 'string' && source_key.startsWith(entry.client + ':') &&
        /^[a-f0-9]{64}$/.test(source_key.slice(entry.client.length + 1)) && !sources.has(source_key), 'invalid native identity');
      sources.add(source_key);
    }
    if (replay_key != null) {
      check(typeof replay_key === 'string' && (
        (entry.client === 'gemini' && source_key && /^gemini(?:-copy)?:[a-f0-9]{64}$/.test(replay_key)) ||
        (entry.client === 'codex' && /^codex:[a-f0-9]{64}$/.test(replay_key)) ||
        (entry.client === 'zcode' && (replay_key === zcodeReplayKey(entry, false) ||
          (entry.reasoningTokens === 0 && replay_key === zcodeReplayKey(entry, true))))), 'invalid usage replay identity');
    }
    if (!rates.has(row.price)) {
      const valid = priceEnabled(row.price, PRICE_SOURCES) ? price(row.price) : null;
      rates.set(row.price, { price: valid, price_json: JSON.stringify(valid) });
    }
    Object.assign(row, rates.get(row.price));
  }
  return rows;
}

export function withTemporaryDatabase(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'toksight-backup-'));
  try { return fn(path.join(dir, 'usage.sqlite')); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

export function exportDatabaseBytes(db) {
  return withTemporaryDatabase((file) => {
    // VACUUM INTO includes committed WAL data and produces a single file.
    db.prepare('VACUUM INTO ?').run(file);
    const bytes = readFileSync(file);
    check(bytes.length <= MAX_DATABASE_BYTES, 'database exceeds the 256 MB transfer limit');
    return bytes;
  });
}

// Use the same price checks for a writable v1 upgrade and for portable files.
export function readBackupPricing(db, tables) {
  const hasMetadata = db.prepare('PRAGMA table_info(model_prices)').all().some((c) => c.name === 'metadata_json');
  const catalog = db.prepare(`SELECT scope, source, model_id AS modelId, name, provider, pool,
    input_usd_per_token AS input, cache_read_usd_per_token AS cacheRead,
    cache_write_usd_per_token AS cacheWrite, output_usd_per_token AS output,
    cache_read_fallback AS cacheReadFallback, cache_write_fallback AS cacheWriteFallback,
    ${hasMetadata ? 'metadata_json' : "'null'"} AS metadataJson FROM model_prices ORDER BY id`).all().filter((row) => row.scope === 'default' && priceEnabled(row, PRICE_SOURCES)).map(decodePriceRecord);
  for (const row of catalog) {
    price(row);
    check(row.scope === 'default' && priceEnabled(row, PRICE_SOURCES) &&
      typeof row.modelId === 'string' && typeof row.name === 'string' && nullableText(row.provider) && nullableText(row.pool) &&
      bit(row.cacheReadFallback) && bit(row.cacheWriteFallback), 'invalid price catalog');
  }
  const updates = db.prepare('SELECT * FROM price_updates').all().filter((row) => PRICE_SOURCES.includes(row.source));
  for (const row of updates) check(typeof row.source === 'string' && typeof row.state === 'string' &&
    nullableText(row.url) && (row.fetched_at === null || Number.isFinite(Date.parse(row.fetched_at))) &&
    Number.isFinite(Date.parse(row.checked_at)), 'invalid price update');
  const history = tables.has('price_history') ? db.prepare('SELECT * FROM price_history').all().filter((row) => priceEnabled(JSON.parse(row.record_json), PRICE_SOURCES)) : [];
  for (const row of history) {
    const record = JSON.parse(row.record_json);
    price(record);
    check(record.scope === 'default' && priceEnabled(record, PRICE_SOURCES) &&
      typeof record.name === 'string' && typeof record.modelId === 'string' && nullableText(record.provider) && nullableText(record.pool) &&
      typeof record.cacheReadFallback === 'boolean' && typeof record.cacheWriteFallback === 'boolean' &&
      Number.isFinite(Date.parse(row.observed_at)) && row.observed_at === new Date(row.observed_at).toISOString() &&
      row.price_key === historyPriceKey(record) && row.signature === priceSignature(record), 'invalid price history');
  }
  return { catalog, updates, history };
}

export function readDatabaseBackup(bytes) {
  try {
    check(Buffer.isBuffer(bytes) && bytes.length <= MAX_DATABASE_BYTES, 'database exceeds the 256 MB transfer limit');
    check(bytes.subarray(0, HEADER.length).equals(HEADER), 'expected a toksight SQLite database');
    return withTemporaryDatabase((file) => {
      writeFileSync(file, bytes);
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON');
        const schema = db.prepare('SELECT name, type FROM sqlite_master').all();
        check(!schema.some((s) => s.type === 'view' || s.type === 'trigger'), 'views and triggers are not supported');
        const tables = new Set(schema.filter((s) => s.type === 'table').map((s) => s.name));
        for (const name of ['snapshot_meta', 'model_prices', 'price_updates']) {
          check(tables.has(name), `missing toksight table ${name}`);
        }
        check(db.prepare('PRAGMA quick_check').get().quick_check === 'ok', 'database integrity check failed');
        const metas = db.prepare('SELECT * FROM snapshot_meta').all();
        check(metas.length === 1 && [1, SCHEMA_VERSION].includes(metas[0].schema_version) && metas[0].id === 1, 'unsupported toksight database version or missing snapshot');
        const meta = metas[0];
        const prices = snapshotPrices(meta);
        if (meta.schema_version === 1) {
          check([0, 1].includes(db.prepare('PRAGMA user_version').get().user_version) &&
            !EVENT_TABLES.some((name) => tables.has(name)), 'inconsistent database version');
        }
        const rows = meta.schema_version === 1 ? readLegacyUsage(db, meta, tables) : readV2Usage(db, meta, tables);
        return { meta, prices, rows, ...readBackupPricing(db, tables) };
      } finally { db.close(); }
    });
  } catch (err) {
    const error = new Error(`Invalid toksight database: ${err.message}`);
    error.status = 400; error.code = 'BAD_DATABASE';
    throw error;
  }
}
