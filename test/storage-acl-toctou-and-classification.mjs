import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyStorageSecurityError, STORAGE_CHECK_ERROR_CODES } from '../mcp/acl-hint.mjs';
import { BrowserLane } from '../mcp/browser.mjs';
import { assertPrivateDataRootAcl } from '../mcp/data-paths.mjs';
import { sanitizeBrowserExtensionDiagnostics } from '../mcp/diagnostics.mjs';
import { DOCTOR_ROUTE, createDoctorHttpHandler, inspectStorageRootAcl, runFourLayerDoctor } from '../mcp/doctor.mjs';
import { createExtensionListenerRecovery, createRepairNativeHostHandler, createResetStorageAclHandler } from '../mcp/dsh-plugin.mjs';
import { runStandaloneDoctor } from '../mcp/settings-web.mjs';
import { makePrivateTemp } from './private-temp.mjs';

if (process.platform !== 'win32') {
  console.log(JSON.stringify({ passed: true, skipped: 'win32-only' }));
  process.exit(0);
}

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const checkScriptPath = path.join(repoRoot, 'scripts', 'check-extension-storage.ps1');
const winPsExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const pwshProbe = spawnSync('where.exe', ['pwsh.exe'], { windowsHide: true, encoding: 'utf8' });
const pwshExe = pwshProbe.status === 0
  ? String(pwshProbe.stdout || '').split(/\r?\n/).map(s => s.trim()).find(Boolean) || null
  : null;
const psShells = [['winps51', winPsExe], ...(pwshExe ? [['pwsh7', pwshExe]] : [])];

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'wcu-acl-toctou-'));
const cleanupDeniedPaths = [];

function runPsScript(shellExe, scriptFile, targetRoot, extraEnv = {}, timeoutMs = 15000) {
  const res = spawnSync(shellExe, [
    '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
    '-File', scriptFile, '-Root', targetRoot,
  ], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...process.env, ...extraEnv },
  });
  return {
    status: res.status,
    stderr: String(res.stderr || ''),
    stdout: String(res.stdout || ''),
    signal: res.signal,
    error: res.error,
  };
}

function makeBarrierScript(destFile, hookPsCode) {
  const orig = readFileSync(checkScriptPath, 'utf8');
  const needle = '      if (-not (Assert-EntryAclAndReparse -Entry $child -Label $childLabel -AllowVanishedRetry)) {';
  assert.ok(orig.includes(needle), 'Expected exact subtree loop line in check-extension-storage.ps1');
  const injected = orig.replace(
    needle,
    () => `${hookPsCode}\n${needle}`,
  );
  // Preserve UTF-8 BOM for Windows PowerShell 5.1 parity.
  const hasBom = injected.charCodeAt(0) === 0xFEFF;
  writeFileSync(destFile, hasBom ? injected : '\uFEFF' + injected, 'utf8');
  return destFile;
}

function makeCleanStorageRoot(name) {
  const dir = path.join(tmpRoot, name);
  mkdirSync(path.join(dir, 'browser-host'), { recursive: true });
  mkdirSync(path.join(dir, 'browser-extension'), { recursive: true });
  mkdirSync(path.join(dir, 'browser-extension-firefox'), { recursive: true });
  makePrivateTemp(dir);
  return dir;
}

function makePipePath(tag) {
  return `\\\\.\\pipe\\wcu-acl-toctou-${tag}-${process.pid}-${randomBytes(4).toString('hex')}`;
}

async function waitUntil(fn, timeoutMs = 8000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return false;
}

try {
  // =========================================================================
  // 1. Static BOM + PS 5.1 AST + Unmodified check-extension-storage.ps1 Matrix
  //    across BOTH Windows PowerShell 5.1 and PowerShell 7 (when installed)
  // =========================================================================
  {
    const rawPs = readFileSync(checkScriptPath);
    assert.deepEqual([...rawPs.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'check-extension-storage.ps1 must keep UTF-8 BOM');
    const parseCount = execFileSync(winPsExe, [
      '-NoProfile', '-NonInteractive', '-Command',
      '$e=$null; [Management.Automation.Language.Parser]::ParseFile($env:WCU_PS_FILE,[ref]$null,[ref]$e)|Out-Null; Write-Output $e.Count',
    ], { windowsHide: true, encoding: 'utf8', env: { ...process.env, WCU_PS_FILE: checkScriptPath } }).trim();
    assert.equal(parseCount, '0', 'check-extension-storage.ps1 must have 0 PS 5.1 AST errors');

    for (const [shellTag, shellExe] of psShells) {
      // 1a. Missing initial root preserves initial-install exit 0 contract
      const missingRes = runPsScript(shellExe, checkScriptPath, path.join(tmpRoot, `missing-${shellTag}`));
      assert.equal(missingRes.status, 0, `${shellTag}: missing initial root must exit 0, got stderr=${missingRes.stderr}`);

      // 1b. Clean private root passes
      const cleanRoot = makeCleanStorageRoot(`clean-${shellTag}`);
      writeFileSync(path.join(cleanRoot, 'browser-host', 'secret'), randomBytes(32));
      writeFileSync(path.join(cleanRoot, 'browser-extension', 'download-tracker.js'), 'console.log(1);\n');
      writeFileSync(path.join(cleanRoot, 'browser-extension-firefox', 'background.js'), 'console.log(2);\n');
      const cleanRes = runPsScript(shellExe, checkScriptPath, cleanRoot);
      assert.equal(cleanRes.status, 0, `${shellTag}: clean private root must exit 0, got stderr=${cleanRes.stderr}`);

      // 1c. Real untrusted Allow rule fails immediately with ACL_ALLOW_RULE tag
      const badAclRoot = makeCleanStorageRoot(`bad-acl-${shellTag}`);
      const badFile = path.join(badAclRoot, 'browser-extension', 'evil.19900.abcd1234.tmp');
      writeFileSync(badFile, 'x');
      execFileSync('icacls.exe', [badFile, '/grant', '*S-1-1-0:(R)'], { windowsHide: true });
      const badAclRes = runPsScript(shellExe, checkScriptPath, badAclRoot);
      assert.equal(badAclRes.status, 1, `${shellTag}: malicious .tmp with Everyone:(R) must fail immediately`);
      assert.match(badAclRes.stderr, /\[WCU-STORAGE-CHECK:ACL_ALLOW_RULE\]/, `${shellTag}: expected ACL_ALLOW_RULE tag, got ${badAclRes.stderr}`);

      // 1d. Real directory junction fails immediately with REPARSE_POINT tag
      const juncRoot = makeCleanStorageRoot(`junc-${shellTag}`);
      const juncTarget = makeCleanStorageRoot(`junc-target-${shellTag}`);
      symlinkSync(juncTarget, path.join(juncRoot, 'browser-extension', 'link.19900.deadbeef.tmp'), 'junction');
      const juncRes = runPsScript(shellExe, checkScriptPath, juncRoot);
      assert.equal(juncRes.status, 1, `${shellTag}: malicious .tmp junction must fail immediately`);
      assert.match(juncRes.stderr, /\[WCU-STORAGE-CHECK:REPARSE_POINT\]/, `${shellTag}: expected REPARSE_POINT tag, got ${juncRes.stderr}`);

      // 1e. Expected directory is actually a file -> PATH_NOT_DIRECTORY (NOT ACL_ALLOW_RULE)
      const notDirRoot = path.join(tmpRoot, `not-dir-${shellTag}`);
      mkdirSync(notDirRoot, { recursive: true });
      makePrivateTemp(notDirRoot);
      writeFileSync(path.join(notDirRoot, 'browser-host'), 'not-a-directory');
      const notDirRes = runPsScript(shellExe, checkScriptPath, notDirRoot);
      assert.equal(notDirRes.status, 1, `${shellTag}: file at browser-host must fail`);
      assert.match(notDirRes.stderr, /\[WCU-STORAGE-CHECK:PATH_NOT_DIRECTORY\]/, `${shellTag}: expected PATH_NOT_DIRECTORY, got ${notDirRes.stderr}`);
      const notDirClassified = classifyStorageSecurityError({ stderr: notDirRes.stderr });
      assert.equal(notDirClassified.kind, 'check_failed');
      assert.equal(notDirClassified.errorCode, 'WCU_STORAGE_PATH_NOT_DIRECTORY');

      // 1f. Unreadable directory listing (UnauthorizedAccessException) -> ACCESS_DENIED with zero raw path/SID
      //     (NTFS owners implicitly retain READ_CONTROL, so deny ListDirectory on a subdirectory to trigger true UnauthorizedAccessException.)
      const deniedRoot = makeCleanStorageRoot(`denied-${shellTag}`);
      const deniedSubdir = path.join(deniedRoot, 'browser-host', 'locked-secret-dir');
      mkdirSync(deniedSubdir, { recursive: true });
      cleanupDeniedPaths.push(deniedSubdir);
      execFileSync('icacls.exe', [deniedSubdir, '/deny', `${process.env.USERNAME}:(R)`], { windowsHide: true });
      const deniedRes = runPsScript(shellExe, checkScriptPath, deniedRoot);
      execFileSync('icacls.exe', [deniedSubdir, '/remove:d', process.env.USERNAME], { windowsHide: true });
      assert.equal(deniedRes.status, 1, `${shellTag}: denied directory enumeration must fail closed`);
      assert.match(deniedRes.stderr, /\[WCU-STORAGE-CHECK:ACCESS_DENIED\]/, `${shellTag}: expected ACCESS_DENIED, got ${deniedRes.stderr}`);
      assert.equal(deniedRes.stderr.includes('locked-secret-dir'), false, `${shellTag}: ACCESS_DENIED must not leak directory paths`);
      assert.equal(deniedRes.stderr.includes('S-1-5-21-'), false, `${shellTag}: ACCESS_DENIED must not leak raw SIDs`);
    }
  }

  // =========================================================================
  // 2. Deterministic Barrier TOCTOU Tests (rename strictly AFTER Get-ChildItem
  //    and BEFORE GetAccessControl) across WinPS 5.1 & PS 7
  // =========================================================================
  {
    const oneShotRenameScript = makeBarrierScript(
      path.join(tmpRoot, 'barrier-oneshot-rename.ps1'),
      `
      if ($child.Name -like '*.tmp' -and $env:WCU_TEST_MARKER -and -not (Test-Path -LiteralPath $env:WCU_TEST_MARKER)) {
        Set-Content -LiteralPath $env:WCU_TEST_MARKER -Value 'renamed'
        $finalPath = Join-Path (Split-Path -Parent $child.FullName) ($child.Name -replace '\\.\\d+\\.[0-9a-f]+\\.tmp$', '')
        if (Test-Path -LiteralPath $finalPath) { Remove-Item -LiteralPath $finalPath -Force }
        Move-Item -LiteralPath $child.FullName -Destination $finalPath -Force
      }`,
    );

    // 2a. Chromium, Firefox, and browser-host single-pass rename -> bounded rescan PASSES on WinPS 5.1 & PS 7
    for (const [shellTag, shellExe] of psShells) {
      for (const [subDir, tmpName, finalName] of [
        ['browser-extension', 'download-tracker.js.19900.0b50d868.tmp', 'download-tracker.js'],
        ['browser-extension-firefox', 'background.js.19900.deadbeef.tmp', 'background.js'],
        ['browser-host', 'host-config.json.19900.cafebabe.tmp', 'host-config.json'],
      ]) {
        const rootDir = makeCleanStorageRoot(`toctou-${shellTag}-${subDir}`);
        writeFileSync(path.join(rootDir, subDir, tmpName), 'fresh-payload');
        const marker = path.join(tmpRoot, `marker-${shellTag}-${subDir}.txt`);
        const res = runPsScript(shellExe, oneShotRenameScript, rootDir, { WCU_TEST_MARKER: marker });
        assert.equal(res.status, 0, `${shellTag}/${subDir}: deterministic post-enum rename must recover via full rescan, got stderr=${res.stderr}`);
        assert.equal(existsSync(marker), true, `${shellTag}/${subDir}: deterministic barrier must actually have fired`);
        assert.equal(existsSync(path.join(rootDir, subDir, finalName)), true, `${shellTag}/${subDir}: renamed final file must exist`);
      }
    }

    // 2b. Persistent churn across ALL 4 passes -> exhausts retries and fails closed with CONCURRENT_MODIFICATION
    const persistentChurnScript = makeBarrierScript(
      path.join(tmpRoot, 'barrier-persistent-churn.ps1'),
      `
      if ($child.Name -like 'churn-*.tmp') {
        $nextName = 'churn-' + [Guid]::NewGuid().ToString('N').Substring(0, 8) + '.tmp'
        Move-Item -LiteralPath $child.FullName -Destination (Join-Path (Split-Path -Parent $child.FullName) $nextName) -Force
      }`,
    );
    for (const [shellTag, shellExe] of psShells) {
      const churnRoot = makeCleanStorageRoot(`churn-${shellTag}`);
      writeFileSync(path.join(churnRoot, 'browser-extension', 'churn-initial.tmp'), 'x');
      const res = runPsScript(shellExe, persistentChurnScript, churnRoot);
      assert.equal(res.status, 1, `${shellTag}: persistent churn must fail closed after bounded retries`);
      assert.match(res.stderr, /\[WCU-STORAGE-CHECK:CONCURRENT_MODIFICATION\]/, `${shellTag}: expected CONCURRENT_MODIFICATION, got ${res.stderr}`);
      assert.equal(res.stderr.includes('churn-'), false, `${shellTag}: CONCURRENT_MODIFICATION must not leak filenames`);
    }

    // 2c. Second-pass attack: untrusted ACL file planted when first-pass .tmp vanishes -> MUST catch on rescan!
    const pass2AclAttackScript = makeBarrierScript(
      path.join(tmpRoot, 'barrier-pass2-acl-attack.ps1'),
      `
      if ($child.Name -like '*.tmp' -and $env:WCU_TEST_MARKER -and -not (Test-Path -LiteralPath $env:WCU_TEST_MARKER)) {
        Set-Content -LiteralPath $env:WCU_TEST_MARKER -Value 'attacked'
        Remove-Item -LiteralPath $child.FullName -Force
        $evil = Join-Path (Split-Path -Parent $child.FullName) 'injected-untrusted.js'
        Set-Content -LiteralPath $evil -Value 'evil'
        & icacls.exe $evil /grant '*S-1-1-0:(R)' | Out-Null
      }`,
    );
    {
      const attackRoot = makeCleanStorageRoot('pass2-acl-attack');
      writeFileSync(path.join(attackRoot, 'browser-extension', 'race.19900.11112222.tmp'), 'ok');
      const marker = path.join(tmpRoot, 'marker-pass2-acl.txt');
      const res = runPsScript(winPsExe, pass2AclAttackScript, attackRoot, { WCU_TEST_MARKER: marker });
      assert.equal(existsSync(marker), true);
      assert.equal(res.status, 1, 'Untrusted file planted during rescan MUST be rejected');
      assert.match(res.stderr, /\[WCU-STORAGE-CHECK:ACL_ALLOW_RULE\]/);
    }

    // 2d. Second-pass attack: directory junction planted when first-pass .tmp vanishes -> MUST catch on rescan!
    const pass2JuncAttackScript = makeBarrierScript(
      path.join(tmpRoot, 'barrier-pass2-junc-attack.ps1'),
      `
      if ($child.Name -like '*.tmp' -and $env:WCU_TEST_MARKER -and -not (Test-Path -LiteralPath $env:WCU_TEST_MARKER)) {
        Set-Content -LiteralPath $env:WCU_TEST_MARKER -Value 'attacked'
        Remove-Item -LiteralPath $child.FullName -Force
        $linkPath = Join-Path (Split-Path -Parent $child.FullName) 'evil-junc'
        & cmd.exe /c "mklink /J \`"$linkPath\`" \`"$env:WCU_JUNC_TARGET\`"" | Out-Null
      }`,
    );
    {
      const attackRoot = makeCleanStorageRoot('pass2-junc-attack');
      const targetDir = makeCleanStorageRoot('pass2-junc-target');
      writeFileSync(path.join(attackRoot, 'browser-extension', 'race.19900.33334444.tmp'), 'ok');
      const marker = path.join(tmpRoot, 'marker-pass2-junc.txt');
      const res = runPsScript(winPsExe, pass2JuncAttackScript, attackRoot, {
        WCU_TEST_MARKER: marker,
        WCU_JUNC_TARGET: targetDir,
      });
      assert.equal(existsSync(marker), true);
      assert.equal(res.status, 1, 'Junction planted during rescan MUST be rejected');
      assert.match(res.stderr, /\[WCU-STORAGE-CHECK:REPARSE_POINT\]/);
    }

    // 2e. Observed root disappears before retry pass -> MUST fail with ROOT_VANISHED (NEVER initial-install exit 0!)
    const rootVanishScript = makeBarrierScript(
      path.join(tmpRoot, 'barrier-root-vanish.ps1'),
      `
      if ($child.Name -like '*.tmp' -and $env:WCU_TEST_MARKER -and -not (Test-Path -LiteralPath $env:WCU_TEST_MARKER)) {
        Set-Content -LiteralPath $env:WCU_TEST_MARKER -Value 'removed-root'
        Remove-Item -LiteralPath $rootPath -Recurse -Force
      }`,
    );
    for (const [shellTag, shellExe] of psShells) {
      const vanishRoot = makeCleanStorageRoot(`root-vanish-${shellTag}`);
      writeFileSync(path.join(vanishRoot, 'browser-extension', 'race.19900.55556666.tmp'), 'ok');
      const marker = path.join(tmpRoot, `marker-root-vanish-${shellTag}.txt`);
      const res = runPsScript(shellExe, rootVanishScript, vanishRoot, { WCU_TEST_MARKER: marker });
      assert.equal(existsSync(marker), true);
      assert.equal(res.status, 1, `${shellTag}: observed root disappearing mid-scan must NEVER fall back to exit 0`);
      assert.match(res.stderr, /\[WCU-STORAGE-CHECK:ROOT_VANISHED\]/, `${shellTag}: expected ROOT_VANISHED, got ${res.stderr}`);
    }

    // 2f. Root disappears AFTER initial root check succeeds and BEFORE first subtree query
    //     (all 3 subtrees see null -> MUST re-verify root before exiting 0 and fail with ROOT_VANISHED!)
    //     Also verify controls: initial missing root -> exit 0, stable empty root -> exit 0.
    {
      const orig = readFileSync(checkScriptPath, 'utf8');
      const afterRootNeedle = "    if ($rootStatus -eq 'missing_initial') { exit 0 }";
      assert.ok(orig.includes(afterRootNeedle), 'Expected initial-root branch in check-extension-storage.ps1');
      const rootVanishBeforeSubtreeScript = path.join(tmpRoot, 'barrier-root-vanish-before-subtree.ps1');
      const injected = orig.replace(
        afterRootNeedle,
        () => `${afterRootNeedle}\n    if ($env:WCU_TEST_MARKER -and -not (Test-Path -LiteralPath $env:WCU_TEST_MARKER)) { Set-Content -LiteralPath $env:WCU_TEST_MARKER -Value 'removed-before-subtree'; Remove-Item -LiteralPath $rootPath -Recurse -Force }`,
      );
      writeFileSync(rootVanishBeforeSubtreeScript, injected.charCodeAt(0) === 0xFEFF ? injected : '\uFEFF' + injected, 'utf8');

      for (const [shellTag, shellExe] of psShells) {
        // Control A: stable empty root (root exists, no browser-* subdirs yet) -> exit 0
        const stableEmpty = path.join(tmpRoot, `stable-empty-${shellTag}`);
        mkdirSync(stableEmpty, { recursive: true });
        makePrivateTemp(stableEmpty);
        const stableRes = runPsScript(shellExe, checkScriptPath, stableEmpty);
        assert.equal(stableRes.status, 0, `${shellTag}: stable empty private root must exit 0, got stderr=${stableRes.stderr}`);

        // Barrier case: root exists at initial check, then vanishes before first subtree check -> exit 1 ROOT_VANISHED
        const midVanish = path.join(tmpRoot, `mid-vanish-${shellTag}`);
        mkdirSync(midVanish, { recursive: true });
        makePrivateTemp(midVanish);
        const marker = path.join(tmpRoot, `marker-mid-vanish-${shellTag}.txt`);
        const vanishRes = runPsScript(shellExe, rootVanishBeforeSubtreeScript, midVanish, { WCU_TEST_MARKER: marker });
        assert.equal(existsSync(marker), true, `${shellTag}: pre-subtree root-vanish barrier must fire`);
        assert.equal(vanishRes.status, 1, `${shellTag}: observed root disappearing before subtree queries must NOT exit 0`);
        assert.match(vanishRes.stderr, /\[WCU-STORAGE-CHECK:ROOT_VANISHED\]/, `${shellTag}: expected ROOT_VANISHED, got ${vanishRes.stderr}`);
      }
    }

    // =========================================================================
    // 3. End-to-End BrowserLane Verification (Real Listener + Fail-Closed + Cancel)
    // =========================================================================
    // 3a. Deterministic TOCTOU rename during BrowserLane startup -> recovers & truly listens on pipe!
    {
      const laneRoot = makeCleanStorageRoot('lane-toctou-ok');
      const secretFile = path.join(laneRoot, 'browser-host', 'secret');
      writeFileSync(secretFile, randomBytes(32));
      writeFileSync(path.join(laneRoot, 'browser-extension', 'download-tracker.js.19900.aaaa1111.tmp'), 'payload');
      const marker = path.join(tmpRoot, 'marker-lane-toctou.txt');
      const pipe = makePipePath('lane-ok');
      const prevTestMarker = process.env.WCU_TEST_MARKER;
      process.env.WCU_TEST_MARKER = marker;
      const lane = new BrowserLane({
        env: {
          ...process.env,
          WCU_BROWSER_EXTENSION_PIPE: pipe,
          WCU_BROWSER_EXTENSION_SECRET_FILE: secretFile,
          WCU_BROWSER_EXTENSION_STORAGE_ROOT: laneRoot,
        },
        storageCheckScript: oneShotRenameScript,
      });
      try {
        await lane.extensionReady;
        const listening = await waitUntil(() => lane.extensionListener?.state === 'listening', 5000);
        assert.equal(listening, true, `BrowserLane must reach listening after TOCTOU rescan, got ${JSON.stringify(lane.extensionListener)}`);
        assert.equal(existsSync(marker), true, 'Barrier rename must have occurred during BrowserLane startup');
        assert.ok(lane.extensionServer, 'extensionServer must be live');
        const connected = await new Promise(resolve => {
          const s = net.connect(pipe);
          s.once('connect', () => { s.destroy(); resolve(true); });
          s.once('error', () => { s.destroy(); resolve(false); });
        });
        assert.equal(connected, true, 'Named pipe must accept real connections after rescan recovery');
      } finally {
        if (prevTestMarker === undefined) delete process.env.WCU_TEST_MARKER;
        else process.env.WCU_TEST_MARKER = prevTestMarker;
        lane.close();
      }
    }

    // 3b. Persistent churn -> BrowserLane fails closed with reason='storage_check_failed', zero raw stderr
    {
      const churnRoot = makeCleanStorageRoot('lane-churn');
      const secretFile = path.join(churnRoot, 'browser-host', 'secret');
      writeFileSync(secretFile, randomBytes(32));
      writeFileSync(path.join(churnRoot, 'browser-extension', 'churn-start.tmp'), 'x');
      const pipe = makePipePath('lane-churn');
      const lane = new BrowserLane({
        env: {
          ...process.env,
          WCU_BROWSER_EXTENSION_PIPE: pipe,
          WCU_BROWSER_EXTENSION_SECRET_FILE: secretFile,
          WCU_BROWSER_EXTENSION_STORAGE_ROOT: churnRoot,
        },
        storageCheckScript: persistentChurnScript,
      });
      try {
        await lane.extensionReady;
        assert.equal(lane.extensionListener?.state, 'error');
        assert.equal(lane.extensionListener?.reason, 'storage_check_failed');
        assert.equal(lane.extensionListener?.errorCode, 'WCU_STORAGE_CHECK_CONCURRENT');
        assert.equal(lane.extensionListener?.message, undefined, 'storage_check_failed must not persist raw stderr message');
        assert.equal(lane.extensionServer, undefined, 'Listener must NOT start on exhausted concurrent churn');
      } finally {
        lane.close();
      }
    }

    // 3c. Real untrusted ACL via icacls -> BrowserLane reports storage_untrusted + WCU_STORAGE_ACL_DENIED
    {
      const aclRoot = makeCleanStorageRoot('lane-real-acl');
      const secretFile = path.join(aclRoot, 'browser-host', 'secret');
      writeFileSync(secretFile, randomBytes(32));
      execFileSync('icacls.exe', [aclRoot, '/grant', '*S-1-5-32-545:(OI)(CI)(RX)'], { windowsHide: true });
      const lane = new BrowserLane({
        env: {
          ...process.env,
          WCU_BROWSER_EXTENSION_PIPE: makePipePath('lane-acl'),
          WCU_BROWSER_EXTENSION_SECRET_FILE: secretFile,
          WCU_BROWSER_EXTENSION_STORAGE_ROOT: aclRoot,
        },
      });
      try {
        await lane.extensionReady;
        assert.equal(lane.extensionListener?.state, 'error');
        assert.equal(lane.extensionListener?.reason, 'storage_untrusted');
        assert.equal(lane.extensionListener?.errorCode, 'WCU_STORAGE_ACL_DENIED');
        assert.equal(lane.extensionListener?.aclRuleHint?.kind, 'allow_rule');
        assert.equal(lane.extensionServer, undefined);
      } finally {
        lane.close();
      }
    }

    // 3d. Real junction -> BrowserLane reports storage_reparse_point + WCU_STORAGE_REPARSE_POINT
    {
      const juncRoot = makeCleanStorageRoot('lane-reparse');
      const juncTarget = makeCleanStorageRoot('lane-reparse-target');
      const secretFile = path.join(juncRoot, 'browser-host', 'secret');
      writeFileSync(secretFile, randomBytes(32));
      symlinkSync(juncTarget, path.join(juncRoot, 'browser-extension', 'ext-link'), 'junction');
      const lane = new BrowserLane({
        env: {
          ...process.env,
          WCU_BROWSER_EXTENSION_PIPE: makePipePath('lane-reparse'),
          WCU_BROWSER_EXTENSION_SECRET_FILE: secretFile,
          WCU_BROWSER_EXTENSION_STORAGE_ROOT: juncRoot,
        },
      });
      try {
        await lane.extensionReady;
        assert.equal(lane.extensionListener?.state, 'error');
        assert.equal(lane.extensionListener?.reason, 'storage_reparse_point');
        assert.equal(lane.extensionListener?.errorCode, 'WCU_STORAGE_REPARSE_POINT');
        assert.equal(lane.extensionListener?.aclRuleHint?.kind, 'reparse_point');
        assert.equal(lane.extensionServer, undefined);
      } finally {
        lane.close();
      }
    }

    // 3e. Check timeout -> BrowserLane fails closed with storage_check_failed + WCU_STORAGE_CHECK_TIMEOUT
    {
      const slowScript = path.join(tmpRoot, 'slow-check.ps1');
      writeFileSync(slowScript, '\uFEFFparam([string]$Root)\nStart-Sleep -Seconds 5\n', 'utf8');
      const timeoutRoot = makeCleanStorageRoot('lane-timeout');
      const secretFile = path.join(timeoutRoot, 'browser-host', 'secret');
      writeFileSync(secretFile, randomBytes(32));
      const lane = new BrowserLane({
        env: {
          ...process.env,
          WCU_BROWSER_EXTENSION_PIPE: makePipePath('lane-timeout'),
          WCU_BROWSER_EXTENSION_SECRET_FILE: secretFile,
          WCU_BROWSER_EXTENSION_STORAGE_ROOT: timeoutRoot,
        },
        storageCheckScript: slowScript,
        storageCheckTimeoutMs: 400,
      });
      try {
        await lane.extensionReady;
        assert.equal(lane.extensionListener?.state, 'error');
        assert.equal(lane.extensionListener?.reason, 'storage_check_failed');
        assert.equal(lane.extensionListener?.errorCode, 'WCU_STORAGE_CHECK_TIMEOUT');
        assert.equal(lane.extensionServer, undefined);
      } finally {
        lane.close();
      }
    }

    // 3f. Cancellation / close() during in-flight check MUST terminate child and NEVER resurrect listener!
    {
      const readyMarker = path.join(tmpRoot, 'cancel-check-ready.pid');
      const slowScript = path.join(tmpRoot, 'cancel-check.ps1');
      writeFileSync(
        slowScript,
        `\uFEFFparam([string]$Root)\n$tmp = "$env:WCU_CANCEL_READY.tmp"\n[IO.File]::WriteAllText($tmp, "$PID")\n[IO.File]::Move($tmp, $env:WCU_CANCEL_READY)\nStart-Sleep -Seconds 5\nexit 0\n`,
        'utf8',
      );
      const cancelRoot = makeCleanStorageRoot('lane-cancel');
      const secretFile = path.join(cancelRoot, 'browser-host', 'secret');
      writeFileSync(secretFile, randomBytes(32));
      const prevReady = process.env.WCU_CANCEL_READY;
      process.env.WCU_CANCEL_READY = readyMarker;
      let lane;
      try {
        lane = new BrowserLane({
          env: {
            ...process.env,
            WCU_BROWSER_EXTENSION_PIPE: makePipePath('lane-cancel'),
            WCU_BROWSER_EXTENSION_SECRET_FILE: secretFile,
            WCU_BROWSER_EXTENSION_STORAGE_ROOT: cancelRoot,
          },
          storageCheckScript: slowScript,
          storageCheckTimeoutMs: 10000,
        });
        let childPid = 0;
        const started = await waitUntil(() => {
          if (!existsSync(readyMarker)) return false;
          try {
            const parsed = Number(readFileSync(readyMarker, 'utf8').trim());
            if (Number.isSafeInteger(parsed) && parsed > 0) {
              childPid = parsed;
              return true;
            }
          } catch (err) {
            if (err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'ENOENT') return false;
            throw err;
          }
          return false;
        }, 5000);
        assert.equal(started, true, 'In-flight storage check process must actually have started before close()');
        assert.ok(Number.isSafeInteger(childPid) && childPid > 0, `Expected valid child PID, got ${childPid}`);
        lane.close();
        await lane.extensionReady;
        const childExited = await waitUntil(() => {
          try {
            process.kill(childPid, 0);
            return false;
          } catch (err) {
            return err?.code === 'ESRCH';
          }
        }, 4000);
        assert.equal(childExited, true, `In-flight storage check child PID ${childPid} must exit on lane.close()`);
        assert.equal(lane._storageCheckChild, null, 'lane._storageCheckChild must be cleared after close()');
        assert.equal(lane.extensionServer, undefined, 'Closed BrowserLane must never resurrect extensionServer after in-flight check');
        assert.notEqual(lane.extensionListener?.state, 'listening', 'Closed BrowserLane must not transition to listening');
      } finally {
        if (prevReady === undefined) delete process.env.WCU_CANCEL_READY;
        else process.env.WCU_CANCEL_READY = prevReady;
        lane?.close();
      }
    }
  }

  // =========================================================================
  // 4. Classifier, Diagnostics Whitelist, Doctor L2/L3/L4, Standalone & Recovery
  // =========================================================================
  {
    // 4a. classifyStorageSecurityError matrix (including legacy non-directory [WCU-ACL] & garbled stderr)
    assert.deepEqual(
      classifyStorageSecurityError('Use a private NTFS folder for DSH data. Expected directory at browser-host. See README [WCU-ACL].'),
      { kind: 'check_failed', category: 'path_not_directory', errorCode: 'WCU_STORAGE_PATH_NOT_DIRECTORY', ruleHint: null },
    );
    assert.deepEqual(
      classifyStorageSecurityError('Use a private NTFS folder for DSH data. Root path must be a directory. See README [WCU-ACL].'),
      { kind: 'check_failed', category: 'path_not_directory', errorCode: 'WCU_STORAGE_PATH_NOT_DIRECTORY', ruleHint: null },
    );
    assert.deepEqual(
      classifyStorageSecurityError('C:\\Users\\Administrator\\.dsh\\profiles\\desktop\\node_modules\\dsh-computer-use-win\\scripts\\check-extension-storage.ps1 : ʹ'),
      { kind: 'check_failed', category: 'unknown', errorCode: 'WCU_STORAGE_CHECK_ERROR', ruleHint: null },
    );
    assert.deepEqual(
      classifyStorageSecurityError('Exception calling "GetAccessControl" with "0" argument(s): FileNotFoundException'),
      { kind: 'check_failed', category: 'unknown', errorCode: 'WCU_STORAGE_CHECK_ERROR', ruleHint: null },
    );
    assert.deepEqual(
      classifyStorageSecurityError(''),
      { kind: 'check_failed', category: 'unknown', errorCode: 'WCU_STORAGE_CHECK_ERROR', ruleHint: null },
    );
    assert.equal(STORAGE_CHECK_ERROR_CODES.includes('WCU_STORAGE_CHECK_CONCURRENT'), true);

    // 4b. sanitizeBrowserExtensionDiagnostics whitelist (zero raw stderr leak)
    const sanitizedCheckFail = sanitizeBrowserExtensionDiagnostics({
      nativeHostIssue: 'acl-check-failed',
      listener: {
        state: 'error',
        reason: 'storage_check_failed',
        errorCode: 'WCU_STORAGE_CHECK_CONCURRENT',
        message: 'C:\\Users\\SecretAlice\\should-never-leak.tmp',
        at: '2026-12-22T03:07:27.819Z',
      },
    });
    assert.equal(sanitizedCheckFail.nativeHostIssue, 'acl-check-failed');
    assert.equal(sanitizedCheckFail.listener?.reason, 'storage_check_failed');
    assert.equal(sanitizedCheckFail.listener?.errorCode, 'WCU_STORAGE_CHECK_CONCURRENT');
    assert.equal(sanitizedCheckFail.listener?.message, undefined);
    assert.equal(JSON.stringify(sanitizedCheckFail).includes('SecretAlice'), false);

    // 4c. Doctor exact live-incident replay (garbled ʹ / empty / English non-ACL under legacy storage_untrusted)
    //     MUST NOT misclassify as STORAGE_ACL_DENIED and MUST NEVER show reset_storage_acl!
    const okDesktop = { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true };
    for (const [caseName, extPipe] of [
      ['garbled_legacy_storage_untrusted', {
        enabled: true,
        listener: {
          state: 'error',
          reason: 'storage_untrusted',
          message: 'C:\\Users\\Administrator\\.dsh\\profiles\\desktop\\node_modules\\dsh-computer-use-win\\scripts\\check-extension-storage.ps1 : ʹ',
        },
      }],
      ['empty_legacy_storage_untrusted', {
        enabled: true,
        listener: { state: 'error', reason: 'storage_untrusted', message: '' },
      }],
      ['english_non_acl_storage_untrusted', {
        enabled: true,
        listener: { state: 'error', reason: 'storage_untrusted', message: 'FileNotFoundException while calling GetAccessControl' },
      }],
      ['path_not_directory_with_wcu_acl_suffix', {
        enabled: true,
        listener: { state: 'error', reason: 'storage_untrusted', message: 'Use a private NTFS folder for DSH data. Expected directory at browser-host. See README [WCU-ACL].' },
      }],
      ['new_storage_check_failed_concurrent', {
        enabled: true,
        listener: { state: 'error', reason: 'storage_check_failed', errorCode: 'WCU_STORAGE_CHECK_CONCURRENT' },
      }],
      ['new_storage_check_failed_timeout', {
        enabled: true,
        listener: { state: 'error', reason: 'storage_check_failed', errorCode: 'WCU_STORAGE_CHECK_TIMEOUT' },
      }],
      ['new_storage_check_failed_root_vanished', {
        enabled: true,
        listener: { state: 'error', reason: 'storage_check_failed', errorCode: 'WCU_STORAGE_ROOT_VANISHED' },
      }],
      ['new_storage_check_failed_access_denied', {
        enabled: true,
        listener: { state: 'error', reason: 'storage_check_failed', errorCode: 'WCU_STORAGE_CHECK_ACCESS_DENIED' },
      }],
      ['native_host_acl_check_failed', {
        enabled: true,
        nativeHostIssue: 'acl-check-failed',
      }],
    ]) {
      for (const locale of ['zh', 'en']) {
        const rep = await runFourLayerDoctor({
          desktopBackend: okDesktop,
          extensionPipe: extPipe,
          extensionConnection: { enabled: true, connected: false, installed: true },
          targetProbe: { activeTabs: 0 },
        }, { locale });
        const [, l2, l3, l4] = rep.layers;
        assert.equal(l2.status, 'error', `${caseName}/${locale}: L2 must be error`);
        assert.equal(l2.code, 'STORAGE_ACL_CHECK_FAILED', `${caseName}/${locale}: L2 must be STORAGE_ACL_CHECK_FAILED, got ${l2.code}`);
        assert.equal(l2.secondaryFix, undefined, `${caseName}/${locale}: must NEVER offer reset_storage_acl`);
        assert.equal(l2.fix?.action, 'repair_native_host', `${caseName}/${locale}: L2 fix must stay legal L2 action repair_native_host`);
        assert.equal(l2.askDshPromptKey, 'doctorAskDshPipe', `${caseName}/${locale}: must use pipe prompt, not ACL reset prompt`);
        assert.equal(l3.status, 'warn', `${caseName}/${locale}: L3 warns while L2 blocks`);
        assert.equal(l3.askDshPromptKey, 'doctorAskDshExtBlockedPipe', `${caseName}/${locale}: L3 must use normal pipe blocked guidance, not ACL blocked`);
        assert.equal(l4.status, 'ok', `${caseName}/${locale}: idle L4 must remain ok`);
        assert.equal(l4.healthy, true);
        assert.equal(l4.idle, true);
        assert.equal(l4.fix, null);
      }
    }

    // 4d. Real ACL & Reparse rejection MUST win over both lstat-ok storageAcl and generalized listener storage_check_failed
    {
      const realAclWins = await runFourLayerDoctor({
        desktopBackend: okDesktop,
        extensionPipe: {
          enabled: true,
          nativeHostIssue: 'acl-failed',
          storageAcl: { ok: true, status: 'ok' },
          listener: { state: 'error', reason: 'storage_check_failed', errorCode: 'WCU_STORAGE_CHECK_CONCURRENT' },
        },
        extensionConnection: { enabled: true, connected: false },
        targetProbe: { activeTabs: 0 },
      }, { locale: 'zh' });
      assert.equal(realAclWins.layers[1].code, 'STORAGE_ACL_DENIED');
      assert.equal(realAclWins.layers[1].secondaryFix?.action, 'reset_storage_acl');

      const realReparseWins = await runFourLayerDoctor({
        desktopBackend: okDesktop,
        extensionPipe: {
          enabled: true,
          nativeHostIssue: 'reparse-point',
          storageAcl: { ok: true, status: 'ok' },
          listener: { state: 'error', reason: 'storage_check_failed', errorCode: 'WCU_STORAGE_CHECK_CONCURRENT' },
        },
        extensionConnection: { enabled: true, connected: false },
        targetProbe: { activeTabs: 0 },
      }, { locale: 'zh' });
      assert.equal(realReparseWins.layers[1].code, 'STORAGE_REPARSE_POINT_DENIED');
      assert.equal(realReparseWins.layers[1].secondaryFix, undefined);
    }

    // 4e. Standalone Doctor classifies PATH_NOT_DIRECTORY with [WCU-ACL] suffix as STORAGE_ACL_CHECK_FAILED (not ACL_DENIED)
    {
      const standaloneEnv = {
        ...process.env,
        DSH_HOME: path.join(tmpRoot, 'standalone-dsh'),
        LOCALAPPDATA: path.join(tmpRoot, 'standalone-local'),
      };
      mkdirSync(path.join(standaloneEnv.DSH_HOME, 'dsh-computer-use-win'), { recursive: true });
      const doc = runStandaloneDoctor({
        env: standaloneEnv,
        checkStorageAcl: () => {
          const err = new Error('exit 1');
          err.stderr = '[WCU-STORAGE-CHECK:PATH_NOT_DIRECTORY] Use a private NTFS folder for DSH data. Expected directory at browser-host. See README [WCU-ACL].';
          throw err;
        },
      });
      const check = doc.checks.find(c => c.id === 'shared_extension_host');
      assert.equal(check.ok, false);
      assert.equal(check.code, 'STORAGE_ACL_CHECK_FAILED');
      assert.equal(check.issue, 'acl-check-failed');
    }

    // 4f. Honest onRecovered contract: thrown error or { ok: false } MUST NOT report fixed: true
    {
      const failingRepair = createRepairNativeHostHandler({
        getLatestSettings: () => ({}),
        isExtensionSetupEnabled: () => true,
        setupExtensionHost: async () => ({ registrations: { edge: 'added' } }),
        onRecovered: async () => ({ ok: false, error: 'LISTENER_NOT_RECOVERED' }),
      });
      const r1 = await failingRepair();
      assert.equal(r1.ok, false);
      assert.equal(r1.fixed, false);
      assert.equal(r1.error, 'LISTENER_NOT_RECOVERED');

      const throwingRepair = createRepairNativeHostHandler({
        getLatestSettings: () => ({}),
        isExtensionSetupEnabled: () => true,
        setupExtensionHost: async () => ({ registrations: { edge: 'added' } }),
        onRecovered: async () => { throw new Error('bridge restart crashed'); },
      });
      const r2 = await throwingRepair();
      assert.equal(r2.ok, false);
      assert.equal(r2.fixed, false);
      assert.equal(r2.error, 'BRIDGE_RECOVERY_FAILED');

      const failingReset = createResetStorageAclHandler({
        getLatestSettings: () => ({}),
        isExtensionSetupEnabled: () => true,
        resetStorageAcl: async () => {},
        setupExtensionHost: async () => ({ registrations: { edge: 'added' } }),
        onRecovered: async () => ({ ok: false, error: 'LISTENER_NOT_RECOVERED' }),
      });
      const r3 = await failingReset({ confirmed: true });
      assert.equal(r3.ok, false);
      assert.equal(r3.fixed, false);
      assert.equal(r3.error, 'LISTENER_NOT_RECOVERED');

      // Doctor HTTP contract: layer:2 rejects restart_bridge (400 INVALID_LAYER), accepts repair_native_host,
      // and propagates onRecovered failure as ok:false, fixed:false.
      const doctorHttp = createDoctorHttpHandler({
        probes: {
          desktopBackend: () => okDesktop,
          extensionPipe: () => ({ enabled: true, listener: { state: 'error', reason: 'storage_check_failed', errorCode: 'WCU_STORAGE_CHECK_CONCURRENT' } }),
          extensionConnection: () => ({ enabled: true, connected: false }),
          targetProbe: () => ({ activeTabs: 0 }),
        },
        fixHandlers: {
          repair_native_host: failingRepair,
          restart_bridge: async () => ({ ok: true }),
        },
      });
      const srv = http.createServer((req, res) => doctorHttp(req, res));
      await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${srv.address().port}${DOCTOR_ROUTE}`;
      try {
        const badLayerRes = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
          body: JSON.stringify({ op: 'fix', action: 'restart_bridge', layer: 2 }),
        });
        assert.equal(badLayerRes.status, 400);
        assert.equal((await badLayerRes.json()).error, 'INVALID_LAYER');

        const repairRes = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
          body: JSON.stringify({ op: 'fix', action: 'repair_native_host', layer: 2 }),
        });
        assert.equal(repairRes.status, 200);
        const repairBody = await repairRes.json();
        assert.equal(repairBody.ok, false);
        assert.equal(repairBody.fixed, false);
        assert.equal(repairBody.error, 'LISTENER_NOT_RECOVERED');
      } finally {
        await new Promise(resolve => srv.close(resolve));
      }
    }

    // 4g. Real createExtensionListenerRecovery wired into createRepairNativeHostHandler + Doctor HTTP
    //     Covers: ENOENT, corrupt JSON, missing listener, stuck starting, stale historical listening
    //     earlier than restartStartedAt, already-healthy skip, fresh post-restart listening, and restart throw.
    {
      const runRecoveryCase = async ({ initialRaw, onRestart }) => {
        const stateFile = path.join(tmpRoot, `recovery-state-${randomBytes(4).toString('hex')}.json`);
        if (initialRaw !== null) writeFileSync(stateFile, initialRaw, 'utf8');
        let clockMs = Date.parse('2026-12-22T00:00:10.000Z');
        let restartCalls = 0;
        const recovery = createExtensionListenerRecovery({
          getStateFile: () => stateFile,
          restartBridge: async () => {
            restartCalls += 1;
            await onRestart?.({ stateFile, nowMs: clockMs });
          },
          now: () => clockMs,
          sleep: async (ms) => { clockMs += ms; },
          preCheckTimeoutMs: 200,
          waitTimeoutMs: 400,
          pollIntervalMs: 50,
        });
        const repairHandler = createRepairNativeHostHandler({
          getLatestSettings: () => ({}),
          isExtensionSetupEnabled: () => true,
          setupExtensionHost: async () => ({ registrations: { edge: 'added' } }),
          onRecovered: recovery,
        });
        const doctorHttp = createDoctorHttpHandler({
          probes: {
            desktopBackend: () => okDesktop,
            extensionPipe: () => ({ enabled: true, listener: { state: 'error', reason: 'storage_check_failed', errorCode: 'WCU_STORAGE_CHECK_CONCURRENT' } }),
            extensionConnection: () => ({ enabled: true, connected: false }),
            targetProbe: () => ({ activeTabs: 0 }),
          },
          fixHandlers: { repair_native_host: repairHandler },
        });
        const srv = http.createServer((req, res) => doctorHttp(req, res));
        await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
        const url = `http://127.0.0.1:${srv.address().port}${DOCTOR_ROUTE}`;
        try {
          const httpRes = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
            body: JSON.stringify({ op: 'fix', action: 'repair_native_host', layer: 2 }),
          });
          assert.equal(httpRes.status, 200);
          const body = await httpRes.json();
          return { body, restartCalls };
        } finally {
          await new Promise(resolve => srv.close(resolve));
        }
      };

      // ENOENT state file -> must NOT silently skip with fixed:true
      const rEnoent = await runRecoveryCase({ initialRaw: null, onRestart: async () => {} });
      assert.equal(rEnoent.restartCalls, 1);
      assert.equal(rEnoent.body.ok, false);
      assert.equal(rEnoent.body.fixed, false);
      assert.equal(rEnoent.body.error, 'LISTENER_NOT_RECOVERED');

      // Corrupt JSON -> must NOT silently skip with fixed:true
      const rCorrupt = await runRecoveryCase({ initialRaw: '{broken-json', onRestart: async () => {} });
      assert.equal(rCorrupt.restartCalls, 1);
      assert.equal(rCorrupt.body.ok, false);
      assert.equal(rCorrupt.body.fixed, false);

      // Missing listener property -> must NOT silently skip with fixed:true
      const rNoListener = await runRecoveryCase({ initialRaw: JSON.stringify({ browsers: [] }), onRestart: async () => {} });
      assert.equal(rNoListener.restartCalls, 1);
      assert.equal(rNoListener.body.ok, false);
      assert.equal(rNoListener.body.fixed, false);

      // Stuck starting -> must NOT silently skip with fixed:true
      const rStarting = await runRecoveryCase({
        initialRaw: JSON.stringify({ listener: { state: 'starting', at: '2026-12-22T00:00:09.000Z' } }),
        onRestart: async () => {},
      });
      assert.equal(rStarting.restartCalls, 1);
      assert.equal(rStarting.body.ok, false);
      assert.equal(rStarting.body.fixed, false);

      // Old error 00:00:00 + restart at 00:00:10 + historical listening 00:00:05 (< restartStartedAt!) -> MUST NOT accept as recovered!
      const rStaleHistory = await runRecoveryCase({
        initialRaw: JSON.stringify({ listener: { state: 'error', reason: 'storage_check_failed', at: '2026-12-22T00:00:00.000Z' } }),
        onRestart: async ({ stateFile }) => {
          writeFileSync(stateFile, JSON.stringify({ listener: { state: 'listening', at: '2026-12-22T00:00:05.000Z' } }), 'utf8');
        },
      });
      assert.equal(rStaleHistory.restartCalls, 1);
      assert.equal(rStaleHistory.body.ok, false);
      assert.equal(rStaleHistory.body.fixed, false);
      assert.equal(rStaleHistory.body.error, 'LISTENER_NOT_RECOVERED');

      // Fresh post-restart listening (>= restartStartedAt and > prevAtMs) -> recovers with fixed:true!
      const rFreshOk = await runRecoveryCase({
        initialRaw: JSON.stringify({ listener: { state: 'error', reason: 'storage_check_failed', at: '2026-12-22T00:00:00.000Z' } }),
        onRestart: async ({ stateFile, nowMs }) => {
          writeFileSync(stateFile, JSON.stringify({ listener: { state: 'listening', at: new Date(nowMs + 50).toISOString() } }), 'utf8');
        },
      });
      assert.equal(rFreshOk.restartCalls, 1);
      assert.equal(rFreshOk.body.fixed, true);

      // Already healthy listening -> skips restart cleanly!
      const rAlreadyHealthy = await runRecoveryCase({
        initialRaw: JSON.stringify({ listener: { state: 'listening', at: '2026-12-22T00:00:01.000Z' } }),
        onRestart: async () => { throw new Error('must not restart when already healthy'); },
      });
      assert.equal(rAlreadyHealthy.restartCalls, 0);
      assert.equal(rAlreadyHealthy.body.fixed, true);
    }

    // 4h. Precheck & Doctor combination tests:
    //     - root is a regular file (not_a_directory) & lstat EACCES (acl_unreadable) -> STORAGE_ACL_CHECK_FAILED (NO reset_storage_acl)
    //     - probe throwing error in standalone -> STORAGE_ACL_CHECK_FAILED
    //     - confirmed listener storage_reparse_point MUST beat non-reparse explicit storageAcl!
    {
      const fileAsRoot = path.join(tmpRoot, 'root-is-regular-file.txt');
      writeFileSync(fileAsRoot, 'not-a-dir');
      const precheckFileRoot = inspectStorageRootAcl({ root: fileAsRoot });
      assert.equal(precheckFileRoot.ok, false);
      assert.equal(precheckFileRoot.code, 'STORAGE_ACL_CHECK_FAILED');

      const docFileRoot = await runFourLayerDoctor({
        desktopBackend: okDesktop,
        extensionPipe: { enabled: true, storageAcl: precheckFileRoot },
        extensionConnection: { enabled: true, connected: false },
        targetProbe: { activeTabs: 0 },
      }, { locale: 'zh' });
      assert.equal(docFileRoot.layers[1].code, 'STORAGE_ACL_CHECK_FAILED');
      assert.equal(docFileRoot.layers[1].facts.storageCheckErrorCode, 'WCU_STORAGE_PATH_NOT_DIRECTORY');
      assert.equal(docFileRoot.layers[1].secondaryFix, undefined);

      const precheckUnreadable = inspectStorageRootAcl({
        root: path.join(tmpRoot, 'unreadable-virtual-root'),
        lstat: () => {
          const err = new Error('EACCES: permission denied');
          err.code = 'EACCES';
          throw err;
        },
      });
      assert.equal(precheckUnreadable.ok, false);
      assert.equal(precheckUnreadable.code, 'STORAGE_ACL_CHECK_FAILED');

      const docUnreadable = await runFourLayerDoctor({
        desktopBackend: okDesktop,
        extensionPipe: { enabled: true, storageAcl: precheckUnreadable },
        extensionConnection: { enabled: true, connected: false },
        targetProbe: { activeTabs: 0 },
      }, { locale: 'en' });
      assert.equal(docUnreadable.layers[1].code, 'STORAGE_ACL_CHECK_FAILED');
      assert.equal(docUnreadable.layers[1].facts.storageCheckErrorCode, 'WCU_STORAGE_CHECK_ACCESS_DENIED');
      assert.equal(docUnreadable.layers[1].secondaryFix, undefined);

      // Reparse-point precedence: listener storage_reparse_point MUST NOT be overwritten by non-reparse explicit storageAcl!
      const docReparseWins = await runFourLayerDoctor({
        desktopBackend: okDesktop,
        extensionPipe: {
          enabled: true,
          storageAcl: precheckFileRoot,
          listener: {
            state: 'error',
            reason: 'storage_reparse_point',
            errorCode: 'WCU_STORAGE_REPARSE_POINT',
            aclRuleHint: { kind: 'reparse_point', target: 'browser-extension' },
          },
        },
        extensionConnection: { enabled: true, connected: false },
        targetProbe: { activeTabs: 0 },
      }, { locale: 'zh' });
      assert.equal(docReparseWins.layers[1].code, 'STORAGE_REPARSE_POINT_DENIED');
      assert.equal(docReparseWins.layers[1].secondaryFix, undefined);

      // Standalone Doctor with root-is-file precheck and throwing probe -> STORAGE_ACL_CHECK_FAILED (no ACL reset button)
      const standaloneEnvFile = {
        ...process.env,
        DSH_HOME: path.join(tmpRoot, 'standalone-file-root'),
        LOCALAPPDATA: path.join(tmpRoot, 'standalone-file-local'),
      };
      mkdirSync(standaloneEnvFile.DSH_HOME, { recursive: true });
      writeFileSync(path.join(standaloneEnvFile.DSH_HOME, 'dsh-computer-use-win'), 'file-not-dir');
      const standaloneFileDoc = runStandaloneDoctor({ env: standaloneEnvFile });
      const standaloneFileCheck = standaloneFileDoc.checks.find(c => c.id === 'shared_extension_host');
      assert.equal(standaloneFileCheck.ok, false);
      assert.equal(standaloneFileCheck.code, 'STORAGE_ACL_CHECK_FAILED');

      const standaloneThrowDoc = runStandaloneDoctor({
        env: standaloneEnvFile,
        inspectRootAcl: () => {
          const err = new Error('EACCES: lstat blocked');
          err.code = 'EACCES';
          throw err;
        },
      });
      const standaloneThrowCheck = standaloneThrowDoc.checks.find(c => c.id === 'shared_extension_host');
      assert.equal(standaloneThrowCheck.ok, false);
      assert.equal(standaloneThrowCheck.code, 'STORAGE_ACL_CHECK_FAILED');

      // Table-driven positive-evidence matrix for explicit storageAcl probe codes:
      // unknown/check-error codes must NEVER invert into STORAGE_ACL_DENIED + reset_storage_acl,
      // and code-only STORAGE_REPARSE_POINT_DENIED must resolve to reparse (never reset_storage_acl).
      for (const [label, storageAcl, expectedCode, expectReset] of [
        ['etimedout_code', { ok: false, code: 'ETIMEDOUT' }, 'STORAGE_ACL_CHECK_FAILED', false],
        ['check_access_denied_code', { ok: false, code: 'WCU_STORAGE_CHECK_ACCESS_DENIED' }, 'STORAGE_ACL_CHECK_FAILED', false],
        ['check_concurrent_code', { ok: false, code: 'WCU_STORAGE_CHECK_CONCURRENT' }, 'STORAGE_ACL_CHECK_FAILED', false],
        ['unknown_io_code', { ok: false, code: 'EIO' }, 'STORAGE_ACL_CHECK_FAILED', false],
        ['reparse_code_only', { ok: false, code: 'STORAGE_REPARSE_POINT_DENIED' }, 'STORAGE_REPARSE_POINT_DENIED', false],
        ['reparse_wcu_code_only', { ok: false, code: 'WCU_STORAGE_REPARSE_POINT' }, 'STORAGE_REPARSE_POINT_DENIED', false],
        ['confirmed_acl_code_only', { ok: false, code: 'STORAGE_ACL_DENIED' }, 'STORAGE_ACL_DENIED', true],
        ['acl_code_but_only_unreadable_issue', { ok: false, code: 'STORAGE_ACL_DENIED', issues: [{ target: 'root', reason: 'acl_unreadable' }] }, 'STORAGE_ACL_CHECK_FAILED', false],
      ]) {
        const rep = await runFourLayerDoctor({
          desktopBackend: okDesktop,
          storageAcl,
          extensionPipe: {
            enabled: true,
            listener: { state: 'error', reason: 'storage_check_failed', errorCode: 'WCU_STORAGE_CHECK_CONCURRENT' },
          },
          extensionConnection: { enabled: true, connected: false },
          targetProbe: { activeTabs: 0 },
        }, { locale: 'zh' });
        assert.equal(rep.layers[1].code, expectedCode, `${label}: expected ${expectedCode}, got ${rep.layers[1].code}`);
        assert.equal(
          rep.layers[1].secondaryFix?.action === 'reset_storage_acl',
          expectReset,
          `${label}: expectReset=${expectReset}, got secondaryFix=${JSON.stringify(rep.layers[1].secondaryFix)}`,
        );
      }
    }

    // 4i. createResetStorageAclHandler stage separation: post-reset acl-check-failed (thrown or returned)
    //     MUST return STORAGE_ACL_CHECK_FAILED explaining permissions were reset and follow-up check did not complete!
    {
      const resetThenThrowCheckFail = createResetStorageAclHandler({
        getLatestSettings: () => ({}),
        isExtensionSetupEnabled: () => true,
        resetStorageAcl: async () => {},
        setupExtensionHost: async () => {
          const err = new Error('[WCU-STORAGE-CHECK:CONCURRENT_MODIFICATION] Storage security verification did not complete (WCU_STORAGE_CHECK_CONCURRENT).');
          err.code = 'WCU_STORAGE_CHECK_CONCURRENT';
          err.nativeHostIssue = 'acl-check-failed';
          throw err;
        },
      });
      const rThrow = await resetThenThrowCheckFail({ confirmed: true });
      assert.equal(rThrow.ok, false);
      assert.equal(rThrow.fixed, false);
      assert.equal(rThrow.error, 'STORAGE_ACL_CHECK_FAILED');
      assert.match(rThrow.message, /权限已重设/);
      assert.match(rThrow.messageEn, /permissions were reset/i);

      const resetThenReturnCheckFail = createResetStorageAclHandler({
        getLatestSettings: () => ({}),
        isExtensionSetupEnabled: () => true,
        resetStorageAcl: async () => {},
        setupExtensionHost: async () => ({ nativeHostIssue: 'acl-check-failed' }),
      });
      const rRet = await resetThenReturnCheckFail({ confirmed: true });
      assert.equal(rRet.ok, false);
      assert.equal(rRet.fixed, false);
      assert.equal(rRet.error, 'STORAGE_ACL_CHECK_FAILED');
      assert.match(rRet.message, /权限已重设/);
      assert.match(rRet.messageEn, /permissions were reset/i);
    }

    // 4j. data-paths.mjs preserves external WCU_DATA_ROOT_ACL_FAILED contract
    {
      const dpBad = makeCleanStorageRoot('data-paths-bad');
      execFileSync('icacls.exe', [dpBad, '/grant', '*S-1-1-0:(R)'], { windowsHide: true });
      assert.throws(
        () => assertPrivateDataRootAcl(dpBad),
        (err) => err && err.code === 'WCU_DATA_ROOT_ACL_FAILED',
        'data-paths.mjs must preserve WCU_DATA_ROOT_ACL_FAILED external contract',
      );
    }

    // 4k. inspectStorageRootAcl checks Firefox manifest and browser-extension-firefox subdir
    {
      const fxVirtualRoot = path.join(tmpRoot, 'virtual-firefox-root');
      const dirStat = () => ({ isDirectory: () => true, isSymbolicLink: () => false });
      const fileStat = () => ({ isDirectory: () => false, isSymbolicLink: () => false });
      const symlinkStat = () => ({ isDirectory: () => false, isSymbolicLink: () => true });
      const fxManifestPath = path.join(fxVirtualRoot, 'browser-host', 'com.dsh.computer_use.firefox.json').toLowerCase();
      const fxExtDirPath = path.join(fxVirtualRoot, 'browser-extension-firefox').toLowerCase();
      const rootPathLower = fxVirtualRoot.toLowerCase();
      const hostDirLower = path.join(fxVirtualRoot, 'browser-host').toLowerCase();

      const fxManifestReparse = inspectStorageRootAcl({
        root: fxVirtualRoot,
        readdir: () => [],
        lstat: (p) => {
          const norm = path.resolve(p).toLowerCase();
          if (norm === rootPathLower || norm === hostDirLower) return dirStat();
          if (norm === fxManifestPath) return symlinkStat();
          const err = new Error('ENOENT');
          err.code = 'ENOENT';
          throw err;
        },
      });
      assert.equal(fxManifestReparse.ok, false);
      assert.equal(fxManifestReparse.code, 'STORAGE_REPARSE_POINT_DENIED');
      assert.equal(fxManifestReparse.reparsePoint, true);
      assert.ok(fxManifestReparse.reparseTargets.includes('browser-host\\com.dsh.computer_use.firefox.json'));

      const fxExtDirReparse = inspectStorageRootAcl({
        root: fxVirtualRoot,
        readdir: () => [],
        lstat: (p) => {
          const norm = path.resolve(p).toLowerCase();
          if (norm === rootPathLower || norm === hostDirLower) return dirStat();
          if (norm === fxExtDirPath) return symlinkStat();
          if (norm === fxManifestPath) return fileStat();
          const err = new Error('ENOENT');
          err.code = 'ENOENT';
          throw err;
        },
      });
      assert.equal(fxExtDirReparse.ok, false);
      assert.equal(fxExtDirReparse.code, 'STORAGE_REPARSE_POINT_DENIED');
      assert.equal(fxExtDirReparse.reparsePoint, true);
      assert.ok(fxExtDirReparse.reparseTargets.includes('browser-extension-firefox'));

      const fxExtUnreadable = inspectStorageRootAcl({
        root: fxVirtualRoot,
        readdir: () => [],
        lstat: (p) => {
          const norm = path.resolve(p).toLowerCase();
          if (norm === rootPathLower || norm === hostDirLower) return dirStat();
          if (norm === fxExtDirPath) {
            const err = new Error('EACCES');
            err.code = 'EACCES';
            throw err;
          }
          const err = new Error('ENOENT');
          err.code = 'ENOENT';
          throw err;
        },
      });
      assert.equal(fxExtUnreadable.ok, false);
      assert.equal(fxExtUnreadable.code, 'STORAGE_ACL_CHECK_FAILED');
      assert.ok(fxExtUnreadable.issues.some((i) => i.target === 'browser-extension-firefox' && i.reason === 'acl_unreadable'));
    }
  }

  console.log(JSON.stringify({
    passed: true,
    suite: 'storage-acl-toctou-and-classification',
    shellsTested: psShells.map(([tag]) => tag),
    deterministicToctouRescan: true,
    persistentChurnAndSecondPassAttacks: true,
    observedRootVanishedGuard: true,
    browserLaneEndToEndAndCancel: true,
    doctorAndRecoveryClassification: true,
  }));
} finally {
  for (const p of cleanupDeniedPaths) {
    try { execFileSync('icacls.exe', [p, '/remove:d', process.env.USERNAME], { windowsHide: true }); } catch {}
  }
  rmSync(tmpRoot, { recursive: true, force: true });
}
