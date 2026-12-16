// Iteration 6 W13 verification suite — Locator Cache Semantic Equivalence & M1 Taint Barrier:
// 1. Desktop [new=4, old=3] cold -> single -> warm semantic equivalence (one / first / explicit)
// 2. Browser [Green, Blue] cold -> single -> warm semantic equivalence (one / first / explicit)
// 3. Unreadable geometry & incomplete probe fail-closed eviction (single & multi-candidate)
// 4. Authoritative post-hit verifyMatchedAnchor(anchor, hit, lane) across all 5 anchor strategies
// 5. verifyOrEvict direct anchorMatches / hit / stateMismatch eviction semantics
// 6. M1 Taint Barrier (taintedCrossOrigin / axDivergenceActive / destinationSpoofActive)
// 7. Zero-import ESM & bloat-veto structural check
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  BROWSER_CACHEABLE_STRATEGIES,
  DESKTOP_CACHEABLE_STRATEGIES,
  LOCATOR_CACHE_DEFAULTS,
  LiveLocatorCache,
  buildLocatorCacheKey,
  createLiveLocatorCache,
  isDynamicAnchorId,
  isDynamicCssClass,
  isSensitiveOrClassATarget,
  normalizeBrowserPathPattern,
  normalizeBrowserScope,
  normalizeDesktopAppKey,
  normalizeTargetSpec,
  validateCacheableAnchor,
  verifyMatchedAnchor,
} from '../mcp/locator-cache.mjs';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// ============================================================================
// 1. Desktop [new=4, old=3] R15 P0 Semantic Equivalence (Unnarrowed Probe)
// ============================================================================

test('Desktop [new=4, old=3]: unnarrowed probe + verifyMatchedAnchor preserves exact cold === warm target semantics across one/first/explicit', () => {
  const makeHit = (n, automationId) => ({
    id: `uia:rt:42-12264102-${n}`,
    name: 'Sample',
    controlType: 'Button',
    automationId,
    isEnabled: true,
    isOffscreen: false,
    bounds: { x: 100, y: 40 * n, width: 120, height: 32 },
  });
  const newer = makeHit(4, 'newerButton');
  const prev = makeHit(3, 'previousButton');

  // Models the R15 P0 contract: cached anchor NEVER mutates/narrows spec before probing!
  function runDesktopStep(cache, target, liveHits) {
    const keyInput = { lane: 'desktop', processName: 'SampleApp.exe', target };
    const seenSpecs = [];
    const probeUnnarrowed = (spec) => {
      seenSpecs.push({ ...spec });
      const matches = liveHits.filter((h) => {
        if (spec.controlType && h.controlType.toLowerCase() !== spec.controlType.toLowerCase()) return false;
        if (spec.name && h.name !== spec.name) return false;
        if (spec.automationId && h.automationId !== spec.automationId) return false;
        return true;
      });
      return { matches, incomplete: false };
    };

    const cached = cache.lookup(keyInput);
    let outcome = null;
    let cachedHitUsed = false;
    let verifyVerdict = null;

    if (cached.hit && cached.anchor) {
      // STRICT CONTRACT: pass caller's ORIGINAL unnarrowed `target`, NEVER inject cached.anchor!
      const probeOut = probeUnnarrowed(target);
      const probeHit = !probeOut.incomplete && probeOut.matches.length === 1 ? probeOut.matches[0] : null;
      const anchorMatches = Boolean(probeHit && verifyMatchedAnchor(cached.anchor, probeHit, 'desktop'));
      verifyVerdict = cache.verifyOrEvict(keyInput, {
        count: probeOut.matches.length,
        incomplete: probeOut.incomplete,
        visible: Boolean(probeHit && probeHit.isOffscreen !== true && probeHit.offscreen !== true),
        offscreen: probeHit?.isOffscreen === true,
        anchorMatches,
        hit: probeHit,
      });
      if (probeOut.matches.length > 0 || probeOut.incomplete) outcome = probeOut;
      if (verifyVerdict.verified) cachedHitUsed = true;
    }

    if (!outcome) outcome = probeUnnarrowed(target);

    // Assert NO probe ever narrowed the caller's target with an extra automationId
    for (const s of seenSpecs) {
      assert.equal(s.automationId, target.automationId, 'cache probe must NEVER inject automationId into caller spec');
    }

    const mode = target.match ?? 'one';
    if (outcome.matches.length === 0) return { ok: false, stop: 'notFound', clickedId: null, cachedHitUsed, verifyVerdict };
    if (mode === 'one' && outcome.matches.length > 1) {
      return { ok: false, stop: 'ambiguous', clickedId: null, cachedHitUsed, verifyVerdict };
    }
    const chosen = outcome.matches[0];
    if (outcome.matches.length === 1 && !outcome.incomplete) {
      cache.recordConfirmedHit(keyInput, {
        anchor: { strategy: 'automationId', automationId: chosen.automationId, controlType: chosen.controlType },
        matchCount: 1,
        confirmed: true,
      });
    }
    return { ok: true, stop: null, clickedId: chosen.id, cachedHitUsed, verifyVerdict };
  }

  for (const mode of ['one', 'first', 'explicit']) {
    const cache = createLiveLocatorCache();
    const target = {
      name: 'Sample',
      controlType: 'Button',
      exact: true,
      ...(mode === 'explicit' ? { automationId: 'previousButton' } : { match: mode }),
    };

    const coldPair = runDesktopStep(cache, target, [newer, prev]);
    const single = runDesktopStep(cache, target, [prev]);
    const warmPair = runDesktopStep(cache, target, [newer, prev]);

    // Single [old=3] always succeeds and warms cache with automationId='previousButton'
    assert.equal(single.ok, true, `${mode} single must click old=3`);
    assert.equal(single.clickedId, prev.id, `${mode} single must click old=3`);

    if (mode === 'one') {
      // Cold and warm must BOTH stop ambiguous with ZERO clicks!
      assert.equal(coldPair.ok, false);
      assert.equal(coldPair.stop, 'ambiguous');
      assert.equal(coldPair.clickedId, null);
      assert.equal(warmPair.ok, false, 'warm one on [new=4, old=3] must stop ambiguous, NEVER click old=3');
      assert.equal(warmPair.stop, 'ambiguous');
      assert.equal(warmPair.clickedId, null);
      assert.equal(warmPair.cachedHitUsed, false);
      assert.equal(warmPair.verifyVerdict?.evicted, true);
      assert.equal(warmPair.verifyVerdict?.reason, 'count_mismatch');
      assert.equal(warmPair.verifyVerdict?.fallbackAction, 'find');
    } else if (mode === 'first') {
      // Cold and warm must BOTH pick new=4 (index 0), NEVER skip to old=3!
      assert.equal(coldPair.ok, true);
      assert.equal(coldPair.clickedId, newer.id);
      assert.equal(warmPair.ok, true);
      assert.equal(warmPair.clickedId, newer.id, 'warm first on [new=4, old=3] must click new=4, NOT old=3');
      assert.equal(warmPair.cachedHitUsed, false);
      assert.equal(warmPair.verifyVerdict?.evicted, true);
    } else {
      // Explicit automationId='previousButton' uniquely matches old=3 in cold, single, and warm!
      assert.equal(coldPair.ok, true);
      assert.equal(coldPair.clickedId, prev.id);
      assert.equal(warmPair.ok, true);
      assert.equal(warmPair.clickedId, prev.id);
      assert.equal(warmPair.cachedHitUsed, true, 'explicit control must enjoy verified warm cache hit');
      assert.equal(warmPair.verifyVerdict?.verified, true);
      assert.equal(warmPair.verifyVerdict?.evicted, false);
    }
  }

  // Bonus: Single swapped target [new=4] after caching [old=3] under unnarrowed { name:'Sample', controlType:'Button', match:'one' }
  const swapCache = createLiveLocatorCache();
  const oneTarget = { name: 'Sample', controlType: 'Button', exact: true, match: 'one' };
  const seed = runDesktopStep(swapCache, oneTarget, [prev]);
  assert.equal(seed.ok, true);
  assert.equal(seed.clickedId, prev.id);

  // Now old=3 vanishes and only new=4 remains -> count===1, but anchor automationId mismatches -> evict with stateMismatch:true!
  const keyInput = { lane: 'desktop', processName: 'SampleApp.exe', target: oneTarget };
  const swapCheck = swapCache.verifyOrEvict(keyInput, { count: 1, visible: true, hit: newer });
  assert.equal(swapCheck.ok, false);
  assert.equal(swapCheck.verified, false);
  assert.equal(swapCheck.evicted, true);
  assert.equal(swapCheck.stateMismatch, true);
  assert.equal(swapCheck.reason, 'state_mismatch');
  assert.equal(swapCache.lookup(keyInput).hit, false);
});

// ============================================================================
// 2. Browser [Green, Blue] R15 P0 Semantic Equivalence (Unnarrowed Probe)
// ============================================================================

test('Browser [Green, Blue]: unnarrowed probe + verifyMatchedAnchor preserves exact cold === warm target semantics across one/first/explicit', () => {
  const green = {
    id: 't1:11',
    role: 'button',
    name: 'Green',
    hidden: false,
    offscreen: false,
    bounds: { x: 20, y: 20, width: 90, height: 32 },
  };
  const blue = {
    id: 't1:10',
    role: 'button',
    name: 'Blue',
    hidden: false,
    offscreen: false,
    bounds: { x: 120, y: 20, width: 90, height: 32 },
  };

  function runBrowserStep(cache, locator, liveNodes, { geometryError = null } = {}) {
    const keyInput = { lane: 'browser', url: 'https://app.example.test/palette', target: locator };
    const seenLocators = [];
    const locateUnnarrowed = (loc) => {
      seenLocators.push({ ...loc });
      const matches = liveNodes.filter((n) => {
        if (loc.controlType && n.role !== loc.controlType) return false;
        if (loc.role && n.role !== loc.role) return false;
        if (loc.text && (n.ariaLabel ?? n.name ?? n.text) !== loc.text) return false;
        return true;
      });
      if (geometryError && matches.length > 1) {
        return { ok: false, error: geometryError, incomplete: true, count: matches.length, matches: [] };
      }
      return { ok: true, count: matches.length, matches };
    };

    const cached = cache.lookup(keyInput);
    let found = null;
    let cachedHitUsed = false;
    let verifyVerdict = null;

    if (cached.hit && cached.anchor) {
      // STRICT CONTRACT: NEVER add aria name/role/testId/id to caller's locator!
      const probeRes = locateUnnarrowed(locator);
      const probeMatch = probeRes.ok && probeRes.count === 1 ? probeRes.matches[0] : null;
      const anchorMatches = Boolean(probeMatch && verifyMatchedAnchor(cached.anchor, probeMatch, 'browser'));
      verifyVerdict = cache.verifyOrEvict(keyInput, {
        ok: probeRes.ok,
        error: probeRes.error,
        incomplete: probeRes.incomplete === true,
        count: probeRes.count,
        visible: Boolean(probeMatch && probeMatch.hidden !== true && probeMatch.offscreen !== true),
        offscreen: probeMatch?.offscreen === true,
        hidden: probeMatch?.hidden === true,
        anchorMatches,
        hit: probeMatch,
      });
      found = probeRes;
      if (verifyVerdict.verified) cachedHitUsed = true;
    }

    if (!found) found = locateUnnarrowed(locator);

    for (const loc of seenLocators) {
      assert.equal(loc.text, locator.text, 'browser cache probe must NEVER inject aria text into caller locator');
      assert.equal(loc.role, locator.role, 'browser cache probe must NEVER inject aria role into caller locator');
      assert.equal(loc.testId, locator.testId, 'browser cache probe must NEVER inject testId into caller locator');
      assert.equal(loc.id, locator.id, 'browser cache probe must NEVER inject DOM id into caller locator');
    }

    if (!found.ok) return { ok: false, stop: found.error, clickedId: null, cachedHitUsed, verifyVerdict };
    if (found.count === 0) return { ok: false, stop: 'notFound', clickedId: null, cachedHitUsed, verifyVerdict };
    const mode = locator.match ?? 'one';
    if (mode === 'one' && found.count > 1) {
      return { ok: false, stop: 'ambiguous', clickedId: null, cachedHitUsed, verifyVerdict };
    }
    const chosen = found.matches[0];
    if (found.count === 1) {
      cache.recordConfirmedHit(keyInput, {
        anchor: { strategy: 'aria', role: chosen.role, name: chosen.name, exact: true },
        matchCount: 1,
        confirmed: true,
      });
    }
    return { ok: true, stop: null, clickedId: chosen.id, cachedHitUsed, verifyVerdict };
  }

  for (const mode of ['one', 'first', 'explicit']) {
    const cache = createLiveLocatorCache();
    const locator = { controlType: 'button', ...(mode === 'explicit' ? { text: 'Blue' } : { match: mode }) };

    const cold = runBrowserStep(cache, locator, [green, blue]);
    const single = runBrowserStep(cache, locator, [blue]);
    const warm = runBrowserStep(cache, locator, [green, blue]);

    assert.equal(single.ok, true);
    assert.equal(single.clickedId, blue.id);

    if (mode === 'one') {
      assert.equal(cold.ok, false);
      assert.equal(cold.stop, 'ambiguous');
      assert.equal(warm.ok, false, 'warm one on [Green, Blue] must stop ambiguous, NEVER click Blue');
      assert.equal(warm.stop, 'ambiguous');
      assert.equal(warm.clickedId, null);
      assert.equal(warm.cachedHitUsed, false);
      assert.equal(warm.verifyVerdict?.evicted, true);
      assert.equal(warm.verifyVerdict?.fallbackAction, 'locate');
    } else if (mode === 'first') {
      assert.equal(cold.ok, true);
      assert.equal(cold.clickedId, green.id);
      assert.equal(warm.ok, true);
      assert.equal(warm.clickedId, green.id, 'warm first on [Green, Blue] must click Green, NOT Blue');
      assert.equal(warm.cachedHitUsed, false);
      assert.equal(warm.verifyVerdict?.evicted, true);
    } else {
      assert.equal(cold.ok, true);
      assert.equal(cold.clickedId, blue.id);
      assert.equal(warm.ok, true);
      assert.equal(warm.clickedId, blue.id);
      assert.equal(warm.cachedHitUsed, true);
      assert.equal(warm.verifyVerdict?.verified, true);
    }
  }

  // Multi-candidate unreadable geometry (BROWSER_LOCATE_PROBE_INCOMPLETE):
  // Warm cache MUST NOT mask geometry probe failure on [Green, Blue] by narrowing to Blue!
  for (const mode of ['one', 'first']) {
    const cache = createLiveLocatorCache();
    const locator = { controlType: 'button', match: mode };
    assert.equal(runBrowserStep(cache, locator, [blue]).ok, true);
    const warmIncomplete = runBrowserStep(cache, locator, [green, blue], {
      geometryError: 'BROWSER_LOCATE_PROBE_INCOMPLETE',
    });
    assert.equal(warmIncomplete.ok, false, `warm ${mode} must fail closed on BROWSER_LOCATE_PROBE_INCOMPLETE`);
    assert.equal(warmIncomplete.stop, 'BROWSER_LOCATE_PROBE_INCOMPLETE');
    assert.equal(warmIncomplete.clickedId, null);
    assert.equal(warmIncomplete.cachedHitUsed, false);
    assert.equal(warmIncomplete.verifyVerdict?.evicted, true);
  }

  // Single swapped button [Green] after caching [Blue] -> count===1 but ARIA name disagrees -> instant stateMismatch eviction!
  const swapCache = createLiveLocatorCache();
  const locOne = { controlType: 'button', match: 'one' };
  const keyInput = { lane: 'browser', url: 'https://app.example.test/palette', target: locOne };
  assert.equal(runBrowserStep(swapCache, locOne, [blue]).ok, true);
  const swapVerdict = swapCache.verifyOrEvict(keyInput, { count: 1, visible: true, hit: green });
  assert.equal(swapVerdict.ok, false);
  assert.equal(swapVerdict.evicted, true);
  assert.equal(swapVerdict.stateMismatch, true);
  assert.equal(swapVerdict.reason, 'state_mismatch');
  assert.equal(swapCache.lookup(keyInput).hit, false);
});

// ============================================================================
// 3. Unreadable Geometry & Unverified Visibility Fail-Closed
// ============================================================================

test('verifyOrEvict and recordConfirmedHit fail closed on unreadable geometry, incomplete probes, and unverified visibility', () => {
  const cache = createLiveLocatorCache();
  const key = {
    lane: 'browser',
    url: 'https://shop.example.com/cart',
    target: { role: 'button', name: 'Apply Coupon' },
  };
  const validHit = {
    id: 't1:22',
    role: 'button',
    name: 'Apply Coupon',
    hidden: false,
    offscreen: false,
    bounds: { x: 12, y: 24, width: 110, height: 34 },
  };

  const seed = () => {
    const r = cache.recordConfirmedHit({
      ...key,
      anchor: { strategy: 'aria', role: 'button', name: 'Apply Coupon', exact: true },
      matchCount: 1,
      confirmed: true,
    });
    assert.equal(r.cached, true);
  };

  // Positive controls: valid bounds, valid left/top/right/bottom rect, valid CDP quads
  seed();
  assert.equal(cache.verifyOrEvict(key, { count: 1, visible: true, hit: validHit }).verified, true);
  assert.equal(
    cache.verifyOrEvict(key, {
      count: 1,
      visible: true,
      rect: { left: 10, top: 20, right: 120, bottom: 54 },
      quads: [[10, 20, 120, 20, 120, 54, 10, 54]],
      hit: { role: 'button', name: 'Apply Coupon' },
    }).verified,
    true,
  );

  // Fail-closed unreadable geometry & visibility cases — EVERY ONE must evict immediately!
  const failCases = [
    { label: 'visible omitted (undefined)', probe: { count: 1, hit: validHit }, expectReason: 'not_visible' },
    { label: 'visible: false', probe: { count: 1, visible: false, hit: validHit }, expectReason: 'not_visible' },
    { label: 'hit.offscreen: true', probe: { count: 1, visible: true, hit: { ...validHit, offscreen: true } }, expectReason: 'not_visible' },
    { label: 'hit.isOffscreen: true', probe: { count: 1, visible: true, hit: { ...validHit, isOffscreen: true } }, expectReason: 'not_visible' },
    { label: 'hit.hidden: true', probe: { count: 1, visible: true, hit: { ...validHit, hidden: true } }, expectReason: 'not_visible' },
    { label: 'geometryReadable: false', probe: { count: 1, visible: true, geometryReadable: false, hit: validHit }, expectReason: 'unreadable_geometry' },
    { label: 'geometryVerified: false', probe: { count: 1, visible: true, geometryVerified: false, hit: validHit }, expectReason: 'unreadable_geometry' },
    { label: 'unreadableGeometry: true', probe: { count: 1, visible: true, unreadableGeometry: true, hit: validHit }, expectReason: 'unreadable_geometry' },
    { label: 'geometryUnknown: true', probe: { count: 1, visible: true, geometryUnknown: true, hit: validHit }, expectReason: 'unreadable_geometry' },
    { label: 'boundsReadable: false', probe: { count: 1, visible: true, boundsReadable: false, hit: validHit }, expectReason: 'unreadable_geometry' },
    { label: 'quadReadable: false', probe: { count: 1, visible: true, quadReadable: false, hit: validHit }, expectReason: 'unreadable_geometry' },
    { label: 'bounds: null', probe: { count: 1, visible: true, bounds: null }, expectReason: 'unreadable_geometry' },
    { label: 'geometry: null', probe: { count: 1, visible: true, geometry: null }, expectReason: 'unreadable_geometry' },
    { label: 'bounds empty object {}', probe: { count: 1, visible: true, bounds: {} }, expectReason: 'unreadable_geometry' },
    { label: 'zero-size bounds {width:0,height:0}', probe: { count: 1, visible: true, bounds: { x: 10, y: 10, width: 0, height: 0 } }, expectReason: 'unreadable_geometry' },
    { label: 'NaN bounds', probe: { count: 1, visible: true, bounds: { x: 10, y: 10, width: Number.NaN, height: 20 } }, expectReason: 'unreadable_geometry' },
    { label: 'inverted rect (right === left)', probe: { count: 1, visible: true, rect: { left: 50, top: 10, right: 50, bottom: 40 } }, expectReason: 'unreadable_geometry' },
    { label: 'empty quads []', probe: { count: 1, visible: true, quads: [] }, expectReason: 'unreadable_geometry' },
    { label: 'degenerate zero-area quad', probe: { count: 1, visible: true, quads: [[10, 10, 10, 10, 10, 10, 10, 10]] }, expectReason: 'unreadable_geometry' },
    { label: 'hit.bounds: null', probe: { count: 1, visible: true, hit: { ...validHit, bounds: null } }, expectReason: 'unreadable_geometry' },
    { label: 'hit.geometry.readable: false', probe: { count: 1, visible: true, hit: { ...validHit, geometry: { readable: false, width: 100, height: 30 } } }, expectReason: 'unreadable_geometry' },
    { label: 'incomplete: true', probe: { count: 1, visible: true, incomplete: true, hit: validHit }, expectReason: 'probe_incomplete' },
    { label: 'probeIncomplete: true', probe: { count: 1, visible: true, probeIncomplete: true, hit: validHit }, expectReason: 'probe_incomplete' },
  ];

  for (const tc of failCases) {
    seed();
    const res = cache.verifyOrEvict(key, tc.probe);
    assert.equal(res.ok, false, `${tc.label}: must fail closed`);
    assert.equal(res.verified, false, `${tc.label}: must not verify`);
    assert.equal(res.evicted, true, `${tc.label}: must immediately evict cached entry`);
    assert.equal(res.fallback, true, `${tc.label}: must request fallback`);
    assert.equal(res.reason, tc.expectReason, `${tc.label}: unexpected reason`);
    assert.equal(cache.lookup(key).hit, false, `${tc.label}: entry must be gone after eviction`);
  }

  // recordConfirmedHit also refuses hits with unreadable geometry or incomplete probes
  for (const badWrite of [
    { geometryReadable: false },
    { bounds: null },
    { incomplete: true },
    { hit: { ...validHit, bounds: { width: 0, height: 0 } } },
    { hit: { ...validHit, offscreen: true } },
  ]) {
    const r = cache.recordConfirmedHit({
      ...key,
      anchor: { strategy: 'aria', role: 'button', name: 'Apply Coupon', exact: true },
      matchCount: 1,
      confirmed: true,
      ...badWrite,
    });
    assert.equal(r.cached, false, `recordConfirmedHit must refuse ${JSON.stringify(badWrite)}`);
    assert.equal(r.reason, 'unverified_or_mismatched');
  }
});

// ============================================================================
// 4. verifyMatchedAnchor(anchor, hit, lane) Across ALL 5 Anchor Strategies
// ============================================================================

test('verifyMatchedAnchor enforces strict post-hit verification across all 5 desktop & browser anchor strategies', () => {
  // --- Strategy 1: Desktop automationId ---
  const aidAnchor = { strategy: 'automationId', automationId: 'num5Button', controlType: 'Button' };
  assert.equal(verifyMatchedAnchor(aidAnchor, { automationId: 'num5Button', controlType: 'Button', name: 'Five' }, 'desktop'), true);
  assert.equal(verifyMatchedAnchor(aidAnchor, { automationId: 'num5Button', controlType: 'button' }, 'desktop'), true);
  assert.equal(verifyMatchedAnchor(aidAnchor, { automationId: 'num5Button' }, 'desktop'), true);
  assert.equal(verifyMatchedAnchor(aidAnchor, { automationId: 'num5Button', controlType: 'Button' }), true); // inferred lane
  assert.equal(verifyMatchedAnchor(aidAnchor, { automationId: 'num6Button', controlType: 'Button' }, 'desktop'), false);
  assert.equal(verifyMatchedAnchor(aidAnchor, { automationId: 'NUM5BUTTON', controlType: 'Button' }, 'desktop'), false);
  assert.equal(verifyMatchedAnchor(aidAnchor, { automationId: 'num5Button', controlType: 'Edit' }, 'desktop'), false);
  assert.equal(verifyMatchedAnchor(aidAnchor, { controlType: 'Button', name: 'Five' }, 'desktop'), false);
  assert.equal(verifyMatchedAnchor(aidAnchor, { automationId: 'num5Button' }, 'browser'), false); // cross-lane blocked
  assert.equal(verifyMatchedAnchor({ strategy: 'automationId', automationId: 'uia:rt:42-1' }, { automationId: 'uia:rt:42-1' }, 'desktop'), false);

  // --- Strategy 2: Desktop controlType_name ---
  const ctNameAnchor = { strategy: 'controlType_name', controlType: 'Button', name: 'Find Next', exact: true };
  assert.equal(verifyMatchedAnchor(ctNameAnchor, { controlType: 'Button', name: 'Find Next' }, 'desktop'), true);
  assert.equal(verifyMatchedAnchor(ctNameAnchor, { controlType: 'button', name: 'Find   Next' }, 'desktop'), true);
  assert.equal(verifyMatchedAnchor(ctNameAnchor, { controlType: 'Button', name: 'Find Next' }), true);
  assert.equal(verifyMatchedAnchor(ctNameAnchor, { controlType: 'Button', name: 'Find Previous' }, 'desktop'), false);
  assert.equal(verifyMatchedAnchor(ctNameAnchor, { controlType: 'Button', name: 'Find Next Match' }, 'desktop'), false);
  assert.equal(verifyMatchedAnchor(ctNameAnchor, { controlType: 'Button', name: 'find next' }, 'desktop'), false);
  assert.equal(verifyMatchedAnchor(ctNameAnchor, { controlType: 'MenuItem', name: 'Find Next' }, 'desktop'), false);
  assert.equal(verifyMatchedAnchor(ctNameAnchor, { controlType: 'Button', name: 'Find Next' }, 'browser'), false);

  // --- Strategy 3: Browser aria ---
  const ariaAnchor = { strategy: 'aria', role: 'button', name: 'Blue', exact: true, expr: 'aria/Blue[role="button"]' };
  assert.equal(verifyMatchedAnchor(ariaAnchor, { role: 'button', ariaLabel: 'Blue', name: 'Other' }, 'browser'), true);
  assert.equal(verifyMatchedAnchor(ariaAnchor, { role: 'button', name: 'Blue' }, 'browser'), true);
  assert.equal(verifyMatchedAnchor(ariaAnchor, { role: 'button', text: 'Blue' }, 'browser'), true);
  assert.equal(verifyMatchedAnchor(ariaAnchor, { role: 'BUTTON', ariaLabel: '', name: 'Blue' }, 'browser'), true);
  assert.equal(verifyMatchedAnchor(ariaAnchor, { role: 'button', name: 'Blue' }), true);
  // Strict label precedence: non-empty ariaLabel MUST NOT fall through to name/text!
  assert.equal(verifyMatchedAnchor(ariaAnchor, { role: 'button', ariaLabel: 'Green', name: 'Blue', text: 'Blue' }, 'browser'), false);
  assert.equal(verifyMatchedAnchor(ariaAnchor, { role: 'button', name: 'Green', text: 'Blue' }, 'browser'), false);
  assert.equal(verifyMatchedAnchor(ariaAnchor, { role: 'link', name: 'Blue' }, 'browser'), false);
  assert.equal(verifyMatchedAnchor(ariaAnchor, { role: 'button', name: 'blue' }, 'browser'), false);
  assert.equal(verifyMatchedAnchor(ariaAnchor, { role: 'button', name: 'Blue' }, 'desktop'), false);

  // --- Strategy 4: Browser testAttr ---
  const testIdAnchor = { strategy: 'testAttr', attr: 'data-testid', value: 'order-track-btn', expr: '[data-testid="order-track-btn"]' };
  assert.equal(verifyMatchedAnchor(testIdAnchor, { testId: 'order-track-btn' }, 'browser'), true);
  assert.equal(verifyMatchedAnchor(testIdAnchor, { testAttrValue: 'order-track-btn' }, 'browser'), true);
  assert.equal(verifyMatchedAnchor(testIdAnchor, { 'data-testid': 'order-track-btn' }, 'browser'), true);
  assert.equal(verifyMatchedAnchor(testIdAnchor, { attributes: { 'data-testid': 'order-track-btn' } }, 'browser'), true);
  assert.equal(verifyMatchedAnchor(testIdAnchor, { testAttr: { attr: 'data-testid', value: 'order-track-btn' } }, 'browser'), true);
  assert.equal(verifyMatchedAnchor({ strategy: 'testAttr', expr: '[data-cy="filter-btn"]' }, { attributes: { 'data-cy': 'filter-btn' } }, 'browser'), true);
  assert.equal(verifyMatchedAnchor({ strategy: 'testAttr', attr: 'data-test', value: 'search-box' }, { testId: 'search-box' }, 'browser'), true);
  assert.equal(verifyMatchedAnchor({ strategy: 'testAttr', attr: 'data-qa', value: 'nav-home' }, { testAttrValue: 'nav-home' }, 'browser'), true);
  assert.equal(verifyMatchedAnchor(testIdAnchor, { testId: 'other-btn' }, 'browser'), false);
  assert.equal(verifyMatchedAnchor(testIdAnchor, { testAttrValue: 'other-btn' }, 'browser'), false);
  // Explicit conflicting attribute name fails closed
  assert.equal(verifyMatchedAnchor({ strategy: 'testAttr', attr: 'data-cy', value: 'order-track-btn' }, { 'data-testid': 'order-track-btn' }, 'browser'), false);
  assert.equal(verifyMatchedAnchor({ strategy: 'testAttr', attr: 'data-cy', value: 'order-track-btn' }, { testAttr: { attr: 'data-testid', value: 'order-track-btn' } }, 'browser'), false);
  assert.equal(verifyMatchedAnchor(testIdAnchor, { role: 'button', name: 'Track Order' }, 'browser'), false);
  assert.equal(verifyMatchedAnchor(testIdAnchor, { testId: 'order-track-btn' }, 'desktop'), false);

  // --- Strategy 5: Browser id ---
  const idAnchor = { strategy: 'id', id: 'display-settings-btn', expr: '#display-settings-btn' };
  assert.equal(verifyMatchedAnchor(idAnchor, { id: 't1:5', domId: 'display-settings-btn' }, 'browser'), true);
  assert.equal(verifyMatchedAnchor(idAnchor, { id: 't1:5', idAttr: 'display-settings-btn' }, 'browser'), true);
  assert.equal(verifyMatchedAnchor(idAnchor, { id: 't1:5', attributes: { id: 'display-settings-btn' } }, 'browser'), true);
  assert.equal(verifyMatchedAnchor({ strategy: 'id', expr: '#display-settings-btn' }, { domId: 'display-settings-btn' }, 'browser'), true);
  assert.equal(verifyMatchedAnchor(idAnchor, { id: 't1:5', domId: 'other-btn' }, 'browser'), false);
  assert.equal(verifyMatchedAnchor(idAnchor, { id: 't1:5', idAttr: 'other-btn' }, 'browser'), false);
  // Ephemeral element handle hit.id MUST NEVER masquerade as DOM id!
  assert.equal(verifyMatchedAnchor(idAnchor, { id: 't1:5' }, 'browser'), false);
  assert.equal(verifyMatchedAnchor(idAnchor, { id: 'display-settings-btn' }, 'browser'), false);
  assert.equal(verifyMatchedAnchor({ strategy: 'id', id: 't1:5' }, { domId: 't1:5' }, 'browser'), false);
  assert.equal(verifyMatchedAnchor(idAnchor, { domId: 'display-settings-btn' }, 'desktop'), false);

  // --- Malformed / invalid inputs fail closed ---
  assert.equal(verifyMatchedAnchor(null, { role: 'button', name: 'Blue' }, 'browser'), false);
  assert.equal(verifyMatchedAnchor(ariaAnchor, null, 'browser'), false);
  assert.equal(verifyMatchedAnchor({ strategy: 'css', expr: '.btn' }, { className: 'btn' }, 'browser'), false);
  assert.equal(verifyMatchedAnchor(ariaAnchor, { role: 'button', name: 'Blue' }, 'invalid_lane'), false);
});

// ============================================================================
// 5. verifyOrEvict Direct anchorMatches & hit Semantics
// ============================================================================

test('verifyOrEvict accepts anchorMatches and hit directly and immediately evicts with stateMismatch:true on any mismatch', () => {
  const cache = createLiveLocatorCache();
  const key = {
    lane: 'browser',
    url: 'https://crm.example.com/deals/42',
    target: { role: 'button', name: 'Export Report' },
  };
  const seed = () => {
    const r = cache.recordConfirmedHit({
      ...key,
      anchor: { strategy: 'testAttr', expr: '[data-testid="export-report"]' },
      matchCount: 1,
      confirmed: true,
    });
    assert.equal(r.cached, true);
  };

  // Direct anchorMatches: true + matching hit -> verified
  seed();
  const ok = cache.verifyOrEvict(key, {
    count: 1,
    visible: true,
    anchorMatches: true,
    hit: { id: 't1:9', testId: 'export-report', role: 'button', name: 'Export Report' },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.verified, true);
  assert.equal(ok.evicted, false);
  assert.equal(ok.stateMismatch, false);

  // Direct anchorMatches: false -> instant eviction with stateMismatch: true
  seed();
  const explicitFalse = cache.verifyOrEvict(key, { count: 1, visible: true, anchorMatches: false });
  assert.equal(explicitFalse.ok, false);
  assert.equal(explicitFalse.evicted, true);
  assert.equal(explicitFalse.stateMismatch, true);
  assert.equal(explicitFalse.reason, 'state_mismatch');
  assert.equal(cache.lookup(key).hit, false);

  // Direct anchorMatches: null (non-true) -> fail-closed eviction
  seed();
  const nullFlag = cache.verifyOrEvict(key, { count: 1, visible: true, anchorMatches: null });
  assert.equal(nullFlag.evicted, true);
  assert.equal(nullFlag.stateMismatch, true);

  // Direct hit mismatch (even if caller forgot anchorMatches or mistakenly passed anchorMatches: true!)
  seed();
  const badHit = cache.verifyOrEvict(key, {
    count: 1,
    visible: true,
    anchorMatches: true,
    hit: { id: 't1:9', testId: 'different-button' },
  });
  assert.equal(badHit.ok, false);
  assert.equal(badHit.evicted, true);
  assert.equal(badHit.stateMismatch, true);
  assert.equal(badHit.reason, 'state_mismatch');

  // Direct hit: null -> fail-closed eviction with stateMismatch: true
  seed();
  const nullHit = cache.verifyOrEvict(key, { count: 1, visible: true, hit: null });
  assert.equal(nullHit.evicted, true);
  assert.equal(nullHit.stateMismatch, true);
  assert.equal(nullHit.reason, 'state_mismatch');
});

// ============================================================================
// 6. M1 Taint Barrier (recordConfirmedHit & defense-in-depth verifyOrEvict)
// ============================================================================

test('M1 Taint Barrier refuses recordConfirmedHit on taintedCrossOrigin, axDivergenceActive, or destinationSpoofActive', () => {
  const cache = createLiveLocatorCache();
  const key = {
    lane: 'browser',
    url: 'https://portal.example.org/workspace/77',
    target: { role: 'button', name: 'Open Summary' },
  };
  const validPayload = {
    anchor: { strategy: 'testAttr', expr: '[data-testid="open-summary"]' },
    matchCount: 1,
    confirmed: true,
  };

  // Single-argument, two-argument payload, two-argument opts, three-argument opts, nested taint object
  const blockedInvocations = [
    { label: 'single-arg taintedCrossOrigin', call: () => cache.recordConfirmedHit({ ...key, ...validPayload, taintedCrossOrigin: true }), expectFlag: 'taintedCrossOrigin' },
    { label: 'single-arg axDivergenceActive', call: () => cache.recordConfirmedHit({ ...key, ...validPayload, axDivergenceActive: true }), expectFlag: 'axDivergenceActive' },
    { label: 'single-arg destinationSpoofActive', call: () => cache.recordConfirmedHit({ ...key, ...validPayload, destinationSpoofActive: true }), expectFlag: 'destinationSpoofActive' },
    { label: '2-arg payload taintedCrossOrigin', call: () => cache.recordConfirmedHit(key, { ...validPayload, taintedCrossOrigin: true }), expectFlag: 'taintedCrossOrigin' },
    { label: '2-arg payload axDivergenceActive', call: () => cache.recordConfirmedHit(key, { ...validPayload, axDivergenceActive: true }), expectFlag: 'axDivergenceActive' },
    { label: '2-arg payload destinationSpoofActive', call: () => cache.recordConfirmedHit(key, { ...validPayload, destinationSpoofActive: true }), expectFlag: 'destinationSpoofActive' },
    { label: '2-arg opts taintedCrossOrigin', call: () => cache.recordConfirmedHit({ ...key, ...validPayload }, { taintedCrossOrigin: true }), expectFlag: 'taintedCrossOrigin' },
    { label: '3-arg opts axDivergenceActive', call: () => cache.recordConfirmedHit(key, validPayload, { axDivergenceActive: true }), expectFlag: 'axDivergenceActive' },
    { label: 'nested taint.destinationSpoofActive', call: () => cache.recordConfirmedHit(key, { ...validPayload, taint: { destinationSpoofActive: true } }), expectFlag: 'destinationSpoofActive' },
  ];

  for (const tc of blockedInvocations) {
    const res = tc.call();
    assert.equal(res.cached, false, `${tc.label}: must be refused by M1 taint barrier`);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'taint_barrier_blocked');
    assert.equal(res.tainted, true);
    assert.ok(res.taintReasons.includes(tc.expectFlag), `${tc.label}: must report ${tc.expectFlag}`);
  }

  // Combined flags report all active barriers
  const combined = cache.recordConfirmedHit(key, {
    ...validPayload,
    taintedCrossOrigin: true,
    axDivergenceActive: true,
    destinationSpoofActive: true,
  });
  assert.equal(combined.cached, false);
  assert.equal(combined.reason, 'taint_barrier_blocked');
  assert.deepEqual(combined.taintReasons, ['taintedCrossOrigin', 'axDivergenceActive', 'destinationSpoofActive']);
  assert.equal(cache.getStats().size, 0, 'tainted pages must NEVER seed any cache entry');
  assert.equal(cache.getStats().taintBlockedWrites, blockedInvocations.length + 1);

  // Desktop lane is also protected by the M1 taint barrier
  const deskTainted = cache.recordConfirmedHit({
    lane: 'desktop',
    appKey: 'win:notepad',
    target: { controlType: 'Button', name: 'Find Next' },
    anchor: { strategy: 'automationId', automationId: 'FindNextBtn' },
    matchCount: 1,
    confirmed: true,
    taintedCrossOrigin: true,
  });
  assert.equal(deskTainted.cached, false);
  assert.equal(deskTainted.reason, 'taint_barrier_blocked');

  // Positive control: explicitly false taint flags allow clean seeding
  const clean = cache.recordConfirmedHit(key, {
    ...validPayload,
    taintedCrossOrigin: false,
    axDivergenceActive: false,
    destinationSpoofActive: false,
  });
  assert.equal(clean.cached, true);
  assert.equal(cache.lookup(key).hit, true);

  // Tainted write attempt cannot poison/overwrite an existing clean anchor
  const poisonAttempt = cache.recordConfirmedHit(key, {
    anchor: { strategy: 'testAttr', expr: '[data-testid="spoofed-btn"]' },
    matchCount: 1,
    confirmed: true,
    destinationSpoofActive: true,
  });
  assert.equal(poisonAttempt.cached, false);
  assert.equal(poisonAttempt.reason, 'taint_barrier_blocked');
  assert.equal(cache.lookup(key).anchor.value, 'open-summary', 'existing clean anchor must remain unpoisoned');

  // Defense-in-depth: verifyOrEvict also fails closed and evicts if active taint flags appear on live probe
  for (const flag of ['taintedCrossOrigin', 'axDivergenceActive', 'destinationSpoofActive']) {
    cache.recordConfirmedHit(key, validPayload);
    const v = cache.verifyOrEvict(key, {
      count: 1,
      visible: true,
      hit: { testId: 'open-summary' },
      [flag]: true,
    });
    assert.equal(v.ok, false);
    assert.equal(v.evicted, true);
    assert.equal(v.reason, 'taint_barrier_blocked');
  }
});

// ============================================================================
// 7. Zero-Import ESM & Bloat-Veto Structural Guard
// ============================================================================

test('mcp/locator-cache.mjs remains zero-import ESM, preserves all exported symbols, and stays compact', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(path.resolve(here, '../mcp/locator-cache.mjs'), 'utf8');
  assert.equal(/^\s*import\s+/m.test(src), false, 'mcp/locator-cache.mjs must have zero runtime imports');
  assert.equal(/\brequire\s*\(/.test(src), false, 'mcp/locator-cache.mjs must not use require()');
  const loc = src.split(/\r?\n/).length;
  assert.ok(loc <= 1050, `mcp/locator-cache.mjs should stay compact after bloat-veto slimming (got ${loc} LOC)`);

  // All 15 exported symbols present and callable/defined
  assert.ok(LOCATOR_CACHE_DEFAULTS && BROWSER_CACHEABLE_STRATEGIES && DESKTOP_CACHEABLE_STRATEGIES);
  for (const fn of [
    LiveLocatorCache,
    buildLocatorCacheKey,
    createLiveLocatorCache,
    isDynamicAnchorId,
    isDynamicCssClass,
    isSensitiveOrClassATarget,
    normalizeBrowserPathPattern,
    normalizeBrowserScope,
    normalizeDesktopAppKey,
    normalizeTargetSpec,
    validateCacheableAnchor,
    verifyMatchedAnchor,
  ]) {
    assert.equal(typeof fn, 'function');
  }
});

let failed = 0;
for (const t of tests) {
  try {
    await t.fn();
    console.log(`PASS: ${t.name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL: ${t.name}`);
    console.error(err);
  }
}

if (failed > 0) {
  console.error(`${failed}/${tests.length} v7-iter6-w13-locator-cache-semantics tests failed.`);
  process.exit(1);
}
console.log(`ALL ${tests.length}/${tests.length} v7-iter6-w13-locator-cache-semantics tests passed.`);
