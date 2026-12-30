// Tiered workflow self-healing engine, drift-log sidecar storage,
// controlled query-parameter URL assembly, and safe text-parameter click validation.
//
// Core safety invariant (Recovery Gone Too Far):
//   - Only strictly verified `readonly_nav` steps may attempt same-origin unique AX self-healing.
//   - Every `write_or_risky` step MUST NEVER self-heal; failure immediately returns
//     WORKFLOW_HANDOFF_REQUIRED.
//   - Drift logs live in sidecar `drift-logs.json` and NEVER mutate signed `case-*.md`.

import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { sanitizeInvisibleText } from './invisible-text-guard.mjs';
import {
  buildSelectorBundle,
  buildUiaSelectorBundle,
  buildWindowTitlePattern,
  matchUiaCandidate,
  normalizeDesktopClassName,
  scoreSelectorStability
} from './selector-bundle.mjs';
import { RISKY_KEYWORDS_RE, detectRiskyStep, parseWorkflowRoute, routeSegmentsMatch } from './workflow-recorder.mjs';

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

export const DEFAULT_HEAL_BUDGET = 3;
export const MAX_HEAL_BUDGET = 3;
export const DRIFT_LOG_FILENAME = 'drift-logs.json';
const MAX_DRIFT_LOGS = 500;
const MAX_DRIFT_FILE_BYTES = 512 * 1024;
const MAX_QUERY_PARAMS = 16;
const MAX_QUERY_VALUE_LEN = 1000;
const DEFAULT_QUERY_VALUE_LEN = 200;
const DEFAULT_TARGET_TEXT_LEN = 80;
const MAX_TARGET_TEXT_LEN = 200;

export const SENSITIVE_QUERY_KEY_RE =
  /(?:^|[-_.])(?:token|key|apikey|sig|sign|signature|auth|oauth|session|sessid|sid|code|otp|ticket|pass|passwd|password|pwd|secret|cookie|cookies|jwt|email|phone|mobile|card|cvv|cvc|iban|ssn|passport|bearer|credential)(?:$|[-_.])|(?:token|apikey|passwd|password|secret|cookie|jwt|session|oauth|bearer|creditcard|bankcard|idcard)/i;

const SENSITIVE_QUERY_SEGMENTS = new Set([
  'token', 'key', 'apikey', 'sig', 'sign', 'signature', 'auth', 'oauth',
  'session', 'sessid', 'jsessionid', 'phpsessid', 'sid', 'code', 'otp',
  'ticket', 'pass', 'passwd', 'password', 'pwd', 'secret', 'cookie',
  'cookies', 'jwt', 'email', 'phone', 'mobile', 'card', 'cvv', 'cvc',
  'iban', 'ssn', 'passport', 'bearer', 'credential', 'credentials'
]);

export function isSensitiveQueryKey(rawName) {
  const name = String(rawName ?? '').trim();
  if (!name) return false;
  if (SENSITIVE_QUERY_KEY_RE.test(name)) return true;
  const segments = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return segments.some((seg) => SENSITIVE_QUERY_SEGMENTS.has(seg));
}

export const WRITE_SEMANTIC_RE =
  /\b(?:save|create|update|post|upload|grant|revoke|reset|approve|reject|archive|close|merge|deploy|format|erase|wipe|uninstall|purge|drop|destroy|overwrite)\b|保存|新建|创建|修改|更新|上传|授权|撤销|重置|审批|驳回|归档|合并|部署|格式化|清空|卸载|销毁|覆盖/i;

const DESKTOP_DESTRUCTIVE_RE =
  /\b(?:format|erase|wipe|uninstall|shutdown|restart|reboot|terminate|kill|clear|overwrite|execute|purge|drop|destroy|commit)\b|格式化|清空|卸载|销毁|覆盖|强制关闭|关机|重启|执行|彻底删除|提交/i;

const DESKTOP_FORBIDDEN_HEAL_TYPES = new Set([
  'set_value',
  'desktop_set_value',
  'type_text',
  'desktop_type_text',
  'keypress',
  'desktop_keypress',
  'launch_app',
  'desktop_launch',
  'manual_barrier',
  'submit'
]);

const DESKTOP_WRITE_CONTROL_TYPES = new Set(['edit', 'document', 'combobox', 'password']);

const GENERIC_DESKTOP_WINDOW_CLASSES = new Set([
  'chrome_widgetwin_1',
  'chrome_widgetwin_0',
  'applicationframewindow',
  'hwndwrapper',
  'afx:volatile',
  'qwindowicon'
]);

export const INTERACTIVE_TARGET_ROLES = Object.freeze(
  new Set(['button', 'link', 'tab', 'menuitem', 'option', 'treeitem', 'radio', 'checkbox'])
);

const VALID_PARAM_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const VALID_QUERY_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const EXTRA_INVISIBLE_RISK_RE =
  /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u2800\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF9-\uFFFB]|\p{Cf}/gu;
const SUPPLEMENTARY_INVISIBLE_RISK_RE = /[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
const BENIGN_TRACKING_QUERY_KEY_RE =
  /^(?:utm_[a-z0-9_]+|fbclid|gclid|msclkid|mc_cid|mc_eid|spm|spm_id_from|vd_source|from|ref|referrer|share_source|_t|_ts|ts|cachebust|cb)$/i;
const BENIGN_ANCHOR_HASH_RE = /^#[A-Za-z][A-Za-z0-9_-]{0,40}$/;

export function stripInvisibleForRiskCheck(value) {
  const raw = String(value ?? '');
  if (!raw) return '';
  const cleaned = sanitizeInvisibleText(raw).text;
  return cleaned
    .replace(SUPPLEMENTARY_INVISIBLE_RISK_RE, '')
    .replace(EXTRA_INVISIBLE_RISK_RE, '')
    .normalize('NFKC')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function isBenignTrackingQueryKey(rawName) {
  const name = String(rawName ?? '').trim();
  if (!name || isSensitiveQueryKey(name)) return false;
  return BENIGN_TRACKING_QUERY_KEY_RE.test(name);
}

export function isBenignAnchorHash(rawHash) {
  const hash = String(rawHash ?? '').trim();
  if (!hash || hash === '#') return true;
  if (!BENIGN_ANCHOR_HASH_RE.test(hash)) return false;
  return !isSensitiveQueryKey(hash.slice(1));
}

function normalizeText(value) {
  return String(value ?? '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
}

function originFromAny(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (text === 'file://') return 'file://';
  try {
    const parsed = new URL(text);
    if (parsed.protocol === 'file:') return 'file://';
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.origin;
    return '';
  } catch {
    return '';
  }
}

function hasRiskySemantics(step, { ignoreGenericRiskReason = false } = {}) {
  if (!step || typeof step !== 'object') return true;
  if (!ignoreGenericRiskReason && step.risky === true) return true;
  if (step.mutatesState === true || step.isSubmit === true) return true;
  if (step.isPassword === true || step.sensitive === true) return true;
  if (typeof step.riskReason === 'string' && step.riskReason.trim()) {
    const reason = step.riskReason.trim();
    const isGenericClickReason = reason === 'interactive_click' || reason === 'desktop_interactive_click';
    if (!ignoreGenericRiskReason || !isGenericClickReason) return true;
  }
  const combined = stripInvisibleForRiskCheck(
    [
      step.textHint,
      step.ariaLabel,
      step.labelHint,
      step.name,
      step.selector,
      ...(Array.isArray(step.fallbackSelectors) ? step.fallbackSelectors : []),
      ...(Array.isArray(step.selectorBundle?.entries)
        ? step.selectorBundle.entries.map((e) => (typeof e === 'string' ? e : e?.expr)).filter(Boolean)
        : []),
      step.semanticHints?.ariaLabel,
      step.semanticHints?.textHint,
      step.semanticHints?.labelHint,
      step.uiaBundle?.signals?.name,
      step.uiaBundle?.signals?.automationId
    ]
      .filter(Boolean)
      .join(' ')
  );
  if (RISKY_KEYWORDS_RE.test(combined) || WRITE_SEMANTIC_RE.test(combined)) return true;
  if (step.surface === 'desktop' && DESKTOP_DESTRUCTIVE_RE.test(combined)) return true;
  if (/(?:button|input)\s*\[type=["']?submit["']?\]/i.test(stripInvisibleForRiskCheck(step.selector))) return true;
  return false;
}

export function isStepEligibleForReadonlyNav(step) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) return false;
  const eligibleTypes = new Set(['click', 'desktop_click', 'desktop_invoke', 'invoke', 'double_click']);
  if (!eligibleTypes.has(step.type)) return false;
  if (String(step.inputType ?? '').trim().toLowerCase() === 'file') return false;
  if (step.artifactArg || step.valueFrom) return false;
  if (hasRiskySemantics(step, { ignoreGenericRiskReason: true })) return false;
  if (step.surface === 'desktop' || step.type.startsWith('desktop_')) {
    if (isDesktopWriteControl(step)) return false;
    return true;
  }
  const detected = detectRiskyStep({
    selector: step.selector,
    fallbackSelectors: step.fallbackSelectors,
    textHint: step.textHint || step.semanticHints?.textHint,
    ariaLabel: step.ariaLabel || step.semanticHints?.ariaLabel,
    name: step.name,
    id: step.id,
    isSubmit: step.isSubmit === true,
    inputType: step.inputType,
    tag: step.tag,
    role: step.role || step.semanticHints?.role
  });
  if (detected.risky) return false;
  return true;
}

function isDesktopWriteControl(step) {
  const ct = String(
    step?.uiaBundle?.signals?.controlType ?? step?.controlType ?? step?.role ?? ''
  ).trim().toLowerCase();
  return Boolean(ct && DESKTOP_WRITE_CONTROL_TYPES.has(ct));
}

// ---------------------------------------------------------------------------
// 1. Fail-closed step safety classifier
// ---------------------------------------------------------------------------

export function classifyStepSafety(step) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) return 'write_or_risky';
  if (step.risky === true || step.mutatesState === true || step.isSubmit === true) return 'write_or_risky';
  if (step.isPassword === true || step.sensitive === true) return 'write_or_risky';
  if (step.actionIntent === 'write_or_risky') return 'write_or_risky';

  switch (step.type) {
    case 'wait_for':
    case 'wait_artifact':
    case 'desktop_wait_for':
    case 'focus':
    case 'extract':
    case 'desktop_activate_window':
    case 'activate_window':
      return 'readonly_nav';

    case 'navigate':
      return 'readonly_nav';

    case 'click': {
      // Fail-closed: click is readonly_nav ONLY when explicitly marked and clean of write/risk semantics.
      if (step.actionIntent !== 'readonly_nav') return 'write_or_risky';
      if (hasRiskySemantics(step)) return 'write_or_risky';
      if (step.surface === 'desktop' && isDesktopWriteControl(step)) return 'write_or_risky';
      if (step.targetTextParam) {
        const enumList = step.targetTextParam.enum;
        if (!Array.isArray(enumList) || enumList.length === 0) return 'write_or_risky';
      }
      return 'readonly_nav';
    }

    case 'desktop_click':
    case 'desktop_invoke':
    case 'invoke':
    case 'double_click': {
      if (step.actionIntent !== 'readonly_nav') return 'write_or_risky';
      if (hasRiskySemantics(step)) return 'write_or_risky';
      if (isDesktopWriteControl(step)) return 'write_or_risky';
      return 'readonly_nav';
    }

    case 'set_value':
    case 'desktop_set_value':
    case 'type_text':
    case 'desktop_type_text':
    case 'keypress':
    case 'desktop_keypress':
    case 'launch_app':
    case 'desktop_launch':
    case 'manual_barrier':
    case 'submit':
    default:
      return 'write_or_risky';
  }
}

// ---------------------------------------------------------------------------
// 2. Controlled read-only self-healing (write steps strictly forbidden)
// ---------------------------------------------------------------------------

export function formatDriftStepLabel(stepIndexOrNum, { locale = 'zh', oneBased = false } = {}) {
  const stepNum = oneBased
    ? (Number.isInteger(stepIndexOrNum) && stepIndexOrNum > 0 ? stepIndexOrNum : 1)
    : (Number.isInteger(stepIndexOrNum) && stepIndexOrNum >= 0 ? stepIndexOrNum + 1 : 1);
  const isEn = typeof locale === 'string' && /^en\b/i.test(locale.trim());
  return isEn ? `Step ${stepNum}` : `第 ${stepNum} 步`;
}

function buildHandoffPayload({ step, stepIndex, workflowName, reason, kind, tabOrigin, locale = 'zh' }) {
  const stepNum = Number.isInteger(stepIndex) ? stepIndex + 1 : 1;
  const where = [tabOrigin || step?.origin || '', formatDriftStepLabel(stepNum, { locale, oneBased: true })].filter(Boolean).join(' · ');
  return {
    kind,
    workflowName: String(workflowName ?? ''),
    step: stepNum,
    stepType: String(step?.type ?? 'unknown'),
    risky: classifyStepSafety(step) !== 'readonly_nav',
    ...(step?.riskReason ? { riskReason: step.riskReason } : {}),
    where,
    whatFailed: reason,
    outcomeStatus: 'not_executed',
    resumeMode: 'reread_only_no_replay'
  };
}

function resolveBudgetState(healBudget, healedSoFar) {
  if (healBudget && typeof healBudget === 'object') {
    const rawMax = Number.isInteger(healBudget.max) ? healBudget.max : DEFAULT_HEAL_BUDGET;
    const max = Math.max(0, Math.min(MAX_HEAL_BUDGET, rawMax));
    const used = Number.isInteger(healBudget.used) ? Math.max(0, healBudget.used) : 0;
    return { max, used, remaining: max - used, tracker: healBudget };
  }
  const rawMax = Number.isInteger(healBudget) ? healBudget : DEFAULT_HEAL_BUDGET;
  const max = Math.max(0, Math.min(MAX_HEAL_BUDGET, rawMax));
  const used = Number.isInteger(healedSoFar) ? Math.max(0, healedSoFar) : 0;
  return { max, used, remaining: max - used, tracker: null };
}

function unpackLocateResult(raw) {
  if (Array.isArray(raw)) {
    return { ok: true, count: raw.length, matches: raw };
  }
  if (!raw || typeof raw !== 'object') {
    return { ok: false, count: 0, matches: [] };
  }
  const src = raw.meta && typeof raw.meta === 'object' ? raw.meta : raw;
  const matches = Array.isArray(src.matches) ? src.matches : [];
  const count = Number.isInteger(src.count) ? src.count : matches.length;
  const ok = src.ok !== false;
  return {
    ok,
    count,
    matches,
    ...(src.documentVersion !== undefined ? { documentVersion: src.documentVersion } : {})
  };
}

export function isLiveTargetRisky(target) {
  if (!target || typeof target !== 'object') return false;
  if (target.risky === true || target.isSubmit === true || target.mutatesState === true) return true;
  const tag = String(target.tag ?? '').toLowerCase();
  const type = String(target.type ?? target.inputType ?? '').toLowerCase();
  if ((tag === 'button' || tag === 'input') && type === 'submit') return true;
  const label = stripInvisibleForRiskCheck(
    [target.text, target.ariaLabel, target.name, target.label].filter(Boolean).join(' ')
  );
  if (RISKY_KEYWORDS_RE.test(label) || WRITE_SEMANTIC_RE.test(label)) return true;
  return false;
}

function unescapeSelectorAttr(raw) {
  return String(raw ?? '').replace(/\\(["'\\])/g, '$1').trim();
}

export function extractHintsFromSelectorBundleEntries(entries) {
  const list = Array.isArray(entries) ? entries : [];
  let textHint = '';
  let role = '';
  const fallbackSelectors = [];

  for (const entry of list) {
    const expr = typeof entry === 'string' ? entry.trim() : String(entry?.expr ?? '').trim();
    if (!expr) continue;
    const strategy = typeof entry === 'object' ? String(entry?.strategy ?? '') : '';
    if (fallbackSelectors.length < 6 && !fallbackSelectors.includes(expr)) {
      fallbackSelectors.push(expr);
    }

    const ariaSlash = /^aria\/(.+?)(?:\s*\[role=["']?([^"'\]]+)["']?\])?$/i.exec(expr);
    if (ariaSlash) {
      if (!textHint && ariaSlash[1]) textHint = unescapeSelectorAttr(ariaSlash[1]);
      if (!role && ariaSlash[2]) role = unescapeSelectorAttr(ariaSlash[2]).toLowerCase();
      continue;
    }

    const roleAttr = /\[role=["']?([A-Za-z0-9_-]+)["']?\]/i.exec(expr);
    if (!role && roleAttr?.[1]) {
      role = roleAttr[1].toLowerCase();
    }
    const ariaAttr = /\[aria-label=(?:"((?:\\.|[^"\\])+)"|'((?:\\.|[^'\\])+)')\]/i.exec(expr);
    if (!textHint && (ariaAttr?.[1] || ariaAttr?.[2])) {
      textHint = unescapeSelectorAttr(ariaAttr[1] || ariaAttr[2]);
    }

    if (!textHint && (strategy === 'text' || /^text(?:=|\/)/i.test(expr))) {
      const textMatch = /^text(?:=|\/)(.+)$/i.exec(expr);
      if (textMatch?.[1]) {
        const rawText = textMatch[1].trim().replace(/^(['"])(.*)\1$/, '$2').trim();
        if (rawText) textHint = rawText;
      }
    }

    if (!textHint) {
      const titleAttr = /\[title=(?:"((?:\\.|[^"\\])+)"|'((?:\\.|[^'\\])+)')\]/i.exec(expr);
      if (titleAttr?.[1] || titleAttr?.[2]) {
        textHint = unescapeSelectorAttr(titleAttr[1] || titleAttr[2]);
      }
    }
  }

  return { textHint, role, fallbackSelectors };
}

export async function attemptReadOnlySelfHeal({
  step,
  locateFn,
  tabOrigin,
  healBudget = DEFAULT_HEAL_BUDGET,
  healedSoFar = 0,
  workflowName = '',
  workflowDigest = '',
  stepIndex = 0,
  inspectRiskFn = null,
  suggestSelectorFn = null,
  expectedDocVersion,
  stateGraph = null,
  stateSig = null,
  actionSig = null,
  locale = 'zh'
} = {}) {
  // Gate 1: Strict write/risky prohibition BEFORE calling locateFn.
  const safety = classifyStepSafety(step);
  if (safety !== 'readonly_nav') {
    return {
      healed: false,
      code: 'WORKFLOW_HANDOFF_REQUIRED',
      reason: 'write_step_heal_forbidden',
      handoff: buildHandoffPayload({
        step,
        stepIndex,
        workflowName,
        reason: 'write_step_heal_forbidden',
        kind: 'risky_target_drift',
        tabOrigin,
        locale
      })
    };
  }

  // Gate 2: Same-origin guard BEFORE calling locateFn.
  const normalizedTabOrigin = originFromAny(tabOrigin);
  const expectedOrigin = originFromAny(step.origin || step.expectedOrigin || step.expectedRoute || step.urlTemplate);
  if (!normalizedTabOrigin || (expectedOrigin && normalizedTabOrigin !== expectedOrigin)) {
    return {
      healed: false,
      code: 'WORKFLOW_HANDOFF_REQUIRED',
      reason: 'cross_origin_heal_forbidden',
      handoff: buildHandoffPayload({
        step,
        stepIndex,
        workflowName,
        reason: 'cross_origin_heal_forbidden',
        kind: 'identity_drift',
        tabOrigin: normalizedTabOrigin,
        locale
      })
    };
  }

  // Gate 3: Per-run healing budget guard (<= 3 per run).
  const budget = resolveBudgetState(healBudget, healedSoFar);
  if (budget.remaining <= 0) {
    return {
      healed: false,
      code: 'WORKFLOW_HANDOFF_REQUIRED',
      reason: 'heal_budget_exhausted',
      handoff: buildHandoffPayload({
        step,
        stepIndex,
        workflowName,
        reason: 'heal_budget_exhausted',
        kind: 'manual_barrier',
        tabOrigin: normalizedTabOrigin,
        locale
      })
    };
  }

  // Optional dead-end state-graph guard: abort retry before calling locateFn if proven dead-end.
  if (stateGraph) {
    const resolvedActionSig = actionSig ?? `${step.type}:${step.selector || step.textHint || stepIndex}`;
    if (shouldAbortHealingRetry(stateGraph, stateSig, resolvedActionSig)) {
      return {
        healed: false,
        code: 'WORKFLOW_HANDOFF_REQUIRED',
        reason: 'dead_end_retry_aborted',
        handoff: buildHandoffPayload({
          step,
          stepIndex,
          workflowName,
          reason: 'dead_end_retry_aborted',
          kind: 'dead_end_branch',
          tabOrigin: normalizedTabOrigin,
          locale
        })
      };
    }
  }

  if (typeof locateFn !== 'function') {
    return {
      healed: false,
      code: 'WORKFLOW_HANDOFF_REQUIRED',
      reason: 'locator_unavailable',
      handoff: buildHandoffPayload({
        step,
        stepIndex,
        workflowName,
        reason: 'locator_unavailable',
        kind: 'manual_barrier',
        tabOrigin: normalizedTabOrigin,
        locale
      })
    };
  }

  const hints = step.semanticHints && typeof step.semanticHints === 'object' ? step.semanticHints : {};
  const bundleSignals = step.selectorBundle?.signals && typeof step.selectorBundle.signals === 'object' ? step.selectorBundle.signals : {};
  const bundleEntryHints = extractHintsFromSelectorBundleEntries(step.selectorBundle?.entries);
  const textHint =
    hints.ariaLabel ||
    hints.textHint ||
    hints.labelHint ||
    step.ariaLabel ||
    step.textHint ||
    step.labelHint ||
    bundleSignals.textHint ||
    bundleEntryHints.textHint ||
    '';
  const controlType =
    hints.controlType ||
    hints.role ||
    step.role ||
    bundleSignals.role ||
    bundleEntryHints.role ||
    '';
  const locator = {
    ...(textHint ? { text: textHint, exact: true } : {}),
    ...(controlType ? { controlType } : {}),
    ...(hints.rowText ? { rowText: hints.rowText } : {}),
    ...(bundleEntryHints.fallbackSelectors.length ? { fallbackSelectors: bundleEntryHints.fallbackSelectors } : {})
  };

  let rawResult;
  try {
    rawResult = await locateFn({ step, locator, tabOrigin: normalizedTabOrigin });
  } catch {
    return {
      healed: false,
      code: 'WORKFLOW_HANDOFF_REQUIRED',
      reason: 'locate_failed',
      handoff: buildHandoffPayload({
        step,
        stepIndex,
        workflowName,
        reason: 'locate_failed',
        kind: 'manual_barrier',
        tabOrigin: normalizedTabOrigin,
        locale
      })
    };
  }

  const located = unpackLocateResult(rawResult);
  if (expectedDocVersion !== undefined && located.documentVersion !== undefined && located.documentVersion !== expectedDocVersion) {
    return {
      healed: false,
      code: 'WORKFLOW_HANDOFF_REQUIRED',
      reason: 'document_changed',
      handoff: buildHandoffPayload({
        step,
        stepIndex,
        workflowName,
        reason: 'document_changed',
        kind: 'identity_drift',
        tabOrigin: normalizedTabOrigin,
        locale
      })
    };
  }

  // Gate 4: Strict uniqueness check (count === 1 && matches.length === 1).
  if (!located.ok || located.count === 0 || located.matches.length === 0) {
    return {
      healed: false,
      code: 'WORKFLOW_HANDOFF_REQUIRED',
      reason: 'target_not_found',
      handoff: buildHandoffPayload({
        step,
        stepIndex,
        workflowName,
        reason: 'target_not_found',
        kind: 'manual_barrier',
        tabOrigin: normalizedTabOrigin,
        locale
      })
    };
  }
  if (located.count !== 1 || located.matches.length !== 1) {
    return {
      healed: false,
      code: 'WORKFLOW_HANDOFF_REQUIRED',
      reason: 'ambiguous_target',
      count: located.count > 1 ? located.count : located.matches.length,
      handoff: buildHandoffPayload({
        step,
        stepIndex,
        workflowName,
        reason: 'ambiguous_target',
        kind: 'ambiguous_target',
        tabOrigin: normalizedTabOrigin,
        locale
      })
    };
  }

  const target = located.matches[0];
  const targetOrigin = originFromAny(target?.origin || target?.url);
  if (targetOrigin && targetOrigin !== normalizedTabOrigin) {
    return {
      healed: false,
      code: 'WORKFLOW_HANDOFF_REQUIRED',
      reason: 'cross_origin_heal_forbidden',
      handoff: buildHandoffPayload({
        step,
        stepIndex,
        workflowName,
        reason: 'cross_origin_heal_forbidden',
        kind: 'identity_drift',
        tabOrigin: normalizedTabOrigin,
        locale
      })
    };
  }

  // Gate 5: Row identity preservation check.
  if (typeof hints.rowText === 'string' && hints.rowText.trim()) {
    const expectedRow = normalizeText(hints.rowText);
    const liveRow = normalizeText(target?.row ?? target?.rowText ?? '');
    if (!liveRow || !liveRow.includes(expectedRow)) {
      return {
        healed: false,
        code: 'WORKFLOW_HANDOFF_REQUIRED',
        reason: 'identity_drift',
        handoff: buildHandoffPayload({
          step,
          stepIndex,
          workflowName,
          reason: 'identity_drift',
          kind: 'identity_drift',
          tabOrigin: normalizedTabOrigin,
          locale
        })
      };
    }
  }

  // Gate 6: Zero privilege escalation check on live target.
  if (isLiveTargetRisky(target)) {
    return {
      healed: false,
      code: 'WORKFLOW_HANDOFF_REQUIRED',
      reason: 'live_target_risky',
      handoff: buildHandoffPayload({
        step,
        stepIndex,
        workflowName,
        reason: 'live_target_risky',
        kind: 'risky_target_drift',
        tabOrigin: normalizedTabOrigin,
        locale
      })
    };
  }
  if (typeof inspectRiskFn === 'function') {
    const liveRisk = await inspectRiskFn(target);
    if (liveRisk?.risky === true) {
      return {
        healed: false,
        code: 'WORKFLOW_HANDOFF_REQUIRED',
        reason: 'live_target_risky',
        handoff: buildHandoffPayload({
          step,
          stepIndex,
          workflowName,
          reason: 'live_target_risky',
          kind: 'risky_target_drift',
          tabOrigin: normalizedTabOrigin,
          locale
        })
      };
    }
  }

  // Build suggested selector / bundle and drift entry.
  let suggested = null;
  if (typeof suggestSelectorFn === 'function') {
    suggested = await suggestSelectorFn(target);
  }
  const suggestedSelector =
    (typeof suggested?.selector === 'string' && suggested.selector.trim()) ||
    (typeof suggested?.suggestedSelector === 'string' && suggested.suggestedSelector.trim()) ||
    (typeof target?.suggestedSelector === 'string' && target.suggestedSelector.trim()) ||
    (typeof target?.selector === 'string' && target.selector.trim()) ||
    '';
  const suggestedBundle =
    suggested?.selectorBundle ||
    suggested?.suggestedBundle ||
    target?.selectorBundle ||
    (suggestedSelector ? buildSelectorBundle([{ expr: suggestedSelector, unique: true }]) : undefined);
  const suggestedScore = suggestedBundle?.bestScore ?? (suggestedSelector ? scoreSelectorStability(suggestedSelector).score : 0);

  if (budget.tracker && !Object.isFrozen(budget.tracker)) {
    budget.tracker.used = budget.used + 1;
  }

  const driftEntry = {
    driftId: `drift-${randomBytes(4).toString('hex')}`,
    workflowName: String(workflowName ?? ''),
    workflowDigest: String(workflowDigest ?? ''),
    stepIndex: Number.isInteger(stepIndex) ? stepIndex : 0,
    recordedAt: new Date().toISOString(),
    healMethod: 'ax_locate_unique',
    oldSelector: String(step.selector ?? ''),
    suggestedSelector,
    ...(suggestedBundle ? { suggestedBundle } : {}),
    suggestedScore,
    status: 'pending'
  };

  return {
    healed: true,
    target,
    driftEntry,
    remainingBudget: budget.remaining - 1
  };
}

// ---------------------------------------------------------------------------
// 2b. Desktop 6-gate read-only UIA self-healing (synchronous evaluator)
// ---------------------------------------------------------------------------

function normalizeProcessToken(raw) {
  let text = String(raw ?? '').trim().replace(/^win:/i, '');
  if (!text) return '';
  const parts = text.split(/[\\/]/);
  return (parts[parts.length - 1] ?? '').replace(/\.exe$/i, '').trim().toLowerCase();
}

function matchesTitlePatternStrict(actualTitle, titlePattern) {
  if (!titlePattern || !titlePattern.pattern) return true;
  const rawActual = String(actualTitle ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!rawActual) return false;
  const stripped = rawActual.replace(/^\*\s*/, '');
  const pat = String(titlePattern.pattern);
  switch (titlePattern.mode) {
    case 'exact':
      return rawActual === pat || stripped === pat;
    case 'startsWith':
      return rawActual.startsWith(pat) || stripped.startsWith(pat);
    case 'endsWith':
      return rawActual.endsWith(pat) || stripped.endsWith(pat);
    case 'contains':
    default:
      return rawActual.includes(pat) || stripped.includes(pat);
  }
}

function extractExpectedWindowSpec(step) {
  const ws = step?.windowSpec && typeof step.windowSpec === 'object' ? step.windowSpec : {};
  const bws = step?.uiaBundle?.windowSpec && typeof step.uiaBundle.windowSpec === 'object' ? step.uiaBundle.windowSpec : {};
  const processName = normalizeProcessToken(
    ws.processName ?? bws.processName ?? step?.processName ?? step?.uiaBundle?.processName ?? ws.appKey ?? bws.appKey ?? step?.appKey ?? ''
  );
  const rawWinClass = ws.windowClass ?? bws.windowClass ?? step?.windowClass ?? '';
  const winClsInfo = normalizeDesktopClassName(rawWinClass);
  const titlePattern = buildWindowTitlePattern(
    ws.titlePattern ?? bws.titlePattern ?? step?.titlePattern ?? ws.windowTitle ?? bws.windowTitle ?? step?.windowTitle ?? null
  );
  const frameworkId = String(ws.frameworkId ?? bws.frameworkId ?? step?.frameworkId ?? '').trim();
  const hwnd = ws.hwnd ?? bws.hwnd ?? step?.hwnd ?? null;
  return {
    processName,
    windowClass: winClsInfo.normalized,
    windowClassVolatile: winClsInfo.isDynamic || ws.windowClassVolatile === true || bws.windowClassVolatile === true,
    titlePattern,
    frameworkId,
    hwnd
  };
}

function isSameDesktopWindow(expected, observed) {
  if (!expected?.processName || !observed || typeof observed !== 'object') return false;
  const obsWs = observed.windowSpec && typeof observed.windowSpec === 'object' ? observed.windowSpec : observed;
  const obsProc = normalizeProcessToken(
    obsWs.processName ?? observed.processName ?? obsWs.appKey ?? observed.appKey ?? ''
  );
  if (!obsProc || obsProc !== expected.processName) return false;

  if (expected.hwnd !== null && expected.hwnd !== undefined) {
    const obsHwnd = obsWs.hwnd ?? observed.hwnd;
    if (obsHwnd !== null && obsHwnd !== undefined && String(obsHwnd) !== String(expected.hwnd)) {
      return false;
    }
  }

  if (
    expected.windowClass &&
    !expected.windowClassVolatile &&
    !GENERIC_DESKTOP_WINDOW_CLASSES.has(expected.windowClass.toLowerCase())
  ) {
    const obsClsRaw = obsWs.windowClass ?? observed.windowClass ?? '';
    if (!obsClsRaw) return false;
    const obsCls = normalizeDesktopClassName(obsClsRaw).normalized;
    if (!obsCls || obsCls.toLowerCase() !== expected.windowClass.toLowerCase()) {
      return false;
    }
  }

  const obsTitle = obsWs.windowTitle ?? observed.windowTitle ?? observed.title ?? '';
  if (expected.titlePattern) {
    if (!obsTitle || !matchesTitlePatternStrict(obsTitle, expected.titlePattern)) {
      return false;
    }
  }
  return true;
}

export function isLiveDesktopTargetRisky(candidate) {
  if (!candidate || typeof candidate !== 'object') return true;
  if (candidate.risky === true || candidate.mutatesState === true || candidate.isSubmit === true) return true;
  const ct = String(candidate.controlType ?? candidate.role ?? '').trim().toLowerCase();
  if (DESKTOP_WRITE_CONTROL_TYPES.has(ct)) return true;
  const label = stripInvisibleForRiskCheck(
    [
      candidate.name,
      candidate.text,
      candidate.ariaLabel,
      candidate.label,
      candidate.helpText,
      candidate.automationId
    ]
      .filter(Boolean)
      .join(' ')
  );
  if (RISKY_KEYWORDS_RE.test(label) || WRITE_SEMANTIC_RE.test(label) || DESKTOP_DESTRUCTIVE_RE.test(label)) {
    return true;
  }
  return false;
}

function buildDesktopHandoff({ step, stepIndex, workflowName, reason, kind, processName, locale = 'zh' }) {
  const stepNum = Number.isInteger(stepIndex) ? stepIndex + 1 : 1;
  const where = [processName ? `win:${processName}` : 'desktop', formatDriftStepLabel(stepNum, { locale, oneBased: true })].filter(Boolean).join(' · ');
  return {
    kind,
    surface: 'desktop',
    workflowName: String(workflowName ?? ''),
    step: stepNum,
    stepType: String(step?.type ?? 'unknown'),
    risky: classifyStepSafety(step) !== 'readonly_nav',
    ...(step?.riskReason ? { riskReason: step.riskReason } : {}),
    where,
    whatFailed: reason,
    outcomeStatus: 'not_executed',
    resumeMode: 'reread_only_no_replay'
  };
}

function candidateRuntimeKey(cand, fallbackIndex) {
  const raw = cand?.runtimeId ?? cand?.RuntimeId;
  if (Array.isArray(raw) && raw.length) return `rt:${raw.join('-')}`;
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (typeof raw === 'number' && Number.isFinite(raw)) return `rt:${raw}`;
  return `idx:${fallbackIndex}`;
}

function normalizeUiaPatternToken(raw) {
  return String(raw ?? '').trim().replace(/pattern$/i, '').toLowerCase();
}

function cleanUiaLabelForMatch(raw) {
  return String(raw ?? '')
    .replace(/\s*\((?:&[A-Za-z0-9]|[A-Za-z])\)\s*$/, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function ancestorClassMatches(expectedClass, actualClass) {
  const expInfo = normalizeDesktopClassName(expectedClass ?? '');
  const expNorm = expInfo.normalized || String(expectedClass ?? '').trim();
  if (!expNorm) return true;
  const actInfo = normalizeDesktopClassName(actualClass ?? '');
  if (!actInfo.normalized) return false;
  return actInfo.normalized.toLowerCase() === expNorm.toLowerCase();
}

function scorePatternAndAncestorClassAlignment(bundle, cand) {
  const sig = bundle?.signals || {};
  let delta = 0;
  let patternsMatched = false;
  let patternsMismatched = false;
  let ancestorClassMatched = false;
  let ancestorClassMismatched = false;

  // Patterns alignment (core non-LegacyIAccessible UIA patterns)
  const expPatternsRaw = Array.isArray(sig.patterns) ? sig.patterns : [];
  if (expPatternsRaw.length > 0) {
    const expNorm = expPatternsRaw.map(normalizeUiaPatternToken).filter(Boolean);
    const coreExp = expNorm.filter((p) => p !== 'legacyiaccessible');
    const targetPats = coreExp.length ? coreExp : expNorm;
    const candPatsRaw = Array.isArray(cand?.patterns) ? cand.patterns : [];
    const candPatSet = new Set(candPatsRaw.map(normalizeUiaPatternToken).filter(Boolean));
    if (targetPats.length > 0 && candPatSet.size > 0) {
      const hits = targetPats.filter((p) => candPatSet.has(p)).length;
      if (hits === targetPats.length) {
        patternsMatched = true;
        delta += 4;
      } else if (hits === 0) {
        patternsMismatched = true;
        delta -= 8;
      }
    }
  }

  // Ancestor className alignment
  const expAncs = Array.isArray(sig.ancestorSig) ? sig.ancestorSig.filter((a) => a && typeof a === 'object' && a.className) : [];
  if (expAncs.length > 0) {
    const candAncs = Array.isArray(cand?.ancestorSig) ? cand.ancestorSig : (Array.isArray(cand?.ancestors) ? cand.ancestors : []);
    let matchedClsCount = 0;
    let comparableClsCount = 0;
    for (const expA of expAncs) {
      const expClsInfo = normalizeDesktopClassName(expA.className);
      if (!expClsInfo.normalized || expClsInfo.volatileKind === 'atl_mfc_volatile') continue;
      const comparableCandAncs = candAncs.filter((actA) => {
        if (!actA || typeof actA !== 'object') return false;
        if (expA.controlType && actA.controlType && expA.controlType.toLowerCase() !== String(actA.controlType).toLowerCase()) {
          return false;
        }
        return Boolean(actA.className);
      });
      if (comparableCandAncs.length === 0) continue;
      comparableClsCount++;
      if (comparableCandAncs.some((actA) => ancestorClassMatches(expA.className, actA.className))) {
        matchedClsCount++;
      }
    }
    if (comparableClsCount > 0) {
      if (matchedClsCount === comparableClsCount) {
        ancestorClassMatched = true;
        delta += 4;
      } else if (matchedClsCount === 0) {
        ancestorClassMismatched = true;
        delta -= 8;
      }
    }
  }

  return { delta, patternsMatched, patternsMismatched, ancestorClassMatched, ancestorClassMismatched };
}

function candidateMatchesSingleStrategy(entry, cand) {
  const q = entry?.query;
  if (!q || typeof q !== 'object' || entry.strategy === 'uia_pattern_ordinal') return false;
  const candCt = String(cand.controlType ?? cand.role ?? '').trim().toLowerCase();
  if (q.controlType && (!candCt || q.controlType.toLowerCase() !== candCt)) return false;
  if (q.automationId && String(cand.automationId ?? '').trim() !== q.automationId) return false;
  if (q.name) {
    if (cleanUiaLabelForMatch(cand.name ?? cand.text ?? '') !== q.name) return false;
  }
  if (q.className) {
    const normCls = normalizeDesktopClassName(cand.className ?? '').normalized;
    if (!normCls || normCls.toLowerCase() !== q.className.toLowerCase()) return false;
  }
  if (q.ancestor) {
    const ancs = Array.isArray(cand.ancestorSig) ? cand.ancestorSig : (Array.isArray(cand.ancestors) ? cand.ancestors : []);
    const matchedAnc = ancs.some((a) => {
      if (!a || typeof a !== 'object') return false;
      if (q.ancestor.controlType) {
        if (!a.controlType || q.ancestor.controlType.toLowerCase() !== String(a.controlType).toLowerCase()) return false;
      }
      if (q.ancestor.automationId && String(a.automationId ?? '').trim() !== q.ancestor.automationId) return false;
      if (q.ancestor.name && cleanUiaLabelForMatch(a.name ?? '') !== q.ancestor.name) return false;
      if (q.ancestor.className && !ancestorClassMatches(q.ancestor.className, a.className)) return false;
      return true;
    });
    if (!matchedAnc) return false;
  }
  if (Array.isArray(q.patterns) && q.patterns.length) {
    const candPatSet = new Set((Array.isArray(cand.patterns) ? cand.patterns : []).map(normalizeUiaPatternToken).filter(Boolean));
    const coreRequired = q.patterns.map(normalizeUiaPatternToken).filter((p) => p && p !== 'legacyiaccessible');
    const required = coreRequired.length ? coreRequired : q.patterns.map(normalizeUiaPatternToken).filter(Boolean);
    if (!required.every((p) => candPatSet.has(p))) return false;
  }
  return true;
}

export function evaluateUiaHealing({
  step,
  candidates = [],
  budgetRemaining = DEFAULT_HEAL_BUDGET,
  windowContext = null,
  workflowName = '',
  workflowDigest = '',
  stepIndex = 0,
  minConfidence = 0.65,
  stateGraph = null,
  stateSig = null,
  actionSig = null,
  locale = 'zh'
} = {}) {
  const expectedWindow = extractExpectedWindowSpec(step);
  const makeReject = (reason, kind, gate, extra = {}) => ({
    healed: false,
    code: 'WORKFLOW_HANDOFF_REQUIRED',
    reason,
    gate,
    handoff: buildDesktopHandoff({
      step,
      stepIndex,
      workflowName,
      reason,
      kind,
      processName: expectedWindow.processName,
      locale
    }),
    ...extra
  });

  // Gate 1: Explicit write / risky / sensitive steps MUST NEVER self-heal.
  const stepType = String(step?.type ?? '').trim().toLowerCase();
  if (
    !step ||
    typeof step !== 'object' ||
    Array.isArray(step) ||
    step.risky === true ||
    step.mutatesState === true ||
    step.isSubmit === true ||
    step.isPassword === true ||
    step.sensitive === true ||
    step.actionIntent === 'write_or_risky' ||
    DESKTOP_FORBIDDEN_HEAL_TYPES.has(stepType)
  ) {
    return makeReject('write_step_heal_forbidden', 'risky_target_drift', 1);
  }

  // Gate 2: Only verified readonly_nav / safe locator steps are eligible.
  if (classifyStepSafety(step) !== 'readonly_nav') {
    return makeReject('readonly_nav_required', 'risky_target_drift', 2);
  }

  // Gate 3 (pre-check): Expected process/window boundary must be anchored & match live windowContext if supplied.
  if (!expectedWindow.processName) {
    return makeReject('missing_window_boundary', 'identity_drift', 3);
  }
  if (windowContext && !isSameDesktopWindow(expectedWindow, windowContext)) {
    return makeReject('window_boundary_mismatch', 'identity_drift', 3);
  }

  // Gate 4: Per-run healing budget must remain > 0.
  if (!Number.isFinite(budgetRemaining) || budgetRemaining <= 0) {
    return makeReject('heal_budget_exhausted', 'manual_barrier', 4);
  }

  // Optional dead-end state-graph guard: skip futile retries on proven dead-end desktop selectors.
  if (stateGraph) {
    const resolvedActionSig =
      actionSig ??
      `${stepType}:${step.uiaBundle?.entries?.[0]?.expr || step.automationId || step.name || stepIndex}`;
    if (shouldAbortHealingRetry(stateGraph, stateSig, resolvedActionSig)) {
      return makeReject('dead_end_retry_aborted', 'dead_end_branch', 4);
    }
  }

  // Gate 3 (candidate boundary filter): enforce same process + same window boundary.
  const list = Array.isArray(candidates) ? candidates.filter((c) => c && typeof c === 'object') : [];
  if (!list.length) {
    return makeReject('target_not_found', 'manual_barrier', 5);
  }
  const inBoundary = [];
  let outOfBoundaryCount = 0;
  for (const cand of list) {
    if (isSameDesktopWindow(expectedWindow, cand)) {
      inBoundary.push(cand);
    } else {
      outOfBoundaryCount++;
    }
  }
  if (!inBoundary.length && outOfBoundaryCount > 0) {
    return makeReject('window_boundary_mismatch', 'identity_drift', 3);
  }

  // Build or reuse the step's UiaSelectorBundle.
  const bundle = step.uiaBundle?.surface === 'desktop' && step.uiaBundle?.signals && Array.isArray(step.uiaBundle?.entries)
    ? step.uiaBundle
    : buildUiaSelectorBundle({
        windowSpec: expectedWindow,
        automationId: step.automationId,
        controlType: step.controlType ?? step.role,
        name: step.name ?? step.textHint ?? step.labelHint,
        className: step.className,
        ancestorSig: step.ancestorSig,
        patterns: step.patterns,
        normalizedRect: step.normalizedRect
      });

  // Gate 5: Strict unique high-confidence UIA match + cross-candidate runtimeId conflict detection.
  // First check cross-strategy runtimeId disagreement across bundle entries, ensuring a
  // low-score structural fallback (score < 60 / uia_class_type) cannot poison a unique
  // high-confidence primary anchor (score >= 85).
  const highAnchorEntityIds = new Set();
  const strongSemanticEntityIds = new Set();
  const allStrategyEntityIds = new Set();
  for (const entry of bundle.entries ?? []) {
    if (entry?.strategy === 'uia_pattern_ordinal') continue;
    const strategyHits = [];
    for (let i = 0; i < inBoundary.length; i++) {
      if (candidateMatchesSingleStrategy(entry, inBoundary[i])) {
        strategyHits.push(candidateRuntimeKey(inBoundary[i], i));
      }
    }
    const uniqueForEntry = new Set(strategyHits);
    if (uniqueForEntry.size === 1) {
      const hitId = [...uniqueForEntry][0];
      const entryScore = Number.isFinite(entry?.score) ? entry.score : 0;
      const isLowScoreStructuralFallback = entryScore < 60 || entry?.strategy === 'uia_class_type';
      allStrategyEntityIds.add(hitId);
      if (!isLowScoreStructuralFallback) {
        strongSemanticEntityIds.add(hitId);
        if (entryScore >= 85) {
          highAnchorEntityIds.add(hitId);
        }
      }
    }
  }
  if (highAnchorEntityIds.size >= 2) {
    return makeReject('uia_runtime_id_conflict', 'ambiguous_target', 5, {
      conflicting: true,
      conflictingRuntimeIds: [...highAnchorEntityIds]
    });
  }
  if (highAnchorEntityIds.size === 1) {
    if (strongSemanticEntityIds.size >= 2) {
      return makeReject('uia_runtime_id_conflict', 'ambiguous_target', 5, {
        conflicting: true,
        conflictingRuntimeIds: [...strongSemanticEntityIds]
      });
    }
  } else if (allStrategyEntityIds.size >= 2) {
    return makeReject('uia_runtime_id_conflict', 'ambiguous_target', 5, {
      conflicting: true,
      conflictingRuntimeIds: [...allStrategyEntityIds]
    });
  }

  const evaluations = inBoundary.map((cand, idx) => {
    const baseMatch = matchUiaCandidate(bundle, cand);
    const alignment = scorePatternAndAncestorClassAlignment(bundle, cand);
    let adjustedMatch = baseMatch;
    if (baseMatch.matched && alignment.delta !== 0) {
      const nextScore = Math.max(0, Math.min(100, Math.round(baseMatch.score + alignment.delta)));
      const nextConfidence = Math.round((nextScore / 100) * 1000) / 1000;
      const matchedSignals = [...(baseMatch.matchedSignals ?? [])];
      const mismatchedSignals = [...(baseMatch.mismatchedSignals ?? [])];
      if (alignment.ancestorClassMatched && !matchedSignals.includes('ancestorClassName')) {
        matchedSignals.push('ancestorClassName');
      }
      if (alignment.ancestorClassMismatched && !mismatchedSignals.includes('ancestorClassName')) {
        mismatchedSignals.push('ancestorClassName');
      }
      if (alignment.patternsMatched && !matchedSignals.includes('patterns')) {
        matchedSignals.push('patterns');
      }
      if (alignment.patternsMismatched && !mismatchedSignals.includes('patterns')) {
        mismatchedSignals.push('patterns');
      }
      adjustedMatch = {
        ...baseMatch,
        score: nextScore,
        confidence: nextConfidence,
        matched: nextScore >= 55,
        matchedSignals,
        mismatchedSignals
      };
    }
    return {
      candidate: cand,
      runtimeKey: candidateRuntimeKey(cand, idx),
      match: adjustedMatch,
      alignment
    };
  });

  const matchedByRuntime = new Map();
  for (const ev of evaluations) {
    if (!ev.match.matched) continue;
    const prev = matchedByRuntime.get(ev.runtimeKey);
    if (!prev || ev.match.score > prev.match.score) {
      matchedByRuntime.set(ev.runtimeKey, ev);
    }
  }

  if (matchedByRuntime.size > 1 && highAnchorEntityIds.size === 1) {
    const [primaryKey] = [...highAnchorEntityIds];
    const primaryEval = matchedByRuntime.get(primaryKey);
    if (primaryEval && primaryEval.match.score >= 85) {
      const others = [...matchedByRuntime.entries()].filter(([k]) => k !== primaryKey);
      const onlyLowScoreFallbacks = others.every(
        ([, ev]) =>
          ev.match.score < 60 ||
          ev.match.matchedStrategy === 'uia_class_type' ||
          ev.match.matchedStrategy === 'uia_pattern_ordinal'
      );
      if (onlyLowScoreFallbacks) {
        for (const [k] of others) matchedByRuntime.delete(k);
      }
    }
  }

  // Disambiguate when exactly one candidate satisfies patterns + ancestor.className
  // while all competing candidates explicitly mismatch them (never overrides a
  // multi-high-anchor runtimeId conflict).
  if (matchedByRuntime.size > 1 && highAnchorEntityIds.size <= 1) {
    const entriesArr = [...matchedByRuntime.entries()];
    const cleanAligned = entriesArr.filter(
      ([, ev]) =>
        !ev.alignment.patternsMismatched &&
        !ev.alignment.ancestorClassMismatched &&
        (ev.alignment.patternsMatched || ev.alignment.ancestorClassMatched)
    );
    const explicitlyMismatched = entriesArr.filter(
      ([, ev]) => ev.alignment.patternsMismatched || ev.alignment.ancestorClassMismatched
    );
    if (cleanAligned.length === 1 && cleanAligned.length + explicitlyMismatched.length === entriesArr.length) {
      const [winnerKey] = cleanAligned[0];
      for (const [k] of explicitlyMismatched) {
        if (k !== winnerKey) matchedByRuntime.delete(k);
      }
    }
  }

  if (matchedByRuntime.size === 0) {
    const ancestorDrifted = evaluations.some((ev) => ev.match.reason === 'ancestor_mismatch');
    return makeReject(
      ancestorDrifted ? 'ancestor_identity_drift' : 'target_not_found',
      ancestorDrifted ? 'identity_drift' : 'manual_barrier',
      5
    );
  }

  if (matchedByRuntime.size > 1) {
    return makeReject('uia_runtime_id_conflict', 'ambiguous_target', 5, {
      conflicting: true,
      count: matchedByRuntime.size,
      conflictingRuntimeIds: [...matchedByRuntime.keys()]
    });
  }

  const winnerEval = [...matchedByRuntime.values()][0];
  if (winnerEval.match.confidence < minConfidence) {
    return makeReject('low_confidence_match', 'manual_barrier', 5, {
      confidence: winnerEval.match.confidence
    });
  }

  if (
    Array.isArray(bundle.signals?.ancestorSig) &&
    bundle.signals.ancestorSig.length > 0 &&
    winnerEval.match.ancestorMatched !== true
  ) {
    return makeReject('ancestor_identity_drift', 'identity_drift', 5);
  }

  // Gate 6: Live zero-privilege-escalation recheck (!isPassword, enabled/visible, no write/destructive keywords).
  const winner = winnerEval.candidate;
  if (winner.isPassword === true || winner.sensitive === true) {
    return makeReject('live_target_password', 'risky_target_drift', 6);
  }
  if (winner.isEnabled === false || winner.isOffscreen === true) {
    return makeReject('live_target_unavailable', 'manual_barrier', 6);
  }
  if (isLiveDesktopTargetRisky(winner)) {
    return makeReject('live_target_risky', 'risky_target_drift', 6);
  }

  const suggestedUiaBundle = buildUiaSelectorBundle({
    windowSpec: {
      processName: expectedWindow.processName,
      windowClass: winner.windowClass ?? winner.windowSpec?.windowClass ?? expectedWindow.windowClass,
      titlePattern: expectedWindow.titlePattern,
      frameworkId: winner.frameworkId ?? winner.windowSpec?.frameworkId ?? expectedWindow.frameworkId
    },
    automationId: winner.automationId,
    controlType: winner.controlType ?? winner.role,
    name: winner.name ?? winner.text,
    className: winner.className,
    ancestorSig: winner.ancestorSig ?? winner.ancestors,
    patterns: winner.patterns,
    normalizedRect: winner.normalizedRect
  });

  const driftEntry = {
    driftId: `drift-${randomBytes(4).toString('hex')}`,
    surface: 'desktop',
    workflowName: String(workflowName ?? ''),
    workflowDigest: String(workflowDigest ?? ''),
    stepIndex: Number.isInteger(stepIndex) ? stepIndex : 0,
    recordedAt: new Date().toISOString(),
    healMethod: winnerEval.match.matchedStrategy ? 'uia_bundle_fallback' : 'uia_locate_unique',
    oldSelector: String(bundle.entries?.[0]?.expr ?? step.selector ?? ''),
    suggestedSelector: String(suggestedUiaBundle.entries?.[0]?.expr ?? ''),
    suggestedUiaBundle,
    suggestedScore: suggestedUiaBundle.bestScore,
    status: 'pending'
  };

  return {
    healed: true,
    target: winner,
    match: winnerEval.match,
    remainingBudget: budgetRemaining - 1,
    suggestedUiaBundle,
    driftEntry
  };
}

// ---------------------------------------------------------------------------
// 3. Drift log sidecar storage (drift-logs.json — never modifies case-*.md)
// ---------------------------------------------------------------------------

function driftLogPath(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw Error('INVALID_DRIFT_LOG: dataDir is required.');
  }
  return path.join(dataDir, DRIFT_LOG_FILENAME);
}

async function readDriftStoreRaw(file) {
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if (error?.code === 'ENOENT') return { version: 1, entries: [] };
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_DRIFT_FILE_BYTES) {
    throw Error('INVALID_DRIFT_LOG: drift-logs.json must be a regular non-symlink file.');
  }
  const handle = await open(file, 'r');
  try {
    const buf = Buffer.alloc(MAX_DRIFT_FILE_BYTES + 1);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (bytesRead !== info.size || bytesRead > MAX_DRIFT_FILE_BYTES) {
      throw Error('INVALID_DRIFT_LOG: drift-logs.json changed while reading.');
    }
    const parsed = JSON.parse(buf.subarray(0, bytesRead).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
      return { version: 1, entries: [] };
    }
    return { version: 1, entries: parsed.entries };
  } finally {
    await handle.close();
  }
}

async function writeDriftStoreAtomic(file, store) {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.drift-logs-${randomUUID()}.tmp`);
  const payload = JSON.stringify(store, null, 2) + '\n';
  if (Buffer.byteLength(payload, 'utf8') > MAX_DRIFT_FILE_BYTES) {
    throw Error('INVALID_DRIFT_LOG: drift-logs.json exceeds size limit.');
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
      if (error?.code !== 'ENOENT') throw error;
    });
  }
}

function hasNestedRawValueKey(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(hasNestedRawValueKey);
  if (Object.hasOwn(node, 'value') || Object.hasOwn(node, 'values') || Object.hasOwn(node, 'rawValue')) {
    return true;
  }
  for (const k of Object.keys(node)) {
    if (hasNestedRawValueKey(node[k])) return true;
  }
  return false;
}

const VALID_HEAL_METHODS = new Set(['ax_locate_unique', 'bundle_fallback', 'uia_locate_unique', 'uia_bundle_fallback']);

function sanitizeDriftEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw Error('INVALID_DRIFT_LOG: entry must be an object.');
  }
  if (hasNestedRawValueKey(entry)) {
    throw Error('INVALID_DRIFT_LOG: drift log entry must not contain raw values.');
  }
  const driftId =
    typeof entry.driftId === 'string' && /^drift-[A-Za-z0-9_-]{4,48}$/.test(entry.driftId)
      ? entry.driftId
      : `drift-${randomBytes(4).toString('hex')}`;
  const status = ['pending', 'applied', 'dismissed', 'superseded'].includes(entry.status) ? entry.status : 'pending';
  const healMethod = VALID_HEAL_METHODS.has(entry.healMethod) ? entry.healMethod : 'ax_locate_unique';
  return {
    driftId,
    ...(entry.surface === 'desktop' ? { surface: 'desktop' } : {}),
    workflowName: String(entry.workflowName ?? ''),
    workflowDigest: String(entry.workflowDigest ?? ''),
    stepIndex: Number.isInteger(entry.stepIndex) && entry.stepIndex >= 0 ? entry.stepIndex : 0,
    recordedAt: typeof entry.recordedAt === 'string' && entry.recordedAt ? entry.recordedAt : new Date().toISOString(),
    healMethod,
    oldSelector: String(entry.oldSelector ?? ''),
    suggestedSelector: String(entry.suggestedSelector ?? ''),
    ...(entry.suggestedBundle && typeof entry.suggestedBundle === 'object' ? { suggestedBundle: entry.suggestedBundle } : {}),
    ...(entry.suggestedUiaBundle && typeof entry.suggestedUiaBundle === 'object' ? { suggestedUiaBundle: entry.suggestedUiaBundle } : {}),
    suggestedScore: Number.isFinite(entry.suggestedScore) ? Math.max(0, Math.min(100, Math.round(entry.suggestedScore))) : 0,
    ...(Number.isInteger(entry.occurrences) && entry.occurrences > 1 ? { occurrences: entry.occurrences } : {}),
    ...(typeof entry.reanchoredFromDigest === 'string' && entry.reanchoredFromDigest
      ? { reanchoredFromDigest: entry.reanchoredFromDigest }
      : {}),
    status
  };
}

export async function appendDriftLog(dataDir, entry) {
  const file = driftLogPath(dataDir);
  const cleanEntry = sanitizeDriftEntry(entry);
  const { withLock } = await loadExperience();
  return withLock(file, async () => {
    const store = await readDriftStoreRaw(file);
    const cleanUiaExpr = String(cleanEntry.suggestedUiaBundle?.entries?.[0]?.expr ?? '');
    const existing = store.entries.find((item) => {
      if (!item || item.status !== 'pending') return false;
      if (item.workflowName !== cleanEntry.workflowName) return false;
      if (item.stepIndex !== cleanEntry.stepIndex) return false;
      if (item.workflowDigest !== cleanEntry.workflowDigest) return false;
      if (cleanEntry.surface === 'desktop' || item.surface === 'desktop') {
        const itemUiaExpr = String(item.suggestedUiaBundle?.entries?.[0]?.expr ?? '');
        return Boolean(cleanUiaExpr && itemUiaExpr && cleanUiaExpr === itemUiaExpr);
      }
      return Boolean(cleanEntry.suggestedSelector && item.suggestedSelector === cleanEntry.suggestedSelector);
    });
    if (existing) {
      existing.recordedAt = cleanEntry.recordedAt;
      existing.occurrences = (Number.isInteger(existing.occurrences) ? existing.occurrences : 1) + 1;
      if (cleanEntry.suggestedScore >= (existing.suggestedScore ?? 0)) {
        existing.suggestedScore = cleanEntry.suggestedScore;
        if (cleanEntry.suggestedBundle) existing.suggestedBundle = cleanEntry.suggestedBundle;
        if (cleanEntry.suggestedUiaBundle) existing.suggestedUiaBundle = cleanEntry.suggestedUiaBundle;
      }
      await writeDriftStoreAtomic(file, store);
      return existing;
    }
    store.entries.push(cleanEntry);
    if (store.entries.length > MAX_DRIFT_LOGS) {
      // Trim oldest resolved entries first, then oldest overall.
      const resolvedIdx = store.entries.findIndex((item) => item.status !== 'pending');
      if (resolvedIdx >= 0) store.entries.splice(resolvedIdx, 1);
      else store.entries.shift();
    }
    await writeDriftStoreAtomic(file, store);
    return cleanEntry;
  });
}

export async function readDriftLogs(dataDir, workflowName) {
  const file = driftLogPath(dataDir);
  const store = await readDriftStoreRaw(file);
  if (workflowName === undefined || workflowName === null || workflowName === '') {
    return store.entries;
  }
  return store.entries.filter((item) => item.workflowName === workflowName);
}

async function setDriftEntryStatus(dataDir, workflowName, driftId, nextStatus) {
  const file = driftLogPath(dataDir);
  const { withLock } = await loadExperience();
  return withLock(file, async () => {
    const store = await readDriftStoreRaw(file);
    const match = store.entries.find(
      (item) => item.driftId === driftId && (!workflowName || item.workflowName === workflowName)
    );
    if (!match) return { updated: false, entry: null };
    match.status = nextStatus;
    match.updatedAt = new Date().toISOString();
    await writeDriftStoreAtomic(file, store);
    return { updated: true, entry: match };
  });
}

export async function dismissDriftEntry(dataDir, workflowName, driftId) {
  return setDriftEntryStatus(dataDir, workflowName, driftId, 'dismissed');
}

export async function markDriftEntriesApplied(
  dataDir,
  workflowName,
  driftIds,
  { newDigest = '', previousDigest = '', alteredStepIndices = [] } = {}
) {
  const idList = [...new Set((Array.isArray(driftIds) ? driftIds : [driftIds]).filter((id) => typeof id === 'string' && id.trim()))];
  if (!idList.length) {
    return { updated: false, entries: [], appliedCount: 0, supersededCount: 0, reanchoredCount: 0 };
  }
  const idSet = new Set(idList);
  const file = driftLogPath(dataDir);
  const { withLock } = await loadExperience();
  return withLock(file, async () => {
    const store = await readDriftStoreRaw(file);
    const matched = store.entries.filter(
      (item) => item && idSet.has(item.driftId) && (!workflowName || item.workflowName === workflowName)
    );
    if (!matched.length) {
      return { updated: false, entries: [], appliedCount: 0, supersededCount: 0, reanchoredCount: 0 };
    }
    const nowIso = new Date().toISOString();
    const resolvedWorkflowName = workflowName || matched[0].workflowName;
    const prevDigest = String(previousDigest || matched[0].workflowDigest || '');
    const nextDigest = typeof newDigest === 'string' && newDigest.trim() ? newDigest.trim() : '';
    const appliedIdSet = new Set();
    const alteredStepSet = new Set(
      Array.isArray(alteredStepIndices) ? alteredStepIndices.filter((idx) => Number.isInteger(idx) && idx >= 0) : []
    );
    for (const m of matched) {
      m.status = 'applied';
      m.updatedAt = nowIso;
      appliedIdSet.add(m.driftId);
      if (Number.isInteger(m.stepIndex) && m.stepIndex >= 0) {
        alteredStepSet.add(m.stepIndex);
      }
    }
    let supersededCount = 0;
    let reanchoredCount = 0;
    for (const item of store.entries) {
      if (!item || appliedIdSet.has(item.driftId) || item.status !== 'pending') continue;
      if (item.workflowName !== resolvedWorkflowName) continue;
      if (alteredStepSet.has(item.stepIndex)) {
        // Only supersede sibling pending drifts on the same (altered) stepIndex.
        item.status = 'superseded';
        item.updatedAt = nowIso;
        supersededCount++;
      } else if (nextDigest && prevDigest && nextDigest !== prevDigest && item.workflowDigest === prevDigest) {
        // Atomically re-anchor pending drifts on other unaltered steps to the new signed digest.
        item.reanchoredFromDigest = prevDigest;
        item.workflowDigest = nextDigest;
        item.updatedAt = nowIso;
        reanchoredCount++;
      }
    }
    await writeDriftStoreAtomic(file, store);
    return {
      updated: true,
      entries: matched,
      appliedCount: matched.length,
      supersededCount,
      reanchoredCount
    };
  });
}

export async function markDriftEntryApplied(dataDir, workflowName, driftId, options = {}) {
  const res = await markDriftEntriesApplied(dataDir, workflowName, driftId, options);
  return {
    updated: res.updated,
    entry: res.entries[0] ?? null,
    supersededCount: res.supersededCount,
    reanchoredCount: res.reanchoredCount
  };
}

function ipv4OctetsLocal(host) {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null;
  const parts = host.split('.').map(Number);
  return parts.every((n) => n >= 0 && n <= 255) ? parts : null;
}

function expandIpv6Local(raw) {
  let host = String(raw).toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (!host.includes(':')) return null;
  const lastColon = host.lastIndexOf(':');
  const tail = host.slice(lastColon + 1);
  let tailGroups = null;
  if (tail.includes('.')) {
    const v4 = ipv4OctetsLocal(tail);
    if (!v4) return null;
    tailGroups = [((v4[0] << 8) | v4[1]).toString(16), ((v4[2] << 8) | v4[3]).toString(16)];
    host = host.slice(0, lastColon);
  }
  const halves = host.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const suffix = tailGroups ? [...right, ...tailGroups] : right;
  const missing = 8 - (left.length + suffix.length);
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const groups = [...left, ...Array(Math.max(0, missing)).fill('0'), ...suffix];
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

function classifyHttpHostLocal(rawHost) {
  const host = String(rawHost ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.+$/, '');
  const metadata =
    host === 'metadata' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.metadata.google.internal') ||
    host === 'metadata.goog' ||
    host === 'instance-data';
  let local = host === 'localhost' || host.endsWith('.localhost');
  const checkV4 = (o) => ({
    local: o[0] === 127 || o[0] === 0,
    metadata: (o[0] === 169 && o[1] === 254) || (o[0] === 100 && o[1] === 100 && o[2] === 100 && o[3] === 200)
  });
  const v4 = ipv4OctetsLocal(host);
  if (v4) {
    const r = checkV4(v4);
    return { local: local || r.local, metadata: metadata || r.metadata };
  }
  const g = expandIpv6Local(host);
  if (g) {
    const zero5 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    const isUnspecified = zero5 && g[5] === 0 && g[6] === 0 && g[7] === 0;
    const isLoopback6 = zero5 && g[5] === 0 && g[6] === 0 && g[7] === 1;
    const isAwsImds6 = g[0] === 0xfd00 && g[1] === 0x0ec2 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 0x0254;
    const isLinkLocal6 = (g[0] & 0xffc0) === 0xfe80;
    if (isUnspecified || isLoopback6) local = true;
    let meta6 = metadata || isAwsImds6 || isLinkLocal6;
    const isMapped = zero5 && g[5] === 0xffff;
    const isCompat = zero5 && g[5] === 0 && !(g[6] === 0 && g[7] <= 1);
    const isNat64 = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    if (isMapped || isCompat || isNat64) {
      const r = checkV4([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff]);
      if (r.local) local = true;
      if (r.metadata) meta6 = true;
    }
    return { local, metadata: meta6 };
  }
  return { local, metadata };
}

let _cachedHostPortFileLocal;
function readHostPortsLocal(env = process.env) {
  const ports = String(env?.WCU_HOST_PORTS ?? '').split('|').map((x) => x.trim()).filter(Boolean);
  let pending = false;
  const portFile = env?.WCU_HOST_PORT_FILE;
  if (portFile) {
    let st;
    try { st = statSync(portFile, { bigint: true }); }
    catch { throw Error('WCU_POLICY_UNAVAILABLE: host address policy could not be read.'); }
    if (
      _cachedHostPortFileLocal &&
      _cachedHostPortFileLocal.file === portFile &&
      _cachedHostPortFileLocal.ino === st.ino &&
      _cachedHostPortFileLocal.mtimeNs === st.mtimeNs &&
      _cachedHostPortFileLocal.size === st.size
    ) {
      if (_cachedHostPortFileLocal.ports.length) ports.push(..._cachedHostPortFileLocal.ports);
      return { ports, pending: false };
    }
    let state;
    try { state = JSON.parse(readFileSync(portFile, 'utf8')); }
    catch { throw Error('WCU_POLICY_UNAVAILABLE: host address policy could not be read.'); }
    const filePorts = Array.isArray(state?.ports) ? state.ports.map(String) : [];
    pending = Boolean(state?.pending);
    _cachedHostPortFileLocal = pending
      ? undefined
      : { file: portFile, ino: st.ino, mtimeNs: st.mtimeNs, size: st.size, ports: filePorts };
    if (filePorts.length) ports.push(...filePorts);
  }
  return { ports, pending };
}

function assertSafeHttpUrlPolicyLocal(urlObj, env = process.env) {
  const scheme = urlObj.protocol.toLowerCase();
  if (scheme !== 'http:' && scheme !== 'https:') {
    throw Error(`WCU_POLICY_DENIED: ${scheme} URLs are blocked.`);
  }
  const { local, metadata } = classifyHttpHostLocal(urlObj.hostname);
  if (metadata) {
    throw Error('WCU_POLICY_DENIED: cloud metadata addresses are blocked.');
  }
  if (local) {
    const cfgFile = env?.WCU_CONFIG_FILE || env?.WCU_STANDALONE_SETTINGS_FILE;
    let allowDshHost = env?.WCU_ALLOW_DSH_HOST_CONTROL === '1' || env?.WCU_ALLOW_DSH_HOST_CONTROL === 'true';
    if (cfgFile) {
      try {
        const parsedCfg = JSON.parse(readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, ''));
        if (typeof parsedCfg?.allowDshHostControl === 'boolean') allowDshHost = parsedCfg.allowDshHostControl;
      } catch {}
    }
    if (!allowDshHost) {
      const effectivePort = urlObj.port || (scheme === 'https:' ? '443' : '80');
      const { ports, pending } = readHostPortsLocal(env);
      if (pending) throw Error('WCU_POLICY_UNAVAILABLE: host address policy is starting.');
      if (ports.includes(effectivePort)) {
        throw Error('WCU_POLICY_DENIED: this address belongs to the DSH host (blocked by default even under Full Access or approvals; perform DSH actions manually, or enable "Allow controlling the DSH host UI" in Settings -> Computer Use -> Advanced).');
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 4. Safe URL query parameter assembly (RFC 3986 searchParams + origin/path lock)
// ---------------------------------------------------------------------------

export function assembleSafeQueryUrl(step, values = {}, options = {}) {
  if (!step || typeof step !== 'object') {
    throw Error('WORKFLOW_QUERY_PARAM_INVALID: step must be an object.');
  }
  if (values !== undefined && (!values || typeof values !== 'object' || Array.isArray(values))) {
    throw Error('WORKFLOW_QUERY_PARAM_INVALID: values must be a plain object.');
  }
  if (typeof step.urlTemplate !== 'string' || !step.urlTemplate.trim()) {
    throw Error('WORKFLOW_QUERY_PARAM_INVALID: step.urlTemplate is required.');
  }

  let base;
  try {
    base = new URL(step.urlTemplate);
  } catch {
    throw Error('WORKFLOW_QUERY_PARAM_INVALID: invalid urlTemplate.');
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') {
    throw Error(`WORKFLOW_QUERY_PARAM_INVALID: unsupported protocol ${base.protocol}.`);
  }
  if (base.username || base.password || base.search || base.hash) {
    throw Error('WORKFLOW_QUERY_PARAM_INVALID: urlTemplate must not contain credentials, query, or hash.');
  }
  const expectedOrigin = typeof step.origin === 'string' && step.origin.trim() ? step.origin.trim() : base.origin;
  if (base.origin !== expectedOrigin) {
    throw Error('WORKFLOW_QUERY_PARAM_INVALID: urlTemplate origin does not match step.origin.');
  }

  const assembled = new URL(base.href);
  const specs = step.queryParams === undefined ? [] : step.queryParams;
  if (!Array.isArray(specs) || specs.length > MAX_QUERY_PARAMS) {
    throw Error(`WORKFLOW_QUERY_PARAM_INVALID: queryParams must be an array of at most ${MAX_QUERY_PARAMS} entries.`);
  }

  const allowedNames = new Set();
  for (const spec of specs) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw Error('WORKFLOW_QUERY_PARAM_INVALID: invalid queryParams entry.');
    }
    const name = String(spec.name ?? '');
    if (!VALID_QUERY_NAME_RE.test(name)) {
      throw Error(`WORKFLOW_QUERY_PARAM_INVALID: invalid query parameter name "${name}".`);
    }
    if (isSensitiveQueryKey(name)) {
      throw Error(`WORKFLOW_QUERY_PARAM_FORBIDDEN: sensitive query parameter name "${name}" is not allowed.`);
    }
    allowedNames.add(name);

    let val;
    if (spec.literal !== undefined) {
      if (typeof spec.literal !== 'string') {
        throw Error(`WORKFLOW_QUERY_PARAM_INVALID: literal for "${name}" must be a string.`);
      }
      val = spec.literal;
    } else {
      const paramKey = String(spec.paramKey ?? '');
      if (!VALID_PARAM_KEY_RE.test(paramKey)) {
        throw Error(`WORKFLOW_QUERY_PARAM_INVALID: invalid paramKey "${paramKey}".`);
      }
      if (isSensitiveQueryKey(paramKey)) {
        throw Error(`WORKFLOW_QUERY_PARAM_FORBIDDEN: sensitive paramKey "${paramKey}" is not allowed.`);
      }
      const supplied = values?.[paramKey];
      if (supplied === undefined) {
        if (spec.default !== undefined) {
          val = String(spec.default);
        } else if (spec.required === true) {
          throw Error(`WORKFLOW_QUERY_PARAM_INVALID: missing required parameter "${paramKey}".`);
        } else {
          continue;
        }
      } else {
        if (typeof supplied !== 'string') {
          throw Error(`WORKFLOW_QUERY_PARAM_INVALID: value for "${paramKey}" must be a string.`);
        }
        val = supplied;
      }
    }

    if (CONTROL_CHAR_RE.test(val)) {
      throw Error(`WORKFLOW_QUERY_PARAM_INVALID: control characters are forbidden in query parameter "${name}".`);
    }
    const maxLen = Number.isInteger(spec.maxLen) && spec.maxLen > 0
      ? Math.min(MAX_QUERY_VALUE_LEN, spec.maxLen)
      : DEFAULT_QUERY_VALUE_LEN;
    if (val.length > maxLen) {
      throw Error(`WORKFLOW_QUERY_PARAM_INVALID: value for "${name}" exceeds max length (${maxLen}).`);
    }
    if (Number.isInteger(spec.minLength) && val.length < spec.minLength) {
      throw Error(`WORKFLOW_QUERY_PARAM_INVALID: value for "${name}" is shorter than min length (${spec.minLength}).`);
    }
    if (Array.isArray(spec.enum) && !spec.enum.includes(val)) {
      throw Error(`WORKFLOW_QUERY_PARAM_INVALID: value for "${name}" is not in allowed enum.`);
    }

    assembled.searchParams.set(name, val);
  }

  // Final post-assembly security invariants.
  if (assembled.origin !== expectedOrigin || assembled.pathname !== base.pathname || assembled.hash !== '') {
    throw Error('WORKFLOW_QUERY_PARAM_INVALID: assembled URL drifted from expected origin/pathname.');
  }
  for (const key of assembled.searchParams.keys()) {
    if (!allowedNames.has(key)) {
      throw Error(`WORKFLOW_QUERY_PARAM_INVALID: unexpected query parameter "${key}".`);
    }
  }
  if (options.checkPolicy !== false) {
    assertSafeHttpUrlPolicyLocal(assembled, options.env ?? process.env);
  }
  return assembled.href;
}

// Replay-time drift check: matches origin + path segments while tolerating
// strictly non-sensitive tracking/cache-busting query keys and simple in-page
// anchor hashes (#top, #main), yet failing closed on sensitive query keys or
// arbitrary business-context query parameters (e.g. ?project=second, ?token=...).
export function routeMatchesForReplay(actualUrl, expectedRoute, allowedQueryKeys = null) {
  let actualParsed;
  try {
    actualParsed = new URL(String(actualUrl ?? ''));
  } catch {
    return false;
  }
  if (actualParsed.hash && !isBenignAnchorHash(actualParsed.hash)) return false;
  const actualRoute = parseWorkflowRoute(actualUrl);
  const expected = parseWorkflowRoute(expectedRoute);
  if (!actualRoute || !expected) return false;
  if (actualRoute.origin !== expected.origin) return false;
  if (actualRoute.segments.length !== expected.segments.length) return false;
  for (let i = 0; i < expected.segments.length; i++) {
    if (!routeSegmentsMatch(actualRoute.segments[i], expected.segments[i])) return false;
  }
  const allowed = new Set(Array.isArray(allowedQueryKeys) ? allowedQueryKeys : []);
  for (const key of actualParsed.searchParams.keys()) {
    if (isSensitiveQueryKey(key)) return false;
    if (allowed.has(key)) continue;
    if (isBenignTrackingQueryKey(key)) continue;
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// 5. Safe text-parameterized click validation (zero CSS/XPath interpolation)
// ---------------------------------------------------------------------------

export function validateTargetTextParam(step, values = {}, candidates = null) {
  if (!step || typeof step !== 'object' || !step.targetTextParam || typeof step.targetTextParam !== 'object') {
    throw Error('WORKFLOW_TARGET_TEXT_INVALID: step.targetTextParam is required.');
  }
  const spec = step.targetTextParam;
  const paramKey = String(spec.paramKey ?? '');
  if (!VALID_PARAM_KEY_RE.test(paramKey)) {
    throw Error(`WORKFLOW_TARGET_TEXT_INVALID: invalid paramKey "${paramKey}".`);
  }
  const role = String(spec.role ?? '').toLowerCase().trim();
  if (!INTERACTIVE_TARGET_ROLES.has(role)) {
    throw Error(`WORKFLOW_TARGET_TEXT_INVALID: role "${role}" is not in interactive role whitelist.`);
  }
  const rawVal = values?.[paramKey];
  if (typeof rawVal !== 'string') {
    throw Error(`WORKFLOW_TARGET_TEXT_INVALID: value for "${paramKey}" must be a string.`);
  }
  if (CONTROL_CHAR_RE.test(rawVal)) {
    throw Error(`WORKFLOW_TARGET_TEXT_INVALID: control characters are forbidden in target text.`);
  }
  const maxLen = Number.isInteger(spec.maxLen) && spec.maxLen > 0
    ? Math.min(MAX_TARGET_TEXT_LEN, spec.maxLen)
    : DEFAULT_TARGET_TEXT_LEN;
  const normalizedTarget = normalizeText(rawVal);
  if (!normalizedTarget || normalizedTarget.length > maxLen) {
    throw Error(`WORKFLOW_TARGET_TEXT_INVALID: target text length must be 1..${maxLen}.`);
  }
  if (Array.isArray(spec.enum) && !spec.enum.includes(rawVal) && !spec.enum.includes(normalizedTarget)) {
    throw Error(`WORKFLOW_TARGET_TEXT_INVALID: value for "${paramKey}" is not in allowed enum.`);
  }

  const exact = spec.exact !== false;
  const matchesNode = (node) => {
    if (!node || typeof node !== 'object') return false;
    const nodeRole = String(node.role ?? '').toLowerCase().trim();
    if (!INTERACTIVE_TARGET_ROLES.has(nodeRole) || nodeRole !== role) return false;
    const candidatesText = [node.text, node.ariaLabel, node.label].filter((t) => typeof t === 'string');
    return candidatesText.some((t) => {
      const norm = normalizeText(t);
      return exact ? norm === normalizedTarget : norm.includes(normalizedTarget);
    });
  };

  const hasStaticEnum = Array.isArray(spec.enum) && spec.enum.length > 0;
  const sanitizedTargetForRisk = stripInvisibleForRiskCheck(normalizedTarget);
  const risky = !(
    hasStaticEnum &&
    step.actionIntent === 'readonly_nav' &&
    step.risky !== true &&
    !RISKY_KEYWORDS_RE.test(sanitizedTargetForRisk) &&
    !WRITE_SEMANTIC_RE.test(sanitizedTargetForRisk)
  );

  const result = {
    valid: true,
    paramKey,
    role,
    targetText: normalizedTarget,
    scopeSelector: typeof spec.scopeSelector === 'string' && spec.scopeSelector.trim() ? spec.scopeSelector.trim() : null,
    exact,
    risky,
    matchesNode
  };

  if (Array.isArray(candidates)) {
    const matched = candidates.filter(matchesNode);
    result.matchCount = matched.length;
    result.matched = matched.length === 1 ? matched[0] : null;
  }

  return result;
}

// ---------------------------------------------------------------------------
// 6. State-graph dead-end healing guard & recipe warm-start recovery hints
//    (duck-typed: zero circular imports on state-graph.mjs or recipe-store.mjs)
// ---------------------------------------------------------------------------

function interpretDeadEndResult(raw) {
  if (typeof raw === 'boolean') return raw;
  if (raw && typeof raw === 'object') {
    if (typeof raw.deadEnd === 'boolean') return raw.deadEnd;
    if (typeof raw.isDeadEnd === 'boolean') return raw.isDeadEnd;
    if (typeof raw.blocked === 'boolean') return raw.blocked;
    return false;
  }
  return false;
}

/**
 * Check whether healing retry should be aborted because the (stateSig, actionSig)
 * transition is already recorded as a proven dead-end in a duck-typed stateGraph.
 *
 * Supports:
 *   - direct 2-arg duck-typed graphs (`stateGraph.isDeadEnd(stateSig, actionSig)` returning
 *     a boolean or `{ deadEnd: boolean }` forward-guard object),
 *   - `StateGraph.isDeadEnd(sessionId, stateIdOrQuery)`, and
 *   - structured `{ sessionId, stateSig? | stateId? | fromStateId? | fingerprint? }` + `actionSig`.
 *
 * Fails safe to `false` when `stateGraph` is omitted, lacks `isDeadEnd`, or throws.
 */
export function shouldAbortHealingRetry(stateGraph, stateSig, actionSig) {
  if (!stateGraph || typeof stateGraph.isDeadEnd !== 'function') {
    return false;
  }
  try {
    if (
      stateSig &&
      typeof stateSig === 'object' &&
      !Array.isArray(stateSig) &&
      typeof stateSig.sessionId === 'string' &&
      stateSig.sessionId.trim()
    ) {
      const sid = stateSig.sessionId.trim();
      if (stateSig.stateSig !== undefined) {
        return interpretDeadEndResult(stateGraph.isDeadEnd(sid, stateSig.stateSig, actionSig));
      }
      const actionObj =
        actionSig && typeof actionSig === 'object' && !Array.isArray(actionSig)
          ? actionSig
          : typeof actionSig === 'string' && actionSig.trim()
            ? { action: actionSig.trim() }
            : {};
      const query = {
        ...(stateSig.stateId ? { stateId: stateSig.stateId } : {}),
        ...(stateSig.fromStateId ? { fromStateId: stateSig.fromStateId } : {}),
        ...(stateSig.fingerprint ? { fingerprint: stateSig.fingerprint } : {}),
        ...actionObj
      };
      if (Object.keys(query).length > 0) {
        return interpretDeadEndResult(stateGraph.isDeadEnd(sid, query));
      }
    }
    return interpretDeadEndResult(stateGraph.isDeadEnd(stateSig, actionSig));
  } catch {
    return false;
  }
}

const RECIPE_MANUAL_HANDOFF_REASONS = new Set([
  'CAPTCHA_CHALLENGE',
  'RATE_LIMITED_OR_BLOCKED',
  'RECIPE_ORIGIN_MISMATCH',
  'RECIPE_PATH_MISMATCH',
  'RECIPE_UNSUPPORTED_BACKEND',
  'RECIPE_RISK_MISMATCH',
  'WORKFLOW_HANDOFF_REQUIRED',
  'LOGIN_REQUIRED'
]);

const RECIPE_REREAD_REASONS = new Set([
  'RECIPE_DOCUMENT_CHANGED',
  'RECIPE_TAB_CLOSED',
  'RECIPE_NAVIGATE_FAILED'
]);

const RECIPE_SELECTOR_DRIFT_REASONS = new Set([
  'RECIPE_WAIT_TIMEOUT',
  'RECIPE_EXTRACT_EMPTY',
  'RECIPE_EXTRACT_FAILED',
  'RECIPE_SUCCESS_EVIDENCE_FAILED',
  'RECIPE_SELECTOR_NOT_FOUND',
  'RECIPE_TARGET_NOT_FOUND'
]);

function sanitizeRecoveryToken(raw, maxLen = 120) {
  const cleaned = stripInvisibleForRiskCheck(raw);
  if (!cleaned) return '';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function isSafeRecoverySelector(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  return Boolean(trimmed && trimmed.length <= 300 && !CONTROL_CHAR_RE.test(trimmed));
}

/**
 * Build a zero-plaintext warm-start recovery hint from a failed declarative site
 * recipe run so self-healing or the agent can continue from completed progress and
 * try fallback selectors instead of restarting or looping blindly.
 *
 * Strictly preserves the read-only self-healing invariant: `canAutoHeal` is `true`
 * ONLY for verified read-only selector/extraction drift without manual barriers,
 * origin/path drift, or anti-bot/auth blocks.
 */
export function buildWarmStartRecoveryHint(recipeFailure) {
  if (!recipeFailure || typeof recipeFailure !== 'object' || Array.isArray(recipeFailure)) {
    return null;
  }
  if (recipeFailure.ok === true) {
    return null;
  }

  const site = sanitizeRecoveryToken(recipeFailure.site ?? recipeFailure.handoff?.site ?? '', 80);
  const command = sanitizeRecoveryToken(recipeFailure.command ?? recipeFailure.handoff?.command ?? '', 80);
  const rawReason = String(
    recipeFailure.reason ??
    recipeFailure.code ??
    recipeFailure.handoff?.reason ??
    recipeFailure.v7?.reason ??
    'RECIPE_STEP_FAILED'
  ).trim();
  const reason = sanitizeRecoveryToken(rawReason, 80).toUpperCase() || 'RECIPE_STEP_FAILED';
  const readOnly = recipeFailure.readOnly === true;

  const rawSteps = Array.isArray(recipeFailure.steps) ? recipeFailure.steps : [];
  const completedSteps = rawSteps.filter((st) => st && typeof st === 'object' && st.ok === true).length;
  const failedStepNum = Number.isInteger(recipeFailure.step) && recipeFailure.step > 0
    ? recipeFailure.step
    : Number.isInteger(recipeFailure.stepIndex) && recipeFailure.stepIndex >= 0
      ? recipeFailure.stepIndex + 1
      : Number.isInteger(recipeFailure.handoff?.step) && recipeFailure.handoff.step > 0
        ? recipeFailure.handoff.step
        : completedSteps + 1;

  const failedStepObj =
    (recipeFailure.failedStep && typeof recipeFailure.failedStep === 'object' ? recipeFailure.failedStep : null) ||
    rawSteps.find((st) => st && typeof st === 'object' && st.ok === false) ||
    null;

  const primarySelector = isSafeRecoverySelector(recipeFailure.selector ?? failedStepObj?.selector ?? '')
    ? String(recipeFailure.selector ?? failedStepObj?.selector).trim()
    : '';

  const bundleEntries = [
    ...(Array.isArray(recipeFailure.selectorBundle?.entries) ? recipeFailure.selectorBundle.entries : []),
    ...(Array.isArray(failedStepObj?.selectorBundle?.entries) ? failedStepObj.selectorBundle.entries : [])
  ];
  const bundleHints = extractHintsFromSelectorBundleEntries(bundleEntries);

  const rawFallbackCandidates = [
    ...(Array.isArray(recipeFailure.fallbackSelectors) ? recipeFailure.fallbackSelectors : []),
    ...(Array.isArray(failedStepObj?.fallbackSelectors) ? failedStepObj.fallbackSelectors : []),
    ...bundleHints.fallbackSelectors,
    ...(isSafeRecoverySelector(recipeFailure.failedEvidence?.selector) ? [recipeFailure.failedEvidence.selector] : [])
  ];
  const fallbackSelectors = [];
  const seenSelectors = new Set(primarySelector ? [primarySelector] : []);
  for (const cand of rawFallbackCandidates) {
    if (!isSafeRecoverySelector(cand)) continue;
    const trimmed = cand.trim();
    if (seenSelectors.has(trimmed)) continue;
    seenSelectors.add(trimmed);
    fallbackSelectors.push(trimmed);
    if (fallbackSelectors.length >= 6) break;
  }

  const hasHandoff = Boolean(recipeFailure.handoff && typeof recipeFailure.handoff === 'object');
  let recoveryMode = 'explore_from_current_state';
  let suggestedAction = 'continue_from_last_completed_step';

  if (hasHandoff || !readOnly || RECIPE_MANUAL_HANDOFF_REASONS.has(reason)) {
    recoveryMode = 'manual_handoff';
    suggestedAction =
      reason === 'RECIPE_UNSUPPORTED_BACKEND'
        ? 'run_recipe_in_chromium_cdp_tab'
        : 'handoff_or_reverify_scope';
  } else if (RECIPE_REREAD_REASONS.has(reason)) {
    recoveryMode = 'reread_and_continue';
    suggestedAction = 'reobserve_current_page';
  } else if (RECIPE_SELECTOR_DRIFT_REASONS.has(reason) || fallbackSelectors.length > 0) {
    recoveryMode = 'selector_fallback_then_explore';
    suggestedAction = fallbackSelectors.length > 0 ? 'try_fallback_selectors' : 'ax_locate_then_explore';
  }

  const canAutoHeal = readOnly && !hasHandoff && recoveryMode === 'selector_fallback_then_explore';
  const recipeLabel = [site, command].filter(Boolean).join(':') || 'recipe';
  const safeTextHint = sanitizeRecoveryToken(bundleHints.textHint || recipeFailure.textHint || failedStepObj?.textHint || '', 80);
  const safeRole = sanitizeRecoveryToken(bundleHints.role || recipeFailure.role || failedStepObj?.role || '', 40).toLowerCase();

  let hint;
  if (recoveryMode === 'manual_handoff') {
    hint = `Recipe ${recipeLabel} stopped at step ${failedStepNum} (${reason}); do not auto-heal—verify page scope/backend or hand off to user.`;
  } else if (recoveryMode === 'reread_and_continue') {
    hint = `Recipe ${recipeLabel} completed ${completedSteps} step(s) before ${reason} at step ${failedStepNum}; re-observe the current page and continue from step ${failedStepNum}.`;
  } else if (fallbackSelectors.length > 0) {
    hint = `Recipe ${recipeLabel} completed ${completedSteps} step(s) before ${reason} at step ${failedStepNum}; try ${fallbackSelectors.length} warm-start fallback selector(s) before falling back to live page inspection.`;
  } else {
    hint = `Recipe ${recipeLabel} completed ${completedSteps} step(s) before ${reason} at step ${failedStepNum}; continue warm-start inspection from the current page state instead of restarting.`;
  }

  return {
    source: 'recipe_warm_start',
    ...(site ? { site } : {}),
    ...(command ? { command } : {}),
    reason,
    readOnly,
    failedStep: failedStepNum,
    completedSteps,
    recoveryMode,
    canAutoHeal,
    suggestedAction,
    ...(primarySelector ? { failedSelector: primarySelector } : {}),
    fallbackSelectors,
    ...(safeTextHint ? { textHint: safeTextHint } : {}),
    ...(safeRole ? { role: safeRole } : {}),
    hint
  };
}
