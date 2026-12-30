// Wave 5 Stage 2-03 comprehensive DSH Plugin Host Hub integration suite:
// 1. HandoffStore onFocusTarget (atomic handoff-focus.json) & onStateChange real-time notifications (F-02)
// 2. Honest Doctor probes (VM mode via probeVmForDoctor with zero fake green light;
//    extensionConnection connected + connectedBrowsers with zero fake yellow) & 8/8 Doctor fix actions
// 3. matchesHandoffVerifyTarget / createHandoffExecuteMiddleware transient fallbackVerifyTarget
//    (parentBrowserTab & ownerWindowHandle) with zero weakening of R2-05
// 4. /wincu save-workflow supporting browser, desktop, and cross-lane mixed drafts
//    (bilingual summaries, cross-session isolation, R2-06 forbidding 'default')
// 5. Fine-grained desktop activeAppHint (WPS sub-components, UWP unwrap, #32770 skip)
//    & Working Anchor v2 (win=, file=art_xxx:"...", osDialog=) through agent/pre-step
// 6. runtime.targetWindowFor wired into installHostPolicy tools/pre-execute
//    (destructive terminal input, Explorer .exe double_click, dirty-title Alt+F4 under Full Access)
// 7. Redline invariants (26 permanent tools, turn-report loadTurnData turnId/turn parity)
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { testAgentRegistrar } from './host-native-tools.mjs';

import { TOOL_NAMES } from '../mcp/catalog.mjs';
import { browserExtensionDiagnostics } from '../mcp/diagnostics.mjs';
import { DOCTOR_FIX_ACTIONS, DOCTOR_ROUTE, runFourLayerDoctor } from '../mcp/doctor.mjs';
import {
  attachWorkingAnchorToDecision,
  classifyWorkflowDraftKind,
  createHandoffExecuteMiddleware,
  createHostDoctorProbes,
  extractActiveAppHint,
  extractTargetWindowFromTimeline,
  matchHandoffVerifyTarget,
  matchesHandoffVerifyTarget,
  writeHandoffFocusRequest,
} from '../mcp/dsh-plugin.mjs';
import * as learning from '../mcp/experience.mjs';
import { HANDOFF_ROUTE, createHandoffStore } from '../mcp/handoff-store.mjs';
import { syncLearnedIndex } from '../mcp/learned-index.mjs';
import { normalizeSettings } from '../mcp/settings.mjs';
import { TURN_REPORT_ROUTE } from '../mcp/turn-report.mjs';
import { draftsDir } from '../mcp/workflow-recorder.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-w5-plugin-hub-'));
const casesDir = path.join(root, 'test-cases');
const expDir = path.join(root, 'experience');
const indexFile = path.join(root, 'learned-index.json');
const controlDir = path.join(root, 'unit-control');
await mkdir(casesDir, { recursive: true });
await mkdir(expDir, { recursive: true });
await mkdir(controlDir, { recursive: true });

const prevEnv = {
  WCU_TEST_CASE_DIR: process.env.WCU_TEST_CASE_DIR,
  WCU_EXPERIENCE_DIR: process.env.WCU_EXPERIENCE_DIR,
  WCU_LEARNED_INDEX_FILE: process.env.WCU_LEARNED_INDEX_FILE,
  WCU_IDLE_HIBERNATE_MS: process.env.WCU_IDLE_HIBERNATE_MS,
};
process.env.WCU_TEST_CASE_DIR = casesDir;
process.env.WCU_EXPERIENCE_DIR = expDir;
process.env.WCU_LEARNED_INDEX_FILE = indexFile;

const results = {};

try {
  // =========================================================================
  // PART 1: Unit contract checks for all 6 host hub helpers
  // =========================================================================

  // 1a. writeHandoffFocusRequest atomic payload contract
  {
    const rec = {
      handoffId: 'hf_focus_unit_1',
      sessionId: 'sess-focus-1',
      where: { surface: 'desktop', nativeWindowHandle: '0x1234', windowTitle: 'Approval Dialog' },
    };
    const p1 = writeHandoffFocusRequest(controlDir, rec, { source: 'chat_card' });
    const onDisk1 = JSON.parse(await readFile(path.join(controlDir, 'handoff-focus.json'), 'utf8'));
    assert.ok(typeof p1.requestId === 'string' && p1.requestId.length > 0);
    assert.equal(onDisk1.requestId, p1.requestId);
    assert.equal(onDisk1.handoffId, 'hf_focus_unit_1');
    assert.equal(onDisk1.sessionId, 'sess-focus-1');
    assert.deepEqual(onDisk1.where, rec.where);
    assert.equal(typeof onDisk1.requestedAt, 'number');
    assert.equal(onDisk1.source, 'chat_card');

    const p2 = writeHandoffFocusRequest(controlDir, rec, { source: 'desktop_overlay' });
    const onDisk2 = JSON.parse(await readFile(path.join(controlDir, 'handoff-focus.json'), 'utf8'));
    assert.notEqual(onDisk2.requestId, onDisk1.requestId, 'Repeated focus requests must generate distinct requestId');
    assert.equal(onDisk2.source, 'desktop_overlay');
    results.unitFocusWriter = true;
  }

  // 1b. createHostDoctorProbes: VM honest probes (NO fake green) & extensionConnection parity (NO fake yellow)
  {
    const probeCtrl = path.join(root, 'doctor-probe-ctrl');
    await mkdir(probeCtrl, { recursive: true });
    const cfgPath = path.join(probeCtrl, 'settings.json');
    const statePath = path.join(probeCtrl, 'state.json');
    const extHostDir = path.join(probeCtrl, 'ext-host');
    const extStatePath = path.join(probeCtrl, 'browser-extension.json');
    await mkdir(extHostDir, { recursive: true });
    await writeFile(cfgPath, '{}', 'utf8');

    const makeProbes = ({ desiredOverride = {}, vmProbeImpl, extState }) => {
      const desired = normalizeSettings(desiredOverride);
      return createHostDoctorProbes({
        getDesired: () => desired,
        getBridgeDiag: (_s, configured) => ({ registeredToolCount: configured }),
        getConnection: () => ({}),
        getSelectionPending: () => 0,
        root: probeCtrl,
        runtime: {
          configFile: cfgPath,
          stateFile: statePath,
          browserExtension: {
            secretFile: path.join(extHostDir, 'secret'),
            stateFile: extStatePath,
          },
          browserSignInPending: () => false,
        },
        getExtensionHostResult: () => null,
        // Model an installed extension without relying on a personal browser profile.
        getInstalledBrowsers: () => ['edge'],
        getExtensionInProfiles: async () => ({ installed: true, enabled: true }),
        getExtensionHostState: async () => ({ registrations: { edge: true } }),
        getExtensionDiagnostics: extState ? () => extState : browserExtensionDiagnostics,
        getHandoffSnapshot: () => ({ privacyCurtain: false, state: 'idle' }),
        getHibernationState: () => ({ hibernated: false, hibernationCount: 0 }),
        probeVm: vmProbeImpl,
        platform: 'win32',
        inWsl: false,
      });
    };

    // VM mode unconfigured -> MUST warn VM_NOT_CONFIGURED (zero fake green uiaOk/screenshotOk!)
    const vmCalls = [];
    const vmUnconfProbes = makeProbes({
      desiredOverride: { computerUseEnabled: true, desktopTarget: 'hyperv', vmBackend: 'hyperv', hypervVm: 'Win11-Dev' },
      vmProbeImpl: async (opts) => {
        vmCalls.push(opts);
        return { ok: true, backend: 'hyperv', available: true, vmConfigured: false, guestLocked: false };
      },
    });
    const vmUnconfRaw = await vmUnconfProbes.desktopBackend();
    assert.equal(vmCalls.length, 1);
    assert.equal(vmCalls[0].backendId, 'hyperv');
    assert.equal(vmCalls[0].target, 'Win11-Dev');
    assert.equal(vmUnconfRaw.vmMode, true);
    assert.equal(vmUnconfRaw.vmConfigured, false);
    assert.equal(vmUnconfRaw.uiaOk, false, 'Unconfigured VM must NEVER hardcode uiaOk: true');
    assert.equal(vmUnconfRaw.screenshotOk, false, 'Unconfigured VM must NEVER hardcode screenshotOk: true');
    const vmUnconfRep = await runFourLayerDoctor(vmUnconfProbes, { deps: { platform: 'win32' } });
    assert.equal(vmUnconfRep.layers[0].status, 'warn');
    assert.equal(vmUnconfRep.layers[0].code, 'VM_NOT_CONFIGURED');
    assert.notEqual(vmUnconfRep.overall, 'ok');
    assert.equal(vmUnconfRep.layers[1].code, 'ISOLATED_IN_VM');
    assert.equal(vmUnconfRep.layers[2].code, 'ISOLATED_IN_VM');
    assert.equal(vmUnconfRep.layers[3].code, 'ISOLATED_IN_VM');

    // VM mode guestLocked -> error WCU_HYPERV_DESKTOP_LOCKED
    const vmLockedProbes = makeProbes({
      desiredOverride: { computerUseEnabled: true, desktopTarget: 'hyperv', vmBackend: 'hyperv', hypervVm: 'Win11-Dev' },
      vmProbeImpl: async () => ({ ok: true, backend: 'hyperv', available: true, vmConfigured: true, guestLocked: true }),
    });
    const vmLockedRep = await runFourLayerDoctor(vmLockedProbes, { deps: { platform: 'win32' } });
    assert.equal(vmLockedRep.layers[0].status, 'error');
    assert.equal(vmLockedRep.layers[0].code, 'WCU_HYPERV_DESKTOP_LOCKED');
    assert.equal(vmLockedRep.layers[0].facts.guestLocked, true);
    assert.equal(vmLockedRep.layers[0].facts.uiaOk, false);
    assert.equal(vmLockedRep.overall, 'error');

    // VM mode available: false -> warn VM_NOT_CONFIGURED (never fake green)
    const vmUnavailProbes = makeProbes({
      desiredOverride: { computerUseEnabled: true, desktopTarget: 'hyperv', vmBackend: 'hyperv', hypervVm: 'Win11-Dev' },
      vmProbeImpl: async () => ({ ok: true, backend: 'hyperv', available: false, reason: 'hyperv-disabled', vmConfigured: true, guestLocked: null }),
    });
    const vmUnavailRep = await runFourLayerDoctor(vmUnavailProbes, { deps: { platform: 'win32' } });
    assert.equal(vmUnavailRep.layers[0].status, 'warn');
    assert.equal(vmUnavailRep.layers[0].code, 'VM_NOT_CONFIGURED');

    // VM mode probe throws -> fail closed warn VM_NOT_CONFIGURED
    const vmThrowProbes = makeProbes({
      desiredOverride: { computerUseEnabled: true, desktopTarget: 'hyperv', vmBackend: 'hyperv', hypervVm: 'Win11-Dev' },
      vmProbeImpl: async () => { throw new Error('vmms unreachable'); },
    });
    const vmThrowRep = await runFourLayerDoctor(vmThrowProbes, { deps: { platform: 'win32' } });
    assert.equal(vmThrowRep.layers[0].status, 'warn');
    assert.equal(vmThrowRep.layers[0].code, 'VM_NOT_CONFIGURED');

    // VM mode properly configured & unlocked -> green across all 4 layers!
    const vmReadyProbes = makeProbes({
      desiredOverride: { computerUseEnabled: true, desktopTarget: 'hyperv', vmBackend: 'hyperv', hypervVm: 'Win11-Dev' },
      vmProbeImpl: async () => ({ ok: true, backend: 'hyperv', available: true, vmConfigured: true, guestLocked: false }),
    });
    const vmReadyRep = await runFourLayerDoctor(vmReadyProbes, { deps: { platform: 'win32' } });
    assert.equal(vmReadyRep.overall, 'ok');
    assert.equal(vmReadyRep.layers[0].status, 'ok');
    assert.equal(vmReadyRep.layers[0].facts.vmMode, true);
    assert.equal(vmReadyRep.layers[0].facts.vmBackend, 'hyperv');
    assert.equal(vmReadyRep.layers[0].facts.vmTarget, 'Win11-Dev');
    assert.equal(vmReadyRep.layers[0].facts.vmConfigured, true);
    assert.equal(vmReadyRep.layers[0].facts.guestLocked, false);

    // WSB mode ready without vmTarget -> green
    const wsbReadyProbes = makeProbes({
      desiredOverride: { computerUseEnabled: true, desktopTarget: 'hyperv', vmBackend: 'wsb' },
      vmProbeImpl: async () => ({ ok: true, backend: 'wsb', available: true, vmConfigured: true, guestLocked: false }),
    });
    const wsbReadyRep = await runFourLayerDoctor(wsbReadyProbes, { deps: { platform: 'win32' } });
    assert.equal(wsbReadyRep.overall, 'ok');
    assert.equal(wsbReadyRep.layers[0].facts.vmBackend, 'wsb');

    // extensionConnection reads BOTH extDiag.connectedBrowsers AND extDiag.connected (real browserExtensionDiagnostics!)
    await writeFile(extStatePath, JSON.stringify({
      browsers: [{ id: 'b-edge', app: 'edge', extensionVersion: '0.2.0' }],
      listener: { state: 'listening', at: '2026-12-12T10:00:00.000Z' },
      lastHandshakeError: { reason: 'hello_timeout', at: '2026-12-12T09:50:00.000Z' },
    }), 'utf8');
    const realExtProbes = makeProbes({
      desiredOverride: { computerUseEnabled: true, browserEnabled: true, browserExtension: true, desktopTarget: 'quiet' },
    });
    const realExtRep = await runFourLayerDoctor(realExtProbes, { deps: { platform: 'win32' } });
    assert.equal(realExtRep.layers[1].status, 'ok', 'Connected extension must clear stale handshake warn in Layer 2');
    assert.equal(realExtRep.layers[2].status, 'ok', 'Connected extension must NEVER false-warn EXT_NOT_CONNECTED');
    assert.equal(realExtRep.layers[2].code, 'OK');
    assert.equal(realExtRep.layers[2].facts.connected, true);
    assert.equal(realExtRep.layers[2].facts.connectedBrowsers.length, 1);
    assert.equal(realExtRep.layers[2].facts.connectedBrowsers[0].app, 'edge');
    assert.equal(realExtRep.overall, 'ok');

    // Disconnected real state -> honestly warns EXT_NOT_CONNECTED
    await writeFile(extStatePath, JSON.stringify({
      browsers: [],
      listener: { state: 'listening', at: '2026-12-12T10:00:00.000Z' },
    }), 'utf8');
    const discExtRep = await runFourLayerDoctor(realExtProbes, { deps: { platform: 'win32' } });
    assert.equal(discExtRep.layers[2].status, 'warn');
    assert.equal(discExtRep.layers[2].code, 'EXT_NOT_CONNECTED');

    // Legacy array shape extDiag.connected = [...] also works cleanly
    const legacyExtProbes = makeProbes({
      desiredOverride: { computerUseEnabled: true, browserEnabled: true, browserExtension: true },
      extState: { listener: { state: 'listening' }, connected: [{ app: 'chrome', extensionVersion: '0.2.1' }] },
    });
    const legacyExtRep = await runFourLayerDoctor(legacyExtProbes, { deps: { platform: 'win32' } });
    assert.equal(legacyExtRep.layers[2].status, 'ok');
    assert.equal(legacyExtRep.layers[2].code, 'OK');
    assert.equal(legacyExtRep.layers[2].facts.connectedBrowsers[0].app, 'chrome');

    results.unitDoctorHonestProbes = true;
  }

  // 1c. matchesHandoffVerifyTarget + createHandoffExecuteMiddleware transient fallbackVerifyTarget & R2-05
  {
    const hfDir = path.join(root, 'handoff-fallback-verify');
    const store = createHandoffStore({ controlDir: hfDir, watchInbox: false });
    try {
      const middleware = createHandoffExecuteMiddleware({ handoffStore: store });
      const agentA = { session: { id: 'sess-transient-1' }, phase: { kind: 'running', turn: 1 } };
      const agentB = { session: { id: 'sess-other-2' }, phase: { kind: 'running', turn: 1 } };
      const sig = new AbortController().signal;

      // Case A: Transient #32770 dialog closed -> verified via fallbackVerifyTarget.parentBrowserTab ('t7')
      const recA = store.requestHandoff({
        sessionId: 'sess-transient-1',
        reason: 'external_protocol_dialog',
        riskLevel: 'high',
        where: {
          surface: 'desktop',
          windowClass: '#32770',
          nativeWindowHandle: '0x9999',
          windowTitle: 'Open External Protocol?',
          transient: true,
          fallbackVerifyTarget: {
            surface: 'extension_tab',
            parentBrowserTab: 't7',
            ownerWindowHandle: '0x1020',
            origin: 'https://portal.example.test',
          },
        },
      });
      const compA = store.handleAction({
        op: 'complete',
        handoffId: recA.handoffId,
        revision: recA.revision,
        sessionId: 'sess-transient-1',
        source: 'desktop_overlay',
      });
      assert.equal(compA.ok, true);
      assert.equal(compA.state, 'resuming_verify');

      // Write blocked before verification (0 next() calls) and exposes fallbackVerifyTarget
      let writeCalls = 0;
      const blockedWrite = await middleware(
        { name: 'mcp__wincu__windows_computer_use_click', arguments: { browserTab: 't7', elementId: 't7:1' }, agent: agentA, signal: sig },
        async () => { writeCalls++; return { isError: false, content: [{ type: 'text', text: '{"ok":true}' }] }; },
      );
      assert.equal(writeCalls, 0);
      assert.equal(blockedWrite.code, 'WCU_HANDOFF_VERIFY_REQUIRED');
      const blockedPayload = JSON.parse(blockedWrite.content[0].text);
      assert.equal(blockedPayload.fallbackVerifyTarget?.browserTab, 't7');
      assert.equal(blockedPayload.fallbackVerifyTarget?.nativeWindowHandle, '0x1020');

      // R2-05 hard rejections: empty list_windows, populated list_windows, untargeted tree, untargeted snapshot, wrong tab, wrong handle, wrong session, error observation
      await middleware(
        { name: 'mcp__wincu__windows_computer_use_list_windows', arguments: {}, agent: agentA, signal: sig },
        async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true,"windows":[]}' }] }),
      );
      assert.equal(store.getSnapshot().state, 'resuming_verify', 'Empty list_windows MUST NOT clear resuming_verify');

      await middleware(
        { name: 'mcp__wincu__windows_computer_use_list_windows', arguments: {}, agent: agentA, signal: sig },
        async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true,"windows":[{"nativeWindowHandle":"0x1020"},{"nativeWindowHandle":"0x9999"}]}' }] }),
      );
      assert.equal(store.getSnapshot().state, 'resuming_verify', 'Populated list_windows MUST NOT clear resuming_verify');

      await middleware(
        { name: 'mcp__wincu__windows_computer_use_accessibility_tree', arguments: {}, agent: agentA, signal: sig },
        async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true,"tree":[]}' }] }),
      );
      assert.equal(store.getSnapshot().state, 'resuming_verify', 'Untargeted desktop accessibility_tree MUST NOT clear resuming_verify');

      await middleware(
        { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: {}, agent: agentA, signal: sig },
        async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true}' }] }),
      );
      assert.equal(store.getSnapshot().state, 'resuming_verify', 'Untargeted snapshot MUST NOT clear resuming_verify');

      await middleware(
        { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { browserTab: 't99' }, agent: agentA, signal: sig },
        async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true,"browserTab":"t99"}' }] }),
      );
      assert.equal(store.getSnapshot().state, 'resuming_verify', 'Wrong tab MUST NOT clear resuming_verify');

      await middleware(
        { name: 'mcp__wincu__windows_computer_use_accessibility_tree', arguments: { nativeWindowHandle: '0xDEAD' }, agent: agentA, signal: sig },
        async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true,"nativeWindowHandle":"0xDEAD"}' }] }),
      );
      assert.equal(store.getSnapshot().state, 'resuming_verify', 'Wrong window handle MUST NOT clear resuming_verify');

      await middleware(
        { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { browserTab: 't7' }, agent: agentB, signal: sig },
        async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true,"browserTab":"t7"}' }] }),
      );
      assert.equal(store.getSnapshot().state, 'resuming_verify', 'Other session MUST NOT clear resuming_verify');

      await middleware(
        { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { browserTab: 't7' }, agent: agentA, signal: sig },
        async () => ({ isError: true, content: [{ type: 'text', text: '{"ok":false,"error":"FAILED"}' }] }),
      );
      assert.equal(store.getSnapshot().state, 'resuming_verify', 'Failed observation MUST NOT clear resuming_verify');

      // Positive fallback browserTab match from owning session -> clears resuming_verify & marks verifiedVia='fallback'!
      await middleware(
        { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { browserTab: 't7' }, agent: agentA, signal: sig },
        async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true,"browserTab":"t7"}' }] }),
      );
      const afterFbTab = store.getSnapshot();
      assert.equal(afterFbTab.state, 'idle', 'Matching fallback parentBrowserTab must clear resuming_verify');
      assert.equal(afterFbTab.lastResolved.verifiedVia, 'fallback');

      // Subsequent write succeeds
      const postWrite = await middleware(
        { name: 'mcp__wincu__windows_computer_use_click', arguments: { browserTab: 't7', elementId: 't7:1' }, agent: agentA, signal: sig },
        async () => { writeCalls++; return { isError: false, content: [{ type: 'text', text: '{"ok":true}' }] }; },
      );
      assert.equal(writeCalls, 1);
      assert.equal(postWrite.isError, false);

      // Case B: Transient #32770 dialog closed -> verified via desktop fallbackVerifyTarget.ownerWindowHandle ('0x1020')
      const recB = store.requestHandoff({
        sessionId: 'sess-transient-1',
        reason: 'hidden_desktop_modal',
        where: {
          surface: 'desktop',
          windowClass: '#32770',
          nativeWindowHandle: '0x8888',
          parentBrowserTab: 't7',
          ownerWindowHandle: '0x1020',
        },
      });
      store.handleAction({
        op: 'complete',
        handoffId: recB.handoffId,
        revision: recB.revision,
        sessionId: 'sess-transient-1',
        source: 'chat_card',
      });
      assert.equal(store.getSnapshot().state, 'resuming_verify');

      // Untargeted desktop tree still rejected
      await middleware(
        { name: 'mcp__wincu__windows_computer_use_accessibility_tree', arguments: {}, agent: agentA, signal: sig },
        async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true,"tree":[]}' }] }),
      );
      assert.equal(store.getSnapshot().state, 'resuming_verify');

      // Positive desktop observation on ownerWindowHandle '0x1020' clears resuming_verify via fallback!
      await middleware(
        { name: 'mcp__wincu__windows_computer_use_accessibility_tree', arguments: { nativeWindowHandle: '0x1020' }, agent: agentA, signal: sig },
        async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true,"nativeWindowHandle":"0x1020"}' }] }),
      );
      const afterFbHandle = store.getSnapshot();
      assert.equal(afterFbHandle.state, 'idle', 'Matching fallback ownerWindowHandle must clear resuming_verify');
      assert.equal(afterFbHandle.lastResolved.verifiedVia, 'fallback');

      // Case C: Primary handle still verifiedVia === 'primary'
      const recC = store.requestHandoff({
        sessionId: 'sess-transient-1',
        reason: 'desktop_password_field',
        where: { surface: 'desktop', nativeWindowHandle: '0x5555', ownerWindowHandle: '0x1020' },
      });
      store.handleAction({
        op: 'complete',
        handoffId: recC.handoffId,
        revision: recC.revision,
        sessionId: 'sess-transient-1',
        source: 'chat_card',
      });
      await middleware(
        { name: 'mcp__wincu__windows_computer_use_accessibility_tree', arguments: { nativeWindowHandle: '0x5555' }, agent: agentA, signal: sig },
        async () => ({ isError: false, content: [{ type: 'text', text: '{"ok":true,"nativeWindowHandle":"0x5555"}' }] }),
      );
      assert.equal(store.getSnapshot().state, 'idle');
      assert.equal(store.getSnapshot().lastResolved.verifiedVia, 'primary');

      // Direct exported helpers check
      const directFallback = matchHandoffVerifyTarget(
        { verifyTarget: { nativeWindowHandle: '0x9999', ownerWindowHandle: '0x1020' } },
        'snapshot',
        { nativeWindowHandle: '0x1020' },
        { isError: false, content: [{ type: 'text', text: '{"ok":true,"nativeWindowHandle":"0x1020"}' }] },
      );
      assert.deepEqual(directFallback, { matched: true, verifiedVia: 'fallback' });
      assert.equal(
        matchesHandoffVerifyTarget(
          { verifyTarget: { nativeWindowHandle: '0x9999', ownerWindowHandle: '0x1020' } },
          'list_windows',
          {},
          { isError: false, content: [{ type: 'text', text: '{"ok":true,"windows":[]}' }] },
        ),
        false,
      );
    } finally {
      store.close();
    }
    results.unitFallbackVerifyTargetAndR205 = true;
  }

  // 1d. classifyWorkflowDraftKind, extractActiveAppHint, extractTargetWindowFromTimeline
  {
    assert.equal(classifyWorkflowDraftKind({ kind: 'browser_workflow_draft' }).surfaceKind, 'browser');
    assert.equal(classifyWorkflowDraftKind({ kind: 'desktop_workflow_draft', surfaces: ['desktop'] }).surfaceKind, 'desktop');
    assert.equal(classifyWorkflowDraftKind({ kind: 'mixed_workflow_draft', surfaces: ['browser', 'desktop'] }).surfaceKind, 'mixed');

    // extractActiveAppHint: WPS sub-components, UWP unwrap, #32770 skip, browser origin
    const wpsEtHint = extractActiveAppHint({
      steps: [{ lane: 'desktop', desktopWindow: { processName: 'wps.exe', title: '2026Q4.xlsx - WPS 表格' } }],
    });
    assert.equal(wpsEtHint.key, 'win:wps#et');
    assert.match(wpsEtHint.queryHint, /wps#et/);

    const wpsWppHint = extractActiveAppHint({
      steps: [{ lane: 'desktop', desktopWindow: { processName: 'wps.exe', title: 'Slides.pptx - WPS 演示' } }],
    });
    assert.equal(wpsWppHint.key, 'win:wps#wpp');

    const uwpHint = extractActiveAppHint({
      steps: [{ lane: 'desktop', desktopWindow: { processName: 'ApplicationFrameHost.exe', title: '计算器' } }],
    });
    assert.equal(uwpHint.key, 'win:calculatorapp');

    // Skips #32770 file picker dialog and preserves real app hint
    const skipDialogHint = extractActiveAppHint({
      steps: [
        { lane: 'desktop', desktopWindow: { processName: 'EXCEL.EXE', title: 'Q4.xlsx - Excel' } },
        { lane: 'desktop', windowClass: '#32770', desktopWindow: { processName: 'EXCEL.EXE', title: '打开' } },
      ],
    });
    assert.equal(skipDialogHint.key, 'win:excel');

    // extractTargetWindowFromTimeline: browser call ignored, desktop window extracted, explicit elementName doesn't pollute
    const tlMix = {
      steps: [
        { lane: 'desktop', desktopWindow: { processName: 'explorer.exe', title: 'Downloads', handle: '0x2222' }, elementName: 'payload.exe' },
        { lane: 'browser', origin: 'https://portal.example.test', pageTitle: 'Portal' },
      ],
    };
    assert.equal(extractTargetWindowFromTimeline(tlMix, { browserTab: 't1', elementId: 't1:5' }), undefined, 'Browser call must not receive desktop targetWindow');
    const deskWin = extractTargetWindowFromTimeline(tlMix, { x: 100, y: 200 });
    assert.equal(deskWin.processName, 'explorer.exe');
    assert.equal(deskWin.title, 'Downloads');
    assert.equal(deskWin.elementName, 'payload.exe');
    const deskWinExplicit = extractTargetWindowFromTimeline(tlMix, { target: { text: 'report.pdf' } });
    assert.equal(deskWinExplicit.processName, 'explorer.exe');
    assert.equal(deskWinExplicit.elementName, undefined, 'Explicit args target must not inherit stale elementName');

    // Working Anchor v2 check with win=, file=, osDialog=
    const hybridTl = {
      steps: [
        { tool: 'snapshot', ok: true, lane: 'browser', origin: 'https://erp.example.test', pageTitle: 'ERP' },
        {
          tool: 'click',
          ok: true,
          lane: 'browser',
          origin: 'https://erp.example.test',
          verifiedDownloads: 1,
          verifiedArtifacts: [{ id: 'art_q4rpt', basename: 'Q4_Report.xlsx', executableRisk: false }],
        },
        { tool: 'activate_window', ok: true, lane: 'desktop', desktopWindow: { processName: 'EXCEL.EXE', title: 'Q4_Report.xlsx - Excel' } },
        { tool: 'click', ok: true, lane: 'desktop', desktopWindow: { processName: 'EXCEL.EXE', title: 'Q4_Report.xlsx - Excel' } },
        { tool: 'click', ok: true, lane: 'bridge', osDialog: { kind: 'file_open', title: 'Open File', pending: true } },
      ],
    };
    const dec = attachWorkingAnchorToDecision({ kind: 'enter', messages: [] }, hybridTl);
    assert.equal(dec.messages.length, 1);
    const anchorText = dec.messages[0].content[0].text;
    assert.match(anchorText, /win="Q4_Report\.xlsx - Excel"/);
    assert.match(anchorText, /file=art_q4rpt:"Q4_Report\.xlsx"/);
    assert.match(anchorText, /osDialog=file_open:"Open File"/);

    results.unitHelpersAndWorkingAnchorV2 = true;
  }

  // =========================================================================
  // PART 2: Real DSH Host End-to-End Wiring (ALL 6 Hub Integrations Live!)
  // =========================================================================
  {
    const modules = process.env.WCU_HOST_MODULES || path.join(os.homedir(), '.dsh', 'profiles', 'node_modules');
    const req = createRequire(path.resolve(modules, '../package.json'));
    const load = (n) => import(pathToFileURL(req.resolve(n)));
    const [
      { Context },
      { SystemPrompt },
      { ToolRuntime },
      { createScope },
      sessionMod,
      persistencePlugin,
      { SessionProjectionRegistry },
      { CommandRuntime },
      { AgentRegistry },
      { WebServer },
    ] = await Promise.all([
      load('@deepseek-ai/cordis'),
      load('@deepseek-ai/dsh-system-prompt'),
      load('@deepseek-ai/dsh-tools'),
      load('@deepseek-ai/dsh-scope'),
      load('@deepseek-ai/dsh-session'),
      load('@deepseek-ai/dsh-session-persistence-jsonl'),
      load('@deepseek-ai/dsh-session-projection'),
      load('@deepseek-ai/dsh-commands'),
      load('@deepseek-ai/dsh-agent'),
      load('@deepseek-ai/dsh-host-webserver'),
    ]);
    const SessionStore = sessionMod.SessionStore ?? (await load('@deepseek-ai/dsh-session-store')).SessionStore;
    const legacyPersistence = typeof persistencePlugin.apply !== 'function';
    let InvariantRegistry, PersistedSessionDataService, NativeToolExecutor;
    try { ({ InvariantRegistry } = await load('@deepseek-ai/dsh-invariants')); } catch {}
    try { ({ PersistedSessionDataService } = await load('@deepseek-ai/dsh-session-data-persisted')); } catch {}
    try { NativeToolExecutor = await load('@deepseek-ai/dsh-tool-executor-native'); } catch {}
    if (!NativeToolExecutor) {
      try { NativeToolExecutor = await load('@deepseek-ai/dsh-tool-registry-native'); } catch {}
    }

    // Seed saved desktop notes for WPS #et vs #wpp (to test fine-grained desktop activeAppHint switch!)
    await learning.saveNote(
      { key: 'win:wps#et', label: 'WPS Spreadsheets', kind: 'window' },
      { text: 'WPS 表格导出数据前先用数据透视表核对合计行。', kind: 'do', source: 'user' },
    );
    await learning.saveNote(
      { key: 'win:wps#wpp', label: 'WPS Presentation', kind: 'window' },
      { text: 'WPS 演示放映前确认母版页码样式。', kind: 'do', source: 'user' },
    );
    await learning.saveNote(
      { key: 'web:portal.example.test', label: 'portal.example.test', kind: 'site' },
      { text: '进入门户报表页后先选择本月账期再导出。', kind: 'do', source: 'user' },
    );
    await syncLearnedIndex(process.env);

    const pluginRoot = path.join(root, 'dsh-plugin-fixture');
    const persistRoot = path.join(root, 'dsh-persist');
    await mkdir(persistRoot, { recursive: true });
    for (const entry of ['mcp', 'scripts', 'recipes', 'package.json']) {
      await cp(new URL('../' + entry, import.meta.url), path.join(pluginRoot, entry), {
        recursive: true,
        filter: (src) => !/^FILE_(LOG|INDEX|HISTORY)\./.test(path.basename(String(src))) && !String(src).endsWith('.file-log.lock'),
      });
    }
    const peers = path.join(pluginRoot, 'node_modules/@deepseek-ai');
    await mkdir(peers, { recursive: true });
    for (const pkg of ['schemastery', 'cosmokit', 'dsh-mcp-client']) {
      await symlink(path.dirname(req.resolve('@deepseek-ai/' + pkg + '/package.json')), path.join(peers, pkg), 'junction');
    }

    const adapter = await import(pathToFileURL(path.join(pluginRoot, 'mcp/dsh-plugin.mjs')));
    const ctx = new Context();
    if (InvariantRegistry) await ctx.plugin(InvariantRegistry);
    if (!legacyPersistence) await ctx.plugin(persistencePlugin, { root: persistRoot, compression: 'none' });
    if (PersistedSessionDataService) await ctx.plugin(PersistedSessionDataService);
    await ctx.plugin(SessionStore);
    await ctx.plugin(SystemPrompt);
    await ctx.plugin(ToolRuntime, NativeToolExecutor ? {} : { mode: 'native' });
    if (NativeToolExecutor) await ctx.plugin(NativeToolExecutor);
    await ctx.plugin(SessionProjectionRegistry);
    await ctx.plugin(CommandRuntime);
    await ctx.plugin(AgentRegistry);
    const registerAgent = await testAgentRegistrar(ctx, load);
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
    ctx.on('webserver/authorize', () => ({ kind: 'allow', peer: { signal: new AbortController().signal } }), { global: true });
    if (legacyPersistence) await ctx.plugin(persistencePlugin.JsonlSessionPersistence, { root: persistRoot, compression: 'none' });
    ctx.provide('profileContext', { home: root, dir: root, name: 'w5-hub-test' });
    // Full Access permission services to prove hardGate desktop checks cannot be silently skipped!
    ctx.provide('approval', { effectivePolicy: () => 'never' });
    ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: root }) });

    // Subscribe to real-time handoff state & focus notifications from dsh-plugin.mjs!
    const stateEvents = [];
    const focusEvents = [];
    ctx.on('wincu/handoff-state', (snap) => { stateEvents.push(snap); });
    ctx.on('wincu/handoff-focus', (payload) => { focusEvents.push(payload); });

    const fork = ctx.plugin(adapter, {
      showChatControls: true,
      indicatorEnabled: false,
      progressOverlayEnabled: false,
      computerUseEnabled: false,
      browserEnabled: false,
    });
    await fork;

    const webServer = ctx.get('webServer');
    const deadline = Date.now() + 10_000;
    while (!webServer.port && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    const base = `http://127.0.0.1:${webServer.port}`;
    const hdr = { 'x-wcu-request': '1' };
    const sessions = ctx.get('sessions');
    const commands = ctx.get('commands');

    const { readdirSync, statSync } = await import('node:fs');
    const tmpDir = os.tmpdir();
    const ctrlDirName = readdirSync(tmpDir)
      .filter((n) => n.startsWith(`dsh-wcu-control-${process.pid}-`))
      .sort((a, b) => statSync(path.join(tmpDir, b)).mtimeMs - statSync(path.join(tmpDir, a)).mtimeMs)[0];
    assert.ok(ctrlDirName, 'Live plugin controlDir must exist');
    const liveCtrlDir = path.join(tmpDir, ctrlDirName);

    const makeSession = async (id) => {
      let sess, handle;
      if (typeof sessions.create === 'function') {
        sess = await sessions.create(id);
      } else {
        const sessionData = ctx.get('sessionData');
        const data = await sessionData.create(id, undefined, {});
        sess = sessions.prepare(data, { mode: 'create' });
        await data.flush();
        const detach = sessions.enter(sess);
        sessions.announce(sess);
        handle = { data, detach };
      }
      const agent = { id, session: sess, phase: { kind: 'running', turn: 1 } };
      const scope = createScope(ctx, agent);
      agent.ctx = scope.ctx;
      const unreg = registerAgent(agent);
      await unreg;
      return {
        sess,
        agent,
        runCmd: (line) => {
          const sig = new AbortController().signal;
          return CommandRuntime.prototype.execute.length === 3
            ? commands.execute(agent, line, sig)
            : commands.execute(agent, line, [], sig);
        },
        cleanup: async () => {
          await unreg();
          scope.dispose();
          if (handle) {
            try { handle.detach(); } catch {}
            try { await handle.data.close(); } catch {}
          }
        },
      };
    };

    const sA = await makeSession('sess-w5-hub-a');
    const sB = await makeSession('sess-w5-hub-b');
    const sDef = await makeSession('default');

    try {
      // -------------------------------------------------------------------
      // 2.1 Live HandoffStore onFocusTarget & onStateChange (F-02 closure)
      // -------------------------------------------------------------------
      {
        const pauseOut = await sA.runCmd('/wincu pause');
        assert.equal(pauseOut.result.kind, 'success');
        const pauseSnap = await (await fetch(`${base}${HANDOFF_ROUTE}`, { headers: hdr })).json();
        assert.equal(pauseSnap.state, 'paused_by_user');
        assert.ok(stateEvents.some((e) => e.state === 'paused_by_user' && e.handoffId === pauseSnap.handoffId), 'onStateChange must notify live subscribers on pause');

        const focusRes1 = await fetch(`${base}${HANDOFF_ROUTE}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...hdr },
          body: JSON.stringify({
            op: 'focus',
            handoffId: pauseSnap.handoffId,
            revision: pauseSnap.current.revision,
            sessionId: 'sess-w5-hub-a',
            source: 'chat_card',
          }),
        });
        assert.equal(focusRes1.status, 200);
        const focusFile = path.join(liveCtrlDir, 'handoff-focus.json');
        assert.equal(existsSync(focusFile), true, 'onFocusTarget must atomically write handoff-focus.json');
        const focusJson1 = JSON.parse(await readFile(focusFile, 'utf8'));
        assert.ok(typeof focusJson1.requestId === 'string' && focusJson1.requestId.length > 0);
        assert.equal(focusJson1.handoffId, pauseSnap.handoffId);
        assert.equal(focusJson1.sessionId, 'sess-w5-hub-a');
        assert.equal(typeof focusJson1.requestedAt, 'number');
        assert.equal(focusJson1.source, 'chat_card');
        assert.equal(focusEvents.length, 1);
        assert.equal(focusEvents[0].requestId, focusJson1.requestId);

        // Cross-session focus MUST be refused (403) and MUST NOT overwrite handoff-focus.json
        const focusCross = await fetch(`${base}${HANDOFF_ROUTE}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...hdr },
          body: JSON.stringify({
            op: 'focus',
            handoffId: pauseSnap.handoffId,
            revision: pauseSnap.current.revision,
            sessionId: 'sess-w5-hub-b',
            source: 'chat_card',
          }),
        });
        assert.equal(focusCross.status, 403);
        const focusStill1 = JSON.parse(await readFile(focusFile, 'utf8'));
        assert.equal(focusStill1.requestId, focusJson1.requestId, 'Rejected cross-session focus must not mutate handoff-focus.json');

        // Second valid focus produces a fresh requestId
        const focusRes2 = await fetch(`${base}${HANDOFF_ROUTE}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...hdr },
          body: JSON.stringify({
            op: 'focus',
            handoffId: pauseSnap.handoffId,
            revision: pauseSnap.current.revision,
            sessionId: 'sess-w5-hub-a',
            source: 'desktop_overlay',
          }),
        });
        assert.equal(focusRes2.status, 200);
        const focusJson2 = JSON.parse(await readFile(focusFile, 'utf8'));
        assert.notEqual(focusJson2.requestId, focusJson1.requestId);

        // Resume + Stop emit onStateChange transitions
        const resumeOut = await sA.runCmd('/wincu resume');
        assert.equal(resumeOut.result.kind, 'success');
        assert.ok(stateEvents.some((e) => e.state === 'resuming_verify' && e.handoffId === pauseSnap.handoffId));

        await fetch(`${base}${HANDOFF_ROUTE}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...hdr },
          body: JSON.stringify({ op: 'stop', handoffId: pauseSnap.handoffId, source: 'chat_card' }),
        });
        assert.equal(stateEvents.at(-1).state, 'idle');

        results.liveHandoffFocusAndStateChange = true;
      }

      // -------------------------------------------------------------------
      // 2.2 Live Doctor 8/8 Fix Handlers (GET /api/doctor, /wincu doctor, POST all 8)
      // -------------------------------------------------------------------
      {
        const docGet = await (await fetch(`${base}${DOCTOR_ROUTE}?fresh=1`, { headers: hdr })).json();
        assert.equal(docGet.ok, true);
        assert.deepEqual(Object.keys(docGet.fixActions).sort(), [...DOCTOR_FIX_ACTIONS].sort());
        for (const action of DOCTOR_FIX_ACTIONS) {
          assert.equal(docGet.fixActions[action].available, true, `Doctor fixAction ${action} must be available`);
        }
        for (const hostAction of [
          'restart_bridge',
          'restore_control_dir',
          'repair_native_host',
          'register_custom_browser',
          'probe_target_page',
          'evict_dead_browser',
        ]) {
          assert.equal(docGet.fixActions[hostAction].handlerRegistered, true, `${hostAction} must have a real host handler registered`);
        }

        // /wincu doctor also exposes all 8/8 available fixActions
        const slashDoc = await sA.runCmd('/wincu doctor');
        assert.equal(slashDoc.result.kind, 'success');
        const slashMatch = /<!--wcu-cmd:v1:(\{[\s\S]*\})-->/.exec(slashDoc.result.text);
        assert.ok(slashMatch);
        const slashDocBlock = JSON.parse(slashMatch[1]);
        for (const action of DOCTOR_FIX_ACTIONS) {
          assert.equal(slashDocBlock.fixActions[action].available, true, `/wincu doctor fixAction ${action} must be available`);
        }

        // Execute ALL 8/8 actions via POST /api/doctor -> ZERO 501 FIX_HANDLER_UNAVAILABLE!
        const actionLayers = [
          ['restart_bridge', 1, true],
          ['restore_control_dir', 1, true],
          ['repair_native_host', 2, true],
          ['register_custom_browser', 3, true],
          ['open_extension_guide', 3, false],
          ['open_store', 3, false],
          ['probe_target_page', 4, true],
          ['evict_dead_browser', 4, true],
        ];
        // Delete settings.json before restore_control_dir to prove real recovery
        await rm(path.join(liveCtrlDir, 'settings.json'), { force: true });

        for (const [action, layer, expectFixed] of actionLayers) {
          const resp = await fetch(`${base}${DOCTOR_ROUTE}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...hdr },
            body: JSON.stringify({
              op: 'fix',
              action,
              layer,
              ...(action === 'evict_dead_browser' ? { browserId: 'managed_dead_1' } : {}),
            }),
          });
          assert.equal(resp.status, 200, `POST /api/doctor ${action} must return 200 (never 501)`);
          const body = await resp.json();
          assert.equal(body.ok, true, `POST /api/doctor ${action} ok`);
          if (expectFixed) {
            assert.equal(body.fixed, true, `POST /api/doctor ${action} must execute real handler (fixed=true)`);
            assert.equal(body.degraded, false);
          } else {
            assert.equal(body.clientActionRequired, true, `POST /api/doctor ${action} client_ui mode`);
          }
          if (action === 'restore_control_dir') {
            assert.equal(existsSync(path.join(liveCtrlDir, 'settings.json')), true, 'restore_control_dir must restore settings.json');
          }
          if (action === 'probe_target_page') {
            assert.ok(Number.isFinite(body.fixResult?.probedAt));
            assert.ok(body.fixResult?.target && typeof body.fixResult.target === 'object');
          }
          if (action === 'evict_dead_browser') {
            assert.equal(body.fixResult?.evicted, 'managed_dead_1');
            assert.equal(body.fixResult?.bridgeRefreshed, true);
            assert.equal(JSON.stringify(body).includes(liveCtrlDir), false, 'Doctor fix response must not leak raw controlDir path');
            const evictSignal = JSON.parse(await readFile(path.join(liveCtrlDir, 'evict-dead-browser.json'), 'utf8'));
            assert.equal(evictSignal.action, 'evict_dead_browser');
            assert.equal(evictSignal.browserId, 'managed_dead_1');
            assert.ok(typeof evictSignal.requestId === 'string' && evictSignal.requestId.length > 0);
          }
        }
        results.liveDoctorAll8FixActions = true;
      }

      // -------------------------------------------------------------------
      // 2.3 Live /wincu save-workflow: Browser, Desktop, Mixed + Isolation + R2-06
      // -------------------------------------------------------------------
      {
        const liveTraceFile = path.join(liveCtrlDir, 'turn-trace.jsonl');
        const parseCmdBlock = (text) => {
          const m = /<!--wcu-cmd:v1:(\{[\s\S]*\})-->/.exec(String(text ?? ''));
          assert.ok(m, `Expected structured command block in: ${text}`);
          return JSON.parse(m[1]);
        };

        // (a) Pure Desktop trace in Session A
        await writeFile(
          liveTraceFile,
          [
            JSON.stringify({ ts: 1000, sessionId: 'sess-w5-hub-a', turn: 1, surface: 'desktop', action: 'launch_app', launchTarget: 'notepad.exe', processName: 'notepad', ok: true }),
            JSON.stringify({
              ts: 1100,
              sessionId: 'sess-w5-hub-a',
              turn: 1,
              surface: 'desktop',
              action: 'set_value',
              processName: 'notepad',
              windowClass: 'Notepad',
              windowTitle: 'Notes - Notepad',
              controlType: 'Document',
              automationId: 'TextEditor',
              value: 'SECRET_DESKTOP_TEXT_NEVER_LEAK',
              ok: true,
            }),
            JSON.stringify({
              ts: 1200,
              sessionId: 'sess-w5-hub-a',
              turn: 1,
              surface: 'desktop',
              action: 'click',
              processName: 'notepad',
              windowClass: 'Notepad',
              controlType: 'Button',
              automationId: 'SaveBtn',
              textHint: 'Save',
              ok: true,
            }),
          ].join('\n') + '\n',
          'utf8',
        );

        const saveDesk = await sA.runCmd('/wincu save-workflow Notepad Flow');
        assert.equal(saveDesk.result.kind, 'success');
        assert.match(saveDesk.result.text, /桌面工作流草稿|desktop workflow draft/i);
        const deskBlock = parseCmdBlock(saveDesk.result.text);
        assert.equal(deskBlock.cmd, 'save-workflow');
        assert.equal(deskBlock.ok, true);
        assert.equal(deskBlock.kind, 'desktop_workflow_draft');
        assert.equal(deskBlock.surfaceKind, 'desktop');
        assert.deepEqual(deskBlock.surfaces, ['desktop']);
        assert.equal(deskBlock.stepCount, 3);
        assert.equal(deskBlock.riskCount, 3);
        assert.ok(deskBlock.desktopApps.includes('win:notepad'));
        const savedDeskDraft = JSON.parse(await readFile(path.join(draftsDir(process.env), `${deskBlock.draftId}.json`), 'utf8'));
        assert.equal(savedDeskDraft.kind, 'desktop_workflow_draft');
        assert.equal(JSON.stringify(savedDeskDraft).includes('SECRET_DESKTOP_TEXT_NEVER_LEAK'), false);

        // (b) Cross-lane Mixed trace (Browser download -> Desktop Excel launch with artifact -> Desktop click)
        const dlPath = 'C:\\Users\\Alice\\Downloads\\Q4_Report.xlsx';
        await writeFile(
          liveTraceFile,
          [
            JSON.stringify({ ts: 2000, sessionId: 'sess-w5-hub-a', turn: 2, surface: 'browser', action: 'navigate', origin: 'https://erp.example.test', urlTemplate: 'https://erp.example.test/reports', ok: true }),
            JSON.stringify({
              ts: 2100,
              sessionId: 'sess-w5-hub-a',
              turn: 2,
              surface: 'browser',
              action: 'click',
              origin: 'https://erp.example.test',
              urlTemplate: 'https://erp.example.test/reports',
              selector: '#export-xlsx',
              textHint: 'Export Excel',
              downloadVerified: true,
              downloadPath: dlPath,
              artifactDigest: 'sha256-q4-report',
              ok: true,
            }),
            JSON.stringify({
              ts: 2200,
              sessionId: 'sess-w5-hub-a',
              turn: 2,
              surface: 'desktop',
              action: 'launch_app',
              launchTarget: 'EXCEL.EXE',
              processName: 'excel',
              windowClass: 'XLMAIN',
              windowTitle: 'Q4_Report.xlsx - Excel',
              artifactPath: dlPath,
              artifactDigest: 'sha256-q4-report',
              ok: true,
            }),
            JSON.stringify({
              ts: 2300,
              sessionId: 'sess-w5-hub-a',
              turn: 2,
              surface: 'desktop',
              action: 'click',
              processName: 'excel',
              windowClass: 'XLMAIN',
              controlType: 'Button',
              automationId: 'FormatTableBtn',
              textHint: 'Format Table',
              ok: true,
            }),
          ].join('\n') + '\n',
          'utf8',
        );

        const saveMixed = await sA.runCmd('/wincu save-workflow Cross Lane Report');
        assert.equal(saveMixed.result.kind, 'success');
        assert.match(saveMixed.result.text, /跨端混合工作流草稿|cross-lane mixed workflow draft/i);
        const mixedBlock = parseCmdBlock(saveMixed.result.text);
        assert.equal(mixedBlock.ok, true);
        assert.equal(mixedBlock.kind, 'mixed_workflow_draft');
        assert.equal(mixedBlock.surfaceKind, 'mixed');
        assert.deepEqual(mixedBlock.surfaces, ['browser', 'desktop']);
        assert.equal(mixedBlock.stepCount, 4);
        assert.equal(mixedBlock.riskCount, 3);
        assert.equal(mixedBlock.artifactCount, 1);
        const savedMixedDraft = JSON.parse(await readFile(path.join(draftsDir(process.env), `${mixedBlock.draftId}.json`), 'utf8'));
        assert.equal(savedMixedDraft.kind, 'mixed_workflow_draft');
        assert.equal(JSON.stringify(savedMixedDraft).includes('Alice'), false, 'Mixed draft must never leak local user path');

        // (c) Cross-session isolation: Session B CANNOT compile Session A's desktop/mixed trace!
        const saveCrossB = await sB.runCmd('/wincu save-workflow Stolen Mixed');
        assert.equal(saveCrossB.result.kind, 'error');
        const crossBlock = parseCmdBlock(saveCrossB.result.text);
        assert.equal(crossBlock.ok, false);
        assert.equal(crossBlock.error, 'NO_RECORDABLE_STEPS');

        // (d) R2-06: 'default' sessionId MUST ALWAYS be rejected even if trace file contains 'default' lines!
        await writeFile(
          liveTraceFile,
          JSON.stringify({ ts: 3000, sessionId: 'default', turn: 1, surface: 'desktop', action: 'launch_app', launchTarget: 'notepad.exe', processName: 'notepad', ok: true }) + '\n',
          'utf8',
        );
        const saveDefault = await sDef.runCmd('/wincu save-workflow Bad Default');
        assert.equal(saveDefault.result.kind, 'error');
        const defBlock = parseCmdBlock(saveDefault.result.text);
        assert.equal(defBlock.ok, false);
        assert.equal(defBlock.error, 'NO_RECORDABLE_STEPS');

        results.liveSaveWorkflowDesktopAndMixed = true;
      }

      // (2.4 & 2.5 active-mode agent/pre-step, Working Anchor v2, turn-report, and runtime.targetWindowFor
      //  are verified live in PART 3 on a dedicated real DSH host with computerUseEnabled: true, browserEnabled: true)
    } finally {
      await sDef.cleanup();
      await sB.cleanup();
      await sA.cleanup();
      await fork.dispose().catch(() => {});
      await ctx.fiber.dispose().catch(() => {});
    }

    // =========================================================================
    // PART 3: Real DSH Host with computerUseEnabled:true & browserEnabled:true
    //         Testing live agent/pre-step (activeAppHint + Working Anchor v2)
    //         AND live tools/pre-execute (runtime.targetWindowFor + Full Access hardGate)
    // =========================================================================
    {
      const activePluginRoot = path.join(root, 'dsh-plugin-active');
      const activePersistRoot = path.join(root, 'dsh-persist-active');
      await mkdir(activePersistRoot, { recursive: true });
      for (const entry of ['mcp', 'scripts', 'recipes', 'package.json']) {
        await cp(new URL('../' + entry, import.meta.url), path.join(activePluginRoot, entry), {
          recursive: true,
          filter: (src) => !/^FILE_(LOG|INDEX|HISTORY)\./.test(path.basename(String(src))) && !String(src).endsWith('.file-log.lock'),
        });
      }
      // Stub windows-uia.ps1 so MCP bridge starts cleanly with zero real UIA calls
      await writeFile(
        path.join(activePluginRoot, 'scripts/windows-uia.ps1'),
        `param([switch]$Persistent)\n[Console]::WriteLine((@{type='ready';protocol=1;pid=$PID}|ConvertTo-Json -Compress))\nwhile($null -ne ($line=[Console]::ReadLine())){ $r=$line|ConvertFrom-Json; [Console]::WriteLine((@{id=$r.id;ok=$true;action=$r.action}|ConvertTo-Json -Compress)) }\n`,
        'utf8',
      );
      const activePeers = path.join(activePluginRoot, 'node_modules/@deepseek-ai');
      await mkdir(activePeers, { recursive: true });
      for (const pkg of ['schemastery', 'cosmokit', 'dsh-mcp-client']) {
        await symlink(path.dirname(req.resolve('@deepseek-ai/' + pkg + '/package.json')), path.join(activePeers, pkg), 'junction');
      }

      const prevNoTakeover = process.env.WCU_TEST_NO_TAKEOVER;
      process.env.WCU_TEST_NO_TAKEOVER = '1';
      const activeAdapter = await import(pathToFileURL(path.join(activePluginRoot, 'mcp/dsh-plugin.mjs')));
      const ctx2 = new Context();
      if (InvariantRegistry) await ctx2.plugin(InvariantRegistry);
      if (!legacyPersistence) await ctx2.plugin(persistencePlugin, { root: activePersistRoot, compression: 'none' });
      if (PersistedSessionDataService) await ctx2.plugin(PersistedSessionDataService);
      await ctx2.plugin(SessionStore);
      await ctx2.plugin(SystemPrompt);
      await ctx2.plugin(ToolRuntime, NativeToolExecutor ? {} : { mode: 'native' });
      if (NativeToolExecutor) await ctx2.plugin(NativeToolExecutor);
      await ctx2.plugin(SessionProjectionRegistry);
      await ctx2.plugin(CommandRuntime);
      await ctx2.plugin(AgentRegistry);
      const registerAgent2 = await testAgentRegistrar(ctx2, load);
      await ctx2.plugin(WebServer, { host: '127.0.0.1', port: 0 });
      ctx2.on('webserver/authorize', () => ({ kind: 'allow', peer: { signal: new AbortController().signal } }), { global: true });
      if (legacyPersistence) await ctx2.plugin(persistencePlugin.JsonlSessionPersistence, { root: activePersistRoot, compression: 'none' });
      ctx2.provide('profileContext', { home: root, dir: root, name: 'w5-hub-active-test' });
      // Full Access mode: policy=never + danger-full-access
      let probeApproval='never'; ctx2.provide('approval', { effectivePolicy: () => probeApproval });
      ctx2.provide('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: root }) });

      const fork2 = ctx2.plugin(activeAdapter, {
        computerUseEnabled: true,
        browserEnabled: true,
        showChatControls: true,
        taskListMode: 'auto',
        indicatorEnabled: false,
        progressOverlayEnabled: false,
        learningMode: 'explicit',
      });
      await fork2;

      const ws2 = ctx2.get('webServer');
      const dl2 = Date.now() + 10_000;
      while (!ws2.port && Date.now() < dl2) await new Promise((r) => setTimeout(r, 25));

      const sessions2 = ctx2.get('sessions');
      const makeSession2 = async (id, turn = 1) => {
        let sess, handle;
        if (typeof sessions2.create === 'function') {
          sess = await sessions2.create(id);
        } else {
          const sessionData = ctx2.get('sessionData');
          const data = await sessionData.create(id, undefined, {});
          sess = sessions2.prepare(data, { mode: 'create' });
          await data.flush();
          const detach = sessions2.enter(sess);
          sessions2.announce(sess);
          handle = { data, detach };
        }
        const agent = { id, session: sess, phase: { kind: 'running', turn } };
        const scope = createScope(ctx2, agent);
        agent.ctx = scope.ctx;
        const unreg = registerAgent2(agent);
        await unreg;
        return {
          sess,
          agent,
          cleanup: async () => {
            await unreg();
            scope.dispose();
            if (handle) {
              try { handle.detach(); } catch {}
              try { await handle.data.close(); } catch {}
            }
          },
        };
      };

      const sessRecall = await makeSession2('sess-w5-recall', 1);
      const sessPolicyA = await makeSession2('sess-w5-policy-a', 1);
      const sessPolicyB = await makeSession2('sess-w5-policy-b', 1);

      const execTool2 = (agentObj, shortTool, args, responseObj) =>
        ctx2.waterfall(
          'tools/execute',
          {
            name: `mcp__wincu__windows_computer_use_${shortTool}`,
            arguments: args,
            agent: agentObj,
            signal: new AbortController().signal,
          },
          async () => ({
            isError: false,
            content: [{ type: 'text', text: JSON.stringify(responseObj) }],
          }),
        );

      const preExec2 = (agentObj, shortTool, args) =>
        ctx2.waterfall(
          'tools/pre-execute',
          {
            name: `mcp__wincu__windows_computer_use_${shortTool}`,
            arguments: args,
            agent: agentObj,
          },
          async () => ({ kind: 'allow' }),
        );

      const preStep2 = (agentObj, turn, messages = []) =>
        ctx2.waterfall(
          'agent/pre-step',
          { agent: agentObj, turn, messages },
          async () => ({ kind: 'enter', messages: [...messages] }),
        );

      try {
        const pa = await makeSession2('sess-trial-count-a',1);
        const pb = await makeSession2('sess-trial-count-b',1);
        const trigger = {nativeWindowHandle:601,elementId:'uia:6'};
        const probe = (a=pa.agent) => preExec2(a,'invoke',{...trigger});
        const proof=n=>({ok:true,action:'invoke',method:'Invoke', v7:{pendingSafetyChecks:[{code:'BLAST_RADIUS_DELETE_BURST',count:n}]}});
        try {
          probeApproval='ask';
          assert.equal((await probe()).trajectoryApproval, undefined);
          await execTool2(pa.agent,'invoke',{...trigger},proof(3));
          const gate=await probe();
          console.log('GATE1',gate.kind,gate.trajectoryApproval?.count,gate.pendingSafetyChecks?.[0]?.count);
          assert.equal(gate.kind,'ask');
          assert.equal(gate.trajectoryApproval.count,3);
          assert.equal((await probe(pb.agent)).trajectoryApproval,undefined);
          assert.equal((await preExec2(pa.agent,'expect',{nativeWindowHandle:601})).kind,'allow');
          probeApproval='never';
          assert.equal((await probe()).kind,'deny');
          probeApproval='ask';
          await pa.sess.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
          pa.agent.phase.turn=2;
          assert.equal((await probe()).trajectoryApproval,undefined);
          await preStep2(pa.agent,2,[]);
          await execTool2(pa.agent,'invoke',{...trigger},proof(4));
          const next=await probe();assert.equal(next.trajectoryApproval.count,4);
          await preStep2(pa.agent,1,[]);
          assert.equal((await probe()).trajectoryApproval.count,4);
          await pa.sess.append('turn/end', { turn: 2, reason: { kind: 'completed' } });
          assert.equal((await probe()).trajectoryApproval,undefined);
          console.log('VM verified host turn, siblings and deny policy');
        } finally {probeApproval='never';await pa.cleanup();await pb.cleanup()}
        // --- 3.1 Live activeAppHint fine-grained desktop switch + Working Anchor v2 ---
        // Step 1: Browser snapshot on portal.example.test
        await execTool2(sessRecall.agent, 'snapshot', { browserTab: 't1' }, {
          ok: true,
          channel: 'browser',
          tab: { url: 'https://portal.example.test/reports?token=SECRET_Q_999', title: 'Monthly Reports' },
        });
        // Prime recallTracker with initial browser origin
        await preStep2(sessRecall.agent, 1, []);

        // Step 2: Browser click producing verified download artifact art_q4rpt
        await execTool2(sessRecall.agent, 'click', { browserTab: 't1', elementId: 't1:8', value: 'PLAIN_CLICK_VAL' }, {
          ok: true,
          channel: 'browser',
          tab: { url: 'https://portal.example.test/reports', title: 'Monthly Reports' },
          downloads: [{
            artifactId: 'art_q4rpt',
            file: 'verified',
            uiProjection: 'file_verified',
            verifiedPath: 'C:\\Users\\Alice\\Downloads\\Q4_Report.xlsx',
            executableRisk: false,
          }],
        });

        // Step 3: Cross-lane switch to WPS Spreadsheets (wps.exe + WPS 表格 title -> win:wps#et)
        await execTool2(sessRecall.agent, 'activate_window', { nativeWindowHandle: '0x5050' }, {
          ok: true,
          window: { name: 'Q4_Report.xlsx - WPS 表格', processName: 'wps.exe', nativeWindowHandle: '0x5050' },
        });
        const decSwitch = await preStep2(sessRecall.agent, 1, []);
        const recallMsgs = decSwitch.messages.filter((m) => m.source?.form === 'recall');
        assert.equal(recallMsgs.length, 1, 'Switching from browser to desktop WPS Spreadsheets must trigger incremental desktop recall');
        const recallText = recallMsgs[0].content[0].text;
        assert.match(recallText, /WPS Spreadsheets|win:wps#et/i, 'Must recall win:wps#et note');
        assert.equal(recallText.includes('WPS Presentation'), false, 'Fine-grained win:wps#et must NOT cross-match win:wps#wpp');

        // User explicitly declares target desktop app before tainted cross-lane click (CaMeL scope).
        await preStep2(sessRecall.agent, 1, [{
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Click inside wps.exe to inspect the downloaded sheet' }],
        }]);

        // Step 4: Desktop click inside WPS Spreadsheets
        await execTool2(sessRecall.agent, 'click', { nativeWindowHandle: '0x5050', x: 300, y: 200 }, {
          ok: true,
          window: { name: 'Q4_Report.xlsx - WPS 表格', processName: 'wps.exe', nativeWindowHandle: '0x5050' },
        });

        // Step 5: Bridge click opening native OS file dialog -> reaches >= 5 steps -> Working Anchor v2 injected!
        await execTool2(sessRecall.agent, 'click', { browserTab: 't1', elementId: 't1:99' }, {
          ok: true,
          channel: 'browser',
          tab: { url: 'https://portal.example.test/upload', title: 'Upload Page' },
          osDialog: { kind: 'file_open', title: 'Open File', className: '#32770', nativeWindowHandle: '0x6060', processName: 'msedge.exe' },
        });

        const decAnchor = await preStep2(sessRecall.agent, 1, []);
        const anchorMsgs = decAnchor.messages.filter((m) => m.source?.form === 'working-anchor');
        assert.equal(anchorMsgs.length, 1, 'agent/pre-step must inject Working Anchor v2 at >= 5 steps');
        const liveAnchorText = anchorMsgs[0].content[0].text;
        assert.match(liveAnchorText, /steps=5/);
        assert.match(liveAnchorText, /downloads=1/);
        assert.match(liveAnchorText, /origin=https:\/\/portal\.example\.test/);
        assert.match(liveAnchorText, /win="Q4_Report\.xlsx - WPS 表格"/);
        assert.match(liveAnchorText, /file=art_q4rpt:"Q4_Report\.xlsx"/);
        assert.match(liveAnchorText, /osDialog=file_open:"Open File"/);
        for (const forbidden of ['SECRET_Q_999', 'PLAIN_CLICK_VAL', 'Alice', 'Downloads']) {
          assert.equal(liveAnchorText.includes(forbidden), false, `Working Anchor v2 must not leak: ${forbidden}`);
        }
        results.liveActiveAppHintAndWorkingAnchorV2 = true;

        // Verify TURN_REPORT_ROUTE accepts { sessionId, turnId } parity with timeline
        const base2 = `http://127.0.0.1:${ws2.port}`;
        const repRes2 = await fetch(`${base2}${TURN_REPORT_ROUTE}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
          body: JSON.stringify({ sessionId: 'sess-w5-recall', turnId: 1 }),
        });
        assert.equal(repRes2.status, 200);
        const repJson2 = await repRes2.json();
        assert.equal(repJson2.ok, true);
        assert.match(repJson2.html, /Monthly Reports|Q4_Report\.xlsx/);
        results.liveTurnReportLoadTurnData = true;

        // Release desktop ownership from sessRecall before sessPolicyA takes over
        // Let the host assign seq and update its session log before notifying projections.
        await sessRecall.sess.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

        // --- 3.2 Live runtime.targetWindowFor -> installHostPolicy tools/pre-execute under Full Access ---
        // (a) Terminal destructive input (PowerShell)
        await execTool2(sessPolicyA.agent, 'snapshot', { nativeWindowHandle: '0x7001' }, {
          ok: true,
          window: { name: 'Windows PowerShell', processName: 'powershell.exe', nativeWindowHandle: '0x7001' },
        });
        const termDangerous = await preExec2(sessPolicyA.agent, 'type_text', {
          text: 'Remove-Item -Recurse -Force C:\\Users\\Alice\\Work',
        });
        assert.equal(termDangerous.kind, 'ask', 'Destructive terminal input must require confirmation via runtime.targetWindowFor even under Full Access');
        assert.equal(termDangerous.hardGate, true);
        assert.equal(termDangerous.desktopDanger?.reason, 'dangerous_terminal_input');

        const termBenign = await preExec2(sessPolicyA.agent, 'type_text', { text: 'git status' });
        assert.equal(termBenign.kind, 'allow', 'Benign terminal command must remain allowed');

        // Browser call on same session must NOT inherit PowerShell desktop context
        const browserText = await preExec2(sessPolicyA.agent, 'set_value', {
          browserTab: 't1',
          elementId: 't1:5',
          value: 'Remove-Item -Recurse -Force C:\\Users\\Alice\\Work',
        });
        assert.equal(browserText.kind, 'allow', 'Browser set_value must not false-trigger desktop terminal hardGate');

        // Cross-session isolation: Session B (no PowerShell observation) must NOT inherit Session A's targetWindow.
        // With RT-07 fail-closed unknown-window defense, an unanchored destructive shell command reports unknown_desktop_window (never Session A's powershell.exe),
        // and when Session B explicitly targets a benign Notepad window, it is allowed without inheriting Session A's PowerShell context.
        const crossSessUnanchored = await preExec2(sessPolicyB.agent, 'type_text', {
          text: 'Remove-Item -Recurse -Force C:\\Users\\Alice\\Work',
        });
        assert.notEqual(crossSessUnanchored.desktopDanger?.processName, 'powershell.exe', 'Session B must not inherit Session A powershell.exe context');
        assert.equal(crossSessUnanchored.desktopDanger?.unknownTargetWindow, true, 'RT-07 must fail-closed on unanchored destructive terminal command');
        const crossSessType = await preExec2(sessPolicyB.agent, 'type_text', {
          windowTitle: 'notes.txt - Notepad',
          text: 'Remove-Item -Recurse -Force C:\\Users\\Alice\\Work',
        });
        assert.equal(crossSessType.kind, 'allow', 'Session B on Notepad must not inherit Session A PowerShell desktop window context');

        // (b) Explorer double_click on .exe
        await execTool2(sessPolicyA.agent, 'find', { nativeWindowHandle: '0x7002', text: 'payload.exe' }, {
          ok: true,
          window: { name: 'Downloads', processName: 'explorer.exe', nativeWindowHandle: '0x7002' },
          element: { name: 'payload.exe' },
        });
        const explorerExe = await preExec2(sessPolicyA.agent, 'double_click', { x: 180, y: 240 });
        assert.equal(explorerExe.kind, 'ask', 'Explorer double_click on .exe must require confirmation via runtime.targetWindowFor');
        assert.equal(explorerExe.hardGate, true);
        assert.equal(explorerExe.desktopDanger?.reason, 'explorer_executable_launch');

        const explorerPdf = await preExec2(sessPolicyA.agent, 'double_click', { target: { text: 'report.pdf' } });
        assert.equal(explorerPdf.kind, 'allow', 'Explorer double_click on benign explicit .pdf must stay allowed');

        // (c) Dirty-title Alt+F4
        await execTool2(sessPolicyA.agent, 'snapshot', { nativeWindowHandle: '0x7003' }, {
          ok: true,
          window: { name: '*unsaved.txt - Notepad', processName: 'notepad.exe', nativeWindowHandle: '0x7003' },
        });
        const dirtyClose = await preExec2(sessPolicyA.agent, 'keypress', { keys: ['Alt', 'F4'] });
        assert.equal(dirtyClose.kind, 'ask', 'Dirty-title Alt+F4 must require confirmation via runtime.targetWindowFor');
        assert.equal(dirtyClose.hardGate, true);
        assert.equal(dirtyClose.desktopDanger?.reason, 'unsaved_window_close');

        // After saving (clean title), Alt+F4 is allowed
        await execTool2(sessPolicyA.agent, 'snapshot', { nativeWindowHandle: '0x7003' }, {
          ok: true,
          window: { name: 'unsaved.txt - Notepad', processName: 'notepad.exe', nativeWindowHandle: '0x7003' },
        });
        const cleanClose = await preExec2(sessPolicyA.agent, 'keypress', { keys: ['Alt', 'F4'] });
        assert.equal(cleanClose.kind, 'allow', 'Clean-title Alt+F4 must stay allowed');

        results.liveTargetWindowForHostPolicy = true;
      } finally {
        await sessPolicyB.cleanup();
        await sessPolicyA.cleanup();
        await sessRecall.cleanup();
        await fork2.dispose().catch(() => {});
        await ctx2.fiber.dispose().catch(() => {});
        if (prevNoTakeover === undefined) delete process.env.WCU_TEST_NO_TAKEOVER;
        else process.env.WCU_TEST_NO_TAKEOVER = prevNoTakeover;
      }
    }
  }

  // =========================================================================
  // PART 4: Redline invariant check (zero new permanent tool names)
  // =========================================================================
  assert.equal(TOOL_NAMES.length, 26, 'Must strictly preserve 26 permanent MCP tools');
  results.zeroNewToolsContract = true;

  console.log(JSON.stringify({ passed: true, suite: 'v7-w5-dsh-plugin-hub', ...results }));
} finally {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
