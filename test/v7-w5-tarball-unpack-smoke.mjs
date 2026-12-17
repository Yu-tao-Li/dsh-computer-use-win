// Real npm tarball unpack, per-module dynamic import, and live MCP stdio boot smoke test.
// Verifies that the published artifact is completely self-contained, free of dev/log clutter,
// ships all Wave 5 production modules, precompiled native DLLs, extension 0.2.0 files,
// and built-in recipes, and boots a working 26-tool MCP server straight from the unpacked tree.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoPkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));

function walkFiles(baseDir, currentDir = baseDir, acc = []) {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const absPath = path.join(currentDir, entry.name);
    const relPath = path.relative(baseDir, absPath).replaceAll('\\', '/');
    if (entry.isSymbolicLink()) {
      throw new Error(`Unexpected symbolic link inside unpacked tarball: ${relPath}`);
    }
    if (entry.isDirectory()) {
      walkFiles(baseDir, absPath, acc);
    } else if (entry.isFile()) {
      acc.push(relPath);
    }
  }
  return acc;
}

function listRepoAssets(subdir) {
  const root = path.join(repoRoot, subdir);
  const out = [];
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (/^(?:FILE_LOG\.md|FILE_INDEX\.json|FILE_HISTORY\.jsonl|\.file-log\.lock)$/i.test(entry.name)) {
        continue;
      }
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) out.push(path.relative(repoRoot, abs).replaceAll('\\', '/'));
    }
  }
  walk(root);
  return out.sort();
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function resolveTarCommand() {
  if (process.platform === 'win32') {
    const winTar = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (existsSync(winTar)) return winTar;
  }
  return 'tar';
}

function stripJsComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:"'])\/\/.*$/gm, '$1');
}

async function runMcpStdioSmoke(unpackedPkg, serverTempDir, expectedVersion, expectedToolNames) {
  const serverEntry = path.join(unpackedPkg, 'mcp', 'server.mjs');
  const controlDir = path.join(serverTempDir, 'control');
  mkdirSync(controlDir, { recursive: true });

  const child = spawn(process.execPath, [serverEntry], {
    cwd: unpackedPkg,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      TEMP: serverTempDir,
      TMP: serverTempDir,
      NODE_ENV: 'test',
      WCU_CONTROL_DIR: controlDir,
      WCU_INDICATOR: '0',
      WCU_TEST_NO_TAKEOVER: '1',
    },
  });

  let stdoutBuf = '';
  let stderrLog = '';
  const pending = new Map();
  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });

  child.stderr.on('data', (chunk) => {
    stderrLog += chunk.toString('utf8');
  });

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let newlineIdx;
    while ((newlineIdx = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, newlineIdx).trim();
      stdoutBuf = stdoutBuf.slice(newlineIdx + 1);
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        for (const { reject } of pending.values()) {
          reject(new Error(`Malformed JSON-RPC line from server: ${line.slice(0, 200)} (${err.message})`));
        }
        pending.clear();
        return;
      }
      if (parsed && parsed.id !== undefined && pending.has(parsed.id)) {
        const entry = pending.get(parsed.id);
        pending.delete(parsed.id);
        clearTimeout(entry.timer);
        entry.resolve(parsed);
      }
    }
  });

  child.once('error', (err) => {
    for (const { reject } of pending.values()) reject(err);
    pending.clear();
  });

  function request(id, method, params, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for MCP response id=${id} (${method}). stderr:\n${stderrLog}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      const payload = params === undefined
        ? { jsonrpc: '2.0', id, method }
        : { jsonrpc: '2.0', id, method, params };
      child.stdin.write(JSON.stringify(payload) + '\n');
    });
  }

  function notify(method, params) {
    const payload = params === undefined
      ? { jsonrpc: '2.0', method }
      : { jsonrpc: '2.0', method, params };
    child.stdin.write(JSON.stringify(payload) + '\n');
  }

  try {
    const initResp = await request(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'wcu-tarball-unpack-smoke', version: '1.0.0' },
    });
    assert.equal(initResp.error, undefined, `initialize returned error: ${JSON.stringify(initResp.error)}`);
    assert.equal(initResp.result?.serverInfo?.name, 'windows-computer-use');
    assert.equal(
      initResp.result?.serverInfo?.version,
      expectedVersion,
      `Expected serverInfo.version === ${expectedVersion}, got ${initResp.result?.serverInfo?.version}`,
    );
    assert.ok(typeof initResp.result?.protocolVersion === 'string' && initResp.result.protocolVersion.length > 0);
    assert.ok(initResp.result?.capabilities?.tools, 'initialize must advertise tools capability');

    notify('notifications/initialized');

    const listResp = await request(2, 'tools/list');
    assert.equal(listResp.error, undefined, `tools/list returned error: ${JSON.stringify(listResp.error)}`);
    const tools = listResp.result?.tools;
    assert.ok(Array.isArray(tools), 'tools/list must return an array');
    assert.equal(tools.length, 26, `Expected 26 MCP tools, got ${tools.length}`);

    const actualNames = tools.map((t) => t.name).sort();
    const expectedFullNames = expectedToolNames.map((n) => `windows_computer_use_${n}`).sort();
    assert.deepEqual(actualNames, expectedFullNames, 'tools/list names must match unpacked catalog.mjs TOOL_NAMES');

    for (const tool of tools) {
      assert.ok(typeof tool.description === 'string' && tool.description.trim().length > 0, `Tool ${tool.name} missing description`);
      assert.equal(tool.inputSchema?.type, 'object', `Tool ${tool.name} must expose object inputSchema`);
    }

    // Exercise one zero-side-effect tool call from the unpacked server to verify live dispatch.
    const waitResp = await request(3, 'tools/call', {
      name: 'windows_computer_use_wait',
      arguments: { milliseconds: 1 },
    });
    assert.equal(waitResp.error, undefined, `tools/call(wait) returned JSON-RPC error: ${JSON.stringify(waitResp.error)}`);
    assert.ok(!waitResp.result?.isError, `tools/call(wait) returned tool error: ${JSON.stringify(waitResp.result)}`);

    child.stdin.end();
    let exitTimer;
    const exited = await Promise.race([
      exitPromise,
      new Promise((resolve) => {
        exitTimer = setTimeout(() => resolve({ timedOut: true }), 8000);
        exitTimer.unref?.();
      }),
    ]);
    clearTimeout(exitTimer);
    if (exited.timedOut) {
      child.kill();
      await exitPromise;
      throw new Error(`Unpacked MCP server did not exit cleanly after stdin close. stderr:\n${stderrLog}`);
    }
    assert.equal(exited.code, 0, `Unpacked MCP server exited with code ${exited.code}. stderr:\n${stderrLog}`);
    assert.ok(
      stderrLog.includes(`windows-computer-use MCP server ${expectedVersion} ready`),
      `Expected ready banner in stderr, got: ${stderrLog}`,
    );

    return {
      serverVersion: initResp.result.serverInfo.version,
      toolCount: tools.length,
    };
  } finally {
    for (const { timer } of pending.values()) clearTimeout(timer);
    pending.clear();
    if (child.exitCode === null && !child.killed) {
      child.kill();
      let killTimer;
      await Promise.race([
        exitPromise,
        new Promise((resolve) => {
          killTimer = setTimeout(resolve, 3000);
          killTimer.unref?.();
        }),
      ]);
      clearTimeout(killTimer);
    }
  }
}

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'wcu-w5-tarball-smoke-'));
const packDir = path.join(tmpRoot, 'pack');
const unpackDir = path.join(tmpRoot, 'unpacked');
const unpackedPkg = path.join(unpackDir, 'package');
const serverTempDir = path.join(tmpRoot, 'server-tmp');

try {
  mkdirSync(packDir, { recursive: true });
  mkdirSync(unpackDir, { recursive: true });
  mkdirSync(serverTempDir, { recursive: true });

  // ==========================================================================
  // 1. Run real `npm pack --pack-destination <tmp> --ignore-scripts` & untar
  // ==========================================================================
  const packCmd = process.platform === 'win32' ? 'cmd.exe' : 'npm';
  const packArgs = process.platform === 'win32'
    ? ['/d', '/s', '/c', 'npm', 'pack', '--pack-destination', packDir, '--ignore-scripts']
    : ['pack', '--pack-destination', packDir, '--ignore-scripts'];

  const packRes = spawnSync(packCmd, packArgs, {
    cwd: repoRoot,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(
    packRes.status,
    0,
    `npm pack failed (status=${packRes.status}): ${packRes.error?.message || packRes.stderr || packRes.stdout}`,
  );

  const tarballs = readdirSync(packDir).filter((f) => f.endsWith('.tgz'));
  assert.equal(tarballs.length, 1, `Expected exactly 1 tarball in ${packDir}, found: ${tarballs.join(', ')}`);
  const expectedTarballName = `${repoPkg.name}-${repoPkg.version}.tgz`;
  assert.equal(tarballs[0], expectedTarballName, `Unexpected tarball name: ${tarballs[0]}`);

  const tarballPath = path.join(packDir, tarballs[0]);
  const tarballBuf = readFileSync(tarballPath);
  assert.ok(tarballBuf.length > 10000, `Tarball unexpectedly small: ${tarballBuf.length} bytes`);
  assert.equal(tarballBuf[0], 0x1f, 'Tarball must have valid gzip magic byte 0');
  assert.equal(tarballBuf[1], 0x8b, 'Tarball must have valid gzip magic byte 1');

  const tarCmd = resolveTarCommand();
  const untarRes = spawnSync(tarCmd, ['-xzf', tarballPath, '-C', unpackDir], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(
    untarRes.status,
    0,
    `tar -xzf failed (status=${untarRes.status}): ${untarRes.error?.message || untarRes.stderr}`,
  );
  assert.ok(existsSync(path.join(unpackedPkg, 'package.json')), 'Unpacked package/package.json missing');

  const unpackedPkgJson = JSON.parse(readFileSync(path.join(unpackedPkg, 'package.json'), 'utf8'));
  assert.equal(unpackedPkgJson.name, 'dsh-computer-use-win');
  assert.equal(unpackedPkgJson.version, repoPkg.version);
  console.log(`PASS step 1: packed & unpacked ${expectedTarballName} (${tarballBuf.length} bytes)`);

  // ==========================================================================
  // 2. Audit unpacked tree: 0 forbidden files + full required inventory
  // ==========================================================================
  const unpackedFiles = walkFiles(unpackedPkg).sort();
  const unpackedSet = new Set(unpackedFiles);
  assert.ok(unpackedFiles.length >= repoPkg.files.length, 'Unpacked file count smaller than package.json "files"');

  // 2a. Zero forbidden files (FILE_LOG*, test/, docs/, *.log, .git, etc.)
  const forbiddenRe = /FILE_LOG|FILE_INDEX\.json|FILE_HISTORY\.jsonl|\.file-log\.lock|FILE_ORGANIZE|^test\/|^docs\/|^\.git\/|^node_modules\/|\.log$|\.tgz$|\.tmp$/i;
  const forbiddenHits = unpackedFiles.filter((rel) => forbiddenRe.test(rel));
  assert.deepEqual(forbiddenHits, [], `Forbidden files leaked into tarball: ${forbiddenHits.join(', ')}`);

  // 2b. Every entry declared in package.json "files" must exist in unpacked tree
  for (const declared of repoPkg.files) {
    assert.ok(!declared.includes('*'), `package.json "files" must not use risky wildcards: ${declared}`);
    assert.ok(unpackedSet.has(declared), `Declared package.json file missing after unpack: ${declared}`);
    const st = statSync(path.join(unpackedPkg, declared));
    assert.ok(st.size > 0, `Unpacked file is empty (0 bytes): ${declared}`);
  }

  // 2c. Every production mcp/*.mjs and mcp/client.js on disk is unpacked (including Wave 5 additions)
  const repoMcpFiles = readdirSync(path.join(repoRoot, 'mcp'))
    .filter((f) => /\.(?:mjs|js)$/.test(f))
    .map((f) => `mcp/${f}`)
    .sort();
  const missingMcp = repoMcpFiles.filter((rel) => !unpackedSet.has(rel));
  assert.deepEqual(missingMcp, [], `Production mcp files missing from tarball: ${missingMcp.join(', ')}`);

  const wave5RequiredModules = [
    'mcp/artifact-bridge.mjs',
    'mcp/cross-lane-guard.mjs',
    'mcp/os-dialog-relay.mjs',
  ];
  for (const modRel of wave5RequiredModules) {
    assert.ok(unpackedSet.has(modRel), `Wave 5 module missing from tarball: ${modRel}`);
  }

  // 2d. All 4 precompiled native DLLs + manifest.json with PE header & SHA-256 verification
  const expectedDlls = [
    'scripts/native/wcu-clipboard-netfx.dll',
    'scripts/native/wcu-native-netfx.dll',
    'scripts/native/wcu-ocr-netfx.dll',
    'scripts/native/wcu-takeover-netfx.dll',
  ];
  assert.ok(unpackedSet.has('scripts/native/manifest.json'), 'scripts/native/manifest.json missing');
  const nativeManifest = JSON.parse(readFileSync(path.join(unpackedPkg, 'scripts/native/manifest.json'), 'utf8'));
  assert.equal(nativeManifest.version, repoPkg.version, `Native manifest version must be ${repoPkg.version}`);
  const manifestByFile = new Map(
    Object.values(nativeManifest.helpers || {}).map((info) => [`scripts/native/${info.file}`, info]),
  );
  assert.equal(manifestByFile.size, 4, 'Native manifest must describe all 4 precompiled DLLs');

  for (const dllRel of expectedDlls) {
    assert.ok(unpackedSet.has(dllRel), `Precompiled DLL missing from tarball: ${dllRel}`);
    const dllPath = path.join(unpackedPkg, dllRel);
    const header = readFileSync(dllPath).subarray(0, 2);
    assert.equal(header.toString('ascii'), 'MZ', `${dllRel} is not a valid Windows PE/DLL binary`);
    const manifestEntry = manifestByFile.get(dllRel);
    assert.ok(manifestEntry, `${dllRel} missing from scripts/native/manifest.json`);
    assert.equal(
      sha256File(dllPath).toLowerCase(),
      String(manifestEntry.sha256).toLowerCase(),
      `${dllRel} SHA-256 mismatch against unpacked scripts/native/manifest.json`,
    );
  }

  // 2e. Extension 0.2.0 complete file parity + manifest/locales/icons validity
  const repoExtensionFiles = listRepoAssets('extension');
  const missingExtension = repoExtensionFiles.filter((rel) => !unpackedSet.has(rel));
  assert.deepEqual(missingExtension, [], `Extension files missing from tarball: ${missingExtension.join(', ')}`);
  const extManifest = JSON.parse(readFileSync(path.join(unpackedPkg, 'extension/manifest.json'), 'utf8'));
  assert.equal(extManifest.manifest_version, 3, 'Extension must be MV3');
  assert.equal(extManifest.version, '0.2.0', `Expected extension version 0.2.0, got ${extManifest.version}`);
  for (const localeFile of ['extension/_locales/en/messages.json', 'extension/_locales/zh_CN/messages.json']) {
    const parsedLocale = JSON.parse(readFileSync(path.join(unpackedPkg, localeFile), 'utf8'));
    assert.ok(parsedLocale.name?.message, `${localeFile} missing extension name`);
  }
  const pngMagic = Buffer.from('89504e470d0a1a0a', 'hex');
  for (const size of [16, 32, 48, 128]) {
    const iconRel = `extension/icons/icon-${size}.png`;
    assert.ok(unpackedSet.has(iconRel), `Extension icon missing: ${iconRel}`);
    assert.ok(
      readFileSync(path.join(unpackedPkg, iconRel)).subarray(0, 8).equals(pngMagic),
      `${iconRel} is not a valid PNG`,
    );
  }
  assert.ok(unpackedSet.has('extension-host/host.mjs'), 'extension-host/host.mjs missing');
  assert.ok(unpackedSet.has('extension-host/browser-host.cs'), 'extension-host/browser-host.cs missing');

  // 2f. Built-in recipes complete parity & valid schema
  const repoRecipeFiles = listRepoAssets('recipes');
  assert.ok(repoRecipeFiles.length >= 2, 'Expected built-in recipe manifests');
  const missingRecipes = repoRecipeFiles.filter((rel) => !unpackedSet.has(rel));
  assert.deepEqual(missingRecipes, [], `Built-in recipes missing from tarball: ${missingRecipes.join(', ')}`);
  for (const recipeRel of [
    'recipes/builtin/arxiv-paper-meta/manifest.json',
    'recipes/builtin/github-repo-meta/manifest.json',
  ]) {
    assert.ok(unpackedSet.has(recipeRel), `Built-in recipe missing: ${recipeRel}`);
    const recipe = JSON.parse(readFileSync(path.join(unpackedPkg, recipeRel), 'utf8'));
    assert.equal(recipe.schemaVersion, 'dsh-site-recipe/v1', `${recipeRel} schemaVersion mismatch`);
    assert.ok(recipe.site && recipe.commands && Object.keys(recipe.commands).length > 0, `${recipeRel} missing commands`);
  }

  console.log(
    `PASS step 2: inventory audit clean (${unpackedFiles.length} files, 0 forbidden, ${repoMcpFiles.length} mcp files, 4 DLLs SHA-256 verified, extension ${extManifest.version} (${repoExtensionFiles.length} files), ${repoRecipeFiles.length} built-in recipes)`,
  );

  // ==========================================================================
  // 3. Static relative-import closure + live dynamic import() of unpacked modules
  // ==========================================================================
  // 3a. Static relative import verification across ALL unpacked .mjs files (including dsh-plugin.mjs)
  const allUnpackedMjs = unpackedFiles.filter((rel) => rel.endsWith('.mjs'));
  let checkedRelativeEdges = 0;
  for (const rel of allUnpackedMjs) {
    const src = stripJsComments(readFileSync(path.join(unpackedPkg, rel), 'utf8'));
    const baseDir = path.posix.dirname(rel);
    for (const match of src.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*)['"](\.\.?\/[^'"?]+)(?:\?[^'"]*)?['"]/g)) {
      const target = match[1];
      const resolved = path.posix.normalize(path.posix.join(baseDir, target));
      assert.ok(
        unpackedSet.has(resolved),
        `Unpacked module ${rel} references missing relative file ${target} (resolved: ${resolved})`,
      );
      checkedRelativeEdges++;
    }
  }

  // 3b. Dynamic import() EVERY standalone unpacked mcp/*.mjs module (all except dsh-plugin.mjs
  //     which imports optional host peerDependency @deepseek-ai/schemastery).
  const unpackedMcpMjs = unpackedFiles.filter((rel) => /^mcp\/[^/]+\.mjs$/.test(rel));
  const standaloneModules = unpackedMcpMjs.filter((rel) => rel !== 'mcp/dsh-plugin.mjs');
  const importedModules = new Map();

  for (const rel of standaloneModules) {
    const absPath = path.join(unpackedPkg, rel);
    const specifier = rel === 'mcp/server.mjs'
      ? `${pathToFileURL(absPath).href}?relay-catalog`
      : pathToFileURL(absPath).href;
    const mod = await import(specifier);
    importedModules.set(rel, mod);
  }

  // Spot-check key exports from the newly added Wave 5 modules & core runtime modules
  const artifactBridge = importedModules.get('mcp/artifact-bridge.mjs');
  assert.equal(typeof artifactBridge?.createArtifactBridge, 'function', 'artifact-bridge.mjs createArtifactBridge export');
  assert.equal(artifactBridge?.EXECUTABLE_OR_MACRO_EXTENSIONS?.length, 45, 'artifact-bridge.mjs 45 blocked extensions');

  const crossLaneGuard = importedModules.get('mcp/cross-lane-guard.mjs');
  assert.equal(typeof crossLaneGuard?.createCrossLaneLoopGuard, 'function', 'cross-lane-guard.mjs createCrossLaneLoopGuard export');
  assert.equal(typeof crossLaneGuard?.buildDesktopV7, 'function', 'cross-lane-guard.mjs buildDesktopV7 export');

  const osDialogRelay = importedModules.get('mcp/os-dialog-relay.mjs');
  assert.equal(typeof osDialogRelay?.classifyOsDialogWindow, 'function', 'os-dialog-relay.mjs classifyOsDialogWindow export');
  assert.equal(typeof osDialogRelay?.validateNativeDialogPath, 'function', 'os-dialog-relay.mjs validateNativeDialogPath export');
  assert.equal(typeof osDialogRelay?.createActiveModalRelay, 'function', 'os-dialog-relay.mjs createActiveModalRelay export');

  const unpackedCatalog = importedModules.get('mcp/catalog.mjs');
  assert.equal(unpackedCatalog?.TOOL_NAMES?.length, 26, 'unpacked catalog.mjs must define 26 tools');

  const unpackedRecipes = importedModules.get('mcp/recipe-store.mjs');
  assert.equal(typeof unpackedRecipes?.loadRecipeIndex, 'function', 'recipe-store.mjs loadRecipeIndex export');

  // 3c. Verify unpacked mcp/client.js compiles & registers cleanly in a sandboxed VM
  const clientSrc = readFileSync(path.join(unpackedPkg, 'mcp/client.js'), 'utf8');
  let registeredClient = null;
  vm.runInNewContext(clientSrc, {
    window: { __ModuleLoader__: { load: (def) => { registeredClient = def; } } },
  });
  assert.ok(registeredClient && typeof registeredClient.factory === 'function', 'unpacked mcp/client.js must register a valid client module');

  console.log(
    `PASS step 3: dynamically imported all ${standaloneModules.length} standalone unpacked mcp/*.mjs modules (0 missing relative deps across ${checkedRelativeEdges} static edges) + verified mcp/client.js`,
  );

  // ==========================================================================
  // 4. Live MCP stdio boot from unpacked directory: initialize + tools/list + wait
  // ==========================================================================
  const live = await runMcpStdioSmoke(unpackedPkg, serverTempDir, repoPkg.version, unpackedCatalog.TOOL_NAMES);
  console.log(
    `PASS step 4: live unpacked MCP server booted cleanly (serverInfo.version=${live.serverVersion}, tools=${live.toolCount}, wait call OK)`,
  );
  console.log('PASS v7-w5-tarball-unpack-smoke');
} finally {
  rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
