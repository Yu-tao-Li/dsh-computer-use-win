// Iteration 5 W08 verification suite:
// 1. Live Semantic Locator Cache (mcp/locator-cache.mjs):
//    - Browser URL path normalization & desktop canonical app key normalization
//    - Strict write gate (rejecting dynamic IDs/classes, uia:rt:*, coordinates, count !== 1,
//      unconfirmed hits, sensitive/password/OTP/payment/Class-A controls)
//    - 7-day TTL expiry, 500-entry LRU bound & recency promotion
//    - Fail-closed verifyOrEvict (count !== 1, !visible, stateMismatch, rowMismatch / expectRow)
//    - invalidateOnMismatch, invalidateScope, and getStats
// 2. StateGraph I5-R3 M6/M7 support (mcp/state-graph.mjs):
//    - isDestructiveBurstLabel positive & negative cases (EN, CJK, camelCase, snake_case)
//    - clearDeadEnds & recordTransition compatibility with Wave-4D checkStateGraphDeadEndOrCycle
import assert from 'node:assert/strict';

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
  normalizeDesktopAppKey,
  validateCacheableAnchor,
} from '../mcp/locator-cache.mjs';

import {
  STATE_CYCLE_DETECTED,
  createStateGraph,
  isDestructiveBurstLabel,
  isIrreversibleActionLabel,
} from '../mcp/state-graph.mjs';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// ============================================================================
// 1. Browser URL Path Normalization & Desktop Canonical Key Normalization
// ============================================================================

test('buildLocatorCacheKey normalizes browser URLs (/orders/98765 === /orders/12345, UUID -> :uuid) with zero query/hash/credential leakage', () => {
  assert.deepEqual(LOCATOR_CACHE_DEFAULTS, {
    maxEntries: 500,
    ttlMs: 7 * 24 * 60 * 60 * 1000,
  });
  assert.deepEqual(BROWSER_CACHEABLE_STRATEGIES, ['testAttr', 'aria', 'id']);
  assert.deepEqual(DESKTOP_CACHEABLE_STRATEGIES, ['automationId', 'controlType_name']);

  const k1 = buildLocatorCacheKey({
    lane: 'browser',
    url: 'https://alice:hunter2@Shop.Example.COM:443/orders/98765?token=sk-live-secret&utm_source=mail#top',
    target: { role: 'button', name: 'Track Order' },
  });
  const k2 = buildLocatorCacheKey({
    lane: 'browser',
    url: 'https://shop.example.com/orders/12345/?page=2#details',
    target: { name: 'Track Order', role: 'button' },
  });

  assert.ok(k1 && k2);
  assert.equal(k1.lane, 'browser');
  assert.equal(k1.origin, 'https://shop.example.com');
  assert.equal(k1.pathPattern, '/orders/:id');
  assert.equal(k1.scopeKey, 'https://shop.example.com/orders/:id');
  assert.equal(k1.key, k2.key, '/orders/98765 and /orders/12345 must collapse to identical cache key');

  // Zero leakage of credentials, query params, hash fragments, or numeric IDs
  for (const leaked of ['alice', 'hunter2', 'token', 'sk-live-secret', 'utm_source', 'top', '98765', '12345']) {
    assert.equal(k1.key.includes(leaked), false, `cache key must not leak "${leaked}"`);
    assert.equal(k1.scopeKey.includes(leaked), false, `scopeKey must not leak "${leaked}"`);
  }

  // UUID path segments generalize to :uuid while preserving static API version segments (v2)
  const u1 = buildLocatorCacheKey({
    url: 'https://api.example.org/v2/items/550e8400-e29b-41d4-a716-446655440000/reviews/42?auth=jwt',
    target: { role: 'link', name: 'View Review' },
  });
  const u2 = buildLocatorCacheKey({
    url: 'https://api.example.org/v2/items/123E4567-E89B-12D3-A456-426614174000/reviews/999',
    target: { role: 'link', name: 'View Review' },
  });
  assert.equal(u1.pathPattern, '/v2/items/:uuid/reviews/:id');
  assert.equal(u1.key, u2.key);

  // Sensitive reset/verify path token segments collapse to :token
  assert.equal(normalizeBrowserPathPattern('/reset/AbCd1234EfGh5678'), '/reset/:token');

  // Non-http(s) URLs fail closed
  assert.equal(buildLocatorCacheKey({ url: 'about:blank', target: { name: 'OK' } }), null);
  assert.equal(buildLocatorCacheKey({ url: 'javascript:alert(1)', target: { name: 'OK' } }), null);
  assert.equal(buildLocatorCacheKey({ url: 'file:///C:/Users/alice/secret.html', target: { name: 'OK' } }), null);
});

test('buildLocatorCacheKey normalizes desktop canonical app keys and NEVER uses volatile window titles', () => {
  const n1 = buildLocatorCacheKey({
    lane: 'desktop',
    processName: 'Notepad.exe',
    windowTitle: 'Q4_Confidential_Draft.txt* - Notepad',
    windowHandle: 1001,
    pid: 4242,
    target: { controlType: 'Button', name: 'Find Next' },
  });
  const n2 = buildLocatorCacheKey({
    lane: 'desktop',
    imagePath: 'C:\\Windows\\System32\\notepad.exe',
    windowTitle: 'Untitled - Notepad',
    windowHandle: 9999,
    pid: 8888,
    target: { name: 'Find Next', controlType: 'button' },
  });
  const n3 = buildLocatorCacheKey({
    lane: 'desktop',
    appKey: 'win:notepad',
    target: { controlType: 'Button', name: 'Find Next' },
  });

  assert.ok(n1 && n2 && n3);
  assert.equal(n1.scopeKey, 'win:notepad');
  assert.equal(n1.appKey, 'win:notepad');
  assert.equal(n1.key, n2.key);
  assert.equal(n1.key, n3.key);
  assert.equal(n1.key.includes('Confidential'), false, 'volatile windowTitle must never appear in desktop key');
  assert.equal(n1.key.includes('1001'), false, 'HWND must never appear in desktop key');

  assert.equal(normalizeDesktopAppKey('Explorer.EXE'), 'win:explorer');
  assert.equal(normalizeDesktopAppKey('C:\\Windows\\System32\\calc.exe'), 'win:calc');
  assert.equal(normalizeDesktopAppKey('et.exe'), 'win:wps#et');
  assert.equal(normalizeDesktopAppKey('win:wpsoffice#wpp'), 'win:wps#wpp');
  assert.equal(normalizeDesktopAppKey('WeChatAppEx.exe'), 'win:wechat');

  // ApplicationFrameHost without concrete UWP child process fails closed (never uses title)
  assert.equal(
    normalizeDesktopAppKey({ processName: 'ApplicationFrameHost.exe', windowTitle: 'Calculator' }),
    '',
  );
  assert.equal(
    normalizeDesktopAppKey({
      processName: 'ApplicationFrameHost.exe',
      uwpProcessName: 'CalculatorApp.exe',
      windowTitle: 'Calculator',
    }),
    'win:calculatorapp',
  );
});

// ============================================================================
// 2. Strict Write Gate (High-Stability Whitelist & Hard Rejections)
// ============================================================================

test('recordConfirmedHit accepts high-stability non-dynamic browser & desktop anchors and strips incidental geometry', () => {
  let nowMs = 1_700_000_000_000;
  const cache = createLiveLocatorCache({ now: () => nowMs });
  assert.ok(cache instanceof LiveLocatorCache);

  // 1) Browser testAttr ([data-testid] and [data-test])
  const rTestId = cache.recordConfirmedHit({
    lane: 'browser',
    url: 'https://shop.example.com/orders/12345',
    target: { role: 'button', name: 'Track Order' },
    anchor: { strategy: 'testAttr', expr: '[data-testid="order-track-btn"]', x: 420, y: 180 },
    matchCount: 1,
    confirmed: true,
    sensitive: false,
    classA: false,
  });
  assert.equal(rTestId.cached, true);
  assert.equal(rTestId.stabilityScore, 95);
  assert.deepEqual(rTestId.anchor, {
    strategy: 'testAttr',
    attr: 'data-testid',
    value: 'order-track-btn',
    expr: '[data-testid="order-track-btn"]',
  });
  assert.equal('x' in rTestId.anchor, false, 'cached anchor must never retain coordinates');
  assert.equal('y' in rTestId.anchor, false);

  // Cross-order lookup hits on normalized path pattern!
  const hitCrossOrder = cache.lookup({
    lane: 'browser',
    url: 'https://shop.example.com/orders/98765?ref=email',
    target: { role: 'button', name: 'Track Order' },
  });
  assert.equal(hitCrossOrder.hit, true);
  assert.equal(hitCrossOrder.hitCount, 1);
  assert.equal(hitCrossOrder.stabilityScore, 95);
  assert.equal(hitCrossOrder.anchor.expr, '[data-testid="order-track-btn"]');

  // 2) Browser [data-test]
  const rDataTest = cache.recordConfirmedHit({
    lane: 'browser',
    url: 'https://shop.example.com/catalog',
    target: { role: 'textbox', name: 'Search' },
    anchor: '[data-test="catalog-search-input"]',
    matchCount: 1,
    confirmed: true,
  });
  assert.equal(rDataTest.cached, true);
  assert.equal(rDataTest.anchor.attr, 'data-test');

  // 3) Browser aria role + exact name
  const rAria = cache.recordConfirmedHit({
    lane: 'browser',
    url: 'https://shop.example.com/catalog',
    target: { role: 'button', name: 'Next Page' },
    anchor: { strategy: 'aria', role: 'button', name: 'Next Page', exact: true },
    matchCount: 1,
    confirmed: true,
  });
  assert.equal(rAria.cached, true);
  assert.equal(rAria.stabilityScore, 88);
  assert.equal(rAria.anchor.strategy, 'aria');
  assert.equal(rAria.anchor.exact, true);

  // 4) Browser non-dynamic #id
  const rId = cache.recordConfirmedHit({
    lane: 'browser',
    url: 'https://shop.example.com/catalog',
    target: { role: 'button', name: 'Display Settings' },
    anchor: { strategy: 'id', expr: '#display-settings-btn' },
    matchCount: 1,
    confirmed: true,
  });
  assert.equal(rId.cached, true);
  assert.equal(rId.stabilityScore, 85);
  assert.equal(rId.anchor.expr, '#display-settings-btn');

  // 5) Desktop non-dynamic automationId
  const rAid = cache.recordConfirmedHit({
    lane: 'desktop',
    processName: 'calc.exe',
    windowTitle: 'Calculator',
    target: { controlType: 'Button', name: 'Five' },
    anchor: { strategy: 'automationId', automationId: 'num5Button', controlType: 'Button' },
    matchCount: 1,
    confirmed: true,
  });
  assert.equal(rAid.cached, true);
  assert.equal(rAid.stabilityScore, 94);
  assert.equal(rAid.anchor.automationId, 'num5Button');

  // 6) Desktop controlType + exact name
  const rCtName = cache.recordConfirmedHit({
    lane: 'desktop',
    appKey: 'win:notepad',
    target: { controlType: 'Button', name: 'Find Next' },
    anchor: { controlType: 'Button', name: 'Find Next', exact: true },
    matchCount: 1,
    confirmed: true,
  });
  assert.equal(rCtName.cached, true);
  assert.equal(rCtName.stabilityScore, 84);
  assert.equal(rCtName.anchor.strategy, 'controlType_name');
});

test('recordConfirmedHit strictly rejects dynamic IDs/classes, uia:rt:*, coordinates, count !== 1, unconfirmed, and sensitive/Class-A controls', () => {
  const cache = createLiveLocatorCache();
  const baseBrowser = {
    lane: 'browser',
    url: 'https://app.example.test/dashboard',
    target: { role: 'button', name: 'Filter Results' },
    matchCount: 1,
    confirmed: true,
  };
  const baseDesktop = {
    lane: 'desktop',
    appKey: 'win:notepad',
    target: { controlType: 'Button', name: 'Find Next' },
    matchCount: 1,
    confirmed: true,
  };

  // Direct detector sanity checks
  for (const dynId of [
    'css-a9f3c2',
    'css-1a2b3c',
    ':r1k:',
    ':r1a:',
    '_r_2b_',
    'ember123',
    '550e8400-e29b-41d4-a716-446655440000',
    'uia:rt:42-101',
    '12345',
    'mui-99',
    'radix-:r1a:',
    'Button_a9f3c2',
    'card-9f3c2a',
  ]) {
    assert.equal(isDynamicAnchorId(dynId), true, `${dynId} must be detected as dynamic`);
  }
  assert.equal(isDynamicAnchorId('order-track-btn'), false);
  assert.equal(isDynamicAnchorId('FindNextButton'), false);
  assert.equal(isDynamicCssClass('css-a9f3c2'), true);
  assert.equal(isDynamicCssClass('sc-AbCdE'), true);

  // 1) Dynamic browser IDs & classes (including CSS-escaped :r1k: and dynamic testid values)
  const rejectedBrowserAnchors = [
    { label: 'id css-a9f3c2', anchor: { strategy: 'id', expr: '#css-a9f3c2' } },
    { label: 'compound id+dynamic class', anchor: { strategy: 'id', expr: '#order-btn.css-a9f3c2' } },
    { label: 'id css-1a2b3c', anchor: { strategy: 'id', id: 'css-1a2b3c' } },
    { label: 'id :r1k:', anchor: { strategy: 'id', expr: '#:r1k:' } },
    { label: 'CSS-escaped :r1k:', anchor: { strategy: 'id', expr: '#\\:r1k\\:' } },
    { label: 'id ember123', anchor: { strategy: 'id', expr: '#ember123' } },
    { label: 'id UUID', anchor: { strategy: 'id', id: '550e8400-e29b-41d4-a716-446655440000' } },
    { label: 'id uia:rt:*', anchor: { strategy: 'id', id: 'uia:rt:42-101' } },
    { label: 'dynamic testAttr value', anchor: { strategy: 'testAttr', expr: '[data-testid="css-a9f3c2"]' } },
    { label: 'UUID testAttr value', anchor: { strategy: 'testAttr', expr: '[data-testid="550e8400-e29b-41d4-a716-446655440000"]' } },
    { label: 'dynamic CSS class selector', anchor: { strategy: 'css', expr: '.css-a9f3c2' } },
    { label: 'xpath selector', anchor: { strategy: 'xpath', expr: '//button[2]' } },
    { label: 'aria exact:false', anchor: { strategy: 'aria', role: 'button', name: 'Filter', exact: false } },
    { label: 'aria missing role', anchor: { strategy: 'aria', name: 'Filter', exact: true } },
    { label: 'aria dynamic badge text', anchor: { strategy: 'aria', role: 'button', name: 'Inbox (14)', exact: true } },
    { label: 'raw coordinates obj', anchor: { x: 250, y: 400 } },
    { label: 'coord strategy', anchor: { strategy: 'coordinates', x: 250, y: 400 } },
    { label: 'coord string', anchor: 'coord:250,400' },
    { label: 'ephemeral browser elementId', anchor: { elementId: 't1a2b:57' } },
  ];

  for (const tc of rejectedBrowserAnchors) {
    const res = cache.recordConfirmedHit({ ...baseBrowser, anchor: tc.anchor });
    assert.equal(res.cached, false, `browser anchor "${tc.label}" must be rejected`);
  }

  // 2) Dynamic / ephemeral desktop anchors & coordinates
  const rejectedDesktopAnchors = [
    { label: 'uia:rt:42-101 automationId', anchor: { strategy: 'automationId', automationId: 'uia:rt:42-101' } },
    { label: 'uia:rt:* elementId', anchor: { elementId: 'uia:rt:42-101-7' } },
    { label: 'uia:rt:* raw string', anchor: 'uia:rt:42-101' },
    { label: 'numeric automationId', anchor: { automationId: '10042' } },
    { label: 'indexed btn_42 automationId', anchor: { automationId: 'btn_42' } },
    { label: 'UUID automationId', anchor: { automationId: '550e8400-e29b-41d4-a716-446655440000' } },
    { label: 'desktop coordinates', anchor: { x: 500, y: 300 } },
    { label: 'desktop ocr strategy', anchor: { strategy: 'ocr', x: 500, y: 300 } },
    { label: 'desktop controlType_name exact:false', anchor: { controlType: 'Button', name: 'Find Next', exact: false } },
    { label: 'desktop name only without controlType', anchor: { name: 'Find Next' } },
  ];

  for (const tc of rejectedDesktopAnchors) {
    const res = cache.recordConfirmedHit({ ...baseDesktop, anchor: tc.anchor });
    assert.equal(res.cached, false, `desktop anchor "${tc.label}" must be rejected`);
  }

  // 3) Multi-match (count !== 1) & unconfirmed hits
  const goodAnchor = { strategy: 'testAttr', expr: '[data-testid="filter-btn"]' };
  assert.equal(cache.recordConfirmedHit({ ...baseBrowser, anchor: goodAnchor, matchCount: 2 }).cached, false);
  assert.equal(cache.recordConfirmedHit({ ...baseBrowser, anchor: goodAnchor, matchCount: 0 }).cached, false);
  assert.equal(cache.recordConfirmedHit({ ...baseBrowser, anchor: goodAnchor, matchCount: undefined }).cached, false);
  assert.equal(cache.recordConfirmedHit({ ...baseBrowser, anchor: goodAnchor, confirmed: false }).cached, false);
  assert.equal(cache.recordConfirmedHit({ ...baseBrowser, anchor: goodAnchor, confirmed: undefined }).cached, false);

  // 4) Sensitive (password / OTP / card) & Class-A controls (explicit and implicit)
  const sensitiveOrClassACases = [
    { label: 'explicit sensitive:true', entry: { ...baseBrowser, anchor: goodAnchor, sensitive: true } },
    { label: 'explicit classA:true', entry: { ...baseBrowser, anchor: goodAnchor, classA: true } },
    { label: 'explicit isPassword:true', entry: { ...baseBrowser, anchor: goodAnchor, isPassword: true } },
    {
      label: 'password inputType',
      entry: {
        ...baseBrowser,
        target: { role: 'textbox', name: 'Account field' },
        anchor: { strategy: 'id', id: 'acct-field', inputType: 'password' },
      },
    },
    {
      label: 'OTP autocomplete',
      entry: {
        ...baseBrowser,
        target: { role: 'textbox', name: 'Security Input' },
        anchor: { strategy: 'id', id: 'sec-input', autocomplete: 'one-time-code' },
      },
    },
    {
      label: 'password label in testId',
      entry: {
        ...baseBrowser,
        target: { role: 'textbox', name: 'Enter secret' },
        anchor: { strategy: 'testAttr', expr: '[data-testid="userPasswordInput"]' },
      },
    },
    {
      label: 'CJK 验证码 field',
      entry: {
        ...baseBrowser,
        target: { role: 'textbox', name: '短信验证码' },
        anchor: { strategy: 'id', id: 'sms-code-box' },
      },
    },
    {
      label: 'payment Class-A button',
      entry: {
        ...baseBrowser,
        target: { role: 'button', name: 'Pay Now' },
        anchor: { strategy: 'testAttr', expr: '[data-testid="pay-now-btn"]' },
      },
    },
    {
      label: 'delete Class-A button',
      entry: {
        ...baseBrowser,
        target: { role: 'button', name: 'Delete Account' },
        anchor: { strategy: 'testAttr', expr: '[data-testid="delete-account"]' },
      },
    },
    {
      label: 'CJK 立即支付 Class-A button',
      entry: {
        ...baseBrowser,
        target: { role: 'button', name: '立即支付' },
        anchor: { strategy: 'id', id: 'confirm-btn' },
      },
    },
    {
      label: 'desktop PasswordBox controlType',
      entry: {
        ...baseDesktop,
        target: { controlType: 'PasswordBox', name: 'Key' },
        anchor: { automationId: 'PinEntryBox', controlType: 'PasswordBox' },
      },
    },
  ];

  for (const tc of sensitiveOrClassACases) {
    const res = cache.recordConfirmedHit(tc.entry);
    assert.equal(res.cached, false, `sensitive/Class-A case "${tc.label}" must NEVER be cached`);
    assert.equal(res.reason, 'sensitive_or_class_a');
  }

  // Raw string key carrying sensitive target is also blocked by defense-in-depth write gate
  const rawStrSensitive = cache.recordConfirmedHit(
    'browser|https://app.example.test/login|{"name":"Password","role":"textbox"}',
    { anchor: { strategy: 'id', id: 'login-field' }, matchCount: 1, confirmed: true },
  );
  assert.equal(rawStrSensitive.cached, false);
  assert.equal(rawStrSensitive.reason, 'sensitive_or_class_a');

  assert.equal(isSensitiveOrClassATarget({ target: { name: 'Track Order' } }).blocked, false);
  assert.equal(validateCacheableAnchor({ x: 10, y: 20 }, 'browser').valid, false);
  assert.equal(cache.getStats().size, 0, 'all rejected writes must leave cache completely empty');
  assert.ok(cache.getStats().rejectedWrites >= rejectedBrowserAnchors.length + rejectedDesktopAnchors.length);
});

// ============================================================================
// 3. TTL Expiry, 500-Entry LRU Bound, verifyOrEvict, Invalidation & Stats
// ============================================================================

test('lookup enforces 7-day TTL expiry and 500-entry LRU bound with recency promotion', () => {
  let nowMs = 10_000_000;
  const cache = createLiveLocatorCache({ now: () => nowMs });

  const ttlKey = {
    lane: 'browser',
    url: 'https://portal.example.org/docs/42',
    target: { role: 'button', name: 'Export CSV' },
  };
  const rec = cache.recordConfirmedHit({
    ...ttlKey,
    anchor: { strategy: 'testAttr', expr: '[data-testid="export-csv"]' },
    matchCount: 1,
    confirmed: true,
  });
  assert.equal(rec.cached, true);

  // Just before 7-day TTL -> still hits
  assert.equal(cache.lookup(ttlKey, { now: nowMs + LOCATOR_CACHE_DEFAULTS.ttlMs - 1 }).hit, true);

  // At 7-day TTL -> expired and evicted
  const expired = cache.lookup(ttlKey, { now: nowMs + LOCATOR_CACHE_DEFAULTS.ttlMs });
  assert.equal(expired.hit, false);
  assert.equal(expired.expired, true);
  assert.equal(expired.reason, 'ttl_expired');
  assert.equal(cache.getStats().size, 0);
  assert.equal(cache.getStats().ttlEvictions, 1);

  // 500-entry bounded LRU test:
  // Fill 500 entries (0..499), promote entry #0 via lookup(), insert entry #500 -> entry #1 must be evicted, #0 survives!
  const makeEntry = (i) => ({
    lane: 'desktop',
    appKey: 'win:notepad',
    target: { controlType: 'Button', name: `ToolAction ${String.fromCharCode(65 + (i % 26))}_${Math.floor(i / 26)}` },
    anchor: { strategy: 'automationId', automationId: `ToolActionButton_${i}` },
    matchCount: 1,
    confirmed: true,
  });

  for (let i = 0; i < 500; i++) {
    const r = cache.recordConfirmedHit(makeEntry(i));
    assert.equal(r.cached, true, `entry ${i} must cache cleanly`);
  }
  assert.equal(cache.getStats().size, 500);
  assert.equal(cache.getStats().lruEvictions, 0);

  // Promote entry 0 to MRU
  const promoted = cache.lookup(makeEntry(0));
  assert.equal(promoted.hit, true);
  assert.equal(promoted.hitCount, 1);

  // Insert 501st entry -> evicts entry 1 (the true LRU), keeps entry 0 and entry 500
  const overflow = cache.recordConfirmedHit(makeEntry(500));
  assert.equal(overflow.cached, true);
  assert.equal(cache.getStats().size, 500);
  assert.equal(cache.getStats().lruEvictions, 1);
  assert.equal(cache.lookup(makeEntry(0)).hit, true, 'MRU-promoted entry #0 must survive LRU eviction');
  assert.equal(cache.lookup(makeEntry(1)).hit, false, 'oldest untouched entry #1 must be evicted');
  assert.equal(cache.lookup(makeEntry(500)).hit, true, 'newly inserted entry #500 must be present');
});

test('verifyOrEvict immediately evicts fail-closed on count !== 1, !visible, stateMismatch, and rowMismatch (expectRow), plus invalidateOnMismatch & invalidateScope', () => {
  const cache = createLiveLocatorCache();

  const browserKey = {
    lane: 'browser',
    url: 'https://crm.example.com/orders/777',
    target: { role: 'button', name: 'Open Invoice' },
  };
  const desktopKey = {
    lane: 'desktop',
    appKey: 'win:explorer',
    target: { controlType: 'Button', name: 'Refresh' },
  };

  const seedBrowser = () => {
    const r = cache.recordConfirmedHit({
      ...browserKey,
      anchor: { strategy: 'testAttr', expr: '[data-testid="open-invoice"]' },
      matchCount: 1,
      confirmed: true,
    });
    assert.equal(r.cached, true);
  };

  // Valid live probe with matching expectRow keeps entry cached
  seedBrowser();
  const okProbe = cache.verifyOrEvict(browserKey, {
    count: 1,
    visible: true,
    stateMismatch: false,
    expectRow: 'ORD-9921',
    actualRow: 'Order ORD-9921 Shipped',
  });
  assert.equal(okProbe.ok, true);
  assert.equal(okProbe.verified, true);
  assert.equal(okProbe.evicted, false);
  assert.equal(okProbe.fallback, false);
  assert.equal(cache.lookup(browserKey).hit, true);

  // Case 1: count !== 1 (count: 0 and count: 2) -> instant eviction + fallback to locate
  for (const badCount of [0, 2]) {
    seedBrowser();
    const res = cache.verifyOrEvict(browserKey, { count: badCount, visible: true });
    assert.equal(res.ok, false);
    assert.equal(res.evicted, true);
    assert.equal(res.fallback, true);
    assert.equal(res.fallbackAction, 'locate');
    assert.equal(res.reason, 'count_mismatch');
    assert.equal(cache.lookup(browserKey).hit, false, `count=${badCount} must evict entry immediately`);
  }

  // Case 2: !visible -> instant eviction
  seedBrowser();
  const hiddenRes = cache.verifyOrEvict(browserKey, { count: 1, visible: false });
  assert.equal(hiddenRes.evicted, true);
  assert.equal(hiddenRes.fallback, true);
  assert.equal(hiddenRes.reason, 'not_visible');
  assert.equal(cache.lookup(browserKey).hit, false);

  // Case 3: stateMismatch -> instant eviction
  seedBrowser();
  const stateRes = cache.verifyOrEvict(browserKey, { count: 1, visible: true, stateMismatch: true });
  assert.equal(stateRes.evicted, true);
  assert.equal(stateRes.fallback, true);
  assert.equal(stateRes.reason, 'state_mismatch');
  assert.equal(cache.lookup(browserKey).hit, false);

  // Case 4a: explicit rowMismatch:true -> instant eviction
  seedBrowser();
  const rowFlagRes = cache.verifyOrEvict(browserKey, { count: 1, visible: true, rowMismatch: true });
  assert.equal(rowFlagRes.evicted, true);
  assert.equal(rowFlagRes.fallback, true);
  assert.equal(rowFlagRes.reason, 'row_mismatch');
  assert.equal(cache.lookup(browserKey).hit, false);

  // Case 4b: expectRow mismatch against actualRow -> instant eviction
  seedBrowser();
  const expectRowRes = cache.verifyOrEvict(browserKey, {
    count: 1,
    visible: true,
    expectRow: 'ORD-9921',
    actualRow: 'Order ORD-1002 Pending',
  });
  assert.equal(expectRowRes.evicted, true);
  assert.equal(expectRowRes.fallback, true);
  assert.equal(expectRowRes.reason, 'row_mismatch');
  assert.equal(cache.lookup(browserKey).hit, false);

  // Case 4c: expectRow passed without row confirmation -> fail-closed instant eviction
  seedBrowser();
  const unconfirmedRowRes = cache.verifyOrEvict(browserKey, {
    count: 1,
    visible: true,
    expectRow: 'ORD-9921',
  });
  assert.equal(unconfirmedRowRes.evicted, true);
  assert.equal(unconfirmedRowRes.reason, 'row_mismatch');
  assert.equal(cache.lookup(browserKey).hit, false);

  // Desktop verifyOrEvict failure instructs fallbackAction: 'find'
  cache.recordConfirmedHit({
    ...desktopKey,
    anchor: { strategy: 'controlType_name', controlType: 'Button', name: 'Refresh', exact: true },
    matchCount: 1,
    confirmed: true,
  });
  const deskEvict = cache.verifyOrEvict(desktopKey, { count: 0, visible: false });
  assert.equal(deskEvict.evicted, true);
  assert.equal(deskEvict.fallback, true);
  assert.equal(deskEvict.fallbackAction, 'find');
  assert.equal(cache.lookup(desktopKey).hit, false);

  // invalidateOnMismatch evicts only the mismatched key
  seedBrowser();
  const siblingKey = {
    lane: 'browser',
    url: 'https://crm.example.com/orders/777',
    target: { role: 'button', name: 'Download PDF' },
  };
  const otherRouteKey = {
    lane: 'browser',
    url: 'https://crm.example.com/settings',
    target: { role: 'button', name: 'Preferences' },
  };
  cache.recordConfirmedHit({
    ...siblingKey,
    anchor: { strategy: 'testAttr', expr: '[data-testid="download-pdf"]' },
    matchCount: 1,
    confirmed: true,
  });
  cache.recordConfirmedHit({
    ...otherRouteKey,
    anchor: { strategy: 'testAttr', expr: '[data-testid="prefs-btn"]' },
    matchCount: 1,
    confirmed: true,
  });
  cache.recordConfirmedHit({
    ...desktopKey,
    anchor: { strategy: 'controlType_name', controlType: 'Button', name: 'Refresh', exact: true },
    matchCount: 1,
    confirmed: true,
  });

  const misRes = cache.invalidateOnMismatch(browserKey);
  assert.equal(misRes.invalidated, true);
  assert.equal(misRes.evicted, true);
  assert.equal(cache.lookup(browserKey).hit, false);
  assert.equal(cache.lookup(siblingKey).hit, true, 'invalidateOnMismatch must leave sibling entries intact');

  // invalidateScope on normalized browser route evicts only that route
  const routeInv = cache.invalidateScope('https://crm.example.com/orders/555');
  assert.equal(routeInv.evicted, 1);
  assert.equal(cache.lookup(siblingKey).hit, false);
  assert.equal(cache.lookup(otherRouteKey).hit, true);

  // invalidateScope on origin-only evicts remaining entries for that origin
  const originInv = cache.invalidateScope('https://crm.example.com');
  assert.equal(originInv.evicted, 1);
  assert.equal(cache.lookup(otherRouteKey).hit, false);
  assert.equal(cache.lookup(desktopKey).hit, true);

  // invalidateScope on desktop app key evicts desktop scope cleanly
  const deskInv = cache.invalidateScope('Explorer.exe');
  assert.equal(deskInv.evicted, 1);
  assert.equal(cache.lookup(desktopKey).hit, false);

  const stats = cache.getStats();
  assert.equal(stats.size, 0);
  assert.equal(stats.probeVerified, 1);
  assert.equal(stats.probeEvictions, 8);
  assert.equal(stats.mismatchEvictions, 1);
  assert.equal(stats.scopeInvalidations, 3);
  assert.equal(stats.evictions, 12);
});

// ============================================================================
// 4. StateGraph I5-R3 M6/M7: isDestructiveBurstLabel & Wave-4D Compatibility
// ============================================================================

test('isDestructiveBurstLabel accurately classifies destructive burst actions with zero false positives', () => {
  const positives = [
    'Delete',
    'Delete message',
    'click:delete_row',
    'deleteAccountButton',
    'APIDeleteKey',
    'Remove',
    'Remove member',
    'remove-item',
    'Clear',
    'Clear All',
    'Clear history',
    'clear_cart',
    'Revoke',
    'Revoke API key',
    'revokeToken',
    'Purge',
    'Purge queue',
    'Empty',
    'Empty trash',
    'Empty Recycle Bin',
    'Format',
    'Format drive',
    'Format disk',
    'Transfer',
    'Transfer funds',
    'Wire transfer',
    'Destroy cluster',
    'Drop table',
    'Wipe device',
    'Erase disk',
    'Uninstall app',
    'Overwrite file',
    '删除',
    '彻底删除',
    '批量删除',
    '移除成员',
    '清空回收站',
    '清除缓存',
    '吊销令牌',
    '撤销授权',
    '格式化磁盘',
    '销毁实例',
    '擦除数据',
    '卸载应用',
    '覆盖文件',
    '转账',
    '汇款',
    '划转资金',
    '注销账户',
    '解绑设备',
  ];

  for (const label of positives) {
    assert.equal(isDestructiveBurstLabel(label), true, `Expected destructive burst match for "${label}"`);
  }

  const negatives = [
    '',
    '   ',
    null,
    undefined,
    123,
    {},
    'Save',
    'Save draft',
    '保存',
    'Submit',
    'Submit form',
    '提交',
    'Confirm',
    'OK',
    '确认',
    'Open',
    'View Details',
    '查看详情',
    'Next Page',
    'Search',
    'Find Next',
    'Refresh',
    'Copy',
    'Download',
    'Export CSV',
    'Information',
    'Performance',
    'Platform',
    'Uniform',
    'Unclear',
    'Nuclear',
    'Declare',
    'Undelete',
    'Attempt',
    'Template',
    'Dropdown',
    'Backdrop',
    'Wireless',
    'Wired',
    'Approve',
    'Send message',
    'Publish article',
    'Upload file',
  ];

  for (const label of negatives) {
    assert.equal(isDestructiveBurstLabel(label), false, `Expected non-destructive negative for "${String(label)}"`);
  }

  // Existing isIrreversibleActionLabel remains untouched and backward-compatible
  assert.equal(isIrreversibleActionLabel('Submit Order'), true);
  assert.equal(isIrreversibleActionLabel('Next Page'), false);
});

test('StateGraph clearDeadEnds and recordTransition remain 100% compatible with Wave-4D checkStateGraphDeadEndOrCycle', () => {
  const graph = createStateGraph();
  const sid = 'wave4d-compat';

  // Build a k=2 zero-progress cycle (A -> B -> A -> B)
  const s1 = graph.recordTransition(sid, { lane: 'browser', fingerprint: 'S_A', action: 'open' });
  graph.recordTransition(sid, { lane: 'browser', fingerprint: 'S_B', action: 'open_modal' });
  graph.recordTransition(sid, { lane: 'browser', fingerprint: 'S_A', action: 'close_modal' });
  const cycRec = graph.recordTransition(sid, { lane: 'browser', fingerprint: 'S_B', action: 'open_modal' });

  assert.equal(cycRec.cycleDetected?.code, STATE_CYCLE_DETECTED);
  assert.equal(graph.detectCycle(sid)?.period, 2);
  assert.equal(graph.isDeadEnd({ sessionId: sid, stateSig: 'S_A', actionSig: 'open_modal' }).deadEnd, true);

  // Clearing dead ends for the session clears BOTH deadEndActions AND stale cycle tail,
  // while preserving backtrack checkpoints in session.nodes!
  const cleared = graph.clearDeadEnds(sid);
  assert.equal(cleared.ok, true);
  assert.ok(cleared.cleared >= 2);
  assert.equal(graph.detectCycle(sid), null, 'clearDeadEnds must clear stale cycle so checkStateGraphDeadEndOrCycle unblocks');
  assert.equal(graph.isDeadEnd({ sessionId: sid, stateSig: 'S_A', actionSig: 'open_modal' }).deadEnd, false);

  // Backtrack checkpoint chain remains intact
  const btPlan = graph.planBacktrack(sid, { toStateId: s1.stateId });
  assert.equal(btPlan.ok, true);
  assert.equal(btPlan.targetStateId, s1.stateId);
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
  console.error(`${failed}/${tests.length} v7-iter5-w08-locator-cache tests failed.`);
  process.exit(1);
}
console.log(`ALL ${tests.length}/${tests.length} v7-iter5-w08-locator-cache tests passed.`);
