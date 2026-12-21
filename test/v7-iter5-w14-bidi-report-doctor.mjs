// Iteration 5 (I5-W14) Comprehensive Regression Suite:
//   1. [Codex R14 P2] Firefox BiDi locate() single-slice nth + explicit boolean states + entry-point regression
//   2. [I5-R1 #4/#5, I5-R2 #2, I5-R3 M1/M7-C] Lean Firefox BiDi Parity:
//      - element_info(browserTab, x, y) via elementFromPoint + <=6 ancestor climb + sensitive redaction
//      - treeDeltaBase (diffOutlineLines) on BiDi snapshot / accessibility_tree
//      - includeStructuredExcerpt (HTML <table> / ARIA grid/table TSV + JSON-LD)
//      - Arco / Semi / TDesign / Cascader picker selectors in browser-bidi-dom.mjs
//      - Pre-click Visual-URL Spoofing (BROWSER_DECEPTIVE_DESTINATION) & pre-submit precheckedDarkPatterns audit
//   3. [I5-R5 P2-9] Turn Report plain-language error map (8 new/verified codes) &
//      pendingSafetyChecks / validationErrors / blockingOverlay / batchContinuation badges + XSS/redaction safety
//   4. [I5-R5 P1-4] Doctor Smart App Control Node-Host fallback ready status (NODE_HOST_FALLBACK_ACTIVE, healthy: true)
//      while strictly enforcing healthy: false whenever status === 'error'
// Runs 100% headless with ZERO GUI windows.
import assert from 'node:assert/strict';
import http from 'node:http';

import {
  BidiBrowserLane,
  BIDI_UNSUPPORTED_BATCH_ACTIONS,
  auditPrecheckedDarkPatterns,
  detectVisualUrlSpoofing,
  extractBidiRowBooleanStates,
  localValue,
  wrappedBidiFn,
} from '../mcp/browser-bidi.mjs';
import {
  domElement,
  domElementAtPoint,
  domExtractStructuredExcerpt,
  domOutline,
  findVisibleComboboxOptionsBidi,
  isCustomComboboxBidi,
  pickComboboxOptionBidi,
} from '../mcp/browser-bidi-dom.mjs';
import { selectLocatedTargets } from '../mcp/browser.mjs';
import { BrowserActionError } from '../mcp/browser-errors.mjs';
import {
  REPORT_CSP,
  TURN_REPORT_ROUTE,
  buildOfflineTurnReport,
  createTurnReportHttpHandler,
} from '../mcp/turn-report.mjs';
import {
  buildQuickTroubleshootSummary,
  runFourLayerDoctor,
} from '../mcp/doctor.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log('PASS ' + name);
}

const remote = (value) => (
  value?.sharedId
    ? { type: 'node', ...value }
    : Array.isArray(value)
      ? { type: 'array', value: value.map(remote) }
      : value === null
        ? { type: 'null' }
        : typeof value === 'object'
          ? { type: 'object', value: Object.entries(value).map(([k, v]) => [k, remote(v)]) }
          : localValue(value)
);

function makeMockEl({
  tagName = 'DIV',
  type = undefined,
  attrs = {},
  classes = [],
  style = {},
  inlineStyle = {},
  text = '',
  value = '',
  href = undefined,
  checked = undefined,
  indeterminate = false,
  disabled = undefined,
  open = undefined,
  selected = undefined,
  readOnly = false,
  isContentEditable = false,
  children = [],
  shadowRoot = null,
  rect = { x: 10, y: 10, left: 10, top: 10, right: 210, bottom: 40, width: 200, height: 30 },
  root = null,
  ownerDocument = null,
  parentElement = null,
  onclick = null,
  ondblclick = null,
} = {}) {
  const classSet = new Set(classes);
  const el = {
    nodeType: 1,
    isConnected: true,
    tagName: tagName.toUpperCase(),
    type: tagName.toUpperCase() === 'INPUT' ? (type ?? 'text') : (type ?? undefined),
    value: /^(INPUT|TEXTAREA)$/.test(tagName.toUpperCase()) ? value : undefined,
    href,
    checked,
    indeterminate,
    disabled,
    open,
    selected,
    readOnly,
    isContentEditable,
    id: attrs.id ?? '',
    placeholder: attrs.placeholder ?? '',
    title: attrs.title ?? '',
    alt: attrs.alt ?? '',
    textContent: text,
    innerText: text,
    labels: [],
    tabIndex: /^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(tagName.toUpperCase()) ? 0 : -1,
    hidden: Boolean(attrs.hidden),
    onclick,
    ondblclick,
    className: classes.join(' '),
    classList: {
      contains: (c) => classSet.has(c),
    },
    style: {
      ...inlineStyle,
      getPropertyValue: (prop) => inlineStyle[prop] ?? '',
    },
    _computedStyle: {
      display: /^(DIV|P|H[1-6]|MAIN|ARTICLE|SECTION|UL|OL|LI|TABLE|TR)$/.test(tagName.toUpperCase()) ? 'block' : 'inline-block',
      visibility: 'visible',
      opacity: '1',
      fontSize: '16px',
      color: 'rgb(20, 20, 20)',
      backgroundColor: 'rgba(0, 0, 0, 0)',
      transform: 'none',
      scale: 'none',
      clipPath: 'none',
      clip: 'auto',
      overflow: 'visible',
      overflowX: 'visible',
      overflowY: 'visible',
      left: 'auto',
      top: 'auto',
      textIndent: '0px',
      cursor: 'auto',
      ...style,
      getPropertyValue: (prop) => style[prop] ?? '',
    },
    shadowRoot,
    ownerDocument,
    parentElement,
    parentNode: parentElement,
    children: [],
    childNodes: [],
    getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
    hasAttribute: (name) => Object.prototype.hasOwnProperty.call(attrs, name),
    matches: (sel) => {
      for (const part of String(sel).split(',').map((s) => s.trim()).filter(Boolean)) {
        if (part === ':disabled') {
          if (el.disabled === true) return true;
          continue;
        }
        if (part.startsWith('.')) {
          const needed = part.replace(/:not\([^)]*\)/g, '').split('.').filter(Boolean);
          if (needed.length && needed.every((c) => classSet.has(c))) return true;
          continue;
        }
        const attrMatch = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(part);
        if (attrMatch) {
          const val = el.getAttribute(attrMatch[1]);
          if (attrMatch[2] === undefined ? val !== null : val === attrMatch[2]) return true;
          continue;
        }
        const tagAttr = /^([a-z0-9]+)\[([^=\]]+)(?:="([^"]*)")?\]$/i.exec(part);
        if (tagAttr) {
          if (el.tagName === tagAttr[1].toUpperCase()) {
            const val = el.getAttribute(tagAttr[2]);
            if (tagAttr[3] === undefined ? val !== null : val === tagAttr[3]) return true;
          }
          continue;
        }
        if (/^[a-z0-9]+$/i.test(part) && el.tagName === part.toUpperCase()) return true;
      }
      return false;
    },
    closest: (sel) => {
      let cur = el;
      while (cur && cur.nodeType === 1) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll: (sel) => {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children || []) {
          if (ch.matches(sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(el);
      return out;
    },
    querySelector: (sel) => el.querySelectorAll(sel)[0] ?? null,
    contains: (other) => {
      let cur = other;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentElement || cur.parentNode;
      }
      return false;
    },
    getRootNode: () => root ?? ownerDocument ?? { activeElement: null, getElementById: () => null },
    getBoundingClientRect: () => rect,
    getClientRects: () => (rect && rect.width > 0 && rect.height > 0 ? [rect] : []),
    click: () => { el._clicked = (el._clicked || 0) + 1; },
  };
  if (text) {
    el.childNodes.push({ nodeType: 3, data: text, nodeValue: text, textContent: text, parentElement: el });
  }
  for (const child of children) {
    child.parentElement = el;
    child.parentNode = el;
    el.children.push(child);
    el.childNodes.push(child);
  }
  return el;
}

class MockBidiConn {
  constructor(handler) {
    this.listeners = new Set();
    this.calls = [];
    this.closed = false;
    this.handler = handler;
  }
  emit(method, params) {
    for (const listener of this.listeners) listener({ type: 'event', method, params });
  }
  async send(method, params = {}, timeoutMs) {
    this.calls.push({ method, params, timeoutMs });
    if (typeof this.handler === 'function') {
      const out = await this.handler(method, params, timeoutMs);
      if (out !== undefined) return out;
    }
    return {};
  }
  close() { this.closed = true; }
}

// ===========================================================================
// PART 1: [Codex R14 P2] BiDi locate() Double-nth Fix, Boolean States & Entry-Point Regression
// ===========================================================================

await test('Codex R14 P2: lane.run("locate") stays BROWSER_BIDI_UNSUPPORTED while internal locate() single-slices nth:1/2/3 and fails closed on unread>0', async () => {
  assert.ok(BIDI_UNSUPPORTED_BATCH_ACTIONS.has('locate'), 'locate MUST remain in BIDI_UNSUPPORTED_BATCH_ACTIONS');
  const lane = new BidiBrowserLane({
    env: { WCU_BIDI_OFFLINE: '1' },
    connection: { closed: false, listeners: new Set() },
  });
  const tab = { key: 't1', context: 'ctx-1', url: 'https://example.org/', title: 'fixture' };
  lane.tabs.set(tab.key, tab);

  for (const unread of [0, 1]) {
    const frameCoverage = { total: 2, read: 2 - unread, unread, unreadReasons: unread ? ['frame_timeout'] : [] };
    const rows = [1, 2, 3].map((i) => ({ name: 'Approve', role: 'button', id: `t1:${i}`, states: [] }));
    lane.outline = async () => ({ rows, lines: rows, frameCoverage });

    for (const nth of [1, 2, 3]) {
      const args = { browserTab: tab.key, locator: { role: 'button', text: 'Approve', nth } };
      // Public entry point MUST keep rejecting cleanly with BROWSER_BIDI_UNSUPPORTED
      await assert.rejects(
        lane.run('locate', args, {}),
        (err) => err instanceof BrowserActionError && err.code === 'BROWSER_BIDI_UNSUPPORTED',
        `lane.run('locate') must stay BROWSER_BIDI_UNSUPPORTED (unread=${unread}, nth=${nth})`,
      );

      if (unread === 0) {
        const { meta } = await lane.locate(tab, args, {});
        assert.deepEqual(meta.matches.map((x) => x.id), ['t1:1', 't1:2', 't1:3'], `locate() must not pre-slice away matches for nth=${nth}`);
        assert.equal(meta.count, 3);
        const picked = selectLocatedTargets(meta.matches, { nth, totalCount: meta.count });
        assert.equal(picked.ok, true);
        assert.equal(picked.selected?.id, `t1:${nth}`);
      } else {
        await assert.rejects(
          lane.locate(tab, args, {}),
          (err) => err instanceof BrowserActionError && err.code === 'BROWSER_LOCATE_PROBE_INCOMPLETE',
          `unread=1 must fail closed with BROWSER_LOCATE_PROBE_INCOMPLETE (nth=${nth})`,
        );
      }
    }

    if (unread === 0) {
      // Even with limit: 1 and nth: 3, locate() retains at least nth items so caller selection works.
      const { meta: smallLim } = await lane.locate(tab, {
        browserTab: tab.key,
        limit: 1,
        locator: { role: 'button', text: 'Approve', nth: 3 },
      }, {});
      assert.equal(selectLocatedTargets(smallLim.matches, { nth: 3, totalCount: smallLim.count }).selected?.id, 't1:3');
      // Out-of-range nth: 4 yields notFound via selectLocatedTargets.
      const { meta: oor } = await lane.locate(tab, {
        browserTab: tab.key,
        locator: { role: 'button', text: 'Approve', nth: 4 },
      }, {});
      assert.equal(selectLocatedTargets(oor.matches, { nth: 4, totalCount: oor.count }).reason, 'notFound');
    }
  }
});

await test('Codex R14 P2: domOutline & internal locate() expose explicit boolean states (checked/disabled/expanded/selected/focused; mixed/omitted = undefined)', async () => {
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    location: globalThis.location,
    getComputedStyle: globalThis.getComputedStyle,
  };
  try {
    const root = { activeElement: null, getElementById: () => null };
    const mk = (opts) => makeMockEl({ ...opts, root });

    const cbChecked = mk({ tagName: 'INPUT', type: 'checkbox', checked: true, attrs: { 'aria-label': 'Accept' } });
    const cbUnchecked = mk({ tagName: 'INPUT', type: 'checkbox', checked: false, attrs: { 'aria-label': 'Newsletter' } });
    const cbMixed = mk({ tagName: 'INPUT', type: 'checkbox', checked: false, indeterminate: true, attrs: { 'aria-label': 'Select All', 'aria-checked': 'mixed' } });
    const btnDisabled = mk({ tagName: 'BUTTON', text: 'Submit', disabled: true });
    const btnEnabled = mk({ tagName: 'BUTTON', text: 'Cancel', disabled: false });
    const accOpen = mk({ tagName: 'BUTTON', text: 'Details', attrs: { 'aria-expanded': 'true' } });
    const accClosed = mk({ tagName: 'BUTTON', text: 'Advanced', attrs: { 'aria-expanded': 'false' } });
    const tabSelected = mk({ tagName: 'DIV', text: 'Overview', attrs: { role: 'tab', 'aria-selected': 'true' } });
    const tabUnselected = mk({ tagName: 'DIV', text: 'Logs', attrs: { role: 'tab', 'aria-selected': 'false' } });
    const inputFocused = mk({ tagName: 'INPUT', type: 'text', attrs: { 'aria-label': 'Search' } });
    root.activeElement = inputFocused;

    const body = mk({
      tagName: 'BODY',
      children: [cbChecked, cbUnchecked, cbMixed, btnDisabled, btnEnabled, accOpen, accClosed, tabSelected, tabUnselected, inputFocused],
    });
    const docEl = mk({ tagName: 'HTML', children: [body], rect: { x: 0, y: 0, left: 0, top: 0, right: 1280, bottom: 720, width: 1280, height: 720 } });
    globalThis.location = { href: 'https://app.example.test/form' };
    globalThis.window = { scrollX: 0, scrollY: 0, innerWidth: 1280, innerHeight: 720 };
    globalThis.getComputedStyle = (el) => el?._computedStyle ?? {};
    globalThis.document = {
      title: 'Form',
      contentType: 'text/html',
      body,
      documentElement: docEl,
      childNodes: [body],
      querySelector: () => null,
      getElementById: () => null,
    };

    const runOutline = new Function(`return (${wrappedBidiFn(domOutline)});`)();
    const out = runOutline();
    const byName = (name) => out.entries.find((e) => e.name === name);

    assert.equal(byName('Accept').checked, true);
    assert.equal(byName('Newsletter').checked, false);
    assert.equal(byName('Select All').checked, undefined, 'mixed checkbox MUST keep checked=undefined');
    assert.equal('checked' in byName('Select All'), false);
    assert.equal(byName('Submit').disabled, true);
    assert.equal(byName('Cancel').disabled, false);
    assert.equal(byName('Details').expanded, true);
    assert.equal(byName('Advanced').expanded, false);
    assert.equal(byName('Overview').selected, true);
    assert.equal(byName('Logs').selected, false);
    assert.equal(byName('Search').focused, true);
    assert.equal(byName('Cancel').focused, undefined);
    assert.equal('expanded' in byName('Cancel'), false);

    // Verify extractBidiRowBooleanStates handles both states[] strings and explicit booleans
    assert.deepEqual(extractBidiRowBooleanStates({ states: ['checked', 'disabled', 'expanded', 'selected', 'focused'] }), {
      checked: true,
      disabled: true,
      expanded: true,
      selected: true,
      focused: true,
    });
    assert.deepEqual(extractBidiRowBooleanStates({ states: ['mixed', 'collapsed'], checked: 'mixed' }), {
      expanded: false,
    });

    // Verify internal lane.locate() preserves explicit boolean states & filters cleanly
    const lane = new BidiBrowserLane({ env: { WCU_BIDI_OFFLINE: '1' }, connection: { closed: false, listeners: new Set() } });
    const tab = { key: 't2', context: 'ctx-2', url: 'https://app.example.test/form', title: 'Form' };
    lane.tabs.set(tab.key, tab);
    const mockRows = out.entries.map((e, i) => ({
      id: `t2:${i + 1}`,
      role: e.role,
      name: e.name,
      value: e.value,
      states: e.states,
      ...(e.checked !== undefined ? { checked: e.checked } : {}),
      ...(e.disabled !== undefined ? { disabled: e.disabled } : {}),
      ...(e.expanded !== undefined ? { expanded: e.expanded } : {}),
      ...(e.selected !== undefined ? { selected: e.selected } : {}),
      ...(e.focused !== undefined ? { focused: e.focused } : {}),
    }));
    lane.outline = async () => ({ rows: mockRows, lines: mockRows, frameCoverage: { total: 1, read: 1, unread: 0, unreadReasons: [] } });

    const allCbs = await lane.locate(tab, { locator: { role: 'checkbox' } }, {});
    const mAccept = allCbs.meta.matches.find((m) => m.name === 'Accept');
    const mNews = allCbs.meta.matches.find((m) => m.name === 'Newsletter');
    const mMixed = allCbs.meta.matches.find((m) => m.name === 'Select All');
    assert.equal(mAccept.checked, true);
    assert.equal(mNews.checked, false);
    assert.equal(mMixed.checked, undefined);
    assert.equal('checked' in mMixed, false);

    const onlyChecked = await lane.locate(tab, { locator: { role: 'checkbox', checked: true } }, {});
    assert.deepEqual(onlyChecked.meta.matches.map((m) => m.name), ['Accept']);

    const onlyCollapsed = await lane.locate(tab, { locator: { role: 'button', expanded: false } }, {});
    assert.deepEqual(onlyCollapsed.meta.matches.map((m) => m.name), ['Advanced']);
    assert.equal(onlyCollapsed.meta.matches[0].expanded, false);
  } finally {
    Object.assign(globalThis, saved);
  }
});

// ===========================================================================
// PART 2: Lean Firefox BiDi Parity (element_info(x,y), treeDeltaBase, structuredExcerpt,
//         Arco/Semi/TDesign/Cascader pickers, Visual-URL Spoofing & precheckedDarkPatterns)
// ===========================================================================

await test('BiDi element_info(browserTab, x, y) climbs <=6 ancestors, stops at 7, redacts sensitive targets, and rejects invalid combos', async () => {
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    getComputedStyle: globalThis.getComputedStyle,
  };
  try {
    // 1. Sandbox test of serialized domElementAtPoint
    const spanInside6 = makeMockEl({ tagName: 'SPAN', text: 'Save' });
    let wrap6 = spanInside6;
    for (let i = 0; i < 5; i++) wrap6 = makeMockEl({ tagName: 'DIV', children: [wrap6] });
    const btn6 = makeMockEl({ tagName: 'BUTTON', text: 'Save Changes', children: [wrap6] });

    const spanInside7 = makeMockEl({ tagName: 'SPAN', text: 'DeepIcon' });
    let wrap7 = spanInside7;
    for (let i = 0; i < 6; i++) wrap7 = makeMockEl({ tagName: 'DIV', children: [wrap7] });
    const btn7 = makeMockEl({ tagName: 'BUTTON', text: 'Too Far', children: [wrap7] });
    assert.ok(btn7); // keep reference alive

    const pwdInput = makeMockEl({ tagName: 'INPUT', type: 'password', value: 'TopSecret99!', text: 'TopSecret99!' });
    const body = makeMockEl({ tagName: 'BODY', children: [btn6, btn7, pwdInput] });

    globalThis.getComputedStyle = (el) => el?._computedStyle ?? {};
    globalThis.document = {
      body,
      elementFromPoint: (x, y) => {
        if (x === 100 && y === 200) return spanInside6;
        if (x === 300 && y === 400) return spanInside7;
        if (x === 50 && y === 60) return pwdInput;
        return null;
      },
    };

    const runAtPoint = new Function(`return (${wrappedBidiFn(domElementAtPoint)});`)();

    const hit6 = runAtPoint(100, 200);
    assert.equal(hit6.found, true);
    assert.equal(hit6.tag, 'button', 'must climb 6 ancestors to interactive button');
    assert.equal(hit6.climbedAncestors, 6);
    assert.equal(hit6.hitTag, 'span');
    assert.equal(hit6.node, btn6);

    const hit7 = runAtPoint(300, 400);
    assert.equal(hit7.found, true);
    assert.equal(hit7.tag, 'span', 'must stop climbing past 6 ancestors');
    assert.equal(hit7.climbedAncestors, 0);

    const hitPwd = runAtPoint(50, 60);
    assert.equal(hitPwd.found, true);
    assert.equal(hitPwd.sensitive, true);
    assert.equal(hitPwd.text, undefined, 'sensitive elementFromPoint hit MUST redact text');
    assert.match(hitPwd.value, /^\[redacted; length=12\]$/);

    const miss = runAtPoint(9999, 9999);
    assert.equal(miss.found, false);

    // R1 P1-9: Same-origin child iframe hit in domElementAtPoint returns inSubframe, frameDepth, frameUrl, frameIndexPath
    const innerBtn = makeMockEl({ tagName: 'BUTTON', text: 'Child Frame Save' });
    const innerBody = makeMockEl({ tagName: 'BODY', children: [innerBtn] });
    const childDoc = {
      URL: 'https://app.example.test/subframe/form?token=SECRET_SUB',
      body: innerBody,
      elementFromPoint: (x, y) => (x === 40 && y === 20 ? innerBtn : null),
    };
    const iframeEl = makeMockEl({
      tagName: 'IFRAME',
      attrs: { src: 'https://app.example.test/subframe/form?token=SECRET_SUB' },
      rect: { x: 100, y: 120, left: 100, top: 120, right: 400, bottom: 320, width: 300, height: 200 },
    });
    iframeEl.contentDocument = childDoc;
    const origBodyChildren = [...body.children];
    body.children.push(iframeEl);
    const origEfp = globalThis.document.elementFromPoint;
    globalThis.document.querySelectorAll = (sel) => (sel.includes('iframe') ? [iframeEl] : []);
    globalThis.document.elementFromPoint = (x, y) => (x === 140 && y === 140 ? iframeEl : origEfp(x, y));

    const hitIframe = runAtPoint(140, 140);
    assert.equal(hitIframe.found, true);
    assert.equal(hitIframe.tag, 'button');
    assert.equal(hitIframe.inSubframe, true);
    assert.equal(hitIframe.frameDepth, 1);
    assert.equal(hitIframe.frameUrl, 'https://app.example.test/subframe/form?token=SECRET_SUB');
    assert.deepEqual(hitIframe.frameIndexPath, [0]);
    assert.equal(hitIframe.node, innerBtn);
    body.children = origBodyChildren;
  } finally {
    Object.assign(globalThis, saved);
  }

  // 2. BidiBrowserLane.run('element_info', { browserTab, x, y }) + R1 P1-9 subframe routing + validation tests
  const conn = new MockBidiConn((method, params) => {
    if (method === 'browsingContext.getTree') {
      return {
        contexts: [{
          context: 'ctx-pt',
          url: 'https://app.example.test/',
          children: [
            { context: 'ctx-child-0', url: 'https://app.example.test/other', children: [] },
            { context: 'ctx-child-1', url: 'https://app.example.test/subframe/form?token=SECRET_SUB', children: [] },
          ],
        }],
      };
    }
    if (method === 'script.callFunction' && String(params.functionDeclaration ?? '').includes('domElementAtPoint')) {
      const px = params.arguments?.[0]?.value;
      const py = params.arguments?.[1]?.value;
      if (px === 50 && py === 60) {
        return {
          type: 'success',
          result: remote({
            found: true,
            node: { sharedId: 'pwd-pt-1' },
            point: { x: 50, y: 60 },
            tag: 'input',
            type: 'password',
            sensitive: true,
            text: 'LEAK_MUST_BE_STRIPPED',
            value: '[redacted; length=8]',
          }),
        };
      }
      if (px === 140 && py === 140) {
        return {
          type: 'success',
          result: remote({
            found: true,
            node: { sharedId: 'child-btn-shared' },
            point: { x: 140, y: 140 },
            hitTag: 'button',
            climbedAncestors: 0,
            inSubframe: true,
            frameDepth: 1,
            frameUrl: 'https://app.example.test/subframe/form?token=SECRET_SUB',
            frameIndexPath: [1],
            tag: 'button',
            text: 'Child Frame Save',
          }),
        };
      }
      return {
        type: 'success',
        result: remote({
          found: true,
          node: { sharedId: 'btn-pt-1' },
          point: { x: px, y: py },
          hitTag: 'span',
          climbedAncestors: 2,
          tag: 'a',
          text: 'Open\u200BDocs',
          href: 'https://docs.example.test/cb?access_token=RAW_SECRET&page=1',
        }),
      };
    }
    if (method === 'script.callFunction' && params.arguments?.[0]?.value === 'prepareClick') {
      return {
        type: 'success',
        result: remote({ x: 40, y: 20, offsetX: 0, offsetY: 0, sensitive: false, tagName: 'BUTTON', role: 'button' }),
      };
    }
    if (method === 'script.callFunction' && String(params.functionDeclaration ?? '').includes(domOutline.toString())) {
      return { type: 'success', result: remote({ title: 'Main', url: 'https://app.example.test/', entries: [], iframes: 0, truncated: false }) };
    }
    return { type: 'success', result: remote({ ok: true }) };
  });
  const lane = new BidiBrowserLane({ env: {}, connection: conn });
  const tab = lane.tabFor({ context: 'ctx-pt', url: 'https://app.example.test/' });

  const okRes = await lane.run('element_info', { browserTab: tab.key, x: 120, y: 240 });
  assert.equal(okRes.meta.ok, true);
  assert.equal(okRes.meta.backend, 'bidi');
  assert.equal(okRes.meta.found, true);
  assert.equal(okRes.meta.climbedAncestors, 2);
  assert.equal(okRes.meta.text, 'OpenDocs');
  assert.ok(okRes.meta.href.includes('access_token=[redacted]') && !okRes.meta.href.includes('RAW_SECRET'));
  assert.ok(typeof okRes.meta.id === 'string' && okRes.meta.id.startsWith(`${tab.key}:`));
  assert.equal('node' in okRes.meta, false, 'raw node handle must not leak into meta');

  // R1 P1-9: Subframe element_info(x, y) resolves matching child context & subsequent click(elementId) targets child context!
  const subRes = await lane.run('element_info', { browserTab: tab.key, x: 140, y: 140 });
  assert.equal(subRes.meta.ok, true);
  assert.equal(subRes.meta.frameId, 'ctx-child-1', 'must resolve matching child browsing context');
  assert.equal(tab.sharedIdToContext.get('child-btn-shared'), 'ctx-child-1', 'must record hitSharedId -> childCtx in tab.sharedIdToContext');
  assert.ok(!JSON.stringify(subRes.meta).includes('SECRET_SUB'), 'frameUrl token must be redacted in element_info meta');
  const callsBeforeSubClick = conn.calls.length;
  await lane.run('click', { elementId: subRes.meta.id }, { batchSuppressObservation: true });
  const subClickCalls = conn.calls.slice(callsBeforeSubClick);
  const prepCall = subClickCalls.find(c => c.method === 'script.callFunction' && c.params?.arguments?.[0]?.value === 'prepareClick');
  const performCall = subClickCalls.find(c => c.method === 'input.performActions');
  assert.equal(prepCall?.params?.target?.context, 'ctx-child-1', 'prepareClick on subframe elementId must target child context');
  assert.equal(performCall?.params?.context, 'ctx-child-1', 'input.performActions on subframe elementId must target child context');

  const sensRes = await lane.run('element_info', { browserTab: tab.key, x: 50, y: 60 });
  assert.equal(sensRes.meta.sensitive, true);
  assert.equal(sensRes.meta.text, undefined);
  assert.equal(tab.sensitiveByShared.has('pwd-pt-1'), true);

  const callsBeforeInvalid = conn.calls.length;
  for (const [act, badArgs] of [
    ['element_info', { browserTab: tab.key, x: 10 }],
    ['element_info', { browserTab: tab.key, y: 20 }],
    ['element_info', { browserTab: tab.key, elementId: okRes.meta.id, x: 10, y: 20 }],
    ['element_info', { browserTab: tab.key, x: 10, y: 20, windowTitle: 'Notepad' }],
    ['click', { browserTab: tab.key, x: 10, y: 20 }],
  ]) {
    await assert.rejects(lane.run(act, badArgs), /INVALID_ARGUMENTS/);
  }
  assert.equal(conn.calls.length, callsBeforeInvalid, 'invalid coordinate combos must send zero BiDi commands');
});

await test('BiDi snapshot & accessibility_tree support treeDeltaBase via diffOutlineLines with start/unchanged/delta/fallback modes', async () => {
  let step = 0;
  const conn = new MockBidiConn((method, params) => {
    if (method === 'browsingContext.getTree') {
      return { contexts: [{ context: 'ctx-d', url: 'https://app.example.test/list', children: [] }] };
    }
    if (method === 'script.callFunction' && String(params.functionDeclaration ?? '').includes(domOutline.toString())) {
      const baseEntries = [
        { node: { sharedId: 's1' }, role: 'heading', name: 'Orders', value: '', depth: 0, states: [] },
        { node: { sharedId: 's2' }, role: 'button', name: 'New Order', value: '', depth: 0, states: [] },
        { node: { sharedId: 's3' }, role: 'text', name: 'Order #101', value: '', depth: 0, states: [] },
        { node: { sharedId: 's4' }, role: 'text', name: 'Order #102', value: '', depth: 0, states: [] },
        { node: { sharedId: 's5' }, role: 'text', name: 'Order #103', value: '', depth: 0, states: [] },
        { node: { sharedId: 's6' }, role: 'text', name: 'Order #104', value: '', depth: 0, states: [] },
        { node: { sharedId: 's7' }, role: 'text', name: 'Order #105', value: '', depth: 0, states: [] },
      ];
      if (step === 0 || step === 1) {
        return { type: 'success', result: remote({ title: 'Orders', url: 'https://app.example.test/list', entries: baseEntries, iframes: 0, truncated: false }) };
      }
      if (step === 2) {
        // 1 changed (s3) + 1 added (s8) out of 8 => 2/8 = 25% <= 40%
        const updated = [
          ...baseEntries.slice(0, 2),
          { node: { sharedId: 's3' }, role: 'text', name: 'Order #101 (Paid)', value: '', depth: 0, states: [] },
          ...baseEntries.slice(3),
          { node: { sharedId: 's8' }, role: 'button', name: 'Export CSV', value: '', depth: 0, states: [] },
        ];
        return { type: 'success', result: remote({ title: 'Orders', url: 'https://app.example.test/list', entries: updated, iframes: 0, truncated: false }) };
      }
      // step === 3: >40% changed -> fallback mostlyChanged
      const mostlyNew = [
        { node: { sharedId: 'n1' }, role: 'heading', name: 'Replaced View', value: '', depth: 0, states: [] },
        { node: { sharedId: 'n2' }, role: 'button', name: 'Done', value: '', depth: 0, states: [] },
      ];
      return { type: 'success', result: remote({ title: 'Orders', url: 'https://app.example.test/list', entries: mostlyNew, iframes: 0, truncated: false }) };
    }
    return undefined;
  });

  const lane = new BidiBrowserLane({ env: {}, connection: conn });
  const tab = lane.tabFor({ context: 'ctx-d', url: 'https://app.example.test/list' });

  // 1. start
  step = 0;
  const r0 = await lane.run('snapshot', { browserTab: tab.key, treeDeltaBase: 'start' });
  assert.match(r0.meta.treeId, /^t[0-9a-f]{12}$/);
  assert.equal(r0.meta.delta, undefined);

  // 2. unchanged
  step = 1;
  const r1 = await lane.run('accessibility_tree', { browserTab: tab.key, treeDeltaBase: r0.meta.treeId });
  assert.equal(r1.meta.pageChange, 'unchanged');
  assert.equal(r1.meta.delta.addedCount, 0);
  assert.equal(r1.meta.delta.changedCount, 0);
  assert.equal(r1.meta.delta.removedCount, 0);
  assert.ok(r1.text.includes('(no outline changes)'));

  // 3. small delta
  step = 2;
  const r2 = await lane.run('snapshot', { browserTab: tab.key, treeDeltaBase: r1.meta.treeId });
  assert.equal(r2.meta.pageChange, 'delta');
  assert.equal(r2.meta.delta.addedCount, 1);
  assert.equal(r2.meta.delta.changedCount, 1);
  assert.equal(r2.meta.delta.removedCount, 0);
  assert.ok(r2.text.includes('+ [') && r2.text.includes('Export CSV'));
  assert.ok(r2.text.includes('~ [') && r2.text.includes('Order #101 (Paid)'));

  // 4. mostlyChanged fallback
  step = 3;
  const r3 = await lane.run('snapshot', { browserTab: tab.key, treeDeltaBase: r2.meta.treeId });
  assert.equal(r3.meta.delta.fallback, 'mostlyChanged');
  assert.ok(r3.text.includes('Replaced View'));

  // 5. baseUnknown fallback
  const rUnknown = await lane.run('snapshot', { browserTab: tab.key, treeDeltaBase: 't000000000000' });
  assert.equal(rUnknown.meta.delta.fallback, 'baseUnknown');

  // 6. R1 P2-7: same-URL reload changing tab.docInstanceId MUST invalidate delta with fallback:'targetChanged'
  step = 0;
  tab.docInstanceId = 'doc-inst-1';
  const rDoc1 = await lane.run('snapshot', { browserTab: tab.key, treeDeltaBase: 'start' });
  tab.docInstanceId = 'doc-inst-2';
  const rDoc2 = await lane.run('snapshot', { browserTab: tab.key, treeDeltaBase: rDoc1.meta.treeId });
  assert.equal(rDoc2.meta.delta?.fallback, 'targetChanged', 'docInstanceId change on same URL MUST force targetChanged fallback');
});

await test('BiDi includeStructuredExcerpt extracts HTML <table> + ARIA grid TSV and sanitized JSON-LD on snapshot & element_info', async () => {
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    getComputedStyle: globalThis.getComputedStyle,
  };
  try {
    const th1 = makeMockEl({ tagName: 'TH', text: 'Item' });
    const th2 = makeMockEl({ tagName: 'TH', text: 'Price' });
    const theadTr = makeMockEl({ tagName: 'TR', children: [th1, th2] });
    const thead = makeMockEl({ tagName: 'THEAD', children: [theadTr] });
    const td1 = makeMockEl({ tagName: 'TD', text: 'Widget\u200BPro' });
    const td2 = makeMockEl({ tagName: 'TD', text: '$49' });
    const tr1 = makeMockEl({ tagName: 'TR', children: [td1, td2] });
    const pwdCell = makeMockEl({ tagName: 'TD', children: [makeMockEl({ tagName: 'INPUT', type: 'password', value: 's3cr3t' })] });
    const tdSecretLabel = makeMockEl({ tagName: 'TD', text: 'SecretKey' });
    const tr2 = makeMockEl({ tagName: 'TR', children: [tdSecretLabel, pwdCell] });
    const hiddenTr = makeMockEl({ tagName: 'TR', style: { display: 'none' }, children: [makeMockEl({ tagName: 'TD', text: 'HIDDEN_INJECT' })] });
    const tbody = makeMockEl({ tagName: 'TBODY', children: [tr1, tr2, hiddenTr] });
    const caption = makeMockEl({ tagName: 'CAPTION', text: 'Catalog' });
    const htmlTable = makeMockEl({ tagName: 'TABLE', children: [caption, thead, tbody] });

    const ariaCol1 = makeMockEl({ tagName: 'DIV', text: 'Region', attrs: { role: 'columnheader' } });
    const ariaCol2 = makeMockEl({ tagName: 'DIV', text: 'Status', attrs: { role: 'columnheader' } });
    const ariaHead = makeMockEl({ tagName: 'DIV', attrs: { role: 'row' }, children: [ariaCol1, ariaCol2] });
    const ariaCell1 = makeMockEl({ tagName: 'DIV', text: 'US-East', attrs: { role: 'gridcell' } });
    const ariaCell2 = makeMockEl({ tagName: 'DIV', text: 'Healthy', attrs: { role: 'gridcell' } });
    const ariaRow1 = makeMockEl({ tagName: 'DIV', attrs: { role: 'row' }, children: [ariaCell1, ariaCell2] });
    const ariaGrid = makeMockEl({ tagName: 'DIV', attrs: { role: 'grid', 'aria-label': 'Health Matrix' }, children: [ariaHead, ariaRow1] });

    const ldScript = makeMockEl({
      tagName: 'SCRIPT',
      attrs: { type: 'application/ld+json' },
      text: JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'Product',
        name: 'Widget\u200BPro',
        url: 'https://shop.example.test/p/1?api_key=RAW_LD_KEY',
        secretToken: 'SHOULD_BE_DROPPED',
      }),
    });

    const body = makeMockEl({ tagName: 'BODY', children: [htmlTable, ariaGrid, ldScript] });
    const docEl = makeMockEl({ tagName: 'HTML', children: [body], rect: { x: 0, y: 0, left: 0, top: 0, right: 1280, bottom: 720, width: 1280, height: 720 } });
    globalThis.window = { scrollX: 0, scrollY: 0, innerWidth: 1280, innerHeight: 720 };
    globalThis.getComputedStyle = (el) => el?._computedStyle ?? {};
    const doc = {
      body,
      documentElement: docEl,
      querySelectorAll: (sel) => body.querySelectorAll(sel),
      querySelector: (sel) => body.querySelector(sel),
    };
    globalThis.document = doc;
    for (const node of [body, htmlTable, tr1, td1, ariaGrid]) node.ownerDocument = doc;

    const runExtract = new Function(`return (${wrappedBidiFn(domExtractStructuredExcerpt)});`)();
    const docExcerpt = runExtract();
    assert.equal(docExcerpt.tables.length, 2);
    assert.equal(docExcerpt.tables[0].kind, 'html_table');
    assert.equal(docExcerpt.tables[0].caption, 'Catalog');
    assert.deepEqual(docExcerpt.tables[0].headers, ['Item', 'Price']);
    assert.ok(docExcerpt.tables[0].tsv.includes('Item\tPrice\nWidgetPro\t$49\nSecretKey\t[redacted]'));
    assert.ok(!docExcerpt.tables[0].tsv.includes('HIDDEN_INJECT'), 'hidden table rows MUST be skipped');
    assert.ok(!docExcerpt.tables[0].tsv.includes('s3cr3t'), 'password cells MUST be redacted');
    assert.equal(docExcerpt.tables[1].kind, 'aria_grid');
    assert.ok(docExcerpt.tables[1].tsv.includes('Region\tStatus\nUS-East\tHealthy'));
    assert.equal(docExcerpt.jsonLd.length, 1);
    assert.equal(docExcerpt.jsonLd[0]['@type'], 'Product');
    assert.equal(docExcerpt.jsonLd[0].name, 'WidgetPro');
    assert.ok(docExcerpt.jsonLd[0].url.includes('api_key=[redacted]') && !docExcerpt.jsonLd[0].url.includes('RAW_LD_KEY'));
    assert.equal('secretToken' in docExcerpt.jsonLd[0], false, 'sensitive JSON-LD keys must be stripped');

    // Also test element_info with includeStructuredExcerpt: true on a cell inside a table row
    const runEl = new Function(`return (${wrappedBidiFn(domElement)});`)();
    const cellInfo = runEl.call(td1, 'info', { includeStructuredExcerpt: true });
    assert.equal(cellInfo.structuredExcerpt.kind, 'table_row');
    assert.deepEqual(cellInfo.structuredExcerpt.headers, ['Item', 'Price']);
    assert.deepEqual(cellInfo.structuredExcerpt.cells, ['WidgetPro', '$49']);
    assert.equal(cellInfo.structuredExcerpt.rowText, 'WidgetPro\t$49');

    // Verify lane.run('snapshot', { includeStructuredExcerpt: true }) calls extractor while default does NOT
    let excerptCalls = 0;
    const conn = new MockBidiConn((method, params) => {
      if (method === 'browsingContext.getTree') return { contexts: [{ context: 'ctx-ex', url: 'https://shop.example.test/', children: [] }] };
      const decl = String(params.functionDeclaration ?? '');
      if (method === 'script.callFunction' && decl.includes(domOutline.toString())) {
        return { type: 'success', result: remote({ title: 'Shop', url: 'https://shop.example.test/', entries: [{ node: { sharedId: 'x1' }, role: 'heading', name: 'Shop', value: '', depth: 0, states: [] }], iframes: 0, truncated: false }) };
      }
      if (method === 'script.callFunction' && decl.includes('domExtractStructuredExcerpt')) {
        excerptCalls += 1;
        return { type: 'success', result: remote(docExcerpt) };
      }
      return undefined;
    });
    const lane = new BidiBrowserLane({ env: {}, connection: conn });
    const tab = lane.tabFor({ context: 'ctx-ex', url: 'https://shop.example.test/' });

    const snapPlain = await lane.run('snapshot', { browserTab: tab.key });
    assert.equal(excerptCalls, 0);
    assert.equal(snapPlain.meta.structuredExcerpt, undefined);

    const snapEx = await lane.run('snapshot', { browserTab: tab.key, includeStructuredExcerpt: true });
    assert.equal(excerptCalls, 1);
    assert.equal(snapEx.meta.structuredExcerpt.tables.length, 2);
    assert.equal(snapEx.meta.structuredExcerpt.jsonLd[0]['@type'], 'Product');
  } finally {
    Object.assign(globalThis, saved);
  }
});

await test('BiDi browser-bidi-dom.mjs supports Arco, Semi, TDesign, and Cascader picker triggers & options', () => {
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    getComputedStyle: globalThis.getComputedStyle,
  };
  try {
    globalThis.window = { scrollX: 0, scrollY: 0, innerWidth: 1280, innerHeight: 720 };
    globalThis.getComputedStyle = (el) => el?._computedStyle ?? {};

    const cases = [
      {
        name: 'Arco Select',
        triggerClass: 'arco-select-view',
        popupClass: 'arco-select-popup',
        optClass: 'arco-select-option',
        disabledClass: 'arco-select-option-disabled',
      },
      {
        name: 'Semi Select',
        triggerClass: 'semi-select',
        popupClass: 'semi-select-option-list',
        optClass: 'semi-select-option',
        disabledClass: 'semi-select-option-disabled',
      },
      {
        name: 'TDesign Select',
        triggerClass: 't-select',
        popupClass: 't-select__dropdown',
        optClass: 't-select-option',
        disabledClass: 't-is-disabled',
      },
      {
        name: 'AntD Cascader',
        triggerClass: 'ant-cascader',
        popupClass: 'ant-cascader-menus',
        optClass: 'ant-cascader-menu-item',
        disabledClass: 'ant-cascader-menu-item-disabled',
      },
      {
        name: 'Element Cascader',
        triggerClass: 'el-cascader',
        popupClass: 'el-cascader-panel',
        optClass: 'el-cascader-node',
        disabledClass: 'is-disabled',
      },
      {
        name: 'Arco Cascader',
        triggerClass: 'arco-cascader-view',
        popupClass: 'arco-cascader-popup',
        optClass: 'arco-cascader-list-item',
        disabledClass: 'arco-cascader-list-item-disabled',
      },
    ];

    for (const c of cases) {
      const trigger = makeMockEl({ tagName: 'DIV', classes: [c.triggerClass], text: 'Select...' });
      const optActive = makeMockEl({ tagName: 'LI', classes: [c.optClass], text: 'Shanghai', attrs: { 'data-value': 'sh' } });
      const optDisabled = makeMockEl({ tagName: 'LI', classes: [c.optClass, c.disabledClass], text: 'LockedCity', attrs: { 'data-value': 'lk' } });
      const popup = makeMockEl({ tagName: 'DIV', classes: [c.popupClass], children: [optActive, optDisabled] });
      const body = makeMockEl({ tagName: 'BODY', children: [trigger, popup] });
      const docEl = makeMockEl({ tagName: 'HTML', children: [body], rect: { x: 0, y: 0, left: 0, top: 0, right: 1280, bottom: 720, width: 1280, height: 720 } });
      const doc = {
        body,
        documentElement: docEl,
        querySelectorAll: (sel) => body.querySelectorAll(sel),
        getElementById: () => null,
      };
      trigger.ownerDocument = doc;
      globalThis.document = doc;

      assert.equal(isCustomComboboxBidi(trigger), true, `${c.name}: trigger must be recognized as custom combobox`);
      assert.equal(isCustomComboboxBidi(optActive), false, `${c.name}: option inside popup must NOT be treated as combobox trigger`);
      const opts = findVisibleComboboxOptionsBidi(trigger);
      assert.equal(opts.length, 2, `${c.name}: must discover both visible options`);
      assert.equal(opts[0].label, 'Shanghai');
      assert.equal(opts[0].disabled, false);
      assert.equal(opts[1].label, 'LockedCity');
      assert.equal(opts[1].disabled, true, `${c.name}: disabled option class must be honored`);

      const disPick = pickComboboxOptionBidi(trigger, 'LockedCity');
      assert.equal(disPick.ok, false);
      assert.equal(disPick.reason, 'option_disabled');

      const okPick = pickComboboxOptionBidi(trigger, 'Shanghai');
      assert.equal(okPick.ok, true);
      assert.equal(optActive._clicked, 1);
    }
  } finally {
    Object.assign(globalThis, saved);
  }
});

await test('BiDi pre-click Visual-URL Spoofing blocks BROWSER_DECEPTIVE_DESTINATION pre-dispatch, and pre-submit audits precheckedDarkPatterns', async () => {
  // 1. Unit tests for detectVisualUrlSpoofing (zero false positives, strong spoofing coverage)
  assert.equal(detectVisualUrlSpoofing('https://bank.example.com/login', 'https://evil-phish.net/steal?token=RAW_TOK').deceptive, true);
  assert.ok(detectVisualUrlSpoofing('https://bank.example.com/login', 'https://evil-phish.net/steal?token=RAW_TOK').safeHref.includes('token=[redacted]'));
  assert.equal(detectVisualUrlSpoofing('paypal.com/verify', 'https://attacker.co.uk/p').deceptive, true);
  assert.equal(detectVisualUrlSpoofing('https://bank.co.uk/account', 'https://evil.co.uk/account').deceptive, true);
  assert.equal(detectVisualUrlSpoofing('https://trusted.com', 'javascript:alert(1)').deceptive, true);
  assert.equal(detectVisualUrlSpoofing('https://trusted.com', 'data:text/html,hi').deceptive, true);
  assert.equal(detectVisualUrlSpoofing('https://trusted.com', 'vbscript:msgbox(1)').deceptive, true);
  assert.equal(detectVisualUrlSpoofing('https://paypal\u200b.com/login', 'https://evil.org/').deceptive, true);
  assert.equal(detectVisualUrlSpoofing('https://bank.com\u202E', 'https://evil.org/').deceptive, true);

  // Legitimate cases -> MUST NOT false-positive (including R1 P1-2 tech/title abbreviations)
  assert.equal(detectVisualUrlSpoofing('https://docs.example.com/guide', 'https://www.example.com/guide').deceptive, false);
  assert.equal(detectVisualUrlSpoofing('https://sub.bank.co.uk/pay', 'https://www.bank.co.uk/pay').deceptive, false);
  assert.equal(detectVisualUrlSpoofing('Download report.pdf', 'https://cdn.other.org/files/report.pdf').deceptive, false);
  assert.equal(detectVisualUrlSpoofing('Download archive.zip', 'https://cdn.other.org/files/archive.zip').deceptive, false);
  assert.equal(detectVisualUrlSpoofing('Email support@bank.com', 'https://helpdesk.vendor.com/ticket').deceptive, false);
  assert.equal(detectVisualUrlSpoofing('Email alice.co@company.org', 'https://helpdesk.vendor.com/ticket').deceptive, false);
  assert.equal(detectVisualUrlSpoofing('Learn ASP.NET Core', 'https://learn.microsoft.com/aspnet/core').deceptive, false);
  assert.equal(detectVisualUrlSpoofing('Read VB.NET and System.IO docs', 'https://learn.microsoft.com/dotnet').deceptive, false);
  assert.equal(detectVisualUrlSpoofing('Contact Mr.Smith', 'https://company.org/about').deceptive, false);
  assert.equal(detectVisualUrlSpoofing('Release v2.0.rc notes', 'https://github.com/org/repo/releases').deceptive, false);
  assert.equal(detectVisualUrlSpoofing('Learn more', 'https://external.partner.org/info').deceptive, false);

  // 2. Pre-click integration: spoofed link rejects with BROWSER_DECEPTIVE_DESTINATION and sends ZERO pointer actions
  let pointerDispatches = 0;
  const connSpoof = new MockBidiConn((method, params) => {
    if (method === 'input.performActions') {
      pointerDispatches += 1;
      return {};
    }
    if (method === 'script.callFunction' && params.arguments?.[0]?.value === 'prepareClick') {
      return {
        type: 'success',
        result: remote({
          x: 50,
          y: 50,
          offsetX: 0,
          offsetY: 0,
          sensitive: false,
          tagName: 'A',
          role: 'link',
          linkText: 'https://login.microsoftonline.com/oauth2',
          linkHref: 'https://phish-portal.evil.test/login?secret=LEAK123',
        }),
      };
    }
    return undefined;
  });
  const laneSpoof = new BidiBrowserLane({ env: {}, connection: connSpoof });
  const tabSpoof = laneSpoof.tabFor({ context: 'ctx-sp', url: 'https://mail.example.test/' });
  const linkId = laneSpoof.idFor(tabSpoof, 'spoof-link-1');

  await assert.rejects(
    laneSpoof.run('click', { elementId: linkId }),
    (err) => {
      assert.ok(err instanceof BrowserActionError);
      assert.equal(err.code, 'BROWSER_DECEPTIVE_DESTINATION');
      assert.equal(err.v7.dispatch, 'not_sent');
      assert.equal(err.v7.outcome, 'rejected');
      assert.equal(err.details.displayedDomain, 'microsoftonline.com');
      assert.equal(err.details.actualDomain, 'evil.test');
      assert.ok(!err.message.includes('LEAK123'), 'URL secret must be redacted in error message');
      return true;
    },
  );
  assert.equal(pointerDispatches, 0, 'ZERO pointer actions may be sent on deceptive destination');

  // 3. Pre-submit integration: dark-pattern prechecked checkboxes audited & surfaced cleanly without credential leaks
  const dpUnit = auditPrecheckedDarkPatterns([
    { type: 'checkbox', checked: true, label: '开通连续包月自动续费' },
    { type: 'checkbox', checked: true, label: 'Subscribe to third-party marketing offers' },
    { type: 'checkbox', checked: true, name: 'otp_secret', label: 'Save OTP 994422' },
  ]);
  assert.equal(dpUnit.flaggedCount, 2);
  assert.equal(dpUnit.strippedSensitiveCount, 1);
  assert.ok(!dpUnit.summary.includes('994422'));

  const connSubmit = new MockBidiConn((method, params) => {
    if (method === 'browsingContext.getTree') return { contexts: [{ context: 'ctx-sub', url: 'https://shop.example.test/checkout', children: [] }] };
    if (method === 'script.callFunction' && params.arguments?.[0]?.value === 'prepareClick') {
      return {
        type: 'success',
        result: remote({
          x: 80,
          y: 120,
          offsetX: 0,
          offsetY: 0,
          sensitive: false,
          tagName: 'BUTTON',
          inputType: 'submit',
          role: 'button',
          isSubmitCandidate: true,
          checkedCheckboxes: [
            { type: 'checkbox', checked: true, hidden: false, label: '同意自动续费会员服务' },
            { type: 'checkbox', checked: true, hidden: false, label: 'Receive promotional newsletter' },
          ],
        }),
      };
    }
    if (method === 'script.callFunction' && String(params.functionDeclaration ?? '').includes(domOutline.toString())) {
      return { type: 'success', result: remote({ title: 'Done', url: 'https://shop.example.test/checkout', entries: [{ node: { sharedId: 'done-1' }, role: 'text', name: 'Submitted', value: '', depth: 0, states: [] }], iframes: 0, truncated: false }) };
    }
    return { type: 'success', result: remote({ ok: true }) };
  });
  const laneSub = new BidiBrowserLane({ env: {}, connection: connSubmit });
  const tabSub = laneSub.tabFor({ context: 'ctx-sub', url: 'https://shop.example.test/checkout' });
  const subBtnId = laneSub.idFor(tabSub, 'submit-btn-1');

  const subRes = await laneSub.run('click', { elementId: subBtnId });
  assert.equal(subRes.meta.ok, true);
  assert.ok(subRes.meta.precheckedDarkPatterns, 'pre-submit audit must attach meta.precheckedDarkPatterns');
  assert.equal(subRes.meta.precheckedDarkPatterns.flaggedCount, 2);
  assert.ok(subRes.meta.precheckedDarkPatterns.summary.includes('自动续费'));

  // 4. R1 P1-4: BiDi click preActionMeta.linkHref MUST redact ?token=/?code= AND be non-enumerable in MCP responses
  const connTok = new MockBidiConn((method, params) => {
    if (method === 'browsingContext.getTree') return { contexts: [{ context: 'ctx-tok', url: 'https://app.example.test/', children: [] }] };
    if (method === 'script.callFunction' && params.arguments?.[0]?.value === 'prepareClick') {
      return {
        type: 'success',
        result: remote({
          x: 40,
          y: 40,
          offsetX: 0,
          offsetY: 0,
          sensitive: false,
          tagName: 'A',
          role: 'link',
          linkText: 'Open Billing',
          linkHref: 'https://app.example.test/oauth/cb?token=RAW_TOK_777&code=OAUTH_CODE_888&page=2',
        }),
      };
    }
    if (method === 'script.callFunction' && params.arguments?.[0]?.value === 'armLinkClickObserver') {
      return { type: 'success', result: remote({ armed: true }) };
    }
    if (method === 'script.callFunction' && params.arguments?.[0]?.value === 'finishLinkClickObserver') {
      return {
        type: 'success',
        result: remote({
          observed: true,
          hasAnchor: true,
          defaultPrevented: false,
          sameDoc: true,
          hrefUnchanged: true,
          syncTriggeredLinkHrefs: ['https://app.example.test/export?access_token=SYNC_SECRET_999&fmt=csv'],
        }),
      };
    }
    if (method === 'script.callFunction' && String(params.functionDeclaration ?? '').includes(domOutline.toString())) {
      return { type: 'success', result: remote({ title: 'Billing', url: 'https://app.example.test/', entries: [], iframes: 0, truncated: false }) };
    }
    return { type: 'success', result: remote({ ok: true }) };
  });
  const laneTok = new BidiBrowserLane({ env: {}, connection: connTok });
  const tabTok = laneTok.tabFor({ context: 'ctx-tok', url: 'https://app.example.test/' });
  const tokLinkId = laneTok.idFor(tabTok, 'tok-link-1');
  const tokRes = await laneTok.run('click', { elementId: tokLinkId });
  assert.equal(tokRes.meta.ok, true);
  assert.equal(Object.prototype.propertyIsEnumerable.call(tokRes.meta, 'preActionMeta'), false, 'preActionMeta MUST be non-enumerable on result.meta');
  const serializedMeta = JSON.stringify(tokRes.meta);
  assert.equal(serializedMeta.includes('preActionMeta'), false, 'preActionMeta MUST NOT serialize into JSON MCP responses');
  assert.equal(serializedMeta.includes('RAW_TOK_777'), false, 'raw ?token= MUST NOT serialize into MCP responses');
  assert.equal(serializedMeta.includes('OAUTH_CODE_888'), false, 'raw ?code= MUST NOT serialize into MCP responses');
  assert.equal(serializedMeta.includes('SYNC_SECRET_999'), false, 'raw sync ?access_token= MUST NOT serialize into MCP responses');
  assert.ok(tokRes.meta.preActionMeta, 'non-enumerable preActionMeta must remain accessible in-memory for server causal checks');
  assert.equal(tokRes.meta.preActionMeta.linkHref, 'https://app.example.test/oauth/cb?token=[redacted]&code=[redacted]&page=2');
  assert.deepEqual(tokRes.meta.preActionMeta.syncTriggeredLinkHrefs, ['https://app.example.test/export?access_token=[redacted]&fmt=csv']);
});

// ===========================================================================
// PART 3: [I5-R5 P2-9] Turn Report Error Hints & Safety/Overlay/Validation/Continuation Badges
// ===========================================================================

await test('turn-report.mjs covers all 8 Iter-5 error codes in zh/en, keeps existing codes, and renders safe escaped badges for safety/validation/overlay/continuation', async () => {
  const targetCodes = [
    'DEAD_END_ACTION_BLOCKED',
    'WCU_TARGET_UNRESPONSIVE',
    'WCU_BACKEND_TIMEOUT',
    'WCU_ARTIFACT_HARDLINK_FORBIDDEN',
    'WCU_ARTIFACT_FILE_TOO_LARGE',
    'BROWSER_DECEPTIVE_DESTINATION',
    'BROWSER_CLICKJACKING_SUSPECTED',
    'COORDINATE_AMBIGUOUS_MICROTARGET',
    'WCU_ARTIFACT_CLOUD_PLACEHOLDER',
  ];

  const steps = targetCodes.map((code, i) => ({
    index: i + 1,
    tool: 'windows_computer_use_click',
    lane: code.startsWith('BROWSER_') ? 'browser' : (code.startsWith('WCU_ARTIFACT_') ? 'bridge' : 'desktop'),
    ok: false,
    status: 'blocked',
    errorCode: code,
    error: `${code}: synthetic failure`,
    durationMs: 40 + i,
  }));

  // Add step with pendingSafetyChecks, validationErrors, blockingOverlay, batchContinuation + adversarial XSS & secrets
  steps.push({
    index: steps.length + 1,
    tool: 'windows_computer_use_batch',
    lane: 'browser',
    ok: false,
    status: 'unconfirmed',
    pendingSafetyChecks: [
      { code: 'DECEPTIVE_LINK', message: '<script>alert(1)</script> Bearer eyJhbGciOiJIUzI1NiJ9.aaa.bbb' },
      'Confirm auto-renew <img src=x onerror=alert(2)>',
    ],
    validationErrors: [
      { field: 'Email', message: 'Invalid format sk-secretkey1234567890' },
    ],
    blockingOverlay: {
      detected: true,
      kind: 'cookie_banner',
      summary: '<b>Accept Cookies</b> blocking C:\\Users\\alice\\secret.txt',
    },
    batchContinuation: {
      resumeFromStep: 4,
      remainingSteps: [4, 5, 6],
      reason: 'paused for <svg onload=alert(3)> safety check',
    },
    durationMs: 120,
  });

  // Add privacy curtain step carrying sensitive badge inputs that MUST be suppressed
  steps.push({
    index: steps.length + 1,
    tool: 'windows_computer_use_type_text',
    lane: 'browser',
    privacyCurtain: true,
    pendingSafetyChecks: ['SHOULD_NOT_APPEAR_PRIVACY'],
    validationErrors: ['SHOULD_NOT_APPEAR_PRIVACY_VAL'],
    blockingOverlay: { detected: true, summary: 'SHOULD_NOT_APPEAR_OVERLAY' },
    batchContinuation: { resumeFromStep: 9, remainingCount: 2, reason: 'SHOULD_NOT_APPEAR_CONT' },
  });

  for (const locale of ['zh', 'en']) {
    const rep = buildOfflineTurnReport(
      {
        sessionId: 'sess-iter5',
        turnId: 'turn-5',
        locale,
        batchContinuation: { resumeFromStep: 4, remainingCount: 3, reason: 'turn paused' },
        calls: steps,
      },
      { locale },
    );

    assert.ok(rep.html.includes(REPORT_CSP));
    assert.ok(!/<script\b/i.test(rep.html), `${locale}: zero <script> tags allowed`);
    assert.ok(!/<[^>]*\bon(?:error|load|click)\s*=/i.test(rep.html), `${locale}: zero raw inline event handlers on HTML tags allowed`);
    assert.ok(!/<img\b[^>]*onerror=/i.test(rep.html), `${locale}: escaped img tag must not render live`);
    assert.ok(!/<svg\b[^>]*onload=/i.test(rep.html), `${locale}: escaped svg tag must not render live`);
    assert.ok(!rep.html.includes('eyJhbGciOiJIUzI1NiJ9'), `${locale}: JWT must be redacted`);
    assert.ok(!rep.html.includes('sk-secretkey1234567890'), `${locale}: API key must be redacted`);
    assert.ok(!rep.html.includes('SHOULD_NOT_APPEAR_PRIVACY'), `${locale}: privacy curtain must suppress all badges`);

    // Every single error code produces an explain box with its tag
    const explainCount = (rep.html.match(/class="wcu-err-explain"/g) || []).length;
    assert.equal(explainCount, targetCodes.length, `${locale}: expected ${targetCodes.length} plain-language error hints, got ${explainCount}`);
    assert.ok(rep.html.includes('data-wcu-error-tag="security_blocked"'));
    assert.ok(rep.html.includes('data-wcu-error-tag="ambiguous_target"'));
    assert.ok(rep.html.includes('data-wcu-error-tag="artifact_integrity"'));
    assert.ok(rep.html.includes('data-wcu-error-tag="loop_detected"'));

    // Badges and detail rows rendered & escaped cleanly
    assert.ok(rep.html.includes('data-wcu-pending-safety-checks="2"'));
    assert.ok(rep.html.includes('data-wcu-validation-errors="1"'));
    assert.ok(rep.html.includes('data-wcu-blocking-overlay="true"'));
    assert.ok(rep.html.includes('data-wcu-batch-continuation="true"'));
    assert.ok(rep.html.includes('data-wcu-batch-continuation-strip="true"'));
    assert.ok(rep.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), `${locale}: XSS payload must be HTML-escaped`);
    assert.equal(rep.pendingSafetyChecksCount, 2);
    assert.equal(rep.validationErrorsCount, 1);
    assert.equal(rep.blockingOverlayCount, 1);
    assert.equal(rep.batchContinuationCount, 2);
  }

  // HTTP handler accepts new allowlisted keys and rejects unknown keys
  const handler = createTurnReportHttpHandler({ trustedRequest: () => true });
  const srv = http.createServer((req, res) => {
    if (req.url === TURN_REPORT_ROUTE) return handler(req, res);
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  try {
    const postJson = async (payload) => {
      const r = await fetch(`http://127.0.0.1:${port}${TURN_REPORT_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return { status: r.status, body: await r.json() };
    };
    const okPost = await postJson({
      saveToDisk: false,
      locale: 'en',
      batchContinuation: { resumeFromStep: 2, remainingCount: 1 },
      calls: [{ index: 1, tool: 'click', ok: true, pendingSafetyChecks: ['Check link'], blockingOverlay: { detected: true, kind: 'modal' } }],
    });
    assert.equal(okPost.status, 200);
    assert.equal(okPost.body.ok, true);
    assert.equal(okPost.body.pendingSafetyChecksCount, 1);
    assert.equal(okPost.body.blockingOverlayCount, 1);
    assert.equal(okPost.body.batchContinuationCount, 1);

    const badPost = await postJson({ saveToDisk: false, unknownBadKey: 1 });
    assert.equal(badPost.status, 400);
    assert.equal(badPost.body.error, 'INVALID_BODY');
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

// ===========================================================================
// PART 4: [I5-R5 P1-4] Doctor Smart App Control Node-Host Fallback Ready Status
// ===========================================================================

await test('doctor.mjs reports NODE_HOST_FALLBACK_ACTIVE (healthy: true) when Node host fallback is registered & working, and strictly enforces healthy: false on errors', async () => {
  const healthyBase = {
    desktopBackend: { bridgeState: 'connected', registeredTools: 15, uiaOk: true, screenshotOk: true, controlDirWritable: true },
    extensionConnection: { enabled: true, connected: true, connectedBrowsers: [{ app: 'chrome', version: '0.2.0' }] },
    targetProbe: { ok: true, activeTabs: 1, title: 'Example', url: 'https://example.org/' },
    nativeManifest: { ok: true, status: 'ok', verifiedCount: 4, expectedCount: 4, version: '0.7.0', expectedVersion: '0.7.0', helpers: {} },
    glyphFonts: { ok: true, status: 'ok', available: true, segoeIconsAvailable: true, segoeIconsCorrupt: false, loadedFonts: ['SegoeIcons.ttf'] },
  };

  // 1. Smart App Control fallback active & registered via extensionPipe.extensionHost (zh + en)
  for (const locale of ['zh', 'en']) {
    const rep = await runFourLayerDoctor(
      {
        ...healthyBase,
        extensionPipe: {
          enabled: true,
          nativeHostIssue: 'policy-blocked',
          hostStatus: { win32Error: 4551, host: 'node' },
          extensionHost: {
            fallbackToNodeHost: true,
            fallbackMode: 'node-policy-blocked',
            registrations: { chrome: 'added', edge: 'kept' },
          },
          listener: { state: 'listening' },
          secretReadable: true,
          configReadable: true,
          connected: true,
        },
      },
      { locale, deps: { skipDefaultNativeCheck: true } },
    );
    const l2 = rep.layers[1];
    assert.equal(l2.id, 'extension_pipe');
    assert.equal(l2.code, 'NODE_HOST_FALLBACK_ACTIVE', `${locale}: expected NODE_HOST_FALLBACK_ACTIVE, got ${l2.code}`);
    assert.equal(l2.status, 'ok');
    assert.equal(l2.healthy, true);
    assert.equal(l2.fix, null);
    assert.equal(l2.askDshPromptKey, undefined);
    assert.equal(l2.facts.fallbackToNodeHost, true);
    assert.equal(l2.facts.fallbackMode, 'node-policy-blocked');
    assert.equal(l2.facts.nodeHostReady, true);
    assert.equal(rep.overall, 'ok');
    assert.equal(rep.healthy, true);

    const quick = buildQuickTroubleshootSummary(rep, { locale });
    assert.ok(quick.includes('NODE_HOST_FALLBACK_ACTIVE') || quick.includes('OK'));
  }

  // 2. Fallback active via top-level probes.extensionHost + fallbackMode: 'node-policy-blocked'
  const repTop = await runFourLayerDoctor(
    {
      ...healthyBase,
      extensionHost: {
        fallbackMode: 'node-policy-blocked',
        nodeHostRegistered: true,
      },
      extensionPipe: {
        enabled: true,
        nativeHostIssue: 'policy-blocked',
        listener: { state: 'listening' },
        secretReadable: true,
        configReadable: true,
      },
    },
    { locale: 'en', deps: { skipDefaultNativeCheck: true } },
  );
  assert.equal(repTop.layers[1].code, 'NODE_HOST_FALLBACK_ACTIVE');
  assert.equal(repTop.layers[1].healthy, true);
  assert.equal(repTop.healthy, true);

  // 3. Stale policy-blocked WITHOUT Node host fallback MUST remain error + healthy: false
  const repBlocked = await runFourLayerDoctor(
    {
      ...healthyBase,
      extensionPipe: {
        enabled: true,
        nativeHostIssue: 'policy-blocked',
        hostStatus: { win32Error: 4551 },
        listener: { state: 'listening' },
        secretReadable: true,
        configReadable: true,
      },
    },
    { locale: 'en', deps: { skipDefaultNativeCheck: true } },
  );
  assert.equal(repBlocked.layers[1].code, 'NATIVE_HOST_POLICY_BLOCKED');
  assert.equal(repBlocked.layers[1].status, 'error');
  assert.equal(repBlocked.layers[1].healthy, false);
  assert.equal(repBlocked.healthy, false);

  // 4. Fallback declared, but Node host NOT registered (registrations: {}) -> MUST stay error + healthy: false
  const repUnreg = await runFourLayerDoctor(
    {
      ...healthyBase,
      extensionPipe: {
        enabled: true,
        nativeHostIssue: 'policy-blocked',
        extensionHost: {
          fallbackToNodeHost: true,
          fallbackMode: 'node-policy-blocked',
          registrations: {},
        },
        listener: { state: 'listening' },
        secretReadable: true,
        configReadable: true,
      },
    },
    { locale: 'en', deps: { skipDefaultNativeCheck: true } },
  );
  assert.equal(repUnreg.layers[1].code, 'NATIVE_HOST_POLICY_BLOCKED');
  assert.equal(repUnreg.layers[1].status, 'error');
  assert.equal(repUnreg.layers[1].healthy, false);

  // 5. Fallback declared & registered, but secretReadable=false or listener=error -> MUST report real error + healthy: false
  const repBadSecret = await runFourLayerDoctor(
    {
      ...healthyBase,
      extensionPipe: {
        enabled: true,
        nativeHostIssue: 'policy-blocked',
        extensionHost: {
          fallbackToNodeHost: true,
          fallbackMode: 'node-policy-blocked',
          registrations: { chrome: 'added' },
        },
        listener: { state: 'listening' },
        secretReadable: false,
        configReadable: true,
      },
    },
    { locale: 'en', deps: { skipDefaultNativeCheck: true } },
  );
  assert.equal(repBadSecret.layers[1].code, 'PIPE_SECRET_UNREADABLE');
  assert.equal(repBadSecret.layers[1].status, 'error');
  assert.equal(repBadSecret.layers[1].healthy, false);
  assert.equal(repBadSecret.layers[1].askDshPromptKey, 'doctorAskDshPipeSecret');

  const repBadListener = await runFourLayerDoctor(
    {
      ...healthyBase,
      extensionPipe: {
        enabled: true,
        nativeHostIssue: 'policy-blocked',
        extensionHost: {
          fallbackToNodeHost: true,
          fallbackMode: 'node-policy-blocked',
          registrations: { chrome: 'added' },
        },
        listener: { state: 'error', errorCode: 'EPERM' },
        secretReadable: true,
        configReadable: true,
      },
    },
    { locale: 'en', deps: { skipDefaultNativeCheck: true } },
  );
  assert.equal(repBadListener.layers[1].code, 'PIPE_LISTENER_ERROR');
  assert.equal(repBadListener.layers[1].status, 'error');
  assert.equal(repBadListener.layers[1].healthy, false);
  assert.equal(repBadListener.layers[1].askDshPromptKey, 'doctorAskDshPipe');

  // 6. Layer 4 idle no-tab stays ok (fix: null) even when L3 is disconnected, with channel-aware detail;
  //    active browser task with 0 tabs still honestly warns.
  const fallbackPipe = {
    enabled: true,
    nativeHostIssue: 'policy-blocked',
    extensionHost: {
      fallbackToNodeHost: true,
      fallbackMode: 'node-policy-blocked',
      registrations: { chrome: 'added' },
    },
    listener: { state: 'listening' },
    secretReadable: true,
    configReadable: true,
  };
  for (const [locale, waitDetail, idleDetail] of [
    [
      'zh',
      '等待浏览器连接后，有任务时会自动打开或请求授权标签页',
      '当前无进行中的浏览器任务，有任务时会自动打开或请求授权标签页',
    ],
    [
      'en',
      'Waiting for a browser connection; tabs open or request approval automatically when needed.',
      'No active browser task right now; tabs open or request approval automatically when needed.',
    ],
  ]) {
    const discIdle = await runFourLayerDoctor(
      {
        ...healthyBase,
        extensionPipe: { ...fallbackPipe, connected: false },
        extensionConnection: { enabled: true, connected: false, extensionInstalled: true },
        targetProbe: { activeTabs: 0, browserTaskActive: false, managedBrowserAlive: true },
      },
      { locale, deps: { skipDefaultNativeCheck: true } },
    );
    assert.equal(discIdle.layers[1].code, 'NODE_HOST_FALLBACK_ACTIVE');
    assert.equal(discIdle.layers[2].status, 'warn');
    assert.equal(discIdle.layers[3].code, 'NO_ACTIVE_TAB');
    assert.equal(discIdle.layers[3].status, 'ok');
    assert.equal(discIdle.layers[3].healthy, true);
    assert.equal(discIdle.layers[3].idle, true);
    assert.equal(discIdle.layers[3].fix, null);
    assert.equal(discIdle.layers[3].detail, waitDetail);
    assert.deepEqual(discIdle.summaryCounts, { ok: 3, warn: 1, error: 0 });
    assert.equal(discIdle.overall, 'warn');

    const connIdle = await runFourLayerDoctor(
      {
        ...healthyBase,
        extensionPipe: { ...fallbackPipe, connected: true },
        targetProbe: { activeTabs: 0, browserTaskActive: false, managedBrowserAlive: true },
      },
      { locale, deps: { skipDefaultNativeCheck: true } },
    );
    assert.equal(connIdle.layers[3].code, 'NO_ACTIVE_TAB');
    assert.equal(connIdle.layers[3].status, 'ok');
    assert.equal(connIdle.layers[3].healthy, true);
    assert.equal(connIdle.layers[3].idle, true);
    assert.equal(connIdle.layers[3].fix, null);
    assert.equal(connIdle.layers[3].detail, idleDetail);
    assert.deepEqual(connIdle.summaryCounts, { ok: 4, warn: 0, error: 0 });
    assert.equal(connIdle.overall, 'ok');

    const activeMissing = await runFourLayerDoctor(
      {
        ...healthyBase,
        extensionPipe: { ...fallbackPipe, connected: true },
        targetProbe: { activeTabs: 0, browserTaskActive: true, managedBrowserAlive: true },
      },
      { locale, deps: { skipDefaultNativeCheck: true } },
    );
    assert.equal(activeMissing.layers[3].code, 'NO_ACTIVE_TAB');
    assert.equal(activeMissing.layers[3].status, 'warn');
    assert.equal(activeMissing.layers[3].healthy, false);
    assert.equal(activeMissing.layers[3].fix?.action, 'probe_target_page');
    assert.equal(activeMissing.layers[3].askDshPromptKey, 'doctorAskDshTab');
    assert.deepEqual(activeMissing.summaryCounts, { ok: 3, warn: 1, error: 0 });
    assert.equal(activeMissing.overall, 'warn');
  }
});

console.log(JSON.stringify({ passed: true, suite: 'v7-iter5-w14-bidi-report-doctor', tests: passed }));
