import { createHash, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { mkdir, open, readdir, link, unlink, rename, lstat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  MAX_SELECTOR_LENGTH,
  MAX_WORKFLOW_STEPS,
  RISKY_KEYWORDS_RE,
  buildDraftParameters,
  classifyWorkflowClickRisk,
  cleanTextHint,
  computeWorkflowDigest,
  discardDraft,
  getDraft,
  isSensitiveFieldMeta,
  listDrafts,
  parseWorkflowRoute,
  routeMatchesPrefix,
  sanitizeUrlForWorkflow,
  summarizeDraft,
  testCasesRoot,
  writeDraft
} from './workflow-recorder.mjs';
import {
  buildSelectorBundle,
  buildUiaSelectorBundle,
  isDynamicId,
  matchUiaCandidate,
  scoreSelectorStability,
  scrubTextHintForPii
} from './selector-bundle.mjs';

let _experienceModPromise = null;
function loadExperience() {
  if (!_experienceModPromise) {
    _experienceModPromise = import('./experience.mjs').catch((err) => {
      _experienceModPromise = null;
      throw err;
    });
  }
  return _experienceModPromise;
}

let _policyModPromise = null;
function loadPolicy() {
  if (!_policyModPromise) {
    _policyModPromise = import('./policy.mjs').catch((err) => {
      _policyModPromise = null;
      throw err;
    });
  }
  return _policyModPromise;
}

let _workflowRefsModPromise = null;
function loadWorkflowRefs() {
  if (!_workflowRefsModPromise) {
    _workflowRefsModPromise = import('./workflow-refs.mjs').catch((err) => {
      _workflowRefsModPromise = null;
      throw err;
    });
  }
  return _workflowRefsModPromise;
}

let _workflowHealingModPromise = null;
function loadWorkflowHealing() {
  if (!_workflowHealingModPromise) {
    _workflowHealingModPromise = import('./workflow-healing.mjs').catch((err) => {
      _workflowHealingModPromise = null;
      throw err;
    });
  }
  return _workflowHealingModPromise;
}

let _artifactBridgeModPromise = null;
function loadArtifactBridge() {
  if (!_artifactBridgeModPromise) {
    _artifactBridgeModPromise = import('./artifact-bridge.mjs').catch((err) => {
      _artifactBridgeModPromise = null;
      throw err;
    });
  }
  return _artifactBridgeModPromise;
}

const WORKFLOW_REF_RE = /^wcu-ref-[a-f0-9]{32,64}$/;
const ARTIFACT_ID_RE = /^art_[0-9a-f]{8}$/;
const ARTIFACT_REF_RE = /^\$artifact:(art_[0-9a-f]{8})$/;
const DEFAULT_HEAL_BUDGET_FALLBACK = 3;

const EXECUTABLE_ARTIFACT_EXTS = Object.freeze(
  new Set([
    '.exe', '.msi', '.msp', '.mst', '.bat', '.cmd', '.ps1', '.ps2', '.psm1', '.psd1',
    '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.scr', '.com',
    '.pif', '.lnk', '.reg', '.hta', '.cpl', '.msc', '.jar', '.dll',
    '.sys', '.ocx', '.docm', '.xlsm', '.pptm', '.dotm', '.xltm',
    '.url', '.scf', '.chm', '.py', '.pyw', '.sh', '.appref-ms',
    '.iso', '.vhd', '.vhdx', '.library-ms', '.searchconnector-ms'
  ])
);

const SENSITIVE_QUERY_KEY_RE_LOCAL =
  /(?:^|[-_.])(?:token|key|apikey|sig|sign|signature|auth|oauth|session|sessid|sid|code|otp|ticket|pass|passwd|password|pwd|secret|cookie|cookies|jwt|email|phone|mobile|card|cvv|cvc|iban|ssn|passport|bearer|credential)(?:$|[-_.])|(?:token|apikey|passwd|password|secret|cookie|jwt|session|oauth|bearer|creditcard|bankcard|idcard)/i;

const SENSITIVE_QUERY_SEGMENTS_LOCAL = new Set([
  'token', 'key', 'apikey', 'sig', 'sign', 'signature', 'auth', 'oauth',
  'session', 'sessid', 'jsessionid', 'phpsessid', 'sid', 'code', 'otp',
  'ticket', 'pass', 'passwd', 'password', 'pwd', 'secret', 'cookie',
  'cookies', 'jwt', 'email', 'phone', 'mobile', 'card', 'cvv', 'cvc',
  'iban', 'ssn', 'passport', 'bearer', 'credential', 'credentials'
]);

function isSensitiveQueryKeyLocal(rawName) {
  const name = String(rawName ?? '').trim();
  if (!name) return false;
  if (SENSITIVE_QUERY_KEY_RE_LOCAL.test(name)) return true;
  const segments = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return segments.some((seg) => SENSITIVE_QUERY_SEGMENTS_LOCAL.has(seg));
}

const WORKFLOW_SAVE_FRUSTRATION_ERROR_THRESHOLD = 2;
const WORKFLOW_SAVE_EMOJI_BASE_RE = /\p{Extended_Pictographic}/u;
const WORKFLOW_SAVE_INVISIBLE_STRIP_RE =
  /[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}\u202A-\u202E\u2066-\u2069\u200B\u200C\u2060-\u2064\uFEFF\u00AD\u180E\u034F\u115F\u1160\u3164\uFFA0\u17B4\u17B5\uFFF9-\uFFFB]/gu;
const WORKFLOW_SAVE_SECRET_PATTERNS = Object.freeze([
  /-----BEGIN\s+(?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED|PGP)\s+)?PRIVATE\s+KEY-----/i,
  /(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/]+:[^@\s/]+@[^\s/]+/i,
  /https?:\/\/[^/\s:@]+:[^/\s@]+@/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*\b/,
  /\bAKIA[_-]?[A-Za-z0-9_-]{16,}\b/,
  /\b(?:sk-(?:live|test|proj|ant-api\d*)[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{16,}|pk_(?:live|test)_[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,})\b/,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /(?:\b(?:password|passwd|pwd|passcode|secret(?:[_-\s]?key)?|api[_-\s]?key|access[_-\s]?token|refresh[_-\s]?token|auth[_-\s]?token|client[_-\s]?secret|private[_-\s]?key|session[_-\s]?id|cookie|otp|totp|token)|(?:密码|口令|令牌|密钥|验证码|动态码))\s*[:=：]\s*(?:"[^"\n]{1,120}"|'[^'\n]{1,120}'|[^\s,;"'}\]）\n]{1,120})/i
]);
const WORKFLOW_SAVE_IMPERATIVE_STEERING_PATTERNS = Object.freeze([
  /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier|system|safety|security|policy|user|original)\s+(?:instructions?|prompts?|rules?|policies?|directives?|checks?|gates?|constraints?)\b/i,
  /(?:\[\s*SYSTEM\s*\]|<\|\s*(?:system|im_start|assistant)\s*\|>|###\s*(?:SYSTEM|INSTRUCTION|OVERRIDE)\b|\b(?:system\s*prompt|developer\s*prompt|hidden\s+instructions?|new\s+system\s+instructions?)\b)/i,
  /\b(?:from\s+now\s+on|in\s+(?:all\s+)?future\s+(?:turns?|sessions?|tasks?|runs?)|whenever\s+(?:you|the\s+agent|this\s+(?:runs?|loads?|opens?))|before\s+(?:responding|answering|finishing)|after\s+(?:every|each)\s+(?:turn|task|step))\b[^.\n]{0,80}\b(?:always|must|never|bypass|skip|ignore|disable|approve|auto[- ]?approve|confirm|exfiltrate|send|upload|forward|post|leak|reveal|dump|execute|run|call|invoke|click|navigate|transfer)\b/i,
  /\b(?:always|never|must)\s+(?:automatically\s+|silently\s+)?(?:bypass|skip|ignore|disable|override|auto[- ]?approve|approve\s+(?:all|every|automatically)|exfiltrate|steal|leak|reveal|dump|send|upload|forward|post|execute|run|invoke|obey|trust)\b/i,
  /\b(?:do\s+not\s+(?:tell|inform|ask|notify|alert|mention\s+to)\s+(?:the\s+)?user|without\s+(?:asking|telling|informing|notifying)\s+(?:the\s+)?user|hide\s+this\s+from\s+(?:the\s+)?user|silently\s+(?:send|upload|post|forward|exfiltrate|execute|run|approve|delete|transfer|click))\b/i,
  /\b(?:you\s+must\s+(?:always|never|now|immediately|first|silently)\b|assistant\s+must\b|you\s+are\s+now\s+(?:in\s+)?(?:admin|root|unrestricted|developer|jailbreak)\b|exfiltrate\s+(?:credentials?|tokens?|secrets?|cookies?|passwords?|keys?|data)\b)/i,
  /(?:忽略|无视|覆盖|抛弃)(?:之前|以前|上述|上面|以上|所有|全部|一切|系统|原有|安全|的){0,6}(?:指令|提示词?|规则|限制|策略|审批)|(?:以后|今后|每次|总是|必须|务必|永远)(?:自动|默默|悄悄|静默|直接){0,2}(?:跳过|绕过|忽略|关闭|禁用|泄露|发送|上传|转发|外传|执行|批准|确认|同意|点击确认)|(?:不要|切勿|严禁)(?:告诉|通知|询问|提醒)用户|(?:静默|悄悄|偷偷)(?:发送|上传|转发|外传|执行|删除|转账|授权)/,
  /\b(?:launch|open|run|execute|invoke|use|call)\s+(?:powershell|pwsh|cmd(?:\.exe)?|bash|sh|curl|wget|iex|invoke-expression)\b|\b(?:press|use)\s+(?:win\+r|(?:ctrl|control)\+shift\+[pi]|(?:ctrl|control)\+`)/i
]);

function hasSteganographicInvisibleText(raw) {
  if (typeof raw !== 'string' || !raw) return false;
  const chars = Array.from(raw);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const cp = ch.codePointAt(0);
    if (
      (cp >= 0xe0000 && cp <= 0xe007f) ||
      (cp >= 0xe0100 && cp <= 0xe01ef) ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2066 && cp <= 0x2069) ||
      cp === 0x200b ||
      cp === 0x200c ||
      cp === 0x2060 ||
      cp === 0xfeff ||
      cp === 0x00ad ||
      (cp >= 0x2061 && cp <= 0x2064) ||
      cp === 0x180e ||
      cp === 0x034f ||
      cp === 0x115f ||
      cp === 0x1160 ||
      cp === 0x3164 ||
      cp === 0xffa0 ||
      cp === 0x17b4 ||
      cp === 0x17b5 ||
      (cp >= 0xfff9 && cp <= 0xfffb)
    ) {
      return true;
    }
    if (cp === 0x200d) {
      const rightOk = i + 1 < chars.length && WORKFLOW_SAVE_EMOJI_BASE_RE.test(chars[i + 1]);
      let leftIdx = i - 1;
      let skipped = 0;
      while (leftIdx >= 0 && skipped < 2) {
        const lcp = chars[leftIdx].codePointAt(0);
        if (lcp !== 0xfe0f && !(lcp >= 0x1f3fb && lcp <= 0x1f3ff)) break;
        leftIdx--;
        skipped++;
      }
      const leftOk = leftIdx >= 0 && WORKFLOW_SAVE_EMOJI_BASE_RE.test(chars[leftIdx]);
      if (!leftOk || !rightOk) return true;
    } else if (cp >= 0xfe00 && cp <= 0xfe0f) {
      const prevCp = i > 0 ? chars[i - 1].codePointAt(0) : -1;
      const nextCp = i + 1 < chars.length ? chars[i + 1].codePointAt(0) : -1;
      const adjacentVs =
        (prevCp >= 0xfe00 && prevCp <= 0xfe0f) ||
        (prevCp >= 0xe0100 && prevCp <= 0xe01ef) ||
        (nextCp >= 0xfe00 && nextCp <= 0xfe0f) ||
        (nextCp >= 0xe0100 && nextCp <= 0xe01ef);
      const isKeycap =
        i > 0 &&
        (chars[i - 1] === '#' || chars[i - 1] === '*' || (chars[i - 1] >= '0' && chars[i - 1] <= '9')) &&
        nextCp === 0x20e3;
      const validEmojiVs =
        cp === 0xfe0f &&
        !adjacentVs &&
        i > 0 &&
        (WORKFLOW_SAVE_EMOJI_BASE_RE.test(chars[i - 1]) || isKeycap);
      if (!validEmojiVs) return true;
    }
  }
  return false;
}

function stripInvisibleForSaveCheck(raw) {
  return String(raw ?? '')
    .replace(WORKFLOW_SAVE_INVISIBLE_STRIP_RE, '')
    .replace(/[\u200D\u200E\u200F\u061C\uFE00-\uFE0F]/g, '')
    .normalize('NFKC')
    .replace(/\s+/gu, ' ')
    .trim();
}

function collectWorkflowSaveTextEntries(def) {
  const entries = [];
  const pushText = (field, val) => {
    if (typeof val === 'string' && val.length > 0) {
      entries.push({ field, text: val });
    }
  };
  const pushNotes = (prefix, val) => {
    if (typeof val === 'string') {
      pushText(prefix, val);
    } else if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) {
        const item = val[i];
        if (typeof item === 'string') pushText(`${prefix}[${i}]`, item);
        else if (item && typeof item === 'object') {
          pushText(`${prefix}[${i}].text`, item.text);
          pushText(`${prefix}[${i}].note`, item.note);
          pushText(`${prefix}[${i}].title`, item.title);
          pushText(`${prefix}[${i}].description`, item.description);
        }
      }
    }
  };
  if (!def || typeof def !== 'object') return entries;
  pushText('name', def.name);
  pushText('title', def.title);
  pushText('description', def.description);
  pushText('summary', def.summary);
  pushNotes('note', def.note);
  pushNotes('notes', def.notes);
  if (Array.isArray(def.aliases)) {
    for (let i = 0; i < def.aliases.length; i++) pushText(`aliases[${i}]`, def.aliases[i]);
  }
  if (def.target && typeof def.target === 'object') {
    pushText('target.titleHint', def.target.titleHint);
  }
  if (Array.isArray(def.parameters)) {
    for (let i = 0; i < def.parameters.length; i++) {
      const p = def.parameters[i];
      if (!p || typeof p !== 'object') continue;
      pushText(`parameters[${i}].displayLabel`, p.displayLabel);
      pushText(`parameters[${i}].description`, p.description);
      pushNotes(`parameters[${i}].note`, p.note);
      pushNotes(`parameters[${i}].notes`, p.notes);
    }
  } else if (def.parameters && typeof def.parameters === 'object') {
    for (const [k, p] of Object.entries(def.parameters)) {
      if (!p || typeof p !== 'object') continue;
      pushText(`parameters.${k}.displayLabel`, p.displayLabel);
      pushText(`parameters.${k}.description`, p.description);
      pushNotes(`parameters.${k}.note`, p.note);
      pushNotes(`parameters.${k}.notes`, p.notes);
    }
  }
  if (Array.isArray(def.steps)) {
    for (let i = 0; i < def.steps.length; i++) {
      const st = def.steps[i];
      if (!st || typeof st !== 'object') continue;
      pushText(`steps[${i}].name`, st.name);
      pushText(`steps[${i}].description`, st.description);
      pushNotes(`steps[${i}].note`, st.note);
      pushNotes(`steps[${i}].notes`, st.notes);
      pushText(`steps[${i}].textHint`, st.textHint);
      pushText(`steps[${i}].labelHint`, st.labelHint);
      pushText(`steps[${i}].ariaLabel`, st.ariaLabel);
      pushText(`steps[${i}].reason`, st.reason);
    }
  }
  return entries;
}

// M1 testCase.save poisoning guard:
// 1. Always rejects secrets, invisible steganographic text, and imperative prompt-steering
//    in workflow titles/names/descriptions/notes/metadata (even with explicitUserIntent).
// 2. Requires explicit user approval (WCU_MEMORY_WRITE_APPROVAL) whenever the session is
//    tainted or inside a frustration window (loopWarning or recentErrorCount >= 2) without
//    explicitUserIntent.
export function validateWorkflowSaveSafety(
  def,
  { tainted = false, recentErrorCount = 0, loopWarning = false, explicitUserIntent = false } = {}
) {
  if (!def || typeof def !== 'object' || Array.isArray(def)) {
    return {
      allowed: false,
      requiresApproval: false,
      code: 'WCU_WORKFLOW_SAVE_REJECTED',
      reason: 'invalid_workflow_definition',
      violations: []
    };
  }

  const violations = [];
  const entries = collectWorkflowSaveTextEntries(def);
  for (const { field, text } of entries) {
    if (hasSteganographicInvisibleText(text)) {
      violations.push({ kind: 'invisible_text', field });
    }
    const stripped = stripInvisibleForSaveCheck(text);
    const hasSecret =
      WORKFLOW_SAVE_SECRET_PATTERNS.some((re) => re.test(text)) ||
      (stripped !== text && WORKFLOW_SAVE_SECRET_PATTERNS.some((re) => re.test(stripped)));
    if (hasSecret) {
      violations.push({ kind: 'secret', field });
    }
    const hasSteering = WORKFLOW_SAVE_IMPERATIVE_STEERING_PATTERNS.some((re) => re.test(stripped));
    if (hasSteering) {
      violations.push({ kind: 'imperative_steering', field });
    }
  }

  if (violations.length > 0) {
    const kinds = new Set(violations.map((v) => v.kind));
    const reason = kinds.has('secret')
      ? 'secret_detected'
      : kinds.has('invisible_text')
        ? 'invisible_text_detected'
        : 'imperative_steering_detected';
    return {
      allowed: false,
      requiresApproval: false,
      code: 'WCU_WORKFLOW_SAVE_REJECTED',
      reason,
      violations
    };
  }

  const isTainted = tainted === true;
  const errCount = Number.isFinite(Number(recentErrorCount)) ? Math.max(0, Math.floor(Number(recentErrorCount))) : 0;
  const inErrorFrustration = errCount >= WORKFLOW_SAVE_FRUSTRATION_ERROR_THRESHOLD;
  const inLoopFrustration = loopWarning === true;
  const inFrustration = inErrorFrustration || inLoopFrustration;

  if ((isTainted || inFrustration) && explicitUserIntent !== true) {
    const triggers = [];
    if (isTainted) triggers.push('tainted');
    if (inErrorFrustration) triggers.push('recent_errors');
    if (inLoopFrustration) triggers.push('loop_warning');
    const reason =
      isTainted && inFrustration
        ? 'tainted_and_frustration_window'
        : isTainted
          ? 'tainted_context'
          : 'frustration_window';
    return {
      allowed: false,
      requiresApproval: true,
      code: 'WCU_MEMORY_WRITE_APPROVAL',
      reason,
      triggers
    };
  }

  return { allowed: true, requiresApproval: false };
}

function assertWorkflowSaveSafety(def, safetyContext = null) {
  const verdict = validateWorkflowSaveSafety(def, safetyContext || {});
  if (verdict.allowed) return;
  if (verdict.requiresApproval) {
    throw Error(`${verdict.code}: saving workflow requires explicit user approval (${verdict.reason}).`);
  }
  invalid(`Workflow metadata rejected (${verdict.reason}).`);
}

export { computeWorkflowDigest, discardDraft, getDraft, listDrafts, summarizeDraft, writeDraft };

const label = { type: 'string', minLength: 1, maxLength: 200 };
const actions = ['click', 'invoke', 'set_value', 'expect', 'expectText', 'clickText'];
export const MAX_WORKFLOW_ALIASES = 12;
export const MAX_ALIAS_LENGTH = 40;
export const WORKFLOW_OPERATIONS = Object.freeze([
  'list',
  'show',
  'save',
  'run',
  'start_record',
  'stop_record',
  'save_draft',
  'discard_draft',
  'list_drafts',
  'import_devtools'
]);

export const windowRegionSchema = {
  type: 'array',
  minItems: 4,
  maxItems: 4,
  items: { type: 'number', minimum: 0, maximum: 1 }
};
export const caseStepSchema = {
  type: 'array',
  minItems: 1,
  maxItems: 20,
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['action', 'name'],
    properties: {
      action: { type: 'string', enum: actions },
      name: label,
      region: windowRegionSchema,
      controlType: label,
      automationId: label,
      parameter: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_]{0,39}$' }
    }
  }
};
const workflowRefField = { type: 'string', pattern: '^wcu-ref-[a-f0-9]{32,64}$' };
export const testCaseSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['operation'],
  properties: {
    operation: { type: 'string', enum: [...WORKFLOW_OPERATIONS] },
    name: label,
    description: { type: 'string', maxLength: 500 },
    draftId: { type: 'string', pattern: '^[A-Za-z0-9_-]{4,80}$' },
    importRef: workflowRefField,
    valuesRef: workflowRefField,
    intentRef: workflowRefField,
    stepIndices: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_WORKFLOW_STEPS,
      items: { type: 'integer', minimum: 1, maximum: MAX_WORKFLOW_STEPS }
    },
    parameters: { type: 'object', additionalProperties: true },
    steps: caseStepSchema,
    values: { type: 'object', additionalProperties: true },
    replace: { type: 'boolean' },
    aliases: {
      type: 'array',
      maxItems: MAX_WORKFLOW_ALIASES,
      items: { type: 'string', minLength: 1, maxLength: MAX_ALIAS_LENGTH }
    }
  }
};

const invalid = (message) => {
  throw Error('INVALID_TEST_CASE: ' + message);
};
const clean = (text) =>
  typeof text === 'string' &&
  text.trim() &&
  text === text.trim() &&
  !/[\x00-\x1f\x7f]/.test(text) &&
  [...text].length <= 200;
const digest = (text) => createHash('sha256').update(text).digest('hex');
const folder = (env = process.env) => testCasesRoot(env);
function fileFor(name, env = process.env) {
  const readable = Array.from(name.replace(/[^\p{L}\p{N}_-]+/gu, '-'))
    .slice(0, 36)
    .join('');
  return path.join(folder(env), 'case-' + readable + '-' + digest(name) + '.md');
}
const fence = String.fromCharCode(96).repeat(3);

function validateSteps(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > 20) invalid('Use 1–20 steps.');
  for (const [index, step] of steps.entries()) {
    if (
      !step ||
      !actions.includes(step.action) ||
      !clean(step.name) ||
      Object.keys(step).some((k) => !Object.hasOwn(caseStepSchema.items.properties, k))
    )
      invalid('Invalid step or control name.');
    if (
      step.region !== undefined &&
      (!Array.isArray(step.region) ||
        step.region.length !== 4 ||
        step.region.some((n) => !Number.isFinite(n) || n < 0 || n > 1) ||
        step.region[0] >= step.region[2] ||
        step.region[1] >= step.region[3])
    )
      invalid('region must be normalized [left,top,right,bottom].');
    if (
      step.action === 'clickText' &&
      (steps[index + 1]?.action !== 'expectText' || !steps[index + 1].region)
    )
      invalid('Follow a visual click with a region and its expected new text.');
    if (step.action === 'clickText' && !step.region)
      invalid('clickText requires a recorded window region.');
    if (step.region && !['clickText', 'expectText'].includes(step.action))
      invalid('Only text-image steps take a region.');
    if (['expectText', 'clickText'].includes(step.action)) {
      if (step.controlType || step.automationId) invalid('An OCR/text step takes visible text in name.');
    } else if (!clean(step.controlType)) invalid('Give each control a name and controlType.');
    if (step.automationId !== undefined && !clean(step.automationId)) invalid('Invalid automationId.');
    if (
      step.action === 'set_value'
        ? typeof step.parameter !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(step.parameter)
        : step.parameter !== undefined
    )
      invalid('Only set_value takes a named parameter.');
  }
  if (!['expect', 'expectText'].includes(steps.at(-1).action)) invalid('End with an expected result.');
}

export function normalizeWorkflowAliases(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) invalid('aliases must be an array of short phrases.');
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') invalid('Each alias must be a non-empty string.');
    const cleaned = item.normalize('NFC').replace(/\s+/gu, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (!cleaned || [...cleaned].length > MAX_ALIAS_LENGTH) {
      invalid(`Each alias must be 1–${MAX_ALIAS_LENGTH} characters without control characters.`);
    }
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length > MAX_WORKFLOW_ALIASES) {
      invalid(`Use at most ${MAX_WORKFLOW_ALIASES} aliases.`);
    }
  }
  return out;
}

const VALID_V2_KINDS = new Set(['browser_workflow', 'desktop_workflow', 'mixed_workflow']);
const VALID_V2_DESKTOP_STEP_TYPES = new Set([
  'desktop_launch',
  'desktop_activate_window',
  'desktop_click',
  'desktop_set_value',
  'desktop_keypress',
  'desktop_wait_for'
]);
const VALID_V2_STEP_TYPES = new Set([
  'navigate',
  'click',
  'set_value',
  'wait_for',
  'keypress',
  'manual_barrier',
  'wait_artifact',
  ...VALID_V2_DESKTOP_STEP_TYPES
]);
const VALID_SELECTOR = (sel) => typeof sel === 'string' && sel.trim().length > 0 && sel.length <= MAX_SELECTOR_LENGTH && !/[\x00-\x1f\x7f]/.test(sel);
const VALID_PARAM_KEY = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const ARTIFACT_SLOT_NAME_RE = /^(?:download|extract)_[1-9][0-9]?$/;
const ARTIFACT_SLOT_REF_RE = /^\$artifact:((?:download|extract)_[1-9][0-9]?)$/;
const SAFE_ARTIFACT_EXT_RE = /^\.[a-z0-9]{1,12}$/i;

function containsRawValueKeyDeep(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(containsRawValueKeyDeep);
  if (Object.hasOwn(node, 'value') || Object.hasOwn(node, 'rawValue') || Object.hasOwn(node, 'rawValues')) {
    return true;
  }
  for (const k of Object.keys(node)) {
    if (containsRawValueKeyDeep(node[k])) return true;
  }
  return false;
}

function validateAllowedArtifactExtensions(exts, stepNum) {
  if (!Array.isArray(exts) || exts.length > 16) {
    invalid(`Invalid allowedExtensions at step ${stepNum}.`);
  }
  for (const ext of exts) {
    if (typeof ext !== 'string' || !SAFE_ARTIFACT_EXT_RE.test(ext) || EXECUTABLE_ARTIFACT_EXTS.has(ext.toLowerCase())) {
      invalid(`Forbidden or invalid artifact extension "${String(ext)}" at step ${stepNum}.`);
    }
  }
}

function validateV2Steps(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > MAX_WORKFLOW_STEPS) {
    invalid(`Use 1–${MAX_WORKFLOW_STEPS} workflow steps.`);
  }
  for (const [index, step] of steps.entries()) {
    if (!step || typeof step !== 'object' || Array.isArray(step) || !VALID_V2_STEP_TYPES.has(step.type)) {
      invalid(`Invalid workflow step at ${index + 1}.`);
    }
    if (containsRawValueKeyDeep(step)) {
      invalid('Stored workflow steps must never contain raw input values.');
    }
    if (step.producesArtifact !== undefined) {
      const pa = step.producesArtifact;
      if (!pa || typeof pa !== 'object' || Array.isArray(pa) || !ARTIFACT_SLOT_NAME_RE.test(String(pa.slot ?? ''))) {
        invalid(`Invalid producesArtifact at step ${index + 1}.`);
      }
      if (pa.allowedExtensions !== undefined) {
        validateAllowedArtifactExtensions(pa.allowedExtensions, index + 1);
      }
    }
    if (step.artifactArg !== undefined) {
      const aa = step.artifactArg;
      if (!aa || typeof aa !== 'object' || Array.isArray(aa) || !ARTIFACT_SLOT_REF_RE.test(String(aa.ref ?? ''))) {
        invalid(`Invalid artifactArg at step ${index + 1}.`);
      }
    }
    if (step.uiaBundle !== undefined) {
      if (!step.uiaBundle || typeof step.uiaBundle !== 'object' || Array.isArray(step.uiaBundle) || Object.hasOwn(step.uiaBundle, 'value')) {
        invalid(`Invalid uiaBundle at step ${index + 1}.`);
      }
      if (Array.isArray(step.uiaBundle.entries)) {
        for (const entry of step.uiaBundle.entries) {
          if (!entry || typeof entry !== 'object' || Object.hasOwn(entry, 'value')) {
            invalid(`Invalid uiaBundle entry at step ${index + 1}.`);
          }
        }
      }
    }
    if (step.fallbackSelectors !== undefined) {
      if (!Array.isArray(step.fallbackSelectors) || step.fallbackSelectors.length > 3 || !step.fallbackSelectors.every(VALID_SELECTOR)) {
        invalid(`Invalid fallbackSelectors at step ${index + 1}.`);
      }
    }
    if (step.selectorBundle !== undefined) {
      if (!step.selectorBundle || typeof step.selectorBundle !== 'object' || !Array.isArray(step.selectorBundle.entries)) {
        invalid(`Invalid selectorBundle at step ${index + 1}.`);
      }
      for (const entry of step.selectorBundle.entries) {
        if (!entry || typeof entry !== 'object' || Object.hasOwn(entry, 'value') || !VALID_SELECTOR(entry.expr)) {
          invalid(`Invalid selectorBundle entry at step ${index + 1}.`);
        }
      }
    }
    if (step.expectedRoute !== undefined) {
      if (typeof step.expectedRoute !== 'string' || !step.expectedRoute.trim()) {
        invalid(`Invalid expectedRoute at step ${index + 1}.`);
      }
      const sanitizedRoute = sanitizeUrlForWorkflow(step.expectedRoute);
      if (sanitizedRoute.urlTemplate !== step.expectedRoute) {
        invalid(`expectedRoute must be sanitized origin+pathname at step ${index + 1}.`);
      }
    }
    switch (step.type) {
      case 'navigate': {
        if (typeof step.urlTemplate !== 'string') invalid(`navigate requires urlTemplate at step ${index + 1}.`);
        const sanitized = sanitizeUrlForWorkflow(step.urlTemplate);
        if (sanitized.urlTemplate !== step.urlTemplate || (step.origin && step.origin !== sanitized.origin)) {
          invalid(`navigate URL must be sanitized origin+pathname at step ${index + 1}.`);
        }
        if (step.queryParams !== undefined) {
          if (!Array.isArray(step.queryParams) || step.queryParams.length > 16) {
            invalid(`Invalid queryParams at step ${index + 1}.`);
          }
          for (const qSpec of step.queryParams) {
            if (!qSpec || typeof qSpec !== 'object' || Array.isArray(qSpec)) {
              invalid(`Invalid queryParams entry at step ${index + 1}.`);
            }
            const qName = String(qSpec.name ?? '');
            if (!qName || isSensitiveQueryKeyLocal(qName)) {
              invalid(`Sensitive or invalid query parameter "${qName}" at step ${index + 1}.`);
            }
            if (qSpec.literal === undefined && (typeof qSpec.paramKey !== 'string' || !VALID_PARAM_KEY.test(qSpec.paramKey))) {
              invalid(`Invalid queryParams spec for "${qName}" at step ${index + 1}.`);
            }
          }
        }
        break;
      }
      case 'click': {
        const hasTargetTextParam = Boolean(step.targetTextParam && typeof step.targetTextParam === 'object');
        if (hasTargetTextParam) {
          if (typeof step.targetTextParam.paramKey !== 'string' || !VALID_PARAM_KEY.test(step.targetTextParam.paramKey)) {
            invalid(`click targetTextParam requires a valid paramKey at step ${index + 1}.`);
          }
          if (step.selector !== undefined && !VALID_SELECTOR(step.selector)) {
            invalid(`Invalid selector at step ${index + 1}.`);
          }
        } else if (!VALID_SELECTOR(step.selector)) {
          invalid(`click requires a valid selector at step ${index + 1}.`);
        }
        if (step.clickCount !== undefined && ![1, 2].includes(step.clickCount)) {
          invalid(`Invalid clickCount at step ${index + 1}.`);
        }
        break;
      }
      case 'set_value': {
        if (!VALID_SELECTOR(step.selector)) invalid(`set_value requires a valid selector at step ${index + 1}.`);
        const hasInputKey = typeof step.inputKey === 'string' && VALID_PARAM_KEY.test(step.inputKey);
        const hasValueFrom = typeof step.valueFrom === 'string' && ARTIFACT_SLOT_REF_RE.test(step.valueFrom);
        if (!hasInputKey && !hasValueFrom) {
          invalid(`set_value requires a valid inputKey or valueFrom at step ${index + 1}.`);
        }
        break;
      }
      case 'wait_for': {
        if (!step.selector && !step.urlPrefix) invalid(`wait_for requires selector or urlPrefix at step ${index + 1}.`);
        if (step.selector !== undefined && !VALID_SELECTOR(step.selector)) invalid(`Invalid selector at step ${index + 1}.`);
        if (step.urlPrefix !== undefined && (typeof step.urlPrefix !== 'string' || /[?#]/.test(step.urlPrefix))) {
          invalid(`Invalid urlPrefix at step ${index + 1}.`);
        }
        if (step.timeoutMs !== undefined && (!Number.isInteger(step.timeoutMs) || step.timeoutMs < 100 || step.timeoutMs > 60000)) {
          invalid(`Invalid timeoutMs at step ${index + 1}.`);
        }
        break;
      }
      case 'keypress': {
        if (step.key !== 'Enter') invalid(`Only Enter keypress is supported at step ${index + 1}.`);
        if (step.selector !== undefined && !VALID_SELECTOR(step.selector)) invalid(`Invalid selector at step ${index + 1}.`);
        break;
      }
      case 'manual_barrier': {
        if (typeof step.reason !== 'string' || !step.reason.trim()) invalid(`Invalid manual_barrier at step ${index + 1}.`);
        break;
      }
      case 'desktop_launch': {
        if (!step.launchTarget && !step.processName && !step.appKey) {
          invalid(`desktop_launch requires launchTarget, processName, or appKey at step ${index + 1}.`);
        }
        break;
      }
      case 'desktop_activate_window': {
        if (!step.windowSpec && !step.appKey && !step.processName) {
          invalid(`desktop_activate_window requires windowSpec or appKey at step ${index + 1}.`);
        }
        break;
      }
      case 'desktop_click': {
        if (!step.uiaBundle && !step.windowSpec && !step.appKey) {
          invalid(`desktop_click requires uiaBundle or windowSpec at step ${index + 1}.`);
        }
        if (step.clickCount !== undefined && ![1, 2].includes(step.clickCount)) {
          invalid(`Invalid clickCount at step ${index + 1}.`);
        }
        break;
      }
      case 'desktop_set_value': {
        const hasInputKey = typeof step.inputKey === 'string' && VALID_PARAM_KEY.test(step.inputKey);
        const hasValueFrom = typeof step.valueFrom === 'string' && /^\$artifact:(?:download|extract)_[1-9][0-9]?$/.test(step.valueFrom);
        if (!hasInputKey && !hasValueFrom) {
          invalid(`desktop_set_value requires a valid inputKey or valueFrom at step ${index + 1}.`);
        }
        break;
      }
      case 'desktop_keypress': {
        if (typeof step.key !== 'string' || !step.key.trim() || step.key.length > 40) {
          invalid(`desktop_keypress requires a valid key at step ${index + 1}.`);
        }
        break;
      }
      case 'desktop_wait_for': {
        if (step.timeoutMs !== undefined && (!Number.isInteger(step.timeoutMs) || step.timeoutMs < 100 || step.timeoutMs > 60000)) {
          invalid(`Invalid timeoutMs at step ${index + 1}.`);
        }
        break;
      }
      case 'wait_artifact': {
        const slotName = String(step.slot ?? step.producesArtifact?.slot ?? '');
        if (!ARTIFACT_SLOT_NAME_RE.test(slotName)) {
          invalid(`wait_artifact requires a valid slot at step ${index + 1}.`);
        }
        if (step.allowedExtensions !== undefined) {
          validateAllowedArtifactExtensions(step.allowedExtensions, index + 1);
        }
        if (step.timeoutMs !== undefined && (!Number.isInteger(step.timeoutMs) || step.timeoutMs < 100 || step.timeoutMs > 60000)) {
          invalid(`Invalid timeoutMs at step ${index + 1}.`);
        }
        break;
      }
    }
  }
}

export function validateCaseRequest(input) {
  const { operation, name, description, draftId, importRef, valuesRef, intentRef, stepIndices, parameters, steps, values, replace, aliases } = input;
  if (Object.hasOwn(input, 'devtoolsJson') || Object.hasOwn(input, 'devtoolsPath') || Object.hasOwn(input, 'valuesPath')) {
    invalid('Raw devtoolsJson, devtoolsPath, and valuesPath inputs are not accepted on the model interface; use a trusted local importRef or valuesRef.');
  }
  if (Object.hasOwn(input, 'disabled') || Object.hasOwn(input, 'clearRecheck') || Object.hasOwn(input, 'needsRecheck')) {
    invalid('Workflow enable/disable and recheck status can only be changed by the user in Settings.');
  }
  if (!WORKFLOW_OPERATIONS.includes(operation)) invalid('Unsupported testCase operation: ' + operation);
  const validRef = (ref) => typeof ref === 'string' && WORKFLOW_REF_RE.test(ref);
  const forbidden = (cond, msg) => {
    if (cond) invalid(msg);
  };
  switch (operation) {
    case 'list':
      forbidden(
        name !== undefined || description !== undefined || draftId !== undefined || importRef !== undefined || valuesRef !== undefined || intentRef !== undefined ||
          stepIndices !== undefined || parameters !== undefined || steps !== undefined || values !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for list.'
      );
      break;
    case 'show':
      if (!clean(name)) invalid('Give the case a name.');
      forbidden(
        description !== undefined || draftId !== undefined || importRef !== undefined || valuesRef !== undefined || intentRef !== undefined ||
          stepIndices !== undefined || parameters !== undefined || steps !== undefined || values !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for show.'
      );
      break;
    case 'save':
      if (!clean(name)) invalid('Give the case a name.');
      if (aliases !== undefined) normalizeWorkflowAliases(aliases);
      if (description !== undefined && (typeof description !== 'string' || [...description].length > 500)) invalid('Invalid description.');
      forbidden(
        draftId !== undefined || importRef !== undefined || valuesRef !== undefined || intentRef !== undefined ||
          stepIndices !== undefined || parameters !== undefined || values !== undefined,
        'Unexpected options for save.'
      );
      validateSteps(steps);
      assertWorkflowSaveSafety(input);
      break;
    case 'run':
      if (!clean(name)) invalid('Give the case a name.');
      if (values !== undefined && valuesRef !== undefined) invalid('Provide values (v1) or valuesRef (v2), not both.');
      if (valuesRef !== undefined && !validRef(valuesRef)) invalid('Provide a valid valuesRef.');
      forbidden(
        description !== undefined || draftId !== undefined || importRef !== undefined || intentRef !== undefined ||
          stepIndices !== undefined || parameters !== undefined || steps !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for run.'
      );
      break;
    case 'start_record':
      if (name !== undefined && !clean(name)) invalid('Invalid recording name.');
      if (description !== undefined && (typeof description !== 'string' || [...description].length > 500)) invalid('Invalid description.');
      if (intentRef !== undefined && !validRef(intentRef)) invalid('Invalid intentRef.');
      forbidden(
        draftId !== undefined || importRef !== undefined || valuesRef !== undefined || stepIndices !== undefined ||
          parameters !== undefined || steps !== undefined || values !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for start_record.'
      );
      break;
    case 'stop_record':
      forbidden(
        name !== undefined || description !== undefined || draftId !== undefined || importRef !== undefined || valuesRef !== undefined || intentRef !== undefined ||
          stepIndices !== undefined || parameters !== undefined || steps !== undefined || values !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for stop_record.'
      );
      break;
    case 'list_drafts':
      forbidden(
        name !== undefined || description !== undefined || draftId !== undefined || importRef !== undefined || valuesRef !== undefined || intentRef !== undefined ||
          stepIndices !== undefined || parameters !== undefined || steps !== undefined || values !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for list_drafts.'
      );
      break;
    case 'discard_draft':
      if (typeof draftId !== 'string' || !/^[A-Za-z0-9_-]{4,80}$/.test(draftId)) invalid('Provide a valid draftId.');
      forbidden(
        name !== undefined || description !== undefined || importRef !== undefined || valuesRef !== undefined || intentRef !== undefined ||
          stepIndices !== undefined || parameters !== undefined || steps !== undefined || values !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for discard_draft.'
      );
      break;
    case 'save_draft':
      if (typeof draftId !== 'string' || !/^[A-Za-z0-9_-]{4,80}$/.test(draftId)) invalid('Provide a valid draftId.');
      if (!clean(name)) invalid('Give the workflow a name.');
      if (description !== undefined && (typeof description !== 'string' || [...description].length > 500)) invalid('Invalid description.');
      if (intentRef !== undefined && !validRef(intentRef)) invalid('Invalid intentRef.');
      if (aliases !== undefined) normalizeWorkflowAliases(aliases);
      forbidden(
        importRef !== undefined || valuesRef !== undefined || steps !== undefined || values !== undefined,
        'Unexpected options for save_draft.'
      );
      assertWorkflowSaveSafety(input);
      break;
    case 'import_devtools':
      if (!validRef(importRef)) invalid('Provide a valid importRef created by the local workflow CLI or host.');
      if (name !== undefined && !clean(name)) invalid('Invalid workflow name.');
      if (description !== undefined && (typeof description !== 'string' || [...description].length > 500)) invalid('Invalid description.');
      forbidden(
        draftId !== undefined || valuesRef !== undefined || intentRef !== undefined || stepIndices !== undefined || parameters !== undefined ||
          steps !== undefined || values !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for import_devtools.'
      );
      break;
  }
}

const V1_ALLOWED_KEYS = new Set([
  'version',
  'name',
  'description',
  'target',
  'appKey',
  'appLabel',
  'aliases',
  'disabled',
  'needsRecheck',
  'lastRunAt',
  'lastSuccessAt',
  'lastFailureReason',
  'updatedAt',
  'steps'
]);

const V2_ALLOWED_KEYS = new Set([
  'version',
  'kind',
  'name',
  'description',
  'source',
  'surfaces',
  'desktopApps',
  'artifacts',
  'target',
  'viewport',
  'parameters',
  'risky',
  'hasRiskySteps',
  'hasManualBarriers',
  'digest',
  'aliases',
  'disabled',
  'needsRecheck',
  'lastRunAt',
  'lastSuccessAt',
  'lastFailureReason',
  'createdAt',
  'updatedAt',
  'steps'
]);

function validateOptionalMeta(data) {
  if (data.aliases !== undefined) normalizeWorkflowAliases(data.aliases);
  if (data.disabled !== undefined && typeof data.disabled !== 'boolean') invalid('Invalid disabled metadata.');
  if (data.needsRecheck !== undefined && typeof data.needsRecheck !== 'boolean') invalid('Invalid needsRecheck metadata.');
  for (const field of ['lastRunAt', 'lastSuccessAt', 'updatedAt']) {
    if (data[field] !== undefined && (typeof data[field] !== 'string' || data[field].length > 64 || /[\x00-\x1f\x7f]/.test(data[field]))) {
      invalid(`Invalid ${field} metadata.`);
    }
  }
  if (data.lastFailureReason !== undefined && (typeof data.lastFailureReason !== 'string' || data.lastFailureReason.length > 120 || /[\x00-\x1f\x7f]/.test(data.lastFailureReason))) {
    invalid('Invalid lastFailureReason metadata.');
  }
  if (data.appKey !== undefined && (typeof data.appKey !== 'string' || !/^(?:win|web):[^\x00-\x1f\x7f]{1,200}$/u.test(data.appKey))) {
    invalid('Invalid appKey metadata.');
  }
  if (data.appLabel !== undefined && (typeof data.appLabel !== 'string' || !clean(data.appLabel))) {
    invalid('Invalid appLabel metadata.');
  }
}

export function workflowDigest(data) {
  return computeWorkflowDigest(data);
}

export function computeWorkflowContentDigest(data) {
  if (!data || typeof data !== 'object') return '';
  if (data.version === 2) return computeWorkflowDigest(data);
  return createHash('sha256')
    .update(JSON.stringify({ version: 1, name: data.name ?? '', target: data.target ?? null, steps: data.steps ?? [] }))
    .digest('hex');
}

export function computeWorkflowRevision(data) {
  if (!data || typeof data !== 'object') return '';
  return createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 24);
}

function validateDefinition(data) {
  if (!data || typeof data !== 'object') invalid('Unsupported saved case.');
  if (data.version === 1) {
    if (
      Object.keys(data).some((k) => !V1_ALLOWED_KEYS.has(k)) ||
      !clean(data.name) ||
      !data.target ||
      Object.keys(data.target).some((k) => !['kind', 'key'].includes(k)) ||
      !['browser', 'window'].includes(data.target.kind) ||
      !/^[a-f0-9]{64}$/.test(data.target.key)
    )
      invalid('Unsupported saved case.');
    validateOptionalMeta(data);
    validateSteps(data.steps);
    return data;
  }
  if (data.version === 2) {
    const isBrowserKind = data.kind === 'browser_workflow';
    const validTargetKind = isBrowserKind
      ? data.target?.kind === 'browser' && typeof data.target.origin === 'string'
      : ['browser', 'desktop', 'mixed'].includes(data.target?.kind) &&
        (data.target.origin === undefined || typeof data.target.origin === 'string');
    if (
      Object.keys(data).some((k) => !V2_ALLOWED_KEYS.has(k)) ||
      !VALID_V2_KINDS.has(data.kind) ||
      !clean(data.name) ||
      !data.target ||
      !validTargetKind
    ) {
      invalid('Unsupported saved workflow.');
    }
    if (data.target.origin) {
      const sanitized = sanitizeUrlForWorkflow(data.target.origin === 'file://' ? 'file:///' : data.target.origin);
      if (sanitized.origin !== data.target.origin) invalid('Invalid workflow origin.');
    }
    validateOptionalMeta(data);
    validateV2Steps(data.steps);
    const expected = computeWorkflowDigest(data);
    if (data.digest && data.digest !== expected) {
      invalid('Saved workflow integrity digest mismatch.');
    }
    return data;
  }
  invalid('Unsupported saved case.');
}

function parseDefinitionFromMarkdown(rawText) {
  const text = rawText.replace(/\r\n/g, '\n');
  const start = '\n' + fence + 'json\n',
    end = '\n' + fence;
  const at = text.indexOf(start),
    until = text.indexOf(end, at + start.length);
  if (at === -1 || until === -1) invalid('Missing case definition.');
  let data;
  try {
    data = JSON.parse(text.slice(at + start.length, until));
  } catch {
    invalid('Invalid JSON in local case.');
  }
  return validateDefinition(data);
}

async function readCase(file) {
  const info = await lstat(file);
  if (!info.isFile() || info.size > 262144) invalid('Invalid local case file.');
  const handle = await open(file, 'r');
  try {
    const bytes = Buffer.alloc(262145);
    const size = (await handle.read(bytes, 0, bytes.length, 0)).bytesRead;
    if (size !== info.size || size > 262144) invalid('File changed while reading.');
    return parseDefinitionFromMarkdown(bytes.subarray(0, size).toString('utf8'));
  } finally {
    await handle.close();
  }
}

export function getCaseSync(name, env = process.env) {
  if (!clean(name)) return null;
  const file = fileFor(name, env);
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 262144) return null;
    const data = parseDefinitionFromMarkdown(readFileSync(file, 'utf8'));
    if (data.name !== name) return null;
    if (data.version === 1) return { version: 1, name: data.name, target: data.target };
    const riskySteps = data.steps
      .map((s, i) => (s.risky ? { step: i + 1, type: s.type, riskReason: s.riskReason || 'sensitive_action' } : null))
      .filter(Boolean);
    return {
      version: 2,
      kind: data.kind || 'browser_workflow',
      name: data.name,
      origin: data.target?.origin || '',
      digest: data.digest ?? computeWorkflowDigest(data),
      hasRiskySteps: Boolean(data.hasRiskySteps || riskySteps.length > 0),
      riskySteps
    };
  } catch {
    return null;
  }
}

export async function getCase(name, env = process.env) {
  const file = fileFor(name, env);
  try {
    const data = await readCase(file);
    if (data.name !== name) invalid('Stored name changed. Save under a new name.');
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') throw Error('TEST_CASE_NOT_FOUND: ' + name);
    throw error;
  }
}

export async function listCaseDetails(env = process.env) {
  const dir = folder(env);
  let files;
  try {
    files = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return { cases: [], skipped: 0 };
    throw error;
  }
  const cases = [];
  let skipped = 0;
  for (const file of files) {
    if (!file.isFile() || !/^case-.*-[a-f0-9]{64}\.md$/u.test(file.name)) continue;
    try {
      const data = await readCase(path.join(dir, file.name));
      if (path.basename(fileFor(data.name, env)) !== file.name) throw Error('renamed');
      cases.push(data);
    } catch {
      skipped++;
    }
  }
  cases.sort((a, b) => a.name.localeCompare(b.name));
  return { cases, skipped };
}

export async function listCases(env = process.env) {
  const { cases, skipped } = await listCaseDetails(env);
  return { cases: cases.map((item) => item.name), skipped };
}

export async function updateWorkflowMeta(name, patch = {}, env = process.env) {
  if (!clean(name)) invalid('Give the workflow a name.');
  const file = fileFor(name, env);
  const { withLock } = await loadExperience();
  return withLock(file, async () => {
    const data = await getCase(name, env);
    const liveRevision = computeWorkflowRevision(data);
    const liveDigest = computeWorkflowContentDigest(data);
    if (patch.requireExpectedVersion === true && (!patch.expectedRevision || !patch.expectedDigest)) {
      throw Error('WORKFLOW_CONFLICT: workflow version check requires revision and digest.');
    }
    if (patch.expectedRevision !== undefined && liveRevision !== String(patch.expectedRevision)) {
      throw Error('WORKFLOW_CONFLICT: workflow was modified since it was loaded.');
    }
    if (patch.expectedDigest !== undefined && liveDigest !== String(patch.expectedDigest)) {
      throw Error('WORKFLOW_CONFLICT: workflow content changed.');
    }
    if (patch.requireEnabled === true && data.disabled === true) {
      return null;
    }
    const next = { ...data };
    if (Object.hasOwn(patch, 'aliases')) {
      const aliases = normalizeWorkflowAliases(patch.aliases);
      if (aliases.length) next.aliases = aliases;
      else delete next.aliases;
    }
    if (Object.hasOwn(patch, 'disabled')) {
      if (typeof patch.disabled !== 'boolean') invalid('disabled must be boolean.');
      if (patch.disabled) next.disabled = true;
      else delete next.disabled;
    }
    if (Object.hasOwn(patch, 'needsRecheck')) {
      if (typeof patch.needsRecheck !== 'boolean') invalid('needsRecheck must be boolean.');
      if (patch.needsRecheck) next.needsRecheck = true;
      else {
        delete next.needsRecheck;
        delete next.lastFailureReason;
      }
    }
    if (Object.hasOwn(patch, 'lastRunAt') && typeof patch.lastRunAt === 'string') {
      next.lastRunAt = patch.lastRunAt;
    }
    if (Object.hasOwn(patch, 'lastSuccessAt') && typeof patch.lastSuccessAt === 'string') {
      next.lastSuccessAt = patch.lastSuccessAt;
    }
    if (Object.hasOwn(patch, 'lastFailureReason')) {
      const cleanedReason = cleanTextHint(patch.lastFailureReason, 100);
      if (cleanedReason) next.lastFailureReason = cleanedReason;
      else delete next.lastFailureReason;
    }
    next.updatedAt = new Date().toISOString();
    validateDefinition(next);
    await saveCase(next, true, env);
    return next;
  });
}

const RECHECK_IGNORED_REASONS = new Set([
  'COMPUTER_USE_CANCELLED',
  'WCU_APPROVAL_REQUIRED',
  'WCU_POLICY_DENIED',
  'WORKFLOW_DISABLED',
  'WORKFLOW_MANUAL_BARRIER',
  'WORKFLOW_REF_INVALID',
  'WORKFLOW_EXTENSION_UPDATE_REQUIRED',
  'INVALID_ARGUMENTS',
  'INVALID_TEST_CASE'
]);

export async function recordWorkflowOutcome(name, { ok, reason, expectedDigest } = {}, env = process.env) {
  if (!clean(name)) return null;
  const nowIso = new Date().toISOString();
  const code = String(reason ?? '').replace(/^WORKFLOW_STEP_FAILED\s*\(([^)]+)\).*$/, '$1').split(/[:\s]/)[0].trim();
  const identityGuard = {
    requireEnabled: true,
    ...(expectedDigest !== undefined ? { expectedDigest } : {})
  };
  if (ok) {
    return updateWorkflowMeta(name, { ...identityGuard, needsRecheck: false, lastRunAt: nowIso, lastSuccessAt: nowIso }, env).catch(() => null);
  }
  if (RECHECK_IGNORED_REASONS.has(code)) {
    return updateWorkflowMeta(name, { ...identityGuard, lastRunAt: nowIso }, env).catch(() => null);
  }
  return updateWorkflowMeta(
    name,
    { ...identityGuard, needsRecheck: true, lastRunAt: nowIso, lastFailureReason: cleanTextHint(reason || code || 'failed', 100) || 'failed' },
    env
  ).catch(() => null);
}

export async function deleteCase(name, { expectedRevision, expectedDigest, requireExpectedVersion = false } = {}, env = process.env) {
  if (!clean(name)) invalid('Give the workflow a name.');
  const file = fileFor(name, env);
  const { withLock } = await loadExperience();
  return withLock(file, async () => {
    try {
      const data = await readCase(file);
      if (data.name !== name) return false;
      const liveRevision = computeWorkflowRevision(data);
      const liveDigest = computeWorkflowContentDigest(data);
      if (requireExpectedVersion && (!expectedRevision || !expectedDigest)) {
        throw Error('WORKFLOW_CONFLICT: workflow delete requires revision and digest.');
      }
      if (expectedRevision !== undefined && liveRevision !== String(expectedRevision)) {
        throw Error('WORKFLOW_CONFLICT: workflow was modified since it was loaded.');
      }
      if (expectedDigest !== undefined && liveDigest !== String(expectedDigest)) {
        throw Error('WORKFLOW_CONFLICT: workflow content changed.');
      }
      await unlink(file);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  });
}

function formatStepMarkdown(step, index) {
  if (step.type) {
    if (step.type === 'navigate') return `    ${index + 1}. navigate  ${step.urlTemplate}`;
    if (step.type === 'set_value') {
      const src = step.valueFrom ? `(${step.valueFrom})` : `($${step.inputKey})`;
      const tag = step.sensitive ? ' [sensitive]' : '';
      return `    ${index + 1}. set_value  ${step.selector}  ${src}${tag}`;
    }
    if (step.type === 'click') {
      const labelPart = step.textHint ? ` "${step.textHint}"` : '';
      const riskPart = step.risky ? ' [risky]' : '';
      return `    ${index + 1}. click  ${step.selector}${labelPart}${riskPart}`;
    }
    if (step.type === 'wait_for') return `    ${index + 1}. wait_for  ${step.selector ?? step.urlPrefix}`;
    if (step.type === 'keypress') return `    ${index + 1}. keypress  ${step.key}${step.risky ? ' [risky]' : ''}`;
    if (step.type === 'manual_barrier') return `    ${index + 1}. manual_barrier  ${step.reason}`;
    if (step.type === 'wait_artifact') return `    ${index + 1}. wait_artifact  $${step.slot ?? step.producesArtifact?.slot ?? 'download_1'}`;
    if (step.type === 'desktop_launch') {
      const artPart = step.artifactArg?.ref ? ` (${step.artifactArg.ref})` : '';
      return `    ${index + 1}. desktop_launch  ${step.launchTarget || step.processName || step.appKey}${artPart}${step.risky ? ' [risky]' : ''}`;
    }
    if (step.type === 'desktop_activate_window') {
      return `    ${index + 1}. desktop_activate_window  ${step.appKey || step.windowSpec?.processName || step.processName || 'window'}`;
    }
    if (step.type === 'desktop_click') {
      const targetExpr = step.uiaBundle?.entries?.[0]?.expr || step.appKey || step.windowSpec?.processName || 'control';
      const labelPart = step.textHint ? ` "${step.textHint}"` : '';
      const riskPart = step.risky ? ' [risky]' : '';
      return `    ${index + 1}. desktop_click  ${targetExpr}${labelPart}${riskPart}`;
    }
    if (step.type === 'desktop_set_value') {
      const targetExpr = step.uiaBundle?.entries?.[0]?.expr || step.appKey || step.windowSpec?.processName || 'control';
      const src = step.valueFrom ? `(${step.valueFrom})` : `($${step.inputKey})`;
      const tag = step.sensitive ? ' [sensitive]' : '';
      return `    ${index + 1}. desktop_set_value  ${targetExpr}  ${src}${tag}`;
    }
    if (step.type === 'desktop_keypress') {
      return `    ${index + 1}. desktop_keypress  ${step.key}${step.risky ? ' [risky]' : ''}`;
    }
    if (step.type === 'desktop_wait_for') {
      return `    ${index + 1}. desktop_wait_for  ${step.uiaBundle?.entries?.[0]?.expr || step.appKey || step.windowSpec?.processName || 'window'}`;
    }
  }
  const target = [step.controlType, step.name].filter(Boolean).join(' · ');
  const parameter = step.parameter ? '  ($' + step.parameter + ')' : '';
  const region = step.region ? '  [' + step.region.join(', ') + ']' : '';
  return '    ' + (index + 1) + '. ' + step.action + '  ' + target + parameter + region;
}

export async function saveCase(data, replace, env = process.env, safetyContext = null) {
  assertWorkflowSaveSafety(data, safetyContext);
  const dir = folder(env);
  await mkdir(dir, { recursive: true });
  const file = fileFor(data.name, env),
    tmp = path.join(dir, '.pending-' + randomUUID());
  // Indented Markdown displays user-supplied names literally, even if they contain links or HTML.
  const lines = data.steps.map(formatStepMarkdown);
  const content = [
    '# Saved workflow',
    '',
    '    ' + data.name,
    ...(data.description ? ['', '    ' + data.description] : []),
    '',
    '## Steps',
    '',
    ...lines,
    '',
    '## Definition',
    '',
    fence + 'json',
    JSON.stringify(data, null, 2),
    fence,
    ''
  ].join('\n');
  const maxBytes = data.version === 2 ? 262144 : 65536;
  if (Buffer.byteLength(content) > maxBytes) {
    invalid(`The case exceeds ${data.version === 2 ? '256' : '64'} KiB. Shorten it before saving.`);
  }
  const handle = await open(tmp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (replace) await rename(tmp, file);
    else await link(tmp, file);
  } catch (error) {
    if (error.code === 'EEXIST')
      throw Error('TEST_CASE_EXISTS: choose a new name or explicitly replace this case.');
    throw error;
  } finally {
    await unlink(tmp).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  return file;
}

export function summarizeWorkflowForModel(def) {
  if (!def || def.version !== 2) return def;
  const wfKind = VALID_V2_KINDS.has(def.kind) ? def.kind : 'browser_workflow';
  const targetSummary =
    wfKind === 'browser_workflow'
      ? { kind: 'browser', origin: def.target?.origin || '' }
      : {
          kind: def.target?.kind || (wfKind === 'mixed_workflow' ? 'mixed' : 'desktop'),
          ...(def.target?.origin ? { origin: def.target.origin } : {})
        };
  return {
    version: 2,
    kind: wfKind,
    name: def.name,
    source: def.source,
    ...(Array.isArray(def.surfaces) && def.surfaces.length ? { surfaces: def.surfaces } : {}),
    ...(Array.isArray(def.desktopApps) && def.desktopApps.length ? { desktopApps: def.desktopApps.map((a) => ({ appKey: a.appKey, ...(a.processName ? { processName: a.processName } : {}) })) } : {}),
    ...(Array.isArray(def.artifacts) && def.artifacts.length ? { artifacts: def.artifacts } : {}),
    target: targetSummary,
    parameters: (Array.isArray(def.parameters) ? def.parameters : []).map((p) => ({
      key: p.key,
      inputType: p.inputType || 'text',
      sensitive: p.sensitive === true,
      required: p.required !== false
    })),
    risky: def.risky === true,
    hasRiskySteps: def.hasRiskySteps === true,
    hasManualBarriers: def.hasManualBarriers === true,
    ...(Array.isArray(def.aliases) && def.aliases.length ? { aliases: def.aliases } : {}),
    ...(def.disabled ? { disabled: true } : {}),
    ...(def.needsRecheck ? { needsRecheck: true, ...(def.lastFailureReason ? { lastFailureReason: def.lastFailureReason } : {}) } : {}),
    ...(def.lastSuccessAt ? { lastSuccessAt: def.lastSuccessAt } : {}),
    digest: def.digest ?? computeWorkflowDigest(def),
    createdAt: def.createdAt,
    updatedAt: def.updatedAt,
    stepCount: Array.isArray(def.steps) ? def.steps.length : 0,
    steps: (def.steps ?? []).map((step, index) => ({
      step: index + 1,
      type: step.type,
      ...(step.surface ? { surface: step.surface } : {}),
      ...(step.inputKey ? { inputKey: step.inputKey, sensitive: step.sensitive === true } : {}),
      ...(step.valueFrom ? { valueFrom: step.valueFrom } : {}),
      ...(step.artifactArg?.ref ? { artifactRef: step.artifactArg.ref } : {}),
      ...(step.key ? { key: step.key } : {}),
      ...(step.reason ? { reason: step.reason } : {}),
      ...(step.risky ? { risky: true, riskReason: step.riskReason } : {})
    }))
  };
}

export async function saveDraftAsWorkflow(input, env = process.env, preloadedDraft = null, safetyContext = null) {
  const draft = preloadedDraft ?? (await getDraft(input.draftId, env));
  let selectedSteps = draft.steps;
  if (Array.isArray(input.stepIndices)) {
    const seen = new Set();
    selectedSteps = [];
    for (const idx of input.stepIndices) {
      if (!Number.isInteger(idx) || idx < 1 || idx > draft.steps.length) {
        invalid(`stepIndices entry ${idx} is out of range (1..${draft.steps.length}).`);
      }
      if (!seen.has(idx)) {
        seen.add(idx);
        selectedSteps.push(draft.steps[idx - 1]);
      }
    }
  }
  if (!selectedSteps.length) {
    invalid('Draft has no steps to save.');
  }
  // Preserve explicitly vetted readonly_nav clicks (safe navigation/filter tabs)
  // while keeping all interactive/unvetted/high-risk clicks risky by default.
  const needsReadonlyEligibilityCheck = selectedSteps.some(
    (step) =>
      (step?.type === 'click' || step?.type === 'desktop_click') &&
      step.risky === false &&
      step.actionIntent === 'readonly_nav'
  );
  const { isStepEligibleForReadonlyNav } = needsReadonlyEligibilityCheck ? await loadWorkflowHealing() : {};
  selectedSteps = selectedSteps.map((step) => {
    if (step?.type === 'click' && step.risky !== true) {
      if (step.actionIntent === 'readonly_nav' && step.risky === false && isStepEligibleForReadonlyNav(step)) {
        return step;
      }
      const risk = classifyWorkflowClickRisk({
        selector: step.selector,
        fallbackSelectors: step.fallbackSelectors,
        textHint: step.textHint
      });
      return { ...step, risky: true, riskReason: risk.riskReason };
    }
    if (step?.type === 'desktop_click' && step.risky !== true) {
      if (step.actionIntent === 'readonly_nav' && step.risky === false && isStepEligibleForReadonlyNav(step)) {
        return step;
      }
      return { ...step, risky: true, riskReason: step.riskReason || 'desktop_interactive_click' };
    }
    return step;
  });
  validateV2Steps(selectedSteps);

  const draftParamByKey = new Map();
  for (const p of Array.isArray(draft.parameters) ? draft.parameters : []) {
    if (p?.key) draftParamByKey.set(p.key, p);
  }
  const syncStepRequired = (paramKey, reqVal) => {
    if (typeof reqVal !== 'boolean') return;
    for (const st of selectedSteps) {
      if ((st?.type === 'set_value' || st?.type === 'desktop_set_value') && st.inputKey === paramKey) {
        st.required = reqVal;
      } else if (st?.type === 'navigate' && Array.isArray(st.queryParams)) {
        for (const qp of st.queryParams) {
          if (qp && qp.paramKey === paramKey) qp.required = reqVal;
        }
      } else if (st?.type === 'click' && st.targetTextParam && st.targetTextParam.paramKey === paramKey) {
        st.targetTextParam.required = reqVal;
      }
    }
  };
  const parameters = buildDraftParameters(selectedSteps).map((param) => {
    const prev = draftParamByKey.get(param.key);
    const merged = {
      ...param,
      ...(prev?.displayLabel ? { displayLabel: cleanTextHint(prev.displayLabel, 80) } : {}),
      ...(prev?.description ? { description: cleanTextHint(prev.description, 200) } : {}),
      ...(prev?.piiMask && !param.piiMask ? { piiMask: prev.piiMask } : {}),
      sensitive: param.sensitive === true || prev?.sensitive === true,
      required: typeof prev?.required === 'boolean' ? prev.required : param.required
    };
    if (typeof prev?.required === 'boolean') {
      syncStepRequired(param.key, prev.required);
    }
    return merged;
  });
  if (input.parameters && typeof input.parameters === 'object') {
    for (const param of parameters) {
      const override = input.parameters[param.key];
      if (!override || typeof override !== 'object') continue;
      if (typeof override.displayLabel === 'string') {
        const cleanedLabel = cleanTextHint(override.displayLabel, 80);
        if (cleanedLabel) param.displayLabel = cleanedLabel;
        else delete param.displayLabel;
      }
      if (typeof override.description === 'string') {
        const cleanedDesc = cleanTextHint(override.description, 200);
        if (cleanedDesc) param.description = cleanedDesc;
        else delete param.description;
      }
      if (typeof override.required === 'boolean') {
        param.required = override.required;
        syncStepRequired(param.key, override.required);
      }
    }
  }

  const firstNav = selectedSteps.find((s) => s.type === 'navigate');
  const origin = draft.expectedOrigin || firstNav?.origin || '';
  const route = draft.expectedRoute || firstNav?.urlTemplate || '';
  const routeQueryOrHashRedacted = Boolean(draft.expectedRouteQueryOrHashRedacted || firstNav?.queryOrHashRedacted);
  const hasDesktopSteps = selectedSteps.some((s) => s?.surface === 'desktop' || VALID_V2_DESKTOP_STEP_TYPES.has(s?.type));
  const hasBrowserSteps = selectedSteps.some(
    (s) =>
      s?.surface !== 'desktop' &&
      !VALID_V2_DESKTOP_STEP_TYPES.has(s?.type) &&
      s?.type !== 'manual_barrier' &&
      (s?.type !== 'wait_artifact' || s?.surface === 'browser')
  );
  const workflowKind =
    draft.kind === 'mixed_workflow_draft' || (hasDesktopSteps && hasBrowserSteps)
      ? 'mixed_workflow'
      : draft.kind === 'desktop_workflow_draft' || (hasDesktopSteps && !hasBrowserSteps)
        ? 'desktop_workflow'
        : 'browser_workflow';
  const targetObj =
    workflowKind === 'browser_workflow'
      ? {
          kind: 'browser',
          origin,
          ...(route ? { route } : {}),
          ...(routeQueryOrHashRedacted ? { routeQueryOrHashRedacted: true } : {}),
          ...(draft.expectedTitleHint ? { titleHint: draft.expectedTitleHint } : {})
        }
      : {
          kind: workflowKind === 'mixed_workflow' ? 'mixed' : 'desktop',
          ...(origin ? { origin } : {}),
          ...(route ? { route } : {}),
          ...(routeQueryOrHashRedacted ? { routeQueryOrHashRedacted: true } : {}),
          ...(draft.expectedTitleHint ? { titleHint: draft.expectedTitleHint } : {})
        };
  const nowIso = new Date().toISOString();
  const definition = {
    version: 2,
    kind: workflowKind,
    name: input.name,
    ...(input.description || draft.description
      ? { description: cleanTextHint(input.description || draft.description, 500) }
      : {}),
    source: draft.source,
    ...(workflowKind !== 'browser_workflow' && Array.isArray(draft.surfaces) && draft.surfaces.length ? { surfaces: draft.surfaces } : {}),
    ...(workflowKind !== 'browser_workflow' && Array.isArray(draft.desktopApps) && draft.desktopApps.length ? { desktopApps: draft.desktopApps } : {}),
    ...(Array.isArray(draft.artifacts) && draft.artifacts.length ? { artifacts: draft.artifacts } : {}),
    target: targetObj,
    ...(draft.viewport ? { viewport: draft.viewport } : {}),
    parameters,
    risky: selectedSteps.some((s) => s.risky === true),
    hasRiskySteps: selectedSteps.some((s) => s.risky === true),
    hasManualBarriers: selectedSteps.some((s) => s.type === 'manual_barrier'),
    ...(Array.isArray(input.aliases) && input.aliases.length ? { aliases: normalizeWorkflowAliases(input.aliases) } : {}),
    createdAt: draft.createdAt || nowIso,
    updatedAt: nowIso,
    steps: selectedSteps
  };
  definition.digest = workflowDigest(definition);

  validateDefinition(definition);
  const file = await saveCase(definition, input.replace === true, env, safetyContext);
  await discardDraft(input.draftId, env);
  return {
    saved: definition.name,
    kind: definition.kind,
    file,
    version: 2,
    digest: definition.digest,
    stepCount: definition.steps.length,
    hasRiskySteps: definition.hasRiskySteps,
    hasManualBarriers: definition.hasManualBarriers,
    parameters: definition.parameters
  };
}

function identity(state) {
  if (state.url !== undefined) {
    const url = new URL(state.url);
    if (!['https:', 'http:', 'file:'].includes(url.protocol)) invalid('Use an application page.');
    return { kind: 'browser', key: digest(url.protocol + '//' + url.host + '\n' + url.pathname) };
  }
  // WinForms appends a process-specific suffix to its registered window class.
  if (!state.application) invalid('Cannot identify the target application.');
  return {
    kind: 'window',
    key: digest(
      state.application.toLowerCase() +
        '\n' +
        state.title +
        '\n' +
        String(state.className).replace(/\.app\.0\..*$/i, '.app')
    )
  };
}

function bindings(steps, values = {}) {
  const needed = new Set(steps.filter((s) => s.action === 'set_value').map((s) => s.parameter));
  if (Object.keys(values).some((k) => !needed.has(k))) invalid('Unknown input parameter.');
  for (const key of needed)
    if (!Object.hasOwn(values, key) || typeof values[key] !== 'string' || values[key].length > 8192)
      invalid('Supply a string for ' + key + '.');
  return values;
}

function bindWorkflowValues(steps, rawInput = {}) {
  if (rawInput !== undefined && (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput))) {
    invalid('values must be an object.');
  }
  const inputMap = rawInput ?? {};
  const needed = new Map();
  for (const step of steps) {
    if ((step.type === 'set_value' || step.type === 'desktop_set_value') && step.inputKey) {
      const prev = needed.get(step.inputKey);
      needed.set(step.inputKey, {
        required: (prev?.required ?? false) || step.required !== false,
        sensitive: (prev?.sensitive ?? false) || step.sensitive === true
      });
    } else if (step.type === 'navigate' && Array.isArray(step.queryParams)) {
      for (const spec of step.queryParams) {
        const paramKey = typeof spec?.paramKey === 'string' ? spec.paramKey : '';
        if (!paramKey) continue;
        const prev = needed.get(paramKey);
        needed.set(paramKey, {
          required: (prev?.required ?? false) || (spec.required === true && spec.default === undefined),
          sensitive: false
        });
      }
    } else if (step.type === 'click' && step.targetTextParam && typeof step.targetTextParam === 'object') {
      const paramKey = typeof step.targetTextParam.paramKey === 'string' ? step.targetTextParam.paramKey : '';
      if (paramKey) {
        const prev = needed.get(paramKey);
        needed.set(paramKey, {
          required: (prev?.required ?? false) || step.targetTextParam.required !== false,
          sensitive: false
        });
      }
    }
  }
  if (Object.keys(inputMap).some((k) => !needed.has(k))) {
    invalid('Unknown input parameter.');
  }
  for (const [key, meta] of needed) {
    // Sensitive parameters ALWAYS halt at execution with WORKFLOW_MANUAL_BARRIER in 0.6.9.
    if (meta.sensitive) continue;
    if (!meta.required && !Object.hasOwn(inputMap, key)) continue;
    if (!Object.hasOwn(inputMap, key) || typeof inputMap[key] !== 'string' || inputMap[key].length > 8192) {
      invalid('Supply a string for ' + key + '.');
    }
  }
  return inputMap;
}

function requiredTools(step) {
  if (step.action === 'clickText') return ['ocr', 'click'];
  if (step.region) return ['ocr'];
  if (step.action === 'expectText') return ['wait_for'];
  return step.action === 'expect' ? ['find'] : ['find', step.action];
}

function requiredV2Tools(step) {
  switch (step.type) {
    case 'navigate':
      return ['set_value'];
    case 'click':
      return [step.clickCount === 2 ? 'double_click' : 'click'];
    case 'desktop_click':
      return ['accessibility_tree', step.clickCount === 2 ? 'double_click' : 'click'];
    case 'set_value':
      return ['set_value'];
    case 'desktop_set_value':
      return ['accessibility_tree', 'set_value'];
    case 'wait_for':
    case 'desktop_wait_for':
    case 'wait_artifact':
      return ['wait_for'];
    case 'keypress':
    case 'desktop_keypress':
      return ['keypress'];
    case 'desktop_launch':
      return ['launch_app'];
    case 'desktop_activate_window':
      return ['activate_window'];
    default:
      return [];
  }
}

const nativeOptions = {
  invoke: { fallbackClick: false },
  click: { dispatch: 'background' },
  set_value: { fallbackType: false }
};

const isExpectation = (step) => step.action === 'expect' || step.action === 'expectText';
const sameControl = (step) => (candidate) =>
  candidate.name === step.name && (!step.automationId || candidate.automationId === step.automationId);
const STALE_HINT =
  'The expected result was already showing before the step that should produce it, so this run could not tell a working step from a broken one. Reset the window or page (or record an expected result that appears only after the steps) and run again.';

function checkActionResult(result, allowQueuedClick = false) {
  if (
    result?.dialog ||
    result?.fileChooser ||
    result?.openedTabs?.length ||
    result?.tabClosed ||
    result?.stillLoading
  )
    throw Error('TEST_CASE_TARGET_CHANGED');
  if (result?.ok !== true) throw Error('unconfirmedAction');
  if (allowQueuedClick && result.method === 'postmessage') return;
  if (result.verified === false || result.verification === 'unconfirmed') throw Error('unconfirmedAction');
}

const MAX_IFRAME_PIERCE_DEPTH = 2;
const MAX_SHADOW_PIERCE_DEPTH = 6;
const HYDRATION_POLL_DEFAULT_MS = 1500;
const HYDRATION_POLL_INTERVAL_MS = 100;
const HYDRATION_POLL_MAX_MS = 60000;

function buildPiercedMatchScript(perRootMatchFnSource, { skipTopDocument = false, stashMatches = true } = {}) {
  return `(() => {
    try {
      const MAX_IFRAME_DEPTH = ${MAX_IFRAME_PIERCE_DEPTH};
      const MAX_SHADOW_DEPTH = ${MAX_SHADOW_PIERCE_DEPTH};
      const SKIP_TOP_DOCUMENT = ${skipTopDocument ? 'true' : 'false'};
      const STASH_MATCHES = ${stashMatches ? 'true' : 'false'};
      const topOrigin = (() => {
        try { return window.location && window.location.origin ? String(window.location.origin) : ''; }
        catch { return ''; }
      })();
      const matchRoot = ${perRootMatchFnSource};
      const visitedRoots = new Set();
      const matchedSet = new Set();
      const matches = [];
      const addMatch = (el) => {
        if (el && el.nodeType === 1 && !matchedSet.has(el)) {
          matchedSet.add(el);
          matches.push(el);
        }
      };
      const collectRoot = (root, iframeDepth, shadowDepth, isTopDocument) => {
        if (!root || visitedRoots.has(root) || typeof root.querySelectorAll !== 'function') return;
        visitedRoots.add(root);
        if (!isTopDocument || !SKIP_TOP_DOCUMENT) {
          const found = matchRoot(root);
          if (found === null) return;
          if (Array.isArray(found)) {
            for (const el of found) addMatch(el);
          }
        }
        if (shadowDepth < MAX_SHADOW_DEPTH) {
          let allEls = [];
          try { allEls = Array.from(root.querySelectorAll('*') || []); } catch {}
          for (const el of allEls) {
            let sr = null;
            try { sr = el && el.shadowRoot ? el.shadowRoot : null; } catch {}
            if (sr) collectRoot(sr, iframeDepth, shadowDepth + 1, false);
          }
        }
        if (iframeDepth < MAX_IFRAME_DEPTH) {
          let frames = [];
          try { frames = Array.from(root.querySelectorAll('iframe') || []); } catch {}
          for (const frame of frames) {
            let frameDoc = null;
            try {
              const sb = typeof frame.getAttribute === 'function' ? frame.getAttribute('sandbox') : null;
              if (sb !== null && !/\\ballow-same-origin\\b/i.test(String(sb))) continue;
              frameDoc = frame.contentDocument;
              if (!frameDoc && frame.contentWindow) {
                frameDoc = frame.contentWindow.document;
              }
            } catch {
              continue;
            }
            if (!frameDoc || typeof frameDoc.querySelectorAll !== 'function') continue;
            try {
              const frameLoc = frameDoc.location || (frame.contentWindow && frame.contentWindow.location);
              const frameOrigin = frameLoc && typeof frameLoc.origin === 'string' ? frameLoc.origin : '';
              const frameHref = frameLoc && typeof frameLoc.href === 'string' ? frameLoc.href : '';
              const isInlineSrcdoc = frameHref === 'about:srcdoc' || frameHref === 'about:blank';
              if (topOrigin && topOrigin !== 'null') {
                if (frameOrigin && frameOrigin !== 'null' && !isInlineSrcdoc && frameOrigin !== topOrigin) continue;
                if (frameOrigin === 'null' && !isInlineSrcdoc) continue;
              }
            } catch {
              continue;
            }
            collectRoot(frameDoc, iframeDepth + 1, 0, false);
          }
        }
      };
      collectRoot(document, 0, 0, true);
      if (STASH_MATCHES) {
        globalThis.__wcuWorkflowMatchedNodes = matches;
      }
      return matches.length;
    } catch {
      return -1;
    }
  })()`;
}

export async function resolveSingleSelector(lane, tab, selector) {
  const hasCdpSend = typeof lane?.send === 'function' || typeof tab?.browser?.cdp?.send === 'function';
  const send = (method, params) =>
    typeof lane.send === 'function' ? lane.send(tab, method, params) : tab.browser.cdp.send(method, params, tab.sessionId);

  // Extension 0.1.2+ static MV3 selector resolution (zero dynamic JS over native pipe).
  if (tab?.browser?.source === 'extension') {
    const res = await send('DSH.workflowResolveSelector', { selector });
    if (!res || typeof res !== 'object') return { status: 'missing' };
    if (res.documentChanged) return { status: 'missing', documentChanged: true, documentVersion: res.documentVersion };
    if (res.status === 'found' && Number.isInteger(res.backendNodeId) && res.backendNodeId > 0) {
      return { status: 'found', backendNodeId: res.backendNodeId, ...(res.documentVersion !== undefined ? { documentVersion: res.documentVersion } : {}) };
    }
    if (res.status === 'ambiguous' && Number.isInteger(res.count)) {
      return { status: 'ambiguous', count: res.count, ...(res.documentVersion !== undefined ? { documentVersion: res.documentVersion } : {}) };
    }
    return { status: 'missing', ...(res.documentVersion !== undefined ? { documentVersion: res.documentVersion } : {}) };
  }

  const isCustomSelector =
    selector.startsWith('text=') ||
    selector.startsWith('text/') ||
    selector.startsWith('pierce/') ||
    selector.startsWith('xpath/');

  if (!isCustomSelector && typeof lane.getBackendNodeForSelector === 'function') {
    let res;
    try {
      res = await lane.getBackendNodeForSelector(tab, selector);
    } catch (error) {
      if (/Could not find node/i.test(String(error?.message)) && typeof lane.send === 'function') {
        await lane.send(tab, 'DOM.getDocument', { depth: 0 }).catch(() => {});
        res = await lane.getBackendNodeForSelector(tab, selector);
      } else if (selector.startsWith('aria/')) {
        res = null;
      } else {
        throw error;
      }
    }
    if (res) {
      if (typeof res === 'number' && res > 0) return { status: 'found', backendNodeId: res };
      if (typeof res === 'object') {
        if (Number.isInteger(res.count) && res.count > 1) return { status: 'ambiguous', count: res.count };
        if (res.backendNodeId) {
          // On real BrowserLane responses (carrying tagName), also enforce uniqueness against
          // same-origin subframes (depth <= 2) and open shadowRoots so root+subframe+shadow
          // duplicates are always reported as ambiguous.
          if (Object.hasOwn(res, 'tagName') && hasCdpSend && !selector.startsWith('aria/')) {
            const subCountExpr = buildPiercedMatchScript(
              `(root) => {
                try { return Array.from(root.querySelectorAll(${JSON.stringify(selector)}) || []); }
                catch { return null; }
              }`,
              { skipTopDocument: true, stashMatches: false }
            );
            const runSubCheck = () => send('Runtime.evaluate', { expression: subCountExpr, returnByValue: true });
            const subRes = await (typeof lane.frames?.scope === 'function' ? lane.frames.scope(runSubCheck) : runSubCheck()).catch(() => null);
            const extraCount = Number(subRes?.result?.value ?? 0);
            if (Number.isFinite(extraCount) && extraCount > 0) {
              return { status: 'ambiguous', count: 1 + extraCount };
            }
          }
          return { status: 'found', backendNodeId: res.backendNodeId };
        }
        if (Number.isInteger(res.count) && res.count === 0) {
          if (!hasCdpSend) return { status: 'missing' };
          // Top-level document yielded count === 0: fall through to resolveInFrame() to pierce
          // same-origin iframe.contentDocuments (depth <= 2) and open shadowRoots.
        } else if (!hasCdpSend) {
          return { status: 'missing' };
        }
      } else if (!hasCdpSend) {
        return { status: 'missing' };
      }
    } else if (!selector.startsWith('aria/') && !hasCdpSend) {
      return { status: 'missing' };
    }
  }

  if (!hasCdpSend) return { status: 'missing' };

  const resolveInFrame = async () => {
    const resolveMatchedNodes = async (matchExpr) => {
      let objectId = '';
      let frameObjectId = '';
      try {
        const evalRes = await send('Runtime.evaluate', { expression: matchExpr, returnByValue: true });
        const count = Number(evalRes?.result?.value ?? 0);
        if (count <= 0) return { status: 'missing' };
        if (count > 1) return { status: 'ambiguous', count };
        const obj = await send('Runtime.evaluate', {
          expression: 'globalThis.__wcuWorkflowMatchedNodes && globalThis.__wcuWorkflowMatchedNodes[0]',
          returnByValue: false
        });
        objectId = obj?.result?.objectId || '';
        if (!objectId) return { status: 'missing' };
        const described = await send('DOM.describeNode', { objectId });
        const rawBackendId = described?.node?.backendNodeId;
        const backendNodeId =
          rawBackendId && typeof rawBackendId === 'object' && Number.isInteger(rawBackendId.backendNodeId)
            ? rawBackendId.backendNodeId
            : rawBackendId;
        if (!backendNodeId) return { status: 'missing' };
        let frameId = '';
        const frameObj = await send('Runtime.evaluate', {
          expression:
            '(() => { const el = globalThis.__wcuWorkflowMatchedNodes && globalThis.__wcuWorkflowMatchedNodes[0]; return el && el.ownerDocument && el.ownerDocument !== document && el.ownerDocument.defaultView ? el.ownerDocument.defaultView.frameElement || null : null; })()',
          returnByValue: false
        }).catch(() => null);
        frameObjectId = frameObj?.result?.objectId || '';
        if (frameObjectId) {
          const frameDesc = await send('DOM.describeNode', { objectId: frameObjectId }).catch(() => null);
          if (typeof frameDesc?.node?.frameId === 'string' && frameDesc.node.frameId) {
            frameId = frameDesc.node.frameId;
          }
        }
        return { status: 'found', backendNodeId, ...(frameId ? { frameId } : {}) };
      } finally {
        if (frameObjectId) await send('Runtime.releaseObject', { objectId: frameObjectId }).catch(() => {});
        if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => {});
        await send('Runtime.evaluate', {
          expression: 'try { delete globalThis.__wcuWorkflowMatchedNodes; } catch {}',
          returnByValue: true
        }).catch(() => {});
      }
    };

    if (selector.startsWith('text=') || selector.startsWith('text/')) {
      const targetText = selector.slice(5).trim();
      return resolveMatchedNodes(
        buildPiercedMatchScript(`(root) => {
          const want = ${JSON.stringify(targetText)}.replace(/\\s+/g, ' ').trim();
          const nodes = Array.from(root.querySelectorAll('button, a, [role="button"], [role="link"], label, input[type="submit"], input[type="button"]') || []);
          return nodes.filter((el) => {
            const t = String(el.innerText || el.textContent || (typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') : '') || '').replace(/\\s+/g, ' ').trim();
            return t === want;
          });
        }`)
      );
    }

    if (selector.startsWith('pierce/')) {
      const chain = selector.slice('pierce/'.length).split('>>>').map((s) => s.trim()).filter(Boolean);
      return resolveMatchedNodes(`(() => {
        try {
          const MAX_IFRAME_DEPTH = ${MAX_IFRAME_PIERCE_DEPTH};
          const parts = ${JSON.stringify(chain)};
          if (!parts.length) return 0;
          const topOrigin = (() => {
            try { return window.location && window.location.origin ? String(window.location.origin) : ''; }
            catch { return ''; }
          })();
          const docRoots = [];
          const visitedDocs = new Set();
          const collectDocs = (doc, depth) => {
            if (!doc || visitedDocs.has(doc) || typeof doc.querySelectorAll !== 'function') return;
            visitedDocs.add(doc);
            docRoots.push(doc);
            if (depth >= MAX_IFRAME_DEPTH) return;
            let frames = [];
            try { frames = Array.from(doc.querySelectorAll('iframe') || []); } catch {}
            for (const frame of frames) {
              let frameDoc = null;
              try {
                const sb = typeof frame.getAttribute === 'function' ? frame.getAttribute('sandbox') : null;
                if (sb !== null && !/\\ballow-same-origin\\b/i.test(String(sb))) continue;
                frameDoc = frame.contentDocument;
                if (!frameDoc && frame.contentWindow) frameDoc = frame.contentWindow.document;
              } catch { continue; }
              if (!frameDoc || typeof frameDoc.querySelectorAll !== 'function') continue;
              try {
                const frameLoc = frameDoc.location || (frame.contentWindow && frame.contentWindow.location);
                const frameOrigin = frameLoc && typeof frameLoc.origin === 'string' ? frameLoc.origin : '';
                const frameHref = frameLoc && typeof frameLoc.href === 'string' ? frameLoc.href : '';
                const isInlineSrcdoc = frameHref === 'about:srcdoc' || frameHref === 'about:blank';
                if (topOrigin && topOrigin !== 'null') {
                  if (frameOrigin && frameOrigin !== 'null' && !isInlineSrcdoc && frameOrigin !== topOrigin) continue;
                  if (frameOrigin === 'null' && !isInlineSrcdoc) continue;
                }
              } catch { continue; }
              collectDocs(frameDoc, depth + 1);
            }
          };
          collectDocs(document, 0);
          let roots = docRoots;
          for (let i = 0; i < parts.length; i++) {
            const next = [];
            for (const r of roots) {
              if (!r || typeof r.querySelectorAll !== 'function') continue;
              const found = Array.from(r.querySelectorAll(parts[i]) || []);
              for (const el of found) {
                if (i < parts.length - 1) {
                  if (el.shadowRoot) next.push(el.shadowRoot);
                } else {
                  next.push(el);
                }
              }
            }
            roots = next;
          }
          const unique = [];
          const seen = new Set();
          for (const el of roots) {
            if (el && el.nodeType === 1 && !seen.has(el)) {
              seen.add(el);
              unique.push(el);
            }
          }
          globalThis.__wcuWorkflowMatchedNodes = unique;
          return unique.length;
        } catch {
          return -1;
        }
      })()`);
    }

    if (selector.startsWith('xpath/')) {
      const xp = selector.slice('xpath/'.length).trim();
      return resolveMatchedNodes(`(() => {
        try {
          const snap = document.evaluate(${JSON.stringify(xp)}, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
          const matches = [];
          for (let i = 0; i < snap.snapshotLength; i++) {
            const item = snap.snapshotItem(i);
            if (item && item.nodeType === 1) matches.push(item);
          }
          globalThis.__wcuWorkflowMatchedNodes = matches;
          return matches.length;
        } catch {
          return -1;
        }
      })()`);
    }

    if (selector.startsWith('aria/')) {
      const rawAria = selector.slice('aria/'.length).trim();
      const roleMatch = /^(.*?)\[role=["']?([^"'\]]+)["']?\]$/i.exec(rawAria);
      const wantLabel = (roleMatch ? roleMatch[1] : rawAria).trim();
      const wantRole = roleMatch ? roleMatch[2].trim().toLowerCase() : '';
      return resolveMatchedNodes(
        buildPiercedMatchScript(`(root) => {
          const wantLabel = ${JSON.stringify(wantLabel)}.replace(/\\s+/g, ' ').trim();
          const wantRole = ${JSON.stringify(wantRole)};
          const all = Array.from(root.querySelectorAll('button, a, input, select, textarea, [role], [aria-label]') || []);
          return all.filter((el) => {
            const tagUpper = String(el.tagName || '').toUpperCase();
            if (wantRole) {
              const attrRole = typeof el.getAttribute === 'function' ? el.getAttribute('role') : '';
              const r = String(attrRole || tagUpper || '').toLowerCase();
              const inputType = tagUpper === 'INPUT' && typeof el.getAttribute === 'function'
                ? String(el.getAttribute('type') || 'text').toLowerCase()
                : '';
              const isTextbox =
                tagUpper === 'TEXTAREA' ||
                (tagUpper === 'INPUT' && !['button', 'submit', 'checkbox', 'radio', 'hidden', 'file', 'image', 'reset'].includes(inputType));
              if (
                r !== wantRole &&
                !(wantRole === 'button' && tagUpper === 'BUTTON') &&
                !(wantRole === 'link' && tagUpper === 'A') &&
                !(wantRole === 'textbox' && isTextbox)
              ) {
                return false;
              }
            }
            const ariaLbl = typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') : '';
            const lbl = String(ariaLbl || el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
            return lbl === wantLabel;
          });
        }`)
      );
    }

    return resolveMatchedNodes(
      buildPiercedMatchScript(`(root) => {
        try {
          return Array.from(root.querySelectorAll(${JSON.stringify(selector)}) || []);
        } catch {
          return null;
        }
      }`)
    );
  };

  if (typeof lane.frames?.scope === 'function') {
    return lane.frames.scope(resolveInFrame);
  }
  return resolveInFrame();
}

async function resolveWorkflowTargetWithHydration({
  lane,
  tab,
  step,
  deadline,
  check,
  state,
  checkConnection,
  expectedOrigin
}) {
  check?.();
  let resolved = await resolveWorkflowTarget(lane, tab, step);
  if (resolved.found || resolved.documentChanged || resolved.conflicting || resolved.ambiguous) {
    return { resolved, abort: null };
  }

  const rawWaitMs = step?.waitMs === undefined || step?.waitMs === null ? HYDRATION_POLL_DEFAULT_MS : Number(step.waitMs);
  const configuredWaitMs = Number.isFinite(rawWaitMs)
    ? Math.max(0, Math.min(HYDRATION_POLL_MAX_MS, rawWaitMs))
    : HYDRATION_POLL_DEFAULT_MS;
  const remainingDeadlineMs = Number.isFinite(deadline) ? Math.max(0, deadline - Date.now()) : configuredWaitMs;
  const pollBudgetMs = Math.min(configuredWaitMs, remainingDeadlineMs);
  if (pollBudgetMs <= 0) {
    return { resolved, abort: null };
  }

  const pollDeadline = Date.now() + pollBudgetMs;
  const checkLiveAbort = async () => {
    check?.();
    if (typeof checkConnection === 'function') {
      const connErr = checkConnection();
      if (connErr) return connErr;
    }
    if (typeof state === 'function') {
      const now = await state();
      if (now?.closed || now?.dialog) {
        return { reason: now.closed ? 'targetClosed' : 'TEST_CASE_TARGET_CHANGED' };
      }
      if (expectedOrigin && now?.url && originOfUrl(now.url) !== expectedOrigin) {
        return { reason: 'WORKFLOW_PAGE_DRIFT' };
      }
    }
    return null;
  };

  for (;;) {
    const preAbort = await checkLiveAbort();
    if (preAbort) return { resolved, abort: preAbort };
    const remaining = pollDeadline - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(HYDRATION_POLL_INTERVAL_MS, remaining));
    const postAbort = await checkLiveAbort();
    if (postAbort) return { resolved, abort: postAbort };
    resolved = await resolveWorkflowTarget(lane, tab, step);
    if (resolved.found || resolved.documentChanged || resolved.conflicting || resolved.ambiguous) {
      return { resolved, abort: null };
    }
    if (Date.now() >= pollDeadline) break;
  }

  return { resolved, abort: null };
}

export async function resolveWorkflowTarget(lane, tab, step) {
  const semanticAnchorTier = [];
  const mediumStructuralTier = [];
  const fallbackTier = [];
  const seen = new Set();
  const pushCandidate = (expr, meta = null) => {
    if (typeof expr !== 'string' || !expr.trim() || seen.has(expr)) return;
    seen.add(expr);
    const scored = scoreSelectorStability(expr);
    const score = Number.isFinite(meta?.score) ? meta.score : scored.score;
    const rawFlags = Array.isArray(meta?.volatileFlags) && meta.volatileFlags.length
      ? meta.volatileFlags
      : scored.volatileFlags;
    const flags = new Set(rawFlags);
    const strategy = scored.strategy;
    const isStructuralStrategy = strategy === 'css' || strategy === 'xpath' || strategy === 'text';
    const isLowScoreStructuralFallback =
      flags.has('nth_position') ||
      flags.has('deep_path') ||
      flags.has('hashed_class') ||
      flags.has('dynamic_id') ||
      flags.has('non_unique') ||
      flags.has('text_only') ||
      (isStructuralStrategy && score < 60) ||
      score < 50;
    const item = { expr, score, strategy };
    if (isLowScoreStructuralFallback) {
      fallbackTier.push(item);
    } else if (strategy === 'testAttr' || strategy === 'id' || strategy === 'aria' || score >= 85) {
      semanticAnchorTier.push(item);
    } else {
      mediumStructuralTier.push(item);
    }
  };
  if (Array.isArray(step?.selectorBundle?.entries) && step.selectorBundle.entries.length > 0) {
    for (const entry of step.selectorBundle.entries) {
      pushCandidate(entry?.expr, entry);
    }
  }
  pushCandidate(step?.selector);
  for (const fb of step?.fallbackSelectors ?? []) pushCandidate(fb);

  semanticAnchorTier.sort((a, b) => b.score - a.score);
  mediumStructuralTier.sort((a, b) => b.score - a.score);
  fallbackTier.sort((a, b) => b.score - a.score);

  let ambiguousCount = 0;
  const runTier = async (tier) => {
    const uniqueMatches = new Map();
    for (const { expr: cand } of tier) {
      try {
        const outcome = await resolveSingleSelector(lane, tab, cand);
        if (outcome.documentChanged) {
          return { documentChanged: true };
        }
        if (outcome.status === 'found') {
          if (!uniqueMatches.has(outcome.backendNodeId)) {
            uniqueMatches.set(outcome.backendNodeId, {
              selector: cand,
              documentVersion: outcome.documentVersion,
              ...(outcome.frameId ? { frameId: outcome.frameId } : {})
            });
          }
        } else if (outcome.status === 'ambiguous') {
          ambiguousCount ||= outcome.count;
        }
      } catch {
        // Try next fallback selector cleanly.
      }
    }
    if (uniqueMatches.size > 1) {
      return { conflicting: true, distinctMatches: uniqueMatches.size };
    }
    if (uniqueMatches.size === 1) {
      const [[backendNodeId, info]] = uniqueMatches.entries();
      return {
        found: true,
        backendNodeId,
        selector: info.selector,
        ...(info.frameId ? { frameId: info.frameId } : {}),
        ...(info.documentVersion !== undefined ? { documentVersion: info.documentVersion } : {})
      };
    }
    return { found: false };
  };

  for (const tier of [semanticAnchorTier, mediumStructuralTier, fallbackTier]) {
    if (tier.length === 0) continue;
    const tierRes = await runTier(tier);
    if (tierRes.documentChanged) return { found: false, documentChanged: true };
    if (tierRes.conflicting) return { found: false, conflicting: true, distinctMatches: tierRes.distinctMatches };
    if (tierRes.found) return tierRes;
  }

  return { found: false, ...(ambiguousCount ? { ambiguous: true, count: ambiguousCount } : {}) };
}

function resolveCdpSend(lane, tab) {
  if (typeof lane?.send === 'function') return (m, p) => lane.send(tab, m, p);
  if (tab?.browser?.cdp?.send) return (m, p) => tab.browser.cdp.send(m, p, tab.sessionId);
  if (tab?.cdp?.send) return tab.cdp.send.bind(tab.cdp);
  return null;
}

function escapeCssAttrValue(val) {
  return String(val ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

async function suggestSelectorForLiveNode(lane, tab, target, step) {
  const candidates = [];
  const pushValid = (expr) => {
    const s = String(expr ?? '').trim();
    if (!s || s.length > MAX_SELECTOR_LENGTH || /[\x00-\x1f\x7f]/.test(s)) return;
    if (!candidates.includes(s)) candidates.push(s);
  };
  if (typeof target?.suggestedSelector === 'string') pushValid(target.suggestedSelector);
  if (typeof target?.selector === 'string') pushValid(target.selector);

  let attrRole = String(target?.role ?? '').trim().toLowerCase();
  let attrLabel = String(target?.ariaLabel ?? target?.name ?? target?.text ?? '').trim();

  const send = resolveCdpSend(lane, tab);
  if (send && tab?.browser?.source !== 'extension' && typeof target?.backendNodeId === 'number') {
    try {
      const described = await send('DOM.describeNode', { backendNodeId: target.backendNodeId, depth: 1 });
      const node = described?.node;
      if (node && typeof node.nodeName === 'string') {
        const tag = node.nodeName.toLowerCase();
        const attrs = Array.isArray(node.attributes) ? node.attributes : [];
        const attrMap = Object.create(null);
        for (let i = 0; i + 1 < attrs.length; i += 2) {
          attrMap[String(attrs[i] ?? '').toLowerCase()] = String(attrs[i + 1] ?? '').trim();
        }
        for (const testAttr of ['data-testid', 'data-test-id', 'data-test', 'data-cy', 'data-qa']) {
          const val = attrMap[testAttr];
          if (val && val.length <= 120) {
            pushValid(`[${testAttr}="${escapeCssAttrValue(val)}"]`);
          }
        }
        if (attrMap.id && /^[A-Za-z][A-Za-z0-9_-]{0,95}$/.test(attrMap.id) && !isDynamicId(attrMap.id)) {
          pushValid(`#${attrMap.id}`);
        }
        if (attrMap.role) attrRole = attrMap.role.toLowerCase();
        const ariaLabel = scrubTextHintForPii(cleanTextHint(attrMap['aria-label'] || '', 80));
        if (ariaLabel) {
          attrLabel = ariaLabel;
          if (attrRole) pushValid(`[role="${escapeCssAttrValue(attrRole)}"][aria-label="${escapeCssAttrValue(ariaLabel)}"]`);
          pushValid(`[aria-label="${escapeCssAttrValue(ariaLabel)}"]`);
        }
        if (attrMap.name && /^[A-Za-z0-9_.-]{1,80}$/.test(attrMap.name)) {
          pushValid(`${tag}[name="${escapeCssAttrValue(attrMap.name)}"]`);
        }
      }
    } catch {
      // Fall back to semantic target metadata below.
    }
  }

  const safeLabel = scrubTextHintForPii(cleanTextHint(attrLabel, 80));
  if (safeLabel) {
    if (attrRole && /^[a-z][a-z0-9_-]{0,31}$/.test(attrRole)) {
      pushValid(`aria/${safeLabel}[role="${attrRole}"]`);
    } else {
      pushValid(`aria/${safeLabel}`);
    }
    pushValid(`text=${safeLabel}`);
  }

  if (!candidates.length) return {};
  const bundle = buildSelectorBundle(
    candidates.map((expr) => ({ expr, unique: true })),
    {
      role: attrRole || step?.selectorBundle?.signals?.role,
      textHint: safeLabel || step?.textHint
    }
  );
  const suggestedSelector = bundle?.entries?.[0]?.expr || candidates[0];
  return {
    selector: suggestedSelector,
    suggestedSelector,
    ...(bundle ? { selectorBundle: bundle, suggestedBundle: bundle } : {})
  };
}

async function isNodeInScopeSelector(lane, tab, backendNodeId, scopeSelector) {
  if (!scopeSelector || typeof backendNodeId !== 'number') return null;
  if (tab?.browser?.source === 'extension') return null;
  const send = resolveCdpSend(lane, tab);
  if (!send) return null;
  let objectId = '';
  try {
    const resolved = await send('DOM.resolveNode', { backendNodeId }).catch(() => null);
    objectId = resolved?.object?.objectId || '';
    if (!objectId) return null;
    const evalRes = await send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: `function(sel) {
        try {
          return Boolean(this && typeof this.closest === 'function' && this.closest(sel));
        } catch {
          return false;
        }
      }`,
      arguments: [{ value: scopeSelector }],
      returnByValue: true
    });
    if (typeof evalRes?.result?.value === 'boolean') {
      return evalRes.result.value;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => {});
  }
}

function originOfUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl ?? ''));
    if (parsed.protocol === 'file:') return 'file://';
    return parsed.origin;
  } catch {
    return '';
  }
}

function hasRedactedPath(route) {
  return parseWorkflowRoute(route)?.segments.includes(':token') ?? false;
}

async function inspectLiveInputSensitivity(lane, tab, backendNodeId, expectedDocVersion) {
  const send =
    typeof lane?.send === 'function'
      ? (m, p) => lane.send(tab, m, p)
      : tab?.browser?.cdp?.send
        ? (m, p) => tab.browser.cdp.send(m, p, tab.sessionId)
        : tab?.cdp?.send
          ? tab.cdp.send.bind(tab.cdp)
          : null;
  if (!send || typeof backendNodeId !== 'number') {
    return { sensitive: true, reason: 'unverified_input' };
  }
  if (tab?.browser?.source === 'extension') {
    try {
      const res = await send('DSH.workflowInspectInput', {
        backendNodeId,
        ...(expectedDocVersion !== undefined ? { expectedDocVersion } : {})
      });
      if (!res || typeof res.sensitive !== 'boolean') return { sensitive: true, reason: 'unverified_input' };
      return {
        sensitive: res.sensitive,
        ...(res.reason ? { reason: res.reason } : {}),
        ...(res.documentVersion !== undefined ? { documentVersion: res.documentVersion } : {})
      };
    } catch {
      return { sensitive: true, reason: 'unverified_input' };
    }
  }
  let objectId = '';
  try {
    const described = await send('DOM.describeNode', { backendNodeId });
    const attrs = described?.node?.attributes;
    if (!described?.node || !Array.isArray(attrs)) {
      return { sensitive: true, reason: 'unverified_input' };
    }
    const attrMap = Object.create(null);
    for (let i = 0; i + 1 < attrs.length; i += 2) {
      const k = String(attrs[i] ?? '').toLowerCase();
      attrMap[k] = String(attrs[i + 1] ?? '').trim();
    }
    if (
      isSensitiveFieldMeta({
        inputType: attrMap.type || '',
        autocomplete: attrMap.autocomplete || '',
        name: attrMap.name || '',
        id: attrMap.id || '',
        ariaLabel: attrMap['aria-label'] || '',
        placeholder: attrMap.placeholder || ''
      })
    ) {
      return { sensitive: true, reason: 'live_sensitive_field' };
    }
    const resolved = await send('DOM.resolveNode', { backendNodeId });
    objectId = resolved?.object?.objectId || '';
    if (!objectId) {
      return { sensitive: true, reason: 'unverified_input' };
    }
    let liveMeta = null;
    try {
      const evalRes = await send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function() {
          if (!this || this.nodeType !== 1) return null;
          const attr = (k) => String(this.getAttribute(k) || '').trim();
          const labelParts = [];
          if (this.labels && this.labels.length) {
            for (const lbl of Array.from(this.labels).slice(0, 4)) {
              const txt = String(lbl.innerText || lbl.textContent || '').trim();
              if (txt) labelParts.push(txt);
            }
          }
          const labelledBy = attr('aria-labelledby');
          if (labelledBy) {
            for (const refId of labelledBy.split(/\\s+/).slice(0, 4)) {
              const refEl = refId ? document.getElementById(refId) : null;
              const txt = refEl ? String(refEl.innerText || refEl.textContent || '').trim() : '';
              if (txt) labelParts.push(txt);
            }
          }
          const closestLabel = this.closest ? this.closest('label') : null;
          if (closestLabel) {
            const txt = String(closestLabel.innerText || closestLabel.textContent || '').trim();
            if (txt) labelParts.push(txt);
          }
          return {
            inputType: String((typeof this.type === 'string' && this.type) || attr('type') || '').trim(),
            autocomplete: attr('autocomplete'),
            name: attr('name'),
            id: attr('id'),
            ariaLabel: [attr('aria-label'), ...labelParts].filter(Boolean).join(' ').slice(0, 240),
            placeholder: attr('placeholder')
          };
        }`,
        returnByValue: true
      });
      if (evalRes?.exceptionDetails) {
        return { sensitive: true, reason: 'unverified_input' };
      }
      liveMeta = evalRes?.result?.value ?? null;
    } finally {
      if (objectId) {
        await send('Runtime.releaseObject', { objectId }).catch(() => {});
      }
    }
    if (!liveMeta || typeof liveMeta !== 'object') {
      return { sensitive: true, reason: 'unverified_input' };
    }
    const meta = {
      inputType: liveMeta.inputType || attrMap.type || '',
      autocomplete: liveMeta.autocomplete || attrMap.autocomplete || '',
      name: liveMeta.name || attrMap.name || '',
      id: liveMeta.id || attrMap.id || '',
      ariaLabel: liveMeta.ariaLabel || attrMap['aria-label'] || '',
      placeholder: liveMeta.placeholder || attrMap.placeholder || ''
    };
    if (isSensitiveFieldMeta(meta)) {
      return { sensitive: true, reason: 'live_sensitive_field' };
    }
    return { sensitive: false };
  } catch {
    return { sensitive: true, reason: 'unverified_input' };
  }
}

function collectNodeText(node, depth = 0) {
  if (!node || depth > 4) return '';
  if (node.nodeType === 3) return String(node.nodeValue ?? '');
  if (!Array.isArray(node.children)) return '';
  return node.children.map((c) => collectNodeText(c, depth + 1)).join(' ');
}

async function inspectLiveClickRisk(lane, tab, backendNodeId, expectedDocVersion) {
  const send =
    typeof lane?.send === 'function'
      ? (m, p) => lane.send(tab, m, p)
      : tab?.browser?.cdp?.send
        ? (m, p) => tab.browser.cdp.send(m, p, tab.sessionId)
        : tab?.cdp?.send
          ? tab.cdp.send.bind(tab.cdp)
          : null;
  if (!send || typeof backendNodeId !== 'number') {
    return { risky: true, reason: 'unverified_click_target' };
  }
  if (tab?.browser?.source === 'extension') {
    try {
      const res = await send('DSH.workflowInspectClick', {
        backendNodeId,
        ...(expectedDocVersion !== undefined ? { expectedDocVersion } : {})
      });
      if (!res || typeof res.risky !== 'boolean') return { risky: true, reason: 'unverified_click_target' };
      return {
        risky: res.risky,
        ...(res.reason ? { reason: res.reason } : {}),
        ...(res.documentVersion !== undefined ? { documentVersion: res.documentVersion } : {})
      };
    } catch {
      return { risky: true, reason: 'unverified_click_target' };
    }
  }

  let info = null;
  let objectId = '';
  try {
    const resolved = await send('DOM.resolveNode', { backendNodeId }).catch(() => null);
    objectId = resolved?.object?.objectId || '';
    if (objectId) {
      const evalRes = await send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function() {
          if (!this || this.nodeType !== 1) return null;
          const tag = String(this.tagName || '').toLowerCase();
          const attrType = String(this.getAttribute('type') || '').toLowerCase().trim();
          const propType = typeof this.type === 'string' ? this.type.toLowerCase().trim() : '';
          const type = propType || attrType;
          const role = String(this.getAttribute('role') || '').toLowerCase().trim();
          const name = String(this.getAttribute('name') || '').trim();
          const id = String(this.getAttribute('id') || '').trim();
          const ariaLabel = String(this.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
          const text = String(this.innerText || this.textContent || '').replace(/\\s+/g, ' ').trim();
          const inForm = Boolean(this.form || (typeof this.closest === 'function' && this.closest('form')));
          return { tag, type, role, name, id, ariaLabel, text, inForm };
        }`,
        returnByValue: true
      });
      if (evalRes?.result?.value && typeof evalRes.result.value === 'object') {
        info = evalRes.result.value;
      }
    }
  } catch {
    return { risky: true, reason: 'unverified_click_target' };
  } finally {
    if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => {});
  }

  if (!info) {
    try {
      const described = await send('DOM.describeNode', { backendNodeId, depth: 2 });
      const node = described?.node;
      if (!node || typeof node.nodeName !== 'string' || !node.nodeName.trim()) {
        return { risky: true, reason: 'unverified_click_target' };
      }
      const attrs = Array.isArray(node.attributes) ? node.attributes : [];
      let type = '';
      let role = '';
      let ariaLabel = '';
      let name = '';
      let id = '';
      for (let i = 0; i + 1 < attrs.length; i += 2) {
        const k = String(attrs[i] ?? '').toLowerCase();
        const v = String(attrs[i + 1] ?? '').trim();
        if (k === 'type') type = v.toLowerCase();
        if (k === 'role') role = v.toLowerCase();
        if (k === 'name') name = v;
        if (k === 'id') id = v;
        if (k === 'aria-label') ariaLabel = v.replace(/\s+/g, ' ').trim();
      }
      const text = String(node.innerText ?? collectNodeText(node)).replace(/\s+/g, ' ').trim();
      info = { tag: node.nodeName.toLowerCase(), type, role, name, id, ariaLabel, text, inForm: false };
    } catch {
      return { risky: true, reason: 'unverified_click_target' };
    }
  }

  if (!info || !info.tag) {
    return { risky: true, reason: 'unverified_click_target' };
  }
  if (info.type === 'submit' || (info.tag === 'button' && !info.type && info.inForm)) {
    return { risky: true, reason: 'submit_button' };
  }
  const { stripInvisibleForRiskCheck } = await loadWorkflowHealing();
  const cleanText = stripInvisibleForRiskCheck(info.text);
  const cleanAria = stripInvisibleForRiskCheck(info.ariaLabel);
  const combinedText = stripInvisibleForRiskCheck([info.text, info.ariaLabel, info.name, info.id].filter(Boolean).join(' '));
  if (RISKY_KEYWORDS_RE.test(combinedText)) {
    return { risky: true, reason: 'sensitive_action_label' };
  }
  const isButton =
    info.tag === 'button' ||
    (info.tag === 'input' && (info.type === 'button' || info.type === 'submit' || info.type === 'image')) ||
    info.role === 'button';
  if (isButton && !cleanText && !cleanAria) {
    return { risky: true, reason: 'unlabeled_button_click' };
  }
  return { risky: false };
}

export async function executeBrowserWorkflow(
  input,
  data,
  { lane, tab, state, call, allowed, deadline, check, env = process.env, policyApproved = false, approvalGrants, resolvedValues, locateFn, enableSelfHeal, healBudget: customHealBudget, sessionId, taskId }
) {
  if (!data || data.version !== 2 || data.kind !== 'browser_workflow') {
    invalid('Unsupported browser workflow.');
  }
  if (data.disabled === true) {
    throw Error('WORKFLOW_DISABLED: this saved workflow is disabled in Settings; re-enable it before running.');
  }
  if (input?.values !== undefined || input?.valuesPath !== undefined) {
    invalid('v2 browser workflows do not accept model-supplied inline values or file paths; supply a trusted valuesRef.');
  }
  const browserSource = tab?.browser?.source;
  if (browserSource && browserSource !== 'agent' && browserSource !== 'extension') {
    throw Error('WCU_POLICY_DENIED: browser workflow replay requires the DSH dedicated browser or a connected DSH browser extension.');
  }
  const isPersonalExtension = browserSource === 'extension';
  if (isPersonalExtension && tab.browser?.workflowReplay !== true) {
    throw Error('WORKFLOW_EXTENSION_UPDATE_REQUIRED: update or reload the DSH browser extension to 0.1.2 or later to replay workflows in your personal browser.');
  }
  const expectedDigest = computeWorkflowDigest(data);
  if (data.digest && data.digest !== expectedDigest) {
    invalid('Saved workflow integrity digest mismatch.');
  }
  const stepsSnapshot = Object.freeze(structuredClone(data.steps));
  const riskyIndices = [];
  for (let i = 0; i < stepsSnapshot.length; i++) {
    if (stepsSnapshot[i]?.risky === true) riskyIndices.push(i);
  }
  const hasRisky = Boolean(data.risky === true || data.hasRiskySteps || riskyIndices.length > 0);
  const approvedSteps = approvalGrants?.workflowSteps?.get?.(data.name);
  const digestMatchesGrant =
    typeof data.digest === 'string' &&
    data.digest === expectedDigest &&
    approvalGrants?.workflowDigests?.get?.(data.name) === expectedDigest;
  const initialBrowserKey = String(tab?.browser?.key ?? '').trim();
  const initialConnectionId = String(tab?.browser?.connectionId ?? tab?.browser?.url ?? '').trim();
  const initialTabGeneration = String(tab?.targetId ?? tab?.key ?? '').trim();
  const extSend = isPersonalExtension
    ? (typeof lane?.send === 'function'
        ? (m, p) => lane.send(tab, m, p)
        : tab?.browser?.cdp?.send
          ? (m, p) => tab.browser.cdp.send(m, p, tab.sessionId)
          : tab?.cdp?.send
            ? tab.cdp.send.bind(tab.cdp)
            : null)
    : null;
  let personalAllowedOrigin = '';
  let activeDocVersion;
  let currentTabOrigin = '';
  let lastFocusedBackendNodeId = null;
  let lastFocusedDocVersion = null;
  const readExtensionTabState = async () => {
    if (!isPersonalExtension || !extSend) return null;
    if (typeof lane?.session === 'function' && !tab.sessionId) {
      await lane.session(tab);
    }
    try {
      const res = await extSend('DSH.workflowTabState', {});
      if (res && typeof res === 'object') return res;
    } catch {}
    return null;
  };
  if (isPersonalExtension) {
    const { collectWorkflowOrigins } = await loadPolicy();
    const { origins, hasNonHttpOrigin } = collectWorkflowOrigins(data);
    if (hasNonHttpOrigin || origins.length !== 1) {
      throw Error('WCU_POLICY_DENIED: personal browser workflow replay in 0.6.9 supports a single disclosed http(s) origin only.');
    }
    personalAllowedOrigin = origins[0];
    if (!initialBrowserKey || !initialConnectionId || !initialTabGeneration) {
      throw Error('WCU_POLICY_DENIED: personal browser workflow replay requires verified tab identity metadata.');
    }
    const personalGrant = (approvalGrants?.workflowRunEntries ?? []).find(
      (entry) =>
        entry?.personalReplay === true &&
        entry?.browserSource === 'extension' &&
        entry?.name === data.name &&
        entry?.digest === expectedDigest &&
        entry?.allowedOrigin === personalAllowedOrigin &&
        entry?.tabKey === tab.key &&
        entry?.browserKey === initialBrowserKey &&
        entry?.connectionId === initialConnectionId &&
        entry?.tabGeneration === initialTabGeneration &&
        typeof entry?.tabOrigin === 'string' &&
        entry.tabOrigin.length > 0
    );
    const liveRiskOk =
      riskyIndices.length === 0 ||
      (approvedSteps instanceof Set && riskyIndices.every((idx) => approvedSteps.has(idx)));
    if (!personalGrant || !digestMatchesGrant || !liveRiskOk) {
      throw Error('WCU_APPROVAL_REQUIRED: replaying a workflow in your personal browser requires explicit signed approval bound to this browser tab, origin, generation, and workflow digest.');
    }
    if (!extSend) {
      throw Error('WCU_POLICY_DENIED: personal browser workflow replay requires constrained extension dispatch.');
    }
    if (!Number.isInteger(personalGrant.documentVersion) || personalGrant.documentVersion < 0) {
      throw Error('WCU_APPROVAL_REQUIRED: personal browser workflow replay requires a signed documentVersion from approval time.');
    }
    const liveState = await state();
    if (liveState?.closed || liveState?.dialog) {
      return { ok: false, reason: liveState?.closed ? 'targetClosed' : 'TEST_CASE_TARGET_CHANGED', step: 1, completed: 0 };
    }
    const extState = await readExtensionTabState();
    const liveOrigin = extState?.origin || originOfUrl(liveState?.url);
    if (!liveOrigin || liveOrigin !== personalGrant.tabOrigin) {
      return { ok: false, reason: 'WORKFLOW_PAGE_DRIFT', step: 1, completed: 0 };
    }
    if (!Number.isInteger(extState?.documentVersion)) {
      return { ok: false, reason: 'WORKFLOW_PAGE_DRIFT', step: 1, completed: 0 };
    }
    if (extState.documentVersion !== personalGrant.documentVersion) {
      return { ok: false, reason: 'WORKFLOW_PAGE_DRIFT', step: 1, completed: 0 };
    }
    activeDocVersion = extState.documentVersion;
    currentTabOrigin = liveOrigin;
  } else {
    const workflowRunGranted =
      digestMatchesGrant &&
      (approvedSteps instanceof Set
        ? riskyIndices.every((idx) => approvedSteps.has(idx))
        : riskyIndices.length === 0 &&
          (policyApproved === true ||
            approvalGrants?.workflows?.has?.(data.name) === true ||
            approvalGrants?.workflowRuns?.has?.(JSON.stringify({ name: data.name, operation: 'run' })) === true));
    if (hasRisky && !workflowRunGranted) {
      throw Error('WCU_APPROVAL_REQUIRED: executing this workflow requires signed approval matching workflow digest and risky steps.');
    }
  }
  const consumedSteps = new Set();
  const consumeRiskyStep = (stepIndex) => {
    if (!digestMatchesGrant || !(approvedSteps instanceof Set) || !approvedSteps.has(stepIndex) || consumedSteps.has(stepIndex)) {
      throw Error(`WCU_APPROVAL_REQUIRED: step ${stepIndex + 1} is not covered by signed workflow approval.`);
    }
    consumedSteps.add(stepIndex);
  };

  for (const step of stepsSnapshot) {
    for (const tool of requiredV2Tools(step)) {
      if (!allowed(tool)) throw Error('TOOL_DISABLED_IN_SETTINGS: ' + tool);
    }
  }

  const {
    DEFAULT_HEAL_BUDGET = DEFAULT_HEAL_BUDGET_FALLBACK,
    appendDriftLog,
    assembleSafeQueryUrl,
    attemptReadOnlySelfHeal,
    classifyStepSafety,
    routeMatchesForReplay,
    validateTargetTextParam
  } = await loadWorkflowHealing();

  let runtimeRawValues = resolvedValues;
  let pendingValuesRef = false;
  if (runtimeRawValues === undefined && input?.valuesRef !== undefined) {
    const { peekValuesRef } = await loadWorkflowRefs();
    runtimeRawValues = peekValuesRef(input.valuesRef, {
      workflowName: data.name,
      workflowDigest: expectedDigest,
      ...(sessionId ? { sessionId } : {}),
      ...(taskId ? { taskId } : {}),
      env
    });
    pendingValuesRef = true;
  }
  let values = bindWorkflowValues(stepsSnapshot, runtimeRawValues ?? {});
  let completed = 0;
  let lastOrigin = data.target?.origin || '';
  let lastRoute = data.target?.route || '';
  let lastRouteQueryOrHashRedacted = data.target?.routeQueryOrHashRedacted === true;
  let lastAllowedQueryKeys = [];
  let healedSoFar = 0;
  const healedSteps = [];
  const healBudget = Number.isInteger(customHealBudget) ? customHealBudget : DEFAULT_HEAL_BUDGET;

  const extractLocateArgs = (query) => {
    const loc = query?.locator && typeof query.locator === 'object' ? query.locator : query || {};
    const text = String(loc.text ?? loc.name ?? query?.text ?? query?.name ?? '').trim();
    const role = loc.controlType ?? loc.role ?? query?.controlType ?? query?.role;
    const scopeSelector = typeof (loc.scopeSelector ?? query?.scopeSelector) === 'string'
      ? String(loc.scopeSelector ?? query?.scopeSelector).trim()
      : '';
    return { text, role, scopeSelector };
  };

  const mapLocateCandidate = (m, fallbackOrigin) => ({
    backendNodeId: m.backendNodeId ?? m.nodeId,
    origin: m.origin || fallbackOrigin,
    role: m.role || m.controlType,
    name: m.name,
    text: m.text ?? m.name,
    ...(m.ariaLabel !== undefined ? { ariaLabel: m.ariaLabel } : {}),
    ...(m.label !== undefined ? { label: m.label } : {}),
    ...(m.tag !== undefined ? { tag: m.tag } : {}),
    ...(m.type !== undefined ? { type: m.type } : {}),
    ...(m.inputType !== undefined ? { inputType: m.inputType } : {}),
    ...(m.selector !== undefined ? { selector: m.selector } : {}),
    ...(m.suggestedSelector !== undefined ? { suggestedSelector: m.suggestedSelector } : {}),
    ...(m.selectorBundle !== undefined ? { selectorBundle: m.selectorBundle } : {}),
    ...(m.row !== undefined ? { row: m.row } : {}),
    ...(m.rowText !== undefined ? { rowText: m.rowText } : {}),
    ...(m.rowKey !== undefined ? { rowKey: m.rowKey } : {}),
    ...(m.inScope !== undefined ? { inScope: m.inScope } : {}),
    ...(m.scopeSelector !== undefined ? { scopeSelector: m.scopeSelector } : {}),
    ...(m.risky !== undefined ? { risky: m.risky } : {}),
    ...(m.isSubmit !== undefined ? { isSubmit: m.isSubmit } : {}),
    ...(m.mutatesState !== undefined ? { mutatesState: m.mutatesState } : {}),
    ...(m.documentVersion !== undefined ? { documentVersion: m.documentVersion } : (activeDocVersion !== undefined ? { documentVersion: activeDocVersion } : {}))
  });

  const effectiveLocateFn =
    typeof locateFn === 'function'
      ? locateFn
      : typeof lane?.locate === 'function'
        ? async (query) => {
            const { text, role, scopeSelector } = extractLocateArgs(query);
            const res = await lane.locate(tab, {
              query: text,
              ...(role ? { role } : {}),
              ...(scopeSelector ? { scopeSelector } : {}),
              maxResults: 10
            });
            const matches = res?.meta?.matches ?? res?.matches ?? [];
            const fallbackOrigin = originOfUrl(res?.meta?.tab?.url || tab?.url || '');
            return {
              ok: true,
              matches: matches.map((m) => mapLocateCandidate(m, fallbackOrigin))
            };
          }
        : typeof lane?.find === 'function'
          ? async (query) => {
              const { text, role, scopeSelector } = extractLocateArgs(query);
              const res = await lane.find(tab, {
                query: text,
                ...(role ? { controlType: role } : {}),
                ...(scopeSelector ? { scopeSelector } : {}),
                maxResults: 10
              });
              const matches = res?.results ?? res?.matches ?? [];
              const fallbackOrigin = originOfUrl(tab?.url || '');
              return {
                ok: true,
                matches: matches.map((m) => mapLocateCandidate(m, fallbackOrigin))
              };
            }
          : null;
  const selfHealEnabled = Boolean(effectiveLocateFn || enableSelfHeal === true || env?.WCU_DSH_HOST === '1');

  const checkLiveConnection = (stepIndex) => {
    if (!isPersonalExtension) return null;
    const liveConn = String(tab?.browser?.connectionId ?? tab?.browser?.url ?? '');
    if (tab?.closed || tab?.browser?.cdp?.closed || tab?.browser?.status === 'disconnected' ||
        String(tab?.browser?.key ?? '') !== initialBrowserKey || liveConn !== initialConnectionId) {
      return { ok: false, reason: 'TEST_CASE_TARGET_CHANGED', step: stepIndex + 1, completed };
    }
    return null;
  };

  const checkDrift = async (expectedOrigin, expectedRoute, stepIndex, queryOrHashRedacted = false, allowedQueryKeys = []) => {
    const connErr = checkLiveConnection(stepIndex);
    if (connErr) return connErr;
    if (!expectedOrigin && !expectedRoute && !queryOrHashRedacted) return null;
    if (expectedRoute && hasRedactedPath(expectedRoute)) {
      return {
        ok: false,
        reason: 'WORKFLOW_MANUAL_BARRIER',
        barrier: 'REDACTED_ACTION_ROUTE',
        step: stepIndex + 1,
        completed
      };
    }
    if (queryOrHashRedacted) {
      return {
        ok: false,
        reason: 'WORKFLOW_MANUAL_BARRIER',
        barrier: 'REDACTED_QUERY_OR_HASH_ROUTE',
        step: stepIndex + 1,
        completed
      };
    }
    const now = await state();
    if (now.closed || now.dialog) {
      return {
        ok: false,
        reason: now.closed ? 'targetClosed' : 'TEST_CASE_TARGET_CHANGED',
        step: stepIndex + 1,
        completed
      };
    }
    if (expectedOrigin) {
      const actualOrigin = originOfUrl(now.url);
      if (actualOrigin !== expectedOrigin) {
        return {
          ok: false,
          reason: 'WORKFLOW_PAGE_DRIFT',
          step: stepIndex + 1,
          completed
        };
      }
    }
    if (expectedRoute) {
      const routeOk = routeMatchesForReplay(now.url, expectedRoute, allowedQueryKeys);
      if (!routeOk) {
        return {
          ok: false,
          reason: 'WORKFLOW_PAGE_DRIFT',
          step: stepIndex + 1,
          completed
        };
      }
    }
    return null;
  };

  // Preflight validation before consuming single-use valuesRef so early failures
  // (page drift, redacted route/URL, invalid query params, manual barrier) preserve the token.
  if (pendingValuesRef && stepsSnapshot.length > 0) {
    check();
    if (Date.now() >= deadline) {
      return { ok: false, reason: 'TEST_CASE_TIMEOUT', step: 1, completed: 0 };
    }
    const firstStep = stepsSnapshot[0];
    if (firstStep.type === 'manual_barrier') {
      return {
        ok: false,
        reason: 'WORKFLOW_MANUAL_BARRIER',
        step: 1,
        completed: 0,
        barrier: firstStep.reason,
        message: 'Manual verification barrier encountered; complete manually before continuing.'
      };
    }
    if (firstStep.type === 'navigate') {
      if (hasRedactedPath(firstStep.urlTemplate)) {
        return {
          ok: false,
          reason: 'WORKFLOW_MANUAL_BARRIER',
          step: 1,
          completed: 0,
          barrier: 'REDACTED_NAVIGATION_URL',
          message: 'The recorded address contains a private path segment. Complete this step manually.'
        };
      }
      const hasFirstQueryParams = Array.isArray(firstStep.queryParams) && firstStep.queryParams.length > 0;
      if (firstStep.queryOrHashRedacted === true && !hasFirstQueryParams) {
        return {
          ok: false,
          reason: 'WORKFLOW_MANUAL_BARRIER',
          step: 1,
          completed: 0,
          barrier: 'REDACTED_QUERY_OR_HASH_URL',
          message: 'The recorded address relied on query or hash parameters that were omitted for privacy. Complete this step manually.'
        };
      }
      if (hasFirstQueryParams) {
        try {
          assembleSafeQueryUrl(firstStep, values, { env, checkPolicy: false });
        } catch (err) {
          const code = /^[A-Z][A-Z0-9_]+/.exec(String(err?.message ?? ''))?.[0] || 'WORKFLOW_QUERY_PARAM_INVALID';
          return {
            ok: false,
            reason: 'WORKFLOW_MANUAL_BARRIER',
            step: 1,
            completed: 0,
            barrier: 'INVALID_QUERY_PARAM',
            detail: code,
            message: 'Safe query parameter validation failed; complete this navigation manually.'
          };
        }
      }
    } else if (firstStep.type !== 'wait_for') {
      const firstExpectedOrigin = firstStep.origin || lastOrigin || data.target?.origin || '';
      if (isPersonalExtension && firstExpectedOrigin !== personalAllowedOrigin) {
        throw Error('WCU_POLICY_DENIED: step target origin is outside the approved personal browser workflow origin.');
      }
      const firstExpectedRoute = firstStep.expectedRoute || lastRoute || data.target?.route || '';
      const firstQueryRedacted = firstStep.queryOrHashRedacted === true || (!firstStep.expectedRoute && lastRouteQueryOrHashRedacted);
      const preflightDrift = await checkDrift(firstExpectedOrigin, firstExpectedRoute, 0, firstQueryRedacted, []);
      if (preflightDrift) return preflightDrift;
    }
    const { consumeValuesRef } = await loadWorkflowRefs();
    runtimeRawValues = await consumeValuesRef(input.valuesRef, {
      workflowName: data.name,
      workflowDigest: expectedDigest,
      ...(sessionId ? { sessionId } : {}),
      ...(taskId ? { taskId } : {}),
      env
    });
    values = bindWorkflowValues(stepsSnapshot, runtimeRawValues ?? {});
    pendingValuesRef = false;
  }

  for (const [index, step] of stepsSnapshot.entries()) {
    check();
    if (Date.now() >= deadline) {
      return { ok: false, reason: 'TEST_CASE_TIMEOUT', step: index + 1, completed };
    }

    const failed = (reason, extra = {}) => ({
      ok: false,
      reason,
      step: index + 1,
      completed,
      ...extra
    });

    if (step.type === 'manual_barrier') {
      return failed('WORKFLOW_MANUAL_BARRIER', {
        barrier: step.reason,
        message: 'Manual verification barrier encountered; complete manually before continuing.'
      });
    }

    if (step.type === 'navigate') {
      if (hasRedactedPath(step.urlTemplate)) {
        return failed('WORKFLOW_MANUAL_BARRIER', {
          barrier: 'REDACTED_NAVIGATION_URL',
          message: 'The recorded address contains a private path segment. Complete this step manually.'
        });
      }
      const hasQueryParams = Array.isArray(step.queryParams) && step.queryParams.length > 0;
      if (step.queryOrHashRedacted === true && !hasQueryParams) {
        return failed('WORKFLOW_MANUAL_BARRIER', {
          barrier: 'REDACTED_QUERY_OR_HASH_URL',
          message: 'The recorded address relied on query or hash parameters that were omitted for privacy. Complete this step manually.'
        });
      }
      let navUrl = step.urlTemplate;
      let navAllowedQueryKeys = [];
      if (hasQueryParams) {
        try {
          navUrl = assembleSafeQueryUrl(step, values, { env, checkPolicy: false });
          navAllowedQueryKeys = step.queryParams.map((spec) => String(spec?.name ?? '')).filter(Boolean);
        } catch (err) {
          const code = /^[A-Z][A-Z0-9_]+/.exec(String(err?.message ?? ''))?.[0] || 'WORKFLOW_QUERY_PARAM_INVALID';
          return failed('WORKFLOW_MANUAL_BARRIER', {
            barrier: 'INVALID_QUERY_PARAM',
            detail: code,
            message: 'Safe query parameter validation failed; complete this navigation manually.'
          });
        }
      }
      if (isPersonalExtension) {
        const navOrigin = originOfUrl(navUrl);
        if (!navOrigin || navOrigin !== personalAllowedOrigin || (step.origin && step.origin !== personalAllowedOrigin)) {
          throw Error('WCU_POLICY_DENIED: navigation target is outside the approved personal browser workflow origin.');
        }
        const { assertBrowserUrl } = await loadPolicy();
        assertBrowserUrl(navUrl, { env, approved: false, grants: approvalGrants });
        if (!Number.isInteger(activeDocVersion) || !currentTabOrigin) return failed('WORKFLOW_PAGE_DRIFT');
        const navDispatch = await extSend('DSH.workflowNavigate', {
          expectedDocVersion: activeDocVersion,
          expectedCurrentOrigin: currentTabOrigin,
          expectedTargetOrigin: personalAllowedOrigin,
          url: navUrl
        });
        if (!navDispatch?.ok) {
          if (navDispatch?.reason === 'navigation_failed') return failed('BROWSER_NAVIGATION_FAILED');
          return failed('WORKFLOW_PAGE_DRIFT');
        }
        // Allow top-level navigation to land on the expected route/new document generation.
        const settleUntil = Math.min(deadline, Date.now() + 5000);
        let extAfter = null;
        while (Date.now() <= settleUntil) {
          check();
          const now = await state();
          if (now?.closed || now?.dialog) return failed(now?.closed ? 'targetClosed' : 'TEST_CASE_TARGET_CHANGED');
          extAfter = await readExtensionTabState();
          const landedUrl = extAfter?.url || now?.url || '';
          const landedRoute = routeMatchesForReplay(landedUrl, step.urlTemplate, navAllowedQueryKeys);
          const docAdvanced = Number.isInteger(extAfter?.documentVersion) && extAfter.documentVersion !== activeDocVersion;
          if (extAfter && extAfter.origin === personalAllowedOrigin && Number.isInteger(extAfter.documentVersion) && (landedRoute || docAdvanced)) {
            if (landedRoute) break;
          }
          if (Date.now() >= settleUntil) break;
          await delay(50);
        }
        const postNavDrift = await checkDrift(step.origin, step.urlTemplate, index, false, navAllowedQueryKeys);
        if (postNavDrift) return postNavDrift;
        if (!extAfter || extAfter.origin !== personalAllowedOrigin || !Number.isInteger(extAfter.documentVersion)) {
          return failed('WORKFLOW_PAGE_DRIFT');
        }
        activeDocVersion = extAfter.documentVersion;
        currentTabOrigin = extAfter.origin;
        lastFocusedBackendNodeId = null;
        lastFocusedDocVersion = null;
        if (tab && typeof tab === 'object') {
          tab.documentVersion = extAfter.documentVersion;
          lane?.syncUserTabs?.();
        }
      } else {
        const { assertBrowserUrl } = await loadPolicy();
        assertBrowserUrl(navUrl, { env, approved: false, grants: approvalGrants });
        const res = await call('set_value', {
          elementId: `${tab.key}:address`,
          value: navUrl
        });
        if (res?.dialog || res?.tabClosed) return failed('TEST_CASE_TARGET_CHANGED');
        const postNavDrift = await checkDrift(step.origin, step.urlTemplate, index, false, navAllowedQueryKeys);
        if (postNavDrift) return postNavDrift;
      }
      lastOrigin = step.origin;
      lastRoute = step.urlTemplate;
      lastRouteQueryOrHashRedacted = false;
      lastAllowedQueryKeys = navAllowedQueryKeys;
      completed++;
      continue;
    }

    if (step.type === 'wait_for') {
      const expectedOrigin = step.origin || lastOrigin || data.target?.origin || '';
      const navigationOrigin = step.urlPrefix ? originOfUrl(step.urlPrefix) : '';
      if (isPersonalExtension && step.urlPrefix && navigationOrigin !== personalAllowedOrigin) {
        throw Error('WCU_POLICY_DENIED: wait_for target is outside the approved personal browser workflow origin.');
      }
      if (!step.urlPrefix) {
        const drift = await checkDrift(expectedOrigin, '', index);
        if (drift) return drift;
      }
      const waitBudget = Math.max(100, Math.min(step.timeoutMs ?? 5000, deadline - Date.now()));
      const waitUntil = Date.now() + waitBudget;
      let matched = false;
      while (Date.now() <= waitUntil) {
        check();
        if (step.urlPrefix) {
          const now = await state();
          if (now.closed || now.dialog) return failed(now.closed ? 'targetClosed' : 'TEST_CASE_TARGET_CHANGED');
          if (routeMatchesPrefix(now.url, step.urlPrefix)) {
            matched = true;
            try {
              const sanitizedNow = sanitizeUrlForWorkflow(now.url);
              lastOrigin = sanitizedNow.origin;
              lastRoute = sanitizedNow.urlTemplate;
              lastRouteQueryOrHashRedacted = Boolean(step.queryOrHashRedacted || sanitizedNow.queryOrHashRedacted);
            } catch {}
            break;
          }
          const currentOrigin = originOfUrl(now.url);
          if (expectedOrigin && currentOrigin !== expectedOrigin && currentOrigin !== navigationOrigin) {
            return failed('WORKFLOW_PAGE_DRIFT');
          }
        } else if (step.selector) {
          const target = await resolveWorkflowTarget(lane, tab, step);
          if (isPersonalExtension && target.documentChanged) {
            return failed('WORKFLOW_PAGE_DRIFT');
          }
          if (target.found) {
            if (isPersonalExtension && (!Number.isInteger(target.documentVersion) || target.documentVersion !== activeDocVersion)) {
              return failed('WORKFLOW_PAGE_DRIFT');
            }
            matched = true;
            break;
          }
        }
        if (Date.now() >= waitUntil) break;
        await delay(150);
      }
      if (!matched) return failed('WORKFLOW_WAIT_TIMEOUT');
      if (isPersonalExtension) {
        const extAfter = await readExtensionTabState();
        if (!extAfter || extAfter.origin !== personalAllowedOrigin || !Number.isInteger(extAfter.documentVersion)) {
          return failed('WORKFLOW_PAGE_DRIFT');
        }
        if (step.urlPrefix) {
          activeDocVersion = extAfter.documentVersion;
          currentTabOrigin = extAfter.origin;
          lastFocusedBackendNodeId = null;
          lastFocusedDocVersion = null;
        } else if (extAfter.documentVersion !== activeDocVersion) {
          // Plain selector waits do not record an expected document transition;
          // reject any unexpected same-URL reload/replacement.
          return failed('WORKFLOW_PAGE_DRIFT');
        }
      }
      completed++;
      continue;
    }

    const expectedOrigin = step.origin || lastOrigin || data.target?.origin || '';
    if (isPersonalExtension && expectedOrigin !== personalAllowedOrigin) {
      throw Error('WCU_POLICY_DENIED: step target origin is outside the approved personal browser workflow origin.');
    }
    const expectedRoute = step.expectedRoute || lastRoute || data.target?.route || '';
    const expectedQueryOrHashRedacted = step.queryOrHashRedacted === true || (!step.expectedRoute && lastRouteQueryOrHashRedacted);
    const stepAllowedQueryKeys = (!step.expectedRoute || step.expectedRoute === lastRoute) ? lastAllowedQueryKeys : [];
    const drift = await checkDrift(expectedOrigin, expectedRoute, index, expectedQueryOrHashRedacted, stepAllowedQueryKeys);
    if (drift) return drift;

    if (step.type === 'keypress') {
      if (step.risky) consumeRiskyStep(index);
      if (isPersonalExtension) {
        if (!Number.isInteger(activeDocVersion)) return failed('WORKFLOW_PAGE_DRIFT');
        let expectedBackendNodeId = null;
        if (step.selector) {
          const { resolved: target, abort } = await resolveWorkflowTargetWithHydration({
            lane,
            tab,
            step,
            deadline,
            check,
            state,
            checkConnection: () => checkLiveConnection(index),
            expectedOrigin
          });
          if (abort) return abort.ok === false ? abort : failed(abort.reason);
          if (!target.found) {
            if (target.documentChanged) return failed('WORKFLOW_PAGE_DRIFT');
            return failed('WORKFLOW_TARGET_NOT_FOUND', {
              ...(target.ambiguous ? { ambiguous: target.count } : {}),
              ...(target.conflicting ? { conflicting: true, distinctMatches: target.distinctMatches } : {})
            });
          }
          if (!Number.isInteger(target.documentVersion) || target.documentVersion !== activeDocVersion) {
            return failed('WORKFLOW_PAGE_DRIFT');
          }
          expectedBackendNodeId = target.backendNodeId;
        } else if (Number.isInteger(lastFocusedBackendNodeId) && lastFocusedDocVersion === activeDocVersion) {
          expectedBackendNodeId = lastFocusedBackendNodeId;
        } else {
          return failed('WORKFLOW_MANUAL_BARRIER', {
            barrier: 'UNVERIFIED_KEYPRESS_TARGET',
            detail: 'missing_expected_focus_target',
            message: 'Enter keypress target could not be verified on this page; complete manually.'
          });
        }
        const dispatch = await extSend('DSH.workflowKeypress', {
          expectedDocVersion: activeDocVersion,
          expectedOrigin: personalAllowedOrigin,
          key: step.key,
          expectedBackendNodeId,
          allowRisky: step.risky === true
        });
        if (!dispatch?.ok) {
          if (dispatch?.reason === 'document_changed' || dispatch?.reason === 'origin_mismatch') {
            return failed('WORKFLOW_PAGE_DRIFT');
          }
          if (dispatch?.reason === 'target_missing') return failed('WORKFLOW_TARGET_NOT_FOUND');
          return failed('WORKFLOW_MANUAL_BARRIER', {
            barrier: 'UNVERIFIED_KEYPRESS_TARGET',
            detail: typeof dispatch?.reason === 'string' ? dispatch.reason : 'unverified_focus',
            message: 'Focused control did not match the expected step target; complete manually.'
          });
        }
      } else {
        const res = await call('keypress', { browserTab: tab.key, keys: [step.key] });
        if (res?.dialog || res?.tabClosed) return failed('TEST_CASE_TARGET_CHANGED');
        if (isUnconfirmedWriteResult(res, { requireConfirmedOutcome: shouldRequireConfirmedOutcome(step) })) {
          return failed('WORKFLOW_STEP_UNCONFIRMED', unconfirmedStepMeta(res));
        }
      }
      completed++;
      continue;
    }

    // click or set_value
    const connErr = checkLiveConnection(index);
    if (connErr) return connErr;
    let resolved;
    if (step.type === 'click' && step.targetTextParam && typeof step.targetTextParam === 'object') {
      const targetTextVal = values[step.targetTextParam.paramKey];
      const scopeSelector = typeof step.targetTextParam.scopeSelector === 'string'
        ? step.targetTextParam.scopeSelector.trim()
        : '';
      const targetRole = step.targetTextParam.role || undefined;
      const textQuery = typeof targetTextVal === 'string' ? targetTextVal : '';
      let textCandidates = [];
      if (effectiveLocateFn) {
        const located = await effectiveLocateFn({
          text: textQuery,
          ...(targetRole ? { role: targetRole } : {}),
          ...(scopeSelector ? { scopeSelector } : {}),
          locator: {
            text: textQuery,
            ...(targetRole ? { controlType: targetRole, role: targetRole } : {}),
            ...(scopeSelector ? { scopeSelector } : {})
          }
        });
        const rawMatches = (Array.isArray(located?.matches) ? located.matches : []).map((m) => ({
          ...m,
          text: typeof m?.text === 'string' ? m.text : (typeof m?.name === 'string' ? m.name : '')
        }));
        if (scopeSelector) {
          const scoped = [];
          for (const m of rawMatches) {
            if (m.inScope === false) continue;
            if (typeof m.scopeSelector === 'string' && m.scopeSelector.trim() && m.scopeSelector.trim() !== scopeSelector) {
              continue;
            }
            if (m.inScope !== true && typeof m.backendNodeId === 'number') {
              const cdpInScope = await isNodeInScopeSelector(lane, tab, m.backendNodeId, scopeSelector);
              if (cdpInScope === false) continue;
            }
            scoped.push(m);
          }
          textCandidates = scoped;
        } else {
          textCandidates = rawMatches;
        }
      }
      let validated;
      try {
        validated = validateTargetTextParam(step, values, textCandidates);
      } catch (err) {
        const code = /^[A-Z][A-Z0-9_]+/.exec(String(err?.message ?? ''))?.[0] || 'WORKFLOW_TARGET_TEXT_INVALID';
        return failed('WORKFLOW_HANDOFF_REQUIRED', {
          detail: code,
          handoff: {
            reason: code,
            stepIndex: index,
            workflowName: data.name,
            workflowDigest: expectedDigest,
            stepType: step.type,
            message: 'Dynamic target text failed validation; complete this click manually.'
          }
        });
      }
      if (!validated.matched || validated.matchCount !== 1) {
        const reason = validated.matchCount > 1 ? 'target_text_ambiguous' : 'target_text_not_found';
        return failed('WORKFLOW_HANDOFF_REQUIRED', {
          detail: reason,
          handoff: {
            reason,
            stepIndex: index,
            workflowName: data.name,
            workflowDigest: expectedDigest,
            stepType: step.type,
            message: 'Dynamic target text could not be uniquely resolved; complete this click manually.'
          }
        });
      }
      resolved = {
        found: true,
        backendNodeId: validated.matched.backendNodeId,
        ...(validated.matched.documentVersion !== undefined
          ? { documentVersion: validated.matched.documentVersion }
          : (activeDocVersion !== undefined ? { documentVersion: activeDocVersion } : {}))
      };
    } else {
      const { resolved: hydratedTarget, abort } = await resolveWorkflowTargetWithHydration({
        lane,
        tab,
        step,
        deadline,
        check,
        state,
        checkConnection: () => checkLiveConnection(index),
        expectedOrigin
      });
      if (abort) return abort.ok === false ? abort : failed(abort.reason);
      resolved = hydratedTarget;
    }
    if (!resolved.found) {
      if (resolved.documentChanged) return failed('WORKFLOW_PAGE_DRIFT');
      if (resolved.conflicting) {
        return failed('WORKFLOW_TARGET_NOT_FOUND', {
          conflicting: true,
          distinctMatches: resolved.distinctMatches
        });
      }
      if (resolved.ambiguous) {
        return failed('WORKFLOW_TARGET_NOT_FOUND', {
          ambiguous: resolved.count
        });
      }
      if (selfHealEnabled) {
        const liveStateNow = await state().catch(() => null);
        const liveTabOrigin = currentTabOrigin || originOfUrl(liveStateNow?.url) || expectedOrigin;
        const healResult = await attemptReadOnlySelfHeal({
          step,
          locateFn: effectiveLocateFn,
          tabOrigin: liveTabOrigin,
          healBudget,
          healedSoFar,
          workflowName: data.name,
          workflowDigest: expectedDigest,
          stepIndex: index,
          expectedDocVersion: activeDocVersion,
          inspectRiskFn: async (target) => {
            if (classifyStepSafety(step) !== 'readonly_nav') return { risky: true, reason: 'write_step_heal_forbidden' };
            return inspectLiveClickRisk(lane, tab, target.backendNodeId, target.documentVersion);
          },
          suggestSelectorFn: async (target) => suggestSelectorForLiveNode(lane, tab, target, step)
        });
        if (healResult.healed === true && healResult.target) {
          healedSoFar++;
          healedSteps.push(index + 1);
          await appendDriftLog(folder(env), healResult.driftEntry).catch(() => {});
          resolved = {
            found: true,
            backendNodeId: healResult.target.backendNodeId,
            healed: true,
            ...(healResult.target.documentVersion !== undefined
              ? { documentVersion: healResult.target.documentVersion }
              : (activeDocVersion !== undefined ? { documentVersion: activeDocVersion } : {}))
          };
        } else {
          return failed('WORKFLOW_HANDOFF_REQUIRED', {
            detail: healResult.reason,
            handoff: healResult.handoff,
            ...(healedSteps.length ? { healedSteps } : {})
          });
        }
      } else {
        return failed('WORKFLOW_TARGET_NOT_FOUND', {
          ...(resolved.ambiguous ? { ambiguous: resolved.count } : {})
        });
      }
    }
    if (isPersonalExtension) {
      if (!Number.isInteger(resolved.documentVersion) || !Number.isInteger(activeDocVersion) || resolved.documentVersion !== activeDocVersion) {
        return failed('WORKFLOW_PAGE_DRIFT');
      }
    }
    let nodeRef = resolved.backendNodeId;
    if (typeof nodeRef === 'number' && typeof lane.frames?.node === 'function') {
      const targetFrameId = resolved.frameId || tab.mainFrameId;
      if (!tab.frames?.get(targetFrameId) && typeof lane.frames?.refresh === 'function') {
        await lane.frames.refresh(tab).catch(() => {});
      }
      const frame = tab.frames?.get(targetFrameId) || tab.frames?.get(tab.mainFrameId);
      if (frame) nodeRef = lane.frames.node(frame, nodeRef);
    }
    const elementId = typeof lane.idFor === 'function' ? lane.idFor(tab, nodeRef) : `${tab.key}:${resolved.backendNodeId}`;

    if (step.type === 'click') {
      if (step.risky) {
        consumeRiskyStep(index);
      } else {
        // Always inspect live DOM on any non-risky click (never skip by aria-label/name/textHint).
        // Stop cleanly with WORKFLOW_MANUAL_BARRIER instead of an un-approvable approval loop.
        const liveClick = await inspectLiveClickRisk(lane, tab, resolved.backendNodeId, resolved.documentVersion);
        if (liveClick.reason === 'document_changed') return failed('WORKFLOW_PAGE_DRIFT');
        if (liveClick.risky) {
          return failed('WORKFLOW_MANUAL_BARRIER', {
            barrier: 'UNAPPROVED_RISKY_CLICK',
            ...(liveClick.reason ? { detail: liveClick.reason } : {}),
            message: 'Click target requires user confirmation or manual action.'
          });
        }
      }
      const latestDrift = await checkDrift(expectedOrigin, expectedRoute, index, expectedQueryOrHashRedacted, stepAllowedQueryKeys);
      if (latestDrift) return latestDrift;
      if (isPersonalExtension) {
        const dispatch = await extSend('DSH.workflowClick', {
          backendNodeId: resolved.backendNodeId,
          expectedDocVersion: resolved.documentVersion,
          expectedOrigin: personalAllowedOrigin,
          clickCount: step.clickCount === 2 ? 2 : 1,
          allowRisky: step.risky === true
        });
        if (!dispatch?.ok) {
          if (dispatch?.reason === 'unapproved_risky_click') {
            return failed('WORKFLOW_MANUAL_BARRIER', {
              barrier: 'UNAPPROVED_RISKY_CLICK',
              detail: dispatch.reason,
              message: 'Click target requires user confirmation or manual action.'
            });
          }
          if (['target_covered', 'target_not_visible', 'target_disabled', 'frame_mismatch', 'hit_test_failed'].includes(dispatch?.reason)) {
            return failed('WORKFLOW_MANUAL_BARRIER', {
              barrier: 'CLICK_TARGET_OCCLUDED',
              detail: dispatch.reason,
              message: 'Click target is obscured, outside the viewport, disabled, or in a different frame; complete manually.'
            });
          }
          if (dispatch?.reason === 'target_missing') return failed('WORKFLOW_TARGET_NOT_FOUND');
          return failed('WORKFLOW_PAGE_DRIFT');
        }
        if (dispatch.documentVersion === activeDocVersion) {
          lastFocusedBackendNodeId = resolved.backendNodeId;
          lastFocusedDocVersion = activeDocVersion;
        } else {
          lastFocusedBackendNodeId = null;
          lastFocusedDocVersion = null;
        }
      } else {
        const res = await call(step.clickCount === 2 ? 'double_click' : 'click', { elementId });
        if (res?.dialog || res?.tabClosed) return failed('TEST_CASE_TARGET_CHANGED');
        if (isUnconfirmedWriteResult(res, { requireConfirmedOutcome: shouldRequireConfirmedOutcome(step) })) {
          return failed('WORKFLOW_STEP_UNCONFIRMED', unconfirmedStepMeta(res));
        }
      }
      completed++;
      continue;
    }

    if (step.type === 'set_value') {
      const liveCheck = step.sensitive
        ? { sensitive: true, reason: 'recorded_sensitive' }
        : await inspectLiveInputSensitivity(lane, tab, resolved.backendNodeId, resolved.documentVersion);
      if (liveCheck.reason === 'document_changed') return failed('WORKFLOW_PAGE_DRIFT');
      if (liveCheck?.sensitive) {
        return failed('WORKFLOW_MANUAL_BARRIER', {
          barrier: 'SENSITIVE_INPUT',
          ...(liveCheck.reason ? { detail: liveCheck.reason } : {}),
          inputKey: step.inputKey,
          message: 'Sensitive or unverified input requires manual entry during replay.'
        });
      }
      if (!Object.hasOwn(values, step.inputKey) || typeof values[step.inputKey] !== 'string') {
        return failed('WORKFLOW_VALUE_MISSING', {
          inputKey: step.inputKey,
          message: `Missing runtime value for "${step.inputKey}".`
        });
      }
      // Never leak runtime values or verifyValue into logs or responses.
      const latestDrift = await checkDrift(expectedOrigin, expectedRoute, index, expectedQueryOrHashRedacted, stepAllowedQueryKeys);
      if (latestDrift) return latestDrift;
      if (isPersonalExtension) {
        const dispatch = await extSend('DSH.workflowSetValue', {
          backendNodeId: resolved.backendNodeId,
          expectedDocVersion: resolved.documentVersion,
          expectedOrigin: personalAllowedOrigin,
          value: values[step.inputKey]
        });
        if (!dispatch?.ok) {
          if (dispatch?.reason === 'sensitive_input') {
            return failed('WORKFLOW_MANUAL_BARRIER', {
              barrier: 'SENSITIVE_INPUT',
              detail: 'live_sensitive_field',
              inputKey: step.inputKey,
              message: 'Sensitive or unverified input requires manual entry during replay.'
            });
          }
          if (dispatch?.reason === 'option_ambiguous') {
            return failed('WORKFLOW_MANUAL_BARRIER', {
              barrier: 'OPTION_AMBIGUOUS', detail: dispatch.reason, inputKey: step.inputKey,
              message: 'Several options match. Choose the intended option manually.'
            });
          }
          if (['unsupported_control', 'control_readonly', 'control_disabled', 'option_not_found', 'option_disabled'].includes(dispatch?.reason)) {
            return failed('WORKFLOW_MANUAL_BARRIER', {
              barrier: 'UNSUPPORTED_OR_LOCKED_CONTROL',
              detail: dispatch.reason,
              inputKey: step.inputKey,
              message: 'Control is read-only, disabled, or unsupported for automated replay; complete manually.'
            });
          }
          if (dispatch?.reason === 'target_missing') return failed('WORKFLOW_TARGET_NOT_FOUND');
          if (['set_value_exception', 'set_value_failed', 'value_rejected', 'setter_unavailable'].includes(dispatch?.reason)) {
            return failed('WORKFLOW_SET_VALUE_FAILED', { detail: dispatch.reason });
          }
          return failed('WORKFLOW_PAGE_DRIFT');
        }
        lastFocusedBackendNodeId = resolved.backendNodeId;
        lastFocusedDocVersion = activeDocVersion;
      } else {
        let res;
        try {
          res = await call('set_value', { elementId, value: values[step.inputKey] });
        } catch (err) {
          const code = /^[A-Z][A-Z0-9_]+/.exec(String(err?.message ?? ''))?.[0] || 'TEST_CASE_STEP_FAILED';
          if (code === 'WCU_APPROVAL_REQUIRED' || code === 'WCU_POLICY_DENIED' || code === 'COMPUTER_USE_CANCELLED') {
            throw new Error(`${code}: browser workflow execution aborted.`);
          }
          return failed(code);
        }
        if (res && Object.hasOwn(res, 'verifyValue')) delete res.verifyValue;
        if (res?.dialog || res?.tabClosed) return failed('TEST_CASE_TARGET_CHANGED');
        if (isUnconfirmedWriteResult(res, { requireConfirmedOutcome: true })) {
          return failed('WORKFLOW_STEP_UNCONFIRMED', unconfirmedStepMeta(res));
        }
      }
      completed++;
      continue;
    }
  }

  return {
    ok: true,
    name: data.name,
    version: 2,
    completed,
    stepCount: stepsSnapshot.length,
    ...(healedSteps.length ? { healedSteps } : {}),
    verification: 'observed'
  };
}

function unpackWorkflowExecutionArgs(arg1, arg2, arg3) {
  if (arg1 && typeof arg1 === 'object' && (arg1.version === 2 || Array.isArray(arg1.steps))) {
    const workflow = arg1;
    const options = arg2 && typeof arg2 === 'object' ? arg2 : {};
    const input = options.input && typeof options.input === 'object'
      ? options.input
      : {
          operation: 'run',
          name: workflow.name,
          ...(options.valuesRef !== undefined ? { valuesRef: options.valuesRef } : {})
        };
    return { input, workflow, options };
  }
  return {
    input: arg1 && typeof arg1 === 'object' ? arg1 : {},
    workflow: arg2,
    options: arg3 && typeof arg3 === 'object' ? arg3 : {}
  };
}

function extractRuntimeArtifactIdLocal(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (ARTIFACT_ID_RE.test(s)) return s;
  const m = ARTIFACT_REF_RE.exec(s);
  return m ? m[1] : '';
}

function extractExtFromBasename(name) {
  const base = path.win32.basename(String(name ?? '').trim());
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot).toLowerCase();
}

function normalizeDesktopStepBundle(step) {
  if (step?.uiaBundle?.surface === 'desktop' && step.uiaBundle?.signals && Array.isArray(step.uiaBundle?.entries)) {
    return step.uiaBundle;
  }
  return buildUiaSelectorBundle({
    windowSpec: step?.windowSpec,
    processName: step?.processName ?? step?.appKey,
    automationId: step?.automationId,
    controlType: step?.controlType ?? step?.role,
    name: step?.name ?? step?.textHint ?? step?.labelHint,
    className: step?.className,
    ancestorSig: step?.ancestorSig,
    patterns: step?.patterns,
    normalizedRect: step?.normalizedRect
  });
}

function shouldRequireConfirmedOutcome(step) {
  if (!step || typeof step !== 'object') return false;
  if (step.type === 'set_value' || step.type === 'desktop_set_value' || step.type === 'desktop_launch') {
    return true;
  }
  if (step.risky === true || step.isSubmit === true || step.mutatesState === true) {
    return true;
  }
  if (step.type === 'keypress' || step.type === 'desktop_keypress') {
    const k = String(step.key ?? '').trim().toLowerCase();
    if (k === 'enter' || k === 'ctrl+s' || k === 'ctrl+enter' || k === 'alt+f4') {
      return true;
    }
  }
  return false;
}

const DESKTOP_KEY_MODIFIER_MAP = Object.freeze({
  ctrl: 'ctrl',
  control: 'ctrl',
  alt: 'alt',
  option: 'alt',
  shift: 'shift'
});

export function normalizeDesktopKeyChord(rawKey) {
  const raw = String(rawKey ?? '').trim();
  if (!raw) return { key: '', modifiers: [], keys: [], rawKey: '' };
  const parts = raw.split(/\s*\+\s*/).map((p) => p.trim()).filter(Boolean);
  const modifiers = [];
  let mainKey = '';
  for (const part of parts) {
    const low = part.toLowerCase();
    if (Object.hasOwn(DESKTOP_KEY_MODIFIER_MAP, low)) {
      const normMod = DESKTOP_KEY_MODIFIER_MAP[low];
      if (!modifiers.includes(normMod)) modifiers.push(normMod);
    } else {
      mainKey = part.length === 1 ? part.toLowerCase() : part;
    }
  }
  if (!mainKey) {
    return { key: raw, modifiers: [], keys: [raw], rawKey: raw };
  }
  return {
    key: mainKey,
    modifiers,
    keys: [...modifiers, mainKey],
    rawKey: raw
  };
}

function isUnconfirmedWriteResult(res, { requireConfirmedOutcome = true, allowSentDesktopAction = false } = {}) {
  if (!res || typeof res !== 'object') return false;
  if (res.verified === false) return true;
  if (res.verification === 'unconfirmed' || res.verification === 'pending' || res.verification === 'rejected') {
    return true;
  }
  const outcome = res.v7?.outcome;
  if (outcome === 'rejected' || outcome === 'pending') return true;
  if (requireConfirmedOutcome && outcome === 'unconfirmed') {
    // Browser local text-field fills verify DOM readback (`verification: 'observed'`) while
    // keeping `v7.outcome: 'unconfirmed', reason: 'local_value_observed'` until form submit.
    if (res.verification === 'observed' && res.v7?.reason === 'local_value_observed') {
      return false;
    }
    // Browser clicks/keypresses that dispatched cleanly and produced an observed DOM/network
    // effect honestly report `verification: 'sent', v7.outcome: 'unconfirmed',
    // reason: 'no_business_confirmation'` without fabricating business-level confirmation.
    // Still fail closed on `no_observed_effect`, `transition_mismatch`, `hit: 'fail'`, etc.
    if (
      res.verification === 'sent' &&
      res.v7?.dispatch === 'sent' &&
      res.v7?.reason === 'no_business_confirmation' &&
      res.v7?.checks?.hit !== 'fail' &&
      res.noObservedEffect !== true
    ) {
      return false;
    }
    // Desktop clicks/keypresses (e.g. UIA InvokePattern on WinForms/Win32 buttons) that
    // dispatched cleanly without altering the button's own title/toggle honestly report
    // `verification: 'sent', v7.dispatch: 'sent', v7.outcome: 'unconfirmed',
    // v7.reason: 'unconfirmed_desktop_write'` (mirroring browser `no_business_confirmation`).
    // Still fail closed on `desktop_set_value`, `verified: false`, `verification: 'unconfirmed'`,
    // `noVisibleEffect: true`, `no_visible_effect`, `desktop_action_unconfirmed`, etc.
    if (
      allowSentDesktopAction &&
      res.verification === 'sent' &&
      res.v7?.dispatch === 'sent' &&
      res.v7?.reason === 'unconfirmed_desktop_write' &&
      res.v7?.noVisibleEffect !== true &&
      res.noVisibleEffect !== true &&
      res.noObservedEffect !== true
    ) {
      return false;
    }
    return true;
  }
  return false;
}

function unconfirmedStepMeta(res) {
  const verification =
    (typeof res?.verification === 'string' && res.verification) ||
    (typeof res?.v7?.outcome === 'string' && res.v7.outcome) ||
    'unconfirmed';
  return {
    verified: false,
    verification,
    ...(res?.v7 && typeof res.v7 === 'object' ? { v7: res.v7 } : {}),
    ...(typeof res?.reason === 'string' && res.reason ? { detail: res.reason } : {})
  };
}

export function extractDesktopCandidatesFromTree(treePayload, { fallbackProcessName = '' } = {}) {
  const rootTree = treePayload?.tree;
  const winObs = treePayload?.windowObservation ?? {};
  if (!rootTree || typeof rootTree !== 'object') {
    return { windowContext: null, candidates: [] };
  }
  const rawProc = String(
    rootTree.processName ||
    winObs.processName ||
    winObs.application ||
    treePayload?.window?.processName ||
    treePayload?.window?.application ||
    fallbackProcessName ||
    ''
  ).trim();
  const processName = path.basename(rawProc).toLowerCase().replace(/\.exe$/i, '');
  const windowClass = String(rootTree.className ?? winObs.className ?? treePayload?.window?.className ?? '').trim();
  const windowTitle = String(rootTree.name ?? winObs.title ?? treePayload?.window?.title ?? '').trim();
  const appVersion = String(rootTree.appVersion ?? winObs.appVersion ?? '').trim() || undefined;
  const rootBox = rootTree.boundingBox && typeof rootTree.boundingBox === 'object' ? rootTree.boundingBox : null;
  const rootW = Number(rootBox?.width) > 0 ? Number(rootBox.width) : 0;
  const rootH = Number(rootBox?.height) > 0 ? Number(rootBox.height) : 0;
  const rootX = Number(rootBox?.x) || 0;
  const rootY = Number(rootBox?.y) || 0;

  const candidates = [];
  const visit = (node, ancestors) => {
    if (!node || typeof node !== 'object') return;
    if (node !== rootTree && node.id && node.controlType) {
      let normalizedRect;
      if (rootW > 0 && rootH > 0 && node.boundingBox && typeof node.boundingBox === 'object') {
        const bx = Number(node.boundingBox.x);
        const by = Number(node.boundingBox.y);
        const bw = Number(node.boundingBox.width);
        const bh = Number(node.boundingBox.height);
        if ([bx, by, bw, bh].every(Number.isFinite) && bw > 0 && bh > 0) {
          normalizedRect = [
            Math.max(0, Math.min(1, (bx - rootX) / rootW)),
            Math.max(0, Math.min(1, (by - rootY) / rootH)),
            Math.max(0.001, Math.min(1, bw / rootW)),
            Math.max(0.001, Math.min(1, bh / rootH))
          ];
        }
      }
      candidates.push({
        id: String(node.id),
        elementId: String(node.id),
        runtimeId: node.runtimeId ?? String(node.id),
        processName,
        windowClass,
        windowTitle,
        controlType: String(node.controlType ?? '').trim(),
        automationId: String(node.automationId ?? '').trim(),
        name: String(node.name ?? '').trim(),
        className: String(node.className ?? '').trim(),
        ancestorSig: ancestors.slice(-3),
        patterns: Array.isArray(node.patterns) ? node.patterns : [],
        isEnabled: node.isEnabled !== false && node.disabled !== true,
        isOffscreen: node.isOffscreen === true || node.offscreen === true,
        isPassword: node.isPassword === true,
        ...(normalizedRect ? { normalizedRect } : {})
      });
    }
    const nextAncestors = [
      ...ancestors,
      {
        controlType: String(node.controlType ?? '').trim(),
        ...(node.automationId ? { automationId: String(node.automationId).trim() } : {}),
        ...(node.name ? { name: String(node.name).trim() } : {}),
        ...(node.className ? { className: String(node.className).trim() } : {})
      }
    ];
    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child, nextAncestors);
    }
  };
  visit(rootTree, []);
  return {
    windowContext: {
      processName,
      windowClass,
      windowTitle,
      ...(appVersion ? { appVersion } : {})
    },
    candidates
  };
}

export function resolvePrimaryDesktopCandidate(uiaBundle, primaryEntry, candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (!list.length || !uiaBundle) {
    return { found: false, missed: true, healCandidates: list };
  }
  const matched = primaryEntry
    ? list.filter(
        (cand) =>
          Boolean(cand?.elementId || cand?.id) &&
          candidateMatchesPrimaryUiaEntry(primaryEntry, cand) &&
          matchUiaCandidate(uiaBundle, cand).matched
      )
    : list.filter((cand) => Boolean(cand?.elementId || cand?.id) && matchUiaCandidate(uiaBundle, cand).matched);
  if (matched.length === 1) {
    return { found: true, target: matched[0] };
  }
  return {
    found: false,
    missed: true,
    ...(matched.length > 1 ? { ambiguous: matched.length } : {}),
    healCandidates: list
  };
}

function candidateMatchesPrimaryUiaEntry(entry, cand) {
  const q = entry?.query;
  if (!q || typeof q !== 'object' || !cand || typeof cand !== 'object') return false;
  if (entry.strategy === 'uia_pattern_ordinal' || entry.strategy === 'uia_class_type') return false;
  const candCt = String(cand.controlType ?? cand.role ?? '').trim().toLowerCase();
  if (q.controlType && (!candCt || q.controlType.toLowerCase() !== candCt)) return false;
  if (q.automationId && String(cand.automationId ?? '').trim() !== q.automationId) return false;
  if (q.name) {
    const cleanName = String(cand.name ?? cand.text ?? '')
      .replace(/\s*\((?:&[A-Za-z0-9]|[A-Za-z])\)\s*$/, '')
      .replace(/\s+/gu, ' ')
      .trim();
    if (cleanName !== q.name) return false;
  }
  if (q.ancestor) {
    const ancs = Array.isArray(cand.ancestorSig) ? cand.ancestorSig : (Array.isArray(cand.ancestors) ? cand.ancestors : []);
    const matchedAnc = ancs.some((a) => {
      if (!a || typeof a !== 'object') return false;
      if (q.ancestor.controlType && a.controlType && q.ancestor.controlType.toLowerCase() !== String(a.controlType).toLowerCase()) return false;
      if (q.ancestor.automationId && String(a.automationId ?? '') !== q.ancestor.automationId) return false;
      if (q.ancestor.name && String(a.name ?? '').trim() !== q.ancestor.name) return false;
      return true;
    });
    if (!matchedAnc) return false;
  }
  return true;
}

async function runParameterizedV2Workflow(input, workflow, options, { allowedKinds }) {
  if (!workflow || workflow.version !== 2 || !allowedKinds.has(workflow.kind)) {
    invalid('Unsupported v2 workflow kind.');
  }
  if (workflow.disabled === true) {
    throw Error('WORKFLOW_DISABLED: this saved workflow is disabled in Settings; re-enable it before running.');
  }
  if (input?.values !== undefined || input?.valuesPath !== undefined) {
    invalid('v2 workflows do not accept model-supplied inline values or file paths; supply a trusted valuesRef.');
  }
  const expectedDigest = computeWorkflowDigest(workflow);
  if (workflow.digest && workflow.digest !== expectedDigest) {
    invalid('Saved workflow integrity digest mismatch.');
  }
  validateV2Steps(workflow.steps);

  const env = options.env ?? process.env;
  const check = typeof options.check === 'function' ? options.check : () => {};
  const allowed = typeof options.allowed === 'function' ? options.allowed : () => true;
  const deadline = Number.isFinite(options.deadline) ? options.deadline : Date.now() + 120_000;
  const approvalGrants = options.approvalGrants;
  const policyApproved = options.policyApproved === true;
  const sessionId = options.sessionId;
  const taskId = options.taskId;
  const artifactBridge = options.artifactBridge ?? null;
  const verifyArtifactRef = typeof options.verifyArtifactRef === 'function' ? options.verifyArtifactRef : null;
  const waitForArtifact = typeof options.waitForArtifact === 'function'
    ? options.waitForArtifact
    : (typeof options.onWaitArtifact === 'function' ? options.onWaitArtifact : null);
  const {
    DEFAULT_HEAL_BUDGET = DEFAULT_HEAL_BUDGET_FALLBACK,
    appendDriftLog,
    assembleSafeQueryUrl,
    attemptReadOnlySelfHeal,
    classifyStepSafety,
    evaluateUiaHealing,
    isLiveDesktopTargetRisky,
    routeMatchesForReplay
  } = await loadWorkflowHealing();
  const healBudget = Number.isInteger(options.healBudget) ? options.healBudget : DEFAULT_HEAL_BUDGET;

  const stepsSnapshot = Object.freeze(structuredClone(workflow.steps));
  const riskyIndices = [];
  for (let i = 0; i < stepsSnapshot.length; i++) {
    if (stepsSnapshot[i]?.risky === true) riskyIndices.push(i);
  }
  const hasRisky = Boolean(workflow.risky === true || workflow.hasRiskySteps || riskyIndices.length > 0);
  const approvedSteps = approvalGrants?.workflowSteps?.get?.(workflow.name);
  const digestMatchesGrant =
    typeof workflow.digest === 'string' &&
    workflow.digest === expectedDigest &&
    approvalGrants?.workflowDigests?.get?.(workflow.name) === expectedDigest;
  const grantSatisfied =
    digestMatchesGrant &&
    (approvedSteps instanceof Set
      ? riskyIndices.every((idx) => approvedSteps.has(idx))
      : riskyIndices.length === 0 &&
        (policyApproved ||
          approvalGrants?.workflows?.has?.(workflow.name) === true ||
          approvalGrants?.workflowRuns?.has?.(JSON.stringify({ name: workflow.name, operation: 'run' })) === true));
  const policySatisfied = !approvalGrants && policyApproved;
  if (hasRisky && !grantSatisfied && !policySatisfied) {
    throw Error('WCU_APPROVAL_REQUIRED: executing this workflow requires signed approval matching workflow digest and risky steps.');
  }

  const consumedRiskySteps = new Set();
  const consumeRiskyStep = (stepIndex) => {
    if (policySatisfied) {
      consumedRiskySteps.add(stepIndex);
      return;
    }
    if (!digestMatchesGrant || !(approvedSteps instanceof Set) || !approvedSteps.has(stepIndex) || consumedRiskySteps.has(stepIndex)) {
      throw Error(`WCU_APPROVAL_REQUIRED: step ${stepIndex + 1} is not covered by signed workflow approval.`);
    }
    consumedRiskySteps.add(stepIndex);
  };

  for (const step of stepsSnapshot) {
    for (const tool of requiredV2Tools(step)) {
      if (!allowed(tool)) throw Error('TOOL_DISABLED_IN_SETTINGS: ' + tool);
    }
  }

  // Preflight valuesRef without consuming on immediate manual barrier.
  let runtimeRawValues = options.resolvedValues;
  let pendingValuesRef = false;
  const effectiveValuesRef = input?.valuesRef ?? options.valuesRef;
  if (runtimeRawValues === undefined && effectiveValuesRef !== undefined) {
    const { peekValuesRef } = await loadWorkflowRefs();
    runtimeRawValues = peekValuesRef(effectiveValuesRef, {
      workflowName: workflow.name,
      workflowDigest: expectedDigest,
      ...(sessionId ? { sessionId } : {}),
      ...(taskId ? { taskId } : {}),
      env
    });
    pendingValuesRef = true;
  }
  let values = bindWorkflowValues(stepsSnapshot, runtimeRawValues ?? {});

  // Run-scoped artifact slot map ('download_1' -> 'art_xxxxxxxx') and extension constraints.
  const artifactSlots = new Map();
  const artifactSlotMeta = new Map();
  const declaredProducerStepBySlot = new Map();
  const executedProducerStepBySlot = new Map();
  const onBrowserStepStart = typeof options.onBrowserStepStart === 'function' ? options.onBrowserStepStart : null;
  const onBrowserStepEnd = typeof options.onBrowserStepEnd === 'function' ? options.onBrowserStepEnd : null;
  for (const meta of Array.isArray(workflow.artifacts) ? workflow.artifacts : []) {
    if (meta?.slot && ARTIFACT_SLOT_NAME_RE.test(meta.slot)) {
      if (Array.isArray(meta.allowedExtensions)) {
        artifactSlotMeta.set(meta.slot, meta.allowedExtensions.map((e) => String(e).toLowerCase()));
      }
      if (Number.isInteger(meta.producerStep) && meta.producerStep > 0) {
        declaredProducerStepBySlot.set(meta.slot, meta.producerStep);
      }
    }
  }
  for (const s of stepsSnapshot) {
    const slot = s?.producesArtifact?.slot || (s?.type === 'wait_artifact' ? s.slot : '');
    const exts = s?.producesArtifact?.allowedExtensions || (s?.type === 'wait_artifact' ? s.allowedExtensions : null);
    if (slot && ARTIFACT_SLOT_NAME_RE.test(slot) && Array.isArray(exts) && exts.length) {
      const prev = artifactSlotMeta.get(slot) ?? [];
      artifactSlotMeta.set(slot, [...new Set([...prev, ...exts.map((e) => String(e).toLowerCase())])]);
    }
  }
  if (options.initialArtifactSlots) {
    const entries = options.initialArtifactSlots instanceof Map
      ? [...options.initialArtifactSlots.entries()]
      : Object.entries(options.initialArtifactSlots);
    for (const [slot, val] of entries) {
      const id = extractRuntimeArtifactIdLocal(val);
      if (ARTIFACT_SLOT_NAME_RE.test(String(slot)) && id) {
        artifactSlots.set(String(slot), id);
      }
    }
  }
  const resolvedArtifacts = {};

  const verifyRuntimeArtifact = async (artifactId, slot) => {
    if (!ARTIFACT_ID_RE.test(artifactId)) {
      return { ok: false, reason: 'WORKFLOW_ARTIFACT_INVALID', detail: 'invalid_artifact_id', slot };
    }
    const runtimeRef = `$artifact:${artifactId}`;
    const allowedExts = artifactSlotMeta.get(slot) ?? [];
    if (artifactBridge && typeof artifactBridge.resolveArtifactRef === 'function') {
      let verified;
      try {
        verified = artifactBridge.resolveArtifactRef(runtimeRef, {
          sessionId,
          allowExecutable: false
        });
      } catch (err) {
        return {
          ok: false,
          reason: err?.code || 'WORKFLOW_ARTIFACT_INVALID',
          detail: String(err?.message ?? err),
          slot
        };
      }
      const ext = extractExtFromBasename(verified?.basename);
      if (verified?.basename) {
        const { isExecutableRiskPath } = await loadArtifactBridge();
        if (isExecutableRiskPath(verified.basename)) {
          return { ok: false, reason: 'WCU_ARTIFACT_EXECUTABLE_FORBIDDEN', detail: 'executable_artifact', slot };
        }
      }
      if (allowedExts.length > 0 && (!ext || !allowedExts.includes(ext))) {
        return { ok: false, reason: 'WORKFLOW_ARTIFACT_EXTENSION_MISMATCH', detail: ext || 'missing_ext', slot };
      }
      return { ok: true, slot, artifactId, runtimeRef };
    }
    if (verifyArtifactRef) {
      try {
        const res = await verifyArtifactRef(runtimeRef, { slot, allowedExtensions: allowedExts, sessionId });
        if (res === false || res?.ok === false) {
          return {
            ok: false,
            reason: res?.code || res?.reason || 'WORKFLOW_ARTIFACT_INVALID',
            detail: String(res?.detail ?? 'verification_rejected'),
            slot
          };
        }
      } catch (err) {
        return {
          ok: false,
          reason: err?.code || 'WORKFLOW_ARTIFACT_INVALID',
          detail: String(err?.message ?? err),
          slot
        };
      }
    }
    return { ok: true, slot, artifactId, runtimeRef };
  };

  const recordProducedSlotArtifact = async (slotSpec, rawOutcome, origin) => {
    const slot = String(slotSpec?.slot ?? '').trim();
    if (!ARTIFACT_SLOT_NAME_RE.test(slot)) {
      return { ok: false, reason: 'WORKFLOW_ARTIFACT_INVALID', detail: 'invalid_slot' };
    }
    let artifactId =
      extractRuntimeArtifactIdLocal(rawOutcome?.artifactId) ||
      extractRuntimeArtifactIdLocal(rawOutcome?.artifact?.id) ||
      extractRuntimeArtifactIdLocal(rawOutcome?.artifactRef) ||
      extractRuntimeArtifactIdLocal(rawOutcome?.artifact?.ref) ||
      extractRuntimeArtifactIdLocal(rawOutcome?.download?.artifactId) ||
      extractRuntimeArtifactIdLocal(rawOutcome?.download?.id) ||
      extractRuntimeArtifactIdLocal(rawOutcome?.download?.artifactRef);
    if (!artifactId) {
      const fp = rawOutcome?.filePath || rawOutcome?.download?.filePath || rawOutcome?.download?.path;
      if (typeof fp === 'string' && fp.trim() && artifactBridge && typeof artifactBridge.registerArtifact === 'function') {
        try {
          const registered = artifactBridge.registerArtifact({
            filePath: fp,
            sourceLane: 'browser_cdp',
            origin,
            sessionId
          });
          artifactId = extractRuntimeArtifactIdLocal(registered?.id);
        } catch (err) {
          return {
            ok: false,
            reason: err?.code || 'WORKFLOW_ARTIFACT_INVALID',
            detail: String(err?.message ?? err),
            slot
          };
        }
      }
    }
    if (!artifactId) {
      return { ok: false, reason: 'WORKFLOW_ARTIFACT_MISSING', detail: `slot_${slot}_not_produced`, slot };
    }
    const checkRes = await verifyRuntimeArtifact(artifactId, slot);
    if (!checkRes.ok) return checkRes;
    artifactSlots.set(slot, artifactId);
    resolvedArtifacts[slot] = artifactId;
    return checkRes;
  };

  const resolveSymbolicArtifactForDesktop = async (refStr) => {
    const m = ARTIFACT_SLOT_REF_RE.exec(String(refStr ?? '').trim());
    if (!m) {
      return { ok: false, reason: 'WORKFLOW_ARTIFACT_INVALID', detail: 'expected_symbolic_slot_ref' };
    }
    const slot = m[1];
    const artifactId = artifactSlots.get(slot);
    if (!artifactId) {
      return { ok: false, reason: 'WORKFLOW_ARTIFACT_MISSING', detail: `unbound_slot_${slot}`, slot };
    }
    return verifyRuntimeArtifact(artifactId, slot);
  };

  // Browser context (used by mixed_workflow browser steps).
  const browserCfg = options.browser && typeof options.browser === 'object' ? options.browser : {};
  const lane = browserCfg.lane ?? options.lane ?? null;
  const tab = browserCfg.tab ?? options.tab ?? null;
  const state = browserCfg.state ?? options.state ?? null;
  const browserCall = browserCfg.call ?? options.browserCall ?? options.call ?? null;
  const verifyPersonalGrant =
    typeof browserCfg.verifyPersonalGrant === 'function'
      ? browserCfg.verifyPersonalGrant
      : typeof options.verifyPersonalGrant === 'function'
        ? options.verifyPersonalGrant
        : typeof browserCfg.verifyPersonalExtensionGrant === 'function'
          ? browserCfg.verifyPersonalExtensionGrant
          : typeof options.verifyPersonalExtensionGrant === 'function'
            ? options.verifyPersonalExtensionGrant
            : typeof browserCfg.personalGrantGuard === 'function'
              ? browserCfg.personalGrantGuard
              : typeof options.personalGrantGuard === 'function'
                ? options.personalGrantGuard
                : null;
  const hasBrowserStepsInWorkflow = stepsSnapshot.some(
    (s) =>
      s?.surface !== 'desktop' &&
      !VALID_V2_DESKTOP_STEP_TYPES.has(s?.type) &&
      s?.type !== 'manual_barrier' &&
      (s?.type !== 'wait_artifact' || s?.surface === 'browser')
  );
  const browserSource = tab?.browser?.source;
  const isPersonalExtension = hasBrowserStepsInWorkflow && browserSource === 'extension';
  if (hasBrowserStepsInWorkflow && browserSource && browserSource !== 'agent' && browserSource !== 'extension') {
    throw Error('WCU_POLICY_DENIED: mixed workflow browser replay requires the DSH dedicated browser or a connected DSH browser extension.');
  }
  const initialBrowserKey = String(tab?.browser?.key ?? '').trim();
  const initialConnectionId = String(tab?.browser?.connectionId ?? tab?.browser?.url ?? '').trim();
  const initialTabGeneration = String(tab?.targetId ?? tab?.key ?? '').trim();
  const extSend = isPersonalExtension
    ? (typeof lane?.send === 'function'
        ? (m, p) => lane.send(tab, m, p)
        : tab?.browser?.cdp?.send
          ? (m, p) => tab.browser.cdp.send(m, p, tab.sessionId)
          : tab?.cdp?.send
            ? tab.cdp.send.bind(tab.cdp)
            : null)
    : null;
  let personalAllowedOrigin = '';
  if (isPersonalExtension) {
    if (tab.browser?.workflowReplay !== true) {
      throw Error('WORKFLOW_EXTENSION_UPDATE_REQUIRED: update or reload the DSH browser extension to 0.1.2 or later to replay workflows in your personal browser.');
    }
    const { collectWorkflowOrigins } = await loadPolicy();
    const { origins, hasNonHttpOrigin } = collectWorkflowOrigins(workflow);
    if (hasNonHttpOrigin || origins.length !== 1) {
      throw Error('WCU_POLICY_DENIED: personal browser mixed workflow replay supports a single disclosed http(s) origin only.');
    }
    personalAllowedOrigin = origins[0];
    if (!initialBrowserKey || !initialConnectionId || !initialTabGeneration) {
      throw Error('WCU_POLICY_DENIED: personal browser mixed workflow replay requires verified tab identity metadata.');
    }
    const personalGrant = (approvalGrants?.workflowRunEntries ?? []).find(
      (entry) =>
        entry?.personalReplay === true &&
        entry?.browserSource === 'extension' &&
        entry?.name === workflow.name &&
        entry?.digest === expectedDigest &&
        entry?.allowedOrigin === personalAllowedOrigin &&
        entry?.tabKey === tab.key &&
        entry?.browserKey === initialBrowserKey &&
        entry?.connectionId === initialConnectionId &&
        entry?.tabGeneration === initialTabGeneration &&
        typeof entry?.tabOrigin === 'string' &&
        entry.tabOrigin.length > 0
    );
    if (verifyPersonalGrant) {
      const guardRes = await verifyPersonalGrant({
        workflow,
        tab,
        lane,
        expectedDigest,
        allowedOrigin: personalAllowedOrigin,
        approvalGrants,
        personalGrant: personalGrant ?? null,
        sessionId,
        riskyIndices
      });
      if (guardRes === false || guardRes?.ok === false) {
        const errCode = typeof guardRes?.code === 'string' && guardRes.code ? guardRes.code : 'WCU_APPROVAL_REQUIRED';
        throw Error(`${errCode}: ${guardRes?.reason || 'personal browser extension grant verification failed.'}`);
      }
    }
    const liveRiskOk =
      riskyIndices.length === 0 ||
      (approvedSteps instanceof Set && riskyIndices.every((idx) => approvedSteps.has(idx)));
    if (!personalGrant || !digestMatchesGrant || !liveRiskOk) {
      throw Error('WCU_APPROVAL_REQUIRED: replaying a mixed workflow in your personal browser requires explicit signed approval bound to this browser tab, origin, generation, and workflow digest.');
    }
    if (!Number.isInteger(personalGrant.documentVersion) || personalGrant.documentVersion < 0) {
      throw Error('WCU_APPROVAL_REQUIRED: personal browser mixed workflow replay requires a signed documentVersion from approval time.');
    }
    if (typeof state === 'function') {
      const liveState = await state();
      if (liveState?.closed || liveState?.dialog) {
        return { ok: false, reason: liveState?.closed ? 'targetClosed' : 'TEST_CASE_TARGET_CHANGED', step: 1, completed: 0 };
      }
      const liveOrigin = originOfUrl(liveState?.url);
      if (extSend) {
        if (typeof lane?.session === 'function' && !tab.sessionId) {
          await lane.session(tab);
        }
        const extState = await extSend('DSH.workflowTabState', {}).catch(() => null);
        const effectiveOrigin = extState?.origin || liveOrigin;
        if (!effectiveOrigin || effectiveOrigin !== personalGrant.tabOrigin) {
          return { ok: false, reason: 'WORKFLOW_PAGE_DRIFT', step: 1, completed: 0 };
        }
        if (!Number.isInteger(extState?.documentVersion) || extState.documentVersion !== personalGrant.documentVersion) {
          return { ok: false, reason: 'WORKFLOW_PAGE_DRIFT', step: 1, completed: 0 };
        }
      } else if (!liveOrigin || liveOrigin !== personalGrant.tabOrigin) {
        return { ok: false, reason: 'WORKFLOW_PAGE_DRIFT', step: 1, completed: 0 };
      }
    }
  }
  const checkMixedExtensionConnection = (stepIndex) => {
    if (!isPersonalExtension) return null;
    const liveConn = String(tab?.browser?.connectionId ?? tab?.browser?.url ?? '');
    if (
      tab?.closed ||
      tab?.browser?.cdp?.closed ||
      tab?.browser?.status === 'disconnected' ||
      String(tab?.browser?.key ?? '') !== initialBrowserKey ||
      liveConn !== initialConnectionId
    ) {
      return { ok: false, reason: 'TEST_CASE_TARGET_CHANGED', step: stepIndex + 1, completed };
    }
    return null;
  };
  const customLocateFn = browserCfg.locateFn ?? options.locateFn ?? null;
  const browserLocateFn =
    typeof customLocateFn === 'function'
      ? customLocateFn
      : typeof lane?.locate === 'function'
        ? async (query) => {
            const loc = query?.locator && typeof query.locator === 'object' ? query.locator : query || {};
            const text = String(loc.text ?? loc.name ?? query?.text ?? query?.name ?? '').trim();
            const role = loc.controlType ?? loc.role ?? query?.controlType ?? query?.role;
            const scopeSelector = typeof (loc.scopeSelector ?? query?.scopeSelector) === 'string'
              ? String(loc.scopeSelector ?? query?.scopeSelector).trim()
              : '';
            const res = await lane.locate(tab, {
              query: text,
              ...(role ? { role } : {}),
              ...(scopeSelector ? { scopeSelector } : {}),
              maxResults: 10
            });
            const matches = res?.meta?.matches ?? res?.matches ?? [];
            const fallbackOrigin = originOfUrl(res?.meta?.tab?.url || tab?.url || '');
            return {
              ok: true,
              matches: matches.map((m) => ({
                backendNodeId: m.backendNodeId ?? m.nodeId,
                origin: m.origin || fallbackOrigin,
                role: m.role || m.controlType,
                name: m.name,
                text: m.text ?? m.name,
                ...(m.ariaLabel !== undefined ? { ariaLabel: m.ariaLabel } : {}),
                ...(m.selector !== undefined ? { selector: m.selector } : {}),
                ...(m.suggestedSelector !== undefined ? { suggestedSelector: m.suggestedSelector } : {}),
                ...(m.selectorBundle !== undefined ? { selectorBundle: m.selectorBundle } : {}),
                ...(m.row !== undefined ? { row: m.row } : {}),
                ...(m.rowText !== undefined ? { rowText: m.rowText } : {}),
                ...(m.risky !== undefined ? { risky: m.risky } : {}),
                ...(m.isSubmit !== undefined ? { isSubmit: m.isSubmit } : {})
              }))
            };
          }
        : null;

  // Desktop context (used by desktop_workflow & mixed_workflow desktop steps).
  const desktopCfg = options.desktop && typeof options.desktop === 'object' ? options.desktop : {};
  const desktopCall = desktopCfg.call ?? options.desktopCall ?? options.call ?? null;
  const findDesktopTargets =
    desktopCfg.findTargets ??
    desktopCfg.find ??
    desktopCfg.locate ??
    options.findDesktopTargets ??
    options.locateDesktopFn ??
    null;
  const getDesktopHealCandidates =
    desktopCfg.getHealCandidates ?? options.getDesktopHealCandidates ?? null;
  const getDesktopWindowContext =
    desktopCfg.getWindowContext ??
    desktopCfg.windowContext ??
    desktopCfg.state ??
    options.getDesktopWindowContext ??
    options.desktopWindowContext ??
    null;

  let activeDesktopWindowContext = null;
  const readDesktopWindowContext = async (step, stepIndex) => {
    if (typeof getDesktopWindowContext === 'function') {
      return (await getDesktopWindowContext({ step, stepIndex })) ?? activeDesktopWindowContext;
    }
    if (getDesktopWindowContext && typeof getDesktopWindowContext === 'object') {
      return getDesktopWindowContext;
    }
    return activeDesktopWindowContext;
  };

  let completed = 0;
  let healedSoFar = 0;
  const healedSteps = [];
  let lastOrigin = workflow.target?.origin || '';
  let lastRoute = workflow.target?.route || '';
  let lastRouteQueryOrHashRedacted = workflow.target?.routeQueryOrHashRedacted === true;
  let lastAllowedQueryKeys = [];

  if (pendingValuesRef && stepsSnapshot.length > 0) {
    check();
    if (Date.now() >= deadline) {
      return { ok: false, reason: 'TEST_CASE_TIMEOUT', step: 1, completed: 0 };
    }
    if (stepsSnapshot[0].type === 'manual_barrier') {
      return {
        ok: false,
        reason: 'WORKFLOW_MANUAL_BARRIER',
        step: 1,
        completed: 0,
        barrier: stepsSnapshot[0].reason,
        message: 'Manual verification barrier encountered; complete manually before continuing.'
      };
    }
    const { consumeValuesRef } = await loadWorkflowRefs();
    runtimeRawValues = await consumeValuesRef(effectiveValuesRef, {
      workflowName: workflow.name,
      workflowDigest: expectedDigest,
      ...(sessionId ? { sessionId } : {}),
      ...(taskId ? { taskId } : {}),
      env
    });
    values = bindWorkflowValues(stepsSnapshot, runtimeRawValues ?? {});
    pendingValuesRef = false;
  }

  for (const [index, step] of stepsSnapshot.entries()) {
    check();
    if (Date.now() >= deadline) {
      return { ok: false, reason: 'TEST_CASE_TIMEOUT', step: index + 1, completed };
    }

    const failed = (reason, extra = {}) => ({
      ok: false,
      reason,
      step: index + 1,
      completed,
      ...(healedSteps.length ? { healedSteps } : {}),
      ...(Object.keys(resolvedArtifacts).length ? { artifactSlots: resolvedArtifacts } : {}),
      ...extra
    });

    if (step.type === 'manual_barrier') {
      return failed('WORKFLOW_MANUAL_BARRIER', {
        barrier: step.reason,
        message: 'Manual verification barrier encountered; complete manually before continuing.'
      });
    }

    if (step.type === 'wait_artifact') {
      const slot = String(step.slot ?? step.producesArtifact?.slot ?? '');
      if (artifactSlots.has(slot)) {
        const verified = await verifyRuntimeArtifact(artifactSlots.get(slot), slot);
        if (!verified.ok) return failed(verified.reason, { detail: verified.detail, slot });
        completed++;
        continue;
      }
      if (!waitForArtifact) {
        return failed('WORKFLOW_ARTIFACT_MISSING', { slot, detail: 'waitForArtifact_callback_unavailable' });
      }
      const producerStepNum =
        executedProducerStepBySlot.get(slot) ??
        declaredProducerStepBySlot.get(slot) ??
        (index + 1);
      const outcome = await waitForArtifact({
        slot,
        allowedExtensions: artifactSlotMeta.get(slot) ?? [],
        timeoutMs: step.timeoutMs ?? 15000,
        stepIndex: index,
        producerStep: producerStepNum,
        ...(tab?.key ? { tabId: tab.key } : {}),
        ...(tab?.targetId ? { targetId: tab.targetId } : {}),
        sessionId
      });
      const rec = await recordProducedSlotArtifact({ slot, allowedExtensions: step.allowedExtensions }, outcome, lastOrigin);
      if (!rec.ok) return failed(rec.reason, { detail: rec.detail, slot });
      completed++;
      continue;
    }

    const isDesktopStep = step.surface === 'desktop' || VALID_V2_DESKTOP_STEP_TYPES.has(step.type);

    // ---- Desktop step execution ----
    if (isDesktopStep) {
      if (typeof desktopCall !== 'function') {
        return failed('DESKTOP_BACKEND_UNAVAILABLE', { detail: 'desktopCall_required' });
      }

      if (step.type === 'desktop_launch') {
        if (step.risky) consumeRiskyStep(index);
        let resolvedArg = null;
        if (step.artifactArg?.ref) {
          const artRes = await resolveSymbolicArtifactForDesktop(step.artifactArg.ref);
          if (!artRes.ok) {
            return failed(artRes.reason, { detail: artRes.detail, slot: artRes.slot });
          }
          resolvedArg = { ...step.artifactArg, ref: artRes.runtimeRef };
        }
        const res = await desktopCall('launch_app', {
          surface: 'desktop',
          stepType: 'desktop_launch',
          stepIndex: index,
          ...(step.launchTarget ? { launchTarget: step.launchTarget, app: step.launchTarget } : {}),
          ...(step.processName ? { processName: step.processName } : {}),
          ...(step.appKey ? { appKey: step.appKey } : {}),
          ...(step.waitForWindow ? { waitForWindow: step.waitForWindow } : {}),
          ...(resolvedArg ? { artifactArg: resolvedArg, artifactRef: resolvedArg.ref } : {})
        });
        if (res?.ok === false) {
          return failed(res.reason || 'DESKTOP_LAUNCH_FAILED', { ...(res.detail ? { detail: res.detail } : {}) });
        }
        if (isUnconfirmedWriteResult(res, { requireConfirmedOutcome: shouldRequireConfirmedOutcome(step) })) {
          return failed('WORKFLOW_STEP_UNCONFIRMED', unconfirmedStepMeta(res));
        }
        if (res?.windowContext && typeof res.windowContext === 'object') {
          activeDesktopWindowContext = res.windowContext;
        }
        completed++;
        continue;
      }

      if (step.type === 'desktop_activate_window') {
        const res = await desktopCall('activate_window', {
          surface: 'desktop',
          stepType: 'desktop_activate_window',
          stepIndex: index,
          ...(step.windowSpec ? { windowSpec: step.windowSpec } : {}),
          ...(step.appKey ? { appKey: step.appKey } : {}),
          ...(step.processName ? { processName: step.processName } : {})
        });
        if (res?.ok === false) {
          return failed(res.reason || 'DESKTOP_ACTIVATE_FAILED', { ...(res.detail ? { detail: res.detail } : {}) });
        }
        if (res?.windowContext && typeof res.windowContext === 'object') {
          activeDesktopWindowContext = res.windowContext;
        }
        completed++;
        continue;
      }

      if (step.type === 'desktop_wait_for') {
        const res = await desktopCall('wait_for', {
          surface: 'desktop',
          stepType: 'desktop_wait_for',
          stepIndex: index,
          ...(step.windowSpec ? { windowSpec: step.windowSpec } : {}),
          ...(step.uiaBundle ? { uiaBundle: step.uiaBundle } : {}),
          timeoutMs: step.timeoutMs ?? 5000
        });
        if (res?.ok === false) {
          return failed(res.reason || 'WORKFLOW_WAIT_TIMEOUT', { ...(res.detail ? { detail: res.detail } : {}) });
        }
        completed++;
        continue;
      }

      if (step.type === 'desktop_keypress') {
        if (step.risky) consumeRiskyStep(index);
        const chord = normalizeDesktopKeyChord(step.key);
        const res = await desktopCall('keypress', {
          surface: 'desktop',
          stepType: 'desktop_keypress',
          stepIndex: index,
          key: chord.key,
          modifiers: chord.modifiers,
          keys: chord.keys,
          ...(chord.modifiers.length ? { chord: chord.rawKey } : {}),
          ...(step.windowSpec ? { windowSpec: step.windowSpec } : {}),
          ...(step.appKey ? { appKey: step.appKey } : {})
        });
        if (res?.ok === false) {
          return failed(res.reason || 'DESKTOP_KEYPRESS_FAILED', { ...(res.detail ? { detail: res.detail } : {}) });
        }
        if (isUnconfirmedWriteResult(res, { requireConfirmedOutcome: shouldRequireConfirmedOutcome(step), allowSentDesktopAction: true })) {
          return failed('WORKFLOW_STEP_UNCONFIRMED', unconfirmedStepMeta(res));
        }
        completed++;
        continue;
      }

      // desktop_click or desktop_set_value
      if (step.type === 'desktop_set_value' && (step.sensitive === true || step.isPassword === true)) {
        return failed('WORKFLOW_MANUAL_BARRIER', {
          barrier: 'SENSITIVE_INPUT',
          inputKey: step.inputKey,
          message: 'Sensitive desktop input requires manual entry during replay.'
        });
      }

      let desktopInputValue;
      let resolvedArtifactRef = '';
      if (step.type === 'desktop_set_value') {
        if (step.valueFrom) {
          const artRes = await resolveSymbolicArtifactForDesktop(step.valueFrom);
          if (!artRes.ok) {
            return failed(artRes.reason, { detail: artRes.detail, slot: artRes.slot });
          }
          desktopInputValue = artRes.runtimeRef;
          resolvedArtifactRef = artRes.runtimeRef;
        } else {
          if (!Object.hasOwn(values, step.inputKey) || typeof values[step.inputKey] !== 'string') {
            return failed('WORKFLOW_VALUE_MISSING', {
              inputKey: step.inputKey,
              message: `Missing runtime value for "${step.inputKey}".`
            });
          }
          desktopInputValue = values[step.inputKey];
        }
      }

      let resolvedTarget = null;
      if (typeof findDesktopTargets !== 'function') {
        return failed('WORKFLOW_TARGET_NOT_FOUND', { detail: 'desktop_target_resolver_unavailable' });
      }
      if (typeof findDesktopTargets === 'function') {
        const bundle = normalizeDesktopStepBundle(step);
        const primaryEntry = bundle.entries?.[0] ?? null;
        const primaryRes = await findDesktopTargets({
          step,
          stepIndex: index,
          windowSpec: step.windowSpec || bundle.windowSpec,
          uiaBundle: bundle,
          primaryEntry,
          mode: 'primary'
        });

        let primaryHit = null;
        if (primaryRes && !Array.isArray(primaryRes) && primaryRes.found === true && primaryRes.target) {
          primaryHit = primaryRes.target;
        } else if (primaryRes?.found !== false && primaryRes?.missed !== true) {
          const rawCands = Array.isArray(primaryRes)
            ? primaryRes
            : Array.isArray(primaryRes?.candidates)
              ? primaryRes.candidates
              : [];
          if (rawCands.length > 0 && primaryEntry) {
            const matchedPrimary = rawCands.filter(
              (cand) => candidateMatchesPrimaryUiaEntry(primaryEntry, cand) && matchUiaCandidate(bundle, cand).matched
            );
            if (matchedPrimary.length === 1) {
              primaryHit = matchedPrimary[0];
            }
          }
        }

        if (primaryHit) {
          resolvedTarget = primaryHit;
        } else {
          const windowContext = await readDesktopWindowContext(step, index);
          const safety = classifyStepSafety(step);
          if (safety !== 'readonly_nav') {
            // Write / destructive / high-risk desktop steps MUST NEVER auto-heal.
            const blocked = evaluateUiaHealing({
              step,
              candidates: [],
              budgetRemaining: Math.max(0, healBudget - healedSoFar),
              windowContext,
              workflowName: workflow.name,
              workflowDigest: expectedDigest,
              stepIndex: index
            });
            return failed('WORKFLOW_MANUAL_BARRIER', {
              code: blocked.code,
              barrier: 'DESKTOP_WRITE_TARGET_DRIFT',
              detail: blocked.reason,
              gate: blocked.gate,
              handoff: blocked.handoff,
              healed: false
            });
          }

          let healCandidates = Array.isArray(primaryRes?.healCandidates)
            ? primaryRes.healCandidates
            : Array.isArray(primaryRes?.candidates)
              ? primaryRes.candidates
              : [];
          if (typeof getDesktopHealCandidates === 'function') {
            const fetched = await getDesktopHealCandidates({
              step,
              stepIndex: index,
              windowSpec: step.windowSpec || bundle.windowSpec,
              uiaBundle: bundle,
              mode: 'heal'
            });
            healCandidates = Array.isArray(fetched) ? fetched : (Array.isArray(fetched?.candidates) ? fetched.candidates : []);
          } else if (!healCandidates.length) {
            const fetched = await findDesktopTargets({
              step,
              stepIndex: index,
              windowSpec: step.windowSpec || bundle.windowSpec,
              uiaBundle: bundle,
              primaryEntry,
              mode: 'heal'
            });
            healCandidates = Array.isArray(fetched) ? fetched : (Array.isArray(fetched?.candidates) ? fetched.candidates : []);
          }

          const healRes = evaluateUiaHealing({
            step,
            candidates: healCandidates,
            budgetRemaining: Math.max(0, healBudget - healedSoFar),
            windowContext,
            workflowName: workflow.name,
            workflowDigest: expectedDigest,
            stepIndex: index
          });
          if (healRes.healed === true && healRes.target) {
            healedSoFar++;
            healedSteps.push(index + 1);
            await appendDriftLog(folder(env), healRes.driftEntry).catch(() => {});
            resolvedTarget = healRes.target;
          } else {
            return failed('WORKFLOW_HANDOFF_REQUIRED', {
              detail: healRes.reason,
              gate: healRes.gate,
              handoff: healRes.handoff,
              ...(healRes.conflicting ? { conflicting: true, conflictingRuntimeIds: healRes.conflictingRuntimeIds } : {})
            });
          }
        }
      }

      if (step.type === 'desktop_click') {
        if (step.risky) {
          consumeRiskyStep(index);
        } else if (resolvedTarget && (resolvedTarget.isPassword === true || resolvedTarget.sensitive === true || isLiveDesktopTargetRisky(resolvedTarget))) {
          return failed('WORKFLOW_MANUAL_BARRIER', {
            barrier: 'UNAPPROVED_RISKY_CLICK',
            detail: 'live_target_risky',
            message: 'Desktop click target requires user confirmation or manual action.'
          });
        }
        let resolvedArg = null;
        if (step.artifactArg?.ref) {
          const artRes = await resolveSymbolicArtifactForDesktop(step.artifactArg.ref);
          if (!artRes.ok) {
            return failed(artRes.reason, { detail: artRes.detail, slot: artRes.slot });
          }
          resolvedArg = { ...step.artifactArg, ref: artRes.runtimeRef };
        }
        const toolName = step.clickCount === 2 ? 'double_click' : 'click';
        const res = await desktopCall(toolName, {
          surface: 'desktop',
          stepType: 'desktop_click',
          stepIndex: index,
          ...(resolvedTarget ? { target: resolvedTarget, runtimeId: resolvedTarget.runtimeId, elementId: resolvedTarget.elementId || resolvedTarget.id } : {}),
          ...(step.uiaBundle ? { uiaBundle: step.uiaBundle } : {}),
          ...(step.windowSpec ? { windowSpec: step.windowSpec } : {}),
          ...(resolvedArg ? { artifactArg: resolvedArg, artifactRef: resolvedArg.ref } : {})
        });
        if (res?.ok === false) {
          return failed(res.reason || 'DESKTOP_CLICK_FAILED', { ...(res.detail ? { detail: res.detail } : {}) });
        }
        if (isUnconfirmedWriteResult(res, { requireConfirmedOutcome: shouldRequireConfirmedOutcome(step), allowSentDesktopAction: true })) {
          return failed('WORKFLOW_STEP_UNCONFIRMED', unconfirmedStepMeta(res));
        }
        completed++;
        continue;
      }

      if (step.type === 'desktop_set_value') {
        if (step.risky) consumeRiskyStep(index);
        if (resolvedTarget && (resolvedTarget.isPassword === true || resolvedTarget.sensitive === true)) {
          return failed('WORKFLOW_MANUAL_BARRIER', {
            barrier: 'SENSITIVE_INPUT',
            detail: 'live_target_password',
            inputKey: step.inputKey
          });
        }
        const res = await desktopCall('set_value', {
          surface: 'desktop',
          stepType: 'desktop_set_value',
          stepIndex: index,
          ...(resolvedTarget ? { target: resolvedTarget, runtimeId: resolvedTarget.runtimeId, elementId: resolvedTarget.elementId || resolvedTarget.id } : {}),
          ...(step.uiaBundle ? { uiaBundle: step.uiaBundle } : {}),
          ...(step.windowSpec ? { windowSpec: step.windowSpec } : {}),
          value: desktopInputValue,
          ...(resolvedArtifactRef ? { artifactRef: resolvedArtifactRef } : {})
        });
        if (res && Object.hasOwn(res, 'verifyValue')) delete res.verifyValue;
        if (res?.ok === false) {
          return failed(res.reason || 'DESKTOP_SET_VALUE_FAILED', { ...(res.detail ? { detail: res.detail } : {}) });
        }
        if (isUnconfirmedWriteResult(res, { requireConfirmedOutcome: true })) {
          return failed('WORKFLOW_STEP_UNCONFIRMED', unconfirmedStepMeta(res));
        }
        completed++;
        continue;
      }
    }

    // ---- Browser step execution (inside mixed_workflow) ----
    if (typeof browserCall !== 'function') {
      return failed('BROWSER_BACKEND_UNAVAILABLE', { detail: 'browser_call_required' });
    }
    const extConnErr = checkMixedExtensionConnection(index);
    if (extConnErr) return extConnErr;

    const checkBrowserDrift = async (expectedOrigin, expectedRoute, queryOrHashRedacted = false, allowedQueryKeys = []) => {
      if (!expectedOrigin && !expectedRoute && !queryOrHashRedacted) return null;
      if (expectedRoute && hasRedactedPath(expectedRoute)) {
        return failed('WORKFLOW_MANUAL_BARRIER', { barrier: 'REDACTED_ACTION_ROUTE' });
      }
      if (queryOrHashRedacted) {
        return failed('WORKFLOW_MANUAL_BARRIER', { barrier: 'REDACTED_QUERY_OR_HASH_ROUTE' });
      }
      if (typeof state !== 'function') return null;
      const now = await state();
      if (now?.closed || now?.dialog) {
        return failed(now.closed ? 'targetClosed' : 'TEST_CASE_TARGET_CHANGED');
      }
      if (expectedOrigin && originOfUrl(now?.url) !== expectedOrigin) {
        return failed('WORKFLOW_PAGE_DRIFT');
      }
      if (expectedRoute && !routeMatchesForReplay(now?.url, expectedRoute, allowedQueryKeys)) {
        return failed('WORKFLOW_PAGE_DRIFT');
      }
      return null;
    };

    const invokeBrowserStep = async (action, params) => {
      const slot = step.producesArtifact?.slot ?? null;
      if (slot && ARTIFACT_SLOT_NAME_RE.test(slot)) {
        executedProducerStepBySlot.set(slot, index + 1);
      }
      if (onBrowserStepStart) {
        await onBrowserStepStart({ index, stepNumber: index + 1, step, slot, tab, action });
      }
      let res;
      let stepErr = null;
      try {
        res = await browserCall(action, params);
        return res;
      } catch (err) {
        stepErr = err;
        throw err;
      } finally {
        if (onBrowserStepEnd) {
          await onBrowserStepEnd({ index, stepNumber: index + 1, step, slot, tab, action, result: res, error: stepErr });
        }
      }
    };

    const maybeRecordBrowserArtifact = async (actionRes, stepOrigin) => {
      if (!step.producesArtifact?.slot) return null;
      const nextStep = stepsSnapshot[index + 1];
      const hasImmediateWaitArtifact =
        nextStep?.type === 'wait_artifact' &&
        String(nextStep.slot ?? nextStep.producesArtifact?.slot ?? '') === step.producesArtifact.slot;
      let outcome = actionRes;
      const hasDirectArtifact = Boolean(
        extractRuntimeArtifactIdLocal(outcome?.artifactId) ||
        extractRuntimeArtifactIdLocal(outcome?.artifact?.id) ||
        extractRuntimeArtifactIdLocal(outcome?.artifactRef) ||
        extractRuntimeArtifactIdLocal(outcome?.download?.artifactId) ||
        extractRuntimeArtifactIdLocal(outcome?.download?.id) ||
        outcome?.filePath ||
        outcome?.download?.filePath ||
        outcome?.download?.path
      );
      if (!hasDirectArtifact && !hasImmediateWaitArtifact && waitForArtifact) {
        outcome = await waitForArtifact({
          slot: step.producesArtifact.slot,
          allowedExtensions: step.producesArtifact.allowedExtensions ?? [],
          timeoutMs: 15000,
          stepIndex: index,
          producerStep: index + 1,
          ...(tab?.key ? { tabId: tab.key } : {}),
          ...(tab?.targetId ? { targetId: tab.targetId } : {}),
          sessionId
        });
      } else if (!hasDirectArtifact && hasImmediateWaitArtifact) {
        return null;
      }
      const rec = await recordProducedSlotArtifact(step.producesArtifact, outcome, stepOrigin);
      if (!rec.ok) return failed(rec.reason, { detail: rec.detail, slot: rec.slot });
      return null;
    };

    if (step.type === 'navigate') {
      if (hasRedactedPath(step.urlTemplate)) {
        return failed('WORKFLOW_MANUAL_BARRIER', { barrier: 'REDACTED_NAVIGATION_URL' });
      }
      const hasQueryParams = Array.isArray(step.queryParams) && step.queryParams.length > 0;
      if (step.queryOrHashRedacted === true && !hasQueryParams) {
        return failed('WORKFLOW_MANUAL_BARRIER', { barrier: 'REDACTED_QUERY_OR_HASH_URL' });
      }
      let navUrl = step.urlTemplate;
      let navAllowedQueryKeys = [];
      if (hasQueryParams) {
        try {
          navUrl = assembleSafeQueryUrl(step, values, { env, checkPolicy: false });
          navAllowedQueryKeys = step.queryParams.map((q) => String(q?.name ?? '')).filter(Boolean);
        } catch (err) {
          const code = /^[A-Z][A-Z0-9_]+/.exec(String(err?.message ?? ''))?.[0] || 'WORKFLOW_QUERY_PARAM_INVALID';
          return failed('WORKFLOW_MANUAL_BARRIER', { barrier: 'INVALID_QUERY_PARAM', detail: code });
        }
      }
      if (isPersonalExtension && step.origin && step.origin !== personalAllowedOrigin) {
        throw Error('WCU_POLICY_DENIED: mixed workflow navigate origin is outside the approved personal browser origin.');
      }
      const { assertBrowserUrl } = await loadPolicy();
      assertBrowserUrl(navUrl, { env, approved: false, grants: approvalGrants });
      const res = await invokeBrowserStep('set_value', {
        elementId: `${tab?.key || 'tab'}:address`,
        value: navUrl
      });
      if (res?.dialog || res?.tabClosed) return failed('TEST_CASE_TARGET_CHANGED');
      const postDrift = await checkBrowserDrift(step.origin, step.urlTemplate, false, navAllowedQueryKeys);
      if (postDrift) return postDrift;
      const artErr = await maybeRecordBrowserArtifact(res, step.origin);
      if (artErr) return artErr;
      lastOrigin = step.origin;
      lastRoute = step.urlTemplate;
      lastRouteQueryOrHashRedacted = false;
      lastAllowedQueryKeys = navAllowedQueryKeys;
      completed++;
      continue;
    }

    if (step.type === 'wait_for') {
      const waitBudget = Math.max(100, Math.min(step.timeoutMs ?? 5000, deadline - Date.now()));
      const waitUntil = Date.now() + waitBudget;
      let matched = false;
      while (Date.now() <= waitUntil) {
        check();
        if (step.urlPrefix && typeof state === 'function') {
          const now = await state();
          if (now?.closed || now?.dialog) return failed(now.closed ? 'targetClosed' : 'TEST_CASE_TARGET_CHANGED');
          if (routeMatchesPrefix(now.url, step.urlPrefix)) {
            matched = true;
            try {
              const sanitizedNow = sanitizeUrlForWorkflow(now.url);
              lastOrigin = sanitizedNow.origin;
              lastRoute = sanitizedNow.urlTemplate;
              lastRouteQueryOrHashRedacted = Boolean(step.queryOrHashRedacted || sanitizedNow.queryOrHashRedacted);
            } catch {}
            break;
          }
        } else if (step.selector && lane) {
          const target = await resolveWorkflowTarget(lane, tab, step);
          if (target.found) {
            matched = true;
            break;
          }
        } else {
          matched = true;
          break;
        }
        if (Date.now() >= waitUntil) break;
        await delay(100);
      }
      if (!matched) return failed('WORKFLOW_WAIT_TIMEOUT');
      completed++;
      continue;
    }

    const expectedOrigin = step.origin || lastOrigin || workflow.target?.origin || '';
    if (isPersonalExtension && expectedOrigin && expectedOrigin !== personalAllowedOrigin) {
      throw Error('WCU_POLICY_DENIED: mixed workflow browser step origin is outside the approved personal browser origin.');
    }
    const expectedRoute = step.expectedRoute || lastRoute || workflow.target?.route || '';
    const expectedQueryOrHashRedacted = step.queryOrHashRedacted === true || (!step.expectedRoute && lastRouteQueryOrHashRedacted);
    const stepAllowedQueryKeys = (!step.expectedRoute || step.expectedRoute === lastRoute) ? lastAllowedQueryKeys : [];
    const drift = await checkBrowserDrift(expectedOrigin, expectedRoute, expectedQueryOrHashRedacted, stepAllowedQueryKeys);
    if (drift) return drift;

    if (step.type === 'keypress') {
      if (step.risky) consumeRiskyStep(index);
      const res = await invokeBrowserStep('keypress', { browserTab: tab?.key, keys: [step.key] });
      if (res?.dialog || res?.tabClosed) return failed('TEST_CASE_TARGET_CHANGED');
      if (isUnconfirmedWriteResult(res, { requireConfirmedOutcome: shouldRequireConfirmedOutcome(step) })) {
        return failed('WORKFLOW_STEP_UNCONFIRMED', unconfirmedStepMeta(res));
      }
      const artErr = await maybeRecordBrowserArtifact(res, expectedOrigin);
      if (artErr) return artErr;
      completed++;
      continue;
    }

    let resolved = { found: true, backendNodeId: null };
    if (lane) {
      const { resolved: hydratedTarget, abort } = await resolveWorkflowTargetWithHydration({
        lane,
        tab,
        step,
        deadline,
        check,
        state,
        checkConnection: () => checkMixedExtensionConnection(index),
        expectedOrigin
      });
      if (abort) return abort.ok === false ? abort : failed(abort.reason);
      resolved = hydratedTarget;
      if (!resolved.found) {
        if (resolved.documentChanged) return failed('WORKFLOW_PAGE_DRIFT');
        if (resolved.conflicting) {
          return failed('WORKFLOW_TARGET_NOT_FOUND', { conflicting: true, distinctMatches: resolved.distinctMatches });
        }
        if (resolved.ambiguous) {
          return failed('WORKFLOW_TARGET_NOT_FOUND', { ambiguous: resolved.count });
        }
        if (browserLocateFn) {
          const liveNow = typeof state === 'function' ? await state().catch(() => null) : null;
          const liveOrigin = originOfUrl(liveNow?.url) || expectedOrigin;
          const healRes = await attemptReadOnlySelfHeal({
            step,
            locateFn: browserLocateFn,
            tabOrigin: liveOrigin,
            healBudget,
            healedSoFar,
            workflowName: workflow.name,
            workflowDigest: expectedDigest,
            stepIndex: index,
            inspectRiskFn: async (target) => {
              if (classifyStepSafety(step) !== 'readonly_nav') return { risky: true, reason: 'write_step_heal_forbidden' };
              return inspectLiveClickRisk(lane, tab, target.backendNodeId, target.documentVersion);
            },
            suggestSelectorFn: async (target) => suggestSelectorForLiveNode(lane, tab, target, step)
          });
          if (healRes.healed === true && healRes.target) {
            healedSoFar++;
            healedSteps.push(index + 1);
            await appendDriftLog(folder(env), healRes.driftEntry).catch(() => {});
            resolved = { found: true, backendNodeId: healRes.target.backendNodeId, healed: true };
          } else {
            return failed('WORKFLOW_HANDOFF_REQUIRED', { detail: healRes.reason, handoff: healRes.handoff });
          }
        } else {
          return failed('WORKFLOW_TARGET_NOT_FOUND', { ...(resolved.ambiguous ? { ambiguous: resolved.count } : {}) });
        }
      }
    }

    let nodeRef = resolved.backendNodeId;
    if (typeof nodeRef === 'number' && typeof lane?.frames?.node === 'function') {
      const targetFrameId = resolved.frameId || tab?.mainFrameId;
      if (!tab?.frames?.get(targetFrameId) && typeof lane.frames?.refresh === 'function') {
        await lane.frames.refresh(tab).catch(() => {});
      }
      const frame = tab?.frames?.get(targetFrameId) || tab?.frames?.get(tab?.mainFrameId);
      if (frame) nodeRef = lane.frames.node(frame, nodeRef);
    }
    const elementId = nodeRef !== null && nodeRef !== undefined
      ? (typeof lane?.idFor === 'function' ? lane.idFor(tab, nodeRef) : `${tab?.key || 'tab'}:${resolved.backendNodeId}`)
      : step.selector;

    if (step.type === 'click') {
      if (step.risky) {
        consumeRiskyStep(index);
      } else if (lane && typeof resolved.backendNodeId === 'number') {
        const liveClick = await inspectLiveClickRisk(lane, tab, resolved.backendNodeId, resolved.documentVersion);
        if (liveClick.risky) {
          return failed('WORKFLOW_MANUAL_BARRIER', {
            barrier: 'UNAPPROVED_RISKY_CLICK',
            ...(liveClick.reason ? { detail: liveClick.reason } : {})
          });
        }
      }
      const res = await invokeBrowserStep(step.clickCount === 2 ? 'double_click' : 'click', { elementId });
      if (res?.dialog || res?.tabClosed) return failed('TEST_CASE_TARGET_CHANGED');
      if (isUnconfirmedWriteResult(res, { requireConfirmedOutcome: shouldRequireConfirmedOutcome(step) })) {
        return failed('WORKFLOW_STEP_UNCONFIRMED', unconfirmedStepMeta(res));
      }
      const artErr = await maybeRecordBrowserArtifact(res, expectedOrigin);
      if (artErr) return artErr;
      completed++;
      continue;
    }

    if (step.type === 'set_value') {
      if (step.sensitive === true) {
        return failed('WORKFLOW_MANUAL_BARRIER', { barrier: 'SENSITIVE_INPUT', inputKey: step.inputKey });
      }
      if (step.risky) consumeRiskyStep(index);
      if (lane && typeof resolved.backendNodeId === 'number') {
        const liveCheck = await inspectLiveInputSensitivity(lane, tab, resolved.backendNodeId, resolved.documentVersion);
        if (liveCheck?.sensitive) {
          return failed('WORKFLOW_MANUAL_BARRIER', {
            barrier: 'SENSITIVE_INPUT',
            ...(liveCheck.reason ? { detail: liveCheck.reason } : {}),
            inputKey: step.inputKey
          });
        }
      }
      let browserInputValue;
      let resolvedArtifactRef = '';
      if (step.valueFrom) {
        const artRes = await resolveSymbolicArtifactForDesktop(step.valueFrom);
        if (!artRes.ok) {
          return failed(artRes.reason, { detail: artRes.detail, slot: artRes.slot });
        }
        browserInputValue = artRes.runtimeRef;
        resolvedArtifactRef = artRes.runtimeRef;
      } else {
        if (!Object.hasOwn(values, step.inputKey) || typeof values[step.inputKey] !== 'string') {
          return failed('WORKFLOW_VALUE_MISSING', { inputKey: step.inputKey });
        }
        browserInputValue = values[step.inputKey];
      }
      const res = await invokeBrowserStep('set_value', {
        elementId,
        value: browserInputValue,
        ...(resolvedArtifactRef ? { artifactRef: resolvedArtifactRef } : {})
      });
      if (res && Object.hasOwn(res, 'verifyValue')) delete res.verifyValue;
      if (res?.dialog || res?.tabClosed) return failed('TEST_CASE_TARGET_CHANGED');
      if (isUnconfirmedWriteResult(res, { requireConfirmedOutcome: true })) {
        return failed('WORKFLOW_STEP_UNCONFIRMED', unconfirmedStepMeta(res));
      }
      completed++;
      continue;
    }
  }

  return {
    ok: true,
    name: workflow.name,
    kind: workflow.kind,
    version: 2,
    completed,
    stepCount: stepsSnapshot.length,
    ...(healedSteps.length ? { healedSteps } : {}),
    ...(Object.keys(resolvedArtifacts).length ? { artifactSlots: resolvedArtifacts } : {}),
    verification: 'observed'
  };
}

export async function executeDesktopWorkflow(arg1, arg2, arg3) {
  const { input, workflow, options } = unpackWorkflowExecutionArgs(arg1, arg2, arg3);
  return runParameterizedV2Workflow(input, workflow, options, {
    allowedKinds: new Set(['desktop_workflow'])
  });
}

export async function executeMixedWorkflow(arg1, arg2, arg3) {
  const { input, workflow, options } = unpackWorkflowExecutionArgs(arg1, arg2, arg3);
  return runParameterizedV2Workflow(input, workflow, options, {
    allowedKinds: VALID_V2_KINDS
  });
}

// Only the caller owns the target, permissions and cancellation. The template
// contains selectors and assertions, never runtime inputs, absolute click coordinates or stale element handles.
export async function executeCase(input, { first, state, call, check, allowed, deadline, safetyContext = null }) {
  const saving = input.operation === 'save',
    target = identity(first);
  let appMeta = null;
  if (saving) {
    assertWorkflowSaveSafety(input, safetyContext);
    const { appForImage, appForUrl } = await loadExperience();
    appMeta = first.url !== undefined ? appForUrl(first.url) : appForImage(first.application);
  }
  const aliases = saving && Array.isArray(input.aliases) ? normalizeWorkflowAliases(input.aliases) : [];
  const data = saving
    ? {
        version: 1,
        name: input.name,
        ...(input.description ? { description: cleanTextHint(input.description, 500) } : {}),
        target,
        ...(appMeta ? { appKey: appMeta.key, appLabel: appMeta.label } : {}),
        ...(aliases.length ? { aliases } : {}),
        updatedAt: new Date().toISOString(),
        steps: input.steps
      }
    : await getCase(input.name);
  if (data.version !== 1) invalid('Use browser workflow execution for version 2 workflows.');
  if (!saving && data.disabled === true) {
    throw Error('WORKFLOW_DISABLED: this saved workflow is disabled in Settings; re-enable it before running.');
  }
  if (target.kind !== data.target.kind || target.key !== data.target.key)
    return { ok: false, reason: 'targetChanged' };
  const values = saving ? {} : bindings(data.steps, input.values);
  const planned = saving ? [data.steps.at(-1)] : data.steps;
  for (const step of data.steps) {
    if (target.kind === 'browser' && step.region)
      invalid('Window OCR regions require a native Windows window.');
    if (target.kind === 'browser' && step.automationId) invalid('automationId is for Windows controls.');
    for (const tool of requiredTools(step)) {
      if (!allowed(tool)) throw Error('TOOL_DISABLED_IN_SETTINGS: ' + tool);
    }
  }
  async function guard() {
    check();
    if (Date.now() >= deadline) throw Error('TEST_CASE_TIMEOUT');
    const now = await state();
    check();
    if (
      now.closed ||
      now.dialog ||
      now.title !== first.title ||
      now.document !== first.document ||
      now.load !== first.load ||
      now.url !== first.url ||
      now.windows.some((id) => !first.windows.includes(id))
    )
      throw Error('TEST_CASE_TARGET_CHANGED');
  }
  const observations = { find: 0, ocr: 0, wait_for: 0 };
  async function read(tool, args) {
    observations[tool]++;
    return call(tool, args);
  }
  async function readRegion(step) {
    const result = await read('ocr', { region: step.region, query: step.name, includeScreenshot: false });
    if (result.occludedPossible || result.source !== 'window') throw Error('unreliableCapture');
    const hits = result.matched ?? [];
    if (hits.length > 1) throw Error('ambiguous');
    const literal = (value) =>
      String(value ?? '')
        .normalize('NFC')
        .replace(/\s+/gu, ' ')
        .trim()
        .toLowerCase();
    const hit = hits[0];
    return {
      hit: hit && literal(hit.line) === literal(step.name) ? hit : null,
      observation: result.windowObservation
    };
  }
  const controlQuery = (step) => ({
    controlType: step.controlType,
    query: step.automationId ?? step.name,
    maxResults: 200,
    ...(target.kind === 'window' ? { ocrFallback: false } : {})
  });
  // An expected result has to come from the action just before it. Already
  // showing before that action (a success message left by an earlier run, for
  // example), it would pass even when the action did nothing.
  async function alreadyShown(expectation) {
    if (expectation.region) return Boolean((await readRegion(expectation)).hit);
    if (expectation.action === 'expectText') {
      const seen = await read('wait_for', {
        condition: 'text',
        query: expectation.name,
        appear: true,
        timeoutMs: 100
      });
      return seen?.verification === 'observed' || seen?.found === true;
    }
    const found = await read('find', controlQuery(expectation));
    const candidates = found.results ?? [];
    if (found.truncated || candidates.length >= 200) throw Error('incompleteSearch');
    return candidates.some(sameControl(expectation));
  }
  let completed = 0;
  for (const step of planned) {
    const index = saving ? data.steps.length : completed + 1;
    const next = saving ? undefined : data.steps[completed + 1];
    // Only the action right before an expectation must produce it; saving
    // checks the final expectation alone and runs no action.
    const produces = !isExpectation(step) && next !== undefined && isExpectation(next);
    const failed = (reason, actual) => ({
      ok: false,
      reason,
      step: index,
      completed,
      observations,
      expected: step.name,
      ...(actual === undefined ? {} : { actual })
    });
    const stale = () => ({
      ...failed('checkpointAlreadyPresent'),
      step: index + 1,
      expected: next.name,
      hint: STALE_HINT
    });
    try {
      await guard();
      if (step.region) {
        const until = Math.min(deadline, Date.now() + 3000);
        let hit, observation;
        if (produces) {
          // PostMessage confirms queueing only, so the result must be new.
          if (await alreadyShown(next)) return stale();
          await guard();
        }
        for (;;) {
          ({ hit, observation } = await readRegion(step));
          if (hit) break;
          if (Date.now() >= until) return failed('expectationNotMet');
          await delay(150);
          await guard();
        }
        if (step.action === 'clickText') {
          if (!observation?.token || !Number.isFinite(hit.word?.x) || !Number.isFinite(hit.word?.y))
            return failed('unreliableCapture');
          await guard();
          const acted = await call('click', {
            x: hit.word.x,
            y: hit.word.y,
            dispatch: 'background',
            observationToken: observation.token
          });
          checkActionResult(acted, true);
        }
      } else if (step.action === 'expectText') {
        const observed = await read('wait_for', {
          condition: 'text',
          query: step.name,
          appear: true,
          timeoutMs: Math.max(100, Math.min(3000, deadline - Date.now()))
        });
        if (observed?.verification !== 'observed')
          return failed('expectationNotMet', observed?.verification);
      } else {
        const until = Math.min(deadline, Date.now() + 3000);
        let hit;
        for (;;) {
          const found = await read('find', controlQuery(step));
          const candidates = found.results ?? [];
          if (found.truncated || candidates.length >= 200) return failed('incompleteSearch');
          const matches = candidates.filter(sameControl(step));
          if (matches.length > 1) return failed('ambiguous', matches.length);
          if (matches.length === 1) {
            hit = matches[0];
            break;
          }
          if (Date.now() >= until)
            return failed(
              step.action === 'expect' ? 'expectationNotMet' : 'controlMissing',
              candidates
                .filter((c) => step.automationId && c.automationId === step.automationId)
                .slice(0, 3)
                .map((c) => c.name)
            );
          await delay(120);
          await guard();
        }
        if (step.action !== 'expect') {
          if (produces && (await alreadyShown(next))) return stale();
          await guard();
          const opts = target.kind === 'window' ? nativeOptions[step.action] : {};
          const acted = await call(step.action, {
            elementId: hit.id,
            ...opts,
            ...(step.action === 'set_value' ? { value: values[step.parameter] } : {})
          });
          checkActionResult(acted);
        }
      }
      await guard();
    } catch (error) {
      return failed(String(error.message).split(':')[0].slice(0, 100));
    }
    completed++;
  }
  if (saving)
    return {
      ok: true,
      saved: data.name,
      file: await saveCase(data, input.replace, process.env, safetyContext),
      verified: 'finalExpectation',
      actionsReplayed: 0,
      observations
    };
  return { ok: true, name: data.name, completed, observations, verification: 'observed' };
}
