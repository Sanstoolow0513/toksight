import os from 'node:os';
import path from 'node:path';
import { walkFilesMany, readJsonl } from '../fsutils.js';
import { identifyUsage } from '../usageidentity.js';
import { usageObject, validTokenCounts } from './fields.js';

export const id = 'claude';
export const label = 'Claude Code';

export function sourceRoots({ env = process.env, home = os.homedir() } = {}) {
  const base = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  return [path.join(base, 'projects')];
}

// Claude Code writes one JSONL transcript per session under
// ~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl. Assistant lines carry a
// `message.usage` object with Anthropic-style token fields. Assistant lines can
// repeat per message id (one line per content block, or a streaming partial
// followed by the final snapshot) — dedupe by message id, keeping the snapshot
// with the largest usage so partials never undercount.
export async function collect({ env, home, roots, onInvalid } = {}) {
  const scanRoots = roots ?? sourceRoots({ env, home });
  const entries = [];
  const seen = new Map(); // dedupe key -> index of the kept entry

  const { files, warnings } = await walkFilesMany(scanRoots, {
    filter: (name) => name.endsWith('.jsonl'),
  });

  for (const file of files) {
    await readJsonl(file, (o) => {
      if (!o || o.type !== 'assistant') return;
      const msg = o.message;
      const usage = msg?.usage;
      if (!usageObject(usage, onInvalid)) return;
      const input = usage.input_tokens ?? 0;
      const cacheRead = usage.cache_read_input_tokens ?? 0;
      const cacheWrite = usage.cache_creation_input_tokens ?? 0;
      const output = usage.output_tokens ?? 0;
      if (!validTokenCounts(input, cacheRead, cacheWrite, output) ||
          (msg.model != null && typeof msg.model !== 'string') ||
          (o.sessionId != null && typeof o.sessionId !== 'string')) {
        onInvalid?.();
        return;
      }
      if (!input && !cacheRead && !cacheWrite && !output) return;

      // Contract: ms epoch or null. Date.parse yields NaN on a malformed
      // timestamp string — normalize to null so date filters (and JSON
      // output) treat it as "no timestamp" instead of a valid value.
      const ts = o.timestamp ? Date.parse(o.timestamp) : null;

      const entry = {
        client: id,
        sessionId: o.sessionId || path.basename(file, '.jsonl'),
        model: msg.model || 'unknown',
        timestamp: Number.isFinite(ts) ? ts : null,
        inputTokens: input,
        outputTokens: output,
        reasoningTokens: 0,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        ...(Number.isSafeInteger(usage.cache_creation?.ephemeral_1h_input_tokens) && usage.cache_creation.ephemeral_1h_input_tokens >= 0 && usage.cache_creation.ephemeral_1h_input_tokens <= cacheWrite
          ? { cacheWrite1hTokens: usage.cache_creation.ephemeral_1h_input_tokens } : {}),
        costUsd: null,
        directory: path.basename(path.dirname(file)),
        title: null,
      };

      const messageId = msg.id || '';
      identifyUsage(entry, messageId);
      const key = `${o.sessionId || file}/${messageId}`;
      if (messageId) {
        const idx = seen.get(key);
        if (idx !== undefined) {
          const kept = entries[idx];
          const keptTotal =
            kept.inputTokens + kept.cacheReadTokens + kept.cacheWriteTokens + kept.outputTokens;
          const total = input + cacheRead + cacheWrite + output;
          if (total > keptTotal) entries[idx] = entry;
          return;
        }
        seen.set(key, entries.length);
      }
      entries.push(entry);
    }, onInvalid).catch(err => warnings.push(`claude: cannot read ${file} (${err.code || err.message})`));
  }

  return { entries, warnings };
}
