// Iteration 4 Wave-W09 (I4-R3) Regression Suite:
// 1. registerArtifact: allowed roots vs out-of-root/traversal/reparse denial,
//    source aliases, SHA-256 + size + $artifact:<id>, and MOTW ZoneId detection.
// 2. renameArtifact: valid same-directory rename (object & positional forms)
//    strictly preserving/inheriting MOTW (ZoneId >= 3) & origin/taint provenance,
//    overwrite:false vs overwrite:true safety, and strict rejection of traversal,
//    path separators, NTFS ADS, Windows reserved device names (CON/NUL/PRN/COM1/LPT1),
//    executable/macro extensions, and cross-session access.
// 3. OneDrive / Cloud Placeholder Recall Guard (WCU_ARTIFACT_CLOUD_PLACEHOLDER):
//    fast-fail on FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS (0x00400000),
//    FILE_ATTRIBUTE_RECALL_ON_OPEN (0x00040000), and unpinned OFFLINE (0x00001000)
//    with ZERO openSync/readSync hydration hangs; locally hydrated files pass.
// 4. buildSaveAsCandidatePaths & resolveSaveAsCandidateSnapshot:
//    English & Chinese fileTypeCombo filters (.xlsx/.txt/.docx/.pdf/multi/wildcard),
//    existing-extension preservation, quoted literals, executable-filter blocking,
//    Save As dialog extraction, and modal relay tracking.
// 5. Confirm Save As / 确认另存为 child-modal classification & immediate handoff:
//    dialogKind:'overwrite_confirm', kind:'confirm_overwrite',
//    requiresHumanConfirmation:true, immediateHandoff:true, and ActiveModalRelay support.
// 6. Office Backstage Save As detection (Word/Excel/PowerPoint NetUIHWND / BackstageView
//    without #32770) with officeBackstageDetected:true + recommendedShortcut:'F12'
//    and strict false-positive guards.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ARTIFACT_ERROR_CODES,
  ARTIFACT_REF_PREFIX,
  ARTIFACT_REF_RE,
  CLOUD_PLACEHOLDER_ERROR_CODE,
  WIN32_FILE_ATTRIBUTE_FLAGS,
  createArtifactBridge,
  inspectCloudPlaceholderAttributes,
  registerArtifact,
  renameArtifact,
  snapshotFileSignature,
} from '../mcp/artifact-bridge.mjs';
import {
  NATIVE_DIALOG_PATH_DENIED_CODE,
  OFFICE_BACKSTAGE_F12_GUIDANCE,
  OS_DIALOG_KINDS,
  buildSaveAsCandidatePaths,
  classifyOsDialogWindow,
  classifySaveDialogAction,
  classifySaveDialogButton,
  createActiveModalRelay,
  detectOfficeBackstageSaveAs,
  parseFileTypeExtensions,
  resolveSaveAsCandidateSnapshot,
  validateNativeDialogPath,
} from '../mcp/os-dialog-relay.mjs';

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

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'wcu-v7-iter4-w09-'));

try {
  // ==========================================================================
  // 1. registerArtifact: allowed roots, out-of-root denial, MOTW detection
  // ==========================================================================
  test('registerArtifact registers valid file inside allowedRoots with SHA-256, size, label, source alias, and MOTW', () => {
    const allowedDir = path.join(tempRoot, 'reg-allowed');
    const outsideDir = path.join(tempRoot, 'reg-outside');
    const controlDir = path.join(tempRoot, 'reg-ctrl');
    mkdirSync(allowedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(controlDir, { recursive: true });

    const body = 'Quarter,Revenue\nQ4,420000\n';
    const csvPath = path.join(allowedDir, 'q4_summary.csv');
    const outsidePath = path.join(outsideDir, 'secret.csv');
    writeFileSync(csvPath, body, 'utf8');
    writeFileSync(outsidePath, 'secret-data', 'utf8');

    const bridge = createArtifactBridge({
      controlDir,
      allowedRoots: [allowedDir],
      motwChecker: (p) => (p.toLowerCase().endsWith('q4_summary.csv') ? 3 : null),
    });

    // Allowed file registration using `source` alias & `label` & `origin`
    const rec = bridge.registerArtifact({
      filePath: csvPath,
      label: 'Q4 Summary',
      source: 'browser',
      origin: 'https://finance.example.com/export?token=strip-me',
      sessionId: 'sess-w09-reg',
    });
    assert.ok(ARTIFACT_REF_RE.test(rec.ref), `expected $artifact:<id> ref, got ${rec.ref}`);
    assert.equal(rec.ref, `${ARTIFACT_REF_PREFIX}${rec.id}`);
    assert.equal(rec.basename, 'q4_summary.csv');
    assert.equal(rec.size, Buffer.byteLength(body, 'utf8'));
    assert.equal(rec.sha256, sha256Hex(body));
    assert.equal(rec.sourceLane, 'browser_cdp');
    assert.equal(rec.origin, 'https://finance.example.com');
    assert.equal(rec.label, 'Q4 Summary');
    assert.equal(rec.motwZone, 3);
    assert.equal(rec.motwZoneId, 3);
    assert.equal(rec.motwZoneName, 'internet');
    assert.equal(rec.tainted, true);

    // Explicit motwZoneId: 0 must NEVER downgrade detected disk MOTW ZoneId=3
    const recNoDowngrade = bridge.registerArtifact({
      filePath: csvPath,
      label: 'No Downgrade',
      motwZoneId: 0,
      origin: 'https://finance.example.com',
      sessionId: 'sess-w09-reg',
    });
    assert.equal(recNoDowngrade.motwZone, 3);
    assert.equal(recNoDowngrade.tainted, true);
    assert.equal(recNoDowngrade.sourceLane, 'desktop_file');

    // Explicit motwZoneId: 4 upgrades taint monotonically
    const recRestricted = bridge.registerArtifact({
      filePath: csvPath,
      motwZoneId: 4,
      sessionId: 'sess-w09-reg',
    });
    assert.equal(recRestricted.motwZone, 4);
    assert.equal(recRestricted.motwZoneName, 'restricted');
    assert.equal(recRestricted.tainted, true);

    // Standalone registerArtifact helper works against existing bridge
    const standaloneRec = registerArtifact({
      bridge,
      filePath: csvPath,
      label: 'Standalone Helper',
      source: 'desktop',
      sessionId: 'sess-w09-reg',
    });
    assert.equal(standaloneRec.label, 'Standalone Helper');
    assert.equal(standaloneRec.sourceLane, 'desktop_file');
    assert.equal(standaloneRec.motwZone, 3);

    // Out-of-root denial
    assertThrowsCode(
      () => bridge.registerArtifact({ filePath: outsidePath, source: 'desktop', sessionId: 'sess-w09-reg' }),
      ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS,
      'file outside allowedRoots must be denied',
    );

    // Traversal denial
    const traversalPath = path.join(allowedDir, '..', 'reg-outside', 'secret.csv');
    assertThrowsCode(
      () => bridge.registerArtifact({ filePath: `${allowedDir}\\..\\reg-outside\\secret.csv`, source: 'desktop', sessionId: 'sess-w09-reg' }),
      ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS,
      'traversal segment must be denied',
    );
    assert.ok(existsSync(traversalPath));

    // Missing file denial
    assertThrowsCode(
      () => bridge.registerArtifact({ filePath: path.join(allowedDir, 'missing.csv'), sessionId: 'sess-w09-reg' }),
      ARTIFACT_ERROR_CODES.NOT_FOUND,
      'missing file must throw NOT_FOUND',
    );

    // Invalid source alias fails closed
    assertThrowsCode(
      () => bridge.registerArtifact({ filePath: csvPath, source: 'invalid_source_xyz', sessionId: 'sess-w09-reg' }),
      ARTIFACT_ERROR_CODES.INVALID_SOURCE_LANE,
      'invalid source must throw INVALID_SOURCE_LANE',
    );

    // Real Windows NTFS :Zone.Identifier ADS detection (when running on Windows NTFS)
    if (process.platform === 'win32') {
      const ntfsMotwFile = path.join(allowedDir, 'ntfs_motw_real.txt');
      writeFileSync(ntfsMotwFile, 'downloaded from web', 'utf8');
      let wroteAds = false;
      try {
        writeFileSync(`${ntfsMotwFile}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\nReferrerUrl=https://untrusted.example/\r\n', 'utf8');
        wroteAds = true;
      } catch {
        // Non-NTFS filesystem (e.g. FAT/ExFAT) cannot create ADS.
      }
      if (wroteAds) {
        const realMotwBridge = createArtifactBridge({ allowedRoots: [allowedDir] });
        const ntfsRec = realMotwBridge.registerArtifact({
          filePath: ntfsMotwFile,
          origin: 'https://untrusted.example',
          sessionId: 'sess-ntfs',
        });
        assert.equal(ntfsRec.motwZone, 3, 'must detect real Windows :Zone.Identifier ZoneId=3');
        assert.equal(ntfsRec.motwZoneId, 3);
        assert.equal(ntfsRec.tainted, true);
      }
    }
  });

  // ==========================================================================
  // 2. renameArtifact: MOTW/origin/taint inheritance & adversarial rejections
  // ==========================================================================
  test('renameArtifact preserves/inherits MOTW (ZoneId >= 3) & origin/taint provenance and handles overwrite safely', () => {
    const dir = path.join(tempRoot, 'rename-provenance');
    const controlDir = path.join(tempRoot, 'rename-ctrl');
    mkdirSync(dir, { recursive: true });
    mkdirSync(controlDir, { recursive: true });

    const origFile = path.join(dir, 'downloaded_invoice.pdf');
    writeFileSync(origFile, '%PDF-1.7 tainted internet invoice\n', 'utf8');

    // Simulate a motwChecker that ONLY sees MOTW on the original path (not on renamed path),
    // proving renameArtifact inherits/preserves ZoneId >= 3 and NEVER strips provenance!
    const bridge = createArtifactBridge({
      controlDir,
      allowedRoots: [dir],
      motwChecker: (p) => (p.toLowerCase().endsWith('downloaded_invoice.pdf') ? 3 : null),
    });

    const origRec = bridge.registerArtifact({
      filePath: origFile,
      label: 'Invoice',
      sourceLane: 'browser_cdp',
      origin: 'https://untrusted-vendor.example/files/invoice.pdf',
      sessionId: 'sess-rename',
    });
    assert.equal(origRec.motwZone, 3);
    assert.equal(origRec.origin, 'https://untrusted-vendor.example');
    assert.equal(origRec.tainted, true);

    // Object-style renameArtifact({ artifactId, newName, overwrite: false, sessionId })
    const renamed1 = bridge.renameArtifact({
      artifactId: origRec.id,
      newName: 'invoice_2026_q4.pdf',
      overwrite: false,
      sessionId: 'sess-rename',
    });
    assert.equal(renamed1.basename, 'invoice_2026_q4.pdf');
    assert.equal(existsSync(origFile), false, 'original filename should be moved');
    assert.equal(existsSync(path.join(dir, 'invoice_2026_q4.pdf')), true, 'new filename should exist');
    assert.equal(renamed1.parentArtifactId, origRec.id);
    assert.equal(renamed1.rootArtifactId, origRec.id);
    assert.equal(renamed1.motwZone, 3, 'renamed artifact MUST inherit MOTW ZoneId=3 even when new path has no ADS');
    assert.equal(renamed1.motwZoneId, 3);
    assert.equal(renamed1.tainted, true, 'renamed artifact MUST remain tainted');
    assert.equal(renamed1.origin, 'https://untrusted-vendor.example', 'renamed artifact MUST preserve origin');
    assert.equal(renamed1.sourceLane, 'browser_cdp');
    assert.equal(renamed1.label, 'Invoice');

    // Second hop rename via $artifact:<id> ref & standalone helper keeps root lineage + MOTW ZoneId=3
    const renamed2 = renameArtifact({
      bridge,
      artifactId: renamed1.ref,
      newName: 'invoice_final.pdf',
      sessionId: 'sess-rename',
    });
    assert.equal(renamed2.basename, 'invoice_final.pdf');
    assert.equal(renamed2.parentArtifactId, renamed1.id);
    assert.equal(renamed2.rootArtifactId, origRec.id);
    assert.equal(renamed2.motwZone, 3);
    assert.equal(renamed2.tainted, true);
    assert.equal(renamed2.origin, 'https://untrusted-vendor.example');

    // Cold reload from artifacts.json still preserves MOTW=3 & tainted=true & origin
    const reloadedBridge = createArtifactBridge({ controlDir, allowedRoots: [dir] });
    const reloadedRec = reloadedBridge.getArtifact(renamed2.id, { sessionId: 'sess-rename' });
    assert.equal(reloadedRec?.motwZone, 3);
    assert.equal(reloadedRec?.tainted, true);
    assert.equal(reloadedRec?.origin, 'https://untrusted-vendor.example');

    // Existing sibling target rejected when overwrite: false (default)
    const existingSibling = path.join(dir, 'existing_target.pdf');
    writeFileSync(existingSibling, '%PDF-1.7 existing sibling\n', 'utf8');
    assertThrowsCode(
      () => bridge.renameArtifact({
        artifactId: renamed2.id,
        newName: 'existing_target.pdf',
        overwrite: false,
        sessionId: 'sess-rename',
      }),
      ARTIFACT_ERROR_CODES.ALREADY_EXISTS,
      'overwrite:false must reject existing sibling',
    );

    // Explicit overwrite: true replaces regular sibling file while preserving taint
    const overwritten = bridge.renameArtifact({
      artifactId: renamed2.id,
      newName: 'existing_target.pdf',
      overwrite: true,
      sessionId: 'sess-rename',
    });
    assert.equal(overwritten.basename, 'existing_target.pdf');
    assert.equal(overwritten.motwZone, 3);
    assert.equal(overwritten.tainted, true);
    assert.equal(overwritten.origin, 'https://untrusted-vendor.example');
    assert.equal(readFileSync(existingSibling, 'utf8'), '%PDF-1.7 tainted internet invoice\n');

    // Unscoped single-bridge registerArtifact + object-style renameArtifact without explicit sessionId
    const unscopedFile = path.join(dir, 'unscoped_note.txt');
    writeFileSync(unscopedFile, 'unscoped body', 'utf8');
    const unscopedRec = bridge.registerArtifact({
      filePath: unscopedFile,
      motwZoneId: 4,
      origin: 'https://restricted.example',
    });
    const unscopedRenamed = bridge.renameArtifact({
      artifactId: unscopedRec.id,
      newName: 'unscoped_renamed.txt',
    });
    assert.equal(unscopedRenamed.basename, 'unscoped_renamed.txt');
    assert.equal(unscopedRenamed.motwZone, 4);
    assert.equal(unscopedRenamed.tainted, true);
    assert.equal(unscopedRenamed.origin, 'https://restricted.example');
  });

  test('renameArtifact strictly rejects traversal, separators, NTFS ADS, reserved Windows device names, and executables', () => {
    const dir = path.join(tempRoot, 'rename-rejects');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'safe_doc.txt');
    writeFileSync(file, 'safe content', 'utf8');

    const bridge = createArtifactBridge({ allowedRoots: [dir] });
    const rec = bridge.registerArtifact({
      filePath: file,
      source: 'desktop_file',
      sessionId: 'sess-reject',
    });

    // Traversal, separators, illegal filename chars, trailing dots/spaces
    const invalidNames = [
      '',
      '   ',
      '.',
      '..',
      '../escape.txt',
      '..\\escape.txt',
      'sub/nested.txt',
      'sub\\nested.txt',
      'a..b.txt',
      'report.txt.',
      'report.txt ',
      'bad<name>.txt',
      'bad|name.txt',
      'bad?name.txt',
      'bad*name.txt',
      'bad"name.txt',
      'ctrl\x07name.txt',
    ];
    for (const bad of invalidNames) {
      assertThrowsCode(
        () => bridge.renameArtifact({ artifactId: rec.id, newName: bad, sessionId: 'sess-reject' }),
        ARTIFACT_ERROR_CODES.INVALID_PATH,
        `must reject invalid basename ${JSON.stringify(bad)}`,
      );
    }

    // Reserved Windows device names (bare & with extensions, mixed case)
    const reservedDeviceNames = [
      'CON', 'con', 'CON.txt', 'con.pdf',
      'PRN', 'prn.docx',
      'AUX', 'Aux.csv',
      'NUL', 'nul.txt',
      'COM1', 'com9.txt',
      'LPT1', 'lpt9.pdf',
    ];
    for (const devName of reservedDeviceNames) {
      assertThrowsCode(
        () => bridge.renameArtifact({ artifactId: rec.id, newName: devName, sessionId: 'sess-reject' }),
        ARTIFACT_ERROR_CODES.INVALID_PATH,
        `must reject Windows reserved device name ${devName}`,
      );
    }

    // NTFS ADS streams
    for (const adsName of ['safe_doc.txt:evil.exe', 'safe_doc.txt:Zone.Identifier', 'file:stream']) {
      assertThrowsCode(
        () => bridge.renameArtifact({ artifactId: rec.id, newName: adsName, sessionId: 'sess-reject' }),
        ARTIFACT_ERROR_CODES.NTFS_ADS_FORBIDDEN,
        `must reject NTFS ADS basename ${adsName}`,
      );
    }

    // Executable/macro & temp extensions
    for (const exeName of ['payload.exe', 'macro.xlsm', 'script.ps1', 'driver.sys']) {
      assertThrowsCode(
        () => bridge.renameArtifact({ artifactId: rec.id, newName: exeName, sessionId: 'sess-reject' }),
        ARTIFACT_ERROR_CODES.EXECUTABLE_FORBIDDEN,
        `must reject executable rename ${exeName}`,
      );
    }
    for (const tmpName of ['partial.crdownload', 'partial.tmp', 'partial.part']) {
      assertThrowsCode(
        () => bridge.renameArtifact({ artifactId: rec.id, newName: tmpName, sessionId: 'sess-reject' }),
        ARTIFACT_ERROR_CODES.TEMP_EXTENSION_FORBIDDEN,
        `must reject temp rename ${tmpName}`,
      );
    }

    // Cross-session rename denied
    assertThrowsCode(
      () => bridge.renameArtifact({ artifactId: rec.id, newName: 'stolen.txt', sessionId: 'sess-other' }),
      ARTIFACT_ERROR_CODES.SESSION_MISMATCH,
      'cross-session rename must fail closed',
    );
    assert.equal(existsSync(file), true, 'rejected renames must leave original file untouched');
  });

  // ==========================================================================
  // 3. OneDrive / Cloud Placeholder Recall Guard (WCU_ARTIFACT_CLOUD_PLACEHOLDER)
  // ==========================================================================
  test('OneDrive Cloud Placeholder Guard fails fast with WCU_ARTIFACT_CLOUD_PLACEHOLDER and ZERO file opens/reads', () => {
    assert.equal(ARTIFACT_ERROR_CODES.CLOUD_PLACEHOLDER, 'WCU_ARTIFACT_CLOUD_PLACEHOLDER');
    assert.equal(CLOUD_PLACEHOLDER_ERROR_CODE, 'WCU_ARTIFACT_CLOUD_PLACEHOLDER');
    assert.equal(WIN32_FILE_ATTRIBUTE_FLAGS.RECALL_ON_DATA_ACCESS, 0x00400000);
    assert.equal(WIN32_FILE_ATTRIBUTE_FLAGS.RECALL_ON_OPEN, 0x00040000);
    assert.equal(WIN32_FILE_ATTRIBUTE_FLAGS.OFFLINE, 0x00001000);

    const cloudDir = path.join(tempRoot, 'OneDrive-Cloud');
    mkdirSync(cloudDir, { recursive: true });
    const placeholderFile = path.join(cloudDir, 'budget_cloud_only.xlsx');
    writeFileSync(placeholderFile, 'placeholder-stub-bytes', 'utf8');

    let openCalls = 0;
    let readCalls = 0;
    let currentAttr = WIN32_FILE_ATTRIBUTE_FLAGS.RECALL_ON_DATA_ACCESS | WIN32_FILE_ATTRIBUTE_FLAGS.OFFLINE;
    const spyFsOps = {
      lstatSync: (p) => lstatSync(p, { bigint: true }),
      realpathSync: (p) => (realpathSync.native ?? realpathSync)(p),
      openSync: (...args) => {
        openCalls += 1;
        return openSync(...args);
      },
      readSync: (...args) => {
        readCalls += 1;
        return readSync(...args);
      },
    };

    const bridge = createArtifactBridge({
      allowedRoots: [cloudDir],
      fsOps: spyFsOps,
      readFileAttributes: () => currentAttr,
    });

    // 3a. FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS (0x00400000) -> immediate fail-fast, 0 opens/reads
    const errDataAccess = assertThrowsCode(
      () => bridge.registerArtifact({
        filePath: placeholderFile,
        source: 'desktop_file',
        sessionId: 'sess-cloud',
      }),
      ARTIFACT_ERROR_CODES.CLOUD_PLACEHOLDER,
      'RECALL_ON_DATA_ACCESS must fail fast',
    );
    assert.equal(openCalls, 0, 'openSync must NEVER be called on unhydrated cloud placeholder');
    assert.equal(readCalls, 0, 'readSync must NEVER be called on unhydrated cloud placeholder');
    assert.ok(errDataAccess.placeholderFlags.includes('FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS'));
    assert.match(errDataAccess.message, /hydrate|download|OneDrive/i);
    assert.match(errDataAccess.recoveryHint, /hydrate|download|Always keep on this device/i);

    // 3b. FILE_ATTRIBUTE_RECALL_ON_OPEN (0x00040000) -> immediate fail-fast, 0 opens/reads
    currentAttr = WIN32_FILE_ATTRIBUTE_FLAGS.RECALL_ON_OPEN;
    const errOpen = assertThrowsCode(
      () => bridge.registerArtifact({
        filePath: placeholderFile,
        source: 'desktop_file',
        sessionId: 'sess-cloud',
      }),
      ARTIFACT_ERROR_CODES.CLOUD_PLACEHOLDER,
      'RECALL_ON_OPEN must fail fast',
    );
    assert.equal(openCalls, 0);
    assert.equal(readCalls, 0);
    assert.ok(errOpen.placeholderFlags.includes('FILE_ATTRIBUTE_RECALL_ON_OPEN'));

    // 3c. FILE_ATTRIBUTE_OFFLINE (0x00001000) without PINNED -> fail-fast
    currentAttr = WIN32_FILE_ATTRIBUTE_FLAGS.OFFLINE;
    assertThrowsCode(
      () => bridge.registerArtifact({
        filePath: placeholderFile,
        source: 'desktop_file',
        sessionId: 'sess-cloud',
      }),
      ARTIFACT_ERROR_CODES.CLOUD_PLACEHOLDER,
      'unpinned OFFLINE must fail fast',
    );
    assert.equal(openCalls, 0);

    // 3d. snapshotFileSignature returns non-throwing structured cloud placeholder error
    currentAttr = WIN32_FILE_ATTRIBUTE_FLAGS.RECALL_ON_DATA_ACCESS;
    const snapBlocked = snapshotFileSignature(placeholderFile, {
      allowedRoots: [cloudDir],
      fsOps: spyFsOps,
      readFileAttributes: () => currentAttr,
    });
    assert.equal(snapBlocked.exists, true);
    assert.equal(snapBlocked.valid, false);
    assert.equal(snapBlocked.isCloudPlaceholder, true);
    assert.equal(snapBlocked.errorCode, ARTIFACT_ERROR_CODES.CLOUD_PLACEHOLDER);
    assert.equal(openCalls, 0);

    // 3e. Locally hydrated file (ARCHIVE | PINNED = 0x00080020) registers cleanly!
    currentAttr = 0x00000020 | WIN32_FILE_ATTRIBUTE_FLAGS.PINNED;
    const hydratedRec = bridge.registerArtifact({
      filePath: placeholderFile,
      source: 'desktop_file',
      sessionId: 'sess-cloud',
    });
    assert.equal(hydratedRec.basename, 'budget_cloud_only.xlsx');
    assert.ok(openCalls >= 1, 'hydrated file should be hashed normally');

    // 3f. If file later becomes dehydrated ("Free up space" -> RECALL_ON_DATA_ACCESS),
    //     resolveArtifactRef, reverifyArtifact, and renameArtifact ALL fail fast with 0 extra reads!
    const opensBeforeDehydrate = openCalls;
    const readsBeforeDehydrate = readCalls;
    currentAttr = WIN32_FILE_ATTRIBUTE_FLAGS.RECALL_ON_DATA_ACCESS | WIN32_FILE_ATTRIBUTE_FLAGS.UNPINNED;
    assertThrowsCode(
      () => bridge.resolveArtifactRef(hydratedRec.ref, { sessionId: 'sess-cloud' }),
      ARTIFACT_ERROR_CODES.CLOUD_PLACEHOLDER,
      'resolveArtifactRef must block newly dehydrated placeholder',
    );
    assertThrowsCode(
      () => bridge.reverifyArtifact(hydratedRec.id, { sessionId: 'sess-cloud' }),
      ARTIFACT_ERROR_CODES.CLOUD_PLACEHOLDER,
      'reverifyArtifact must block newly dehydrated placeholder',
    );
    assertThrowsCode(
      () => bridge.renameArtifact({ artifactId: hydratedRec.id, newName: 'moved.xlsx', sessionId: 'sess-cloud' }),
      ARTIFACT_ERROR_CODES.CLOUD_PLACEHOLDER,
      'renameArtifact must block newly dehydrated placeholder',
    );
    assert.equal(openCalls, opensBeforeDehydrate, 'zero file opens allowed once dehydrated');
    assert.equal(readCalls, readsBeforeDehydrate, 'zero file reads allowed once dehydrated');

    // 3g. inspectCloudPlaceholderAttributes supports hook object `{ locallyHydrated: true }`, stat fallback, and native Win32 mock
    const hydratedObj = inspectCloudPlaceholderAttributes(placeholderFile, {
      readFileAttributes: () => ({ attributes: WIN32_FILE_ATTRIBUTE_FLAGS.RECALL_ON_DATA_ACCESS, locallyHydrated: true }),
    });
    assert.equal(hydratedObj.isCloudPlaceholder, false);
    assert.equal(hydratedObj.locallyHydrated, true);

    const fromStat = inspectCloudPlaceholderAttributes(placeholderFile, {
      stat: { fileAttributes: WIN32_FILE_ATTRIBUTE_FLAGS.RECALL_ON_DATA_ACCESS },
    });
    assert.equal(fromStat.isCloudPlaceholder, true);
    assert.equal(fromStat.source, 'stat');

    const fromMockNative = inspectCloudPlaceholderAttributes('C:\\Users\\Alice\\OneDrive\\report.docx', {
      platform: 'win32',
      env: { OneDrive: 'C:\\Users\\Alice\\OneDrive' },
      _execFileSync: () => String(0x00401020), // RECALL_ON_DATA_ACCESS | OFFLINE | ARCHIVE
    });
    assert.equal(fromMockNative.isCloudPlaceholder, true);
    assert.equal(fromMockNative.source, 'win32_native');
    assert.equal(fromMockNative.recallOnDataAccess, true);
  });

  test('R2 P2-2: Cloud placeholder check executes BEFORE lstatSync/realpathSync/openSync (zero hydration on RECALL_ON_OPEN) and covers real non-OneDrive Windows paths', () => {
    const rawDir = path.join(tempRoot, 'plain-local-sync');
    mkdirSync(rawDir, { recursive: true });
    const dir = (realpathSync.native ?? realpathSync)(rawDir);
    const recallFile = path.join(dir, 'recall_on_open.xlsx');
    const hydratedSrc = path.join(dir, 'hydrated_src.xlsx');
    const recallDest = path.join(dir, 'recall_dest.xlsx');
    writeFileSync(recallFile, 'stub-recall-on-open', 'utf8');
    writeFileSync(hydratedSrc, 'hydrated-source-body', 'utf8');
    writeFileSync(recallDest, 'stub-dest-recall-on-open', 'utf8');

    const norm = p => path.resolve(p).toLowerCase();
    const counts = { lstat: new Map(), realpath: new Map(), open: new Map(), read: 0 };
    const bump = (map, p) => map.set(norm(p), (map.get(norm(p)) ?? 0) + 1);
    const getCount = (map, p) => map.get(norm(p)) ?? 0;

    const strictSpyFsOps = {
      lstatSync: (p) => {
        bump(counts.lstat, p);
        return lstatSync(p, { bigint: true });
      },
      realpathSync: (p) => {
        bump(counts.realpath, p);
        return (realpathSync.native ?? realpathSync)(p);
      },
      openSync: (p, ...rest) => {
        bump(counts.open, p);
        return openSync(p, ...rest);
      },
      readSync: (...args) => {
        counts.read += 1;
        return readSync(...args);
      },
    };

    let attrMap = new Map([
      [norm(recallFile), WIN32_FILE_ATTRIBUTE_FLAGS.RECALL_ON_OPEN],
      [norm(hydratedSrc), 0x00000020 | WIN32_FILE_ATTRIBUTE_FLAGS.PINNED],
      [norm(recallDest), WIN32_FILE_ATTRIBUTE_FLAGS.RECALL_ON_OPEN],
    ]);

    const bridge = createArtifactBridge({
      allowedRoots: [dir],
      fsOps: strictSpyFsOps,
      readFileAttributes: (p) => attrMap.get(norm(p)) ?? 0x00000020,
    });

    // 1. registerArtifact on RECALL_ON_OPEN -> 0 lstatSync, 0 realpathSync, 0 openSync, 0 readSync
    assertThrowsCode(
      () => bridge.registerArtifact({ filePath: recallFile, source: 'desktop_file', sessionId: 'sess-p22' }),
      ARTIFACT_ERROR_CODES.CLOUD_PLACEHOLDER,
      'registerArtifact must reject RECALL_ON_OPEN before lstatSync',
    );
    assert.equal(getCount(counts.lstat, recallFile), 0, 'lstatSync must NOT be called before cloud check on registerArtifact');
    assert.equal(getCount(counts.realpath, recallFile), 0, 'realpathSync must NOT be called before cloud check on registerArtifact');
    assert.equal(getCount(counts.open, recallFile), 0, 'openSync must NOT be called before cloud check on registerArtifact');
    assert.equal(counts.read, 0);

    // 2. snapshotFileSignature on RECALL_ON_OPEN -> 0 lstatSync, 0 realpathSync, 0 openSync
    const snap = snapshotFileSignature(recallFile, {
      allowedRoots: [dir],
      fsOps: strictSpyFsOps,
      readFileAttributes: (p) => attrMap.get(norm(p)) ?? 0x00000020,
    });
    assert.equal(snap.isCloudPlaceholder, true);
    assert.equal(snap.errorCode, ARTIFACT_ERROR_CODES.CLOUD_PLACEHOLDER);
    assert.equal(getCount(counts.lstat, recallFile), 0, 'lstatSync must NOT be called before cloud check on snapshotFileSignature');
    assert.equal(getCount(counts.realpath, recallFile), 0);
    assert.equal(getCount(counts.open, recallFile), 0);

    // 3. Register hydrated source, then dehydrate it -> resolveArtifactRef, reverifyArtifact, renameArtifact MUST NOT call lstatSync
    const srcRec = bridge.registerArtifact({ filePath: hydratedSrc, source: 'desktop_file', sessionId: 'sess-p22' });
    const lstatBefore = getCount(counts.lstat, hydratedSrc);
    const realBefore = getCount(counts.realpath, hydratedSrc);
    const openBefore = getCount(counts.open, hydratedSrc);

    // 3a. Hydrated source renamed onto RECALL_ON_OPEN destination (overwrite: true) -> 0 lstatSync on recallDest!
    assertThrowsCode(
      () => bridge.renameArtifact({
        artifactId: srcRec.id,
        newName: 'recall_dest.xlsx',
        overwrite: true,
        sessionId: 'sess-p22',
      }),
      ARTIFACT_ERROR_CODES.CLOUD_PLACEHOLDER,
      'renameArtifact must reject RECALL_ON_OPEN destination before lstatSync',
    );
    assert.equal(getCount(counts.lstat, recallDest), 0, 'lstatSync must NOT touch RECALL_ON_OPEN rename targetPath');
    assert.equal(getCount(counts.realpath, recallDest), 0);
    assert.equal(getCount(counts.open, recallDest), 0);

    // 3b. Now dehydrate hydratedSrc -> resolveArtifactRef, reverifyArtifact, renameArtifact all fail with 0 new lstat/realpath/open
    attrMap.set(norm(hydratedSrc), WIN32_FILE_ATTRIBUTE_FLAGS.RECALL_ON_OPEN);
    const lstatAfterDestTest = getCount(counts.lstat, hydratedSrc);
    const realAfterDestTest = getCount(counts.realpath, hydratedSrc);
    const openAfterDestTest = getCount(counts.open, hydratedSrc);
    assert.ok(lstatAfterDestTest > lstatBefore && realAfterDestTest > realBefore && openAfterDestTest > openBefore);

    assertThrowsCode(
      () => bridge.resolveArtifactRef(srcRec.ref, { sessionId: 'sess-p22' }),
      ARTIFACT_ERROR_CODES.CLOUD_PLACEHOLDER,
      'resolveArtifactRef must reject RECALL_ON_OPEN before lstatSync',
    );
    assertThrowsCode(
      () => bridge.reverifyArtifact(srcRec.id, { sessionId: 'sess-p22' }),
      ARTIFACT_ERROR_CODES.CLOUD_PLACEHOLDER,
      'reverifyArtifact must reject RECALL_ON_OPEN before lstatSync',
    );
    assertThrowsCode(
      () => bridge.renameArtifact({ artifactId: srcRec.id, newName: 'renamed_out.xlsx', sessionId: 'sess-p22' }),
      ARTIFACT_ERROR_CODES.CLOUD_PLACEHOLDER,
      'renameArtifact must reject RECALL_ON_OPEN source before lstatSync',
    );
    assert.equal(getCount(counts.lstat, hydratedSrc), lstatAfterDestTest, '0 extra lstatSync calls after source dehydrated');
    assert.equal(getCount(counts.realpath, hydratedSrc), realAfterDestTest, '0 extra realpathSync calls after source dehydrated');
    assert.equal(getCount(counts.open, hydratedSrc), openAfterDestTest, '0 extra openSync calls after source dehydrated');

    // 4. Native Win32 fast-path behavior: non-Windows skips native; forceNativeCheck & non-OneDrive mock native work; hook bypasses native
    let nativeInvocations = 0;
    const nonWin = inspectCloudPlaceholderAttributes('D:\\Work\\plain.xlsx', {
      platform: 'linux',
      forceNativeCheck: true,
      _execFileSync: () => {
        nativeInvocations += 1;
        return String(WIN32_FILE_ATTRIBUTE_FLAGS.RECALL_ON_OPEN);
      },
    });
    assert.equal(nonWin.isCloudPlaceholder, false);
    assert.equal(nativeInvocations, 0, 'non-Windows platform must skip native Win32 query');

    const hookedFastPath = inspectCloudPlaceholderAttributes('D:\\Work\\plain.xlsx', {
      platform: 'win32',
      forceNativeCheck: true,
      readFileAttributes: () => 0x00000020,
      _execFileSync: () => {
        nativeInvocations += 1;
        return String(WIN32_FILE_ATTRIBUTE_FLAGS.RECALL_ON_OPEN);
      },
    });
    assert.equal(hookedFastPath.isCloudPlaceholder, false);
    assert.equal(hookedFastPath.source, 'hook');
    assert.equal(nativeInvocations, 0, 'readFileAttributes hook must short-circuit native Win32 query');

    const nonOneDriveNative = inspectCloudPlaceholderAttributes('D:\\Work\\custom_sync\\deck.pptx', {
      platform: 'win32',
      env: {},
      forceNativeCheck: true,
      _execFileSync: () => {
        nativeInvocations += 1;
        return String(WIN32_FILE_ATTRIBUTE_FLAGS.RECALL_ON_OPEN);
      },
    });
    assert.equal(nonOneDriveNative.isCloudPlaceholder, true);
    assert.equal(nonOneDriveNative.recallOnOpen, true);
    assert.equal(nonOneDriveNative.source, 'win32_native');
    assert.equal(nativeInvocations, 1);

    // 5. Real Windows non-OneDrive existing file with OFFLINE attribute (attrib +O): caught natively BEFORE lstatSync!
    if (process.platform === 'win32') {
      const realOffline = path.join(dir, 'real_offline_non_onedrive.txt');
      writeFileSync(realOffline, 'offline-body', 'utf8');
      let appliedOffline = false;
      try {
        execFileSync('attrib.exe', ['+O', realOffline], { windowsHide: true, stdio: 'ignore' });
        appliedOffline = true;
      } catch {
        // Filesystem does not support +O attribute
      }
      if (appliedOffline) {
        try {
          const nativeBridge = createArtifactBridge({
            allowedRoots: [dir],
            env: { OneDrive: dir }, // Cloud-synced root triggers native Win32 check BEFORE lstatSync without slowing local files
            fsOps: strictSpyFsOps,
          });
          assertThrowsCode(
            () => nativeBridge.registerArtifact({ filePath: realOffline, sessionId: 'sess-real-offline' }),
            ARTIFACT_ERROR_CODES.CLOUD_PLACEHOLDER,
            'real cloud-root OFFLINE file must be blocked natively before lstatSync',
          );
          assert.equal(getCount(counts.lstat, realOffline), 0, 'real OFFLINE file must not call lstatSync');
          assert.equal(getCount(counts.open, realOffline), 0, 'real OFFLINE file must not call openSync');
          // Also verify explicit forceNativeCheck catches non-OneDrive OFFLINE file directly
          const forcedRes = inspectCloudPlaceholderAttributes(realOffline, {
            platform: 'win32',
            env: {},
            forceNativeCheck: true,
          });
          assert.equal(forcedRes.isCloudPlaceholder, true);
          assert.equal(forcedRes.offline, true);
          assert.equal(forcedRes.source, 'win32_native');
        } finally {
          try {
            execFileSync('attrib.exe', ['-O', realOffline], { windowsHide: true, stdio: 'ignore' });
          } catch {}
        }
      }
    }
  });

  // ==========================================================================
  // 4. buildSaveAsCandidatePaths & Save As resolution wiring
  // ==========================================================================
  test('buildSaveAsCandidatePaths handles English & Chinese .xlsx/.txt/.docx/.pdf filters and preserves existing extensions', () => {
    const base = 'C:\\Users\\Alice\\Documents\\report';

    // English filters
    assert.deepEqual(
      buildSaveAsCandidatePaths(base, 'Excel Workbook (*.xlsx)'),
      [base, `${base}.xlsx`],
    );
    assert.deepEqual(
      buildSaveAsCandidatePaths(base, 'Text Documents (*.txt)'),
      [base, `${base}.txt`],
    );
    assert.deepEqual(
      buildSaveAsCandidatePaths(base, 'Word Document (*.docx)'),
      [base, `${base}.docx`],
    );
    assert.deepEqual(
      buildSaveAsCandidatePaths(base, 'PDF (*.pdf)'),
      [base, `${base}.pdf`],
    );
    assert.deepEqual(
      buildSaveAsCandidatePaths(base, 'Webpage (*.html; *.htm)'),
      [base, `${base}.html`, `${base}.htm`],
    );

    // Chinese filters (both ASCII and fullwidth parentheses)
    assert.deepEqual(
      buildSaveAsCandidatePaths(base, 'Excel 工作簿 (*.xlsx)'),
      [base, `${base}.xlsx`],
    );
    assert.deepEqual(
      buildSaveAsCandidatePaths(base, 'Excel 工作簿（*.xlsx）'),
      [base, `${base}.xlsx`],
    );
    assert.deepEqual(
      buildSaveAsCandidatePaths(base, '文本文档 (*.txt)'),
      [base, `${base}.txt`],
    );
    assert.deepEqual(
      buildSaveAsCandidatePaths(base, '纯文本文档（*.txt）'),
      [base, `${base}.txt`],
    );
    assert.deepEqual(
      buildSaveAsCandidatePaths(base, 'Word 文档 (*.docx)'),
      [base, `${base}.docx`],
    );
    assert.deepEqual(
      buildSaveAsCandidatePaths(base, 'Word 文档（*.docx）'),
      [base, `${base}.docx`],
    );
    assert.deepEqual(
      buildSaveAsCandidatePaths(base, 'PDF 文件 (*.pdf)'),
      [base, `${base}.pdf`],
    );
    assert.deepEqual(
      buildSaveAsCandidatePaths(base, 'PDF 文档（*.pdf）'),
      [base, `${base}.pdf`],
    );

    // Relative bare filename & baseDirectory resolution
    assert.deepEqual(
      buildSaveAsCandidatePaths('report', 'Excel Workbook (*.xlsx)'),
      ['report', 'report.xlsx'],
    );
    assert.deepEqual(
      buildSaveAsCandidatePaths('report', 'Word 文档（*.docx）', { baseDirectory: 'C:\\Users\\Alice\\Documents' }),
      ['C:\\Users\\Alice\\Documents\\report', 'C:\\Users\\Alice\\Documents\\report.docx'],
    );

    // Numeric dot version suffix still gets auto-extension
    assert.deepEqual(
      buildSaveAsCandidatePaths('C:\\Users\\Alice\\Documents\\Q4.2026', 'Excel Workbook (*.xlsx)'),
      ['C:\\Users\\Alice\\Documents\\Q4.2026', 'C:\\Users\\Alice\\Documents\\Q4.2026.xlsx'],
    );

    // Existing-extension preservation (never doubles .xlsx.xlsx or .pdf.xlsx)
    assert.deepEqual(
      buildSaveAsCandidatePaths(`${base}.xlsx`, 'Excel Workbook (*.xlsx)'),
      [`${base}.xlsx`],
    );
    assert.deepEqual(
      buildSaveAsCandidatePaths(`${base}.txt`, 'Text Documents (*.txt)'),
      [`${base}.txt`],
    );
    assert.deepEqual(
      buildSaveAsCandidatePaths(`${base}.docx`, 'Word 文档 (*.docx)'),
      [`${base}.docx`],
    );
    assert.deepEqual(
      buildSaveAsCandidatePaths(`${base}.pdf`, 'PDF (*.pdf)'),
      [`${base}.pdf`],
    );
    assert.deepEqual(
      buildSaveAsCandidatePaths(`${base}.csv`, 'Excel Workbook (*.xlsx)'),
      [`${base}.csv`],
    );

    // Catch-all *.* & quoted literal suppress auto-extension
    assert.deepEqual(buildSaveAsCandidatePaths(base, 'All Files (*.*)'), [base]);
    assert.deepEqual(buildSaveAsCandidatePaths(base, '所有文件（*.*）'), [base]);
    assert.deepEqual(buildSaveAsCandidatePaths('"report"', 'Text Documents (*.txt)'), ['report']);

    // Executable/macro extension blocked from auto-extension by default
    assert.deepEqual(parseFileTypeExtensions('Excel Macro-Enabled Workbook (*.xlsm)'), []);
    assert.deepEqual(
      buildSaveAsCandidatePaths(base, 'Excel Macro-Enabled Workbook (*.xlsm)'),
      [base],
    );
  });

  test('Save As candidate snapshots wire into validateNativeDialogPath, resolveSaveAsCandidateSnapshot, classifyOsDialogWindow, and ActiveModalRelay', () => {
    const saveDir = path.join(tempRoot, 'save-candidates');
    mkdirSync(saveDir, { recursive: true });
    const typedPath = path.join(saveDir, 'monthly_report');
    const actualSavedPath = `${typedPath}.xlsx`;
    // Simulate Excel auto-appending .xlsx when agent typed "monthly_report"
    writeFileSync(actualSavedPath, 'PK-xlsx-bytes', 'utf8');

    // 4a. validateNativeDialogPath attaches verified Save As candidates and blocks macro-only filter
    const valOk = validateNativeDialogPath(typedPath, {
      mode: 'save',
      allowedRoots: [saveDir],
      fileTypeComboText: 'Excel Workbook (*.xlsx)',
    });
    assert.equal(valOk.ok, true);
    assert.deepEqual(valOk.autoExtensions, ['.xlsx']);
    assert.equal(valOk.candidatePaths.length, 2);
    assert.equal(valOk.candidatePaths[0].toLowerCase(), path.win32.resolve(typedPath).toLowerCase());
    assert.equal(valOk.candidatePaths[1].toLowerCase(), path.win32.resolve(actualSavedPath).toLowerCase());

    const valMacroBlocked = validateNativeDialogPath(typedPath, {
      mode: 'save',
      allowedRoots: [saveDir],
      fileTypeComboText: 'Excel Macro-Enabled Workbook (*.xlsm)',
    });
    assert.equal(valMacroBlocked.ok, false);
    assert.equal(valMacroBlocked.code, NATIVE_DIALOG_PATH_DENIED_CODE);
    assert.equal(valMacroBlocked.reason, 'executable_extension_blocked');

    // 4b. resolveSaveAsCandidateSnapshot eliminates false "file not found" after Save As!
    const snapshot = resolveSaveAsCandidateSnapshot('monthly_report', 'Excel 工作簿（*.xlsx）', {
      baseDirectory: saveDir,
      allowedRoots: [saveDir],
    });
    assert.equal(snapshot.ok, true);
    assert.equal(snapshot.candidatePaths.length, 2);
    assert.equal(snapshot.existingCandidates.length, 1);
    assert.equal(
      snapshot.resolvedSavedPath.toLowerCase(),
      (realpathSync.native ?? realpathSync)(actualSavedPath).toLowerCase(),
    );

    // 4c. classifyOsDialogWindow extracts fileTypeComboText & saveAsCandidatePaths on #32770 file_save
    const saveCls = classifyOsDialogWindow(
      { className: '#32770', title: '另存为', processName: 'EXCEL.EXE' },
      [
        { className: 'Edit', controlType: 'Edit', controlId: 1001, parentAutomationId: 'FileNameControlHost', name: '文件名(N):', value: 'monthly_report' },
        { className: 'ComboBox', controlType: 'ComboBox', automationId: 'FileTypeControlHost', name: '保存类型(T):', value: 'Excel 工作簿 (*.xlsx)' },
        { className: 'Button', controlType: 'Button', controlId: 1, name: '保存(S)' },
        { className: 'Button', controlType: 'Button', controlId: 2, name: '取消' },
      ],
    );
    assert.equal(saveCls.kind, 'file_save');
    assert.deepEqual(saveCls.recommendedControls, {
      filenameInputId: '1001',
      confirmButtonId: '1',
      cancelButtonId: '2',
    });
    assert.equal(saveCls.fileTypeComboText, 'Excel 工作簿 (*.xlsx)');
    assert.deepEqual(saveCls.saveAsCandidatePaths, ['monthly_report', 'monthly_report.xlsx']);
    assert.equal(saveCls.matchedControls.fileTypeCombo.automationId, 'FileTypeControlHost');

    // 4d. ActiveModalRelay tracks Save As candidate paths on registerModal & updateSaveCandidates
    const relay = createActiveModalRelay();
    const modal = relay.registerModal({
      dialogHandle: 0x9100,
      dialogKind: 'file_save',
      dialogTitle: 'Save As',
      browserTab: 't1',
      sessionId: 'sess-save',
      rawSavePath: typedPath,
      fileTypeComboText: 'PDF (*.pdf)',
    });
    assert.equal(modal.fileTypeComboText, 'PDF (*.pdf)');
    assert.equal(modal.saveCandidatePaths.length, 2);
    assert.ok(modal.saveCandidatePaths[1].endsWith('.pdf'));

    relay.updateSaveCandidates({
      dialogHandle: 0x9100,
      rawPath: typedPath,
      fileTypeComboText: 'Excel Workbook (*.xlsx)',
    });
    const tracked = relay.getSaveCandidatePaths(0x9100);
    assert.equal(tracked.length, 2);
    assert.ok(tracked[1].endsWith('.xlsx'));
  });

  // ==========================================================================
  // 5. Confirm Save As / 确认另存为 child-modal immediate handoff
  // ==========================================================================
  test('Confirm Save As / 确认另存为 child modals classify with dialogKind:overwrite_confirm and immediate human handoff metadata', () => {
    // OS_DIALOG_KINDS contract remains untouched
    assert.deepEqual(OS_DIALOG_KINDS, ['file_open', 'file_save', 'confirm_overwrite', 'confirm_exit', 'external_protocol', 'print_dialog']);

    // 5a. English Windows #32770 Confirm Save As child modal
    const enModal = classifyOsDialogWindow(
      {
        className: '#32770',
        title: 'Confirm Save As',
        processName: 'EXCEL.EXE',
        ownerClassName: '#32770',
        ownerWindowHandle: 0x7001,
      },
      [
        { controlType: 'Text', name: 'report.xlsx already exists. Do you want to replace it?' },
        { controlType: 'Button', automationId: 'CommandButton_6', name: '&Yes' },
        { controlType: 'Button', automationId: 'CommandButton_7', name: '&No' },
      ],
    );
    assert.equal(enModal.kind, 'confirm_overwrite');
    assert.equal(enModal.dialogKind, 'overwrite_confirm');
    assert.equal(enModal.isModal, true);
    assert.equal(enModal.isChildModal, true);
    assert.equal(enModal.requiresHumanHandoff, true);
    assert.equal(enModal.requiresHumanConfirmation, true);
    assert.equal(enModal.immediateHandoff, true);
    assert.equal(enModal.handoffMetadata.immediate, true);
    assert.equal(enModal.handoffMetadata.dialogKind, 'overwrite_confirm');
    assert.equal(enModal.handoffMetadata.canonicalKind, 'confirm_overwrite');
    assert.equal(enModal.handoffMetadata.requiresHumanConfirmation, true);
    assert.equal(enModal.handoffMetadata.ownerWindowHandle, 0x7001);
    assert.equal(enModal.recommendedControls.confirmButtonId, null);
    assert.equal(enModal.recommendedControls.cancelButtonId, 'CommandButton_7');

    // 5b. Chinese 确认另存为 child modal with 是(Y)/否(N)
    const zhModal = classifyOsDialogWindow(
      {
        className: '#32770',
        title: '确认另存为',
        processName: 'WINWORD.EXE',
        ownerKind: 'file_save',
        ownerWindowHandle: 0x7002,
      },
      [
        { controlType: 'Text', name: '季度报告.docx 已存在。要替换它吗？' },
        { controlType: 'Button', controlId: 6, name: '是(Y)' },
        { controlType: 'Button', controlId: 7, name: '否(N)' },
      ],
    );
    assert.equal(zhModal.kind, 'confirm_overwrite');
    assert.equal(zhModal.dialogKind, 'overwrite_confirm');
    assert.equal(zhModal.requiresHumanConfirmation, true);
    assert.equal(zhModal.immediateHandoff, true);
    assert.equal(zhModal.isChildModal, true);
    assert.equal(zhModal.matchedControls.overwriteConfirmButton.controlId, '6');

    // 5c. Generic title with "already exists" / "已存在" body + Yes/No / 是/否 buttons
    const bodyOnlyZh = classifyOsDialogWindow(
      {
        className: '#32770',
        title: '提示',
        ownerWindowHandle: 0x7003,
      },
      [
        { controlType: 'Text', name: 'summary.pdf 已存在' },
        { controlType: 'Button', name: '是' },
        { controlType: 'Button', name: '否' },
      ],
    );
    assert.equal(bodyOnlyZh.kind, 'confirm_overwrite');
    assert.equal(bodyOnlyZh.dialogKind, 'overwrite_confirm');
    assert.equal(bodyOnlyZh.requiresHumanConfirmation, true);

    // 5d. classifySaveDialogButton & classifySaveDialogAction support dialogKind:'overwrite_confirm'
    const btnCls = classifySaveDialogButton(
      { controlType: 'Button', name: 'Yes', automationId: 'CommandButton_6' },
      enModal,
    );
    assert.equal(btnCls.role, 'overwrite_confirm');
    assert.equal(btnCls.requiresHumanHandoff, true);
    assert.equal(btnCls.shouldRegisterArtifact, false);

    const enterCls = classifySaveDialogAction({
      action: 'keypress',
      args: { keys: ['Enter'] },
      dialogClassification: { dialogKind: 'overwrite_confirm' },
    });
    assert.equal(enterCls.role, 'overwrite_confirm');
    assert.equal(enterCls.requiresHumanHandoff, true);

    // 5e. ActiveModalRelay handles dialogKind:'overwrite_confirm' & surfaces immediate handoff
    let fakeNow = 1_765_000_000_000;
    const relay = createActiveModalRelay({ now: () => fakeNow });
    relay.registerModal({
      dialogHandle: 0x7001,
      dialogKind: 'file_save',
      dialogTitle: 'Save As',
      browserTab: 't1',
      browserPid: 8000,
      sessionId: 'sess-ow',
    });
    fakeNow += 100;
    const owEntry = relay.registerModal({
      dialogHandle: 0x7099,
      dialogKind: 'overwrite_confirm',
      dialogTitle: 'Confirm Save As',
      ownerWindowHandle: 0x7001,
      browserTab: 't1',
      browserPid: 8000,
      sessionId: 'sess-ow',
    });
    assert.equal(owEntry.requiresHumanHandoff, true);
    assert.equal(owEntry.requiresHumanConfirmation, true);
    assert.equal(owEntry.immediateHandoff, true);

    const blocked = relay.checkTabWriteBlocked({ browserTab: 't1', browserPid: 8000 });
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.dialogHandle, 0x7099);
    assert.equal(blocked.dialogKind, 'overwrite_confirm');
    assert.equal(blocked.requiresHumanHandoff, true);
    assert.equal(blocked.requiresHumanConfirmation, true);
    assert.equal(blocked.immediateHandoff, true);
    assert.equal(blocked.suggestedAction, 'human_handoff_required');

    const immediate = relay.getImmediateHandoffModal({ parentDialogHandle: 0x7001, sessionId: 'sess-ow' });
    assert.ok(immediate, 'child overwrite modal must surface immediately');
    assert.equal(immediate.handoffRequired, true);
    assert.equal(immediate.immediateHandoff, true);
    assert.equal(immediate.dialogHandle, 0x7099);
    assert.equal(immediate.dialogKind, 'overwrite_confirm');
    assert.equal(immediate.canonicalKind, 'confirm_overwrite');
    assert.equal(immediate.requiresHumanConfirmation, true);
  });

  // ==========================================================================
  // 6. Office Backstage Save As Detection (F12 Shortcut Hint)
  // ==========================================================================
  test('Office Backstage Save As detection identifies Word/Excel/PowerPoint Backstage views and recommends F12', () => {
    // 6a. Word BackstageView + Save As
    const wordBackstage = classifyOsDialogWindow(
      {
        className: 'OpusApp',
        title: 'Document1 - Word',
        processName: 'WINWORD.EXE',
      },
      [
        {
          className: 'NetUIHWND',
          controlType: 'Pane',
          automationId: 'BackstageView',
          name: 'Backstage View',
          children: [
            { controlType: 'TabItem', automationId: 'PlaceTabSaveAs', name: 'Save As' },
            { controlType: 'Button', name: 'Browse' },
            { controlType: 'Text', name: 'OneDrive' },
          ],
        },
      ],
    );
    assert.equal(wordBackstage.officeBackstageDetected, true);
    assert.equal(wordBackstage.recommendedShortcut, 'F12');
    assert.equal(wordBackstage.officeApp, 'word');
    assert.equal(wordBackstage.dialogFlavor, 'office_backstage_save_as');
    assert.equal(wordBackstage.standardWin32, false);
    assert.equal(wordBackstage.kind, 'none');
    assert.equal(wordBackstage.isModal, false);
    assert.equal(wordBackstage.recommendedFlow, OFFICE_BACKSTAGE_F12_GUIDANCE);

    // 6b. Excel Chinese Backstage NetUIHWND + 另存为 + 浏览
    const excelZhBackstage = classifyOsDialogWindow(
      {
        className: 'XLMAIN',
        title: '工作簿1 - Excel',
        processName: 'EXCEL.EXE',
      },
      [
        { className: 'NetUIHWND', controlType: 'Pane', name: '另存为' },
        { controlType: 'Button', name: '浏览' },
        { controlType: 'Text', name: '这台电脑' },
      ],
    );
    assert.equal(excelZhBackstage.officeBackstageDetected, true);
    assert.equal(excelZhBackstage.recommendedShortcut, 'F12');
    assert.equal(excelZhBackstage.officeApp, 'excel');

    // 6c. PowerPoint BackstageView + Save a Copy
    const pptBackstage = classifyOsDialogWindow(
      {
        className: 'PPTFrameClass',
        title: 'Presentation1 - PowerPoint',
        processName: 'POWERPNT.EXE',
      },
      [
        { className: 'BackstageView', controlType: 'Pane', name: 'Save a Copy' },
      ],
    );
    assert.equal(pptBackstage.officeBackstageDetected, true);
    assert.equal(pptBackstage.recommendedShortcut, 'F12');
    assert.equal(pptBackstage.officeApp, 'powerpoint');

    // 6d. Direct NetUIHWND window with Save As / 另存为 title (no #32770)
    const directNetUi = detectOfficeBackstageSaveAs({
      className: 'NetUIHWND',
      title: '另存为',
      processName: 'WINWORD.EXE',
    });
    assert.equal(directNetUi.officeBackstageDetected, true);
    assert.equal(directNetUi.recommendedShortcut, 'F12');
    assert.equal(directNetUi.officeApp, 'word');

    // 6e. False-positive guards!
    // Classic #32770 Save As in Excel MUST classify as file_save, NOT Office Backstage
    const classicExcelSave = classifyOsDialogWindow(
      { className: '#32770', title: 'Save As', processName: 'EXCEL.EXE' },
      [
        { className: 'Edit', controlType: 'Edit', controlId: 1001, parentAutomationId: 'FileNameControlHost', name: 'File name:' },
        { className: 'Button', controlType: 'Button', controlId: 1, name: 'Save' },
        { className: 'Button', controlType: 'Button', controlId: 2, name: 'Cancel' },
      ],
    );
    assert.equal(classicExcelSave.kind, 'file_save');
    assert.notEqual(classicExcelSave.officeBackstageDetected, true);

    // Normal Word editing window with Ribbon NetUIHWND + Document body mentioning "Save As / 另存为"
    const wordNormalEdit = classifyOsDialogWindow(
      { className: 'OpusApp', title: 'Document1 - Word', processName: 'WINWORD.EXE' },
      [
        { className: 'NetUIHWND', controlType: 'Pane', name: 'Ribbon' },
        { controlType: 'Document', name: 'Page 1', value: 'Press Save As or 另存为 in File menu.' },
      ],
    );
    assert.equal(wordNormalEdit.kind, 'none');
    assert.notEqual(wordNormalEdit.officeBackstageDetected, true);

    // Normal Word window whose document filename contains "Save As"
    const wordTitleDoc = classifyOsDialogWindow(
      { className: 'OpusApp', title: 'Save As guide.docx - Word', processName: 'WINWORD.EXE' },
      [
        { className: 'NetUIHWND', controlType: 'Pane', name: 'Ribbon' },
        { controlType: 'Document', name: 'Save As guide.docx', value: 'Draft text' },
      ],
    );
    assert.equal(wordTitleDoc.kind, 'none');
    assert.notEqual(wordTitleDoc.officeBackstageDetected, true);

    // Office Backstage opened to Info/Home (NOT Save As)
    const wordBackstageHome = classifyOsDialogWindow(
      { className: 'OpusApp', title: 'Document1 - Word', processName: 'WINWORD.EXE' },
      [
        {
          className: 'NetUIHWND',
          automationId: 'BackstageView',
          children: [
            { controlType: 'TabItem', name: 'Home' },
            { controlType: 'TabItem', name: 'Info' },
          ],
        },
      ],
    );
    assert.equal(wordBackstageHome.kind, 'none');
    assert.notEqual(wordBackstageHome.officeBackstageDetected, true);
  });

  // Run all registered tests.
  let passed = 0;
  for (const { name, fn } of tests) {
    fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  }
  console.log(`ALL ${passed}/${tests.length} v7-iter4-w09-artifact-dialog tests passed.`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
