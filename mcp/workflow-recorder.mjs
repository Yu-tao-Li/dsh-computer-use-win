import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  DRAFT_ID_RE,
  computeDraftDigest,
  computeWorkflowDigest,
  draftsDir,
  testCasesRoot
} from './workflow-digest.mjs';
import {
  DYNAMIC_ID_RE,
  HASHED_CLASS_PATTERNS,
  HASH_SUFFIX_RE,
  IME_TRAILING_ENTER_WINDOW_MS,
  MAX_SHADOW_DEPTH,
  TAILWIND_ARBITRARY_RE,
  TAILWIND_UTILITY_RE,
  buildSelectorBundle,
  classifyInputPii,
  compressRecordedSteps,
  isImeComposingEvent,
  scrubTextHintForPii
} from './selector-bundle.mjs';

export {
  DRAFT_ID_RE,
  computeDraftDigest,
  computeWorkflowDigest,
  draftsDir,
  testCasesRoot
};

export const MAX_WORKFLOW_STEPS = 100;
export const MAX_SELECTOR_LENGTH = 300;
const MAX_BINDING_PAYLOAD_BYTES = 8192;
const MAX_EVENTS_PER_SESSION = 500;
const MAX_EVENTS_PER_SECOND = 60;
const CLICK_NAVIGATION_WINDOW_MS = 1500;

export const RISKY_KEYWORDS_RE = /\b(?:submit|pay|payment|order|buy|purchase|checkout|send|delete|remove|transfer|confirm|publish)\b|提交|下单|支付|付款|发送|删除|确认|购买|转账|发布/i;
const SENSITIVE_FIELD_RE = /\b(?:password|passwd|pwd|otp|one[-_ ]?time|totp|verification[-_ ]?code|pin|cvv|cvc|secret|token|cc-number|cc-csc|cc-exp|cc-name)\b|密码|验证码|口令|密钥/i;
const JWT_SEGMENT_RE = /^[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/;
const LONG_HEX_SEGMENT_RE = /^[a-f0-9]{24,}$/i;
const UUID_SEGMENT_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const READABLE_STATIC_SEGMENT_RE = /^[a-z]+(?:[-_][a-z]+)*[-_.]?(?:v?\d{1,4}(?:\.\d{1,3})*|20\d{2}(?:q[1-4])?)$/i;
const MIXED_TOKEN_CHARS_RE = /^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9._~-]{12,}$/;
const EMAIL_SEGMENT_RE = /^[^@\s/]+@[^@\s/]+\.[^@\s/]+$/;
const SENSITIVE_PATH_PREFIXES = new Set(['token', 'reset', 'auth', 'code', 'session', 'verify', 'invite', 'key']);
const DYNAMIC_NUMERIC_SEGMENT_RE = /^\d+$/;
const DYNAMIC_DATE_SEGMENT_RE = /^(?:19|20)\d{2}[-_.](?:0?[1-9]|1[0-2])(?:[-_.](?:0?[1-9]|[12]\d|3[01]))?$/;
const COMPACT_DATE_SEGMENT_RE = /^(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/;
const ROUTE_SENSITIVE_QUERY_RE =
  /(?:^|[-_.])(?:token|key|apikey|sig|sign|signature|auth|oauth|session|sessid|sid|code|otp|ticket|pass|passwd|password|pwd|secret|cookie|cookies|jwt|email|phone|mobile|card|cvv|cvc|iban|ssn|passport|bearer|credential)(?:$|[-_.])|(?:token|apikey|passwd|password|secret|cookie|jwt|session|oauth|bearer|creditcard|bankcard|idcard)/i;
const BENIGN_ROUTE_QUERY_KEY_RE =
  /^(?:utm_[a-z0-9_]+|fbclid|gclid|msclkid|mc_cid|mc_eid|spm|spm_id_from|vd_source|from|ref|referrer|share_source|_t|_ts|ts|cachebust|cb)$/i;
const BENIGN_ROUTE_HASH_RE =
  /^#(?:top|main|content|header|footer|start|end|nav|results|summary|(?:section|anchor|heading|part|step|item)[-_][A-Za-z0-9_-]{1,32})?$/i;

export function normalizeRouteSegmentForMatch(seg) {
  const s = String(seg ?? '');
  if (!s) return '';
  if (s === ':token' || s === ':num' || s === ':date') return s;
  if (DYNAMIC_DATE_SEGMENT_RE.test(s)) return ':date';
  if (DYNAMIC_NUMERIC_SEGMENT_RE.test(s)) return ':num';
  return s;
}

export function routeSegmentsMatch(actualSeg, expectedSeg) {
  if (expectedSeg === ':token') return true;
  if (actualSeg === ':token') return false;
  if (actualSeg === expectedSeg) return true;
  const expNorm = normalizeRouteSegmentForMatch(expectedSeg);
  const actNorm = normalizeRouteSegmentForMatch(actualSeg);
  if (expNorm === ':num') return actNorm === ':num';
  if (expNorm === ':date') {
    return actNorm === ':date' || (actNorm === ':num' && COMPACT_DATE_SEGMENT_RE.test(actualSeg));
  }
  return false;
}

export function isBenignRouteQueryKey(rawName) {
  const name = String(rawName ?? '').trim();
  if (!name || ROUTE_SENSITIVE_QUERY_RE.test(name)) return false;
  return BENIGN_ROUTE_QUERY_KEY_RE.test(name);
}

export function isBenignRouteHash(rawHash) {
  const hash = String(rawHash ?? '').trim();
  if (!hash || hash === '#') return true;
  if (ROUTE_SENSITIVE_QUERY_RE.test(hash.slice(1))) return false;
  return BENIGN_ROUTE_HASH_RE.test(hash);
}
const INVISIBLE_RISK_STRIP_RE =
  /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u2800\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]|\p{Cf}/gu;
const WRITE_CLICK_SEMANTIC_RE =
  /\b(?:save|create|update|post|upload|grant|revoke|reset|approve|reject|archive|close|merge|deploy|format|erase|wipe|uninstall|purge|drop|destroy|overwrite)\b|保存|新建|创建|修改|更新|上传|授权|撤销|重置|审批|驳回|归档|合并|部署|格式化|清空|卸载|销毁|覆盖/i;
const READONLY_NAV_ROLES = new Set(['tab', 'treeitem', 'option']);
const READONLY_NAV_LABEL_RE =
  /^(?:filter|sort|view|details?|overview|next|prev(?:ious)?|back|all|tabs?|search|find|expand|collapse|more|筛选|过滤|排序|查看|详情|概览|总览|下一页|上一页|返回|全部|搜索|查找|展开|收起|更多)(?:\s+[\p{L}\p{N}_-]{1,20})?$/iu;

function stripInvisibleForClickRisk(value) {
  return String(value ?? '')
    .replace(INVISIBLE_RISK_STRIP_RE, '')
    .normalize('NFKC')
    .replace(/\s+/gu, ' ')
    .trim();
}

function isOpaqueMixedTokenSegment(segment) {
  const seg = String(segment ?? '');
  if (!seg || seg.length < 12) return false;
  if (UUID_SEGMENT_RE.test(seg)) return true;
  if (!MIXED_TOKEN_CHARS_RE.test(seg)) return false;
  // Do not over-redact human-readable static routes like /dashboard2026 or /release-v2026.
  if (READABLE_STATIC_SEGMENT_RE.test(seg)) return false;
  if (seg.length >= 16) return true;
  let transitions = 0;
  let prevKind = 0;
  for (const ch of seg) {
    const kind = /[A-Za-z]/.test(ch) ? 1 : /\d/.test(ch) ? 2 : 0;
    if (kind && prevKind && kind !== prevKind) transitions++;
    if (kind) prevKind = kind;
  }
  return transitions >= 3;
}

function isSafeTitle(title) {
  if (typeof title !== 'string') return false;
  const trimmed = title.trim();
  if (!trimmed) return false;
  if (/^(?:https?|file|about|chrome|edge):\/\//i.test(trimmed)) return false;
  if (/^[a-z0-9.-]+(?::\d+)?\//i.test(trimmed)) return false;
  if (/[?#].*=/.test(trimmed)) return false;
  return true;
}

export function sanitizeUrlForWorkflow(rawUrl) {
  const text = String(rawUrl ?? '').trim();
  if (!text) throw Error('INVALID_WORKFLOW_URL: URL is empty.');
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw Error('INVALID_WORKFLOW_URL: invalid URL.');
  }
  const protocol = parsed.protocol.toLowerCase();
  if (!['http:', 'https:', 'file:'].includes(protocol)) {
    throw Error(`INVALID_WORKFLOW_URL: unsupported protocol ${protocol}`);
  }
  const rawAfterScheme = text.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
  if (protocol === 'file:') {
    const fileAuthority = rawAfterScheme.split(/[/?#\\]/)[0];
    if (parsed.hostname || fileAuthority) {
      throw Error('INVALID_WORKFLOW_URL: remote file:// authority is not allowed.');
    }
  }
  const rawAfterAuthority = protocol === 'file:'
    ? rawAfterScheme
    : rawAfterScheme.replace(/^[^/?#\\]*/, '');
  const hasRawQueryOrHash = Boolean(parsed.search || parsed.hash || /[?#]/.test(rawAfterAuthority));
  let queryOrHashRedacted = false;
  if (hasRawQueryOrHash) {
    if (parsed.hash && !isBenignRouteHash(parsed.hash)) {
      queryOrHashRedacted = true;
    }
    if (!queryOrHashRedacted && parsed.search) {
      for (const key of parsed.searchParams.keys()) {
        if (!isBenignRouteQueryKey(key)) {
          queryOrHashRedacted = true;
          break;
        }
      }
    }
  }
  parsed.username = '';
  parsed.password = '';
  parsed.search = '';
  parsed.hash = '';

  let pathRedacted = false;
  const rawPath = rawAfterAuthority.split(/[?#]/)[0] || '/';
  if (rawPath.includes('\\')) {
    throw Error('INVALID_WORKFLOW_URL: unsafe backslash in URL path.');
  }
  const rawSegments = rawPath.split('/');
  const decodedSegments = rawSegments.map((seg) => {
    if (!seg) return '';
    let decoded;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      throw Error('INVALID_WORKFLOW_URL: malformed percent-encoding in URL path.');
    }
    if (
      decoded === '.' ||
      decoded === '..' ||
      /[\\/\x00-\x1f\x7f]/.test(decoded) ||
      /%[0-9a-f]{2}/i.test(decoded)
    ) {
      throw Error('INVALID_WORKFLOW_URL: unsafe encoded path segment.');
    }
    return decoded;
  });
  const redactedSegments = decodedSegments.map((decoded, idx) => {
    if (!decoded) return '';
    const raw = rawSegments[idx];
    const prev = idx > 0 ? decodedSegments[idx - 1].toLowerCase() : '';
    if (
      SENSITIVE_PATH_PREFIXES.has(prev) ||
      JWT_SEGMENT_RE.test(decoded) ||
      JWT_SEGMENT_RE.test(raw) ||
      LONG_HEX_SEGMENT_RE.test(decoded) ||
      LONG_HEX_SEGMENT_RE.test(raw) ||
      isOpaqueMixedTokenSegment(decoded) ||
      isOpaqueMixedTokenSegment(raw) ||
      EMAIL_SEGMENT_RE.test(decoded) ||
      EMAIL_SEGMENT_RE.test(raw)
    ) {
      pathRedacted = true;
      return ':token';
    }
    return decoded === ':token' ? ':token' : /^[A-Za-z0-9._~:-]+$/.test(decoded) ? decoded : encodeURIComponent(decoded);
  });
  const safePath = redactedSegments.join('/') || '/';
  const generalizedPath =
    redactedSegments.map((seg) => (seg ? normalizeRouteSegmentForMatch(seg) : '')).join('/') || '/';

  if (protocol === 'file:') {
    return {
      urlTemplate: `file://${safePath}`,
      routeTemplate: `file://${generalizedPath}`,
      origin: 'file://',
      pathname: safePath,
      pathRedacted,
      queryOrHashRedacted
    };
  }
  return {
    urlTemplate: `${parsed.origin}${safePath}`,
    routeTemplate: `${parsed.origin}${generalizedPath}`,
    origin: parsed.origin,
    pathname: safePath,
    pathRedacted,
    queryOrHashRedacted
  };
}

export function generalizeWorkflowRoute(rawUrl) {
  return sanitizeUrlForWorkflow(rawUrl).routeTemplate;
}

export function parseWorkflowRoute(rawUrl) {
  try {
    const sanitized = sanitizeUrlForWorkflow(rawUrl);
    const segments = sanitized.pathname.slice(1).split('/');
    const normalizedSegments = segments.map((seg) => (seg ? normalizeRouteSegmentForMatch(seg) : ''));
    return {
      origin: sanitized.origin,
      segments,
      normalizedSegments,
      urlTemplate: sanitized.urlTemplate,
      routeTemplate: sanitized.routeTemplate,
      queryOrHashRedacted: sanitized.queryOrHashRedacted
    };
  } catch {
    return null;
  }
}

export function routeMatchesTemplate(actualUrl, expectedUrlTemplate, options = {}) {
  const actual = parseWorkflowRoute(actualUrl);
  const expected = parseWorkflowRoute(expectedUrlTemplate);
  if (!actual || !expected) return false;
  if (actual.origin !== expected.origin) return false;
  if (actual.segments.length !== expected.segments.length) return false;
  for (let i = 0; i < expected.segments.length; i++) {
    if (!routeSegmentsMatch(actual.segments[i], expected.segments[i])) return false;
  }
  if (actual.queryOrHashRedacted) {
    let parsedActual;
    try {
      parsedActual = new URL(String(actualUrl ?? ''));
    } catch {
      return false;
    }
    if (parsedActual.hash && !isBenignRouteHash(parsedActual.hash)) {
      return false;
    }
    const allowedQuery = new Set(Array.isArray(options?.allowedQueryKeys) ? options.allowedQueryKeys : []);
    for (const key of parsedActual.searchParams.keys()) {
      if (ROUTE_SENSITIVE_QUERY_RE.test(key)) return false;
      if (allowedQuery.has(key)) continue;
      if (isBenignRouteQueryKey(key)) continue;
      return false;
    }
  }
  return true;
}

export function routeMatchesPrefix(actualUrl, expectedUrlPrefix) {
  const actual = parseWorkflowRoute(actualUrl);
  const expected = parseWorkflowRoute(expectedUrlPrefix);
  if (!actual || !expected) return false;
  if (actual.origin !== expected.origin) return false;
  const endsWithSlash = expected.segments.at(-1) === '';
  const length = expected.segments.length - Number(endsWithSlash);
  if (actual.segments.length < expected.segments.length) return false;
  for (let i = 0; i < length; i++) {
    if (!routeSegmentsMatch(actual.segments[i], expected.segments[i])) return false;
  }
  return true;
}

export function nextNeutralInputKey(usedKeys = new Set()) {
  for (let n = 1; ; n++) {
    const candidate = `field_${n}`;
    if (!usedKeys.has(candidate)) {
      usedKeys.add(candidate);
      return candidate;
    }
  }
}

export function isSensitiveFieldMeta({ inputType = '', autocomplete = '', name = '', id = '', ariaLabel = '', placeholder = '', selector = '' } = {}) {
  const type = String(inputType).toLowerCase();
  if (type === 'password' || type === 'hidden') return true;
  const acTokens = String(autocomplete).toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (
    acTokens.some(
      (tok) => tok === 'current-password' || tok === 'new-password' || tok === 'one-time-code' || tok.startsWith('cc-')
    )
  ) {
    return true;
  }
  const combined = [name, id, ariaLabel, placeholder, selector].filter(Boolean).join(' ');
  return SENSITIVE_FIELD_RE.test(combined);
}

export function detectRiskyStep({ selector = '', fallbackSelectors = [], textHint = '', ariaLabel = '', name = '', id = '', isSubmit = false, inputType = '', tag = '', role = '' } = {}) {
  if (isSubmit) return { risky: true, riskReason: 'form_submit' };
  const loweredTag = String(tag).toLowerCase();
  const loweredType = String(inputType).toLowerCase();
  const loweredRole = String(role).toLowerCase();
  if ((loweredTag === 'button' || loweredTag === 'input') && loweredType === 'submit') {
    return { risky: true, riskReason: 'submit_button' };
  }
  const allSelectors = [selector, ...(Array.isArray(fallbackSelectors) ? fallbackSelectors : [])].filter(Boolean);
  const combined = stripInvisibleForClickRisk(
    [textHint, ariaLabel, name, id, ...allSelectors]
      .filter(Boolean)
      .join(' ')
  );
  if (RISKY_KEYWORDS_RE.test(combined)) {
    return { risky: true, riskReason: 'sensitive_action_label' };
  }
  const selectorJoined = allSelectors.join(' ');
  const isButtonLike =
    loweredTag === 'button' ||
    (loweredTag === 'input' && (loweredType === 'button' || loweredType === 'image')) ||
    loweredRole === 'button' ||
    /(?:^|[\s>+~])button(?=$|[.#[:\s>+~])/i.test(selectorJoined) ||
    /input\[type=(?:["'](?:button|image)["']|(?:button|image))\]/i.test(selectorJoined) ||
    /\[role=(?:["']button["']|button)\]/i.test(selectorJoined);
  const hasLabel =
    Boolean(cleanTextHint(textHint) || cleanTextHint(ariaLabel) || cleanTextHint(name)) ||
    /\[aria-label=(?:["'][^"']+["']|[^"'\]\s]+)\]/i.test(selectorJoined) ||
    /\[name=(?:["'][^"']+["']|[^"'\]\s]+)\]/i.test(selectorJoined);
  if (isButtonLike && !hasLabel) {
    return { risky: true, riskReason: 'unlabeled_button_click' };
  }
  return { risky: false };
}

export function isReadonlyNavClickCandidate(meta = {}) {
  const specific = detectRiskyStep(meta);
  if (specific.risky) return false;
  const combined = stripInvisibleForClickRisk(
    [meta.textHint, meta.ariaLabel, meta.name, meta.id, meta.selector, ...(Array.isArray(meta.fallbackSelectors) ? meta.fallbackSelectors : [])]
      .filter(Boolean)
      .join(' ')
  );
  if (RISKY_KEYWORDS_RE.test(combined) || WRITE_CLICK_SEMANTIC_RE.test(combined)) return false;
  const label = stripInvisibleForClickRisk(meta.ariaLabel || meta.textHint || '');
  if (!label) return false;
  const loweredTag = String(meta.tag ?? '').toLowerCase();
  const loweredRole = String(meta.role ?? '').toLowerCase();
  if (READONLY_NAV_ROLES.has(loweredRole)) return true;
  if (loweredTag === 'a' || loweredRole === 'link') return true;
  if (READONLY_NAV_LABEL_RE.test(label)) return true;
  return false;
}

export function classifyWorkflowClickRisk(meta = {}) {
  const specific = detectRiskyStep(meta);
  if (specific.risky) return specific;
  return { risky: true, riskReason: 'interactive_click' };
}

export function cleanTextHint(value, maxLen = 80) {
  const text = String(value ?? '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim();
  if (!text) return undefined;
  return text.length > maxLen ? text.slice(0, maxLen) : text;
}

function cleanSelectorList(primary, fallbacks = []) {
  const valid = (sel) => typeof sel === 'string' && sel.trim().length > 0 && sel.length <= MAX_SELECTOR_LENGTH && !/[\x00-\x1f\x7f]/.test(sel);
  const out = [];
  for (const cand of [primary, ...(Array.isArray(fallbacks) ? fallbacks : [])]) {
    if (!valid(cand)) continue;
    const trimmed = cand.trim();
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return {
    selector: out[0] ?? '',
    fallbackSelectors: out.slice(1, 4)
  };
}

export function buildDraftParameters(steps = []) {
  const seen = new Map();
  for (const step of steps) {
    if ((step?.type === 'set_value' || step?.type === 'desktop_set_value') && typeof step.inputKey === 'string' && step.inputKey) {
      if (!seen.has(step.inputKey)) {
        seen.set(step.inputKey, {
          key: step.inputKey,
          inputType: step.inputType || 'text',
          sensitive: step.sensitive === true,
          required: step.required !== false,
          ...(step.piiMask ? { piiMask: step.piiMask } : {})
        });
      } else {
        const cur = seen.get(step.inputKey);
        if (step.sensitive) cur.sensitive = true;
        if (step.piiMask && !cur.piiMask) cur.piiMask = step.piiMask;
      }
      continue;
    }
    if (step?.type === 'navigate' && Array.isArray(step.queryParams)) {
      for (const spec of step.queryParams) {
        const paramKey = typeof spec?.paramKey === 'string' ? spec.paramKey : '';
        if (!paramKey || seen.has(paramKey)) continue;
        seen.set(paramKey, {
          key: paramKey,
          inputType: 'query',
          sensitive: false,
          required: spec.required === true
        });
      }
      continue;
    }
    if (step?.type === 'click' && step.targetTextParam && typeof step.targetTextParam === 'object') {
      const paramKey = typeof step.targetTextParam.paramKey === 'string' ? step.targetTextParam.paramKey : '';
      if (paramKey && !seen.has(paramKey)) {
        seen.set(paramKey, {
          key: paramKey,
          inputType: 'text_target',
          sensitive: false,
          required: step.targetTextParam.required !== false
        });
      }
    }
  }
  return [...seen.values()];
}

export function createDraftObject({
  draftId = `draft-${randomUUID()}`,
  source = 'recorded',
  title = 'Recorded browser workflow',
  description,
  expectedOrigin = '',
  expectedRoute = '',
  expectedRouteQueryOrHashRedacted = false,
  expectedTitleHint,
  viewport,
  steps = [],
  now = new Date()
} = {}) {
  if (!DRAFT_ID_RE.test(draftId)) throw Error('INVALID_DRAFT_ID: invalid draftId.');
  const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const cleanedSteps = steps.slice(0, MAX_WORKFLOW_STEPS);
  const parameters = buildDraftParameters(cleanedSteps);
  const hasRiskySteps = cleanedSteps.some((s) => s.risky === true);
  const hasManualBarriers = cleanedSteps.some((s) => s.type === 'manual_barrier');
  return {
    version: 2,
    kind: 'browser_workflow_draft',
    draftId,
    source: source === 'devtools' ? 'devtools' : 'recorded',
    title: cleanTextHint(title, 180) || 'Browser workflow',
    ...(description ? { description: cleanTextHint(description, 500) } : {}),
    createdAt: timestamp,
    updatedAt: timestamp,
    expectedOrigin: expectedOrigin || '',
    ...(expectedRoute ? { expectedRoute } : {}),
    ...(expectedRouteQueryOrHashRedacted ? { expectedRouteQueryOrHashRedacted: true } : {}),
    ...(expectedTitleHint && isSafeTitle(expectedTitleHint) ? { expectedTitleHint: cleanTextHint(expectedTitleHint, 120) } : {}),
    ...(viewport && Number.isInteger(viewport.width) && Number.isInteger(viewport.height) ? { viewport: { width: viewport.width, height: viewport.height } } : {}),
    parameters,
    hasRiskySteps,
    hasManualBarriers,
    steps: cleanedSteps
  };
}

export function summarizeDraft(draft, { includeMetadata = false } = {}) {
  return {
    draftId: draft.draftId,
    kind: draft.kind || 'browser_workflow_draft',
    ...(includeMetadata ? { title: cleanTextHint(draft.title, 180) || '' } : {}),
    ...(includeMetadata && draft.description ? { description: cleanTextHint(draft.description, 500) } : {}),
    source: draft.source,
    createdAt: draft.createdAt,
    updatedAt: draft.updatedAt,
    expectedOrigin: draft.expectedOrigin || '',
    ...(Array.isArray(draft.surfaces) && draft.surfaces.length ? { surfaces: draft.surfaces } : {}),
    ...(Array.isArray(draft.desktopApps) && draft.desktopApps.length ? { desktopApps: draft.desktopApps } : {}),
    ...(Array.isArray(draft.artifacts) && draft.artifacts.length ? { artifacts: draft.artifacts } : {}),
    stepCount: Array.isArray(draft.steps) ? draft.steps.length : 0,
    parameters: (Array.isArray(draft.parameters) ? draft.parameters : []).map((p) => ({
      key: p.key,
      inputType: p.inputType || 'text',
      sensitive: p.sensitive === true,
      required: p.required !== false,
      ...(includeMetadata && p.displayLabel ? { displayLabel: p.displayLabel } : {}),
      ...(includeMetadata && p.description ? { description: p.description } : {}),
      ...(p.piiMask ? { piiMask: p.piiMask } : {})
    })),
    hasRiskySteps: draft.hasRiskySteps === true,
    hasManualBarriers: draft.hasManualBarriers === true,
    steps: (draft.steps ?? []).map((step, index) => ({
      step: index + 1,
      type: step.type,
      ...(step.surface ? { surface: step.surface } : {}),
      ...(step.inputKey ? { inputKey: step.inputKey, sensitive: step.sensitive === true } : {}),
      ...(step.valueFrom ? { valueFrom: step.valueFrom } : {}),
      ...(step.producesArtifact ? { producesArtifact: step.producesArtifact } : {}),
      ...(step.artifactArg ? { artifactArg: step.artifactArg } : {}),
      ...(step.key ? { key: step.key } : {}),
      ...(step.reason ? { reason: step.reason } : {}),
      ...(step.risky ? { risky: true, riskReason: step.riskReason } : {})
    }))
  };
}

function draftFilePath(draftId, env = process.env) {
  if (!DRAFT_ID_RE.test(String(draftId ?? ''))) throw Error('INVALID_TEST_CASE: invalid draftId.');
  return path.join(draftsDir(env), `${draftId}.json`);
}

export async function writeDraft(draft, env = process.env) {
  const dir = draftsDir(env);
  await mkdir(dir, { recursive: true });
  const file = draftFilePath(draft.draftId, env);
  const tmp = path.join(dir, `.pending-${randomUUID()}.json`);
  const payload = JSON.stringify(draft, null, 2) + '\n';
  if (Buffer.byteLength(payload, 'utf8') > 262144) {
    throw Error('INVALID_TEST_CASE: workflow draft exceeds 256 KiB.');
  }
  const handle = await open(tmp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, file);
  } finally {
    await unlink(tmp).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  return file;
}

const SUPPORTED_DRAFT_KINDS = new Set([
  'browser_workflow_draft',
  'desktop_workflow_draft',
  'mixed_workflow_draft',
]);

export async function getDraft(draftId, env = process.env) {
  const file = draftFilePath(draftId, env);
  let text;
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > 262144) throw Error('INVALID_TEST_CASE: invalid draft file.');
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') throw Error(`WORKFLOW_DRAFT_NOT_FOUND: ${draftId}`);
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw Error('INVALID_TEST_CASE: malformed workflow draft JSON.');
  }
  if (!parsed || parsed.version !== 2 || !SUPPORTED_DRAFT_KINDS.has(parsed.kind) || parsed.draftId !== draftId || !Array.isArray(parsed.steps)) {
    throw Error('INVALID_TEST_CASE: unsupported workflow draft.');
  }
  return parsed;
}

export async function listDrafts(env = process.env, { includeMetadata = false } = {}) {
  const dir = draftsDir(env);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return { drafts: [], skipped: 0 };
    throw error;
  }
  const drafts = [];
  let skipped = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
    const draftId = entry.name.slice(0, -5);
    if (!DRAFT_ID_RE.test(draftId)) {
      skipped++;
      continue;
    }
    try {
      const draft = await getDraft(draftId, env);
      drafts.push({
        draftId: draft.draftId,
        ...(includeMetadata ? { title: cleanTextHint(draft.title, 180) || '' } : {}),
        ...(includeMetadata && draft.description ? { description: cleanTextHint(draft.description, 500) } : {}),
        kind: draft.kind,
        source: draft.source,
        expectedOrigin: draft.expectedOrigin || '',
        ...(Array.isArray(draft.surfaces) && draft.surfaces.length ? { surfaces: draft.surfaces } : {}),
        ...(Array.isArray(draft.desktopApps) && draft.desktopApps.length ? { desktopApps: draft.desktopApps } : {}),
        ...(Array.isArray(draft.artifacts) && draft.artifacts.length ? { artifactCount: draft.artifacts.length } : {}),
        stepCount: draft.steps.length,
        hasRiskySteps: draft.hasRiskySteps === true,
        hasManualBarriers: draft.hasManualBarriers === true,
        updatedAt: draft.updatedAt
      });
    } catch {
      skipped++;
    }
  }
  drafts.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return { drafts, skipped };
}

export async function discardDraft(draftId, env = process.env) {
  const file = draftFilePath(draftId, env);
  try {
    await unlink(file);
    return { discarded: draftId };
  } catch (error) {
    if (error.code === 'ENOENT') throw Error(`WORKFLOW_DRAFT_NOT_FOUND: ${draftId}`);
    throw error;
  }
}

const TRACE_ARTIFACT_ID_RE = /^(?:\$artifact:)?(art_[0-9a-f]{8})$/i;
const TRACE_SAFE_EXT_RE = /^\.[a-z0-9]{1,12}$/i;
const TRACE_SHA256_RE = /^[a-f0-9]{16,128}$/i;
const TURN_TRACE_DEFAULT_MAX = 200;
const TURN_TRACE_LOCK_WAIT_MS = 1500;
const TURN_TRACE_LOCK_STALE_MS = 15000;
const TURN_TRACE_ALLOWED_ACTIONS = new Set([
  'navigate',
  'click',
  'double_click',
  'invoke',
  'set_value',
  'type_text',
  'select',
  'keypress',
  'focus',
  'manual_barrier',
  'launch_app',
  'activate_window',
  'desktop_launch',
  'desktop_activate_window',
  'desktop_click',
  'desktop_double_click',
  'desktop_invoke',
  'desktop_set_value',
  'desktop_type_text',
  'desktop_keypress',
  'desktop_wait_for',
  'browser_download_verified'
]);
const TURN_TRACE_FORBIDDEN_RAW_KEYS = new Set([
  'value',
  'rawValue',
  'rawValues',
  'text',
  'password',
  'inputValue',
  'typedText',
  'inputText',
  'clipboard',
  'rawArgs',
  'secret',
  'token',
  'cookie',
  'cookies',
  'authorization'
]);

const SYNC_SLEEP_ARR = typeof SharedArrayBuffer === 'function' && typeof Atomics?.wait === 'function'
  ? new Int32Array(new SharedArrayBuffer(4))
  : null;

function sleepSyncMs(ms) {
  const wait = Math.max(1, Math.min(200, Math.trunc(ms)));
  if (SYNC_SLEEP_ARR) {
    try {
      Atomics.wait(SYNC_SLEEP_ARR, 0, 0, wait);
      return;
    } catch {}
  }
  const end = Date.now() + wait;
  while (Date.now() < end) {
    // Bounded fallback spin only when Atomics.wait is unavailable.
  }
}

function withTurnTraceLockSync(traceFile, fn) {
  mkdirSync(path.dirname(traceFile), { recursive: true });
  const lockFile = `${traceFile}.lock`;
  const deadline = Date.now() + TURN_TRACE_LOCK_WAIT_MS;
  let fd = -1;
  while (true) {
    try {
      fd = openSync(lockFile, 'wx', 0o600);
      try {
        writeFileSync(fd, `${process.pid}:${Date.now()}\n`, 'utf8');
      } catch {}
      closeSync(fd);
      fd = -1;
      break;
    } catch (error) {
      if (fd >= 0) {
        try { closeSync(fd); } catch {}
        fd = -1;
      }
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error;
      try {
        const st = statSync(lockFile);
        if (Date.now() - st.mtimeMs > TURN_TRACE_LOCK_STALE_MS) {
          unlinkSync(lockFile);
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) {
        throw Error('TURN_TRACE_LOCK_TIMEOUT: timed out waiting for turn-trace.jsonl lock.');
      }
      sleepSyncMs(15);
    }
  }
  try {
    return fn();
  } finally {
    try { unlinkSync(lockFile); } catch {}
  }
}

function traceFileNeedsLeadingNewlineSync(file, size) {
  if (!size) return false;
  let fd = -1;
  try {
    fd = openSync(file, 'r');
    const tail = Buffer.alloc(1);
    const bytesRead = readSync(fd, tail, 0, 1, size - 1);
    return bytesRead === 1 && tail[0] !== 0x0a;
  } catch {
    return false;
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch {}
    }
  }
}

function atomicWriteLinesSync(file, lines) {
  const tmpFile = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpFile, (lines.length ? lines.join('\n') + '\n' : ''), { encoding: 'utf8', mode: 0o600 });
  try {
    let renamed = false;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        renameSync(tmpFile, file);
        renamed = true;
        break;
      } catch (err) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(err?.code) || attempt >= 5) throw err;
        sleepSyncMs(20);
      }
    }
    if (!renamed) throw Error('rename_failed');
  } catch (err) {
    try { unlinkSync(tmpFile); } catch {}
    throw err;
  }
}

function stripForbiddenTurnTraceFields(node) {
  if (node === null || node === undefined) return node;
  if (Array.isArray(node)) return node.map((item) => stripForbiddenTurnTraceFields(item));
  if (typeof node !== 'object') return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (TURN_TRACE_FORBIDDEN_RAW_KEYS.has(k)) continue;
    out[k] = stripForbiddenTurnTraceFields(v);
  }
  return out;
}

// Lock-safe, append-first writer for `turn-trace.jsonl`.
// Preserves `double_click` without flattening to `click`, and retains
// `type_text` and `select` while enforcing zero-plaintext redaction.
export function appendTurnTraceEntry(
  rawEntry = {},
  { controlDir, traceFile, env = process.env, maxLines = TURN_TRACE_DEFAULT_MAX } = {}
) {
  if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
    return { ok: false, reason: 'invalid_entry' };
  }
  const sid = typeof rawEntry.sessionId === 'string' ? rawEntry.sessionId.trim() : '';
  if (!sid || sid.toLowerCase() === 'default' || sid.length > 128 || /[\x00-\x1f\x7f]/.test(sid)) {
    return { ok: false, reason: 'invalid_session_id' };
  }
  const actionRaw = String(rawEntry.action ?? rawEntry.type ?? '').trim().toLowerCase();
  // Never flatten `double_click` into `click`; retain `type_text` and `select`.
  const action = actionRaw === 'dblclick' ? 'double_click' : actionRaw;
  if (!TURN_TRACE_ALLOWED_ACTIONS.has(action)) {
    return { ok: false, reason: 'unsupported_action' };
  }

  const resolvedTraceFile =
    (typeof traceFile === 'string' && traceFile.trim()) ||
    (typeof controlDir === 'string' && controlDir.trim() ? path.join(controlDir.trim(), 'turn-trace.jsonl') : '') ||
    (typeof env?.WCU_CONTROL_DIR === 'string' && env.WCU_CONTROL_DIR.trim()
      ? path.join(env.WCU_CONTROL_DIR.trim(), 'turn-trace.jsonl')
      : '');
  if (!resolvedTraceFile) {
    return { ok: false, reason: 'missing_trace_file' };
  }

  const cleaned = stripForbiddenTurnTraceFields(rawEntry);
  const normalizedTurn = normalizeTraceTurnValue(cleaned.turnId, cleaned.turn);
  const record = {
    ...cleaned,
    ts: Number.isFinite(Number(cleaned.ts)) ? Math.trunc(Number(cleaned.ts)) : Date.now(),
    sessionId: sid,
    turn: normalizedTurn,
    action,
    ...(action === 'double_click' || action === 'desktop_double_click' ? { clickCount: 2 } : {}),
    ...(action === 'select' && !cleaned.inputType ? { inputType: 'select' } : {}),
    ok: cleaned.ok !== false
  };
  delete record.turnId;

  const limit = Number.isInteger(maxLines) && maxLines > 0 ? Math.min(2000, maxLines) : TURN_TRACE_DEFAULT_MAX;
  const serialized = JSON.stringify(record);

  try {
    return withTurnTraceLockSync(resolvedTraceFile, () => {
      if (existsSync(resolvedTraceFile)) {
        const info = lstatSync(resolvedTraceFile);
        if (info.isSymbolicLink() || !info.isFile()) {
          return { ok: false, reason: 'unsafe_trace_file' };
        }
        const existingLines = readFileSync(resolvedTraceFile, 'utf8')
          .split(/\r?\n/)
          .filter((line) => line.trim().length > 0);
        if (existingLines.length + 1 <= limit) {
          const prefix = traceFileNeedsLeadingNewlineSync(resolvedTraceFile, info.size) ? '\n' : '';
          appendFileSync(resolvedTraceFile, prefix + serialized + '\n', { encoding: 'utf8', mode: 0o600 });
          return { ok: true, mode: 'append', record, traceFile: resolvedTraceFile };
        }
        existingLines.push(serialized);
        atomicWriteLinesSync(resolvedTraceFile, existingLines.slice(-limit));
        return { ok: true, mode: 'compact', record, traceFile: resolvedTraceFile };
      }
      appendFileSync(resolvedTraceFile, serialized + '\n', { encoding: 'utf8', mode: 0o600 });
      return { ok: true, mode: 'append', record, traceFile: resolvedTraceFile };
    });
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) };
  }
}

function normalizeTraceTurnValue(turnId, turn) {
  const raw = turnId !== undefined && turnId !== null && String(turnId).trim() !== ''
    ? turnId
    : turn;
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  if (Number.isInteger(raw)) return raw;
  const cleaned = String(raw).trim().replace(/^turn[-_]/i, '');
  if (/^\d+$/.test(cleaned)) {
    const n = Number.parseInt(cleaned, 10);
    if (Number.isSafeInteger(n)) return n;
  }
  return String(raw).trim().slice(0, 64);
}

function traceTurnMatches(entryTurn, targetTurn) {
  if (targetTurn === null || targetTurn === undefined || targetTurn === '') return true;
  if (entryTurn === null || entryTurn === undefined || entryTurn === '') return true;
  const a = String(entryTurn).trim().replace(/^turn[-_]/i, '');
  const b = String(targetTurn).trim().replace(/^turn[-_]/i, '');
  return a === b;
}

function sanitizeTraceDownloadArtifact(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const idMatch = TRACE_ARTIFACT_ID_RE.exec(
    String(raw.artifactId ?? raw.id ?? raw.artifactRef ?? raw.ref ?? '').trim()
  );
  const artifactId = idMatch ? idMatch[1].toLowerCase() : '';
  const shaRaw = String(raw.sha256 ?? raw.artifactDigest ?? raw.digest ?? '').trim();
  const sha256 = TRACE_SHA256_RE.test(shaRaw) ? shaRaw.toLowerCase() : '';
  const verified = raw.downloadVerified === false || raw.verified === false
    ? false
    : Boolean(
        raw.downloadVerified === true ||
        raw.verified === true ||
        raw.file === 'verified' ||
        artifactId
      );
  if (!verified) return null;
  if (!artifactId && !sha256) return null;

  const rawName = String(raw.fileName ?? raw.basename ?? raw.suggestedFilename ?? raw.filename ?? '').trim();
  const safeBaseName = rawName
    ? cleanTextHint(path.win32.basename(rawName.replace(/[/\\]+$/g, '')), 120)
    : undefined;
  const rawExt = String(raw.artifactExt ?? raw.ext ?? '').trim().toLowerCase();
  let artifactExt = TRACE_SAFE_EXT_RE.test(rawExt) ? rawExt : '';
  if (!artifactExt && safeBaseName) {
    const dot = safeBaseName.lastIndexOf('.');
    if (dot > 0) {
      const candExt = safeBaseName.slice(dot).toLowerCase();
      if (TRACE_SAFE_EXT_RE.test(candExt)) artifactExt = candExt;
    }
  }
  let origin = '';
  if (typeof raw.origin === 'string' && raw.origin.trim()) {
    try {
      const u = new URL(raw.origin.trim());
      if (u.protocol === 'http:' || u.protocol === 'https:') origin = u.origin;
    } catch {}
  }
  const targetId = typeof raw.targetId === 'string' ? cleanTextHint(raw.targetId, 128) : undefined;
  const tabId = raw.tabId !== undefined && raw.tabId !== null
    ? cleanTextHint(String(raw.tabId), 128)
    : (typeof raw.tabKey === 'string' ? cleanTextHint(raw.tabKey, 128) : undefined);
  const ts = Number.isFinite(Number(raw.ts ?? raw.verifiedAt))
    ? Math.trunc(Number(raw.ts ?? raw.verifiedAt))
    : Date.now();

  return {
    downloadVerified: true,
    ...(artifactId ? { artifactId, artifactRef: `$artifact:${artifactId}` } : {}),
    ...(artifactExt ? { artifactExt } : {}),
    ...(safeBaseName ? { fileName: safeBaseName } : {}),
    ...(sha256 ? { sha256, artifactDigest: sha256 } : {}),
    ...(targetId ? { targetId } : {}),
    ...(tabId ? { tabId } : {}),
    ...(origin ? { origin } : {}),
    ts
  };
}

// Atomically backfills late-arriving verified browser download metadata into
// `turn-trace.jsonl` (patching the matching browser trigger step in-place, or
// appending a linked `browser_download_verified` record when no step matches).
// Strictly zero local paths or raw user values are ever written.
export function patchRecentTurnTraceArtifacts({
  sessionId,
  turnId,
  turn,
  artifacts,
  controlDir,
  traceFile,
  env = process.env,
  maxLines = TURN_TRACE_DEFAULT_MAX
} = {}) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!sid || sid.toLowerCase() === 'default' || sid.length > 128 || /[\x00-\x1f\x7f]/.test(sid)) {
    return { ok: false, patched: 0, appended: 0, reason: 'invalid_session_id' };
  }
  const rawList = Array.isArray(artifacts) ? artifacts : (artifacts && typeof artifacts === 'object' ? [artifacts] : []);
  const cleanArtifacts = rawList.map(sanitizeTraceDownloadArtifact).filter(Boolean);
  if (!cleanArtifacts.length) {
    return { ok: false, patched: 0, appended: 0, reason: 'no_valid_artifacts' };
  }

  const resolvedTraceFile =
    (typeof traceFile === 'string' && traceFile.trim()) ||
    (typeof controlDir === 'string' && controlDir.trim() ? path.join(controlDir.trim(), 'turn-trace.jsonl') : '') ||
    (typeof env?.WCU_CONTROL_DIR === 'string' && env.WCU_CONTROL_DIR.trim()
      ? path.join(env.WCU_CONTROL_DIR.trim(), 'turn-trace.jsonl')
      : '');
  if (!resolvedTraceFile) {
    return { ok: false, patched: 0, appended: 0, reason: 'missing_trace_file' };
  }

  const targetTurn = normalizeTraceTurnValue(turnId, turn);
  const limit = Number.isInteger(maxLines) && maxLines > 0 ? Math.min(2000, maxLines) : TURN_TRACE_DEFAULT_MAX;

  try {
    return withTurnTraceLockSync(resolvedTraceFile, () => {
      const rows = [];
      let existingSize = 0;
      if (existsSync(resolvedTraceFile)) {
        const info = lstatSync(resolvedTraceFile);
        if (info.isSymbolicLink() || !info.isFile()) {
          return { ok: false, patched: 0, appended: 0, reason: 'unsafe_trace_file' };
        }
        existingSize = info.size;
        const rawLines = readFileSync(resolvedTraceFile, 'utf8')
          .split(/\r?\n/)
          .filter((line) => line.trim().length > 0);
        for (const line of rawLines) {
          try {
            const parsed = JSON.parse(line);
            rows.push({ parsed: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null, raw: line });
          } catch {
            rows.push({ parsed: null, raw: line });
          }
        }
      }

      let patched = 0;
      let appended = 0;
      const appendedRaws = [];
      const isBrowserProducerAction = (rec) => {
        if (!rec || rec.surface === 'desktop' || rec.ok === false) return false;
        const act = String(rec.action ?? rec.type ?? '').trim().toLowerCase();
        return act === 'click' || act === 'double_click' || act === 'navigate';
      };

      for (const art of cleanArtifacts) {
        let bestIdx = -1;
        let bestScore = -1;
        for (let i = rows.length - 1; i >= 0; i--) {
          const rec = rows[i].parsed;
          if (!rec || String(rec.sessionId ?? '').trim() !== sid) continue;
          if (!traceTurnMatches(rec.turn ?? rec.turnId, targetTurn)) continue;

          // Idempotent match against an already-patched step or existing download record for the same artifactId.
          const existingId = String(rec.artifactId ?? '').toLowerCase();
          if (art.artifactId && existingId && existingId === art.artifactId) {
            bestIdx = i;
            bestScore = 1000;
            break;
          }

          if (!isBrowserProducerAction(rec)) continue;
          // Do not overwrite a step already bound to a different artifactId.
          if (existingId && art.artifactId && existingId !== art.artifactId) continue;

          let score = 10;
          const act = String(rec.action ?? '').toLowerCase();
          if (act === 'click' || act === 'double_click') score += 20;
          if (targetTurn !== null && rec.turn !== null && rec.turn !== undefined && traceTurnMatches(rec.turn, targetTurn)) {
            score += 15;
          }
          if (art.tabId && rec.tabId) {
            if (String(rec.tabId) !== art.tabId) continue;
            score += 30;
          }
          if (art.targetId && rec.targetId) {
            if (String(rec.targetId) !== art.targetId) continue;
            score += 30;
          }
          if (art.origin && rec.origin) {
            if (String(rec.origin) !== art.origin) continue;
            score += 20;
          }
          if (Number.isFinite(rec.ts) && Number.isFinite(art.ts)) {
            const dt = art.ts - rec.ts;
            if (dt < -5000 || dt > 120_000) continue;
            if (dt >= 0 && dt <= 30_000) score += 10;
          }
          if (score > bestScore) {
            bestScore = score;
            bestIdx = i;
            if (score >= 70) break;
          }
        }

        if (bestIdx >= 0) {
          const targetRec = rows[bestIdx].parsed;
          targetRec.downloadVerified = true;
          if (art.artifactId) {
            targetRec.artifactId = art.artifactId;
            if (!targetRec.artifactRef) targetRec.artifactRef = art.artifactRef;
          }
          if (art.artifactExt && !targetRec.artifactExt) targetRec.artifactExt = art.artifactExt;
          if (art.fileName && !targetRec.fileName) targetRec.fileName = art.fileName;
          if (art.sha256) {
            targetRec.sha256 = art.sha256;
            targetRec.artifactDigest = art.sha256;
          }
          if (art.targetId && !targetRec.targetId) targetRec.targetId = art.targetId;
          if (art.tabId && !targetRec.tabId) targetRec.tabId = art.tabId;
          rows[bestIdx].raw = JSON.stringify(targetRec);
          patched++;
        } else {
          const record = {
            ts: art.ts,
            sessionId: sid,
            turn: typeof targetTurn === 'number' ? targetTurn : targetTurn ?? null,
            surface: 'browser',
            action: 'browser_download_verified',
            kind: 'browser_download_verified',
            ...(art.origin ? { origin: art.origin } : {}),
            downloadVerified: true,
            ...(art.artifactId ? { artifactId: art.artifactId, artifactRef: art.artifactRef } : {}),
            ...(art.artifactExt ? { artifactExt: art.artifactExt } : {}),
            ...(art.fileName ? { fileName: art.fileName } : {}),
            ...(art.sha256 ? { sha256: art.sha256, artifactDigest: art.sha256 } : {}),
            ...(art.targetId ? { targetId: art.targetId } : {}),
            ...(art.tabId ? { tabId: art.tabId } : {}),
            ok: true
          };
          const serialized = JSON.stringify(record);
          rows.push({ parsed: record, raw: serialized });
          appendedRaws.push(serialized);
          appended++;
        }
      }

      if (patched === 0 && appendedRaws.length > 0 && rows.length <= limit) {
        const prefix = traceFileNeedsLeadingNewlineSync(resolvedTraceFile, existingSize) ? '\n' : '';
        appendFileSync(resolvedTraceFile, prefix + appendedRaws.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
      } else {
        const finalLines = (rows.length > limit ? rows.slice(-limit) : rows).map((r) => r.raw);
        atomicWriteLinesSync(resolvedTraceFile, finalLines);
      }

      return { ok: true, patched, appended, traceFile: resolvedTraceFile };
    });
  } catch (error) {
    return { ok: false, patched: 0, appended: 0, reason: String(error?.message ?? error) };
  }
}

// Browser-side event observer running strictly in the top-frame isolated world.
// NEVER accesses element.value, innerHTML, or outerHTML; verifies e.isTrusted === true.
export function buildRecorderScript(recordToken = '') {
  return `(() => {
  if (typeof window !== 'undefined' && window !== window.top) return;
  const TOKEN = ${JSON.stringify(String(recordToken))};
  if (globalThis.__wcuRecorderInstalled) {
    globalThis.__wcuRecorderActive = true;
    return;
  }
  globalThis.__wcuRecorderInstalled = true;
  globalThis.__wcuRecorderActive = true;

  const DYNAMIC_ID_RE = ${DYNAMIC_ID_RE.toString()};
  const HASH_SUFFIX_RE = ${HASH_SUFFIX_RE.toString()};
  const HASHED_CLASS_PATTERNS = [${HASHED_CLASS_PATTERNS.map((re) => re.toString()).join(', ')}];
  const TAILWIND_ARBITRARY_RE = ${TAILWIND_ARBITRARY_RE.toString()};
  const TAILWIND_UTILITY_RE = ${TAILWIND_UTILITY_RE.toString()};
  const DYNAMIC_CLASS_RE = /^(?:css-[a-z0-9]{4,}|sc-[a-zA-Z0-9]{5,}|jsx-\\d{4,}|emotion-[a-z0-9]{4,}|jss\\d+|data-v-[a-f0-9]{6,}|_[a-zA-Z0-9]{5,}|[a-zA-Z][a-zA-Z0-9-]*_[a-zA-Z0-9]{5,})$/;
  const isDynamicIdStr = (id) => !id || DYNAMIC_ID_RE.test(id) || HASH_SUFFIX_RE.test(id);
  const isDynamicClassStr = (cls) => {
    if (!cls) return true;
    if (DYNAMIC_CLASS_RE.test(cls) || TAILWIND_ARBITRARY_RE.test(cls) || TAILWIND_UTILITY_RE.test(cls)) return true;
    for (const re of HASHED_CLASS_PATTERNS) {
      if (re.test(cls)) return true;
    }
    return false;
  };
  const CAPTCHA_RE = /captcha|recaptcha|hcaptcha|turnstile|arkose|geetest|验证码/i;
  const SENSITIVE_RE = /\\b(?:password|passwd|pwd|otp|one[-_ ]?time|totp|verification[-_ ]?code|pin|cvv|cvc|secret|token|cc-number|cc-csc|cc-exp|cc-name)\\b|密码|验证码|口令|密钥/i;
  const IME_ENTER_WINDOW_MS = ${IME_TRAILING_ENTER_WINDOW_MS};
  const SHADOW_MAX_DEPTH = ${MAX_SHADOW_DEPTH};
  let isComposingActive = false;
  let lastCompositionEndAt = 0;

  function cssEscape(str) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(str);
    return String(str).replace(/([!"#$%&'()*+,./:;<=>?@[\\]^\\\`{|}~\\s])/g, '\\\\$1');
  }

  function attrEscape(str) {
    return String(str).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
  }

  function getRootFor(el) {
    try {
      if (el && typeof el.getRootNode === 'function') {
        const root = el.getRootNode();
        if (root && typeof root.querySelectorAll === 'function') return root;
      }
    } catch {}
    return document;
  }

  function isUnique(selector, rootNode) {
    if (!selector || selector.length > 300) return false;
    try { return (rootNode || document).querySelectorAll(selector).length === 1; } catch { return false; }
  }

  function resolveEventTarget(e) {
    if (e && typeof e.composedPath === 'function') {
      try {
        const pathNodes = e.composedPath();
        if (Array.isArray(pathNodes)) {
          for (const node of pathNodes) {
            if (node && node.nodeType === 1) return node;
          }
        }
      } catch {}
    }
    const raw = e && e.target;
    return raw && raw.nodeType === 1 ? raw : null;
  }

  function buildRelativePath(el, rootNode) {
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++, cur = cur.parentElement) {
      const tag = cur.tagName.toLowerCase();
      if (tag === 'html' || tag === 'body') break;
      let seg = tag;
      const classes = Array.from(cur.classList || []).filter((c) => c && !isDynamicClassStr(c) && /^[A-Za-z_-][A-Za-z0-9_-]{0,40}$/.test(c)).slice(0, 2);
      if (classes.length) seg += classes.map((c) => '.' + cssEscape(c)).join('');
      if (cur.parentElement) {
        const siblings = Array.from(cur.parentElement.children).filter((s) => s.tagName === cur.tagName);
        if (siblings.length > 1) {
          const idx = siblings.indexOf(cur) + 1;
          seg += ':nth-of-type(' + idx + ')';
        }
      }
      parts.unshift(seg);
      const cand = parts.join(' > ');
      if (isUnique(cand, rootNode)) return cand;
    }
    return parts.join(' > ');
  }

  function buildSimpleXPath(el) {
    if (!el || el.nodeType !== 1) return '';
    const tag = el.tagName.toLowerCase();
    for (const attr of ['data-testid', 'data-test', 'data-cy', 'data-qa']) {
      const av = el.getAttribute(attr);
      if (av && av.length <= 80 && !av.includes('"')) return 'xpath///' + tag + '[@' + attr + '="' + av + '"]';
    }
    if (el.id && !isDynamicIdStr(el.id) && !el.id.includes('"')) {
      return 'xpath///' + tag + '[@id="' + el.id + '"]';
    }
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++, cur = cur.parentElement) {
      const t = cur.tagName.toLowerCase();
      if (t === 'html' || t === 'body') break;
      let idx = 1;
      if (cur.parentElement) {
        const same = Array.from(cur.parentElement.children).filter((s) => s.tagName === cur.tagName);
        if (same.length > 1) idx = same.indexOf(cur) + 1;
      }
      parts.unshift(t + (idx > 1 ? '[' + idx + ']' : ''));
    }
    return parts.length ? 'xpath///' + parts.join('/') : '';
  }

  function extractLocalCandidates(el, rootNode) {
    const selectors = [];
    const entries = [];
    const seen = new Set();
    const pushEntry = (strategy, expr, unique, addLegacy) => {
      if (typeof expr !== 'string' || !expr || expr.length > 300 || seen.has(expr)) return;
      seen.add(expr);
      entries.push({ strategy, expr, unique: Boolean(unique) });
      if (addLegacy && selectors.length < 4 && !selectors.includes(expr)) selectors.push(expr);
    };
    const tag = el.tagName.toLowerCase();
    for (const attr of ['data-testid', 'data-test', 'data-cy', 'data-qa']) {
      const av = el.getAttribute(attr);
      if (av) {
        const sel = '[' + attr + '="' + attrEscape(av) + '"]';
        const uniq = isUnique(sel, rootNode);
        if (uniq) pushEntry('testid', sel, true, true);
      }
    }
    if (el.id && !isDynamicIdStr(el.id)) {
      const idSel = '#' + cssEscape(el.id);
      const uniq = isUnique(idSel, rootNode);
      if (uniq) pushEntry('id', idSel, true, true);
    }
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel) {
      const role = el.getAttribute('role');
      const roleSel = role ? '[role="' + attrEscape(role) + '"][aria-label="' + attrEscape(ariaLabel) + '"]' : tag + '[aria-label="' + attrEscape(ariaLabel) + '"]';
      const bareAria = '[aria-label="' + attrEscape(ariaLabel) + '"]';
      if (isUnique(roleSel, rootNode)) pushEntry('aria', roleSel, true, true);
      else if (isUnique(bareAria, rootNode)) pushEntry('aria', bareAria, true, true);
    }
    const nameAttr = el.getAttribute('name');
    if (nameAttr && (tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'button')) {
      const nameSel = tag + '[name="' + attrEscape(nameAttr) + '"]';
      if (isUnique(nameSel, rootNode)) pushEntry('css', nameSel, true, true);
    }
    const rel = buildRelativePath(el, rootNode);
    if (rel) {
      const uniq = isUnique(rel, rootNode);
      if (uniq) pushEntry('css', rel, true, true);
      else if (!selectors.length) pushEntry('css', rel, false, true);
    }
    return { selectors, entries };
  }

  function extractSelectorInfo(el) {
    const rootNode = getRootFor(el);
    const hosts = [];
    let curRoot = rootNode;
    for (let d = 0; curRoot && curRoot.host && d < SHADOW_MAX_DEPTH; d++) {
      hosts.unshift(curRoot.host);
      curRoot = getRootFor(curRoot.host);
    }
    const inShadowDom = hosts.length > 0;
    const local = extractLocalCandidates(el, rootNode);
    if (!inShadowDom) {
      const xp = buildSimpleXPath(el);
      if (xp && xp.length <= 300) local.entries.push({ strategy: 'xpath', expr: xp, unique: false });
      return { selectors: local.selectors.slice(0, 4), entries: local.entries.slice(0, 6), inShadowDom: false, shadowDepth: 0 };
    }
    const hostParts = [];
    for (const host of hosts) {
      const hRoot = getRootFor(host);
      const hInfo = extractLocalCandidates(host, hRoot);
      if (!hInfo.selectors.length) return { selectors: [], entries: [], inShadowDom: true, shadowDepth: hosts.length };
      hostParts.push(hInfo.selectors[0]);
    }
    const pierceSelectors = [];
    const entries = [];
    for (const inner of local.selectors) {
      const expr = 'pierce/' + hostParts.join(' >>> ') + ' >>> ' + inner;
      if (expr.length <= 300) {
        pierceSelectors.push(expr);
        entries.push({ strategy: 'pierce', expr, unique: true });
      }
    }
    return {
      selectors: pierceSelectors.slice(0, 4),
      entries: entries.slice(0, 6),
      inShadowDom: true,
      shadowDepth: hosts.length
    };
  }

  function extractSelectors(el) {
    return extractSelectorInfo(el).selectors;
  }

  function findLabelText(el) {
    if (!el) return '';
    const aria = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '';
    if (aria) return String(aria).slice(0, 80);
    const rootNode = getRootFor(el);
    if (el.id) {
      try {
        const lbl = rootNode.querySelector('label[for="' + attrEscape(el.id) + '"]');
        if (lbl) return String(lbl.textContent || '').trim().slice(0, 80);
      } catch {}
    }
    const wrapping = el.closest && el.closest('label');
    if (wrapping) return String(wrapping.textContent || '').trim().slice(0, 80);
    return '';
  }

  function isCaptchaElement(el) {
    let cur = el;
    for (let d = 0; cur && cur.nodeType === 1 && d < 4; d++, cur = cur.parentElement) {
      const desc = [
        cur.id,
        typeof cur.className === 'string' ? cur.className : '',
        cur.getAttribute('name'),
        cur.getAttribute('aria-label'),
        cur.getAttribute('title'),
        cur.getAttribute('data-sitekey'),
        cur.getAttribute('src')
      ].filter(Boolean).join(' ');
      if (CAPTCHA_RE.test(desc)) return true;
      if (cur.querySelector && cur.querySelector('iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="turnstile" i], [data-sitekey]')) {
        return true;
      }
    }
    return false;
  }

  function emit(payload) {
    if (!globalThis.__wcuRecorderActive) return;
    if (typeof globalThis.__wcuRecordEvent !== 'function') return;
    try { globalThis.__wcuRecordEvent(JSON.stringify({ ...payload, token: TOKEN })); } catch {}
  }

  function isEditableInput(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === 'textarea' || tag === 'select') return true;
    if (el.isContentEditable) return true;
    if (tag !== 'input') return false;
    const type = String(el.getAttribute('type') || 'text').toLowerCase();
    return !['button', 'submit', 'reset', 'checkbox', 'radio', 'image'].includes(type);
  }

  function isSensitive(el) {
    const type = String(el.getAttribute('type') || '').toLowerCase();
    if (type === 'password' || type === 'hidden') return true;
    const acTokens = String(el.getAttribute('autocomplete') || '').toLowerCase().trim().split(/\\s+/).filter(Boolean);
    if (acTokens.some((tok) => tok === 'current-password' || tok === 'new-password' || tok === 'one-time-code' || tok.startsWith('cc-'))) return true;
    const hints = [el.getAttribute('name'), el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder'), findLabelText(el)].filter(Boolean).join(' ');
    return SENSITIVE_RE.test(hints);
  }

  const onCompositionStart = () => {
    isComposingActive = true;
  };

  const onCompositionEnd = () => {
    isComposingActive = false;
    lastCompositionEndAt = Date.now();
  };

  const onClick = (e) => {
    if (!e || e.isTrusted !== true) return;
    const raw = resolveEventTarget(e);
    if (!raw || raw.nodeType !== 1) return;
    const el = (raw.closest && raw.closest('button, a, input, select, textarea, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="checkbox"], [role="radio"]')) || raw;
    const extracted = extractSelectorInfo(el);
    const selectors = extracted.selectors;
    if (!selectors.length) return;
    if (isCaptchaElement(el)) {
      emit({ kind: 'captcha_barrier', selector: selectors[0] });
      return;
    }
    if (isEditableInput(el)) return;
    const tag = el.tagName.toLowerCase();
    const inputType = tag === 'input' ? String(el.getAttribute('type') || 'text').toLowerCase() : String(el.getAttribute('type') || '');
    const role = String(el.getAttribute('role') || '').toLowerCase() || undefined;
    const textHint = isSensitive(el) ? undefined : String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80) || undefined;
    emit({
      kind: 'click',
      detail: Number.isInteger(e.detail) && e.detail > 0 ? e.detail : 1,
      tag,
      inputType,
      role,
      selector: selectors[0],
      fallbackSelectors: selectors.slice(1),
      selectorCandidates: extracted.entries,
      inShadowDom: extracted.inShadowDom,
      shadowDepth: extracted.shadowDepth,
      ariaLabel: el.getAttribute('aria-label') || undefined,
      name: el.getAttribute('name') || undefined,
      id: el.id && !isDynamicIdStr(el.id) ? el.id : undefined,
      textHint,
      isSubmit: Boolean(el.closest && el.closest('form') && ((tag === 'button' && (inputType === '' || inputType === 'submit')) || (tag === 'input' && inputType === 'submit')))
    });
  };

  const onDblClick = (e) => {
    if (!e || e.isTrusted !== true) return;
    const raw = resolveEventTarget(e);
    if (!raw || raw.nodeType !== 1) return;
    const el = (raw.closest && raw.closest('button, a, input, select, textarea, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="checkbox"], [role="radio"], [role="listitem"], [role="row"]')) || raw;
    const extracted = extractSelectorInfo(el);
    const selectors = extracted.selectors;
    if (!selectors.length) return;
    if (isCaptchaElement(el)) {
      emit({ kind: 'captcha_barrier', selector: selectors[0] });
      return;
    }
    if (isEditableInput(el)) return;
    const tag = el.tagName.toLowerCase();
    const inputType = tag === 'input' ? String(el.getAttribute('type') || 'text').toLowerCase() : String(el.getAttribute('type') || '');
    const role = String(el.getAttribute('role') || '').toLowerCase() || undefined;
    const textHint = isSensitive(el) ? undefined : String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80) || undefined;
    emit({
      kind: 'double_click',
      clickCount: 2,
      detail: 2,
      tag,
      inputType,
      role,
      selector: selectors[0],
      fallbackSelectors: selectors.slice(1),
      selectorCandidates: extracted.entries,
      inShadowDom: extracted.inShadowDom,
      shadowDepth: extracted.shadowDepth,
      ariaLabel: el.getAttribute('aria-label') || undefined,
      name: el.getAttribute('name') || undefined,
      id: el.id && !isDynamicIdStr(el.id) ? el.id : undefined,
      textHint,
      isSubmit: Boolean(el.closest && el.closest('form') && ((tag === 'button' && (inputType === '' || inputType === 'submit')) || (tag === 'input' && inputType === 'submit')))
    });
  };

  const onInputOrChange = (e) => {
    if (!e || e.isTrusted !== true) return;
    if (e.type === 'input' && (e.isComposing === true || isComposingActive)) return;
    const el = resolveEventTarget(e);
    if (!isEditableInput(el)) return;
    const extracted = extractSelectorInfo(el);
    const selectors = extracted.selectors;
    if (!selectors.length) return;
    if (isCaptchaElement(el)) {
      emit({ kind: 'captcha_barrier', selector: selectors[0] });
      return;
    }
    const tag = el.tagName.toLowerCase();
    const inputType = tag === 'input' ? String(el.getAttribute('type') || 'text').toLowerCase() : tag;
    emit({
      kind: tag === 'select' ? 'select' : 'set_value',
      tag,
      inputType,
      autocomplete: el.getAttribute('autocomplete') || undefined,
      ariaLabel: el.getAttribute('aria-label') || undefined,
      placeholder: el.getAttribute('placeholder') || undefined,
      name: el.getAttribute('name') || undefined,
      id: el.id && !isDynamicIdStr(el.id) ? el.id : undefined,
      labelHint: findLabelText(el) || undefined,
      sensitive: isSensitive(el),
      selector: selectors[0],
      fallbackSelectors: selectors.slice(1),
      selectorCandidates: extracted.entries,
      inShadowDom: extracted.inShadowDom,
      shadowDepth: extracted.shadowDepth
    });
  };

  const onSubmit = (e) => {
    if (!e || e.isTrusted !== true) return;
    const form = resolveEventTarget(e);
    if (!form || form.nodeType !== 1) return;
    const selectors = extractSelectors(form);
    emit({ kind: 'submit', selector: selectors[0] || 'form' });
  };

  const onKeyDown = (e) => {
    if (!e || e.isTrusted !== true) return;
    if (e.isComposing === true || isComposingActive || e.keyCode === 229 || e.which === 229 || e.key === 'Process') return;
    if (e.key === 'Enter') {
      if (lastCompositionEndAt > 0 && (Date.now() - lastCompositionEndAt) <= IME_ENTER_WINDOW_MS) return;
      const el = resolveEventTarget(e);
      const inForm = Boolean(el && el.closest && el.closest('form'));
      const extracted = el ? extractSelectorInfo(el) : { selectors: [], entries: [], inShadowDom: false, shadowDepth: 0 };
      emit({
        kind: 'keypress',
        key: 'Enter',
        isSubmit: inForm,
        ...(extracted.selectors.length ? { selector: extracted.selectors[0], fallbackSelectors: extracted.selectors.slice(1) } : {}),
        ...(extracted.entries.length ? { selectorCandidates: extracted.entries, inShadowDom: extracted.inShadowDom, shadowDepth: extracted.shadowDepth } : {})
      });
    }
  };

  document.addEventListener('compositionstart', onCompositionStart, { capture: true, passive: true });
  document.addEventListener('compositionend', onCompositionEnd, { capture: true, passive: true });
  document.addEventListener('click', onClick, { capture: true, passive: true });
  document.addEventListener('dblclick', onDblClick, { capture: true, passive: true });
  document.addEventListener('input', onInputOrChange, { capture: true, passive: true });
  document.addEventListener('change', onInputOrChange, { capture: true, passive: true });
  document.addEventListener('submit', onSubmit, { capture: true, passive: true });
  document.addEventListener('keydown', onKeyDown, { capture: true, passive: true });

  globalThis.__wcuRecorderCleanup = () => {
    globalThis.__wcuRecorderActive = false;
    document.removeEventListener('compositionstart', onCompositionStart, true);
    document.removeEventListener('compositionend', onCompositionEnd, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('dblclick', onDblClick, true);
    document.removeEventListener('input', onInputOrChange, true);
    document.removeEventListener('change', onInputOrChange, true);
    document.removeEventListener('submit', onSubmit, true);
    document.removeEventListener('keydown', onKeyDown, true);
    delete globalThis.__wcuRecorderInstalled;
    delete globalThis.__wcuRecorderCleanup;
  };
})();`;
}

export const RECORDER_PAGE_SCRIPT = buildRecorderScript('');

const SIDE_PANEL_RECORDING_ID_RE = /^rec-ui-[A-Za-z0-9_-]{1,73}$/;
const EXTERNAL_RECORDING_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;
const MAX_SIDE_PANEL_SESSIONS = 16;
const SIDE_PANEL_UI_SOURCES = new Set(['sidepanel', 'side_panel', 'popup', 'extension_ui', 'extension-ui', 'ui']);
const SIDE_PANEL_ALLOWED_EVENT_KINDS = new Set([
  'click',
  'double_click',
  'set_value',
  'type_text',
  'select',
  'submit',
  'keypress',
  'captcha_barrier',
  'compositionend'
]);
const SIDE_PANEL_FORBIDDEN_RAW_KEYS = new Set([...TURN_TRACE_FORBIDDEN_RAW_KEYS, 'values']);

function containsForbiddenPlaintextKey(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(containsForbiddenPlaintextKey);
  for (const key of Object.keys(node)) {
    if (SIDE_PANEL_FORBIDDEN_RAW_KEYS.has(key)) return true;
    if (containsForbiddenPlaintextKey(node[key])) return true;
  }
  return false;
}

function resolveStrictHttpOrigin(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const u = new URL(raw.trim());
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin;
    return '';
  } catch {
    return '';
  }
}

function parseSidePanelEnvelope(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { method: '', params: {} };
  }
  const method = String(raw.method ?? raw.type ?? '').trim();
  const params =
    raw.params && typeof raw.params === 'object' && !Array.isArray(raw.params)
      ? raw.params
      : raw;
  return { method, params };
}

function sanitizeSidePanelDomEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = String(raw.kind ?? '').trim();
  if (!SIDE_PANEL_ALLOWED_EVENT_KINDS.has(kind)) return null;
  if (kind === 'keypress') {
    if (raw.ctrlKey === true || raw.altKey === true || raw.metaKey === true) return null;
    if (raw.key !== 'Enter') return null;
  }
  const stripped = stripForbiddenTurnTraceFields(raw);
  if (stripped && typeof stripped === 'object') {
    delete stripped.values;
  }
  return {
    ...stripped,
    kind
  };
}

export class WorkflowRecorder {
  constructor({ env = process.env } = {}) {
    this.env = env;
    this.active = null;
    this.starting = false;
    this.stopping = null;
    this.pendingExtensionStarts = new Map();
    this.sidePanelSessions = new Map();
  }

  getActiveSidePanelSession() {
    const nowTs = Date.now();
    let latest = null;
    for (const [id, session] of this.sidePanelSessions) {
      if (!session || session.cleaningUp) {
        this.sidePanelSessions.delete(id);
        continue;
      }
      if (session.deadline && nowTs > session.deadline) continue;
      latest = session;
    }
    return latest;
  }

  activeSession() {
    if (this.active) {
      return {
        tabKey: this.active.tab.key,
        title: this.active.title,
        stepCount: this.active.steps.length,
        expectedOrigin: this.active.expectedOrigin
      };
    }
    const sp = this.getActiveSidePanelSession();
    if (sp) {
      return {
        tabKey: sp.tabKey || sp.targetId || sp.recordingId,
        recordingId: sp.recordingId,
        source: sp.source || 'sidepanel',
        title: sp.title,
        stepCount: sp.steps.length,
        expectedOrigin: sp.expectedOrigin
      };
    }
    return null;
  }

  async cdpSend(lane, tab, method, params = {}) {
    if (typeof lane?.send === 'function') return lane.send(tab, method, params);
    if (typeof tab?.browser?.cdp?.send === 'function') return tab.browser.cdp.send(method, params, tab.sessionId);
    throw Error('BROWSER_LANE_UNAVAILABLE: CDP transport is not available.');
  }

  async start({ lane, browserTab, name, description, request } = {}) {
    // Synchronous guard before first await prevents concurrent start_record races.
    if (this.starting || this.active || this.stopping) {
      throw Error('WORKFLOW_RECORDING_ALREADY_ACTIVE: stop the current recording before starting a new one.');
    }
    this.starting = true;
    try {
      if (!lane || typeof lane.findTab !== 'function') {
        throw Error('BROWSER_LANE_UNAVAILABLE: browser lane is required for workflow recording.');
      }
      const tab = await lane.findTab(browserTab, request);
      if (!tab || tab.closed) {
        throw Error(`BROWSER_TAB_NOT_FOUND: no open browser tab ${browserTab}`);
      }
      const source = tab.browser?.source;
      if (source !== 'agent' && source !== 'extension') {
        throw Error('WCU_POLICY_DENIED: workflow recording is only allowed on the DSH dedicated browser or a connected DSH browser extension.');
      }
      if (source === 'extension') {
        if (tab.browser?.workflowRecording !== true) {
          throw Error('WORKFLOW_EXTENSION_UPDATE_REQUIRED: update or reload the DSH browser extension to 0.1.2 or later to enable demonstration recording.');
        }
        const nowTs = Date.now();
        for (const [k, entry] of this.pendingExtensionStarts) {
          if (!entry || entry.expiresAt <= nowTs) this.pendingExtensionStarts.delete(k);
        }
        const sessionScopeKey = typeof request?.traceScope?.sessionId === 'string' ? request.traceScope.sessionId : '';
        const pendingKey = `${sessionScopeKey}|${tab.key}`;
        const browserKey = String(tab.browser?.key ?? '');
        const connectionId = String(tab.browser?.connectionId ?? tab.browser?.url ?? '');
        const tabGeneration = String(tab.targetId ?? tab.key);
        let tabOrigin = '';
        try { const u = new URL(tab.url || ''); if (u.protocol === 'http:' || u.protocol === 'https:') tabOrigin = u.origin; } catch {}
        const existingPending = this.pendingExtensionStarts.get(pendingKey);
        const canReusePending = Boolean(
          existingPending &&
          existingPending.expiresAt > nowTs &&
          existingPending.browserKey === browserKey &&
          existingPending.connectionId === connectionId &&
          existingPending.tabGeneration === tabGeneration &&
          existingPending.origin === tabOrigin
        );
        const recordingId = canReusePending
          ? existingPending.recordingId
          : `rec-${randomUUID().replace(/-/g, '').slice(0, 20)}`;
        const session = {
          mode: 'extension',
          recordingId,
          pendingKey,
          lane,
          tab,
          mainFrameId: '',
          recordToken: '',
          worldName: '',
          isolatedContextIds: new Set(),
          suppressAutoEvents: false,
          totalEvents: 0,
          eventWindowStart: Date.now(),
          eventWindowCount: 0,
          lastClickAt: 0,
          title: cleanTextHint(name || (isSafeTitle(tab.title) ? tab.title : '') || 'Recorded workflow', 180) || 'Recorded workflow',
          description: description ? cleanTextHint(description, 500) : undefined,
          expectedOrigin: '',
          initialRoute: '',
          initialQueryOrHashRedacted: false,
          expectedTitleHint: isSafeTitle(tab.title) ? cleanTextHint(tab.title, 120) : undefined,
          lastNavigatedUrl: '',
          lastNavigatedQueryOrHashRedacted: false,
          steps: [],
          usedKeys: new Set(),
          lastSetValueBySelector: new Map(),
          scriptIdentifier: null,
          unsubCdp: null,
          unsubAutoHook: null,
          cleaningUp: false
        };
        const onCdpEvent = (arg1, arg2, arg3) => {
          const msg = arg1 && typeof arg1 === 'object' && 'method' in arg1
            ? arg1
            : { method: arg1, params: arg2 ?? {}, sessionId: arg3 };
          this.handleCdpEvent(session, msg);
        };
        try {
          if (typeof lane.onCdpEvent === 'function') {
            session.unsubCdp = lane.onCdpEvent(tab, onCdpEvent);
          } else if (tab.browser?.cdp?.listeners instanceof Set) {
            tab.browser.cdp.listeners.add(onCdpEvent);
            session.unsubCdp = () => tab.browser.cdp.listeners.delete(onCdpEvent);
          }
          // Extension recording uses its own browser-level command and separate
          // popup consent without acquiring normal tab control permission.
          const started = await tab.browser.cdp.send('DSH.recordStart', {
            targetId: tab.targetId,
            recordingId
          });
          this.pendingExtensionStarts.delete(pendingKey);
          if (started?.unsafeUrl === true) {
            session.expectedOrigin = started?.origin || tabOrigin || '';
            session.steps.push({
              type: 'manual_barrier',
              reason: 'UNSAFE_NAVIGATION_URL',
              errorCode: 'WORKFLOW_MANUAL_BARRIER'
            });
          } else if (typeof started?.urlTemplate === 'string' && started.urlTemplate) {
            try {
              const verified = sanitizeUrlForWorkflow(started.urlTemplate);
              const qRedacted = Boolean(started.queryOrHashRedacted || verified.queryOrHashRedacted);
              session.expectedOrigin = started?.origin || verified.origin;
              session.initialRoute = verified.urlTemplate;
              session.initialQueryOrHashRedacted = qRedacted;
              session.lastNavigatedUrl = verified.urlTemplate;
              session.lastNavigatedQueryOrHashRedacted = qRedacted;
            } catch {
              session.expectedOrigin = started?.origin || '';
            }
          } else {
            const rawUrl = started?.url || tab.url || '';
            if (rawUrl && !/^about:blank$/i.test(rawUrl)) {
              try {
                const sanitized = sanitizeUrlForWorkflow(rawUrl);
                const qRedacted = Boolean(started?.queryOrHashRedacted || sanitized.queryOrHashRedacted);
                session.expectedOrigin = started?.origin || sanitized.origin;
                session.initialRoute = sanitized.urlTemplate;
                session.initialQueryOrHashRedacted = qRedacted;
                session.lastNavigatedUrl = sanitized.urlTemplate;
                session.lastNavigatedQueryOrHashRedacted = qRedacted;
              } catch {
                session.expectedOrigin = started?.origin || '';
              }
            } else if (started?.origin) {
              session.expectedOrigin = started.origin;
            }
          }
          this.active = session;
          lane.setRecordingActive?.(tab.key, true);
          lane.registerRecordingCleanup?.(tab.key, () => this.cleanupForClose(tab.key));
        } catch (error) {
          session.unsubCdp?.();
          lane.setRecordingActive?.(tab.key, false);
          this.active = null;
          if (/RECORD_APPROVAL_REQUIRED/.test(String(error?.message ?? error))) {
            this.pendingExtensionStarts.set(pendingKey, {
              recordingId,
              sessionScopeKey,
              tabKey: tab.key,
              browserKey,
              connectionId,
              tabGeneration,
              origin: tabOrigin,
              expiresAt: Date.now() + 120000
            });
          } else {
            this.pendingExtensionStarts.delete(pendingKey);
          }
          throw error;
        }
        return {
          recording: true,
          browserTab: tab.key,
          browserSource: 'extension',
          ...(session.expectedOrigin ? { origin: session.expectedOrigin } : {})
        };
      }
      if (tab.browser?.headless === true) {
        throw Error('WORKFLOW_RECORDING_REQUIRES_VISIBLE_BROWSER: workflow recording requires a visible DSH dedicated browser (Show window enabled).');
      }
      if (typeof lane.session === 'function') await lane.session(tab);

      await this.cdpSend(lane, tab, 'Page.enable', {}).catch(() => {});
      await this.cdpSend(lane, tab, 'Runtime.enable', {}).catch(() => {});

      let mainFrameId = tab.mainFrameId;
      if (!mainFrameId) {
        try {
          const ft = await this.cdpSend(lane, tab, 'Page.getFrameTree', {});
          mainFrameId = ft?.frameTree?.frame?.id;
        } catch {}
      }
      if (!mainFrameId) {
        throw Error('WORKFLOW_ISOLATION_UNAVAILABLE: could not resolve top-level mainFrameId for isolated recording.');
      }

      const recordToken = randomBytes(16).toString('hex');
      const worldName = `wcu_recorder_${recordToken.slice(0, 12)}`;
      const scriptSource = buildRecorderScript(recordToken);

      let initialOrigin = '';
      let initialUrlTemplate = '';
      let initialQueryOrHashRedacted = false;
      let safeDomTitle = '';
      try {
        const locRes = await this.cdpSend(lane, tab, 'Runtime.evaluate', {
          expression: '({ href: location.href, title: document.title })',
          returnByValue: true
        });
        const href = locRes?.result?.value?.href || tab.url;
        const domTitle = locRes?.result?.value?.title;
        if (isSafeTitle(domTitle)) safeDomTitle = domTitle;
        if (href && !/^about:blank$/i.test(href)) {
          const sanitized = sanitizeUrlForWorkflow(href);
          initialOrigin = sanitized.origin;
          initialUrlTemplate = sanitized.urlTemplate;
          initialQueryOrHashRedacted = sanitized.queryOrHashRedacted;
        }
      } catch {
        if (tab.url && !/^about:blank$/i.test(tab.url)) {
          try {
            const sanitized = sanitizeUrlForWorkflow(tab.url);
            initialOrigin = sanitized.origin;
            initialUrlTemplate = sanitized.urlTemplate;
            initialQueryOrHashRedacted = sanitized.queryOrHashRedacted;
          } catch {}
        }
      }

      const session = {
        lane,
        tab,
        mainFrameId,
        recordToken,
        worldName,
        isolatedContextIds: new Set(),
        suppressAutoEvents: false,
        totalEvents: 0,
        eventWindowStart: Date.now(),
        eventWindowCount: 0,
        lastClickAt: 0,
        title: cleanTextHint(name || safeDomTitle || 'Recorded workflow', 180) || 'Recorded workflow',
        description: description ? cleanTextHint(description, 500) : undefined,
        expectedOrigin: initialOrigin,
        initialRoute: initialUrlTemplate,
        initialQueryOrHashRedacted,
        expectedTitleHint: safeDomTitle ? cleanTextHint(safeDomTitle, 120) : undefined,
        lastNavigatedUrl: initialUrlTemplate,
        lastNavigatedQueryOrHashRedacted: initialQueryOrHashRedacted,
        steps: [],
        usedKeys: new Set(),
        lastSetValueBySelector: new Map(),
        scriptIdentifier: null,
        unsubCdp: null,
        unsubAutoHook: null,
        cleaningUp: false
      };

      const onCdpEvent = (arg1, arg2, arg3) => {
        const msg = arg1 && typeof arg1 === 'object' && 'method' in arg1
          ? arg1
          : { method: arg1, params: arg2 ?? {}, sessionId: arg3 };
        this.handleCdpEvent(session, msg);
      };

      try {
        // Strict isolated-world instrumentation: fail closed with zero fallback to main world.
        await this.cdpSend(lane, tab, 'Runtime.addBinding', {
          name: '__wcuRecordEvent',
          executionContextName: worldName
        });
        const added = await this.cdpSend(lane, tab, 'Page.addScriptToEvaluateOnNewDocument', {
          source: scriptSource,
          worldName
        });
        session.scriptIdentifier = added?.identifier ?? null;

        const isolated = await this.cdpSend(lane, tab, 'Page.createIsolatedWorld', {
          frameId: mainFrameId,
          worldName,
          grantUniveralAccess: false
        });
        if (isolated?.executionContextId === undefined || isolated?.executionContextId === null) {
          throw Error('Page.createIsolatedWorld did not return executionContextId');
        }
        session.isolatedContextIds.add(isolated.executionContextId);
        await this.cdpSend(lane, tab, 'Runtime.evaluate', {
          contextId: isolated.executionContextId,
          expression: scriptSource,
          returnByValue: true
        });

        if (typeof lane.onCdpEvent === 'function') {
          session.unsubCdp = lane.onCdpEvent(tab, onCdpEvent);
        } else if (tab.browser?.cdp?.listeners instanceof Set) {
          tab.browser.cdp.listeners.add(onCdpEvent);
          session.unsubCdp = () => tab.browser.cdp.listeners.delete(onCdpEvent);
        }

        if (typeof lane.setRecordingAutomationHook === 'function') {
          session.unsubAutoHook = lane.setRecordingAutomationHook(tab.key, (active) => {
            session.suppressAutoEvents = Boolean(active);
          });
        }

        this.active = session;
        lane.setRecordingActive?.(tab.key, true);
        lane.registerRecordingCleanup?.(tab.key, () => this.cleanupForClose(tab.key));
        lane.updateIndicator?.(tab).catch?.(() => {});
      } catch (error) {
        session.unsubCdp?.();
        session.unsubAutoHook?.();
        await this.teardownPageInstrumentation(session).catch(() => {});
        lane.setRecordingActive?.(tab.key, false);
        this.active = null;
        if (/^WORKFLOW_/.test(String(error?.message))) throw error;
        throw Error(`WORKFLOW_ISOLATION_UNAVAILABLE: failed to initialize isolated recording world (${error?.message ?? error}).`);
      }

      return {
        recording: true,
        browserTab: tab.key,
        ...(session.expectedOrigin ? { origin: session.expectedOrigin } : {})
      };
    } finally {
      this.starting = false;
    }
  }

  handleCdpEvent(session, msg) {
    if (this.active !== session || session.cleaningUp) return;
    const { method, params = {}, sessionId } = msg;
    if (method === 'Target.targetDestroyed' && params.targetId === session.tab.targetId) {
      void this.cleanupForClose(session.tab.key);
      return;
    }
    if (method === 'Target.detachedFromTarget' && params.sessionId && params.sessionId === session.tab.sessionId) {
      void this.cleanupForClose(session.tab.key);
      return;
    }
    if (method === 'Lane.closed') {
      void this.cleanupForClose(session.tab.key);
      return;
    }
    if (session.mode === 'extension') {
      if (method === 'DSH.recordingStopped') {
        if (!params.recordingId || params.recordingId === session.recordingId) {
          void this.cleanupForClose(session.tab.key);
        }
        return;
      }
      if (method === 'DSH.recordingEvent') {
        if (params.recordingId !== session.recordingId || !params.event || typeof params.event !== 'object') return;
        const now = Date.now();
        if (now - session.eventWindowStart >= 1000) {
          session.eventWindowStart = now;
          session.eventWindowCount = 0;
        }
        if (session.totalEvents >= MAX_EVENTS_PER_SESSION || session.eventWindowCount >= MAX_EVENTS_PER_SECOND) return;
        session.totalEvents++;
        session.eventWindowCount++;
        this.recordDomEvent(session, params.event);
        return;
      }
      if (method === 'DSH.recordingNavigated') {
        if (params.recordingId !== session.recordingId) return;
        if (params.unsafeUrl === true) {
          this.recordUnsafeNavigationBarrier(session);
          return;
        }
        if (typeof params.urlTemplate === 'string' && params.urlTemplate) {
          try {
            const verified = sanitizeUrlForWorkflow(params.urlTemplate);
            this.recordSanitizedNavigation(session, {
              origin: params.origin || verified.origin,
              urlTemplate: verified.urlTemplate,
              queryOrHashRedacted: Boolean(params.queryOrHashRedacted || verified.queryOrHashRedacted)
            });
          } catch {
            this.recordUnsafeNavigationBarrier(session);
          }
          return;
        }
        if (typeof params.url === 'string') {
          this.recordSameOriginNavigation(session, params.url);
        }
        return;
      }
      if (method === 'DSH.userStopped') {
        void this.cleanupForClose(session.tab.key);
        return;
      }
      return;
    }
    if (method === 'Target.targetCreated' && params.targetInfo?.openerId === session.tab.targetId) {
      const last = session.steps.at(-1);
      if (!(last?.type === 'manual_barrier' && last.reason === 'POPUP_TAB_UNSUPPORTED') && session.steps.length < MAX_WORKFLOW_STEPS) {
        session.steps.push({
          type: 'manual_barrier',
          reason: 'POPUP_TAB_UNSUPPORTED',
          errorCode: 'WORKFLOW_MANUAL_BARRIER'
        });
      }
      return;
    }
    if (sessionId && session.tab.sessionId && sessionId !== session.tab.sessionId) return;

    if (method === 'Runtime.executionContextCreated') {
      const ctx = params.context;
      if (
        ctx &&
        ctx.id !== undefined &&
        ctx.name === session.worldName &&
        ctx.auxData?.frameId === session.mainFrameId &&
        ctx.auxData?.isDefault === false
      ) {
        session.isolatedContextIds.add(ctx.id);
      }
      return;
    }

    if (method === 'Runtime.executionContextDestroyed') {
      if (params.executionContextId !== undefined) {
        session.isolatedContextIds.delete(params.executionContextId);
      }
      return;
    }

    if (method === 'Runtime.executionContextsCleared') {
      session.isolatedContextIds.clear();
      return;
    }

    const automated = session.suppressAutoEvents || session.lane?.isRecordingAutomating?.(session.tab.key) === true;

    const isMainFrameNav =
      (method === 'Page.frameNavigated' && !params.frame?.parentId) ||
      (method === 'Page.navigatedWithinDocument' && (!params.frameId || params.frameId === session.mainFrameId));
    if (isMainFrameNav) {
      if (automated) return;
      const rawUrl = method === 'Page.navigatedWithinDocument' ? params.url : params.frame?.url;
      this.recordSameOriginNavigation(session, rawUrl);
      return;
    }

    if (method === 'Runtime.bindingCalled' && params.name === '__wcuRecordEvent') {
      if (automated) return;
      if (!session.isolatedContextIds.has(params.executionContextId)) return;

      const rawPayload = String(params.payload ?? '');
      if (Buffer.byteLength(rawPayload, 'utf8') > MAX_BINDING_PAYLOAD_BYTES) return;
      const now = Date.now();
      if (now - session.eventWindowStart >= 1000) {
        session.eventWindowStart = now;
        session.eventWindowCount = 0;
      }
      if (session.totalEvents >= MAX_EVENTS_PER_SESSION || session.eventWindowCount >= MAX_EVENTS_PER_SECOND) return;
      session.totalEvents++;
      session.eventWindowCount++;

      let payload;
      try {
        payload = JSON.parse(rawPayload);
      } catch {
        return;
      }
      if (!payload || typeof payload !== 'object' || payload.token !== session.recordToken) return;
      this.recordDomEvent(session, payload);
    }
  }

  recordUnsafeNavigationBarrier(session) {
    const last = session.steps.at(-1);
    if (!(last?.type === 'manual_barrier' && last.reason === 'UNSAFE_NAVIGATION_URL') && session.steps.length < MAX_WORKFLOW_STEPS) {
      session.steps.push({
        type: 'manual_barrier',
        reason: 'UNSAFE_NAVIGATION_URL',
        errorCode: 'WORKFLOW_MANUAL_BARRIER'
      });
    }
  }

  recordSanitizedNavigation(session, sanitized) {
    const samePathClean =
      sanitized.urlTemplate === session.lastNavigatedUrl &&
      !sanitized.queryOrHashRedacted &&
      !session.lastNavigatedQueryOrHashRedacted;
    if (samePathClean) return;
    const samePathBothRedacted =
      sanitized.urlTemplate === session.lastNavigatedUrl &&
      sanitized.queryOrHashRedacted &&
      session.lastNavigatedQueryOrHashRedacted;
    session.lastNavigatedUrl = sanitized.urlTemplate;
    session.lastNavigatedQueryOrHashRedacted = sanitized.queryOrHashRedacted;
    if (!session.initialRoute) {
      session.initialRoute = sanitized.urlTemplate;
      session.initialQueryOrHashRedacted = sanitized.queryOrHashRedacted;
    }
    session.expectedOrigin ||= sanitized.origin;
    if (samePathBothRedacted) return;
    if (session.steps.length < MAX_WORKFLOW_STEPS) {
      const lastStep = session.steps.at(-1);
      const clickTriggered =
        session.lastClickAt > 0 &&
        Date.now() - session.lastClickAt <= CLICK_NAVIGATION_WINDOW_MS &&
        (lastStep?.type === 'click' || lastStep?.type === 'keypress');
      if (clickTriggered) {
        session.steps.push({
          type: 'wait_for',
          urlPrefix: sanitized.urlTemplate,
          ...(sanitized.queryOrHashRedacted ? { queryOrHashRedacted: true } : {}),
          timeoutMs: 5000
        });
      } else {
        session.steps.push({
          type: 'navigate',
          urlTemplate: sanitized.urlTemplate,
          origin: sanitized.origin,
          ...(sanitized.queryOrHashRedacted ? { queryOrHashRedacted: true } : {})
        });
      }
    }
  }

  recordSameOriginNavigation(session, rawUrl) {
    if (!rawUrl || /^about:blank$/i.test(rawUrl)) return;
    let sanitized;
    try {
      sanitized = sanitizeUrlForWorkflow(rawUrl);
    } catch {
      this.recordUnsafeNavigationBarrier(session);
      return;
    }
    this.recordSanitizedNavigation(session, sanitized);
  }

  recordDomEvent(session, payload) {
    if (session.steps.length >= MAX_WORKFLOW_STEPS && payload.kind !== 'submit') return;
    const { selector, fallbackSelectors } = cleanSelectorList(payload.selector, payload.fallbackSelectors);
    const nowTs = Number.isFinite(payload.timestamp) ? payload.timestamp : Date.now();
    const buildBundleForPayload = (structuralOnly = false) => {
      const rawCandidates = [];
      if (Array.isArray(payload.selectorCandidates)) {
        for (const cand of payload.selectorCandidates) {
          if (cand && typeof cand.expr === 'string' && cand.expr.trim()) rawCandidates.push(cand);
        }
      }
      if (selector) rawCandidates.push({ expr: selector, unique: true });
      for (const fb of fallbackSelectors) rawCandidates.push({ expr: fb, unique: true });
      if (!rawCandidates.length) return undefined;
      const bundle = buildSelectorBundle(rawCandidates, {
        inShadowDom: payload.inShadowDom === true,
        shadowDepth: Number.isInteger(payload.shadowDepth) ? payload.shadowDepth : 0,
        structuralOnly
      });
      return bundle.entries.length ? bundle : undefined;
    };

    if (payload.kind === 'compositionend') {
      session.lastCompositionEndAt = nowTs;
      return;
    }

    if (payload.kind === 'captcha_barrier') {
      const last = session.steps.at(-1);
      if (last?.type === 'manual_barrier' && last.reason === 'CAPTCHA' && last.selector === (selector || undefined)) return;
      session.steps.push({
        type: 'manual_barrier',
        reason: 'CAPTCHA',
        errorCode: 'WORKFLOW_MANUAL_BARRIER',
        ...(selector ? { selector } : {})
      });
      return;
    }

    if (payload.kind === 'click' || payload.kind === 'double_click') {
      const isDoubleClick =
        payload.kind === 'double_click' || payload.clickCount === 2 || payload.detail === 2;
      if (!selector) {
        if (payload.sensitive === true) {
          const last = session.steps.at(-1);
          if (!(last?.type === 'manual_barrier' && last.reason === 'SENSITIVE_CLICK_TARGET') && session.steps.length < MAX_WORKFLOW_STEPS) {
            session.steps.push({
              type: 'manual_barrier',
              reason: 'SENSITIVE_CLICK_TARGET',
              errorCode: 'WORKFLOW_MANUAL_BARRIER'
            });
          }
        }
        return;
      }
      const scrubbedHint = payload.sensitive ? undefined : scrubTextHintForPii(payload.textHint);
      const textHint = scrubbedHint ? cleanTextHint(scrubbedHint, 80) : undefined;
      const selectorBundle = buildBundleForPayload(payload.sensitive === true);
      const lowerTag = String(payload.tag ?? '').toLowerCase();
      const lowerInputType = String(payload.inputType ?? '').toLowerCase();
      const isTextFocusClick =
        payload.isSubmit !== true &&
        ((lowerTag === 'input' && !['submit', 'button', 'image', 'checkbox', 'radio', 'reset'].includes(lowerInputType)) ||
          lowerTag === 'textarea');
      const clickMeta = {
        selector,
        fallbackSelectors,
        textHint,
        ariaLabel: payload.ariaLabel,
        name: payload.name,
        id: payload.id,
        isSubmit: payload.isSubmit === true,
        inputType: payload.inputType,
        tag: payload.tag,
        role: payload.role
      };
      const isReadonlyNav = !isTextFocusClick && isReadonlyNavClickCandidate(clickMeta);
      const risk = isTextFocusClick || isReadonlyNav
        ? { risky: false }
        : classifyWorkflowClickRisk(clickMeta);
      session.lastClickAt = nowTs;
      const prevStep = session.steps.at(-1);
      if (
        isDoubleClick &&
        prevStep &&
        prevStep.type === 'click' &&
        prevStep.selector === selector &&
        (!Number.isFinite(prevStep.timestamp) || nowTs - prevStep.timestamp <= 500)
      ) {
        prevStep.clickCount = 2;
        if (risk.risky) {
          prevStep.risky = true;
          prevStep.riskReason ||= risk.riskReason;
        }
        if (selectorBundle && (!prevStep.selectorBundle || (selectorBundle.bestScore ?? 0) > (prevStep.selectorBundle.bestScore ?? 0))) {
          prevStep.selectorBundle = selectorBundle;
        }
        prevStep.timestamp = nowTs;
        return;
      }
      session.steps.push({
        type: 'click',
        selector,
        ...(isDoubleClick ? { clickCount: 2 } : {}),
        ...(fallbackSelectors.length ? { fallbackSelectors } : {}),
        ...(selectorBundle ? { selectorBundle } : {}),
        ...(textHint ? { textHint } : {}),
        ...(payload.role ? { role: String(payload.role).toLowerCase() } : {}),
        ...(isReadonlyNav ? { actionIntent: 'readonly_nav', risky: false } : {}),
        ...(session.lastNavigatedUrl ? { expectedRoute: session.lastNavigatedUrl } : {}),
        ...(session.lastNavigatedQueryOrHashRedacted ? { queryOrHashRedacted: true } : {}),
        ...(risk.risky ? { risky: true, riskReason: risk.riskReason } : {}),
        timestamp: nowTs
      });
      return;
    }

    if (payload.kind === 'set_value' || payload.kind === 'type_text' || payload.kind === 'select') {
      const effectiveInputType =
        payload.kind === 'select'
          ? 'select'
          : (cleanTextHint(payload.inputType || 'text', 40) || 'text');
      const pii = classifyInputPii({
        inputType: effectiveInputType,
        autocomplete: payload.autocomplete,
        name: payload.name,
        id: payload.id,
        ariaLabel: payload.ariaLabel,
        placeholder: payload.placeholder,
        labelHint: payload.labelHint,
        selector
      });
      const sensitive = payload.sensitive === true || pii.tier === 'A' || isSensitiveFieldMeta({
        inputType: effectiveInputType,
        autocomplete: payload.autocomplete,
        name: payload.name,
        id: payload.id,
        ariaLabel: payload.ariaLabel,
        placeholder: payload.placeholder,
        selector
      });
      if (!selector) {
        if (sensitive) {
          const last = session.steps.at(-1);
          if (!(last?.type === 'manual_barrier' && last.reason === 'SENSITIVE_INPUT') && session.steps.length < MAX_WORKFLOW_STEPS) {
            session.steps.push({
              type: 'manual_barrier',
              reason: 'SENSITIVE_INPUT',
              errorCode: 'WORKFLOW_MANUAL_BARRIER'
            });
          }
        }
        return;
      }
      const last = session.steps.at(-1);
      if (last?.type === 'set_value' && last.selector === selector) {
        if (sensitive) last.sensitive = true;
        if (payload.kind === 'type_text') last.inputMethod = 'type_text';
        if (payload.kind === 'select') last.inputType = 'select';
        last.timestamp = nowTs;
        return;
      }
      let inputKey = session.lastSetValueBySelector.get(selector);
      if (!inputKey) {
        inputKey = nextNeutralInputKey(session.usedKeys);
        session.lastSetValueBySelector.set(selector, inputKey);
      }
      const rawLabel = sensitive
        ? undefined
        : scrubTextHintForPii(payload.labelHint || payload.ariaLabel || payload.placeholder || payload.name);
      const localLabelHint = rawLabel ? cleanTextHint(rawLabel, 80) : undefined;
      const selectorBundle = buildBundleForPayload(sensitive || pii.structuralOnly);
      session.steps.push({
        type: 'set_value',
        selector,
        ...(fallbackSelectors.length ? { fallbackSelectors } : {}),
        ...(selectorBundle ? { selectorBundle } : {}),
        inputKey,
        ...(localLabelHint ? { labelHint: localLabelHint } : {}),
        ...(pii.tier === 'B' && pii.piiMask ? { piiMask: pii.piiMask } : {}),
        ...(session.lastNavigatedUrl ? { expectedRoute: session.lastNavigatedUrl } : {}),
        ...(session.lastNavigatedQueryOrHashRedacted ? { queryOrHashRedacted: true } : {}),
        inputType: effectiveInputType,
        ...(payload.kind === 'type_text' ? { inputMethod: 'type_text' } : {}),
        sensitive,
        required: true,
        timestamp: nowTs
      });
      return;
    }

    if (payload.kind === 'submit') {
      for (let i = session.steps.length - 1; i >= 0 && i >= session.steps.length - 2; i--) {
        const prev = session.steps[i];
        if (prev.type === 'click' || prev.type === 'keypress') {
          prev.risky = true;
          prev.riskReason ||= 'form_submit';
          break;
        }
      }
      return;
    }

    if (payload.kind === 'keypress') {
      if (
        isImeComposingEvent(
          { isComposing: payload.isComposing, keyCode: payload.keyCode, which: payload.which, key: payload.key },
          Number.isFinite(payload.compositionEndAt) ? payload.compositionEndAt : (session.lastCompositionEndAt || 0),
          nowTs
        )
      ) {
        return;
      }
      if (payload.key === 'Enter') {
        const selectorBundle = buildBundleForPayload(false);
        session.lastClickAt = nowTs;
        session.steps.push({
          type: 'keypress',
          key: 'Enter',
          ...(selector ? { selector } : {}),
          ...(fallbackSelectors.length ? { fallbackSelectors } : {}),
          ...(selectorBundle ? { selectorBundle } : {}),
          ...(session.lastNavigatedUrl ? { expectedRoute: session.lastNavigatedUrl } : {}),
          ...(session.lastNavigatedQueryOrHashRedacted ? { queryOrHashRedacted: true } : {}),
          risky: true,
          riskReason: payload.isSubmit ? 'form_submit' : 'enter_keypress_submit',
          timestamp: nowTs
        });
      }
    }
  }

  async teardownPageInstrumentation(session) {
    const { lane, tab, scriptIdentifier, isolatedContextIds } = session;
    if (session.mode === 'extension') {
      if (tab?.browser?.cdp?.send && !tab.browser.cdp.closed) {
        await tab.browser.cdp.send('DSH.recordStop', {
          targetId: tab.targetId,
          recordingId: session.recordingId
        }, undefined, 3000).catch(() => {});
      }
      return;
    }
    if (tab.closed || !tab.sessionId) return;
    const cleanupExpr = 'try { globalThis.__wcuRecorderCleanup?.(); } catch {}';
    for (const ctxId of isolatedContextIds) {
      await this.cdpSend(lane, tab, 'Runtime.evaluate', {
        contextId: ctxId,
        expression: cleanupExpr,
        returnByValue: true
      }).catch(() => {});
    }
    isolatedContextIds.clear();
    if (scriptIdentifier) {
      await this.cdpSend(lane, tab, 'Page.removeScriptToEvaluateOnNewDocument', {
        identifier: scriptIdentifier
      }).catch(() => {});
    }
    await this.cdpSend(lane, tab, 'Runtime.removeBinding', {
      name: '__wcuRecordEvent'
    }).catch(() => {});
  }

  async stop({ browserTab } = {}) {
    if (!this.active && this.stopping) {
      if (browserTab && browserTab !== this.stopping.tabKey) {
        throw Error(`WORKFLOW_RECORDING_NOT_ACTIVE: active recording is on tab ${this.stopping.tabKey}, not ${browserTab}.`);
      }
      return this.stopping.promise;
    }
    const session = this.active;
    if (!session) {
      throw Error('WORKFLOW_RECORDING_NOT_ACTIVE: no workflow recording is currently active.');
    }
    if (browserTab && browserTab !== session.tab.key) {
      throw Error(`WORKFLOW_RECORDING_NOT_ACTIVE: active recording is on tab ${session.tab.key}, not ${browserTab}.`);
    }
    // Claim session synchronously before first await so concurrent stop() calls share one draft.
    this.active = null;
    session.cleaningUp = true;
    const stopPromise = (async () => {
      try {
        session.unsubCdp?.();
        session.unsubAutoHook?.();
        this.clearPendingForTab(session.tab.key);
        await this.teardownPageInstrumentation(session);
      } finally {
        session.lane.setRecordingActive?.(session.tab.key, false);
      }
      const compressed = compressRecordedSteps(session.steps).map((step) => {
        if (!step || typeof step !== 'object' || !Object.hasOwn(step, 'timestamp')) return step;
        const { timestamp: _ts, ...cleanStep } = step;
        return cleanStep;
      });
      const draft = createDraftObject({
        source: 'recorded',
        title: session.title,
        description: session.description,
        expectedOrigin: session.expectedOrigin,
        expectedRoute: session.initialRoute || '',
        expectedRouteQueryOrHashRedacted: session.initialQueryOrHashRedacted === true,
        expectedTitleHint: session.expectedTitleHint,
        steps: compressed
      });
      return { draft };
    })();
    this.stopping = { tabKey: session.tab.key, promise: stopPromise };
    try {
      return await stopPromise;
    } finally {
      if (this.stopping?.promise === stopPromise) this.stopping = null;
    }
  }

  clearPendingForTab(tabKey) {
    if (!tabKey) {
      this.pendingExtensionStarts.clear();
      return;
    }
    for (const [k, entry] of this.pendingExtensionStarts) {
      if (entry?.tabKey === tabKey) this.pendingExtensionStarts.delete(k);
    }
  }

  async cleanupForClose(tabKey) {
    this.clearPendingForTab(tabKey);
    const session = this.active;
    if (!session || (tabKey && session.tab.key !== tabKey)) return null;
    this.active = null;
    session.cleaningUp = true;
    try {
      session.unsubCdp?.();
      session.unsubAutoHook?.();
      await this.teardownPageInstrumentation(session).catch(() => {});
    } finally {
      session.lane.setRecordingActive?.(session.tab.key, false);
    }
    if (!session.steps.length) return null;
    const compressed = compressRecordedSteps(session.steps).map((step) => {
      if (!step || typeof step !== 'object' || !Object.hasOwn(step, 'timestamp')) return step;
      const { timestamp: _ts, ...cleanStep } = step;
      return cleanStep;
    });
    const draft = createDraftObject({
      source: 'recorded',
      title: session.title,
      description: session.description,
      expectedOrigin: session.expectedOrigin,
      expectedRoute: session.initialRoute || '',
      expectedRouteQueryOrHashRedacted: session.initialQueryOrHashRedacted === true,
      expectedTitleHint: session.expectedTitleHint,
      steps: compressed
    });
    await writeDraft(draft, this.env).catch(() => {});
    return draft;
  }

  async finalizeSidePanelSession(session, { reason = 'stopped', env, autoStopped = false } = {}) {
    if (!session) {
      return { ok: false, ignored: true, reason: 'unknown_recording_id', saved: false };
    }
    this.sidePanelSessions.delete(session.recordingId);
    session.cleaningUp = true;
    const compressed = compressRecordedSteps(session.steps).map((step) => {
      if (!step || typeof step !== 'object' || !Object.hasOwn(step, 'timestamp')) return step;
      const { timestamp: _ts, ...cleanStep } = step;
      return cleanStep;
    });
    if (reason === 'init_failed' || compressed.length === 0) {
      return {
        ok: true,
        event: 'stopped',
        recordingId: session.recordingId,
        ...(session.targetId ? { targetId: session.targetId } : {}),
        ...(session.browserId ? { browserId: session.browserId } : {}),
        reason,
        ...(autoStopped ? { autoStopped: true } : {}),
        draftId: null,
        stepCount: 0,
        saved: false
      };
    }
    const draft = createDraftObject({
      source: 'recorded',
      title: session.title,
      description: session.description,
      expectedOrigin: session.expectedOrigin,
      expectedRoute: session.initialRoute || '',
      expectedRouteQueryOrHashRedacted: session.initialQueryOrHashRedacted === true,
      expectedTitleHint: session.expectedTitleHint,
      steps: compressed
    });
    if (containsForbiddenPlaintextKey(draft)) {
      throw Error('INVALID_TEST_CASE: side-panel workflow draft failed zero-plaintext assertion.');
    }
    const targetEnv = env || this.env;
    await writeDraft(draft, targetEnv);
    return {
      ok: true,
      event: 'stopped',
      recordingId: session.recordingId,
      ...(session.targetId ? { targetId: session.targetId } : {}),
      ...(session.browserId ? { browserId: session.browserId } : {}),
      reason,
      ...(autoStopped ? { autoStopped: true } : {}),
      draftId: draft.draftId,
      stepCount: draft.steps.length,
      saved: true,
      origin: draft.expectedOrigin,
      summary: summarizeDraft(draft),
      draft,
      notification: {
        method: 'DSH.recordingDraftSaved',
        params: {
          recordingId: session.recordingId,
          ...(session.targetId ? { targetId: session.targetId } : {}),
          draftId: draft.draftId,
          stepCount: draft.steps.length,
          origin: draft.expectedOrigin,
          reason
        }
      }
    };
  }

  async ingestSidePanelRecordingEvent(event, options = {}) {
    const { method, params } = parseSidePanelEnvelope(event);
    const targetEnv = options?.env || this.env;
    const recordingId = typeof params.recordingId === 'string' ? params.recordingId.trim() : '';

    if (method === 'DSH.recordingStarted') {
      const sourceRaw = typeof params.source === 'string' ? params.source.trim().toLowerCase() : '';
      const isUiInitiated =
        SIDE_PANEL_RECORDING_ID_RE.test(recordingId) ||
        SIDE_PANEL_UI_SOURCES.has(sourceRaw) ||
        params.userInitiated === true;
      if (!recordingId || !EXTERNAL_RECORDING_ID_RE.test(recordingId) || !isUiInitiated) {
        return { ok: false, ignored: true, reason: 'not_side_panel_recording', saved: false };
      }
      if (this.active && this.active.recordingId === recordingId) {
        return { ok: true, ignored: true, reason: 'already_managed_by_active_session', saved: false };
      }
      const existing = this.sidePanelSessions.get(recordingId);
      if (existing && !existing.cleaningUp) {
        return {
          ok: true,
          event: 'started',
          recording: true,
          recordingId,
          ...(existing.expectedOrigin ? { origin: existing.expectedOrigin } : {}),
          stepCount: existing.steps.length,
          duplicate: true,
          saved: false
        };
      }
      if (this.sidePanelSessions.size >= MAX_SIDE_PANEL_SESSIONS) {
        const nowTs = Date.now();
        for (const [oldId, oldSess] of this.sidePanelSessions) {
          if (oldSess.cleaningUp || (oldSess.deadline && nowTs > oldSess.deadline)) {
            this.sidePanelSessions.delete(oldId);
          }
        }
        if (this.sidePanelSessions.size >= MAX_SIDE_PANEL_SESSIONS) {
          const oldestKey = this.sidePanelSessions.keys().next().value;
          if (oldestKey) this.sidePanelSessions.delete(oldestKey);
        }
      }

      let expectedOrigin = '';
      let initialRoute = '';
      let initialQueryOrHashRedacted = false;
      const initialSteps = [];

      if (params.origin !== undefined && params.origin !== null && String(params.origin).trim() !== '') {
        const strictOrig = resolveStrictHttpOrigin(String(params.origin));
        if (!strictOrig) {
          return { ok: false, error: 'INVALID_WORKFLOW_URL', reason: 'invalid_origin', saved: false };
        }
        expectedOrigin = strictOrig;
      }

      if (params.unsafeUrl === true) {
        initialSteps.push({
          type: 'manual_barrier',
          reason: 'UNSAFE_NAVIGATION_URL',
          errorCode: 'WORKFLOW_MANUAL_BARRIER'
        });
      } else {
        const rawStartUrl =
          (typeof params.urlTemplate === 'string' && params.urlTemplate.trim()) ||
          (typeof params.url === 'string' && params.url.trim()) ||
          '';
        if (rawStartUrl && !/^about:blank$/i.test(rawStartUrl)) {
          let verified;
          try {
            verified = sanitizeUrlForWorkflow(rawStartUrl);
          } catch {
            return { ok: false, error: 'INVALID_WORKFLOW_URL', reason: 'invalid_start_url', saved: false };
          }
          if (verified.origin === 'file://') {
            return { ok: false, error: 'INVALID_WORKFLOW_URL', reason: 'unsupported_origin', saved: false };
          }
          if (expectedOrigin && verified.origin !== expectedOrigin) {
            return { ok: false, error: 'CROSS_ORIGIN_START', reason: 'origin_mismatch', saved: false };
          }
          expectedOrigin = verified.origin;
          initialRoute = verified.urlTemplate;
          initialQueryOrHashRedacted = Boolean(params.queryOrHashRedacted || verified.queryOrHashRedacted);
        }
      }

      let hostFallbackTitle = 'Recorded browser workflow';
      if (expectedOrigin) {
        try {
          const host = new URL(expectedOrigin).hostname;
          if (host) hostFallbackTitle = `Recorded workflow (${host})`;
        } catch {}
      }
      const safePageTitle = isSafeTitle(params.title) ? cleanTextHint(params.title, 120) : undefined;
      const explicitName = typeof params.name === 'string' && isSafeTitle(params.name) ? cleanTextHint(params.name, 180) : '';
      const title = cleanTextHint(explicitName || safePageTitle || hostFallbackTitle, 180) || 'Recorded browser workflow';
      const description = typeof params.description === 'string' && params.description.trim()
        ? cleanTextHint(params.description, 500)
        : undefined;

      const session = {
        mode: 'sidepanel',
        source: sourceRaw || 'sidepanel',
        recordingId,
        targetId: typeof params.targetId === 'string' ? cleanTextHint(params.targetId, 128) || '' : '',
        browserId: typeof params.browserId === 'string' ? cleanTextHint(params.browserId, 128) || '' : '',
        tabKey: typeof params.tabKey === 'string' ? cleanTextHint(params.tabKey, 128) || '' : '',
        deadline: Number.isFinite(Number(params.deadline)) && Number(params.deadline) > 0 ? Number(params.deadline) : 0,
        totalEvents: 0,
        eventWindowStart: Date.now(),
        eventWindowCount: 0,
        lastClickAt: 0,
        lastCompositionEndAt: 0,
        title,
        description,
        expectedOrigin,
        initialRoute,
        initialQueryOrHashRedacted,
        expectedTitleHint: safePageTitle,
        lastNavigatedUrl: initialRoute,
        lastNavigatedQueryOrHashRedacted: initialQueryOrHashRedacted,
        steps: initialSteps,
        usedKeys: new Set(),
        lastSetValueBySelector: new Map(),
        cleaningUp: false
      };
      this.sidePanelSessions.set(recordingId, session);
      return {
        ok: true,
        event: 'started',
        recording: true,
        recordingId,
        ...(session.expectedOrigin ? { origin: session.expectedOrigin } : {}),
        stepCount: session.steps.length,
        saved: false
      };
    }

    if (method === 'DSH.recordingEvent') {
      const session = recordingId ? this.sidePanelSessions.get(recordingId) : null;
      if (!session || session.cleaningUp) {
        return { ok: false, ignored: true, reason: 'unknown_recording_id', saved: false };
      }
      if (session.deadline && Date.now() > session.deadline) {
        return this.finalizeSidePanelSession(session, { reason: 'timeout', env: targetEnv, autoStopped: true });
      }
      const rawDomEvent =
        params.event && typeof params.event === 'object' && !Array.isArray(params.event)
          ? params.event
          : null;
      if (!rawDomEvent) {
        return { ok: false, ignored: true, reason: 'invalid_event', saved: false };
      }

      // Same-origin guard if event envelope carries origin/url metadata.
      const eventOriginCandidates = [params.origin, rawDomEvent.origin, rawDomEvent.url]
        .map((cand) => (typeof cand === 'string' ? cand.trim() : cand))
        .filter((cand) => cand !== undefined && cand !== null && cand !== '');
      for (const eventOriginCandidate of eventOriginCandidates) {
        const resolvedEventOrigin = resolveStrictHttpOrigin(String(eventOriginCandidate));
        if (!resolvedEventOrigin) {
          return this.finalizeSidePanelSession(session, { reason: 'cross_origin', env: targetEnv, autoStopped: true });
        }
        if (!session.expectedOrigin) {
          session.expectedOrigin = resolvedEventOrigin;
        } else if (resolvedEventOrigin !== session.expectedOrigin) {
          return this.finalizeSidePanelSession(session, { reason: 'cross_origin', env: targetEnv, autoStopped: true });
        }
      }

      const nowTs = Date.now();
      if (nowTs - session.eventWindowStart >= 1000) {
        session.eventWindowStart = nowTs;
        session.eventWindowCount = 0;
      }
      if (session.totalEvents >= MAX_EVENTS_PER_SESSION || session.eventWindowCount >= MAX_EVENTS_PER_SECOND) {
        return { ok: true, event: 'rate_limited', recordingId, stepCount: session.steps.length, saved: false };
      }
      session.totalEvents++;
      session.eventWindowCount++;

      const cleanEvent = sanitizeSidePanelDomEvent(rawDomEvent);
      if (!cleanEvent) {
        return { ok: true, event: 'ignored', recordingId, stepCount: session.steps.length, saved: false };
      }

      // Side-panel redaction guarantee: ANY sensitive input (password/OTP/card/Tier-A PII)
      // ALWAYS becomes a manual_barrier with ZERO selector/plaintext retention.
      if (cleanEvent.kind === 'set_value' || cleanEvent.kind === 'type_text' || cleanEvent.kind === 'select') {
        const { selector: candSel } = cleanSelectorList(cleanEvent.selector, cleanEvent.fallbackSelectors);
        const effInputType =
          cleanEvent.kind === 'select'
            ? 'select'
            : (cleanTextHint(cleanEvent.inputType || 'text', 40) || 'text');
        const pii = classifyInputPii({
          inputType: effInputType,
          autocomplete: cleanEvent.autocomplete,
          name: cleanEvent.name,
          id: cleanEvent.id,
          ariaLabel: cleanEvent.ariaLabel,
          placeholder: cleanEvent.placeholder,
          labelHint: cleanEvent.labelHint,
          selector: candSel
        });
        const isSensitiveInput =
          cleanEvent.sensitive === true ||
          pii.tier === 'A' ||
          isSensitiveFieldMeta({
            inputType: effInputType,
            autocomplete: cleanEvent.autocomplete,
            name: cleanEvent.name,
            id: cleanEvent.id,
            ariaLabel: cleanEvent.ariaLabel,
            placeholder: cleanEvent.placeholder,
            selector: candSel
          });
        if (isSensitiveInput) {
          const last = session.steps.at(-1);
          if (!(last?.type === 'manual_barrier' && last.reason === 'SENSITIVE_INPUT') && session.steps.length < MAX_WORKFLOW_STEPS) {
            session.steps.push({
              type: 'manual_barrier',
              reason: 'SENSITIVE_INPUT',
              errorCode: 'WORKFLOW_MANUAL_BARRIER'
            });
          }
          return {
            ok: true,
            event: 'recorded',
            recordingId,
            stepCount: session.steps.length,
            barrier: 'SENSITIVE_INPUT',
            saved: false
          };
        }
      }

      this.recordDomEvent(session, cleanEvent);
      return {
        ok: true,
        event: 'recorded',
        recordingId,
        stepCount: session.steps.length,
        saved: false
      };
    }

    if (method === 'DSH.recordingNavigated') {
      const session = recordingId ? this.sidePanelSessions.get(recordingId) : null;
      if (!session || session.cleaningUp) {
        return { ok: false, ignored: true, reason: 'unknown_recording_id', saved: false };
      }
      if (session.deadline && Date.now() > session.deadline) {
        return this.finalizeSidePanelSession(session, { reason: 'timeout', env: targetEnv, autoStopped: true });
      }

      const rawOriginParam = typeof params.origin === 'string' ? params.origin.trim() : '';
      const declaredOrigin = rawOriginParam ? resolveStrictHttpOrigin(rawOriginParam) : '';
      if (rawOriginParam && !declaredOrigin) {
        return this.finalizeSidePanelSession(session, { reason: 'cross_origin', env: targetEnv, autoStopped: true });
      }
      if (declaredOrigin) {
        if (!session.expectedOrigin) {
          session.expectedOrigin = declaredOrigin;
        } else if (declaredOrigin !== session.expectedOrigin) {
          return this.finalizeSidePanelSession(session, { reason: 'cross_origin', env: targetEnv, autoStopped: true });
        }
      }

      if (params.unsafeUrl === true) {
        this.recordUnsafeNavigationBarrier(session);
        return {
          ok: true,
          event: 'navigated',
          recordingId,
          stepCount: session.steps.length,
          saved: false
        };
      }

      const rawUrl =
        (typeof params.urlTemplate === 'string' && params.urlTemplate.trim()) ||
        (typeof params.url === 'string' && params.url.trim()) ||
        '';
      if (rawUrl && !/^about:blank$/i.test(rawUrl)) {
        let sanitized;
        try {
          sanitized = sanitizeUrlForWorkflow(rawUrl);
        } catch {
          if (session.expectedOrigin) {
            return this.finalizeSidePanelSession(session, { reason: 'cross_origin', env: targetEnv, autoStopped: true });
          }
          this.recordUnsafeNavigationBarrier(session);
          return {
            ok: true,
            event: 'navigated',
            recordingId,
            stepCount: session.steps.length,
            saved: false
          };
        }
        if (sanitized.origin === 'file://' || (session.expectedOrigin && sanitized.origin !== session.expectedOrigin)) {
          return this.finalizeSidePanelSession(session, { reason: 'cross_origin', env: targetEnv, autoStopped: true });
        }
        this.recordSanitizedNavigation(session, {
          origin: sanitized.origin,
          urlTemplate: sanitized.urlTemplate,
          queryOrHashRedacted: Boolean(params.queryOrHashRedacted || sanitized.queryOrHashRedacted)
        });
      }
      return {
        ok: true,
        event: 'navigated',
        recordingId,
        stepCount: session.steps.length,
        saved: false
      };
    }

    if (method === 'DSH.recordingStopped' || method === 'DSH.userStopped') {
      const session = recordingId
        ? this.sidePanelSessions.get(recordingId)
        : (method === 'DSH.userStopped' ? this.getActiveSidePanelSession() : null);
      if (!session || session.cleaningUp) {
        return { ok: false, ignored: true, reason: 'unknown_recording_id', saved: false };
      }
      const stopReason =
        typeof params.reason === 'string' && params.reason.trim()
          ? cleanTextHint(params.reason, 64) || 'stopped'
          : (method === 'DSH.userStopped' ? 'user_stopped' : 'stopped');
      return this.finalizeSidePanelSession(session, { reason: stopReason, env: targetEnv });
    }

    return { ok: false, ignored: true, reason: 'unsupported_event', saved: false };
  }
}

let _defaultSidePanelRecorder = null;
export async function ingestSidePanelRecordingEvent(event, options = {}) {
  if (options?.recorder && typeof options.recorder.ingestSidePanelRecordingEvent === 'function') {
    return options.recorder.ingestSidePanelRecordingEvent(event, options);
  }
  _defaultSidePanelRecorder ??= new WorkflowRecorder({ env: options?.env || process.env });
  return _defaultSidePanelRecorder.ingestSidePanelRecordingEvent(event, options);
}
