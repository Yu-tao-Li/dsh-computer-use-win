// Wave 6 Soak S3 — Cross-Lane Artifact Ledger, Soft Hibernation,
// Concurrent Disk CAS & Privacy Curtain Soak Suite.
//
// CLI:
//   node test/wave6/soak-s3-cross-lane-artifacts.mjs [--mode=quick|deep|nightly] [--rounds=N]
//     [--hibernation-rounds=N] [--cas-ops=N] [--report=<path>] [--timeseries=<path>]
//
// Zero foreground focus theft, zero external network, zero console window flash,
// isolated private controlDir per loop via makePrivateTemp.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  lstatSync,
  openSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  ARTIFACT_ERROR_CODES,
  ARTIFACT_FULL_HASH_MAX_BYTES,
  ARTIFACT_HASH_SCOPES,
  ARTIFACT_ID_RE,
  ARTIFACT_REF_PREFIX,
  ARTIFACT_SAMPLE_CHUNK_BYTES,
  VALID_SOURCE_LANES,
  createArtifactBridge,
  formatArtifactAnchorToken,
  snapshotFileSignature,
} from '../../mcp/artifact-bridge.mjs';
import { BrowserLane } from '../../mcp/browser.mjs';
import { buildDesktopV7, createCrossLaneLoopGuard } from '../../mcp/cross-lane-guard.mjs';
import {
  HANDOFF_ROUTE,
  PRIVACY_CURTAIN_ERROR,
  createHandoffHttpHandler,
  createHandoffStore,
  readPrivacyCurtain,
  writeHandoffInboxAction,
} from '../../mcp/handoff-store.mjs';
import {
  SPILL_QUOTA_DEFAULTS,
  TreeDeltas,
  budgetTree,
  bytesOf,
  spill,
  sweepSpillDir,
} from '../../mcp/observation-budget.mjs';
import { atomicJson } from '../../mcp/takeover.mjs';
import { McpTestClient } from '../mcp-test-client.mjs';
import { makePrivateTemp } from '../private-temp.mjs';
import {
  aggregateGateResults,
  assertNoOrphanProcesses,
  createProcessGuard,
  createTelemetrySession,
  evaluateResourceBudgets,
  isProcessAlive,
  killProcessTree,
  resolveGitSha,
  sampleProcess,
  scaleTimeout,
  summarizeProcessSeries,
  waitUntil,
} from './telemetry.mjs';

const SELF_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SELF_PATH), '..', '..');
const SERVER_PATH = path.join(REPO_ROOT, 'mcp', 'server.mjs');
const TOOL_PREFIX = 'windows_computer_use_';
const BUSY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const WORKER_RESULT_MARKER = 'LOOPB_WORKER_RESULT:';

const PRESETS = Object.freeze({
  quick: Object.freeze({
    rounds: 30,
    hibernationRounds: 4,
    casOps: 160,
  }),
  deep: Object.freeze({
    rounds: 60,
    hibernationRounds: 12,
    casOps: 400,
  }),
  nightly: Object.freeze({
    rounds: 240,
    hibernationRounds: 48,
    casOps: 1600,
  }),
});

function envBudget(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function buildLoopBudgets(mode) {
  const isNightly = mode === 'nightly';
  const isDeep = mode === 'deep';
  return Object.freeze({
    loopA: Object.freeze({
      maxPeakRssMb: envBudget('WCU_SOAK_S3_LOOPA_MAX_PEAK_RSS_MB', 384),
      maxPeakPrivateMb: envBudget('WCU_SOAK_S3_LOOPA_MAX_PEAK_PRIVATE_MB', 384),
      maxTheilSenPrivateMbPer100Ops: envBudget('WCU_SOAK_S3_LOOPA_MAX_SLOPE', isNightly ? 5 : isDeep ? 28 : 35),
      maxTailMedianDeltaMb: envBudget('WCU_SOAK_S3_LOOPA_MAX_TAIL_DELTA_MB', 25),
      maxHandleDelta: envBudget('WCU_SOAK_S3_LOOPA_MAX_HANDLE_DELTA', 80),
      maxSteadyHandleDelta: envBudget('WCU_SOAK_S3_LOOPA_MAX_STEADY_HANDLE_DELTA', 40),
      maxSteadyGdiDelta: envBudget('WCU_SOAK_S3_LOOPA_MAX_STEADY_GDI', 10),
      maxSteadyUserDelta: envBudget('WCU_SOAK_S3_LOOPA_MAX_STEADY_USER', 10),
    }),
    loopBWorkers: Object.freeze({
      maxPeakRssMb: envBudget('WCU_SOAK_S3_LOOPB_WORKERS_MAX_PEAK_RSS_MB', 512),
      maxPeakPrivateMb: envBudget('WCU_SOAK_S3_LOOPB_WORKERS_MAX_PEAK_PRIVATE_MB', 512),
      maxTailMedianDeltaMb: envBudget('WCU_SOAK_S3_LOOPB_WORKERS_MAX_TAIL_DELTA_MB', 45),
      maxPeakHandleCount: envBudget('WCU_SOAK_S3_LOOPB_WORKERS_MAX_PEAK_HANDLES', 1500),
      maxHandleDelta: envBudget('WCU_SOAK_S3_LOOPB_WORKERS_MAX_HANDLE_DELTA', 300),
      maxSteadyHandleDelta: envBudget('WCU_SOAK_S3_LOOPB_WORKERS_MAX_STEADY_HANDLE_DELTA', 200),
      maxSteadyGdiDelta: envBudget('WCU_SOAK_S3_LOOPB_WORKERS_MAX_STEADY_GDI', 15),
      maxSteadyUserDelta: envBudget('WCU_SOAK_S3_LOOPB_WORKERS_MAX_STEADY_USER', 15),
    }),
    loopBCoordinator: Object.freeze({
      maxPeakRssMb: envBudget('WCU_SOAK_S3_LOOPB_COORD_MAX_PEAK_RSS_MB', 384),
      maxPeakPrivateMb: envBudget('WCU_SOAK_S3_LOOPB_COORD_MAX_PEAK_PRIVATE_MB', 384),
      maxTailMedianDeltaMb: envBudget('WCU_SOAK_S3_LOOPB_COORD_MAX_TAIL_DELTA_MB', 30),
      maxSteadyHandleDelta: envBudget('WCU_SOAK_S3_LOOPB_COORD_MAX_STEADY_HANDLE_DELTA', 80),
      maxSteadyGdiDelta: envBudget('WCU_SOAK_S3_LOOPB_COORD_MAX_STEADY_GDI', 10),
      maxSteadyUserDelta: envBudget('WCU_SOAK_S3_LOOPB_COORD_MAX_STEADY_USER', 10),
    }),
    loopCMcpNode: Object.freeze({
      maxPeakRssMb: envBudget('WCU_SOAK_S3_LOOPC_NODE_MAX_PEAK_RSS_MB', 320),
      maxPeakPrivateMb: envBudget('WCU_SOAK_S3_LOOPC_NODE_MAX_PEAK_PRIVATE_MB', 256),
      maxTheilSenPrivateMbPer100Ops: envBudget('WCU_SOAK_S3_LOOPC_NODE_MAX_SLOPE', isNightly ? 5 : isDeep ? 28 : 35),
      maxTailMedianDeltaMb: envBudget('WCU_SOAK_S3_LOOPC_NODE_MAX_TAIL_DELTA_MB', isNightly ? 15 : 12),
      maxSteadyHandleDelta: envBudget('WCU_SOAK_S3_LOOPC_NODE_MAX_STEADY_HANDLE_DELTA', 40),
      maxHandleDelta: envBudget('WCU_SOAK_S3_LOOPC_NODE_MAX_HANDLE_DELTA', 80),
      maxSteadyGdiDelta: envBudget('WCU_SOAK_S3_LOOPC_NODE_MAX_STEADY_GDI', 10),
      maxSteadyUserDelta: envBudget('WCU_SOAK_S3_LOOPC_NODE_MAX_STEADY_USER', 10),
    }),
    loopCMcpTree: Object.freeze({
      maxPeakRssMb: envBudget('WCU_SOAK_S3_LOOPC_TREE_MAX_PEAK_RSS_MB', 640),
      maxPeakPrivateMb: envBudget('WCU_SOAK_S3_LOOPC_TREE_MAX_PEAK_PRIVATE_MB', 512),
      maxTailMedianDeltaMb: envBudget('WCU_SOAK_S3_LOOPC_TREE_MAX_TAIL_DELTA_MB', 48),
      maxSteadyHandleDelta: envBudget('WCU_SOAK_S3_LOOPC_TREE_MAX_STEADY_HANDLE_DELTA', 120),
      maxHandleDelta: envBudget('WCU_SOAK_S3_LOOPC_TREE_MAX_HANDLE_DELTA', 200),
      maxSteadyGdiDelta: envBudget('WCU_SOAK_S3_LOOPC_TREE_MAX_STEADY_GDI', 20),
      maxSteadyUserDelta: envBudget('WCU_SOAK_S3_LOOPC_TREE_MAX_STEADY_USER', 20),
    }),
    loopD: Object.freeze({
      maxPeakRssMb: envBudget('WCU_SOAK_S3_LOOPD_MAX_PEAK_RSS_MB', 640),
      maxPeakPrivateMb: envBudget('WCU_SOAK_S3_LOOPD_MAX_PEAK_PRIVATE_MB', 512),
      maxTheilSenPrivateMbPer100Ops: envBudget('WCU_SOAK_S3_LOOPD_MAX_SLOPE', isNightly ? 5 : isDeep ? 28 : 35),
      maxTailMedianDeltaMb: envBudget('WCU_SOAK_S3_LOOPD_MAX_TAIL_DELTA_MB', 30),
      maxSteadyHandleDelta: envBudget('WCU_SOAK_S3_LOOPD_MAX_STEADY_HANDLE_DELTA', 60),
      maxHandleDelta: envBudget('WCU_SOAK_S3_LOOPD_MAX_HANDLE_DELTA', 120),
      maxSteadyGdiDelta: envBudget('WCU_SOAK_S3_LOOPD_MAX_STEADY_GDI', 15),
      maxSteadyUserDelta: envBudget('WCU_SOAK_S3_LOOPD_MAX_STEADY_USER', 15),
    }),
  });
}

// ============================================================================
// CLI & General Helpers
// ============================================================================

function parseCliArgs(argv) {
  const opts = {
    mode: 'quick',
    rounds: null,
    hibernationRounds: null,
    casOps: null,
    report: null,
    timeseries: null,
    worker: null,
    workerId: null,
    controlDir: null,
    allowedDir: null,
    handoffUrl: null,
    ops: null,
    sessionId: null,
  };

  const readVal = (i, flag, eqVal) => {
    if (eqVal !== undefined) return { value: eqVal, next: i };
    const nextVal = argv[i + 1];
    if (nextVal === undefined) {
      throw new Error(`Missing value for CLI flag ${flag}`);
    }
    return { value: nextVal, next: i + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (!raw.startsWith('--')) continue;
    const eq = raw.indexOf('=');
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const eqVal = eq >= 0 ? raw.slice(eq + 1) : undefined;

    if (flag === '--mode') {
      const { value, next } = readVal(i, flag, eqVal);
      i = next;
      const normalized = String(value).trim().toLowerCase();
      if (!Object.hasOwn(PRESETS, normalized)) {
        throw new Error(`Unsupported --mode="${value}". Expected "quick", "deep", or "nightly".`);
      }
      opts.mode = normalized;
    } else if (flag === '--help' || raw === '-h') {
      console.log(
        'Usage: node test/wave6/soak-s3-cross-lane-artifacts.mjs [--mode=quick|deep|nightly] [--rounds=N] [--hibernation-rounds=N] [--cas-ops=N] [--report=<path>] [--timeseries=<path>]',
      );
      process.exit(0);
    } else if (flag === '--rounds') {
      const { value, next } = readVal(i, flag, eqVal);
      i = next;
      const n = Number.parseInt(value, 10);
      if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid --rounds="${value}"`);
      opts.rounds = n;
    } else if (flag === '--hibernation-rounds') {
      const { value, next } = readVal(i, flag, eqVal);
      i = next;
      const n = Number.parseInt(value, 10);
      if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid --hibernation-rounds="${value}"`);
      opts.hibernationRounds = n;
    } else if (flag === '--cas-ops') {
      const { value, next } = readVal(i, flag, eqVal);
      i = next;
      const n = Number.parseInt(value, 10);
      if (!Number.isInteger(n) || n < 2) throw new Error(`Invalid --cas-ops="${value}"`);
      opts.casOps = n;
    } else if (flag === '--report') {
      const { value, next } = readVal(i, flag, eqVal);
      i = next;
      opts.report = path.resolve(value);
    } else if (flag === '--timeseries') {
      const { value, next } = readVal(i, flag, eqVal);
      i = next;
      opts.timeseries = path.resolve(value);
    } else if (flag === '--worker') {
      const { value, next } = readVal(i, flag, eqVal);
      i = next;
      opts.worker = value;
    } else if (flag === '--worker-id') {
      const { value, next } = readVal(i, flag, eqVal);
      i = next;
      opts.workerId = value;
    } else if (flag === '--control-dir') {
      const { value, next } = readVal(i, flag, eqVal);
      i = next;
      opts.controlDir = value;
    } else if (flag === '--allowed-dir') {
      const { value, next } = readVal(i, flag, eqVal);
      i = next;
      opts.allowedDir = value;
    } else if (flag === '--handoff-url') {
      const { value, next } = readVal(i, flag, eqVal);
      i = next;
      opts.handoffUrl = value;
    } else if (flag === '--ops') {
      const { value, next } = readVal(i, flag, eqVal);
      i = next;
      const n = Number.parseInt(value, 10);
      if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid --ops="${value}"`);
      opts.ops = n;
    } else if (flag === '--session-id') {
      const { value, next } = readVal(i, flag, eqVal);
      i = next;
      opts.sessionId = value;
    }
  }

  const preset = PRESETS[opts.mode];
  opts.rounds = opts.rounds ?? preset.rounds;
  opts.hibernationRounds = opts.hibernationRounds ?? preset.hibernationRounds;
  opts.casOps = opts.casOps ?? preset.casOps;
  return opts;
}

function getGitSha() {
  return resolveGitSha(REPO_ROOT);
}

function assertThrowsCode(fn, expectedCode, label) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error, `Expected error ${expectedCode} (${label}), but succeeded.`);
  assert.equal(
    caught.code,
    expectedCode,
    `Expected code ${expectedCode} (${label}), got ${caught.code}: ${caught.message}`,
  );
  return caught;
}

async function readTextWithBusyRetry(filePath, { maxAttempts = 8, baseDelayMs = 15 } = {}) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const text = await readFile(filePath, 'utf8');
      return { ok: true, text };
    } catch (err) {
      if (err?.code === 'ENOENT') return { ok: false, reason: 'enoent', error: err };
      if (BUSY_CODES.has(err?.code)) {
        if (attempt + 1 < maxAttempts) {
          await delay(Math.min(120, baseDelayMs * (attempt + 1)));
          continue;
        }
        return { ok: false, reason: 'busy_exhausted', error: err };
      }
      return { ok: false, reason: 'io_error', error: err };
    }
  }
  return { ok: false, reason: 'busy_exhausted', error: new Error('Busy retry exhausted') };
}

async function readJsonWithBusyRetry(filePath, opts = {}) {
  const res = await readTextWithBusyRetry(filePath, opts);
  if (!res.ok) return res;
  try {
    return { ok: true, value: JSON.parse(res.text), raw: res.text };
  } catch (err) {
    return { ok: false, reason: 'corrupt_json', error: err, raw: res.text };
  }
}

async function listTmpFiles(dir, prefix = '') {
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  return names.filter(name => {
    if (!name.endsWith('.tmp')) return false;
    if (!prefix) return true;
    return name.startsWith(prefix) || name.startsWith(`.${prefix}`);
  });
}

function parsePrimaryJson(mcpResult) {
  assert.ok(mcpResult && Array.isArray(mcpResult.content), `Invalid MCP response: ${JSON.stringify(mcpResult)}`);
  for (const part of mcpResult.content) {
    if (part?.type !== 'text' || typeof part.text !== 'string') continue;
    const trimmed = part.text.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) continue;
    try {
      return JSON.parse(trimmed);
    } catch {
      // Try next text block.
    }
  }
  throw new Error(`No JSON block found in MCP response: ${JSON.stringify(mcpResult)}`);
}

function extractMcpText(mcpResult) {
  if (!mcpResult || !Array.isArray(mcpResult.content)) return '';
  return mcpResult.content
    .filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n');
}

function buildIsolatedServerEnv({
  controlDir,
  configFile,
  stateFile,
  localDir,
  hibernatePollMs = 50,
  handoffFocusPollMs = 80,
}) {
  const env = { ...process.env };
  const stripKeys = [
    'WCU_ACTIVITY_FILE',
    'WCU_LAYOUT_FILE',
    'WCU_BACKGROUND_FILE',
    'WCU_BACKGROUND_DESKTOP',
    'WCU_HANDOFF_FILE',
    'WCU_APPROVAL_LEDGER',
    'WCU_APPROVAL_SECRET',
    'WCU_EVICT_BROWSER_FILE',
    'WCU_HOST_UI_PID',
    'WCU_BROWSER_EXTENSION_PIPE',
    'WCU_BROWSER_PROFILE',
    'WCU_SETTINGS_JSON',
    'WCU_DSH_HOST',
  ];
  for (const key of stripKeys) delete env[key];

  return {
    ...env,
    NODE_ENV: 'test',
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_COMPUTER_USE_ENABLED: '1',
    WCU_BROWSER_ENABLED: '0',
    WCU_BROWSER_LANE: 'off',
    WCU_IMAGE_MODE: 'file',
    WCU_CONTROL_DIR: controlDir,
    WCU_CONFIG_FILE: configFile,
    WCU_STATE_FILE: stateFile,
    WCU_HIBERNATE_POLL_MS: String(hibernatePollMs),
    WCU_HANDOFF_FOCUS_POLL_MS: String(handoffFocusPollMs),
    LOCALAPPDATA: localDir,
  };
}

async function closeMcpClient(client, sampler = null) {
  if (!client?.child) return;
  const child = client.child;
  try {
    child.stdin?.end?.();
  } catch {}
  const deadline = performance.now() + scaleTimeout(3000);
  while (child.exitCode === null && child.signalCode === null && performance.now() < deadline) {
    await delay(30);
  }
  if (child.exitCode === null && child.signalCode === null) {
    await killProcessTree(child, {
      gracefulMs: 500,
      waitExitMs: scaleTimeout(5000),
      sampler,
    });
  } else if (child.pid) {
    // Ensure any stray descendant (e.g. PowerShell UIA worker) is completely gone.
    await killProcessTree(child.pid, {
      gracefulMs: 0,
      waitExitMs: scaleTimeout(3000),
      sampler,
    });
  }
}

async function findBackendPowerShellPids(mcpPid, sampler) {
  const snap = await sampler.sampleTree([mcpPid], { excludeSampler: true, includeChildren: true });
  return {
    snap,
    psPids: snap.processes
      .filter(p => !p.isRoot && /(?:powershell|pwsh)/i.test(p.name))
      .map(p => p.pid),
  };
}

function createBoundaryFile(filePath, sizeBytes, headTag, tailTag) {
  const headBuf = Buffer.from(headTag, 'utf8');
  const tailBuf = Buffer.from(tailTag, 'utf8');
  const fd = openSync(filePath, 'w');
  try {
    writeSync(fd, headBuf, 0, headBuf.length, 0);
    truncateSync(filePath, sizeBytes);
    const tailOffset = Math.max(headBuf.length, sizeBytes - tailBuf.length);
    writeSync(fd, tailBuf, 0, tailBuf.length, tailOffset);
  } finally {
    closeSync(fd);
  }
}

function buildOversizedDesktopTree(round, { groups = 14, itemsPerGroup = 18 } = {}) {
  const children = [];
  for (let g = 0; g < groups; g++) {
    const rowChildren = [];
    for (let i = 0; i < itemsPerGroup; i++) {
      const id = `r${round}_g${g}_i${i}`;
      rowChildren.push({
        id: `${id}_lbl`,
        controlType: 'Text',
        name: `Row ${g}-${i} metadata description payload padding block ${'x'.repeat(36)}`,
        className: 'StaticTextLabel',
        boundingBox: { x: 40 + i * 8, y: 100 + g * 24, width: 220, height: 18 },
      });
      rowChildren.push({
        id: `${id}_btn`,
        controlType: i % 3 === 0 ? 'Edit' : 'Button',
        name: i === 0 && g === 0 ? `Submit Invoice Round ${round}` : `Action Button ${g}-${i}`,
        value: i % 3 === 0 ? `VAL_${round}_${g}_${i}` : undefined,
        isEnabled: true,
        hasKeyboardFocus: g === 0 && i === 0,
        className: i % 3 === 0 ? 'EditControl' : 'ButtonControl',
        boundingBox: { x: 280 + i * 8, y: 100 + g * 24, width: 96, height: 22 },
      });
    }
    children.push({
      id: `r${round}_grp_${g}`,
      controlType: 'Group',
      name: `Section Panel ${g}`,
      className: 'GroupPane',
      boundingBox: { x: 20, y: 90 + g * 24, width: 880, height: 24 },
      children: rowChildren,
    });
  }

  return {
    ok: true,
    action: 'tree',
    scope: 'window',
    detailLevel: 'full',
    tree: {
      id: `win_${round}`,
      controlType: 'Window',
      name: `Soak ERP Workspace Round ${round}`,
      nativeWindowHandle: String(50000 + (round % 4)),
      boundingBox: { x: 0, y: 0, width: 1280, height: 800 },
      children,
    },
  };
}

// ============================================================================
// Loop A — Artifact Ledger + 16 MiB Boundary + Spill Quota Soak
// ============================================================================

async function runLoopA({ soakRoot, rounds, telemetry, loopBudgets }) {
  const loopRoot = path.join(soakRoot, 'loop-a');
  const controlDir = path.join(loopRoot, 'control');
  const allowedDir = path.join(loopRoot, 'allowed');
  const spillDir = path.join(loopRoot, 'spill');
  await mkdir(controlDir, { recursive: true });
  await mkdir(allowedDir, { recursive: true });
  await mkdir(spillDir, { recursive: true });

  const maxEntries = 16;
  const spillMaxFiles = 8;
  const spillMaxTotalBytes = 640 * 1024; // 640 KiB strict quota (exercises both file-count and byte limits)
  const spillMaxAgeMs = 60_000;

  let virtualClock = 1_766_000_000_000;
  let bridge = createArtifactBridge({
    controlDir,
    allowedRoots: [allowedDir],
    maxEntries,
    now: () => {
      virtualClock += 100;
      return virtualClock;
    },
  });

  const treeDeltas = new TreeDeltas(6);
  const trackedIds = [];
  const createdFiles = [];
  let registeredCount = 0;
  let resolvedCount = 0;
  let reverifiedCount = 0;
  let expiredRemovedCount = 0;
  let toctouBlockedCount = 0;
  let coldReloadChecks = 0;
  let boundaryChecks = 0;
  let spillCount = 0;
  let maxObservedSpillFiles = 0;
  let maxObservedSpillBytes = 0;
  let maxObservedLedgerEntries = 0;
  let maxObservedLedgerBytes = 0;
  let ttlExpiredSweeps = 0;

  // 1. Exact 16 MiB boundary vs 16 MiB + 1 byte / 17 MiB sampled head+tail 256 KiB checks.
  const exerciseLargeBoundaries = async (tag) => {
    const exact16Path = path.join(allowedDir, `boundary_exact16_${tag}.csv`);
    const over16Path = path.join(allowedDir, `boundary_over16_${tag}.csv`);
    const sample17Path = path.join(allowedDir, `boundary_17m_${tag}.bin.dat`);

    try {
      // Exact 16 MiB (size <= ARTIFACT_FULL_HASH_MAX_BYTES) => FULL hash mode.
      createBoundaryFile(
        exact16Path,
        ARTIFACT_FULL_HASH_MAX_BYTES,
        `HEAD_EXACT16_${tag}\n`,
        `TAIL_EXACT16_${tag}\n`,
      );
      const exactRec = await telemetry.latencies.measure('loopA_hash_16m_exact', async () =>
        bridge.registerArtifact({
          filePath: exact16Path,
          sourceLane: 'browser_cdp',
          origin: 'https://files.example.test/exact16?token=DROP_ME',
          sessionId: 'sess-boundary',
        }),
      );
      assert.equal(exactRec.size, ARTIFACT_FULL_HASH_MAX_BYTES);
      assert.equal(exactRec.hashMode, 'full', 'Exact 16 MiB must use full SHA-256');
      assert.equal(exactRec.hashScope, ARTIFACT_HASH_SCOPES.FULL);
      assert.equal(exactRec.origin, 'https://files.example.test');
      const exactRes = bridge.resolveArtifactRef(`${ARTIFACT_REF_PREFIX}${exactRec.id}`, {
        sessionId: 'sess-boundary',
      });
      assert.equal(exactRes.isRef, true);
      assert.equal(exactRes.path, exactRec.path);
      boundaryChecks++;

      // ARTIFACT_FULL_HASH_MAX_BYTES + 1 byte (256 MiB + 1) => fail-closed WCU_ARTIFACT_FILE_TOO_LARGE.
      const over16Size = ARTIFACT_FULL_HASH_MAX_BYTES + 1;
      createBoundaryFile(
        over16Path,
        over16Size,
        `HEAD_OVERMAX_${tag}\n`,
        `TAIL_OVERMAX_${tag}\n`,
      );
      await telemetry.latencies.measure('loopA_hash_over_max_reject', async () => {
        assertThrowsCode(
          () => bridge.registerArtifact({
            filePath: over16Path,
            sourceLane: 'browser_extension',
            origin: 'https://files.example.test/overmax?secret=DROP_ME',
            sessionId: 'sess-boundary',
          }),
          ARTIFACT_ERROR_CODES.FILE_TOO_LARGE,
          `over-max-bytes fail-closed (${tag})`,
        );
      });
      boundaryChecks++;

      // 17 MiB file: Wave 7A full streaming SHA-256 catches middle-byte & tail-byte stealth tampers + reverify.
      const size17m = 17 * 1024 * 1024;
      createBoundaryFile(
        sample17Path,
        size17m,
        `HEAD_17M_${tag}\n`,
        `TAIL_17M_MARKER_${tag}\n`,
      );
      const snap17 = snapshotFileSignature(sample17Path, { allowedRoots: [allowedDir] });
      assert.equal(snap17.valid, true);
      assert.equal(snap17.hashMode, 'full');
      assert.equal(snap17.hashScope, ARTIFACT_HASH_SCOPES.FULL);

      const rec17 = await telemetry.latencies.measure('loopA_hash_17m', async () =>
        bridge.registerArtifact({
          filePath: sample17Path,
          sourceLane: 'desktop_dialog',
          sessionId: 'sess-boundary',
        }),
      );
      assert.equal(rec17.hashMode, 'full');
      assert.equal(rec17.hashScope, ARTIFACT_HASH_SCOPES.FULL);
      assert.equal(rec17.sha256, snap17.sha256);

      // Middle-byte stealth tamper (at 8.5 MiB, same size & mtime) must fail TOCTOU under full streaming SHA-256!
      const st17MidBefore = lstatSync(sample17Path);
      const fdMid = openSync(sample17Path, 'r+');
      try {
        writeSync(fdMid, Buffer.from('M'), 0, 1, Math.floor(size17m / 2));
      } finally {
        closeSync(fdMid);
      }
      utimesSync(sample17Path, st17MidBefore.atime, st17MidBefore.mtime);
      assertThrowsCode(
        () => bridge.resolveArtifactRef(`${ARTIFACT_REF_PREFIX}${rec17.id}`, { sessionId: 'sess-boundary' }),
        ARTIFACT_ERROR_CODES.TOCTOU_CHANGED,
        `mid-8.5m stealth tamper (${tag})`,
      );
      toctouBlockedCount++;

      // Reverify refreshes streaming full SHA-256 and restores resolution.
      const rev17 = bridge.reverifyArtifact(rec17.id, {
        sessionId: 'sess-boundary',
        expectedRoot: allowedDir,
      });
      assert.equal(rev17.changed, true);
      assert.equal(rev17.hashMode, 'full');
      assert.equal(rev17.hashScope, ARTIFACT_HASH_SCOPES.FULL);
      assert.equal(
        bridge.resolveArtifactRef(`${ARTIFACT_REF_PREFIX}${rec17.id}`, { sessionId: 'sess-boundary' }).isRef,
        true,
      );
      reverifiedCount++;
      boundaryChecks++;

      // Tail-byte stealth tamper must also fail TOCTOU.
      const st17Before = lstatSync(sample17Path);
      const fdTail = openSync(sample17Path, 'r+');
      try {
        writeSync(fdTail, Buffer.from('Q'), 0, 1, size17m - 3);
      } finally {
        closeSync(fdTail);
      }
      utimesSync(sample17Path, st17Before.atime, st17Before.mtime);
      assertThrowsCode(
        () => bridge.resolveArtifactRef(`${ARTIFACT_REF_PREFIX}${rec17.id}`, { sessionId: 'sess-boundary' }),
        ARTIFACT_ERROR_CODES.TOCTOU_CHANGED,
        `tail stealth tamper (${tag})`,
      );
      toctouBlockedCount++;
      boundaryChecks++;

      // Cleanly remove boundary artifacts from ledger so active soak rounds test normal FIFO eviction.
      bridge.removeArtifact(exactRec.id);
      bridge.removeArtifact(rec17.id);
      expiredRemovedCount += 2;
    } finally {
      for (const p of [exact16Path, over16Path, sample17Path]) {
        try { unlinkSync(p); } catch {}
      }
    }
  };

  await exerciseLargeBoundaries('init');
  // One-time V8 JIT / JSON / spill-pool prime before steady-state baseline sampling.
  for (let w = 0; w < 8; w++) {
    const primeTree = buildOversizedDesktopTree(w, { groups: 12, itemsPerGroup: 16 });
    budgetTree(primeTree, 4096, {
      focusQuery: `Invoice Round ${w}`,
      save: payload =>
        spill(payload, {
          dir: spillDir,
          maxFiles: spillMaxFiles,
          maxTotalBytes: spillMaxTotalBytes,
          maxAgeMs: spillMaxAgeMs,
        }),
    });
  }
  await telemetry.sampleGroup('loop_a_driver', [process.pid], { ops: 0 });

  // 2. Main soak rounds: artifact register/resolve/verify/expire + oversized tree budgetTree/spill quota.
  for (let r = 0; r < rounds; r++) {
    const sessionId = `sess-loopA-${r % 2}`;
    const otherSessionId = `sess-loopA-${(r + 1) % 2}`;
    const lane = VALID_SOURCE_LANES[r % VALID_SOURCE_LANES.length];
    const ext = r % 3 === 0 ? '.csv' : r % 3 === 1 ? '.pdf' : '.txt';
    const filePath = path.join(allowedDir, `artifact_r${String(r).padStart(3, '0')}${ext}`);
    const bodySentinel = `SENTINEL_ARTIFACT_BODY_R${r}_${randomUUID().slice(0, 8)}`;

    writeFileSync(filePath, `round=${r}\nsecret=${bodySentinel}\n`, 'utf8');
    createdFiles.push(filePath);

    const rec = await telemetry.latencies.measure('loopA_register', async () =>
      bridge.registerArtifact({
        filePath,
        sourceLane: lane,
        origin: `https://erp.example.test/export/${r}?api_key=DROP_KEY_${r}`,
        cdpGuid: lane === 'browser_cdp' ? `cdp-${r}` : undefined,
        chromeDownloadId: lane === 'browser_extension' ? r + 100 : undefined,
        sessionId,
      }),
    );
    assert.match(rec.id, ARTIFACT_ID_RE);
    assert.equal(rec.hashMode, 'full');
    assert.equal(rec.hashScope, ARTIFACT_HASH_SCOPES.FULL);
    registeredCount++;
    trackedIds.push({ id: rec.id, sessionId, filePath, round: r });

    // Anchor token must never leak directory separators or workspace root paths.
    const anchorToken = formatArtifactAnchorToken(rec);
    assert.ok(anchorToken.startsWith(`file=${rec.id}:`), `Unexpected anchor token: ${anchorToken}`);
    assert.equal(anchorToken.includes('\\'), false);
    assert.equal(anchorToken.includes('/'), false);
    assert.equal(anchorToken.includes(allowedDir), false);

    // Valid same-session resolution + cross-session isolation rejection.
    const resolved = await telemetry.latencies.measure('loopA_resolve', async () =>
      bridge.resolveArtifactRef(`${ARTIFACT_REF_PREFIX}${rec.id}`, { sessionId }),
    );
    assert.equal(resolved.isRef, true);
    assert.equal(resolved.path, rec.path);
    resolvedCount++;

    assertThrowsCode(
      () => bridge.resolveArtifactRef(`${ARTIFACT_REF_PREFIX}${rec.id}`, { sessionId: otherSessionId }),
      ARTIFACT_ERROR_CODES.SESSION_MISMATCH,
      `cross-session isolation round ${r}`,
    );

    // Every 3 rounds: mutate on disk -> verify TOCTOU rejection -> reverify -> resolve succeeds.
    if (r % 3 === 1) {
      writeFileSync(filePath, `round=${r}\nupdated=true\nsecret=${bodySentinel}\n`, 'utf8');
      assertThrowsCode(
        () => bridge.resolveArtifactRef(`${ARTIFACT_REF_PREFIX}${rec.id}`, { sessionId }),
        ARTIFACT_ERROR_CODES.TOCTOU_CHANGED,
        `round ${r} TOCTOU after mutation`,
      );
      toctouBlockedCount++;

      const refreshed = await telemetry.latencies.measure('loopA_reverify', async () =>
        bridge.reverifyArtifact(`${ARTIFACT_REF_PREFIX}${rec.id}`, {
          sessionId,
          expectedRoot: allowedDir,
        }),
      );
      assert.equal(refreshed.changed, true);
      assert.equal(refreshed.reverifyCount, 1);
      reverifiedCount++;

      const afterRefresh = bridge.resolveArtifactRef(`${ARTIFACT_REF_PREFIX}${rec.id}`, { sessionId });
      assert.equal(afterRefresh.isRef, true);
      resolvedCount++;
    }

    // Every 5 rounds: actively expire/remove an older entry and verify NOT_FOUND.
    if (r >= 4 && r % 5 === 4) {
      const victim = trackedIds[r - 3];
      if (victim && bridge.getArtifact(victim.id)) {
        const removed = bridge.removeArtifact(victim.id);
        assert.equal(removed, true);
        expiredRemovedCount++;
        assertThrowsCode(
          () => bridge.resolveArtifactRef(`${ARTIFACT_REF_PREFIX}${victim.id}`, { sessionId: victim.sessionId }),
          ARTIFACT_ERROR_CODES.NOT_FOUND,
          `removed artifact ${victim.id}`,
        );
      }
    }

    // Every 6 rounds: cold reload ledger from disk and verify bounded entry count + zero body leak.
    if (r % 6 === 5) {
      const ledgerPath = path.join(controlDir, 'artifacts.json');
      const ledgerRead = await readJsonWithBusyRetry(ledgerPath);
      assert.equal(ledgerRead.ok, true, `artifacts.json unreadable at round ${r}: ${ledgerRead.reason}`);
      assert.ok(Array.isArray(ledgerRead.value.entries));
      assert.ok(
        ledgerRead.value.entries.length <= maxEntries,
        `artifacts.json exceeded maxEntries=${maxEntries}: got ${ledgerRead.value.entries.length}`,
      );
      assert.equal(
        ledgerRead.raw.includes('SENTINEL_ARTIFACT_BODY_'),
        false,
        'artifacts.json must never persist file body contents',
      );
      assert.equal(
        ledgerRead.raw.includes('DROP_KEY_'),
        false,
        'artifacts.json must strip URL query secrets',
      );
      const ledgerBytes = Buffer.byteLength(ledgerRead.raw, 'utf8');
      maxObservedLedgerEntries = Math.max(maxObservedLedgerEntries, ledgerRead.value.entries.length);
      maxObservedLedgerBytes = Math.max(maxObservedLedgerBytes, ledgerBytes);

      bridge = createArtifactBridge({
        controlDir,
        allowedRoots: [allowedDir],
        maxEntries,
        now: () => {
          virtualClock += 100;
          return virtualClock;
        },
      });
      // Re-resolve current round artifact across cold restart.
      assert.equal(
        bridge.resolveArtifactRef(`${ARTIFACT_REF_PREFIX}${rec.id}`, { sessionId }).isRef,
        true,
      );
      coldReloadChecks++;
    }

    // Oversized desktop tree budgeting + spill quota enforcement.
    // Alternate medium (~40 KiB, hits maxFiles=8) and large (~110 KiB, hits maxTotalBytes=640 KiB) trees.
    const treeShape = r % 2 === 0
      ? { groups: 8, itemsPerGroup: 12 }
      : { groups: 16, itemsPerGroup: 20 };
    const oversized = buildOversizedDesktopTree(r, treeShape);
    const rawTreeBytes = bytesOf(oversized);
    assert.ok(rawTreeBytes > 24 * 1024, `Expected oversized tree > 24 KiB, got ${rawTreeBytes}`);

    // Periodically plant a TTL-expired spill file and verify sweepSpillDir / spill evicts it.
    if (r > 0 && r % 10 === 0) {
      const staleSpillFile = path.join(spillDir, `${randomUUID()}.json`);
      await writeFile(staleSpillFile, JSON.stringify({ stale: true, pad: 's'.repeat(4096) }), 'utf8');
      const oldDate = new Date(Date.now() - spillMaxAgeMs - 30_000);
      utimesSync(staleSpillFile, oldDate, oldDate);
      const sweepRes = await sweepSpillDir(spillDir, {
        maxFiles: spillMaxFiles,
        maxTotalBytes: spillMaxTotalBytes,
        maxAgeMs: spillMaxAgeMs,
      });
      assert.ok(sweepRes.removedCount >= 1, 'sweepSpillDir must evict TTL-expired spill files');
      ttlExpiredSweeps++;
    }

    const budgeted = await telemetry.latencies.measure('loopA_budget_spill', async () =>
      budgetTree(oversized, 4096, {
        focusQuery: r % 4 === 0 ? `Invoice Round ${r}` : undefined,
        save: payload =>
          spill(payload, {
            dir: spillDir,
            maxFiles: spillMaxFiles,
            maxTotalBytes: spillMaxTotalBytes,
            maxAgeMs: spillMaxAgeMs,
          }),
      }),
    );

    assert.ok(bytesOf(budgeted) <= 4096, `budgetTree exceeded maxBytes=4096: got ${bytesOf(budgeted)}`);
    assert.ok(budgeted.budget?.fullResultPath, `Expected spill fullResultPath on round ${r}`);
    const spilledRead = await readJsonWithBusyRetry(budgeted.budget.fullResultPath);
    assert.equal(spilledRead.ok, true, `Spilled JSON must be valid & readable: ${spilledRead.reason}`);
    assert.equal(spilledRead.value.tree?.id, `win_${r}`);
    spillCount++;

    // Keep TreeDeltas bounded as well.
    treeDeltas.apply('start', `win_${r % 4}`, budgeted);
    assert.ok(treeDeltas.entries.size <= 6, `TreeDeltas exceeded limit 6: ${treeDeltas.entries.size}`);

    // Verify spill directory strictly respects file-count and total-byte quotas.
    const spillNames = (await readdir(spillDir)).filter(n => n.endsWith('.json'));
    let spillTotalBytes = 0;
    for (const name of spillNames) {
      const st = await stat(path.join(spillDir, name));
      spillTotalBytes += st.size;
    }
    maxObservedSpillFiles = Math.max(maxObservedSpillFiles, spillNames.length);
    maxObservedSpillBytes = Math.max(maxObservedSpillBytes, spillTotalBytes);

    assert.ok(
      spillNames.length <= spillMaxFiles,
      `Spill dir exceeded maxFiles=${spillMaxFiles} at round ${r}: got ${spillNames.length}`,
    );
    assert.ok(
      spillTotalBytes <= spillMaxTotalBytes,
      `Spill dir exceeded maxTotalBytes=${spillMaxTotalBytes} at round ${r}: got ${spillTotalBytes}`,
    );

    // Keep disk usage clean by deleting files evicted beyond maxEntries + 4.
    while (createdFiles.length > maxEntries + 4) {
      const oldPath = createdFiles.shift();
      try { unlinkSync(oldPath); } catch {}
    }

    if (r % 2 === 0 || r === rounds - 1) {
      await telemetry.sampleGroup('loop_a_driver', [process.pid], { ops: r + 1 });
    }
  }

  // Final Loop A assertions: bounded artifacts.json, FIFO eviction verified, 0 leftover .tmp files.
  const finalLedgerPath = path.join(controlDir, 'artifacts.json');
  const finalLedger = await readJsonWithBusyRetry(finalLedgerPath);
  assert.equal(finalLedger.ok, true, `Final artifacts.json invalid: ${finalLedger.reason}`);
  assert.ok(finalLedger.value.entries.length <= maxEntries, 'Final artifacts.json exceeds maxEntries');
  assert.equal(finalLedger.raw.includes('SENTINEL_ARTIFACT_BODY_'), false);
  const finalLedgerBytes = Buffer.byteLength(finalLedger.raw, 'utf8');
  maxObservedLedgerEntries = Math.max(maxObservedLedgerEntries, finalLedger.value.entries.length);
  maxObservedLedgerBytes = Math.max(maxObservedLedgerBytes, finalLedgerBytes);

  if (rounds > maxEntries) {
    assert.equal(
      bridge.getArtifact(trackedIds[0].id),
      null,
      `Oldest artifact ${trackedIds[0].id} should have been FIFO-evicted after ${rounds} rounds (maxEntries=${maxEntries})`,
    );
  }

  const controlTmps = await listTmpFiles(controlDir);
  const spillTmps = await listTmpFiles(spillDir);
  assert.equal(controlTmps.length, 0, `Leftover .tmp files in Loop A controlDir: ${JSON.stringify(controlTmps)}`);
  assert.equal(spillTmps.length, 0, `Leftover .tmp files in Loop A spillDir: ${JSON.stringify(spillTmps)}`);

  const loopASummary = telemetry.summarizeGroup('loop_a_driver', { warmupRatio: 0.15 });
  const loopAEval = telemetry.recordBudgetCheck(
    evaluateResourceBudgets(loopASummary, loopBudgets.loopA, 'loopA-driver'),
  );
  if (!loopAEval.passed) {
    assert.fail(
      `Loop A 4D resource budget violation (${loopAEval.failedGates.join(', ')}): ${loopAEval.violations.join('; ')}`,
    );
  }

  // Post-steady deep boundary check (verifies 256 MiB + 8.5 MiB tamper boundary invariants after sustained churn).
  if (rounds >= 40) {
    await exerciseLargeBoundaries('post');
  }

  return {
    passed: true,
    rounds,
    registeredCount,
    resolvedCount,
    reverifiedCount,
    expiredRemovedCount,
    toctouBlockedCount,
    coldReloadChecks,
    boundaryChecks,
    spillCount,
    ttlExpiredSweeps,
    maxEntries,
    maxObservedLedgerEntries,
    maxObservedLedgerBytes,
    spillQuota: {
      maxFiles: spillMaxFiles,
      maxTotalBytes: spillMaxTotalBytes,
      defaultMaxFiles: SPILL_QUOTA_DEFAULTS.maxFiles,
      defaultMaxTotalBytes: SPILL_QUOTA_DEFAULTS.maxTotalBytes,
    },
    maxObservedSpillFiles,
    maxObservedSpillBytes,
    leftoverTmpCount: controlTmps.length + spillTmps.length,
    resourceGates: loopAEval.gates,
  };
}

// ============================================================================
// Loop B — Multi-Process Concurrent CAS Soak (Worker + Coordinator)
// ============================================================================

const LOOP_B_LEAK_PATTERNS = Object.freeze([
  'SECRET_INPUT_PLAINTEXT_',
  'SECRET_QUERY_TOKEN_',
  'PLAINTEXT_ARTIFACT_BODY_SECRET_',
  'SECRET_URL_QUERY_VAL',
  'sec.bearer-tok-999888777',
  'PrivateOwner',
  'secret_vault.csv',
  'wcu_apv_',
  'VaultSuperSecretPass',
]);

async function runLoopBWorker(cli) {
  const workerId = cli.workerId || `w-${process.pid}`;
  const controlDir = cli.controlDir;
  const allowedDir = cli.allowedDir;
  const handoffUrl = cli.handoffUrl;
  const totalOps = cli.ops || 80;
  const sessionId = cli.sessionId || 'sess-cas-shared';
  const baseOrigin = new URL(handoffUrl).origin;

  assert.ok(controlDir && allowedDir && handoffUrl, 'Loop B worker requires controlDir, allowedDir, handoffUrl');

  const headers = {
    'content-type': 'application/json',
    'x-wcu-request': '1',
    'x-wcu-session': sessionId,
    origin: baseOrigin,
    'sec-fetch-site': 'same-origin',
  };

  const bridge = createArtifactBridge({
    controlDir,
    allowedRoots: [allowedDir],
    maxEntries: 24,
  });

  const traceLane = new BrowserLane({
    env: {
      ...process.env,
      WCU_CONTROL_DIR: controlDir,
      WCU_BROWSER_LANE: 'off',
      WCU_BROWSER_EXTENSION_PIPE: '',
    },
  });

  const stats = {
    workerId,
    pid: process.pid,
    targetOps: totalOps,
    completedCasOps: 0,
    casConflicts409: 0,
    casRetriesConverged: 0,
    casFirstWriteWins: 0,
    inboxWrites: 0,
    artifactWrites: 0,
    traceWrites: 0,
    diskReadChecks: 0,
    corruptJsonCount: 0,
    unhandledEbusyCount: 0,
    leakCount: 0,
    unexpectedHttpCount: 0,
    errors: [],
  };

  const recordError = (msg) => {
    if (stats.errors.length < 20) stats.errors.push(String(msg));
  };

  const checkLeaks = (rawText, sourceLabel) => {
    if (typeof rawText !== 'string' || !rawText) return;
    for (const pattern of LOOP_B_LEAK_PATTERNS) {
      if (rawText.includes(pattern)) {
        stats.leakCount++;
        recordError(`Leak "${pattern}" detected in ${sourceLabel}`);
      }
    }
  };

  const getHandoff = async () => {
    const res = await fetch(`${handoffUrl}?sessionId=${encodeURIComponent(sessionId)}`, {
      method: 'GET',
      headers,
    });
    const text = await res.text();
    checkLeaks(text, 'GET /handoff');
    if (res.status !== 200) {
      stats.unexpectedHttpCount++;
      recordError(`GET /handoff returned ${res.status}: ${text.slice(0, 200)}`);
      return null;
    }
    return JSON.parse(text);
  };

  const postHandoff = async (body) => {
    const res = await fetch(handoffUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    const text = await res.text();
    checkLeaks(text, `POST /handoff (${body.op})`);
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      stats.corruptJsonCount++;
      recordError(`Corrupt HTTP JSON from POST ${body.op}`);
    }
    return { status: res.status, body: parsed, raw: text };
  };

  const workerFiles = [];

  for (let op = 0; op < totalOps; op++) {
    // 1. Handoff Revision CAS update with intentional + organic 409 retry convergence.
    let converged = false;
    let saw409ThisOp = false;

    for (let attempt = 0; attempt < 10; attempt++) {
      const snap = await getHandoff();
      if (!snap) {
        await delay(5);
        continue;
      }

      if (snap.state === 'idle') {
        const res = await postHandoff({
          op: 'pause',
          sessionId,
          source: 'chat_card',
          reason: `cas_${workerId}_${op}`,
        });
        if (res.status === 200 && res.body?.ok) {
          converged = true;
          break;
        }
        if (res.status !== 409 && res.status !== 404) {
          stats.unexpectedHttpCount++;
          recordError(`Unexpected status ${res.status} on pause: ${res.raw.slice(0, 160)}`);
        }
        await delay(4);
        continue;
      }

      if (snap.state === 'resuming_verify') {
        // Race stop or let coordinator completeVerification settle back to idle.
        if ((op + attempt) % 2 === 0 && snap.handoffId) {
          const res = await postHandoff({
            op: 'stop',
            handoffId: snap.handoffId,
            sessionId,
            source: 'chat_card',
          });
          if (res.status === 200 && res.body?.ok) {
            converged = true;
            break;
          }
        }
        await delay(6);
        continue;
      }

      // Blocking state: awaiting_human or paused_by_user.
      const handoffId = snap.handoffId;
      const liveRevision = snap.revision;
      const allowApprove = snap.active?.allowApproveOnce === true;

      // Deliberately inject stale revision on first attempt every 3 ops to guarantee
      // 409 STALE_REVISION retry convergence under multi-process load.
      const useStaleProbe = attempt === 0 && op % 3 === 0 && liveRevision > 0;
      const targetOp = allowApprove
        ? 'approve_once'
        : (op % 5 === 0 ? 'focus' : 'complete');
      const sentRevision = useStaleProbe ? liveRevision - 1 : liveRevision;

      const res = await postHandoff({
        op: targetOp,
        handoffId,
        revision: sentRevision,
        sessionId,
        source: 'chat_card',
      });

      if (res.status === 409 && res.body?.error === 'STALE_REVISION') {
        stats.casConflicts409++;
        saw409ThisOp = true;
        // Immediate retry using server-reported currentRevision when available.
        const retryRev = Number.isSafeInteger(res.body.currentRevision) ? res.body.currentRevision : null;
        if (retryRev !== null) {
          const retryRes = await postHandoff({
            op: targetOp,
            handoffId,
            revision: retryRev,
            sessionId,
            source: 'chat_card',
          });
          if (retryRes.status === 200 && retryRes.body?.ok) {
            stats.casRetriesConverged++;
            if (retryRes.body.applied === false) stats.casFirstWriteWins++;
            converged = true;
            break;
          }
          if (retryRes.status === 409 && retryRes.body?.error === 'STALE_REVISION') {
            stats.casConflicts409++;
          }
        }
        continue;
      }

      if (res.status === 409 && res.body?.error === 'APPROVE_ONCE_NOT_ALLOWED') {
        // State flipped between GET and POST (paused_by_user replaced awaiting_human); retry with complete.
        const fallbackRes = await postHandoff({
          op: 'complete',
          handoffId,
          revision: liveRevision,
          sessionId,
          source: 'chat_card',
        });
        if (fallbackRes.status === 200 && fallbackRes.body?.ok) {
          if (saw409ThisOp) stats.casRetriesConverged++;
          converged = true;
          break;
        }
        continue;
      }

      if (res.status === 200 && res.body?.ok) {
        if (saw409ThisOp) stats.casRetriesConverged++;
        if (res.body.applied === false) stats.casFirstWriteWins++;
        converged = true;
        break;
      }

      if (res.status === 404 && res.body?.error === 'HANDOFF_NOT_FOUND') {
        // Sibling worker resolved and moved state forward concurrently; re-read & retry.
        await delay(3);
        continue;
      }

      stats.unexpectedHttpCount++;
      recordError(`Unexpected status ${res.status} on ${targetOp}: ${res.raw.slice(0, 160)}`);
      await delay(5);
    }

    if (converged) {
      stats.completedCasOps++;
    } else {
      recordError(`CAS op ${op} failed to converge within retry budget`);
    }

    // 2. Periodically drop reverse inbox JSON files into the same controlDir.
    if (op % 9 === 4) {
      try {
        await writeHandoffInboxAction(controlDir, {
          op: 'pause',
          source: 'desktop_overlay',
          sessionId,
          reason: `inbox_${workerId}_${op}`,
        });
        stats.inboxWrites++;
      } catch (err) {
        if (BUSY_CODES.has(err?.code)) stats.unhandledEbusyCount++;
        recordError(`writeHandoffInboxAction failed: ${err?.code || err?.message}`);
      }
    }

    // 3. Concurrent disk integrity check on handoff.json + privacyCurtain fail-closed check.
    {
      const curtain = readPrivacyCurtain(controlDir);
      if (curtain.reason === 'corrupt_handoff_state') {
        stats.corruptJsonCount++;
        recordError(`readPrivacyCurtain saw corrupt_handoff_state at op ${op}`);
      }
      const handoffRead = await readJsonWithBusyRetry(path.join(controlDir, 'handoff.json'));
      stats.diskReadChecks++;
      if (!handoffRead.ok && handoffRead.reason !== 'enoent') {
        if (handoffRead.reason === 'corrupt_json') stats.corruptJsonCount++;
        else if (handoffRead.reason === 'busy_exhausted') stats.unhandledEbusyCount++;
        recordError(`handoff.json disk read failed (${handoffRead.reason}): ${handoffRead.error?.message}`);
      } else if (handoffRead.ok) {
        checkLeaks(handoffRead.raw, 'handoff.json');
      }
    }

    // 4. Concurrent writes & reads to shared artifacts.json.
    if (op % 2 === 0) {
      const fpath = path.join(allowedDir, `cas_${workerId}_${String(op).padStart(4, '0')}.csv`);
      const bodySentinel = `PLAINTEXT_ARTIFACT_BODY_SECRET_${workerId}_${op}`;
      try {
        writeFileSync(fpath, `worker,op,body\n${workerId},${op},${bodySentinel}\n`, 'utf8');
        workerFiles.push(fpath);
        const rec = bridge.registerArtifact({
          filePath: fpath,
          sourceLane: op % 4 === 0 ? 'browser_cdp' : 'desktop_dialog',
          origin: `https://cas.example.test/doc/${op}?token=SECRET_QUERY_TOKEN_${workerId}_${op}`,
          sessionId,
        });
        stats.artifactWrites++;

        const token = formatArtifactAnchorToken(rec);
        if (token.includes('\\') || token.includes('/') || token.includes(allowedDir)) {
          stats.leakCount++;
          recordError(`Anchor token leaked path: ${token}`);
        }

        const artRead = await readJsonWithBusyRetry(path.join(controlDir, 'artifacts.json'));
        stats.diskReadChecks++;
        if (!artRead.ok) {
          if (artRead.reason === 'corrupt_json') stats.corruptJsonCount++;
          else if (artRead.reason === 'busy_exhausted') stats.unhandledEbusyCount++;
          recordError(`artifacts.json read failed (${artRead.reason}): ${artRead.error?.message}`);
        } else {
          checkLeaks(artRead.raw, 'artifacts.json');
          if (!Array.isArray(artRead.value?.entries) || artRead.value.entries.length > 24) {
            stats.corruptJsonCount++;
            recordError(`artifacts.json invalid/unbounded entries: ${artRead.value?.entries?.length}`);
          }
        }
      } catch (err) {
        if (BUSY_CODES.has(err?.code)) stats.unhandledEbusyCount++;
        recordError(`Artifact concurrent op ${op} error: ${err?.code || err?.message}`);
      }

      while (workerFiles.length > 10) {
        const old = workerFiles.shift();
        try { unlinkSync(old); } catch {}
      }
    }

    // 5. Concurrent writes & reads to shared turn-trace.jsonl with plaintext/path leak sentinels.
    if (op === 0 || op % 2 === 1) {
      try {
        const isPasswordStep = op % 6 === 3;
        const traceAction = isPasswordStep ? 'set_value' : (op % 4 === 1 ? 'set_value' : 'click');
        traceLane.recordTurnTrace({
          sessionId,
          turn: op + 1,
          action: traceAction,
          url: `https://portal.example.test/checkout?token=SECRET_QUERY_TOKEN_${workerId}_${op}&next=C%3A%5CUsers%5CPrivateOwner%5Csecret_vault.csv`,
          role: traceAction === 'set_value' ? 'textbox' : 'button',
          labelHint: isPasswordStep ? 'VaultSuperSecretPass Password' : `Proceed ${op}`,
          textHint: (traceAction === 'set_value' || isPasswordStep)
            ? `SECRET_INPUT_PLAINTEXT_${workerId}_${op}`
            : 'Proceed',
          meta: isPasswordStep
            ? { inputType: 'password', name: 'password', id: 'pwd', ariaLabel: 'VaultSuperSecretPass' }
            : { id: `btn-${op}`, tag: 'button' },
        });
        stats.traceWrites++;

        const traceRead = await readTextWithBusyRetry(path.join(controlDir, 'turn-trace.jsonl'));
        stats.diskReadChecks++;
        if (!traceRead.ok && traceRead.reason !== 'enoent') {
          if (traceRead.reason === 'busy_exhausted') stats.unhandledEbusyCount++;
          recordError(`turn-trace.jsonl read failed (${traceRead.reason}): ${traceRead.error?.message}`);
        } else if (traceRead.ok) {
          checkLeaks(traceRead.text, 'turn-trace.jsonl');
          const lines = traceRead.text.split(/\r?\n/).filter(l => l.trim().length > 0);
          if (lines.length > 128) {
            stats.corruptJsonCount++;
            recordError(`turn-trace.jsonl exceeded 128 lines: ${lines.length}`);
          }
          for (const line of lines) {
            try {
              const obj = JSON.parse(line);
              if (!obj || typeof obj !== 'object') {
                stats.corruptJsonCount++;
                break;
              }
            } catch {
              stats.corruptJsonCount++;
              recordError(`Corrupt JSONL line in turn-trace.jsonl at op ${op}`);
              break;
            }
          }
        }
      } catch (err) {
        if (BUSY_CODES.has(err?.code)) stats.unhandledEbusyCount++;
        recordError(`turn-trace concurrent op ${op} error: ${err?.code || err?.message}`);
      }
    }
  }

  for (const leftover of workerFiles) {
    try { unlinkSync(leftover); } catch {}
  }

  process.stdout.write(`${WORKER_RESULT_MARKER}${JSON.stringify(stats)}\n`);
}

async function runLoopB({ soakRoot, totalCasOps, telemetry, processGuard, loopBudgets }) {
  const loopRoot = path.join(soakRoot, 'loop-b');
  const controlDir = path.join(loopRoot, 'control');
  const allowedDir = path.join(loopRoot, 'allowed');
  await mkdir(controlDir, { recursive: true });
  await mkdir(allowedDir, { recursive: true });

  const sharedSessionId = 'sess-cas-shared';
  let verificationsCompleted = 0;
  let approvalHandoffsSeeded = 0;

  const store = createHandoffStore({
    controlDir,
    watchInbox: true,
    pollIntervalMs: 40,
    idlePollIntervalMs: 80,
  });

  // Automatically settle resuming_verify back to idle, and periodically seed an
  // allowApproveOnce handoff containing secret-like URL/instruction payloads so
  // workers exercise approve_once token hashing and redaction under real load.
  let pendingVerify = false;
  const unsubscribe = store.subscribe(snap => {
    if (snap.state === 'resuming_verify' && snap.handoffId && !pendingVerify) {
      pendingVerify = true;
      const targetId = snap.handoffId;
      const targetSid = snap.sessionId;
      setImmediate(() => {
        pendingVerify = false;
        const cur = store.getSnapshot();
        if (cur.state === 'resuming_verify' && cur.handoffId === targetId) {
          store.completeVerification(targetId, {
            sessionId: targetSid,
            verifiedByTool: 'list_windows',
          });
          verificationsCompleted++;
          if (verificationsCompleted % 4 === 0 && store.getSnapshot().state === 'idle') {
            store.requestHandoff({
              sessionId: sharedSessionId,
              reason: 'export_confirmation',
              riskLevel: 'medium',
              allowApproveOnce: true,
              where: {
                surface: 'desktop',
                title: 'Export Confirmation',
                url: 'https://bank.example.test/transfer?token=SECRET_URL_QUERY_VAL',
              },
              whatToDo: {
                headline: 'Approve single export',
                instruction: 'Authorization: Bearer sec.bearer-tok-999888777 from C:\\Users\\PrivateOwner\\secret_vault.csv',
              },
            });
            approvalHandoffsSeeded++;
          }
        }
      });
    }
  });

  const handler = createHandoffHttpHandler(store, {
    trustTransport: true,
    resolveSessionId: req => {
      const sid = req?.headers?.['x-wcu-session'];
      return typeof sid === 'string' && sid.trim() ? sid.trim() : null;
    },
  });

  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(err => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'INTERNAL_ERROR' }));
      }
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const handoffUrl = `http://127.0.0.1:${port}${HANDOFF_ROUTE}`;

  const worker1Ops = Math.ceil(totalCasOps / 2);
  const worker2Ops = Math.max(1, totalCasOps - worker1Ops);

  const spawnWorker = (workerId, ops) => {
    const child = spawn(
      process.execPath,
      [
        SELF_PATH,
        '--worker=loopB',
        `--worker-id=${workerId}`,
        `--control-dir=${controlDir}`,
        `--allowed-dir=${allowedDir}`,
        `--handoff-url=${handoffUrl}`,
        `--ops=${ops}`,
        `--session-id=${sharedSessionId}`,
      ],
      {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    processGuard.track(child, `loopB-${workerId}`);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });

    const done = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        resolve({ workerId, pid: child.pid, code, signal, stdout, stderr });
      });
    });

    return { child, done };
  };

  let workerOutcomes = [];
  let sampleTimer = null;
  try {
    const t0 = performance.now();
    const w1 = spawnWorker('worker-1', worker1Ops);
    const w2 = spawnWorker('worker-2', worker2Ops);
    const workerPids = [w1.child.pid, w2.child.pid].filter(Boolean);

    // Sample worker tree + coordinator telemetry while both child processes hammer controlDir.
    let sampleSeq = 0;
    const sampleOnce = async () => {
      const seq = ++sampleSeq;
      const alive = workerPids.filter(pid => isProcessAlive(pid));
      if (alive.length) {
        try {
          await telemetry.sampleGroup('loop_b_workers', alive, { ops: seq });
        } catch {}
      }
      try {
        await telemetry.sampleGroup('loop_b_coordinator', [process.pid], { ops: seq });
      } catch {}
    };
    await sampleOnce();
    sampleTimer = setInterval(() => { void sampleOnce(); }, 150);
    sampleTimer.unref?.();

    workerOutcomes = await Promise.all([w1.done, w2.done]);
    telemetry.latencies.record(performance.now() - t0, 'loopB_concurrent_total');

    if (sampleTimer) {
      clearInterval(sampleTimer);
      sampleTimer = null;
    }

    // Drain any remaining inbox files before final disk audit.
    store.pollInbox();
    const finalSnap = store.getSnapshot();
    if (finalSnap.state === 'resuming_verify' && finalSnap.handoffId) {
      store.completeVerification(finalSnap.handoffId, {
        sessionId: finalSnap.sessionId,
        verifiedByTool: 'list_windows',
      });
    }

    const parsedWorkers = workerOutcomes.map(out => {
      assert.equal(
        out.code,
        0,
        `Loop B ${out.workerId} exited with code=${out.code} signal=${out.signal} stderr=${out.stderr.trim()}`,
      );
      const line = out.stdout
        .split(/\r?\n/)
        .findLast(l => l.startsWith(WORKER_RESULT_MARKER));
      assert.ok(line, `Missing worker result payload from ${out.workerId}; stdout=${out.stdout.slice(-400)}`);
      return JSON.parse(line.slice(WORKER_RESULT_MARKER.length));
    });

    const totals = parsedWorkers.reduce(
      (acc, w) => {
        acc.completedCasOps += w.completedCasOps;
        acc.casConflicts409 += w.casConflicts409;
        acc.casRetriesConverged += w.casRetriesConverged;
        acc.casFirstWriteWins += w.casFirstWriteWins;
        acc.inboxWrites += w.inboxWrites;
        acc.artifactWrites += w.artifactWrites;
        acc.traceWrites += w.traceWrites;
        acc.diskReadChecks += w.diskReadChecks;
        acc.corruptJsonCount += w.corruptJsonCount;
        acc.unhandledEbusyCount += w.unhandledEbusyCount;
        acc.leakCount += w.leakCount;
        acc.unexpectedHttpCount += w.unexpectedHttpCount;
        acc.errors.push(...w.errors);
        return acc;
      },
      {
        completedCasOps: 0,
        casConflicts409: 0,
        casRetriesConverged: 0,
        casFirstWriteWins: 0,
        inboxWrites: 0,
        artifactWrites: 0,
        traceWrites: 0,
        diskReadChecks: 0,
        corruptJsonCount: 0,
        unhandledEbusyCount: 0,
        leakCount: 0,
        unexpectedHttpCount: 0,
        errors: [],
      },
    );

    // Final authoritative on-disk integrity & zero-leak audit across all three control files.
    const handoffDisk = await readJsonWithBusyRetry(path.join(controlDir, 'handoff.json'));
    assert.equal(handoffDisk.ok, true, `Final handoff.json corrupt/unreadable: ${handoffDisk.reason}`);
    const artifactsDisk = await readJsonWithBusyRetry(path.join(controlDir, 'artifacts.json'));
    assert.equal(artifactsDisk.ok, true, `Final artifacts.json corrupt/unreadable: ${artifactsDisk.reason}`);
    assert.ok(Array.isArray(artifactsDisk.value.entries) && artifactsDisk.value.entries.length <= 24);
    const traceDisk = await readTextWithBusyRetry(path.join(controlDir, 'turn-trace.jsonl'));
    assert.equal(traceDisk.ok, true, `Final turn-trace.jsonl missing/unreadable: ${traceDisk.reason}`);
    const traceLines = traceDisk.text.split(/\r?\n/).filter(l => l.trim().length > 0);
    assert.ok(traceLines.length > 0 && traceLines.length <= 128, `turn-trace.jsonl line count out of bounds: ${traceLines.length}`);
    for (const line of traceLines) {
      JSON.parse(line);
    }

    const combinedDiskText = `${handoffDisk.raw}\n${artifactsDisk.raw}\n${traceDisk.text}`;
    for (const pattern of LOOP_B_LEAK_PATTERNS) {
      assert.equal(
        combinedDiskText.includes(pattern),
        false,
        `Plaintext/secret leak "${pattern}" found in Loop B controlDir files`,
      );
    }
    assert.equal(
      traceDisk.text.includes('PrivateOwner'),
      false,
      'Local path leaked into turn-trace.jsonl',
    );

    const handoffTmps = await listTmpFiles(controlDir, 'handoff.json');
    const artifactTmps = await listTmpFiles(controlDir, 'artifacts.json');
    assert.equal(handoffTmps.length, 0, `Leftover handoff.json .tmp files: ${JSON.stringify(handoffTmps)}`);
    assert.equal(artifactTmps.length, 0, `Leftover artifacts.json .tmp files: ${JSON.stringify(artifactTmps)}`);

    assert.equal(totals.corruptJsonCount, 0, `Corrupt/truncated JSON observed in Loop B: ${JSON.stringify(totals.errors)}`);
    assert.equal(totals.unhandledEbusyCount, 0, `Unhandled EBUSY observed in Loop B: ${JSON.stringify(totals.errors)}`);
    assert.equal(totals.leakCount, 0, `Plaintext/path leaks observed in Loop B: ${JSON.stringify(totals.errors)}`);
    assert.equal(totals.unexpectedHttpCount, 0, `Unexpected HTTP errors in Loop B: ${JSON.stringify(totals.errors)}`);
    assert.equal(
      totals.completedCasOps,
      totalCasOps,
      `Expected ${totalCasOps} converged CAS ops, got ${totals.completedCasOps}: ${JSON.stringify(totals.errors)}`,
    );
    assert.ok(totals.casConflicts409 > 0, 'Expected real 409 STALE_REVISION conflicts under concurrent CAS');
    assert.ok(
      totals.casRetriesConverged > 0,
      `Expected 409 CAS retries to converge cleanly (conflicts=${totals.casConflicts409}, converged=${totals.casRetriesConverged})`,
    );

    await assertNoOrphanProcesses(workerPids, {
      waitTimeoutMs: scaleTimeout(3000),
      sampler: telemetry.sampler,
      label: 'loopB-workers',
    });

    const workersSummary = telemetry.summarizeGroup('loop_b_workers', { warmupRatio: 0.25 });
    const coordSummary = telemetry.summarizeGroup('loop_b_coordinator', { warmupRatio: 0.2 });
    const loopBWorkerEval = workersSummary.sampleCount > 0
      ? telemetry.recordBudgetCheck(
          evaluateResourceBudgets(workersSummary, loopBudgets.loopBWorkers, 'loopB-workers'),
        )
      : null;
    const loopBCoordEval = coordSummary.sampleCount > 0
      ? telemetry.recordBudgetCheck(
          evaluateResourceBudgets(coordSummary, loopBudgets.loopBCoordinator, 'loopB-coordinator'),
        )
      : null;
    const sampleCoverage = group => {
      const valid = telemetry.getSeries(group).filter(s => s.aliveRootPids?.length > 0 && s.rssMb > 0).length;
      return { actual: valid, minimum: 1, passed: valid >= 1, ...(valid < 1 ? { reason: 'insufficient_samples' } : {}) };
    };
    const workerSampleCoverage = sampleCoverage('loop_b_workers');
    const coordinatorSampleCoverage = sampleCoverage('loop_b_coordinator');
    const loopBResourceGates = {
      workerSampleCoverage,
      coordinatorSampleCoverage,
      ...(loopBWorkerEval ? { workers: loopBWorkerEval.gates } : {}),
      ...(loopBCoordEval ? { coordinator: loopBCoordEval.gates } : {}),
    };
    const loopBGatesAgg = aggregateGateResults(loopBResourceGates);
    if (!loopBGatesAgg.passed) {
      const violations = [
        ...(!workerSampleCoverage.passed ? [`workers: insufficient live samples (${workerSampleCoverage.actual} < ${workerSampleCoverage.minimum})`] : []),
        ...(!coordinatorSampleCoverage.passed ? [`coordinator: insufficient live samples (${coordinatorSampleCoverage.actual} < ${coordinatorSampleCoverage.minimum})`] : []),
        ...(loopBWorkerEval?.violations ?? []).map(v => `workers: ${v}`),
        ...(loopBCoordEval?.violations ?? []).map(v => `coordinator: ${v}`),
      ];
      assert.fail(
        `Loop B 4D resource budget violation (${loopBGatesAgg.failedGates.join(', ')}): ${violations.join('; ')}`,
      );
    }

    return {
      passed: true,
      targetCasOps: totalCasOps,
      workerCount: 2,
      verificationsCompleted,
      approvalHandoffsSeeded,
      finalHandoffRevision: handoffDisk.value.revision,
      finalArtifactEntries: artifactsDisk.value.entries.length,
      finalTraceLines: traceLines.length,
      ...totals,
      resourceGates: loopBResourceGates,
    };
  } finally {
    if (sampleTimer) clearInterval(sampleTimer);
    unsubscribe();
    store.close();
    await new Promise(resolve => server.close(resolve));
  }
}

// ============================================================================
// Loop C — Soft Hibernation & Cold/Warm UIA Worker Rebuild Soak
// ============================================================================

async function runLoopC({ soakRoot, hibernationRounds, telemetry, processGuard, loopBudgets }) {
  const loopRoot = path.join(soakRoot, 'loop-c');
  const controlDir = path.join(loopRoot, 'control');
  const localDir = path.join(loopRoot, 'local');
  const configFile = path.join(controlDir, 'config.json');
  const stateFile = path.join(controlDir, 'state.json');
  await mkdir(controlDir, { recursive: true });
  await mkdir(localDir, { recursive: true });
  await writeFile(configFile, JSON.stringify({}), 'utf8');

  const client = new McpTestClient(process.execPath, [SERVER_PATH], {
    env: buildIsolatedServerEnv({
      controlDir,
      configFile,
      stateFile,
      localDir,
      hibernatePollMs: 50,
      handoffFocusPollMs: 100,
    }),
  });
  const mcpPid = processGuard.track(client.child, 'loopC-mcp-server');
  const mcall = (shortName, args = {}) => client.call(`${TOOL_PREFIX}${shortName}`, args);

  const retiredPsPids = new Set();
  const mcpNodeSamples = [];
  let activePsPid = null;
  let cleanExits = 0;
  let busyDeferralVerified = false;
  let lastReqTs = Date.now();

  try {
    await client.init(scaleTimeout(30000));

    // Initial cold wake of real scripts/windows-uia.ps1 via read-only list_windows (0 focus theft).
    const initialListRes = await telemetry.latencies.measure('loopC_initial_cold_wake', () =>
      mcall('list_windows', {}),
    );
    assert.equal(initialListRes.isError, undefined, `Initial list_windows failed: ${extractMcpText(initialListRes)}`);
    const initialList = parsePrimaryJson(initialListRes);
    assert.equal(initialList.ok, true);
    assert.ok(Array.isArray(initialList.windows), 'Initial list_windows must return windows array');

    const initialTree = await findBackendPowerShellPids(mcpPid, telemetry.sampler);
    assert.equal(
      initialTree.psPids.length,
      1,
      `Expected exactly 1 live windows-uia.ps1 PowerShell worker after wake, got ${JSON.stringify(initialTree.psPids)}`,
    );
    activePsPid = initialTree.psPids[0];
    processGuard.track(activePsPid, 'loopC-ps-initial');

    const baseNodeSnap = await sampleProcess(mcpPid, { sampler: telemetry.sampler });
    mcpNodeSamples.push({ ...baseNodeSnap, ops: 0 });
    await telemetry.sampleGroup('loop_c_mcp_tree', [mcpPid], { ops: 0 });

    for (let round = 1; round <= hibernationRounds; round++) {
      const oldPsPid = activePsPid;
      const reqTs = Math.max(Date.now(), lastReqTs + 25);
      lastReqTs = reqTs;

      // On round 2, verify busy deferral: request hibernation while a read-only `wait` is in flight.
      if (round === 2) {
        const waitPromise = mcall('wait', { milliseconds: 260 });
        await delay(60);
        atomicJson(configFile, { hibernateRequestedAt: reqTs });
        const waitRes = await waitPromise;
        assert.equal(waitRes.isError, undefined, `In-flight wait must not abort on hibernation: ${extractMcpText(waitRes)}`);
        busyDeferralVerified = true;
      } else {
        atomicJson(configFile, { hibernateRequestedAt: reqTs });
      }

      const hibernateInjectedAt = Date.now();
      await telemetry.latencies.measure('loopC_hibernate_reclaim', async () => {
        await waitUntil(
          async () => {
            const st = await readJsonWithBusyRetry(stateFile, { maxAttempts: 3 });
            const acked = st.ok && typeof st.value?.hibernateAckAt === 'number' && st.value.hibernateAckAt >= reqTs;
            if (!acked) return false;
            if (isProcessAlive(oldPsPid)) return false;
            const { psPids } = await findBackendPowerShellPids(mcpPid, telemetry.sampler);
            return psPids.length === 0;
          },
          {
            timeoutMs: scaleTimeout(10000),
            intervalMs: 40,
            label: `loopC-soft-hibernate-round-${round}`,
            describe: async () => {
              const st = await readJsonWithBusyRetry(stateFile, { maxAttempts: 2 });
              const tree = await findBackendPowerShellPids(mcpPid, telemetry.sampler).catch(() => ({ psPids: [] }));
              return {
                reqTs,
                oldPsPid,
                oldAlive: isProcessAlive(oldPsPid),
                livePsPids: tree.psPids,
                stateAckAt: st.ok ? st.value?.hibernateAckAt : st.reason,
              };
            },
          },
        );
      });

      assert.equal(isProcessAlive(oldPsPid), false, `Old PowerShell PID ${oldPsPid} must have exited cleanly`);
      retiredPsPids.add(oldPsPid);
      cleanExits++;

      // Sample pure MCP Node process while backend is hibernated (zero PowerShell noise).
      const idleNodeSnap = await sampleProcess(mcpPid, { sampler: telemetry.sampler });
      mcpNodeSamples.push({ ...idleNodeSnap, ops: round - 0.5 });

      // Immediate desktop wake-up: cold rebuild via health, then warm reuse via list_windows.
      const healthRes = await telemetry.latencies.measure('loopC_wake_cold_health', () =>
        mcall('health', {}),
      );
      assert.equal(healthRes.isError, undefined, `Wake health failed at round ${round}: ${extractMcpText(healthRes)}`);
      const healthData = parsePrimaryJson(healthRes);
      assert.equal(healthData.ok, true);
      assert.ok(healthData.lastHibernatedAt, `Missing lastHibernatedAt after hibernation round ${round}`);
      assert.ok(
        (healthData.hibernation?.hibernateCount ?? 0) >= round,
        `Expected hibernateCount >= ${round}, got ${JSON.stringify(healthData.hibernation)}`,
      );

      const listRes = await telemetry.latencies.measure('loopC_wake_warm_list', () =>
        mcall('list_windows', {}),
      );
      assert.equal(listRes.isError, undefined, `Warm list_windows failed at round ${round}: ${extractMcpText(listRes)}`);
      const listData = parsePrimaryJson(listRes);
      assert.equal(listData.ok, true);
      assert.ok(Array.isArray(listData.windows), `Warm list_windows missing windows array at round ${round}`);

      telemetry.recordRecovery({
        id: `soft-hibernate-round-${round}`,
        injectedAtMs: hibernateInjectedAt,
        recoveredAtMs: Date.now(),
        succeeded: true,
      });

      const afterTree = await findBackendPowerShellPids(mcpPid, telemetry.sampler);
      assert.equal(
        afterTree.psPids.length,
        1,
        `Expected exactly 1 rebuilt PowerShell worker after wake round ${round}, got ${JSON.stringify(afterTree.psPids)}`,
      );
      const newPsPid = afterTree.psPids[0];
      assert.notEqual(newPsPid, oldPsPid, `Round ${round} must spawn a fresh PowerShell PID, not reuse ${oldPsPid}`);
      // Guard against Windows PID reuse on unrelated OS processes: verify no retired PowerShell
      // worker remains attached under the MCP server tree (every retired PID already passed
      // `isProcessAlive(oldPsPid) === false` upon hibernation exit above).
      for (const retired of retiredPsPids) {
        if (retired === newPsPid) continue;
        assert.equal(
          afterTree.psPids.includes(retired),
          false,
          `Orphan retired PowerShell PID ${retired} still alive under MCP tree`,
        );
      }

      activePsPid = newPsPid;
      processGuard.track(activePsPid, `loopC-ps-r${round}`);

      const postNodeSnap = await sampleProcess(mcpPid, { sampler: telemetry.sampler });
      mcpNodeSamples.push({ ...postNodeSnap, ops: round });
      await telemetry.sampleGroup('loop_c_mcp_tree', [mcpPid], { ops: round });
    }

    const mcpNodeSummary = summarizeProcessSeries(mcpNodeSamples, { warmupRatio: 0.2 });
    const mcpTreeSummary = telemetry.summarizeGroup('loop_c_mcp_tree', { warmupRatio: 0.2 });
    const loopCNodeEval = telemetry.recordBudgetCheck(
      evaluateResourceBudgets(mcpNodeSummary, loopBudgets.loopCMcpNode, 'loopC-mcp-node'),
    );
    const loopCTreeEval = telemetry.recordBudgetCheck(
      evaluateResourceBudgets(mcpTreeSummary, loopBudgets.loopCMcpTree, 'loopC-mcp-tree'),
    );
    const loopCResourceGates = {
      mcpNode: loopCNodeEval.gates,
      mcpTree: loopCTreeEval.gates,
    };
    const loopCGatesAgg = aggregateGateResults(loopCResourceGates);
    if (!loopCGatesAgg.passed) {
      const violations = [
        ...loopCNodeEval.violations.map(v => `mcpNode: ${v}`),
        ...loopCTreeEval.violations.map(v => `mcpTree: ${v}`),
      ];
      assert.fail(
        `Loop C 4D resource budget violation (${loopCGatesAgg.failedGates.join(', ')}): ${violations.join('; ')}`,
      );
    }

    const exitRate = hibernationRounds > 0 ? cleanExits / hibernationRounds : 1;
    assert.equal(exitRate, 1, `Expected 100% old PowerShell PID exit rate, got ${cleanExits}/${hibernationRounds}`);

    return {
      passed: true,
      hibernationRounds,
      cleanExits,
      exitRate,
      busyDeferralVerified,
      retiredPsPidCount: retiredPsPids.size,
      orphanPsPids: [...retiredPsPids].filter(pid => isProcessAlive(pid)).length,
      mcpNodeHandleStart: mcpNodeSummary.handleStart,
      mcpNodeHandleEnd: mcpNodeSummary.handleEnd,
      mcpNodeHandleDelta: mcpNodeSummary.handleDelta,
      mcpNodeSteadyHandleDelta: mcpNodeSummary.steadyHandleDelta,
      mcpNodePeakPrivateMb: mcpNodeSummary.peakPrivateMb,
      mcpNodePeakRssMb: mcpNodeSummary.peakRssMb,
      mcpNodePrivateSlopeMbPer100: mcpNodeSummary.private.slopeMbPer100Ops,
      mcpNodeTheilSenPrivateSlopeMbPer100: mcpNodeSummary.private.theilSenSlopeMbPer100Ops,
      mcpNodeTailMedianDeltaMb: mcpNodeSummary.private.tailMedianDeltaMb,
      resourceGates: loopCResourceGates,
    };
  } finally {
    await closeMcpClient(client, telemetry.sampler);
    await assertNoOrphanProcesses([mcpPid, ...retiredPsPids, ...(activePsPid ? [activePsPid] : [])], {
      waitTimeoutMs: scaleTimeout(4000),
      sampler: telemetry.sampler,
      label: 'loopC-teardown',
    });
  }
}

// ============================================================================
// Loop D — Privacy Curtain Rapid Toggle Soak
// ============================================================================

async function runLoopD({ soakRoot, rounds, telemetry, processGuard, loopBudgets }) {
  const loopRoot = path.join(soakRoot, 'loop-d');
  const controlDir = path.join(loopRoot, 'control');
  const localDir = path.join(loopRoot, 'local');
  const configFile = path.join(controlDir, 'config.json');
  const stateFile = path.join(controlDir, 'state.json');
  await mkdir(controlDir, { recursive: true });
  await mkdir(localDir, { recursive: true });
  await writeFile(configFile, JSON.stringify({}), 'utf8');

  const store = createHandoffStore({
    controlDir,
    watchInbox: false,
  });
  const crossGuard = createCrossLaneLoopGuard();

  const client = new McpTestClient(process.execPath, [SERVER_PATH], {
    env: buildIsolatedServerEnv({
      controlDir,
      configFile,
      stateFile,
      localDir,
      hibernatePollMs: 250,
      handoffFocusPollMs: 60,
    }),
  });
  const mcpPid = processGuard.track(client.child, 'loopD-mcp-server');
  const mcall = (shortName, args = {}) => client.call(`${TOOL_PREFIX}${shortName}`, args);

  const sessionId = 'sess-curtain-soak';
  const handoffFile = path.join(controlDir, 'handoff.json');
  const inboxDir = path.join(controlDir, 'handoff-inbox');
  const inboxJsonlFile = path.join(controlDir, 'handoff-inbox.jsonl');

  let failClosedRejections = 0;
  let corruptCurtainRejections = 0;
  let staleInboxRejections = 0;
  let recoveriesSucceeded = 0;
  let watchInboxVerified = false;

  const assertZeroStateDrift = async (expectedState, expectedCurtain, roundLabel) => {
    const snap = store.getSnapshot();
    const curtain = readPrivacyCurtain(controlDir);
    const disk = await readJsonWithBusyRetry(handoffFile);
    assert.equal(disk.ok, true, `handoff.json unreadable (${roundLabel}): ${disk.reason}`);

    assert.equal(snap.state, expectedState, `Memory state drift (${roundLabel})`);
    assert.equal(snap.privacyCurtain, expectedCurtain, `Memory privacyCurtain drift (${roundLabel})`);
    assert.equal(curtain.privacyCurtain, expectedCurtain, `readPrivacyCurtain drift (${roundLabel})`);
    assert.equal(curtain.active, expectedCurtain, `readPrivacyCurtain.active drift (${roundLabel})`);
    assert.equal(curtain.state, expectedState, `readPrivacyCurtain.state drift (${roundLabel})`);
    assert.equal(disk.value.state, snap.state, `Disk handoff.json state drift (${roundLabel})`);
    assert.equal(disk.value.privacyCurtain, snap.privacyCurtain, `Disk privacyCurtain drift (${roundLabel})`);
    assert.equal(disk.value.revision, snap.revision, `Disk revision drift (${roundLabel})`);
    assert.equal(disk.value.handoffId, snap.handoffId, `Disk handoffId drift (${roundLabel})`);
    assert.equal(disk.value.epoch, snap.epoch, `Disk epoch drift (${roundLabel})`);
  };

  const assertCurtainBlocksMcp = async (round, toolName = 'list_windows') => {
    const blockedRes = await telemetry.latencies.measure('loopD_curtain_reject', () =>
      mcall(toolName, toolName === 'find' ? { name: 'NonExistentSoakControl' } : {}),
    );
    assert.equal(
      blockedRes.isError,
      true,
      `Tool "${toolName}" MUST fail closed during privacyCurtain (round ${round}): ${extractMcpText(blockedRes)}`,
    );
    const text = extractMcpText(blockedRes);
    assert.ok(
      text.includes(PRIVACY_CURTAIN_ERROR),
      `Expected ${PRIVACY_CURTAIN_ERROR} during curtain (round ${round}), got: ${text}`,
    );
    failClosedRejections++;

    // Validate cross-lane v7 pre-dispatch metadata contract for privacy curtain denial.
    const v7 = buildDesktopV7({
      backend: 'uia',
      action: toolName,
      errorCode: PRIVACY_CURTAIN_ERROR,
      reason: 'privacy_curtain',
    });
    assert.equal(v7.dispatch, 'not_sent');
    assert.equal(v7.outcome, 'rejected');
    assert.equal(v7.recovery?.retryable, false);
    assert.equal(v7.recovery?.suggestedAction, 'human_handoff_required');
  };

  try {
    await client.init(scaleTimeout(30000));

    // Baseline verification before rapid toggles: curtain off -> list_windows succeeds.
    await assertZeroStateDrift('idle', false, 'baseline');
    const baseList = await mcall('list_windows', {});
    assert.equal(baseList.isError, undefined, `Loop D baseline list_windows failed: ${extractMcpText(baseList)}`);
    assert.equal(parsePrimaryJson(baseList).ok, true);
    await telemetry.sampleGroup('loop_d_mcp_tree', [mcpPid], { ops: 0 });

    for (let r = 0; r < rounds; r++) {
      const modeVariant = r % 4;
      const winHandle = String(90000 + r);

      // Seed prior desktop no-op repeats to verify human intervention clears loop state cleanly.
      crossGuard.recordDesktopAfter({
        sessionId,
        windowHandle: winHandle,
        action: 'click',
        targetKey: `btn_${r}`,
        beforeFingerprint: `dfp_same_${r}`,
        afterFingerprint: `dfp_same_${r}`,
      });
      crossGuard.recordDesktopAfter({
        sessionId,
        windowHandle: winHandle,
        action: 'click',
        targetKey: `btn_${r}`,
        beforeFingerprint: `dfp_same_${r}`,
        afterFingerprint: `dfp_same_${r}`,
      });

      const toggleStartMs = performance.now();

      if (modeVariant === 0) {
        // Path 0: requestHandoff (Class-A) -> MCP blocked -> inbox complete -> resuming_verify -> completeVerification -> idle.
        const rec = store.requestHandoff({
          sessionId,
          turn: r + 1,
          reason: 'password',
          riskLevel: 'high',
          outcomeState: 'not_dispatched',
          where: {
            surface: 'desktop',
            title: `Sensitive Prompt ${r}`,
            nativeWindowHandle: winHandle,
          },
        });
        assert.equal(rec.allowApproveOnce, false, 'Class-A password handoff must disallow approve_once');
        await assertZeroStateDrift('awaiting_human', true, `r${r}-m0-on`);
        await assertCurtainBlocksMcp(r, 'list_windows');

        await writeHandoffInboxAction(controlDir, {
          op: 'complete',
          handoffId: rec.handoffId,
          revision: rec.revision,
          source: 'desktop_overlay',
          sessionId,
        });
        const polled = store.pollInbox();
        assert.equal(polled.length, 1);
        assert.equal(polled[0].result.ok, true);
        assert.equal(polled[0].result.applied, true);
        await assertZeroStateDrift('resuming_verify', false, `r${r}-m0-verify`);

        const doneVerify = store.completeVerification(rec.handoffId, {
          sessionId,
          verifiedByTool: 'list_windows',
        });
        assert.equal(doneVerify.ok, true);
        assert.equal(doneVerify.applied, true);
      } else if (modeVariant === 1) {
        // Path 1: inbox pause -> MCP blocked -> inbox stop -> idle.
        await writeHandoffInboxAction(controlDir, {
          op: 'pause',
          source: 'native_overlay',
          sessionId,
          reason: `rapid_pause_${r}`,
        });
        const pausePolled = store.pollInbox();
        assert.equal(pausePolled.length, 1);
        assert.equal(pausePolled[0].result.applied, true);
        await assertZeroStateDrift('paused_by_user', true, `r${r}-m1-on`);
        await assertCurtainBlocksMcp(r, 'find');

        const activeId = store.getSnapshot().handoffId;
        await writeHandoffInboxAction(controlDir, {
          op: 'stop',
          handoffId: activeId,
          source: 'native_overlay',
          sessionId,
        });
        const stopPolled = store.pollInbox();
        assert.equal(stopPolled.length, 1);
        assert.equal(stopPolled[0].result.stopped, true);
      } else if (modeVariant === 2) {
        // Path 2: native overlay handoff-inbox.jsonl incremental append pause -> MCP blocked -> jsonl complete -> idle.
        const pauseLine = JSON.stringify({
          id: randomUUID(),
          op: 'pause',
          createdAt: Date.now(),
          source: 'native_overlay',
          sessionId,
          reason: `jsonl_pause_${r}`,
        });
        await appendFile(inboxJsonlFile, `${pauseLine}\n`, 'utf8');
        const pRes = store.pollInbox();
        assert.equal(pRes.length, 1);
        assert.equal(pRes[0].result.applied, true);
        await assertZeroStateDrift('paused_by_user', true, `r${r}-m2-on`);
        await assertCurtainBlocksMcp(r, 'list_windows');

        const snap = store.getSnapshot();
        const completeLine = JSON.stringify({
          id: randomUUID(),
          op: 'complete',
          handoffId: snap.handoffId,
          revision: snap.revision,
          createdAt: Date.now(),
          source: 'desktop_overlay',
          sessionId,
        });
        await appendFile(inboxJsonlFile, `${completeLine}\n`, 'utf8');
        const cRes = store.pollInbox();
        assert.equal(cRes.length, 1);
        assert.equal(cRes[0].result.applied, true);
        await assertZeroStateDrift('resuming_verify', false, `r${r}-m2-verify`);
        store.completeVerification(snap.handoffId, { sessionId, verifiedByTool: 'list_windows' });
      } else {
        // Path 3: requestHandoff -> stale inbox revision rejected (curtain stays ON) ->
        // periodic corrupt handoff.json fail-closed verification -> inbox stop -> clean recovery.
        const rec = store.requestHandoff({
          sessionId,
          turn: r + 1,
          reason: 'captcha',
          riskLevel: 'high',
        });
        await assertZeroStateDrift('awaiting_human', true, `r${r}-m3-on`);

        // Stale revision via inbox MUST be rejected and keep privacyCurtain active.
        await writeHandoffInboxAction(controlDir, {
          op: 'complete',
          handoffId: rec.handoffId,
          revision: Math.max(0, rec.revision - 1),
          source: 'desktop_overlay',
          sessionId,
        });
        const stalePolled = store.pollInbox();
        assert.equal(stalePolled.length, 1);
        assert.equal(stalePolled[0].result.ok, false);
        assert.equal(stalePolled[0].result.error, 'STALE_REVISION');
        staleInboxRejections++;
        await assertZeroStateDrift('awaiting_human', true, `r${r}-m3-after-stale`);
        await assertCurtainBlocksMcp(r, 'list_windows');

        // Every 8 rounds, corrupt handoff.json on disk to assert fail-closed MCP & reader behavior.
        if (r % 8 === 3) {
          await writeFile(handoffFile, '{truncated-corrupt-json', 'utf8');
          const corruptCurtain = readPrivacyCurtain(controlDir);
          assert.equal(corruptCurtain.privacyCurtain, true, 'Corrupt handoff.json must fail closed');
          assert.equal(corruptCurtain.error, PRIVACY_CURTAIN_ERROR);
          await assertCurtainBlocksMcp(r, 'list_windows');
          corruptCurtainRejections++;
        }

        // Release via inbox stop (rewrites valid atomic idle handoff.json).
        await writeHandoffInboxAction(controlDir, {
          op: 'stop',
          handoffId: rec.handoffId,
          source: 'native_overlay',
          sessionId,
        });
        const stopPolled = store.pollInbox();
        assert.equal(stopPolled.length, 1);
        assert.equal(stopPolled[0].result.stopped, true);
      }

      // Clear cross-lane loop state on human handoff completion and assert zero drift.
      crossGuard.onHumanIntervention({ sessionId });
      assert.equal(crossGuard.getSessionState(sessionId).size, 0);

      // Assert zero state drift after release + immediate real MCP recovery.
      await assertZeroStateDrift('idle', false, `r${r}-recovered`);

      const recoverRes = await telemetry.latencies.measure('loopD_curtain_recover', () =>
        mcall('list_windows', {}),
      );
      assert.equal(
        recoverRes.isError,
        undefined,
        `MCP list_windows failed to recover after privacyCurtain release (round ${r}): ${extractMcpText(recoverRes)}`,
      );
      const recoverData = parsePrimaryJson(recoverRes);
      assert.equal(recoverData.ok, true);
      assert.ok(Array.isArray(recoverData.windows));
      recoveriesSucceeded++;

      telemetry.latencies.record(performance.now() - toggleStartMs, 'loopD_toggle_cycle');

      // Inbox directory must have 0 unconsumed .json files and 0 .tmp files.
      let inboxRemaining = [];
      try {
        inboxRemaining = (await readdir(inboxDir)).filter(n => n.endsWith('.json') || n.endsWith('.tmp'));
      } catch {}
      assert.equal(
        inboxRemaining.length,
        0,
        `Unconsumed inbox files remaining at round ${r}: ${JSON.stringify(inboxRemaining)}`,
      );

      if (r % 3 === 0 || r === rounds - 1) {
        await telemetry.sampleGroup('loop_d_mcp_tree', [mcpPid], { ops: r + 1 });
      }
    }

    // Final live watcher verification: enable startWatching() and confirm automatic inbox delivery & recovery.
    store.startWatching({ pollIntervalMs: 30, idlePollIntervalMs: 60 });
    await writeHandoffInboxAction(controlDir, {
      op: 'pause',
      source: 'native_overlay',
      sessionId,
      reason: 'watch_verify',
    });
    await waitUntil(() => store.getSnapshot().privacyCurtain === true, {
      timeoutMs: scaleTimeout(3000),
      intervalMs: 25,
      label: 'loopD-watch-pause',
    });
    await assertCurtainBlocksMcp(rounds, 'list_windows');

    const watchId = store.getSnapshot().handoffId;
    await writeHandoffInboxAction(controlDir, {
      op: 'stop',
      handoffId: watchId,
      source: 'native_overlay',
      sessionId,
    });
    await waitUntil(() => store.getSnapshot().state === 'idle' && store.getSnapshot().privacyCurtain === false, {
      timeoutMs: scaleTimeout(3000),
      intervalMs: 25,
      label: 'loopD-watch-stop',
    });
    store.stopWatching();
    await assertZeroStateDrift('idle', false, 'post-watch-final');
    const postWatchList = await mcall('list_windows', {});
    assert.equal(postWatchList.isError, undefined);
    watchInboxVerified = true;

    const leftoverControlTmps = await listTmpFiles(controlDir);
    const leftoverInboxTmps = await listTmpFiles(inboxDir);
    assert.equal(leftoverControlTmps.length, 0, `Leftover controlDir .tmp files in Loop D: ${JSON.stringify(leftoverControlTmps)}`);
    assert.equal(leftoverInboxTmps.length, 0, `Leftover inboxDir .tmp files in Loop D: ${JSON.stringify(leftoverInboxTmps)}`);

    const loopDSummary = telemetry.summarizeGroup('loop_d_mcp_tree', { warmupRatio: 0.15 });
    const loopDEval = telemetry.recordBudgetCheck(
      evaluateResourceBudgets(loopDSummary, loopBudgets.loopD, 'loopD-mcp-tree'),
    );
    if (!loopDEval.passed) {
      assert.fail(
        `Loop D 4D resource budget violation (${loopDEval.failedGates.join(', ')}): ${loopDEval.violations.join('; ')}`,
      );
    }

    return {
      passed: true,
      rounds,
      failClosedRejections,
      corruptCurtainRejections,
      staleInboxRejections,
      recoveriesSucceeded,
      watchInboxVerified,
      finalRevision: store.getSnapshot().revision,
      stateDriftCount: 0,
      leftoverTmpCount: leftoverControlTmps.length + leftoverInboxTmps.length,
      resourceGates: loopDEval.gates,
    };
  } finally {
    store.close();
    await closeMcpClient(client, telemetry.sampler);
    await assertNoOrphanProcesses([mcpPid], {
      waitTimeoutMs: scaleTimeout(4000),
      sampler: telemetry.sampler,
      label: 'loopD-teardown',
    });
  }
}

// ============================================================================
// Suite Entrypoint
// ============================================================================

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));

  // Self-invoked child worker mode for Loop B multi-process CAS contention.
  if (cli.worker === 'loopB') {
    await runLoopBWorker(cli);
    return;
  }

  const soakRoot = await mkdtemp(path.join(os.tmpdir(), 'wcu-w6-soak-s3-'));
  if (process.platform === 'win32') {
    makePrivateTemp(soakRoot);
  }

  const telemetry = createTelemetrySession({
    runId: `soak-s3-${Date.now()}`,
    suiteId: 'soak-s3-cross-lane-artifacts',
    mode: cli.mode,
    gitSha: getGitSha(),
    timeseriesPath: cli.timeseries,
  });
  const processGuard = createProcessGuard({ sampler: telemetry.sampler });

  const loopBudgets = buildLoopBudgets(cli.mode);
  const loopResults = {
    loopA: null,
    loopB: null,
    loopC: null,
    loopD: null,
  };
  let passed = false;
  let failure = null;

  try {
    loopResults.loopA = await runLoopA({
      soakRoot,
      rounds: cli.rounds,
      telemetry,
      loopBudgets,
    });

    loopResults.loopB = await runLoopB({
      soakRoot,
      totalCasOps: cli.casOps,
      telemetry,
      processGuard,
      loopBudgets,
    });

    loopResults.loopC = await runLoopC({
      soakRoot,
      hibernationRounds: cli.hibernationRounds,
      telemetry,
      processGuard,
      loopBudgets,
    });

    loopResults.loopD = await runLoopD({
      soakRoot,
      rounds: cli.rounds,
      telemetry,
      processGuard,
      loopBudgets,
    });

    passed = true;
  } catch (err) {
    failure = {
      message: err?.message || String(err),
      code: err?.code || null,
      stack: err?.stack || null,
    };
  } finally {
    let cleanupError = null;
    try {
      await processGuard.cleanupAndAssertZeroOrphans({
        gracefulMs: 1000,
        waitExitMs: scaleTimeout(5000),
        orphanWaitMs: scaleTimeout(3000),
        label: 'soak-s3-final-guard',
      });
    } catch (err) {
      cleanupError = err;
      telemetry.zeroInterference.orphanPids += 1;
      passed = false;
      if (!failure) {
        failure = {
          message: err?.message || String(err),
          code: err?.code || null,
          stack: err?.stack || null,
        };
      }
    }

    const totalIterations =
      (loopResults.loopA?.rounds ?? 0) +
      (loopResults.loopB?.completedCasOps ?? 0) +
      (loopResults.loopC?.hibernationRounds ?? 0) +
      (loopResults.loopD?.rounds ?? 0);

    const gates = {
      loopA: loopResults.loopA?.resourceGates ?? { passed: false },
      loopB: loopResults.loopB?.resourceGates ?? { passed: false },
      loopC: loopResults.loopC?.resourceGates ?? { passed: false },
      loopD: loopResults.loopD?.resourceGates ?? { passed: false },
      zeroOrphanProcesses: {
        actual: telemetry.zeroInterference.orphanPids,
        limit: 0,
        passed: telemetry.zeroInterference.orphanPids === 0,
      },
    };
    const gateSummary = aggregateGateResults(gates);
    const overallPassed = passed && !cleanupError && gateSummary.passed;
    const baseReport = telemetry.buildReport({
      iterations: totalIterations,
      passed: overallPassed,
      gates,
    });
    const finalPassed = baseReport.passed && overallPassed;

    const report = {
      ...baseReport,
      passed: finalPassed,
      config: {
        mode: cli.mode,
        rounds: cli.rounds,
        hibernationRounds: cli.hibernationRounds,
        casOps: cli.casOps,
        budgets: loopBudgets,
      },
      gates: {
        ...gates,
        summary: gateSummary,
      },
      loops: loopResults,
      ...(failure ? { failure } : {}),
    };

    await telemetry.close();

    if (cli.report) {
      await mkdir(path.dirname(cli.report), { recursive: true });
      atomicJson(cli.report, report);
    }

    try {
      await rm(soakRoot, { recursive: true, force: true });
    } catch {}

    console.log(JSON.stringify(report, null, 2));

    if (!finalPassed || cleanupError) {
      process.exitCode = 1;
    }
  }
}

await main();
