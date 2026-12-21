-- Minimal on-disk layout used by the v1 reader. No v2 DDL should leak in.
CREATE TABLE snapshot_meta (
  id INTEGER PRIMARY KEY, schema_version INTEGER NOT NULL, refreshed_at TEXT NOT NULL,
  entry_count INTEGER NOT NULL, warnings_json TEXT NOT NULL, pricing_sources_json TEXT NOT NULL,
  pricing_config_dir TEXT NOT NULL, model_prices_json TEXT NOT NULL
);
INSERT INTO snapshot_meta VALUES(1,1,'2026-09-01T00:00:00.000Z',0,'[]','{}','/fixture','[]');
CREATE TABLE entries (
  seq INTEGER PRIMARY KEY, client TEXT NOT NULL, timestamp INTEGER, data_json TEXT NOT NULL, reported_cost INTEGER NOT NULL
);
CREATE INDEX entries_client_timestamp ON entries(client,timestamp);
CREATE TABLE usage_imports (
  fingerprint TEXT PRIMARY KEY, data_json TEXT NOT NULL, reported_cost INTEGER NOT NULL, price_json TEXT NOT NULL
);
CREATE TABLE model_prices (
  id INTEGER PRIMARY KEY, scope TEXT NOT NULL, source TEXT NOT NULL, model_id TEXT NOT NULL, name TEXT NOT NULL, provider TEXT, pool TEXT,
  input_usd_per_token REAL NOT NULL, cache_read_usd_per_token REAL NOT NULL, cache_write_usd_per_token REAL NOT NULL,
  output_usd_per_token REAL NOT NULL, cache_read_fallback INTEGER NOT NULL, cache_write_fallback INTEGER NOT NULL, metadata_json TEXT NOT NULL DEFAULT 'null'
);
CREATE TABLE price_updates(source TEXT PRIMARY KEY, fetched_at TEXT, checked_at TEXT NOT NULL, state TEXT NOT NULL, url TEXT);
CREATE TABLE price_history(price_key TEXT, observed_at TEXT, signature TEXT, record_json TEXT, PRIMARY KEY (price_key, observed_at));
