// Iteration 3 Wave-3A (Iter3-W10) regression & verification suite:
// 1. [B14 P0] mcp/doctor.mjs: eliminate healthy idle false-positive warnings
//    (EXTENSION_DISABLED, idle EXT_NOT_CONNECTED, idle NO_ACTIVE_TAB) while
//    preserving real fault warn/error assertions & quick troubleshoot summary.
// 2. [B14 P0] overlay-strings.mjs / activity.mjs / takeover.mjs / progress-summary.mjs:
//    missing labels (health, tools, expect, scroll_until, backtrack, bridge_wait_dialog),
//    isBrowserCall(args) classification, stale brief clearing (plan preserved),
//    background-first anti-flash + TakeoverControl fail-closed indicator guard,
//    and zero-CJK invariants.
// 3. [B14 P0] mcp/turn-report.mjs: plain-language zh/en error hints (word-boundary
//    safe), zero raw JSON in <dd>, readable launch_app names (no raw <path> or
//    directory leak), dark/light theme toggle under both color schemes, and
//    hiding (0)-count filter pills by default.
// 4. [B14 P1 + B15] client/src/main.js & scripts/build-client.mjs:
//    presets/density/title-logo removal, openProgress disabled when desktop/overlay off,
//    DoctorPanel detail collapse on idle healthy reports, and compact JSON build-client
//    saving ~71 KB without mutating mcp/client.js on disk.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildQuickTroubleshootSummary,
  runFourLayerDoctor,
} from '../mcp/doctor.mjs';
import {
  OVERLAY_STRINGS,
} from '../mcp/overlay-strings.mjs';
import { actionLabel, installActivity } from '../mcp/activity.mjs';
import { TakeoverControl } from '../mcp/takeover.mjs';
import { summaryInput } from '../mcp/progress-summary.mjs';
import {
  generateOfflineTurnReportHtml,
} from '../mcp/turn-report.mjs';
import { DEFAULT_SETTINGS } from '../mcp/settings.mjs';
import { TOOL_NAMES } from '../mcp/catalog.mjs';
import { buildClient } from '../scripts/build-client.mjs';
import { compareActionRoiBuffers, encodePngFromPixels } from '../mcp/visual-controls.mjs';

const ROOT = new URL('../', import.meta.url);
const readRepo = (rel) => readFile(new URL(rel, ROOT), 'utf8');
const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'])\/\/.*$/gm, '$1');
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-iter3-w10-'));
const results = {};

try {
  // =========================================================================
  // 1. [B14 P0] mcp/doctor.mjs — Idle Healthy Silence vs Real Fault Alerts
  // =========================================================================
  {
    const baseOkProbes = () => ({
      desktopBackend: async () => ({
        bridgeConnected: true,
        registeredToolsCount: 25,
        controlDirWritable: true,
        uiaHealthy: true,
        screenshotHealthy: true,
        desktopTarget: 'quiet',
      }),
      extensionPipe: async () => ({
        enabled: true,
        connected: true,
        listenerState: 'connected',
        secretReadable: true,
        configReadable: true,
      }),
      extensionConnection: async () => ({
        enabled: true,
        installed: true,
        connected: true,
        extensionVersion: '0.2.0',
        expectedVersion: '0.2.0',
        browsers: [{ id: 'chrome', installed: true, connected: true, version: '0.2.0' }],
      }),
      targetProbe: async () => ({
        activeTabs: 1,
        managedBrowserAlive: true,
        desktopTarget: 'quiet',
      }),
    });

    // 1a. privacy_isolated: browserExtension disabled + no active tabs -> all healthy, overall ok
    const privacyProbes = {
      ...baseOkProbes(),
      extensionPipe: async () => ({ enabled: false }),
      extensionConnection: async () => ({ enabled: false, installed: false, connected: false }),
      targetProbe: async () => ({ activeTabs: 0, managedBrowserAlive: true }),
    };
    const privacyReport = await runFourLayerDoctor(privacyProbes, { locale: 'zh' });
    assert.equal(privacyReport.layers[1].status, 'ok', 'Layer 2 EXTENSION_DISABLED must be ok');
    assert.equal(privacyReport.layers[1].code, 'EXTENSION_DISABLED');
    assert.equal(privacyReport.layers[1].healthy, true);
    assert.equal(privacyReport.layers[1].idle, true);
    assert.equal(privacyReport.layers[2].status, 'ok', 'Layer 3 EXTENSION_DISABLED must be ok');
    assert.equal(privacyReport.layers[2].code, 'EXTENSION_DISABLED');
    assert.equal(privacyReport.layers[2].healthy, true);
    assert.equal(privacyReport.layers[2].idle, true);
    assert.equal(privacyReport.layers[3].code, 'NO_ACTIVE_TAB');
    assert.equal(privacyReport.layers[3].healthy, true, 'Idle NO_ACTIVE_TAB must be marked healthy');
    assert.equal(privacyReport.layers[3].idle, true);
    assert.equal(privacyReport.overall, 'ok', 'privacy_isolated idle state must be overall ok');
    assert.deepEqual(privacyReport.summaryCounts, { ok: 4, warn: 0, error: 0 });
    const privacySummary = buildQuickTroubleshootSummary(privacyReport, { locale: 'zh' });
    assert.match(privacySummary, /关键错误码：无/);
    assert.ok(!/\[WARN\]|\[ERROR\]/.test(privacySummary), 'Idle privacy_isolated summary must have no WARN/ERROR tags');

    // 1b. Real fault: personal browser extension enabled & installed, but NOT connected -> MUST warn (never hide as healthy!)
    const disconnectedOfficeProbes = {
      ...baseOkProbes(),
      extensionPipe: async () => ({
        enabled: true,
        connected: false,
        listenerState: 'listening',
        secretReadable: true,
        configReadable: true,
      }),
      extensionConnection: async () => ({
        enabled: true,
        installed: true,
        connected: false,
        extensionVersion: '0.2.0',
        expectedVersion: '0.2.0',
        browsers: [{ id: 'chrome', installed: true, connected: false, version: '0.2.0' }],
      }),
      targetProbe: async () => ({ activeTabs: 0, managedBrowserAlive: true }),
    };
    const disconnectedOfficeReport = await runFourLayerDoctor(disconnectedOfficeProbes, { locale: 'zh' });
    assert.equal(disconnectedOfficeReport.layers[2].code, 'EXT_NOT_CONNECTED');
    assert.equal(disconnectedOfficeReport.layers[2].status, 'warn');
    assert.equal(disconnectedOfficeReport.layers[2].healthy, false, 'Enabled personal extension disconnected MUST remain unhealthy');
    assert.equal(disconnectedOfficeReport.layers[2].idle, false);
    assert.equal(disconnectedOfficeReport.overall, 'warn', 'Disconnected enabled extension must NOT collapse to overall ok');
    assert.ok(disconnectedOfficeReport.summaryCounts.warn >= 1);
    const discSummaryZh = buildQuickTroubleshootSummary(disconnectedOfficeReport, { locale: 'zh' });
    assert.match(discSummaryZh, /EXT_NOT_CONNECTED/);
    assert.match(discSummaryZh, /\[WARN\]/);

    // 1b-2. Healthy idle cases: (i) connected extension with 0 tabs, (ii) explicit idleStandby: true without faults, (iii) browserEnabled: false
    const connectedZeroTabReport = await runFourLayerDoctor(
      {
        ...baseOkProbes(),
        targetProbe: async () => ({ activeTabs: 0, managedBrowserAlive: true }),
      },
      { locale: 'zh' },
    );
    assert.equal(connectedZeroTabReport.layers[2].status, 'ok');
    assert.equal(connectedZeroTabReport.layers[3].code, 'NO_ACTIVE_TAB');
    assert.equal(connectedZeroTabReport.layers[3].healthy, true, 'NO_ACTIVE_TAB with healthy browser channel must be healthy idle');
    assert.equal(connectedZeroTabReport.layers[3].idle, true);
    assert.equal(connectedZeroTabReport.overall, 'ok');
    assert.deepEqual(connectedZeroTabReport.summaryCounts, { ok: 4, warn: 0, error: 0 });

    const idleStandbyProbes = {
      ...disconnectedOfficeProbes,
      extensionConnection: async () => ({
        enabled: true,
        installed: true,
        connected: false,
        idleStandby: true,
      }),
    };
    const idleStandbyReport = await runFourLayerDoctor(idleStandbyProbes, { locale: 'zh' });
    assert.equal(idleStandbyReport.layers[2].code, 'EXT_NOT_CONNECTED');
    assert.equal(idleStandbyReport.layers[2].healthy, true, 'Explicit idleStandby: true without faults may stay healthy idle');
    assert.equal(idleStandbyReport.layers[2].idle, true);
    assert.equal(idleStandbyReport.layers[3].code, 'NO_ACTIVE_TAB');
    assert.equal(idleStandbyReport.layers[3].healthy, true);
    assert.equal(idleStandbyReport.overall, 'ok');
    assert.deepEqual(idleStandbyReport.summaryCounts, { ok: 4, warn: 0, error: 0 });
    const idleSummaryEn = buildQuickTroubleshootSummary(idleStandbyReport, { locale: 'en' });
    assert.match(idleSummaryEn, /Key Codes: NONE/);
    assert.ok(!/\[WARN\]|\[ERROR\]/.test(idleSummaryEn));

    const browserDisabledExtReport = await runFourLayerDoctor(
      {
        ...disconnectedOfficeProbes,
        extensionConnection: async () => ({
          enabled: true,
          browserEnabled: false,
          connected: false,
        }),
      },
      { locale: 'en' },
    );
    assert.equal(browserDisabledExtReport.layers[2].code, 'EXT_NOT_CONNECTED');
    assert.equal(browserDisabledExtReport.layers[2].healthy, true, 'browserEnabled: false allows idle standby');
    assert.equal(browserDisabledExtReport.overall, 'ok');

    // 1c. Real fault: EXT_NOT_CONNECTED even with idleStandby: true when browser task/tab is active -> warn & unhealthy
    const activeDiscProbes = {
      ...idleStandbyProbes,
      targetProbe: async () => ({ activeTabs: 1, managedBrowserAlive: true }),
    };
    const activeDiscReport = await runFourLayerDoctor(activeDiscProbes, { locale: 'zh' });
    assert.equal(activeDiscReport.layers[2].code, 'EXT_NOT_CONNECTED');
    assert.equal(activeDiscReport.layers[2].status, 'warn');
    assert.equal(activeDiscReport.layers[2].healthy, false);
    assert.equal(activeDiscReport.layers[2].idle, false);
    assert.equal(activeDiscReport.overall, 'warn');
    assert.equal(activeDiscReport.summaryCounts.warn, 1);

    // 1d. Real fault: unexpected disconnect flag even with idleStandby: true & 0 tabs -> warn & unhealthy
    const unexpectedDiscReport = await runFourLayerDoctor(
      {
        ...idleStandbyProbes,
        extensionConnection: async () => ({
          enabled: true,
          installed: true,
          connected: false,
          idleStandby: true,
          disconnectedUnexpectedly: true,
        }),
      },
      { locale: 'en' },
    );
    assert.equal(unexpectedDiscReport.layers[2].healthy, false);
    assert.equal(unexpectedDiscReport.overall, 'warn');

    // 1e. Real fault: Layer 2 pipe handshake warning + EXT_NOT_CONNECTED (even with idleStandby) -> warn & unhealthy
    const pipeWarnReport = await runFourLayerDoctor(
      {
        ...idleStandbyProbes,
        extensionPipe: async () => ({
          enabled: true,
          connected: false,
          listener: { state: 'listening' },
          secretReadable: true,
          configReadable: true,
          lastHandshakeError: { reason: 'token_mismatch' },
        }),
      },
      { locale: 'zh' },
    );
    assert.equal(pipeWarnReport.layers[1].code, 'PIPE_HANDSHAKE_WARN');
    assert.equal(pipeWarnReport.layers[2].healthy, false, 'EXT_NOT_CONNECTED must NOT be marked idle when pipe has an issue');
    assert.equal(pipeWarnReport.overall, 'warn');

    // 1f. Real faults & setup warnings: PIPE_ACCESS_DENIED (error), EXT_NOT_INSTALLED (warn), MANAGED_BROWSER_STALE (error), active NO_ACTIVE_TAB (warn)
    const pipeAclReport = await runFourLayerDoctor(
      {
        ...baseOkProbes(),
        extensionPipe: async () => ({ enabled: true, hostStatus: { win32Error: 5 } }),
      },
      { locale: 'zh' },
    );
    assert.equal(pipeAclReport.layers[1].status, 'error');
    assert.equal(pipeAclReport.layers[1].code, 'PIPE_ACCESS_DENIED');
    assert.equal(pipeAclReport.overall, 'error');

    const extMissingReport = await runFourLayerDoctor(
      {
        ...baseOkProbes(),
        extensionConnection: async () => ({ enabled: true, extensionInstalled: false, connected: false }),
      },
      { locale: 'zh' },
    );
    assert.equal(extMissingReport.layers[2].status, 'warn');
    assert.equal(extMissingReport.layers[2].healthy, false);
    assert.equal(extMissingReport.layers[2].code, 'EXT_NOT_INSTALLED');
    assert.equal(extMissingReport.overall, 'warn');

    const staleBrowserReport = await runFourLayerDoctor(
      {
        ...baseOkProbes(),
        targetProbe: async () => ({ activeTabs: 0, managedBrowserStale: true }),
      },
      { locale: 'zh' },
    );
    assert.equal(staleBrowserReport.layers[3].status, 'error');
    assert.equal(staleBrowserReport.layers[3].code, 'MANAGED_BROWSER_STALE');
    assert.equal(staleBrowserReport.overall, 'error');

    const activeNoTabReport = await runFourLayerDoctor(
      {
        ...baseOkProbes(),
        targetProbe: async () => ({ activeTabs: 0, browserTaskActive: true, managedBrowserAlive: true }),
      },
      { locale: 'zh' },
    );
    assert.equal(activeNoTabReport.layers[3].code, 'NO_ACTIVE_TAB');
    assert.equal(activeNoTabReport.layers[3].healthy, false);
    assert.equal(activeNoTabReport.overall, 'warn');

    // 1g. status === 'error' MUST always override healthy === true in buildQuickTroubleshootSummary
    const errorHealthyConflictSummary = buildQuickTroubleshootSummary(
      {
        overall: 'error',
        layers: [
          { index: 1, id: 'desktop_backend', status: 'ok', code: 'OK', summary: 'Healthy', facts: {} },
          {
            index: 2,
            id: 'extension_pipe',
            status: 'error',
            healthy: true,
            code: 'PIPE_ACCESS_DENIED',
            summary: 'Pipe access denied',
            fix: { action: 'repair_native_host', labelKey: 'doctorFixNativeHost' },
            facts: {},
          },
          { index: 3, id: 'extension_connection', status: 'ok', code: 'OK', summary: 'Healthy', facts: {} },
          { index: 4, id: 'target_probe', status: 'ok', code: 'OK', summary: 'Healthy', facts: {} },
        ],
      },
      { locale: 'en' },
    );
    assert.match(errorHealthyConflictSummary, /\[ERR\] PIPE_ACCESS_DENIED/);
    assert.match(errorHealthyConflictSummary, /Key Codes: PIPE_ACCESS_DENIED/, 'status=error must override healthy=true in Key Codes');
    assert.match(errorHealthyConflictSummary, /Suggested Actions:.*repair_native_host/, 'status=error must override healthy=true in Suggested Actions');

    results.doctorIdleAndRealFaults = {
      passed: true,
      privacyOverall: privacyReport.overall,
      disconnectedOfficeOverall: disconnectedOfficeReport.overall,
      idleStandbyOverall: idleStandbyReport.overall,
      errorPrecedenceVerified: true,
      realFaultChecks: 9,
    };
  }

  // =========================================================================
  // 2. [B14 P0] Overlay Strings, Activity (isBrowserCall, brief, anti-flash),
  //    Takeover fail-closed, Progress Summary
  // =========================================================================
  {
    // 2a. Zero-CJK guard in activity.mjs, takeover.mjs, progress-summary.mjs
    for (const rel of ['mcp/activity.mjs', 'mcp/takeover.mjs', 'mcp/progress-summary.mjs']) {
      const src = await readRepo(rel);
      assert.equal(
        /[\u4e00-\u9fff]/.test(stripComments(src)),
        false,
        `${rel} must contain zero CJK characters outside comments`,
      );
    }

    // 2b. overlay-strings.mjs: health, tools, expect, scroll_until, backtrack, bridge_wait_dialog
    const requiredAdded = ['health', 'tools', 'expect', 'scroll_until', 'backtrack', 'bridge_wait_dialog'];
    const expectedTupleLen = { health: 1, tools: 1, expect: 2, scroll_until: 2, backtrack: 1, bridge_wait_dialog: 1 };
    for (const key of requiredAdded) {
      for (const locale of ['zh', 'en', 'ru']) {
        const entry = OVERLAY_STRINGS[locale].labels[key];
        assert.ok(Array.isArray(entry), `${locale}.labels.${key} must be an array`);
        assert.equal(entry.length, expectedTupleLen[key], `${locale}.labels.${key} length mismatch`);
        for (const part of entry) assert.ok(typeof part === 'string' && part.trim().length > 0);
      }
    }

    // Verify actionLabel + isBrowserCall(args) classification
    assert.equal(actionLabel('windows_computer_use_health', {}, 'zh'), OVERLAY_STRINGS.zh.labels.health[0]);
    assert.equal(actionLabel('windows_computer_use_tools', {}, 'en'), OVERLAY_STRINGS.en.labels.tools[0]);
    assert.equal(
      actionLabel('windows_computer_use_click', { elementId: 't1:5' }, 'zh'),
      OVERLAY_STRINGS.zh.labels.click[0],
      'elementId t1:5 without browserTab must map to browser-page label',
    );
    assert.equal(
      actionLabel('windows_computer_use_click', { browserTab: 'desktop', x: 10, y: 20 }, 'zh'),
      OVERLAY_STRINGS.zh.labels.click[1],
      'browserTab="desktop" must map to desktop-window label',
    );
    assert.ok(
      actionLabel('windows_computer_use_batch', { steps: [{ action: 'expect', arguments: { browserTab: 't1' } }] }, 'zh').includes(OVERLAY_STRINGS.zh.labels.expect[0]),
    );
    assert.ok(
      actionLabel('windows_computer_use_batch', { steps: [{ action: 'expect', target: { window: 'Notepad' } }] }, 'zh').includes(OVERLAY_STRINGS.zh.labels.expect[1]),
    );
    assert.ok(
      actionLabel('windows_computer_use_batch', { steps: [{ action: 'scroll_until', containerElementId: 't2:8' }] }, 'en').includes(OVERLAY_STRINGS.en.labels.scroll_until[0]),
    );
    assert.ok(
      actionLabel('windows_computer_use_batch', { steps: [{ action: 'scroll_until', direction: 'down' }] }, 'en').includes(OVERLAY_STRINGS.en.labels.scroll_until[1]),
    );
    assert.ok(
      actionLabel('windows_computer_use_batch', { steps: [{ action: 'backtrack' }] }, 'zh').includes(OVERLAY_STRINGS.zh.labels.backtrack[0]),
    );
    assert.ok(
      actionLabel('windows_computer_use_batch', { steps: [{ action: 'bridge_wait_dialog' }] }, 'en').includes(OVERLAY_STRINGS.en.labels.bridge_wait_dialog[0]),
    );

    // 2c. activity.mjs: isBrowserCall + stale brief clearing + background-first anti-flash
    const actFile = path.join(tmpRoot, 'activity-w10.json');
    const handlers = {};
    const disposers = [];
    let currentSettings = { ...DEFAULT_SETTINGS, desktopTarget: 'background', progressOverlayEnabled: true };
    installActivity(
      {
        on: (name, fn) => { handlers[name] = fn; },
        effect: (fn) => disposers.push(fn()),
        logger: { error: (e) => { throw e; } },
      },
      actFile,
      { getSettings: () => currentSettings, getLocale: () => 'zh' },
    );
    const session = { id: 'sess-w10' };
    const agent = { session, phase: { kind: 'running', turn: 1 } };
    const readAct = async () => JSON.parse(await readFile(actFile, 'utf8'));

    try {
      // Background-first tools with elementId (or quiet auto type_text / explicit background desktop) keep indicator=false
      for (const [toolName, args] of [
        ['mcp__wincu__windows_computer_use_scroll', { elementId: 'e12', delta: -3 }],
        ['mcp__wincu__windows_computer_use_scroll', { x: 100, y: 100, delta: -3, desktop: 'background' }],
        ['mcp__wincu__windows_computer_use_type_text', { text: 'hello' }],
        ['mcp__wincu__windows_computer_use_invoke', { elementId: 'e12' }],
        ['mcp__wincu__windows_computer_use_set_value', { elementId: 'e12', value: 'abc' }],
        ['mcp__wincu__windows_computer_use_click', { x: 10, y: 10, desktop: 'background' }],
        ['mcp__wincu__windows_computer_use_click', { elementId: 't1:5' }],
      ]) {
        await handlers['tools/execute'](
          { name: toolName, arguments: args, agent, signal: new AbortController().signal },
          async () => ({ ok: true }),
        );
        const snap = await readAct();
        assert.equal(snap.indicator, false, `${toolName} (${JSON.stringify(args)}) must keep indicator=false`);
      }

      // Real foreground coordinate scroll / elementId-less BACKGROUND_FIRST calls MUST arm foreground indicator=true
      for (const [toolName, args] of [
        ['mcp__wincu__windows_computer_use_scroll', { x: 500, y: 300, deltaY: -3 }],
        ['mcp__wincu__windows_computer_use_invoke', {}],
        ['mcp__wincu__windows_computer_use_set_value', { value: 'abc' }],
        ['mcp__wincu__windows_computer_use_set_value', { elementId: 'e12', value: 'abc', commit: 'enter' }],
        ['mcp__wincu__windows_computer_use_type_text', { text: 'hello', method: 'clipboard' }],
      ]) {
        // Reset desktop flag via browser lane first so each foreground call proves it flips indicator false -> true
        await handlers['tools/execute'](
          { name: 'mcp__wincu__windows_computer_use_click', arguments: { elementId: 't1:5' }, agent, signal: new AbortController().signal },
          async () => ({ ok: true }),
        );
        assert.equal((await readAct()).indicator, false);
        await handlers['tools/execute'](
          { name: toolName, arguments: args, agent, signal: new AbortController().signal },
          async () => ({ ok: true }),
        );
        const snap = await readAct();
        assert.equal(snap.indicator, true, `Foreground ${toolName} (${JSON.stringify(args)}) must arm indicator=true`);
      }
      // Reset to browser lane before hyperv check
      await handlers['tools/execute'](
        { name: 'mcp__wincu__windows_computer_use_click', arguments: { elementId: 't1:5' }, agent, signal: new AbortController().signal },
        async () => ({ ok: true }),
      );
      assert.equal((await readAct()).indicator, false);

      // desktopTarget='hyperv' keeps coordinate clicks quiet too
      currentSettings = { ...currentSettings, desktopTarget: 'hyperv' };
      await handlers['tools/execute'](
        { name: 'mcp__wincu__windows_computer_use_click', arguments: { x: 40, y: 40 }, agent, signal: new AbortController().signal },
        async () => ({ ok: true }),
      );
      assert.equal((await readAct()).indicator, false, 'hyperv desktopTarget must never flash host indicator');

      // Foreground coordinate click on background desktopTarget DOES turn on indicator...
      currentSettings = { ...currentSettings, desktopTarget: 'background' };
      await handlers['tools/execute'](
        { name: 'mcp__wincu__windows_computer_use_click', arguments: { x: 50, y: 60 }, agent, signal: new AbortController().signal },
        async () => ({ ok: true }),
      );
      const afterFg = await readAct();
      assert.equal(afterFg.indicator, true, 'Foreground coordinate click must arm indicator');
      assert.ok(afterFg.progress.brief.length > 0, 'Immediate post-action brief is present at t=0');

      // ...and switching back to browser lane immediately clears indicator (anti-flash)
      let duringBrowserSnap = null;
      await handlers['tools/execute'](
        { name: 'mcp__wincu__windows_computer_use_click', arguments: { elementId: 't1:9' }, agent, signal: new AbortController().signal },
        async () => {
          duringBrowserSnap = await readAct();
          return { ok: true };
        },
      );
      const afterBrowserSwitch = await readAct();
      assert.equal(duringBrowserSnap.indicator, false, 'In-flight browser elementId click must clear indicator=false immediately');
      assert.equal(duringBrowserSnap.progress.tool, 'click');
      assert.equal(duringBrowserSnap.progress.action, OVERLAY_STRINGS.zh.labels.click[0]);
      assert.equal(afterBrowserSwitch.indicator, false, 'Switching from desktop click to browser elementId must reset indicator=false');
      assert.equal(afterBrowserSwitch.progress.steps.at(-1).actions.at(-1).label, OVERLAY_STRINGS.zh.labels.click[0]);

      // Non-plan action brief clears on assistant thinking/reply stream
      handlers['session/event'](session, {
        type: 'assistant/chunk',
        data: { turn: 1, chunk: { type: 'reasoning-delta', text: 'Checking next step.' } },
      });
      // Give publish flush a tick (status transition triggers publish immediately)
      const afterThinking = await readAct();
      assert.equal(afterThinking.progress.brief, '', 'Stale non-plan action brief must clear when thinking starts');

      // Non-plan action brief also clears on error action completion
      await handlers['tools/execute'](
        { name: 'mcp__wincu__windows_computer_use_click', arguments: { elementId: 't1:10' }, agent, signal: new AbortController().signal },
        async () => ({ isError: true, content: [{ type: 'text', text: 'Error: BROWSER_TIMEOUT' }] }),
      );
      assert.equal((await readAct()).progress.brief, '', 'Action brief must clear after failed action');

      // Non-plan action brief clears on step/start transition
      await handlers['tools/execute'](
        { name: 'mcp__wincu__windows_computer_use_click', arguments: { x: 12, y: 14 }, agent, signal: new AbortController().signal },
        async () => ({ ok: true }),
      );
      assert.ok((await readAct()).progress.brief.length > 0);
      handlers['session/event'](session, { type: 'step/start', data: { turn: 1, step: 2 } });
      assert.equal((await readAct()).progress.brief, '', 'Stale non-plan action brief must clear on step/start');

      // Active plan task brief MUST persist across thinking & waiting
      await handlers['tools/execute'](
        { name: 'mcp__wincu__windows_computer_use_batch', arguments: { plan: ['Export monthly report', 'Verify totals', 'Archive'], task: 1, steps: [{ action: 'wait', ms: 1 }] }, agent, signal: new AbortController().signal },
        async () => ({ ok: true }),
      );
      assert.equal((await readAct()).progress.brief, 'Export monthly report');
      handlers['session/event'](session, {
        type: 'assistant/chunk',
        data: { turn: 1, chunk: { type: 'reasoning-delta', text: 'Planning next step.' } },
      });
      assert.equal((await readAct()).progress.brief, 'Export monthly report', 'Active plan task brief must survive thinking');

      // turn/end clears brief cleanly (including plan brief)
      handlers['session/event'](session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
      assert.equal((await readAct()).progress.brief, '', 'turn/end must clear brief');
    } finally {
      for (const dispose of disposers) dispose?.();
    }

    // 2d. TakeoverControl.syncInner() fail-closed guard (zero native spawn / zero GUI)
    const tcActivityFile = path.join(tmpRoot, 'tc-activity.json');
    const tcConfigFile = path.join(tmpRoot, 'tc-settings.json');
    const tcStateFile = path.join(tmpRoot, 'tc-state.json');
    await writeFile(tcConfigFile, JSON.stringify({ ...DEFAULT_SETTINGS, desktopTarget: 'background' }));
    const tc = new TakeoverControl({
      activityFile: tcActivityFile,
      configFile: tcConfigFile,
      stateFile: tcStateFile,
      handoffFile: null,
      testMode: true,
    });
    const sentCommands = [];
    // Stub command() so syncInner() exercises real indicator gating without spawning any host helper
    tc.command = async (cmd, payload) => {
      sentCommands.push({ cmd, payload });
      return { ok: true };
    };
    const baseLease = { active: true, sessionId: 's1', turn: 1, expiresAt: Date.now() + 60000 };

    // Case 1: missing indicator field (legacy/malformed payload) -> fail-closed (false)
    await writeFile(tcActivityFile, JSON.stringify({ ...baseLease }));
    await tc.syncInner();
    assert.equal(tc.seriesIndicator, false, 'Missing indicator field must fail closed to false');

    // Case 2: backgroundOnly: true even if indicator: true -> fail-closed (false)
    await writeFile(tcActivityFile, JSON.stringify({ ...baseLease, indicator: true, backgroundOnly: true }));
    await tc.syncInner();
    assert.equal(tc.seriesIndicator, false, 'backgroundOnly=true must suppress indicator');

    // Case 3: quiet-only in-flight action (active > 0, shown === 0, !seriesIndicator) -> fail-closed (false)
    tc.active = 1;
    tc.shown = 0;
    tc.seriesIndicator = false;
    await writeFile(tcActivityFile, JSON.stringify({ ...baseLease, indicator: true }));
    await tc.syncInner();
    assert.equal(tc.seriesIndicator, false, 'Quiet-only in-flight action must not flash foreground indicator');
    tc.active = 0;

    // Case 4: hyperv desktopTarget -> fail-closed (false)
    tc.config = { ...DEFAULT_SETTINGS, desktopTarget: 'hyperv' };
    await writeFile(tcActivityFile, JSON.stringify({ ...baseLease, indicator: true }));
    await tc.syncInner();
    assert.equal(tc.seriesIndicator, false, 'hyperv desktopTarget must suppress host indicator');

    // Case 5: explicit foreground indicator: true on background desktopTarget -> allowed (true)
    tc.config = { ...DEFAULT_SETTINGS, desktopTarget: 'background' };
    await writeFile(tcActivityFile, JSON.stringify({ ...baseLease, indicator: true }));
    await tc.syncInner();
    assert.equal(tc.seriesIndicator, true, 'Explicit indicator=true with foreground eligibility must arm seriesIndicator');
    assert.equal(sentCommands.length, 0, 'Mocked syncInner without active helper must not spawn helper');

    // Case 6: Concurrent quiet call (wait_for/screenshot) + foreground click begin({ quiet: false })
    // MUST NOT suffer quietOnlyInFlight race suppressing seriesIndicator to false!
    tc.seriesIndicator = false;
    tc.active = 0;
    tc.shown = 0;
    tc.pendingForegroundCount = 0;
    await writeFile(tcActivityFile, JSON.stringify({ ...baseLease, indicator: false }));
    await tc.begin({ quiet: true });
    assert.equal(tc.active, 1);
    assert.equal(tc.shown, 0);
    assert.equal(tc.seriesIndicator, false);
    // Now foreground click arrives while quiet call is still active
    await writeFile(tcActivityFile, JSON.stringify({ ...baseLease, indicator: true }));
    await tc.begin({ quiet: false });
    assert.equal(tc.seriesIndicator, true, 'Concurrent begin({ quiet: false }) alongside active quiet call must arm seriesIndicator=true');
    assert.equal(tc.shown, 1);
    assert.equal(tc.active, 2);
    assert.equal(tc.pendingForegroundCount, 0, 'pendingForegroundCount must settle cleanly to 0 after begin');
    await tc.end({ quiet: false });
    await tc.end({ quiet: true });
    assert.equal(tc.active, 0);
    assert.equal(tc.shown, 0);
    // Failure path: if begin({ quiet: false }) throws on a blocked series, pendingForegroundCount must not leak
    tc.blockedSeries.set(tc.seriesKey, 'COMPUTER_USE_PAUSED: test');
    await assert.rejects(() => tc.begin({ quiet: false }), /COMPUTER_USE_PAUSED/);
    assert.equal(tc.pendingForegroundCount, 0, 'Failed foreground begin must not leak pendingForegroundCount');
    tc.blockedSeries.delete(tc.seriesKey);

    // 2e. progress-summary.mjs uses progress.action fallback
    const psText = summaryInput({ step: 3, status: 'acting', tool: '', action: '滚动页面查找', steps: [] });
    assert.match(psText, /滚动页面查找/, 'summaryInput must include progress.action when tool is empty');

    results.overlayActivityTakeover = {
      passed: true,
      addedLabelsVerified: requiredAdded.length,
      failClosedCases: 6,
      concurrentForegroundIndicatorVerified: true,
      zeroCjkVerified: true,
    };
  }

  // =========================================================================
  // 3. [B14 P0] mcp/turn-report.mjs — Error Hints, Zero Raw JSON, App Names,
  //    Light/Dark Toggle, Hide (0) Filter Pills
  // =========================================================================
  {
    const sampleErrorCodes = [
      'INVALID_ARGUMENTS',
      'BATCH_TARGET_UNAVAILABLE',
      'E_FAIL',
      '0x80004005',
      'BROWSER_TIMEOUT',
      'WCU_VISUAL_STALE',
      'BROWSER_DIALOG_OPEN',
      'BROWSER_ELEMENT_STALE',
      'CLIPBOARD_LEASE_LOST',
      'BROWSER_TAB_CLOSED',
      'BROWSER_ORIGIN_BLOCKED',
      'DESKTOP_WINDOW_MISSING',
    ];
    const errorSteps = sampleErrorCodes.map((code, idx) => ({
      index: idx + 1,
      tool: 'windows_computer_use_click',
      ok: false,
      status: 'error',
      errorCode: code === '0x80004005' ? undefined : code,
      error: code === '0x80004005' ? 'COM failure HRESULT 0x80004005' : `Error: ${code}`,
      durationMs: 120,
    }));
    // Negative test: SAVE_FAILED must NOT falsely trigger E_FAIL hint
    errorSteps.push({
      index: errorSteps.length + 1,
      tool: 'windows_computer_use_click',
      ok: false,
      status: 'error',
      errorCode: 'SAVE_FAILED',
      error: 'Error: SAVE_FAILED',
      durationMs: 80,
    });
    // Raw JSON & structured object fields test
    errorSteps.push(
      {
        index: errorSteps.length + 1,
        tool: 'windows_computer_use_batch',
        ok: false,
        status: 'error',
        error: 'Error: {"code":"BROWSER_TIMEOUT","step":3,"detail":"locator timed out"}',
        changesSummary: '{"updated":true,"count":4,"mode":"fast"}',
        durationMs: 250,
      },
      {
        index: errorSteps.length + 2,
        tool: 'windows_computer_use_click',
        ok: false,
        v7: {
          status: 'unconfirmed',
          reason: 'transition_mismatch',
          transitionDiff: {
            kind: 'state_mismatch',
            expected: 'ready',
            observed: { phase: 'loading', retries: 2 },
            changedKeys: ['phase'],
          },
        },
        durationMs: 180,
      },
    );
    // launch_app readable app name tests (Notepad, Calculator, custom exe with user path)
    // plus non-executable confidential document redaction protection!
    errorSteps.push(
      {
        index: errorSteps.length + 1,
        tool: 'windows_computer_use_launch_app',
        ok: true,
        status: 'ok',
        args: { path: 'C:\\Windows\\System32\\notepad.exe' },
        durationMs: 90,
      },
      {
        index: errorSteps.length + 2,
        tool: 'windows_computer_use_launch_app',
        ok: true,
        status: 'ok',
        args: { path: 'C:\\Windows\\System32\\calc.exe' },
        durationMs: 95,
      },
      {
        index: errorSteps.length + 3,
        tool: 'windows_computer_use_launch_app',
        ok: true,
        status: 'ok',
        args: { path: 'C:\\Users\\Alice\\CustomApps\\InvoiceHelper.exe' },
        durationMs: 100,
      },
      {
        index: errorSteps.length + 4,
        tool: 'windows_computer_use_launch_app',
        ok: true,
        status: 'ok',
        args: { target: 'C:\\Users\\alice\\Desktop\\Confidential_Salary_2026.pdf' },
        durationMs: 105,
      },
      {
        index: errorSteps.length + 5,
        tool: 'windows_computer_use_launch_app',
        ok: true,
        status: 'ok',
        args: { target: 'C:\\Users\\alice\\Desktop\\Confidential_Salary_2026.pdf' },
        processName: 'msedge.exe',
        durationMs: 106,
      },
      {
        index: errorSteps.length + 6,
        tool: 'windows_computer_use_launch_app',
        ok: true,
        status: 'ok',
        args: { target: 'C:\\Users\\alice\\Desktop\\notepad.pdf' },
        durationMs: 107,
      },
      {
        index: errorSteps.length + 7,
        tool: 'windows_computer_use_launch_app',
        ok: true,
        status: 'ok',
        args: { target: '<path>' },
        processName: 'msedge.exe',
        durationMs: 108,
      },
    );

    const zhHtml = generateOfflineTurnReportHtml({
      sessionId: 'sess-report-zh',
      turn: 7,
      generatedAt: '2026-12-14T10:00:00Z',
      steps: errorSteps,
    }, { locale: 'zh' });
    const enHtml = generateOfflineTurnReportHtml({
      sessionId: 'sess-report-en',
      turn: 7,
      generatedAt: '2026-12-14T10:00:00Z',
      steps: errorSteps,
    }, { locale: 'en' });

    // 3a. Verify plain-language zh & en error hints rendered
    for (const expectedZh of [
      '调用参数不符合工具要求',
      '批处理步骤的目标控件已失效',
      'Windows 界面自动化底层接口调用失败（COM E_FAIL）',
      '浏览器页面或命令响应超时',
      '点击前发现目标区域画面已变化',
      '网页弹出了浏览器提示框',
      '页面元素已重新渲染或被移除',
      '粘贴输入期间剪贴板被其他程序抢占',
    ]) {
      assert.ok(zhHtml.includes(expectedZh), `Missing zh error hint: ${expectedZh}`);
    }
    for (const expectedEn of [
      'Tool arguments were invalid or mutually exclusive',
      'Batch target control became unavailable or closed',
      'Windows UI Automation COM call failed (E_FAIL)',
      'Browser page or command timed out',
      'Target visual region changed before click',
      'A browser JavaScript dialog (alert/confirm/prompt) is open',
      'Page element detached or re-rendered',
      'Clipboard ownership changed during paste',
    ]) {
      assert.ok(enHtml.includes(expectedEn), `Missing en error hint: ${expectedEn}`);
    }

    // Word-boundary check: SAVE_FAILED step block must NOT receive E_FAIL hint
    const saveFailedIdx = zhHtml.indexOf('SAVE_FAILED');
    assert.ok(saveFailedIdx > 0, 'SAVE_FAILED step must appear in report');
    const saveFailedBlock = zhHtml.slice(
      Math.max(0, saveFailedIdx - 200),
      saveFailedIdx + 400,
    );
    assert.ok(
      !saveFailedBlock.includes('Windows 界面自动化底层接口调用失败（COM E_FAIL）'),
      'SAVE_FAILED must NOT falsely match E_FAIL error hint',
    );

    // 3b. Zero raw JSON inside any <dd>...</dd>
    for (const [lang, html] of [['zh', zhHtml], ['en', enHtml]]) {
      const ddMatches = [...html.matchAll(/<dd[^>]*>([\s\S]*?)<\/dd>/g)].map((m) => m[1]);
      assert.ok(ddMatches.length > 0, `${lang} report must have <dd> elements`);
      for (const dd of ddMatches) {
        const decoded = dd.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
        assert.ok(
          !/\{"[^"]+":/.test(decoded),
          `Raw JSON object leaked into ${lang} <dd>: ${decoded.slice(0, 160)}`,
        );
      }
      // Verify humanized structured summary actually appears
      const expectedUpdated = lang === 'zh' ? 'updated：是' : 'updated: true';
      const expectedPhase = lang === 'zh' ? 'phase：loading' : 'phase: loading';
      assert.ok(html.includes(expectedUpdated), `${lang} report should humanize JSON changesSummary (${expectedUpdated})`);
      assert.ok(html.includes(expectedPhase), `${lang} report should humanize transitionDiff.observed object (${expectedPhase})`);
    }

    // 3c. launch_app readable app names (no raw <path>, no username/directory leak)
    assert.ok(zhHtml.includes('记事本 (Notepad)'), 'zh report must render readable Notepad name');
    assert.ok(zhHtml.includes('计算器 (Calculator)'), 'zh report must render readable Calculator name');
    assert.ok(zhHtml.includes('InvoiceHelper.exe'), 'zh report must extract custom exe filename');
    assert.ok(enHtml.includes('Notepad'), 'en report must render readable Notepad name');
    assert.ok(enHtml.includes('Calculator'), 'en report must render readable Calculator name');
    assert.ok(!zhHtml.includes('Alice'), 'launch_app must never leak username directory');
    assert.ok(!zhHtml.includes('System32'), 'launch_app must never leak raw system directory');
    // Launch steps should not render raw "<path>" as their target for known executables
    const launchIndex = zhHtml.indexOf('记事本 (Notepad)');
    assert.ok(launchIndex > 0);
    assert.ok(!zhHtml.slice(Math.max(0, launchIndex - 120), launchIndex + 220).includes('&lt;path&gt;'));
    // Confidential non-executable document paths MUST NEVER leak filename or overwrite <path> in describedArgs.target
    for (const [lang, html] of [['zh', zhHtml], ['en', enHtml]]) {
      assert.equal(html.includes('Confidential_Salary_2026'), false, `${lang} report must NEVER leak confidential PDF filename`);
      assert.equal(html.includes('notepad.pdf'), false, `${lang} report must NEVER leak non-executable notepad.pdf filename`);
      assert.equal(/\balice\b/i.test(html), false, `${lang} report must NEVER leak username alice`);
    }
    const confStepNo = errorSteps.length - 3;
    const confWithProcStepNo = errorSteps.length - 2;
    const notepadPdfStepNo = errorSteps.length - 1;
    const preRedactedPathStepNo = errorSteps.length;
    for (const stepNo of [confStepNo, confWithProcStepNo, notepadPdfStepNo]) {
      const card = new RegExp(`<article id="step-${stepNo}"[\\s\\S]*?<\\/article>`).exec(zhHtml)?.[0] ?? '';
      assert.ok(card.length > 0, `Missing step-${stepNo} card`);
      assert.match(card, /&quot;target&quot;:\s*&quot;&lt;(?:path|\d+ chars)&gt;&quot;/, `Step #${stepNo} non-executable target must stay redacted in describedArgs`);
    }
    const preRedactedCard = new RegExp(`<article id="step-${preRedactedPathStepNo}"[\\s\\S]*?<\\/article>`).exec(zhHtml)?.[0] ?? '';
    assert.match(preRedactedCard, /&quot;target&quot;:\s*&quot;&lt;path&gt;&quot;/, 'Pre-redacted "<path>" target must NOT be overwritten');

    // 3d. Light/dark theme toggle works under BOTH dark OS and light OS
    const styleBlockMatch = zhHtml.match(/<style>([\s\S]*?)<\/style>/);
    assert.ok(styleBlockMatch, 'Rendered report must embed <style>');
    const embeddedCss = styleBlockMatch[1];
    assert.ok(embeddedCss.includes('#wcu-theme-light:checked~.wcu-page{'), 'Missing dark->light checked rule');
    assert.ok(
      /@media \(prefers-color-scheme:light\)\{[^}]*#wcu-theme-light:checked~\.wcu-page\{/.test(embeddedCss),
      'Missing light->dark checked override inside @media (prefers-color-scheme:light)',
    );
    assert.ok(embeddedCss.includes('body:has(#wcu-theme-light:checked)'), 'Missing body background sync for theme toggle');
    assert.ok(zhHtml.includes('wcu-theme-to-light') && zhHtml.includes('浅色视图'));
    assert.ok(zhHtml.includes('wcu-theme-to-dark') && zhHtml.includes('深色视图'));
    assert.ok(enHtml.includes('Light view') && enHtml.includes('Dark view'));

    // 3e. Filter pills with (0) count hidden by default while keeping backward-compatible <label> text
    const okOnlyHtml = generateOfflineTurnReportHtml({
      sessionId: 'sess-zero-pills',
      turn: 1,
      steps: [{ index: 1, tool: 'windows_computer_use_snapshot', ok: true, status: 'ok', durationMs: 30 }],
    }, { locale: 'zh' });
    assert.ok(okOnlyHtml.includes('<input class="wcu-filter-input" type="radio" name="wcu-filter" id="wcu-f-all" checked>'));
    assert.ok(!okOnlyHtml.includes('id="wcu-f-observed" data-zero="true"'), 'Non-zero observed pill must NOT have data-zero');
    assert.ok(okOnlyHtml.includes('id="wcu-f-sent" data-zero="true"'), 'Zero sent pill must have data-zero="true"');
    assert.ok(okOnlyHtml.includes('id="wcu-f-unconfirmed" data-zero="true"'), 'Zero unconfirmed pill must have data-zero="true"');
    assert.ok(okOnlyHtml.includes('id="wcu-f-blocked" data-zero="true"'), 'Zero blocked pill must have data-zero="true"');
    assert.ok(okOnlyHtml.includes('id="wcu-f-privacy" data-zero="true"'), 'Zero privacy pill must have data-zero="true"');
    assert.ok(okOnlyHtml.includes('id="wcu-l-bridge" data-zero="true"'), 'Zero bridge lane pill must have data-zero="true"');
    assert.ok(okOnlyHtml.includes('<label for="wcu-f-blocked">已阻断 (0)</label>'), 'Literal label preserved for existing contract');
    assert.ok(
      embeddedCss.includes('#wcu-f-blocked[data-zero="true"]:not(:checked)~.wcu-filter-bar .wcu-filters label[for="wcu-f-blocked"]'),
      'Zero-count status filter pill hiding CSS rule must exist',
    );
    assert.ok(
      embeddedCss.includes('#wcu-l-bridge[data-zero="true"]:not(:checked)~.wcu-filter-bar .wcu-lane-filters label[for="wcu-l-bridge"]{display:none}'),
      'Zero-count lane filter pill hiding CSS rule must exist',
    );

    results.turnReport = {
      passed: true,
      errorHintsTested: sampleErrorCodes.length,
      zeroRawJsonInDd: true,
      readableLaunchApp: true,
      themeToggleDualScheme: true,
      zeroCountPillsHidden: true,
    };
  }

  // =========================================================================
  // 4. [B14 P1 + B15 Footprint] client/src/main.js & scripts/build-client.mjs
  // =========================================================================
  {
    const mainSrc = await readRepo('client/src/main.js');
    assert.equal(mainSrc.includes('__WCU_BUILD_PRESETS_MODULE__'), false, '__WCU_BUILD_PRESETS_MODULE__ must be removed');
    assert.equal(mainSrc.includes('data-wincu-presets'), false, 'data-wincu-presets must be removed');
    assert.equal(mainSrc.includes('data-wincu-density'), false, 'data-wincu-density must be removed');
    assert.equal(mainSrc.includes('cuwinLogo'), false, 'cuwinLogo must be removed');
    assert.equal(mainSrc.includes('[data-wincu-native] .wcu-title-row{order:-1}'), false, '[data-wincu-native] .wcu-title-row{order:-1} must be removed');

    // Verify dryRun builds compact client without touching mcp/client.js on disk
    const existingClientBefore = await readRepo('mcp/client.js');
    const hashBefore = sha256(existingClientBefore);
    const built = await buildClient({ dryRun: true });
    const existingClientAfter = await readRepo('mcp/client.js');
    assert.equal(sha256(existingClientAfter), hashBefore, 'buildClient({ dryRun: true }) must NOT touch mcp/client.js');

    const zhDict = JSON.parse(await readRepo('client/strings/zh.json'));
    const pkg = JSON.parse(await readRepo('package.json'));
    assert.equal(built.version, pkg.version);
    assert.equal(built.localeKeys, Object.keys(zhDict).length, 'Compact build must preserve exact localeKeys count');
    assert.equal(built.tools, TOOL_NAMES.length);
    assert.ok(built.source.includes(`const PLUGIN_VERSION = '${pkg.version}';`), 'Compact build must keep PLUGIN_VERSION declaration');

    // Check pack leak regex (identical to scripts/check-build.mjs)
    const localPathLeakRe = /[A-Z]:\\Users\\(?!XXX|<|\.\.)|[A-Z]:\\Downloads\\|E:\\(?:ClaudeProfiles|PythonFiles|ResearchBoard)|Documents\\Codex|\.gemini\\antigravity|\/Users\/(?!XXX|<|\.\.)|\/home\/(?!runner\b|<|\.\.)/i;
    assert.equal(localPathLeakRe.test(built.source), false, 'Compact client bundle must have zero local path leaks');

    const enDict = JSON.parse(await readRepo('client/strings/en.json'));
    const prettyDictBytes = Buffer.byteLength(JSON.stringify({ zh: zhDict, en: enDict }, null, 2), 'utf8');
    const compactDictBytes = Buffer.byteLength(JSON.stringify({ zh: zhDict, en: enDict }), 'utf8');
    const savedBytes = prettyDictBytes - compactDictBytes;
    assert.ok(
      savedBytes >= 10000,
      `Compact build-client.mjs must save >= 10 KB vs pretty-printed zh+en JSON bundle (got saved=${savedBytes} bytes, pretty=${prettyDictBytes}, compact=${compactDictBytes})`,
    );
    assert.ok(
      built.source.includes('const dictionaries = {"zh":{'),
      'Compact build must emit minified JSON without 2-space pretty indentation',
    );
    assert.equal(
      built.source.includes('const dictionaries = {\n  "zh": {'),
      false,
      'Compact build must NOT emit pretty-printed dictionary indentation',
    );

    // Load the newly compiled compact client bundle in VM with real React
    let definition = null;
    const registeredSlots = [];
    const sandbox = {
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      AbortController,
      TextDecoder,
      URL,
      URLSearchParams,
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
      __wcuEnableTestHooks: true,
      __wcuUpdateDelayMs: -1,
      window: {
        __ModuleLoader__: { load: (entry) => { definition = entry; } },
      },
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(built.source, sandbox, { filename: 'mcp/client.js (compact-dryRun)' });
    assert.ok(definition && typeof definition.factory === 'function', 'Compact client bundle must register cleanly');

    const ssrReact = {
      ...React,
      useSyncExternalStore: (subscribe, getSnapshot, getServerSnapshot) =>
        React.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot ?? getSnapshot),
    };
    const mockRequire = (reactImpl) => (id) => {
      if (id === 'react') return reactImpl;
      if (id === 'react-dom/client') return { createRoot: () => ({ render() {}, unmount() {} }) };
      throw new Error(`Unexpected require(${id})`);
    };
    const plugin = definition.factory(mockRequire(ssrReact));
    const ctx = {
      locale: {
        define: () => {},
        t: (key) => zhDict[key] ?? key,
      },
      slots: {
        inject: (_name, cb) => cb(),
        register: (meta, Component) => {
          registeredSlots.push({ meta, Component });
          return () => {};
        },
      },
      effect: () => () => {},
      inject: (deps, cb) => {
        if (deps.includes('configForms')) {
          const scopeState = { value: { ...DEFAULT_SETTINGS }, status: 'ready', revision: 1 };
          const scope = {
            getSnapshot: () => scopeState,
            subscribe: () => () => {},
            load: async () => {},
          };
          cb({ configForms: { get: () => scope, describe: () => ({ namespace: () => null }) } });
        }
      },
    };
    plugin.apply(ctx);
    const hooks = sandbox.__wcuTestHooks;
    assert.ok(hooks && typeof hooks.DoctorPanel === 'function', 'DoctorPanel hook must be exposed');

    // 4a. Test openProgress button disabled state in real SettingsCard render
    const settingsSlot = registeredSlots.find((s) => s.meta.name === 'settings.section');
    assert.ok(settingsSlot, 'settings.section slot must register SettingsCard');
    const renderCardWithSettings = (overrides) => {
      const snap = { value: { ...DEFAULT_SETTINGS, ...overrides }, status: 'ready', writable: true, revision: 1 };
      const scope = { getSnapshot: () => snap, subscribe: () => () => {}, load: async () => {} };
      return renderToStaticMarkup(
        React.createElement(settingsSlot.Component, {
          scope,
          t: (key) => zhDict[key] ?? key,
          savePatch: async () => {},
          supportsSetting: () => true,
          resetSettings: async () => {},
          userKeys: () => [],
          as: 'section',
          idPrefix: 'wincu-test',
        }),
      );
    };
    const extractOpenProgressTag = (html) => {
      const m = html.match(/<button[^>]*data-wincu-open-progress[^>]*>/);
      assert.ok(m, 'Missing [data-wincu-open-progress] button');
      return m[0];
    };
    const btnBothOn = extractOpenProgressTag(
      renderCardWithSettings({ computerUseEnabled: true, progressOverlayEnabled: true }),
    );
    assert.equal(/\bdisabled\b/.test(btnBothOn), false, 'openProgress must be enabled when desktop & overlay are ON');

    const btnOverlayOff = extractOpenProgressTag(
      renderCardWithSettings({ computerUseEnabled: true, progressOverlayEnabled: false }),
    );
    assert.equal(/\bdisabled\b/.test(btnOverlayOff), true, 'openProgress must be disabled when progressOverlayEnabled is OFF');

    const btnDesktopOff = extractOpenProgressTag(
      renderCardWithSettings({ computerUseEnabled: false, progressOverlayEnabled: true }),
    );
    assert.equal(/\bdisabled\b/.test(btnDesktopOff), true, 'openProgress must be disabled when computerUseEnabled is OFF');

    // 4b. Verify rendered SettingsCard omits removed presets, density toggle, and title logo
    const defaultCardHtml = renderCardWithSettings({});
    assert.equal(defaultCardHtml.includes('data-wincu-presets'), false, 'Rendered SettingsCard must not include data-wincu-presets');
    assert.equal(defaultCardHtml.includes('data-wincu-density'), false, 'Rendered SettingsCard must not include data-wincu-density');
    assert.equal(defaultCardHtml.includes('data-density='), false, 'Rendered SettingsCard must not emit data-density attribute');
    const titlePrefixMatch = defaultCardHtml.match(/<div class="wcu-title-row">([\s\S]*?)<span class="wcu-version"/);
    assert.ok(titlePrefixMatch, 'Rendered SettingsCard must include .wcu-title-row with .wcu-version');
    assert.equal(titlePrefixMatch[1].includes('<svg'), false, 'Rendered .wcu-title-row heading must not include a title logo SVG');
    assert.equal(titlePrefixMatch[1].includes('<img'), false, 'Rendered .wcu-title-row heading must not include a title logo image');

    // 4c. Test DoctorPanel detail collapse on healthy idle report & visible warning on real disconnected extension
    const idleDoctorReport = await runFourLayerDoctor(
      {
        desktopBackend: async () => ({ bridgeConnected: true, registeredToolsCount: 25, controlDirWritable: true, uiaHealthy: true, screenshotHealthy: true }),
        extensionPipe: async () => ({ enabled: false }),
        extensionConnection: async () => ({ enabled: false, installed: false, connected: false }),
        targetProbe: async () => ({ activeTabs: 0, managedBrowserAlive: true }),
      },
      { locale: 'zh' },
    );
    const tFn = (key) => zhDict[key] ?? key;

    // Compact view with initialReport renders all 4 layers with calm OK status badges
    const compactIdleMarkup = renderToStaticMarkup(
      React.createElement(hooks.DoctorPanel, { t: tFn, compact: true, initialReport: idleDoctorReport }),
    );
    assert.ok(compactIdleMarkup.includes('data-wincu-doctor="ok"'), 'Compact idle DoctorPanel must have overall ok');
    assert.equal(
      (compactIdleMarkup.match(/data-wincu-doctor-layer="[^"]+" data-status="ok"/g) || []).length,
      4,
      'All 4 idle healthy layers must render calm data-status="ok" badges',
    );

    // Settings view (compact=false, initialReport=null, manualOpen=false) must keep a manual recheck entry without the detailed cards.
    // Drive DoctorPanel with a minimal synchronous React hook harness where state #0 (report) is pre-seeded.
    const loadDoctorWithPreseededReport = (seededReport, connectionState) => {
      let hookIdx = 0;
      const customReact = {
        createElement: React.createElement,
        Fragment: React.Fragment,
        useState: (init) => {
          const idx = hookIdx++;
          if (idx === 0) return [seededReport, () => {}];
          return [typeof init === 'function' ? init() : init, () => {}];
        },
        useRef: (init) => ({ current: init }),
        useCallback: (fn) => fn,
        useEffect: () => {},
      };
      let def2 = null;
      const sb2 = {
        ...sandbox,
        window: { __ModuleLoader__: { load: (e) => { def2 = e; } } },
      };
      sb2.globalThis = sb2;
      vm.runInNewContext(built.source, sb2, { filename: 'mcp/client.js (doctor-harness)' });
      const requireStub = mockRequire(customReact);
      const p2 = def2.factory(id => {
        if (connectionState && id === '@deepseek-ai/dsh-client-ui-primitives/client') {
          return { StateDot: ({ state }) => React.createElement('i', { 'data-host-dot': state }) };
        }
        return requireStub(id);
      });
      p2.apply({
        locale: ctx.locale,
        slots: { inject: () => {}, register: () => () => {} },
        effect: () => () => {},
        inject: () => {},
      });
      return sb2.__wcuTestHooks.DoctorPanel({ t: tFn, compact: false, initialReport: null, connectionState });
    };
    const idleHtml = renderToStaticMarkup(loadDoctorWithPreseededReport(idleDoctorReport));
    assert.match(idleHtml, /data-wincu-check-bar/);
    assert.match(idleHtml, /class="wcu-state-dot" data-state="idle"/);
    for (const [connection, state] of Object.entries({ ok: 'done', checking: 'ongoing', idle: 'idle', error: 'error' })) {
      const bar = renderToStaticMarkup(loadDoctorWithPreseededReport(idleDoctorReport, connection));
      assert.ok(bar.includes(`data-host-dot="${state}"`), `DSH state dot for ${connection}`);
      assert.doesNotMatch(bar, /wcu-state-dot/);
    }
    assert.match(idleHtml, /data-wincu-doctor-recheck/);
    assert.doesNotMatch(idleHtml, /data-wincu-doctor-layer/);

    // Enabled personal browser extension disconnected with 0 tabs MUST stay visible (never auto-hide real EXT_NOT_CONNECTED!)
    const disconnectedExtDoctorReport = await runFourLayerDoctor(
      {
        desktopBackend: async () => ({ bridgeConnected: true, registeredToolsCount: 25, controlDirWritable: true, uiaHealthy: true, screenshotHealthy: true }),
        extensionPipe: async () => ({ enabled: true, connected: false, listenerState: 'listening', secretReadable: true, configReadable: true }),
        extensionConnection: async () => ({ enabled: true, installed: true, connected: false, extensionVersion: '0.2.0', expectedVersion: '0.2.0' }),
        targetProbe: async () => ({ activeTabs: 0, managedBrowserAlive: true }),
      },
      { locale: 'zh' },
    );
    const discShownEl = loadDoctorWithPreseededReport(disconnectedExtDoctorReport);
    assert.notEqual(discShownEl, null, 'Settings DoctorPanel must stay visible when enabled extension is disconnected');
    const discShownHtml = renderToStaticMarkup(discShownEl);
    assert.ok(discShownHtml.includes('data-wincu-doctor="warn"'));
    assert.ok(discShownHtml.includes('data-wincu-doctor-layer="extension_connection" data-status="warn"'));

    // status === 'error' MUST override healthy === true in DoctorPanel isDoctorLayerIssue
    const errorHealthyConflictEl = loadDoctorWithPreseededReport({
      ok: true,
      overall: 'ok',
      layers: [
        { index: 1, id: 'desktop_backend', status: 'ok', code: 'OK', summary: 'OK' },
        { index: 2, id: 'extension_pipe', status: 'error', healthy: true, code: 'PIPE_ACCESS_DENIED', summary: 'Pipe denied' },
        { index: 3, id: 'extension_connection', status: 'ok', code: 'OK', summary: 'OK' },
        { index: 4, id: 'target_probe', status: 'ok', code: 'OK', summary: 'OK' },
      ],
    });
    assert.notEqual(errorHealthyConflictEl, null, 'DoctorPanel must never hide a layer with status="error" even if healthy=true');
    const errConflictHtml = renderToStaticMarkup(errorHealthyConflictEl);
    assert.ok(errConflictHtml.includes('data-wincu-doctor-layer="extension_pipe" data-status="error"'));

    results.clientAndBuild = {
      passed: true,
      presetsAndLogoRemoved: true,
      openProgressDisabledStates: true,
      doctorAutoHideVerified: true,
      doctorRealDisconnectVisibleVerified: true,
      doctorErrorPrecedenceVerified: true,
      compactBuildBytes: { prettyDictBytes, compactDictBytes, savedBytes },
      localeKeys: built.localeKeys,
    };
  }

  // =========================================================================
  // 5. [R3 P1-4] mcp/visual-controls.mjs — Blinking Caret Rejection vs Real Strokes
  // =========================================================================
  {
    const makeRgbaPng = (w, h, fn) => {
      const rowSize = w * 4 + 1;
      const rows = Buffer.alloc(h * rowSize);
      for (let y = 0; y < h; y++) {
        const rowOff = y * rowSize;
        rows[rowOff] = 0;
        for (let x = 0; x < w; x++) {
          const px = fn(x, y);
          const off = rowOff + 1 + x * 4;
          rows[off] = px[0];
          rows[off + 1] = px[1];
          rows[off + 2] = px[2];
          rows[off + 3] = px[3] ?? 255;
        }
      }
      return encodePngFromPixels({ width: w, height: h, channels: 4, rowSize, rows });
    };

    const baseBg = makeRgbaPng(320, 240, () => [255, 255, 255, 255]);

    // 5a. 1x16px blinking text cursor -> MUST return changed: false
    const caret1x16 = makeRgbaPng(320, 240, (x, y) =>
      (x === 160 && y >= 112 && y < 128) ? [16, 16, 16, 255] : [255, 255, 255, 255],
    );
    const diff1x16 = compareActionRoiBuffers(baseBg, caret1x16, { x: 160, y: 120, radius: 64 });
    assert.equal(diff1x16.ok, true);
    assert.equal(diff1x16.changedPixels, 16);
    assert.equal(diff1x16.fineStrokePixels, 0, '1x16px blinking cursor must be filtered from fineStrokePixels');
    assert.equal(diff1x16.fineStrokeChanged, false);
    assert.equal(diff1x16.changed, false, '1x16px blinking cursor must NOT trigger changed: true');

    // 5b. 2x18px HiDPI blinking text cursor -> MUST return changed: false
    const caret2x18 = makeRgbaPng(320, 240, (x, y) =>
      (x >= 160 && x < 162 && y >= 110 && y < 128) ? [12, 12, 12, 255] : [255, 255, 255, 255],
    );
    const diff2x18 = compareActionRoiBuffers(baseBg, caret2x18, { x: 160, y: 120, radius: 64 });
    assert.equal(diff2x18.ok, true);
    assert.equal(diff2x18.changedPixels, 36);
    assert.equal(diff2x18.fineStrokePixels, 0, '2x18px blinking cursor must be filtered from fineStrokePixels');
    assert.equal(diff2x18.fineStrokeChanged, false);
    assert.equal(diff2x18.changed, false, '2x18px blinking cursor must NOT trigger changed: true');

    // 5c. 1x16px blinking cursor + isolated speckles -> MUST STILL return changed: false
    const caretPlusSpeckles = makeRgbaPng(320, 240, (x, y) => {
      if (x === 160 && y >= 112 && y < 128) return [16, 16, 16, 255];
      if ((x === 130 && y === 100) || (x === 190 && y === 140)) return [0, 0, 0, 255];
      return [255, 255, 255, 255];
    });
    const diffCaretSpeckles = compareActionRoiBuffers(baseBg, caretPlusSpeckles, { x: 160, y: 120, radius: 64 });
    assert.equal(diffCaretSpeckles.changed, false, 'Blinking cursor + isolated speckles must NOT trigger changed: true');

    // 5d. Real checkbox tick alongside a 1x16px blinking cursor -> MUST STILL return changed: true
    const tickOffsets = new Set([
      '-4,0', '-3,1', '-2,2', '-1,3', '0,2', '1,1', '2,0', '3,-1', '4,-2', '5,-3', '6,-4', '7,-5',
    ]);
    const caretPlusTick = makeRgbaPng(320, 240, (x, y) => {
      if (x === 140 && y >= 112 && y < 128) return [16, 16, 16, 255];
      if (tickOffsets.has(`${x - 175},${y - 120}`)) return [0, 95, 184, 255];
      return [255, 255, 255, 255];
    });
    const diffCaretTick = compareActionRoiBuffers(baseBg, caretPlusTick, { x: 160, y: 120, radius: 64 });
    assert.equal(diffCaretTick.fineStrokePixels, tickOffsets.size);
    assert.equal(diffCaretTick.fineStrokeChanged, true);
    assert.equal(diffCaretTick.changed, true, 'Real checkbox checkmark alongside caret must remain 100% detected');

    // 5e. Real 1px horizontal canvas stroke (14x1px) -> MUST return changed: true
    const horizLine = makeRgbaPng(320, 240, (x, y) =>
      (y === 120 && x >= 153 && x < 167) ? [20, 20, 20, 255] : [255, 255, 255, 255],
    );
    const diffHoriz = compareActionRoiBuffers(baseBg, horizLine, { x: 160, y: 120, radius: 64 });
    assert.equal(diffHoriz.fineStrokePixels, 14);
    assert.equal(diffHoriz.fineStrokeChanged, true);
    assert.equal(diffHoriz.changed, true, 'Horizontal 1px canvas stroke must remain 100% detected');

    results.visualBlinkingCursorGuard = {
      passed: true,
      caret1x16Changed: diff1x16.changed,
      caret2x18Changed: diff2x18.changed,
      caretPlusTickDetected: diffCaretTick.changed,
      horizStrokeDetected: diffHoriz.changed,
    };
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-iter3-w10-ux-doctor-report', ...results }));
} finally {
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}
