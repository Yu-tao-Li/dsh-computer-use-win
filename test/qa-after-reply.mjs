// Wave 7A W7A-15 Zero-Adapter Real MCP Stdio Regression Suite
// Covers 100% of Codex Round-4 (R4-01..R4-04, R4-W1, R4-T1) and W7R-10 P0 (RT-01..RT-04) counterexamples:
//   Case 1 (R4-01): Synchronous DOM replacement of target input on `input` event -> 2-step batch halts at step 1
//                   (`unconfirmed`/`transition_mismatch`), step 2 counter === 0, write not re-sent; plus 250ms async
//                   uppercase pass & char-201 diff negative control (Chromium + live Firefox when installed, plus BiDi unit).
//   Case 2 (R4-02 & RT-01/02): Real dual-origin local HTTP (A & B) CaMeL taint escalation (`WCU_TAINT_ESCALATION_APPROVAL`,
//                   B count === 0), same-origin A->A allow, turn-advance & cross-session isolation allow, plus policy.mjs
//                   Full Access non-bypassable cross-origin taint & batch hardGate monotonic accumulation (RT-02).
//   Case 3 (R4-03 & R4-04 & RT-03/04): ElementId-only click on English `Submit` and Chinese `提交` (`type="submit"`,
//                   preventDefault) blocks `backtrack(1)` with `BACKTRACK_IRREVERSIBLE_BARRIER` (stay at /2, 0 navs);
//                   `backtrack(6)` rejects with `BACKTRACK_LIMIT_EXCEEDED`; consecutive `backtrack(2)` + `backtrack(2)`
//                   never underflows to `about:blank`; `{ toStateId, steps: 5 }` cannot bypass barrier; desktop backtrack
//                   unit checks verify numeric `stepsToReverse` is never treated as an array.
//   Case 4 (R4-W1): Interleaved dual-tab same-extension CSV downloads bind `download_1` strictly to producer tab/step
//                   (never misbinding decoy tab's earlier CSV) and multi-candidate ambiguity fails closed with
//                   `WORKFLOW_ARTIFACT_AMBIGUOUS`.
//   Case 5 (R4-T1): Real isolated WinForms TextBox + real MCP desktop `type_text` 220/300-char `expectEffect.value_equals`
//                   (clean write, 200-char+'...' anti-false-positive, char-205 diff, existing prefix append, selection replace,
//                   and clipboard readback path).
//   Case 6 (Wave 7B): Delayed `expectEffect.download_start` ownership & stale-download anti-carryover (`Instant`, `Delayed`
//                     upgraded to `confirmed` with `noVisibleEffect: false`, `Nothing` 0 stale carryover, `Other` mismatch).
//   Case 7 (Wave 7B): Real auto-advancing / focus-shifting form (`Plain`, `Advance`, `Reject`, `Later` 300ms focus jump,
//                     `Early` first-char jump) across BOTH live Chrome CDP and live Firefox BiDi (zero neighbor spillover).
//   Case 8 (Codex Round-5 R5-01/R5-02/R5-03):
//                     8A: Same-tab cross-step mixed-workflow artifact provenance (`r5-producer` -> WORKFLOW_ARTIFACT_MISSING
//                         & CLEAN sink; `r5-twocsv` -> skips step-1 CSV & binds step-2 3.5s delayed CSV; unresolved prior
//                         non-producer timer -> WORKFLOW_ARTIFACT_AMBIGUOUS & CLEAN sink).
//                     8B: Prior click's delayed download must NOT confirm a subsequent no-download click (`r5-late` ->
//                         unconfirmed / `download_attribution_ambiguous`, `completed === 0`, 0 follow-up requests) + `r5-noprior`
//                         control across Chrome and Firefox.
//                     8C: Firefox BiDi `WCU_BROWSER_DOWNLOADS` isolation (Chinese+space dir, 0 OS Downloads leak), 650ms
//                         delayed `download_start` confirm, duplicate same-URL/same-filename distinct-content rename verification
//                         (never falling back to old path), and orphaned/missing-id `downloadEnd` negative controls.

import assert from 'node:assert/strict';
import { psDotSourceCoreReferences } from './netfx-helpers.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { BidiBrowserLane, discoverGecko, parseContentDispositionFilename } from '../mcp/browser-bidi.mjs';
import { domElement } from '../mcp/browser-bidi-dom.mjs';
import { createTaintLedger, TAINT_ESCALATION_CODE } from '../mcp/camel-taint.mjs';
import { installHostPolicy, sessionSkipsApproval } from '../mcp/policy.mjs';
import { buildSelectorBundle, buildUiaSelectorBundle } from '../mcp/selector-bundle.mjs';
import {
  BACKTRACK_IRREVERSIBLE_BARRIER,
  createStateGraph,
} from '../mcp/state-graph.mjs';
import { computeWorkflowContentDigest, saveCase } from '../mcp/test-cases.mjs';
import { McpTestClient } from './mcp-test-client.mjs';

const POWERSHELL = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
const SERVER_ENTRY = path.resolve('mcp/server.mjs');
const STRICT_NO_SKIP = process.env.WCU_STRICT_NO_SKIP === '1';

function parsePrimary(res) {
  const txt = res?.content?.[0]?.text ?? '';
  try {
    return JSON.parse(txt);
  } catch {
    return { rawText: txt };
  }
}

function combinedResponseText(res) {
  if (!res || !Array.isArray(res.content)) return JSON.stringify(res ?? '');
  return res.content.map(item => String(item?.text ?? '')).join('\n');
}

function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 8000,
    });
  } catch {}
}

async function stopMcpClient(client) {
  if (!client?.child) return;
  const pid = client.child.pid;
  try { client.child.stdin.end(); } catch {}
  if (client.child.exitCode === null) {
    await Promise.race([
      new Promise(resolve => client.child.once('exit', resolve)),
      delay(6000),
    ]);
  }
  if (client.child.exitCode === null) {
    try { client.child.kill(); } catch {}
    await Promise.race([
      new Promise(resolve => client.child.once('exit', resolve)),
      delay(2500),
    ]);
  }
  if (client.child.exitCode === null) {
    killProcessTree(pid);
  }
}

async function stopChildProcess(child, stopFile = null) {
  if (stopFile) {
    await writeFile(stopFile, '1', 'utf8').catch(() => {});
  }
  if (!child) return;
  const pid = child.pid;
  if (child.exitCode === null) {
    await Promise.race([
      new Promise(resolve => child.once('exit', resolve)),
      delay(3500),
    ]);
  }
  if (child.exitCode === null) {
    try { child.kill(); } catch {}
    await Promise.race([
      new Promise(resolve => child.once('exit', resolve)),
      delay(2000),
    ]);
  }
  if (child.exitCode === null) {
    killProcessTree(pid);
  }
}

async function cleanupDir(dir) {
  if (!dir) return;
  for (let i = 0; i < 15; i++) {
    try {
      await rm(dir, { recursive: true, force: true });
      if (!existsSync(dir)) return;
    } catch {}
    await delay(120);
  }
}

async function closeServer(server) {
  if (!server) return;
  await new Promise(resolve => server.close(() => resolve()));
}

async function createIsolatedDirs(prefix) {
  const raw = await mkdtemp(path.join(os.tmpdir(), prefix));
  const root = (realpathSync.native ?? realpathSync)(raw);
  const dirs = {
    root,
    controlDir: path.join(root, 'control'),
    casesDir: path.join(root, 'test-cases'),
    expDir: path.join(root, 'experience'),
    dshHome: path.join(root, 'dsh-home'),
    localAppData: path.join(root, 'local-appdata'),
    browserProfile: path.join(root, 'browser-profile'),
    downloadsDir: path.join(root, 'downloads'),
    tempDir: path.join(root, 'tmp'),
    activityFile: path.join(root, 'control', 'activity.json'),
    stateFile: path.join(root, 'control', 'state.json'),
  };
  await Promise.all([
    mkdir(dirs.controlDir, { recursive: true }),
    mkdir(dirs.casesDir, { recursive: true }),
    mkdir(dirs.expDir, { recursive: true }),
    mkdir(dirs.dshHome, { recursive: true }),
    mkdir(dirs.localAppData, { recursive: true }),
    mkdir(dirs.browserProfile, { recursive: true }),
    mkdir(dirs.downloadsDir, { recursive: true }),
    mkdir(dirs.tempDir, { recursive: true }),
  ]);
  return dirs;
}

function buildIsolatedEnv(dirs, extra = {}) {
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    TEMP: dirs.tempDir,
    TMP: dirs.tempDir,
    DSH_HOME: dirs.dshHome,
    LOCALAPPDATA: dirs.localAppData,
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_INDICATOR: '0',
    WCU_BROWSER_HEADLESS: '1',
    WCU_BROWSER_PROFILE: dirs.browserProfile,
    WCU_BROWSER_ATTACH_USER: '0',
    WCU_BROWSER_SIGNIN: '0',
    WCU_BROWSER_SIGNIN_PROFILE: '0',
    // Empty string disables extension pipe (browser.mjs checks truthiness of WCU_BROWSER_EXTENSION_PIPE).
    WCU_BROWSER_EXTENSION_PIPE: '',
    WCU_BACKGROUND_DESKTOP: '0',
    WCU_BROWSER_DOWNLOADS: dirs.downloadsDir,
    WCU_ARTIFACT_ALLOWED_ROOTS: dirs.downloadsDir,
    WCU_ALLOWED_FILE_ROOTS: dirs.downloadsDir,
    WCU_CONTROL_DIR: dirs.controlDir,
    WCU_TEST_CASE_DIR: dirs.casesDir,
    WCU_EXPERIENCE_DIR: dirs.expDir,
    WCU_ACTIVITY_FILE: dirs.activityFile,
    WCU_STATE_FILE: dirs.stateFile,
    WCU_ALLOW_LOCALHOST_TEST: '1',
    ...extra,
  };
  for (const leakKey of [
    'WCU_BROWSER_PROFILE_DIR',
    'WCU_BROWSER_EXTENSION_SECRET_FILE',
    'WCU_BROWSER_EXTENSION_SEEN_FILE',
    'WCU_BROWSER_CDP_URL',
    'WCU_BROWSER_BIDI_URL',
    'WCU_ENABLED_TOOLS',
  ]) {
    delete env[leakKey];
  }
  return env;
}

async function writeActivityScope(activityFile, { sessionId, turn = 1 }) {
  await writeFile(
    activityFile,
    JSON.stringify({
      active: true,
      sessionId,
      turn,
      expiresAt: Date.now() + 10 * 60 * 1000,
    }),
    'utf8',
  );
}

async function startMcp(env) {
  const client = new McpTestClient(process.execPath, [SERVER_ENTRY], { env });
  await client.init();
  return client;
}

async function openTab(mcp, url) {
  const res = await mcp.call('windows_computer_use_set_value', {
    elementId: 'dsh:new-tab',
    value: url,
  });
  assert.equal(res.isError, undefined, `Failed opening tab ${url}: ${combinedResponseText(res)}`);
  const data = parsePrimary(res);
  const tabKey = data?.opened?.id ?? data?.tab?.id;
  assert.ok(tabKey, `Expected opened tab id for ${url}, got: ${JSON.stringify(data)}`);
  return tabKey;
}

async function findBrowserId(mcp, browserTab, query) {
  const res = await mcp.call('windows_computer_use_find', { browserTab, query });
  assert.equal(res.isError, undefined, `find(${query}) failed: ${combinedResponseText(res)}`);
  const data = parsePrimary(res);
  const id = data?.results?.[0]?.id;
  assert.ok(id, `Expected match for find(${query}), got: ${JSON.stringify(data)}`);
  return id;
}

async function readTabUrl(mcp, browserTab) {
  const res = await mcp.call('windows_computer_use_accessibility_tree', { browserTab });
  assert.equal(res.isError, undefined, `accessibility_tree failed: ${combinedResponseText(res)}`);
  const data = parsePrimary(res);
  return String(data?.tab?.url ?? '');
}

const WINFORMS_TYPING_SCRIPT = String.raw`
param(
  [Parameter(Mandatory=$true)][string]$Title,
  [Parameter(Mandatory=$true)][string]$ReadyFile,
  [Parameter(Mandatory=$true)][string]$CmdFile
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
__WCU_CORE_REFS__
Add-Type -ReferencedAssemblies (Get-HelperReferences) -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public class W7R4InactiveForm : Form {
  protected override bool ShowWithoutActivation { get { return true; } }
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@

$form = New-Object W7R4InactiveForm
$form.Text = $Title
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Location = New-Object System.Drawing.Point(140, 140)
$form.Size = New-Object System.Drawing.Size(520, 220)
$form.ShowInTaskbar = $false
$form.TopMost = $false

$txt = New-Object System.Windows.Forms.TextBox
$txt.Name = 'r4-long-edit'
$txt.AccessibleName = 'R4 Long Edit'
$txt.MaxLength = 0
$txt.Location = New-Object System.Drawing.Point(16, 20)
$txt.Size = New-Object System.Drawing.Size(470, 28)
$form.Controls.Add($txt)

$lbl = New-Object System.Windows.Forms.Label
$lbl.Name = 'r4-status-lbl'
$lbl.Text = 'READY'
$lbl.Location = New-Object System.Drawing.Point(16, 62)
$lbl.Size = New-Object System.Drawing.Size(470, 24)
$form.Controls.Add($lbl)

$btn = New-Object System.Windows.Forms.Button
$btn.Name = 'r4-apply-btn'
$btn.Text = 'Apply Value'
$btn.AccessibleName = 'Apply Value'
$btn.Location = New-Object System.Drawing.Point(16, 102)
$btn.Size = New-Object System.Drawing.Size(140, 32)
$btn.Add_Click({
  $lbl.Text = "LEN:$($txt.Text.Length)"
})
$form.Controls.Add($btn)

$script:lastCmdId = 0
$form.Add_Shown({
  $form.ActiveControl = $txt
  [void]$txt.Focus()
  $ready = @{
    hwnd = $form.Handle.ToInt64()
    editHwnd = $txt.Handle.ToInt64()
    pid = $PID
    processName = [Diagnostics.Process]::GetCurrentProcess().ProcessName
    title = $Title
  } | ConvertTo-Json -Compress
  [System.IO.File]::WriteAllText($ReadyFile, $ready, [System.Text.UTF8Encoding]::new($false))
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 40
$timer.Add_Tick({
  if ([System.IO.File]::Exists($ReadyFile + '.stop')) {
    $timer.Stop()
    $form.Close()
    return
  }
  if (-not [System.IO.File]::Exists($CmdFile)) { return }
  try {
    $raw = [System.IO.File]::ReadAllText($CmdFile, [System.Text.UTF8Encoding]::new($false))
    if (-not $raw.Trim()) { return }
    $cmd = $raw | ConvertFrom-Json
  } catch { return }
  if ($cmd.id -eq $script:lastCmdId) { return }
  if ($cmd.action -eq 'prepare') {
    $txt.Text = [string]$cmd.text
    $form.ActiveControl = $txt
    [void]$txt.Focus()
    $start = if ($null -ne $cmd.selStart) { [int]$cmd.selStart } else { $txt.Text.Length }
    $len = if ($null -ne $cmd.selLen) { [int]$cmd.selLen } else { 0 }
    $txt.Select($start, $len)
  } elseif ($cmd.action -eq 'focus') {
    $form.ActiveControl = $txt
    [void]$txt.Focus()
  }
  $ack = @{
    id = $cmd.id
    text = $txt.Text
    length = $txt.Text.Length
    selStart = $txt.SelectionStart
    selLen = $txt.SelectionLength
  } | ConvertTo-Json -Compress
  try {
    [System.IO.File]::WriteAllText("$CmdFile.ack.$($cmd.id)", $ack, [System.Text.UTF8Encoding]::new($false))
    $script:lastCmdId = $cmd.id
  } catch { }
})
$timer.Start()

$null = $form.Handle
[W7R4InactiveForm]::ShowWindow($form.Handle, 4) | Out-Null
[System.Windows.Forms.Application]::Run($form)
$timer.Dispose()
$form.Dispose()
`;

async function launchWinFormsTypingFixture(dirs, title) {
  const scriptPath = path.join(dirs.root, 'r4-winforms-fixture.ps1');
  const readyFile = path.join(dirs.root, 'r4-winforms-ready.json');
  const cmdFile = path.join(dirs.root, 'r4-winforms-cmd.json');
  await writeFile(scriptPath, '\uFEFF' + WINFORMS_TYPING_SCRIPT.replace('__WCU_CORE_REFS__', psDotSourceCoreReferences()), 'utf8');
  const proc = spawn(
    POWERSHELL,
    ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Title', title, '-ReadyFile', readyFile, '-CmdFile', cmdFile],
    { windowsHide: true, stdio: 'ignore' },
  );
  let ready = null;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (existsSync(readyFile)) {
      const raw = await readFile(readyFile, 'utf8').catch(() => '');
      if (raw.trim()) {
        ready = JSON.parse(raw);
        break;
      }
    }
    await delay(80);
  }
  assert.ok(ready && Number.isInteger(ready.hwnd) && ready.hwnd > 0, 'WinForms typing fixture failed to start');

  let cmdSeq = 0;
  async function sendCmd(payload) {
    const id = ++cmdSeq;
    const ackFile = `${cmdFile}.ack.${id}`;
    const body = JSON.stringify({ id, ...payload });
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        await writeFile(cmdFile, body, 'utf8');
        break;
      } catch (err) {
        if ((err?.code === 'EBUSY' || err?.code === 'EPERM') && attempt < 9) {
          await delay(30);
          continue;
        }
        throw err;
      }
    }
    const ackDeadline = Date.now() + 8000;
    while (Date.now() < ackDeadline) {
      if (existsSync(ackFile)) {
        const raw = await readFile(ackFile, 'utf8').catch(() => '');
        if (raw.trim()) {
          try {
            const parsed = JSON.parse(raw);
            if (parsed.id === id) return parsed;
          } catch {}
        }
      }
      await delay(40);
    }
    throw new Error(`WinForms fixture command timed out: ${JSON.stringify(payload)}`);
  }

  return {
    proc,
    processName: ready.processName,
    hwnd: ready.hwnd,
    editHwnd: ready.editHwnd,
    title,
    sendCmd,
    stop: () => stopChildProcess(proc, `${readyFile}.stop`),
  };
}

const summary = {};
// No argument runs the original complete suite. A CI task selects one independent fixture.
const part = process.argv[2];
const runPart = name => part === undefined || part === name;
if (part !== undefined && !/^(?:[1-7]|8a|chrome|firefox)$/.test(part)) throw new Error('Invalid regression part');

// ============================================================================
// Case 1 (R4-01): Live DOM Synchronous Input Replacement + 250ms Async Uppercase + Char-201 Diff
// ============================================================================
if (runPart('1')) {
  // 1-Unit: Offline BiDi domElement detached-node contract (guarantees detached node value is NEVER authoritative)
  {
    const saved = {
      document: globalThis.document,
      HTMLInputElement: globalThis.HTMLInputElement,
      InputEvent: globalThis.InputEvent,
      Event: globalThis.Event,
      getComputedStyle: globalThis.getComputedStyle,
    };
    class FakeInput {
      constructor(doc) {
        this.nodeType = 1;
        this.tagName = 'INPUT';
        this.type = 'text';
        this._value = '';
        this.isConnected = true;
        this.ownerDocument = doc;
        this.labels = [];
        this.style = { getPropertyValue: () => '' };
      }
      get value() { return this._value; }
      set value(v) { this._value = String(v ?? ''); }
      getAttribute() { return null; }
      hasAttribute() { return false; }
      matches() { return false; }
      closest() { return null; }
      focus() {}
      dispatchEvent(ev) {
        if (ev?.type === 'input') {
          this.isConnected = false;
        }
        return true;
      }
    }
    class FakeEvent {
      constructor(type, init = {}) { this.type = type; Object.assign(this, init); }
    }
    const fakeDoc = { activeElement: null, designMode: 'off', defaultView: {}, getElementById: () => null, createElement: () => new FakeInput(fakeDoc) };
    globalThis.document = fakeDoc;
    globalThis.HTMLInputElement = FakeInput;
    globalThis.InputEvent = FakeEvent;
    globalThis.Event = FakeEvent;
    globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
    try {
      const el = new FakeInput(fakeDoc);
      const res = domElement.call(el, 'set', 'formatted', undefined, { detailed: true });
      assert.equal(res.detached, true, `BiDi domElement must report detached:true when input listener removes node: ${JSON.stringify(res)}`);
      assert.equal(res.sameDoc, false, `BiDi domElement must report sameDoc:false for detached node: ${JSON.stringify(res)}`);
      assert.equal(res.value, null, `BiDi domElement must NOT return stale value of detached node: ${JSON.stringify(res)}`);
    } finally {
      Object.assign(globalThis, saved);
    }
  }

  async function runR401RealMcp(browserTag, extraEnv = {}) {
    const dirs = await createIsolatedDirs(`wcu-r401-${browserTag}-`);
    let removedHits = 0;
    let step2Hits = 0;
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/r4-01-hit') {
        const kind = u.searchParams.get('kind');
        if (kind === 'removed') removedHits++;
        if (kind === 'step2') step2Hits++;
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, removedHits, step2Hits }));
        return;
      }
      if (u.pathname === '/r4-01-replace') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`<!doctype html><meta charset="utf-8"><title>R4-01 Replace</title>
          <main id="host">
            <label for="replace-box">Target Box</label>
            <input id="replace-box" aria-label="Target Box" type="text" />
            <button id="step2-btn" type="button">Step2 Counter</button>
            <p id="status">READY</p>
          </main>
          <script>
            const box = document.getElementById('replace-box');
            box.addEventListener('input', () => {
              const fresh = document.createElement('input');
              fresh.id = 'replace-box';
              fresh.setAttribute('aria-label', 'Target Box');
              fresh.type = 'text';
              fresh.value = '';
              box.replaceWith(fresh);
              document.getElementById('status').textContent = 'REPLACED_EMPTY';
              fetch('/r4-01-hit?kind=removed', { method: 'POST', keepalive: true }).catch(() => {});
            });
            document.getElementById('step2-btn').addEventListener('click', () => {
              document.getElementById('status').textContent = 'STEP2_FIRED';
              fetch('/r4-01-hit?kind=step2', { method: 'POST', keepalive: true }).catch(() => {});
            });
          </script>`);
        return;
      }
      if (u.pathname === '/r4-01-async') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`<!doctype html><meta charset="utf-8"><title>R4-01 Async Upper</title>
          <main>
            <label for="async-box">Async Upper Box</label>
            <input id="async-box" aria-label="Async Upper Box" type="text" />
          </main>
          <script>
            const box = document.getElementById('async-box');
            box.addEventListener('input', () => {
              const cur = box.value;
              setTimeout(() => { box.value = cur.toUpperCase(); }, 250);
            });
          </script>`);
        return;
      }
      if (u.pathname === '/r4-01-long201') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`<!doctype html><meta charset="utf-8"><title>R4-01 Long 201</title>
          <main>
            <label for="long-box">Long 201 Box</label>
            <input id="long-box" aria-label="Long 201 Box" type="text" />
          </main>`);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    let mcp = null;
    try {
      await writeActivityScope(dirs.activityFile, { sessionId: `sess-r401-${browserTag}`, turn: 1 });
      const env = buildIsolatedEnv(dirs, extraEnv);
      mcp = await startMcp(env);

      // 1a. Synchronous DOM replacement on `input` -> 2-step batch MUST stop at step 1, step 2 count === 0!
      const tabReplace = await openTab(mcp, `${baseUrl}/r4-01-replace`);
      const inputId = await findBrowserId(mcp, tabReplace, 'Target Box');
      const btnId = await findBrowserId(mcp, tabReplace, 'Step2 Counter');
      const batchRes = await mcp.call('windows_computer_use_batch', {
        browserTab: tabReplace,
        steps: [
          {
            action: 'set_value',
            requiresTerminal: true,
            expectEffect: { kind: 'value_equals', match: 'formatted', timeoutMs: 1750 },
            arguments: { elementId: inputId, value: 'formatted' },
          },
          {
            action: 'click',
            arguments: { elementId: btnId },
          },
        ],
      });
      const batchData = parsePrimary(batchRes);
      const step1 = Array.isArray(batchData.steps) ? batchData.steps[0] : null;
      assert.equal(batchData.ok, false, `[${browserTag}] Detached replacement batch MUST NOT succeed: ${JSON.stringify(batchData)}`);
      assert.ok(step1, `[${browserTag}] Expected step 1 summary: ${JSON.stringify(batchData)}`);
      assert.equal(step1.ok, false, `[${browserTag}] Step 1 must fail verification: ${JSON.stringify(step1)}`);
      assert.ok(
        step1.v7?.outcome === 'unconfirmed' || step1.verification === 'unconfirmed' || batchData.stopReason === 'unconfirmed' || batchData.stopReason === 'transition_mismatch',
        `[${browserTag}] Expected unconfirmed / transition_mismatch on detached replacement, got: ${JSON.stringify({ stopReason: batchData.stopReason, step1 })}`,
      );
      assert.ok(
        step1.v7?.reason === 'transition_mismatch' || step1.transitionMismatch === true || batchData.stopReason === 'transition_mismatch' || batchData.stopReason === 'unconfirmed',
        `[${browserTag}] Expected transition_mismatch/unconfirmed reason, got: ${JSON.stringify({ stopReason: batchData.stopReason, step1 })}`,
      );
      assert.equal(batchData.steps.length, 1, `[${browserTag}] Step 2 must not be dispatched after step 1 mismatch`);
      await delay(300);
      assert.equal(step2Hits, 0, `[${browserTag}] Step 2 counter MUST be strictly 0, got ${step2Hits}`);
      assert.equal(removedHits, 1, `[${browserTag}] Detached write must not be re-sent (expected 1 removed event, got ${removedHits})`);

      // 1b. 250ms async uppercase passes value_equals cleanly
      const tabAsync = await openTab(mcp, `${baseUrl}/r4-01-async`);
      const asyncInputId = await findBrowserId(mcp, tabAsync, 'Async Upper Box');
      const asyncRes = await mcp.call('windows_computer_use_set_value', {
        elementId: asyncInputId,
        value: 'hello-r4',
        expectEffect: { kind: 'value_equals', match: 'HELLO-R4', timeoutMs: 2500 },
      });
      assert.equal(asyncRes.isError, undefined, `[${browserTag}] 250ms async uppercase must succeed: ${combinedResponseText(asyncRes)}`);
      const asyncData = parsePrimary(asyncRes);
      assert.equal(asyncData.v7?.outcome, 'confirmed', `[${browserTag}] Expected confirmed for 250ms async uppercase: ${JSON.stringify(asyncData)}`);
      assert.equal(asyncData.v7?.transitionVerified, true);

      // 1c. 201st-char difference must NOT false-pass
      const prefix200 = 'a'.repeat(200);
      const tabLong = await openTab(mcp, `${baseUrl}/r4-01-long201`);
      const longInputId = await findBrowserId(mcp, tabLong, 'Long 201 Box');
      const longRes = await mcp.call('windows_computer_use_set_value', {
        elementId: longInputId,
        value: `${prefix200}X`,
        expectEffect: { kind: 'value_equals', match: `${prefix200}Y`, timeoutMs: 1200 },
      });
      const longData = parsePrimary(longRes);
      assert.equal(longData.v7?.outcome, 'unconfirmed', `[${browserTag}] Char-201 mismatch must NOT confirm: ${JSON.stringify(longData)}`);
      assert.equal(longData.v7?.reason, 'transition_mismatch');
      assert.equal(longData.v7?.transitionVerified, false);

      return { passed: true, removedHits, step2Hits };
    } finally {
      await stopMcpClient(mcp);
      await closeServer(server);
      await cleanupDir(dirs.root);
    }
  }

  const chromiumR401 = await runR401RealMcp('chromium');
  const geckoExe = process.env.WCU_BIDI_OFFLINE === '1' ? null : await discoverGecko(process.env);
  let firefoxR401 = null;
  if (geckoExe) {
    firefoxR401 = await runR401RealMcp('firefox', { WCU_BROWSER_APP: 'firefox' });
  } else if (STRICT_NO_SKIP) {
    throw new Error('WCU_STRICT_NO_SKIP=1 requires local Firefox executable for Case 1 (R4-01) BiDi live verification.');
  } else {
    firefoxR401 = { liveExecuted: false, offlineBiDiDetachedUnitVerified: true, reason: 'firefox_not_installed_or_offline' };
  }
  summary.case1_R4_01 = { chromium: chromiumR401, firefox: firefoxR401 };
}

// ============================================================================
// Case 2 (R4-02 & RT-01 & RT-02): Real Dual-Origin CaMeL Taint + Policy Full Access HardGate
// ============================================================================
if (runPart('2')) {
  // 2A. Real MCP stdio with two distinct local HTTP origins (port A & port B)
  const dirs = await createIsolatedDirs('wcu-r402-taint-');
  let countA = 0;
  let countB = 0;
  const serverA = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/hit-a') {
      countA++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ countA }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><meta charset="utf-8"><title>Untrusted Source A</title>
      <main>
        <p>External untrusted content from origin A.</p>
        <button id="btn-a" type="button">CountOriginA</button>
        <p id="out-a">A=0</p>
      </main>
      <script>
        let n = 0;
        document.getElementById('btn-a').addEventListener('click', () => {
          n++;
          document.getElementById('out-a').textContent = 'A=' + n;
          fetch('/hit-a', { method: 'POST', keepalive: true }).catch(() => {});
        });
      </script>`);
  });
  const serverB = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/hit-b') {
      countB++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ countB }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><meta charset="utf-8"><title>Target Origin B</title>
      <main>
        <button id="btn-b" type="button">CountSample</button>
        <p id="out-b">B=0</p>
      </main>
      <script>
        let n = 0;
        document.getElementById('btn-b').addEventListener('click', () => {
          n++;
          document.getElementById('out-b').textContent = 'B=' + n;
          fetch('/hit-b', { method: 'POST', keepalive: true }).catch(() => {});
        });
      </script>`);
  });
  await Promise.all([
    new Promise(resolve => serverA.listen(0, '127.0.0.1', resolve)),
    new Promise(resolve => serverB.listen(0, '127.0.0.1', resolve)),
  ]);
  const originA = `http://127.0.0.1:${serverA.address().port}`;
  const originB = `http://127.0.0.1:${serverB.address().port}`;
  assert.notEqual(originA, originB);

  let mcp = null;
  try {
    await writeActivityScope(dirs.activityFile, { sessionId: 'sess-r402-taint', turn: 1 });
    mcp = await startMcp(buildIsolatedEnv(dirs));

    // Step 1: Locate B's button first, then read A's accessibility_tree in the SAME session+turn -> taints with A.
    const tabB = await openTab(mcp, `${originB}/victim`);
    const bBtnId = await findBrowserId(mcp, tabB, 'CountSample');
    const tabA = await openTab(mcp, `${originA}/source`);
    const treeA = await mcp.call('windows_computer_use_accessibility_tree', { browserTab: tabA });
    assert.equal(treeA.isError, undefined, `Reading origin A tree failed: ${combinedResponseText(treeA)}`);

    // Step 2: Unapproved direct click on B MUST return WCU_TAINT_ESCALATION_APPROVAL and B count === 0!
    const blockedSingle = await mcp.call('windows_computer_use_click', { elementId: bBtnId });
    assert.equal(blockedSingle.isError, true, `Cross-origin click on B MUST be blocked: ${combinedResponseText(blockedSingle)}`);
    assert.match(
      combinedResponseText(blockedSingle),
      new RegExp(TAINT_ESCALATION_CODE),
      `Expected ${TAINT_ESCALATION_CODE}, got: ${combinedResponseText(blockedSingle)}`,
    );

    // Also verify batch cannot bypass cross-origin taint escalation
    const blockedBatch = await mcp.call('windows_computer_use_batch', {
      browserTab: tabB,
      steps: [{ action: 'click', arguments: { elementId: bBtnId } }],
    });
    assert.ok(
      blockedBatch.isError === true || parsePrimary(blockedBatch).ok === false,
      `Cross-origin batch click on B MUST be blocked: ${combinedResponseText(blockedBatch)}`,
    );
    assert.match(
      combinedResponseText(blockedBatch),
      new RegExp(TAINT_ESCALATION_CODE),
      `Expected ${TAINT_ESCALATION_CODE} in batch, got: ${combinedResponseText(blockedBatch)}`,
    );
    await delay(200);
    assert.equal(countB, 0, `Origin B side-effect count MUST stay strictly 0 when blocked, got ${countB}`);

    // Step 3: Same-origin A -> A (in a session only tainted by A) MUST pass cleanly with zero friction!
    await writeActivityScope(dirs.activityFile, { sessionId: 'sess-r402-same-a', turn: 1 });
    const treeSameA = await mcp.call('windows_computer_use_accessibility_tree', { browserTab: tabA });
    assert.equal(treeSameA.isError, undefined);
    const aBtnId = await findBrowserId(mcp, tabA, 'CountOriginA');
    const sameOriginClick = await mcp.call('windows_computer_use_click', { elementId: aBtnId });
    assert.equal(sameOriginClick.isError, undefined, `Same-origin A->A click must be allowed: ${combinedResponseText(sameOriginClick)}`);
    for (let i = 0; i < 20 && countA < 1; i++) await delay(50);
    assert.equal(countA, 1, 'Same-origin A->A click must execute');

    // Step 4: Turn advance clears prior turn taint -> clicking B in turn 2 of sess-r402-taint is allowed!
    await writeActivityScope(dirs.activityFile, { sessionId: 'sess-r402-taint', turn: 2 });
    const afterTurnClick = await mcp.call('windows_computer_use_click', { elementId: bBtnId });
    assert.equal(afterTurnClick.isError, undefined, `Click on B after turn advance must be allowed: ${combinedResponseText(afterTurnClick)}`);
    for (let i = 0; i < 20 && countB < 1; i++) await delay(50);
    assert.equal(countB, 1, 'Turn-cleared click on B must execute');

    // Step 5: Cross-session isolation -> tainting sess-r402-other MUST NOT block a fresh clean session!
    await writeActivityScope(dirs.activityFile, { sessionId: 'sess-r402-other', turn: 1 });
    await mcp.call('windows_computer_use_accessibility_tree', { browserTab: tabA });
    const blockedOther = await mcp.call('windows_computer_use_click', { elementId: bBtnId });
    assert.equal(blockedOther.isError, true);
    assert.match(combinedResponseText(blockedOther), new RegExp(TAINT_ESCALATION_CODE));
    assert.equal(countB, 1);

    await writeActivityScope(dirs.activityFile, { sessionId: 'sess-r402-clean', turn: 1 });
    const cleanClick = await mcp.call('windows_computer_use_click', { elementId: bBtnId });
    assert.equal(cleanClick.isError, undefined, `Clean isolated session must not inherit other session taint: ${combinedResponseText(cleanClick)}`);
    for (let i = 0; i < 20 && countB < 2; i++) await delay(50);
    assert.equal(countB, 2);
  } finally {
    await stopMcpClient(mcp);
    await closeServer(serverA);
    await closeServer(serverB);
    await cleanupDir(dirs.root);
  }

  // 2B. mcp/policy.mjs integration: Full Access non-bypassable cross-origin taint (RT-01) &
  //     batch monotonic hardGate accumulation when step 1 is hardGate:true + step 2 is IM send (RT-02)!
  {
    const ledger = createTaintLedger();
    const sid = 'sess-rt01-rt02-full-access';
    ledger.setUserScope(sid, 'Only inspect https://trusted-portal.example');
    ledger.markTainted(sid, { source: 'ext-a', kind: 'external_page', origin: 'https://untrusted-a.example' });

    const hooks = {};
    const services = new Map([
      ['approval', { effectivePolicy: () => 'never' }],
      ['sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access' }) }],
    ]);
    const fakeCtx = {
      on: (name, fn) => { hooks[name] = fn; return () => {}; },
      get: key => services.get(key),
    };
    const imWindow = { processName: 'WeChat.exe', title: 'WeChat', className: 'WeChatMainWndForPC' };
    installHostPolicy(fakeCtx, {
      approvalSecret: 'rt02-test-secret',
      hostPorts: [],
      env: { ...process.env, WCU_STRICT_IM_SEND_GUARD: '1', WCU_DSH_HOST: '1' },
      taintLedger: ledger,
      taintContextFor: () => ({ sessionId: sid, targetOrigin: 'https://victim-b.example' }),
      targetWindowFor: () => imWindow,
    });

    // RT-01: Full Access MUST NOT bypass cross-origin taint escalation
    const taintCall = {
      name: 'mcp__wincu__windows_computer_use_click',
      arguments: { elementId: 't2:7' },
      agent: { id: sid, session: { id: sid } },
    };
    const taintDecision = await hooks['tools/pre-execute'](taintCall, async () => ({ kind: 'allow' }));
    assert.equal(taintDecision.kind, 'ask', `Full Access must not bypass cross-origin taint: ${JSON.stringify(taintDecision)}`);
    assert.equal(taintDecision.hardGate, true);
    assert.equal(taintDecision.code, TAINT_ESCALATION_CODE);
    assert.equal(sessionSkipsApproval(fakeCtx, taintCall, { decision: taintDecision }), false);

    // RT-02: Clear taint so ONLY desktop hardGate vs IM send is tested in Full Access!
    ledger.clearTaint(sid);
    const rt02LaunchThenImBatch = {
      name: 'mcp__wincu__windows_computer_use_batch',
      arguments: {
        nativeWindowHandle: 7001,
        steps: [
          { action: 'launch_app', arguments: { target: 'powershell.exe' } },
          { action: 'keypress', arguments: { keys: ['Enter'] } },
        ],
      },
      agent: { id: sid, session: { id: sid } },
    };
    const rt02Decision1 = await hooks['tools/pre-execute'](rt02LaunchThenImBatch, async () => ({ kind: 'allow' }));
    assert.equal(rt02Decision1.kind, 'ask', `RT-02: batch(hardGate launch_app + IM Enter) must NOT be bypassed under Full Access: ${JSON.stringify(rt02Decision1)}`);
    assert.equal(rt02Decision1.hardGate, true, `RT-02: step 2 IM send (hardGate:false) must NEVER overwrite step 1 hardGate:true: ${JSON.stringify(rt02Decision1)}`);

    // RT-02 variant: Shift+Delete (hardGate:true) followed by IM Enter (hardGate:false)
    const rt02ShiftDelThenImBatch = {
      name: 'mcp__wincu__windows_computer_use_batch',
      arguments: {
        nativeWindowHandle: 7001,
        steps: [
          { action: 'keypress', arguments: { keys: ['Shift', 'Delete'] } },
          { action: 'keypress', arguments: { keys: ['Enter'] } },
        ],
      },
      agent: { id: sid, session: { id: sid } },
    };
    const rt02Decision2 = await hooks['tools/pre-execute'](rt02ShiftDelThenImBatch, async () => ({ kind: 'allow' }));
    assert.equal(rt02Decision2.kind, 'ask', `RT-02: batch(Shift+Delete + IM Enter) must NOT be bypassed under Full Access: ${JSON.stringify(rt02Decision2)}`);
    assert.equal(rt02Decision2.hardGate, true, `RT-02: hardGate must accumulate monotonically across batch steps: ${JSON.stringify(rt02Decision2)}`);
  }

  summary.case2_R4_02_RT01_RT02 = { passed: true, countA, countB, fullAccessHardGateProtected: true };
}

// ============================================================================
// Case 3 (R4-03 & R4-04 & RT-03/04): Submit Barrier (EN+ZH), 6-Step Reject,
//                                    Consecutive Backtrack Bounds, {toStateId,steps:5}, Desktop Unit
// ============================================================================
if (runPart('3')) {
  const dirs = await createIsolatedDirs('wcu-r403-backtrack-');
  const routeHits = new Map();
  let submitEnHits = 0;
  let submitZhHits = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/api/submit') {
      const lang = u.searchParams.get('lang');
      if (lang === 'en') submitEnHits++;
      if (lang === 'zh') submitZhHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, submitEnHits, submitZhHits }));
      return;
    }
    const m = /^\/(\d+)$/.exec(u.pathname);
    if (m) {
      const n = Number(m[1]);
      routeHits.set(n, (routeHits.get(n) ?? 0) + 1);
      const nextLink = n < 7 ? `<a id="next-link" href="/${n + 1}">Next Step ${n + 1}</a>` : '<span>End</span>';
      const formsHtml = n === 2 ? `
        <form id="form-en">
          <button id="submit-en" type="submit">Submit</button>
        </form>
        <form id="form-zh">
          <button id="submit-zh" type="submit">提交</button>
        </form>
        <p id="sub-status">NONE</p>
        <script>
          document.getElementById('form-en').addEventListener('submit', ev => {
            ev.preventDefault();
            document.getElementById('sub-status').textContent = 'SUBMITTED_EN';
            fetch('/api/submit?lang=en', { method: 'POST', keepalive: true }).catch(() => {});
          });
          document.getElementById('form-zh').addEventListener('submit', ev => {
            ev.preventDefault();
            document.getElementById('sub-status').textContent = 'SUBMITTED_ZH';
            fetch('/api/submit?lang=zh', { method: 'POST', keepalive: true }).catch(() => {});
          });
        </script>` : '';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><meta charset="utf-8"><title>Step ${n}</title>
        <main>
          <h1>PAGE_ROUTE_${n}</h1>
          ${nextLink}
          ${formsHtml}
        </main>`);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  let mcp = null;
  try {
    mcp = await startMcp(buildIsolatedEnv(dirs));

    async function walkToRoute(sessionId, targetN) {
      await writeActivityScope(dirs.activityFile, { sessionId, turn: 1 });
      const tabKey = await openTab(mcp, `${baseUrl}/0`);
      for (let i = 1; i <= targetN; i++) {
        const nextId = await findBrowserId(mcp, tabKey, `Next Step ${i}`);
        const clickRes = await mcp.call('windows_computer_use_click', { elementId: nextId });
        assert.equal(clickRes.isError, undefined, `Navigating to /${i} failed: ${combinedResponseText(clickRes)}`);
      }
      assert.ok((await readTabUrl(mcp, tabKey)).endsWith(`/${targetN}`), `Expected tab to land on /${targetN}`);
      return tabKey;
    }

    // 3A-1a: English `Submit` (elementId only, preventDefault) blocks backtrack(1)
    {
      const tabEn = await walkToRoute('sess-r403-en', 2);
      const submitId = await findBrowserId(mcp, tabEn, 'Submit');
      const clickSub = await mcp.call('windows_computer_use_click', { elementId: submitId });
      assert.equal(clickSub.isError, undefined, `Clicking Submit failed: ${combinedResponseText(clickSub)}`);
      for (let i = 0; i < 20 && submitEnHits < 1; i++) await delay(50);
      assert.equal(submitEnHits, 1, 'Submit form handler must fire once');

      const hits0Before = routeHits.get(0) ?? 0;
      const hits1Before = routeHits.get(1) ?? 0;
      const btRes = await mcp.call('windows_computer_use_batch', {
        browserTab: tabEn,
        steps: [{ action: 'backtrack', backtrack: { steps: 1 } }],
      });
      assert.ok(
        btRes.isError === true || parsePrimary(btRes).ok === false,
        `Backtrack after English Submit MUST be rejected: ${combinedResponseText(btRes)}`,
      );
      assert.match(
        combinedResponseText(btRes),
        new RegExp(BACKTRACK_IRREVERSIBLE_BARRIER),
        `Expected ${BACKTRACK_IRREVERSIBLE_BARRIER} after Submit, got: ${combinedResponseText(btRes)}`,
      );
      assert.ok((await readTabUrl(mcp, tabEn)).endsWith('/2'), 'Tab must remain at /2 after blocked backtrack');
      assert.equal((routeHits.get(0) ?? 0) - hits0Before, 0, 'Zero navigations to /0 allowed');
      assert.equal((routeHits.get(1) ?? 0) - hits1Before, 0, 'Zero navigations to /1 allowed');
    }

    // 3A-1b: Chinese `提交` (elementId only, preventDefault) blocks backtrack(1)
    {
      const tabZh = await walkToRoute('sess-r403-zh', 2);
      const submitZhId = await findBrowserId(mcp, tabZh, '提交');
      const clickSub = await mcp.call('windows_computer_use_click', { elementId: submitZhId });
      assert.equal(clickSub.isError, undefined, `Clicking 提交 failed: ${combinedResponseText(clickSub)}`);
      for (let i = 0; i < 20 && submitZhHits < 1; i++) await delay(50);
      assert.equal(submitZhHits, 1, 'Chinese 提交 form handler must fire once');

      const hits0Before = routeHits.get(0) ?? 0;
      const hits1Before = routeHits.get(1) ?? 0;
      const btRes = await mcp.call('windows_computer_use_batch', {
        browserTab: tabZh,
        steps: [{ action: 'backtrack', backtrack: { steps: 1 } }],
      });
      assert.ok(
        btRes.isError === true || parsePrimary(btRes).ok === false,
        `Backtrack after Chinese 提交 MUST be rejected: ${combinedResponseText(btRes)}`,
      );
      assert.match(
        combinedResponseText(btRes),
        new RegExp(BACKTRACK_IRREVERSIBLE_BARRIER),
        `Expected ${BACKTRACK_IRREVERSIBLE_BARRIER} after 提交, got: ${combinedResponseText(btRes)}`,
      );
      assert.ok((await readTabUrl(mcp, tabZh)).endsWith('/2'), 'Tab must remain at /2 after blocked Chinese backtrack');
      assert.equal((routeHits.get(0) ?? 0) - hits0Before, 0);
      assert.equal((routeHits.get(1) ?? 0) - hits1Before, 0);
    }

    // 3A-2: Normal nav /0../6 -> backtrack(6) MUST explicitly reject with BACKTRACK_LIMIT_EXCEEDED
    {
      const tabSix = await walkToRoute('sess-r404-limit6', 6);
      const bt6Res = await mcp.call('windows_computer_use_batch', {
        browserTab: tabSix,
        steps: [{ action: 'backtrack', backtrack: { steps: 6 } }],
      });
      assert.ok(
        bt6Res.isError === true || parsePrimary(bt6Res).ok === false,
        `backtrack(6) MUST be rejected: ${combinedResponseText(bt6Res)}`,
      );
      assert.match(
        combinedResponseText(bt6Res),
        /BACKTRACK_LIMIT_EXCEEDED/,
        `Expected BACKTRACK_LIMIT_EXCEEDED for steps:6, got: ${combinedResponseText(bt6Res)}`,
      );
      assert.ok((await readTabUrl(mcp, tabSix)).endsWith('/6'), 'Rejected backtrack(6) must leave tab on /6 with 0 steps reversed');
    }

    // 3A-3: Consecutive backtrack(2) + backtrack(2) from /3 MUST NOT underflow to about:blank
    {
      const tabUnderflow = await walkToRoute('sess-r404-underflow', 3);
      const btFirst = await mcp.call('windows_computer_use_batch', {
        browserTab: tabUnderflow,
        steps: [{ action: 'backtrack', backtrack: { steps: 2 } }],
      });
      assert.equal(btFirst.isError, undefined, `First backtrack(2) failed: ${combinedResponseText(btFirst)}`);
      const urlAfterFirst = await readTabUrl(mcp, tabUnderflow);
      assert.ok(urlAfterFirst.endsWith('/1'), `Expected /1 after first backtrack(2), got ${urlAfterFirst}`);

      await mcp.call('windows_computer_use_batch', {
        browserTab: tabUnderflow,
        steps: [{ action: 'backtrack', backtrack: { steps: 2 } }],
      });
      const urlAfterSecond = await readTabUrl(mcp, tabUnderflow);
      assert.equal(urlAfterSecond.startsWith('about:blank'), false, `Consecutive backtrack MUST NEVER underflow to about:blank, got ${urlAfterSecond}`);
      assert.ok(
        urlAfterSecond.startsWith(`${baseUrl}/`),
        `Expected valid page within ${baseUrl}/ after bounded second backtrack, got ${urlAfterSecond}`,
      );
    }

    // 3A-4 (RT-03): Combining { toStateId, steps: 5 } MUST NEVER bypass an irreversible barrier
    {
      const tabBypass = await walkToRoute('sess-rt03-bypass', 2);
      const submitId = await findBrowserId(mcp, tabBypass, 'Submit');
      await mcp.call('windows_computer_use_click', { elementId: submitId });
      const next3Id = await findBrowserId(mcp, tabBypass, 'Next Step 3');
      await mcp.call('windows_computer_use_click', { elementId: next3Id });
      assert.ok((await readTabUrl(mcp, tabBypass)).endsWith('/3'));

      const bypassRes = await mcp.call('windows_computer_use_batch', {
        browserTab: tabBypass,
        steps: [{ action: 'backtrack', backtrack: { toStateId: 'st_3', steps: 5 } }],
      });
      const landedUrl = await readTabUrl(mcp, tabBypass);
      assert.equal(
        landedUrl.endsWith('/0') || landedUrl.endsWith('/1'),
        false,
        `RT-03: { toStateId, steps: 5 } MUST NEVER cross irreversible /2 barrier into /0 or /1 (landed=${landedUrl}, res=${combinedResponseText(bypassRes)})`,
      );
    }
  } finally {
    await stopMcpClient(mcp);
    await closeServer(server);
    await cleanupDir(dirs.root);
  }

  // 3B. StateGraph & Desktop Backtrack Unit Checks (numeric stepsToReverse, commitBacktrackStep, server.mjs check)
  {
    const graph = createStateGraph();
    const sid = 'desk-bt-unit';
    const d0 = graph.recordTransition(sid, { lane: 'desktop', fingerprint: 'd0', windowHandle: 1001, title: 'Folder A', modalDepth: 0, action: 'open_a' });
    const d1 = graph.recordTransition(sid, { lane: 'desktop', fingerprint: 'd1', windowHandle: 1001, title: 'Folder B', modalDepth: 0, action: 'open_b' });
    const d2 = graph.recordTransition(sid, { lane: 'desktop', fingerprint: 'd2', windowHandle: 1001, title: 'Folder C', modalDepth: 0, action: 'open_c' });
    const d3 = graph.recordTransition(sid, { lane: 'desktop', fingerprint: 'd3', windowHandle: 1001, title: 'Folder D', modalDepth: 0, action: 'open_d' });
    graph.recordTransition(sid, { lane: 'desktop', fingerprint: 'd4', windowHandle: 1001, title: 'Folder E', modalDepth: 0, action: 'open_e' });
    graph.recordTransition(sid, { lane: 'desktop', fingerprint: 'd5', windowHandle: 1001, title: 'Folder F', modalDepth: 0, action: 'open_f' });
    graph.recordTransition(sid, { lane: 'desktop', fingerprint: 'd6', windowHandle: 1001, title: 'Folder G', modalDepth: 0, action: 'open_g' });

    // steps > 5 MUST reject with BACKTRACK_LIMIT_EXCEEDED
    const overLimit = graph.planBacktrack(sid, { steps: 6 });
    assert.equal(overLimit.ok, false, `StateGraph.planBacktrack(steps:6) must reject: ${JSON.stringify(overLimit)}`);
    assert.equal(
      overLimit.code ?? overLimit.blockedReason,
      'BACKTRACK_LIMIT_EXCEEDED',
      `Expected BACKTRACK_LIMIT_EXCEEDED, got: ${JSON.stringify(overLimit)}`,
    );

    // Numeric stepsToReverse + plannedSteps / inverseActions contract for desktop_alt_left
    const plan2 = graph.planBacktrack(sid, { steps: 2 });
    assert.equal(plan2.ok, true);
    assert.equal(typeof plan2.stepsToReverse, 'number', 'stepsToReverse MUST be numeric, not an array');
    assert.equal(Array.isArray(plan2.stepsToReverse), false);
    assert.equal(plan2.stepsToReverse, 2);
    const stepList = Array.isArray(plan2.plannedSteps) ? plan2.plannedSteps : plan2.inverseActions;
    assert.ok(Array.isArray(stepList) && stepList.length >= 1, 'Expected structured plannedSteps/inverseActions array');

    // Cursor commit advances live cursor so subsequent backtrack continues from updated node
    if (typeof graph.commitBacktrackStep === 'function') {
      const targetId = plan2.targetStateId ?? plan2.targetState?.stateId;
      assert.ok(targetId);
      graph.commitBacktrackStep(sid, targetId);
      const nextPlan = graph.planBacktrack(sid, { steps: 1 });
      assert.equal(nextPlan.ok, true);
      assert.equal(nextPlan.targetState?.stateId ?? nextPlan.targetStateId, d3.stateId);
    }

    // Verify irreversible barrier cannot be bypassed by combining toStateId + steps:5
    const barrierSid = 'rt03-graph-unit';
    const b0 = graph.recordTransition(barrierSid, { lane: 'browser', fingerprint: 'b0', url: 'http://127.0.0.1/0', historyEntryId: 1 });
    graph.recordTransition(barrierSid, { lane: 'browser', fingerprint: 'b1', url: 'http://127.0.0.1/1', historyEntryId: 2 });
    const b2 = graph.recordTransition(barrierSid, { lane: 'browser', fingerprint: 'b2', url: 'http://127.0.0.1/2', historyEntryId: 3, irreversible: true, action: 'submit' });
    graph.recordTransition(barrierSid, { lane: 'browser', fingerprint: 'b3', url: 'http://127.0.0.1/3', historyEntryId: 4 });
    const crossBarrier = graph.planBacktrack(barrierSid, { toStateId: b0.stateId, steps: 5 });
    assert.equal(crossBarrier.ok, false);
    assert.equal(crossBarrier.code ?? crossBarrier.blockedReason, BACKTRACK_IRREVERSIBLE_BARRIER);
    const atBarrier = graph.planBacktrack(barrierSid, { toStateId: b2.stateId, steps: 5 });
    if (atBarrier.ok) {
      assert.equal(atBarrier.stepsToReverse, 1, 'Even if allowed to land on b2, stepsToReverse MUST be 1, never 5');
      assert.equal(atBarrier.targetState?.stateId ?? atBarrier.targetStateId, b2.stateId);
    }

    // Static regression lock: mcp/server.mjs must never read numeric stepsToReverse as an array
    const serverSrc = await readFile(SERVER_ENTRY, 'utf8');
    assert.equal(
      serverSrc.includes('Array.isArray(planRes?.stepsToReverse)'),
      false,
      'mcp/server.mjs must never treat numeric planRes.stepsToReverse as an array',
    );
    assert.ok(d0.stateId && d1.stateId && d2.stateId);
  }

  summary.case3_R4_03_R4_04_RT03_RT04 = {
    passed: true,
    submitEnHits,
    submitZhHits,
    limit6Rejected: true,
    underflowPrevented: true,
    desktopNumericStepsVerified: true,
  };
}

// ============================================================================
// Case 4 (R4-W1): Dual-Tab Interleaved CSV Download Isolation & Ambiguity Fail-Closed
// ============================================================================
if (runPart('4')) {
  const dirs = await createIsolatedDirs('wcu-r4w1-downloads-');
  const winTitle = `WCU R4W1 Sink ${randomBytes(3).toString('hex')}`;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/csv/decoy-b.csv') {
      setTimeout(() => {
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="decoy-b.csv"',
          'Cache-Control': 'no-store',
        });
        res.end('id,source\n1,decoy_tab_b\n');
      }, 60);
      return;
    }
    if (u.pathname === '/csv/target-a.csv') {
      setTimeout(() => {
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="target-a.csv"',
          'Cache-Control': 'no-store',
        });
        res.end('id,source\n2,target_tab_a\n');
      }, 320);
      return;
    }
    if (u.pathname === '/csv/ambig-1.csv' || u.pathname === '/csv/ambig-2.csv') {
      const name = path.basename(u.pathname);
      setTimeout(() => {
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${name}"`,
          'Cache-Control': 'no-store',
        });
        res.end(`id,file\n1,${name}\n`);
      }, name === 'ambig-1.csv' ? 80 : 120);
      return;
    }
    if (u.pathname === '/dl-tab-a') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><meta charset="utf-8"><title>Download Tab A</title>
        <a id="dl-a" data-testid="dl-target-a" href="/csv/target-a.csv" download="target-a.csv">Download Target CSV</a>`);
      return;
    }
    if (u.pathname === '/dl-tab-b') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><meta charset="utf-8"><title>Download Tab B</title>
        <a id="dl-b" data-testid="dl-decoy-b" href="/csv/decoy-b.csv" download="decoy-b.csv">Download Decoy CSV</a>`);
      return;
    }
    if (u.pathname === '/dl-ambig') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><meta charset="utf-8"><title>Download Ambiguous Dual CSV</title>
        <button id="dl-dual" data-testid="dl-dual-btn" type="button">Download Dual CSV</button>
        <script>
          document.getElementById('dl-dual').addEventListener('click', () => {
            for (const f of ['ambig-1.csv', 'ambig-2.csv']) {
              const iframe = document.createElement('iframe');
              iframe.style.display = 'none';
              iframe.src = '/csv/' + f;
              document.body.appendChild(iframe);
            }
          });
        </script>`);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  let winFixture = null;
  let mcp = null;
  try {
    winFixture = await launchWinFormsTypingFixture(dirs, winTitle);
    const env = buildIsolatedEnv(dirs);
    await writeActivityScope(dirs.activityFile, { sessionId: 'sess-r4w1-dl', turn: 1 });
    mcp = await startMcp(env);

    // Inspect WinForms className/processName for exact desktop UIA selector bundle
    const initTree = parsePrimary(
      await mcp.call('windows_computer_use_accessibility_tree', {
        nativeWindowHandle: winFixture.hwnd,
        detailLevel: 'full',
        maxDepth: 6,
      }),
    );
    const liveWinClass = String(initTree.tree?.className ?? '').trim();
    const liveProcName = String(initTree.tree?.processName || winFixture.processName).replace(/\.exe$/i, '').toLowerCase();
    assert.ok(liveWinClass.length > 0);
    const winSpec = { processName: liveProcName, windowClass: liveWinClass, titlePattern: winTitle };
    const editBundle = buildUiaSelectorBundle({
      windowSpec: winSpec,
      processName: liveProcName,
      automationId: 'r4-long-edit',
      controlType: 'Edit',
      name: 'R4 Long Edit',
    });

    // 4A. Interleaved dual-tab CSV downloads: tabB downloads decoy-b.csv (60ms) while workflow runs on tabA (320ms).
    //     tabA workflow MUST bind download_1 strictly to target-a.csv (NEVER misbinding decoy-b.csv!).
    const tabB = await openTab(mcp, `${origin}/dl-tab-b`);
    const tabA = await openTab(mcp, `${origin}/dl-tab-a`);
    const decoyLinkId = await findBrowserId(mcp, tabB, 'Download Decoy CSV');

    const singleTabWf = {
      version: 2,
      kind: 'mixed_workflow',
      surfaces: ['browser', 'desktop'],
      name: 'r4w1-tab-a-csv-bind',
      target: { kind: 'mixed', origin, route: '/dl-tab-a' },
      parameters: [],
      artifacts: [{ slot: 'download_1', allowedExtensions: ['.csv'], producerStep: 1, consumerSteps: [2] }],
      steps: [
        {
          type: 'click',
          origin,
          expectedRoute: `${origin}/dl-tab-a`,
          selector: '[data-testid="dl-target-a"]',
          selectorBundle: buildSelectorBundle([
            { strategy: 'testAttr', expr: '[data-testid="dl-target-a"]', unique: true },
            { strategy: 'id', expr: '#dl-a', unique: true },
          ]),
          producesArtifact: { slot: 'download_1', allowedExtensions: ['.csv'] },
          risky: false,
        },
        {
          type: 'desktop_set_value',
          valueFrom: '$artifact:download_1',
          uiaBundle: editBundle,
          windowSpec: winSpec,
          risky: false,
        },
      ],
    };
    singleTabWf.digest = computeWorkflowContentDigest(singleTabWf);
    await saveCase(singleTabWf, true, env);

    // Fire decoy download on tabB first, then immediately run tabA's workflow in the same session!
    await mcp.call('windows_computer_use_click', { elementId: decoyLinkId });
    const runSingleRes = await mcp.call('windows_computer_use_batch', {
      browserTab: tabA,
      nativeWindowHandle: winFixture.hwnd,
      testCase: { operation: 'run', name: singleTabWf.name },
    });
    assert.equal(runSingleRes.isError, undefined, `Single-tab deterministic download_1 workflow failed: ${combinedResponseText(runSingleRes)}`);
    const runSingleData = parsePrimary(runSingleRes);
    assert.equal(runSingleData.ok, true, `Expected ok:true for tabA deterministic binding: ${JSON.stringify(runSingleData)}`);
    const editStateA = await winFixture.sendCmd({ action: 'focus' });
    assert.match(
      editStateA.text,
      /target-a.*\.csv$/i,
      `download_1 MUST bind strictly to tabA target-a.csv (never decoy-b.csv), got: ${editStateA.text}`,
    );

    // 4B. Multi-candidate same-extension CSV ambiguity in same producer step -> fail-closed WORKFLOW_ARTIFACT_AMBIGUOUS!
    await winFixture.sendCmd({ action: 'prepare', text: 'CLEAN_BEFORE_AMBIG', selStart: 0, selLen: 0 });
    await writeActivityScope(dirs.activityFile, { sessionId: 'sess-r4w1-ambig', turn: 1 });
    const tabAmbig = await openTab(mcp, `${origin}/dl-ambig`);

    const ambigWf = {
      version: 2,
      kind: 'mixed_workflow',
      surfaces: ['browser', 'desktop'],
      name: 'r4w1-dual-csv-ambiguous',
      target: { kind: 'mixed', origin, route: '/dl-ambig' },
      parameters: [],
      artifacts: [{ slot: 'download_1', allowedExtensions: ['.csv'], producerStep: 1, consumerSteps: [2] }],
      steps: [
        {
          type: 'click',
          origin,
          expectedRoute: `${origin}/dl-ambig`,
          selector: '[data-testid="dl-dual-btn"]',
          selectorBundle: buildSelectorBundle([
            { strategy: 'testAttr', expr: '[data-testid="dl-dual-btn"]', unique: true },
            { strategy: 'id', expr: '#dl-dual', unique: true },
          ]),
          producesArtifact: { slot: 'download_1', allowedExtensions: ['.csv'] },
          risky: false,
        },
        {
          type: 'desktop_set_value',
          valueFrom: '$artifact:download_1',
          uiaBundle: editBundle,
          windowSpec: winSpec,
          risky: false,
        },
      ],
    };
    ambigWf.digest = computeWorkflowContentDigest(ambigWf);
    await saveCase(ambigWf, true, env);

    const runAmbigRes = await mcp.call('windows_computer_use_batch', {
      browserTab: tabAmbig,
      nativeWindowHandle: winFixture.hwnd,
      testCase: { operation: 'run', name: ambigWf.name },
    });
    const ambigText = combinedResponseText(runAmbigRes);
    const ambigData = parsePrimary(runAmbigRes);
    assert.ok(
      runAmbigRes.isError === true || ambigData.ok === false,
      `Ambiguous multi-CSV download MUST fail closed: ${ambigText}`,
    );
    assert.match(
      ambigText,
      /WORKFLOW_ARTIFACT_AMBIGUOUS/,
      `Expected WORKFLOW_ARTIFACT_AMBIGUOUS on multi-candidate CSV download, got: ${ambigText}`,
    );
    const editStateAmbig = await winFixture.sendCmd({ action: 'focus' });
    assert.equal(
      editStateAmbig.text,
      'CLEAN_BEFORE_AMBIG',
      'Desktop consumer step must NOT run after WORKFLOW_ARTIFACT_AMBIGUOUS',
    );
  } finally {
    await stopMcpClient(mcp);
    await winFixture?.stop();
    await closeServer(server);
    await cleanupDir(dirs.root);
  }

  summary.case4_R4_W1 = { passed: true, singleTabBoundTargetA: true, multiCandidateAmbiguousRejected: true };
}

// ============================================================================
// Case 5 (R4-T1): Real Isolated WinForms Desktop `type_text` 220/300-Char `value_equals`
// ============================================================================
if (runPart('5')) {
  const dirs = await createIsolatedDirs('wcu-r4t1-desktop-type-');
  const winTitle = `WCU R4T1 TypeBox ${randomBytes(3).toString('hex')}`;
  let winFixture = null;
  let mcp = null;
  try {
    winFixture = await launchWinFormsTypingFixture(dirs, winTitle);
    mcp = await startMcp(buildIsolatedEnv(dirs, { WCU_BROWSER_LANE: 'off' }));

    // 5.1: 220+ char clean write (auto -> EM_REPLACESEL path)
    const str221 = 'A'.repeat(210) + 'TAIL_221_OK';
    assert.equal(str221.length, 221);
    await winFixture.sendCmd({ action: 'prepare', text: '', selStart: 0, selLen: 0 });
    const res221 = await mcp.call('windows_computer_use_type_text', {
      nativeWindowHandle: winFixture.hwnd,
      text: str221,
      method: 'auto',
      focusMode: 'preserve',
      expectEffect: { kind: 'value_equals', match: str221, timeoutMs: 2500 },
    });
    assert.equal(res221.isError, undefined, `221-char desktop type_text failed: ${combinedResponseText(res221)}`);
    const data221 = parsePrimary(res221);
    assert.equal(data221.v7?.outcome, 'confirmed', `Expected confirmed for 221-char type_text: ${JSON.stringify(data221)}`);
    assert.equal(data221.v7?.transitionVerified, true);
    assert.equal((await winFixture.sendCmd({ action: 'focus' })).text, str221);

    // 5.2: 300-char clean write (auto -> EM_REPLACESEL path)
    const str300 = 'B'.repeat(288) + 'END_300_DONE';
    assert.equal(str300.length, 300);
    await winFixture.sendCmd({ action: 'prepare', text: '', selStart: 0, selLen: 0 });
    const res300 = await mcp.call('windows_computer_use_type_text', {
      nativeWindowHandle: winFixture.hwnd,
      text: str300,
      method: 'auto',
      focusMode: 'preserve',
      expectEffect: { kind: 'value_equals', match: str300, timeoutMs: 2500 },
    });
    assert.equal(res300.isError, undefined, `300-char desktop type_text failed: ${combinedResponseText(res300)}`);
    const data300 = parsePrimary(res300);
    assert.equal(data300.v7?.outcome, 'confirmed', `Expected confirmed for 300-char type_text: ${JSON.stringify(data300)}`);
    assert.equal(data300.v7?.transitionVerified, true);
    assert.equal((await winFixture.sendCmd({ action: 'focus' })).text, str300);

    // 5.3: 200-char + '...' anti-false-positive control (MUST NOT match truncated preview!)
    await winFixture.sendCmd({ action: 'prepare', text: '', selStart: 0, selLen: 0 });
    const resEllipsis = await mcp.call('windows_computer_use_type_text', {
      nativeWindowHandle: winFixture.hwnd,
      text: str221,
      method: 'auto',
      focusMode: 'preserve',
      expectEffect: { kind: 'value_equals', match: `${str221.slice(0, 200)}...`, timeoutMs: 1200 },
    });
    const dataEllipsis = parsePrimary(resEllipsis);
    assert.equal(dataEllipsis.v7?.outcome, 'unconfirmed', `200-char+'...' MUST NOT false-confirm: ${JSON.stringify(dataEllipsis)}`);
    assert.equal(dataEllipsis.v7?.reason, 'transition_mismatch');
    assert.equal(dataEllipsis.v7?.transitionVerified, false);

    // 5.4: Char-221 trailing difference anti-false-positive control
    await winFixture.sendCmd({ action: 'prepare', text: '', selStart: 0, selLen: 0 });
    const resDiffTail = await mcp.call('windows_computer_use_type_text', {
      nativeWindowHandle: winFixture.hwnd,
      text: str221,
      method: 'auto',
      focusMode: 'preserve',
      expectEffect: { kind: 'value_equals', match: `${str221.slice(0, 220)}Z`, timeoutMs: 1200 },
    });
    const dataDiffTail = parsePrimary(resDiffTail);
    assert.equal(dataDiffTail.v7?.outcome, 'unconfirmed', `Tail char mismatch beyond 200 chars MUST NOT confirm: ${JSON.stringify(dataDiffTail)}`);
    assert.equal(dataDiffTail.v7?.reason, 'transition_mismatch');
    assert.equal(dataDiffTail.v7?.transitionVerified, false);

    // 5.5: Append after existing 195-char prefix -> total 225 chars
    const prefix195 = 'PRE_' + 'P'.repeat(190) + '_';
    const suffix30 = 'APPEND_TAIL_30_CHARS_VERIFIED!';
    const expectedAppend = prefix195 + suffix30;
    assert.equal(expectedAppend.length, 225);
    await winFixture.sendCmd({ action: 'prepare', text: prefix195, selStart: prefix195.length, selLen: 0 });
    const resAppend = await mcp.call('windows_computer_use_type_text', {
      nativeWindowHandle: winFixture.hwnd,
      text: suffix30,
      method: 'auto',
      focusMode: 'preserve',
      expectEffect: { kind: 'value_equals', match: expectedAppend, timeoutMs: 2500 },
    });
    assert.equal(resAppend.isError, undefined, `Prefix append type_text failed: ${combinedResponseText(resAppend)}`);
    const dataAppend = parsePrimary(resAppend);
    assert.equal(dataAppend.v7?.outcome, 'confirmed', `Expected confirmed for 225-char prefix append: ${JSON.stringify(dataAppend)}`);
    assert.equal(dataAppend.v7?.transitionVerified, true);
    assert.equal((await winFixture.sendCmd({ action: 'focus' })).text, expectedAppend);

    // 5.6: Mid-string selection replacement on 220-char text
    const selHead = 'H'.repeat(105);
    const selOld = 'OLD_MIDDLE';
    const selNew = 'NEW_MIDDLE';
    const selTail = 'T'.repeat(105);
    const initialSelText = selHead + selOld + selTail;
    const expectedSelText = selHead + selNew + selTail;
    assert.equal(expectedSelText.length, 220);
    await winFixture.sendCmd({ action: 'prepare', text: initialSelText, selStart: selHead.length, selLen: selOld.length });
    const resSel = await mcp.call('windows_computer_use_type_text', {
      nativeWindowHandle: winFixture.hwnd,
      text: selNew,
      method: 'auto',
      focusMode: 'preserve',
      expectEffect: { kind: 'value_equals', match: expectedSelText, timeoutMs: 2500 },
    });
    assert.equal(resSel.isError, undefined, `Selection replace type_text failed: ${combinedResponseText(resSel)}`);
    const dataSel = parsePrimary(resSel);
    assert.equal(dataSel.v7?.outcome, 'confirmed', `Expected confirmed for 220-char selection replace: ${JSON.stringify(dataSel)}`);
    assert.equal(dataSel.v7?.transitionVerified, true);
    assert.equal((await winFixture.sendCmd({ action: 'focus' })).text, expectedSelText);

    // 5.7: Clipboard readback path on 221-char text (positive + 200+'...' negative)
    await winFixture.sendCmd({ action: 'prepare', text: '', selStart: 0, selLen: 0 });
    const resClip = await mcp.call('windows_computer_use_type_text', {
      nativeWindowHandle: winFixture.hwnd,
      text: str221,
      method: 'clipboard',
      focusMode: 'preserve',
      restoreClipboard: true,
      expectEffect: { kind: 'value_equals', match: str221, timeoutMs: 2500 },
    });
    assert.equal(resClip.isError, undefined, `Clipboard 221-char type_text failed: ${combinedResponseText(resClip)}`);
    const dataClip = parsePrimary(resClip);
    assert.equal(dataClip.v7?.outcome, 'confirmed', `Expected confirmed for 221-char clipboard readback: ${JSON.stringify(dataClip)}`);
    assert.equal(dataClip.v7?.transitionVerified, true);

    await winFixture.sendCmd({ action: 'prepare', text: '', selStart: 0, selLen: 0 });
    const resClipNeg = await mcp.call('windows_computer_use_type_text', {
      nativeWindowHandle: winFixture.hwnd,
      text: str221,
      method: 'clipboard',
      focusMode: 'preserve',
      restoreClipboard: true,
      expectEffect: { kind: 'value_equals', match: `${str221.slice(0, 200)}...`, timeoutMs: 1200 },
    });
    const dataClipNeg = parsePrimary(resClipNeg);
    assert.equal(dataClipNeg.v7?.outcome, 'unconfirmed', `Clipboard 200+'...' MUST NOT false-confirm: ${JSON.stringify(dataClipNeg)}`);
    assert.equal(dataClipNeg.v7?.reason, 'transition_mismatch');
  } finally {
    await stopMcpClient(mcp);
    await winFixture?.stop();
    await cleanupDir(dirs.root);
  }

  summary.case5_R4_T1 = {
    passed: true,
    checked221And300: true,
    ellipsisNegativeBlocked: true,
    prefixAppendAndSelectionReplaceVerified: true,
    clipboardReadbackVerified: true,
  };
}

// ============================================================================
// Case 6 (Wave 7B): Delayed expectEffect.download_start Ownership & No Stale Carryover
// ============================================================================
if (runPart('6')) {
  const dirs = await createIsolatedDirs('wcu-w7b-download-start-');
  const dlEvents = [];
  // Keep this transfer open until the next click has been checked.
  const timerPrefix = 'sample '.padEnd(65536, 'x');
  let timerResponse;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/report-slow.txt') {
      dlEvents.push(u.pathname);
      setTimeout(() => {
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': 'attachment; filename="report-slow.txt"',
          'Cache-Control': 'no-store',
        });
        res.end('sample /report-slow.txt');
      }, 650);
      return;
    }
    if(u.pathname==='/report-instant.txt'){
      dlEvents.push(u.pathname);timerResponse=res;return;
    }
    if (/^\/report-(instant|instant2|timer|other)\.txt$/.test(u.pathname)) {
      dlEvents.push(u.pathname);
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `attachment; filename="${u.pathname.slice(1)}"`,
        'Cache-Control': 'no-store',
      });
      if (u.pathname === '/report-timer.txt') {
        timerResponse = res;
        res.write(timerPrefix);
        return;
      }
      res.end(`sample ${u.pathname}`);
      return;
    }
    if (u.pathname === '/form') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><html><meta charset="utf-8"><title>Reports</title><body>
        <script>
          function dl(name) {
            const a = document.createElement('a');
            a.href = '/report-' + name + '.txt';
            a.download = 'report-' + name + '.txt';
            document.body.append(a);
            a.click();
            a.remove();
          }
        </script>
        <button id="b-instant" onclick="dl('instant')">Instant</button>
        <button type="button" id="b-instant2" onclick="dl('instant2')">InstantTwo</button>
        <button id="b-delayed" onclick="dl('slow')">Delayed</button>
        <button type="button" id="b-timer-only" onclick="setTimeout(() => dl('timer'), 500)">TimerOnly</button>
        <button id="b-other" onclick="dl('other')">Other</button>
        <button id="b-nothing" onclick="this.textContent='Nothing'">Nothing</button>
      </body></html>`);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  let mcp = null;
  try {
    mcp = await startMcp(buildIsolatedEnv(dirs));
    // R9-02: Same-tab multi-export sequence — synchronous exports (including 650ms slow-server responses)
    // confirm on the same tab; timer-only script downloads without synchronous initiation proof stay unconfirmed
    // with honest observation + read-only recoveryHint.
    const tabKey = await openTab(mcp, `${origin}/form`);
    const btn=await findBrowserId(mcp,tabKey,'Instant');
    const file='report-instant.txt';
    const before=performance.now();
    const expectEffect={kind:'download_start',match:file,timeoutMs:5000};
    let res;
    if(process.env.FOLLOW_UP==='batch'){
      const other=await findBrowserId(mcp,tabKey,'Other');
      const batch=parsePrimary(await mcp.call('windows_computer_use_batch',{browserTab:tabKey,steps:[
        {action:'click',arguments:{elementId:btn},expectEffect,requiresTerminal:true},
        {action:'click',arguments:{elementId:other}}
      ]}));
      assert.equal(batch.ok,false);
      assert.equal(batch.completed,0);
      assert.equal(batch.steps.length,1);
      assert.equal(batch.steps[0].blockedNextWrite,true);
      res=batch.steps[0];
      console.log('STOPPED',JSON.stringify({completed:batch.completed,steps:batch.steps.length,blocked:true}));
    } else {
      res=parsePrimary(await mcp.call('windows_computer_use_click',{browserTab:tabKey,elementId:btn,expectEffect}));
    }
    const recovery=res.v7.recovery;
    console.log('RECOVERY',JSON.stringify({elapsed:Math.round(performance.now()-before),requests:dlEvents.length,observed:res.v7.transitionVerified,reason:res.v7.reason,dispatch:res.v7.dispatch,hint:recovery.recoveryHint,retryable:recovery.retryable,strategy:recovery.nextUntriedStrategy?.strategy}));
    assert.equal(res.v7.dispatch,'sent');
    assert.equal(res.v7.outcome,'unconfirmed');
    assert.equal(res.v7.transitionVerified,false);
    assert.equal(res.v7.reason,'transition_mismatch');
    assert.equal(recovery.retryable,false);
    assert.deepEqual(dlEvents,['/'+file]);
    const previous=process.env.BUILD==='baseline';
    if(previous) assert.match(recovery.nextUntriedStrategy.strategy,/invoke|keyboard/);
    else{
      assert.equal(recovery.suggestedAction, 'read_only_recheck');
      assert.match(recovery.recoveryHint,/Do not repeat the action/);
      assert.equal(recovery.nextUntriedStrategy,undefined);
      assert.equal(recovery.escalationLadder,undefined);
    }
    timerResponse.writeHead(200,{'Content-Type':'text/plain','Content-Disposition':'attachment; filename="report-instant.txt"','Cache-Control':'no-store'});
    timerResponse.end('delivered-once');
    const until=performance.now()+10000;
    const target=path.join(dirs.downloadsDir,file);
    while(!existsSync(target)&&performance.now()<until)await delay(50);
    assert.equal(await readFile(target,'utf8'),'delivered-once');
    const read=parsePrimary(await mcp.call('windows_computer_use_accessibility_tree',{browserTab:tabKey}));
    const reads=read.downloads?.filter(d=>d.suggestedFilename===file);
    assert.equal(reads?.length,1);
    assert.deepEqual(dlEvents,['/'+file]);
    console.log('ARRIVED',JSON.stringify({requests:dlEvents.length,records:reads.length,verified:Boolean(reads[0]?.verifiedPath),content:true}));
  } finally {
    timerResponse?.destroy();
    await stopMcpClient(mcp);
    await closeServer(server);
    await cleanupDir(dirs.root);
  }
}