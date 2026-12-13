import { summarize } from './aggregate.js';
import { products } from './clients/xai.js';
import { computeCost } from './pricing.js';
import { xaiFingerprint } from './usageidentity.js';

export function xaiImportOptions(params) {
  const selected = params.has('products') ? params.get('products').split(',') : products;
  if ([...params.keys()].some((key) => !['preview', 'products'].includes(key) || params.getAll(key).length !== 1) ||
    (params.has('preview') && params.get('preview') !== '1') ||
    selected.some((product) => !products.includes(product)) || new Set(selected).size !== selected.length) {
    throw Object.assign(new Error('Invalid xAI import options'), { status: 400, code: 'BAD_QUERY' });
  }
  return { preview: params.has('preview'), selected };
}

// Compute the preview and the actual insert set the same way. A confirmation
// repeats this check under the write lock; the browser never supplies entries.
export function prepareXaiImport({ rows, skipped }, { selected = products, hasImport, priceFor }) {
  const groups = new Map();
  const pending = new Map();
  let duplicates = 0, excluded = 0, firstAt = null, latestAt = null;
  for (const { product, entry } of rows) {
    if (!selected.includes(product)) { excluded++; continue; }
    if (!groups.has(product)) groups.set(product, { entries: [], duplicates: 0, firstAt: null, latestAt: null });
    const group = groups.get(product);
    const key = xaiFingerprint(entry);
    if (pending.has(key) || hasImport(key)) {
      group.duplicates++;
      duplicates++;
      continue;
    }
    pending.set(key, entry);
    const costUsd = computeCost(entry, priceFor?.(entry.model, entry.client, entry));
    group.entries.push({ ...entry, costUsd });
    group.firstAt = Math.min(group.firstAt ?? entry.timestamp, entry.timestamp);
    group.latestAt = Math.max(group.latestAt ?? entry.timestamp, entry.timestamp);
    firstAt = Math.min(firstAt ?? entry.timestamp, entry.timestamp);
    latestAt = Math.max(latestAt ?? entry.timestamp, entry.timestamp);
  }
  const summary = {
    skipped, duplicates, excluded, firstAt, latestAt, newEntries: pending.size,
    products: [...groups].map(([id, { entries, ...stats }]) => ({
      id, ...stats, ...summarize(entries),
      unpricedModels: [...new Set(entries.filter((e) => e.costUsd == null).map((e) => e.model))],
    })),
  };
  return { pending, summary };
}
