// Wave 2.1 End-to-End Integration Tests: Browser Core v7 + MCP Server Wiring.
// Zero third-party dependencies; local loopback HTTP fixture + real headless Chromium.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpTestClient } from './mcp-test-client.mjs';

const SERVER_PATH = fileURLToPath(new URL('../mcp/server.mjs', import.meta.url));
const PFX = 'windows_computer_use_';

function parsePrimary(res) {
  return JSON.parse(res.content[0].text);
}

function parseErrorV7(res) {
  assert.equal(res.isError, true, `expected isError=true, got: ${JSON.stringify(res)}`);
  assert.ok(Array.isArray(res.content) && res.content.length >= 2, `expected lossless v7 payload in content[1], got: ${JSON.stringify(res)}`);
  return JSON.parse(res.content[1].text);
}

// Local loopback fixture HTTP server (zero external network).
const sseResponses = new Set();
const fixtureHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>V7 Integration Fixture</title>
  <style>
    body { margin: 0; padding: 20px; font-family: sans-serif; min-height: 2200px; }
    #coverBox { position: relative; width: 200px; height: 50px; margin-bottom: 12px; }
    #coveredBtn { width: 180px; height: 40px; }
    #fullCover { position: absolute; inset: 0; background: rgba(0,0,0,0.6); color: #fff; z-index: 10; display: flex; align-items: center; justify-content: center; }
    #hoverWrap { position: relative; width: 200px; height: 50px; margin-bottom: 12px; }
    #hoverTarget { width: 180px; height: 40px; }
    #hoverDecoy { display: none; position: absolute; inset: 0; background: rgba(200,0,0,0.85); color: #fff; z-index: 20; }
    #coordBox { position: absolute; left: 20px; top: 20px; width: 160px; height: 100px; background: #e8f0fe; border: 1px solid #3367d6; }
  </style>
</head>
<body>
  <div id="counters" aria-label="Counters">covered=0 hoverTarget=0 hoverDecoy=0 step2=0 coord=0 vrow=0 sse=0</div>
  <div id="coordBox" onclick="window.__coordClicks = (window.__coordClicks || 0) + 1; window.__syncCounters();">CoordZone</div>
  <div style="margin-top: 130px">
    <div id="coverBox">
      <button id="coveredBtn" onclick="window.__coveredClicks = (window.__coveredClicks || 0) + 1; window.__syncCounters();">CoveredAction</button>
      <div id="fullCover">BlockingOverlay</div>
    </div>

    <div id="hoverWrap">
      <button id="hoverTarget" onclick="window.__hoverTargetClicks = (window.__hoverTargetClicks || 0) + 1; window.__syncCounters();">HoverTarget</button>
      <div id="hoverDecoy" onclick="window.__hoverDecoyClicks = (window.__hoverDecoyClicks || 0) + 1; window.__syncCounters();">HoverDecoy</div>
    </div>

    <div id="focusWrap">
      <label for="fieldA">FieldA</label>
      <input id="fieldA" aria-label="FieldA" value="" />
      <label for="fieldB">FieldB</label>
      <input id="fieldB" aria-label="FieldB" value="SAFE_ORIGINAL" />
    </div>

    <div id="rollbackWrap">
      <div id="staleBanner">Saved</div>
      <label for="rollbackInput">RollbackField</label>
      <input id="rollbackInput" aria-label="RollbackField" value="INIT" />
      <button id="step2WriteBtn" onclick="window.__step2Writes = (window.__step2Writes || 0) + 1; window.__syncCounters();">SecondWrite</button>
      <button id="noopBtn" onclick="window.__noopClicks = (window.__noopClicks || 0) + 1">NoopSave</button>
      <button id="freshBtn" onclick="const d = document.createElement('p'); d.textContent = 'Order ORD-9921 Confirmed'; document.getElementById('freshOut').appendChild(d);">EmitFresh</button>
      <div id="freshOut"></div>
    </div>

    <div id="sseWrap">
      <button id="startSseBtn" onclick="fetch('/sse-stream', { headers: { Accept: 'text/event-stream' } }).catch(()=>{}); window.__sseClicks = (window.__sseClicks || 0) + 1; window.__syncCounters(); document.getElementById('sseStatus').textContent = 'SSE_CLICKED_' + window.__sseClicks;">TriggerSSE</button>
      <span id="sseStatus">SSE_IDLE</span>
    </div>

    <table>
      <tbody>
        <tr id="vrow" data-row-key="ORD-9921">
          <td id="vrowLabel">ORD-9921 Alice</td>
          <td><button id="vrowApprove" onclick="window.__vrowClicks = (window.__vrowClicks || 0) + 1; window.__syncCounters();">ApproveRow</button></td>
        </tr>
        <tr id="ord100Row" data-row-key="ORD-100">
          <td>ORD-100 PrefixTrap</td>
          <td><button id="ord100Approve" onclick="window.__ord100Clicks = (window.__ord100Clicks || 0) + 1; window.__syncR1Counters();">Ord100Approve</button></td>
        </tr>
        <tr id="hoverMutRow" data-row-key="AAA">
          <td id="hoverMutLabel">AAA Target</td>
          <td><button id="hoverMutApprove" onclick="window.__hoverMutClicks = (window.__hoverMutClicks || 0) + 1; window.__syncR1Counters();">HoverMutApprove</button></td>
        </tr>
      </tbody>
    </table>
    <button id="recycleRowBtn" onclick="const r = document.getElementById('vrow'); r.setAttribute('data-row-key', 'ORD-9922'); document.getElementById('vrowLabel').textContent = 'ORD-9922 Bob';">RecycleRow</button>

    <div id="r1Section">
      <div id="r1Counters" aria-label="R1Counters">replaceStep2=0 delayedStep2=0 selectStep2=0 ord100=0 hoverMut=0 freshChainStep4=0</div>
      <label for="replaceInput">ReplaceInput</label>
      <input id="replaceInput" aria-label="ReplaceInput" value="" />
      <button id="replaceStep2Btn" onclick="window.__replaceStep2 = (window.__replaceStep2 || 0) + 1; window.__syncR1Counters();">ReplaceStep2</button>

      <label for="delayedClearInput">DelayedClearInput</label>
      <input id="delayedClearInput" aria-label="DelayedClearInput" value="" />
      <button id="delayedStep2Btn" onclick="window.__delayedStep2 = (window.__delayedStep2 || 0) + 1; window.__syncR1Counters();">DelayedStep2</button>

      <label for="dupSelect">DupSelect</label>
      <select id="dupSelect" aria-label="DupSelect">
        <option value="1">Same</option>
        <option value="2">Same</option>
      </select>
      <button id="selectStep2Btn" onclick="window.__selectStep2 = (window.__selectStep2 || 0) + 1; window.__syncR1Counters();">SelectStep2</button>

      <label for="alertInput">AlertInput</label>
      <input id="alertInput" aria-label="AlertInput" value="" />

      <label for="secretPw">SecretPassword</label>
      <input id="secretPw" type="password" aria-label="SecretPassword" value="" />
      <label for="otpInput">OtpCode</label>
      <input id="otpInput" autocomplete="one-time-code" aria-label="OtpCode" value="" />

      <button id="earlierWriteBtn" onclick="const p = document.createElement('p'); p.textContent = 'Saved X1'; document.getElementById('earlierOut').appendChild(p);">EarlierWriteX1</button>
      <button id="freshChainNoopBtn" onclick="window.__chainNoop = (window.__chainNoop || 0) + 1;">ChainNoop</button>
      <button id="freshChainStep4Btn" onclick="window.__freshChainStep4 = (window.__freshChainStep4 || 0) + 1; window.__syncR1Counters();">ChainStep4Write</button>
      <div id="earlierOut"></div>
    </div>
  </div>

  <script>
    window.__coveredClicks = 0;
    window.__hoverTargetClicks = 0;
    window.__hoverDecoyClicks = 0;
    window.__step2Writes = 0;
    window.__coordClicks = 0;
    window.__vrowClicks = 0;
    window.__sseClicks = 0;
    window.__replaceStep2 = 0;
    window.__delayedStep2 = 0;
    window.__selectStep2 = 0;
    window.__ord100Clicks = 0;
    window.__hoverMutClicks = 0;
    window.__freshChainStep4 = 0;
    window.__syncCounters = () => {
      document.getElementById('counters').textContent =
        'covered=' + window.__coveredClicks +
        ' hoverTarget=' + window.__hoverTargetClicks +
        ' hoverDecoy=' + window.__hoverDecoyClicks +
        ' step2=' + window.__step2Writes +
        ' coord=' + window.__coordClicks +
        ' vrow=' + window.__vrowClicks +
        ' sse=' + window.__sseClicks;
    };
    window.__syncR1Counters = () => {
      document.getElementById('r1Counters').textContent =
        'replaceStep2=' + window.__replaceStep2 +
        ' delayedStep2=' + window.__delayedStep2 +
        ' selectStep2=' + window.__selectStep2 +
        ' ord100=' + window.__ord100Clicks +
        ' hoverMut=' + window.__hoverMutClicks +
        ' freshChainStep4=' + window.__freshChainStep4;
    };

    // P0-1(1): synchronous replaceWith on input detaches the original DOM node.
    document.getElementById('replaceInput').addEventListener('input', (e) => {
      const fresh = document.createElement('input');
      fresh.id = 'replaceInput';
      fresh.setAttribute('aria-label', 'ReplaceInput');
      fresh.value = '';
      e.target.replaceWith(fresh);
    });

    // P0-1(2): delayed clear at 550ms after input.
    document.getElementById('delayedClearInput').addEventListener('input', (e) => {
      setTimeout(() => { e.target.value = ''; }, 550);
    });

    // P0-1(3): duplicate display label "Same" (value 1 & 2); selecting value=2 rolls back to value=1 after 10ms.
    document.getElementById('dupSelect').addEventListener('change', (e) => {
      if (e.target.value === '2') {
        setTimeout(() => { e.target.value = '1'; }, 10);
      }
    });

    // P0-1(4): alert opened during input.
    document.getElementById('alertInput').addEventListener('input', () => {
      alert('Native alert during input');
    });

    // P0-2: hover mutates row AAA -> BBB in place on mouseenter.
    document.getElementById('hoverMutApprove').addEventListener('mouseenter', () => {
      const r = document.getElementById('hoverMutRow');
      r.setAttribute('data-row-key', 'BBB');
      document.getElementById('hoverMutLabel').textContent = 'BBB Mutated';
    });

    // Hover decoy spawns immediately on mouseenter over #hoverTarget.
    document.getElementById('hoverTarget').addEventListener('mouseenter', () => {
      document.getElementById('hoverDecoy').style.display = 'block';
    });

    // Focus redirect: focusing FieldA immediately steals focus to FieldB.
    document.getElementById('fieldA').addEventListener('focus', () => {
      document.getElementById('fieldB').focus();
    });

    // Async React-style controlled rollback on RollbackField.
    document.getElementById('rollbackInput').addEventListener('input', (e) => {
      setTimeout(() => { e.target.value = 'INIT'; }, 25);
    });

    // Background EventSource SSE connection already open before actions.
    try { new EventSource('/sse-bg'); } catch {}
  </script>
</body>
</html>`;

const articleHtml = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Quantum Article Page</title></head>
<body>
  <nav><a href="#home">Site Nav Home</a> <a href="#about">Site Nav About</a></nav>
  <header><div>Global Header Banner Noise</div></header>
  <main>
    <article>
      <h1>Quantum Computing Breakthrough</h1>
      <p>Researchers demonstrated fault-tolerant logical qubits with significantly lower error rates across repeated measurement cycles in a superconducting processor.</p>
      <p>The protocol preserves coherence across extended circuit depths and establishes a clear path toward scalable scientific simulation workloads.</p>
    </article>
    <form>
      <label for="secretNote">Private Form Field</label>
      <input id="secretNote" value="SECRET_FORM_VALUE_9911" />
      <button type="submit">Submit Form</button>
    </form>
  </main>
  <footer><div>Footer Copyright Notice 2026</div></footer>
</body>
</html>`;

const server = http.createServer((req, res) => {
  if (req.url === '/fixture') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fixtureHtml);
    return;
  }
  if (req.url === '/article') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(articleHtml);
    return;
  }
  if (req.url === '/sse-bg' || req.url === '/sse-stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write('data: connected\n\n');
    sseResponses.add(res);
    const iv = setInterval(() => {
      if (!res.writableEnded) res.write('data: tick\n\n');
    }, 250);
    req.on('close', () => {
      clearInterval(iv);
      sseResponses.delete(res);
    });
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-v7-integ-'));
const controlDir = path.join(tempRoot, 'control');
const dshHome = path.join(tempRoot, 'dsh-home');
const dataDir = path.join(dshHome, 'dsh-computer-use-win');
const profileDir = path.join(tempRoot, 'profile');
await mkdir(controlDir, { recursive: true });
await mkdir(dataDir, { recursive: true });

const results = {};

async function withMcpClient(extraEnv, fn) {
  const env = {
    ...process.env,
    WCU_TOOL_MODE: 'full',
    WCU_COMPUTER_USE_ENABLED: '0',
    WCU_BROWSER_ENABLED: '1',
    WCU_BROWSER_HEADLESS: '1',
    WCU_BROWSER_PROFILE: profileDir,
    WCU_CONTROL_DIR: controlDir,
    DSH_HOME: dshHome,
    // Share only the fixture recipes between the DSH and standalone clients.
    WCU_DATA_DIR: dataDir,
    WCU_TEST_NO_TAKEOVER: '1',
  };
  delete env.WCU_ENABLED_TOOLS;
  delete env.WCU_BROWSER_EXTENSION_PIPE;
  Object.assign(env, extraEnv);
  const client = new McpTestClient(process.execPath, [SERVER_PATH], { env });
  try {
    await client.init();
    return await fn(client);
  } finally {
    client.close();
  }
}

try {
  // 1. Catalog / browser-only schema verification (maxBytes + viewMode exposed in browser-only)
  await withMcpClient({}, async client => {
    const listed = (await client.request('tools/list')).tools;
    const snap = listed.find(t => t.name === `${PFX}snapshot`);
    const tree = listed.find(t => t.name === `${PFX}accessibility_tree`);
    const shot = listed.find(t => t.name === `${PFX}screenshot`);
    const batch = listed.find(t => t.name === `${PFX}batch`);
    const toolsMgmt = listed.find(t => t.name === `${PFX}tools`);
    assert.ok(snap.inputSchema.properties.maxBytes, 'snapshot must expose maxBytes in browser-only mode');
    assert.ok(snap.inputSchema.properties.viewMode, 'snapshot must expose viewMode in browser-only mode');
    assert.ok(tree.inputSchema.properties.maxBytes, 'accessibility_tree must expose maxBytes in browser-only mode');
    assert.ok(tree.inputSchema.properties.viewMode, 'accessibility_tree must expose viewMode in browser-only mode');
    assert.ok(shot.inputSchema.properties.clip && shot.inputSchema.properties.zoom, 'screenshot must expose clip and zoom');
    assert.ok(batch.inputSchema.properties.recipe, 'batch must expose recipe');
    assert.ok(toolsMgmt.inputSchema.properties.operation.enum.includes('browser_borrow'), 'tools must expose browser_borrow');
    assert.ok(toolsMgmt.inputSchema.properties.operation.enum.includes('browser_return'), 'tools must expose browser_return');
    results.browserOnlySchemaProps = 'passed';

    // 2. Privacy curtain hard-block + recovery
    const handoffFile = path.join(controlDir, 'handoff.json');
    await writeFile(handoffFile, JSON.stringify({
      v: 1,
      state: 'awaiting_human',
      privacyCurtain: true,
      handoffId: 'hf_testcurtain01',
      revision: 1,
      reason: 'password',
    }));
    const healthWhileCurtain = parsePrimary(await client.call(`${PFX}health`, {}));
    assert.equal(healthWhileCurtain.ok, true, 'health must stay readable while privacy curtain is active');
    for (const [toolName, toolArgs] of [
      ['snapshot', { browserTab: 't1' }],
      ['accessibility_tree', { browserTab: 't1' }],
      ['screenshot', { browserTab: 't1' }],
      ['find', { browserTab: 't1', query: 'x' }],
      ['list_windows', {}],
    ]) {
      const blocked = await client.call(PFX + toolName, toolArgs);
      assert.equal(blocked.isError, true, `${toolName} must be blocked under privacy curtain`);
      assert.match(blocked.content[0].text, /^WCU_PRIVACY_CURTAIN_ACTIVE:/);
      const v7Err = parseErrorV7(blocked);
      assert.equal(v7Err.code, 'WCU_PRIVACY_CURTAIN_ACTIVE');
      assert.equal(v7Err.v7.dispatch, 'not_sent');
      assert.equal(v7Err.v7.outcome, 'rejected');
    }
    // Lift privacy curtain
    await writeFile(handoffFile, JSON.stringify({
      v: 1,
      state: 'idle',
      privacyCurtain: false,
      handoffId: null,
      revision: 2,
    }));
    const listAfterCurtain = parsePrimary(await client.call(`${PFX}list_windows`, {}));
    assert.equal(listAfterCurtain.ok, true);
    results.privacyCurtain = 'passed';

    // 3. batch.recipe list / show / dry_run + mutual exclusion
    const recipeList = parsePrimary(await client.call(`${PFX}batch`, { recipe: { op: 'list' } }));
    assert.equal(recipeList.ok, true);
    assert.ok(recipeList.recipes.some(r => r.site === 'github-repo-meta'), 'github-repo-meta must be indexed');
    assert.ok(recipeList.recipes.some(r => r.site === 'arxiv-paper-meta'), 'arxiv-paper-meta must be indexed');

    const recipeShow = parsePrimary(await client.call(`${PFX}batch`, {
      recipe: { op: 'show', site: 'github-repo-meta', command: 'search' },
    }));
    assert.equal(recipeShow.ok, true);
    assert.equal(recipeShow.commandSpec.risk.readOnly, true);

    const recipeDry = parsePrimary(await client.call(`${PFX}batch`, {
      recipe: { op: 'dry_run', site: 'arxiv-paper-meta', command: 'search', params: { query: 'transformer' } },
    }));
    assert.equal(recipeDry.ok, true);
    assert.equal(recipeDry.dryRun, true);
    assert.match(recipeDry.previewUrls[0], /^https:\/\/arxiv\.org\/search\/.*query=transformer/);

    const mutexErr = await client.call(`${PFX}batch`, {
      browserTab: 't1',
      recipe: { op: 'list' },
      steps: [{ action: 'wait', arguments: { milliseconds: 5 } }],
    });
    assert.equal(mutexErr.isError, true);
    assert.match(mutexErr.content[0].text, /INVALID_ARGUMENTS/);
    const mutexTcErr = await client.call(`${PFX}batch`, {
      recipe: { op: 'list' },
      testCase: { operation: 'list' },
    });
    assert.equal(mutexTcErr.isError, true);
    assert.match(mutexTcErr.content[0].text, /INVALID_ARGUMENTS/);
    results.batchRecipe = 'passed';

    // 4. tools browser_borrow / browser_return validation + disconnected error carrier with v7
    const badBorrow = await client.call(`${PFX}tools`, { operation: 'browser_borrow' });
    assert.equal(badBorrow.isError, true);
    assert.match(badBorrow.content[0].text, /INVALID_ARGUMENTS/);

    const borrowNoExt = await client.call(`${PFX}tools`, {
      operation: 'browser_borrow',
      taskId: 'task-1',
      tabs: [{ tabId: 't1', access: 'read_only' }],
    });
    assert.equal(borrowNoExt.isError, true);
    assert.match(borrowNoExt.content[0].text, /^BROWSER_DISCONNECTED:/);
    const borrowV7 = parseErrorV7(borrowNoExt);
    assert.equal(borrowV7.code, 'BROWSER_DISCONNECTED');
    assert.equal(borrowV7.v7.dispatch, 'not_sent');
    assert.equal(borrowV7.v7.outcome, 'rejected');

    const returnNoExt = await client.call(`${PFX}tools`, {
      operation: 'browser_return',
      taskId: 'task-1',
    });
    assert.equal(returnNoExt.isError, true);
    assert.match(returnNoExt.content[0].text, /^BROWSER_DISCONNECTED:/);
    results.toolsBrowserBorrowReturn = 'passed';

    // 5. Real Headless Chromium E2E Tests
    const openRes = await client.call(`${PFX}set_value`, { elementId: 'new-tab', value: `${baseUrl}/fixture` });
    assert.notEqual(openRes.isError, true, `open fixture failed: ${JSON.stringify(openRes)}`);
    const opened = parsePrimary(openRes);
    const tabId = opened.opened.id;
    assert.ok(opened.v7, 'openTab must propagate top-level v7');
    assert.equal(opened.v7.v, 1);
    assert.equal(opened.v7.backend, 'cdp');
    assert.equal(opened.v7.outcome, 'confirmed');
    assert.equal(opened.v7.diagnostics, undefined, 'confirmed success MUST NOT attach diagnostics');
    assert.ok(opened.v7.coverage?.scroll, 'coverage.scroll must be populated');
    results.v7TopLevelPropagation = 'passed';

    // Helper to find an elementId by query
    const findId = async (query, controlType) => {
      const f = parsePrimary(await client.call(`${PFX}find`, { browserTab: tabId, query, ...(controlType ? { controlType } : {}) }));
      assert.ok(f.count >= 1, `expected element "${query}", got ${JSON.stringify(f)}`);
      return f.results[0].id;
    };

    // 5a. Fully covered element -> preserves legacy error text prefix + lossless structured v7 JSON
    const coveredId = await findId('CoveredAction', 'button');
    const coveredClick = await client.call(`${PFX}click`, { elementId: coveredId });
    assert.equal(coveredClick.isError, true);
    assert.match(coveredClick.content[0].text, /^BROWSER_ELEMENT_COVERED:/);
    const coveredPayload = parseErrorV7(coveredClick);
    assert.equal(coveredPayload.code, 'BROWSER_ELEMENT_COVERED');
    assert.equal(coveredPayload.v7.dispatch, 'not_sent');
    assert.equal(coveredPayload.v7.outcome, 'rejected');
    assert.equal(coveredPayload.v7.checks?.hit, 'fail');
    results.errorCarrierFreeze = 'passed';

    // 5b. Post-hover decoy overlay -> 0 misclicks on decoy AND 0 clicks on target
    const hoverTargetId = await findId('HoverTarget', 'button');
    const hoverClick = await client.call(`${PFX}click`, { elementId: hoverTargetId });
    assert.equal(hoverClick.isError, true);
    assert.match(hoverClick.content[0].text, /^BROWSER_ELEMENT_COVERED:/);
    const hoverPayload = parseErrorV7(hoverClick);
    assert.equal(hoverPayload.code, 'BROWSER_ELEMENT_COVERED');
    assert.equal(hoverPayload.phase, 'post_hover');
    assert.equal(hoverPayload.v7.dispatch, 'not_sent');
    assert.equal(hoverPayload.v7.outcome, 'rejected');
    results.postHoverZeroMisclick = 'passed';

    // 5c. Focus redirect -> 0 cross-field writes into FieldB
    const fieldAId = await findId('FieldA', 'textbox');
    const fieldBId = await findId('FieldB', 'textbox');
    const badWrite = await client.call(`${PFX}set_value`, { elementId: fieldAId, value: 'SHOULD_NOT_LEAK' });
    assert.equal(badWrite.isError, true);
    assert.match(badWrite.content[0].text, /^BROWSER_FOCUS_MISMATCH:/);
    const focusPayload = parseErrorV7(badWrite);
    assert.equal(focusPayload.code, 'BROWSER_FOCUS_MISMATCH');
    assert.equal(focusPayload.v7.dispatch, 'not_sent');
    assert.equal(focusPayload.v7.outcome, 'rejected');
    assert.equal(focusPayload.v7.checks?.focus, 'fail');
    const fieldBInfo = parsePrimary(await client.call(`${PFX}element_info`, { elementId: fieldBId }));
    assert.equal(fieldBInfo.value, 'SAFE_ORIGINAL', 'FieldB must retain SAFE_ORIGINAL with 0 leaked characters');
    results.focusRedirectZeroCrossWrite = 'passed';

    // 5d. Async React rollback + batch write barrier (step 2 write count === 0)
    const rollbackId = await findId('RollbackField', 'textbox');
    const step2Id = await findId('SecondWrite', 'button');
    const rollbackRes = parsePrimary(await client.call(`${PFX}set_value`, { elementId: rollbackId, value: 'NEW_VAL' }));
    assert.equal(rollbackRes.verifyValue, 'INIT', 'settled readback must detect async rollback to INIT');
    assert.equal(rollbackRes.verification, 'unconfirmed');
    assert.equal(rollbackRes.v7.outcome, 'unconfirmed');

    const barrierBatch = await client.call(`${PFX}batch`, {
      browserTab: tabId,
      steps: [
        { action: 'set_value', requiresTerminal: true, arguments: { elementId: rollbackId, value: 'ATTEMPT_2' } },
        { action: 'click', arguments: { elementId: step2Id } },
      ],
    });
    assert.equal(barrierBatch.isError, true);
    const barrierData = parsePrimary(barrierBatch);
    assert.equal(barrierData.stopReason, 'unconfirmed');
    assert.equal(barrierData.completed, 0, 'step 1 unconfirmed must not mark completed');
    assert.equal(barrierData.steps.length, 1, 'step 2 must NEVER execute after unconfirmed step 1');
    assert.equal(barrierData.steps[0].blockedNextWrite, true);
    results.batchWriteBarrierZeroStep2 = 'passed';

    // 5e. Stale preexisting "Saved" banner rejected by freshChange, fresh change accepted
    const noopId = await findId('NoopSave', 'button');
    const staleBatch = await client.call(`${PFX}batch`, {
      browserTab: tabId,
      steps: [
        { action: 'click', arguments: { elementId: noopId } },
        { action: 'expect', arguments: { target: { text: 'Saved' }, freshChange: true, timeoutMs: 250 } },
      ],
    });
    assert.equal(staleBatch.isError, true);
    const staleData = parsePrimary(staleBatch);
    assert.equal(staleData.stopReason, 'expectation');
    assert.equal(staleData.steps[1].freshChange.reason, 'stale_preexisting_match');

    const freshId = await findId('EmitFresh', 'button');
    const freshBatch = await client.call(`${PFX}batch`, {
      browserTab: tabId,
      steps: [
        { action: 'click', arguments: { elementId: freshId } },
        { action: 'expect', arguments: { freshChange: { text: 'Order ORD-9921 Confirmed' }, timeoutMs: 500 } },
      ],
    });
    assert.notEqual(freshBatch.isError, true, `freshChange batch should pass: ${JSON.stringify(freshBatch)}`);
    const freshData = parsePrimary(freshBatch);
    assert.equal(freshData.ok, true);
    assert.equal(freshData.steps[1].freshChange.fresh, true);
    results.freshChangeRejectsStaleSaved = 'passed';

    // 5f. SSE streaming does NOT stall settle() for 3000ms
    const sseBtnId = await findId('TriggerSSE', 'button');
    const t0 = Date.now();
    const sseClick = await client.call(`${PFX}click`, { elementId: sseBtnId });
    const elapsedMs = Date.now() - t0;
    assert.notEqual(sseClick.isError, true);
    assert.ok(elapsedMs < 2000, `SSE action must settle fast (< 2000ms), took ${elapsedMs}ms`);
    results.sseFastSettleMs = elapsedMs;

    // 5g. Virtual row recycling guard (expectRow)
    const approveRowId = await findId('ApproveRow', 'button');
    const okRowClick = await client.call(`${PFX}click`, { elementId: approveRowId, expectRow: 'ORD-9921' });
    assert.notEqual(okRowClick.isError, true);
    assert.equal(parsePrimary(okRowClick).v7.checks?.row, 'pass');

    const recycleBtnId = await findId('RecycleRow', 'button');
    await client.call(`${PFX}click`, { elementId: recycleBtnId });
    const recycledClick = await client.call(`${PFX}click`, { elementId: approveRowId, expectRow: 'ORD-9921' });
    assert.equal(recycledClick.isError, true);
    assert.match(recycledClick.content[0].text, /^BROWSER_VIRTUAL_ROW_RECYCLED:/);
    const recycledPayload = parseErrorV7(recycledClick);
    assert.equal(recycledPayload.v7.dispatch, 'not_sent');
    assert.equal(recycledPayload.v7.checks?.row, 'fail');
    results.virtualRowGuard = 'passed';

    // 5h. Screenshot clip + zoom: 2 + viewportFingerprint invalidation
    const shotRes = await client.call(`${PFX}screenshot`, {
      browserTab: tabId,
      clip: { x: 20, y: 20, width: 160, height: 100 },
      zoom: 2,
    });
    assert.notEqual(shotRes.isError, true, `clipped zoom screenshot failed: ${JSON.stringify(shotRes)}`);
    const shotMeta = parsePrimary(shotRes);
    assert.match(shotMeta.viewportFingerprint, /^vf_[0-9a-f]{12}$/);
    assert.equal(shotMeta.screenshot.width, 320, '2x zoom of 160px clip must be 320px wide');
    assert.equal(shotMeta.screenshot.height, 200, '2x zoom of 100px clip must be 200px tall');
    assert.equal(shotMeta.zoom, 2);

    const validCoordClick = await client.call(`${PFX}click`, {
      browserTab: tabId,
      x: 50,
      y: 50,
      viewportFingerprint: shotMeta.viewportFingerprint,
    });
    assert.notEqual(validCoordClick.isError, true, 'valid viewportFingerprint click must succeed');

    // Scroll to mutate viewport -> stale fingerprint must be rejected pre-dispatch
    await client.call(`${PFX}scroll`, { browserTab: tabId, deltaY: 320 });
    const staleCoordClick = await client.call(`${PFX}click`, {
      browserTab: tabId,
      x: 50,
      y: 50,
      viewportFingerprint: shotMeta.viewportFingerprint,
    });
    assert.equal(staleCoordClick.isError, true);
    assert.match(staleCoordClick.content[0].text, /^BROWSER_VIEWPORT_CHANGED:/);
    const vpPayload = parseErrorV7(staleCoordClick);
    assert.equal(vpPayload.v7.dispatch, 'not_sent');
    assert.equal(vpPayload.v7.outcome, 'rejected');
    results.screenshotClipZoomAndViewportGuard = 'passed';

    // Verify live DOM counters BEFORE navigating away: strictly 0 misclicks, 0 step2 writes, 1 valid coord click, 1 valid vrow click!
    const countersId = await findId('Counters');
    const countersInfo = parsePrimary(await client.call(`${PFX}element_info`, { elementId: countersId }));
    assert.equal(
      countersInfo.text,
      'covered=0 hoverTarget=0 hoverDecoy=0 step2=0 coord=1 vrow=1 sse=1',
      `DOM counters must prove zero misclicks and zero step2 writes, got: ${countersInfo.text}`,
    );
    results.domCountersVerified = countersInfo.text;

    // 5j. R1 Codex Cross-Review E2E Regressions on real Chromium (P0-1, P0-2, P0-5, P1-4, P1-6)
    // P0-1(1): replaceWith detached input + requiresTerminal MUST block step2 write!
    const replaceInputId = await findId('ReplaceInput', 'textbox');
    const replaceStep2Id = await findId('ReplaceStep2', 'button');
    const replaceBatch = await client.call(`${PFX}batch`, {
      browserTab: tabId,
      steps: [
        { action: 'set_value', requiresTerminal: true, arguments: { elementId: replaceInputId, value: 'GHOST_VAL' } },
        { action: 'click', arguments: { elementId: replaceStep2Id } },
      ],
    });
    assert.equal(replaceBatch.isError, true, 'replaceWith detached node must stop requiresTerminal batch');
    const replaceBatchData = parsePrimary(replaceBatch);
    assert.equal(replaceBatchData.steps.length, 1, 'replaceStep2 must NEVER execute');
    assert.equal(replaceBatchData.steps[0].v7?.outcome, 'unconfirmed');
    assert.equal(replaceBatchData.steps[0].v7?.reason, 'target_detached');

    // P0-1(2): delayed 550ms clear + requiresTerminal MUST NOT advance on single DOM match!
    const delayedInputId = await findId('DelayedClearInput', 'textbox');
    const delayedStep2Id = await findId('DelayedStep2', 'button');
    const delayedBatch = await client.call(`${PFX}batch`, {
      browserTab: tabId,
      steps: [
        { action: 'set_value', requiresTerminal: true, arguments: { elementId: delayedInputId, value: 'EPHEMERAL' } },
        { action: 'click', arguments: { elementId: delayedStep2Id } },
      ],
    });
    assert.equal(delayedBatch.isError, true, 'single DOM equality without business evidence must stop requiresTerminal batch');
    const delayedBatchData = parsePrimary(delayedBatch);
    assert.equal(delayedBatchData.steps.length, 1, 'delayedStep2 must NEVER execute');
    assert.equal(delayedBatchData.steps[0].v7?.outcome, 'unconfirmed');

    // P0-1(3): duplicate display label "Same" (value 1 & 2) rolled back in 10ms + requiresTerminal MUST block step2!
    const dupSelectId = await findId('DupSelect', 'combobox');
    const selectStep2Id = await findId('SelectStep2', 'button');
    const selectBatch = await client.call(`${PFX}batch`, {
      browserTab: tabId,
      steps: [
        { action: 'set_value', requiresTerminal: true, arguments: { elementId: dupSelectId, value: '2', matchBy: 'value' } },
        { action: 'click', arguments: { elementId: selectStep2Id } },
      ],
    });
    assert.equal(selectBatch.isError, true, 'duplicate label select rolled back to value=1 must stop requiresTerminal batch');
    const selectBatchData = parsePrimary(selectBatch);
    assert.equal(selectBatchData.steps.length, 1, 'selectStep2 must NEVER execute');
    assert.equal(selectBatchData.steps[0].v7?.outcome, 'unconfirmed');
    assert.equal(selectBatchData.steps[0].v7?.reason, 'settled_option_mismatch');

    // P0-1(4): native alert opened during set_value MUST NEVER claim confirmed!
    const alertInputId = await findId('AlertInput', 'textbox');
    const alertRes = parsePrimary(await client.call(`${PFX}set_value`, { elementId: alertInputId, value: 'BOOM' }));
    assert.ok(alertRes.dialog, 'native alert must be reported');
    assert.equal(alertRes.v7?.outcome, 'unconfirmed', 'native alert must never be outcome=confirmed');
    // Dismiss the alert cleanly before continuing
    await client.call(`${PFX}keypress`, { browserTab: tabId, keys: ['Enter'] });

    // P0-2: ORD-10 vs ORD-100 prefix trap -> MUST block with 0 clicks
    const ord100BtnId = await findId('Ord100Approve', 'button');
    const ord10Click = await client.call(`${PFX}click`, { elementId: ord100BtnId, expectRow: 'ORD-10' });
    assert.equal(ord10Click.isError, true, 'expectRow ORD-10 must reject data-row-key=ORD-100');
    assert.match(ord10Click.content[0].text, /^BROWSER_VIRTUAL_ROW_RECYCLED:/);
    const ord10V7 = parseErrorV7(ord10Click);
    assert.equal(ord10V7.v7.dispatch, 'not_sent');
    assert.equal(ord10V7.v7.checks?.row, 'fail');

    // P0-2: mouseenter mutates row AAA -> BBB before click -> MUST block post-hover with 0 clicks!
    const hoverMutBtnId = await findId('HoverMutApprove', 'button');
    const hoverMutClick = await client.call(`${PFX}click`, { elementId: hoverMutBtnId, expectRow: 'AAA' });
    assert.equal(hoverMutClick.isError, true, 'mouseenter row mutation AAA->BBB must block click before mousePressed');
    assert.match(hoverMutClick.content[0].text, /^BROWSER_VIRTUAL_ROW_RECYCLED:/);
    const hoverMutV7 = parseErrorV7(hoverMutClick);
    assert.equal(hoverMutV7.phase, 'post_hover');
    assert.equal(hoverMutV7.v7.dispatch, 'not_sent');
    assert.equal(hoverMutV7.v7.checks?.row, 'fail');

    // P0-5: type_text on password & OTP fields MUST block pre-dispatch (Class A, 0 characters written)
    const pwId = await findId('SecretPassword', 'textbox');
    await client.call(`${PFX}focus`, { elementId: pwId });
    const pwType = await client.call(`${PFX}type_text`, { browserTab: tabId, text: 'TOP_SECRET_PW' });
    assert.equal(pwType.isError, true, 'type_text on password field must block pre-dispatch');
    assert.match(pwType.content[0].text, /^HIGH_RISK_CLASS_A:/);
    const pwV7 = parseErrorV7(pwType);
    assert.equal(pwV7.v7.dispatch, 'not_sent');
    assert.equal(pwV7.v7.outcome, 'rejected');
    const pwInfoAfter = parsePrimary(await client.call(`${PFX}element_info`, { elementId: pwId }));
    assert.equal(pwInfoAfter.value, '[redacted]', 'password field must stay redacted without leaking length');

    const otpId = await findId('OtpCode', 'textbox');
    await client.call(`${PFX}focus`, { elementId: otpId });
    const otpType = await client.call(`${PFX}type_text`, { browserTab: tabId, text: '123456' });
    assert.equal(otpType.isError, true, 'type_text on OTP field must block pre-dispatch');
    assert.match(otpType.content[0].text, /^HIGH_RISK_CLASS_A:/);
    const otpInfoAfter = parsePrimary(await client.call(`${PFX}element_info`, { elementId: otpId }));
    assert.equal(otpInfoAfter.value, '[redacted]', 'OTP field must stay redacted without leaking length');

    // P1-4: freshChange MUST NOT borrow earlier step's change across a noop step!
    const earlierWriteId = await findId('EarlierWriteX1', 'button');
    const chainNoopId = await findId('ChainNoop', 'button');
    const chainStep4Id = await findId('ChainStep4Write', 'button');
    const borrowFreshBatch = await client.call(`${PFX}batch`, {
      browserTab: tabId,
      steps: [
        { action: 'click', arguments: { elementId: earlierWriteId } },
        { action: 'click', arguments: { elementId: chainNoopId } },
        { action: 'expect', arguments: { freshChange: { text: 'Saved X1' }, timeoutMs: 250 } },
        { action: 'click', arguments: { elementId: chainStep4Id } },
      ],
    });
    assert.equal(borrowFreshBatch.isError, true, 'freshChange after Noop must NOT borrow Step 1 Saved X1');
    const borrowFreshData = parsePrimary(borrowFreshBatch);
    assert.equal(borrowFreshData.stopReason, 'expectation');
    assert.equal(borrowFreshData.steps[2].freshChange?.reason, 'stale_preexisting_match');
    assert.equal(borrowFreshData.steps.length, 3, 'step 4 write must NEVER execute');

    // P1-4 positive control: explicit sinceStep: 1 allows intentional cross-step freshChange
    const explicitSinceBatch = await client.call(`${PFX}batch`, {
      browserTab: tabId,
      steps: [
        { action: 'click', arguments: { elementId: earlierWriteId } },
        { action: 'click', arguments: { elementId: chainNoopId } },
        { action: 'expect', arguments: { freshChange: { text: 'Saved X1', sinceStep: 1 }, timeoutMs: 250 } },
      ],
    });
    assert.notEqual(explicitSinceBatch.isError, true, `explicit sinceStep: 1 should pass: ${JSON.stringify(explicitSinceBatch)}`);

    // P1-6: plain BROWSER_ELEMENT_STALE error MUST carry lossless v7 in content[1] alongside content[0] prefix!
    const staleErrCall = await client.call(`${PFX}click`, { elementId: `${tabId}:999999` });
    assert.equal(staleErrCall.isError, true);
    assert.match(staleErrCall.content[0].text, /^BROWSER_ELEMENT_STALE:/);
    const staleV7Payload = parseErrorV7(staleErrCall);
    assert.equal(staleV7Payload.code, 'BROWSER_ELEMENT_STALE');
    assert.equal(staleV7Payload.v7.dispatch, 'not_sent');
    assert.equal(staleV7Payload.v7.outcome, 'rejected');

    // Verify R1 DOM counters: ALL blocked writes & misclicks MUST be strictly 0!
    const r1CountersId = await findId('R1Counters');
    const r1CountersInfo = parsePrimary(await client.call(`${PFX}element_info`, { elementId: r1CountersId }));
    assert.equal(
      r1CountersInfo.text,
      'replaceStep2=0 delayedStep2=0 selectStep2=0 ord100=0 hoverMut=0 freshChainStep4=0',
      `R1 DOM counters must all remain 0, got: ${r1CountersInfo.text}`,
    );
    results.r1ChromiumE2E = r1CountersInfo.text;

    // 5i. viewMode: 'content' zero-dependency article extraction (strips nav/header/footer/input values)
    await client.call(`${PFX}set_value`, { elementId: `${tabId}:address`, value: `${baseUrl}/article` });
    const contentRes = await client.call(`${PFX}accessibility_tree`, { browserTab: tabId, viewMode: 'content' });
    assert.notEqual(contentRes.isError, true, `content mode failed: ${JSON.stringify(contentRes)}`);
    const contentMeta = parsePrimary(contentRes);
    const contentText = contentRes.content[1]?.text ?? '';
    assert.equal(contentMeta.viewMode, 'content');
    assert.equal(contentMeta.v7.coverage.scope, 'content');
    assert.match(contentText, /Quantum Computing Breakthrough/);
    assert.match(contentText, /fault-tolerant logical qubits/);
    assert.doesNotMatch(contentText, /Site Nav Home/, 'nav chrome must be stripped');
    assert.doesNotMatch(contentText, /Footer Copyright Notice/, 'footer chrome must be stripped');
    assert.doesNotMatch(contentText, /SECRET_FORM_VALUE_9911/, 'form input values must NEVER leak into content mode');
    results.contentModeArticleExtract = 'passed';

    // 5j. Direct page-state verification of 0 misclicks / 0 step2 writes on fixture
    // Re-verify via BrowserLane counters isn't needed on article page; we verified before navigating via element_info + step counts.
    await client.call(`${PFX}close_window`, { browserTab: tabId });
  });

  // 6. Handoff Suspend (WCU_DSH_HOST=1) vs Standalone blocked degradation using manual_barrier recipe
  const barrierRecipeDir = path.join(dataDir, 'recipes', 'installed', 'handoff-demo');
  await mkdir(barrierRecipeDir, { recursive: true });
  await writeFile(path.join(barrierRecipeDir, 'manifest.json'), JSON.stringify({
    schemaVersion: 'dsh-site-recipe/v1',
    site: 'handoff-demo',
    version: '1.0.0',
    title: 'Manual Barrier Handoff Demo',
    match: { origins: ['https://example.com'], domains: ['example.com'] },
    commands: {
      check: {
        summary: 'Demonstrate manual barrier handoff',
        risk: { readOnly: true, level: 'read', sideEffects: [] },
        steps: [{ type: 'manual_barrier', reason: 'captcha' }],
      },
    },
  }));

  await withMcpClient({ WCU_DSH_HOST: '1' }, async client => {
    const opened = parsePrimary(await client.call(`${PFX}set_value`, { elementId: 'new-tab', value: `${baseUrl}/article` }));
    const tabId = opened.opened.id;
    const res = await client.call(`${PFX}batch`, {
      browserTab: tabId,
      recipe: { op: 'run', site: 'handoff-demo', command: 'check' },
    });
    assert.notEqual(res.isError, true, 'WCU_DSH_HOST=1 handoffSuspend returns structured non-isError receipt');
    const data = parsePrimary(res);
    assert.equal(data.ok, false);
    assert.equal(data.handoffSuspend, true);
    assert.equal(data.code, 'WORKFLOW_HANDOFF_REQUIRED');
    assert.equal(data.handoff.reason, 'captcha');
    await client.call(`${PFX}close_window`, { browserTab: tabId });
  });

  await withMcpClient({ WCU_DSH_HOST: '0' }, async client => {
    const opened = parsePrimary(await client.call(`${PFX}set_value`, { elementId: 'new-tab', value: `${baseUrl}/article` }));
    const tabId = opened.opened.id;
    const res = await client.call(`${PFX}batch`, {
      browserTab: tabId,
      recipe: { op: 'run', site: 'handoff-demo', command: 'check' },
    });
    assert.equal(res.isError, true, 'standalone client must degrade to isError blocked + v7');
    const data = parsePrimary(res);
    assert.equal(data.ok, false);
    assert.equal(data.handoffSuspend, undefined);
    assert.equal(data.verification, 'blocked');
    assert.equal(data.code, 'WORKFLOW_HANDOFF_REQUIRED');
    assert.equal(data.v7.outcome, 'unconfirmed');
    await client.call(`${PFX}close_window`, { browserTab: tabId });
  });
  results.handoffSuspendVsStandalone = 'passed';

  // 7. Reverse handoff inbox action write verification (handoff-store + BrowserLane callback)
  const { BrowserLane } = await import('../mcp/browser.mjs');
  const { writeHandoffInboxAction } = await import('../mcp/handoff-store.mjs');
  const lane = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'off' } });
  const writtenInbox = [];
  lane.onHandoffAction = action => {
    writtenInbox.push(writeHandoffInboxAction(controlDir, action));
  };
  lane.onEvent({ source: 'extension', key: 'bext1' }, {
    method: 'DSH.handoffAction',
    params: { op: 'complete', handoffId: 'hf_testcurtain01', revision: 1 },
  });
  await Promise.all(writtenInbox);
  const inboxFiles = await readdir(path.join(controlDir, 'handoff-inbox'));
  assert.equal(inboxFiles.length, 1);
  const inboxJson = JSON.parse(await readFile(path.join(controlDir, 'handoff-inbox', inboxFiles[0]), 'utf8'));
  assert.equal(inboxJson.op, 'complete');
  assert.equal(inboxJson.handoffId, 'hf_testcurtain01');
  assert.equal(inboxJson.source, 'extension');
  results.reverseHandoffInbox = 'passed';

  // 8. P0-3 Real MCP + Chromium recipe security regressions:
  //    (a) missing required sub-tool (`find`) -> TOOL_DISABLED_IN_SETTINGS
  //    (b) cross-origin extract (recipe origins=https://example.com on 127.0.0.1 tab) -> blocked, 0 local h1 leaked
  //    (c) inner/outer browserTab conflict -> INVALID_ARGUMENTS
  const xsiteRecipeDir = path.join(dataDir, 'recipes', 'installed', 'xsite-extract');
  await mkdir(xsiteRecipeDir, { recursive: true });
  await writeFile(path.join(xsiteRecipeDir, 'manifest.json'), JSON.stringify({
    schemaVersion: 'dsh-site-recipe/v1',
    site: 'xsite-extract',
    version: '1.0.0',
    title: 'Cross-site extract test',
    match: { origins: ['https://example.com'], domains: ['example.com'] },
    commands: {
      grab: {
        summary: 'Extract h1 from example.com',
        risk: { readOnly: true, level: 'read', sideEffects: [] },
        steps: [
          {
            type: 'extract',
            mode: 'single',
            containerSelector: 'body',
            fields: { heading: { selector: 'h1', attr: 'text', maxLen: 120 } },
          },
        ],
      },
    },
  }));

  // 8a. Restricted tool list: ONLY set_value + batch (NO find!) -> MUST refuse with TOOL_DISABLED_IN_SETTINGS
  await withMcpClient({ WCU_TOOL_MODE: 'full', WCU_ENABLED_TOOLS: JSON.stringify(['set_value', 'batch']) }, async client => {
    const restrictedTools = (await client.request('tools/list')).tools.map(t => t.name);
    assert.equal(restrictedTools.length, 2, `expected exactly 2 enabled tools, got ${JSON.stringify(restrictedTools)}`);
    assert.ok(!restrictedTools.includes(`${PFX}find`), 'find must be absent from restricted tools list');
    assert.ok(restrictedTools.includes(`${PFX}set_value`) && restrictedTools.includes(`${PFX}batch`));
    const opened = parsePrimary(await client.call(`${PFX}set_value`, { elementId: 'new-tab', value: `${baseUrl}/article` }));
    const tabId = opened.opened.id;
    const res = await client.call(`${PFX}batch`, {
      browserTab: tabId,
      recipe: { op: 'run', site: 'xsite-extract', command: 'grab' },
    });
    assert.equal(res.isError, true, 'recipe extract without enabled find tool must be rejected');
    assert.match(res.content[0].text, /TOOL_DISABLED_IN_SETTINGS/);
    assert.ok(!JSON.stringify(res).includes('Quantum Computing Breakthrough'), 'must never leak local h1');
  });

  // 8b & 8c. Full tools: cross-origin extract on 127.0.0.1 MUST be blocked, and browserTab conflict rejected
  await withMcpClient({}, async client => {
    const opened = parsePrimary(await client.call(`${PFX}set_value`, { elementId: 'new-tab', value: `${baseUrl}/article` }));
    const tabId = opened.opened.id;
    const conflictRes = await client.call(`${PFX}batch`, {
      browserTab: tabId,
      recipe: { op: 'run', site: 'xsite-extract', command: 'grab', browserTab: 't_other' },
    });
    assert.equal(conflictRes.isError, true);
    assert.match(conflictRes.content[0].text, /INVALID_ARGUMENTS/);

    const xsiteRes = await client.call(`${PFX}batch`, {
      browserTab: tabId,
      recipe: { op: 'run', site: 'xsite-extract', command: 'grab' },
    });
    assert.equal(xsiteRes.isError, true, 'cross-origin recipe extract on 127.0.0.1 must fail');
    assert.ok(!JSON.stringify(xsiteRes).includes('Quantum Computing Breakthrough'), 'must never leak local h1 cross-origin');
    const xsiteBody = parsePrimary(xsiteRes);
    assert.equal(xsiteBody.ok, false);
    assert.notEqual(xsiteBody.v7?.outcome, 'confirmed');
    await client.call(`${PFX}close_window`, { browserTab: tabId });
  });
  results.p03RecipeOriginAndSubtoolGate = 'passed';

  // 8d. P0-3 executeRecipeSteps strict contract: .absent selector, wait_for timeout, successEvidence failure,
  //     path prefix mismatch, unsupported extension backend, and positive same-origin match!
  {
    const { executeRecipeSteps } = await import('../mcp/server.mjs');
    const makeDetail = (steps, { pathPrefixes, successEvidence } = {}) => ({
      site: 'example-docs',
      command: 'read',
      manifest: {
        schemaVersion: 'dsh-site-recipe/v1',
        site: 'example-docs',
        match: {
          origins: ['https://example.com'],
          domains: ['example.com'],
          ...(pathPrefixes ? { pathPrefixes } : {}),
        },
      },
      commandSpec: {
        summary: 'Read example doc',
        risk: { readOnly: true, level: 'read', sideEffects: [] },
        steps,
        ...(successEvidence ? { successEvidence } : {}),
      },
    });
    const fakeCdpTab = { key: 't_rec1', documentVersion: 1, browser: { source: 'agent', cdp: {} } };
    const makeMockLane = ({ url = 'https://example.com/docs/intro', doc = 'doc-1', evalFn }) => ({
      backendOf: () => 'cdp',
      batchState: async () => ({ url, document: doc, load: 1, dialog: false, closed: false }),
      send: async (_tab, _method, params) => ({ result: { value: evalFn(params.expression) } }),
    });

    // (1) .absent containerSelector -> top-level MUST be ok:false & outcome !== 'confirmed'
    const absentContainer = await executeRecipeSteps({
      detail: makeDetail([{ type: 'extract', mode: 'single', containerSelector: '.absent', fields: { heading: { selector: 'h1', attr: 'text' } } }]),
      resolvedParams: {},
      lane: makeMockLane({ evalFn: () => ({ scopeError: null, containerCount: 0, data: null }) }),
      tab: fakeCdpTab,
      request: {},
    });
    assert.equal(absentContainer.ok, false, '.absent containerSelector must fail top-level');
    assert.notEqual(absentContainer.v7?.outcome, 'confirmed');
    assert.equal(absentContainer.steps[0].ok, false);

    // (2) .absent field selector (container found, all fields null) -> top-level MUST be ok:false
    const absentField = await executeRecipeSteps({
      detail: makeDetail([{ type: 'extract', mode: 'single', containerSelector: 'body', fields: { heading: { selector: '.absent', attr: 'text' } } }]),
      resolvedParams: {},
      lane: makeMockLane({ evalFn: () => ({ scopeError: null, containerCount: 1, data: { heading: null } }) }),
      tab: fakeCdpTab,
      request: {},
    });
    assert.equal(absentField.ok, false, '.absent field selector must fail top-level');
    assert.notEqual(absentField.v7?.outcome, 'confirmed');

    // (3) wait_for timeout -> top-level MUST be ok:false & RECIPE_WAIT_TIMEOUT
    const waitTimeout = await executeRecipeSteps({
      detail: makeDetail([{ type: 'wait_for', selector: '.never-appears', timeoutMs: 120 }]),
      resolvedParams: {},
      lane: makeMockLane({ evalFn: () => ({ scopeMismatch: false, matched: false, href: 'https://example.com/docs/intro' }) }),
      tab: fakeCdpTab,
      request: {},
    });
    assert.equal(waitTimeout.ok, false);
    assert.equal(waitTimeout.reason, 'RECIPE_WAIT_TIMEOUT');
    assert.notEqual(waitTimeout.v7?.outcome, 'confirmed');

    // (4) pathPrefixes mismatch -> top-level MUST be ok:false & RECIPE_PATH_MISMATCH
    const pathMismatch = await executeRecipeSteps({
      detail: makeDetail([{ type: 'extract', mode: 'single', containerSelector: 'body', fields: { heading: { selector: 'h1', attr: 'text' } } }], { pathPrefixes: ['/search'] }),
      resolvedParams: {},
      lane: makeMockLane({ url: 'https://example.com/private/settings', evalFn: () => { throw new Error('must not evaluate on wrong path'); } }),
      tab: fakeCdpTab,
      request: {},
    });
    assert.equal(pathMismatch.ok, false);
    assert.equal(pathMismatch.reason, 'RECIPE_PATH_MISMATCH');
    assert.equal(pathMismatch.v7?.outcome, 'rejected');

    // (5) successEvidence not satisfied -> top-level MUST be ok:false & RECIPE_SUCCESS_EVIDENCE_FAILED
    const badEvidence = await executeRecipeSteps({
      detail: makeDetail(
        [{ type: 'extract', mode: 'single', containerSelector: 'body', fields: { heading: { selector: 'h1', attr: 'text' } } }],
        { successEvidence: [{ type: 'selector_present', selector: '.must-exist' }] },
      ),
      resolvedParams: {},
      lane: makeMockLane({
        evalFn: expr => (expr.includes('.must-exist') ? false : { scopeError: null, containerCount: 1, data: { heading: 'Hello' } }),
      }),
      tab: fakeCdpTab,
      request: {},
    });
    assert.equal(badEvidence.ok, false);
    assert.equal(badEvidence.reason, 'RECIPE_SUCCESS_EVIDENCE_FAILED');
    assert.notEqual(badEvidence.v7?.outcome, 'confirmed');

    // (6) extension backend MUST be rejected pre-dispatch (no outline dump or fake wait_for ok!)
    const fakeExtTab = { key: 't_ext1', browser: { source: 'extension', cdp: {} } };
    await assert.rejects(
      () => executeRecipeSteps({
        detail: makeDetail([{ type: 'extract', mode: 'single', containerSelector: 'body', fields: { heading: { selector: 'h1', attr: 'text' } } }]),
        resolvedParams: {},
        lane: { backendOf: () => 'extension_020', batchState: async () => ({ url: 'https://example.com/', document: 'd1' }), send: async () => ({}) },
        tab: fakeExtTab,
        request: {},
      }),
      /BROWSER_RECIPE_UNSUPPORTED_BACKEND/,
    );

    // (7) Positive control: same origin + matched wait_for + extracted field + satisfied successEvidence -> ok:true & confirmed
    const goodRecipe = await executeRecipeSteps({
      detail: makeDetail(
        [
          { type: 'wait_for', selector: 'h1', timeoutMs: 200 },
          { type: 'extract', mode: 'single', containerSelector: 'body', fields: { heading: { selector: 'h1', attr: 'text' } } },
        ],
        {
          pathPrefixes: ['/docs'],
          successEvidence: [
            { type: 'url_prefix', urlPrefix: 'https://example.com/docs/' },
            { type: 'selector_present', selector: 'h1' },
          ],
        },
      ),
      resolvedParams: {},
      lane: makeMockLane({
        evalFn: expr => {
          if (expr.includes('scopeError')) return { scopeError: null, containerCount: 1, data: { heading: 'Docs Title' } };
          if (expr.includes('scopeMismatch')) return { scopeMismatch: false, matched: true, href: 'https://example.com/docs/intro' };
          return true;
        },
      }),
      tab: fakeCdpTab,
      request: {},
    });
    assert.equal(goodRecipe.ok, true);
    assert.deepEqual(goodRecipe.extracted, { heading: 'Docs Title' });
    assert.equal(goodRecipe.v7?.outcome, 'confirmed');
  }
  results.p03RecipeStepsStrictContract = 'passed';

  // 9. P0-2 BiDi: expectRow MUST reject pre-dispatch with dispatch='not_sent' & checks.row='unsupported' (0 pointer actions)
  {
    const { BidiBrowserLane } = await import('../mcp/browser-bidi.mjs');
    const bidiSent = [];
    const fakeConn = {
      closed: false,
      listeners: new Set(),
      send: async (method, params) => {
        bidiSent.push({ method, params });
        return {};
      },
    };
    const bidiLane = new BidiBrowserLane({ env: { ...process.env }, connection: fakeConn });
    const fakeTab = bidiLane.tabFor({ context: 'ctx-1', url: 'https://example.com/' });
    const elemId = bidiLane.idFor(fakeTab, 'shared-node-1');
    let bidiErr = null;
    try {
      await bidiLane.run('click', { elementId: elemId, expectRow: 'NONEXISTENT' });
    } catch (err) {
      bidiErr = err;
    }
    assert.ok(bidiErr, 'BiDi click with expectRow must throw');
    assert.equal(bidiErr.code, 'BROWSER_BIDI_UNSUPPORTED');
    assert.equal(bidiErr.v7?.dispatch, 'not_sent');
    assert.equal(bidiErr.v7?.outcome, 'rejected');
    assert.equal(bidiErr.v7?.checks?.row, 'unsupported');
    assert.equal(bidiSent.length, 0, 'BiDi must dispatch 0 commands when expectRow is unsupported');
  }
  results.p02BidiExpectRowReject = 'passed';

  // 10. P0-5, P1-1, P1-2, P1-5, P1-6 Extension-side BrowserLane regressions (unit-harness on real BrowserLane)
  {
    const laneExt = new BrowserLane({ env: { ...process.env, WCU_BROWSER_LANE: 'on', WCU_BROWSER_DOWNLOADS: path.join(tempRoot, 'dl-dir') } });
    await mkdir(path.join(tempRoot, 'dl-dir'), { recursive: true });

    // P0-5: 0.2.0 extension (pageOpsLevel: 2) focus guard throwing MUST block (not degrade to unsupported!)
    const ext020Browser = {
      key: 'bext020',
      name: 'Chrome (extension)',
      source: 'extension',
      status: 'connected',
      extCaps: { pageOpsLevel: 2, taskBorrow: 1, optionIntent: 1, downloadTracking: 1 },
      optionIntent: true,
      cdp: {
        closed: false,
        send: async (method) => {
          if (method === 'Runtime.callFunctionOn') throw new Error('Simulated extension focus check error');
          if (method === 'Page.close') {
            const err = new Error('USER_TAB_CLOSE_FORBIDDEN: DSH must never close a user-opened tab.');
            err.code = 'USER_TAB_CLOSE_FORBIDDEN';
            throw err;
          }
          return {};
        },
      },
    };
    const ext020Tab = laneExt.tabFor(ext020Browser, { targetId: 'ext-target-101', tabId: 101, title: 'App', url: 'https://example.com/' });
    ext020Tab.sessionId = 'sess-101';
    const focusRes020 = await laneExt.verifyFocusGuard(ext020Tab, 'obj-1');
    assert.equal(focusRes020.supported, true, '0.2.0 extension throwing during focus guard MUST NOT downgrade to unsupported');
    assert.equal(focusRes020.ok, false, '0.2.0 extension throwing during focus guard MUST fail closed');

    // Contrast: 0.1.2 extension genuinely lacks pageOpsLevel >= 2 -> supported: false
    const ext012Browser = {
      key: 'bext012',
      name: 'Chrome (extension 0.1.2)',
      source: 'extension',
      status: 'connected',
      extCaps: { pageOpsLevel: 0, taskBorrow: 0, optionIntent: 0 },
      optionIntent: false,
      cdp: { closed: false, send: async () => ({}) },
    };
    const ext012Tab = laneExt.tabFor(ext012Browser, { targetId: 'ext-target-202', tabId: 202, title: 'Legacy', url: 'https://example.com/' });
    const focusRes012 = await laneExt.verifyFocusGuard(ext012Tab, 'obj-2');
    assert.equal(focusRes012.supported, false, '0.1.2 extension truly lacking pageOpsLevel>=2 reports unsupported');

    // P1-6: close_window on extension user tab MUST rethrow USER_TAB_CLOSE_FORBIDDEN (never swallow!)
    let closeErr = null;
    try {
      await laneExt.runTabAction('close_window', { browserTab: ext020Tab.key }, {}, { tabs: new Set() }, ext020Tab, null, null);
    } catch (err) {
      closeErr = err;
    }
    assert.ok(closeErr, 'close_window must rethrow USER_TAB_CLOSE_FORBIDDEN');
    assert.match(closeErr.message, /^USER_TAB_CLOSE_FORBIDDEN:/);
    assert.equal(closeErr.v7?.dispatch, 'not_sent');
    assert.equal(closeErr.v7?.outcome, 'rejected');

    // P1-1: Multi-extension browser ambiguity rejection, max 20 cap, public handle -> integer tabId mapping, denied != ok:true
    let capturedBorrowParams = null;
    let borrowResponse = { status: 'denied', grantedTabs: [], pendingTabs: [], deniedTabs: [] };
    ext020Browser.cdp.send = async (method, params) => {
      if (method === 'DSH.requestTabBorrow') {
        capturedBorrowParams = params;
        return borrowResponse;
      }
      if (method === 'Target.getTargets') {
        return { targetInfos: [{ targetId: 'ext-target-101', tabId: 101, type: 'page', title: 'App', url: 'https://example.com/' }] };
      }
      return {};
    };
    laneExt.browsers.set('extension://bext020/1', ext020Browser);
    laneExt.browsers.set('extension://bext012/2', ext012Browser);

    // 2 extension browsers without browserId -> returnTaskTabs must fail with ambiguity error
    await assert.rejects(
      () => laneExt.returnTaskTabs({ taskId: 'task-ambig' }),
      /INVALID_ARGUMENTS.*browserId/i,
    );

    // >20 tabs must be rejected
    const twentyOne = Array.from({ length: 21 }, () => ({ browserTab: ext020Tab.key, access: 'read_only' }));
    await assert.rejects(
      () => laneExt.requestTabBorrow({ taskId: 'task-21', browserId: 'bext020', tabs: twentyOne }),
      /INVALID_ARGUMENTS.*20/,
    );

    // Public handle maps to positive integer tabId=101, and denied/empty response MUST NOT wrap ok:true!
    const deniedBorrow = await laneExt.requestTabBorrow({
      taskId: 'task-map',
      browserId: 'bext020',
      tabs: [{ browserTab: ext020Tab.key, access: 'read_only' }],
    });
    assert.equal(capturedBorrowParams.tabs[0].tabId, 101, 'public browserTab handle must resolve to positive integer extension tabId');
    assert.equal(capturedBorrowParams.tabs[0].targetId, 'ext-target-101');
    assert.equal(deniedBorrow.ok, false, 'denied/empty extension borrow result must NEVER be wrapped as ok:true');
    assert.equal(deniedBorrow.v7?.outcome, 'rejected');

    // Positive borrow pending response returns ok:true + outcome:pending
    borrowResponse = {
      status: 'pending',
      requestId: 'req-1',
      grantedTabs: [],
      pendingTabs: [{ tabId: 101, origin: 'https://example.com', title: 'App', access: 'read_only' }],
      deniedTabs: [],
    };
    const pendingBorrow = await laneExt.requestTabBorrow({
      taskId: 'task-map',
      browserId: 'bext020',
      tabs: [{ browserTab: ext020Tab.key, access: 'read_only' }],
    });
    assert.equal(pendingBorrow.ok, true);
    assert.equal(pendingBorrow.v7?.outcome, 'pending');

    // P1-2: BrowserLane consumes DSH.downloadUpdated and runs real verifyLocalDownloadFile on disk!
    const dlDir = path.join(tempRoot, 'dl-dir');
    const legitFile = path.join(dlDir, 'report.txt');
    const exeFile = path.join(dlDir, 'payload.exe');
    const outsideFile = path.join(tempRoot, 'outside.txt');
    await writeFile(legitFile, 'hello verified report', 'utf8');
    await writeFile(exeFile, 'MZ', 'utf8');
    await writeFile(outsideFile, 'outside', 'utf8');

    // (a) Valid regular file inside expected download dir -> verified!
    laneExt.onEvent(ext020Browser, {
      method: 'DSH.downloadUpdated',
      params: {
        record: {
          recordId: 'dl-legit-1',
          taskId: 'task-dl',
          tabId: 101,
          chromeDownloadId: 77,
          transfer: 'completed',
          tracking: 'ended',
          file: 'unverified',
          filename: legitFile,
          totalBytes: Buffer.byteLength('hello verified report', 'utf8'),
        },
      },
    });
    // (b) Executable file -> MUST stay unverified (executableRisk)
    laneExt.onEvent(ext020Browser, {
      method: 'DSH.downloadUpdated',
      params: {
        record: {
          recordId: 'dl-exe-2',
          taskId: 'task-dl',
          tabId: 101,
          chromeDownloadId: 78,
          transfer: 'completed',
          tracking: 'ended',
          file: 'verified', // spoofed by extension: host must still reject!
          filename: exeFile,
        },
      },
    });
    // (c) File outside expected dir -> MUST NOT be verified!
    laneExt.onEvent(ext020Browser, {
      method: 'DSH.downloadUpdated',
      params: {
        record: {
          recordId: 'dl-out-3',
          taskId: 'task-dl',
          tabId: 101,
          chromeDownloadId: 79,
          transfer: 'completed',
          tracking: 'ended',
          file: 'verified',
          filename: outsideFile,
        },
      },
    });
    await laneExt.flushDownloadVerifications();
    const dlRecords = laneExt.getTaskDownloads({ taskId: 'task-dl' });
    const recLegit = dlRecords.find(r => r.recordId === 'dl-legit-1');
    const recExe = dlRecords.find(r => r.recordId === 'dl-exe-2');
    const recOut = dlRecords.find(r => r.recordId === 'dl-out-3');
    assert.equal(recLegit?.file, 'verified', 'legit completed file inside download dir must be verified on disk');
    assert.equal(recLegit?.uiProjection, 'file_verified');
    assert.equal(recExe?.file, 'unverified', 'executable file must never become verified');
    assert.equal(recExe?.executableRisk, true);
    assert.notEqual(recOut?.file, 'verified', 'file outside expected download dir must never become verified');

    // P1-5: 0.1.2 extension omitted matchBy select -> legacy_unverified + checks.option='unsupported' + outcome='unconfirmed'!
    let selectReadCount = 0;
    ext012Tab.sessionId = 'sess-202';
    ext012Tab.document = 'doc-202';
    ext012Tab.last = { url: ext012Tab.url, lines: new Map() };
    ext012Browser.cdp.send = async (method, params) => {
      if (method === 'Target.getTargets') return { targetInfos: [] };
      if (method === 'Accessibility.getPartialAXTree') return { nodes: [{ nodeId: 'n1', role: { value: 'combobox' }, name: { value: 'Region' } }] };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'sel-obj-1' } };
      if (method === 'Runtime.callFunctionOn') {
        const fn = String(params?.functionDeclaration ?? '');
        if (fn.includes('selectOption')) return { result: { value: { ok: true } } };
        if (fn.includes('readSafeValue')) { selectReadCount++; return { result: { value: 'North' } }; }
        if (fn.includes('closest(\'label\')') || fn.includes('closest("label")')) return { result: {} };
        if (fn.includes('SELECT') && fn.includes('TEXTAREA')) return { result: { value: 'select' } };
        if (fn.includes('document.createElement(\'input\')')) return { result: { value: true } };
        if (fn.includes('isConnected')) return { result: { value: true } };
        return { result: { value: true } };
      }
      if (method === 'Runtime.evaluate') {
        if (String(params?.expression ?? '').includes('location.href')) return { result: { value: ext012Tab.url } };
        return { result: { value: true } };
      }
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-202', url: 'https://example.com/' } } };
      if (method === 'Accessibility.getFullAXTree') return { nodes: [] };
      return {};
    };
    const legacySelectRes = await laneExt.act(
      ext012Tab,
      'set_value',
      { elementId: `${ext012Tab.key}:1`, value: 'West' },
      { batchSuppressObservation: true },
      1,
      false,
      'doc-202',
    );
    assert.equal(legacySelectRes.meta.optionMatch, 'legacy_unverified');
    assert.equal(legacySelectRes.meta.v7.checks?.option, 'unsupported');
    assert.equal(legacySelectRes.meta.v7.outcome, 'unconfirmed', '0.1.2 legacy omitted matchBy MUST remain outcome=unconfirmed');
  }
  results.p05P11P12P15P16ExtensionWiring = 'passed';

  console.log(JSON.stringify({ passed: true, results }, null, 2));
} finally {
  for (const res of sseResponses) {
    try { res.end(); } catch {}
  }
  server.close();
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
}
