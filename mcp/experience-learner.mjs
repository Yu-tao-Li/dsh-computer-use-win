// Self-learning on the DSH side (自我学习). The tool server knows apps and
// calls (mcp/server.mjs); DSH knows turns. When a turn that used the computer
// ends, the notes it was shown are credited or debited by how it ended, and in
// automatic mode its record is kept. When a review is due, the next turn end
// asks that session's own model, once, to merge the records into notes: the
// same kind of small side request as the overlay summary
// (mcp/progress-summary.mjs), so no DSH scheduler is involved.
import { randomUUID } from 'node:crypto';
import * as learning from './experience.mjs';
import { overlayLocale, systemLocale } from './overlay-strings.mjs';

function isDesktopTool(name = '') {
  return /^(?:mcp__wincu__)?windows_computer_use_(?!health$|tools$)[a-z_]+$/.test(name);
}

function isTrustedRequestHeaders(request) {
  const headers = request?.headers ?? {};
  const host = headers.host;
  if (host !== undefined && !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(String(host))) return false;
  if (headers['sec-fetch-site'] === 'cross-site') return false;
  if (headers['x-wcu-request'] !== '1') return false;
  const origin = headers.origin;
  if (origin === undefined) return true;
  if (host === undefined) return false;
  try {
    const page = new URL(origin);
    return ['http:', 'https:'].includes(page.protocol) && page.host === new URL(page.protocol + '//' + host).host;
  } catch {
    return false;
  }
}

let cachedTestCasesMod = null;
let loadingTestCasesMod = null;
async function loadTestCasesMod() {
  if (cachedTestCasesMod) return cachedTestCasesMod;
  if (!loadingTestCasesMod) {
    loadingTestCasesMod = import('./test-cases.mjs')
      .then((mod) => {
        cachedTestCasesMod = mod;
        return mod;
      })
      .finally(() => {
        loadingTestCasesMod = null;
      });
  }
  return loadingTestCasesMod;
}

let cachedLearnedIndexMod = null;
let loadingLearnedIndexMod = null;
async function syncLearnedIndexLazy(env = process.env) {
  if (!cachedLearnedIndexMod) {
    if (!loadingLearnedIndexMod) {
      loadingLearnedIndexMod = import('./learned-index.mjs')
        .then((mod) => {
          cachedLearnedIndexMod = mod;
          return mod;
        })
        .finally(() => {
          loadingLearnedIndexMod = null;
        });
    }
    await loadingLearnedIndexMod;
  }
  return cachedLearnedIndexMod.syncLearnedIndex(env);
}

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;

export function isTrustedLocalExperienceRequest(request, { trustTransport = false } = {}) {
  if (!isTrustedRequestHeaders(request)) return false;
  const headers = request?.headers ?? {};
  const host = String(headers.host ?? '').trim();
  if (!host || !LOOPBACK_HOST_RE.test(host)) return false;
  if (headers['x-forwarded-for'] !== undefined || headers.forwarded !== undefined) return false;
  const remote = request?.socket?.remoteAddress ?? request?.connection?.remoteAddress;
  if (remote === undefined) return Boolean(trustTransport);
  return LOOPBACK_ADDRS.has(String(remote));
}

function exactKeys(obj, allowed) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  return Object.keys(obj).every((key) => allowed.includes(key));
}

export const EXPERIENCE_ROUTE = '/dsh-computer-use-win/api/experience';
export const REVIEW_TIMEOUT_MS = 120000;
export const REVIEW_MAX_TOKENS = 1500;
// A failed review is not retried at every turn end.
export const REVIEW_RETRY_MS = 3600 * 1000;

const routeOf = (session) => {
  try {
    const config = session?.requestHeader?.()?.config;
    return config?.provider && config?.model ? { provider: config.provider, model: config.model } : null;
  } catch {
    return null;
  }
};

// One request on the session's own route, without tools, screenshots, user
// prompts or the conversation: only the records and the current notes.
export async function reviewWithModel(ctx, route, input, signal, locale = 'zh', { canProceed } = {}) {
  const ensureAllowed = () => {
    signal.throwIfAborted();
    if (typeof canProceed === 'function' && !canProceed()) throw Error('The review was cancelled');
  };
  ensureAllowed();
  const llm = typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm;
  if (!llm?.prepareCall || !route?.provider || !route?.model) throw Error('The review model is unavailable');
  const call = await llm.prepareCall(
    { provider: route.provider, model: route.model, maxTokens: REVIEW_MAX_TOKENS },
    signal,
    (controls, model) => {
      const effort = model.reasoning?.efforts?.[0]?.id;
      return { ...controls, ...(effort === undefined ? {} : { reasoningEffort: effort }) };
    }
  );
  ensureAllowed();
  const options = {
    ...call.config,
    ...(route.sessionId ? { sessionId: route.sessionId } : {}),
    purpose: 'computer-use-learning',
    signal,
    system: learning.reviewSystemPrompt(locale),
    messages: [
      // DSH v4 producer-owned source namespace (consistent with learned-index.mjs & dsh-plugin.mjs).
      { id: randomUUID(), role: 'user', source: { kind: 'plugin:windows-computer-use', form: 'learning-review' }, content: [{ type: 'text', text: input }] }
    ]
  };
  let text = '',
    finish;
  for await (const chunk of call.stream(options)) {
    ensureAllowed();
    if (chunk.type === 'text-delta') text = (text + String(chunk.text ?? '')).slice(0, 20000);
    if (chunk.type === 'finish') finish = chunk.reason?.kind;
  }
  ensureAllowed();
  if (!text.trim() || !['stop', 'max-tokens'].includes(finish)) throw Error('The review did not produce a usable answer');
  return text;
}

// Errors that reflect external/policy/user-control stops rather than invalid
// experience notes (must never increment failure streaks or debit note scores).
export const NON_EXPERIENCE_ERRORS = Object.freeze(
  new Set([
    'WCU_APPROVAL_REQUIRED',
    'WCU_POLICY_DENIED',
    'TOOL_DISABLED_IN_SETTINGS',
    'COMPUTER_USE_CANCELLED',
    'COMPUTER_USE_BUSY',
    'WORKFLOW_DISABLED',
    'WORKFLOW_MANUAL_BARRIER',
    'WCU_PRIVACY_CURTAIN_ACTIVE',
    'WCU_HANDOFF_PAUSED',
    'USER_CANCELLED',
    'APPROVAL_DENIED'
  ])
);

export function isNonExperienceError(errorOrCode) {
  if (!errorOrCode) return false;
  const raw = typeof errorOrCode === 'string'
    ? errorOrCode
    : String(errorOrCode?.code ?? errorOrCode?.message ?? errorOrCode ?? '');
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (NON_EXPERIENCE_ERRORS.has(trimmed)) return true;
  const code = learning.errorCode(trimmed);
  if (NON_EXPERIENCE_ERRORS.has(code)) return true;
  const match = /\b([A-Z][A-Z0-9_]{3,60})\b/.exec(trimmed);
  if (match && NON_EXPERIENCE_ERRORS.has(match[1])) return true;
  return false;
}

function extractToolErrorText(result) {
  if (!result || typeof result !== 'object') return '';
  if (typeof result.error === 'string' && result.error) return result.error;
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        return block.text.trim();
      }
    }
  }
  if (typeof result.text === 'string') return result.text;
  return '';
}

function appKeyMatches(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  return learning.canonicalDesktopAppKey(a) === learning.canonicalDesktopAppKey(b);
}

// Per-app credit/debit attribution: isolates App A's notes from a later failure
// on App B within the same turn, and excludes user-cancelled / approval-denied /
// policy-denied non-experience stops from unfairly penalizing healthy notes.
export function resolvePerAppOutcome(appKey, records, turnOutcome, appLastOk = null) {
  if (turnOutcome === 'stopped') return 'stopped';
  const canonKey = learning.canonicalDesktopAppKey(appKey);
  const calls = Array.isArray(records) ? records.filter((r) => r && r.kind === 'call') : [];
  const appCalls = calls.filter((r) => appKeyMatches(r.app, canonKey));
  if (appCalls.length > 0) {
    const last = appCalls.at(-1);
    if (last.ok === true) return 'done';
    if (isNonExperienceError(last.error)) {
      const hasRealAppFailure = appCalls.some((r) => r.ok !== true && !isNonExperienceError(r.error));
      return hasRealAppFailure ? 'failed' : 'stopped';
    }
    return 'failed';
  }
  if (appLastOk instanceof Map) {
    const direct = appLastOk.has(appKey) ? appLastOk.get(appKey) : (appLastOk.has(canonKey) ? appLastOk.get(canonKey) : undefined);
    if (direct !== undefined) {
      if (direct === 'stopped') return 'stopped';
      return direct === true ? 'done' : 'failed';
    }
  }
  if (calls.length > 0 && turnOutcome === 'failed') {
    const failingCalls = calls.filter((r) => r.ok !== true);
    if (failingCalls.length > 0 && failingCalls.every((r) => isNonExperienceError(r.error))) {
      return 'stopped';
    }
    // Other apps recorded failing calls in this turn while this app recorded none;
    // do not blame this app's notes for another app's failure.
    const anotherAppFailed = failingCalls.some((r) => r.app && !appKeyMatches(r.app, canonKey));
    if (anotherAppFailed) return 'done';
  }
  return turnOutcome;
}

// Fine-grained desktop/browser/mixed attribution extracted from tool results.
export function extractTurnStepAttribution(result, execArgs = null) {
  if (!result || typeof result !== 'object') return null;
  let data = null;
  const text = Array.isArray(result.content)
    ? result.content.find((b) => b?.type === 'text' && typeof b.text === 'string')?.text
    : typeof result.text === 'string'
      ? result.text
      : '';
  if (text && text[0] === '{') {
    try {
      data = JSON.parse(text);
    } catch {
      return null;
    }
  } else if (!Array.isArray(result.content) && typeof result.text !== 'string') {
    data = result;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;

  const url =
    data?.tab?.url ||
    data?.opened?.url ||
    data?.meta?.tab?.url ||
    data?.target?.browser?.origin ||
    data?.url;
  const site = typeof url === 'string' && url ? learning.appForUrl(url) : null;

  const observedWin = Array.isArray(data?.observedNewWindows) ? data.observedNewWindows[0] : null;
  const desktopAppEntry = Array.isArray(data?.target?.desktopApps) ? data.target.desktopApps[0] : null;
  const rawAppKey =
    data?.traceMeta?.appKey ||
    data?.window?.appKey ||
    data?.windowObservation?.appKey ||
    observedWin?.appKey ||
    desktopAppEntry?.appKey ||
    data?.appKey;
  const imagePath =
    data?.window?.application ||
    data?.windowObservation?.application ||
    observedWin?.application ||
    data?.application;
  const processName =
    data?.traceMeta?.processName ||
    data?.window?.processName ||
    data?.windowObservation?.processName ||
    observedWin?.processName ||
    desktopAppEntry?.processName ||
    data?.processName;
  const windowClass =
    data?.traceMeta?.windowClass ||
    data?.window?.windowClass ||
    data?.window?.className ||
    data?.windowObservation?.windowClass ||
    data?.windowObservation?.className ||
    observedWin?.windowClass ||
    observedWin?.className ||
    desktopAppEntry?.windowClass ||
    data?.windowClass;
  const windowTitle =
    data?.traceMeta?.windowTitleHint ||
    data?.window?.title ||
    data?.windowObservation?.title ||
    observedWin?.title ||
    data?.windowTitle;
  const uwpProcessName =
    data?.traceMeta?.uwpProcessName ||
    data?.window?.uwpProcessName ||
    data?.windowObservation?.uwpProcessName ||
    observedWin?.uwpProcessName ||
    data?.uwpProcessName;
  const rawVersion =
    data?.traceMeta?.appVersion ||
    data?.window?.appVersion ||
    data?.window?.productVersion ||
    data?.windowObservation?.appVersion ||
    data?.windowObservation?.productVersion ||
    observedWin?.appVersion ||
    observedWin?.productVersion ||
    data?.appVersion ||
    data?.productVersion;

  const hasDesktopHints = Boolean(
    imagePath ||
      processName ||
      uwpProcessName ||
      (typeof rawAppKey === 'string' && rawAppKey.startsWith('win:'))
  );
  const desktop = hasDesktopHints
    ? learning.resolveDesktopAppKey({
        imagePath,
        processName,
        windowClass,
        windowTitle,
        uwpProcessName,
        appKey: typeof rawAppKey === 'string' && rawAppKey.startsWith('win:') ? rawAppKey : undefined
      })
    : null;

  const appVersion = learning.normalizeAppMajorMinor(rawVersion);
  const explicitMixed =
    data?.capability === 'mixed' ||
    data?.kind === 'mixed_workflow' ||
    data?.kind === 'mixed_workflow_draft' ||
    data?.target?.kind === 'mixed' ||
    execArgs?.capability === 'mixed';

  if (site && desktop) {
    const useDesktop = !desktop.isCommonDialog && !desktop.isShellChrome;
    return {
      appKey: useDesktop ? desktop.key : site.key,
      desktopAppKey: useDesktop ? desktop.key : null,
      browserAppKey: site.key,
      parentAppKey: useDesktop ? desktop.parentKey ?? null : null,
      label: useDesktop ? desktop.label : site.label,
      surface: 'mixed',
      capability: 'mixed',
      appVersion,
      isCommonDialog: desktop.isCommonDialog === true,
      isShellChrome: desktop.isShellChrome === true
    };
  }
  if (site) {
    return {
      appKey: site.key,
      browserAppKey: site.key,
      desktopAppKey: null,
      parentAppKey: null,
      label: site.label,
      surface: explicitMixed ? 'mixed' : 'browser',
      capability: explicitMixed ? 'mixed' : 'browser',
      appVersion: null,
      isCommonDialog: false,
      isShellChrome: false
    };
  }
  if (desktop) {
    return {
      appKey: desktop.key,
      desktopAppKey: desktop.key,
      browserAppKey: null,
      parentAppKey: desktop.parentKey ?? null,
      label: desktop.label,
      surface: explicitMixed ? 'mixed' : 'desktop',
      capability: explicitMixed ? 'mixed' : 'desktop',
      appVersion,
      isCommonDialog: desktop.isCommonDialog === true,
      isShellChrome: desktop.isShellChrome === true,
      ...(desktop.subApp ? { subApp: desktop.subApp } : {}),
      ...(desktop.uwpHosted ? { uwpHosted: true } : {})
    };
  }
  if (explicitMixed) {
    return {
      appKey: null,
      desktopAppKey: null,
      browserAppKey: null,
      parentAppKey: null,
      label: '',
      surface: 'mixed',
      capability: 'mixed',
      appVersion,
      isCommonDialog: false,
      isShellChrome: false
    };
  }
  return null;
}

export function extractAppKeyFromToolResult(result) {
  const attr = extractTurnStepAttribution(result);
  if (!attr || !attr.appKey) return null;
  if (attr.isCommonDialog || attr.isShellChrome) return null;
  return attr.appKey;
}

// Strict zero-plaintext sanitization & fine-grained desktop attribution for
// incoming channel records before they enter memory or traces.jsonl.
export function sanitizeExperienceRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const kind = record.kind;
  if (kind !== 'shown' && kind !== 'call') return null;

  let resolvedDesktop = null;
  const hasDesktopMeta = Boolean(
    record.imagePath ||
      record.processName ||
      record.windowClass ||
      record.windowTitle ||
      record.uwpProcessName
  );
  if (hasDesktopMeta || (typeof record.app === 'string' && record.app.startsWith('win:'))) {
    resolvedDesktop = learning.resolveDesktopAppKey({
      imagePath: record.imagePath,
      processName: record.processName,
      windowClass: record.windowClass,
      windowTitle: record.windowTitle,
      uwpProcessName: record.uwpProcessName,
      appKey: typeof record.app === 'string' && record.app.startsWith('win:') ? record.app : undefined
    });
  }
  // Drop common file dialogs (#32770) and taskbar/desktop shell chrome so they
  // never pollute host-application experience notes or traces.
  if (resolvedDesktop?.isCommonDialog || resolvedDesktop?.isShellChrome) return null;

  let app = typeof record.app === 'string' ? record.app : '';
  if (resolvedDesktop?.key && (!app || app.startsWith('win:'))) {
    app = resolvedDesktop.key;
  } else if (!app && typeof record.url === 'string') {
    app = learning.appForUrl(record.url)?.key ?? '';
  }

  if (kind === 'shown') {
    if (!app || !Array.isArray(record.ids)) return null;
    const ids = record.ids.filter((id) => typeof id === 'string' && id.length > 0);
    if (!ids.length) return null;
    return {
      kind: 'shown',
      ...(typeof record.id === 'string' && record.id ? { id: record.id } : {}),
      ...(Number.isFinite(record.at) ? { at: record.at } : {}),
      ...(typeof record.turn === 'string' && record.turn ? { turn: record.turn } : {}),
      app,
      ids
    };
  }

  const sensitive = record.sensitive === true || record.isPassword === true;
  const out = {
    kind: 'call',
    ...(typeof record.id === 'string' && record.id ? { id: record.id } : {}),
    ...(Number.isFinite(record.at) ? { at: record.at } : {}),
    ...(typeof record.turn === 'string' && record.turn ? { turn: record.turn } : {}),
    ...(app ? { app } : {}),
    tool: learning.cleanNote(learning.redactSensitiveData(String(record.tool ?? ''))).slice(0, 40),
    ok: record.ok === true
  };

  if (resolvedDesktop?.label && (!record.label || learning.containsSensitiveSecret(String(record.label)))) {
    out.label = resolvedDesktop.label.slice(0, 120);
  } else if (typeof record.label === 'string' && record.label) {
    const safeLabel = learning.cleanNote(learning.redactSensitiveData(record.label)).slice(0, 120);
    if (safeLabel) out.label = safeLabel;
  } else if (resolvedDesktop?.label) {
    out.label = resolvedDesktop.label.slice(0, 120);
  }

  if (!sensitive && typeof record.control === 'string' && record.control) {
    const safeControl = learning.cleanNote(learning.redactSensitiveData(record.control)).slice(0, 90);
    if (safeControl) out.control = safeControl;
  } else if (sensitive && typeof record.controlType === 'string' && record.controlType) {
    const safeType = learning.cleanNote(learning.redactSensitiveData(record.controlType)).slice(0, 40);
    if (safeType) out.control = safeType;
  }

  if (typeof record.method === 'string' && record.method) {
    const safeMethod = learning.cleanNote(learning.redactSensitiveData(record.method)).slice(0, 40);
    if (safeMethod) out.method = safeMethod;
  }

  if (typeof record.error === 'string' && record.error) {
    const rawErr = record.error.trim();
    out.error = /^[A-Z][A-Z0-9_]{2,60}$/.test(rawErr)
      ? rawErr
      : learning.cleanNote(learning.redactSensitiveData(rawErr)).slice(0, 60);
  }

  if (record.found !== undefined) out.found = record.found;

  // Allow ONLY safe navigation/semantic shortcut keys; strip single printable
  // characters, Shift+<char>, Ctrl+V, and any keystroke sequence.
  if (!sensitive && typeof record.key === 'string') {
    const safeKey = learning.canonicalSafeDesktopKey(record.key);
    if (safeKey) out.key = safeKey;
  }

  if (record.surface === 'desktop' || record.surface === 'browser' || record.surface === 'mixed') {
    out.surface = record.surface;
  } else if (app.startsWith('win:')) {
    out.surface = 'desktop';
  } else if (app.startsWith('web:')) {
    out.surface = 'browser';
  }

  if (record.capability === 'desktop' || record.capability === 'browser' || record.capability === 'mixed') {
    out.capability = record.capability;
  }

  const mm = learning.normalizeAppMajorMinor(record.appVersion ?? record.productVersion);
  if (mm) out.appVersion = mm;

  return out;
}

export function inferTurnCapability({ records = [], desktopApps = null, browserApps = null, workflowKind = '' } = {}) {
  if (workflowKind === 'mixed_workflow' || workflowKind === 'mixed_workflow_draft') return 'mixed';
  const apps = [];
  if (desktopApps) {
    for (const k of desktopApps) apps.push(k);
  }
  if (browserApps) {
    for (const k of browserApps) apps.push(k);
  }
  for (const r of Array.isArray(records) ? records : []) {
    if (r?.app) apps.push(r.app);
  }
  const inferred = learning.inferTraceCapability(records, apps);
  if (inferred) return inferred;
  if (workflowKind === 'desktop_workflow' || workflowKind === 'desktop_workflow_draft') return 'desktop';
  if (workflowKind === 'browser_workflow' || workflowKind === 'browser_workflow_draft') return 'browser';
  return null;
}

// ---------------------------------------------------------------------------
// M8 Zero-LLM Deterministic Error-Recovery Pair Extraction.
// Scans trace entries (either flat step arrays or buildTrace() objects) for
// verified `error(errorCode) -> nextStepSucceeded` pairs within the same app
// scope and constructs firewall-sanitized recovery hints (<= 180 chars)
// without any LLM call.

const SAFE_RECOVERY_TOOL_RE = /^[a-z][a-z0-9_-]{1,39}$/i;
const SAFE_RECOVERY_METHOD_RE = /^[a-z][a-z0-9_.-]{0,31}$/i;
const SAFE_RECOVERY_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

function resolveRecoveryStepAppKey(step, fallbackAppKey = '') {
  const candidates = [step?.app, step?.appKey, fallbackAppKey];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/^https?:\/\//i.test(trimmed)) {
      const site = learning.appForUrl(trimmed);
      if (site?.key) return site.key;
      continue;
    }
    if (/^(?:win|web):[^\x00-\x1f\x7f]{1,200}$/u.test(trimmed)) {
      return learning.canonicalDesktopAppKey(trimmed);
    }
  }
  if (step?.imagePath || step?.processName || step?.uwpProcessName) {
    const resolved = learning.resolveDesktopAppKey({
      imagePath: step.imagePath,
      processName: step.processName,
      windowClass: step.windowClass,
      windowTitle: step.windowTitle,
      uwpProcessName: step.uwpProcessName
    });
    if (resolved && !resolved.isCommonDialog && !resolved.isShellChrome && resolved.key) {
      return resolved.key;
    }
  }
  return '';
}

function sameRecoveryAppScope(a, b) {
  if (!a || !b) return false;
  const ca = learning.canonicalDesktopAppKey(a);
  const cb = learning.canonicalDesktopAppKey(b);
  if (ca === cb) return true;
  const pa = learning.parentAppKeyOf(ca);
  const pb = learning.parentAppKeyOf(cb);
  return Boolean((pa && pa === cb) || (pb && pb === ca));
}

function normalizeRecoveryStep(raw, fallbackAppKey = '', seqTainted = false) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.kind === 'shown') return null;
  const rawTool = String(raw.tool ?? raw.action ?? '')
    .trim()
    .replace(/^(?:mcp__wincu__)?windows_computer_use_/i, '');
  if (!rawTool || rawTool === '…' || !SAFE_RECOVERY_TOOL_RE.test(rawTool)) return null;
  const tool = rawTool.toLowerCase();

  const sensitive = raw.sensitive === true || raw.isPassword === true;
  const tainted = seqTainted === true || raw.tainted === true;

  const rawErrSource = raw.errorCode ?? raw.error ?? '';
  const rawErrHead =
    typeof rawErrSource === 'string' ? rawErrSource.replace(/^Error:\s*/i, '').split(':')[0].trim() : '';
  const errCode =
    rawErrHead && SAFE_RECOVERY_ERROR_CODE_RE.test(rawErrHead) && !isNonExperienceError(rawErrHead)
      ? rawErrHead
      : '';

  const ok =
    raw.ok === true
      ? true
      : raw.ok === false || raw.success === false || raw.isError === true
        ? false
        : raw.success === true || raw.isError === false
          ? !rawErrHead
          : false;

  const appKey = resolveRecoveryStepAppKey(raw, fallbackAppKey);
  const safeKey = !sensitive && typeof raw.key === 'string' ? learning.canonicalSafeDesktopKey(raw.key) : null;
  const rawMethod = typeof raw.method === 'string' ? raw.method.trim() : '';
  const safeMethod = rawMethod && SAFE_RECOVERY_METHOD_RE.test(rawMethod) ? rawMethod : null;

  return { tool, ok, errCode, appKey, sensitive, tainted, safeKey, safeMethod };
}

function buildDeterministicRecoveryHint({ errorCode, failedTool, recoveryTool, recoveryKey, recoveryMethod, failedMethod, retriedAndSucceeded }) {
  if (recoveryTool === 'keypress') {
    if (!recoveryKey) return '';
    return retriedAndSucceeded
      ? `After ${errorCode} on ${failedTool}, press ${recoveryKey} then retry ${failedTool}.`
      : `After ${errorCode} on ${failedTool}, press ${recoveryKey} to recover.`;
  }
  if (recoveryTool === failedTool) {
    if (recoveryMethod && recoveryMethod !== failedMethod) {
      return `After ${errorCode} on ${failedTool}, retry ${failedTool} via ${recoveryMethod}.`;
    }
    return `After ${errorCode} on ${failedTool}, retry ${failedTool} after UI settles.`;
  }
  const actionPhrase = recoveryMethod ? `${recoveryTool} via ${recoveryMethod}` : recoveryTool;
  return retriedAndSucceeded
    ? `After ${errorCode} on ${failedTool}, use ${actionPhrase} then retry ${failedTool}.`
    : `After ${errorCode} on ${failedTool}, use ${actionPhrase} to recover.`;
}

function normalizeTraceSequences(traceEntries) {
  if (!traceEntries) return [];
  const items = Array.isArray(traceEntries) ? traceEntries : [traceEntries];
  const sequences = [];
  let flatBuffer = [];
  const flushFlat = () => {
    if (flatBuffer.length) {
      sequences.push({ steps: flatBuffer, fallbackAppKey: '', labels: {}, tainted: false });
      flatBuffer = [];
    }
  };
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    if (Array.isArray(item.steps)) {
      flushFlat();
      const apps = Array.isArray(item.apps) ? item.apps.filter((k) => typeof k === 'string' && k) : [];
      sequences.push({
        steps: item.steps,
        fallbackAppKey: apps.length === 1 ? apps[0] : '',
        labels: item.labels && typeof item.labels === 'object' ? item.labels : {},
        tainted: item.tainted === true
      });
    } else {
      flatBuffer.push(item);
    }
  }
  flushFlat();
  return sequences;
}

export function extractErrorRecoveryPairs(traceEntries) {
  const sequences = normalizeTraceSequences(traceEntries);
  if (!sequences.length) return [];

  const exactAgg = new Map();

  for (const seq of sequences) {
    const normalized = [];
    for (const rawStep of seq.steps) {
      const step = normalizeRecoveryStep(rawStep, seq.fallbackAppKey, seq.tainted);
      if (step) normalized.push(step);
    }
    for (let i = 0; i < normalized.length - 1; i++) {
      const curr = normalized[i];
      if (curr.ok || !curr.errCode || !curr.appKey || curr.tainted || curr.sensitive) continue;

      const next = normalized[i + 1];
      if (!next.ok || next.tainted || next.sensitive) continue;
      const nextAppKey = next.appKey || curr.appKey;
      if (!sameRecoveryAppScope(curr.appKey, nextAppKey)) continue;

      const retryCandidate = i + 2 < normalized.length ? normalized[i + 2] : null;
      const retriedAndSucceeded = Boolean(
        retryCandidate &&
          retryCandidate.ok &&
          !retryCandidate.tainted &&
          !retryCandidate.sensitive &&
          next.tool !== curr.tool &&
          retryCandidate.tool === curr.tool &&
          sameRecoveryAppScope(curr.appKey, retryCandidate.appKey || curr.appKey)
      );

      const candidateHint = buildDeterministicRecoveryHint({
        errorCode: curr.errCode,
        failedTool: curr.tool,
        recoveryTool: next.tool,
        recoveryKey: next.safeKey,
        recoveryMethod: next.safeMethod,
        failedMethod: curr.safeMethod,
        retriedAndSucceeded
      });
      if (!candidateHint) continue;

      const sanitized = learning.sanitizePersistentMemoryNote(candidateHint, {
        appKey: curr.appKey,
        provenance: 'auto'
      });
      if (!sanitized.ok) continue;

      const bounded =
        sanitized.text.length <= learning.RECOVERY_NOTE_MAX_CHARS
          ? sanitized.text
          : `${[...sanitized.text].slice(0, learning.RECOVERY_NOTE_MAX_CHARS - 1).join('')}…`;

      const dedupKey = `${curr.appKey}\x1f${curr.errCode}\x1f${bounded}`;
      const existing = exactAgg.get(dedupKey);
      if (existing) {
        existing.verifiedCount++;
        if (retriedAndSucceeded) existing.retriedAndSucceeded = true;
      } else {
        exactAgg.set(dedupKey, {
          appKey: curr.appKey,
          label: seq.labels?.[curr.appKey] || curr.appKey.slice(4),
          errorCode: curr.errCode,
          failedTool: curr.tool,
          recoveryTool: next.tool,
          ...(next.safeKey ? { recoveryKey: next.safeKey } : {}),
          ...(next.safeMethod ? { recoveryMethod: next.safeMethod } : {}),
          retriedAndSucceeded,
          text: bounded,
          hint: bounded,
          kind: 'do',
          source: 'auto',
          provenance: 'auto',
          verifiedCount: 1
        });
      }
    }
  }

  // Keep the strongest deterministic recovery hint per (appKey, errorCode).
  const bestByKey = new Map();
  const specificityScore = (item) =>
    (item.retriedAndSucceeded ? 4 : 0) +
    (item.recoveryTool !== item.failedTool ? 2 : 0) +
    (item.recoveryKey ? 2 : 0) +
    (item.recoveryMethod ? 1 : 0);

  for (const item of exactAgg.values()) {
    const bucketKey = `${item.appKey}\x1f${item.errorCode}`;
    const prev = bestByKey.get(bucketKey);
    if (
      !prev ||
      item.verifiedCount > prev.verifiedCount ||
      (item.verifiedCount === prev.verifiedCount && specificityScore(item) > specificityScore(prev))
    ) {
      bestByKey.set(bucketKey, item);
    }
  }

  return [...bestByKey.values()];
}

export async function storeErrorRecoveryPairs(traceEntries, { env = process.env, labels = {} } = {}) {
  const pairs = extractErrorRecoveryPairs(traceEntries);
  if (!pairs.length) return { extracted: 0, stored: 0, pairs: [], saved: [] };
  const saved = [];
  for (const pair of pairs) {
    const label = labels?.[pair.appKey] || pair.label || pair.appKey.slice(4);
    const app = {
      key: pair.appKey,
      label,
      kind: pair.appKey.startsWith('web:') ? 'site' : 'window'
    };
    try {
      const res = await learning.saveNote(
        app,
        {
          text: pair.text,
          kind: 'do',
          source: 'auto',
          provenance: 'auto',
          errorCode: pair.errorCode
        },
        env
      );
      if (res?.note && !res.skippedUserOwned) {
        saved.push({ appKey: pair.appKey, errorCode: pair.errorCode, note: res.note, existed: Boolean(res.existed) });
      }
    } catch {
      // Fail-isolated per app (e.g. EXPERIENCE_FULL or busy lock); never breaks callers.
    }
  }
  return { extracted: pairs.length, stored: saved.length, pairs, saved };
}

// Zero-pollution silent suppression for pure code discussion, concept Q&A,
// translation/writing, and casual chitchat turns.
const EXPLICIT_LEARNING_INTENT_RE =
  /(?:学一下|记一下|记住(?:这次|刚才|刚刚|这个)?(?:的)?(?:做法|流程|步骤|操作|经验)|保存(?:这个|这次|刚才)?(?:的)?(?:做法|流程|步骤|工作流|经验)|总结(?:刚才|这次|刚刚)(?:的)?(?:做法|步骤|操作|经验)|learn\s+(?:this|from\s+this|what\s+we\s+did)|remember\s+(?:how\s+we\s+did|this\s+(?:workflow|flow|procedure|method|way)|what\s+we\s+just\s+did)|save\s+this\s+(?:workflow|flow|procedure|method|note))/i;
const LEARNING_NON_INTENT_RE =
  /(?:不要|别|不用|不必|不需要|如果|假如|假设|意思是|什么意思|是什么|\b(?:do\s+not|don['’]?t|never|if|whether|what\s+does|explain)\b|[？?]\s*$)/i;

const EXPLICIT_GUI_AUTOMATION_RE =
  /(?:帮我在(?:电脑|桌面|浏览器|微信|企微|飞书|钉钉|excel|wps|记事本|资源管理器|chrome|edge)里?(?:打开|点击|操作|导出|下载|发消息|发送|填写|登录|保存)|打开(?:微信|企微|企业微信|飞书|钉钉|excel|wps|记事本|计算器|资源管理器|浏览器|chrome|edge|vs\s*code)并?(?:帮我|给我|去|然后|再|点击|输入|导出|下载|发送|查找|打开|保存|核对)|按上次(?:的)?(?:流程|办法|做法)|照旧|把.*?(?:导出|下载).*?(?:用|在)(?:excel|wps|记事本)打开|\b(?:open|launch|click|switch\s+to|focus)\s+(?:excel|wps|wechat|notepad|chrome|edge|explorer|calculator|the\s+browser|the\s+window)\b.*\b(?:click|type|export|download|save|send|fill|submit|tab|button)\b|\b(?:in\s+the\s+browser|on\s+my\s+desktop)\b.*\b(?:click|download|export|fill|submit)\b)/i;

const FENCED_CODE_RE = /```[\s\S]*?```/;
const MULTILINE_CODE_RE =
  /(?:^|\n)\s*(?:function\s+[a-zA-Z_$][\w$]*\s*\(|const\s+[a-zA-Z_$][\w$]*\s*=|let\s+[a-zA-Z_$][\w$]*\s*=|import\s+.+\s+from\s+['"]|def\s+[a-zA-Z_]\w*\s*\(|class\s+[A-Za-z_]\w*\s*(?:\(|:|extends|\{)|SELECT\s+.+\s+FROM\s+|#include\s*<)/m;
const CODE_REQUEST_RE =
  /(?:(?:帮我|请)?(?:写|实现|生成|重构|优化|解释|调试|修复|改写|看看)(?:一段|一个|个|份|下|一下)?[\u4e00-\u9fa5a-z0-9+#.\s-]{0,24}(?:代码|函数|算法|脚本|正则|正则表达式|sql|类|接口|组件|单元测试|快排|快速排序|排序|链表|二叉树|爬虫|程序|bug|报错)|\b(?:write|implement|refactor|debug|optimize|fix|explain|review)\s+(?:a|an|the|this|my)?\s*(?:[a-z0-9+#.-]+\s+){0,4}(?:code|function|method|class|script|algorithm|regex|query|sql|snippet|component|quicksort|binary\s+search|bug|error)\b)/i;
const CONCEPT_QA_RE =
  /(?:什么是|啥是|区别是什么|有什么区别|原理是什么|工作原理|底层原理|怎么理解|为什么会|解释一下|介绍一下|科普一下|对比一下|时间复杂度|空间复杂度|优缺点是什么|\b(?:what\s+is|what\s+are|explain\s+(?:how|why|what|the)|difference\s+between|how\s+does\s+[\w\s-]{1,40}\s+work|pros\s+and\s+cons|time\s+complexity|big[\s-]o)\b)/i;
const CASUAL_OR_WRITING_RE =
  /(?:写一首|写一篇|作一首|讲个笑话|讲一个笑话|翻译成|帮我翻译|润色一下|总结一下这段|总结下面这段|^(?:你好|您好|早上好|下午好|晚上好|在吗|嗨|哈喽|谢谢|谢谢你|哈哈)[!！。.\s?？]*$|\b(?:translate\s+(?:this|the\s+following)|write\s+a\s+(?:poem|story|essay|haiku)|tell\s+me\s+a\s+joke|summarize\s+this\s+paragraph)\b|^(?:hi|hello|hey|good\s+morning|good\s+evening|thanks|thank\s+you|how\s+are\s+you)[!.\s?]*$)/i;

const READONLY_PROBE_TOOLS = new Set([
  'health',
  'tools',
  'list_windows',
  'wait',
  'screenshot',
  'snapshot',
  'accessibility_tree',
  'element_info'
]);

function hasExplicitLearningRequest(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  if (!EXPLICIT_LEARNING_INTENT_RE.test(text)) return false;
  return !LEARNING_NON_INTENT_RE.test(text);
}

export function isPureCodeOrConceptChatter(text, { hasExplicitActionIntent = false } = {}) {
  if (hasExplicitActionIntent) return false;
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (hasExplicitLearningRequest(trimmed)) return false;
  if (EXPLICIT_GUI_AUTOMATION_RE.test(trimmed)) return false;
  if (FENCED_CODE_RE.test(trimmed)) return true;
  if (MULTILINE_CODE_RE.test(trimmed)) return true;
  if (CODE_REQUEST_RE.test(trimmed)) return true;
  if (CONCEPT_QA_RE.test(trimmed)) return true;
  if (CASUAL_OR_WRITING_RE.test(trimmed)) return true;
  return false;
}

export function shouldSuppressLearningTurn({
  promptText = '',
  records = [],
  hasComputerUseCalls = false,
  learningIntent = false
} = {}) {
  const isExplicitLearn = Boolean(learningIntent) || hasExplicitLearningRequest(promptText);
  if (isExplicitLearn) return { suppress: false, reason: null };

  const callRecords = (Array.isArray(records) ? records : []).filter((r) => r && r.kind === 'call');
  const hasSubstantiveAction = callRecords.some(
    (r) => typeof r.tool === 'string' && r.tool && !READONLY_PROBE_TOOLS.has(r.tool.toLowerCase())
  );
  const chatter = isPureCodeOrConceptChatter(promptText);

  if (!hasComputerUseCalls && callRecords.length === 0) {
    return { suppress: true, reason: chatter ? 'pure_code_or_chatter' : 'no_computer_use' };
  }
  if (chatter && !hasSubstantiveAction) {
    return { suppress: true, reason: 'pure_code_or_chatter' };
  }
  return { suppress: false, reason: null };
}

function extractUserMessageText(event) {
  const msg = event?.data;
  if (!msg || typeof msg !== 'object') return '';
  if (msg.role !== 'user' || msg.source?.kind !== 'user') return '';
  if (!Array.isArray(msg.content)) return '';
  const parts = [];
  for (const block of msg.content) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text.trim());
    }
  }
  return parts.join('\n').slice(0, 1500);
}

export function installLearner(
  ctx,
  { getSettings = () => ({}), getLocale = systemLocale, now = Date.now, review = reviewWithModel, timeoutMs = REVIEW_TIMEOUT_MS } = {}
) {
  const turns = new Map(),
    recentTurns = new Map(),
    finishing = new Set(),
    sessionChatter = new Map();
  const MAX_RECENT_TURNS = 16;
  const MAX_RECENT_RECORDS = 500;
  const MAX_SEEN_IDS = 2000;
  const MAX_CHATTER_HINTS = 32;
  let lastRoute = null,
    reviewing = null,
    activeReviewController = null,
    startingReview = false,
    startPromise = null,
    lastTraceStamp = 0,
    traceStampSeeded = false,
    reconcileChain = Promise.resolve(),
    queued = false,
    closed = false;
  const mode = () => learning.learningMode(getSettings().learningMode);
  const frequency = () =>
    learning.LEARNING_FREQUENCIES.includes(getSettings().learningFrequency) ? getSettings().learningFrequency : 'weekly';
  const locale = () => {
    try {
      return overlayLocale(getLocale());
    } catch {
      return 'zh';
    }
  };
  const warn = (error) => {
    try {
      ctx.logger?.warn?.('dsh-computer-use-win: self-learning: %s', error?.message ?? error);
    } catch {}
  };

  // Track both the turn's last result and per-app tool outcomes so a failure on
  // App B does not unfairly penalize notes shown earlier on App A.
  ctx.on(
    'tools/execute',
    async (exec, next) => {
      if (!isDesktopTool(exec.name) || mode() === 'off') return next();
      const session = exec.agent?.session;
      const turn = exec.agent?.phase?.kind === 'running' ? exec.agent.phase.turn : undefined;
      if (!session?.id || turn === undefined) return next();
      let entry = turns.get(session.id);
      if (!entry || entry.turn !== turn) {
        entry = {
          turn,
          startedAt: now(),
          failedLast: false,
          nonExperienceStopLast: false,
          appLastOk: new Map(),
          appVersions: new Map(),
          desktopApps: new Set(),
          browserApps: new Set(),
          hasMixedSignal: false
        };
        turns.set(session.id, entry);
        while (turns.size > 16) turns.delete(turns.keys().next().value);
      }
      try {
        const result = await next();
        const failed = result?.isError === true;
        const nonExpFail = failed && isNonExperienceError(extractToolErrorText(result));
        entry.failedLast = failed && !nonExpFail;
        entry.nonExperienceStopLast = nonExpFail;
        const attr = extractTurnStepAttribution(result, exec.arguments);
        if (attr) {
          if (attr.capability === 'mixed' || attr.surface === 'mixed') entry.hasMixedSignal = true;
          if (attr.desktopAppKey && !attr.isCommonDialog && !attr.isShellChrome) {
            entry.desktopApps.add(attr.desktopAppKey);
            if (attr.appVersion) entry.appVersions.set(attr.desktopAppKey, attr.appVersion);
          }
          if (attr.browserAppKey) {
            entry.browserApps.add(attr.browserAppKey);
          }
          if (attr.appKey && !attr.isCommonDialog && !attr.isShellChrome) {
            entry.appLastOk.set(attr.appKey, nonExpFail ? 'stopped' : !failed);
            if (attr.appVersion) entry.appVersions.set(attr.appKey, attr.appVersion);
          }
        }
        return result;
      } catch (error) {
        if (isNonExperienceError(error)) {
          entry.failedLast = false;
          entry.nonExperienceStopLast = true;
        } else {
          entry.failedLast = true;
          entry.nonExperienceStopLast = false;
        }
        throw error;
      }
    },
    { global: true }
  );

  ctx.on(
    'session/event',
    (session, event) => {
      if (event?.type === 'user/message' && session?.id) {
        // Store ONLY boolean classification flags (never raw user prompt text).
        const text = extractUserMessageText(event);
        if (text) {
          sessionChatter.delete(session.id);
          sessionChatter.set(session.id, {
            chatter: isPureCodeOrConceptChatter(text),
            learningIntent: hasExplicitLearningRequest(text)
          });
          while (sessionChatter.size > MAX_CHATTER_HINTS) {
            sessionChatter.delete(sessionChatter.keys().next().value);
          }
        }
        return;
      }
      if (event?.type !== 'turn/end') return;
      const chatterHint = session?.id ? sessionChatter.get(session.id) : null;
      if (session?.id) sessionChatter.delete(session.id);
      const entry = turns.get(session?.id);
      if (!entry || entry.turn !== event.data?.turn) return;
      turns.delete(session.id);
      const kind = event.data?.reason?.kind;
      const outcome =
        kind === 'aborted'
          ? 'stopped'
          : kind === 'error' || entry.failedLast
            ? 'failed'
            : entry.nonExperienceStopLast
              ? 'stopped'
              : 'done';
      const route = routeOf(session);
      if (route) lastRoute = { ...route, sessionId: session.id };
      const done = finish(session.id, entry, outcome, chatterHint)
        .catch(warn)
        .finally(() => finishing.delete(done));
      finishing.add(done);
    },
    { global: true }
  );

  function ingestTurnRecords(stateEntry, incoming) {
    if (!stateEntry || !Array.isArray(incoming) || !incoming.length) return;
    for (const rawRecord of incoming) {
      const record = sanitizeExperienceRecord(rawRecord);
      if (!record) continue;
      if (record.kind === 'shown' && record.app && Array.isArray(record.ids)) {
        for (const id of record.ids) {
          if (typeof id !== 'string' || !id) continue;
          const key = `${record.app}\0${id}`;
          if (stateEntry.creditedShown.has(key)) continue;
          let pending = stateEntry.pendingShown.get(record.app);
          if (!pending) {
            pending = new Set();
            stateEntry.pendingShown.set(record.app, pending);
          }
          pending.add(id);
        }
      } else if (record.kind === 'call') {
        if (typeof record.id === 'string' && record.id) {
          if (stateEntry.seenCallIds.has(record.id)) continue;
          stateEntry.seenCallIds.add(record.id);
          if (stateEntry.seenCallIds.size > MAX_SEEN_IDS) {
            stateEntry.seenCallIds.delete(stateEntry.seenCallIds.values().next().value);
          }
        }
        if (record.app?.startsWith('win:')) stateEntry.desktopApps.add(record.app);
        else if (record.app?.startsWith('web:')) stateEntry.browserApps.add(record.app);
        if (record.capability === 'mixed' || record.surface === 'mixed') stateEntry.hasMixedSignal = true;
        if (record.app && record.appVersion) stateEntry.appVersions.set(record.app, record.appVersion);
        if (stateEntry.records.length >= MAX_RECENT_RECORDS) {
          const appCounts = new Map();
          for (const item of stateEntry.records) {
            if (item.app) appCounts.set(item.app, (appCounts.get(item.app) ?? 0) + 1);
          }
          let dropAt = 10;
          for (let i = 10; i < stateEntry.records.length - 1; i++) {
            const app = stateEntry.records[i].app;
            if (!app || (appCounts.get(app) ?? 0) > 1) {
              dropAt = i;
              break;
            }
          }
          stateEntry.records.splice(dropAt, 1);
        }
        stateEntry.records.push(record);
        if (stateEntry.allowAutoTrace) stateEntry.traceDirty = true;
      }
    }
  }

  async function flushTurnState(stateEntry) {
    if (!stateEntry) return;
    const isChatterSuppressed =
      stateEntry.chatterHint?.chatter === true &&
      stateEntry.chatterHint?.learningIntent !== true &&
      !stateEntry.records.some(
        (r) => r?.kind === 'call' && typeof r.tool === 'string' && r.tool && !READONLY_PROBE_TOOLS.has(r.tool.toLowerCase())
      );
    if (isChatterSuppressed) {
      stateEntry.pendingShown.clear();
      stateEntry.traceDirty = false;
      return;
    }
    if (mode() !== 'off' && stateEntry.pendingShown.size) {
      for (const [appKey, idSet] of [...stateEntry.pendingShown.entries()]) {
        const ids = [...idSet].filter((id) => !stateEntry.creditedShown.has(`${appKey}\0${id}`));
        if (!ids.length) {
          stateEntry.pendingShown.delete(appKey);
          continue;
        }
        try {
          const appOutcome = resolvePerAppOutcome(appKey, stateEntry.records, stateEntry.outcome, stateEntry.appLastOk);
          const canonKey = learning.canonicalDesktopAppKey(appKey);
          const appCalls = stateEntry.records.filter((r) => r?.kind === 'call' && appKeyMatches(r.app, canonKey));
          const isPureNonExperienceStop =
            appOutcome === 'stopped' &&
            ((appCalls.length > 0 && appCalls.some((r) => r.ok !== true && isNonExperienceError(r.error)) && !appCalls.some((r) => r.ok !== true && !isNonExperienceError(r.error))) ||
              stateEntry.appLastOk?.get(appKey) === 'stopped' ||
              stateEntry.appLastOk?.get(canonKey) === 'stopped' ||
              stateEntry.nonExperienceStopLast === true);
          if (!isPureNonExperienceStop) {
            const appVersion = stateEntry.appVersions?.get(appKey) ?? stateEntry.appVersions?.get(canonKey);
            await learning.recordOutcome(appKey, ids, appOutcome, {
              at: stateEntry.at,
              ...(appVersion ? { appVersion } : {})
            });
          }
          for (const id of ids) {
            stateEntry.creditedShown.add(`${appKey}\0${id}`);
            idSet.delete(id);
          }
          if (!idSet.size) stateEntry.pendingShown.delete(appKey);
        } catch (error) {
          warn(error);
        }
      }
    }
    if (mode() !== 'off' && stateEntry.appVersions?.size) {
      for (const [appKey, appVersion] of stateEntry.appVersions.entries()) {
        if (!appKey || !appVersion || !String(appKey).startsWith('win:')) continue;
        try {
          const appOutcome = resolvePerAppOutcome(appKey, stateEntry.records, stateEntry.outcome, stateEntry.appLastOk);
          if (appOutcome !== 'done' && appOutcome !== 'failed') continue;
          const canonKey = learning.canonicalDesktopAppKey(appKey);
          const appCalls = stateEntry.records.filter((r) => r?.kind === 'call' && appKeyMatches(r.app, canonKey));
          const isPureNonExperienceStop =
            appOutcome === 'stopped' ||
            (appCalls.length > 0 &&
              appCalls.some((r) => r.ok !== true && isNonExperienceError(r.error)) &&
              !appCalls.some((r) => r.ok !== true && !isNonExperienceError(r.error)));
          if (isPureNonExperienceStop) continue;
          await learning.flagAppVersionDrift(appKey, {
            appVersion,
            failed: appOutcome === 'failed',
            includeParent: true,
            at: stateEntry.at
          });
        } catch (error) {
          warn(error);
        }
      }
    }
    if (!stateEntry.traceDirty || !stateEntry.allowAutoTrace || mode() !== 'auto' || closed) return;
    if (!traceStampSeeded) {
      traceStampSeeded = true;
      try {
        const state = await learning.readLearningState();
        if (state.reviewedUntil > lastTraceStamp) lastTraceStamp = state.reviewedUntil;
      } catch {}
    }
    const nextAt = Math.max(now(), stateEntry.at, (stateEntry.traceAt ?? 0) + 1, lastTraceStamp + 1);
    const capability = stateEntry.hasMixedSignal
      ? 'mixed'
      : inferTurnCapability({
          records: stateEntry.records,
          desktopApps: stateEntry.desktopApps,
          browserApps: stateEntry.browserApps
        });
    const trace = learning.buildTrace({
      records: stateEntry.records,
      outcome: stateEntry.outcome,
      at: nextAt,
      turn: stateEntry.turnKey,
      ...(capability ? { capability } : {}),
      ...(stateEntry.appVersions?.size ? { appVersions: stateEntry.appVersions } : {})
    });
    if (!trace) {
      stateEntry.traceDirty = false;
      return;
    }
    try {
      await learning.appendTrace(trace);
      lastTraceStamp = Math.max(lastTraceStamp, trace.at);
      stateEntry.traceAt = trace.at;
      stateEntry.traceDirty = false;
      const recoveryPairs = extractErrorRecoveryPairs([trace]);
      if (recoveryPairs.length) {
        await storeErrorRecoveryPairs([trace], { labels: trace.labels }).catch(warn);
      }
    } catch (error) {
      warn(error);
    }
  }

  function abortReviewIfInactive() {
    if (activeReviewController && (closed || mode() !== 'auto')) activeReviewController.abort();
  }

  function pruneRecentTurns() {
    while (recentTurns.size > MAX_RECENT_TURNS) {
      let evictKey = null;
      for (const [key, item] of recentTurns) {
        if (!item.traceDirty && !item.pendingShown.size) {
          evictKey = key;
          break;
        }
      }
      if (evictKey !== null) recentTurns.delete(evictKey);
      else if (recentTurns.size > MAX_RECENT_TURNS * 2) recentTurns.delete(recentTurns.keys().next().value);
      else break;
    }
  }

  function reconcileChannel({ currentQuery = null, currentState = null } = {}) {
    const run = reconcileChain.then(async () => {
      abortReviewIfInactive();
      const priorStates = [...recentTurns.values()].filter((item) => item !== currentState);
      if (currentState) {
        recentTurns.delete(currentState.turnKey);
        recentTurns.set(currentState.turnKey, currentState);
      }
      const queries = [];
      const states = [];
      if (currentQuery && currentState) {
        queries.push(currentQuery);
        states.push(currentState);
      }
      for (const item of priorStates) {
        queries.push({ turn: item.turnKey, since: item.startedAt, until: item.at, lateWindow: true });
        states.push(item);
      }
      if (queries.length) {
        try {
          const batches = await learning.takeChannelBatch(queries);
          for (let i = 0; i < states.length; i++) {
            if (batches[i]?.length) ingestTurnRecords(states[i], batches[i]);
          }
        } catch (error) {
          warn(error);
        }
      }
      const flushOrder = currentState ? [...priorStates, currentState] : priorStates;
      for (const item of flushOrder) {
        if (item.traceDirty || item.pendingShown.size) await flushTurnState(item);
      }
      // Prune only AFTER ingest and flush so any dirty/failed entry remains
      // reachable in recentTurns for retry on the next turn or review.
      pruneRecentTurns();
    });
    reconcileChain = run.catch(() => {});
    return run;
  }

  async function finish(sessionId, entry, outcome, chatterHint = null) {
    const endAt = now();
    const turnKey = `${sessionId}:${entry.turn}`;
    const currentState = {
      turnKey,
      startedAt: entry.startedAt,
      outcome,
      appLastOk: entry.appLastOk instanceof Map ? new Map(entry.appLastOk) : new Map(),
      appVersions: entry.appVersions instanceof Map ? new Map(entry.appVersions) : new Map(),
      desktopApps: entry.desktopApps instanceof Set ? new Set(entry.desktopApps) : new Set(),
      browserApps: entry.browserApps instanceof Set ? new Set(entry.browserApps) : new Set(),
      hasMixedSignal: entry.hasMixedSignal === true,
      nonExperienceStopLast: entry.nonExperienceStopLast === true,
      chatterHint: chatterHint ?? null,
      at: endAt,
      traceAt: null,
      allowAutoTrace: mode() === 'auto',
      creditedShown: new Set(),
      pendingShown: new Map(),
      seenCallIds: new Set(),
      records: [],
      traceDirty: false
    };
    await reconcileChannel({
      currentQuery: { turn: turnKey, since: entry.startedAt, until: endAt },
      currentState
    });
    if (
      currentState.chatterHint?.chatter === true &&
      currentState.chatterHint?.learningIntent !== true &&
      !currentState.records.some(
        (r) => r?.kind === 'call' && typeof r.tool === 'string' && r.tool && !READONLY_PROBE_TOOLS.has(r.tool.toLowerCase())
      )
    ) {
      return;
    }
    if (mode() !== 'auto' || closed) return;
    await startReview(false, { skipReconcile: true });
  }

  // Starts a review when one is due (or asked for), in the background.
  function startReview(force, { skipReconcile = false } = {}) {
    abortReviewIfInactive();
    if (closed) return Promise.resolve({ started: false, reason: 'closed' });
    if (mode() !== 'auto') return Promise.resolve({ started: false, reason: 'notAuto' });
    if (reviewing || startingReview) return Promise.resolve({ started: false, reason: 'running' });
    startingReview = true;
    let run;
    run = (async () => {
      try {
        if (!skipReconcile && recentTurns.size && !closed) await reconcileChannel().catch(warn);
        if (closed) return { started: false, reason: 'closed' };
        if (mode() !== 'auto') return { started: false, reason: 'notAuto' };
        const state = await learning.readLearningState();
        const traces = await learning.readTraces();
        if (closed) return { started: false, reason: 'closed' };
        if (mode() !== 'auto') return { started: false, reason: 'notAuto' };
        traceStampSeeded = true;
        for (const trace of traces) {
          if (trace.at > lastTraceStamp) lastTraceStamp = trace.at;
        }
        if (state.reviewedUntil > lastTraceStamp) lastTraceStamp = state.reviewedUntil;
        const pending = learning.pendingTraces(traces, state.reviewedUntil);
        if (!pending.length) {
          queued = false;
          return { started: false, reason: 'nothingNew' };
        }
        if (!force && !queued) {
          if (state.retryAfter && now() < state.retryAfter) return { started: false, reason: 'retryLater' };
          if (!learning.reviewDue({ frequency: frequency(), lastRun: state.lastRun, pending: pending.length, now: now() }))
            return { started: false, reason: 'notDue' };
        }
        // Asked from the settings page before any turn this run: the next turn
        // end, which brings a model route, runs it.
        if (!lastRoute) {
          queued = true;
          return { started: false, reason: 'nextTurn' };
        }
        queued = false;
        const job = runReview(pending, lastRoute, state)
          .catch(warn)
          .finally(() => {
            if (reviewing === job) reviewing = null;
          });
        reviewing = job;
        return { started: true, runs: pending.length };
      } finally {
        startingReview = false;
        if (startPromise === run) startPromise = null;
      }
    })();
    startPromise = run;
    return run;
  }

  async function runReview(pending, route, state) {
    if (closed || mode() !== 'auto') return null;
    const controller = new AbortController();
    activeReviewController = controller;
    const canProceed = () => {
      if (closed || mode() !== 'auto' || activeReviewController !== controller) {
        controller.abort();
        return false;
      }
      return true;
    };
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const stored = await learning.listApps();
      if (!canProceed()) return null;
      const labels = Object.assign({}, ...pending.map((trace) => trace.labels ?? {}));
      const keys = [...new Set(pending.flatMap((trace) => trace.apps))];
      const apps = keys.map(
        (key) =>
          stored.find((app) => app.key === key) ?? {
            key,
            label: labels[key] ?? key.slice(4),
            kind: key.startsWith('web:') ? 'site' : 'window',
            notes: []
          }
      );
      if (!canProceed()) return null;
      const text = await review(ctx, route, learning.reviewInput(pending, apps), controller.signal, locale(), { canProceed });
      if (!canProceed()) return null;
      const { notes, retire, flagUserRecheck = [] } = learning.parseReview(text, { apps, keys });
      const latestVersions = new Map();
      const mixedApps = new Set();
      for (const trace of pending) {
        if (trace?.appVersions && typeof trace.appVersions === 'object') {
          for (const [k, v] of Object.entries(trace.appVersions)) {
            const mm = learning.normalizeAppMajorMinor(v);
            if (mm) latestVersions.set(k, mm);
          }
        }
        if (trace?.capability === 'mixed') {
          for (const k of trace.apps ?? []) mixedApps.add(k);
        }
      }
      let added = 0;
      for (const note of notes) {
        if (learning.containsSensitiveSecret(note.text)) continue;
        const app = apps.find((item) => item.key === note.app);
        const appVersion = latestVersions.get(note.app);
        const capability =
          note.capability ??
          (mixedApps.has(note.app) ? 'mixed' : note.app?.startsWith('win:') ? 'desktop' : 'browser');
        try {
          await learning.saveNote(app, {
            text: note.text,
            kind: note.kind,
            source: 'auto',
            ...(appVersion ? { appVersion } : {}),
            ...(capability ? { capability } : {})
          });
          added++;
        } catch (error) {
          warn(error);
        }
      }
      let retired = 0;
      for (const id of retire) {
        const app = apps.find((item) => item.notes.some((note) => note.id === id && note.source === 'auto'));
        if (app) {
          await learning.setNoteOff(app.key, id, true);
          retired++;
        }
      }
      // User-authored notes are NEVER auto-deleted or auto-disabled; at most
      // mark them needsRecheck so the user decides in Settings.
      for (const id of flagUserRecheck) {
        const app = apps.find((item) => item.notes.some((note) => note.id === id && note.source === 'user'));
        if (app) {
          await learning.markNotesNeedsRecheck(app.key, { ids: [id], reason: 'review_suggested_recheck', at: now() }).catch(warn);
        }
      }
      // Periodically retire stale automatic-only notes (>30 days inactive & already
      // off or flagged needsRecheck). User-authored notes are strictly untouched.
      for (const app of apps) {
        if (app?.notes?.some((n) => n.source === 'auto' && (n.off || n.needsRecheck))) {
          await learning
            .retireStaleAutoNotes(app.key, { maxAgeDays: 30, onlyNeedsRecheck: true, remove: true, now: now() })
            .catch(warn);
        }
      }
      const result = { at: now(), runs: pending.length, added, retired };
      await learning.writeLearningState({
        lastRun: now(),
        reviewedUntil: Math.max(state.reviewedUntil, ...pending.map((trace) => trace.at)),
        lastResult: result
      });
      return result;
    } catch (error) {
      if (!canProceed()) return null;
      await learning.writeLearningState({
        ...state,
        retryAfter: now() + REVIEW_RETRY_MS,
        lastResult: { at: now(), error: String(error?.message ?? error).slice(0, 200) }
      });
      throw error;
    } finally {
      clearTimeout(timer);
      if (activeReviewController === controller) activeReviewController = null;
    }
  }

  async function status() {
    const [apps, state, traces, tcMod] = await Promise.all([
      learning.listApps(),
      learning.readLearningState(),
      learning.readTraces(),
      loadTestCasesMod()
    ]);
    const { cases } = await tcMod.listCaseDetails().catch(() => ({ cases: [] }));
    const pending = learning.pendingTraces(traces, state.reviewedUntil).length;
    const workflows = cases.map((def) => {
      const origin =
        def.version === 2 ? String(def.target?.origin ?? def.target?.browser?.origin ?? '') : '';
      const site = origin && origin !== 'file://' ? learning.appForUrl(origin) : null;
      const rawDesktopApps = Array.isArray(def.desktopApps) && def.desktopApps.length
        ? def.desktopApps
        : Array.isArray(def.target?.desktopApps)
          ? def.target.desktopApps
          : [];
      const desktopApps = rawDesktopApps
        .map((item) => {
          if (typeof item === 'string') return item.trim();
          if (item && typeof item === 'object') {
            if (typeof item.appKey === 'string' && item.appKey.trim()) return item.appKey.trim();
            if (typeof item.processName === 'string' && item.processName.trim()) {
              return `win:${item.processName.trim().toLowerCase().replace(/\.exe$/i, '')}`;
            }
          }
          return '';
        })
        .filter(Boolean);
      const capability =
        def.kind === 'mixed_workflow' ||
        def.target?.kind === 'mixed' ||
        (Boolean(origin) && desktopApps.length > 0)
          ? 'mixed'
          : def.kind === 'desktop_workflow' ||
              def.target?.kind === 'desktop' ||
              def.target?.kind === 'window' ||
              (def.version !== 2 && def.target?.kind !== 'browser')
            ? 'desktop'
            : 'browser';
      const firstDesktopKey = desktopApps[0] ?? '';
      return {
        name: def.name,
        version: def.version,
        capability,
        digest: tcMod.computeWorkflowContentDigest(def),
        revision: tcMod.computeWorkflowRevision(def),
        appKey: def.version === 2 ? (site?.key ?? firstDesktopKey) : String(def.appKey ?? ''),
        appLabel: def.version === 2 ? (site?.label || origin || firstDesktopKey.replace(/^win:/, '') || '') : String(def.appLabel ?? ''),
        origin,
        ...(desktopApps.length ? { desktopApps } : {}),
        description: String(def.description ?? ''),
        stepCount: Array.isArray(def.steps) ? def.steps.length : 0,
        aliases: Array.isArray(def.aliases) ? def.aliases : [],
        disabled: def.disabled === true,
        needsRecheck: def.needsRecheck === true,
        lastFailureReason: String(def.lastFailureReason ?? ''),
        lastSuccessAt: String(def.lastSuccessAt ?? ''),
        hasRiskySteps: def.hasRiskySteps === true
      };
    });
    return {
      ok: true,
      mode: mode(),
      frequency: frequency(),
      notes: apps.reduce((sum, app) => sum + app.notes.length, 0),
      apps: apps.map((app) => ({
        key: app.key,
        label: app.label,
        kind: app.kind,
        ...(app.lastVerifiedAppVersion ? { lastVerifiedAppVersion: app.lastVerifiedAppVersion } : {}),
        notes: app.notes.map(({ id, text, kind, source, shown, wins, losses, off, needsRecheck, recheckReason, lastVerifiedAppVersion, capability, errorCode }) => ({
          id,
          text,
          kind,
          source,
          shown,
          wins,
          losses,
          off,
          ...(needsRecheck === true ? { needsRecheck: true, ...(recheckReason ? { recheckReason } : {}) } : {}),
          ...(lastVerifiedAppVersion ? { lastVerifiedAppVersion } : {}),
          ...(capability ? { capability } : {}),
          ...(errorCode ? { errorCode } : {})
        }))
      })),
      workflows,
      workflowCount: workflows.length,
      pending,
      lastRun: state.lastRun || null,
      lastResult: state.lastResult,
      reviewing: Boolean(reviewing),
      queued
    };
  }

  ctx.effect?.(() => () => {
    closed = true;
    activeReviewController?.abort();
    turns.clear();
    recentTurns.clear();
    sessionChatter.clear();
  });

  return {
    status: () => {
      abortReviewIfInactive();
      return status();
    },
    shouldSuppressTurn: shouldSuppressLearningTurn,
    // From the settings page: review now, or at the next turn end when no
    // model route is known yet.
    reviewNow: () => {
      abortReviewIfInactive();
      return mode() === 'auto' ? startReview(true) : Promise.resolve({ started: false, reason: 'notAuto' });
    },
    // Resolves when finished turns and a running review are written.
    async settled() {
      while (finishing.size || startPromise || reviewing) {
        if (finishing.size) await Promise.allSettled([...finishing]);
        if (startPromise) await startPromise.catch(() => {});
        await reconcileChain;
        if (reviewing) await reviewing;
      }
      await reconcileChain;
    }
  };
}

async function readJson(request, limit = 8192) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw Error('Request too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

// The settings page: GET lists notes, saved workflows and review state; POST
// updates notes or workflow metadata (never executable workflow steps) or
// triggers a learning review.
export function createExperienceHandler(learner, { trustTransport = false } = {}) {
  return async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(body));
    };
    if (!isTrustedLocalExperienceRequest(request, { trustTransport })) return send(403, { ok: false, error: 'FORBIDDEN' });
    try {
      if (request.method === 'GET') return send(200, await learner.status());
      if (request.method !== 'POST') return send(405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
      const body = await readJson(request);
      if (!body || typeof body !== 'object' || Array.isArray(body)) return send(400, { ok: false, error: 'INVALID_BODY' });
      if (body.op === 'delete') {
        if (!exactKeys(body, ['op', 'id', 'key']) || typeof body.id !== 'string' || (body.key !== undefined && typeof body.key !== 'string')) {
          return send(400, { ok: false, error: 'INVALID_EXPERIENCE' });
        }
        const deleted = Boolean(await learning.forgetNote(body.id, body.key));
        if (deleted) await syncLearnedIndexLazy().catch(() => {});
        return send(200, { ok: deleted });
      }
      if (body.op === 'switch') {
        if (!exactKeys(body, ['op', 'key', 'id', 'off']) || typeof body.key !== 'string' || typeof body.id !== 'string' || typeof body.off !== 'boolean') {
          return send(400, { ok: false, error: 'INVALID_EXPERIENCE' });
        }
        const changed = await learning.setNoteOff(body.key, body.id, body.off);
        if (changed) await syncLearnedIndexLazy().catch(() => {});
        return send(200, { ok: changed });
      }
      if (body.op === 'note-recheck') {
        if (!exactKeys(body, ['op', 'key', 'id']) || typeof body.key !== 'string' || typeof body.id !== 'string') {
          return send(400, { ok: false, error: 'INVALID_EXPERIENCE' });
        }
        const cleared = await learning.clearNoteRecheck(body.key, body.id);
        if (cleared) await syncLearnedIndexLazy().catch(() => {});
        return send(200, { ok: cleared });
      }
      if (body.op === 'edit-note') {
        if (
          !exactKeys(body, ['op', 'key', 'id', 'text', 'kind']) ||
          typeof body.key !== 'string' ||
          typeof body.id !== 'string' ||
          (body.text === undefined && body.kind === undefined) ||
          (body.text !== undefined && typeof body.text !== 'string') ||
          (body.kind !== undefined && !['do', 'avoid'].includes(body.kind))
        ) {
          return send(400, { ok: false, error: 'INVALID_EXPERIENCE' });
        }
        const edited = await learning.editNote(body.key, body.id, { text: body.text, kind: body.kind });
        if (!edited) return send(404, { ok: false, error: 'NOTE_NOT_FOUND' });
        await syncLearnedIndexLazy().catch(() => {});
        return send(200, { ok: true, app: edited.app, note: edited.note });
      }
      if (body.op === 'create-note') {
        if (
          !exactKeys(body, ['op', 'key', 'label', 'text', 'kind']) ||
          typeof body.key !== 'string' ||
          typeof body.text !== 'string' ||
          (body.label !== undefined && typeof body.label !== 'string') ||
          (body.kind !== undefined && !['do', 'avoid'].includes(body.kind))
        ) {
          return send(400, { ok: false, error: 'INVALID_EXPERIENCE' });
        }
        const created = await learning.createNote(
          { key: body.key, label: body.label },
          { text: body.text, kind: body.kind ?? 'do' }
        );
        await syncLearnedIndexLazy().catch(() => {});
        return send(200, { ok: true, app: created.app, note: created.note, existed: Boolean(created.existed) });
      }
      if (body.op === 'review') {
        if (!exactKeys(body, ['op'])) return send(400, { ok: false, error: 'INVALID_BODY' });
        return send(200, { ok: true, ...(await learner.reviewNow()) });
      }
      if (body.op === 'workflow-switch') {
        if (!exactKeys(body, ['op', 'name', 'disabled', 'revision', 'digest']) ||
            typeof body.name !== 'string' || typeof body.disabled !== 'boolean' ||
            typeof body.revision !== 'string' || !body.revision || typeof body.digest !== 'string' || !body.digest) {
          return send(400, { ok: false, error: 'INVALID_TEST_CASE' });
        }
        const { updateWorkflowMeta } = await loadTestCasesMod();
        await updateWorkflowMeta(body.name, {
          disabled: body.disabled,
          expectedRevision: body.revision,
          expectedDigest: body.digest,
          requireExpectedVersion: true
        });
        await syncLearnedIndexLazy().catch(() => {});
        return send(200, { ok: true });
      }
      if (body.op === 'workflow-alias') {
        if (!exactKeys(body, ['op', 'name', 'aliases', 'revision', 'digest']) ||
            typeof body.name !== 'string' || !Array.isArray(body.aliases) ||
            typeof body.revision !== 'string' || !body.revision || typeof body.digest !== 'string' || !body.digest) {
          return send(400, { ok: false, error: 'INVALID_TEST_CASE' });
        }
        const { updateWorkflowMeta } = await loadTestCasesMod();
        await updateWorkflowMeta(body.name, {
          aliases: body.aliases,
          expectedRevision: body.revision,
          expectedDigest: body.digest,
          requireExpectedVersion: true
        });
        await syncLearnedIndexLazy().catch(() => {});
        return send(200, { ok: true });
      }
      if (body.op === 'workflow-recheck') {
        if (!exactKeys(body, ['op', 'name', 'revision', 'digest']) ||
            typeof body.name !== 'string' ||
            typeof body.revision !== 'string' || !body.revision || typeof body.digest !== 'string' || !body.digest) {
          return send(400, { ok: false, error: 'INVALID_TEST_CASE' });
        }
        const { updateWorkflowMeta } = await loadTestCasesMod();
        await updateWorkflowMeta(body.name, {
          needsRecheck: false,
          expectedRevision: body.revision,
          expectedDigest: body.digest,
          requireExpectedVersion: true
        });
        await syncLearnedIndexLazy().catch(() => {});
        return send(200, { ok: true });
      }
      if (body.op === 'workflow-delete') {
        if (!exactKeys(body, ['op', 'name', 'revision', 'digest']) ||
            typeof body.name !== 'string' ||
            typeof body.revision !== 'string' || !body.revision || typeof body.digest !== 'string' || !body.digest) {
          return send(400, { ok: false, error: 'INVALID_TEST_CASE' });
        }
        const { deleteCase } = await loadTestCasesMod();
        const removed = await deleteCase(body.name, {
          expectedRevision: body.revision,
          expectedDigest: body.digest,
          requireExpectedVersion: true
        });
        if (removed) await syncLearnedIndexLazy().catch(() => {});
        return send(200, { ok: removed });
      }
      return send(400, { ok: false, error: 'UNSUPPORTED_OP' });
    } catch (error) {
      const raw = String(error?.message ?? error);
      const code = /^[A-Z][A-Z0-9_]+/.exec(raw)?.[0] || (/SyntaxError|Request too large/i.test(raw) ? 'INVALID_BODY' : 'INTERNAL_ERROR');
      if (code === 'INVALID_TEST_CASE' || code === 'INVALID_EXPERIENCE' || code === 'INVALID_BODY') {
        return send(400, { ok: false, error: code });
      }
      if (code === 'TEST_CASE_NOT_FOUND') return send(404, { ok: false, error: code });
      if (code === 'WORKFLOW_CONFLICT') return send(409, { ok: false, error: code });
      return send(500, { ok: false, error: 'INTERNAL_ERROR' });
    }
  };
}
