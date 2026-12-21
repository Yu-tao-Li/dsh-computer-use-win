// W5-11 acceptance suite:
// 1. mcp/diagnostics.mjs field parity (connectedBrowsers array + explicit boolean connected)
// 2. mcp/doctor.mjs honest probes:
//    - Layer 2 & 3 compatibility with connected===true & connectedBrowsers.length>0 + VM isolation
//    - Layer 1 honest VM checks (vmConfigured, vmBackend, vmTarget, guestLocked -> VM_NOT_CONFIGURED / WCU_HYPERV_DESKTOP_LOCKED)
//    - Layer 1 privilege (standard/admin) & redacted lastInterception overview
//    - Complete fixActions contract metadata for all 9 actions + friendly degraded HTTP responses
// 3. buildQuickTroubleshootSummary(report, { locale }) 8-12 line strictly redacted summary (zh & en)
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  browserExtensionDiagnostics,
  sanitizeBrowserExtensionDiagnostics,
} from '../mcp/diagnostics.mjs';
import {
  DOCTOR_FIX_ACTIONS,
  DOCTOR_FIX_ACTION_META,
  DOCTOR_ROUTE,
  buildFixActionsContract,
  buildQuickTroubleshootSummary,
  createDoctorHttpHandler,
  runFourLayerDoctor,
} from '../mcp/doctor.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-w5-doctor-honest-'));

try {
  // =========================================================================
  // PART 1: mcp/diagnostics.mjs connected vs connectedBrowsers parity
  // =========================================================================
  {
    const extHostDir = path.join(root, 'ext-host');
    await mkdir(extHostDir, { recursive: true });
    const connectedStateFile = path.join(root, 'state-connected.json');
    const emptyStateFile = path.join(root, 'state-empty.json');
    const bogusStateFile = path.join(root, 'state-bogus.json');

    await writeFile(connectedStateFile, JSON.stringify({
      browsers: [{ id: 'b1', app: 'edge', extensionVersion: '0.2.0' }],
      listener: { state: 'listening', at: '2026-12-12T10:00:00.000Z' },
    }));
    await writeFile(emptyStateFile, JSON.stringify({
      browsers: [],
      listener: { state: 'listening', at: '2026-12-12T10:00:00.000Z' },
    }));
    await writeFile(bogusStateFile, JSON.stringify({
      browsers: [{ id: 'b2', app: 'not-allowlisted-browser', extensionVersion: '0.2.0' }],
      listener: { state: 'listening', at: '2026-12-12T10:00:00.000Z' },
    }));

    const connectedDiag = browserExtensionDiagnostics({ hostDir: extHostDir, stateFile: connectedStateFile });
    assert.deepEqual(connectedDiag.connectedBrowsers, [{ app: 'edge', extensionVersion: '0.2.0' }]);
    assert.equal(connectedDiag.connected, true, 'connected must be boolean true when connectedBrowsers is non-empty');
    assert.equal(Object.hasOwn(connectedDiag, 'connected'), true);

    const emptyDiag = browserExtensionDiagnostics({ hostDir: extHostDir, stateFile: emptyStateFile });
    assert.deepEqual(emptyDiag.connectedBrowsers, []);
    assert.equal(emptyDiag.connected, false, 'connected must be boolean false when connectedBrowsers is empty');

    const bogusDiag = browserExtensionDiagnostics({ hostDir: extHostDir, stateFile: bogusStateFile });
    assert.deepEqual(bogusDiag.connectedBrowsers, []);
    assert.equal(bogusDiag.connected, false, 'filtered-out browsers must yield connected === false');

    // sanitizeBrowserExtensionDiagnostics handles both connectedBrowsers and connected array fallback
    const fromFallback = sanitizeBrowserExtensionDiagnostics({
      connected: [{ app: 'chrome', extensionVersion: '0.2.1' }],
    });
    assert.deepEqual(fromFallback.connectedBrowsers, [{ app: 'chrome', extensionVersion: '0.2.1' }]);
    assert.equal(fromFallback.connected, true);

    const listenerOnly = sanitizeBrowserExtensionDiagnostics({ listener: { state: 'listening' } });
    assert.equal(listenerOnly.connected, false);
    assert.equal(sanitizeBrowserExtensionDiagnostics({}), undefined);

    // End-to-end parity: feeding diagnostics output (direct, spread, or boolean connected) into Doctor
    // must NEVER produce false-positive EXT_NOT_CONNECTED yellow warning!
    for (const [label, extProbe] of [
      ['direct extDiag', connectedDiag],
      ['spread extDiag', { enabled: true, ...connectedDiag }],
      ['boolean connected only', { enabled: true, connected: connectedDiag.connected }],
      ['connectedBrowsers array with empty connected', { enabled: true, connected: [], connectedBrowsers: connectedDiag.connectedBrowsers }],
    ]) {
      const rep = await runFourLayerDoctor({
        desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
        extensionPipe: { enabled: true, listener: { state: 'listening' }, connected: connectedDiag.connected, connectedBrowsers: connectedDiag.connectedBrowsers },
        extensionConnection: extProbe,
        targetProbe: { activeTabs: 1, managedBrowserAlive: true },
      });
      assert.equal(rep.layers[2].status, 'ok', `${label}: Layer 3 must be green`);
      assert.equal(rep.layers[2].code, 'OK', `${label}: Layer 3 must not false-warn EXT_NOT_CONNECTED`);
      assert.equal(rep.layers[2].facts.connected, true, `${label}: facts.connected must be true`);
      assert.equal(rep.overall, 'ok', `${label}: overall must be ok`);
    }

    // Conversely, genuinely disconnected extension still honestly warns EXT_NOT_CONNECTED
    const discRep = await runFourLayerDoctor({
      desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
      extensionPipe: { enabled: true, listener: { state: 'listening' }, connected: false, connectedBrowsers: [] },
      extensionConnection: { enabled: true, connected: emptyDiag.connected, connectedBrowsers: emptyDiag.connectedBrowsers },
      targetProbe: { activeTabs: 1, managedBrowserAlive: true },
    });
    assert.equal(discRep.layers[2].status, 'warn');
    assert.equal(discRep.layers[2].code, 'EXT_NOT_CONNECTED');
    assert.equal(discRep.layers[2].facts.connected, false);

    // Layer 2: stale handshake error does not false-warn once extension is connected; still warns if disconnected
    const pipeConnectedRep = await runFourLayerDoctor({
      desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
      extensionPipe: {
        enabled: true,
        listener: { state: 'listening' },
        lastHandshakeError: { reason: 'hello_timeout' },
        connectedBrowsers: [{ app: 'edge', extensionVersion: '0.2.0' }],
      },
      extensionConnection: { enabled: true, connected: true },
      targetProbe: { activeTabs: 1 },
    });
    assert.equal(pipeConnectedRep.layers[1].status, 'ok');
    assert.equal(pipeConnectedRep.layers[1].facts.connected, true);

    const pipeStaleWarnRep = await runFourLayerDoctor({
      desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
      extensionPipe: {
        enabled: true,
        listener: { state: 'listening' },
        lastHandshakeError: { reason: 'hello_timeout' },
        connected: false,
      },
      extensionConnection: { enabled: true, connected: false },
      targetProbe: { activeTabs: 1 },
    });
    assert.equal(pipeStaleWarnRep.layers[1].status, 'warn');
    assert.equal(pipeStaleWarnRep.layers[1].code, 'PIPE_HANDSHAKE_WARN');
  }

  // =========================================================================
  // PART 2: Layer 1 Honest VM Probes, Privilege & Cross-Endpoint Interception
  // =========================================================================
  {
    const vmExtDisabledProbes = {
      extensionPipe: { enabled: false },
      extensionConnection: { enabled: false, connected: [], extensionInstalled: false },
      targetProbe: { activeTabs: 0, managedBrowserAlive: true },
    };

    // 2a. VM mode with omitted vmConfigured MUST NOT report green!
    const vmOmitted = await runFourLayerDoctor({
      desktopBackend: {
        bridgeState: 'connected',
        registeredTools: 26,
        uiaOk: true,
        screenshotOk: true,
        controlDirWritable: true,
        desktopTarget: 'hyperv',
      },
      ...vmExtDisabledProbes,
    });
    assert.equal(vmOmitted.layers[0].status, 'warn');
    assert.equal(vmOmitted.layers[0].code, 'VM_NOT_CONFIGURED');
    assert.equal(vmOmitted.layers[0].facts.vmMode, true);
    assert.equal(vmOmitted.layers[0].facts.vmConfigured, false);
    assert.notEqual(vmOmitted.overall, 'ok', 'Unverified VM mode must never report overall ok');
    // Layers 2, 3, 4 must NOT false-warn about host extension in VM mode!
    for (const idx of [1, 2, 3]) {
      assert.equal(vmOmitted.layers[idx].status, 'ok', `Layer ${idx + 1} must be ok in VM mode`);
      assert.equal(vmOmitted.layers[idx].code, 'ISOLATED_IN_VM');
      assert.ok(
        vmOmitted.layers[idx].summary.includes('当前使用 VM 隔离桌面，浏览器运行在虚拟机内'),
        `Layer ${idx + 1} summary must clearly state VM isolated desktop`,
      );
    }

    // 2b. VM mode missing target (even if vmConfigured: true) MUST NOT report green!
    for (const [backend, target] of [
      ['hyperv', ''],
      ['winrm', '   '],
      ['virtualbox', undefined],
    ]) {
      const missingTargetRep = await runFourLayerDoctor({
        desktopBackend: {
          bridgeState: 'connected',
          registeredTools: 26,
          uiaOk: true,
          screenshotOk: true,
          controlDirWritable: true,
          desktopTarget: 'hyperv',
          vmConfigured: true,
          vmBackend: backend,
          ...(target !== undefined ? { vmTarget: target } : {}),
        },
        ...vmExtDisabledProbes,
      });
      assert.equal(missingTargetRep.layers[0].status, 'warn', `${backend} missing target must warn`);
      assert.equal(missingTargetRep.layers[0].code, 'VM_NOT_CONFIGURED', `${backend} missing target code`);
      assert.equal(missingTargetRep.layers[0].facts.hasVmTarget, false);
      assert.equal(missingTargetRep.layers[0].facts.vmConfigured, false);
      assert.notEqual(missingTargetRep.overall, 'ok');
    }

    // 2c. VM mode with credentials missing (vmConfigured: false) -> VM_NOT_CONFIGURED
    const missingCredRep = await runFourLayerDoctor({
      desktopBackend: {
        bridgeState: 'connected',
        registeredTools: 26,
        uiaOk: true,
        screenshotOk: true,
        controlDirWritable: true,
        desktopTarget: 'hyperv',
        vmBackend: 'hyperv',
        vmTarget: 'Win11-Dev',
        vmConfigured: false,
      },
      ...vmExtDisabledProbes,
    });
    assert.equal(missingCredRep.layers[0].status, 'warn');
    assert.equal(missingCredRep.layers[0].code, 'VM_NOT_CONFIGURED');
    assert.match(missingCredRep.layers[0].detail, /凭据|配置连接/);

    // 2d. VM guest locked -> error WCU_HYPERV_DESKTOP_LOCKED with unlock remediation
    const lockedRep = await runFourLayerDoctor({
      desktopBackend: {
        bridgeState: 'connected',
        registeredTools: 26,
        uiaOk: true,
        screenshotOk: true,
        controlDirWritable: true,
        desktopTarget: 'hyperv',
        vmBackend: 'hyperv',
        vmTarget: 'Win11-Dev',
        vmConfigured: true,
        guestLocked: true,
      },
      ...vmExtDisabledProbes,
    });
    assert.equal(lockedRep.layers[0].status, 'error');
    assert.equal(lockedRep.layers[0].code, 'WCU_HYPERV_DESKTOP_LOCKED');
    assert.equal(lockedRep.layers[0].facts.guestLocked, true);
    assert.match(lockedRep.layers[0].detail, /锁屏/);
    assert.match(lockedRep.layers[0].remediation, /解锁/);
    assert.equal(lockedRep.overall, 'error');

    // 2e. Properly configured Hyper-V VM (unlocked) -> all 4 layers green!
    const vmOkRep = await runFourLayerDoctor({
      desktopBackend: {
        bridgeState: 'connected',
        registeredTools: 26,
        uiaOk: true,
        screenshotOk: true,
        controlDirWritable: true,
        desktopTarget: 'hyperv',
        vmBackend: 'hyperv',
        vmTarget: 'Win11-Dev',
        vmConfigured: true,
        guestLocked: false,
      },
      ...vmExtDisabledProbes,
    });
    assert.equal(vmOkRep.overall, 'ok');
    assert.equal(vmOkRep.layers[0].status, 'ok');
    assert.equal(vmOkRep.layers[0].facts.vmBackend, 'hyperv');
    assert.equal(vmOkRep.layers[0].facts.vmConfigured, true);
    assert.equal(vmOkRep.layers[0].facts.guestLocked, false);
    assert.equal(vmOkRep.layers[1].code, 'ISOLATED_IN_VM');
    assert.equal(vmOkRep.layers[2].code, 'ISOLATED_IN_VM');
    assert.equal(vmOkRep.layers[3].code, 'ISOLATED_IN_VM');

    // 2f. Windows Sandbox (wsb) needs no vmTarget when vmConfigured: true, warns when vmConfigured: false
    const wsbOk = await runFourLayerDoctor({
      desktopBackend: {
        bridgeState: 'connected',
        registeredTools: 26,
        uiaOk: true,
        screenshotOk: true,
        controlDirWritable: true,
        vmMode: true,
        vmBackend: 'wsb',
        vmConfigured: true,
      },
      ...vmExtDisabledProbes,
    });
    assert.equal(wsbOk.overall, 'ok');
    assert.equal(wsbOk.layers[0].status, 'ok');
    assert.equal(wsbOk.layers[0].facts.vmBackend, 'wsb');

    const wsbNotReady = await runFourLayerDoctor({
      desktopBackend: {
        bridgeState: 'connected',
        registeredTools: 26,
        uiaOk: true,
        screenshotOk: true,
        controlDirWritable: true,
        vmMode: true,
        vmBackend: 'wsb',
        vmConfigured: false,
      },
      ...vmExtDisabledProbes,
    });
    assert.equal(wsbNotReady.layers[0].status, 'warn');
    assert.equal(wsbNotReady.layers[0].code, 'VM_NOT_CONFIGURED');

    // 2g. Direct vmMode: true on Layer 2/3 works even without Layer 1 hyperv target
    const directVmL2 = await runFourLayerDoctor({
      desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
      extensionPipe: { enabled: false, vmMode: true },
      extensionConnection: { enabled: false, vmMode: true },
      targetProbe: { activeTabs: 1 },
    });
    assert.equal(directVmL2.layers[1].status, 'ok');
    assert.equal(directVmL2.layers[1].code, 'ISOLATED_IN_VM');
    assert.equal(directVmL2.layers[2].status, 'ok');
    assert.equal(directVmL2.layers[2].code, 'ISOLATED_IN_VM');

    // 2h. Privilege level (standard vs admin) + recent cross-endpoint interception (redacted)
    const privRep = await runFourLayerDoctor({
      desktopBackend: {
        bridgeState: 'connected',
        registeredTools: 26,
        uiaOk: true,
        screenshotOk: true,
        controlDirWritable: true,
        privilege: 'admin',
        lastInterception: {
          code: 'WCU_POLICY_DENIED',
          channel: 'browser',
          source: 'policy',
          reason: 'Blocked URL https://secret.corp/pay?token=LEAK_999 from C:\\Users\\Alice\\app.exe Bearer TOPSECRET123',
          at: '2026-12-12T10:15:00.000Z',
          count: 2,
        },
      },
      extensionPipe: { enabled: true, listener: { state: 'listening' } },
      extensionConnection: { enabled: true, connected: true },
      targetProbe: { activeTabs: 1 },
    });
    assert.equal(privRep.layers[0].status, 'ok');
    assert.equal(privRep.layers[0].facts.privilege, 'admin');
    assert.equal(privRep.layers[0].facts.privilegeLabel, '管理员');
    assert.equal(privRep.layers[0].facts.elevated, true);
    assert.equal(privRep.layers[0].facts.integrityLevel, 'high');
    assert.equal(privRep.layers[0].facts.lastInterception.code, 'WCU_POLICY_DENIED');
    assert.equal(privRep.layers[0].facts.lastInterception.channel, 'browser');
    assert.equal(privRep.layers[0].facts.lastInterception.count, 2);
    assert.match(privRep.layers[0].detail, /管理员权限/);
    assert.match(privRep.layers[0].detail, /WCU_POLICY_DENIED/);
    const serializedL1 = JSON.stringify(privRep.layers[0]);
    for (const secret of ['LEAK_999', 'Alice', 'TOPSECRET123', 'secret.corp']) {
      assert.equal(serializedL1.includes(secret), false, `Layer 1 interception must redact: ${secret}`);
    }

    const stdRep = await runFourLayerDoctor({
      desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true, privilege: 'standard' },
      extensionPipe: { enabled: true, listener: { state: 'listening' } },
      extensionConnection: { enabled: true, connected: true },
      targetProbe: { activeTabs: 1 },
    });
    assert.equal(stdRep.layers[0].facts.privilege, 'standard');
    assert.equal(stdRep.layers[0].facts.privilegeLabel, '标准');
    assert.equal(stdRep.layers[0].facts.elevated, false);
  }

  // =========================================================================
  // PART 3: fixActions Metadata Contract (All 9 Actions) & Degraded Responses
  // =========================================================================
  {
    assert.equal(DOCTOR_FIX_ACTIONS.length, 9);
    assert.equal(DOCTOR_FIX_ACTIONS.includes('reset_storage_acl'), true, 'DOCTOR_FIX_ACTIONS must include reset_storage_acl');
    assert.equal(DOCTOR_FIX_ACTION_META.reset_storage_acl.requiresConfirm, true, 'reset_storage_acl must require explicit confirmation');
    assert.deepEqual(Object.keys(DOCTOR_FIX_ACTION_META).sort(), [...DOCTOR_FIX_ACTIONS].sort());

    const contractNoHandlers = buildFixActionsContract(null);
    for (const action of DOCTOR_FIX_ACTIONS) {
      const meta = contractNoHandlers[action];
      assert.ok(meta, `Missing metadata for ${action}`);
      assert.equal(meta.action, action);
      assert.ok(meta.layer >= 1 && meta.layer <= 4);
      assert.ok(typeof meta.layerId === 'string' && meta.layerId.length > 0);
      assert.ok(typeof meta.labelKey === 'string' && meta.labelKey.length > 0);
      assert.ok(typeof meta.summary === 'string' && meta.summary.length > 0);
      assert.ok(typeof meta.summaryEn === 'string' && meta.summaryEn.length > 0);
      assert.ok(typeof meta.fallbackHint === 'string' && meta.fallbackHint.length > 0);
      assert.ok(typeof meta.fallbackHintEn === 'string' && meta.fallbackHintEn.length > 0);
      assert.ok(Array.isArray(meta.manualSteps) && meta.manualSteps.length > 0);
      assert.ok(Array.isArray(meta.manualStepsEn) && meta.manualStepsEn.length > 0);
    }

    // 3a. HTTP handler with partial handlers (tests degraded responses for missing handlers!)
    let targetProbeCount = 0;
    const partialHandler = createDoctorHttpHandler({
      probes: {
        desktopBackend: () => ({ bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true }),
        extensionPipe: () => ({ enabled: true, listener: { state: 'listening' } }),
        extensionConnection: () => ({ enabled: true, connected: [], customBrowserPath: 'D:\\Portable\\chrome.exe', customProfileRegistered: false }),
        targetProbe: () => {
          targetProbeCount += 1;
          return { activeTabs: targetProbeCount >= 2 ? 1 : 0, managedBrowserAlive: true };
        },
      },
      fixHandlers: {
        repair_native_host: async () => ({ repaired: true }),
      },
    });
    const srv1 = http.createServer((req, res) => partialHandler(req, res));
    await new Promise((resolve) => srv1.listen(0, '127.0.0.1', resolve));
    const url1 = `http://127.0.0.1:${srv1.address().port}${DOCTOR_ROUTE}`;
    try {
      const getJson = await (await fetch(url1, { headers: { 'x-wcu-request': '1' } })).json();
      assert.deepEqual(Object.keys(getJson.fixActions).sort(), [...DOCTOR_FIX_ACTIONS].sort());
      assert.equal(getJson.fixActions.repair_native_host.handlerRegistered, true);
      assert.equal(getJson.fixActions.repair_native_host.available, true);
      assert.equal(getJson.fixActions.probe_target_page.handlerRegistered, false);
      assert.equal(getJson.fixActions.probe_target_page.available, true, 'probe_target_page degrades to probe_refresh');
      assert.equal(getJson.fixActions.open_extension_guide.available, true, 'open_extension_guide degrades to client_ui');
      assert.equal(getJson.fixActions.open_store.available, true, 'open_store degrades to client_ui');
      assert.equal(getJson.fixActions.register_custom_browser.available, false);
      assert.equal(getJson.fixActions.evict_dead_browser.available, false);
      assert.equal(getJson.layers[3].code, 'NO_ACTIVE_TAB');

      // Degraded probe_target_page -> 200 with fresh re-probe & friendly guidance
      const probeRes = await fetch(url1, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ op: 'fix', action: 'probe_target_page', layer: 4 }),
      });
      assert.equal(probeRes.status, 200);
      const probeJson = await probeRes.json();
      assert.equal(probeJson.ok, true);
      assert.equal(probeJson.degraded, true);
      assert.equal(probeJson.probed, true);
      assert.equal(probeJson.layers[3].status, 'ok', 'Degraded probe_target_page must refresh Layer 4 probe');
      assert.ok(probeJson.guidance.length > 0);

      // Degraded open_extension_guide -> 200 clientActionRequired
      const guideRes = await fetch(url1, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ op: 'fix', action: 'open_extension_guide', layer: 3 }),
      });
      assert.equal(guideRes.status, 200);
      const guideJson = await guideRes.json();
      assert.equal(guideJson.ok, true);
      assert.equal(guideJson.degraded, true);
      assert.equal(guideJson.clientActionRequired, true);
      assert.ok(guideJson.guidance.length > 0);

      // Degraded register_custom_browser & evict_dead_browser -> honest 501 with friendly degraded contract
      for (const [action, layer] of [['register_custom_browser', 3], ['evict_dead_browser', 4]]) {
        const res = await fetch(url1, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
          body: JSON.stringify({ op: 'fix', action, layer }),
        });
        assert.equal(res.status, 501);
        const body = await res.json();
        assert.equal(body.ok, false);
        assert.equal(body.fixed, false);
        assert.equal(body.degraded, true);
        assert.equal(body.error, 'FIX_HANDLER_UNAVAILABLE');
        assert.equal(body.action, action);
        assert.equal(body.layer, layer);
        assert.equal(body.fixAction.action, action);
        assert.ok(typeof body.message === 'string' && body.message.length > 0);
        assert.ok(typeof body.messageEn === 'string' && body.messageEn.length > 0);
        assert.ok(Array.isArray(body.nextSteps) && body.nextSteps.length > 0);
      }
    } finally {
      await new Promise((resolve) => srv1.close(resolve));
    }

    // 3b. HTTP handler WITH live handlers for register_custom_browser, probe_target_page, evict_dead_browser
    let registeredCustom = false;
    let evictedDead = false;
    let liveProbed = false;
    const fullHandler = createDoctorHttpHandler({
      probes: {
        desktopBackend: () => ({ bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true }),
        extensionPipe: () => ({ enabled: true, listener: { state: 'listening' } }),
        extensionConnection: () => (registeredCustom
          ? { enabled: true, connectedBrowsers: [{ app: 'chrome', extensionVersion: '0.2.0' }], customBrowserPath: 'D:\\Portable\\chrome.exe', customProfileRegistered: true }
          : { enabled: true, connectedBrowsers: [], customBrowserPath: 'D:\\Portable\\chrome.exe', customProfileRegistered: false }),
        targetProbe: () => ({
          activeTabs: liveProbed ? 2 : 0,
          managedBrowserAlive: evictedDead,
          managedBrowserStale: !evictedDead,
        }),
      },
      fixHandlers: {
        register_custom_browser: async () => { registeredCustom = true; return { registered: true }; },
        evict_dead_browser: async ({ browserId }) => { evictedDead = true; return { evicted: browserId ?? 'default' }; },
        probe_target_page: async () => { liveProbed = true; return { activeTabs: 2 }; },
      },
    });
    const srv2 = http.createServer((req, res) => fullHandler(req, res));
    await new Promise((resolve) => srv2.listen(0, '127.0.0.1', resolve));
    const url2 = `http://127.0.0.1:${srv2.address().port}${DOCTOR_ROUTE}`;
    try {
      const rReg = await (await fetch(url2, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ op: 'fix', action: 'register_custom_browser', layer: 3 }),
      })).json();
      assert.equal(rReg.fixed, true);
      assert.equal(rReg.degraded, false);
      assert.equal(rReg.layers[2].status, 'ok');

      const rEvict = await (await fetch(url2, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ op: 'fix', action: 'evict_dead_browser', layer: 4, browserId: 'managed_1' }),
      })).json();
      assert.equal(rEvict.fixed, true);
      assert.equal(rEvict.fixResult.evicted, 'managed_1');

      const rProbe = await (await fetch(url2, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ op: 'fix', action: 'probe_target_page', layer: 4 }),
      })).json();
      assert.equal(rProbe.fixed, true);
      assert.equal(rProbe.degraded, false);
      assert.equal(rProbe.overall, 'ok');
    } finally {
      await new Promise((resolve) => srv2.close(resolve));
    }
  }

  // =========================================================================
  // PART 4: buildQuickTroubleshootSummary (8-12 lines, strict redaction, zh/en)
  // =========================================================================
  {
    const t0 = Date.now();
    const healthyReport = await runFourLayerDoctor({
      desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true, privilege: 'standard' },
      extensionPipe: { enabled: true, listener: { state: 'listening' } },
      extensionConnection: { enabled: true, connectedBrowsers: [{ app: 'edge', extensionVersion: '0.2.0' }] },
      targetProbe: { activeTabs: 2, managedBrowserAlive: true },
    }, { deps: { platform: 'win32' } });

    const zhHealthy = buildQuickTroubleshootSummary(healthyReport, { locale: 'zh' });
    const enHealthy = buildQuickTroubleshootSummary(healthyReport, { locale: 'en' });
    assert.ok(Date.now() - t0 < 1000, 'Quick summary must generate well within 1 second');

    for (const [tag, text] of [['zh-healthy', zhHealthy], ['en-healthy', enHealthy]]) {
      const lines = text.split('\n');
      assert.ok(lines.length >= 8 && lines.length <= 12, `${tag} expected 8-12 lines, got ${lines.length}:\n${text}`);
      assert.ok(text.includes(healthyReport.version), `${tag} must include version`);
      assert.match(text, /L1.*\[OK\]/);
      assert.match(text, /L2.*\[OK\]/);
      assert.match(text, /L3.*\[OK\]/);
      assert.match(text, /L4.*\[OK\]/);
    }
    assert.match(zhHealthy, /排障摘要/);
    assert.match(zhHealthy, /权限=标准/);
    assert.match(enHealthy, /Troubleshoot Summary/);
    assert.match(enHealthy, /Privilege=standard/);

    // Complex report: VM locked + WSL2 NAT + interception + adversarial secrets/paths/newlines!
    const complexReport = {
      ok: true,
      version: '0.7.0',
      checkedAt: Date.parse('2026-12-12T12:34:56.000Z'),
      overall: 'error',
      summaryCounts: { ok: 2, warn: 0, error: 2 },
      layers: [
        {
          index: 1,
          id: 'desktop_backend',
          status: 'error',
          code: 'WCU_HYPERV_DESKTOP_LOCKED',
          summary: '客机锁屏 C:\\Users\\VictimAlice\\Documents\\secret.docx\nFAKE_INJECTED_LINE\nBearer SUPER_SECRET_BEARER_777',
          facts: {
            desktopTarget: 'hyperv',
            vmMode: true,
            vmBackend: 'hyperv',
            vmTarget: 'CorpPrivateVM-10.0.0.9',
            hasVmTarget: true,
            vmConfigured: true,
            guestLocked: true,
            privilege: 'admin',
            elevated: true,
            lastInterception: {
              code: 'WCU_ELEVATED_WINDOW_UIPI',
              channel: 'desktop',
              reason: 'Blocked at /home/charlie/.ssh/id_rsa password=Hunter2Secret!',
            },
          },
          fix: null,
        },
        {
          index: 2,
          id: 'extension_pipe',
          status: 'ok',
          code: 'ISOLATED_IN_VM',
          summary: '当前使用 VM 隔离桌面，浏览器运行在虚拟机内 /mnt/c/Users/Dana/AppData/token.txt',
          facts: { vmMode: true },
          fix: null,
        },
        {
          index: 3,
          id: 'extension_connection',
          status: 'ok',
          code: 'ISOLATED_IN_VM',
          summary: '当前使用 VM 隔离桌面，浏览器运行在虚拟机内 sk-live-secret-0123456789abcdef',
          facts: { vmMode: true },
          fix: null,
        },
        {
          index: 4,
          id: 'target_probe',
          status: 'error',
          code: 'MANAGED_BROWSER_STALE',
          summary: '句柄失效 eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyOTkifQ.signatureSecretXYZ123456 alice@corp.example.com https://admin:Pass123@pay.example.test/x?token=Q_LEAK ghp_abcdefghijklmnopqrstuvwxyz123456 AKIAIOSFODNN7EXAMPLE',
          facts: {},
          fix: { action: 'evict_dead_browser', labelKey: 'doctorEvictDeadBrowser' },
        },
      ],
      wsl2: {
        id: 'wsl2',
        applicable: true,
        status: 'warn',
        code: 'WSL2_NAT_NETWORKING',
        facts: {
          isWsl: true,
          platform: 'linux',
          distro: 'Ubuntu-24.04',
          networkingMode: 'nat',
          wslg: { ok: false },
          windowsBrowserApp: 'edge',
        },
      },
    };

    const zhComplex = buildQuickTroubleshootSummary(complexReport, {
      locale: 'zh',
      secrets: ['CUSTOM_RUNTIME_SECRET_999'],
    });
    const enComplex = buildQuickTroubleshootSummary(complexReport, {
      locale: 'en',
      secrets: ['CUSTOM_RUNTIME_SECRET_999'],
    });

    const forbidden = [
      'VictimAlice',
      'secret.docx',
      'SUPER_SECRET_BEARER_777',
      'CorpPrivateVM-10.0.0.9',
      '/home/charlie',
      'id_rsa',
      'Hunter2Secret!',
      '/mnt/c/Users/Dana',
      'sk-live-secret-0123456789abcdef',
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      'signatureSecretXYZ123456',
      'alice@corp.example.com',
      'Pass123',
      'Q_LEAK',
      'ghp_abcdefghijklmnopqrstuvwxyz123456',
      'AKIAIOSFODNN7EXAMPLE',
      os.homedir(),
    ];
    for (const [tag, text] of [['zh-complex', zhComplex], ['en-complex', enComplex]]) {
      const lines = text.split('\n');
      assert.ok(lines.length >= 8 && lines.length <= 12, `${tag} expected 8-12 lines, got ${lines.length}:\n${text}`);
      assert.ok(text.includes('WCU_HYPERV_DESKTOP_LOCKED'), `${tag} must surface WCU_HYPERV_DESKTOP_LOCKED`);
      assert.ok(text.includes('MANAGED_BROWSER_STALE'), `${tag} must surface MANAGED_BROWSER_STALE`);
      assert.ok(text.includes('WSL2_NAT_NETWORKING'), `${tag} must surface WSL2_NAT_NETWORKING`);
      assert.ok(text.includes('WCU_ELEVATED_WINDOW_UIPI'), `${tag} must surface last interception code`);
      assert.ok(text.includes('evict_dead_browser'), `${tag} must surface suggested fix action`);
      for (const secret of forbidden) {
        if (!secret) continue;
        assert.equal(text.includes(secret), false, `${tag} leaked sensitive data: ${secret}`);
      }
    }

    // Null / empty report degrades gracefully within 8-12 lines
    for (const input of [null, undefined, {}]) {
      const out = buildQuickTroubleshootSummary(input);
      const lines = out.split('\n');
      assert.ok(lines.length >= 8 && lines.length <= 12, `empty input must stay 8-12 lines, got ${lines.length}`);
    }
  }

  // -------------------------------------------------------------------------
  // 6. Issue #180 read-only sanitized ACL diagnostic (unresolved SID / storage_untrusted)
  // -------------------------------------------------------------------------
  {
    const aclMsg = 'Use a private NTFS folder for DSH data. Check explicit Allow rule on root for S-1-5-21-601226627-751619230-1296381172-1002 [unresolved SID] (ReadAndExecute, Synchronize). See README [WCU-ACL].';
    for (const locale of ['zh', 'en']) {
      const rep = await runFourLayerDoctor({
        desktopBackend: {
          bridgeState: 'connected',
          registeredTools: 26,
          uiaOk: true,
          screenshotOk: true,
          controlDirWritable: true,
        },
        extensionPipe: {
          enabled: true,
          listener: {
            state: 'error',
            reason: 'storage_untrusted',
            message: aclMsg,
          },
        },
        browserExtension: { enabled: true, connected: false },
        targetProbe: { enabled: true, probed: false },
      }, { locale });
      const layer2 = rep.layers.find((l) => l.id === 'extension_pipe');
      assert.equal(layer2.status, 'error');
      assert.equal(layer2.code, 'STORAGE_ACL_DENIED');
      assert.equal(layer2.facts.storageAcl?.ruleHint?.sid, 'S-1-5-21-601226627-751619230-1296381172-1002');
      assert.equal(layer2.facts.storageAcl?.ruleHint?.ruleSource, 'explicit');
      assert.equal(layer2.facts.storageAcl?.ruleHint?.target, 'root');
      assert.equal(layer2.facts.storageAcl?.ruleHint?.unresolvedSid, true);
      assert.match(layer2.detail, /S-1-5-21-601226627-751619230-1296381172-1002/);
      assert.match(layer2.detail, /\[unresolved SID\]/);
      assert.match(layer2.detail, /\[WCU-ACL\]/);
      if (locale === 'zh') {
        assert.match(layer2.detail, /离线域账户/);
        assert.match(layer2.detail, /不会自动修改/);
      } else {
        assert.match(layer2.detail, /offline domain account/i);
        assert.match(layer2.detail, /never auto-modified/i);
      }
    }
  }

  // =========================================================================
  // 7. Issue #208: setup-time acl-failed / reparse-point propagation through
  //    createHostDoctorProbes + real createRepairNativeHostHandler + Doctor HTTP,
  //    including in-flight ensure/forceSetup rejection without poisoning 15s cache.
  // =========================================================================
  {
    const {
      createHostDoctorProbes,
      createRepairNativeHostHandler,
      createSerializedExtensionHostController,
    } = await import('../mcp/dsh-plugin.mjs');
    const probeRoot = path.join(root, 'issue-208-probes');
    const hostDir = path.join(probeRoot, 'browser-host');
    const stateFile = path.join(probeRoot, 'ext-state.json');
    await mkdir(probeRoot, { recursive: true });
    // Mirror #208: browser-host/ and ext-state.json do NOT exist yet when ACL blocks install.
    let installMode = 'acl';
    const ctrl = createSerializedExtensionHostController({
      browsersFor: () => ['chrome'],
      install: async () => {
        if (installMode === 'acl') {
          throw new Error('Use a private NTFS folder for DSH data. Check inherited Allow rule on root for S-1-5-11 (Authenticated Users) (Modify, Synchronize). See README [WCU-ACL].');
        }
        if (installMode === 'reparse') {
          const err = new Error('Refusing symlink or junction at extension storage root: E:\\AI\\DeepSeekHarness\\home\\dsh-computer-use-win');
          err.code = 'ELOOP';
          throw err;
        }
        if (installMode === 'policy-blocked-throw') {
          const err = new Error('Smart App Control blocked native host');
          err.nativeHostIssue = 'policy-blocked';
          throw err;
        }
        await mkdir(hostDir, { recursive: true });
        await writeFile(path.join(hostDir, 'secret'), '0'.repeat(64));
        await writeFile(path.join(hostDir, 'host-config.json'), JSON.stringify({ pipe: '\\\\.\\pipe\\test' }));
        await writeFile(stateFile, JSON.stringify({ listener: { state: 'listening' }, browsers: [] }));
        return { registrations: { chrome: 'added' } };
      },
    });
    const probes = createHostDoctorProbes({
      getDesired: () => ({ computerUseEnabled: true, browserEnabled: true, browserExtension: true, desktopTarget: 'quiet' }),
      getBridgeDiag: () => ({ registeredToolCount: 26 }),
      getConnection: () => ({}),
      getSelectionPending: () => 0,
      root: probeRoot,
      runtime: { browserExtension: { secretFile: path.join(hostDir, 'secret'), stateFile } },
      getExtensionHostResult: () => ctrl.getResult(),
    });

    // Fail with [WCU-ACL] -> Doctor Layer 2 diagnoses STORAGE_ACL_DENIED without leaking raw SID/path
    await ctrl.ensure({});
    const pipeAcl = await probes.extensionPipe();
    assert.equal(pipeAcl.nativeHostIssue, 'acl-failed');
    const repAcl = await runFourLayerDoctor({
      desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
      extensionPipe: pipeAcl,
      browserExtension: { enabled: true, connected: false },
      targetProbe: { enabled: true, probed: false },
    }, { locale: 'zh' });
    const layer2Acl = repAcl.layers.find((l) => l.id === 'extension_pipe');
    assert.equal(layer2Acl.status, 'error');
    assert.equal(layer2Acl.code, 'STORAGE_ACL_DENIED');
    assert.equal(JSON.stringify(layer2Acl).includes('S-1-5-11'), false);
    assert.equal(JSON.stringify(layer2Acl).includes('DeepSeekHarness'), false);

    // Transition to reparse-point -> micro-cache auto-refreshes & Layer 2 reports STORAGE_REPARSE_POINT_DENIED
    installMode = 'reparse';
    await ctrl.ensure({});
    const pipeReparse = await probes.extensionPipe();
    assert.equal(pipeReparse.nativeHostIssue, 'reparse-point');
    const repReparse = await runFourLayerDoctor({
      desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
      extensionPipe: pipeReparse,
      browserExtension: { enabled: true, connected: false },
      targetProbe: { enabled: true, probed: false },
    }, { locale: 'en' });
    const layer2Reparse = repReparse.layers.find((l) => l.id === 'extension_pipe');
    assert.equal(layer2Reparse.status, 'error');
    assert.equal(layer2Reparse.code, 'STORAGE_REPARSE_POINT_DENIED');
    assert.equal(JSON.stringify(layer2Reparse).includes('DeepSeekHarness'), false);

    // Production createRepairNativeHostHandler wired into real Doctor HTTP handler
    let cacheInvalidations = 0;
    const origInvalidate = probes.invalidateCache;
    probes.invalidateCache = (...args) => {
      cacheInvalidations++;
      return origInvalidate(...args);
    };
    const prodRepairHandler = createRepairNativeHostHandler({
      getLatestSettings: () => ({ computerUseEnabled: true, browserEnabled: true, browserExtension: true }),
      isExtensionSetupEnabled: () => true,
      setupExtensionHost: (latest, opts) => ctrl.forceSetup(latest, opts),
      invalidateDoctorCache: (opts) => probes.invalidateCache(opts),
    });
    const fixHandler = createDoctorHttpHandler({
      probes: {
        desktopBackend: async () => ({ bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true }),
        extensionPipe: () => probes.extensionPipe(),
        extensionConnection: async () => ({ enabled: true, connected: false }),
        targetProbe: async () => ({ enabled: true, probed: false }),
      },
      fixHandlers: { repair_native_host: prodRepairHandler },
      getLocale: () => 'zh',
    });
    const fixSrv = http.createServer((req, res) => fixHandler(req, res));
    await new Promise((resolve) => fixSrv.listen(0, '127.0.0.1', resolve));
    const fixUrl = `http://127.0.0.1:${fixSrv.address().port}${DOCTOR_ROUTE}`;
    try {
      // 1) ACL rejection -> STORAGE_ACL_DENIED + cache invalidated, zero raw SID/path
      installMode = 'acl';
      const fixFailHttp = await fetch(fixUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ op: 'fix', action: 'repair_native_host', layer: 2 }),
      });
      assert.equal(fixFailHttp.status, 200);
      const fixFailJson = await fixFailHttp.json();
      assert.equal(fixFailJson.ok, false);
      assert.equal(fixFailJson.fixed, false);
      assert.equal(fixFailJson.error, 'STORAGE_ACL_DENIED');
      assert.equal(fixFailJson.fixResult?.nativeHostIssue, 'acl-failed');
      assert.equal(cacheInvalidations, 1, 'Failed repair_native_host must invalidate Doctor probe cache');
      assert.equal(fixFailJson.layers.find((l) => l.id === 'extension_pipe')?.code, 'STORAGE_ACL_DENIED');
      assert.equal(JSON.stringify(fixFailJson).includes('S-1-5-11'), false);
      assert.equal(JSON.stringify(fixFailJson).includes('DeepSeekHarness'), false);

      // 2) Explicit policy-blocked rejection must report NATIVE_HOST_REPAIR_FAILED (NEVER STORAGE_ACL_DENIED)
      installMode = 'policy-blocked-throw';
      const policyFailHttp = await fetch(fixUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ op: 'fix', action: 'repair_native_host', layer: 2 }),
      });
      assert.equal(policyFailHttp.status, 200);
      const policyFailJson = await policyFailHttp.json();
      assert.equal(policyFailJson.ok, false);
      assert.equal(policyFailJson.error, 'NATIVE_HOST_REPAIR_FAILED');
      assert.equal(policyFailJson.fixResult?.nativeHostIssue, 'policy-blocked');
      assert.equal(cacheInvalidations, 2);

      // 3) Recovery -> fixed:true + cache invalidated + Layer 2 leaves STORAGE_ACL_DENIED
      installMode = 'ok';
      const fixOkHttp = await fetch(fixUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ op: 'fix', action: 'repair_native_host', layer: 2 }),
      });
      assert.equal(fixOkHttp.status, 200);
      const fixOkJson = await fixOkHttp.json();
      assert.equal(fixOkJson.fixed, true);
      assert.equal(cacheInvalidations, 3, 'Successful repair_native_host must invalidate Doctor probe cache');
      assert.notEqual(fixOkJson.layers.find((l) => l.id === 'extension_pipe')?.code, 'STORAGE_ACL_DENIED');
    } finally {
      await new Promise((resolve) => fixSrv.close(resolve));
    }

    // Deterministic in-flight test (R1 P1): both ensure() and forceSetup() hanging while
    // GET /api/doctor captures the in-flight tracked Promise, then rejecting with [WCU-ACL].
    // The VERY FIRST GET must diagnose STORAGE_ACL_DENIED (never PIPE_STARTING cached for 15s!).
    for (const modeName of ['ensure', 'forceSetup']) {
      let releaseInstall;
      let capturedInFlight;
      const installGate = new Promise((resolve) => { releaseInstall = resolve; });
      const capturedPromise = new Promise((resolve) => { capturedInFlight = resolve; });
      const inFlightCtrl = createSerializedExtensionHostController({
        browsersFor: () => ['chrome'],
        install: async () => {
          await installGate;
          throw new Error('Use a private NTFS folder for DSH data. Check inherited Allow rule on root for S-1-5-11 (Authenticated Users) (Modify, Synchronize). See README [WCU-ACL].');
        },
      });
      const inFlightDir = path.join(probeRoot, `inflight-${modeName}`);
      await mkdir(inFlightDir, { recursive: true });
      const inFlightProbes = createHostDoctorProbes({
        getDesired: () => ({ computerUseEnabled: true, browserEnabled: true, browserExtension: true, desktopTarget: 'quiet' }),
        getBridgeDiag: () => ({ registeredToolCount: 26 }),
        getConnection: () => ({}),
        getSelectionPending: () => 0,
        root: inFlightDir,
        runtime: { browserExtension: { secretFile: path.join(inFlightDir, 'browser-host', 'secret'), stateFile: path.join(inFlightDir, 'ext-state.json') } },
        getExtensionHostResult: () => {
          const r = inFlightCtrl.getResult();
          if (r && typeof r.then === 'function') capturedInFlight();
          return r;
        },
      });
      const inFlightHandler = createDoctorHttpHandler({
        probes: {
          desktopBackend: async () => ({ bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true }),
          extensionPipe: () => inFlightProbes.extensionPipe(),
          extensionConnection: async () => ({ enabled: true, connected: false }),
          targetProbe: async () => ({ enabled: true, probed: false }),
        },
        getLocale: () => 'zh',
      });
      const srv = http.createServer((req, res) => inFlightHandler(req, res));
      await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${srv.address().port}${DOCTOR_ROUTE}`;
      try {
        let setupCall;
        if (modeName === 'ensure') {
          setupCall = inFlightCtrl.ensure({});
        } else {
          setupCall = inFlightCtrl.forceSetup({}).catch((err) => ({ rejected: err.message }));
        }
        const firstGetPromise = fetch(url, { headers: { 'x-wcu-request': '1' } }).then((r) => r.json());
        // Wait deterministically until Doctor's getExtensionHostResult actually captured the in-flight tracked Promise
        await capturedPromise;
        releaseInstall();
        const firstGet = await firstGetPromise;
        await setupCall;
        assert.equal(
          firstGet.layers.find((l) => l.id === 'extension_pipe')?.code,
          'STORAGE_ACL_DENIED',
          `In-flight ${modeName}() rejection must yield STORAGE_ACL_DENIED on first GET (not PIPE_STARTING)`,
        );
        // Immediate follow-up GET (within 15s cache window) must also return STORAGE_ACL_DENIED
        const cachedGet = await (await fetch(url, { headers: { 'x-wcu-request': '1' } })).json();
        assert.equal(cachedGet.cached, true);
        assert.equal(cachedGet.layers.find((l) => l.id === 'extension_pipe')?.code, 'STORAGE_ACL_DENIED');
      } finally {
        await new Promise((resolve) => srv.close(resolve));
      }
    }
  }

  // =========================================================================
  // 8. A2 Honest L4 authorizedTabCount states (ZH & EN) & L3 hasActiveBrowserTask linkage
  // =========================================================================
  {
    const baseProbes = {
      desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
      extensionPipe: { enabled: true, listener: { state: 'listening' } },
      extensionConnection: { enabled: true, connectedBrowsers: [{ app: 'edge', extensionVersion: '0.2.0' }] },
    };

    // 8a. authorizedTabCount === 0 (activeTabs > 0): ZH & EN, never claims 可操作 / ready
    for (const activeTabs of [1, 2]) {
      const zhZero = await runFourLayerDoctor({ ...baseProbes, targetProbe: { activeTabs, authorizedTabCount: 0 } }, { locale: 'zh' });
      assert.equal(zhZero.layers[3].status, 'ok');
      assert.equal(zhZero.layers[3].code, 'OK');
      assert.equal(zhZero.layers[3].facts.activeTabs, activeTabs);
      assert.equal(zhZero.layers[3].facts.authorizedTabCount, 0);
      assert.equal(zhZero.layers[3].summary, `检测到 ${activeTabs} 个标签页（尚未授权）`);
      assert.equal(zhZero.layers[3].detail, '将在浏览器任务需要访问时请求授权');
      assert.doesNotMatch(zhZero.layers[3].summary + zhZero.layers[3].detail, /可操作|已就绪|已授权/);

      const enZero = await runFourLayerDoctor({ ...baseProbes, targetProbe: { activeTabs, authorizedTabCount: 0 } }, { locale: 'en' });
      assert.equal(enZero.layers[3].status, 'ok');
      assert.equal(enZero.layers[3].code, 'OK');
      assert.equal(enZero.layers[3].facts.activeTabs, activeTabs);
      assert.equal(enZero.layers[3].facts.authorizedTabCount, 0);
      assert.equal(enZero.layers[3].summary, `${activeTabs} tab${activeTabs === 1 ? '' : 's'} detected (not yet authorized)`);
      assert.equal(enZero.layers[3].detail, 'Tab authorization will be requested when a browser task needs access.');
      assert.doesNotMatch(enZero.layers[3].summary + enZero.layers[3].detail, /\bready\b|operable/i);
    }

    // 8b. authorizedTabCount === undefined / null: never defaults to activeTabs
    for (const authVal of [undefined, null]) {
      for (const activeTabs of [1, 3]) {
        const targetProbe = authVal === undefined ? { activeTabs } : { activeTabs, authorizedTabCount: null };
        const zhUnknown = await runFourLayerDoctor({ ...baseProbes, targetProbe }, { locale: 'zh' });
        assert.equal(zhUnknown.layers[3].facts.activeTabs, activeTabs);
        assert.equal(zhUnknown.layers[3].facts.authorizedTabCount, null);
        assert.equal(zhUnknown.layers[3].summary, `检测到 ${activeTabs} 个标签页`);
        assert.equal(zhUnknown.layers[3].detail, '');
        assert.doesNotMatch(zhUnknown.layers[3].summary, /已授权|已就绪|可操作/);

        const enUnknown = await runFourLayerDoctor({ ...baseProbes, targetProbe }, { locale: 'en' });
        assert.equal(enUnknown.layers[3].facts.activeTabs, activeTabs);
        assert.equal(enUnknown.layers[3].facts.authorizedTabCount, null);
        assert.equal(enUnknown.layers[3].summary, `${activeTabs} tab${activeTabs === 1 ? '' : 's'} detected`);
        assert.equal(enUnknown.layers[3].detail, '');
        assert.doesNotMatch(enUnknown.layers[3].summary, /authorized|ready/i);
      }
    }

    // 8c. authorizedTabCount > 0 (singular, plural, and authorizedTabCount < activeTabs detail note)
    for (const tc of [
      { activeTabs: 1, authorizedTabCount: 1, zhSummary: '已授权 1 个标签页', zhDetail: '', enSummary: '1 authorized tab', enDetail: '' },
      { activeTabs: 3, authorizedTabCount: 3, zhSummary: '已授权 3 个标签页', zhDetail: '', enSummary: '3 authorized tabs', enDetail: '' },
      { activeTabs: 3, authorizedTabCount: 1, zhSummary: '已授权 1 个标签页', zhDetail: '共检测到 3 个标签页', enSummary: '1 authorized tab', enDetail: '3 tabs detected in total' },
      { activeTabs: 5, authorizedTabCount: 2, zhSummary: '已授权 2 个标签页', zhDetail: '共检测到 5 个标签页', enSummary: '2 authorized tabs', enDetail: '5 tabs detected in total' },
    ]) {
      const zhAuth = await runFourLayerDoctor({ ...baseProbes, targetProbe: { activeTabs: tc.activeTabs, authorizedTabCount: tc.authorizedTabCount } }, { locale: 'zh' });
      assert.equal(zhAuth.layers[3].status, 'ok');
      assert.equal(zhAuth.layers[3].facts.activeTabs, tc.activeTabs);
      assert.equal(zhAuth.layers[3].facts.authorizedTabCount, tc.authorizedTabCount);
      assert.equal(zhAuth.layers[3].summary, tc.zhSummary);
      assert.equal(zhAuth.layers[3].detail, tc.zhDetail);

      const enAuth = await runFourLayerDoctor({ ...baseProbes, targetProbe: { activeTabs: tc.activeTabs, authorizedTabCount: tc.authorizedTabCount } }, { locale: 'en' });
      assert.equal(enAuth.layers[3].status, 'ok');
      assert.equal(enAuth.layers[3].facts.activeTabs, tc.activeTabs);
      assert.equal(enAuth.layers[3].facts.authorizedTabCount, tc.authorizedTabCount);
      assert.equal(enAuth.layers[3].summary, tc.enSummary);
      assert.equal(enAuth.layers[3].detail, tc.enDetail);
    }

    // 8d. L3 hasActiveBrowserTask linkage: stays false on idle browser (activeTabs = 0) and true when real tabs are active
    const idleStandbyRep = await runFourLayerDoctor({
      desktopBackend: baseProbes.desktopBackend,
      extensionPipe: baseProbes.extensionPipe,
      extensionConnection: { enabled: true, connected: false, idleStandby: true },
      targetProbe: { activeTabs: 0 },
    }, { locale: 'en' });
    assert.equal(idleStandbyRep.layers[2].code, 'EXT_NOT_CONNECTED');
    assert.equal(idleStandbyRep.layers[2].healthy, true, 'Idle activeTabs=0 must keep hasActiveBrowserTask=false');
    assert.equal(idleStandbyRep.layers[2].idle, true);
    assert.equal(idleStandbyRep.layers[2].facts.idle, true);
    assert.equal(idleStandbyRep.layers[3].code, 'NO_ACTIVE_TAB');
    assert.equal(idleStandbyRep.layers[3].status, 'ok');
    assert.equal(idleStandbyRep.layers[3].healthy, true);
    assert.equal(idleStandbyRep.layers[3].summary, 'No active task tabs');
    assert.equal(idleStandbyRep.overall, 'ok');

    const activeStandbyRep = await runFourLayerDoctor({
      desktopBackend: baseProbes.desktopBackend,
      extensionPipe: baseProbes.extensionPipe,
      extensionConnection: { enabled: true, connected: false, idleStandby: true },
      targetProbe: { activeTabs: 2, authorizedTabCount: 1 },
    }, { locale: 'en' });
    assert.equal(activeStandbyRep.layers[2].code, 'EXT_NOT_CONNECTED');
    assert.equal(activeStandbyRep.layers[2].healthy, false, 'Real activeTabs>0 must flip hasActiveBrowserTask=true');
    assert.equal(activeStandbyRep.layers[2].idle, false);
    assert.equal(activeStandbyRep.layers[2].facts.idle, false);
    assert.equal(activeStandbyRep.overall, 'warn');

    // Connected idle browser (activeTabs = 0) stays overall ok without fabricating active tabs
    const connectedIdleRep = await runFourLayerDoctor({ ...baseProbes, targetProbe: { activeTabs: 0, browserTaskActive: false } }, { locale: 'zh' });
    assert.equal(connectedIdleRep.layers[2].status, 'ok');
    assert.equal(connectedIdleRep.layers[3].code, 'NO_ACTIVE_TAB');
    assert.equal(connectedIdleRep.layers[3].status, 'ok');
    assert.equal(connectedIdleRep.layers[3].healthy, true);
    assert.equal(connectedIdleRep.layers[3].idle, true);
    assert.equal(connectedIdleRep.layers[3].fix, null);
    assert.equal(connectedIdleRep.layers[3].facts.activeTabs, 0);
    assert.equal(connectedIdleRep.layers[3].facts.authorizedTabCount, null);
    assert.equal(connectedIdleRep.layers[3].summary, '暂无任务标签页');
    assert.equal(connectedIdleRep.layers[3].detail, '当前无进行中的浏览器任务，有任务时会自动打开或请求授权标签页');
    assert.deepEqual(connectedIdleRep.summaryCounts, { ok: 4, warn: 0, error: 0 });
    assert.equal(connectedIdleRep.overall, 'ok');

    const connectedIdleEnRep = await runFourLayerDoctor({ ...baseProbes, targetProbe: { activeTabs: 0, browserTaskActive: false } }, { locale: 'en' });
    assert.equal(connectedIdleEnRep.layers[3].code, 'NO_ACTIVE_TAB');
    assert.equal(connectedIdleEnRep.layers[3].status, 'ok');
    assert.equal(connectedIdleEnRep.layers[3].healthy, true);
    assert.equal(connectedIdleEnRep.layers[3].idle, true);
    assert.equal(connectedIdleEnRep.layers[3].fix, null);
    assert.equal(connectedIdleEnRep.layers[3].summary, 'No active task tabs');
    assert.equal(connectedIdleEnRep.layers[3].detail, 'No active browser task right now; tabs open or request approval automatically when needed.');
    assert.deepEqual(connectedIdleEnRep.summaryCounts, { ok: 4, warn: 0, error: 0 });
    assert.equal(connectedIdleEnRep.overall, 'ok');

    // 8e. L4 must NOT cascade into warn when L3 is disconnected and no browser task is active;
    //     L4 MUST still warn when browserTaskActive or expectedActiveTab is true with activeTabs === 0.
    const disconnectedIdleProbes = {
      desktopBackend: baseProbes.desktopBackend,
      extensionPipe: baseProbes.extensionPipe,
      extensionConnection: { enabled: true, connected: false, extensionInstalled: true },
    };

    const discIdleZh = await runFourLayerDoctor({ ...disconnectedIdleProbes, targetProbe: { activeTabs: 0, browserTaskActive: false } }, { locale: 'zh' });
    assert.equal(discIdleZh.layers[2].status, 'warn');
    assert.equal(discIdleZh.layers[2].healthy, false);
    assert.equal(discIdleZh.layers[2].code, 'EXT_NOT_CONNECTED');
    assert.equal(discIdleZh.layers[3].code, 'NO_ACTIVE_TAB');
    assert.equal(discIdleZh.layers[3].status, 'ok');
    assert.equal(discIdleZh.layers[3].healthy, true);
    assert.equal(discIdleZh.layers[3].idle, true);
    assert.equal(discIdleZh.layers[3].facts.idle, true);
    assert.equal(discIdleZh.layers[3].fix, null);
    assert.equal(discIdleZh.layers[3].detail, '等待浏览器连接后，有任务时会自动打开或请求授权标签页');
    assert.deepEqual(discIdleZh.summaryCounts, { ok: 3, warn: 1, error: 0 });
    assert.equal(discIdleZh.overall, 'warn');
    const discIdleSummaryZh = buildQuickTroubleshootSummary(discIdleZh, { locale: 'zh' });
    assert.match(discIdleSummaryZh, /正常 3 \/ 警告 1 \/ 异常 0/);
    assert.match(discIdleSummaryZh, /L3.*\[WARN\]/);
    assert.match(discIdleSummaryZh, /L4.*\[OK\]/);
    assert.match(discIdleSummaryZh, /关键错误码：EXT_NOT_CONNECTED$/m, 'Idle L4 must not emit NO_ACTIVE_TAB as a key error code');
    assert.equal(discIdleSummaryZh.includes('probe_target_page'), false, 'Idle L4 must not suggest probe_target_page');

    const discIdleEn = await runFourLayerDoctor({ ...disconnectedIdleProbes, targetProbe: { activeTabs: 0, browserTaskActive: false } }, { locale: 'en' });
    assert.equal(discIdleEn.layers[3].code, 'NO_ACTIVE_TAB');
    assert.equal(discIdleEn.layers[3].status, 'ok');
    assert.equal(discIdleEn.layers[3].healthy, true);
    assert.equal(discIdleEn.layers[3].idle, true);
    assert.equal(discIdleEn.layers[3].fix, null);
    assert.equal(discIdleEn.layers[3].detail, 'Waiting for a browser connection; tabs open or request approval automatically when needed.');
    assert.deepEqual(discIdleEn.summaryCounts, { ok: 3, warn: 1, error: 0 });
    assert.equal(discIdleEn.overall, 'warn');

    for (const [label, probes] of [
      ['L3 disconnected + browserTaskActive:true', { ...disconnectedIdleProbes, targetProbe: { activeTabs: 0, browserTaskActive: true } }],
      ['L3 connected + browserTaskActive:true', { ...baseProbes, targetProbe: { activeTabs: 0, browserTaskActive: true } }],
      ['L3 disconnected + expectedActiveTab:true', { ...disconnectedIdleProbes, targetProbe: { activeTabs: 0, expectedActiveTab: true } }],
      ['L3 connected + expectedActiveTab:true', { ...baseProbes, targetProbe: { activeTabs: 0, expectedActiveTab: true } }],
    ]) {
      const activeNoTabRep = await runFourLayerDoctor(probes, { locale: 'zh' });
      assert.equal(activeNoTabRep.layers[3].code, 'NO_ACTIVE_TAB', `${label}: code must stay NO_ACTIVE_TAB`);
      assert.equal(activeNoTabRep.layers[3].status, 'warn', `${label}: L4 must honestly warn`);
      assert.equal(activeNoTabRep.layers[3].healthy, false, `${label}: L4 healthy must be false`);
      assert.equal(activeNoTabRep.layers[3].idle, false, `${label}: L4 idle must be false`);
      assert.equal(activeNoTabRep.layers[3].fix?.action, 'probe_target_page', `${label}: L4 must offer probe_target_page fix`);
      assert.equal(activeNoTabRep.overall, 'warn', `${label}: overall must be warn`);
    }
  }

  // =========================================================================
  // 9. Issue #219: Inherited local sandbox group (CodexSandboxUsers) ACL block,
  //    lstat-ok storageAcl must NOT mask acl-failed/storage_untrusted,
  //    unregistered native host must NOT show false-green, & localized repair failure.
  // =========================================================================
  {
    const {
      createHostDoctorProbes,
      createRepairNativeHostHandler,
      createSerializedExtensionHostController,
    } = await import('../mcp/dsh-plugin.mjs');
    const codexRoot = path.join(root, 'issue-219-codex-acl');
    const codexHostDir = path.join(codexRoot, 'browser-host');
    const codexStateFile = path.join(codexRoot, 'ext-state.json');
    await mkdir(codexRoot, { recursive: true });
    // Even if an older/stale listening state exists, setup ACL failure MUST NOT show Layer 2 green!
    await writeFile(codexStateFile, JSON.stringify({ listener: { state: 'listening' }, browsers: [] }));

    const codexAclErr = 'Use a private NTFS folder for DSH data. Check inherited Allow rule on root for S-1-5-21-101010-202020-303030-1009 [local group: CodexSandboxUsers] (ReadAndExecute, Synchronize). See README [WCU-ACL].';
    const ctrl219 = createSerializedExtensionHostController({
      browsersFor: () => ['chrome', 'edge'],
      install: async () => { throw new Error(codexAclErr); },
    });
    await ctrl219.ensure({});

    const probes219 = createHostDoctorProbes({
      getDesired: () => ({ computerUseEnabled: true, browserEnabled: true, browserExtension: true, desktopTarget: 'quiet' }),
      getBridgeDiag: () => ({ registeredToolCount: 26 }),
      getConnection: () => ({}),
      getSelectionPending: () => 0,
      root: codexRoot,
      runtime: { browserExtension: { storageRoot: codexRoot, secretFile: path.join(codexHostDir, 'secret'), stateFile: codexStateFile } },
      getExtensionHostResult: () => ctrl219.getResult(),
    });
    const pipe219 = await probes219.extensionPipe();
    assert.equal(pipe219.nativeHostIssue, 'acl-failed');
    assert.equal(pipe219.aclRuleHint?.principal, 'local group: CodexSandboxUsers');
    assert.equal(pipe219.aclRuleHint?.ruleSource, 'inherited');
    assert.equal(pipe219.aclRuleHint?.rights, 'ReadAndExecute, Synchronize');
    assert.equal(JSON.stringify(pipe219).includes('S-1-5-21-101010'), false, 'Probe output must never leak raw SID');

    // Run Doctor WITH an lstat-only healthy storageAcl in probes (simulating non-reparse folder on Windows)
    for (const locale of ['zh', 'en']) {
      const rep219 = await runFourLayerDoctor({
        desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
        extensionPipe: pipe219,
        browserExtension: { enabled: true, connected: false },
        targetProbe: { enabled: true, probed: false },
        storageAcl: { checked: true, exists: true, ok: true, status: 'ok', healthy: true, code: 'OK', reparsePoint: false, issues: [] },
      }, {
        locale,
      });
      const l2 = rep219.layers.find((l) => l.id === 'extension_pipe');
      assert.equal(l2.status, 'error', `lstat-ok storageAcl must NOT mask acl-failed (${locale})`);
      assert.equal(l2.code, 'STORAGE_ACL_DENIED');
      assert.equal(l2.askDshPromptKey, 'doctorAskDshAcl');
      assert.equal(l2.facts.storageAcl?.ruleHint?.principal, 'local group: CodexSandboxUsers');
      assert.match(l2.summary, locale === 'zh' ? /桥接注册/ : /bridge registration/i);
      assert.match(l2.summary, /com\.dsh\.computer_use/);
      assert.match(l2.detail, /CodexSandboxUsers/);
      assert.doesNotMatch(l2.detail, /com\.dsh\.computer_use/, 'Layer 2 detail must not repeat com.dsh.computer_use already shown in summary');
      assert.match(l2.detail, /AppData/);
      assert.match(l2.detail, /\[WCU-ACL\]/);
      assert.equal(JSON.stringify(l2).includes('S-1-5-21-101010'), false, 'Layer 2 output must never leak raw SID');
      assert.equal(JSON.stringify(l2).includes('issue-219-codex-acl'), false, 'Layer 2 output must never leak local paths');
    }

    // Production repair_native_host failure returns bilingual message/messageEn with CodexSandboxUsers & refreshes layers
    // Also exercises doctorHttpInvalidate wiring (no ReferenceError on doctorHttpHandler)
    let doctorHttpInvalidate = null;
    let httpInvalidateCalls = 0;
    const repair219 = createRepairNativeHostHandler({
      getLatestSettings: () => ({ computerUseEnabled: true, browserEnabled: true, browserExtension: true }),
      isExtensionSetupEnabled: () => true,
      setupExtensionHost: (latest, opts) => ctrl219.forceSetup(latest, opts),
      invalidateDoctorCache: (opts) => (probes219.invalidateCache?.(opts), doctorHttpInvalidate?.()),
    });
    const handler219 = createDoctorHttpHandler({
      probes: {
        desktopBackend: async () => ({ bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true }),
        extensionPipe: () => probes219.extensionPipe(),
        extensionConnection: async () => ({ enabled: true, connected: false }),
        targetProbe: async () => ({ enabled: true, probed: false }),
      },
      fixHandlers: { repair_native_host: repair219 },
      getLocale: () => 'en',
    });
    assert.equal(typeof handler219.invalidateCache, 'function', 'Doctor HTTP handler must expose invalidateCache()');
    doctorHttpInvalidate = () => { httpInvalidateCalls += 1; handler219.invalidateCache?.(); };
    const pluginSrc219 = await readFile(new URL('../mcp/dsh-plugin.mjs', import.meta.url), 'utf8');
    assert.equal(pluginSrc219.includes('doctorHttpHandler'), false, 'mcp/dsh-plugin.mjs must never reference undeclared doctorHttpHandler');
    assert.match(pluginSrc219, /repair_native_host:\s*createRepairNativeHostHandler\(\{[\s\S]{0,400}?doctorHttpInvalidate\?\.\(\)/, 'repair_native_host must wire doctorHttpInvalidate?.()');
    const srv219 = http.createServer((req, res) => handler219(req, res));
    await new Promise((resolve) => srv219.listen(0, '127.0.0.1', resolve));
    const url219 = `http://127.0.0.1:${srv219.address().port}${DOCTOR_ROUTE}`;
    try {
      const fixRes = await fetch(url219, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ op: 'fix', action: 'repair_native_host', layer: 2 }),
      });
      const fixJson = await fixRes.json();
      assert.equal(fixJson.ok, false);
      assert.equal(fixJson.error, 'STORAGE_ACL_DENIED');
      assert.ok(httpInvalidateCalls >= 1, 'repair_native_host must invalidate Doctor HTTP cache cleanly');
      assert.match(String(fixJson.message || ''), /CodexSandboxUsers/);
      assert.match(String(fixJson.messageEn || ''), /CodexSandboxUsers/);
      assert.equal(JSON.stringify(fixJson).includes('S-1-5-21-101010'), false);
      assert.equal(fixJson.layers.find((l) => l.id === 'extension_pipe')?.code, 'STORAGE_ACL_DENIED');
    } finally {
      await new Promise((resolve) => srv219.close(resolve));
    }

    // Unregistered native host (even with listening pipe & existing host files) must NOT report false-green OK!
    const unregRoot = path.join(root, 'issue-219-unreg');
    const unregHostDir = path.join(unregRoot, 'browser-host');
    const unregStateFile = path.join(unregRoot, 'ext-state.json');
    await mkdir(unregHostDir, { recursive: true });
    await writeFile(path.join(unregHostDir, 'secret'), 's'.repeat(32));
    await writeFile(path.join(unregHostDir, 'host-config.json'), '{}');
    await writeFile(unregStateFile, JSON.stringify({ listener: { state: 'listening' }, browsers: [] }));
    const unregProbes = createHostDoctorProbes({
      getDesired: () => ({ computerUseEnabled: true, browserEnabled: true, browserExtension: true, desktopTarget: 'quiet' }),
      getBridgeDiag: () => ({ registeredToolCount: 26 }),
      getConnection: () => ({}),
      getSelectionPending: () => 0,
      root: unregRoot,
      runtime: { browserExtension: { storageRoot: unregRoot, secretFile: path.join(unregHostDir, 'secret'), stateFile: unregStateFile } },
      getExtensionHostResult: () => null,
      getExtensionHostState: () => ({ registrations: { chrome: false, edge: false } }),
      getInstalledBrowsers: () => ['chrome', 'edge'],
    });
    const unregPipe = await unregProbes.extensionPipe();
    assert.equal(unregPipe.nativeHostRegistered, false, 'Missing HKCU registration in registrations map must mark nativeHostRegistered=false even when host files exist');
    const unregRep = await runFourLayerDoctor({
      desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
      extensionPipe: unregPipe,
      browserExtension: { enabled: true, connected: false },
      targetProbe: { enabled: true, probed: false },
    }, { locale: 'zh' });
    const unregL2 = unregRep.layers.find((l) => l.id === 'extension_pipe');
    assert.equal(unregL2.status, 'error');
    assert.equal(unregL2.code, 'NATIVE_HOST_NOT_REGISTERED');
    assert.equal(unregL2.fix?.action, 'repair_native_host');

    // Matrix check: no false-red when (a) Firefox-only is registered, or (b) storageRoot is unconfigured/not created yet.
    const fxOnlyProbes = createHostDoctorProbes({
      getDesired: () => ({ computerUseEnabled: true, browserEnabled: true, browserExtension: true, desktopTarget: 'quiet' }),
      getBridgeDiag: () => ({ registeredToolCount: 26 }),
      getConnection: () => ({}),
      getSelectionPending: () => 0,
      root: unregRoot,
      runtime: { browserExtension: { storageRoot: unregRoot, secretFile: path.join(unregRoot, 'missing-dir', 'secret'), stateFile: unregStateFile } },
      getExtensionHostResult: () => null,
      getExtensionHostState: () => ({ registrations: { firefox: true } }),
      getInstalledBrowsers: () => ['firefox'],
    });
    const fxOnlyPipe = await fxOnlyProbes.extensionPipe();
    assert.notEqual(fxOnlyPipe.nativeHostRegistered, false, 'Firefox-only registered host must NOT false-red as NATIVE_HOST_NOT_REGISTERED');

    const firstRunMissingStorageRoot = path.join(root, 'not-created-yet-storage');
    const firstRunProbes = createHostDoctorProbes({
      getDesired: () => ({ computerUseEnabled: true, browserEnabled: true, browserExtension: true, desktopTarget: 'quiet' }),
      getBridgeDiag: () => ({ registeredToolCount: 26 }),
      getConnection: () => ({}),
      getSelectionPending: () => 0,
      root: unregRoot,
      runtime: { browserExtension: { storageRoot: firstRunMissingStorageRoot, secretFile: path.join(firstRunMissingStorageRoot, 'browser-host', 'secret'), stateFile: unregStateFile } },
      getExtensionHostResult: () => null,
      getExtensionHostState: () => ({ registrations: {} }),
      getInstalledBrowsers: () => [],
    });
    const firstRunPipe = await firstRunProbes.extensionPipe();
    assert.notEqual(firstRunPipe.nativeHostRegistered, false, 'Uncreated storageRoot on first run must NOT false-red as NATIVE_HOST_NOT_REGISTERED');
  }

  // =========================================================================
  // 10. Issue #219 Item 1: Layer 2 secondaryFix (reset_storage_acl),
  //     createDoctorHttpHandler body allowlist + confirmed passthrough, and
  //     createResetStorageAclHandler confirmation gate, recovery, & redaction.
  // =========================================================================
  {
    const { createResetStorageAclHandler } = await import('../mcp/dsh-plugin.mjs');

    // 10a. Layer 2 STORAGE_ACL_DENIED includes both fix & secondaryFix (reset_storage_acl, requiresConfirm: true);
    //      unresolvedSid: true switches confirmKey to doctorResetStorageAclConfirmUnresolved;
    //      STORAGE_REPARSE_POINT_DENIED MUST NOT expose secondaryFix.
    const normalAclRep = await runFourLayerDoctor({
      desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
      extensionPipe: {
        enabled: true,
        nativeHostIssue: 'acl-failed',
        aclRuleHint: {
          kind: 'allow_rule',
          ruleSource: 'inherited',
          target: 'root',
          principal: 'local group: CodexSandboxUsers',
          rights: 'ReadAndExecute, Synchronize',
          unresolvedSid: false,
        },
      },
      extensionConnection: { enabled: true, connected: false },
      targetProbe: { activeTabs: 0 },
    }, { locale: 'zh' });
    const l2NormalAcl = normalAclRep.layers.find((l) => l.id === 'extension_pipe');
    assert.equal(l2NormalAcl.code, 'STORAGE_ACL_DENIED');
    assert.equal(l2NormalAcl.fix?.action, 'repair_native_host');
    assert.equal(l2NormalAcl.secondaryFix?.action, 'reset_storage_acl');
    assert.equal(l2NormalAcl.secondaryFix?.requiresConfirm, true);
    assert.equal(l2NormalAcl.secondaryFix?.confirmKey, 'doctorResetStorageAclConfirm');
    assert.equal(l2NormalAcl.secondaryFix?.confirmBtnKey, 'doctorResetStorageAclConfirmBtn');

    const unresolvedAclRep = await runFourLayerDoctor({
      desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
      extensionPipe: {
        enabled: true,
        listener: {
          state: 'error',
          reason: 'storage_untrusted',
          message: 'Use a private NTFS folder for DSH data. Check explicit Allow rule on root for S-1-5-21-601226627-751619230-1296381172-1002 [unresolved SID] (ReadAndExecute, Synchronize). See README [WCU-ACL].',
        },
      },
      extensionConnection: { enabled: true, connected: false },
      targetProbe: { activeTabs: 0 },
    }, { locale: 'en' });
    const l2UnresolvedAcl = unresolvedAclRep.layers.find((l) => l.id === 'extension_pipe');
    assert.equal(l2UnresolvedAcl.code, 'STORAGE_ACL_DENIED');
    assert.equal(l2UnresolvedAcl.fix?.action, 'repair_native_host');
    assert.equal(l2UnresolvedAcl.secondaryFix?.action, 'reset_storage_acl');
    assert.equal(l2UnresolvedAcl.secondaryFix?.requiresConfirm, true);
    assert.equal(l2UnresolvedAcl.secondaryFix?.confirmKey, 'doctorResetStorageAclConfirmUnresolved');

    const reparseRep = await runFourLayerDoctor({
      desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
      extensionPipe: { enabled: true, nativeHostIssue: 'reparse-point' },
      extensionConnection: { enabled: true, connected: false },
      targetProbe: { activeTabs: 0 },
    }, { locale: 'zh' });
    const l2Reparse = reparseRep.layers.find((l) => l.id === 'extension_pipe');
    assert.equal(l2Reparse.code, 'STORAGE_REPARSE_POINT_DENIED');
    assert.equal(l2Reparse.fix?.action, 'repair_native_host');
    assert.equal(l2Reparse.secondaryFix, undefined, 'STORAGE_REPARSE_POINT_DENIED must never offer reset_storage_acl secondaryFix');

    // 10b. createDoctorHttpHandler rejects path-bearing fields (root/path/dir/target -> 400 INVALID_BODY)
    //      and forwards confirmed boolean accurately to reset_storage_acl handler.
    const receivedConfirmed = [];
    const httpGateHandler = createDoctorHttpHandler({
      probes: {
        desktopBackend: () => ({ bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true }),
        extensionPipe: () => ({ enabled: true, listener: { state: 'listening' } }),
        extensionConnection: () => ({ enabled: true, connected: true }),
        targetProbe: () => ({ activeTabs: 1 }),
      },
      fixHandlers: {
        reset_storage_acl: async ({ confirmed }) => {
          receivedConfirmed.push(confirmed);
          return confirmed === true
            ? { ok: true, fixed: true, action: 'reset_storage_acl' }
            : { ok: false, fixed: false, action: 'reset_storage_acl', error: 'CONFIRMATION_REQUIRED' };
        },
      },
    });
    const gateSrv = http.createServer((req, res) => httpGateHandler(req, res));
    await new Promise((resolve) => gateSrv.listen(0, '127.0.0.1', resolve));
    const gateUrl = `http://127.0.0.1:${gateSrv.address().port}${DOCTOR_ROUTE}`;
    try {
      for (const badField of ['root', 'path', 'dir', 'target']) {
        const res = await fetch(gateUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
          body: JSON.stringify({ op: 'fix', action: 'reset_storage_acl', layer: 2, confirmed: true, [badField]: 'C:\\Users\\Victim\\AppData\\Local' }),
        });
        assert.equal(res.status, 400, `POST with forbidden field "${badField}" must return 400`);
        const json = await res.json();
        assert.equal(json.error, 'INVALID_BODY', `POST with forbidden field "${badField}" must return INVALID_BODY`);
      }
      assert.deepEqual(receivedConfirmed, [], 'Forbidden path-bearing fields must be rejected before calling reset_storage_acl');

      // Prime Doctor GET cache so we can also prove unconfirmed rejection never clears cache
      const primedGet = await (await fetch(gateUrl, { headers: { 'x-wcu-request': '1' } })).json();
      assert.equal(primedGet.ok, true);

      for (const badBody of [
        { op: 'fix', action: 'reset_storage_acl', layer: 2 },
        { op: 'fix', action: 'reset_storage_acl', layer: 2, confirmed: false },
        { op: 'fix', action: 'reset_storage_acl', layer: 2, confirmed: 'true' },
      ]) {
        const unconfirmedRes = await fetch(gateUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
          body: JSON.stringify(badBody),
        });
        assert.equal(unconfirmedRes.status, 400, `Unconfirmed ${JSON.stringify(badBody)} must return 400`);
        const unconfirmedJson = await unconfirmedRes.json();
        assert.equal(unconfirmedJson.ok, false);
        assert.equal(unconfirmedJson.fixed, false);
        assert.equal(unconfirmedJson.error, 'CONFIRMATION_REQUIRED');
        assert.equal(unconfirmedJson.action, 'reset_storage_acl');
        assert.equal(unconfirmedJson.layer, 2);
      }
      assert.deepEqual(receivedConfirmed, [], 'Framework confirmation gate must reject unconfirmed calls with ZERO handler invocations');
      const stillCachedGet = await (await fetch(gateUrl, { headers: { 'x-wcu-request': '1' } })).json();
      assert.equal(stillCachedGet.cached, true, 'Framework confirmation rejection must not clear Doctor GET cache');

      const confirmedRes = await fetch(gateUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ op: 'fix', action: 'reset_storage_acl', layer: 2, confirmed: true }),
      });
      assert.equal(confirmedRes.status, 200);
      const confirmedJson = await confirmedRes.json();
      assert.equal(confirmedJson.ok, true);
      assert.equal(confirmedJson.fixed, true);
      assert.deepEqual(receivedConfirmed, [true], 'createDoctorHttpHandler must invoke handler only when confirmed === true');
    } finally {
      await new Promise((resolve) => gateSrv.close(resolve));
    }

    // 10c. createResetStorageAclHandler: confirmation gate, full recovery wiring, and redacted error codes
    let resetCalls = 0;
    let setupCalls = [];
    let invalidateCalls = [];
    let recoveredCalls = [];
    let nextResetError = null;
    const latestSettings = { computerUseEnabled: true, browserEnabled: true, browserExtension: true };
    const resetHandler = createResetStorageAclHandler({
      getLatestSettings: () => latestSettings,
      isExtensionSetupEnabled: () => true,
      resetStorageAcl: async () => {
        resetCalls += 1;
        if (nextResetError) {
          const err = nextResetError;
          nextResetError = null;
          throw err;
        }
        return { ok: true, reset: true };
      },
      setupExtensionHost: async (latest, opts) => {
        setupCalls.push({ latest, opts });
        return { registrations: { edge: 'added' } };
      },
      invalidateDoctorCache: (opts) => {
        invalidateCalls.push(opts);
      },
      onRecovered: async (res) => {
        recoveredCalls.push(res);
      },
    });

    // Unconfirmed calls MUST return CONFIRMATION_REQUIRED with zero side effects
    for (const badConfirmed of [undefined, false, 'true', 1]) {
      const r = await resetHandler(badConfirmed === undefined ? {} : { confirmed: badConfirmed });
      assert.equal(r.ok, false);
      assert.equal(r.fixed, false);
      assert.equal(r.error, 'CONFIRMATION_REQUIRED');
    }
    assert.equal(resetCalls, 0, 'Unconfirmed reset_storage_acl must never invoke resetStorageAcl');
    assert.equal(setupCalls.length, 0, 'Unconfirmed reset_storage_acl must never invoke setupExtensionHost');
    assert.equal(invalidateCalls.length, 0, 'Unconfirmed reset_storage_acl must never invalidate cache');
    assert.equal(recoveredCalls.length, 0, 'Unconfirmed reset_storage_acl must never invoke onRecovered');

    // Confirmed call executes resetStorageAcl -> setupExtensionHost(latest, {force:true}) -> invalidateDoctorCache -> onRecovered
    const okReset = await resetHandler({ confirmed: true });
    assert.deepEqual(okReset, { ok: true, fixed: true, action: 'reset_storage_acl' });
    assert.equal(resetCalls, 1);
    assert.equal(setupCalls.length, 1);
    assert.deepEqual(setupCalls[0], { latest: latestSettings, opts: { force: true } });
    assert.equal(invalidateCalls.length, 1);
    assert.deepEqual(invalidateCalls[0], { preserveWritable: true });
    assert.equal(recoveredCalls.length, 1);
    assert.deepEqual(recoveredCalls[0], { registrations: { edge: 'added' } });

    // Error classification & strict zero-path / zero-SID redaction for OWNER_DENIED / ELOOP / UNSAFE_PATH / TIMEOUT
    const errorCases = [
      {
        code: 'WCU_ACL_RESET_OWNER_DENIED',
        rawMessage: 'Refusing ACL reset on C:\\Users\\SecretAlice\\AppData\\Local\\dsh-computer-use-win owned by S-1-5-21-777888999-111222333-444555666-1009 [WCU-ACL-OWNER-DENIED].',
        expectedError: 'WCU_ACL_RESET_OWNER_DENIED',
      },
      {
        code: 'ELOOP',
        rawMessage: 'Hard link is not allowed inside managed subtree C:\\Users\\SecretAlice\\AppData\\Local\\dsh-computer-use-win\\browser-host [WCU-ACL-HARDLINK-DENIED].',
        expectedError: 'ELOOP',
        expectZh: /硬链接/,
        expectEn: /hard link/i,
      },
      {
        code: 'WCU_ACL_RESET_UNSAFE_PATH',
        rawMessage: 'Refusing protected system or profile root C:\\Users\\SecretAlice\\AppData\\Local for S-1-5-21-777888999-111222333-444555666-1009 [WCU-ACL-UNSAFE-PATH].',
        expectedError: 'WCU_ACL_RESET_UNSAFE_PATH',
      },
      {
        code: 'ETIMEDOUT',
        killed: true,
        signal: 'SIGTERM',
        rawMessage: 'Command timed out on C:\\Users\\SecretAlice\\AppData\\Local\\dsh-computer-use-win S-1-5-21-777888999-111222333-444555666-1009',
        expectedError: 'WCU_ACL_RESET_TIMEOUT',
        expectZh: /安全重试/,
        expectEn: /safe to retry/i,
      },
    ];
    const prodResetHttp = createDoctorHttpHandler({
      probes: {
        desktopBackend: () => ({ bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true }),
        extensionPipe: () => ({ enabled: true, nativeHostIssue: 'acl-failed' }),
        extensionConnection: () => ({ enabled: true, connected: false }),
        targetProbe: () => ({ activeTabs: 0 }),
      },
      fixHandlers: { reset_storage_acl: resetHandler },
    });
    const prodResetSrv = http.createServer((req, res) => prodResetHttp(req, res));
    await new Promise((resolve) => prodResetSrv.listen(0, '127.0.0.1', resolve));
    const prodResetUrl = `http://127.0.0.1:${prodResetSrv.address().port}${DOCTOR_ROUTE}`;
    try {
      for (const tc of errorCases) {
        const err = new Error(tc.rawMessage);
        err.code = tc.code;
        if (tc.killed) err.killed = true;
        if (tc.signal) err.signal = tc.signal;
        nextResetError = err;
        const prevInvalidations = invalidateCalls.length;
        const prevRecovered = recoveredCalls.length;
        const httpRes = await fetch(prodResetUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
          body: JSON.stringify({ op: 'fix', action: 'reset_storage_acl', layer: 2, confirmed: true }),
        });
        assert.equal(httpRes.status, 200);
        const body = await httpRes.json();
        assert.equal(body.ok, false);
        assert.equal(body.fixed, false);
        assert.equal(body.error, tc.expectedError, `Expected ${tc.expectedError}, got ${body.error}`);
        assert.ok(typeof body.message === 'string' && body.message.length > 0);
        assert.ok(typeof body.messageEn === 'string' && body.messageEn.length > 0);
        if (tc.expectZh) assert.match(body.message, tc.expectZh);
        if (tc.expectEn) assert.match(body.messageEn, tc.expectEn);
        assert.equal(invalidateCalls.length, prevInvalidations + 1, `${tc.code} failure must still invalidate Doctor cache`);
        assert.equal(recoveredCalls.length, prevRecovered, `${tc.code} failure must not invoke onRecovered`);
        const serialized = JSON.stringify(body);
        for (const leak of ['SecretAlice', 'AppData\\Local', 'S-1-5-21-777888999']) {
          assert.equal(serialized.includes(leak), false, `${tc.code} response must never leak "${leak}"`);
        }
      }
    } finally {
      await new Promise((resolve) => prodResetSrv.close(resolve));
    }
  }

  console.log(JSON.stringify({
    passed: true,
    suite: 'v7-w5-doctor-honest-probes',
    diagnosticsParity: true,
    vmHonestProbes: true,
    privilegeAndInterception: true,
    fixActionsContractAndDegraded: true,
    quickTroubleshootSummary: true,
    issue180AclReadOnlyDiagnostic: true,
    issue208SetupAclPropagation: true,
    issue219CodexSandboxAclAndUnreg: true,
    issue219ResetStorageAclContract: true,
    honestTabAuthAndL3Linkage: true,
  }));
} finally {
  await rm(root, { recursive: true, force: true });
}
