// Batch 1 (Tier-A A1) regression suite:
// - Strict separation of launchMode, storageNamespace, and displayBrand
// - WCU_DSH_HOST=1 host precedence & one-shot display-only clientInfo binding
// - Fail-closed WCU_HARNESS_ID & WCU_DATA_DIR validation (Node + PowerShell parity)
// - Reparse-point & NTFS ACL protection on explicit/isolated data roots
// - Shared per-user Chrome/Edge extension root isolation (no HKCU overwrite across harnesses)
// - recipe-store & learned-index routing through validated pluginDataRoot
// - Template-only overlayStrings/helperStrings branding (DSH reference caching preserved)
// - Neutral agent:new-tab alias without colliding with b... browser IDs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CURATED_HARNESS_BRANDS,
  bindClientDisplayBrand,
  resolveStartupIdentity,
  sanitizeDisplayName,
  validateExplicitDataDir,
  validateHarnessId,
} from '../mcp/harness-brand.mjs';
import {
  assertPrivateDataRootAcl,
  pluginDataPath,
  pluginDataRoot,
  sharedExtensionDataPath,
  sharedExtensionDataRoot,
  standaloneDataPath,
  standaloneSettingsPath,
} from '../mcp/data-paths.mjs';
import { extensionPaths } from '../mcp/browser-extension-install.mjs';
import { resolveRecipeRoots } from '../mcp/recipe-store.mjs';
import { resolveRecipeRootsLocal } from '../mcp/learned-index.mjs';
import { OVERLAY_STRINGS, helperStrings, indicatorText, overlayStrings } from '../mcp/overlay-strings.mjs';
import { NEW_TAB, isBrowserElementId, normalizeNewTabElementId } from '../mcp/catalog.mjs';
import { makePrivateTemp } from './private-temp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PS = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';

function runPsDataRoot(envOverrides) {
  return execFileSync(PS, [
    '-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; . ./scripts/native-loader.ps1; Write-Output (Get-WcuDataRoot)",
  ], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ...envOverrides },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

// ============================================================================
// 1. Strict separation of launchMode / storageNamespace / displayBrand
// ============================================================================
{
  // DSH host takes absolute precedence over WCU_HARNESS_ID and clientInfo
  const dshId = resolveStartupIdentity({
    WCU_DSH_HOST: '1',
    WCU_HARNESS_ID: 'codex',
    WCU_HARNESS_NAME: 'Spoofed',
  });
  assert.equal(dshId.launchMode, 'dsh_host');
  assert.equal(dshId.storageNamespace, 'dsh');
  assert.equal(dshId.displayBrand.isDsh, true);
  assert.equal(dshId.displayBrand.shortName, 'DSH');
  assert.equal(bindClientDisplayBrand(dshId, 'Cursor'), dshId, 'DSH host brand must never be overridden by clientInfo');

  // Fresh standalone with no env defaults to neutral CUWin
  const neutral = resolveStartupIdentity({});
  assert.equal(neutral.launchMode, 'standalone');
  assert.equal(neutral.storageNamespace, 'wincu');
  assert.equal(neutral.displayBrand.id, 'wincu');
  assert.equal(neutral.displayBrand.isDsh, false);

  // clientInfo refines displayBrand ONCE only, NEVER alters storageNamespace, and refuses re-entrant rename
  const bound1 = bindClientDisplayBrand(neutral, 'KiloCode 7.8.40');
  assert.equal(bound1.storageNamespace, 'wincu', 'clientInfo must NEVER change storageNamespace');
  assert.equal(bound1.displayBrand.id, 'kilocode');
  assert.equal(bound1.displayBrand.shortName, 'Kilo');
  assert.equal(bound1.clientInfoBound, true);

  const bound2 = bindClientDisplayBrand(bound1, 'Cursor');
  assert.equal(bound2, bound1, 'clientInfo binding must be fixed once and refuse re-entrant rename');
  assert.equal(bound2.displayBrand.id, 'kilocode');

  // Domestic & developer harness clientInfo recognition (Hermes, WorkBuddy/CodeBuddy, TRAE, ZCode, Kimi Code, AutoClaw, LobsterAI, QwenWork, Doubao Work)
  for (const [rawName, expectedId] of [
    ['Hermes Agent 1.2', 'hermes'],
    ['WorkBuddy Desktop', 'workbuddy'],
    ['CodeBuddy IDE', 'workbuddy'],
    ['TRAE CN', 'trae'],
    ['ZCode CLI', 'zcode'],
    ['Kimi Code 0.9', 'kimi-code'],
    ['AutoClaw Desktop', 'autoclaw'],
    ['LobsterAI 1.0', 'lobsterai'],
    ['千问办公', 'qwen-work'],
    ['豆包工作', 'doubao-work'],
  ]) {
    const matched = bindClientDisplayBrand(resolveStartupIdentity({}), rawName);
    assert.equal(matched.displayBrand.id, expectedId, `Expected "${rawName}" to match brand "${expectedId}"`);
    assert.equal(matched.storageNamespace, 'wincu', 'clientInfo match must keep storageNamespace unchanged');
  }

  // Explicit WCU_HARNESS_ID locks brand against clientInfo override
  const explicit = resolveStartupIdentity({ WCU_HARNESS_ID: 'claude-code' });
  assert.equal(explicit.storageNamespace, 'claude-code');
  assert.equal(explicit.displayBrand.name, 'Claude Code');
  assert.equal(bindClientDisplayBrand(explicit, 'Cursor'), explicit);

  // Curated table has dsh + wincu + 22 installer harnesses + 2 GUI domestic brands (qwen-work, doubao-work)
  assert.equal(Object.keys(CURATED_HARNESS_BRANDS).length, 26);

  // Display name sanitizer strips bidi/control chars and rejects security impersonation
  assert.equal(sanitizeDisplayName('Windows Security'), '');
  assert.equal(sanitizeDisplayName('User Account Control'), '');
  assert.equal(sanitizeDisplayName('My\u202EAgent\x07'), 'MyAgent');
}

// ============================================================================
// 2. Fail-closed validation for WCU_HARNESS_ID & WCU_DATA_DIR (Node + PS parity)
// ============================================================================
{
  const badIds = [
    '../evil', 'a/b', 'a\\b', 'a:b', 'UPPER', '1digit', 'a.b', 'a_b',
    ' lead', 'trail ', 'con', 'nul', 'com1', 'lpt9', 'a'.repeat(33),
  ];
  for (const bad of badIds) {
    assert.throws(() => validateHarnessId(bad), /INVALID_HARNESS_ID/, `Node must reject harness id "${bad}"`);
    assert.throws(
      () => runPsDataRoot({ WCU_DSH_HOST: '', WCU_DATA_DIR: '', WCU_HARNESS_ID: bad }),
      /INVALID_HARNESS_ID/,
      `PowerShell must reject harness id "${bad}"`,
    );
  }

  const badDirs = [
    'relative\\path',
    'C:drive-relative',
    '\\\\server\\share\\wcu',
    '\\\\?\\C:\\wcu',
    '\\\\.\\C:\\wcu',
    'C:\\',
    'C:\\temp\\a:stream',
    'C:\\temp\\..\\evil',
    'C:\\temp\\con\\sub',
    'C:\\temp\\nul.txt',
    'C:\\temp\\trailing.',
    'C:\\temp\\trailing ',
    ' C:\\temp\\lead',
    'C:\\temp\\bad*char',
  ];
  for (const bad of badDirs) {
    assert.throws(() => validateExplicitDataDir(bad, { platform: 'win32' }), /INVALID_WCU_DATA_DIR/, `Node must reject data dir "${bad}"`);
    assert.throws(
      () => runPsDataRoot({ WCU_DSH_HOST: '', WCU_HARNESS_ID: '', WCU_DATA_DIR: bad }),
      /INVALID_WCU_DATA_DIR/,
      `PowerShell must reject data dir "${bad}"`,
    );
  }
}

// ============================================================================
// 3. Isolated data roots, reparse-point rejection, ACL check, and shared HKCU root
// ============================================================================
{
  const scratch = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'wcu-tiera-')));
  makePrivateTemp(scratch);
  const home = path.join(scratch, 'home');
  const local = path.join(home, 'AppData', 'Local');
  mkdirSync(local, { recursive: true });
  const baseEnv = {
    USERPROFILE: home,
    LOCALAPPDATA: local,
    DSH_HOME: '',
    WCU_DSH_HOST: '',
    WCU_HARNESS_ID: '',
    WCU_DATA_DIR: '',
  };

  // Explicit non-DSH harness isolates data root with byte-for-byte Node/PS parity
  const claudeEnv = { ...baseEnv, WCU_HARNESS_ID: 'claude-code' };
  const expectedClaude = path.join(local, 'win-computer-use', 'harnesses', 'claude-code');
  assert.equal(pluginDataPath(claudeEnv), expectedClaude);
  assert.equal(pluginDataRoot(claudeEnv), expectedClaude);
  assert.equal(runPsDataRoot(claudeEnv), expectedClaude, 'Node & PS must agree on isolated harness root');

  // Shared extension root stays on DSH/shared per-user root (NEVER splits HKCU Native Messaging Host!)
  const expectedShared = path.join(home, '.dsh', 'dsh-computer-use-win');
  assert.equal(sharedExtensionDataPath(claudeEnv), expectedShared);
  assert.equal(sharedExtensionDataRoot(claudeEnv), expectedShared);

  // Explicit WCU_DATA_DIR is final root (no appended subfolder) with Node/PS parity
  const customDir = path.join(scratch, 'custom-root');
  mkdirSync(customDir, { recursive: true });
  const customEnv = { ...baseEnv, WCU_DATA_DIR: customDir, WCU_HARNESS_ID: 'codex' };
  assert.equal(pluginDataRoot(customEnv), customDir);
  assert.equal(runPsDataRoot(customEnv), customDir, 'Node & PS must agree on explicit WCU_DATA_DIR');

  // recipe-store & learned-index both validate WCU_DATA_DIR via pluginDataRoot (no unvalidated bypass!)
  assert.equal(resolveRecipeRoots({ env: customEnv }).installedDir, path.join(customDir, 'recipes', 'installed'));
  assert.equal(resolveRecipeRootsLocal({ env: customEnv }).installedDir, path.join(customDir, 'recipes', 'installed'));
  assert.throws(() => resolveRecipeRoots({ env: { ...baseEnv, WCU_DATA_DIR: '\\\\evil\\share' } }), /INVALID_WCU_DATA_DIR/);
  assert.throws(() => resolveRecipeRootsLocal({ env: { ...baseEnv, WCU_DATA_DIR: 'C:\\bad:ads' } }), /INVALID_WCU_DATA_DIR/);

  // Standalone settings NEVER auto-read DSH settings
  assert.equal(standaloneDataPath({ ...baseEnv, WCU_DSH_HOST: '1' }), null);
  assert.equal(standaloneSettingsPath({ ...baseEnv, WCU_DSH_HOST: '1' }), null);
  assert.equal(
    standaloneSettingsPath(baseEnv),
    path.join(local, 'win-computer-use', 'harnesses', 'wincu', 'settings.json'),
  );
  assert.equal(
    standaloneSettingsPath(claudeEnv),
    path.join(expectedClaude, 'settings.json'),
  );

  // Reparse point (junction) on explicit WCU_DATA_DIR or isolated harness prefix MUST be rejected fail-closed!
  const realTarget = path.join(scratch, 'real-target');
  mkdirSync(realTarget, { recursive: true });
  const juncDir = path.join(scratch, 'junc-root');
  symlinkSync(realTarget, juncDir, 'junction');
  assert.throws(() => pluginDataPath({ ...baseEnv, WCU_DATA_DIR: juncDir }), /INVALID_WCU_DATA_DIR/);
  assert.throws(() => pluginDataPath({ ...baseEnv, WCU_DATA_DIR: path.join(juncDir, 'child') }), /INVALID_WCU_DATA_DIR/);
  assert.throws(() => runPsDataRoot({ ...baseEnv, WCU_DATA_DIR: juncDir }), /INVALID_WCU_DATA_DIR/);

  // Private NTFS ACL check succeeds on private folder and fails closed on world-readable folder
  assert.equal(assertPrivateDataRootAcl(customDir), true);
  const sharedDir = path.join(scratch, 'world-readable');
  mkdirSync(sharedDir, { recursive: true });
  execFileSync('icacls.exe', [sharedDir, '/grant', '*S-1-1-0:(OI)(CI)(RX)'], { windowsHide: true });
  assert.throws(() => assertPrivateDataRootAcl(sharedDir), /WCU_DATA_ROOT_ACL_FAILED/);

  // extensionPaths() with process.env temporarily isolated still keeps shared extension owner
  const origEnv = { ...process.env };
  try {
    Object.assign(process.env, claudeEnv);
    assert.equal(extensionPaths().base, expectedShared);
  } finally {
    for (const k of Object.keys(claudeEnv)) {
      if (origEnv[k] === undefined) delete process.env[k];
      else process.env[k] = origEnv[k];
    }
  }
}

// ============================================================================
// 4. Template-only overlay branding (DSH ref caching preserved) & agent:new-tab
// ============================================================================
{
  // DSH / no-brand returns exact cached frozen objects
  assert.equal(overlayStrings('zh'), OVERLAY_STRINGS.zh);
  assert.equal(overlayStrings('en', CURATED_HARNESS_BRANDS.dsh), OVERLAY_STRINGS.en);
  assert.equal(helperStrings('en'), helperStrings('en-US'));

  // Non-DSH brand updates ONLY the known UI template keys cleanly
  const kilo = CURATED_HARNESS_BRANDS.kilocode;
  const zhKilo = helperStrings('zh', kilo);
  assert.equal(zhKilo.indicatorDefault, 'Kilo Code 正在使用你的电脑');
  assert.equal(zhKilo.headerWorking, 'Kilo · 第 {0} 步 · {1}');
  assert.equal(zhKilo.waiting, '等待 Kilo 输出…');
  assert.equal(zhKilo.progressPauseBtn, OVERLAY_STRINGS.zh.progressPauseBtn);
  assert.equal(indicatorText('', 'en', kilo), 'Kilo Code is using your computer');
  assert.equal(indicatorText('Custom banner', 'en', kilo), 'Custom banner');

  // Neutral agent:new-tab alias works without colliding with b... browser IDs
  assert.equal(NEW_TAB.test('new-tab'), true);
  assert.equal(NEW_TAB.test('dsh:new-tab'), true);
  assert.equal(NEW_TAB.test('agent:new-tab'), true);
  assert.equal(NEW_TAB.test('b1:new-tab'), true);
  assert.equal(NEW_TAB.test('codex:new-tab'), false, 'Arbitrary <harnessId>:new-tab must NOT match NEW_TAB');
  assert.equal(isBrowserElementId('agent:new-tab'), true);
  assert.equal(normalizeNewTabElementId('agent:new-tab'), 'dsh:new-tab');
  assert.equal(normalizeNewTabElementId('b1:new-tab'), 'b1:new-tab');
}

console.log('PASS v7-tierA-brand-and-paths');
