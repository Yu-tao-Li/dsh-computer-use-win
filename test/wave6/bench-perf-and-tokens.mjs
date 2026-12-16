// Wave 6B W6B-06 Quantified Performance, Security & Token Micro-Benchmark Suite.
// Pure in-process Node.js ESM, zero third-party deps, zero foreground focus.
// Emits a structured JSON summary and asserts hard regression budgets across:
//   1. Linear O(N) budgetPrunedDesktopTree (500 & 2500 nodes) + bilingual focusQuery subtree folding
//   2. Artifact Bridge registerArtifact / registerDesktopArtifact / reverifyArtifact + 17 MiB streaming SHA-256 & 256 MiB ceiling
//   3. Activity Working Anchor latency, activeOsDialogs/registeredArtifact closure, #32770 hint safety & multi-turn continuity
//   4. OCR spatial-priority & compact token efficiency + pure-JS PNG 4K regionSummary throughput

import assert from 'node:assert/strict';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

import {
  ALL_SOURCE_LANES,
  ARTIFACT_ERROR_CODES,
  ARTIFACT_FULL_HASH_MAX_BYTES,
  ARTIFACT_HASH_SCOPES,
  ARTIFACT_REF_PREFIX,
  createArtifactBridge,
  isSensitiveDirectoryPath,
  registerDesktopArtifact,
  reverifyArtifact,
} from '../../mcp/artifact-bridge.mjs';
import {
  budgetOcr,
  budgetPrunedDesktopTree,
  bytesOf,
  formatDesktopOutline,
  pruneDesktopTreeSemantic,
} from '../../mcp/observation-budget.mjs';
import {
  buildWorkingAnchor,
  installActivity,
  parseToolResultMetadata,
} from '../../mcp/activity.mjs';
import { extractActiveAppHint } from '../../mcp/dsh-plugin.mjs';
import * as visualControls from '../../mcp/visual-controls.mjs';

function round2(n) {
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

function round4(n) {
  return Number.isFinite(n) ? Number(n.toFixed(4)) : 0;
}

function measureStats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
  return {
    runs: sorted.length,
    meanMs: round4(sum / Math.max(1, sorted.length)),
    p50Ms: round4(at(0.5)),
    p95Ms: round4(at(0.95)),
    maxMs: round4(sorted.at(-1) ?? 0),
  };
}

function benchmarkSync(fn, { warmup = 2, runs = 10 } = {}) {
  for (let i = 0; i < warmup; i++) fn();
  const samples = [];
  let lastResult;
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    lastResult = fn();
    samples.push(performance.now() - t0);
  }
  return { stats: measureStats(samples), result: lastResult };
}

async function benchmarkAsync(fn, { warmup = 2, runs = 10 } = {}) {
  for (let i = 0; i < warmup; i++) await fn();
  const samples = [];
  let lastResult;
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    lastResult = await fn();
    samples.push(performance.now() - t0);
  }
  return { stats: measureStats(samples), result: lastResult };
}

function countNodes(root) {
  if (!root || typeof root !== 'object') return 0;
  let total = 0;
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    total++;
    if (Array.isArray(cur.children)) {
      for (let i = cur.children.length - 1; i >= 0; i--) stack.push(cur.children[i]);
    }
  }
  return total;
}

function collectNodes(root, out = []) {
  if (!root || typeof root !== 'object') return out;
  out.push(root);
  for (const child of root.children ?? []) collectNodes(child, out);
  return out;
}

function estimateTokens(text) {
  // Deterministic BPE approximation (~3.8 ASCII chars or ~1.6 CJK chars per token).
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
  }
  const other = text.length - cjk;
  return Math.ceil(cjk / 1.6 + other / 3.8);
}

function assertThrowsCode(fn, expectedCode, label) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error, `Expected error ${expectedCode} (${label}), but succeeded.`);
  assert.equal(caught.code, expectedCode, `Expected ${expectedCode} (${label}), got ${caught.code}: ${caught.message}`);
}

function buildEnterpriseDesktopTree(rowCount, { targetRowIdx = 42, focusedRowIdx = 10 } = {}) {
  const navLinks = Array.from({ length: 24 }, (_, i) => ({
    id: `uia:rt:nav-${i}`,
    controlType: 'Hyperlink',
    name: `Department Section ${i + 1}`,
  }));
  const toolbarButtons = Array.from({ length: 12 }, (_, i) => ({
    id: `uia:rt:tb-${i}`,
    controlType: 'Button',
    name: i === 5 ? 'Export CSV' : `Tool Action ${i + 1}`,
  }));
  const footerLinks = Array.from({ length: 12 }, (_, i) => ({
    id: `uia:rt:ft-${i}`,
    controlType: 'Hyperlink',
    name: `Legal Notice Link ${i + 1}`,
  }));
  const rows = Array.from({ length: rowCount }, (_, r) => ({
    id: `uia:rt:row-${r}`,
    controlType: 'DataItem',
    name: `Row ${r}`,
    children: [
      { id: `uia:rt:row-${r}-id`, controlType: 'Text', name: `Invoice #${1000 + r}` },
      { id: `uia:rt:row-${r}-amt`, controlType: 'Text', name: `USD ${(r + 1) * 15}.00` },
      { id: `uia:rt:row-${r}-cb`, controlType: 'CheckBox', name: 'Select' },
      {
        id: `uia:rt:row-${r}-open`,
        controlType: 'Button',
        name: 'Open',
        ...(r === focusedRowIdx ? { hasKeyboardFocus: true } : {}),
      },
    ],
  }));

  return {
    id: 'uia:rt:win-root',
    controlType: 'Window',
    name: 'Enterprise Finance Hub - Desktop',
    nativeWindowHandle: 9101,
    children: [
      {
        id: 'uia:rt:titlebar',
        controlType: 'TitleBar',
        name: 'Enterprise Finance Hub',
        children: [{ id: 'uia:rt:tb-min', controlType: 'Button', name: 'Minimize' }],
      },
      {
        id: 'uia:rt:tabs',
        controlType: 'Tab',
        name: 'Workspace Tabs',
        children: [
          { id: 'uia:rt:tab-home', controlType: 'TabItem', name: 'Overview' },
          { id: 'uia:rt:tab-inv', controlType: 'TabItem', name: 'Invoices', selected: true },
          { id: 'uia:rt:tab-cfg', controlType: 'TabItem', name: 'Settings' },
        ],
      },
      {
        id: 'uia:rt:nav',
        controlType: 'Pane',
        name: 'Navigation Sidebar',
        children: navLinks,
      },
      {
        id: 'uia:rt:toolbar',
        controlType: 'ToolBar',
        name: 'Main Toolbar',
        children: toolbarButtons,
      },
      {
        id: 'uia:rt:table',
        controlType: 'Table',
        name: 'Invoices Grid',
        children: rows,
      },
      {
        id: 'uia:rt:footer',
        controlType: 'Pane',
        name: 'Footer Links',
        children: footerLinks,
      },
      {
        id: 'uia:rt:dlg-save',
        controlType: 'Dialog',
        className: '#32770',
        name: 'Save Confirmation',
        children: [
          { id: 'uia:rt:dlg-msg', controlType: 'Text', name: 'Confirm export destination?' },
          { id: 'uia:rt:dlg-ok', controlType: 'Button', name: 'Confirm' },
        ],
      },
    ],
    _meta: { targetRowIdx, focusedRowIdx },
  };
}

const PNG_SIG = Buffer.from('89504e470d0a1a0a', 'hex');
function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

function encodeRgbaPng(width, height, pixelFn) {
  const stride = width * 4 + 1;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    rows[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b, a = 255] = pixelFn(x, y);
      const off = rowOff + 1 + x * 4;
      rows[off] = r;
      rows[off + 1] = g;
      rows[off + 2] = b;
      rows[off + 3] = a;
    }
  }
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(rows, { level: 1 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'wcu-w6b-bench-'));
const createdLinks = [];
const report = {
  suite: 'wave6/bench-perf-and-tokens',
  passed: false,
  nodeVersion: process.version,
  platform: process.platform,
  benchmarks: {},
};

try {
  // =========================================================================
  // 1. Desktop Tree O(N) Throughput (500 & 2500 nodes) + FocusQuery Folding
  // =========================================================================
  {
    const raw500 = buildEnterpriseDesktopTree(88, { targetRowIdx: 42, focusedRowIdx: 10 });
    const raw2500 = buildEnterpriseDesktopTree(488, { targetRowIdx: 420, focusedRowIdx: 10 });
    delete raw500._meta;
    delete raw2500._meta;

    const nodes500 = countNodes(raw500);
    const nodes2500 = countNodes(raw2500);
    assert.ok(nodes500 >= 490 && nodes500 <= 520, `Expected ~500 nodes, got ${nodes500}`);
    assert.ok(nodes2500 >= 2490 && nodes2500 <= 2520, `Expected ~2500 nodes, got ${nodes2500}`);

    const bench500 = benchmarkSync(
      () => budgetPrunedDesktopTree(raw500, { maxBytes: 12000 }),
      { warmup: 3, runs: 15 },
    );
    const bench2500 = benchmarkSync(
      () => budgetPrunedDesktopTree(raw2500, { maxBytes: 12000 }),
      { warmup: 3, runs: 15 },
    );
    const bench2500Focused = benchmarkSync(
      () => budgetPrunedDesktopTree(raw2500, { focusQuery: '导出 CSV Invoice #1420', maxBytes: 12000 }),
      { warmup: 3, runs: 15 },
    );

    assert.ok(bytesOf(bench2500.result.tree) <= 12000, '2500-node budgeted tree must fit <= 12000B');
    assert.ok(
      bench2500.stats.p50Ms < 30,
      `HARD BUDGET FAILED: 2500-node budgetPrunedDesktopTree p50=${bench2500.stats.p50Ms}ms (limit < 30ms)`,
    );
    assert.ok(
      bench2500Focused.stats.p50Ms < 30,
      `HARD BUDGET FAILED: 2500-node focused budgetPrunedDesktopTree p50=${bench2500Focused.stats.p50Ms}ms (limit < 30ms)`,
    );

    const scalingRatio = round2(bench2500.stats.p50Ms / Math.max(bench500.stats.p50Ms, 0.2));
    assert.ok(scalingRatio < 12, `Expected near-linear scaling from 500 -> 2500 nodes, got ${scalingRatio}x`);

    // Verify target controls, active #32770 dialog, focused control, and top landmarks survive focusQuery folding
    const focusedTreeNodes = collectNodes(bench2500Focused.result.tree);
    assert.ok(focusedTreeNodes.some(n => n.id === 'uia:rt:tb-5'), 'Target Export CSV control must survive');
    assert.ok(focusedTreeNodes.some(n => n.id === 'uia:rt:row-420-id'), 'Target Invoice #1420 row text must survive');
    assert.ok(focusedTreeNodes.some(n => n.id === 'uia:rt:row-420-open'), 'Target Invoice #1420 row Open button must survive');
    assert.ok(focusedTreeNodes.some(n => n.id === 'uia:rt:row-10-open'), 'Focused control must survive');
    assert.ok(focusedTreeNodes.some(n => n.id === 'uia:rt:dlg-ok'), 'Active #32770 Dialog Confirm button must survive');
    assert.ok(focusedTreeNodes.some(n => n.id === 'uia:rt:tab-inv'), 'Selected TabItem top landmark must survive');
    assert.ok(focusedTreeNodes.some(n => n.collapsed === true), 'Irrelevant subtrees must collapse cleanly');

    // Measure full desktop outline token/char reduction with focusQuery on 2500-node noisy tree
    const baselineOutline = formatDesktopOutline(raw2500, { maxLines: 5000, maxChars: 400000 });
    const focusedOutline = formatDesktopOutline(raw2500, {
      focusQuery: '导出 CSV Invoice #1420',
      maxLines: 5000,
      maxChars: 400000,
    });
    const charReductionPct = round2(((baselineOutline.chars - focusedOutline.chars) / baselineOutline.chars) * 100);
    const baseTokens = estimateTokens(baselineOutline.text);
    const focusTokens = estimateTokens(focusedOutline.text);
    const tokenReductionPct = round2(((baseTokens - focusTokens) / baseTokens) * 100);

    assert.ok(charReductionPct >= 35, `Expected >= 35% char reduction, got ${charReductionPct}%`);
    assert.ok(tokenReductionPct >= 35, `Expected >= 35% token reduction, got ${tokenReductionPct}%`);
    assert.ok(focusedOutline.text.includes('Export CSV'), 'Focused outline keeps Export CSV');
    assert.ok(focusedOutline.text.includes('Invoice #1420'), 'Focused outline keeps Invoice #1420');
    assert.ok(focusedOutline.text.includes('Confirm'), 'Focused outline keeps #32770 Dialog Confirm');
    assert.match(
      focusedOutline.text,
      /\[collapsed: .+, \d+ items; clear focusQuery to expand\]/,
      'Collapsed summary line must use deterministic format',
    );

    // Also measure pruneDesktopTreeSemantic + focusQuery on 2500 nodes
    const semantic2500 = benchmarkSync(
      () => pruneDesktopTreeSemantic(raw2500, { focusQuery: '导出 CSV Invoice #1420', maxBytes: 12000 }),
      { warmup: 2, runs: 10 },
    );
    assert.ok(semantic2500.stats.p50Ms < 40, `2500-node semantic prune + focusQuery p50=${semantic2500.stats.p50Ms}ms`);

    report.benchmarks.desktopTreeBudget = {
      nodes500,
      nodes2500,
      budget500: bench500.stats,
      budget2500: bench2500.stats,
      budget2500Focused: bench2500Focused.stats,
      semantic2500Focused: semantic2500.stats,
      scalingRatio5x: scalingRatio,
      outlineBaselineChars: baselineOutline.chars,
      outlineFocusedChars: focusedOutline.chars,
      charReductionPct,
      outlineBaselineEstTokens: baseTokens,
      outlineFocusedEstTokens: focusTokens,
      tokenReductionPct,
      collapsedBranches: focusedOutline.focus?.collapsedBranches ?? 0,
      collapsedNodes: focusedOutline.focus?.collapsedNodes ?? 0,
      targetSurvivalRate: 1.0,
    };
  }

  // =========================================================================
  // 2. Artifact Bridge Throughput, Desktop Bridge, Lineage & 17 MiB Streaming SHA-256 / 256 MiB Ceiling
  // =========================================================================
  {
    const allowedDir = path.join(tempRoot, 'artifacts');
    const outsideDir = path.join(tempRoot, 'outside');
    const ctrlDir = path.join(tempRoot, 'control');
    const sshSubDir = path.join(allowedDir, '.ssh');
    mkdirSync(allowedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(ctrlDir, { recursive: true });
    mkdirSync(sshSubDir, { recursive: true });

    assert.ok(ALL_SOURCE_LANES.includes('desktop_file'));
    assert.ok(ALL_SOURCE_LANES.includes('screenshot'));
    assert.equal(isSensitiveDirectoryPath('C:\\Windows\\System32\\cmd.exe', { platform: 'win32' }), true);
    assert.equal(isSensitiveDirectoryPath(path.join(sshSubDir, 'id_rsa')), true);
    assert.equal(isSensitiveDirectoryPath(path.join(allowedDir, 'report.csv')), false);

    let fakeNow = 1_767_000_000_000;
    const bridge = createArtifactBridge({
      controlDir: ctrlDir,
      allowedRoots: [allowedDir],
      maxEntries: 64,
      now: () => (fakeNow += 10),
    });

    // Security gates on registerDesktopArtifact: executable, sensitive dir, symlink/junction
    const execFile = path.join(allowedDir, 'dropper.ps1');
    const sshKeyFile = path.join(sshSubDir, 'id_rsa');
    const outsideFile = path.join(outsideDir, 'secret.txt');
    writeFileSync(execFile, 'Write-Host "nope"');
    writeFileSync(sshKeyFile, 'PRIVATE KEY DATA');
    writeFileSync(outsideFile, 'outside secret');

    assertThrowsCode(
      () => bridge.registerDesktopArtifact(execFile, { sessionId: 'bench-s1' }),
      ARTIFACT_ERROR_CODES.EXECUTABLE_FORBIDDEN,
      'registerDesktopArtifact blocks executable extensions',
    );
    assertThrowsCode(
      () => bridge.registerDesktopArtifact(sshKeyFile, { sessionId: 'bench-s1' }),
      ARTIFACT_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
      'registerDesktopArtifact blocks sensitive .ssh directory',
    );

    const juncEscape = path.join(allowedDir, 'junc_escape');
    symlinkSync(outsideDir, juncEscape, 'junction');
    createdLinks.push(juncEscape);
    assertThrowsCode(
      () => bridge.registerDesktopArtifact(path.join(juncEscape, 'secret.txt'), { sessionId: 'bench-s1' }),
      ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS,
      'registerDesktopArtifact blocks junction escape',
    );

    // Register downloaded CSV -> simulate Excel Ctrl+S in-place edit -> reverify refresh & child revision
    const csvFile = path.join(allowedDir, 'q4_budget.csv');
    writeFileSync(csvFile, 'dept,total\neng,1000\n');
    const baseRec = bridge.registerArtifact({
      filePath: csvFile,
      sourceLane: 'browser_cdp',
      origin: 'https://erp.example.test',
      sessionId: 'bench-s1',
    });
    assert.equal(baseRec.ref, `${ARTIFACT_REF_PREFIX}${baseRec.id}`);
    assert.equal(baseRec.version, 1);

    // Every listRecent / listRecentArtifacts entry includes ref
    const listed = bridge.listRecent({ sessionId: 'bench-s1', limit: 5 });
    assert.equal(listed[0].ref, `${ARTIFACT_REF_PREFIX}${baseRec.id}`);

    // Desktop screenshot lane & lineage via standalone registerDesktopArtifact
    const shotFile = path.join(allowedDir, 'capture.png');
    writeFileSync(shotFile, PNG_SIG);
    const shotRec = registerDesktopArtifact(shotFile, {
      bridge,
      sessionId: 'bench-s1',
      sourceLane: 'screenshot',
      parentArtifactId: baseRec.id,
    });
    assert.equal(shotRec.sourceLane, 'screenshot');
    assert.equal(shotRec.ref, `${ARTIFACT_REF_PREFIX}${shotRec.id}`);
    assert.equal(shotRec.parentArtifactId, baseRec.id);
    assert.equal(shotRec.version, 2);

    // Simulate in-place edit (Ctrl+S): parent resolve fails TOCTOU; reverify with wrong expectedLineage fails LINEAGE_MISMATCH
    writeFileSync(csvFile, 'dept,total\neng,1000\nops,2450\n');
    assertThrowsCode(
      () => bridge.resolveArtifactRef(baseRec.ref, { sessionId: 'bench-s1' }),
      ARTIFACT_ERROR_CODES.TOCTOU_CHANGED,
      'stale parent fails TOCTOU before reverify',
    );
    assertThrowsCode(
      () => bridge.reverifyArtifact(baseRec.id, { sessionId: 'bench-s1', expectedLineage: shotRec.id }),
      ARTIFACT_ERROR_CODES.LINEAGE_MISMATCH,
      'reverify rejects mismatched expectedLineage',
    );

    // Mint linked child revision (parent remains immutable and stale; child resolves cleanly)
    const childRev = reverifyArtifact(baseRec.id, {
      bridge,
      sessionId: 'bench-s1',
      expectedLineage: { rootArtifactId: baseRec.id, expectedVersion: 1 },
      mintRevision: true,
    });
    assert.equal(childRev.mode, 'child_revision');
    assert.equal(childRev.parentArtifactId, baseRec.id);
    assert.equal(childRev.version, 2);
    assert.equal(childRev.ref, `${ARTIFACT_REF_PREFIX}${childRev.id}`);
    assert.notEqual(childRev.id, baseRec.id);
    assertThrowsCode(
      () => bridge.resolveArtifactRef(baseRec.ref, { sessionId: 'bench-s1' }),
      ARTIFACT_ERROR_CODES.TOCTOU_CHANGED,
      'immutable parent stays TOCTOU-locked after child revision mint',
    );
    const resolvedChild = bridge.resolveArtifactRef(childRev.ref, { sessionId: 'bench-s1' });
    assert.equal(resolvedChild.ref, childRev.ref);
    assert.equal(resolvedChild.record.parentArtifactId, baseRec.id);
    const lineageChain = bridge.getArtifactLineage(childRev.id, { sessionId: 'bench-s1' });
    assert.deepEqual(lineageChain.map(r => r.id), [baseRec.id, childRev.id]);

    // Throughput micro-benchmarks (registerArtifact, registerDesktopArtifact, reverifyArtifact)
    const benchFile = path.join(allowedDir, 'bench_item.csv');
    writeFileSync(benchFile, 'k,v\n'.repeat(128));
    const regBench = benchmarkSync(
      () => bridge.registerArtifact({ filePath: benchFile, sourceLane: 'browser_cdp', sessionId: 'bench-s2' }),
      { warmup: 3, runs: 25 },
    );
    const deskBench = benchmarkSync(
      () => bridge.registerDesktopArtifact(benchFile, { sessionId: 'bench-s2', sourceLane: 'desktop_file' }),
      { warmup: 3, runs: 25 },
    );
    let revSeq = 0;
    const revTarget = bridge.registerDesktopArtifact(benchFile, { sessionId: 'bench-s2' });
    const reverifyBench = benchmarkSync(() => {
      writeFileSync(benchFile, `k,v\nrow_${revSeq++},42\n`);
      return bridge.reverifyArtifact(revTarget.id, { sessionId: 'bench-s2' });
    }, { warmup: 2, runs: 20 });

    assert.ok(regBench.stats.p50Ms < 20, `registerArtifact p50 too slow: ${regBench.stats.p50Ms}ms`);
    assert.ok(deskBench.stats.p50Ms < 20, `registerDesktopArtifact p50 too slow: ${deskBench.stats.p50Ms}ms`);
    assert.ok(reverifyBench.stats.p50Ms < 25, `reverifyArtifact p50 too slow: ${reverifyBench.stats.p50Ms}ms`);

    // RT-10: Streaming full-file SHA-256 speed on 17 MiB file (< 250ms) + fail-closed > 256 MiB rejection
    assert.equal(ARTIFACT_FULL_HASH_MAX_BYTES, 256 * 1024 * 1024);
    const largePath = path.join(allowedDir, 'streaming_17mib.csv');
    const largeSize = 17 * 1024 * 1024;
    let largeRegBench;
    let largeReverifyBench;
    let largeRec;
    try {
      const fd = openSync(largePath, 'w');
      try {
        writeSync(fd, Buffer.from('HEAD_COL1,HEAD_COL2\n'), 0, 20, 0);
        truncateSync(largePath, largeSize);
        writeSync(fd, Buffer.from('TAIL_COL1,TAIL_COL2\n'), 0, 20, largeSize - 20);
      } finally {
        closeSync(fd);
      }
      largeRegBench = benchmarkSync(
        () => bridge.registerArtifact({ filePath: largePath, sourceLane: 'desktop_file', sessionId: 'bench-lg' }),
        { warmup: 1, runs: 6 },
      );
      largeRec = largeRegBench.result;
      assert.equal(largeRec.hashMode, 'full');
      assert.equal(largeRec.hashScope, ARTIFACT_HASH_SCOPES.FULL);
      assert.equal(largeRec.hashScope, 'full');
      largeReverifyBench = benchmarkSync(
        () => bridge.reverifyArtifact(largeRec.id, { sessionId: 'bench-lg' }),
        { warmup: 1, runs: 6 },
      );
      assert.ok(largeRegBench.stats.p50Ms < 250, `17MiB streaming full register p50 too slow: ${largeRegBench.stats.p50Ms}ms`);
      assert.ok(largeReverifyBench.stats.p50Ms < 250, `17MiB streaming full reverify p50 too slow: ${largeReverifyBench.stats.p50Ms}ms`);
    } finally {
      try { unlinkSync(largePath); } catch {}
    }

    // Files > 256 MiB (ARTIFACT_FULL_HASH_MAX_BYTES) MUST fail closed with WCU_ARTIFACT_FILE_TOO_LARGE
    const oversizePath = path.join(allowedDir, 'oversize_257mib.csv');
    const oversizeBytes = ARTIFACT_FULL_HASH_MAX_BYTES + 1024 * 1024;
    try {
      const fdOver = openSync(oversizePath, 'w');
      try {
        writeSync(fdOver, Buffer.from('OVER_HEAD\n'), 0, 10, 0);
        truncateSync(oversizePath, oversizeBytes);
      } finally {
        closeSync(fdOver);
      }
      assertThrowsCode(
        () => bridge.registerArtifact({ filePath: oversizePath, sourceLane: 'desktop_file', sessionId: 'bench-lg' }),
        ARTIFACT_ERROR_CODES.FILE_TOO_LARGE,
        '>256 MiB file must fail closed with WCU_ARTIFACT_FILE_TOO_LARGE',
      );
      const oversizeSig = bridge.snapshotFileSignature(oversizePath, { expectedRoot: allowedDir });
      assert.equal(oversizeSig.exists, true);
      assert.equal(oversizeSig.valid, false);
      assert.equal(oversizeSig.errorCode, ARTIFACT_ERROR_CODES.FILE_TOO_LARGE);
    } finally {
      try { unlinkSync(oversizePath); } catch {}
    }

    report.benchmarks.artifactBridge = {
      registerArtifact: regBench.stats,
      registerDesktopArtifact: deskBench.stats,
      reverifyArtifact: reverifyBench.stats,
      boundary17MiBRegister: largeRegBench.stats,
      boundary17MiBReverify: largeReverifyBench.stats,
      boundaryHashScope: largeRec.hashScope,
      oversize257MiBRejected: true,
      lineageVerified: true,
    };
  }

  // =========================================================================
  // 3. Activity Working Anchor Latency, activeOsDialogs/registeredArtifact, #32770 & Multi-Turn Continuity
  // =========================================================================
  {
    const activitySrc = readFileSync(new URL('../../mcp/activity.mjs', import.meta.url), 'utf8');
    const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'])\/\/.*$/gm, '$1');
    assert.equal(/[\u4e00-\u9fff]/.test(stripComments(activitySrc)), false, 'activity.mjs must have 0 Chinese chars');

    // G4-5: activeOsDialogs (from list_windows) + registeredArtifact parsed & anchored
    const listWinMeta = parseToolResultMetadata(
      {
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            windows: [
              { nativeWindowHandle: '0x1001', name: 'Q4_Report.xlsx - Excel', className: 'XLMAIN', processName: 'EXCEL.EXE' },
              { nativeWindowHandle: '0x3F40', name: 'Open File', className: '#32770', processName: 'msedge.exe' },
            ],
            activeOsDialogs: [
              { nativeWindowHandle: '0x3F40', kind: 'file_open', requiresHumanHandoff: false, parentBrowserTab: 't1' },
            ],
          }),
        }],
      },
      {},
      'list_windows',
    );
    assert.equal(listWinMeta.osDialog?.kind, 'file_open');
    assert.equal(listWinMeta.osDialog?.title, 'Open File');
    assert.equal(listWinMeta.osDialog?.className, '#32770');
    assert.equal(listWinMeta.activeOsDialogs?.length, 1);

    // G4-8: #32770 desktop step carrying $artifact: must NOT bypass #32770 filtering in extractActiveAppHint
    const dlgArtifactStepWithProc = parseToolResultMetadata(
      {
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            deliveredTo: { title: 'Open', className: '#32770', processName: 'msedge.exe', nativeWindowHandle: '0x3F40' },
          }),
        }],
      },
      { elementId: 'uia:rt:1148', value: '$artifact:art_a1b2c3d4' },
      'set_value',
    );
    assert.equal(dlgArtifactStepWithProc.windowClass, '#32770');
    assert.equal(dlgArtifactStepWithProc.pageTitle, undefined);

    const dlgArtifactStepNoProc = parseToolResultMetadata(
      {
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            deliveredTo: { title: 'Save As', className: '#32770', nativeWindowHandle: '0x3F41' },
          }),
        }],
      },
      { elementId: 'uia:rt:1148', value: '$artifact:art_a1b2c3d4' },
      'set_value',
    );
    assert.equal(dlgArtifactStepNoProc.windowClass, '#32770');
    assert.equal(dlgArtifactStepNoProc.pageTitle, undefined);

    const appHint1 = extractActiveAppHint({
      steps: [
        { lane: 'desktop', desktopWindow: { processName: 'EXCEL.EXE', title: 'Q4_Report.xlsx - Excel', windowClass: 'XLMAIN' } },
        dlgArtifactStepWithProc,
        dlgArtifactStepNoProc,
      ],
    });
    assert.equal(appHint1.key, 'win:excel', 'extractActiveAppHint must skip #32770 $artifact: steps and preserve Excel');

    // Live installActivity multi-turn resume continuity (Turn 1 -> short Turn 2) + activeOsDialogs + registeredArtifact
    const handlers = {};
    const disposers = [];
    const activity = installActivity(
      {
        on: (name, fn) => { handlers[name] = fn; },
        effect: (fn) => disposers.push(fn()),
        logger: { error: (e) => { throw e; }, warn: () => {} },
      },
      path.join(tempRoot, 'bench-activity.json'),
      { getSettings: () => ({ progressOverlayEnabled: false }) },
    );

    let resumeAnchor = '';
    try {
      const session = { id: 'sess-resume-bench' };
      const runCall = (turn, tool, args, payload) =>
        handlers['tools/execute'](
          {
            name: `mcp__wincu__windows_computer_use_${tool}`,
            arguments: args,
            agent: { session, phase: { kind: 'running', turn } },
            signal: new AbortController().signal,
          },
          async () => ({ isError: false, content: [{ type: 'text', text: JSON.stringify(payload) }] }),
        );

      // Turn 1: browser origin -> desktop Excel edit -> registeredArtifact -> activeOsDialogs
      await runCall(1, 'snapshot', { browserTab: 't1' }, {
        ok: true,
        tab: { url: 'https://portal.example.test/reports', title: 'Reports' },
      });
      await runCall(1, 'activate_window', { windowTitle: 'Excel' }, {
        ok: true,
        window: { name: 'Q4_Report.xlsx - Excel', processName: 'EXCEL.EXE', className: 'XLMAIN', nativeWindowHandle: '0x1001' },
      });
      await runCall(1, 'click', { elementId: 'uia:rt:save' }, {
        ok: true,
        deliveredTo: { title: 'Q4_Report.xlsx - Excel', processName: 'EXCEL.EXE', className: 'XLMAIN', nativeWindowHandle: '0x1001' },
        registeredArtifact: { id: 'art_deadbeef', ref: '$artifact:art_deadbeef', basename: 'Q4_Final.xlsx', executableRisk: false },
      });
      await runCall(1, 'list_windows', {}, {
        ok: true,
        windows: [
          { nativeWindowHandle: '0x1001', name: 'Q4_Report.xlsx - Excel', className: 'XLMAIN', processName: 'EXCEL.EXE' },
          { nativeWindowHandle: '0x3F40', name: 'Open', className: '#32770', processName: 'msedge.exe' },
        ],
        activeOsDialogs: [{ nativeWindowHandle: '0x3F40', kind: 'file_open' }],
      });
      await runCall(1, 'set_value', { nativeWindowHandle: '0x3F40', elementId: 'uia:rt:1148', value: '$artifact:art_deadbeef' }, {
        ok: true,
        deliveredTo: { title: 'Open', processName: 'msedge.exe', nativeWindowHandle: '0x3F40' },
      });

      const tl1 = activity.getTurnTimeline(session.id, 1);
      // Even though set_value response omitted className, installActivity backfilled #32770 from activeOsDialogs!
      assert.equal(tl1.steps[4].windowClass, '#32770');
      assert.equal(extractActiveAppHint(tl1).key, 'win:excel');

      const turn1Anchor = buildWorkingAnchor(tl1);
      assert.ok(turn1Anchor.length <= 350);
      assert.match(turn1Anchor, /file=art_deadbeef:"Q4_Final\.xlsx"/);
      assert.match(turn1Anchor, /osDialog=file_open:"Open"/);

      handlers['session/event'](session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });

      // Turn 2: short 1-step follow-up resume
      await runCall(2, 'snapshot', { browserTab: 't1' }, {
        ok: true,
        tab: { url: 'https://portal.example.test/upload', title: 'Upload' },
      });
      const tl2 = activity.getTurnTimeline(session.id, 2);
      resumeAnchor = buildWorkingAnchor(tl2);
      assert.ok(resumeAnchor.length > 0 && resumeAnchor.length <= 350, `Resume anchor length=${resumeAnchor.length}`);
      assert.match(resumeAnchor, /^[\x20-\x7e]+$/, 'Resume anchor must be 100% ASCII');
      assert.match(resumeAnchor, /origin=https:\/\/portal\.example\.test/);
      assert.match(resumeAnchor, /win="Q4_Report\.xlsx - Excel"/);
      assert.match(resumeAnchor, /file=art_deadbeef:"Q4_Final\.xlsx"/);
      assert.match(resumeAnchor, /prev=t1:/);
    } finally {
      activity.close();
      for (const d of disposers) d?.();
    }

    // Working Anchor generation latency on 60-step cross-lane timeline
    const steps60 = Array.from({ length: 60 }, (_, i) => {
      if (i % 15 === 0) {
        return {
          tool: 'list_windows',
          ok: true,
          lane: 'bridge',
          activeOsDialogs: [{ nativeWindowHandle: '0x3F40', kind: 'file_open', title: 'Open File' }],
        };
      }
      if (i % 10 === 0) {
        return {
          tool: 'click',
          ok: true,
          lane: 'desktop',
          desktopWindow: { processName: 'EXCEL.EXE', title: 'Budget_2026.xlsx - Excel', windowClass: 'XLMAIN' },
          registeredArtifact: { id: `art_000000${String(i).padStart(2, '0')}`, basename: `Budget_${i}.xlsx`, executableRisk: false },
        };
      }
      return {
        tool: i % 2 === 0 ? 'snapshot' : 'click',
        ok: true,
        lane: 'browser',
        origin: 'https://erp.example.test',
        pageTitle: `ERP Dashboard Step ${i}`,
      };
    });
    const anchorBench = benchmarkSync(
      () => buildWorkingAnchor({ steps: steps60, turn: 2, priorContext: { priorTurn: 1, priorSteps: 8, narrative: 'browser>download>desktop' } }),
      { warmup: 20, runs: 400 },
    );
    assert.ok(anchorBench.result.length <= 350);
    assert.ok(anchorBench.stats.meanMs < 2.0, `buildWorkingAnchor mean too slow: ${anchorBench.stats.meanMs}ms`);
    assert.ok(anchorBench.stats.p95Ms < 5.0, `buildWorkingAnchor p95 too slow: ${anchorBench.stats.p95Ms}ms`);

    report.benchmarks.activityAnchor = {
      anchor60StepsLatency: anchorBench.stats,
      anchor60StepsChars: anchorBench.result.length,
      resumeAnchorChars: resumeAnchor.length,
      resumeAnchorAsciiOnly: /^[\x20-\x7e]+$/.test(resumeAnchor),
      activeOsDialogsParsed: true,
      registeredArtifactParsed: true,
      dialog32770HintFiltered: true,
    };
  }

  // =========================================================================
  // 4. OCR Spatial Pruning Token Efficiency + Pure-JS PNG 4K Region Summary
  // =========================================================================
  {
    const ocrLines = [
      { text: 'Approval Center - Details', confidence: 0.98, boundingBox: { x: 20, y: 14, width: 320, height: 22 }, words: [{ text: 'Approval', x: 20, y: 14, width: 90, height: 22 }] },
      { text: '返回', confidence: 0.99, boundingBox: { x: 1180, y: 14, width: 60, height: 22 }, words: [{ text: '返回', x: 1180, y: 14, width: 60, height: 22 }] },
    ];
    for (let i = 0; i < 116; i++) {
      const y = 90 + i * 6;
      const lineText = `Audit line ${i + 1}: standard contract clause and settlement reference REC-${20000 + i}`;
      ocrLines.push({
        text: lineText,
        confidence: 0.93,
        boundingBox: { x: 40, y, width: 840, height: 14 },
        words: [{ text: `REC-${20000 + i}`, x: 640, y, width: 90, height: 14 }],
      });
    }
    ocrLines.push(
      { text: '取消', confidence: 0.99, boundingBox: { x: 860, y: 850, width: 88, height: 32 }, words: [{ text: '取消', x: 860, y: 850, width: 88, height: 32 }] },
      { text: '确认提交', confidence: 0.99, boundingBox: { x: 980, y: 850, width: 120, height: 32 }, words: [{ text: '确认提交', x: 980, y: 850, width: 120, height: 32 }] },
    );
    const ocrPayload = {
      ok: true,
      action: 'ocr',
      imageHeight: 900,
      text: ocrLines.map(l => l.text).join('\n'),
      lines: ocrLines,
    };
    const fullOcrBytes = bytesOf(ocrPayload);
    const fakeSave = async () => path.join(tempRoot, 'ocr-spill.json');

    const ocrCompactBench = await benchmarkAsync(
      () => budgetOcr(ocrPayload, 60000, { compact: true, save: fakeSave }),
      { warmup: 2, runs: 15 },
    );
    const ocrSpatialBench = await benchmarkAsync(
      () => budgetOcr(ocrPayload, 2200, { compact: true, save: fakeSave }),
      { warmup: 2, runs: 15 },
    );

    const compactBytes = bytesOf(ocrCompactBench.result);
    const spatialBytes = bytesOf(ocrSpatialBench.result);
    const compactSavingsPct = round2(((fullOcrBytes - compactBytes) / fullOcrBytes) * 100);
    const spatialSavingsPct = round2(((fullOcrBytes - spatialBytes) / fullOcrBytes) * 100);

    assert.ok(compactSavingsPct >= 50, `Expected >= 50% compact OCR byte savings, got ${compactSavingsPct}%`);
    assert.ok(spatialBytes <= 2200);
    assert.ok(ocrSpatialBench.result.lines.some(l => l.includes('确认提交')), 'Bottom 确认提交 survives spatial cut');
    assert.ok(ocrSpatialBench.result.lines.some(l => l.includes('取消')), 'Bottom 取消 survives spatial cut');
    assert.ok(ocrSpatialBench.result.lines.some(l => l.includes('返回')), 'Top 返回 survives spatial cut');
    assert.ok(ocrSpatialBench.stats.p50Ms < 20, `budgetOcr spatial p50 too slow: ${ocrSpatialBench.stats.p50Ms}ms`);

    // Pure-JS PNG decoding & 4K 4x3 grid regionSummary + annotatePngBuffer throughput (visual-controls.mjs)
    const downscaled4kPng = encodeRgbaPng(1280, 720, (x, y) => {
      if (x < 320 && y < 240) return (x % 4 === 0) ? [220, 230, 240] : [18, 22, 28];
      if (x >= 640 && x < 960 && y >= 240 && y < 480) return (y % 4 === 0) ? [25, 25, 30] : [245, 247, 250];
      return [245, 247, 250];
    });
    const pngRegionBench = benchmarkSync(
      () => visualControls.buildRegionSummary({
        bytes: downscaled4kPng,
        sourceBounds: { x: 0, y: 0, width: 3840, height: 2160 },
        imageScale: 1280 / 3840,
        uiaBoxes: [{ x: 100, y: 80, width: 140, height: 40 }],
      }),
      { warmup: 1, runs: 5 },
    );
    const blindCellIds = (pngRegionBench.result?.cells ?? []).filter(c => c.blind).map(c => c.id);
    assert.ok(blindCellIds.includes('R2C3'), `PNG 4x3 regionSummary must detect blind R2C3 cell (got ${JSON.stringify(blindCellIds)})`);
    assert.ok(pngRegionBench.stats.p50Ms < 250, `PNG regionSummary p50 too slow: ${pngRegionBench.stats.p50Ms}ms`);

    let pngAnnotateStats = null;
    if (typeof visualControls.annotatePngBuffer === 'function') {
      const somBoxes = Array.from({ length: 30 }, (_, i) => ({
        x: 40 + (i % 6) * 180,
        y: 60 + Math.floor(i / 6) * 110,
        width: 140,
        height: 44,
        label: String(i + 1),
      }));
      const pngAnnotateBench = benchmarkSync(
        () => visualControls.annotatePngBuffer(downscaled4kPng, { grid: '4x3', somBoxes }),
        { warmup: 1, runs: 5 },
      );
      assert.ok(Buffer.isBuffer(pngAnnotateBench.result) && pngAnnotateBench.result.length > 100, 'annotatePngBuffer must return valid PNG buffer');
      assert.equal(pngAnnotateBench.result.subarray(0, 8).equals(PNG_SIG), true, 'annotatePngBuffer output must keep valid PNG signature');
      assert.ok(pngAnnotateBench.stats.p50Ms < 400, `annotatePngBuffer p50 too slow: ${pngAnnotateBench.stats.p50Ms}ms`);
      pngAnnotateStats = {
        ...pngAnnotateBench.stats,
        inputBytes: downscaled4kPng.length,
        outputBytes: pngAnnotateBench.result.length,
        somBoxCount: somBoxes.length,
      };
    }

    report.benchmarks.ocrAndPng = {
      ocrFullBytes: fullOcrBytes,
      ocrCompactBytes: compactBytes,
      ocrCompactSavingsPct: compactSavingsPct,
      ocrSpatialTightBytes: spatialBytes,
      ocrSpatialSavingsPct: spatialSavingsPct,
      ocrCompactLatency: ocrCompactBench.stats,
      ocrSpatialLatency: ocrSpatialBench.stats,
      png4kRegionSummaryLatency: pngRegionBench.stats,
      pngBlindRegionsDetected: blindCellIds,
      ...(pngAnnotateStats ? { pngAnnotate1280x720Grid30SoM: pngAnnotateStats } : {}),
    };
  }

  report.passed = true;
  console.log(JSON.stringify(report, null, 2));
} finally {
  for (const link of createdLinks) {
    try { rmSync(link, { force: true }); } catch {}
  }
  try { rmSync(tempRoot, { recursive: true, force: true }); } catch {}
}
