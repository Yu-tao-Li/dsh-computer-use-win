import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { BrowserLane } from '../mcp/browser.mjs';
import { checkBrowser, createBrowserCheckHandler, probeChromium } from '../mcp/browser-check.mjs';
import {
  NAT_UNREACHABLE_MESSAGE,
  NETWORKING_UNKNOWN_MESSAGE,
  assertWslDisplay,
  canSweepProfileDir,
  checkWslDisplay,
  classifyAttachFailure,
  currentPidNamespace,
  discoverWindowsUserBrowser,
  findLinuxBrowserExecutable,
  getWslNetworkingInfo,
  getWslNetworkingMode,
  isDrvFsPath,
  isLocalPidAlive,
  isWslEnv,
  parseDevToolsActivePort,
  probeLocalPid,
  resolveWindowsLocalAppData,
  resolveWslAgentDir,
} from '../mcp/browser-wsl.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-wsl-browser-lane-'));

try {
  // 1. Verify mcp/browser.mjs:1362 "Show window" copy fix and zero remaining occurrences
  const forbiddenPhrase = 'Show ' + 'browser window';
  const browserSource = await readFile(path.join(repoRoot, 'mcp/browser.mjs'), 'utf8');
  assert.ok(browserSource.includes('Show window setting'), 'mcp/browser.mjs must use "Show window setting"');
  assert.equal(browserSource.includes(forbiddenPhrase), false, 'mcp/browser.mjs must contain zero occurrences of old phrase');

  // 2. IN_WSL detection with DI
  assert.equal(isWslEnv({ platform: 'win32', env: { WSL_DISTRO_NAME: 'Ubuntu-22.04' } }), false);
  assert.equal(isWslEnv({ platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu-22.04' } }), true);
  assert.equal(isWslEnv({ platform: 'linux', env: { WSL_INTEROP: '/run/WSL/10_interop' } }), true);
  assert.equal(isWslEnv({ platform: 'linux', env: {}, procVersion: 'Linux version 6.6.114.1-microsoft-standard-WSL2', osRelease: '' }), true);
  assert.equal(isWslEnv({ platform: 'linux', env: {}, procVersion: 'Linux version 6.8.0-generic', osRelease: '6.8.0-generic' }), false);

  // 3. Linux browser binary discovery
  {
    const existing = new Set([
      '/usr/bin/chromium',
      '/usr/bin/microsoft-edge',
      '/opt/google/chrome/google-chrome',
      '/home/user/bin/custom-chromium',
      '/home/user/bin/firefox',
      '/home/user/bin/pe-disguised-chrome',
      '/usr/bin/symlink-to-exe',
      '/home/user/bin/symlink-drvfs',
      '/home/user/bin/symlink-to-pe',
      '/home/user/bin/symlink-to-valid',
      '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe',
      '/mnt/c/tools/chrome',
    ]);
    const symlinks = {
      '/usr/bin/symlink-to-exe': '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe',
      '/home/user/bin/symlink-drvfs': '/mnt/c/tools/chrome',
      '/home/user/bin/symlink-to-pe': '/home/user/bin/pe-disguised-chrome',
      '/home/user/bin/symlink-to-valid': '/home/user/bin/custom-chromium',
    };
    const headers = {
      '/home/user/bin/pe-disguised-chrome': Buffer.from([0x4d, 0x5a, 0x90, 0x00]),
    };
    const nonExec = new Set(['/opt/google/chrome/google-chrome']);
    const geckoSet = new Set(['/home/user/bin/firefox']);
    const opts = {
      realpathSync: p => {
        const resolved = symlinks[p] ?? p;
        if (!existing.has(resolved)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return resolved;
      },
      statSync: p => {
        if (!existing.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return { isFile: () => true };
      },
      accessSync: p => {
        if (nonExec.has(p)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
      readHeader: p => headers[p] ?? Buffer.from([0x7f, 0x45]),
      isGecko: p => geckoSet.has(p),
    };

    // Priority order: /opt/google/chrome/google-chrome is non-exec -> skips to /usr/bin/chromium
    const foundDefault = findLinuxBrowserExecutable({ PATH: '/usr/bin' }, opts);
    assert.deepEqual(foundDefault, { key: 'chromium', name: 'Chromium', path: '/usr/bin/chromium' });

    // Explicit app='edge' prioritizes Edge
    const foundEdge = findLinuxBrowserExecutable({ PATH: '/usr/bin' }, { ...opts, app: 'edge' });
    assert.deepEqual(foundEdge, { key: 'edge', name: 'Microsoft Edge', path: '/usr/bin/microsoft-edge' });

    // Override WCU_BROWSER_EXE / WCU_BROWSER_PATH honored first
    const foundOverride = findLinuxBrowserExecutable({ WCU_BROWSER_EXE: '/home/user/bin/custom-chromium' }, opts);
    assert.deepEqual(foundOverride, { key: 'custom', name: 'custom-chromium', path: '/home/user/bin/custom-chromium' });

    const foundOverridePath = findLinuxBrowserExecutable({ WCU_BROWSER_PATH: '/home/user/bin/custom-chromium' }, opts);
    assert.deepEqual(foundOverridePath, { key: 'custom', name: 'custom-chromium', path: '/home/user/bin/custom-chromium' });

    // Valid symlink to native Linux Chromium binary is accepted
    assert.deepEqual(
      findLinuxBrowserExecutable({ WCU_BROWSER_EXE: '/home/user/bin/symlink-to-valid' }, opts),
      { key: 'custom', name: 'symlink-to-valid', path: '/home/user/bin/symlink-to-valid' }
    );

    // Rejects Gecko override, non-exec override, Windows .exe on DrvFs, symlink to .exe/DrvFs, and MZ PE binary
    assert.equal(findLinuxBrowserExecutable({ WCU_BROWSER_EXE: '/home/user/bin/firefox' }, opts), null);
    assert.equal(findLinuxBrowserExecutable({ WCU_BROWSER_EXE: '/opt/google/chrome/google-chrome' }, opts), null);
    assert.equal(findLinuxBrowserExecutable({ WCU_BROWSER_EXE: '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe' }, opts), null);
    assert.equal(findLinuxBrowserExecutable({ WCU_BROWSER_EXE: '/usr/bin/symlink-to-exe' }, opts), null);
    assert.equal(findLinuxBrowserExecutable({ WCU_BROWSER_PATH: '/home/user/bin/symlink-drvfs' }, opts), null);
    assert.equal(findLinuxBrowserExecutable({ WCU_BROWSER_EXE: '/home/user/bin/pe-disguised-chrome' }, opts), null);
    assert.equal(findLinuxBrowserExecutable({ WCU_BROWSER_EXE: '/home/user/bin/symlink-to-pe' }, opts), null);

    // Real-filesystem MZ PE magic rejection (even without .exe extension) and symlink checks
    const exeDir = path.join(root, 'exe-magic');
    await mkdir(exeDir, { recursive: true });
    const fakeMzFile = path.join(exeDir, 'chrome-mz');
    const fakeExeFile = path.join(exeDir, 'real-chrome.exe');
    const validScriptFile = path.join(exeDir, 'chrome-sh');
    await writeFile(fakeMzFile, Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]));
    await writeFile(fakeExeFile, '#!/bin/sh\nexit 0\n');
    await writeFile(validScriptFile, '#!/bin/sh\nexit 0\n');
    if (process.platform !== 'win32') {
      chmodSync(fakeMzFile, 0o755);
      chmodSync(fakeExeFile, 0o755);
      chmodSync(validScriptFile, 0o755);
      const linkMz = path.join(exeDir, 'link-mz');
      const linkExe = path.join(exeDir, 'link-exe');
      const linkValid = path.join(exeDir, 'link-valid');
      symlinkSync(fakeMzFile, linkMz);
      symlinkSync(fakeExeFile, linkExe);
      symlinkSync(validScriptFile, linkValid);
      assert.equal(findLinuxBrowserExecutable({ WCU_BROWSER_EXE: fakeMzFile }), null, 'MZ binary without .exe must be rejected');
      assert.equal(findLinuxBrowserExecutable({ WCU_BROWSER_EXE: linkMz }), null, 'Symlink to MZ binary must be rejected');
      assert.equal(findLinuxBrowserExecutable({ WCU_BROWSER_EXE: linkExe }), null, 'Symlink to .exe must be rejected');
      assert.deepEqual(
        findLinuxBrowserExecutable({ WCU_BROWSER_EXE: linkValid }),
        { key: 'custom', name: 'link-valid', path: linkValid }
      );
    } else {
      assert.equal(
        findLinuxBrowserExecutable({ WCU_BROWSER_EXE: fakeMzFile.replaceAll('\\', '/') }, { accessSync: () => {} }),
        null,
        'Real-file MZ binary without .exe must be rejected'
      );
    }

    // $PATH fallback finds binary in POSIX $PATH and ignores /mnt/c entries
    const pathOpts = {
      realpathSync: p => p,
      statSync: p => {
        if (p === '/opt/bin/google-chrome' || p === '/mnt/c/Windows/google-chrome') return { isFile: () => true };
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      accessSync: () => {},
      readHeader: () => Buffer.from([0x7f, 0x45]),
      isGecko: () => false,
    };
    assert.equal(findLinuxBrowserExecutable({ PATH: '/mnt/c/Windows' }, pathOpts), null);
    assert.deepEqual(
      findLinuxBrowserExecutable({ PATH: '/mnt/c/Windows:/opt/bin' }, pathOpts),
      { key: 'chrome', name: 'Google Chrome', path: '/opt/bin/google-chrome' }
    );
  }

  // 4. WSLg display check & headless behavior
  {
    const sockets = new Set(['/tmp/.X11-unix/X0', '/run/user/1000/wayland-0', '/mnt/wslg/runtime-dir/wayland-1']);
    const exists = p => sockets.has(p);

    assert.equal(checkWslDisplay({}, { existsSync: exists }).ok, false);
    assert.throws(() => assertWslDisplay({}, { existsSync: exists }), /BROWSER_DISPLAY_UNAVAILABLE/);
    assert.throws(() => assertWslDisplay({ DISPLAY: ':1' }, { existsSync: exists }), /BROWSER_DISPLAY_UNAVAILABLE/);
    assert.throws(() => assertWslDisplay({ WAYLAND_DISPLAY: 'wayland-9', XDG_RUNTIME_DIR: '/run/user/1000' }, { existsSync: exists }), /BROWSER_DISPLAY_UNAVAILABLE/);

    assert.deepEqual(checkWslDisplay({ DISPLAY: ':0' }, { existsSync: exists }), { ok: true, kind: 'x11', display: ':0' });
    assert.deepEqual(checkWslDisplay({ WAYLAND_DISPLAY: 'wayland-0', XDG_RUNTIME_DIR: '/run/user/1000' }, { existsSync: exists }), { ok: true, kind: 'wayland', display: 'wayland-0' });
    assert.deepEqual(checkWslDisplay({ WAYLAND_DISPLAY: 'wayland-1' }, { existsSync: exists }), { ok: true, kind: 'wayland', display: 'wayland-1' });

    // BrowserLane.launchAgent fails with BROWSER_DISPLAY_UNAVAILABLE when !headless and no display
    const wslNoDisplayLane = new BrowserLane({
      env: { WCU_BROWSER_HEADLESS: '0' },
      wsl: { wsl: true, distro: 'Ubuntu-22.04', existsSync: () => false },
    });
    await assert.rejects(() => wslNoDisplayLane.launchAgent(), /BROWSER_DISPLAY_UNAVAILABLE/);
    wslNoDisplayLane.close();

    // BrowserLane.launchAgent with headless=1 skips display check and rejects missing browser with BROWSER_LANE_UNAVAILABLE (not display error)
    const wslHeadlessLane = new BrowserLane({
      env: { WCU_BROWSER_HEADLESS: '1' },
      wsl: {
        wsl: true,
        distro: 'Ubuntu-22.04',
        existsSync: () => false,
        statSync: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
      },
    });
    await assert.rejects(() => wslHeadlessLane.launchAgent(), /BROWSER_LANE_UNAVAILABLE/);
    wslHeadlessLane.close();
  }

  // 5. POSIX temp profile isolation & kept-profile boundary
  {
    assert.equal(isDrvFsPath('/mnt/c/Users/Test'), true);
    assert.equal(isDrvFsPath('/mnt/d'), true);
    assert.equal(isDrvFsPath('/tmp/wcu-browser-1000'), false);
    assert.equal(isDrvFsPath('/mnt/wslg/runtime-dir'), false);

    const fakeMounts = [
      'C:\\134 /win/c 9p rw,noatime,aname=drvfs;path=C:\\;uid=1000 0 0',
      'tmpfs /mnt/wslg tmpfs rw 0 0',
    ].join('\n');
    assert.equal(isDrvFsPath('/win/c/Users/Test', { mountsText: fakeMounts }), true);
    assert.equal(isDrvFsPath('/mnt/wslg/wayland-0', { mountsText: fakeMounts }), false);

    const resolvedFromDrvFs = resolveWslAgentDir(
      { WCU_BROWSER_PROFILE: '/mnt/c/Users/Test/agent-browser', XDG_RUNTIME_DIR: '/run/user/1000' },
      { wsl: true, pluginDataRoot: '/mnt/c/Users/Test/.dsh/dsh-computer-use-win', uid: 1000 }
    );
    assert.equal(resolvedFromDrvFs, '/run/user/1000/wincu-browser');
    assert.equal(isDrvFsPath(resolvedFromDrvFs), false);

    const resolvedFallbackTmp = resolveWslAgentDir(
      {},
      { wsl: true, pluginDataRoot: '/mnt/c/Users/Test/.dsh/dsh-computer-use-win', tmpdir: '/tmp', uid: 1000 }
    );
    assert.equal(resolvedFallbackTmp, '/tmp/wincu-browser-1000');

    // Symlinked ancestor / candidate resolving to DrvFs must be rejected
    const resolvedFromSymlinkedDrvFs = resolveWslAgentDir(
      { WCU_BROWSER_PROFILE: '/tmp/drvfs-link/agent', XDG_RUNTIME_DIR: '/run/user/1000' },
      {
        wsl: true,
        uid: 1000,
        realpathSync: p => {
          if (p === '/tmp/drvfs-link') return '/mnt/c/Users/Test';
          if (p === '/tmp/drvfs-link/agent') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          return p;
        },
      }
    );
    assert.equal(resolvedFromSymlinkedDrvFs, '/run/user/1000/wincu-browser');

    // ensureDir enforces 0o700 on newly created plugin-owned WSL root, and never chmods an existing custom dir
    let existingChmodCalls = 0;
    const existingResolved = resolveWslAgentDir(
      { WCU_BROWSER_PROFILE: '/home/user/custom-existing' },
      {
        wsl: true,
        ensureDir: true,
        existsSync: p => p === '/home/user/custom-existing',
        realpathSync: p => p,
        mkdirSync: () => { throw new Error('must not mkdir existing dir'); },
        chmodSync: () => { existingChmodCalls++; },
      }
    );
    assert.equal(existingResolved, '/home/user/custom-existing');
    assert.equal(existingChmodCalls, 0, 'Must NOT call chmodSync on an already-existing custom dir');

    // Fallback temp dir owned by another UID must be rejected
    const fallbackWrongUid = resolveWslAgentDir(
      {},
      {
        wsl: true,
        uid: 1000,
        tmpdir: '/var/tmp',
        realpathSync: p => p,
        lstatSync: p => {
          if (p === '/var/tmp/wincu-browser-1000') return { isSymbolicLink: () => false, isDirectory: () => true, uid: 2000 };
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
      }
    );
    assert.equal(fallbackWrongUid, '/tmp/wincu-browser-1000', 'Fallback temp dir owned by another UID must be skipped');

    // Existing same-UID candidate that is group/world-writable must be rejected (S4 hardening)
    const fallbackWritableMode = resolveWslAgentDir(
      {},
      {
        wsl: true,
        uid: 1000,
        tmpdir: '/var/tmp',
        realpathSync: p => p,
        lstatSync: p => {
          if (p === '/var/tmp/wincu-browser-1000') return { isSymbolicLink: () => false, isDirectory: () => true, uid: 1000, mode: 0o40775 };
          if (p === '/tmp/wincu-browser-1000') return { isSymbolicLink: () => false, isDirectory: () => true, uid: 1000, mode: 0o40700 };
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
      }
    );
    assert.equal(fallbackWritableMode, '/tmp/wincu-browser-1000', 'Group/world-writable existing dir must be rejected');

    // When ALL candidates (including /tmp/wincu-browser-<uid>) are symlinks / wrong UID / DrvFs, throw BROWSER_PROFILE_ROOT_UNSAFE
    assert.throws(
      () => resolveWslAgentDir(
        { WCU_BROWSER_PROFILE: '/mnt/c/Users/Test/agent', XDG_RUNTIME_DIR: '/run/user/1000' },
        {
          wsl: true,
          uid: 1000,
          tmpdir: '/var/tmp',
          realpathSync: p => p,
          lstatSync: p => {
            if (p === '/run/user/1000/wincu-browser') return { isSymbolicLink: () => true, isDirectory: () => true, uid: 1000 };
            if (p === '/var/tmp/wincu-browser-1000') return { isSymbolicLink: () => false, isDirectory: () => true, uid: 2000 };
            if (p === '/tmp/wincu-browser-1000') return { isSymbolicLink: () => true, isDirectory: () => true, uid: 1000 };
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          },
        }
      ),
      /BROWSER_PROFILE_ROOT_UNSAFE/
    );

    if (process.platform !== 'win32') {
      const privBase = path.join(root, 'wsl-priv-root');
      const ensured = resolveWslAgentDir(
        { WCU_BROWSER_PROFILE: path.join(privBase, 'agent') },
        { wsl: true, ensureDir: true }
      );
      assert.equal(statSync(ensured).mode & 0o777, 0o700, 'Created WSL agent root must have 0o700 permissions');

      const existingCustom = path.join(root, 'wsl-existing-custom');
      await mkdir(existingCustom, { recursive: true });
      chmodSync(existingCustom, 0o755);
      const beforeMode = statSync(existingCustom).mode & 0o777;
      const customResult = resolveWslAgentDir(
        { WCU_BROWSER_PROFILE: existingCustom },
        { wsl: true, ensureDir: true }
      );
      assert.equal(customResult, existingCustom);
      assert.equal(statSync(existingCustom).mode & 0o777, beforeMode, 'Existing custom dir permissions must NOT be mutated');
    }

    // Kept-profile boundary in WSL
    const keptWslLane = new BrowserLane({
      env: { WCU_BROWSER_SIGNIN: '1', WCU_BROWSER_PROFILE: path.join(root, 'wsl-kept-test') },
      wsl: { wsl: true, distro: 'Ubuntu-22.04' },
    });
    await assert.rejects(() => keptWslLane.ensureAgent({}), /BROWSER_KEPT_PROFILE_UNSUPPORTED_IN_WSL/);
    await assert.rejects(() => keptWslLane.launchAgent(), /BROWSER_KEPT_PROFILE_UNSUPPORTED_IN_WSL/);
    const keptHealth = await keptWslLane.health();
    assert.equal(keptHealth.keptProfileUnsupportedInWsl, true);
    keptWslLane.close();
  }

  // 6. PID namespace isolation & temp profile sweep
  {
    assert.equal(currentPidNamespace({ wsl: true, distro: 'Ubuntu-22.04' }), 'wsl:Ubuntu-22.04');
    assert.equal(currentPidNamespace({ wsl: false, platform: 'win32' }), 'win32');

    let killCalls = 0;
    const spyKill = () => { killCalls++; return true; };
    assert.equal(isLocalPidAlive(process.pid, 'win32', { currentNs: 'wsl:Ubuntu-22.04', kill: spyKill }), false);
    assert.equal(killCalls, 0, 'WSL MUST NEVER call process.kill on a win32 PID');
    assert.equal(canSweepProfileDir({ marker: 'wcu-agent-profile', uid: 1000, pid: process.pid, ns: 'win32' }, { currentNs: 'wsl:Ubuntu-22.04', uid: 1000, kill: spyKill }), false);
    assert.equal(killCalls, 0, 'Sweep check MUST NEVER call process.kill on a win32 PID');

    // probeLocalPid distinguishes ESRCH vs EPERM vs ambiguous errors
    assert.deepEqual(
      probeLocalPid(999999, 'wsl:Ubuntu-22.04', { currentNs: 'wsl:Ubuntu-22.04', kill: () => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); } }),
      { alive: false, known: true }
    );
    assert.deepEqual(
      probeLocalPid(123, 'wsl:Ubuntu-22.04', { currentNs: 'wsl:Ubuntu-22.04', kill: () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); } }),
      { alive: true, known: true }
    );
    assert.deepEqual(
      probeLocalPid(123, 'wsl:Ubuntu-22.04', { currentNs: 'wsl:Ubuntu-22.04', kill: () => { throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' }); } }),
      { alive: true, known: false }
    );
    assert.equal(
      isLocalPidAlive(123, 'wsl:Ubuntu-22.04', { currentNs: 'wsl:Ubuntu-22.04', kill: () => { throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' }); } }),
      true,
      'Ambiguous kill error must treat PID as alive (fail closed)'
    );

    const testUid = typeof process.getuid === 'function' ? process.getuid() : 0;
    assert.equal(
      canSweepProfileDir(
        { marker: 'wcu-agent-profile', uid: testUid, pid: 999999, browserPid: 999998, ns: 'wsl:Ubuntu-22.04' },
        {
          currentNs: 'wsl:Ubuntu-22.04',
          uid: testUid,
          kill: () => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); },
        }
      ),
      true
    );
    assert.equal(
      canSweepProfileDir(
        { marker: 'wcu-agent-profile', uid: testUid, pid: 999999, ns: 'wsl:Ubuntu-22.04' },
        {
          currentNs: 'wsl:Ubuntu-22.04',
          uid: testUid,
          kill: () => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); },
        }
      ),
      false,
      'Missing browserPid (when browserExited !== true) must NOT be swept'
    );
    assert.equal(
      canSweepProfileDir(
        { marker: 'wcu-agent-profile', uid: testUid, pid: 999999, browserExited: true, ns: 'wsl:Ubuntu-22.04' },
        {
          currentNs: 'wsl:Ubuntu-22.04',
          uid: testUid,
          kill: () => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); },
        }
      ),
      true,
      'Missing browserPid with browserExited === true and dead MCP pid may be swept'
    );
    assert.equal(
      canSweepProfileDir(
        { pid: 999999, browserPid: 999998, ns: 'wsl:Ubuntu-22.04' },
        { currentNs: 'wsl:Ubuntu-22.04', uid: testUid, kill: () => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); } }
      ),
      false,
      'Missing marker must not be swept'
    );
    assert.equal(
      canSweepProfileDir(
        { marker: 'wcu-agent-profile', uid: testUid + 1, pid: 999999, browserPid: 999998, ns: 'wsl:Ubuntu-22.04' },
        { currentNs: 'wsl:Ubuntu-22.04', uid: testUid, kill: () => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); } }
      ),
      false,
      'Mismatched uid must not be swept'
    );
    assert.equal(
      canSweepProfileDir(
        { marker: 'wcu-agent-profile', uid: testUid, pid: 999999, browserPid: 888888, ns: 'wsl:Ubuntu-22.04' },
        {
          currentNs: 'wsl:Ubuntu-22.04',
          uid: testUid,
          kill: pid => {
            if (pid === 999999) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
            return true;
          },
        }
      ),
      false,
      'Dead MCP pid with live browserPid must not be swept'
    );
    assert.equal(
      canSweepProfileDir(
        { marker: 'wcu-agent-profile', uid: testUid, pid: process.pid, browserPid: 999998, ns: 'wsl:Ubuntu-22.04' },
        { currentNs: 'wsl:Ubuntu-22.04', uid: testUid, kill: () => true }
      ),
      false
    );

    // Real filesystem sweep check inside BrowserLane.launchAgent()
    const agentRoot = path.join(root, 'wsl-sweep-agent');
    await mkdir(agentRoot, { recursive: true });
    const foreignDir = path.join(agentRoot, `profile-${process.pid}-foreign`);
    const markerlessDir = path.join(agentRoot, 'profile-999999-markerless');
    const wrongUidDir = path.join(agentRoot, 'profile-999999-otheruid');
    const liveBrowserDir = path.join(agentRoot, 'profile-999999-livebrowser');
    const missingBrowserPidDir = path.join(agentRoot, 'profile-999999-nobrowserpid');
    const deadSameNsDir = path.join(agentRoot, 'profile-999999-dead');
    const liveSameNsDir = path.join(agentRoot, `profile-${process.pid}-live`);
    await mkdir(foreignDir, { recursive: true });
    await mkdir(markerlessDir, { recursive: true });
    await mkdir(wrongUidDir, { recursive: true });
    await mkdir(liveBrowserDir, { recursive: true });
    await mkdir(missingBrowserPidDir, { recursive: true });
    await mkdir(deadSameNsDir, { recursive: true });
    await mkdir(liveSameNsDir, { recursive: true });
    await writeFile(path.join(foreignDir, '.wcu-profile-meta.json'), JSON.stringify({ marker: 'wcu-agent-profile', uid: testUid, pid: process.pid, browserPid: 999998, ns: 'win32' }));
    await writeFile(path.join(wrongUidDir, '.wcu-profile-meta.json'), JSON.stringify({ marker: 'wcu-agent-profile', uid: testUid + 1, pid: 999999, browserPid: 999998, ns: 'wsl:Ubuntu-22.04' }));
    await writeFile(path.join(liveBrowserDir, '.wcu-profile-meta.json'), JSON.stringify({ marker: 'wcu-agent-profile', uid: testUid, pid: 999999, browserPid: process.pid, ns: 'wsl:Ubuntu-22.04' }));
    await writeFile(path.join(missingBrowserPidDir, '.wcu-profile-meta.json'), JSON.stringify({ marker: 'wcu-agent-profile', uid: testUid, pid: 999999, ns: 'wsl:Ubuntu-22.04' }));
    await writeFile(path.join(deadSameNsDir, '.wcu-profile-meta.json'), JSON.stringify({ marker: 'wcu-agent-profile', uid: testUid, pid: 999999, browserPid: 999998, ns: 'wsl:Ubuntu-22.04' }));
    await writeFile(path.join(liveSameNsDir, '.wcu-profile-meta.json'), JSON.stringify({ marker: 'wcu-agent-profile', uid: testUid, pid: process.pid, browserPid: 999998, ns: 'wsl:Ubuntu-22.04' }));

    let laneKillCalls = 0;
    const sweepLane = new BrowserLane({
      env: { WCU_BROWSER_PROFILE: agentRoot, WCU_BROWSER_HEADLESS: '1', WCU_BROWSER_EXE: '/opt/fake/chrome' },
      wsl: {
        wsl: true,
        distro: 'Ubuntu-22.04',
        uid: testUid,
        realpathSync: p => p,
        statSync: p => {
          if (p === '/opt/fake/chrome') return { isFile: () => true };
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        accessSync: () => {},
        readHeader: () => Buffer.from([0x7f, 0x45]),
        isGecko: () => false,
        kill: (pid, sig) => {
          laneKillCalls++;
          if (pid === 999999 || pid === 999998) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
          return process.kill(pid, sig);
        },
      },
    });
    // launchAgent will sweep deadSameNsDir, keep foreignDir, markerlessDir, wrongUidDir, liveBrowserDir, missingBrowserPidDir, and liveSameNsDir
    await assert.rejects(() => sweepLane.launchAgent(), /BROWSER_LANE_UNAVAILABLE/);
    assert.equal(existsSync(deadSameNsDir), false, 'Dead same-namespace temp profile dir must be swept');
    assert.equal(existsSync(foreignDir), true, 'Foreign win32 namespace temp profile dir must NOT be swept');
    assert.equal(existsSync(markerlessDir), true, 'Markerless profile-* dir in WSL must NEVER be swept');
    assert.equal(existsSync(wrongUidDir), true, 'Wrong-UID temp profile dir in WSL must NOT be swept');
    assert.equal(existsSync(liveBrowserDir), true, 'Dir with live browserPid must NOT be swept');
    assert.equal(existsSync(missingBrowserPidDir), true, 'Dir missing browserPid (and browserExited !== true) must NOT be swept');
    assert.equal(existsSync(liveSameNsDir), true, 'Live same-namespace temp profile dir must NOT be swept');
    assert.equal(laneKillCalls, 6, 'kill probed dead(2), live(1), liveBrowser(2), missingBrowserPid(1)');
    sweepLane.close();

    // Symlinked profile-* dir and symlinked .wcu-profile-meta.json must NEVER be swept or read in WSL
    const symSweepRoot = path.join(root, 'wsl-sweep-symlinks');
    await mkdir(symSweepRoot, { recursive: true });
    const symDirTarget = path.join(root, 'sym-sweep-target');
    await mkdir(symDirTarget, { recursive: true });
    await writeFile(path.join(symDirTarget, '.wcu-profile-meta.json'), JSON.stringify({ marker: 'wcu-agent-profile', uid: testUid, pid: 999999, browserPid: 999998, ns: 'wsl:Ubuntu-22.04' }));
    const symProfileDir = path.join(symSweepRoot, 'profile-999999-symdir');
    const symMetaDir = path.join(symSweepRoot, 'profile-999999-symmeta');
    await mkdir(symMetaDir, { recursive: true });
    const realMetaSrc = path.join(root, 'real-meta-src.json');
    await writeFile(realMetaSrc, JSON.stringify({ marker: 'wcu-agent-profile', uid: testUid, pid: 999999, browserPid: 999998, ns: 'wsl:Ubuntu-22.04' }));
    const symMetaFile = path.join(symMetaDir, '.wcu-profile-meta.json');
    if (process.platform !== 'win32') {
      symlinkSync(symDirTarget, symProfileDir);
      symlinkSync(realMetaSrc, symMetaFile);
    } else {
      await mkdir(symProfileDir, { recursive: true });
      await writeFile(path.join(symProfileDir, '.wcu-profile-meta.json'), JSON.stringify({ marker: 'wcu-agent-profile', uid: testUid, pid: 999999, browserPid: 999998, ns: 'wsl:Ubuntu-22.04' }));
      await writeFile(symMetaFile, JSON.stringify({ marker: 'wcu-agent-profile', uid: testUid, pid: 999999, browserPid: 999998, ns: 'wsl:Ubuntu-22.04' }));
    }
    let symKillCalls = 0;
    const symSweepLane = new BrowserLane({
      env: { WCU_BROWSER_PROFILE: symSweepRoot, WCU_BROWSER_HEADLESS: '1', WCU_BROWSER_EXE: '/opt/fake/chrome' },
      wsl: {
        wsl: true,
        distro: 'Ubuntu-22.04',
        uid: testUid,
        ...(process.platform === 'win32' ? {
          lstatSync: p => {
            if (p === symProfileDir) return { isSymbolicLink: () => true, isDirectory: () => true, isFile: () => false };
            if (p === symMetaDir) return { isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false };
            if (p === symMetaFile) return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => true };
            return { isSymbolicLink: () => false, isDirectory: () => true, isFile: () => true };
          },
        } : {}),
        realpathSync: p => p,
        statSync: p => {
          if (p === '/opt/fake/chrome') return { isFile: () => true };
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        accessSync: () => {},
        readHeader: () => Buffer.from([0x7f, 0x45]),
        isGecko: () => false,
        kill: () => { symKillCalls++; throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); },
      },
    });
    await assert.rejects(() => symSweepLane.launchAgent(), /BROWSER_LANE_UNAVAILABLE/);
    assert.equal(existsSync(symProfileDir), true, 'Symlinked profile-* dir must not be swept');
    assert.equal(existsSync(symDirTarget), true, 'Target of symlinked profile-* dir must not be touched');
    assert.equal(existsSync(symMetaDir), true, 'Profile dir with symlinked .wcu-profile-meta.json must not be swept');
    assert.equal(symKillCalls, 0, 'Symlinked profile dir or symlinked meta file must be skipped before kill/read');
    symSweepLane.close();

    // annotateWindows PID isolation: Linux browser PID must not match Windows window.processId
    const pidIsoLane = new BrowserLane({ env: {}, wsl: { wsl: true, distro: 'Ubuntu-22.04' } });
    pidIsoLane.browsers.set('pipe://1/2', {
      key: 'blnx',
      name: 'Chrome (agent)',
      source: 'agent',
      status: 'connected',
      pid: 4242,
      pidNs: 'wsl:Ubuntu-22.04',
      fs: 'linux',
      cdp: { closed: false, send: async () => ({ targetInfos: [] }), close() {} },
    });
    const winList = { windows: [{ processId: 4242, title: 'Windows App' }] };
    await pidIsoLane.annotateWindows(winList);
    assert.equal(winList.windows[0].browser, undefined, 'Linux PID must NOT match Windows processId');
    pidIsoLane.close();
  }

  // 7. DevToolsActivePort validation, Windows %LOCALAPPDATA% discovery, NAT vs Mirrored & failure states
  {
    // parseDevToolsActivePort strictness
    const portDir = path.join(root, 'port-parse');
    await mkdir(portDir, { recursive: true });
    const validFile = path.join(portDir, 'valid');
    await writeFile(validFile, '9222\n/devtools/browser/abc-123\n');
    assert.deepEqual(parseDevToolsActivePort(validFile), { port: 9222, wsPath: '/devtools/browser/abc-123' });

    const threeLines = path.join(portDir, 'three');
    await writeFile(threeLines, '9222\n/devtools/browser/abc\nextra');
    assert.equal(parseDevToolsActivePort(threeLines), null);

    const badWs = path.join(portDir, 'bad-ws');
    await writeFile(badWs, '9222\n/devtools/browser/abc def');
    assert.equal(parseDevToolsActivePort(badWs), null);

    const ctrlWs = path.join(portDir, 'ctrl-ws');
    await writeFile(ctrlWs, '9222\n/devtools/browser/abc\x07');
    assert.equal(parseDevToolsActivePort(ctrlWs), null);

    const oversized = path.join(portDir, 'huge');
    await writeFile(oversized, '9222\n/devtools/browser/' + 'a'.repeat(4100));
    assert.equal(parseDevToolsActivePort(oversized), null);

    const badPort = path.join(portDir, 'bad-port');
    await writeFile(badPort, '70000\n/devtools/browser/abc');
    assert.equal(parseDevToolsActivePort(badPort), null);

    for (const badRoute of [
      '/devtools/browser/abc?foo=1',
      '/devtools/browser/abc#frag',
      '/devtools/browser/abc%20def',
      '/devtools/browser/../other',
      '/devtools/browser/abc/extra',
      '/devtools/browser/',
    ]) {
      const f = path.join(portDir, 'route-' + Buffer.from(badRoute).toString('hex').slice(0, 12));
      await writeFile(f, `9222\n${badRoute}`);
      assert.equal(parseDevToolsActivePort(f), null, `DevToolsActivePort must reject route ${badRoute}`);
    }

    if (process.platform !== 'win32') {
      const linkFile = path.join(portDir, 'link');
      symlinkSync(validFile, linkFile);
      assert.equal(parseDevToolsActivePort(linkFile), null, 'Symlink DevToolsActivePort must be rejected');
    }

    // %LOCALAPPDATA% resolution
    assert.equal(
      await resolveWindowsLocalAppData(
        { WCU_WIN_LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local' },
        { convert: () => '' }
      ),
      '/mnt/c/Users/Alice/AppData/Local'
    );
    assert.equal(
      await resolveWindowsLocalAppData(
        {},
        { execCmd: async () => 'D:\\Users\\Bob\\AppData\\Local\r\n', convert: () => '' }
      ),
      '/mnt/d/Users/Bob/AppData/Local'
    );
    // The default lookup reads `cmd /d /u /v:off /c set LOCALAPPDATA` as UTF-16LE,
    // so non-ASCII paths and cmd metacharacters (`&`, `!`, spaces) never enter cmd parsing.
    {
      const profile = 'C:\\Users\\\u5f20\u4e09\\AppData\\Local';
      const specialProfile = 'C:\\Users\\\u5f20 \u4e09 & Co!1\\AppData\\Local';
      const calls = [];
      const utf16Cmd = (file, args, options, callback) => {
        calls.push({ file, args, options });
        callback(null, Buffer.from(`LOCALAPPDATA=${profile}\r\n`, 'utf16le'));
      };
      assert.equal(
        await resolveWindowsLocalAppData({}, { execFile: utf16Cmd, convert: () => '' }),
        '/mnt/c/Users/\u5f20\u4e09/AppData/Local'
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0].file, 'cmd.exe');
      assert.deepEqual(calls[0].args, ['/d', '/u', '/v:off', '/c', 'set', 'LOCALAPPDATA']);
      assert.equal(calls[0].options.encoding, 'buffer');

      // UTF-16LE BOM, case-insensitive key, and same-prefix sibling variables
      const bomAndPrefix = (_file, _args, _options, callback) =>
        callback(null, Buffer.from(`\uFEFFLOCALAPPDATA_EXTRA=C:\\Wrong\r\nlocalappdata=${specialProfile}\r\n`, 'utf16le'));
      assert.equal(
        await resolveWindowsLocalAppData({}, { execFile: bomAndPrefix, convert: () => '' }),
        '/mnt/c/Users/\u5f20 \u4e09 & Co!1/AppData/Local'
      );

      // Missing exact LOCALAPPDATA (only sibling prefix), duplicate lines, stray output, non-drive path
      for (const badOut of [
        'LOCALAPPDATA_EXTRA=C:\\OnlyPrefix\r\n',
        `LOCALAPPDATA=${profile}\r\nLOCALAPPDATA=${profile}\r\n`,
        `AutoRun banner\r\nLOCALAPPDATA=${profile}\r\n`,
        'LOCALAPPDATA=\\\\server\\share\\Local\r\n',
        ''
      ]) {
        const badCmd = (_file, _args, _options, callback) =>
          callback(null, Buffer.from(badOut, 'utf16le'));
        assert.equal(
          await resolveWindowsLocalAppData({}, { execFile: badCmd, convert: () => '' }),
          null,
          `Must reject unexpected set output: ${JSON.stringify(badOut)}`
        );
      }

      if (process.platform === 'win32') {
        // Real cmd.exe (as started via WSL interop) with Chinese, spaces, `&`, `!`, and a same-prefix sibling var.
        for (const realProfile of [profile, specialProfile]) {
          const realCmd = (file, args, options, callback) =>
            execFile(
              file,
              args,
              { ...options, env: { ...process.env, LOCALAPPDATA: realProfile, LOCALAPPDATA_SIBLING: 'C:\\Ignored' } },
              callback
            );
          assert.equal(
            await resolveWindowsLocalAppData({}, { execFile: realCmd, convert: () => '' }),
            `/mnt/c/${realProfile.slice(3).replace(/\\/g, '/')}`
          );
        }
        // Missing LOCALAPPDATA in real cmd.exe returns null cleanly.
        const missingEnv = { ...process.env, LOCALAPPDATA_SIBLING: 'C:\\Ignored' };
        for (const k of Object.keys(missingEnv)) if (k.toUpperCase() === 'LOCALAPPDATA') delete missingEnv[k];
        const missingCmd = (file, args, options, callback) =>
          execFile(file, args, { ...options, env: missingEnv }, callback);
        assert.equal(
          await resolveWindowsLocalAppData({}, { execFile: missingCmd, convert: () => '' }),
          null
        );
      }
    }

    // wslinfo networking mode & diagnostics info
    assert.equal(await getWslNetworkingMode({ execWslInfo: async () => 'mirrored\n' }), 'mirrored');
    assert.equal(await getWslNetworkingMode({ execWslInfo: async () => 'nat\n' }), 'nat');
    assert.equal(await getWslNetworkingMode({ execWslInfo: async () => '' }), 'unknown');
    assert.deepEqual(await getWslNetworkingInfo({ execWslInfo: async () => 'mirrored\n' }), { mode: 'mirrored', confirmed: true, raw: 'mirrored' });
    assert.deepEqual(await getWslNetworkingInfo({ execWslInfo: async () => 'nat\n' }), { mode: 'nat', confirmed: true, raw: 'nat' });
    assert.deepEqual(await getWslNetworkingInfo({ execWslInfo: async () => '' }), { mode: 'unknown', confirmed: false, raw: '' });
    assert.deepEqual(await getWslNetworkingInfo({ execWslInfo: async () => 'bridged\n' }), { mode: 'unknown', confirmed: false, raw: 'bridged' });

    // Unknown networking mode: zero TCP probes, available: false, status: 'networkingUnknown' (NOT natUnreachable)
    const unkVirtualRoot = path.join(root, 'unknown-win-localappdata');
    const unkChromeDir = path.join(unkVirtualRoot, 'Google/Chrome/User Data');
    await mkdir(unkChromeDir, { recursive: true });
    await writeFile(path.join(unkChromeDir, 'DevToolsActivePort'), '9556\n/devtools/browser/unk-guid');
    const unkLane = new BrowserLane({
      env: { WCU_BROWSER_ATTACH_USER: '1', WCU_WIN_LOCALAPPDATA: unkVirtualRoot },
      wsl: {
        wsl: true,
        distro: 'Ubuntu-22.04',
        networkingMode: 'unknown',
        convert: (_flag, p) => p,
      },
    });
    unkLane.defaultAppReady = Promise.resolve('chrome');
    const unkListed = (await unkLane.annotateWindows({ windows: [] })).browserLane;
    assert.equal(unkListed.attachUser.available, false);
    assert.equal(unkListed.attachUser.status, 'networkingUnknown');
    assert.equal(unkListed.browsers[0].status, 'networkingUnknown');
    const unkHealth = await unkLane.health();
    assert.equal(unkHealth.attachUser.available, false);
    assert.equal(unkHealth.attachUser.status, 'networkingUnknown');
    await assert.rejects(() => unkLane.connectUser(unkListed.browsers[0].id, {}), /BROWSER_ATTACH_NETWORKING_UNKNOWN/);
    unkLane.close();

    // NAT mode: zero TCP probes, available: false, status: 'natUnreachable'
    const natVirtualRoot = path.join(root, 'nat-win-localappdata');
    const natChromeDir = path.join(natVirtualRoot, 'Google/Chrome/User Data');
    await mkdir(natChromeDir, { recursive: true });
    await writeFile(path.join(natChromeDir, 'DevToolsActivePort'), '9555\n/devtools/browser/nat-guid');
    const natLane = new BrowserLane({
      env: { WCU_BROWSER_ATTACH_USER: '1', WCU_WIN_LOCALAPPDATA: natVirtualRoot },
      wsl: {
        wsl: true,
        distro: 'Ubuntu-22.04',
        networkingMode: 'nat',
        convert: (_flag, p) => p,
      },
    });
    natLane.defaultAppReady = Promise.resolve('chrome');
    const natListed = (await natLane.annotateWindows({ windows: [] })).browserLane;
    assert.equal(natListed.attachUser.available, false);
    assert.equal(natListed.attachUser.status, 'natUnreachable');
    assert.equal(natListed.browsers[0].status, 'natUnreachable');
    const natHealth = await natLane.health();
    assert.equal(natHealth.attachUser.available, false);
    assert.equal(natHealth.attachUser.status, 'natUnreachable');
    await assert.rejects(() => natLane.connectUser(natListed.browsers[0].id, {}), /BROWSER_ATTACH_NAT_UNREACHABLE/);
    natLane.close();

    // Mirrored mode: Chrome->Edge fallthrough, zero-handshake listing, stale / notAllowed / timedOut / connected
    const mirRoot = path.join(root, 'mirrored-win-localappdata');
    const mirChromeDir = path.join(mirRoot, 'Google/Chrome/User Data');
    const mirEdgeDir = path.join(mirRoot, 'Microsoft/Edge/User Data');
    await mkdir(mirChromeDir, { recursive: true });
    await mkdir(mirEdgeDir, { recursive: true });

    // Chrome broken -> falls through to Edge
    await writeFile(path.join(mirChromeDir, 'DevToolsActivePort'), '70000\n/devtools/browser/broken');
    await writeFile(path.join(mirEdgeDir, 'DevToolsActivePort'), '9333\n/devtools/browser/edge-ok');
    const fallthroughDiscovery = await discoverWindowsUserBrowser({
      env: { WCU_WIN_LOCALAPPDATA: mirRoot },
      networkingMode: 'mirrored',
      convert: (_flag, p) => p,
    });
    assert.equal(fallthroughDiscovery.candidate?.app, 'edge', 'Broken Chrome DevToolsActivePort must fall through to Edge');

    // Find an unused closed port for ECONNREFUSED -> stale
    const tempProbe = net.createServer();
    await new Promise(resolve => tempProbe.listen(0, '127.0.0.1', resolve));
    const closedPort = tempProbe.address().port;
    await new Promise(resolve => tempProbe.close(resolve));

    await writeFile(path.join(mirChromeDir, 'DevToolsActivePort'), `${closedPort}\n/devtools/browser/stale-guid`);
    const mirUserTabsFile = path.join(root, 'wsl-user-tabs.json');
    const mirLane = new BrowserLane({
      env: {
        WCU_BROWSER_ATTACH_USER: '1',
        WCU_WIN_LOCALAPPDATA: mirRoot,
        WCU_BROWSER_ATTACH_TIMEOUT_MS: '200',
        WCU_USER_TABS_FILE: mirUserTabsFile,
      },
      wsl: {
        wsl: true,
        distro: 'Ubuntu-22.04',
        networkingMode: 'mirrored',
        convert: (flag, p) => {
          if (p === mirRoot) return mirRoot;
          if (flag === '-u') {
            if (p === 'C:\\Users\\Alice\\Downloads\\report.pdf') return '/mnt/c/Users/Alice/Downloads/report.pdf';
            if (p === 'C:\\Users\\Alice\\Downloads\\missing.pdf') return '/mnt/c/Users/Alice/Downloads/missing.pdf';
            return '';
          }
          return '';
        },
        statSync: p => {
          if (p === '/mnt/c/Users/Alice/Downloads/report.pdf') return { isFile: () => true };
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
      },
    });
    mirLane.defaultAppReady = Promise.resolve('chrome');

    // Listing before connect reports available with 0 handshakes
    const beforeStale = (await mirLane.annotateWindows({ windows: [] })).browserLane;
    assert.equal(beforeStale.attachUser.available, true);
    assert.equal(beforeStale.browsers[0].status, 'available');
    const candKey = beforeStale.browsers[0].id;
    await assert.rejects(() => mirLane.run('set_value', { elementId: `${candKey}:connect`, value: 'connect' }, {}), /BROWSER_ATTACH_STALE/);
    assert.equal((await mirLane.annotateWindows({ windows: [] })).browserLane.browsers[0].status, 'stale');

    // 403 Deny server -> notAllowed with rejection message; generic EOF -> disconnected (not notAllowed)
    let denyHits = 0;
    const denyServer = net.createServer(socket => {
      denyHits++;
      socket.once('data', () => {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      });
    });
    await new Promise(resolve => denyServer.listen(0, '127.0.0.1', resolve));
    await writeFile(path.join(mirChromeDir, 'DevToolsActivePort'), `${denyServer.address().port}\n/devtools/browser/deny-guid`);
    assert.equal((await mirLane.annotateWindows({ windows: [] })).browserLane.browsers[0].status, 'available');
    assert.equal(denyHits, 0, 'annotateWindows() must perform 0 TCP handshakes');
    await assert.rejects(() => mirLane.run('set_value', { elementId: `${candKey}:connect`, value: 'connect' }, {}), /BROWSER_ATTACH_NOTALLOWED.*Browser rejected remote debugging connection/);
    assert.equal(denyHits, 1, 'Exactly one handshake attempted');
    await mirLane.annotateWindows({ windows: [] });
    assert.equal(denyHits, 1, 'Zero auto-retries after notAllowed');
    await new Promise(resolve => denyServer.close(resolve));

    const eofServer = net.createServer(socket => {
      socket.once('data', () => socket.destroy());
    });
    await new Promise(resolve => eofServer.listen(0, '127.0.0.1', resolve));
    await writeFile(path.join(mirChromeDir, 'DevToolsActivePort'), `${eofServer.address().port}\n/devtools/browser/eof-guid`);
    await assert.rejects(
      () => mirLane.run('set_value', { elementId: `${candKey}:connect`, value: 'connect' }, {}),
      err => /BROWSER_ATTACH_DISCONNECTED/.test(err.message) && !/Browser rejected remote debugging/.test(err.message)
    );
    await new Promise(resolve => eofServer.close(resolve));

    // Hanging server -> timedOut
    let holdHits = 0;
    const heldSockets = new Set();
    const holdServer = net.createServer(socket => {
      holdHits++;
      heldSockets.add(socket);
      socket.on('close', () => heldSockets.delete(socket));
    });
    await new Promise(resolve => holdServer.listen(0, '127.0.0.1', resolve));
    await writeFile(path.join(mirChromeDir, 'DevToolsActivePort'), `${holdServer.address().port}\n/devtools/browser/hold-guid`);
    await assert.rejects(() => mirLane.run('set_value', { elementId: `${candKey}:connect`, value: 'connect' }, {}), /BROWSER_ATTACH_TIMEDOUT/);
    assert.equal(holdHits, 1);
    await mirLane.annotateWindows({ windows: [] });
    assert.equal(holdHits, 1, 'Zero auto-retries after timedOut');
    for (const s of heldSockets) s.destroy();
    await new Promise(resolve => holdServer.close(resolve));

    // Allow server -> connected + syncUserTabs persists browserFs & browserPidNs
    let allowHits = 0;
    const allowSockets = new Set();
    const wsServer = net.createServer(socket => {
      allowHits++;
      allowSockets.add(socket);
      socket.on('close', () => allowSockets.delete(socket));
      let head = Buffer.alloc(0);
      const onHandshake = chunk => {
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf('\r\n\r\n');
        if (end < 0) return;
        socket.off('data', onHandshake);
        const req = head.subarray(0, end).toString('latin1');
        const key = /sec-websocket-key:\s*([^\r\n]+)/i.exec(req)?.[1]?.trim() ?? '';
        const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        let buf = head.subarray(end + 4);
        const sendFrame = obj => {
          const payload = Buffer.from(JSON.stringify(obj), 'utf8');
          const hdr = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]);
          socket.write(Buffer.concat([hdr, payload]));
        };
        const pump = data => {
          buf = Buffer.concat([buf, data]);
          while (buf.length >= 2) {
            const b1 = buf[1];
            const masked = (b1 & 0x80) !== 0;
            let len = b1 & 0x7f;
            let off = 2;
            if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
            if (masked) off += 4;
            if (buf.length < off + len) return;
            const payload = Buffer.from(buf.subarray(off, off + len));
            if (masked) {
              const mask = buf.subarray(off - 4, off);
              for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
            }
            buf = buf.subarray(off + len);
            const opcode = buf[0] & 0x0f;
            let msg;
            try { msg = JSON.parse(payload.toString('utf8')); } catch { continue; }
            if (msg.method === 'Target.setDiscoverTargets') sendFrame({ id: msg.id, result: {} });
            else if (msg.method === 'Browser.getVersion') sendFrame({ id: msg.id, result: { product: 'Chrome/140.0', userAgent: 'Mozilla/5.0' } });
            else if (msg.method === 'SystemInfo.getProcessInfo') sendFrame({ id: msg.id, result: { processInfo: [{ type: 'browser', id: 8888 }] } });
            else if (msg.method === 'Target.getTargets') sendFrame({ id: msg.id, result: { targetInfos: [{ targetId: 'win-tab-1', type: 'page', title: 'Win Tab', url: 'https://example.com/' }] } });
            else if (msg.id !== undefined) sendFrame({ id: msg.id, result: {} });
          }
        };
        socket.on('data', pump);
        if (buf.length) pump(Buffer.alloc(0));
      };
      socket.on('data', onHandshake);
    });
    await new Promise(resolve => wsServer.listen(0, '127.0.0.1', resolve));
    await writeFile(path.join(mirChromeDir, 'DevToolsActivePort'), `${wsServer.address().port}\n/devtools/browser/allow-guid`);

    const listedBeforeAllow = (await mirLane.annotateWindows({ windows: [] })).browserLane;
    assert.equal(allowHits, 0, 'annotateWindows() must perform 0 handshakes before connect');
    assert.equal(listedBeforeAllow.browsers[0].status, 'available');
    assert.equal(listedBeforeAllow.attachUser.available, true);

    await mirLane.run('set_value', { elementId: `${candKey}:connect`, value: 'connect' }, {});
    assert.equal(allowHits, 1);
    const listedAfterAllow = (await mirLane.annotateWindows({ windows: [] })).browserLane;
    assert.equal(listedAfterAllow.browsers[0].status, 'connected');
    assert.equal(listedAfterAllow.attachUser.connected, true);

    const persistedTabs = JSON.parse(await readFile(mirUserTabsFile, 'utf8')).tabs;
    const winTabEntry = Object.values(persistedTabs)[0];
    assert.equal(winTabEntry.browserFs, 'win32');
    assert.equal(winTabEntry.browserPidNs, 'win32');

    // 8. Download path mapping & verification: only completed + WSL-accessible paths map to item.file
    const winBrowser = [...mirLane.browsers.values()].find(b => b.source === 'user');
    const winTab = [...mirLane.tabs.values()].find(t => t.browser === winBrowser);
    winTab.mainFrameId = 'frame-main';
    mirLane.onEvent(winBrowser, {
      method: 'Browser.downloadWillBegin',
      params: { frameId: 'frame-main', guid: 'dl-1', suggestedFilename: 'report.pdf', url: 'https://example.com/report.pdf' },
    });
    mirLane.onEvent(winBrowser, {
      method: 'Browser.downloadProgress',
      params: { guid: 'dl-1', state: 'inProgress', receivedBytes: 512, filePath: 'C:\\Users\\Alice\\Downloads\\report.pdf.crdownload' },
    });
    assert.equal(winTab.downloads[0].state, 'inProgress');
    assert.equal(winTab.downloads[0].bytes, 512);
    assert.equal(winTab.downloads[0].file, undefined, 'In-progress download must not expose an unverified file path');

    mirLane.onEvent(winBrowser, {
      method: 'Browser.downloadProgress',
      params: { guid: 'dl-1', state: 'completed', receivedBytes: 1234, filePath: 'C:\\Users\\Alice\\Downloads\\report.pdf' },
    });
    assert.equal(winTab.downloads[0].state, 'completed');
    assert.equal(winTab.downloads[0].file, '/mnt/c/Users/Alice/Downloads/report.pdf');
    assert.equal(winTab.downloads[0].fileAccessible, undefined);

    mirLane.onEvent(winBrowser, {
      method: 'Browser.downloadWillBegin',
      params: { frameId: 'frame-main', guid: 'dl-2', suggestedFilename: 'missing.pdf', url: 'https://example.com/missing.pdf' },
    });
    mirLane.onEvent(winBrowser, {
      method: 'Browser.downloadProgress',
      params: { guid: 'dl-2', state: 'completed', receivedBytes: 999, filePath: 'C:\\Users\\Alice\\Downloads\\missing.pdf' },
    });
    assert.equal(winTab.downloads[1].state, 'completed');
    assert.equal(winTab.downloads[1].bytes, 999);
    assert.equal(winTab.downloads[1].file, undefined, 'Inaccessible download path must not set item.file');
    assert.equal(winTab.downloads[1].fileAccessible, false);

    mirLane.onEvent(winBrowser, {
      method: 'Browser.downloadWillBegin',
      params: { frameId: 'frame-main', guid: 'dl-3', suggestedFilename: 'unc.pdf', url: 'https://example.com/unc.pdf' },
    });
    mirLane.onEvent(winBrowser, {
      method: 'Browser.downloadProgress',
      params: { guid: 'dl-3', state: 'completed', receivedBytes: 42, filePath: '\\\\server\\share\\unc.pdf' },
    });
    assert.equal(winTab.downloads[2].state, 'completed');
    assert.equal(winTab.downloads[2].file, undefined, 'Unmapped Windows UNC path must not set item.file');
    assert.equal(winTab.downloads[2].fileAccessible, false);

    mirLane.onEvent(winBrowser, {
      method: 'Browser.downloadWillBegin',
      params: { frameId: 'frame-main', guid: 'dl-4', suggestedFilename: 'noguess.pdf', url: 'https://example.com/noguess.pdf' },
    });
    mirLane.onEvent(winBrowser, {
      method: 'Browser.downloadProgress',
      params: { guid: 'dl-4', state: 'completed', receivedBytes: 77, filePath: 'D:\\Unmapped\\noguess.pdf' },
    });
    assert.equal(winTab.downloads[3].state, 'completed');
    assert.equal(winTab.downloads[3].file, undefined, 'Failed strict wslpath conversion must NOT fall back to guesswork /mnt/ path');
    assert.equal(winTab.downloads[3].fileAccessible, false);

    mirLane.close();
    for (const s of allowSockets) s.destroy();
    await new Promise(resolve => wsServer.close(resolve));
  }

  // 8b. Cross-boundary upload dispatch in BrowserLane (WSL -> Windows browser)
  {
    const mockFiles = {
      '/mnt/c/allowed/doc.pdf': 'file',
      '/home/user/secret.txt': 'file',
    };
    const uploadCalls = [];
    const uploadLane = new BrowserLane({
      env: { WCU_ALLOWED_UPLOAD_ROOTS: '/mnt/c/allowed' },
      wsl: {
        wsl: true,
        distro: 'Ubuntu-22.04',
        realpath: p => {
          const norm = path.posix.resolve(p);
          if (Object.hasOwn(mockFiles, norm)) return norm;
          throw Object.assign(new Error(`ENOENT: ${norm}`), { code: 'ENOENT' });
        },
        stat: p => {
          const norm = path.posix.resolve(p);
          if (Object.hasOwn(mockFiles, norm)) return { isFile: () => true };
          throw Object.assign(new Error(`ENOENT: ${norm}`), { code: 'ENOENT' });
        },
        convert: (flag, p) => {
          if (flag === '-w') {
            const m = /^\/mnt\/([a-z])(?=\/|$)(.*)$/i.exec(p);
            if (m) return `${m[1].toUpperCase()}:${(m[2] || '/').replaceAll('/', '\\')}`;
            return `\\\\wsl.localhost\\Ubuntu-22.04${p.replaceAll('/', '\\')}`;
          }
          if (flag === '-u') {
            const m = /^([A-Za-z]):[\\/](.*)$/.exec(p);
            if (m) return `/mnt/${m[1].toLowerCase()}/${m[2].replaceAll('\\', '/')}`;
          }
          return p;
        },
      },
    });
    const fakeWinBrowser = {
      key: 'bwinup',
      name: 'Chrome (user)',
      source: 'user',
      status: 'connected',
      url: 'ws://127.0.0.1:9222/devtools/browser/up',
      fs: 'win32',
      pidNs: 'win32',
      cdp: {
        closed: false,
        listeners: new Set(),
        async send(method, params) {
          if (method === 'DOM.setFileInputFiles') uploadCalls.push(params);
          return {};
        },
        close() {},
      },
    };
    uploadLane.browsers.set(fakeWinBrowser.url, fakeWinBrowser);
    const upTab = uploadLane.tabFor(fakeWinBrowser, { targetId: 'tgt-up-1', type: 'page', title: 'Upload', url: 'https://example.com/' });
    upTab.sessionId = 'sess-up-1';
    upTab.mainFrameId = 'frame-up-1';
    upTab.document = 'doc-up-1';
    upTab.idDocument = 'doc-up-1';
    upTab.ids.set(1, 500);
    upTab.last = { lines: [], text: '' };
    upTab.frames = new Map([['frame-up-1', { parentId: null, url: 'https://example.com/' }]]);
    upTab.userTabApproved = true;
    uploadLane.frames.validate = async () => {};
    uploadLane.frames.refresh = async () => {};
    uploadLane.frames.intercept = async () => {};
    uploadLane.checkLocation = async () => {};
    uploadLane.describeNode = async () => 'file input';
    uploadLane.resolveElement = async () => 'obj-file-1';
    uploadLane.send = async (_tab, method, params) => {
      if (method === 'DOM.setFileInputFiles') uploadCalls.push(params);
      return {};
    };
    uploadLane.call = async (_tab, _obj, fn) => {
      const code = String(fn);
      if (code.includes('control')) return null;
      if (code.includes('INPUT') || code.includes('editable') || code.includes('file')) return 'file';
      if (code.includes('accept') || code.includes('ACCEPTS') || code.includes('validity')) return true;
      return 'doc.pdf';
    };

    // Mock callFunctionOn / evaluate cleanly for LABEL_CONTROL, EDIT_KIND, ACCEPTS, READ_VALUE
    const origCall = uploadLane.call;
    let callIdx = 0;
    uploadLane.call = async (_tab, _obj, _fn) => {
      const idx = callIdx++ % 3;
      if (idx === 0) return 'file';
      if (idx === 1) return true;
      return 'doc.pdf';
    };
    await uploadLane.run('set_value', { elementId: `${upTab.key}:1`, value: '/mnt/c/allowed/doc.pdf' }, { batchSuppressObservation: true, policyApproved: true });
    assert.equal(uploadCalls.length, 1);
    assert.deepEqual(uploadCalls[0].files, ['C:\\allowed\\doc.pdf'], 'DOM.setFileInputFiles must receive mapped Windows C:\\ path');

    // WSL-only /home/... path to win32 tab must be rejected with WCU_POLICY_DENIED without dispatching CDP upload
    callIdx = 0;
    await assert.rejects(
      () => uploadLane.run('set_value', { elementId: `${upTab.key}:1`, value: '/home/user/secret.txt' }, { batchSuppressObservation: true, policyApproved: true }),
      /WCU_POLICY_DENIED/
    );
    assert.equal(uploadCalls.length, 1, 'Rejected WSL-only path must not invoke DOM.setFileInputFiles');

    // Empty path still fails with BROWSER_FILE_NOT_FOUND
    callIdx = 0;
    await assert.rejects(
      () => uploadLane.run('set_value', { elementId: `${upTab.key}:1`, value: '   ' }, { batchSuppressObservation: true, policyApproved: true }),
      /BROWSER_FILE_NOT_FOUND/
    );

    // Native Windows (!inWsl) keeps BROWSER_FILE_NOT_FOUND for missing files
    const nativeLane = new BrowserLane({ env: {}, wsl: { wsl: false } });
    const nativeBrowser = { ...fakeWinBrowser, key: 'bnat', url: 'ws://127.0.0.1:9223/devtools/browser/nat' };
    nativeLane.browsers.set(nativeBrowser.url, nativeBrowser);
    const natTab = nativeLane.tabFor(nativeBrowser, { targetId: 'tgt-nat-1', type: 'page', title: 'Upload', url: 'https://example.com/' });
    natTab.sessionId = 'sess-nat-1';
    natTab.mainFrameId = 'frame-nat-1';
    natTab.document = 'doc-nat-1';
    natTab.idDocument = 'doc-nat-1';
    natTab.ids.set(1, 500);
    natTab.last = { lines: [], text: '' };
    natTab.frames = new Map([['frame-nat-1', { parentId: null, url: 'https://example.com/' }]]);
    natTab.userTabApproved = true;
    nativeLane.frames.validate = async () => {};
    nativeLane.frames.refresh = async () => {};
    nativeLane.frames.intercept = async () => {};
    nativeLane.checkLocation = async () => {};
    nativeLane.describeNode = async () => 'file input';
    nativeLane.resolveElement = async () => 'obj-file-nat';
    nativeLane.send = async () => ({});
    let natCallIdx = 0;
    nativeLane.call = async () => (natCallIdx++ % 3 === 0 ? 'file' : true);
    await assert.rejects(
      () => nativeLane.run('set_value', { elementId: `${natTab.key}:1`, value: path.join(root, 'definitely-missing.txt') }, { batchSuppressObservation: true, policyApproved: true }),
      /BROWSER_FILE_NOT_FOUND/
    );
    nativeLane.close();
    uploadLane.close();
  }

  // 9. Recording hooks on BrowserLane (findTab, onCdpEvent, setRecordingActive, registerRecordingCleanup, getBackendNodeForSelector)
  {
    const hookLane = new BrowserLane({ env: {} });
    const cdpListeners = new Set();
    let browserClosed = false;
    let evalCall = 0;
    const fakeCdp = {
      closed: false,
      listeners: cdpListeners,
      async send(method, params) {
        if (method === 'Target.getTargets') {
          return { targetInfos: [{ targetId: 'tgt-rec-1', type: 'page', title: 'Rec Page', url: 'https://example.com/' }] };
        }
        if (method === 'Target.attachToTarget') return { sessionId: 'sess-rec-1' };
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-1', loaderId: 'loader-1', url: 'https://example.com/' } } };
        if (method === 'Browser.close') { browserClosed = true; fakeCdp.closed = true; return {}; }
        if (method === 'Runtime.evaluate') {
          evalCall++;
          if (params.returnByValue) {
            if (params.expression.includes('#submit-btn')) {
              return { result: { value: { found: true, count: 1, ambiguous: false, tagName: 'button', inputType: null, textHint: 'Submit order' } } };
            }
            if (params.expression.includes('.multi')) {
              return { result: { value: { found: true, count: 2, ambiguous: true, tagName: null, inputType: null, textHint: '' } } };
            }
            return { result: { value: { found: false, count: 0, ambiguous: false, tagName: null, inputType: null, textHint: '' } } };
          }
          return { result: { objectId: 'raw-obj-1' } };
        }
        if (method === 'DOM.requestNode') return { nodeId: 42 };
        if (method === 'DOM.describeNode') return { node: { backendNodeId: 777 } };
        return {};
      },
      close() { fakeCdp.closed = true; },
    };
    const fakeBrowser = {
      key: 'bhook',
      name: 'Hook Browser',
      source: 'agent',
      status: 'connected',
      headless: false,
      url: 'pipe://hook/1',
      cdp: fakeCdp,
      lastActivity: 0,
      fs: 'linux',
      pidNs: hookLane.pidNs,
    };
    hookLane.browsers.set(fakeBrowser.url, fakeBrowser);

    const foundTab = await hookLane.findTab(
      (await hookLane.pages(fakeBrowser))[0].key
    );
    assert.equal(foundTab.browser, fakeBrowser);
    assert.equal(foundTab.browser.cdp, fakeCdp);

    // onCdpEvent subscribes & unsubscribes cleanly
    const seenEvents = [];
    const unsub = hookLane.onCdpEvent(foundTab, msg => seenEvents.push(msg.method));
    await hookLane.session(foundTab);
    for (const listener of cdpListeners) {
      listener({ method: 'Runtime.bindingCalled', sessionId: foundTab.sessionId });
      listener({ method: 'Runtime.bindingCalled', sessionId: 'other-session' });
    }
    assert.deepEqual(seenEvents, ['Runtime.bindingCalled']);
    unsub();
    for (const listener of cdpListeners) {
      listener({ method: 'Runtime.bindingCalled', sessionId: foundTab.sessionId });
    }
    assert.deepEqual(seenEvents, ['Runtime.bindingCalled']);

    // getBackendNodeForSelector returns metadata without reading .value
    const singleNode = await hookLane.getBackendNodeForSelector(foundTab, '#submit-btn');
    assert.equal(singleNode.found, true);
    assert.equal(singleNode.count, 1);
    assert.equal(singleNode.ambiguous, false);
    assert.equal(singleNode.tagName, 'button');
    assert.equal(singleNode.textHint, 'Submit order');
    assert.equal(singleNode.backendNodeId, 777);

    const multiNode = await hookLane.getBackendNodeForSelector(foundTab, '.multi');
    assert.equal(multiNode.found, true);
    assert.equal(multiNode.count, 2);
    assert.equal(multiNode.ambiguous, true);
    assert.equal(multiNode.backendNodeId, null);

    const missingNode = await hookLane.getBackendNodeForSelector(foundTab, '#missing');
    assert.equal(missingNode.found, false);
    assert.equal(missingNode.count, 0);

    // setRecordingAutomationHook & isRecordingAutomating suppress recording during DSH actions
    const hookTransitions = [];
    const unsubAuto = hookLane.setRecordingAutomationHook(foundTab.key, active => hookTransitions.push(active));
    hookLane.setRecordingActive(foundTab.key, true);
    foundTab.document = 'doc-rec-1';
    foundTab.idDocument = 'doc-rec-1';
    foundTab.last = { lines: [], text: '' };
    foundTab.frames = new Map([['frame-1', { parentId: null, url: 'https://example.com/' }]]);
    hookLane.frames.validate = async () => {};
    hookLane.frames.refresh = async () => {};
    hookLane.frames.intercept = async () => {};
    hookLane.checkLocation = async () => {};
    let automatingDuringSend = false;
    const origHookSend = hookLane.send.bind(hookLane);
    hookLane.send = async (t, method, params) => {
      if (method === 'Page.navigate') {
        automatingDuringSend = hookLane.isRecordingAutomating(t.key);
        return { frameId: 'frame-1', loaderId: 'loader-2' };
      }
      return origHookSend(t, method, params);
    };
    await hookLane.navigate(foundTab, 'https://example.com/next');
    assert.equal(automatingDuringSend, true, 'isRecordingAutomating must be true during DSH-driven navigation');
    assert.equal(hookLane.isRecordingAutomating(foundTab.key), false, 'isRecordingAutomating must reset after navigation');
    assert.deepEqual(hookTransitions, [true, false]);
    unsubAuto();

    // setRecordingActive blocks closeIdleAgent()
    hookLane.lastUsed = Date.now() - 3 * 60 * 60 * 1000;
    fakeBrowser.lastActivity = hookLane.lastUsed;
    hookLane.setRecordingActive(foundTab.key, true);
    await hookLane.closeIdleAgent();
    assert.equal(browserClosed, false, 'closeIdleAgent must NOT close browser while recording is active');

    // registerRecordingCleanup runs on shutdown
    let cleaned = 0;
    hookLane.registerRecordingCleanup(foundTab.key, () => { cleaned++; });
    await hookLane.shutdown();
    assert.equal(cleaned, 1, 'Registered recording cleanup must run on shutdown');

    // When recording is inactive, closeIdleAgent closes idle browser
    const idleLane = new BrowserLane({ env: {} });
    let idleClosed = false;
    const idleBrowser = {
      key: 'bidle',
      name: 'Idle Browser',
      source: 'agent',
      status: 'connected',
      headless: true,
      url: 'pipe://hook/2',
      cdp: { closed: false, listeners: new Set(), send: async m => { if (m === 'Browser.close') { idleClosed = true; idleBrowser.cdp.closed = true; } return {}; }, close() { idleBrowser.cdp.closed = true; } },
      lastActivity: Date.now() - 20 * 60 * 1000,
      fs: 'linux',
      pidNs: idleLane.pidNs,
    };
    idleLane.browsers.set(idleBrowser.url, idleBrowser);
    idleLane.lastUsed = Date.now() - 20 * 60 * 1000;
    await idleLane.closeIdleAgent();
    assert.equal(idleClosed, true);
    idleLane.close();
  }

  // 10. ClassifyAttachFailure unit coverage
  assert.equal(classifyAttachFailure(new Error('BROWSER_TIMEOUT: timed out')), 'timedOut');
  assert.equal(classifyAttachFailure(new Error('could not connect (ECONNREFUSED)')), 'stale');
  assert.equal(classifyAttachFailure(new Error('refused the WebSocket upgrade (HTTP/1.1 403 Forbidden)')), 'notAllowed');
  assert.equal(classifyAttachFailure(new Error('closed before the WebSocket upgrade')), 'disconnected');
  assert.equal(classifyAttachFailure(new Error('anything'), { natUnreachable: true }), 'natUnreachable');
  assert.equal(classifyAttachFailure(new Error('anything'), { networkingUnknown: true }), 'networkingUnknown');
  assert.equal(classifyAttachFailure(new Error('anything'), { cancelled: true }), 'cancelled');

  // 10b. browser-check.mjs WSL Linux pipe probe & .exe / DrvFs / MZ / Gecko rejection
  {
    const checkDir = path.join(root, 'wsl-browser-check');
    await mkdir(checkDir, { recursive: true });
    const fakeLinuxChrome = '/opt/google/chrome/google-chrome';
    const fakeWslOpts = {
      tmpdir: checkDir,
      realpathSync: p => (p === '/usr/bin/link-exe' ? '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe' : p),
      statSync: p => {
        if ([fakeLinuxChrome, '/usr/bin/mz-bin', '/usr/bin/gecko-bin'].includes(p)) return { isFile: () => true };
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      accessSync: () => {},
      readHeader: p => (p === '/usr/bin/mz-bin' ? Buffer.from([0x4d, 0x5a, 0x90, 0x00]) : Buffer.from([0x7f, 0x45])),
      isGecko: p => p === '/usr/bin/gecko-bin',
    };
    assert.equal((await checkBrowser({ executable: 'C:\\Chrome\\chrome.exe', inWsl: true, wslOpts: fakeWslOpts })).failure.reason, 'notExe');
    assert.equal((await checkBrowser({ executable: '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe', inWsl: true, wslOpts: fakeWslOpts })).failure.reason, 'notExe');
    assert.equal((await checkBrowser({ executable: '/usr/bin/link-exe', inWsl: true, wslOpts: fakeWslOpts })).failure.reason, 'notExe');
    assert.equal((await checkBrowser({ executable: '/usr/bin/mz-bin', inWsl: true, wslOpts: fakeWslOpts })).failure.reason, 'notExe');
    assert.equal((await checkBrowser({ executable: '/usr/bin/gecko-bin', inWsl: true, wslOpts: fakeWslOpts })).failure.reason, 'unknownEngine');

    let pipeSpawnArgs = null;
    let killedPid = null;
    const wslCheckRes = await checkBrowser({
      executable: fakeLinuxChrome,
      inWsl: true,
      wslOpts: fakeWslOpts,
      chromium: given => probeChromium({
        ...given,
        spawnImpl: (_exe, args) => {
          pipeSpawnArgs = args;
          const child = new EventEmitter();
          const inPipe = new PassThrough();
          const outPipe = new PassThrough();
          child.stdio = [null, null, new EventEmitter(), inPipe, outPipe];
          child.pid = 77665;
          inPipe.on('data', chunk => {
            const text = chunk.toString('utf8').replace(/\0/g, '').trim();
            if (!text) return;
            const req = JSON.parse(text);
            if (req.method === 'Browser.getVersion') {
              outPipe.write(JSON.stringify({ id: req.id, result: { product: 'Chrome/140.0.0.0', userAgent: 'HeadlessChrome' } }) + '\0');
            }
          });
          return child;
        },
        kill: pid => { killedPid = pid; },
      }),
    });
    assert.equal(wslCheckRes.started, true);
    assert.equal(wslCheckRes.engine, 'chromium');
    assert.equal(wslCheckRes.version, 'Chrome/140.0.0.0');
    assert.equal(killedPid, 77665);
    assert.ok(pipeSpawnArgs.includes('--remote-debugging-pipe'), 'WSL browser-check must use --remote-debugging-pipe');
    assert.equal(pipeSpawnArgs.some(a => a.startsWith('--remote-debugging-port')), false, 'WSL browser-check must NOT force --remote-debugging-port');

    // createBrowserCheckHandler GET in WSL
    const wslCheckHandler = createBrowserCheckHandler({
      settings: () => ({ browserPath: fakeLinuxChrome }),
      inWsl: true,
      wslOpts: fakeWslOpts,
    });
    const fakeReq = { method: 'GET', headers: { 'x-wcu-request': '1' }, socket: { remoteAddress: '127.0.0.1' } };
    let getStatus, getBody;
    await wslCheckHandler(fakeReq, {
      writeHead(s) { getStatus = s; },
      end(b) { getBody = JSON.parse(b); },
    });
    assert.equal(getStatus, 200);
    assert.deepEqual(getBody, { ok: true, path: fakeLinuxChrome, exists: true, engine: 'chromium', name: 'google-chrome', version: null });
  }

  // 11. Real WSL2 runtime execution (when run inside WSL2)
  let realWslChecks = false;
  if (isWslEnv()) {
    const findPlaywrightChrome = () => {
      const cacheDir = path.join(os.homedir(), '.cache', 'ms-playwright');
      try {
        for (const entry of readdirSync(cacheDir)) {
          if (!entry.startsWith('chromium-')) continue;
          for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
            const candidate = path.join(cacheDir, entry, sub);
            if (existsSync(candidate)) return candidate;
          }
        }
      } catch { }
      return null;
    };
    const realExe =
      (process.env.WCU_BROWSER_EXE && existsSync(process.env.WCU_BROWSER_EXE) ? process.env.WCU_BROWSER_EXE : null) ??
      findLinuxBrowserExecutable(process.env)?.path ??
      findPlaywrightChrome();
    if (realExe) {
      const site = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><title>WSL Real Fixture</title><button onclick="this.textContent=\'WSL_CLICKED\'">ClickMe</button>');
      });
      await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
      const siteUrl = `http://127.0.0.1:${site.address().port}/`;
      const realLane = new BrowserLane({
        env: {
          ...process.env,
          WCU_BROWSER_PROFILE: path.join(root, 'real-wsl-profile'),
          WCU_BROWSER_EXE: realExe,
          WCU_BROWSER_HEADLESS: '1',
          WCU_BROWSER_SIGNIN: '0',
        },
      });
      try {
        const opened = await realLane.run('set_value', { elementId: 'new-tab', value: siteUrl }, {});
        const tabId = opened.meta.opened.id;
        const browser = [...realLane.browsers.values()].find(b => b.source === 'agent');
        assert.equal(browser.fs, 'linux');
        assert.equal(browser.pidNs, currentPidNamespace());
        assert.equal(isDrvFsPath(browser.tempProfileDir), false, 'Temp profile in WSL must be on POSIX FS');
        assert.ok(browser.child.spawnargs.includes('--remote-debugging-pipe'));
        assert.equal(browser.child.spawnargs.includes('--no-sandbox'), false, 'Never pass --no-sandbox');
        const hit = (await realLane.run('find', { browserTab: tabId, query: 'ClickMe', maxResults: 1 }, {})).meta.results[0];
        const clicked = await realLane.run('click', { elementId: hit.id }, {});
        assert.match(clicked.text, /WSL_CLICKED/);
        const tempDir = browser.tempProfileDir;
        await realLane.shutdown();
        assert.equal(existsSync(tempDir), false, 'Own POSIX temp dir must be cleaned on shutdown');

        // Unset DISPLAY & WAYLAND_DISPLAY triggers BROWSER_DISPLAY_UNAVAILABLE when !headless
        const noDispEnv = { ...process.env, WCU_BROWSER_EXE: realExe, WCU_BROWSER_HEADLESS: '0' };
        delete noDispEnv.DISPLAY;
        delete noDispEnv.WAYLAND_DISPLAY;
        const noDispLane = new BrowserLane({ env: noDispEnv });
        await assert.rejects(() => noDispLane.ensureAgent({}), /BROWSER_DISPLAY_UNAVAILABLE/);
        noDispLane.close();

        // Live wslinfo networking mode + natUnreachable discovery check
        const mode = await getWslNetworkingMode();
        if (mode === 'nat') {
          const wslAppData = path.join(root, 'real-wsl-appdata');
          await mkdir(path.join(wslAppData, 'Google/Chrome/User Data'), { recursive: true });
          await writeFile(path.join(wslAppData, 'Google/Chrome/User Data/DevToolsActivePort'), '9222\n/devtools/browser/real-wsl-nat');
          const natProbe = new BrowserLane({
            env: { ...process.env, WCU_BROWSER_ATTACH_USER: '1', WCU_WIN_LOCALAPPDATA: wslAppData },
          });
          natProbe.defaultAppReady = Promise.resolve('chrome');
          const listed = (await natProbe.annotateWindows({ windows: [] })).browserLane;
          assert.equal(listed.attachUser.available, false);
          assert.equal(listed.attachUser.status, 'natUnreachable');
          natProbe.close();
        }
        realWslChecks = true;
      } finally {
        await realLane.shutdown();
        await new Promise(resolve => site.close(resolve));
      }
    }
  }

  console.log(JSON.stringify({ passed: true, wslBrowserLaneChecks: 10, realWslChecks }));
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
