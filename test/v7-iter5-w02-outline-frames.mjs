// Iteration 5 Wave-2 (I5-W02) comprehensive headless regression suite for:
//   1. I5-R1 #6 & I5-R3 M5: Non-ARIA blocking overlay (dialog:modal, [popover]:popover-open,
//      fixed high-z-index backdrop with interactive content) & [inert] background folding,
//      with strict includeOffscreen:true and external-focus safety guards.
//   2. I5-R3 M1 & M4: Cross-site destination suffix (`-> ext:<host>`), visual-URL spoofing
//      (`(!url-mismatch -> ext:<host>)` + `destinationSpoofs` metadata), 0-char same-site links,
//      and `@1/N`..`@N/N` sibling disambiguation in toolbar/row/menubar/tablist.
//   3. I5-R2 #7 & #8: QR login cue detection (`qrLoginDetected: true`), SSO/QR cross-origin
//      iframe detection in BrowserFrames (`ssoQrIframeDetected: true`, `ssoQrHost`, preserving
//      `cross_origin_frame`), and hidden `<input type="file">` wrapper `(file upload)` annotation.
//   4. I5-R4 Rank 6: BrowserLoopGuard bounded `this._tabs` LRU (`maxTabs = 128`) and
//      `postOutlineSkipped: true` / `observeAfter: "none"` on `recordAction` / `recordAfter`.
// Zero third-party dependencies; strictly headless deterministic unit tests.
import assert from 'node:assert/strict';

import {
  QR_LOGIN_CUE_RE,
  budgetBrowserOutline,
  buildCoverageMeta,
  buildOutline,
  diffOutlineLines,
  evaluateCrossSiteDestination,
  foldUnchangedOutlineLandmarks,
  nodeLine,
  renderOutline,
  shouldRenderOutlineId,
} from '../mcp/browser-outline.mjs';

import {
  BrowserFrames,
  SSO_QR_IFRAME_HOSTS,
  detectSsoQrFrameHost,
  runBounded,
} from '../mcp/browser-frames.mjs';

import {
  BrowserLoopGuard,
  LOOP_CIRCUIT_BREAKER_CODE,
  LOOP_GUARD_DEFAULTS,
  LOOP_GUARD_DEFAULT_MAX_TABS,
  computeOutlineHash,
  createBrowserLoopGuard,
  createLoopGuard,
} from '../mcp/browser-loop-guard.mjs';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

const TAB = 't5w02xyz';
const idOf = b => {
  if (b === undefined || b === null) return '';
  if (typeof b === 'object' && b.backendNodeId !== undefined) return `${TAB}:${b.backendNodeId}`;
  return `${TAB}:${b}`;
};

// ============================================================================
// 1. I5-R1 #6 & I5-R3 M5: Non-ARIA Blocking Overlay & [inert] Background Folding
// ============================================================================

test('1a. Fixed high-z-index non-ARIA blocking overlay folds background, emits (blocking overlay), and preserves non-interactive backdrop safety', async () => {
  const nodes = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Portal' }, childIds: ['nav', 'main', 'backdrop'] },
    { nodeId: 'nav', backendDOMNodeId: 10, role: { value: 'navigation' }, name: { value: 'Top Nav' }, childIds: ['n1', 'n2'] },
    { nodeId: 'n1', backendDOMNodeId: 11, role: { value: 'link' }, name: { value: 'Dashboard' } },
    { nodeId: 'n2', backendDOMNodeId: 12, role: { value: 'link' }, name: { value: 'Reports' } },
    { nodeId: 'main', backendDOMNodeId: 20, role: { value: 'main' }, name: { value: 'Workspace' }, childIds: ['m1', 'm2', 'm3'] },
    { nodeId: 'm1', backendDOMNodeId: 21, role: { value: 'heading' }, name: { value: 'Monthly Revenue' } },
    { nodeId: 'm2', backendDOMNodeId: 22, role: { value: 'button' }, name: { value: 'Export CSV' } },
    { nodeId: 'm3', backendDOMNodeId: 23, role: { value: 'button' }, name: { value: 'Refresh Data' } },
    // Non-ARIA unnamed <div class="fixed-modal" style="position:fixed;z-index:9999"> with interactive controls
    { nodeId: 'backdrop', backendDOMNodeId: 50, role: { value: 'generic' }, name: { value: '' }, childIds: ['ov-h', 'ov-ok', 'ov-cancel'] },
    { nodeId: 'ov-h', backendDOMNodeId: 51, role: { value: 'heading' }, name: { value: 'Cookie Preferences' } },
    { nodeId: 'ov-ok', backendDOMNodeId: 52, role: { value: 'button' }, name: { value: 'Accept All' } },
    { nodeId: 'ov-cancel', backendDOMNodeId: 53, role: { value: 'button' }, name: { value: 'Reject Non-Essential' } },
  ];

  const built = buildOutline(nodes, idOf, 200, {
    blockingOverlayBackendNodeIds: new Set([50]),
    blockingOverlayMeta: { kind: 'fixed_backdrop', backendNodeId: 50, zIndex: 9999, interactiveCount: 2 },
  });

  // Non-ARIA unnamed <div> MUST NOT be skipped as TRANSPARENT; must keep [id] and (blocking overlay)
  const overlayLine = built.allLines.find(l => l.id === `${TAB}:50`);
  assert.ok(overlayLine, `non-ARIA blocking overlay 50 must be emitted:\n${renderOutline(built.allLines)}`);
  assert.equal(overlayLine.blockingOverlay, true);
  assert.equal(shouldRenderOutlineId(overlayLine), true);
  assert.ok(overlayLine.text.includes('(blocking overlay)'), `overlay must be tagged (blocking overlay), got: ${overlayLine.text}`);
  assert.equal(built.blockingOverlayDetected, true);

  const budgeted = await budgetBrowserOutline(built, {
    header: `tab ${TAB} · Chrome · "Portal" · https://app.example/portal`,
    maxLines: 100,
    save: null,
  });

  assert.equal(budgeted.meta.modalBackgroundCollapsed, true, 'background behind blocking overlay must fold');
  assert.equal(budgeted.meta.blockingOverlayDetected, true);
  assert.ok(budgeted.meta.omittedBackgroundLines >= 6, `expected >= 6 omitted background lines, got ${budgeted.meta.omittedBackgroundLines}`);
  assert.ok(budgeted.text.includes('(blocking overlay)'), `budgeted text must tag (blocking overlay):\n${budgeted.text}`);
  assert.ok(budgeted.text.includes('button "Accept All"'), 'overlay button stays visible');
  assert.ok(budgeted.text.includes('button "Reject Non-Essential"'), 'overlay button stays visible');
  assert.ok(budgeted.text.includes('background lines behind modal dialog omitted'), `must use collapseOmittedRuns backgroundBehindModal:\n${budgeted.text}`);
  assert.ok(!budgeted.text.includes('Export CSV'), `occluded background button must be folded:\n${budgeted.text}`);
  assert.ok(!budgeted.text.includes('Monthly Revenue'), 'occluded background heading must be folded');

  // Decorative non-interactive fixed backdrop (NO interactive controls) MUST NOT fold the page!
  const decorativeNodes = [
    ...nodes.slice(0, 8),
    { nodeId: 'backdrop', backendDOMNodeId: 50, role: { value: 'generic' }, name: { value: '' }, childIds: ['ov-t'] },
    { nodeId: 'ov-t', backendDOMNodeId: 51, role: { value: 'StaticText' }, name: { value: 'CONFIDENTIAL WATERMARK' } },
  ];
  const decoBuilt = buildOutline(decorativeNodes, idOf, 200, {
    blockingOverlayBackendNodeIds: new Set([50]),
    blockingOverlayMeta: { kind: 'fixed_backdrop', backendNodeId: 50, zIndex: 9999 },
  });
  const decoBudgeted = await budgetBrowserOutline(decoBuilt, {
    header: `tab ${TAB} · Chrome · "Portal" · https://app.example/portal`,
    maxLines: 100,
    save: null,
  });
  assert.notEqual(decoBudgeted.meta.modalBackgroundCollapsed, true, 'decorative non-interactive backdrop must NOT fold page');
  assert.ok(decoBudgeted.text.includes('Export CSV'), 'background remains visible behind non-interactive watermark');
});

test('1b. dialog:modal, [popover]:popover-open, and budgetBrowserOutline-only overlay options fold background and tag (blocking overlay)', async () => {
  // Case 1: [popover]:popover-open passed ONLY to budgetBrowserOutline (not buildOutline)
  const popoverNodes = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'App' }, childIds: ['bg', 'pop'] },
    { nodeId: 'bg', backendDOMNodeId: 10, role: { value: 'main' }, childIds: ['b1', 'b2', 'b3', 'b4'] },
    { nodeId: 'b1', backendDOMNodeId: 11, role: { value: 'button' }, name: { value: 'BG 1' } },
    { nodeId: 'b2', backendDOMNodeId: 12, role: { value: 'button' }, name: { value: 'BG 2' } },
    { nodeId: 'b3', backendDOMNodeId: 13, role: { value: 'button' }, name: { value: 'BG 3' } },
    { nodeId: 'b4', backendDOMNodeId: 14, role: { value: 'button' }, name: { value: 'BG 4' } },
    { nodeId: 'pop', backendDOMNodeId: 60, role: { value: 'region' }, name: { value: 'Quick Actions' }, childIds: ['p-btn'] },
    { nodeId: 'p-btn', backendDOMNodeId: 61, role: { value: 'button' }, name: { value: 'Confirm Action' } },
  ];

  // Build WITHOUT overlay options, then pass blockingOverlayBackendNodeIds ONLY to budgetBrowserOutline
  const plainBuilt = buildOutline(popoverNodes, idOf, 200);
  const popBudgeted = await budgetBrowserOutline(plainBuilt, {
    header: `tab ${TAB} · Chrome · "App" · https://app.example/pop`,
    maxLines: 100,
    blockingOverlayBackendNodeIds: new Set([60]),
    blockingOverlayMeta: { kind: 'popover', backendNodeId: 60 },
    save: null,
  });
  assert.equal(popBudgeted.meta.modalBackgroundCollapsed, true);
  assert.equal(popBudgeted.meta.blockingOverlayDetected, true);
  assert.ok(popBudgeted.text.includes('region "Quick Actions" (blocking overlay)'), `must tag popover root with (blocking overlay):\n${popBudgeted.text}`);
  assert.ok(popBudgeted.text.includes('button "Confirm Action"'));
  assert.ok(!popBudgeted.text.includes('BG 2'), 'background behind open popover must be folded');
  // Original plainBuilt.allLines must NOT be mutated
  assert.ok(!plainBuilt.allLines.find(l => l.id === `${TAB}:60`).text.includes('blocking overlay'));

  // Case 2: native dialog:modal with frame-scoped backendNodeId object
  const frameRef = { frameId: 'f1', document: 'doc1', backendNodeId: 70 };
  const dialogNodes = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Native Modal' }, childIds: ['bg', 'dlg'] },
    { nodeId: 'bg', backendDOMNodeId: 10, role: { value: 'main' }, childIds: ['b1', 'b2', 'b3', 'b4'] },
    { nodeId: 'b1', backendDOMNodeId: 11, role: { value: 'StaticText' }, name: { value: 'Bg line 1' } },
    { nodeId: 'b2', backendDOMNodeId: 12, role: { value: 'StaticText' }, name: { value: 'Bg line 2' } },
    { nodeId: 'b3', backendDOMNodeId: 13, role: { value: 'StaticText' }, name: { value: 'Bg line 3' } },
    { nodeId: 'b4', backendDOMNodeId: 14, role: { value: 'button' }, name: { value: 'Bg Submit' } },
    { nodeId: 'dlg', backendDOMNodeId: frameRef, role: { value: 'dialog' }, name: { value: 'Session Expiring' }, childIds: ['dlg-txt'] },
    { nodeId: 'dlg-txt', backendDOMNodeId: 71, role: { value: 'StaticText' }, name: { value: 'Your session expires in 30 seconds.' } },
  ];
  const dlgBuilt = buildOutline(dialogNodes, idOf, 200, {
    // Separate object instance with same frameId/backendNodeId
    blockingOverlayBackendNodeIds: new Set([{ frameId: 'f1', document: 'doc1', backendNodeId: 70 }]),
    blockingOverlayMeta: { kind: 'dialog:modal', backendNodeId: 70 },
  });
  const dlgBudgeted = await budgetBrowserOutline(dlgBuilt, {
    header: `tab ${TAB} · Chrome · "Native Modal" · https://app.example/session`,
    maxLines: 100,
    save: null,
  });
  assert.equal(dlgBudgeted.meta.modalBackgroundCollapsed, true);
  assert.ok(dlgBudgeted.text.includes('dialog "Session Expiring" (blocking overlay)'), dlgBudgeted.text);
  assert.ok(!dlgBudgeted.text.includes('Bg Submit'));
});

test('1c. [inert] root background folding works cleanly and preserves includeOffscreen:true + external-focus safety guards', async () => {
  const makeInertTree = ({ bgFocused = false, overlayFocused = false } = {}) => [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Inert Demo' }, childIds: ['app-shell', 'fg-modal'] },
    // Background wrapped in <div id="app-shell" inert> (transparent generic wrapper!)
    { nodeId: 'app-shell', backendDOMNodeId: 100, role: { value: 'generic' }, childIds: ['bg-main'] },
    { nodeId: 'bg-main', backendDOMNodeId: 101, role: { value: 'main' }, childIds: ['bg-in', 'bg-b1', 'bg-b2', 'bg-b3'] },
    {
      nodeId: 'bg-in',
      backendDOMNodeId: 102,
      role: { value: 'textbox' },
      name: { value: 'Search Orders' },
      ...(bgFocused ? { properties: [{ name: 'focused', value: { value: true } }] } : {}),
    },
    { nodeId: 'bg-b1', backendDOMNodeId: 103, role: { value: 'button' }, name: { value: 'Create Order' } },
    { nodeId: 'bg-b2', backendDOMNodeId: 104, role: { value: 'button' }, name: { value: 'Archive' } },
    { nodeId: 'bg-b3', backendDOMNodeId: 105, role: { value: 'link' }, name: { value: 'Help Center' } },
    // Non-inert foreground overlay without ARIA role="dialog"
    { nodeId: 'fg-modal', backendDOMNodeId: 200, role: { value: 'region' }, name: { value: 'Confirm Deletion' }, childIds: ['fg-ok', 'fg-no'] },
    {
      nodeId: 'fg-ok',
      backendDOMNodeId: 201,
      role: { value: 'button' },
      name: { value: 'Delete Permanently' },
      ...(overlayFocused ? { properties: [{ name: 'focused', value: { value: true } }] } : {}),
    },
    { nodeId: 'fg-no', backendDOMNodeId: 202, role: { value: 'button' }, name: { value: 'Cancel' } },
  ];

  // 1) Pure [inert] root folding (no focus -> folds inert background and tags active foreground container)
  const inertBuilt = buildOutline(makeInertTree(), idOf, 200, {
    inertRootBackendNodeIds: new Set([100]),
  });
  assert.equal(inertBuilt.hasInertRoots, true);
  assert.equal(inertBuilt.allLines.find(l => l.id === `${TAB}:103`).inert, true, 'inert propagates through transparent wrapper');
  assert.notEqual(inertBuilt.allLines.find(l => l.id === `${TAB}:201`).inert, true, 'foreground overlay is NOT inert');

  const inertBudgeted = await budgetBrowserOutline(inertBuilt, {
    header: `tab ${TAB} · Chrome · "Inert Demo" · https://app.example/inert`,
    maxLines: 100,
    save: null,
  });
  assert.equal(inertBudgeted.meta.modalBackgroundCollapsed, true);
  assert.equal(inertBudgeted.meta.inertBackgroundFolded, true);
  assert.ok(inertBudgeted.text.includes('region "Confirm Deletion" (blocking overlay)'), inertBudgeted.text);
  assert.ok(inertBudgeted.text.includes('button "Delete Permanently"'));
  assert.ok(!inertBudgeted.text.includes('Create Order'), 'inert background button must be folded');

  // 2) Focus INSIDE overlay -> STILL folds background cleanly!
  const innerFocusBuilt = buildOutline(makeInertTree({ overlayFocused: true }), idOf, 200, {
    blockingOverlayBackendNodeIds: new Set([200]),
    inertRootBackendNodeIds: new Set([100]),
  });
  const innerFocusBudgeted = await budgetBrowserOutline(innerFocusBuilt, {
    header: `tab ${TAB} · Chrome · "Inert Demo" · https://app.example/inert`,
    maxLines: 100,
    save: null,
  });
  assert.equal(innerFocusBudgeted.meta.modalBackgroundCollapsed, true, 'focus inside overlay must still fold background');
  assert.ok(!innerFocusBudgeted.text.includes('Create Order'));

  // 3) CRITICAL SAFETY GUARD: includeOffscreen: true MUST bypass folding so caller can inspect behind overlay!
  const offscreenOverride = await budgetBrowserOutline(innerFocusBuilt, {
    header: `tab ${TAB} · Chrome · "Inert Demo" · https://app.example/inert`,
    maxLines: 100,
    includeOffscreen: true,
    save: null,
  });
  assert.notEqual(offscreenOverride.meta.modalBackgroundCollapsed, true, 'includeOffscreen:true MUST NOT fold behind overlay');
  assert.ok(offscreenOverride.text.includes('Create Order'), 'includeOffscreen:true exposes occluded background');
  assert.ok(offscreenOverride.text.includes('Search Orders'), 'includeOffscreen:true exposes occluded background input');

  // 4) CRITICAL SAFETY GUARD (browser-outline.mjs:3238-3242):
  //    When keyboard focus lies OUTSIDE the overlay (on a background element), NEVER fold!
  const extFocusBlockingBuilt = buildOutline(makeInertTree({ bgFocused: true }), idOf, 200, {
    blockingOverlayBackendNodeIds: new Set([200]),
  });
  const extFocusBlockingBudgeted = await budgetBrowserOutline(extFocusBlockingBuilt, {
    header: `tab ${TAB} · Chrome · "Inert Demo" · https://app.example/inert`,
    maxLines: 100,
    save: null,
  });
  assert.notEqual(extFocusBlockingBudgeted.meta.modalBackgroundCollapsed, true, 'external focus outside blocking overlay MUST NEVER fold background');
  assert.ok(extFocusBlockingBudgeted.text.includes('textbox "Search Orders" (focused)'), extFocusBlockingBudgeted.text);
  assert.ok(extFocusBlockingBudgeted.text.includes('Create Order'), 'background stays visible when focus is outside overlay');

  // Also test pure [inert] external-focus guard
  const extFocusInertBuilt = buildOutline(makeInertTree({ bgFocused: true }), idOf, 200, {
    inertRootBackendNodeIds: new Set([100]),
  });
  const extFocusInertBudgeted = await budgetBrowserOutline(extFocusInertBuilt, {
    header: `tab ${TAB} · Chrome · "Inert Demo" · https://app.example/inert`,
    maxLines: 100,
    save: null,
  });
  assert.notEqual(extFocusInertBudgeted.meta.modalBackgroundCollapsed, true, 'focus inside inert background MUST abort folding');
  assert.ok(extFocusInertBudgeted.text.includes('Create Order'));
});

// ============================================================================
// 2. I5-R3 M1 & M4: Cross-Site Destinations, URL Spoofing & @1/N Sibling Disambiguation
// ============================================================================

test('2a. I5-R3 M1: same-site links add 0 chars, cross-site links/formactions append -> ext:<host>, and visual-URL spoofing emits (!url-mismatch -> ext:<host>) + destinationSpoofs', async () => {
  // Direct evaluator checks
  assert.equal(evaluateCrossSiteDestination({ destHost: 'shop.example', sameSite: true, mismatch: false }), null);
  assert.equal(evaluateCrossSiteDestination({ destHost: 'cdn.shop.example', mismatch: false }, { pageHost: 'shop.example' }), null);
  assert.deepEqual(
    evaluateCrossSiteDestination({ destHost: 'docs.partner.org', mismatch: false }, { pageHost: 'shop.example' })?.suffix,
    '-> ext:docs.partner.org',
  );
  assert.deepEqual(
    evaluateCrossSiteDestination({ destHost: 'evil.phish.test', claimedHost: 'bank.example.com', mismatch: true })?.suffix,
    '(!url-mismatch -> ext:evil.phish.test)',
  );

  const nodes = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Billing' }, childIds: ['nav', 'main'] },
    { nodeId: 'nav', backendDOMNodeId: 10, role: { value: 'navigation' }, name: { value: 'Links' }, childIds: ['l-same-omit', 'l-same-flag', 'l-same-sub', 'l-ext', 'l-spoof'] },
    { nodeId: 'l-same-omit', backendDOMNodeId: 11, role: { value: 'link' }, name: { value: 'Home' } },
    { nodeId: 'l-same-flag', backendDOMNodeId: 12, role: { value: 'link' }, name: { value: 'Account' } },
    { nodeId: 'l-same-sub', backendDOMNodeId: 13, role: { value: 'link' }, name: { value: 'Docs' } },
    { nodeId: 'l-ext', backendDOMNodeId: 14, role: { value: 'link' }, name: { value: 'Partner API' } },
    { nodeId: 'l-spoof', backendDOMNodeId: 15, role: { value: 'link' }, name: { value: 'https://bank.example.com/verify' }, properties: [{ name: 'focused', value: { value: true } }] },
    { nodeId: 'main', backendDOMNodeId: 20, role: { value: 'main' }, childIds: ['frm'] },
    { nodeId: 'frm', backendDOMNodeId: 21, role: { value: 'form' }, name: { value: 'Checkout' }, childIds: ['btn-pay', 'btn-spoof-form'] },
    { nodeId: 'btn-pay', backendDOMNodeId: 22, role: { value: 'button' }, name: { value: 'Pay via Stripe' } },
    { nodeId: 'btn-spoof-form', backendDOMNodeId: 23, role: { value: 'button' }, name: { value: 'Submit to portal.example.com' } },
  ];

  // Mix of backendDOMNodeId keys and nodeId keys in Map
  const crossSiteMap = new Map([
    [12, { destHost: 'app.example.com', sameSite: true, mismatch: false }],
    [13, { destHost: 'docs.example.com', mismatch: false }],
    [14, { destHost: 'api.partner.org', mismatch: false }],
    [15, { destHost: 'steal.evil.test', claimedHost: 'bank.example.com', mismatch: true }],
    ['btn-pay', { destHost: 'checkout.stripe.com', mismatch: false, kind: 'formaction' }],
    [23, { destHost: 'collector.evil.test', claimedHost: 'portal.example.com', mismatch: true, kind: 'formaction' }],
  ]);

  const built = buildOutline(nodes, idOf, 200, {
    url: 'https://app.example.com/billing',
    crossSiteDestinations: crossSiteMap,
  });
  const rendered = renderOutline(built.allLines);

  // Same-site links: strictly 0 extra chars!
  assert.equal(built.allLines.find(l => l.id === `${TAB}:11`).text, 'link "Home"');
  assert.equal(built.allLines.find(l => l.id === `${TAB}:12`).text, 'link "Account"');
  assert.equal(built.allLines.find(l => l.id === `${TAB}:13`).text, 'link "Docs"');

  // Normal cross-site link and formaction button
  assert.equal(built.allLines.find(l => l.id === `${TAB}:14`).text, 'link "Partner API" -> ext:api.partner.org');
  assert.equal(built.allLines.find(l => l.id === `${TAB}:22`).text, 'button "Pay via Stripe" -> ext:checkout.stripe.com');

  // Visual-URL Spoofing: (!url-mismatch -> ext:<destHost>) + structured destinationSpoofs
  assert.equal(
    built.allLines.find(l => l.id === `${TAB}:15`).text,
    'link "https://bank.example.com/verify" (focused) (!url-mismatch -> ext:steal.evil.test)',
  );
  assert.equal(
    built.allLines.find(l => l.id === `${TAB}:23`).text,
    'button "Submit to portal.example.com" (!url-mismatch -> ext:collector.evil.test)',
  );
  assert.equal(built.destinationSpoofCount, 2);
  assert.equal(built.destinationSpoofs.length, 2);
  assert.equal(built.destinationSpoofs[0].id, `${TAB}:15`);
  assert.equal(built.destinationSpoofs[0].destHost, 'steal.evil.test');
  assert.equal(built.destinationSpoofs[0].claimedHost, 'bank.example.com');
  assert.equal(built.destinationSpoofs[0].mismatch, true);
  assert.equal(built.destinationSpoofs[1].id, `${TAB}:23`);
  assert.equal(built.destinationSpoofs[1].destHost, 'collector.evil.test');

  // Plain Object form of crossSiteDestinations works identically
  const builtObj = buildOutline(nodes, idOf, 200, {
    crossSiteDestinations: {
      '14': { destHost: 'api.partner.org', mismatch: false },
      'l-spoof': { destHost: 'steal.evil.test', claimedHost: 'bank.example.com', mismatch: true },
    },
  });
  assert.equal(builtObj.allLines.find(l => l.id === `${TAB}:14`).text, 'link "Partner API" -> ext:api.partner.org');
  assert.equal(builtObj.destinationSpoofCount, 1);

  // budgetBrowserOutline propagates destinationSpoofs & destinationSpoofCount to result and meta
  const budgeted = await budgetBrowserOutline(built, {
    header: `tab ${TAB} · Chrome · "Billing" · https://app.example.com/billing`,
    maxLines: 100,
    save: null,
  });
  assert.equal(budgeted.destinationSpoofCount, 2);
  assert.equal(budgeted.destinationSpoofs.length, 2);
  assert.equal(budgeted.meta.destinationSpoofCount, 2);
  assert.equal(budgeted.meta.destinationSpoofs.length, 2);

  // Safety guard: landmark containing a destination spoof must NEVER fold as unchanged chrome!
  const spoofNavText = `tab ${TAB} · Chrome · "Billing" · https://app.example.com/billing\n${rendered}`;
  const foldCheck = foldUnchangedOutlineLandmarks(spoofNavText, spoofNavText);
  assert.equal(foldCheck.foldedCount, 0, 'navigation containing (!url-mismatch) must never fold');

  // Direct nodeLine helper check
  assert.equal(
    nodeLine({ role: { value: 'link' } }, 'Docs', { crossSiteDestination: { destHost: 'ext.io', mismatch: false } }),
    'link "Docs" -> ext:ext.io',
  );
});

test('2b. I5-R3 M4: >= 2 unnamed or identically named interactive siblings in toolbar/row/menubar/tablist get @1/N..@N/N while unique controls get 0 extra chars', () => {
  const nodes = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Rich Editor' }, childIds: ['tb', 'mb', 'tl', 'row1', 'reg'] },

    // 1) Toolbar with 3 unnamed icon buttons + 2 identical "More" buttons + 1 unique "Save" + 2 distinct hinted icons
    {
      nodeId: 'tb',
      backendDOMNodeId: 10,
      role: { value: 'toolbar' },
      name: { value: 'Formatting' },
      childIds: ['tb-u1', 'tb-u2', 'tb-u3', 'tb-dup1', 'tb-dup2', 'tb-uniq', 'tb-h1', 'tb-h2'],
    },
    { nodeId: 'tb-u1', backendDOMNodeId: 11, role: { value: 'button' }, name: { value: '' } },
    { nodeId: 'tb-u2', backendDOMNodeId: 12, role: { value: 'button' }, name: { value: '' }, properties: [{ name: 'pressed', value: { value: true } }] },
    { nodeId: 'tb-u3', backendDOMNodeId: 13, role: { value: 'button' }, name: { value: '\ue601' } },
    { nodeId: 'tb-dup1', backendDOMNodeId: 14, role: { value: 'button' }, name: { value: 'More' } },
    { nodeId: 'tb-dup2', backendDOMNodeId: 15, role: { value: 'button' }, name: { value: 'More' }, properties: [{ name: 'expanded', value: { value: false } }] },
    { nodeId: 'tb-uniq', backendDOMNodeId: 16, role: { value: 'button' }, name: { value: 'Save' } },
    { nodeId: 'tb-h1', backendDOMNodeId: 17, role: { value: 'button' }, name: { value: '' }, attributes: { 'data-testid': 'bold-btn' } },
    { nodeId: 'tb-h2', backendDOMNodeId: 18, role: { value: 'button' }, name: { value: '' }, attributes: { 'data-testid': 'italic-btn' } },

    // 2) Menubar with 2 identical "Options" menuitems + 1 unique "File"
    { nodeId: 'mb', backendDOMNodeId: 20, role: { value: 'menubar' }, childIds: ['mb-1', 'mb-2', 'mb-3'] },
    { nodeId: 'mb-1', backendDOMNodeId: 21, role: { value: 'menuitem' }, name: { value: 'File' } },
    { nodeId: 'mb-2', backendDOMNodeId: 22, role: { value: 'menuitem' }, name: { value: 'Options' } },
    { nodeId: 'mb-3', backendDOMNodeId: 23, role: { value: 'menuitem' }, name: { value: 'Options' } },

    // 3) Tablist with 2 identical "Settings" tabs + 1 unique "Overview"
    { nodeId: 'tl', backendDOMNodeId: 30, role: { value: 'tablist' }, childIds: ['tl-1', 'tl-2', 'tl-3'] },
    { nodeId: 'tl-1', backendDOMNodeId: 31, role: { value: 'tab' }, name: { value: 'Overview' }, properties: [{ name: 'selected', value: { value: true } }] },
    { nodeId: 'tl-2', backendDOMNodeId: 32, role: { value: 'tab' }, name: { value: 'Settings' } },
    { nodeId: 'tl-3', backendDOMNodeId: 33, role: { value: 'tab' }, name: { value: 'Settings' } },

    // 4) Row with label text + 2 direct unnamed icon buttons (both get row:Invoice #9 AND @1/2, @2/2!)
    { nodeId: 'row1', backendDOMNodeId: 40, role: { value: 'row' }, childIds: ['r1-txt', 'r1-b1', 'r1-b2', 'r1-uniq'] },
    { nodeId: 'r1-txt', role: { value: 'StaticText' }, name: { value: 'Invoice #9' } },
    { nodeId: 'r1-b1', backendDOMNodeId: 41, role: { value: 'button' }, name: { value: '' } },
    { nodeId: 'r1-b2', backendDOMNodeId: 42, role: { value: 'button' }, name: { value: '' } },
    { nodeId: 'r1-uniq', backendDOMNodeId: 43, role: { value: 'link' }, name: { value: 'Download PDF' } },

    // 5) Plain region (NOT toolbar/row/menubar/tablist) with 2 unnamed buttons -> must NOT get @1/2
    { nodeId: 'reg', backendDOMNodeId: 50, role: { value: 'region' }, name: { value: 'Misc' }, childIds: ['reg-b1', 'reg-b2'] },
    { nodeId: 'reg-b1', backendDOMNodeId: 51, role: { value: 'button' }, name: { value: '' } },
    { nodeId: 'reg-b2', backendDOMNodeId: 52, role: { value: 'button' }, name: { value: '' } },
  ];

  const built = buildOutline(nodes, idOf, 200);
  const byId = new Map(built.allLines.filter(l => l.id).map(l => [l.id, l]));

  // Toolbar unnamed icons -> @1/3, @2/3, @3/3 (before states!)
  assert.equal(byId.get(`${TAB}:11`).text, 'button @1/3');
  assert.equal(byId.get(`${TAB}:12`).text, 'button @2/3 (pressed)');
  assert.equal(byId.get(`${TAB}:13`).text, 'button "\ue601" @3/3');

  // Toolbar duplicate "More" -> @1/2, @2/2 (before states!)
  assert.equal(byId.get(`${TAB}:14`).text, 'button "More" @1/2');
  assert.equal(byId.get(`${TAB}:15`).text, 'button "More" @2/2 (collapsed)');

  // Unique controls and distinctly hinted icons get 0 extra chars!
  assert.equal(byId.get(`${TAB}:16`).text, 'button "Save"');
  assert.equal(byId.get(`${TAB}:17`).text, 'button hint="testid:bold-btn"');
  assert.equal(byId.get(`${TAB}:18`).text, 'button hint="testid:italic-btn"');

  // Menubar
  assert.equal(byId.get(`${TAB}:21`).text, 'menuitem "File"');
  assert.equal(byId.get(`${TAB}:22`).text, 'menuitem "Options" @1/2');
  assert.equal(byId.get(`${TAB}:23`).text, 'menuitem "Options" @2/2');

  // Tablist
  assert.equal(byId.get(`${TAB}:31`).text, 'tab "Overview" (selected)');
  assert.equal(byId.get(`${TAB}:32`).text, 'tab "Settings" @1/2');
  assert.equal(byId.get(`${TAB}:33`).text, 'tab "Settings" @2/2');

  // Row with 2 direct unnamed icon buttons + 1 unique link
  assert.equal(byId.get(`${TAB}:41`).text, 'button hint="row:Invoice #9" @1/2');
  assert.equal(byId.get(`${TAB}:42`).text, 'button hint="row:Invoice #9" @2/2');
  assert.equal(byId.get(`${TAB}:43`).text, 'link "Download PDF"');

  // Non-target container (region) untouched by M4
  assert.ok(!byId.get(`${TAB}:51`).text.includes('@1/2'));
  assert.ok(!byId.get(`${TAB}:52`).text.includes('@2/2'));

  // line.key stays stable for diffOutlineLines
  assert.equal(byId.get(`${TAB}:11`).key, `${TAB}:11`);
  const diff = diffOutlineLines(built.allLines, built.allLines);
  assert.equal(diff.added.length + diff.changed.length + diff.removed.length, 0);
});

// ============================================================================
// 3. I5-R2 #7 & #8: QR Login Detection, SSO QR Iframe & Hidden <input type="file"> Wrapper
// ============================================================================

test('3a. I5-R2 #7: QR login cues set qrLoginDetected:true in buildOutline & budgetBrowserOutline while normal/hidden text does not false-positive', async () => {
  assert.ok(QR_LOGIN_CUE_RE instanceof RegExp);

  const positiveCues = [
    '微信扫码登录',
    '使用二维码登录',
    '请使用微信扫码确认',
    '钉钉扫码快速进入',
    '飞书扫码授权',
    'Scan QR code with your phone',
    'Please scan this QR code to continue',
    'QR code login',
    'Use QR code to login',
  ];
  for (const cue of positiveCues) {
    const built = buildOutline([
      { nodeId: 'r', role: { value: 'RootWebArea' }, name: { value: 'Sign In' }, childIds: ['t'] },
      { nodeId: 't', backendDOMNodeId: 1, role: { value: 'StaticText' }, name: { value: cue } },
    ], idOf, 100);
    assert.equal(built.qrLoginDetected, true, `cue "${cue}" must set qrLoginDetected=true`);
    const budgeted = await budgetBrowserOutline(built, {
      header: `tab ${TAB} · Chrome · "Sign In" · https://sso.example/login`,
      maxLines: 50,
      save: null,
    });
    assert.equal(budgeted.qrLoginDetected, true, `budgetBrowserOutline must propagate qrLoginDetected for "${cue}"`);
    assert.equal(budgeted.meta.qrLoginDetected, true, `budgetBrowserOutline.meta must propagate qrLoginDetected for "${cue}"`);
  }

  // Normal non-QR page -> qrLoginDetected omitted / falsy
  const cleanBuilt = buildOutline([
    { nodeId: 'r', role: { value: 'RootWebArea' }, name: { value: 'Settings' }, childIds: ['h', 'b'] },
    { nodeId: 'h', backendDOMNodeId: 1, role: { value: 'heading' }, name: { value: 'Account Preferences' } },
    { nodeId: 'b', backendDOMNodeId: 2, role: { value: 'button' }, name: { value: 'Save Changes' } },
  ], idOf, 100);
  assert.equal(cleanBuilt.qrLoginDetected, undefined);

  // Visually hidden QR cue MUST NOT trigger qrLoginDetected
  const hiddenBuilt = buildOutline([
    { nodeId: 'r', role: { value: 'RootWebArea' }, name: { value: 'Article' }, childIds: ['hid', 'vis'] },
    { nodeId: 'hid', backendDOMNodeId: 1, role: { value: 'StaticText' }, name: { value: '微信扫码登录' }, dshVisuallyHidden: true },
    { nodeId: 'vis', backendDOMNodeId: 2, role: { value: 'StaticText' }, name: { value: 'Regular news content' } },
  ], idOf, 100);
  assert.equal(hiddenBuilt.qrLoginDetected, undefined, 'hidden QR text must not trigger qrLoginDetected');
});

test('3b. I5-R2 #8: fileUploadWrapperBackendNodeIds annotates (file upload) on button, generic div, and label wrappers without duplicating native file inputs', () => {
  const nodes = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Submit Resume' }, childIds: ['btn-wrap', 'div-wrap', 'lbl-wrap', 'native-file', 'plain-btn'] },
    // Visible <button> triggering hidden <input type="file">
    { nodeId: 'btn-wrap', backendDOMNodeId: 301, role: { value: 'button' }, name: { value: '上传简历' } },
    // Transparent <div> wrapper containing StaticText + hidden <input type="file">
    { nodeId: 'div-wrap', backendDOMNodeId: 302, role: { value: 'generic' }, childIds: ['div-wrap-t'] },
    { nodeId: 'div-wrap-t', role: { value: 'StaticText' }, name: { value: '点击选择附件' } },
    // Transparent <label> wrapper
    { nodeId: 'lbl-wrap', backendDOMNodeId: 303, role: { value: 'LabelText' }, name: { value: 'Upload Avatar' } },
    // Already-native <input type="file"> also included in wrapper set -> must NOT double-tag
    { nodeId: 'native-file', backendDOMNodeId: 304, role: { value: 'button' }, name: { value: 'Choose File' }, value: { value: 'No file chosen' } },
    // Ordinary non-upload button -> untouched
    { nodeId: 'plain-btn', backendDOMNodeId: 305, role: { value: 'button' }, name: { value: 'Submit Form' } },
  ];

  const built = buildOutline(nodes, idOf, 200, {
    fileUploadWrapperBackendNodeIds: new Set([301, 302, 303, 304]),
  });
  const rendered = renderOutline(built.allLines);

  assert.ok(rendered.includes(`[${TAB}:301] button "上传简历" (file upload)`), rendered);
  assert.ok(rendered.includes(`[${TAB}:302] generic "点击选择附件" (file upload)`), `transparent div wrapper must keep [id] and fold text:\n${rendered}`);
  assert.ok(rendered.includes(`[${TAB}:303] LabelText "Upload Avatar" (file upload)`), `transparent label wrapper must keep [id]:\n${rendered}`);
  assert.ok(rendered.includes(`[${TAB}:304] button "Choose File" (file upload)`), rendered);
  assert.ok(!rendered.includes('(file upload, file upload)'), `must never duplicate (file upload):\n${rendered}`);
  assert.ok(rendered.includes(`[${TAB}:305] button "Submit Form"`));
  assert.ok(!rendered.includes('Submit Form" (file upload)'));
  assert.equal(built.allLines.find(l => l.id === `${TAB}:302`).actionable, true);
  assert.equal(built.allLines.find(l => l.id === `${TAB}:302`).fileUpload, true);
});

test('3c. I5-R2 #7: BrowserFrames detects SSO/QR cross-origin iframe hosts on frameCoverage while preserving cross_origin_frame unreadReason', async () => {
  assert.ok(Array.isArray(SSO_QR_IFRAME_HOSTS) && SSO_QR_IFRAME_HOSTS.length >= 5);
  assert.equal(typeof runBounded, 'function');

  // Unit check detectSsoQrFrameHost across all required hosts/patterns + negative controls
  const expectedMatches = [
    ['https://open.weixin.qq.com/connect/qrconnect?appid=wx123&redirect_uri=https://app.test', 'open.weixin.qq.com'],
    ['https://login.dingtalk.com/oauth2/challenge.htm?client_id=abc', 'login.dingtalk.com'],
    ['https://passport.feishu.cn/suite/passport/page/login/?app_id=cli_1', 'passport.feishu.cn'],
    ['https://sso.corp.example/oauth/qrconnect?token=secret123', 'sso.corp.example'],
    ['https://qrconnect.vendor.example/embed', 'qrconnect.vendor.example'],
    ['https://login.wx.qq.com/qrcode/xyz', 'login.wx.qq.com'],
    ['https://open.work.weixin.qq.com/wwopen/sso/qrConnect?appid=ww1', 'open.work.weixin.qq.com'],
  ];
  for (const [url, host] of expectedMatches) {
    assert.equal(detectSsoQrFrameHost(url), host, `expected ${host} for ${url}`);
  }
  assert.equal(detectSsoQrFrameHost('https://ads.thirdparty.test/banner'), null);
  assert.equal(detectSsoQrFrameHost('https://evil.test/?next=https://open.weixin.qq.com/connect/qrconnect'), null, 'query param must not spoof host/path');
  assert.equal(detectSsoQrFrameHost('about:blank'), null);

  // Full BrowserFrames refresh() + readAX() simulation with mock CDP (strictly headless, zero browser windows)
  const runMockFrameScenario = async ({ childFrames = [], targetInfos = [] }) => {
    const lane = {
      env: {},
      session: async () => 'root-sid',
      isAllowedInTabBrowser: url => ({ allowed: url.startsWith('https://app.example/') }),
    };
    const frames = new BrowserFrames(lane);
    const tab = {
      key: TAB,
      url: 'https://app.example/login',
      mainFrameId: 'main-f',
      sessionId: 'root-sid',
      browser: {
        allowedSite: 'app.example',
        cdp: {
          send: async (method) => {
            if (method === 'Target.getTargets') return { targetInfos };
            if (method === 'Page.getFrameTree') {
              return {
                frameTree: {
                  frame: { id: 'main-f', loaderId: 'L1', url: 'https://app.example/login' },
                  childFrames,
                },
              };
            }
            if (method === 'Accessibility.getFullAXTree') {
              return {
                nodes: [
                  { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Login' }, childIds: ['2'] },
                  { nodeId: '2', backendDOMNodeId: 10, role: { value: 'heading' }, name: { value: 'Sign in' } },
                ],
              };
            }
            return {};
          },
        },
      },
    };
    const ax = await frames.readAX(tab, {});
    return { tab, ax };
  };

  // Case 1: Inline childFrame with WeChat QR iframe -> ssoQrIframeDetected=true, ssoQrHost='open.weixin.qq.com', unreadReasons=['cross_origin_frame']
  const wechat = await runMockFrameScenario({
    childFrames: [
      { frame: { id: 'qr-wx', parentId: 'main-f', loaderId: 'L2', url: 'https://open.weixin.qq.com/connect/qrconnect?appid=wx999&access_token=topsecret' } },
    ],
  });
  assert.equal(wechat.ax.coverage.ssoQrIframeDetected, true);
  assert.equal(wechat.ax.coverage.ssoQrHost, 'open.weixin.qq.com');
  assert.deepEqual(wechat.ax.coverage.unreadReasons, ['cross_origin_frame'], 'must preserve cross_origin_frame unreadReason for locate() policy');
  assert.equal(wechat.ax.coverage.unread, 1);
  assert.equal(wechat.tab.frameCoverage.ssoQrIframeDetected, true);
  assert.equal(wechat.tab.frameCoverage.ssoQrHost, 'open.weixin.qq.com');

  // Case 2: OOPIF child target (discovered via Target.getTargets) with Feishu SSO QR iframe
  const feishu = await runMockFrameScenario({
    targetInfos: [
      { type: 'iframe', targetId: 'oopif-fs', parentFrameId: 'main-f', url: 'https://passport.feishu.cn/suite/passport/page/login/?app_id=cli_1' },
    ],
  });
  assert.equal(feishu.ax.coverage.ssoQrIframeDetected, true);
  assert.equal(feishu.ax.coverage.ssoQrHost, 'passport.feishu.cn');
  assert.deepEqual(feishu.ax.coverage.unreadReasons, ['cross_origin_frame']);

  // Case 3: Non-SSO cross-origin ad iframe -> ssoQrIframeDetected & ssoQrHost MUST stay absent!
  const adFrame = await runMockFrameScenario({
    childFrames: [
      { frame: { id: 'ad-1', parentId: 'main-f', loaderId: 'L3', url: 'https://ads.thirdparty.test/banner' } },
    ],
  });
  assert.deepEqual(adFrame.ax.coverage.unreadReasons, ['cross_origin_frame']);
  assert.equal('ssoQrIframeDetected' in adFrame.ax.coverage, false, 'non-SSO cross-origin iframe must not set ssoQrIframeDetected');
  assert.equal('ssoQrHost' in adFrame.ax.coverage, false, 'non-SSO cross-origin iframe must not set ssoQrHost');

  // Case 4: buildCoverageMeta + budgetBrowserOutline propagate ssoQrIframeDetected -> qrLoginDetected
  const covMeta = buildCoverageMeta({
    scope: 'full',
    totalLines: 2,
    keptLines: 2,
    frames: wechat.ax.coverage,
  });
  assert.equal(covMeta.frames.ssoQrIframeDetected, true);
  assert.equal(covMeta.frames.ssoQrHost, 'open.weixin.qq.com');
  assert.deepEqual(covMeta.frames.unreadReasons, ['cross_origin_frame']);

  const budgetedFromIframe = await budgetBrowserOutline(
    [{ key: `${TAB}:10`, id: `${TAB}:10`, depth: 0, role: 'heading', text: 'heading "Sign in"' }],
    {
      header: `tab ${TAB} · Chrome · "Login" · https://app.example/login`,
      coverage: covMeta,
      maxLines: 50,
      save: null,
    },
  );
  assert.equal(budgetedFromIframe.qrLoginDetected, true, 'SSO QR iframe coverage should signal qrLoginDetected in budgetBrowserOutline');
  assert.equal(budgetedFromIframe.meta.qrLoginDetected, true);
});

// ============================================================================
// 4. I5-R4 Rank 6: BrowserLoopGuard Bounded _tabs LRU (128) & postOutlineSkipped
// ============================================================================

test('4a. I5-R4 Rank 6: BrowserLoopGuard enforces maxTabs=128 true LRU eviction over 500+ tabs without breaking LOOP_GUARD_DEFAULTS', () => {
  // Strict backward compatibility of LOOP_GUARD_DEFAULTS & factory exports
  assert.deepEqual(LOOP_GUARD_DEFAULTS, {
    ringSize: 8,
    warnThreshold: 2,
    breakThreshold: 3,
    pingPongCycles: 2,
  });
  assert.equal(LOOP_GUARD_DEFAULT_MAX_TABS, 128);

  const guard = createBrowserLoopGuard();
  assert.ok(guard instanceof BrowserLoopGuard);
  assert.equal(guard.maxTabs, 128);
  assert.ok(createLoopGuard() instanceof BrowserLoopGuard);

  const state = { url: 'https://app.example/work', docVersion: 1, outlineHash: computeOutlineHash(['button "Go"']) };

  // Record 520 distinct tabs: _tabs.size MUST never exceed 128!
  for (let i = 0; i < 520; i++) {
    guard.recordAction({
      tabKey: `tab-${i}`,
      action: 'click',
      targetKey: `btn-${i}`,
      beforeState: state,
      afterState: state,
    });
    assert.ok(guard._tabs.size <= 128, `_tabs.size exceeded 128 at i=${i}: ${guard._tabs.size}`);
  }
  assert.equal(guard._tabs.size, 128, 'after 520 tabs, _tabs.size must be capped at 128');
  // Oldest tabs (0..391) evicted; newest 128 (392..519) retained
  assert.equal(guard.getTabState('tab-0').size, 0, 'oldest tab-0 must be evicted');
  assert.equal(guard.getTabState('tab-391').size, 0, 'tab-391 must be evicted');
  assert.equal(guard.getTabState('tab-392').size, 1, 'tab-392 must be retained');
  assert.equal(guard.getTabState('tab-519').size, 1, 'newest tab-519 must be retained');

  // Verify true LRU (not mere FIFO) with maxTabs: 3
  const lruGuard = createBrowserLoopGuard({ maxTabs: 3 });
  assert.equal(lruGuard.maxTabs, 3);
  for (const tk of ['tA', 'tB', 'tC']) {
    lruGuard.recordAction({ tabKey: tk, action: 'click', targetKey: 'btn', beforeState: state, afterState: state });
  }
  assert.deepEqual([...lruGuard._tabs.keys()], ['tA', 'tB', 'tC']);

  // Touch tA via preCheck -> promotes tA to most-recently-used: [tB, tC, tA]
  assert.equal(lruGuard.preCheck({ tabKey: 'tA', action: 'click', targetKey: 'btn', ...state }).allowed, true);
  assert.deepEqual([...lruGuard._tabs.keys()], ['tB', 'tC', 'tA']);

  // Insert tD -> MUST evict tB (LRU), NOT tA!
  lruGuard.recordAction({ tabKey: 'tD', action: 'click', targetKey: 'btn', beforeState: state, afterState: state });
  assert.equal(lruGuard._tabs.size, 3);
  assert.deepEqual([...lruGuard._tabs.keys()], ['tC', 'tA', 'tD']);
  assert.equal(lruGuard.getTabState('tB').size, 0, 'least-recently-used tB must be evicted');
  assert.equal(lruGuard.getTabState('tA').size, 1, 'recently-accessed tA must survive eviction');
});

test('4b. I5-R4 Rank 6: postOutlineSkipped:true / observeAfter:"none" on recordAction & recordAfter does NOT count as noVisibleEffect or trip loop breaker', () => {
  const guard = createBrowserLoopGuard();
  const state = { url: 'https://app.example/batch', docVersion: 2, outlineHash: computeOutlineHash(['button "Add"']) };

  // 5 consecutive clicks with postOutlineSkipped: true on recordAction -> NEVER noVisibleEffect, NEVER loopDetected, NEVER breaks!
  for (let i = 0; i < 5; i++) {
    assert.equal(guard.preCheck({ tabKey: 'fast', action: 'click', targetKey: 'btn-add', ...state }).allowed, true);
    const res = guard.recordAction({
      tabKey: 'fast',
      action: 'click',
      targetKey: 'btn-add',
      beforeState: state,
      afterState: state,
      postOutlineSkipped: true,
    });
    assert.equal(res.noVisibleEffect, false, `iter ${i}: postOutlineSkipped must not count as noVisibleEffect`);
    assert.equal(res.postOutlineSkipped, true);
    assert.equal(res.loopDetected, false);
    assert.equal(res.repeatCount, 0);
  }
  assert.equal(guard.getTabState('fast').size, 0, 'skipped outline diff must not pollute loop ring');
  assert.equal(guard.preCheck({ tabKey: 'fast', action: 'click', targetKey: 'btn-add', ...state }).allowed, true);

  // Also test afterState.postOutlineSkipped: true and observeAfter: 'none' on recordAfter
  const rAfterState = guard.recordAfter({
    tabKey: 'fast',
    action: 'click',
    targetKey: 'btn-add',
    beforeState: state,
    afterState: { ...state, postOutlineSkipped: true },
  });
  assert.equal(rAfterState.noVisibleEffect, false);
  assert.equal(rAfterState.postOutlineSkipped, true);

  const rObserveNone = guard.recordAction({
    tabKey: 'fast',
    action: 'click',
    targetKey: 'btn-add',
    beforeState: state,
    afterState: state,
    observeAfter: 'none',
  });
  assert.equal(rObserveNone.noVisibleEffect, false);
  assert.equal(rObserveNone.postOutlineSkipped, true);

  // Normal unskipped identical clicks STILL count as noVisibleEffect and trip the circuit breaker!
  for (let i = 1; i <= 3; i++) {
    const r = guard.recordAction({
      tabKey: 'normal',
      action: 'click',
      targetKey: 'btn-dead',
      beforeState: state,
      afterState: state,
    });
    assert.equal(r.noVisibleEffect, true);
    assert.equal(r.repeatCount, i);
  }
  const blocked = guard.preCheck({ tabKey: 'normal', action: 'click', targetKey: 'btn-dead', ...state });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.code, LOOP_CIRCUIT_BREAKER_CODE);
});

// ============================================================================
// Runner
// ============================================================================

let passed = 0;
let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL: ${name}\n`, err);
    failed++;
  }
}

console.log(`\nSummary: ${passed}/${tests.length} v7-iter5-w02-outline-frames tests passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
