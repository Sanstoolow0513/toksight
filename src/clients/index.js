import * as claude from './claude.js';
import * as antigravity from './antigravity.js';
import * as gemini from './gemini.js';
import * as codex from './codex.js';
import * as kimi from './kimi.js';
import * as opencode from './opencode.js';
import * as xai from './xai.js';
import * as zcode from './zcode.js';

export const clients = { zcode, claude, codex, opencode, kimi, gemini, antigravity, xai };

export const clientAliases = {
  gemini: 'gemini',
  geminicli: 'gemini',
  'gemini-cli': 'gemini',
  antigravity: 'antigravity',
  antigravitycli: 'antigravity',
  'antigravity-cli': 'antigravity',
  agy: 'antigravity',
  claude: 'claude',
  'claude-code': 'claude',
  codex: 'codex',
  opencode: 'opencode',
  kimi: 'kimi',
  'kimi-code': 'kimi',
  xai: 'xai',
  'x-ai': 'xai',
  grok: 'xai',
  zcode: 'zcode',
};

export function resolveClientIds(raw) {
  if (!raw) return null;
  const ids = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const resolved = [];
  for (const id of ids) {
    const canonical = Object.hasOwn(clientAliases, id) ? clientAliases[id] : null;
    if (!canonical) {
      throw new Error(`unknown client "${id}" (supported: ${Object.keys(clients).join(', ')})`);
    }
    if (!resolved.includes(canonical)) resolved.push(canonical);
  }
  return resolved;
}
