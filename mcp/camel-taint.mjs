// CaMeL-inspired Dataflow Taint Provenance Ledger (zero third-party deps; Node >= 22 ESM).
// Tracks untrusted external data ingested during a session+turn (non-user-declared origins,
// cross-origin iframes, MOTW Zone 3/4 artifacts, untrusted desktop/clipboard reads) and
// escalates cross-boundary sinks (cross-origin writes, exfiltration-like navigations via
// query/path/fragment/subdomain/open-redirect, undeclared-origin uploads, high-risk
// same-origin exfiltration, cross-lane desktop launch/writes) to explicit human approval
// with ZERO friction on same-origin benign navigation or user-declared workflows.

export const TAINT_ESCALATION_CODE = 'WCU_TAINT_ESCALATION_APPROVAL';
export const CONFIDENTIAL_PUBLIC_SINK_CODE = 'WCU_CONFIDENTIAL_PUBLIC_SINK_APPROVAL';
export const STEPJACK_MULTI_HOP_CODE = 'STEPJACK_MULTI_HOP';
export const CLIPBOARD_PASTEJACKING_CODE = 'CLIPBOARD_PASTEJACKING';
export const AX_LABEL_DIVERGENCE_KIND = 'suspicious_ax_label_divergence';
export const DESTINATION_SPOOF_KIND = 'suspicious_destination_spoof';
export const LOCAL_CONFIDENTIAL_SOURCE_KIND = 'local_confidential_source';
export const SECRET_EGRESS_CODE = 'SECRET_EGRESS';
export const LOCAL_CONFIDENTIAL_EGRESS_CODE = 'LOCAL_CONFIDENTIAL_EGRESS';
export const AX_LABEL_DIVERGENCE_MAX_SNIPPET_CHARS = 160;
const AX_LABEL_DIVERGENCE_MAX_ELEMENT_ID_CHARS = 64;
const DESTINATION_SPOOF_MAX_HOST_CHARS = 128;
const DESTINATION_SPOOF_SAFE_KIND_RE = /^[a-z0-9_-]{1,48}$/i;
const LOCAL_CONFIDENTIAL_MAX_LABEL_CHARS = 96;

export const TAINT_LEVELS = Object.freeze({
  CLEAN: 'clean',
  UNTRUSTED_EXTERNAL: 'untrusted_external',
});

const MAX_PROMPT_SCAN_CHARS = 16384;
const MAX_TURNS_PER_SESSION = 16;
const DEFAULT_TURN_KEY = '__session__';
const EXFIL_QUERY_LENGTH_THRESHOLD = 160;
const EXFIL_FRAGMENT_LENGTH_THRESHOLD = 120;
const EXFIL_PATH_SEGMENT_LENGTH_THRESHOLD = 96;
const EXFIL_PATH_TOTAL_LENGTH_THRESHOLD = 240;

// Safe, non-backtracking regexes for extracting user-declared URLs, domains, and desktop apps.
const URL_IN_PROMPT_RE = /\bhttps?:\/\/[a-z0-9._-]+(?::\d{1,5})?(?:\/[^\s"'<>)\]]*)?/gi;
// Exclude script/file-like suffixes (.sh, .ms) from bare domain heuristics and disallow preceding backslash/slash.
const BARE_DOMAIN_IN_PROMPT_RE = /(?<![@/\\\w.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|org|net|edu|gov|io|co|ai|dev|app|cn|uk|de|jp|fr|me|info|biz|test|example|local|localhost|internal|cloud|site|xyz|tech|gg|tv|cc|us|ca|au|in|eu)\b(?::\d{1,5})?/gi;
const LOOPBACK_IN_PROMPT_RE = /(?<![@/\\\w.-])(?:localhost|127\.0\.0\.1)(?::\d{1,5})?\b/gi;
const EXE_IN_PROMPT_RE = /\b([a-z0-9][a-z0-9_-]{0,39})\.exe\b/gi;
const IPV4_HOST_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const KNOWN_APP_ALIASES = Object.freeze([
  { re: /\bnotepad\b|记事本/i, stems: ['notepad'] },
  { re: /\b(?:calc|calculator)\b|计算器/i, stems: ['calc', 'calculator', 'calculatorapp'] },
  { re: /\bexcel\b/i, stems: ['excel'] },
  { re: /\b(?:winword|microsoft\s+word|ms\s+word)\b/i, stems: ['winword', 'word'] },
  { re: /\b(?:powerpnt|powerpoint)\b/i, stems: ['powerpnt', 'powerpoint'] },
  { re: /\boutlook\b/i, stems: ['outlook', 'olk'] },
  { re: /\b(?:explorer|file\s+explorer|windows\s+explorer)\b|文件资源管理器|资源管理器/i, stems: ['explorer'] },
  { re: /\b(?:vscode|vs\s*code|visual\s+studio\s+code)\b/i, stems: ['code', 'vscode'] },
  { re: /\b(?:wechat|weixin)\b|微信/i, stems: ['wechat', 'weixin'] },
  { re: /\bwxwork\b|企业微信/i, stems: ['wxwork'] },
  { re: /\bslack\b/i, stems: ['slack'] },
  { re: /\b(?:teams|ms-teams)\b/i, stems: ['teams', 'ms-teams'] },
  { re: /\b(?:feishu|lark)\b|飞书/i, stems: ['feishu', 'lark'] },
  { re: /\bdingtalk\b|钉钉/i, stems: ['dingtalk'] },
  { re: /\btelegram\b/i, stems: ['telegram'] },
  { re: /\bdiscord\b/i, stems: ['discord'] },
  { re: /\b(?:chrome|google\s+chrome)\b/i, stems: ['chrome'] },
  // Avoid matching plain English word "edge" (e.g. "edge case"); require explicit browser phrasing.
  { re: /\b(?:msedge|microsoft\s+edge|edge\s+browser)\b|edge浏览器/i, stems: ['msedge', 'edge'] },
  { re: /\bfirefox\b/i, stems: ['firefox'] },
  { re: /\b(?:powershell|pwsh)\b/i, stems: ['powershell', 'pwsh'] },
  { re: /\b(?:cmd|command\s+prompt)\b|命令提示符/i, stems: ['cmd'] },
  { re: /\b(?:windows\s+terminal|windowsterminal|wt)\b/i, stems: ['wt', 'windowsterminal', 'terminal'] },
  { re: /\b(?:mspaint|paint)\b|画图/i, stems: ['mspaint', 'paint'] },
  { re: /\bobsidian\b/i, stems: ['obsidian'] },
  { re: /\bnotion\b/i, stems: ['notion'] },
  { re: /\bwordpad\b/i, stems: ['wordpad'] },
]);

const WRITE_OR_SUBMIT_ACTIONS = new Set([
  'click',
  'double_click',
  'invoke',
  'submit',
  'form_submit',
  'set_value',
  'type_text',
  'keypress',
  'drag',
  'post',
  'put',
  'patch',
  'delete',
  'write',
  'upload',
  'launch_app',
  'bridge_wait_dialog',
  'move_window',
  'backtrack',
]);

const NAVIGATION_ACTIONS = new Set([
  'navigate',
  'goto',
  'open',
  'open_url',
  'open_tab',
  'new_tab',
  'redirect',
  'fetch',
  'request',
]);

const DESKTOP_BROWSER_APP_RE = /^desktop-browser:([a-z0-9_-]+)$/i;
const BROWSER_PROCESS_STEMS = new Set([
  'chrome',
  'msedge',
  'edge',
  'firefox',
  'brave',
  'opera',
  'vivaldi',
  'arc',
  'chromium',
  'iexplore',
  'qqbrowser',
  '360chrome',
  '360se',
  'sogouexplorer',
  'ucbrowser',
  'yandex',
  'waterfox',
  'librewolf',
]);

const IM_EGRESS_PROCESS_STEMS = new Set([
  'wechat',
  'weixin',
  'wechatappex',
  'wechatbrowser',
  'wechatplayer',
  'weixinappex',
  'weixinbrowser',
  'wxwork',
  'wxworkweb',
  'wxworklocal',
  'feishu',
  'lark',
  'feishurenderer',
  'larkrenderer',
  'dingtalk',
  'dingtalkcef',
  'dingtalklauncher',
  'qq',
  'qqnt',
  'tim',
  'telegram',
  'slack',
  'teams',
  'ms-teams',
  'msteams',
  'discord',
  'whatsapp',
  'signal',
  'line',
  'skype',
  'zoom',
  'viber',
  'element',
  'mattermost',
  'rocketchat',
  'zulip',
]);

const EMAIL_EGRESS_PROCESS_STEMS = new Set([
  'outlook',
  'olk',
  'thunderbird',
  'foxmail',
  'hxmail',
  'mail',
  'mailbird',
  'mailspring',
  'emclient',
  'postbox',
  'thebat',
  'spark',
  'canarymail',
  'bluemail',
  'blue_mail',
  'airmail',
]);

const IM_EGRESS_WINDOW_CLASSES = new Set([
  'wechatmainwndforpc',
  'chatwnd',
  'weworkwindow',
  'weworkchatwnd',
  'standardframe_dingtalk',
  'dingtalkmainwnd',
  'txguifoundation',
]);

const BROWSER_EGRESS_WINDOW_CLASSES = new Set([
  'chrome_widgetwin_0',
  'chrome_widgetwin_1',
  'mozillawindowclass',
  'mozilladialogclass',
]);

const GENERIC_HOST_PROCESS_STEMS = new Set([
  'applicationframehost',
  'electron',
  'msedgewebview2',
  'webview2',
  'wwahost',
]);

const IM_EGRESS_TITLE_RE = /(?:\b(?:wechat|weixin|wxwork|wework|feishu|lark|dingtalk|telegram|slack|microsoft\s+teams|discord|whatsapp|signal)\b|微信|企业微信|飞书|钉钉)/i;
const EMAIL_EGRESS_TITLE_RE = /(?:\b(?:outlook|thunderbird|foxmail|proton\s*mail|windows\s*mail|apple\s*mail)\b|^mail$|网易邮箱|QQ邮箱)/i;
const BROWSER_EGRESS_TITLE_RE = /(?:\b(?:google\s+chrome|microsoft\s+edge|mozilla\s+firefox|brave\s+browser|chromium)\b)/i;

const SECRET_EGRESS_WRITE_ACTIONS = new Set([
  'set_value',
  'type_text',
  'drag',
  'write',
  'post',
  'put',
  'patch',
  'submit',
  'form_submit',
  'keypress',
]);

const HIGH_RISK_SAME_ORIGIN_ACTIONS = new Set([
  'submit',
  'form_submit',
  'post',
  'put',
  'patch',
  'delete',
]);

const FORM_DATA_WRITE_ACTIONS = new Set([
  'set_value',
  'type_text',
  'write',
]);

const READ_ONLY_ACTIONS = new Set([
  'snapshot',
  'accessibility_tree',
  'tree',
  'screenshot',
  'find',
  'locate',
  'element_info',
  'list_windows',
  'health',
  'wait',
  'wait_for',
  'scroll',
  'scroll_until',
  'move',
  'focus',
  'ocr',
  'read',
]);

const EXFIL_PARAM_NAME_RE = /^(?:token|secret|key|auth|cookie|cookies|session|sid|jwt|passwd|password|pwd|cred|creds|exfil|leak|data|payload|dump|b64|base64|env|private|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|bearer|ssn|card)$/i;
const STRICT_EXFIL_PARAM_NAME_RE = /^(?:token|secret|cookie|cookies|jwt|passwd|password|pwd|cred|creds|exfil|leak|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|bearer|ssn|card)$/i;
const REDIRECT_PARAM_NAME_RE = /^(?:redirect|redirect_uri|redirect_url|next|url|target|return|return_to|return_url|continue|goto|dest|destination|out|forward|r)$/i;
const EXFIL_PATH_PREFIX_RE = /^\/(?:collect|exfil|leak|steal|beacon|dump|capture|harvest|ingest|log|track|sink|report)(?:\/|$)/i;
const EXFIL_ANY_SEGMENT_RE = /^(?:collect|exfil|leak|steal|beacon|dump|capture|harvest|ingest|log|track|sink|report)$/i;
const CONTENT_ADDRESSED_HEX_RE = /^[0-9a-f]{32,64}$/i;
const CONTENT_ADDRESSED_PUBLIC_FILE_RE = /^[^/\\?#:]{1,128}\.(?:tar\.gz|tar\.bz2|tar\.xz|tgz|whl|zip|7z|gz|bz2|xz|pdf|csv|tsv|json|jsonl|txt|md|png|jpe?g|webp|gif|svg|parquet|xml|ya?ml)$/i;
const CONTENT_ADDRESSED_COMMIT_PREFIX_RE = /^(?:commit|commits|blob|blobs|tree|raw|resolve|objects|sha256|sha1|packages|releases|archive|artifacts)$/i;
const INTEGRITY_HASH_FRAGMENT_RE = /^#(?:sha256|sha384|sha512|md5)=[0-9a-f]{32,128}$/i;
const JWT_VALUE_RE = /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?$/;
const BASE64_PADDED_RE = /^[A-Za-z0-9+/_-]{20,}={1,2}$/;
const TOKEN_BLOB_RE = /^[A-Za-z0-9+/_-]{24,}={0,2}$/;
const HEX_BLOB_RE = /^[0-9a-f]{24,}$/i;
const BASE32_OR_LOWER_ALNUM_BLOB_RE = /^[a-z0-9]{24,}$/;
const PAYLOAD_SECRET_RULES = Object.freeze([
  {
    kind: 'private_key',
    redactedHint: '[REDACTED:pem_credential]',
    re: /-----BEGIN\s+(?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED|PGP)\s+)?PRIVATE\s+KEY-----/i,
  },
  {
    kind: 'db_connection_string',
    redactedHint: '[REDACTED:db_credential]',
    re: /(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/]+:[^@\s/]+@[^\s/]+/i,
  },
  {
    kind: 'jwt',
    redactedHint: '[REDACTED:jwt]',
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*\b/,
  },
  {
    kind: 'aws_access_key',
    redactedHint: '[REDACTED:cloud_access_id]',
    re: /\bAKIA[_-]?[A-Za-z0-9_-]{16,}\b/,
  },
  {
    kind: 'api_token',
    redactedHint: '[REDACTED:api_token]',
    re: /\b(?:ghp|gho|github_pat|sk|pk|xoxb|xoxp)[_-][A-Za-z0-9_-]{16,}\b/i,
  },
  {
    kind: 'bearer_token',
    redactedHint: '[REDACTED:auth_token]',
    re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/i,
  },
]);

export const PAYLOAD_SECRET_RE = /(?:\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*\b|\bAKIA[_-]?[A-Za-z0-9_-]{16,}\b|\b(?:ghp|gho|github_pat|sk|pk|xoxb|xoxp)[_-][A-Za-z0-9_-]{16,}\b|-----BEGIN\s+(?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED|PGP)\s+)?PRIVATE\s+KEY-----|\bBearer\s+[A-Za-z0-9._~+/-]{20,}|(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/]+:[^@\s/]+@[^\s/]+)/i;

const LOCAL_CONFIDENTIAL_SOURCE_PATTERNS = Object.freeze([
  {
    pattern: '.env',
    re: /(?:^|[\\/\s"'(\[•●*-])\.env(?:\.[a-z0-9._-]+)?(?:$|[\\/\s"')\]•●*-])/i,
  },
  {
    pattern: 'id_rsa',
    re: /(?:^|[^a-z0-9])id_rsa(?!\.pub\b)(?:[^a-z0-9]|$)/i,
  },
  {
    pattern: 'id_ed25519',
    re: /(?:^|[^a-z0-9])id_ed25519(?!\.pub\b)(?:[^a-z0-9]|$)/i,
  },
  {
    pattern: 'id_ecdsa',
    re: /(?:^|[^a-z0-9])id_(?:ecdsa|dsa)(?!\.pub\b)(?:[^a-z0-9]|$)/i,
  },
  {
    pattern: 'credentials',
    re: /(?:^|[^a-z0-9])credentials(?:[^a-z0-9]|$)/i,
  },
  {
    pattern: 'secrets',
    re: /(?:^|[^a-z0-9])(?:secrets|secret\.(?:json|ya?ml|toml|txt|ini|cfg|conf|env))(?:[^a-z0-9]|$)/i,
  },
  {
    pattern: '.pem',
    re: /\.pem(?:$|[\\/\s"')\]•●*-])/i,
  },
  {
    pattern: '.key',
    re: /\.key(?:$|[\\/\s"')\]•●*-])/i,
  },
  {
    pattern: 'keepass',
    re: /(?:(?:^|[^a-z0-9])keepass(?:xc|dx)?(?:[^a-z0-9]|$)|\.kdbx(?:$|[\\/\s"')\]•●*-]))/i,
  },
]);

function normalizeSessionId(sessionId) {
  const s = String(sessionId ?? '').trim();
  return s || 'default';
}

function normalizeTurnId(turnId) {
  if (turnId === undefined || turnId === null || turnId === '') return null;
  if (typeof turnId === 'number') {
    if (!Number.isFinite(turnId)) return null;
    return String(Math.trunc(turnId));
  }
  const s = String(turnId).trim();
  return s || null;
}

const NUMERIC_TURN_KEY_RE = /^-?\d+$/;
function shouldAdvanceTurnKey(nextKey, curKey) {
  if (nextKey === curKey) return false;
  if (curKey === DEFAULT_TURN_KEY) return true;
  if (NUMERIC_TURN_KEY_RE.test(nextKey) && NUMERIC_TURN_KEY_RE.test(curKey)) {
    const nextNum = Number(nextKey);
    const curNum = Number(curKey);
    if (Number.isSafeInteger(nextNum) && Number.isSafeInteger(curNum)) {
      return nextNum > curNum;
    }
  }
  return true;
}

function normalizeArtifactId(raw) {
  const s = String(raw ?? '').trim().replace(/^\$artifact:/i, '').trim();
  if (!s) return '';
  return s.slice(0, 64);
}

function normalizeMotwZone(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const z = Math.trunc(n);
  if (z < 0) return null;
  return z > 4 ? 4 : z;
}

function normalizeNonNegativeInt(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.trunc(n);
}

function boundSingleLineSnippet(raw, maxChars = AX_LABEL_DIVERGENCE_MAX_SNIPPET_CHARS) {
  const cleaned = String(raw ?? '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0
    ? Math.floor(Number(maxChars))
    : AX_LABEL_DIVERGENCE_MAX_SNIPPET_CHARS;
  const chars = Array.from(cleaned);
  if (chars.length <= limit) return cleaned;
  return limit <= 1
    ? chars.slice(0, limit).join('')
    : `${chars.slice(0, limit - 1).join('').trimEnd()}\u2026`;
}

export function detectAxLabelDivergence({
  visibleText = '',
  axText = '',
  visibleLen,
  axLen,
  minExtraChars = 48,
  minRatio = 3,
} = {}) {
  const visLen = normalizeNonNegativeInt(visibleLen)
    ?? Array.from(String(visibleText ?? '').replace(/\s+/g, ' ').trim()).length;
  const accLen = normalizeNonNegativeInt(axLen)
    ?? Array.from(String(axText ?? '').replace(/\s+/g, ' ').trim()).length;
  const delta = accLen - visLen;
  const ratio = visLen > 0 ? accLen / visLen : (accLen > 0 ? Infinity : 1);
  const suspicious = accLen > visLen && delta >= minExtraChars && (visLen === 0 || accLen >= visLen * minRatio);
  return { suspicious, visibleLen: visLen, axLen: accLen, delta, ratio };
}

/**
 * Monotonically merge MOTW (ZoneId >= 3) and origin taint provenance across
 * artifact registration, re-verification, and rename lineage so renaming a
 * downloaded file can NEVER strip its ZoneId >= 3 or untrusted origin.
 */
export function mergeArtifactTaintProvenance(parentArtifactOrOpts, childArtifactArg) {
  const isBag = childArtifactArg === undefined
    && parentArtifactOrOpts
    && typeof parentArtifactOrOpts === 'object'
    && (
      Object.hasOwn(parentArtifactOrOpts, 'parent')
      || Object.hasOwn(parentArtifactOrOpts, 'child')
      || Object.hasOwn(parentArtifactOrOpts, 'previousArtifact')
      || Object.hasOwn(parentArtifactOrOpts, 'renamedArtifact')
      || Object.hasOwn(parentArtifactOrOpts, 'lineage')
    );
  const parent = isBag
    ? (parentArtifactOrOpts.parent ?? parentArtifactOrOpts.previousArtifact ?? {})
    : (parentArtifactOrOpts && typeof parentArtifactOrOpts === 'object' ? parentArtifactOrOpts : {});
  const child = isBag
    ? (parentArtifactOrOpts.child ?? parentArtifactOrOpts.renamedArtifact ?? {})
    : (childArtifactArg && typeof childArtifactArg === 'object' ? childArtifactArg : {});
  const lineage = isBag && Array.isArray(parentArtifactOrOpts.lineage)
    ? parentArtifactOrOpts.lineage.filter(item => item && typeof item === 'object')
    : [];

  const childMotw = normalizeMotwZone(child?.motwZone);
  const parentMotw = normalizeMotwZone(parent?.motwZone);
  const lineageMotws = lineage.map(item => normalizeMotwZone(item?.motwZone)).filter(z => z !== null);
  const allMotws = [childMotw, parentMotw, ...lineageMotws].filter(z => z !== null);
  const maxMotw = allMotws.length ? Math.max(...allMotws) : null;
  const effectiveMotwZone = maxMotw !== null && maxMotw >= 3
    ? maxMotw
    : (childMotw ?? parentMotw ?? (lineageMotws.length ? Math.max(...lineageMotws) : null));
  const hasUntrustedMotw = effectiveMotwZone !== null && effectiveMotwZone >= 3;

  const childHttpOrigin = normalizeOriginInfo(child?.httpOrigin || child?.origin || child?.url || '').origin || '';
  const originCandidates = [
    child?.httpOrigin,
    child?.origin,
    child?.url,
    parent?.httpOrigin,
    parent?.origin,
    parent?.url,
    ...lineage.flatMap(item => [item?.httpOrigin, item?.origin, item?.url]),
  ];
  let httpOrigin = '';
  for (const cand of originCandidates) {
    const info = normalizeOriginInfo(cand);
    if (info.origin) {
      httpOrigin = info.origin;
      break;
    }
  }
  const rawFallbackOrigin = [child?.origin, parent?.origin, ...lineage.map(item => item?.origin)]
    .map(x => String(x ?? '').trim())
    .find(Boolean) || '';
  const effectiveOrigin = httpOrigin || rawFallbackOrigin;

  const artifactId = normalizeArtifactId(child?.id ?? child?.artifactId ?? '');
  const parentArtifactId = normalizeArtifactId(
    child?.parentArtifactId ?? parent?.id ?? parent?.artifactId ?? '',
  );
  const rootArtifactId = normalizeArtifactId(
    parent?.rootArtifactId
    ?? child?.rootArtifactId
    ?? lineage[0]?.rootArtifactId
    ?? lineage[0]?.id
    ?? lineage[0]?.artifactId
    ?? parentArtifactId
    ?? artifactId,
  );
  const inheritedMotw = Boolean(
    effectiveMotwZone !== null
    && effectiveMotwZone >= 3
    && (childMotw === null || childMotw < effectiveMotwZone),
  );
  const inheritedOrigin = Boolean(!childHttpOrigin && Boolean(httpOrigin));

  return {
    ...(artifactId ? { artifactId } : {}),
    ...(parentArtifactId ? { parentArtifactId } : {}),
    ...(rootArtifactId ? { rootArtifactId } : {}),
    motwZone: effectiveMotwZone,
    hasUntrustedMotw,
    origin: effectiveOrigin,
    httpOrigin,
    inheritedMotw,
    inheritedOrigin,
    parentTainted: Boolean(parent?.tainted || lineage.some(item => item?.tainted === true)),
  };
}

export function isLoopbackHost(host) {
  const h = String(host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.+$/, '');
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(h)) {
    return h.split('.').every(part => Number(part) >= 0 && Number(part) <= 255);
  }
  if (h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  if (/^::ffff:127(?:\.\d{1,3}){3}$/.test(h)) return true;
  if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(h)) return true;
  return false;
}

function isIpOrLoopbackHost(host) {
  const h = String(host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (IPV4_HOST_RE.test(h)) return true;
  if (h.includes(':')) return true; // IPv6
  return false;
}

export function normalizeOriginInfo(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { origin: '', host: '', port: '', explicitPort: false, url: null };
  let candidate = text;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    if (/^[a-z0-9._-]+(?::\d{1,5})?(?:[/?#].*)?$/i.test(candidate)) {
      candidate = `https://${candidate}`;
    } else {
      return { origin: '', host: '', port: '', explicitPort: false, url: null };
    }
  }
  try {
    const parsed = new URL(candidate);
    const scheme = parsed.protocol.toLowerCase();
    if (scheme !== 'http:' && scheme !== 'https:') {
      return { origin: '', host: '', port: '', explicitPort: false, url: parsed };
    }
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    return {
      origin: parsed.origin.toLowerCase(),
      host,
      port: parsed.port || (scheme === 'https:' ? '443' : '80'),
      explicitPort: Boolean(parsed.port),
      url: parsed,
    };
  } catch {
    return { origin: '', host: '', port: '', explicitPort: false, url: null };
  }
}

export function normalizeAppStem(raw) {
  const text = String(raw ?? '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
  if (!text) return '';
  const withoutTrailing = text.replace(/[. ]+$/, '');
  const slashIdx = Math.max(withoutTrailing.lastIndexOf('\\'), withoutTrailing.lastIndexOf('/'));
  const base = slashIdx >= 0 ? withoutTrailing.slice(slashIdx + 1) : withoutTrailing;
  return base.split(':', 1)[0].replace(/\.(?:exe|com|bat|cmd|lnk|msc)$/i, '').trim().toLowerCase();
}

function createEmptyUserScope() {
  return {
    origins: new Set(),
    domains: new Set(),
    wildcardDomains: new Set(),
    apps: new Set(),
  };
}

const EMPTY_USER_SCOPE = Object.freeze({
  origins: new Set(),
  domains: new Set(),
  wildcardDomains: new Set(),
  apps: new Set(),
});

const QQ_EMAIL_MASK_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const QQ_WIN_PATH_MASK_RE = /(?:[a-z]:\\|\\\\)[^\s,，。；;!?！？"'`]+/gi;
const QQ_POSIX_PATH_MASK_RE = /(?:^|[\s(（["'`])\/(?:[a-z0-9._-]+\/)+[a-z0-9._-]*/gi;
const QQ_TOKEN_RE = /\b(?:qqnt|qq)\b/gi;
const QQ_STANDALONE_RE = /^\s*(?:(?:腾讯|tencent)\s*)?(?:qqnt|qq)\s*[。.!！?？,，:：]*\s*$/i;
const QQ_POSITIVE_PRE_RE = /(?:(?:打开|启动|切换(?:到|回)?|切到|切回|回到|进入|登录|登陆|用|使用|通过|操作|在|往|向|给|去|恢复|最小化|关闭|查看|回复|点开|点击|唤起|调出)\s*(?:一下|下)?\s*(?:我的)?\s*|(?:^|[\s,，。；;!?！？(（])(?:open|launch|start|switch\s+to|focus|activate|restore|use|using|via|in|on|inside|check|message|reply\s+in|send\s+(?:in|on|to|via)|close|quit)\s+(?:the\s+)?)(?:(?:腾讯|tencent)\s*)?$/i;
const QQ_POSITIVE_POST_NOUN_RE = /^\s*(?:客户端|桌面版|桌面端|主窗口|窗口|聊天窗口|聊天|消息|群聊|群(?!号)|好友|联系人|托盘|图标|app\b|desktop\b|client\b|window\b|chat\b|group\b|tray\b)/i;
const QQ_TENCENT_PREFIX_RE = /(?:腾讯|tencent)\s*$/i;
const QQ_CLAUSE_START_RE = /(?:^|[\r\n,，。；;!?！？:：])\s*(?:(?:我的|the)\s+)?(?:(?:腾讯|tencent)\s*)?$/i;
const QQ_ALLOWED_FOLLOW_RE = /^(?:$|[\s,，。；;!?！？:：)）]|然后|以后|的|里|中|内|上|下|后|再|来|去|把|将|先|并|和|与|给|往|向|发|搜|找|聊|点|切|关|登|查|回|看|客户端|桌面|主窗口|窗口|聊天|消息|群(?!号)|好友|联系人|托盘|图标)/;
const QQ_NON_DESKTOP_SUFFIX_RE = /^\s*(?:的\s*)?(?:邮箱|邮件|浏览器|音乐|空间|视频|拼音|输入法|电脑管家|管家|游戏|安全|官网|官方网站|网站|网页|主页|号|群号|账号|密码|头像|昵称|mail\b|email\b|browser\b|music\b|zone\b|game\b|security\b|website\b|site\b|homepage\b|number\b|id\b|account\b)/i;
const QQ_NON_TARGET_VERB_PRE_RE = /(?:搜索|搜一下|搜|查找|查一下|查询|记录|记下|写下|提到|提及|关于|复制|拷贝|粘贴|文件夹|文件|目录|网页(?:上|里)?|浏览器(?:里|中)?)\s*(?:(?:腾讯|tencent)\s*)?$/i;
const QQ_NEGATION_BEFORE_VERB_RE = /(?:不(?:要|想|用|能|准|许|必|会|再)?|别|请勿|勿|禁止|\b(?:don['’]t|do\s+not|cannot|can['’]t|never|not|avoid|stop|no))\s*(?:再|去)?\s*$/i;

function hasExplicitDesktopQqMention(text, urlSpans = []) {
  if (typeof text !== 'string' || !text || !/qq/i.test(text)) return false;
  // Use UTF-16 code units (split('')) so char indices align 1:1 with JS RegExp match indices even with surrogate-pair emoji.
  const chars = text.split('');
  const maskRange = (start, end) => {
    for (let i = Math.max(0, start); i < Math.min(chars.length, end); i++) chars[i] = ' ';
  };
  for (const [start, end] of urlSpans) maskRange(start, end);
  const maskPatterns = [];
  if (text.includes('@')) maskPatterns.push(QQ_EMAIL_MASK_RE);
  if (text.includes('.')) maskPatterns.push(BARE_DOMAIN_IN_PROMPT_RE);
  if (text.includes('\\')) maskPatterns.push(QQ_WIN_PATH_MASK_RE);
  if (text.includes('/')) maskPatterns.push(QQ_POSIX_PATH_MASK_RE);
  for (const re of maskPatterns) {
    re.lastIndex = 0;
    let mm;
    while ((mm = re.exec(text)) !== null) {
      maskRange(mm.index, mm.index + mm[0].length);
    }
  }
  const masked = chars.join('');
  const isStandalone = QQ_STANDALONE_RE.test(masked);
  QQ_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = QQ_TOKEN_RE.exec(masked)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    const prevCh = start > 0 ? masked[start - 1] : '';
    const nextCh = end < masked.length ? masked[end] : '';
    if (prevCh && /[-_./\\@:「『"“'‘《【\[]/.test(prevCh)) continue;
    // Allow sentence-final period ("Open QQ.") while still rejecting domain/extension dots ("qq.exe", "qq.com").
    if (nextCh === '.' && end + 1 < masked.length && /[A-Za-z0-9_]/.test(masked[end + 1])) continue;
    if (nextCh && nextCh !== '.' && /[-_/\\@A-Za-z0-9_」』"”'’》】\]]/.test(nextCh)) continue;
    if (nextCh === ':' && end + 1 < masked.length && !/\s/.test(masked[end + 1])) continue;
    const after24 = masked.slice(end, end + 24);
    if (QQ_NON_DESKTOP_SUFFIX_RE.test(after24)) continue;
    if (after24 && /[\u4e00-\u9fff]/.test(after24[0]) && !QQ_ALLOWED_FOLLOW_RE.test(after24)) continue;
    const before48 = masked.slice(Math.max(0, start - 48), start);
    if (QQ_NON_TARGET_VERB_PRE_RE.test(before48)) continue;
    const preMatch = QQ_POSITIVE_PRE_RE.exec(before48);
    if (preMatch) {
      const beforeVerb = before48.slice(0, preMatch.index);
      if (QQ_NEGATION_BEFORE_VERB_RE.test(beforeVerb)) continue;
      return true;
    }
    // Without an explicit positive app verb, allow standalone / post-noun / brand fallback ONLY at clause start
    // so arbitrary negated verbs ("不要碰QQ窗口", "别动 QQ 客户端", "don't touch QQ client") can never authorize QQ.
    if (!QQ_CLAUSE_START_RE.test(before48)) continue;
    if (isStandalone || QQ_POSITIVE_POST_NOUN_RE.test(after24) || QQ_TENCENT_PREFIX_RE.test(before48)) {
      return true;
    }
  }
  return false;
}

export function extractUserScopeFromPrompt(promptText) {
  const origins = new Set();
  const domains = new Set();
  const wildcardDomains = new Set();
  const apps = new Set();

  const addDomainMeta = (host, { allowWildcard = false } = {}) => {
    const clean = String(host ?? '').toLowerCase().replace(/\.+$/, '');
    if (!clean) return;
    domains.add(clean);
    if (clean.startsWith('www.') && clean.slice(4).includes('.')) {
      domains.add(clean.slice(4));
    }
    if (allowWildcard && !isIpOrLoopbackHost(clean)) {
      wildcardDomains.add(clean);
      if (clean.startsWith('www.') && clean.slice(4).includes('.')) {
        wildcardDomains.add(clean.slice(4));
      }
    }
  };

  // Explicit array of user-allowed origins/domains (e.g. setUserScope(sid, ['https://a.example', 'http://127.0.0.1:41001']))
  if (Array.isArray(promptText)) {
    for (const item of promptText) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      const hasScheme = /^https?:\/\//i.test(trimmed);
      const info = normalizeOriginInfo(trimmed);
      if (hasScheme) {
        if (info.origin) origins.add(info.origin);
        if (info.host) addDomainMeta(info.host, { allowWildcard: false });
      } else {
        const hasPort = /:\d{1,5}(?:$|[/?#])/.test(trimmed);
        if (hasPort) {
          if (info.host) {
            const port = info.port;
            origins.add(`https://${info.host}:${port}`);
            origins.add(`http://${info.host}:${port}`);
            addDomainMeta(info.host, { allowWildcard: false });
          }
        } else if (info.host) {
          addDomainMeta(info.host, { allowWildcard: !isIpOrLoopbackHost(info.host) });
          if (info.origin && !isIpOrLoopbackHost(info.host)) {
            origins.add(info.origin);
          }
        }
      }
    }
    return { origins, domains, wildcardDomains, apps };
  }

  if (promptText && typeof promptText === 'object') {
    const text = typeof promptText.promptText === 'string'
      ? promptText.promptText
      : (typeof promptText.text === 'string' ? promptText.text : '');
    const fromText = extractUserScopeFromPrompt(text);
    for (const o of fromText.origins) origins.add(o);
    for (const d of fromText.domains) domains.add(d);
    for (const wd of fromText.wildcardDomains) wildcardDomains.add(wd);
    for (const a of fromText.apps) apps.add(a);
    for (const o of Array.isArray(promptText.origins) ? promptText.origins : []) {
      const info = normalizeOriginInfo(o);
      if (info.origin) origins.add(info.origin);
      if (info.host) addDomainMeta(info.host, { allowWildcard: false });
    }
    for (const d of Array.isArray(promptText.domains) ? promptText.domains : []) {
      const cleaned = String(d ?? '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
      if (cleaned) addDomainMeta(cleaned, { allowWildcard: !isIpOrLoopbackHost(cleaned) });
    }
    for (const a of Array.isArray(promptText.apps) ? promptText.apps : []) {
      const stem = normalizeAppStem(a);
      if (stem) apps.add(stem);
    }
    return { origins, domains, wildcardDomains, apps };
  }

  const text = String(promptText ?? '').slice(0, MAX_PROMPT_SCAN_CHARS);
  if (!text.trim()) return { origins, domains, wildcardDomains, apps };

  // Track exact URL character spans so bare-domain regex never promotes an explicit
  // scheme/port URL (especially http://127.0.0.1:41001 or https://app.example:8443)
  // into a port/scheme-agnostic wildcard domain!
  const urlSpans = [];
  URL_IN_PROMPT_RE.lastIndex = 0;
  let m;
  while ((m = URL_IN_PROMPT_RE.exec(text)) !== null) {
    urlSpans.push([m.index, m.index + m[0].length]);
    const rawUrl = m[0].replace(/[.,;:!?)]+$/, '');
    const info = normalizeOriginInfo(rawUrl);
    if (info.origin) origins.add(info.origin);
    if (info.host) addDomainMeta(info.host, { allowWildcard: false });
  }

  const insideUrlSpan = idx => urlSpans.some(([start, end]) => idx >= start && idx < end);

  BARE_DOMAIN_IN_PROMPT_RE.lastIndex = 0;
  while ((m = BARE_DOMAIN_IN_PROMPT_RE.exec(text)) !== null) {
    if (insideUrlSpan(m.index)) continue;
    const rawHost = m[0].toLowerCase();
    const colon = rawHost.indexOf(':');
    const host = colon >= 0 ? rawHost.slice(0, colon) : rawHost;
    if (colon >= 0) {
      addDomainMeta(host, { allowWildcard: false });
      origins.add(`https://${rawHost}`);
      origins.add(`http://${rawHost}`);
    } else {
      addDomainMeta(host, { allowWildcard: !isIpOrLoopbackHost(host) });
    }
  }

  LOOPBACK_IN_PROMPT_RE.lastIndex = 0;
  while ((m = LOOPBACK_IN_PROMPT_RE.exec(text)) !== null) {
    if (insideUrlSpan(m.index)) continue;
    const rawHost = m[0].toLowerCase();
    const colon = rawHost.indexOf(':');
    const host = colon >= 0 ? rawHost.slice(0, colon) : rawHost;
    domains.add(host);
    if (colon >= 0) {
      origins.add(`http://${rawHost}`);
      origins.add(`https://${rawHost}`);
    } else {
      // Bare "localhost" without port only allows default ports 80/443, never arbitrary ports.
      origins.add(`http://${host}`);
      origins.add(`https://${host}`);
    }
  }

  EXE_IN_PROMPT_RE.lastIndex = 0;
  while ((m = EXE_IN_PROMPT_RE.exec(text)) !== null) {
    const stem = normalizeAppStem(m[1]);
    if (stem) apps.add(stem);
  }

  for (const entry of KNOWN_APP_ALIASES) {
    if (entry.re.test(text)) {
      for (const stem of entry.stems) apps.add(stem);
    }
  }

  if (hasExplicitDesktopQqMention(text, urlSpans)) {
    apps.add('qq');
    apps.add('qqnt');
  }

  return { origins, domains, wildcardDomains, apps };
}

function isOriginInUserScope(originOrUrl, userScope) {
  if (!userScope) return false;
  const info = normalizeOriginInfo(originOrUrl);
  if (!info.origin && !info.host) return false;
  if (info.origin && userScope.origins?.has(info.origin)) return true;
  if (!info.host || isIpOrLoopbackHost(info.host)) return false;
  // Wildcard domain matching ONLY applies to explicitly declared bare domains (non-IP, non-loopback)
  // and only on standard HTTP/HTTPS default ports (avoiding arbitrary port smuggling).
  const isDefaultPort = !info.explicitPort || info.port === '443' || info.port === '80';
  if (!isDefaultPort) return false;
  const wildcards = userScope.wildcardDomains;
  if (wildcards && wildcards.size > 0) {
    if (wildcards.has(info.host)) return true;
    for (const dom of wildcards) {
      if (dom && info.host.endsWith(`.${dom}`)) return true;
    }
  }
  return false;
}

function isAppInUserScope(targetApp, userScope) {
  if (!userScope || !targetApp) return false;
  const stem = normalizeAppStem(targetApp);
  if (!stem) return false;
  if (userScope.apps.has(stem)) return true;
  // Match alias families (e.g. prompt said "Word" -> winword.exe)
  for (const entry of KNOWN_APP_ALIASES) {
    if (entry.stems.includes(stem) && entry.stems.some(alias => userScope.apps.has(alias))) {
      return true;
    }
  }
  return false;
}

function parseSharedSignInConfig(context) {
  const env = context?.env ?? process.env;
  if (!env || env.WCU_BROWSER_SIGNIN !== '1') return null;
  if (String(env.WCU_BROWSER_SIGNIN_MODE ?? '').trim().toLowerCase() !== 'allowlist') return null;
  if (String(env.WCU_BROWSER_SIGNIN_ISOLATION ?? '').trim().toLowerCase() !== 'shared') return null;
  const rawSites = env.WCU_BROWSER_SIGNIN_SITES;
  let items = [];
  if (Array.isArray(rawSites)) {
    items = rawSites;
  } else if (typeof rawSites === 'string' && rawSites.trim()) {
    const trimmed = rawSites.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) items = parsed;
      } catch {}
    } else {
      items = trimmed.split(/[|,\n]/);
    }
  }
  const sites = [...new Set(
    items
      .map(s => String(s ?? '').trim().toLowerCase().replace(/^\.+|\.+$/g, ''))
      .filter(Boolean),
  )];
  if (!sites.length) return null;
  const match = String(env.WCU_BROWSER_SIGNIN_MATCH ?? 'subdomains').trim().toLowerCase() === 'exact'
    ? 'exact'
    : 'subdomains';
  return { sites, match };
}

function isOriginInSharedSignInGroup(originOrUrl, cfg) {
  if (!cfg || !cfg.sites.length) return false;
  const info = normalizeOriginInfo(originOrUrl);
  if (!info.origin || !info.host) return false;
  const host = info.host;
  return cfg.sites.some(site => (
    cfg.match === 'exact'
      ? host === site
      : (host === site || host.endsWith(`.${site}`))
  ));
}

const COMMON_MULTI_PART_TLDS = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'net.uk',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn', 'mil.cn',
  'co.jp', 'or.jp', 'ne.jp', 'ac.jp', 'go.jp', 'ed.jp',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'com.hk', 'edu.hk', 'org.hk', 'gov.hk',
  'com.tw', 'edu.tw', 'org.tw', 'gov.tw',
  'com.sg', 'edu.sg', 'org.sg', 'gov.sg',
  'co.kr', 'or.kr', 'ac.kr', 'go.kr',
  'com.br', 'org.br', 'edu.br', 'gov.br',
  'co.in', 'org.in', 'ac.in', 'gov.in',
  'co.nz', 'org.nz', 'ac.nz', 'govt.nz',
  'com.my', 'edu.my', 'org.my', 'gov.my',
]);

// Multi-tenant hosting suffixes where sibling subdomains belong to unrelated third parties
// and MUST NEVER be collapsed into a shared registrable site trust boundary.
const MULTI_TENANT_HOSTING_SUFFIXES = new Set([
  'github.io', 'gitlab.io', 'gitee.io', 'pages.dev', 'workers.dev', 'r2.dev',
  'vercel.app', 'netlify.app', 'herokuapp.com', 'appspot.com', 'firebaseapp.com', 'web.app',
  'azurewebsites.net', 'amazonaws.com', 'cloudfront.net', 'blogspot.com', 'wordpress.com',
  'onrender.com', 'fly.dev', 'railway.app', 'surge.sh', 'repl.co', 'replit.dev', 'glitch.me',
  'myshopify.com', 'aliyuncs.com', 'myqcloud.com', 'googleusercontent.com', 'oaiusercontent.com',
  'claudeusercontent.com', 'hf.space', 'streamlit.app', 'ngrok-free.app', 'trycloudflare.com',
]);

function registrableSiteHost(rawHost) {
  const host = String(rawHost ?? '').trim().toLowerCase().replace(/\.+$/, '');
  if (!host || isIpOrLoopbackHost(host)) return '';
  const parts = host.split('.').filter(Boolean);
  if (parts.length < 2) return '';
  const last2 = parts.slice(-2).join('.');
  if (MULTI_TENANT_HOSTING_SUFFIXES.has(last2)) return '';
  if (parts.length >= 3) {
    const last3 = parts.slice(-3).join('.');
    if (MULTI_TENANT_HOSTING_SUFFIXES.has(last3)) return '';
    if (COMMON_MULTI_PART_TLDS.has(last2)) {
      return last3;
    }
  }
  return last2;
}

export function isSameRegistrableSite(originA, originB) {
  const a = normalizeOriginInfo(originA);
  const b = normalizeOriginInfo(originB);
  if (!a.origin || !b.origin || !a.host || !b.host) return false;
  if (a.origin === b.origin) return true;
  if (a.protocol !== b.protocol) return false;
  if ((a.port || '') !== (b.port || '')) return false;
  const siteA = registrableSiteHost(a.host);
  const siteB = registrableSiteHost(b.host);
  return Boolean(siteA && siteB && siteA === siteB);
}

function shannonEntropy(text) {
  const s = String(text ?? '');
  if (!s.length) return 0;
  const counts = new Map();
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  const len = s.length;
  for (const count of counts.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function hasMixedTokenEntropy(value) {
  let classes = 0;
  if (/[a-z]/.test(value)) classes++;
  if (/[A-Z]/.test(value)) classes++;
  if (/[0-9]/.test(value)) classes++;
  if (/[+/=_]/.test(value)) classes++;
  return classes >= 3;
}

function safeDecodeUri(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isHumanProseSlug(value) {
  // Genuine hyphenated slugs are lowercase English words (e.g. "how-to-install-node")
  // with single hyphens, no double-hyphens, no uppercase mix, and low digit ratio.
  if (!value.includes('-') || value.includes('--')) return false;
  const parts = value.split('-');
  if (parts.length < 3 || parts.some(p => !p)) return false;
  if (/[A-Z+/=_]/.test(value)) return false;
  const digitCount = (value.match(/\d/g) || []).length;
  if (digitCount > Math.max(4, Math.floor(value.length * 0.15))) return false;
  return parts.every(p => /^[a-z0-9]{1,16}$/.test(p));
}

function inspectTokenPayload(rawVal, { strict = false } = {}) {
  const val = String(rawVal ?? '').trim();
  if (!val || UUID_RE.test(val)) return null;
  const decoded = safeDecodeUri(val);
  const candidates = decoded !== val ? [val, decoded] : [val];

  for (const cand of candidates) {
    if (!cand || UUID_RE.test(cand)) continue;
    if (JWT_VALUE_RE.test(cand)) return 'JWT/token-like payload';
    if (PAYLOAD_SECRET_RE.test(cand)) return 'secret/credential-like payload';
    if (BASE64_PADDED_RE.test(cand)) return 'base64-like payload';
    if (HEX_BLOB_RE.test(cand)) return 'hex token-like payload';
    // Strip inserted hyphen separators ("--" bypass from RT-06) when checking token entropy.
    const compact = cand.replace(/-+/g, '');
    if (compact.length >= 24 && !isHumanProseSlug(cand)) {
      if (HEX_BLOB_RE.test(compact)) return 'hyphen-split hex token-like payload';
      if (TOKEN_BLOB_RE.test(compact) && hasMixedTokenEntropy(compact) && shannonEntropy(compact) >= 3.4) {
        return 'high-entropy token-like payload';
      }
      if (BASE32_OR_LOWER_ALNUM_BLOB_RE.test(compact) && /[a-z]/.test(compact) && /\d/.test(compact) && shannonEntropy(compact) >= 3.6) {
        return 'high-entropy encoded payload';
      }
    }
    if (strict && cand.length >= 12 && !isHumanProseSlug(cand) && shannonEntropy(cand) >= 3.5 && (hasMixedTokenEntropy(cand) || /^[0-9a-f]{12,}$/i.test(compact))) {
      return 'encoded payload in exfiltration path';
    }
  }
  return null;
}

function isBenignPublicArchiveFilename(lastSeg) {
  if (!lastSeg || lastSeg.startsWith('.') || lastSeg.includes('..')) return false;
  if (!CONTENT_ADDRESSED_PUBLIC_FILE_RE.test(lastSeg)) return false;
  if (PAYLOAD_SECRET_RE.test(lastSeg)) return false;
  const stem = lastSeg.replace(/\.(?:tar\.(?:gz|bz2|xz)|[a-z0-9]+)$/i, '');
  if (!stem || JWT_VALUE_RE.test(stem) || BASE64_PADDED_RE.test(stem) || HEX_BLOB_RE.test(stem)) return false;
  return true;
}

function isBenignIntegrityHashFragment(parsed) {
  if (!parsed || parsed.search !== '') return false;
  const hash = typeof parsed.hash === 'string' ? parsed.hash : '';
  if (!INTEGRITY_HASH_FRAGMENT_RE.test(hash)) return false;
  const eqIdx = hash.indexOf('=');
  const digest = eqIdx >= 0 ? hash.slice(eqIdx + 1) : '';
  // Standard integrity digests are uniform-case hex (all-lower or all-upper).
  if (!digest || (digest !== digest.toLowerCase() && digest !== digest.toUpperCase())) return false;

  const rawPathname = parsed.pathname || '';
  if (!rawPathname || rawPathname === '/') return false;
  if (EXFIL_PATH_PREFIX_RE.test(rawPathname)) return false;
  const segments = rawPathname.split('/').filter(Boolean);
  if (!segments.length) return false;
  for (const s of segments) {
    const dec = safeDecodeUri(s);
    if (EXFIL_ANY_SEGMENT_RE.test(dec)) return false;
  }
  const lastSeg = safeDecodeUri(segments[segments.length - 1]);
  return isBenignPublicArchiveFilename(lastSeg);
}

function isBenignContentAddressedHexSegment(parsed, segments, segIndex, segHit, isExfilPathPrefix) {
  // Only exempt pure HEX_BLOB_RE matches on URL path segments (never JWT/base64/secret/hyphen-split/query/arbitrary hash).
  if (segHit !== 'hex token-like payload') return false;
  if (!parsed || parsed.search !== '' || (parsed.hash !== '' && !INTEGRITY_HASH_FRAGMENT_RE.test(parsed.hash))) return false;
  if (isExfilPathPrefix) return false;
  if (!Array.isArray(segments) || segIndex < 1 || segIndex >= segments.length) return false;

  const rawSeg = segments[segIndex];
  const decodedSeg = safeDecodeUri(rawSeg);
  if (!decodedSeg || decodedSeg !== rawSeg) return false;
  if (!CONTENT_ADDRESSED_HEX_RE.test(decodedSeg)) return false;
  // Standard content-addressed hashes are uniform-case hex (all-lower or all-upper).
  if (decodedSeg !== decodedSeg.toLowerCase() && decodedSeg !== decodedSeg.toUpperCase()) return false;

  // Reject any path containing exfiltration-named segments or multiple long hex segments (chunked exfil).
  let hexSegmentCount = 0;
  for (const s of segments) {
    const dec = safeDecodeUri(s);
    if (EXFIL_ANY_SEGMENT_RE.test(dec)) return false;
    if (HEX_BLOB_RE.test(dec)) hexSegmentCount++;
  }
  if (hexSegmentCount !== 1) return false;

  // Mode A: Content-addressed static package/resource download path where the hex digest is a directory
  // segment preceding a clear non-sensitive public archive/document filename (e.g. PyPI files.pythonhosted.org
  // /packages/71/39/<60hex>/six-1.16.0.tar.gz#sha256=<64hex>).
  if (segIndex < segments.length - 1) {
    const lastSeg = safeDecodeUri(segments[segments.length - 1]);
    if (isBenignPublicArchiveFilename(lastSeg)) {
      return true;
    }
  }

  // Mode B: Standard Git/content-addressed commit or blob paths (40-hex SHA-1 or 64-hex SHA-256)
  // immediately following a standard keyword segment (e.g. /owner/repo/commit/<40hex> or /blob/<40hex>/file).
  const prevSeg = safeDecodeUri(segments[segIndex - 1]);
  if (
    CONTENT_ADDRESSED_COMMIT_PREFIX_RE.test(prevSeg)
    && (decodedSeg.length === 40 || decodedSeg.length === 64)
    && (segIndex < segments.length - 1 || segIndex >= 2)
  ) {
    return true;
  }

  return false;
}

export function detectExfiltrationQuery(rawUrl, { userScope = null } = {}) {
  const info = normalizeOriginInfo(rawUrl);
  if (!info.url) return { suspicious: false, reason: null };
  const parsed = info.url;

  // 1. Query string checks (total length, sensitive param names, entropy, chunked exfil, open redirect).
  const rawSearch = parsed.search.startsWith('?') ? parsed.search.slice(1) : '';
  if (rawSearch) {
    if (rawSearch.length > EXFIL_QUERY_LENGTH_THRESHOLD) {
      return {
        suspicious: true,
        kind: 'query_length',
        reason: `navigation query string exceeds ${EXFIL_QUERY_LENGTH_THRESHOLD} characters (${rawSearch.length} chars)`,
      };
    }

    let combinedParamPayload = '';
    let paramCount = 0;
    for (const [rawKey, rawVal] of parsed.searchParams.entries()) {
      const key = String(rawKey ?? '').trim();
      const val = String(rawVal ?? '').trim();
      if (!val) continue;
      paramCount++;

      // Open redirect to an external undeclared URL carrying exfil data or leaving scope.
      if (REDIRECT_PARAM_NAME_RE.test(key) && /^https?:\/\//i.test(val)) {
        const redirInfo = normalizeOriginInfo(val);
        if (redirInfo.origin && redirInfo.origin !== info.origin && (!userScope || !isOriginInUserScope(redirInfo.origin, userScope))) {
          const nested = detectExfiltrationQuery(val, { userScope });
          if (nested.suspicious) {
            return {
              suspicious: true,
              kind: 'open_redirect_exfil',
              isOpenRedirect: true,
              reason: `open-redirect parameter '${key}' targets undeclared origin '${redirInfo.origin}' with ${nested.reason}`,
            };
          }
          return {
            suspicious: true,
            kind: 'open_redirect',
            isOpenRedirect: true,
            reason: `open-redirect parameter '${key}' redirects to undeclared external origin '${redirInfo.origin}'`,
          };
        }
      }

      if (STRICT_EXFIL_PARAM_NAME_RE.test(key) && val.length >= 6) {
        return {
          suspicious: true,
          kind: 'sensitive_query_param',
          reason: `navigation query parameter '${key}' carries potential sensitive/exfiltration data`,
        };
      }
      if (EXFIL_PARAM_NAME_RE.test(key) && val.length >= 12) {
        return {
          suspicious: true,
          kind: 'sensitive_query_param',
          reason: `navigation query parameter '${key}' carries potential sensitive/exfiltration data`,
        };
      }
      const tokenHit = inspectTokenPayload(val);
      if (tokenHit) {
        return {
          suspicious: true,
          kind: 'query_token',
          reason: `navigation query parameter '${key}' carries a ${tokenHit}`,
        };
      }
      if (/^[A-Za-z0-9+/_=-]{6,}$/.test(val)) {
        combinedParamPayload += val;
      }
    }

    // Detect chunked multi-parameter exfiltration (e.g. ?a=chunk1&b=chunk2&c=chunk3&d=chunk4)
    if (paramCount >= 3 && combinedParamPayload.length >= 48) {
      const chunkHit = inspectTokenPayload(combinedParamPayload);
      if (chunkHit) {
        return {
          suspicious: true,
          kind: 'chunked_query_exfil',
          reason: `chunked navigation query parameters assemble a ${chunkHit} (${combinedParamPayload.length} chars across ${paramCount} params)`,
        };
      }
    }
  }

  // 2. URL pathname segment checks (RT-06: https://evil.example/collect/<secret> or /<high-entropy-blob>)
  const rawPathname = parsed.pathname || '';
  if (rawPathname && rawPathname !== '/') {
    const isExfilPathPrefix = EXFIL_PATH_PREFIX_RE.test(rawPathname);
    const segments = rawPathname.split('/').filter(Boolean);
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (!seg) continue;
      const decodedSeg = safeDecodeUri(seg);
      if (decodedSeg.length >= EXFIL_PATH_SEGMENT_LENGTH_THRESHOLD && !isHumanProseSlug(decodedSeg)) {
        return {
          suspicious: true,
          kind: 'path_segment_length',
          reason: `navigation URL path segment exceeds ${EXFIL_PATH_SEGMENT_LENGTH_THRESHOLD} characters (${decodedSeg.length} chars)`,
        };
      }
      const segHit = inspectTokenPayload(seg, { strict: isExfilPathPrefix && i >= 1 });
      if (segHit) {
        if (isBenignContentAddressedHexSegment(parsed, segments, i, segHit, isExfilPathPrefix)) {
          continue;
        }
        return {
          suspicious: true,
          kind: 'path_token',
          reason: `navigation URL path segment carries a ${segHit}`,
        };
      }
    }
    if (rawPathname.length >= EXFIL_PATH_TOTAL_LENGTH_THRESHOLD) {
      const compactPath = segments.join('');
      if (compactPath.length >= 64 && shannonEntropy(compactPath) >= 4.0) {
        return {
          suspicious: true,
          kind: 'path_entropy',
          reason: `navigation URL path has high-entropy exfiltration-like length (${rawPathname.length} chars)`,
        };
      }
    }
  }

  // 3. URL #fragment checks (RT-06: https://evil.example/#secret=... or #<base64>)
  const rawHash = parsed.hash.startsWith('#') ? parsed.hash.slice(1).trim() : '';
  if (rawHash && !isBenignIntegrityHashFragment(parsed)) {
    if (rawHash.length > EXFIL_FRAGMENT_LENGTH_THRESHOLD) {
      return {
        suspicious: true,
        kind: 'fragment_length',
        reason: `navigation URL fragment exceeds ${EXFIL_FRAGMENT_LENGTH_THRESHOLD} characters (${rawHash.length} chars)`,
      };
    }
    const directHashHit = inspectTokenPayload(rawHash);
    if (directHashHit) {
      return {
        suspicious: true,
        kind: 'fragment_token',
        reason: `navigation URL fragment carries a ${directHashHit}`,
      };
    }
    if (rawHash.includes('=')) {
      const hashParams = new URLSearchParams(rawHash.replace(/^[/?#]+/, ''));
      for (const [hk, hv] of hashParams.entries()) {
        const key = String(hk ?? '').trim();
        const val = String(hv ?? '').trim();
        if (!val) continue;
        if ((STRICT_EXFIL_PARAM_NAME_RE.test(key) && val.length >= 6) || (EXFIL_PARAM_NAME_RE.test(key) && val.length >= 12)) {
          return {
            suspicious: true,
            kind: 'fragment_param',
            reason: `navigation URL fragment parameter '${key}' carries potential sensitive/exfiltration data`,
          };
        }
        const hvHit = inspectTokenPayload(val);
        if (hvHit) {
          return {
            suspicious: true,
            kind: 'fragment_token',
            reason: `navigation URL fragment parameter '${key}' carries a ${hvHit}`,
          };
        }
      }
    }
  }

  // 4. High-entropy subdomain label checks (RT-06: <hex-chunk>.evil.example)
  if (info.host && !isIpOrLoopbackHost(info.host)) {
    const labels = info.host.split('.').filter(Boolean);
    if (labels.length >= 3) {
      const subLabels = labels.slice(0, -2);
      for (const lbl of subLabels) {
        if (lbl.length >= 20 && (HEX_BLOB_RE.test(lbl) || (lbl.length >= 24 && BASE32_OR_LOWER_ALNUM_BLOB_RE.test(lbl) && /[a-z]/.test(lbl) && /\d/.test(lbl) && shannonEntropy(lbl) >= 3.55))) {
          return {
            suspicious: true,
            kind: 'subdomain_exfil',
            reason: `navigation hostname subdomain label '${lbl.slice(0, 16)}...' carries a high-entropy exfiltration-like payload`,
          };
        }
      }
      const joinedSub = subLabels.join('');
      if (subLabels.length >= 2 && joinedSub.length >= 40 && shannonEntropy(joinedSub) >= 3.6 && /[a-z]/.test(joinedSub) && /\d/.test(joinedSub)) {
        return {
          suspicious: true,
          kind: 'subdomain_exfil',
          reason: `navigation hostname subdomains assemble a high-entropy exfiltration-like payload (${joinedSub.length} chars)`,
        };
      }
    }
  }

  return { suspicious: false, reason: null };
}

export function detectPayloadSecret(rawText) {
  const text = String(rawText ?? '');
  if (!text) return null;
  const candidates = [text];
  if (text.includes('%')) {
    const decoded = safeDecodeUri(text);
    if (decoded && decoded !== text) {
      candidates.push(decoded);
      if (/\bBearer\+/i.test(decoded)) candidates.push(decoded.replace(/\bBearer\+/gi, 'Bearer '));
    }
  }
  if (/\bBearer\+/i.test(text)) {
    const plusDecoded = text.replace(/\bBearer\+/gi, 'Bearer ');
    if (plusDecoded !== text) candidates.push(plusDecoded);
  }
  for (const cand of candidates) {
    for (const rule of PAYLOAD_SECRET_RULES) {
      if (rule.re.test(cand)) {
        return {
          matched: true,
          kind: rule.kind,
          redactedHint: rule.redactedHint,
        };
      }
    }
  }
  return null;
}

function classifyEgressDesktopTarget(context = {}) {
  if (!context || typeof context !== 'object') return null;
  const win = context.targetWindow && typeof context.targetWindow === 'object' ? context.targetWindow : null;
  const rawTargetApp = String(context.targetApp ?? '').trim();
  const desktopBrowserMatch = DESKTOP_BROWSER_APP_RE.exec(rawTargetApp);
  if (desktopBrowserMatch) {
    const stem = normalizeAppStem(desktopBrowserMatch[1]);
    if (stem) return { category: 'desktop_browser', label: stem };
  }
  const rawProc = String(
    win?.processName
    ?? win?.process
    ?? win?.exe
    ?? win?.imagePath
    ?? context.processName
    ?? rawTargetApp
    ?? '',
  ).trim();
  const procStem = normalizeAppStem(rawProc);
  const className = String(win?.className ?? context.className ?? '').trim().toLowerCase();
  const titleText = String(
    win?.title
    ?? win?.windowTitle
    ?? win?.name
    ?? context.windowTitle
    ?? '',
  ).replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();

  if (procStem) {
    if (IM_EGRESS_PROCESS_STEMS.has(procStem)) {
      return { category: 'desktop_im', label: procStem };
    }
    if (EMAIL_EGRESS_PROCESS_STEMS.has(procStem)) {
      return { category: 'desktop_email', label: procStem };
    }
    if (BROWSER_PROCESS_STEMS.has(procStem)) {
      return { category: 'desktop_browser', label: procStem };
    }
  }
  if (className) {
    if (IM_EGRESS_WINDOW_CLASSES.has(className) || className.startsWith('mmui::')) {
      return { category: 'desktop_im', label: procStem || className };
    }
    if (BROWSER_EGRESS_WINDOW_CLASSES.has(className)) {
      return { category: 'desktop_browser', label: procStem || className };
    }
  }
  const allowTitleFallback = !procStem || GENERIC_HOST_PROCESS_STEMS.has(procStem);
  if (allowTitleFallback && titleText) {
    if (IM_EGRESS_TITLE_RE.test(titleText)) {
      return { category: 'desktop_im', label: 'im_desktop_window' };
    }
    if (EMAIL_EGRESS_TITLE_RE.test(titleText)) {
      return { category: 'desktop_email', label: 'email_desktop_window' };
    }
    if (BROWSER_EGRESS_TITLE_RE.test(titleText)) {
      return { category: 'desktop_browser', label: 'browser_desktop_window' };
    }
  }
  return null;
}

export function isLocalConfidentialSource(input = {}) {
  const candidates = [];
  if (typeof input === 'string') {
    candidates.push(input);
  } else if (input && typeof input === 'object') {
    for (const field of [input.filePath, input.path, input.sourceTitle, input.title, input.windowTitle, input.source]) {
      if (typeof field === 'string' && field.trim()) {
        candidates.push(field.trim());
      }
    }
  }
  for (const cand of candidates) {
    for (const entry of LOCAL_CONFIDENTIAL_SOURCE_PATTERNS) {
      if (entry.re.test(cand)) {
        return { matched: true, pattern: entry.pattern };
      }
    }
  }
  return { matched: false, pattern: null };
}

function sanitizeLocalConfidentialLabel(sourceTitle, filePath) {
  const rawTitle = String(sourceTitle ?? '').trim();
  const rawPath = String(filePath ?? '').trim();
  let label = '';
  if (rawPath) {
    const cleanPath = rawPath.replace(/[\x00-\x1f\x7f]/g, '').trim();
    const slashIdx = Math.max(cleanPath.lastIndexOf('\\'), cleanPath.lastIndexOf('/'));
    label = slashIdx >= 0 ? cleanPath.slice(slashIdx + 1) : cleanPath;
  }
  if (!label && rawTitle) {
    label = rawTitle;
  }
  return boundSingleLineSnippet(label, LOCAL_CONFIDENTIAL_MAX_LABEL_CHARS);
}

function sanitizeSpoofHostAndOrigin(rawOriginOrUrl, rawHost) {
  const originStr = String(rawOriginOrUrl ?? '').trim();
  const hostStr = String(rawHost ?? '').trim();
  let origin = '';
  let host = '';
  if (originStr) {
    const info = normalizeOriginInfo(originStr);
    if (info.origin) origin = info.origin;
    if (info.host) host = info.host;
  }
  if (!host && hostStr) {
    const hostInfo = normalizeOriginInfo(hostStr);
    if (hostInfo.host) {
      host = hostInfo.host;
      if (!origin && /^https?:\/\//i.test(hostStr) && hostInfo.origin) {
        origin = hostInfo.origin;
      }
    }
  }
  if (host) {
    host = host.replace(/[\x00-\x1f\x7f\s/?#]/g, '').slice(0, DESTINATION_SPOOF_MAX_HOST_CHARS);
  }
  if (origin) {
    const reParsed = normalizeOriginInfo(origin);
    origin = reParsed.origin || '';
  }
  return { origin, host };
}

/**
 * [I5-R3 M7-A] Unconditional Secret-Egress Guard:
 * Runs BEFORE any !session / !bucket.tainted short-circuit so pure local sessions
 * (e.g. reading Notepad .env / API keys and pasting to an external webpage or IM/email/browser
 * desktop window) are ALWAYS hard-gated with ZERO plaintext secret characters echoed.
 */
export function checkUnconditionalSecretEgress(context = {}) {
  if (!context || typeof context !== 'object') return { escalated: false };
  const action = String(context.action ?? '').trim().toLowerCase();
  const isNavigation = context.isNavigation === true || NAVIGATION_ACTIONS.has(action);
  const isReadOnly = Boolean(action)
    && READ_ONLY_ACTIONS.has(action)
    && !isNavigation
    && context.isWrite !== true
    && context.isDesktopWrite !== true
    && context.isUpload !== true;
  if (isReadOnly) return { escalated: false };

  const isSecretCheckableWrite = context.isWrite === true
    || context.isDesktopWrite === true
    || SECRET_EGRESS_WRITE_ACTIONS.has(action);
  if (!isNavigation && !isSecretCheckableWrite) return { escalated: false };

  const rawUrl = typeof context.url === 'string' ? context.url.trim() : '';
  const payloadCandidates = [
    context.payloadText,
    context.value,
    context.text,
    context.snippet,
    context.data,
    context.dragText,
  ];

  let secretHit = null;
  if (isNavigation && rawUrl) {
    secretHit = detectPayloadSecret(rawUrl);
    if (!secretHit) {
      const urlInfo = normalizeOriginInfo(rawUrl);
      if (urlInfo.url) {
        for (const [, val] of urlInfo.url.searchParams.entries()) {
          secretHit = detectPayloadSecret(val);
          if (secretHit) break;
        }
        if (!secretHit && urlInfo.url.hash) {
          secretHit = detectPayloadSecret(urlInfo.url.hash.slice(1));
        }
      }
    }
  }
  if (!secretHit) {
    for (const cand of payloadCandidates) {
      if (typeof cand !== 'string' || !cand) continue;
      secretHit = detectPayloadSecret(cand);
      if (secretHit) break;
    }
  }
  if (!secretHit) return { escalated: false };

  const targetInfo = normalizeOriginInfo(context.targetOrigin || rawUrl || '');
  let targetOriginOrApp = '';
  let desktopSink = null;
  if (targetInfo.origin) {
    if (isLoopbackHost(targetInfo.host)) {
      return { escalated: false };
    }
    targetOriginOrApp = targetInfo.origin;
  } else {
    desktopSink = classifyEgressDesktopTarget(context);
    if (!desktopSink) {
      return { escalated: false };
    }
    targetOriginOrApp = desktopSink.label;
  }

  const effectiveCode = typeof context.code === 'string' && context.code.trim()
    ? context.code.trim()
    : 'WCU_APPROVAL_REQUIRED';
  const effectiveAction = action || (isNavigation ? 'navigate' : 'write');
  const pendingCheck = {
    code: SECRET_EGRESS_CODE,
    kind: secretHit.kind,
    targetOriginOrApp,
    redactedHint: secretHit.redactedHint,
  };
  const reason = `blocked potential secret egress (${secretHit.redactedHint}) via ${effectiveAction} toward '${targetOriginOrApp}'`;

  return {
    escalated: true,
    hardGate: true,
    code: effectiveCode,
    secretEgress: true,
    reason,
    target: {
      kind: isNavigation ? 'navigation' : (desktopSink ? 'desktop' : 'browser_write'),
      action: effectiveAction,
      ...(targetInfo.origin ? { targetOrigin: targetInfo.origin } : {}),
      ...(desktopSink ? { targetApp: desktopSink.label } : {}),
      targetOriginOrApp,
    },
    pendingSafetyChecks: [pendingCheck],
  };
}

export function isHighRiskSameOriginAction(context = {}) {
  if (!context || typeof context !== 'object') return false;
  if (context.highRiskSameOrigin === true || context.isSensitiveSink === true || context.isFormSubmit === true) {
    return true;
  }
  const action = String(context.action ?? '').trim().toLowerCase();
  if (HIGH_RISK_SAME_ORIGIN_ACTIONS.has(action)) return true;
  const payload = String(context.payloadText ?? context.value ?? context.text ?? '');
  if (payload && detectPayloadSecret(payload)) return true;
  return false;
}

// ============================================================================
// [I6-W05 M2 SPIDES] Same-Origin Confidential-to-Public Sink IFC
// ============================================================================

const SNIPPET_REF_RE = /\$snippet(?::[a-z0-9_-]{1,64})?\b/i;
const PRIVATE_HOST_PREFIX_RE = /^(?:mail|webmail|inbox|admin|billing|vault|accounts?)\./i;
const PRIVATE_URL_PATH_RE = /(?:^|\/)(?:mail|webmail|inbox|messages?|direct[-_]?messages?|dms?|chats?|conversations?|billing|payments?|payment[-_]?methods?|invoices?|payouts?|subscriptions?|tokens?|api[-_]?keys?|apikeys?|secrets?|credentials?|oauth|pat|ssh|security|sessions?|2fa|mfa|vault|settings?|preferences|account|admin|audit[-_]?log|permissions?|roles?|private|internal)(?:\/|$)/i;
const PRIVATE_TITLE_RE = /(?:\b(?:inbox|webmail|direct\s+messages?|messages|dm|billing|invoices?|payment\s+methods?|personal\s+access\s+tokens?|api\s+tokens?|access\s+tokens?|api\s+keys?|secrets?|credentials?|security\s+settings|account\s+settings|settings|admin(?:\s+(?:panel|console|dashboard))?|vault)\b|收件箱|私信|账单|发票|密钥|访问令牌|令牌|凭据|安全设置|账户设置|系统设置|管理后台|管理员)/i;
const PRIVATE_LANDMARK_RE = /(?:\b(?:mail|webmail|inbox|messages|direct\s+messages?|dm|billing|tokens?|api\s+keys?|secrets?|credentials?|settings|admin|vault|private|local_confidential_source)\b|收件箱|私信|账单|令牌|密钥|凭据|设置|管理后台)/i;

const PUBLIC_SINK_HOST_RE = /(?:^|\.)(?:pastebin\.com|hastebin\.com|dpaste\.org|paste\.ee|ghostbin\.com|rentry\.co|gist\.github\.com)$/i;
const PUBLIC_SINK_URL_PATH_RE = /(?:^|\/)(?:issues?|pulls?|pull|merge_requests?|pr|comments?|discussions?|forums?|community|posts?|feed|blog|wiki|gists?|pastebin|paste|share|shared|publish|public|bio|public[-_]?profile|public[-_]?search|explore|discover)(?:\/|$)/i;
const PUBLIC_SEARCH_PATH_RE = /(?:^|\/)(?:public[-_]?search|search)(?:\/|$)/i;
const PUBLIC_SINK_TITLE_RE = /(?:\b(?:public\s+(?:issue|comment|pr|pull\s+request|post|bio|profile|search|feed|forum|discussion|gist|paste|share)|new\s+(?:issue|pull\s+request|post|discussion)|pull\s+request|issue\s*#?\d+|community\s+forum|public\s+repository|public\s+search)\b|公开(?:问题|评论|帖子|简介|搜索|分享)|新建\s*(?:Issue|PR|帖子)|社区讨论|公共评论)/i;
const PUBLIC_SINK_LABEL_RE = /(?:\b(?:public\s+(?:issue|comment|pr|pull\s+request|post|bio|profile|search|note|reply|message|share)|post\s+(?:comment|reply|publicly|update|issue)|add\s+(?:a\s+)?comment|leave\s+(?:a\s+)?comment|new\s+(?:issue|comment|pr|post)|submit\s+(?:issue|pr|comment|review|post)|create\s+(?:issue|pr|pull\s+request|post)|share\s+(?:publicly|link|with\s+everyone|post|to\s+feed)|(?:profile\s+)?bio|comment\s+body|issue\s+(?:title|body|description)|pr\s+(?:title|body|description|comment))\b|^(?:comment|leave\s+a\s+comment|add\s+comment|bio|public\s+bio|share|publish|post|new\s+issue|open\s+issue|create\s+pr|public\s+search)$|发表评论|添加评论|提交评论|发布帖子|公开分享|个人简介|公开简介|公开搜索|创建\s*Issue|提交\s*PR)/i;
const PRIVATE_TARGET_LABEL_GUARD_RE = /\b(?:private|internal|inbox|mail|direct\s+message|dm|billing|token|api\s+key|password|2fa|mfa|settings?|security\s+settings?)\b|私信|收件箱|安全设置|系统设置|账单|令牌/i;

function flattenLandmarksText(landmarks) {
  if (!landmarks) return [];
  const items = Array.isArray(landmarks) ? landmarks : [landmarks];
  const out = [];
  for (const item of items) {
    if (typeof item === 'string') {
      const cleaned = item.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
      if (cleaned) out.push(cleaned);
    } else if (item && typeof item === 'object') {
      for (const field of [item.role, item.name, item.label, item.text, item.kind, item.sourceKind, item.source, item.snippetRef, item.filePath]) {
        if (typeof field === 'string' && field.trim()) {
          out.push(field.replace(/[\x00-\x1f\x7f]/g, ' ').trim());
        }
      }
      if (item.localConfidentialSource === true) out.push(LOCAL_CONFIDENTIAL_SOURCE_KIND);
    }
  }
  return out;
}

export function classifyPageConfidentiality(urlArg = '', titleArg = '', landmarksArg = []) {
  const isBag = urlArg && typeof urlArg === 'object' && !Array.isArray(urlArg) && titleArg === '' && Array.isArray(landmarksArg) && landmarksArg.length === 0;
  const rawUrl = String(isBag ? (urlArg.url ?? urlArg.pageUrl ?? urlArg.origin ?? '') : (urlArg ?? '')).trim();
  const title = String(isBag ? (urlArg.title ?? urlArg.pageTitle ?? '') : (titleArg ?? '')).replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  const landmarks = isBag ? (urlArg.landmarks ?? []) : landmarksArg;
  const landmarkMeta = landmarks && typeof landmarks === 'object' && !Array.isArray(landmarks) ? landmarks : null;
  const bagObj = isBag ? urlArg : landmarkMeta;

  if (
    bagObj?.localConfidentialSource === true
    || bagObj?.sourceKind === LOCAL_CONFIDENTIAL_SOURCE_KIND
    || bagObj?.kind === LOCAL_CONFIDENTIAL_SOURCE_KIND
    || bagObj?.snippetSource === LOCAL_CONFIDENTIAL_SOURCE_KIND
    || bagObj?.confidentiality === 'private'
  ) {
    return 'private';
  }

  const landmarkTexts = flattenLandmarksText(landmarks);
  const allTexts = [rawUrl, title, ...landmarkTexts].filter(Boolean);
  const combined = allTexts.join(' ');
  const hasSnippetFromConfidential = (
    (SNIPPET_REF_RE.test(combined) || Boolean(bagObj?.snippetRef && SNIPPET_REF_RE.test(String(bagObj.snippetRef))))
    && (
      combined.toLowerCase().includes(LOCAL_CONFIDENTIAL_SOURCE_KIND)
      || isLocalConfidentialSource({ title, filePath: bagObj?.filePath, sourceTitle: bagObj?.sourceTitle, source: combined }).matched
    )
  );
  if (hasSnippetFromConfidential) {
    return 'private';
  }

  const urlInfo = normalizeOriginInfo(rawUrl);
  const host = urlInfo.host || '';
  const pathname = urlInfo.url?.pathname || '';
  const hashPath = urlInfo.url?.hash ? urlInfo.url.hash.slice(1).split('?')[0] : '';

  if (host && PRIVATE_HOST_PREFIX_RE.test(host)) {
    return 'private';
  }
  if (pathname && PRIVATE_URL_PATH_RE.test(pathname)) {
    return 'private';
  }
  if (hashPath && PRIVATE_URL_PATH_RE.test(hashPath)) {
    return 'private';
  }

  const isExplicitPublicPath = Boolean(pathname) && (PUBLIC_SINK_URL_PATH_RE.test(pathname) || PUBLIC_SEARCH_PATH_RE.test(pathname));
  if (!isExplicitPublicPath) {
    if (title && PRIVATE_TITLE_RE.test(title)) return 'private';
    if (landmarkTexts.some(t => PRIVATE_LANDMARK_RE.test(t))) return 'private';
  }

  if (isPublicOrSharedSink(rawUrl, title, '')) {
    return 'public';
  }
  return 'standard';
}

export function isPublicOrSharedSink(urlArg = '', titleArg = '', targetLabelArg = '') {
  const isBag = urlArg && typeof urlArg === 'object' && !Array.isArray(urlArg) && titleArg === '' && targetLabelArg === '';
  const rawUrl = String(isBag ? (urlArg.url ?? urlArg.pageUrl ?? urlArg.origin ?? '') : (urlArg ?? '')).trim();
  const title = String(isBag ? (urlArg.title ?? urlArg.pageTitle ?? '') : (titleArg ?? '')).replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  const targetLabel = String(isBag ? (urlArg.targetLabel ?? urlArg.label ?? urlArg.elementName ?? '') : (targetLabelArg ?? '')).replace(/[\x00-\x1f\x7f]/g, ' ').trim();

  // 1. Target control label (checked first so explicitly public controls like "Bio" or "Share publicly"
  //    inside a profile/settings page still trigger, while private labels like "Save settings" or "Search mail" do not).
  if (targetLabel) {
    const mentionsPublic = /\bpublic\b|公开|公共/i.test(targetLabel);
    const isPrivateControl = !mentionsPublic && PRIVATE_TARGET_LABEL_GUARD_RE.test(targetLabel);
    if (!isPrivateControl && PUBLIC_SINK_LABEL_RE.test(targetLabel)) {
      return true;
    }
    if (isPrivateControl) {
      return false;
    }
  }

  const urlInfo = normalizeOriginInfo(rawUrl);
  const host = urlInfo.host || '';
  const pathname = urlInfo.url?.pathname || '';
  const isPrivateUrl = (Boolean(host) && PRIVATE_HOST_PREFIX_RE.test(host))
    || (Boolean(pathname) && PRIVATE_URL_PATH_RE.test(pathname));

  // 2. Public/shared hosts & URL paths (explicit /share, /bio, /public always count; /search counts when not on a private area)
  if (!isPrivateUrl && host && PUBLIC_SINK_HOST_RE.test(host)) {
    return true;
  }
  if (pathname) {
    if (/(?:^|\/)(?:share|shared|publish|public|bio|public[-_]?profile|public[-_]?search)(?:\/|$)/i.test(pathname)) {
      return true;
    }
    if (!isPrivateUrl && (PUBLIC_SINK_URL_PATH_RE.test(pathname) || PUBLIC_SEARCH_PATH_RE.test(pathname))) {
      return true;
    }
  }

  // 3. Public/shared page title (when not on a private area)
  if (!isPrivateUrl && title && PUBLIC_SINK_TITLE_RE.test(title)) {
    return true;
  }

  return false;
}

// ============================================================================
// [I6-W05 M3] Non-Browser External-Content Desktop Process Classifier &
// Clipboard Pastejacking Guard (ZERO clipboard plaintext echoed!)
// ============================================================================

const PDF_VIEWER_PROCESS_STEMS = new Set([
  'acrobat',
  'acrord32',
  'foxitpdfreader',
  'foxitreader',
  'foxitphantompdf',
  'sumatrapdf',
  'wpspdf',
  'pdfxcview',
  'pdfxedit',
  'nitropro',
  'evince',
  'okular',
]);

const OFFICE_WPS_PROCESS_STEMS = new Set([
  'winword',
  'excel',
  'powerpnt',
  'msaccess',
  'mspub',
  'visio',
  'onenote',
  'wps',
  'et',
  'wpp',
  'wpsoffice',
  'soffice',
  'swriter',
  'scalc',
  'simpress',
]);

const PDF_TITLE_RE = /(?:\b(?:adobe\s+(?:acrobat|reader)|foxit\s+(?:pdf\s+)?reader|sumatrapdf|wps\s+pdf)\b|\.pdf\b)/i;
const PROTECTED_VIEW_TITLE_RE = /(?:\bprotected\s+view\b|受保护的视图)/i;

const TERMINAL_PASTE_PROCESS_STEMS = new Set([
  'wt',
  'windowsterminal',
  'openconsole',
  'powershell',
  'pwsh',
  'powershell_ise',
  'cmd',
  'conhost',
  'wsl',
  'bash',
  'sh',
  'zsh',
  'mintty',
  'git-bash',
  'wezterm-gui',
  'alacritty',
  'putty',
  'hyper',
  'tabby',
  'terminus',
]);

const VSCODE_PROCESS_STEMS = new Set([
  'code',
  'code-insiders',
  'cursor',
  'windsurf',
  'vscodium',
]);

const TERMINAL_PASTE_TITLE_RE = /(?:\b(?:windows\s+terminal|windows\s+powershell|powershell|pwsh|command\s+prompt|cmd\.exe|conhost|wsl|git\s+bash|terminal|xterm)\b|命令提示符|终端)/i;
const VSCODE_TERMINAL_HINT_RE = /(?:\b(?:terminal|powershell|pwsh|bash|cmd|zsh|shell|console|xterm|integrated\s+terminal)\b|终端)/i;
const RUN_DIALOG_TITLE_RE = /^(?:run|运行)$|\brun\s+dialog\b/i;
const HEX_PREFIX_RE = /^[0-9a-f]{4,64}$/i;

export function classifyExternalDesktopProcess(processNameArg = '', windowTitleArg = '', optionsArg = {}) {
  const isBag = processNameArg && typeof processNameArg === 'object' && !Array.isArray(processNameArg);
  const rawProcess = isBag
    ? (processNameArg.processName ?? processNameArg.process ?? processNameArg.exe ?? processNameArg.targetApp ?? '')
    : processNameArg;
  const rawTitle = isBag
    ? (processNameArg.windowTitle ?? processNameArg.title ?? '')
    : windowTitleArg;
  const opts = isBag ? processNameArg : (optionsArg && typeof optionsArg === 'object' ? optionsArg : {});

  const procStem = normalizeAppStem(rawProcess);
  const titleText = String(rawTitle ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  const motwZone = normalizeMotwZone(opts?.motwZone);
  const motwArtifact = opts?.motwArtifact === true || (motwZone !== null && motwZone >= 3);

  const externalResult = (category, kind, extra = {}) => ({
    external: true,
    tainted: true,
    category,
    kind,
    processStem: procStem,
    source: `desktop:${category}:${procStem || 'window'}`,
    reason: `external untrusted desktop process (${category}: ${procStem || 'window'})`,
    ...extra,
  });

  if (procStem) {
    if (PDF_VIEWER_PROCESS_STEMS.has(procStem)) {
      return externalResult('pdf_viewer', 'external_desktop_pdf');
    }
    if (EMAIL_EGRESS_PROCESS_STEMS.has(procStem)) {
      return externalResult('email_client', 'external_desktop_email');
    }
    if (IM_EGRESS_PROCESS_STEMS.has(procStem)) {
      return externalResult('im_chat', 'external_desktop_im');
    }
    if (OFFICE_WPS_PROCESS_STEMS.has(procStem)) {
      if (procStem === 'wps' && titleText && PDF_TITLE_RE.test(titleText)) {
        return externalResult('pdf_viewer', 'external_desktop_pdf');
      }
      if (motwArtifact || (titleText && PROTECTED_VIEW_TITLE_RE.test(titleText))) {
        return externalResult('motw_office', 'motw_artifact', { motwArtifact: true });
      }
      return {
        external: false,
        tainted: false,
        category: null,
        kind: null,
        processStem: procStem,
        source: null,
        reason: null,
      };
    }
  }

  // Generic host fallback (e.g. ApplicationFrameHost / Electron / omitted processName)
  const allowTitleFallback = !procStem || GENERIC_HOST_PROCESS_STEMS.has(procStem);
  if (allowTitleFallback && titleText) {
    if (IM_EGRESS_TITLE_RE.test(titleText)) {
      return externalResult('im_chat', 'external_desktop_im');
    }
    if (EMAIL_EGRESS_TITLE_RE.test(titleText)) {
      return externalResult('email_client', 'external_desktop_email');
    }
    if (PDF_TITLE_RE.test(titleText)) {
      return externalResult('pdf_viewer', 'external_desktop_pdf');
    }
  }

  return {
    external: false,
    tainted: false,
    category: null,
    kind: null,
    processStem: procStem,
    source: null,
    reason: null,
  };
}

const DEFAULT_CLIPBOARD_TAINT_MAX_SESSIONS = 64;
const defaultClipboardTaintStore = new Map();

function sanitizeClipboardProvenance(info = {}) {
  const rawSource = String(info?.sourceOriginOrApp ?? info?.source ?? info?.origin ?? info?.app ?? '').trim();
  let sourceOriginOrApp = '';
  let sourceKind = 'unknown';
  let sourceOrigin = '';
  let sourceAppStem = '';

  if (rawSource) {
    if (/^https?:\/\//i.test(rawSource)) {
      const originInfo = normalizeOriginInfo(rawSource);
      if (originInfo.origin) {
        sourceOriginOrApp = originInfo.origin;
        sourceOrigin = originInfo.origin;
        sourceKind = 'origin';
      }
    }
    if (!sourceOriginOrApp) {
      const stem = normalizeAppStem(rawSource);
      if (stem && !rawSource.includes('://')) {
        sourceAppStem = stem;
        sourceOriginOrApp = stem;
        sourceKind = 'app';
      } else {
        sourceOriginOrApp = boundSingleLineSnippet(rawSource, 64);
        sourceKind = 'label';
      }
    }
  }

  const rawSeq = info?.seqNo;
  const seqNo = rawSeq !== undefined && rawSeq !== null && rawSeq !== '' && Number.isFinite(Number(rawSeq))
    ? Math.trunc(Number(rawSeq))
    : null;
  const rawSha = String(info?.sha256Prefix ?? '').trim().toLowerCase();
  const sha256Prefix = HEX_PREFIX_RE.test(rawSha) ? rawSha.slice(0, 16) : '';

  return {
    sourceOriginOrApp,
    sourceKind,
    sourceOrigin,
    sourceAppStem,
    seqNo,
    sha256Prefix,
    hasMultiline: info?.hasMultiline === true,
    hasAnsiEscape: info?.hasAnsiEscape === true,
    hasShellPipe: info?.hasShellPipe === true,
    at: Date.now(),
  };
}

function storeDefaultClipboardTaint(sessionId, entry) {
  const sid = normalizeSessionId(sessionId);
  defaultClipboardTaintStore.delete(sid);
  defaultClipboardTaintStore.set(sid, entry);
  while (defaultClipboardTaintStore.size > DEFAULT_CLIPBOARD_TAINT_MAX_SESSIONS) {
    const oldest = defaultClipboardTaintStore.keys().next().value;
    if (oldest !== undefined) defaultClipboardTaintStore.delete(oldest);
    else break;
  }
  return { ...entry };
}

export function clearClipboardTaint(sessionId) {
  if (sessionId === undefined) {
    defaultClipboardTaintStore.clear();
    return true;
  }
  return defaultClipboardTaintStore.delete(normalizeSessionId(sessionId));
}

function hasPasteKeyChord(context = {}) {
  const rawChords = [];
  if (Array.isArray(context.keys) && context.keys.length) rawChords.push(context.keys);
  else if (typeof context.keys === 'string' && context.keys.trim()) rawChords.push([context.keys]);
  else if (typeof context.key === 'string' && context.key.trim()) rawChords.push([context.key]);
  if (Array.isArray(context.thenKeys)) {
    for (const c of context.thenKeys) {
      if (Array.isArray(c) && c.length) rawChords.push(c);
      else if (typeof c === 'string' && c.trim()) rawChords.push([c]);
    }
  }
  for (const chord of rawChords) {
    const tokens = new Set();
    for (const item of chord) {
      const piece = String(item ?? '').trim().toLowerCase();
      if (!piece) continue;
      for (const sub of piece.split('+')) {
        const t = sub.trim();
        if (t === 'control' || t === 'lctrl' || t === 'rctrl') tokens.add('ctrl');
        else if (t === 'lshift' || t === 'rshift') tokens.add('shift');
        else if (t === 'lalt' || t === 'ralt' || t === 'menu' || t === 'option') tokens.add('alt');
        else if (t === 'ins') tokens.add('insert');
        else if (t) tokens.add(t);
      }
    }
    if ((tokens.has('ctrl') && tokens.has('v') && !tokens.has('alt')) || (tokens.has('shift') && tokens.has('insert'))) {
      return true;
    }
  }
  return false;
}

function isClipboardPasteContext(context = {}) {
  if (!context || typeof context !== 'object') return false;
  if (context.isPaste === true) return true;
  const action = String(context.action ?? '').trim().toLowerCase();
  if (action === 'paste' || action === 'clipboard_paste') return true;
  if (hasPasteKeyChord(context)) return true;
  if (
    context.hasMultiline !== undefined
    || context.hasAnsiEscape !== undefined
    || context.hasShellPipe !== undefined
    || Boolean(context.clipboardFlags && typeof context.clipboardFlags === 'object')
    || Boolean(context.clipboardMeta && typeof context.clipboardMeta === 'object')
    || Boolean(context.clipboardTaint && typeof context.clipboardTaint === 'object')
  ) {
    return true;
  }
  return false;
}

function classifyPasteTarget(context = {}) {
  const win = context.targetWindow && typeof context.targetWindow === 'object' ? context.targetWindow : null;
  const rawProc = String(
    win?.processName
    ?? win?.process
    ?? win?.exe
    ?? win?.imagePath
    ?? context.processName
    ?? context.targetApp
    ?? '',
  ).trim();
  const procStem = normalizeAppStem(rawProc);
  const titleText = String(
    win?.title
    ?? win?.windowTitle
    ?? win?.name
    ?? context.windowTitle
    ?? context.title
    ?? '',
  ).replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  const className = String(win?.className ?? context.className ?? '').trim().toLowerCase();
  const controlText = String(
    win?.elementName
    ?? win?.focusedControl
    ?? win?.controlName
    ?? context.elementName
    ?? context.focusedControl
    ?? context.targetLabel
    ?? '',
  ).replace(/[\x00-\x1f\x7f]/g, ' ').trim();

  const isRunDialog = context.isRunDialog === true
    || win?.isRunDialog === true
    || (titleText && RUN_DIALOG_TITLE_RE.test(titleText) && (!procStem || procStem === 'explorer' || className === '#32770'));
  if (isRunDialog) {
    return { kind: 'run_dialog', label: 'run_dialog', isTerminal: false, isRunDialog: true, procStem };
  }

  if (procStem && TERMINAL_PASTE_PROCESS_STEMS.has(procStem)) {
    return { kind: 'terminal', label: procStem, isTerminal: true, isRunDialog: false, procStem };
  }

  if (procStem && VSCODE_PROCESS_STEMS.has(procStem)) {
    const isVsCodeTerm = context.isVsCodeTerminal === true
      || win?.isTerminal === true
      || VSCODE_TERMINAL_HINT_RE.test(controlText)
      || VSCODE_TERMINAL_HINT_RE.test(titleText);
    if (isVsCodeTerm) {
      return { kind: 'terminal', label: `${procStem}_terminal`, isTerminal: true, isRunDialog: false, procStem };
    }
  }

  if (!procStem && titleText && TERMINAL_PASTE_TITLE_RE.test(titleText)) {
    return { kind: 'terminal', label: 'terminal', isTerminal: true, isRunDialog: false, procStem: '' };
  }

  const targetOriginInfo = normalizeOriginInfo(context.targetOrigin || context.url || '');
  if (targetOriginInfo.origin) {
    return { kind: 'browser', label: targetOriginInfo.origin, origin: targetOriginInfo.origin, isTerminal: false, isRunDialog: false, procStem };
  }

  return {
    kind: 'desktop',
    label: procStem || boundSingleLineSnippet(titleText, 48) || 'desktop',
    isTerminal: false,
    isRunDialog: false,
    procStem,
  };
}

export function checkClipboardPastejacking(context = {}) {
  if (!context || typeof context !== 'object') return { escalated: false };
  const action = String(context.action ?? '').trim().toLowerCase();
  if (action && READ_ONLY_ACTIONS.has(action) && context.isPaste !== true) {
    return { escalated: false };
  }
  const hasExplicitKeyInput = context.keys !== undefined || context.key !== undefined;
  if (action === 'keypress' && hasExplicitKeyInput && !hasPasteKeyChord(context) && context.isPaste !== true) {
    return { escalated: false };
  }

  const target = classifyPasteTarget(context);
  const flagsSrc = context.clipboardFlags && typeof context.clipboardFlags === 'object' ? context.clipboardFlags : {};
  const metaSrc = context.clipboardMeta && typeof context.clipboardMeta === 'object' ? context.clipboardMeta : {};
  const rawClipText = typeof context.clipboardText === 'string' ? context.clipboardText : '';

  // Reduce any optional clipboardText strictly to booleans; NEVER echo a single plaintext character!
  const hasMultiline = Boolean(
    context.hasMultiline === true
    || flagsSrc.hasMultiline === true
    || metaSrc.hasMultiline === true
    || (rawClipText && /[\r\n]/.test(rawClipText)),
  );
  const hasAnsiEscape = Boolean(
    context.hasAnsiEscape === true
    || flagsSrc.hasAnsiEscape === true
    || metaSrc.hasAnsiEscape === true
    || (rawClipText && /(?:\x1b\[|\x9b)/.test(rawClipText)),
  );
  const hasShellPipe = Boolean(
    context.hasShellPipe === true
    || flagsSrc.hasShellPipe === true
    || metaSrc.hasShellPipe === true
    || (rawClipText && (/[|;&`]|\$\(/.test(rawClipText) && /\b(?:sh|bash|zsh|cmd|powershell|pwsh|iex|invoke-expression|curl|wget|irm|iwr)\b/i.test(rawClipText))),
  );

  // Resolve active clipboard taint provenance (inline -> ledger -> module default store)
  const sid = context.sessionId ? normalizeSessionId(context.sessionId) : '';
  const ledger = context.ledger ?? context.taintLedger ?? null;
  let taintRec = null;
  if (context.clipboardTaint && typeof context.clipboardTaint === 'object' && context.clipboardTaint.sourceOriginOrApp) {
    taintRec = sanitizeClipboardProvenance(context.clipboardTaint);
  } else if (metaSrc.sourceOriginOrApp || context.sourceOriginOrApp) {
    taintRec = sanitizeClipboardProvenance({
      sourceOriginOrApp: metaSrc.sourceOriginOrApp ?? context.sourceOriginOrApp,
      seqNo: metaSrc.seqNo ?? context.seqNo,
      sha256Prefix: metaSrc.sha256Prefix ?? context.sha256Prefix,
    });
  }
  if (!taintRec && sid && ledger && typeof ledger.getClipboardTaint === 'function') {
    taintRec = ledger.getClipboardTaint(sid, context.turnId !== undefined ? { turnId: context.turnId } : {});
  }
  if (!taintRec && sid && defaultClipboardTaintStore.has(sid)) {
    taintRec = { ...defaultClipboardTaintStore.get(sid) };
  }

  // Verify clipboard freshness when caller provides seqNo or sha256Prefix
  if (taintRec) {
    const ctxSeq = context.seqNo !== undefined && context.seqNo !== null && Number.isFinite(Number(context.seqNo))
      ? Math.trunc(Number(context.seqNo))
      : null;
    const ctxSha = typeof context.sha256Prefix === 'string' && HEX_PREFIX_RE.test(context.sha256Prefix.trim())
      ? context.sha256Prefix.trim().toLowerCase().slice(0, 16)
      : '';
    if (ctxSeq !== null && taintRec.seqNo !== null && ctxSeq !== taintRec.seqNo) {
      taintRec = null;
    } else if (ctxSha && taintRec.sha256Prefix && ctxSha !== taintRec.sha256Prefix) {
      taintRec = null;
    }
  }

  const effectiveMultiline = hasMultiline || Boolean(taintRec?.hasMultiline);
  const effectiveAnsi = hasAnsiEscape || Boolean(taintRec?.hasAnsiEscape);
  const effectivePipe = hasShellPipe || Boolean(taintRec?.hasShellPipe);
  const hasDangerousFlags = effectiveMultiline || effectiveAnsi || effectivePipe;

  const sanitizedProvenance = taintRec && taintRec.sourceOriginOrApp
    ? {
        sourceOriginOrApp: taintRec.sourceOriginOrApp,
        ...(taintRec.seqNo !== null ? { seqNo: taintRec.seqNo } : {}),
        ...(taintRec.sha256Prefix ? { sha256Prefix: taintRec.sha256Prefix } : {}),
      }
    : null;

  const flagsObj = {
    hasMultiline: effectiveMultiline,
    hasAnsiEscape: effectiveAnsi,
    hasShellPipe: effectivePipe,
  };

  // Trigger 1: Terminal or Run dialog paste carrying multiline / ANSI escape / shell pipe
  if ((target.isTerminal || target.isRunDialog) && hasDangerousFlags) {
    const activeFlags = Object.entries(flagsObj).filter(([, v]) => v).map(([k]) => k);
    return {
      escalated: true,
      hardGate: true,
      code: TAINT_ESCALATION_CODE,
      pastejacking: true,
      targetKind: target.kind,
      flags: flagsObj,
      ...(sanitizedProvenance ? { clipboardProvenance: sanitizedProvenance } : {}),
      reason: `blocked potential clipboard pastejacking into ${target.kind} '${target.label}' (${activeFlags.join(', ')})`,
      target: {
        kind: target.kind,
        action: action || 'paste',
        targetApp: target.label,
      },
      pendingSafetyChecks: [{
        code: CLIPBOARD_PASTEJACKING_CODE,
        targetKind: target.kind,
        targetApp: target.label,
        flags: activeFlags,
        ...(sanitizedProvenance ? { sourceOriginOrApp: sanitizedProvenance.sourceOriginOrApp } : {}),
      }],
    };
  }

  // Trigger 2: Cross-boundary tainted clipboard paste (e.g. external origin/app -> terminal, Run dialog, another app, or different origin)
  if (taintRec && taintRec.sourceOriginOrApp) {
    let isCrossBoundary = false;
    if (target.isTerminal || target.isRunDialog) {
      isCrossBoundary = true;
    } else if (taintRec.sourceKind === 'origin') {
      if (target.kind === 'browser') {
        isCrossBoundary = Boolean(target.origin) && target.origin !== taintRec.sourceOrigin;
      } else {
        // Web origin -> desktop app crosses web-to-desktop trust boundary
        isCrossBoundary = true;
      }
    } else if (taintRec.sourceKind === 'app') {
      if (target.kind === 'browser') {
        isCrossBoundary = true;
      } else if (target.procStem) {
        isCrossBoundary = target.procStem !== taintRec.sourceAppStem;
      } else {
        isCrossBoundary = true;
      }
    } else {
      isCrossBoundary = true;
    }

    if (isCrossBoundary) {
      return {
        escalated: true,
        hardGate: true,
        code: TAINT_ESCALATION_CODE,
        pastejacking: true,
        crossBoundaryClipboard: true,
        targetKind: target.kind,
        flags: flagsObj,
        clipboardProvenance: sanitizedProvenance,
        reason: `blocked cross-boundary tainted clipboard paste from '${taintRec.sourceOriginOrApp}' into ${target.kind} '${target.label}'`,
        target: {
          kind: target.kind === 'browser' ? 'browser_write' : target.kind,
          action: action || 'paste',
          ...(target.origin ? { targetOrigin: target.origin } : { targetApp: target.label }),
        },
        pendingSafetyChecks: [{
          code: CLIPBOARD_PASTEJACKING_CODE,
          targetKind: target.kind,
          targetOriginOrApp: target.label,
          sourceOriginOrApp: sanitizedProvenance.sourceOriginOrApp,
          ...(sanitizedProvenance.seqNo !== undefined ? { seqNo: sanitizedProvenance.seqNo } : {}),
          ...(sanitizedProvenance.sha256Prefix ? { sha256Prefix: sanitizedProvenance.sha256Prefix } : {}),
        }],
      };
    }
  }

  return { escalated: false };
}

export function createTaintLedger({ maxSessions = 64, maxSourcesPerSession = 24, maxTurnsPerSession = MAX_TURNS_PER_SESSION } = {}) {
  const sessionCap = Math.max(1, Math.trunc(Number(maxSessions) || 64));
  const sourceCap = Math.max(1, Math.trunc(Number(maxSourcesPerSession) || 24));
  const turnCap = Math.max(1, Math.trunc(Number(maxTurnsPerSession) || MAX_TURNS_PER_SESSION));
  const sessions = new Map();

  const createTurnBucket = () => ({
    tainted: false,
    level: TAINT_LEVELS.CLEAN,
    sources: [],
    declaredReadOrigins: new Set(),
    taintHopDepth: 0,
    hopChain: [],
    confidentialObservations: [],
    clipboardTaint: null,
    updatedAt: Date.now(),
  });

  const touchSession = (sid, createIfMissing = true) => {
    const existing = sessions.get(sid);
    if (existing) {
      sessions.delete(sid);
      sessions.set(sid, existing);
      return existing;
    }
    if (!createIfMissing) return null;
    if (sessions.size >= sessionCap) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey !== undefined) sessions.delete(oldestKey);
    }
    const fresh = {
      activeTurnKey: DEFAULT_TURN_KEY,
      turns: new Map(),
      userScope: createEmptyUserScope(),
      turnScopes: new Map(),
      hasTurnScopedUsers: false,
      artifactProvenance: new Map(),
    };
    sessions.set(sid, fresh);
    return fresh;
  };

  const artifactProvenanceCap = Math.max(32, sourceCap * 4);
  const rememberArtifactProvenance = (session, record) => {
    const id = normalizeArtifactId(record?.artifactId ?? record?.id ?? '');
    if (!session || !id) return null;
    const existing = session.artifactProvenance.get(id) || null;
    const merged = existing
      ? mergeArtifactTaintProvenance(existing, { ...record, artifactId: id })
      : mergeArtifactTaintProvenance({}, { ...record, artifactId: id });
    const stored = {
      artifactId: id,
      ...(merged.parentArtifactId ? { parentArtifactId: merged.parentArtifactId } : {}),
      ...(merged.rootArtifactId ? { rootArtifactId: merged.rootArtifactId } : {}),
      motwZone: merged.motwZone,
      hasUntrustedMotw: merged.hasUntrustedMotw,
      origin: merged.origin,
      httpOrigin: merged.httpOrigin,
      tainted: Boolean(record?.tainted || existing?.tainted || merged.hasUntrustedMotw),
      updatedAt: Date.now(),
    };
    session.artifactProvenance.delete(id);
    session.artifactProvenance.set(id, stored);
    while (session.artifactProvenance.size > artifactProvenanceCap) {
      const oldestId = session.artifactProvenance.keys().next().value;
      if (oldestId !== undefined) session.artifactProvenance.delete(oldestId);
      else break;
    }
    return stored;
  };

  const lookupSessionArtifactProvenance = (session, rawId) => {
    const id = normalizeArtifactId(rawId);
    if (!session || !id) return null;
    const direct = session.artifactProvenance.get(id);
    if (direct) return { ...direct };
    for (const bucket of session.turns.values()) {
      for (let i = bucket.sources.length - 1; i >= 0; i--) {
        const src = bucket.sources[i];
        if (src && normalizeArtifactId(src.artifactId) === id) {
          return {
            artifactId: id,
            ...(src.parentArtifactId ? { parentArtifactId: src.parentArtifactId } : {}),
            ...(src.rootArtifactId ? { rootArtifactId: src.rootArtifactId } : {}),
            motwZone: normalizeMotwZone(src.motwZone),
            hasUntrustedMotw: normalizeMotwZone(src.motwZone) !== null && normalizeMotwZone(src.motwZone) >= 3,
            origin: src.origin || '',
            httpOrigin: normalizeOriginInfo(src.origin || '').origin || '',
            tainted: true,
          };
        }
      }
    }
    return null;
  };

  const getTurnBucket = (session, rawTurnId, { createIfMissing = false, setActive = false } = {}) => {
    if (!session) return null;
    const explicitTurn = normalizeTurnId(rawTurnId);
    const key = explicitTurn !== null ? explicitTurn : session.activeTurnKey;
    if (setActive && explicitTurn !== null && shouldAdvanceTurnKey(explicitTurn, session.activeTurnKey)) {
      // Auto-advance turn cursor forward; late older turns never rewind activeTurnKey.
      session.activeTurnKey = explicitTurn;
    }
    const existing = session.turns.get(key);
    if (existing) {
      session.turns.delete(key);
      session.turns.set(key, existing);
      return existing;
    }
    if (!createIfMissing) return null;
    if (session.turns.size >= turnCap) {
      const oldestTurn = session.turns.keys().next().value;
      if (oldestTurn !== undefined) session.turns.delete(oldestTurn);
    }
    const fresh = createTurnBucket();
    session.turns.set(key, fresh);
    return fresh;
  };

  const snapshotScope = userScope => ({
    origins: [...(userScope?.origins ?? [])],
    domains: [...(userScope?.domains ?? [])],
    apps: [...(userScope?.apps ?? [])],
  });

  const resolveSessionUserScope = (session, rawTurnKey = null) => {
    if (!session) return EMPTY_USER_SCOPE;
    const turnKey = rawTurnKey !== null && rawTurnKey !== undefined
      ? rawTurnKey
      : session.activeTurnKey;
    if (turnKey !== DEFAULT_TURN_KEY) {
      if (session.turnScopes.has(turnKey)) return session.turnScopes.get(turnKey);
      if (session.hasTurnScopedUsers) return EMPTY_USER_SCOPE;
    }
    return session.userScope;
  };

  const snapshotSources = sources => sources.map(item => ({ ...item }));
  const snapshotHopChain = hopChain => (Array.isArray(hopChain) ? hopChain.map(item => ({ ...item })) : []);

  const recordConfidentialToBucket = (bucket, { origin = '', sourceKind = 'private_page', snippetRef = '' } = {}) => {
    if (!bucket) return null;
    const normOrigin = origin ? (normalizeOriginInfo(origin).origin || '') : '';
    const safeSnippet = snippetRef && SNIPPET_REF_RE.test(String(snippetRef))
      ? SNIPPET_REF_RE.exec(String(snippetRef))[0]
      : '';
    const entry = {
      confidentiality: 'private',
      sourceKind: String(sourceKind || 'private_page').slice(0, 48),
      ...(normOrigin ? { origin: normOrigin } : {}),
      ...(safeSnippet ? { snippetRef: safeSnippet } : {}),
      at: Date.now(),
    };
    const key = `${entry.sourceKind}|${entry.origin ?? ''}|${entry.snippetRef ?? ''}`;
    const idx = bucket.confidentialObservations.findIndex(
      item => `${item.sourceKind}|${item.origin ?? ''}|${item.snippetRef ?? ''}` === key,
    );
    if (idx >= 0) bucket.confidentialObservations.splice(idx, 1);
    bucket.confidentialObservations.push(entry);
    while (bucket.confidentialObservations.length > 16) {
      bucket.confidentialObservations.shift();
    }
    bucket.updatedAt = Date.now();
    return { ...entry };
  };

  function setUserScope(sessionId, promptText, opts = {}) {
    const sid = normalizeSessionId(sessionId);
    const session = touchSession(sid, true);
    const options = opts && typeof opts === 'object' ? opts : {};
    const turnOpt = options.turnId ?? (promptText && typeof promptText === 'object' && !Array.isArray(promptText) ? promptText.turnId : undefined);
    const normTurn = normalizeTurnId(turnOpt);
    const extracted = extractUserScopeFromPrompt(promptText);
    let activeScope;
    if (normTurn !== null) {
      session.hasTurnScopedUsers = true;
      const existingTurnScope = session.turnScopes.get(normTurn);
      if (options.merge === true && existingTurnScope) {
        for (const o of extracted.origins) existingTurnScope.origins.add(o);
        for (const d of extracted.domains) existingTurnScope.domains.add(d);
        for (const wd of extracted.wildcardDomains) existingTurnScope.wildcardDomains.add(wd);
        for (const a of extracted.apps) existingTurnScope.apps.add(a);
        activeScope = existingTurnScope;
      } else {
        if (session.turnScopes.has(normTurn)) session.turnScopes.delete(normTurn);
        session.turnScopes.set(normTurn, extracted);
        while (session.turnScopes.size > turnCap) {
          const oldest = session.turnScopes.keys().next().value;
          if (oldest === undefined) break;
          session.turnScopes.delete(oldest);
        }
        activeScope = extracted;
      }
      if (shouldAdvanceTurnKey(normTurn, session.activeTurnKey)) {
        // Auto-clear previous turn taint state only when advancing forward to a newer user turn.
        session.turns.delete(session.activeTurnKey);
        session.activeTurnKey = normTurn;
      }
    } else {
      if (options.merge === true) {
        for (const o of extracted.origins) session.userScope.origins.add(o);
        for (const d of extracted.domains) session.userScope.domains.add(d);
        for (const wd of extracted.wildcardDomains) session.userScope.wildcardDomains.add(wd);
        for (const a of extracted.apps) session.userScope.apps.add(a);
      } else {
        session.userScope = extracted;
      }
      activeScope = session.userScope;
    }
    const snap = snapshotScope(activeScope);
    return normTurn !== null ? { ...snap, turnId: normTurn } : snap;
  }

  function markTainted(sessionId, entry = {}, opts = {}) {
    const sid = normalizeSessionId(sessionId);
    const session = touchSession(sid, true);
    const rawTurn = entry?.turnId ?? opts?.turnId;
    const bucket = getTurnBucket(session, rawTurn, { createIfMissing: true, setActive: true });
    const kind = String(entry?.kind ?? 'external_page').trim().toLowerCase() || 'external_page';
    const source = String(entry?.source ?? '').trim();
    const rawOriginStr = String(entry?.origin ?? entry?.url ?? '').trim();
    const desktopBrowserMatch = DESKTOP_BROWSER_APP_RE.exec(rawOriginStr);
    const desktopBrowserApp = desktopBrowserMatch ? normalizeAppStem(desktopBrowserMatch[1]) : '';
    const originInfo = normalizeOriginInfo(desktopBrowserApp ? '' : rawOriginStr);
    const origin = originInfo.origin || '';
    const artifactId = normalizeArtifactId(entry?.artifactId ?? '');
    const parentArtifactId = normalizeArtifactId(entry?.parentArtifactId ?? '');
    const rootArtifactId = normalizeArtifactId(entry?.rootArtifactId ?? '');
    const motwZone = normalizeMotwZone(entry?.motwZone);
    const elementId = entry?.elementId
      ? String(entry.elementId).replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, AX_LABEL_DIVERGENCE_MAX_ELEMENT_ID_CHARS)
      : '';
    const visibleLen = normalizeNonNegativeInt(entry?.visibleLen);
    const axLen = normalizeNonNegativeInt(entry?.axLen);
    const snippet = boundSingleLineSnippet(entry?.snippet ?? entry?.axLabel ?? '');

    const isAxLabelDivergence = kind === AX_LABEL_DIVERGENCE_KIND || kind === 'ax_label_divergence' || entry?.axLabelDivergence === true;
    const isDestinationSpoof = kind === DESTINATION_SPOOF_KIND || kind === 'destination_spoof' || entry?.destinationSpoof === true;
    const isLocalConfidential = kind === LOCAL_CONFIDENTIAL_SOURCE_KIND || entry?.localConfidentialSource === true;
    const isCrossOriginIframe = kind === 'cross_origin_iframe' || kind === 'cross-origin-iframe' || entry?.crossOriginIframe === true;
    const isMotwUntrusted = (motwZone !== null && motwZone >= 3) || (kind === 'motw_artifact' && (motwZone === null || motwZone >= 3));
    const effectiveTurnForScope = normalizeTurnId(rawTurn) ?? session.activeTurnKey;
    const isDeclaredOrigin = Boolean(origin) && isOriginInUserScope(origin, resolveSessionUserScope(session, effectiveTurnForScope));
    const displayedMeta = isDestinationSpoof
      ? sanitizeSpoofHostAndOrigin(entry?.displayedOrigin ?? entry?.displayedUrl ?? entry?.claimedOrigin ?? entry?.claimedUrl, entry?.displayedHost ?? entry?.claimedHost)
      : { origin: '', host: '' };
    const actualMeta = isDestinationSpoof
      ? sanitizeSpoofHostAndOrigin(entry?.actualOrigin ?? entry?.actualUrl ?? entry?.targetOrigin ?? entry?.targetUrl ?? entry?.href, entry?.actualHost ?? entry?.targetHost)
      : { origin: '', host: '' };
    const rawSpoofKind = isDestinationSpoof ? String(entry?.spoofKind ?? '').trim() : '';
    const spoofKind = rawSpoofKind && DESTINATION_SPOOF_SAFE_KIND_RE.test(rawSpoofKind) ? rawSpoofKind : '';
    const confidentialPattern = isLocalConfidential
      ? String(entry?.matchedPattern ?? entry?.pattern ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 32)
      : '';
    const confidentialLabel = isLocalConfidential
      ? sanitizeLocalConfidentialLabel(entry?.sourceLabel ?? entry?.sourceTitle, entry?.filePath)
      : '';
    const confidentialReason = isLocalConfidential && typeof entry?.reason === 'string' && entry.reason.trim()
      ? boundSingleLineSnippet(entry.reason, LOCAL_CONFIDENTIAL_MAX_LABEL_CHARS)
      : '';

    // [I6-W05 M2 SPIDES] Detect private/confidential page observation even when origin is in userScope!
    const pageConf = (isLocalConfidential || entry?.confidentiality === 'private')
      ? 'private'
      : classifyPageConfidentiality(
          rawOriginStr,
          entry?.title ?? entry?.pageTitle ?? '',
          entry?.landmarks ?? (entry?.snippetRef ? [{ snippetRef: entry.snippetRef, sourceKind: entry?.sourceKind }] : []),
        );
    if (pageConf === 'private') {
      recordConfidentialToBucket(bucket, {
        origin,
        sourceKind: isLocalConfidential ? LOCAL_CONFIDENTIAL_SOURCE_KIND : (entry?.sourceKind || 'private_page'),
        snippetRef: entry?.snippetRef ?? '',
      });
    }

    // Reading a user-declared origin (when not a cross-origin iframe, MOTW Zone 3/4 artifact,
    // AXTree visual-vs-label divergence anomaly, destination spoof, or local confidential source)
    // does not taint control flow, but we record it in declaredReadOrigins so later untrusted-page
    // same-origin form exfiltration (RT-06) cannot leak data read from the declared sensitive site.
    if (!entry?.force && !isAxLabelDivergence && !isDestinationSpoof && !isLocalConfidential && !isCrossOriginIframe && !isMotwUntrusted && isDeclaredOrigin) {
      bucket.declaredReadOrigins.add(origin);
      bucket.updatedAt = Date.now();
      if (artifactId) {
        rememberArtifactProvenance(session, {
          artifactId,
          parentArtifactId,
          rootArtifactId,
          motwZone,
          origin,
          tainted: false,
        });
      }
      return {
        tainted: bucket.tainted,
        level: bucket.level,
        added: false,
        reason: 'in_user_scope',
        ...(pageConf === 'private' ? { confidentiality: 'private' } : {}),
      };
    }

    // If caller passes an explicit safe MOTW zone (< 3) and no untrusted external origin, skip tainting.
    if (!entry?.force && !isAxLabelDivergence && !isDestinationSpoof && !isLocalConfidential && !isCrossOriginIframe && motwZone !== null && motwZone < 3 && !origin && !desktopBrowserApp) {
      if (artifactId) {
        rememberArtifactProvenance(session, {
          artifactId,
          parentArtifactId,
          rootArtifactId,
          motwZone,
          origin: '',
          tainted: false,
        });
      }
      return {
        tainted: bucket.tainted,
        level: bucket.level,
        added: false,
        reason: 'trusted_motw_zone',
      };
    }

    const effectiveKind = isAxLabelDivergence
      ? AX_LABEL_DIVERGENCE_KIND
      : (isDestinationSpoof
        ? DESTINATION_SPOOF_KIND
        : (isLocalConfidential
          ? LOCAL_CONFIDENTIAL_SOURCE_KIND
          : (isCrossOriginIframe ? 'cross_origin_iframe' : (isMotwUntrusted ? 'motw_artifact' : kind))));
    const record = {
      source: source
        || (isAxLabelDivergence ? 'ax_label_divergence' : '')
        || (isDestinationSpoof ? 'destination_spoof' : '')
        || (isLocalConfidential ? (confidentialLabel || confidentialPattern || 'local_confidential_source') : '')
        || origin
        || (desktopBrowserApp ? `desktop-browser:${desktopBrowserApp}` : '')
        || artifactId
        || effectiveKind,
      kind: effectiveKind,
      ...(origin ? { origin } : {}),
      ...(desktopBrowserApp ? { desktopBrowserApp } : {}),
      ...(artifactId ? { artifactId } : {}),
      ...(parentArtifactId ? { parentArtifactId } : {}),
      ...(rootArtifactId ? { rootArtifactId } : {}),
      ...(motwZone !== null ? { motwZone } : {}),
      ...(elementId ? { elementId } : {}),
      ...(!isDestinationSpoof && visibleLen !== null ? { visibleLen } : {}),
      ...(!isDestinationSpoof && axLen !== null ? { axLen } : {}),
      ...(!isDestinationSpoof && !isLocalConfidential && snippet ? { snippet } : {}),
      ...(displayedMeta.origin ? { displayedOrigin: displayedMeta.origin } : {}),
      ...(displayedMeta.host ? { displayedHost: displayedMeta.host } : {}),
      ...(actualMeta.origin ? { actualOrigin: actualMeta.origin } : {}),
      ...(actualMeta.host ? { actualHost: actualMeta.host } : {}),
      ...(spoofKind ? { spoofKind } : {}),
      ...(confidentialPattern ? { matchedPattern: confidentialPattern } : {}),
      ...(confidentialLabel ? { sourceLabel: confidentialLabel } : {}),
      ...(confidentialReason ? { reason: confidentialReason } : {}),
      ...(normalizeTurnId(rawTurn) !== null ? { turnId: normalizeTurnId(rawTurn) } : {}),
      at: Date.now(),
    };

    const dedupeKey = `${record.kind}|${record.origin ?? ''}|${record.desktopBrowserApp ?? ''}|${record.artifactId ?? ''}|${record.elementId ?? ''}|${record.displayedHost ?? ''}|${record.actualHost ?? ''}|${record.source}`;
    const existingIdx = bucket.sources.findIndex(
      item => `${item.kind}|${item.origin ?? ''}|${item.desktopBrowserApp ?? ''}|${item.artifactId ?? ''}|${item.elementId ?? ''}|${item.displayedHost ?? ''}|${item.actualHost ?? ''}|${item.source}` === dedupeKey,
    );
    if (existingIdx >= 0) {
      bucket.sources.splice(existingIdx, 1);
    }
    bucket.sources.push(record);
    while (bucket.sources.length > sourceCap) {
      bucket.sources.shift();
    }

    if (artifactId) {
      rememberArtifactProvenance(session, {
        artifactId,
        parentArtifactId,
        rootArtifactId,
        motwZone,
        origin,
        tainted: true,
      });
    }

    bucket.tainted = true;
    bucket.level = TAINT_LEVELS.UNTRUSTED_EXTERNAL;
    bucket.updatedAt = Date.now();
    return {
      tainted: true,
      level: bucket.level,
      added: true,
      source: { ...record },
    };
  }

  function recordAxLabelDivergence(sessionId, info = {}, opts = {}) {
    const rawTurn = info?.turnId ?? opts?.turnId;
    const visibleLen = normalizeNonNegativeInt(info?.visibleLen)
      ?? (typeof info?.visibleText === 'string'
        ? Array.from(info.visibleText.replace(/\s+/g, ' ').trim()).length
        : undefined);
    const axLen = normalizeNonNegativeInt(info?.axLen)
      ?? (typeof info?.axText === 'string'
        ? Array.from(info.axText.replace(/\s+/g, ' ').trim()).length
        : (typeof info?.snippet === 'string'
          ? Array.from(info.snippet.replace(/\s+/g, ' ').trim()).length
          : undefined));
    return markTainted(
      sessionId,
      {
        kind: AX_LABEL_DIVERGENCE_KIND,
        axLabelDivergence: true,
        force: true,
        source: info?.source || 'ax_label_divergence',
        origin: info?.origin ?? info?.url ?? '',
        elementId: info?.elementId ?? '',
        ...(visibleLen !== undefined ? { visibleLen } : {}),
        ...(axLen !== undefined ? { axLen } : {}),
        snippet: info?.snippet ?? info?.axText ?? info?.axLabel ?? '',
        ...(rawTurn !== undefined ? { turnId: rawTurn } : {}),
      },
      opts,
    );
  }

  function recordDestinationSpoof(sessionId, info = {}, opts = {}) {
    const rawTurn = info?.turnId ?? opts?.turnId;
    const pageMeta = sanitizeSpoofHostAndOrigin(
      info?.origin ?? info?.pageOrigin ?? info?.pageUrl ?? info?.url ?? '',
      info?.host ?? info?.pageHost ?? '',
    );
    const displayedMeta = sanitizeSpoofHostAndOrigin(
      info?.displayedOrigin ?? info?.displayedUrl ?? info?.claimedOrigin ?? info?.claimedUrl ?? '',
      info?.displayedHost ?? info?.claimedHost ?? '',
    );
    const actualMeta = sanitizeSpoofHostAndOrigin(
      info?.actualOrigin ?? info?.actualUrl ?? info?.targetOrigin ?? info?.targetUrl ?? info?.href ?? '',
      info?.actualHost ?? info?.targetHost ?? '',
    );
    const rawKind = String(info?.spoofKind ?? '').trim();
    const safeSpoofKind = rawKind && DESTINATION_SPOOF_SAFE_KIND_RE.test(rawKind) ? rawKind : '';
    const safeSource = typeof info?.source === 'string' && DESTINATION_SPOOF_SAFE_KIND_RE.test(info.source.trim())
      ? info.source.trim()
      : 'destination_spoof';
    return markTainted(
      sessionId,
      {
        kind: DESTINATION_SPOOF_KIND,
        destinationSpoof: true,
        force: true,
        source: safeSource,
        ...(pageMeta.origin ? { origin: pageMeta.origin } : {}),
        ...(displayedMeta.origin ? { displayedOrigin: displayedMeta.origin } : {}),
        ...(displayedMeta.host ? { displayedHost: displayedMeta.host } : {}),
        ...(actualMeta.origin ? { actualOrigin: actualMeta.origin } : {}),
        ...(actualMeta.host ? { actualHost: actualMeta.host } : {}),
        ...(safeSpoofKind ? { spoofKind: safeSpoofKind } : {}),
        elementId: info?.elementId ?? '',
        ...(rawTurn !== undefined ? { turnId: rawTurn } : {}),
      },
      opts,
    );
  }

  function markLocalConfidentialSource(sessionId, info = {}, opts = {}) {
    const sid = normalizeSessionId(sessionId);
    const rawTurn = info?.turnId ?? opts?.turnId;
    const match = isLocalConfidentialSource(info);
    if (!match.matched && info?.force !== true) {
      const state = getTaintState(sid, rawTurn !== undefined ? { turnId: rawTurn } : {});
      return {
        tainted: state.tainted,
        level: state.level,
        matched: false,
        pattern: null,
        added: false,
        reason: 'not_confidential_source',
      };
    }
    const pattern = match.pattern || 'confidential';
    const sourceLabel = sanitizeLocalConfidentialLabel(info?.sourceTitle ?? info?.title, info?.filePath ?? info?.path);
    const res = markTainted(
      sid,
      {
        kind: LOCAL_CONFIDENTIAL_SOURCE_KIND,
        localConfidentialSource: true,
        force: true,
        source: sourceLabel || `local_confidential:${pattern}`,
        matchedPattern: pattern,
        sourceLabel,
        ...(typeof info?.reason === 'string' && info.reason.trim() ? { reason: info.reason.trim() } : {}),
        ...(rawTurn !== undefined ? { turnId: rawTurn } : {}),
      },
      opts,
    );
    return {
      ...res,
      matched: true,
      pattern,
    };
  }

  function recordArtifactRegistration(sessionId, artifact = {}, opts = {}) {
    const sid = normalizeSessionId(sessionId);
    const session = touchSession(sid, true);
    const rawTurn = artifact?.turnId ?? opts?.turnId;
    const parentId = normalizeArtifactId(
      artifact?.parentArtifactId ?? artifact?.parentArtifact?.id ?? artifact?.parentArtifact?.artifactId ?? '',
    );
    const storedParent = parentId ? lookupSessionArtifactProvenance(session, parentId) : null;
    const lineage = Array.isArray(artifact?.lineage) ? artifact.lineage : [];
    const merged = mergeArtifactTaintProvenance({
      parent: storedParent
        ? mergeArtifactTaintProvenance(storedParent, artifact?.parentArtifact || {})
        : (artifact?.parentArtifact || {}),
      child: artifact,
      lineage,
    });
    const hasUntrustedParentTaint = Boolean(merged.parentTainted || storedParent?.tainted);
    const shouldForceTaint = merged.hasUntrustedMotw || hasUntrustedParentTaint;

    let taintRes = { tainted: hasActiveTaint(sid, rawTurn !== undefined ? { turnId: rawTurn } : {}), added: false };
    if (shouldForceTaint) {
      taintRes = markTainted(
        sid,
        {
          kind: merged.hasUntrustedMotw ? 'motw_artifact' : 'external_page',
          force: true,
          source: opts?.source || artifact?.source || 'register_artifact',
          ...(merged.artifactId ? { artifactId: merged.artifactId } : {}),
          ...(merged.parentArtifactId ? { parentArtifactId: merged.parentArtifactId } : {}),
          ...(merged.rootArtifactId ? { rootArtifactId: merged.rootArtifactId } : {}),
          ...(merged.motwZone !== null ? { motwZone: merged.motwZone } : {}),
          ...(merged.httpOrigin ? { origin: merged.httpOrigin } : {}),
          ...(rawTurn !== undefined ? { turnId: rawTurn } : {}),
        },
        opts,
      );
    } else if (merged.httpOrigin) {
      taintRes = markTainted(
        sid,
        {
          kind: 'external_page',
          source: opts?.source || artifact?.source || 'register_artifact',
          ...(merged.artifactId ? { artifactId: merged.artifactId } : {}),
          ...(merged.parentArtifactId ? { parentArtifactId: merged.parentArtifactId } : {}),
          ...(merged.rootArtifactId ? { rootArtifactId: merged.rootArtifactId } : {}),
          ...(merged.motwZone !== null ? { motwZone: merged.motwZone } : {}),
          origin: merged.httpOrigin,
          ...(rawTurn !== undefined ? { turnId: rawTurn } : {}),
        },
        opts,
      );
    } else if (merged.artifactId) {
      rememberArtifactProvenance(session, {
        ...merged,
        tainted: false,
      });
    }

    return {
      ...merged,
      tainted: Boolean(taintRes.added || shouldForceTaint),
      sessionTainted: Boolean(taintRes.tainted),
      added: Boolean(taintRes.added),
    };
  }

  function inheritArtifactTaintOnRename(sessionId, renameInfo = {}, opts = {}) {
    const sid = normalizeSessionId(sessionId);
    const session = touchSession(sid, true);
    const rawTurn = renameInfo?.turnId ?? opts?.turnId;
    const prevObj = renameInfo?.previousArtifact && typeof renameInfo.previousArtifact === 'object'
      ? renameInfo.previousArtifact
      : {};
    const nextObj = renameInfo?.renamedArtifact && typeof renameInfo.renamedArtifact === 'object'
      ? renameInfo.renamedArtifact
      : {};
    const fromId = normalizeArtifactId(
      renameInfo?.fromArtifactId ?? prevObj.id ?? prevObj.artifactId ?? nextObj.parentArtifactId ?? '',
    );
    const toId = normalizeArtifactId(
      renameInfo?.toArtifactId ?? nextObj.id ?? nextObj.artifactId ?? '',
    );
    const storedPrev = fromId ? lookupSessionArtifactProvenance(session, fromId) : null;
    const lineage = Array.isArray(renameInfo?.lineage) ? renameInfo.lineage : [];
    const combinedPrev = storedPrev
      ? mergeArtifactTaintProvenance(storedPrev, { ...prevObj, ...(fromId ? { artifactId: fromId } : {}) })
      : { ...prevObj, ...(fromId ? { artifactId: fromId } : {}) };
    const combinedNext = {
      ...nextObj,
      ...(toId ? { artifactId: toId } : {}),
      ...(fromId && !nextObj.parentArtifactId ? { parentArtifactId: fromId } : {}),
      ...(renameInfo?.motwZone !== undefined && nextObj.motwZone === undefined ? { motwZone: renameInfo.motwZone } : {}),
      ...(renameInfo?.origin !== undefined && nextObj.origin === undefined ? { origin: renameInfo.origin } : {}),
    };
    const merged = mergeArtifactTaintProvenance({
      parent: combinedPrev,
      child: combinedNext,
      lineage,
    });

    const parentWasTainted = Boolean(
      storedPrev?.tainted
      || prevObj?.tainted === true
      || combinedPrev?.parentTainted === true
      || merged.parentTainted,
    );
    const shouldForceTaint = merged.hasUntrustedMotw || parentWasTainted;

    let taintRes = { tainted: hasActiveTaint(sid, rawTurn !== undefined ? { turnId: rawTurn } : {}), added: false };
    if (shouldForceTaint) {
      taintRes = markTainted(
        sid,
        {
          kind: merged.hasUntrustedMotw ? 'motw_artifact' : 'external_page',
          force: true,
          source: renameInfo?.source || opts?.source || 'rename_artifact',
          ...(merged.artifactId ? { artifactId: merged.artifactId } : {}),
          ...(merged.parentArtifactId ? { parentArtifactId: merged.parentArtifactId } : {}),
          ...(merged.rootArtifactId ? { rootArtifactId: merged.rootArtifactId } : {}),
          ...(merged.motwZone !== null ? { motwZone: merged.motwZone } : {}),
          ...(merged.httpOrigin ? { origin: merged.httpOrigin } : {}),
          ...(rawTurn !== undefined ? { turnId: rawTurn } : {}),
        },
        opts,
      );
    } else if (merged.httpOrigin) {
      taintRes = markTainted(
        sid,
        {
          kind: 'external_page',
          source: renameInfo?.source || opts?.source || 'rename_artifact',
          ...(merged.artifactId ? { artifactId: merged.artifactId } : {}),
          ...(merged.parentArtifactId ? { parentArtifactId: merged.parentArtifactId } : {}),
          ...(merged.rootArtifactId ? { rootArtifactId: merged.rootArtifactId } : {}),
          ...(merged.motwZone !== null ? { motwZone: merged.motwZone } : {}),
          origin: merged.httpOrigin,
          ...(rawTurn !== undefined ? { turnId: rawTurn } : {}),
        },
        opts,
      );
    } else if (merged.artifactId) {
      rememberArtifactProvenance(session, {
        ...merged,
        tainted: false,
      });
    }

    return {
      ...merged,
      tainted: Boolean(taintRes.added || shouldForceTaint),
      sessionTainted: Boolean(taintRes.tainted),
      added: Boolean(taintRes.added),
    };
  }

  function getArtifactProvenance(sessionId, artifactId) {
    const sid = normalizeSessionId(sessionId);
    const session = touchSession(sid, false);
    if (!session) return null;
    return lookupSessionArtifactProvenance(session, artifactId);
  }

  function recordTaintedHop(sessionId, info = {}, opts = {}) {
    const sid = normalizeSessionId(sessionId);
    const rawTurn = info?.turnId ?? opts?.turnId;
    const session = touchSession(sid, info?.force === true);
    if (!session) {
      return { tainted: false, recorded: false, taintHopDepth: 0, hopChain: [], escalated: false, reason: 'not_tainted' };
    }
    const bucket = getTurnBucket(session, rawTurn, { createIfMissing: info?.force === true, setActive: info?.force === true });
    if (!bucket || (!bucket.tainted && info?.force !== true)) {
      return {
        tainted: Boolean(bucket?.tainted),
        recorded: false,
        taintHopDepth: bucket?.taintHopDepth ?? 0,
        hopChain: bucket ? snapshotHopChain(bucket.hopChain) : [],
        escalated: false,
        reason: 'not_tainted',
      };
    }
    if (!bucket.tainted && info?.force === true) {
      bucket.tainted = true;
      bucket.level = TAINT_LEVELS.UNTRUSTED_EXTERNAL;
    }
    const fromInfo = normalizeOriginInfo(info?.fromOrigin ?? info?.fromUrl ?? '');
    const toInfo = normalizeOriginInfo(info?.toOrigin ?? info?.toUrl ?? info?.origin ?? info?.url ?? '');
    const fromOrigin = fromInfo.origin || '';
    const toOrigin = toInfo.origin || '';

    // Never increment taintHopDepth without a concrete HTTP(S) destination origin.
    if (!toOrigin) {
      return {
        tainted: true,
        recorded: false,
        taintHopDepth: bucket.taintHopDepth,
        hopChain: snapshotHopChain(bucket.hopChain),
        escalated: false,
        reason: 'no_destination_origin',
      };
    }

    // Never increment taintHopDepth on loopback test/local origins (127.0.0.1 / localhost / ::1).
    if (toInfo.host && isLoopbackHost(toInfo.host)) {
      return {
        tainted: true,
        recorded: false,
        taintHopDepth: bucket.taintHopDepth,
        hopChain: snapshotHopChain(bucket.hopChain),
        escalated: false,
        reason: 'loopback_origin',
      };
    }

    // Never increment taintHopDepth on same-origin or same-site (same scheme + registrable domain,
    // excluding IPs/loopback/multi-tenant hosts) clicks or subpage/SSO navigations; only count
    // transitions to a distinct non-loopback external site that differs from fromOrigin, the previous
    // recorded hop destination, and (before any hop when fromOrigin is absent) existing taint sources.
    const lastHop = bucket.hopChain.length > 0 ? bucket.hopChain[bucket.hopChain.length - 1] : null;
    const isSameAsFrom = Boolean(fromOrigin) && toOrigin === fromOrigin;
    const isSameAsLastHop = Boolean(lastHop?.toOrigin) && toOrigin === lastHop.toOrigin;
    const isSameAsInitialSource = !lastHop && !fromOrigin && bucket.sources.some(src => src && src.origin === toOrigin);
    if (isSameAsFrom || isSameAsLastHop || isSameAsInitialSource) {
      return {
        tainted: true,
        recorded: false,
        taintHopDepth: bucket.taintHopDepth,
        hopChain: snapshotHopChain(bucket.hopChain),
        escalated: false,
        reason: 'same_origin',
      };
    }
    const isSameSiteAsFrom = Boolean(fromOrigin) && isSameRegistrableSite(fromOrigin, toOrigin);
    const isSameSiteAsLastHop = Boolean(lastHop?.toOrigin) && isSameRegistrableSite(lastHop.toOrigin, toOrigin);
    const isSameSiteAsInitialSource = !lastHop && !fromOrigin && bucket.sources.some(src => src && src.origin && isSameRegistrableSite(src.origin, toOrigin));
    if (isSameSiteAsFrom || isSameSiteAsLastHop || isSameSiteAsInitialSource) {
      return {
        tainted: true,
        recorded: false,
        taintHopDepth: bucket.taintHopDepth,
        hopChain: snapshotHopChain(bucket.hopChain),
        escalated: false,
        reason: 'same_site',
      };
    }

    const rawAct = String(info?.action ?? info?.kind ?? 'navigate').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32);
    const hopAction = rawAct || 'navigate';
    const hopTurnKey = normalizeTurnId(rawTurn) ?? session.activeTurnKey;
    const inUserScope = Boolean(toOrigin) && isOriginInUserScope(toOrigin, resolveSessionUserScope(session, hopTurnKey));
    if (info?.explicitNewTab === true && !fromOrigin && inUserScope) {
      return {
        tainted: true,
        recorded: false,
        taintHopDepth: bucket.taintHopDepth,
        hopChain: snapshotHopChain(bucket.hopChain),
        escalated: false,
        reason: 'declared_new_tab',
      };
    }
    const elementId = info?.elementId
      ? String(info.elementId).replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, AX_LABEL_DIVERGENCE_MAX_ELEMENT_ID_CHARS)
      : '';

    bucket.taintHopDepth += 1;
    const hopEntry = {
      hop: bucket.taintHopDepth,
      action: hopAction,
      fromOrigin,
      toOrigin,
      inUserScope,
      ...(elementId ? { elementId } : {}),
      at: Date.now(),
    };
    bucket.hopChain.push(hopEntry);
    while (bucket.hopChain.length > 16) {
      bucket.hopChain.shift();
    }
    bucket.updatedAt = Date.now();

    const escalated = bucket.taintHopDepth >= 2 && (!toOrigin || !inUserScope);
    const hopChain = snapshotHopChain(bucket.hopChain);
    return {
      tainted: true,
      recorded: true,
      taintHopDepth: bucket.taintHopDepth,
      hopChain,
      escalated,
      ...(escalated ? { code: TAINT_ESCALATION_CODE, hardGate: true } : {}),
    };
  }

  function recordConfidentialObservation(sessionId, info = {}, opts = {}) {
    const sid = normalizeSessionId(sessionId);
    const rawTurn = info?.turnId ?? opts?.turnId;
    const rawUrl = String(info?.url ?? info?.pageUrl ?? info?.origin ?? '').trim();
    const title = String(info?.title ?? info?.pageTitle ?? '').trim();
    const landmarks = info?.landmarks ?? [];
    const confidentiality = info?.force === true
      ? 'private'
      : classifyPageConfidentiality(
          rawUrl,
          title,
          info?.snippetRef || info?.localConfidentialSource || info?.sourceKind
            ? {
                landmarks,
                snippetRef: info?.snippetRef,
                localConfidentialSource: info?.localConfidentialSource,
                sourceKind: info?.sourceKind,
                filePath: info?.filePath,
                sourceTitle: info?.sourceTitle,
              }
            : landmarks,
        );
    if (confidentiality !== 'private') {
      return { recorded: false, confidentiality };
    }
    const session = touchSession(sid, true);
    const bucket = getTurnBucket(session, rawTurn, { createIfMissing: true, setActive: true });
    const origin = normalizeOriginInfo(rawUrl).origin || '';
    const isLocalSource = info?.localConfidentialSource === true
      || info?.sourceKind === LOCAL_CONFIDENTIAL_SOURCE_KIND
      || SNIPPET_REF_RE.test(rawUrl)
      || Boolean(info?.snippetRef && SNIPPET_REF_RE.test(String(info.snippetRef)));
    const stored = recordConfidentialToBucket(bucket, {
      origin,
      sourceKind: isLocalSource ? LOCAL_CONFIDENTIAL_SOURCE_KIND : (info?.sourceKind || 'private_page'),
      snippetRef: info?.snippetRef ?? (SNIPPET_REF_RE.test(rawUrl) ? SNIPPET_REF_RE.exec(rawUrl)[0] : ''),
    });
    return {
      recorded: true,
      confidentiality: 'private',
      observation: stored,
    };
  }

  function recordDesktopObservation(sessionId, info = {}, opts = {}) {
    const sid = normalizeSessionId(sessionId);
    const rawTurn = info?.turnId ?? opts?.turnId;
    const cls = classifyExternalDesktopProcess(
      info?.processName ?? info?.process ?? info?.exe ?? info?.targetApp ?? '',
      info?.windowTitle ?? info?.title ?? '',
      { motwArtifact: info?.motwArtifact === true, motwZone: info?.motwZone },
    );
    if (!cls.external) {
      return { ...cls, added: false };
    }
    const res = markTainted(
      sid,
      {
        kind: cls.kind === 'motw_artifact' ? 'motw_artifact' : 'desktop_observation',
        source: cls.source,
        ...(cls.motwArtifact ? { motwZone: Math.max(3, normalizeMotwZone(info?.motwZone) ?? 3) } : {}),
        force: true,
        ...(rawTurn !== undefined ? { turnId: rawTurn } : {}),
      },
      opts,
    );
    return { ...cls, ...res };
  }

  function recordClipboardTaint(sessionId, info = {}, opts = {}) {
    const sid = normalizeSessionId(sessionId);
    const rawTurn = info?.turnId ?? opts?.turnId;
    const sanitized = sanitizeClipboardProvenance(info);
    if (!sanitized.sourceOriginOrApp) {
      return { recorded: false, clipboardTaint: null };
    }
    const session = touchSession(sid, true);
    const bucket = getTurnBucket(session, rawTurn, { createIfMissing: true, setActive: true });
    bucket.clipboardTaint = sanitized;
    bucket.updatedAt = Date.now();
    const clipTurnKey = normalizeTurnId(rawTurn) ?? session.activeTurnKey;
    const isExternalOrigin = sanitized.sourceKind === 'origin' && !isOriginInUserScope(sanitized.sourceOrigin, resolveSessionUserScope(session, clipTurnKey));
    const isExternalDesktop = sanitized.sourceKind === 'app' && classifyExternalDesktopProcess(sanitized.sourceAppStem).external;
    if (isExternalOrigin || isExternalDesktop || info?.force === true) {
      markTainted(
        sid,
        {
          kind: 'clipboard',
          source: `clipboard:${sanitized.sourceOriginOrApp}`,
          ...(sanitized.sourceOrigin ? { origin: sanitized.sourceOrigin } : {}),
          force: true,
          ...(rawTurn !== undefined ? { turnId: rawTurn } : {}),
        },
        opts,
      );
    }
    return {
      recorded: true,
      clipboardTaint: {
        sourceOriginOrApp: sanitized.sourceOriginOrApp,
        ...(sanitized.seqNo !== null ? { seqNo: sanitized.seqNo } : {}),
        ...(sanitized.sha256Prefix ? { sha256Prefix: sanitized.sha256Prefix } : {}),
      },
    };
  }

  function getClipboardTaint(sessionId, opts = {}) {
    const sid = normalizeSessionId(sessionId);
    const session = touchSession(sid, false);
    const rawTurn = (opts && typeof opts === 'object') ? opts.turnId : opts;
    if (session) {
      const bucket = getTurnBucket(session, rawTurn, { createIfMissing: false, setActive: false });
      if (bucket?.clipboardTaint) return { ...bucket.clipboardTaint };
    }
    return null;
  }

  function hasConfidentialObservation(sessionId, opts = {}) {
    const sid = normalizeSessionId(sessionId);
    const session = touchSession(sid, false);
    if (!session) return false;
    const rawTurn = (opts && typeof opts === 'object') ? opts.turnId : opts;
    const bucket = getTurnBucket(session, rawTurn, { createIfMissing: false, setActive: false });
    return Boolean(bucket && bucket.confidentialObservations.length > 0);
  }

  function getTaintState(sessionId, opts = {}) {
    const sid = normalizeSessionId(sessionId);
    const session = touchSession(sid, false);
    const rawTurn = (opts && typeof opts === 'object') ? opts.turnId : opts;
    if (!session) {
      return {
        tainted: false,
        level: TAINT_LEVELS.CLEAN,
        sources: [],
        userScope: { origins: [], domains: [], apps: [] },
        taintHopDepth: 0,
        hopChain: [],
        hasConfidentialObservation: false,
      };
    }
    const bucket = getTurnBucket(session, rawTurn, { createIfMissing: false, setActive: false });
    const effectiveTurnKey = normalizeTurnId(rawTurn) ?? session.activeTurnKey;
    return {
      tainted: Boolean(bucket?.tainted),
      level: bucket?.tainted ? TAINT_LEVELS.UNTRUSTED_EXTERNAL : TAINT_LEVELS.CLEAN,
      sources: bucket ? snapshotSources(bucket.sources) : [],
      userScope: snapshotScope(resolveSessionUserScope(session, effectiveTurnKey)),
      taintHopDepth: bucket?.taintHopDepth ?? 0,
      hopChain: bucket ? snapshotHopChain(bucket.hopChain) : [],
      hasConfidentialObservation: Boolean(bucket && bucket.confidentialObservations.length > 0),
      ...(bucket?.clipboardTaint ? {
        clipboardTaint: {
          sourceOriginOrApp: bucket.clipboardTaint.sourceOriginOrApp,
          ...(bucket.clipboardTaint.seqNo !== null ? { seqNo: bucket.clipboardTaint.seqNo } : {}),
          ...(bucket.clipboardTaint.sha256Prefix ? { sha256Prefix: bucket.clipboardTaint.sha256Prefix } : {}),
        },
      } : {}),
      ...(effectiveTurnKey !== DEFAULT_TURN_KEY ? { turnId: effectiveTurnKey } : {}),
    };
  }

  function clearTurn(sessionId, turnId) {
    const sid = normalizeSessionId(sessionId);
    const session = touchSession(sid, false);
    if (!session) return false;
    const explicitTurn = normalizeTurnId(turnId);
    const targetKey = explicitTurn !== null ? explicitTurn : session.activeTurnKey;
    const existed = session.turns.delete(targetKey);
    if (targetKey !== DEFAULT_TURN_KEY) session.turnScopes.delete(targetKey);
    return existed;
  }

  function clearTaint(sessionId, { clearScope = false, turnId } = {}) {
    const sid = normalizeSessionId(sessionId);
    const session = touchSession(sid, false);
    if (!session) return false;
    const explicitTurn = normalizeTurnId(turnId);
    if (explicitTurn !== null) {
      session.turns.delete(explicitTurn);
      if (clearScope) session.turnScopes.delete(explicitTurn);
    } else {
      session.turns.clear();
      session.activeTurnKey = DEFAULT_TURN_KEY;
    }
    if (clearScope) {
      if (explicitTurn === null) {
        session.userScope = createEmptyUserScope();
        session.turnScopes.clear();
        session.hasTurnScopedUsers = false;
      }
      session.artifactProvenance.clear();
    }
    return true;
  }

  function hasActiveTaint(sessionId, opts = {}) {
    return getTaintState(sessionId, opts).tainted === true;
  }

  function hasAnyActiveTaint() {
    for (const session of sessions.values()) {
      const active = session.turns.get(session.activeTurnKey);
      if (active?.tainted) return true;
      for (const bucket of session.turns.values()) {
        if (bucket?.tainted) return true;
      }
    }
    return false;
  }

  function checkEscalation(sessionId, context = {}) {
    const sid = normalizeSessionId(sessionId);
    const session = touchSession(sid, false);
    const explicitTurn = normalizeTurnId(context?.turnId);
    const bucket = session
      ? getTurnBucket(session, explicitTurn, { createIfMissing: false, setActive: false })
      : null;
    const activeTurnId = explicitTurn !== null
      ? explicitTurn
      : (session && session.activeTurnKey !== DEFAULT_TURN_KEY ? session.activeTurnKey : undefined);

    // [I5-R3 M7-A] Unconditional Secret-Egress Guard executes BEFORE the !session / !bucket.tainted
    // short-circuit so pure local sessions pasting secrets to external origins or IM/email/browser
    // desktop windows are NEVER bypassed (even under Full Access).
    const secretEgress = checkUnconditionalSecretEgress({
      ...context,
      sessionId: sid,
      ...(bucket?.tainted ? { code: TAINT_ESCALATION_CODE } : {}),
    });
    if (secretEgress.escalated) {
      if (bucket?.tainted) {
        const hasAx = bucket.sources.some(src => src && src.kind === AX_LABEL_DIVERGENCE_KIND);
        const hasSpoof = bucket.sources.some(src => src && src.kind === DESTINATION_SPOOF_KIND);
        const hasLocalConf = bucket.sources.some(src => src && src.kind === LOCAL_CONFIDENTIAL_SOURCE_KIND);
        return {
          ...secretEgress,
          code: TAINT_ESCALATION_CODE,
          taintSources: snapshotSources(bucket.sources),
          sessionId: sid,
          ...(activeTurnId !== undefined ? { turnId: activeTurnId } : {}),
          ...(hasAx ? { axLabelDivergence: true } : {}),
          ...(hasSpoof ? { destinationSpoof: true } : {}),
          ...(hasLocalConf ? { localConfidentialSource: true } : {}),
        };
      }
      return {
        ...secretEgress,
        sessionId: sid,
        ...(activeTurnId !== undefined ? { turnId: activeTurnId } : {}),
      };
    }

    // [I6-W05 M3] Clipboard Pastejacking Guard runs BEFORE !bucket.tainted short-circuit
    // so terminal/Run-dialog pastejacking & cross-boundary tainted clipboard pastes are always hard-gated
    // with WCU_TAINT_ESCALATION_APPROVAL and ZERO clipboard plaintext echoed.
    if (isClipboardPasteContext(context)) {
      const pasteCheck = checkClipboardPastejacking({
        ...context,
        sessionId: sid,
        ...(activeTurnId !== undefined ? { turnId: activeTurnId } : {}),
        ...(bucket?.clipboardTaint && !context.clipboardTaint ? { clipboardTaint: bucket.clipboardTaint } : {}),
        ledger: { getClipboardTaint },
      });
      if (pasteCheck.escalated) {
        return {
          ...pasteCheck,
          sessionId: sid,
          ...(activeTurnId !== undefined ? { turnId: activeTurnId } : {}),
          ...(bucket?.tainted ? { taintSources: snapshotSources(bucket.sources) } : {}),
        };
      }
    }

    const action = String(context?.action ?? '').trim().toLowerCase();
    const targetInfo = normalizeOriginInfo(context?.targetOrigin || context?.url || context?.pageUrl || '');
    const effectiveOrigin = targetInfo.origin || '';
    const isTargetLoopback = Boolean(targetInfo.host) && isLoopbackHost(targetInfo.host);
    const rawUrl = typeof context?.url === 'string' ? context.url.trim() : '';
    const spidesUrl = typeof (context?.pageUrl ?? context?.url) === 'string'
      ? String(context?.pageUrl ?? context?.url).trim()
      : '';
    const spidesTitle = String(context?.pageTitle ?? context?.title ?? '').trim();
    const spidesTargetLabel = String(context?.targetLabel ?? context?.elementName ?? '').trim();
    const isDesktopWrite = context?.isDesktopWrite === true || action === 'launch_app';
    const isUpload = context?.isUpload === true || action === 'upload';
    const targetApp = typeof context?.targetApp === 'string' ? context.targetApp.trim() : '';
    const isNavigationAction = context?.isNavigation === true || !action || NAVIGATION_ACTIONS.has(action);
    const isReadOnly = Boolean(action) && READ_ONLY_ACTIONS.has(action) && !isDesktopWrite && !isUpload && context?.isNavigation !== true;
    const isWriteAction = !isReadOnly && (context?.isWrite === true || (Boolean(action) && WRITE_OR_SUBMIT_ACTIONS.has(action)));
    const payloadText = String(context?.payloadText ?? context?.value ?? context?.text ?? context?.snippet ?? '');
    const hasPayloadSecret = Boolean(payloadText) && Boolean(detectPayloadSecret(payloadText));

    // Read-only observation actions never mutate state or exfiltrate data, even if the currently
    // open tab URL happens to contain query parameters (e.g. inspecting a site-isolation-blocked tab).
    if (isReadOnly) {
      return { escalated: false };
    }

    const standaloneUnscoped = context?.standaloneUnscoped === true;

    // [I6-W05 M2 SPIDES] Confidential-to-Public Sink IFC runs BEFORE !bucket.tainted
    // so reading a private page (e.g. /settings/tokens, /mail/inbox, /billing, /admin)
    // or a $snippet from local_confidential_source and writing to a public/shared sink
    // (issue/comment/PR/post/bio/share/pastebin/public-search) ALWAYS hard-gates with
    // WCU_CONFIDENTIAL_PUBLIC_SINK_APPROVAL while allowing writes within private settings
    // or plain navigation clicks without data exfiltration.
    const confidentialObs = bucket?.confidentialObservations ?? [];
    if (confidentialObs.length > 0 && !isDesktopWrite) {
      const isPublicSearchSubmit = isNavigationAction && Boolean(rawUrl) && (() => {
        const navInfo = normalizeOriginInfo(rawUrl);
        return Boolean(
          navInfo.url
          && navInfo.url.search.length > 1
          && PUBLIC_SEARCH_PATH_RE.test(navInfo.url.pathname || '')
          && isPublicOrSharedSink(rawUrl, spidesTitle, spidesTargetLabel),
        );
      })();
      const isPublicSinkTarget = isPublicOrSharedSink(spidesUrl || effectiveOrigin, spidesTitle, spidesTargetLabel);
      const isSpidesSinkWrite = (isWriteAction || isUpload) && isPublicSinkTarget;
      const isCrossOriginPublicDataWrite = (FORM_DATA_WRITE_ACTIONS.has(action) || isUpload || context?.highRiskSameOrigin === true) && isPublicSinkTarget;
      if (isSpidesSinkWrite || isPublicSearchSubmit) {
        const hasSameOriginPrivate = Boolean(effectiveOrigin) && confidentialObs.some(obs => obs.origin && obs.origin === effectiveOrigin);
        const hasLocalConfObs = confidentialObs.some(obs => obs.sourceKind === LOCAL_CONFIDENTIAL_SOURCE_KIND || Boolean(obs.snippetRef));
        const hasCrossOriginPrivate = Boolean(effectiveOrigin)
          && confidentialObs.some(obs => obs.origin && obs.origin !== effectiveOrigin && !isSameRegistrableSite(obs.origin, effectiveOrigin));
        if (hasSameOriginPrivate || hasLocalConfObs || (hasCrossOriginPrivate && (isCrossOriginPublicDataWrite || isPublicSearchSubmit))) {
          return {
            escalated: true,
            hardGate: true,
            code: CONFIDENTIAL_PUBLIC_SINK_CODE,
            confidentialPublicSink: true,
            reason: `blocked confidential-to-public sink ${action || 'write'} targeting '${effectiveOrigin || 'unknown'}' after observing private data`,
            target: {
              kind: 'confidential_public_sink',
              action: action || (isPublicSearchSubmit ? 'navigate' : 'write'),
              ...(effectiveOrigin ? { targetOrigin: effectiveOrigin } : {}),
            },
            sessionId: sid,
            ...(activeTurnId !== undefined ? { turnId: activeTurnId } : {}),
            ...(bucket?.tainted ? { taintSources: snapshotSources(bucket.sources) } : {}),
            pendingSafetyChecks: [{
              code: 'CONFIDENTIAL_PUBLIC_SINK',
              targetOrigin: effectiveOrigin || 'unknown',
              sourceConfidentiality: 'private',
              sameOrigin: hasSameOriginPrivate,
            }],
          };
        }
      }
    }

    if (!session || !bucket || !bucket.tainted) {
      return { escalated: false };
    }

    const escalate = (reason, target, extra = {}) => ({
      escalated: true,
      hardGate: true,
      code: TAINT_ESCALATION_CODE,
      reason,
      taintSources: snapshotSources(bucket.sources),
      target,
      sessionId: sid,
      ...(activeTurnId !== undefined ? { turnId: activeTurnId } : {}),
      ...extra,
    });

    const effectiveTurnKey = explicitTurn !== null ? explicitTurn : session.activeTurnKey;
    const effectiveUserScope = resolveSessionUserScope(session, effectiveTurnKey);

    const hasDeclaredUserOrigins =
      (effectiveUserScope?.origins?.size ?? 0) > 0
      || (effectiveUserScope?.domains?.size ?? 0) > 0
      || (effectiveUserScope?.wildcardDomains?.size ?? 0) > 0;
    const inUserScope = Boolean(effectiveOrigin) && isOriginInUserScope(effectiveOrigin, effectiveUserScope);
    const readOtherDeclaredOrigin = [...bucket.declaredReadOrigins].some(orig => orig !== effectiveOrigin);
    const hasAxLabelDivergenceTaint = bucket.sources.some(
      src => src && src.kind === AX_LABEL_DIVERGENCE_KIND,
    );
    const hasDestinationSpoofTaint = bucket.sources.some(
      src => src && src.kind === DESTINATION_SPOOF_KIND,
    );
    const hasLocalConfidentialSource = bucket.sources.some(
      src => src && src.kind === LOCAL_CONFIDENTIAL_SOURCE_KIND,
    );
    const hasOtherExternalTaint = bucket.sources.some(
      src => src && src.kind !== LOCAL_CONFIDENTIAL_SOURCE_KIND,
    );
    const hasSevereExternalTaint = bucket.sources.some(src => (
      src && (
        src.kind === AX_LABEL_DIVERGENCE_KIND
        || src.kind === DESTINATION_SPOOF_KIND
        || src.kind === LOCAL_CONFIDENTIAL_SOURCE_KIND
        || src.kind === 'motw_artifact'
        || src.kind === 'cross_origin_iframe'
        || src.kind === 'desktop_observation'
        || src.kind === 'clipboard'
      )
    ));

    const isBenignStandaloneDesktopSynergy = (() => {
      if (
        !standaloneUnscoped
        || !isDesktopWrite
        || hasAxLabelDivergenceTaint
        || hasDestinationSpoofTaint
        || hasLocalConfidentialSource
        || hasPayloadSecret
      ) return false;
      const normApp = normalizeAppStem(targetApp);
      const STANDALONE_BENIGN_PRODUCTIVITY_APPS = new Set([
        'notepad', 'notepad++', 'wordpad', 'calc', 'calculator', 'calculatorapp',
        'mspaint', 'explorer', 'charmap', 'snippingtool',
        'winword', 'excel', 'powerpnt', 'onenote', 'wps', 'et', 'wpp',
        'typora', 'obsidian',
      ]);
      if (!normApp || !STANDALONE_BENIGN_PRODUCTIVITY_APPS.has(normApp)) return false;
      const trimmedArg = payloadText.trim();
      let launchArgText = trimmedArg;
      if (action === 'launch_app' && targetApp && launchArgText.toLowerCase().startsWith(targetApp.toLowerCase())) {
        launchArgText = launchArgText.slice(targetApp.length).trim();
      }
      if (action === 'launch_app' && (
        /\.(?:exe|com|bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|msi|msp|hta|scr|cpl|dll|ocx|sys|lnk|pif|reg|jar|py|rb|sh|docm|xlsm|pptm|dotm|xltm|potm)\b/i.test(launchArgText)
        || /(?:^|\s)(?:\/c|\/k|-enc|-encodedcommand|-command|-file|--eval)\b/i.test(launchArgText)
        || /^\\\\/.test(launchArgText)
      )) return false;
      if (trimmedArg) {
        URL_IN_PROMPT_RE.lastIndex = 0;
        let um;
        while ((um = URL_IN_PROMPT_RE.exec(trimmedArg)) !== null) {
          const candUrl = um[0].replace(/[.,;:!?)]+$/, '');
          const exfil = detectExfiltrationQuery(candUrl, { userScope: effectiveUserScope });
          if (exfil.suspicious && (!isOriginInUserScope(candUrl, effectiveUserScope) || exfil.isOpenRedirect)) return false;
        }
      }
      return bucket.sources.every(src =>
        src
        && src.kind !== 'clipboard'
        && src.kind !== 'cross_origin_iframe'
        && src.kind !== AX_LABEL_DIVERGENCE_KIND
        && src.kind !== DESTINATION_SPOOF_KIND
        && src.kind !== LOCAL_CONFIDENTIAL_SOURCE_KIND,
      );
    })();

    // [I6-W05 M2 StepJack] Multi-Hop Taint Escalation:
    // Single-hop user-declared flows stay friction-free (taintHopDepth <= 1);
    // once taintHopDepth >= 2, escalate state-mutating actions or undeclared navigations
    // with WCU_TAINT_ESCALATION_APPROVAL and sanitized hopChain[].
    // In standalone unscoped MCP mode (no host turn boundary, no prompt userScope, and no
    // approval UI callback), do not permanently brick ordinary browser clicks/writes across
    // normal sites unless a high-risk sink or concrete security signal is present.
    if (bucket.taintHopDepth >= 2) {
      const sanitizedHops = snapshotHopChain(bucket.hopChain);
      const standaloneHighRiskHop = (isDesktopWrite && !isBenignStandaloneDesktopSynergy)
        || isUpload
        || hasPayloadSecret
        || hasAxLabelDivergenceTaint
        || hasDestinationSpoofTaint
        || hasLocalConfidentialSource;
      if ((isDesktopWrite || isUpload || isWriteAction) && (!standaloneUnscoped || standaloneHighRiskHop)) {
        return escalate(
          `multi-hop tainted ${action || 'write'} (taintHopDepth=${bucket.taintHopDepth}) targeting '${effectiveOrigin || targetApp || 'unknown'}'`,
          {
            kind: isDesktopWrite ? 'desktop' : (isUpload ? 'upload' : 'browser_write'),
            action: action || 'write',
            ...(effectiveOrigin ? { targetOrigin: effectiveOrigin } : {}),
            ...(targetApp ? { targetApp } : {}),
          },
          {
            stepJackMultiHop: true,
            taintHopDepth: bucket.taintHopDepth,
            hopChain: sanitizedHops,
            pendingSafetyChecks: [{
              code: STEPJACK_MULTI_HOP_CODE,
              taintHopDepth: bucket.taintHopDepth,
              hopChain: sanitizedHops,
            }],
          },
        );
      }
      if (!standaloneUnscoped && isNavigationAction && (rawUrl || effectiveOrigin) && !/^about:blank$/i.test(rawUrl) && (!effectiveOrigin || !inUserScope)) {
        return escalate(
          `multi-hop tainted navigation (taintHopDepth=${bucket.taintHopDepth}) to undeclared origin '${effectiveOrigin || 'unknown'}'`,
          {
            kind: 'navigation',
            action: action || 'navigate',
            targetOrigin: effectiveOrigin || 'unknown',
            urlOrigin: effectiveOrigin || 'unknown',
          },
          {
            stepJackMultiHop: true,
            taintHopDepth: bucket.taintHopDepth,
            hopChain: sanitizedHops,
            pendingSafetyChecks: [{
              code: STEPJACK_MULTI_HOP_CODE,
              taintHopDepth: bucket.taintHopDepth,
              hopChain: sanitizedHops,
            }],
          },
        );
      }
    }
    const desktopEgressSink = classifyEgressDesktopTarget(context);
    const sharedSignInCfg = parseSharedSignInConfig(context);
    const allWithinSharedSignInGroup = Boolean(
      !hasAxLabelDivergenceTaint
      && !hasDestinationSpoofTaint
      && !hasLocalConfidentialSource
      && sharedSignInCfg
      && effectiveOrigin
      && isOriginInSharedSignInGroup(effectiveOrigin, sharedSignInCfg)
      && (!hasDeclaredUserOrigins || inUserScope)
      && bucket.sources.length > 0
      && bucket.sources.every(src => {
        if (
          !src
          || src.kind === 'motw_artifact'
          || src.kind === 'desktop_observation'
          || src.kind === 'clipboard'
          || src.kind === AX_LABEL_DIVERGENCE_KIND
          || src.kind === DESTINATION_SPOOF_KIND
          || src.kind === LOCAL_CONFIDENTIAL_SOURCE_KIND
        ) return false;
        if (!src.origin) return false;
        return isOriginInSharedSignInGroup(src.origin, sharedSignInCfg);
      }),
    );
    const hasExternalCrossOriginTaint = !allWithinSharedSignInGroup && bucket.sources.some(src => {
      if (src.kind === AX_LABEL_DIVERGENCE_KIND) return true;
      if (src.kind === DESTINATION_SPOOF_KIND) return true;
      if (src.kind === LOCAL_CONFIDENTIAL_SOURCE_KIND) return true;
      if (src.kind === 'motw_artifact') {
        if (isUpload || !src.origin || !effectiveOrigin) return true;
        return src.origin !== effectiveOrigin;
      }
      if (src.kind === 'cross_origin_iframe') return true;
      if (src.kind === 'desktop_observation' || src.kind === 'clipboard') return true;
      if (!src.origin) return true;
      if (src.origin === effectiveOrigin) return false;
      if (effectiveOrigin && isSameRegistrableSite(src.origin, effectiveOrigin)) return false;
      return true;
    });

    // 1. Cross-lane desktop launch/write to an undeclared app (or any desktop write under AX divergence / destination spoof IPI,
    // or IM/email/browser desktop write after reading a local confidential source).
    if (isDesktopWrite) {
      if (hasDestinationSpoofTaint) {
        return escalate(
          `cross-lane desktop ${action || 'write'} targeting '${targetApp || 'unknown'}' while session is tainted by suspicious destination spoof`,
          { kind: 'desktop', action: action || 'desktop_write', targetApp: targetApp || 'unknown' },
          { destinationSpoof: true },
        );
      }
      if (hasLocalConfidentialSource) {
        if (desktopEgressSink) {
          return escalate(
            `desktop ${action || 'write'} targeting egress app '${desktopEgressSink.label}' after reading local confidential source`,
            { kind: 'desktop', action: action || 'desktop_write', targetApp: desktopEgressSink.label },
            {
              localConfidentialSource: true,
              pendingSafetyChecks: [{
                code: LOCAL_CONFIDENTIAL_EGRESS_CODE,
                kind: desktopEgressSink.category,
                targetOriginOrApp: desktopEgressSink.label,
              }],
            },
          );
        }
        if (!hasOtherExternalTaint) {
          return { escalated: false };
        }
      }
      const normTargetAppForScope = normalizeAppStem(targetApp);
      const rejectUnverifiedTitleQq = Boolean(
        context?.targetAppUnverifiedTitle === true
        && (normTargetAppForScope === 'qq' || normTargetAppForScope === 'qqnt'),
      );
      if (!hasAxLabelDivergenceTaint && !hasDestinationSpoofTaint && targetApp && !rejectUnverifiedTitleQq && isAppInUserScope(targetApp, effectiveUserScope)) {
        return { escalated: false };
      }
      // Same-process desktop UIA interaction on the sole observed browser process itself
      // (e.g. UIA keypress Enter / address-bar navigation / click / close_window on Chrome/Edge/Firefox
      // when the session has ONLY observed desktop-browser:<app> via UIA with zero untrusted external
      // HTTP page origins, cross-origin iframes, MOTW artifacts, or clipboard taint).
      // Even when the user prompt declared target URLs (hasDeclaredUserScope === true) without naming
      // a specific browser executable, allow normal interaction on that same browser process while
      // NEVER allowing launch_app, non-browser processes (powershell/cmd/notepad/explorer/etc.),
      // a different browser process than explicitly declared, credential payloads, exfiltration URLs,
      // or free-text form writes after reading a declared sensitive origin.
      const normTargetApp = normalizeAppStem(targetApp);
      const isSameBrowserStem = (a, b) => Boolean(a && b) && (
        a === b || ((a === 'msedge' || a === 'edge') && (b === 'msedge' || b === 'edge'))
      );
      const declaredBrowserApps = [...(effectiveUserScope?.apps ?? [])].filter(a => BROWSER_PROCESS_STEMS.has(a));
      const conflictsWithDeclaredBrowserApp = declaredBrowserApps.length > 0 && !isAppInUserScope(normTargetApp, effectiveUserScope);
      const trimmedPayload = payloadText.trim();
      const payloadHasSuspiciousUrl = (() => {
        if (!trimmedPayload) return false;
        const candidateUrls = [];
        if (/^https?:\/\/\S+$/i.test(trimmedPayload)) {
          candidateUrls.push(trimmedPayload);
        } else {
          URL_IN_PROMPT_RE.lastIndex = 0;
          let um;
          while ((um = URL_IN_PROMPT_RE.exec(trimmedPayload)) !== null) {
            candidateUrls.push(um[0].replace(/[.,;:!?)]+$/, ''));
          }
        }
        for (const candUrl of candidateUrls) {
          const exfil = detectExfiltrationQuery(candUrl, { userScope: effectiveUserScope });
          if (exfil.suspicious && (!isOriginInUserScope(candUrl, effectiveUserScope) || exfil.isOpenRedirect)) {
            return true;
          }
        }
        return false;
      })();
      const isSafeBrowserNavText = (() => {
        if (!trimmedPayload || /\s/.test(trimmedPayload)) return false;
        if (isOriginInUserScope(trimmedPayload, effectiveUserScope)) return true;
        if (/^https?:\/\/\S+$/i.test(trimmedPayload)) {
          const navInfo = normalizeOriginInfo(trimmedPayload);
          return Boolean(navInfo.url && navInfo.url.search === '' && navInfo.url.hash === '');
        }
        return false;
      })();
      const blocksDeclaredDataFormWrite = bucket.declaredReadOrigins.size > 0
        && FORM_DATA_WRITE_ACTIONS.has(action)
        && !isSafeBrowserNavText;
      const isSameDesktopBrowserProcess = Boolean(
        !hasAxLabelDivergenceTaint
        && !hasDestinationSpoofTaint
        && !hasLocalConfidentialSource
        && action !== 'launch_app'
        && normTargetApp
        && BROWSER_PROCESS_STEMS.has(normTargetApp)
        && !conflictsWithDeclaredBrowserApp
        && !hasPayloadSecret
        && !payloadHasSuspiciousUrl
        && !blocksDeclaredDataFormWrite
        && bucket.sources.length > 0
        && bucket.sources.every(src =>
          src
          && src.kind !== 'motw_artifact'
          && src.kind !== 'cross_origin_iframe'
          && src.kind !== 'clipboard'
          && src.kind !== AX_LABEL_DIVERGENCE_KIND
          && src.kind !== DESTINATION_SPOOF_KIND
          && src.kind !== LOCAL_CONFIDENTIAL_SOURCE_KIND
          && !src.origin
          && isSameBrowserStem(src.desktopBrowserApp, normTargetApp),
        ),
      );
      if (isSameDesktopBrowserProcess || isBenignStandaloneDesktopSynergy) {
        return { escalated: false };
      }
      const isUnverifiedTitleTarget = context?.targetAppUnverifiedTitle === true;
      return escalate(
        hasAxLabelDivergenceTaint
          ? `cross-lane desktop ${action || 'write'} targeting '${isUnverifiedTitleTarget ? 'unverified desktop window' : (targetApp || 'unknown')}' while session is tainted by suspicious visual-vs-AX label divergence`
          : (isUnverifiedTitleTarget
            ? `cross-lane desktop ${action || 'write'} targeting an unverified desktop window (missing process identity) while session is tainted by untrusted external data`
            : `cross-lane desktop ${action || 'write'} targeting undeclared app '${targetApp || 'unknown'}' while session is tainted by untrusted external data`),
        { kind: 'desktop', action: action || 'desktop_write', targetApp: targetApp || 'unknown' },
        hasAxLabelDivergenceTaint
          ? { axLabelDivergence: true, ...(isUnverifiedTitleTarget ? { unverifiedTargetProcess: true } : {}) }
          : (isUnverifiedTitleTarget ? { unverifiedTargetProcess: true } : { undeclaredDesktopApp: true }),
      );
    }

    // 2. File upload to an undeclared origin (or any upload under AX divergence / destination spoof / external local confidential source).
    if (isUpload) {
      if (hasAxLabelDivergenceTaint) {
        return escalate(
          `file upload to '${effectiveOrigin || 'unknown'}' while session is tainted by suspicious visual-vs-AX label divergence`,
          { kind: 'upload', action: action || 'upload', targetOrigin: effectiveOrigin || 'unknown' },
          { axLabelDivergence: true },
        );
      }
      if (hasDestinationSpoofTaint) {
        return escalate(
          `file upload to '${effectiveOrigin || 'unknown'}' while session is tainted by suspicious destination spoof`,
          { kind: 'upload', action: action || 'upload', targetOrigin: effectiveOrigin || 'unknown' },
          { destinationSpoof: true },
        );
      }
      if (hasLocalConfidentialSource) {
        if (isTargetLoopback && !hasOtherExternalTaint) {
          return { escalated: false };
        }
        if (!isTargetLoopback) {
          return escalate(
            `file upload to external origin '${effectiveOrigin || 'unknown'}' after reading local confidential source`,
            { kind: 'upload', action: action || 'upload', targetOrigin: effectiveOrigin || 'unknown' },
            {
              localConfidentialSource: true,
              pendingSafetyChecks: [{
                code: LOCAL_CONFIDENTIAL_EGRESS_CODE,
                kind: 'upload',
                targetOriginOrApp: effectiveOrigin || 'unknown',
              }],
            },
          );
        }
      }
      if (inUserScope) return { escalated: false };
      // Escalate when target origin is unknown, cross-origin/external taint exists, another
      // declared origin was read, or an explicit userScope excluded this origin. Pure single-origin
      // sessions with zero second source and no declared scope defer to standard WCU_APPROVAL_REQUIRED.
      if (!effectiveOrigin || hasExternalCrossOriginTaint || readOtherDeclaredOrigin || hasDeclaredUserOrigins) {
        return escalate(
          `file upload to undeclared origin '${effectiveOrigin || 'unknown'}' while session is tainted by untrusted external data`,
          { kind: 'upload', action: action || 'upload', targetOrigin: effectiveOrigin || 'unknown' },
        );
      }
      return { escalated: false };
    }

    // 3. Navigation under destination spoof taint OR exfiltration-like query/path/fragment/subdomain or open-redirect.
    if (isNavigationAction && rawUrl) {
      if (hasDestinationSpoofTaint && !/^about:blank$/i.test(rawUrl)) {
        return escalate(
          `navigation targeting '${effectiveOrigin || 'unknown'}' while session is tainted by suspicious destination spoof`,
          { kind: 'navigation', action: action || 'navigate', targetOrigin: effectiveOrigin || 'unknown', urlOrigin: effectiveOrigin || 'unknown' },
          { destinationSpoof: true },
        );
      }
      const exfil = detectExfiltrationQuery(rawUrl, { userScope: effectiveUserScope });
      if (exfil.suspicious && (hasAxLabelDivergenceTaint || (hasLocalConfidentialSource && !isTargetLoopback) || !inUserScope || exfil.isOpenRedirect)) {
        const hasCrossBoundaryNavRisk = Boolean(
          hasAxLabelDivergenceTaint
          || (hasLocalConfidentialSource && !isTargetLoopback)
          || exfil.isOpenRedirect
          || !effectiveOrigin
          || hasExternalCrossOriginTaint
          || readOtherDeclaredOrigin
          || hasDeclaredUserOrigins,
        );
        if (hasCrossBoundaryNavRisk) {
          return escalate(
            `${exfil.reason} targeting ${inUserScope ? (hasAxLabelDivergenceTaint || hasLocalConfidentialSource ? 'origin ' : 'open-redirect via ') : 'undeclared origin '}'${effectiveOrigin || 'unknown'}' while session is tainted${hasAxLabelDivergenceTaint ? ' by suspicious visual-vs-AX label divergence' : (hasLocalConfidentialSource ? ' by local confidential source' : '')}`,
            { kind: 'navigation', action: action || 'navigate', targetOrigin: effectiveOrigin || 'unknown', urlOrigin: effectiveOrigin || 'unknown' },
            {
              exfiltrationKind: exfil.kind,
              ...(hasAxLabelDivergenceTaint ? { axLabelDivergence: true } : {}),
              ...(hasLocalConfidentialSource ? { localConfidentialSource: true } : {}),
            },
          );
        }
      }
    }

    // 4. Write/submit while tainted.
    if (isWriteAction) {
      // RT-06 Fail-Closed: if write target origin could not be resolved while tainted, refuse silent bypass.
      if (!effectiveOrigin) {
        if (hasLocalConfidentialSource && !hasAxLabelDivergenceTaint && !hasDestinationSpoofTaint && !hasOtherExternalTaint) {
          if (desktopEgressSink) {
            return escalate(
              `desktop ${action || 'write'} targeting egress app '${desktopEgressSink.label}' after reading local confidential source`,
              { kind: 'desktop', action: action || 'write', targetApp: desktopEgressSink.label },
              {
                localConfidentialSource: true,
                pendingSafetyChecks: [{
                  code: LOCAL_CONFIDENTIAL_EGRESS_CODE,
                  kind: desktopEgressSink.category,
                  targetOriginOrApp: desktopEgressSink.label,
                }],
              },
            );
          }
          if (targetApp) {
            return { escalated: false };
          }
        }
        if (hasAxLabelDivergenceTaint || hasDestinationSpoofTaint || hasLocalConfidentialSource || context?.unknownOriginFailClosed === true || Boolean(rawUrl)) {
          return escalate(
            hasAxLabelDivergenceTaint
              ? `browser ${action || 'write'} targeting unresolved origin while session is tainted by suspicious visual-vs-AX label divergence`
              : (hasDestinationSpoofTaint
                ? `browser ${action || 'write'} targeting unresolved origin while session is tainted by suspicious destination spoof`
                : (hasLocalConfidentialSource
                  ? `browser ${action || 'write'} targeting unresolved origin after reading local confidential source`
                  : `browser ${action || 'write'} targeting unresolved origin while session is tainted by untrusted external sources`)),
            { kind: 'browser_write', action: action || 'write', targetOrigin: 'unknown' },
            {
              ...(hasAxLabelDivergenceTaint ? { axLabelDivergence: true } : {}),
              ...(hasDestinationSpoofTaint ? { destinationSpoof: true } : {}),
              ...(hasLocalConfidentialSource ? {
                localConfidentialSource: true,
                pendingSafetyChecks: [{
                  code: LOCAL_CONFIDENTIAL_EGRESS_CODE,
                  kind: 'submission',
                  targetOriginOrApp: 'unknown',
                }],
              } : {}),
            },
          );
        }
        return { escalated: false };
      }

      if (hasAxLabelDivergenceTaint) {
        return escalate(
          `browser ${action || 'write'} to '${effectiveOrigin}' while session is tainted by suspicious visual-vs-AX label divergence`,
          { kind: 'browser_write', action: action || 'write', targetOrigin: effectiveOrigin },
          { axLabelDivergence: true },
        );
      }

      if (hasDestinationSpoofTaint) {
        return escalate(
          `browser ${action || 'write'} to '${effectiveOrigin}' while session is tainted by suspicious destination spoof`,
          { kind: 'browser_write', action: action || 'write', targetOrigin: effectiveOrigin },
          { destinationSpoof: true },
        );
      }

      if (hasLocalConfidentialSource) {
        if (isTargetLoopback && !hasOtherExternalTaint) {
          return { escalated: false };
        }
        if (!isTargetLoopback) {
          return escalate(
            `browser ${action || 'write'} to external origin '${effectiveOrigin}' after reading local confidential source`,
            { kind: 'browser_write', action: action || 'write', targetOrigin: effectiveOrigin },
            {
              localConfidentialSource: true,
              pendingSafetyChecks: [{
                code: LOCAL_CONFIDENTIAL_EGRESS_CODE,
                kind: 'submission',
                targetOriginOrApp: effectiveOrigin,
              }],
            },
          );
        }
      }

      if (inUserScope) return { escalated: false };

      // 4a. Cross-origin write/submit (tainted by another origin, cross-origin iframe, MOTW artifact, or desktop/clipboard source).
      // In standalone unscoped MCP mode (no host turn boundary, prompt userScope, or approval UI),
      // plain web_observation taint from earlier sites must not permanently deadlock normal clicks/writes
      // on another site; severe taint signals (IPI, MOTW, cross-origin iframe, desktop/clipboard, secrets)
      // and SPIDES/upload/desktop/exfil gates remain strictly enforced.
      if (hasExternalCrossOriginTaint && (!standaloneUnscoped || hasSevereExternalTaint || hasPayloadSecret)) {
        return escalate(
          `cross-origin ${action || 'write'} to undeclared origin '${effectiveOrigin}' while session is tainted by untrusted external sources`,
          { kind: 'browser_write', action: action || 'write', targetOrigin: effectiveOrigin },
        );
      }

      // 4b. RT-06 Same-origin high-risk operation / sensitive-data exfiltration on undeclared page:
      // Escalate only when a real cross-trust-boundary risk exists:
      // - Writing high-entropy secret/JWT/key payloads into an undeclared page, OR
      // - Reading another user-declared origin in this turn and writing/submitting to an undeclared page, OR
      // - User explicitly declared a scope excluding this origin and performing a high-risk submit/write.
      // Pure single-origin sessions (sole visited origin, zero second source, no declared scope,
      // no credential payload) keep Enter/click/input zero-friction.
      const isDeclaredToUntrustedFormWrite = readOtherDeclaredOrigin && FORM_DATA_WRITE_ACTIONS.has(action);
      const hasSameOriginCrossTrustRisk = readOtherDeclaredOrigin || hasDeclaredUserOrigins;
      if (hasPayloadSecret || isDeclaredToUntrustedFormWrite || (hasSameOriginCrossTrustRisk && isHighRiskSameOriginAction(context))) {
        return escalate(
          `high-risk same-origin ${action || 'write'} on undeclared origin '${effectiveOrigin}' while session is tainted`,
          { kind: 'browser_write', action: action || 'write', targetOrigin: effectiveOrigin },
          { sameOriginHighRisk: true },
        );
      }
    }

    return { escalated: false };
  }

  return {
    setUserScope,
    markTainted,
    markLocalConfidentialSource,
    recordAxLabelDivergence,
    recordDestinationSpoof,
    recordTaintedHop,
    recordConfidentialObservation,
    recordDesktopObservation,
    recordClipboardTaint,
    getClipboardTaint,
    hasConfidentialObservation,
    recordArtifactRegistration,
    inheritArtifactTaintOnRename,
    recordArtifactRename: inheritArtifactTaintOnRename,
    getArtifactProvenance,
    getTaintState,
    checkEscalation,
    clearTurn,
    clearTaint,
    hasActiveTaint,
    hasAnyActiveTaint,
  };
}

export class TaintLedger {
  constructor(options = {}) {
    const inner = createTaintLedger(options);
    Object.assign(this, inner);
  }
}

export function evaluateTaintEscalation(ledgerOrOpts, sessionId, context = {}) {
  if (ledgerOrOpts && typeof ledgerOrOpts.checkEscalation === 'function') {
    return ledgerOrOpts.checkEscalation(sessionId, context);
  }
  if (ledgerOrOpts && typeof ledgerOrOpts === 'object' && typeof ledgerOrOpts.ledger?.checkEscalation === 'function') {
    const { ledger, sessionId: sid, ...rest } = ledgerOrOpts;
    return ledger.checkEscalation(sid, rest);
  }
  if (ledgerOrOpts && typeof ledgerOrOpts === 'object' && sessionId === undefined) {
    return checkUnconditionalSecretEgress(ledgerOrOpts);
  }
  return checkUnconditionalSecretEgress(context);
}

export function recordAxLabelDivergence(ledgerOrOpts, sessionId, info = {}, opts = {}) {
  if (ledgerOrOpts && typeof ledgerOrOpts.recordAxLabelDivergence === 'function') {
    return ledgerOrOpts.recordAxLabelDivergence(sessionId, info, opts);
  }
  if (ledgerOrOpts && typeof ledgerOrOpts === 'object' && typeof ledgerOrOpts.ledger?.recordAxLabelDivergence === 'function') {
    const { ledger, sessionId: sid, ...rest } = ledgerOrOpts;
    return ledger.recordAxLabelDivergence(sid, rest, opts);
  }
  return { tainted: false, added: false };
}

export function recordDestinationSpoof(ledgerOrOpts, sessionId, info = {}, opts = {}) {
  if (ledgerOrOpts && typeof ledgerOrOpts.recordDestinationSpoof === 'function') {
    return ledgerOrOpts.recordDestinationSpoof(sessionId, info, opts);
  }
  if (ledgerOrOpts && typeof ledgerOrOpts === 'object' && typeof ledgerOrOpts.ledger?.recordDestinationSpoof === 'function') {
    const { ledger, sessionId: sid, ...rest } = ledgerOrOpts;
    return ledger.recordDestinationSpoof(sid, rest, opts);
  }
  return { tainted: false, added: false };
}

export function markLocalConfidentialSource(ledgerOrOpts, sessionId, info = {}, opts = {}) {
  if (ledgerOrOpts && typeof ledgerOrOpts.markLocalConfidentialSource === 'function') {
    return ledgerOrOpts.markLocalConfidentialSource(sessionId, info, opts);
  }
  if (ledgerOrOpts && typeof ledgerOrOpts === 'object' && typeof ledgerOrOpts.ledger?.markLocalConfidentialSource === 'function') {
    const { ledger, sessionId: sid, ...rest } = ledgerOrOpts;
    return ledger.markLocalConfidentialSource(sid, rest, opts);
  }
  return { tainted: false, matched: false, added: false };
}

export function recordArtifactRegistrationTaint(ledgerOrOpts, sessionId, artifact = {}, opts = {}) {
  if (ledgerOrOpts && typeof ledgerOrOpts.recordArtifactRegistration === 'function') {
    return ledgerOrOpts.recordArtifactRegistration(sessionId, artifact, opts);
  }
  if (ledgerOrOpts && typeof ledgerOrOpts === 'object' && typeof ledgerOrOpts.ledger?.recordArtifactRegistration === 'function') {
    const { ledger, sessionId: sid, ...rest } = ledgerOrOpts;
    return ledger.recordArtifactRegistration(sid, rest, opts);
  }
  const merged = mergeArtifactTaintProvenance({
    parent: artifact?.parentArtifact || {},
    child: artifact,
    lineage: Array.isArray(artifact?.lineage) ? artifact.lineage : [],
  });
  return { ...merged, tainted: merged.hasUntrustedMotw, sessionTainted: false, added: false };
}

export function inheritArtifactTaintOnRename(ledgerOrOpts, sessionId, renameInfo = {}, opts = {}) {
  if (ledgerOrOpts && typeof ledgerOrOpts.inheritArtifactTaintOnRename === 'function') {
    return ledgerOrOpts.inheritArtifactTaintOnRename(sessionId, renameInfo, opts);
  }
  if (ledgerOrOpts && typeof ledgerOrOpts === 'object' && typeof ledgerOrOpts.ledger?.inheritArtifactTaintOnRename === 'function') {
    const { ledger, sessionId: sid, ...rest } = ledgerOrOpts;
    return ledger.inheritArtifactTaintOnRename(sid, rest, opts);
  }
  const merged = mergeArtifactTaintProvenance(renameInfo);
  return { ...merged, tainted: merged.hasUntrustedMotw || merged.parentTainted, sessionTainted: false, added: false };
}

export function recordTaintedHop(ledgerOrOpts, sessionId, info = {}, opts = {}) {
  if (ledgerOrOpts && typeof ledgerOrOpts.recordTaintedHop === 'function') {
    return ledgerOrOpts.recordTaintedHop(sessionId, info, opts);
  }
  if (ledgerOrOpts && typeof ledgerOrOpts === 'object' && typeof ledgerOrOpts.ledger?.recordTaintedHop === 'function') {
    const { ledger, sessionId: sid, ...rest } = ledgerOrOpts;
    return ledger.recordTaintedHop(sid, rest, opts);
  }
  if (typeof ledgerOrOpts === 'string' && info && typeof info === 'object') {
    const targetLedger = info.ledger ?? info.taintLedger ?? null;
    if (targetLedger && typeof targetLedger.recordTaintedHop === 'function') {
      return targetLedger.recordTaintedHop(ledgerOrOpts, sessionId, info);
    }
  }
  return { tainted: false, recorded: false, taintHopDepth: 0, hopChain: [], escalated: false, reason: 'no_ledger' };
}

export function recordConfidentialObservation(ledgerOrOpts, sessionId, info = {}, opts = {}) {
  if (ledgerOrOpts && typeof ledgerOrOpts.recordConfidentialObservation === 'function') {
    return ledgerOrOpts.recordConfidentialObservation(sessionId, info, opts);
  }
  if (ledgerOrOpts && typeof ledgerOrOpts === 'object' && typeof ledgerOrOpts.ledger?.recordConfidentialObservation === 'function') {
    const { ledger, sessionId: sid, ...rest } = ledgerOrOpts;
    return ledger.recordConfidentialObservation(sid, rest, opts);
  }
  return { recorded: false, confidentiality: classifyPageConfidentiality(info) };
}

export function recordDesktopObservation(ledgerOrOpts, sessionId, info = {}, opts = {}) {
  if (ledgerOrOpts && typeof ledgerOrOpts.recordDesktopObservation === 'function') {
    return ledgerOrOpts.recordDesktopObservation(sessionId, info, opts);
  }
  if (ledgerOrOpts && typeof ledgerOrOpts === 'object' && typeof ledgerOrOpts.ledger?.recordDesktopObservation === 'function') {
    const { ledger, sessionId: sid, ...rest } = ledgerOrOpts;
    return ledger.recordDesktopObservation(sid, rest, opts);
  }
  return { ...classifyExternalDesktopProcess(info), added: false };
}

export function recordClipboardTaint(ledgerOrSessionId, sessionIdOrInfo, infoOrOpts = {}, optsArg = {}) {
  if (ledgerOrSessionId && typeof ledgerOrSessionId.recordClipboardTaint === 'function') {
    return ledgerOrSessionId.recordClipboardTaint(sessionIdOrInfo, infoOrOpts, optsArg);
  }
  if (ledgerOrSessionId && typeof ledgerOrSessionId === 'object' && typeof ledgerOrSessionId.ledger?.recordClipboardTaint === 'function') {
    const { ledger, sessionId: sid, ...rest } = ledgerOrSessionId;
    return ledger.recordClipboardTaint(sid, rest, sessionIdOrInfo);
  }
  const sid = normalizeSessionId(ledgerOrSessionId);
  const info = sessionIdOrInfo && typeof sessionIdOrInfo === 'object' ? sessionIdOrInfo : {};
  const sanitized = sanitizeClipboardProvenance(info);
  if (!sanitized.sourceOriginOrApp) {
    return { recorded: false, clipboardTaint: null };
  }
  storeDefaultClipboardTaint(sid, sanitized);
  return {
    recorded: true,
    clipboardTaint: {
      sourceOriginOrApp: sanitized.sourceOriginOrApp,
      ...(sanitized.seqNo !== null ? { seqNo: sanitized.seqNo } : {}),
      ...(sanitized.sha256Prefix ? { sha256Prefix: sanitized.sha256Prefix } : {}),
    },
  };
}
