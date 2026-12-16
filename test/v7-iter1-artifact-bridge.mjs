// Iteration 1 regression suite for mcp/artifact-bridge.mjs & mcp/browser-errors.mjs:
// 1. sanitizePersistedEntry preserves allowedViaUserSaveDir across restarts/reloads.
// 2. Unified 45-extension dangerous blocklist (.ocx + .sys parity with mcp/os-dialog-relay.mjs).
// 3. Windows KnownFolders UTF-8 decoding (PowerShell UTF-8, mojibake rejection, fallback, live check).
// 4. All 17 ARTIFACT_ERROR_CODES registered in PRE_DISPATCH_ERROR_CODES (dispatch: 'not_sent').
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ARTIFACT_ERROR_CODES,
  EXECUTABLE_OR_MACRO_EXTENSIONS,
  KNOWN_FOLDER_CACHE_MAX_ENTRIES,
  KNOWN_FOLDER_CACHE_TTL_MS,
  clearKnownFoldersCache,
  createArtifactBridge,
  getKnownFoldersCacheStats,
  isExecutableRiskPath,
  resolveDefaultArtifactAllowedRoots,
  resolveWindowsKnownFolders,
  sanitizePersistedEntry,
} from '../mcp/artifact-bridge.mjs';
import { NATIVE_DIALOG_EXECUTABLE_EXTENSIONS } from '../mcp/os-dialog-relay.mjs';
import {
  BrowserActionError,
  classifyStructuredError,
  isPreDispatchErrorCode,
  serializeErrorWithV7,
  shouldBlockBatchNextWrite,
} from '../mcp/browser-errors.mjs';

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

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'wcu-v7-iter1-ab-'));

try {
  // ==========================================================================
  // 1. sanitizePersistedEntry & cold-reload preservation of allowedViaUserSaveDir
  // ==========================================================================
  test('sanitizePersistedEntry preserves boolean true allowedViaUserSaveDir and ignores non-true values', () => {
    const baseRaw = {
      id: 'art_1234abcd',
      basename: 'report.pdf',
      path: 'D:\\桌面\\report.pdf',
      size: 128,
      sha256: 'a'.repeat(64),
      hashMode: 'full',
      hashScope: 'full',
      sourceLane: 'desktop_file',
      origin: 'desktop:file',
      executableRisk: false,
      motwZone: null,
      sessionId: 'sess-iter1',
      verifiedAt: 1765700000000,
      version: 1,
      fileIdentity: {
        dev: '1',
        ino: '2',
        size: 128,
        mtimeMs: 1765700000000,
      },
    };

    const withTrue = sanitizePersistedEntry({ ...baseRaw, allowedViaUserSaveDir: true });
    assert.ok(withTrue, 'valid persisted entry should sanitize cleanly');
    assert.equal(withTrue.allowedViaUserSaveDir, true);

    for (const badVal of [undefined, false, null, 'true', 1, {}, []]) {
      const sanitized = sanitizePersistedEntry({ ...baseRaw, allowedViaUserSaveDir: badVal });
      assert.ok(sanitized, `entry with allowedViaUserSaveDir=${JSON.stringify(badVal)} should still sanitize`);
      assert.equal(
        Object.hasOwn(sanitized, 'allowedViaUserSaveDir'),
        false,
        `non-true allowedViaUserSaveDir (${JSON.stringify(badVal)}) must not be preserved`,
      );
    }
  });

  test('allowedViaUserSaveDir survives artifacts.json cold reload for resolve, reverify, child revision, and rename', () => {
    const controlDir = path.join(tempRoot, 'persist-ctrl');
    const downloadsDir = path.join(tempRoot, 'persist-downloads');
    const userDesktopDir = path.join(tempRoot, '桌面');
    const userPicturesDir = path.join(tempRoot, '图片');
    mkdirSync(controlDir, { recursive: true });
    mkdirSync(downloadsDir, { recursive: true });
    mkdirSync(userDesktopDir, { recursive: true });
    mkdirSync(userPicturesDir, { recursive: true });

    const desktopFile = path.join(userDesktopDir, '季度汇总.pdf');
    const pictureFile = path.join(userPicturesDir, '图表.png');
    writeFileSync(desktopFile, '%PDF-1.7 initial desktop report\n');
    writeFileSync(pictureFile, 'PNG-DATA-V1');

    const mockPsQuery = () => JSON.stringify({
      downloads: [downloadsDir],
      documents: [],
      desktop: [userDesktopDir],
      pictures: [userPicturesDir],
    });

    let fakeNow = 1765710000000;
    const bridge1 = createArtifactBridge({
      controlDir,
      allowedRoots: [downloadsDir],
      psQuery: mockPsQuery,
      platform: 'win32',
      now: () => {
        fakeNow += 1000;
        return fakeNow;
      },
    });

    // Without allowUserSaveDirs, Desktop/Pictures files are outside allowedRoots.
    assertThrowsCode(
      () => bridge1.registerDesktopArtifact({
        filePath: desktopFile,
        sessionId: 'sess-save',
      }),
      ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS,
      'desktop file rejected without allowUserSaveDirs',
    );

    // With allowUserSaveDirs: true, both Desktop (Chinese path) and Pictures register cleanly.
    const deskRec = bridge1.registerDesktopArtifact({
      filePath: desktopFile,
      sessionId: 'sess-save',
      allowUserSaveDirs: true,
    });
    const picRec = bridge1.registerDesktopArtifact({
      filePath: pictureFile,
      sourceLane: 'screenshot',
      sessionId: 'sess-save',
      allowUserSaveDirs: true,
    });

    // Verify artifacts.json on disk persisted allowedViaUserSaveDir: true.
    const persisted = JSON.parse(readFileSync(path.join(controlDir, 'artifacts.json'), 'utf8'));
    const rawDesk = persisted.entries.find(e => e.id === deskRec.id);
    const rawPic = persisted.entries.find(e => e.id === picRec.id);
    assert.equal(rawDesk?.allowedViaUserSaveDir, true, 'disk ledger must persist allowedViaUserSaveDir for desktop');
    assert.equal(rawPic?.allowedViaUserSaveDir, true, 'disk ledger must persist allowedViaUserSaveDir for pictures');

    // Simulate process restart / cold reload with a brand-new bridge instance.
    const bridge2 = createArtifactBridge({
      controlDir,
      allowedRoots: [downloadsDir],
      psQuery: mockPsQuery,
      platform: 'win32',
      now: () => {
        fakeNow += 1000;
        return fakeNow;
      },
    });

    // Resolve succeeds after reload WITHOUT passing allowUserSaveDirs: true again.
    const resolvedDesk = bridge2.resolveArtifactRef(`$artifact:${deskRec.id}`, { sessionId: 'sess-save' });
    assert.equal(resolvedDesk.isRef, true);
    assert.equal(resolvedDesk.id, deskRec.id);
    const resolvedPic = bridge2.resolveArtifactRef(`$artifact:${picRec.id}`, { sessionId: 'sess-save' });
    assert.equal(resolvedPic.isRef, true);
    assert.equal(resolvedPic.id, picRec.id);

    // Modify desktop file and reverify (minting child revision) after reload.
    writeFileSync(desktopFile, '%PDF-1.7 revised desktop report v2\n');
    const childRev = bridge2.reverifyArtifact(deskRec.id, {
      sessionId: 'sess-save',
      mintRevision: true,
    });
    assert.equal(childRev.parentArtifactId, deskRec.id);
    assert.equal(childRev.version, 2);

    // Rename picture artifact after reload and verify allowance persists through a 3rd reload.
    const renamedPic = bridge2.renameArtifact(picRec.id, '图表_已确认.png', { sessionId: 'sess-save' });
    assert.equal(renamedPic.basename, '图表_已确认.png');

    const bridge3 = createArtifactBridge({
      controlDir,
      allowedRoots: [downloadsDir],
      psQuery: mockPsQuery,
      platform: 'win32',
    });
    assert.equal(bridge3.resolveArtifactRef(`$artifact:${childRev.id}`, { sessionId: 'sess-save' }).id, childRev.id);
    assert.equal(bridge3.resolveArtifactRef(`$artifact:${renamedPic.id}`, { sessionId: 'sess-save' }).id, renamedPic.id);
  });

  // ==========================================================================
  // 2. Unified 45-Extension Dangerous Blocklist (.ocx + .sys parity)
  // ==========================================================================
  test('EXECUTABLE_OR_MACRO_EXTENSIONS has 45 unique extensions including both .ocx and .sys with full os-dialog-relay parity', () => {
    assert.ok(Object.isFrozen(EXECUTABLE_OR_MACRO_EXTENSIONS));
    assert.equal(EXECUTABLE_OR_MACRO_EXTENSIONS.length, 45);
    const artifactSet = new Set(EXECUTABLE_OR_MACRO_EXTENSIONS);
    assert.equal(artifactSet.size, 45, 'no duplicate extensions allowed');

    assert.ok(artifactSet.has('.ocx'), 'must include .ocx');
    assert.ok(artifactSet.has('.sys'), 'must include .sys');

    // Every extension in os-dialog-relay.mjs MUST be covered by artifact-bridge.mjs.
    for (const ext of NATIVE_DIALOG_EXECUTABLE_EXTENSIONS) {
      assert.ok(artifactSet.has(ext), `artifact-bridge missing os-dialog-relay extension: ${ext}`);
    }
    const union = new Set([...EXECUTABLE_OR_MACRO_EXTENSIONS, ...NATIVE_DIALOG_EXECUTABLE_EXTENSIONS]);
    assert.equal(union.size, 45);

    // Verify isExecutableRiskPath catches .ocx and .sys in all evasion shapes.
    for (const ext of ['.ocx', '.sys']) {
      assert.equal(isExecutableRiskPath(`C:\\Downloads\\driver${ext}`), true, `lowercase ${ext}`);
      assert.equal(isExecutableRiskPath(`C:\\Downloads\\DRIVER${ext.toUpperCase()}`), true, `uppercase ${ext}`);
      assert.equal(isExecutableRiskPath(`C:\\Downloads\\tricky${ext}.  `), true, `trailing dot/space ${ext}`);
      assert.equal(isExecutableRiskPath(`C:\\Downloads\\note.txt:hidden${ext}`), true, `NTFS ADS ${ext}`);
      assert.equal(isExecutableRiskPath(`C:\\Downloads\\payload${ext}\0.pdf`), true, `NUL truncated ${ext}`);
    }
  });

  test('artifact bridge rejects .ocx and .sys across registerDesktopArtifact, resolveArtifactRef, and renameArtifact', () => {
    const allowedDir = path.join(tempRoot, 'exec-parity');
    mkdirSync(allowedDir, { recursive: true });
    const bridge = createArtifactBridge({ allowedRoots: [allowedDir] });

    for (const ext of ['.ocx', '.sys']) {
      const target = path.join(allowedDir, `module${ext}`);
      writeFileSync(target, `stub-binary-${ext}`);

      // registerDesktopArtifact hard-blocks by default.
      assertThrowsCode(
        () => bridge.registerDesktopArtifact({ filePath: target, sessionId: 'sess-ext' }),
        ARTIFACT_ERROR_CODES.EXECUTABLE_FORBIDDEN,
        `registerDesktopArtifact must reject ${ext}`,
      );

      // registerArtifact marks executableRisk: true and resolveArtifactRef hard-rejects.
      const rec = bridge.registerArtifact({
        filePath: target,
        sourceLane: 'browser_cdp',
        sessionId: 'sess-ext',
      });
      assert.equal(rec.executableRisk, true, `executableRisk must be true for ${ext}`);
      assertThrowsCode(
        () => bridge.resolveArtifactRef(`$artifact:${rec.id}`, { sessionId: 'sess-ext' }),
        ARTIFACT_ERROR_CODES.EXECUTABLE_FORBIDDEN,
        `resolveArtifactRef must reject ${ext}`,
      );
    }

    // renameArtifact must refuse renaming a benign file to .ocx or .sys.
    const safeFile = path.join(allowedDir, 'notes.txt');
    writeFileSync(safeFile, 'safe content');
    const safeRec = bridge.registerDesktopArtifact({ filePath: safeFile, sessionId: 'sess-ext' });
    for (const ext of ['.ocx', '.sys']) {
      assertThrowsCode(
        () => bridge.renameArtifact(safeRec.id, `renamed${ext}`, { sessionId: 'sess-ext' }),
        ARTIFACT_ERROR_CODES.EXECUTABLE_FORBIDDEN,
        `renameArtifact must reject ${ext}`,
      );
    }
  });

  // ==========================================================================
  // 3. Windows KnownFolders UTF-8 Decoding & Fallback
  // ==========================================================================
  test('resolveWindowsKnownFolders decodes non-ASCII UTF-8 paths cleanly, filters mojibake/sensitive dirs, and wires allowed roots', () => {
    const mockEnv = { USERPROFILE: 'C:\\Users\\测试用户' };
    const known = resolveWindowsKnownFolders({
      env: mockEnv,
      platform: 'win32',
      bypassCache: true,
      psQuery: () => `\uFEFF${JSON.stringify({
        downloads: ['D:\\下载', '%USERPROFILE%\\Downloads', 'C:\\Windows\\System32'],
        documents: ['D:\\文档\\工作', 'D:\\坏路径\uFFFD'],
        desktop: 'D:\\桌面',
        pictures: ['D:\\图片\\截图', '\\\\evil-server\\share\\pics'],
      })}`,
    });

    assert.ok(known.downloads.includes('D:\\下载'));
    assert.ok(known.downloads.includes('C:\\Users\\测试用户\\Downloads'));
    assert.equal(known.downloads.some(p => /windows\\system32/i.test(p)), false, 'sensitive dir filtered');
    assert.ok(known.documents.includes('D:\\文档\\工作'));
    assert.equal(known.documents.some(p => p.includes('\uFFFD')), false, 'mojibake filtered');
    assert.ok(known.desktop.includes('D:\\桌面'), 'scalar string normalized and UTF-8 preserved');
    assert.ok(known.pictures.includes('D:\\图片\\截图'));
    assert.equal(known.pictures.some(p => p.startsWith('\\\\')), false, 'UNC path filtered');

    const defaultRoots = resolveDefaultArtifactAllowedRoots({
      env: mockEnv,
      platform: 'win32',
      includeDesktopSaveDirs: false,
      bypassCache: true,
      psQuery: () => JSON.stringify({
        downloads: ['D:\\下载'],
        documents: ['D:\\文档'],
        desktop: ['D:\\桌面'],
        pictures: ['D:\\图片'],
      }),
    });
    assert.ok(defaultRoots.includes('D:\\下载'));
    assert.equal(defaultRoots.includes('D:\\桌面'), false, 'desktop excluded when includeDesktopSaveDirs=false');
    assert.equal(defaultRoots.includes('D:\\图片'), false, 'pictures excluded when includeDesktopSaveDirs=false');

    const desktopSaveRoots = resolveDefaultArtifactAllowedRoots({
      env: mockEnv,
      platform: 'win32',
      includeDesktopSaveDirs: true,
      bypassCache: true,
      psQuery: () => JSON.stringify({
        downloads: ['D:\\下载'],
        documents: ['D:\\文档'],
        desktop: ['D:\\桌面'],
        pictures: ['D:\\图片'],
      }),
    });
    assert.ok(desktopSaveRoots.includes('D:\\下载'));
    assert.ok(desktopSaveRoots.includes('D:\\文档'));
    assert.ok(desktopSaveRoots.includes('D:\\桌面'));
    assert.ok(desktopSaveRoots.includes('D:\\图片'));
  });

  test('resolveWindowsKnownFolders falls back to regQuery cleanly when psQuery fails and drops mojibake lines', () => {
    const mockEnv = { USERPROFILE: 'C:\\Users\\Alice' };
    const known = resolveWindowsKnownFolders({
      env: mockEnv,
      platform: 'win32',
      bypassCache: true,
      psQuery: () => { throw new Error('powershell unavailable'); },
      regQuery: () => [
        'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders',
        '    Desktop    REG_EXPAND_SZ    D:\\\uFFFD\uFFFD\uFFFD\uFFFD',
        '    Personal    REG_EXPAND_SZ    D:\\Documents',
        '    My Pictures    REG_EXPAND_SZ    D:\\Pictures',
        '    {374DE290-123F-4565-9164-39C4925E467B}    REG_EXPAND_SZ    D:\\Downloads',
      ].join('\r\n'),
    });

    assert.ok(known.downloads.includes('D:\\Downloads'));
    assert.ok(known.documents.includes('D:\\Documents'));
    assert.ok(known.pictures.includes('D:\\Pictures'), 'My Pictures with space must parse in reg fallback');
    assert.equal(known.desktop.some(p => p.includes('\uFFFD')), false, 'mojibake reg line must be rejected');
    assert.ok(known.desktop.includes('C:\\Users\\Alice\\Desktop'), 'USERPROFILE Desktop fallback remains');
  });

  test('live Windows KnownFolders resolution has zero mojibake and resolves redirected UTF-8 folders cleanly', () => {
    if (process.platform !== 'win32') return;
    const live = resolveWindowsKnownFolders({ bypassCache: true });
    for (const bucket of ['downloads', 'documents', 'desktop', 'pictures']) {
      assert.ok(Array.isArray(live[bucket]) && live[bucket].length > 0, `live ${bucket} must be non-empty`);
      for (const dir of live[bucket]) {
        assert.equal(dir.includes('\uFFFD'), false, `mojibake detected in live ${bucket}: ${dir}`);
      }
    }

    const liveSaveRoots = resolveDefaultArtifactAllowedRoots({
      includeDesktopSaveDirs: true,
      bypassCache: true,
    });
    for (const root of liveSaveRoots) {
      assert.equal(root.includes('\uFFFD'), false, `mojibake detected in live allowed roots: ${root}`);
    }

    // Machine-specific sanity: if D:\桌面 or D:\Downloads exists locally, verify exact clean resolution.
    if (existsSync('D:\\桌面')) {
      assert.ok(
        live.desktop.some(p => p.toLowerCase() === 'd:\\桌面'),
        `Expected D:\\桌面 in live desktop KnownFolders, got: ${JSON.stringify(live.desktop)}`,
      );
      assert.ok(
        liveSaveRoots.some(p => p.toLowerCase() === 'd:\\桌面'),
        `Expected D:\\桌面 in live desktop save roots, got: ${JSON.stringify(liveSaveRoots)}`,
      );
    }
    if (existsSync('D:\\Downloads')) {
      assert.ok(
        live.downloads.some(p => p.toLowerCase() === 'd:\\downloads'),
        `Expected D:\\Downloads in live downloads KnownFolders, got: ${JSON.stringify(live.downloads)}`,
      );
    }
  });

  test('resolveWindowsKnownFolders caches normalized env keys for 10 min across cloned envs with 0 extra spawns', () => {
    assert.equal(KNOWN_FOLDER_CACHE_TTL_MS, 600_000, 'KnownFolders cache TTL must be 10 minutes (600_000 ms)');
    assert.equal(KNOWN_FOLDER_CACHE_MAX_ENTRIES, 16, 'KnownFolders cache must be bounded to 16 entries');
    if (process.platform !== 'win32') return;

    clearKnownFoldersCache({ resetStats: true });
    let clockMs = 1_770_000_000_000;
    const fakeNow = () => clockMs;

    // 1. Cold call with process.env populates cache once.
    const first = resolveWindowsKnownFolders({ env: process.env, now: fakeNow });
    const afterFirst = getKnownFoldersCacheStats();
    assert.equal(afterFirst.misses, 1, 'initial call must record 1 cache miss');
    assert.equal(afterFirst.hits, 0, 'initial call must record 0 cache hits');
    assert.equal(afterFirst.liveQueries, 1, 'initial call must perform exactly 1 live query');
    assert.equal(afterFirst.size, 1, 'cache must hold 1 entry');
    const initialRegQueries = afterFirst.regQueries;
    const initialPsQueries = afterFirst.psQueries;
    assert.ok(initialRegQueries >= 1, 'live query should try fast reg.exe first');

    // 2. Cloned { ...process.env } objects (different reference!) must hit cache with 0 extra spawns.
    for (let i = 0; i < 10; i += 1) {
      clockMs += 1000;
      const cloned = resolveWindowsKnownFolders({
        env: { ...process.env, WCU_ITER2_NOISE: `call_${i}` },
        now: fakeNow,
      });
      assert.deepEqual(cloned, first, `cloned env call #${i} must return identical KnownFolders`);
    }
    const afterCloned = getKnownFoldersCacheStats();
    assert.equal(afterCloned.hits, 10, 'all 10 cloned env calls must hit cache');
    assert.equal(afterCloned.misses, 1, 'cloned env calls must not miss cache');
    assert.equal(afterCloned.liveQueries, 1, 'cloned env calls must cause 0 extra live queries');
    assert.equal(afterCloned.regQueries, initialRegQueries, 'cloned env calls must spawn 0 extra reg.exe processes');
    assert.equal(afterCloned.psQueries, initialPsQueries, 'cloned env calls must spawn 0 extra powershell.exe processes');

    // 3. Fresh installHostPolicy-shaped env subset (omitting HOMEDRIVE/HOMEPATH, adding WCU_LOCALE)
    //    must share the exact same normalized cache entry (0 extra spawns).
    const hostPolicyEnv = {
      ...(process.env.USERPROFILE ? { userprofile: process.env.USERPROFILE } : {}),
      ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
      ...(process.env.LOCALAPPDATA ? { LOCALAPPDATA: process.env.LOCALAPPDATA } : {}),
      ...(process.env.WCU_BROWSER_DOWNLOADS ? { WCU_BROWSER_DOWNLOADS: process.env.WCU_BROWSER_DOWNLOADS } : {}),
      ...(process.env.WCU_DOWNLOADS_DIR ? { WCU_DOWNLOADS_DIR: process.env.WCU_DOWNLOADS_DIR } : {}),
      WCU_LOCALE: 'zh-CN',
    };
    const fromHostPolicyShape = resolveWindowsKnownFolders({ env: hostPolicyEnv, now: fakeNow });
    assert.deepEqual(fromHostPolicyShape, first);
    const afterHostPolicyShape = getKnownFoldersCacheStats();
    assert.equal(afterHostPolicyShape.hits, 11, 'hostPolicy-shaped subset env must hit normalized cache');
    assert.equal(afterHostPolicyShape.liveQueries, 1, 'hostPolicy-shaped subset env must cause 0 extra spawns');

    // 4. Changing a relevant env var (WCU_DOWNLOADS_DIR) creates a separate cached entry,
    //    and subsequent clones of that env hit cache cleanly.
    const customDlEnv = { ...process.env, WCU_DOWNLOADS_DIR: 'D:\\CustomDownloadsCacheTest' };
    const customFirst = resolveWindowsKnownFolders({ env: customDlEnv, now: fakeNow });
    assert.ok(customFirst.downloads.includes('D:\\CustomDownloadsCacheTest'));
    const customSecond = resolveWindowsKnownFolders({
      env: { ...customDlEnv, EXTRA_IGNORED: 'yes' },
      now: fakeNow,
    });
    assert.deepEqual(customSecond, customFirst);
    const afterCustom = getKnownFoldersCacheStats();
    assert.equal(afterCustom.size, 2, 'distinct relevant env must occupy a second cache slot');
    assert.equal(afterCustom.misses, 2, 'new relevant env should miss once');
    assert.equal(afterCustom.hits, 12, 'cloned custom env must hit cache');
    assert.equal(afterCustom.liveQueries, 2, 'cloned custom env must cause 0 extra spawns');

    // 5. 10-minute TTL behavior: still cached at t0 + 599,999 ms, expires at t0 + 600,000 ms.
    const entryCreatedAt = 1_770_000_000_000;
    clockMs = entryCreatedAt + KNOWN_FOLDER_CACHE_TTL_MS - 1;
    const beforeExpiry = resolveWindowsKnownFolders({ env: { ...process.env }, now: fakeNow });
    assert.deepEqual(beforeExpiry, first);
    assert.equal(getKnownFoldersCacheStats().hits, 13, 'must still hit cache 1ms before 10-min TTL expiry');
    assert.equal(getKnownFoldersCacheStats().liveQueries, 2, 'must not re-spawn before 10-min TTL expiry');

    clockMs = entryCreatedAt + KNOWN_FOLDER_CACHE_TTL_MS;
    const afterExpiry = resolveWindowsKnownFolders({ env: { ...process.env }, now: fakeNow });
    assert.deepEqual(afterExpiry, first);
    const statsAfterExpiry = getKnownFoldersCacheStats();
    assert.equal(statsAfterExpiry.misses, 3, 'must miss cache once 10-min TTL has elapsed');
    assert.equal(statsAfterExpiry.liveQueries, 3, 'must re-query live once after 10-min TTL expiry');

    // Immediately after refresh, cloned env hits cache again.
    clockMs += 5000;
    resolveWindowsKnownFolders({ env: { ...process.env }, now: fakeNow });
    assert.equal(getKnownFoldersCacheStats().hits, 14, 'refreshed entry must serve subsequent hits');
    assert.equal(getKnownFoldersCacheStats().liveQueries, 3, 'refreshed entry must cause 0 extra spawns');

    // 6. bypassCache: true and custom psQuery/regQuery still bypass cache cleanly.
    resolveWindowsKnownFolders({ env: { ...process.env }, bypassCache: true, now: fakeNow });
    assert.equal(getKnownFoldersCacheStats().liveQueries, 4, 'bypassCache:true must perform live query');

    let customPsCalls = 0;
    const hooked = resolveWindowsKnownFolders({
      env: { ...process.env },
      now: fakeNow,
      psQuery: () => {
        customPsCalls += 1;
        return JSON.stringify({
          downloads: ['D:\\HookDownloads'],
          documents: [],
          desktop: [],
          pictures: [],
        });
      },
    });
    assert.equal(customPsCalls, 1, 'custom psQuery must bypass cache');
    assert.ok(hooked.downloads.includes('D:\\HookDownloads'));
    assert.equal(getKnownFoldersCacheStats().liveQueries, 4, 'custom psQuery must not trigger live spawn');
  });

  // ==========================================================================
  // 4. All ARTIFACT_ERROR_CODES registered in PRE_DISPATCH_ERROR_CODES
  // ==========================================================================
  test('all 17 ARTIFACT_ERROR_CODES are in PRE_DISPATCH_ERROR_CODES and serialize with dispatch=not_sent', () => {
    const allCodes = Object.values(ARTIFACT_ERROR_CODES);
    assert.equal(allCodes.length, 17, 'expected 17 ARTIFACT_ERROR_CODES');

    const previouslyMissing9 = [
      ARTIFACT_ERROR_CODES.HARDLINK_FORBIDDEN,
      ARTIFACT_ERROR_CODES.FILE_TOO_LARGE,
      ARTIFACT_ERROR_CODES.ALREADY_EXISTS,
      ARTIFACT_ERROR_CODES.TEMP_EXTENSION_FORBIDDEN,
      ARTIFACT_ERROR_CODES.INVALID_PATH,
      ARTIFACT_ERROR_CODES.INVALID_SOURCE_LANE,
      ARTIFACT_ERROR_CODES.NOT_REGULAR_FILE,
      ARTIFACT_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
      ARTIFACT_ERROR_CODES.LINEAGE_MISMATCH,
    ];
    for (const code of previouslyMissing9) {
      assert.ok(allCodes.includes(code), `missing expected code ${code}`);
    }

    for (const code of allCodes) {
      assert.equal(isPreDispatchErrorCode(code), true, `${code} must be in PRE_DISPATCH_ERROR_CODES`);

      const classified = classifyStructuredError(code);
      assert.equal(classified.dispatch, 'not_sent', `${code} classifyStructuredError dispatch must be not_sent`);
      assert.equal(classified.outcome, 'rejected', `${code} classifyStructuredError outcome must be rejected`);

      const actionErr = new BrowserActionError(code, 'pre-dispatch artifact block');
      assert.equal(actionErr.v7.dispatch, 'not_sent', `${code} BrowserActionError dispatch must be not_sent`);
      assert.equal(actionErr.v7.outcome, 'rejected', `${code} BrowserActionError outcome must be rejected`);

      const plainErr = Object.assign(new Error(`${code}: artifact validation failed`), { code });
      const serialized = serializeErrorWithV7(plainErr);
      assert.equal(serialized.code, code);
      assert.equal(serialized.verification, 'blocked', `${code} verification must be blocked`);
      assert.equal(serialized.v7.dispatch, 'not_sent', `${code} serialized dispatch must never be sent/unknown`);
      assert.equal(serialized.v7.outcome, 'rejected', `${code} serialized outcome must be rejected`);
      assert.equal(shouldBlockBatchNextWrite(serialized.v7, true), true, `${code} must block batch next write`);
    }
  });

  // Run all registered tests.
  let passed = 0;
  for (const { name, fn } of tests) {
    fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  }
  console.log(`ALL ${passed}/${tests.length} v7-iter1-artifact-bridge tests passed.`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
