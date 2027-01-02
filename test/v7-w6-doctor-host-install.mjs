// Wave 6A W6A-09 verification suite:
// 1. RED-08: TURN_REPORT_ROUTE narrows allowedImageDirs (rejects arbitrary os.tmpdir() images),
//    forwards dynamic locale (en/zh), and enforces resolveSessionId cross-session isolation.
// 2. RED-09: HANDOFF_ROUTE enforces resolveSessionId against spoofed body.sessionId,
//    and GET /api/hyperv forwards ?target= (and settings fallback) to backend.probe({ target }).
// 3. 4-Layer Doctor & 8 Fixes honest closure:
//    - fixResult.ok === false NEVER lies fixed: true
//    - L4 never fakes activeTabs: 1 when browserEnabled && no active browser/tabs
//    - L3 invokes extensionHostState() & extensionInProfiles() activating all 4 real branches
//      (CUSTOM_PROFILE_UNREGISTERED, EXT_DISABLED, EXT_NOT_INSTALLED, CUSTOM_PROFILE_EXT_MISSING)
//    - Zero internal issue numbers (#92/#115/#145/#154/#159) in user-facing text
//    - Win11 Smart App Control clear guidance on L1 & L2
//    - WSL2 L2/L3 report ISOLATED_IN_WSL2 (never EXTENSION_DISABLED) & failed localAppData never caches null
//    - Secondary Broker listener.state === 'connected' preserved in diagnostics.mjs & L2
//    - vm-backends.mjs WCU_HYPERV_DESKTOP_LOCKED structured fields on diagnostics & configure
// 4. F-4.1 & F-5.1 (browser-extension-install.mjs):
//    - CJK OEM (GBK/Shift-JIS/EUC-KR) reg query decoding & registeredValue match
//    - host.cmd includes @chcp 65001 >nul for CJK paths while keeping ASCII compatibility
//    - Defender EBUSY/EPERM/EACCES rename backoff retry (up to 8 attempts, 50-400ms) + compileHost integration
//    - Corrupted secret file rebuild + zero-flash windowsHide audit
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFENDER_RENAME_DELAYS_MS,
  buildHostCmdContent,
  decodeRegOutput,
  extensionHostState,
  installExtensionHost,
  registeredValue,
  renameWithDefenderRetry,
} from '../mcp/browser-extension-install.mjs';
import {
  browserExtensionDiagnostics,
  sanitizeBrowserExtensionDiagnostics,
} from '../mcp/diagnostics.mjs';
import {
  DOCTOR_ROUTE,
  buildQuickTroubleshootSummary,
  createDoctorHttpHandler,
  evaluateWsl2Doctor,
  resetWslDoctorCacheForTest,
  runFourLayerDoctor,
} from '../mcp/doctor.mjs';
import {
  buildTurnReportAllowedImageDirs,
  createHostDoctorProbes,
  createHostHandoffRoute,
  createHostHypervRoute,
  createHostTurnReportRoute,
  createRegisterCustomBrowserHandler,
  resolveHostRequestSessionId,
} from '../mcp/dsh-plugin.mjs';
import {
  HANDOFF_ROUTE,
  createHandoffHttpHandler,
  createHandoffStore,
} from '../mcp/handoff-store.mjs';
import { HYPERV_ROUTE } from '../mcp/hyperv-relay.mjs';
import { normalizeSettings } from '../mcp/settings.mjs';
import { TURN_REPORT_ROUTE } from '../mcp/turn-report.mjs';
import {
  GUEST_DESKTOP_LOCKED_CODE,
  buildVmDiagnostics,
  normalizeVmConfigureResult,
} from '../mcp/vm-backends.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-w6-doctor-host-install-'));
const results = {};

function makeMockRes() {
  const res = {
    status: 0,
    headers: {},
    body: '',
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers ?? {};
      this.headersSent = true;
    },
    end(chunk) {
      if (chunk !== undefined) this.body += String(chunk);
      this.writableEnded = true;
    },
  };
  return res;
}

function makeMockJsonReq({ method = 'POST', url, headers = {}, body, ...extra } = {}) {
  const payload = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
  const baseHeaders = {
    host: '127.0.0.1:43120',
    origin: 'http://127.0.0.1:43120',
    'x-wcu-request': '1',
    'sec-fetch-site': 'same-origin',
    'content-type': 'application/json',
    ...headers,
  };
  return {
    method,
    url,
    headers: baseHeaders,
    socket: { remoteAddress: '127.0.0.1' },
    ...extra,
    async *[Symbol.asyncIterator]() {
      if (payload) yield Buffer.from(payload, 'utf8');
    },
  };
}

try {
  // =========================================================================
  // 1. RED-08: TURN_REPORT_ROUTE allowedImageDirs + locale + resolveSessionId
  // =========================================================================
  {
    const ctrlDir = path.join(root, 'ctrl');
    const fakeTmp = path.join(root, 'fake-tmp');
    const fakeData = path.join(root, 'fake-data');
    const allowedBrowserShots = path.join(fakeTmp, 'dsh-wcu-browser-screenshots');
    const outsideTmpShot = path.join(fakeTmp, 'other-app-secret.png');
    const allowedCtrlShot = path.join(ctrlDir, 'allowed-ctrl.png');
    const allowedBrowserShot = path.join(allowedBrowserShots, 'allowed-browser.png');
    const reportOutDir = path.join(root, 'reports-out');

    await mkdir(ctrlDir, { recursive: true });
    await mkdir(allowedBrowserShots, { recursive: true });
    await mkdir(fakeData, { recursive: true });
    await writeFile(outsideTmpShot, TINY_PNG);
    await writeFile(allowedCtrlShot, TINY_PNG);
    await writeFile(allowedBrowserShot, TINY_PNG);

    const allowedDirs = buildTurnReportAllowedImageDirs({
      controlDir: ctrlDir,
      tmpDir: fakeTmp,
      dataRoot: fakeData,
    });
    assert.equal(allowedDirs.includes(path.resolve(fakeTmp)), false, 'allowedImageDirs must NEVER include raw os.tmpdir()');
    assert.equal(allowedDirs.includes(path.resolve(fakeData)), false, 'allowedImageDirs must NEVER include raw pluginDataRoot()');
    assert.equal(allowedDirs.includes(path.resolve(ctrlDir)), true);
    assert.equal(allowedDirs.includes(path.resolve(allowedBrowserShots)), true);

    let uiLocale = 'en-US';
    const timelines = {
      'sess-owner': {
        sessionId: 'sess-owner',
        turn: 1,
        steps: [
          {
            id: 's1',
            tool: 'screenshot',
            ok: true,
            lane: 'browser',
            pageTitle: 'Owner Page',
            screenshotPath: allowedBrowserShot,
          },
        ],
      },
      'sess-victim': {
        sessionId: 'sess-victim',
        turn: 1,
        steps: [
          {
            id: 'v1',
            tool: 'screenshot',
            ok: true,
            lane: 'desktop',
            pageTitle: 'VICTIM_CONFIDENTIAL_TITLE',
            screenshotPath: allowedCtrlShot,
          },
        ],
      },
    };

    const route = createHostTurnReportRoute({
      allowedImageDirs: allowedDirs,
      outDir: reportOutDir,
      loadTurnTimeline: (sid) => timelines[sid] ?? null,
      resolveSessionId: resolveHostRequestSessionId,
      getLocale: () => uiLocale,
    });

    // 1a. Reject external os.tmpdir() image while embedding controlled subdir image, AND follow en-US locale!
    const resEn = makeMockRes();
    await route(makeMockJsonReq({
      url: TURN_REPORT_ROUTE,
      peer: { sessionId: 'sess-img-check' },
      body: {
        sessionId: 'sess-img-check',
        calls: [
          { id: 'c_evil', name: 'screenshot', receipt: { verification: 'observed', screenshot: { path: outsideTmpShot } } },
          { id: 'c_ok', name: 'screenshot', receipt: { verification: 'observed', screenshot: { path: allowedCtrlShot } } },
        ],
      },
    }), resEn);
    assert.equal(resEn.status, 200);
    const bodyEn = JSON.parse(resEn.body);
    assert.equal(bodyEn.ok, true);
    assert.equal(bodyEn.locale, 'en', 'English UI locale must export an English turn report');
    assert.equal(bodyEn.embeddedScreenshots, 1, 'Only controlled dir screenshot may be embedded; os.tmpdir() outside shot MUST be rejected');
    assert.equal(bodyEn.skippedScreenshots, 1, 'Outside os.tmpdir() screenshot must be skipped');
    assert.match(bodyEn.html, /<html lang="en">/);

    // 1b. Switching DSH locale to zh-CN dynamically switches exported report to Chinese
    uiLocale = 'zh-CN';
    const resZh = makeMockRes();
    await route(makeMockJsonReq({
      url: TURN_REPORT_ROUTE,
      dshSessionId: 'sess-owner',
      body: {
        // Omitting sessionId automatically binds to trusted session 'sess-owner'
        turnId: 1,
      },
    }), resZh);
    assert.equal(resZh.status, 200);
    const bodyZh = JSON.parse(resZh.body);
    assert.equal(bodyZh.locale, 'zh');
    assert.match(bodyZh.html, /Owner Page/);
    assert.equal(bodyZh.embeddedScreenshots, 1);

    // 1c. Cross-session spoof in body.sessionId MUST be rejected with 403 and zero victim data!
    const resCross = makeMockRes();
    await route(makeMockJsonReq({
      url: TURN_REPORT_ROUTE,
      peer: { sessionId: 'sess-owner' },
      body: { sessionId: 'sess-victim', turnId: 1 },
    }), resCross);
    assert.equal(resCross.status, 403);
    const bodyCross = JSON.parse(resCross.body);
    assert.equal(bodyCross.ok, false);
    assert.equal(bodyCross.error, 'TURN_REPORT_SESSION_MISMATCH');
    assert.equal(resCross.body.includes('VICTIM_CONFIDENTIAL_TITLE'), false);

    results.red08TurnReportHardening = true;
  }

  // =========================================================================
  // 2. RED-09: HANDOFF_ROUTE resolveSessionId + GET /api/hyperv target forwarding
  // =========================================================================
  {
    const hfCtrl = path.join(root, 'hf-ctrl');
    await mkdir(hfCtrl, { recursive: true });
    const store = createHandoffStore({ controlDir: hfCtrl, watchInbox: false });
    try {
      const rec = store.requestHandoff({
        sessionId: 'sess-victim',
        reason: 'login_required',
        riskLevel: 'high',
        where: { surface: 'browser', browserTab: 't1', origin: 'https://bank.example.test' },
      });
      const knownSessions = new Set(['sess-victim', 'sess-attacker']);
      const handoffHandler = createHostHandoffRoute(store, {
        resolveSessionId: (req) => resolveHostRequestSessionId(req, { findSession: (id) => (knownSessions.has(id) ? { id } : undefined) }),
      });

      // Attacker session (via peer.sessionId) cannot spoof body.sessionId='sess-victim' to lift privacy curtain!
      const spoofComplete = makeMockRes();
      await handoffHandler(makeMockJsonReq({
        method: 'POST',
        url: HANDOFF_ROUTE,
        peer: { sessionId: 'sess-attacker' },
        body: {
          op: 'complete',
          handoffId: rec.handoffId,
          revision: rec.revision,
          sessionId: 'sess-victim',
          source: 'chat_card',
        },
      }), spoofComplete);
      assert.equal(spoofComplete.status, 403);
      assert.equal(JSON.parse(spoofComplete.body).error, 'HANDOFF_SESSION_MISMATCH');
      assert.equal(store.getSnapshot().privacyCurtain, true, 'Cross-session spoof must not lower privacy curtain');

      // Attacker session (via same-origin Referer to attacker's own session URL) cannot spoof victim either!
      const refererSpoof = makeMockRes();
      await handoffHandler(makeMockJsonReq({
        method: 'POST',
        url: HANDOFF_ROUTE,
        headers: { referer: 'http://127.0.0.1:43120/sessions/sess-attacker' },
        body: {
          op: 'complete',
          handoffId: rec.handoffId,
          revision: rec.revision,
          sessionId: 'sess-victim',
          source: 'chat_card',
        },
      }), refererSpoof);
      assert.equal(refererSpoof.status, 403);
      assert.equal(JSON.parse(refererSpoof.body).error, 'HANDOFF_SESSION_MISMATCH');

      // Bare unauthenticated local script POST { op: 'stop' } without Origin/session/handoffId MUST be refused!
      const bareStop = makeMockRes();
      await handoffHandler(makeMockJsonReq({
        method: 'POST',
        url: HANDOFF_ROUTE,
        headers: { origin: undefined, 'sec-fetch-site': undefined },
        body: { op: 'stop' },
      }), bareStop);
      assert.equal(bareStop.status, 403);
      assert.equal(store.getSnapshot().privacyCurtain, true);

      // Attacker GET ?sessionId=sess-victim is locked to sess-attacker and cannot inspect victim handoff!
      const spoofGet = makeMockRes();
      await handoffHandler(makeMockJsonReq({
        method: 'GET',
        url: `${HANDOFF_ROUTE}?sessionId=sess-victim`,
        peer: { sessionId: 'sess-attacker' },
      }), spoofGet);
      assert.equal(spoofGet.status, 200);
      const attackerView = JSON.parse(spoofGet.body);
      assert.equal(attackerView.handoffId, null, 'Other session must not read victim handoffId via query param');

      // Owning session completes cleanly
      const ownerComplete = makeMockRes();
      await handoffHandler(makeMockJsonReq({
        method: 'POST',
        url: HANDOFF_ROUTE,
        peer: { sessionId: 'sess-victim' },
        body: {
          op: 'complete',
          handoffId: rec.handoffId,
          revision: rec.revision,
          source: 'chat_card',
        },
      }), ownerComplete);
      assert.equal(ownerComplete.status, 200);
      assert.equal(JSON.parse(ownerComplete.body).applied, true);
    } finally {
      store.close();
    }

    // GET /api/hyperv forwards query ?target= and falls back to saved settings target
    const probedArgs = [];
    const savedSettings = {
      vmBackend: 'winrm',
      remoteHost: '192.168.56.10:5985',
      virtualboxVm: '11111111-1111-4111-8111-111111111111',
      hypervVm: 'Win11-Dev',
    };
    const hypervRoute = createHostHypervRoute({
      settings: () => savedSettings,
      probeBackend: async (backendId, opts) => {
        probedArgs.push({ backendId, target: opts.target });
        return {
          ok: true,
          backend: backendId,
          available: true,
          trustedHostMatched: backendId === 'winrm' ? opts.target === '192.168.56.20:5985' : null,
          guestAdditions: backendId === 'virtualbox' ? { status: 'ready', ready: true, targetId: opts.target } : null,
        };
      },
    });

    const rWinrmQuery = makeMockRes();
    await hypervRoute(makeMockJsonReq({
      method: 'GET',
      url: `${HYPERV_ROUTE}?backend=winrm&target=192.168.56.20%3A5985`,
    }), rWinrmQuery);
    assert.equal(rWinrmQuery.status, 200);
    assert.equal(JSON.parse(rWinrmQuery.body).trustedHostMatched, true);
    assert.deepEqual(probedArgs.at(-1), { backendId: 'winrm', target: '192.168.56.20:5985' });

    const rVboxQuery = makeMockRes();
    await hypervRoute(makeMockJsonReq({
      method: 'GET',
      url: `${HYPERV_ROUTE}?backend=virtualbox&target=22222222-2222-4222-8222-222222222222`,
    }), rVboxQuery);
    assert.equal(rVboxQuery.status, 200);
    assert.equal(JSON.parse(rVboxQuery.body).guestAdditions.targetId, '22222222-2222-4222-8222-222222222222');

    // No ?target= falls back to saved settings target for requested backend
    const rFallback = makeMockRes();
    await hypervRoute(makeMockJsonReq({
      method: 'GET',
      url: `${HYPERV_ROUTE}?backend=virtualbox`,
    }), rFallback);
    assert.equal(rFallback.status, 200);
    assert.deepEqual(probedArgs.at(-1), { backendId: 'virtualbox', target: '11111111-1111-4111-8111-111111111111' });

    // Scoped WCU_DSH_HOST env forwarding without mutating process.env
    const prevDshHost = process.env.WCU_DSH_HOST;
    let seenProbeEnv = null;
    const scopedRoute = createHostHypervRoute({
      settings: () => savedSettings,
      env: () => ({ ...process.env, WCU_DSH_HOST: '1' }),
      probeBackend: async (backendId, opts) => {
        seenProbeEnv = opts.env;
        return { ok: true, backend: backendId, available: true };
      },
    });
    const rScoped = makeMockRes();
    await scopedRoute(makeMockJsonReq({
      method: 'GET',
      url: `${HYPERV_ROUTE}?backend=winrm`,
    }), rScoped);
    assert.equal(rScoped.status, 200);
    assert.equal(seenProbeEnv?.WCU_DSH_HOST, '1');
    assert.equal(process.env.WCU_DSH_HOST, prevDshHost, 'Scoped VM env must not mutate global process.env');

    results.red09HandoffAndHypervTarget = true;
  }

  // =========================================================================
  // 3. 4-Layer Doctor, Honest Fixes, L3/L4 Real Probes, Smart App Control,
  //    WSL2 Isolation & No-Null-Cache, Secondary Broker, VM Lock Fields
  // =========================================================================
  {
    // 3a. fixResult.ok === false MUST NEVER report fixed: true!
    const failFixHandler = createDoctorHttpHandler({
      probes: {
        desktopBackend: () => ({ bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true }),
        extensionPipe: () => ({ enabled: true, listener: { state: 'listening' }, nativeHostIssue: 'policy-blocked' }),
        extensionConnection: () => ({ enabled: true, connected: false }),
        targetProbe: () => ({ activeTabs: 0, managedBrowserAlive: true }),
      },
      fixHandlers: {
        repair_native_host: async () => ({
          ok: false,
          error: 'NATIVE_HOST_REPAIR_FAILED',
          message: '策略拦截导致修复未生效',
          nativeHostIssue: 'policy-blocked',
        }),
      },
    });
    const srv = http.createServer((req, res) => failFixHandler(req, res));
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    try {
      const resp = await fetch(`http://127.0.0.1:${srv.address().port}${DOCTOR_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ op: 'fix', action: 'repair_native_host', layer: 2 }),
      });
      assert.equal(resp.status, 200);
      const body = await resp.json();
      assert.equal(body.ok, false, 'Failed fix handler must return ok: false');
      assert.equal(body.fixed, false, 'Failed fix handler MUST NEVER lie fixed: true');
      assert.equal(body.error, 'NATIVE_HOST_REPAIR_FAILED');
      assert.match(body.message, /策略拦截/);
      assert.ok(Array.isArray(body.layers) && body.layers.length === 4);
      assert.ok(Array.isArray(body.nextSteps) && body.nextSteps.length > 0);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }

    // 3b. L4 MUST NOT fake activeTabs: 1 when browserEnabled && no active tabs/browsers
    const probeCtrl = path.join(root, 'doctor-honest-ctrl');
    const extHostDir = path.join(probeCtrl, 'ext-host');
    await mkdir(extHostDir, { recursive: true });
    const cfgFile = path.join(probeCtrl, 'settings.json');
    const stateFile = path.join(probeCtrl, 'state.json');
    const extStateFile = path.join(probeCtrl, 'browser-extension.json');
    await writeFile(cfgFile, '{}', 'utf8');
    await writeFile(extStateFile, JSON.stringify({ browsers: [], listener: { state: 'listening' } }), 'utf8');

    const makeHostProbes = ({ desired = {}, hostState, profilesByBrowser = {}, installed = ['chrome', 'edge'], browserForPath, extDiagOverride, userTabsFile, inWsl = false } = {}) => {
      const norm = normalizeSettings({ computerUseEnabled: true, browserEnabled: true, browserExtension: true, ...desired });
      return createHostDoctorProbes({
        getDesired: () => norm,
        getBridgeDiag: (_s, configured) => ({ registeredToolCount: configured }),
        getConnection: () => ({}),
        getSelectionPending: () => 0,
        root: probeCtrl,
        runtime: {
          configFile: cfgFile,
          stateFile,
          ...(userTabsFile ? { userTabsFile } : {}),
          browserExtension: inWsl ? undefined : {
            secretFile: path.join(extHostDir, 'secret'),
            stateFile: extStateFile,
          },
          browserSignInPending: () => false,
        },
        getExtensionHostResult: () => null,
        ...(extDiagOverride ? { getExtensionDiagnostics: () => extDiagOverride } : {}),
        getExtensionHostState: async () => hostState ?? { registrations: { chrome: true, edge: true }, seen: {} },
        getExtensionInProfiles: async (b) => profilesByBrowser[b] ?? { profiles: 0, installed: false, enabled: false },
        getInstalledBrowsers: () => installed,
        ...(browserForPath ? { getExtensionBrowserForPath: browserForPath } : {}),
        getHandoffSnapshot: () => ({ privacyCurtain: false, state: 'idle' }),
        getHibernationState: () => ({ hibernated: false, hibernationCount: 0 }),
        platform: inWsl ? 'linux' : 'win32',
        inWsl,
      });
    };

    const noTabProbes = makeHostProbes({
      profilesByBrowser: { edge: { profiles: 1, installed: true, enabled: true } },
    });
    const noTabReport = await runFourLayerDoctor(noTabProbes, { deps: { platform: 'win32' } });
    assert.equal(noTabReport.layers[3].status, 'ok', 'L4 stays idle ok when no browser task is active even if L3 is disconnected');
    assert.equal(noTabReport.layers[3].healthy, true);
    assert.equal(noTabReport.layers[3].idle, true);
    assert.equal(noTabReport.layers[3].fix, null);
    assert.equal(noTabReport.layers[3].code, 'NO_ACTIVE_TAB');
    assert.equal(noTabReport.layers[3].facts.activeTabs, 0);

    // 3b-ii. Connected extension + 0 tab records MUST NOT fabricate activeTabs = connectedBrowsers.length;
    // idle connected browser stays healthy (NO_ACTIVE_TAB, status:'ok', healthy:true, overall:'ok').
    const connectedIdleProbes = makeHostProbes({
      profilesByBrowser: { edge: { profiles: 1, installed: true, enabled: true } },
      extDiagOverride: {
        listener: { state: 'listening' },
        connectedBrowsers: [
          { app: 'edge', extensionVersion: '0.2.0', capabilities: { tabPolicy: 1, handoffSync: 1, sessionPersistence: 1 } },
        ],
        connected: true,
      },
    });
    const connectedIdleZh = await runFourLayerDoctor(connectedIdleProbes, { deps: { platform: 'win32' }, locale: 'zh' });
    assert.equal(connectedIdleZh.layers[3].facts.activeTabs, 0, 'Connected extension with 0 tab records must never fake activeTabs = connectedBrowsers.length');
    assert.equal(connectedIdleZh.layers[3].facts.authorizedTabCount, null);
    assert.equal(connectedIdleZh.layers[3].code, 'NO_ACTIVE_TAB');
    assert.equal(connectedIdleZh.layers[3].status, 'ok');
    assert.equal(connectedIdleZh.layers[3].healthy, true);
    assert.equal(connectedIdleZh.overall, 'ok');
    assert.equal(connectedIdleZh.layers[3].summary, '暂无任务标签页');

    const connectedIdleEn = await runFourLayerDoctor(connectedIdleProbes, { deps: { platform: 'win32' }, locale: 'en' });
    assert.equal(connectedIdleEn.layers[3].facts.activeTabs, 0);
    assert.equal(connectedIdleEn.layers[3].facts.authorizedTabCount, null);
    assert.equal(connectedIdleEn.layers[3].code, 'NO_ACTIVE_TAB');
    assert.equal(connectedIdleEn.layers[3].status, 'ok');
    assert.equal(connectedIdleEn.layers[3].healthy, true);
    assert.equal(connectedIdleEn.overall, 'ok');
    assert.equal(connectedIdleEn.layers[3].summary, 'No active task tabs');

    // 3b-iii. user-tabs.json containing { approved: false } tabs MUST keep authorizedTabCount === null
    // and MUST NOT claim tabs are 已授权 / 已就绪 / 可操作.
    const unapprovedUserTabsFile = path.join(probeCtrl, 'user-tabs.json');
    await writeFile(unapprovedUserTabsFile, JSON.stringify({
      tabs: [
        { id: 101, url: 'https://example.test/a', approved: false },
        { id: 102, url: 'https://example.test/b', approved: false },
      ],
    }), 'utf8');
    const unapprovedTabsProbes = makeHostProbes({
      userTabsFile: unapprovedUserTabsFile,
      profilesByBrowser: { edge: { profiles: 1, installed: true, enabled: true } },
      extDiagOverride: {
        listener: { state: 'listening' },
        connectedBrowsers: [
          { app: 'edge', extensionVersion: '0.2.0', capabilities: { tabPolicy: 1, handoffSync: 1, sessionPersistence: 1 } },
        ],
        connected: true,
      },
    });
    const unapprovedZh = await runFourLayerDoctor(unapprovedTabsProbes, { deps: { platform: 'win32' }, locale: 'zh' });
    assert.equal(unapprovedZh.layers[3].status, 'ok');
    assert.equal(unapprovedZh.layers[3].code, 'OK');
    assert.equal(unapprovedZh.layers[3].facts.activeTabs, 2);
    assert.equal(unapprovedZh.layers[3].facts.authorizedTabCount, null, 'user-tabs.json with approved:false must never set authorizedTabCount');
    assert.equal(unapprovedZh.layers[3].summary, '检测到 2 个标签页');
    assert.doesNotMatch(unapprovedZh.layers[3].summary + unapprovedZh.layers[3].detail, /已授权|已就绪|可操作/);

    const unapprovedEn = await runFourLayerDoctor(unapprovedTabsProbes, { deps: { platform: 'win32' }, locale: 'en' });
    assert.equal(unapprovedEn.layers[3].status, 'ok');
    assert.equal(unapprovedEn.layers[3].code, 'OK');
    assert.equal(unapprovedEn.layers[3].facts.activeTabs, 2);
    assert.equal(unapprovedEn.layers[3].facts.authorizedTabCount, null);
    assert.equal(unapprovedEn.layers[3].summary, '2 tabs detected');
    assert.doesNotMatch(unapprovedEn.layers[3].summary + unapprovedEn.layers[3].detail, /authorized|ready/i);

    // 3c. L3 real calls to extensionHostState() & extensionInProfiles() activate all 4 branches!
    // (1) CUSTOM_PROFILE_UNREGISTERED
    const customUnregRep = await runFourLayerDoctor(makeHostProbes({
      desired: { browserApp: 'custom', browserPath: 'D:\\Portable\\Chrome\\chrome.exe' },
      browserForPath: () => 'chrome',
      hostState: { registrations: { chrome: false, edge: true }, seen: {} },
      profilesByBrowser: { chrome: { profiles: 1, installed: true, enabled: true } },
    }), { deps: { platform: 'win32' } });
    assert.equal(customUnregRep.layers[2].code, 'CUSTOM_PROFILE_UNREGISTERED');
    assert.equal(customUnregRep.layers[2].fix?.action, 'register_custom_browser');
    assert.equal(customUnregRep.layers[2].askDshPromptKey, 'doctorAskDshExt');

    // (2) EXT_DISABLED
    const extDisabledRep = await runFourLayerDoctor(makeHostProbes({
      profilesByBrowser: {
        edge: { profiles: 1, installed: true, enabled: false },
        chrome: { profiles: 1, installed: false, enabled: false },
      },
    }), { deps: { platform: 'win32' } });
    assert.equal(extDisabledRep.layers[2].status, 'error');
    assert.equal(extDisabledRep.layers[2].code, 'EXT_DISABLED');
    assert.equal(extDisabledRep.layers[2].askDshPromptKey, 'doctorAskDshExt');

    // (3) EXT_NOT_INSTALLED
    const extMissingRep = await runFourLayerDoctor(makeHostProbes({
      profilesByBrowser: {
        edge: { profiles: 1, installed: false, enabled: false },
        chrome: { profiles: 1, installed: false, enabled: false },
      },
    }), { deps: { platform: 'win32' } });
    assert.equal(extMissingRep.layers[2].status, 'warn');
    assert.equal(extMissingRep.layers[2].healthy, false);
    assert.equal(extMissingRep.layers[2].code, 'EXT_NOT_INSTALLED');
    assert.equal(extMissingRep.layers[2].askDshPromptKey, 'doctorAskDshExt');

    // (4) CUSTOM_PROFILE_EXT_MISSING (connected via another browser, custom profile lacks enabled ext)
    const customExtMissRep = await runFourLayerDoctor(makeHostProbes({
      desired: { browserApp: 'custom', browserPath: 'D:\\Portable\\Chrome\\chrome.exe' },
      browserForPath: () => 'chrome',
      hostState: { registrations: { chrome: true, edge: true }, seen: {} },
      profilesByBrowser: { chrome: { profiles: 1, installed: false, enabled: false } },
      extDiagOverride: {
        listener: { state: 'listening' },
        connectedBrowsers: [{ app: 'edge', extensionVersion: '0.2.0' }],
        connected: true,
      },
    }), { deps: { platform: 'win32' } });
    assert.equal(customExtMissRep.layers[2].status, 'warn');
    assert.equal(customExtMissRep.layers[2].code, 'CUSTOM_PROFILE_EXT_MISSING');
    assert.equal(customExtMissRep.layers[2].askDshPromptKey, 'doctorAskDshExt');

    // (5) Custom Gecko derivatives (non-firefox.exe, e.g. Iceweasel.exe) vs official firefox.exe / Chromium / unknown:
    //     fixture files test engine/path detection only (not a real upstream portable distribution test).
    {
      const customRoot = path.join(root, 'custom-gecko-fixtures');
      const iceDir = path.join(customRoot, 'Iceweasel', 'App');
      const iceExe = path.join(iceDir, 'Iceweasel.exe');
      const iceSubDir = path.join(customRoot, 'IceweaselSub', 'App');
      const iceSubExe = path.join(iceSubDir, 'Iceweasel.exe');
      const fxDir = path.join(customRoot, 'FirefoxPortable', 'App');
      const fxExe = path.join(fxDir, 'firefox.exe');
      const crDir = path.join(customRoot, 'ChromiumPortable', 'App');
      const crExe = path.join(crDir, 'chrome.exe');
      const unknownDir = path.join(customRoot, 'UnknownTool');
      const unknownExe = path.join(unknownDir, 'tool.exe');
      const missingExe = path.join(customRoot, 'Missing', 'Iceweasel.exe');
      const geckoIni = '[App]\nName=Firefox\nCodeName=Iceweasel\nVersion=162.0\nID={ec8030f7-c20a-464f-9b0e-13a3a9e97384}\n';
      await mkdir(iceDir, { recursive: true });
      await writeFile(iceExe, 'fixture');
      await writeFile(path.join(iceDir, 'application.ini'), geckoIni, 'utf8');
      await mkdir(path.join(iceSubDir, 'browser'), { recursive: true });
      await writeFile(iceSubExe, 'fixture');
      await writeFile(path.join(iceSubDir, 'browser', 'application.ini'), geckoIni, 'utf8');
      await mkdir(fxDir, { recursive: true });
      await writeFile(fxExe, 'fixture');
      await writeFile(path.join(fxDir, 'application.ini'), '[App]\nName=Firefox\nVersion=162.0\nID={ec8030f7-c20a-464f-9b0e-13a3a9e97384}\n', 'utf8');
      await mkdir(crDir, { recursive: true });
      await writeFile(crExe, 'fixture');
      await writeFile(path.join(crDir, 'chrome.dll'), 'fixture');
      await mkdir(unknownDir, { recursive: true });
      await writeFile(unknownExe, 'fixture');

      for (const [label, exePath] of [['root-ini', iceExe], ['browser-subdir-ini', iceSubExe]]) {
        const repZh = await runFourLayerDoctor(makeHostProbes({
          desired: { browserApp: 'custom', browserPath: exePath },
          hostState: { registrations: { edge: true, chrome: true }, seen: {} },
          profilesByBrowser: { edge: { profiles: 1, installed: false, enabled: false } },
        }), { deps: { platform: 'win32' }, locale: 'zh' });
        assert.equal(repZh.layers[2].code, 'CUSTOM_GECKO_EXT_UNSUPPORTED', `${label}: Iceweasel must not report CUSTOM_PROFILE_UNREGISTERED`);
        assert.equal(repZh.layers[2].status, 'ok', label);
        assert.equal(repZh.layers[2].healthy, true, label);
        assert.equal(repZh.layers[2].idle, true, label);
        assert.equal(repZh.layers[2].fix, null, `${label}: must not expose failing register_custom_browser fix`);
        assert.equal(repZh.layers[2].askDshPromptKey, undefined, label);
        assert.equal(repZh.layers[2].facts.connected, false, `${label}: must never claim connected`);
        assert.equal(repZh.layers[2].facts.customExtensionSupported, false, label);
        assert.equal(repZh.layers[2].facts.customBrowserEngine, 'gecko', label);
        assert.equal(JSON.stringify(repZh.layers[2].facts).includes('Iceweasel'), false, `${label}: must not leak local path`);
        assert.equal(repZh.layers[3].code, 'NO_ACTIVE_TAB', label);
        assert.equal(repZh.layers[3].status, 'ok', label);
        assert.doesNotMatch(repZh.layers[3].detail, /第\s*3\s*项/, `${label}: L4 idle must not point back to L3 dead loop`);

        const repEn = await runFourLayerDoctor(makeHostProbes({
          desired: { browserApp: 'custom', browserPath: exePath },
          hostState: { registrations: { edge: true, chrome: true }, seen: {} },
          profilesByBrowser: { edge: { profiles: 1, installed: false, enabled: false } },
        }), { deps: { platform: 'win32' }, locale: 'en' });
        assert.equal(repEn.layers[2].code, 'CUSTOM_GECKO_EXT_UNSUPPORTED', label);
        assert.equal(repEn.layers[2].fix, null, label);
        assert.doesNotMatch(repEn.layers[3].detail, /Step 3/i, `${label}: EN L4 must not dead-loop to Step 3`);
        const summaryEn = buildQuickTroubleshootSummary(repEn, { locale: 'en' });
        assert.match(summaryEn, /CUSTOM_GECKO_EXT_UNSUPPORTED/);
        assert.match(summaryEn, /Custom Gecko browser unsupported for automatic Native Host registration/);
      }

      // Non-idle L4 with custom Gecko must also avoid "Complete Step 3 first" dead loop.
      const nonIdleL4Rep = await runFourLayerDoctor({
        desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
        extensionPipe: { enabled: true, listener: { state: 'listening' }, hostStatus: { state: 'waiting' } },
        extensionConnection: {
          enabled: true,
          connected: false,
          customBrowserPath: iceExe,
          customExtensionSupported: false,
          customBrowserEngine: 'gecko',
          extensionInstalled: false,
        },
        targetProbe: { activeTabs: 0, expectedActiveTab: true, browserTaskActive: true },
      }, { deps: { platform: 'win32' }, locale: 'en' });
      assert.equal(nonIdleL4Rep.layers[2].code, 'CUSTOM_GECKO_EXT_UNSUPPORTED');
      assert.equal(nonIdleL4Rep.layers[3].code, 'NO_ACTIVE_TAB');
      assert.doesNotMatch(nonIdleL4Rep.layers[3].detail, /Step 3/i, 'Non-idle L4 must not tell user to complete Step 3');
      assert.match(nonIdleL4Rep.layers[3].detail, /dedicated browser/i);

      // Official firefox.exe + Gecko application.ini stays supported for HKCU registration.
      const officialFxRep = await runFourLayerDoctor(makeHostProbes({
        desired: { browserApp: 'custom', browserPath: fxExe },
        hostState: { registrations: { firefox: false, edge: true }, seen: {} },
      }), { deps: { platform: 'win32' } });
      assert.equal(officialFxRep.layers[2].code, 'CUSTOM_PROFILE_UNREGISTERED');
      assert.equal(officialFxRep.layers[2].fix?.action, 'register_custom_browser');

      // Supported Chromium chrome.exe stays supported for HKCU registration.
      const portableCrRep = await runFourLayerDoctor(makeHostProbes({
        desired: { browserApp: 'custom', browserPath: crExe },
        hostState: { registrations: { chrome: false, edge: true }, seen: {} },
      }), { deps: { platform: 'win32' } });
      assert.equal(portableCrRep.layers[2].code, 'CUSTOM_PROFILE_UNREGISTERED');
      assert.equal(portableCrRep.layers[2].fix?.action, 'register_custom_browser');

      // Missing, typo exe beside a valid application.ini, unknown non-Gecko exe, or UNC path
      // must NOT trigger dead-loop CUSTOM_PROFILE_UNREGISTERED nor misreport CUSTOM_GECKO_EXT_UNSUPPORTED.
      const typoBesideIniExe = path.join(iceDir, 'Iceweasell.exe');
      const uncExe = '\\\\example-share\\Iceweasel\\Iceweasel.exe';
      for (const [label, badPath] of [['unknown', unknownExe], ['missing', missingExe], ['typo-beside-valid-ini', typoBesideIniExe], ['dir-path', iceDir]]) {
        const badRep = await runFourLayerDoctor(makeHostProbes({
          desired: { browserApp: 'custom', browserPath: badPath },
          hostState: { registrations: { edge: true }, seen: {} },
          profilesByBrowser: { edge: { profiles: 1, installed: false, enabled: false } },
        }), { deps: { platform: 'win32' } });
        assert.notEqual(badRep.layers[2].code, 'CUSTOM_PROFILE_UNREGISTERED', label);
        assert.notEqual(badRep.layers[2].code, 'CUSTOM_GECKO_EXT_UNSUPPORTED', `${label}: nonexistent or non-file exe must not be marked usable Gecko`);
        assert.notEqual(badRep.layers[2].fix?.action, 'register_custom_browser', label);
        assert.equal(badRep.layers[2].code, 'EXT_NOT_INSTALLED', label);
      }

      // Network UNC path must be rejected before invoking isGeckoExecutable (zero UNC filesystem probe).
      let uncGeckoProbeCalls = 0;
      const uncProbes = createHostDoctorProbes({
        getDesired: () => normalizeSettings({ computerUseEnabled: true, browserEnabled: true, browserExtension: true, browserApp: 'custom', browserPath: uncExe }),
        getBridgeDiag: (_s, configured) => ({ registeredToolCount: configured }),
        getConnection: () => ({}),
        getSelectionPending: () => 0,
        root: probeCtrl,
        runtime: {
          configFile: cfgFile,
          stateFile,
          browserExtension: { secretFile: path.join(extHostDir, 'secret'), stateFile: extStateFile },
          browserSignInPending: () => false,
        },
        getExtensionHostResult: () => null,
        getExtensionHostState: async () => ({ registrations: { edge: true }, seen: {} }),
        getExtensionInProfiles: async () => ({ profiles: 1, installed: false, enabled: false }),
        getInstalledBrowsers: () => ['edge'],
        isGeckoExecutable: () => { uncGeckoProbeCalls += 1; return true; },
        getHandoffSnapshot: () => ({ privacyCurtain: false, state: 'idle' }),
        getHibernationState: () => ({ hibernated: false, hibernationCount: 0 }),
        platform: 'win32',
        inWsl: false,
      });
      const uncRep = await runFourLayerDoctor(uncProbes, { deps: { platform: 'win32' } });
      assert.equal(uncGeckoProbeCalls, 0, 'UNC path must never invoke isGeckoExecutable');
      assert.equal(uncRep.layers[2].code, 'EXT_NOT_INSTALLED');

      // Existing supported browser connection, legacy version warning, and disabled fault stay unmasked!
      const connectedWithIce = await runFourLayerDoctor(makeHostProbes({
        desired: { browserApp: 'custom', browserPath: iceExe },
        extDiagOverride: {
          listener: { state: 'listening' },
          connectedBrowsers: [{ app: 'edge', extensionVersion: '0.2.1' }],
          connected: true,
        },
      }), { deps: { platform: 'win32' } });
      assert.equal(connectedWithIce.layers[2].code, 'OK');
      assert.equal(connectedWithIce.layers[2].facts.connected, true);

      const legacyWithIce = await runFourLayerDoctor(makeHostProbes({
        desired: { browserApp: 'custom', browserPath: iceExe },
        extDiagOverride: {
          listener: { state: 'listening' },
          connectedBrowsers: [{ app: 'chrome', extensionVersion: '0.1.0' }],
          connected: true,
        },
      }), { deps: { platform: 'win32' } });
      assert.equal(legacyWithIce.layers[2].code, 'EXT_VERSION_LEGACY');

      const disabledWithIce = await runFourLayerDoctor(makeHostProbes({
        desired: { browserApp: 'custom', browserPath: iceExe },
        profilesByBrowser: { edge: { profiles: 1, installed: true, enabled: false } },
      }), { deps: { platform: 'win32' } });
      assert.equal(disabledWithIce.layers[2].code, 'EXT_DISABLED');

      // Disabled extension, VM mode, and WSL2 preserve their exempt statuses with custom Gecko path.
      const extOffIce = await runFourLayerDoctor(makeHostProbes({
        desired: { browserApp: 'custom', browserPath: iceExe, browserExtension: false },
      }), { deps: { platform: 'win32' } });
      assert.equal(extOffIce.layers[2].code, 'EXTENSION_DISABLED');

      const vmIce = await runFourLayerDoctor(makeHostProbes({
        desired: { browserApp: 'custom', browserPath: iceExe, desktopTarget: 'hyperv' },
      }), { deps: { platform: 'win32' } });
      assert.equal(vmIce.layers[2].code, 'ISOLATED_IN_VM');

      const wslIce = await runFourLayerDoctor(makeHostProbes({
        desired: { browserApp: 'custom', browserPath: iceExe, browserExtension: false },
        inWsl: true,
      }), { deps: { platform: 'linux' } });
      assert.equal(wslIce.layers[2].code, 'ISOLATED_IN_WSL2');

      // createRegisterCustomBrowserHandler must reject unsupported custom paths BEFORE setupExtensionHost (zero writes!).
      let setupCalls = 0;
      const runReg = (settings, enabled = true) => createRegisterCustomBrowserHandler({
        getLatestSettings: () => settings,
        isExtensionSetupEnabled: () => enabled,
        setupExtensionHost: async () => {
          setupCalls += 1;
          return { registrations: { firefox: 'added', chrome: 'added' } };
        },
      })();

      const regIce = await runReg({ browserApp: 'custom', browserPath: iceExe });
      assert.equal(regIce.ok, false);
      assert.equal(regIce.registered, false);
      assert.equal(regIce.reason, 'unsupported_custom_browser');
      assert.equal(setupCalls, 0, 'Unsupported custom path must never invoke setupExtensionHost');

      const regMissing = await runReg({ browserApp: 'custom', browserPath: missingExe });
      assert.equal(regMissing.ok, false);
      assert.equal(regMissing.reason, 'unsupported_custom_browser');
      assert.equal(setupCalls, 0, 'Missing custom path must never invoke setupExtensionHost');

      const regTypoBesideIni = await runReg({ browserApp: 'custom', browserPath: typoBesideIniExe });
      assert.equal(regTypoBesideIni.ok, false);
      assert.equal(regTypoBesideIni.reason, 'unsupported_custom_browser');
      assert.equal(setupCalls, 0, 'Nonexistent exe beside valid application.ini must never invoke setupExtensionHost');

      const regDisabled = await runReg({ browserApp: 'custom', browserPath: iceExe }, false);
      assert.equal(regDisabled.ok, true);
      assert.equal(regDisabled.skipped, true);
      assert.equal(regDisabled.reason, 'extension_setup_disabled');
      assert.equal(setupCalls, 0);

      const regNoCustom = await runReg({ browserApp: 'default', browserPath: '' });
      assert.equal(regNoCustom.ok, true);
      assert.equal(regNoCustom.hasCustomBrowserPath, false);
      assert.equal(setupCalls, 1, 'No custom path preserves setupExtensionHost contract');

      const regOfficialFx = await runReg({ browserApp: 'custom', browserPath: fxExe });
      assert.equal(regOfficialFx.ok, true);
      assert.equal(regOfficialFx.browser, 'firefox');
      assert.equal(setupCalls, 2, 'Official firefox.exe with Gecko application.ini registers normally');
    }

    // 3d. Zero internal issue numbers (#92/#115/#145/#154/#159) in user-facing output + Win11 Smart App Control guidance
    const issueCheckReps = [
      await runFourLayerDoctor({
        desktopBackend: { controlDirWritable: false },
        extensionPipe: { enabled: true, hostStatus: { win32Error: 5, reason: 'access_denied' } },
        extensionConnection: { enabled: true, customBrowserPath: 'D:\\Portable\\chrome.exe', customProfileRegistered: false },
        targetProbe: { managedBrowserAlive: false, managedBrowserStale: true },
      }, { deps: { platform: 'win32' } }),
      await runFourLayerDoctor({
        desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
        extensionPipe: { enabled: true, listener: { state: 'listening', errorCode: 'EADDRINUSE' } },
        extensionConnection: { enabled: true, connected: [{ app: 'edge', version: '0.2.0' }], customBrowserPath: 'D:\\Portable\\chrome.exe', customProfileRegistered: true, customProfileExtensionEnabled: false },
        targetProbe: { activeTabs: 1 },
      }, { deps: { platform: 'win32' } }),
    ];
    for (const rep of issueCheckReps) {
      const serialized = JSON.stringify(rep.layers);
      assert.doesNotMatch(serialized, /#(?:92|115|145|154|159)\b/, 'Doctor output must not expose internal issue numbers');
    }

    // Smart App Control on L1 (4551 / Smart App Control) and L2 (policy-blocked / 4551)
    const sacRep = await runFourLayerDoctor({
      desktopBackend: {
        bridgeState: 'connected',
        registeredTools: 26,
        uiaOk: false,
        screenshotOk: true,
        controlDirWritable: true,
        lastError: 'Add-Type failed: Win32 error 4551 Smart App Control blocked wcu-native-netfx.dll',
      },
      extensionPipe: {
        enabled: true,
        nativeHostIssue: 'policy-blocked',
        hostStatus: { win32Error: 4551 },
      },
      extensionConnection: { enabled: true, connected: false },
      targetProbe: { activeTabs: 0 },
    }, { deps: { platform: 'win32' } });
    assert.equal(sacRep.layers[0].code, 'SMART_APP_CONTROL_BLOCKED');
    assert.equal(sacRep.layers[0].askDshPromptKey, 'doctorAskDshDesktopRuntime');
    assert.match(sacRep.layers[0].summary + sacRep.layers[0].detail, /Smart App Control|智能应用控制/);
    assert.equal(sacRep.layers[1].code, 'NATIVE_HOST_POLICY_BLOCKED');
    assert.equal(sacRep.layers[1].askDshPromptKey, 'doctorAskDshPipe');
    assert.match(sacRep.layers[1].summary + sacRep.layers[1].detail, /Smart App Control|智能应用控制/);
    assert.equal(sacRep.layers[2].fix, null);
    assert.equal(sacRep.layers[2].askDshPromptKey, 'doctorAskDshExtBlockedPipe');
    assert.equal(sacRep.layers[3].status, 'ok');
    assert.equal(sacRep.layers[3].askDshPromptKey, undefined);

    // 3e. WSL2: L2/L3 report ISOLATED_IN_WSL2 (never EXTENSION_DISABLED), and failed localAppData is NOT permanently cached as null!
    resetWslDoctorCacheForTest();
    let localAppDataAttempts = 0;
    const wslFailFirst = await evaluateWsl2Doctor({
      env: { WSL_DISTRO_NAME: 'Ubuntu-24.04', DISPLAY: ':0' },
      deps: {
        platform: 'linux',
        wsl: true,
        networkingMode: 'mirrored',
        existsSync: (p) => p === '/tmp/.X11-unix/X0',
        resolveWindowsLocalAppData: async (_env, opts) => {
          localAppDataAttempts += 1;
          assert.equal(opts?.noCache, true, 'evaluateWsl2Doctor must pass noCache: true to prevent null cache poisoning');
          return localAppDataAttempts === 1 ? null : '/mnt/c/Users/Alice/AppData/Local';
        },
        discoverWindowsUserBrowser: async () => ({ candidate: null }),
        findLinuxBrowserExecutable: () => null,
      },
    });
    assert.equal(wslFailFirst.facts.localAppDataResolved, false);
    const wslRecoverSecond = await evaluateWsl2Doctor({
      env: { WSL_DISTRO_NAME: 'Ubuntu-24.04', DISPLAY: ':0' },
      deps: {
        platform: 'linux',
        wsl: true,
        networkingMode: 'mirrored',
        existsSync: (p) => p === '/tmp/.X11-unix/X0',
        resolveWindowsLocalAppData: async (_env, opts) => {
          localAppDataAttempts += 1;
          assert.equal(opts?.noCache, true);
          return '/mnt/c/Users/Alice/AppData/Local';
        },
        discoverWindowsUserBrowser: async () => ({ candidate: null }),
        findLinuxBrowserExecutable: () => null,
      },
    });
    assert.equal(localAppDataAttempts, 2);
    assert.equal(wslRecoverSecond.facts.localAppDataResolved, true, 'Transient null failure must never be permanently cached');

    const wslLayerProbes = makeHostProbes({ inWsl: true });
    const wslFullRep = await runFourLayerDoctor(wslLayerProbes, {
      env: { WSL_DISTRO_NAME: 'Ubuntu-24.04', DISPLAY: ':0', WCU_WIN_LOCALAPPDATA: '/mnt/c/Users/Alice/AppData/Local' },
      deps: {
        platform: 'linux',
        wsl: true,
        networkingMode: 'mirrored',
        existsSync: (p) => p === '/tmp/.X11-unix/X0',
        discoverWindowsUserBrowser: async () => ({ candidate: null }),
        findLinuxBrowserExecutable: () => null,
      },
    });
    assert.equal(wslFullRep.layers[1].status, 'ok');
    assert.equal(wslFullRep.layers[1].code, 'ISOLATED_IN_WSL2');
    assert.equal(wslFullRep.layers[2].status, 'ok');
    assert.equal(wslFullRep.layers[2].code, 'ISOLATED_IN_WSL2');

    // 3f. Secondary Broker listener.state === 'connected' accepted by diagnostics.mjs & Doctor L2
    const secondaryStateFile = path.join(root, 'secondary-ext-state.json');
    await writeFile(secondaryStateFile, JSON.stringify({
      browsers: [{ id: 'b-sec', app: 'chrome', extensionVersion: '0.2.0' }],
      listener: { state: 'connected', role: 'secondary', at: '2026-12-12T10:00:00.000Z' },
    }), 'utf8');
    const secDiag = browserExtensionDiagnostics({ hostDir: extHostDir, stateFile: secondaryStateFile });
    assert.deepEqual(secDiag.listener, {
      state: 'connected',
      role: 'secondary',
      at: '2026-12-12T10:00:00.000Z',
    });
    assert.equal(
      sanitizeBrowserExtensionDiagnostics({ listener: { state: 'connected', role: 'secondary' } }).listener.state,
      'connected',
    );
    const secDocRep = await runFourLayerDoctor({
      desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
      extensionPipe: { enabled: true, ...secDiag },
      extensionConnection: { enabled: true, ...secDiag },
      targetProbe: { activeTabs: 1 },
    }, { deps: { platform: 'win32' } });
    assert.equal(secDocRep.layers[1].status, 'ok');
    assert.equal(secDocRep.layers[1].facts.listenerState, 'connected');
    assert.equal(secDocRep.layers[1].facts.listenerRole, 'secondary');

    // 3g. vm-backends.mjs WCU_HYPERV_DESKTOP_LOCKED clear status fields
    const lockedVmDiag = buildVmDiagnostics({
      backendId: 'hyperv',
      target: 'Win11-Dev',
      credentialExists: true,
      probeResult: { ok: true, available: true, missing: GUEST_DESKTOP_LOCKED_CODE, guestLocked: true, lockSource: 'logonui' },
    });
    assert.equal(lockedVmDiag.guestLocked, true);
    assert.equal(lockedVmDiag.guestLockState, 'locked');
    assert.equal(lockedVmDiag.guestLockCode, 'WCU_HYPERV_DESKTOP_LOCKED');
    assert.equal(lockedVmDiag.guestLockSource, 'logonui');
    assert.equal(lockedVmDiag.errorCode, 'WCU_HYPERV_DESKTOP_LOCKED');

    const normCfgLocked = normalizeVmConfigureResult({ ok: true, missing: 'WCU_HYPERV_DESKTOP_LOCKED', guestLocked: true });
    assert.equal(normCfgLocked.ready, false);
    assert.equal(normCfgLocked.guestLocked, true);
    assert.equal(normCfgLocked.guestLockState, 'locked');
    assert.equal(normCfgLocked.guestLockCode, 'WCU_HYPERV_DESKTOP_LOCKED');
    assert.equal(normCfgLocked.errorCode, 'WCU_HYPERV_DESKTOP_LOCKED');

    const normCfgReady = normalizeVmConfigureResult({ ok: true, missing: null, guestLocked: false });
    assert.equal(normCfgReady.ready, true);
    assert.equal(normCfgReady.guestLockState, 'unlocked');
    assert.equal(normCfgReady.guestLockCode, null);

    results.doctorAndVmClosure = true;
  }

  // =========================================================================
  // 4. F-4.1 & F-5.1: CJK OEM Registry Decode, host.cmd chcp 65001, Defender Rename Retry
  // =========================================================================
  {
    // 4a. GBK (CP936) OEM reg query output decodes cleanly to exact Chinese path!
    // "张三" in GBK: D5 C5 C8 FD
    const gbkBytes = Buffer.concat([
      Buffer.from('\r\nHKEY_CURRENT_USER\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.dsh.computer_use\r\n    (Default)    REG_SZ    C:\\Users\\', 'ascii'),
      Buffer.from([0xD5, 0xC5, 0xC8, 0xFD]),
      Buffer.from('\\AppData\\Local\\dsh-computer-use-win\\browser-host\\com.dsh.computer_use.json\r\n', 'ascii'),
    ]);
    const decodedGbk = decodeRegOutput(gbkBytes, 936);
    const expectedZhPath = 'C:\\Users\\张三\\AppData\\Local\\dsh-computer-use-win\\browser-host\\com.dsh.computer_use.json';
    assert.ok(decodedGbk.includes(expectedZhPath), `GBK decode failed: ${decodedGbk}`);

    // Shift-JIS (CP932) "テスト" -> 83 65 83 58 83 67
    const sjisBytes = Buffer.concat([
      Buffer.from('    (Default)    REG_SZ    C:\\Users\\', 'ascii'),
      Buffer.from([0x83, 0x65, 0x83, 0x58, 0x83, 0x67]),
      Buffer.from('\\host.json\r\n', 'ascii'),
    ]);
    assert.ok(decodeRegOutput(sjisBytes, 932).includes('C:\\Users\\テスト\\host.json'));

    // EUC-KR / CP949 "테스트" -> C5 D7 BD BA C6 AE
    const krBytes = Buffer.concat([
      Buffer.from('    (Default)    REG_SZ    C:\\Users\\', 'ascii'),
      Buffer.from([0xC5, 0xD7, 0xBD, 0xBA, 0xC6, 0xAE]),
      Buffer.from('\\host.json\r\n', 'ascii'),
    ]);
    assert.ok(decodeRegOutput(krBytes, 949).includes('C:\\Users\\테스트\\host.json'));

    // registeredValue & extensionHostState match CJK manifest path accurately
    const cjkLocalAppData = path.join(root, '用户_张三_AppData');
    const cjkHostName = 'com.dsh.computer_use.cjktest';
    const cjkManifest = path.join(cjkLocalAppData, 'dsh-computer-use-win', 'browser-host', `${cjkHostName}.json`);
    const regStore = new Map();
    const fakeCjkReg = async (op, key, ...rest) => {
      if (op === 'add') {
        const dIdx = rest.indexOf('/d');
        regStore.set(key, dIdx >= 0 ? rest[dIdx + 1] : '');
        return { status: 0, stdout: 'The operation completed successfully.\r\n' };
      }
      if (op === 'query') {
        const val = regStore.get(key);
        if (!val) return { status: 1, stdout: '' };
        return { status: 0, stdout: `\r\n${key}\r\n    (Default)    REG_SZ    ${val}\r\n` };
      }
      return { status: 0, stdout: '' };
    };

    // 4b. host.cmd includes @chcp 65001 >nul for CJK paths while keeping pure ASCII contract
    const cjkCmd = buildHostCmdContent('C:\\Users\\张三\\DSH Desktop.exe', { hostDir: path.dirname(cjkManifest) });
    assert.match(cjkCmd, /@chcp 65001 >nul/);
    assert.match(cjkCmd, /ELECTRON_RUN_AS_NODE=1&& "C:\\Users\\张三\\DSH Desktop\.exe"/);
    const asciiCmd = buildHostCmdContent('C:\\DSH\\DSH Desktop.exe', { hostDir: 'C:\\Temp\\host' });
    assert.match(asciiCmd, /^@set ELECTRON_RUN_AS_NODE=1&& "C:\\DSH\\DSH Desktop\.exe" "%~dp0host\.mjs"/);

    // 4c. Defender rename backoff retry (EBUSY -> EPERM -> EACCES -> success) + compileHost integration
    assert.equal(DEFENDER_RENAME_DELAYS_MS.length, 8);
    assert.ok(DEFENDER_RENAME_DELAYS_MS[0] >= 50 && DEFENDER_RENAME_DELAYS_MS.at(-1) <= 400);

    const retryLog = [];
    const sleepCalls = [];
    let renameTries = 0;
    const retryRes = await renameWithDefenderRetry('src.tmp.exe', 'dst.exe', {
      delaysMs: [50, 75, 100, 150, 200, 250, 325, 400],
      sleep: async (ms) => { sleepCalls.push(ms); },
      renameFn: async (s, d) => {
        renameTries += 1;
        retryLog.push([renameTries, s, d]);
        if (renameTries === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        if (renameTries === 2) throw Object.assign(new Error('perm'), { code: 'EPERM' });
        if (renameTries === 3) throw Object.assign(new Error('acces'), { code: 'EACCES' });
      },
    });
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.attempts, 4);
    assert.deepEqual(sleepCalls, [50, 75, 100], 'Backoff delays must increase across Defender locks');

    // Non-retryable ENOENT fails immediately without sleeping
    let enoentSleeps = 0;
    await assert.rejects(
      renameWithDefenderRetry('missing.tmp', 'dst.exe', {
        sleep: async () => { enoentSleeps += 1; },
        renameFn: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
      }),
      { code: 'ENOENT' },
    );
    assert.equal(enoentSleeps, 0);

    // Full installExtensionHost with CJK path + simulated Defender EBUSY on browser-host-*.tmp.exe rename!
    let exeRenameAttempts = 0;
    const installedCjk = await installExtensionHost({
      pluginRoot: repoRoot,
      localAppData: cjkLocalAppData,
      hostName: cjkHostName,
      executable: 'C:\\Users\\张三\\Programs\\DSH Desktop.exe',
      browsers: ['chrome', 'edge'],
      reg: fakeCjkReg,
      compile: async (_src, out) => { await writeFile(out, 'fake-compiled-pe'); },
      probe: async () => null,
      retryDelaysMs: [1, 2, 3, 4, 5, 6, 7, 8],
      renameFn: async (src, dest) => {
        if (src.endsWith('.tmp.exe')) {
          exeRenameAttempts += 1;
          if (exeRenameAttempts <= 3) {
            throw Object.assign(new Error('Defender scanning'), { code: exeRenameAttempts === 1 ? 'EBUSY' : 'EPERM' });
          }
        }
        return rename(src, dest);
      },
    });
    assert.equal(exeRenameAttempts, 4, 'compileHost must retry Defender EBUSY/EPERM renames and succeed');
    assert.match(installedCjk.program, /^browser-host-[0-9a-f]{12}\.exe$/, 'Compiled exe must succeed instead of silently falling back to host.cmd');
    assert.deepEqual(installedCjk.registrations, { chrome: 'added', edge: 'added' });
    const cjkHostCmdOnDisk = await readFile(path.join(path.dirname(installedCjk.manifest), 'host.cmd'), 'utf8');
    assert.match(cjkHostCmdOnDisk, /@chcp 65001 >nul/, 'CJK host.cmd on disk must include @chcp 65001 >nul');

    const cjkState = await extensionHostState({ localAppData: cjkLocalAppData, hostName: cjkHostName, reg: fakeCjkReg });
    assert.equal(cjkState.registrations.chrome, true, 'CJK path registration must read back true');
    assert.equal(cjkState.registrations.edge, true, 'CJK path registration must read back true');
    assert.equal(await registeredValue(fakeCjkReg, `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${cjkHostName}`), cjkManifest);

    // Corrupted (0-byte) secret file gets rebuilt cleanly to 32 bytes
    await writeFile(installedCjk.secretFile, Buffer.alloc(0));
    assert.equal(statSync(installedCjk.secretFile).size, 0);
    await installExtensionHost({
      pluginRoot: repoRoot,
      localAppData: cjkLocalAppData,
      hostName: cjkHostName,
      executable: 'C:\\Users\\张三\\Programs\\DSH Desktop.exe',
      browsers: ['chrome'],
      reg: fakeCjkReg,
      native: false,
    });
    assert.equal(statSync(installedCjk.secretFile).size, 32, 'Corrupted secret file must be rebuilt to 32 bytes');

    // Static zero-flash windowsHide check on browser-extension-install.mjs
    const installSrc = readFileSync(path.join(repoRoot, 'mcp', 'browser-extension-install.mjs'), 'utf8');
    const execFileCalls = [...installSrc.matchAll(/execFile\([\s\S]*?\)\s*\)/g)];
    assert.ok(execFileCalls.length >= 5);
    for (const match of execFileCalls) {
      assert.match(match[0], /windowsHide:\s*true/, `Missing windowsHide: true in execFile call: ${match[0].slice(0, 120)}`);
    }

    results.cjkAndDefenderInstallHardening = true;
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-w6-doctor-host-install', ...results }));
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
