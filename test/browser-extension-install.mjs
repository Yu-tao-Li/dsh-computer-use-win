// The extension's per-user setup, in a temporary LOCALAPPDATA and under a
// test-only host name, so the real registrations are never written.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXTENSION_IDS, FIREFOX_EXTENSION_ID, REGISTRY_ROOTS, createBrowserExtensionHandler, createExtensionHostSetup, cscPath, detectRegisteredFirefox, extensionBrowserForPath, extensionBrowsersFor, extensionHostState, extensionIds, extensionInProfiles, extensionPipe, extensionSetupAllowed, installExtensionHost, installedBrowsers, invalidateInstalledBrowsersCache, invalidateRegisteredFirefoxCache, resolveInstalledBrowsersWithRegisteredFirefox, storeFor, uninstallExtensionHost, verifyRegisteredFirefoxExecutable } from '../mcp/browser-extension-install.mjs';

const pluginRoot = fileURLToPath(new URL('..', import.meta.url));
const localAppData = mkdtempSync(path.join(os.tmpdir(), 'wcu-extension-install-'));
const hostName = `com.dsh.computer_use.test${randomBytes(4).toString('hex')}`;
const reg = (...args) => spawnSync('reg', args, { encoding: 'utf8', windowsHide: true });
const value = browser => /REG_SZ\s+(.+)\s*$/m.exec(reg('query', `${REGISTRY_ROOTS[browser]}\\${hostName}`, '/ve').stdout ?? '')?.[1]?.trim();
const all = Object.keys(REGISTRY_ROOTS);
try {
  assert.match(extensionPipe('DOMAIN\\Someone'), /^\\\\\.\\pipe\\dsh-wincu-browser-[0-9a-f]{12}$/);
  assert.equal(extensionPipe('domain\\someone'), extensionPipe('DOMAIN\\Someone'));

  // Tests never write the real registrations: a plugin copied into the
  // temporary folder, a DSH home there, or a git checkout is not a real install.
  const realInstall = 'C:\\wcu-not-a-real-folder\\.dsh\\plugins\\node_modules\\dsh-computer-use-win';
  const noSwitch = {};
  assert.equal(extensionSetupAllowed({ pluginRoot: realInstall, home: 'C:\\wcu-not-a-real-folder\\.dsh', env: noSwitch }), true);
  assert.equal(extensionSetupAllowed({ pluginRoot: path.join(os.tmpdir(), 'wcu-x', 'plugin'), env: noSwitch }), false, 'A plugin under TEMP is a test copy');
  assert.equal(extensionSetupAllowed({ pluginRoot: realInstall, home: path.join(os.tmpdir(), 'wcu-home'), env: noSwitch }), false, 'A DSH home under TEMP is a test host');
  assert.equal(extensionSetupAllowed({ pluginRoot, env: noSwitch }), false, 'A git checkout is not an install');
  assert.equal(extensionSetupAllowed({ pluginRoot: realInstall, env: { WCU_BROWSER_EXTENSION_SETUP: '0' } }), false);
  assert.equal(extensionSetupAllowed({ pluginRoot, env: { WCU_BROWSER_EXTENSION_SETUP: '1' } }), true);
  assert.equal(extensionSetupAllowed({ env: noSwitch }), false);

  // The adapter hands the pipe to the server only with the setting on (the
  // default), for the local browser lane, and where the setup is allowed.
  const { bridgeConfig } = await import('../mcp/dsh-plugin.mjs');
  const { toolSelectionKey } = await import('../mcp/settings.mjs');
  const runtime = { browserExtension: { pipe: '\\\\.\\pipe\\wcu-test', secretFile: 'C:\\wcu-test\\secret' } };
  const pipeOf = settings => bridgeConfig(settings, runtime).env.WCU_BROWSER_EXTENSION_PIPE;
  assert.equal(pipeOf({}), runtime.browserExtension.pipe, 'On by default');
  assert.equal(bridgeConfig({}, runtime).env.WCU_BROWSER_EXTENSION_SECRET_FILE, runtime.browserExtension.secretFile);
  assert.equal(pipeOf({ browserApp: 'firefox' }), runtime.browserExtension.pipe, 'The separate Firefox browser does not turn off the personal connection');
  assert.equal(bridgeConfig({ browserApp: 'firefox', browserAttachUser: true, browserAttachApp: 'edge' }, runtime).env.WCU_BROWSER_ATTACH_APP, 'edge');
  for (const off of [{ browserExtension: false }, { browserEnabled: false }, { desktopTarget: 'hyperv' }]) assert.equal(pipeOf(off), undefined, JSON.stringify(off));
  assert.equal(bridgeConfig({}).env.WCU_BROWSER_EXTENSION_PIPE, undefined, 'No pipe where the setup is not allowed');
  assert.notEqual(toolSelectionKey({}), toolSelectionKey({ browserExtension: false }), 'Switching it restarts the tool server, which opens or closes the pipe');

  // Only installed browsers get a registration.
  const programs = mkdtempSync(path.join(os.tmpdir(), 'wcu-programs-'));
  mkdirSync(path.join(programs, 'Microsoft/Edge/Application'), { recursive: true });
  writeFileSync(path.join(programs, 'Microsoft/Edge/Application/msedge.exe'), '');
  assert.deepEqual(installedBrowsers({ ProgramFiles: programs }), ['edge']);
  assert.deepEqual(installedBrowsers({}), []);

  // Issue #159: a custom Chromium browser path registers its native-messaging host
  // without mutating installedBrowsers() or expanding openBrowserStore().
  const customRoot = mkdtempSync(path.join(os.tmpdir(), 'wcu-custom-browsers-'));
  const customChromeDir = path.join(customRoot, 'CustomChrome');
  const customChrome = path.join(customChromeDir, 'chrome.exe');
  mkdirSync(path.join(customChromeDir, '134.0.6998.89'), { recursive: true });
  writeFileSync(customChrome, '');
  writeFileSync(path.join(customChromeDir, '134.0.6998.89', 'chrome.dll'), '');
  const customEdgeDir = path.join(customRoot, 'CustomEdge');
  const customEdge = path.join(customEdgeDir, 'msedge.exe');
  mkdirSync(customEdgeDir, { recursive: true });
  writeFileSync(customEdge, '');
  writeFileSync(path.join(customEdgeDir, 'msedge.dll'), '');
  const customBraveDir = path.join(customRoot, 'CustomBrave');
  const customBrave = path.join(customBraveDir, 'brave.exe');
  mkdirSync(path.join(customBraveDir, '134.0.0.1'), { recursive: true });
  writeFileSync(customBrave, '');
  writeFileSync(path.join(customBraveDir, '134.0.0.1', 'chrome.dll'), '');
  const fakeGeckoDir = path.join(customRoot, 'GeckoAsChrome');
  const fakeGecko = path.join(fakeGeckoDir, 'chrome.exe');
  mkdirSync(fakeGeckoDir, { recursive: true });
  writeFileSync(fakeGecko, '');
  writeFileSync(path.join(fakeGeckoDir, 'chrome.dll'), '');
  writeFileSync(path.join(fakeGeckoDir, 'application.ini'), '[App]\nID={ec8030f7-c20a-464f-9b0e-13a3a9e97384}\n');
  const electronDir = path.join(customRoot, 'ElectronAsChrome');
  const electronFake = path.join(electronDir, 'chrome.exe');
  mkdirSync(electronDir, { recursive: true });
  writeFileSync(electronFake, '');
  const customVivaldiDir = path.join(customRoot, 'Vivaldi');
  const customVivaldi = path.join(customVivaldiDir, 'vivaldi.exe');
  mkdirSync(customVivaldiDir, { recursive: true });
  writeFileSync(customVivaldi, '');
  writeFileSync(path.join(customVivaldiDir, 'chrome.dll'), '');
  const unknownExeDir = path.join(customRoot, 'Opera');
  const unknownExe = path.join(unknownExeDir, 'opera.exe');
  mkdirSync(unknownExeDir, { recursive: true });
  writeFileSync(unknownExe, '');
  writeFileSync(path.join(unknownExeDir, 'chrome.dll'), '');
  const folderNamedExe = path.join(customRoot, 'FolderExe', 'chrome.exe');
  mkdirSync(folderNamedExe, { recursive: true });
  writeFileSync(path.join(customRoot, 'FolderExe', 'chrome.dll'), '');

  assert.equal(extensionBrowserForPath(customChrome), 'chrome');
  assert.equal(extensionBrowserForPath(`  ${customChrome.replaceAll('\\', '/').toUpperCase()}  `), 'chrome');
  assert.equal(extensionBrowserForPath(customEdge), 'edge');
  assert.equal(extensionBrowserForPath(customBrave), 'brave');
  assert.equal(extensionBrowserForPath(customVivaldi), 'chrome');
  assert.equal(extensionBrowserForPath(fakeGecko), null, 'Gecko disguised as chrome.exe is rejected');
  assert.equal(extensionBrowserForPath(electronFake), null, 'Executable without Chromium DLL is rejected');
  assert.equal(extensionBrowserForPath(unknownExe), null, 'Unknown Chromium basename is not guessed');
  assert.equal(extensionBrowserForPath(folderNamedExe), null, 'Directory named chrome.exe is rejected');
  assert.equal(extensionBrowserForPath('chrome.exe'), null, 'Relative path is rejected');
  assert.equal(extensionBrowserForPath('\\\\server\\share\\chrome.exe'), null, 'UNC path is rejected');
  assert.equal(extensionBrowserForPath(path.join(customRoot, 'missing', 'chrome.exe')), null);
  assert.equal(extensionBrowserForPath(''), null);
  assert.equal(extensionBrowserForPath(null), null);

  assert.deepEqual(installedBrowsers({}), [], 'Custom browser helper leaves installedBrowsers pure');
  assert.deepEqual(extensionBrowsersFor({ browserApp: 'default', browserPath: customChrome }, { ProgramFiles: programs }), ['edge'], 'browserPath is ignored unless browserApp is custom');
  assert.deepEqual(extensionBrowsersFor({ browserApp: 'custom', browserPath: customChrome }, { ProgramFiles: programs }), ['edge', 'chrome']);
  assert.deepEqual(extensionBrowsersFor({ browserApp: 'custom', browserPath: customChrome }, {}), ['chrome']);
  assert.deepEqual(extensionBrowsersFor({ browserApp: 'custom', browserPath: customEdge }, { ProgramFiles: programs }), ['edge'], 'Already-detected browser is not duplicated');

  // Verify real HKCU registration when only custom Chrome is resolved.
  const customOnlyHostName = `${hostName}.custom`;
  const customLocalAppData = mkdtempSync(path.join(os.tmpdir(), 'wcu-extension-custom-'));
  try {
    const customInstalled = await installExtensionHost({
      pluginRoot, localAppData: customLocalAppData, hostName: customOnlyHostName,
      executable: 'C:\\DSH\\DSH Desktop.exe',
      browsers: extensionBrowsersFor({ browserApp: 'custom', browserPath: customChrome }, {}),
      native: false,
    });
    assert.deepEqual(customInstalled.registrations, { chrome: 'added' });
    const customState = await extensionHostState({ localAppData: customLocalAppData, hostName: customOnlyHostName });
    // Brave reads Google Chrome's HKCU NativeMessagingHosts key on Windows (Issue #197).
    assert.deepEqual(customState.registrations, { chrome: true, edge: false, brave: true, chromium: false, firefox: false });
  } finally {
    await uninstallExtensionHost({ localAppData: customLocalAppData, hostName: customOnlyHostName });
  }

  // Issue #197: Brave registers under Google\Chrome\NativeMessagingHosts (never BraveSoftware)
  // and coalesces concurrent add/query/delete calls when Chrome & Brave share that key.
  {
    assert.equal(REGISTRY_ROOTS.brave, 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts');
    const braveData = mkdtempSync(path.join(os.tmpdir(), 'wcu-extension-brave-'));
    const store = new Map(), counts = { add: 0, delete: 0 };
    const mockReg = async (cmd, key, ...args) => {
      const k = key.toLowerCase();
      if (cmd === 'query') return store.has(k) ? { status: 0, stdout: `\r\n${key}\r\n    (Default)    REG_SZ    ${store.get(k)}\r\n` } : { status: 1, stdout: '' };
      if (cmd === 'add') { counts.add++; store.set(k, args[args.indexOf('/d') + 1]); return { status: 0, stdout: '' }; }
      if (cmd === 'delete') { counts.delete++; return { status: store.delete(k) ? 0 : 1, stdout: '' }; }
      return { status: 1, stdout: '' };
    };
    const braveHost = `${hostName}.brave`, chromeKey = `hkcu\\software\\google\\chrome\\nativemessaginghosts\\${braveHost}`.toLowerCase();
    try {
      const braveOnly = await installExtensionHost({ pluginRoot, localAppData: braveData, hostName: braveHost, executable: 'C:\\DSH\\DSH Desktop.exe', browsers: ['brave'], native: false, reg: mockReg });
      assert.deepEqual(braveOnly.registrations, { brave: 'added' });
      assert.equal(store.get(chromeKey), braveOnly.manifest);
      assert.equal([...store.keys()].some(k => k.includes('bravesoftware')), false);
      assert.deepEqual((await extensionHostState({ localAppData: braveData, hostName: braveHost, reg: mockReg })).registrations, { chrome: true, edge: false, brave: true, chromium: false, firefox: false });
      const partialRemoved = await uninstallExtensionHost({ localAppData: braveData, hostName: braveHost, browsers: ['brave'], reg: mockReg });
      assert.deepEqual(partialRemoved, { brave: true });
      assert.equal(existsSync(braveOnly.manifest), true, 'Partial uninstall keeps host dir intact');
      counts.add = 0; counts.delete = 0;
      const sharedAdd = await installExtensionHost({ pluginRoot, localAppData: braveData, hostName: braveHost, executable: 'C:\\DSH\\DSH Desktop.exe', browsers: ['chrome', 'brave'], native: false, reg: mockReg });
      assert.deepEqual(sharedAdd.registrations, { chrome: 'added', brave: 'added' });
      assert.equal(counts.add, 1, 'Shared Chrome/Brave key is added once without race');
      const sharedKept = await installExtensionHost({ pluginRoot, localAppData: braveData, hostName: braveHost, executable: 'C:\\DSH\\DSH Desktop.exe', browsers: ['chrome', 'brave'], native: false, reg: mockReg });
      assert.deepEqual(sharedKept.registrations, { chrome: 'kept', brave: 'kept' });
      assert.equal(counts.add, 1);
      const sharedRemoved = await uninstallExtensionHost({ localAppData: braveData, hostName: braveHost, browsers: ['chrome', 'brave'], reg: mockReg });
      assert.deepEqual(sharedRemoved, { chrome: true, brave: true });
      assert.equal(counts.delete, 1, 'Shared Chrome/Brave key is deleted once without race');
      // External manifest value must never be deleted by shared uninstall.
      store.set(chromeKey, 'C:\\OtherApp\\host.json');
      assert.deepEqual(await uninstallExtensionHost({ localAppData: braveData, hostName: braveHost, browsers: ['chrome', 'brave'], reg: mockReg }), { chrome: false, brave: false });
      assert.equal(store.get(chromeKey), 'C:\\OtherApp\\host.json');
      assert.equal(counts.delete, 1);
    } finally {
      rmSync(braveData, { recursive: true, force: true });
    }
  }

  // Coordinator: serializes overlapping setups and re-runs once when custom path adds a browser.
  {
    const calls = [];
    let inFlight = 0, maxInFlight = 0, gate = null;
    const coord = createExtensionHostSetup({
      browsersFor: settings => extensionBrowsersFor(settings, { ProgramFiles: programs }),
      install: async browsers => {
        calls.push([...browsers]);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (gate) { const pending = gate; gate = null; await pending.promise; }
          return { registrations: Object.fromEntries(browsers.map(b => [b, 'added'])) };
        } finally {
          inFlight--;
        }
      },
    });
    gate = Promise.withResolvers();
    const firstRun = coord.ensure({ browserApp: 'default', browserPath: '' });
    const secondRun = coord.ensure({ browserApp: 'custom', browserPath: customChrome });
    gate.resolve();
    await Promise.all([firstRun, secondRun]);
    assert.equal(maxInFlight, 1, 'Overlapping extension host setups serialize instead of racing');
    assert.deepEqual(calls, [['edge'], ['edge', 'chrome']]);
    // Unchanged browsers do not re-run.
    await coord.ensure({ browserApp: 'custom', browserPath: customChrome });
    await coord.ensure({ browserApp: 'default', browserPath: '' });
    assert.equal(calls.length, 2, 'Already-registered browsers do not trigger redundant runs');
    // Explicit setup() (UI retry) always runs fresh when idle.
    await coord.setup({ browserApp: 'custom', browserPath: customChrome });
    assert.equal(calls.length, 3);
  }
  {
    // Transient failure / failed registration retries; nativeHostIssue does not spam until explicit retry.
    const calls = [];
    let mode = 'throw';
    const coord = createExtensionHostSetup({
      browsersFor: settings => extensionBrowsersFor(settings, {}),
      install: async browsers => {
        calls.push([...browsers]);
        if (mode === 'throw') throw new Error('transient reg failure');
        if (mode === 'failed') return { registrations: Object.fromEntries(browsers.map(b => [b, 'failed'])) };
        if (mode === 'policy') return { nativeHostIssue: 'policy-blocked', registrations: {} };
        return { registrations: Object.fromEntries(browsers.map(b => [b, 'added'])) };
      },
    });
    const customSettings = { browserApp: 'custom', browserPath: customChrome };
    await coord.ensure(customSettings);
    assert.equal(coord.getResult(), null, 'Rejected ensure clears latest so next ensure retries');
    mode = 'failed';
    await coord.ensure(customSettings);
    assert.equal(calls.length, 2);
    mode = 'policy';
    await coord.ensure(customSettings);
    assert.equal(calls.length, 3, 'A failed browser registration is retried by ensure');
    assert.equal((await coord.getResult())?.nativeHostIssue, 'policy-blocked');
    await coord.ensure(customSettings);
    assert.equal(calls.length, 3, 'nativeHostIssue does not spam retries on unchanged browsers');
    mode = 'ok';
    const retried = await coord.setup(customSettings);
    assert.equal(calls.length, 4, 'Explicit setup() retries and clears nativeHostIssue');
    assert.equal(retried.nativeHostIssue, undefined);
    assert.deepEqual((await coord.getResult())?.registrations, { chrome: 'added' });
  }

  const first = await installExtensionHost({ pluginRoot, localAppData, hostName, executable: 'C:\\DSH\\DSH Desktop.exe', browsers: all });
  assert.deepEqual(first.registrations, { chrome: 'added', edge: 'added', brave: 'added', chromium: 'added', firefox: 'added' });
  for (const browser of all) assert.equal(value(browser), browser === 'firefox' ? first.firefoxManifest : first.manifest);
  const manifest = JSON.parse(readFileSync(first.manifest, 'utf8'));
  const firefoxNativeManifest = JSON.parse(readFileSync(first.firefoxManifest, 'utf8'));
  assert.deepEqual(firefoxNativeManifest.allowed_extensions, [FIREFOX_EXTENSION_ID]);
  assert.equal(JSON.parse(readFileSync(path.join(first.firefoxExtension, 'manifest.json'), 'utf8')).browser_specific_settings.gecko.id, FIREFOX_EXTENSION_ID);
  for (const [locale, expected] of [['zh_CN', 'Computer Use Win 浏览器连接扩展'], ['en', 'Computer Use Win Browser Connector']]) {
    const file = path.join(first.firefoxExtension, '_locales', locale, 'messages.json');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).name.message, expected);
  }
  assert.equal(firefoxNativeManifest.allowed_origins, undefined, 'Firefox native host manifest must use allowed_extensions, never allowed_origins');
  assert.equal(firefoxNativeManifest.path, manifest.path, 'Firefox and Chromium share the same native host binary');
  assert.ok(first.firefoxExtension && existsSync(path.join(first.firefoxExtension, 'manifest.json')) && existsSync(path.join(first.firefoxExtension, 'content-agent.js')));
  const defaultFxStore = storeFor('firefox');
  assert.deepEqual(defaultFxStore, {
    name: 'firefox',
    url: 'https://addons.mozilla.org/en-US/firefox/addon/computer-use-win/',
  }, 'Default Firefox store resolves to the official en-US AMO listing');
  assert.equal(
    storeFor('firefox', undefined, 'zh-CN')?.url,
    'https://addons.mozilla.org/zh-CN/firefox/addon/computer-use-win/',
    'zh-CN locale resolves to the zh-CN AMO path without ?hl=',
  );
  const enFxUrl = storeFor('firefox', undefined, 'en')?.url;
  assert.equal(enFxUrl, 'https://addons.mozilla.org/en-US/firefox/addon/computer-use-win/');
  assert.ok(!enFxUrl.includes('hl='), 'AMO URL must localize via path segment, never ?hl=');
  assert.equal(
    storeFor('firefox', { firefox: { id: FIREFOX_EXTENSION_ID, listed: true, url: 'https://addons.mozilla.org/firefox/addon/computer-use-win/' } })?.url,
    'https://addons.mozilla.org/firefox/addon/computer-use-win/',
  );
  const cwsOnly = { chrome: { id: 'gkkafiaamdmjfffnegnineckhabkbmgp', listed: true } };
  assert.equal(
    storeFor('firefox', { ...cwsOnly, firefox: { id: FIREFOX_EXTENSION_ID, listed: false, url: 'https://addons.mozilla.org/en-US/firefox/addon/computer-use-win/' } }),
    null,
    'Explicitly unlisted Firefox store never falls back to Chrome Web Store',
  );
  assert.equal(
    storeFor('firefox', cwsOnly),
    null,
    'Missing firefox store entry returns null without falling back to Chrome Web Store',
  );
  assert.equal(
    storeFor('firefox', { ...cwsOnly, firefox: { id: FIREFOX_EXTENSION_ID, listed: true, url: 'https://example.com/firefox/addon/computer-use-win/' } }),
    null,
    'Non-AMO Firefox URL must be rejected and return null',
  );
  assert.equal(
    storeFor('firefox', { ...cwsOnly, firefox: { id: FIREFOX_EXTENSION_ID, listed: true, url: 'http://addons.mozilla.org/en-US/firefox/addon/computer-use-win/' } }),
    null,
    'Insecure http:// AMO URL must be rejected and return null',
  );
  for (const invalidBrowser of ['safari', 'opera', '', 'unknown']) {
    assert.equal(storeFor(invalidBrowser), null, `Invalid browser name "${invalidBrowser}" must return null`);
  }
  const customFirefoxDir = path.join(customRoot, 'CustomFirefox');
  const customFirefox = path.join(customFirefoxDir, 'firefox.exe');
  mkdirSync(customFirefoxDir, { recursive: true });
  writeFileSync(customFirefox, '');
  writeFileSync(path.join(customFirefoxDir, 'application.ini'), '[App]\nID={ec8030f7-c20a-464f-9b0e-13a3a9e97384}\n');
  assert.equal(extensionBrowserForPath(customFirefox), 'firefox');
  const fxAppData = mkdtempSync(path.join(os.tmpdir(), 'wcu-fx-appdata-'));
  const fxProf = path.join(fxAppData, 'Mozilla', 'Firefox', 'Profiles', 'abc.default-release');
  mkdirSync(fxProf, { recursive: true });
  writeFileSync(path.join(fxProf, 'extensions.json'), JSON.stringify({ addons: [{ id: FIREFOX_EXTENSION_ID, active: true, userDisabled: false, appDisabled: false }] }));
  assert.deepEqual(await extensionInProfiles('firefox', { appData: fxAppData }), { profiles: 1, installed: true, enabled: true });
  await new Promise(resolve => setTimeout(resolve, 20));
  writeFileSync(path.join(fxProf, 'extensions.json'), JSON.stringify({ addons: [{ id: FIREFOX_EXTENSION_ID, active: false, userDisabled: true, appDisabled: false }] }));
  assert.deepEqual(await extensionInProfiles('firefox', { appData: fxAppData }), { profiles: 1, installed: true, enabled: false });
  rmSync(fxAppData, { recursive: true, force: true });
  assert.deepEqual(manifest.allowed_origins, extensionIds().map(id => 'chrome-extension://' + id + '/'));
  for (const storeId of ['gkkafiaamdmjfffnegnineckhabkbmgp', 'jjoeekfcdjepbhjbkfaepdjoaihdnkga']) {
    assert.ok(manifest.allowed_origins.includes(`chrome-extension://${storeId}/`), 'The native host must accept both store identities');
  }
  assert.equal(manifest.name, hostName);
  assert.ok(first.extensionUpdated && existsSync(path.join(first.extension, 'sw.js')));
  const extensionManifest = JSON.parse(readFileSync(path.join(pluginRoot, 'extension/manifest.json'), 'utf8'));
  assert.equal(first.extensionVersion, extensionManifest.version);
  assert.deepEqual(extensionManifest.host_permissions ?? [], [], 'The debugger-based workflow needs no site access grant');
  assert.match(readFileSync(path.join(path.dirname(first.manifest), 'host.cmd'), 'utf8'), /^@set ELECTRON_RUN_AS_NODE=1&& "C:\\DSH\\DSH Desktop\.exe" "%~dp0host\.mjs"/);
  const config = JSON.parse(readFileSync(path.join(path.dirname(first.manifest), 'host-config.json'), 'utf8'));
  assert.equal(config.pipe, first.pipe); assert.equal(statSync(config.secretFile).size, 32);
  assert.equal(config.extensionDir, first.extension, 'The host reads the copy\'s version from here');
  const secret = readFileSync(config.secretFile);
  // A second start changes nothing: same secret, registrations kept, no copy.
  const second = await installExtensionHost({ pluginRoot, localAppData, hostName, executable: 'C:\\DSH\\DSH Desktop.exe', browsers: all });
  assert.deepEqual(second.registrations, { chrome: 'kept', edge: 'kept', brave: 'kept', chromium: 'kept', firefox: 'kept' });
  assert.equal(second.extensionUpdated, false);
  assert.ok(readFileSync(config.secretFile).equals(secret), 'The pipe secret survives restarts');

  // The host program: compiled from browser-host.cs with the Windows csc,
  // once per source (its name carries the source hash); host.cmd otherwise.
  const hostDir = path.dirname(first.manifest), manifestPath = () => JSON.parse(readFileSync(first.manifest, 'utf8')).path;
  if (cscPath()) {
    assert.match(first.program, /^browser-host-[0-9a-f]{12}\.exe$/);
    assert.equal(manifestPath(), first.program, 'The browser starts the compiled host');
    assert.equal(second.program, first.program);
    const built = statSync(path.join(hostDir, first.program)).mtimeMs;
    await installExtensionHost({ pluginRoot, localAppData, hostName, executable: 'C:\\DSH\\DSH Desktop.exe', browsers: all });
    assert.equal(statSync(path.join(hostDir, first.program)).mtimeMs, built, 'An unchanged source is not compiled again');
  } else assert.equal(first.program, 'host.cmd');
  const failed = await installExtensionHost({ pluginRoot, localAppData: mkdtempSync(path.join(os.tmpdir(), 'wcu-extension-nocsc-')), hostName, executable: 'C:\\DSH\\DSH Desktop.exe', browsers: [],
    compile: async () => { throw new Error('no compiler'); } });
  assert.equal(failed.program, 'host.cmd', 'Without a compiled host the Node one starts');
  assert.equal(JSON.parse(readFileSync(failed.manifest, 'utf8')).path, 'host.cmd');
  if (cscPath()) {
    const isolatedExe = path.join(mkdtempSync(path.join(os.tmpdir(), 'wcu-probe-no-settings-')), first.program);
    cpSync(path.join(hostDir, first.program), isolatedExe);
    const proof = spawnSync(isolatedExe, ['--probe'], { windowsHide: true });
    assert.equal(proof.status, 0, 'The launch probe needs no configuration or pipe');
  }
  const oldManifest = readFileSync(first.manifest, 'utf8');
  const oldRunner = readFileSync(path.join(hostDir, 'host.cmd'), 'utf8');
  const denied = await installExtensionHost({
    pluginRoot, localAppData, hostName, browsers: all, executable: 'C:\\Different\\node.exe',
    compile: async (_, out) => writeFileSync(out, 'fixture'),
    probe: async () => 'policy-blocked',
    reg: () => { throw new Error('A blocked host must not touch registrations'); },
  });
  assert.equal(denied.nativeHostIssue, 'policy-blocked');
  assert.equal(denied.program, null);
  assert.equal(readFileSync(first.manifest, 'utf8'), oldManifest, 'Keep the previously registered entry');
  assert.equal(readFileSync(path.join(hostDir, 'host.cmd'), 'utf8'), oldRunner);
  const freshDenied = await installExtensionHost({
    pluginRoot, localAppData: mkdtempSync(path.join(os.tmpdir(), 'wcu-extension-probe-failed-')), hostName, browsers: all,
    compile: async (_, out) => writeFileSync(out, 'fixture'),
    probe: async () => { throw new Error('Failed to check'); },
    reg: () => { throw new Error('An unverified host must not be registered'); },
  });
  assert.equal(freshDenied.nativeHostIssue, 'launch-failed');
  assert.equal(existsSync(freshDenied.manifest), false);
  assert.equal(existsSync(path.join(path.dirname(freshDenied.manifest), 'host.cmd')), false);

  // A plugin update with a newer extension: the folder the browser loads
  // from stays, its files are replaced, dropped files go, the version moves.
  const update = mkdtempSync(path.join(os.tmpdir(), 'wcu-plugin-update-'));
  cpSync(path.join(pluginRoot, 'extension'), path.join(update, 'extension'), { recursive: true });
  cpSync(path.join(pluginRoot, 'extension-host'), path.join(update, 'extension-host'), { recursive: true });
  const shipped = JSON.parse(readFileSync(path.join(update, 'extension/manifest.json'), 'utf8'));
  writeFileSync(path.join(update, 'extension/manifest.json'), JSON.stringify({ ...shipped, version: shipped.version + '.1' }));
  rmSync(path.join(update, 'extension/popup.js'));
  writeFileSync(path.join(update, 'extension/added.js'), '// new in this version\n');
  writeFileSync(path.join(first.extension, 'stale.tmp'), 'left by an old version');
  const updated = await installExtensionHost({ pluginRoot: update, localAppData, hostName, executable: 'C:\\DSH\\DSH Desktop.exe', browsers: all });
  assert.equal(updated.extensionUpdated, true); assert.equal(updated.extension, first.extension);
  assert.equal(JSON.parse(readFileSync(path.join(first.extension, 'manifest.json'), 'utf8')).version, shipped.version + '.1');
  assert.ok(existsSync(path.join(first.extension, 'added.js')) && existsSync(path.join(first.extension, 'icons', 'icon-16.png')));
  assert.ok(!existsSync(path.join(first.extension, 'popup.js')) && !existsSync(path.join(first.extension, 'stale.tmp')), 'Files the new version dropped are removed');
  // Changed files under the same version (a forgotten bump) still reach the copy.
  const sameVersion = mkdtempSync(path.join(os.tmpdir(), 'wcu-plugin-same-version-'));
  cpSync(path.join(pluginRoot, 'extension'), path.join(sameVersion, 'extension'), { recursive: true });
  cpSync(path.join(pluginRoot, 'extension-host'), path.join(sameVersion, 'extension-host'), { recursive: true });
  const restored = await installExtensionHost({ pluginRoot, localAppData, hostName, executable: 'C:\\DSH\\DSH Desktop.exe', browsers: all });
  assert.equal(restored.extensionUpdated, true, 'Back to the shipped version');
  writeFileSync(path.join(sameVersion, 'extension', 'sw.js'), readFileSync(path.join(sameVersion, 'extension', 'sw.js'), 'utf8') + '\n// changed without a version bump\n');
  const bumpless = await installExtensionHost({ pluginRoot: sameVersion, localAppData, hostName, executable: 'C:\\DSH\\DSH Desktop.exe', browsers: all });
  assert.equal(bumpless.extensionUpdated, true, 'Changed files are copied even under the same version');
  assert.match(readFileSync(path.join(first.extension, 'sw.js'), 'utf8'), /changed without a version bump/);
  await installExtensionHost({ pluginRoot, localAppData, hostName, executable: 'C:\\DSH\\DSH Desktop.exe', browsers: all });
  assert.equal((await installExtensionHost({ pluginRoot, localAppData, hostName, executable: 'C:\\DSH\\DSH Desktop.exe', browsers: all })).extensionUpdated, false, 'Unchanged files are not copied again');

  const state = await extensionHostState({ localAppData, hostName });
  assert.deepEqual(state.registrations, { chrome: true, edge: true, brave: true, chromium: true, firefox: true });
  assert.equal(state.extension, first.extension); assert.equal(state.extensionVersion, first.extensionVersion);
  assert.deepEqual(state.seen, {}, 'No browser has connected yet');
  writeFileSync(path.join(path.dirname(first.manifest), 'seen.json'), JSON.stringify({ edge: { product: 'Edge/158.0.0.0', extensionVersion: shipped.version, at: '2026-11-30T00:00:00.000Z' } }));
  assert.equal((await extensionHostState({ localAppData, hostName })).seen.edge.product, 'Edge/158.0.0.0');

  // The settings page's route: only the page itself may ask; it lists each
  // browser as installed, registered, connected now (the server's state file)
  // or seen before; POST registers the host first.
  const stateFile = path.join(localAppData, 'browser-extension.json');
  writeFileSync(stateFile, JSON.stringify({ browsers: [{ id: 'b1', app: 'chrome', product: 'Chrome/150.0.0.0', extensionVersion: shipped.version }] }));
  let setups = 0;
  let currentSetup;
  const handler = createBrowserExtensionHandler({ allowed: () => true, stateFile, localAppData, hostName, browsers: () => ['edge', 'chrome'], setup: async () => { setups++; return currentSetup; },
    getSetupResult: () => currentSetup, openStore: () => { throw new Error('Blocked host must not open install flow'); } });
  const ask = async (method, headers = { host: '127.0.0.1:7000', 'x-wcu-request': '1' }, url) => {
    const reply = {};
    await handler({ method, headers, url }, { writeHead: status => { reply.status = status; }, end: text => { reply.body = JSON.parse(text); } });
    return reply;
  };
  assert.equal((await ask('GET', { host: '127.0.0.1:7000' })).status, 403, 'Only the settings page asks');
  assert.equal((await ask('GET', { host: 'evil.example', 'x-wcu-request': '1' })).status, 403);
  const listed = await ask('GET');
  assert.equal(listed.status, 200); assert.equal(listed.body.available, true); assert.equal(listed.body.folder, first.extension);
  assert.equal(listed.body.browsers.some(item => item.updatePending), false);
  const connectedProfiles = JSON.parse(readFileSync(stateFile, 'utf8'));
  writeFileSync(stateFile, JSON.stringify({ browsers: [...connectedProfiles.browsers, { id: 'b2', app: 'chrome', updatePending: true }] }));
  assert.deepEqual((await ask('GET')).body.browsers.filter(item => item.updatePending).map(item => item.id), ['chrome']);
  writeFileSync(stateFile, JSON.stringify(connectedProfiles));
  assert.deepEqual(listed.body.browsers.map(item => [item.id, item.installed, item.registered, item.connected, Boolean(item.seenAt), item.page]),
    [
      ['edge', true, true, false, true, 'edge://extensions'],
      ['chrome', true, true, true, false, 'chrome://extensions'],
      ['firefox', false, false, false, false, 'about:addons'],
    ]);
  assert.equal(setups, 0, 'Reading sets nothing up');
  assert.equal((await ask('POST')).status, 200); assert.equal(setups, 1, 'Install registers the host first');
  currentSetup = denied;
  assert.equal((await ask('GET')).body.nativeHostIssue, 'policy-blocked', 'Startup status reaches settings');
  assert.deepEqual(await ask('POST', undefined, '/dsh-computer-use-win/api/browser-extension?openStore=chrome'),
    { status: 503, body: { ok: false, nativeHostIssue: 'policy-blocked' } });
  currentSetup = first;
  assert.equal((await ask('POST')).body.nativeHostIssue, undefined, 'An explicit retry can clear the failure');
  // The page asks every few seconds while it waits: the registry once a minute, and after a setup.
  let regCalls = 0;
  const polled = createBrowserExtensionHandler({ allowed: () => true, stateFile, localAppData, hostName, browsers: () => ['edge'], reg: (...args) => { regCalls++; return reg(...args); } });
  const poll = method => polled({ method, headers: { host: '127.0.0.1:7000', 'x-wcu-request': '1' } }, { writeHead: () => { }, end: () => { } });
  const uniqueRegistryRoots = new Set(Object.values(REGISTRY_ROOTS)).size;
  await poll('GET'); await poll('GET'); await poll('GET');
  assert.equal(regCalls, uniqueRegistryRoots, 'Three reads ask each unique registry root once');
  await poll('POST');
  assert.equal(regCalls, 2 * uniqueRegistryRoots, 'A setup asks each unique registry root again');
  // The browser's own records, read as Codex's checker reads them: Secure
  // Preferences, then Preferences; state 0 or a disable reason is off; an
  // unpacked copy counts by its folder, a store copy by a version folder under
  // Extensions\<id>; only Default and Profile N are profiles.
  const devId = EXTENSION_IDS[0], storeId = 'abcdefghijklmnopabcdefghijklmnop';
  const stores = { chrome: null, edge: { id: storeId, listed: true } };
  const edgeUrl = 'https://microsoftedge.microsoft.com/addons/detail/' + storeId;
  const userData = path.join(localAppData, 'Microsoft', 'Edge', 'User Data');
  const profile = (name, file, settings) => {
    const dir = path.join(userData, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'Preferences'), JSON.stringify({ browser: {} }));
    if (file) writeFileSync(path.join(dir, file), JSON.stringify({ extensions: { settings } }));
    return dir;
  };
  assert.deepEqual(await extensionInProfiles('edge', { localAppData }), { profiles: 0, installed: false, enabled: false });
  const unpackedCopy = path.join(localAppData, 'unpacked-copy');
  mkdirSync(unpackedCopy, { recursive: true });
  profile('Default', 'Secure Preferences', { [devId]: { path: unpackedCopy, state: 1 } });
  assert.deepEqual(await extensionInProfiles('edge', { localAppData }), { profiles: 1, installed: true, enabled: true });
  await new Promise(resolve => setTimeout(resolve, 20));
  profile('Default', 'Secure Preferences', { [devId]: { path: unpackedCopy, disable_reasons: [1] } });
  assert.deepEqual(await extensionInProfiles('edge', { localAppData }), { profiles: 1, installed: true, enabled: false }, 'Switched off by a disable reason; the changed file is read again');
  rmSync(unpackedCopy, { recursive: true });
  assert.equal((await extensionInProfiles('edge', { localAppData })).installed, false, 'An unpacked copy whose folder is gone is not installed');
  const storeProfile = profile('Profile 2', 'Preferences', { [storeId]: { path: storeId + '\\1.0.0', state: 1 } });
  assert.equal((await extensionInProfiles('edge', { localAppData, ids: extensionIds(stores) })).installed, false, 'A store record needs its version folder');
  mkdirSync(path.join(storeProfile, 'Extensions', storeId, '1.0.0'), { recursive: true });
  assert.deepEqual(await extensionInProfiles('edge', { localAppData, ids: extensionIds(stores) }), { profiles: 2, installed: true, enabled: true });
  assert.equal((await extensionInProfiles('edge', { localAppData })).installed, false, 'Without a listing the store id is not ours');
  // Switching from Load unpacked to the store can leave both IDs in one profile.
  const knownIds = extensionIds(stores);
  const readCoInstalled = () => extensionInProfiles('edge', { localAppData, ids: knownIds });
  const securePreferences = path.join(storeProfile, 'Secure Preferences');
  const writeSecure = settings => writeFileSync(securePreferences, JSON.stringify({ extensions: { settings } }));
  const storeRecord = { path: storeId + '\\1.0.0', state: 1 };
  const disabledDevelopment = { path: unpackedCopy, disable_reasons: [1] };
  mkdirSync(unpackedCopy);
  writeSecure({ [devId]: disabledDevelopment, [storeId]: storeRecord });
  assert.equal((await readCoInstalled()).enabled, true, 'An enabled store version counts alongside a disabled development copy');
  rmSync(unpackedCopy, { recursive: true });
  assert.equal((await readCoInstalled()).enabled, true, 'An obsolete development record cannot hide a valid store installation');
  writeSecure({ [devId]: disabledDevelopment });
  assert.equal((await readCoInstalled()).enabled, true, 'Different known IDs can appear in different preferences files');
  writeSecure({ [storeId]: { ...storeRecord, state: 0 } });
  assert.deepEqual(await readCoInstalled(), { profiles: 2, installed: true, enabled: false }, 'The protected record takes precedence for the same ID');
  writeSecure({ [devId]: disabledDevelopment, [storeId]: storeRecord });
  mkdirSync(path.join(userData, 'System Profile'), { recursive: true });
  writeFileSync(path.join(userData, 'System Profile', 'Preferences'), '{}');
  assert.equal((await extensionInProfiles('edge', { localAppData, ids: extensionIds(stores) })).profiles, 2, 'Only Default and Profile N are profiles');
  // A store listing: its id joins the host's allowed origins, and the route
  // offers its address for that store's browsers only.
  assert.deepEqual(extensionIds(stores), [devId, storeId]);
  assert.deepEqual([storeFor('edge', stores)?.url, storeFor('chrome', stores), storeFor('brave', stores)], [edgeUrl, null, null]);
  const withStore = await installExtensionHost({ pluginRoot, localAppData, hostName, browsers: [], ids: extensionIds(stores), native: false });
  assert.deepEqual(JSON.parse(readFileSync(withStore.manifest, 'utf8')).allowed_origins, [`chrome-extension://${devId}/`, `chrome-extension://${storeId}/`]);
  const storeRoute = createBrowserExtensionHandler({ allowed: () => true, stateFile, localAppData, hostName, browsers: () => ['edge', 'chrome'], stores });
  const answer = {};
  await storeRoute({ method: 'GET', headers: { 'x-wcu-request': '1' } }, { writeHead: status => { answer.status = status; }, end: text => { answer.body = JSON.parse(text); } });
  assert.deepEqual(answer.body.browsers.map(item => [item.id, item.store, item.inProfile]), [
    ['edge', edgeUrl, { installed: true, enabled: true }],
    ['chrome', null, { installed: false, enabled: false }],
    ['firefox', null, null],
  ]);
  const chromeDraft = { id: storeId, listed: false };
  const draftStores = { chrome: chromeDraft, edge: null };
  assert.deepEqual(extensionIds(draftStores), [devId, storeId], 'A private draft ID can connect');
  const installInfo = async stores => {
    const route = createBrowserExtensionHandler({ allowed: () => true, stateFile, localAppData, hostName, browsers: () => ['edge', 'chrome'], stores });
    let entries;
    await route({ method: 'GET', headers: { 'x-wcu-request': '1' } }, { writeHead() {}, end(body) { entries = JSON.parse(body).browsers; } });
    return entries.map(({ id, store, otherStore }) => [id, store, Boolean(otherStore)]);
  };
  assert.deepEqual(await installInfo(draftStores), [['edge', null, false], ['chrome', null, false], ['firefox', null, false]]);
  const publicStores = { chrome: { ...chromeDraft, listed: true }, edge: null };
  const chromeUrl = 'https://chromewebstore.google.com/detail/' + storeId;
  assert.deepEqual(await installInfo(publicStores), [['edge', chromeUrl, true], ['chrome', chromeUrl, false], ['firefox', null, false]]);
  assert.equal(storeFor('chrome')?.url,'https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp');
  assert.equal(storeFor('edge')?.url,'https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga');
  assert.equal(storeFor('chrome',undefined,'zh-CN')?.url,'https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=zh-CN');
  assert.equal(storeFor('chrome',undefined,'en')?.url,'https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=en');
  assert.equal(storeFor('edge',undefined,'zh-CN')?.url,'https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=zh-CN');
  assert.equal(storeFor('edge',undefined,'en')?.url,'https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=en');
  assert.equal(storeFor('chrome',undefined,'fr-FR')?.url,'https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp','Unsupported hl parameter is ignored');
  const storeActions = [];
  const openRoute = createBrowserExtensionHandler({
    allowed: () => true, stores: publicStores, browsers: () => ['edge', 'chrome'],
    setup: async () => { storeActions.push('setup'); },
    openStore: async (browser, url) => { storeActions.push([browser, url]); },
  });
  const requestOpen = async (method, query, headers = { 'x-wcu-request': '1' }) => {
    let result;
    await openRoute({ method, url: '/dsh-computer-use-win/api/browser-extension?' + query, headers },
      { writeHead(status) { result = status; }, end() {} });
    return result;
  };
  assert.equal(await requestOpen('GET','openStore=chrome'),405);
  assert.equal(await requestOpen('POST','openStore=chrome',{}),403);
  assert.equal(await requestOpen('POST','openStore=brave'),404);
  assert.equal(await requestOpen('POST','openStore=https%3A%2F%2Fexample.com'),404);
  assert.deepEqual(storeActions,[]);
  assert.equal(await requestOpen('POST','openStore=chrome&hl=en'),200);
  assert.equal(await requestOpen('POST','openStore=edge&hl=zh-CN'),200);
  assert.deepEqual(storeActions,['setup',['chrome',chromeUrl+'?hl=en'],'setup',['edge',chromeUrl+'?hl=zh-CN']]);
  assert.deepEqual(await installInfo({ ...publicStores, edge: stores.edge }), [['edge', edgeUrl, false], ['chrome', chromeUrl, false], ['firefox', null, false]]);
  const bothStoresRoute = createBrowserExtensionHandler({ allowed: () => true, stateFile, localAppData, hostName, browsers: () => ['edge', 'chrome'], stores: { ...publicStores, edge: stores.edge } });
  let bothZh, bothEn;
  await bothStoresRoute({ method: 'GET', url: '/dsh-computer-use-win/api/browser-extension?hl=zh-CN', headers: { 'x-wcu-request': '1' } }, { writeHead() {}, end(body) { bothZh = JSON.parse(body).browsers; } });
  await bothStoresRoute({ method: 'GET', url: '/dsh-computer-use-win/api/browser-extension?hl=en', headers: { 'x-wcu-request': '1' } }, { writeHead() {}, end(body) { bothEn = JSON.parse(body).browsers; } });
  assert.deepEqual(bothZh.map(b => [b.id, b.store, b.altStore ?? null]), [['edge', edgeUrl + '?hl=zh-CN', chromeUrl + '?hl=zh-CN'], ['chrome', chromeUrl + '?hl=zh-CN', null], ['firefox', null, null]]);
  assert.deepEqual(bothEn.map(b => [b.id, b.store, b.altStore ?? null]), [['edge', edgeUrl + '?hl=en', chromeUrl + '?hl=en'], ['chrome', chromeUrl + '?hl=en', null], ['firefox', null, null]]);
  // Issue #159: settings card discovery follows extensionBrowsersFor(settings),
  // exposing official store link for custom-path Chrome while keeping openStore
  // strictly gated to standard install roots (launchableBrowsers).
  {
    const customOnlyData = mkdtempSync(path.join(os.tmpdir(), 'wcu-extension-159-route-'));
    const customStateFile = path.join(customOnlyData, 'browser-extension.json');
    let currentSettings = { browserApp: 'custom', browserPath: customChrome };
    let currentEnv = {};
    const customOpenCalls = [];
    let customSetupCalls = 0;
    const customRoute = createBrowserExtensionHandler({
      allowed: () => true,
      stateFile: customStateFile,
      localAppData: customOnlyData,
      hostName: `${hostName}.159`,
      browsers: () => extensionBrowsersFor(currentSettings, currentEnv),
      launchableBrowsers: () => installedBrowsers(currentEnv),
      stores: { ...publicStores, edge: stores.edge },
      setup: async () => { customSetupCalls++; return { registrations: { chrome: 'added', edge: 'added' } }; },
      openStore: async (browser, url) => { customOpenCalls.push([browser, url]); },
    });
    const ask159 = async (method, url = '/dsh-computer-use-win/api/browser-extension') => {
      const reply = {};
      await customRoute({ method, url, headers: { host: '127.0.0.1:7000', 'x-wcu-request': '1' } },
        { writeHead: status => { reply.status = status; }, end: text => { reply.body = JSON.parse(text); } });
      return reply;
    };
    try {
      const firstOnly = await ask159('GET', '/dsh-computer-use-win/api/browser-extension?hl=zh-CN');
      assert.equal(firstOnly.status, 200);
      assert.deepEqual(
        firstOnly.body.browsers.map(b => [b.id, b.installed, b.canOpenStore, Boolean(b.customPath), b.store]),
        [
          ['edge', false, false, false, edgeUrl + '?hl=zh-CN'],
          ['chrome', true, false, true, chromeUrl + '?hl=zh-CN'],
          ['firefox', false, false, false, null],
        ],
        'Custom-path-only Chrome with zero seen/live history still surfaces official store URL and customPath flag'
      );
      const blockedOpen = await ask159('POST', '/dsh-computer-use-win/api/browser-extension?openStore=chrome&hl=zh-CN');
      assert.equal(blockedOpen.status, 404, 'openStore must refuse custom-path-only Chrome and never spawn browserPath');
      assert.equal(customSetupCalls, 0);
      assert.deepEqual(customOpenCalls, []);

      // Hot-switching to an invalid custom path marks Chrome uninstalled immediately
      // while keeping the pinned ['edge', 'chrome', 'firefox'] order.
      currentSettings = { browserApp: 'custom', browserPath: electronFake };
      assert.deepEqual(
        (await ask159('GET')).body.browsers.map(b => [b.id, b.installed, b.registered, b.connected, Boolean(b.customPath)]),
        [
          ['edge', false, false, false, false],
          ['chrome', false, false, false, false],
          ['firefox', false, false, false, false],
        ],
      );

      // Standard Edge + custom Chrome coexist: Edge can launch store, custom Chrome cannot.
      currentEnv = { ProgramFiles: programs };
      currentSettings = { browserApp: 'custom', browserPath: customChrome };
      const mixed = await ask159('GET', '/dsh-computer-use-win/api/browser-extension?hl=en');
      assert.deepEqual(
        mixed.body.browsers.map(b => [b.id, b.installed, b.canOpenStore, Boolean(b.customPath), b.store]),
        [
          ['edge', true, true, false, edgeUrl + '?hl=en'],
          ['chrome', true, false, true, chromeUrl + '?hl=en'],
          ['firefox', false, false, false, null],
        ]
      );
      assert.equal((await ask159('POST', '/dsh-computer-use-win/api/browser-extension?openStore=edge&hl=en')).status, 200);
      assert.deepEqual(customOpenCalls, [['edge', edgeUrl + '?hl=en']]);
      assert.equal((await ask159('POST', '/dsh-computer-use-win/api/browser-extension?openStore=chrome&hl=en')).status, 404);
      assert.equal(customOpenCalls.length, 1, 'Custom-path Chrome must still never trigger openStore');

      // After connecting from custom-path Chrome, GET reflects connected: true.
      writeFileSync(customStateFile, JSON.stringify({ browsers: [{ id: 'c1', app: 'chrome', product: 'Chrome/134.0.0.0' }] }));
      const connected = (await ask159('GET')).body.browsers.find(b => b.id === 'chrome');
      assert.equal(connected.connected, true);
      assert.equal(connected.customPath, true);
      assert.equal(connected.canOpenStore, false);
    } finally {
      rmSync(customOnlyData, { recursive: true, force: true });
    }
  }
  // Settings route pinned browsers: Edge, Chrome, Firefox are always returned
  // in fixed order ['edge', 'chrome', 'firefox'] even when none are installed
  // (without scanning profiles for absent browsers); Brave and Chromium append
  // only when installed, previously seen, or currently connected.
  {
    const pinnedData = mkdtempSync(path.join(os.tmpdir(), 'wcu-extension-pinned-'));
    const pinnedStateFile = path.join(pinnedData, 'browser-extension.json');
    const pinnedHostDir = path.join(pinnedData, 'dsh-computer-use-win', 'browser-host');
    const pinnedFxExtDir = path.join(pinnedData, 'dsh-computer-use-win', 'browser-extension-firefox');
    mkdirSync(pinnedHostDir, { recursive: true });
    mkdirSync(pinnedFxExtDir, { recursive: true });
    writeFileSync(path.join(pinnedFxExtDir, 'manifest.json'), JSON.stringify({ version: '0.2.0' }));
    const pinnedHostName = `${hostName}.pinned`;
    let currentBrowsers = [];
    const scannedProfiles = [];
    const mockPinnedRegMap = new Map();
    const mockPinnedReg = async (cmd, key) => {
      const k = key.toLowerCase();
      if (cmd === 'query' && mockPinnedRegMap.has(k)) {
        return { status: 0, stdout: `\r\n${key}\r\n    (Default)    REG_SZ    ${mockPinnedRegMap.get(k)}\r\n` };
      }
      return { status: 1, stdout: '' };
    };
    const pinnedRoute = createBrowserExtensionHandler({
      allowed: () => true,
      stateFile: pinnedStateFile,
      localAppData: pinnedData,
      hostName: pinnedHostName,
      reg: mockPinnedReg,
      browsers: () => currentBrowsers,
      profiles: async id => {
        scannedProfiles.push(id);
        return { profiles: 1, installed: false, enabled: false };
      },
    });
    const askPinned = async (url = '/dsh-computer-use-win/api/browser-extension?hl=zh-CN') => {
      const reply = {};
      await pinnedRoute(
        { method: 'GET', url, headers: { host: '127.0.0.1:7000', 'x-wcu-request': '1' } },
        { writeHead: status => { reply.status = status; }, end: text => { reply.body = JSON.parse(text); } },
      );
      return reply;
    };
    try {
      // 1) No browsers installed, no seen history, no live connections.
      const noneRes = await askPinned();
      assert.equal(noneRes.status, 200);
      assert.deepEqual(
        noneRes.body.browsers.map(b => b.id),
        ['edge', 'chrome', 'firefox'],
        'When no browser is installed, edge/chrome/firefox stay pinned without brave/chromium',
      );
      assert.deepEqual(
        scannedProfiles,
        [],
        'Must skip local profile disk scans for uninstalled pinned browsers with no seen/live presence',
      );
      assert.deepEqual(
        noneRes.body.browsers.map(b => ({
          id: b.id,
          installed: b.installed,
          registered: b.registered,
          connected: b.connected,
          canOpenStore: b.canOpenStore,
          product: b.product,
          seenAt: b.seenAt,
          inProfile: b.inProfile,
          page: b.page,
          store: b.store,
          altStore: b.altStore ?? null,
          folder: b.folder ?? null,
        })),
        [
          {
            id: 'edge',
            installed: false,
            registered: false,
            connected: false,
            canOpenStore: false,
            product: null,
            seenAt: null,
            inProfile: null,
            page: 'edge://extensions',
            store: storeFor('edge', undefined, 'zh-CN').url,
            altStore: storeFor('chrome', undefined, 'zh-CN').url,
            folder: null,
          },
          {
            id: 'chrome',
            installed: false,
            registered: false,
            connected: false,
            canOpenStore: false,
            product: null,
            seenAt: null,
            inProfile: null,
            page: 'chrome://extensions',
            store: storeFor('chrome', undefined, 'zh-CN').url,
            altStore: null,
            folder: null,
          },
          {
            id: 'firefox',
            installed: false,
            registered: false,
            connected: false,
            canOpenStore: false,
            product: null,
            seenAt: null,
            inProfile: null,
            page: 'about:addons',
            store: storeFor('firefox', undefined, 'zh-CN').url,
            altStore: null,
            folder: pinnedFxExtDir,
          },
        ],
      );

      // 2) Brave and Chromium installed (out of order) append after fixed edge -> chrome -> firefox.
      scannedProfiles.length = 0;
      currentBrowsers = ['chromium', 'chrome', 'brave'];
      const withSecondary = await askPinned();
      assert.deepEqual(
        withSecondary.body.browsers.map(b => [b.id, b.installed]),
        [
          ['edge', false],
          ['chrome', true],
          ['firefox', false],
          ['chromium', true],
          ['brave', true],
        ],
        'Primary three stay in fixed edge -> chrome -> firefox order while installed brave/chromium append',
      );
      assert.deepEqual(
        scannedProfiles,
        ['chrome', 'chromium', 'brave'],
        'Profile scan runs only for browsers with installed/seen/live presence',
      );

      // 3) Shared Chrome/Brave registry key must not mark uninstalled Chrome as registered.
      scannedProfiles.length = 0;
      currentBrowsers = ['brave'];
      const manifestPath = path.join(pinnedHostDir, `${pinnedHostName}.json`);
      mockPinnedRegMap.set(`hkcu\\software\\google\\chrome\\nativemessaginghosts\\${pinnedHostName}`.toLowerCase(), manifestPath);
      const braveOnlyReply = {};
      await pinnedRoute(
        { method: 'POST', url: '/dsh-computer-use-win/api/browser-extension', headers: { host: '127.0.0.1:7000', 'x-wcu-request': '1' } },
        { writeHead: status => { braveOnlyReply.status = status; }, end: text => { braveOnlyReply.body = JSON.parse(text); } },
      );
      assert.deepEqual(
        braveOnlyReply.body.browsers.map(b => [b.id, b.installed, b.registered]),
        [
          ['edge', false, false],
          ['chrome', false, false],
          ['firefox', false, false],
          ['brave', true, true],
        ],
      );
      assert.deepEqual(scannedProfiles, ['brave']);

      // 4) Uninstalled Brave (seen) and Chromium (live) also append after fixed primary three.
      scannedProfiles.length = 0;
      currentBrowsers = [];
      writeFileSync(path.join(pinnedHostDir, 'seen.json'), JSON.stringify({
        brave: { product: 'Brave/134.0.0.0', at: '2026-12-21T00:00:00.000Z' },
      }));
      writeFileSync(pinnedStateFile, JSON.stringify({
        browsers: [{ id: 'cr1', app: 'chromium', product: 'Chromium/134.0.0.0' }],
      }));
      const seenAndLive = await askPinned();
      assert.deepEqual(
        seenAndLive.body.browsers.map(b => [b.id, b.installed, b.connected, Boolean(b.seenAt)]),
        [
          ['edge', false, false, false],
          ['chrome', false, false, false],
          ['firefox', false, false, false],
          ['brave', false, false, true],
          ['chromium', false, true, false],
        ],
      );
      assert.deepEqual(scannedProfiles, ['brave', 'chromium']);
    } finally {
      rmSync(pinnedData, { recursive: true, force: true });
    }
  }
  // Issue #246: official Firefox installed in a non-default fixed-drive folder
  // (e.g. D:\Firefox) is detected via bounded read-only registry metadata for
  // extension UI + native-host registration without mutating installedBrowsers()
  // or expanding openBrowserStore() / launchableBrowsers.
  {
    const realTmp = realpathSync.native(os.tmpdir());
    const fx246Root = mkdtempSync(path.join(realTmp, 'wcu-fx246-'));
    const fxDrive = fx246Root[0].toUpperCase();
    const otherDrive = fxDrive === 'Z' ? 'Y' : 'Z';
    const makeFxInstall = (subDir, { iniSubdir = false, iniContent = '[App]\nVendor=Mozilla\nName=Firefox\nID={ec8030f7-c20a-464f-9b0e-13a3a9e97384}\n' } = {}) => {
      const dir = path.join(fx246Root, subDir);
      mkdirSync(iniSubdir ? path.join(dir, 'browser') : dir, { recursive: true });
      const exe = path.join(dir, 'firefox.exe');
      writeFileSync(exe, 'fx-fixture');
      if (iniContent !== null) {
        writeFileSync(path.join(iniSubdir ? path.join(dir, 'browser') : dir, 'application.ini'), iniContent, 'utf8');
      }
      return { dir, exe };
    };
    try {
      invalidateInstalledBrowsersCache();
      // 1) installedBrowsers({}) stays pure and never hits real OS registry.
      assert.deepEqual(installedBrowsers({}), []);
      assert.deepEqual(installedBrowsers({ ProgramFiles: programs }), ['edge']);

      // 2) Positive detection: standard custom drive folder, Chinese folder name,
      //    browser/application.ini layout, and Uninstall-only (InstallLocation + firefox.exe,
      //    no App Paths & no Mozilla\Main) plus stale-entry fallback.
      const fxMain = makeFxInstall('Firefox');
      const fxZh = makeFxInstall('测试火狐');
      const fxApostrophe = makeFxInstall("O'Brien\\Firefox");
      const fxSubIni = makeFxInstall('FirefoxSubIni', { iniSubdir: true });
      const fxUninstallOnly = makeFxInstall('UninstallOnlyFx');
      assert.equal(verifyRegisteredFirefoxExecutable(fxMain.exe, { fixedDrives: [fxDrive] }), true);
      assert.equal(verifyRegisteredFirefoxExecutable(fxZh.exe, { fixedDrives: [fxDrive] }), true, 'Chinese folder path must pass');
      assert.equal(verifyRegisteredFirefoxExecutable(fxApostrophe.exe, { fixedDrives: [fxDrive] }), true, 'Legal Windows folder name with apostrophe (O\'Brien) must pass');
      assert.equal(verifyRegisteredFirefoxExecutable(fxSubIni.exe, { fixedDrives: [fxDrive] }), true, 'browser/application.ini layout must pass');
      assert.equal(
        await detectRegisteredFirefox({
          env: {},
          query: async () => ({
            candidates: [path.join(fx246Root, 'DeletedOld', 'firefox.exe'), path.join(fxUninstallOnly.dir, 'firefox.exe')],
            fixedDrives: [fxDrive],
          }),
        }),
        true,
        'Uninstall InstallLocation-only candidate (without App Paths) must be detected even after a stale entry',
      );
      // Confirm fixed PowerShell script queries Mozilla Firefox Main\PathToExe & Uninstall\Mozilla Firefox* InstallLocation only,
      // and isolate exceptions per-branch so an unreadable Mozilla Firefox key still reads Uninstall Chinese paths cleanly.
      const extInstallSrc = readFileSync(path.join(pluginRoot, 'mcp', 'browser-extension-install.mjs'), 'utf8');
      assert.match(extInstallSrc, /Software\\\\Mozilla\\\\Mozilla Firefox/);
      assert.match(extInstallSrc, /PathToExe/);
      assert.match(extInstallSrc, /Software\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Uninstall/);
      assert.match(extInstallSrc, /InstallLocation/);
      assert.match(extInstallSrc, /Registry64.*Registry32/);
      assert.doesNotMatch(extInstallSrc, /FirefoxURL-|DisplayIcon|UninstallString/);
      {
        const scriptMatch = /const REGISTERED_FIREFOX_QUERY_SCRIPT = (\[[\s\S]*?\]\.join\('\\n'\));/.exec(extInstallSrc);
        assert.ok(scriptMatch, 'REGISTERED_FIREFOX_QUERY_SCRIPT literal must exist');
        // Execute the exact shipped PowerShell query script with an in-memory stubbed RegistryKey
        // where Software\Mozilla\Mozilla Firefox throws UnauthorizedAccessException while Uninstall
        // holds a Chinese InstallLocation (zero real Windows registry reads or writes).
        const rawScript = Function(`return (${scriptMatch[1]});`)();
        const stubbedScript = rawScript.replaceAll('[Microsoft.Win32.RegistryKey]', '[WcuTestFakeRegKey]');
        const psHarness = [
          'Add-Type -TypeDefinition @"',
          'using System;',
          'using Microsoft.Win32;',
          'public class WcuTestFakeRegKey : IDisposable {',
          '  private readonly string _path;',
          '  public static string UninstallDir = "";',
          '  public WcuTestFakeRegKey(string p) { _path = p; }',
          '  public static WcuTestFakeRegKey OpenBaseKey(RegistryHive h, RegistryView v) {',
          '    return new WcuTestFakeRegKey(h.ToString() + ":" + v.ToString());',
          '  }',
          '  public WcuTestFakeRegKey OpenSubKey(string name, bool writable) {',
          '    if (name == @"Software\\Mozilla\\Mozilla Firefox") throw new UnauthorizedAccessException("blocked");',
          '    if (name == @"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall") return new WcuTestFakeRegKey("UNINST");',
          '    if (_path == "UNINST" && name == "Mozilla Firefox Bad (x64)") throw new UnauthorizedAccessException("subkey blocked");',
          '    if (_path == "UNINST" && name == "Mozilla Firefox 162.0.2 (x64 zh-CN)") return new WcuTestFakeRegKey("FX_OK");',
          '    return null;',
          '  }',
          '  public string[] GetSubKeyNames() {',
          '    if (_path == "UNINST") return new[] { "OtherApp", "Mozilla Firefox Bad (x64)", "Mozilla Firefox 162.0.2 (x64 zh-CN)" };',
          '    return new string[0];',
          '  }',
          '  public RegistryValueKind GetValueKind(string n) { return RegistryValueKind.String; }',
          '  public object GetValue(string n, object d, RegistryValueOptions o) {',
          '    if (_path == "FX_OK" && n == "InstallLocation") return UninstallDir;',
          '    return d;',
          '  }',
          '  public void Dispose() {}',
          '}',
          '"@',
          '[WcuTestFakeRegKey]::UninstallDir = $env:WCU_TEST_FX_ZH_DIR',
          stubbedScript,
        ].join('\n');
        const psRun = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psHarness], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 15000,
          env: { ...process.env, WCU_TEST_FX_ZH_DIR: fxZh.dir },
        });
        assert.equal(psRun.status, 0, `Fault-injected query script must exit 0: ${psRun.stderr}`);
        const parsedStub = JSON.parse(psRun.stdout.replace(/^\uFEFF/, '').trim());
        assert.ok(
          Array.isArray(parsedStub.candidates) && parsedStub.candidates.includes(fxZh.exe),
          `Uninstall Chinese path must still be returned when Mozilla Firefox key & sibling Uninstall subkey throw: ${JSON.stringify(parsedStub)}`,
        );
        assert.equal(verifyRegisteredFirefoxExecutable(parsedStub.candidates[0], { fixedDrives: parsedStub.fixedDrives }), true);

        // Single-element subkey array regression (PS 5.1/7 try-expression unwrap):
        // no CurrentVersion, no Uninstall, only ONE version subkey under Mozilla Firefox.
        const singleSubkeyHarness = [
          'Add-Type -TypeDefinition @"',
          'using System;',
          'using Microsoft.Win32;',
          'public class WcuTestFakeRegKey : IDisposable {',
          '  private readonly string _path;',
          '  public static string SingleExe = "";',
          '  public WcuTestFakeRegKey(string p) { _path = p; }',
          '  public static WcuTestFakeRegKey OpenBaseKey(RegistryHive h, RegistryView v) {',
          '    return new WcuTestFakeRegKey(h.ToString() + ":" + v.ToString());',
          '  }',
          '  public WcuTestFakeRegKey OpenSubKey(string name, bool writable) {',
          '    if (name == @"Software\\Mozilla\\Mozilla Firefox") return new WcuTestFakeRegKey("MOZ");',
          '    if (_path == "MOZ" && name == @"162.0.2 (x64 zh-CN)\\Main") return new WcuTestFakeRegKey("MAIN");',
          '    return null;',
          '  }',
          '  public string[] GetSubKeyNames() {',
          '    if (_path == "MOZ") return new[] { "162.0.2 (x64 zh-CN)" };',
          '    return new string[0];',
          '  }',
          '  public RegistryValueKind GetValueKind(string n) { return RegistryValueKind.String; }',
          '  public object GetValue(string n, object d, RegistryValueOptions o) {',
          '    if (_path == "MAIN" && n == "PathToExe") return SingleExe;',
          '    return d;',
          '  }',
          '  public void Dispose() {}',
          '}',
          '"@',
          '[WcuTestFakeRegKey]::SingleExe = $env:WCU_TEST_FX_SINGLE_EXE',
          stubbedScript,
        ].join('\n');
        const singleRun = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', singleSubkeyHarness], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 15000,
          env: { ...process.env, WCU_TEST_FX_SINGLE_EXE: fxMain.exe },
        });
        assert.equal(singleRun.status, 0, `Single-subkey query script must exit 0: ${singleRun.stderr}`);
        const parsedSingle = JSON.parse(singleRun.stdout.replace(/^\uFEFF/, '').trim());
        assert.ok(
          Array.isArray(parsedSingle.candidates) && parsedSingle.candidates.includes(fxMain.exe),
          `Single version subkey without CurrentVersion must not unwrap into chars: ${JSON.stringify(parsedSingle)}`,
        );
      }

      // 3) Strict security rejections: UNC, device paths, mapped network drive,
      //    NTFS ADS, CLI args/quotes, traversal, wrong basename, directory named exe,
      //    junction/symlink reparse jump, bad/missing/oversized application.ini, timeout/error.
      const fxNoIni = makeFxInstall('NoIniFx', { iniContent: null });
      const fxWrongId = makeFxInstall('WrongIdFx', { iniContent: '[App]\nID={00000000-0000-0000-0000-000000000000}\n' });
      const fxHugeIni = makeFxInstall('HugeIniFx', { iniContent: '[App]\nID={ec8030f7-c20a-464f-9b0e-13a3a9e97384}\n' + 'A'.repeat(70000) });
      const fxWrongExeDir = path.join(fx246Root, 'WrongNameFx');
      mkdirSync(fxWrongExeDir, { recursive: true });
      const fxWrongExe = path.join(fxWrongExeDir, 'notfirefox.exe');
      writeFileSync(fxWrongExe, 'x');
      writeFileSync(path.join(fxWrongExeDir, 'application.ini'), '[App]\nID={ec8030f7-c20a-464f-9b0e-13a3a9e97384}\n');
      const fxDirAsExe = path.join(fx246Root, 'DirAsExe', 'firefox.exe');
      mkdirSync(fxDirAsExe, { recursive: true });
      const fxJunction = path.join(fx246Root, 'FxJunction');
      symlinkSync(fxMain.dir, fxJunction, 'junction');
      const badCandidates = [
        '\\\\server\\share\\Firefox\\firefox.exe',
        `\\\\?\\${fxMain.exe}`,
        `\\\\.\\${fxMain.exe}`,
        `${fxMain.exe}:stream`,
        `"${fxMain.exe}"`,
        `"${fxApostrophe.exe}"`,
        `${fxMain.exe} -osint -url https://example.com`,
        `${fxApostrophe.exe} -osint`,
        `${fx246Root}\\Firefox\\..\\Firefox\\firefox.exe`,
        fxMain.exe.replaceAll('\\', '/'),
        fxWrongExe,
        fxDirAsExe,
        path.join(fxJunction, 'firefox.exe'),
        fxNoIni.exe,
        fxWrongId.exe,
        fxHugeIni.exe,
        path.join(fx246Root, 'DoesNotExist', 'firefox.exe'),
        'firefox.exe',
        '',
      ];
      for (const bad of badCandidates) {
        assert.equal(verifyRegisteredFirefoxExecutable(bad, { fixedDrives: [fxDrive] }), false, `must reject: ${bad}`);
      }
      // Mapped network / non-fixed drive rejected before disk touch
      assert.equal(verifyRegisteredFirefoxExecutable(fxMain.exe, { fixedDrives: [otherDrive] }), false, 'non-fixed drive letter must be rejected');
      assert.equal(verifyRegisteredFirefoxExecutable(fxMain.exe, { fixedDrives: [] }), false, 'empty fixedDrives must fail closed');
      // Timeout / thrown error fails closed to boolean false without throwing or leaking error text
      assert.equal(
        await detectRegisteredFirefox({ env: {}, query: async () => { throw new Error('SECRET_PATH_LEAK'); } }),
        false,
      );

      // 4) Zero-subprocess fast paths (standard Firefox present, WSL, non-win32),
      //    short TTL negative cache, concurrent coalescing, and fresh refresh superseding stale in-flight.
      const stdFxPrograms = mkdtempSync(path.join(realTmp, 'wcu-fx246-std-'));
      mkdirSync(path.join(stdFxPrograms, 'Mozilla Firefox'), { recursive: true });
      writeFileSync(path.join(stdFxPrograms, 'Mozilla Firefox', 'firefox.exe'), '');
      let queryCalls = 0;
      const countingQuery = async () => { queryCalls++; return { candidates: [], fixedDrives: [fxDrive] }; };
      assert.equal(await detectRegisteredFirefox({ env: { ProgramFiles: stdFxPrograms }, query: countingQuery }), true);
      assert.equal(queryCalls, 0, 'Standard Firefox root must short-circuit with zero registry queries');
      assert.equal(await detectRegisteredFirefox({ env: {}, inWsl: true, query: countingQuery }), false);
      assert.equal(await detectRegisteredFirefox({ env: {}, platform: 'linux', query: countingQuery }), false);
      assert.equal(queryCalls, 0, 'WSL and non-win32 must short-circuit with zero registry queries');
      rmSync(stdFxPrograms, { recursive: true, force: true });

      invalidateRegisteredFirefoxCache();
      let missCalls = 0;
      const missQuery = async () => { missCalls++; return { candidates: [], fixedDrives: [fxDrive] }; };
      assert.equal(await detectRegisteredFirefox({ env: {}, query: missQuery, useCache: true, ttlMs: 10000 }), false);
      assert.equal(await detectRegisteredFirefox({ env: {}, query: missQuery, useCache: true, ttlMs: 10000 }), false);
      assert.equal(missCalls, 1, 'Negative cache must avoid repeated probes within TTL');

      invalidateRegisteredFirefoxCache();
      let resolveSlow;
      let coalesceCalls = 0;
      const slowMissQuery = () => {
        coalesceCalls++;
        return new Promise(resolve => { resolveSlow = resolve; });
      };
      const p1 = detectRegisteredFirefox({ env: {}, query: slowMissQuery, useCache: true, ttlMs: 10000 });
      const p2 = detectRegisteredFirefox({ env: {}, query: slowMissQuery, useCache: true, ttlMs: 10000 });
      assert.equal(coalesceCalls, 1, 'Concurrent probes must coalesce into one in-flight call');
      // Trigger explicit fresh refresh while older slow probe is still pending
      const freshHit = await detectRegisteredFirefox({
        env: {},
        fresh: true,
        useCache: true,
        ttlMs: 10000,
        query: async () => ({ candidates: [fxMain.exe], fixedDrives: [fxDrive] }),
      });
      assert.equal(freshHit, true);
      // Now settle the older stale in-flight probe with false; it must NOT overwrite
      // the newer true cache AND returns the newer authoritative truth instead of stale false.
      resolveSlow({ candidates: [], fixedDrives: [fxDrive] });
      assert.equal(await p1, true, 'Superseded stale probe must resolve to newer fresh cache truth');
      assert.equal(await p2, true);
      let afterRefreshCalls = 0;
      assert.equal(
        await detectRegisteredFirefox({ env: {}, useCache: true, ttlMs: 10000, query: async () => { afterRefreshCalls++; return { candidates: [], fixedDrives: [fxDrive] }; } }),
        true,
        'Stale in-flight probe must not overwrite newer fresh cache',
      );
      assert.equal(afterRefreshCalls, 0);

      // Reverse stale-true vs fresh-false race: an older hanging probe returning true
      // must neither overwrite a newer fresh=false cache nor return stale true.
      invalidateRegisteredFirefoxCache();
      let resolveOldTrue;
      const oldTruePromise = detectRegisteredFirefox({
        env: {},
        useCache: true,
        ttlMs: 10000,
        query: () => new Promise(resolve => { resolveOldTrue = resolve; }),
      });
      const freshFalse = await detectRegisteredFirefox({
        env: {},
        fresh: true,
        useCache: true,
        ttlMs: 10000,
        query: async () => ({ candidates: [], fixedDrives: [fxDrive] }),
      });
      assert.equal(freshFalse, false);
      resolveOldTrue({ candidates: [fxMain.exe], fixedDrives: [fxDrive] });
      assert.equal(await oldTruePromise, false, 'Superseded old-true probe must yield newer fresh-false truth');
      let afterFalseCalls = 0;
      assert.equal(
        await detectRegisteredFirefox({ env: {}, useCache: true, ttlMs: 10000, query: async () => { afterFalseCalls++; return { candidates: [fxMain.exe], fixedDrives: [fxDrive] }; } }),
        false,
        'Superseded old-true probe must not poison fresh-false cache',
      );
      assert.equal(afterFalseCalls, 0);
      invalidateRegisteredFirefoxCache();

      // 5) Settings route integration:
      //    a) Edge standard + registry-only Firefox: GET has 0 setup calls, Firefox installed=true,
      //       canOpenStore=false, customPath omitted, valid AMO URL, POST ?openStore=firefox -> 404 (0 setup, 0 spawn),
      //       POST ?openStore=edge -> 200 (Edge default unchanged).
      //    b) Firefox-only non-default: installed=true, canOpenStore=false, POST ?openStore=firefox -> 404.
      //    c) Mixed registry Firefox + real custom Brave/Chrome: real custom browser gets customPath=true
      //       and registry Firefox does NOT steal customPath priority (client/src/main.js:6396).
      const route246Data = mkdtempSync(path.join(realTmp, 'wcu-fx246-route-'));
      const route246State = path.join(route246Data, 'browser-extension.json');
      const customBrave246Dir = path.join(fx246Root, 'CustomBrave');
      mkdirSync(path.join(customBrave246Dir, '134.0.0.1'), { recursive: true });
      const customBrave246 = path.join(customBrave246Dir, 'brave.exe');
      writeFileSync(customBrave246, 'brave');
      writeFileSync(path.join(customBrave246Dir, '134.0.0.1', 'chrome.dll'), 'dll');
      assert.equal(extensionBrowserForPath(customBrave246), 'brave');

      let routeEnv = { ProgramFiles: programs };
      let routeCustom = [];
      let registryHasFx = true;
      let routeSetupCalls = 0;
      const routeOpenCalls = [];
      const route246 = createBrowserExtensionHandler({
        allowed: () => true,
        stateFile: route246State,
        localAppData: route246Data,
        hostName: `${hostName}.246`,
        browsers: async () => {
          const base = await resolveInstalledBrowsersWithRegisteredFirefox({
            env: routeEnv,
            query: async () => ({ candidates: registryHasFx ? [fxMain.exe] : [], fixedDrives: [fxDrive] }),
          });
          return [...new Set([...base, ...routeCustom])];
        },
        launchableBrowsers: () => installedBrowsers(routeEnv),
        customBrowsers: () => routeCustom,
        setup: async () => {
          routeSetupCalls++;
          return { registrations: { edge: 'kept', firefox: 'added', brave: 'added' } };
        },
        openStore: async (browser, url) => { routeOpenCalls.push([browser, url]); },
      });
      const ask246 = async (method, url = '/dsh-computer-use-win/api/browser-extension?hl=zh-CN') => {
        const reply = {};
        await route246({ method, url, headers: { host: '127.0.0.1:7000', 'x-wcu-request': '1' } },
          { writeHead: status => { reply.status = status; }, end: text => { reply.body = JSON.parse(text); } });
        return reply;
      };
      try {
        const getEdgeFx = await ask246('GET');
        assert.equal(getEdgeFx.status, 200);
        assert.equal(routeSetupCalls, 0, 'GET must have zero setup/registration side effects');
        const edgeEntry = getEdgeFx.body.browsers.find(b => b.id === 'edge');
        const fxEntry = getEdgeFx.body.browsers.find(b => b.id === 'firefox');
        assert.equal(edgeEntry.installed, true);
        assert.equal(edgeEntry.canOpenStore, true);
        assert.equal(Boolean(edgeEntry.customPath), false);
        assert.equal(fxEntry.installed, true);
        assert.equal(fxEntry.canOpenStore, false, 'Registry-only Firefox must never gain openStore launch permission');
        assert.equal(Boolean(fxEntry.customPath), false, 'Registry-only Firefox must not set customPath');
        assert.equal(fxEntry.store, 'https://addons.mozilla.org/zh-CN/firefox/addon/computer-use-win/');

        const forgedFxOpen = await ask246('POST', '/dsh-computer-use-win/api/browser-extension?openStore=firefox&hl=zh-CN');
        assert.equal(forgedFxOpen.status, 404, 'Forged openStore=firefox must return 404');
        assert.equal(routeSetupCalls, 0, 'Rejected openStore=firefox must not call setup');
        assert.deepEqual(routeOpenCalls, [], 'Rejected openStore=firefox must not spawn browser');

        const edgeOpen = await ask246('POST', '/dsh-computer-use-win/api/browser-extension?openStore=edge&hl=zh-CN');
        assert.equal(edgeOpen.status, 200, 'Standard Edge openStore stays unaffected');
        assert.equal(routeSetupCalls, 1);
        assert.equal(routeOpenCalls.length, 1);
        assert.equal(routeOpenCalls[0][0], 'edge');

        // Firefox-only non-default
        routeEnv = {};
        routeCustom = [];
        const getFxOnly = await ask246('GET');
        assert.deepEqual(
          getFxOnly.body.browsers.map(b => [b.id, b.installed, b.canOpenStore, Boolean(b.customPath)]),
          [
            ['edge', false, false, false],
            ['chrome', false, false, false],
            ['firefox', true, false, false],
          ],
        );
        const blockedFxOnly = await ask246('POST', '/dsh-computer-use-win/api/browser-extension?openStore=firefox&hl=zh-CN');
        assert.equal(blockedFxOnly.status, 404);
        assert.equal(routeSetupCalls, 1);
        assert.equal(routeOpenCalls.length, 1);

        // Mixed: registry-detected Firefox (pinned earlier) + real custom Brave (appended later)
        routeEnv = {};
        routeCustom = ['brave'];
        const getMixedCustom = await ask246('GET');
        assert.deepEqual(
          getMixedCustom.body.browsers.map(b => [b.id, b.installed, b.canOpenStore, Boolean(b.customPath)]),
          [
            ['edge', false, false, false],
            ['chrome', false, false, false],
            ['firefox', true, false, false],
            ['brave', true, false, true],
          ],
        );
        // Mirrors client/src/main.js:6396 custom browser priority selection
        const pickedCustomId = getMixedCustom.body.browsers.find(entry => entry.installed && !entry.connected && entry.customPath)?.id;
        assert.equal(pickedCustomId, 'brave', 'Real custom browser must not be hijacked by registry-detected Firefox');

        // Explicit POST refreshes detection after Firefox appears
        registryHasFx = false;
        routeCustom = [];
        assert.equal((await ask246('GET')).body.browsers.find(b => b.id === 'firefox').installed, false);
        registryHasFx = true;
        const postRefreshed = await ask246('POST');
        assert.equal(postRefreshed.status, 200);
        assert.equal(routeSetupCalls, 2);
        assert.equal(postRefreshed.body.browsers.find(b => b.id === 'firefox').installed, true);
      } finally {
        rmSync(route246Data, { recursive: true, force: true });
      }
    } finally {
      invalidateInstalledBrowsersCache();
      rmSync(fx246Root, { recursive: true, force: true });
    }
  }
  const off = createBrowserExtensionHandler({ allowed: () => false, localAppData });
  const closed = {}; await off({ method: 'GET', headers: { 'x-wcu-request': '1' } }, { writeHead: status => { closed.status = status; }, end: text => { closed.body = JSON.parse(text); } });
  assert.deepEqual(closed.body, { ok: true, available: false, profileFolder: process.env.WCU_BROWSER_PROFILE || path.join(localAppData, 'dsh-computer-use-win', 'agent-browser'), browsers: [] });
  const removed = await uninstallExtensionHost({ localAppData, hostName });
  assert.deepEqual(removed, { chrome: true, edge: true, brave: true, chromium: true, firefox: true });
  for (const browser of all) assert.equal(value(browser), undefined);
  assert.deepEqual((await extensionHostState({ localAppData, hostName })).registrations, { chrome: false, edge: false, brave: false, chromium: false, firefox: false });
  console.log(JSON.stringify({ passed: true, testsNeverRegister: true, installedBrowsersOnly: true, customBrowserPathRegistration: true, registersFourBrowsers: true, idempotent: true, secretKept: true, compiledHost: Boolean(cscPath()), updatesInPlace: true, settingsRoute: true, profileRecords: true, storeListing: true, uninstallRemovesOnlyOurs: true }));
} finally {
  for (const root of new Set(Object.values(REGISTRY_ROOTS))) {
    reg('delete', `${root}\\${hostName}`, '/f');
    reg('delete', `${root}\\${hostName}.custom`, '/f');
  }
}
