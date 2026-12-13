import { createHash } from 'node:crypto';
import { dayKeyToTs } from '../dates.js';

export const id = 'xai';
export const label = 'xAI products';
export const MAX_XAI_BYTES = 32 * 1024 * 1024;
export const products = ['cursor', 'grok-chat', 'grok-bot', 'grok-build'];

// Import only. collectAll merges the durable imports; never scan for CSVs.
export function sourceRoots() { return []; }
export async function collect() { return { entries: [], warnings: [] }; }

const columns = ['billing item id', 'event time', 'product', 'charge category', 'usage', 'model'];
const tokenFields = new Map([
  ['prompt-text-tokens', 'inputTokens'],
  ['cached-prompt-text-tokens', 'cacheReadTokens'],
  ['cache-write-text-tokens', 'cacheWriteTokens'],
  ['completion-text-tokens', 'outputTokens'],
]);

function invalid(message) {
  return Object.assign(new Error(message), { status: 400, code: 'BAD_XAI_CSV' });
}

// Unified usage embeds JSON inside double-quoted CSV cells. Walk one logical
// record at a time, including escaped quotes, commas and embedded newlines.
function* csvRows(text) {
  let row = [], i = 0;
  while (i < text.length) {
    let value;
    if (text[i] === '"') {
      const start = ++i;
      for (;;) {
        i = text.indexOf('"', i);
        if (i < 0) throw invalid('Unclosed quoted CSV field');
        if (text[i + 1] !== '"') break;
        i += 2;
      }
      value = text.slice(start, i++).replaceAll('""', '"');
      if (i < text.length && !',\r\n'.includes(text[i])) throw invalid('Invalid quoted CSV field');
    } else {
      const start = i;
      while (i < text.length && !',\r\n'.includes(text[i])) {
        if (text[i] === '"') throw invalid('Unexpected quote in CSV field');
        i++;
      }
      value = text.slice(start, i);
    }
    row.push(value.trim());
    if (row.length > 128) throw invalid('Too many CSV columns');
    if (text[i] === ',') {
      i++;
      if (i < text.length) continue;
      row.push('');
    }
    if (row.length > 1 || row[0]) yield row;
    row = [];
    if (text[i] === '\r') i++;
    if (text[i] === '\n') i++;
  }
}

function tokensFromUsage(raw) {
  let usage;
  try { usage = JSON.parse(raw); } catch { return null; }
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const tokens = {};
  for (const [key, value] of Object.entries(usage)) {
    const field = tokenFields.get(key.trim().toLowerCase().replace(/\s+/g, '-'));
    if (!field) continue;
    const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
    if (Object.hasOwn(tokens, field) || !Number.isSafeInteger(n) || n < 0) return null;
    tokens[field] = n;
  }
  return { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, ...tokens };
}

function eventTime(value) {
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  // Date.parse alone normalizes impossible dates such as February 30.
  if (!match || dayKeyToTs(match[1], 'UTC') == null) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

export function parseXaiCsv(bytes) {
  if (bytes.length > MAX_XAI_BYTES) {
    throw Object.assign(new Error('xAI CSV is larger than 32 MB'), { status: 413, code: 'XAI_TOO_LARGE' });
  }
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw invalid('Expected a UTF-8 xAI CSV'); }
  const records = csvRows(text);
  const header = records.next().value?.map((key) => key.toLowerCase()) ?? [];
  const indexes = columns.map((key) => header.indexOf(key));
  if (indexes.some((index, i) => index < 0 || header.lastIndexOf(columns[i]) !== index)) {
    throw invalid('Expected an xAI unified usage CSV header');
  }
  const rows = [];
  const skipped = { empty: 0, invalid: 0, unsupported: 0 };
  for (const row of records) {
    if (row.length !== header.length) { skipped.invalid++; continue; }
    const [billingId, time, product, category, usage, model] = indexes.map((i) => row[i]);
    if (category !== 'usage' || !products.includes(product)) { skipped.unsupported++; continue; }
    const timestamp = eventTime(time);
    const tokens = tokensFromUsage(usage);
    if (!billingId || timestamp == null || !tokens || model.length > 256 || /[\x00-\x1f\x7f]/.test(model)) {
      skipped.invalid++; continue;
    }
    const total = tokens.inputTokens + tokens.outputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens;
    if (!Number.isSafeInteger(total)) { skipped.invalid++; continue; }
    if (!total) { skipped.empty++; continue; }
    // Only the hash crosses the import boundary. Account fields, email and
    // contracted charges are not part of the normalized usage or its cost.
    rows.push({ product, entry: {
      client: id, billingItemHash: createHash('sha256').update(billingId).digest('hex'),
      sessionId: null, directory: null, title: null, timestamp,
      model: model || (product === 'grok-build' ? 'grok-build-latest' : 'unknown'),
      ...tokens, reasoningTokens: 0, costUsd: null,
    } });
  }
  return { rows, skipped };
}
