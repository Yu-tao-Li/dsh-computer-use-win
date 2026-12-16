// Loopback HTTP GUI API for browser workflows (/dsh-computer-use-win/api/workflows).
// Reuses existing repository security primitives:
//   - isTrustedLocalExperienceRequest / trustedRequest (4-gate loopback guard)
//   - withLock (OS-kernel exclusive file lock)
//   - createValuesRef / createIntentRef / createImportRef (workflow-refs.mjs)
//   - saveCase / saveDraftAsWorkflow / getCase / computeWorkflowDigest (test-cases.mjs)
//   - importDevtoolsRecording (devtools-importer.mjs)
//   - drift-log sidecar helpers (workflow-healing.mjs)

import { createHash, randomBytes } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  buildSelectorBundle,
  buildUiaSelectorBundle,
  buildWindowTitlePattern,
  compressRecordedSteps,
  normalizeDesktopClassName,
  scoreSelectorStability,
  scrubTextHintForPii
} from './selector-bundle.mjs';
import {
  DRAFT_ID_RE,
  MAX_SELECTOR_LENGTH,
  MAX_WORKFLOW_STEPS,
  buildDraftParameters,
  classifyWorkflowClickRisk,
  cleanTextHint,
  computeDraftDigest,
  computeWorkflowDigest,
  createDraftObject,
  detectRiskyStep,
  discardDraft,
  getDraft,
  isSensitiveFieldMeta,
  listDrafts,
  nextNeutralInputKey,
  sanitizeUrlForWorkflow,
  summarizeDraft,
  testCasesRoot,
  writeDraft
} from './workflow-recorder.mjs';

let _devtoolsImporterModPromise = null;
function loadDevtoolsImporter() {
  if (!_devtoolsImporterModPromise) {
    _devtoolsImporterModPromise = import('./devtools-importer.mjs').catch((err) => {
      _devtoolsImporterModPromise = null;
      throw err;
    });
  }
  return _devtoolsImporterModPromise;
}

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

let _experienceLearnerModPromise = null;
function loadExperienceLearner() {
  if (!_experienceLearnerModPromise) {
    _experienceLearnerModPromise = import('./experience-learner.mjs').catch((err) => {
      _experienceLearnerModPromise = null;
      throw err;
    });
  }
  return _experienceLearnerModPromise;
}

let _learnedIndexModPromise = null;
function loadLearnedIndex() {
  if (!_learnedIndexModPromise) {
    _learnedIndexModPromise = import('./learned-index.mjs').catch((err) => {
      _learnedIndexModPromise = null;
      throw err;
    });
  }
  return _learnedIndexModPromise;
}

let _testCasesModPromise = null;
function loadTestCases() {
  if (!_testCasesModPromise) {
    _testCasesModPromise = import('./test-cases.mjs').catch((err) => {
      _testCasesModPromise = null;
      throw err;
    });
  }
  return _testCasesModPromise;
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

function httpOriginOfLocal(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : '';
  } catch {
    return '';
  }
}

function collectWorkflowOriginsLocal(def) {
  const origins = new Set();
  let hasNonHttpOrigin = false;
  const add = (raw) => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    const o = httpOriginOfLocal(raw);
    if (o) origins.add(o);
    else hasNonHttpOrigin = true;
  };
  if (def?.target?.origin) add(def.target.origin);
  if (def?.target?.route) add(def.target.route);
  for (const step of Array.isArray(def?.steps) ? def.steps : []) {
    if (!step || typeof step !== 'object') continue;
    if (step.origin) add(step.origin);
    if (step.urlTemplate) add(step.urlTemplate);
    if (step.expectedRoute) add(step.expectedRoute);
    if (step.urlPrefix) add(step.urlPrefix);
  }
  return { origins: [...origins], hasNonHttpOrigin };
}

function normalizeWorkflowAliasesLocal(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw Error('INVALID_TEST_CASE: aliases must be an array of short phrases.');
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw Error('INVALID_TEST_CASE: Each alias must be a non-empty string.');
    const cleaned = item.normalize('NFC').replace(/\s+/gu, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (!cleaned || [...cleaned].length > 40) {
      throw Error('INVALID_TEST_CASE: Each alias must be 1–40 characters without control characters.');
    }
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length > 12) {
      throw Error('INVALID_TEST_CASE: Use at most 12 aliases.');
    }
  }
  return out;
}

const WPS_ET_CLASS_RE_LOCAL = /^(?:xlmain|etmain|etframe|kwps[_-]?et|wps[_-]?et)/i;
const WPS_ET_TITLE_RE_LOCAL = /\.xlsx?\b|\.xlsm\b|\.et\b|\.csv\b|wps\s*表格|金山表格|spreadsheets/i;
const WPS_WPP_CLASS_RE_LOCAL = /^(?:wppmain|wppframe|pptframeclass|kwps[_-]?wpp|wps[_-]?wpp)/i;
const WPS_WPP_TITLE_RE_LOCAL = /\.pptx?\b|\.dps\b|wps\s*演示|金山演示|presentation/i;
const WPS_WRITER_CLASS_RE_LOCAL = /^(?:opusapp|wpsmain|wpsframe|kwps[_-]?wps|wps[_-]?writer)/i;
const WPS_WRITER_TITLE_RE_LOCAL = /\.docx?\b|\.wps\b|\.rtf\b|wps\s*文字|金山文字|writer/i;

function cleanExeBaseNameLocal(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return '';
  text = text.replace(/^win:/i, '');
  const hashIdx = text.indexOf('#');
  const head = hashIdx >= 0 ? text.slice(0, hashIdx) : text;
  const sub = hashIdx >= 0 ? text.slice(hashIdx + 1).trim().toLowerCase() : '';
  const base = path.win32.basename(head).replace(/\.exe$/i, '').trim().toLowerCase();
  if (!base || base.length > 120 || /[\x00-\x1f\x7f\\/:*?"<>|]/.test(base)) return '';
  if (sub && !/^[a-z0-9._-]{1,40}$/.test(sub)) return '';
  return sub ? `${base}#${sub}` : base;
}

function canonicalDesktopBaseLocal(base) {
  if (base === 'wechat' || base === 'weixin' || base === 'wechatappex' || base === 'weixinappex') {
    return 'wechat';
  }
  return base;
}

function normalizeDesktopAppKeyLocal({ processName = '', windowClass = '', windowTitle = '', childProcessName = '' } = {}) {
  const cleaned = cleanExeBaseNameLocal(processName);
  const childCleaned = cleanExeBaseNameLocal(childProcessName);
  const cls = String(windowClass ?? '').trim();
  const title = String(windowTitle ?? '').trim();

  if (!cleaned) {
    if (childCleaned && childCleaned !== 'applicationframehost') {
      return `win:${canonicalDesktopBaseLocal(childCleaned.split('#')[0])}`;
    }
    return null;
  }

  const [base, explicitSub = ''] = cleaned.split('#');

  if (base === 'applicationframehost') {
    const childBase = childCleaned.split('#')[0];
    if (childBase && childBase !== 'applicationframehost') {
      return `win:${canonicalDesktopBaseLocal(childBase)}`;
    }
    const lowerTitle = title.toLowerCase();
    if (lowerTitle === '计算器' || lowerTitle === 'calculator') return 'win:calculatorapp';
    if (lowerTitle === '设置' || lowerTitle === 'settings') return 'win:systemsettings';
    if (lowerTitle === 'microsoft store' || lowerTitle === '应用商店') return 'win:winstore.app';
    return 'win:applicationframehost';
  }

  if (base === 'et') return 'win:wps#et';
  if (base === 'wpp') return 'win:wps#wpp';

  if (base === 'wps' || base === 'wpsoffice') {
    if (explicitSub === 'et' || explicitSub === 'wpp') return `win:wps#${explicitSub}`;
    if (explicitSub === 'wps' || explicitSub === 'wpswriter') return 'win:wps#wpswriter';
    if (WPS_ET_CLASS_RE_LOCAL.test(cls) || WPS_ET_TITLE_RE_LOCAL.test(title)) return 'win:wps#et';
    if (WPS_WPP_CLASS_RE_LOCAL.test(cls) || WPS_WPP_TITLE_RE_LOCAL.test(title)) return 'win:wps#wpp';
    if (WPS_WRITER_CLASS_RE_LOCAL.test(cls) || WPS_WRITER_TITLE_RE_LOCAL.test(title)) return 'win:wps#wpswriter';
    return 'win:wps';
  }

  if (base === 'wechat' || base === 'weixin' || base === 'wechatappex' || base === 'weixinappex') return 'win:wechat';

  return explicitSub ? `win:${base}#${explicitSub}` : `win:${base}`;
}

export const WORKFLOWS_ROUTE = '/dsh-computer-use-win/api/workflows';

const REGULAR_BODY_LIMIT = 64 * 1024;
const IMPORT_BODY_LIMIT = 512 * 1024;
const PREVIEW_TTL_MS = 5 * 60 * 1000;
const MAX_PREVIEW_TOKENS = 64;
const MAX_JSON_DEPTH = 32;

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;
const VALID_PARAM_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const VALID_V2_STEP_TYPES = new Set(['navigate', 'click', 'set_value', 'wait_for', 'keypress', 'manual_barrier', 'wait_artifact']);
const VALID_DESKTOP_V2_STEP_TYPES = new Set([
  'desktop_launch',
  'desktop_activate_window',
  'desktop_click',
  'desktop_set_value',
  'desktop_keypress',
  'desktop_wait_for'
]);
const VALID_ALL_DRAFT_STEP_TYPES = new Set([...VALID_V2_STEP_TYPES, ...VALID_DESKTOP_V2_STEP_TYPES]);
const SUPPORTED_V2_WORKFLOW_KINDS = new Set(['browser_workflow', 'desktop_workflow', 'mixed_workflow']);
const PREVIEW_TOKEN_RE = /^wcu-preview-[a-f0-9]{48}$/;
const LOCAL_PATH_LEAK_RE = /(?:file:\/\/|[A-Za-z]:\\|\\\\[^\\\s]+\\|(?:^|["'\s])\/(?:Users|home)\/)/i;
const TRUST_EXEMPTION_KEYS = new Set([
  'trusted',
  'skipApproval',
  'autoApprove',
  'preApproved',
  'approved',
  'exempt',
  'bypassApproval',
  'verified',
  'file'
]);

const stableJson = (value) =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]))
      : item
  );

function sha256Hex(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}

function exactKeys(obj, allowed) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  return Object.keys(obj).every((key) => allowed.includes(key));
}

function checkMaxDepth(value, depth = 0) {
  if (depth > MAX_JSON_DEPTH) {
    throw Error(`WORKFLOW_IMPORT_INVALID: JSON exceeds maximum nesting depth (${MAX_JSON_DEPTH}).`);
  }
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) checkMaxDepth(item, depth + 1);
  } else {
    for (const key of Object.keys(value)) checkMaxDepth(value[key], depth + 1);
  }
}

function containsRawValueKey(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(containsRawValueKey);
  if (Object.hasOwn(node, 'value') || Object.hasOwn(node, 'rawValue') || Object.hasOwn(node, 'rawValues')) {
    return true;
  }
  for (const k of Object.keys(node)) {
    if (containsRawValueKey(node[k])) return true;
  }
  return false;
}

function caseFileFor(name, env) {
  const readable = Array.from(String(name).replace(/[^\p{L}\p{N}_-]+/gu, '-'))
    .slice(0, 36)
    .join('');
  return path.join(testCasesRoot(env), `case-${readable}-${sha256Hex(name)}.md`);
}

function draftFileFor(draftId, env) {
  return path.join(testCasesRoot(env), 'drafts', `${draftId}.json`);
}

function isValidSelector(sel) {
  return typeof sel === 'string' && sel.trim().length > 0 && sel.length <= MAX_SELECTOR_LENGTH && !/[\x00-\x1f\x7f]/.test(sel);
}

function isCleanName(text) {
  return (
    typeof text === 'string' &&
    text.trim().length > 0 &&
    text === text.trim() &&
    !/[\x00-\x1f\x7f]/.test(text) &&
    [...text].length <= 200
  );
}

async function isTrustedLoopbackRequest(request, { trustedRequest, trustTransport = false } = {}) {
  if (typeof trustedRequest !== 'function') {
    const { isTrustedLocalExperienceRequest } = await loadExperienceLearner();
    return isTrustedLocalExperienceRequest(request, { trustTransport });
  }
  if (!trustedRequest(request)) return false;
  const headers = request?.headers ?? {};
  const host = String(headers.host ?? '').trim();
  if (!host || !LOOPBACK_HOST_RE.test(host)) return false;
  if (headers['x-forwarded-for'] !== undefined || headers.forwarded !== undefined) return false;
  const remote = request?.socket?.remoteAddress ?? request?.connection?.remoteAddress;
  if (remote === undefined) return Boolean(trustTransport);
  return LOOPBACK_ADDRS.has(String(remote));
}

async function readJsonWithLimits(request) {
  const contentLength = Number(request?.headers?.['content-length']);
  if (Number.isFinite(contentLength) && contentLength > IMPORT_BODY_LIMIT) {
    throw Error('PAYLOAD_TOO_LARGE: request exceeds 512 KiB limit.');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > IMPORT_BODY_LIMIT) {
      throw Error('PAYLOAD_TOO_LARGE: request exceeds 512 KiB limit.');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  let parsed;
  try {
    parsed = JSON.parse(text || '{}');
  } catch {
    throw Error('INVALID_BODY: malformed JSON request body.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Error('INVALID_BODY: JSON body must be an object.');
  }
  const isImportOp = parsed.op === 'import-preview' || parsed.op === 'workflow-import-ref';
  if (!isImportOp && size > REGULAR_BODY_LIMIT) {
    throw Error('PAYLOAD_TOO_LARGE: regular operation payload exceeds 64 KiB limit.');
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Portable bundle export & validation (dsh-workflow-bundle/v1)
// ---------------------------------------------------------------------------

function slugifyFilename(name) {
  const slug = String(name ?? 'workflow')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || 'workflow';
}

function stripStepForExport(step) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) {
    throw Error('INVALID_TEST_CASE: invalid workflow step.');
  }
  if (containsRawValueKey(step)) {
    throw Error('INVALID_TEST_CASE: exported workflow step must not contain raw values.');
  }
  const cleanStep = {};
  for (const [k, v] of Object.entries(step)) {
    if (TRUST_EXEMPTION_KEYS.has(k) || k === 'value' || k === 'rawValue') continue;
    cleanStep[k] = v;
  }
  return cleanStep;
}

export function exportPortableWorkflowBundle(def) {
  if (!def || def.version !== 2 || !SUPPORTED_V2_WORKFLOW_KINDS.has(def.kind)) {
    throw Error('INVALID_TEST_CASE: portable export requires a saved v2 workflow.');
  }
  const { origins, hasNonHttpOrigin } = collectWorkflowOriginsLocal(def);
  if (hasNonHttpOrigin || def.target?.origin === 'file://') {
    throw Error('INVALID_TEST_CASE: workflows referencing local file:// paths cannot be exported.');
  }
  const steps = (def.steps ?? []).map(stripStepForExport);
  const parameters = (Array.isArray(def.parameters) ? def.parameters : []).map((p) => ({
    key: p.key,
    ...(p.displayLabel ? { displayLabel: p.displayLabel } : {}),
    ...(p.description ? { description: p.description } : {}),
    inputType: p.inputType || 'text',
    sensitive: p.sensitive === true,
    required: p.required !== false,
    ...(p.piiMask ? { piiMask: p.piiMask } : {}),
    ...(Array.isArray(p.enum) ? { enum: p.enum } : {}),
    ...(Number.isInteger(p.maxLen) ? { maxLen: p.maxLen } : {})
  }));

  const wfKind = def.kind;
  const targetObj =
    wfKind === 'browser_workflow'
      ? {
          kind: 'browser',
          origin: def.target?.origin || '',
          ...(def.target?.route ? { route: def.target.route } : {}),
          ...(def.target?.routeQueryOrHashRedacted ? { routeQueryOrHashRedacted: true } : {}),
          ...(def.target?.titleHint ? { titleHint: def.target.titleHint } : {})
        }
      : {
          kind: def.target?.kind || (wfKind === 'mixed_workflow' ? 'mixed' : 'desktop'),
          ...(def.target?.origin ? { origin: def.target.origin } : {}),
          ...(def.target?.route ? { route: def.target.route } : {}),
          ...(def.target?.routeQueryOrHashRedacted ? { routeQueryOrHashRedacted: true } : {}),
          ...(def.target?.titleHint ? { titleHint: def.target.titleHint } : {})
        };

  const body = {
    schemaVersion: 'dsh-workflow-bundle/v1',
    exportedAt: new Date().toISOString(),
    workflow: {
      version: 2,
      kind: wfKind,
      name: def.name,
      ...(def.description ? { description: def.description } : {}),
      ...(wfKind !== 'browser_workflow' && Array.isArray(def.surfaces) && def.surfaces.length ? { surfaces: def.surfaces } : {}),
      ...(wfKind !== 'browser_workflow' && Array.isArray(def.desktopApps) && def.desktopApps.length ? { desktopApps: def.desktopApps } : {}),
      ...(wfKind !== 'browser_workflow' && Array.isArray(def.artifacts) && def.artifacts.length ? { artifacts: def.artifacts } : {}),
      target: targetObj,
      ...(def.viewport ? { viewport: def.viewport } : {}),
      ...(Array.isArray(def.aliases) && def.aliases.length ? { aliases: def.aliases } : {}),
      parameters,
      steps
    },
    origins
  };

  const serialized = JSON.stringify(body);
  if (containsRawValueKey(body.workflow.steps)) {
    throw Error('INVALID_TEST_CASE: exported bundle failed zero-plaintext assertion.');
  }
  if (LOCAL_PATH_LEAK_RE.test(serialized)) {
    throw Error('INVALID_TEST_CASE: exported bundle contains disallowed local machine path.');
  }

  return {
    filename: `${slugifyFilename(def.name)}.dsh-workflow.json`,
    bundle: {
      ...body,
      bundleDigest: sha256Hex(stableJson(body))
    }
  };
}

function validateAndSanitizeImportedSteps(rawSteps) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0 || rawSteps.length > MAX_WORKFLOW_STEPS) {
    throw Error(`WORKFLOW_IMPORT_INVALID: workflow must have 1..${MAX_WORKFLOW_STEPS} steps.`);
  }
  const cleanSteps = [];
  for (const [idx, raw] of rawSteps.entries()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw Error(`WORKFLOW_IMPORT_INVALID: step ${idx + 1} must be an object.`);
    }
    if (containsRawValueKey(raw)) {
      throw Error(`WORKFLOW_IMPORT_INVALID: step ${idx + 1} contains forbidden raw value field.`);
    }
    if (!VALID_ALL_DRAFT_STEP_TYPES.has(raw.type)) {
      throw Error(`WORKFLOW_IMPORT_UNSUPPORTED_STEP: step ${idx + 1} (${String(raw.type)}) is not supported.`);
    }
    const step = {};
    for (const [k, v] of Object.entries(raw)) {
      if (TRUST_EXEMPTION_KEYS.has(k)) continue;
      step[k] = v;
    }

    // Validate expectedRoute (must be http/https only for portable imports)
    if (step.expectedRoute !== undefined) {
      let sanitized;
      try {
        sanitized = sanitizeUrlForWorkflow(step.expectedRoute);
      } catch (err) {
        throw Error(`WORKFLOW_IMPORT_INVALID: step ${idx + 1} (${err.message})`);
      }
      if (sanitized.origin === 'file://') {
        throw Error(`WORKFLOW_IMPORT_INVALID: step ${idx + 1} file:// routes are forbidden in portable bundles.`);
      }
      step.expectedRoute = sanitized.urlTemplate;
    }

    if (step.fallbackSelectors !== undefined) {
      if (!Array.isArray(step.fallbackSelectors) || step.fallbackSelectors.length > 3 || !step.fallbackSelectors.every(isValidSelector)) {
        throw Error(`WORKFLOW_IMPORT_INVALID: invalid fallbackSelectors at step ${idx + 1}.`);
      }
    }

    switch (step.type) {
      case 'navigate': {
        if (typeof step.urlTemplate !== 'string' || !step.urlTemplate.trim()) {
          throw Error(`WORKFLOW_IMPORT_INVALID: step ${idx + 1} navigate requires urlTemplate.`);
        }
        let sanitized;
        try {
          sanitized = sanitizeUrlForWorkflow(step.urlTemplate);
        } catch (err) {
          throw Error(`WORKFLOW_IMPORT_INVALID: step ${idx + 1} (${err.message})`);
        }
        if (sanitized.origin === 'file://') {
          throw Error(`WORKFLOW_IMPORT_INVALID: step ${idx + 1} file:// URLs are forbidden in portable bundles.`);
        }
        step.urlTemplate = sanitized.urlTemplate;
        step.origin = sanitized.origin;
        if (sanitized.queryOrHashRedacted) step.queryOrHashRedacted = true;
        break;
      }
      case 'click': {
        if (!isValidSelector(step.selector)) {
          throw Error(`WORKFLOW_IMPORT_INVALID: step ${idx + 1} click requires a valid selector.`);
        }
        if (step.clickCount !== undefined && ![1, 2].includes(step.clickCount)) {
          throw Error(`WORKFLOW_IMPORT_INVALID: invalid clickCount at step ${idx + 1}.`);
        }
        // NEVER inherit untrusted click exemptions from external bundles.
        const risk = classifyWorkflowClickRisk({
          selector: step.selector,
          fallbackSelectors: step.fallbackSelectors,
          textHint: step.textHint
        });
        step.risky = true;
        step.riskReason = step.riskReason || risk.riskReason;
        break;
      }
      case 'set_value': {
        if (!isValidSelector(step.selector)) {
          throw Error(`WORKFLOW_IMPORT_INVALID: step ${idx + 1} set_value requires a valid selector.`);
        }
        const hasKey = typeof step.inputKey === 'string' && VALID_PARAM_KEY_RE.test(step.inputKey);
        const hasArt = typeof step.valueFrom === 'string' && /^\$artifact:(?:download|extract)_[1-9][0-9]?$/.test(step.valueFrom);
        if (!hasKey && !hasArt) {
          throw Error(`WORKFLOW_IMPORT_INVALID: step ${idx + 1} requires a valid inputKey or valueFrom.`);
        }
        step.sensitive = step.sensitive === true;
        if (!hasArt) {
          step.required = step.required !== false;
        }
        break;
      }
      case 'wait_for': {
        if (!step.selector && !step.urlPrefix) {
          throw Error(`WORKFLOW_IMPORT_INVALID: step ${idx + 1} wait_for requires selector or urlPrefix.`);
        }
        if (step.selector !== undefined && !isValidSelector(step.selector)) {
          throw Error(`WORKFLOW_IMPORT_INVALID: invalid selector at step ${idx + 1}.`);
        }
        if (step.urlPrefix !== undefined) {
          let sanitized;
          try {
            sanitized = sanitizeUrlForWorkflow(step.urlPrefix);
          } catch (err) {
            throw Error(`WORKFLOW_IMPORT_INVALID: step ${idx + 1} (${err.message})`);
          }
          if (sanitized.origin === 'file://') {
            throw Error(`WORKFLOW_IMPORT_INVALID: step ${idx + 1} file:// urlPrefix is forbidden.`);
          }
          step.urlPrefix = sanitized.urlTemplate;
        }
        if (step.timeoutMs !== undefined && (!Number.isInteger(step.timeoutMs) || step.timeoutMs < 100 || step.timeoutMs > 60000)) {
          throw Error(`WORKFLOW_IMPORT_INVALID: invalid timeoutMs at step ${idx + 1}.`);
        }
        break;
      }
      case 'keypress': {
        if (step.key !== 'Enter') {
          throw Error(`WORKFLOW_IMPORT_UNSUPPORTED_STEP: step ${idx + 1} only Enter keypress is supported.`);
        }
        if (step.selector !== undefined && !isValidSelector(step.selector)) {
          throw Error(`WORKFLOW_IMPORT_INVALID: invalid selector at step ${idx + 1}.`);
        }
        step.risky = true;
        step.riskReason = step.riskReason || 'enter_keypress_submit';
        break;
      }
      case 'manual_barrier': {
        if (typeof step.reason !== 'string' || !step.reason.trim()) {
          throw Error(`WORKFLOW_IMPORT_INVALID: step ${idx + 1} manual_barrier requires reason.`);
        }
        break;
      }
      case 'wait_artifact': {
        const slot = String(step.slot ?? step.producesArtifact?.slot ?? '');
        if (!/^(?:download|extract)_[1-9][0-9]?$/.test(slot)) {
          throw Error(`WORKFLOW_IMPORT_INVALID: step ${idx + 1} wait_artifact requires valid slot.`);
        }
        break;
      }
      case 'desktop_launch': {
        if (!step.launchTarget && !step.processName && !step.appKey) {
          throw Error(`WORKFLOW_IMPORT_INVALID: step ${idx + 1} desktop_launch requires target.`);
        }
        if (LOCAL_PATH_LEAK_RE.test(JSON.stringify(step))) {
          throw Error(`WORKFLOW_IMPORT_INVALID: step ${idx + 1} contains disallowed local path.`);
        }
        step.surface = 'desktop';
        step.risky = true;
        step.riskReason = step.riskReason || 'desktop_launch';
        break;
      }
      case 'desktop_activate_window': {
        if (!step.windowSpec && !step.appKey && !step.processName) {
          throw Error(`WORKFLOW_IMPORT_INVALID: step ${idx + 1} desktop_activate_window requires windowSpec.`);
        }
        step.surface = 'desktop';
        break;
      }
      case 'desktop_click': {
        if (!step.uiaBundle && !step.windowSpec && !step.appKey) {
          throw Error(`WORKFLOW_IMPORT_INVALID: step ${idx + 1} desktop_click requires uiaBundle or windowSpec.`);
        }
        step.surface = 'desktop';
        step.risky = true;
        step.riskReason = step.riskReason || 'desktop_interactive_click';
        break;
      }
      case 'desktop_set_value': {
        const hasKey = typeof step.inputKey === 'string' && VALID_PARAM_KEY_RE.test(step.inputKey);
        const hasArt = typeof step.valueFrom === 'string' && /^\$artifact:(?:download|extract)_[1-9][0-9]?$/.test(step.valueFrom);
        if (!hasKey && !hasArt) {
          throw Error(`WORKFLOW_IMPORT_INVALID: step ${idx + 1} desktop_set_value requires inputKey or valueFrom.`);
        }
        step.surface = 'desktop';
        step.risky = true;
        step.riskReason = step.riskReason || (hasArt ? 'desktop_artifact_input' : 'desktop_form_input_write');
        break;
      }
      case 'desktop_keypress': {
        if (typeof step.key !== 'string' || !step.key.trim() || step.key.length > 40) {
          throw Error(`WORKFLOW_IMPORT_INVALID: step ${idx + 1} desktop_keypress requires valid key.`);
        }
        step.surface = 'desktop';
        step.risky = true;
        step.riskReason = step.riskReason || 'desktop_shortcut_keypress';
        break;
      }
      case 'desktop_wait_for': {
        step.surface = 'desktop';
        break;
      }
    }
    cleanSteps.push(step);
  }
  return cleanSteps;
}

export function validatePortableWorkflowBundle(rawInput, { title, description, now = Date.now() } = {}) {
  let parsed = rawInput;
  if (typeof rawInput === 'string') {
    if (Buffer.byteLength(rawInput, 'utf8') > IMPORT_BODY_LIMIT) {
      throw Error('PAYLOAD_TOO_LARGE: portable bundle exceeds 512 KiB.');
    }
    try {
      parsed = JSON.parse(rawInput);
    } catch {
      throw Error('WORKFLOW_IMPORT_INVALID: invalid portable bundle JSON.');
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Error('WORKFLOW_IMPORT_INVALID: portable bundle must be a JSON object.');
  }
  checkMaxDepth(parsed);
  if (parsed.schemaVersion !== 'dsh-workflow-bundle/v1') {
    throw Error('WORKFLOW_IMPORT_INVALID: unsupported portable bundle schemaVersion.');
  }
  const wf = parsed.workflow;
  if (!wf || typeof wf !== 'object' || Array.isArray(wf) || wf.version !== 2 || !SUPPORTED_V2_WORKFLOW_KINDS.has(wf.kind)) {
    throw Error('WORKFLOW_IMPORT_INVALID: missing valid v2 workflow payload.');
  }
  if (containsRawValueKey(wf.steps)) {
    throw Error('WORKFLOW_IMPORT_INVALID: portable bundle steps must not contain raw values.');
  }
  if (LOCAL_PATH_LEAK_RE.test(JSON.stringify(wf))) {
    throw Error('WORKFLOW_IMPORT_INVALID: portable bundle contains disallowed local machine path.');
  }
  if (typeof parsed.bundleDigest === 'string' && parsed.bundleDigest) {
    const withoutDigest = { ...parsed };
    delete withoutDigest.bundleDigest;
    const expected = sha256Hex(stableJson(withoutDigest));
    if (expected !== parsed.bundleDigest) {
      throw Error('WORKFLOW_IMPORT_INVALID: portable bundle digest verification failed.');
    }
  }

  const cleanSteps = validateAndSanitizeImportedSteps(wf.steps);
  const firstNav = cleanSteps.find((s) => s.type === 'navigate');
  let expectedOrigin = '';
  let expectedRoute = '';
  if (wf.target?.origin) {
    const sanitizedTarget = sanitizeUrlForWorkflow(wf.target.route || wf.target.origin);
    if (sanitizedTarget.origin === 'file://') {
      throw Error('WORKFLOW_IMPORT_INVALID: file:// target origin is forbidden in portable bundles.');
    }
    expectedOrigin = sanitizedTarget.origin;
    expectedRoute = wf.target?.route ? sanitizedTarget.urlTemplate : '';
  } else if (firstNav) {
    expectedOrigin = firstNav.origin;
    expectedRoute = firstNav.urlTemplate;
  }

  const baseDraft = createDraftObject({
    source: 'recorded',
    title: title || wf.name || 'Imported workflow',
    description: description ?? wf.description,
    expectedOrigin,
    expectedRoute,
    expectedRouteQueryOrHashRedacted: Boolean(wf.target?.routeQueryOrHashRedacted || firstNav?.queryOrHashRedacted),
    expectedTitleHint: wf.target?.titleHint,
    viewport: wf.viewport,
    steps: cleanSteps,
    now: new Date(now)
  });
  const importedDraftKind =
    wf.kind === 'mixed_workflow'
      ? 'mixed_workflow_draft'
      : wf.kind === 'desktop_workflow'
        ? 'desktop_workflow_draft'
        : 'browser_workflow_draft';
  const draft = importedDraftKind === 'browser_workflow_draft'
    ? baseDraft
    : {
        ...baseDraft,
        kind: importedDraftKind,
        ...(Array.isArray(wf.surfaces) && wf.surfaces.length ? { surfaces: wf.surfaces } : { surfaces: wf.kind === 'mixed_workflow' ? ['browser', 'desktop'] : ['desktop'] }),
        ...(Array.isArray(wf.desktopApps) && wf.desktopApps.length ? { desktopApps: wf.desktopApps } : {}),
        ...(Array.isArray(wf.artifacts) && wf.artifacts.length ? { artifacts: wf.artifacts } : {})
      };

  // Carry sanitized non-sensitive parameter metadata & aliases cleanly.
  if (Array.isArray(wf.parameters)) {
    const byKey = new Map(draft.parameters.map((p) => [p.key, p]));
    for (const p of wf.parameters) {
      const target = byKey.get(p?.key);
      if (!target) continue;
      if (typeof p.displayLabel === 'string') target.displayLabel = cleanTextHint(p.displayLabel, 80);
      if (typeof p.description === 'string') target.description = cleanTextHint(p.description, 200);
      if (typeof p.required === 'boolean') target.required = p.required;
      if (p.sensitive === true) target.sensitive = true;
    }
  }
  const suggestedName = isCleanName(wf.name) ? wf.name : draft.title;
  const aliases = Array.isArray(wf.aliases) ? normalizeWorkflowAliasesLocal(wf.aliases) : [];
  return { draft, suggestedName, aliases };
}

// ---------------------------------------------------------------------------
// Step & parameter patch applier (shared by draft-edit and workflow-edit)
// ---------------------------------------------------------------------------

async function applyStepsAndParamPatch(currentSteps, currentParams, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw Error('INVALID_BODY: patch must be an object.');
  }
  const { INTERACTIVE_TARGET_ROLES, isSensitiveQueryKey, isStepEligibleForReadonlyNav } = await loadWorkflowHealing();
  let steps = currentSteps.map((s) => structuredClone(s));

  // 1. Remove steps (1-based indices)
  if (patch.removeSteps !== undefined) {
    if (!Array.isArray(patch.removeSteps)) throw Error('INVALID_TEST_CASE: removeSteps must be an array.');
    const toRemove = new Set();
    for (const idx of patch.removeSteps) {
      if (!Number.isInteger(idx) || idx < 1 || idx > steps.length) {
        throw Error(`INVALID_TEST_CASE: removeSteps index ${idx} out of range.`);
      }
      toRemove.add(idx - 1);
    }
    steps = steps.filter((_s, i) => !toRemove.has(i));
    if (!steps.length) throw Error('INVALID_TEST_CASE: workflow must retain at least 1 step.');
  }

  // 2. Reorder steps (1-based permutation of remaining steps)
  if (patch.stepOrder !== undefined) {
    if (!Array.isArray(patch.stepOrder) || patch.stepOrder.length !== steps.length) {
      throw Error('INVALID_TEST_CASE: stepOrder must be a permutation of remaining steps.');
    }
    const seen = new Set();
    const reordered = [];
    for (const idx of patch.stepOrder) {
      if (!Number.isInteger(idx) || idx < 1 || idx > steps.length || seen.has(idx)) {
        throw Error('INVALID_TEST_CASE: invalid stepOrder permutation.');
      }
      seen.add(idx);
      reordered.push(steps[idx - 1]);
    }
    steps = reordered;
  }

  // 3. Per-step patches
  if (patch.stepPatches !== undefined) {
    if (!Array.isArray(patch.stepPatches)) throw Error('INVALID_TEST_CASE: stepPatches must be an array.');
    for (const sp of patch.stepPatches) {
      if (!sp || typeof sp !== 'object' || Array.isArray(sp)) {
        throw Error('INVALID_TEST_CASE: invalid stepPatch entry.');
      }
      if (containsRawValueKey(sp)) {
        throw Error('INVALID_TEST_CASE: stepPatch must never contain raw values.');
      }
      if (
        !exactKeys(sp, [
          'stepIndex',
          'selector',
          'fallbackSelectors',
          'selectorBundle',
          'uiaBundle',
          'actionIntent',
          'risky',
          'riskReason',
          'queryParams',
          'targetTextParam',
          'textHint',
          'labelHint'
        ])
      ) {
        throw Error('INVALID_TEST_CASE: unsupported field in stepPatch.');
      }
      if (!Number.isInteger(sp.stepIndex) || sp.stepIndex < 0 || sp.stepIndex >= steps.length) {
        throw Error(`INVALID_TEST_CASE: stepPatch stepIndex ${sp.stepIndex} out of range.`);
      }
      const target = steps[sp.stepIndex];
      if (sp.selector !== undefined) {
        if (!isValidSelector(sp.selector)) throw Error('INVALID_TEST_CASE: invalid selector in stepPatch.');
        target.selector = sp.selector.trim();
      }
      if (sp.fallbackSelectors !== undefined) {
        if (!Array.isArray(sp.fallbackSelectors) || sp.fallbackSelectors.length > 3 || !sp.fallbackSelectors.every(isValidSelector)) {
          throw Error('INVALID_TEST_CASE: invalid fallbackSelectors in stepPatch.');
        }
        target.fallbackSelectors = sp.fallbackSelectors.map((s) => s.trim());
      }
      if (sp.selectorBundle !== undefined) {
        if (!sp.selectorBundle || typeof sp.selectorBundle !== 'object' || containsRawValueKey(sp.selectorBundle)) {
          throw Error('INVALID_TEST_CASE: invalid selectorBundle in stepPatch.');
        }
        target.selectorBundle = sp.selectorBundle;
      }
      if (sp.uiaBundle !== undefined) {
        const isDesk = target.surface === 'desktop' || VALID_DESKTOP_V2_STEP_TYPES.has(target.type);
        if (
          !isDesk ||
          !sp.uiaBundle ||
          typeof sp.uiaBundle !== 'object' ||
          Array.isArray(sp.uiaBundle) ||
          containsRawValueKey(sp.uiaBundle) ||
          LOCAL_PATH_LEAK_RE.test(JSON.stringify(sp.uiaBundle))
        ) {
          throw Error('INVALID_TEST_CASE: invalid uiaBundle in stepPatch.');
        }
        target.uiaBundle = sp.uiaBundle;
      }
      if (sp.textHint !== undefined) {
        const cleaned = cleanTextHint(sp.textHint, 80);
        if (cleaned) target.textHint = cleaned;
        else delete target.textHint;
      }
      if (sp.labelHint !== undefined && target.sensitive !== true) {
        const cleaned = cleanTextHint(sp.labelHint, 80);
        if (cleaned) target.labelHint = cleaned;
        else delete target.labelHint;
      }
      if (sp.queryParams !== undefined) {
        if (target.type !== 'navigate') {
          throw Error('INVALID_TEST_CASE: queryParams is only allowed on navigate steps.');
        }
        if (!Array.isArray(sp.queryParams) || sp.queryParams.length > 16) {
          throw Error('INVALID_TEST_CASE: queryParams must be an array of at most 16 items.');
        }
        for (const qp of sp.queryParams) {
          if (!qp || typeof qp !== 'object' || Array.isArray(qp)) {
            throw Error('INVALID_TEST_CASE: invalid queryParams item in stepPatch.');
          }
          if (typeof qp.name !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(qp.name) || isSensitiveQueryKey(qp.name)) {
            throw Error(`INVALID_TEST_CASE: forbidden or invalid query parameter name "${String(qp.name)}".`);
          }
          if (qp.paramKey !== undefined && (!VALID_PARAM_KEY_RE.test(String(qp.paramKey)) || isSensitiveQueryKey(qp.paramKey))) {
            throw Error(`INVALID_TEST_CASE: forbidden or invalid query paramKey "${String(qp.paramKey)}".`);
          }
        }
        target.queryParams = sp.queryParams;
        delete target.queryOrHashRedacted;
      }
      if (sp.targetTextParam !== undefined) {
        if (target.type !== 'click') {
          throw Error('INVALID_TEST_CASE: targetTextParam is only allowed on click steps.');
        }
        const ttp = sp.targetTextParam;
        if (!ttp || typeof ttp !== 'object' || Array.isArray(ttp)) {
          throw Error('INVALID_TEST_CASE: invalid targetTextParam.');
        }
        if (!VALID_PARAM_KEY_RE.test(String(ttp.paramKey ?? ''))) {
          throw Error('INVALID_TEST_CASE: invalid targetTextParam.paramKey.');
        }
        if (!INTERACTIVE_TARGET_ROLES.has(String(ttp.role ?? '').toLowerCase().trim())) {
          throw Error('INVALID_TEST_CASE: targetTextParam.role is not in interactive whitelist.');
        }
        target.targetTextParam = ttp;
      }

      const NEVER_READONLY_TYPES = new Set([
        'set_value',
        'desktop_set_value',
        'keypress',
        'desktop_keypress',
        'desktop_launch',
        'manual_barrier'
      ]);
      const CLICK_LIKE_TYPES = new Set([
        'click',
        'double_click',
        'invoke',
        'desktop_click',
        'desktop_double_click',
        'desktop_invoke'
      ]);
      const canClearRiskForTarget = (stepObj) => {
        if (NEVER_READONLY_TYPES.has(stepObj.type)) return false;
        if (stepObj.isSubmit === true || stepObj.mutatesState === true || stepObj.sensitive === true || stepObj.isPassword === true) {
          return false;
        }
        if (String(stepObj.inputType ?? '').trim().toLowerCase() === 'file') return false;
        if (stepObj.artifactArg || stepObj.valueFrom) return false;
        if (CLICK_LIKE_TYPES.has(stepObj.type)) {
          return isStepEligibleForReadonlyNav(stepObj);
        }
        return ['navigate', 'wait_for', 'wait_artifact', 'desktop_activate_window', 'desktop_wait_for'].includes(stepObj.type);
      };

      if (sp.actionIntent !== undefined) {
        if (!['readonly_nav', 'write_or_risky'].includes(sp.actionIntent)) {
          throw Error('INVALID_TEST_CASE: invalid actionIntent.');
        }
        if (sp.actionIntent === 'readonly_nav') {
          if (NEVER_READONLY_TYPES.has(target.type)) {
            throw Error('INVALID_TEST_CASE: cannot mark write, launch, or barrier step as readonly_nav.');
          }
          if (!canClearRiskForTarget(target)) {
            throw Error('INVALID_TEST_CASE: cannot mark risky, destructive, submit, or upload step as readonly_nav.');
          }
          target.actionIntent = 'readonly_nav';
          target.risky = false;
          delete target.riskReason;
        } else {
          target.actionIntent = 'write_or_risky';
          if (CLICK_LIKE_TYPES.has(target.type)) {
            target.risky = true;
          }
        }
      }
      if (sp.risky !== undefined) {
        if (typeof sp.risky !== 'boolean') {
          throw Error('INVALID_TEST_CASE: risky must be boolean in stepPatch.');
        }
        if (sp.risky === false) {
          if (target.actionIntent !== 'readonly_nav' || !canClearRiskForTarget(target)) {
            throw Error('INVALID_TEST_CASE: clearing risky is only allowed for safe readonly_nav steps without destructive/submit/upload semantics.');
          }
          target.risky = false;
          delete target.riskReason;
        } else {
          target.risky = true;
        }
      }
      if (sp.riskReason !== undefined) {
        const clearingReason = sp.riskReason === null || sp.riskReason === '';
        if (clearingReason) {
          if (target.actionIntent !== 'readonly_nav' || !canClearRiskForTarget(target)) {
            throw Error('INVALID_TEST_CASE: clearing riskReason is only allowed for safe readonly_nav steps without destructive/submit/upload semantics.');
          }
          delete target.riskReason;
          target.risky = false;
        } else if (typeof sp.riskReason === 'string') {
          if (sp.risky === false) {
            throw Error('INVALID_TEST_CASE: cannot set riskReason while clearing risky.');
          }
          const cleanedReason = cleanTextHint(sp.riskReason, 80);
          if (!cleanedReason) throw Error('INVALID_TEST_CASE: invalid riskReason in stepPatch.');
          target.riskReason = cleanedReason;
        } else {
          throw Error('INVALID_TEST_CASE: invalid riskReason in stepPatch.');
        }
      }
    }
  }

  // 4. Parameter renames ({ oldKey: newKey })
  const renameMap = new Map();
  if (patch.parameterRenames !== undefined) {
    if (!patch.parameterRenames || typeof patch.parameterRenames !== 'object' || Array.isArray(patch.parameterRenames)) {
      throw Error('INVALID_TEST_CASE: parameterRenames must be an object.');
    }
    const existingKeys = new Set();
    for (const s of steps) {
      if ((s.type === 'set_value' || s.type === 'desktop_set_value') && s.inputKey) {
        existingKeys.add(s.inputKey);
      }
      if (Array.isArray(s.queryParams)) {
        for (const qp of s.queryParams) {
          if (qp?.paramKey) existingKeys.add(qp.paramKey);
        }
      }
      if (s.targetTextParam?.paramKey) {
        existingKeys.add(s.targetTextParam.paramKey);
      }
    }
    const targetKeys = new Set();
    for (const [oldKey, newKey] of Object.entries(patch.parameterRenames)) {
      if (!VALID_PARAM_KEY_RE.test(oldKey) || !VALID_PARAM_KEY_RE.test(String(newKey ?? ''))) {
        throw Error(`INVALID_TEST_CASE: invalid parameter rename "${oldKey}" -> "${newKey}".`);
      }
      if (targetKeys.has(newKey)) {
        throw Error(`INVALID_TEST_CASE: duplicate target parameter key "${newKey}".`);
      }
      targetKeys.add(newKey);
      renameMap.set(oldKey, newKey);
    }
    // Check collision with untouched existing keys
    for (const key of existingKeys) {
      if (!renameMap.has(key) && targetKeys.has(key)) {
        throw Error(`INVALID_TEST_CASE: parameter key "${key}" already exists.`);
      }
    }
    for (const step of steps) {
      if ((step.type === 'set_value' || step.type === 'desktop_set_value') && renameMap.has(step.inputKey)) {
        step.inputKey = renameMap.get(step.inputKey);
      }
      if (Array.isArray(step.queryParams)) {
        for (const qp of step.queryParams) {
          if (qp?.paramKey && renameMap.has(qp.paramKey)) {
            qp.paramKey = renameMap.get(qp.paramKey);
          }
        }
      }
      if (step.targetTextParam?.paramKey && renameMap.has(step.targetTextParam.paramKey)) {
        step.targetTextParam.paramKey = renameMap.get(step.targetTextParam.paramKey);
      }
    }
  }

  // 5. Rebuild parameters & merge metadata overrides (never downgrade sensitive: true)
  const prevParamByKey = new Map();
  for (const p of Array.isArray(currentParams) ? currentParams : []) {
    if (!p?.key) continue;
    const mappedKey = renameMap.get(p.key) ?? p.key;
    prevParamByKey.set(mappedKey, p);
  }
  const parameters = buildDraftParameters(steps).map((p) => {
    const prev = prevParamByKey.get(p.key);
    return {
      ...p,
      ...(prev?.displayLabel ? { displayLabel: prev.displayLabel } : {}),
      ...(prev?.description ? { description: prev.description } : {}),
      sensitive: p.sensitive === true || prev?.sensitive === true
    };
  });

  if (patch.parameters !== undefined) {
    if (!patch.parameters || typeof patch.parameters !== 'object' || Array.isArray(patch.parameters)) {
      throw Error('INVALID_TEST_CASE: parameters overrides must be an object.');
    }
    for (const param of parameters) {
      const override = patch.parameters[param.key];
      if (!override || typeof override !== 'object' || Array.isArray(override)) continue;
      if (override.sensitive === false && param.sensitive === true) {
        throw Error(`INVALID_TEST_CASE: cannot downgrade sensitive parameter "${param.key}".`);
      }
      if (typeof override.displayLabel === 'string') {
        param.displayLabel = cleanTextHint(override.displayLabel, 80);
      }
      if (typeof override.description === 'string') {
        param.description = cleanTextHint(override.description, 200);
      }
      if (typeof override.required === 'boolean') {
        param.required = override.required;
        syncParamRequiredToSteps(steps, param.key, override.required);
      }
    }
  }

  return { steps, parameters };
}

function syncParamRequiredToSteps(steps, paramKey, requiredBool) {
  if (!Array.isArray(steps) || !paramKey || typeof requiredBool !== 'boolean') return;
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    if ((step.type === 'set_value' || step.type === 'desktop_set_value') && step.inputKey === paramKey) {
      step.required = requiredBool;
    } else if (step.type === 'navigate' && Array.isArray(step.queryParams)) {
      for (const qp of step.queryParams) {
        if (qp && qp.paramKey === paramKey) {
          qp.required = requiredBool;
        }
      }
    } else if (step.type === 'click' && step.targetTextParam && step.targetTextParam.paramKey === paramKey) {
      step.targetTextParam.required = requiredBool;
    }
  }
}

function recomputeWorkflowDerivedMetadata(steps, prevArtifacts = []) {
  const prevKindBySlot = new Map();
  for (const item of Array.isArray(prevArtifacts) ? prevArtifacts : []) {
    if (item?.slot && typeof item.kind === 'string' && item.kind) {
      prevKindBySlot.set(item.slot, item.kind);
    }
  }
  const slotMap = new Map();
  const consumerRefs = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const stepNum = i + 1;
    const prodSlot = step?.producesArtifact?.slot || (step?.type === 'wait_artifact' ? step.slot : '');
    if (prodSlot && ARTIFACT_SLOT_NAME_RE.test(String(prodSlot))) {
      const slot = ARTIFACT_SLOT_NAME_RE.exec(String(prodSlot))[1];
      const exts = Array.isArray(step?.producesArtifact?.allowedExtensions)
        ? step.producesArtifact.allowedExtensions
        : (Array.isArray(step?.allowedExtensions) ? step.allowedExtensions : []);
      const rec = slotMap.get(slot) ?? {
        slot,
        kind: step?.producesArtifact?.kind || prevKindBySlot.get(slot) || 'downloaded_file',
        producerStep: stepNum,
        consumerSteps: [],
        allowedExtensions: []
      };
      rec.producerStep = stepNum;
      rec.allowedExtensions = [...new Set([...rec.allowedExtensions, ...exts])];
      slotMap.set(slot, rec);
    }
    const consumerRaw = step?.artifactArg?.ref ?? step?.valueFrom ?? '';
    const consumerMatch = ARTIFACT_SLOT_NAME_RE.exec(String(consumerRaw).trim());
    if (consumerMatch) {
      consumerRefs.push({ slot: consumerMatch[1], stepNum });
    }
  }

  for (const { slot, stepNum } of consumerRefs) {
    const rec = slotMap.get(slot);
    if (!rec) {
      throw Error(`INVALID_TEST_CASE: step ${stepNum} references missing artifact slot "${slot}" (producer step removed).`);
    }
    if (stepNum <= rec.producerStep) {
      throw Error(`INVALID_TEST_CASE: step ${stepNum} consumes artifact slot "${slot}" before producer step ${rec.producerStep}.`);
    }
    rec.consumerSteps.push(stepNum);
  }

  const desktopAppMap = new Map();
  let hasDesktop = false;
  let hasBrowser = false;
  for (const s of steps) {
    if (!s || typeof s !== 'object') continue;
    const isDesk = s.surface === 'desktop' || VALID_DESKTOP_V2_STEP_TYPES.has(s.type);
    if (isDesk) {
      hasDesktop = true;
      const ws = s.windowSpec || s.waitForWindow || s.uiaBundle?.windowSpec;
      const key = s.appKey || ws?.appKey || (s.processName ? `win:${s.processName}` : '');
      if (key && !desktopAppMap.has(key)) {
        desktopAppMap.set(key, {
          appKey: key,
          ...(ws?.processName || s.processName ? { processName: ws?.processName || s.processName } : {}),
          ...(ws?.windowClass ? { windowClass: ws.windowClass } : {}),
          ...(ws?.titlePattern ? { titlePattern: ws.titlePattern } : {}),
          ...(ws?.frameworkId ? { frameworkId: ws.frameworkId } : {})
        });
      }
    } else if (s.type !== 'manual_barrier' && (s.type !== 'wait_artifact' || s.surface === 'browser')) {
      hasBrowser = true;
    }
  }
  const surfaces = [];
  if (hasBrowser) surfaces.push('browser');
  if (hasDesktop) surfaces.push('desktop');
  return {
    artifacts: [...slotMap.values()],
    desktopApps: [...desktopAppMap.values()],
    surfaces,
    hasDesktop,
    hasBrowser
  };
}

function buildImportPermissionsSummary(draft, suggestedName, existingNames) {
  const pseudoDef = {
    target: { origin: draft.expectedOrigin || '', route: draft.expectedRoute || '' },
    steps: draft.steps ?? []
  };
  const { origins } = collectWorkflowOriginsLocal(pseudoDef);
  const riskySteps = [];
  const manualBarriers = [];
  const queryParamTemplates = [];
  const fragileSteps = [];

  for (const [idx, step] of (draft.steps ?? []).entries()) {
    if (step.risky === true) {
      riskySteps.push({ step: idx + 1, type: step.type, riskReason: step.riskReason || 'sensitive_action' });
    }
    if (step.type === 'manual_barrier') {
      manualBarriers.push({ step: idx + 1, reason: step.reason });
    }
    if (Array.isArray(step.queryParams) && step.queryParams.length) {
      queryParamTemplates.push({ step: idx + 1, urlTemplate: step.urlTemplate, queryKeys: step.queryParams.map((q) => q.name) });
    }
    if (step.selector) {
      const scored = step.selectorBundle?.bestScore !== undefined
        ? { score: step.selectorBundle.bestScore, fragile: step.selectorBundle.fragile === true }
        : { score: scoreSelectorStability(step.selector).score, fragile: scoreSelectorStability(step.selector).score < 55 };
      if (scored.fragile) {
        fragileSteps.push({ step: idx + 1, selector: step.selector, score: scored.score });
      }
    }
  }

  return {
    origins,
    stepCount: (draft.steps ?? []).length,
    riskySteps,
    manualBarriers,
    sensitiveParameters: (draft.parameters ?? []).filter((p) => p.sensitive === true).map((p) => p.key),
    queryParamTemplates,
    fragileSteps,
    nameConflict: Boolean(suggestedName && existingNames.has(suggestedName))
  };
}

// ---------------------------------------------------------------------------
// Turn-trace -> v2 workflow draft compilation (zero-plaintext, strict isolation)
// ---------------------------------------------------------------------------

const MAX_TRACE_FILE_BYTES = 4 * 1024 * 1024;
const READ_ONLY_TRACE_ACTIONS = new Set([
  'snapshot',
  'find',
  'scroll',
  'wait',
  'wait_for',
  'health',
  'tools',
  'screenshot',
  'ocr',
  'accessibility_tree',
  'element_info',
  'list_windows',
  'move',
  'focus',
  'move_window',
  'close_window',
  'expect'
]);
const TRACE_PLAINTEXT_KEYS = new Set([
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
const SAFE_INPUT_TYPES = new Set(['text', 'search', 'email', 'url', 'tel', 'number', 'date', 'select', 'textarea', 'file']);
export const SAFE_TRACE_KEYS = new Set([
  'Enter',
  'Tab',
  'Escape',
  'Backspace',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown'
]);
export const SAFE_DESKTOP_TRACE_KEYS = new Set([
  ...SAFE_TRACE_KEYS,
  'F2',
  'F5',
  'Ctrl+S',
  'Ctrl+O',
  'Ctrl+P',
  'Ctrl+F',
  'Ctrl+W',
  'Alt+F4'
]);
const SAFE_TRACE_KEY_CANONICAL = new Map(
  [...SAFE_TRACE_KEYS].map((k) => [k.toLowerCase(), k])
);
const SAFE_DESKTOP_TRACE_KEY_CANONICAL = new Map(
  [...SAFE_DESKTOP_TRACE_KEYS].map((k) => [k.toLowerCase(), k])
);
export const FORBIDDEN_ARTIFACT_EXTENSIONS = Object.freeze(new Set([
  '.exe', '.bat', '.cmd', '.ps1', '.vbs', '.msi', '.scr',
  '.com', '.pif', '.hta', '.js', '.jse', '.wsf', '.reg', '.lnk', '.docm', '.xlsm',
  '.pptm', '.jar', '.py', '.pyw', '.msc', '.cpl', '.inf', '.url', '.appref-ms',
  '.iso', '.vhd', '.vhdx', '.chm', '.application', '.gadget', '.msh', '.scf'
]));
const DESKTOP_COMMAND_HOSTS = new Set([
  'cmd', 'powershell', 'pwsh', 'wscript', 'cscript', 'mshta', 'rundll32',
  'regsvr32', 'msiexec', 'python', 'python3', 'pythonw', 'py', 'node',
  'deno', 'bun', 'bash', 'sh', 'wsl', 'ruby', 'perl', 'php', 'java',
  'javaw', 'certutil', 'bitsadmin', 'curl', 'wget', 'reg', 'sc',
  'schtasks', 'taskkill', 'net', 'netsh', 'conhost', 'wt'
]);
const SENSITIVE_DESKTOP_WINDOW_RE =
  /\b(?:password|passcode|vault|keepass|1password|bitwarden|credential|uac|consent|windows\s+security|authenticator|otp|totp|bank|payment)\b|密码|口令|验证码|安全中心|网银|支付|身份验证/i;
const DESKTOP_ACTION_NAMES = new Set([
  'launch_app',
  'desktop_launch',
  'activate_window',
  'desktop_activate_window',
  'desktop_click',
  'desktop_double_click',
  'desktop_invoke',
  'invoke',
  'desktop_set_value',
  'type_text',
  'desktop_type_text',
  'desktop_keypress',
  'desktop_wait_for'
]);
const ARTIFACT_SLOT_NAME_RE = /^(?:\$artifact:)?((?:download|extract)_[1-9][0-9]?)$/;
const ARTIFACT_RUNTIME_REF_RE = /^(?:\$artifact:)?(art_[0-9a-f]{8})$/i;
const STRICT_ARTIFACT_TOKEN_RE = /^\$artifact:(?:art_[0-9a-f]{8}|(?:download|extract)_[1-9][0-9]?)$/i;
const SAFE_EXTENSION_RE = /^\.[a-z0-9]{1,12}$/i;
const NAV_ELEMENT_RE = /(?:^|:)(?:address|new-tab)$/;

function normalizeSafeTraceKey(rawKey) {
  if (typeof rawKey !== 'string') return null;
  const trimmed = rawKey.trim();
  if (!trimmed) return null;
  const canonical = SAFE_TRACE_KEY_CANONICAL.get(trimmed.toLowerCase()) ?? null;
  return canonical && SAFE_TRACE_KEYS.has(canonical) ? canonical : null;
}

function normalizeSafeDesktopTraceKey(rawKey) {
  if (typeof rawKey !== 'string') return { key: null, clipboardPaste: false };
  const trimmed = rawKey.trim();
  if (!trimmed) return { key: null, clipboardPaste: false };
  // Normalize Ctrl/Control/Alt/Shift chord formatting.
  const normalizedChord = trimmed
    .split(/\s*\+\s*/)
    .map((part) => {
      const low = part.toLowerCase();
      if (low === 'control' || low === 'ctrl') return 'ctrl';
      if (low === 'alt') return 'alt';
      if (low === 'shift') return 'shift';
      return low;
    })
    .join('+');
  if (normalizedChord === 'ctrl+v' || normalizedChord === 'ctrl+shift+v') {
    return { key: null, clipboardPaste: true };
  }
  // Strictly forbid single printable characters and Shift+<char>.
  if (/^\S$/u.test(trimmed) || /^shift\+\S$/iu.test(normalizedChord)) {
    return { key: null, clipboardPaste: false };
  }
  const canonical = SAFE_DESKTOP_TRACE_KEY_CANONICAL.get(normalizedChord) ?? null;
  return {
    key: canonical && SAFE_DESKTOP_TRACE_KEYS.has(canonical) ? canonical : null,
    clipboardPaste: false
  };
}

function isDesktopTraceEntry(raw) {
  if (!raw || typeof raw !== 'object') return false;
  if (raw.surface === 'desktop') return true;
  if (raw.surface === 'browser') return false;
  const action = normalizeTraceAction(raw.action ?? raw.type ?? raw.tool ?? '');
  if (
    action === 'type_text' &&
    (raw.origin || raw.urlTemplate || raw.selector || raw.selectorBundle) &&
    !raw.uiaBundle &&
    !raw.windowSpec &&
    !raw.traceMeta &&
    !raw.processName
  ) {
    return false;
  }
  if (DESKTOP_ACTION_NAMES.has(action)) return true;
  if (raw.uiaBundle || raw.windowSpec || raw.traceMeta || raw.launchTarget) return true;
  if (
    !raw.origin &&
    !raw.urlTemplate &&
    !raw.selector &&
    !raw.selectorBundle &&
    (raw.processName || raw.windowClass || (typeof raw.appKey === 'string' && raw.appKey.startsWith('win:')))
  ) {
    return true;
  }
  return false;
}

function hasNtfsAds(rawPath) {
  const s = String(rawPath ?? '').trim();
  if (!s) return false;
  const afterDrive = /^[A-Za-z]:/.test(s) ? s.slice(2) : s;
  return afterDrive.includes(':');
}

function extractNormalizedExtension(rawPathOrExt) {
  const raw = String(rawPathOrExt ?? '').trim().replace(/[\s.]+$/, '');
  if (!raw) return '';
  if (hasNtfsAds(raw)) return '';
  if (raw.startsWith('.') && !raw.includes('/') && !raw.includes('\\')) {
    const ext = raw.toLowerCase();
    return SAFE_EXTENSION_RE.test(ext) ? ext : '';
  }
  const base = path.win32.basename(raw);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  const ext = base.slice(dot).toLowerCase();
  return SAFE_EXTENSION_RE.test(ext) ? ext : '';
}

function isForbiddenArtifactExtension(ext) {
  if (!ext) return true;
  return FORBIDDEN_ARTIFACT_EXTENSIONS.has(String(ext).toLowerCase());
}

function hashArtifactPathCandidate(rawPath) {
  const s = String(rawPath ?? '').trim();
  if (!s) return '';
  return sha256Hex(s.replace(/\//g, '\\').toLowerCase());
}

function extractRawArtifactPath(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const candidates = [
    entry.downloadPath,
    entry.downloadedFile,
    entry.artifactPath,
    entry.filePath,
    entry.localPath,
    entry.targetFile,
    entry.download?.path,
    entry.download?.filePath,
    entry.download?.realPath,
    typeof entry.arguments === 'string' ? entry.arguments : null,
    Array.isArray(entry.arguments) ? entry.arguments.find((a) => typeof a === 'string' && LOCAL_PATH_LEAK_RE.test(a)) : null,
    Array.isArray(entry.launchArgs) ? entry.launchArgs.find((a) => typeof a === 'string' && LOCAL_PATH_LEAK_RE.test(a)) : null
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return '';
}

function sanitizeLaunchTarget(rawTarget) {
  const s = String(rawTarget ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!s) return { target: '', processName: '', unsafe: false };
  // Check shortcut (.lnk) or NTFS ADS.
  if (/\.lnk$/i.test(s) || hasNtfsAds(s)) {
    return { target: '', processName: '', unsafe: true };
  }
  // Allow UWP AUMID (contains '!') without local paths.
  if (s.includes('!') && !LOCAL_PATH_LEAK_RE.test(s) && /^[A-Za-z0-9._-]+![A-Za-z0-9._-]+$/.test(s)) {
    return { target: s, processName: s.split('!')[0].toLowerCase(), unsafe: false };
  }
  const base = path.win32.basename(s).trim();
  if (!base || base.length > 120 || LOCAL_PATH_LEAK_RE.test(base)) {
    return { target: '', processName: '', unsafe: true };
  }
  const proc = base.replace(/\.exe$/i, '').toLowerCase();
  if (!proc || DESKTOP_COMMAND_HOSTS.has(proc)) {
    return { target: '', processName: proc, unsafe: true };
  }
  return { target: base, processName: proc, unsafe: false };
}

function isSensitiveDesktopMeta(raw) {
  if (!raw || typeof raw !== 'object') return false;
  if (raw.isPassword === true || raw.sensitive === true || raw.traceMeta?.isPassword === true) return true;
  if (raw.uiaBundle?.structuralOnly === true) return true;
  const winCombined = [
    raw.windowTitle,
    raw.windowTitleHint,
    raw.windowSpec?.windowTitle,
    raw.windowSpec?.titlePattern?.pattern,
    raw.traceMeta?.windowTitle,
    raw.processName,
    raw.windowSpec?.processName
  ]
    .filter(Boolean)
    .join(' ');
  if (winCombined && SENSITIVE_DESKTOP_WINDOW_RE.test(winCombined)) return true;
  const ctrlMeta = {
    inputType: raw.inputType,
    name: raw.name ?? raw.uiaBundle?.signals?.name ?? raw.traceMeta?.name,
    id: raw.automationId ?? raw.uiaBundle?.signals?.automationId ?? raw.traceMeta?.automationId,
    ariaLabel: raw.labelHint,
    placeholder: raw.textHint
  };
  return isSensitiveFieldMeta(ctrlMeta);
}

function buildDesktopWindowSpecFromRaw(raw) {
  const tm = raw.traceMeta && typeof raw.traceMeta === 'object' ? raw.traceMeta : {};
  const ws = raw.windowSpec && typeof raw.windowSpec === 'object'
    ? raw.windowSpec
    : (raw.uiaBundle?.windowSpec && typeof raw.uiaBundle.windowSpec === 'object' ? raw.uiaBundle.windowSpec : {});
  const obsWin = Array.isArray(raw.observedNewWindows) && raw.observedNewWindows[0] && typeof raw.observedNewWindows[0] === 'object'
    ? raw.observedNewWindows[0]
    : {};

  const rawProc = ws.processName ?? raw.processName ?? tm.processName ?? obsWin.processName ?? raw.launchTarget ?? '';
  const winClassRaw = ws.windowClass ?? raw.windowClass ?? tm.windowClass ?? obsWin.windowClass ?? '';
  const winTitleRaw = ws.windowTitle ?? raw.windowTitle ?? raw.windowTitleHint ?? tm.windowTitle ?? tm.windowTitleHint ?? obsWin.windowTitle ?? obsWin.title ?? '';
  const childProc = ws.childProcessName ?? raw.childProcessName ?? tm.childProcessName ?? '';
  const appKey = normalizeDesktopAppKeyLocal({
    processName: ws.appKey ?? raw.appKey ?? tm.appKey ?? rawProc,
    windowClass: winClassRaw,
    windowTitle: winTitleRaw,
    childProcessName: childProc
  });
  const procNorm = appKey ? appKey.replace(/^win:/, '').split('#')[0] : '';
  const clsInfo = normalizeDesktopClassName(winClassRaw);
  const titlePattern = buildWindowTitlePattern(ws.titlePattern ?? raw.titlePattern ?? winTitleRaw ?? null);
  const frameworkId = cleanTextHint(ws.frameworkId ?? raw.frameworkId ?? tm.frameworkId ?? '', 40);

  return {
    ...(procNorm ? { processName: procNorm } : {}),
    ...(appKey ? { appKey } : {}),
    ...(clsInfo.normalized ? { windowClass: clsInfo.normalized } : {}),
    ...(clsInfo.isDynamic ? { windowClassVolatile: true } : {}),
    ...(titlePattern ? { titlePattern } : {}),
    ...(frameworkId ? { frameworkId } : {})
  };
}

function buildDesktopUiaBundleFromRaw(raw, { sensitive = false } = {}) {
  const tm = raw.traceMeta && typeof raw.traceMeta === 'object' ? raw.traceMeta : {};
  const srcBundle = raw.uiaBundle && typeof raw.uiaBundle === 'object' ? raw.uiaBundle : (tm.uiaBundle && typeof tm.uiaBundle === 'object' ? tm.uiaBundle : null);
  const windowSpec = buildDesktopWindowSpecFromRaw(raw);
  const meta = {
    windowSpec,
    automationId: srcBundle?.signals?.automationId ?? srcBundle?.automationId ?? raw.automationId ?? tm.automationId,
    controlType: srcBundle?.signals?.controlType ?? srcBundle?.controlType ?? raw.controlType ?? tm.controlType ?? raw.role,
    name: sensitive ? '' : (srcBundle?.signals?.name ?? srcBundle?.name ?? raw.name ?? raw.nameHint ?? raw.textHint ?? raw.labelHint ?? tm.name),
    className: srcBundle?.signals?.className ?? srcBundle?.className ?? raw.className ?? tm.className,
    ancestorSig: srcBundle?.signals?.ancestorSig ?? srcBundle?.ancestorSig ?? raw.ancestorSig ?? tm.ancestorSig,
    patterns: srcBundle?.signals?.patterns ?? srcBundle?.patterns ?? raw.patterns ?? tm.patterns,
    normalizedRect: srcBundle?.signals?.normalizedRect ?? srcBundle?.normalizedRect ?? raw.normalizedRect ?? tm.normalizedRect,
    isPassword: sensitive
  };
  return buildUiaSelectorBundle(meta, { structuralOnly: sensitive });
}

function isValidTraceSessionId(sessionId) {
  if (sessionId === undefined || sessionId === null) return false;
  const trimmed = String(sessionId).trim();
  return Boolean(trimmed) && trimmed.toLowerCase() !== 'default';
}

function normalizeTraceAction(raw) {
  return String(raw ?? '')
    .replace(/^(?:mcp__[^_]+__)?windows_computer_use_/, '')
    .trim()
    .toLowerCase();
}

function normalizeTurnToken(value) {
  return String(value ?? '').trim().replace(/^turn[-_]/i, '');
}

function matchesTurnId(entryTurn, wantTurn) {
  const want = String(wantTurn ?? '').trim();
  if (!want) return true;
  const actual = String(entryTurn ?? '').trim();
  if (!actual) return false;
  return actual === want || normalizeTurnToken(actual) === normalizeTurnToken(want);
}

const TRACE_PATH_KEYS = new Set([
  'downloadPath',
  'downloadedFile',
  'artifactPath',
  'filePath',
  'localPath',
  'targetFile',
  'workingDirectory',
  'arguments',
  'launchArgs'
]);

function extractStrictArtifactRefToken(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const flat = [
    entry.artifactRef,
    entry.artifactId,
    entry.artifactSlot,
    entry.artifactArg?.ref,
    entry.valueFrom,
    entry.value,
    entry.filePath,
    entry.targetFile,
    entry.artifactPath,
    entry.uploadRef,
    entry.openFileRef,
    entry.artifact?.ref,
    entry.artifact?.id,
    entry.args?.value,
    entry.args?.file,
    entry.args?.filePath,
    entry.args?.target,
    ...(typeof entry.arguments === 'string' ? [entry.arguments] : []),
    ...(Array.isArray(entry.arguments) ? entry.arguments : []),
    ...(Array.isArray(entry.launchArgs) ? entry.launchArgs : [])
  ];
  for (const item of flat) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (STRICT_ARTIFACT_TOKEN_RE.test(trimmed)) return trimmed;
  }
  return '';
}

function stripForbiddenTraceKeys(entry, { preservePathFingerprint = false } = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const rawArtPath = extractRawArtifactPath(entry);
  const strictArtRef = preservePathFingerprint ? extractStrictArtifactRefToken(entry) : '';
  const clean = {};
  for (const [k, v] of Object.entries(entry)) {
    if (TRACE_PLAINTEXT_KEYS.has(k) || TRUST_EXEMPTION_KEYS.has(k) || TRACE_PATH_KEYS.has(k)) continue;
    clean[k] = v;
  }
  if (clean.download && typeof clean.download === 'object' && !Array.isArray(clean.download)) {
    const dlClean = {};
    for (const [dk, dv] of Object.entries(clean.download)) {
      if (dk === 'path' || dk === 'filePath' || dk === 'realPath' || dk === 'localPath' || TRACE_PLAINTEXT_KEYS.has(dk)) continue;
      dlClean[dk] = dv;
    }
    clean.download = dlClean;
  }
  if (clean.artifact && typeof clean.artifact === 'object' && !Array.isArray(clean.artifact)) {
    const artClean = {};
    for (const [ak, av] of Object.entries(clean.artifact)) {
      if (ak === 'path' || ak === 'filePath' || ak === 'realPath' || ak === 'localPath' || TRACE_PLAINTEXT_KEYS.has(ak)) continue;
      artClean[ak] = av;
    }
    clean.artifact = artClean;
  }
  if (typeof clean.fileName === 'string' && clean.fileName.trim()) {
    clean.fileName = path.win32.basename(clean.fileName.trim().replace(/[/\\]+$/g, ''));
  }
  if (preservePathFingerprint && rawArtPath && !STRICT_ARTIFACT_TOKEN_RE.test(rawArtPath)) {
    clean._artifactPathHash = hashArtifactPathCandidate(rawArtPath);
    const ext = extractNormalizedExtension(rawArtPath);
    if (ext) clean._artifactExt = ext;
    if (hasNtfsAds(rawArtPath)) clean._artifactHasAds = true;
  }
  if (preservePathFingerprint && strictArtRef) {
    clean._artifactRef = strictArtRef;
  }
  return clean;
}

export async function readRedactedTurnTrace(traceFile, { sessionId, turnId } = {}) {
  if (typeof traceFile !== 'string' || !traceFile.trim()) return [];
  if (!isValidTraceSessionId(sessionId)) return [];
  let text = '';
  try {
    const info = await lstat(traceFile);
    if (info.isSymbolicLink() || !info.isFile() || info.size <= 0 || info.size > MAX_TRACE_FILE_BYTES) {
      return [];
    }
    text = await readFile(traceFile, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    return [];
  }

  const wantSession = String(sessionId).trim();
  const wantTurn = turnId !== undefined && turnId !== null && String(turnId).trim() !== ''
    ? String(turnId).trim()
    : '';

  const out = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const entrySession = String(parsed.sessionId ?? '').trim();
    if (!isValidTraceSessionId(entrySession) || entrySession !== wantSession) continue;
    if (wantTurn && !matchesTurnId(parsed.turn ?? parsed.turnId, wantTurn)) continue;
    const clean = stripForbiddenTraceKeys(parsed, { preservePathFingerprint: true });
    if (!clean) continue;

    const action = normalizeTraceAction(clean.action ?? clean.type ?? clean.tool ?? '');
    const desktopEntry = isDesktopTraceEntry(clean);
    if (action === 'keypress' || action === 'desktop_keypress') {
      const hasRawKey = clean.key !== undefined && clean.key !== null && String(clean.key).trim() !== '';
      if (hasRawKey) {
        if (desktopEntry) {
          const dk = normalizeSafeDesktopTraceKey(String(clean.key));
          if (dk.clipboardPaste) {
            delete clean.key;
            clean.barrierType = 'manual_barrier';
            clean.reason = 'clipboard_paste_manual';
          } else if (dk.key) {
            clean.key = dk.key;
          } else {
            continue;
          }
        } else {
          const safeKey = normalizeSafeTraceKey(String(clean.key));
          if (!safeKey) continue;
          clean.key = safeKey;
        }
      } else if (clean.sensitive === true || clean.isPassword === true || clean.barrierType === 'manual_barrier') {
        delete clean.key;
      } else {
        continue;
      }
    } else if (Object.hasOwn(clean, 'key') && clean.key !== null && clean.key !== undefined) {
      const safeKey = desktopEntry
        ? normalizeSafeDesktopTraceKey(String(clean.key)).key
        : normalizeSafeTraceKey(String(clean.key));
      if (safeKey) clean.key = safeKey;
      else delete clean.key;
    }

    out.push(clean);
  }
  return out;
}

function extractTraceSelectors(raw, { sensitive = false } = {}) {
  const candidates = [];
  if (raw.selectorBundle && typeof raw.selectorBundle === 'object') {
    const entries = Array.isArray(raw.selectorBundle)
      ? raw.selectorBundle
      : Array.isArray(raw.selectorBundle.entries)
        ? raw.selectorBundle.entries
        : [];
    for (const item of entries) {
      if (typeof item === 'string' && isValidSelector(item)) {
        candidates.push(item.trim());
      } else if (item && typeof item === 'object' && !Array.isArray(item) && isValidSelector(item.expr)) {
        candidates.push({
          ...(typeof item.strategy === 'string' ? { strategy: item.strategy } : {}),
          expr: item.expr.trim(),
          unique: item.unique !== false,
          ...(Number.isInteger(item.shadowDepth) ? { shadowDepth: item.shadowDepth } : {}),
          ...(item.inShadowDom === true ? { inShadowDom: true } : {})
        });
      }
    }
  }
  if (isValidSelector(raw.selector)) {
    candidates.push(raw.selector.trim());
  }
  if (Array.isArray(raw.fallbackSelectors)) {
    for (const fb of raw.fallbackSelectors) {
      if (isValidSelector(fb)) candidates.push(fb.trim());
    }
  }

  let bundle = buildSelectorBundle(candidates, {
    structuralOnly: sensitive,
    scrubPii: true
  });

  let primary = bundle.entries[0]?.expr || '';
  if (!primary && !sensitive) {
    const fallbackLabel = scrubTextHintForPii(cleanTextHint(raw.labelHint || raw.textHint, 80));
    if (fallbackLabel) {
      const ariaExpr = `aria/${fallbackLabel}`;
      if (isValidSelector(ariaExpr)) {
        bundle = buildSelectorBundle([{ strategy: 'aria', expr: ariaExpr, unique: true }], {
          structuralOnly: false,
          scrubPii: true
        });
        primary = bundle.entries[0]?.expr || '';
      }
    }
  }

  const fallbackSelectors = bundle.entries
    .slice(1, 4)
    .map((e) => e.expr)
    .filter((expr) => isValidSelector(expr) && expr !== primary);

  return {
    selector: primary,
    fallbackSelectors,
    selectorBundle: bundle.entries.length ? bundle : undefined
  };
}

function extractTraceStepsFromTimeline(timeline, { sessionId, turnId } = {}) {
  if (!timeline || typeof timeline !== 'object' || !Array.isArray(timeline.steps) || !timeline.steps.length) {
    return [];
  }
  if (sessionId !== undefined && sessionId !== null && !isValidTraceSessionId(sessionId)) {
    return [];
  }
  if (timeline.sessionId !== undefined && timeline.sessionId !== null && !isValidTraceSessionId(timeline.sessionId)) {
    return [];
  }
  const wantSession = isValidTraceSessionId(sessionId) ? String(sessionId).trim() : '';
  if (wantSession && String(timeline.sessionId ?? '').trim() !== wantSession) {
    return [];
  }
  const wantTurn = turnId !== undefined && turnId !== null && String(turnId).trim() !== ''
    ? String(turnId).trim()
    : '';
  if (wantTurn && timeline.turn !== undefined && timeline.turn !== null && !matchesTurnId(timeline.turn, wantTurn)) {
    return [];
  }

  const out = [];
  for (const step of timeline.steps) {
    if (!step || typeof step !== 'object' || step.ok !== true) continue;
    const tool = normalizeTraceAction(step.tool || step.name || '');
    const isSensitiveStep = step.sensitive === true || step.barrierType === 'manual_barrier';
    if (!tool || READ_ONLY_TRACE_ACTIONS.has(tool)) {
      if (!(tool === 'focus' && isSensitiveStep) && step.barrierType !== 'manual_barrier') continue;
    }
    const elementId = String(step.args?.elementId ?? '');
    const isBrowserStep = Boolean(
      step.args?.browserTab ||
      step.origin ||
      step.urlTemplate ||
      step.selector ||
      step.selectorBundle ||
      /^(?:web:)?t[0-9a-z]+:/i.test(elementId) ||
      NAV_ELEMENT_RE.test(elementId)
    );
    const isDesktopStep = !isBrowserStep && Boolean(
      step.surface === 'desktop' ||
      DESKTOP_ACTION_NAMES.has(tool) ||
      step.processName ||
      step.windowClass ||
      step.uiaBundle ||
      step.windowSpec ||
      step.traceMeta ||
      (typeof step.appKey === 'string' && step.appKey.startsWith('win:')) ||
      /^uia:/i.test(elementId)
    );
    if (!isBrowserStep && !isDesktopStep && !isSensitiveStep) continue;

    if (isDesktopStep) {
      if (step.barrierType === 'manual_barrier' || tool === 'manual_barrier') {
        out.push({
          ts: step.startedAt,
          surface: 'desktop',
          action: 'manual_barrier',
          barrierType: 'manual_barrier',
          reason: step.reason || 'manual_barrier',
          processName: step.processName,
          windowClass: step.windowClass,
          ok: true
        });
        continue;
      }
      if (tool === 'launch_app' || tool === 'desktop_launch') {
        out.push({
          ts: step.startedAt,
          surface: 'desktop',
          action: 'launch_app',
          launchTarget: step.launchTarget || step.args?.target || step.args?.app || step.processName,
          processName: step.processName,
          appKey: step.appKey,
          windowSpec: step.windowSpec,
          windowClass: step.windowClass,
          windowTitle: step.windowTitle,
          artifactSlot: step.artifactSlot,
          artifactDigest: step.artifactDigest,
          ok: true
        });
        continue;
      }
      if (tool === 'activate_window' || tool === 'desktop_activate_window') {
        out.push({
          ts: step.startedAt,
          surface: 'desktop',
          action: 'activate_window',
          processName: step.processName,
          appKey: step.appKey,
          windowSpec: step.windowSpec,
          windowClass: step.windowClass,
          windowTitle: step.windowTitle || step.args?.title,
          sensitive: step.sensitive === true,
          ok: true
        });
        continue;
      }
      if (tool === 'click' || tool === 'double_click' || tool === 'invoke' || tool === 'desktop_click' || tool === 'desktop_invoke') {
        out.push({
          ts: step.startedAt,
          surface: 'desktop',
          action: tool === 'double_click' ? 'double_click' : 'click',
          processName: step.processName,
          appKey: step.appKey,
          windowSpec: step.windowSpec,
          windowClass: step.windowClass,
          windowTitle: step.windowTitle,
          uiaBundle: step.uiaBundle,
          traceMeta: step.traceMeta,
          controlType: step.controlType,
          automationId: step.automationId,
          name: step.sensitive === true || step.isPassword === true ? undefined : (step.name || step.elementName),
          isPassword: step.isPassword === true,
          sensitive: step.sensitive === true,
          ok: true
        });
        continue;
      }
      if (tool === 'set_value' || tool === 'type_text' || tool === 'desktop_set_value' || tool === 'desktop_type_text') {
        out.push({
          ts: step.startedAt,
          surface: 'desktop',
          action: tool === 'type_text' || tool === 'desktop_type_text' ? 'type_text' : 'set_value',
          processName: step.processName,
          appKey: step.appKey,
          windowSpec: step.windowSpec,
          windowClass: step.windowClass,
          windowTitle: step.windowTitle,
          uiaBundle: step.uiaBundle,
          traceMeta: step.traceMeta,
          controlType: step.controlType,
          automationId: step.automationId,
          labelHint: step.sensitive === true || step.isPassword === true ? undefined : (step.labelHint || step.elementName),
          isPassword: step.isPassword === true,
          sensitive: step.sensitive === true,
          artifactSlot: step.artifactSlot,
          artifactDigest: step.artifactDigest,
          ok: true
        });
        continue;
      }
      if (tool === 'keypress' || tool === 'desktop_keypress') {
        const rawKey = step.key ?? step.args?.key;
        const hasRawKey = rawKey !== undefined && rawKey !== null && String(rawKey).trim() !== '';
        if (hasRawKey) {
          const dk = normalizeSafeDesktopTraceKey(String(rawKey));
          if (dk.clipboardPaste) {
            out.push({
              ts: step.startedAt,
              surface: 'desktop',
              action: 'manual_barrier',
              barrierType: 'manual_barrier',
              reason: 'clipboard_paste_manual',
              processName: step.processName,
              ok: true
            });
          } else if (dk.key) {
            out.push({
              ts: step.startedAt,
              surface: 'desktop',
              action: 'keypress',
              key: dk.key,
              processName: step.processName,
              appKey: step.appKey,
              windowSpec: step.windowSpec,
              isPassword: step.isPassword === true,
              sensitive: step.sensitive === true,
              ok: true
            });
          }
        } else if (step.sensitive === true || step.isPassword === true) {
          out.push({
            ts: step.startedAt,
            surface: 'desktop',
            action: 'keypress',
            processName: step.processName,
            isPassword: step.isPassword === true,
            sensitive: true,
            ok: true
          });
        }
        continue;
      }
      continue;
    }

    if (step.barrierType === 'manual_barrier' || tool === 'manual_barrier') {
      out.push({
        ts: step.startedAt,
        action: 'manual_barrier',
        barrierType: 'manual_barrier',
        reason: step.reason || 'manual_barrier',
        origin: step.origin,
        ok: true
      });
      continue;
    }
    if (tool === 'focus' && isSensitiveStep) {
      out.push({
        ts: step.startedAt,
        action: 'focus',
        origin: step.origin,
        urlTemplate: step.urlTemplate,
        selector: step.selector,
        selectorBundle: step.selectorBundle,
        sensitive: true,
        reason: step.reason || 'sensitive_input',
        ok: true
      });
      continue;
    }
    if ((tool === 'set_value' && NAV_ELEMENT_RE.test(elementId)) || tool === 'navigate') {
      const navUrl = step.urlTemplate || step.origin;
      if (typeof navUrl === 'string' && /^https?:\/\//i.test(navUrl)) {
        out.push({
          ts: step.startedAt,
          action: 'navigate',
          origin: step.origin,
          urlTemplate: navUrl,
          ok: true
        });
      }
      continue;
    }
    if (tool === 'click' || tool === 'double_click') {
      if (step.sensitive === true || step.selector || step.selectorBundle || step.elementName) {
        out.push({
          ts: step.startedAt,
          action: tool,
          origin: step.origin,
          urlTemplate: step.urlTemplate,
          selector: step.selector,
          selectorBundle: step.selectorBundle,
          textHint: step.sensitive === true ? undefined : step.elementName,
          role: step.role,
          sensitive: step.sensitive === true,
          risky: true,
          ok: true
        });
      }
      continue;
    }
    if (tool === 'set_value' || tool === 'type_text' || tool === 'select') {
      if (step.sensitive === true || step.selector || step.selectorBundle || step.elementName) {
        out.push({
          ts: step.startedAt,
          surface: 'browser',
          action: tool,
          ...(tool === 'select' ? { inputType: 'select' } : {}),
          origin: step.origin,
          urlTemplate: step.urlTemplate,
          selector: step.selector,
          selectorBundle: step.selectorBundle,
          labelHint: step.sensitive === true ? undefined : step.elementName,
          role: step.role,
          sensitive: step.sensitive === true,
          risky: true,
          ok: true
        });
      }
      continue;
    }
    if (tool === 'keypress') {
      const rawKey = step.key ?? step.args?.key;
      const hasRawKey = rawKey !== undefined && rawKey !== null && String(rawKey).trim() !== '';
      if (hasRawKey) {
        const safeKey = normalizeSafeTraceKey(String(rawKey));
        if (!safeKey) continue;
        out.push({
          ts: step.startedAt,
          action: 'keypress',
          key: safeKey,
          origin: step.origin,
          urlTemplate: step.urlTemplate,
          selector: step.selector,
          selectorBundle: step.selectorBundle,
          sensitive: step.sensitive === true,
          risky: safeKey === 'Enter',
          ok: true
        });
      } else if (step.sensitive === true) {
        out.push({
          ts: step.startedAt,
          action: 'keypress',
          origin: step.origin,
          urlTemplate: step.urlTemplate,
          sensitive: true,
          ok: true
        });
      }
    }
  }
  return out;
}

export function compileTurnTraceToDraft({
  traceSteps,
  timeline,
  name,
  sessionId,
  turnId,
  now = new Date()
} = {}) {
  const hasSessionFilter = sessionId !== undefined && sessionId !== null;
  if (hasSessionFilter && !isValidTraceSessionId(sessionId)) {
    throw Error('NO_RECORDABLE_STEPS: invalid or default sessionId cannot be compiled.');
  }
  const wantSession = hasSessionFilter ? String(sessionId).trim() : '';
  const wantTurn = turnId !== undefined && turnId !== null && String(turnId).trim() !== ''
    ? String(turnId).trim()
    : '';

  let sourceSteps = [];
  if (Array.isArray(traceSteps) && traceSteps.length > 0) {
    for (const raw of traceSteps) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      if (wantSession && raw.sessionId !== undefined) {
        const entrySid = String(raw.sessionId).trim();
        if (!isValidTraceSessionId(entrySid) || entrySid !== wantSession) continue;
      }
      if (wantTurn && (raw.turn !== undefined || raw.turnId !== undefined) && !matchesTurnId(raw.turn ?? raw.turnId, wantTurn)) continue;
      const clean = stripForbiddenTraceKeys(raw, { preservePathFingerprint: true });
      if (clean) sourceSteps.push(clean);
    }
  } else {
    sourceSteps = extractTraceStepsFromTimeline(timeline, { sessionId: hasSessionFilter ? wantSession : undefined, turnId: wantTurn });
  }

  let firstOrigin = '';
  let firstRoute = '';
  let firstQueryOrHashRedacted = false;
  let currentRoute = '';
  let inSensitiveSegment = false;
  let lastBarrierReason = '';
  let seenBrowserSurface = false;
  let seenDesktopSurface = false;
  const recorded = [];

  // Transient in-memory artifact ledger during compilation (never persisted with raw paths).
  const artifactRegistry = [];
  const usedArtifactSlots = new Set();
  let nextArtifactNum = 1;

  const allocateArtifactSlot = (explicitSlot) => {
    if (explicitSlot && !usedArtifactSlots.has(explicitSlot)) {
      usedArtifactSlots.add(explicitSlot);
      return explicitSlot;
    }
    while (usedArtifactSlots.has(`download_${nextArtifactNum}`)) {
      nextArtifactNum++;
    }
    const slot = `download_${nextArtifactNum++}`;
    usedArtifactSlots.add(slot);
    return slot;
  };

  const extractRuntimeArtifactId = (val) => {
    const m = ARTIFACT_RUNTIME_REF_RE.exec(String(val ?? '').trim());
    return m ? m[1].toLowerCase() : '';
  };

  const registerBrowserArtifactProducer = (raw, stepObj) => {
    const runtimeIds = new Set(
      [
        raw.artifactId,
        raw.artifactRef,
        raw._artifactRef,
        raw.artifact?.id,
        raw.artifact?.ref,
        raw.download?.id,
        raw.download?.artifactId,
        raw.download?.artifactRef,
        raw.producesArtifact?.id,
        raw.producesArtifact?.artifactId,
        raw.producesArtifact?.ref
      ]
        .map(extractRuntimeArtifactId)
        .filter(Boolean)
    );
    const hasDownloadHint = Boolean(
      raw.downloadVerified === true ||
      raw.download ||
      raw.artifact ||
      raw.producesArtifact ||
      raw.artifactDigest ||
      raw._artifactPathHash ||
      runtimeIds.size > 0
    );
    if (!hasDownloadHint) return;
    const explicitUnverified = raw.downloadVerified === false || raw.artifactVerified === false || raw.download?.verified === false;
    const verified = !explicitUnverified && Boolean(
      raw.downloadVerified === true ||
      raw.download?.file === 'verified' ||
      raw.download?.verified === true ||
      raw.producesArtifact?.verified === true ||
      raw.artifactVerified === true ||
      raw.artifact?.verified === true ||
      (Number.isFinite(raw.artifact?.verifiedAt) && raw.artifact.verifiedAt > 0)
    );
    const digest = String(
      raw.artifactDigest ??
      raw.sha256 ??
      raw.download?.artifactDigest ??
      raw.download?.sha256 ??
      raw.artifact?.sha256 ??
      raw.producesArtifact?.artifactDigest ??
      ''
    ).trim();
    const pathHash = String(raw._artifactPathHash ?? '').trim();
    const rawExts = [
      ...(Array.isArray(raw.producesArtifact?.allowedExtensions) ? raw.producesArtifact.allowedExtensions : []),
      ...(Array.isArray(raw.allowedExtensions) ? raw.allowedExtensions : []),
      raw.artifactExt,
      raw.download?.ext,
      raw.download?.basename,
      raw.artifact?.ext,
      raw.artifact?.basename,
      raw.basename,
      raw.fileName,
      raw._artifactExt
    ]
      .map(extractNormalizedExtension)
      .filter(Boolean);
    const exts = [...new Set(rawExts)];
    const hasAds = raw._artifactHasAds === true || raw.download?.hasAds === true;
    const hasForbiddenExt = hasAds || raw.artifact?.executableRisk === true || exts.some(isForbiddenArtifactExtension);
    const rawSlot = String(raw.producesArtifact?.slot ?? raw.artifactSlot ?? '').trim();
    const slotMatch = ARTIFACT_SLOT_NAME_RE.exec(rawSlot);
    const explicitSlot = slotMatch ? slotMatch[1] : '';

    const token = `art_prod_${artifactRegistry.length + 1}`;
    stepObj._artifactProducerToken = token;
    artifactRegistry.push({
      token,
      verified,
      forbidden: hasForbiddenExt,
      digest,
      pathHash,
      runtimeIds,
      exts: hasForbiddenExt ? [] : exts,
      explicitSlot,
      assignedSlot: '',
      stepRef: stepObj
    });
  };

  const resolveDesktopArtifactConsumer = (raw) => {
    const hasAds = raw._artifactHasAds === true;
    const rawExt = extractNormalizedExtension(
      raw.artifactExt ?? raw.artifact?.ext ?? raw.artifact?.basename ?? raw.basename ?? raw._artifactExt ?? ''
    );
    if (hasAds || raw.artifact?.executableRisk === true || (rawExt && isForbiddenArtifactExtension(rawExt))) {
      return { status: 'forbidden' };
    }

    const digest = String(raw.artifactDigest ?? raw.sha256 ?? raw.artifact?.sha256 ?? '').trim();
    const pathHash = String(raw._artifactPathHash ?? '').trim();
    const refCandidates = [
      raw.artifactSlot,
      raw.artifactRef,
      raw.artifactId,
      raw._artifactRef,
      raw.artifact?.id,
      raw.artifact?.ref,
      raw.artifactArg?.ref,
      raw.valueFrom,
      raw.uploadRef,
      raw.openFileRef
    ];
    let wantedSlot = '';
    let wantedRuntimeId = '';
    for (const cand of refCandidates) {
      const s = String(cand ?? '').trim();
      if (!s) continue;
      if (!wantedSlot) {
        const sm = ARTIFACT_SLOT_NAME_RE.exec(s);
        if (sm) wantedSlot = sm[1];
      }
      if (!wantedRuntimeId) {
        const rt = extractRuntimeArtifactId(s);
        if (rt) wantedRuntimeId = rt;
      }
    }

    if (!digest && !pathHash && !wantedSlot && !wantedRuntimeId) return { status: 'none' };

    let matched = null;
    for (let i = artifactRegistry.length - 1; i >= 0; i--) {
      const rec = artifactRegistry[i];
      if (digest && rec.digest && rec.digest === digest) {
        matched = rec;
        break;
      }
      if (wantedRuntimeId && rec.runtimeIds && rec.runtimeIds.has(wantedRuntimeId)) {
        matched = rec;
        break;
      }
      if (pathHash && rec.pathHash && rec.pathHash === pathHash) {
        matched = rec;
        break;
      }
      if (wantedSlot && (rec.assignedSlot === wantedSlot || rec.explicitSlot === wantedSlot)) {
        matched = rec;
        break;
      }
    }
    if (!matched && wantedSlot) {
      // Fallback: bind to latest verified browser download if slot was symbolically requested as download_1.
      for (let i = artifactRegistry.length - 1; i >= 0; i--) {
        if (artifactRegistry[i].verified || artifactRegistry[i].forbidden) {
          matched = artifactRegistry[i];
          break;
        }
      }
    }
    if (!matched) return { status: 'none' };
    if (matched.forbidden) return { status: 'forbidden' };
    if (!matched.verified) return { status: 'unverified' };

    const allowedExtensions = matched.exts.length
      ? matched.exts
      : (rawExt && !isForbiddenArtifactExtension(rawExt) ? [rawExt] : []);
    if (!allowedExtensions.length) return { status: 'unverified' };

    if (!matched.assignedSlot) {
      matched.assignedSlot = allocateArtifactSlot(matched.explicitSlot);
    }
    matched.exts = [...new Set([...matched.exts, ...allowedExtensions])];
    matched.stepRef.producesArtifact = {
      slot: matched.assignedSlot,
      kind: 'downloaded_file',
      allowedExtensions: matched.exts
    };
    if (matched.stepRef.type === 'wait_artifact') {
      matched.stepRef.slot = matched.assignedSlot;
      matched.stepRef.allowedExtensions = matched.exts;
    }
    return {
      status: 'linked',
      slot: matched.assignedSlot,
      ref: `$artifact:${matched.assignedSlot}`,
      allowedExtensions: matched.exts
    };
  };

  const recordSensitiveBarrier = (reason, { stepRoute, ts, explicitBarrier = false, surface = '' } = {}) => {
    const cleanReason = cleanTextHint(reason || 'manual_barrier', 120) || 'manual_barrier';
    const prev = recorded.at(-1);
    if (
      inSensitiveSegment &&
      prev &&
      prev.type === 'manual_barrier' &&
      (!explicitBarrier || !reason || cleanReason === lastBarrierReason)
    ) {
      inSensitiveSegment = true;
      return;
    }
    recorded.push({
      type: 'manual_barrier',
      ...(surface === 'desktop' ? { surface: 'desktop' } : {}),
      reason: cleanReason,
      ...(stepRoute && surface !== 'desktop' ? { expectedRoute: stepRoute } : {}),
      ...(ts !== null ? { timestamp: ts } : {})
    });
    inSensitiveSegment = true;
    lastBarrierReason = cleanReason;
  };

  for (const raw of sourceSteps) {
    if (
      raw.ok === false ||
      raw.failed === true ||
      Boolean(raw.error) ||
      raw.status === 'failed' ||
      raw.status === 'error' ||
      raw.status === 'stopped'
    ) {
      continue;
    }

    const action = normalizeTraceAction(raw.action ?? raw.type ?? raw.tool ?? '');
    const desktopStep = isDesktopTraceEntry(raw);
    const isBarrier = raw.barrierType === 'manual_barrier' || action === 'manual_barrier';
    const isSensitiveFocus = action === 'focus' && (
      raw.sensitive === true ||
      raw.isPassword === true ||
      isBarrier ||
      (desktopStep
        ? isSensitiveDesktopMeta(raw)
        : isSensitiveFieldMeta({
            inputType: raw.inputType,
            autocomplete: raw.autocomplete,
            name: raw.name,
            id: raw.id,
            ariaLabel: raw.labelHint,
            placeholder: raw.textHint,
            selector: typeof raw.selector === 'string' ? raw.selector : ''
          }))
    );
    if (!isBarrier && !isSensitiveFocus && (!action || READ_ONLY_TRACE_ACTIONS.has(action))) {
      continue;
    }

    const ts = Number.isFinite(raw.ts) ? raw.ts : (Number.isFinite(raw.timestamp) ? raw.timestamp : null);

    // ---- Desktop surface branch ----
    if (desktopStep) {
      seenDesktopSurface = true;

      if (isBarrier) {
        recordSensitiveBarrier(raw.reason || 'manual_barrier', {
          ts,
          explicitBarrier: Boolean(raw.reason),
          surface: 'desktop'
        });
        continue;
      }

      if (isSensitiveFocus) {
        recordSensitiveBarrier(raw.reason || 'sensitive_input', {
          ts,
          explicitBarrier: false,
          surface: 'desktop'
        });
        continue;
      }

      if (action === 'launch_app' || action === 'desktop_launch') {
        const rawTarget = raw.launchTarget ?? raw.target ?? raw.app ?? raw.processName ?? '';
        const targetInfo = sanitizeLaunchTarget(rawTarget);
        if (targetInfo.unsafe) {
          recordSensitiveBarrier('unsafe_launch_target', { ts, explicitBarrier: true, surface: 'desktop' });
          continue;
        }
        const art = resolveDesktopArtifactConsumer(raw);
        if (art.status === 'forbidden') {
          recordSensitiveBarrier('executable_artifact_forbidden', { ts, explicitBarrier: true, surface: 'desktop' });
          continue;
        }
        const ws = buildDesktopWindowSpecFromRaw({
          ...raw,
          processName: targetInfo.processName || raw.processName
        });
        const appKey = ws.appKey || normalizeDesktopAppKeyLocal({ processName: targetInfo.processName || raw.processName });
        if (!targetInfo.target && !ws.processName) continue;
        inSensitiveSegment = false;
        lastBarrierReason = '';
        const mode = (ws.processName || targetInfo.processName) === 'explorer' ? 'reveal_in_explorer' : 'open_file';
        recorded.push({
          surface: 'desktop',
          type: 'desktop_launch',
          ...(appKey ? { appKey } : {}),
          ...(ws.processName || targetInfo.processName ? { processName: ws.processName || targetInfo.processName } : {}),
          ...(targetInfo.target ? { launchTarget: targetInfo.target } : {}),
          ...(art.status === 'linked' ? { artifactArg: { ref: art.ref, mode }, _artifactConsumerSlot: art.slot } : {}),
          ...(ws.windowClass || ws.titlePattern ? { waitForWindow: ws } : {}),
          risky: true,
          riskReason: art.status === 'linked' ? 'desktop_launch_with_artifact' : 'desktop_launch',
          ...(ts !== null ? { timestamp: ts } : {})
        });
        continue;
      }

      if (action === 'activate_window' || action === 'desktop_activate_window') {
        if (isSensitiveDesktopMeta(raw)) {
          recordSensitiveBarrier(raw.reason || 'sensitive_window', { ts, explicitBarrier: false, surface: 'desktop' });
          continue;
        }
        const ws = buildDesktopWindowSpecFromRaw(raw);
        if (!ws.processName && !ws.appKey) continue;
        inSensitiveSegment = false;
        lastBarrierReason = '';
        recorded.push({
          surface: 'desktop',
          type: 'desktop_activate_window',
          ...(ws.appKey ? { appKey: ws.appKey } : {}),
          windowSpec: ws,
          actionIntent: 'readonly_nav',
          risky: false,
          ...(ts !== null ? { timestamp: ts } : {})
        });
        continue;
      }

      if (
        action === 'set_value' ||
        action === 'type_text' ||
        action === 'desktop_set_value' ||
        action === 'desktop_type_text'
      ) {
        if (isSensitiveDesktopMeta(raw)) {
          recordSensitiveBarrier(raw.reason || 'sensitive_input', { ts, explicitBarrier: false, surface: 'desktop' });
          continue;
        }
        const art = resolveDesktopArtifactConsumer(raw);
        if (art.status === 'forbidden') {
          recordSensitiveBarrier('executable_artifact_forbidden', { ts, explicitBarrier: true, surface: 'desktop' });
          continue;
        }
        const uiaBundle = buildDesktopUiaBundleFromRaw(raw, { sensitive: false });
        if (!uiaBundle.windowSpec?.processName && !uiaBundle.entries.length) continue;
        inSensitiveSegment = false;
        lastBarrierReason = '';
        const rawLabel = uiaBundle.signals?.name || raw.labelHint || raw.textHint || '';
        const cleanLabel = scrubTextHintForPii(cleanTextHint(rawLabel, 80));
        const safeLabel = cleanLabel && !LOCAL_PATH_LEAK_RE.test(cleanLabel) ? cleanLabel : undefined;
        recorded.push({
          surface: 'desktop',
          type: 'desktop_set_value',
          ...(uiaBundle.windowSpec?.appKey ? { appKey: uiaBundle.windowSpec.appKey } : {}),
          windowSpec: uiaBundle.windowSpec,
          uiaBundle,
          ...(art.status === 'linked'
            ? { valueFrom: art.ref, _artifactConsumerSlot: art.slot }
            : { inputType: 'text', sensitive: false, required: true }),
          ...(safeLabel ? { labelHint: safeLabel } : {}),
          risky: true,
          riskReason: art.status === 'linked' ? 'desktop_artifact_input' : 'desktop_form_input_write',
          ...(ts !== null ? { timestamp: ts } : {})
        });
        continue;
      }

      if (
        action === 'click' ||
        action === 'double_click' ||
        action === 'invoke' ||
        action === 'desktop_click' ||
        action === 'desktop_double_click' ||
        action === 'desktop_invoke'
      ) {
        if (isSensitiveDesktopMeta(raw)) {
          recordSensitiveBarrier(raw.reason || 'sensitive_action', { ts, explicitBarrier: false, surface: 'desktop' });
          continue;
        }
        const art = resolveDesktopArtifactConsumer(raw);
        if (art.status === 'forbidden') {
          recordSensitiveBarrier('executable_artifact_forbidden', { ts, explicitBarrier: true, surface: 'desktop' });
          continue;
        }
        const uiaBundle = buildDesktopUiaBundleFromRaw(raw, { sensitive: false });
        if (!uiaBundle.windowSpec?.processName && !uiaBundle.entries.length) continue;
        inSensitiveSegment = false;
        lastBarrierReason = '';
        const rawHint = uiaBundle.signals?.name || raw.textHint || raw.labelHint || '';
        const cleanHint = scrubTextHintForPii(cleanTextHint(rawHint, 80));
        const safeHint = cleanHint && !LOCAL_PATH_LEAK_RE.test(cleanHint) ? cleanHint : undefined;
        const detected = detectRiskyStep({
          textHint: safeHint,
          role: uiaBundle.signals?.controlType,
          isSubmit: raw.isSubmit === true
        });
        recorded.push({
          surface: 'desktop',
          type: 'desktop_click',
          ...(uiaBundle.windowSpec?.appKey ? { appKey: uiaBundle.windowSpec.appKey } : {}),
          windowSpec: uiaBundle.windowSpec,
          uiaBundle,
          ...(art.status === 'linked' ? { artifactArg: { ref: art.ref, mode: 'open_file' }, _artifactConsumerSlot: art.slot } : {}),
          ...(action === 'double_click' || action === 'desktop_double_click' || raw.clickCount === 2 ? { clickCount: 2 } : {}),
          ...(safeHint ? { textHint: safeHint } : {}),
          risky: true,
          riskReason: art.status === 'linked' ? 'desktop_artifact_open' : (detected.risky ? detected.riskReason : 'desktop_interactive_click'),
          ...(raw.isSubmit === true ? { isSubmit: true } : {}),
          ...(ts !== null ? { timestamp: ts } : {})
        });
        continue;
      }

      if (action === 'keypress' || action === 'desktop_keypress') {
        if (raw.isPassword === true || raw.sensitive === true || isSensitiveDesktopMeta(raw)) {
          recordSensitiveBarrier(raw.reason || 'sensitive_input', { ts, explicitBarrier: false, surface: 'desktop' });
          continue;
        }
        const hasRawKey = raw.key !== undefined && raw.key !== null && String(raw.key).trim() !== '';
        const dk = hasRawKey ? normalizeSafeDesktopTraceKey(String(raw.key)) : { key: null, clipboardPaste: false };
        if (dk.clipboardPaste) {
          recordSensitiveBarrier('clipboard_paste_manual', { ts, explicitBarrier: true, surface: 'desktop' });
          continue;
        }
        if (!dk.key) continue;
        // Never append an automatic Enter/shortcut keypress while inside a sensitive segment.
        if (inSensitiveSegment) continue;
        if (!['Enter', 'Escape', 'F2', 'F5', 'Ctrl+S', 'Ctrl+O', 'Ctrl+P', 'Ctrl+F', 'Ctrl+W', 'Alt+F4'].includes(dk.key)) {
          continue;
        }
        const ws = buildDesktopWindowSpecFromRaw(raw);
        recorded.push({
          surface: 'desktop',
          type: 'desktop_keypress',
          key: dk.key,
          ...(ws.appKey ? { appKey: ws.appKey } : {}),
          ...(ws.processName ? { windowSpec: ws } : {}),
          risky: true,
          riskReason: dk.key === 'Enter' ? 'desktop_enter_keypress_submit' : 'desktop_shortcut_keypress',
          ...(ts !== null ? { timestamp: ts } : {})
        });
        continue;
      }

      continue;
    }

    // ---- Browser surface branch (100% backward-compatible with R2-01 / R2-06) ----
    let stepRoute = currentRoute;
    const rawUrlCandidate = raw.urlTemplate || raw.url || raw.origin || '';
    let sanitizedUrl = null;
    if (typeof rawUrlCandidate === 'string' && rawUrlCandidate.trim()) {
      try {
        sanitizedUrl = sanitizeUrlForWorkflow(rawUrlCandidate);
        if (!firstOrigin) firstOrigin = sanitizedUrl.origin;
        if (!firstRoute) {
          firstRoute = sanitizedUrl.urlTemplate;
          firstQueryOrHashRedacted = sanitizedUrl.queryOrHashRedacted === true;
        }
        stepRoute = sanitizedUrl.urlTemplate;
      } catch {
        sanitizedUrl = null;
      }
    }

    if (isBarrier) {
      seenBrowserSurface = true;
      recordSensitiveBarrier(raw.reason || 'manual_barrier', {
        stepRoute,
        ts,
        explicitBarrier: Boolean(raw.reason)
      });
      continue;
    }

    if (isSensitiveFocus) {
      seenBrowserSurface = true;
      recordSensitiveBarrier(raw.reason || 'sensitive_input', {
        stepRoute,
        ts,
        explicitBarrier: false
      });
      continue;
    }

    if (action === 'browser_download_verified' || raw.kind === 'browser_download_verified') {
      seenBrowserSurface = true;
      // Attach late verified download record to the nearest preceding browser click/navigate step
      // (matching origin/tabId/targetId when present), or synthesize a wait_artifact producer step.
      const rawOrigin = typeof raw.origin === 'string' ? raw.origin.trim() : '';
      const rawTabId = raw.tabId !== undefined && raw.tabId !== null ? String(raw.tabId).trim() : '';
      const rawTargetId = typeof raw.targetId === 'string' ? raw.targetId.trim() : '';
      let targetStep = null;
      for (let i = recorded.length - 1; i >= 0; i--) {
        const cand = recorded[i];
        if (!cand || cand.surface === 'desktop') continue;
        if (cand.type !== 'click' && cand.type !== 'navigate') continue;
        if (cand._artifactProducerToken) continue;
        if (rawTabId && cand._traceTabId && cand._traceTabId !== rawTabId) continue;
        if (rawTargetId && cand._traceTargetId && cand._traceTargetId !== rawTargetId) continue;
        const candOrigin = cand.origin || (cand.expectedRoute ? (() => { try { return new URL(cand.expectedRoute).origin; } catch { return ''; } })() : '');
        if (rawOrigin && candOrigin && candOrigin !== rawOrigin) continue;
        targetStep = cand;
        if (cand.type === 'click') break;
      }
      if (targetStep) {
        registerBrowserArtifactProducer(raw, targetStep);
      } else {
        const waitArtStep = {
          surface: 'browser',
          type: 'wait_artifact',
          timeoutMs: 15000,
          ...(ts !== null ? { timestamp: ts } : {})
        };
        registerBrowserArtifactProducer(raw, waitArtStep);
        recorded.push(waitArtStep);
      }
      continue;
    }

    if (action === 'navigate') {
      if (!sanitizedUrl) continue;
      seenBrowserSurface = true;
      inSensitiveSegment = false;
      lastBarrierReason = '';
      currentRoute = sanitizedUrl.urlTemplate;
      const prev = recorded.at(-1);
      if (prev && prev.type === 'navigate' && prev.urlTemplate === sanitizedUrl.urlTemplate) continue;
      const navStep = {
        type: 'navigate',
        urlTemplate: sanitizedUrl.urlTemplate,
        origin: sanitizedUrl.origin,
        ...(sanitizedUrl.queryOrHashRedacted ? { queryOrHashRedacted: true } : {}),
        ...(raw.tabId !== undefined && raw.tabId !== null ? { _traceTabId: String(raw.tabId).trim() } : {}),
        ...(typeof raw.targetId === 'string' && raw.targetId.trim() ? { _traceTargetId: raw.targetId.trim() } : {}),
        ...(ts !== null ? { timestamp: ts } : {})
      };
      registerBrowserArtifactProducer(raw, navStep);
      recorded.push(navStep);
      continue;
    }

    if (action === 'set_value' || action === 'type_text' || action === 'select') {
      const preSensitive =
        raw.sensitive === true ||
        isSensitiveFieldMeta({
          inputType: action === 'select' ? 'select' : raw.inputType,
          autocomplete: raw.autocomplete,
          name: raw.name,
          id: raw.id,
          ariaLabel: raw.labelHint,
          placeholder: raw.textHint,
          selector: typeof raw.selector === 'string' ? raw.selector : ''
        });
      const selInfo = extractTraceSelectors(raw, { sensitive: preSensitive });
      const sensitive =
        preSensitive ||
        isSensitiveFieldMeta({
          selector: selInfo.selector
        });
      if (sensitive) {
        seenBrowserSurface = true;
        recordSensitiveBarrier(raw.reason || 'sensitive_input', {
          stepRoute,
          ts,
          explicitBarrier: false
        });
        continue;
      }
      if (!isValidSelector(selInfo.selector)) continue;
      const art = resolveDesktopArtifactConsumer(raw);
      if (art.status === 'forbidden') {
        seenBrowserSurface = true;
        recordSensitiveBarrier('executable_artifact_forbidden', {
          stepRoute,
          ts,
          explicitBarrier: true
        });
        continue;
      }
      seenBrowserSurface = true;
      inSensitiveSegment = false;
      lastBarrierReason = '';
      const rawInputType = String(
        action === 'select' ? 'select' : (raw.inputType ?? (art.status === 'linked' ? 'file' : 'text'))
      ).toLowerCase().trim();
      const inputType = SAFE_INPUT_TYPES.has(rawInputType) ? rawInputType : (art.status === 'linked' ? 'file' : 'text');
      const labelHint = scrubTextHintForPii(cleanTextHint(raw.labelHint, 80));
      recorded.push({
        type: 'set_value',
        selector: selInfo.selector,
        ...(selInfo.fallbackSelectors.length ? { fallbackSelectors: selInfo.fallbackSelectors } : {}),
        ...(selInfo.selectorBundle ? { selectorBundle: selInfo.selectorBundle } : {}),
        ...(art.status === 'linked'
          ? { valueFrom: art.ref, _artifactConsumerSlot: art.slot, inputType }
          : { inputType, required: true }),
        ...(action === 'type_text' ? { inputMethod: 'type_text' } : {}),
        sensitive: false,
        ...(labelHint ? { labelHint } : {}),
        ...(stepRoute ? { expectedRoute: stepRoute } : {}),
        ...(ts !== null ? { timestamp: ts } : {})
      });
      continue;
    }

    if (action === 'click' || action === 'double_click') {
      const roleLower = String(raw.role ?? '').trim().toLowerCase();
      const isControlClick = roleLower !== 'button' && roleLower !== 'link';
      const preClickSensitive =
        raw.sensitive === true ||
        String(raw.inputType ?? '').trim().toLowerCase() === 'password' ||
        (isControlClick && isSensitiveFieldMeta({
          inputType: raw.inputType,
          autocomplete: raw.autocomplete,
          name: raw.name,
          id: raw.id,
          ariaLabel: raw.labelHint,
          placeholder: raw.textHint,
          selector: typeof raw.selector === 'string' ? raw.selector : ''
        }));
      if (preClickSensitive) {
        seenBrowserSurface = true;
        recordSensitiveBarrier(raw.reason || 'sensitive_action', {
          stepRoute,
          ts,
          explicitBarrier: false
        });
        continue;
      }
      const selInfo = extractTraceSelectors(raw, { sensitive: false });
      if (isControlClick && isSensitiveFieldMeta({ selector: selInfo.selector })) {
        seenBrowserSurface = true;
        recordSensitiveBarrier(raw.reason || 'sensitive_action', {
          stepRoute,
          ts,
          explicitBarrier: false
        });
        continue;
      }
      if (!isValidSelector(selInfo.selector)) continue;
      seenBrowserSurface = true;
      inSensitiveSegment = false;
      lastBarrierReason = '';
      const textHint = scrubTextHintForPii(cleanTextHint(raw.textHint || raw.labelHint, 80));
      const detected = detectRiskyStep({
        selector: selInfo.selector,
        fallbackSelectors: selInfo.fallbackSelectors,
        textHint,
        role: raw.role,
        isSubmit: raw.isSubmit === true
      });
      const clickStep = {
        type: 'click',
        selector: selInfo.selector,
        ...(selInfo.fallbackSelectors.length ? { fallbackSelectors: selInfo.fallbackSelectors } : {}),
        ...(selInfo.selectorBundle ? { selectorBundle: selInfo.selectorBundle } : {}),
        ...(action === 'double_click' || raw.clickCount === 2 ? { clickCount: 2 } : {}),
        ...(textHint ? { textHint } : {}),
        ...(detected.risky ? { risky: true, riskReason: detected.riskReason } : {}),
        ...(raw.isSubmit === true ? { isSubmit: true } : {}),
        ...(stepRoute ? { expectedRoute: stepRoute } : {}),
        ...(raw.tabId !== undefined && raw.tabId !== null ? { _traceTabId: String(raw.tabId).trim() } : {}),
        ...(typeof raw.targetId === 'string' && raw.targetId.trim() ? { _traceTargetId: raw.targetId.trim() } : {}),
        ...(ts !== null ? { timestamp: ts } : {})
      };
      registerBrowserArtifactProducer(raw, clickStep);
      recorded.push(clickStep);
      continue;
    }

    if (action === 'keypress') {
      const hasRawKey = raw.key !== undefined && raw.key !== null && String(raw.key).trim() !== '';
      const safeKey = hasRawKey ? normalizeSafeTraceKey(String(raw.key)) : null;
      if (!safeKey) {
        if (raw.sensitive === true) {
          seenBrowserSurface = true;
          recordSensitiveBarrier(raw.reason || 'sensitive_input', {
            stepRoute,
            ts,
            explicitBarrier: false
          });
        }
        continue;
      }
      if (raw.sensitive === true) {
        seenBrowserSurface = true;
        recordSensitiveBarrier(raw.reason || 'sensitive_input', {
          stepRoute,
          ts,
          explicitBarrier: false
        });
        continue;
      }
      // Never append an automatic Enter/Tab/submit keypress while inside a sensitive segment.
      if (inSensitiveSegment) continue;
      if (safeKey !== 'Enter') continue;
      seenBrowserSurface = true;
      const selInfo = extractTraceSelectors(raw, { sensitive: false });
      recorded.push({
        type: 'keypress',
        key: 'Enter',
        ...(isValidSelector(selInfo.selector) ? { selector: selInfo.selector } : {}),
        ...(selInfo.fallbackSelectors.length ? { fallbackSelectors: selInfo.fallbackSelectors } : {}),
        ...(selInfo.selectorBundle ? { selectorBundle: selInfo.selectorBundle } : {}),
        risky: true,
        riskReason: 'enter_keypress_submit',
        ...(stepRoute ? { expectedRoute: stepRoute } : {}),
        ...(ts !== null ? { timestamp: ts } : {})
      });
    }
  }

  const compressed = compressRecordedSteps(recorded);
  const usedKeys = new Set();
  const cleanSteps = [];
  const artifactSummaryBySlot = new Map();

  for (const step of compressed) {
    if (!step || typeof step !== 'object' || !VALID_ALL_DRAFT_STEP_TYPES.has(step.type)) continue;
    const clean = {};
    for (const [k, v] of Object.entries(step)) {
      if (
        k === 'timestamp' ||
        k === 'ts' ||
        k.startsWith('_artifact') ||
        k.startsWith('_trace') ||
        TRACE_PLAINTEXT_KEYS.has(k) ||
        TRUST_EXEMPTION_KEYS.has(k) ||
        TRACE_PATH_KEYS.has(k)
      ) {
        continue;
      }
      clean[k] = v;
    }

    if (clean.type === 'wait_artifact') {
      const slot = clean.slot || clean.producesArtifact?.slot;
      if (!slot || !ARTIFACT_SLOT_NAME_RE.test(String(slot))) continue;
      clean.slot = ARTIFACT_SLOT_NAME_RE.exec(String(slot))[1];
      if (!Array.isArray(clean.allowedExtensions) && Array.isArray(clean.producesArtifact?.allowedExtensions)) {
        clean.allowedExtensions = clean.producesArtifact.allowedExtensions;
      }
    } else if (clean.type === 'navigate') {
      const prev = cleanSteps.at(-1);
      if (prev && prev.type === 'navigate' && prev.urlTemplate === clean.urlTemplate) continue;
    } else if (clean.type === 'set_value') {
      if (!isValidSelector(clean.selector)) continue;
      if (!clean.valueFrom) {
        clean.inputKey = nextNeutralInputKey(usedKeys);
        clean.sensitive = false;
        clean.required = true;
      } else {
        delete clean.inputKey;
        clean.sensitive = false;
      }
      clean.risky = true;
      clean.riskReason = clean.riskReason || (clean.valueFrom ? 'browser_artifact_upload' : 'form_input_write');
    } else if (clean.type === 'click') {
      if (!isValidSelector(clean.selector)) continue;
      const risk = classifyWorkflowClickRisk({
        selector: clean.selector,
        fallbackSelectors: clean.fallbackSelectors,
        textHint: clean.textHint
      });
      clean.risky = true;
      clean.riskReason = clean.riskReason || risk.riskReason;
    } else if (clean.type === 'keypress') {
      if (clean.key !== 'Enter') continue;
      clean.risky = true;
      clean.riskReason = clean.riskReason || 'enter_keypress_submit';
    } else if (clean.type === 'manual_barrier') {
      clean.reason = cleanTextHint(clean.reason, 120) || 'manual_barrier';
    } else if (clean.type === 'desktop_launch') {
      clean.surface = 'desktop';
      clean.risky = true;
      clean.riskReason = clean.riskReason || (clean.artifactArg ? 'desktop_launch_with_artifact' : 'desktop_launch');
    } else if (clean.type === 'desktop_activate_window') {
      clean.surface = 'desktop';
      clean.actionIntent = 'readonly_nav';
      clean.risky = false;
    } else if (clean.type === 'desktop_click') {
      clean.surface = 'desktop';
      clean.risky = true;
      clean.riskReason = clean.riskReason || 'desktop_interactive_click';
    } else if (clean.type === 'desktop_set_value') {
      clean.surface = 'desktop';
      if (!clean.valueFrom) {
        clean.inputKey = nextNeutralInputKey(usedKeys);
        clean.inputType = 'text';
        clean.sensitive = false;
        clean.required = true;
      }
      clean.risky = true;
      clean.riskReason = clean.riskReason || (clean.valueFrom ? 'desktop_artifact_input' : 'desktop_form_input_write');
    } else if (clean.type === 'desktop_keypress') {
      clean.surface = 'desktop';
      clean.risky = true;
      clean.riskReason = clean.riskReason || (clean.key === 'Enter' ? 'desktop_enter_keypress_submit' : 'desktop_shortcut_keypress');
    }

    const stepNum = cleanSteps.length + 1;
    const producedSlot = clean.producesArtifact?.slot || (clean.type === 'wait_artifact' ? clean.slot : '');
    if (producedSlot) {
      const slot = producedSlot;
      const producedExts = clean.producesArtifact?.allowedExtensions ?? clean.allowedExtensions ?? [];
      const rec = artifactSummaryBySlot.get(slot) ?? {
        slot,
        kind: 'downloaded_file',
        producerStep: stepNum,
        consumerSteps: [],
        allowedExtensions: []
      };
      rec.producerStep = stepNum;
      rec.allowedExtensions = [...new Set([...rec.allowedExtensions, ...producedExts])];
      artifactSummaryBySlot.set(slot, rec);
    }
    const consumerSlotMatch = ARTIFACT_SLOT_NAME_RE.exec(String(clean.artifactArg?.ref ?? clean.valueFrom ?? ''));
    if (consumerSlotMatch) {
      const slot = consumerSlotMatch[1];
      const rec = artifactSummaryBySlot.get(slot);
      if (rec) rec.consumerSteps.push(stepNum);
    }

    cleanSteps.push(clean);
  }

  if (!cleanSteps.length) {
    throw Error('NO_RECORDABLE_STEPS: no recordable steps found for this turn.');
  }
  if (containsRawValueKey(cleanSteps)) {
    throw Error('INVALID_TEST_CASE: compiled workflow draft failed zero-plaintext assertion.');
  }

  const hasDesktopSteps = seenDesktopSurface || cleanSteps.some((s) => s.surface === 'desktop' || VALID_DESKTOP_V2_STEP_TYPES.has(s.type));
  const hasBrowserSteps = cleanSteps.some(
    (s) => s.surface !== 'desktop' && !VALID_DESKTOP_V2_STEP_TYPES.has(s.type) && (s.type !== 'manual_barrier' || seenBrowserSurface)
  );

  // Pure browser path: preserve 100% identical output shape to legacy v2 browser_workflow_draft.
  if (!hasDesktopSteps) {
    let defaultTitle = 'Recorded turn workflow';
    if (firstOrigin && firstOrigin !== 'file://') {
      try {
        const host = new URL(firstOrigin).hostname;
        if (host) defaultTitle = `Workflow (${host})`;
      } catch {}
    }
    const finalTitle = cleanTextHint(name, 180) || defaultTitle;
    const browserDraft = createDraftObject({
      source: 'recorded',
      title: finalTitle,
      expectedOrigin: firstOrigin,
      expectedRoute: firstRoute,
      expectedRouteQueryOrHashRedacted: firstQueryOrHashRedacted,
      steps: cleanSteps,
      now: now instanceof Date ? now : new Date(now)
    });
    const browserArtifacts = [...artifactSummaryBySlot.values()];
    if (browserArtifacts.length) {
      browserDraft.artifacts = browserArtifacts;
    }
    return browserDraft;
  }

  // Desktop-only or Mixed browser+desktop v2 draft path.
  const desktopAppMap = new Map();
  for (const s of cleanSteps) {
    if (s.surface !== 'desktop') continue;
    const ws = s.windowSpec || s.waitForWindow || s.uiaBundle?.windowSpec;
    const key = s.appKey || ws?.appKey || (s.processName ? `win:${s.processName}` : '');
    if (!key) continue;
    if (!desktopAppMap.has(key)) {
      desktopAppMap.set(key, {
        appKey: key,
        ...(ws?.processName || s.processName ? { processName: ws?.processName || s.processName } : {}),
        ...(ws?.windowClass ? { windowClass: ws.windowClass } : {}),
        ...(ws?.titlePattern ? { titlePattern: ws.titlePattern } : {}),
        ...(ws?.frameworkId ? { frameworkId: ws.frameworkId } : {})
      });
    }
  }
  const desktopApps = [...desktopAppMap.values()];
  const isMixed = hasBrowserSteps;
  const draftKind = isMixed ? 'mixed_workflow_draft' : 'desktop_workflow_draft';
  const surfaces = isMixed ? ['browser', 'desktop'] : ['desktop'];

  // Tag browser steps explicitly when mixed for clear cross-surface provenance.
  const finalSteps = isMixed
    ? cleanSteps.map((s) => (s.surface ? s : { surface: 'browser', ...s }))
    : cleanSteps;

  // Merge browser parameters (via buildDraftParameters) + desktop_set_value parameters.
  const mergedParams = buildDraftParameters(finalSteps);
  const seenParamKeys = new Set(mergedParams.map((p) => p.key));
  for (const step of finalSteps) {
    if (step.type === 'desktop_set_value' && step.inputKey && !seenParamKeys.has(step.inputKey)) {
      seenParamKeys.add(step.inputKey);
      mergedParams.push({
        key: step.inputKey,
        inputType: step.inputType || 'text',
        sensitive: step.sensitive === true,
        required: step.required !== false
      });
    }
  }

  const artifacts = [...artifactSummaryBySlot.values()];

  let defaultTitle = isMixed ? 'Mixed turn workflow' : 'Desktop turn workflow';
  const firstDeskProc = desktopApps[0]?.processName || desktopApps[0]?.appKey?.replace(/^win:/, '') || '';
  if (isMixed && firstOrigin && firstOrigin !== 'file://') {
    try {
      const host = new URL(firstOrigin).hostname;
      if (host && firstDeskProc) defaultTitle = `Mixed workflow (${host} + ${firstDeskProc})`;
      else if (host) defaultTitle = `Mixed workflow (${host})`;
    } catch {}
  } else if (firstDeskProc) {
    defaultTitle = `Desktop workflow (${firstDeskProc})`;
  }
  const finalTitle = cleanTextHint(name, 180) || defaultTitle;

  const baseDraft = createDraftObject({
    source: 'recorded',
    title: finalTitle,
    expectedOrigin: isMixed ? firstOrigin : '',
    expectedRoute: isMixed ? firstRoute : '',
    expectedRouteQueryOrHashRedacted: isMixed ? firstQueryOrHashRedacted : false,
    steps: finalSteps,
    now: now instanceof Date ? now : new Date(now)
  });

  const draft = {
    ...baseDraft,
    kind: draftKind,
    surfaces,
    desktopApps,
    ...(artifacts.length ? { artifacts } : {}),
    parameters: mergedParams,
    hasRiskySteps: finalSteps.some((s) => s.risky === true),
    hasManualBarriers: finalSteps.some((s) => s.type === 'manual_barrier'),
    steps: finalSteps
  };

  if (containsRawValueKey(draft.steps) || containsRawValueKey(draft.artifacts)) {
    throw Error('INVALID_TEST_CASE: compiled workflow draft failed zero-plaintext assertion.');
  }
  if (LOCAL_PATH_LEAK_RE.test(JSON.stringify(draft))) {
    throw Error('INVALID_TEST_CASE: compiled workflow draft contains disallowed local machine path.');
  }
  return draft;
}

function normalizeWorkflowLocale(raw) {
  const text = String(raw ?? '').trim().toLowerCase();
  if (!text) return 'zh';
  return /^en\b/i.test(text) ? 'en' : 'zh';
}

function applyDriftEntryToStep(targetStep, entry) {
  const isDesktopTarget = targetStep?.surface === 'desktop' || VALID_DESKTOP_V2_STEP_TYPES.has(targetStep?.type);
  const hasValidUiaBundle =
    Boolean(
      entry.suggestedUiaBundle &&
      typeof entry.suggestedUiaBundle === 'object' &&
      !Array.isArray(entry.suggestedUiaBundle) &&
      !containsRawValueKey(entry.suggestedUiaBundle) &&
      !LOCAL_PATH_LEAK_RE.test(JSON.stringify(entry.suggestedUiaBundle))
    );
  const isDesktopRepin = isDesktopTarget || entry.surface === 'desktop';
  if (isDesktopRepin) {
    if (!isDesktopTarget || !hasValidUiaBundle) {
      throw Error('INVALID_TEST_CASE: desktop drift entry requires a valid suggestedUiaBundle on a desktop step.');
    }
    const suggestedEntries = Array.isArray(entry.suggestedUiaBundle.entries)
      ? entry.suggestedUiaBundle.entries
      : [];
    const prevEntries = Array.isArray(targetStep.uiaBundle?.entries) ? targetStep.uiaBundle.entries : [];
    const seenExprs = new Set(suggestedEntries.map((e) => String(e?.expr ?? '')));
    const retainedPrev = prevEntries.filter((e) => {
      const expr = String(e?.expr ?? '');
      if (!expr || seenExprs.has(expr)) return false;
      seenExprs.add(expr);
      return true;
    });
    const mergedUiaBundle = retainedPrev.length
      ? {
          ...entry.suggestedUiaBundle,
          entries: [...suggestedEntries, ...retainedPrev].slice(0, 6)
        }
      : entry.suggestedUiaBundle;
    return {
      ...targetStep,
      uiaBundle: mergedUiaBundle,
      ...(targetStep.windowSpec && entry.suggestedUiaBundle.windowSpec
        ? { windowSpec: entry.suggestedUiaBundle.windowSpec }
        : {})
    };
  }
  if (!isValidSelector(entry.suggestedSelector)) {
    throw Error('INVALID_TEST_CASE: drift entry lacks a valid suggestedSelector.');
  }
  const prevFallbacks = Array.isArray(targetStep.fallbackSelectors) ? targetStep.fallbackSelectors : [];
  const nextFallbacks = [targetStep.selector, ...prevFallbacks]
    .filter((sel) => isValidSelector(sel) && sel !== entry.suggestedSelector)
    .slice(0, 3);
  return {
    ...targetStep,
    selector: entry.suggestedSelector,
    ...(nextFallbacks.length ? { fallbackSelectors: nextFallbacks } : {}),
    ...(entry.suggestedBundle ? { selectorBundle: entry.suggestedBundle } : {})
  };
}

// ---------------------------------------------------------------------------
// Main HTTP handler factory
// ---------------------------------------------------------------------------

export function createWorkflowHttpHandler({
  env = process.env,
  trustedRequest,
  trustTransport = false,
  getActiveRecording = null,
  onIndexChanged = null,
  controlDir = '',
  traceFile = '',
  getTurnTimeline = null,
  locale,
  getLocale = null,
  now = Date.now
} = {}) {
  // Handler-scoped single-use 5-minute preview token store (strictly zero disk writes on preview).
  const previewTokens = new Map();
  const inFlightPreviewTokens = new Set();

  const resolveRequestLocale = (request, parsedUrl, bodyLocale) => {
    const queryLocale = parsedUrl?.searchParams?.get('locale');
    if (typeof queryLocale === 'string' && queryLocale.trim()) {
      return normalizeWorkflowLocale(queryLocale);
    }
    if (typeof bodyLocale === 'string' && bodyLocale.trim()) {
      return normalizeWorkflowLocale(bodyLocale);
    }
    if (typeof getLocale === 'function') {
      try {
        const hostLocale = getLocale(request);
        if (typeof hostLocale === 'string' && hostLocale.trim()) {
          return normalizeWorkflowLocale(hostLocale);
        }
      } catch { /* fall back */ }
    }
    if (typeof locale === 'string' && locale.trim()) {
      return normalizeWorkflowLocale(locale);
    }
    const headerLocale = request?.headers?.['x-wcu-locale'];
    if (typeof headerLocale === 'string' && headerLocale.trim()) {
      return normalizeWorkflowLocale(headerLocale);
    }
    const acceptLang = request?.headers?.['accept-language'];
    if (typeof acceptLang === 'string' && /^en\b/i.test(acceptLang.trim())) {
      return 'en';
    }
    return 'zh';
  };

  const sweepPreviews = () => {
    const ts = now();
    for (const [token, entry] of previewTokens) {
      if (entry.expiresAt <= ts) previewTokens.delete(token);
    }
  };

  const notifyIndexChanged = async () => {
    if (typeof onIndexChanged === 'function') {
      await onIndexChanged(env);
    } else {
      const { syncLearnedIndex } = await loadLearnedIndex();
      await syncLearnedIndex(env).catch(() => {});
    }
  };

  return async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store'
      });
      response.end(JSON.stringify(body));
    };

    if (!(await isTrustedLoopbackRequest(request, { trustedRequest, trustTransport }))) {
      return send(403, { ok: false, error: 'FORBIDDEN' });
    }

    try {
      if (request.method === 'GET') {
        const parsedUrl = new URL(request.url || WORKFLOWS_ROUTE, 'http://127.0.0.1');
        const op = parsedUrl.searchParams.get('op') || 'list';

        if (op === 'list') {
          const [
            { computeWorkflowContentDigest, computeWorkflowRevision, listCaseDetails },
            { readDriftLogs },
            { appForUrl }
          ] = await Promise.all([loadTestCases(), loadWorkflowHealing(), loadExperience()]);
          const [{ cases }, { drafts }, driftLogs] = await Promise.all([
            listCaseDetails(env).catch(() => ({ cases: [] })),
            listDrafts(env, { includeMetadata: true }).catch(() => ({ drafts: [] })),
            readDriftLogs(testCasesRoot(env)).catch(() => [])
          ]);
          const pendingByName = new Map();
          let pendingDriftTotal = 0;
          for (const d of driftLogs) {
            if (d.status !== 'pending') continue;
            pendingDriftTotal++;
            pendingByName.set(d.workflowName, (pendingByName.get(d.workflowName) ?? 0) + 1);
          }
          const workflows = cases.map((def) => {
            const origin = def.version === 2 ? String(def.target?.origin ?? '') : '';
            const site = origin && origin !== 'file://' ? appForUrl(origin) : null;
            const firstDeskApp = Array.isArray(def.desktopApps) && def.desktopApps.length ? def.desktopApps[0] : null;
            return {
              name: def.name,
              version: def.version,
              ...(def.version === 2 ? { kind: def.kind || 'browser_workflow' } : {}),
              ...(Array.isArray(def.surfaces) && def.surfaces.length ? { surfaces: def.surfaces } : {}),
              digest: computeWorkflowContentDigest(def),
              revision: computeWorkflowRevision(def),
              appKey: def.version === 2 ? (site?.key || firstDeskApp?.appKey || '') : String(def.appKey ?? ''),
              appLabel: def.version === 2 ? (site?.label || origin || firstDeskApp?.processName || firstDeskApp?.appKey || '') : String(def.appLabel ?? ''),
              origin,
              description: String(def.description ?? ''),
              stepCount: Array.isArray(def.steps) ? def.steps.length : 0,
              aliases: Array.isArray(def.aliases) ? def.aliases : [],
              disabled: def.disabled === true,
              needsRecheck: def.needsRecheck === true,
              lastFailureReason: String(def.lastFailureReason ?? ''),
              lastSuccessAt: String(def.lastSuccessAt ?? ''),
              hasRiskySteps: def.hasRiskySteps === true,
              pendingDriftCount: pendingByName.get(def.name) ?? 0
            };
          });
          return send(200, {
            ok: true,
            workflows,
            drafts,
            activeRecording: typeof getActiveRecording === 'function' ? getActiveRecording() : null,
            pendingDriftTotal
          });
        }

        if (op === 'detail') {
          const name = parsedUrl.searchParams.get('name') ?? '';
          if (!isCleanName(name)) return send(400, { ok: false, error: 'INVALID_TEST_CASE' });
          const [{ computeWorkflowContentDigest, computeWorkflowRevision, getCase }, { readDriftLogs }] =
            await Promise.all([loadTestCases(), loadWorkflowHealing()]);
          const def = await getCase(name, env);
          const driftLogs = await readDriftLogs(testCasesRoot(env), name).catch(() => []);
          const stepStability = (def.steps ?? []).map((step, index) => {
            if (step?.uiaBundle) {
              return {
                step: index + 1,
                surface: 'desktop',
                bestScore: step.uiaBundle.bestScore ?? null,
                stability: step.uiaBundle.stability ?? null,
                fragile: step.uiaBundle.fragile === true
              };
            }
            if (step?.selectorBundle) {
              return {
                step: index + 1,
                bestScore: step.selectorBundle.bestScore,
                stability: step.selectorBundle.stability,
                fragile: step.selectorBundle.fragile === true
              };
            }
            if (step?.selector) {
              const scored = scoreSelectorStability(step.selector);
              return { step: index + 1, bestScore: scored.score, stability: scored.stability, fragile: scored.score < 55 };
            }
            return { step: index + 1, bestScore: null, stability: null, fragile: false };
          });
          return send(200, {
            ok: true,
            workflow: def,
            revision: computeWorkflowRevision(def),
            digest: computeWorkflowContentDigest(def),
            driftLogs,
            stepStability
          });
        }

        if (op === 'draft-detail') {
          const draftId = parsedUrl.searchParams.get('draftId') ?? '';
          if (!DRAFT_ID_RE.test(draftId)) return send(400, { ok: false, error: 'INVALID_TEST_CASE' });
          const draft = await getDraft(draftId, env);
          return send(200, { ok: true, draft, draftDigest: computeDraftDigest(draft) });
        }

        if (op === 'export') {
          const name = parsedUrl.searchParams.get('name') ?? '';
          if (!isCleanName(name)) return send(400, { ok: false, error: 'INVALID_TEST_CASE' });
          const { getCase } = await loadTestCases();
          const def = await getCase(name, env);
          const exported = exportPortableWorkflowBundle(def);
          return send(200, { ok: true, ...exported });
        }

        return send(400, { ok: false, error: 'UNSUPPORTED_OP' });
      }

      if (request.method !== 'POST') {
        return send(405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
      }

      const body = await readJsonWithLimits(request);

      // ---- POST op: draft-from-turn ----
      if (body.op === 'draft-from-turn') {
        if (!exactKeys(body, ['op', 'sessionId', 'turnId', 'name', 'traceSteps'])) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        const hasSessionId = body.sessionId !== undefined && body.sessionId !== null;
        if (hasSessionId && (typeof body.sessionId !== 'string' || !body.sessionId.trim() || body.sessionId.length > 128 || /[\x00-\x1f\x7f]/.test(body.sessionId))) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        const sessionId = hasSessionId ? body.sessionId.trim() : '';
        const hasTurnId = body.turnId !== undefined && body.turnId !== null && String(body.turnId).trim() !== '';
        if (hasTurnId && ((typeof body.turnId !== 'string' && !Number.isSafeInteger(body.turnId)) || String(body.turnId).length > 64 || /[\x00-\x1f\x7f]/.test(String(body.turnId)))) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        const turnId = hasTurnId ? String(body.turnId).trim() : undefined;
        if (body.name !== undefined && typeof body.name !== 'string') {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        const hasExplicitTrace = body.traceSteps !== undefined;
        if (hasExplicitTrace && (!Array.isArray(body.traceSteps) || body.traceSteps.length > 500)) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        if (!hasExplicitTrace && !sessionId) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }

        const resolvedTraceFile = traceFile
          || (controlDir ? path.join(controlDir, 'turn-trace.jsonl') : '')
          || (env?.WCU_CONTROL_DIR ? path.join(env.WCU_CONTROL_DIR, 'turn-trace.jsonl') : '');

        let steps = hasExplicitTrace ? body.traceSteps : [];
        if (!hasExplicitTrace && resolvedTraceFile && isValidTraceSessionId(sessionId)) {
          steps = await readRedactedTurnTrace(resolvedTraceFile, { sessionId, turnId });
        }
        let timeline = null;
        if ((!steps || !steps.length) && typeof getTurnTimeline === 'function' && isValidTraceSessionId(sessionId)) {
          const parsedTurnNum = turnId !== undefined ? Number.parseInt(normalizeTurnToken(turnId), 10) : NaN;
          timeline = Number.isSafeInteger(parsedTurnNum)
            ? (await getTurnTimeline(sessionId, parsedTurnNum)) ?? null
            : (await getTurnTimeline(sessionId)) ?? null;
        }

        const draft = compileTurnTraceToDraft({
          traceSteps: steps,
          timeline,
          name: body.name,
          sessionId: sessionId || undefined,
          turnId,
          now: new Date(now())
        });
        await writeDraft(draft, env);
        const riskCount = draft.steps.filter((s) => s.risky === true).length;
        return send(200, {
          ok: true,
          kind: draft.kind,
          draftId: draft.draftId,
          draftDigest: computeDraftDigest(draft),
          draft,
          stepCount: draft.steps.length,
          riskCount,
          ...(Array.isArray(draft.surfaces) ? { surfaces: draft.surfaces } : {}),
          ...(Array.isArray(draft.desktopApps) ? { desktopApps: draft.desktopApps } : {}),
          ...(Array.isArray(draft.artifacts) ? { artifactCount: draft.artifacts.length } : {})
        });
      }

      // ---- POST op: draft-edit ----
      if (body.op === 'draft-edit') {
        if (
          !exactKeys(body, ['op', 'draftId', 'draftDigest', 'patch']) ||
          !DRAFT_ID_RE.test(String(body.draftId ?? '')) ||
          typeof body.draftDigest !== 'string' ||
          !body.draftDigest ||
          !exactKeys(body.patch, ['title', 'description', 'stepOrder', 'removeSteps', 'parameterRenames', 'parameters', 'stepPatches'])
        ) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        const file = draftFileFor(body.draftId, env);
        const { withLock } = await loadExperience();
        const result = await withLock(file, async () => {
          const draft = await getDraft(body.draftId, env);
          if (computeDraftDigest(draft) !== body.draftDigest) {
            throw Error('WORKFLOW_CONFLICT: draft was modified since it was loaded.');
          }
          const { steps, parameters } = await applyStepsAndParamPatch(draft.steps, draft.parameters, body.patch);
          const derived = recomputeWorkflowDerivedMetadata(steps, draft.artifacts);
          const updated = {
            ...draft,
            ...(body.patch.title !== undefined ? { title: cleanTextHint(body.patch.title, 180) || draft.title } : {}),
            ...(body.patch.description !== undefined
              ? cleanTextHint(body.patch.description, 500)
                ? { description: cleanTextHint(body.patch.description, 500) }
                : {}
              : {}),
            parameters,
            hasRiskySteps: steps.some((s) => s.risky === true),
            hasManualBarriers: steps.some((s) => s.type === 'manual_barrier'),
            updatedAt: new Date(now()).toISOString(),
            steps
          };
          if (derived.artifacts.length) updated.artifacts = derived.artifacts;
          else delete updated.artifacts;
          if (draft.kind !== 'browser_workflow_draft' || derived.hasDesktop) {
            if (derived.surfaces.length) updated.surfaces = derived.surfaces;
            if (derived.desktopApps.length) updated.desktopApps = derived.desktopApps;
            else delete updated.desktopApps;
          }
          if (body.patch.description !== undefined && !cleanTextHint(body.patch.description, 500)) {
            delete updated.description;
          }
          await writeDraft(updated, env);
          return { draft: updated, draftDigest: computeDraftDigest(updated) };
        });
        return send(200, { ok: true, ...result });
      }

      // ---- POST op: draft-promote ----
      if (body.op === 'draft-promote') {
        if (
          !exactKeys(body, ['op', 'draftId', 'draftDigest', 'name', 'description', 'aliases', 'replace', 'stepIndices', 'parameterRenames', 'parameters']) ||
          !DRAFT_ID_RE.test(String(body.draftId ?? '')) ||
          typeof body.draftDigest !== 'string' ||
          !body.draftDigest ||
          !isCleanName(body.name)
        ) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        const file = draftFileFor(body.draftId, env);
        const [{ withLock }, { computeWorkflowRevision, getCase, saveDraftAsWorkflow }] = await Promise.all([
          loadExperience(),
          loadTestCases()
        ]);
        const promoted = await withLock(file, async () => {
          const draft = await getDraft(body.draftId, env);
          if (computeDraftDigest(draft) !== body.draftDigest) {
            throw Error('WORKFLOW_CONFLICT: draft was modified since it was loaded.');
          }
          let preloaded = draft;
          if (body.parameterRenames !== undefined) {
            const { steps, parameters } = await applyStepsAndParamPatch(draft.steps, draft.parameters, {
              parameterRenames: body.parameterRenames
            });
            preloaded = { ...draft, steps, parameters };
          }
          const saved = await saveDraftAsWorkflow(
            {
              draftId: body.draftId,
              name: body.name,
              ...(body.description !== undefined ? { description: body.description } : {}),
              ...(body.aliases !== undefined ? { aliases: body.aliases } : {}),
              replace: body.replace === true,
              ...(body.stepIndices !== undefined ? { stepIndices: body.stepIndices } : {}),
              ...(body.parameters !== undefined ? { parameters: body.parameters } : {})
            },
            env,
            preloaded
          );
          const stored = await getCase(body.name, env);
          return {
            saved: saved.saved,
            kind: stored.kind,
            version: 2,
            digest: saved.digest,
            revision: computeWorkflowRevision(stored),
            stepCount: saved.stepCount,
            parameters: saved.parameters
          };
        });
        await notifyIndexChanged();
        return send(200, { ok: true, ...promoted });
      }

      // ---- POST op: draft-discard ----
      if (body.op === 'draft-discard') {
        if (
          !exactKeys(body, ['op', 'draftId', 'draftDigest']) ||
          !DRAFT_ID_RE.test(String(body.draftId ?? '')) ||
          typeof body.draftDigest !== 'string' ||
          !body.draftDigest
        ) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        const file = draftFileFor(body.draftId, env);
        const { withLock } = await loadExperience();
        const discarded = await withLock(file, async () => {
          const draft = await getDraft(body.draftId, env);
          if (computeDraftDigest(draft) !== body.draftDigest) {
            throw Error('WORKFLOW_CONFLICT: draft was modified since it was loaded.');
          }
          return discardDraft(body.draftId, env);
        });
        return send(200, { ok: true, ...discarded });
      }

      // ---- POST op: workflow-edit ----
      if (body.op === 'workflow-edit') {
        if (
          !exactKeys(body, ['op', 'name', 'revision', 'digest', 'patch']) ||
          !isCleanName(body.name) ||
          typeof body.revision !== 'string' ||
          !body.revision ||
          typeof body.digest !== 'string' ||
          !body.digest ||
          !exactKeys(body.patch, ['description', 'aliases', 'parameterRenames', 'parameters', 'stepOrder', 'removeSteps', 'stepPatches'])
        ) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        const file = caseFileFor(body.name, env);
        const [
          { withLock },
          { computeWorkflowContentDigest, computeWorkflowRevision, getCase, normalizeWorkflowAliases, saveCase }
        ] = await Promise.all([loadExperience(), loadTestCases()]);
        const updated = await withLock(file, async () => {
          const def = await getCase(body.name, env);
          if (def.version !== 2 || !SUPPORTED_V2_WORKFLOW_KINDS.has(def.kind)) {
            throw Error('INVALID_TEST_CASE: workflow-edit supports v2 workflows only.');
          }
          const liveRev = computeWorkflowRevision(def);
          const liveDigest = computeWorkflowContentDigest(def);
          if (liveRev !== body.revision || liveDigest !== body.digest) {
            throw Error('WORKFLOW_CONFLICT: workflow was modified since it was loaded.');
          }
          const { steps, parameters } = await applyStepsAndParamPatch(def.steps, def.parameters, body.patch);
          const derived = recomputeWorkflowDerivedMetadata(steps, def.artifacts);
          const next = {
            ...def,
            parameters,
            steps,
            risky: steps.some((s) => s.risky === true),
            hasRiskySteps: steps.some((s) => s.risky === true),
            hasManualBarriers: steps.some((s) => s.type === 'manual_barrier'),
            updatedAt: new Date(now()).toISOString()
          };
          if (derived.artifacts.length) next.artifacts = derived.artifacts;
          else delete next.artifacts;
          if (def.kind !== 'browser_workflow' || derived.hasDesktop) {
            if (derived.surfaces.length) next.surfaces = derived.surfaces;
            if (derived.desktopApps.length) next.desktopApps = derived.desktopApps;
            else delete next.desktopApps;
          }
          if (Object.hasOwn(body.patch, 'description')) {
            const cleaned = cleanTextHint(body.patch.description, 500);
            if (cleaned) next.description = cleaned;
            else delete next.description;
          }
          if (Object.hasOwn(body.patch, 'aliases')) {
            const aliases = normalizeWorkflowAliases(body.patch.aliases);
            if (aliases.length) next.aliases = aliases;
            else delete next.aliases;
          }
          next.digest = computeWorkflowDigest(next);
          await saveCase(next, true, env);
          return {
            workflow: next,
            revision: computeWorkflowRevision(next),
            digest: next.digest
          };
        });
        await notifyIndexChanged();
        return send(200, { ok: true, ...updated });
      }

      // ---- POST op: workflow-repin ----
      if (body.op === 'workflow-repin') {
        if (
          !exactKeys(body, ['op', 'name', 'revision', 'digest', 'driftId', 'stepIndex', 'action', 'driftIds', 'applyAll']) ||
          !isCleanName(body.name) ||
          typeof body.revision !== 'string' ||
          !body.revision ||
          typeof body.digest !== 'string' ||
          !body.digest
        ) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        if (body.applyAll !== undefined && typeof body.applyAll !== 'boolean') {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        const hasDriftIds = body.driftIds !== undefined;
        const isApplyAll = body.applyAll === true || body.action === 'apply-all';
        const isBatchMode = isApplyAll || hasDriftIds;
        if (isBatchMode) {
          if (
            body.driftId !== undefined ||
            body.stepIndex !== undefined ||
            (body.action !== undefined && !['apply', 'apply-all'].includes(body.action))
          ) {
            return send(400, { ok: false, error: 'INVALID_BODY' });
          }
          if (hasDriftIds) {
            if (
              !Array.isArray(body.driftIds) ||
              body.driftIds.length === 0 ||
              body.driftIds.length > MAX_WORKFLOW_STEPS ||
              !body.driftIds.every((id) => typeof id === 'string' && id.trim().length > 0)
            ) {
              return send(400, { ok: false, error: 'INVALID_BODY' });
            }
          }
        } else if (
          typeof body.driftId !== 'string' ||
          !body.driftId ||
          !Number.isInteger(body.stepIndex) ||
          !['apply', 'dismiss'].includes(body.action)
        ) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        const file = caseFileFor(body.name, env);
        const [
          { withLock },
          { computeWorkflowContentDigest, computeWorkflowRevision, getCase, saveCase },
          { dismissDriftEntry, markDriftEntriesApplied, markDriftEntryApplied, readDriftLogs }
        ] = await Promise.all([loadExperience(), loadTestCases(), loadWorkflowHealing()]);
        const repinResult = await withLock(file, async () => {
          const def = await getCase(body.name, env);
          if (def.version !== 2 || !SUPPORTED_V2_WORKFLOW_KINDS.has(def.kind)) {
            throw Error('INVALID_TEST_CASE: workflow-repin supports v2 workflows only.');
          }
          const liveRev = computeWorkflowRevision(def);
          const liveDigest = computeWorkflowContentDigest(def);
          if (liveRev !== body.revision || liveDigest !== body.digest) {
            throw Error('WORKFLOW_CONFLICT: workflow was modified since it was loaded.');
          }
          const logs = await readDriftLogs(testCasesRoot(env), body.name);

          if (isBatchMode) {
            let selectedEntries = [];
            const pickStrongestPerStep = (items) => {
              const bestByStep = new Map();
              for (const item of items) {
                const prev = bestByStep.get(item.stepIndex);
                if (
                  !prev ||
                  (item.suggestedScore ?? 0) > (prev.suggestedScore ?? 0) ||
                  ((item.suggestedScore ?? 0) === (prev.suggestedScore ?? 0) &&
                    String(item.recordedAt ?? '') >= String(prev.recordedAt ?? ''))
                ) {
                  bestByStep.set(item.stepIndex, item);
                }
              }
              return [...bestByStep.entries()]
                .sort((a, b) => a[0] - b[0])
                .map(([, item]) => item);
            };
            if (hasDriftIds) {
              const requestedIds = [...new Set(body.driftIds.map((id) => id.trim()))];
              const seenSteps = new Set();
              const matchedRequested = [];
              for (const id of requestedIds) {
                const entry = logs.find((item) => item.driftId === id);
                if (!entry) {
                  throw Error('WORKFLOW_DRIFT_NOT_FOUND: drift entry not found.');
                }
                if (entry.status && entry.status !== 'pending') {
                  throw Error('WORKFLOW_DRIFT_STALE: drift entry is no longer pending.');
                }
                if (entry.workflowDigest && entry.workflowDigest !== liveDigest) {
                  throw Error('WORKFLOW_DRIFT_STALE: drift entry belongs to an older workflow digest and cannot be applied.');
                }
                if (!Number.isInteger(entry.stepIndex) || entry.stepIndex < 0 || entry.stepIndex >= def.steps.length) {
                  throw Error('INVALID_TEST_CASE: stepIndex is out of range for drift entry.');
                }
                if (!isApplyAll && seenSteps.has(entry.stepIndex)) {
                  throw Error('INVALID_TEST_CASE: multiple drift entries target the same stepIndex.');
                }
                seenSteps.add(entry.stepIndex);
                matchedRequested.push(entry);
              }
              selectedEntries = isApplyAll ? pickStrongestPerStep(matchedRequested) : matchedRequested;
            } else {
              const pendingInRange = logs.filter(
                (item) =>
                  item &&
                  item.status === 'pending' &&
                  Number.isInteger(item.stepIndex) &&
                  item.stepIndex >= 0 &&
                  item.stepIndex < def.steps.length
              );
              const eligible = pendingInRange.filter(
                (item) => !item.workflowDigest || item.workflowDigest === liveDigest
              );
              if (!eligible.length) {
                if (pendingInRange.length > 0) {
                  throw Error('WORKFLOW_DRIFT_STALE: no pending drift entries match the current workflow digest.');
                }
                return {
                  revision: liveRev,
                  digest: liveDigest,
                  driftStatus: 'applied',
                  appliedCount: 0,
                  appliedDriftIds: [],
                  appliedStepIndices: [],
                  supersededCount: 0,
                  reanchoredCount: 0,
                  changed: false
                };
              }
              selectedEntries = pickStrongestPerStep(eligible);
            }

            const entryByStep = new Map(selectedEntries.map((item) => [item.stepIndex, item]));
            const nextSteps = def.steps.map((s, idx) => {
              const entry = entryByStep.get(idx);
              return entry ? applyDriftEntryToStep(s, entry) : s;
            });
            const next = {
              ...def,
              steps: nextSteps,
              updatedAt: new Date(now()).toISOString()
            };
            delete next.needsRecheck;
            delete next.lastFailureReason;
            next.digest = computeWorkflowDigest(next);
            await saveCase(next, true, env);
            const appliedDriftIds = selectedEntries.map((item) => item.driftId);
            const appliedStepIndices = selectedEntries.map((item) => item.stepIndex);
            let markRes;
            try {
              markRes = await markDriftEntriesApplied(testCasesRoot(env), body.name, appliedDriftIds, {
                newDigest: next.digest,
                previousDigest: liveDigest,
                alteredStepIndices: appliedStepIndices
              });
            } catch (err) {
              await saveCase(def, true, env).catch(() => {});
              throw err;
            }
            return {
              revision: computeWorkflowRevision(next),
              digest: next.digest,
              driftStatus: 'applied',
              appliedCount: appliedDriftIds.length,
              appliedDriftIds,
              appliedStepIndices,
              supersededCount: markRes.supersededCount ?? 0,
              reanchoredCount: markRes.reanchoredCount ?? 0,
              changed: true
            };
          }

          const entry = logs.find((item) => item.driftId === body.driftId);
          if (!entry) {
            throw Error('WORKFLOW_DRIFT_NOT_FOUND: drift entry not found.');
          }
          if (body.stepIndex < 0 || body.stepIndex >= def.steps.length || entry.stepIndex !== body.stepIndex) {
            throw Error('INVALID_TEST_CASE: stepIndex does not match drift entry.');
          }
          if (body.action === 'dismiss') {
            await dismissDriftEntry(testCasesRoot(env), body.name, body.driftId);
            return {
              revision: liveRev,
              digest: liveDigest,
              driftStatus: 'dismissed',
              changed: false
            };
          }
          if (entry.status && entry.status !== 'pending') {
            throw Error('WORKFLOW_DRIFT_STALE: drift entry is no longer pending.');
          }
          if (entry.workflowDigest && entry.workflowDigest !== liveDigest) {
            throw Error('WORKFLOW_DRIFT_STALE: drift entry belongs to an older workflow digest and cannot be applied.');
          }
          const nextSteps = def.steps.map((s, idx) => (idx === body.stepIndex ? applyDriftEntryToStep(s, entry) : s));
          const next = {
            ...def,
            steps: nextSteps,
            updatedAt: new Date(now()).toISOString()
          };
          delete next.needsRecheck;
          delete next.lastFailureReason;
          next.digest = computeWorkflowDigest(next);
          await saveCase(next, true, env);
          let markRes;
          try {
            markRes = await markDriftEntryApplied(testCasesRoot(env), body.name, body.driftId, {
              newDigest: next.digest,
              previousDigest: liveDigest
            });
          } catch (err) {
            await saveCase(def, true, env).catch(() => {});
            throw err;
          }
          return {
            revision: computeWorkflowRevision(next),
            digest: next.digest,
            driftStatus: 'applied',
            supersededCount: markRes.supersededCount ?? 0,
            reanchoredCount: markRes.reanchoredCount ?? 0,
            changed: true
          };
        });
        if (repinResult.changed) await notifyIndexChanged();
        return send(200, {
          ok: true,
          revision: repinResult.revision,
          digest: repinResult.digest,
          driftStatus: repinResult.driftStatus,
          ...(repinResult.appliedCount !== undefined ? { appliedCount: repinResult.appliedCount } : {}),
          ...(repinResult.appliedDriftIds !== undefined ? { appliedDriftIds: repinResult.appliedDriftIds } : {}),
          ...(repinResult.appliedStepIndices !== undefined ? { appliedStepIndices: repinResult.appliedStepIndices } : {}),
          ...(repinResult.supersededCount !== undefined ? { supersededCount: repinResult.supersededCount } : {}),
          ...(repinResult.reanchoredCount !== undefined ? { reanchoredCount: repinResult.reanchoredCount } : {})
        });
      }

      // ---- POST op: workflow-values-ref ----
      if (body.op === 'workflow-values-ref') {
        if (
          !exactKeys(body, ['op', 'name', 'digest', 'values', 'ttlMs', 'sessionId', 'locale']) ||
          !isCleanName(body.name) ||
          typeof body.digest !== 'string' ||
          !body.digest ||
          !body.values ||
          typeof body.values !== 'object' ||
          Array.isArray(body.values) ||
          (body.locale !== undefined && (typeof body.locale !== 'string' || body.locale.length > 32))
        ) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        const [{ computeWorkflowContentDigest, getCase }, { createValuesRef }] = await Promise.all([
          loadTestCases(),
          loadWorkflowRefs()
        ]);
        const def = await getCase(body.name, env);
        if (computeWorkflowContentDigest(def) !== body.digest) {
          return send(409, { ok: false, error: 'WORKFLOW_CONFLICT' });
        }
        // Double-check parameter-level sensitivity before delegating to createValuesRef
        const sensitiveKeys = new Set(
          [
            ...(Array.isArray(def.parameters) ? def.parameters.filter((p) => p?.sensitive === true).map((p) => p.key) : []),
            ...(Array.isArray(def.steps)
              ? def.steps.filter((s) => (s?.type === 'set_value' || s?.type === 'desktop_set_value') && s.sensitive === true).map((s) => s.inputKey)
              : [])
          ]
        );
        for (const k of Object.keys(body.values)) {
          if (sensitiveKeys.has(k)) {
            return send(400, { ok: false, error: 'INVALID_TEST_CASE' });
          }
        }
        const boundSessionId = typeof body.sessionId === 'string' && isValidTraceSessionId(body.sessionId)
          ? body.sessionId.trim()
          : undefined;
        const signed = await createValuesRef({
          name: body.name,
          values: body.values,
          ...(body.ttlMs !== undefined ? { ttlMs: body.ttlMs } : {}),
          ...(boundSessionId ? { sessionId: boundSessionId } : {}),
          env,
          now: now()
        });
        // Zero-plaintext triggerPrompt: references ONLY workflow name, opaque valuesRef, and parameter keys.
        const postParsedUrl = new URL(request.url || WORKFLOWS_ROUTE, 'http://127.0.0.1');
        const effectiveLocale = resolveRequestLocale(request, postParsedUrl, body.locale);
        const safeName = cleanTextHint(signed.workflowName, 120) || 'workflow';
        let triggerPrompt;
        if (effectiveLocale === 'en') {
          const keysLabel = signed.boundKeys.length ? ` (bound parameter keys: ${signed.boundKeys.join(', ')})` : '';
          triggerPrompt = `Please run saved workflow "${safeName}" using valuesRef="${signed.valuesRef}"${keysLabel}.`;
        } else {
          const keysLabel = signed.boundKeys.length ? `（已绑定参数键：${signed.boundKeys.join(', ')}）` : '';
          triggerPrompt = `请运行已保存的工作流「${safeName}」，使用本地参数凭证 valuesRef=${signed.valuesRef}${keysLabel}。`;
        }
        return send(200, {
          ok: true,
          valuesRef: signed.valuesRef,
          workflowName: signed.workflowName,
          digest: signed.digest,
          boundKeys: signed.boundKeys,
          expiresAt: signed.expiresAt,
          triggerPrompt
        });
      }

      // ---- POST op: workflow-intent-ref ----
      if (body.op === 'workflow-intent-ref') {
        if (!exactKeys(body, ['op', 'operation', 'browserTab', 'draftId', 'name', 'ttlMs'])) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        const { createIntentRef } = await loadWorkflowRefs();
        const signed = await createIntentRef({
          operation: body.operation,
          browserTab: body.browserTab,
          draftId: body.draftId,
          name: body.name,
          ...(body.ttlMs !== undefined ? { ttlMs: body.ttlMs } : {}),
          env,
          now: now()
        });
        return send(200, { ok: true, ...signed });
      }

      // ---- POST op: workflow-import-ref (delegates directly to createImportRef) ----
      if (body.op === 'workflow-import-ref') {
        if (
          !exactKeys(body, ['op', 'devtoolsJson', 'title', 'description', 'ttlMs']) ||
          body.devtoolsJson === undefined ||
          body.devtoolsJson === null
        ) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        const { createImportRef } = await loadWorkflowRefs();
        const signed = await createImportRef({
          devtoolsJson: body.devtoolsJson,
          ...(body.title !== undefined ? { title: body.title } : {}),
          ...(body.description !== undefined ? { description: body.description } : {}),
          ...(body.ttlMs !== undefined ? { ttlMs: body.ttlMs } : {}),
          env,
          now: now()
        });
        return send(200, { ok: true, ...signed });
      }

      // ---- POST op: import-preview (devtools | portable, strictly zero disk writes) ----
      if (body.op === 'import-preview') {
        if (
          !exactKeys(body, ['op', 'format', 'payload', 'devtoolsJson', 'bundleJson', 'title', 'description']) ||
          !['devtools', 'portable'].includes(body.format)
        ) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        const rawPayload =
          body.payload !== undefined
            ? body.payload
            : body.format === 'devtools'
              ? body.devtoolsJson
              : body.bundleJson;
        if (rawPayload === undefined || rawPayload === null) {
          return send(400, { ok: false, error: 'WORKFLOW_IMPORT_INVALID' });
        }

        let draft;
        let suggestedName = '';
        let aliases = [];
        if (body.format === 'devtools') {
          const { importDevtoolsRecording } = await loadDevtoolsImporter();
          draft = importDevtoolsRecording(rawPayload, {
            title: body.title,
            description: body.description,
            now: new Date(now())
          });
          suggestedName = draft.title;
        } else {
          const validated = validatePortableWorkflowBundle(rawPayload, {
            title: body.title,
            description: body.description,
            now: now()
          });
          draft = validated.draft;
          suggestedName = validated.suggestedName;
          aliases = validated.aliases;
        }

        const [{ listCaseDetails }, { workflowProfileKey }] = await Promise.all([loadTestCases(), loadWorkflowRefs()]);
        const { cases } = await listCaseDetails(env).catch(() => ({ cases: [] }));
        const existingNames = new Set(cases.map((c) => c.name));
        const permissions = buildImportPermissionsSummary(draft, suggestedName, existingNames);

        sweepPreviews();
        if (previewTokens.size >= MAX_PREVIEW_TOKENS) {
          previewTokens.delete(previewTokens.keys().next().value);
        }
        const previewToken = `wcu-preview-${randomBytes(24).toString('hex')}`;
        const expiresAtMs = now() + PREVIEW_TTL_MS;
        previewTokens.set(previewToken, {
          format: body.format,
          profileKey: workflowProfileKey(env),
          expiresAt: expiresAtMs,
          draft,
          suggestedName,
          aliases
        });

        return send(200, {
          ok: true,
          format: body.format,
          previewToken,
          expiresAt: new Date(expiresAtMs).toISOString(),
          suggestedName,
          aliases,
          summary: summarizeDraft(draft, { includeMetadata: true }),
          permissions
        });
      }

      // ---- POST op: import-commit (single-use previewToken consumed AFTER validation & conflict check, zero inherited exemptions) ----
      if (body.op === 'import-commit') {
        if (
          !exactKeys(body, ['op', 'previewToken', 'name', 'description', 'aliases', 'replace', 'asDraft']) ||
          typeof body.previewToken !== 'string' ||
          !PREVIEW_TOKEN_RE.test(body.previewToken)
        ) {
          return send(400, { ok: false, error: 'INVALID_BODY' });
        }
        sweepPreviews();
        const { workflowProfileKey } = await loadWorkflowRefs();
        const record = previewTokens.get(body.previewToken);
        if (!record || record.profileKey !== workflowProfileKey(env) || record.expiresAt <= now()) {
          if (record && record.expiresAt <= now()) previewTokens.delete(body.previewToken);
          return send(400, { ok: false, error: 'WORKFLOW_REF_INVALID' });
        }
        if (inFlightPreviewTokens.has(body.previewToken)) {
          return send(409, { ok: false, error: 'WORKFLOW_CONFLICT' });
        }

        if (body.asDraft === true) {
          inFlightPreviewTokens.add(body.previewToken);
          try {
            const draft = {
              ...record.draft,
              ...(body.name ? { title: cleanTextHint(body.name, 180) || record.draft.title } : {}),
              ...(body.description ? { description: cleanTextHint(body.description, 500) } : {}),
              updatedAt: new Date(now()).toISOString()
            };
            await writeDraft(draft, env);
            previewTokens.delete(body.previewToken);
            return send(200, {
              ok: true,
              asDraft: true,
              draftId: draft.draftId,
              draftDigest: computeDraftDigest(draft),
              summary: summarizeDraft(draft, { includeMetadata: true })
            });
          } finally {
            inFlightPreviewTokens.delete(body.previewToken);
          }
        }

        const targetName = body.name ?? record.suggestedName ?? record.draft.title;
        if (!isCleanName(targetName)) {
          return send(400, { ok: false, error: 'INVALID_TEST_CASE' });
        }
        const cleanSteps = record.draft.steps.map((rawStep) => {
          const step = {};
          for (const [k, v] of Object.entries(rawStep)) {
            if (TRUST_EXEMPTION_KEYS.has(k)) continue;
            step[k] = v;
          }
          if (step.type === 'click') {
            const risk = classifyWorkflowClickRisk({
              selector: step.selector,
              fallbackSelectors: step.fallbackSelectors,
              textHint: step.textHint
            });
            step.risky = true;
            step.riskReason = step.riskReason || risk.riskReason;
          }
          return step;
        });

        const draftParamByKey = new Map();
        for (const p of Array.isArray(record.draft.parameters) ? record.draft.parameters : []) {
          if (p?.key) draftParamByKey.set(p.key, p);
        }
        const preservedParams = buildDraftParameters(cleanSteps).map((p) => {
          const prev = draftParamByKey.get(p.key);
          const nextParam = {
            ...p,
            ...(prev?.displayLabel ? { displayLabel: cleanTextHint(prev.displayLabel, 80) } : {}),
            ...(prev?.description ? { description: cleanTextHint(prev.description, 200) } : {}),
            sensitive: p.sensitive === true || prev?.sensitive === true,
            required: typeof prev?.required === 'boolean' ? prev.required : p.required
          };
          if (typeof prev?.required === 'boolean') {
            syncParamRequiredToSteps(cleanSteps, p.key, prev.required);
          }
          return nextParam;
        });

        const [
          { withLock },
          { computeWorkflowRevision, normalizeWorkflowAliases, saveCase }
        ] = await Promise.all([loadExperience(), loadTestCases()]);
        const finalAliases = body.aliases !== undefined
          ? normalizeWorkflowAliases(body.aliases)
          : record.aliases;
        const firstNav = cleanSteps.find((s) => s.type === 'navigate');
        const hasDesktopImport = cleanSteps.some((s) => s.surface === 'desktop' || VALID_DESKTOP_V2_STEP_TYPES.has(s.type));
        const hasBrowserImport = cleanSteps.some(
          (s) => s.surface !== 'desktop' && !VALID_DESKTOP_V2_STEP_TYPES.has(s.type) && s.type !== 'manual_barrier' && (s.type !== 'wait_artifact' || s.surface === 'browser')
        );
        const importedKind =
          record.draft.kind === 'mixed_workflow_draft' || (hasDesktopImport && hasBrowserImport)
            ? 'mixed_workflow'
            : record.draft.kind === 'desktop_workflow_draft' || (hasDesktopImport && !hasBrowserImport)
              ? 'desktop_workflow'
              : 'browser_workflow';
        const importedTarget =
          importedKind === 'browser_workflow'
            ? {
                kind: 'browser',
                origin: record.draft.expectedOrigin || firstNav?.origin || '',
                ...(record.draft.expectedRoute || firstNav?.urlTemplate ? { route: record.draft.expectedRoute || firstNav?.urlTemplate } : {}),
                ...(record.draft.expectedRouteQueryOrHashRedacted || firstNav?.queryOrHashRedacted ? { routeQueryOrHashRedacted: true } : {}),
                ...(record.draft.expectedTitleHint ? { titleHint: record.draft.expectedTitleHint } : {})
              }
            : {
                kind: importedKind === 'mixed_workflow' ? 'mixed' : 'desktop',
                ...(record.draft.expectedOrigin || firstNav?.origin ? { origin: record.draft.expectedOrigin || firstNav?.origin } : {}),
                ...(record.draft.expectedRoute || firstNav?.urlTemplate ? { route: record.draft.expectedRoute || firstNav?.urlTemplate } : {}),
                ...(record.draft.expectedRouteQueryOrHashRedacted || firstNav?.queryOrHashRedacted ? { routeQueryOrHashRedacted: true } : {}),
                ...(record.draft.expectedTitleHint ? { titleHint: record.draft.expectedTitleHint } : {})
              };
        const nowIso = new Date(now()).toISOString();
        const definition = {
          version: 2,
          kind: importedKind,
          name: targetName,
          ...(body.description || record.draft.description
            ? { description: cleanTextHint(body.description || record.draft.description, 500) }
            : {}),
          source: record.draft.source === 'devtools' ? 'devtools' : 'recorded',
          ...(importedKind !== 'browser_workflow' && Array.isArray(record.draft.surfaces) && record.draft.surfaces.length ? { surfaces: record.draft.surfaces } : {}),
          ...(importedKind !== 'browser_workflow' && Array.isArray(record.draft.desktopApps) && record.draft.desktopApps.length ? { desktopApps: record.draft.desktopApps } : {}),
          ...(Array.isArray(record.draft.artifacts) && record.draft.artifacts.length ? { artifacts: record.draft.artifacts } : {}),
          target: importedTarget,
          ...(record.draft.viewport ? { viewport: record.draft.viewport } : {}),
          parameters: preservedParams,
          risky: cleanSteps.some((s) => s.risky === true),
          hasRiskySteps: cleanSteps.some((s) => s.risky === true),
          hasManualBarriers: cleanSteps.some((s) => s.type === 'manual_barrier'),
          ...(finalAliases.length ? { aliases: finalAliases } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
          steps: cleanSteps
        };
        definition.digest = computeWorkflowDigest(definition);

        const file = caseFileFor(targetName, env);
        inFlightPreviewTokens.add(body.previewToken);
        try {
          await withLock(file, async () => {
            await saveCase(definition, body.replace === true, env);
          });
          previewTokens.delete(body.previewToken);
        } finally {
          inFlightPreviewTokens.delete(body.previewToken);
        }
        await notifyIndexChanged();

        return send(200, {
          ok: true,
          saved: definition.name,
          version: 2,
          digest: definition.digest,
          revision: computeWorkflowRevision(definition),
          stepCount: definition.steps.length,
          parameters: definition.parameters
        });
      }

      return send(400, { ok: false, error: 'UNSUPPORTED_OP' });
    } catch (error) {
      const raw = String(error?.message ?? error);
      const code = /^[A-Z][A-Z0-9_]+/.exec(raw)?.[0] || 'INTERNAL_ERROR';
      const rawDetail = raw.replace(/^[A-Z][A-Z0-9_]+:\s*/, '').trim();
      const safeDetail = rawDetail && !LOCAL_PATH_LEAK_RE.test(rawDetail) ? cleanTextHint(rawDetail, 240) : undefined;
      if (code === 'PAYLOAD_TOO_LARGE') return send(413, { ok: false, error: code, ...(safeDetail ? { detail: safeDetail } : {}) });
      if (code === 'WORKFLOW_CONFLICT' || code === 'TEST_CASE_EXISTS' || code === 'WORKFLOW_DRIFT_STALE') {
        return send(409, { ok: false, error: code, ...(safeDetail ? { detail: safeDetail } : {}) });
      }
      if (code === 'TEST_CASE_NOT_FOUND' || code === 'WORKFLOW_DRAFT_NOT_FOUND' || code === 'WORKFLOW_DRIFT_NOT_FOUND') {
        return send(404, { ok: false, error: code, ...(safeDetail ? { detail: safeDetail } : {}) });
      }
      if (
        code === 'INVALID_BODY' ||
        code === 'INVALID_TEST_CASE' ||
        code === 'NO_RECORDABLE_STEPS' ||
        code === 'WORKFLOW_IMPORT_INVALID' ||
        code === 'WORKFLOW_IMPORT_UNSUPPORTED_STEP' ||
        code === 'WORKFLOW_IMPORT_UNSUPPORTED_FRAME' ||
        code === 'WORKFLOW_REF_INVALID' ||
        code === 'INVALID_WORKFLOW_URL'
      ) {
        return send(400, { ok: false, error: code, ...(safeDetail ? { detail: safeDetail } : {}) });
      }
      return send(500, { ok: false, error: 'INTERNAL_ERROR' });
    }
  };
}
