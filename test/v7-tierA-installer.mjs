// Batch 3A (Tier-A A2) regression suite:
// - Curated 22-harness registry honesty (detect/generate/safeAutoWrite/officialCli/verified)
// - Schema accuracy: mcpServers vs mcpServers_stdio vs VS Code servers vs OpenCode/Kilo mcp vs OpenClaw/AutoClaw mcp.servers vs Codex TOML vs Goose/Hermes YAML
// - Safe JSON writer: BOM/CRLF/indent preservation, duplicate-key & comment rejection, symlink/hardlink refusal,
//   same-name foreign entry protection, zero-write dry-run, private backups outside synced dir + cap, manifest uninstall
// - Spaces + Chinese paths round-trip, redacted doctor, and REAL offline .tgz install verifying all 3 bin shims
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURATED_HARNESS_BRANDS } from '../mcp/harness-brand.mjs';
import { HARNESS_KIT_MANIFEST } from '../mcp/harness-kit-manifest.mjs';
import { buildHarnessKit } from '../scripts/build-harness-kit.mjs';
import {
  HARNESS_REGISTRY,
  antigravityPluginDir,
  createHarnessSettingsExtension,
  detectEphemeralServerPath,
  detectHarnesses,
  generateHarnessSnippet,
  installAntigravityPlugin,
  installHarness,
  installerBackupDir,
  installerManifestPath,
  parseStrictJsonNoDuplicates,
  readAntigravityPluginState,
  readHarnessSkillTemplate,
  resolveRuntime,
  resolveSafeCliInvocation,
  runInstallerDoctor,
  uninstallHarness,
} from '../packages/harness-kit/lib/install-harness.mjs';
import { makePrivateTemp } from './private-temp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scratch = mkdtempSync(path.join(os.tmpdir(), 'wcu-tierA-installer-'));
makePrivateTemp(scratch);

const home = path.join(scratch, 'Home');
const appData = path.join(home, 'AppData', 'Roaming');
const localAppData = path.join(home, 'AppData', 'Local');
mkdirSync(appData, { recursive: true });
mkdirSync(localAppData, { recursive: true });
const testEnv = { ...process.env, USERPROFILE: home, HOME: home, APPDATA: appData, LOCALAPPDATA: localAppData };

// ============================================================================
// 1. Registry completeness & capability honesty (22 curated non-DSH harnesses)
// ============================================================================
{
  assert.equal(HARNESS_REGISTRY.length, 22);
  assert.equal(HARNESS_KIT_MANIFEST.harnesses.length, 22);
  assert.equal(HARNESS_REGISTRY[0].id, 'antigravity', 'Antigravity must be listed first');
  assert.equal(HARNESS_KIT_MANIFEST.harnesses[0].id, 'antigravity', 'Manifest display list must put Antigravity first');
  for (const h of HARNESS_REGISTRY) {
    assert.ok(CURATED_HARNESS_BRANDS[h.id], `Missing brand entry for ${h.id}`);
    assert.equal(CURATED_HARNESS_BRANDS[h.id].name, h.name, `Display name drift for ${h.id}`);
    const mEntry = HARNESS_KIT_MANIFEST.harnesses.find(x => x.id === h.id);
    assert.ok(mEntry, `Missing manifest display entry for ${h.id}`);
    assert.equal(mEntry.name, h.name);
    assert.equal(mEntry.mode, h.capabilities.safeAutoWrite ? 'safe_auto_write' : 'snippet_only');
    assert.equal(mEntry.verified, h.capabilities.verified);
    assert.equal(typeof h.capabilities.detect, 'boolean');
    assert.equal(typeof h.capabilities.generate, 'boolean');
    assert.equal(typeof h.capabilities.safeAutoWrite, 'boolean');
    assert.equal(typeof h.capabilities.verified, 'boolean');
  }
  const autoWrite = HARNESS_REGISTRY.filter(h => h.capabilities.safeAutoWrite).map(h => h.id).sort();
  assert.deepEqual(autoWrite, ['claude-code', 'claude-desktop', 'cline', 'cursor', 'gemini-cli', 'vscode', 'windsurf'], 'Only 7 stable single-schema pure-JSON targets enable safeAutoWrite');
  const nonAuto = HARNESS_REGISTRY.filter(h => !h.capabilities.safeAutoWrite).map(h => h.id).sort();
  assert.deepEqual(
    nonAuto,
    ['antigravity', 'autoclaw', 'codex', 'copilot', 'goose', 'hermes', 'kilocode', 'kimi-code', 'lobsterai', 'openclaw', 'opencode', 'qoder', 'trae', 'workbuddy', 'zcode'],
    'Non-JSON / multi-product / evolving harnesses must honestly declare safeAutoWrite: false',
  );
}

// ============================================================================
// 2. Schema correctness + spaces & Chinese paths in generated snippets
// ============================================================================
{
  const unicodeDir = path.join(scratch, '程序 目录');
  const fakeNode = path.join(unicodeDir, 'node.exe');
  const fakeServer = path.join(unicodeDir, 'mcp', 'server.mjs');

  // Codex TOML: snippet_only, never touches config.toml
  const codexFile = path.join(home, '.codex', 'config.toml');
  mkdirSync(path.dirname(codexFile), { recursive: true });
  writeFileSync(codexFile, '# user comment\nmodel = "gpt-5"\n', 'utf8');
  const codexRes = await installHarness('codex', { env: testEnv, nodeExe: fakeNode, serverScript: fakeServer });
  assert.equal(codexRes.mode, 'snippet_only');
  assert.equal(codexRes.written, false);
  assert.equal(readFileSync(codexFile, 'utf8'), '# user comment\nmodel = "gpt-5"\n');
  assert.match(codexRes.snippet, /\[mcp_servers\.windows-computer-use\]/);
  assert.match(codexRes.snippet, /\[mcp_servers\.windows-computer-use\.env\]/);
  assert.match(codexRes.snippet, /WCU_HARNESS_ID = "codex"/);
  assert.equal(codexRes.snippet.includes('程序 目录'), true);

  // Goose YAML: snippet_only, never touches config.yaml
  const gooseRes = await installHarness('goose', { env: testEnv, nodeExe: fakeNode, serverScript: fakeServer });
  assert.equal(gooseRes.mode, 'snippet_only');
  assert.equal(gooseRes.written, false);
  assert.match(gooseRes.snippet, /^extensions:/m);
  assert.match(gooseRes.snippet, /type: stdio/);
  assert.match(gooseRes.snippet, /WCU_HARNESS_ID: "goose"/);

  // Kilo JSONC: snippet_only with command array & environment
  const kiloRes = await installHarness('kilocode', { env: testEnv, nodeExe: fakeNode, serverScript: fakeServer });
  assert.equal(kiloRes.mode, 'snippet_only');
  assert.equal(kiloRes.written, false);
  const kiloJson = JSON.parse(kiloRes.snippet);
  assert.equal(kiloJson.mcp['windows-computer-use'].type, 'local');
  assert.deepEqual(kiloJson.mcp['windows-computer-use'].command, [path.resolve(fakeNode), path.resolve(fakeServer)]);
  assert.equal(kiloJson.mcp['windows-computer-use'].environment.WCU_HARNESS_ID, 'kilocode');

  // VS Code uses `servers` with `type: 'stdio'`
  const vsSnippet = JSON.parse(generateHarnessSnippet(HARNESS_REGISTRY.find(h => h.id === 'vscode'), { nodeExe: fakeNode, serverScript: fakeServer }));
  assert.equal(vsSnippet.servers['windows-computer-use'].type, 'stdio');
  assert.equal(vsSnippet.mcpServers, undefined);

  // OpenCode uses `mcp` with command array (snippet_only)
  const ocSnippet = JSON.parse(generateHarnessSnippet(HARNESS_REGISTRY.find(h => h.id === 'opencode'), { nodeExe: fakeNode, serverScript: fakeServer }));
  assert.equal(ocSnippet.mcp['windows-computer-use'].type, 'local');
  assert.equal(Array.isArray(ocSnippet.mcp['windows-computer-use'].command), true);

  // R1 P1-8: OpenClaw uses `mcp.servers` (NOT top-level mcpServers) and Qoder CLI targets ~/.qoder/settings.json
  const openclawSpec = HARNESS_REGISTRY.find(h => h.id === 'openclaw');
  const openclawSnippet = JSON.parse(generateHarnessSnippet(openclawSpec, { nodeExe: fakeNode, serverScript: fakeServer }));
  assert.ok(openclawSnippet.mcp?.servers?.['windows-computer-use']);
  assert.equal(openclawSnippet.mcpServers, undefined);
  assert.equal(openclawSpec.capabilities.safeAutoWrite, false);
  const qoderSpec = HARNESS_REGISTRY.find(h => h.id === 'qoder');
  assert.equal(qoderSpec.capabilities.safeAutoWrite, false);
  assert.equal(qoderSpec.configPath(testEnv), path.join(home, '.qoder', 'settings.json'));

  // Domestic + global developer expansion (ALL snippet_only, zero file writes):
  // Hermes Agent YAML (`mcp_servers:`)
  const hermesRes = await installHarness('hermes', { env: testEnv, nodeExe: fakeNode, serverScript: fakeServer });
  assert.equal(hermesRes.mode, 'snippet_only');
  assert.equal(hermesRes.written, false);
  assert.match(hermesRes.snippet, /^mcp_servers:/m);
  assert.match(hermesRes.snippet, /WCU_HARNESS_ID: "hermes"/);
  assert.equal(hermesRes.snippet.includes('程序 目录'), true);

  // WorkBuddy (`mcpServers` with explicit `type: "stdio"`)
  const wbRes = await installHarness('workbuddy', { env: testEnv, nodeExe: fakeNode, serverScript: fakeServer });
  assert.equal(wbRes.mode, 'snippet_only');
  assert.equal(wbRes.written, false);
  const wbJson = JSON.parse(wbRes.snippet);
  assert.equal(wbJson.mcpServers['windows-computer-use'].type, 'stdio');
  assert.equal(wbJson.mcpServers['windows-computer-use'].env.WCU_HARNESS_ID, 'workbuddy');

  // AutoClaw (`mcp.servers` inherited from OpenClaw)
  const acRes = await installHarness('autoclaw', { env: testEnv, nodeExe: fakeNode, serverScript: fakeServer });
  assert.equal(acRes.mode, 'snippet_only');
  assert.equal(acRes.written, false);
  const acJson = JSON.parse(acRes.snippet);
  assert.equal(acJson.mcp.servers['windows-computer-use'].env.WCU_HARNESS_ID, 'autoclaw');
  assert.equal(acJson.mcpServers, undefined);

  // TRAE, ZCode, Kimi Code, LobsterAI (standard `mcpServers`, snippet_only)
  for (const id of ['trae', 'zcode', 'kimi-code', 'lobsterai']) {
    const res = await installHarness(id, { env: testEnv, nodeExe: fakeNode, serverScript: fakeServer });
    assert.equal(res.mode, 'snippet_only', `${id} must be snippet_only`);
    assert.equal(res.written, false, `${id} must not write files`);
    const parsed = JSON.parse(res.snippet);
    assert.equal(parsed.mcpServers['windows-computer-use'].env.WCU_HARNESS_ID, id);
    assert.equal(parsed.mcpServers['windows-computer-use'].args[0].includes('程序 目录'), true);
    if (id === 'zcode') {
      assert.ok(res.targetPath.endsWith(path.join('.zcode', 'cli', 'config.json')));
      assert.match(res.reason, /import.*mcpServers.*mcp\.servers/);
    }
  }
}

// ============================================================================
// 3. Safe JSON writer: BOM/CRLF preservation, dry-run, foreign conflict,
//    duplicate keys, comments, symlink/hardlink refusal, private backups, uninstall
// ============================================================================
{
  const cursorConfig = path.join(home, '.cursor', 'mcp.json');
  mkdirSync(path.dirname(cursorConfig), { recursive: true });
  const initialJson = '{\r\n    "mcpServers": {\r\n        "existing-tool": {\r\n            "command": "other.exe",\r\n            "env": {\r\n                "SECRET_API_KEY": "sk-supersecretvalue1234567890"\r\n            }\r\n        }\r\n    }\r\n}\r\n';
  const initialBuf = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(initialJson, 'utf8')]);
  writeFileSync(cursorConfig, initialBuf);

  // Dry-run: ZERO disk writes & NEVER leaks unrelated secrets
  const dry = await installHarness('cursor', { env: testEnv, dryRun: true, toolMode: 'lite', checkAcl: false });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.written, false);
  assert.deepEqual(dry.changedKeys, ['mcpServers.windows-computer-use']);
  assert.equal(JSON.stringify(dry).includes('sk-supersecretvalue'), false, 'dry-run output must never leak unrelated secrets');
  assert.equal(Buffer.compare(readFileSync(cursorConfig), initialBuf), 0, 'dry-run must not touch disk');
  assert.equal(existsSync(installerManifestPath(testEnv)), false, 'dry-run must not create manifest');

  // Real install: preserves BOM + CRLF + 4-space indent + existing-tool, creates private backup outside .cursor
  const inst = await installHarness('cursor', { env: testEnv, toolMode: 'lite', checkAcl: false });
  assert.equal(inst.written, true);
  assert.equal(inst.preservedStyle.bom, true);
  assert.equal(inst.preservedStyle.eol, 'CRLF');
  assert.ok(inst.backupPath && inst.backupPath.startsWith(installerBackupDir('cursor', testEnv)));
  assert.equal(readdirSync(path.dirname(cursorConfig)).length, 1, 'Backups must NEVER be placed beside config dir');

  const writtenBuf = readFileSync(cursorConfig);
  assert.equal(writtenBuf[0] === 0xEF && writtenBuf[1] === 0xBB && writtenBuf[2] === 0xBF, true, 'BOM must be preserved');
  const writtenText = writtenBuf.subarray(3).toString('utf8');
  assert.equal(writtenText.includes('\r\n'), true, 'CRLF must be preserved');
  const parsed = parseStrictJsonNoDuplicates(writtenText);
  assert.equal(parsed.mcpServers['existing-tool'].command, 'other.exe');
  assert.equal(parsed.mcpServers['windows-computer-use'].env.WCU_HARNESS_ID, 'cursor');
  assert.equal(parsed.mcpServers['windows-computer-use'].env.WCU_TOOL_MODE, 'lite');
  assert.equal(parsed.mcpServers['windows-computer-use'].autoApprove, undefined, 'Must never write autoApprove');

  // Re-installing owned entry is idempotent and enforces backup retention cap (<= 5)
  for (let i = 0; i < 6; i++) {
    await installHarness('cursor', { env: testEnv, toolMode: i % 2 === 0 ? 'full' : 'lite', checkAcl: false });
  }
  const backupFiles = readdirSync(installerBackupDir('cursor', testEnv)).filter(f => f.endsWith('.bak'));
  assert.equal(backupFiles.length <= 5, true, `Expected <= 5 backups retained, got ${backupFiles.length}`);

  // Detect reports found + trackedByInstaller
  const detected = detectHarnesses({ env: testEnv }).find(h => h.id === 'cursor');
  assert.equal(detected.detected, true);
  assert.equal(detected.trackedByInstaller, true);

  // User modifies entry -> BOTH re-install AND uninstall MUST refuse without --force!
  const tampered = parseStrictJsonNoDuplicates(readFileSync(cursorConfig).subarray(3).toString('utf8'));
  tampered.mcpServers['windows-computer-use'].env.CUSTOM_FLAG = '1';
  writeFileSync(cursorConfig, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(JSON.stringify(tampered, null, 4).replace(/\n/g, '\r\n') + '\r\n', 'utf8')]));
  await assert.rejects(() => installHarness('cursor', { env: testEnv, checkAcl: false }), /ENTRY_MODIFIED_BY_USER/);
  const stillHasCustom = parseStrictJsonNoDuplicates(readFileSync(cursorConfig).subarray(3).toString('utf8'));
  assert.equal(stillHasCustom.mcpServers['windows-computer-use'].env.CUSTOM_FLAG, '1', 'Refused re-install must preserve user custom env');
  await assert.rejects(() => uninstallHarness('cursor', { env: testEnv, checkAcl: false }), /ENTRY_MODIFIED_BY_USER/);

  // Uninstall with --force removes ONLY our entry and preserves existing-tool + BOM + CRLF
  const uninst = await uninstallHarness('cursor', { env: testEnv, force: true, checkAcl: false });
  assert.equal(uninst.removed, true);
  const afterBuf = readFileSync(cursorConfig);
  assert.equal(afterBuf[0] === 0xEF && afterBuf[1] === 0xBB && afterBuf[2] === 0xBF, true);
  const afterObj = parseStrictJsonNoDuplicates(afterBuf.subarray(3).toString('utf8'));
  assert.equal(afterObj.mcpServers['windows-computer-use'], undefined);
  assert.equal(afterObj.mcpServers['existing-tool'].command, 'other.exe');

  // Unmanaged harness uninstall refuses cleanly
  await assert.rejects(() => uninstallHarness('windsurf', { env: testEnv, checkAcl: false }), /NOT_MANAGED_BY_INSTALLER/);
}

// Foreign same-name entry, duplicate keys, comments, symlink, hardlink protections
{
  const foreignPath = path.join(scratch, 'foreign.json');
  writeFileSync(foreignPath, JSON.stringify({ mcpServers: { 'windows-computer-use': { command: 'C:\\other\\server.exe', args: [] } } }, null, 2));
  await assert.rejects(() => installHarness('claude-code', { env: testEnv, configPath: foreignPath, checkAcl: false }), /FOREIGN_ENTRY_CONFLICT/);

  const dupPath = path.join(scratch, 'dup.json');
  writeFileSync(dupPath, '{"mcpServers": {"a": 1, "a": 2}}');
  await assert.rejects(() => installHarness('claude-code', { env: testEnv, configPath: dupPath, checkAcl: false }), /JSON_DUPLICATE_KEY/);

  // Unregistered pre-existing entry pointing to server.mjs MUST STILL refuse overwrite (FOREIGN_ENTRY_CONFLICT)
  const untrackedPath = path.join(scratch, 'untracked-same-server.json');
  writeFileSync(untrackedPath, JSON.stringify({
    mcpServers: {
      'windows-computer-use': {
        command: process.execPath,
        args: [path.join(ROOT, 'mcp', 'server.mjs')],
        env: { USER_NOTE: 'keep-me' },
      },
    },
  }, null, 2));
  await assert.rejects(() => installHarness('claude-code', { env: testEnv, configPath: untrackedPath, checkAcl: false }), /FOREIGN_ENTRY_CONFLICT/);

  // R1 P1-5 + R2 P2-3: Non-lossless large integer (> MAX_SAFE_INTEGER), subnormal float (1.2e-323), & invalid UTF-8 fall back to snippet_only untouched!
  const bigIntPath = path.join(scratch, 'bigint-cursor.json');
  const bigIntRaw = '{\n  "unrelatedId": 9007199254740993,\n  "mcpServers": {}\n}\n';
  writeFileSync(bigIntPath, bigIntRaw, 'utf8');
  const bigIntRes = await installHarness('cursor', { env: testEnv, configPath: bigIntPath, checkAcl: false });
  assert.equal(bigIntRes.mode, 'snippet_only');
  assert.equal(bigIntRes.written, false);
  assert.equal(readFileSync(bigIntPath, 'utf8'), bigIntRaw, 'Large-integer JSON must remain byte-for-byte untouched');

  const subnormalPath = path.join(scratch, 'subnormal-cursor.json');
  const subnormalRaw = '{\n  "tiny": 1.2e-323,\n  "mcpServers": {}\n}\n';
  writeFileSync(subnormalPath, subnormalRaw, 'utf8');
  const subnormalRes = await installHarness('cursor', { env: testEnv, configPath: subnormalPath, checkAcl: false });
  assert.equal(subnormalRes.mode, 'snippet_only');
  assert.equal(subnormalRes.written, false);
  assert.equal(readFileSync(subnormalPath, 'utf8'), subnormalRaw, 'Subnormal float JSON must remain byte-for-byte untouched');

  const badUtf8Path = path.join(scratch, 'bad-utf8.json');
  const badUtf8Bytes = Buffer.from([0x7B, 0xFF, 0xFE, 0x7D]);
  writeFileSync(badUtf8Path, badUtf8Bytes);
  const badUtf8Res = await installHarness('cursor', { env: testEnv, configPath: badUtf8Path, checkAcl: false });
  assert.equal(badUtf8Res.mode, 'snippet_only');
  assert.equal(badUtf8Res.written, false);
  assert.equal(Buffer.compare(readFileSync(badUtf8Path), badUtf8Bytes), 0, 'Invalid UTF-8 file must remain untouched');

  // Comments inside safeAutoWrite JSON target fall back cleanly to snippet_only without modifying file
  const commentPath = path.join(scratch, 'cursor-comments.json');
  const commentSrc = '{\n  // user comment\n  "mcpServers": {}\n}\n';
  writeFileSync(commentPath, commentSrc);
  const commentRes = await installHarness('cursor', { env: testEnv, configPath: commentPath, checkAcl: false });
  assert.equal(commentRes.mode, 'snippet_only');
  assert.equal(commentRes.written, false);
  assert.equal(readFileSync(commentPath, 'utf8'), commentSrc);

  // Symlinked directory refusal
  const realCfgDir = path.join(scratch, 'real-cfg');
  mkdirSync(realCfgDir, { recursive: true });
  const juncCfgDir = path.join(scratch, 'junc-cfg');
  symlinkSync(realCfgDir, juncCfgDir, 'junction');
  await assert.rejects(() => installHarness('claude-code', { env: testEnv, configPath: path.join(juncCfgDir, 'mcp.json'), checkAcl: false }), /INVALID_WCU_DATA_DIR/);

  // Multi-hardlink refusal
  const hlA = path.join(scratch, 'hl-a.json');
  const hlB = path.join(scratch, 'hl-b.json');
  writeFileSync(hlA, '{"mcpServers": {}}\n');
  linkSync(hlA, hlB);
  await assert.rejects(() => installHarness('claude-code', { env: testEnv, configPath: hlA, checkAcl: false }), /UNSAFE_TARGET_HARDLINK/);

  // Ephemeral _npx / pnpm-dlx / bunx cache guard:
  //   - safe_auto_write refuses by default (EPHEMERAL_SERVER_PATH) unless --allow-ephemeral is explicitly set;
  //   - snippet_only emits ephemeralPathWarning so users install globally first for smooth in-place upgrades.
  const npxServer = path.join(scratch, 'npm-cache', '_npx', 'deadbeef1234', 'node_modules', 'dsh-computer-use-win', 'mcp', 'server.mjs');
  const dlxServer = path.join(scratch, 'pnpm', 'dlx', 'abc123', 'mcp', 'server.mjs');
  assert.equal(detectEphemeralServerPath(npxServer)?.kind, 'npx_cache');
  assert.equal(detectEphemeralServerPath(dlxServer)?.kind, 'pnpm_dlx');
  assert.equal(detectEphemeralServerPath(path.join(scratch, 'global', 'node_modules', 'dsh-computer-use-win', 'mcp', 'server.mjs')), null);
  const ephCfg = path.join(scratch, 'eph-cursor.json');
  writeFileSync(ephCfg, '{"mcpServers": {}}\n');
  await assert.rejects(
    () => installHarness('cursor', { env: testEnv, configPath: ephCfg, serverScript: npxServer, checkAcl: false }),
    /EPHEMERAL_SERVER_PATH/,
  );
  const ephSnippet = await installHarness('workbuddy', { env: testEnv, serverScript: npxServer });
  assert.equal(ephSnippet.mode, 'snippet_only');
  assert.match(String(ephSnippet.ephemeralPathWarning || ''), /npm install -g dsh-computer-use-win/);
  const ephAllowed = await installHarness('cursor', { env: testEnv, configPath: ephCfg, serverScript: npxServer, allowEphemeral: true, checkAcl: false });
  assert.equal(ephAllowed.written, true);

  // Windows npm .cmd shim unwrap (CVE-2024-27980 EINVAL fix): unwraps npm node shim directly to node.exe,
  // refuses arbitrary non-npm batch scripts without executing cmd.exe!
  if (process.platform === 'win32') {
    const shimDir = path.join(scratch, 'npm-shim');
    const jsEntry = path.join(shimDir, 'node_modules', 'demo-cli', 'bin', 'cli.js');
    mkdirSync(path.dirname(jsEntry), { recursive: true });
    writeFileSync(jsEntry, 'process.exit(0);\n', 'utf8');
    const npmCmd = path.join(shimDir, 'demo.cmd');
    writeFileSync(npmCmd, '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\demo-cli\\bin\\cli.js" %*\r\n', 'utf8');
    const unwrapped = resolveSafeCliInvocation(npmCmd, ['mcp', 'add', 'demo']);
    assert.equal(unwrapped.command, process.execPath);
    assert.deepEqual(unwrapped.args, [jsEntry, 'mcp', 'add', 'demo']);

    const badBat = path.join(shimDir, 'raw.bat');
    writeFileSync(badBat, '@echo off\r\necho unsafe\r\n', 'utf8');
    assert.throws(() => resolveSafeCliInvocation(badBat, ['arg']), /UNSUPPORTED_CLI_SHIM/);
    // Even if a sibling .ps1 exists alongside an unknown .bat/.cmd, NEVER fall back to PowerShell -ExecutionPolicy Bypass!
    writeFileSync(path.join(shimDir, 'raw.ps1'), '', 'utf8');
    writeFileSync(path.join(shimDir, 'raw.cmd'), '@echo off\r\n', 'utf8');
    assert.throws(() => resolveSafeCliInvocation(badBat, ['arg']), /UNSUPPORTED_CLI_SHIM/);
    assert.throws(() => resolveSafeCliInvocation(path.join(shimDir, 'raw.cmd'), ['arg']), /UNSUPPORTED_CLI_SHIM/);
  }
}

// ============================================================================
// 4A. Standalone update check (SemVer 2.0 + official -> China mirror failover, zero live network)
// ============================================================================
{
  const { compareSemver, checkStandaloneNpmUpdate } = await import('../mcp/npm-update.mjs');
  assert.equal(compareSemver('0.7.1', '0.7.0') > 0, true);
  assert.equal(compareSemver('0.7.0', '0.7.0-rc.1') > 0, true);
  assert.equal(compareSemver('0.7.0-rc.2', '0.7.0-rc.1') > 0, true);
  assert.equal(compareSemver('0.7.0', '0.7.0'), 0);
  assert.equal(compareSemver('1.2.3+win.7', '1.2.3'), 0);
  assert.ok(compareSemver('1.2.3', '0.7.0+win.1') > 0);
  assert.ok(compareSemver('1.2.3-9007199254740993', '1.2.3-9007199254740992') > 0);
  for (const bad of ['01.2.3', '1.2.3-01', '1.2.3-a..b']) assert.equal(compareSemver(bad, '1.0.0'), null);
  assert.equal(compareSemver('0.6.11', '0.7.0') < 0, true);

  // Failover from unreachable official registry -> mirror succeeds with mirror-specific upgradeCommand!
  const calls = [];
  const fakeFetch = async url => {
    calls.push(url);
    if (url.startsWith('https://registry.npmjs.org')) throw new Error('ETIMEDOUT');
    return {
      ok: true,
      status: 200,
      json: async () => ({ name: 'dsh-computer-use-win', version: '0.7.1' }),
    };
  };
  const upd = await checkStandaloneNpmUpdate({ currentVersion: '0.7.0', fetchImpl: fakeFetch });
  assert.equal(calls.length, 2);
  assert.equal(upd.updateAvailable, true);
  assert.equal(upd.latestVersion, '0.7.1');
  assert.match(upd.registry, /mirrors\.cloud\.tencent\.com/);
  assert.match(upd.upgradeCommand, /--registry=https:\/\/mirrors\.cloud\.tencent\.com\/npm/);

  // Official registry up-to-date case omits --registry
  const sameRes = await checkStandaloneNpmUpdate({
    currentVersion: '0.7.0',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ name: 'dsh-computer-use-win', version: '0.7.0' }) }),
  });
  assert.equal(sameRes.updateAvailable, false);
  assert.equal(sameRes.upgradeCommand, 'npm install -g dsh-computer-use-win@latest');
  await assert.rejects(() => checkStandaloneNpmUpdate({ currentVersion: 'invalid', fetchImpl: fakeFetch }), { updateCode: 'NPM_CHECK_FAILED' });
}

// ============================================================================
// 4. Redacted Doctor (never leaks secrets or raw config contents)
// ============================================================================
{
  const doc = await runInstallerDoctor({ env: testEnv });
  assert.equal(doc.ok, true);
  assert.equal(doc.kitVersion, '0.7.0');
  assert.equal(doc.runtimeVersion, '0.7.0');
  assert.equal(doc.runtimeApiVersion, 1);
  assert.equal(doc.harnesses.length, 22);
  assert.equal(JSON.stringify(doc).includes('sk-supersecretvalue'), false);
}

// ============================================================================
// 4B. R1 P1-6: Cross-process concurrent install serialization + corrupt manifest fail-closed
// ============================================================================
{
  const raceHome = path.join(scratch, 'race-home');
  const raceLocal = path.join(raceHome, 'AppData', 'Local');
  const raceAppData = path.join(raceHome, 'AppData', 'Roaming');
  mkdirSync(raceLocal, { recursive: true });
  mkdirSync(raceAppData, { recursive: true });
  const raceEnv = { ...process.env, USERPROFILE: raceHome, HOME: raceHome, APPDATA: raceAppData, LOCALAPPDATA: raceLocal };
  const raceCfg = path.join(raceHome, '.cursor', 'mcp.json');
  mkdirSync(path.dirname(raceCfg), { recursive: true });
  writeFileSync(raceCfg, '{\n  "mcpServers": {}\n}\n', 'utf8');

  const spawnInstall = serverName => new Promise(resolve => {
    const child = spawn(process.execPath, [
      path.join(ROOT, 'packages', 'harness-kit', 'bin', 'wcu-install.mjs'),
      'install', 'cursor', '--server-name', serverName, '--json',
    ], {
      cwd: ROOT,
      env: raceEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('exit', code => resolve({ code, out, err }));
  });

  const [a, b] = await Promise.all([spawnInstall('wcu-race-a'), spawnInstall('wcu-race-b')]);
  assert.equal(a.code, 0, `Concurrent install A failed: ${a.err}`);
  assert.equal(b.code, 0, `Concurrent install B failed: ${b.err}`);
  const merged = JSON.parse(readFileSync(raceCfg, 'utf8'));
  assert.ok(merged.mcpServers['wcu-race-a'], 'wcu-race-a must survive concurrent install');
  assert.ok(merged.mcpServers['wcu-race-b'], 'wcu-race-b must survive concurrent install');
  const manifest = JSON.parse(readFileSync(installerManifestPath(raceEnv), 'utf8'));
  assert.equal(Object.keys(manifest.entries).length, 2, 'Installer manifest must track both concurrent installs');

  // R2 P1-2: Live installer kernel lock MUST NOT be stolen, and SIGKILL immediately releases it!
  const instHolderScript = `
    import { withLock } from ${JSON.stringify(new URL('../mcp/experience.mjs', import.meta.url).href)};
    const target = ${JSON.stringify(installerManifestPath(raceEnv))};
    await withLock(target, async () => {
      process.stdout.write('INST_LOCKED\\n');
      await new Promise(r => setTimeout(r, 60000));
    });
  `;
  const instHolder = spawn(process.execPath, ['--input-type=module', '-e', instHolderScript], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('inst holder lock timeout')), 5000);
    instHolder.stdout.on('data', d => { if (String(d).includes('INST_LOCKED')) { clearTimeout(t); resolve(); } });
    instHolder.on('exit', c => { clearTimeout(t); reject(new Error(`inst holder exited early: ${c}`)); });
  });
  try {
    await assert.rejects(
      () => installHarness('cursor', { env: raceEnv, serverName: 'wcu-race-c', checkAcl: false, lockWaitMs: 350 }),
      /INSTALLER_LOCK_TIMEOUT/,
      'Live installer kernel lock MUST NOT be stolen',
    );
  } finally {
    instHolder.kill('SIGKILL');
    await new Promise(r => instHolder.once('exit', r));
  }
  const afterInstCrash = await installHarness('cursor', { env: raceEnv, serverName: 'wcu-race-c', checkAcl: false, lockWaitMs: 3000 });
  assert.equal(afterInstCrash.written, true, 'Installer lock must recover immediately after holder SIGKILL');

  // Corrupt installer-manifest.json MUST fail closed (never overwrite as empty!)
  writeFileSync(installerManifestPath(raceEnv), '{"entries":', 'utf8');
  await assert.rejects(() => installHarness('cursor', { env: raceEnv, serverName: 'wcu-race-d' }), /INSTALLER_MANIFEST_CORRUPT/);
}

// ============================================================================
// 5. Real dual-package offline global npm prefix verification:
//    - Main .tgz exposes ONLY 2 bins (wcu-mcp, wcu-settings), ZERO wcu-install / install-harness / 22-harness writers
//    - Kit .tgz exposes ONLY 1 bin (wcu-install), exact SHA-256 matches HARNESS_KIT_MANIFEST
//    - Missing runtime / different prefix / project-local / DSH profile / API mismatch fail closed with fix commands
//    - Same global prefix installs cleanly, migrates pre-split installer-manifest.json, allows higher compatible runtime,
//      and uninstalling kit leaves wcu-mcp + wcu-settings + existing MCP config working!
// ============================================================================
{
  const packDir = path.join(scratch, 'pack-out');
  mkdirSync(packDir, { recursive: true });

  const npmCli = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const runNpm = (args, cwd = scratch, extraEnv = {}) => spawnSync(process.execPath, [npmCli, ...args], {
    cwd,
    env: { ...testEnv, ...extraEnv },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 90000,
  });

  // 5a. Pack real main tarball and verify file list + 2 bins only
  const packRes = runNpm(['pack', '--pack-destination', packDir, '--ignore-scripts', '--json'], ROOT);
  assert.equal(packRes.status, 0, `main npm pack failed: ${packRes.stderr}`);
  const packInfo = JSON.parse(packRes.stdout);
  const mainEntry = Array.isArray(packInfo) ? packInfo[0] : packInfo;
  const mainTgz = path.join(packDir, mainEntry.filename);
  assert.equal(existsSync(mainTgz), true);
  const mainFiles = (mainEntry.files || []).map(f => f.path);
  assert.equal(mainFiles.some(p => /install-harness\.mjs|packages\/harness-kit/i.test(p)), false, 'Main tarball must not contain installer or kit');
  assert.equal(mainFiles.includes('mcp/harness-runtime.mjs'), true, 'Main tarball must export mcp/harness-runtime.mjs');
  assert.equal(mainFiles.includes('mcp/harness-kit-manifest.mjs'), true, 'Main tarball must include pinned manifest');

  // 5b. Build deterministic kit tarball and verify exact SHA-256 & bytes match manifest
  const kitBuild = await buildHarnessKit({ check: true, writeTarball: true });
  const kitTgz = kitBuild.tarballPath;
  assert.equal(existsSync(kitTgz), true);
  assert.equal(kitBuild.sha256, HARNESS_KIT_MANIFEST.sha256);
  assert.equal(kitBuild.bytes, HARNESS_KIT_MANIFEST.bytes);

  const runPrefixBin = (prefixDir, binName, args, extraEnv = {}) => {
    const exe = path.join(prefixDir, process.platform === 'win32' ? `${binName}.cmd` : path.join('bin', binName));
    assert.equal(existsSync(exe), true, `Missing global bin shim: ${exe}`);
    const cmd = process.platform === 'win32' ? 'cmd.exe' : exe;
    const cmdArgs = process.platform === 'win32' ? ['/d', '/s', '/c', exe, ...args] : args;
    return spawnSync(cmd, cmdArgs, { cwd: scratch, env: { ...testEnv, ...extraEnv }, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  };

  // 5c. Main-only global prefix: strictly 2 bins (wcu-mcp, wcu-settings), NO wcu-install!
  const mainOnlyPrefix = path.join(scratch, 'prefix-main-only');
  mkdirSync(mainOnlyPrefix, { recursive: true });
  const instMainOnly = runNpm(['install', '-g', '--prefix', mainOnlyPrefix, '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--omit=peer', mainTgz]);
  assert.equal(instMainOnly.status, 0, `main-only global install failed: ${instMainOnly.stderr}`);
  assert.equal(existsSync(path.join(mainOnlyPrefix, process.platform === 'win32' ? 'wcu-install.cmd' : 'bin/wcu-install')), false, 'Main package must NOT install wcu-install');
  const mainMcpOut = runPrefixBin(mainOnlyPrefix, 'wcu-mcp', ['--self-test']);
  assert.equal(mainMcpOut.status, 0, `wcu-mcp --self-test failed: ${mainMcpOut.stderr}`);
  assert.equal(JSON.parse(mainMcpOut.stdout).ok, true);
  const mainSetOut = runPrefixBin(mainOnlyPrefix, 'wcu-settings', ['doctor', '--json']);
  assert.equal(mainSetOut.status, 0, `wcu-settings doctor failed: ${mainSetOut.stderr}`);
  assert.equal(JSON.parse(mainSetOut.stdout).ok, true);

  // 5d. Kit-only global prefix (separate from mainOnlyPrefix, even with NODE_PATH pointing to mainOnlyPrefix!):
  //     list succeeds; doctor returns ok:false with concrete fixCommand; install fails with RUNTIME_NOT_FOUND!
  const kitOnlyPrefix = path.join(scratch, 'prefix-kit-only');
  mkdirSync(kitOnlyPrefix, { recursive: true });
  const instKitOnly = runNpm(['install', '-g', '--prefix', kitOnlyPrefix, '--offline', '--ignore-scripts', '--no-audit', '--no-fund', kitTgz]);
  assert.equal(instKitOnly.status, 0, `kit-only global install failed: ${instKitOnly.stderr}`);
  const crossPrefixEnv = { NODE_PATH: path.join(mainOnlyPrefix, 'node_modules') };
  const kitOnlyList = runPrefixBin(kitOnlyPrefix, 'wcu-install', ['list', '--json'], crossPrefixEnv);
  assert.equal(kitOnlyList.status, 0, `kit-only list must work without runtime: ${kitOnlyList.stderr}`);
  assert.equal(JSON.parse(kitOnlyList.stdout).length, 22);
  const kitOnlyDoc = runPrefixBin(kitOnlyPrefix, 'wcu-install', ['doctor', '--json'], crossPrefixEnv);
  assert.equal(kitOnlyDoc.status, 1, 'kit-only doctor must exit non-zero when sibling runtime is missing');
  const kitOnlyDocJson = JSON.parse(kitOnlyDoc.stdout);
  assert.equal(kitOnlyDocJson.ok, false);
  assert.equal(kitOnlyDocJson.runtimeVersion, null);
  assert.equal(kitOnlyDocJson.kitVersion, '0.7.0');
  const rtCheck = kitOnlyDocJson.checks.find(c => c.id === 'runtime_package');
  assert.equal(rtCheck?.code, 'RUNTIME_NOT_FOUND');
  assert.match(String(rtCheck?.fixCommand || ''), /npm install -g dsh-computer-use-win/);
  const kitOnlyInst = runPrefixBin(kitOnlyPrefix, 'wcu-install', ['install', 'cursor', '--dry-run'], crossPrefixEnv);
  assert.notEqual(kitOnlyInst.status, 0);
  assert.match(kitOnlyInst.stderr, /RUNTIME_NOT_FOUND/);

  // 5e. Project-local & DSH-profile refusal + API mismatch refusal
  const projectDir = path.join(scratch, 'project-local');
  const projKit = path.join(projectDir, 'node_modules', 'dsh-computer-use-win-harnesses');
  const projRt = path.join(projectDir, 'node_modules', 'dsh-computer-use-win');
  mkdirSync(projKit, { recursive: true });
  mkdirSync(projRt, { recursive: true });
  writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'some-project', private: true }));
  writeFileSync(path.join(projKit, 'package.json'), JSON.stringify({ name: 'dsh-computer-use-win-harnesses', version: '0.7.0' }));
  await assert.rejects(() => resolveRuntime({ kitRoot: projKit, useCache: false }), /RUNTIME_PROJECT_LOCAL_FORBIDDEN/);

  writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'dsh-profile', private: true, dsh: { profile: { bundles: ['dsh-computer-use-win'] } } }));
  await assert.rejects(() => resolveRuntime({ kitRoot: projKit, useCache: false }), /RUNTIME_DSH_PROFILE_FORBIDDEN/);

  const badApiPrefix = path.join(scratch, 'prefix-bad-api');
  const badApiKit = path.join(badApiPrefix, 'node_modules', 'dsh-computer-use-win-harnesses');
  const badApiRt = path.join(badApiPrefix, 'node_modules', 'dsh-computer-use-win');
  mkdirSync(path.join(badApiRt, 'mcp'), { recursive: true });
  mkdirSync(badApiKit, { recursive: true });
  writeFileSync(path.join(badApiKit, 'package.json'), JSON.stringify({ name: 'dsh-computer-use-win-harnesses', version: '0.7.0' }));
  writeFileSync(path.join(badApiRt, 'package.json'), JSON.stringify({ name: 'dsh-computer-use-win', version: '0.7.0' }));
  writeFileSync(path.join(badApiRt, 'mcp', 'harness-runtime.mjs'), 'export const RUNTIME_API_VERSION = 99;\n');
  writeFileSync(path.join(badApiRt, 'mcp', 'server.mjs'), '// stub\n');
  await assert.rejects(() => resolveRuntime({ kitRoot: badApiKit, useCache: false }), /RUNTIME_API_MISMATCH/);

  // 5f. Dual-package install into SAME clean global npm prefix:
  //     all 3 CLIs work, old pre-split manifest migrates cleanly, higher compatible runtime works,
  //     and uninstalling kit keeps wcu-mcp + wcu-settings + configured MCP entry working!
  const dualPrefix = path.join(scratch, 'prefix-dual');
  mkdirSync(dualPrefix, { recursive: true });
  const instDual = runNpm(['install', '-g', '--prefix', dualPrefix, '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--omit=peer', mainTgz, kitTgz]);
  assert.equal(instDual.status, 0, `dual global install failed: ${instDual.stderr}`);

  const dualHome = path.join(scratch, 'dual-home');
  const dualApp = path.join(dualHome, 'AppData', 'Roaming');
  const dualLocal = path.join(dualHome, 'AppData', 'Local');
  mkdirSync(dualApp, { recursive: true });
  mkdirSync(dualLocal, { recursive: true });
  const dualEnv = { USERPROFILE: dualHome, HOME: dualHome, APPDATA: dualApp, LOCALAPPDATA: dualLocal };

  const dualDoc = runPrefixBin(dualPrefix, 'wcu-install', ['doctor', '--json'], dualEnv);
  assert.equal(dualDoc.status, 0, `dual wcu-install doctor failed: ${dualDoc.stderr}`);
  const dualDocJson = JSON.parse(dualDoc.stdout);
  assert.equal(dualDocJson.ok, true);
  assert.equal(dualDocJson.kitVersion, '0.7.0');
  assert.equal(dualDocJson.runtimeVersion, '0.7.0');
  assert.equal(dualDocJson.runtimeApiVersion, 1);

  // Human-readable dry-run MUST show both target file path and changed keys (Codex P2-2)
  const dualDryHuman = runPrefixBin(dualPrefix, 'wcu-install', ['install', 'cursor', '--dry-run'], dualEnv);
  assert.equal(dualDryHuman.status, 0, `dual dry-run failed: ${dualDryHuman.stderr}`);
  assert.match(dualDryHuman.stdout, /target: .*\.cursor[\\/]mcp\.json/i, 'Human dry-run must display target path');
  assert.match(dualDryHuman.stdout, /mcpServers\.windows-computer-use/, 'Human dry-run must display changed keys');

  // Install cursor via global kit bin -> verify server.mjs points into dualPrefix global main package!
  const dualInstCursor = runPrefixBin(dualPrefix, 'wcu-install', ['install', 'cursor', '--json'], dualEnv);
  assert.equal(dualInstCursor.status, 0, `dual wcu-install cursor failed: ${dualInstCursor.stderr}`);
  const dualCursorCfgPath = path.join(dualHome, '.cursor', 'mcp.json');
  const dualCursorCfg = JSON.parse(readFileSync(dualCursorCfgPath, 'utf8'));
  const configuredServer = dualCursorCfg.mcpServers['windows-computer-use'].args[0];
  assert.equal(
    configuredServer.toLowerCase(),
    path.join(realpathSync.native(dualPrefix), 'node_modules', 'dsh-computer-use-win', 'mcp', 'server.mjs').toLowerCase(),
    'Configured server entry must point to global main package in the same prefix',
  );

  // Legacy pre-split manifest migration: strip kitVersion/runtimeApiVersion from manifest entry -> uninstall still works!
  const dualManifestFile = installerManifestPath(dualEnv);
  const legacyManifest = JSON.parse(readFileSync(dualManifestFile, 'utf8'));
  for (const rec of Object.values(legacyManifest.entries)) {
    delete rec.kitVersion;
    delete rec.runtimeApiVersion;
    rec.packageVersion = '0.7.0';
  }
  writeFileSync(dualManifestFile, JSON.stringify(legacyManifest, null, 2) + '\n', 'utf8');
  const migrateUninst = runPrefixBin(dualPrefix, 'wcu-install', ['uninstall', 'cursor', '--json'], dualEnv);
  assert.equal(migrateUninst.status, 0, `Legacy manifest uninstall migration failed: ${migrateUninst.stderr}`);
  assert.equal(JSON.parse(migrateUninst.stdout).removed, true);

  // Re-install cursor, simulate upgrading runtime to compatible 0.7.1 -> kit works without downgrading!
  assert.equal(runPrefixBin(dualPrefix, 'wcu-install', ['install', 'cursor', '--json'], dualEnv).status, 0);
  const dualMainPkgPath = path.join(dualPrefix, 'node_modules', 'dsh-computer-use-win', 'package.json');
  const upgradedPkg = JSON.parse(readFileSync(dualMainPkgPath, 'utf8'));
  upgradedPkg.version = '0.7.1';
  writeFileSync(dualMainPkgPath, JSON.stringify(upgradedPkg, null, 2) + '\n', 'utf8');
  const afterUpgradeDoc = runPrefixBin(dualPrefix, 'wcu-install', ['doctor', '--json'], dualEnv);
  assert.equal(afterUpgradeDoc.status, 0, `Doctor after 0.7.1 runtime upgrade failed: ${afterUpgradeDoc.stderr}`);
  const afterUpgradeJson = JSON.parse(afterUpgradeDoc.stdout);
  assert.equal(afterUpgradeJson.runtimeVersion, '0.7.1');
  assert.equal(afterUpgradeJson.kitVersion, '0.7.0');

  // Uninstall optional kit -> wcu-install removed, configured server.mjs + wcu-mcp + wcu-settings still work!
  const uninstKit = runNpm(['uninstall', '-g', '--prefix', dualPrefix, 'dsh-computer-use-win-harnesses']);
  assert.equal(uninstKit.status, 0, `kit uninstall failed: ${uninstKit.stderr}`);
  assert.equal(existsSync(path.join(dualPrefix, process.platform === 'win32' ? 'wcu-install.cmd' : 'bin/wcu-install')), false, 'wcu-install shim must be removed after kit uninstall');
  assert.equal(existsSync(configuredServer), true, 'Configured global server.mjs must still exist after kit uninstall');
  const postMcp = runPrefixBin(dualPrefix, 'wcu-mcp', ['--self-test'], dualEnv);
  assert.equal(postMcp.status, 0, `wcu-mcp broken after kit uninstall: ${postMcp.stderr}`);
  assert.equal(JSON.parse(postMcp.stdout).ok, true);
  const postSettings = runPrefixBin(dualPrefix, 'wcu-settings', ['doctor', '--json'], dualEnv);
  assert.equal(postSettings.status, 0, `wcu-settings broken after kit uninstall: ${postSettings.stderr}`);
  assert.equal(JSON.parse(postSettings.stdout).ok, true);

  rmSync(mainTgz, { force: true });
}

// Antigravity-specific harness-kit enhancements (kept strictly outside main DSH plugin):
//   1. Recommended WCU_STANDALONE_LINGER_MS=30000 in Antigravity snippet;
//   2. Opt-in read-only `skill antigravity` template without auto-writing files.
{
  const agEnv = { ...process.env, USERPROFILE: path.join(scratch, 'ag-skill-home'), HOME: path.join(scratch, 'ag-skill-home') };
  const agSnippet = await installHarness('antigravity', { env: agEnv, serverScript: path.join(ROOT, 'mcp', 'server.mjs') });
  assert.equal(agSnippet.mode, 'snippet_only');
  assert.equal(agSnippet.written, false);
  const parsedAg = JSON.parse(agSnippet.snippet);
  assert.equal(parsedAg.mcpServers['windows-computer-use'].env.WCU_HARNESS_ID, 'antigravity');
  assert.equal(parsedAg.mcpServers['windows-computer-use'].env.WCU_STANDALONE_LINGER_MS, '30000');

  const agSkill = readHarnessSkillTemplate('antigravity', { env: agEnv });
  assert.equal(agSkill.harnessId, 'antigravity');
  assert.match(agSkill.targetPath, /\.gemini[/\\]config[/\\]skills[/\\]wincu-windows-control[/\\]SKILL\.md$/);
  assert.match(agSkill.content, /windows_computer_use_batch/);
  assert.match(agSkill.content, /wcu-install settings antigravity/);
  assert.equal(existsSync(agSkill.targetPath), false, 'Reading skill template must never auto-write to disk');
  assert.throws(() => readHarnessSkillTemplate('cursor', { env: agEnv }), /SKILL_TEMPLATE_UNAVAILABLE/);

  // Native Antigravity plugin management + integrated Web Settings toggle (strictly in harness-kit)
  const agHome = path.join(scratch, 'ag-plugin-home');
  const agLocal = path.join(agHome, 'AppData', 'Local');
  mkdirSync(agLocal, { recursive: true });
  const agPluginEnv = { ...process.env, USERPROFILE: agHome, HOME: agHome, LOCALAPPDATA: agLocal };
  const pluginDir = antigravityPluginDir(agPluginEnv);
  assert.equal(readAntigravityPluginState({ env: agPluginEnv }).installed, false);

  // Dry-run does zero disk writes
  const dryPlugin = await installAntigravityPlugin({ env: agPluginEnv, preferExternalBrowser: true, dryRun: true, checkAcl: false });
  assert.equal(dryPlugin.dryRun, true);
  assert.equal(dryPlugin.written, false);
  assert.equal(existsSync(pluginDir), false);

  // Install ON -> writes plugin.json, rules/AGENTS.md (external browser priority), SKILL.md, state file; never touches config.json
  const instOn = await installAntigravityPlugin({ env: agPluginEnv, preferExternalBrowser: true, checkAcl: false });
  assert.equal(instOn.written, true);
  assert.equal(instOn.preferExternalBrowser, true);
  assert.equal(existsSync(path.join(agHome, '.gemini', 'config', 'config.json')), false, 'Plugin install must NEVER touch Antigravity config.json');
  const rulesOn = readFileSync(path.join(pluginDir, 'rules', 'AGENTS.md'), 'utf8');
  assert.match(rulesOn, /External Browser Priority \(Active\)/);
  assert.equal(readAntigravityPluginState({ env: agPluginEnv }).preferExternalBrowser, true);

  // Toggle OFF -> switches rules/AGENTS.md cleanly back to standard mode
  const instOff = await installAntigravityPlugin({ env: agPluginEnv, preferExternalBrowser: false, checkAcl: false });
  assert.equal(instOff.written, true);
  assert.equal(instOff.preferExternalBrowser, false);
  const rulesOff = readFileSync(path.join(pluginDir, 'rules', 'AGENTS.md'), 'utf8');
  assert.match(rulesOff, /Standard Mode/);
  assert.equal(rulesOff.includes('External Browser Priority (Active)'), false);
  assert.equal(readAntigravityPluginState({ env: agPluginEnv }).preferExternalBrowser, false);

  // Foreign non-managed plugin refuses without --force
  const foreignHome = path.join(scratch, 'ag-foreign-home');
  const foreignLocal = path.join(foreignHome, 'AppData', 'Local');
  mkdirSync(foreignLocal, { recursive: true });
  const foreignEnv = { ...process.env, USERPROFILE: foreignHome, HOME: foreignHome, LOCALAPPDATA: foreignLocal };
  const foreignDir = antigravityPluginDir(foreignEnv);
  mkdirSync(foreignDir, { recursive: true });
  writeFileSync(path.join(foreignDir, 'plugin.json'), JSON.stringify({ name: 'wincu-antigravity', author: 'someone-else' }), 'utf8');
  await assert.rejects(() => installAntigravityPlugin({ env: foreignEnv, checkAcl: false }), /FOREIGN_PLUGIN_CONFLICT/);

  // P1-1a: Unmanaged existing rules/AGENTS.md with NO plugin.json MUST be refused in BOTH dryRun and real install!
  const orphanHome = path.join(scratch, 'ag-orphan-rules');
  const orphanLocal = path.join(orphanHome, 'AppData', 'Local');
  mkdirSync(orphanLocal, { recursive: true });
  const orphanEnv = { ...process.env, USERPROFILE: orphanHome, HOME: orphanHome, LOCALAPPDATA: orphanLocal };
  const orphanRules = path.join(antigravityPluginDir(orphanEnv), 'rules', 'AGENTS.md');
  mkdirSync(path.dirname(orphanRules), { recursive: true });
  writeFileSync(orphanRules, '# custom user rules\n', 'utf8');
  await assert.rejects(() => installAntigravityPlugin({ env: orphanEnv, dryRun: true, checkAcl: false }), /FOREIGN_PLUGIN_CONFLICT/);
  await assert.rejects(() => installAntigravityPlugin({ env: orphanEnv, checkAcl: false }), /FOREIGN_PLUGIN_CONFLICT/);
  assert.equal(readFileSync(orphanRules, 'utf8'), '# custom user rules\n', 'Custom rules must never be overwritten');

  // P1-1b: Foreign plugin.json MUST NOT be overridden by an old state file!
  const takeoverHome = path.join(scratch, 'ag-takeover-home');
  const takeoverLocal = path.join(takeoverHome, 'AppData', 'Local');
  mkdirSync(takeoverLocal, { recursive: true });
  const takeoverEnv = { ...process.env, USERPROFILE: takeoverHome, HOME: takeoverHome, LOCALAPPDATA: takeoverLocal };
  await installAntigravityPlugin({ env: takeoverEnv, preferExternalBrowser: true, checkAcl: false });
  writeFileSync(path.join(antigravityPluginDir(takeoverEnv), 'plugin.json'), JSON.stringify({ name: 'wincu-antigravity', author: 'third-party' }), 'utf8');
  await assert.rejects(() => installAntigravityPlugin({ env: takeoverEnv, preferExternalBrowser: false, checkAcl: false }), /FOREIGN_PLUGIN_CONFLICT/);

  // P1-1c: Hand-edited rules/AGENTS.md MUST be protected by fingerprint guard (PLUGIN_MODIFIED_BY_USER)!
  const editedHome = path.join(scratch, 'ag-edited-home');
  const editedLocal = path.join(editedHome, 'AppData', 'Local');
  mkdirSync(editedLocal, { recursive: true });
  const editedEnv = { ...process.env, USERPROFILE: editedHome, HOME: editedHome, LOCALAPPDATA: editedLocal };
  await installAntigravityPlugin({ env: editedEnv, preferExternalBrowser: true, checkAcl: false });
  const editedRules = path.join(antigravityPluginDir(editedEnv), 'rules', 'AGENTS.md');
  writeFileSync(editedRules, '# user customized rule\n', 'utf8');
  await assert.rejects(() => installAntigravityPlugin({ env: editedEnv, preferExternalBrowser: false, checkAcl: false }), /PLUGIN_MODIFIED_BY_USER/);
  assert.equal(readFileSync(editedRules, 'utf8'), '# user customized rule\n');

  // P1-2: Hardlinked skill file MUST fail in dry-run AND real install with ZERO partial writes to plugin.json / rules!
  const hlHome = path.join(scratch, 'ag-hardlink-home');
  const hlLocal = path.join(hlHome, 'AppData', 'Local');
  mkdirSync(hlLocal, { recursive: true });
  const hlEnv = { ...process.env, USERPROFILE: hlHome, HOME: hlHome, LOCALAPPDATA: hlLocal };
  const hlPluginDir = antigravityPluginDir(hlEnv);
  const hlExternal = path.join(scratch, 'ag-external-secret.txt');
  writeFileSync(hlExternal, 'DO_NOT_TOUCH', 'utf8');
  const hlSkillTarget = path.join(hlPluginDir, 'skills', 'wincu-windows-control', 'SKILL.md');
  mkdirSync(path.dirname(hlSkillTarget), { recursive: true });
  linkSync(hlExternal, hlSkillTarget);
  await assert.rejects(() => installAntigravityPlugin({ env: hlEnv, dryRun: true, checkAcl: false }), /UNSAFE_TARGET_HARDLINK/);
  await assert.rejects(() => installAntigravityPlugin({ env: hlEnv, checkAcl: false }), /UNSAFE_TARGET_HARDLINK/);
  assert.equal(existsSync(path.join(hlPluginDir, 'plugin.json')), false, 'Hardlink refusal must leave ZERO partial plugin.json');
  assert.equal(existsSync(path.join(hlPluginDir, 'rules', 'AGENTS.md')), false, 'Hardlink refusal must leave ZERO partial rules/AGENTS.md');
  assert.equal(readFileSync(hlExternal, 'utf8'), 'DO_NOT_TOUCH');

  // P1-2b: Inconsistent rules vs state MUST NOT be reported as healthy/installed
  const brokenHome = path.join(scratch, 'ag-broken-home');
  const brokenLocal = path.join(brokenHome, 'AppData', 'Local');
  mkdirSync(brokenLocal, { recursive: true });
  const brokenEnv = { ...process.env, USERPROFILE: brokenHome, HOME: brokenHome, LOCALAPPDATA: brokenLocal };
  await installAntigravityPlugin({ env: brokenEnv, preferExternalBrowser: false, checkAcl: false });
  writeFileSync(path.join(antigravityPluginDir(brokenEnv), 'rules', 'AGENTS.md'), '# External Browser Priority (Active)\n', 'utf8');
  const brokenState = readAntigravityPluginState({ env: brokenEnv });
  assert.equal(brokenState.installed, false);
  assert.equal(brokenState.consistent, false);
  assert.equal(brokenState.preferExternalBrowser, false);

  // End-to-end Settings Web UI integration + P2 independent hostVersion concurrency
  assert.equal(await createHarnessSettingsExtension({ harnessId: 'cursor', env: agPluginEnv, checkAcl: false }), null);
  const hostExt = await createHarnessSettingsExtension({ harnessId: 'antigravity', env: agPluginEnv, checkAcl: false });
  assert.ok(hostExt && typeof hostExt.items === 'function' && typeof hostExt.apply === 'function');
  assert.equal(hostExt.items()[0].value, false);
  const startHostVer = hostExt.version();
  assert.equal(startHostVer, 2);
  const runtime = await resolveRuntime();
  const srvAg = await runtime.api.startSettingsWebServer({
    env: agPluginEnv,
    harnessId: 'antigravity',
    idleSeconds: 30,
    checkAcl: false,
    hostPreferences: hostExt,
  });
  try {
    const http = await import('node:http');
    const reqJson = (method, reqPath, headers = {}, body) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: srvAg.port, method, path: reqPath, headers }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.on('error', reject);
      if (body !== undefined) req.write(JSON.stringify(body));
      req.end();
    });
    const pair = await reqJson('POST', '/api/pair', { Host: srvAg.host, Origin: srvAg.origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' }, { pairCode: srvAg.pairCode });
    const tok = pair.json.token;
    const authHdrs = { Host: srvAg.host, Origin: srvAg.origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', 'X-WCU-Token': tok };
    const savedOn = await reqJson('POST', '/api/settings', authHdrs, { expectedVersion: 0, expectedHostVersion: startHostVer, patch: {}, hostPatch: { antigravityPreferExternalBrowser: true } });
    assert.equal(savedOn.status, 200);
    assert.equal(savedOn.json.hostPreferences.items[0].value, true);
    assert.equal(savedOn.json.hostPreferences.version, startHostVer + 1);
    assert.equal(readAntigravityPluginState({ env: agPluginEnv }).preferExternalBrowser, true);
    assert.match(readFileSync(path.join(pluginDir, 'rules', 'AGENTS.md'), 'utf8'), /External Browser Priority \(Active\)/);

    // Stale expectedHostVersion MUST be rejected with 409!
    const staleToggle = await reqJson('POST', '/api/settings', authHdrs, { expectedVersion: 0, expectedHostVersion: startHostVer, patch: {}, hostPatch: { antigravityPreferExternalBrowser: false } });
    assert.equal(staleToggle.status, 409);
    assert.equal(staleToggle.json.code, 'HOST_PREFERENCE_VERSION_CONFLICT');
    assert.equal(readAntigravityPluginState({ env: agPluginEnv }).preferExternalBrowser, true);
  } finally {
    await srvAg.close();
  }
}

console.log('PASS v7-tierA-installer');
