// Deterministic browser action loop circuit breaker, noVisibleEffect tracker,
// and shared multi-tier cross-modal Escalation Ladder (W7R-06 #5).
// Zero third-party runtime dependencies; Node.js >= 22 ESM.

export const LOOP_GUARD_DEFAULTS = Object.freeze({
  ringSize: 8,
  warnThreshold: 2,
  breakThreshold: 3,
  pingPongCycles: 2,
});

export const LOOP_GUARD_DEFAULT_MAX_TABS = 128;

export const LOOP_CIRCUIT_BREAKER_CODE = 'BROWSER_LOOP_CIRCUIT_BREAKER';
export const LOOP_SUGGESTED_ACTION = 'stop_repeating_inspect_or_handoff';

export const ESCALATION_TIERS = Object.freeze({
  MODALITY_SWITCH: 1,
  GROUNDING_OR_BACKTRACK: 2,
  CIRCUIT_BREAK_HANDOFF_OR_REFUSAL: 3,
});

export const RECOVERY_STRATEGIES = Object.freeze({
  ELEMENT_INFO_AND_INVOKE_OR_KEYBOARD: 'element_info_and_invoke_or_keyboard',
  TARGET_SCROLLABLE_CONTAINER: 'target_scrollable_container',
  FOCUS_THEN_SET_VALUE: 'focus_then_set_value',
  DISMISS_OR_BACKTRACK: 'dismiss_or_backtrack',
  INSPECT_RECENT_FAILURES_OR_SCREENSHOT_ELEMENT: 'inspect_recent_failures_or_screenshot_element',
  FOCUS_THEN_TYPE_TEXT_AND_COMMIT: 'focus_then_type_text_and_commit',
  KEYBOARD_PAGE_NAVIGATION: 'keyboard_page_navigation',
  SCROLL_CENTER_AND_REOBSERVE: 'scroll_center_and_reobserve',
  REOBSERVE_FULL_SNAPSHOT: 'reobserve_full_snapshot',
  HUMAN_HANDOFF_OR_REFUSAL: 'human_handoff_or_refusal',
});

const RECOVERY_STRATEGY_DEFS = Object.freeze({
  [RECOVERY_STRATEGIES.ELEMENT_INFO_AND_INVOKE_OR_KEYBOARD]: Object.freeze({
    strategy: RECOVERY_STRATEGIES.ELEMENT_INFO_AND_INVOKE_OR_KEYBOARD,
    action: 'element_info',
    modality: 'semantic_or_keyboard',
    reason: 'Inspect target state via element_info, then switch from pointer click to semantic invoke or focus+Enter/Space keyboard activation.',
  }),
  [RECOVERY_STRATEGIES.TARGET_SCROLLABLE_CONTAINER]: Object.freeze({
    strategy: RECOVERY_STRATEGIES.TARGET_SCROLLABLE_CONTAINER,
    action: 'scroll',
    modality: 'nested_container_scroll',
    reason: 'Zero-delta scroll on page/window; target an inner scrollable container elementId (or scroll_until with containerElementId).',
  }),
  [RECOVERY_STRATEGIES.FOCUS_THEN_SET_VALUE]: Object.freeze({
    strategy: RECOVERY_STRATEGIES.FOCUS_THEN_SET_VALUE,
    action: 'set_value',
    modality: 'focus_then_semantic_write',
    reason: 'Unfocused type_text had no effect; focus the input field explicitly and apply set_value with readback verification.',
  }),
  [RECOVERY_STRATEGIES.DISMISS_OR_BACKTRACK]: Object.freeze({
    strategy: RECOVERY_STRATEGIES.DISMISS_OR_BACKTRACK,
    action: 'keypress',
    params: Object.freeze({ keys: Object.freeze(['Escape']) }),
    modality: 'modal_dismiss_or_backtrack',
    reason: 'A modal or blocking overlay may be intercepting actions; dismiss it (close button / Escape) or backtrack to a prior checkpoint.',
  }),
  [RECOVERY_STRATEGIES.INSPECT_RECENT_FAILURES_OR_SCREENSHOT_ELEMENT]: Object.freeze({
    strategy: RECOVERY_STRATEGIES.INSPECT_RECENT_FAILURES_OR_SCREENSHOT_ELEMENT,
    action: 'screenshot',
    modality: 'diagnostic_visual_inspection',
    reason: 'Action produced a silent no-op; inspect recent network/console failures or capture an element screenshot to check validation or visually disabled state.',
  }),
  [RECOVERY_STRATEGIES.FOCUS_THEN_TYPE_TEXT_AND_COMMIT]: Object.freeze({
    strategy: RECOVERY_STRATEGIES.FOCUS_THEN_TYPE_TEXT_AND_COMMIT,
    action: 'type_text',
    modality: 'keyboard_typing_commit',
    reason: 'Direct set_value did not trigger framework listeners; focus the field, send keystroke typing, and commit with Enter/Tab.',
  }),
  [RECOVERY_STRATEGIES.KEYBOARD_PAGE_NAVIGATION]: Object.freeze({
    strategy: RECOVERY_STRATEGIES.KEYBOARD_PAGE_NAVIGATION,
    action: 'keypress',
    params: Object.freeze({ keys: Object.freeze(['PageDown']) }),
    modality: 'keyboard_scroll',
    reason: 'Wheel scroll had no effect; focus the scrollable list/document and navigate with PageDown/End keys.',
  }),
  [RECOVERY_STRATEGIES.SCROLL_CENTER_AND_REOBSERVE]: Object.freeze({
    strategy: RECOVERY_STRATEGIES.SCROLL_CENTER_AND_REOBSERVE,
    action: 'scroll',
    params: Object.freeze({ align: 'center' }),
    modality: 'recenter_and_reobserve',
    reason: 'Scroll target into viewport center and re-observe to avoid sticky headers, offscreen clipping, or stale handles.',
  }),
  [RECOVERY_STRATEGIES.REOBSERVE_FULL_SNAPSHOT]: Object.freeze({
    strategy: RECOVERY_STRATEGIES.REOBSERVE_FULL_SNAPSHOT,
    action: 'snapshot',
    params: Object.freeze({ annotate: 'som+history' }),
    modality: 'visual_regrounding',
    reason: 'Capture a fresh snapshot with SoM+history overlay to inspect DOM drift, occlusion, or unmet preconditions.',
  }),
  [RECOVERY_STRATEGIES.HUMAN_HANDOFF_OR_REFUSAL]: Object.freeze({
    strategy: RECOVERY_STRATEGIES.HUMAN_HANDOFF_OR_REFUSAL,
    action: 'handoff',
    modality: 'handoff',
    reason: 'All automated fallback modalities have been tried without visible effect; verify preconditions or hand off to the user.',
  }),
});

function extractErrorHistoryText(errorHistory) {
  if (!errorHistory) return '';
  const items = Array.isArray(errorHistory) ? errorHistory : [errorHistory];
  const parts = [];
  for (const item of items) {
    if (!item) continue;
    if (typeof item === 'string') {
      parts.push(item);
    } else if (typeof item === 'object') {
      for (const field of [item.code, item.reason, item.kind, item.pattern, item.message, item.error]) {
        if (typeof field === 'string' && field) parts.push(field);
      }
      if (item.zeroDelta === true) parts.push('zero_delta');
      if (item.unfocused === true) parts.push('unfocused');
      if (item.modalBlocked === true || item.occluded === true) parts.push('modal_blocked');
      if (item.silentNoop === true || item.spaNoop === true) parts.push('silent_spa_noop');
    }
  }
  return parts.join(' ').toLowerCase();
}

function isRecoveryStrategyTried(strategy, triedSet) {
  if (triedSet.has(strategy)) return true;
  switch (strategy) {
    case RECOVERY_STRATEGIES.ELEMENT_INFO_AND_INVOKE_OR_KEYBOARD:
      return (triedSet.has('element_info') && (triedSet.has('invoke') || triedSet.has('keypress')))
        || (triedSet.has('invoke') && triedSet.has('keypress'));
    case RECOVERY_STRATEGIES.TARGET_SCROLLABLE_CONTAINER:
      return triedSet.has('scroll:container')
        || triedSet.has('scroll_nested_container')
        || triedSet.has('scroll_until:container');
    case RECOVERY_STRATEGIES.FOCUS_THEN_SET_VALUE:
      return triedSet.has('set_value')
        || triedSet.has('set_value:focused')
        || triedSet.has('click_and_set_value');
    case RECOVERY_STRATEGIES.DISMISS_OR_BACKTRACK:
      return triedSet.has('dismiss')
        || triedSet.has('keypress:escape')
        || triedSet.has('backtrack')
        || triedSet.has('state_graph_backtrack');
    case RECOVERY_STRATEGIES.INSPECT_RECENT_FAILURES_OR_SCREENSHOT_ELEMENT:
      return triedSet.has('inspect_recent_failures')
        || triedSet.has('screenshot_element')
        || triedSet.has('screenshot');
    case RECOVERY_STRATEGIES.FOCUS_THEN_TYPE_TEXT_AND_COMMIT:
      return triedSet.has('type_text')
        || triedSet.has('type_text:keyboard')
        || triedSet.has('focus_and_type_text');
    case RECOVERY_STRATEGIES.KEYBOARD_PAGE_NAVIGATION:
      return triedSet.has('keypress:pagedown') || triedSet.has('keypress_page_down');
    case RECOVERY_STRATEGIES.SCROLL_CENTER_AND_REOBSERVE:
      return triedSet.has('scroll:center') || triedSet.has('reobserve');
    case RECOVERY_STRATEGIES.REOBSERVE_FULL_SNAPSHOT:
      return triedSet.has('snapshot:som+history') || triedSet.has('snapshot_som_history') || triedSet.has('snapshot');
    default:
      return false;
  }
}

export function recommendNextUntriedStrategy({
  action = '',
  targetKind = '',
  errorHistory = null,
  triedActions = null,
  hasScrollableContainers = undefined,
  hasDismissCandidates = false,
} = {}) {
  const normAction = String(action ?? '').trim().toLowerCase();
  const normTargetKind = String(targetKind ?? '').trim().toLowerCase();
  const errText = extractErrorHistoryText(errorHistory);
  const triedSet = normalizeTriedSet(triedActions);

  const isExplicitModal = (
    normTargetKind === 'modal'
    || normTargetKind === 'dialog'
    || normTargetKind === 'overlay'
    || normTargetKind === 'blocking_overlay'
    || normTargetKind === 'popover'
    || /(?:stuck.?modal|modal.?block|blocking.?overlay|occlud|backdrop|intercept(?:ed|ing)?|dialog.?block|popup.?block)/.test(errText)
  );
  const isScrollAction = normAction === 'scroll' || normAction === 'scroll_until';
  const isTypeAction = normAction === 'type_text' || normAction === 'type';
  const isCoordTarget = (
    normTargetKind === 'coord'
    || normTargetKind === 'coordinate'
    || normTargetKind === 'coordinates'
    || normTargetKind === 'xy'
    || normTargetKind === 'point'
    || /(?:coord|xy:|jitter|point.?click|hit.?miss)/.test(errText)
  );
  const isPointerClick = normAction === 'click' || normAction === 'double_click' || normAction === 'pointer_down' || normAction === 'tap';
  const isExplicitSpaNoop = (
    normTargetKind === 'spa'
    || normTargetKind === 'spa_control'
    || normTargetKind === 'async_button'
    || /(?:silent.?spa|spa.?noop|silent.?noop|network.?fail|console.?error|\b[45]\d\d\b)/.test(errText)
  );
  const isSilentNoop = isExplicitSpaNoop || /(?:no_visible_effect|no_effect|\bnoop\b|ping_pong|repeat)/.test(errText);

  const chain = [];
  const push = strategy => {
    if (strategy && !chain.includes(strategy)) chain.push(strategy);
  };

  if (isExplicitModal) {
    push(RECOVERY_STRATEGIES.DISMISS_OR_BACKTRACK);
    push(RECOVERY_STRATEGIES.INSPECT_RECENT_FAILURES_OR_SCREENSHOT_ELEMENT);
    push(RECOVERY_STRATEGIES.REOBSERVE_FULL_SNAPSHOT);
  } else if (isScrollAction) {
    if (hasScrollableContainers !== false) {
      push(RECOVERY_STRATEGIES.TARGET_SCROLLABLE_CONTAINER);
    }
    push(RECOVERY_STRATEGIES.KEYBOARD_PAGE_NAVIGATION);
    if (hasDismissCandidates === true) push(RECOVERY_STRATEGIES.DISMISS_OR_BACKTRACK);
    push(RECOVERY_STRATEGIES.INSPECT_RECENT_FAILURES_OR_SCREENSHOT_ELEMENT);
    push(RECOVERY_STRATEGIES.REOBSERVE_FULL_SNAPSHOT);
  } else if (isTypeAction) {
    push(RECOVERY_STRATEGIES.FOCUS_THEN_SET_VALUE);
    push(RECOVERY_STRATEGIES.ELEMENT_INFO_AND_INVOKE_OR_KEYBOARD);
    if (hasDismissCandidates === true) push(RECOVERY_STRATEGIES.DISMISS_OR_BACKTRACK);
    push(RECOVERY_STRATEGIES.INSPECT_RECENT_FAILURES_OR_SCREENSHOT_ELEMENT);
    push(RECOVERY_STRATEGIES.REOBSERVE_FULL_SNAPSHOT);
  } else if (isPointerClick && isCoordTarget) {
    push(RECOVERY_STRATEGIES.ELEMENT_INFO_AND_INVOKE_OR_KEYBOARD);
    if (hasDismissCandidates === true) push(RECOVERY_STRATEGIES.DISMISS_OR_BACKTRACK);
    push(RECOVERY_STRATEGIES.SCROLL_CENTER_AND_REOBSERVE);
    push(RECOVERY_STRATEGIES.INSPECT_RECENT_FAILURES_OR_SCREENSHOT_ELEMENT);
    push(RECOVERY_STRATEGIES.REOBSERVE_FULL_SNAPSHOT);
  } else if (hasDismissCandidates === true && !isExplicitSpaNoop) {
    push(RECOVERY_STRATEGIES.DISMISS_OR_BACKTRACK);
    push(RECOVERY_STRATEGIES.ELEMENT_INFO_AND_INVOKE_OR_KEYBOARD);
    push(RECOVERY_STRATEGIES.INSPECT_RECENT_FAILURES_OR_SCREENSHOT_ELEMENT);
    push(RECOVERY_STRATEGIES.REOBSERVE_FULL_SNAPSHOT);
  } else if (isSilentNoop && (isPointerClick || normAction === 'invoke' || normAction === 'submit' || !normAction)) {
    push(RECOVERY_STRATEGIES.INSPECT_RECENT_FAILURES_OR_SCREENSHOT_ELEMENT);
    push(RECOVERY_STRATEGIES.ELEMENT_INFO_AND_INVOKE_OR_KEYBOARD);
    if (hasDismissCandidates === true) push(RECOVERY_STRATEGIES.DISMISS_OR_BACKTRACK);
    if (hasScrollableContainers === true) push(RECOVERY_STRATEGIES.TARGET_SCROLLABLE_CONTAINER);
    push(RECOVERY_STRATEGIES.SCROLL_CENTER_AND_REOBSERVE);
    push(RECOVERY_STRATEGIES.REOBSERVE_FULL_SNAPSHOT);
  } else if (normAction === 'set_value') {
    if (isExplicitSpaNoop) {
      push(RECOVERY_STRATEGIES.INSPECT_RECENT_FAILURES_OR_SCREENSHOT_ELEMENT);
      push(RECOVERY_STRATEGIES.FOCUS_THEN_TYPE_TEXT_AND_COMMIT);
    } else {
      push(RECOVERY_STRATEGIES.FOCUS_THEN_TYPE_TEXT_AND_COMMIT);
      push(RECOVERY_STRATEGIES.INSPECT_RECENT_FAILURES_OR_SCREENSHOT_ELEMENT);
    }
    push(RECOVERY_STRATEGIES.ELEMENT_INFO_AND_INVOKE_OR_KEYBOARD);
    push(RECOVERY_STRATEGIES.REOBSERVE_FULL_SNAPSHOT);
  } else {
    if (hasDismissCandidates === true) push(RECOVERY_STRATEGIES.DISMISS_OR_BACKTRACK);
    push(RECOVERY_STRATEGIES.ELEMENT_INFO_AND_INVOKE_OR_KEYBOARD);
    push(RECOVERY_STRATEGIES.SCROLL_CENTER_AND_REOBSERVE);
    push(RECOVERY_STRATEGIES.INSPECT_RECENT_FAILURES_OR_SCREENSHOT_ELEMENT);
    push(RECOVERY_STRATEGIES.REOBSERVE_FULL_SNAPSHOT);
  }

  const untried = chain.filter(s => !isRecoveryStrategyTried(s, triedSet));
  if (untried.length > 0) {
    const chosenId = untried[0];
    const def = RECOVERY_STRATEGY_DEFS[chosenId];
    return {
      strategy: def.strategy,
      action: def.action,
      ...(def.params ? { params: { ...def.params } } : {}),
      modality: def.modality,
      priority: chain.indexOf(chosenId) + 1,
      reason: def.reason,
      alternates: untried.slice(1),
      exhausted: false,
    };
  }

  const terminal = RECOVERY_STRATEGY_DEFS[RECOVERY_STRATEGIES.HUMAN_HANDOFF_OR_REFUSAL];
  return {
    strategy: terminal.strategy,
    action: terminal.action,
    modality: terminal.modality,
    priority: chain.length + 1,
    reason: terminal.reason,
    alternates: [],
    exhausted: true,
  };
}

export const ROI_VISUAL_CHANGE_THRESHOLD = 0.02;
export const COORDINATE_BUCKET_SIZE_PX = 16;
export const COORDINATE_JITTER_TOLERANCE_PX = 10;

const COORD_BUCKET_ACTIONS = new Set([
  'click',
  'double_click',
  'move',
  'mouse_move',
  'mousemove',
  'hover',
  'drag',
  'scroll',
  'pointer_down',
  'pointer_up',
  'mousedown',
  'mouseup',
]);

const XY_TOKEN_RE = /xy:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/gi;
const BARE_DRAG_COORD_RE = /^(?:drag:)?\(?\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)?\s*->\s*\(?\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)?((?::[^,\s]+)*)$/i;
const BARE_SINGLE_COORD_RE = /^(?:@|coord:|point:)?\(?\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)?((?::[^,\s]+)*)$/i;

// 53-bit FNV-1a hash matching mcp/browser-outline.mjs (11-char base36).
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

function serializeOutlineLine(line) {
  if (typeof line === 'string') return line;
  if (line && typeof line === 'object') {
    const depth = Number.isInteger(line.depth) ? line.depth : '';
    const identity = line.id || line.key || '';
    const text = line.text ?? line.plain ?? '';
    return `${depth}\x1f${identity}\x1f${text}`;
  }
  return String(line ?? '');
}

export function computeOutlineHash(lines) {
  if (lines == null) return fnv1a53Base36('');
  if (typeof lines === 'string') return fnv1a53Base36(lines);
  if (Array.isArray(lines)) {
    if (lines.length === 0) return fnv1a53Base36('');
    let payload = '';
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) payload += '\n';
      payload += serializeOutlineLine(lines[i]);
    }
    return fnv1a53Base36(payload);
  }
  if (typeof lines === 'object') {
    if (Array.isArray(lines.allLines)) return computeOutlineHash(lines.allLines);
    if (Array.isArray(lines.lines)) return computeOutlineHash(lines.lines);
  }
  return fnv1a53Base36(String(lines));
}

function normalizeTabKey(tabKey) {
  return String(tabKey ?? 'default');
}

function normalizeStateKey(state) {
  const s = state && typeof state === 'object' ? state : {};
  const url = String(s.url ?? '');
  const docVersion = s.docVersion == null ? '' : String(s.docVersion);
  const outlineHash = String(s.outlineHash ?? '');
  return JSON.stringify([url, docVersion, outlineHash]);
}

function toFiniteCoord(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

export function bucketCoordinateCell(x, y, bucketSize = COORDINATE_BUCKET_SIZE_PX) {
  const nx = toFiniteCoord(x);
  const ny = toFiniteCoord(y);
  const size = Math.max(1, Math.floor(Number(bucketSize) || COORDINATE_BUCKET_SIZE_PX));
  if (nx === null || ny === null) return null;
  return {
    gx: Math.floor(nx / size),
    gy: Math.floor(ny / size),
  };
}

function resolveRawTargetKey({ targetKey, x, y, fromX, fromY, toX, toY } = {}) {
  if (typeof targetKey === 'string' && targetKey.length > 0) {
    return targetKey;
  }
  if (targetKey && typeof targetKey === 'object') {
    const ox = toFiniteCoord(targetKey.x);
    const oy = toFiniteCoord(targetKey.y);
    if (ox !== null && oy !== null) return `xy:${ox},${oy}`;
    const ofx = toFiniteCoord(targetKey.fromX);
    const ofy = toFiniteCoord(targetKey.fromY);
    const otx = toFiniteCoord(targetKey.toX);
    const oty = toFiniteCoord(targetKey.toY);
    if (ofx !== null && ofy !== null && otx !== null && oty !== null) {
      return `drag:xy:${ofx},${ofy}->xy:${otx},${oty}`;
    }
  }
  const nx = toFiniteCoord(x);
  const ny = toFiniteCoord(y);
  if (nx !== null && ny !== null) return `xy:${nx},${ny}`;
  const nfx = toFiniteCoord(fromX);
  const nfy = toFiniteCoord(fromY);
  const ntx = toFiniteCoord(toX);
  const nty = toFiniteCoord(toY);
  if (nfx !== null && nfy !== null && ntx !== null && nty !== null) {
    return `drag:xy:${nfx},${nfy}->xy:${ntx},${nty}`;
  }
  return String(targetKey ?? '');
}

function parseCoordinateTargetSignature(action, rawTargetKey, bucketSize = COORDINATE_BUCKET_SIZE_PX) {
  const normAction = String(action ?? '').trim().toLowerCase();
  const exactTargetKey = String(rawTargetKey ?? '');
  const size = Math.max(1, Math.floor(Number(bucketSize) || COORDINATE_BUCKET_SIZE_PX));
  const isCoordAction = !normAction || COORD_BUCKET_ACTIONS.has(normAction);

  if (exactTargetKey) {
    // 1) Explicit `xy:<x>,<y>` tokens (handles click, double_click, move, scroll, drag, modifiers).
    XY_TOKEN_RE.lastIndex = 0;
    if (XY_TOKEN_RE.test(exactTargetKey)) {
      XY_TOKEN_RE.lastIndex = 0;
      const coords = [];
      let bucketed = '';
      let template = '';
      let lastIndex = 0;
      let match;
      while ((match = XY_TOKEN_RE.exec(exactTargetKey)) !== null) {
        const prefix = exactTargetKey.slice(lastIndex, match.index);
        bucketed += prefix;
        template += prefix;
        const cx = Number(match[1]);
        const cy = Number(match[2]);
        coords.push({ x: cx, y: cy });
        bucketed += `xyb:${Math.floor(cx / size)},${Math.floor(cy / size)}`;
        template += 'xyb';
        lastIndex = match.index + match[0].length;
      }
      const tail = exactTargetKey.slice(lastIndex);
      bucketed += tail;
      template += tail;
      return {
        normAction,
        exactTargetKey,
        bucketedTargetKey: bucketed,
        actionKey: JSON.stringify([normAction, bucketed]),
        coords,
        coordTemplate: template,
      };
    }

    // 2) Bare coordinate strings for pointer/coordinate actions (`(102,204)`, `@102,204`, `102,204->300,400`).
    if (isCoordAction) {
      const dragMatch = BARE_DRAG_COORD_RE.exec(exactTargetKey.trim());
      if (dragMatch) {
        const fx = Number(dragMatch[1]);
        const fy = Number(dragMatch[2]);
        const tx = Number(dragMatch[3]);
        const ty = Number(dragMatch[4]);
        const suffix = dragMatch[5] ?? '';
        const bucketed = `drag:xyb:${Math.floor(fx / size)},${Math.floor(fy / size)}->xyb:${Math.floor(tx / size)},${Math.floor(ty / size)}${suffix}`;
        return {
          normAction,
          exactTargetKey,
          bucketedTargetKey: bucketed,
          actionKey: JSON.stringify([normAction, bucketed]),
          coords: [{ x: fx, y: fy }, { x: tx, y: ty }],
          coordTemplate: `drag:xyb->xyb${suffix}`,
        };
      }
      const singleMatch = BARE_SINGLE_COORD_RE.exec(exactTargetKey.trim());
      if (singleMatch) {
        const cx = Number(singleMatch[1]);
        const cy = Number(singleMatch[2]);
        const suffix = singleMatch[3] ?? '';
        const bucketed = `xyb:${Math.floor(cx / size)},${Math.floor(cy / size)}${suffix}`;
        return {
          normAction,
          exactTargetKey,
          bucketedTargetKey: bucketed,
          actionKey: JSON.stringify([normAction, bucketed]),
          coords: [{ x: cx, y: cy }],
          coordTemplate: `xyb${suffix}`,
        };
      }
    }
  }

  return {
    normAction,
    exactTargetKey,
    bucketedTargetKey: exactTargetKey,
    actionKey: JSON.stringify([normAction, exactTargetKey]),
    coords: null,
    coordTemplate: null,
  };
}

export function bucketCoordinateTargetKey(targetKey, {
  action = '',
  bucketSize = COORDINATE_BUCKET_SIZE_PX,
  x,
  y,
  fromX,
  fromY,
  toX,
  toY,
} = {}) {
  const raw = resolveRawTargetKey({ targetKey, x, y, fromX, fromY, toX, toY });
  return parseCoordinateTargetSignature(action, raw, bucketSize).bucketedTargetKey;
}

export function normalizeLoopActionSignature(action, targetKey, {
  bucketSize = COORDINATE_BUCKET_SIZE_PX,
  x,
  y,
  fromX,
  fromY,
  toX,
  toY,
} = {}) {
  const raw = resolveRawTargetKey({ targetKey, x, y, fromX, fromY, toX, toY });
  return parseCoordinateTargetSignature(action, raw, bucketSize);
}

function coordsWithinJitter(coordsA, coordsB, jitterTolerancePx) {
  if (!Array.isArray(coordsA) || !Array.isArray(coordsB)) return false;
  if (coordsA.length === 0 || coordsA.length !== coordsB.length) return false;
  for (let i = 0; i < coordsA.length; i++) {
    if (
      Math.abs(coordsA[i].x - coordsB[i].x) > jitterTolerancePx ||
      Math.abs(coordsA[i].y - coordsB[i].y) > jitterTolerancePx
    ) {
      return false;
    }
  }
  return true;
}

function actionsMatchForLoop(a, b, jitterTolerancePx = COORDINATE_JITTER_TOLERANCE_PX) {
  if (!a || !b) return false;
  if (a.actionKey === b.actionKey) return true;
  if (
    jitterTolerancePx > 0 &&
    a.normAction === b.normAction &&
    a.coordTemplate !== null &&
    a.coordTemplate === b.coordTemplate &&
    coordsWithinJitter(a.coords, b.coords, jitterTolerancePx)
  ) {
    return true;
  }
  return false;
}

function targetsMatchForModality(entry, candidateSig, jitterTolerancePx = COORDINATE_JITTER_TOLERANCE_PX) {
  if (!entry || !candidateSig) return false;
  if (entry.bucketedTargetKey && entry.bucketedTargetKey === candidateSig.bucketedTargetKey) return true;
  if (
    jitterTolerancePx > 0 &&
    entry.coordTemplate !== null &&
    entry.coordTemplate === candidateSig.coordTemplate &&
    coordsWithinJitter(entry.coords, candidateSig.coords, jitterTolerancePx)
  ) {
    return true;
  }
  return false;
}

function normalizeActionKey(action, targetKey, bucketSize = COORDINATE_BUCKET_SIZE_PX) {
  return parseCoordinateTargetSignature(action, targetKey, bucketSize).actionKey;
}

function normalizeModality(action, dispatch, method) {
  const act = String(action ?? '').trim().toLowerCase() || 'unknown';
  const disp = String(dispatch ?? '').trim().toLowerCase();
  const meth = String(method ?? '').trim().toLowerCase();
  if (disp) return `${act}:${disp}`;
  if (meth) return `${act}:${meth}`;
  return act;
}

function parseShortcutKeys(shortcutText) {
  if (typeof shortcutText !== 'string') return null;
  const cleaned = shortcutText.replace(/[\x00-\x1f\x7f]+/g, '').trim();
  if (!cleaned) return null;
  const parts = cleaned
    .split(/\s*\+\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length ? parts : null;
}

function normalizeTriedSet(triedModalities) {
  const out = new Set();
  if (!triedModalities) return out;
  for (const item of triedModalities) {
    const text = String(item ?? '').trim().toLowerCase();
    if (text) out.add(text);
  }
  return out;
}

function buildTier1Suggestions({ lane, action, dispatch, method, controlCapabilities, triedSet, scrollBottomedOut }) {
  const caps = controlCapabilities && typeof controlCapabilities === 'object' ? controlCapabilities : {};
  const act = String(action ?? '').trim().toLowerCase();
  const disp = String(dispatch ?? caps.dispatch ?? '').trim().toLowerCase();
  const meth = String(method ?? caps.method ?? '').trim().toLowerCase();
  const suggestions = [];
  const pushUnique = (item) => {
    if (suggestions.length >= 2) return;
    if (suggestions.some((s) => s.strategy === item.strategy)) return;
    suggestions.push(item);
  };

  const shortcutKeys = parseShortcutKeys(caps.acceleratorKey || caps.accessKey || caps.shortcut);

  if (lane === 'desktop') {
    if (act === 'click' || act === 'double_click') {
      if (shortcutKeys && !triedSet.has('keypress')) {
        pushUnique({
          tier: ESCALATION_TIERS.MODALITY_SWITCH,
          strategy: 'keypress_shortcut',
          action: 'keypress',
          params: { keys: shortcutKeys },
          reason: `Control advertises keyboard shortcut (${shortcutKeys.join('+')}); trigger via keypress.`,
        });
      }
      if ((disp === 'background' || disp === 'auto' || !disp) && !triedSet.has('click:foreground')) {
        pushUnique({
          tier: ESCALATION_TIERS.MODALITY_SWITCH,
          strategy: 'click_foreground',
          action: 'click',
          params: { dispatch: 'foreground' },
          reason: 'Background/auto click had no effect; escalate to foreground pointer click.',
        });
      }
      if (caps.supportsInvoke !== false && !triedSet.has('invoke')) {
        pushUnique({
          tier: ESCALATION_TIERS.MODALITY_SWITCH,
          strategy: 'invoke_default',
          action: 'invoke',
          params: { action: 'default' },
          reason: 'Use UIA InvokePattern default action instead of raw pointer click.',
        });
      }
      if (!triedSet.has('keypress')) {
        pushUnique({
          tier: ESCALATION_TIERS.MODALITY_SWITCH,
          strategy: 'focus_and_enter',
          action: 'keypress',
          params: { keys: ['Enter'] },
          reason: 'Focus the target control and activate it via Enter.',
        });
      }
      return suggestions;
    }

    if (act === 'invoke') {
      if (shortcutKeys && !triedSet.has('keypress')) {
        pushUnique({
          tier: ESCALATION_TIERS.MODALITY_SWITCH,
          strategy: 'keypress_shortcut',
          action: 'keypress',
          params: { keys: shortcutKeys },
          reason: `Use control shortcut (${shortcutKeys.join('+')}) instead of UIA invoke.`,
        });
      }
      if (!triedSet.has('click:foreground')) {
        pushUnique({
          tier: ESCALATION_TIERS.MODALITY_SWITCH,
          strategy: 'click_foreground',
          action: 'click',
          params: { dispatch: 'foreground' },
          reason: 'UIA invoke produced no visible change; retry with foreground click.',
        });
      }
      return suggestions;
    }

    if (act === 'set_value') {
      if (caps.supportsRangeValue === true && !triedSet.has('set_value:range')) {
        pushUnique({
          tier: ESCALATION_TIERS.MODALITY_SWITCH,
          strategy: 'set_value_range',
          action: 'set_value',
          params: { pattern: 'range_value' },
          reason: 'Control supports RangeValuePattern; write a numeric value within [min, max].',
        });
      }
      if (!triedSet.has('type_text:clipboard')) {
        pushUnique({
          tier: ESCALATION_TIERS.MODALITY_SWITCH,
          strategy: 'type_text_clipboard',
          action: 'type_text',
          params: { method: 'clipboard' },
          reason: 'Focus target first and paste text via clipboard lease instead of ValuePattern.',
        });
      }
      pushUnique({
        tier: ESCALATION_TIERS.MODALITY_SWITCH,
        strategy: 'focus_before_input',
        action: 'focus',
        reason: 'Explicitly focus the input field before sending clipboard text.',
      });
      return suggestions;
    }

    if (act === 'type_text') {
      if (meth !== 'clipboard' && !triedSet.has('type_text:clipboard')) {
        pushUnique({
          tier: ESCALATION_TIERS.MODALITY_SWITCH,
          strategy: 'type_text_clipboard',
          action: 'type_text',
          params: { method: 'clipboard' },
          reason: 'Switch from keystroke typing to clipboard paste for custom/IME controls.',
        });
      }
      if (caps.supportsValuePattern !== false && !triedSet.has('set_value')) {
        pushUnique({
          tier: ESCALATION_TIERS.MODALITY_SWITCH,
          strategy: 'set_value_uia',
          action: 'set_value',
          reason: 'Write directly through UIA ValuePattern after confirming focus.',
        });
      }
      if (!triedSet.has('click:foreground')) {
        pushUnique({
          tier: ESCALATION_TIERS.MODALITY_SWITCH,
          strategy: 'click_foreground',
          action: 'click',
          params: { dispatch: 'foreground' },
          reason: 'Foreground-click the edit box to ensure keyboard focus before typing.',
        });
      }
      return suggestions;
    }

    if (act === 'scroll' || act === 'scroll_until') {
      if (scrollBottomedOut) {
        pushUnique({
          tier: ESCALATION_TIERS.MODALITY_SWITCH,
          strategy: 'find_without_scroll',
          action: 'find',
          reason: 'Scroll container reached boundary; query via find instead of repeating scroll.',
        });
      } else {
        pushUnique({
          tier: ESCALATION_TIERS.MODALITY_SWITCH,
          strategy: 'keypress_page_down',
          action: 'keypress',
          params: { keys: ['PageDown'] },
          reason: 'Wheel scroll had no effect; focus container and send PageDown.',
        });
      }
      return suggestions;
    }

    if (shortcutKeys) {
      pushUnique({
        tier: ESCALATION_TIERS.MODALITY_SWITCH,
        strategy: 'keypress_shortcut',
        action: 'keypress',
        params: { keys: shortcutKeys },
        reason: `Try native shortcut (${shortcutKeys.join('+')}).`,
      });
    }
    pushUnique({
      tier: ESCALATION_TIERS.MODALITY_SWITCH,
      strategy: 'click_foreground',
      action: 'click',
      params: { dispatch: 'foreground' },
      reason: 'Switch to foreground interaction after ineffective desktop action.',
    });
    return suggestions;
  }

  // Browser / cross-lane Tier 1 modality switches
  if (act === 'click' || act === 'double_click' || act === 'invoke') {
    if (shortcutKeys && !triedSet.has('keypress')) {
      pushUnique({
        tier: ESCALATION_TIERS.MODALITY_SWITCH,
        strategy: 'keypress_shortcut',
        action: 'keypress',
        params: { keys: shortcutKeys },
        reason: `Trigger page shortcut (${shortcutKeys.join('+')}) instead of repeated clicks.`,
      });
    }
    if (!triedSet.has('scroll')) {
      pushUnique({
        tier: ESCALATION_TIERS.MODALITY_SWITCH,
        strategy: 'scroll_center_and_reobserve',
        action: 'scroll',
        params: { align: 'center' },
        reason: 'Scroll target into viewport center and re-observe for sticky overlays or portals.',
      });
    }
    if (caps.contextMenu === true && !triedSet.has('click:right')) {
      pushUnique({
        tier: ESCALATION_TIERS.MODALITY_SWITCH,
        strategy: 'click_right_context',
        action: 'click',
        params: { button: 'right' },
        reason: 'Try context menu click when primary click does not activate the control.',
      });
    }
    if (!triedSet.has('keypress')) {
      pushUnique({
        tier: ESCALATION_TIERS.MODALITY_SWITCH,
        strategy: 'focus_and_enter',
        action: 'keypress',
        params: { keys: ['Enter'] },
        reason: 'Focus target and send Enter to activate keyboard-bound controls.',
      });
    }
    return suggestions;
  }

  if (act === 'set_value') {
    if (!triedSet.has('type_text')) {
      pushUnique({
        tier: ESCALATION_TIERS.MODALITY_SWITCH,
        strategy: 'focus_and_type_text',
        action: 'type_text',
        reason: 'Focus the field and use type_text when direct set_value is ignored by framework listeners.',
      });
    }
    pushUnique({
      tier: ESCALATION_TIERS.MODALITY_SWITCH,
      strategy: 'set_value_commit_enter',
      action: 'set_value',
      params: { commit: 'enter' },
      reason: 'Commit inline edits via blur or Enter after setting the value.',
    });
    return suggestions;
  }

  if (act === 'type_text') {
    if (!triedSet.has('set_value')) {
      pushUnique({
        tier: ESCALATION_TIERS.MODALITY_SWITCH,
        strategy: 'click_and_set_value',
        action: 'set_value',
        reason: 'Click field to focus and apply set_value with readback verification.',
      });
    }
    if (!triedSet.has('keypress')) {
      pushUnique({
        tier: ESCALATION_TIERS.MODALITY_SWITCH,
        strategy: 'keypress_enter_commit',
        action: 'keypress',
        params: { keys: ['Enter'] },
        reason: 'Send Enter to commit pending inline edit.',
      });
    }
    return suggestions;
  }

  if (act === 'scroll' || act === 'scroll_until') {
    pushUnique({
      tier: ESCALATION_TIERS.MODALITY_SWITCH,
      strategy: 'scroll_nested_container',
      action: 'scroll',
      reason: 'Target the inner scrollable container elementId instead of window root.',
    });
    pushUnique({
      tier: ESCALATION_TIERS.MODALITY_SWITCH,
      strategy: 'keypress_page_down',
      action: 'keypress',
      params: { keys: ['PageDown'] },
      reason: 'Focus list container and page with keyboard navigation.',
    });
    return suggestions;
  }

  pushUnique({
    tier: ESCALATION_TIERS.MODALITY_SWITCH,
    strategy: 'scroll_center_and_reobserve',
    action: 'snapshot',
    reason: 'Re-observe current view and switch to an alternate interaction modality.',
  });
  return suggestions;
}

function buildTier2Suggestions({ backtrackCandidates }) {
  const suggestions = [
    {
      tier: ESCALATION_TIERS.GROUNDING_OR_BACKTRACK,
      strategy: 'snapshot_som_history',
      action: 'snapshot',
      params: { annotate: 'som+history' },
      reason: 'Inspect SoM labels with failed-click history overlay to detect drift or occlusion.',
    },
  ];
  const validCandidate = Array.isArray(backtrackCandidates) && backtrackCandidates.length > 0
    ? backtrackCandidates[0]
    : null;
  if (validCandidate && validCandidate.stateId) {
    suggestions.push({
      tier: ESCALATION_TIERS.GROUNDING_OR_BACKTRACK,
      strategy: 'state_graph_backtrack',
      action: 'batch',
      params: { backtrack: { toStateId: validCandidate.stateId } },
      reason: `Backtrack safely via state-graph to checkpoint ${validCandidate.stateId} and choose another path.`,
    });
  } else {
    suggestions.push({
      tier: ESCALATION_TIERS.GROUNDING_OR_BACKTRACK,
      strategy: 'screenshot_grid',
      action: 'screenshot',
      params: { grid: '4x3' },
      reason: 'Capture 4x3 grid screenshot to pinpoint custom-drawn or unlabeled controls.',
    });
  }
  return suggestions;
}

export function buildEscalationLadder({
  lane = 'browser',
  action = '',
  targetKey = '',
  dispatch,
  method,
  repeatCount = 1,
  pattern = 'no_effect',
  circuitBroken = false,
  controlCapabilities = null,
  triedModalities = null,
  backtrackCandidates = null,
  roiDiffRatio,
  targetAbsent = false,
  requiresHumanHandoff = false,
  scrollBottomedOut = false,
} = {}) {
  const normLane = lane === 'desktop' ? 'desktop' : (lane === 'cross_lane' ? 'cross_lane' : 'browser');
  const caps = controlCapabilities && typeof controlCapabilities === 'object' ? controlCapabilities : {};
  const triedSet = normalizeTriedSet(triedModalities);
  const currentModality = normalizeModality(action, dispatch ?? caps.dispatch, method ?? caps.method);
  if (currentModality && currentModality !== 'unknown') triedSet.add(currentModality);

  const parsedRoi = roiDiffRatio !== undefined && roiDiffRatio !== null && Number.isFinite(Number(roiDiffRatio))
    ? Math.max(0, Math.min(1, Number(roiDiffRatio)))
    : null;
  const roiEvidence = parsedRoi !== null
    ? {
        roiDiffRatio: Math.round(parsedRoi * 10000) / 10000,
        visuallyChanged: parsedRoi >= ROI_VISUAL_CHANGE_THRESHOLD,
      }
    : null;

  const modalitiesTriedCount = triedSet.size;
  const normPattern = String(pattern || (repeatCount >= 2 ? 'repeat' : 'no_effect'));

  let tier;
  if (circuitBroken === true) {
    tier = ESCALATION_TIERS.CIRCUIT_BREAK_HANDOFF_OR_REFUSAL;
  } else if (
    normPattern === 'ping_pong' ||
    normPattern === 'cross_lane_ping_pong' ||
    normPattern === 'transition_mismatch' ||
    modalitiesTriedCount >= 2 ||
    repeatCount >= 2
  ) {
    tier = ESCALATION_TIERS.GROUNDING_OR_BACKTRACK;
  } else {
    tier = ESCALATION_TIERS.MODALITY_SWITCH;
  }

  if (tier === ESCALATION_TIERS.MODALITY_SWITCH) {
    const suggestions = buildTier1Suggestions({
      lane: normLane,
      action,
      dispatch,
      method,
      controlCapabilities: caps,
      triedSet,
      scrollBottomedOut,
    });
    return {
      tier,
      lane: normLane,
      pattern: normPattern,
      repeatCount: Math.max(1, Math.trunc(Number(repeatCount) || 1)),
      triedModalities: [...triedSet],
      suggestions,
      ...(roiEvidence ? { roiEvidence } : {}),
    };
  }

  if (tier === ESCALATION_TIERS.GROUNDING_OR_BACKTRACK) {
    const tier2 = buildTier2Suggestions({ backtrackCandidates });
    const tier1Fallback = modalitiesTriedCount < 2
      ? buildTier1Suggestions({
          lane: normLane,
          action,
          dispatch,
          method,
          controlCapabilities: caps,
          triedSet,
          scrollBottomedOut,
        }).slice(0, 1)
      : [];
    return {
      tier,
      lane: normLane,
      pattern: normPattern,
      repeatCount: Math.max(1, Math.trunc(Number(repeatCount) || 1)),
      triedModalities: [...triedSet],
      suggestions: [...tier1Fallback, ...tier2],
      ...(roiEvidence ? { roiEvidence } : {}),
    };
  }

  // Tier 3: Hard circuit breaker distinguishing human handoff vs precondition-unmet refusal check.
  const hasBacktrack = Array.isArray(backtrackCandidates) && backtrackCandidates.length > 0;
  const refusalSignals = Boolean(
    targetAbsent === true ||
    caps.targetAbsent === true ||
    caps.disabled === true ||
    caps.isEnabled === false ||
    caps.offscreen === true ||
    scrollBottomedOut === true ||
    (modalitiesTriedCount >= 2 && !requiresHumanHandoff && !hasBacktrack),
  );
  const handoffSignals = Boolean(
    requiresHumanHandoff === true ||
    normLane === 'cross_lane' ||
    normPattern === 'cross_lane_ping_pong' ||
    caps.modalBlocked === true ||
    caps.protectedView === true ||
    caps.elevated === true ||
    caps.authRequired === true ||
    caps.requiresHumanHandoff === true,
  );

  let disposition = 'handoff_or_refusal';
  if (handoffSignals && !refusalSignals) {
    disposition = 'human_handoff';
  } else if (refusalSignals && !handoffSignals) {
    disposition = 'refusal_check';
  }

  const handoffRequired = disposition === 'human_handoff' || disposition === 'handoff_or_refusal';
  const refusalCheckRequired = disposition === 'refusal_check' || disposition === 'handoff_or_refusal';

  let refusalReason = null;
  if (refusalCheckRequired) {
    if (targetAbsent || caps.targetAbsent) {
      refusalReason = 'target_absent_from_current_view';
    } else if (caps.disabled === true || caps.isEnabled === false) {
      refusalReason = 'target_control_disabled';
    } else if (caps.offscreen === true) {
      refusalReason = 'target_offscreen_or_folded';
    } else if (scrollBottomedOut) {
      refusalReason = 'scroll_boundary_reached_without_target';
    } else {
      refusalReason = 'task_precondition_may_be_unmet_after_repeated_no_effect';
    }
  }

  const suggestions = [];
  if (refusalCheckRequired) {
    suggestions.push({
      tier: ESCALATION_TIERS.CIRCUIT_BREAK_HANDOFF_OR_REFUSAL,
      strategy: 'refusal_precondition_check',
      action: 'snapshot',
      params: { annotate: 'som+history' },
      reason: 'Stop retrying; verify whether the requested control/precondition actually exists before guessing.',
    });
  }
  if (handoffRequired) {
    suggestions.push({
      tier: ESCALATION_TIERS.CIRCUIT_BREAK_HANDOFF_OR_REFUSAL,
      strategy: 'human_handoff',
      action: 'handoff',
      reason: 'Escalate to the user for manual inspection, unlock, or task clarification.',
    });
  }
  if (hasBacktrack && backtrackCandidates[0]?.stateId) {
    suggestions.push({
      tier: ESCALATION_TIERS.GROUNDING_OR_BACKTRACK,
      strategy: 'state_graph_backtrack',
      action: 'batch',
      params: { backtrack: { toStateId: backtrackCandidates[0].stateId } },
      reason: `Or backtrack safely to checkpoint ${backtrackCandidates[0].stateId}.`,
    });
  }

  return {
    tier: ESCALATION_TIERS.CIRCUIT_BREAK_HANDOFF_OR_REFUSAL,
    lane: normLane,
    pattern: normPattern,
    repeatCount: Math.max(1, Math.trunc(Number(repeatCount) || 1)),
    targetKey: String(targetKey ?? ''),
    triedModalities: [...triedSet],
    disposition,
    handoffRequired,
    refusalCheckRequired,
    ...(refusalReason ? { refusalReason } : {}),
    suggestions,
    ...(roiEvidence ? { roiEvidence } : {}),
  };
}

function hasNonEmptySignal(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'number') return value > 0;
  return Boolean(value);
}

export function hasVisibleEffect({ beforeState, afterState, hadEffect } = {}) {
  if (typeof hadEffect === 'boolean') return hadEffect;
  const before = beforeState && typeof beforeState === 'object' ? beforeState : {};
  const after = afterState && typeof afterState === 'object' ? afterState : {};

  if (after.tabClosed === true) return true;
  if (after.scrollMoved === true) return true;
  if (before.scrollX !== undefined && after.scrollX !== undefined && before.scrollX !== after.scrollX) return true;
  if (before.scrollY !== undefined && after.scrollY !== undefined && before.scrollY !== after.scrollY) return true;
  if (Boolean(after.dialog) || after.dialogOpened === true) return true;
  if (hasNonEmptySignal(after.openedTabs)) return true;
  if (hasNonEmptySignal(after.downloads)) return true;
  if (after.verifiedValueChanged === true) return true;
  if (before.verifiedValue !== undefined && after.verifiedValue !== undefined && before.verifiedValue !== after.verifiedValue) return true;
  if (typeof after.pageChange === 'string' && after.pageChange && after.pageChange !== 'none') return true;
  if (after.roiChanged === true) return true;
  if (
    after.roiDiffRatio !== undefined &&
    after.roiDiffRatio !== null &&
    Number.isFinite(Number(after.roiDiffRatio)) &&
    Number(after.roiDiffRatio) >= ROI_VISUAL_CHANGE_THRESHOLD
  ) {
    return true;
  }

  if ((before.url !== undefined || after.url !== undefined) && String(before.url ?? '') !== String(after.url ?? '')) {
    return true;
  }
  if ((before.docVersion !== undefined || after.docVersion !== undefined) && String(before.docVersion ?? '') !== String(after.docVersion ?? '')) {
    return true;
  }
  if ((before.outlineHash !== undefined || after.outlineHash !== undefined) && String(before.outlineHash ?? '') !== String(after.outlineHash ?? '')) {
    return true;
  }

  return false;
}

function countTailRepeats(ring, stateKey, candidateSig, jitterTolerancePx = COORDINATE_JITTER_TOLERANCE_PX) {
  let count = 0;
  for (let i = ring.length - 1; i >= 0; i--) {
    const item = ring[i];
    if (item.stateKey === stateKey && actionsMatchForLoop(item, candidateSig, jitterTolerancePx)) {
      count++;
    } else {
      break;
    }
  }
  return count;
}

function collectTriedModalitiesForTarget(ring, stateKey, targetKey, candidateSig = null, jitterTolerancePx = COORDINATE_JITTER_TOLERANCE_PX) {
  const modalities = new Set();
  const normTarget = String(targetKey ?? '');
  for (let i = ring.length - 1; i >= 0; i--) {
    const item = ring[i];
    if (item.stateKey !== stateKey) break;
    if (
      !normTarget ||
      item.targetKey === normTarget ||
      (candidateSig && candidateSig.coordTemplate !== null && targetsMatchForModality(item, candidateSig, jitterTolerancePx))
    ) {
      if (item.modality) modalities.add(item.modality);
    }
  }
  return modalities;
}

function detectTailPingPong(ring, stateKey, minCycles, jitterTolerancePx = COORDINATE_JITTER_TOLERANCE_PX) {
  const needed = minCycles * 2;
  if (ring.length < needed) return null;
  let start = ring.length;
  while (start > 0 && ring[start - 1].stateKey === stateKey) {
    start--;
  }
  const segLen = ring.length - start;
  if (segLen < needed) return null;

  const bSig = ring[ring.length - 1];
  const aSig = ring[ring.length - 2];
  if (actionsMatchForLoop(aSig, bSig, jitterTolerancePx)) return null;

  let matched = 2;
  for (let i = ring.length - 3; i >= start; i--) {
    const distFromEnd = ring.length - 1 - i;
    const expected = distFromEnd % 2 === 0 ? bSig : aSig;
    if (actionsMatchForLoop(ring[i], expected, jitterTolerancePx)) {
      matched++;
    } else {
      break;
    }
  }
  const cycles = Math.floor(matched / 2);
  if (cycles < minCycles) return null;
  return { cycles, steps: matched, pair: [aSig.actionKey, bSig.actionKey], pairSigs: [aSig, bSig] };
}

export class BrowserLoopGuard {
  constructor(opts = {}) {
    const warnThreshold = Math.max(1, Math.floor(Number(opts.warnThreshold ?? LOOP_GUARD_DEFAULTS.warnThreshold) || LOOP_GUARD_DEFAULTS.warnThreshold));
    const breakThreshold = Math.max(warnThreshold, Math.floor(Number(opts.breakThreshold ?? LOOP_GUARD_DEFAULTS.breakThreshold) || LOOP_GUARD_DEFAULTS.breakThreshold));
    const pingPongCycles = Math.max(2, Math.floor(Number(opts.pingPongCycles ?? LOOP_GUARD_DEFAULTS.pingPongCycles) || LOOP_GUARD_DEFAULTS.pingPongCycles));
    const requestedRing = Math.floor(Number(opts.ringSize ?? LOOP_GUARD_DEFAULTS.ringSize) || LOOP_GUARD_DEFAULTS.ringSize);
    const ringSize = Math.max(requestedRing, breakThreshold, pingPongCycles * 2);
    const coordBucketPx = Math.max(1, Math.floor(Number(opts.coordBucketPx ?? COORDINATE_BUCKET_SIZE_PX) || COORDINATE_BUCKET_SIZE_PX));
    const rawTol = opts.coordJitterTolerancePx !== undefined
      ? Number(opts.coordJitterTolerancePx)
      : Math.min(COORDINATE_JITTER_TOLERANCE_PX, Math.max(0, coordBucketPx - 1));
    const coordJitterTolerancePx = Number.isFinite(rawTol) ? Math.max(0, rawTol) : COORDINATE_JITTER_TOLERANCE_PX;
    const rawMaxTabs = opts.maxTabs !== undefined ? Number(opts.maxTabs) : LOOP_GUARD_DEFAULT_MAX_TABS;
    const maxTabs = Number.isFinite(rawMaxTabs) && rawMaxTabs > 0
      ? Math.max(1, Math.floor(rawMaxTabs))
      : LOOP_GUARD_DEFAULT_MAX_TABS;

    this.ringSize = ringSize;
    this.warnThreshold = warnThreshold;
    this.breakThreshold = breakThreshold;
    this.pingPongCycles = pingPongCycles;
    this.coordBucketPx = coordBucketPx;
    this.coordJitterTolerancePx = coordJitterTolerancePx;
    this.maxTabs = maxTabs;
    this._tabs = new Map();
  }

  _touchTab(tabId, ring) {
    if (this._tabs.has(tabId)) {
      this._tabs.delete(tabId);
    }
    this._tabs.set(tabId, ring);
    while (this._tabs.size > this.maxTabs) {
      const oldestKey = this._tabs.keys().next().value;
      if (oldestKey === undefined) break;
      this._tabs.delete(oldestKey);
    }
  }

  _buildActionSig({ action, targetKey, x, y, fromX, fromY, toX, toY }) {
    return normalizeLoopActionSignature(action, targetKey, {
      bucketSize: this.coordBucketPx,
      x,
      y,
      fromX,
      fromY,
      toX,
      toY,
    });
  }

  peekState({
    tabKey,
    action,
    targetKey,
    x,
    y,
    fromX,
    fromY,
    toX,
    toY,
    url,
    docVersion,
    outlineHash,
  } = {}) {
    const tabId = normalizeTabKey(tabKey);
    const ring = this._tabs.get(tabId);
    if (!ring || ring.length === 0) return { priorRepeats: 0, sameStateCount: 0 };
    const stateKey = normalizeStateKey({ url, docVersion, outlineHash });
    if (ring[ring.length - 1].stateKey !== stateKey) {
      return { priorRepeats: 0, sameStateCount: 0 };
    }
    const sig = this._buildActionSig({ action, targetKey, x, y, fromX, fromY, toX, toY });
    const priorRepeats = countTailRepeats(ring, stateKey, sig, this.coordJitterTolerancePx);
    let sameStateCount = 0;
    for (let i = ring.length - 1; i >= 0; i--) {
      if (ring[i].stateKey === stateKey) sameStateCount++;
      else break;
    }
    return { priorRepeats, sameStateCount };
  }

  _inferTargetKind({ action, sig, targetKind, controlCapabilities, hasDismissCandidates }) {
    if (typeof targetKind === 'string' && targetKind.trim()) return targetKind.trim().toLowerCase();
    if (controlCapabilities?.modalBlocked === true) return 'modal';
    if (sig?.coords !== null && sig?.coords !== undefined) return 'coord';
    const act = String(action ?? sig?.normAction ?? '').trim().toLowerCase();
    if (act === 'scroll' || act === 'scroll_until') return 'page';
    if (act === 'type_text' || act === 'type') return 'input';
    if (hasDismissCandidates === true) return 'modal';
    return 'element';
  }

  _collectRingErrors(ring, stateKey) {
    const errors = [];
    for (let i = ring.length - 1; i >= 0; i--) {
      if (ring[i].stateKey !== stateKey) break;
      if (Array.isArray(ring[i].errorHistory)) {
        for (const e of ring[i].errorHistory) errors.push(e);
      }
    }
    return errors;
  }

  preCheck({
    tabKey,
    action,
    targetKey,
    x,
    y,
    fromX,
    fromY,
    toX,
    toY,
    url,
    docVersion,
    outlineHash,
    dispatch,
    method,
    controlCapabilities,
    backtrackCandidates,
    targetAbsent,
    requiresHumanHandoff,
    targetKind,
    errorHistory,
    triedActions,
    hasScrollableContainers,
    hasDismissCandidates,
  } = {}) {
    const tabId = normalizeTabKey(tabKey);
    const ring = this._tabs.get(tabId);
    if (!ring || ring.length === 0) return { allowed: true };

    const stateKey = normalizeStateKey({ url, docVersion, outlineHash });
    const sig = this._buildActionSig({ action, targetKey, x, y, fromX, fromY, toX, toY });

    // If the page state changed externally since the last no-op attempt, clear stale loop state.
    if (ring[ring.length - 1].stateKey !== stateKey) {
      this._tabs.delete(tabId);
      return { allowed: true };
    }
    this._touchTab(tabId, ring);

    const triedModalities = collectTriedModalitiesForTarget(ring, stateKey, sig.exactTargetKey, sig, this.coordJitterTolerancePx);
    const mergedTried = new Set(triedModalities);
    if (triedActions) {
      for (const item of triedActions) mergedTried.add(item);
    }
    const mergedErrors = [
      ...this._collectRingErrors(ring, stateKey),
      ...(Array.isArray(errorHistory) ? errorHistory : (errorHistory ? [errorHistory] : [])),
    ];
    const effHasScrollable = hasScrollableContainers ?? controlCapabilities?.hasScrollableContainers;
    const effHasDismiss = hasDismissCandidates ?? controlCapabilities?.hasDismissCandidates ?? controlCapabilities?.modalBlocked ?? false;
    const effTargetKind = this._inferTargetKind({
      action,
      sig,
      targetKind,
      controlCapabilities,
      hasDismissCandidates: effHasDismiss,
    });

    const repeatCount = countTailRepeats(ring, stateKey, sig, this.coordJitterTolerancePx);
    if (repeatCount >= this.breakThreshold) {
      const escalationLadder = buildEscalationLadder({
        lane: 'browser',
        action,
        targetKey: sig.exactTargetKey,
        dispatch,
        method,
        repeatCount,
        pattern: 'repeat',
        circuitBroken: true,
        controlCapabilities,
        triedModalities,
        backtrackCandidates,
        targetAbsent,
        requiresHumanHandoff,
      });
      const nextUntriedStrategy = recommendNextUntriedStrategy({
        action,
        targetKind: effTargetKind,
        errorHistory: [...mergedErrors, 'repeat', 'no_visible_effect'],
        triedActions: mergedTried,
        hasScrollableContainers: effHasScrollable,
        hasDismissCandidates: effHasDismiss,
      });
      return {
        allowed: false,
        code: LOOP_CIRCUIT_BREAKER_CODE,
        dispatch: 'not_sent',
        outcome: 'rejected',
        reason: 'loop_circuit_breaker',
        repeatCount,
        pattern: 'repeat',
        suggestedAction: LOOP_SUGGESTED_ACTION,
        nextUntriedStrategy,
        recovery: {
          retryable: false,
          loopDetected: true,
          repeatCount,
          pattern: 'repeat',
          suggestedAction: LOOP_SUGGESTED_ACTION,
          nextUntriedStrategy,
          escalationLadder,
        },
        escalationLadder,
      };
    }

    const pingPong = detectTailPingPong(ring, stateKey, this.pingPongCycles, this.coordJitterTolerancePx);
    if (
      pingPong &&
      (actionsMatchForLoop(sig, pingPong.pairSigs[0], this.coordJitterTolerancePx) ||
        actionsMatchForLoop(sig, pingPong.pairSigs[1], this.coordJitterTolerancePx))
    ) {
      const escalationLadder = buildEscalationLadder({
        lane: 'browser',
        action,
        targetKey: sig.exactTargetKey,
        dispatch,
        method,
        repeatCount: pingPong.steps,
        pattern: 'ping_pong',
        circuitBroken: true,
        controlCapabilities,
        triedModalities,
        backtrackCandidates,
        targetAbsent,
        requiresHumanHandoff,
      });
      const nextUntriedStrategy = recommendNextUntriedStrategy({
        action,
        targetKind: effTargetKind,
        errorHistory: [...mergedErrors, 'ping_pong', 'no_visible_effect'],
        triedActions: mergedTried,
        hasScrollableContainers: effHasScrollable,
        hasDismissCandidates: effHasDismiss,
      });
      return {
        allowed: false,
        code: LOOP_CIRCUIT_BREAKER_CODE,
        dispatch: 'not_sent',
        outcome: 'rejected',
        reason: 'loop_circuit_breaker',
        repeatCount: pingPong.steps,
        pingPongCycles: pingPong.cycles,
        pattern: 'ping_pong',
        suggestedAction: LOOP_SUGGESTED_ACTION,
        nextUntriedStrategy,
        recovery: {
          retryable: false,
          loopDetected: true,
          repeatCount: pingPong.steps,
          pingPongCycles: pingPong.cycles,
          pattern: 'ping_pong',
          suggestedAction: LOOP_SUGGESTED_ACTION,
          nextUntriedStrategy,
          escalationLadder,
        },
        escalationLadder,
      };
    }

    return { allowed: true };
  }

  recordAfter({
    tabKey,
    action,
    targetKey,
    x,
    y,
    fromX,
    fromY,
    toX,
    toY,
    beforeState,
    afterState,
    hadEffect,
    postOutlineSkipped,
    observeAfter,
    dispatch,
    method,
    controlCapabilities,
    backtrackCandidates,
    roiDiffRatio,
    targetAbsent,
    requiresHumanHandoff,
    targetKind,
    errorHistory,
    triedActions,
    hasScrollableContainers,
    hasDismissCandidates,
  } = {}) {
    const tabId = normalizeTabKey(tabKey);
    const effective = hasVisibleEffect({ beforeState, afterState, hadEffect });

    if (effective) {
      this._tabs.delete(tabId);
      return {
        noVisibleEffect: false,
        loopDetected: false,
        repeatCount: 0,
        pattern: null,
        recovery: null,
      };
    }

    const outlineSkipped = postOutlineSkipped === true
      || (afterState && typeof afterState === 'object' && afterState.postOutlineSkipped === true)
      || observeAfter === 'none'
      || (afterState && typeof afterState === 'object' && afterState.observeAfter === 'none');
    const obsSuppressed = Boolean(afterState && typeof afterState === 'object' && afterState.observationSuppressed === true);

    if (outlineSkipped || obsSuppressed) {
      return {
        noVisibleEffect: false,
        ...(outlineSkipped ? { postOutlineSkipped: true } : {}),
        ...(obsSuppressed ? { observationSuppressed: true } : {}),
        loopDetected: false,
        repeatCount: 0,
        pattern: null,
        recovery: null,
      };
    }

    const state = afterState ?? beforeState ?? {};
    const stateKey = normalizeStateKey(state);
    const sig = this._buildActionSig({ action, targetKey, x, y, fromX, fromY, toX, toY });
    const modality = normalizeModality(action, dispatch ?? controlCapabilities?.dispatch, method ?? controlCapabilities?.method);

    let ring = this._tabs.get(tabId);
    if (!ring) {
      ring = [];
    } else if (ring.length > 0 && ring[ring.length - 1].stateKey !== stateKey) {
      ring.length = 0;
    }
    this._touchTab(tabId, ring);

    const entryErrors = [];
    if (Array.isArray(errorHistory)) {
      for (const e of errorHistory) entryErrors.push(e);
    } else if (errorHistory) {
      entryErrors.push(errorHistory);
    }
    if ((sig.normAction === 'scroll' || sig.normAction === 'scroll_until') && afterState?.scrollMoved !== true) {
      entryErrors.push('zero_delta');
    }
    if ((sig.normAction === 'type_text' || sig.normAction === 'type') && afterState?.unfocused === true) {
      entryErrors.push('unfocused');
    }
    if (controlCapabilities?.modalBlocked === true || afterState?.modalBlocked === true) {
      entryErrors.push('modal_blocked');
    }

    ring.push({
      stateKey,
      actionKey: sig.actionKey,
      normAction: sig.normAction,
      bucketedTargetKey: sig.bucketedTargetKey,
      coords: sig.coords,
      coordTemplate: sig.coordTemplate,
      modality,
      action: String(action ?? ''),
      targetKey: sig.exactTargetKey,
      ...(entryErrors.length > 0 ? { errorHistory: entryErrors } : {}),
      url: String(state.url ?? ''),
      docVersion: state.docVersion ?? null,
      outlineHash: String(state.outlineHash ?? ''),
      ts: Date.now(),
    });
    while (ring.length > this.ringSize) {
      ring.shift();
    }

    const tailRepeats = countTailRepeats(ring, stateKey, sig, this.coordJitterTolerancePx);
    const pingPong = detectTailPingPong(ring, stateKey, this.pingPongCycles, this.coordJitterTolerancePx);
    const pingPongDetected = Boolean(pingPong);
    const triedModalities = collectTriedModalitiesForTarget(ring, stateKey, sig.exactTargetKey, sig, this.coordJitterTolerancePx);

    let pattern = null;
    let repeatCount = tailRepeats;
    let loopDetected = false;

    if (tailRepeats >= this.warnThreshold) {
      pattern = 'repeat';
      repeatCount = tailRepeats;
      loopDetected = true;
    } else if (pingPongDetected) {
      pattern = 'ping_pong';
      repeatCount = pingPong.steps;
      loopDetected = true;
    }

    const circuitBroken = tailRepeats >= this.breakThreshold || pingPongDetected;
    const effectiveRoi = roiDiffRatio ?? afterState?.roiDiffRatio;
    const escalationLadder = buildEscalationLadder({
      lane: 'browser',
      action,
      targetKey: sig.exactTargetKey,
      dispatch,
      method,
      repeatCount,
      pattern: pattern ?? 'no_effect',
      circuitBroken,
      controlCapabilities,
      triedModalities,
      backtrackCandidates,
      roiDiffRatio: effectiveRoi,
      targetAbsent,
      requiresHumanHandoff,
      scrollBottomedOut: afterState?.atBottom === true || afterState?.scrollBottomedOut === true,
    });

    let nextUntriedStrategy = null;
    if (loopDetected) {
      const mergedTried = new Set(triedModalities);
      if (triedActions) {
        for (const item of triedActions) mergedTried.add(item);
      }
      const effHasScrollable = hasScrollableContainers ?? afterState?.hasScrollableContainers ?? controlCapabilities?.hasScrollableContainers;
      const effHasDismiss = hasDismissCandidates ?? afterState?.hasDismissCandidates ?? controlCapabilities?.hasDismissCandidates ?? controlCapabilities?.modalBlocked ?? false;
      const effTargetKind = this._inferTargetKind({
        action,
        sig,
        targetKind,
        controlCapabilities,
        hasDismissCandidates: effHasDismiss,
      });
      nextUntriedStrategy = recommendNextUntriedStrategy({
        action,
        targetKind: effTargetKind,
        errorHistory: [...this._collectRingErrors(ring, stateKey), pattern ?? 'no_effect', 'no_visible_effect'],
        triedActions: mergedTried,
        hasScrollableContainers: effHasScrollable,
        hasDismissCandidates: effHasDismiss,
      });
    }

    const recovery = loopDetected
      ? {
          retryable: false,
          loopDetected: true,
          repeatCount,
          pattern,
          ...(pingPongDetected ? { pingPongCycles: pingPong.cycles } : {}),
          suggestedAction: LOOP_SUGGESTED_ACTION,
          nextUntriedStrategy,
          escalationLadder,
        }
      : null;

    return {
      noVisibleEffect: true,
      loopDetected,
      repeatCount,
      pattern,
      recovery,
      escalationLadder,
    };
  }

  recordAction(params = {}) {
    return this.recordAfter(params);
  }

  getEscalationLadder(tabKey, ctx = {}) {
    const tabId = normalizeTabKey(tabKey);
    const ring = this._tabs.get(tabId);
    if (!ring || ring.length === 0) return null;
    const last = ring[ring.length - 1];
    const targetSig = ctx.targetKey !== undefined || ctx.x !== undefined || ctx.fromX !== undefined
      ? this._buildActionSig({
          action: ctx.action ?? last.action,
          targetKey: ctx.targetKey,
          x: ctx.x,
          y: ctx.y,
          fromX: ctx.fromX,
          fromY: ctx.fromY,
          toX: ctx.toX,
          toY: ctx.toY,
        })
      : last;
    const triedModalities = collectTriedModalitiesForTarget(ring, last.stateKey, targetSig.exactTargetKey ?? last.targetKey, targetSig, this.coordJitterTolerancePx);
    const tailRepeats = countTailRepeats(ring, last.stateKey, last, this.coordJitterTolerancePx);
    const pingPong = detectTailPingPong(ring, last.stateKey, this.pingPongCycles, this.coordJitterTolerancePx);
    const pattern = pingPong ? 'ping_pong' : (tailRepeats >= this.warnThreshold ? 'repeat' : 'no_effect');
    return buildEscalationLadder({
      lane: 'browser',
      action: ctx.action ?? last.action,
      targetKey: targetSig.exactTargetKey ?? last.targetKey,
      dispatch: ctx.dispatch,
      method: ctx.method,
      repeatCount: pingPong ? pingPong.steps : tailRepeats,
      pattern,
      circuitBroken: ctx.circuitBroken ?? (tailRepeats >= this.breakThreshold || Boolean(pingPong)),
      controlCapabilities: ctx.controlCapabilities,
      triedModalities,
      backtrackCandidates: ctx.backtrackCandidates,
      roiDiffRatio: ctx.roiDiffRatio,
      targetAbsent: ctx.targetAbsent,
      requiresHumanHandoff: ctx.requiresHumanHandoff,
    });
  }

  resetTab(tabKey) {
    if (tabKey === undefined || tabKey === null) return;
    this._tabs.delete(normalizeTabKey(tabKey));
  }

  onExternalChange(tabKey) {
    if (tabKey === undefined || tabKey === null) {
      this._tabs.clear();
      return;
    }
    this._tabs.delete(normalizeTabKey(tabKey));
  }

  resetAll() {
    this._tabs.clear();
  }

  getTabState(tabKey) {
    const ring = this._tabs.get(normalizeTabKey(tabKey)) ?? [];
    return {
      size: ring.length,
      lastStateKey: ring.length ? ring[ring.length - 1].stateKey : null,
      recent: ring.map(entry => ({
        action: entry.action,
        targetKey: entry.targetKey,
        url: entry.url,
        docVersion: entry.docVersion,
        outlineHash: entry.outlineHash,
        ...(entry.modality ? { modality: entry.modality } : {}),
      })),
    };
  }
}

export function createLoopGuard(opts = {}) {
  return new BrowserLoopGuard(opts);
}

export function createBrowserLoopGuard(opts = {}) {
  return new BrowserLoopGuard(opts);
}
