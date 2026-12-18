// Issue #159: Chrome++ (Bush2021/chrome_plus) portable compatibility tests.
// Offline & hermetic: builds minimal synthetic PE32/PE32+ export tables in temp
// directories and inspects C:\Windows\System32\version.dll read-only; never
// executes any third-party DLL.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  chromiumApplication,
  chromePlusLaunchArgs,
  chromePlusUserDataDir,
  detectChromePlus,
  parseChromePlusDataDir,
  readPeExportNames,
} from '../mcp/browser-detection.mjs';
import { checkBrowser, probeChromium } from '../mcp/browser-check.mjs';
import {
  BROWSER_EXTENSION_ROUTE,
  EXTENSION_IDS,
  createBrowserExtensionHandler,
  extensionBrowsersFor,
  extensionInProfiles,
  portableProfileDirsFor,
} from '../mcp/browser-extension-install.mjs';
import { BrowserLane } from '../mcp/browser.mjs';
import { createHostDoctorProbes } from '../mcp/dsh-plugin.mjs';
import { normalizeSettings } from '../mcp/settings.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const root = mkdtempSync(path.join(process.env.WCU_TEST_OUTPUT || os.tmpdir(), 'wcu-issue159-chrome-plus-'));

// Build a minimal valid PE32 (is64=false) or PE32+ (is64=true) DLL buffer with
// one .edata section exporting the given ASCII symbol names.
function buildSyntheticPeDll(exportNames, { is64 = true } = {}) {
  const peOffset = 0x80;
  const optSize = is64 ? 0xf0 : 0xe0;
  const secTableOffset = peOffset + 24 + optSize;
  const rawOffset = 0x200;
  const sectionRva = 0x1000;

  // Layout inside .edata section:
  //   0x00..0x27: IMAGE_EXPORT_DIRECTORY (40 bytes)
  //   0x28..    : AddressOfNames uint32[N]
  //   after     : NUL-terminated export strings
  const namesTableRel = 40;
  const stringsRel = namesTableRel + exportNames.length * 4;
  const stringBuffers = exportNames.map(name => Buffer.from(name + '\0', 'latin1'));
  const stringsTotal = stringBuffers.reduce((sum, b) => sum + b.length, 0);
  const rawSize = Math.max(0x200, Math.ceil((stringsRel + stringsTotal) / 0x200) * 0x200);
  const buf = Buffer.alloc(rawOffset + rawSize, 0);

  // DOS header
  buf[0] = 0x4d; // 'M'
  buf[1] = 0x5a; // 'Z'
  buf.writeUInt32LE(peOffset, 0x3c);

  // PE signature & COFF header
  buf.write('PE\0\0', peOffset, 'latin1');
  buf.writeUInt16LE(is64 ? 0x8664 : 0x014c, peOffset + 4);
  buf.writeUInt16LE(1, peOffset + 6); // NumberOfSections
  buf.writeUInt16LE(optSize, peOffset + 20); // SizeOfOptionalHeader

  // Optional header
  const optOffset = peOffset + 24;
  buf.writeUInt16LE(is64 ? 0x20b : 0x10b, optOffset);
  const rvaCountOff = optOffset + (is64 ? 108 : 92);
  const exportDirOff = optOffset + (is64 ? 112 : 96);
  buf.writeUInt32LE(16, rvaCountOff);
  buf.writeUInt32LE(sectionRva, exportDirOff); // Export Table RVA
  buf.writeUInt32LE(stringsRel + stringsTotal, exportDirOff + 4); // Export Table Size

  // Section header (.edata)
  buf.write('.edata\0\0', secTableOffset, 'latin1');
  buf.writeUInt32LE(stringsRel + stringsTotal, secTableOffset + 8); // VirtualSize
  buf.writeUInt32LE(sectionRva, secTableOffset + 12); // VirtualAddress
  buf.writeUInt32LE(rawSize, secTableOffset + 16); // SizeOfRawData
  buf.writeUInt32LE(rawOffset, secTableOffset + 20); // PointerToRawData

  // IMAGE_EXPORT_DIRECTORY
  buf.writeUInt32LE(exportNames.length, rawOffset + 20); // NumberOfFunctions
  buf.writeUInt32LE(exportNames.length, rawOffset + 24); // NumberOfNames
  buf.writeUInt32LE(sectionRva + namesTableRel, rawOffset + 32); // AddressOfNames

  let cursor = stringsRel;
  for (let i = 0; i < exportNames.length; i++) {
    buf.writeUInt32LE(sectionRva + cursor, rawOffset + namesTableRel + i * 4);
    stringBuffers[i].copy(buf, rawOffset + cursor);
    cursor += stringBuffers[i].length;
  }
  return buf;
}

function makeChromeFixture(baseDir, { exeName = 'chrome.exe', dllName = 'chrome.dll', version = '134.0.6998.89' } = {}) {
  mkdirSync(path.join(baseDir, version), { recursive: true });
  const exePath = path.join(baseDir, exeName);
  writeFileSync(exePath, 'fixture');
  writeFileSync(path.join(baseDir, version, dllName), 'fixture');
  return exePath;
}

try {
  // -------------------------------------------------------------------------
  // 1. PE export table parser (PE32, PE32+, System32\version.dll, malformed, cache)
  // -------------------------------------------------------------------------
  const peDir = path.join(root, 'pe');
  mkdirSync(peDir, { recursive: true });
  const pe64Path = path.join(peDir, 'version64.dll');
  const pe32Path = path.join(peDir, 'version32.dll');
  writeFileSync(pe64Path, buildSyntheticPeDll(['?portable@@YAXXZ', 'GetFileVersionInfoW'], { is64: true }));
  writeFileSync(pe32Path, buildSyntheticPeDll(['VerQueryValueW', 'portable'], { is64: false }));

  assert.deepEqual(readPeExportNames(pe64Path), ['?portable@@YAXXZ', 'GetFileVersionInfoW']);
  assert.deepEqual(readPeExportNames(pe32Path), ['VerQueryValueW', 'portable']);
  for (const is64 of [false, true]) {
    const pe = buildSyntheticPeDll(['?portable@@YAXXZ'], { is64 });
    const incomplete = path.join(peDir, 'truncated-' + is64 + '.dll');
    writeFileSync(incomplete, pe.subarray(0, pe.indexOf('?portable@@') + 11));
    assert.deepEqual(readPeExportNames(incomplete), []);
  }

  const badPePath = path.join(peDir, 'not-a-pe.dll');
  writeFileSync(badPePath, 'MZ' + 'x'.repeat(128));
  assert.deepEqual(readPeExportNames(badPePath), []);
  assert.deepEqual(readPeExportNames(peDir), []);
  assert.deepEqual(readPeExportNames(path.join(peDir, 'missing.dll')), []);

  // Cache invalidates when file contents/size change.
  const mutableDll = path.join(peDir, 'mutable.dll');
  writeFileSync(mutableDll, buildSyntheticPeDll(['GetFileVersionInfoW'], { is64: true }));
  assert.deepEqual(readPeExportNames(mutableDll), ['GetFileVersionInfoW']);
  writeFileSync(mutableDll, buildSyntheticPeDll(['?portable@@YAXXZ', 'GetFileVersionInfoW', 'VerQueryValueW'], { is64: true }));
  const future = new Date(Date.now() + 5000);
  utimesSync(mutableDll, future, future);
  assert.deepEqual(readPeExportNames(mutableDll), ['?portable@@YAXXZ', 'GetFileVersionInfoW', 'VerQueryValueW']);

  // Read-only check against real Windows System32\version.dll.
  const sysVersionDll = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'version.dll');
  if (existsSync(sysVersionDll)) {
    const sysExports = readPeExportNames(sysVersionDll);
    assert.ok(sysExports.includes('GetFileVersionInfoW'), 'System32\\version.dll exports must be readable');
    assert.equal(sysExports.some(name => /^(?:\?portable@@|portable$)/i.test(name)), false);
  }

  // -------------------------------------------------------------------------
  // 2. detectChromePlus & chromiumApplication invariance
  // -------------------------------------------------------------------------
  const cpPeOnlyDir = path.join(root, 'ChromePlusPeOnly', 'App');
  const cpPeOnlyExe = makeChromeFixture(cpPeOnlyDir);
  writeFileSync(path.join(cpPeOnlyDir, 'version.dll'), buildSyntheticPeDll(['?portable@@YAXXZ', 'GetFileVersionInfoW'], { is64: true }));
  const peOnly = detectChromePlus(cpPeOnlyExe);
  assert.equal(peOnly.detected, true);
  assert.equal(peOnly.reason, 'pe-export');
  assert.equal(peOnly.iniPath, null);
  assert.deepEqual(chromiumApplication(cpPeOnlyExe), { engine: 'chromium', name: 'chrome', version: '134.0.6998.89' });

  // setdll mode: chrome++.dll (PE32) + chrome++.ini
  const cpSetdllDir = path.join(root, 'ChromePlusSetdll', 'App');
  const cpSetdllExe = makeChromeFixture(cpSetdllDir);
  writeFileSync(path.join(cpSetdllDir, 'chrome++.dll'), buildSyntheticPeDll(['portable'], { is64: false }));
  writeFileSync(path.join(cpSetdllDir, 'chrome++.ini'), '[general]\ndata_dir=%app%\\..\\CustomData\n');
  const setdllRes = detectChromePlus(cpSetdllExe);
  assert.equal(setdllRes.detected, true);
  assert.equal(setdllRes.reason, 'pe-export');
  assert.equal(setdllRes.iniPath, path.join(cpSetdllDir, 'chrome++.ini'));

  // Issue #195: newer Chrome++ setdll packages version-<arch>.dll (x64, x86, arm64), including mixed case and PE-only (no ini)
  for (const { label, dllName, is64, exportName, withIni } of [
    { label: 'VersionX64PeOnly', dllName: 'version-x64.dll', is64: true, exportName: '?portable@@YAXXZ', withIni: false },
    { label: 'VersionX86', dllName: 'version-x86.dll', is64: false, exportName: 'portable', withIni: true },
    { label: 'VersionArm64', dllName: 'version-arm64.dll', is64: true, exportName: 'portable', withIni: true },
    { label: 'VersionX64MixedCase', dllName: 'Version-X64.DLL', is64: true, exportName: '?portable@@YAXXZ', withIni: true },
  ]) {
    const dir = path.join(root, label, 'App');
    const exe = makeChromeFixture(dir);
    writeFileSync(path.join(dir, dllName), buildSyntheticPeDll([exportName], { is64 }));
    if (withIni) writeFileSync(path.join(dir, 'chrome++.ini'), '[general]\ndata_dir=%app%\\..\\PortableData\n');
    const res = detectChromePlus(exe);
    assert.equal(res.detected, true, `${dllName} must be detected as Chrome++`);
    assert.equal(res.reason, 'pe-export', `${dllName} must match via pe-export`);
    assert.equal(path.basename(res.dllPath).toLowerCase(), dllName.toLowerCase());
    assert.equal(res.iniPath, withIni ? path.join(dir, 'chrome++.ini') : null);
    assert.equal(
      chromePlusUserDataDir(exe),
      path.resolve(dir, '..', withIni ? 'PortableData' : 'Data'),
      `${dllName} must resolve Chrome++ portable user data dir`,
    );
    const launchArgs = chromePlusLaunchArgs(exe, ['--headless=new', '--remote-debugging-pipe', 'about:blank'], { cacheDir: 'C:\\tmp\\p\\Cache' });
    assert.ok(launchArgs.includes('--portable'), `${dllName} must add --portable`);
    assert.ok(launchArgs.includes('--disk-cache-dir=C:\\tmp\\p\\Cache'), `${dllName} must add --disk-cache-dir`);
    assert.ok(launchArgs.includes('--disable-features=WinSboxNoFakeGdiInit'), `${dllName} must disable WinSboxNoFakeGdiInit`);
  }

  // Issue #195 fallback: unreadable/packed version-x64.dll alongside chrome++.ini
  const cpX64FallbackDir = path.join(root, 'ChromePlusVersionX64Fallback', 'App');
  const cpX64FallbackExe = makeChromeFixture(cpX64FallbackDir);
  writeFileSync(path.join(cpX64FallbackDir, 'version-x64.dll'), 'non-pe-placeholder');
  writeFileSync(path.join(cpX64FallbackDir, 'chrome++.ini'), '[general]\ndata_dir=%app%\\..\\Data\n');
  const x64FallbackRes = detectChromePlus(cpX64FallbackExe);
  assert.equal(x64FallbackRes.detected, true);
  assert.equal(x64FallbackRes.reason, 'ini+dll');
  assert.equal(x64FallbackRes.dllPath, path.join(cpX64FallbackDir, 'version-x64.dll'));

  // Negative (#195 Bloat Veto boundary): unrelated version-helper.dll beside stale chrome++.ini must NOT trigger Chrome++
  const unrelatedVersionDllDir = path.join(root, 'UnrelatedVersionHelper', 'App');
  const unrelatedVersionDllExe = makeChromeFixture(unrelatedVersionDllDir);
  writeFileSync(path.join(unrelatedVersionDllDir, 'version-helper.dll'), 'non-pe-placeholder');
  writeFileSync(path.join(unrelatedVersionDllDir, 'chrome++.ini'), '[general]\ndata_dir=%app%\\..\\Data\n');
  assert.equal(detectChromePlus(unrelatedVersionDllExe).detected, false, 'Unrelated version-helper.dll beside chrome++.ini must not trigger Chrome++');

  // Fallback ini+dll (non-PE dummy dll alongside chrome++.ini)
  const cpIniFallbackDir = path.join(root, 'ChromePlusIniFallback', 'App');
  const cpIniFallbackExe = makeChromeFixture(cpIniFallbackDir);
  writeFileSync(path.join(cpIniFallbackDir, 'version.dll'), 'non-pe-placeholder');
  writeFileSync(path.join(cpIniFallbackDir, 'chrome++.ini'), '[general]\ndata_dir=%app%\\..\\Data\n');
  const iniFallbackRes = detectChromePlus(cpIniFallbackExe);
  assert.equal(iniFallbackRes.detected, true);
  assert.equal(iniFallbackRes.reason, 'ini+dll');

  // Negative: real System32\version.dll copied beside chrome.exe without chrome++.ini
  const regularWithSysDllDir = path.join(root, 'RegularWithSysVersionDll', 'App');
  const regularWithSysDllExe = makeChromeFixture(regularWithSysDllDir);
  if (existsSync(sysVersionDll)) {
    copyFileSync(sysVersionDll, path.join(regularWithSysDllDir, 'version.dll'));
    assert.equal(detectChromePlus(regularWithSysDllExe).detected, false, 'System version.dll must not trigger Chrome++');
  }

  // Negative: stale chrome++.ini without version.dll / chrome++.dll
  const staleIniDir = path.join(root, 'StaleIniOnly', 'App');
  const staleIniExe = makeChromeFixture(staleIniDir);
  writeFileSync(path.join(staleIniDir, 'chrome++.ini'), '[general]\ndata_dir=%app%\\..\\Data\n');
  assert.equal(detectChromePlus(staleIniExe).detected, false, 'Leftover chrome++.ini without DLL must not trigger Chrome++');

  // Negative: plain Chrome
  const plainChromeDir = path.join(root, 'PlainChrome', 'App');
  const plainChromeExe = makeChromeFixture(plainChromeDir);
  assert.equal(detectChromePlus(plainChromeExe).detected, false);

  // -------------------------------------------------------------------------
  // 3. parseChromePlusDataDir & chromePlusUserDataDir (encodings, vars, none)
  // -------------------------------------------------------------------------
  const fakeAppDir = 'D:\\Tools\\ChromePortable\\App';
  assert.equal(parseChromePlusDataDir('', fakeAppDir), 'D:\\Tools\\ChromePortable\\Data');
  assert.equal(parseChromePlusDataDir('[general]\ndata_dir=\n', fakeAppDir), 'D:\\Tools\\ChromePortable\\Data');
  assert.equal(parseChromePlusDataDir('[general]\ndata_dir=%app%\\..\\Data\n', fakeAppDir, { APP: 'C:\\Ignored' }), 'D:\\Tools\\ChromePortable\\Data');
  assert.equal(parseChromePlusDataDir('[general]\ndata_dir = "D:\\My Chrome\\Portable Data"\n', fakeAppDir), 'D:\\My Chrome\\Portable Data');
  assert.equal(parseChromePlusDataDir('[general]\ndata_dir=%LOCALAPPDATA%\\CustomChrome\n', fakeAppDir, { LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local' }), 'C:\\Users\\Alice\\AppData\\Local\\CustomChrome');
  assert.equal(parseChromePlusDataDir('[general]\ndata_dir=..\\AltData\n', fakeAppDir), 'D:\\Tools\\ChromePortable\\AltData');
  assert.equal(parseChromePlusDataDir('[general]\ndata_dir=none\n', fakeAppDir), null);
  assert.equal(parseChromePlusDataDir('[general]\ndata_dir="NONE"\n', fakeAppDir), null);
  assert.equal(parseChromePlusDataDir('[tabs]\ndata_dir=D:\\Wrong\n[general] ; main\n; data_dir=D:\\Commented\n', fakeAppDir), 'D:\\Tools\\ChromePortable\\Data');

  // Deleted chrome++.ini defaults to <app>\..\Data
  assert.equal(chromePlusUserDataDir(cpPeOnlyExe), path.resolve(cpPeOnlyDir, '..', 'Data'));
  assert.equal(chromePlusUserDataDir(plainChromeExe), null);

  // UTF-16LE BOM, UTF-16BE BOM, UTF-8 BOM, and GBK Chinese path
  const encDir = path.join(root, 'Encodings', 'App');
  const encExe = makeChromeFixture(encDir);
  writeFileSync(path.join(encDir, 'version.dll'), buildSyntheticPeDll(['?portable@@YAXXZ'], { is64: true }));
  const encIni = path.join(encDir, 'chrome++.ini');

  writeFileSync(encIni, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('[general]\r\ndata_dir="%app%\\..\\UTF16LE Data"\r\n', 'utf16le')]));
  assert.equal(chromePlusUserDataDir(encExe), path.resolve(encDir, '..', 'UTF16LE Data'));

  const beBody = Buffer.from('[general]\r\ndata_dir=%app%\\..\\UTF16BE\r\n', 'utf16le');
  for (let i = 0; i + 1 < beBody.length; i += 2) { const t = beBody[i]; beBody[i] = beBody[i + 1]; beBody[i + 1] = t; }
  writeFileSync(encIni, Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]));
  assert.equal(chromePlusUserDataDir(encExe), path.resolve(encDir, '..', 'UTF16BE'));

  writeFileSync(encIni, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('[general]\ndata_dir=%app%\\..\\UTF8BOM\n', 'utf8')]));
  assert.equal(chromePlusUserDataDir(encExe), path.resolve(encDir, '..', 'UTF8BOM'));

  // GBK bytes for "数据": 0xCA 0xFD 0xBE 0xDD
  writeFileSync(encIni, Buffer.concat([Buffer.from('[general]\r\ndata_dir=%app%\\..\\', 'ascii'), Buffer.from([0xca, 0xfd, 0xbe, 0xdd]), Buffer.from('\r\n', 'ascii')]));
  assert.equal(chromePlusUserDataDir(encExe), path.resolve(encDir, '..', '数据'));

  // -------------------------------------------------------------------------
  // 4. chromePlusLaunchArgs (flags, feature merging, ordering, idempotence)
  // -------------------------------------------------------------------------
  const baseArgs = ['--headless=new', '--remote-debugging-pipe', '--user-data-dir=C:\\tmp\\p', 'about:blank'];
  assert.deepEqual(chromePlusLaunchArgs(plainChromeExe, baseArgs, { cacheDir: 'C:\\tmp\\p\\Cache' }), baseArgs, 'Non-Chrome++ args must remain untouched');

  const wrapped = chromePlusLaunchArgs(cpPeOnlyExe, baseArgs, { cacheDir: 'C:\\tmp\\p\\Cache' });
  assert.equal(wrapped[wrapped.length - 1], 'about:blank', 'Positional URL must remain trailing');
  assert.ok(wrapped.includes('--portable'));
  assert.ok(wrapped.includes('--disable-features=WinSboxNoFakeGdiInit'));
  assert.ok(wrapped.includes('--disk-cache-dir=C:\\tmp\\p\\Cache'));
  assert.deepEqual(chromePlusLaunchArgs(cpPeOnlyExe, wrapped, { cacheDir: 'C:\\tmp\\p\\Cache' }), wrapped, 'chromePlusLaunchArgs must be idempotent');

  // Merges multiple --disable-features flags and preserves existing --disk-cache-dir & '--' sentinel.
  const merged = chromePlusLaunchArgs(cpPeOnlyExe, [
    '--disable-features=Foo,Bar',
    '--disk-cache-dir=D:\\CustomCache',
    '--disable-features=Bar,Baz',
    '--',
    'https://example.com',
  ], { cacheDir: 'C:\\tmp\\ignored' });
  assert.deepEqual(merged, [
    '--disk-cache-dir=D:\\CustomCache',
    '--portable',
    '--disable-features=Foo,Bar,Baz,WinSboxNoFakeGdiInit',
    '--',
    'https://example.com',
  ]);

  // -------------------------------------------------------------------------
  // 5. probeChromium & checkBrowser wiring
  // -------------------------------------------------------------------------
  let lastSpawnedArgs = null;
  let currentChild = null;
  const mockSpawn = (_exe, args) => {
    lastSpawnedArgs = args;
    const child = currentChild = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 77777;
    queueMicrotask(() => child.stderr.emit('data', '\nDevTools listening on ws://127.0.0.1:51234/devtools/browser/test\n'));
    return child;
  };
  const mockKill = async () => { currentChild?.emit('exit', 1, null); };
  const cpCheck = await checkBrowser({
    executable: cpPeOnlyExe,
    chromium: given => probeChromium({ ...given, spawnImpl: mockSpawn, kill: mockKill }),
  });
  assert.equal(cpCheck.started, true);
  assert.ok(lastSpawnedArgs.includes('--portable'));
  assert.ok(lastSpawnedArgs.includes('--disable-features=WinSboxNoFakeGdiInit'));
  assert.ok(lastSpawnedArgs.some(a => a.startsWith('--disk-cache-dir=') && a.endsWith(`${path.sep}Cache`)));
  assert.equal(lastSpawnedArgs[lastSpawnedArgs.length - 1], 'about:blank');

  const plainCheck = await checkBrowser({
    executable: plainChromeExe,
    chromium: given => probeChromium({ ...given, spawnImpl: mockSpawn, kill: mockKill }),
  });
  assert.equal(plainCheck.started, true);
  assert.equal(lastSpawnedArgs.includes('--portable'), false);
  assert.equal(lastSpawnedArgs.some(a => a.startsWith('--disable-features=')), false);

  // -------------------------------------------------------------------------
  // 6. Portable Data profile discovery across extensionInProfiles, route, doctor,
  //    BrowserLane.userCandidate & BrowserLane.localFallbackNote
  // -------------------------------------------------------------------------
  const portableRoot = path.join(root, 'LivePortable');
  const portableAppDir = path.join(portableRoot, 'App');
  const portableExe = makeChromeFixture(portableAppDir);
  writeFileSync(path.join(portableAppDir, 'version.dll'), buildSyntheticPeDll(['?portable@@YAXXZ'], { is64: true }));
  writeFileSync(path.join(portableAppDir, 'chrome++.ini'), '[general]\ndata_dir=%app%\\..\\Data\n');

  const portableDataDir = path.join(portableRoot, 'Data');
  const portableDefault = path.join(portableDataDir, 'Default');
  const fakeUnpackedExt = path.join(root, 'unpacked-ext');
  mkdirSync(portableDefault, { recursive: true });
  mkdirSync(fakeUnpackedExt, { recursive: true });
  const extId = EXTENSION_IDS[0];
  const prefsFile = path.join(portableDefault, 'Preferences');
  writeFileSync(prefsFile, JSON.stringify({
    extensions: { settings: { [extId]: { path: fakeUnpackedExt, state: 1 } } },
  }));

  const emptyLocalAppData = path.join(root, 'EmptyLocalAppData');
  mkdirSync(emptyLocalAppData, { recursive: true });

  const customSettings = normalizeSettings({ browserApp: 'custom', browserPath: portableExe });
  const customDirs = portableProfileDirsFor('chrome', { settings: customSettings, includeStandard: false });
  assert.deepEqual(customDirs, [portableDataDir]);
  if (process.platform === 'win32') {
    const ini = path.join(portableAppDir, 'chrome++.ini');
    const original = readFileSync(ini);
    for (const value of ['\\\\wcu-test.invalid\\share\\Data', '//wcu-test.invalid/share/Data', '\\\\?\\UNC\\wcu-test.invalid\\share\\Data', '\\\\.\\pipe\\fixture', '%FIXTURE%\\Data']) {
      writeFileSync(ini, '[general]\ndata_dir=' + value);
      assert.deepEqual(portableProfileDirsFor('chrome', {
        settings: customSettings, includeStandard: false, env: { FIXTURE: '\\\\wcu-test.invalid\\share' },
      }), []);
    }
    writeFileSync(ini, '[general]\ndata_dir=\\\\?\\D:\\Local\\Data');
    assert.deepEqual(portableProfileDirsFor('chrome', { settings: customSettings, includeStandard: false }), ['\\\\?\\D:\\Local\\Data']);
    writeFileSync(ini, original);
  }

  // Also test standard-root Chrome++ (version.dll dropped into Program Files\Google\Chrome\Application).
  const fakeProgramFiles = path.join(root, 'FakeProgramFiles');
  const stdChromeDir = path.join(fakeProgramFiles, 'Google', 'Chrome', 'Application');
  makeChromeFixture(stdChromeDir);
  writeFileSync(path.join(stdChromeDir, 'version.dll'), buildSyntheticPeDll(['?portable@@YAXXZ'], { is64: true }));
  assert.deepEqual(
    portableProfileDirsFor('chrome', { settings: normalizeSettings({ browserApp: 'default' }), env: { ProgramFiles: fakeProgramFiles } }),
    [path.resolve(stdChromeDir, '..', 'Data')],
  );

  // Pure portable user (standard LOCALAPPDATA has NO Google\Chrome\User Data at all).
  const profEnabled = await extensionInProfiles('chrome', { localAppData: emptyLocalAppData, extraUserDataDirs: customDirs });
  assert.deepEqual(profEnabled, { profiles: 1, installed: true, enabled: true });

  // Settings route (/api/browser-extension) surfaces portable inProfile.
  const extHandler = createBrowserExtensionHandler({
    allowed: () => true,
    stateFile: path.join(root, 'no-live-state.json'),
    localAppData: emptyLocalAppData,
    browsers: () => extensionBrowsersFor(customSettings, {}),
    launchableBrowsers: () => [],
    extraUserDataDirs: browser => portableProfileDirsFor(browser, { settings: customSettings, includeStandard: false }),
    reg: async () => ({ status: 1, stdout: '' }),
  });
  let routeBody = null;
  await extHandler(
    { method: 'GET', url: BROWSER_EXTENSION_ROUTE, headers: { host: '127.0.0.1:7000', 'x-wcu-request': '1' } },
    { writeHead() {}, end(body) { routeBody = JSON.parse(body); } },
  );
  const chromeCard = routeBody.browsers.find(b => b.id === 'chrome');
  assert.ok(chromeCard, 'Custom Chrome++ browser card must appear');
  assert.deepEqual(chromeCard.inProfile, { installed: true, enabled: true });

  // 4-Layer Doctor probe sees portable profile extension enabled, then disabled.
  const probes = createHostDoctorProbes({
    getDesired: () => customSettings,
    runtime: { browserExtension: { stateFile: path.join(root, 'no-live-state.json'), secretFile: path.join(root, 'browser-host', 'secret') } },
    localAppData: emptyLocalAppData,
    getInstalledBrowsers: () => [],
    getExtensionHostState: async () => ({ registrations: { chrome: true }, seen: {} }),
  });
  const docEnabled = await probes.extensionConnection();
  assert.equal(docEnabled.customProfileRegistered, true);
  assert.equal(docEnabled.customProfileExtensionEnabled, true);
  assert.equal(docEnabled.extensionInstalled, true);
  assert.equal(docEnabled.extensionDisabled, false);

  // Flip extension to disabled inside portable Data\Default\Preferences.
  writeFileSync(prefsFile, JSON.stringify({
    extensions: { settings: { [extId]: { path: fakeUnpackedExt, state: 0, disable_reasons: [1] } } },
  }));
  const bump = new Date(Date.now() + 6000);
  utimesSync(prefsFile, bump, bump);
  const docDisabled = await probes.extensionConnection();
  assert.equal(docDisabled.customProfileExtensionEnabled, false);
  assert.equal(docDisabled.extensionInstalled, true);
  assert.equal(docDisabled.extensionDisabled, true);

  const standardDefault = path.join(emptyLocalAppData, 'Google', 'Chrome', 'User Data', 'Default');
  mkdirSync(standardDefault, { recursive: true });
  writeFileSync(path.join(standardDefault, 'Preferences'), JSON.stringify({
    extensions: { settings: { [extId]: { path: fakeUnpackedExt, state: 1 } } },
  }));
  const mixed = await probes.extensionConnection();
  assert.equal(mixed.customProfileExtensionEnabled, false);
  assert.equal(mixed.extensionDisabled, false);

  // BrowserLane.userCandidate() discovers DevToolsActivePort in portable Data dir,
  // and BrowserLane.localFallbackNote() detects extension in portable Data dir.
  writeFileSync(path.join(portableDataDir, 'DevToolsActivePort'), '9222\n/devtools/browser/portable-159\n');
  const lane = new BrowserLane({
    env: {
      LOCALAPPDATA: emptyLocalAppData,
      WCU_BROWSER_ATTACH_USER: '1',
      WCU_BROWSER_ATTACH_APP: 'chrome',
      WCU_BROWSER_EXE: portableExe,
      WCU_BROWSER_EXTENSION_PIPE: '\\\\.\\pipe\\dsh-test-pipe',
    },
  });
  try {
    const candidate = await lane.userCandidate();
    assert.ok(candidate, 'userCandidate must discover DevToolsActivePort in Chrome++ portable Data');
    assert.equal(candidate.app, 'chrome');
    assert.equal(candidate.url, 'ws://127.0.0.1:9222/devtools/browser/portable-159');

    const fallback = await lane.localFallbackNote();
    assert.equal(typeof fallback.note, 'string');
    assert.ok(fallback.note.length > 0, 'localFallbackNote must notice extension in portable Data');
  } finally {
    lane.close();
  }

  // Contract check: both hostKeptProfile and launchAgent in mcp/browser.mjs wrap args with chromePlusLaunchArgs.
  const browserSource = readFileSync(path.join(repoRoot, 'mcp', 'browser.mjs'), 'utf8');
  const launchWrappedCount = (browserSource.match(/chromePlusLaunchArgs\(/g) ?? []).length;
  assert.ok(launchWrappedCount >= 2, `Expected chromePlusLaunchArgs in both hostKeptProfile and launchAgent, found ${launchWrappedCount}`);

  console.log(JSON.stringify({
    passed: true,
    cases: [
      'pe-export-parser',
      'detect-chrome-plus',
      'ini-encodings-and-vars',
      'launch-args-merge-and-order',
      'probe-chromium-wiring',
      'portable-profile-route-doctor-attach-fallback',
    ],
  }));
} finally {
  rmSync(root, { recursive: true, force: true });
}
