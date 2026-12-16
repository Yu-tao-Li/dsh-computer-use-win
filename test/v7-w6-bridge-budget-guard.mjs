// Wave 6A W6A-04 verification suite:
// - mcp/artifact-bridge.mjs: RED-12 real lstat+realpath reparse blocking, G1-4 reverifyArtifact &
//   snapshotFileSignature, path normalization (trailing dot/space, \??\, //?/, casing), honest hashScope
// - mcp/cross-lane-guard.mjs: 10h bounded LRU+TTL eviction for _desktopWindows & _sessions,
//   G4-4 L2 ping-pong key alignment (keypress/drag/invoke), clipboardVerified/valueChanged signals
// - mcp/observation-budget.mjs: O(N) prefix rank budgeting (no O(N^2) prefixSets cloning),
//   spill quota eviction & single-write dedup, formatDesktopOutline (maxBytes/compact/TreeDeltas),
//   bilingual focusQuery relevance pruning, spatial-priority & compact-line budgetOcr.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ARTIFACT_ERROR_CODES,
  ARTIFACT_FULL_HASH_MAX_BYTES,
  ARTIFACT_HASH_SCOPES,
  ARTIFACT_SAMPLE_CHUNK_BYTES,
  checkMotwZone,
  createArtifactBridge,
  hasNtfsAdsStream,
  snapshotFileSignature,
} from '../mcp/artifact-bridge.mjs';

import {
  CROSS_LANE_GUARD_LIMITS,
  CROSS_LANE_LOOP_BREAKER_CODE,
  createCrossLaneLoopGuard,
  hasDesktopVisibleEffect,
  normalizeBrowserDragTargetKey,
  normalizeBrowserKeyTargetKey,
  normalizeCrossLaneAction,
} from '../mcp/cross-lane-guard.mjs';

import {
  SPILL_QUOTA_DEFAULTS,
  TreeDeltas,
  budgetDesktopOutline,
  budgetOcr,
  budgetTree,
  bytesOf,
  cutTree,
  formatDesktopOutline,
  formatOcrCompactLines,
  pruneDesktopTreeSemantic,
  spill,
  sweepSpillDir,
} from '../mcp/observation-budget.mjs';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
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

function collectNodes(root, out = []) {
  if (!root || typeof root !== 'object') return out;
  out.push(root);
  for (const child of root.children ?? []) collectNodes(child, out);
  return out;
}

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'wcu-w6-bbg-'));
const createdLinks = [];

try {
  // ==========================================================================
  // 1. Artifact Bridge — RED-12 real lstat+realpath reparse point defense
  // ==========================================================================
  test('RED-12: blocks non-symlink reparse points where fs.Stats.isReparsePoint is undefined', () => {
    const allowedDir = path.join(tempRoot, 'red12-allowed');
    const nestedDir = path.join(allowedDir, 'nested');
    const mountDir = path.join(allowedDir, 'mount_point');
    const outsideDir = path.join(tempRoot, 'red12-outside');
    mkdirSync(nestedDir, { recursive: true });
    mkdirSync(mountDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const realNestedFile = path.join(nestedDir, 'target.pdf');
    const mountAliasFile = path.join(mountDir, 'target.pdf');
    const outsideSecret = path.join(outsideDir, 'secret.pdf');
    writeFileSync(realNestedFile, '%PDF-1.4 nested');
    writeFileSync(mountAliasFile, '%PDF-1.4 mount');
    writeFileSync(outsideSecret, '%PDF-1.4 secret');

    const nativeReal = realpathSync.native ?? realpathSync;

    // Case A: Volume mount / non-symlink reparse directory redirecting inside allowedRoots
    // (lstat.isSymbolicLink() === false and isReparsePoint === undefined — exact Node.js reality!)
    const mountInsideBridge = createArtifactBridge({
      allowedRoots: [allowedDir],
      fsOps: {
        lstatSync: (p) => {
          const st = lstatSync(p, { bigint: true });
          return {
            dev: st.dev,
            ino: st.ino,
            size: st.size,
            mtimeMs: st.mtimeMs,
            mtimeNs: st.mtimeNs,
            isFile: () => st.isFile(),
            isDirectory: () => st.isDirectory(),
            isSymbolicLink: () => false,
            // Explicitly omit isReparsePoint (undefined)
          };
        },
        realpathSync: (p) => {
          const low = path.resolve(p).toLowerCase();
          if (low === path.resolve(mountDir).toLowerCase()) return nativeReal(nestedDir);
          if (low === path.resolve(mountAliasFile).toLowerCase()) return nativeReal(realNestedFile);
          return nativeReal(p);
        },
      },
    });
    assertThrowsCode(
      () => mountInsideBridge.registerArtifact({
        filePath: mountAliasFile,
        sourceLane: 'browser_cdp',
        sessionId: 's-red12',
      }),
      ARTIFACT_ERROR_CODES.SYMLINK_FORBIDDEN,
      'non-symlink mount redirecting inside allowedRoots',
    );

    // Case B: Non-symlink reparse directory escaping allowedRoots -> OUTSIDE_ALLOWED_ROOTS
    const mountOutsideBridge = createArtifactBridge({
      allowedRoots: [allowedDir],
      fsOps: {
        lstatSync: (p) => {
          const st = lstatSync(p, { bigint: true });
          return {
            dev: st.dev,
            ino: st.ino,
            size: st.size,
            mtimeMs: st.mtimeMs,
            mtimeNs: st.mtimeNs,
            isFile: () => st.isFile(),
            isDirectory: () => st.isDirectory(),
            isSymbolicLink: () => false,
          };
        },
        realpathSync: (p) => {
          const low = path.resolve(p).toLowerCase();
          if (low === path.resolve(mountDir).toLowerCase()) return nativeReal(outsideDir);
          if (low === path.resolve(mountAliasFile).toLowerCase()) return nativeReal(outsideSecret);
          return nativeReal(p);
        },
      },
    });
    assertThrowsCode(
      () => mountOutsideBridge.registerArtifact({
        filePath: mountAliasFile,
        sourceLane: 'browser_cdp',
        sessionId: 's-red12',
      }),
      ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS,
      'non-symlink mount escaping allowedRoots',
    );

    // Case C: File-level reparse point (e.g. AppExecLink / cloud file redirect) where parent is clean
    const fileAlias = path.join(allowedDir, 'alias.pdf');
    writeFileSync(fileAlias, '%PDF-1.4 alias');
    const fileReparseBridge = createArtifactBridge({
      allowedRoots: [allowedDir],
      fsOps: {
        lstatSync: (p) => {
          const st = lstatSync(p, { bigint: true });
          return {
            dev: st.dev,
            ino: st.ino,
            size: st.size,
            mtimeMs: st.mtimeMs,
            mtimeNs: st.mtimeNs,
            isFile: () => st.isFile(),
            isDirectory: () => st.isDirectory(),
            isSymbolicLink: () => false,
          };
        },
        realpathSync: (p) => {
          if (path.resolve(p).toLowerCase() === path.resolve(fileAlias).toLowerCase()) {
            return nativeReal(realNestedFile);
          }
          return nativeReal(p);
        },
      },
    });
    assertThrowsCode(
      () => fileReparseBridge.registerArtifact({
        filePath: fileAlias,
        sourceLane: 'desktop_dialog',
        sessionId: 's-red12',
      }),
      ARTIFACT_ERROR_CODES.SYMLINK_FORBIDDEN,
      'file-level non-symlink reparse point',
    );

    // Case D: Post-registration parent turned into non-symlink reparse point caught on resolve & reverify
    let hijackParent = false;
    const postHijackBridge = createArtifactBridge({
      allowedRoots: [allowedDir],
      fsOps: {
        lstatSync: (p) => {
          const st = lstatSync(p, { bigint: true });
          return {
            dev: st.dev,
            ino: st.ino,
            size: st.size,
            mtimeMs: st.mtimeMs,
            mtimeNs: st.mtimeNs,
            isFile: () => st.isFile(),
            isDirectory: () => st.isDirectory(),
            isSymbolicLink: () => false,
          };
        },
        realpathSync: (p) => {
          const low = path.resolve(p).toLowerCase();
          if (
            hijackParent &&
            (low === path.resolve(nestedDir).toLowerCase() || low === nativeReal(nestedDir).toLowerCase())
          ) {
            return nativeReal(outsideDir);
          }
          return nativeReal(p);
        },
      },
    });
    const cleanRec = postHijackBridge.registerArtifact({
      filePath: realNestedFile,
      sourceLane: 'browser_cdp',
      sessionId: 's-red12',
    });
    hijackParent = true;
    assertThrowsCode(
      () => postHijackBridge.resolveArtifactRef(`$artifact:${cleanRec.id}`, { sessionId: 's-red12' }),
      ARTIFACT_ERROR_CODES.TOCTOU_CHANGED,
      'resolve catches parent directory turned reparse point',
    );
    assertThrowsCode(
      () => postHijackBridge.reverifyArtifact(cleanRec.id, { sessionId: 's-red12' }),
      ARTIFACT_ERROR_CODES.SYMLINK_FORBIDDEN,
      'reverify catches parent directory turned reparse point',
    );

    // Case E: Real NTFS junction inside allowedRoots escaping to outsideDir
    const juncEscape = path.join(allowedDir, 'real_junc_escape');
    symlinkSync(outsideDir, juncEscape, 'junction');
    createdLinks.push(juncEscape);
    const realBridge = createArtifactBridge({ allowedRoots: [allowedDir] });
    assertThrowsCode(
      () => realBridge.registerArtifact({
        filePath: path.join(juncEscape, 'secret.pdf'),
        sourceLane: 'browser_cdp',
        sessionId: 's-red12',
      }),
      ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS,
      'real NTFS junction escape',
    );
  });

  // ==========================================================================
  // 2. Artifact Bridge — Path normalization (\??\, //?/, trailing dot/space, casing)
  // ==========================================================================
  test('Artifact Bridge blocks \\??\\, //?/, trailing dots/spaces, and handles Windows casing & MOTW', () => {
    const allowedDir = path.join(tempRoot, 'norm-allowed');
    const subDir = path.join(allowedDir, 'SubDir');
    mkdirSync(subDir, { recursive: true });
    const cleanFile = path.join(subDir, 'Invoice.pdf');
    writeFileSync(cleanFile, '%PDF-1.4 invoice');

    const bridge = createArtifactBridge({
      allowedRoots: [allowedDir],
      platform: 'win32',
    });

    // NT object prefix & forward-slash device prefix blocked
    const badPrefixPaths = [
      `\\??\\${cleanFile}`,
      `/??/${cleanFile.replace(/\\/g, '/')}`,
      `//?/${cleanFile.replace(/\\/g, '/')}`,
      `//./${cleanFile.replace(/\\/g, '/')}`,
      `\\?\\${cleanFile}`,
    ];
    for (const p of badPrefixPaths) {
      assertThrowsCode(
        () => bridge.registerArtifact({ filePath: p, sourceLane: 'desktop_dialog', sessionId: 's-norm' }),
        ARTIFACT_ERROR_CODES.INVALID_PATH,
        `device/NT prefix rejected: ${p}`,
      );
    }

    // ADS detection works even with forward-slash //?/ and \??\ prefixes
    assert.equal(hasNtfsAdsStream('//?/C:/Users/Alice/a.txt:evil.exe'), true);
    assert.equal(hasNtfsAdsStream('\\??\\C:\\Users\\Alice\\a.txt:evil.exe'), true);
    assert.equal(hasNtfsAdsStream('//?/C:/Users/Alice/clean.pdf'), false);
    assert.equal(hasNtfsAdsStream('\\??\\C:\\Users\\Alice\\clean.pdf'), false);

    // Trailing dot / trailing space on file or parent segment blocked
    const trailingPaths = [
      `${cleanFile}.`,
      `${cleanFile} `,
      `${cleanFile}.  `,
      path.join(allowedDir, 'SubDir.', 'Invoice.pdf'),
      path.join(allowedDir, 'SubDir ', 'Invoice.pdf'),
    ];
    for (const p of trailingPaths) {
      assertThrowsCode(
        () => bridge.registerArtifact({ filePath: p, sourceLane: 'desktop_dialog', sessionId: 's-norm' }),
        ARTIFACT_ERROR_CODES.INVALID_PATH,
        `trailing dot/space rejected: ${JSON.stringify(p)}`,
      );
    }

    // Case-insensitive Windows matching succeeds cleanly
    if (process.platform === 'win32') {
      const upperRootBridge = createArtifactBridge({
        allowedRoots: [allowedDir.toUpperCase()],
        platform: 'win32',
      });
      const rec = upperRootBridge.registerArtifact({
        filePath: cleanFile.toLowerCase(),
        sourceLane: 'desktop_dialog',
        sessionId: 's-case',
      });
      assert.equal(
        upperRootBridge.resolveArtifactRef(`$artifact:${rec.id}`, { sessionId: 's-case' }).isRef,
        true,
      );

      // Trailing-dot MOTW bypass blocked: checkMotwZone strips trailing dots before reading stream
      writeFileSync(`${cleanFile}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');
      assert.equal(checkMotwZone(`${cleanFile}.`), 3);
    }
  });

  // ==========================================================================
  // 3. Artifact Bridge — G1-4 snapshotFileSignature, reverifyArtifact & hashScope
  // ==========================================================================
  test('G1-4: snapshotFileSignature, reverifyArtifact controlled refresh, and honest hashScope metadata', () => {
    const allowedDir = path.join(tempRoot, 'g14-allowed');
    const subDir = path.join(allowedDir, 'docs');
    const otherRoot = path.join(tempRoot, 'g14-other');
    const ctrlDir = path.join(tempRoot, 'g14-ctrl');
    mkdirSync(subDir, { recursive: true });
    mkdirSync(otherRoot, { recursive: true });
    mkdirSync(ctrlDir, { recursive: true });

    let clock = 1766000000000;
    const bridge = createArtifactBridge({
      controlDir: ctrlDir,
      allowedRoots: [allowedDir],
      now: () => (clock += 500),
    });

    // 1. snapshotFileSignature before file exists -> safe non-throwing { exists: false }
    const reportPath = path.join(subDir, 'Q4_editable.csv');
    const sigMissing = bridge.snapshotFileSignature(reportPath);
    assert.equal(sigMissing.exists, false);
    assert.equal(sigMissing.size, null);
    assert.equal(sigMissing.mtimeMs, null);
    assert.equal(sigMissing.sha256, null);
    assert.equal(sigMissing.hashScope, null);

    // Standalone export rejects dangerous paths safely without reading disk
    assert.equal(snapshotFileSignature(`\\??\\${reportPath}`).errorCode, ARTIFACT_ERROR_CODES.INVALID_PATH);
    assert.equal(snapshotFileSignature(`${reportPath}:evil.exe`).errorCode, ARTIFACT_ERROR_CODES.NTFS_ADS_FORBIDDEN);
    assert.equal(snapshotFileSignature(`${reportPath}.`, { platform: 'win32' }).errorCode, ARTIFACT_ERROR_CODES.INVALID_PATH);

    // 2. Write initial file, snapshot, register -> full hashScope
    writeFileSync(reportPath, 'item,amount\nalpha,100\n');
    const sigBeforeEdit = bridge.snapshotFileSignature(reportPath, { expectedRoot: allowedDir });
    assert.equal(sigBeforeEdit.exists, true);
    assert.equal(sigBeforeEdit.valid, true);
    assert.equal(sigBeforeEdit.hashMode, 'full');
    assert.equal(sigBeforeEdit.hashScope, ARTIFACT_HASH_SCOPES.FULL);
    assert.equal(sigBeforeEdit.hashScope, 'full');
    assert.ok(Number.isFinite(sigBeforeEdit.mtimeMs));

    const rec = bridge.registerArtifact({
      filePath: reportPath,
      sourceLane: 'browser_cdp',
      origin: 'https://erp.example.test/export',
      sessionId: 'sess-g14',
    });
    assert.equal(rec.hashMode, 'full');
    assert.equal(rec.hashScope, 'full');
    assert.equal(rec.sha256, sigBeforeEdit.sha256);

    // 3. Simulate desktop in-place edit (Ctrl+S): TOCTOU triggers, snapshot detects change
    writeFileSync(reportPath, 'item,amount\nalpha,100\nbeta,250\n');
    const sigAfterEdit = bridge.snapshotFileSignature(reportPath, { expectedRoot: allowedDir });
    assert.equal(sigAfterEdit.exists, true);
    assert.notEqual(sigAfterEdit.size, sigBeforeEdit.size);
    assert.notEqual(sigAfterEdit.sha256, sigBeforeEdit.sha256);

    assertThrowsCode(
      () => bridge.resolveArtifactRef(`$artifact:${rec.id}`, { sessionId: 'sess-g14' }),
      ARTIFACT_ERROR_CODES.TOCTOU_CHANGED,
      'in-place edit blocks stale resolve before reverify',
    );

    // Cross-session or wrong expectedRoot reverify MUST fail closed
    assertThrowsCode(
      () => bridge.reverifyArtifact(rec.id, { sessionId: 'sess-intruder', expectedRoot: allowedDir }),
      ARTIFACT_ERROR_CODES.SESSION_MISMATCH,
      'reverify enforces session isolation',
    );
    assertThrowsCode(
      () => bridge.reverifyArtifact(rec.id, { sessionId: 'sess-g14', expectedRoot: otherRoot }),
      ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS,
      'reverify enforces expectedRoot containment',
    );

    // Controlled reverify refreshes TOCTOU fingerprint & persists across restarts
    const refreshed = bridge.reverifyArtifact(`$artifact:${rec.id}`, {
      sessionId: 'sess-g14',
      expectedRoot: allowedDir,
    });
    assert.equal(refreshed.id, rec.id);
    assert.equal(refreshed.changed, true);
    assert.equal(refreshed.previousSha256, sigBeforeEdit.sha256);
    assert.equal(refreshed.previousSize, sigBeforeEdit.size);
    assert.equal(refreshed.sha256, sigAfterEdit.sha256);
    assert.equal(refreshed.size, sigAfterEdit.size);
    assert.equal(refreshed.hashScope, 'full');
    assert.equal(refreshed.reverifyCount, 1);
    assert.ok(Number.isInteger(refreshed.reverifiedAt));

    // Resolve now succeeds both live and after cold reload from artifacts.json
    const resolvedAfter = bridge.resolveArtifactRef(`$artifact:${rec.id}`, { sessionId: 'sess-g14' });
    assert.equal(resolvedAfter.record.sha256, sigAfterEdit.sha256);
    assert.equal(resolvedAfter.record.hashScope, 'full');

    const reloaded = createArtifactBridge({ controlDir: ctrlDir, allowedRoots: [allowedDir] });
    const resolvedReloaded = reloaded.resolveArtifactRef(`$artifact:${rec.id}`, { sessionId: 'sess-g14' });
    assert.equal(resolvedReloaded.record.sha256, sigAfterEdit.sha256);
    assert.equal(resolvedReloaded.record.reverifyCount, 1);

    // Executable/macro artifacts can NEVER be reverified
    const macroFile = path.join(subDir, 'book.xlsm');
    writeFileSync(macroFile, 'macro-bytes-v1');
    const macroRec = bridge.registerArtifact({
      filePath: macroFile,
      sourceLane: 'browser_cdp',
      sessionId: 'sess-g14',
    });
    writeFileSync(macroFile, 'macro-bytes-v2');
    assertThrowsCode(
      () => bridge.reverifyArtifact(macroRec.id, { sessionId: 'sess-g14', expectedRoot: allowedDir }),
      ARTIFACT_ERROR_CODES.EXECUTABLE_FORBIDDEN,
      'reverify hard-forbids macro/executable files',
    );

    // 4. Full streaming SHA-256 up to 256 MiB (eliminating >16 MiB sampled blind spot per RT-10)
    assert.equal(ARTIFACT_FULL_HASH_MAX_BYTES, 256 * 1024 * 1024);
    assert.equal(ARTIFACT_SAMPLE_CHUNK_BYTES, 256 * 1024);
    const largePath = path.join(subDir, 'big_export.csv');
    const largeSize = 17 * 1024 * 1024;
    const fd = openSync(largePath, 'w');
    try {
      writeSync(fd, Buffer.from('COL_A,COL_B\n'), 0, 12, 0);
      truncateSync(largePath, largeSize);
      writeSync(fd, Buffer.from('END_ROW,999\n'), 0, 12, largeSize - 12);
    } finally {
      closeSync(fd);
    }
    const largeSig = bridge.snapshotFileSignature(largePath, { expectedRoot: allowedDir });
    assert.equal(largeSig.hashMode, 'full');
    assert.equal(largeSig.hashScope, ARTIFACT_HASH_SCOPES.FULL);
    assert.equal(largeSig.hashScope, 'full');

    const largeRec = bridge.registerArtifact({
      filePath: largePath,
      sourceLane: 'browser_cdp',
      sessionId: 'sess-g14',
    });
    assert.equal(largeRec.hashMode, 'full');
    assert.equal(largeRec.hashScope, ARTIFACT_HASH_SCOPES.FULL);
    assert.equal(largeRec.hashScope, 'full');
    assert.equal(largeRec.sha256, largeSig.sha256);
    assert.equal(bridge.getArtifact(largeRec.id, { sessionId: 'sess-g14' }).hashScope, 'full');

    // Fail-closed when file exceeds maxHashBytes ceiling (never falls back to sampled hashing)
    const tooLargeSig = bridge.snapshotFileSignature(largePath, {
      expectedRoot: allowedDir,
      maxHashBytes: 1024 * 1024,
    });
    assert.equal(tooLargeSig.exists, true);
    assert.equal(tooLargeSig.valid, false);
    assert.equal(tooLargeSig.errorCode, ARTIFACT_ERROR_CODES.FILE_TOO_LARGE);
    unlinkSync(largePath);
  });

  // ==========================================================================
  // 4. Cross-Lane Guard — 10h bounded LRU + TTL eviction for _desktopWindows & _sessions
  // ==========================================================================
  test('CrossLaneLoopGuard bounds _desktopWindows and _sessions with LRU capacity & 30m TTL eviction', () => {
    assert.equal(CROSS_LANE_GUARD_LIMITS.maxDesktopWindows, 256);
    assert.equal(CROSS_LANE_GUARD_LIMITS.maxSessions, 256);
    assert.equal(CROSS_LANE_GUARD_LIMITS.desktopWindowTtlMs, 30 * 60 * 1000);
    assert.equal(CROSS_LANE_GUARD_LIMITS.sessionTtlMs, 30 * 60 * 1000);

    // Default capacity stress test: inject 400 unique windows & sessions -> capped <= 256
    let nowMs = 1_766_000_000_000;
    const defaultGuard = createCrossLaneLoopGuard({ now: () => nowMs });
    for (let i = 0; i < 400; i++) {
      nowMs += 10;
      defaultGuard.recordDesktopAfter({
        sessionId: `sess_${i}`,
        windowHandle: 10000 + i,
        action: 'click',
        targetKey: 'btn_ok',
        hadEffect: false,
      });
    }
    assert.ok(defaultGuard._desktopWindows.size <= 256, `desktopWindows leaked: ${defaultGuard._desktopWindows.size}`);
    assert.ok(defaultGuard._sessions.size <= 256, `sessions leaked: ${defaultGuard._sessions.size}`);
    assert.equal(defaultGuard.getStats().desktopWindows, defaultGuard._desktopWindows.size);
    assert.equal(defaultGuard.getStats().sessions, defaultGuard._sessions.size);

    // Small bounded LRU eviction test: recently touched entry survives; evicted session clears its L1 entries
    let simNow = 10_000;
    const smallGuard = createCrossLaneLoopGuard({
      maxDesktopWindows: 3,
      maxSessions: 2,
      ttlMs: 30 * 60 * 1000,
      now: () => simNow,
    });
    smallGuard.recordDesktopAfter({ sessionId: 's1', windowHandle: 101, action: 'click', targetKey: 'a', hadEffect: false });
    simNow += 100;
    smallGuard.recordDesktopAfter({ sessionId: 's2', windowHandle: 201, action: 'click', targetKey: 'b', hadEffect: false });
    simNow += 100;
    // Touch s1 so s2 becomes LRU
    smallGuard.preCheckDesktop({ sessionId: 's1', windowHandle: 101, action: 'click', targetKey: 'a' });
    simNow += 100;
    // Insert s3 -> evicts s2 (and s2's window 201)
    smallGuard.recordDesktopAfter({ sessionId: 's3', windowHandle: 301, action: 'click', targetKey: 'c', hadEffect: false });

    assert.equal(smallGuard._sessions.size, 2);
    assert.equal(smallGuard.getSessionState('s2').size, 0, 'LRU session s2 must be evicted');
    assert.equal(smallGuard.getWindowState(201, 's2').size, 0, 'Evicted session must also drop L1 windows');
    assert.equal(smallGuard.getSessionState('s1').size, 1, 'Recently touched s1 must survive');
    assert.equal(smallGuard.getSessionState('s3').size, 1, 'New session s3 must survive');

    // Advance virtual clock past 30 min TTL -> automatic expiration
    simNow += 30 * 60 * 1000 + 1;
    const evicted = smallGuard.pruneExpired();
    assert.equal(evicted.evictedSessions, 2);
    assert.equal(smallGuard._sessions.size, 0);
    assert.equal(smallGuard._desktopWindows.size, 0);
  });

  // ==========================================================================
  // 5. Cross-Lane Guard — G4-4 L2 browser keypress/drag/invoke alignment & afterState signals
  // ==========================================================================
  test('G4-4: L2 ping-pong matches browser keypress (plain vs key:#hash), drag (empty vs drag:a->b), and invoke/click', () => {
    assert.equal(normalizeCrossLaneAction('browser', 'invoke'), 'click');
    assert.equal(normalizeCrossLaneAction('desktop', 'invoke'), 'invoke');
    const ctrlAHash = `key:#${createHash('sha256').update('ctrl+a').digest('hex').slice(0, 12)}`;
    assert.equal(normalizeBrowserKeyTargetKey('ctrl+a'), ctrlAHash);
    assert.equal(normalizeBrowserKeyTargetKey(ctrlAHash), ctrlAHash);
    assert.equal(normalizeBrowserKeyTargetKey('Return'), 'enter');
    assert.equal(normalizeBrowserKeyTargetKey('Esc'), 'escape');
    assert.equal(normalizeBrowserDragTargetKey(''), 'drag:->');
    assert.equal(normalizeBrowserDragTargetKey('', { fromElementId: 't1:1', toElementId: 't1:2' }), 'drag:t1:1->t1:2');

    const dFp = 'dfp_desktop00001';
    const bFp = 'bfp_browser00001';

    // A. Browser keypress mismatch: preCheck sends plain "ctrl+a", recordAfter sends hashed "key:#..."
    {
      const g = createCrossLaneLoopGuard();
      for (let i = 0; i < 2; i++) {
        assert.equal(
          g.preCheckDesktop({ sessionId: 'k1', windowHandle: 1, action: 'click', targetKey: 'desk_btn', businessFingerprint: dFp }).allowed,
          true,
        );
        g.recordDesktopAfter({ sessionId: 'k1', windowHandle: 1, action: 'click', targetKey: 'desk_btn', businessFingerprint: dFp, hadEffect: false });

        assert.equal(
          g.preCheckBrowser({ sessionId: 'k1', tabKey: 't1', action: 'keypress', targetKey: 'ctrl+a', businessFingerprint: bFp }).allowed,
          true,
        );
        g.recordBrowserAfter({ sessionId: 'k1', tabKey: 't1', action: 'keypress', targetKey: ctrlAHash, businessFingerprint: bFp, hadEffect: false });
      }
      const brokenBrowser = g.preCheckBrowser({ sessionId: 'k1', tabKey: 't1', action: 'keypress', targetKey: 'ctrl+a', businessFingerprint: bFp });
      assert.equal(brokenBrowser.allowed, false, 'plain ctrl+a preCheck must match hashed key:# record');
      assert.equal(brokenBrowser.level, 'L2');
      assert.equal(brokenBrowser.code, CROSS_LANE_LOOP_BREAKER_CODE);
    }

    // B. Browser drag mismatch: preCheck sends targetKey="", recordAfter sends "drag:t1:1->t1:2"
    {
      const g = createCrossLaneLoopGuard();
      for (let i = 0; i < 2; i++) {
        g.recordDesktopAfter({ sessionId: 'd1', windowHandle: 2, action: 'click', targetKey: 'desk_ok', businessFingerprint: dFp, hadEffect: false });
        g.recordBrowserAfter({ sessionId: 'd1', tabKey: 't1', action: 'drag', targetKey: 'drag:t1:1->t1:2', businessFingerprint: bFp, hadEffect: false });
      }
      const brokenDrag = g.preCheckBrowser({ sessionId: 'd1', tabKey: 't1', action: 'drag', targetKey: '', businessFingerprint: bFp });
      assert.equal(brokenDrag.allowed, false, 'empty drag targetKey preCheck must match drag:a->b record');
      assert.equal(brokenDrag.level, 'L2');
      assert.equal(brokenDrag.code, CROSS_LANE_LOOP_BREAKER_CODE);
    }

    // C. Browser invoke vs click mismatch: preCheck sends action="invoke", recordAfter sends action="click"
    {
      const g = createCrossLaneLoopGuard();
      for (let i = 0; i < 2; i++) {
        g.recordDesktopAfter({ sessionId: 'i1', windowHandle: 3, action: 'click', targetKey: 'desk_btn', businessFingerprint: dFp, hadEffect: false });
        g.recordBrowserAfter({ sessionId: 'i1', tabKey: 't1', action: 'click', targetKey: 't1:42', businessFingerprint: bFp, hadEffect: false });
      }
      const brokenInvoke = g.preCheckBrowser({ sessionId: 'i1', tabKey: 't1', action: 'invoke', targetKey: 't1:42', businessFingerprint: bFp });
      assert.equal(brokenInvoke.allowed, false, 'browser invoke preCheck must align with click record');
      assert.equal(brokenInvoke.level, 'L2');
      assert.equal(brokenInvoke.code, CROSS_LANE_LOOP_BREAKER_CODE);
    }

    // D. afterState clipboardVerified / clipboardPasteCompleted / valueChanged signals prevent false noVisibleEffect
    {
      const staticDesk = { windowHandle: 55, title: 'Electron App', processName: 'app.exe', valueDigest: 'same' };
      assert.equal(hasDesktopVisibleEffect({ beforeState: staticDesk, afterState: { ...staticDesk, clipboardVerified: true } }), true);
      assert.equal(hasDesktopVisibleEffect({ beforeState: staticDesk, afterState: { ...staticDesk, clipboardPasteCompleted: true } }), true);
      assert.equal(hasDesktopVisibleEffect({ beforeState: staticDesk, afterState: { ...staticDesk, clipboardRequested: true } }), true);
      assert.equal(hasDesktopVisibleEffect({ beforeState: staticDesk, afterState: { ...staticDesk, valueChanged: true } }), true);

      const g = createCrossLaneLoopGuard();
      // Prime 2 ineffective attempts, then a clipboardVerified paste resets cleanly
      g.recordDesktopAfter({ sessionId: 'cb', windowHandle: 55, action: 'type_text', targetKey: 'edit1', beforeState: staticDesk, afterState: staticDesk });
      const deskOk = g.recordDesktopAfter({
        sessionId: 'cb',
        windowHandle: 55,
        action: 'type_text',
        targetKey: 'edit1',
        beforeState: staticDesk,
        afterState: { ...staticDesk, clipboardVerified: true },
      });
      assert.equal(deskOk.noVisibleEffect, false);
      assert.equal(g.getWindowState(55, 'cb').size, 0);

      // Browser lane also honors clipboardVerified & valueChanged on afterState
      const staticWeb = { url: 'https://app.test/form', docVersion: 1, outlineHash: 'h_same' };
      g.recordBrowserAfter({ sessionId: 'cb', tabKey: 't1', action: 'set_value', targetKey: 't1:9', beforeState: staticWeb, afterState: staticWeb });
      const webClipOk = g.recordBrowserAfter({
        sessionId: 'cb',
        tabKey: 't1',
        action: 'set_value',
        targetKey: 't1:9',
        beforeState: staticWeb,
        afterState: { ...staticWeb, clipboardVerified: true },
      });
      assert.equal(webClipOk.noVisibleEffect, false);
      assert.equal(g.getSessionState('cb').size, 0);

      const webValOk = g.recordBrowserAfter({
        sessionId: 'cb',
        tabKey: 't1',
        action: 'set_value',
        targetKey: 't1:9',
        beforeState: staticWeb,
        afterState: { ...staticWeb, valueChanged: true },
      });
      assert.equal(webValOk.noVisibleEffect, false);
    }
  });

  // ==========================================================================
  // 6. Observation Budget — O(N) large-tree performance + spill quota & single-write dedup
  // ==========================================================================
  test('Observation Budget: O(N) large-tree pruning performance (2500+ nodes), spill quota eviction & zero double-write', async () => {
    // Build a 2,500+ node tree to verify O(N) linear scaling (no O(N^2) Set cloning stall)
    const rows = [];
    for (let r = 0; r < 500; r++) {
      rows.push({
        id: `uia:rt:r-${r}`,
        controlType: 'DataItem',
        name: `Row ${r}`,
        children: [
          { id: `uia:rt:r-${r}-t1`, controlType: 'Text', name: `Invoice #${2000 + r}` },
          { id: `uia:rt:r-${r}-t2`, controlType: 'Text', name: `Amount ${(r + 1) * 10}` },
          { id: `uia:rt:r-${r}-cb`, controlType: 'CheckBox', name: 'Select' },
          { id: `uia:rt:r-${r}-btn`, controlType: 'Button', name: 'Open', ...(r === 420 ? { hasKeyboardFocus: true } : {}) },
        ],
      });
    }
    const bigTree = {
      id: 'uia:rt:big-win',
      controlType: 'Window',
      name: 'Enterprise ERP Table',
      nativeWindowHandle: 8888,
      children: [
        { id: 'uia:rt:big-tbl', controlType: 'Table', name: 'Orders', children: rows },
      ],
    };

    const t0 = performance.now();
    const budgeted = pruneDesktopTreeSemantic(bigTree, { maxBytes: 12000 });
    const elapsedMs = performance.now() - t0;
    assert.ok(bytesOf(budgeted.tree) <= 12000, `pruned bytes must fit <= 12000, got ${bytesOf(budgeted.tree)}`);
    assert.equal(budgeted.stats.truncated, true);
    assert.ok(collectNodes(budgeted.tree).some(n => n.id === 'uia:rt:r-420-btn'), 'Focused deep node survives O(N) byte budgeting');
    assert.ok(elapsedMs < 500, `2500-node O(N) semantic budgeting should complete rapidly, took ${elapsedMs.toFixed(1)}ms`);

    const tCut0 = performance.now();
    const cutRes = cutTree({ tree: bigTree }, 12000);
    const cutMs = performance.now() - tCut0;
    assert.ok(bytesOf({ tree: cutRes.tree }) <= 12000);
    assert.ok(cutMs < 500, `2500-node cutTree should complete rapidly, took ${cutMs.toFixed(1)}ms`);

    // Spill quota eviction: maxFiles & maxTotalBytes enforced automatically
    assert.equal(SPILL_QUOTA_DEFAULTS.maxFiles, 100);
    assert.equal(SPILL_QUOTA_DEFAULTS.maxTotalBytes, 100 * 1024 * 1024);

    const quotaDir = path.join(tempRoot, 'spill-quota');
    const payload = { data: 'X'.repeat(300) };
    const written = [];
    for (let i = 0; i < 12; i++) {
      const f = await spill({ idx: i, ...payload }, {
        dir: quotaDir,
        maxFiles: 4,
        maxTotalBytes: 1500,
      });
      written.push(f);
    }
    const filesLeft = readdirSync(quotaDir).filter(n => n.endsWith('.json'));
    const bytesLeft = filesLeft.reduce((sum, name) => sum + statSync(path.join(quotaDir, name)).size, 0);
    assert.ok(filesLeft.length <= 4, `Expected <= 4 spill files after quota eviction, got ${filesLeft.length}`);
    assert.ok(bytesLeft <= 1500, `Expected <= 1500 total spill bytes, got ${bytesLeft}`);
    assert.ok(filesLeft.includes(path.basename(written.at(-1))), 'Most recent spill file must survive');

    // TTL expiration via sweepSpillDir
    const oldFile = path.join(quotaDir, filesLeft[0]);
    const oldDate = new Date(Date.now() - 40 * 60 * 1000);
    utimesSync(oldFile, oldDate, oldDate);
    const sweepRes = await sweepSpillDir(quotaDir, { maxAgeMs: 30 * 60 * 1000 });
    assert.ok(sweepRes.removedCount >= 1, 'Expired spill file must be swept');

    // Zero double-write across budgetTree, budgetOcr, and budgetDesktopOutline (even on fileOnly fallback)
    let treeSaves = 0;
    const tightTreeRes = await budgetTree(
      { ok: true, action: 'snapshot', tree: { id: 'r', controlType: 'Window', name: '超长标题'.repeat(600) } },
      600,
      { save: async () => { treeSaves++; return 'C:\\spill\\tree.json'; } },
    );
    assert.equal(treeSaves, 1, 'budgetTree must call save() at most once even on fileOnly fallback');
    assert.ok(tightTreeRes.budget.steps.includes('fileOnly'));

    // Reusing an existing fullResultPath avoids spilling again
    let reuseSaves = 0;
    await budgetTree(
      { ok: true, action: 'snapshot', tree: bigTree, budget: { fullResultPath: 'C:\\spill\\existing.json' } },
      2000,
      { save: async () => { reuseSaves++; return 'C:\\spill\\dup.json'; } },
    );
    assert.equal(reuseSaves, 0, 'budgetTree must reuse existing fullResultPath without re-spilling');

    let outlineSaves = 0;
    const tightOutline = await budgetDesktopOutline(
      { ok: true, action: 'snapshot', tree: bigTree },
      700,
      { save: async () => { outlineSaves++; return 'C:\\spill\\outline.json'; } },
    );
    assert.equal(outlineSaves, 1, 'budgetDesktopOutline must call save() at most once');
    assert.ok(bytesOf(tightOutline) <= 700, `budgetDesktopOutline must fit <= 700B, got ${bytesOf(tightOutline)}`);
  });

  // ==========================================================================
  // 7. Observation Budget — formatDesktopOutline (maxBytes/compact/TreeDeltas) & focusQuery
  // ==========================================================================
  test('formatDesktopOutline enforces UTF-8 maxBytes, compact format, TreeDeltas integration, and bilingual focusQuery pruning', async () => {
    const buildAppTree = (variant = 0) => {
      const rows = [];
      for (let i = 0; i < 20; i++) {
        rows.push({
          id: `uia:rt:row-${i}`,
          controlType: 'DataItem',
          name: `Row ${i}`,
          children: [
            { id: `uia:rt:row-${i}-t1`, controlType: 'Text', name: `Invoice #${1000 + i}` },
            { id: `uia:rt:row-${i}-t2`, controlType: 'Text', name: `¥${(i + 1) * 100}.00` },
            { id: `uia:rt:row-${i}-cb`, controlType: 'CheckBox', name: 'Select' },
            {
              id: `uia:rt:row-${i}-open`,
              controlType: 'Button',
              name: variant && i === 12 ? 'Opened' : 'Open',
              ...(i === 2 ? { hasKeyboardFocus: true } : {}),
            },
          ],
        });
      }
      return {
        id: 'uia:rt:win',
        controlType: 'Window',
        name: '财务账单中心 - 桌面客户端',
        nativeWindowHandle: 7777,
        children: [
          {
            id: 'uia:rt:mb',
            controlType: 'MenuBar',
            name: '主菜单',
            children: [
              { id: 'uia:rt:mb-1', controlType: 'MenuItem', name: '文件管理' },
              { id: 'uia:rt:mb-2', controlType: 'MenuItem', name: '视图设置' },
              { id: 'uia:rt:mb-3', controlType: 'MenuItem', name: '帮助关于' },
            ],
          },
          {
            id: 'uia:rt:toolbar',
            controlType: 'ToolBar',
            name: '工具栏',
            children: [
              { id: 'uia:rt:date-filter', controlType: 'ComboBox', name: '日期筛选', value: '本月' },
              { id: 'uia:rt:export-csv', controlType: 'Button', name: 'Export CSV' },
            ],
          },
          { id: 'uia:rt:tbl', controlType: 'Table', name: 'Invoices', children: rows },
          {
            id: 'uia:rt:dlg',
            controlType: 'Dialog',
            name: '确认归档',
            children: [
              { id: 'uia:rt:dlg-ok', controlType: 'Button', name: '确认提交' },
            ],
          },
        ],
      };
    };

    const tree0 = buildAppTree(0);

    // 1. UTF-8 maxBytes strict cap on CJK content
    const stdOutline = formatDesktopOutline(tree0, { maxLines: 300, maxChars: 20000 });
    const byteCapped = formatDesktopOutline(tree0, { maxLines: 300, maxChars: 20000, maxBytes: 450 });
    assert.equal(byteCapped.truncated, true);
    assert.ok(byteCapped.bytes <= 450, `Expected UTF-8 bytes <= 450, got ${byteCapped.bytes}`);
    assert.equal(Buffer.byteLength(byteCapped.text, 'utf8'), byteCapped.bytes);

    // 2. Compact format significantly shrinks tokens by dropping container IDs & verbose prefixes
    const compactOutline = formatDesktopOutline(tree0, { maxLines: 300, maxChars: 20000, compact: true });
    assert.equal(compactOutline.compact, true);
    assert.ok(compactOutline.bytes < stdOutline.bytes * 0.78, `Compact (${compactOutline.bytes}B) should save >22% vs std (${stdOutline.bytes}B)`);
    assert.equal(compactOutline.text.includes('[uia:rt:row-0]'), false, 'Compact mode omits DataItem container ID');
    assert.ok(compactOutline.text.includes('[uia:rt:export-csv] Button "Export CSV"'), 'Compact mode preserves direct interactive Button ID');

    // 3. TreeDeltas integration (outline does NOT bypass TreeDeltas)
    const deltas = new TreeDeltas(4);
    const d1 = formatDesktopOutline(tree0, { treeDeltas: deltas, deltaBase: 'start', deltaKey: 'win-7777', compact: true });
    assert.match(d1.treeId, /^t[0-9a-f]{12}$/);
    assert.equal(d1.isDelta, undefined);

    const dUnchanged = deltas.applyOutline(d1.treeId, 'win-7777', tree0, { compact: true });
    assert.equal(dUnchanged.isDelta, true);
    assert.match(dUnchanged.text, /^unchanged \(\d+ nodes\)$/);
    assert.ok(dUnchanged.bytes < 40);

    const dChanged = deltas.applyOutline(dUnchanged.treeId, 'win-7777', buildAppTree(1), { compact: true });
    assert.equal(dChanged.isDelta, true);
    assert.ok(dChanged.text.includes('~ [uia:rt:row-12-open]'), 'Delta outline emits changed button');
    assert.ok(dChanged.bytes < d1.bytes * 0.1, 'Delta outline is a tiny fraction of full outline');

    // 4. Bilingual focusQuery pruning:
    // 4a. Chinese query "导出 CSV" matches English "Export CSV" & collapses unrelated 20 rows + MenuBar
    const zhExport = pruneDesktopTreeSemantic(tree0, { focusQuery: '导出 CSV' });
    const zhExportNodes = collectNodes(zhExport.tree);
    assert.ok(zhExportNodes.some(n => n.id === 'uia:rt:export-csv'), 'Matched Export CSV button kept');
    assert.ok(zhExportNodes.some(n => n.id === 'uia:rt:dlg-ok'), 'Active Dialog anchor preserved');
    assert.ok(zhExportNodes.some(n => n.id === 'uia:rt:row-2-open' && n.focused), 'Focused control anchor preserved');
    assert.ok(zhExportNodes.some(n => n.collapsed === true), 'Unrelated branches collapsed to compact placeholders');
    assert.ok(zhExport.stats.collapsedBranches >= 2);
    assert.ok(zhExport.stats.collapsedNodes >= 50);
    assert.ok(zhExport.stats.prunedBytes < pruneDesktopTreeSemantic(tree0).stats.prunedBytes * 0.45);

    // 4b. Row-specific query keeps matched row text AND its sibling interactive CheckBox/Button
    const rowFocus = pruneDesktopTreeSemantic(tree0, { focusQuery: 'Invoice #1012' });
    const rowFocusNodes = collectNodes(rowFocus.tree);
    assert.ok(rowFocusNodes.some(n => n.id === 'uia:rt:row-12-t1'), 'Matched Invoice #1012 text kept');
    assert.ok(rowFocusNodes.some(n => n.id === 'uia:rt:row-12-cb'), 'Sibling CheckBox in matched row kept');
    assert.ok(rowFocusNodes.some(n => n.id === 'uia:rt:row-12-open'), 'Sibling Open button in matched row kept');
    assert.equal(rowFocusNodes.some(n => n.id === 'uia:rt:row-18-open'), false, 'Unrelated row 18 collapsed away');

    // 4c. English query "date filter" matches Chinese "日期筛选" via bilingual synonym bridge
    const enFilter = pruneDesktopTreeSemantic(tree0, { focusQuery: 'date filter' });
    const enFilterNodes = collectNodes(enFilter.tree);
    assert.ok(enFilterNodes.some(n => n.id === 'uia:rt:date-filter'), 'Bilingual synonym matched 日期筛选 ComboBox');

    // 4d. Zero-match query degrades safely without wiping out the tree
    const noMatch = pruneDesktopTreeSemantic(tree0, { focusQuery: 'nonexistent_martian_token_999' });
    assert.equal(noMatch.stats.focusFallback, 'no_match');
    assert.ok(collectNodes(noMatch.tree).some(n => n.id === 'uia:rt:export-csv'));

    // 4e. budgetTree integrates focusQuery
    const focusedBudget = await budgetTree({ ok: true, action: 'snapshot', tree: tree0 }, 50000, { focusQuery: '导出 CSV' });
    assert.ok(focusedBudget.budget.steps.includes('focusQuery'));
    assert.ok(collectNodes(focusedBudget.tree).some(n => n.id === 'uia:rt:export-csv'));
  });

  // ==========================================================================
  // 8. Observation Budget — Spatial-priority & compact-line budgetOcr
  // ==========================================================================
  test('budgetOcr protects top/bottom action bars ("确认/提交") under tight budgets and supports compact lines', async () => {
    const ocrLines = [
      // Top bar (y: 12..30)
      { text: '订单审批中心 - 详情页', confidence: 0.96, boundingBox: { x: 20, y: 12, width: 320, height: 22 }, words: [{ text: '订单审批中心', x: 20, y: 12, width: 160, height: 22 }] },
      { text: '返回', confidence: 0.98, boundingBox: { x: 1180, y: 12, width: 60, height: 22 }, words: [{ text: '返回', x: 1180, y: 12, width: 60, height: 22 }] },
    ];
    // 70 middle body lines (y: 120..760)
    for (let i = 0; i < 70; i++) {
      const y = 120 + i * 9;
      const lineText = `第 ${i + 1} 条合同明细说明：包含常规条款与历史流水备注编号 REC-${10000 + i}`;
      ocrLines.push({
        text: lineText,
        confidence: 0.92,
        boundingBox: { x: 40, y, width: 820, height: 14 },
        words: [{ text: `REC-${10000 + i}`, x: 640, y, width: 90, height: 14 }],
      });
    }
    // Bottom bar action buttons (y: 840..880) — previously ALWAYS truncated off by naive slice(0, count)!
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

    // 1. Default mode under tight budget: bottom "确认提交"/"取消" & top "返回" MUST survive
    let ocrSaveCount = 0;
    const spatialCut = await budgetOcr(ocrPayload, 2200, {
      save: async () => { ocrSaveCount++; return 'C:\\spill\\ocr-full.json'; },
    });
    assert.equal(ocrSaveCount, 1, 'budgetOcr spills once');
    assert.deepEqual(spatialCut.budget.steps, ['noWordBoxes', 'noJoinedText', 'cutLines']);
    assert.equal(spatialCut.budget.selectionStrategy, 'spatial_priority');
    assert.ok(bytesOf(spatialCut) <= 2200);
    const keptTexts = spatialCut.lines.map(l => l.text);
    assert.ok(keptTexts.includes('确认提交'), 'Bottom-bar "确认提交" button MUST survive spatial-priority cut');
    assert.ok(keptTexts.includes('取消'), 'Bottom-bar "取消" button MUST survive spatial-priority cut');
    assert.ok(keptTexts.includes('返回'), 'Top-bar "返回" button MUST survive spatial-priority cut');
    // Preserves natural reading order (top bar before bottom bar)
    assert.ok(keptTexts.indexOf('返回') < keptTexts.indexOf('确认提交'));

    // 2. Compact line format `[x,y,w,h] text` achieves drastic byte savings
    const formatted = formatOcrCompactLines(ocrLines.slice(0, 2));
    assert.equal(formatted[0], '[20,12,320,22] 订单审批中心 - 详情页');
    assert.equal(formatted[1], '[1180,12,60,22] 返回');

    const compactAll = await budgetOcr(ocrPayload, 50000, { compact: true });
    assert.equal(compactAll.lineFormat, 'compact');
    assert.equal(compactAll.text, undefined);
    assert.ok(compactAll.budget.steps.includes('compactLines'));
    assert.ok(bytesOf(compactAll) < bytesOf(ocrPayload) * 0.45, 'Compact OCR saves >55% bytes vs full payload');
    assert.equal(compactAll.lines.at(-1), '[980,850,120,32] 确认提交');

    // 3. Compact mode + tight budget still protects bottom action bar
    let compactSaveCount = 0;
    const compactCut = await budgetOcr(ocrPayload, 1400, {
      compact: true,
      save: async () => { compactSaveCount++; return 'C:\\spill\\ocr-compact.json'; },
    });
    assert.equal(compactSaveCount, 1);
    assert.ok(bytesOf(compactCut) <= 1400);
    assert.equal(compactCut.lineFormat, 'compact');
    assert.ok(compactCut.lines.some(l => l.includes('确认提交')), 'Compact cut preserves bottom-bar 确认提交');
    assert.ok(compactCut.lines.some(l => l.includes('取消')), 'Compact cut preserves bottom-bar 取消');
  });

  // ==========================================================================
  // Runner
  // ==========================================================================
  let passed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      passed++;
      console.log(`PASS: ${name}`);
    } catch (err) {
      console.error(`FAIL: ${name}`);
      console.error(err);
      process.exitCode = 1;
    }
  }
  if (!process.exitCode) {
    console.log(`ALL ${passed}/${tests.length} v7-w6-bridge-budget-guard tests passed.`);
  }
} finally {
  for (const link of createdLinks) {
    try { rmSync(link, { force: true }); } catch {}
  }
  try { rmSync(tempRoot, { recursive: true, force: true }); } catch {}
}
