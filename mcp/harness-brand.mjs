// Harness startup identity, storage namespace validation, and UI display brand.
// Strictly separates three independent concepts:
//   1. launchMode       ('dsh_host' | 'standalone')
//   2. storageNamespace (validated explicit WCU_HARNESS_ID or 'dsh'/'wincu')
//   3. displayBrand     (UI template labels ONLY; clientInfo may refine ONCE,
//                        never altering data root, policy, approvals, or tools)
// Zero third-party dependencies.
import path from 'node:path';

export const HARNESS_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;

export const WINDOWS_RESERVED_NAMES = Object.freeze(new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]));

// Disallow names that could impersonate OS/browser security prompts in overlays (EN + ZH).
const IMPERSONATION_RE = /(?:\b(?:windows\s+security|user\s+account\s+control|uac|microsoft\s+defender|system\s+administrator|administrator|nt\s+authority|trustedinstaller|chrome\s+security|edge\s+security)\b|windows\s*安全(?:中心)?|用户账户控制|微软安全(?:中心)?|系统管理员|超级管理员|(?:chrome|edge|浏览器)\s*安全)/i;

// Reserve DeepSeek Harness / DSH display brand for the real DSH host anchor only.
export const RESERVED_DSH_NAME_RE = /^(?:deepseek\s*harness|dsh)$/i;

// Strip ASCII control chars, bidi overrides/isolates, zero-width & Plane-14 tags.
const UNSAFE_DISPLAY_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]|\uDB40[\uDC00-\uDC7F]/g;

export const CURATED_HARNESS_BRANDS = Object.freeze({
  dsh: Object.freeze({ id: 'dsh', name: 'DeepSeek Harness', shortName: 'DSH', isDsh: true }),
  wincu: Object.freeze({ id: 'wincu', name: 'Windows Computer Use', shortName: 'CUWin', isDsh: false }),
  'claude-code': Object.freeze({ id: 'claude-code', name: 'Claude Code', shortName: 'Claude Code', isDsh: false }),
  'claude-desktop': Object.freeze({ id: 'claude-desktop', name: 'Claude Desktop', shortName: 'Claude', isDsh: false }),
  codex: Object.freeze({ id: 'codex', name: 'OpenAI Codex', shortName: 'Codex', isDsh: false }),
  cursor: Object.freeze({ id: 'cursor', name: 'Cursor', shortName: 'Cursor', isDsh: false }),
  vscode: Object.freeze({ id: 'vscode', name: 'VS Code', shortName: 'VS Code', isDsh: false }),
  opencode: Object.freeze({ id: 'opencode', name: 'OpenCode', shortName: 'OpenCode', isDsh: false }),
  kilocode: Object.freeze({ id: 'kilocode', name: 'Kilo Code', shortName: 'Kilo', isDsh: false }),
  'gemini-cli': Object.freeze({ id: 'gemini-cli', name: 'Gemini CLI', shortName: 'Gemini', isDsh: false }),
  qoder: Object.freeze({ id: 'qoder', name: 'Qoder', shortName: 'Qoder', isDsh: false }),
  copilot: Object.freeze({ id: 'copilot', name: 'GitHub Copilot', shortName: 'Copilot', isDsh: false }),
  openclaw: Object.freeze({ id: 'openclaw', name: 'OpenClaw', shortName: 'OpenClaw', isDsh: false }),
  antigravity: Object.freeze({ id: 'antigravity', name: 'Antigravity', shortName: 'Antigravity', isDsh: false }),
  windsurf: Object.freeze({ id: 'windsurf', name: 'Windsurf', shortName: 'Windsurf', isDsh: false }),
  cline: Object.freeze({ id: 'cline', name: 'Cline', shortName: 'Cline', isDsh: false }),
  goose: Object.freeze({ id: 'goose', name: 'Goose', shortName: 'Goose', isDsh: false }),
  hermes: Object.freeze({ id: 'hermes', name: 'Hermes Agent', shortName: 'Hermes', isDsh: false }),
  workbuddy: Object.freeze({ id: 'workbuddy', name: 'WorkBuddy', shortName: 'WorkBuddy', isDsh: false }),
  trae: Object.freeze({ id: 'trae', name: 'TRAE', shortName: 'TRAE', isDsh: false }),
  zcode: Object.freeze({ id: 'zcode', name: 'ZCode', shortName: 'ZCode', isDsh: false }),
  'kimi-code': Object.freeze({ id: 'kimi-code', name: 'Kimi Code', shortName: 'Kimi', isDsh: false }),
  autoclaw: Object.freeze({ id: 'autoclaw', name: 'AutoClaw', shortName: 'AutoClaw', isDsh: false }),
  lobsterai: Object.freeze({ id: 'lobsterai', name: 'LobsterAI', shortName: 'LobsterAI', isDsh: false }),
  'qwen-work': Object.freeze({ id: 'qwen-work', name: 'QwenWork', shortName: 'QwenWork', isDsh: false }),
  'doubao-work': Object.freeze({ id: 'doubao-work', name: 'Doubao Work', shortName: 'Doubao', isDsh: false }),
});

const CLIENT_INFO_MATCHERS = Object.freeze([
  ['claude-code', /\bclaude[-_\s]?code\b/i],
  ['claude-desktop', /\bclaude[-_\s]?desktop\b|\bclaude-ai\b/i],
  ['codex', /\bcodex\b/i],
  ['cursor', /\bcursor\b/i],
  ['vscode', /\bvs\s?code\b|\bvisual\s+studio\s+code\b/i],
  ['opencode', /\bopencode\b/i],
  ['kilocode', /\bkilo(?:code)?\b/i],
  ['gemini-cli', /\bgemini[-_\s]?cli\b/i],
  ['qoder', /\bqoder\b/i],
  ['copilot', /\bcopilot\b/i],
  ['openclaw', /\bopenclaw\b/i],
  ['antigravity', /\bantigravity\b/i],
  ['windsurf', /\bwindsurf\b/i],
  ['cline', /\bcline\b/i],
  ['goose', /\bgoose\b/i],
  ['hermes', /\bhermes(?:[-_\s]?agent)?\b/i],
  ['workbuddy', /\bworkbuddy\b|\bcodebuddy\b/i],
  ['trae', /\btrae\b/i],
  ['zcode', /\bzcode\b/i],
  ['kimi-code', /\bkimi[-_\s]?(?:code|cli)\b/i],
  ['autoclaw', /\bautoclaw\b/i],
  ['lobsterai', /\blobster[-_\s]?ai\b/i],
  ['qwen-work', /\bqwen[-_\s]?work\b|千问办公/i],
  ['doubao-work', /\bdoubao[-_\s]?work\b|豆包工作/i],
]);

// Fail-closed strict validation for WCU_HARNESS_ID: never strips invalid characters
// into an unintended colliding namespace.
export function validateHarnessId(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') {
    const err = new Error('INVALID_HARNESS_ID: WCU_HARNESS_ID must be a string.');
    err.code = 'INVALID_HARNESS_ID';
    throw err;
  }
  if (!HARNESS_ID_RE.test(raw) || WINDOWS_RESERVED_NAMES.has(raw)) {
    const err = new Error(`INVALID_HARNESS_ID: "${raw.slice(0, 48)}" must match /^[a-z][a-z0-9-]{0,31}$/ and not be a reserved Windows device name.`);
    err.code = 'INVALID_HARNESS_ID';
    throw err;
  }
  return raw;
}

// Fail-closed strict validation for explicit WCU_DATA_DIR (must be a clean local
// absolute path with no UNC, device prefix, ADS, traversal, trailing dot/space,
// or reserved Windows device segment).
export function validateExplicitDataDir(raw, { platform = process.platform } = {}) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') {
    const err = new Error('INVALID_WCU_DATA_DIR: WCU_DATA_DIR must be a string.');
    err.code = 'INVALID_WCU_DATA_DIR';
    throw err;
  }
  if (raw !== raw.trim() || /[\u0000-\u001F\u007F]/.test(raw)) {
    const err = new Error('INVALID_WCU_DATA_DIR: WCU_DATA_DIR must not contain control characters or surrounding whitespace.');
    err.code = 'INVALID_WCU_DATA_DIR';
    throw err;
  }
  if (platform === 'win32') {
    if (raw.startsWith('\\\\') || raw.startsWith('//')) {
      const err = new Error('INVALID_WCU_DATA_DIR: UNC and Windows device paths are not allowed.');
      err.code = 'INVALID_WCU_DATA_DIR';
      throw err;
    }
    if (!/^[A-Za-z]:[\\/]/.test(raw)) {
      const err = new Error('INVALID_WCU_DATA_DIR: WCU_DATA_DIR must be a full local drive path (e.g. C:\\path\\to\\data).');
      err.code = 'INVALID_WCU_DATA_DIR';
      throw err;
    }
    const rest = raw.slice(2);
    if (rest.includes(':')) {
      const err = new Error('INVALID_WCU_DATA_DIR: Alternate Data Streams (:) are not allowed.');
      err.code = 'INVALID_WCU_DATA_DIR';
      throw err;
    }
    const segments = rest.split(/[\\/]+/).filter(Boolean);
    if (!segments.length) {
      const err = new Error('INVALID_WCU_DATA_DIR: WCU_DATA_DIR cannot be a bare drive root.');
      err.code = 'INVALID_WCU_DATA_DIR';
      throw err;
    }
    for (const seg of segments) {
      if (seg === '.' || seg === '..' || /[*?"<>|]/.test(seg) || /[. ]$/.test(seg)) {
        const err = new Error(`INVALID_WCU_DATA_DIR: Illegal path segment "${seg.slice(0, 48)}".`);
        err.code = 'INVALID_WCU_DATA_DIR';
        throw err;
      }
      const base = seg.split('.')[0].toLowerCase();
      if (WINDOWS_RESERVED_NAMES.has(base)) {
        const err = new Error(`INVALID_WCU_DATA_DIR: Reserved Windows device name "${seg}" is not allowed.`);
        err.code = 'INVALID_WCU_DATA_DIR';
        throw err;
      }
    }
    return path.win32.normalize(raw).replace(/[\\]+$/, '');
  }
  if (!raw.startsWith('/')) {
    const err = new Error('INVALID_WCU_DATA_DIR: WCU_DATA_DIR must be an absolute path.');
    err.code = 'INVALID_WCU_DATA_DIR';
    throw err;
  }
  const segments = raw.split('/').filter(Boolean);
  if (!segments.length || segments.some(s => s === '.' || s === '..')) {
    const err = new Error('INVALID_WCU_DATA_DIR: WCU_DATA_DIR must not contain "." or ".." segments.');
    err.code = 'INVALID_WCU_DATA_DIR';
    throw err;
  }
  return path.posix.normalize(raw).replace(/\/+$/, '');
}

export function sanitizeDisplayName(raw, maxLen = 32) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(UNSAFE_DISPLAY_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
    .trim();
  if (!cleaned || IMPERSONATION_RE.test(cleaned)) return '';
  return cleaned;
}

export function matchClientInfoBrand(clientInfoName) {
  const cleaned = sanitizeDisplayName(clientInfoName, 64);
  if (!cleaned) return null;
  for (const [id, re] of CLIENT_INFO_MATCHERS) {
    if (re.test(cleaned)) return CURATED_HARNESS_BRANDS[id];
  }
  return null;
}

export function resolveStartupIdentity(env = process.env) {
  const isDshHost = env?.WCU_DSH_HOST === '1';
  const launchMode = isDshHost ? 'dsh_host' : 'standalone';
  if (isDshHost) {
    return Object.freeze({
      launchMode,
      storageNamespace: 'dsh',
      explicitBrand: true,
      clientInfoBound: true,
      displayBrand: CURATED_HARNESS_BRANDS.dsh,
    });
  }
  const explicitId = validateHarnessId(env?.WCU_HARNESS_ID);
  const rawCustomName = sanitizeDisplayName(env?.WCU_HARNESS_NAME, 32);
  const rawCustomShort = sanitizeDisplayName(env?.WCU_HARNESS_SHORT_NAME, 16);
  const customName = rawCustomName && !RESERVED_DSH_NAME_RE.test(rawCustomName) ? rawCustomName : '';
  const customShort = rawCustomShort && !RESERVED_DSH_NAME_RE.test(rawCustomShort) ? rawCustomShort : '';
  // Reserve DeepSeek Harness display brand strictly for real WCU_DSH_HOST=1 launches;
  // standalone WCU_HARNESS_ID=dsh keeps storage path semantics but displays neutrally as CUWin.
  const brandId = explicitId === 'dsh' ? '' : explicitId;
  const baseBrand = brandId
    ? (CURATED_HARNESS_BRANDS[brandId] ?? Object.freeze({
        id: brandId,
        name: customName || brandId,
        shortName: customShort || brandId.slice(0, 16),
        isDsh: false,
      }))
    : CURATED_HARNESS_BRANDS.wincu;
  const displayBrand = (customName || customShort)
    ? Object.freeze({
        id: baseBrand.id,
        name: customName || baseBrand.name,
        shortName: customShort || (customName ? customName.slice(0, 16) : baseBrand.shortName),
        isDsh: false,
      })
    : baseBrand;
  return Object.freeze({
    launchMode,
    storageNamespace: explicitId || 'wincu',
    explicitBrand: Boolean(brandId || customName || customShort),
    clientInfoBound: false,
    displayBrand,
  });
}

// One-shot display-only refinement when MCP initialize carries clientInfo.name.
// NEVER changes launchMode, storageNamespace, data root, policy, or tool permissions.
export function bindClientDisplayBrand(identity, clientInfoName) {
  if (!identity || identity.launchMode === 'dsh_host' || identity.explicitBrand || identity.clientInfoBound) {
    return identity;
  }
  const matched = matchClientInfoBrand(clientInfoName);
  return Object.freeze({
    ...identity,
    clientInfoBound: true,
    displayBrand: matched ?? identity.displayBrand,
  });
}
