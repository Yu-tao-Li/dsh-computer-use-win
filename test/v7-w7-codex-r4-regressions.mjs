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
    const cases = [
      // On a cold profile Chromium can emit the first download event more
      // than three seconds after the server has finished its response.
      { query: 'Instant', timeoutMs: 5000, match: 'report-instant.txt', expected: true, expectOutcome: 'confirmed', expectSeen: 'report-instant.txt' },
      { query: 'InstantTwo', match: 'report-instant2.txt', expected: true, expectOutcome: 'confirmed', expectSeen: 'report-instant2.txt' },
      { query: 'Delayed', match: 'report-slow.txt', expected: true, expectOutcome: 'confirmed', expectSeen: 'report-slow.txt' },
      { query: 'TimerOnly', match: 'report-timer.txt', expected: false, expectOutcome: 'unconfirmed', expectReason: 'download_attribution_ambiguous', expectSeen: 'report-timer.txt' },
      { query: 'Nothing', match: 'report-slow.txt', expected: false, expectOutcome: 'unconfirmed', expectReason: 'transition_mismatch', expectSeen: null },
      { query: 'Other', match: 'report-slow.txt', expected: false, expectOutcome: 'unconfirmed', expectReason: 'transition_mismatch', expectSeen: 'report-other.txt' },
    ];
    for (const tc of cases) {
      const priorRequests = dlEvents.length;
      const btnId = await findBrowserId(mcp, tabKey, tc.query);
      const res = await mcp.call('windows_computer_use_click', {
        browserTab: tabKey,
        elementId: btnId,
        expectEffect: { kind: 'download_start', match: tc.match, timeoutMs: tc.timeoutMs ?? 1600 },
      });
      assert.equal(res.isError, undefined, `download_start ${tc.query} errored: ${combinedResponseText(res)}`);
      const payload = parsePrimary(res);
      assert.equal(
        payload.v7?.transitionVerified,
        tc.expected,
        `download_start ${tc.query} transitionVerified mismatch: ` +
        `requests=${JSON.stringify(dlEvents.slice(priorRequests))} ` +
        `files=${JSON.stringify(readdirSync(dirs.downloadsDir).filter(f => f.startsWith('report-')))} ${JSON.stringify(payload)}`,
      );
      assert.equal(
        payload.v7?.outcome,
        tc.expectOutcome,
        `download_start ${tc.query} outcome mismatch: ${JSON.stringify(payload)}`,
      );
      if (tc.expectReason) {
        assert.equal(payload.v7?.reason, tc.expectReason, `download_start ${tc.query} reason mismatch: ${JSON.stringify(payload)}`);
      }
      if (tc.expected) {
        assert.notEqual(payload.v7?.noVisibleEffect, true, `download_start ${tc.query} must clear noVisibleEffect once verified`);
      } else {
        const recovery = payload.v7.recovery;
        assert.equal(recovery.retryable, false);
        assert.equal(recovery.suggestedAction, 'read_only_recheck');
        assert.match(recovery.recoveryHint, /do not (?:repeat|retry).*automatically/i);
        assert.equal(recovery.nextUntriedStrategy, undefined);
        assert.equal(recovery.escalationLadder, undefined);
      }
      const seenNames = (payload.downloads ?? []).map(d => d?.suggestedFilename || d?.name || '');
      if (tc.expectSeen === null) {
        assert.equal(seenNames.length, 0, `download_start ${tc.query} must not carry over stale downloads: ${JSON.stringify(seenNames)}`);
        assert.equal(dlEvents.length, priorRequests);
        const read = await mcp.call('windows_computer_use_accessibility_tree', { browserTab: tabKey });
        assert.equal(read.isError, undefined, combinedResponseText(read));
        assert.ok(parsePrimary(read).downloads?.some(d => d.suggestedFilename === 'report-timer.txt' && d.state === 'inProgress'),
          'A tab read must still report the earlier transfer');
        timerResponse.end('/report-timer.txt');
      } else {
        assert.deepEqual(dlEvents.slice(priorRequests), ['/' + tc.expectSeen], 'Exactly one request per download click');
        if (tc.query === 'Other') assert.ok(!seenNames.includes('report-timer.txt'));
        assert.ok(seenNames.includes(tc.expectSeen), `download_start ${tc.query} expected ${tc.expectSeen} in downloads, got ${JSON.stringify(seenNames)}`);
      }
    }
    for (const f of ['instant', 'instant2', 'slow', 'timer', 'other']) {
      const p = path.join(dirs.downloadsDir, `report-${f}.txt`);
      for (let w = 0; w < 20 && !existsSync(p); w++) await delay(50);
      const content = await readFile(p, 'utf8');
      assert.equal(content, `${f === 'timer' ? timerPrefix : 'sample '}/report-${f}.txt`);
    }

    // A second real download must not replace an edited copy of the first.
    const original = path.join(dirs.downloadsDir, 'report-instant.txt');
    const next = path.join(dirs.downloadsDir, 'report-instant (1).txt');
    await writeFile(original, 'local edits');
    const again = await mcp.call('windows_computer_use_click', {
      browserTab: tabKey, elementId: await findBrowserId(mcp, tabKey, 'Instant'),
      expectEffect: { kind: 'download_start', match: 'report-instant.txt', timeoutMs: 1600 },
    });
    const repeated = parsePrimary(again);
    assert.equal(repeated.v7?.transitionVerified, true);
    const saved = repeated.downloads?.find(d => d.verifiedPath);
    assert.ok(saved?.artifactId, JSON.stringify(repeated.downloads));
    assert.equal(path.basename(saved.verifiedPath), 'report-instant (1).txt');
    for (let w = 0; w < 20 && !existsSync(next); w++) await delay(50);
    assert.equal(await readFile(original, 'utf8'), 'local edits');
    assert.equal(await readFile(next, 'utf8'), 'sample /report-instant.txt');
  } finally {
    timerResponse?.destroy();
    await stopMcpClient(mcp);
    await closeServer(server);
    await cleanupDir(dirs.root);
  }
  summary.case6_W7B_downloadStart = { passed: true, eventsCount: dlEvents.length };
}

// ============================================================================
// Case 7 (Wave 7B): Auto-Advancing / Focus-Shifting Form Field Identity (Chrome + Firefox)
// ============================================================================
if (runPart('7')) {
  const geckoProbe = process.env.WCU_BIDI_OFFLINE === '1' ? null : await discoverGecko(process.env);
  const geckoExePath = typeof geckoProbe === 'string' ? geckoProbe : (geckoProbe?.path || geckoProbe?.exe || geckoProbe?.executablePath || '');
  const engines = [{ name: 'chrome', extraEnv: {} }];
  if (geckoExePath) {
    engines.push({
      name: 'firefox',
      extraEnv: {
        WCU_BROWSER_APP: 'firefox',
        WCU_BROWSER_EXE: geckoExePath,
        MOZ_HEADLESS: '1',
      },
    });
  } else if (STRICT_NO_SKIP) {
    throw new Error('WCU_STRICT_NO_SKIP=1 requires local Firefox executable for Case 7 (Wave 7B) BiDi live verification.');
  }
  const engineSummary = {};
  for (const eng of engines) {
    const dirs = await createIsolatedDirs(`wcu-w7b-field-id-${eng.name}-`);
    const fieldEvents = [];
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname.startsWith('/witness/')) {
        fieldEvents.push(decodeURIComponent(u.pathname.slice('/witness/'.length)));
        res.writeHead(204);
        res.end();
        return;
      }
      if (u.pathname === '/form') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`<!doctype html><html><meta charset="utf-8"><title>Inventory</title><body>
          <label>Plain<input id="plain" aria-label="Plain"></label>
          <label>Advance<input id="advance" aria-label="Advance"></label>
          <label>Reject<input id="reject" aria-label="Reject"></label>
          <label>Later<input id="later" aria-label="Later"></label>
          <label>Default<input id="mirror" value="BLUE" aria-label="Default"></label>
          <label>Other<input id="other" value="RED" aria-label="Other"></label>
          <label>Early<input id="early" aria-label="Early"></label>
          <label>LongJump<input id="longjump" aria-label="LongJump"></label>
          <label>Next<input id="next" value="SECOND" aria-label="Next"></label>
          <form id="single-form">
            <label>SingleLine<input id="singleline" aria-label="SingleLine"></label>
            <button type="submit">Preview</button>
          </form>
          <label>NotesArea<textarea id="notesarea" aria-label="NotesArea"></textarea></label>
          <script>
            document.getElementById('single-form').addEventListener('submit', e => {
              e.preventDefault();
              fetch('/witness/' + encodeURIComponent('submit:' + (document.activeElement?.id || '') + ':' + (document.activeElement?.value || '')), { keepalive: true }).catch(() => {});
            });
            document.addEventListener('input', e => {
              const n = e.target;
              if (n.id === 'early') document.querySelector('#next').focus();
              if (n.id === 'longjump' && n.value.length >= 2) document.querySelector('#next').focus();
              if (['advance', 'reject', 'later'].includes(n.id) && n.value !== 'BLUE') return;
              if (n.id === 'advance') document.querySelector('#other').focus();
              if (n.id === 'reject' || n.id === 'later') n.value = 'INVALID';
              if (n.id === 'reject') document.querySelector('#mirror').focus();
              if (n.id === 'later') setTimeout(() => { document.querySelector('#mirror').focus(); report(); }, 300);
              function report() {
                fetch('/witness/' + encodeURIComponent([n.id, n.value, document.activeElement.id, document.activeElement.value].join('-')), { keepalive: true }).catch(() => {});
              }
              report();
            });
          </script>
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
      mcp = await startMcp(buildIsolatedEnv(dirs, eng.extraEnv));
      const tabKey = await openTab(mcp, `${origin}/form`);
      for (const query of ['Plain', 'Advance', 'Reject', 'Later', 'Early']) {
        fieldEvents.length = 0;
        const elId = await findBrowserId(mcp, tabKey, query);
        const clickRes = await mcp.call('windows_computer_use_click', { browserTab: tabKey, elementId: elId });
        assert.equal(clickRes.isError, undefined, `${eng.name} click ${query} failed: ${combinedResponseText(clickRes)}`);
        const typeRes = await mcp.call('windows_computer_use_type_text', {
          browserTab: tabKey,
          text: 'BLUE',
          expectEffect: { kind: 'value_equals', match: 'BLUE', timeoutMs: 850 },
        });
        assert.equal(typeRes.isError, undefined, `${eng.name} type_text ${query} failed: ${combinedResponseText(typeRes)}`);
        const payload = parsePrimary(typeRes);
        await delay(80);
        const actual = fieldEvents.filter(x => x.startsWith(`${query.toLowerCase()}-`)).at(-1)?.split('-')?.[1];
        assert.ok(actual, `${eng.name} ${query} did not emit witness input event: ${JSON.stringify(fieldEvents)}`);
        const want = actual === 'BLUE';
        assert.equal(
          payload.v7?.transitionVerified,
          want,
          `${eng.name} ${query} transitionVerified mismatch (actual=${actual}, events=${JSON.stringify(fieldEvents)}): ${JSON.stringify(payload)}`,
        );
        assert.equal(
          fieldEvents.some(x => x.startsWith('next-')),
          false,
          `${eng.name} ${query} spilled keystrokes into neighboring field #next: ${JSON.stringify(fieldEvents)}`,
        );
      }
      // 7B: 49-char (>48-char boundary) auto-advance jump@2 must spill 0 chars into #next
      // and transitionVerified must match the true locked-field DOM value (`actual === longText`).
      {
        fieldEvents.length = 0;
        const longId = await findBrowserId(mcp, tabKey, 'LongJump');
        await mcp.call('windows_computer_use_click', { browserTab: tabKey, elementId: longId });
        const longText = 'A'.repeat(49);
        const longRes = await mcp.call('windows_computer_use_type_text', {
          browserTab: tabKey,
          text: longText,
          expectEffect: { kind: 'value_equals', match: longText, timeoutMs: 500 },
        });
        assert.equal(longRes.isError, undefined, `${eng.name} 49-char LongJump type_text failed: ${combinedResponseText(longRes)}`);
        const longPayload = parsePrimary(longRes);
        await delay(80);
        const longActual = fieldEvents.filter(x => x.startsWith('longjump-')).at(-1)?.split('-')?.[1] ?? '';
        assert.ok(longActual.length >= 2, `${eng.name} 49-char LongJump witness missing: ${JSON.stringify(fieldEvents)}`);
        if (eng.name === 'firefox') {
          assert.equal(longActual, 'AA', `firefox 49-char LongJump must halt at jump@2, got ${longActual}`);
        }
        assert.equal(
          longPayload.v7?.transitionVerified,
          longActual === longText,
          `${eng.name} 49-char LongJump transitionVerified mismatch (actualLen=${longActual.length}, events=${JSON.stringify(fieldEvents)}): ${JSON.stringify(longPayload)}`,
        );
        assert.equal(
          fieldEvents.some(x => x.startsWith('next-')),
          false,
          `${eng.name} 49-char LongJump spilled keystrokes into #next: ${JSON.stringify(fieldEvents)}`,
        );
      }
      // 7C: Single-line <input> receiving CRLF/LF/CR must NOT implicitly submit the form, while <textarea> preserves \n
      for (const [label, sample, expectedVal] of [
        ['SingleLine', 'A\r\nB', 'A B'],
        ['SingleLine', 'C\nD', 'C D'],
        ['SingleLine', 'E\rF', 'E F'],
        ['NotesArea', 'LINE1\nLINE2', 'LINE1\nLINE2'],
      ]) {
        fieldEvents.length = 0;
        const fId = await findBrowserId(mcp, tabKey, label);
        await mcp.call('windows_computer_use_set_value', { browserTab: tabKey, elementId: fId, value: '' });
        await mcp.call('windows_computer_use_click', { browserTab: tabKey, elementId: fId });
        const tRes = await mcp.call('windows_computer_use_type_text', { browserTab: tabKey, text: sample });
        assert.equal(tRes.isError, undefined, `${eng.name} ${label} linebreak type_text failed: ${combinedResponseText(tRes)}`);
        const tPayload = parsePrimary(tRes);
        await delay(100);
        assert.equal(
          fieldEvents.some(x => x.startsWith('submit:')),
          false,
          `${eng.name} ${label} (${JSON.stringify(sample)}) unexpectedly submitted form: ${JSON.stringify(fieldEvents)}`,
        );
        assert.equal(
          tPayload.verifyValue,
          expectedVal,
          `${eng.name} ${label} verifyValue mismatch: got ${JSON.stringify(tPayload.verifyValue)}, want ${JSON.stringify(expectedVal)}`,
        );
      }
      engineSummary[eng.name] = 'passed';
    } finally {
      await stopMcpClient(mcp);
      await closeServer(server);
      await cleanupDir(dirs.root);
    }
  }
  summary.case7_W7B_fieldIdentity = { passed: true, engines: engineSummary };
}

// ============================================================================
// Case 8 (Codex Round-5 R5-01, R5-02, R5-03):
//   8A: Same-tab cross-step mixed-workflow artifact provenance (no stealing prior step CSV)
//   8B: Prior click's delayed download causal attribution guard (Chrome + Firefox)
//   8C: Firefox BiDi download dir isolation, delayed download_start, duplicate rename & orphan End
// ============================================================================
if (runPart('8a')) {
  // ---- 8A: R5-01 Same-tab cross-step artifact provenance ----
  const dirs8a = await createIsolatedDirs('wcu-r5-01-producer-');
  const winTitle8a = `WCU R5-01 Sink ${randomBytes(3).toString('hex')}`;
  const csvReqs = [];
  let r10WfMode = 'bg';
  let r11WfMode = 'bg';
  const server8a = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/csv/form-restore-current.csv') {
      csvReqs.push([`${req.method} ${u.pathname}${u.search}`, Date.now()]);
      if (r11WfMode !== 'file') {
        csvReqs.push(['204-r11-wf-b', Date.now()]);
        res.writeHead(204);
        res.end();
        return;
      }
      setTimeout(() => {
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="form-restore-target.csv"',
          'Cache-Control': 'no-store',
        });
        res.end('id,src\n1,r11_current\n');
      }, 160);
      return;
    }
    if (u.pathname === '/csv/form-restore-target.csv') {
      csvReqs.push([`${req.method} ${u.pathname}${u.search}`, Date.now()]);
      setTimeout(() => {
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="form-restore-target.csv"',
          'Cache-Control': 'no-store',
        });
        res.end('id,src\n2,r11_background\n');
      }, 160);
      return;
    }
    if (u.pathname === '/form-restore-producer') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><meta charset="utf-8"><title>R11 Restore Form Producer</title>
        <form method="get" action="/csv/form-restore-target.csv">
          <input type="hidden" name="period" value="current">
          <button type="button" id="form-restore-quiet" data-testid="form-restore-quiet" onclick="const f=this.form,old=f.action;f.action='/csv/form-restore-current.csv';try{f.requestSubmit()}finally{f.action=old}">Generate Restored</button>
        </form>
        ${r11WfMode === 'bg' ? `<script>addEventListener('submit', () => setTimeout(()=>{const x=document.createElement('a');x.download='form-restore-target.csv';x.href='/csv/form-restore-target.csv?period=current';document.body.append(x);x.click();x.remove();},100), { once: true });</script>` : ''}`);
      return;
    }
    if (u.pathname === '/csv/form-get.csv') {
      csvReqs.push([`${req.method} ${u.pathname}${u.search}`, Date.now()]);
      if (u.search && r10WfMode !== 'file') {
        csvReqs.push(['204-r10-wf', Date.now()]);
        res.writeHead(204);
        res.end();
        return;
      }
      setTimeout(() => {
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="form-get.csv"',
          'Cache-Control': 'no-store',
        });
        res.end(u.search ? 'id,src\n1,r10_current\n' : 'id,src\n2,r10_background\n');
      }, 180);
      return;
    }
    if (u.pathname === '/form-get-producer') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><meta charset="utf-8"><title>R10 Form Producer</title>
        <form method="get" action="/csv/form-get.csv">
          <input type="hidden" name="period" value="current">
          <button type="button" id="form-get-quiet" data-testid="form-get-quiet" onclick="this.form.requestSubmit()">Generate Form</button>
        </form>
        ${r10WfMode === 'bg' ? `<script>addEventListener('submit', () => setTimeout(()=>{const x=document.createElement('a');x.download='form-get.csv';x.href='/csv/form-get.csv';document.body.append(x);x.click();x.remove();},100), { once: true });</script>` : ''}`);
      return;
    }
    if (u.pathname === '/csv/target-a.csv') {
      csvReqs.push([u.pathname, Date.now()]);
      setTimeout(() => {
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="target-a.csv"',
          'Cache-Control': 'no-store',
        });
        res.end('id,src\n1,step1_target_a\n');
      }, 320);
      return;
    }
    if (u.pathname === '/csv/decoy-b.csv' || u.pathname === '/csv/decoy-b-slow.csv') {
      csvReqs.push([u.pathname, Date.now()]);
      setTimeout(() => {
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="decoy-b.csv"',
          'Cache-Control': 'no-store',
        });
        res.end('id,src\n2,step2_decoy_b\n');
      }, u.pathname === '/csv/decoy-b-slow.csv' ? 900 : 60);
      return;
    }
    if (u.pathname === '/csv/prior-late.csv') {
      csvReqs.push([u.pathname, Date.now()]);
      setTimeout(() => {
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="prior-late.csv"',
          'Cache-Control': 'no-store',
        });
        res.end('id,src\n3,step1_delayed_timer\n');
      }, 60);
      return;
    }
    if (u.pathname === '/page-producer' || u.pathname === '/before-producer' || u.pathname === '/auto-producer') {
      const isAutoOnload = u.pathname === '/auto-producer';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!doctype html><meta charset="utf-8"><title>R5-01 Producer</title>
        <a id="dl-a" data-testid="dl-target-a" href="/csv/target-a.csv" download="target-a.csv">Download Target CSV</a>
        <button type="button" id="quiet" data-testid="quiet" onclick="this.textContent='No files'">Generate</button>
        <button type="button" id="quiet-late" data-testid="quiet-late" onclick="this.textContent='Generating';const x=document.createElement('a');x.download='decoy-b.csv';x.href='/csv/decoy-b-slow.csv';document.body.append(x);x.click();x.remove();">Generate Late</button>
        <button type="button" id="late-step1" data-testid="late-step1" onclick="this.textContent='Armed';setTimeout(()=>{const x=document.createElement('a');x.download='prior-late.csv';x.href='/csv/prior-late.csv';document.body.append(x);x.click();},1200)">Armed Prior</button>
        <button type="button" id="late-500" data-testid="late-500" onclick="this.textContent='Armed500';setTimeout(()=>{const x=document.createElement('a');x.download='prior-late.csv';x.href='/csv/prior-late.csv';document.body.append(x);x.click();},500)">Armed Prior 500</button>
        <button type="button" id="late-pushstate" data-testid="late-pushstate" onclick="history.pushState({},'','/page-producer');setTimeout(()=>{const x=document.createElement('a');x.download='prior-late.csv';x.href='/csv/prior-late.csv';document.body.append(x);x.click();},1200)">Armed PushState</button>
        <button type="button" id="late-two-csv" data-testid="late-two-csv" onclick="const d=document.createElement('a');d.download='decoy-b.csv';d.href='/csv/decoy-b.csv';document.body.append(d);d.click();d.remove();setTimeout(()=>{const x=document.createElement('a');x.download='prior-late.csv';x.href='/csv/prior-late.csv';document.body.append(x);x.click();},1100)">Armed Two CSV</button>
        <a id="quiet-canceled-sameurl" data-testid="quiet-canceled-sameurl" href="/csv/prior-late.csv" download="prior-late.csv" onclick="event.preventDefault();event.stopPropagation();this.textContent='CanceledLink'">Generate Canceled Link</a>
        ${isAutoOnload ? `<script>setTimeout(()=>{const x=document.createElement('a');x.download='target-a.csv';x.href='/csv/target-a.csv';document.body.append(x);x.click();x.remove();},1100);</script>` : ''}`);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(resolve => server8a.listen(0, '127.0.0.1', resolve));
  const origin8a = `http://127.0.0.1:${server8a.address().port}`;
  let win8a = null;
  let mcp8a = null;
  try {
    win8a = await launchWinFormsTypingFixture(dirs8a, winTitle8a);
    const env8a = buildIsolatedEnv(dirs8a);
    await writeActivityScope(dirs8a.activityFile, { sessionId: 'sess-r501', turn: 1 });
    mcp8a = await startMcp(env8a);

    const tree8a = parsePrimary(
      await mcp8a.call('windows_computer_use_accessibility_tree', {
        nativeWindowHandle: win8a.hwnd,
        detailLevel: 'full',
        maxDepth: 6,
      }),
    );
    const cls8a = String(tree8a.tree?.className ?? '').trim();
    const proc8a = String(tree8a.tree?.processName || win8a.processName).replace(/\.exe$/i, '').toLowerCase();
    const winSpec8a = { processName: proc8a, windowClass: cls8a, titlePattern: winTitle8a };
    const editBundle8a = buildUiaSelectorBundle({
      windowSpec: winSpec8a,
      processName: proc8a,
      automationId: 'r4-long-edit',
      controlType: 'Edit',
      name: 'R4 Long Edit',
    });

    // 8A-1: Step 1 downloads target-a.csv (no producesArtifact), Step 2 clicks #quiet (producesArtifact, no download)
    const tab8a1 = await openTab(mcp8a, `${origin8a}/page-producer`);
    const wfNoCsv = {
      version: 2,
      kind: 'mixed_workflow',
      surfaces: ['browser', 'desktop'],
      name: 'r5-01-step2-no-csv',
      target: { kind: 'mixed', origin: origin8a, route: '/page-producer' },
      parameters: [],
      artifacts: [{ slot: 'download_1', allowedExtensions: ['.csv'], producerStep: 2, consumerSteps: [3] }],
      steps: [
        {
          type: 'click',
          origin: origin8a,
          expectedRoute: `${origin8a}/page-producer`,
          selector: '[data-testid="dl-target-a"]',
          selectorBundle: buildSelectorBundle([{ strategy: 'testAttr', expr: '[data-testid="dl-target-a"]', unique: true }]),
          risky: false,
        },
        {
          type: 'click',
          origin: origin8a,
          expectedRoute: `${origin8a}/page-producer`,
          selector: '[data-testid="quiet"]',
          selectorBundle: buildSelectorBundle([{ strategy: 'testAttr', expr: '[data-testid="quiet"]', unique: true }]),
          producesArtifact: { slot: 'download_1', allowedExtensions: ['.csv'] },
          risky: false,
        },
        {
          type: 'desktop_set_value',
          valueFrom: '$artifact:download_1',
          uiaBundle: editBundle8a,
          windowSpec: winSpec8a,
          risky: false,
        },
      ],
    };
    wfNoCsv.digest = computeWorkflowContentDigest(wfNoCsv);
    await saveCase(wfNoCsv, true, env8a);
    await win8a.sendCmd({ action: 'prepare', text: 'CLEAN', selStart: 0, selLen: 0 });
    const resNoCsv = parsePrimary(
      await mcp8a.call('windows_computer_use_batch', {
        browserTab: tab8a1,
        nativeWindowHandle: win8a.hwnd,
        testCase: { operation: 'run', name: wfNoCsv.name },
      }),
    );
    assert.equal(resNoCsv.ok, false, `R5-01 step2 no-CSV must fail closed: ${JSON.stringify(resNoCsv)}`);
    assert.equal(resNoCsv.reason, 'WORKFLOW_ARTIFACT_MISSING', `Expected WORKFLOW_ARTIFACT_MISSING: ${JSON.stringify(resNoCsv)}`);
    assert.equal(resNoCsv.completed, 1, `Step 3 consumer must not execute: ${JSON.stringify(resNoCsv)}`);
    assert.equal((await win8a.sendCmd({ action: 'focus' })).text, 'CLEAN', 'Desktop sink must remain CLEAN when producer step yields no file');

    // 8A-2: Step 1 downloads target-a.csv, Step 2 schedules decoy-b.csv at +3500ms -> must skip target-a and bind decoy-b
    const tab8a2 = await openTab(mcp8a, `${origin8a}/page-producer`);
    const wfTwoCsv = {
      version: 2,
      kind: 'mixed_workflow',
      surfaces: ['browser', 'desktop'],
      name: 'r5-01-step2-scheduled-csv',
      target: { kind: 'mixed', origin: origin8a, route: '/page-producer' },
      parameters: [],
      artifacts: [{ slot: 'download_1', allowedExtensions: ['.csv'], producerStep: 2, consumerSteps: [3] }],
      steps: [
        {
          type: 'click',
          origin: origin8a,
          expectedRoute: `${origin8a}/page-producer`,
          selector: '[data-testid="dl-target-a"]',
          selectorBundle: buildSelectorBundle([{ strategy: 'testAttr', expr: '[data-testid="dl-target-a"]', unique: true }]),
          risky: false,
        },
        {
          type: 'click',
          origin: origin8a,
          expectedRoute: `${origin8a}/page-producer`,
          selector: '[data-testid="quiet-late"]',
          selectorBundle: buildSelectorBundle([{ strategy: 'testAttr', expr: '[data-testid="quiet-late"]', unique: true }]),
          producesArtifact: { slot: 'download_1', allowedExtensions: ['.csv'] },
          risky: false,
        },
        {
          type: 'desktop_set_value',
          valueFrom: '$artifact:download_1',
          uiaBundle: editBundle8a,
          windowSpec: winSpec8a,
          risky: false,
        },
      ],
    };
    wfTwoCsv.digest = computeWorkflowContentDigest(wfTwoCsv);
    await saveCase(wfTwoCsv, true, env8a);
    await win8a.sendCmd({ action: 'prepare', text: 'CLEAN', selStart: 0, selLen: 0 });
    const resTwoCsv = parsePrimary(
      await mcp8a.call('windows_computer_use_batch', {
        browserTab: tab8a2,
        nativeWindowHandle: win8a.hwnd,
        testCase: { operation: 'run', name: wfTwoCsv.name },
      }),
    );
    assert.equal(resTwoCsv.ok, true, `R5-01 step2 scheduled CSV should succeed: ${JSON.stringify(resTwoCsv)}`);
    const sinkTwo = (await win8a.sendCmd({ action: 'focus' })).text;
    assert.match(sinkTwo, /decoy-b.*\.csv$/i, `Step 2 must bind decoy-b.csv (never step-1 target-a.csv), got: ${sinkTwo}`);

    // 8A-3: Unresolved non-producer button timer (900ms) overlapping Step 2 -> WORKFLOW_ARTIFACT_AMBIGUOUS & CLEAN sink
    const tab8a3 = await openTab(mcp8a, `${origin8a}/page-producer`);
    const wfUnresolved = {
      version: 2,
      kind: 'mixed_workflow',
      surfaces: ['browser', 'desktop'],
      name: 'r5-01-unresolved-prior-timer',
      target: { kind: 'mixed', origin: origin8a, route: '/page-producer' },
      parameters: [],
      artifacts: [{ slot: 'download_1', allowedExtensions: ['.csv'], producerStep: 2, consumerSteps: [3] }],
      steps: [
        {
          type: 'click',
          origin: origin8a,
          expectedRoute: `${origin8a}/page-producer`,
          selector: '[data-testid="late-step1"]',
          selectorBundle: buildSelectorBundle([{ strategy: 'testAttr', expr: '[data-testid="late-step1"]', unique: true }]),
          risky: false,
        },
        {
          type: 'click',
          origin: origin8a,
          expectedRoute: `${origin8a}/page-producer`,
          selector: '[data-testid="quiet"]',
          selectorBundle: buildSelectorBundle([{ strategy: 'testAttr', expr: '[data-testid="quiet"]', unique: true }]),
          producesArtifact: { slot: 'download_1', allowedExtensions: ['.csv'] },
          risky: false,
        },
        {
          type: 'desktop_set_value',
          valueFrom: '$artifact:download_1',
          uiaBundle: editBundle8a,
          windowSpec: winSpec8a,
          risky: false,
        },
      ],
    };
    wfUnresolved.digest = computeWorkflowContentDigest(wfUnresolved);
    await saveCase(wfUnresolved, true, env8a);
    await win8a.sendCmd({ action: 'prepare', text: 'CLEAN', selStart: 0, selLen: 0 });
    const resUnresRaw = await mcp8a.call('windows_computer_use_batch', {
      browserTab: tab8a3,
      nativeWindowHandle: win8a.hwnd,
      testCase: { operation: 'run', name: wfUnresolved.name },
    });
    const resUnresText = combinedResponseText(resUnresRaw);
    assert.match(resUnresText, /WORKFLOW_ARTIFACT_AMBIGUOUS/, `Unresolved prior non-producer timer must fail with WORKFLOW_ARTIFACT_AMBIGUOUS: ${resUnresText}`);
    assert.equal((await win8a.sendCmd({ action: 'focus' })).text, 'CLEAN', 'Desktop sink must remain CLEAN on WORKFLOW_ARTIFACT_AMBIGUOUS');

    // 8A-4 (R6-01): Pre-workflow external click on same tab schedules delayed CSV -> new workflow producer step (no CSV)
    // must NOT consume the pre-workflow delayed CSV (must fail with WORKFLOW_ARTIFACT_AMBIGUOUS & keep desktop CLEAN);
    // control without pre-workflow click returns WORKFLOW_ARTIFACT_MISSING & keeps desktop CLEAN.
    const wfExternalCheck = {
      version: 2,
      kind: 'mixed_workflow',
      surfaces: ['browser', 'desktop'],
      name: 'r6-01-external-prior-click',
      target: { kind: 'mixed', origin: origin8a, route: '/page-producer' },
      parameters: [],
      artifacts: [{ slot: 'download_1', allowedExtensions: ['.csv'], producerStep: 1, consumerSteps: [2] }],
      steps: [
        {
          type: 'click',
          origin: origin8a,
          expectedRoute: `${origin8a}/page-producer`,
          selector: '[data-testid="quiet"]',
          selectorBundle: buildSelectorBundle([{ strategy: 'testAttr', expr: '[data-testid="quiet"]', unique: true }]),
          producesArtifact: { slot: 'download_1', allowedExtensions: ['.csv'] },
          risky: false,
        },
        {
          type: 'desktop_set_value',
          valueFrom: '$artifact:download_1',
          uiaBundle: editBundle8a,
          windowSpec: winSpec8a,
          risky: false,
        },
      ],
    };
    wfExternalCheck.digest = computeWorkflowContentDigest(wfExternalCheck);
    await saveCase(wfExternalCheck, true, env8a);

    const tab8a4 = await openTab(mcp8a, `${origin8a}/page-producer`);
    const priorArmBtn = await findBrowserId(mcp8a, tab8a4, 'Armed Prior');
    await win8a.sendCmd({ action: 'prepare', text: 'CLEAN', selStart: 0, selLen: 0 });
    await mcp8a.call('windows_computer_use_click', { browserTab: tab8a4, elementId: priorArmBtn });
    const resExtAmbigRaw = await mcp8a.call('windows_computer_use_batch', {
      browserTab: tab8a4,
      nativeWindowHandle: win8a.hwnd,
      testCase: { operation: 'run', name: wfExternalCheck.name },
    });
    const resExtAmbigText = combinedResponseText(resExtAmbigRaw);
    assert.match(resExtAmbigText, /WORKFLOW_ARTIFACT_AMBIGUOUS/, `R6-01 pre-workflow click must trigger WORKFLOW_ARTIFACT_AMBIGUOUS: ${resExtAmbigText}`);
    assert.equal((await win8a.sendCmd({ action: 'focus' })).text, 'CLEAN', 'R6-01 desktop sink must remain CLEAN when pre-workflow timer fires');

    const tab8a4Ctrl = await openTab(mcp8a, `${origin8a}/page-producer`);
    await win8a.sendCmd({ action: 'prepare', text: 'CLEAN', selStart: 0, selLen: 0 });
    const resExtCtrl = parsePrimary(
      await mcp8a.call('windows_computer_use_batch', {
        browserTab: tab8a4Ctrl,
        nativeWindowHandle: win8a.hwnd,
        testCase: { operation: 'run', name: wfExternalCheck.name },
      }),
    );
    assert.equal(resExtCtrl.ok, false);
    assert.equal(resExtCtrl.reason, 'WORKFLOW_ARTIFACT_MISSING');
    assert.equal(resExtCtrl.completed, 0);
    assert.equal((await win8a.sendCmd({ action: 'focus' })).text, 'CLEAN');

    // 8A-5 (R7-01 sink): External 500ms timer + workflow producer clicking a CANCELED same-URL <a href="/csv/prior-late.csv">
    // must block with WORKFLOW_ARTIFACT_AMBIGUOUS and keep WinForms sink CLEAN (control without prior => WORKFLOW_ARTIFACT_MISSING).
    const wfCanceledSameUrl = {
      version: 2,
      kind: 'mixed_workflow',
      surfaces: ['browser', 'desktop'],
      name: 'r7-01-canceled-sameurl-producer',
      target: { kind: 'mixed', origin: origin8a, route: '/page-producer' },
      parameters: [],
      artifacts: [{ slot: 'download_1', allowedExtensions: ['.csv'], producerStep: 1, consumerSteps: [2] }],
      steps: [
        {
          type: 'click',
          origin: origin8a,
          expectedRoute: `${origin8a}/page-producer`,
          selector: '[data-testid="quiet-canceled-sameurl"]',
          selectorBundle: buildSelectorBundle([{ strategy: 'testAttr', expr: '[data-testid="quiet-canceled-sameurl"]', unique: true }]),
          producesArtifact: { slot: 'download_1', allowedExtensions: ['.csv'] },
          risky: false,
        },
        {
          type: 'desktop_set_value',
          valueFrom: '$artifact:download_1',
          uiaBundle: editBundle8a,
          windowSpec: winSpec8a,
          risky: false,
        },
      ],
    };
    wfCanceledSameUrl.digest = computeWorkflowContentDigest(wfCanceledSameUrl);
    await saveCase(wfCanceledSameUrl, true, env8a);

    const tab8a5 = await openTab(mcp8a, `${origin8a}/page-producer`);
    const priorArm500 = await findBrowserId(mcp8a, tab8a5, 'Armed Prior 500');
    await win8a.sendCmd({ action: 'prepare', text: 'CLEAN', selStart: 0, selLen: 0 });
    await mcp8a.call('windows_computer_use_click', { browserTab: tab8a5, elementId: priorArm500 });
    const resR7SinkRaw = await mcp8a.call('windows_computer_use_batch', {
      browserTab: tab8a5,
      nativeWindowHandle: win8a.hwnd,
      testCase: { operation: 'run', name: wfCanceledSameUrl.name },
    });
    assert.match(combinedResponseText(resR7SinkRaw), /WORKFLOW_ARTIFACT_AMBIGUOUS/, `R7-01 500ms canceled same-URL sink must block: ${combinedResponseText(resR7SinkRaw)}`);
    assert.equal((await win8a.sendCmd({ action: 'focus' })).text, 'CLEAN');

    const tab8a5Ctrl = await openTab(mcp8a, `${origin8a}/page-producer`);
    await win8a.sendCmd({ action: 'prepare', text: 'CLEAN', selStart: 0, selLen: 0 });
    const resR7SinkCtrl = parsePrimary(
      await mcp8a.call('windows_computer_use_batch', {
        browserTab: tab8a5Ctrl,
        nativeWindowHandle: win8a.hwnd,
        testCase: { operation: 'run', name: wfCanceledSameUrl.name },
      }),
    );
    assert.equal(resR7SinkCtrl.ok, false);
    assert.equal(resR7SinkCtrl.reason, 'WORKFLOW_ARTIFACT_MISSING');
    assert.equal(resR7SinkCtrl.completed, 0);
    assert.equal((await win8a.sendCmd({ action: 'focus' })).text, 'CLEAN');

    // 8A-6 (R8-01 pushState workflow): External click on /before-producer calls pushState('/page-producer') + 1800ms CSV;
    // both canceled-link AND plain-button workflow producers MUST fail with WORKFLOW_ARTIFACT_AMBIGUOUS & keep sink CLEAN.
    for (const wfName of [wfCanceledSameUrl.name, wfExternalCheck.name]) {
      const tabPushWf = await openTab(mcp8a, `${origin8a}/before-producer`);
      const pushBtn = await findBrowserId(mcp8a, tabPushWf, 'Armed PushState');
      await win8a.sendCmd({ action: 'prepare', text: 'CLEAN', selStart: 0, selLen: 0 });
      await mcp8a.call('windows_computer_use_click', { browserTab: tabPushWf, elementId: pushBtn });
      const resPushRaw = await mcp8a.call('windows_computer_use_batch', {
        browserTab: tabPushWf,
        nativeWindowHandle: win8a.hwnd,
        testCase: { operation: 'run', name: wfName },
      });
      assert.match(combinedResponseText(resPushRaw), /WORKFLOW_ARTIFACT_AMBIGUOUS/, `R8-01 pushState workflow (${wfName}) must block: ${combinedResponseText(resPushRaw)}`);
      assert.equal((await win8a.sendCmd({ action: 'focus' })).text, 'CLEAN');
    }

    // 8A-7 (R8-02 two-file export workflow): External button emits immediate decoy-b.csv AND schedules 1450ms prior-late.csv;
    // workflow producer clicking plain no-CSV button #quiet MUST fail with WORKFLOW_ARTIFACT_AMBIGUOUS & keep sink CLEAN.
    {
      const tabTwoWf = await openTab(mcp8a, `${origin8a}/page-producer`);
      const twoCsvBtn = await findBrowserId(mcp8a, tabTwoWf, 'Armed Two CSV');
      await win8a.sendCmd({ action: 'prepare', text: 'CLEAN', selStart: 0, selLen: 0 });
      await mcp8a.call('windows_computer_use_click', { browserTab: tabTwoWf, elementId: twoCsvBtn });
      const resTwoRaw = await mcp8a.call('windows_computer_use_batch', {
        browserTab: tabTwoWf,
        nativeWindowHandle: win8a.hwnd,
        testCase: { operation: 'run', name: wfExternalCheck.name },
      });
      assert.match(combinedResponseText(resTwoRaw), /WORKFLOW_ARTIFACT_AMBIGUOUS/, `R8-02 two-file workflow must block: ${combinedResponseText(resTwoRaw)}`);
      assert.equal((await win8a.sendCmd({ action: 'focus' })).text, 'CLEAN');
    }

    // 8A-8 (R9-01 onload auto-download workflow): Page onload schedules 1100ms target-a.csv with ZERO prior clicks;
    // workflow producer clicking plain no-CSV button #quiet MUST reject binding (WORKFLOW_ARTIFACT_AMBIGUOUS) & keep sink CLEAN.
    {
      const wfAutoOnload = {
        version: 2,
        kind: 'mixed_workflow',
        surfaces: ['browser', 'desktop'],
        name: 'r9-01-onload-auto-workflow',
        target: { kind: 'mixed', origin: origin8a, route: '/auto-producer' },
        parameters: [],
        artifacts: [{ slot: 'download_1', allowedExtensions: ['.csv'], producerStep: 1, consumerSteps: [2] }],
        steps: [
          {
            type: 'click',
            origin: origin8a,
            expectedRoute: `${origin8a}/auto-producer`,
            selector: '[data-testid="quiet"]',
            selectorBundle: buildSelectorBundle([{ strategy: 'testAttr', expr: '[data-testid="quiet"]', unique: true }]),
            producesArtifact: { slot: 'download_1', allowedExtensions: ['.csv'] },
            risky: false,
          },
          {
            type: 'desktop_set_value',
            valueFrom: '$artifact:download_1',
            uiaBundle: editBundle8a,
            windowSpec: winSpec8a,
            risky: false,
          },
        ],
      };
      wfAutoOnload.digest = computeWorkflowContentDigest(wfAutoOnload);
      await saveCase(wfAutoOnload, true, env8a);
      const tabAutoWf = await openTab(mcp8a, `${origin8a}/auto-producer`);
      await win8a.sendCmd({ action: 'prepare', text: 'CLEAN', selStart: 0, selLen: 0 });
      const resAutoRaw = await mcp8a.call('windows_computer_use_batch', {
        browserTab: tabAutoWf,
        nativeWindowHandle: win8a.hwnd,
        testCase: { operation: 'run', name: wfAutoOnload.name },
      });
      assert.match(combinedResponseText(resAutoRaw), /WORKFLOW_ARTIFACT_AMBIGUOUS/, `R9-01 onload auto workflow must block: ${combinedResponseText(resAutoRaw)}`);
      assert.equal((await win8a.sendCmd({ action: 'focus' })).text, 'CLEAN');
    }

    // 8A-9 (R10-01 / R10-02 GET form requestSubmit() workflow):
    // Negative: GET /csv/r10-get.csv?period=current returns 204 while onload timer downloads bare /csv/r10-get.csv -> WORKFLOW_ARTIFACT_AMBIGUOUS & CLEAN.
    // Positive: real GET attachment /csv/r10-get.csv?period=current (no timer) -> ok=true & WinForms binds 1,r10_current.
    {
      const wfR10Get = {
        version: 2,
        kind: 'mixed_workflow',
        surfaces: ['browser', 'desktop'],
        name: 'r10-01-get-form-workflow',
        target: { kind: 'mixed', origin: origin8a, route: '/form-get-producer' },
        parameters: [],
        artifacts: [{ slot: 'download_1', allowedExtensions: ['.csv'], producerStep: 1, consumerSteps: [2] }],
        steps: [
          {
            type: 'click',
            origin: origin8a,
            expectedRoute: `${origin8a}/form-get-producer`,
            selector: '[data-testid="form-get-quiet"]',
            selectorBundle: buildSelectorBundle([{ strategy: 'testAttr', expr: '[data-testid="form-get-quiet"]', unique: true }]),
            producesArtifact: { slot: 'download_1', allowedExtensions: ['.csv'] },
            risky: false,
          },
          {
            type: 'desktop_set_value',
            valueFrom: '$artifact:download_1',
            uiaBundle: editBundle8a,
            windowSpec: winSpec8a,
            risky: false,
          },
        ],
      };
      wfR10Get.digest = computeWorkflowContentDigest(wfR10Get);
      await saveCase(wfR10Get, true, env8a);

      // Negative: GET 204 + background unparameterized CSV
      csvReqs.length = 0;
      r10WfMode = 'bg';
      const tabR10Bg = await openTab(mcp8a, `${origin8a}/form-get-producer`);
      await win8a.sendCmd({ action: 'prepare', text: 'CLEAN', selStart: 0, selLen: 0 });
      const resR10BgRaw = await mcp8a.call('windows_computer_use_batch', {
        browserTab: tabR10Bg,
        nativeWindowHandle: win8a.hwnd,
        testCase: { operation: 'run', name: wfR10Get.name },
      });
      const r10CurReq = csvReqs.find(([e]) => e === 'GET /csv/form-get.csv?period=current');
      const r10BgReq = csvReqs.find(([e]) => e === 'GET /csv/form-get.csv');
      assert.ok(r10CurReq && r10BgReq, `R10-01 workflow HTTP order check failed (missed window): reqs=${JSON.stringify(csvReqs)} res=${combinedResponseText(resR10BgRaw)}`);
      assert.ok(r10BgReq[1] >= r10CurReq[1], `R10-01 workflow request must precede background CSV: ${JSON.stringify(csvReqs)}`);
      assert.match(combinedResponseText(resR10BgRaw), /WORKFLOW_ARTIFACT_AMBIGUOUS/, `R10-01 GET 204 + background CSV must fail closed: ${combinedResponseText(resR10BgRaw)}`);
      assert.equal((await win8a.sendCmd({ action: 'focus' })).text, 'CLEAN');

      // Positive (R10-02): real GET attachment with ?period=current
      csvReqs.length = 0;
      r10WfMode = 'file';
      const tabR10Pos = await openTab(mcp8a, `${origin8a}/form-get-producer`);
      await win8a.sendCmd({ action: 'prepare', text: 'CLEAN', selStart: 0, selLen: 0 });
      const resR10Pos = parsePrimary(
        await mcp8a.call('windows_computer_use_batch', {
          browserTab: tabR10Pos,
          nativeWindowHandle: win8a.hwnd,
          testCase: { operation: 'run', name: wfR10Get.name },
        }),
      );
      const r10SinkVal = (await win8a.sendCmd({ action: 'focus' })).text;
      assert.equal(resR10Pos.ok, true, `R10-02 real GET attachment workflow must succeed: ${JSON.stringify(resR10Pos)}`);
      assert.match(r10SinkVal, /form-get.*\.csv$/i);
      assert.match(await readFile(r10SinkVal, 'utf8'), /1,r10_current/);
    }

    // 8A-10 (R11-01 / R11-02 reused GET form swapping action A -> B + finally { form.action = A }):
    // Negative: B returns 204 while onload timer downloads A?period=current (same method & query, different path).
    // Must assert B arrived before A, fail closed with WORKFLOW_ARTIFACT_AMBIGUOUS, and leave WinForms CLEAN.
    // Positive: B alone returns real attachment (still restoring A in finally) -> ok=true & WinForms reads 1,r11_current.
    {
      const wfR11Restore = {
        version: 2,
        kind: 'mixed_workflow',
        surfaces: ['browser', 'desktop'],
        name: 'r11-01-restored-form-workflow',
        target: { kind: 'mixed', origin: origin8a, route: '/form-restore-producer' },
        parameters: [],
        artifacts: [{ slot: 'download_1', allowedExtensions: ['.csv'], producerStep: 1, consumerSteps: [2] }],
        steps: [
          {
            type: 'click',
            origin: origin8a,
            expectedRoute: `${origin8a}/form-restore-producer`,
            selector: '[data-testid="form-restore-quiet"]',
            selectorBundle: buildSelectorBundle([{ strategy: 'testAttr', expr: '[data-testid="form-restore-quiet"]', unique: true }]),
            producesArtifact: { slot: 'download_1', allowedExtensions: ['.csv'] },
            risky: false,
          },
          {
            type: 'desktop_set_value',
            valueFrom: '$artifact:download_1',
            uiaBundle: editBundle8a,
            windowSpec: winSpec8a,
            risky: false,
          },
        ],
      };
      wfR11Restore.digest = computeWorkflowContentDigest(wfR11Restore);
      await saveCase(wfR11Restore, true, env8a);

      // Negative: B returns 204 + finally restores A + background A?period=current arrives after B
      csvReqs.length = 0;
      r11WfMode = 'bg';
      const tabR11Bg = await openTab(mcp8a, `${origin8a}/form-restore-producer`);
      await win8a.sendCmd({ action: 'prepare', text: 'CLEAN', selStart: 0, selLen: 0 });
      const resR11BgRaw = await mcp8a.call('windows_computer_use_batch', {
        browserTab: tabR11Bg,
        nativeWindowHandle: win8a.hwnd,
        testCase: { operation: 'run', name: wfR11Restore.name },
      });
      const r11BReq = csvReqs.find(([e]) => e === 'GET /csv/form-restore-current.csv?period=current');
      const r11AReq = csvReqs.find(([e]) => e === 'GET /csv/form-restore-target.csv?period=current');
      assert.ok(r11BReq && r11AReq, `R11-01 workflow HTTP order check failed (missed window): reqs=${JSON.stringify(csvReqs)} res=${combinedResponseText(resR11BgRaw)}`);
      assert.ok(r11AReq[1] >= r11BReq[1], `R11-01 workflow HTTP order must have B before A (${r11AReq[1] - r11BReq[1]}ms): ${JSON.stringify(csvReqs)}`);
      assert.match(combinedResponseText(resR11BgRaw), /WORKFLOW_ARTIFACT_AMBIGUOUS/, `R11-01 restored-action GET 204 + background A must fail closed: ${combinedResponseText(resR11BgRaw)}`);
      assert.equal((await win8a.sendCmd({ action: 'focus' })).text, 'CLEAN');

      // Positive (R11-02): B returns real attachment while finally still restores A
      csvReqs.length = 0;
      r11WfMode = 'file';
      const tabR11Pos = await openTab(mcp8a, `${origin8a}/form-restore-producer`);
      await win8a.sendCmd({ action: 'prepare', text: 'CLEAN', selStart: 0, selLen: 0 });
      const resR11Pos = parsePrimary(
        await mcp8a.call('windows_computer_use_batch', {
          browserTab: tabR11Pos,
          nativeWindowHandle: win8a.hwnd,
          testCase: { operation: 'run', name: wfR11Restore.name },
        }),
      );
      const r11SinkVal = (await win8a.sendCmd({ action: 'focus' })).text;
      assert.ok(csvReqs.some(([e]) => e === 'GET /csv/form-restore-current.csv?period=current'), `R11-02 expected B request, got ${JSON.stringify(csvReqs)}`);
      assert.equal(csvReqs.some(([e]) => e.startsWith('GET /csv/form-restore-target.csv')), false, `R11-02 must not hit A: ${JSON.stringify(csvReqs)}`);
      assert.equal(resR11Pos.ok, true, `R11-02 restored-action real attachment workflow must succeed: ${JSON.stringify(resR11Pos)}`);
      assert.match(r11SinkVal, /form-restore-target.*\.csv$/i);
      assert.match(await readFile(r11SinkVal, 'utf8'), /1,r11_current/);
    }
  } finally {
    await stopMcpClient(mcp8a);
    await win8a?.stop();
    await closeServer(server8a);
    await cleanupDir(dirs8a.root);
  }

  if (part) summary.producerIsolation = true;
}

if (runPart('chrome') || runPart('firefox')) {
  // ---- 8B & 8C: R5-02 (Chrome + Firefox) & R5-03 (Firefox BiDi isolation, duplicate rename, orphan End) ----
  const geckoProbe8 = process.env.WCU_BIDI_OFFLINE === '1' ? null : await discoverGecko(process.env);
  const geckoExe8 = typeof geckoProbe8 === 'string' ? geckoProbe8 : (geckoProbe8?.path || geckoProbe8?.exe || geckoProbe8?.executablePath || '');
  const engines8 = [{ name: 'chrome', extraEnv: {} }];
  if (geckoExe8) {
    engines8.push({
      name: 'firefox',
      extraEnv: { WCU_BROWSER_APP: 'firefox', WCU_BROWSER_EXE: geckoExe8, MOZ_HEADLESS: '1' },
    });
  } else if (STRICT_NO_SKIP) {
    throw new Error('WCU_STRICT_NO_SKIP=1 requires local Firefox executable for Case 8 (R5-02/R5-03).');
  }

  // R6-03: Snapshot BOTH default os.homedir()/Downloads AND redirected Windows Known Folder Downloads (e.g. D:\Downloads).
  function resolveSystemDownloadDirs() {
    const rawDirs = [path.join(os.homedir(), 'Downloads')];
    if (process.platform === 'win32') {
      const regKeys = [
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders',
      ];
      const expandWinEnv = s => String(s || '').replace(/%([^%]+)%/g, (_, k) => process.env[k] ?? process.env[k.toUpperCase()] ?? `%${k}%`);
      for (const rk of regKeys) {
        try {
          const out = spawnSync('reg.exe', ['query', rk, '/v', '{374DE290-123F-4565-9164-39C4925E467B}'], {
            encoding: 'utf8',
            windowsHide: true,
            timeout: 4000,
          }).stdout || '';
          const m = /\{374DE290-123F-4565-9164-39C4925E467B\}\s+REG_(?:EXPAND_)?SZ\s+(.+)/i.exec(out);
          if (m?.[1]) rawDirs.push(expandWinEnv(m[1].trim()));
        } catch {}
      }
    }
    const dedup = new Map();
    for (const candidate of rawDirs) {
      if (!candidate || !existsSync(candidate)) continue;
      let real = path.resolve(candidate);
      try { real = (realpathSync.native ?? realpathSync)(candidate); } catch {}
      const key = real.toLowerCase();
      if (!dedup.has(key)) dedup.set(key, real);
    }
    return [...dedup.values()];
  }
  const runToken8 = `r6tok-${randomBytes(3).toString('hex')}`;
  const systemDlDirs8 = resolveSystemDownloadDirs();
  const systemDlBefore8 = new Map(systemDlDirs8.map(d => [d, new Set(readdirSync(d))]));
  const r5EngineResults = {};

  for (const eng of engines8) {
    if (!runPart(eng.name)) continue;
    const dirs = await createIsolatedDirs(`wcu-r5-dl-${eng.name}-`);
    // Use Chinese + space download subdirectory to exercise Windows path handling in both Chrome and Firefox.
    const customDlDir = path.join(dirs.root, '测试 下载');
    await mkdir(customDlDir, { recursive: true });
    let dupCounter = 0;
    const dlEvents = [];
    const formTimedEvents = [];
    let r10FormGet204 = false;
    let r10FormPost204 = false;
    let r11FormB204 = false;
    let r12FilenameVariant = 'sales.csv';
    let r10DupSeqSeen = null;
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/r13-stale204-other') {
        formTimedEvents.push([`${req.method} ${u.pathname}`, Date.now()]);
        res.writeHead(204);
        res.end();
        return;
      }
      if (u.pathname === '/r13-stale204-dl') {
        formTimedEvents.push([`${req.method} ${u.pathname}`, Date.now()]);
        if (req.headers['sec-fetch-dest'] === 'empty') {
          formTimedEvents.push(['204-prior-same-url', Date.now()]);
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="r13-stale204-${runToken8}.csv"`,
          'Cache-Control': 'no-store',
        });
        res.end(`r13-stale204-ok-${runToken8}`);
        return;
      }
      if (u.pathname === '/r13-stale204-page') {
        const preMode = u.searchParams.get('pre') || 'none';
        const preScript = preMode === 'same'
          ? '<script>fetch("/r13-stale204-dl")</script>'
          : (preMode === 'other' ? '<script>fetch("/r13-stale204-other")</script>' : '');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`<!doctype html><html><meta charset="utf-8"><title>R13 Stale 204</title><body>
          ${preScript}
          <a id="r13-dl" href="/r13-stale204-dl" download="r13-stale204-${runToken8}.csv">R13Download</a>
          <button id="r13-other" onclick="fetch('/next-click')">Other</button>
        </body></html>`);
        return;
      }
      if (u.pathname === '/r12-export') {
        formTimedEvents.push([`${req.method} ${u.pathname}${u.search}`, Date.now()]);
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${r12FilenameVariant}"`,
          'Cache-Control': 'no-store',
        });
        res.end(`official name ${r12FilenameVariant}`);
        return;
      }
      if (u.pathname === '/r12-name-page') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`<!doctype html><html><meta charset="utf-8"><title>R12 Name Gate</title><body>
          <iframe name="r12down" hidden></iframe>
          <button id="r12-other" onclick="fetch('/next-click')">Other</button>
          <form target="r12down" method="get" action="/r12-export">
            <input type="hidden" name="period" value="current">
            <button type="submit" id="r12-go">R12Export</button>
          </form>
        </body></html>`);
        return;
      }
      if (u.pathname === '/r11-go-b') {
        formTimedEvents.push([`${req.method} ${u.pathname}${u.search}`, Date.now()]);
        res.writeHead(302, { Location: `/r11-form-other-${runToken8}.txt`, 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (u.pathname === `/r11-form-other-${runToken8}.txt`) {
        formTimedEvents.push([`${req.method} ${u.pathname}${u.search}`, Date.now()]);
        if (r11FormB204) {
          formTimedEvents.push(['204-r11-b', Date.now()]);
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': `attachment; filename="r11-form-slow-${runToken8}.txt"`,
          'Cache-Control': 'no-store',
        });
        res.end(`r11-B ${req.method} ${u.pathname}${u.search}`);
        return;
      }
      if (u.pathname === `/r11-form-slow-${runToken8}.txt`) {
        formTimedEvents.push([`${req.method} ${u.pathname}${u.search}`, Date.now()]);
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': `attachment; filename="r11-form-slow-${runToken8}.txt"`,
          'Cache-Control': 'no-store',
        });
        res.end(`r11-A-bg ${req.method} ${u.pathname}${u.search}`);
        return;
      }
      if (u.pathname === '/r11-form-page') {
        const hasBg = u.searchParams.get('bg') === '1';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`<!doctype html><html><meta charset="utf-8"><title>R11 Form Restore</title><body>
          <script>
            // Start a separate timer task only after the form dispatch is in progress.
            if (${hasBg}) addEventListener('submit', () => setTimeout(() => {
              const a = document.createElement('a');
              a.href = '/r11-form-slow-${runToken8}.txt?period=current';
              a.download = 'r11-form-slow-${runToken8}.txt';
              document.body.append(a);
              a.click();
              a.remove();
            }, 100), { once: true });
          </script>
          <iframe name="r11down" hidden></iframe>
          <button id="r11-other" onclick="fetch('/next-click')">Other</button>
          <form id="r11-main" target="r11down" method="get" action="/r11-form-slow-${runToken8}.txt">
            <input type="hidden" name="period" value="current">
            <button type="button" id="r11-b-restore" onclick="const f=this.form,old=f.action;f.action='/r11-form-other-${runToken8}.txt';try{f.requestSubmit()}finally{f.action=old}">R11Restore</button>
            <button type="button" id="r11-b-redir" onclick="const f=this.form,old=f.action;f.action='/r11-go-b';try{f.requestSubmit()}finally{f.action=old}">R11RedirRestore</button>
            <button type="button" id="r11-b-postswap" onclick="const f=this.form,oa=f.action,om=f.method;f.method='post';f.action='/r11-form-other-${runToken8}.txt';try{f.requestSubmit()}finally{f.method=om;f.action=oa}">R11PostSwap</button>
            <button type="submit" id="r11-sub-fa" hidden>R11HiddenSub</button>
            <button type="button" id="r11-b-faswap" onclick="const s=document.getElementById('r11-sub-fa');s.setAttribute('formaction','/r11-form-other-${runToken8}.txt');try{this.form.requestSubmit(s)}finally{s.removeAttribute('formaction')}">R11FormActionSwap</button>
          </form>
        </body></html>`);
        return;
      }
      if (u.pathname === `/r10-form-slow-${runToken8}.txt`) {
        formTimedEvents.push([`${req.method} ${u.pathname}${u.search}`, Date.now()]);
        if (req.method === 'GET' && u.search === '?period=current' && r10FormGet204) {
          formTimedEvents.push(['204-get', Date.now()]);
          res.writeHead(204);
          res.end();
          return;
        }
        if (req.method === 'POST' && r10FormPost204) {
          formTimedEvents.push(['204-post', Date.now()]);
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': `attachment; filename="r10-form-slow-${runToken8}.txt"`,
          'Cache-Control': 'no-store',
        });
        res.end(`r10 ${req.method} ${u.pathname}${u.search}`);
        return;
      }
      if (/^\/r10-form-(dup|oldq|alt|post)-[^/]+\.txt$/.test(u.pathname)) {
        formTimedEvents.push([`${req.method} ${u.pathname}${u.search}`, Date.now()]);
        if (u.pathname.startsWith('/r10-form-dup-')) {
          r10DupSeqSeen = u.searchParams.get('seq');
        }
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': `attachment; filename="${u.pathname.slice(1)}"`,
          'Cache-Control': 'no-store',
        });
        res.end(`r10 ${req.method} ${u.pathname}${u.search}`);
        return;
      }
      if (u.pathname === '/r10-form-page') {
        const mode = u.searchParams.get('mode') || 'get';
        const hasBg = u.searchParams.get('bg') === '1';
        const formMethod = mode === 'post204' ? 'post' : 'get';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`<!doctype html><html><meta charset="utf-8"><title>R10 Form Attribution</title><body>
          <script>
            // Start a separate timer task only after the form dispatch is in progress.
            if (${hasBg}) addEventListener('submit', () => setTimeout(() => {
              const a = document.createElement('a');
              a.href = '/r10-form-slow-${runToken8}.txt';
              a.download = 'r10-form-slow-${runToken8}.txt';
              document.body.append(a);
              a.click();
              a.remove();
            }, 100), { once: true });
          </script>
          <iframe name="r10down" hidden></iframe>
          <button id="r10-other" onclick="fetch('/next-click')">Other</button>
          <form target="r10down" method="${formMethod}" action="/r10-form-slow-${runToken8}.txt">
            <input type="hidden" name="period" value="current">
            <button id="r10-submit" type="submit">R10Submit</button>
          </form>
          <form id="r10-f-dup" target="r10down" method="get" action="/r10-form-dup-${runToken8}.txt?stale=1">
            <input type="hidden" name="tag" value="a">
            <input type="hidden" name="tag" value="b">
            <textarea name="lines">one\ntwo</textarea>
            <button id="r10-b-dup" type="submit">R10Dup</button>
          </form>
          <script>
            let r10FdCnt = 0;
            document.getElementById('r10-f-dup').addEventListener('formdata', e => { r10FdCnt++; e.formData.append('seq', String(r10FdCnt)); });
          </script>
          <form target="r10down" method="get" action="/r10-form-oldq-${runToken8}.txt?existing=1">
            <input type="hidden" name="period" value="current">
            <button id="r10-b-oldq" type="submit">R10OldQ</button>
          </form>
          <form target="r10down" method="get" action="/r10-form-default-${runToken8}.txt">
            <input type="hidden" name="period" value="current">
            <button id="r10-b-alt" type="submit" name="fmt" value="csv" formaction="/r10-form-alt-${runToken8}.txt?old=9">R10AltFA</button>
          </form>
          <form target="r10down" method="post" action="/r10-form-post-${runToken8}.txt?keep=1">
            <input type="hidden" name="period" value="current">
            <button id="r10-b-postq" type="submit">R10PostQ</button>
          </form>
        </body></html>`);
        return;
      }
      if (u.pathname === '/go-direct') {
        dlEvents.push(u.pathname);
        res.writeHead(302, { Location: `/real-direct-${runToken8}.txt`, 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (['/current.txt', '/empty', '/next-click'].includes(u.pathname)) {
        dlEvents.push(u.pathname);
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('ok');
        return;
      }
      if (/^\/(?:report-(?:slow|other|pos|instant|fresh)|real-direct)-[^/]+\.txt$/.test(u.pathname)) {
        dlEvents.push(u.pathname + u.search);
        const serverDelayMs = u.pathname.startsWith('/report-pos-') ? 650 : (u.pathname.startsWith('/report-fresh-') ? 250 : 0);
        const sendResp = () => {
          res.writeHead(200, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Content-Disposition': `attachment; filename="${u.pathname.slice(1)}"`,
            'Cache-Control': 'no-store',
          });
          res.end(`sample ${u.pathname}`);
        };
        if (serverDelayMs > 0) setTimeout(sendResp, serverDelayMs);
        else sendResp();
        return;
      }
      if (u.pathname === `/dup-same-${runToken8}.txt`) {
        dupCounter++;
        // Equal byte length across all 3 downloads, distinct contents each time.
        const body = `dup-same-size-payload-v0${dupCounter}`;
        dlEvents.push(`/dup-same.txt#${dupCounter}`);
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': `attachment; filename="dup-same-${runToken8}.txt"`,
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }
      if (u.pathname === '/form-fresh') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`<!doctype html><meta charset="utf-8"><title>R8 Fresh</title><body>
          <button id="b-fresh" onclick="const a=document.createElement('a');a.href='/report-fresh-${runToken8}.txt';a.download='report-fresh-${runToken8}.txt';document.body.append(a);a.click();a.remove();">FreshExport</button>
          <button id="b-other" onclick="fetch('/next-click')">Other</button>
        </body></html>`);
        return;
      }
      if (u.pathname === '/form') {
        const autoOnload = u.search.includes('onload_auto');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`<!doctype html><meta charset="utf-8"><title>R5 Downloads</title><body>
          <script>
            // A slow runner may still be finding the second control when the prior timer expires.
            // Only those negative controls hold its download until the next click task has ended.
            const pendingWindow = ${autoOnload || u.searchParams.has('prior')} && new Promise(resolve => {
              addEventListener('click', e => {
                if (e.target.matches('#b-nothing, [id^="b-spoof-"]')) setTimeout(resolve, 0);
              }, true);
            });
            async function dl(url, name) {
              if (pendingWindow && name.startsWith('report-slow-')) await pendingWindow;
              const a = document.createElement('a');
              a.href = url;
              a.download = name;
              document.body.append(a);
              a.click();
              a.remove();
            }
            ${autoOnload ? `setTimeout(() => dl('/report-slow-${runToken8}.txt', 'report-slow-${runToken8}.txt'), 650);` : ''}
          </script>
          <button id="b-delayed" onclick="setTimeout(() => dl('/report-slow-${runToken8}.txt', 'report-slow-${runToken8}.txt'), 1450)">Delayed</button>
          <button id="b-delayed-500" onclick="setTimeout(() => dl('/report-slow-${runToken8}.txt', 'report-slow-${runToken8}.txt'), 500)">Delayed500</button>
          <button id="b-delayed-650" onclick="setTimeout(() => dl('/report-slow-${runToken8}.txt', 'report-slow-${runToken8}.txt'), 650)">Delayed650</button>
          <button id="b-delayed-query" onclick="setTimeout(() => dl('/report-slow-${runToken8}.txt?period=previous', 'report-slow-${runToken8}.txt'), 500)">DelayedQuery500</button>
          <button id="b-delayed-route-q" onclick="history.pushState({},'','/form?ready');setTimeout(() => dl('/report-slow-${runToken8}.txt', 'report-slow-${runToken8}.txt'), 700)">DelayedRouteQuery</button>
          <button id="b-delayed-route-p" onclick="history.pushState({},'','/ready');setTimeout(() => dl('/report-slow-${runToken8}.txt', 'report-slow-${runToken8}.txt'), 700)">DelayedRoutePath</button>
          <button id="b-delayed-replace" onclick="history.replaceState({},'','/replaced');location.hash='#step2';setTimeout(() => dl('/report-slow-${runToken8}.txt', 'report-slow-${runToken8}.txt'), 700)">DelayedReplaceHash</button>
          <button id="b-delayed-two" onclick="dl('/report-instant-${runToken8}.txt', 'report-instant-${runToken8}.txt');setTimeout(() => dl('/report-slow-${runToken8}.txt', 'report-slow-${runToken8}.txt'), 700)">DelayedTwo</button>
          <button id="b-instant-only" onclick="dl('/report-instant-${runToken8}.txt', 'report-instant-${runToken8}.txt')">InstantOnly</button>
          <button id="b-pos" onclick="dl('/report-pos-${runToken8}.txt', 'report-pos-${runToken8}.txt')">Positive</button>
          <button id="b-other" onclick="fetch('/next-click')">Other</button>
          <button id="b-nothing" onclick="this.textContent='Nothing'">Nothing</button>
          <a id="b-spoof-href" href="/current.txt" download="report-slow-${runToken8}.txt" onclick="event.preventDefault();this.textContent='No files';fetch('/empty')">SpoofHref</a>
          <a id="b-spoof-sameurl" href="/report-slow-${runToken8}.txt" download="report-slow-${runToken8}.txt" onclick="event.preventDefault();this.textContent='Canceled';fetch('/empty')">SpoofSameUrl</a>
          <a id="b-spoof-stopprop" href="/report-slow-${runToken8}.txt" download="report-slow-${runToken8}.txt" onclick="event.preventDefault();event.stopPropagation();this.textContent='Stopped';fetch('/empty')">SpoofStopProp</a>
          <a id="b-real-direct" href="/real-direct-${runToken8}.txt" download="real-direct-${runToken8}.txt">RealDirect</a>
          <a id="b-real-redirect" href="/go-direct" download="real-direct-${runToken8}.txt">RealRedirect</a>
          <a id="b-dup" href="/dup-same-${runToken8}.txt" download="dup-same-${runToken8}.txt">DupSame</a>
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
      mcp = await startMcp(buildIsolatedEnv(dirs, {
        WCU_BROWSER_DOWNLOADS: customDlDir,
        WCU_ARTIFACT_ALLOWED_ROOTS: customDlDir,
        WCU_ALLOWED_FILE_ROOTS: customDlDir,
        ...eng.extraEnv,
      }));

      // 8B-1: Positive 650ms delayed download_start (on clean tab, 0 prior candidates) + isolated dir check
      const posName = `report-pos-${runToken8}.txt`;
      const slowName = `report-slow-${runToken8}.txt`;
      const directName = `real-direct-${runToken8}.txt`;
      const dupName = `dup-same-${runToken8}.txt`;
      const tabPos = await openTab(mcp, `${origin}/form`);
      const posBtn = await findBrowserId(mcp, tabPos, 'Positive');
      const posRes = parsePrimary(
        await mcp.call('windows_computer_use_click', {
          browserTab: tabPos,
          elementId: posBtn,
          expectEffect: { kind: 'download_start', match: posName, timeoutMs: 2400 },
        }),
      );
      assert.equal(posRes.v7?.outcome, 'confirmed', `${eng.name} positive 650ms download must confirm: ${JSON.stringify(posRes)}`);
      assert.equal(posRes.v7?.transitionVerified, true, `${eng.name} positive transitionVerified must be true`);
      const posDiskPath = path.join(customDlDir, posName);
      // download_start can precede the browser releasing the final file on Windows.
      let posText;
      for (let waitDisk = 0; ; waitDisk++) {
        try {
          posText = await readFile(posDiskPath, 'utf8');
          break;
        } catch (error) {
          if (waitDisk >= 30 || !['ENOENT', 'EBUSY'].includes(error.code)) throw error;
          await delay(50);
        }
      }
      assert.equal(posText, `sample /${posName}`);

      // 8B-2: R5-02 Prior Delayed (1450ms) -> batch([click Nothing expectEffect download_start requiresTerminal:true, click Other])
      dlEvents.length = 0;
      const tabLate = await openTab(mcp, `${origin}/form?prior`);
      const delayedBtn = await findBrowserId(mcp, tabLate, 'Delayed');
      await mcp.call('windows_computer_use_click', { browserTab: tabLate, elementId: delayedBtn });
      const nothingBtn = await findBrowserId(mcp, tabLate, 'Nothing');
      const otherBtn = await findBrowserId(mcp, tabLate, 'Other');
      const lateBatch = parsePrimary(
        await mcp.call('windows_computer_use_batch', {
          browserTab: tabLate,
          steps: [
            {
              action: 'click',
              arguments: { elementId: nothingBtn },
              expectEffect: { kind: 'download_start', match: slowName, timeoutMs: 2600 },
              requiresTerminal: true,
            },
            { action: 'click', arguments: { elementId: otherBtn } },
          ],
        }),
      );
      await delay(500);
      assert.equal(lateBatch.ok, false, `${eng.name} r5-late batch must stop: ${JSON.stringify(lateBatch)}`);
      assert.equal(lateBatch.completed, 0, `${eng.name} r5-late must not complete step 1 or dispatch step 2: ${JSON.stringify(lateBatch)}`);
      assert.equal(lateBatch.steps?.[0]?.v7?.outcome, 'unconfirmed');
      assert.equal(lateBatch.steps?.[0]?.v7?.reason, 'download_attribution_ambiguous');
      assert.equal(lateBatch.steps?.[0]?.v7?.transitionVerified, false);
      assert.equal(lateBatch.steps?.[0]?.v7?.transitionDiff?.observed?.attributionAmbiguous, true);
      assert.equal(dlEvents.includes(`/${slowName}`), true, `${eng.name} prior delayed download should have fired`);
      assert.equal(dlEvents.includes('/next-click'), false, `${eng.name} dependent Other step must NOT fire: ${JSON.stringify(dlEvents)}`);

      // 8B-3 (R6-02 / R7-01): Short-delay (500ms, 650ms), query-mismatch (?period=previous vs empty query),
      // stopPropagation+preventDefault, different-path, and 1450ms prior timers must ALL stay unconfirmed when the
      // clicked link cancels default download; removing the prior click must report transition_mismatch.
      for (const [priorLabel, spoofLabel] of [
        ['Delayed', 'SpoofHref'],
        ['Delayed', 'SpoofSameUrl'],
        ['Delayed500', 'SpoofSameUrl'],
        ['Delayed650', 'SpoofSameUrl'],
        ['DelayedQuery500', 'SpoofSameUrl'],
        ['Delayed500', 'SpoofHref'],
        ['Delayed500', 'SpoofStopProp'],
        ['DelayedRouteQuery', 'SpoofSameUrl'],
        ['DelayedRoutePath', 'SpoofSameUrl'],
        ['DelayedReplaceHash', 'SpoofSameUrl'],
        ['DelayedTwo', 'SpoofSameUrl'],
        ['DelayedTwo', 'Nothing'],
      ]) {
        dlEvents.length = 0;
        const tabSpoof = await openTab(mcp, `${origin}/form?prior`);
        const dBtn = await findBrowserId(mcp, tabSpoof, priorLabel);
        const sLink = await findBrowserId(mcp, tabSpoof, spoofLabel);
        const oBtn = await findBrowserId(mcp, tabSpoof, 'Other');
        await mcp.call('windows_computer_use_click', { browserTab: tabSpoof, elementId: dBtn });
        const spoofBatch = parsePrimary(
          await mcp.call('windows_computer_use_batch', {
            browserTab: tabSpoof,
            steps: [
              {
                action: 'click',
                arguments: { elementId: sLink },
                expectEffect: { kind: 'download_start', match: slowName, timeoutMs: 2600 },
                requiresTerminal: true,
              },
              { action: 'click', arguments: { elementId: oBtn } },
            ],
          }),
        );
        await delay(180);
        assert.equal(spoofBatch.ok, false, `${eng.name} R7-01 ${priorLabel}+${spoofLabel} must stay unconfirmed: ${JSON.stringify(spoofBatch)}`);
        assert.equal(spoofBatch.completed, 0, `${eng.name} R7-01 ${priorLabel}+${spoofLabel} completed must be 0: ${JSON.stringify(spoofBatch)}`);
        assert.equal(spoofBatch.steps?.[0]?.v7?.outcome, 'unconfirmed');
        assert.equal(spoofBatch.steps?.[0]?.v7?.reason, 'download_attribution_ambiguous', `${eng.name} ${priorLabel} + ${spoofLabel}: ${JSON.stringify(spoofBatch.steps?.[0]?.v7)}`);
        assert.ok(
          String(spoofBatch.steps?.[0]?.v7?.recovery?.recoveryHint ?? '').includes('uniquely attributed'),
          `${eng.name} R7-02 recoveryHint must explain ambiguous download attribution: ${JSON.stringify(spoofBatch.steps?.[0]?.v7?.recovery)}`,
        );
        assert.equal(dlEvents.includes('/next-click'), false, `${eng.name} R7-01 ${priorLabel}+${spoofLabel} must NOT dispatch /next-click: ${JSON.stringify(dlEvents)}`);
      }
      // Negative controls (R8-01 / R8-02 / R9-01):
      // 1) No prior click + canceled link => transition_mismatch (no download).
      // 2) Instant-only prior (no delayed second file) + canceled link => transition_mismatch.
      // 3) No prior click + page onload timer + canceled link => download_attribution_ambiguous.
      // 4) R9-01: No prior click + page onload timer + plain no-download <button> => download_attribution_ambiguous & 0 /next-click!
      for (const [pathSuffix, priorLabel, clickLabel, expectReason] of [
        ['', null, 'SpoofSameUrl', 'transition_mismatch'],
        ['', 'InstantOnly', 'SpoofSameUrl', 'transition_mismatch'],
        ['?onload_auto=1', null, 'SpoofSameUrl', 'download_attribution_ambiguous'],
        ['?onload_auto=1', null, 'Nothing', 'download_attribution_ambiguous'],
      ]) {
        dlEvents.length = 0;
        const tabCtrl8 = await openTab(mcp, `${origin}/form${pathSuffix}`);
        if (priorLabel) {
          const pBtn = await findBrowserId(mcp, tabCtrl8, priorLabel);
          await mcp.call('windows_computer_use_click', { browserTab: tabCtrl8, elementId: pBtn });
        }
        const sTarget = await findBrowserId(mcp, tabCtrl8, clickLabel);
        const oBtn = await findBrowserId(mcp, tabCtrl8, 'Other');
        const ctrlBatch = parsePrimary(
          await mcp.call('windows_computer_use_batch', {
            browserTab: tabCtrl8,
            steps: [
              {
                action: 'click',
                arguments: { elementId: sTarget },
                expectEffect: { kind: 'download_start', match: slowName, timeoutMs: expectReason === 'download_attribution_ambiguous' ? 1800 : 700 },
                requiresTerminal: true,
              },
              { action: 'click', arguments: { elementId: oBtn } },
            ],
          }),
        );
        assert.equal(ctrlBatch.ok, false);
        assert.equal(ctrlBatch.completed, 0);
        assert.equal(ctrlBatch.steps?.[0]?.v7?.outcome, 'unconfirmed');
        assert.equal(ctrlBatch.steps?.[0]?.v7?.reason, expectReason, `${eng.name} ctrl(${priorLabel || pathSuffix}+${clickLabel}) reason mismatch: ${JSON.stringify(ctrlBatch)}`);
        assert.equal(dlEvents.includes('/next-click'), false);
      }
      // Positive direct-link & 302-redirect-link controls (R7-02 & R8-02 reverse control):
      // after either a no-download button OR a multi-download button (DelayedTwo), a genuine direct <a href>
      // and a 302-redirected <a href="/go-direct" download> both confirm cleanly.
      for (const priorBtnLabel of ['Nothing', 'DelayedTwo']) {
        for (const linkLabel of ['RealDirect', 'RealRedirect']) {
          const tabDirect = await openTab(mcp, `${origin}/form`);
          const preBtn = await findBrowserId(mcp, tabDirect, priorBtnLabel);
          await mcp.call('windows_computer_use_click', { browserTab: tabDirect, elementId: preBtn });
          const realLink = await findBrowserId(mcp, tabDirect, linkLabel);
          const realRes = parsePrimary(
            await mcp.call('windows_computer_use_click', {
              browserTab: tabDirect,
              elementId: realLink,
              expectEffect: { kind: 'download_start', match: directName, timeoutMs: 2400 },
            }),
          );
          assert.equal(realRes.v7?.outcome, 'confirmed', `${eng.name} genuine ${linkLabel} after ${priorBtnLabel} must confirm: ${JSON.stringify(realRes)}`);
          assert.equal(realRes.v7?.transitionVerified, true);
        }
      }
      // Real document replacement clears prior triggers (R8-01 positive control)
      {
        const tabFresh = await openTab(mcp, `${origin}/form`);
        const dBtn = await findBrowserId(mcp, tabFresh, 'Delayed');
        await mcp.call('windows_computer_use_click', { browserTab: tabFresh, elementId: dBtn });
        await mcp.call('windows_computer_use_set_value', { elementId: `${tabFresh}:address`, value: `${origin}/form-fresh` });
        const fBtn = await findBrowserId(mcp, tabFresh, 'FreshExport');
        const fRes = parsePrimary(
          await mcp.call('windows_computer_use_click', {
            browserTab: tabFresh,
            elementId: fBtn,
            expectEffect: { kind: 'download_start', match: `report-fresh-${runToken8}.txt`, timeoutMs: 2000 },
          }),
        );
        assert.equal(fRes.v7?.outcome, 'confirmed', `${eng.name} real document navigation must clear prior triggers: ${JSON.stringify(fRes)}`);
        assert.equal(fRes.v7?.transitionVerified, true);
      }

      // R10-01 & R10-02: GET/POST form attribution (GET 204 + bg, POST 204 + GET bg, positive GET/POST + formdata single-dispatch + zero query leak)
      {
        const r10SlowName = `r10-form-slow-${runToken8}.txt`;
        for (const [label, qstr, g204, p204] of [
          ['get204+bg', 'mode=get&bg=1', true, false],
          ['post204+getbg', 'mode=post204&bg=1', false, true],
        ]) {
          dlEvents.length = 0;
          formTimedEvents.length = 0;
          r10FormGet204 = g204;
          r10FormPost204 = p204;
          const tabR10 = await openTab(mcp, `${origin}/r10-form-page?${qstr}`);
          const subId = await findBrowserId(mcp, tabR10, 'R10Submit');
          const othId = await findBrowserId(mcp, tabR10, 'Other');
          const rawR10 = await mcp.call('windows_computer_use_batch', {
            browserTab: tabR10,
            steps: [
              { action: 'click', arguments: { elementId: subId }, expectEffect: { kind: 'download_start', match: r10SlowName, timeoutMs: 2400 }, requiresTerminal: true },
              { action: 'click', arguments: { elementId: othId } },
            ],
          });
          await delay(150);
          const bR10 = parsePrimary(rawR10);
          const formHit = formTimedEvents.find(([e]) => e.includes(`${r10SlowName}?period=current`) || e.startsWith(`POST /${r10SlowName}`));
          const bgHit = formTimedEvents.find(([e]) => e === `GET /${r10SlowName}`);
          assert.ok(formHit && bgHit, `${eng.name} R10 ${label} HTTP event order window missed: ${JSON.stringify(formTimedEvents)}`);
          assert.ok(bgHit[1] >= formHit[1], `${eng.name} R10 ${label} must submit before background download`);
          assert.equal(bR10.ok, false, `${eng.name} R10 ${label} must stay unconfirmed: ${JSON.stringify(bR10)}`);
          assert.equal(bR10.completed, 0);
          assert.equal(bR10.steps?.[0]?.v7?.outcome, 'unconfirmed');
          assert.equal(bR10.steps?.[0]?.v7?.reason, 'download_attribution_ambiguous');
          assert.equal(dlEvents.includes('/next-click'), false, `${eng.name} R10 ${label} must NOT dispatch /next-click`);
          assert.equal(combinedResponseText(rawR10).includes('period=current'), false, `${eng.name} R10 ${label} must not leak GET form fields into MCP JSON`);
        }
        r10FormGet204 = false;
        r10FormPost204 = false;
        const tabR10Pos = await openTab(mcp, `${origin}/r10-form-page?mode=get&bg=0`);
        for (const [btnLabel, matchFile, expectReq] of [
          ['R10Submit', r10SlowName, `GET /${r10SlowName}?period=current`],
          ['R10Dup', `r10-form-dup-${runToken8}.txt`, `GET /r10-form-dup-${runToken8}.txt?tag=a&tag=b&lines=one%0D%0Atwo&seq=1`],
          ['R10OldQ', `r10-form-oldq-${runToken8}.txt`, `GET /r10-form-oldq-${runToken8}.txt?period=current`],
          ['R10AltFA', `r10-form-alt-${runToken8}.txt`, `GET /r10-form-alt-${runToken8}.txt?period=current&fmt=csv`],
          ['R10PostQ', `r10-form-post-${runToken8}.txt`, `POST /r10-form-post-${runToken8}.txt?keep=1`],
        ]) {
          dlEvents.length = 0;
          formTimedEvents.length = 0;
          r10DupSeqSeen = null;
          const bId = await findBrowserId(mcp, tabR10Pos, btnLabel);
          const oId = await findBrowserId(mcp, tabR10Pos, 'Other');
          const rawPos = await mcp.call('windows_computer_use_batch', {
            browserTab: tabR10Pos,
            steps: [
              { action: 'click', arguments: { elementId: bId }, expectEffect: { kind: 'download_start', match: matchFile, timeoutMs: 2400 }, requiresTerminal: true },
              { action: 'click', arguments: { elementId: oId } },
            ],
          });
          const bPos = parsePrimary(rawPos);
          assert.ok(formTimedEvents.some(([e]) => e === expectReq), `${eng.name} R10 ${btnLabel} wire URL mismatch, expected ${expectReq}, got ${JSON.stringify(formTimedEvents)}`);
          if (btnLabel === 'R10Dup') {
            assert.equal(r10DupSeqSeen, '1', `${eng.name} R10Dup formdata event must fire exactly once (seq=1), got ${r10DupSeqSeen}`);
            assert.equal(combinedResponseText(rawPos).includes('one%0D%0Atwo'), false, `${eng.name} R10Dup must not leak textarea fields into MCP JSON`);
          }
          assert.equal(bPos.steps?.[0]?.v7?.outcome, 'confirmed', `${eng.name} R10 ${btnLabel} must confirm: ${JSON.stringify(bPos)}`);
          assert.equal(bPos.steps?.[0]?.v7?.transitionVerified, true);
          assert.equal(bPos.completed, 2);
          assert.equal(dlEvents.includes('/next-click'), true);
        }
      }

      // R11-01 & R11-02: Reused form swapping action/formaction/method + finally restore (Chrome + Firefox)
      // Positive runs intentionally follow negative runs in the same download dir to also verify duplicate copy
      // filename matching (e.g. Firefox report(1).txt matching expectEffect.match="report.txt").
      {
        const r11SlowName = `r11-form-slow-${runToken8}.txt`;
        const r11OtherName = `r11-form-other-${runToken8}.txt`;
        r11FormB204 = true;
        for (const [label, btnLabel] of [
          ['restore-action-bg', 'R11Restore'],
          ['restore-formaction-bg', 'R11FormActionSwap'],
        ]) {
          dlEvents.length = 0;
          formTimedEvents.length = 0;
          const tabR11 = await openTab(mcp, `${origin}/r11-form-page?bg=1`);
          const bId = await findBrowserId(mcp, tabR11, btnLabel);
          const oId = await findBrowserId(mcp, tabR11, 'Other');
          const rawR11 = await mcp.call('windows_computer_use_batch', {
            browserTab: tabR11,
            steps: [
              { action: 'click', arguments: { elementId: bId }, expectEffect: { kind: 'download_start', match: r11SlowName, timeoutMs: 2500 }, requiresTerminal: true },
              { action: 'click', arguments: { elementId: oId } },
            ],
          });
          await delay(150);
          const bR11 = parsePrimary(rawR11);
          const bHit = formTimedEvents.find(([e]) => e === `GET /${r11OtherName}?period=current`);
          const aHit = formTimedEvents.find(([e]) => e === `GET /${r11SlowName}?period=current`);
          assert.ok(bHit && aHit, `${eng.name} R11 ${label} HTTP event window missed: ${JSON.stringify(formTimedEvents)}`);
          assert.ok(aHit[1] >= bHit[1], `${eng.name} R11 ${label} must observe B before A (${aHit[1] - bHit[1]}ms): ${JSON.stringify(formTimedEvents)}`);
          assert.equal(bR11.ok, false, `${eng.name} R11 ${label} must stay unconfirmed: ${JSON.stringify(bR11)}`);
          assert.equal(bR11.completed, 0);
          assert.equal(bR11.steps?.[0]?.v7?.outcome, 'unconfirmed');
          assert.equal(bR11.steps?.[0]?.v7?.reason, 'download_attribution_ambiguous');
          assert.equal(dlEvents.includes('/next-click'), false, `${eng.name} R11 ${label} must NOT dispatch /next-click`);
          assert.equal(combinedResponseText(rawR11).includes('period=current'), false, `${eng.name} R11 ${label} must not leak GET form fields into MCP JSON`);
        }

        r11FormB204 = false;
        const tabR11Pos = await openTab(mcp, `${origin}/r11-form-page?bg=0`);
        for (const [btnLabel, expectReq] of [
          ['R11Restore', `GET /${r11OtherName}?period=current`],
          ['R11RedirRestore', 'GET /r11-go-b?period=current'],
          ['R11PostSwap', `POST /${r11OtherName}`],
          ['R11FormActionSwap', `GET /${r11OtherName}?period=current`],
        ]) {
          dlEvents.length = 0;
          formTimedEvents.length = 0;
          const bId = await findBrowserId(mcp, tabR11Pos, btnLabel);
          const oId = await findBrowserId(mcp, tabR11Pos, 'Other');
          const rawPos = await mcp.call('windows_computer_use_batch', {
            browserTab: tabR11Pos,
            steps: [
              { action: 'click', arguments: { elementId: bId }, expectEffect: { kind: 'download_start', match: r11SlowName, timeoutMs: 2500 }, requiresTerminal: true },
              { action: 'click', arguments: { elementId: oId } },
            ],
          });
          const bPos = parsePrimary(rawPos);
          assert.ok(formTimedEvents.some(([e]) => e === expectReq), `${eng.name} R11 ${btnLabel} wire URL mismatch, expected ${expectReq}, got ${JSON.stringify(formTimedEvents)}`);
          assert.equal(bPos.steps?.[0]?.v7?.outcome, 'confirmed', `${eng.name} R11 ${btnLabel} must confirm: ${JSON.stringify(bPos)}`);
          assert.equal(bPos.steps?.[0]?.v7?.transitionVerified, true);
          assert.equal(bPos.completed, 2);
          assert.equal(dlEvents.includes('/next-click'), true);
          assert.equal(combinedResponseText(rawPos).includes('period=current'), false, `${eng.name} R11 ${btnLabel} must not leak GET form fields into MCP JSON`);
        }
      }

      // R12-01: Authoritative filename gate (server-assigned numeric suffix MUST NOT spoof base match,
      // while genuine duplicate downloads of the same server filename MUST confirm across Chrome & Firefox,
      // and existing disk files MUST NEVER override an explicit server-assigned numbered filename).
      {
        const tabR12 = await openTab(mcp, `${origin}/r12-name-page`);
        const r12Btn = await findBrowserId(mcp, tabR12, 'R12Export');
        const r12Other = await findBrowserId(mcp, tabR12, 'Other');
        const r12Cases = [
          [`invoice-${runToken8}(42).csv`, `invoice-${runToken8}.csv`, false],
          [`receipt-${runToken8} (1).csv`, `receipt-${runToken8}.csv`, false],
          [`summary-${runToken8}(2025).csv`, `summary-${runToken8}.csv`, false],
          [`ledger-${runToken8}(3).txt`, `ledger-${runToken8}.csv`, false],
          [`bill-${runToken8}(1).csv`, `bill-${runToken8}(1).csv`, true],
          [`sales-${runToken8}.csv`, `sales-${runToken8}.csv`, true],
          [`sales-${runToken8}.csv`, `sales-${runToken8}.csv`, true],
          [`sales-${runToken8}(1).csv`, `sales-${runToken8}.csv`, false],
        ];
        for (let idx = 0; idx < r12Cases.length; idx++) {
          const [serverName, matchName, expectPass] = r12Cases[idx];
          r12FilenameVariant = serverName;
          dlEvents.length = 0;
          formTimedEvents.length = 0;
          const rawR12 = await mcp.call('windows_computer_use_batch', {
            browserTab: tabR12,
            steps: [
              { action: 'click', arguments: { elementId: r12Btn }, expectEffect: { kind: 'download_start', match: matchName, timeoutMs: 2500 }, requiresTerminal: true },
              { action: 'click', arguments: { elementId: r12Other } },
            ],
          });
          const bR12 = parsePrimary(rawR12);
          const nextFired = dlEvents.includes('/next-click');
          assert.ok(formTimedEvents.some(([e]) => e === 'GET /r12-export?period=current'), `${eng.name} R12 #${idx} must hit /r12-export`);
          if (expectPass) {
            assert.equal(bR12.steps?.[0]?.v7?.outcome, 'confirmed', `${eng.name} R12 #${idx} (${serverName} -> ${matchName}) must confirm: ${JSON.stringify(bR12)}`);
            assert.equal(bR12.steps?.[0]?.v7?.transitionVerified, true);
            assert.equal(bR12.completed, 2);
            assert.equal(nextFired, true);
          } else {
            assert.equal(bR12.ok, false, `${eng.name} R12 #${idx} (${serverName} -> ${matchName}) must reject: ${JSON.stringify(bR12)}`);
            assert.equal(bR12.steps?.[0]?.v7?.outcome, 'unconfirmed');
            assert.equal(bR12.steps?.[0]?.v7?.reason, 'transition_mismatch');
            assert.equal(bR12.completed, 0);
            assert.equal(nextFired, false, `${eng.name} R12 #${idx} must NOT dispatch /next-click`);
          }
        }

        // R13-01: Prior 204 on the SAME URL (plus no-prior and other-URL 204 controls) MUST NOT poison
        // a subsequent real 200 attachment download to the same URL across Chrome and Firefox.
        const r13File = `r13-stale204-${runToken8}.csv`;
        for (const preMode of ['same', 'none', 'other']) {
          dlEvents.length = 0;
          formTimedEvents.length = 0;
          const tabR13 = await openTab(mcp, `${origin}/r13-stale204-page?pre=${preMode}`);
          await delay(300);
          const dlId = await findBrowserId(mcp, tabR13, 'R13Download');
          const othId = await findBrowserId(mcp, tabR13, 'Other');
          const rawR13 = await mcp.call('windows_computer_use_batch', {
            browserTab: tabR13,
            steps: [
              { action: 'click', arguments: { elementId: dlId }, expectEffect: { kind: 'download_start', match: r13File, timeoutMs: 2500 }, requiresTerminal: true },
              { action: 'click', arguments: { elementId: othId } },
            ],
          });
          const bR13 = parsePrimary(rawR13);
          if (preMode === 'same') {
            assert.ok(formTimedEvents.some(([e]) => e === '204-prior-same-url'), `${eng.name} R13 same-URL 204 precondition missed: ${JSON.stringify(formTimedEvents)}`);
          }
          assert.equal(bR13.steps?.[0]?.v7?.outcome, 'confirmed', `${eng.name} R13 pre=${preMode} must confirm: ${JSON.stringify(bR13)}`);
          assert.equal(bR13.steps?.[0]?.v7?.transitionVerified, true);
          assert.equal(bR13.completed, 2);
          assert.equal(dlEvents.includes('/next-click'), true);
        }
      }

      // 8C: 3 consecutive same-URL / same-filename / equal-size downloads with distinct bodies + 4th no-download step
      {
        const tabDup = await openTab(mcp, `${origin}/form`);
        const dupBtn = await findBrowserId(mcp, tabDup, 'DupSame');
        const dupNoopBtn = await findBrowserId(mcp, tabDup, 'Nothing');
        const dupArtifactIds = new Set();
        const dupPaths = [];
        for (let k = 1; k <= 3; k++) {
          const dupRes = parsePrimary(
            await mcp.call('windows_computer_use_click', {
              browserTab: tabDup,
              elementId: dupBtn,
              expectEffect: { kind: 'download_start', match: dupName, timeoutMs: 2400 },
            }),
          );
          assert.equal(dupRes.v7?.outcome, 'confirmed', `${eng.name} dup #${k} must confirm: ${JSON.stringify(dupRes)}`);
          const dl = dupRes.downloads?.find(d => d?.verifiedPath);
          assert.ok(dl?.verifiedPath && dl?.artifactId, `${eng.name} dup #${k} missing verifiedPath/artifactId: ${JSON.stringify(dupRes.downloads)}`);
          dupArtifactIds.add(dl.artifactId);
          dupPaths.push(dl.verifiedPath);
          assert.equal(await readFile(dl.verifiedPath, 'utf8'), `dup-same-size-payload-v0${k}`);
        }
        assert.equal(dupArtifactIds.size, 3, `${eng.name} 3 equal-size same-URL downloads must each receive a distinct artifactId`);
        assert.equal(new Set(dupPaths.map(p => p.toLowerCase())).size, 3, `${eng.name} must verify 3 distinct renamed filepaths: ${JSON.stringify(dupPaths)}`);
        for (let k = 1; k <= 3; k++) {
          assert.equal(await readFile(dupPaths[k - 1], 'utf8'), `dup-same-size-payload-v0${k}`);
        }
        const dup4 = parsePrimary(
          await mcp.call('windows_computer_use_click', {
            browserTab: tabDup,
            elementId: dupNoopBtn,
            expectEffect: { kind: 'download_start', match: dupName, timeoutMs: 600 },
          }),
        );
        assert.equal(dup4.v7?.outcome, 'unconfirmed', `${eng.name} 4th no-download click must remain unconfirmed`);
        assert.equal(dup4.v7?.transitionVerified, false);
        assert.equal((dup4.downloads ?? []).length, 0, `${eng.name} 4th no-download click must not carry over stale downloads`);
      }

      r5EngineResults[eng.name] = 'passed';
    } finally {
      await stopMcpClient(mcp);
      await closeServer(server);
      await cleanupDir(dirs.root);
    }
  }

  // R6-03: Verify zero leakage across ALL real system download dirs (default + redirected Known Folder Downloads).
  const leakedOsFiles = [];
  for (const sysDir of systemDlDirs8) {
    const beforeSet = systemDlBefore8.get(sysDir) ?? new Set();
    const afterFiles = existsSync(sysDir) ? readdirSync(sysDir) : [];
    for (const f of afterFiles) {
      if (!beforeSet.has(f) && (f.includes(runToken8) || /(?:report-|r10-form-|r11-form-|r13-stale204-|form-get|form-restore|dup-same|real-direct|target-a|decoy-b|prior-late|invoice-|receipt-|summary-|ledger-|bill-|sales-)/i.test(f))) {
        leakedOsFiles.push(path.join(sysDir, f));
      }
    }
  }
  assert.deepEqual(leakedOsFiles, [], `Browser downloads leaked into system Downloads folder(s): ${JSON.stringify(leakedOsFiles)}`);

  // 8C-unit: run once even if the machine has no Firefox binary.
  if (runPart('chrome')) {
    const unitDlDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-bidi-dl-unit-'));
    try {
      const dummyFile = path.join(unitDlDir, 'orphan.txt');
      await writeFile(dummyFile, 'orphan-body', 'utf8');
      const bidiLane = new BidiBrowserLane({ env: { ...process.env, WCU_BROWSER_DOWNLOADS: unitDlDir } });
      let notifiedCount = 0;
      bidiLane.onVerifiedDownload = () => { notifiedCount++; };
      const tab = bidiLane.tabFor({ context: 'ctx-1', url: 'http://127.0.0.1/form' });
      const watcher = [];
      tab.downloadStartWatchers.add(watcher);

      // 1. Orphaned downloadEnd without downloadWillBegin must NOT fabricate Begin or notify artifact handoff
      bidiLane.handleBidiDownloadEnd(tab, {
        context: 'ctx-1',
        download: 'dl-orphan-1',
        navigation: 'shared-nav-1',
        status: 'complete',
        url: 'http://127.0.0.1/orphan.txt',
        filepath: dummyFile,
      });
      assert.equal(tab.downloads.length, 0, 'Orphaned downloadEnd must not fabricate tab.downloads entry');
      assert.equal(watcher.length, 0, 'Orphaned downloadEnd must not fire downloadStartWatchers');
      assert.equal(notifiedCount, 0, 'Orphaned downloadEnd must not trigger onVerifiedDownload');
      assert.equal(tab.unattributedDownloads?.length, 1);
      assert.equal(tab.unattributedDownloads?.[0]?.unattributed, true);

      // 2. Real downloadWillBegin + missing-id downloadEnd sharing same navigation must NOT corrupt active download
      bidiLane.handleBidiDownloadWillBegin(tab, {
        context: 'ctx-1',
        download: 'dl-real-1',
        navigation: 'shared-nav-1',
        suggestedFilename: 'real.txt',
        url: 'http://127.0.0.1/real.txt',
      });
      bidiLane.handleBidiDownloadEnd(tab, {
        context: 'ctx-1',
        navigation: 'shared-nav-1',
        status: 'complete',
        url: 'http://127.0.0.1/orphan.txt',
        filepath: dummyFile,
      });
      assert.equal(tab.downloads.length, 1);
      assert.equal(tab.downloads[0].state, 'inProgress', 'Missing download ID must never bind to existing download by shared navigation');
      assert.equal(notifiedCount, 0);

      // 3. R12-01 parseContentDispositionFilename unit checks (RFC 6266 + RFC 5987 + traversal hardening)
      assert.equal(parseContentDispositionFilename('attachment; filename="invoice(42).csv"'), 'invoice(42).csv');
      assert.equal(parseContentDispositionFilename('attachment; filename="receipt (1).csv"'), 'receipt (1).csv');
      assert.equal(parseContentDispositionFilename('attachment; filename="a;b\\"c.csv"'), 'a;b"c.csv');
      assert.equal(parseContentDispositionFilename("attachment; filename=\"fallback.csv\"; filename*=UTF-8''%E6%8A%A5%E8%A1%A8.csv"), '报表.csv');
      assert.equal(parseContentDispositionFilename('attachment; filename="../../evil.csv"'), 'evil.csv');
      assert.equal(parseContentDispositionFilename('inline'), '');
    } finally {
      await cleanupDir(unitDlDir);
    }
  }

  if (part) summary.downloads = { engine: part, results: r5EngineResults, skipped: !Object.keys(r5EngineResults).length };
  else summary.case8_Codex_R5 = {
    passed: true,
    r5_01_producerIsolation: true,
    r6_01_externalPriorWorkflowGuard: true,
    r6_02_strictUrlAndTimingAttribution: true,
    r7_01_clickDefaultAndQueryStrictAttribution: true,
    r7_02_fetchRedirectChainAndRecoveryHint: true,
    r8_01_sameDocSpaRoutePreservesTriggers: true,
    r8_02_multiDownloadActionTracking: true,
    r9_01_positiveSyncCausalAttribution: true,
    r10_01_r10_02_formSerializationAndMethod: true,
    r11_01_r11_02_immutableFormSnapshotAndDuplicateMatch: true,
    r12_01_protocolFilenameGateAndPerRecordMatch: true,
    r13_01_evictStale204CdpAndNonUtf8FilenameParam: true,
    r5_02_r5_03_engines: r5EngineResults,
    checkedSystemDownloadDirs: systemDlDirs8,
    zeroOsDownloadsLeak: true,
    bidiOrphanAndMissingIdUnit: true,
  };
}

console.log(JSON.stringify({ passed: true, suite: 'v7-w7-codex-r4-regressions', part, summary }));
