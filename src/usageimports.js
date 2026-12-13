// Read-only CLI adapters. A query never creates or upgrades a database.
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { decodePriceRecord, storedPriceFor } from './pricecatalog.js';
import { readPriceSources, priceEnabled } from './priceselection.js';
import { createHistoricalPriceLookup } from './pricehistory.js';
import { readEventRows, SCHEMA_VERSION } from './usageevents.js';
import { readLegacyUsage } from './dbtransfer.js';

export function readStoredUsage(file, warnings = [], filters = {}) {
  if (!existsSync(file)) return [];
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
    const meta = tables.has('snapshot_meta') && db.prepare('SELECT * FROM snapshot_meta WHERE id=1').get();
    if (!meta) return [];
    if (meta.schema_version === 1) return readLegacyUsage(db, meta, tables);
    if (meta.schema_version !== SCHEMA_VERSION) throw new Error('unsupported database version');
    if (db.prepare('PRAGMA user_version').get().user_version !== SCHEMA_VERSION) throw new Error('inconsistent database version');
    const rows = readEventRows(db, filters);
    const filtered = filters.clients || filters.since != null || filters.until != null;
    const count = filtered ? db.prepare('SELECT count(*) AS n FROM usage_events').get().n : rows.length;
    if (count !== meta.entry_count) throw new Error('incomplete snapshot');
    return rows;
  } catch (err) {
    warnings.push(`toksight: cannot read saved usage (${err.message})`);
    return [];
  } finally { db?.close(); }
}

export function readStoredPriceFor(file, warnings = []) {
  if (!existsSync(file)) return () => null;
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN');
    const selectedSources = readPriceSources(db);
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    const meta = tables.has('snapshot_meta') ? db.prepare('SELECT model_prices_json FROM snapshot_meta WHERE id = 1').get() : null;
    const prices = new Map(meta ? JSON.parse(meta.model_prices_json) : []);
    const hasMetadata = tables.has('model_prices') && db.prepare('PRAGMA table_info(model_prices)').all().some((c) => c.name === 'metadata_json');
    const catalog = tables.has('model_prices') ? db.prepare(`SELECT scope, source, model_id AS modelId, name, provider, pool,
      input_usd_per_token AS input, cache_read_usd_per_token AS cacheRead,
      cache_write_usd_per_token AS cacheWrite, output_usd_per_token AS output,
      cache_read_fallback AS cacheReadFallback, cache_write_fallback AS cacheWriteFallback,
      ${hasMetadata ? 'metadata_json' : "'null'"} AS metadataJson FROM model_prices ORDER BY id`).all()
      .filter((row) => row.scope === 'default' && priceEnabled(row, selectedSources)).map(decodePriceRecord) : [];
    const history = tables.has('price_history') ? db.prepare('SELECT * FROM price_history').all().filter((row) => priceEnabled(JSON.parse(row.record_json), selectedSources)) : [];
    const lookup = createHistoricalPriceLookup(history, catalog);
    const priceFor = (model, client, entry = null, eventPrice = null) => {
      const fallback = eventPrice ?? prices.get(model);
      return lookup(model, client, entry) ?? (priceEnabled(fallback, selectedSources) ? storedPriceFor(model, fallback, entry, client) : null);
    };
    priceFor.selectedSources = selectedSources;
    priceFor.hasLocalPrices = history.length > 0;
    priceFor.sourceDetails = tables.has('price_updates') ? Object.fromEntries(db.prepare('SELECT * FROM price_updates').all()
      .filter((r) => selectedSources.includes(r.source)).map((r)=>[r.source,{fetchedAt:r.fetched_at,checkedAt:r.checked_at,state:r.state,url:r.url}])) : {};
    return priceFor;
  } catch (err) {
    warnings.push(`toksight: cannot read saved prices (${err.message})`);
    return () => null;
  } finally { db?.close(); }
}
