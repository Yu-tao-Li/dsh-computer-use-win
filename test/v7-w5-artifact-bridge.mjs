import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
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
  ARTIFACT_ID_RE,
  ARTIFACT_REF_PREFIX,
  EXECUTABLE_OR_MACRO_EXTENSIONS,
  MOTW_ZONE_NAMES,
  TEMP_DOWNLOAD_EXTENSIONS,
  VALID_SOURCE_LANES,
  checkMotwZone,
  createArtifactBridge,
  formatArtifactAnchorToken,
  hasNtfsAdsStream,
  isExecutableRiskPath,
} from '../mcp/artifact-bridge.mjs';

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
  assert.ok(
    caught.message.includes(expectedCode),
    `Error message must contain ${expectedCode} (${label}): ${caught.message}`,
  );
  return caught;
}

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'wcu-w5-artifact-'));
const allowedDir = path.join(tempRoot, 'allowed');
const allowedSubDir = path.join(allowedDir, 'nested');
const siblingPrefixDir = path.join(tempRoot, 'allowed_evil');
const outsideDir = path.join(tempRoot, 'outside');
const controlDir = path.join(tempRoot, 'control');

const createdLinks = [];

function registerLinkForCleanup(linkPath) {
  createdLinks.push(linkPath);
}

try {
  mkdirSync(allowedSubDir, { recursive: true });
  mkdirSync(siblingPrefixDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(controlDir, { recursive: true });

  // ==========================================================================
  // 1. Constants, 17+13 executable/macro extensions, ADS & MOTW pure helpers
  // ==========================================================================
  {
    const expected30 = [
      '.exe', '.msi', '.msp', '.bat', '.cmd', '.ps1', '.psm1', '.psd1',
      '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.scr', '.com',
      '.pif', '.lnk', '.reg', '.hta', '.cpl', '.msc', '.jar', '.dll',
      '.ocx', '.docm', '.xlsm', '.pptm', '.dotm', '.xltm',
    ];
    assert.equal(EXECUTABLE_OR_MACRO_EXTENSIONS.length, 45);
    assert.ok(Object.isFrozen(EXECUTABLE_OR_MACRO_EXTENSIONS));
    for (const ext of expected30) {
      assert.ok(EXECUTABLE_OR_MACRO_EXTENSIONS.includes(ext), `Missing extension ${ext}`);
      assert.equal(isExecutableRiskPath(`C:\\Downloads\\payload${ext}`), true, `Lowercase ${ext}`);
      assert.equal(isExecutableRiskPath(`C:\\Downloads\\PAYLOAD${ext.toUpperCase()}`), true, `Uppercase ${ext}`);
      assert.equal(isExecutableRiskPath(`C:\\Downloads\\tricky${ext}.  `), true, `Trailing dot/space ${ext}`);
    }

    assert.deepEqual(TEMP_DOWNLOAD_EXTENSIONS, ['.crdownload', '.tmp', '.part']);
    assert.deepEqual(VALID_SOURCE_LANES, ['browser_cdp', 'browser_extension', 'desktop_dialog']);
    assert.equal(ARTIFACT_REF_PREFIX, '$artifact:');
    assert.equal(MOTW_ZONE_NAMES[3], 'internet');

    // Safe document/data extensions must not trigger executable risk
    for (const safe of ['report.pdf', 'ledger.csv', 'sheet.xlsx', 'notes.txt', 'chart.png', 'data.json', 'noext']) {
      assert.equal(isExecutableRiskPath(`C:\\Users\\Alice\\Downloads\\${safe}`), false, `Safe ${safe}`);
    }

    // Stealth evasion cases for isExecutableRiskPath
    assert.equal(isExecutableRiskPath('a.txt:evil.exe'), true);
    assert.equal(isExecutableRiskPath('C:\\Users\\Alice\\Downloads\\a.txt:evil.exe'), true);
    assert.equal(isExecutableRiskPath('C:\\Users\\Alice\\Downloads\\payload.exe:Zone.Identifier'), true);
    assert.equal(isExecutableRiskPath('C:\\Users\\Alice\\Downloads\\evil.ps1\0.pdf'), true);
    assert.equal(isExecutableRiskPath('C:\\Users\\Alice\\Downloads\\report\u202Efdp.exe'), true);
    assert.equal(isExecutableRiskPath(''), false);
    assert.equal(isExecutableRiskPath(null), false);

    // NTFS ADS stream detection
    assert.equal(hasNtfsAdsStream('a.txt:evil.exe'), true);
    assert.equal(hasNtfsAdsStream('C:\\Users\\Alice\\Downloads\\a.txt:evil.exe'), true);
    assert.equal(hasNtfsAdsStream('C:\\Users\\Alice\\Downloads\\a.txt:Zone.Identifier:$DATA'), true);
    assert.equal(hasNtfsAdsStream('C:\\Users\\Alice\\dir:hidden\\report.pdf'), true);
    assert.equal(hasNtfsAdsStream('\\\\?\\C:\\Users\\Alice\\a.txt:evil.exe'), true);
    assert.equal(hasNtfsAdsStream('a:evil.exe'), true);
    assert.equal(hasNtfsAdsStream('C:\\Users\\Alice\\Downloads\\report.pdf'), false);
    assert.equal(hasNtfsAdsStream('C:/Users/Alice/Downloads/report.pdf'), false);
    assert.equal(hasNtfsAdsStream('\\\\?\\C:\\Users\\Alice\\report.pdf'), false);
    assert.equal(hasNtfsAdsStream('/tmp/report.pdf'), false);
    assert.equal(hasNtfsAdsStream(''), false);
    assert.equal(hasNtfsAdsStream(undefined), false);

    // MOTW detection on real NTFS file + graceful degradation
    const motwFile = path.join(allowedDir, 'motw-check.pdf');
    writeFileSync(motwFile, '%PDF-1.4\nhello motw\n');
    assert.equal(checkMotwZone(motwFile), null);

    if (process.platform === 'win32') {
      writeFileSync(`${motwFile}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=https://erp.example.com/a.pdf\r\n');
      assert.equal(checkMotwZone(motwFile), 3);

      writeFileSync(`${motwFile}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=4\r\n');
      assert.equal(checkMotwZone(motwFile), 4);
    }
    assert.equal(checkMotwZone(motwFile, { platform: 'linux' }), null);
    assert.equal(checkMotwZone(path.join(allowedDir, 'missing.pdf')), null);
    assert.equal(checkMotwZone(`${motwFile}:evil.exe`), null);
    assert.equal(checkMotwZone(motwFile, { platform: 'win32', readStream: () => '[ZoneTransfer]\nZoneId=99\n' }), null);
    assert.equal(checkMotwZone(motwFile, { platform: 'win32', readStream: () => { throw new Error('EACCES'); } }), null);
    unlinkSync(motwFile);
  }

  // ==========================================================================
  // 2. Normal PDF/CSV registration, resolution, non-ref passthrough, zero body leak
  // ==========================================================================
  let fakeNow = 1765560000000;
  const bridge = createArtifactBridge({
    controlDir,
    allowedRoots: [allowedDir],
    maxEntries: 64,
    now: () => {
      fakeNow += 1000;
      return fakeNow;
    },
  });

  const sentinelBody = 'CONFIDENTIAL_SENTINEL_BODY_DO_NOT_PERSIST_987654321';
  const pdfPath = path.join(allowedDir, 'Q4_report.pdf');
  const csvPath = path.join(allowedSubDir, 'metrics.csv');
  const emptyCsvPath = path.join(allowedDir, 'empty.csv');
  writeFileSync(pdfPath, `%PDF-1.7\n${sentinelBody}\n`);
  if (process.platform === 'win32') {
    writeFileSync(`${pdfPath}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\nReferrerUrl=https://erp.example.com/export?token=secret123\r\n');
  }
  writeFileSync(csvPath, 'month,revenue\n2026-12,42000\n');
  writeFileSync(emptyCsvPath, '');

  const expectedPdfSha = createHash('sha256').update(readFileSync(pdfPath)).digest('hex');
  const expectedCsvSha = createHash('sha256').update(readFileSync(csvPath)).digest('hex');
  const expectedEmptySha = createHash('sha256').update(Buffer.alloc(0)).digest('hex');

  const pdfRec = bridge.registerArtifact({
    filePath: pdfPath,
    sourceLane: 'browser_cdp',
    origin: 'https://erp.example.com/reports/monthly?token=dropme',
    cdpGuid: 'cdp-guid-001',
    sessionId: 'sess-alpha',
  });
  assert.match(pdfRec.id, ARTIFACT_ID_RE);
  assert.equal(pdfRec.basename, 'Q4_report.pdf');
  assert.equal(pdfRec.size, Buffer.byteLength(`%PDF-1.7\n${sentinelBody}\n`));
  assert.equal(pdfRec.sha256, expectedPdfSha);
  assert.equal(pdfRec.hashMode, 'full');
  assert.equal(pdfRec.sourceLane, 'browser_cdp');
  assert.equal(pdfRec.origin, 'https://erp.example.com');
  assert.equal(pdfRec.cdpGuid, 'cdp-guid-001');
  assert.equal(pdfRec.executableRisk, false);
  assert.equal(pdfRec.motwZone, process.platform === 'win32' ? 3 : null);
  assert.equal(pdfRec.sessionId, 'sess-alpha');
  assert.ok(Number.isInteger(pdfRec.verifiedAt));

  const csvRec = bridge.registerArtifact({
    filePath: csvPath,
    sourceLane: 'browser_extension',
    origin: 'https://bi.example.org/export',
    chromeDownloadId: 77,
    sessionId: 'sess-alpha',
  });
  assert.match(csvRec.id, ARTIFACT_ID_RE);
  assert.notEqual(csvRec.id, pdfRec.id);
  assert.equal(csvRec.basename, 'metrics.csv');
  assert.equal(csvRec.sha256, expectedCsvSha);
  assert.equal(csvRec.chromeDownloadId, 77);
  assert.equal(csvRec.executableRisk, false);

  const emptyRec = bridge.registerArtifact({
    filePath: emptyCsvPath,
    sourceLane: 'desktop_dialog',
    sessionId: 'sess-alpha',
  });
  assert.equal(emptyRec.size, 0);
  assert.equal(emptyRec.sha256, expectedEmptySha);

  // Verify ledger persistence contains metadata only (never file body or MOTW query token)
  const rawLedgerText = readFileSync(path.join(controlDir, 'artifacts.json'), 'utf8');
  assert.equal(rawLedgerText.includes(sentinelBody), false, 'Ledger must never store file content');
  assert.equal(rawLedgerText.includes('secret123'), false, 'Ledger must never leak MOTW ReferrerUrl tokens');
  assert.equal(rawLedgerText.includes('dropme'), false, 'Origin normalization must strip URL query parameters');

  // Resolve valid $artifact:<id> references
  const resolvedPdf = bridge.resolveArtifactRef(`$artifact:${pdfRec.id}`, { sessionId: 'sess-alpha' });
  assert.equal(resolvedPdf.isRef, true);
  assert.equal(resolvedPdf.id, pdfRec.id);
  assert.equal(resolvedPdf.basename, 'Q4_report.pdf');
  assert.equal(resolvedPdf.path, pdfRec.path);

  const resolvedCsv = bridge.resolveArtifactRef(`$artifact:${csvRec.id}`, { sessionId: 'sess-alpha' });
  assert.equal(resolvedCsv.isRef, true);
  assert.equal(resolvedCsv.path, csvRec.path);

  // Non-$artifact: inputs pass through untouched
  assert.deepEqual(bridge.resolveArtifactRef('plain text'), { isRef: false, value: 'plain text' });
  assert.deepEqual(bridge.resolveArtifactRef(pdfPath), { isRef: false, value: pdfPath });
  assert.deepEqual(bridge.resolveArtifactRef(null), { isRef: false, value: null });
  assert.deepEqual(bridge.resolveArtifactRef(42), { isRef: false, value: 42 });

  // Malformed or unknown $artifact: references fail closed
  assertThrowsCode(
    () => bridge.resolveArtifactRef('$artifact:../escape', { sessionId: 'sess-alpha' }),
    ARTIFACT_ERROR_CODES.INVALID_REF,
    'malformed ref traversal',
  );
  assertThrowsCode(
    () => bridge.resolveArtifactRef('$artifact:art_short', { sessionId: 'sess-alpha' }),
    ARTIFACT_ERROR_CODES.INVALID_REF,
    'malformed ref short hex',
  );
  assertThrowsCode(
    () => bridge.resolveArtifactRef('$artifact:art_deadbeef', { sessionId: 'sess-alpha' }),
    ARTIFACT_ERROR_CODES.NOT_FOUND,
    'unregistered id',
  );

  // Invalid sourceLane fails closed
  assertThrowsCode(
    () => bridge.registerArtifact({ filePath: pdfPath, sourceLane: 'unknown_lane', sessionId: 'sess-alpha' }),
    ARTIFACT_ERROR_CODES.INVALID_SOURCE_LANE,
    'invalid sourceLane',
  );

  // ==========================================================================
  // 3. All 30 (17+13) executable / script / macro / shortcut extensions blocked
  // ==========================================================================
  const execBridge = createArtifactBridge({
    controlDir: path.join(tempRoot, 'control-exec'),
    allowedRoots: [allowedDir],
    maxEntries: 64,
    now: () => ++fakeNow,
  });

  const execRecords = [];
  for (let i = 0; i < EXECUTABLE_OR_MACRO_EXTENSIONS.length; i++) {
    const ext = EXECUTABLE_OR_MACRO_EXTENSIONS[i];
    const execFile = path.join(allowedDir, `sample_${i}${ext}`);
    writeFileSync(execFile, `binary-or-script-payload-${i}-${ext}`);
    const rec = execBridge.registerArtifact({
      filePath: execFile,
      sourceLane: 'browser_extension',
      origin: 'https://downloads.example.com',
      sessionId: 'sess-exec',
    });
    assert.equal(rec.executableRisk, true, `Must flag executableRisk=true for ${ext}`);
    assertThrowsCode(
      () => execBridge.resolveArtifactRef(`$artifact:${rec.id}`, { sessionId: 'sess-exec' }),
      ARTIFACT_ERROR_CODES.EXECUTABLE_FORBIDDEN,
      `resolve must hard-reject ${ext}`,
    );
    execRecords.push({ ext, rec, file: execFile });
  }
  assert.equal(execRecords.length, EXECUTABLE_OR_MACRO_EXTENSIONS.length);

  // Explicit allowExecutable: true is honored only after full TOCTOU verification
  const explicitAllowed = execBridge.resolveArtifactRef(`$artifact:${execRecords[0].rec.id}`, {
    sessionId: 'sess-exec',
    allowExecutable: true,
  });
  assert.equal(explicitAllowed.isRef, true);
  assert.equal(explicitAllowed.id, execRecords[0].rec.id);

  // listRecentArtifacts honors includeExecutable flag
  const safePdfInExec = path.join(allowedDir, 'safe_sibling.pdf');
  writeFileSync(safePdfInExec, '%PDF-1.4 safe');
  const safeExecRec = execBridge.registerArtifact({
    filePath: safePdfInExec,
    sourceLane: 'browser_cdp',
    sessionId: 'sess-exec',
  });
  const noExecList = execBridge.listRecentArtifacts({
    sessionId: 'sess-exec',
    limit: 10,
    includeExecutable: false,
  });
  assert.equal(noExecList.length, 1);
  assert.equal(noExecList[0].id, safeExecRec.id);

  const withExecList = execBridge.listRecentArtifacts({
    sessionId: 'sess-exec',
    limit: 5,
    includeExecutable: true,
  });
  assert.equal(withExecList.length, 5);
  assert.equal(withExecList[0].id, safeExecRec.id);
  assert.equal(withExecList[1].executableRisk, true);

  // ==========================================================================
  // 4. NTFS ADS hard rejection
  // ==========================================================================
  assertThrowsCode(
    () => bridge.registerArtifact({
      filePath: path.join(allowedDir, 'a.txt:evil.exe'),
      sourceLane: 'browser_cdp',
      sessionId: 'sess-alpha',
    }),
    ARTIFACT_ERROR_CODES.NTFS_ADS_FORBIDDEN,
    'ADS absolute path a.txt:evil.exe',
  );
  assertThrowsCode(
    () => bridge.registerArtifact({
      filePath: 'a.txt:evil.exe',
      sourceLane: 'browser_cdp',
      sessionId: 'sess-alpha',
    }),
    ARTIFACT_ERROR_CODES.NTFS_ADS_FORBIDDEN,
    'ADS relative path a.txt:evil.exe',
  );
  assertThrowsCode(
    () => bridge.registerArtifact({
      filePath: `${pdfPath}:Zone.Identifier`,
      sourceLane: 'browser_cdp',
      sessionId: 'sess-alpha',
    }),
    ARTIFACT_ERROR_CODES.NTFS_ADS_FORBIDDEN,
    'ADS Zone.Identifier stream path',
  );

  // ==========================================================================
  // 5. Symlink, NTFS junction, outside root, sibling prefix, traversal & UNC bans
  // ==========================================================================
  const outsideSecret = path.join(outsideDir, 'secret.csv');
  const siblingSecret = path.join(siblingPrefixDir, 'sibling.csv');
  writeFileSync(outsideSecret, 'secret,value\n1,2\n');
  writeFileSync(siblingSecret, 'sibling,value\n3,4\n');

  assertThrowsCode(
    () => bridge.registerArtifact({ filePath: outsideSecret, sourceLane: 'desktop_dialog', sessionId: 'sess-alpha' }),
    ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS,
    'outside directory',
  );
  assertThrowsCode(
    () => bridge.registerArtifact({ filePath: siblingSecret, sourceLane: 'desktop_dialog', sessionId: 'sess-alpha' }),
    ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS,
    'sibling prefix directory bypass attempt',
  );
  assertThrowsCode(
    () => bridge.registerArtifact({
      filePath: `${allowedDir}${path.sep}..${path.sep}outside${path.sep}secret.csv`,
      sourceLane: 'desktop_dialog',
      sessionId: 'sess-alpha',
    }),
    ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS,
    'dot-dot traversal',
  );
  assertThrowsCode(
    () => bridge.registerArtifact({
      filePath: '\\\\evil-server\\share\\report.pdf',
      sourceLane: 'desktop_dialog',
      sessionId: 'sess-alpha',
    }),
    ARTIFACT_ERROR_CODES.INVALID_PATH,
    'UNC network path',
  );
  assertThrowsCode(
    () => bridge.registerArtifact({
      filePath: `\\\\?\\${pdfPath}`,
      sourceLane: 'desktop_dialog',
      sessionId: 'sess-alpha',
    }),
    ARTIFACT_ERROR_CODES.INVALID_PATH,
    'Win32 device prefix path',
  );
  assertThrowsCode(
    () => bridge.registerArtifact({
      filePath: 'relative\\report.pdf',
      sourceLane: 'desktop_dialog',
      sessionId: 'sess-alpha',
    }),
    ARTIFACT_ERROR_CODES.INVALID_PATH,
    'relative path',
  );
  assertThrowsCode(
    () => bridge.registerArtifact({
      filePath: allowedSubDir,
      sourceLane: 'desktop_dialog',
      sessionId: 'sess-alpha',
    }),
    ARTIFACT_ERROR_CODES.NOT_REGULAR_FILE,
    'directory instead of regular file',
  );

  // NTFS Junction pointing outside allowedDir
  const juncOutside = path.join(allowedDir, 'junc_outside');
  symlinkSync(outsideDir, juncOutside, 'junction');
  registerLinkForCleanup(juncOutside);
  assertThrowsCode(
    () => bridge.registerArtifact({
      filePath: path.join(juncOutside, 'secret.csv'),
      sourceLane: 'browser_cdp',
      sessionId: 'sess-alpha',
    }),
    ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS,
    'junction escaping allowedRoots',
  );

  // NTFS Junction pointing to an internal subdirectory inside allowedDir
  const juncInside = path.join(allowedDir, 'junc_inside');
  symlinkSync(allowedSubDir, juncInside, 'junction');
  registerLinkForCleanup(juncInside);
  assertThrowsCode(
    () => bridge.registerArtifact({
      filePath: path.join(juncInside, 'metrics.csv'),
      sourceLane: 'browser_cdp',
      sessionId: 'sess-alpha',
    }),
    ARTIFACT_ERROR_CODES.SYMLINK_FORBIDDEN,
    'junction targeting internal subdirectory',
  );

  // NTFS Junction pointing to allowedDir itself (self-loop edge case)
  const juncSelf = path.join(allowedDir, 'junc_self');
  symlinkSync(allowedDir, juncSelf, 'junction');
  registerLinkForCleanup(juncSelf);
  assertThrowsCode(
    () => bridge.registerArtifact({
      filePath: path.join(juncSelf, 'Q4_report.pdf'),
      sourceLane: 'browser_cdp',
      sessionId: 'sess-alpha',
    }),
    ARTIFACT_ERROR_CODES.SYMLINK_FORBIDDEN,
    'junction targeting allowedDir itself',
  );

  // File symlink test (real OS symlink when permitted, plus fsOps reparse-point check)
  const fileSymlink = path.join(allowedDir, 'link_to_pdf.pdf');
  let createdRealFileSymlink = false;
  try {
    symlinkSync(pdfPath, fileSymlink, 'file');
    registerLinkForCleanup(fileSymlink);
    createdRealFileSymlink = true;
  } catch {
    // Non-elevated Windows without Developer Mode may disallow file symlinks.
  }
  if (createdRealFileSymlink) {
    assertThrowsCode(
      () => bridge.registerArtifact({
        filePath: fileSymlink,
        sourceLane: 'browser_cdp',
        sessionId: 'sess-alpha',
      }),
      ARTIFACT_ERROR_CODES.SYMLINK_FORBIDDEN,
      'real file symlink',
    );
  }
  const reparseBridge = createArtifactBridge({
    allowedRoots: [allowedDir],
    fsOps: {
      lstatSync: (p) => {
        const realStat = lstatSync(p, { bigint: true });
        return {
          dev: realStat.dev,
          ino: realStat.ino,
          size: realStat.size,
          mtimeMs: realStat.mtimeMs,
          mtimeNs: realStat.mtimeNs,
          isFile: () => true,
          isSymbolicLink: () => false,
          isReparsePoint: true,
        };
      },
    },
  });
  assertThrowsCode(
    () => reparseBridge.registerArtifact({
      filePath: pdfPath,
      sourceLane: 'browser_cdp',
      sessionId: 'sess-alpha',
    }),
    ARTIFACT_ERROR_CODES.SYMLINK_FORBIDDEN,
    'reparse point rejected by lstat',
  );

  // ==========================================================================
  // 6. Temporary incomplete download suffixes rejected at registration
  // ==========================================================================
  for (const tempName of ['report.pdf.crdownload', 'export.csv.tmp', 'archive.zip.part', 'REPORT.PDF.CRDOWNLOAD']) {
    const tempFile = path.join(allowedDir, tempName);
    writeFileSync(tempFile, 'partial-bytes');
    assertThrowsCode(
      () => bridge.registerArtifact({
        filePath: tempFile,
        sourceLane: 'browser_cdp',
        sessionId: 'sess-alpha',
      }),
      ARTIFACT_ERROR_CODES.TEMP_EXTENSION_FORBIDDEN,
      `incomplete temp file ${tempName}`,
    );
  }

  // ==========================================================================
  // 7. TOCTOU tamper / delete / same-size-same-mtime swap detection
  // ==========================================================================
  {
    // Case A: content appended (size & mtime changed)
    const fAppend = path.join(allowedDir, 'toctou_append.csv');
    writeFileSync(fAppend, 'id,val\n1,100\n');
    const recAppend = bridge.registerArtifact({
      filePath: fAppend,
      sourceLane: 'browser_cdp',
      sessionId: 'sess-alpha',
    });
    writeFileSync(fAppend, 'id,val\n1,100\n2,999999\n');
    assertThrowsCode(
      () => bridge.resolveArtifactRef(`$artifact:${recAppend.id}`, { sessionId: 'sess-alpha' }),
      ARTIFACT_ERROR_CODES.TOCTOU_CHANGED,
      'TOCTOU appended content',
    );

    // Case B: stealth same-size overwrite WITH restored mtime/atime (caught by SHA-256)
    const fStealth = path.join(allowedDir, 'toctou_stealth.csv');
    writeFileSync(fStealth, 'account=1001,amount=0050\n');
    const stBefore = lstatSync(fStealth);
    const recStealth = bridge.registerArtifact({
      filePath: fStealth,
      sourceLane: 'browser_extension',
      sessionId: 'sess-alpha',
    });
    writeFileSync(fStealth, 'account=9999,amount=9999\n');
    utimesSync(fStealth, stBefore.atime, stBefore.mtime);
    assertThrowsCode(
      () => bridge.resolveArtifactRef(`$artifact:${recStealth.id}`, { sessionId: 'sess-alpha' }),
      ARTIFACT_ERROR_CODES.TOCTOU_CHANGED,
      'TOCTOU stealth same-size same-mtime overwrite',
    );

    // Case C: deleted file
    const fDelete = path.join(allowedDir, 'toctou_delete.pdf');
    writeFileSync(fDelete, '%PDF-1.4 transient');
    const recDelete = bridge.registerArtifact({
      filePath: fDelete,
      sourceLane: 'desktop_dialog',
      sessionId: 'sess-alpha',
    });
    unlinkSync(fDelete);
    assertThrowsCode(
      () => bridge.resolveArtifactRef(`$artifact:${recDelete.id}`, { sessionId: 'sess-alpha' }),
      ARTIFACT_ERROR_CODES.TOCTOU_CHANGED,
      'TOCTOU deleted file',
    );

    // Case D: deleted and recreated with symlink at same path
    if (createdRealFileSymlink) {
      symlinkSync(outsideSecret, fDelete, 'file');
      registerLinkForCleanup(fDelete);
      assertThrowsCode(
        () => bridge.resolveArtifactRef(`$artifact:${recDelete.id}`, { sessionId: 'sess-alpha' }),
        ARTIFACT_ERROR_CODES.TOCTOU_CHANGED,
        'TOCTOU replaced with symlink',
      );
    }
  }

  // ==========================================================================
  // 8. Large file (> 16 MiB) sampled head+tail+metadata SHA-256 & tamper check
  // ==========================================================================
  {
    const largePath = path.join(allowedDir, 'large_dataset.csv');
    const largeSize = 17 * 1024 * 1024;
    const fd = openSync(largePath, 'w');
    try {
      writeSync(fd, Buffer.from('HEAD_HEADER_COL1,COL2\n'), 0, 22, 0);
      truncateSync(largePath, largeSize);
      writeSync(fd, Buffer.from('TAIL_CHECKSUM_MARKER!\n'), 0, 22, largeSize - 22);
    } finally {
      closeSync(fd);
    }

    const t0 = Date.now();
    const largeRec = bridge.registerArtifact({
      filePath: largePath,
      sourceLane: 'browser_cdp',
      sessionId: 'sess-alpha',
    });
    const elapsedMs = Date.now() - t0;
    assert.equal(largeRec.size, largeSize);
    assert.equal(largeRec.hashMode, 'full');
    assert.match(largeRec.sha256, /^[0-9a-f]{64}$/);
    assert.ok(elapsedMs < 3000, `Large file streaming full hash took too long: ${elapsedMs}ms`);

    const resolvedLarge = bridge.resolveArtifactRef(`$artifact:${largeRec.id}`, { sessionId: 'sess-alpha' });
    assert.equal(resolvedLarge.isRef, true);
    assert.equal(resolvedLarge.path, largeRec.path);

    // Tamper tail byte and restore original timestamps -> must still fail TOCTOU
    const stLarge = lstatSync(largePath);
    const fdTamper = openSync(largePath, 'r+');
    try {
      writeSync(fdTamper, Buffer.from('X'), 0, 1, largeSize - 2);
    } finally {
      closeSync(fdTamper);
    }
    utimesSync(largePath, stLarge.atime, stLarge.mtime);
    assertThrowsCode(
      () => bridge.resolveArtifactRef(`$artifact:${largeRec.id}`, { sessionId: 'sess-alpha' }),
      ARTIFACT_ERROR_CODES.TOCTOU_CHANGED,
      'TOCTOU large file tail tampered',
    );
    unlinkSync(largePath);
  }

  // ==========================================================================
  // 9. Cross-session isolation enforcement
  // ==========================================================================
  {
    assertThrowsCode(
      () => bridge.resolveArtifactRef(`$artifact:${pdfRec.id}`, { sessionId: 'sess-beta' }),
      ARTIFACT_ERROR_CODES.SESSION_MISMATCH,
      'cross-session reference denied',
    );
    assertThrowsCode(
      () => bridge.resolveArtifactRef(`$artifact:${pdfRec.id}`),
      ARTIFACT_ERROR_CODES.SESSION_MISMATCH,
      'missing sessionId denied for session-scoped artifact',
    );

    const betaFile = path.join(allowedDir, 'beta_only.pdf');
    writeFileSync(betaFile, '%PDF-1.4 beta');
    const betaRec = bridge.registerArtifact({
      filePath: betaFile,
      sourceLane: 'browser_cdp',
      sessionId: 'sess-beta',
    });
    assert.equal(bridge.resolveArtifactRef(`$artifact:${betaRec.id}`, { sessionId: 'sess-beta' }).isRef, true);
    assertThrowsCode(
      () => bridge.resolveArtifactRef(`$artifact:${betaRec.id}`, { sessionId: 'sess-alpha' }),
      ARTIFACT_ERROR_CODES.SESSION_MISMATCH,
      'alpha cannot read beta artifact',
    );

    const betaList = bridge.listRecentArtifacts({ sessionId: 'sess-beta', limit: 10 });
    assert.equal(betaList.length, 1);
    assert.equal(betaList[0].id, betaRec.id);

    // Unscoped artifact receives isolated unscoped_<hex> token (RT-10: no sessionId: null sharing)
    const unscopedFile = path.join(allowedDir, 'unscoped.txt');
    writeFileSync(unscopedFile, 'unscoped');
    const unscopedRec = bridge.registerArtifact({
      filePath: unscopedFile,
      sourceLane: 'desktop_dialog',
    });
    assert.match(String(unscopedRec.sessionId), /^unscoped_[0-9a-f]{16}$/);
    assertThrowsCode(
      () => bridge.resolveArtifactRef(`$artifact:${unscopedRec.id}`),
      ARTIFACT_ERROR_CODES.SESSION_MISMATCH,
      'missing sessionId denied for unscoped isolated artifact',
    );
    assert.equal(bridge.resolveArtifactRef(`$artifact:${unscopedRec.id}`, { sessionId: unscopedRec.sessionId }).isRef, true);
    assertThrowsCode(
      () => bridge.resolveArtifactRef(`$artifact:${unscopedRec.id}`, { sessionId: 'sess-alpha' }),
      ARTIFACT_ERROR_CODES.SESSION_MISMATCH,
      'named session cannot read unscoped artifact',
    );
  }

  // ==========================================================================
  // 10. FIFO maxEntries eviction & persistence reload across restarts
  // ==========================================================================
  {
    const persistControlDir = path.join(tempRoot, 'control-restart');
    const bridgeA = createArtifactBridge({
      controlDir: persistControlDir,
      allowedRoots: [allowedDir],
      maxEntries: 3,
      now: () => ++fakeNow,
    });

    const p1 = path.join(allowedDir, 'persist_1.csv');
    const p2 = path.join(allowedDir, 'persist_2.pdf');
    const p3 = path.join(allowedDir, 'persist_3.xlsm');
    const p4 = path.join(allowedDir, 'persist_4.csv');
    writeFileSync(p1, 'k,v\n1,a\n');
    writeFileSync(p2, '%PDF-1.4 keep-me');
    writeFileSync(p3, 'macro-wb-bytes');
    writeFileSync(p4, 'k,v\n4,d\n');

    const r1 = bridgeA.registerArtifact({ filePath: p1, sourceLane: 'browser_cdp', sessionId: 'sess-restart' });
    const r2 = bridgeA.registerArtifact({ filePath: p2, sourceLane: 'browser_extension', sessionId: 'sess-restart' });
    const r3 = bridgeA.registerArtifact({ filePath: p3, sourceLane: 'browser_cdp', sessionId: 'sess-restart' });
    const r4 = bridgeA.registerArtifact({ filePath: p4, sourceLane: 'desktop_dialog', sessionId: 'sess-restart' });

    // r1 should have been evicted by maxEntries=3
    assert.equal(bridgeA.getArtifact(r1.id), null);
    assert.equal(bridgeA.listRecentArtifacts({ sessionId: 'sess-restart', limit: 10 }).length, 3);

    // Simulate tampered ledger attempting to clear executableRisk on persist_3.xlsm
    const ledgerFile = path.join(persistControlDir, 'artifacts.json');
    const parsedLedger = JSON.parse(readFileSync(ledgerFile, 'utf8'));
    const xlsmEntry = parsedLedger.entries.find(e => e.id === r3.id);
    assert.ok(xlsmEntry);
    xlsmEntry.executableRisk = false;
    writeFileSync(ledgerFile, JSON.stringify(parsedLedger, null, 2));

    // Cold restart: new bridge instance reloads persisted ledger
    const bridgeB = createArtifactBridge({
      controlDir: persistControlDir,
      allowedRoots: [allowedDir],
      maxEntries: 3,
    });

    assert.equal(bridgeB.getArtifact(r1.id), null);
    assert.equal(bridgeB.resolveArtifactRef(`$artifact:${r2.id}`, { sessionId: 'sess-restart' }).path, r2.path);
    assert.equal(bridgeB.resolveArtifactRef(`$artifact:${r4.id}`, { sessionId: 'sess-restart' }).path, r4.path);

    // Restarted bridge must re-derive executableRisk from path and hard-reject .xlsm
    assertThrowsCode(
      () => bridgeB.resolveArtifactRef(`$artifact:${r3.id}`, { sessionId: 'sess-restart' }),
      ARTIFACT_ERROR_CODES.EXECUTABLE_FORBIDDEN,
      'persisted xlsm still blocked even if ledger flag tampered',
    );
    // Restarted bridge preserves session isolation
    assertThrowsCode(
      () => bridgeB.resolveArtifactRef(`$artifact:${r2.id}`, { sessionId: 'sess-other' }),
      ARTIFACT_ERROR_CODES.SESSION_MISMATCH,
      'persisted session isolation preserved after restart',
    );
    // Restarted bridge detects post-restart disk tampering
    writeFileSync(p4, 'k,v\n4,TAMPERED_AFTER_RESTART\n');
    assertThrowsCode(
      () => bridgeB.resolveArtifactRef(`$artifact:${r4.id}`, { sessionId: 'sess-restart' }),
      ARTIFACT_ERROR_CODES.TOCTOU_CHANGED,
      'TOCTOU check preserved after restart',
    );

    // Narrowing allowedRoots at resolve time rejects artifacts outside the new boundary
    assertThrowsCode(
      () => bridgeB.resolveArtifactRef(`$artifact:${r2.id}`, {
        sessionId: 'sess-restart',
        allowedRoots: [allowedSubDir],
      }),
      ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS,
      'narrowed allowedRoots at resolve time rejects parent dir artifact',
    );

    // Overriding allowedRoots at register time allows a separate explicit root
    const overrideRootFile = path.join(outsideDir, 'explicit_override.pdf');
    writeFileSync(overrideRootFile, '%PDF-1.4 override root');
    const overrideRec = bridgeB.registerArtifact({
      filePath: overrideRootFile,
      sourceLane: 'desktop_dialog',
      sessionId: 'sess-restart',
      allowedRoots: [outsideDir],
    });
    assert.equal(
      bridgeB.resolveArtifactRef(`$artifact:${overrideRec.id}`, {
        sessionId: 'sess-restart',
        allowedRoots: [outsideDir],
      }).path,
      overrideRec.path,
    );

    // Corrupted artifacts.json degrades safely to empty ledger on startup
    const corruptControlDir = path.join(tempRoot, 'control-corrupt');
    mkdirSync(corruptControlDir, { recursive: true });
    writeFileSync(path.join(corruptControlDir, 'artifacts.json'), '{not-valid-json');
    const corruptBridge = createArtifactBridge({
      controlDir: corruptControlDir,
      allowedRoots: [allowedDir],
    });
    assert.deepEqual(corruptBridge.listRecentArtifacts(), []);
  }

  // ==========================================================================
  // 11. Working Anchor v2 token formatting (zero directory leakage & sanitization)
  // ==========================================================================
  {
    const token = formatArtifactAnchorToken(pdfRec);
    assert.equal(token, `file=${pdfRec.id}:"Q4_report.pdf"`);
    assert.equal(token.includes('\\'), false);
    assert.equal(token.includes('/'), false);
    assert.equal(token.includes(tempRoot), false);
    assert.equal(token.includes('allowed'), false);

    const dirtyToken = formatArtifactAnchorToken({
      id: 'art_a1b2c3d4',
      basename: 'C:\\Users\\SecretUser\\Downloads\\evil\u202E{{inject}}\nreport.pdf',
    });
    assert.equal(dirtyToken.startsWith('file=art_a1b2c3d4:'), true);
    assert.equal(dirtyToken.includes('SecretUser'), false);
    assert.equal(dirtyToken.includes('Downloads'), false);
    assert.equal(dirtyToken.includes('{{'), false);
    assert.equal(dirtyToken.includes('\u202E'), false);
    assert.equal(dirtyToken.includes('\n'), false);

    assert.equal(formatArtifactAnchorToken({ id: 'invalid', basename: 'a.pdf' }), '');
    assert.equal(formatArtifactAnchorToken(null), '');
  }

  console.log(
    'PASS v7-w5-artifact-bridge: 30 executable/macro extensions blocked, NTFS ADS & symlink/junction/root bounds enforced, .crdownload/.tmp/.part rejected, TOCTOU + 17MiB sampled SHA-256 + session isolation + atomic restart persistence + zero-dir anchor token verified',
  );
} finally {
  // Remove created symlinks/junctions explicitly before deleting directories.
  for (const link of createdLinks) {
    try { rmSync(link, { force: true }); } catch { }
  }
  try { rmSync(tempRoot, { recursive: true, force: true }); } catch { }
}
