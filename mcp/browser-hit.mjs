// Geometry clipping, 7-point quad obstacle-avoidance sampling, center-scroll delta,
// post-hover hit verification, and screenshot clip clamping.
// Zero third-party runtime dependencies; Node.js >= 22 ESM.

export const MAX_HIT_PROBES = 9;
export const HOVER_SETTLE_MS = 35;

export function quadArea(q) {
  if (!Array.isArray(q) || q.length < 8) return 0;
  let sum = 0;
  for (let i = 0; i < 8; i += 2) {
    sum += q[i] * q[(i + 3) % 8] - q[(i + 2) % 8] * q[i + 1];
  }
  return Math.abs(sum) / 2;
}

function resolveViewportDims(viewportOrWidth, maybeHeight) {
  if (typeof viewportOrWidth === 'number') {
    return { width: viewportOrWidth, height: Number(maybeHeight) || 0 };
  }
  const vp = viewportOrWidth && typeof viewportOrWidth === 'object' ? viewportOrWidth : {};
  const width = Number(vp.width ?? vp.clientWidth ?? 0);
  const height = Number(vp.height ?? vp.clientHeight ?? 0);
  return { width, height };
}

export function clipQuadToViewport(quad, width, height, { minDoubleArea = 1.5, allowTinyControl = false } = {}) {
  if (!Array.isArray(quad) || quad.length < 8 || width <= 1 || height <= 1) return [];
  let polygon = [
    { x: quad[0], y: quad[1] },
    { x: quad[2], y: quad[3] },
    { x: quad[4], y: quad[5] },
    { x: quad[6], y: quad[7] },
  ];
  const edges = [
    ['x', 0, 1],
    ['x', width - 1, -1],
    ['y', 0, 1],
    ['y', height - 1, -1],
  ];
  for (const [axis, edge, sign] of edges) {
    if (!polygon.length) return [];
    const clipped = [];
    let previous = polygon.at(-1);
    for (const point of polygon) {
      const inside = sign * (point[axis] - edge) >= 0;
      const prevInside = sign * (previous[axis] - edge) >= 0;
      if (inside !== prevInside) {
        const denom = point[axis] - previous[axis];
        if (denom !== 0) {
          const t = (edge - previous[axis]) / denom;
          clipped.push({
            x: previous.x + t * (point.x - previous.x),
            y: previous.y + t * (point.y - previous.y),
          });
        }
      }
      if (inside) clipped.push(point);
      previous = point;
    }
    polygon = clipped;
  }
  if (polygon.length < 3) return [];
  const doubleArea = polygon.reduce((sum, point, i) => {
    const next = polygon[(i + 1) % polygon.length];
    return sum + point.x * next.y - next.x * point.y;
  }, 0);
  const threshold = allowTinyControl ? Math.min(minDoubleArea, 0.25) : minDoubleArea;
  if (Math.abs(doubleArea) <= threshold) return [];
  return polygon;
}

export function isQuadComfortablyInViewport(quad, viewportOrWidth, maybeHeight) {
  const { width, height } = resolveViewportDims(viewportOrWidth, maybeHeight);
  if (!Array.isArray(quad) || quad.length < 8 || width <= 1 || height <= 1) return false;
  const rawArea = quadArea(quad);
  if (rawArea <= 0) return false;
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  // Fully inside viewport: no scrollIntoView needed (avoids shaking/closing Popper dropdowns).
  if (minX >= 0 && maxX <= width && minY >= 0 && maxY <= height) {
    return clipQuadToViewport(quad, width, height).length >= 3;
  }
  return false;
}

export function visibleQuadPoint(quad, width, height, options) {
  const polygon = clipQuadToViewport(quad, width, height, options);
  if (!polygon.length) return null;
  return {
    x: polygon.reduce((sum, p) => sum + p.x, 0) / polygon.length,
    y: polygon.reduce((sum, p) => sum + p.y, 0) / polygon.length,
  };
}

function lerpPoint(a, b, t) {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

function distSq(a, b) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}

function clampToViewport(pt, width, height) {
  return {
    x: Math.min(width - 1, Math.max(0, pt.x)),
    y: Math.min(height - 1, Math.max(0, pt.y)),
  };
}

export function sampleQuadPoints(quad, viewportOrWidth, maybeHeight, maybeOptions) {
  const opts = typeof viewportOrWidth === 'object' && typeof maybeHeight === 'object' && maybeHeight !== null
    ? maybeHeight
    : (maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : undefined);
  const { width, height } = resolveViewportDims(viewportOrWidth, typeof maybeHeight === 'number' ? maybeHeight : undefined);
  const polygon = clipQuadToViewport(quad, width, height, opts);
  if (!polygon.length) return [];

  const center = {
    x: polygon.reduce((sum, p) => sum + p.x, 0) / polygon.length,
    y: polygon.reduce((sum, p) => sum + p.y, 0) / polygon.length,
  };

  // Edge midpoints: pick lowest (bottom) and highest (top) edges to dodge sticky headers/footers.
  let bottomEdgeMid = null;
  let topEdgeMid = null;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    if (!bottomEdgeMid || mid.y > bottomEdgeMid.y) bottomEdgeMid = mid;
    if (!topEdgeMid || mid.y < topEdgeMid.y) topEdgeMid = mid;
  }

  // Up to 4 corner vertices (if clipped polygon has > 4 vertices, pick 4 well-spread corners).
  let corners = polygon;
  if (polygon.length > 4) {
    const step = polygon.length / 4;
    corners = [0, 1, 2, 3].map(k => polygon[Math.floor(k * step) % polygon.length]);
  }

  const rawCandidates = [
    center,
    ...(bottomEdgeMid ? [lerpPoint(center, bottomEdgeMid, 0.55)] : []),
    ...(topEdgeMid ? [lerpPoint(center, topEdgeMid, 0.55)] : []),
    ...corners.map(v => lerpPoint(center, v, 0.7)),
  ];

  const selected = [];
  const minDistSq = 9; // >= 3px separation
  for (const raw of rawCandidates) {
    const pt = clampToViewport(raw, width, height);
    if (selected.some(existing => distSq(existing, pt) < minDistSq)) continue;
    selected.push(pt);
    if (selected.length >= 7) break;
  }
  return selected.length ? selected : [clampToViewport(center, width, height)];
}

function normalizeIdKey(id) {
  if (id === null || id === undefined || id === '') return null;
  if (typeof id === 'object') {
    const frame = id.frameId ?? id.sessionId ?? '';
    const bid = id.backendNodeId ?? id.backendDOMNodeId ?? id.id ?? '';
    return `${frame}|${bid}`;
  }
  return String(id);
}

export function isSameOrAllowedDescendant(targetIds, hitId, ancestorIds = []) {
  const hitKey = normalizeIdKey(hitId);
  if (hitKey === null) return false;

  const targetList = Array.isArray(targetIds) || targetIds instanceof Set
    ? [...targetIds]
    : [targetIds];
  const targetSet = new Set(targetList.map(normalizeIdKey).filter(Boolean));
  if (!targetSet.size) return false;

  if (targetSet.has(hitKey)) return true;

  if (Array.isArray(ancestorIds) || ancestorIds instanceof Set) {
    for (const anc of ancestorIds) {
      const ancKey = normalizeIdKey(anc);
      if (ancKey !== null && targetSet.has(ancKey)) return true;
    }
  }
  return false;
}

function boxCenter(box) {
  if (Array.isArray(box) && box.length >= 8) {
    return {
      cx: (box[0] + box[2] + box[4] + box[6]) / 4,
      cy: (box[1] + box[3] + box[5] + box[7]) / 4,
    };
  }
  if (!box || typeof box !== 'object') return null;
  if (Number.isFinite(box.x) && Number.isFinite(box.y) && Number.isFinite(box.width) && Number.isFinite(box.height)) {
    return { cx: box.x + box.width / 2, cy: box.y + box.height / 2 };
  }
  if (Number.isFinite(box.left) && Number.isFinite(box.top) && Number.isFinite(box.right) && Number.isFinite(box.bottom)) {
    return { cx: (box.left + box.right) / 2, cy: (box.top + box.bottom) / 2 };
  }
  return null;
}

export function computeCenterScrollDelta(box, viewport, { threshold = 24 } = {}) {
  const center = boxCenter(box);
  const { width, height } = resolveViewportDims(viewport);
  if (!center || width <= 0 || height <= 0) {
    return { dx: 0, dy: 0, needed: false };
  }

  let dx = Math.round(center.cx - width / 2);
  let dy = Math.round(center.cy - height / 2);

  if (viewport && typeof viewport === 'object') {
    if (Number.isFinite(viewport.scrollX) && Number.isFinite(viewport.scrollWidth)) {
      const minDx = -Math.max(0, Math.round(viewport.scrollX));
      const maxDx = Math.max(0, Math.round(viewport.scrollWidth - width - viewport.scrollX));
      dx = Math.min(maxDx, Math.max(minDx, dx));
    }
    if (Number.isFinite(viewport.scrollY) && Number.isFinite(viewport.scrollHeight)) {
      const minDy = -Math.max(0, Math.round(viewport.scrollY));
      const maxDy = Math.max(0, Math.round(viewport.scrollHeight - height - viewport.scrollY));
      dy = Math.min(maxDy, Math.max(minDy, dy));
    }
  }

  const needed = Math.abs(dx) >= threshold || Math.abs(dy) >= threshold;
  return { dx, dy, needed };
}

function unwrapHit(hit) {
  if (hit === null || hit === undefined) {
    return { hitId: null, ancestorIds: [], description: null, frameId: null };
  }
  if (typeof hit === 'object') {
    return {
      hitId: hit.hitId ?? hit.id ?? hit.elementId ?? hit.backendNodeId ?? null,
      ancestorIds: Array.isArray(hit.ancestorIds) ? hit.ancestorIds : [],
      description: hit.description ?? null,
      frameId: hit.frameId ?? null,
    };
  }
  return { hitId: hit, ancestorIds: [], description: null, frameId: null };
}

export function verifyPostHoverHit(beforeHit, afterHit, targetContext = {}) {
  const ctx = targetContext && typeof targetContext === 'object' ? targetContext : {};
  if (ctx.isConnected === false) {
    return {
      ok: false,
      code: 'BROWSER_ELEMENT_STALE',
      phase: 'post_hover',
      retryable: true,
      reason: 'detached_after_hover',
      suggestedAction: 'reread_page_and_relocate',
    };
  }
  if (ctx.dialogOpen === true) {
    return {
      ok: false,
      code: 'BROWSER_DIALOG_OPEN',
      phase: 'post_hover',
      retryable: false,
      reason: 'dialog_opened_on_hover',
      suggestedAction: 'handle_javascript_dialog',
    };
  }

  const before = unwrapHit(beforeHit);
  const after = unwrapHit(afterHit);

  if (after.hitId === null) {
    return {
      ok: false,
      code: 'BROWSER_ELEMENT_NOT_VISIBLE',
      phase: 'post_hover',
      retryable: true,
      reason: 'lost_hit_after_hover',
      suggestedAction: 'scroll_container_or_reread',
    };
  }

  if (ctx.frameId != null && after.frameId != null && after.frameId !== ctx.frameId) {
    return {
      ok: false,
      code: 'BROWSER_ELEMENT_COVERED',
      phase: 'post_hover',
      retryable: true,
      coveringElementId: after.hitId,
      coveringDescription: after.description,
      reason: 'hover_covered_cross_frame',
      suggestedAction: 'dismiss_covering_element_or_use_keyboard_focus_enter',
      changedFromBefore: normalizeIdKey(before.hitId) !== normalizeIdKey(after.hitId),
    };
  }

  const targetIds = ctx.targetIds ?? (ctx.targetId !== undefined ? [ctx.targetId] : (before.hitId !== null ? [before.hitId] : []));
  const allowed = isSameOrAllowedDescendant(targetIds, after.hitId, after.ancestorIds);

  if (!allowed) {
    return {
      ok: false,
      code: 'BROWSER_ELEMENT_COVERED',
      phase: 'post_hover',
      retryable: true,
      coveringElementId: after.hitId,
      coveringDescription: after.description,
      reason: 'hover_covered',
      suggestedAction: 'dismiss_covering_element_or_use_keyboard_focus_enter',
      changedFromBefore: normalizeIdKey(before.hitId) !== normalizeIdKey(after.hitId),
    };
  }

  return {
    ok: true,
    phase: 'post_hover',
    hitId: after.hitId,
    sameHit: normalizeIdKey(before.hitId) === normalizeIdKey(after.hitId),
  };
}

export function clampClipRect(clip, view) {
  if (!clip || typeof clip !== 'object') {
    throw new Error('INVALID_ARGUMENTS: clip must be an object with x, y, width, height');
  }
  const { width: viewW, height: viewH } = resolveViewportDims(view);
  if (viewW <= 0 || viewH <= 0) {
    throw new Error('INVALID_ARGUMENTS: viewport dimensions must be positive');
  }
  const rawX = Number(clip.x);
  const rawY = Number(clip.y);
  const rawW = Number(clip.width);
  const rawH = Number(clip.height);
  if (![rawX, rawY, rawW, rawH].every(Number.isFinite)) {
    throw new Error('INVALID_ARGUMENTS: clip coordinates must be finite numbers');
  }

  const x0 = Math.max(0, Math.min(viewW, rawX));
  const y0 = Math.max(0, Math.min(viewH, rawY));
  const x1 = Math.max(0, Math.min(viewW, rawX + rawW));
  const y1 = Math.max(0, Math.min(viewH, rawY + rawH));
  const width = Math.round(x1 - x0);
  const height = Math.round(y1 - y0);

  if (width < 4 || height < 4) {
    throw new Error('INVALID_ARGUMENTS: clamped clip area is smaller than 4x4 CSS pixels');
  }
  return { x: Math.round(x0), y: Math.round(y0), width, height };
}

export function quadBounds(quad) {
  if (!Array.isArray(quad) || quad.length < 8) return null;
  if (quadArea(quad) <= 0) return null;
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  if (!xs.every(Number.isFinite) || !ys.every(Number.isFinite)) return null;
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const width = maxX - minX, height = maxY - minY;
  if (width <= 0 || height <= 0) return null;
  return { minX, minY, maxX, maxY, width, height };
}

export function pointInQuadBounds(point, quad, pad = 1) {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
  const b = quadBounds(quad);
  if (!b) return false;
  return point.x >= b.minX - pad && point.x <= b.maxX + pad && point.y >= b.minY - pad && point.y <= b.maxY + pad;
}

export function quadsSubstantiallyOverlap(quadA, quadB, minRatio = 0.5) {
  const a = quadBounds(quadA);
  const b = quadBounds(quadB);
  if (!a || !b) return false;
  const iw = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
  const ih = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
  if (iw <= 0 || ih <= 0) return false;
  const inter = iw * ih;
  const minArea = Math.min(a.width * a.height, b.width * b.height);
  if (minArea <= 0) return false;
  return (inter / minArea) >= minRatio;
}

export function quadsUnionBounds(quads) {
  if (!Array.isArray(quads) || !quads.length) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let count = 0;
  for (const q of quads) {
    const b = quadBounds(q);
    if (!b) continue;
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
    count++;
  }
  if (!count) return null;
  const width = maxX - minX;
  const height = maxY - minY;
  if (!(width > 0) || !(height > 0)) return null;
  return { minX, minY, maxX, maxY, width, height, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
}

// Same-frame horizontal row alignment check (#136 P1-2): verifies that two
// candidate cells occupy the same visual horizontal band rather than a
// vertically stacked column (e.g. flex-direction: column).
export function areVerticalIntervalsSameRow(boxA, boxB) {
  if (!boxA || !boxB) return false;
  const t1 = Number(boxA.minY ?? boxA.top);
  const b1 = Number(boxA.maxY ?? boxA.bottom);
  const t2 = Number(boxB.minY ?? boxB.top);
  const b2 = Number(boxB.maxY ?? boxB.bottom);
  if (![t1, b1, t2, b2].every(Number.isFinite)) return false;
  const h1 = b1 - t1;
  const h2 = b2 - t2;
  if (!(h1 > 0) || !(h2 > 0)) return false;
  const overlapY = Math.min(b1, b2) - Math.max(t1, t2);
  const minH = Math.min(h1, h2);
  const maxH = Math.max(h1, h2);
  const cy1 = (t1 + b1) / 2;
  const cy2 = (t2 + b2) / 2;
  return overlapY >= minH * 0.3 && Math.abs(cy1 - cy2) <= maxH * 0.65;
}

// Pure read-only candidate filtering for interactive declarative targets (#136):
// - Strictly distinguishes unprobed entries (status === 'unprobed') from proven
//   offscreen entries (status === 'offscreen') and surfaces unprobedIndices so
//   callers never index into partially-deduplicated candidate arrays.
// - NEVER bypasses a modal/dialog, global backdrop, or non-duplicate covering
//   element (such as a Loading div covering the first/last item): if any
//   candidate is modal-blocked OR all probed candidates are non-duplicate
//   covered with zero hits, returns every candidate untouched so the click
//   fails closed with BROWSER_ELEMENT_COVERED.
// - Drops ONLY proven mirror duplicates covered by another matching candidate
//   (coveredByDuplicate === true) and zero-area hidden clones (status === 'hidden'),
//   uniformly across one/first/last/nth/all while preserving page order.
export function filterCoveredCandidateEntries(entries, { mode = 'one' } = {}) {
  void mode;
  const list = Array.isArray(entries) ? entries : [];
  const allIndices = list.map((entry, pos) => (Number.isInteger(entry?.index) ? entry.index : pos));
  const unprobedIndices = [];
  for (let i = 0; i < list.length; i++) {
    if (list[i]?.status === 'unprobed') {
      unprobedIndices.push(Number.isInteger(list[i]?.index) ? list[i].index : i);
    }
  }
  const hasUnprobed = unprobedIndices.length > 0;
  if (list.length <= 1) {
    return {
      keptIndices: allIndices,
      skippedDuplicateIndices: [],
      skippedCoveredIndices: [],
      unprobedIndices,
      hasUnprobed,
      modalBlocked: list.some(e => e?.coveredByModal === true),
      allCovered: list.length === 1 && list[0]?.status === 'covered' && list[0]?.coveredByDuplicate !== true,
    };
  }
  const hitCount = list.filter(e => e?.status === 'hit').length;
  const hasCoveredByDuplicate = list.some(e => e?.coveredByDuplicate === true);
  const hasNonDuplicateCovered = list.some(e => e?.status === 'covered' && e?.coveredByDuplicate !== true);
  const modalBlocked = list.some(e => e?.coveredByModal === true);
  if (hitCount === 0 && !hasCoveredByDuplicate && (hasNonDuplicateCovered || !list.some(e => e?.status === 'offscreen'))) {
    return {
      keptIndices: allIndices,
      skippedDuplicateIndices: [],
      skippedCoveredIndices: [],
      unprobedIndices,
      hasUnprobed,
      modalBlocked,
      allCovered: hasNonDuplicateCovered,
    };
  }
  if (modalBlocked) {
    return {
      keptIndices: allIndices,
      skippedDuplicateIndices: [],
      skippedCoveredIndices: [],
      unprobedIndices,
      hasUnprobed,
      modalBlocked: true,
      allCovered: false,
    };
  }

  const skippedDuplicateIndices = [];
  const keptIndices = [];
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    const idx = Number.isInteger(entry?.index) ? entry.index : i;
    if (entry?.coveredByDuplicate === true || entry?.status === 'hidden') {
      skippedDuplicateIndices.push(idx);
      continue;
    }
    keptIndices.push(idx);
  }
  if (!keptIndices.length) {
    return {
      keptIndices: allIndices,
      skippedDuplicateIndices: [],
      skippedCoveredIndices: [],
      unprobedIndices,
      hasUnprobed,
      modalBlocked: false,
      allCovered: false,
    };
  }

  return {
    keptIndices,
    skippedDuplicateIndices,
    skippedCoveredIndices: [],
    unprobedIndices,
    hasUnprobed,
    modalBlocked: false,
    allCovered: false,
  };
}

// M4: Edge margin from point (x, y) to the nearest border of a CSS bounding box.
export function computeEdgeMarginPx(point, box) {
  if (!point || !box) return null;
  const px = Number(point.x), py = Number(point.y);
  const left = Number(box.left ?? box.x);
  const top = Number(box.top ?? box.y);
  const right = Number.isFinite(Number(box.right)) ? Number(box.right) : (left + Number(box.width));
  const bottom = Number.isFinite(Number(box.bottom)) ? Number(box.bottom) : (top + Number(box.height));
  if (![px, py, left, top, right, bottom].every(Number.isFinite)) return null;
  const margin = Math.min(px - left, right - px, py - top, bottom - py);
  return Math.round(margin * 10) / 10;
}

// M4: Compass direction from reference point (px, py) to target center (cx, cy).
export function directionBetweenPoints(px, py, cx, cy, distPx = null) {
  if (distPx !== null && distPx <= 0.5) return 'overlap';
  const dx = cx - px;
  const dy = cy - py;
  if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return 'overlap';
  const deg = (Math.atan2(dy, dx) * 180) / Math.PI;
  if (deg >= -22.5 && deg < 22.5) return 'E';
  if (deg >= 22.5 && deg < 67.5) return 'SE';
  if (deg >= 67.5 && deg < 112.5) return 'S';
  if (deg >= 112.5 && deg < 157.5) return 'SW';
  if (deg >= 157.5 || deg < -157.5) return 'W';
  if (deg >= -157.5 && deg < -112.5) return 'NW';
  if (deg >= -112.5 && deg < -67.5) return 'N';
  return 'NE';
}

// M4: Pre-dispatch coordinate ambiguity check for micro-targets (min(w, h) <= 22px, edgeMarginPx < 3)
// with a distinct interactive neighbor within 8px. NEVER silently redirects the click.
export function evaluateMicroTargetAmbiguity({
  hitBox,
  point,
  nearby = [],
  maxDimPx = 22,
  minEdgeMarginPx = 3,
  neighborRadiusPx = 8,
} = {}) {
  if (!hitBox || !point) return { ambiguous: false, edgeMarginPx: null, closeNeighbors: [] };
  const w = Number(hitBox.width ?? ((hitBox.right ?? 0) - (hitBox.left ?? 0)));
  const h = Number(hitBox.height ?? ((hitBox.bottom ?? 0) - (hitBox.top ?? 0)));
  const edgeMarginPx = computeEdgeMarginPx(point, hitBox);
  if (!Number.isFinite(w) || !Number.isFinite(h) || edgeMarginPx === null) {
    return { ambiguous: false, edgeMarginPx, closeNeighbors: [] };
  }
  const isMicroTarget = Math.min(w, h) <= maxDimPx;
  const closeNeighbors = (Array.isArray(nearby) ? nearby : []).filter(
    item => item && Number.isFinite(Number(item.distPx)) && Number(item.distPx) <= neighborRadiusPx,
  );
  const ambiguous = Boolean(isMicroTarget && edgeMarginPx < minEdgeMarginPx && closeNeighbors.length > 0);
  const hasIrreversibleNeighbor = closeNeighbors.some(n => n.irreversibleHint === true);
  return {
    ambiguous,
    isMicroTarget,
    edgeMarginPx,
    closeNeighbors,
    hasIrreversibleNeighbor,
  };
}
