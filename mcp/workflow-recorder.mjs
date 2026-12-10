import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pluginDataRoot } from './data-paths.mjs';

export const MAX_WORKFLOW_STEPS = 100;
export const MAX_SELECTOR_LENGTH = 300;
export const DRAFT_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;
const MAX_BINDING_PAYLOAD_BYTES = 8192;
const MAX_EVENTS_PER_SESSION = 500;
const MAX_EVENTS_PER_SECOND = 60;
const CLICK_NAVIGATION_WINDOW_MS = 1500;

export const RISKY_KEYWORDS_RE = /\b(?:submit|pay|payment|order|buy|purchase|checkout|send|delete|remove|transfer|confirm|publish)\b|提交|下单|支付|付款|发送|删除|确认|购买|转账|发布/i;
const stableWorkflowJson = (value) =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]))
      : item
  );
export function computeWorkflowDigest(def) {
  return createHash('sha256')
    .update(
      stableWorkflowJson({
        version: 2,
        kind: def?.kind,
        name: def?.name,
        target: def?.target,
        steps: def?.steps
      })
    )
    .digest('hex');
}
export function computeDraftDigest(draft) {
  return createHash('sha256').update(stableWorkflowJson(draft)).digest('hex');
}
const SENSITIVE_FIELD_RE = /\b(?:password|passwd|pwd|otp|one[-_ ]?time|totp|verification[-_ ]?code|pin|cvv|cvc|secret|token|cc-number|cc-csc|cc-exp|cc-name)\b|密码|验证码|口令|密钥/i;
const JWT_SEGMENT_RE = /^[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/;
const LONG_HEX_SEGMENT_RE = /^[a-f0-9]{24,}$/i;
const MIXED_TOKEN_SEGMENT_RE = /^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9._~-]{12,}$/;
const EMAIL_SEGMENT_RE = /^[^@\s/]+@[^@\s/]+\.[^@\s/]+$/;
const SENSITIVE_PATH_PREFIXES = new Set(['token', 'reset', 'auth', 'code', 'session', 'verify', 'invite', 'key']);

export function testCasesRoot(env = process.env) {
  return env.WCU_TEST_CASE_DIR || path.join(pluginDataRoot(env), 'test-cases');
}

export function draftsDir(env = process.env) {
  return path.join(testCasesRoot(env), 'drafts');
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
  const queryOrHashRedacted = Boolean(parsed.search || parsed.hash || /[?#]/.test(rawAfterAuthority));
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
      MIXED_TOKEN_SEGMENT_RE.test(decoded) ||
      MIXED_TOKEN_SEGMENT_RE.test(raw) ||
      EMAIL_SEGMENT_RE.test(decoded) ||
      EMAIL_SEGMENT_RE.test(raw)
    ) {
      pathRedacted = true;
      return ':token';
    }
    return decoded === ':token' ? ':token' : /^[A-Za-z0-9._~:-]+$/.test(decoded) ? decoded : encodeURIComponent(decoded);
  });
  const safePath = redactedSegments.join('/') || '/';

  if (protocol === 'file:') {
    return {
      urlTemplate: `file://${safePath}`,
      origin: 'file://',
      pathname: safePath,
      pathRedacted,
      queryOrHashRedacted
    };
  }
  return {
    urlTemplate: `${parsed.origin}${safePath}`,
    origin: parsed.origin,
    pathname: safePath,
    pathRedacted,
    queryOrHashRedacted
  };
}

export function parseWorkflowRoute(rawUrl) {
  try {
    const sanitized = sanitizeUrlForWorkflow(rawUrl);
    const segments = sanitized.pathname.slice(1).split('/');
    return {
      origin: sanitized.origin,
      segments,
      urlTemplate: sanitized.urlTemplate,
      queryOrHashRedacted: sanitized.queryOrHashRedacted
    };
  } catch {
    return null;
  }
}

export function routeMatchesTemplate(actualUrl, expectedUrlTemplate) {
  const actual = parseWorkflowRoute(actualUrl);
  const expected = parseWorkflowRoute(expectedUrlTemplate);
  if (!actual || !expected) return false;
  if (actual.queryOrHashRedacted) return false;
  if (actual.origin !== expected.origin) return false;
  if (actual.segments.length !== expected.segments.length) return false;
  for (let i = 0; i < expected.segments.length; i++) {
    if (expected.segments[i] === ':token') continue;
    if (actual.segments[i] !== expected.segments[i]) return false;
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
    if (expected.segments[i] === ':token') continue;
    if (actual.segments[i] !== expected.segments[i]) return false;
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
  const combined = [textHint, ariaLabel, name, id, ...allSelectors]
    .filter(Boolean)
    .join(' ');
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

export function classifyWorkflowClickRisk(meta = {}) {
  const specific = detectRiskyStep(meta);
  if (specific.risky) return specific;
  return { risky: true, riskReason: 'interactive_click' };
}

export function normalizeInputKey(rawHint, usedKeys = new Set(), index = 1) {
  const raw = String(rawHint ?? '')
    .normalize('NFKC')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  let base = raw && /^[a-z]/.test(raw) ? raw : raw ? `field_${raw}` : `field_${index}`;
  base = base.slice(0, 32).replace(/_+$/g, '') || `field_${index}`;
  if (!usedKeys.has(base)) {
    usedKeys.add(base);
    return base;
  }
  for (let n = 2; ; n++) {
    const candidate = `${base.slice(0, 32)}_${n}`.slice(0, 40);
    if (!usedKeys.has(candidate)) {
      usedKeys.add(candidate);
      return candidate;
    }
  }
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
    if (step?.type !== 'set_value') continue;
    if (!seen.has(step.inputKey)) {
      seen.set(step.inputKey, {
        key: step.inputKey,
        inputType: step.inputType || 'text',
        sensitive: step.sensitive === true,
        required: step.required !== false
      });
    } else if (step.sensitive) {
      seen.get(step.inputKey).sensitive = true;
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

export function summarizeDraft(draft) {
  return {
    draftId: draft.draftId,
    source: draft.source,
    createdAt: draft.createdAt,
    updatedAt: draft.updatedAt,
    expectedOrigin: draft.expectedOrigin || '',
    stepCount: Array.isArray(draft.steps) ? draft.steps.length : 0,
    parameters: (Array.isArray(draft.parameters) ? draft.parameters : []).map((p) => ({
      key: p.key,
      inputType: p.inputType || 'text',
      sensitive: p.sensitive === true,
      required: p.required !== false
    })),
    hasRiskySteps: draft.hasRiskySteps === true,
    hasManualBarriers: draft.hasManualBarriers === true,
    steps: (draft.steps ?? []).map((step, index) => ({
      step: index + 1,
      type: step.type,
      ...(step.inputKey ? { inputKey: step.inputKey, sensitive: step.sensitive === true } : {}),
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
  if (!parsed || parsed.version !== 2 || parsed.kind !== 'browser_workflow_draft' || parsed.draftId !== draftId || !Array.isArray(parsed.steps)) {
    throw Error('INVALID_TEST_CASE: unsupported workflow draft.');
  }
  return parsed;
}

export async function listDrafts(env = process.env) {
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
        source: draft.source,
        expectedOrigin: draft.expectedOrigin || '',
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

  const DYNAMIC_ID_RE = /^(?:[0-9]+|ember\\d+|react-[a-z0-9_-]+|:r[0-9a-z]+:|mui-[0-9]+|radix-[0-9a-z:-]+|ng-[a-z0-9-]+|__BVID__.*|[a-f0-9]{8,}|[a-f0-9]{8}-[a-f0-9-]{4,})$/i;
  const DYNAMIC_CLASS_RE = /^(?:css-[a-z0-9]+|sc-[a-zA-Z0-9]+|jsx-[0-9]+|_[a-zA-Z0-9]{5,}|[a-z]+_[a-zA-Z0-9]{5,})$/;
  const CAPTCHA_RE = /captcha|recaptcha|hcaptcha|turnstile|arkose|geetest|验证码/i;
  const SENSITIVE_RE = /\\b(?:password|passwd|pwd|otp|one[-_ ]?time|totp|verification[-_ ]?code|pin|cvv|cvc|secret|token|cc-number|cc-csc|cc-exp|cc-name)\\b|密码|验证码|口令|密钥/i;

  function cssEscape(str) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(str);
    return String(str).replace(/([!"#$%&'()*+,./:;<=>?@[\\]^\\\`{|}~\\s])/g, '\\\\$1');
  }

  function attrEscape(str) {
    return String(str).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
  }

  function isUnique(selector) {
    if (!selector || selector.length > 300) return false;
    try { return document.querySelectorAll(selector).length === 1; } catch { return false; }
  }

  function buildRelativePath(el) {
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++, cur = cur.parentElement) {
      const tag = cur.tagName.toLowerCase();
      if (tag === 'html' || tag === 'body') break;
      let seg = tag;
      const classes = Array.from(cur.classList || []).filter((c) => c && !DYNAMIC_CLASS_RE.test(c) && /^[A-Za-z_-][A-Za-z0-9_-]{0,40}$/.test(c)).slice(0, 2);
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
      if (isUnique(cand)) return cand;
    }
    return parts.join(' > ');
  }

  function extractSelectors(el) {
    const candidates = [];
    const add = (sel) => {
      if (typeof sel !== 'string' || !sel || sel.length > 300) return;
      if (!candidates.includes(sel)) candidates.push(sel);
    };
    const tag = el.tagName.toLowerCase();
    for (const attr of ['data-testid', 'data-test', 'data-cy']) {
      const val = el.getAttribute(attr);
      if (val) {
        const sel = '[' + attr + '="' + attrEscape(val) + '"]';
        if (isUnique(sel)) add(sel);
      }
    }
    if (el.id && !DYNAMIC_ID_RE.test(el.id)) {
      const idSel = '#' + cssEscape(el.id);
      if (isUnique(idSel)) add(idSel);
    }
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel) {
      const role = el.getAttribute('role');
      const roleSel = role ? '[role="' + attrEscape(role) + '"][aria-label="' + attrEscape(ariaLabel) + '"]' : tag + '[aria-label="' + attrEscape(ariaLabel) + '"]';
      const bareAria = '[aria-label="' + attrEscape(ariaLabel) + '"]';
      if (isUnique(roleSel)) add(roleSel);
      else if (isUnique(bareAria)) add(bareAria);
    }
    const nameAttr = el.getAttribute('name');
    if (nameAttr && (tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'button')) {
      const nameSel = tag + '[name="' + attrEscape(nameAttr) + '"]';
      if (isUnique(nameSel)) add(nameSel);
    }
    const rel = buildRelativePath(el);
    if (rel && isUnique(rel)) add(rel);
    if (!candidates.length && rel) add(rel);
    return candidates.slice(0, 4);
  }

  function findLabelText(el) {
    if (!el) return '';
    const aria = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '';
    if (aria) return String(aria).slice(0, 80);
    if (el.id) {
      try {
        const lbl = document.querySelector('label[for="' + attrEscape(el.id) + '"]');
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

  const onClick = (e) => {
    if (!e || e.isTrusted !== true) return;
    const raw = e.target;
    if (!raw || raw.nodeType !== 1) return;
    const el = raw.closest('button, a, input, select, textarea, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="checkbox"], [role="radio"]') || raw;
    const selectors = extractSelectors(el);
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
      tag,
      inputType,
      role,
      selector: selectors[0],
      fallbackSelectors: selectors.slice(1),
      ariaLabel: el.getAttribute('aria-label') || undefined,
      name: el.getAttribute('name') || undefined,
      id: el.id && !DYNAMIC_ID_RE.test(el.id) ? el.id : undefined,
      textHint,
      isSubmit: Boolean(el.closest('form') && ((tag === 'button' && (inputType === '' || inputType === 'submit')) || (tag === 'input' && inputType === 'submit')))
    });
  };

  const onInputOrChange = (e) => {
    if (!e || e.isTrusted !== true) return;
    const el = e.target;
    if (!isEditableInput(el)) return;
    const selectors = extractSelectors(el);
    if (!selectors.length) return;
    if (isCaptchaElement(el)) {
      emit({ kind: 'captcha_barrier', selector: selectors[0] });
      return;
    }
    const tag = el.tagName.toLowerCase();
    const inputType = tag === 'input' ? String(el.getAttribute('type') || 'text').toLowerCase() : tag;
    emit({
      kind: 'set_value',
      tag,
      inputType,
      autocomplete: el.getAttribute('autocomplete') || undefined,
      ariaLabel: el.getAttribute('aria-label') || undefined,
      placeholder: el.getAttribute('placeholder') || undefined,
      name: el.getAttribute('name') || undefined,
      id: el.id && !DYNAMIC_ID_RE.test(el.id) ? el.id : undefined,
      labelHint: findLabelText(el) || undefined,
      sensitive: isSensitive(el),
      selector: selectors[0],
      fallbackSelectors: selectors.slice(1)
    });
  };

  const onSubmit = (e) => {
    if (!e || e.isTrusted !== true) return;
    const form = e.target;
    if (!form || form.nodeType !== 1) return;
    const selectors = extractSelectors(form);
    emit({ kind: 'submit', selector: selectors[0] || 'form' });
  };

  const onKeyDown = (e) => {
    if (!e || e.isTrusted !== true) return;
    if (e.key === 'Enter') {
      const el = e.target;
      const inForm = Boolean(el && el.closest && el.closest('form'));
      emit({ kind: 'keypress', key: 'Enter', isSubmit: inForm });
    }
  };

  document.addEventListener('click', onClick, { capture: true, passive: true });
  document.addEventListener('input', onInputOrChange, { capture: true, passive: true });
  document.addEventListener('change', onInputOrChange, { capture: true, passive: true });
  document.addEventListener('submit', onSubmit, { capture: true, passive: true });
  document.addEventListener('keydown', onKeyDown, { capture: true, passive: true });

  globalThis.__wcuRecorderCleanup = () => {
    globalThis.__wcuRecorderActive = false;
    document.removeEventListener('click', onClick, true);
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

export class WorkflowRecorder {
  constructor({ env = process.env } = {}) {
    this.env = env;
    this.active = null;
    this.starting = false;
    this.stopping = null;
    this.pendingExtensionStarts = new Map();
  }

  activeSession() {
    if (!this.active) return null;
    return {
      tabKey: this.active.tab.key,
      title: this.active.title,
      stepCount: this.active.steps.length,
      expectedOrigin: this.active.expectedOrigin
    };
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

    if (payload.kind === 'click') {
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
      const textHint = payload.sensitive ? undefined : cleanTextHint(payload.textHint, 80);
      const risk = classifyWorkflowClickRisk({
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
      });
      session.lastClickAt = Date.now();
      session.steps.push({
        type: 'click',
        selector,
        ...(fallbackSelectors.length ? { fallbackSelectors } : {}),
        ...(textHint ? { textHint } : {}),
        ...(session.lastNavigatedUrl ? { expectedRoute: session.lastNavigatedUrl } : {}),
        ...(session.lastNavigatedQueryOrHashRedacted ? { queryOrHashRedacted: true } : {}),
        ...(risk.risky ? { risky: true, riskReason: risk.riskReason } : {})
      });
      return;
    }

    if (payload.kind === 'set_value') {
      const sensitive = payload.sensitive === true || isSensitiveFieldMeta({
        inputType: payload.inputType,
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
        return;
      }
      let inputKey = session.lastSetValueBySelector.get(selector);
      if (!inputKey) {
        inputKey = nextNeutralInputKey(session.usedKeys);
        session.lastSetValueBySelector.set(selector, inputKey);
      }
      const localLabelHint = sensitive
        ? undefined
        : cleanTextHint(payload.labelHint || payload.ariaLabel || payload.placeholder || payload.name, 80);
      session.steps.push({
        type: 'set_value',
        selector,
        ...(fallbackSelectors.length ? { fallbackSelectors } : {}),
        inputKey,
        ...(localLabelHint ? { labelHint: localLabelHint } : {}),
        ...(session.lastNavigatedUrl ? { expectedRoute: session.lastNavigatedUrl } : {}),
        ...(session.lastNavigatedQueryOrHashRedacted ? { queryOrHashRedacted: true } : {}),
        inputType: cleanTextHint(payload.inputType || 'text', 40) || 'text',
        sensitive,
        required: true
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

    if (payload.kind === 'keypress' && payload.key === 'Enter') {
      session.lastClickAt = Date.now();
      session.steps.push({
        type: 'keypress',
        key: 'Enter',
        ...(selector ? { selector } : {}),
        ...(fallbackSelectors.length ? { fallbackSelectors } : {}),
        ...(session.lastNavigatedUrl ? { expectedRoute: session.lastNavigatedUrl } : {}),
        ...(session.lastNavigatedQueryOrHashRedacted ? { queryOrHashRedacted: true } : {}),
        risky: true,
        riskReason: payload.isSubmit ? 'form_submit' : 'enter_keypress_submit'
      });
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
      const draft = createDraftObject({
        source: 'recorded',
        title: session.title,
        description: session.description,
        expectedOrigin: session.expectedOrigin,
        expectedRoute: session.initialRoute || '',
        expectedRouteQueryOrHashRedacted: session.initialQueryOrHashRedacted === true,
        expectedTitleHint: session.expectedTitleHint,
        steps: session.steps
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
    const draft = createDraftObject({
      source: 'recorded',
      title: session.title,
      description: session.description,
      expectedOrigin: session.expectedOrigin,
      expectedRoute: session.initialRoute || '',
      expectedRouteQueryOrHashRedacted: session.initialQueryOrHashRedacted === true,
      expectedTitleHint: session.expectedTitleHint,
      steps: session.steps
    });
    await writeDraft(draft, this.env).catch(() => {});
    return draft;
  }
}
