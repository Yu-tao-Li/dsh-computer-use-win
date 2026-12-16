// Tiny zero-local-import leaf module for argument shape description and
// sensitive-text redaction. Shared by mcp/activity.mjs and mcp/diagnostics.mjs
// so cold-starting the host activity tracker never loads diagnostics.mjs.
import os from 'node:os';

// Argument values that can carry what the user typed or read: kept as a length.
const VALUE_KEYS = new Set([
  'text', 'value', 'keys', 'thenKeys', 'query', 'url', 'urlTemplate', 'expectedOrigin',
  'description', 'devtoolsPath', 'valuesPath', 'path', 'paths', 'title', 'windowTitle',
  'name', 'content', 'password', 'script', 'arguments', 'args', 'prompt', 'filter',
]);
const LABEL_KEYS = new Set([
  'action', 'button', 'direction', 'elementId', 'fromElementId', 'toElementId',
  'scope', 'browserTab', 'operation', 'op', 'kind', 'detailLevel', 'dispatch',
  'method', 'commit', 'matchBy', 'onMismatch', 'finalObservation', 'annotate',
  'grid', 'gridCell', 'observeAfter', 'clipSpace', 'state', 'snap', 'desktop',
  'condition', 'match', 'controlType', 'role',
]);

const CREDENTIAL_HEADER = 'cookie|set-cookie|authorization|proxy-authorization';
// A field named token, alone or with a prefix: token, access_token, idToken, csrftoken.
const TOKEN_FIELD = '[a-z]*[_-]?token';
const CREDENTIAL_FIELD = CREDENTIAL_HEADER + `|cookies|${TOKEN_FIELD}|api[_-]?key|password|secret`;
export const SENSITIVE_FIELD = new RegExp(`^(?:${CREDENTIAL_FIELD})$`, 'i');
const QUOTED_CREDENTIAL = new RegExp(`(["'](?:${CREDENTIAL_FIELD})["'][ \\t]*[:=][ \\t]*)(?:"(?:\\\\.|[^"\\\\\\r\\n])*"|'(?:\\\\.|[^'\\\\\\r\\n])*')`, 'gi');
const RAW_CREDENTIAL = new RegExp(`(\\b(?:${CREDENTIAL_HEADER})[ \\t]*[:=][ \\t]*)[^\\r\\n]*(?:\\r?\\n[ \\t]+[^\\r\\n]*)*`, 'gi');
const MASKED_CREDENTIAL = new RegExp(`(?:["'](?:${CREDENTIAL_FIELD})["']|\\b(?:${CREDENTIAL_FIELD}))\\s*[:=]\\s*(?:"<secret>"|<secret>)`, 'gi');
const LABELED_SECRET = new RegExp(`(["']?(?:${TOKEN_FIELD}|api[_-]?key|password|secret)["']?\\s*[:=]\\s*)(?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\s,;]+)(?=\\s|[,;}]|$)`, 'gi');
const STRUCTURED_CREDENTIAL = new RegExp(`["'](?:${CREDENTIAL_FIELD})["']\\s*[:,=]|[=:]\\s*["'](?:${CREDENTIAL_HEADER})["']|\\b(?:${CREDENTIAL_FIELD})\\s*[:=]\\s*[\\[{]`, 'i');
// Unquoted Windows paths can contain spaces. In a free-form message, remove
// the whole ambiguous path span up to a quote or line boundary.
const WINDOWS_PATH = /(?<![\w])(?:[A-Z]:[\\/]+|\\\\+[^\\/\s"<>|]+[\\/]+|%USERPROFILE%[\\/]+)[^"<>|\r\n]*/gi;
const WINDOWS_PATH_ON_SLASHES = /(?:\b[A-Z]:\/|\/\/[^/\s"<>|]+\/|%USERPROFILE%\/)/i;

// Inspect common nested JSON encodings without printing the decoded payload.
// If a credential container or an encoded path survives the scalar masks,
// there is no reliable boundary in the free-form line to keep safely.
function omitSensitiveLine(line) {
  const normalized = line
    .replace(/\\+u([\da-f]{4})/gi, (_match, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\+(?=["'/])/g, '');
  return STRUCTURED_CREDENTIAL.test(normalized.replace(MASKED_CREDENTIAL, ''))
    || (normalized !== line && (normalized.search(WINDOWS_PATH) >= 0 || WINDOWS_PATH_ON_SLASHES.test(normalized)));
}

const parseArgs = value => {
  if (typeof value === 'string') try { return JSON.parse(value); } catch { return {}; }
  return value && typeof value === 'object' ? value : {};
};

function safeUserName() { try { return os.userInfo().username; } catch { return process.env.USERNAME ?? ''; } }
function escapeRegExp(text) { return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// Redact complete credential headers and absolute Windows paths before making
// free-form errors or logs available for public feedback.
export function makeRedactor({ user = safeUserName(), host = os.hostname(), home = os.homedir(), secrets = [] } = {}) {
  const words = [];
  for (const [value, mark] of [[user, '<user>'], [host, '<computer>']]) {
    if (typeof value === 'string' && value.trim().length >= 3) words.push([new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(value.trim())}(?![A-Za-z0-9])`, 'gi'), mark]);
  }
  const hidden = secrets.filter(secret => typeof secret === 'string' && secret.length >= 8);
  const homePath = home && new RegExp(home.split(/[\\/]+/).map(escapeRegExp).join('[\\\\/]+') + '[^"\'<>|\\r\\n]*', 'gi');
  return value => {
    let text = String(value ?? '');
    for (const secret of hidden) text = text.split(secret).join('<secret>');
    text = text.replace(QUOTED_CREDENTIAL, '$1"<secret>"').replace(RAW_CREDENTIAL, '$1<secret>');
    if (text.split('\n').some(omitSensitiveLine)) return '<redacted diagnostic entry>';
    text = text.replace(/\b(?:https?|wss?|file):\/\/[^\s"'<>]+/gi, '<url>');
    text = text.replace(WINDOWS_PATH, '<path>');
    if (homePath) text = text.replace(homePath, '<path>');
    text = text.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '<email>');
    // Redact Windows domain/machine/Entra account SIDs (keep well-known built-ins such as S-1-1-0 / S-1-5-32-545 readable).
    text = text.replace(/\bS-1-(?:5-21|12-1)(?:-\d+)+\b/gi, '<sid>');
    // Bearer tokens, GitHub and npm tokens, and sk- API keys (DeepSeek, OpenAI, Anthropic) even without a label.
    text = text.replace(/\b(?:Bearer\s+[A-Za-z0-9._~+\/-]+|(?:gh[pousr]_|github_pat_|npm_)[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9][A-Za-z0-9_-]{15,})/gi, '<secret>');
    text = text.replace(LABELED_SECRET, '$1<secret>');
    for (const [pattern, mark] of words) text = text.replace(pattern, mark);
    return text;
  };
}

// The shape of a call, never what it typed: value-like strings become their
// length, other strings are clipped, nested steps are described the same way.
export function describeArgs(value, redact = text => text, depth = 0) {
  const args = parseArgs(value);
  const out = {};
  for (const [key, item] of Object.entries(args)) {
    if (item === undefined) continue;
    if (key === 'values' && item !== null) { out[key] = '<test inputs omitted>'; continue; }
    if (key === 'valuesPath' && item !== null) { out[key] = '<values path omitted>'; continue; }
    if (key === 'devtoolsJson' && item !== null) { out[key] = typeof item === 'string' ? `<devtools json ${[...item].length} chars omitted>` : '<devtools json omitted>'; continue; }
    if (key === 'devtoolsPath' && item !== null) { out[key] = '<devtools path omitted>'; continue; }
    if (key === 'draftId' && item !== null) { out[key] = '<draftId omitted>'; continue; }
    if ((key === 'importRef' || key === 'valuesRef' || key === 'intentRef') && item !== null) { out[key] = '<workflow ref omitted>'; continue; }
    if ((key === '_wcuApproval' || key === '_wcuSessionTools' || key === '_wcuTraceScope') && item !== null) { continue; }
    if (VALUE_KEYS.has(key) && (typeof item === 'string' || Array.isArray(item))) out[key] = typeof item === 'string' ? `<${[...item].length} chars>` : `<${item.length} items>`;
    else if (typeof item === 'string') out[key] = LABEL_KEYS.has(key) && /^[\w:-]{1,64}$/.test(item) ? redact(item) : `<${[...item].length} chars>`;
    else if (typeof item === 'number' || typeof item === 'boolean' || item === null) out[key] = item;
    else if (Array.isArray(item)) out[key] = depth < 2 ? item.slice(0, 12).map(entry => entry && typeof entry === 'object' ? describeArgs(entry, redact, depth + 1) : typeof entry === 'string' ? `<${[...entry].length} chars>` : entry) : `<${item.length} items>`;
    else if (typeof item === 'object') out[key] = depth < 2 ? describeArgs(item, redact, depth + 1) : '<object>';
  }
  return out;
}
