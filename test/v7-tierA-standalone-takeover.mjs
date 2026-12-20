// Batch 2 (Tier-A A3-Core / #179) regression suite:
// - Hardened standalone settings allowlist, validation, optimistic concurrency, hot vs restart split
// - Dual-instance C# helper StopBus isolation (floating button & Pause stop THIS instance only; Esc stays global)
// - Immediate Esc disarm on standalone foreground end while visual progress lingers independently
// - Stale lingering stop-button rejection, repeat-click idempotency, locked hover dwell non-trigger vs explicit click
// - Strict allowlisted progress copy (zero raw args/titles/URLs/thinking), quiet browser lane badge
// - Disabling progressOverlayEnabled never disables Esc emergency stop
// - No silent 30s or next-call auto-resume; explicit human resume signal only
// - Real standalone MCP subprocess: toolPreset & workMode defaults without setting WCU_CONFIG_FILE/controlDir
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  STANDALONE_ALLOWED_FIELDS,
  STANDALONE_HOT_FIELDS,
  STANDALONE_RESTART_FIELDS,
  loadStandaloneStartupSettings,
  readStandaloneSettingsRecord,
  resetStandaloneSettings,
  writeStandaloneResumeSignal,
  writeStandaloneSettingsPatch,
} from '../mcp/standalone-settings.mjs';
import { standaloneSettingsPath } from '../mcp/data-paths.mjs';
import { STOPPED, TakeoverControl, buildStandaloneStoppedMessage, standaloneActionLabel } from '../mcp/takeover.mjs';
import { CURATED_HARNESS_BRANDS } from '../mcp/harness-brand.mjs';
import { createNote } from '../mcp/experience.mjs';
import { makePrivateTemp } from './private-temp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitUntil(fn, timeoutMs = 4000, stepMs = 35) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return Boolean(await fn());
}

const scratch = mkdtempSync(path.join(os.tmpdir(), 'wcu-tierA-standalone-'));
makePrivateTemp(scratch);
const localApp = path.join(scratch, 'LocalAppData');
mkdirSync(localApp, { recursive: true });
const baseEnv = { LOCALAPPDATA: localApp, USERPROFILE: scratch, WCU_HARNESS_ID: 'kilocode' };

// ============================================================================
// 1. Standalone settings allowlist, validation, version conflict & isolation
// ============================================================================
{
  const initial = readStandaloneSettingsRecord(baseEnv);
  assert.equal(initial.exists, false);
  assert.equal(initial.version, 0);

  // Unknown / sensitive keys MUST be rejected fail-closed
  await assert.rejects(() => writeStandaloneSettingsPatch({ browserPath: 'C:\\evil.exe' }, { env: baseEnv }), /STANDALONE_SETTINGS_UNKNOWN_KEY/);
  await assert.rejects(() => writeStandaloneSettingsPatch({ visualPython: 'C:\\py.exe' }, { env: baseEnv }), /STANDALONE_SETTINGS_UNKNOWN_KEY/);
  await assert.rejects(() => writeStandaloneSettingsPatch({ browserSignInSites: ['github.com'] }, { env: baseEnv }), /STANDALONE_SETTINGS_UNKNOWN_KEY/);
  await assert.rejects(() => writeStandaloneSettingsPatch({ apiKey: 'secret' }, { env: baseEnv }), /STANDALONE_SETTINGS_UNKNOWN_KEY/);
  await assert.rejects(() => writeStandaloneSettingsPatch({ progressOverlayOpacity: 10 }, { env: baseEnv }), /STANDALONE_SETTINGS_INVALID_VALUE/);
  await assert.rejects(() => writeStandaloneSettingsPatch({ toolPreset: 'custom' }, { env: baseEnv }), /STANDALONE_SETTINGS_INVALID_VALUE/);
  await assert.rejects(() => writeStandaloneSettingsPatch({ stopShortcut: 'F8', progressLockShortcut: 'F8' }, { env: baseEnv }), /STANDALONE_SETTINGS_INVALID_VALUE/);

  // DSH host mode refuses standalone settings writes & never loads them
  await assert.rejects(
    () => writeStandaloneSettingsPatch({ progressOverlayEnabled: false }, { env: { ...baseEnv, WCU_DSH_HOST: '1' } }),
    /STANDALONE_SETTINGS_UNAVAILABLE/,
  );

  // Valid hot-only write
  const v1 = await writeStandaloneSettingsPatch({ progressOverlayOpacity: 75, indicatorPosition: 'bottom' }, { env: baseEnv, expectedVersion: 0 });
  assert.equal(v1.version, 1);
  assert.equal(v1.restartRequired, false);
  assert.deepEqual(v1.hotChanged.sort(), ['indicatorPosition', 'progressOverlayOpacity']);
  assert.deepEqual(v1.restartChanged, []);
  assert.equal(STANDALONE_HOT_FIELDS.includes('progressOverlayOpacity'), true);
  assert.equal(STANDALONE_RESTART_FIELDS.includes('toolPreset'), true);
  assert.equal(STANDALONE_RESTART_FIELDS.includes('browserFirst'), false, 'browserFirst is retired from standalone restart fields');
  assert.equal(STANDALONE_ALLOWED_FIELDS.includes('browserFirst'), false, 'browserFirst is retired from standalone allowlist');
  await assert.rejects(() => writeStandaloneSettingsPatch({ browserFirst: false }, { env: baseEnv }), /STANDALONE_SETTINGS_UNKNOWN_KEY/);

  // Legacy standalone settings.json carrying browserFirst:false must upgrade cleanly without
  // failing closed or rewriting computerUseEnabled/browserEnabled permissions.
  for (const [tag, cu, br] of [['both', true, true], ['br-only', false, true], ['dt-only', true, false], ['none', false, false]]) {
    const legacyEnv = { ...baseEnv, WCU_HARNESS_ID: `legacy-bf-${tag}` };
    const legacyFile = standaloneSettingsPath(legacyEnv);
    mkdirSync(path.dirname(legacyFile), { recursive: true });
    writeFileSync(legacyFile, JSON.stringify({
      schemaVersion: 1,
      version: 2,
      updatedAt: '2026-01-01T00:00:00.000Z',
      settings: { browserFirst: false, computerUseEnabled: cu, browserEnabled: br },
    }, null, 2), 'utf8');
    const rec = readStandaloneSettingsRecord(legacyEnv);
    assert.equal(Object.hasOwn(rec.settings, 'browserFirst'), false);
    assert.equal(Object.hasOwn(rec.effective, 'browserFirst'), false);
    assert.equal(rec.effective.computerUseEnabled, cu);
    assert.equal(rec.effective.browserEnabled, br);
    const loadedLegacy = loadStandaloneStartupSettings(legacyEnv);
    assert.equal(loadedLegacy.loadError, null);
    assert.equal(loadedLegacy.settings.computerUseEnabled, cu);
    assert.equal(loadedLegacy.settings.browserEnabled, br);
    assert.equal(Object.hasOwn(loadedLegacy.settings, 'browserFirst'), false);
  }
  const corruptLegacyEnv = { ...baseEnv, WCU_HARNESS_ID: 'legacy-bf-corrupt' };
  const corruptLegacyFile = standaloneSettingsPath(corruptLegacyEnv);
  mkdirSync(path.dirname(corruptLegacyFile), { recursive: true });
  writeFileSync(corruptLegacyFile, JSON.stringify({
    schemaVersion: 1,
    version: 1,
    settings: { browserFirst: 'false' },
  }), 'utf8');
  assert.throws(() => readStandaloneSettingsRecord(corruptLegacyEnv), /STANDALONE_SETTINGS_CORRUPT/);
  const failClosedLegacy = loadStandaloneStartupSettings(corruptLegacyEnv);
  assert.equal(failClosedLegacy.loadError?.code, 'STANDALONE_SETTINGS_CORRUPT');
  assert.equal(failClosedLegacy.settings.computerUseEnabled, false);
  assert.equal(failClosedLegacy.settings.browserEnabled, false);

  // Optimistic concurrency conflict check
  await assert.rejects(
    () => writeStandaloneSettingsPatch({ indicatorPosition: 'top' }, { env: baseEnv, expectedVersion: 0 }),
    err => err.code === 'STANDALONE_SETTINGS_VERSION_CONFLICT' && err.currentVersion === 1,
  );

  // Startup load WITHOUT desktopTarget preserves hasExplicitDesktopTarget === false (direct mode stays intact!)
  const loadNoTarget = loadStandaloneStartupSettings(baseEnv);
  assert.equal(loadNoTarget.hasExplicitDesktopTarget, false);
  assert.equal(loadNoTarget.settings.progressOverlayOpacity, 75);
  assert.equal(process.env.WCU_CONFIG_FILE, undefined);

  // Restart-required field sets restartRequired === true
  const v2 = await writeStandaloneSettingsPatch({ toolPreset: 'lite', desktopTarget: 'quiet' }, { env: baseEnv, expectedVersion: 1 });
  assert.equal(v2.version, 2);
  assert.equal(v2.restartRequired, true);
  assert.deepEqual(v2.restartChanged, ['toolPreset']);
  assert.deepEqual(v2.hotChanged, ['desktopTarget']);

  const loadWithTarget = loadStandaloneStartupSettings(baseEnv);
  assert.equal(loadWithTarget.hasExplicitDesktopTarget, true);
  assert.equal(loadWithTarget.settings.toolPreset, 'lite');

  // Explicit WCU_SETTINGS_JSON overrides standalone file; WCU_DSH_HOST=1 ignores standalone file
  const loadOverride = loadStandaloneStartupSettings({ ...baseEnv, WCU_SETTINGS_JSON: JSON.stringify({ toolPreset: 'lazy' }) });
  assert.equal(loadOverride.settings.toolPreset, 'lazy');
  const loadDsh = loadStandaloneStartupSettings({ ...baseEnv, WCU_DSH_HOST: '1' });
  assert.equal(loadDsh.standaloneFile, null);
  assert.equal(loadDsh.settings.toolPreset, undefined);

  // Symlink / junction rejection
  const realDir = path.join(scratch, 'real-s');
  mkdirSync(realDir, { recursive: true });
  const juncDir = path.join(scratch, 'junc-s');
  symlinkSync(realDir, juncDir, 'junction');
  await assert.rejects(() => writeStandaloneSettingsPatch({ indicatorEnabled: false }, { filePath: path.join(juncDir, 'settings.json') }), /INVALID_WCU_DATA_DIR|STANDALONE_SETTINGS_UNSAFE_PATH/);

  // Reset bumps version cleanly
  const v3 = await resetStandaloneSettings({ env: baseEnv, expectedVersion: 2 });
  assert.equal(v3.version, 3);
  assert.deepEqual(v3.settings, {});
  assert.equal(v3.restartRequired, true);
}

// ============================================================================
// 2. Allowlisted action labels (ZERO raw args / titles / URLs / thinking)
// ============================================================================
{
  const browserClickZh = standaloneActionLabel('windows_computer_use_click', 'quiet_browser', 'zh');
  const desktopClickZh = standaloneActionLabel('windows_computer_use_click', 'foreground_desktop', 'zh');
  assert.equal(browserClickZh, '点击页面元素');
  assert.equal(desktopClickZh, '点击');
  const unknownEn = standaloneActionLabel('not_a_real_tool_SECRET_TOKEN', 'quiet_background', 'en');
  assert.equal(unknownEn, 'Run action');
  assert.equal(unknownEn.includes('SECRET'), false);
}

// ============================================================================
// 3. Real C# helper tests (temporarily unmask WCU_TEST_NO_TAKEOVER)
// ============================================================================
const origNoTakeover = process.env.WCU_TEST_NO_TAKEOVER;
const origStopGroup = process.env.WCU_TEST_STOP_GROUP;
const sharedGroup = `Local\\DSH-WCU-TestTierA-${process.pid}-${Date.now()}`;
delete process.env.WCU_TEST_NO_TAKEOVER;
process.env.WCU_TEST_STOP_GROUP = sharedGroup;

try {
  // 3A. Dual-instance StopBus isolation: floating button stops ONLY Instance A; Instance B keeps running!
  {
    const resumeFileA = path.join(scratch, 'resume-a.json');
    const settingsFileA = path.join(scratch, 'settings-a.json');
    let stopsA = 0;
    let stopsB = 0;
    const instA = new TakeoverControl({
      testMode: true,
      locale: 'en',
      displayBrand: CURATED_HARNESS_BRANDS.kilocode,
      standaloneMode: true,
      standaloneSettingsFile: settingsFileA,
      standaloneResumeFile: resumeFileA,
      standaloneLingerMs: 350,
      config: { progressOverlayEnabled: true, progressOverlayLocked: false, indicatorEnabled: true },
      onStop: () => { stopsA++; },
    });
    const instB = new TakeoverControl({
      testMode: true,
      locale: 'en',
      displayBrand: CURATED_HARNESS_BRANDS.cursor,
      standaloneMode: true,
      standaloneLingerMs: 350,
      config: { progressOverlayEnabled: true, progressOverlayLocked: false, indicatorEnabled: true },
      onStop: () => { stopsB++; },
    });
    try {
      const tokA = Symbol('a1');
      const tokB = Symbol('b1');
      assert.equal(instA.beginStandaloneTool(tokA, { action: 'click', laneMode: 'foreground_desktop' }).blocked, false);
      assert.equal(instB.beginStandaloneTool(tokB, { action: 'snapshot', laneMode: 'foreground_desktop' }).blocked, false);
      await instA.begin({ quiet: false });
      await instB.begin({ quiet: false });
      await instA.standaloneProgressQueue;
      await instB.standaloneProgressQueue;

      const stA0 = await instA.command('status');
      const stB0 = await instB.command('status');
      assert.equal(stA0.armed, true);
      assert.equal(stB0.armed, true);
      assert.equal(stA0.progressVisible, true);
      assert.equal(stA0.progressHover?.standaloneControl, true);
      assert.equal(stA0.progressHover?.actionableStop, true);
      assert.equal(stA0.progressHover?.pauseLabel, 'Stop this instance');
      assert.match(String(stA0.progressContent || ''), /Kilo/);
      assert.match(String(stA0.progressContent || ''), /Click/);

      // Click floating "Stop this instance" button on Instance A ONLY
      const clickRes = await instA.command('test_progress_pause_click');
      assert.equal(clickRes.click?.op, 'stop_local');
      assert.equal(clickRes.click?.actionable, true);
      assert.equal(clickRes.click?.inboxPath, '');

      assert.equal(await waitUntil(() => instA.standaloneStopped === true), true, 'Instance A must stop locally');
      await sleep(180);
      assert.equal(stopsA, 1, 'Instance A onStop must fire exactly once (no duplicate native+JSON stop)');
      assert.equal(instA.paused, true);

      // CRITICAL: Instance B sharing the exact same StopBus MUST NOT be stopped!
      const stB1 = await instB.command('status');
      assert.equal(stopsB, 0, 'Instance B must NOT receive StopBus broadcast from Instance A floating button');
      assert.equal(instB.paused, false);
      assert.equal(instB.standaloneStopped, false);
      assert.equal(stB1.armed, true);
      assert.equal(stB1.paused, false);

      // Repeat click on already-stopped Instance A is a safe no-op
      await instA.standaloneProgressQueue;
      await instA.command('test_progress_pause_click').catch(() => {});
      await sleep(80);
      assert.equal(stopsA, 1);

      // Next call & simulated >30s elapsed MUST NOT auto-resume Instance A!
      instA.endStandaloneTool(tokA, { ok: false, cancelled: true });
      await instA.end({ quiet: false });
      instA.stoppedAt = Date.now() - 60_000;
      instA.stopReported = true;
      assert.equal(instA.beginStandaloneTool(Symbol('a2'), { action: 'click' }).blocked, true);
      await assert.rejects(() => instA.begin({ quiet: false }), /COMPUTER_USE_STOPPED_BY_USER/);

      // Explicit human resume signal cleanly resumes Instance A (strict PID match; wrong PID or invalid PID rejected!)
      await assert.rejects(() => writeStandaloneResumeSignal({ filePath: resumeFileA, pid: 'bad-pid', checkAcl: false }), /INVALID_PID/);
      await assert.rejects(() => writeStandaloneResumeSignal({ filePath: resumeFileA, checkAcl: false }), /INVALID_RESUME_TARGET/);
      await writeStandaloneResumeSignal({ filePath: resumeFileA, pid: process.pid + 9999, checkAcl: false });
      assert.equal(instA.isStandaloneStopped(), true, 'Resume signal targeting a different PID must NOT wake Instance A');
      await writeStandaloneResumeSignal({ filePath: resumeFileA, pid: process.pid, checkAcl: false });
      assert.equal(instA.isStandaloneStopped(), false);
      assert.equal(instA.paused, false);
      const tokA3 = Symbol('a3');
      assert.equal(instA.beginStandaloneTool(tokA3, { action: 'snapshot', laneMode: 'quiet_browser' }).blocked, false);
      instA.endStandaloneTool(tokA3, { ok: true });

      // VK_PAUSE key on Instance B triggers local-only stop (does NOT affect Instance A even when armed!)
      await instA.begin({ quiet: false });
      const pauseKey = await instB.command('test_key', { vk: 0x13, down: true });
      assert.equal(pauseKey.consumed, true);
      assert.equal(await waitUntil(() => instB.standaloneStopped === true), true);
      await sleep(150);
      assert.equal(instA.paused, false, 'VK_PAUSE in standalone mode must stay local-only');

      // Physical Esc on Instance A preserves existing global StopBus semantics
      await instB.resumeStandaloneLocal();
      await instB.begin({ quiet: false });
      const escKey = await instA.command('test_key', { vk: 0x1B, down: true });
      assert.equal(escKey.consumed, true);
      assert.equal(await waitUntil(() => instA.paused === true && instB.paused === true), true, 'Physical Esc must keep global StopBus emergency stop');
    } finally {
      await instA.close();
      await instB.close();
    }
  }

  // 3B. Immediate Esc disarm on foreground end + independent visual linger + stale button & epoch guard
  {
    let stops = 0;
    const inst = new TakeoverControl({
      testMode: true,
      locale: 'zh',
      displayBrand: CURATED_HARNESS_BRANDS.codex,
      standaloneMode: true,
      standaloneLingerMs: 320,
      config: { progressOverlayEnabled: true, progressOverlayLocked: false, indicatorEnabled: true },
      onStop: () => { stops++; },
    });
    try {
      const tok1 = Symbol('c1');
      inst.beginStandaloneTool(tok1, { action: 'click', laneMode: 'foreground_desktop' });
      await inst.begin({ quiet: false });
      await inst.standaloneProgressQueue;
      assert.equal((await inst.command('status')).armed, true);

      // End foreground call: Esc MUST disarm IMMEDIATELY while progress lingers independently!
      await inst.end({ quiet: false });
      inst.endStandaloneTool(tok1, { ok: true });
      await inst.standaloneProgressQueue;

      const afterEnd = await inst.command('status');
      assert.equal(afterEnd.armed, false, 'Standalone foreground end must disarm Esc immediately');
      assert.equal(afterEnd.progressVisible, true, 'Visual progress must linger independently after Esc disarms');
      assert.equal(afterEnd.progressHover?.headerFinished, true);
      assert.equal(afterEnd.progressHover?.actionableStop, false, 'Stale lingering overlay must disable stop button');

      // Clicking the stale button area after finish MUST NOT stop the instance!
      const staleClick = await inst.command('test_progress_pause_click');
      assert.equal(staleClick.click?.actionable, false);
      await sleep(100);
      assert.equal(stops, 0);
      assert.equal(inst.paused, false);
      assert.equal(inst.standaloneStopped, false);

      // Starting a new call during linger cancels the old linger timer via epoch guard
      const tok2 = Symbol('c2');
      inst.beginStandaloneTool(tok2, { action: 'snapshot', laneMode: 'quiet_browser' });
      await inst.standaloneProgressQueue;
      await sleep(400); // Past first linger window!
      const duringCall2 = await inst.command('status');
      assert.equal(duringCall2.progressVisible, true, 'Epoch guard must prevent stale linger timer from hiding active call');
      assert.equal(duringCall2.progressLaneMode, 'quiet_browser');
      assert.equal(duringCall2.armed, false, 'Quiet browser call must NOT arm Esc');
      assert.equal(duringCall2.progressHover?.actionableStop, true, 'Quiet browser call must still have actionable local stop button');

      // End call 2 and verify linger hides automatically after 320ms
      inst.endStandaloneTool(tok2, { ok: true });
      await inst.standaloneProgressQueue;
      await sleep(500);
      await inst.standaloneProgressQueue;
      const afterLinger = await inst.command('status');
      assert.equal(afterLinger.progressVisible, false, 'Standalone progress must auto-hide after linger');
    } finally {
      await inst.close();
    }
  }

  // 3C. Locked overlay: hover dwell (350ms) does NOT accidentally stop in standalone, explicit locked click DOES!
  {
    let stops = 0;
    const inst = new TakeoverControl({
      testMode: true,
      locale: 'en',
      standaloneMode: true,
      standaloneLingerMs: 300,
      config: { progressOverlayEnabled: true, progressOverlayLocked: true, indicatorEnabled: false },
      onStop: () => { stops++; },
    });
    try {
      const tok = Symbol('lk1');
      inst.beginStandaloneTool(tok, { action: 'click', laneMode: 'quiet_browser' });
      await inst.standaloneProgressQueue;
      const st = await inst.command('status');
      assert.equal(st.progressVisible, true);
      assert.equal(st.progressLocked, true);
      const b = st.progressBounds;
      const z = st.progressHover.lockedPauseZone;
      const sx = b.x + z.x + Math.floor(z.width / 2);
      const sy = b.y + z.y + Math.floor(z.height / 2);

      // Hover for 380ms (> 300ms DSH HoverPauseMs) WITHOUT clicking
      await inst.command('test_progress_pointer', { x: sx, y: sy, hookFlags: 0 });
      await sleep(380);
      await inst.command('test_progress_pointer', { x: sx, y: sy, hookFlags: 0 });
      assert.equal(stops, 0, 'Locked hover dwell must NOT auto-stop in standalone mode');
      assert.equal(inst.standaloneStopped, false);

      // Explicit click on locked stop button DOES stop locally
      await inst.command('test_progress_pointer', { x: sx, y: sy, hookFlags: 0, click: true });
      assert.equal(await waitUntil(() => inst.standaloneStopped === true), true, 'Explicit locked click must trigger local stop');
      assert.equal(stops, 1);
      inst.endStandaloneTool(tok, { ok: false, cancelled: true });
    } finally {
      await inst.close();
    }
  }

  // 3D. Disabling progressOverlayEnabled hides progress WITHOUT disabling Esc emergency stop!
  {
    const inst = new TakeoverControl({
      testMode: true,
      locale: 'en',
      standaloneMode: true,
      config: { progressOverlayEnabled: false, indicatorEnabled: true },
    });
    try {
      const tok = Symbol('off1');
      inst.beginStandaloneTool(tok, { action: 'click', laneMode: 'foreground_desktop' });
      await inst.begin({ quiet: false });
      await inst.standaloneProgressQueue;
      const st = await inst.command('status');
      assert.equal(st.progressVisible, false, 'Progress overlay must remain hidden when disabled');
      assert.equal(st.armed, true, 'Disabling progress overlay must NEVER disable Esc emergency stop');
      const esc = await inst.command('test_key', { vk: 0x1B, down: true });
      assert.equal(esc.consumed, true);
      assert.equal(await waitUntil(() => inst.paused === true), true);
      inst.endStandaloneTool(tok, { ok: false, cancelled: true });
    } finally {
      await inst.close();
    }
  }

  // 3E. Non-regression: browser-only (computerUseDisabled: true) never spawns native helper
  {
    const browserOnly = new TakeoverControl({
      testMode: true,
      computerUseDisabled: true,
      standaloneMode: true,
      config: { progressOverlayEnabled: true },
    });
    try {
      const tok = Symbol('bo1');
      assert.equal(browserOnly.beginStandaloneTool(tok, { action: 'snapshot', laneMode: 'quiet_browser' }).blocked, false);
      await browserOnly.standaloneProgressQueue;
      assert.equal(browserOnly.child, undefined, 'Browser-only mode must not spawn native takeover helper');
      browserOnly.stopLocal('browser-only-stop');
      assert.equal(browserOnly.isStandaloneStopped(), true);
      browserOnly.endStandaloneTool(tok, { ok: false, cancelled: true });
    } finally {
      await browserOnly.close();
    }
  }
} finally {
  if (origNoTakeover === undefined) delete process.env.WCU_TEST_NO_TAKEOVER;
  else process.env.WCU_TEST_NO_TAKEOVER = origNoTakeover;
  if (origStopGroup === undefined) delete process.env.WCU_TEST_STOP_GROUP;
  else process.env.WCU_TEST_STOP_GROUP = origStopGroup;
}

// ============================================================================
// 4. Real standalone MCP subprocess: reads standalone settings without WCU_CONFIG_FILE
// ============================================================================
{
  const subData = path.join(scratch, 'sub-cursor-data');
  mkdirSync(subData, { recursive: true });
  await writeStandaloneSettingsPatch({ toolPreset: 'lite', indicatorPosition: 'bottom' }, { filePath: path.join(subData, 'settings.json'), checkAcl: false });

  const child = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.mjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      LOCALAPPDATA: localApp,
      WCU_HARNESS_ID: 'cursor',
      WCU_DATA_DIR: subData,
      WCU_TEST_NO_TAKEOVER: '1',
      NODE_ENV: 'test',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let buf = '';
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });
  let reqId = 0;
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++reqId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timeout: ${method}`)); }, 10000);
    pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  try {
    const init = await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'Cursor', version: '0.50.0' },
    });
    assert.equal(init.result?.serverInfo?.name, 'windows-computer-use');

    // toolPreset: 'lite' from standalone settings.json applied without setting WCU_CONFIG_FILE!
    const list = await rpc('tools/list');
    const names = list.result?.tools?.map(t => t.name) ?? [];
    assert.equal(names.length < 20, true, `Expected lite preset tool count (<20), got ${names.length}`);
    assert.equal(names.includes('windows_computer_use_tools'), true);

    const waitRes = await rpc('tools/call', { name: 'windows_computer_use_wait', arguments: { milliseconds: 5 } });
    assert.equal(waitRes.result?.isError, undefined);

    // No DSH controlDir artifacts (handoff.json / state.json / activity.json) created!
    assert.equal(existsSync(path.join(subData, 'handoff.json')), false);
    assert.equal(existsSync(path.join(subData, 'activity.json')), false);
    assert.equal(existsSync(path.join(subData, 'state.json')), false);
  } finally {
    child.kill();
  }
}

// ============================================================================
// 5. R1 Regressions: P1-1 corrupt settings fail-closed, P1-2 WCU_CONFIG_FILE
//    stop policy, P1-7 bare standalone experience isolation, P2-1 hot reset, P2-3 message
// ============================================================================
{
  // P1-1 (R1 + R2): Truncated AND structurally invalid standalone settings.json MUST fail closed!
  const corruptDir = path.join(scratch, 'corrupt-settings-data');
  mkdirSync(corruptDir, { recursive: true });
  const corruptFile = path.join(corruptDir, 'settings.json');
  await writeStandaloneSettingsPatch({ computerUseEnabled: false, browserEnabled: false }, { filePath: corruptFile, checkAcl: false });

  // R2 P1-1: Verify ALL 5 malformed/unsupported record shapes fail closed (never treated as missing file!)
  for (const badPayload of [
    'null',
    'false',
    '{}',
    '{"computerUseEnabled":false,"browserEnabled":false}',
    '{"schemaVersion":5,"version":1,"settings":{}}',
    '{"schemaVersion":1,"settings":{"computerUseEnabled":',
  ]) {
    writeFileSync(corruptFile, badPayload, 'utf8');
    const loadedBad = loadStandaloneStartupSettings({ LOCALAPPDATA: localApp, USERPROFILE: scratch, WCU_DATA_DIR: corruptDir });
    assert.ok(loadedBad.loadError, `Malformed payload "${badPayload}" must report loadError`);
    assert.equal(loadedBad.settings.computerUseEnabled, false, `Malformed payload "${badPayload}" must disable computerUse`);
    assert.equal(loadedBad.settings.browserEnabled, false, `Malformed payload "${badPayload}" must disable browser`);
  }

  // Real MCP stdio check on JSON `null` (previously confused with missing ENOENT!)
  writeFileSync(corruptFile, 'null', 'utf8');

  const corruptProc = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.mjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      LOCALAPPDATA: localApp,
      WCU_DATA_DIR: corruptDir,
      WCU_TEST_NO_TAKEOVER: '1',
      NODE_ENV: 'test',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let cBuf = '';
  const cPending = new Map();
  corruptProc.stdout.setEncoding('utf8');
  corruptProc.stdout.on('data', chunk => {
    cBuf += chunk;
    let idx;
    while ((idx = cBuf.indexOf('\n')) >= 0) {
      const line = cBuf.slice(0, idx).trim();
      cBuf = cBuf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && cPending.has(msg.id)) {
        const fn = cPending.get(msg.id);
        cPending.delete(msg.id);
        fn(msg);
      }
    }
  });
  let cSeq = 0;
  const cRpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++cSeq;
    const t = setTimeout(() => { cPending.delete(id); reject(new Error(`timeout ${method}`)); }, 10000);
    cPending.set(id, m => { clearTimeout(t); resolve(m); });
    corruptProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  try {
    await cRpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'TestClient', version: '1.0' } });
    const list = await cRpc('tools/list');
    const names = list.result?.tools?.map(t => t.name) ?? [];
    assert.deepEqual(names, ['windows_computer_use_tools'], 'Corrupt settings MUST fail closed to tools-only (no click/desktop/browser)');
    const toolsRes = await cRpc('tools/call', { name: 'windows_computer_use_tools', arguments: { operation: 'list' } });
    const parsedTools = JSON.parse(toolsRes.result?.content?.[0]?.text || '{}');
    assert.ok(parsedTools.standaloneSettingsError?.code, 'tools list must surface standaloneSettingsError');
  } finally {
    corruptProc.kill();
  }

  // P1-2: Standalone stop policy decoupled from WCU_CONFIG_FILE (never 30s auto-resumes!)
  const dummyCfg = path.join(scratch, 'dummy-config.json');
  writeFileSync(dummyCfg, '{}', 'utf8');
  const cfgTakeover = new TakeoverControl({
    testMode: true,
    configFile: dummyCfg,
    standaloneMode: false,
    standaloneStopPolicy: true,
    standaloneResumeFile: path.join(scratch, 'dummy-resume.json'),
  });
  try {
    cfgTakeover.fail(new Error(STOPPED), { localOnly: true });
    cfgTakeover.stoppedAt = Date.now() - 60_000;
    cfgTakeover.stopReported = true;
    await assert.rejects(() => cfgTakeover.begin({ quiet: true }), /COMPUTER_USE_STOPPED_BY_USER/);
  } finally {
    await cfgTakeover.close();
  }

  // P2-1: Hot reset cleanly restores defaults (does NOT retain stale false/quiet overrides!)
  const hotFile = path.join(scratch, 'hot-reset-settings.json');
  const hotTakeover = new TakeoverControl({
    testMode: true,
    standaloneMode: true,
    standaloneBaseConfig: {},
    standaloneSettingsFile: hotFile,
    config: {},
  });
  try {
    assert.equal(hotTakeover.config.progressOverlayEnabled, true);
    assert.equal(hotTakeover.standaloneHasExplicitDesktopTarget, false);
    await writeStandaloneSettingsPatch({ progressOverlayEnabled: false, desktopTarget: 'quiet' }, { filePath: hotFile, checkAcl: false });
    assert.equal(hotTakeover.syncStandaloneSettingsHot(), true);
    assert.equal(hotTakeover.config.progressOverlayEnabled, false);
    assert.equal(hotTakeover.standaloneHasExplicitDesktopTarget, true);
    await resetStandaloneSettings({ filePath: hotFile, checkAcl: false });
    assert.equal(hotTakeover.syncStandaloneSettingsHot(), true);
    assert.equal(hotTakeover.config.progressOverlayEnabled, true, 'Hot reset must restore progressOverlayEnabled=true');
    assert.equal(hotTakeover.standaloneHasExplicitDesktopTarget, false, 'Hot reset must restore unset desktopTarget (direct mode)');
  } finally {
    await hotTakeover.close();
  }

  // P2-1b: Explicit env override (WCU_SETTINGS_JSON) still takes precedence over disk hot overrides
  const envPrefFile = path.join(scratch, 'hot-env-pref.json');
  const envPrefTakeover = new TakeoverControl({
    testMode: true,
    standaloneMode: true,
    standaloneBaseConfig: { progressOverlayEnabled: false },
    standaloneSettingsFile: envPrefFile,
    config: { progressOverlayEnabled: false },
  });
  try {
    await writeStandaloneSettingsPatch({ progressOverlayEnabled: true, indicatorPosition: 'bottom' }, { filePath: envPrefFile, checkAcl: false });
    assert.equal(envPrefTakeover.syncStandaloneSettingsHot(), true);
    assert.equal(envPrefTakeover.config.progressOverlayEnabled, false, 'Explicit env override must keep winning over disk settings.json');
    assert.equal(envPrefTakeover.config.indicatorPosition, 'bottom', 'Non-overridden disk hot fields still apply');
  } finally {
    await envPrefTakeover.close();
  }

  // P2-3 + R2 P2-2: Standalone stopped message is non-contradictory, includes exact --harness/--pid, and handles custom WCU_DATA_DIR without leaking paths
  const stopMsg = buildStandaloneStoppedMessage({ harnessId: 'cursor', pid: 48364 });
  assert.match(stopMsg, /^COMPUTER_USE_STOPPED_BY_USER:/);
  assert.match(stopMsg, /wcu-settings resume --harness cursor --pid 48364/);
  assert.equal(/next user turn resumes automatically/i.test(stopMsg), false);

  const customDirStopMsg = buildStandaloneStoppedMessage({ harnessId: 'cursor', pid: 48364, customDataDir: true });
  assert.match(customDirStopMsg, /WCU_DATA_DIR/);
  assert.match(customDirStopMsg, /wcu-settings resume --pid 48364/);
  assert.equal(customDirStopMsg.includes('--harness cursor'), false, 'Custom WCU_DATA_DIR hint must not tell user to pass --harness without WCU_DATA_DIR');
  assert.equal(customDirStopMsg.includes(scratch), false, 'Must never leak local paths to the model');

  // P1-7: Three-way mutual non-recall test (bare standalone "wincu" vs explicit "cursor" vs DSH ".dsh")
  const isoHome = path.join(scratch, 'iso-home');
  const isoLocal = path.join(isoHome, 'AppData', 'Local');
  mkdirSync(isoLocal, { recursive: true });
  const baseSeedEnv = { USERPROFILE: isoHome, HOME: isoHome, LOCALAPPDATA: isoLocal };
  await createNote(
    { key: 'win:dshapp', label: 'DshApp' },
    { text: 'DSH_ONLY_EXPERIENCE_NOTE: save via Ctrl+S in DSH', provenance: 'user_explicit' },
    { ...baseSeedEnv, WCU_DSH_HOST: '1' },
  );
  await createNote(
    { key: 'win:wincuapp', label: 'WincuApp' },
    { text: 'WINCU_ONLY_EXPERIENCE_NOTE: save via Alt+W in bare standalone', provenance: 'user_explicit' },
    { ...baseSeedEnv, WCU_HARNESS_ID: 'wincu' },
  );
  await createNote(
    { key: 'win:cursorapp', label: 'CursorApp' },
    { text: 'CURSOR_ONLY_EXPERIENCE_NOTE: save via Alt+C in Cursor', provenance: 'user_explicit' },
    { ...baseSeedEnv, WCU_HARNESS_ID: 'cursor' },
  );

  const listExperienceInSubprocess = async extraEnv => {
    const subEnv = { ...process.env, USERPROFILE: isoHome, HOME: isoHome, LOCALAPPDATA: isoLocal, WCU_TEST_NO_TAKEOVER: '1', NODE_ENV: 'test', ...extraEnv };
    for (const k of ['DSH_HOME', 'WCU_DATA_DIR', 'WCU_HARNESS_ID', 'WCU_DSH_HOST', 'WCU_CONFIG_FILE', 'WCU_ACTIVITY_FILE']) {
      if (!(k in extraEnv)) delete subEnv[k];
    }
    const subProc = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.mjs')], {
      cwd: ROOT,
      env: subEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let sBuf = '';
    const sPending = new Map();
    subProc.stdout.setEncoding('utf8');
    subProc.stdout.on('data', chunk => {
      sBuf += chunk;
      let idx;
      while ((idx = sBuf.indexOf('\n')) >= 0) {
        const line = sBuf.slice(0, idx).trim();
        sBuf = sBuf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && sPending.has(msg.id)) {
          const fn = sPending.get(msg.id);
          sPending.delete(msg.id);
          fn(msg);
        }
      }
    });
    let sSeq = 0;
    const sRpc = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++sSeq;
      const t = setTimeout(() => { sPending.delete(id); reject(new Error(`iso timeout ${method}`)); }, 10000);
      sPending.set(id, m => { clearTimeout(t); resolve(m); });
      subProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    try {
      await sRpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'IsoClient', version: '1.0' } });
      const expList = await sRpc('tools/call', {
        name: 'windows_computer_use_batch',
        arguments: { experience: { operation: 'list' } },
      });
      return expList.result?.content?.[0]?.text || '';
    } finally {
      subProc.kill();
    }
  };

  const bareExpText = await listExperienceInSubprocess({});
  assert.equal(bareExpText.includes('WINCU_ONLY_EXPERIENCE_NOTE'), true, 'Bare standalone server must recall its own wincu experience');
  assert.equal(bareExpText.includes('DSH_ONLY_EXPERIENCE_NOTE'), false, 'Bare standalone server must NOT recall DSH experience');
  assert.equal(bareExpText.includes('CURSOR_ONLY_EXPERIENCE_NOTE'), false, 'Bare standalone server must NOT recall Cursor experience');

  const cursorExpText = await listExperienceInSubprocess({ WCU_HARNESS_ID: 'cursor' });
  assert.equal(cursorExpText.includes('CURSOR_ONLY_EXPERIENCE_NOTE'), true, 'Explicit Cursor server must recall its own cursor experience');
  assert.equal(cursorExpText.includes('DSH_ONLY_EXPERIENCE_NOTE'), false, 'Explicit Cursor server must NOT recall DSH experience');
  assert.equal(cursorExpText.includes('WINCU_ONLY_EXPERIENCE_NOTE'), false, 'Explicit Cursor server must NOT recall bare wincu experience');

  const dshExpText = await listExperienceInSubprocess({ WCU_DSH_HOST: '1' });
  assert.equal(dshExpText.includes('DSH_ONLY_EXPERIENCE_NOTE'), true, 'DSH host server must keep recalling .dsh experience');
  assert.equal(dshExpText.includes('WINCU_ONLY_EXPERIENCE_NOTE'), false, 'DSH host server must NOT recall bare wincu experience');
  assert.equal(dshExpText.includes('CURSOR_ONLY_EXPERIENCE_NOTE'), false, 'DSH host server must NOT recall Cursor experience');

  // R2 P1-3: Inheriting DSH_HOME alone (without WCU_DSH_HOST / control files / explicit ID) MUST stay isolated in wincu!
  const inheritedDshHomeExpText = await listExperienceInSubprocess({ DSH_HOME: path.join(isoHome, '.dsh') });
  assert.equal(inheritedDshHomeExpText.includes('WINCU_ONLY_EXPERIENCE_NOTE'), true, 'Standalone inheriting DSH_HOME must recall wincu experience');
  assert.equal(inheritedDshHomeExpText.includes('DSH_ONLY_EXPERIENCE_NOTE'), false, 'Standalone inheriting DSH_HOME must NOT recall DSH experience');
  assert.equal(inheritedDshHomeExpText.includes('CURSOR_ONLY_EXPERIENCE_NOTE'), false, 'Standalone inheriting DSH_HOME must NOT recall Cursor experience');
}

console.log('PASS v7-tierA-standalone-takeover');
