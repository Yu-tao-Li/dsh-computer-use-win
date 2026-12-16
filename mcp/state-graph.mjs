// BEAP State-Graph Checkpoints, Safe Backtracking, Per-Session Window History,
// and Non-Sensitive Form Undo Journal.
// Tracks bounded per-session navigation/UI transition history, prunes dead-end branches,
// enforces MAX_BACKTRACK_STEPS = 5, refuses crossing irreversible barriers, and
// isolates all state strictly by sessionId.
// Zero third-party runtime dependencies; Node.js >= 22 ESM.

export const MAX_BACKTRACK_STEPS = 5;
export const BACKTRACK_IRREVERSIBLE_BARRIER = 'BACKTRACK_IRREVERSIBLE_BARRIER';
export const BACKTRACK_LIMIT_EXCEEDED = 'BACKTRACK_LIMIT_EXCEEDED';
export const STATE_CYCLE_DETECTED = 'STATE_CYCLE_DETECTED';
export const DEAD_END_ACTION_BLOCKED = 'DEAD_END_ACTION_BLOCKED';

export const BACKTRACK_STRATEGIES = Object.freeze([
  'cdp_history',
  'desktop_escape',
  'desktop_alt_left',
  'desktop_activate_window',
]);

export const STATE_GRAPH_DEFAULTS = Object.freeze({
  maxNodesPerSession: 40,
  maxSessions: 64,
  maxBacktrackSteps: MAX_BACKTRACK_STEPS,
  maxBacktrackCandidates: 2,
  maxDeadEndEdges: 4,
});

export const CYCLE_DETECTOR_DEFAULTS = Object.freeze({
  minPeriod: 2,
  maxPeriod: 5,
  maxHistoryEntries: 40,
});

export const DEAD_END_GUARD_DEFAULTS = Object.freeze({
  failureThreshold: 2,
  maxEntriesPerSession: 64,
  ttlMs: 5 * 60 * 1000,
});

export const UNDO_JOURNAL_DEFAULTS = Object.freeze({
  maxEntriesPerSession: 20,
  maxValueChars: 2048,
});

const WINDOW_ACTIVATION_HISTORY_LIMIT = 16;
const STATE_ID_RE = /^st_\d+$/;

const SENSITIVE_PARAM_KEY_RE =
  /(?:^|[-_.])(?:token|access[-_]?token|id[-_]?token|refresh[-_]?token|key|apikey|api[-_]?key|sig|sign|signature|auth|authorization|oauth|session|sessid|sid|code|otp|ticket|pass|passwd|password|pwd|secret|cookie|jwt|bearer|credential)(?:$|[-_.])/i;
const SENSITIVE_PARAM_VAL_RE =
  /^(?:eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*|Bearer\s+\S+|(?:sk|pk|ghp|gho|ghu|glpat|xox[baprs])[-_][A-Za-z0-9_-]{8,})$/i;

const SENSITIVE_UNDO_FIELD_RE =
  /(?:^|[^A-Za-z0-9_])(?:pass(?:word|wd|code|phrase)?|pwd|pin|otp|totp|2fa|mfa|cvv|cvc|ssn|secret|token|api[-_]?key|private[-_]?key|auth(?:orization)?|credential|credit[-_]?card|card[-_]?number)(?:$|[^A-Za-z0-9_])|(?:密码|口令|验证码|校验码|动态码|安全码|支付密码|银行卡|卡号|身份证|私钥|密钥|令牌)/i;
const REDACTED_PLACEHOLDER_RE = /^\[redacted(?:\b|;|\])/i;

// English irreversible verbs use explicit ASCII word boundaries so CJK text is never broken by \b.
const IRREVERSIBLE_EN_RE =
  /(?:^|[^A-Za-z0-9_])(?:submit|confirm|pay|payment|checkout|purchase|place\s+order|delete|remove|destroy|drop|send|publish|transfer|wire|save|overwrite|replace|upload|approve|sign|charge|refund|unsubscribe)(?:$|[^A-Za-z0-9_])/i;
const IRREVERSIBLE_CJK_RE =
  /(?:提交|确认|支付|付款|结算|下单|购买|删除|移除|清空|销毁|发送|发布|群发|转账|汇款|保存|另存为|覆盖|替换|上传|审批|签署|扣款|退款|注销|解绑)/;

// Authoritative destructive-burst classifier (I5-R3 M6/M7) aligned with isIrreversibleActionLabel:
// targets delete/remove/clear/revoke/purge/empty/format/transfer (and direct destructive synonyms)
// so cross-lane-guard.mjs and server.mjs share one classifier without duplicate regex tables.
const DESTRUCTIVE_BURST_EN_RE =
  /(?:^|[^A-Za-z0-9])(?:delete|deleting|deletion|remove|removing|removal|clear|clearing|revoke|revoking|revocation|purge|purging|empty|emptying|format|formatting|transfer|transferring|wire|destroy|destroying|drop|wipe|wiping|erase|erasing|uninstall|overwrite|overwriting)(?:$|[^A-Za-z0-9])/i;
const DESTRUCTIVE_BURST_CJK_RE =
  /(?:删除|彻底删除|批量删除|移除|清空|清除|吊销|撤销授权|收回权限|格式化|销毁|擦除|卸载|覆盖|转账|汇款|划转|注销|解绑)/;

const BLANK_URL_RE = /^about:(?:blank|srcdoc)(?:[?#].*)?$/i;

export function isIrreversibleActionLabel(label) {
  if (typeof label !== 'string' || !label.trim()) return false;
  const cleaned = label.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  return IRREVERSIBLE_EN_RE.test(cleaned) || IRREVERSIBLE_CJK_RE.test(cleaned);
}

export function isDestructiveBurstLabel(label) {
  if (typeof label !== 'string' || !label.trim()) return false;
  const cleaned = label
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .trim();
  return DESTRUCTIVE_BURST_EN_RE.test(cleaned) || DESTRUCTIVE_BURST_CJK_RE.test(cleaned);
}

export function classifyIrreversibleAction({
  action,
  actionLabel,
  formSubmit = false,
  controlType,
  inputType,
  keys,
  elementName,
  target,
  irreversible,
} = {}) {
  if (irreversible === true) return { irreversible: true, reason: 'explicit_irreversible' };
  if (formSubmit === true) return { irreversible: true, reason: 'form_submit' };

  const normAction = String(action ?? '').trim().toLowerCase();
  if (normAction === 'close_window' || normAction === 'launch_app' || normAction === 'file_upload' || normAction === 'submit') {
    return { irreversible: true, reason: `action_${normAction}` };
  }

  const normInputType = String(inputType ?? '').trim().toLowerCase();
  const normControlType = String(controlType ?? '').trim().toLowerCase();
  if (normInputType === 'submit' || normControlType === 'submit') {
    return { irreversible: true, reason: 'submit_control' };
  }

  if (normAction === 'keypress' && keys !== undefined && keys !== null) {
    const keyList = Array.isArray(keys) ? keys : [keys];
    const tokens = new Set(
      keyList
        .flatMap((k) => String(k ?? '').split('+'))
        .map((k) => k.trim().toLowerCase())
        .filter(Boolean),
    );
    if (tokens.has('shift') && (tokens.has('delete') || tokens.has('del'))) {
      return { irreversible: true, reason: 'keypress_shift_delete' };
    }
    if ((tokens.has('ctrl') || tokens.has('control')) && (tokens.has('enter') || tokens.has('return'))) {
      return { irreversible: true, reason: 'keypress_ctrl_enter' };
    }
  }

  const targetText =
    typeof target === 'string'
      ? target
      : [target?.text, target?.name, target?.label].filter(Boolean).join(' ');
  const combinedLabel = [actionLabel, elementName, targetText].filter(Boolean).join(' ');
  if (isIrreversibleActionLabel(combinedLabel)) {
    return { irreversible: true, reason: 'irreversible_label_match' };
  }

  return { irreversible: false, reason: 'reversible' };
}

function normalizeSessionId(sessionId) {
  const s = String(sessionId ?? 'default').trim();
  return s || 'default';
}

function normalizeLane(lane) {
  return String(lane ?? 'browser').trim().toLowerCase() === 'desktop' ? 'desktop' : 'browser';
}

function normalizeTabKey(raw) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  return text || null;
}

function normalizeHandleForCompare(raw) {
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

function sanitizeShortText(raw, maxLen = 120) {
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw).replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function normalizeSig(raw, maxLen = 160) {
  return sanitizeShortText(raw, maxLen);
}

function resolveActionSig(entry = {}) {
  if (!entry || typeof entry !== 'object') return null;
  const explicit = normalizeSig(entry.actionSig, 160);
  if (explicit) return explicit;
  const baseAction = normalizeSig(entry.action ?? entry.actionLabel, 80);
  const targetPart = normalizeSig(
    entry.targetKey ??
      (typeof entry.target === 'string'
        ? entry.target
        : entry.target && typeof entry.target === 'object'
          ? entry.target.selector ?? entry.target.elementId ?? entry.target.id ?? entry.target.name ?? entry.target.text
          : null) ??
      entry.elementId ??
      entry.elementName ??
      (Array.isArray(entry.keys) ? entry.keys.join('+') : entry.keys),
    80,
  );
  if (baseAction && targetPart && !baseAction.includes(targetPart)) {
    return normalizeSig(`${baseAction}:${targetPart}`, 160);
  }
  return baseAction || targetPart || null;
}

function resolveStateSig(entry = {}, { lane, tabKey, url, title, windowHandle, modalDepth = 0 } = {}) {
  const explicit = normalizeSig(entry.stateSig ?? entry.fingerprint, 160);
  if (explicit) return explicit;
  if (url) {
    return normalizeSig(`url:${tabKey || ''}:${url}`, 160);
  }
  const hwndKey = normalizeHandleForCompare(windowHandle);
  if (lane === 'desktop' && hwndKey) {
    return normalizeSig(`win:${hwndKey}:m${modalDepth}:${title || ''}`, 160);
  }
  return null;
}

function resolveBusinessSig(entry = {}) {
  if (!entry || typeof entry !== 'object') return null;
  const direct = normalizeSig(
    entry.businessFingerprint ?? entry.valueDigest ?? entry.progressFingerprint ?? entry.businessSig,
    160,
  );
  if (direct) return direct;
  if (entry.pageIndex !== undefined && entry.pageIndex !== null && String(entry.pageIndex).trim() !== '') {
    return normalizeSig(`page:${entry.pageIndex}`, 80);
  }
  if (entry.cursor !== undefined && entry.cursor !== null && String(entry.cursor).trim() !== '') {
    return normalizeSig(`cursor:${entry.cursor}`, 80);
  }
  return null;
}

function hasExplicitProgressDelta(entry = {}) {
  if (!entry || typeof entry !== 'object') return false;
  if (
    entry.businessDelta === true ||
    entry.valueDelta === true ||
    entry.valueChanged === true ||
    entry.hadProgress === true ||
    entry.netProgress === true ||
    entry.progress === true
  ) {
    return true;
  }
  if (typeof entry.businessDelta === 'number' && Number.isFinite(entry.businessDelta) && entry.businessDelta !== 0) {
    return true;
  }
  if (typeof entry.netProgress === 'number' && Number.isFinite(entry.netProgress) && entry.netProgress > 0) {
    return true;
  }
  if (typeof entry.businessDelta === 'string') {
    const t = entry.businessDelta.trim();
    if (t && !/^(?:0|false|none|unchanged)$/i.test(t)) return true;
  }
  if (entry.businessDelta && typeof entry.businessDelta === 'object' && !Array.isArray(entry.businessDelta)) {
    if (Object.keys(entry.businessDelta).length > 0) return true;
  }
  return false;
}

function makeDeadEndActionKey(stateSig, actionSig) {
  return `${stateSig}\u0000${actionSig}`;
}

function buildDeadEndAlternativeHint({ actionSig, count, reason, cycle = null, backtrackCandidate = null } = {}) {
  const act = actionSig || 'this action';
  const backtrackPart = backtrackCandidate?.stateId
    ? ` or backtrack to checkpoint ${backtrackCandidate.stateId}`
    : '';
  if (cycle && Number.isInteger(cycle.period)) {
    return sanitizeShortText(
      `Break ${cycle.period}-step zero-progress cycle: stop repeating "${act}"; inspect fresh page state, choose an alternative control/strategy${backtrackPart}.`,
      220,
    );
  }
  if (reason === 'noVisibleEffect' || reason === 'no_visible_effect') {
    return sanitizeShortText(
      `Action "${act}" yielded no visible effect ${count}x on the unchanged state; take a fresh snapshot/outline, check focus/overlays/scroll, or choose a different target${backtrackPart}.`,
      220,
    );
  }
  return sanitizeShortText(
    `Action "${act}" is a proven dead end (${reason || 'repeated_failure'}, ${count}x) on the unchanged state; try a different target, strategy${backtrackPart}.`,
    220,
  );
}

function isBlankUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  return BLANK_URL_RE.test(rawUrl.trim());
}

function extractSafeOrigin(rawUrl, explicitOrigin) {
  const candidate = typeof explicitOrigin === 'string' && explicitOrigin.trim() ? explicitOrigin.trim() : rawUrl;
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  const trimmed = candidate.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'file:') return 'file://';
    if (['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) {
      return `${parsed.protocol}//${parsed.host}`.toLowerCase();
    }
    return sanitizeShortText(parsed.protocol, 32);
  } catch {
    return null;
  }
}

function sanitizeUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    if (!['http:', 'https:', 'ws:', 'wss:', 'file:'].includes(parsed.protocol)) {
      return sanitizeShortText(trimmed, 240);
    }
    const origin =
      parsed.protocol === 'file:'
        ? 'file://'
        : parsed.username || parsed.password
          ? `${parsed.protocol}//[redacted]@${parsed.host}`
          : parsed.origin;
    let safeSearch = '';
    if (parsed.search && parsed.search.length > 1) {
      const parts = parsed.search
        .slice(1)
        .split('&')
        .map((part) => {
          if (!part) return part;
          const eq = part.indexOf('=');
          if (eq < 0) return SENSITIVE_PARAM_VAL_RE.test(part) ? '[redacted]' : part;
          const k = part.slice(0, eq);
          const v = part.slice(eq + 1);
          let dk = k;
          let dv = v;
          try { dk = decodeURIComponent(k.replace(/\+/g, ' ')); } catch {}
          try { dv = decodeURIComponent(v.replace(/\+/g, ' ')); } catch {}
          if (SENSITIVE_PARAM_KEY_RE.test(dk) || SENSITIVE_PARAM_VAL_RE.test(dv)) {
            return `${k}=[redacted]`;
          }
          return part;
        });
      safeSearch = `?${parts.join('&')}`;
    }
    const safeHash =
      parsed.hash && /eyJ[A-Za-z0-9_-]{8,}|(?:token|secret|password|auth)=/i.test(parsed.hash)
        ? '#[redacted]'
        : parsed.hash;
    return sanitizeShortText(`${origin}${parsed.pathname}${safeSearch}${safeHash}`, 240);
  } catch {
    return sanitizeShortText(trimmed.replace(/eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*/g, '[redacted]'), 240);
  }
}

function normalizeInverseHint(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') return sanitizeShortText(raw, 80);
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const out = {};
    if (typeof raw.strategy === 'string' && raw.strategy.trim()) out.strategy = sanitizeShortText(raw.strategy, 40);
    if (typeof raw.action === 'string' && raw.action.trim()) out.action = sanitizeShortText(raw.action, 40);
    if (typeof raw.key === 'string' && raw.key.trim()) out.key = sanitizeShortText(raw.key, 32);
    if (typeof raw.target === 'string' && raw.target.trim()) out.target = sanitizeShortText(raw.target, 80);
    return Object.keys(out).length ? out : null;
  }
  return null;
}

function hintStrategyOverride(hint) {
  if (!hint) return null;
  const text = typeof hint === 'string' ? hint.toLowerCase() : String(hint.strategy ?? hint.action ?? hint.key ?? '').toLowerCase();
  if (!text) return null;
  if (text === 'cdp_history' || text === 'history_back') return 'cdp_history';
  if (text === 'desktop_escape' || text === 'escape' || text === 'esc') return 'desktop_escape';
  if (text === 'desktop_alt_left' || text === 'alt+left' || text === 'alt_left') return 'desktop_alt_left';
  if (text === 'desktop_activate_window' || text === 'activate_window' || text === 'previous_window') {
    return 'desktop_activate_window';
  }
  return null;
}

function isSensitiveUndoInput({ sensitive, fieldLabel, targetId, previousValue }) {
  if (sensitive === true) return true;
  if (typeof fieldLabel === 'string' && SENSITIVE_UNDO_FIELD_RE.test(fieldLabel)) return true;
  if (typeof targetId === 'string' && SENSITIVE_UNDO_FIELD_RE.test(targetId)) return true;
  if (typeof previousValue === 'string') {
    const trimmed = previousValue.trim();
    if (REDACTED_PLACEHOLDER_RE.test(trimmed) || SENSITIVE_PARAM_VAL_RE.test(trimmed)) return true;
  }
  return false;
}

function snapshotNode(node) {
  if (!node) return null;
  return {
    stateId: node.stateId,
    depth: node.depth,
    lane: node.lane,
    fingerprint: node.fingerprint,
    historyEntryId: node.historyEntryId,
    tabKey: node.tabKey ?? null,
    origin: node.origin ?? null,
    url: node.url,
    title: node.title,
    windowHandle: node.windowHandle,
    modalDepth: node.modalDepth,
    irreversible: node.irreversible === true,
    ...(node.irreversibleReason ? { irreversibleReason: node.irreversibleReason } : {}),
    formSubmit: node.formSubmit === true,
    actionLabel: node.actionLabel ?? node.incomingAction ?? null,
  };
}

function selectBacktrackStrategy(current, target, traversed) {
  const curHwnd = normalizeHandleForCompare(current.windowHandle);
  const tgtHwnd = normalizeHandleForCompare(target.windowHandle);
  const isCrossLane = current.lane !== target.lane;
  const isCrossWindow =
    current.lane === 'desktop' &&
    target.lane === 'desktop' &&
    Boolean(curHwnd && tgtHwnd && curHwnd !== tgtHwnd);
  const hasCrossStep =
    Array.isArray(traversed) &&
    traversed.some((step) => {
      const from = step?.fromNode;
      const to = step?.toNode;
      if (!from || !to) return false;
      if (from.lane !== to.lane) return true;
      if (from.lane === 'desktop' && to.lane === 'desktop') {
        const fromHwnd = normalizeHandleForCompare(from.windowHandle);
        const toHwnd = normalizeHandleForCompare(to.windowHandle);
        if (fromHwnd && toHwnd && fromHwnd !== toHwnd) return true;
      }
      return false;
    });
  const canUseDesktopEscape =
    !isCrossLane &&
    !isCrossWindow &&
    !hasCrossStep &&
    current.lane === 'desktop' &&
    target.lane === 'desktop';

  // 1. Honor explicit strategy hint on the reversed edge(s) when compatible with lane & window transition.
  //    Never allow desktop_escape to override cross-lane or cross-window backtracks,
  //    and never route a browser target to desktop-only strategies.
  const firstHintStrategy = traversed.length ? hintStrategyOverride(traversed[0].edgeNode.inverseHint) : null;
  if (
    firstHintStrategy &&
    BACKTRACK_STRATEGIES.includes(firstHintStrategy) &&
    !(firstHintStrategy === 'desktop_escape' && !canUseDesktopEscape) &&
    !(target.lane === 'browser' && firstHintStrategy !== 'cdp_history')
  ) {
    return firstHintStrategy;
  }

  // 2. Browser target -> CDP navigation history jump/back.
  if (target.lane === 'browser') {
    return 'cdp_history';
  }

  // 3. Switching back to a different desktop window (or returning from browser to desktop).
  if (target.lane === 'desktop' && tgtHwnd && (isCrossLane || isCrossWindow)) {
    return 'desktop_activate_window';
  }

  // 4. Same-window desktop modal/dialog unwind -> Escape.
  if (canUseDesktopEscape && current.modalDepth > target.modalDepth) {
    return 'desktop_escape';
  }
  if (
    canUseDesktopEscape &&
    traversed.some((step) => hintStrategyOverride(step.edgeNode.inverseHint) === 'desktop_escape')
  ) {
    return 'desktop_escape';
  }

  // 5. Same-window desktop navigation -> Alt+Left.
  if (target.lane === 'desktop') {
    return 'desktop_alt_left';
  }

  return 'cdp_history';
}

function buildInverseActions(strategy, current, target, traversed) {
  const steps = traversed.length;
  const customHints = traversed
    .map((step) => step.edgeNode.inverseHint)
    .filter((h) => h !== null && h !== undefined);

  if (strategy === 'cdp_history') {
    const action = {
      strategy: 'cdp_history',
      tool: 'browser_history',
      ...(target.historyEntryId !== null ? { historyEntryId: target.historyEntryId } : { delta: -steps }),
      stepsBack: steps,
      ...(target.tabKey ? { tabKey: target.tabKey } : {}),
      ...(target.url ? { url: target.url } : {}),
      ...(target.origin ? { origin: target.origin } : {}),
    };
    if (customHints.length) action.hints = customHints;
    return [action];
  }

  if (strategy === 'desktop_escape') {
    const modalDelta = current.modalDepth > target.modalDepth ? current.modalDepth - target.modalDepth : steps;
    const repeat = Math.min(MAX_BACKTRACK_STEPS, Math.max(1, modalDelta));
    const action = {
      strategy: 'desktop_escape',
      tool: 'keypress',
      key: 'Escape',
      repeat,
      ...(target.windowHandle !== null ? { windowHandle: target.windowHandle } : {}),
    };
    if (customHints.length) action.hints = customHints;
    return [action];
  }

  if (strategy === 'desktop_activate_window') {
    const action = {
      strategy: 'desktop_activate_window',
      tool: 'activate_window',
      windowHandle: target.windowHandle,
      ...(target.title ? { title: target.title } : {}),
    };
    if (customHints.length) action.hints = customHints;
    return [action];
  }

  // desktop_alt_left
  const action = {
    strategy: 'desktop_alt_left',
    tool: 'keypress',
    key: 'Alt+Left',
    repeat: Math.min(MAX_BACKTRACK_STEPS, Math.max(1, steps)),
    ...(target.windowHandle !== null ? { windowHandle: target.windowHandle } : {}),
  };
  if (customHints.length) action.hints = customHints;
  return [action];
}

function buildPlannedSteps(traversed) {
  return traversed.map((step) => {
    const stepStrategy = selectBacktrackStrategy(step.toNode, step.fromNode, [step]);
    return {
      stateId: step.fromNode.stateId,
      fromStateId: step.toNode.stateId,
      lane: step.fromNode.lane,
      tabKey: step.fromNode.tabKey ?? null,
      url: step.fromNode.url ?? null,
      origin: step.fromNode.origin ?? null,
      historyEntryId: step.fromNode.historyEntryId ?? null,
      windowHandle: step.fromNode.windowHandle ?? null,
      title: step.fromNode.title ?? null,
      strategy: stepStrategy,
    };
  });
}

function failBacktrackPlan(code, reason, extra = {}) {
  return {
    ok: false,
    code,
    blockedReason: extra.blockedReason ?? code,
    reason,
    stepsToReverse: 0,
    plannedSteps: [],
    targetStateId: null,
    barrierNode: extra.barrierNode ?? null,
    ...extra,
  };
}

export class StateGraph {
  constructor({
    maxNodesPerSession = STATE_GRAPH_DEFAULTS.maxNodesPerSession,
    maxSessions = STATE_GRAPH_DEFAULTS.maxSessions,
    maxBacktrackSteps = STATE_GRAPH_DEFAULTS.maxBacktrackSteps,
    maxUndoEntriesPerSession = UNDO_JOURNAL_DEFAULTS.maxEntriesPerSession,
    deadEndFailureThreshold = DEAD_END_GUARD_DEFAULTS.failureThreshold,
    deadEndTtlMs = DEAD_END_GUARD_DEFAULTS.ttlMs,
    maxTransitionHistory = CYCLE_DETECTOR_DEFAULTS.maxHistoryEntries,
    maxDeadEndActionsPerSession = DEAD_END_GUARD_DEFAULTS.maxEntriesPerSession,
    now = Date.now,
  } = {}) {
    this.maxNodesPerSession = Math.max(
      1,
      Math.trunc(Number(maxNodesPerSession) || STATE_GRAPH_DEFAULTS.maxNodesPerSession),
    );
    this.maxSessions = Math.max(
      1,
      Math.trunc(Number(maxSessions) || STATE_GRAPH_DEFAULTS.maxSessions),
    );
    this.maxBacktrackSteps = Math.max(
      1,
      Math.min(MAX_BACKTRACK_STEPS, Math.trunc(Number(maxBacktrackSteps) || MAX_BACKTRACK_STEPS)),
    );
    this.maxUndoEntriesPerSession = Math.max(
      1,
      Math.min(64, Math.trunc(Number(maxUndoEntriesPerSession) || UNDO_JOURNAL_DEFAULTS.maxEntriesPerSession)),
    );
    this.deadEndFailureThreshold = Math.max(
      1,
      Math.trunc(Number(deadEndFailureThreshold) || DEAD_END_GUARD_DEFAULTS.failureThreshold),
    );
    this.deadEndTtlMs =
      deadEndTtlMs === 0 || deadEndTtlMs === null
        ? 0
        : Math.max(1, Math.trunc(Number(deadEndTtlMs) || DEAD_END_GUARD_DEFAULTS.ttlMs));
    this.maxTransitionHistory = Math.max(
      CYCLE_DETECTOR_DEFAULTS.maxPeriod * 2,
      Math.trunc(Number(maxTransitionHistory) || CYCLE_DETECTOR_DEFAULTS.maxHistoryEntries),
    );
    this.maxDeadEndActionsPerSession = Math.max(
      4,
      Math.trunc(Number(maxDeadEndActionsPerSession) || DEAD_END_GUARD_DEFAULTS.maxEntriesPerSession),
    );
    this._now = typeof now === 'function' ? now : Date.now;
    this._sessions = new Map();
  }

  _currentTime() {
    const t = Number(this._now());
    return Number.isFinite(t) ? t : Date.now();
  }

  _getSession(sessionId, { touch = false } = {}) {
    const sid = normalizeSessionId(sessionId);
    const session = this._sessions.get(sid);
    if (!session) return null;
    if (touch) {
      session.lastAccessAt = this._currentTime();
      this._sessions.delete(sid);
      this._sessions.set(sid, session);
    }
    return session;
  }

  _getOrCreateSession(sessionId) {
    const sid = normalizeSessionId(sessionId);
    let session = this._getSession(sid, { touch: true });
    if (!session) {
      session = {
        seq: 0,
        undoSeq: 0,
        currentStateId: null,
        nodes: new Map(),
        deadEndEdges: [],
        transitionHistory: [],
        deadEndActions: new Map(),
        activeStateSig: null,
        activeBusinessSig: null,
        activeCycleStateSigs: null,
        lastCycleDetected: null,
        windowActivationHistory: [],
        undoJournal: [],
        lastAccessAt: this._currentTime(),
      };
      this._sessions.set(sid, session);
      this._evictSessionOverflow();
    }
    return session;
  }

  _pruneExpiredDeadEndActions(session, nowTs = this._currentTime()) {
    if (!session || !session.deadEndActions || session.deadEndActions.size === 0) return;
    for (const [key, rec] of session.deadEndActions.entries()) {
      if (rec.expiresAt !== null && nowTs >= rec.expiresAt) {
        session.deadEndActions.delete(key);
      }
    }
  }

  _clearForwardDeadEnds(session, { keepStateSigs = null } = {}) {
    if (!session || !session.deadEndActions) return;
    if (!keepStateSigs) {
      session.deadEndActions.clear();
      session.activeCycleStateSigs = null;
      session.lastCycleDetected = null;
      return;
    }
    for (const [key, rec] of session.deadEndActions.entries()) {
      if (!keepStateSigs.has(rec.stateSig)) {
        session.deadEndActions.delete(key);
      }
    }
  }

  _sessionHasStateSig(session, candidateSig) {
    if (!session || !candidateSig) return false;
    if (session.activeStateSig === candidateSig) return true;
    for (const item of session.transitionHistory) {
      if (item.stateSig === candidateSig || item.fromStateSig === candidateSig) return true;
    }
    for (const node of session.nodes.values()) {
      if (node.stateSig === candidateSig || node.fingerprint === candidateSig) return true;
    }
    for (const rec of session.deadEndActions.values()) {
      if (rec.stateSig === candidateSig) return true;
    }
    return false;
  }

  _findFirstSafeBacktrackCandidate(session) {
    if (!session || !session.currentStateId) return null;
    const current = session.nodes.get(session.currentStateId);
    if (!current) return null;
    let cursor = current;
    let steps = 0;
    const seen = new Set([cursor.stateId]);
    while (steps < this.maxBacktrackSteps && cursor && cursor.parentId) {
      if (cursor.irreversible === true || cursor.formSubmit === true) break;
      if (seen.has(cursor.parentId)) break;
      const parent = session.nodes.get(cursor.parentId);
      if (!parent || parent.isBlank) break;
      seen.add(parent.stateId);
      steps += 1;
      if (!parent.deadEnd) {
        return { stateId: parent.stateId, stepsBack: steps };
      }
      cursor = parent;
    }
    return null;
  }

  _upsertForwardDeadEnd(
    session,
    {
      stateSig,
      actionSig,
      reason = 'dead_end',
      forceDeadEnd = false,
      source = 'explicit',
      cycle = null,
      alternativeHint = null,
    } = {},
  ) {
    const cleanStateSig = normalizeSig(stateSig, 160);
    const cleanActionSig = normalizeSig(actionSig, 160);
    if (!cleanStateSig || !cleanActionSig) {
      return {
        ok: false,
        deadEnd: false,
        count: 0,
        reason: 'invalid_signature',
        alternativeHint: null,
      };
    }

    const nowTs = this._currentTime();
    this._pruneExpiredDeadEndActions(session, nowTs);

    const key = makeDeadEndActionKey(cleanStateSig, cleanActionSig);
    const existing = session.deadEndActions.get(key);
    const cleanReason = sanitizeShortText(reason, 80) || existing?.reason || 'dead_end';
    const nextCount = (existing?.count ?? 0) + 1;
    const threshold = this.deadEndFailureThreshold;
    const isDead = Boolean(existing?.deadEnd || forceDeadEnd || nextCount >= threshold);
    const expiresAt = this.deadEndTtlMs > 0 ? nowTs + this.deadEndTtlMs : null;
    const hint = isDead
      ? sanitizeShortText(alternativeHint, 220) ||
        buildDeadEndAlternativeHint({
          actionSig: cleanActionSig,
          count: nextCount,
          reason: cleanReason,
          cycle,
          backtrackCandidate: this._findFirstSafeBacktrackCandidate(session),
        })
      : null;

    const record = {
      stateSig: cleanStateSig,
      actionSig: cleanActionSig,
      count: nextCount,
      threshold,
      deadEnd: isDead,
      reason: cleanReason,
      alternativeHint: hint,
      source: existing?.source === 'auto_cycle' && source !== 'explicit' ? 'auto_cycle' : source,
      markedAt: nowTs,
      expiresAt,
    };

    // Refresh insertion order for bounded LRU eviction.
    if (existing) session.deadEndActions.delete(key);
    session.deadEndActions.set(key, record);
    while (session.deadEndActions.size > this.maxDeadEndActionsPerSession) {
      const oldestKey = session.deadEndActions.keys().next().value;
      if (oldestKey === undefined) break;
      session.deadEndActions.delete(oldestKey);
    }

    return {
      ok: true,
      stateSig: cleanStateSig,
      actionSig: cleanActionSig,
      deadEnd: record.deadEnd,
      count: record.count,
      reason: record.reason,
      alternativeHint: record.alternativeHint,
    };
  }

  _evictSessionOverflow() {
    while (this._sessions.size > this.maxSessions) {
      const oldestSid = this._sessions.keys().next().value;
      if (oldestSid === undefined) break;
      this._sessions.delete(oldestSid);
    }
  }

  _evictNodeOverflow(session) {
    while (session.nodes.size > this.maxNodesPerSession) {
      let evictKey = null;
      for (const key of session.nodes.keys()) {
        if (key !== session.currentStateId) {
          evictKey = key;
          break;
        }
      }
      if (evictKey === null) break;
      session.nodes.delete(evictKey);
      // Clear dangling parent links pointing to the evicted node so walks terminate cleanly.
      for (const node of session.nodes.values()) {
        if (node.parentId === evictKey) {
          node.parentId = null;
        }
      }
    }
    const maxDeadEndStore = Math.max(STATE_GRAPH_DEFAULTS.maxDeadEndEdges, this.maxNodesPerSession);
    if (session.deadEndEdges.length > maxDeadEndStore) {
      session.deadEndEdges.splice(0, session.deadEndEdges.length - maxDeadEndStore);
    }
  }

  _recordWindowActivationInternal(session, { windowHandle, pid, processName, title, windowCreateTime } = {}) {
    const handleKey = normalizeHandleForCompare(windowHandle);
    if (!handleKey) return null;
    const entry = {
      windowHandle,
      handleKey,
      pid: Number.isFinite(Number(pid)) && Number(pid) > 0 ? Math.trunc(Number(pid)) : null,
      processName: sanitizeShortText(processName, 64),
      title: sanitizeShortText(title, 120),
      windowCreateTime: windowCreateTime ?? null,
      ts: this._currentTime(),
    };
    const hist = session.windowActivationHistory;
    if (hist.length > 0 && hist[hist.length - 1].handleKey === handleKey) {
      hist[hist.length - 1] = {
        ...hist[hist.length - 1],
        ...entry,
        pid: entry.pid ?? hist[hist.length - 1].pid,
        processName: entry.processName ?? hist[hist.length - 1].processName,
        title: entry.title ?? hist[hist.length - 1].title,
        windowCreateTime: entry.windowCreateTime ?? hist[hist.length - 1].windowCreateTime,
      };
      return hist[hist.length - 1];
    }
    hist.push(entry);
    if (hist.length > WINDOW_ACTIVATION_HISTORY_LIMIT) {
      hist.splice(0, hist.length - WINDOW_ACTIVATION_HISTORY_LIMIT);
    }
    return entry;
  }

  recordWindowActivation(sessionIdOrParams, maybeWindow) {
    let sessionId;
    let payload;
    if (
      sessionIdOrParams &&
      typeof sessionIdOrParams === 'object' &&
      !Array.isArray(sessionIdOrParams) &&
      maybeWindow === undefined
    ) {
      sessionId = normalizeSessionId(sessionIdOrParams.sessionId);
      payload = sessionIdOrParams;
    } else {
      sessionId = normalizeSessionId(sessionIdOrParams);
      if (maybeWindow && typeof maybeWindow === 'object' && !Array.isArray(maybeWindow)) {
        payload = maybeWindow;
      } else {
        payload = { windowHandle: maybeWindow };
      }
    }
    const windowHandle = payload.windowHandle ?? payload.hwnd ?? payload.nativeWindowHandle;
    if (!normalizeHandleForCompare(windowHandle)) return null;
    const session = this._getOrCreateSession(sessionId);
    return this._recordWindowActivationInternal(session, {
      windowHandle,
      pid: payload.pid ?? payload.processId,
      processName: payload.processName,
      title: payload.title,
      windowCreateTime: payload.windowCreateTime,
    });
  }

  getWindowActivationHistory(sessionId) {
    const session = this._getSession(sessionId, { touch: false });
    if (!session) return [];
    return session.windowActivationHistory.map((item) => ({ ...item }));
  }

  getPreviousActivatedWindow(sessionId, currentWindowHandle = null) {
    const session = this._getSession(sessionId, { touch: false });
    if (!session || session.windowActivationHistory.length === 0) return null;
    const currentKey = normalizeHandleForCompare(currentWindowHandle);
    for (let i = session.windowActivationHistory.length - 1; i >= 0; i--) {
      const item = session.windowActivationHistory[i];
      if (!currentKey) {
        return i > 0 ? { ...session.windowActivationHistory[i - 1] } : null;
      }
      if (item.handleKey !== currentKey) {
        return { ...item };
      }
    }
    return null;
  }

  recordTransition(
    sessionIdOrParams,
    maybeEntry,
  ) {
    let sessionId;
    let entry;
    if (
      sessionIdOrParams &&
      typeof sessionIdOrParams === 'object' &&
      !Array.isArray(sessionIdOrParams) &&
      maybeEntry === undefined
    ) {
      sessionId = normalizeSessionId(sessionIdOrParams.sessionId);
      entry = sessionIdOrParams;
    } else {
      sessionId = normalizeSessionId(sessionIdOrParams);
      entry = maybeEntry && typeof maybeEntry === 'object' ? maybeEntry : {};
    }

    const {
      lane,
      fingerprint,
      stateSig,
      actionSig,
      fromStateSig,
      beforeStateSig,
      businessFingerprint,
      valueDigest,
      progressFingerprint,
      businessSig,
      businessDelta,
      valueDelta,
      valueChanged,
      hadProgress,
      netProgress,
      progress,
      pageIndex,
      cursor,
      failed,
      ok: actionOk,
      error: actionError,
      noVisibleEffect,
      hadEffect,
      targetKey,
      elementId,
      historyEntryId,
      tabKey,
      origin,
      url,
      title,
      windowHandle,
      pid,
      processId,
      processName,
      windowCreateTime,
      modalDepth,
      irreversible,
      formSubmit = false,
      action,
      actionLabel,
      controlType,
      inputType,
      keys,
      elementName,
      target,
      inverseHint,
      fromStateId,
      dedupeIfUnchanged = false,
    } = entry;

    const session = this._getOrCreateSession(sessionId);
    const parentIdCandidate =
      typeof fromStateId === 'string' && fromStateId.trim() && session.nodes.has(fromStateId.trim())
        ? fromStateId.trim()
        : session.currentStateId;
    const parent = parentIdCandidate ? session.nodes.get(parentIdCandidate) ?? null : null;

    const isFormSubmit = formSubmit === true;
    const cleanActionLabel = sanitizeShortText(actionLabel, 80);
    const cleanIncomingAction = sanitizeShortText(action, 80);
    const classification =
      irreversible === false && !isFormSubmit
        ? { irreversible: false, reason: 'explicit_reversible' }
        : classifyIrreversibleAction({
            action: cleanIncomingAction,
            actionLabel: cleanActionLabel,
            formSubmit: isFormSubmit,
            controlType,
            inputType,
            keys,
            elementName,
            target,
            irreversible,
          });
    const isIrreversible = classification.irreversible === true;
    const irreversibleReason = isIrreversible ? classification.reason : null;

    const parsedHistoryId =
      historyEntryId !== null && historyEntryId !== undefined && Number.isFinite(Number(historyEntryId))
        ? Math.trunc(Number(historyEntryId))
        : null;
    const parsedModalDepth =
      modalDepth !== null && modalDepth !== undefined && Number.isFinite(Number(modalDepth))
        ? Math.max(0, Math.trunc(Number(modalDepth)))
        : 0;
    const normLane = normalizeLane(lane);
    const cleanUrl = sanitizeUrl(url);
    const safeOrigin = extractSafeOrigin(url, origin);
    const cleanTabKey = normalizeTabKey(tabKey);
    const cleanFp = sanitizeShortText(fingerprint, 120);
    const resolvedStateSig = resolveStateSig(
      { stateSig, fingerprint: cleanFp },
      { lane: normLane, tabKey: cleanTabKey, url: cleanUrl, title: sanitizeShortText(title, 120), windowHandle, modalDepth: parsedModalDepth },
    );
    const resolvedActionSig = resolveActionSig({
      actionSig,
      action: cleanIncomingAction,
      actionLabel: cleanActionLabel,
      targetKey,
      target,
      elementId,
      elementName,
      keys,
    });
    const resolvedBusinessSig = resolveBusinessSig({
      businessFingerprint,
      valueDigest,
      progressFingerprint,
      businessSig,
      pageIndex,
      cursor,
    });
    const explicitProgress = hasExplicitProgressDelta({
      businessDelta,
      valueDelta,
      valueChanged,
      hadProgress,
      netProgress,
      progress,
    });
    const isNoVisibleEffect = noVisibleEffect === true || hadEffect === false;
    const isActionFailed = failed === true || actionOk === false || (actionError !== undefined && actionError !== null && actionError !== '');
    const prevStateSig =
      normalizeSig(fromStateSig ?? beforeStateSig, 160) ??
      parent?.stateSig ??
      session.activeStateSig ??
      null;
    const prevBusinessSig = session.activeBusinessSig ?? parent?.businessSig ?? null;

    let deadEndMarked = null;
    if ((isActionFailed || isNoVisibleEffect) && resolvedActionSig) {
      const originSig = prevStateSig ?? resolvedStateSig;
      if (originSig) {
        const failReason = isNoVisibleEffect
          ? 'noVisibleEffect'
          : sanitizeShortText(typeof actionError === 'string' ? actionError : actionError?.code ?? actionError?.message, 80) ||
            'action_failed';
        const markRes = this._upsertForwardDeadEnd(session, {
          stateSig: originSig,
          actionSig: resolvedActionSig,
          reason: failReason,
          forceDeadEnd: false,
          source: 'auto_failure',
        });
        if (markRes.deadEnd) {
          deadEndMarked = {
            stateSig: markRes.stateSig,
            actionSig: markRes.actionSig,
            count: markRes.count,
            reason: markRes.reason,
            alternativeHint: markRes.alternativeHint,
          };
        }
      }
    }

    if (
      dedupeIfUnchanged === true &&
      !isIrreversible &&
      parent &&
      parent.lane === normLane &&
      (!cleanTabKey || !parent.tabKey || parent.tabKey === cleanTabKey) &&
      parent.modalDepth === parsedModalDepth &&
      (
        (parsedHistoryId !== null && parent.historyEntryId === parsedHistoryId) ||
        (cleanFp && parent.fingerprint === cleanFp)
      )
    ) {
      return {
        stateId: parent.stateId,
        depth: parent.depth,
        irreversible: parent.irreversible,
        formSubmit: parent.formSubmit,
        tabKey: parent.tabKey,
        origin: parent.origin,
        historyEntryId: parent.historyEntryId,
        deduped: true,
        cycleDetected: null,
        ...(deadEndMarked ? { deadEndMarked } : {}),
      };
    }

    const stateId = `st_${++session.seq}`;
    const depth = parent ? parent.depth + 1 : 0;
    const hasWindowHandle = windowHandle !== undefined && windowHandle !== null && String(windowHandle).trim() !== '';
    const nowTs = this._currentTime();

    const node = {
      stateId,
      seq: session.seq,
      parentId: parent ? parent.stateId : null,
      depth,
      lane: normLane,
      fingerprint: cleanFp,
      stateSig: resolvedStateSig,
      businessSig: resolvedBusinessSig,
      historyEntryId: parsedHistoryId,
      tabKey: cleanTabKey,
      origin: safeOrigin,
      url: cleanUrl,
      isBlank: isBlankUrl(url),
      title: sanitizeShortText(title, 120),
      windowHandle: hasWindowHandle ? windowHandle : null,
      modalDepth: parsedModalDepth,
      irreversible: isIrreversible,
      irreversibleReason,
      formSubmit: isFormSubmit,
      incomingAction: cleanIncomingAction,
      actionLabel: cleanActionLabel ?? cleanIncomingAction,
      actionSig: resolvedActionSig,
      inverseHint: normalizeInverseHint(inverseHint),
      ts: nowTs,
      deadEnd: false,
      deadEndReason: null,
    };

    session.nodes.set(stateId, node);
    session.currentStateId = stateId;
    if (normLane === 'desktop' && hasWindowHandle) {
      this._recordWindowActivationInternal(session, {
        windowHandle,
        pid: pid ?? processId,
        processName,
        title,
        windowCreateTime,
      });
    }
    this._evictNodeOverflow(session);

    // Record bounded transition history for stateful k-cycle detection (k in [2, 5]).
    const historyEntry = {
      stateId,
      fromStateSig: prevStateSig,
      stateSig: resolvedStateSig,
      actionSig: resolvedActionSig,
      businessSig: resolvedBusinessSig,
      hasProgressDelta: explicitProgress,
      lane: normLane,
      url: cleanUrl,
      modalDepth: parsedModalDepth,
      irreversible: isIrreversible,
      failed: isActionFailed,
      noVisibleEffect: isNoVisibleEffect,
      ts: nowTs,
    };
    session.transitionHistory.push(historyEntry);
    if (session.transitionHistory.length > this.maxTransitionHistory) {
      session.transitionHistory.splice(0, session.transitionHistory.length - this.maxTransitionHistory);
    }

    const cycleDetected = this.detectCycle(sessionId);
    if (cycleDetected) {
      session.lastCycleDetected = cycleDetected;
      session.activeCycleStateSigs = new Set(cycleDetected.states);
      const cycleReason = `k_cycle_period_${cycleDetected.period}`;
      for (const edge of cycleDetected.cycleEdges) {
        if (edge.fromStateSig && edge.actionSig) {
          this._upsertForwardDeadEnd(session, {
            stateSig: edge.fromStateSig,
            actionSig: edge.actionSig,
            reason: cycleReason,
            forceDeadEnd: true,
            source: 'auto_cycle',
            cycle: cycleDetected,
          });
        }
      }
    } else if (!isActionFailed && !isNoVisibleEffect) {
      const stateChanged = Boolean(resolvedStateSig && prevStateSig && resolvedStateSig !== prevStateSig);
      const businessChanged = Boolean(resolvedBusinessSig && prevBusinessSig && resolvedBusinessSig !== prevBusinessSig);
      const modalChanged = Boolean(parent && node.modalDepth !== parent.modalDepth);
      const escapedActiveCycle = Boolean(
        session.activeCycleStateSigs &&
          resolvedStateSig &&
          !session.activeCycleStateSigs.has(resolvedStateSig),
      );
      const hasGenuineAdvance =
        explicitProgress ||
        businessChanged ||
        isIrreversible ||
        escapedActiveCycle ||
        modalChanged ||
        (stateChanged && (!session.activeCycleStateSigs || !session.activeCycleStateSigs.has(resolvedStateSig)));

      if (hasGenuineAdvance) {
        // Genuine progress or state change cleanly clears prior forward dead-end marks
        // so valid later retries are never blocked.
        this._clearForwardDeadEnds(session);
      } else if (resolvedStateSig && session.deadEndActions.size > 0 && !session.activeCycleStateSigs) {
        // Even if prior dead-ends were marked directly before any transition, transitioning to a
        // different stateSig cleanly expires marks belonging to superseded states.
        this._clearForwardDeadEnds(session, { keepStateSigs: new Set([resolvedStateSig]) });
      }
    }

    if (resolvedStateSig) {
      session.activeStateSig = resolvedStateSig;
    }
    if (resolvedBusinessSig !== null) {
      session.activeBusinessSig = resolvedBusinessSig;
    } else if (resolvedStateSig && prevStateSig && resolvedStateSig !== prevStateSig) {
      session.activeBusinessSig = null;
    }

    return {
      stateId: node.stateId,
      depth: node.depth,
      irreversible: node.irreversible,
      ...(node.irreversibleReason ? { irreversibleReason: node.irreversibleReason } : {}),
      formSubmit: node.formSubmit,
      tabKey: node.tabKey,
      origin: node.origin,
      historyEntryId: node.historyEntryId,
      cycleDetected,
      ...(deadEndMarked ? { deadEndMarked } : {}),
    };
  }

  detectCycle(sessionIdOrOpts = 'default', maybeOpts = {}) {
    let sessionId = 'default';
    let opts = {};
    if (sessionIdOrOpts && typeof sessionIdOrOpts === 'object' && !Array.isArray(sessionIdOrOpts)) {
      sessionId = normalizeSessionId(sessionIdOrOpts.sessionId);
      opts = sessionIdOrOpts;
    } else {
      sessionId = normalizeSessionId(sessionIdOrOpts);
      opts = maybeOpts && typeof maybeOpts === 'object' ? maybeOpts : {};
    }

    const session = this._getSession(sessionId, { touch: false });
    if (!session || !Array.isArray(session.transitionHistory)) return null;
    const history = session.transitionHistory;
    const minPeriod = Math.max(
      CYCLE_DETECTOR_DEFAULTS.minPeriod,
      Math.trunc(Number(opts.minPeriod) || CYCLE_DETECTOR_DEFAULTS.minPeriod),
    );
    const maxPeriod = Math.min(
      CYCLE_DETECTOR_DEFAULTS.maxPeriod,
      Math.max(minPeriod, Math.trunc(Number(opts.maxPeriod) || CYCLE_DETECTOR_DEFAULTS.maxPeriod)),
    );

    if (history.length < minPeriod * 2) return null;

    // Detect smallest repeating zero-progress period k in [2, 5] over recent transitions.
    for (let k = minPeriod; k <= maxPeriod; k++) {
      if (history.length < 2 * k) continue;
      const win = history.slice(-2 * k);

      // Every entry in the candidate 2k window must carry a concrete state signature.
      if (win.some((item) => !item.stateSig)) continue;

      // Require >= 2 distinct states inside the k-period (self-loops k=1 are handled by isDeadEnd).
      const uniqueStates = new Set();
      for (let j = 0; j < k; j++) uniqueStates.add(win[j].stateSig);
      if (uniqueStates.size < 2) continue;

      // Zero-progress invariant: never classify irreversible writes or confirmed business/value deltas as a cycle.
      let hasProgress = false;
      for (let i = 1; i < win.length; i++) {
        if (win[i].irreversible === true || win[i].hasProgressDelta === true) {
          hasProgress = true;
          break;
        }
      }
      if (hasProgress) continue;

      // Verify state periodicity, repeating action sequence, and zero business/route/modal delta across phases.
      let matched = true;
      for (let j = 0; j < k; j++) {
        const first = win[j];
        const second = win[j + k];

        if (first.stateSig !== second.stateSig) {
          matched = false;
          break;
        }
        if (first.lane !== second.lane || first.modalDepth !== second.modalDepth) {
          matched = false;
          break;
        }
        if (first.businessSig !== null || second.businessSig !== null) {
          if (first.businessSig !== second.businessSig) {
            matched = false;
            break;
          }
        }
        if (first.url && second.url && first.url !== second.url) {
          matched = false;
          break;
        }

        if (j === 0) {
          // Entry edge into the cycle (j=0) may have a distinct incoming action (e.g. 'open') while
          // the second pass (j=k) closes the cycle from win[k-1] -> win[0].
          const actionsEqual = first.actionSig === second.actionSig;
          const isValidCycleEntry =
            first.fromStateSig !== second.fromStateSig &&
            second.fromStateSig === win[k - 1].stateSig;
          if (!actionsEqual && !isValidCycleEntry) {
            matched = false;
            break;
          }
        } else if (first.actionSig !== second.actionSig) {
          matched = false;
          break;
        }
      }

      if (!matched) continue;

      // Count how many consecutive k-cycles appear at the tail of transitionHistory.
      let repetitions = 2;
      let offset = history.length - 3 * k;
      while (offset >= 0) {
        let prevMatches = true;
        for (let j = 0; j < k; j++) {
          const earlier = history[offset + j];
          const ref = win[k + j];
          const bizMismatch =
            (earlier.businessSig !== null || ref.businessSig !== null) &&
            earlier.businessSig !== ref.businessSig;
          const urlMismatch = Boolean(earlier.url && ref.url && earlier.url !== ref.url);
          const actionMismatch =
            j === 0
              ? earlier.actionSig !== ref.actionSig && earlier.fromStateSig === ref.fromStateSig
              : earlier.actionSig !== ref.actionSig;
          if (
            !earlier.stateSig ||
            earlier.stateSig !== ref.stateSig ||
            earlier.lane !== ref.lane ||
            earlier.modalDepth !== ref.modalDepth ||
            earlier.irreversible === true ||
            earlier.hasProgressDelta === true ||
            bizMismatch ||
            urlMismatch ||
            actionMismatch
          ) {
            prevMatches = false;
            break;
          }
        }
        if (!prevMatches) break;
        repetitions += 1;
        offset -= k;
      }

      const states = win.slice(0, k).map((e) => e.stateSig);
      const actions = win.slice(k, 2 * k).map((e) => e.actionSig);
      const cycleEdges = win.slice(k, 2 * k).map((e, idx) => ({
        fromStateSig: e.fromStateSig ?? states[(idx + k - 1) % k],
        actionSig: e.actionSig,
        toStateSig: e.stateSig,
      }));
      const actionSummary = actions.filter(Boolean).join(' -> ') || 'repeated transitions';
      const advice = sanitizeShortText(
        `Detected ${k}-step zero-progress cycle (${states.join(' -> ')} -> ${states[0]}). Stop repeating [${actionSummary}]; backtrack to a prior safe checkpoint or choose a different control/strategy.`,
        260,
      );

      return {
        code: STATE_CYCLE_DETECTED,
        period: k,
        states,
        actions,
        cycleEdges,
        repetitions,
        zeroProgress: true,
        advice,
      };
    }

    return null;
  }

  _markNodeDeadEnd(sessionId, stateId, reason = 'dead_end') {
    const session = this._getSession(sessionId, { touch: true });
    if (!session) return { ok: false, reason: 'session_not_found' };

    const targetId =
      typeof stateId === 'string' && stateId.trim() ? stateId.trim() : session.currentStateId;
    if (!targetId) return { ok: false, reason: 'state_not_found' };

    const node = session.nodes.get(targetId);
    if (!node) return { ok: false, reason: 'state_not_found' };

    const cleanReason = sanitizeShortText(reason, 80) || 'dead_end';
    node.deadEnd = true;
    node.deadEndReason = cleanReason;

    const edgeRecord = {
      fromStateId: node.parentId,
      toStateId: node.stateId,
      action: node.actionLabel ?? node.incomingAction ?? null,
      lane: node.lane,
      reason: cleanReason,
      ...(node.fingerprint ? { fingerprint: node.fingerprint } : {}),
    };

    const existingIdx = session.deadEndEdges.findIndex((e) => e.toStateId === node.stateId);
    if (existingIdx >= 0) {
      session.deadEndEdges.splice(existingIdx, 1);
    }
    session.deadEndEdges.push(edgeRecord);
    const maxDeadEndStore = Math.max(STATE_GRAPH_DEFAULTS.maxDeadEndEdges, this.maxNodesPerSession);
    if (session.deadEndEdges.length > maxDeadEndStore) {
      session.deadEndEdges.splice(0, session.deadEndEdges.length - maxDeadEndStore);
    }

    return {
      ok: true,
      stateId: node.stateId,
      fromStateId: node.parentId,
      action: node.actionLabel ?? node.incomingAction ?? null,
      reason: cleanReason,
    };
  }

  markDeadEnd(arg1, arg2, arg3, arg4) {
    // Form 1: Object API -> markDeadEnd({ sessionId?, stateSig, actionSig, reason?, incrementOnly?, alternativeHint? })
    if (arg1 && typeof arg1 === 'object' && !Array.isArray(arg1) && arg2 === undefined) {
      const sid = normalizeSessionId(arg1.sessionId);
      if (arg1.stateSig !== undefined || arg1.actionSig !== undefined) {
        const session = this._getOrCreateSession(sid);
        return this._upsertForwardDeadEnd(session, {
          stateSig: arg1.stateSig,
          actionSig: arg1.actionSig,
          reason: arg1.reason ?? 'dead_end',
          forceDeadEnd: arg1.incrementOnly !== true,
          source: arg1.source ?? 'explicit',
          alternativeHint: arg1.alternativeHint ?? null,
        });
      }
      return this._markNodeDeadEnd(sid, arg1.stateId, arg1.reason ?? 'dead_end');
    }

    // Form 2: 4-argument forward API -> markDeadEnd(sessionId, stateSig, actionSig, reasonOrOpts)
    if (arg4 !== undefined) {
      const session = this._getOrCreateSession(arg1);
      const opts = arg4 && typeof arg4 === 'object' && !Array.isArray(arg4) ? arg4 : { reason: arg4 };
      return this._upsertForwardDeadEnd(session, {
        stateSig: arg2,
        actionSig: arg3,
        reason: opts.reason ?? 'dead_end',
        forceDeadEnd: opts.incrementOnly !== true,
        source: opts.source ?? 'explicit',
        alternativeHint: opts.alternativeHint ?? null,
      });
    }

    // Distinguish legacy node markDeadEnd(sessionId, stateId, reason) from
    // forward markDeadEnd(stateSig, actionSig, reason).
    const secondIsNullOrEmpty = arg2 === null || arg2 === undefined || String(arg2).trim() === '';
    const secondStr = secondIsNullOrEmpty ? '' : String(arg2).trim();
    const firstSession = this._getSession(arg1, { touch: false });
    const isLegacyNodeCall =
      secondIsNullOrEmpty ||
      STATE_ID_RE.test(secondStr) ||
      Boolean(firstSession && firstSession.nodes.has(secondStr));

    if (isLegacyNodeCall) {
      return this._markNodeDeadEnd(arg1, arg2, arg3 ?? 'dead_end');
    }

    // If arg1 is an existing sessionId AND arg2 matches a known stateSig in that session (3-arg form without reason),
    // treat as markDeadEnd(sessionId, stateSig, actionSig).
    if (
      arg3 !== undefined &&
      firstSession &&
      this._sessionHasStateSig(firstSession, secondStr) &&
      typeof arg3 === 'string' &&
      arg3.trim()
    ) {
      return this._upsertForwardDeadEnd(firstSession, {
        stateSig: secondStr,
        actionSig: arg3,
        reason: 'dead_end',
        forceDeadEnd: true,
        source: 'explicit',
      });
    }

    // Default forward API -> markDeadEnd(stateSig, actionSig, reasonOrOpts?) on 'default' session.
    const session = this._getOrCreateSession('default');
    const opts = arg3 && typeof arg3 === 'object' && !Array.isArray(arg3) ? arg3 : { reason: arg3 };
    return this._upsertForwardDeadEnd(session, {
      stateSig: arg1,
      actionSig: arg2,
      reason: opts.reason ?? 'dead_end',
      forceDeadEnd: opts.incrementOnly !== true,
      source: opts.source ?? 'explicit',
      alternativeHint: opts.alternativeHint ?? null,
    });
  }

  recordActionFailure(arg1, arg2, arg3, arg4) {
    let sessionId = 'default';
    let stateSig;
    let actionSig;
    let reason = 'action_failed';
    if (arg1 && typeof arg1 === 'object' && !Array.isArray(arg1) && arg2 === undefined) {
      sessionId = normalizeSessionId(arg1.sessionId);
      stateSig = arg1.stateSig;
      actionSig = arg1.actionSig;
      reason = arg1.reason ?? (arg1.noVisibleEffect === true ? 'noVisibleEffect' : 'action_failed');
    } else if (arg4 !== undefined) {
      sessionId = normalizeSessionId(arg1);
      stateSig = arg2;
      actionSig = arg3;
      reason = arg4 ?? 'action_failed';
    } else {
      stateSig = arg1;
      actionSig = arg2;
      reason = arg3 ?? 'action_failed';
    }
    const session = this._getOrCreateSession(sessionId);
    return this._upsertForwardDeadEnd(session, {
      stateSig,
      actionSig,
      reason,
      forceDeadEnd: false,
      source: 'auto_failure',
    });
  }

  _checkForwardDeadEnd(sessionId, stateSig, actionSig) {
    const empty = { deadEnd: false, count: 0, reason: null, alternativeHint: null };
    const cleanStateSig = normalizeSig(stateSig, 160);
    const cleanActionSig = normalizeSig(actionSig, 160);
    if (!cleanStateSig || !cleanActionSig) return empty;
    const session = this._getSession(sessionId, { touch: false });
    if (!session) return empty;
    this._pruneExpiredDeadEndActions(session);
    const rec = session.deadEndActions.get(makeDeadEndActionKey(cleanStateSig, cleanActionSig));
    if (!rec) return empty;
    return {
      deadEnd: rec.deadEnd === true,
      count: rec.count,
      reason: rec.reason ?? null,
      alternativeHint: rec.deadEnd === true ? rec.alternativeHint ?? null : null,
    };
  }

  checkDeadEnd(arg1, arg2, arg3) {
    if (arg1 && typeof arg1 === 'object' && !Array.isArray(arg1) && arg2 === undefined) {
      return this._checkForwardDeadEnd(arg1.sessionId ?? 'default', arg1.stateSig, arg1.actionSig);
    }
    if (arg3 !== undefined) {
      return this._checkForwardDeadEnd(arg1, arg2, arg3);
    }
    return this._checkForwardDeadEnd('default', arg1, arg2);
  }

  clearDeadEnds(sessionId = 'default', stateSig = null) {
    const session = this._getSession(sessionId, { touch: false });
    if (!session) return { ok: true, cleared: 0 };
    const before = session.deadEndActions.size;
    if (stateSig === null || stateSig === undefined) {
      this._clearForwardDeadEnds(session);
      if (session.transitionHistory.length > 0) {
        session.transitionHistory.length = 0;
      }
    } else {
      const target = normalizeSig(stateSig, 160);
      for (const [key, rec] of session.deadEndActions.entries()) {
        if (rec.stateSig === target) session.deadEndActions.delete(key);
      }
      if (target && session.activeCycleStateSigs && session.activeCycleStateSigs.has(target)) {
        session.activeCycleStateSigs = null;
        session.lastCycleDetected = null;
        session.transitionHistory.length = 0;
      }
    }
    return { ok: true, cleared: before - session.deadEndActions.size };
  }

  isDeadEnd(arg1, arg2, arg3) {
    // Form 1: Single object with stateSig/actionSig -> forward guard object result.
    if (arg1 && typeof arg1 === 'object' && !Array.isArray(arg1) && arg2 === undefined) {
      return this._checkForwardDeadEnd(arg1.sessionId ?? 'default', arg1.stateSig, arg1.actionSig);
    }

    // Form 2: 3-argument forward API -> isDeadEnd(sessionId, stateSig, actionSig).
    if (arg3 !== undefined) {
      return this._checkForwardDeadEnd(arg1, arg2, arg3);
    }

    // Form 3: 2-argument with object query -> forward if stateSig/actionSig/detailed present; else legacy boolean.
    if (arg2 && typeof arg2 === 'object' && !Array.isArray(arg2)) {
      if (arg2.stateSig !== undefined || arg2.actionSig !== undefined || arg2.detailed === true) {
        return this._checkForwardDeadEnd(arg1, arg2.stateSig ?? arg2.fingerprint, arg2.actionSig ?? arg2.action);
      }
      const session = this._getSession(arg1, { touch: false });
      if (!session) return false;
      const { stateId, fromStateId, action, fingerprint } = arg2;
      if (stateId && session.nodes.get(stateId)?.deadEnd) return true;
      return session.deadEndEdges.some((edge) => {
        if (fromStateId && edge.fromStateId !== fromStateId) return false;
        if (action && edge.action !== action) return false;
        if (fingerprint && edge.fingerprint !== fingerprint) return false;
        return Boolean(fromStateId || action || fingerprint);
      });
    }

    // Form 4: 2-argument strings -> preserve legacy isDeadEnd(sessionId, stateId) boolean return when
    // arg2 is a stateId ('st_<n>') or existing node id in session arg1; otherwise run forward guard
    // isDeadEnd(stateSig, actionSig) on default session.
    if (typeof arg2 === 'string') {
      const trimmed2 = arg2.trim();
      const maybeSession = this._getSession(arg1, { touch: false });
      if (STATE_ID_RE.test(trimmed2) || Boolean(maybeSession && maybeSession.nodes.has(trimmed2))) {
        if (!maybeSession) return false;
        const node = maybeSession.nodes.get(trimmed2);
        return Boolean(node?.deadEnd);
      }
      return this._checkForwardDeadEnd('default', arg1, arg2);
    }

    return false;
  }

  planBacktrack(sessionIdOrParams, maybeOptions) {
    let sessionId;
    let options;
    if (
      sessionIdOrParams &&
      typeof sessionIdOrParams === 'object' &&
      !Array.isArray(sessionIdOrParams) &&
      maybeOptions === undefined
    ) {
      sessionId = normalizeSessionId(sessionIdOrParams.sessionId);
      options = sessionIdOrParams;
    } else {
      sessionId = normalizeSessionId(sessionIdOrParams);
      options = maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {};
    }

    const {
      toStateId,
      steps,
      currentLane,
      currentTabKey,
      currentHistoryIndex,
      historyEntries,
    } = options;

    const explicitTargetId = typeof toStateId === 'string' && toStateId.trim() ? toStateId.trim() : null;
    const hasExplicitSteps = steps !== undefined && steps !== null;

    // HARD LIMIT CHECK: strictly reject steps > MAX_BACKTRACK_STEPS (5) before any planning/dispatch.
    if (hasExplicitSteps) {
      const rawSteps = Number(steps);
      if (Number.isFinite(rawSteps) && rawSteps > this.maxBacktrackSteps) {
        return failBacktrackPlan(
          BACKTRACK_LIMIT_EXCEEDED,
          `Requested backtrack steps (${rawSteps}) exceeds hard limit (${this.maxBacktrackSteps}).`,
          {
            maxSteps: this.maxBacktrackSteps,
            requestedSteps: rawSteps,
          },
        );
      }
      if (!Number.isFinite(rawSteps) || !Number.isInteger(rawSteps) || rawSteps < 1) {
        return failBacktrackPlan(
          'BACKTRACK_INVALID_STEPS',
          `Backtrack steps must be an integer between 1 and ${this.maxBacktrackSteps}.`,
          {
            maxSteps: this.maxBacktrackSteps,
            requestedSteps: steps,
          },
        );
      }
    }

    const session = this._getSession(sessionId, { touch: true });
    if (!session || !session.currentStateId) {
      return failBacktrackPlan('BACKTRACK_NO_STATE', 'No recorded state graph history for this session.');
    }

    const current = session.nodes.get(session.currentStateId);
    if (!current) {
      return failBacktrackPlan('BACKTRACK_NO_STATE', 'Current state node no longer exists in session.');
    }

    const normCurrentTabKey = normalizeTabKey(currentTabKey);
    const normCurrentLane = currentLane ? normalizeLane(currentLane) : current.lane;
    const traversed = [];
    let target = null;
    let stoppedAtHistoryBoundary = false;

    if (explicitTargetId) {
      // When both toStateId and steps are passed, toStateId is authoritative:
      // steps MUST NEVER override targetStateId or jump past an irreversible barrier.
      if (explicitTargetId === current.stateId) {
        return failBacktrackPlan('BACKTRACK_ALREADY_AT_TARGET', `Session is already at target state ${explicitTargetId}.`);
      }
      let cursor = current;
      const seen = new Set([cursor.stateId]);
      while (cursor && cursor.parentId) {
        if (seen.has(cursor.parentId)) break;
        const parent = session.nodes.get(cursor.parentId);
        if (!parent) break;
        seen.add(parent.stateId);
        traversed.push({ edgeNode: cursor, fromNode: parent, toNode: cursor });
        if (parent.stateId === explicitTargetId) {
          target = parent;
          break;
        }
        cursor = parent;
      }
      if (!target) {
        return failBacktrackPlan('BACKTRACK_TARGET_NOT_FOUND', `Target state "${explicitTargetId}" was not found in current ancestor chain.`);
      }
      if (target.isBlank) {
        return failBacktrackPlan(
          'BACKTRACK_BLANK_TARGET_FORBIDDEN',
          `Refused backtrack to blank page state "${explicitTargetId}" (about:blank).`,
        );
      }
    } else {
      const requestedSteps = hasExplicitSteps ? Math.trunc(Number(steps)) : 1;
      const maxHistorySteps =
        normCurrentLane === 'browser' && Number.isInteger(currentHistoryIndex) && currentHistoryIndex >= 0
          ? currentHistoryIndex
          : null;

      let cursor = current;
      const seen = new Set([cursor.stateId]);
      while (traversed.length < requestedSteps && cursor && cursor.parentId) {
        if (seen.has(cursor.parentId)) break;
        const parent = session.nodes.get(cursor.parentId);
        if (!parent) break;

        // If the edge we are about to reverse is irreversible, include it so the barrier check below
        // explicitly refuses with BACKTRACK_IRREVERSIBLE_BARRIER instead of silently stopping short.
        const edgeIsIrreversible = cursor.irreversible === true || cursor.formSubmit === true;

        if (!edgeIsIrreversible) {
          // Never cross backwards into about:blank when history runs out.
          if (parent.isBlank) {
            stoppedAtHistoryBoundary = true;
            break;
          }
          // Honor live browser navigation history depth when supplied by caller.
          if (maxHistorySteps !== null && parent.lane === 'browser') {
            const nextStepCount = traversed.length + 1;
            if (nextStepCount > maxHistorySteps) {
              stoppedAtHistoryBoundary = true;
              break;
            }
            if (Array.isArray(historyEntries)) {
              const histEntry = historyEntries[currentHistoryIndex - nextStepCount];
              if (!histEntry || isBlankUrl(histEntry.url)) {
                stoppedAtHistoryBoundary = true;
                break;
              }
            }
          }
          // If caller pinned a browser tab and both nodes belong to explicit but different tabs,
          // stop rather than silently reversing an unrelated tab's history as same-tab steps.
          if (
            normCurrentTabKey &&
            normCurrentLane === 'browser' &&
            cursor.lane === 'browser' &&
            parent.lane === 'browser' &&
            parent.tabKey &&
            parent.tabKey !== normCurrentTabKey &&
            cursor.tabKey === normCurrentTabKey
          ) {
            stoppedAtHistoryBoundary = true;
            break;
          }
        }

        seen.add(parent.stateId);
        traversed.push({ edgeNode: cursor, fromNode: parent, toNode: cursor });
        cursor = parent;
        if (edgeIsIrreversible) break;
      }

      if (traversed.length === 0) {
        return failBacktrackPlan(
          stoppedAtHistoryBoundary ? 'BACKTRACK_HISTORY_EXHAUSTED' : 'BACKTRACK_NO_ANCESTOR',
          stoppedAtHistoryBoundary
            ? 'No non-blank reversible history remains before current state.'
            : 'No reversible ancestor state available to backtrack.',
          {
            blockedReason: 'BACKTRACK_NO_ANCESTOR',
          },
        );
      }
      target = traversed[traversed.length - 1].fromNode;
    }

    // HARD SAFETY REDLINE: scan EVERY intermediate edge between current and target.
    // If ANY edge is irreversible or formSubmit, unconditionally refuse automatic backtrack.
    for (const step of traversed) {
      if (step.edgeNode.irreversible === true || step.edgeNode.formSubmit === true) {
        const barrierAction = step.edgeNode.actionLabel || step.edgeNode.incomingAction || 'irreversible_action';
        return failBacktrackPlan(
          BACKTRACK_IRREVERSIBLE_BARRIER,
          `Cannot backtrack across irreversible action "${barrierAction}" at state ${step.edgeNode.stateId}.`,
          {
            blockedReason: BACKTRACK_IRREVERSIBLE_BARRIER,
            barrierStateId: step.edgeNode.stateId,
            barrierAction,
            barrierNode: snapshotNode(step.edgeNode),
          },
        );
      }
    }

    if (traversed.length > this.maxBacktrackSteps) {
      return failBacktrackPlan(
        BACKTRACK_LIMIT_EXCEEDED,
        `Target state "${target.stateId}" requires ${traversed.length} steps, exceeding hard limit (${this.maxBacktrackSteps}).`,
        {
          blockedReason: 'BACKTRACK_MAX_STEPS_EXCEEDED',
          maxSteps: this.maxBacktrackSteps,
          requiredSteps: traversed.length,
        },
      );
    }

    const strategy = selectBacktrackStrategy(current, target, traversed);
    const inverseActions = buildInverseActions(strategy, current, target, traversed);
    const plannedSteps = buildPlannedSteps(traversed);

    return {
      ok: true,
      code: 'OK',
      reason: stoppedAtHistoryBoundary ? 'backtrack_planned_clamped_to_history' : 'backtrack_planned',
      targetState: snapshotNode(target),
      targetStateId: target.stateId,
      stepsToReverse: traversed.length,
      plannedSteps,
      strategy,
      inverseActions,
      barrierNode: null,
      ...(stoppedAtHistoryBoundary ? { stoppedAtHistoryBoundary: true } : {}),
    };
  }

  commitBacktrackStep(sessionIdOrTarget, maybeTargetStateId, maybeOpts) {
    let sessionId = null;
    let targetStateId = null;
    let opts = {};

    if (sessionIdOrTarget && typeof sessionIdOrTarget === 'object' && !Array.isArray(sessionIdOrTarget)) {
      sessionId = sessionIdOrTarget.sessionId ? normalizeSessionId(sessionIdOrTarget.sessionId) : null;
      targetStateId = typeof sessionIdOrTarget.targetStateId === 'string'
        ? sessionIdOrTarget.targetStateId.trim()
        : (typeof sessionIdOrTarget.stateId === 'string' ? sessionIdOrTarget.stateId.trim() : null);
      opts = sessionIdOrTarget;
    } else if (maybeTargetStateId === undefined) {
      targetStateId = typeof sessionIdOrTarget === 'string' ? sessionIdOrTarget.trim() : null;
    } else if (typeof maybeTargetStateId === 'object' && maybeTargetStateId !== null) {
      targetStateId = typeof sessionIdOrTarget === 'string' ? sessionIdOrTarget.trim() : null;
      opts = maybeTargetStateId;
      if (opts.sessionId) sessionId = normalizeSessionId(opts.sessionId);
    } else {
      sessionId = normalizeSessionId(sessionIdOrTarget);
      targetStateId = typeof maybeTargetStateId === 'string' ? maybeTargetStateId.trim() : null;
      opts = maybeOpts && typeof maybeOpts === 'object' ? maybeOpts : {};
    }

    if (!targetStateId) {
      return { ok: false, code: 'BACKTRACK_INVALID_TARGET', reason: 'targetStateId is required.' };
    }

    let resolvedSid = sessionId;
    let session = resolvedSid ? this._getSession(resolvedSid, { touch: true }) : null;
    if (!session && !resolvedSid) {
      // Single-argument commitBacktrackStep(targetStateId) resolves uniquely across live sessions.
      const matches = [];
      for (const [sid, candidate] of this._sessions.entries()) {
        if (candidate.nodes.has(targetStateId)) {
          matches.push([sid, candidate]);
        }
      }
      if (matches.length === 1) {
        [resolvedSid, session] = matches[0];
        this._getSession(resolvedSid, { touch: true });
      } else if (matches.length > 1) {
        return {
          ok: false,
          code: 'BACKTRACK_SESSION_AMBIGUOUS',
          reason: `targetStateId "${targetStateId}" exists in multiple sessions; pass sessionId explicitly.`,
        };
      }
    }

    if (!session) {
      return { ok: false, code: 'BACKTRACK_NO_STATE', reason: 'Session not found in state graph.' };
    }

    const targetNode = session.nodes.get(targetStateId);
    if (!targetNode) {
      return { ok: false, code: 'BACKTRACK_TARGET_NOT_FOUND', reason: `State "${targetStateId}" not found in session.` };
    }
    if (targetNode.isBlank) {
      return { ok: false, code: 'BACKTRACK_BLANK_TARGET_FORBIDDEN', reason: 'Cannot commit cursor to about:blank.' };
    }

    const previousStateId = session.currentStateId;
    if (previousStateId && previousStateId !== targetStateId) {
      // Verify the committed step does not cross an irreversible barrier from current cursor.
      let cursor = session.nodes.get(previousStateId);
      const seen = new Set(cursor ? [cursor.stateId] : []);
      const departedNodes = [];
      let reached = false;
      while (cursor && cursor.parentId) {
        if (cursor.irreversible === true || cursor.formSubmit === true) {
          return {
            ok: false,
            code: BACKTRACK_IRREVERSIBLE_BARRIER,
            reason: `Refused cursor commit across irreversible state "${cursor.stateId}".`,
            barrierNode: snapshotNode(cursor),
          };
        }
        departedNodes.push(cursor);
        if (cursor.parentId === targetStateId) {
          reached = true;
          break;
        }
        if (seen.has(cursor.parentId)) break;
        const parent = session.nodes.get(cursor.parentId);
        if (!parent) break;
        seen.add(parent.stateId);
        cursor = parent;
      }
      if (!reached) {
        return {
          ok: false,
          code: 'BACKTRACK_TARGET_NOT_ANCESTOR',
          reason: `State "${targetStateId}" is not a reversible ancestor of current state "${previousStateId}".`,
        };
      }
      if (opts.markDeadEnd === true) {
        const deadReason = sanitizeShortText(opts.reason, 80) || 'backtracked';
        for (const dep of departedNodes) {
          this.markDeadEnd(resolvedSid, dep.stateId, deadReason);
        }
      }
    }

    session.currentStateId = targetStateId;
    return {
      ok: true,
      code: 'OK',
      sessionId: resolvedSid,
      previousStateId,
      currentStateId: targetStateId,
      targetState: snapshotNode(targetNode),
    };
  }

  // ---------------------------------------------------------------------------
  // Non-Sensitive Form Field Old-Value Undo Journal (W7R-07 W7-P0-3)
  // ---------------------------------------------------------------------------

  recordUndoSnapshot(sessionIdOrParams, maybePayload) {
    let sessionId;
    let payload;
    if (
      sessionIdOrParams &&
      typeof sessionIdOrParams === 'object' &&
      !Array.isArray(sessionIdOrParams) &&
      maybePayload === undefined
    ) {
      sessionId = normalizeSessionId(sessionIdOrParams.sessionId);
      payload = sessionIdOrParams;
    } else {
      sessionId = normalizeSessionId(sessionIdOrParams);
      payload = maybePayload && typeof maybePayload === 'object' ? maybePayload : {};
    }

    const session = this._getOrCreateSession(sessionId);
    const lane = normalizeLane(payload.lane ?? (payload.windowHandle !== undefined ? 'desktop' : 'browser'));
    const tabKey = normalizeTabKey(payload.tabKey);
    const windowHandle =
      payload.windowHandle !== undefined && payload.windowHandle !== null && String(payload.windowHandle).trim() !== ''
        ? payload.windowHandle
        : null;
    const targetId = sanitizeShortText(payload.targetId ?? payload.elementId, 120);
    const fieldLabel = sanitizeShortText(payload.fieldLabel ?? payload.name, 80);
    const sensitive = isSensitiveUndoInput({
      sensitive: payload.sensitive === true,
      fieldLabel,
      targetId,
      previousValue: payload.previousValue,
    });
    const undoId = `undo_${++session.undoSeq}`;
    const ts = this._currentTime();

    if (sensitive) {
      // HARD PRIVACY REDLINE: NEVER store sensitive plaintext; push a zero-plaintext sentinel
      // so popUndoSnapshot reports a clear non-undoable reason instead of silently undoing an older field.
      const sentinel = {
        undoId,
        sessionId,
        lane,
        tabKey,
        windowHandle,
        targetId,
        fieldLabel,
        previousValue: null,
        sensitive: true,
        undoable: false,
        code: 'UNDO_SENSITIVE_FIELD_FORBIDDEN',
        reason: 'Sensitive field plaintext is never stored and cannot be undone.',
        stateId: session.currentStateId,
        stateSeq: session.seq,
        ts,
      };
      session.undoJournal.push(sentinel);
      if (session.undoJournal.length > this.maxUndoEntriesPerSession) {
        session.undoJournal.splice(0, session.undoJournal.length - this.maxUndoEntriesPerSession);
      }
      return {
        ok: false,
        recorded: false,
        undoable: false,
        sensitive: true,
        code: 'UNDO_SENSITIVE_FIELD_FORBIDDEN',
        reason: sentinel.reason,
        undoId,
      };
    }

    const rawPrev = payload.previousValue === undefined || payload.previousValue === null ? '' : String(payload.previousValue);
    const truncated = rawPrev.length > UNDO_JOURNAL_DEFAULTS.maxValueChars;
    const storedPrev = truncated ? rawPrev.slice(0, UNDO_JOURNAL_DEFAULTS.maxValueChars) : rawPrev;

    const entry = {
      undoId,
      sessionId,
      lane,
      tabKey,
      windowHandle,
      targetId,
      fieldLabel,
      previousValue: storedPrev,
      truncated,
      sensitive: false,
      undoable: true,
      stateId: session.currentStateId,
      stateSeq: session.seq,
      ts,
    };
    session.undoJournal.push(entry);
    if (session.undoJournal.length > this.maxUndoEntriesPerSession) {
      session.undoJournal.splice(0, session.undoJournal.length - this.maxUndoEntriesPerSession);
    }
    return {
      ok: true,
      recorded: true,
      undoable: true,
      sensitive: false,
      undoId,
      count: session.undoJournal.length,
    };
  }

  _findIrreversibleBarrierSince(session, sinceStateSeq) {
    if (!session || !session.currentStateId) return null;
    let cursor = session.nodes.get(session.currentStateId);
    const seen = new Set();
    while (cursor && !seen.has(cursor.stateId)) {
      seen.add(cursor.stateId);
      if (typeof sinceStateSeq === 'number' && cursor.seq <= sinceStateSeq) {
        break;
      }
      if (cursor.irreversible === true || cursor.formSubmit === true) {
        return cursor;
      }
      cursor = cursor.parentId ? session.nodes.get(cursor.parentId) : null;
    }
    return null;
  }

  _findUndoIndex(session, { lane, tabKey, windowHandle } = {}) {
    const filterLane = lane !== undefined && lane !== null ? normalizeLane(lane) : null;
    const filterTab = normalizeTabKey(tabKey);
    const filterHwnd = normalizeHandleForCompare(windowHandle);
    for (let i = session.undoJournal.length - 1; i >= 0; i--) {
      const entry = session.undoJournal[i];
      if (filterLane && entry.lane !== filterLane) continue;
      if (filterTab && entry.tabKey !== filterTab) continue;
      if (filterHwnd && normalizeHandleForCompare(entry.windowHandle) !== filterHwnd) continue;
      return i;
    }
    return -1;
  }

  popUndoSnapshot(sessionIdOrParams, maybeOpts) {
    let sessionId;
    let opts;
    if (
      sessionIdOrParams &&
      typeof sessionIdOrParams === 'object' &&
      !Array.isArray(sessionIdOrParams) &&
      maybeOpts === undefined
    ) {
      sessionId = normalizeSessionId(sessionIdOrParams.sessionId);
      opts = sessionIdOrParams;
    } else {
      sessionId = normalizeSessionId(sessionIdOrParams);
      opts = maybeOpts && typeof maybeOpts === 'object' ? maybeOpts : {};
    }

    const session = this._getSession(sessionId, { touch: true });
    if (!session || session.undoJournal.length === 0) {
      return {
        ok: false,
        undoable: false,
        code: 'UNDO_JOURNAL_EMPTY',
        reason: 'No undo snapshot recorded for this session.',
        entry: null,
      };
    }

    const idx = this._findUndoIndex(session, opts);
    if (idx < 0) {
      return {
        ok: false,
        undoable: false,
        code: 'UNDO_JOURNAL_EMPTY',
        reason: 'No matching undo snapshot found for the requested lane/target.',
        entry: null,
      };
    }

    const candidate = session.undoJournal[idx];
    if (candidate.sensitive === true || candidate.undoable === false) {
      session.undoJournal.splice(idx, 1);
      return {
        ok: false,
        undoable: false,
        sensitive: true,
        code: candidate.code || 'UNDO_SENSITIVE_FIELD_FORBIDDEN',
        reason: candidate.reason || 'Sensitive field plaintext was not stored and cannot be undone.',
        entry: {
          undoId: candidate.undoId,
          sessionId: candidate.sessionId,
          lane: candidate.lane,
          tabKey: candidate.tabKey,
          windowHandle: candidate.windowHandle,
          targetId: candidate.targetId,
          fieldLabel: candidate.fieldLabel,
          previousValue: null,
          sensitive: true,
          undoable: false,
        },
      };
    }

    const barrier = this._findIrreversibleBarrierSince(session, candidate.stateSeq);
    if (barrier) {
      return {
        ok: false,
        undoable: false,
        code: BACKTRACK_IRREVERSIBLE_BARRIER,
        reason: `Cannot undo field edit across irreversible action "${barrier.actionLabel || barrier.incomingAction || 'irreversible_action'}".`,
        barrierNode: snapshotNode(barrier),
        entry: null,
      };
    }

    const [entry] = session.undoJournal.splice(idx, 1);
    return {
      ok: true,
      undoable: true,
      sensitive: false,
      code: 'OK',
      reason: 'undo_snapshot_ready',
      entry: { ...entry },
    };
  }

  peekUndoSnapshot(sessionIdOrParams, maybeOpts) {
    let sessionId;
    let opts;
    if (
      sessionIdOrParams &&
      typeof sessionIdOrParams === 'object' &&
      !Array.isArray(sessionIdOrParams) &&
      maybeOpts === undefined
    ) {
      sessionId = normalizeSessionId(sessionIdOrParams.sessionId);
      opts = sessionIdOrParams;
    } else {
      sessionId = normalizeSessionId(sessionIdOrParams);
      opts = maybeOpts && typeof maybeOpts === 'object' ? maybeOpts : {};
    }

    const session = this._getSession(sessionId, { touch: false });
    if (!session || session.undoJournal.length === 0) return null;
    const idx = this._findUndoIndex(session, opts);
    if (idx < 0) return null;
    const entry = session.undoJournal[idx];
    const barrier = !entry.sensitive ? this._findIrreversibleBarrierSince(session, entry.stateSeq) : null;
    return {
      undoId: entry.undoId,
      lane: entry.lane,
      tabKey: entry.tabKey,
      windowHandle: entry.windowHandle,
      targetId: entry.targetId,
      fieldLabel: entry.fieldLabel,
      sensitive: entry.sensitive === true,
      undoable: entry.undoable === true && !barrier,
      ...(barrier ? { blockedByBarrier: barrier.stateId } : {}),
      ts: entry.ts,
    };
  }

  getRecoverySummary(sessionId) {
    const session = this._getSession(sessionId, { touch: true });
    if (!session) {
      return {
        currentStateId: null,
        backtrackCandidates: [],
        deadEndEdges: [],
      };
    }

    const current = session.currentStateId ? session.nodes.get(session.currentStateId) ?? null : null;
    const backtrackCandidates = [];

    if (current) {
      let cursor = current;
      const traversed = [];
      const seen = new Set([cursor.stateId]);
      while (
        traversed.length < this.maxBacktrackSteps &&
        backtrackCandidates.length < STATE_GRAPH_DEFAULTS.maxBacktrackCandidates &&
        cursor &&
        cursor.parentId
      ) {
        // HARD SAFETY REDLINE: never propose any checkpoint beyond an irreversible edge.
        if (cursor.irreversible === true || cursor.formSubmit === true) break;
        if (seen.has(cursor.parentId)) break;
        const parent = session.nodes.get(cursor.parentId);
        if (!parent) break;
        if (parent.isBlank) break;
        seen.add(parent.stateId);
        traversed.push({ edgeNode: cursor, fromNode: parent, toNode: cursor });

        if (!parent.deadEnd) {
          const strategy = selectBacktrackStrategy(current, parent, traversed);
          backtrackCandidates.push({
            stateId: parent.stateId,
            lane: parent.lane,
            stepsBack: traversed.length,
            strategy,
            ...(parent.tabKey ? { tabKey: parent.tabKey } : {}),
            ...(parent.origin ? { origin: parent.origin } : {}),
            ...(parent.url ? { url: parent.url } : {}),
            ...(parent.title ? { title: parent.title } : {}),
            ...(parent.windowHandle !== null ? { windowHandle: parent.windowHandle } : {}),
            ...(parent.historyEntryId !== null ? { historyEntryId: parent.historyEntryId } : {}),
            ...(parent.fingerprint ? { fingerprint: parent.fingerprint } : {}),
          });
        }
        cursor = parent;
      }
    }

    const deadEndEdges = session.deadEndEdges
      .slice(-STATE_GRAPH_DEFAULTS.maxDeadEndEdges)
      .map((edge) => ({
        fromStateId: edge.fromStateId,
        toStateId: edge.toStateId,
        action: edge.action,
        lane: edge.lane,
        reason: edge.reason,
      }));

    const activeCycle = this.detectCycle(sessionId);
    return {
      currentStateId: current ? current.stateId : null,
      backtrackCandidates,
      deadEndEdges,
      ...(activeCycle ? { cycleDetected: activeCycle } : {}),
    };
  }

  resetSession(sessionId) {
    this._sessions.delete(normalizeSessionId(sessionId));
  }

  resetAll() {
    this._sessions.clear();
  }

  clear(sessionId) {
    if (sessionId === undefined || sessionId === null) {
      this.resetAll();
    } else {
      this.resetSession(sessionId);
    }
  }

  getSessionState(sessionId) {
    const session = this._getSession(sessionId, { touch: false });
    if (!session) {
      return {
        currentStateId: null,
        nodeCount: 0,
        deadEndCount: 0,
        windowHistoryCount: 0,
        undoCount: 0,
        transitionHistoryCount: 0,
        forwardDeadEndCount: 0,
      };
    }
    this._pruneExpiredDeadEndActions(session);
    let forwardDeadEndCount = 0;
    for (const rec of session.deadEndActions.values()) {
      if (rec.deadEnd) forwardDeadEndCount += 1;
    }
    return {
      currentStateId: session.currentStateId,
      nodeCount: session.nodes.size,
      deadEndCount: session.deadEndEdges.length,
      windowHistoryCount: session.windowActivationHistory.length,
      undoCount: session.undoJournal.length,
      transitionHistoryCount: session.transitionHistory.length,
      forwardDeadEndCount,
    };
  }

  getStats() {
    let totalNodes = 0;
    let totalUndoEntries = 0;
    for (const session of this._sessions.values()) {
      totalNodes += session.nodes.size;
      totalUndoEntries += session.undoJournal.length;
    }
    return {
      sessions: this._sessions.size,
      maxSessions: this.maxSessions,
      maxNodesPerSession: this.maxNodesPerSession,
      maxBacktrackSteps: this.maxBacktrackSteps,
      totalNodes,
      totalUndoEntries,
    };
  }
}

export function createStateGraph({
  maxNodesPerSession = STATE_GRAPH_DEFAULTS.maxNodesPerSession,
  maxSessions = STATE_GRAPH_DEFAULTS.maxSessions,
  maxBacktrackSteps = STATE_GRAPH_DEFAULTS.maxBacktrackSteps,
  maxUndoEntriesPerSession = UNDO_JOURNAL_DEFAULTS.maxEntriesPerSession,
  deadEndFailureThreshold = DEAD_END_GUARD_DEFAULTS.failureThreshold,
  deadEndTtlMs = DEAD_END_GUARD_DEFAULTS.ttlMs,
  maxTransitionHistory = CYCLE_DETECTOR_DEFAULTS.maxHistoryEntries,
  maxDeadEndActionsPerSession = DEAD_END_GUARD_DEFAULTS.maxEntriesPerSession,
  now,
} = {}) {
  return new StateGraph({
    maxNodesPerSession,
    maxSessions,
    maxBacktrackSteps,
    maxUndoEntriesPerSession,
    deadEndFailureThreshold,
    deadEndTtlMs,
    maxTransitionHistory,
    maxDeadEndActionsPerSession,
    now,
  });
}

// ============================================================================
// M8 Pre-Completion Hygiene Audit (Zero-Plaintext, Bounded, Deterministic)
// ============================================================================

export const MAX_COMPLETION_HAZARDS = 5;

export const COMPLETION_HAZARD_CODES = Object.freeze({
  UNSAVED_DIRTY_WINDOW: 'unsaved_dirty_window',
  UNSUBMITTED_FORM_EDITS: 'unsubmitted_form_edits',
  ACTIVE_VALIDATION_ERRORS: 'active_validation_errors',
  PENDING_DOWNLOAD: 'pending_download',
  UNCONSUMED_ARTIFACT: 'unconsumed_artifact',
});

const MAX_COMPLETION_TARGET_HINT_CHARS = 64;
const COMPLETION_OPAQUE_APP_KEY_RE = /^win:[a-z][a-z0-9._#-]{0,28}$/i;
const COMPLETION_OPAQUE_PROCESS_RE = /^([a-z][a-z0-9_-]{1,23})(?:\.exe)?$/i;
const COMPLETION_OPAQUE_HWND_STR_RE = /^(?:hwnd:(0x[0-9a-f]{1,16}|[1-9]\d{0,18})|(0x[0-9a-f]{1,16}))$/i;
const COMPLETION_OPAQUE_TAB_KEY_RE = /^(?:(?:web|tab):)?((?:[bt]\d+(?::t\d+)?|(?:t|tab|cdp|bidi)[_-][a-z0-9_-]{1,20}|tab\d+))$/i;
const COMPLETION_OPAQUE_DOWNLOAD_ID_RE = /^((?:dl|download)[_-][a-z0-9]{1,16})$/i;
const COMPLETION_OPAQUE_ARTIFACT_ID_RE = /^(?:\$artifact:)?(art_[0-9a-f]{4,16})$/i;
const COMPLETION_OPAQUE_SLOT_RE = /^(?:\$artifact:)?((?:download|extract)_[1-9][0-9]?)$/;
const COMPLETION_DOC_EXT_RE =
  /\.(?:txt|docx?|xlsx?|xlsm|pptx?|pdf|csv|tsv|json|xml|html?|rtf|md|log|png|jpe?g|gif|webp|zip|rar|7z|tar|gz|wps|et|dps|crdownload|part|tmp)$/i;
const COMPLETION_SENSITIVE_TOKEN_RE =
  /(?:pass(?:word|wd|code|phrase)?|pwd|pin|otp|totp|secret|token|jwt|bearer|cookie|auth|credit|card|cvv|cvc|ssn|salary|payroll|bank|email|phone|mobile|private|confidential)/i;
const COMPLETION_FINISHED_DOWNLOAD_STATES = new Set([
  'complete',
  'completed',
  'verified',
  'canceled',
  'cancelled',
  'interrupted',
  'failed',
  'aborted',
  'done',
]);
const COMPLETION_CONSUMED_ARTIFACT_STATES = new Set([
  'consumed',
  'used',
  'expired',
  'revoked',
  'deleted',
]);

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isSafeOpaqueToken(token) {
  if (typeof token !== 'string' || !token) return false;
  if (COMPLETION_DOC_EXT_RE.test(token)) return false;
  if (COMPLETION_SENSITIVE_TOKEN_RE.test(token)) return false;
  if (/\d{7,}/.test(token)) return false;
  return true;
}

function extractSafeHwndHint(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? `hwnd:${raw}` : null;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const unwrapped = trimmed.toLowerCase().startsWith('hwnd:') ? trimmed.slice(5).trim() : trimmed;
  if (!/^(?:0x[0-9a-f]{1,16}|[1-9]\d{0,18})$/i.test(unwrapped)) return null;
  const normalized = normalizeHandleForCompare(unwrapped);
  if (!normalized || !/^[1-9]\d{0,19}$/.test(normalized)) return null;
  return `hwnd:${normalized}`;
}

function extractSafeTabKeyHint(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 36) return null;
  const m = COMPLETION_OPAQUE_TAB_KEY_RE.exec(trimmed);
  if (!m) return null;
  const key = m[1];
  if (!isSafeOpaqueToken(key)) return null;
  return `tab:${key}`;
}

function extractDirtyWindowHint(item) {
  if (typeof item === 'number') {
    return extractSafeHwndHint(item);
  }
  if (typeof item === 'string') {
    const trimmed = item.trim();
    if (!trimmed) return null;
    if (COMPLETION_OPAQUE_APP_KEY_RE.test(trimmed) && isSafeOpaqueToken(trimmed)) {
      return trimmed.toLowerCase();
    }
    const hwndMatch = COMPLETION_OPAQUE_HWND_STR_RE.exec(trimmed);
    if (hwndMatch) {
      return extractSafeHwndHint(hwndMatch[1] ?? hwndMatch[2]);
    }
    return null;
  }
  if (!item || typeof item !== 'object') return null;
  if (typeof item.appKey === 'string') {
    const appKey = item.appKey.trim();
    if (COMPLETION_OPAQUE_APP_KEY_RE.test(appKey) && isSafeOpaqueToken(appKey)) {
      return appKey.toLowerCase();
    }
  }
  const hwndHint = extractSafeHwndHint(
    item.hwnd ?? item.windowHandle ?? item.nativeWindowHandle ?? item.hwndKey,
  );
  if (hwndHint) return hwndHint;
  if (typeof item.processName === 'string') {
    const proc = item.processName.trim();
    const procMatch = COMPLETION_OPAQUE_PROCESS_RE.exec(proc);
    if (procMatch && isSafeOpaqueToken(procMatch[1])) {
      return `app:${procMatch[1].toLowerCase()}`;
    }
  }
  return null;
}

function extractBrowserTabHint(item) {
  if (typeof item === 'string') {
    return extractSafeTabKeyHint(item);
  }
  if (!item || typeof item !== 'object') return null;
  for (const candidate of [item.tabKey, item.browserTab, item.tabId, item.key]) {
    const hint = extractSafeTabKeyHint(candidate);
    if (hint) return hint;
  }
  return null;
}

function extractPendingDownloadHint(item) {
  if (typeof item === 'number') {
    return Number.isSafeInteger(item) && item > 0 && item <= 999999 ? `dl:${item}` : null;
  }
  if (typeof item === 'string') {
    const trimmed = item.trim();
    const tabHint = extractSafeTabKeyHint(trimmed);
    if (tabHint) return tabHint;
    const dlMatch = COMPLETION_OPAQUE_DOWNLOAD_ID_RE.exec(trimmed);
    if (dlMatch && isSafeOpaqueToken(dlMatch[1])) {
      return dlMatch[1].toLowerCase();
    }
    return null;
  }
  if (!item || typeof item !== 'object') return null;
  const tabHint = extractBrowserTabHint(item);
  if (tabHint) return tabHint;
  for (const candidate of [item.downloadId, item.id]) {
    if (typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate > 0 && candidate <= 999999) {
      return `dl:${candidate}`;
    }
    if (typeof candidate === 'string') {
      const dlMatch = COMPLETION_OPAQUE_DOWNLOAD_ID_RE.exec(candidate.trim());
      if (dlMatch && isSafeOpaqueToken(dlMatch[1])) {
        return dlMatch[1].toLowerCase();
      }
    }
  }
  return null;
}

function extractUnconsumedArtifactHint(item) {
  if (typeof item === 'string') {
    const trimmed = item.trim();
    const artMatch = COMPLETION_OPAQUE_ARTIFACT_ID_RE.exec(trimmed);
    if (artMatch) return artMatch[1].toLowerCase();
    const slotMatch = COMPLETION_OPAQUE_SLOT_RE.exec(trimmed);
    if (slotMatch) return `slot:${slotMatch[1]}`;
    return null;
  }
  if (!item || typeof item !== 'object') return null;
  for (const candidate of [item.artifactId, item.id, item.recordId, item.ref]) {
    if (typeof candidate !== 'string') continue;
    const artMatch = COMPLETION_OPAQUE_ARTIFACT_ID_RE.exec(candidate.trim());
    if (artMatch) return artMatch[1].toLowerCase();
  }
  for (const candidate of [item.slot, item.artifactSlot]) {
    if (typeof candidate !== 'string') continue;
    const slotMatch = COMPLETION_OPAQUE_SLOT_RE.exec(candidate.trim());
    if (slotMatch) return `slot:${slotMatch[1]}`;
  }
  return null;
}

function isNonEmptyItem(item) {
  if (item === null || item === undefined || item === false || item === 0) return false;
  if (typeof item === 'string') return item.trim().length > 0;
  if (typeof item === 'number') return Number.isFinite(item) && item > 0;
  if (typeof item === 'boolean') return item === true;
  if (typeof item === 'object') return !Array.isArray(item) && Object.keys(item).length > 0;
  return false;
}

function isActiveDirtyWindow(item) {
  if (!isNonEmptyItem(item)) return false;
  if (typeof item === 'object') {
    if (item.dirty === false || item.isDirty === false || item.saved === true || item.closed === true) {
      return false;
    }
  }
  return true;
}

function isActiveUnsubmittedFormTab(item) {
  if (!isNonEmptyItem(item)) return false;
  if (typeof item === 'object') {
    if (
      item.dirty === false ||
      item.unsubmitted === false ||
      item.submitted === true ||
      item.active === false
    ) {
      return false;
    }
    if (typeof item.editCount === 'number' && item.editCount <= 0) return false;
    if (typeof item.uncommittedCount === 'number' && item.uncommittedCount <= 0) return false;
  }
  return true;
}

function isActiveValidationErrorTab(item) {
  if (!isNonEmptyItem(item)) return false;
  if (typeof item === 'object') {
    if (item.active === false || item.hasErrors === false || item.valid === true) return false;
    const positiveExplicitCount =
      (typeof item.errorCount === 'number' && item.errorCount > 0) ||
      (typeof item.validationErrorCount === 'number' && item.validationErrorCount > 0);
    if (typeof item.errorCount === 'number' && item.errorCount <= 0) return false;
    if (typeof item.validationErrorCount === 'number' && item.validationErrorCount <= 0) return false;
    if (Array.isArray(item.validationErrors) && item.validationErrors.length === 0 && !positiveExplicitCount) {
      return false;
    }
    if (Array.isArray(item.errors) && item.errors.length === 0 && !positiveExplicitCount) {
      return false;
    }
  }
  return true;
}

function isActivePendingDownload(item) {
  if (!isNonEmptyItem(item)) return false;
  if (typeof item === 'object') {
    if (
      item.pending === false ||
      item.completed === true ||
      item.verified === true ||
      item.cancelled === true ||
      item.canceled === true
    ) {
      return false;
    }
    if (typeof item.file === 'string' && item.file.trim().toLowerCase() === 'verified') return false;
    if (typeof item.state === 'string' && COMPLETION_FINISHED_DOWNLOAD_STATES.has(item.state.trim().toLowerCase())) {
      return false;
    }
    if (typeof item.status === 'string' && COMPLETION_FINISHED_DOWNLOAD_STATES.has(item.status.trim().toLowerCase())) {
      return false;
    }
  }
  return true;
}

function isActiveUnconsumedArtifact(item) {
  if (!isNonEmptyItem(item)) return false;
  if (typeof item === 'object') {
    if (
      item.consumed === true ||
      item.unconsumed === false ||
      item.used === true ||
      item.expired === true ||
      item.revoked === true
    ) {
      return false;
    }
    if (typeof item.status === 'string' && COMPLETION_CONSUMED_ARTIFACT_STATES.has(item.status.trim().toLowerCase())) {
      return false;
    }
  }
  return true;
}

function formatCompletionTargetHint(specificHints, unnamedCount, fallbackHint) {
  const sorted = [...specificHints].sort(compareAscii);
  if (sorted.length === 0) return fallbackHint;
  const shown = sorted.slice(0, 2);
  const remaining = (sorted.length - shown.length) + unnamedCount;
  let hint = shown.join(', ');
  if (remaining > 0) {
    hint = `${hint} (+${remaining})`;
  }
  if (hint.length > MAX_COMPLETION_TARGET_HINT_CHARS) {
    const totalRemaining = (sorted.length - 1) + unnamedCount;
    hint = totalRemaining > 0 ? `${sorted[0]} (+${totalRemaining})` : sorted[0];
  }
  return hint.length > MAX_COMPLETION_TARGET_HINT_CHARS
    ? hint.slice(0, MAX_COMPLETION_TARGET_HINT_CHARS)
    : hint;
}

function unwrapHazardCollection(raw, wrapperKeys) {
  if (Array.isArray(raw)) return raw;
  if (raw instanceof Set) return [...raw];
  if (raw instanceof Map) return [...raw.values()];
  if (raw && typeof raw === 'object') {
    for (const key of wrapperKeys) {
      const candidate = raw[key];
      if (Array.isArray(candidate)) return candidate;
      if (candidate instanceof Set) return [...candidate];
      if (candidate instanceof Map) return [...candidate.values()];
    }
  }
  return null;
}

function evaluateCompletionHazardCategory(rawInput, spec) {
  if (rawInput === null || rawInput === undefined || rawInput === false) return null;
  if (typeof rawInput === 'number') {
    if (!Number.isFinite(rawInput) || rawInput <= 0) return null;
    const count = Math.trunc(rawInput);
    if (count <= 0) return null;
    return { code: spec.code, count, targetHint: spec.fallbackHint };
  }
  if (typeof rawInput === 'boolean') {
    return rawInput ? { code: spec.code, count: 1, targetHint: spec.fallbackHint } : null;
  }

  const collection = unwrapHazardCollection(rawInput, spec.wrapperKeys);
  if (collection !== null) {
    let count = 0;
    let unnamedCount = 0;
    const specificHints = new Set();
    for (const item of collection) {
      if (!spec.isActive(item)) continue;
      count += 1;
      const hint = spec.extractHint(item);
      if (hint) specificHints.add(hint);
      else unnamedCount += 1;
    }
    if (count <= 0) return null;
    return {
      code: spec.code,
      count,
      targetHint: formatCompletionTargetHint(specificHints, unnamedCount, spec.fallbackHint),
    };
  }

  if (typeof rawInput === 'object') {
    if (typeof rawInput.count === 'number') {
      if (!Number.isFinite(rawInput.count) || rawInput.count <= 0) return null;
      if (!spec.isActive(rawInput)) return null;
      const count = Math.trunc(rawInput.count);
      if (count <= 0) return null;
      const hint = spec.extractHint(rawInput) || spec.fallbackHint;
      return { code: spec.code, count, targetHint: hint };
    }
    if (!spec.isActive(rawInput)) return null;
    const hint = spec.extractHint(rawInput) || spec.fallbackHint;
    return { code: spec.code, count: 1, targetHint: hint };
  }

  if (typeof rawInput === 'string') {
    if (!rawInput.trim()) return null;
    const hint = spec.extractHint(rawInput) || spec.fallbackHint;
    return { code: spec.code, count: 1, targetHint: hint };
  }

  return null;
}

const COMPLETION_HAZARD_SPECS = Object.freeze([
  Object.freeze({
    field: 'dirtyWindows',
    code: COMPLETION_HAZARD_CODES.UNSAVED_DIRTY_WINDOW,
    fallbackHint: 'desktop_window',
    wrapperKeys: ['unsavedWindows', 'dirtyWindows', 'windows', 'items', 'entries'],
    isActive: isActiveDirtyWindow,
    extractHint: extractDirtyWindowHint,
  }),
  Object.freeze({
    field: 'unsubmittedFormTabs',
    code: COMPLETION_HAZARD_CODES.UNSUBMITTED_FORM_EDITS,
    fallbackHint: 'browser_tab',
    wrapperKeys: ['unsubmittedFormTabs', 'tabs', 'items', 'entries'],
    isActive: isActiveUnsubmittedFormTab,
    extractHint: extractBrowserTabHint,
  }),
  Object.freeze({
    field: 'activeValidationErrorTabs',
    code: COMPLETION_HAZARD_CODES.ACTIVE_VALIDATION_ERRORS,
    fallbackHint: 'browser_tab',
    wrapperKeys: ['activeValidationErrorTabs', 'tabs', 'items', 'entries'],
    isActive: isActiveValidationErrorTab,
    extractHint: extractBrowserTabHint,
  }),
  Object.freeze({
    field: 'pendingDownloads',
    code: COMPLETION_HAZARD_CODES.PENDING_DOWNLOAD,
    fallbackHint: 'download',
    wrapperKeys: ['pendingDownloads', 'downloads', 'items', 'entries'],
    isActive: isActivePendingDownload,
    extractHint: extractPendingDownloadHint,
  }),
  Object.freeze({
    field: 'unconsumedArtifacts',
    code: COMPLETION_HAZARD_CODES.UNCONSUMED_ARTIFACT,
    fallbackHint: 'artifact',
    wrapperKeys: ['unconsumedArtifacts', 'artifacts', 'items', 'entries'],
    isActive: isActiveUnconsumedArtifact,
    extractHint: extractUnconsumedArtifactHint,
  }),
]);

export function auditCompletionHazards(input = {}) {
  const {
    dirtyWindows,
    unsubmittedFormTabs,
    activeValidationErrorTabs,
    pendingDownloads,
    unconsumedArtifacts,
  } = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const byField = {
    dirtyWindows,
    unsubmittedFormTabs,
    activeValidationErrorTabs,
    pendingDownloads,
    unconsumedArtifacts,
  };
  const hazards = [];
  for (const spec of COMPLETION_HAZARD_SPECS) {
    if (hazards.length >= MAX_COMPLETION_HAZARDS) break;
    const entry = evaluateCompletionHazardCategory(byField[spec.field], spec);
    if (entry) hazards.push(entry);
  }
  return hazards;
}
