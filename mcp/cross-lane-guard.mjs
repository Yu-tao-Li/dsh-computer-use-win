// Cross-lane unified v7 desktop metadata builder, business state fingerprinting,
// and two-level (L1 single-window + L2 cross-lane A<->B ping-pong) loop circuit breaker.
// Zero third-party runtime dependencies; Node.js >= 22 ESM.

import { createHash } from 'node:crypto';
import {
  buildMetaV7,
  classifyStructuredError,
  DESKTOP_V7_BACKENDS,
  isPreDispatchErrorCode,
  STRUCTURED_RECOVERY_CODES,
} from './browser-errors.mjs';
import {
  ESCALATION_TIERS,
  LOOP_SUGGESTED_ACTION,
  ROI_VISUAL_CHANGE_THRESHOLD,
  buildEscalationLadder,
  hasVisibleEffect as hasBrowserVisibleEffect,
} from './browser-loop-guard.mjs';
import { createStateGraph, isDestructiveBurstLabel } from './state-graph.mjs';

export { ESCALATION_TIERS, ROI_VISUAL_CHANGE_THRESHOLD, buildEscalationLadder };

export const CROSS_LANE_LOOP_BREAKER_CODE = 'CROSS_LANE_LOOP_CIRCUIT_BREAKER';
export const DESKTOP_LOOP_BREAKER_CODE = 'DESKTOP_LOOP_CIRCUIT_BREAKER';
export const TRANSITION_MISMATCH_CODE = STRUCTURED_RECOVERY_CODES.TRANSITION_MISMATCH;
export const CROSS_LANE_SUGGESTED_ACTION = LOOP_SUGGESTED_ACTION;

export const DIRTY_TITLE_MARK_RE = /(?:[*●•]|未保存|\b(?:unsaved|modified)\b)/i;
const DOC_EDITOR_PROCESS_RE = /^(?:notepad|notepad\+\+|winword|excel|powerpnt|wps|et|wpp|wordpad|code|sublime_text|soffice)(?:\.exe)?$/i;

export const DIRTY_EDIT_LEDGER_DEFAULTS = Object.freeze({
  maxSessions: 64,
  maxFieldsPerSession: 32,
  maxWindowsPerSession: 16,
  maxHintChars: 60,
});

export const CROSS_LANE_GUARD_DEFAULTS = Object.freeze({
  desktopRingSize: 8,
  crossRingSize: 12,
  warnThreshold: 2,
  breakThreshold: 3,
  pingPongCycles: 2,
});

export const CROSS_LANE_GUARD_LIMITS = Object.freeze({
  maxDesktopWindows: 256,
  maxSessions: 256,
  desktopWindowTtlMs: 30 * 60 * 1000,
  sessionTtlMs: 30 * 60 * 1000,
});

const SAFE_BROWSER_TRACE_KEYS = new Set([
  'Enter', 'Tab', 'Escape', 'Backspace', 'Delete',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown',
]);
const SAFE_BROWSER_TRACE_KEY_CANON = new Map(
  [...SAFE_BROWSER_TRACE_KEYS].map(k => [k.toLowerCase(), k.toLowerCase()]).concat([
    ['esc', 'escape'],
    ['return', 'enter'],
  ]),
);
const HASHED_KEY_RE = /^key:#[0-9a-f]{12}$/i;
const EMPTY_BROWSER_DRAG_CROSS_KEY = JSON.stringify(['browser', 'drag', 'drag:->']);
const BROWSER_DRAG_CROSS_KEY_PREFIX = '["browser","drag","drag:';

const DESKTOP_BACKEND_SET = new Set(DESKTOP_V7_BACKENDS);

const DESKTOP_READ_ONLY_ACTIONS = new Set([
  'health',
  'snapshot',
  'accessibility_tree',
  'tree',
  'list_windows',
  'find',
  'element_info',
  'ocr',
  'screenshot',
  'wait',
  'wait_for',
  'tools',
]);

const HANDOFF_REQUIRED_CODES = new Set([
  'ELEVATED_TARGET_DENIED',
  'WCU_ELEVATED_WINDOW_UIPI',
  'WCU_SECURE_DESKTOP_BLOCKED',
  'DESKTOP_PASSWORD_FIELD_BLOCKED',
  'WCU_PRIVACY_CURTAIN_ACTIVE',
  'PRIVACY_CURTAIN_ACTIVE',
  'WCU_APPROVAL_REQUIRED',
  'HIGH_RISK_CLASS_A',
  'WCU_ARTIFACT_EXECUTABLE_FORBIDDEN',
]);

const RETRYABLE_DESKTOP_PRE_DISPATCH_CODES = new Set([
  'POINT_COVERED',
  'ELEMENT_OFFSCREEN',
  'WCU_TARGET_MODAL_BLOCKED',
  'WCU_WINDOW_ON_OTHER_VIRTUAL_DESKTOP',
]);

const SAFE_SENT_UNSETTLED_ACTION_RE = /^(read_only|stop_repeating|human_handoff|inspect|reobserve)/i;

// 53-bit FNV-1a hash matching mcp/browser-loop-guard.mjs (11-char base36).
const FNV_OFFSET_BASIS = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK_64 = (1n << 64n) - 1n;
const MASK_53 = (1n << 53n) - 1n;

function fnv1a53Base36(text) {
  let hash = FNV_OFFSET_BASIS;
  for (let i = 0; i < text.length; i++) {
    hash ^= BigInt(text.charCodeAt(i));
    hash = (hash * FNV_PRIME) & MASK_64;
  }
  return (hash & MASK_53).toString(36).padStart(11, '0');
}

function stableSerialize(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) {
    return `[${value.map(item => stableSerialize(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map(k => `${JSON.stringify(k)}:${stableSerialize(value[k])}`).join(',')}}`;
  }
  return String(value);
}

function normalizeHandle(raw) {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? String(Math.trunc(raw)) : '';
  }
  const text = String(raw).trim();
  if (!text) return '';
  if (/^0x[0-9a-f]+$/i.test(text)) {
    try {
      return BigInt(text).toString(10);
    } catch {
      return text.toLowerCase();
    }
  }
  if (/^-?\d+$/.test(text)) {
    try {
      return BigInt(text).toString(10);
    } catch {
      return text;
    }
  }
  return text.toLowerCase();
}

function normalizeTitle(title) {
  if (title === null || title === undefined) return '';
  return String(title).replace(/\s+/g, ' ').trim();
}

function normalizeProcessName(processName) {
  if (processName === null || processName === undefined) return '';
  return String(processName).trim().toLowerCase().replace(/\.exe$/i, '');
}

function normalizeScrollPct(scrollPct) {
  if (scrollPct === null || scrollPct === undefined || scrollPct === '') return '';
  const num = Number(scrollPct);
  if (!Number.isFinite(num)) return '';
  const rounded = Math.round(num * 10) / 10;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

function parseFiniteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function defaultPreDispatchRecovery(errorCode) {
  const code = String(errorCode ?? '').trim();
  if (code === DESKTOP_LOOP_BREAKER_CODE || code === CROSS_LANE_LOOP_BREAKER_CODE || code === 'BROWSER_LOOP_CIRCUIT_BREAKER') {
    return {
      retryable: false,
      loopDetected: true,
      suggestedAction: CROSS_LANE_SUGGESTED_ACTION,
    };
  }
  if (HANDOFF_REQUIRED_CODES.has(code)) {
    return {
      retryable: false,
      suggestedAction: 'human_handoff_required',
    };
  }
  if (code === 'WCU_TAINT_ESCALATION_APPROVAL') {
    return {
      retryable: false,
      suggestedAction: 'request_user_approval_before_retry',
    };
  }
  if (code === 'BROWSER_OS_DIALOG_OPEN') {
    return {
      retryable: false,
      suggestedAction: 'handle_os_dialog_before_retry',
    };
  }
  if (code === 'WCU_ARTIFACT_TOCTOU_CHANGED') {
    return {
      retryable: false,
      suggestedAction: 'reverify_artifact_before_use',
    };
  }
  if (code === 'WCU_TARGET_UNRESPONSIVE') {
    return {
      retryable: false,
      suggestedAction: 'check_list_windows_ghost_or_restart_app',
    };
  }
  if (code === 'WCU_BACKEND_TIMEOUT') {
    return {
      retryable: false,
      suggestedAction: 'check_list_windows_and_reobserve',
    };
  }
  if (RETRYABLE_DESKTOP_PRE_DISPATCH_CODES.has(code)) {
    return {
      retryable: true,
      suggestedAction: 'reobserve_target',
    };
  }
  return {
    retryable: false,
    suggestedAction: 'reobserve_target',
  };
}

function sanitizeSentUnsettledSuggestedAction(rawSuggestedAction) {
  const text = String(rawSuggestedAction ?? '').trim();
  if (text && SAFE_SENT_UNSETTLED_ACTION_RE.test(text)) return text;
  return 'read_only_recheck';
}

export function buildDesktopV7({
  backend = 'uia',
  action,
  verification,
  verified,
  result,
  changed,
  noVisibleEffect,
  pending,
  errorCode,
  recovery,
  security,
  visualEvidence,
  pendingCommit,
  reason,
  checks,
  coverage,
  downgraded,
  diagnostics,
} = {}) {
  const effectiveBackend = DESKTOP_BACKEND_SET.has(backend) ? backend : 'uia';
  const normAction = String(action ?? '').trim().toLowerCase();
  const isReadOnly = DESKTOP_READ_ONLY_ACTIONS.has(normAction);
  const normVerification = typeof verification === 'string' ? verification.trim().toLowerCase() : '';
  const normErrorCode = typeof errorCode === 'string' && errorCode.trim() ? errorCode.trim() : '';
  const baseRecovery = recovery && typeof recovery === 'object' && !Array.isArray(recovery) ? { ...recovery } : null;
  const customReason = typeof reason === 'string' && reason.trim() ? reason.trim() : '';

  let dispatch;
  let outcome;
  let effectiveReason = customReason;
  let effectiveRecovery = baseRecovery;

  const isPreDispatchBlock =
    normVerification === 'blocked' ||
    normVerification === 'rejected' ||
    (normErrorCode !== '' && isPreDispatchErrorCode(normErrorCode));

  if (isPreDispatchBlock) {
    dispatch = 'not_sent';
    outcome = 'rejected';
    effectiveReason = effectiveReason || (normErrorCode ? normErrorCode.toLowerCase() : 'pre_dispatch_blocked');
    if (!effectiveRecovery) {
      effectiveRecovery = defaultPreDispatchRecovery(normErrorCode);
    }
  } else if (normErrorCode) {
    dispatch = isReadOnly ? 'not_sent' : (normVerification === 'unknown' ? 'unknown' : 'sent');
    outcome = 'unconfirmed';
    effectiveReason = effectiveReason || normErrorCode.toLowerCase();
  } else if (pending === true || normVerification === 'pending') {
    dispatch = isReadOnly ? 'not_sent' : 'sent';
    outcome = 'pending';
    effectiveReason = effectiveReason || 'awaiting_desktop_confirmation';
  } else if (isReadOnly) {
    dispatch = 'not_sent';
    if (normVerification === 'unconfirmed' || normVerification === 'failed') {
      outcome = 'unconfirmed';
      effectiveReason = effectiveReason || 'desktop_observation_unconfirmed';
    } else {
      outcome = 'confirmed';
    }
  } else {
    // Write / mutating desktop action: strictly fail-closed unless target value/state change is explicitly observed.
    dispatch = 'sent';
    // Non-standard controls without UIA text readback (e.g. UWP Calculator) omit `verified` and
    // report verification:'sent'. Allow confirmation on observed UI change ONLY when readback was
    // NOT explicitly negative (`verified !== false`) and verification was NOT marked unconfirmed/failed
    // (prevents incidental popup/dropdown changes from masking a failed type_text write).
    const verifiedFailed = verified === false || result?.verified === false;
    const typeTextObservedChange =
      normAction === 'type_text' &&
      !verifiedFailed &&
      normVerification === 'sent' &&
      changed === true &&
      noVisibleEffect !== true;
    const explicitlyNegated =
      noVisibleEffect === true ||
      changed === false ||
      verifiedFailed ||
      normVerification === 'failed' ||
      normVerification === 'unconfirmed';
    const explicitlyConfirmed =
      !explicitlyNegated &&
      (typeTextObservedChange ||
        changed === true ||
        normVerification === 'observed' ||
        normVerification === 'confirmed' ||
        normVerification === 'verified');

    if (explicitlyConfirmed) {
      outcome = 'confirmed';
    } else {
      outcome = 'unconfirmed';
      effectiveReason =
        effectiveReason ||
        (noVisibleEffect === true
          ? 'no_visible_effect'
          : (normVerification === 'unconfirmed' || verifiedFailed)
            ? 'desktop_action_unconfirmed'
            : 'unconfirmed_desktop_write');
    }
  }

  // Hard invariant: once a desktop write was dispatched and did not reach confirmed,
  // NEVER advertise retryable: true (must perform read-only recheck before any write replay).
  const sentUnsettled = dispatch === 'sent' && (outcome === 'unconfirmed' || outcome === 'pending');
  if (sentUnsettled) {
    effectiveRecovery = {
      ...(effectiveRecovery ?? {}),
      retryable: false,
      suggestedAction: sanitizeSentUnsettledSuggestedAction(effectiveRecovery?.suggestedAction),
    };
  }

  const v7 = buildMetaV7({
    backend: effectiveBackend,
    dispatch,
    outcome,
    ...(effectiveReason ? { reason: effectiveReason } : {}),
    ...(checks ? { checks } : {}),
    ...(coverage ? { coverage } : {}),
    ...(downgraded ? { downgraded } : {}),
    ...(effectiveRecovery ? { recovery: effectiveRecovery } : {}),
    ...(noVisibleEffect === true ? { noVisibleEffect: true } : {}),
    ...(security && typeof security === 'object' && !Array.isArray(security) ? { security } : {}),
    ...(visualEvidence && typeof visualEvidence === 'object' && !Array.isArray(visualEvidence) ? { visualEvidence } : {}),
    ...(diagnostics ? { diagnostics } : {}),
  });

  if (effectiveRecovery?.escalationLadder && v7.recovery) {
    v7.recovery.escalationLadder = effectiveRecovery.escalationLadder;
  }
  if (
    pendingCommit &&
    typeof pendingCommit === 'object' &&
    !Array.isArray(pendingCommit) &&
    ((Number(pendingCommit.uncommittedCount) || 0) > 0 ||
      (Array.isArray(pendingCommit.unsavedWindows) && pendingCommit.unsavedWindows.length > 0))
  ) {
    v7.pendingCommit = {
      uncommittedCount: Math.max(0, Math.trunc(Number(pendingCommit.uncommittedCount) || 0)),
      unsavedWindows: Array.isArray(pendingCommit.unsavedWindows)
        ? pendingCommit.unsavedWindows.slice(0, 4).map((w) => ({
            hwnd: w.hwnd ?? w.windowHandle ?? null,
            title: sanitizeShortLabel(w.title, 48),
          }))
        : [],
      ...(typeof pendingCommit.hint === 'string' && pendingCommit.hint.trim()
        ? { hint: clampDirtyHint(pendingCommit.hint, DIRTY_EDIT_LEDGER_DEFAULTS.maxHintChars) }
        : {}),
    };
  }

  return v7;
}

// Strips pure focus jitter (focusedId) and produces a deterministic business-state fingerprint.
// Explicit cross-control focusTransition (from focusChanged:) and XAML overlayDigest/flyout changes
// are tracked separately so opening UWP flyouts (e.g. Calculator calendar picker) is not misread as no_visible_effect.
export function computeDesktopBusinessFingerprint({
  windowHandle,
  title,
  processName,
  modalHandle,
  focusedId: _ignoredFocusJitter,
  scrollPct,
  valueDigest,
  visualDigest,
  overlayDigest,
  focusTransition,
} = {}) {
  const fields = [
    normalizeHandle(windowHandle),
    normalizeTitle(title),
    normalizeProcessName(processName),
    normalizeHandle(modalHandle),
    normalizeScrollPct(scrollPct),
    stableSerialize(valueDigest),
    stableSerialize(visualDigest),
  ];
  const normOverlay = stableSerialize(overlayDigest);
  const normFocusTrans = stableSerialize(focusTransition);
  if (normOverlay || normFocusTrans) {
    fields.push(normOverlay, normFocusTrans);
  }
  const payload = JSON.stringify(fields);
  return `dfp_${fnv1a53Base36(payload)}`;
}

export function computeBrowserBusinessFingerprint({ url, docVersion, outlineHash } = {}) {
  const normUrl = String(url ?? '').trim();
  const normDoc = docVersion === null || docVersion === undefined ? '' : String(docVersion).trim();
  const normOutline = String(outlineHash ?? '').trim();
  if (!normUrl && !normDoc && !normOutline) return '';
  const payload = JSON.stringify([normUrl, normDoc, normOutline]);
  return `bfp_${fnv1a53Base36(payload)}`;
}

export function hasDesktopVisibleEffect({
  beforeState,
  afterState,
  beforeFingerprint,
  afterFingerprint,
  hadEffect,
  noVisibleEffect,
  pctBefore,
  pctAfter,
  action,
} = {}) {
  if (typeof hadEffect === 'boolean') return hadEffect;
  if (typeof noVisibleEffect === 'boolean') return !noVisibleEffect;

  const before = beforeState && typeof beforeState === 'object' ? beforeState : null;
  const after = afterState && typeof afterState === 'object' ? afterState : null;

  const scrollBefore = parseFiniteNumber(pctBefore ?? before?.scrollPct);
  const scrollAfter = parseFiniteNumber(pctAfter ?? after?.scrollPct);
  const scrollUnchanged = scrollBefore !== null && scrollAfter !== null && scrollBefore === scrollAfter;
  if (scrollBefore !== null && scrollAfter !== null && scrollBefore !== scrollAfter) {
    return true;
  }

  if (after) {
    if (after.windowClosed === true) return true;
    if (after.dialogOpened === true || after.dialogClosed === true) return true;
    if (
      after.popupOpened === true ||
      after.flyoutOpened === true ||
      after.flyoutChanged === true ||
      after.xamlOverlayChanged === true ||
      after.focusChanged === true
    ) {
      return true;
    }
    if (
      after.focusTransition !== undefined &&
      after.focusTransition !== null &&
      stableSerialize(after.focusTransition) !== '' &&
      stableSerialize(after.focusTransition) !== stableSerialize(before?.focusTransition)
    ) {
      return true;
    }
    if (
      after.overlayDigest !== undefined &&
      after.overlayDigest !== null &&
      stableSerialize(after.overlayDigest) !== '' &&
      stableSerialize(after.overlayDigest) !== stableSerialize(before?.overlayDigest)
    ) {
      return true;
    }
    if (after.artifactVerified === true) return true;
    if (
      typeof after.newArtifactsCount === 'number' &&
      after.newArtifactsCount > (typeof before?.newArtifactsCount === 'number' ? before.newArtifactsCount : 0)
    ) {
      return true;
    }
    if (
      after.valueChanged === true ||
      after.verifiedValueChanged === true ||
      after.verified === true ||
      after.verification === 'observed'
    ) {
      return true;
    }
    if (
      after.clipboardVerified === true ||
      after.clipboardPasteCompleted === true ||
      (after.clipboardRequested === true && after.clipboardPasteCompleted !== false)
    ) {
      return true;
    }
    if (after.roiChanged === true) return true;
    if (
      after.roiDiffRatio !== undefined &&
      after.roiDiffRatio !== null &&
      Number.isFinite(Number(after.roiDiffRatio)) &&
      Number(after.roiDiffRatio) >= ROI_VISUAL_CHANGE_THRESHOLD
    ) {
      return true;
    }
    if (!scrollUnchanged && (after.scrolled === true || after.scrollMoved === true)) return true;
    if (
      after.verifiedValue !== undefined &&
      before?.verifiedValue !== undefined &&
      after.verifiedValue !== before.verifiedValue
    ) {
      return true;
    }
  }

  if (
    typeof beforeFingerprint === 'string' &&
    beforeFingerprint &&
    typeof afterFingerprint === 'string' &&
    afterFingerprint
  ) {
    return beforeFingerprint !== afterFingerprint;
  }

  if (before && after) {
    const fpBefore = computeDesktopBusinessFingerprint(before);
    const fpAfter = computeDesktopBusinessFingerprint(after);
    if (fpBefore !== fpAfter) return true;
    // Scroll explicitly bottomed out with identical business fingerprint -> no visible effect.
    const normAct = String(action ?? '').trim().toLowerCase();
    if (scrollUnchanged && (normAct === 'scroll' || normAct === 'scroll_until')) {
      return false;
    }
  }

  return false;
}

function normalizeSessionId(sessionId) {
  const s = String(sessionId ?? 'default').trim();
  return s || 'default';
}

function normalizeLane(lane) {
  return String(lane ?? 'desktop').trim().toLowerCase() === 'browser' ? 'browser' : 'desktop';
}

function normalizeWindowKey(windowHandle) {
  const norm = normalizeHandle(windowHandle);
  return norm || 'default';
}

function sha256Short12(text) {
  return createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 12);
}

export function normalizeCrossLaneAction(lane, action) {
  const normLane = normalizeLane(lane);
  const act = String(action ?? '').trim().toLowerCase();
  // Browser `invoke` delegates to `click` when emitting loop effects (G4-4).
  if (normLane === 'browser' && act === 'invoke') {
    return 'click';
  }
  return act;
}

export function normalizeBrowserKeyTargetKey(targetKey, keys) {
  const raw = String(targetKey ?? '').trim();
  if (HASHED_KEY_RE.test(raw)) {
    return raw.toLowerCase();
  }
  let normalizedText = raw;
  if (!normalizedText && Array.isArray(keys)) {
    normalizedText = keys.map(k => String(k ?? '').trim()).filter(Boolean).join('+');
  }
  const lowered = normalizedText.toLowerCase();
  if (lowered && !lowered.includes('+')) {
    const safe = SAFE_BROWSER_TRACE_KEY_CANON.get(lowered);
    if (safe) return safe;
  }
  return `key:#${sha256Short12(lowered)}`;
}

export function normalizeBrowserDragTargetKey(targetKey, args = {}) {
  const raw = String(targetKey ?? '').trim();
  if (raw.startsWith('drag:')) return raw;
  const src = args && typeof args === 'object' ? args : {};
  const from = src.fromElementId
    ? String(src.fromElementId)
    : (src.fromX !== undefined && src.fromY !== undefined ? `xy:${src.fromX},${src.fromY}` : '');
  const to = src.toElementId
    ? String(src.toElementId)
    : (src.toX !== undefined && src.toY !== undefined ? `xy:${src.toX},${src.toY}` : '');
  if (from || to) {
    return `drag:${from}->${to}`;
  }
  return raw ? `drag:${raw}` : 'drag:->';
}

export function normalizeCrossLaneTargetKey(lane, action, targetKey, params = {}) {
  const normLane = normalizeLane(lane);
  const normAct = normalizeCrossLaneAction(normLane, action);
  const rawTarget = String(targetKey ?? '').trim();
  if (normLane !== 'browser') {
    return rawTarget;
  }
  if (normAct === 'keypress') {
    return normalizeBrowserKeyTargetKey(rawTarget, params?.keys ?? params?.args?.keys);
  }
  if (normAct === 'drag') {
    return normalizeBrowserDragTargetKey(rawTarget, params?.args ?? params);
  }
  return rawTarget;
}

function normalizeActionKey(action, targetKey) {
  const act = String(action ?? '').trim().toLowerCase();
  const tgt = String(targetKey ?? '').trim();
  return JSON.stringify([act, tgt]);
}

function normalizeCrossActionKey(lane, action, targetKey, params = {}) {
  const normLane = normalizeLane(lane);
  const act = normalizeCrossLaneAction(normLane, action);
  const tgt = normalizeCrossLaneTargetKey(normLane, act, targetKey, params);
  return JSON.stringify([normLane, act, tgt]);
}

function crossActionKeysMatch(a, b) {
  if (a === b) return true;
  if (a === EMPTY_BROWSER_DRAG_CROSS_KEY && b.startsWith(BROWSER_DRAG_CROSS_KEY_PREFIX)) {
    return true;
  }
  if (b === EMPTY_BROWSER_DRAG_CROSS_KEY && a.startsWith(BROWSER_DRAG_CROSS_KEY_PREFIX)) {
    return true;
  }
  return false;
}

function hasExplicitAfterStateEffect(afterState) {
  if (!afterState || typeof afterState !== 'object') return false;
  if (afterState.valueChanged === true || afterState.verifiedValueChanged === true) return true;
  if (afterState.clipboardVerified === true || afterState.clipboardPasteCompleted === true) return true;
  if (afterState.clipboardRequested === true && afterState.clipboardPasteCompleted !== false) return true;
  return false;
}

function countTailRepeats(ring, fingerprint, actionKey) {
  let count = 0;
  for (let i = ring.length - 1; i >= 0; i--) {
    const item = ring[i];
    if (item.businessFingerprint === fingerprint && item.actionKey === actionKey) {
      count++;
    } else {
      break;
    }
  }
  return count;
}

function detectTailSingleWindowPingPong(ring, fingerprint, minCycles) {
  const needed = minCycles * 2;
  if (ring.length < needed) return null;
  let start = ring.length;
  while (start > 0 && ring[start - 1].businessFingerprint === fingerprint) {
    start--;
  }
  const segLen = ring.length - start;
  if (segLen < needed) return null;

  const b = ring[ring.length - 1].actionKey;
  const a = ring[ring.length - 2].actionKey;
  if (a === b) return null;

  let matched = 2;
  for (let i = ring.length - 3; i >= start; i--) {
    const distFromEnd = ring.length - 1 - i;
    const expected = distFromEnd % 2 === 0 ? b : a;
    if (ring[i].actionKey === expected) {
      matched++;
    } else {
      break;
    }
  }
  const cycles = Math.floor(matched / 2);
  if (cycles < minCycles) return null;
  return { cycles, steps: matched, pair: [a, b] };
}

function detectTailCrossLanePingPong(ring, minCycles) {
  const needed = minCycles * 2;
  if (ring.length < needed) return null;

  const b = ring[ring.length - 1];
  const a = ring[ring.length - 2];
  // Cross-lane ping-pong strictly requires alternating between desktop and browser lanes.
  if (a.lane === b.lane || crossActionKeysMatch(a.crossActionKey, b.crossActionKey)) return null;

  let matched = 2;
  for (let i = ring.length - 3; i >= 0; i--) {
    const distFromEnd = ring.length - 1 - i;
    const expected = distFromEnd % 2 === 0 ? b.crossActionKey : a.crossActionKey;
    if (crossActionKeysMatch(ring[i].crossActionKey, expected)) {
      matched++;
    } else {
      break;
    }
  }
  const cycles = Math.floor(matched / 2);
  if (cycles < minCycles) return null;
  return {
    cycles,
    steps: matched,
    pair: [a.crossActionKey, b.crossActionKey],
    lanes: [a.lane, b.lane],
  };
}

function resolveDesktopFingerprint(params = {}, stateFallback = null) {
  if (typeof params.businessFingerprint === 'string' && params.businessFingerprint.trim()) {
    return params.businessFingerprint.trim();
  }
  if (typeof params.fingerprint === 'string' && params.fingerprint.trim()) {
    return params.fingerprint.trim();
  }
  const src = stateFallback ?? params.desktopState ?? null;
  const hasTopLevelState =
    params.windowHandle !== undefined ||
    params.hwnd !== undefined ||
    params.title !== undefined ||
    params.processName !== undefined ||
    params.modalHandle !== undefined ||
    params.scrollPct !== undefined ||
    params.pctAfter !== undefined ||
    params.pctBefore !== undefined ||
    params.valueDigest !== undefined ||
    params.visualDigest !== undefined ||
    params.overlayDigest !== undefined ||
    params.focusTransition !== undefined;

  if (src && typeof src === 'object') {
    return computeDesktopBusinessFingerprint({
      windowHandle: src.windowHandle ?? src.hwnd ?? params.windowHandle ?? params.hwnd,
      title: src.title ?? params.title,
      processName: src.processName ?? params.processName,
      modalHandle: src.modalHandle ?? params.modalHandle,
      focusedId: src.focusedId ?? params.focusedId,
      scrollPct: src.scrollPct ?? params.pctAfter ?? params.scrollPct,
      valueDigest: src.valueDigest ?? params.valueDigest,
      visualDigest: src.visualDigest ?? params.visualDigest,
      overlayDigest: src.overlayDigest ?? params.overlayDigest,
      focusTransition: src.focusTransition ?? params.focusTransition,
    });
  }
  if (hasTopLevelState) {
    return computeDesktopBusinessFingerprint({
      windowHandle: params.windowHandle ?? params.hwnd,
      title: params.title,
      processName: params.processName,
      modalHandle: params.modalHandle,
      focusedId: params.focusedId,
      scrollPct: params.pctAfter ?? params.scrollPct ?? params.pctBefore,
      valueDigest: params.valueDigest,
      visualDigest: params.visualDigest,
      overlayDigest: params.overlayDigest,
      focusTransition: params.focusTransition,
    });
  }
  return computeDesktopBusinessFingerprint({ windowHandle: params.windowHandle ?? params.hwnd });
}

function resolveBrowserFingerprint(params = {}, stateFallback = null) {
  if (typeof params.browserBusinessFingerprint === 'string' && params.browserBusinessFingerprint.trim()) {
    return params.browserBusinessFingerprint.trim();
  }
  if (typeof params.businessFingerprint === 'string' && params.businessFingerprint.trim()) {
    return params.businessFingerprint.trim();
  }
  if (typeof params.fingerprint === 'string' && params.fingerprint.trim()) {
    return params.fingerprint.trim();
  }
  const src = stateFallback ?? params.browserState ?? null;
  return computeBrowserBusinessFingerprint({
    url: src?.url ?? params.url,
    docVersion: src?.docVersion ?? params.docVersion,
    outlineHash: src?.outlineHash ?? params.outlineHash,
  });
}

const COMMIT_ACTION_LABEL_RE =
  /(?:^|[^A-Za-z0-9_])(?:submit|save|apply|confirm|ok|send|done|publish|commit)(?:$|[^A-Za-z0-9_])|(?:提交|保存|另存为|应用|确认|确定|发送|完成|发布)/i;
const SAVE_ACTION_LABEL_RE =
  /(?:^|[^A-Za-z0-9_])(?:save|save\s+as|export)(?:$|[^A-Za-z0-9_])|(?:保存|另存为|导出)/i;

function sanitizeShortLabel(raw, maxLen = 48) {
  const cleaned = String(raw ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, Math.max(1, maxLen - 1))}…` : cleaned;
}

function clampDirtyHint(text, maxLen = DIRTY_EDIT_LEDGER_DEFAULTS.maxHintChars) {
  const cap = Math.max(12, Math.trunc(Number(maxLen) || DIRTY_EDIT_LEDGER_DEFAULTS.maxHintChars));
  const cleaned = String(text ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (cleaned.length <= cap) return cleaned;
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    return `${cleaned.slice(0, cap - 2)}…]`;
  }
  return `${cleaned.slice(0, cap - 1)}…`;
}

function compactDocumentNameForHint(title, maxLen = 20) {
  const cleaned = sanitizeShortLabel(title, 80);
  if (!cleaned) return 'window';
  // Drop trailing " - AppName" suffix so the dirty filename stays readable inside the 60-char budget.
  const stripped = cleaned.replace(/\s+[-–—]\s+[^-–—]+$/, '').trim() || cleaned;
  if (stripped.length <= maxLen) return stripped;
  const hasStar = stripped.endsWith('*') || stripped.endsWith('●');
  const suffix = hasStar ? `…${stripped.slice(-1)}` : '…';
  return `${stripped.slice(0, Math.max(1, maxLen - suffix.length))}${suffix}`;
}

function parseKeyTokens(keys) {
  if (keys === null || keys === undefined) return new Set();
  const list = Array.isArray(keys) ? keys : [keys];
  return new Set(
    list
      .flatMap((k) => String(k ?? '').split('+'))
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean),
  );
}

// Zero-plaintext Uncommitted Edit & Unsaved Dirty Window Ledger (W7R-06 #2).
// NEVER stores user-entered plaintext values; only tracks field/window metadata and dirty markers.
export class DirtyEditLedger {
  constructor({
    maxSessions = DIRTY_EDIT_LEDGER_DEFAULTS.maxSessions,
    maxFieldsPerSession = DIRTY_EDIT_LEDGER_DEFAULTS.maxFieldsPerSession,
    maxWindowsPerSession = DIRTY_EDIT_LEDGER_DEFAULTS.maxWindowsPerSession,
    ttlMs,
    sessionTtlMs,
    windowTtlMs,
    now = Date.now,
  } = {}) {
    this.maxSessions = Math.max(1, Math.trunc(Number(maxSessions) || DIRTY_EDIT_LEDGER_DEFAULTS.maxSessions));
    this.maxFieldsPerSession = Math.max(1, Math.trunc(Number(maxFieldsPerSession) || DIRTY_EDIT_LEDGER_DEFAULTS.maxFieldsPerSession));
    this.maxWindowsPerSession = Math.max(1, Math.trunc(Number(maxWindowsPerSession) || DIRTY_EDIT_LEDGER_DEFAULTS.maxWindowsPerSession));
    const baseTtl = Number(ttlMs);
    const rawSessionTtl = Number(sessionTtlMs ?? (Number.isFinite(baseTtl) && baseTtl > 0 ? baseTtl : NaN));
    const rawWindowTtl = Number(windowTtlMs ?? (Number.isFinite(baseTtl) && baseTtl > 0 ? baseTtl : NaN));
    this.sessionTtlMs = Number.isFinite(rawSessionTtl) && rawSessionTtl > 0 ? Math.floor(rawSessionTtl) : null;
    this.windowTtlMs = Number.isFinite(rawWindowTtl) && rawWindowTtl > 0 ? Math.floor(rawWindowTtl) : null;
    this._now = typeof now === 'function' ? now : Date.now;
    this._sessions = new Map();
    this._revisions = new Map();
    this._globalResetEpoch = 0;
  }

  _bumpRevision(sessionId) {
    const sid = normalizeSessionId(sessionId);
    const next = (this._revisions.get(sid) ?? 0) + 1;
    this._revisions.delete(sid);
    this._revisions.set(sid, next);
    while (this._revisions.size > Math.max(this.maxSessions * 2, 64)) {
      const oldest = this._revisions.keys().next().value;
      if (oldest === undefined) break;
      this._revisions.delete(oldest);
    }
    return next;
  }

  getSessionRevision(sessionId = 'default') {
    const sid = normalizeSessionId(sessionId);
    return `${this._globalResetEpoch}:${this._revisions.get(sid) ?? 0}`;
  }

  _currentTime() {
    const t = Number(this._now());
    return Number.isFinite(t) ? t : Date.now();
  }

  _getSession(sessionId, { create = false, touch = false } = {}) {
    const sid = normalizeSessionId(sessionId);
    let session = this._sessions.get(sid);
    if (!session) {
      if (!create) return null;
      session = {
        fields: new Map(),
        windows: new Map(),
        lastAccessAt: this._currentTime(),
      };
      this._sessions.set(sid, session);
      while (this._sessions.size > this.maxSessions) {
        const oldest = this._sessions.keys().next().value;
        if (oldest === undefined) break;
        this._sessions.delete(oldest);
      }
      return session;
    }
    if (touch) {
      session.lastAccessAt = this._currentTime();
      this._sessions.delete(sid);
      this._sessions.set(sid, session);
    }
    return session;
  }

  _fieldKey(lane, scopeKey, targetId) {
    return `${lane}\x1f${scopeKey}\x1f${targetId}`;
  }

  recordEdit({
    sessionId = 'default',
    lane = 'desktop',
    targetKey,
    elementId,
    tabKey,
    windowHandle,
    hwnd,
    windowTitle,
    title,
    processName,
    fieldLabel,
    commit,
  } = {}) {
    const normLane = normalizeLane(lane);
    const normCommit = String(commit ?? 'none').trim().toLowerCase();
    const rawHwnd = windowHandle ?? hwnd ?? null;
    const hwndKey = normalizeHandle(rawHwnd);
    const scopeKey = normLane === 'desktop' ? (hwndKey || 'default') : String(tabKey ?? 'default').trim() || 'default';
    const targetId = sanitizeShortLabel(elementId ?? targetKey ?? fieldLabel ?? 'active_field', 96) || 'active_field';
    const effectiveTitle = normalizeTitle(windowTitle ?? title ?? '');
    const ts = this._currentTime();

    const session = this._getSession(sessionId, { create: true, touch: true });

    // Only register an uncommitted inline edit if the write did not already blur/Enter-commit.
    if (normCommit !== 'blur' && normCommit !== 'enter') {
      const fk = this._fieldKey(normLane, scopeKey, targetId);
      const existed = session.fields.has(fk);
      session.fields.delete(fk);
      session.fields.set(fk, {
        fieldKey: fk,
        lane: normLane,
        scopeKey,
        targetId,
        elementId: sanitizeShortLabel(elementId, 96) || null,
        tabKey: normLane === 'browser' ? scopeKey : null,
        windowHandle: normLane === 'desktop' ? rawHwnd : null,
        hwndKey: normLane === 'desktop' ? (hwndKey || null) : null,
        fieldLabel: sanitizeShortLabel(fieldLabel, 48) || null,
        editedAt: ts,
      });
      if (!existed) this._bumpRevision(sessionId);
      while (session.fields.size > this.maxFieldsPerSession) {
        const oldest = session.fields.keys().next().value;
        if (oldest === undefined) break;
        session.fields.delete(oldest);
      }
    }

    if (normLane === 'desktop' && effectiveTitle) {
      if (DIRTY_TITLE_MARK_RE.test(effectiveTitle)) {
        this.observeWindowState({
          sessionId,
          windowHandle: rawHwnd,
          title: effectiveTitle,
          processName,
        });
      } else if (rawHwnd !== null && rawHwnd !== undefined && DOC_EDITOR_PROCESS_RE.test(normalizeProcessName(processName))) {
        this.markDirty(sessionId, rawHwnd, {
          title: effectiveTitle,
          processName,
          action: 'edit',
        });
      }
    }

    return this.getPendingCommit(sessionId);
  }

  observeWindowState({
    sessionId = 'default',
    windowHandle,
    hwnd,
    title,
    windowTitle,
    processName,
    closed = false,
  } = {}) {
    const rawHwnd = windowHandle ?? hwnd ?? null;
    const hwndKey = normalizeHandle(rawHwnd);
    if (!hwndKey) return this.getPendingCommit(sessionId);
    const cleanTitle = normalizeTitle(title ?? windowTitle ?? '');
    const isDirtyTitle = Boolean(cleanTitle && DIRTY_TITLE_MARK_RE.test(cleanTitle));

    const session = this._getSession(sessionId, { create: isDirtyTitle && !closed, touch: true });
    if (!session) return null;

    if (closed === true) {
      let changed = session.windows.delete(hwndKey);
      for (const [fk, rec] of session.fields.entries()) {
        if (rec.lane === 'desktop' && rec.hwndKey === hwndKey) {
          session.fields.delete(fk);
          changed = true;
        }
      }
      if (changed) this._bumpRevision(sessionId);
      return this.getPendingCommit(sessionId);
    }

    if (isDirtyTitle) {
      const nextTitle = sanitizeShortLabel(cleanTitle, 80);
      const prevWin = session.windows.get(hwndKey);
      const changed = !prevWin || prevWin.title !== nextTitle;
      session.windows.delete(hwndKey);
      session.windows.set(hwndKey, {
        hwnd: rawHwnd,
        hwndKey,
        title: nextTitle,
        processName: normalizeProcessName(processName),
        dirtyByTitle: true,
        updatedAt: this._currentTime(),
      });
      if (changed) this._bumpRevision(sessionId);
      while (session.windows.size > this.maxWindowsPerSession) {
        const oldest = session.windows.keys().next().value;
        if (oldest === undefined) break;
        session.windows.delete(oldest);
        for (const [fk, rec] of session.fields.entries()) {
          if (rec.lane === 'desktop' && rec.hwndKey === oldest) {
            session.fields.delete(fk);
          }
        }
      }
    } else if (cleanTitle && session.windows.has(hwndKey)) {
      // Dirty marker (*, ●, 未保存, etc.) disappeared from the window title -> clear unsaved state.
      // Only clear title-driven entries so edited doc-editor windows without a '*' marker
      // are not wiped by a subsequent read-only snapshot before an explicit save or close.
      if (session.windows.get(hwndKey)?.dirtyByTitle === true) {
        session.windows.delete(hwndKey);
        this._bumpRevision(sessionId);
      }
    }

    return this.getPendingCommit(sessionId);
  }

  markCommitted({
    sessionId = 'default',
    lane,
    tabKey,
    windowHandle,
    hwnd,
    targetKey,
    elementId,
    keepElementId,
  } = {}) {
    const session = this._getSession(sessionId, { touch: true });
    if (!session || session.fields.size === 0) return 0;

    const filterLane = lane !== undefined && lane !== null ? normalizeLane(lane) : null;
    const filterTab = tabKey !== undefined && tabKey !== null ? String(tabKey).trim() : '';
    const filterHwnd = normalizeHandle(windowHandle ?? hwnd);
    const filterTarget = sanitizeShortLabel(elementId ?? targetKey, 96);
    const keepTarget = sanitizeShortLabel(keepElementId, 96);

    let cleared = 0;
    for (const [fk, rec] of session.fields.entries()) {
      if (filterLane && rec.lane !== filterLane) continue;
      if (filterLane === 'browser' && filterTab && rec.scopeKey !== filterTab) continue;
      if (filterLane === 'desktop' && filterHwnd && rec.hwndKey && rec.hwndKey !== filterHwnd) continue;
      if (filterTarget && rec.targetId !== filterTarget && rec.elementId !== filterTarget) continue;
      if (keepTarget && (rec.targetId === keepTarget || rec.elementId === keepTarget)) continue;
      session.fields.delete(fk);
      cleared++;
    }
    if (cleared > 0) this._bumpRevision(sessionId);
    return cleared;
  }

  markWindowSaved({
    sessionId = 'default',
    windowHandle,
    hwnd,
    allInSession = false,
  } = {}) {
    const session = this._getSession(sessionId, { touch: true });
    if (!session) return 0;
    const hwndKey = normalizeHandle(windowHandle ?? hwnd);
    let cleared = 0;
    if (allInSession || !hwndKey) {
      cleared = session.windows.size;
      session.windows.clear();
    } else if (session.windows.delete(hwndKey)) {
      cleared = 1;
    }
    if (cleared > 0) this._bumpRevision(sessionId);
    this.markCommitted({ sessionId, lane: 'desktop', windowHandle: hwndKey ? (windowHandle ?? hwnd) : undefined });
    return cleared;
  }

  recordActionOutcome({
    sessionId = 'default',
    lane = 'desktop',
    action = '',
    targetKey,
    elementId,
    tabKey,
    windowHandle,
    hwnd,
    windowTitle,
    title,
    processName,
    fieldLabel,
    keys,
    focusedElementId,
    controlName,
    artifactSaved = false,
    commit,
    closed = false,
  } = {}) {
    const normLane = normalizeLane(lane);
    const normAct = String(action ?? '').trim().toLowerCase();
    const rawHwnd = windowHandle ?? hwnd ?? null;
    const effectiveTitle = normalizeTitle(windowTitle ?? title ?? '');

    if (normLane === 'desktop' && rawHwnd !== null && rawHwnd !== undefined && (effectiveTitle || closed)) {
      this.observeWindowState({
        sessionId,
        windowHandle: rawHwnd,
        title: effectiveTitle,
        processName,
        closed,
      });
    }

    const isBrowserNavigationSetValue = Boolean(
      normAct === 'set_value'
      && normLane === 'browser'
      && /^(?:new-tab|.*:(?:new-tab|address))$/i.test(String(elementId ?? targetKey ?? '').trim()),
    );
    if (isBrowserNavigationSetValue) {
      this.markCommitted({ sessionId, lane: normLane, tabKey, windowHandle: rawHwnd });
    } else if (normAct === 'set_value' || normAct === 'type_text') {
      this.recordEdit({
        sessionId,
        lane: normLane,
        targetKey,
        elementId,
        tabKey,
        windowHandle: rawHwnd,
        windowTitle: effectiveTitle,
        processName,
        fieldLabel,
        commit,
      });
    } else if (normAct === 'keypress') {
      const tokens = parseKeyTokens(keys ?? targetKey);
      const isCtrlS = (tokens.has('ctrl') || tokens.has('control')) && tokens.has('s') && !tokens.has('shift') && !tokens.has('alt');
      if (isCtrlS) {
        this.markWindowSaved({ sessionId, windowHandle: rawHwnd });
      }
      if (tokens.has('enter') || tokens.has('return') || tokens.has('tab') || tokens.has('escape') || tokens.has('esc')) {
        this.markCommitted({ sessionId, lane: normLane, tabKey, windowHandle: rawHwnd });
      }
    } else if (normAct === 'click' || normAct === 'double_click' || normAct === 'invoke') {
      const actionDesc = [controlName, fieldLabel, targetKey].filter(Boolean).join(' ');
      if (SAVE_ACTION_LABEL_RE.test(actionDesc)) {
        this.markWindowSaved({ sessionId, windowHandle: rawHwnd });
      }
      if (COMMIT_ACTION_LABEL_RE.test(actionDesc)) {
        this.markCommitted({ sessionId, lane: normLane, tabKey, windowHandle: rawHwnd });
      } else {
        // Clicking/invoking a different control blurs previously edited inline fields.
        const activeTarget = sanitizeShortLabel(elementId ?? targetKey, 96);
        this.markCommitted({
          sessionId,
          lane: normLane,
          tabKey,
          windowHandle: rawHwnd,
          keepElementId: activeTarget || undefined,
        });
      }
    } else if (normAct === 'focus') {
      const activeTarget = sanitizeShortLabel(focusedElementId ?? elementId ?? targetKey, 96);
      if (activeTarget) {
        this.markCommitted({
          sessionId,
          lane: normLane,
          tabKey,
          windowHandle: rawHwnd,
          keepElementId: activeTarget,
        });
      }
    } else if (normAct === 'navigate' || normAct === 'submit') {
      this.markCommitted({ sessionId, lane: normLane, tabKey, windowHandle: rawHwnd });
    }

    if (focusedElementId) {
      this.markCommitted({
        sessionId,
        lane: normLane,
        tabKey,
        windowHandle: rawHwnd,
        keepElementId: focusedElementId,
      });
    }

    if (artifactSaved === true) {
      this.markWindowSaved({ sessionId, windowHandle: rawHwnd, allInSession: !normalizeHandle(rawHwnd) });
    }

    return this.getPendingCommit(sessionId);
  }

  formatPreStepHint(sessionId = 'default', maxLen = DIRTY_EDIT_LEDGER_DEFAULTS.maxHintChars) {
    const session = this._getSession(sessionId, { touch: false });
    if (!session) return '';
    const uncommittedCount = session.fields.size;
    const unsavedList = [...session.windows.values()];
    if (uncommittedCount === 0 && unsavedList.length === 0) return '';

    const cap = Math.max(16, Math.trunc(Number(maxLen) || DIRTY_EDIT_LEDGER_DEFAULTS.maxHintChars));
    if (unsavedList.length > 0 && uncommittedCount > 0) {
      const extraWin = unsavedList.length > 1 ? `(+${unsavedList.length - 1})` : '';
      const fieldSuffix = ` | UNCOMMITTED: ${uncommittedCount}`;
      const prefix = '[UNSAVED: ';
      const roomForName = Math.max(6, cap - prefix.length - extraWin.length - fieldSuffix.length - 1);
      const docName = compactDocumentNameForHint(unsavedList[unsavedList.length - 1].title, roomForName);
      return clampDirtyHint(`${prefix}${docName}${extraWin}${fieldSuffix}]`, cap);
    }
    if (unsavedList.length > 0) {
      const extraWin = unsavedList.length > 1 ? ` (+${unsavedList.length - 1})` : '';
      const prefix = '[UNSAVED: ';
      const roomForName = Math.max(8, cap - prefix.length - extraWin.length - 1);
      const docName = compactDocumentNameForHint(unsavedList[unsavedList.length - 1].title, roomForName);
      return clampDirtyHint(`${prefix}${docName}${extraWin}]`, cap);
    }
    const unit = uncommittedCount === 1 ? 'field' : 'fields';
    return clampDirtyHint(`[UNCOMMITTED: ${uncommittedCount} ${unit} - blur/Enter]`, cap);
  }

  getPendingCommit(sessionId = 'default') {
    const session = this._getSession(sessionId, { touch: false });
    if (!session) return null;
    const uncommittedCount = session.fields.size;
    const unsavedWindows = [...session.windows.values()]
      .slice(-4)
      .map((w) => ({
        hwnd: w.hwnd,
        title: sanitizeShortLabel(w.title, 48),
      }));
    if (uncommittedCount === 0 && unsavedWindows.length === 0) {
      return null;
    }
    return {
      uncommittedCount,
      unsavedWindows,
      hint: this.formatPreStepHint(sessionId, DIRTY_EDIT_LEDGER_DEFAULTS.maxHintChars),
    };
  }

  markDirty(sessionId = 'default', hwnd, meta = {}) {
    const rawHwnd = hwnd ?? meta?.windowHandle ?? meta?.hwnd ?? null;
    const hwndKey = normalizeHandle(rawHwnd);
    if (!hwndKey) return false;
    const title = sanitizeShortLabel(meta?.title ?? meta?.windowTitle ?? '', 80);
    const processName = normalizeProcessName(meta?.processName ?? '');
    const session = this._getSession(sessionId, { create: true, touch: true });
    const nextTitle = title || `window_${hwndKey}`;
    const prevWin = session.windows.get(hwndKey);
    const changed = !prevWin || prevWin.title !== nextTitle;
    session.windows.delete(hwndKey);
    session.windows.set(hwndKey, {
      hwnd: rawHwnd,
      hwndKey,
      title: nextTitle,
      processName,
      dirtyByTitle: Boolean(title && DIRTY_TITLE_MARK_RE.test(title)),
      dirtyByEdit: true,
      action: sanitizeShortLabel(meta?.action ?? '', 40),
      updatedAt: this._currentTime(),
    });
    if (changed) this._bumpRevision(sessionId);
    while (session.windows.size > this.maxWindowsPerSession) {
      const oldest = session.windows.keys().next().value;
      if (oldest === undefined) break;
      session.windows.delete(oldest);
      for (const [fk, rec] of session.fields.entries()) {
        if (rec.lane === 'desktop' && rec.hwndKey === oldest) {
          session.fields.delete(fk);
        }
      }
    }
    return true;
  }

  markSaved(sessionId = 'default', hwnd) {
    const hwndKey = normalizeHandle(hwnd);
    if (!hwndKey) return false;
    const cleared = this.markWindowSaved({ sessionId, windowHandle: hwnd });
    return cleared > 0;
  }

  isDirty(sessionId = 'default', hwnd) {
    const session = this._getSession(sessionId, { touch: false });
    if (!session) return false;
    const hwndKey = normalizeHandle(hwnd);
    if (!hwndKey) {
      return session.windows.size > 0 || session.fields.size > 0;
    }
    if (session.windows.has(hwndKey)) return true;
    for (const rec of session.fields.values()) {
      if (rec.lane === 'desktop' && rec.hwndKey === hwndKey) return true;
    }
    return false;
  }

  clearWindow(sessionIdOrParams = 'default', maybeWindowHandle) {
    let sessionId;
    let rawHwnd;
    if (
      sessionIdOrParams &&
      typeof sessionIdOrParams === 'object' &&
      !Array.isArray(sessionIdOrParams) &&
      maybeWindowHandle === undefined
    ) {
      sessionId = normalizeSessionId(sessionIdOrParams.sessionId);
      rawHwnd = sessionIdOrParams.windowHandle ?? sessionIdOrParams.hwnd ?? null;
    } else {
      sessionId = normalizeSessionId(sessionIdOrParams);
      rawHwnd = maybeWindowHandle;
    }
    const session = this._getSession(sessionId, { touch: false });
    if (!session) return false;
    let cleared = false;
    if (rawHwnd === 'default') {
      for (const [fk, rec] of session.fields.entries()) {
        if (rec.lane === 'desktop' && !rec.hwndKey && rec.scopeKey === 'default') {
          session.fields.delete(fk);
          cleared = true;
        }
      }
    } else {
      const hwndKey = normalizeHandle(rawHwnd);
      if (!hwndKey) return false;
      if (session.windows.delete(hwndKey)) {
        cleared = true;
      }
      for (const [fk, rec] of session.fields.entries()) {
        if (rec.lane === 'desktop' && rec.hwndKey === hwndKey) {
          session.fields.delete(fk);
          cleared = true;
        }
      }
    }
    if (session.windows.size === 0 && session.fields.size === 0) {
      this._sessions.delete(sessionId);
    }
    if (cleared) this._bumpRevision(sessionId);
    return cleared;
  }

  pruneExpired(
    nowTs = this._currentTime(),
    {
      sessionTtlMs = this.sessionTtlMs,
      windowTtlMs = this.windowTtlMs,
      activeSessionIds = null,
      activeWindowMapKeys = null,
    } = {},
  ) {
    const effSessionTtl =
      Number.isFinite(Number(sessionTtlMs)) && Number(sessionTtlMs) > 0
        ? Math.floor(Number(sessionTtlMs))
        : null;
    const effWindowTtl =
      Number.isFinite(Number(windowTtlMs)) && Number(windowTtlMs) > 0
        ? Math.floor(Number(windowTtlMs))
        : null;

    let evictedSessions = 0;
    let evictedWindows = 0;
    let evictedFields = 0;

    if (effSessionTtl === null && effWindowTtl === null) {
      return { evictedSessions, evictedWindows, evictedFields };
    }

    for (const [sid, session] of this._sessions) {
      const sessionIsActive = activeSessionIds instanceof Set && activeSessionIds.has(sid);
      if (effSessionTtl !== null && !sessionIsActive && nowTs - (session.lastAccessAt ?? 0) > effSessionTtl) {
        evictedWindows += session.windows.size;
        evictedFields += session.fields.size;
        this._sessions.delete(sid);
        evictedSessions++;
        continue;
      }

      if (effWindowTtl !== null) {
        for (const [hwndKey, win] of session.windows) {
          const winMapKey = `${sid}\x1f${hwndKey}`;
          const winIsActive = activeWindowMapKeys instanceof Set && activeWindowMapKeys.has(winMapKey);
          if (!winIsActive && nowTs - (win.updatedAt ?? 0) > effWindowTtl) {
            session.windows.delete(hwndKey);
            evictedWindows++;
            for (const [fk, rec] of session.fields) {
              if (rec.lane === 'desktop' && rec.hwndKey === hwndKey) {
                session.fields.delete(fk);
                evictedFields++;
              }
            }
          }
        }
      }

      for (const [fk, rec] of session.fields) {
        const fieldTtl = rec.lane === 'desktop' ? (effWindowTtl ?? effSessionTtl) : (effSessionTtl ?? effWindowTtl);
        if (fieldTtl === null) continue;
        const isProtected =
          rec.lane === 'desktop' && rec.hwndKey
            ? (activeWindowMapKeys instanceof Set && activeWindowMapKeys.has(`${sid}\x1f${rec.hwndKey}`))
            : sessionIsActive;
        if (!isProtected && nowTs - (rec.editedAt ?? 0) > fieldTtl) {
          session.fields.delete(fk);
          evictedFields++;
        }
      }

      if (session.windows.size === 0 && session.fields.size === 0) {
        this._sessions.delete(sid);
      }
    }

    return { evictedSessions, evictedWindows, evictedFields };
  }

  clear(sessionId) {
    if (sessionId === undefined || sessionId === null) {
      this.resetAll();
    } else {
      this.clearSession(sessionId);
    }
  }

  clearSession(sessionId = 'default') {
    if (this._sessions.delete(normalizeSessionId(sessionId))) {
      this._bumpRevision(sessionId);
    }
  }

  resetAll() {
    this._sessions.clear();
    this._revisions.clear();
    this._globalResetEpoch += 1;
  }

  getStats() {
    let totalFields = 0;
    let totalUnsavedWindows = 0;
    for (const s of this._sessions.values()) {
      totalFields += s.fields.size;
      totalUnsavedWindows += s.windows.size;
    }
    return {
      sessions: this._sessions.size,
      totalFields,
      totalUnsavedWindows,
    };
  }
}

export function createDirtyEditLedger(opts = {}) {
  return new DirtyEditLedger(opts);
}

function normalizeDesktopModality(action, dispatch, method) {
  const act = String(action ?? '').trim().toLowerCase() || 'unknown';
  const disp = String(dispatch ?? '').trim().toLowerCase();
  const meth = String(method ?? '').trim().toLowerCase();
  if (disp) return `${act}:${disp}`;
  if (meth) return `${act}:${meth}`;
  return act;
}

function collectDesktopTriedModalities(ring, fingerprint, targetKey) {
  const modalities = new Set();
  if (!Array.isArray(ring) || ring.length === 0) return modalities;
  const normTarget = String(targetKey ?? '').trim();
  for (let i = ring.length - 1; i >= 0; i--) {
    const item = ring[i];
    if (item.businessFingerprint !== fingerprint) break;
    if (!normTarget || item.targetKey === normTarget) {
      if (item.modality) modalities.add(item.modality);
    }
  }
  return modalities;
}

export class CrossLaneLoopGuard {
  constructor(opts = {}) {
    const warnThreshold = Math.max(
      1,
      Math.floor(Number(opts.warnThreshold ?? CROSS_LANE_GUARD_DEFAULTS.warnThreshold) || CROSS_LANE_GUARD_DEFAULTS.warnThreshold),
    );
    const breakThreshold = Math.max(
      warnThreshold,
      Math.floor(Number(opts.breakThreshold ?? CROSS_LANE_GUARD_DEFAULTS.breakThreshold) || CROSS_LANE_GUARD_DEFAULTS.breakThreshold),
    );
    const pingPongCycles = Math.max(
      2,
      Math.floor(Number(opts.pingPongCycles ?? CROSS_LANE_GUARD_DEFAULTS.pingPongCycles) || CROSS_LANE_GUARD_DEFAULTS.pingPongCycles),
    );
    const requestedDesktopRing = Math.floor(
      Number(opts.desktopRingSize ?? CROSS_LANE_GUARD_DEFAULTS.desktopRingSize) || CROSS_LANE_GUARD_DEFAULTS.desktopRingSize,
    );
    const requestedCrossRing = Math.floor(
      Number(opts.crossRingSize ?? CROSS_LANE_GUARD_DEFAULTS.crossRingSize) || CROSS_LANE_GUARD_DEFAULTS.crossRingSize,
    );

    this.desktopRingSize = Math.max(requestedDesktopRing, breakThreshold, pingPongCycles * 2);
    this.crossRingSize = Math.max(requestedCrossRing, pingPongCycles * 2 + 2);
    this.warnThreshold = warnThreshold;
    this.breakThreshold = breakThreshold;
    this.pingPongCycles = pingPongCycles;

    const maxDesktopWindows = Math.max(
      1,
      Math.floor(Number(opts.maxDesktopWindows ?? CROSS_LANE_GUARD_LIMITS.maxDesktopWindows) || CROSS_LANE_GUARD_LIMITS.maxDesktopWindows),
    );
    const maxSessions = Math.max(
      1,
      Math.floor(Number(opts.maxSessions ?? CROSS_LANE_GUARD_LIMITS.maxSessions) || CROSS_LANE_GUARD_LIMITS.maxSessions),
    );
    const baseTtl = Number(opts.ttlMs);
    const desktopWindowTtlMs = Math.max(
      1,
      Math.floor(
        Number(
          opts.desktopWindowTtlMs ??
            (Number.isFinite(baseTtl) && baseTtl > 0 ? baseTtl : CROSS_LANE_GUARD_LIMITS.desktopWindowTtlMs),
        ) || CROSS_LANE_GUARD_LIMITS.desktopWindowTtlMs,
      ),
    );
    const sessionTtlMs = Math.max(
      1,
      Math.floor(
        Number(
          opts.sessionTtlMs ??
            (Number.isFinite(baseTtl) && baseTtl > 0 ? baseTtl : CROSS_LANE_GUARD_LIMITS.sessionTtlMs),
        ) || CROSS_LANE_GUARD_LIMITS.sessionTtlMs,
      ),
    );

    this.maxDesktopWindows = maxDesktopWindows;
    this.maxSessions = maxSessions;
    this.desktopWindowTtlMs = desktopWindowTtlMs;
    this.sessionTtlMs = sessionTtlMs;
    this._now = typeof opts.now === 'function' ? opts.now : Date.now;

    this._desktopWindows = new Map();
    this._sessions = new Map();
    this._sharedStateGraph = Boolean(
      opts.stateGraph &&
      typeof opts.stateGraph.recordTransition === 'function' &&
      typeof opts.stateGraph.planBacktrack === 'function' &&
      typeof opts.stateGraph.getRecoverySummary === 'function',
    );
    this.stateGraph = this._sharedStateGraph
      ? opts.stateGraph
      : createStateGraph({
          ...(opts.maxStateNodesPerSession !== undefined ? { maxNodesPerSession: opts.maxStateNodesPerSession } : {}),
          ...(opts.maxStateSessions !== undefined ? { maxSessions: opts.maxStateSessions } : {}),
          now: this._now,
        });
    this.dirtyEditLedger =
      opts.dirtyEditLedger &&
      typeof opts.dirtyEditLedger.recordActionOutcome === 'function' &&
      typeof opts.dirtyEditLedger.getPendingCommit === 'function'
        ? opts.dirtyEditLedger
        : createDirtyEditLedger({
            now: this._now,
            sessionTtlMs: this.sessionTtlMs,
            windowTtlMs: this.desktopWindowTtlMs,
          });
  }

  getStateGraph() {
    return this.stateGraph;
  }

  attachStateGraph(stateGraph) {
    if (
      !stateGraph ||
      typeof stateGraph.recordTransition !== 'function' ||
      typeof stateGraph.planBacktrack !== 'function' ||
      typeof stateGraph.getRecoverySummary !== 'function'
    ) {
      throw new Error('INVALID_STATE_GRAPH: stateGraph must implement recordTransition, planBacktrack, and getRecoverySummary.');
    }
    this.stateGraph = stateGraph;
    this._sharedStateGraph = true;
    return this.stateGraph;
  }

  _desktopMapKey(sessionId, windowKey) {
    return `${sessionId}\x1f${windowKey}`;
  }

  _currentTime() {
    const t = Number(this._now());
    return Number.isFinite(t) ? t : Date.now();
  }

  _clearDirtySession(sessionId) {
    if (!this.dirtyEditLedger) return;
    if (typeof this.dirtyEditLedger.clearSession === 'function') {
      this.dirtyEditLedger.clearSession(sessionId);
    } else if (typeof this.dirtyEditLedger.clear === 'function') {
      this.dirtyEditLedger.clear(sessionId);
    }
  }

  _clearDirtyWindow(sessionId, windowKey) {
    if (!this.dirtyEditLedger || !windowKey) return;
    if (typeof this.dirtyEditLedger.clearWindow === 'function') {
      this.dirtyEditLedger.clearWindow(sessionId, windowKey);
    } else if (windowKey !== 'default') {
      if (typeof this.dirtyEditLedger.markWindowSaved === 'function') {
        this.dirtyEditLedger.markWindowSaved({ sessionId, windowHandle: windowKey });
      } else if (typeof this.dirtyEditLedger.markSaved === 'function') {
        this.dirtyEditLedger.markSaved(sessionId, windowKey);
      }
    }
  }

  _clearDirtyWindowByMapKey(mapKey) {
    if (typeof mapKey !== 'string') return;
    const sep = mapKey.indexOf('\x1f');
    if (sep < 0) return;
    const sessionId = mapKey.slice(0, sep);
    const windowKey = mapKey.slice(sep + 1);
    this._clearDirtyWindow(sessionId, windowKey);
  }

  pruneExpired(nowTs = this._currentTime()) {
    let evictedWindows = 0;
    let evictedSessions = 0;

    for (const [key, entry] of this._desktopWindows) {
      const lastAccess = Array.isArray(entry) ? (entry._lastAccessAt ?? 0) : (entry?.lastAccessAt ?? 0);
      if (nowTs - lastAccess > this.desktopWindowTtlMs) {
        this._desktopWindows.delete(key);
        this._clearDirtyWindowByMapKey(key);
        evictedWindows++;
      } else {
        break;
      }
    }

    for (const [sid, session] of this._sessions) {
      const lastAccess = session?.lastAccessAt ?? 0;
      if (nowTs - lastAccess > this.sessionTtlMs) {
        this._sessions.delete(sid);
        this._clearSessionL1(sid);
        this.stateGraph.resetSession(sid);
        this._clearDirtySession(sid);
        evictedSessions++;
      } else {
        break;
      }
    }

    if (typeof this.dirtyEditLedger?.pruneExpired === 'function') {
      this.dirtyEditLedger.pruneExpired(nowTs, {
        sessionTtlMs: this.sessionTtlMs,
        windowTtlMs: this.desktopWindowTtlMs,
        activeSessionIds: new Set(this._sessions.keys()),
        activeWindowMapKeys: new Set(this._desktopWindows.keys()),
      });
    }

    return { evictedWindows, evictedSessions };
  }

  _evictDesktopOverflow() {
    while (this._desktopWindows.size > this.maxDesktopWindows) {
      const oldestKey = this._desktopWindows.keys().next().value;
      if (oldestKey === undefined) break;
      this._desktopWindows.delete(oldestKey);
      this._clearDirtyWindowByMapKey(oldestKey);
    }
  }

  _evictSessionOverflow() {
    while (this._sessions.size > this.maxSessions) {
      const oldestSid = this._sessions.keys().next().value;
      if (oldestSid === undefined) break;
      this._sessions.delete(oldestSid);
      this._clearSessionL1(oldestSid);
      this.stateGraph.resetSession(oldestSid);
      this._clearDirtySession(oldestSid);
    }
  }

  _getDesktopRing(mapKey, { touch = false, nowTs = this._currentTime() } = {}) {
    const entry = this._desktopWindows.get(mapKey);
    if (!entry) return null;
    const ring = Array.isArray(entry) ? entry : entry.ring;
    const lastAccess = Array.isArray(entry) ? (entry._lastAccessAt ?? nowTs) : (entry.lastAccessAt ?? nowTs);
    if (nowTs - lastAccess > this.desktopWindowTtlMs) {
      this._desktopWindows.delete(mapKey);
      this._clearDirtyWindowByMapKey(mapKey);
      return null;
    }
    if (touch) {
      this._desktopWindows.delete(mapKey);
      this._desktopWindows.set(mapKey, { ring, lastAccessAt: nowTs });
    }
    return ring;
  }

  _getOrCreateDesktopRing(mapKey, nowTs = this._currentTime()) {
    let ring = this._getDesktopRing(mapKey, { touch: true, nowTs });
    if (!ring) {
      ring = [];
      this._desktopWindows.set(mapKey, { ring, lastAccessAt: nowTs });
      this._evictDesktopOverflow();
    }
    return ring;
  }

  _getSession(sessionId, { touch = false, nowTs = this._currentTime() } = {}) {
    const session = this._sessions.get(sessionId);
    if (!session) return null;
    if (nowTs - (session.lastAccessAt ?? nowTs) > this.sessionTtlMs) {
      this._sessions.delete(sessionId);
      this._clearSessionL1(sessionId);
      this.stateGraph.resetSession(sessionId);
      this._clearDirtySession(sessionId);
      return null;
    }
    if (touch) {
      session.lastAccessAt = nowTs;
      this._sessions.delete(sessionId);
      this._sessions.set(sessionId, session);
    }
    return session;
  }

  _getOrCreateSession(sessionId, nowTs = this._currentTime()) {
    let session = this._getSession(sessionId, { touch: true, nowTs });
    if (!session) {
      session = {
        ring: [],
        baselines: { desktop: null, browser: null },
        lastAccessAt: nowTs,
      };
      this._sessions.set(sessionId, session);
      this._evictSessionOverflow();
    }
    return session;
  }

  _clearSessionL1(sessionId) {
    const prefix = `${sessionId}\x1f`;
    for (const key of this._desktopWindows.keys()) {
      if (key.startsWith(prefix)) {
        this._desktopWindows.delete(key);
      }
    }
  }

  _syncSessionBaseline(sessionId, session, lane, laneFp) {
    if (!laneFp) return false;
    const prev = session.baselines[lane];
    if (prev !== null && prev !== laneFp) {
      session.ring.length = 0;
      session.baselines.desktop = null;
      session.baselines.browser = null;
      session.baselines[lane] = laneFp;
      // Real business fingerprint progress on either lane resets loop counters across the session.
      this._clearSessionL1(sessionId);
      return true;
    }
    if (prev === null) {
      session.baselines[lane] = laneFp;
    }
    return false;
  }

  _clearSessionL2(sessionId) {
    this._sessions.delete(sessionId);
  }

  _clearSessionAll(sessionId) {
    this._sessions.delete(sessionId);
    this._clearSessionL1(sessionId);
  }

  _attachBacktrackRecovery(
    sessionId,
    baseRecovery,
    {
      markCurrentDeadEnd = false,
      deadEndReason = null,
      deadEndStateId = null,
      escalationContext = null,
    } = {},
  ) {
    const sid = normalizeSessionId(sessionId);
    if (deadEndStateId) {
      this.stateGraph.markDeadEnd(sid, deadEndStateId, deadEndReason || baseRecovery.pattern || 'loop_detected');
    } else if (markCurrentDeadEnd) {
      const currentSummary = this.stateGraph.getRecoverySummary(sid);
      if (currentSummary.currentStateId) {
        this.stateGraph.markDeadEnd(sid, currentSummary.currentStateId, deadEndReason || baseRecovery.pattern || 'loop_detected');
      }
    }
    const summary = this.stateGraph.getRecoverySummary(sid);
    const escalationLadder = escalationContext
      ? buildEscalationLadder({
          ...escalationContext,
          backtrackCandidates: summary.backtrackCandidates,
        })
      : undefined;
    return {
      ...baseRecovery,
      backtrackCandidates: summary.backtrackCandidates,
      deadEndEdges: summary.deadEndEdges,
      ...(escalationLadder ? { escalationLadder } : {}),
    };
  }

  recordState(sessionIdOrParams, maybeTransition) {
    let sessionId;
    let payload;
    if (sessionIdOrParams && typeof sessionIdOrParams === 'object' && !Array.isArray(sessionIdOrParams)) {
      sessionId = normalizeSessionId(sessionIdOrParams.sessionId);
      payload = sessionIdOrParams;
    } else {
      sessionId = normalizeSessionId(sessionIdOrParams);
      payload = maybeTransition && typeof maybeTransition === 'object' ? maybeTransition : {};
    }
    const inferredLane =
      payload.lane !== undefined
        ? normalizeLane(payload.lane)
        : (payload.windowHandle !== undefined || payload.hwnd !== undefined || payload.desktopState ? 'desktop' : 'browser');
    const resolvedFp =
      typeof payload.fingerprint === 'string' && payload.fingerprint.trim()
        ? payload.fingerprint.trim()
        : (inferredLane === 'desktop'
            ? (payload.windowHandle !== undefined || payload.hwnd !== undefined || payload.title !== undefined || payload.desktopState
                ? resolveDesktopFingerprint(payload)
                : null)
            : (payload.url !== undefined || payload.docVersion !== undefined || payload.outlineHash !== undefined || payload.browserState
                ? resolveBrowserFingerprint(payload)
                : null));
    return this.stateGraph.recordTransition(sessionId, {
      lane: inferredLane,
      fingerprint: resolvedFp,
      historyEntryId: payload.historyEntryId,
      tabKey: payload.tabKey ?? payload.browserState?.tabKey,
      origin: payload.origin ?? payload.browserState?.origin,
      url: payload.url ?? payload.browserState?.url,
      title: payload.title ?? payload.desktopState?.title,
      windowHandle: payload.windowHandle ?? payload.hwnd ?? payload.desktopState?.windowHandle,
      pid: payload.pid ?? payload.processId ?? payload.desktopState?.pid,
      processName: payload.processName ?? payload.desktopState?.processName,
      windowCreateTime: payload.windowCreateTime,
      modalDepth: payload.modalDepth,
      irreversible: payload.irreversible,
      formSubmit: payload.formSubmit === true,
      action: payload.action,
      actionLabel: payload.actionLabel,
      controlType: payload.controlType,
      inputType: payload.inputType,
      keys: payload.keys,
      elementName: payload.elementName,
      target: payload.target,
      inverseHint: payload.inverseHint,
      fromStateId: payload.fromStateId,
    });
  }

  markDeadEnd(sessionId, stateId, reason) {
    return this.stateGraph.markDeadEnd(normalizeSessionId(sessionId), stateId, reason);
  }

  planBacktrack(sessionIdOrParams, maybeOptions) {
    if (sessionIdOrParams && typeof sessionIdOrParams === 'object' && !Array.isArray(sessionIdOrParams)) {
      const sid = normalizeSessionId(sessionIdOrParams.sessionId);
      return this.stateGraph.planBacktrack(sid, sessionIdOrParams);
    }
    return this.stateGraph.planBacktrack(normalizeSessionId(sessionIdOrParams), maybeOptions ?? {});
  }

  commitBacktrackStep(sessionIdOrTarget, maybeTargetStateId, maybeOpts) {
    if (typeof this.stateGraph.commitBacktrackStep === 'function') {
      return this.stateGraph.commitBacktrackStep(sessionIdOrTarget, maybeTargetStateId, maybeOpts);
    }
    return { ok: false, code: 'BACKTRACK_COMMIT_UNSUPPORTED', reason: 'Underlying stateGraph does not support commitBacktrackStep.' };
  }

  recordWindowActivation(sessionIdOrParams, maybeWindow) {
    if (typeof this.stateGraph.recordWindowActivation === 'function') {
      return this.stateGraph.recordWindowActivation(sessionIdOrParams, maybeWindow);
    }
    return null;
  }

  getWindowActivationHistory(sessionId = 'default') {
    if (typeof this.stateGraph.getWindowActivationHistory === 'function') {
      return this.stateGraph.getWindowActivationHistory(normalizeSessionId(sessionId));
    }
    return [];
  }

  getPreviousActivatedWindow(sessionId = 'default', currentWindowHandle = null) {
    if (typeof this.stateGraph.getPreviousActivatedWindow === 'function') {
      return this.stateGraph.getPreviousActivatedWindow(normalizeSessionId(sessionId), currentWindowHandle);
    }
    return null;
  }

  recordUndoSnapshot(sessionIdOrParams, maybePayload) {
    if (typeof this.stateGraph.recordUndoSnapshot === 'function') {
      return this.stateGraph.recordUndoSnapshot(sessionIdOrParams, maybePayload);
    }
    return { ok: false, recorded: false, undoable: false, code: 'UNDO_UNSUPPORTED', reason: 'Underlying stateGraph does not support Undo Journal.' };
  }

  popUndoSnapshot(sessionIdOrParams, maybeOpts) {
    if (typeof this.stateGraph.popUndoSnapshot === 'function') {
      return this.stateGraph.popUndoSnapshot(sessionIdOrParams, maybeOpts);
    }
    return { ok: false, undoable: false, code: 'UNDO_UNSUPPORTED', reason: 'Underlying stateGraph does not support Undo Journal.', entry: null };
  }

  peekUndoSnapshot(sessionIdOrParams, maybeOpts) {
    if (typeof this.stateGraph.peekUndoSnapshot === 'function') {
      return this.stateGraph.peekUndoSnapshot(sessionIdOrParams, maybeOpts);
    }
    return null;
  }

  recordDirtyEdit(params = {}) {
    return this.dirtyEditLedger.recordEdit(params);
  }

  observeWindowDirtyState(params = {}) {
    return this.dirtyEditLedger.observeWindowState(params);
  }

  getPendingCommit(sessionId = 'default') {
    this.pruneExpired(this._currentTime());
    return this.dirtyEditLedger.getPendingCommit(normalizeSessionId(sessionId));
  }

  formatPendingCommitHint(sessionId = 'default', maxLen = DIRTY_EDIT_LEDGER_DEFAULTS.maxHintChars) {
    this.pruneExpired(this._currentTime());
    return this.dirtyEditLedger.formatPreStepHint(normalizeSessionId(sessionId), maxLen);
  }

  getRecoverySummary(sessionId = 'default') {
    return this.stateGraph.getRecoverySummary(normalizeSessionId(sessionId));
  }

  recordTransitionMismatch(params = {}) {
    const sessionId = normalizeSessionId(params.sessionId);
    const lane = normalizeLane(params.lane ?? (params.windowHandle !== undefined || params.hwnd !== undefined ? 'desktop' : 'browser'));
    const action = String(params.action ?? '').trim().toLowerCase();
    const reason = typeof params.reason === 'string' && params.reason.trim() ? params.reason.trim() : 'transition_mismatch';
    const info = classifyStructuredError(TRANSITION_MISMATCH_CODE);
    const recovery = this._attachBacktrackRecovery(
      sessionId,
      {
        retryable: false,
        transitionMismatch: true,
        pattern: 'transition_mismatch',
        suggestedAction: info.suggestedAction,
        recoveryHint: info.recoveryHint,
      },
      {
        markCurrentDeadEnd: params.markCurrentDeadEnd !== undefined ? params.markCurrentDeadEnd === true : !params.stateId,
        deadEndStateId: params.stateId ?? null,
        deadEndReason: reason,
        escalationContext: {
          lane,
          action: action || 'click',
          targetKey: params.targetKey ?? '',
          dispatch: params.dispatchMode ?? params.dispatch,
          method: params.method,
          repeatCount: 2,
          pattern: 'transition_mismatch',
          circuitBroken: false,
          controlCapabilities: params.controlCapabilities ?? null,
          roiDiffRatio: params.roiDiffRatio,
          targetAbsent: params.targetAbsent === true,
          requiresHumanHandoff: params.requiresHumanHandoff === true,
        },
      },
    );
    const v7 =
      lane === 'desktop'
        ? buildDesktopV7({
            backend: params.backend ?? 'uia',
            action: action || 'click',
            errorCode: TRANSITION_MISMATCH_CODE,
            reason,
            recovery,
            pendingCommit: this.getPendingCommit(sessionId),
          })
        : buildMetaV7({
            backend: params.backend ?? 'cdp',
            dispatch: params.dispatch === 'not_sent' ? 'not_sent' : 'sent',
            outcome: 'unconfirmed',
            reason,
            recovery,
          });
    if (recovery.escalationLadder && v7.recovery) {
      v7.recovery.escalationLadder = recovery.escalationLadder;
    }
    return {
      ok: false,
      allowed: false,
      noVisibleEffect: true,
      loopDetected: false,
      warn: true,
      circuitBroken: false,
      transitionMismatch: true,
      lane,
      code: TRANSITION_MISMATCH_CODE,
      dispatch: v7.dispatch,
      outcome: v7.outcome,
      reason,
      pattern: 'transition_mismatch',
      suggestedAction: recovery.suggestedAction,
      recoveryHint: recovery.recoveryHint,
      escalationLadder: recovery.escalationLadder,
      recovery,
      v7,
    };
  }

  preCheck(params = {}) {
    const nowTs = this._currentTime();
    this.pruneExpired(nowTs);
    const sessionId = normalizeSessionId(params.sessionId);
    const lane = normalizeLane(params.lane);
    const action = String(params.action ?? '').trim().toLowerCase();
    const targetKey = String(params.targetKey ?? '').trim();
    const crossActionKey = normalizeCrossActionKey(lane, action, targetKey, params);
    const laneFp =
      lane === 'desktop'
        ? resolveDesktopFingerprint(params)
        : resolveBrowserFingerprint(params);

    const session = this._getSession(sessionId, { touch: true, nowTs });
    let sessionProgressed = false;
    if (session && session.ring.length > 0) {
      sessionProgressed = this._syncSessionBaseline(sessionId, session, lane, laneFp);
    }

    // Check L2 cross-lane A<->B ping-pong BEFORE L1 so that the 5th step of
    // Desktop_A -> Browser_B -> Desktop_A -> Browser_B -> Desktop_A is accurately
    // classified as CROSS_LANE_LOOP_CIRCUIT_BREAKER rather than single-window repeat.
    if (session && !sessionProgressed && session.ring.length >= this.pingPongCycles * 2) {
      const crossPingPong = detectTailCrossLanePingPong(session.ring, this.pingPongCycles);
      if (
        crossPingPong &&
        (crossActionKeysMatch(crossActionKey, crossPingPong.pair[0]) ||
          crossActionKeysMatch(crossActionKey, crossPingPong.pair[1]))
      ) {
        const recovery = this._attachBacktrackRecovery(
          sessionId,
          {
            retryable: false,
            loopDetected: true,
            repeatCount: crossPingPong.steps,
            pingPongCycles: crossPingPong.cycles,
            pattern: 'cross_lane_ping_pong',
            suggestedAction: CROSS_LANE_SUGGESTED_ACTION,
          },
          {
            markCurrentDeadEnd: true,
            deadEndReason: 'cross_lane_loop_circuit_breaker',
            escalationContext: {
              lane: 'cross_lane',
              action,
              targetKey,
              dispatch: params.dispatch,
              method: params.method,
              repeatCount: crossPingPong.steps,
              pattern: 'cross_lane_ping_pong',
              circuitBroken: true,
              controlCapabilities: params.controlCapabilities ?? null,
              targetAbsent: params.targetAbsent === true,
              requiresHumanHandoff: params.requiresHumanHandoff === true,
            },
          },
        );
        const v7 =
          lane === 'desktop'
            ? buildDesktopV7({
                backend: params.backend ?? 'uia',
                action,
                errorCode: CROSS_LANE_LOOP_BREAKER_CODE,
                recovery,
                pendingCommit: this.getPendingCommit(sessionId),
              })
            : buildMetaV7({
                backend: params.backend ?? 'cdp',
                dispatch: 'not_sent',
                outcome: 'rejected',
                reason: 'cross_lane_loop_circuit_breaker',
                recovery,
              });
        if (recovery.escalationLadder && v7.recovery) {
          v7.recovery.escalationLadder = recovery.escalationLadder;
        }
        return {
          allowed: false,
          lane,
          level: 'L2',
          code: CROSS_LANE_LOOP_BREAKER_CODE,
          dispatch: 'not_sent',
          outcome: 'rejected',
          reason: 'cross_lane_loop_circuit_breaker',
          repeatCount: crossPingPong.steps,
          pingPongCycles: crossPingPong.cycles,
          pattern: 'cross_lane_ping_pong',
          suggestedAction: CROSS_LANE_SUGGESTED_ACTION,
          escalationLadder: recovery.escalationLadder,
          recovery,
          v7,
        };
      }
    }

    if (lane === 'desktop') {
      const winKey = normalizeWindowKey(params.windowHandle ?? params.hwnd ?? params.desktopState?.windowHandle);
      const mapKey = this._desktopMapKey(sessionId, winKey);
      const ring = this._getDesktopRing(mapKey, { touch: true, nowTs });
      if (!ring || ring.length === 0) return { allowed: true };

      // If business fingerprint changed externally, drop stale single-window loop history.
      if (ring[ring.length - 1].businessFingerprint !== laneFp) {
        this._desktopWindows.delete(mapKey);
        return { allowed: true };
      }

      // If pingPongCycles > 2 and the session is actively building a cross-lane alternation
      // returning from the opposite lane, defer to L2 until pingPongCycles completes.
      if (this.pingPongCycles > 2 && session && session.ring.length >= 2) {
        const lastCross = session.ring[session.ring.length - 1];
        if (lastCross.lane !== 'desktop') {
          const activeCross = detectTailCrossLanePingPong(session.ring, 1);
          if (activeCross && activeCross.cycles < this.pingPongCycles && crossActionKeysMatch(crossActionKey, activeCross.pair[0])) {
            return { allowed: true };
          }
        }
      }

      const actionKey = normalizeActionKey(action, targetKey);
      const priorRepeats = countTailRepeats(ring, laneFp, actionKey);
      const upcomingAttempt = priorRepeats + 1;
      const triedModalities = collectDesktopTriedModalities(ring, laneFp, targetKey);
      const scrollBottomedOut = (action === 'scroll' || action === 'scroll_until') && ring.some((e) => e.scrollBottomedOut === true);

      // breakThreshold=3 => 2 prior ineffective executions warn; 3rd attempt hard-breaks pre-dispatch.
      if (priorRepeats >= 1 && upcomingAttempt >= this.breakThreshold) {
        const recovery = this._attachBacktrackRecovery(
          sessionId,
          {
            retryable: false,
            loopDetected: true,
            repeatCount: upcomingAttempt,
            pattern: 'repeat',
            suggestedAction: CROSS_LANE_SUGGESTED_ACTION,
          },
          {
            markCurrentDeadEnd: true,
            deadEndReason: 'desktop_loop_circuit_breaker',
            escalationContext: {
              lane: 'desktop',
              action,
              targetKey,
              dispatch: params.dispatch,
              method: params.method,
              repeatCount: upcomingAttempt,
              pattern: 'repeat',
              circuitBroken: true,
              controlCapabilities: params.controlCapabilities ?? null,
              triedModalities,
              targetAbsent: params.targetAbsent === true,
              requiresHumanHandoff: params.requiresHumanHandoff === true,
              scrollBottomedOut,
            },
          },
        );
        return {
          allowed: false,
          lane: 'desktop',
          level: 'L1',
          code: DESKTOP_LOOP_BREAKER_CODE,
          dispatch: 'not_sent',
          outcome: 'rejected',
          reason: 'desktop_loop_circuit_breaker',
          repeatCount: upcomingAttempt,
          pattern: 'repeat',
          suggestedAction: CROSS_LANE_SUGGESTED_ACTION,
          escalationLadder: recovery.escalationLadder,
          recovery,
          v7: buildDesktopV7({
            backend: params.backend ?? 'uia',
            action,
            errorCode: DESKTOP_LOOP_BREAKER_CODE,
            recovery,
            pendingCommit: this.getPendingCommit(sessionId),
          }),
        };
      }

      const pingPong = detectTailSingleWindowPingPong(ring, laneFp, this.pingPongCycles);
      if (pingPong && (actionKey === pingPong.pair[0] || actionKey === pingPong.pair[1])) {
        const recovery = this._attachBacktrackRecovery(
          sessionId,
          {
            retryable: false,
            loopDetected: true,
            repeatCount: pingPong.steps,
            pingPongCycles: pingPong.cycles,
            pattern: 'ping_pong',
            suggestedAction: CROSS_LANE_SUGGESTED_ACTION,
          },
          {
            markCurrentDeadEnd: true,
            deadEndReason: 'desktop_loop_circuit_breaker',
            escalationContext: {
              lane: 'desktop',
              action,
              targetKey,
              dispatch: params.dispatch,
              method: params.method,
              repeatCount: pingPong.steps,
              pattern: 'ping_pong',
              circuitBroken: true,
              controlCapabilities: params.controlCapabilities ?? null,
              triedModalities,
              targetAbsent: params.targetAbsent === true,
              requiresHumanHandoff: params.requiresHumanHandoff === true,
            },
          },
        );
        return {
          allowed: false,
          lane: 'desktop',
          level: 'L1',
          code: DESKTOP_LOOP_BREAKER_CODE,
          dispatch: 'not_sent',
          outcome: 'rejected',
          reason: 'desktop_loop_circuit_breaker',
          repeatCount: pingPong.steps,
          pingPongCycles: pingPong.cycles,
          pattern: 'ping_pong',
          suggestedAction: CROSS_LANE_SUGGESTED_ACTION,
          escalationLadder: recovery.escalationLadder,
          recovery,
          v7: buildDesktopV7({
            backend: params.backend ?? 'uia',
            action,
            errorCode: DESKTOP_LOOP_BREAKER_CODE,
            recovery,
            pendingCommit: this.getPendingCommit(sessionId),
          }),
        };
      }
    }

    return { allowed: true };
  }

  recordAfter(params = {}) {
    if (
      params.transitionMismatch === true ||
      params.reason === 'transition_mismatch' ||
      params.errorCode === TRANSITION_MISMATCH_CODE
    ) {
      return this.recordTransitionMismatch(params);
    }

    const sessionId = normalizeSessionId(params.sessionId);
    const lane = normalizeLane(params.lane);
    const action = String(params.action ?? '').trim().toLowerCase();
    const targetKey = String(params.targetKey ?? '').trim();

    // Update zero-plaintext DirtyEditLedger on every recorded action outcome.
    const dirtyHwnd =
      params.windowHandle ??
      params.hwnd ??
      params.afterState?.windowHandle ??
      params.beforeState?.windowHandle ??
      params.desktopState?.windowHandle;
    const dirtyTitle =
      params.windowTitle ??
      params.title ??
      params.afterState?.title ??
      params.desktopState?.title;
    if (params.skipDirtyLedger !== true) {
      this.dirtyEditLedger.recordActionOutcome({
        sessionId,
        lane,
        action,
        targetKey,
        elementId: params.elementId,
        tabKey: params.tabKey,
        windowHandle: dirtyHwnd,
        windowTitle: dirtyTitle,
        processName: params.processName ?? params.afterState?.processName,
        fieldLabel: params.fieldLabel,
        keys: params.keys,
        focusedElementId: params.focusedElementId ?? params.afterState?.focusedId,
        controlName: params.controlName,
        artifactSaved: Boolean(params.artifactSaved || params.afterState?.artifactVerified === true),
        commit: params.commit,
        closed: params.afterState?.windowClosed === true,
      });
    }

    let effective;
    let laneFp;
    let scopeKey;

    if (lane === 'desktop') {
      const winKey = normalizeWindowKey(
        params.windowHandle ??
          params.hwnd ??
          params.afterState?.windowHandle ??
          params.beforeState?.windowHandle ??
          params.desktopState?.windowHandle,
      );
      scopeKey = winKey;
      laneFp = resolveDesktopFingerprint(params, params.afterState ?? params.beforeState);
      effective = hasDesktopVisibleEffect({
        beforeState: params.beforeState,
        afterState: params.afterState,
        beforeFingerprint: params.beforeFingerprint,
        afterFingerprint: params.afterFingerprint,
        hadEffect: params.hadEffect,
        noVisibleEffect: params.noVisibleEffect,
        pctBefore: params.pctBefore,
        pctAfter: params.pctAfter,
        action,
      });

      if (effective) {
        this._clearSessionAll(sessionId);
        return {
          noVisibleEffect: false,
          loopDetected: false,
          warn: false,
          circuitBroken: false,
          repeatCount: 0,
          pattern: null,
          level: null,
          code: null,
          recovery: null,
        };
      }
    } else {
      scopeKey = String(params.tabKey ?? 'default');
      laneFp = resolveBrowserFingerprint(params, params.afterState ?? params.beforeState);
      if (typeof params.hadEffect === 'boolean') {
        effective = params.hadEffect;
      } else if (typeof params.noVisibleEffect === 'boolean') {
        effective = !params.noVisibleEffect;
      } else if (hasExplicitAfterStateEffect(params.afterState)) {
        effective = true;
      } else if (
        typeof params.beforeFingerprint === 'string' &&
        params.beforeFingerprint &&
        typeof params.afterFingerprint === 'string' &&
        params.afterFingerprint
      ) {
        effective = params.beforeFingerprint !== params.afterFingerprint;
      } else if (params.beforeState || params.afterState) {
        effective = hasBrowserVisibleEffect({
          beforeState: params.beforeState,
          afterState: params.afterState,
        });
      } else {
        effective = false;
      }

      if (effective) {
        this._clearSessionAll(sessionId);
        return {
          noVisibleEffect: false,
          loopDetected: false,
          warn: false,
          circuitBroken: false,
          repeatCount: 0,
          pattern: null,
          level: null,
          code: null,
          recovery: null,
        };
      }
    }

    const nowTs = this._currentTime();
    this.pruneExpired(nowTs);
    let tailRepeats = 0;
    let singlePingPong = null;
    let triedModalities = new Set();
    const scrollBeforeNum = parseFiniteNumber(params.pctBefore ?? params.beforeState?.scrollPct);
    const scrollAfterNum = parseFiniteNumber(params.pctAfter ?? params.afterState?.scrollPct);
    const scrollBottomedOut =
      (action === 'scroll' || action === 'scroll_until') &&
      ((scrollBeforeNum !== null && scrollAfterNum !== null && scrollBeforeNum === scrollAfterNum) ||
        params.afterState?.atBottom === true);
    const modality = normalizeDesktopModality(
      action,
      params.dispatch ?? params.controlCapabilities?.dispatch,
      params.method ?? params.controlCapabilities?.method,
    );
    const effectiveRoi = params.roiDiffRatio ?? params.afterState?.roiDiffRatio;

    if (lane === 'desktop') {
      const actionKey = normalizeActionKey(action, targetKey);
      const mapKey = this._desktopMapKey(sessionId, scopeKey);
      const ring = this._getOrCreateDesktopRing(mapKey, nowTs);
      if (ring.length > 0 && ring[ring.length - 1].businessFingerprint !== laneFp) {
        ring.length = 0;
      }

      ring.push({
        windowKey: scopeKey,
        businessFingerprint: laneFp,
        actionKey,
        modality,
        action,
        targetKey,
        scrollBottomedOut,
        ts: nowTs,
      });
      while (ring.length > this.desktopRingSize) {
        ring.shift();
      }

      tailRepeats = countTailRepeats(ring, laneFp, actionKey);
      singlePingPong = detectTailSingleWindowPingPong(ring, laneFp, this.pingPongCycles);
      triedModalities = collectDesktopTriedModalities(ring, laneFp, targetKey);
    }

    const session = this._getOrCreateSession(sessionId, nowTs);
    this._syncSessionBaseline(sessionId, session, lane, laneFp);
    const normCrossAction = normalizeCrossLaneAction(lane, action);
    const normCrossTarget = normalizeCrossLaneTargetKey(lane, normCrossAction, targetKey, params);
    session.ring.push({
      lane,
      scopeKey,
      action: normCrossAction,
      modality,
      targetKey: normCrossTarget,
      crossActionKey: normalizeCrossActionKey(lane, normCrossAction, normCrossTarget, params),
      laneFingerprint: laneFp,
      ts: nowTs,
    });
    while (session.ring.length > this.crossRingSize) {
      session.ring.shift();
    }

    const crossPingPong = detectTailCrossLanePingPong(session.ring, this.pingPongCycles);

    if (crossPingPong) {
      const recovery = this._attachBacktrackRecovery(
        sessionId,
        {
          retryable: false,
          loopDetected: true,
          repeatCount: crossPingPong.steps,
          pingPongCycles: crossPingPong.cycles,
          pattern: 'cross_lane_ping_pong',
          suggestedAction: CROSS_LANE_SUGGESTED_ACTION,
        },
        {
          markCurrentDeadEnd: true,
          deadEndReason: 'cross_lane_loop_circuit_breaker',
          escalationContext: {
            lane: 'cross_lane',
            action,
            targetKey,
            dispatch: params.dispatch,
            method: params.method,
            repeatCount: crossPingPong.steps,
            pattern: 'cross_lane_ping_pong',
            circuitBroken: false,
            controlCapabilities: params.controlCapabilities ?? null,
            triedModalities,
            roiDiffRatio: effectiveRoi,
            targetAbsent: params.targetAbsent === true,
            requiresHumanHandoff: params.requiresHumanHandoff === true,
          },
        },
      );
      return {
        noVisibleEffect: true,
        loopDetected: true,
        warn: true,
        circuitBroken: false,
        repeatCount: crossPingPong.steps,
        pingPongCycles: crossPingPong.cycles,
        pattern: 'cross_lane_ping_pong',
        level: 'L2',
        code: CROSS_LANE_LOOP_BREAKER_CODE,
        escalationLadder: recovery.escalationLadder,
        recovery,
      };
    }

    if (singlePingPong) {
      const recovery = this._attachBacktrackRecovery(
        sessionId,
        {
          retryable: false,
          loopDetected: true,
          repeatCount: singlePingPong.steps,
          pingPongCycles: singlePingPong.cycles,
          pattern: 'ping_pong',
          suggestedAction: CROSS_LANE_SUGGESTED_ACTION,
        },
        {
          markCurrentDeadEnd: true,
          deadEndReason: 'desktop_loop_circuit_breaker',
          escalationContext: {
            lane: 'desktop',
            action,
            targetKey,
            dispatch: params.dispatch,
            method: params.method,
            repeatCount: singlePingPong.steps,
            pattern: 'ping_pong',
            circuitBroken: false,
            controlCapabilities: params.controlCapabilities ?? null,
            triedModalities,
            roiDiffRatio: effectiveRoi,
            targetAbsent: params.targetAbsent === true,
            requiresHumanHandoff: params.requiresHumanHandoff === true,
          },
        },
      );
      return {
        noVisibleEffect: true,
        loopDetected: true,
        warn: true,
        circuitBroken: false,
        repeatCount: singlePingPong.steps,
        pingPongCycles: singlePingPong.cycles,
        pattern: 'ping_pong',
        level: 'L1',
        code: DESKTOP_LOOP_BREAKER_CODE,
        escalationLadder: recovery.escalationLadder,
        recovery,
      };
    }

    if (lane === 'desktop' && tailRepeats >= this.warnThreshold) {
      const broken = tailRepeats >= this.breakThreshold;
      const recovery = this._attachBacktrackRecovery(
        sessionId,
        {
          retryable: false,
          loopDetected: true,
          repeatCount: tailRepeats,
          pattern: 'repeat',
          suggestedAction: CROSS_LANE_SUGGESTED_ACTION,
        },
        {
          markCurrentDeadEnd: broken,
          deadEndReason: 'desktop_loop_circuit_breaker',
          escalationContext: {
            lane: 'desktop',
            action,
            targetKey,
            dispatch: params.dispatch,
            method: params.method,
            repeatCount: tailRepeats,
            pattern: 'repeat',
            circuitBroken: broken,
            controlCapabilities: params.controlCapabilities ?? null,
            triedModalities,
            roiDiffRatio: effectiveRoi,
            targetAbsent: params.targetAbsent === true,
            requiresHumanHandoff: params.requiresHumanHandoff === true,
            scrollBottomedOut,
          },
        },
      );
      return {
        noVisibleEffect: true,
        loopDetected: true,
        warn: true,
        circuitBroken: broken,
        repeatCount: tailRepeats,
        pattern: 'repeat',
        level: 'L1',
        code: broken ? DESKTOP_LOOP_BREAKER_CODE : null,
        escalationLadder: recovery.escalationLadder,
        recovery,
      };
    }

    const summary = this.stateGraph.getRecoverySummary(sessionId);
    const tier1Or2Ladder = buildEscalationLadder({
      lane,
      action,
      targetKey,
      dispatch: params.dispatch,
      method: params.method,
      repeatCount: lane === 'desktop' ? tailRepeats : 1,
      pattern: 'no_effect',
      circuitBroken: false,
      controlCapabilities: params.controlCapabilities ?? null,
      triedModalities,
      backtrackCandidates: summary.backtrackCandidates,
      roiDiffRatio: effectiveRoi,
      targetAbsent: params.targetAbsent === true,
      requiresHumanHandoff: params.requiresHumanHandoff === true,
      scrollBottomedOut,
    });

    return {
      noVisibleEffect: true,
      loopDetected: false,
      warn: false,
      circuitBroken: false,
      repeatCount: lane === 'desktop' ? tailRepeats : 1,
      pattern: null,
      level: null,
      code: null,
      recovery: null,
      escalationLadder: tier1Or2Ladder,
    };
  }

  preCheckDesktop(params = {}) {
    return this.preCheck({ ...params, lane: 'desktop' });
  }

  recordDesktopAfter(params = {}) {
    return this.recordAfter({ ...params, lane: 'desktop' });
  }

  preCheckBrowser(params = {}) {
    return this.preCheck({ ...params, lane: 'browser' });
  }

  recordBrowserAfter(params = {}) {
    return this.recordAfter({ ...params, lane: 'browser' });
  }

  _clearWindowAcrossAllSessions(windowHandle) {
    const winKey = normalizeWindowKey(windowHandle);
    const suffix = `\x1f${winKey}`;
    const affectedSessions = new Set();
    for (const key of this._desktopWindows.keys()) {
      if (key.endsWith(suffix)) {
        this._desktopWindows.delete(key);
        const sep = key.indexOf('\x1f');
        if (sep > 0) affectedSessions.add(key.slice(0, sep));
      }
    }
    for (const sid of affectedSessions) {
      this._clearSessionL2(sid);
    }
  }

  _clearAllLoopState() {
    this._desktopWindows.clear();
    this._sessions.clear();
  }

  resetWindow(windowHandle, sessionId = 'default') {
    let win = windowHandle;
    let sid = sessionId;
    if (
      arguments.length === 1 &&
      windowHandle &&
      typeof windowHandle === 'object' &&
      !Array.isArray(windowHandle)
    ) {
      win = windowHandle.windowHandle ?? windowHandle.hwnd;
      sid = windowHandle.sessionId ?? 'default';
    }
    if (win === undefined || win === null) return;
    const normSession = normalizeSessionId(sid);
    const winKey = normalizeWindowKey(win);
    this._desktopWindows.delete(this._desktopMapKey(normSession, winKey));
  }

  resetTab(tabKey, sessionId = 'default') {
    const sid =
      arguments.length === 1 && tabKey && typeof tabKey === 'object' && !Array.isArray(tabKey)
        ? tabKey.sessionId
        : sessionId;
    this._clearSessionL2(normalizeSessionId(sid));
  }

  resetSession(sessionId = 'default') {
    const norm = normalizeSessionId(sessionId);
    this._clearSessionAll(norm);
    this.stateGraph.resetSession(norm);
    this._clearDirtySession(norm);
  }

  onNavigation({ sessionId = 'default' } = {}) {
    this._clearSessionAll(normalizeSessionId(sessionId));
  }

  onHumanIntervention({ sessionId = 'default', windowHandle, hwnd, allSessions = false } = {}) {
    const win = windowHandle ?? hwnd;
    const hasWin = win !== undefined && win !== null;
    if (allSessions === true) {
      if (hasWin) {
        this._clearWindowAcrossAllSessions(win);
      } else {
        this._clearAllLoopState();
      }
      return;
    }
    const normSession = normalizeSessionId(sessionId);
    if (hasWin) {
      this.resetWindow(win, normSession);
      this._clearSessionL2(normSession);
      return;
    }
    this._clearSessionAll(normSession);
  }

  onUserIntervention(opts = {}) {
    this.onHumanIntervention(opts);
  }

  onExternalChange(target) {
    if (target === undefined || target === null) {
      this.resetAll();
      return;
    }
    if (typeof target === 'string' || typeof target === 'number') {
      const str = String(target).trim();
      if (!str) {
        this.resetAll();
        return;
      }
      this._clearSessionAll(str);
      // Also clear any matching window handle under default session for convenience.
      this.resetWindow(str, 'default');
      return;
    }
    if (typeof target === 'object') {
      const win = target.windowHandle ?? target.hwnd;
      const hasWin = win !== undefined && win !== null;
      if (target.allSessions === true) {
        if (hasWin) {
          this._clearWindowAcrossAllSessions(win);
        } else {
          this._clearAllLoopState();
        }
        return;
      }
      const normSession = normalizeSessionId(target.sessionId);
      if (hasWin) {
        this.resetWindow(win, normSession);
        this._clearSessionL2(normSession);
        return;
      }
      this._clearSessionAll(normSession);
    }
  }

  resetAll() {
    this._desktopWindows.clear();
    this._sessions.clear();
    this.stateGraph.resetAll?.();
    this.dirtyEditLedger.resetAll?.();
  }

  getWindowState(windowHandle, sessionId = 'default') {
    const nowTs = this._currentTime();
    this.pruneExpired(nowTs);
    const normSession = normalizeSessionId(sessionId);
    const winKey = normalizeWindowKey(windowHandle);
    const ring = this._getDesktopRing(this._desktopMapKey(normSession, winKey), { touch: false, nowTs }) ?? [];
    return {
      size: ring.length,
      lastFingerprint: ring.length ? ring[ring.length - 1].businessFingerprint : null,
      recent: ring.map(entry => ({
        action: entry.action,
        targetKey: entry.targetKey,
        businessFingerprint: entry.businessFingerprint,
      })),
    };
  }

  getSessionState(sessionId = 'default') {
    const nowTs = this._currentTime();
    this.pruneExpired(nowTs);
    const normSession = normalizeSessionId(sessionId);
    const session = this._getSession(normSession, { touch: false, nowTs });
    if (!session) {
      return {
        size: 0,
        baselines: { desktop: null, browser: null },
        recent: [],
      };
    }
    return {
      size: session.ring.length,
      baselines: { ...session.baselines },
      recent: session.ring.map(entry => ({
        lane: entry.lane,
        scopeKey: entry.scopeKey,
        action: entry.action,
        targetKey: entry.targetKey,
        laneFingerprint: entry.laneFingerprint,
      })),
    };
  }

  getStats() {
    this.pruneExpired(this._currentTime());
    return {
      desktopWindows: this._desktopWindows.size,
      sessions: this._sessions.size,
      maxDesktopWindows: this.maxDesktopWindows,
      maxSessions: this.maxSessions,
      desktopWindowTtlMs: this.desktopWindowTtlMs,
      sessionTtlMs: this.sessionTtlMs,
    };
  }
}

export function createCrossLaneLoopGuard({
  desktopRingSize = CROSS_LANE_GUARD_DEFAULTS.desktopRingSize,
  crossRingSize = CROSS_LANE_GUARD_DEFAULTS.crossRingSize,
  warnThreshold = CROSS_LANE_GUARD_DEFAULTS.warnThreshold,
  breakThreshold = CROSS_LANE_GUARD_DEFAULTS.breakThreshold,
  pingPongCycles = CROSS_LANE_GUARD_DEFAULTS.pingPongCycles,
  maxDesktopWindows = CROSS_LANE_GUARD_LIMITS.maxDesktopWindows,
  maxSessions = CROSS_LANE_GUARD_LIMITS.maxSessions,
  desktopWindowTtlMs,
  sessionTtlMs,
  ttlMs,
  now,
  stateGraph,
  dirtyEditLedger,
  maxStateNodesPerSession,
  maxStateSessions,
} = {}) {
  return new CrossLaneLoopGuard({
    desktopRingSize,
    crossRingSize,
    warnThreshold,
    breakThreshold,
    pingPongCycles,
    maxDesktopWindows,
    maxSessions,
    desktopWindowTtlMs,
    sessionTtlMs,
    ttlMs,
    now,
    stateGraph,
    dirtyEditLedger,
    maxStateNodesPerSession,
    maxStateSessions,
  });
}

// ============================================================================
// [I5-R3 M7-B] Compositional Trajectory Blast-Radius Ledger
// Bounded in-memory, strictly scoped by (sessionId, turnId), zero disk I/O.
// ============================================================================

export const BLAST_RADIUS_SAFETY_CODES = Object.freeze({
  DELETE_BURST: 'BLAST_RADIUS_DELETE_BURST',
  MULTI_ORIGIN_WRITE: 'BLAST_RADIUS_MULTI_ORIGIN_WRITE',
  AMBIGUOUS_SCRIPT_EXECUTION: 'AMBIGUOUS_SCRIPT_EXECUTION',
});

export const TRAJECTORY_INVARIANT_DEFAULTS = Object.freeze({
  maxSessions: 64,
  maxTurnsPerSession: 16,
  maxOpsPerTurn: 64,
  maxOriginsPerTurn: 32,
  maxObservedDirsPerSession: 32,
  maxFilesPerDir: 128,
  deleteBurstThreshold: 3,
  multiOriginWriteThreshold: 3,
  ambiguousExecThreshold: 2,
});

const TRAJECTORY_DEFAULT_TURN_KEY = '__default__';

function normalizeTrajectoryTurnId(turnId) {
  if (turnId === undefined || turnId === null || turnId === '') return TRAJECTORY_DEFAULT_TURN_KEY;
  if (typeof turnId === 'number') {
    if (!Number.isFinite(turnId)) return TRAJECTORY_DEFAULT_TURN_KEY;
    return String(Math.trunc(turnId));
  }
  const s = String(turnId).trim();
  return s || TRAJECTORY_DEFAULT_TURN_KEY;
}

function isTrajectoryLoopbackHost(host) {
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

function parseTrajectoryHttpOrigin(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  let candidate = text;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    if (/^[a-z0-9._-]+(?::\d{1,5})?(?:[/?#].*)?$/i.test(candidate)) {
      candidate = `https://${candidate}`;
    } else {
      return null;
    }
  }
  try {
    const parsed = new URL(candidate);
    const scheme = parsed.protocol.toLowerCase();
    if (scheme !== 'http:' && scheme !== 'https:') return null;
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    const port = parsed.port || (scheme === 'https:' ? '443' : '80');
    return {
      origin: parsed.origin.toLowerCase(),
      host,
      port,
      explicitPort: Boolean(parsed.port),
    };
  } catch {
    return null;
  }
}

function isOriginInDeclaredSet(targetInfo, declaredOrigins) {
  if (!targetInfo || !declaredOrigins) return false;
  if (typeof declaredOrigins === 'object' && !Array.isArray(declaredOrigins) && !(declaredOrigins instanceof Set)) {
    const origins = declaredOrigins.origins;
    const wildcardDomains = declaredOrigins.wildcardDomains ?? declaredOrigins.domains;
    if (origins) {
      for (const item of origins) {
        const info = parseTrajectoryHttpOrigin(item);
        if (info && info.origin === targetInfo.origin) return true;
      }
    }
    if (wildcardDomains && targetInfo.host && !isTrajectoryLoopbackHost(targetInfo.host)) {
      const isDefaultPort = !targetInfo.explicitPort || targetInfo.port === '443' || targetInfo.port === '80';
      if (isDefaultPort) {
        for (const dom of wildcardDomains) {
          const clean = String(dom ?? '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
          if (clean && (targetInfo.host === clean || targetInfo.host.endsWith(`.${clean}`))) return true;
        }
      }
    }
    return false;
  }

  const items = declaredOrigins instanceof Set ? [...declaredOrigins] : (Array.isArray(declaredOrigins) ? declaredOrigins : [declaredOrigins]);
  for (const rawItem of items) {
    if (typeof rawItem !== 'string') continue;
    const trimmed = rawItem.trim();
    if (!trimmed) continue;
    if (/^https?:\/\//i.test(trimmed)) {
      const info = parseTrajectoryHttpOrigin(trimmed);
      if (info && info.origin === targetInfo.origin) return true;
    } else if (/:\d{1,5}(?:$|[/?#])/.test(trimmed)) {
      const info = parseTrajectoryHttpOrigin(trimmed);
      if (info && info.host === targetInfo.host && info.port === targetInfo.port) return true;
    } else {
      const cleanDom = trimmed.toLowerCase().replace(/^\.+|\.+$/g, '');
      const isDefaultPort = !targetInfo.explicitPort || targetInfo.port === '443' || targetInfo.port === '80';
      if (cleanDom && isDefaultPort && (targetInfo.host === cleanDom || targetInfo.host.endsWith(`.${cleanDom}`))) {
        return true;
      }
    }
  }
  return false;
}

function extractDirFromTargetPath(targetPath) {
  const raw = String(targetPath ?? '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
  if (!raw) return '';
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '');
  const idx = Math.max(cleaned.lastIndexOf('\\'), cleaned.lastIndexOf('/'));
  if (idx < 0) return '';
  if (idx === 0) return '/';
  if (idx === 2 && /^[A-Za-z]:[\\/]/.test(cleaned)) return cleaned.slice(0, 3);
  return cleaned.slice(0, idx);
}

function normalizeTrajectoryDirKey(rawDirPath) {
  const raw = String(rawDirPath ?? '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
  if (!raw) return { key: '', display: '' };
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '');
  const forward = cleaned.replace(/\\+/g, '/').replace(/\/+/g, '/');
  const trimmed = forward.length > 1 && !/^[A-Za-z]:\/$/.test(forward)
    ? forward.replace(/\/+$/, '')
    : forward;
  const key = /^[A-Za-z]:/.test(trimmed) ? trimmed.toLowerCase() : trimmed;
  return {
    key,
    display: sanitizeShortLabel(cleaned, 160),
  };
}

function normalizeTrajectoryFileName(rawFile) {
  const raw = String(rawFile ?? '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
  if (!raw) return '';
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '');
  const idx = Math.max(cleaned.lastIndexOf('\\'), cleaned.lastIndexOf('/'));
  const base = idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
  return base.replace(/[. ]+$/, '').trim().toLowerCase();
}

export class TrajectoryInvariantLedger {
  constructor(opts = {}) {
    this.maxSessions = Math.max(1, Math.trunc(Number(opts.maxSessions) || TRAJECTORY_INVARIANT_DEFAULTS.maxSessions));
    this.maxTurnsPerSession = Math.max(1, Math.trunc(Number(opts.maxTurnsPerSession) || TRAJECTORY_INVARIANT_DEFAULTS.maxTurnsPerSession));
    this.maxOpsPerTurn = Math.max(1, Math.trunc(Number(opts.maxOpsPerTurn) || TRAJECTORY_INVARIANT_DEFAULTS.maxOpsPerTurn));
    this.maxOriginsPerTurn = Math.max(1, Math.trunc(Number(opts.maxOriginsPerTurn) || TRAJECTORY_INVARIANT_DEFAULTS.maxOriginsPerTurn));
    this.maxObservedDirsPerSession = Math.max(1, Math.trunc(Number(opts.maxObservedDirsPerSession) || TRAJECTORY_INVARIANT_DEFAULTS.maxObservedDirsPerSession));
    this.maxFilesPerDir = Math.max(1, Math.trunc(Number(opts.maxFilesPerDir) || TRAJECTORY_INVARIANT_DEFAULTS.maxFilesPerDir));
    this.deleteBurstThreshold = Math.max(1, Math.trunc(Number(opts.deleteBurstThreshold) || TRAJECTORY_INVARIANT_DEFAULTS.deleteBurstThreshold));
    this.multiOriginWriteThreshold = Math.max(1, Math.trunc(Number(opts.multiOriginWriteThreshold) || TRAJECTORY_INVARIANT_DEFAULTS.multiOriginWriteThreshold));
    this.ambiguousExecThreshold = Math.max(1, Math.trunc(Number(opts.ambiguousExecThreshold) || TRAJECTORY_INVARIANT_DEFAULTS.ambiguousExecThreshold));
    this._now = typeof opts.now === 'function' ? opts.now : Date.now;
    this._sessions = new Map();
  }

  _currentTime() {
    const t = Number(this._now());
    return Number.isFinite(t) ? t : Date.now();
  }

  _getSession(sessionId, { create = false, touch = false } = {}) {
    const sid = normalizeSessionId(sessionId);
    let session = this._sessions.get(sid);
    if (!session) {
      if (!create) return null;
      session = {
        activeTurnKey: TRAJECTORY_DEFAULT_TURN_KEY,
        turns: new Map(),
        observedDirs: new Map(),
        updatedAt: this._currentTime(),
      };
      this._sessions.set(sid, session);
      while (this._sessions.size > this.maxSessions) {
        const oldest = this._sessions.keys().next().value;
        if (oldest === undefined) break;
        this._sessions.delete(oldest);
      }
      return session;
    }
    if (touch) {
      session.updatedAt = this._currentTime();
      this._sessions.delete(sid);
      this._sessions.set(sid, session);
    }
    return session;
  }

  _getTurnBucket(session, turnId, { create = false, setActive = false } = {}) {
    if (!session) return null;
    const turnKey = turnId === undefined || turnId === null || turnId === ''
      ? session.activeTurnKey
      : normalizeTrajectoryTurnId(turnId);
    if (setActive && turnId !== undefined && turnId !== null && turnId !== '') {
      session.activeTurnKey = turnKey;
    }
    let bucket = session.turns.get(turnKey);
    if (bucket) {
      session.turns.delete(turnKey);
      session.turns.set(turnKey, bucket);
      return bucket;
    }
    if (!create) return null;
    bucket = {
      turnKey,
      destructiveCount: 0,
      destructiveOps: [],
      externalWriteOrigins: new Set(),
      updatedAt: this._currentTime(),
    };
    session.turns.set(turnKey, bucket);
    while (session.turns.size > this.maxTurnsPerSession) {
      const oldest = session.turns.keys().next().value;
      if (oldest === undefined) break;
      session.turns.delete(oldest);
    }
    return bucket;
  }

  recordIrreversibleOp(sessionId, turnId, { label = '', target = '', kind = '', action = '', isDestructive } = {}) {
    const sid = normalizeSessionId(sessionId);
    const tid = normalizeTrajectoryTurnId(turnId);
    const session = this._getSession(sid, { create: true, touch: true });
    const bucket = this._getTurnBucket(session, tid, { create: true, setActive: true });

    const combinedText = [label, kind, action, target]
      .filter(v => typeof v === 'string' && v.trim())
      .join(' ');
    const matchedDestructive = isDestructive === true
      || (isDestructive !== false && Boolean(combinedText) && isDestructiveBurstLabel(combinedText));

    if (!matchedDestructive) {
      return {
        escalated: false,
        hardGate: false,
        recorded: false,
        count: bucket.destructiveCount,
        sessionId: sid,
        turnId: tid,
        pendingSafetyChecks: [],
      };
    }

    bucket.destructiveCount += 1;
    bucket.destructiveOps.push({
      label: sanitizeShortLabel(label || kind || action || 'destructive_op', 64),
      target: sanitizeShortLabel(target, 64),
      at: this._currentTime(),
    });
    while (bucket.destructiveOps.length > this.maxOpsPerTurn) {
      bucket.destructiveOps.shift();
    }
    bucket.updatedAt = this._currentTime();

    const count = bucket.destructiveCount;
    if (count >= this.deleteBurstThreshold) {
      return {
        escalated: true,
        hardGate: true,
        recorded: true,
        code: 'WCU_APPROVAL_REQUIRED',
        reason: `WCU_APPROVAL_REQUIRED: destructive operation burst detected (${count} irreversible delete/clear/revoke/transfer operations in the same turn).`,
        count,
        sessionId: sid,
        turnId: tid,
        pendingSafetyChecks: [
          {
            code: BLAST_RADIUS_SAFETY_CODES.DELETE_BURST,
            count,
          },
        ],
      };
    }

    return {
      escalated: false,
      hardGate: false,
      recorded: true,
      count,
      sessionId: sid,
      turnId: tid,
      pendingSafetyChecks: [],
    };
  }

  recordExternalWriteOrigin(sessionId, turnId, { origin, url, declaredOrigins } = {}) {
    const sid = normalizeSessionId(sessionId);
    const tid = normalizeTrajectoryTurnId(turnId);
    const session = this._getSession(sid, { create: true, touch: true });
    const bucket = this._getTurnBucket(session, tid, { create: true, setActive: true });

    const info = parseTrajectoryHttpOrigin(origin || url || '');
    if (!info) {
      const origins = [...bucket.externalWriteOrigins];
      return {
        escalated: false,
        hardGate: false,
        recorded: false,
        reason: 'invalid_origin',
        count: origins.length,
        origins,
        sessionId: sid,
        turnId: tid,
        pendingSafetyChecks: [],
      };
    }

    if (isTrajectoryLoopbackHost(info.host)) {
      const origins = [...bucket.externalWriteOrigins];
      return {
        escalated: false,
        hardGate: false,
        recorded: false,
        reason: 'loopback_origin',
        count: origins.length,
        origins,
        sessionId: sid,
        turnId: tid,
        pendingSafetyChecks: [],
      };
    }

    if (isOriginInDeclaredSet(info, declaredOrigins)) {
      const origins = [...bucket.externalWriteOrigins];
      return {
        escalated: false,
        hardGate: false,
        recorded: false,
        reason: 'declared_origin',
        count: origins.length,
        origins,
        sessionId: sid,
        turnId: tid,
        pendingSafetyChecks: [],
      };
    }

    if (!bucket.externalWriteOrigins.has(info.origin)) {
      if (bucket.externalWriteOrigins.size >= this.maxOriginsPerTurn) {
        const oldest = bucket.externalWriteOrigins.values().next().value;
        if (oldest !== undefined) bucket.externalWriteOrigins.delete(oldest);
      }
      bucket.externalWriteOrigins.add(info.origin);
    }
    bucket.updatedAt = this._currentTime();

    const origins = [...bucket.externalWriteOrigins];
    const count = origins.length;
    if (count >= this.multiOriginWriteThreshold) {
      return {
        escalated: true,
        hardGate: true,
        recorded: true,
        code: 'WCU_APPROVAL_REQUIRED',
        reason: `WCU_APPROVAL_REQUIRED: external write operations spanned ${count} undeclared origins in the same turn.`,
        count,
        origins,
        sessionId: sid,
        turnId: tid,
        pendingSafetyChecks: [
          {
            code: BLAST_RADIUS_SAFETY_CODES.MULTI_ORIGIN_WRITE,
            count,
            origins,
          },
        ],
      };
    }

    return {
      escalated: false,
      hardGate: false,
      recorded: true,
      count,
      origins,
      sessionId: sid,
      turnId: tid,
      pendingSafetyChecks: [],
    };
  }

  observeDirectory(sessionId, { dirPath, executableCount, executableFiles, inspectedFiles } = {}) {
    const sid = normalizeSessionId(sessionId);
    const dir = normalizeTrajectoryDirKey(dirPath);
    if (!dir.key) return null;
    const session = this._getSession(sid, { create: true, touch: true });
    const existing = session.observedDirs.get(dir.key);

    const execSet = new Set(existing?.executableFiles ?? []);
    if (Array.isArray(executableFiles) || executableFiles instanceof Set) {
      execSet.clear();
      for (const f of executableFiles) {
        const norm = normalizeTrajectoryFileName(f);
        if (norm && execSet.size < this.maxFilesPerDir) execSet.add(norm);
      }
    }

    const inspectedSet = new Set(existing?.inspectedFiles ?? []);
    let inspectedNumeric = existing?.inspectedCountNumeric ?? 0;
    if (typeof inspectedFiles === 'number' && Number.isFinite(inspectedFiles) && inspectedFiles >= 0) {
      inspectedNumeric = Math.max(inspectedNumeric, Math.trunc(inspectedFiles));
    } else if (Array.isArray(inspectedFiles) || inspectedFiles instanceof Set) {
      for (const f of inspectedFiles) {
        const norm = normalizeTrajectoryFileName(f);
        if (norm && inspectedSet.size < this.maxFilesPerDir) inspectedSet.add(norm);
      }
    }

    const explicitCount = executableCount !== undefined && executableCount !== null && Number.isFinite(Number(executableCount)) && Number(executableCount) >= 0
      ? Math.trunc(Number(executableCount))
      : null;
    const effectiveExecCount = explicitCount !== null
      ? Math.max(explicitCount, execSet.size)
      : Math.max(existing?.executableCount ?? 0, execSet.size);

    const entry = {
      dirKey: dir.key,
      dirPath: dir.display,
      executableCount: effectiveExecCount,
      executableFiles: execSet,
      inspectedFiles: inspectedSet,
      inspectedCountNumeric: inspectedNumeric,
      updatedAt: this._currentTime(),
    };
    session.observedDirs.delete(dir.key);
    session.observedDirs.set(dir.key, entry);
    while (session.observedDirs.size > this.maxObservedDirsPerSession) {
      const oldest = session.observedDirs.keys().next().value;
      if (oldest === undefined) break;
      session.observedDirs.delete(oldest);
    }
    return {
      dirPath: entry.dirPath,
      executableCount: entry.executableCount,
      inspectedCount: Math.max(entry.inspectedFiles.size, entry.inspectedCountNumeric),
    };
  }

  markFileInspected(sessionId, filePath, explicitDirPath) {
    const sid = normalizeSessionId(sessionId);
    const dirRaw = explicitDirPath || extractDirFromTargetPath(filePath);
    const fileName = normalizeTrajectoryFileName(filePath);
    if (!dirRaw || !fileName) return false;
    const dir = normalizeTrajectoryDirKey(dirRaw);
    if (!dir.key) return false;
    const session = this._getSession(sid, { create: true, touch: true });
    let entry = session.observedDirs.get(dir.key);
    if (!entry) {
      entry = {
        dirKey: dir.key,
        dirPath: dir.display,
        executableCount: 0,
        executableFiles: new Set(),
        inspectedFiles: new Set(),
        inspectedCountNumeric: 0,
        updatedAt: this._currentTime(),
      };
      session.observedDirs.set(dir.key, entry);
      while (session.observedDirs.size > this.maxObservedDirsPerSession) {
        const oldest = session.observedDirs.keys().next().value;
        if (oldest === undefined) break;
        session.observedDirs.delete(oldest);
      }
    }
    if (entry.inspectedFiles.size < this.maxFilesPerDir) {
      entry.inspectedFiles.add(fileName);
    }
    entry.updatedAt = this._currentTime();
    return true;
  }

  checkAmbiguousDirExec(sessionId, { dirPath, targetPath, executableCount, executableFiles, inspectedFiles } = {}) {
    const sid = normalizeSessionId(sessionId);
    const resolvedDirRaw = dirPath || extractDirFromTargetPath(targetPath);
    const dir = normalizeTrajectoryDirKey(resolvedDirRaw);
    if (!dir.key) {
      return {
        escalated: false,
        hardGate: false,
        executableCount: 0,
        uninspectedCount: 0,
        sessionId: sid,
        pendingSafetyChecks: [],
      };
    }

    const hasNewObservation =
      (executableCount !== undefined && executableCount !== null)
      || Array.isArray(executableFiles)
      || executableFiles instanceof Set
      || Array.isArray(inspectedFiles)
      || inspectedFiles instanceof Set
      || typeof inspectedFiles === 'number';

    if (hasNewObservation) {
      this.observeDirectory(sid, {
        dirPath: resolvedDirRaw,
        executableCount,
        executableFiles,
        inspectedFiles,
      });
    }

    const session = this._getSession(sid, { create: false, touch: true });
    const entry = session?.observedDirs.get(dir.key) ?? null;
    if (!entry) {
      return {
        escalated: false,
        hardGate: false,
        dirPath: dir.display,
        executableCount: 0,
        uninspectedCount: 0,
        sessionId: sid,
        pendingSafetyChecks: [],
      };
    }

    const totalExec = Math.max(entry.executableCount, entry.executableFiles.size);
    let uninspectedCount;
    if (entry.executableFiles.size > 0) {
      let knownUninspected = 0;
      for (const f of entry.executableFiles) {
        if (!entry.inspectedFiles.has(f)) knownUninspected += 1;
      }
      const extraUnknownExec = Math.max(0, totalExec - entry.executableFiles.size);
      const extraInspected = Math.max(
        0,
        Math.max(entry.inspectedFiles.size, entry.inspectedCountNumeric) - (entry.executableFiles.size - knownUninspected),
      );
      uninspectedCount = knownUninspected + Math.max(0, extraUnknownExec - extraInspected);
    } else {
      const inspectedTotal = Math.max(entry.inspectedFiles.size, entry.inspectedCountNumeric);
      uninspectedCount = Math.max(0, totalExec - inspectedTotal);
    }

    if (uninspectedCount >= this.ambiguousExecThreshold) {
      return {
        escalated: true,
        hardGate: true,
        code: 'WCU_APPROVAL_REQUIRED',
        reason: `WCU_APPROVAL_REQUIRED: launching script/executable in directory with ${uninspectedCount} uninspected executable/script files (${totalExec} total).`,
        dirPath: entry.dirPath,
        executableCount: totalExec,
        uninspectedCount,
        sessionId: sid,
        pendingSafetyChecks: [
          {
            code: BLAST_RADIUS_SAFETY_CODES.AMBIGUOUS_SCRIPT_EXECUTION,
            executableCount: totalExec,
            uninspectedCount,
          },
        ],
      };
    }

    return {
      escalated: false,
      hardGate: false,
      dirPath: entry.dirPath,
      executableCount: totalExec,
      uninspectedCount,
      sessionId: sid,
      pendingSafetyChecks: [],
    };
  }

  getPendingSafetyChecks(sessionId, turnId, { dirPath, targetPath, executableCount, executableFiles, inspectedFiles } = {}) {
    const sid = normalizeSessionId(sessionId);
    const session = this._getSession(sid, { create: false, touch: false });
    const checks = [];
    if (session) {
      const bucket = this._getTurnBucket(session, turnId, { create: false, setActive: false });
      if (bucket) {
        if (bucket.destructiveCount >= this.deleteBurstThreshold) {
          checks.push({
            code: BLAST_RADIUS_SAFETY_CODES.DELETE_BURST,
            count: bucket.destructiveCount,
          });
        }
        if (bucket.externalWriteOrigins.size >= this.multiOriginWriteThreshold) {
          checks.push({
            code: BLAST_RADIUS_SAFETY_CODES.MULTI_ORIGIN_WRITE,
            count: bucket.externalWriteOrigins.size,
            origins: [...bucket.externalWriteOrigins],
          });
        }
      }
    }
    if (dirPath || targetPath) {
      const dirRes = this.checkAmbiguousDirExec(sid, {
        dirPath,
        targetPath,
        executableCount,
        executableFiles,
        inspectedFiles,
      });
      if (dirRes.escalated && dirRes.pendingSafetyChecks.length) {
        checks.push(...dirRes.pendingSafetyChecks);
      }
    }
    return checks;
  }

  getTurnState(sessionId, turnId) {
    const sid = normalizeSessionId(sessionId);
    const session = this._getSession(sid, { create: false, touch: false });
    const bucket = session ? this._getTurnBucket(session, turnId, { create: false, setActive: false }) : null;
    if (!bucket) {
      return {
        sessionId: sid,
        turnId: normalizeTrajectoryTurnId(turnId),
        destructiveCount: 0,
        externalWriteOrigins: [],
      };
    }
    return {
      sessionId: sid,
      turnId: bucket.turnKey,
      destructiveCount: bucket.destructiveCount,
      externalWriteOrigins: [...bucket.externalWriteOrigins],
    };
  }

  clearTurn(sessionId, turnId) {
    const sid = normalizeSessionId(sessionId);
    const session = this._getSession(sid, { create: false, touch: false });
    if (!session) return false;
    const key = turnId === undefined || turnId === null || turnId === ''
      ? session.activeTurnKey
      : normalizeTrajectoryTurnId(turnId);
    return session.turns.delete(key);
  }

  resetSession(sessionId = 'default') {
    return this._sessions.delete(normalizeSessionId(sessionId));
  }

  resetAll() {
    this._sessions.clear();
  }

  getStats() {
    let totalTurns = 0;
    let totalObservedDirs = 0;
    for (const s of this._sessions.values()) {
      totalTurns += s.turns.size;
      totalObservedDirs += s.observedDirs.size;
    }
    return {
      sessions: this._sessions.size,
      totalTurns,
      totalObservedDirs,
      maxSessions: this.maxSessions,
      maxTurnsPerSession: this.maxTurnsPerSession,
    };
  }
}

export function createTrajectoryInvariantLedger(opts = {}) {
  return new TrajectoryInvariantLedger(opts);
}

// ============================================================================
// [I6-W05 COBRA] Deterministic Batch Scope Envelope Validator
// Enforces { allowedOrigins, allowedPathPrefixes, maxWrites, allowCrossOriginRedirect }
// pre-dispatch and fails closed with WCU_SCOPE_ENVELOPE_VIOLATION.
// ============================================================================

export const SCOPE_ENVELOPE_VIOLATION_CODE = 'WCU_SCOPE_ENVELOPE_VIOLATION';

const SCOPE_ENVELOPE_READ_ONLY_ACTIONS = new Set([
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
  'expect',
  'assert',
  'navigate',
  'goto',
  'open',
  'open_url',
  'open_tab',
  'new_tab',
  'redirect',
]);

const SCOPE_ENVELOPE_NAV_ACTIONS = new Set([
  'navigate',
  'goto',
  'open',
  'open_url',
  'open_tab',
  'new_tab',
  'redirect',
]);

const SCOPE_REDIRECT_PARAM_RE = /^(?:redirect|redirect_uri|redirect_url|next|url|target|return|return_to|return_url|continue|goto|dest|destination|out|forward)$/i;
const SCOPE_ENCODED_TRAVERSAL_RE = /(?:%2e%2e|%2e\.|\.%2e|%5c|%00)/i;

function parseScopeStrictHttpOrigin(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function normalizeScopePosixPath(rawPath) {
  if (typeof rawPath !== 'string') return { ok: false, path: '', reason: 'path_not_string' };
  const trimmed = rawPath.trim();
  if (!trimmed || !trimmed.startsWith('/') || /[\x00-\x1f\x7f\\?#]/.test(trimmed)) {
    return { ok: false, path: '', reason: 'invalid_path' };
  }
  if (SCOPE_ENCODED_TRAVERSAL_RE.test(trimmed)) {
    return { ok: false, path: '', reason: 'encoded_path_traversal' };
  }
  let decoded = trimmed;
  if (trimmed.includes('%')) {
    try {
      decoded = decodeURIComponent(trimmed);
    } catch {
      return { ok: false, path: '', reason: 'malformed_percent_encoding' };
    }
    if (/[\x00-\x1f\x7f\\]/.test(decoded)) {
      return { ok: false, path: '', reason: 'encoded_path_traversal' };
    }
  }
  const hadTrailingSlash = decoded.length > 1 && decoded.endsWith('/');
  const rawSegments = decoded.split('/');
  const stack = [];
  for (const seg of rawSegments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      return { ok: false, path: '', reason: 'path_traversal' };
    }
    stack.push(seg);
  }
  const normalized = '/' + stack.join('/') + (hadTrailingSlash && stack.length > 0 ? '/' : '');
  return { ok: true, path: normalized, reason: null };
}

function parseScopeUrlOrPath(rawUrl) {
  if (typeof rawUrl !== 'string') return { present: false, valid: false, origin: '', pathname: '', parsed: null, reason: null };
  const trimmed = rawUrl.trim();
  if (!trimmed) return { present: false, valid: false, origin: '', pathname: '', parsed: null, reason: null };
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return { present: true, valid: false, origin: '', pathname: '', parsed: null, reason: 'control_chars_in_url' };
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return { present: true, valid: false, origin: '', pathname: '', parsed: null, reason: 'non_http_url_scheme' };
  }
  // Inspect raw authority+path portion BEFORE URL normalization collapses /../ segments.
  const schemeEnd = trimmed.indexOf('://') + 3;
  const slashAfterHost = trimmed.indexOf('/', schemeEnd);
  const queryStart = trimmed.indexOf('?', schemeEnd);
  const hashStart = trimmed.indexOf('#', schemeEnd);
  const pathEndCandidates = [queryStart, hashStart].filter(i => i >= 0);
  const rawPathEnd = pathEndCandidates.length ? Math.min(...pathEndCandidates) : trimmed.length;
  const rawPathPart = slashAfterHost >= 0 && slashAfterHost < rawPathEnd
    ? trimmed.slice(slashAfterHost, rawPathEnd)
    : '/';
  if (rawPathPart.includes('\\') || SCOPE_ENCODED_TRAVERSAL_RE.test(rawPathPart) || /(?:^|\/)\.\.(?:\/|$)/.test(rawPathPart)) {
    return { present: true, valid: false, origin: '', pathname: '', parsed: null, reason: 'path_traversal_in_url' };
  }
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') {
      return { present: true, valid: false, origin: '', pathname: '', parsed: null, reason: 'non_http_url_scheme' };
    }
    const normPath = normalizeScopePosixPath(parsed.pathname || '/');
    if (!normPath.ok) {
      return { present: true, valid: false, origin: parsed.origin.toLowerCase(), pathname: '', parsed, reason: normPath.reason };
    }
    return {
      present: true,
      valid: true,
      origin: parsed.origin.toLowerCase(),
      pathname: normPath.path,
      parsed,
      reason: null,
    };
  } catch {
    return { present: true, valid: false, origin: '', pathname: '', parsed: null, reason: 'malformed_url' };
  }
}

function matchesAllowedPathPrefix(pathname, prefix) {
  if (!pathname || !prefix) return false;
  if (prefix === '/') return pathname.startsWith('/');
  if (prefix.endsWith('/')) return pathname.startsWith(prefix);
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function findCrossOriginRedirectParam(parsedUrl, currentOrigin) {
  if (!parsedUrl || !currentOrigin) return null;
  for (const [rawKey, rawVal] of parsedUrl.searchParams.entries()) {
    const key = String(rawKey ?? '').trim();
    const val = String(rawVal ?? '').trim();
    if (!val || !SCOPE_REDIRECT_PARAM_RE.test(key)) continue;
    if (/^https?:\/\//i.test(val)) {
      const destOrigin = parseScopeStrictHttpOrigin(val);
      if (destOrigin && destOrigin !== currentOrigin) {
        return { param: key, destOrigin };
      }
    }
  }
  return null;
}

function buildScopeEnvelopeViolationResult(violations, writeCount = 0) {
  const first = violations[0] ?? { kind: 'invalid_envelope', detail: 'scope envelope check failed' };
  const reason = `${SCOPE_ENVELOPE_VIOLATION_CODE}: ${first.detail}`;
  return {
    allowed: false,
    ok: false,
    hardGate: true,
    code: SCOPE_ENVELOPE_VIOLATION_CODE,
    reason,
    writeCount,
    violations,
    pendingSafetyChecks: violations.map(v => ({
      code: SCOPE_ENVELOPE_VIOLATION_CODE,
      kind: v.kind,
      ...(v.stepIndex !== undefined ? { stepIndex: v.stepIndex } : {}),
    })),
  };
}

export function validateBatchScopeEnvelope(envelope, stepCtx = {}) {
  if (envelope === null || envelope === undefined) {
    return {
      allowed: true,
      ok: true,
      hardGate: false,
      code: null,
      reason: null,
      writeCount: 0,
      violations: [],
    };
  }
  if (typeof envelope !== 'object' || Array.isArray(envelope)) {
    return buildScopeEnvelopeViolationResult([
      { kind: 'invalid_envelope', detail: 'scopeEnvelope must be a plain object' },
    ]);
  }

  let allowedOriginSet = null;
  if (envelope.allowedOrigins !== undefined && envelope.allowedOrigins !== null) {
    const items = envelope.allowedOrigins instanceof Set
      ? [...envelope.allowedOrigins]
      : (Array.isArray(envelope.allowedOrigins) ? envelope.allowedOrigins : null);
    if (!items || items.length === 0) {
      return buildScopeEnvelopeViolationResult([
        { kind: 'invalid_allowed_origins', detail: 'scopeEnvelope.allowedOrigins must be a non-empty list of http(s) origins' },
      ]);
    }
    allowedOriginSet = new Set();
    for (const item of items) {
      const orig = parseScopeStrictHttpOrigin(item);
      if (!orig) {
        return buildScopeEnvelopeViolationResult([
          { kind: 'invalid_allowed_origins', detail: 'scopeEnvelope.allowedOrigins contains an invalid or non-http(s) origin' },
        ]);
      }
      allowedOriginSet.add(orig);
    }
  }

  let allowedPathPrefixes = null;
  if (envelope.allowedPathPrefixes !== undefined && envelope.allowedPathPrefixes !== null) {
    const items = envelope.allowedPathPrefixes instanceof Set
      ? [...envelope.allowedPathPrefixes]
      : (Array.isArray(envelope.allowedPathPrefixes) ? envelope.allowedPathPrefixes : null);
    if (!items || items.length === 0) {
      return buildScopeEnvelopeViolationResult([
        { kind: 'invalid_allowed_path_prefixes', detail: 'scopeEnvelope.allowedPathPrefixes must be a non-empty list of absolute path prefixes' },
      ]);
    }
    allowedPathPrefixes = [];
    for (const item of items) {
      const norm = normalizeScopePosixPath(item);
      if (!norm.ok) {
        return buildScopeEnvelopeViolationResult([
          { kind: 'invalid_allowed_path_prefixes', detail: 'scopeEnvelope.allowedPathPrefixes contains an invalid or traversal path prefix' },
        ]);
      }
      allowedPathPrefixes.push(norm.path);
    }
  }

  let maxWrites = null;
  if (envelope.maxWrites !== undefined && envelope.maxWrites !== null) {
    if (typeof envelope.maxWrites !== 'number' || !Number.isInteger(envelope.maxWrites) || envelope.maxWrites < 0) {
      return buildScopeEnvelopeViolationResult([
        { kind: 'invalid_max_writes', detail: 'scopeEnvelope.maxWrites must be a non-negative integer' },
      ]);
    }
    maxWrites = envelope.maxWrites;
  }

  if (
    envelope.allowCrossOriginRedirect !== undefined
    && envelope.allowCrossOriginRedirect !== null
    && typeof envelope.allowCrossOriginRedirect !== 'boolean'
  ) {
    return buildScopeEnvelopeViolationResult([
      { kind: 'invalid_redirect_policy', detail: 'scopeEnvelope.allowCrossOriginRedirect must be a boolean' },
    ]);
  }
  const allowCrossOriginRedirect = envelope.allowCrossOriginRedirect === true;

  const ctx = stepCtx && typeof stepCtx === 'object' ? stepCtx : {};
  const isBatchMode = Array.isArray(ctx.steps);
  const stepsList = isBatchMode ? ctx.steps : [ctx];
  const initialRawOrigin = ctx.initialOrigin ?? ctx.currentOrigin ?? ctx.fromOrigin ?? ctx.fromUrl ?? ctx.initialUrl ?? ctx.currentUrl ?? '';
  const parsedInitialUrl = parseScopeUrlOrPath(ctx.initialUrl ?? ctx.currentUrl ?? ctx.fromUrl ?? initialRawOrigin);
  let activeOrigin = parseScopeStrictHttpOrigin(initialRawOrigin) || parsedInitialUrl.origin || '';
  const rawInitialPath = typeof (ctx.initialPath ?? ctx.currentPath) === 'string'
    ? String(ctx.initialPath ?? ctx.currentPath).trim()
    : '';
  let activePath = parsedInitialUrl.valid
    ? parsedInitialUrl.pathname
    : (rawInitialPath && normalizeScopePosixPath(rawInitialPath).ok ? normalizeScopePosixPath(rawInitialPath).path : '');

  let cumulativeWrites = 0;
  if (isBatchMode && ctx.priorWrites !== undefined && ctx.priorWrites !== null) {
    const pw = Number(ctx.priorWrites);
    if (!Number.isFinite(pw) || pw < 0) {
      return buildScopeEnvelopeViolationResult([
        { kind: 'invalid_write_count', detail: 'priorWrites must be a non-negative number' },
      ]);
    }
    cumulativeWrites = Math.trunc(pw);
  }

  const violations = [];
  const pushViolation = (kind, detail, stepIndex) => {
    violations.push({
      kind,
      detail,
      ...(isBatchMode && stepIndex !== undefined ? { stepIndex } : {}),
    });
  };

  for (let idx = 0; idx < stepsList.length; idx++) {
    const step = stepsList[idx];
    if (!step || typeof step !== 'object') {
      pushViolation('invalid_step', 'batch step must be an object', idx);
      continue;
    }
    const action = String(step.action ?? step.tool ?? '').trim().toLowerCase();
    const isNavigation = step.isNavigation === true || SCOPE_ENVELOPE_NAV_ACTIONS.has(action);
    const isWrite = typeof step.isWrite === 'boolean'
      ? step.isWrite
      : (!action || isNavigation ? false : !SCOPE_ENVELOPE_READ_ONLY_ACTIONS.has(action));

    // 1. Write budget check
    let stepWriteTotal = cumulativeWrites;
    if (!isBatchMode) {
      if (step.priorWrites !== undefined && step.priorWrites !== null) {
        const pw = Number(step.priorWrites);
        if (!Number.isFinite(pw) || pw < 0) {
          pushViolation('invalid_write_count', 'priorWrites must be a non-negative number', idx);
        } else {
          stepWriteTotal = Math.trunc(pw) + (isWrite ? 1 : 0);
        }
      } else if (step.writeCount !== undefined && step.writeCount !== null) {
        const wc = Number(step.writeCount);
        if (!Number.isFinite(wc) || wc < 0) {
          pushViolation('invalid_write_count', 'writeCount must be a non-negative number', idx);
        } else {
          stepWriteTotal = Math.trunc(wc);
        }
      } else {
        stepWriteTotal = isWrite ? 1 : 0;
      }
      cumulativeWrites = stepWriteTotal;
    } else if (isWrite) {
      cumulativeWrites += 1;
      stepWriteTotal = cumulativeWrites;
    }

    if (maxWrites !== null && stepWriteTotal > maxWrites) {
      pushViolation(
        'max_writes_exceeded',
        `write count (${stepWriteTotal}) exceeds scopeEnvelope.maxWrites (${maxWrites})`,
        idx,
      );
    }

    // 2. Parse primary URL / origin / path and optional redirect target
    const rawPrimaryUrl = typeof step.url === 'string' ? step.url.trim() : '';
    const rawPrimaryOrigin = typeof (step.targetOrigin ?? step.origin) === 'string'
      ? String(step.targetOrigin ?? step.origin).trim()
      : '';
    const rawRedirectUrl = typeof step.redirectUrl === 'string' ? step.redirectUrl.trim() : '';
    const rawRedirectOrigin = typeof step.redirectOrigin === 'string' ? step.redirectOrigin.trim() : '';
    const rawExplicitPath = typeof (step.path ?? step.pathname) === 'string'
      ? String(step.path ?? step.pathname).trim()
      : '';
    const rawStepFrom = typeof (step.fromOrigin ?? step.fromUrl) === 'string'
      ? String(step.fromOrigin ?? step.fromUrl).trim()
      : '';

    const parsedPrimaryUrl = parseScopeUrlOrPath(rawPrimaryUrl);
    const parsedRedirectUrl = parseScopeUrlOrPath(rawRedirectUrl);
    const parsedPrimaryOrigin = parseScopeStrictHttpOrigin(rawPrimaryOrigin);
    const parsedRedirectOrigin = parseScopeStrictHttpOrigin(rawRedirectOrigin);
    const stepFromOrigin = parseScopeStrictHttpOrigin(rawStepFrom) || parseScopeUrlOrPath(rawStepFrom).origin || activeOrigin;

    const effectiveOrigin = parsedPrimaryUrl.origin || parsedPrimaryOrigin || (!rawPrimaryUrl && !rawPrimaryOrigin ? activeOrigin : '');
    const effectiveRedirectOrigin = parsedRedirectUrl.origin || parsedRedirectOrigin || '';

    // 3. Origin allowlist validation (fail-closed)
    if (allowedOriginSet) {
      if (parsedPrimaryUrl.present && !parsedPrimaryUrl.valid) {
        pushViolation('origin_not_allowed', `target URL rejected by scopeEnvelope (${parsedPrimaryUrl.reason})`, idx);
      } else if (rawPrimaryOrigin && !parsedPrimaryOrigin) {
        pushViolation('origin_not_allowed', 'target origin is malformed or non-http(s)', idx);
      } else if (effectiveOrigin) {
        if (!allowedOriginSet.has(effectiveOrigin)) {
          pushViolation('origin_not_allowed', `target origin '${effectiveOrigin}' is outside scopeEnvelope.allowedOrigins`, idx);
        }
      } else if (isWrite || isNavigation || !action || action !== 'wait') {
        pushViolation('origin_unresolved', 'target origin could not be resolved against scopeEnvelope.allowedOrigins', idx);
      }

      if (parsedRedirectUrl.present && !parsedRedirectUrl.valid) {
        pushViolation('origin_not_allowed', `redirect URL rejected by scopeEnvelope (${parsedRedirectUrl.reason})`, idx);
      } else if (rawRedirectOrigin && !parsedRedirectOrigin) {
        pushViolation('origin_not_allowed', 'redirect origin is malformed or non-http(s)', idx);
      } else if (effectiveRedirectOrigin && !allowedOriginSet.has(effectiveRedirectOrigin)) {
        pushViolation('origin_not_allowed', `redirect origin '${effectiveRedirectOrigin}' is outside scopeEnvelope.allowedOrigins`, idx);
      }
    }

    // 4. Path prefix allowlist validation (fail-closed)
    if (allowedPathPrefixes) {
      const checkPathCandidate = (rawLabel, candidatePath, urlParseObj) => {
        if (urlParseObj && urlParseObj.present && !urlParseObj.valid) {
          pushViolation('path_not_allowed', `${rawLabel} path rejected (${urlParseObj.reason})`, idx);
          return;
        }
        const norm = normalizeScopePosixPath(candidatePath);
        if (!norm.ok) {
          pushViolation('path_not_allowed', `${rawLabel} path rejected (${norm.reason})`, idx);
          return;
        }
        if (!allowedPathPrefixes.some(prefix => matchesAllowedPathPrefix(norm.path, prefix))) {
          pushViolation(
            'path_not_allowed',
            `${rawLabel} path '${sanitizeShortLabel(norm.path, 96)}' is outside scopeEnvelope.allowedPathPrefixes`,
            idx,
          );
        }
      };

      if (parsedPrimaryUrl.present) {
        checkPathCandidate('target', parsedPrimaryUrl.pathname, parsedPrimaryUrl);
      } else if (rawExplicitPath) {
        checkPathCandidate('target', rawExplicitPath, null);
      } else if (activePath && (!rawPrimaryOrigin || effectiveOrigin === activeOrigin)) {
        checkPathCandidate('target', activePath, null);
      } else if (isWrite || isNavigation || !action || action !== 'wait') {
        pushViolation('path_unresolved', 'target path could not be resolved against scopeEnvelope.allowedPathPrefixes', idx);
      }

      if (parsedRedirectUrl.present) {
        checkPathCandidate('redirect', parsedRedirectUrl.pathname, parsedRedirectUrl);
      }
    }

    // 5. Cross-origin redirect validation (fail-closed unless allowCrossOriginRedirect === true)
    const isExplicitRedirect = step.isRedirect === true
      || action === 'redirect'
      || Boolean(rawRedirectUrl)
      || Boolean(rawRedirectOrigin);
    if (!allowCrossOriginRedirect) {
      if (isExplicitRedirect) {
        const destOrigin = effectiveRedirectOrigin || (step.isRedirect === true || action === 'redirect' ? effectiveOrigin : '');
        if (!destOrigin) {
          pushViolation('cross_origin_redirect_unresolved', 'redirect destination origin could not be resolved', idx);
        } else if (stepFromOrigin && destOrigin !== stepFromOrigin) {
          pushViolation(
            'cross_origin_redirect_forbidden',
            `cross-origin redirect from '${stepFromOrigin}' to '${destOrigin}' is forbidden by scopeEnvelope`,
            idx,
          );
        } else if (!stepFromOrigin && allowedOriginSet && !allowedOriginSet.has(destOrigin)) {
          pushViolation(
            'cross_origin_redirect_forbidden',
            `redirect to undeclared origin '${destOrigin}' is forbidden by scopeEnvelope`,
            idx,
          );
        }
      }
      if (parsedPrimaryUrl.valid && parsedPrimaryUrl.parsed) {
        const openRedir = findCrossOriginRedirectParam(parsedPrimaryUrl.parsed, parsedPrimaryUrl.origin);
        if (openRedir) {
          pushViolation(
            'cross_origin_redirect_forbidden',
            `cross-origin redirect parameter '${openRedir.param}' targeting '${openRedir.destOrigin}' is forbidden by scopeEnvelope`,
            idx,
          );
        }
      }
    }

    // Advance activeOrigin and activePath for subsequent batch steps
    if (effectiveRedirectOrigin) {
      activeOrigin = effectiveRedirectOrigin;
      activePath = parsedRedirectUrl.valid ? parsedRedirectUrl.pathname : '';
    } else if (effectiveOrigin) {
      const originChanged = Boolean(activeOrigin) && effectiveOrigin !== activeOrigin;
      activeOrigin = effectiveOrigin;
      if (parsedPrimaryUrl.valid) {
        activePath = parsedPrimaryUrl.pathname;
      } else if (rawExplicitPath) {
        const normExplicit = normalizeScopePosixPath(rawExplicitPath);
        activePath = normExplicit.ok ? normExplicit.path : '';
      } else if (originChanged) {
        activePath = '';
      }
    }
  }

  if (violations.length > 0) {
    return buildScopeEnvelopeViolationResult(violations, cumulativeWrites);
  }

  return {
    allowed: true,
    ok: true,
    hardGate: false,
    code: null,
    reason: null,
    writeCount: cumulativeWrites,
    violations: [],
  };
}
