import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync, statSync, readdirSync } from 'node:fs';
import { mkdir, writeFile, rename, unlink, readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SETTINGS, normalizeSettings } from './settings.mjs';
import { formatText, handoffStrings, helperStrings, indicatorText, overlayLocale, overlayStrings, systemLocale } from './overlay-strings.mjs';
import { extractHotStandaloneSettings, readStandaloneResumeSignal, readStandaloneSettingsRecord } from './standalone-settings.mjs';
import { RpcFramer } from './protocol.mjs';
import { IN_WSL, linuxPath, atomicJson, writeFileAtomic } from './platform-env.mjs';
// Re-export core platform/WSL/atomic primitives from platform-env.mjs for 100% backward compatibility
// (atomicJson / writeFileAtomic implement busy-retry writeFileSyncWithRetry; atomicJsonAsync uses writeFileAsyncWithRetry below).
export { IN_WSL, linuxPath, atomicJson, writeFileAtomic };

export const STOPPED = 'COMPUTER_USE_STOPPED_BY_USER: Stopped by user (Esc or custom shortcut). Do not retry desktop input in this turn; the next user turn resumes automatically with no settings change needed.';
export function buildStandaloneStoppedMessage({ harnessId = 'wincu', pid = process.pid, customDataDir = false } = {}) {
  const ns = typeof harnessId === 'string' && harnessId.trim() ? harnessId.trim() : 'wincu';
  if (customDataDir) {
    return `COMPUTER_USE_STOPPED_BY_USER: Stopped by user (standalone instance PID ${pid}, custom WCU_DATA_DIR). Do not run resume commands automatically; ask the user to run "wcu-settings resume --pid ${pid}" in a shell with the same WCU_DATA_DIR environment variable set, or restart this MCP server.`;
  }
  return `COMPUTER_USE_STOPPED_BY_USER: Stopped by user (standalone instance PID ${pid}, namespace "${ns}"). Do not run resume commands automatically; ask the user to run "wcu-settings resume --harness ${ns} --pid ${pid}" or restart this MCP server.`;
}
const STANDALONE_DEFAULT_LINGER_MS = 25000;
const STANDALONE_MAX_RECENT_STEPS = 6;

function resolveDefaultStandaloneLingerMs(env = process.env) {
  const raw = env?.WCU_STANDALONE_LINGER_MS;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 1000 && n <= 60000) return Math.trunc(n);
  }
  return STANDALONE_DEFAULT_LINGER_MS;
}

export function standaloneActionLabel(action, laneMode = 'quiet_background', locale = 'en', brand = null) {
  const table = overlayStrings(locale, brand);
  const raw = typeof action === 'string' ? action.trim().replace(/^windows_computer_use_/, '') : '';
  if (raw === 'batch') {
    return formatText(table.batchOne || 'Run {0} action', 1).replace(/\b1\b/, '').replace(/\s+/g, ' ').trim() || table.standaloneGenericAction || 'Run action';
  }
  const entry = raw && table.labels && Object.hasOwn(table.labels, raw) ? table.labels[raw] : null;
  if (Array.isArray(entry) && entry.length > 0) {
    if (entry.length > 1 && laneMode !== 'quiet_browser') return String(entry[1]);
    return String(entry[0]);
  }
  return table.standaloneGenericAction || 'Run action';
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const MAX_BLOCKED_SERIES = 32;
export const HELPER_IDLE_MS = 180000;
const COMPOSING_START_TIMEOUT_MS = 2500;
const ORPHAN_TMP_SWEEP_INTERVAL_MS = 60000;
const ORPHAN_TMP_MAX_AGE_MS = 60000;
const HANDOFF_ACTION_OPS = new Set(['pause', 'focus', 'complete', 'stop', 'approve_once']);
async function readControl(file) {
  for (let attempt = 0; ; attempt++) {
    try { return JSON.parse(readFileSync(file, 'utf8')); }
    catch (error) {
      if (!BUSY_CODES.has(error.code) || attempt >= 4) throw error;
      await sleep(10 * (attempt + 1));
    }
  }
}
const helperScript = fileURLToPath(new URL('../scripts/windows-takeover.ps1', import.meta.url));
// Child processes start in the user's home folder, never inside this package.
// A process whose working folder is inside the plugin (or one of its child
// folders) keeps the plugin market from replacing the package, and a failed
// replacement can cost the plugin its place in the profile (update-guard.mjs).
export const WORK_DIR = os.homedir();
export const DEFAULT_POWERSHELL=process.platform==='win32'
  ? path.win32.join(process.env.SystemRoot||process.env.WINDIR||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
  : 'powershell.exe';

// WSL (#79): DSH and this server can run inside WSL and reach powershell.exe
// through interop. A Windows process resolves a Linux path such as
// /home/me/x.ps1 against its own current drive, so started from /mnt/c it
// looked for C:\home\me\x.ps1. Scripts therefore get their Windows form
// (wslpath -w), Windows paths in results get their Linux form for DSH's file
// tools, and a variable set here reaches a Windows process only when WSLENV
// names it.
const wslpath = (flag, file) => execFileSync('wslpath', [flag, file], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
export function windowsPath(file, { wsl = IN_WSL, distro = process.env.WSL_DISTRO_NAME, convert = wslpath } = {}) {
  if (!wsl || typeof file !== 'string' || !file.startsWith('/')) return file;
  try { const converted = convert('-w', file); if (converted) return converted; } catch { }
  const drive = /^\/mnt\/([a-z])(?=\/|$)(.*)$/i.exec(file);
  if (drive) return `${drive[1].toUpperCase()}:${(drive[2] || '/').replaceAll('/', '\\')}`;
  return distro ? `\\\\wsl.localhost\\${distro}${file.replaceAll('/', '\\')}` : file;
}
// The variables named here reach Windows processes as they are (/w: only
// when WSL starts a Windows process; /u would mean the other way round).
export function windowsEnv(env, names, { wsl = IN_WSL } = {}) {
  if (!wsl) return env;
  const shared = String(env.WSLENV ?? '').split(':').filter(Boolean);
  const listed = new Set(shared.map(item => item.split('/')[0]));
  for (const name of names) if (!listed.has(name)) shared.push(name + '/w');
  return { ...env, WSLENV: shared.join(':') };
}
const windowsScripts = new Map();
export function windowsScript(file) {
  if (!windowsScripts.has(file)) windowsScripts.set(file, windowsPath(file));
  return windowsScripts.get(file);
}
// What "Open overlay to adjust" shows: the same layout as a real run.
export function previewProgress(locale, brand = null) {
  const words = overlayStrings(locale, brand), scroll = words.labels.scroll[0];
  return { step: 2, status: 'acting', tool: 'scroll', action: scroll, brief: scroll, steps: [
    { step: 1, actions: [{ label: words.newTab, state: 'done' }], reasoning: words.previewFirst, reply: '' },
    { step: 2, actions: [{ label: scroll, state: 'running' }], reasoning: words.previewSecond, reply: '' }] };
}

// Windows refuses to replace or open a file that another process holds without
// delete sharing (a reader, an antivirus scan) for a moment, with EPERM, EACCES
// or EBUSY. Retry writes, replaces, reads and temp cleanups briefly with backoff.
const BUSY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const BUSY_RETRY_MAX_MS = 1500;
const BUSY_BACKOFF_BASE_MS = 15;
const BUSY_BACKOFF_CAP_MS = 200;
function pause(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch { const end = Date.now() + ms; while (Date.now() < end) { } }
}
function readFileSyncWithRetry(file) {
  for (let delay = BUSY_BACKOFF_BASE_MS, waited = 0; ; delay = Math.min(delay * 2, BUSY_BACKOFF_CAP_MS)) {
    try { return readFileSync(file, 'utf8'); }
    catch (error) {
      if (!BUSY_CODES.has(error?.code) || waited >= BUSY_RETRY_MAX_MS) throw error;
      pause(delay); waited += delay;
    }
  }
}

const ensuredDirs = new Set();
const lastOrphanSweep = new Map();
const wellFormedReplacer = (_key, item) => typeof item === 'string' ? item.toWellFormed() : item;
const serializeJsonLine = value => JSON.stringify(value, wellFormedReplacer) + '\n';
const statVersionKey = file => {
  const st = statSync(file, { bigint: true, throwIfNoEntry: false });
  return st ? `${st.mtimeNs}:${st.size}` : '';
};
const handoffStatVersionKey = file => {
  const st = statSync(file, { bigint: true, throwIfNoEntry: false });
  return st ? `${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}` : '';
};

// A temp-file cleanup (Storage Sense, Disk Cleanup, a third-party cleaner) can
// delete a control folder while DSH runs (#115). A write then puts the folder
// back and goes on, instead of failing once before the next write recreates it.
const missingFolder = error => error?.code === 'ENOENT';

function isOrphanTempName(name, base) {
  if (!name.startsWith(base + '.') || !name.endsWith('.tmp')) return false;
  const middle = name.slice(base.length + 1, -4);
  return /^\d+\.[0-9a-f-]+$/i.test(middle);
}

export function cleanupOrphanTempFilesSync(file, maxAgeMs = ORPHAN_TMP_MAX_AGE_MS) {
  if (!file) return 0;
  const dir = path.dirname(file);
  const base = path.basename(file);
  const cutoff = Date.now() - Math.max(0, maxAgeMs);
  let removed = 0;
  let names;
  try { names = readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    if (!isOrphanTempName(name, base)) continue;
    const candidate = path.join(dir, name);
    try {
      const st = statSync(candidate, { throwIfNoEntry: false });
      if (st && st.isFile() && st.mtimeMs <= cutoff) {
        unlinkSync(candidate);
        removed++;
      }
    } catch { }
  }
  return removed;
}

export async function cleanupOrphanTempFilesAsync(file, maxAgeMs = ORPHAN_TMP_MAX_AGE_MS) {
  if (!file) return 0;
  const dir = path.dirname(file);
  const base = path.basename(file);
  const cutoff = Date.now() - Math.max(0, maxAgeMs);
  let removed = 0;
  let names;
  try { names = await readdir(dir); } catch { return 0; }
  for (const name of names) {
    if (!isOrphanTempName(name, base)) continue;
    const candidate = path.join(dir, name);
    try {
      const st = await stat(candidate);
      if (st.isFile() && st.mtimeMs <= cutoff) {
        await unlink(candidate);
        removed++;
      }
    } catch { }
  }
  return removed;
}

async function maybeSweepOrphansAsync(file) {
  const now = Date.now();
  const prev = lastOrphanSweep.get(file) ?? 0;
  if (now - prev < ORPHAN_TMP_SWEEP_INTERVAL_MS) return;
  lastOrphanSweep.set(file, now);
  await cleanupOrphanTempFilesAsync(file);
}

async function writeFileAsyncWithRetry(temporary, text, dir) {
  for (let delay = BUSY_BACKOFF_BASE_MS, waited = 0; ; delay = Math.min(delay * 2, BUSY_BACKOFF_CAP_MS)) {
    try { await writeFile(temporary, text, 'utf8'); return; }
    catch (error) {
      if (missingFolder(error)) {
        await mkdir(dir, { recursive: true });
        ensuredDirs.add(dir);
        await writeFile(temporary, text, 'utf8');
        return;
      }
      if (!BUSY_CODES.has(error?.code) || waited >= BUSY_RETRY_MAX_MS) throw error;
      await sleep(delay); waited += delay;
    }
  }
}

async function replaceFileAsync(from, to) {
  for (let delay = BUSY_BACKOFF_BASE_MS, waited = 0; ; delay = Math.min(delay * 2, BUSY_BACKOFF_CAP_MS)) {
    try { await rename(from, to); return; }
    catch (error) {
      if (!BUSY_CODES.has(error?.code) || waited >= BUSY_RETRY_MAX_MS) throw error;
      await sleep(delay); waited += delay;
    }
  }
}

async function unlinkTempAsyncWithRetry(temporary) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try { await unlink(temporary); return; }
    catch (error) {
      if (error?.code === 'ENOENT' || !BUSY_CODES.has(error?.code)) return;
      await sleep(BUSY_BACKOFF_BASE_MS * (attempt + 1));
    }
  }
}

export async function atomicJsonAsync(file, value) {
  if (!file) return;
  const dir = path.dirname(file);
  if (!ensuredDirs.has(dir)) { await mkdir(dir, { recursive: true }); ensuredDirs.add(dir); }
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const text = serializeJsonLine(value);
    await writeFileAsyncWithRetry(temporary, text, dir);
    await replaceFileAsync(temporary, file);
    await maybeSweepOrphansAsync(file);
  } catch (error) {
    ensuredDirs.delete(dir);
    await unlinkTempAsyncWithRetry(temporary);
    throw error;
  }
}

export class TakeoverControl {
  constructor({ powershell = DEFAULT_POWERSHELL, onStop = () => {}, onHandoffAction = () => {}, configFile = process.env.WCU_CONFIG_FILE,
    stateFile = process.env.WCU_STATE_FILE, activityFile=process.env.WCU_ACTIVITY_FILE, handoffFile = undefined, controlDir = undefined,
    testMode = false, config = {}, locale, helperIdleMs = HELPER_IDLE_MS, computerUseDisabled = false, displayBrand = null,
    standaloneMode = false, standaloneStopPolicy = undefined, standaloneBaseConfig = null, standaloneSettingsFile = null, standaloneResumeFile = null, standaloneLingerMs = undefined } = {}) {
    this.powershell = powershell; this.onStop = onStop;
    this.onHandoffAction = typeof onHandoffAction === 'function' ? onHandoffAction : () => {};
    this.displayBrand = displayBrand && typeof displayBrand === 'object' ? displayBrand : null;
    this.standaloneMode = Boolean(standaloneMode);
    this.standaloneStopPolicy = standaloneStopPolicy !== undefined ? Boolean(standaloneStopPolicy) : this.standaloneMode;
    this.standaloneExplicitOverrides = standaloneBaseConfig && typeof standaloneBaseConfig === 'object' ? { ...standaloneBaseConfig } : {};
    this.standaloneBaseConfig = normalizeSettings(standaloneBaseConfig && typeof standaloneBaseConfig === 'object' ? standaloneBaseConfig : config);
    this.standaloneSettingsFile = this.standaloneMode && !configFile && typeof standaloneSettingsFile === 'string' && standaloneSettingsFile ? standaloneSettingsFile : null;
    this.standaloneResumeFile = this.standaloneStopPolicy && typeof standaloneResumeFile === 'string' && standaloneResumeFile ? standaloneResumeFile : null;
    const effectiveLingerMs = standaloneLingerMs !== undefined ? standaloneLingerMs : resolveDefaultStandaloneLingerMs();
    this.standaloneLingerMs = Number.isFinite(effectiveLingerMs) && effectiveLingerMs >= 0 ? Math.trunc(effectiveLingerMs) : STANDALONE_DEFAULT_LINGER_MS;
    this.standaloneImmediateDisarm = Boolean(this.standaloneMode && !activityFile && !configFile);
    this.standaloneHasExplicitDesktopTarget = Object.hasOwn(config || {}, 'desktopTarget') && config.desktopTarget !== null && config.desktopTarget !== undefined;
    this.standaloneActiveCalls = new Map();
    this.standaloneBurstEpoch = 0;
    this.standaloneBurstStartedAt = 0;
    this.standaloneStepCount = 0;
    this.standaloneRecentSteps = [];
    this.standaloneBurstKeepAlive = false;
    this.standaloneLingerTimer = null;
    this.standaloneStopped = false;
    this.standaloneStopReason = null;
    this.standaloneSettingsStatKey = '';
    this.standaloneResumeStatKey = '';
    this.standaloneLastResumeToken = '';
    this.standaloneProgressQueue = Promise.resolve();
    this.configFile = configFile; this.stateFile = stateFile;
    this.handoffFile = handoffFile;
    this.controlDir = controlDir;
    this.keepAwakeSent = false;
    this.handoffActive = false;
    this.handoffStatKey = '';
    this.cachedHandoff = undefined;
    this.lastSyncedHandoffSig = null;
    this.handoffSyncedFromFile = false;
    this.handoffPendingForHelper = false;
    this.handoffSyncing = null;
    // The overlay's language: the DSH interface language the host writes into
    // the activity file, unless a caller fixes one; standalone, the system's.
    this.fixedLocale = locale; this.locale = overlayLocale(locale ?? systemLocale());
    this.testMode = testMode; this.config = normalizeSettings(config); this.active = 0; this.shown = 0; this.pendingForegroundCount = 0; this.paused = false;
    this.computerUseDisabled = Boolean(computerUseDisabled);
    this.layoutFile=process.env.WCU_LAYOUT_FILE;
    this.layoutWrite=Promise.resolve();
    this.progressPreviewToken=this.config.progressPreviewToken;
    this.suppressedLingerKey=null;
    this.activityFile=activityFile;this.seriesHeld=false;this.seriesIndicator=false;this.seriesKey=null;this.stoppedSeriesKey=null;this.stopEventSeriesKey=null;this.blockedSeries=new Map();
    this.eventName = `Local\\DSH-WCU-${randomUUID()}`; this.waiters = new Map(); this.nextId = 0;
    this.armedChild = null;
    this.helperIdleMs = helperIdleMs;
    this.previewUntil = 0;
    this.resumeToken = this.config.resumeToken; this.previewToken = this.config.previewToken; this.pauseMessage = STOPPED;
    this.backgroundOnly = process.env.WCU_BACKGROUND_DESKTOP === '1';
    this.disabledForTest = process.env.NODE_ENV === 'test' && process.env.WCU_TEST_NO_TAKEOVER === '1';
    this.recordingActive = false;
    this.downloadsActive = false;
    this.lastHibernatedAt = null;
    this.hibernateAckAt = null;
    this.stateWriteEpoch = 0;
    this.lastSyncStateBody = null;
    this.pendingStateBody = null;
    this.stateWriteInFlight = null;
    this.exitFlushHookAttached = false;
    this.onProcessExit = () => {
      this.flushStateWriteSync();
    };
    try {
      const saved = JSON.parse(readFileSyncWithRetry(this.stateFile));
      this.paused = saved.paused === true;
      this.stoppedAt = saved.stoppedAt ?? 0;
      this.stopReported = saved.stopReported === true;
      this.pauseMessage = saved.pauseMessage ?? STOPPED;
      this.resumeToken = saved.resumeToken ?? this.resumeToken;
      this.stoppedSeriesKey=saved.stoppedSeriesKey??null;
      this.stopEventSeriesKey=saved.stopEventSeriesKey??null;
      this.blockedSeries=new Map(Object.entries(saved.blockedSeries??(this.stoppedSeriesKey?{[this.stoppedSeriesKey]:this.pauseMessage}:{})).slice(-MAX_BLOCKED_SERIES));
      if (Number.isFinite(Number(saved.lastHibernatedAt)) && Number(saved.lastHibernatedAt) > 0) {
        this.lastHibernatedAt = Math.trunc(Number(saved.lastHibernatedAt));
      }
      if (Number.isFinite(Number(saved.hibernateAckAt)) && Number(saved.hibernateAckAt) > 0) {
        this.hibernateAckAt = Math.trunc(Number(saved.hibernateAckAt));
      }
      const { updatedAt, ...body } = saved;
      this.lastStateKey = JSON.stringify(body);
      if (saved.active > 0) this.persist('previous-worker-ended');
    } catch (error) { if (this.stateFile && error.code !== 'ENOENT') throw error; }
    if (this.configFile || this.activityFile || this.handoffFile || this.controlDir || (this.handoffFile !== null && (process.env.WCU_HANDOFF_FILE || process.env.WCU_CONTROL_DIR))) {
      this.pollControls();
    }
  }
  hasLiveHelper() {
    return Boolean(this.child && this.child.exitCode == null && this.child.signalCode == null);
  }
  resolveHandoffFile() {
    if (this.handoffFile !== undefined) return this.handoffFile;
    if (this.standaloneMode && !this.controlDir && !this.configFile && !this.activityFile && !this.stateFile) return null;
    if (this.controlDir) return path.join(this.controlDir, 'handoff.json');
    const anchor = this.configFile || this.activityFile || this.stateFile;
    if (anchor) return path.join(path.dirname(anchor), 'handoff.json');
    if (process.env.WCU_HANDOFF_FILE) return process.env.WCU_HANDOFF_FILE;
    if (process.env.WCU_CONTROL_DIR) return path.join(process.env.WCU_CONTROL_DIR, 'handoff.json');
    return null;
  }
  get helperDisabled() { return this.backgroundOnly || this.disabledForTest || this.computerUseDisabled || this.config.computerUseEnabled === false; }
  // The DSH window is shrunk only when this server runs inside DSH's own UI
  // (dsh-plugin.mjs passes its process id), and only under Foreground on this
  // desktop: under Less disruption the user keeps working on the screen, and
  // a VM target leaves the local window alone.
  get compactWindowWanted() {
    return Number(process.env.WCU_HOST_UI_PID) > 0 && this.config.compactWindowEnabled !== false && this.config.allowDshHostControl !== true && this.config.desktopTarget === 'fast';
  }
  get standaloneSessionActive() {
    return Boolean(
      this.standaloneMode
      && !this.closed
      && !this.paused
      && !this.standaloneStopped
      && (this.standaloneActiveCalls.size > 0 || (this.standaloneBurstKeepAlive && this.standaloneLingerTimer !== null))
    );
  }
  get seriesNeedsHelper() {
    return this.seriesHeld && this.seriesIndicator && (
      this.config.indicatorEnabled || this.config.cursorIndicatorEnabled || this.config.progressOverlayEnabled || this.compactWindowWanted ||
      this.shown > 0 || (this.child && this.armedChild === this.child)
    );
  }
  pollControls() {
    if (this.closed) return;
    this.poll = setTimeout(async () => {
      try {
        if (this.configFile || this.activityFile) await this.sync();
        else await this.syncHandoffFromFile();
      } catch (error) { this.presentationError(error); }
      this.pollControls();
    }, this.active || this.seriesHeld || this.progressVisible || this.handoffActive || this.previewUntil > Date.now() ? 250 : 750);
    this.poll.unref();
  }
  helperInUse() {
    return this.starting || this.waiters.size || this.active || this.pendingForegroundCount || this.progressVisible ||
      (this.handoffActive && this.config.progressOverlayEnabled !== false) ||
      this.previewUntil > Date.now() || (this.seriesNeedsHelper && !this.paused);
  }
  scheduleHelperIdle() {
    if (this.closed || !this.child || this.helperInUse()) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    } else if (!this.idleTimer) {
      this.idleTimer = setTimeout(async () => {
        this.idleTimer = undefined;
        const child = this.child;
        if (!child || this.helperInUse()) return;
        try {
          const status = await this.command('status');
          // A progress window can defer closing while the user adjusts it.
          if (this.child === child && !this.helperInUse() && !status.progressVisible) {
            this.killHelper(new Error('Takeover helper idle'), child, { failIfActive: false });
            this.helperFailed = false;
          }
        } catch (error) {
          this.presentationError(error);
        } finally {
          this.scheduleHelperIdle();
        }
      }, this.helperIdleMs);
      this.idleTimer.unref();
    }
  }
  updateRuntimeFlags(flags = {}, reason = 'runtime-flags') {
    if (!flags || typeof flags !== 'object') return;
    if (flags.recordingActive !== undefined) this.recordingActive = Boolean(flags.recordingActive);
    if (flags.downloadsActive !== undefined) this.downloadsActive = Boolean(flags.downloadsActive);
    if (flags.lastHibernatedAt !== undefined) {
      const num = Number(flags.lastHibernatedAt);
      this.lastHibernatedAt = flags.lastHibernatedAt === null ? null : (Number.isFinite(num) && num > 0 ? Math.trunc(num) : this.lastHibernatedAt);
    }
    if (flags.hibernateAckAt !== undefined) {
      const num = Number(flags.hibernateAckAt);
      this.hibernateAckAt = flags.hibernateAckAt === null ? null : (Number.isFinite(num) && num > 0 ? Math.trunc(num) : this.hibernateAckAt);
    }
    this.persist(reason);
  }
  ensureExitFlushHook() {
    if (this.exitFlushHookAttached || !this.stateFile) return;
    this.exitFlushHookAttached = true;
    process.once('exit', this.onProcessExit);
  }
  clearExitFlushHook() {
    if (!this.exitFlushHookAttached) return;
    this.exitFlushHookAttached = false;
    process.off('exit', this.onProcessExit);
  }
  buildStateBody(reason) {
    return {
      pid: process.pid, paused: this.paused, active: this.active, seriesActive: this.seriesHeld, reason: reason ?? null,
      stoppedAt: this.stoppedAt ?? 0, stopEventSeriesKey: this.stopEventSeriesKey, stopReported: this.stopReported === true, stoppedSeriesKey: this.stoppedSeriesKey,
      blockedSeries: Object.fromEntries(this.blockedSeries), pauseMessage: this.paused ? this.pauseMessage : null,
      recordingActive: this.recordingActive === true,
      downloadsActive: this.downloadsActive === true,
      ...(Number.isFinite(this.lastHibernatedAt) ? { lastHibernatedAt: this.lastHibernatedAt } : {}),
      ...(Number.isFinite(this.hibernateAckAt) ? { hibernateAckAt: this.hibernateAckAt } : {}),
    };
  }
  persist(reason, { async: useAsync = false } = {}) {
    const body = this.buildStateBody(reason);
    const key = JSON.stringify(body);
    if (this.lastStateKey === key && !this.stateWritePending && !this.pendingStateBody) return;
    this.lastStateKey = key;
    if (useAsync && this.stateFile) {
      this.scheduleAsyncStateWrite(body);
      return;
    }
    this.writeState(body);
  }
  writeState(body) {
    this.stateWriteEpoch += 1;
    this.lastSyncStateBody = body;
    this.pendingStateBody = null;
    if (!this.stateWriteInFlight) this.clearExitFlushHook();
    try {
      atomicJson(this.stateFile, { ...body, updatedAt: new Date().toISOString() });
      this.stateWritePending = false;
    } catch (error) {
      this.stateWritePending = true;
      this.presentationError(error);
    }
  }
  scheduleAsyncStateWrite(body) {
    if (!this.stateFile) return;
    this.pendingStateBody = body;
    this.ensureExitFlushHook();
    if (this.stateWriteInFlight) return;
    this.stateWriteInFlight = this.drainAsyncStateWrites().finally(() => {
      this.stateWriteInFlight = null;
      if (this.pendingStateBody) {
        const queued = this.pendingStateBody;
        this.pendingStateBody = null;
        this.scheduleAsyncStateWrite(queued);
      } else {
        this.clearExitFlushHook();
      }
    });
  }
  async drainAsyncStateWrites() {
    while (this.pendingStateBody) {
      const nextBody = this.pendingStateBody;
      this.pendingStateBody = null;
      const epoch = this.stateWriteEpoch;
      try {
        await atomicJsonAsync(this.stateFile, { ...nextBody, updatedAt: new Date().toISOString() });
        if (this.stateWriteEpoch !== epoch) {
          // A newer critical synchronous write occurred while this async rename
          // was in flight; re-apply the latest critical snapshot so disk state
          // never regresses.
          if (this.lastSyncStateBody) {
            try {
              atomicJson(this.stateFile, { ...this.lastSyncStateBody, updatedAt: new Date().toISOString() });
              this.stateWritePending = false;
            } catch (syncError) {
              this.stateWritePending = true;
              this.presentationError(syncError);
            }
          }
        } else if (!this.pendingStateBody) {
          this.stateWritePending = false;
        }
      } catch (error) {
        if (this.stateWriteEpoch === epoch && !this.pendingStateBody) {
          this.stateWritePending = true;
        }
        this.presentationError(error);
      }
    }
  }
  flushStateWriteSync() {
    this.clearExitFlushHook();
    const pending = this.pendingStateBody;
    if (!this.stateFile) {
      this.pendingStateBody = null;
      return;
    }
    if (pending) {
      this.writeState(pending);
      return;
    }
    if (this.stateWritePending && this.lastStateKey !== undefined) {
      try { this.writeState(JSON.parse(this.lastStateKey)); } catch { }
    }
  }
  async flushStateWriteAsync() {
    if (this.stateWriteInFlight) {
      try { await this.stateWriteInFlight; } catch { }
    }
    if (this.pendingStateBody && this.stateFile) {
      this.scheduleAsyncStateWrite(this.pendingStateBody);
      if (this.stateWriteInFlight) {
        try { await this.stateWriteInFlight; } catch { }
      }
    }
  }
  presentationError(error) {
    if (Date.now() - (this.lastPresentationWarning ?? 0) < 10000) return;
    this.lastPresentationWarning = Date.now();
    process.stderr.write('Computer Use display/state update failed: ' + error.message + '\n');
  }
  async resumeOperation(clearScope=true){
    const child = this.child;
    if (child) {
      try { await this.command('resume'); }
      catch (error) { this.killHelper(error, child, { failIfActive: false }); }
    }
    this.paused=false;this.helperFailed=false;if(clearScope)this.stoppedSeriesKey=null;
    this.persist('new-operation');
  }
  sync() {
    // Each caller needs a read after its own config/turn update. Reusing an
    // in-flight read can otherwise apply the previous turn's stopped state.
    const pending=(this.syncing??Promise.resolve()).catch(()=>{}).then(()=>this.syncInner());
    this.syncing=pending;
    return pending.finally(()=>{
      if(this.syncing===pending)this.syncing=null;
      this.scheduleHelperIdle();
    });
  }
  // A temp-file cleanup can delete the control folder while DSH runs (#115).
  // A missing file is reported once and its last contents stay in use until
  // DSH writes it again; reading it four times a second, failing each time and
  // logging every 10 s, stopped the overlay and never recovered.
  async readControlFile(file, name) {
    try {
      const value = await readControl(file);
      if (this.missingControls?.delete(name) && !this.missingControls.size) process.stderr.write('Computer Use control files are back.\n');
      return { value };
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      this.noteMissingControl(name, file);
      return undefined;
    }
  }
  noteMissingControl(name, file) {
    this.missingControls ??= new Set();
    if (this.missingControls.has(name)) return;
    if (!this.missingControls.size) process.stderr.write(`Computer Use control file ${path.basename(file)} is missing (a temp-file cleanup may have deleted ${path.dirname(file)}); the last settings stay in use until DSH writes it again.\n`);
    this.missingControls.add(name);
  }
  restoreState() {
    // Retry the newest state even if a failed replacement left an older file.
    const key = this.lastStateKey;
    if (this.stateFile && key !== undefined && !this.stateWriteInFlight && (this.stateWritePending || !statVersionKey(this.stateFile))) {
      this.writeState(JSON.parse(key));
    }
  }
  syncStandaloneSettingsHot() {
    if (!this.standaloneSettingsFile || this.configFile) return false;
    const key = statVersionKey(this.standaloneSettingsFile);
    if (!key) {
      if (this.standaloneSettingsStatKey === '') return false;
      this.standaloneSettingsStatKey = '';
      this.standaloneHasExplicitDesktopTarget = false;
      this.config = normalizeSettings(this.standaloneBaseConfig);
      return true;
    }
    if (key === this.standaloneSettingsStatKey) return false;
    try {
      const record = readStandaloneSettingsRecord(this.standaloneSettingsFile);
      const hot = extractHotStandaloneSettings(record);
      this.standaloneHasExplicitDesktopTarget = Object.hasOwn(hot, 'desktopTarget');
      // Recompute from immutable baseline + current disk overrides + explicit env overrides (highest precedence).
      this.config = normalizeSettings({ ...this.standaloneBaseConfig, ...hot, ...this.standaloneExplicitOverrides });
      this.standaloneSettingsStatKey = key;
      return true;
    } catch {
      return false;
    }
  }
  checkStandaloneResumeFile() {
    if (!this.standaloneStopPolicy || !this.standaloneStopped || !this.standaloneResumeFile) return false;
    const key = handoffStatVersionKey(this.standaloneResumeFile);
    if (!key || key === this.standaloneResumeStatKey) return false;
    const signal = readStandaloneResumeSignal(this.standaloneResumeFile, process.pid);
    this.standaloneResumeStatKey = key;
    if (!signal) return false;
    if (signal.resumeToken === this.standaloneLastResumeToken) return false;
    if (signal.resumedAt <= (this.stoppedAt ?? 0)) return false;
    if (signal.scope === 'pid' && signal.targetPid !== process.pid) return false;
    if (signal.scope !== 'all' && signal.scope !== 'pid') return false;
    this.standaloneLastResumeToken = signal.resumeToken;
    this.standaloneStopped = false;
    this.standaloneStopReason = null;
    this.paused = false;
    this.helperFailed = false;
    if (this.child) {
      this.command('resume').catch(error => this.presentationError(error));
    }
    return true;
  }
  isStandaloneStopped() {
    if (!this.standaloneStopPolicy) return false;
    if (this.standaloneStopped) {
      this.checkStandaloneResumeFile();
    }
    return this.standaloneStopped;
  }
  async resumeStandaloneLocal() {
    this.standaloneStopped = false;
    this.standaloneStopReason = null;
    await this.resumeOperation(true);
  }
  standaloneProgressAllowed() {
    return Boolean(
      this.standaloneMode
      && !this.closed
      && !this.helperDisabled
      && !this.helperFailed
      && this.config.progressOverlayEnabled !== false
      && process.env.WCU_PROGRESS_OVERLAY !== '0'
      && (this.testMode || process.env.WCU_INDICATOR !== '0')
    );
  }
  buildStandaloneProgressPayload(status, { endedAt = 0 } = {}) {
    const activeEntries = [...this.standaloneActiveCalls.values()];
    const activeCount = activeEntries.length;
    const hasFg = activeEntries.some(e => e.laneMode === 'foreground_desktop') || this.shown > 0;
    const hasBrowser = activeEntries.some(e => e.laneMode === 'quiet_browser');
    const laneMode = hasFg ? 'foreground_desktop' : (hasBrowser ? 'quiet_browser' : 'quiet_background');
    const latest = activeEntries[activeEntries.length - 1]
      ?? this.standaloneRecentSteps[this.standaloneRecentSteps.length - 1]
      ?? null;
    const table = overlayStrings(this.locale, this.displayBrand);
    const latestLabel = latest?.label || table.standaloneGenericAction || 'Run action';
    const subAction = status === 'stopped'
      ? (table.statusStopped || 'Stopped')
      : (activeCount > 0
        ? formatText(table.standaloneActiveLine || 'Running: {0} ({1} active)', latestLabel, activeCount)
        : formatText(table.standaloneDoneLine || 'Last action: {0}', latestLabel));
    const steps = this.standaloneRecentSteps.map(item => ({
      step: item.step,
      actions: [{ label: item.label, state: item.state }],
      ...(status === 'stopped' && item === this.standaloneRecentSteps[this.standaloneRecentSteps.length - 1]
        ? { reply: table.standaloneStoppedLine || buildStandaloneStoppedMessage() }
        : {}),
    }));
    if (status === 'stopped' && steps.length === 0) {
      steps.push({
        step: Math.max(1, this.standaloneStepCount),
        actions: [],
        reply: table.standaloneStoppedLine || buildStandaloneStoppedMessage(),
      });
    }
    return {
      enabled: true,
      standaloneControl: true,
      turnKey: `standalone:${this.standaloneBurstEpoch}`,
      laneMode,
      remoteIndicatorVisible: this.config.remoteIndicatorVisible,
      locale: this.locale,
      settings: this.config,
      progress: {
        status,
        step: Math.max(1, this.standaloneStepCount),
        startedAt: this.standaloneBurstStartedAt || Date.now(),
        ...(endedAt > 0 ? { endedAt } : {}),
        laneMode,
        action: subAction,
        steps,
      },
    };
  }
  enqueueStandaloneProgress(payload) {
    if (this.closed || this.helperDisabled) return Promise.resolve();
    const serialized = JSON.stringify(payload);
    if (this.sentProgress === serialized && (payload.enabled === this.progressVisible)) {
      return this.standaloneProgressQueue;
    }
    const run = async () => {
      if (this.closed || this.helperDisabled) return;
      if (payload.enabled && !this.standaloneProgressAllowed()) return;
      if (!payload.enabled && !this.child) {
        this.progressVisible = false;
        this.sentProgress = serialized;
        return;
      }
      try {
        await this.command('progress', payload);
        this.progressVisible = Boolean(payload.enabled);
        this.sentProgress = serialized;
      } catch (error) {
        this.presentationError(error);
      } finally {
        this.scheduleHelperIdle();
      }
    };
    this.standaloneProgressQueue = this.standaloneProgressQueue.catch(() => {}).then(run);
    return this.standaloneProgressQueue;
  }
  hideStandaloneProgress() {
    this.standaloneBurstKeepAlive = false;
    clearTimeout(this.standaloneLingerTimer);
    this.standaloneLingerTimer = null;
    if (!this.standaloneMode) return Promise.resolve();
    this.progressVisible = false;
    return this.enqueueStandaloneProgress({
      enabled: false,
      standaloneControl: true,
      turnKey: `standalone:${this.standaloneBurstEpoch}`,
      remoteIndicatorVisible: this.config.remoteIndicatorVisible,
      locale: this.locale,
      settings: this.config,
      progress: null,
    });
  }
  scheduleStandaloneStoppedOverlay() {
    this.standaloneBurstKeepAlive = false;
    clearTimeout(this.standaloneLingerTimer);
    this.standaloneLingerTimer = null;
    if (!this.standaloneMode || (!this.progressVisible && this.standaloneActiveCalls.size === 0)) return;
    const epoch = this.standaloneBurstEpoch;
    void this.enqueueStandaloneProgress(this.buildStandaloneProgressPayload('stopped', { endedAt: Date.now() }));
    this.standaloneLingerTimer = setTimeout(() => {
      if (this.standaloneBurstEpoch !== epoch || this.standaloneActiveCalls.size > 0 || this.closed) return;
      this.standaloneLingerTimer = null;
      void this.hideStandaloneProgress();
    }, Math.min(this.standaloneLingerMs, 6000));
    this.standaloneLingerTimer.unref?.();
  }
  beginStandaloneTool(callToken, { action = '', laneMode = 'quiet_background' } = {}) {
    if (!this.standaloneMode) return { blocked: false, skipped: true };
    this.syncStandaloneSettingsHot();
    if (this.isStandaloneStopped()) {
      return { blocked: true, error: STOPPED };
    }
    const continuingBurst = Boolean(this.standaloneBurstKeepAlive && this.standaloneLingerTimer) && !this.standaloneStopped && !this.paused;
    clearTimeout(this.standaloneLingerTimer);
    this.standaloneLingerTimer = null;
    this.standaloneBurstKeepAlive = true;
    if (this.standaloneActiveCalls.size === 0 && !continuingBurst) {
      this.standaloneBurstEpoch += 1;
      this.standaloneBurstStartedAt = Date.now();
      this.standaloneStepCount = 0;
      this.standaloneRecentSteps = [];
    }
    this.standaloneStepCount += 1;
    const step = this.standaloneStepCount;
    const label = standaloneActionLabel(action, laneMode, this.locale, this.displayBrand);
    this.standaloneActiveCalls.set(callToken, { step, label, laneMode, startedAt: Date.now() });
    this.standaloneRecentSteps.push({ step, label, state: 'running' });
    if (this.standaloneRecentSteps.length > STANDALONE_MAX_RECENT_STEPS) {
      this.standaloneRecentSteps.splice(0, this.standaloneRecentSteps.length - STANDALONE_MAX_RECENT_STEPS);
    }
    if (this.standaloneProgressAllowed()) {
      void this.enqueueStandaloneProgress(this.buildStandaloneProgressPayload('acting'));
    }
    return { blocked: false, epoch: this.standaloneBurstEpoch, step, label };
  }
  endStandaloneTool(callToken, { ok = true, cancelled = false } = {}) {
    if (!this.standaloneMode) return;
    const activeEntry = this.standaloneActiveCalls.get(callToken);
    if (!activeEntry) return;
    this.standaloneActiveCalls.delete(callToken);
    const finalState = (this.standaloneStopped || cancelled) ? 'stopped' : (ok ? 'done' : 'error');
    for (let i = this.standaloneRecentSteps.length - 1; i >= 0; i--) {
      if (this.standaloneRecentSteps[i].step === activeEntry.step) {
        this.standaloneRecentSteps[i].state = finalState;
        break;
      }
    }
    if (this.standaloneActiveCalls.size > 0) {
      if (this.standaloneProgressAllowed()) {
        void this.enqueueStandaloneProgress(this.buildStandaloneProgressPayload('acting'));
      }
      return;
    }
    const epoch = this.standaloneBurstEpoch;
    const status = (this.standaloneStopped || cancelled) ? 'stopped' : (ok ? 'done' : 'failed');
    if (this.standaloneProgressAllowed() || this.progressVisible) {
      void this.enqueueStandaloneProgress(this.buildStandaloneProgressPayload(status, { endedAt: Date.now() }));
    }
    clearTimeout(this.standaloneLingerTimer);
    if (this.standaloneStopped || this.paused || cancelled) {
      this.standaloneBurstKeepAlive = false;
      if (this.progressVisible) {
        this.standaloneLingerTimer = setTimeout(() => {
          if (this.standaloneBurstEpoch !== epoch || this.standaloneActiveCalls.size > 0 || this.closed) return;
          this.standaloneLingerTimer = null;
          void this.hideStandaloneProgress();
        }, Math.min(this.standaloneLingerMs, 6000));
        this.standaloneLingerTimer.unref?.();
      } else {
        this.standaloneLingerTimer = null;
      }
    } else {
      this.standaloneBurstKeepAlive = true;
      this.standaloneLingerTimer = setTimeout(() => {
        if (this.standaloneBurstEpoch !== epoch || this.standaloneActiveCalls.size > 0 || this.closed) return;
        this.standaloneBurstKeepAlive = false;
        this.standaloneLingerTimer = null;
        if (this.progressVisible) {
          void this.hideStandaloneProgress();
        }
      }, this.standaloneLingerMs);
      this.standaloneLingerTimer.unref?.();
    }
  }
  stopLocal(reason = 'standalone-local') {
    if (this.closed) return;
    this.standaloneBurstKeepAlive = false;
    if (this.standaloneMode) {
      this.standaloneStopped = true;
      this.standaloneStopReason = String(reason || 'standalone-local');
    }
    this.fail(new Error(STOPPED), { localOnly: true, fromHelper: false, reason });
    this.scheduleStandaloneStoppedOverlay();
  }
  async syncInner() {
    if (this.closed) return;
    if (!this.configFile && this.standaloneSettingsFile) {
      this.syncStandaloneSettingsHot();
    }
    if (this.standaloneStopPolicy && this.standaloneStopped) {
      this.checkStandaloneResumeFile();
    }
    // One synchronous read each: an async read keeps the file open across
    // event-loop turns, and a writer in the same process (tests run the host's
    // publisher here) retrying its replace synchronously would wait it out.
    if (this.configFile) {
      const configKey = statVersionKey(this.configFile);
      if (!configKey) this.noteMissingControl('settings', this.configFile);
      else if (configKey !== this.configStatKey || this.missingControls?.has('settings')) {
        const saved = await this.readControlFile(this.configFile, 'settings');
        if (saved) { this.config = normalizeSettings(saved.value); this.configStatKey = configKey; }
      }
    }
    this.restoreState();
    if(this.activityFile){
      const activityKey = statVersionKey(this.activityFile);
      if (!activityKey) this.noteMissingControl('activity', this.activityFile);
      else if (activityKey !== this.activityStatKey || this.missingControls?.has('activity')) {
        const saved = await this.readControlFile(this.activityFile, 'activity');
        if (saved) { this.cachedActivity = saved.value; this.activityStatKey = activityKey; }
      }
      // Without a file the last activity stays until its lease (expiresAt) or
      // its linger time runs out, as when DSH stops writing it.
      const activity = this.cachedActivity ?? {};
      if(this.fixedLocale===undefined&&typeof activity.locale==='string')this.locale=overlayLocale(activity.locale);
      const now = Date.now();
      const held=activity.active===true&&Number.isFinite(activity.expiresAt)&&activity.expiresAt>now;
      const key=held?JSON.stringify([activity.sessionId,activity.turn]):this.seriesKey;
      // A failure while this read is still under way belongs to this series:
      // blocking the previous one would let the next read resume and retry.
      this.syncKey=key;
      // A series of browser-lane or background-first calls is held for turn
      // tracking without showing the takeover border; fail closed unless the
      // activity file explicitly marks a local foreground desktop series.
      const quietOnlyInFlight=this.active>0&&this.shown===0&&this.pendingForegroundCount===0&&!this.seriesIndicator;
      const indicator=held&&activity.indicator===true&&activity.backgroundOnly!==true&&this.config.desktopTarget!=='hyperv'&&!quietOnlyInFlight;
      // After the turn ends the overlay keeps showing its final state for a
      // short time; that holds no series, indicator or stop key.
      const turnKey=`${activity.sessionId??''}:${activity.turn??''}:${activity.progress?.startedAt??0}`;
      const rawLingering=!held&&!!activity.progress&&Number.isFinite(activity.lingerUntil)&&activity.lingerUntil>now;
      if(this.config.progressPreviewToken!==this.progressPreviewToken&&this.config.progressPreviewToken>0&&rawLingering)this.suppressedLingerKey=turnKey;
      const lingering=rawLingering&&turnKey!==this.suppressedLingerKey;
      const progressPayload={enabled:this.config.progressOverlayEnabled&&(held||lingering),turnKey,remoteIndicatorVisible:this.config.remoteIndicatorVisible,locale:this.locale,settings:this.config,progress:{...activity.progress,status:this.paused&&held?'stopped':activity.progress?.status??'waiting'}};
      this.progressVisible = progressPayload.enabled;
      const progress=JSON.stringify(progressPayload);
      // After the helper failed, the overlay does not start it again in this
      // series: the poll would launch PowerShell four times a second.
      if(!this.helperDisabled&&this.sentProgress!==progress&&(this.child||(!this.helperFailed&&this.config.progressOverlayEnabled&&(held||lingering)))){
        try { await this.command('progress',progressPayload);this.sentProgress=progress; }
        catch (error) { this.presentationError(error); }
      }
      if(held&&!this.blockedSeries.has(key)&&this.paused&&this.active===0)await this.resumeOperation();
      const changed=held!==this.seriesHeld||key!==this.seriesKey||indicator!==this.seriesIndicator;
      this.seriesKey=key;
      this.seriesHeld=held;this.seriesIndicator=indicator;
      if(changed || (this.seriesNeedsHelper && (!this.child || this.armedChild !== this.child))){
        if(!this.paused&&!this.blockedSeries.has(key)&&!this.helperDisabled){
          try {
            if(this.seriesNeedsHelper)await this.command('begin',this.config);
            else if(this.shown===0&&this.child)await this.command('end');
          } catch (error) { this.fail(error); throw error; }
        }
        this.persist();
      }
      const wantKeepAwake = Boolean(held && (activity.keepAwake === true || this.config.preventSleepDuringTasks === true));
      if (!this.helperDisabled && wantKeepAwake !== this.keepAwakeSent && (this.child || (wantKeepAwake && !this.helperFailed))) {
        try { await this.setKeepAwake(wantKeepAwake); }
        catch (error) { this.presentationError(error); }
      }
    }
    const presentation=JSON.stringify([this.config.compactWindowEnabled,this.config.allowDshHostControl,this.config.indicatorEnabled,this.config.cursorIndicatorEnabled,this.config.remoteIndicatorVisible,this.config.indicatorText,this.config.indicatorStopHint,this.config.desktopTarget==='fast',this.config.indicatorPosition,this.config.indicatorIdleMs,this.config.stopShortcut,this.config.physicalEscOnly,this.locale]);
    if (this.child && this.sentPresentation!==presentation) {
      await this.command((this.seriesNeedsHelper||this.shown>0)&&!this.paused&&!this.blockedSeries.has(this.seriesKey)?'begin':'configure', this.config);
      this.sentPresentation=presentation;
      this.sentShortcut = this.config.stopShortcut; this.sentCursorIndicator = this.config.cursorIndicatorEnabled;this.sentRemoteVisible=this.config.remoteIndicatorVisible;
    }
    if (this.config.previewToken !== this.previewToken) {
      this.previewToken = this.config.previewToken;
      if (!this.paused && this.active === 0 && !this.helperDisabled) {
        await this.command('preview', this.config);
        this.previewUntil = Math.max(this.previewUntil, Date.now() + 1800);
      }
    }
    if(this.config.progressPreviewToken!==this.progressPreviewToken){
      this.progressPreviewToken=this.config.progressPreviewToken;
      if(!this.helperDisabled&&this.progressPreviewToken>0)try {
        await this.command('progress',{enabled:true,preview:true,settings:this.config,remoteIndicatorVisible:this.config.remoteIndicatorVisible,progress:previewProgress(this.locale,this.displayBrand)});
        this.previewUntil = Date.now() + 60000;
      } catch(error) { this.presentationError(error); }
    }
    await this.syncHandoffFromFile();
  }
  syncHandoffFromFile(options = {}) {
    const pending = (this.handoffSyncing ?? Promise.resolve()).catch(() => {}).then(() => this.syncHandoffFromFileInner(options));
    this.handoffSyncing = pending;
    return pending.finally(() => {
      if (this.handoffSyncing === pending) this.handoffSyncing = null;
    });
  }
  async syncHandoffFromFileInner({ force = false } = {}) {
    if (this.closed || this.helperDisabled) return { ok: false, skipped: true };
    const file = this.resolveHandoffFile();
    if (!file) return { ok: true, skipped: true, changed: false };
    const clearIfSynced = async () => {
      this.handoffStatKey = '';
      this.cachedHandoff = null;
      this.handoffPendingForHelper = false;
      if (!this.handoffSyncedFromFile) return { ok: true, skipped: true, changed: false };
      this.handoffSyncedFromFile = false;
      this.handoffActive = false;
      this.lastSyncedHandoffSig = null;
      if (!this.hasLiveHelper()) return { ok: true, skipped: true, changed: false };
      try {
        const result = await this.sendHandoff({ active: false, state: 'idle', handoffId: '', revision: 0 });
        return { ok: true, changed: true, active: false, cleared: true, result };
      } catch (error) {
        this.presentationError(error);
        return { ok: false, error: error.message };
      }
    };
    const statKey = handoffStatVersionKey(file);
    if (!statKey) return clearIfSynced();
    if (force || statKey !== this.handoffStatKey || this.cachedHandoff === undefined) {
      try {
        const parsed = await readControl(file);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          this.handoffStatKey = statKey;
          this.cachedHandoff = null;
          this.handoffPendingForHelper = false;
          return { ok: true, skipped: true, changed: false };
        }
        this.cachedHandoff = parsed;
        this.handoffStatKey = statKey;
      } catch (error) {
        if (error?.code === 'ENOENT') return clearIfSynced();
        this.presentationError(error);
        return { ok: false, error: error.message };
      }
    }
    const snapshot = this.cachedHandoff;
    if (!snapshot) return { ok: true, skipped: true, changed: false };
    const state = typeof snapshot.state === 'string' && snapshot.state ? snapshot.state : 'idle';
    const revision = Number.isSafeInteger(snapshot.revision) ? snapshot.revision : 0;
    const handoffId = typeof snapshot.handoffId === 'string' && snapshot.handoffId
      ? snapshot.handoffId
      : (typeof snapshot.active?.handoffId === 'string' && snapshot.active.handoffId
        ? snapshot.active.handoffId
        : (typeof snapshot.current?.handoffId === 'string' ? snapshot.current.handoffId : ''));
    const isActive = Boolean(snapshot.active !== false && state !== 'idle' && state !== 'resolved');
    const overlayEnabled = this.config.progressOverlayEnabled !== false;
    const sig = JSON.stringify([state, revision, handoffId, isActive, overlayEnabled, this.locale]);

    if (!this.hasLiveHelper()) {
      this.handoffPendingForHelper = isActive;
      if (!isActive && this.handoffSyncedFromFile) {
        this.handoffSyncedFromFile = false;
        this.handoffActive = false;
        this.lastSyncedHandoffSig = sig;
      }
      return { ok: true, skipped: true, changed: false, waitingForHelper: isActive };
    }

    this.handoffPendingForHelper = false;
    if (!force && sig === this.lastSyncedHandoffSig) {
      return { ok: true, skipped: true, changed: false };
    }

    const child = this.child;
    if (isActive) {
      try {
        const result = await this.sendHandoff(snapshot);
        if (this.child === child) {
          this.handoffSyncedFromFile = true;
          this.lastSyncedHandoffSig = sig;
        }
        return { ok: true, changed: true, active: true, state, revision, result };
      } catch (error) {
        this.presentationError(error);
        return { ok: false, error: error.message };
      }
    }

    if (this.handoffSyncedFromFile || this.handoffActive) {
      try {
        const clearId = handoffId || (typeof snapshot.lastResolved?.handoffId === 'string' ? snapshot.lastResolved.handoffId : '');
        const result = await this.sendHandoff({
          active: false,
          state: 'idle',
          handoffId: clearId,
          revision,
        });
        if (this.child === child) {
          this.handoffSyncedFromFile = false;
          this.lastSyncedHandoffSig = sig;
        }
        return { ok: true, changed: true, active: false, cleared: true, state: 'idle', revision, result };
      } catch (error) {
        this.presentationError(error);
        return { ok: false, error: error.message };
      }
    }

    this.lastSyncedHandoffSig = sig;
    return { ok: true, skipped: true, changed: false };
  }
  handleHandoffAction(message) {
    if (!message || typeof message !== 'object') return false;
    const op = typeof message.op === 'string' ? message.op.trim().toLowerCase() : '';
    if (!HANDOFF_ACTION_OPS.has(op)) return false;
    const event = { kind: 'handoff-action' };
    if (typeof message.handoffId === 'string' && message.handoffId) event.handoffId = message.handoffId;
    if (Number.isSafeInteger(message.revision) && message.revision >= 0) event.revision = message.revision;
    event.op = op;
    event.source = typeof message.source === 'string' && message.source.trim() ? message.source.trim() : 'native_overlay';
    if (typeof message.sessionId === 'string' && message.sessionId) event.sessionId = message.sessionId;
    if (typeof message.reason === 'string' && message.reason) event.reason = message.reason;
    // Always forward normalized overlay actions (including soft-pause) to onHandoffAction;
    // the native helper also writes atomic handoff-inbox/pause-*.json files for out-of-band delivery.
    if (typeof this.onHandoffAction === 'function') {
      try {
        const maybePromise = this.onHandoffAction(event);
        if (maybePromise && typeof maybePromise.catch === 'function') {
          maybePromise.catch(error => this.presentationError(error));
        }
      } catch (error) {
        this.presentationError(error);
      }
    }
    return true;
  }
  // Ensure the native helper is running before the first foreground input borrow
  // so composing() can inspect WM_IME_CONTROL and modern Chinese IME candidate windows.
  async ensureStartedForComposing(options = {}) {
    if (this.closed || this.helperDisabled || this.paused || this.helperFailed) return false;
    if (this.hasLiveHelper() && !this.starting) return true;
    const rawTimeout = typeof options === 'number' ? options : options?.timeoutMs;
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.trunc(rawTimeout) : COMPOSING_START_TIMEOUT_MS;
    let pending;
    try {
      pending = this.start();
    } catch {
      return false;
    }
    const settled = Promise.resolve(pending).then(
      () => {
        if (!this.closed) this.scheduleHelperIdle();
        return this.hasLiveHelper() && !this.closed;
      },
      () => false
    );
    let timer;
    try {
      const timedOut = new Promise(resolve => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      });
      return await Promise.race([settled, timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }
  // The helper's Windows process id, which the backend watches during input.
  // Under WSL the child's own pid is that of the interop process (#79).
  get helperProcessId() { return this.child ? (this.helperPid || this.child.pid || 0) : 0; }
  // Read on-demand IME composition and keyboard timing state (no key content)
  // from the stop listener helper. Null while the helper is not running unless
  // ensureStarted is set.
  async inputState({ ensureStarted = false, timeoutMs } = {}) {
    if (this.helperDisabled) return null;
    if (!this.hasLiveHelper() || this.starting) {
      if (!ensureStarted) return null;
      const ready = await this.ensureStartedForComposing(timeoutMs !== undefined ? { timeoutMs } : undefined);
      if (!ready) return null;
    }
    try {
      const res = await this.command('input_state');
      const rawAge = Number(res?.lastUserKeyAgeMs);
      const rawUptime = Number(res?.helperUptimeMs);
      return {
        composing: res?.composing === true,
        lastUserKeyAgeMs: Number.isFinite(rawAge) && rawAge >= 0 ? rawAge : null,
        helperUptimeMs: Number.isFinite(rawUptime) && rawUptime >= 0 ? rawUptime : null,
      };
    } catch {
      return null;
    }
  }
  // Whether the user is in the middle of input-method text (pinyin typed, not
  // committed yet), from the stop listener's keyboard hook and candidate window
  // detection. Null while the helper is not running unless ensureStarted is set.
  async composing({ ensureStarted = false, timeoutMs } = {}) {
    const state = await this.inputState({ ensureStarted, timeoutMs });
    return state === null ? null : state.composing === true;
  }
  // A quiet lease (browser-lane calls) checks the stopped state and counts as an
  // action in progress, but neither shows the indicator nor arms the stop keys.
  // Quiet calls send no real input, so they need no stop listener: when the
  // listener failed (it did not start, or it exited), they keep working and
  // only real input stays refused. A stop by the user refuses everything (#79).
  async begin({ quiet = false } = {}) {
    const refuses = message => !(quiet && message !== STOPPED);
    if (!quiet) this.pendingForegroundCount++;
    let pendingReleased = false;
    const releasePendingForeground = () => {
      if (!quiet && !pendingReleased) {
        pendingReleased = true;
        this.pendingForegroundCount = Math.max(0, this.pendingForegroundCount - 1);
      }
    };
    try {
      // A read that found the helper failing has paused the series; the checks
      // below then decide.
      try { await this.sync(); } catch (error) { this.presentationError(error); }
      if(this.seriesHeld&&this.blockedSeries.has(this.seriesKey)&&refuses(this.blockedSeries.get(this.seriesKey)))throw new Error(this.blockedSeries.get(this.seriesKey));
      if(this.paused&&!this.activityFile&&this.active===0) {
        if (this.standaloneStopPolicy && this.standaloneStopped) {
          // Standalone MCP has no reliable host turn boundary: NEVER auto-resume on next tools/call or 30s timeout.
          this.checkStandaloneResumeFile();
        } else {
          const userStopped = this.pauseMessage === STOPPED;
          const reported = this.stopReported === true;
          if(userStopped) { this.stopReported=true; this.persist('stop-reported'); }
          if(!userStopped || (reported && Date.now()-(this.stoppedAt??0)>=30000))await this.resumeOperation();
        }
      }
      if (this.paused&&refuses(this.pauseMessage)) throw new Error(this.pauseMessage);
      if (this.closed) throw new Error('COMPUTER_USE_STOPPING');
      this.active++; if (!quiet) this.shown++;
      releasePendingForeground();
    } catch (error) {
      releasePendingForeground();
      throw error;
    }
    this.scheduleHelperIdle();
    try { if (!quiet&&!this.helperDisabled&&(!this.child||this.armedChild!==this.child)) {
      try { await this.command('begin', this.config); this.sentShortcut = this.config.stopShortcut; this.sentCursorIndicator = this.config.cursorIndicatorEnabled;this.sentRemoteVisible=this.config.remoteIndicatorVisible; }
      catch (error) { this.fail(error); throw new Error(this.paused ? this.pauseMessage : error.message); }
      if (!this.paused && this.handoffPendingForHelper) {
        await this.syncHandoffFromFile().catch(error => this.presentationError(error));
      }
    }
    if (this.paused&&refuses(this.pauseMessage)) throw new Error(this.pauseMessage);
    this.persist(null, { async: true });
    } catch(error) { this.active=Math.max(0,this.active-1);if(!quiet)this.shown=Math.max(0,this.shown-1);this.persist(null, { async: !this.paused });this.scheduleHelperIdle();throw error; }
  }
  async end({ quiet = false } = {}) {
    this.active = Math.max(0, this.active - 1); if (!quiet) this.shown = Math.max(0, this.shown - 1);
    const criticalStop = this.paused === true;
    this.persist(criticalStop ? 'stopped-by-user' : null, { async: !criticalStop });
    if (!quiet && this.shown === 0 && !this.seriesNeedsHelper&&this.child && !this.paused) {
      const endParams = this.standaloneImmediateDisarm ? { immediateDisarm: true } : {};
      await this.command('end', endParams).catch(error => this.fail(error));
    }
    if (!criticalStop && this.active === 0) await this.flushStateWriteAsync();
    this.scheduleHelperIdle();
  }
  fail(error, { localOnly = false, fromHelper = false, reason = 'user' } = {}) {
    if (this.closed || this.paused) return;
    this.standaloneBurstKeepAlive = false;
    this.armedChild = null;
    this.paused = true;
    const key=this.syncKey??this.seriesKey;
    // Preserve the identity of the last actual hotkey event, including after
    // resume and subsequent helper failures change the current blocked series.
    if(error?.message === STOPPED){
      this.stoppedAt=Date.now();
      this.stopEventSeriesKey=key;
      this.stopReported=false;
      if (this.standaloneStopPolicy) {
        this.standaloneStopped = true;
        this.standaloneStopReason = String(reason || 'stopped');
      }
    }
    this.stoppedSeriesKey=key;
    this.pauseMessage = error?.message === STOPPED ? STOPPED : `COMPUTER_USE_PAUSED: ${error?.message ?? error}. Desktop input is paused for this series (reading the screen and browser-lane calls still work). Do not retry desktop input in this turn; the next user turn reconnects automatically.`;
    if(key!==null){
      this.blockedSeries.set(key,this.pauseMessage);
      if(this.blockedSeries.size>MAX_BLOCKED_SERIES)this.blockedSeries.delete(this.blockedSeries.keys().next().value);
    }
    this.persist(String(error?.message ?? error));
    // This also covers a control-file or presentation failure while input runs.
    // Never echo a global broadcast stop back when C# already originated the stop,
    // and never broadcast StopBus on a local-only standalone stop.
    if (this.child) {
      if (fromHelper) {
        this.child.stdin.write(serializeJsonLine({ command: 'cancel_input' }), () => {});
      } else {
        const broadcast = !(localOnly || this.standaloneMode);
        this.child.stdin.write(
          serializeJsonLine({ command: 'cancel_input' }) +
          serializeJsonLine({ command: 'stop', broadcast, reason: String(reason || 'user') }),
          () => {},
        );
      }
    }
    this.onStop(new Error(this.pauseMessage));
  }
  async sendHandoff(payload = {}) {
    if (this.closed || this.helperDisabled) return { ok: false, skipped: true };
    const overlayEnabled = this.config.progressOverlayEnabled !== false;
    const isActive = Boolean(payload?.active !== false && payload?.state && !['idle', 'resolved'].includes(payload.state));
    this.handoffActive = isActive;
    // Never force-spawn the desktop overlay when the user disabled progressOverlayEnabled.
    if (!overlayEnabled && !this.child) return { ok: true, skipped: true };
    return this.command('handoff', {
      ...payload,
      locale: this.locale,
      overlayEnabled
    });
  }
  async setKeepAwake(enabled) {
    const want = Boolean(enabled);
    if (this.closed || this.helperDisabled) {
      this.keepAwakeSent = false;
      return { ok: false, skipped: true };
    }
    if (!want && !this.keepAwakeSent) return { ok: true, skipped: true };
    if (!want && !this.child) {
      this.keepAwakeSent = false;
      return { ok: true, skipped: true };
    }
    const res = await this.command('power_keep_awake', { enabled: want });
    this.keepAwakeSent = want;
    return res;
  }
  killHelper(error, child = this.child, { failIfActive = true } = {}) {
    if (!child) return;
    const current = this.child === child;
    if (current) {
      this.child = null;
      this.armedChild = null;
      this.helperPid = 0;
      this.sentProgress = undefined;
      this.sentPresentation = undefined;
      this.keepAwakeSent = false;
      this.handoffActive = false;
      this.lastSyncedHandoffSig = null;
      this.handoffSyncedFromFile = false;
      this.handoffPendingForHelper = false;
      this.helperFailed = true;
    }
    for (const [id,pending] of this.waiters) {
      if (pending.child !== child) continue;
      clearTimeout(pending.timer);
      this.waiters.delete(id);
      pending.reject(error);
    }
    if (child.exitCode === null && child.signalCode === null) child.kill();
    if (current && !this.closed && failIfActive) {
      if (this.shown > 0 || this.seriesIndicator) this.fail(error);
      else this.presentationError(error);
    }
  }
  async start() {
    if (this.starting) return this.starting;
    if (this.child) return;
    this.starting = new Promise((resolve, reject) => {
      let diagnostic = '', ready = false;
      this.helperPid = 0;
      const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', windowsScript(helperScript), '-CancelEvent', this.eventName];
      if (this.testMode) args.push('-TestMode');
      const helperEnv={...process.env};delete helperEnv.WCU_APPROVAL_SECRET;delete helperEnv.WCU_APPROVAL_LEDGER;
      const child = this.child = spawn(this.powershell, args, { cwd: WORK_DIR, env:windowsEnv(helperEnv,Object.keys(helperEnv).filter(name=>name.startsWith('WCU_'))), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const startupFailure = error => {
        clearTimeout(deadline);
        reject(error);
        this.killHelper(error, child, { failIfActive: false });
      };
      const deadline = setTimeout(() => startupFailure(new Error('Takeover stop listener startup timed out')), 15000);
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-6000); });
      const output = new RpcFramer({
        allowHeaders: false, maxBytes: 4*1024*1024,
        onError: error => {
          if (/size limit/.test(error.message)) {
            if (!ready) startupFailure(error);
            else this.killHelper(error, child);
          }
        },
        onMessage: message => {
          if (this.child !== child || !message || typeof message !== 'object') return;
          if (message.kind === 'ready') {
            if (message.hookActive !== true) { startupFailure(Error('Takeover stop listener is not ready')); return; }
            ready = true; this.helperFailed=false;this.helperPid = Number.isSafeInteger(message.pid) && message.pid > 0 ? message.pid : 0; clearTimeout(deadline); resolve(); }
          else if (message.kind === 'stopped') {
            const isLocal = message.localOnly === true || this.standaloneStopPolicy;
            const stopReason = typeof message.reason === 'string' && message.reason ? message.reason : 'stopped';
            this.fail(new Error(STOPPED), { localOnly: isLocal, fromHelper: true, reason: stopReason });
            this.scheduleStandaloneStoppedOverlay();
          }
          else if (message.kind === 'handoff-action') {
            this.handleHandoffAction(message);
          }
          else if (message.kind === 'progress-layout') {
            if(this.layoutFile){const entry={id:randomUUID(),patch:message.patch,base:message.base};this.layoutWrite=this.layoutWrite.then(()=>atomicJsonAsync(this.layoutFile,entry)).catch(error=>{process.stderr.write('Overlay settings sync failed: '+error.message+'\n');});}
          }
          else {
            const pending = this.waiters.get(message.id); if (!pending || pending.child !== child) return;
            clearTimeout(pending.timer); this.waiters.delete(message.id);
            if (message.ok && pending.command === 'begin' && !this.paused && !this.closed) this.armedChild = child;
            if (!message.ok && pending.command === 'begin') {
              const error = new Error(message.error || 'Takeover stop listener did not acknowledge arming');
              pending.reject(error);
              this.killHelper(error,child);
              return;
            }
            Promise.resolve(this.layoutWrite).then(() => {
              if (message.ok && this.child === child) pending.resolve(message);
              else pending.reject(new Error(message.error || 'Takeover stop listener disconnected'));
            });
          }
        },
      });
      child.stdout.on('data', chunk => { if (this.child === child) output.push(chunk); });
      let handledDeath=false;
      const died = error => {
        if(handledDeath)return;handledDeath=true;
        clearTimeout(deadline);
        const failure = error ?? new Error(`Takeover stop listener exited${diagnostic ? ': ' + diagnostic : ''}`);
        if (!ready) reject(failure);
        this.killHelper(failure, child, { failIfActive: ready });
      };
      child.once('error', died); child.once('exit', () => died());
      child.stdin.on('error', () => {});
    }).finally(() => { this.starting = null; });
    return this.starting;
  }
  // Every command that draws text carries the words in the overlay's language,
  // and an unchanged default banner text follows that language (#74).
  setDisplayBrand(brand) {
    if (!brand || typeof brand !== 'object') return;
    this.displayBrand = brand;
    this.sentPresentation = undefined;
    this.sentProgress = undefined;
  }
  withWords(command, params) {
    if (command === 'handoff') {
      return { ...params, strings: { ...helperStrings(this.locale, this.displayBrand), ...handoffStrings(this.locale) } };
    }
    if (!['begin', 'configure', 'preview', 'progress'].includes(command)) return params;
    const sent = { ...params, strings: helperStrings(this.locale, this.displayBrand) };
    if (command !== 'progress') {
      sent.indicatorText = indicatorText(params.indicatorText, this.locale, this.displayBrand);
      // Under Foreground DSH moves the real pointer, so the Windows pointer
      // itself takes DSH's shape; Less disruption keeps the user's own.
      sent.replaceCursor = this.config.cursorIndicatorEnabled !== false && this.config.desktopTarget === 'fast';
      // DSH's window shrinks only on this desktop (not for a virtual machine).
      const hostPid = Number(process.env.WCU_HOST_UI_PID) || 0;
      sent.compactWindow = this.compactWindowWanted;
      if (hostPid > 0) { sent.hostWindowPid = hostPid; sent.hostWindowImage = process.env.WCU_HOST_UI_EXE ?? ''; }
    }
    return sent;
  }
  async command(command, params = {}) {
    if(this.closed&&command!=='close')throw Error('COMPUTER_USE_STOPPING');
    if (command !== 'close') await this.start();
    const child = this.child;
    if (!child || (this.closed && command !== 'close')) throw Error('Takeover stop listener is not available');
    if (['begin','end','resume','close'].includes(command)) this.armedChild = null;
    params = this.withWords(command, params);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const failIfActive = command !== 'resume' && command !== 'close';
      const timer = setTimeout(() => this.killHelper(new Error(`Takeover ${command} timed out`), child, { failIfActive }), 5000);
      this.waiters.set(id, { resolve, reject, timer, child, command });
      try {
        child.stdin.write(serializeJsonLine({ ...params, id, command }), error => {
          if (error) this.killHelper(error, child, { failIfActive });
        });
      } catch (error) { this.killHelper(error, child, { failIfActive }); }
    });
  }
  async close() {
    this.closed = true; this.standaloneBurstKeepAlive = false; clearTimeout(this.poll); clearTimeout(this.idleTimer); clearTimeout(this.standaloneLingerTimer); this.standaloneLingerTimer = null;
    const child = this.child;
    if (child) {
      if (!this.starting) {
        if (this.keepAwakeSent) {
          this.keepAwakeSent = false;
          try { child.stdin.write(serializeJsonLine({ command: 'power_keep_awake', enabled: false }), () => {}); } catch {}
        }
        let timer;
        const exited = new Promise(resolve => child.once('close',resolve));
        const stopping = this.command('close').catch(() => {}).finally(() => child.stdin.end()).then(() => exited);
        await Promise.race([stopping,new Promise(resolve => { timer=setTimeout(resolve,1000); })]);
        clearTimeout(timer);
      }
      this.killHelper(new Error('Computer Use is shutting down'), child, { failIfActive: false });
    }
    await this.layoutWrite;
    await this.flushStateWriteAsync();
    this.flushStateWriteSync();
  }
}
