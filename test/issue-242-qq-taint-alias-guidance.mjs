// Issue #242 regression suite:
// 1) Natural-language desktop QQ/QQNT recognition without over-broadening to other QQ products,
//    URLs/domains/emails/paths, negations, or reverse-family expansion of explicit qq.exe / structured apps:['qq'].
// 2) Numeric turn ordering (9->10, 99->100, late 10->9) and per-turn userScope isolation in camel-taint & host bridge.
// 3) Unverified window-title fallback blocked for QQ/QQNT (both missing processName and empty string "").
// 4) Host never-policy targeted deny (gated cleared, upstream veto preserved, neutral turn-report copy).
// 5) Real stdio MCP server E2E with createHostTaintBridge taint-scope.json + activity.json covering
//    multi-turn snapshot ordering (A6..A10, late A7, future B2 during B1), title-spoof matrix, and
//    aligned desktop WCU_TAINT_ESCALATION_APPROVAL top-level & v7.recovery payloads.
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { McpTestClient } from './mcp-test-client.mjs';
import { copyExtensionFixture } from './copy-extension-fixture.mjs';
import {
  classifyExternalDesktopProcess,
  createTaintLedger,
  extractUserScopeFromPrompt,
  TAINT_ESCALATION_CODE,
} from '../mcp/camel-taint.mjs';
import {
  evaluateTaintGate,
  installHostPolicy,
  prepareApprovalCheck,
} from '../mcp/policy.mjs';
import { createHostTaintBridge } from '../mcp/dsh-plugin.mjs';
import { buildDesktopV7 } from '../mcp/cross-lane-guard.mjs';
import { buildOfflineTurnReport } from '../mcp/turn-report.mjs';

process.env.NODE_ENV = 'test';
process.env.WCU_TEST_NO_TAKEOVER = '1';

const PFX = 'windows_computer_use_';

// ============================================================================
// 1. Natural-language QQ/QQNT extraction & strict anti-over-broadening
// ============================================================================
{
  const positives = [
    '打开QQ，往测试群里发送123',
    '打开 QQ',
    '打开QQ后找到测试群',
    '打开QQ然后在搜索框输入测试',
    '打开QQ以后再发送',
    '不要打开微信，打开QQ',
    '用QQ来搜索测试群',
    'Open QQ.',
    'Open QQ. Then send 123',
    '用 QQNT 搜索测试群',
    '在 QQ 里找测试群',
    '切到QQ窗口回复一下',
    '腾讯QQ',
    '打开腾讯QQ，发一条消息',
    'QQ',
    'QQNT',
    'open QQ and send 123',
    'use QQNT to check messages',
    'switch to QQ',
    'in QQ, reply ok',
    'QQ客户端里打开测试群',
    'QQ窗口里发123',
    '😀😀😀😀 https://a.example，打开QQ',
    '😀😀 https://a.example open QQ',
  ];
  for (const prompt of positives) {
    const scope = extractUserScopeFromPrompt(prompt);
    assert.equal(scope.apps.has('qq'), true, `Expected 'qq' for positive prompt: ${prompt}`);
    assert.equal(scope.apps.has('qqnt'), true, `Expected 'qqnt' for positive prompt: ${prompt}`);
    assert.equal(scope.apps.has('tim'), false, `Must NEVER auto-grant 'tim' for prompt: ${prompt}`);
  }

  const negatives = [
    '继续',
    '打开微信',
    '给Tim发消息',
    '打开QQ邮箱查收邮件',
    '打开 QQ 邮箱',
    '查看QQ邮件',
    '打开QQ浏览器',
    '打开 QQ 浏览器',
    '打开QQ音乐',
    '打开QQ空间',
    '打开QQ视频',
    'QQ游戏大厅',
    '打开QQ安全中心',
    '我的QQ号是123456',
    '复制QQ群号',
    '打开 mail.qq.com',
    '访问 qq.com',
    '发邮件给 user@qq.com',
    '打开 https://im.qq.com',
    '打开 https://example.com/?app=qq',
    '打开 https://example.com/qq/chat',
    '打开 C:\\Users\\qq\\notes.txt',
    '读取 /tmp/qq/file.txt',
    '打开 qq.txt',
    '运行 qq-helper',
    '运行 qqkit-helper',
    '不要打开QQ',
    '不要打开腾讯QQ',
    '不要碰QQ窗口',
    '不要碰 QQ 群聊',
    '不要碰腾讯QQ',
    "don't touch QQ client",
    '只用记事本，别动 QQ 客户端',
    '只操作记事本，不要关闭QQ。',
    '请勿登录 QQ，只用微信。',
    'Do not launch QQ, use Notepad only',
    'Please do not open the QQ app.',
    '打开 QQ 的官网',
    '别用QQ',
    'do not open QQ',
    "don't use QQ",
    '用记事本记录「QQ」',
    '查找文件 QQ',
    '在网页上搜索QQ',
    '打开文件夹 QQ',
    '搜索 QQ 官网',
    '在微信里搜索QQ',
    '在微信里搜索QQ消息',
  ];
  for (const prompt of negatives) {
    const scope = extractUserScopeFromPrompt(prompt);
    assert.equal(scope.apps.has('qq'), false, `Must NOT grant 'qq' for negative prompt: ${prompt}`);
    assert.equal(scope.apps.has('qqnt'), false, `Must NOT grant 'qqnt' for negative prompt: ${prompt}`);
  }

  // WeChat & explicit exe / structured scope remain exact (NO reverse-family expansion!)
  const wechatScope = extractUserScopeFromPrompt('打开微信，发消息');
  assert.equal(wechatScope.apps.has('wechat'), true);
  assert.equal(wechatScope.apps.has('qq'), false);

  const exeScope = extractUserScopeFromPrompt('打开 qq.exe');
  assert.deepEqual([...exeScope.apps].sort(), ['qq'], 'Explicit qq.exe must NOT expand to qqnt or tim');

  const ledger = createTaintLedger();
  ledger.setUserScope('s-struct', { apps: ['qq'] }, { turnId: 1 });
  ledger.recordDesktopObservation('s-struct', { processName: 'qq.exe', windowTitle: 'QQ' }, { turnId: 1 });
  assert.equal(ledger.checkEscalation('s-struct', { action: 'set_value', isDesktopWrite: true, targetApp: 'qq.exe', turnId: 1 }).escalated, false);
  assert.equal(ledger.checkEscalation('s-struct', { action: 'set_value', isDesktopWrite: true, targetApp: 'qqnt.exe', turnId: 1 }).escalated, true, 'Structured apps:[qq] must NOT expand to qqnt');
  assert.equal(ledger.checkEscalation('s-struct', { action: 'set_value', isDesktopWrite: true, targetApp: 'tim.exe', turnId: 1 }).escalated, true, 'Structured apps:[qq] must NOT expand to tim');

  ledger.setUserScope('s-struct-nt', { apps: ['qqnt'] }, { turnId: 1 });
  ledger.recordDesktopObservation('s-struct-nt', { processName: 'qqnt.exe', windowTitle: 'QQ' }, { turnId: 1 });
  assert.equal(ledger.checkEscalation('s-struct-nt', { action: 'set_value', isDesktopWrite: true, targetApp: 'qqnt.exe', turnId: 1 }).escalated, false);
  assert.equal(ledger.checkEscalation('s-struct-nt', { action: 'set_value', isDesktopWrite: true, targetApp: 'qq.exe', turnId: 1 }).escalated, true, 'Structured apps:[qqnt] must NOT expand to qq');

  // Author's exact offline repro from Issue #242
  const lRepro = createTaintLedger();
  lRepro.setUserScope('s', '打开QQ，往测试群里发送123。', { turnId: 7 });
  lRepro.recordDesktopObservation('s', { processName: 'qq.exe', windowTitle: 'QQ' }, { turnId: 7 });
  assert.equal(lRepro.checkEscalation('s', { action: 'set_value', isDesktopWrite: true, targetApp: 'qq', turnId: 7 }).escalated, false);
  assert.equal(lRepro.checkEscalation('s', { action: 'set_value', isDesktopWrite: true, targetApp: 'qqnt', turnId: 7 }).escalated, false);

  // IM vs email title classification stays accurate: QQ邮箱 stays email_client!
  assert.equal(classifyExternalDesktopProcess('', 'QQ邮箱 - 收件箱').category, 'email_client');
  assert.equal(classifyExternalDesktopProcess('qq.exe', 'QQ').category, 'im_chat');
  assert.equal(classifyExternalDesktopProcess('qqnt.exe', 'QQ').category, 'im_chat');
}

// ============================================================================
// 2. Numeric turn ordering (9->10, 99->100, late 10->9) & host bridge sync
// ============================================================================
{
  const ledger = createTaintLedger();
  for (const [prev, next] of [[9, 10], [99, 100]]) {
    const sid = `sess-num-${prev}`;
    ledger.setUserScope(sid, '打开QQ', { turnId: prev });
    ledger.recordDesktopObservation(sid, { processName: 'qq.exe', windowTitle: 'QQ' }, { turnId: prev });
    assert.equal(ledger.checkEscalation(sid, { action: 'set_value', isDesktopWrite: true, targetApp: 'qq', turnId: prev }).escalated, false);

    // Advance numerically prev -> next with empty scope ("继续")
    ledger.setUserScope(sid, '继续', { turnId: next });
    ledger.recordDesktopObservation(sid, { processName: 'qq.exe', windowTitle: 'QQ' }, { turnId: next });
    // Default active turn (no turnId passed) MUST resolve to turn `next` (empty scope -> escalated!)
    const nextEsc = ledger.checkEscalation(sid, { action: 'set_value', isDesktopWrite: true, targetApp: 'qq' });
    assert.equal(nextEsc.escalated, true, `Turn ${prev}->${next} must advance active turn and escalate on '继续'`);
    assert.equal(nextEsc.undeclaredDesktopApp, true);

    // Late arrival of older turn `prev` MUST NOT clear turn `next` taint or rewind activeTurnKey!
    ledger.setUserScope(sid, '打开QQ', { turnId: prev });
    ledger.markTainted(sid, { kind: 'desktop_observation', source: 'late', turnId: prev }, { turnId: prev });
    const stillNext = ledger.checkEscalation(sid, { action: 'set_value', isDesktopWrite: true, targetApp: 'qq' });
    assert.equal(stillNext.escalated, true, `Late turn ${prev} must NOT rewind activeTurnKey from ${next} or clear taint`);
  }

  // Host taint bridge: late turn in syncPreStep must not overwrite persisted taint-scope.json
  const writes = [];
  const bridge = createHostTaintBridge({
    taintLedger: createTaintLedger(),
    taintScopeFile: 'virtual-taint-scope.json',
    writeScopeAsync: async (_f, body) => { writes.push(structuredClone(body)); },
  });
  bridge.syncPreStep({ sessionId: 'hb-1', turn: 10, humanPrompt: '继续' });
  const lateRes = bridge.syncPreStep({ sessionId: 'hb-1', turn: 9, humanPrompt: '打开QQ' });
  assert.equal(lateRes, null, 'Late older turn in host syncPreStep must be ignored');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(writes.at(-1)?.sessions?.['hb-1']?.turnId, 10);
  assert.deepEqual(writes.at(-1)?.sessions?.['hb-1']?.apps, []);
}

// ============================================================================
// 3. Policy title-fallback blocking (missing & empty processName) + host never
// ============================================================================
{
  const ledger = createTaintLedger();
  const sid = 'sess-title-policy';
  ledger.setUserScope(sid, '打开QQ', { turnId: 1 });
  ledger.recordDesktopObservation(sid, { processName: 'qq.exe', windowTitle: 'QQ' }, { turnId: 1 });

  // Verified processName -> allowed
  const okGate = evaluateTaintGate('set_value', { elementId: 'uia:rt:1-2-3', value: 'hello' }, {
    taintLedger: ledger,
    sessionId: sid,
    turnId: 1,
    targetWindow: { processName: 'QQ.exe', title: 'QQ' },
  });
  assert.equal(okGate.escalated, false);

  // Missing processName OR empty processName with QQ/QQ:/qq.com titles -> ALL blocked!
  for (const tw of [
    { title: 'QQ' },
    { title: 'QQ: 123456' },
    { title: 'qq.com' },
    { processName: '', title: 'QQ' },
    { processName: '', title: 'QQ: 123456' },
    { processName: '', title: 'qq.com' },
    { processName: 'notepad.exe', title: 'QQ' },
  ]) {
    const blocked = evaluateTaintGate('set_value', { elementId: 'uia:rt:1-2-3', value: 'hello' }, {
      taintLedger: ledger,
      sessionId: sid,
      turnId: 1,
      targetWindow: tw,
    });
    assert.equal(blocked.escalated, true, `Unverified/mismatched targetWindow ${JSON.stringify(tw)} must NOT bypass QQ scope`);
    assert.equal(blocked.code, TAINT_ESCALATION_CODE);
  }

  // launch_app semantics preserved
  const launchOk = evaluateTaintGate('launch_app', { target: 'QQ.exe' }, {
    taintLedger: ledger,
    sessionId: sid,
    turnId: 1,
  });
  assert.equal(launchOk.escalated, false);

  // Host installHostPolicy: never -> targeted deny + gated cleared; ask -> ask; upstream veto respected
  const mkHost = (policyMode, locale = 'zh-CN', ledgerInst, targetWin) => {
    const hooks = {};
    const ctx = {
      on: (ev, fn) => { hooks[ev] = fn; return () => {}; },
      get: (k) => {
        if (k === 'approval') return policyMode === null ? undefined : { effectivePolicy: () => policyMode };
        if (k === 'sandboxPolicy') return { resolve: () => ({ mode: 'danger-full-access' }) };
        return null;
      },
    };
    const runtime = {
      approvalSecret: 'host-242-secret',
      hostPorts: [],
      taintLedger: ledgerInst,
      taintContextFor: () => ({ sessionId: 's-host', turnId: 2 }),
      targetWindowFor: () => targetWin,
      getLocale: () => locale,
    };
    installHostPolicy(ctx, runtime);
    return {
      hooks,
      restore: () => {},
    };
  };

  const lHost = createTaintLedger();
  lHost.setUserScope('s-host', '继续', { turnId: 2 });
  lHost.recordDesktopObservation('s-host', { processName: 'qq.exe', windowTitle: 'QQ' }, { turnId: 2 });
  const qqWin = { processName: 'QQ.exe', title: 'QQ: SecretChat999' };
  const execCall = {
    name: 'mcp__wincu__windows_computer_use_set_value',
    arguments: { elementId: 'uia:rt:42-900-1', value: 'SecretPayload888' },
    agent: { id: 's-host', session: { id: 's-host' }, phase: { kind: 'running', turn: 2 } },
  };

  for (const [loc, expectedPat] of [
    ['zh-CN', /尚未执行.*关闭审批提示/],
    ['en-US', /not executed.*Approval prompts are disabled/i],
  ]) {
    const h = mkHost('never', loc, lHost, qqWin);
    try {
      const pre = await h.hooks['tools/pre-execute'](execCall, async () => ({ kind: 'allow' }));
      assert.equal(pre.kind, 'deny', `${loc} never must return targeted deny`);
      assert.equal(pre.code, TAINT_ESCALATION_CODE);
      assert.equal(pre.hardGate, true);
      assert.match(pre.reason, expectedPat);
      assert.equal(pre.reason.includes('SecretPayload888'), false, 'Must not leak input value');
      assert.equal(pre.reason.includes('SecretChat999'), false, 'Must not leak chat title');
      // Upstream veto must still win
      const veto = await h.hooks['tools/pre-execute'](execCall, async () => ({ kind: 'deny', reason: 'upstream_veto' }));
      assert.equal(veto.kind, 'deny');
      assert.equal(veto.reason, 'upstream_veto');
      // Because gated.delete(exec) ran, tools/execute MUST still fail closed (no grant minted!)
      await assert.rejects(
        () => h.hooks['tools/execute'](execCall, async () => ({ ok: true })),
        /WCU_TAINT_ESCALATION_APPROVAL/,
      );
    } finally {
      h.restore();
    }
  }

  for (const mode of ['ask', null]) {
    const h = mkHost(mode, 'zh-CN', lHost, qqWin);
    try {
      const pre = await h.hooks['tools/pre-execute'](execCall, async () => ({ kind: 'allow' }));
      assert.equal(pre.kind, 'ask', `policy=${String(mode)} must stay ask`);
      assert.equal(pre.code, TAINT_ESCALATION_CODE);
      assert.equal(pre.hardGate, true);
    } finally {
      h.restore();
    }
  }

  // P2-2: Host never-policy with verified qq.exe declared, but target window lacks processName (title-only):
  //       MUST return targeted unverified-process deny (re-observe/manual), NOT undeclared-app blame or raw title!
  {
    const lUnv = createTaintLedger();
    lUnv.setUserScope('s-host', '打开 qq.exe', { turnId: 2 });
    lUnv.recordDesktopObservation('s-host', { processName: 'qq.exe', windowTitle: 'QQ' }, { turnId: 2 });
    const titleOnlyWin = { title: 'QQ: SYNTHETIC_HOST_242' };
    for (const [loc, pat, forbidPat] of [
      ['zh-CN', /无法核实目标窗口的进程身份.*重新观察/, /指定目标应用/],
      ['en-US', /process identity could not be verified.*Re-observe/i, /Name the target app/i],
    ]) {
      const h = mkHost('never', loc, lUnv, titleOnlyWin);
      try {
        const pre = await h.hooks['tools/pre-execute'](execCall, async () => ({ kind: 'allow' }));
        assert.equal(pre.kind, 'deny', `${loc} unverified-title under never must deny`);
        assert.equal(pre.code, TAINT_ESCALATION_CODE);
        assert.equal(pre.hardGate, true);
        assert.match(pre.reason, pat);
        assert.doesNotMatch(pre.reason, forbidPat);
        assert.equal(pre.reason.includes('SYNTHETIC_HOST_242'), false, 'Host never deny must not leak window title');
        await assert.rejects(
          () => h.hooks['tools/execute'](execCall, async () => ({ ok: true })),
          /WCU_TAINT_ESCALATION_APPROVAL/,
        );
      } finally {
        h.restore();
      }
    }
    const hAsk = mkHost('ask', 'zh-CN', lUnv, titleOnlyWin);
    try {
      const preAsk = await hAsk.hooks['tools/pre-execute'](execCall, async () => ({ kind: 'allow' }));
      assert.equal(preAsk.kind, 'ask', 'unverified-title under interactive ask must remain ask');
    } finally {
      hAsk.restore();
    }
  }

  // buildDesktopV7 & turn-report.mjs alignment
  const dv7 = buildDesktopV7({ backend: 'uia', action: 'set_value', errorCode: TAINT_ESCALATION_CODE });
  assert.equal(dv7.recovery.retryable, false);
  assert.equal(dv7.recovery.suggestedAction, 'request_user_approval_before_retry');

  const taintTurn = {
    sessionId: 's-rep',
    turn: 1,
    steps: [{ index: 1, tool: 'windows_computer_use_set_value', ok: false, errorCode: TAINT_ESCALATION_CODE, error: `${TAINT_ESCALATION_CODE}: blocked` }],
  };
  const repZh = buildOfflineTurnReport(taintTurn, { locale: 'zh' }).html;
  const repEn = buildOfflineTurnReport(taintTurn, { locale: 'en' }).html;
  assert.ok(repZh.includes('外部网页或应用内容'), 'turn-report zh must cover web and app content');
  assert.equal(repZh.includes('跨源网页'), false, 'turn-report zh must not hardcode web-only wording');
  assert.equal(repZh.includes('等待人工确认'), false, 'turn-report zh must not claim waiting for dialog');
  assert.equal(repZh.includes('指定目标'), false, 'shared turn-report zh must stay neutral across non-app taint causes');
  assert.ok(repEn.includes('External web or app content'));
  assert.equal(repEn.includes('Cross-origin page'), false);
  assert.equal(repEn.includes('declared target'), false);
}

// ============================================================================
// 4. Real stdio MCP server E2E: multi-turn snapshot arrival + title spoof + V7
// ============================================================================
const MOCK_PS1 = `param([switch]$Persistent)
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)

function Read-MockState {
  $p = $env:WCU_MOCK_STATE_FILE
  if ($p -and [System.IO.File]::Exists($p)) {
    try {
      $txt = [System.IO.File]::ReadAllText($p, $utf8NoBom)
      if ($txt.Trim()) { return ($txt | ConvertFrom-Json) }
    } catch {}
  }
  return $null
}

function Append-MockLog($action, $argsObj) {
  $lp = $env:WCU_MOCK_LOG_FILE
  if (-not $lp) { return }
  $entry = @{ action = $action; args = $argsObj } | ConvertTo-Json -Depth 12 -Compress
  [System.IO.File]::AppendAllText($lp, $entry + [Environment]::NewLine, $utf8NoBom)
}

[Console]::WriteLine((@{ type = 'ready'; protocol = 1; pid = $PID } | ConvertTo-Json -Compress))

while ($null -ne ($line = [Console]::In.ReadLine())) {
  if (-not $line.Trim()) { continue }
  $req = $line | ConvertFrom-Json
  $action = [string]$req.action
  $a = $req.args
  Append-MockLog $action $a
  $state = Read-MockState
  $result = @{ id = $req.id; ok = $true; action = $action }

  if ($action -eq 'health') {
    $result.inputDesktopAvailable = $true; $result.pid = $PID
  }
  elseif ($action -eq 'disarm_input_hold' -or $action -eq 'release_input') {
    $result.disarmed = $true
  }
  elseif ($action -eq 'list_windows') {
    $winList = New-Object System.Collections.ArrayList
    if ($state -and $null -ne $state.windows) {
      foreach ($w in @($state.windows)) { if ($null -ne $w) { [void]$winList.Add($w) } }
    }
    $result.windows = $winList
  }
  elseif ($action -eq 'tree' -or $action -eq 'accessibility_tree') {
    if ($state -and $null -ne $state.tree) { $result.tree = $state.tree }
    if ($state -and $null -ne $state.windowObservation) { $result.windowObservation = $state.windowObservation }
  }
  elseif ($action -eq 'set_value') {
    $result.elementId = [string]$a.elementId
    $result.verification = 'sent'
  }
  [Console]::WriteLine(($result | ConvertTo-Json -Depth 16 -Compress))
}
`;

async function readMockLog(logPath) {
  try {
    const raw = await (await import('node:fs/promises')).readFile(logPath, 'utf8');
    return raw.split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
  } catch {
    return [];
  }
}

async function stopClient(client) {
  if (!client?.child) return;
  try { client.child.stdin.end(); } catch {}
  const timer = setTimeout(() => { try { client.child.kill(); } catch {} }, 5000);
  if (client.child.exitCode === null) {
    await new Promise(resolve => client.child.once('exit', resolve));
  }
  clearTimeout(timer);
}

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-issue242-'));
try {
  await copyExtensionFixture(tmpRoot);
  await cp(new URL('../mcp', import.meta.url), path.join(tmpRoot, 'mcp'), {
    recursive: true,
    filter: source => !/^FILE_(LOG|INDEX|HISTORY)\./.test(path.basename(String(source))) && !String(source).endsWith('.file-log.lock'),
  });
  await mkdir(path.join(tmpRoot, 'scripts'), { recursive: true });
  const mockPs1Path = path.join(tmpRoot, 'scripts/windows-uia.ps1');
  const statePath = path.join(tmpRoot, 'state.json');
  const logPath = path.join(tmpRoot, 'log.jsonl');
  const controlDir = path.join(tmpRoot, 'control');
  await mkdir(controlDir, { recursive: true });
  const activityFile = path.join(controlDir, 'activity.json');
  const scopeFile = path.join(controlDir, 'taint-scope.json');
  await writeFile(mockPs1Path, MOCK_PS1, 'utf8');

  const setState = async (obj) => writeFile(statePath, JSON.stringify(obj), 'utf8');
  const setActivity = async (sessionId, turn) => writeFile(activityFile, JSON.stringify({
    active: true,
    sessionId,
    turn,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    expiresAt: Date.now() + 120000,
  }), 'utf8');

  const hostBridge = createHostTaintBridge({
    taintLedger: createTaintLedger(),
    taintScopeFile: scopeFile,
    writeScopeAsync: async (f, body) => writeFile(f, JSON.stringify(body), 'utf8'),
  });

  const client = new McpTestClient(process.execPath, [path.join(tmpRoot, 'mcp/server.mjs')], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      WCU_DATA_DIR: tmpRoot,
      WCU_CONTROL_DIR: controlDir,
      WCU_ACTIVITY_FILE: activityFile,
      WCU_TAINT_SCOPE_FILE: scopeFile,
      WCU_APPROVAL_SECRET: 'e2e-issue-242-secret',
      WCU_APPROVAL_LEDGER: path.join(tmpRoot, 'approval-ledger.json'),
      WCU_MOCK_STATE_FILE: statePath,
      WCU_MOCK_LOG_FILE: logPath,
      WCU_TEST_NO_TAKEOVER: '1',
      WINDOWS_CU_POWERSHELL: process.env.WINDOWS_CU_POWERSHELL || process.env.WCU_TEST_PS || 'powershell.exe',
    },
  });

  try {
    await client.init();

    const qqWin = { name: 'QQ', className: 'Chrome_WidgetWin_1', processId: 5100, processName: 'QQ.exe', nativeWindowHandle: 8100 };
    const qqTree = {
      id: 'uia:hwnd:8100',
      depth: 0,
      nativeWindowHandle: 8100,
      processId: 5100,
      className: 'Chrome_WidgetWin_1',
      controlType: 'Window',
      name: 'QQ',
      children: [{ id: 'uia:rt:42-8100-7', depth: 1, processId: 5100, name: '搜索', controlType: 'Edit' }],
    };

    const observeQqAndTryWrite = async (label, expectedDispatches) => {
      await setState({
        windows: [qqWin],
        windowObservation: { hwnd: 8100, processId: 5100, processName: 'QQ.exe', className: 'Chrome_WidgetWin_1', title: 'QQ' },
        tree: qqTree,
      });
      assert.notEqual((await client.call(`${PFX}list_windows`, {})).isError, true);
      assert.notEqual((await client.call(`${PFX}accessibility_tree`, { nativeWindowHandle: 8100 })).isError, true);
      const before = (await readMockLog(logPath)).filter(e => e.action === 'set_value').length;
      const res = await client.call(`${PFX}set_value`, { elementId: 'uia:rt:42-8100-7', nativeWindowHandle: 8100, value: 'PrivateMsg777' });
      const after = (await readMockLog(logPath)).filter(e => e.action === 'set_value').length;
      assert.equal(after - before, expectedDispatches, `${label}: expected ${expectedDispatches} set_value dispatches, got ${after - before} (${res.content?.[0]?.text})`);
      return res;
    };

    // 4a. Multi-turn & snapshot arrival order matrix (A6..A10 + B8 + B1/B2 future/stale)
    // A6: "继续" -> 0 dispatches
    hostBridge.syncPreStep({ sessionId: 'sess-A', turn: 6, humanPrompt: '继续' });
    await new Promise(r => setTimeout(r, 25));
    await setActivity('sess-A', 6);
    const a6Res = await observeQqAndTryWrite('A6 继续', 0);
    assert.equal(a6Res.isError, true);
    assert.match(a6Res.content[0].text, /^WCU_TAINT_ESCALATION_APPROVAL:/);
    assert.match(a6Res.content[0].text, /not executed/i);
    assert.match(a6Res.content[0].text, /Name the target app/i);
    assert.equal(/user rejected|effectivePolicy|policy.*never/i.test(a6Res.content[0].text), false, 'Server must not fabricate host policy or user rejection');
    assert.equal(a6Res.content[0].text.includes('PrivateMsg777'), false, 'Must not echo private input value');
    const a6Payload = JSON.parse(a6Res.content[1].text);
    assert.equal(a6Payload.channel, 'desktop');
    assert.equal(a6Payload.code, TAINT_ESCALATION_CODE);
    assert.equal(a6Payload.suggestedAction, 'request_user_approval_before_retry');
    assert.equal(a6Payload.v7?.backend, 'uia');
    assert.equal(a6Payload.v7?.dispatch, 'not_sent');
    assert.equal(a6Payload.v7?.outcome, 'rejected');
    assert.equal(a6Payload.v7?.recovery?.retryable, false);
    assert.equal(a6Payload.v7?.recovery?.suggestedAction, 'request_user_approval_before_retry');
    assert.equal(a6Payload.recoveryHint, a6Payload.v7?.recovery?.recoveryHint);
    assert.ok((a6Payload.recoveryHint?.length ?? 0) > 0 && a6Payload.recoveryHint.length <= 140);

    // A7: "打开QQ，往测试群里发送123" -> 1 dispatch (natural language QQ works!)
    hostBridge.syncPreStep({ sessionId: 'sess-A', turn: 7, humanPrompt: '打开QQ，往测试群里发送123' });
    await new Promise(r => setTimeout(r, 25));
    await setActivity('sess-A', 7);
    const a7Res = await observeQqAndTryWrite('A7 打开QQ', 1);
    assert.notEqual(a7Res.isError, true);

    // A8 (stale file still holding A7 turnId=7!) -> MUST be 0 dispatches!
    await setActivity('sess-A', 8);
    await observeQqAndTryWrite('A8 继续 (stale A7 file)', 0);

    // A8 (updated to turnId=8, apps=[]) -> MUST be 0 dispatches!
    hostBridge.syncPreStep({ sessionId: 'sess-A', turn: 8, humanPrompt: '继续' });
    await new Promise(r => setTimeout(r, 25));
    await observeQqAndTryWrite('A8 继续 (empty apps=[])', 0);

    // B8 (separate session B, "继续") -> 0 dispatches!
    hostBridge.syncPreStep({ sessionId: 'sess-B', turn: 8, humanPrompt: '继续' });
    await new Promise(r => setTimeout(r, 25));
    await setActivity('sess-B', 8);
    await observeQqAndTryWrite('B8 继续', 0);

    // A9 ("打开记事本") -> 0 dispatches!
    hostBridge.syncPreStep({ sessionId: 'sess-A', turn: 9, humanPrompt: '打开记事本' });
    await new Promise(r => setTimeout(r, 25));
    await setActivity('sess-A', 9);
    await observeQqAndTryWrite('A9 打开记事本', 0);

    // Late stale A7 snapshot manually written back to file during A9 -> MUST be 0 dispatches!
    await writeFile(scopeFile, JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      sessions: { 'sess-A': { origins: [], domains: [], apps: ['qq', 'qqnt'], turnId: 7 } },
    }), 'utf8');
    await observeQqAndTryWrite('A9 after late A7 snapshot', 0);

    // A10 ("继续", numeric 9->10!) -> 0 dispatches!
    hostBridge.syncPreStep({ sessionId: 'sess-A', turn: 10, humanPrompt: '继续' });
    await new Promise(r => setTimeout(r, 25));
    await setActivity('sess-A', 10);
    await observeQqAndTryWrite('A10 继续 (9->10 numeric)', 0);

    // B1 request seeing future B2 qq snapshot -> MUST be 0 dispatches!
    await writeFile(scopeFile, JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      sessions: { 'sess-B-future': { origins: [], domains: [], apps: ['qq', 'qqnt'], turnId: 2 } },
    }), 'utf8');
    await setActivity('sess-B-future', 1);
    await observeQqAndTryWrite('B1 seeing future B2 qq snapshot', 0);
    // Followed by B1 empty snapshot -> still 0 dispatches!
    await writeFile(scopeFile, JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      sessions: { 'sess-B-future': { origins: [], domains: [], apps: [], turnId: 1 } },
    }), 'utf8');
    await observeQqAndTryWrite('B1 empty snapshot', 0);

    // 4b. Unverified title-spoof matrix in real MCP server (Turn 11 grants qq.exe):
    //     Verified QQ.exe -> 1 dispatch; notepad.exe title QQ -> 0; missing processName & "" with QQ / QQ: / qq.com -> 0!
    await writeFile(scopeFile, JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      sessions: { 'sess-title-e2e': { origins: [], domains: [], apps: ['qq'], turnId: 11 } },
    }), 'utf8');
    await setActivity('sess-title-e2e', 11);
    // Observe real QQ.exe first to taint turn 11
    await setState({
      windows: [qqWin],
      windowObservation: { hwnd: 8100, processId: 5100, processName: 'QQ.exe', className: 'Chrome_WidgetWin_1', title: 'QQ' },
      tree: qqTree,
    });
    await client.call(`${PFX}list_windows`, {});
    await client.call(`${PFX}accessibility_tree`, { nativeWindowHandle: 8100 });
    // Real QQ.exe write succeeds (1 dispatch)
    {
      const before = (await readMockLog(logPath)).filter(e => e.action === 'set_value').length;
      const okRes = await client.call(`${PFX}set_value`, { elementId: 'uia:rt:42-8100-7', nativeWindowHandle: 8100, value: 'ok' });
      const after = (await readMockLog(logPath)).filter(e => e.action === 'set_value').length;
      assert.notEqual(okRes.isError, true);
      assert.equal(after - before, 1);
    }

    // Spoofed/missing-process windows MUST ALL get 0 dispatches AND NEVER leak raw window title!
    const spoofWindows = [
      { label: 'notepad.exe titled QQ', win: { name: 'QQ', className: 'Notepad', processId: 5200, processName: 'notepad.exe', nativeWindowHandle: 8201 }, unverified: false },
      { label: 'missing processName titled QQ', win: { name: 'QQ', className: 'OtherWnd', processId: 5202, nativeWindowHandle: 8202 }, unverified: true },
      { label: 'missing processName titled QQ: SYNTHETIC_RECORD_242', win: { name: 'QQ: SYNTHETIC_RECORD_242', className: 'OtherWnd', processId: 5203, nativeWindowHandle: 8203 }, unverified: true },
      { label: 'missing processName titled qq.com', win: { name: 'qq.com', className: 'OtherWnd', processId: 5204, nativeWindowHandle: 8204 }, unverified: true },
      { label: 'empty processName titled QQ', win: { name: 'QQ', className: 'OtherWnd', processId: 5205, processName: '', nativeWindowHandle: 8205 }, unverified: true },
      { label: 'empty processName titled QQ: SYNTHETIC_RECORD_242', win: { name: 'QQ: SYNTHETIC_RECORD_242', className: 'OtherWnd', processId: 5206, processName: '', nativeWindowHandle: 8206 }, unverified: true },
      { label: 'empty processName titled qq.com', win: { name: 'qq.com', className: 'OtherWnd', processId: 5207, processName: '', nativeWindowHandle: 8207 }, unverified: true },
    ];
    await setState({ windows: [qqWin, ...spoofWindows.map(s => s.win)] });
    await client.call(`${PFX}list_windows`, {});
    for (const { label, win, unverified } of spoofWindows) {
      const before = (await readMockLog(logPath)).filter(e => e.action === 'set_value').length;
      const res = await client.call(`${PFX}set_value`, { elementId: `uia:rt:42-${win.nativeWindowHandle}-1`, nativeWindowHandle: win.nativeWindowHandle, value: 'spoof-attempt' });
      const after = (await readMockLog(logPath)).filter(e => e.action === 'set_value').length;
      assert.equal(res.isError, true, `${label}: must fail`);
      assert.equal(after - before, 0, `${label}: must dispatch ZERO set_value`);
      assert.match(res.content[0].text, /^WCU_TAINT_ESCALATION_APPROVAL:/, `${label}: unexpected error ${res.content[0].text}`);
      assert.equal(JSON.stringify(res).includes('SYNTHETIC_RECORD_242'), false, `${label}: must NEVER echo raw window title`);
      if (unverified) {
        assert.equal(/Name the target app/i.test(res.content[0].text), false, `${label}: missing process identity must NOT blame user for not naming app`);
        assert.match(res.content[0].text, /Re-observe/i, `${label}: must advise re-observing or manual completion`);
      }
    }

    // 4c. Non-undeclared-app cause (local confidential source -> QQ) MUST NOT advise "Name the target app"!
    await writeFile(scopeFile, JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      sessions: { 'sess-conf': { origins: [], domains: [], apps: ['qq', 'qqnt'], turnId: 12 } },
    }), 'utf8');
    await setActivity('sess-conf', 12);
    const confWin = { name: '.env - Notepad', className: 'Notepad', processId: 5300, processName: 'notepad.exe', nativeWindowHandle: 8300 };
    await setState({
      windows: [confWin, qqWin],
      windowObservation: { hwnd: 8300, processId: 5300, processName: 'notepad.exe', className: 'Notepad', title: '.env - Notepad' },
      tree: {
        id: 'uia:hwnd:8300',
        depth: 0,
        nativeWindowHandle: 8300,
        processId: 5300,
        controlType: 'Window',
        name: '.env - Notepad',
        children: [{ id: 'uia:rt:42-8300-1', depth: 1, processId: 5300, name: 'Text Editor', value: 'API_KEY=secret', controlType: 'Edit' }],
      },
    });
    await client.call(`${PFX}list_windows`, {});
    await client.call(`${PFX}accessibility_tree`, { nativeWindowHandle: 8300 });
    const confBefore = (await readMockLog(logPath)).filter(e => e.action === 'set_value').length;
    const confRes = await client.call(`${PFX}set_value`, { elementId: 'uia:rt:42-8100-7', nativeWindowHandle: 8100, value: 'forward-data' });
    const confAfter = (await readMockLog(logPath)).filter(e => e.action === 'set_value').length;
    assert.equal(confRes.isError, true, 'Local confidential -> QQ must stay blocked even when QQ is declared');
    assert.equal(confAfter - confBefore, 0);
    assert.match(confRes.content[0].text, /^WCU_TAINT_ESCALATION_APPROVAL:/);
    assert.equal(/Name the target app/i.test(confRes.content[0].text), false, 'Confidential-source block must NOT suggest merely naming the target app');
    const confPayload = JSON.parse(confRes.content[1].text);
    assert.equal(confPayload.v7?.recovery?.suggestedAction, 'request_user_approval_before_retry');
    assert.equal(/Name the target app/i.test(confPayload.v7?.recovery?.recoveryHint ?? ''), false);
  } finally {
    await stopClient(client);
  }
} finally {
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}

console.log(JSON.stringify({
  passed: true,
  suite: 'issue-242-qq-taint-alias-guidance',
  numericTurnOrderingVerified: true,
  titleSpoofBlocked: true,
  hostNeverPolicyVerified: true,
  mcpMultiTurnE2eVerified: true,
}));
