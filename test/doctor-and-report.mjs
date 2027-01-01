// TDD test suite for:
// 1. mcp/doctor.mjs (4-layer diagnostic engine + strict read-only GET vs whitelisted POST op:'fix')
// 2. mcp/turn-report.mjs (Midscene-style single-file offline HTML report, strict CSP, realpath image whitelist, full XSS escaping & redaction)
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DOCTOR_ROUTE,
  buildQuickTroubleshootSummary,
  runFourLayerDoctor,
  createDoctorHttpHandler,
} from '../mcp/doctor.mjs';
import {
  TURN_REPORT_ROUTE,
  buildOfflineTurnReport,
  generateOfflineTurnReportHtml,
  createTurnReportHttpHandler,
} from '../mcp/turn-report.mjs';

assert.equal(DOCTOR_ROUTE, '/dsh-computer-use-win/api/doctor');
assert.equal(TURN_REPORT_ROUTE, '/dsh-computer-use-win/api/turn-report');

const EXPECTED_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

// Minimal valid 1x1 PNG, JPEG, and WEBP binary fixtures (passes magic byte checks).
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);
const TINY_JPG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const TINY_WEBP = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0x14, 0x00, 0x00, 0x00]),
  Buffer.from('WEBPVP8 '),
  Buffer.from([0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
]);

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-doctor-report-test-'));

try {
  // =========================================================================
  // PART 1: 4-Layer Doctor (mcp/doctor.mjs)
  // =========================================================================

  // 1a. All-green healthy 4 layers.
  const okReport = await runFourLayerDoctor({
    desktopBackend: () => ({
      bridgeState: 'connected',
      registeredTools: 26,
      configuredTools: 26,
      uiaOk: true,
      screenshotOk: true,
      controlDirWritable: true,
      elevated: false,
      hasElevatedWindows: false,
    }),
    extensionPipe: () => ({
      enabled: true,
      listener: { state: 'listening' },
      hostStatus: { state: 'connected', host: 'exe', stage: 'connected' },
      secretReadable: true,
      configReadable: true,
    }),
    extensionConnection: () => ({
      enabled: true,
      connected: [{ app: 'edge', extensionVersion: '0.2.0', capabilities: { tabPolicy: 1, handoffSync: 1, sessionPersistence: 1 } }],
      extensionInstalled: true,
    }),
    targetProbe: () => ({
      activeTabs: 2,
      managedBrowserAlive: true,
      managedBrowserStale: false,
      protectedPage: false,
      privacyCurtain: false,
    }),
  });
  assert.equal(okReport.ok, true);
  assert.equal(okReport.overall, 'ok');
  assert.deepEqual(
    okReport.layers.map((l) => [l.index, l.id, l.status]),
    [
      [1, 'desktop_backend', 'ok'],
      [2, 'extension_pipe', 'ok'],
      [3, 'extension_connection', 'ok'],
      [4, 'target_probe', 'ok'],
    ],
  );

  // 1b. Specific diagnostics across all 4 layers:
  // L1 UIPI elevated windows, L2 Win32 Error 5 DACL (#154), L3 custom profile unregistered (#159), L4 stale managed browser (#145).
  const diagReport = await runFourLayerDoctor({
    desktopBackend: {
      bridgeState: 'connected',
      registeredTools: 26,
      configuredTools: 26,
      uiaOk: true,
      screenshotOk: true,
      controlDirWritable: true,
      elevated: false,
      hasElevatedWindows: true,
    },
    extensionPipe: {
      enabled: true,
      listener: { state: 'listening' },
      hostStatus: { state: 'waiting', host: 'exe', stage: 'connect', reason: 'access_denied', win32Error: 5 },
    },
    extensionConnection: {
      enabled: true,
      connected: [],
      customBrowserPath: 'D:\\Portable\\Chrome\\chrome.exe',
      customProfileRegistered: false,
    },
    targetProbe: {
      activeTabs: 0,
      managedBrowserAlive: false,
      managedBrowserStale: true,
    },
  });
  assert.equal(diagReport.overall, 'error');
  assert.equal(diagReport.layers[0].status, 'warn');
  assert.equal(diagReport.layers[0].code, 'UIPI_ELEVATED_WINDOWS');
  assert.equal(diagReport.layers[0].fix, null, 'Must never offer silent elevation fix');
  assert.equal(diagReport.layers[0].askDshPromptKey, 'doctorAskDshUipi');

  assert.equal(diagReport.layers[1].status, 'error');
  assert.equal(diagReport.layers[1].code, 'PIPE_ACCESS_DENIED');
  assert.equal(diagReport.layers[1].facts.win32Error, 5);
  assert.equal(diagReport.layers[1].fix, null);
  assert.doesNotMatch(diagReport.layers[1].detail, /修复|repair/i);
  const denied = { overall: 'error', layers: [diagReport.layers[1]] };
  const brief = buildQuickTroubleshootSummary(denied, { locale: 'zh' });
  assert.match(brief, /同一个普通 Windows 用户/);
  assert.doesNotMatch(brief, /全部通道正常/);
  const unknown = { overall: 'error', layers: [{ ...diagReport.layers[1], code: 'UNKNOWN' }] };
  assert.doesNotMatch(buildQuickTroubleshootSummary(unknown, { locale: 'en' }), /All layers healthy/i);
  for (const field of ['configReadable', 'secretReadable']) {
    const unreadable = await runFourLayerDoctor({
      extensionPipe: { enabled: true, [field]: false, hostStatus: { reason: 'access_denied', win32Error: 5 } },
    }, { locale: 'en' });
    const key = field === 'secretReadable';
    assert.equal(unreadable.layers[1].code, key ? 'PIPE_SECRET_UNREADABLE' : 'NATIVE_HOST_CONFIG_ERROR');
    assert.equal(unreadable.layers[1].askDshPromptKey, key ? 'doctorAskDshPipeSecret' : 'doctorAskDshPipe');
    assert.equal(unreadable.layers[1].fix?.action, 'repair_native_host');
    assert.match(unreadable.layers[1].detail, /repair/i);
  }
  assert.equal(diagReport.layers[1].askDshPromptKey, 'doctorAskDshPipe');

  assert.equal(diagReport.layers[2].status, 'error');
  assert.equal(diagReport.layers[2].code, 'CUSTOM_PROFILE_UNREGISTERED');
  assert.equal(diagReport.layers[2].fix?.action, 'register_custom_browser');
  assert.equal(diagReport.layers[2].askDshPromptKey, 'doctorAskDshExt');
  // Must not leak raw local filesystem path in facts.
  assert.equal(JSON.stringify(diagReport.layers[2].facts).includes('D:\\\\Portable'), false);

  assert.equal(diagReport.layers[3].status, 'error');
  assert.equal(diagReport.layers[3].code, 'MANAGED_BROWSER_STALE');
  assert.equal(diagReport.layers[3].fix?.action, 'evict_dead_browser');
  assert.equal(diagReport.layers[3].askDshPromptKey, 'doctorAskDshTab');

  // 1c. Extension 0.1.2 legacy warn & protected page / privacy curtain warn.
  const warnReport = await runFourLayerDoctor({
    desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
    extensionPipe: { enabled: true, listener: { state: 'listening', errorCode: 'EADDRINUSE' } },
    extensionConnection: { enabled: true, connected: [{ app: 'chrome', version: '0.1.2', capabilities: { tabPolicy: 1 } }] },
    targetProbe: { activeTabs: 1, protectedPage: true, protectedUrlScheme: 'chrome:', privacyCurtain: false },
  });
  assert.equal(warnReport.overall, 'warn');
  assert.equal(warnReport.layers[1].code, 'PIPE_IN_USE');
  assert.equal(warnReport.layers[2].code, 'EXT_VERSION_LEGACY');
  assert.equal(warnReport.layers[3].code, 'TARGET_PROTECTED_PAGE');

  const curtainReport = await runFourLayerDoctor({
    desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
    extensionPipe: { enabled: true, listener: { state: 'listening' } },
    extensionConnection: { enabled: true, connected: [{ app: 'edge', version: '0.2.0', capabilities: { handoffSync: 1 } }] },
    targetProbe: { activeTabs: 1, privacyCurtain: true },
  });
  assert.equal(curtainReport.layers[3].status, 'warn');
  assert.equal(curtainReport.layers[3].code, 'PRIVACY_CURTAIN_ACTIVE');

  // 1d. Strict read-only GET vs explicit POST op:'fix' + whitelist + loopback security.
  let pipeFixed = false;
  let fixCalls = 0;
  const doctorHandler = createDoctorHttpHandler({
    probes: {
      desktopBackend: () => ({ bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true }),
      extensionPipe: () => (pipeFixed
        ? { enabled: true, listener: { state: 'listening' }, hostStatus: { state: 'connected' } }
        : { enabled: true, listener: { state: 'listening' }, hostStatus: { state: 'waiting', reason: 'access_denied', win32Error: 5 } }),
      extensionConnection: () => ({ enabled: true, connected: [{ app: 'edge', version: '0.2.0', capabilities: { handoffSync: 1 } }] }),
      targetProbe: () => ({ activeTabs: 1, managedBrowserAlive: true }),
    },
    fixHandlers: {
      repair_native_host: async () => {
        fixCalls++;
        pipeFixed = true;
        return { repaired: true };
      },
    },
  });

  const doctorServer = http.createServer((req, res) => doctorHandler(req, res));
  await new Promise((resolve) => doctorServer.listen(0, '127.0.0.1', resolve));
  const doctorUrl = `http://127.0.0.1:${doctorServer.address().port}${DOCTOR_ROUTE}`;
  try {
    // Untrusted request (missing x-wcu-request) must return 403.
    assert.equal((await fetch(doctorUrl)).status, 403);
    assert.equal((await fetch(doctorUrl, { headers: { 'x-wcu-request': '1', 'x-forwarded-for': '127.0.0.1' } })).status, 403);

    // GET /api/doctor must be strictly read-only (zero fix calls).
    const g1 = await fetch(doctorUrl, { headers: { 'x-wcu-request': '1' } });
    assert.equal(g1.status, 200);
    assert.equal(g1.headers.get('cache-control'), 'no-store');
    const g1Json = await g1.json();
    assert.equal(g1Json.overall, 'error');
    assert.equal(g1Json.cached, false);
    assert.equal(fixCalls, 0);

    // Second GET hits short cache; ?fresh=1 bypasses cache.
    const g2Json = await (await fetch(doctorUrl, { headers: { 'x-wcu-request': '1' } })).json();
    assert.equal(g2Json.cached, true);
    const g3Json = await (await fetch(`${doctorUrl}?fresh=1`, { headers: { 'x-wcu-request': '1' } })).json();
    assert.equal(g3Json.cached, false);
    assert.equal(fixCalls, 0);

    // POST without op:'fix' or non-whitelisted action or extra keys must be rejected with 400 and zero side effects.
    assert.equal((await fetch(doctorUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ op: 'run', action: 'repair_native_host' }),
    })).status, 400);
    assert.equal((await fetch(doctorUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ op: 'fix', action: 'arbitrary_shell_exec' }),
    })).status, 400);
    assert.equal((await fetch(doctorUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ op: 'fix', action: 'repair_native_host', evil: 1 }),
    })).status, 400);
    assert.equal(fixCalls, 0);

    // Valid whitelisted POST op:'fix' runs fixHandler once and returns refreshed healthy report!
    const fixRes = await fetch(doctorUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ op: 'fix', action: 'repair_native_host', layer: 2 }),
    });
    assert.equal(fixRes.status, 200);
    const fixJson = await fixRes.json();
    assert.equal(fixCalls, 1);
    assert.equal(fixJson.ok, true);
    assert.equal(fixJson.overall, 'ok');
    assert.equal(fixJson.layers[1].status, 'ok');
  } finally {
    await new Promise((resolve) => doctorServer.close(resolve));
  }

  // 1e. Throwing probe must degrade only that layer cleanly without crashing others.
  const thrownReport = await runFourLayerDoctor({
    desktopBackend: () => { throw new Error('Failed reading C:\\Users\\SecretUser\\token.txt'); },
    extensionPipe: { enabled: true, listener: { state: 'listening' } },
    extensionConnection: { enabled: true, connected: [{ app: 'edge', version: '0.2.0' }] },
    targetProbe: { activeTabs: 1 },
  });
  assert.equal(thrownReport.overall, 'error');
  assert.equal(thrownReport.layers[0].code, 'PROBE_FAILED');
  assert.equal(thrownReport.layers[0].askDshPromptKey, 'doctorAskDshProbeFailed');
  assert.equal(thrownReport.layers[0].detail.includes('SecretUser'), false);
  assert.equal(thrownReport.layers[1].status, 'ok');
  assert.equal(thrownReport.layers[2].status, 'ok');
  assert.equal(thrownReport.layers[3].status, 'ok');

  // 1f. Honest L4 authorizedTabCount states (ZH & EN) + L3 hasActiveBrowserTask linkage.
  {
    const baseHealthyProbes = {
      desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
      extensionPipe: { enabled: true, listener: { state: 'listening' } },
      extensionConnection: { enabled: true, connected: [{ app: 'edge', version: '0.2.0', capabilities: { handoffSync: 1 } }] },
    };

    // (i) authorizedTabCount === 0 (activeTabs > 0): never claims "可操作" / "ready"
    for (const activeTabs of [1, 3]) {
      const zhRep = await runFourLayerDoctor({ ...baseHealthyProbes, targetProbe: { activeTabs, authorizedTabCount: 0 } }, { locale: 'zh' });
      assert.equal(zhRep.overall, 'ok');
      assert.equal(zhRep.layers[3].status, 'ok');
      assert.equal(zhRep.layers[3].code, 'OK');
      assert.equal(zhRep.layers[3].facts.activeTabs, activeTabs);
      assert.equal(zhRep.layers[3].facts.authorizedTabCount, 0);
      assert.equal(zhRep.layers[3].summary, `检测到 ${activeTabs} 个标签页（尚未授权）`);
      assert.equal(zhRep.layers[3].detail, '将在浏览器任务需要访问时请求授权');
      assert.doesNotMatch(zhRep.layers[3].summary + zhRep.layers[3].detail, /可操作|已就绪|已授权/);

      const enRep = await runFourLayerDoctor({ ...baseHealthyProbes, targetProbe: { activeTabs, authorizedTabCount: 0 } }, { locale: 'en' });
      assert.equal(enRep.overall, 'ok');
      assert.equal(enRep.layers[3].status, 'ok');
      assert.equal(enRep.layers[3].code, 'OK');
      assert.equal(enRep.layers[3].facts.activeTabs, activeTabs);
      assert.equal(enRep.layers[3].facts.authorizedTabCount, 0);
      assert.equal(enRep.layers[3].summary, `${activeTabs} tab${activeTabs === 1 ? '' : 's'} detected (not yet authorized)`);
      assert.equal(enRep.layers[3].detail, 'Tab authorization will be requested when a browser task needs access.');
      assert.doesNotMatch(enRep.layers[3].summary + enRep.layers[3].detail, /\bready\b|operable/i);
    }

    // (ii) authorizedTabCount === undefined / null: never defaults to activeTabs
    for (const authVal of [undefined, null]) {
      for (const activeTabs of [1, 2]) {
        const targetProbe = authVal === undefined ? { activeTabs } : { activeTabs, authorizedTabCount: null };
        const zhRep = await runFourLayerDoctor({ ...baseHealthyProbes, targetProbe }, { locale: 'zh' });
        assert.equal(zhRep.layers[3].status, 'ok');
        assert.equal(zhRep.layers[3].code, 'OK');
        assert.equal(zhRep.layers[3].facts.activeTabs, activeTabs);
        assert.equal(zhRep.layers[3].facts.authorizedTabCount, null, 'Missing/null authorizedTabCount must never default to activeTabs');
        assert.equal(zhRep.layers[3].summary, `检测到 ${activeTabs} 个标签页`);
        assert.equal(zhRep.layers[3].detail, '');
        assert.doesNotMatch(zhRep.layers[3].summary, /已授权|已就绪|可操作/);

        const enRep = await runFourLayerDoctor({ ...baseHealthyProbes, targetProbe }, { locale: 'en' });
        assert.equal(enRep.layers[3].status, 'ok');
        assert.equal(enRep.layers[3].code, 'OK');
        assert.equal(enRep.layers[3].facts.activeTabs, activeTabs);
        assert.equal(enRep.layers[3].facts.authorizedTabCount, null);
        assert.equal(enRep.layers[3].summary, `${activeTabs} tab${activeTabs === 1 ? '' : 's'} detected`);
        assert.equal(enRep.layers[3].detail, '');
        assert.doesNotMatch(enRep.layers[3].summary, /authorized|ready/i);
      }
    }

    // (iii) authorizedTabCount > 0 (singular/plural + authorizedTabCount < activeTabs detail note)
    for (const { activeTabs, authorizedTabCount, zhSummary, zhDetail, enSummary, enDetail } of [
      { activeTabs: 1, authorizedTabCount: 1, zhSummary: '已授权 1 个标签页', zhDetail: '', enSummary: '1 authorized tab', enDetail: '' },
      { activeTabs: 2, authorizedTabCount: 2, zhSummary: '已授权 2 个标签页', zhDetail: '', enSummary: '2 authorized tabs', enDetail: '' },
      { activeTabs: 3, authorizedTabCount: 1, zhSummary: '已授权 1 个标签页', zhDetail: '共检测到 3 个标签页', enSummary: '1 authorized tab', enDetail: '3 tabs detected in total' },
      { activeTabs: 4, authorizedTabCount: 2, zhSummary: '已授权 2 个标签页', zhDetail: '共检测到 4 个标签页', enSummary: '2 authorized tabs', enDetail: '4 tabs detected in total' },
    ]) {
      const zhRep = await runFourLayerDoctor({ ...baseHealthyProbes, targetProbe: { activeTabs, authorizedTabCount } }, { locale: 'zh' });
      assert.equal(zhRep.layers[3].status, 'ok');
      assert.equal(zhRep.layers[3].facts.activeTabs, activeTabs);
      assert.equal(zhRep.layers[3].facts.authorizedTabCount, authorizedTabCount);
      assert.equal(zhRep.layers[3].summary, zhSummary);
      assert.equal(zhRep.layers[3].detail, zhDetail);

      const enRep = await runFourLayerDoctor({ ...baseHealthyProbes, targetProbe: { activeTabs, authorizedTabCount } }, { locale: 'en' });
      assert.equal(enRep.layers[3].status, 'ok');
      assert.equal(enRep.layers[3].facts.activeTabs, activeTabs);
      assert.equal(enRep.layers[3].facts.authorizedTabCount, authorizedTabCount);
      assert.equal(enRep.layers[3].summary, enSummary);
      assert.equal(enRep.layers[3].detail, enDetail);
    }

    // (iv) L3 hasActiveBrowserTask linkage: false when activeTabs === 0 (idle standby stays healthy),
    // true when real activeTabs > 0 (standby escalates to non-idle warn), and idle connected browser stays ok.
    const standbyIdle = await runFourLayerDoctor({
      desktopBackend: baseHealthyProbes.desktopBackend,
      extensionPipe: baseHealthyProbes.extensionPipe,
      extensionConnection: { enabled: true, connected: false, idleStandby: true },
      targetProbe: { activeTabs: 0 },
    }, { locale: 'zh' });
    assert.equal(standbyIdle.layers[2].code, 'EXT_NOT_CONNECTED');
    assert.equal(standbyIdle.layers[2].healthy, true, 'activeTabs === 0 must keep hasActiveBrowserTask false so standby L3 stays healthy');
    assert.equal(standbyIdle.layers[2].idle, true);
    assert.equal(standbyIdle.layers[2].facts.idle, true);
    assert.equal(standbyIdle.layers[3].code, 'NO_ACTIVE_TAB');
    assert.equal(standbyIdle.layers[3].status, 'ok');
    assert.equal(standbyIdle.layers[3].healthy, true);
    assert.equal(standbyIdle.overall, 'ok');

    const standbyActive = await runFourLayerDoctor({
      desktopBackend: baseHealthyProbes.desktopBackend,
      extensionPipe: baseHealthyProbes.extensionPipe,
      extensionConnection: { enabled: true, connected: false, idleStandby: true },
      targetProbe: { activeTabs: 2 },
    }, { locale: 'zh' });
    assert.equal(standbyActive.layers[2].code, 'EXT_NOT_CONNECTED');
    assert.equal(standbyActive.layers[2].healthy, false, 'Real activeTabs > 0 must flip hasActiveBrowserTask true and exit standby');
    assert.equal(standbyActive.layers[2].idle, false);
    assert.equal(standbyActive.layers[2].facts.idle, false);
    assert.equal(standbyActive.overall, 'warn');

    const connectedIdleZh = await runFourLayerDoctor({ ...baseHealthyProbes, targetProbe: { activeTabs: 0, browserTaskActive: false } }, { locale: 'zh' });
    assert.equal(connectedIdleZh.layers[2].status, 'ok');
    assert.equal(connectedIdleZh.layers[3].code, 'NO_ACTIVE_TAB');
    assert.equal(connectedIdleZh.layers[3].status, 'ok');
    assert.equal(connectedIdleZh.layers[3].healthy, true);
    assert.equal(connectedIdleZh.layers[3].idle, true);
    assert.equal(connectedIdleZh.layers[3].fix, null);
    assert.equal(connectedIdleZh.layers[3].summary, '暂无任务标签页');
    assert.equal(connectedIdleZh.layers[3].detail, '当前无进行中的浏览器任务，有任务时会自动打开或请求授权标签页');
    assert.deepEqual(connectedIdleZh.summaryCounts, { ok: 4, warn: 0, error: 0 });
    assert.equal(connectedIdleZh.overall, 'ok');

    const connectedIdleEn = await runFourLayerDoctor({ ...baseHealthyProbes, targetProbe: { activeTabs: 0, browserTaskActive: false } }, { locale: 'en' });
    assert.equal(connectedIdleEn.layers[3].code, 'NO_ACTIVE_TAB');
    assert.equal(connectedIdleEn.layers[3].status, 'ok');
    assert.equal(connectedIdleEn.layers[3].healthy, true);
    assert.equal(connectedIdleEn.layers[3].idle, true);
    assert.equal(connectedIdleEn.layers[3].fix, null);
    assert.equal(connectedIdleEn.layers[3].summary, 'No active task tabs');
    assert.equal(connectedIdleEn.layers[3].detail, 'No active browser task right now; tabs open or request approval automatically when needed.');
    assert.deepEqual(connectedIdleEn.summaryCounts, { ok: 4, warn: 0, error: 0 });
    assert.equal(connectedIdleEn.overall, 'ok');

    // (v) No cascading L4 warn when L3 is disconnected and no browser task is active;
    //     L4 still honestly warns when browserTaskActive or expectedActiveTab is true (or on real page blockers).
    const disconnectedBaseProbes = {
      desktopBackend: baseHealthyProbes.desktopBackend,
      extensionPipe: baseHealthyProbes.extensionPipe,
      extensionConnection: { enabled: true, connected: false, extensionInstalled: true },
    };

    for (const targetProbe of [{ activeTabs: 0, browserTaskActive: false }, { activeTabs: 0 }]) {
      const discIdleZh = await runFourLayerDoctor({ ...disconnectedBaseProbes, targetProbe }, { locale: 'zh' });
      assert.equal(discIdleZh.layers[2].status, 'warn');
      assert.equal(discIdleZh.layers[2].healthy, false);
      assert.equal(discIdleZh.layers[2].code, 'EXT_NOT_CONNECTED');
      assert.equal(discIdleZh.layers[3].code, 'NO_ACTIVE_TAB');
      assert.equal(discIdleZh.layers[3].status, 'ok');
      assert.equal(discIdleZh.layers[3].healthy, true);
      assert.equal(discIdleZh.layers[3].idle, true);
      assert.equal(discIdleZh.layers[3].facts.idle, true);
      assert.equal(discIdleZh.layers[3].fix, null);
      assert.equal(discIdleZh.layers[3].summary, '暂无任务标签页');
      assert.equal(discIdleZh.layers[3].detail, '等待浏览器连接后，有任务时会自动打开或请求授权标签页');
      assert.deepEqual(discIdleZh.summaryCounts, { ok: 3, warn: 1, error: 0 });
      assert.equal(discIdleZh.overall, 'warn');

      const discIdleEn = await runFourLayerDoctor({ ...disconnectedBaseProbes, targetProbe }, { locale: 'en' });
      assert.equal(discIdleEn.layers[2].status, 'warn');
      assert.equal(discIdleEn.layers[2].healthy, false);
      assert.equal(discIdleEn.layers[3].code, 'NO_ACTIVE_TAB');
      assert.equal(discIdleEn.layers[3].status, 'ok');
      assert.equal(discIdleEn.layers[3].healthy, true);
      assert.equal(discIdleEn.layers[3].idle, true);
      assert.equal(discIdleEn.layers[3].facts.idle, true);
      assert.equal(discIdleEn.layers[3].fix, null);
      assert.equal(discIdleEn.layers[3].summary, 'No active task tabs');
      assert.equal(discIdleEn.layers[3].detail, 'Waiting for a browser connection; tabs open or request approval automatically when needed.');
      assert.deepEqual(discIdleEn.summaryCounts, { ok: 3, warn: 1, error: 0 });
      assert.equal(discIdleEn.overall, 'warn');
    }

    for (const activeFlag of [{ browserTaskActive: true }, { expectedActiveTab: true }]) {
      const discActiveZh = await runFourLayerDoctor({ ...disconnectedBaseProbes, targetProbe: { activeTabs: 0, ...activeFlag } }, { locale: 'zh' });
      assert.equal(discActiveZh.layers[3].code, 'NO_ACTIVE_TAB');
      assert.equal(discActiveZh.layers[3].status, 'warn');
      assert.equal(discActiveZh.layers[3].healthy, false);
      assert.equal(discActiveZh.layers[3].idle, false);
      assert.equal(discActiveZh.layers[3].fix, null, 'Non-idle L4 blocked by disconnected L3 hides probe_target_page');
      assert.equal(discActiveZh.layers[3].askDshPromptKey, 'doctorAskDshTabBlockedExt');
      assert.match(discActiveZh.layers[3].detail, /第 3 项/);
      assert.deepEqual(discActiveZh.summaryCounts, { ok: 2, warn: 2, error: 0 });
      assert.equal(discActiveZh.overall, 'warn');

      const connActiveEn = await runFourLayerDoctor({ ...baseHealthyProbes, targetProbe: { activeTabs: 0, ...activeFlag } }, { locale: 'en' });
      assert.equal(connActiveEn.layers[3].code, 'NO_ACTIVE_TAB');
      assert.equal(connActiveEn.layers[3].status, 'warn');
      assert.equal(connActiveEn.layers[3].healthy, false);
      assert.equal(connActiveEn.layers[3].idle, false);
      assert.equal(connActiveEn.layers[3].fix?.action, 'probe_target_page');
      assert.equal(connActiveEn.layers[3].askDshPromptKey, 'doctorAskDshTab');
      assert.match(connActiveEn.layers[3].detail, /Open a regular web page in the connected browser/);
      assert.doesNotMatch(connActiveEn.layers[3].detail, /No task tab detected/i);
      assert.deepEqual(connActiveEn.summaryCounts, { ok: 3, warn: 1, error: 0 });
      assert.equal(connActiveEn.overall, 'warn');
    }

    // Real page-level blockers still report warn even with activeTabs: 0 and disconnected L3.
    for (const [blocker, expectedCode] of [
      [{ protectedPage: true, protectedUrlScheme: 'edge:' }, 'TARGET_PROTECTED_PAGE'],
      [{ privacyCurtain: true }, 'PRIVACY_CURTAIN_ACTIVE'],
      [{ signInPolicyPending: true }, 'SIGNIN_POLICY_PENDING'],
    ]) {
      const blockedRep = await runFourLayerDoctor({ ...disconnectedBaseProbes, targetProbe: { activeTabs: 0, ...blocker } }, { locale: 'zh' });
      assert.equal(blockedRep.layers[3].status, 'warn');
      assert.equal(blockedRep.layers[3].healthy, false);
      assert.equal(blockedRep.layers[3].code, expectedCode);
    }
  }

  // =========================================================================
  // PART 2: Single-File Offline HTML Turn Report (mcp/turn-report.mjs)
  // =========================================================================

  const allowedDir = path.join(root, 'allowed-shots');
  const outsideDir = path.join(root, 'outside-secret');
  await mkdir(allowedDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const validPng = path.join(allowedDir, 'step1.png');
  const validJpg = path.join(allowedDir, 'step2.jpg');
  const validWebp = path.join(allowedDir, 'step3.webp');
  const fakePng = path.join(allowedDir, 'fake.png');
  const svgFile = path.join(allowedDir, 'evil.svg');
  const outsidePng = path.join(outsideDir, 'leak.png');

  await writeFile(validPng, TINY_PNG);
  await writeFile(validJpg, TINY_JPG);
  await writeFile(validWebp, TINY_WEBP);
  await writeFile(fakePng, 'NOT_A_PNG_SECRET_PAYLOAD_9999');
  await writeFile(svgFile, '<svg onload="alert(1)"></svg>');
  await writeFile(outsidePng, TINY_PNG);

  // Attempt symlink attack inside allowedDir pointing to outsidePng (if OS allows symlinks).
  const symlinkPng = path.join(allowedDir, 'symlink-escape.png');
  let symlinkCreated = false;
  try {
    await symlink(outsidePng, symlinkPng, 'file');
    symlinkCreated = true;
  } catch { /* unprivileged Windows without Dev Mode */ }

  const turnData = {
    sessionId: 'sess_report_1',
    turnId: 'turn_42',
    title: 'Checkout </style><script>alert("xss-title")</script> Bearer eyJhbGciOiJIUzI1NiJ9.payloadsecret123.sigsecret456',
    calls: [
      {
        id: 'c1',
        name: 'mcp__wincu__windows_computer_use_click',
        args: { browserTab: 't1', elementId: 't1:42', password: 'Hunter2Password!', text: 'secret text' },
        receipt: {
          verification: 'observed',
          durationMs: 420,
          deliveredTo: {
            origin: 'https://admin:UrlSecretPass@pay.example.com/checkout?token=QUERY_LEAK_TOKEN&password=URL_PASS_LEAK',
            title: '<img src=x onerror=alert("img-xss")> Cookie: sid=COOKIE_SECRET_VALUE',
          },
          element: { name: 'Submit " onclick="alert(9)', rect: { x: 200, y: 100, w: 120, h: 40 } },
          viewport: { width: 1000, height: 500 },
          clickPoint: { x: 260, y: 120 },
          screenshot: { path: validPng },
          changesSummary: 'Saved ok; Authorization: Bearer SUPER_SECRET_BEARER_TOKEN_12345',
        },
      },
      {
        id: 'c2',
        name: 'windows_computer_use_type_text',
        args: { browserTab: 't1', text: 'api_key=sk-live-secret-0123456789abcdef' },
        receipt: {
          verification: 'sent',
          durationMs: 180,
          deliveredTo: { origin: 'javascript:alert(1)', title: 'Form' },
          screenshot: { path: validJpg },
        },
      },
      {
        id: 'c3',
        name: 'windows_computer_use_snapshot',
        args: { browserTab: 't1' },
        receipt: {
          verification: 'unconfirmed',
          durationMs: 910,
          screenshot: { path: validWebp },
          error: 'Timeout reading C:\\Users\\VictimUser\\Documents\\private.txt password=ERROR_PASS_LEAK',
        },
      },
      {
        id: 'c4',
        name: 'windows_computer_use_click',
        privacyCurtain: true,
        receipt: {
          verification: 'blocked',
          durationMs: 15,
          screenshot: { path: validPng }, // MUST NOT embed during privacy curtain!
          error: 'WCU_PRIVACY_CURTAIN_ACTIVE',
        },
      },
      // Adversarial image path steps (must NEVER be embedded!):
      {
        id: 'c5',
        name: 'windows_computer_use_screenshot',
        receipt: { verification: 'blocked', durationMs: 10, screenshot: { path: path.join(allowedDir, '..', 'outside-secret', 'leak.png') } },
      },
      {
        id: 'c6',
        name: 'windows_computer_use_screenshot',
        receipt: { verification: 'blocked', durationMs: 10, screenshot: { path: 'C:\\Windows\\win.ini' } },
      },
      {
        id: 'c7',
        name: 'windows_computer_use_screenshot',
        receipt: { verification: 'blocked', durationMs: 10, screenshot: { path: fakePng } },
      },
      {
        id: 'c8',
        name: 'windows_computer_use_screenshot',
        receipt: { verification: 'blocked', durationMs: 10, screenshot: { path: svgFile } },
      },
      ...(symlinkCreated ? [{
        id: 'c9',
        name: 'windows_computer_use_screenshot',
        receipt: { verification: 'blocked', durationMs: 10, screenshot: { path: symlinkPng } },
      }] : []),
    ],
  };

  const html = generateOfflineTurnReportHtml(turnData, { allowedImageDirs: [allowedDir] });
  assert.equal(typeof html, 'string');
  assert.ok(html.startsWith('<!DOCTYPE html>'));

  // Exact CSP header requirement.
  assert.ok(
    html.includes(`<meta http-equiv="Content-Security-Policy" content="${EXPECTED_CSP}">`),
    'Must contain exact strict zero-script zero-network CSP meta tag',
  );

  // Zero script tags & zero external network references.
  assert.doesNotMatch(html, /<script\b/i, 'Zero <script> tags allowed');
  assert.doesNotMatch(html, /<(?:img|link|iframe|object|embed|audio|video|source)\b[^>]*\b(?:src|href)\s*=\s*["']?https?:/i, 'Zero external network assets');
  assert.doesNotMatch(html, /<img\s+src=x\s+onerror=/i, 'Malicious <img onerror> must be escaped');
  assert.doesNotMatch(html, /javascript:\s*alert/i, 'javascript: scheme must be neutralized');
  assert.doesNotMatch(html, /<\/style><script>/i, '</style><script> breakout must be escaped');

  // Verify embedded images: exactly 3 valid images (png, jpg, webp) and ZERO from privacyCurtain or adversarial paths.
  const embeddedDataUris = html.match(/src="data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+"/g) ?? [];
  assert.equal(embeddedDataUris.length, 3, `Expected exactly 3 valid embedded images, got ${embeddedDataUris.length}`);
  assert.ok(html.includes('data:image/png;base64,'));
  assert.ok(html.includes('data:image/jpeg;base64,'));
  assert.ok(html.includes('data:image/webp;base64,'));
  assert.equal(html.includes('data:image/svg+xml'), false);
  assert.equal(html.includes(Buffer.from('NOT_A_PNG_SECRET_PAYLOAD_9999').toString('base64')), false);

  // Verify all 4 terminal tags & relative target bounding box highlight (200/1000=20%, 100/500=20%, 120/1000=12%, 40/500=8%).
  for (const tag of ['observed', 'sent', 'unconfirmed', 'blocked']) {
    assert.ok(html.includes(`data-status="${tag}"`), `Must include terminal status badge for ${tag}`);
  }
  assert.match(html, /left:\s*20(?:\.00)?%/);
  assert.match(html, /top:\s*20(?:\.00)?%/);
  assert.match(html, /width:\s*12(?:\.00)?%/);
  assert.match(html, /height:\s*8(?:\.00)?%/);

  // Mandatory redaction: ZERO sensitive tokens/passwords/cookies/paths leaked!
  const forbiddenLeaks = [
    'Hunter2Password!',
    'UrlSecretPass',
    'QUERY_LEAK_TOKEN',
    'URL_PASS_LEAK',
    'COOKIE_SECRET_VALUE',
    'SUPER_SECRET_BEARER_TOKEN_12345',
    'payloadsecret123',
    'sigsecret456',
    'sk-live-secret-0123456789abcdef',
    'ERROR_PASS_LEAK',
    'VictimUser',
    'private.txt',
    'NOT_A_PNG_SECRET_PAYLOAD_9999',
  ];
  for (const secret of forbiddenLeaks) {
    assert.equal(html.includes(secret), false, `Report HTML must never leak secret: ${secret}`);
  }

  // Omitting allowedImageDirs must fail closed and embed zero images from disk.
  const noDirsHtml = generateOfflineTurnReportHtml(turnData);
  assert.equal((noDirsHtml.match(/src="data:image\//g) ?? []).length, 0, 'Empty allowedImageDirs must embed zero images');

  // HTTP handler for POST /api/turn-report.
  const reportOutDir = path.join(root, 'reports-out');
  const reportHandler = createTurnReportHttpHandler({
    allowedImageDirs: [allowedDir],
    outDir: reportOutDir,
  });
  const reportServer = http.createServer((req, res) => reportHandler(req, res));
  await new Promise((resolve) => reportServer.listen(0, '127.0.0.1', resolve));
  const reportUrl = `http://127.0.0.1:${reportServer.address().port}${TURN_REPORT_ROUTE}`;
  try {
    assert.equal((await fetch(reportUrl, { method: 'POST' })).status, 403, 'Untrusted request rejected');
    assert.equal((await fetch(reportUrl, { method: 'GET', headers: { 'x-wcu-request': '1' } })).status, 405, 'GET rejected');
    assert.equal((await fetch(reportUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ sessionId: 's1', format: 'pdf', calls: [] }),
    })).status, 400, 'Non-html format rejected');
    assert.equal((await fetch(reportUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ sessionId: 's1', format: 'html', calls: [], unexpectedKey: true }),
    })).status, 400, 'Unexpected keys rejected');

    const postRep = await fetch(reportUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ sessionId: 'sess_report_1', turnId: 'turn_42', format: 'html', calls: turnData.calls.slice(0, 2) }),
    });
    assert.equal(postRep.status, 200);
    assert.equal(postRep.headers.get('cache-control'), 'no-store');
    const repJson = await postRep.json();
    assert.equal(repJson.ok, true);
    assert.equal(repJson.format, 'html');
    assert.equal(repJson.stepCount, 2);
    assert.equal(repJson.embeddedScreenshots, 2);
    assert.ok(repJson.filePath && repJson.filePath.startsWith(reportOutDir));
    const savedHtml = await readFile(repJson.filePath, 'utf8');
    assert.ok(savedHtml.includes(EXPECTED_CSP));
    assert.equal(repJson.canOpenInBrowser, false, 'Without openReport callback, canOpenInBrowser is false');

    // Without openReport configured, op:'open' returns 501.
    assert.equal((await fetch(reportUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ op: 'open', fileName: repJson.fileName }),
    })).status, 501, 'op:open without openReport must return 501');

    // Invalid/traversal filenames are rejected with 400.
    assert.equal((await fetch(reportUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ op: 'open', fileName: '../secret.html' }),
    })).status, 400, 'Path traversal fileName must be rejected with 400');
  } finally {
    await new Promise((resolve) => reportServer.close(resolve));
  }

  // HTTP handler with openReport callback: canOpenInBrowser=true and op:'open' opens real saved report.
  const openedReports = [];
  const openableHandler = createTurnReportHttpHandler({
    allowedImageDirs: [allowedDir],
    outDir: reportOutDir,
    openReport: async ({ fileName, filePath }) => {
      openedReports.push({ fileName, filePath });
      return true;
    },
  });
  const openableServer = http.createServer((req, res) => openableHandler(req, res));
  await new Promise((resolve) => openableServer.listen(0, '127.0.0.1', resolve));
  const openableUrl = `http://127.0.0.1:${openableServer.address().port}${TURN_REPORT_ROUTE}`;
  try {
    const expRes = await fetch(openableUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ sessionId: 'sess_open_1', turnId: 'turn_99', format: 'html', calls: turnData.calls.slice(0, 1) }),
    });
    assert.equal(expRes.status, 200);
    const expJson = await expRes.json();
    assert.equal(expJson.canOpenInBrowser, true);

    const openOk = await fetch(openableUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ op: 'open', fileName: expJson.fileName }),
    });
    assert.equal(openOk.status, 200);
    const openJson = await openOk.json();
    assert.equal(openJson.ok, true);
    assert.equal(openJson.opened, true);
    assert.equal(openedReports.length, 1);
    assert.equal(openedReports[0].fileName, expJson.fileName);

    const openMissing = await fetch(openableUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
      body: JSON.stringify({ op: 'open', fileName: 'wincu-report-20990101-000000.html' }),
    });
    assert.equal(openMissing.status, 404);
  } finally {
    await new Promise((resolve) => openableServer.close(resolve));
  }

  // Regression: succeeded wait / experience / recipe steps report as observed (not unconfirmed),
  // and nested pre-described placeholders / safe schema enums must not be double-masked (<4 chars> -> <9 chars>).
  const localMetaReport = buildOfflineTurnReport({
    sessionId: 'sess-report-reg',
    turn: 1,
    locale: 'zh',
    steps: [
      {
        index: 1,
        tool: 'batch',
        ok: true,
        lane: 'desktop',
        args: { experience: { operation: 'list' }, plan: ['<12 chars>', '<11 chars>'] },
        message: { content: [{ type: 'text', text: JSON.stringify({ action: 'experience', ok: true, apps: [] }) }] },
      },
      {
        index: 2,
        tool: 'batch',
        ok: true,
        lane: 'browser',
        args: { recipe: { op: 'list' } },
        message: { content: [{ type: 'text', text: JSON.stringify({ action: 'recipe', op: 'list', ok: true, recipes: [] }) }] },
      },
      {
        index: 3,
        tool: 'click',
        ok: true,
        lane: 'browser',
        args: { elementId: 't1:15', expectEffect: { kind: 'url_change', timeoutMs: 15000 } },
        v7: { v: 1, backend: 'extension_020', dispatch: 'sent', outcome: 'confirmed' },
      },
      {
        index: 4,
        tool: 'wait',
        ok: true,
        lane: 'browser',
        args: { ms: 2500 },
        message: { content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'wait', milliseconds: 2500 }) }] },
      },
    ],
  }, { allowedImageDirs: [allowedDir] });
  assert.equal(localMetaReport.statusCounts.observed, 4, 'succeeded experience/recipe/wait/confirmed click must all be observed');
  assert.equal(localMetaReport.statusCounts.unconfirmed, 0, 'must not mark succeeded local metadata/wait steps as unconfirmed');
  assert.match(localMetaReport.html, /&quot;op&quot;:\s*&quot;list&quot;/, 'harmless schema enum op:"list" must stay readable');
  assert.match(localMetaReport.html, /&quot;kind&quot;:\s*&quot;url_change&quot;/, 'harmless schema enum expectEffect.kind must stay readable');
  assert.match(localMetaReport.html, /&lt;12 chars&gt;/, 'pre-described nested plan placeholder must not be double-masked to <10 chars>');

  // Regression (Fix #5): succeeded read-only observations & completed batch without v7 map to observed,
  // while explicit verification:'unconfirmed' and failed/aborted batch preserve unconfirmed/blocked.
  const obsAndBatchReport = buildOfflineTurnReport({
    sessionId: 'sess-report-obs-batch',
    turn: 1,
    locale: 'zh',
    steps: [
      { index: 1, tool: 'snapshot', ok: true, lane: 'desktop', message: { content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'snapshot' }) }] } },
      { index: 2, tool: 'accessibility_tree', ok: true, lane: 'desktop', message: { content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'tree' }) }] } },
      { index: 3, tool: 'screenshot', ok: true, lane: 'desktop', message: { content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'screenshot' }) }] } },
      { index: 4, tool: 'find', ok: true, lane: 'desktop', message: { content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'find', matches: [] }) }] } },
      { index: 5, tool: 'element_info', ok: true, lane: 'desktop', message: { content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'element_info' }) }] } },
      { index: 6, tool: 'ocr', ok: true, lane: 'desktop', message: { content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'ocr', lines: [] }) }] } },
      { index: 7, tool: 'wait_for', ok: true, lane: 'desktop', message: { content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'wait_for', matched: true }) }] } },
      { index: 8, tool: 'batch', ok: true, lane: 'desktop', message: { content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'batch', stopReason: 'completed', completed: 2 }) }] } },
      { index: 9, tool: 'click', ok: true, lane: 'desktop', verification: 'unconfirmed', message: { content: [{ type: 'text', text: JSON.stringify({ ok: true, verification: 'unconfirmed' }) }] } },
      { index: 10, tool: 'batch', ok: false, lane: 'desktop', message: { content: [{ type: 'text', text: JSON.stringify({ ok: false, action: 'batch', stopReason: 'newWindow' }) }] } },
    ],
  }, { allowedImageDirs: [allowedDir] });
  assert.equal(obsAndBatchReport.statusCounts.observed, 8, 'all 7 read-only observation tools + completed batch must classify as observed');
  assert.equal(obsAndBatchReport.statusCounts.unconfirmed, 1, 'explicit verification:unconfirmed must stay unconfirmed');
  assert.equal(obsAndBatchReport.statusCounts.blocked, 1, 'aborted batch ok:false must classify as blocked');

  // Regression (W3c): filterStatusLabels alignment, local non-action step badge (wait/experience/recipe/batch -> Confirmed),
  // legacy verification:'observed' preserved as Observed, decoupled <title> vs <h1>, and double-conjunction normalization.
  {
    assert.ok(
      localMetaReport.html.includes('<label for="wcu-f-observed">已确认 (4)</label>'),
      'Top filter button for observed must display 已确认 (N) aligned with step cards',
    );
    assert.ok(
      localMetaReport.html.includes('<label for="wcu-f-blocked">已阻断 (0)</label>'),
      'Top filter button for blocked must remain 已阻断 (N)',
    );
    for (const stepNo of [1, 2, 3, 4]) {
      const cardMatch = new RegExp(`<article id="step-${stepNo}"[\\s\\S]*?<\\/article>`).exec(localMetaReport.html);
      assert.ok(cardMatch, `Missing step-${stepNo} card in localMetaReport`);
      assert.ok(cardMatch[0].includes('>已确认<'), `Step #${stepNo} (${stepNo === 4 ? 'wait' : 'local/confirmed'}) must display 已确认`);
      assert.equal(cardMatch[0].includes('已观测确认'), false, `Step #${stepNo} without explicit verification:'observed' must not display 已观测确认`);
    }

    const mixedBadgeTurn = {
      sessionId: 'sess-w3c-ux',
      turnId: '7',
      title: '检查了操作结果，并读取了界面控件，并查看了屏幕',
      calls: [
        {
          tool: 'wait',
          ok: true,
          lane: 'browser',
          args: { ms: 1500 },
          message: { content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'wait', milliseconds: 1500 }) }] },
        },
        {
          tool: 'wait_for',
          ok: true,
          lane: 'browser',
          verification: 'observed',
        },
      ],
    };

    const zhMix = buildOfflineTurnReport(mixedBadgeTurn, { locale: 'zh' });
    assert.ok(zhMix.html.includes('<label for="wcu-f-observed">已确认 (2)</label>'));
    assert.ok(zhMix.html.includes('<label for="wcu-f-blocked">已阻断 (0)</label>'));
    const zhStep1 = /<article id="step-1"[\s\S]*?<\/article>/.exec(zhMix.html)?.[0] ?? '';
    const zhStep2 = /<article id="step-2"[\s\S]*?<\/article>/.exec(zhMix.html)?.[0] ?? '';
    assert.ok(zhStep1.includes('>已确认<'), 'wait without verification:"observed" must render 已确认');
    assert.equal(zhStep1.includes('已观测确认'), false, 'wait must not render 已观测确认');
    assert.ok(zhStep2.includes('>已观测确认<'), 'wait_for with explicit verification:"observed" must still render 已观测确认');

    const zhTitleTag = /<title>([^<]*)<\/title>/.exec(zhMix.html)?.[1] ?? '';
    const zhH1Tag = /<h1>([^<]*)<\/h1>/.exec(zhMix.html)?.[1] ?? '';
    assert.equal(zhH1Tag, '检查了操作结果、读取了界面控件，并查看了屏幕', 'h1 must normalize double ，并...，并... and omit default prefix');
    assert.equal(zhTitleTag, '检查了操作结果、读取了界面控件，并查看了屏幕 · DSH 电脑操作回合报告', '<title> must decouple cleanly from <h1>');
    assert.notEqual(zhTitleTag, zhH1Tag, '<title> and <h1> must be decoupled');
    assert.doesNotMatch(zhMix.html, /，并[^。！？；\n]*，并/, 'Report HTML must never contain double Chinese conjunction ，并...，并...');

    // Prefix already present in incoming title must not duplicate in <title> or awkwardly repeat in <h1>.
    const prefixedRep = buildOfflineTurnReport({
      sessionId: 'sess-w3c-prefix',
      turnId: '8',
      title: 'DSH 电脑操作回合报告 · 检查了操作结果，并读取了界面控件，并查看了屏幕',
      calls: mixedBadgeTurn.calls,
    }, { locale: 'zh' });
    assert.equal(/<h1>([^<]*)<\/h1>/.exec(prefixedRep.html)?.[1], '检查了操作结果、读取了界面控件，并查看了屏幕');
    const prefTitle = /<title>([^<]*)<\/title>/.exec(prefixedRep.html)?.[1] ?? '';
    assert.equal(prefTitle, '检查了操作结果、读取了界面控件，并查看了屏幕 · DSH 电脑操作回合报告');
    assert.equal(prefTitle.split('DSH 电脑操作回合报告').length - 1, 1, '<title> must never duplicate default report prefix');

    // English parity: filterStatusLabels Confirmed/Blocked, wait Confirmed vs wait_for Observed, decoupled <title>/<h1>.
    const enMix = buildOfflineTurnReport({
      sessionId: 'sess-w3c-en',
      turnId: '9',
      title: 'Checked the result, then Read interface controls, then Viewed the screen',
      calls: mixedBadgeTurn.calls,
    }, { locale: 'en' });
    assert.ok(enMix.html.includes('<label for="wcu-f-observed">Confirmed (2)</label>'));
    assert.ok(enMix.html.includes('<label for="wcu-f-blocked">Blocked (0)</label>'));
    const enStep1 = /<article id="step-1"[\s\S]*?<\/article>/.exec(enMix.html)?.[0] ?? '';
    const enStep2 = /<article id="step-2"[\s\S]*?<\/article>/.exec(enMix.html)?.[0] ?? '';
    assert.ok(enStep1.includes('>Confirmed<'), 'EN wait without explicit verification:"observed" must render Confirmed');
    assert.ok(enStep2.includes('>Observed<'), 'EN wait_for with verification:"observed" must still render Observed');
    assert.equal(/<h1>([^<]*)<\/h1>/.exec(enMix.html)?.[1], 'Checked the result, Read interface controls, then Viewed the screen');
    assert.equal(
      /<title>([^<]*)<\/title>/.exec(enMix.html)?.[1],
      'Checked the result, Read interface controls, then Viewed the screen · DSH Computer Use Turn Report',
    );

    // Default untitled turn still decouples <title> (includes turn label) from <h1> cleanly.
    const untitledEn = buildOfflineTurnReport({
      sessionId: 'sess-w3c-untitled',
      turnId: '12',
      calls: mixedBadgeTurn.calls,
    }, { locale: 'en' });
    assert.equal(/<h1>([^<]*)<\/h1>/.exec(untitledEn.html)?.[1], 'DSH Computer Use Turn Report');
    assert.equal(/<title>([^<]*)<\/title>/.exec(untitledEn.html)?.[1], 'DSH Computer Use Turn Report · Turn 12');
  }

  // Regression (R2 P1-3): Turn-level `turnBatchContinuation` must respect `privacyCurtain`
  // both when `turnData.privacyCurtain === true` and when all steps in the turn have `privacyCurtain === true`.
  {
    for (const locale of ['zh', 'en']) {
      // 1. turnData.privacyCurtain === true suppresses turnBatchContinuation strip & count
      const turnCurtainRep = buildOfflineTurnReport({
        sessionId: 'sess-p1-3-turn',
        turnId: '1',
        locale,
        privacyCurtain: true,
        batchContinuation: {
          resumeFromStep: 3,
          remainingCount: 4,
          reason: 'SECRET_TURN_CURTAIN_CONTINUATION_SHOULD_NOT_LEAK',
        },
        calls: [
          { index: 1, tool: 'click', ok: true, lane: 'browser' },
        ],
      }, { locale });
      assert.equal(
        turnCurtainRep.html.includes('data-wcu-batch-continuation-strip'),
        false,
        `${locale}: turnData.privacyCurtain=true must suppress data-wcu-batch-continuation-strip`,
      );
      assert.equal(
        turnCurtainRep.html.includes('SECRET_TURN_CURTAIN_CONTINUATION_SHOULD_NOT_LEAK'),
        false,
        `${locale}: turnData.privacyCurtain=true must not leak turnBatchContinuation summary`,
      );
      assert.equal(
        turnCurtainRep.batchContinuationCount,
        undefined,
        `${locale}: turnData.privacyCurtain=true must not contribute to batchContinuationCount`,
      );

      // 2. All steps having privacyCurtain === true (via flag or kind:'privacy_curtain') suppresses turnBatchContinuation
      const allStepsCurtainRep = buildOfflineTurnReport({
        sessionId: 'sess-p1-3-all-steps',
        turnId: '2',
        locale,
        telemetry: {
          batchContinuation: {
            resumeFromStep: 2,
            remainingCount: 5,
            reason: 'SECRET_ALL_STEPS_CURTAIN_CONT',
          },
        },
        calls: [
          {
            index: 1,
            tool: 'type_text',
            lane: 'browser',
            privacyCurtain: true,
            batchContinuation: { resumeFromStep: 2, remainingCount: 5, reason: 'SECRET_STEP_CURTAIN_CONT' },
          },
          {
            index: 2,
            tool: 'click',
            lane: 'browser',
            kind: 'privacy_curtain',
          },
        ],
      }, { locale });
      assert.equal(
        allStepsCurtainRep.html.includes('data-wcu-batch-continuation-strip'),
        false,
        `${locale}: all-privacyCurtain steps must suppress data-wcu-batch-continuation-strip`,
      );
      assert.equal(allStepsCurtainRep.html.includes('SECRET_ALL_STEPS_CURTAIN_CONT'), false);
      assert.equal(allStepsCurtainRep.html.includes('SECRET_STEP_CURTAIN_CONT'), false);
      assert.equal(
        allStepsCurtainRep.batchContinuationCount,
        undefined,
        `${locale}: all-privacyCurtain steps must yield no batchContinuationCount`,
      );

      // 3. Mixed turn (at least one non-privacy step, turnData.privacyCurtain not set) still renders turnBatchContinuation
      const mixedCurtainRep = buildOfflineTurnReport({
        sessionId: 'sess-p1-3-mixed',
        turnId: '3',
        locale,
        batchContinuation: { resumeFromStep: 2, remainingCount: 2, reason: 'paused after safe step' },
        calls: [
          { index: 1, tool: 'click', ok: true, lane: 'browser' },
          { index: 2, tool: 'type_text', lane: 'browser', privacyCurtain: true },
        ],
      }, { locale });
      assert.equal(mixedCurtainRep.html.includes('data-wcu-batch-continuation-strip="true"'), true);
      assert.equal(mixedCurtainRep.batchContinuationCount, 1);

      // 4. Empty calls array: without turnData.privacyCurtain it renders; with turnData.privacyCurtain=true it suppresses
      const emptyNormalRep = buildOfflineTurnReport({
        sessionId: 'sess-p1-3-empty-normal',
        turnId: '4',
        locale,
        batchContinuation: { resumeFromStep: 1, remainingCount: 3 },
        calls: [],
      }, { locale });
      assert.equal(emptyNormalRep.html.includes('data-wcu-batch-continuation-strip="true"'), true);
      assert.equal(emptyNormalRep.batchContinuationCount, 1);

      const emptyCurtainRep = buildOfflineTurnReport({
        sessionId: 'sess-p1-3-empty-curtain',
        turnId: '5',
        locale,
        privacyCurtain: true,
        batchContinuation: { resumeFromStep: 1, remainingCount: 3, reason: 'SECRET_EMPTY_CURTAIN' },
        calls: [],
      }, { locale });
      assert.equal(emptyCurtainRep.html.includes('data-wcu-batch-continuation-strip'), false);
      assert.equal(emptyCurtainRep.html.includes('SECRET_EMPTY_CURTAIN'), false);
      assert.equal(emptyCurtainRep.batchContinuationCount, undefined);
    }
  }

  console.log(JSON.stringify({ passed: true, suite: 'doctor-and-report' }));
} finally {
  await rm(root, { recursive: true, force: true });
}
