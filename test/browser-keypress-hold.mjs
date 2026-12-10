// Regression tests for Issue #148: browser keypress holdMs (0..10000 ms).
// Covers real 30fps/rAF frame-sampling hold detection, paired keyUp release,
// extension 0.1.1 debug-policy payload compatibility, zero auto-repeat characters,
// cancel/dialog/lost-ack/disconnect cleanup, deadline zero-dispatch guard,
// desktop/thenKeys/navigation/BiDi refusals, and batch integration.
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserLane } from '../mcp/browser.mjs';
import { BidiBrowserLane } from '../mcp/browser-bidi.mjs';
import { McpTestClient } from './mcp-test-client.mjs';
import { makePrivateTemp } from './private-temp.mjs';

const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-keypress-hold-'));
makePrivateTemp(tempRoot);

// Extract the exact Input.dispatchKeyEvent field whitelist from extension/debug-policy.js
// to guarantee 0.1.1 extension compatibility (no rejected fields like autoRepeat).
const debugPolicySrc = readFileSync(path.join(import.meta.dirname, '../extension/debug-policy.js'), 'utf8');
const policyMatch = /'Input\.dispatchKeyEvent'\s*:\s*\[([^\]]+)\]/.exec(debugPolicySrc);
assert.ok(policyMatch, 'Could not locate Input.dispatchKeyEvent whitelist in extension/debug-policy.js');
const ALLOWED_EXT_KEY_FIELDS = new Set(
  policyMatch[1].split(',').map(s => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
);

function assertExtensionCompatibleKeyEvent(params) {
  for (const field of Object.keys(params)) {
    assert.ok(
      ALLOWED_EXT_KEY_FIELDS.has(field),
      `Input.dispatchKeyEvent field "${field}" is NOT allowed by extension/debug-policy.js (${[...ALLOWED_EXT_KEY_FIELDS].join(', ')})`
    );
  }
}

// --- Part 1: Deterministic unit contracts ---
{
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_HEADLESS: '1', WCU_BROWSER_PROFILE: path.join(tempRoot, 'unit') } });
  const makeTab = sendImpl => {
    const sent = [];
    const tab = {
      key: 'tunit1',
      targetId: 'target-1',
      sessionId: 'sess-1',
      document: 'doc-1',
      dialog: null,
      dialogWaiters: [],
      closed: false,
      crashed: false,
      browser: {
        key: 'bunit1',
        source: 'agent',
        cdp: {
          closed: false,
          async send(method, params, sessionId) {
            if (method === 'Input.dispatchKeyEvent') assertExtensionCompatibleKeyEvent(params);
            sent.push({ method, params, sessionId });
            if (sendImpl) return sendImpl(method, params, sessionId, sent, tab);
            return {};
          },
        },
      },
    };
    return { tab, sent };
  };

  // 1a. Pre-dispatch refusals: open dialog, navigation/reload shortcuts, budget too short, already cancelled.
  {
    const { tab, sent } = makeTab();
    tab.dialog = { type: 'alert', message: 'hi' };
    await assert.rejects(() => lane.key(tab, ['Enter'], { holdMs: 200 }), /BROWSER_DIALOG_OPEN/);
    assert.equal(sent.length, 0, 'holdMs with open dialog must dispatch 0 events');
  }
  for (const chord of [['alt', 'left'], ['alt', 'right'], ['f5'], ['ctrl', 'r']]) {
    const { tab, sent } = makeTab();
    await assert.rejects(() => lane.key(tab, chord, { holdMs: 200 }), /INVALID_ARGUMENTS/);
    assert.equal(sent.length, 0, `holdMs with ${chord.join('+')} must dispatch 0 events`);
  }
  {
    const { tab, sent } = makeTab();
    await assert.rejects(
      () => lane.key(tab, ['w'], { holdMs: 500, request: { deadlineMs: Date.now() + 300 } }),
      /BROWSER_TIMEOUT/
    );
    assert.equal(sent.length, 0, 'Insufficient batch budget must dispatch 0 events');
  }
  {
    const { tab, sent } = makeTab();
    await assert.rejects(
      () => lane.key(tab, ['w'], { holdMs: 200, request: { cancelled: true } }),
      /COMPUTER_USE_CANCELLED/
    );
    assert.equal(sent.length, 0, 'Already cancelled request must dispatch 0 events');
  }

  // 1b. Duplicate modifiers deduplicated and modifier masks stay symmetric across down & up.
  {
    const { tab, sent } = makeTab();
    const res = await lane.key(tab, ['ctrl', 'control', 'shift', 'w'], { holdMs: 80 });
    assert.ok(res.heldMs >= 60, `expected heldMs >= 60, got ${res.heldMs}`);
    assert.equal(sent.length, 6, 'Deduplicated Ctrl+Shift+W should send 3 downs + 3 ups');
    assert.deepEqual(
      sent.map(e => `${e.params.type}:${e.params.key}:${e.params.modifiers}`),
      [
        'rawKeyDown:Control:2',
        'rawKeyDown:Shift:10',
        'rawKeyDown:W:10',
        'keyUp:W:10',
        'keyUp:Shift:2',
        'keyUp:Control:0',
      ]
    );
  }

  // 1c. Lost ack on keyDown MUST still send paired keyUp in finally!
  {
    let downCount = 0;
    const { tab, sent } = makeTab(async (_method, params) => {
      if (params.type === 'keyDown' || params.type === 'rawKeyDown') {
        downCount++;
        if (downCount === 2) throw new Error('BROWSER_TIMEOUT: simulated lost ack on main keyDown');
      }
      return {};
    });
    await assert.rejects(() => lane.key(tab, ['shift', 'w'], { holdMs: 200 }), /simulated lost ack/);
    const ups = sent.filter(e => e.params.type === 'keyUp');
    assert.deepEqual(ups.map(e => e.params.key), ['W', 'Shift'], 'Lost keyDown ack must still release main key then modifier in reverse order');
  }

  // 1d. Cancellation mid-hold releases keys promptly and throws COMPUTER_USE_CANCELLED.
  {
    const { tab, sent } = makeTab();
    const request = { cancelled: false };
    setTimeout(() => { request.cancelled = true; }, 80);
    const t0 = performance.now();
    await assert.rejects(() => lane.key(tab, ['shift', 'd'], { holdMs: 4000, request }), /COMPUTER_USE_CANCELLED/);
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 1000, `Cancel must release early, took ${Math.round(elapsed)} ms`);
    const ups = sent.filter(e => e.params.type === 'keyUp');
    assert.deepEqual(ups.map(e => e.params.key), ['D', 'Shift'], 'Cancel mid-hold must release all pressed keys');
  }

  // 1e. JS dialog appearing mid-hold releases keys directly on original session WITHOUT dismissing dialog.
  {
    const { tab, sent } = makeTab();
    setTimeout(() => {
      tab.dialog = { type: 'alert', message: 'mid-hold dialog' };
      for (const wake of tab.dialogWaiters.splice(0)) wake();
    }, 70);
    const res = await lane.key(tab, ['w'], { holdMs: 3000 });
    assert.equal(res.releasedEarly, 'dialog');
    assert.ok(tab.dialog, 'Dialog must remain untouched');
    assert.deepEqual(sent.map(e => e.params.type), ['keyDown', 'keyUp'], 'Dialog mid-hold must NOT swallow keyUp');
  }

  // 1f. Transport disconnect mid-hold reports releaseUnconfirmed=true without reconnecting or throwing cleanup crash.
  {
    const { tab, sent } = makeTab();
    setTimeout(() => { tab.browser.cdp.closed = true; }, 60);
    const res = await lane.key(tab, ['w'], { holdMs: 2000 });
    assert.equal(res.releasedEarly, 'closed');
    assert.equal(res.releaseUnconfirmed, true);
    assert.equal(sent.filter(e => e.params.type === 'keyUp').length, 0, 'Closed transport must not attempt send on dead socket');
  }

  // 1g. Navigation mid-hold stops early and releases on original session.
  {
    const { tab, sent } = makeTab();
    setTimeout(() => { tab.document = 'doc-2'; }, 70);
    const res = await lane.key(tab, ['w'], { holdMs: 2000 });
    assert.equal(res.releasedEarly, 'navigated');
    assert.equal(sent.filter(e => e.params.type === 'keyUp' && e.sessionId === 'sess-1').length, 1);
  }

  // 1h. Firefox BiDi explicitly rejects holdMs > 0 with BROWSER_BIDI_UNSUPPORTED.
  {
    const bidi = new BidiBrowserLane({ env: {} });
    const fakeBidiTab = { key: 'tbidi1', context: 'ctx-1', url: 'https://example.com', ids: new Map(), byShared: new Map(), promptWaiters: new Set(), dialog: null, closed: false };
    bidi.tabs.set('tbidi1', fakeBidiTab);
    bidi.connection = { closed: false, async send() { return {}; } };
    await assert.rejects(
      () => bidi.run('keypress', { browserTab: 'tbidi1', keys: ['w'], holdMs: 300 }, {}),
      /BROWSER_BIDI_UNSUPPORTED/
    );
  }

  lane.close();
}

// --- Part 2: Real headless Chromium/Edge end-to-end MCP tests (30fps game loop + batch + MCP schema validation) ---
const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  if (req.url === '/dialog-on-key') {
    res.end(`<!doctype html><title>DIALOG-HOLD</title>
      <p id="log">downs=0 ups=0</p>
      <script>
        let downs = 0, ups = 0;
        const render = () => { document.getElementById('log').textContent = 'downs=' + downs + ' ups=' + ups; };
        window.addEventListener('keydown', e => {
          if (e.code === 'KeyK') {
            downs++; render();
            setTimeout(() => alert('HOLD_DIALOG'), 60);
          }
        });
        window.addEventListener('keyup', e => {
          if (e.code === 'KeyK') { ups++; render(); }
        });
      </script>`);
    return;
  }
  res.end(`<!doctype html><title>GAME-HOLD-148</title>
    <input id="box" type="text" autofocus />
    <p id="stats">READY</p>
    <script>
      const held = new Set();
      let downCount = 0, upCount = 0, repeatCount = 0, downAt = 0, lastGapMs = 0, sampledFrames = 0, shiftStuck = false;
      const update = () => {
        document.getElementById('stats').textContent =
          'DOWNS=' + downCount +
          ' UPS=' + upCount +
          ' REPEATS=' + repeatCount +
          ' GAP_MS=' + Math.round(lastGapMs) +
          ' FRAMES=' + sampledFrames +
          ' HELD=' + [...held].sort().join(',') +
          ' BOX=' + document.getElementById('box').value;
      };
      window.addEventListener('keydown', e => {
        if (e.repeat) repeatCount++;
        held.add(e.code);
        if (e.code === 'KeyW') { downCount++; downAt = performance.now(); }
        update();
      });
      window.addEventListener('keyup', e => {
        held.delete(e.code);
        if (e.code === 'KeyW') { upCount++; lastGapMs = performance.now() - downAt; }
        update();
      });
      // 30fps game-loop sampler (33ms period)
      setInterval(() => {
        if (held.has('KeyW')) { sampledFrames++; update(); }
      }, 33);
      document.getElementById('box').focus();
      update();
    </script>`);
});

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

const client = new McpTestClient(process.execPath, [path.join(import.meta.dirname, '../mcp/server.mjs')], {
  env: {
    ...process.env,
    WCU_BROWSER_HEADLESS: '1',
    WCU_BROWSER_ATTACH_USER: '0',
    WCU_BROWSER_EXTENSION_PIPE: '',
    WCU_BROWSER_SIGNIN: '0',
    WCU_BROWSER_PROFILE: path.join(tempRoot, 'mcp-profile'),
    WCU_TEST_NO_TAKEOVER: '1',
  },
});

async function call(tool, args, expectErrorPattern = null) {
  const response = await client.call('windows_computer_use_' + tool, args);
  const text = response.content.map(c => c.text ?? '').join('\n');
  if (expectErrorPattern) {
    assert.equal(response.isError, true, `Expected error ${expectErrorPattern}, got OK: ${text}`);
    assert.match(text, expectErrorPattern);
    return text;
  }
  assert.ok(!response.isError, `Unexpected tool error: ${text}`);
  return { meta: JSON.parse(response.content[0].text), page: response.content.slice(1).map(c => c.text ?? '').join('\n') };
}

try {
  await client.init();

  // 2a. MCP validation rejects desktop holdMs (both implicit desktop & explicit browserTab:"desktop") and out-of-range holdMs.
  await call('keypress', { keys: ['w'], holdMs: 300 }, /INVALID_ARGUMENTS/);
  await call('keypress', { browserTab: 'desktop', windowTitle: 'Nonexistent', keys: ['w'], holdMs: 300 }, /INVALID_ARGUMENTS/);
  await call('keypress', { keys: ['w'], holdMs: 10001 }, /INVALID_ARGUMENTS|maximum|holdMs/i);
  await call('keypress', { keys: ['w'], holdMs: -1 }, /INVALID_ARGUMENTS|minimum|holdMs/i);

  const opened = await call('set_value', { elementId: 'new-tab', value: `${baseUrl}/` });
  const tabId = opened.meta.opened.id;
  await call('keypress', { browserTab: tabId, keys: ['w'], thenKeys: [['d']], holdMs: 200 }, /INVALID_ARGUMENTS/);

  // 2b. Default tap (holdMs omitted / 0) keeps instant tap behavior.
  const tap = await call('keypress', { browserTab: tabId, keys: ['w'] });
  assert.equal(tap.meta.heldMs, undefined);
  assert.match(tap.page, /DOWNS=1 UPS=1 REPEATS=0/);

  // 2c. Hold 'w' for 350ms: 30fps loop samples multiple held frames, GAP_MS >= 300, no auto-repeat, only 1 character typed.
  const held = await call('keypress', { browserTab: tabId, keys: ['w'], holdMs: 350 });
  assert.ok(held.meta.heldMs >= 320, `expected meta.heldMs >= 320, got ${held.meta.heldMs}`);
  const m = /DOWNS=(\d+) UPS=(\d+) REPEATS=(\d+) GAP_MS=(\d+) FRAMES=(\d+) HELD=([^\s]*) BOX=([^\n"]*)/.exec(held.page);
  assert.ok(m, `Could not parse game stats from:\n${held.page}`);
  const [, downs, ups, repeats, gapMs, frames, stillHeld, boxVal] = m;
  assert.equal(Number(downs), 2);
  assert.equal(Number(ups), 2);
  assert.equal(Number(repeats), 0, 'Hold must NOT fabricate auto-repeat events');
  assert.ok(Number(gapMs) >= 280, `Expected real keydown->keyup GAP_MS >= 280, got ${gapMs}`);
  assert.ok(Number(frames) >= 5, `Expected 30fps sampler to observe >= 5 held frames, got ${frames}`);
  assert.equal(stillHeld, '', `Expected no stuck keys after hold, got HELD=${stillHeld}`);
  assert.equal(boxVal, 'ww', `Expected exactly 1 char per keypress (tap + hold), got BOX=${boxVal}`);

  // 2d. Hold with modifier chord (Shift+W) releases both W and Shift cleanly.
  const modHeld = await call('keypress', { browserTab: tabId, keys: ['shift', 'w'], holdMs: 200 });
  assert.ok(modHeld.meta.heldMs >= 180);
  assert.match(modHeld.page, /HELD= /);

  // 2e. Batch integration: two timed holds execute cleanly in one batch call.
  const batchRes = await call('batch', {
    browserTab: tabId,
    steps: [
      { action: 'keypress', arguments: { keys: ['w'], holdMs: 180 } },
      { action: 'wait', arguments: { milliseconds: 50 } },
      { action: 'keypress', arguments: { keys: ['w'], holdMs: 180 } },
    ],
  });
  assert.equal(batchRes.meta.ok, true);
  assert.equal(batchRes.meta.stopReason, 'completed');
  assert.match(batchRes.page, /DOWNS=5 UPS=5/);

  // 2f. Real JS alert() triggered during a hold: releases key early, keeps dialog open so Enter accepts it.
  const dlgTab = (await call('set_value', { elementId: 'new-tab', value: `${baseUrl}/dialog-on-key` })).meta.opened.id;
  const dlgHold = await call('keypress', { browserTab: dlgTab, keys: ['k'], holdMs: 1500 });
  assert.ok(dlgHold.meta.dialog, 'Mid-hold JS alert must be reported');
  assert.equal(dlgHold.meta.releasedEarly, 'dialog');
  const afterAccept = await call('keypress', { browserTab: dlgTab, keys: ['Enter'] });
  assert.equal(afterAccept.meta.handledDialog, 'accepted');
  assert.match(afterAccept.page, /downs=1 ups=1/, `Key must have been released despite alert(), meta=${JSON.stringify(dlgHold.meta)}, got:\n${afterAccept.page}`);

  console.log(JSON.stringify({
    passed: true,
    suite: 'browser-keypress-hold',
    measuredGapMs: Number(gapMs),
    sampledFrames30fps: Number(frames),
  }));
} finally {
  try {
    client.child.stdin.end();
    for (let i = 0; i < 40 && client.child.exitCode === null && client.child.signalCode === null; i++) await delay(50);
    client.close();
  } catch { }
  server.closeAllConnections();
  server.close();
  await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => { });
}
