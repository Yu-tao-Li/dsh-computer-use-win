// Regression tests for Issue #148: browser keypress holdMs (0..10000 ms)
// and desktop keypress holdMs (0..5000 ms) validation boundaries.
// Covers real 30fps/rAF frame-sampling hold detection, paired keyUp release,
// extension 0.1.1 debug-policy payload compatibility, zero auto-repeat characters,
// cancel/dialog/lost-ack/disconnect cleanup, deadline zero-dispatch guard,
// desktop/background/thenKeys/navigation/BiDi refusals, and batch integration.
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
import { scaleTimeout } from './wave6/telemetry.mjs';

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
  const makeTab = (sendImpl, overrides = {}) => {
    const sent = [];
    const tab = {
      key: 'tunit1',
      targetId: 'target-1',
      sessionId: 'sess-1',
      document: 'doc-1',
      navSeq: 0,
      dialogSeq: 0,
      activeDialogId: null,
      pendingKeyUps: null,
      pendingKeyUpFlush: null,
      dialog: null,
      dialogWaiters: [],
      loadWaiters: [],
      requests: new Set(),
      downloads: [],
      closed: false,
      crashed: false,
      acting: 0,
      browser: {
        key: 'bunit1',
        source: overrides.source ?? 'agent',
        cdp: {
          closed: false,
          async send(method, params, sessionId, timeoutMs) {
            if (method === 'Input.dispatchKeyEvent') assertExtensionCompatibleKeyEvent(params);
            sent.push({ method, params, sessionId, timeoutMs, at: performance.now() });
            if (sendImpl) return sendImpl(method, params, sessionId, sent, tab, timeoutMs);
            return {};
          },
        },
      },
      ...overrides.tab,
    };
    lane.bySession.set(tab.sessionId, tab);
    lane.byTarget.set(tab.targetId, tab);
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

  // User-initiated stops keep their distinct status after the release barrier.
  {
    const { tab, sent } = makeTab();
    const request = { cancelled: false, cancelBrowser() {} };
    setTimeout(() => Object.assign(request, {
      cancelled: true, stoppedByUser: true, takeoverError: 'COMPUTER_USE_STOPPED_BY_USER: stop',
    }), 80);
    await assert.rejects(() => lane.key(tab, ['w'], { holdMs: 4000, request }), /COMPUTER_USE_STOPPED_BY_USER/);
    assert.equal(sent.at(-1).params.type, 'keyUp');
    assert.equal(request.browserKeyRelease, undefined);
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

  // 1g. Navigation mid-hold stops early and MUST NOT leak keyUp to the replacement document.
  {
    const { tab, sent } = makeTab();
    setTimeout(() => { tab.document = 'doc-2'; }, 70);
    const res = await lane.key(tab, ['w'], { holdMs: 2000 });
    assert.equal(res.releasedEarly, 'navigated');
    assert.equal(res.releaseUnconfirmed, true);
    assert.equal(sent.filter(e => e.params.type === 'keyUp').length, 0, 'Must not send keyUp to replacement document');
  }

  // 1g2. Mid-chord document change during modifier ack stops main keyDown AND skips keyUp to new document.
  {
    const { tab, sent } = makeTab(async (_method, params, _sessionId, _sent, curTab) => {
      if (params.key === 'Shift' && params.type === 'rawKeyDown') {
        await delay(20);
        curTab.document = 'doc-2';
      }
      return {};
    });
    const res = await lane.key(tab, ['shift', 'w'], { holdMs: 200 });
    assert.equal(res.releasedEarly, 'navigated');
    assert.equal(res.releaseUnconfirmed, true);
    assert.deepEqual(sent.map(e => `${e.params.type}:${e.params.key}`), ['rawKeyDown:Shift'], 'Main keyDown and keyUps must not hit new document');
  }

  // 1g3. Extension tab documentVersion bump mid-chord also aborts before main keyDown.
  {
    const { tab, sent } = makeTab(async (_method, params, _sessionId, _sent, curTab) => {
      if (params.key === 'Shift' && params.type === 'rawKeyDown') {
        await delay(20);
        curTab.documentVersion = 2;
      }
      return {};
    }, { source: 'extension', tab: { documentVersion: 1 } });
    const res = await lane.key(tab, ['shift', 'w'], { holdMs: 200 });
    assert.equal(res.releasedEarly, 'navigated');
    assert.equal(res.releaseUnconfirmed, true);
    assert.deepEqual(sent.map(e => `${e.params.type}:${e.params.key}`), ['rawKeyDown:Shift'], 'Extension documentVersion bump must stop remaining chord dispatch');
  }

  // 1g4. User manually closing JS dialog (Page.javascriptDialogClosed) replays pending keyUps once; duplicate close is a no-op.
  {
    const { tab, sent } = makeTab();
    setTimeout(() => {
      lane.onEvent(tab.browser, { method: 'Page.javascriptDialogOpening', sessionId: 'sess-1', params: { type: 'alert', message: 'manual close' } });
    }, 50);
    const res = await lane.key(tab, ['k'], { holdMs: 2000 });
    assert.equal(res.releasedEarly, 'dialog');
    assert.ok(tab.pendingKeyUps?.events?.length === 1);
    const upsBeforeClose = sent.filter(e => e.params.type === 'keyUp').length;
    assert.equal(upsBeforeClose, 1);

    // Simulate manual browser dismissal via CDP event (not tool Page.handleJavaScriptDialog)
    lane.onEvent(tab.browser, { method: 'Page.javascriptDialogClosed', sessionId: 'sess-1', params: { result: true } });
    assert.equal(tab.pendingKeyUps, null, 'pendingKeyUps must be claimed atomically on close event');
    await lane.settlePendingKeyUps(tab, 500);
    assert.equal(sent.filter(e => e.params.type === 'keyUp').length, 2, 'Manual dialog close must replay keyUp once');

    // Duplicate Page.javascriptDialogClosed must NOT replay a second time
    lane.onEvent(tab.browser, { method: 'Page.javascriptDialogClosed', sessionId: 'sess-1', params: { result: true } });
    await lane.settlePendingKeyUps(tab, 500);
    assert.equal(sent.filter(e => e.params.type === 'keyUp').length, 2, 'Duplicate close event must not double-replay keyUp');
  }

  // 1g5. Navigation before manual dialog close invalidates pendingKeyUps (0 replayed to new document).
  {
    const { tab, sent } = makeTab();
    setTimeout(() => {
      lane.onEvent(tab.browser, { method: 'Page.javascriptDialogOpening', sessionId: 'sess-1', params: { type: 'alert', message: 'nav stale' } });
    }, 50);
    const res = await lane.key(tab, ['k'], { holdMs: 2000 });
    assert.equal(res.releasedEarly, 'dialog');
    const upsBeforeNav = sent.filter(e => e.params.type === 'keyUp').length;
    lane.onEvent(tab.browser, { method: 'Page.frameNavigated', sessionId: 'sess-1', params: { frame: { id: 'f1', loaderId: 'doc-2', url: 'https://example.com/next' } } });
    assert.equal(tab.pendingKeyUps, null, 'Main-frame navigation must invalidate pendingKeyUps');
    lane.onEvent(tab.browser, { method: 'Page.javascriptDialogClosed', sessionId: 'sess-1', params: { result: true } });
    await lane.settlePendingKeyUps(tab, 500);
    assert.equal(sent.filter(e => e.params.type === 'keyUp').length, upsBeforeNav, 'No keyUp may be replayed after navigation');
  }

  // 1g6. Dialog closed BEFORE finally registers pendingKeyUps (close event wins race) replays immediately without leaving stale state.
  {
    const { tab, sent } = makeTab(async (_method, params, _sessionId, _sent, curTab) => {
      if (params.type === 'keyUp' && curTab.dialog) {
        // Close the dialog while finally's direct keyUp is still in flight.
        lane.onEvent(curTab.browser, { method: 'Page.javascriptDialogClosed', sessionId: 'sess-1', params: { result: true } });
      }
      return {};
    });
    setTimeout(() => {
      lane.onEvent(tab.browser, { method: 'Page.javascriptDialogOpening', sessionId: 'sess-1', params: { type: 'alert', message: 'early close race' } });
    }, 40);
    const res = await lane.key(tab, ['k'], { holdMs: 2000 });
    assert.equal(res.releasedEarly, 'dialog');
    assert.equal(tab.pendingKeyUps, null, 'Early close race must not leave orphaned pendingKeyUps');
    assert.equal(sent.filter(e => e.params.type === 'keyUp').length, 2, 'Early close race must immediately replay keyUp once');
  }

  // 1g6b. Codex Round-3 P1: Back-to-back dialogs where dialog 1 closes and dialog 2 opens BEFORE
  //       the first Page.handleJavaScriptDialog RPC resolves MUST keep dialog 2 intact, defer pendingKeyUps
  //       until dialog 2 closes, and replay exactly once (never early, never lost, never duplicated).
  {
    let handleCalls = 0;
    const { tab, sent } = makeTab(async (method, _params, _sessionId, _sent, curTab) => {
      if (method === 'Page.handleJavaScriptDialog') {
        handleCalls++;
        if (handleCalls === 1) {
          // Dialog 1 closes, then successor Dialog 2 immediately opens before RPC returns.
          lane.onEvent(curTab.browser, { method: 'Page.javascriptDialogClosed', sessionId: 'sess-1', params: { result: true } });
          lane.onEvent(curTab.browser, { method: 'Page.javascriptDialogOpening', sessionId: 'sess-1', params: { type: 'confirm', message: 'second dialog' } });
          await delay(20);
        } else if (handleCalls === 2) {
          lane.onEvent(curTab.browser, { method: 'Page.javascriptDialogClosed', sessionId: 'sess-1', params: { result: true } });
        }
      }
      return {};
    });
    setTimeout(() => {
      lane.onEvent(tab.browser, { method: 'Page.javascriptDialogOpening', sessionId: 'sess-1', params: { type: 'alert', message: 'first dialog' } });
    }, 40);
    const holdRes = await lane.key(tab, ['k'], { holdMs: 2000 });
    assert.equal(holdRes.releasedEarly, 'dialog');
    assert.equal(tab.activeDialogId, 1);
    const upsAfterHold = sent.filter(e => e.params.type === 'keyUp').length;
    assert.equal(upsAfterHold, 1);

    // Answer dialog 1 -> dialog 2 opens before RPC returns.
    const ans1 = await lane.key(tab, ['Enter']);
    assert.equal(ans1.handledDialog, 'accepted');
    assert.equal(tab.activeDialogId, 2, 'Successor dialog 2 generation must remain active');
    assert.deepEqual(tab.dialog, { type: 'confirm', message: 'second dialog' }, 'Late RPC return for dialog 1 must NOT wipe successor dialog 2');
    assert.equal(sent.filter(e => e.params.type === 'keyUp').length, upsAfterHold, 'Pending keyUp must NOT fire while successor dialog 2 is open');
    assert.ok(tab.pendingKeyUps?.events?.length === 1, 'Pending keyUp must stay deferred for successor dialog 2 (never lost)');
    assert.equal(tab.pendingKeyUps.dialogId, 2, 'Deferred pendingKeyUps must rebind to successor dialog 2');

    // Now answer dialog 2 -> pendingKeyUps replays once cleanly, and duplicate close is a no-op.
    const ans2 = await lane.key(tab, ['Enter']);
    assert.equal(ans2.handledDialog, 'accepted');
    assert.equal(tab.dialog, null);
    assert.equal(tab.activeDialogId, null);
    assert.equal(tab.pendingKeyUps, null);
    assert.equal(sent.filter(e => e.params.type === 'keyUp').length, upsAfterHold + 1, 'Dismissing successor dialog 2 must replay pending keyUp exactly once');

    lane.onEvent(tab.browser, { method: 'Page.javascriptDialogClosed', sessionId: 'sess-1', params: { result: true } });
    await lane.settlePendingKeyUps(tab, 500);
    assert.equal(sent.filter(e => e.params.type === 'keyUp').length, upsAfterHold + 1, 'Duplicate close after successor dialog must not double-replay');
  }

  // 1g7. Slow keyDown ack respects mid-ack cancellation & tight batch deadline without waiting for 15s CDP default.
  {
    const request = { cancelled: false, deadlineMs: Date.now() + scaleTimeout(600) };
    let keyDownAckCompleted = false;
    const { tab, sent } = makeTab(async (_method, params) => {
      if (params.type === 'keyDown') {
        setTimeout(() => { request.cancelled = true; }, 40);
        await delay(1200);
        keyDownAckCompleted = true;
      }
      return {};
    });
    const t0 = performance.now();
    await assert.rejects(() => lane.key(tab, ['w'], { holdMs: 40, request }), /COMPUTER_USE_CANCELLED/);
    const elapsed = performance.now() - t0;
    assert.equal(keyDownAckCompleted, false, 'Cancel during slow keyDown ack must exit before the 1200ms RPC resolves');
    assert.ok(elapsed < scaleTimeout(500), `Cancel during slow keyDown ack must exit promptly, took ${Math.round(elapsed)} ms`);
    assert.ok(sent[0].timeoutMs < scaleTimeout(700), `keyDown CDP timeout must reflect budget, got ${sent[0].timeoutMs}`);
    assert.equal(sent.filter(e => e.params.type === 'keyUp').length, 1, 'Pre-registered keyUp must still be sent on cancel');
  }

  // 1g8. Slow keyDown + slow keyUp cleanup stay strictly bounded by batch deadline (no unbounded overrun).
  {
    let slowRpcCompleted = 0;
    const { tab } = makeTab(async () => {
      await delay(1200);
      slowRpcCompleted++;
      return {};
    });
    const deadlineBudgetMs = 300;
    const request = { cancelled: false, deadlineMs: Date.now() + deadlineBudgetMs };
    const t0 = performance.now();
    await assert.rejects(() => lane.key(tab, ['w'], { holdMs: 40, request }), /BROWSER_TIMEOUT.*unconfirmed/);
    const elapsed = performance.now() - t0;
    assert.equal(slowRpcCompleted, 0, 'Deadline timeout must abort before slow 1200ms down/up RPCs complete');
    assert.ok(elapsed < scaleTimeout(650), `Slow down+up must stay bounded by deadline (${deadlineBudgetMs}ms), took ${Math.round(elapsed)} ms`);
  }

  // 1g9. Multi-modifier hold times from MAIN keyDown ack and excludes modifier/keyUp ack latency.
  {
    let mainDownDoneAt = 0;
    let mainUpSentAt = 0;
    const { tab } = makeTab(async (_method, params) => {
      if (params.type === 'rawKeyDown' && params.key === 'Shift') {
        await delay(220);
      } else if (params.type === 'rawKeyDown' && params.key === 'W') {
        mainDownDoneAt = performance.now();
      } else if (params.type === 'keyUp' && params.key === 'W') {
        mainUpSentAt = performance.now();
        await delay(200);
      }
      return {};
    });
    const t0 = performance.now();
    const res = await lane.key(tab, ['ctrl', 'shift', 'w'], { holdMs: 50 });
    const totalElapsed = performance.now() - t0;
    const actualMainHold = mainUpSentAt - mainDownDoneAt;
    assert.ok(actualMainHold >= 45, `Main key must actually be held >= 45ms despite slow modifier, got ${Math.round(actualMainHold)} ms`);
    assert.ok(res.heldMs >= 45, `Reported heldMs must honor main key hold >= 45ms, got ${res.heldMs}`);
    assert.ok(
      res.heldMs <= actualMainHold + 35,
      `Reported heldMs (${res.heldMs}ms) must match actual main hold (${Math.round(actualMainHold)}ms) without adding release latency`,
    );
    assert.ok(
      totalElapsed - res.heldMs >= 350,
      `Reported heldMs (${res.heldMs}ms) must exclude 220ms modifier + 200ms keyUp delays (total=${Math.round(totalElapsed)}ms)`,
    );
    assert.ok(res.heldMs < scaleTimeout(250), `Reported heldMs exceeded safety ceiling (got ${res.heldMs}ms)`);
  }

  // 1g10. Slow modifier exhausting batch deadline before main key hold finishes reports BROWSER_TIMEOUT (never falsely succeeds).
  {
    const { tab } = makeTab(async (_method, params) => {
      if (params.type === 'rawKeyDown' && params.key === 'Shift') await delay(140);
      return {};
    });
    const request = { cancelled: false, deadlineMs: Date.now() + 260 };
    await assert.rejects(() => lane.key(tab, ['ctrl', 'shift', 'w'], { holdMs: 50, request }), /BROWSER_TIMEOUT/);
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
let cancelHeldChord;
const server = http.createServer((req, res) => {
  if (req.url === '/held') {
    cancelHeldChord?.();
    res.end();
    return;
  }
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
        if (downCount === 6 && e.code === 'KeyW' && e.shiftKey) fetch('/held');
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

  // 2a. MCP + desktop validation rejects out-of-range/non-integer holdMs (desktop ceiling 5000 ms,
  //     MCP schema ceiling 10000 ms), desktop background dispatch with holdMs, and holdMs + thenKeys.
  //     Never dispatches untargeted live desktop keypresses to the real foreground window.
  await call('keypress', { keys: ['w'], holdMs: 5001 }, /INVALID_ARGUMENTS/);
  await call('keypress', { browserTab: 'desktop', windowTitle: 'Nonexistent', keys: ['w'], holdMs: 5001 }, /INVALID_ARGUMENTS/);
  await call('keypress', { keys: ['w'], dispatch: 'background', holdMs: 300 }, /background_unavailable/i);
  await call('keypress', { keys: ['w'], thenKeys: [['d']], holdMs: 200 }, /INVALID_ARGUMENTS/);
  await call('keypress', { keys: ['w'], holdMs: 10001 }, /INVALID_ARGUMENTS|maximum|holdMs/i);
  await call('keypress', { keys: ['w'], holdMs: -1 }, /INVALID_ARGUMENTS|minimum|holdMs/i);
  await call('keypress', { keys: ['w'], holdMs: 12.5 }, /INVALID_ARGUMENTS|integer|holdMs/i);
  await call('keypress', { keys: ['w'], holdMs: '300' }, /INVALID_ARGUMENTS|integer|holdMs/i);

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

  // Cancel from the page's keydown notification. The first observation after
  // acknowledgement must already see both releases, with no retry or delay.
  const requestId = client.next;
  cancelHeldChord = () => client.child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId },
  }) + '\n');
  try {
    await call('keypress', { browserTab: tabId, keys: ['shift', 'w'], holdMs: 4000 }, /COMPUTER_USE_CANCELLED/);
  } finally {
    cancelHeldChord = null;
  }
  const afterCancel = await call('accessibility_tree', { browserTab: tabId });
  assert.match(afterCancel.page, /DOWNS=6 UPS=6 .*HELD= /);

  // 2f. Real JS alert() triggered during a hold: releases key early, keeps dialog open so Enter accepts it.
  const dlgTab = (await call('set_value', { elementId: 'new-tab', value: `${baseUrl}/dialog-on-key` })).meta.opened.id;
  const dlgHold = await call('keypress', { browserTab: dlgTab, keys: ['k'], holdMs: 1500 });
  assert.ok(dlgHold.meta.dialog, 'Mid-hold JS alert must be reported');
  assert.equal(dlgHold.meta.releasedEarly, 'dialog');
  const afterAccept = await call('keypress', { browserTab: dlgTab, keys: ['Enter'] });
  assert.equal(afterAccept.meta.handledDialog, 'accepted');
  assert.match(afterAccept.page, /downs=1 ups=1/, `Key must have been released despite alert(), meta=${JSON.stringify(dlgHold.meta)}, got:\n${afterAccept.page}`);

  // 2g. Real Chromium manual browser-side dialog dismissal (CDP Page.javascriptDialogClosed without tool call)
  // must also replay pendingKeyUps once so the page never stays stuck with key held.
  {
    const directLane = new BrowserLane({
      env: {
        ...process.env,
        WCU_BROWSER_HEADLESS: '1',
        WCU_BROWSER_ATTACH_USER: '0',
        WCU_BROWSER_EXTENSION_PIPE: '',
        WCU_BROWSER_SIGNIN: '0',
        WCU_BROWSER_PROFILE: path.join(tempRoot, 'direct-dialog-profile'),
      },
    });
    try {
      const openRes = await directLane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/dialog-on-key` }, {});
      const rawTab = directLane.tabs.get(openRes.meta.opened.id);
      assert.ok(rawTab, 'Expected direct BrowserLane tab');
      const holdRes = await directLane.key(rawTab, ['k'], { holdMs: 1500 });
      assert.equal(holdRes.releasedEarly, 'dialog');
      assert.ok(rawTab.dialog, 'Dialog should still be open after early hold release');
      assert.ok(rawTab.pendingKeyUps?.events?.length === 1, 'Expected pendingKeyUps registered for manual close');
      // Dismiss directly via CDP, bypassing BrowserLane.key(Enter), simulating user clicking OK in browser UI.
      await rawTab.browser.cdp.send('Page.handleJavaScriptDialog', { accept: true }, rawTab.sessionId, 5000);
      for (let i = 0; i < 40 && (rawTab.dialog || rawTab.pendingKeyUps || rawTab.pendingKeyUpFlush); i++) await delay(25);
      await directLane.settlePendingKeyUps(rawTab, 1000);
      assert.equal(rawTab.dialog, null);
      assert.equal(rawTab.pendingKeyUps, null);
      const logEval = await directLane.send(rawTab, 'Runtime.evaluate', { expression: 'document.getElementById("log").textContent', returnByValue: true });
      assert.equal(logEval.result.value, 'downs=1 ups=1', `Manual browser dismissal must replay keyUp in real Chromium, got: ${logEval.result.value}`);
    } finally {
      directLane.close();
    }
  }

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
