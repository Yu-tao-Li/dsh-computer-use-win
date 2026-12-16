// Curated 22-harness MCP installer, detector, and doctor library for
// `dsh-computer-use-win-harnesses` (bin: wcu-install).
//
// Architecture & security invariants:
//   - Sole source of truth for the 22-harness capability table, snippet generators,
//     and safe JSON merger; the core `dsh-computer-use-win` package contains none of this.
//   - Lazy-loads the sibling `dsh-computer-use-win` runtime (`./harness-runtime`) strictly
//     from the same global npm prefix (or monorepo checkout during development).
//     Refuses project-local node_modules, DSH pnpm profiles, NODE_PATH lookup, ancestor walks,
//     embedded copies, or API version mismatches with concrete remediation commands.
//   - Only 7 stable single-schema pure-JSON configs enable safeAutoWrite; TOML, YAML, JSONC,
//     and multi-product/evolving configs honestly output `snippet_only` (15 harnesses).
//   - Safe JSON writer: strict UTF-8 validation, rejects duplicate keys, comments, non-lossless
//     numbers (> MAX_SAFE_INTEGER / subnormal / precision loss), symlinks/junctions,
//     multi-hardlinks, unregistered same-name entries, and user-modified managed entries
//     (requiring --force); preserves BOM, CRLF/LF, and indentation; serializes under the #167
//     per-user OS-kernel exclusive lock; stores private ACL-checked backups outside synced dirs
//     with retention cap; verifies pre-rename fingerprint and post-write readback.
//   - Corrupt manifest fails closed (INSTALLER_MANIFEST_CORRUPT) rather than resetting to empty.
//   - NEVER writes autoApprove, hooks, permissions, or project SKILL.md files.
//   - NEVER touches shared per-user Chrome/Edge HKCU Native Messaging Host registrations.
//   - Always writes stable absolute node.exe + sibling global `dsh-computer-use-win/mcp/server.mjs`
//     (never temporary _npx/dlx cache paths or DSH Electron/pnpm profile paths).

import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const KIT_ROOT = path.resolve(__dirname, '..');
export const RUNTIME_PACKAGE_NAME = 'dsh-computer-use-win';
export const KIT_PACKAGE_NAME = 'dsh-computer-use-win-harnesses';
export const EXPECTED_RUNTIME_API_VERSION = 1;
export const MIN_RUNTIME_VERSION = '0.7.0';
export const DEFAULT_SERVER_NAME = 'windows-computer-use';

const SERVER_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const HARNESS_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const WINDOWS_RESERVED_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const MAX_BACKUPS_PER_HARNESS = 5;
const LOCK_TIMEOUT_MS = 10_000;
const VALID_TOOL_MODES = new Set(['full', 'lite', 'lazy']);
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const GLOBAL_INSTALL_CMD = `npm install -g ${RUNTIME_PACKAGE_NAME} ${KIT_PACKAGE_NAME}`;
const GLOBAL_UPGRADE_CMD = `npm install -g ${RUNTIME_PACKAGE_NAME}@latest ${KIT_PACKAGE_NAME}@latest`;

const EPHEMERAL_CACHE_PATTERNS = Object.freeze([
  { id: 'npx_cache', re: /[/\\]_npx[/\\]/i, label: 'temporary npx cache (_npx)' },
  { id: 'pnpm_dlx', re: /[/\\](?:pnpm[/\\]dlx|pnpm-dlx|dlx-[^/\\]+)[/\\]/i, label: 'temporary pnpm dlx cache' },
  { id: 'bunx_cache', re: /[/\\]bunx-[^/\\]+[/\\]/i, label: 'temporary bunx cache' },
  { id: 'yarn_dlx', re: /[/\\](?:yarn[/\\]berry[/\\]cache|xfs-[0-9a-f]{6,})[/\\]/i, label: 'temporary yarn dlx cache' },
]);

const runtimeCache = new Map();

function makeError(code, message, extra = {}) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function validateHarnessIdLocal(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') {
    throw makeError('INVALID_HARNESS_ID', 'WCU_HARNESS_ID must be a string.');
  }
  if (!HARNESS_ID_RE.test(raw) || WINDOWS_RESERVED_NAMES.has(raw)) {
    throw makeError('INVALID_HARNESS_ID', `"${raw.slice(0, 48)}" must match /^[a-z][a-z0-9-]{0,31}$/ and not be a reserved Windows device name.`);
  }
  return raw;
}

export function getKitVersion(kitRoot = KIT_ROOT) {
  try {
    return JSON.parse(readFileSync(path.join(kitRoot, 'package.json'), 'utf8')).version || 'unknown';
  } catch {
    return 'unknown';
  }
}

export function detectEphemeralServerPath(filePath) {
  const normalized = path.resolve(String(filePath || ''));
  for (const pat of EPHEMERAL_CACHE_PATTERNS) {
    if (pat.re.test(normalized)) {
      return {
        ephemeral: true,
        kind: pat.id,
        label: pat.label,
        guidance: `Install globally first with "${GLOBAL_INSTALL_CMD}", then run "wcu-install install <harness-id>" so future "npm install -g ${RUNTIME_PACKAGE_NAME}@latest" upgrades all configured clients in place.`,
      };
    }
  }
  return null;
}

function isInsideDir(baseDir, candidatePath) {
  const rel = path.relative(baseDir, candidatePath);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isSameOrInsideDir(baseDir, candidatePath) {
  const rel = path.relative(baseDir, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isPnpmPath(filePath) {
  return /[/\\]\.pnpm[/\\]/i.test(String(filePath || ''));
}

function hasDshProfileMarker(dirPath) {
  const pkgFile = path.join(dirPath, 'package.json');
  if (!existsSync(pkgFile)) return { exists: false, isDshProfile: false };
  try {
    const parsed = JSON.parse(readFileSync(pkgFile, 'utf8'));
    const isDsh = Boolean(parsed?.dsh?.profile || parsed?.dsh?.bundle);
    return { exists: true, isDshProfile: isDsh };
  } catch {
    return { exists: true, isDshProfile: false };
  }
}

// Resolve sibling `dsh-computer-use-win` strictly from `kitRoot`:
//   1. Global npm prefix: `<prefix>/node_modules/dsh-computer-use-win-harnesses`
//      -> sibling `<prefix>/node_modules/dsh-computer-use-win` (refusing project-local
//      dirs with package.json, DSH pnpm profiles, symlink escapes, and embedded copies).
//   2. Monorepo source checkout: `<repo>/packages/harness-kit` (outside node_modules)
//      -> `<repo>` (verified round-trip back to `<repo>/packages/harness-kit`).
// Never walks ancestor directories, never reads NODE_PATH, never inspects process.cwd().
export async function resolveRuntime({ kitRoot = KIT_ROOT, useCache = true } = {}) {
  const absKitRoot = path.resolve(kitRoot);
  let realKitRoot;
  try {
    realKitRoot = realpathSync.native(absKitRoot);
  } catch {
    throw makeError('RUNTIME_NOT_FOUND', `Cannot resolve harness kit directory "${absKitRoot}". Install with: ${GLOBAL_INSTALL_CMD}`, { fixCommand: GLOBAL_INSTALL_CMD });
  }
  if (useCache && runtimeCache.has(realKitRoot)) {
    return runtimeCache.get(realKitRoot);
  }

  const kitVersion = getKitVersion(realKitRoot);
  const parentDir = path.dirname(absKitRoot);
  const parentName = path.basename(parentDir).toLowerCase();
  let candidateRoot = null;
  let installLayout = null;

  if (parentName === 'node_modules') {
    installLayout = 'global_prefix';
    if (isPnpmPath(absKitRoot) || isPnpmPath(realKitRoot)) {
      throw makeError(
        'RUNTIME_DSH_PROFILE_FORBIDDEN',
        `Refusing to run against a pnpm/DSH internal store. Install both packages globally in the same npm prefix: ${GLOBAL_INSTALL_CMD}`,
        { fixCommand: GLOBAL_INSTALL_CMD, kitVersion },
      );
    }
    const prefixDir = path.dirname(parentDir);
    const marker = hasDshProfileMarker(prefixDir);
    if (marker.isDshProfile) {
      throw makeError(
        'RUNTIME_DSH_PROFILE_FORBIDDEN',
        `Refusing to use a DSH Desktop profile as the standalone MCP runtime. Install both packages globally in the same npm prefix: ${GLOBAL_INSTALL_CMD}`,
        { fixCommand: GLOBAL_INSTALL_CMD, kitVersion },
      );
    }
    if (marker.exists) {
      throw makeError(
        'RUNTIME_PROJECT_LOCAL_FORBIDDEN',
        `Refusing project-local node_modules. Install both packages globally in the same npm prefix: ${GLOBAL_INSTALL_CMD}`,
        { fixCommand: GLOBAL_INSTALL_CMD, kitVersion },
      );
    }
    candidateRoot = path.join(parentDir, RUNTIME_PACKAGE_NAME);
  } else if (
    path.basename(absKitRoot) === 'harness-kit'
    && path.basename(parentDir) === 'packages'
    && !/[/\\]node_modules[/\\]/i.test(realKitRoot)
  ) {
    installLayout = 'monorepo_dev';
    const repoCandidate = path.resolve(absKitRoot, '..', '..');
    const backLink = path.join(repoCandidate, 'packages', 'harness-kit');
    if (existsSync(backLink) && realpathSync.native(backLink).toLowerCase() === realKitRoot.toLowerCase()) {
      candidateRoot = repoCandidate;
    }
  }

  if (!candidateRoot || !existsSync(candidateRoot)) {
    throw makeError(
      'RUNTIME_NOT_FOUND',
      `Global runtime "${RUNTIME_PACKAGE_NAME}" was not found alongside "${KIT_PACKAGE_NAME}" in the same npm prefix. Install both in the same global prefix: ${GLOBAL_INSTALL_CMD}`,
      { fixCommand: GLOBAL_INSTALL_CMD, kitVersion },
    );
  }

  const realRuntimeRoot = realpathSync.native(candidateRoot);
  if (isSameOrInsideDir(realKitRoot, realRuntimeRoot)) {
    throw makeError(
      'RUNTIME_EMBEDDED_FORBIDDEN',
      `Refusing embedded runtime inside "${KIT_PACKAGE_NAME}". Install both packages at top level in the same global prefix: ${GLOBAL_INSTALL_CMD}`,
      { fixCommand: GLOBAL_INSTALL_CMD, kitVersion },
    );
  }
  if (isPnpmPath(realRuntimeRoot)) {
    throw makeError(
      'RUNTIME_DSH_PROFILE_FORBIDDEN',
      `Refusing pnpm/DSH internal store runtime. Install both packages globally in the same npm prefix: ${GLOBAL_INSTALL_CMD}`,
      { fixCommand: GLOBAL_INSTALL_CMD, kitVersion },
    );
  }
  if (installLayout === 'global_prefix') {
    const realKitParent = path.dirname(realKitRoot).toLowerCase();
    const realRuntimeParent = path.dirname(realRuntimeRoot).toLowerCase();
    if (realRuntimeParent !== realKitParent) {
      throw makeError(
        'RUNTIME_PREFIX_MISMATCH',
        `Runtime "${RUNTIME_PACKAGE_NAME}" resolves outside the global npm prefix of "${KIT_PACKAGE_NAME}". Reinstall both in the same global prefix: ${GLOBAL_INSTALL_CMD}`,
        { fixCommand: GLOBAL_INSTALL_CMD, kitVersion },
      );
    }
  }

  const pkgJsonPath = path.join(realRuntimeRoot, 'package.json');
  let runtimePkg;
  try {
    runtimePkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
  } catch {
    throw makeError(
      'RUNTIME_INVALID',
      `Sibling "${RUNTIME_PACKAGE_NAME}" has an unreadable package.json. Reinstall with: ${GLOBAL_INSTALL_CMD}`,
      { fixCommand: GLOBAL_INSTALL_CMD, kitVersion },
    );
  }
  if (runtimePkg?.name !== RUNTIME_PACKAGE_NAME) {
    throw makeError(
      'RUNTIME_PACKAGE_MISMATCH',
      `Expected sibling package "${RUNTIME_PACKAGE_NAME}", found "${runtimePkg?.name || 'unknown'}". Reinstall with: ${GLOBAL_INSTALL_CMD}`,
      { fixCommand: GLOBAL_INSTALL_CMD, kitVersion },
    );
  }
  const runtimeVersion = typeof runtimePkg.version === 'string' ? runtimePkg.version : 'unknown';

  const runtimeEntry = path.join(realRuntimeRoot, 'mcp', 'harness-runtime.mjs');
  if (!existsSync(runtimeEntry)) {
    throw makeError(
      'RUNTIME_INCOMPATIBLE',
      `Found "${RUNTIME_PACKAGE_NAME}@${runtimeVersion}" without harness-runtime API v${EXPECTED_RUNTIME_API_VERSION}. Upgrade the runtime in the same global prefix: ${GLOBAL_UPGRADE_CMD}`,
      { fixCommand: GLOBAL_UPGRADE_CMD, kitVersion, runtimeVersion },
    );
  }
  const realRuntimeEntry = realpathSync.native(runtimeEntry);
  if (!isInsideDir(realRuntimeRoot, realRuntimeEntry)) {
    throw makeError(
      'RUNTIME_INVALID',
      `Runtime module escapes package root. Reinstall with: ${GLOBAL_INSTALL_CMD}`,
      { fixCommand: GLOBAL_INSTALL_CMD, kitVersion, runtimeVersion },
    );
  }

  let api;
  try {
    api = await import(pathToFileURL(realRuntimeEntry).href);
  } catch (err) {
    throw makeError(
      'RUNTIME_LOAD_FAILED',
      `Failed to load "${RUNTIME_PACKAGE_NAME}" harness-runtime (${err?.message ?? err}). Reinstall with: ${GLOBAL_UPGRADE_CMD}`,
      { fixCommand: GLOBAL_UPGRADE_CMD, kitVersion, runtimeVersion },
    );
  }

  if (api?.RUNTIME_API_VERSION !== EXPECTED_RUNTIME_API_VERSION) {
    throw makeError(
      'RUNTIME_API_MISMATCH',
      `"${RUNTIME_PACKAGE_NAME}@${runtimeVersion}" exposes harness-runtime API v${api?.RUNTIME_API_VERSION ?? 'unknown'}, but "${KIT_PACKAGE_NAME}@${kitVersion}" requires API v${EXPECTED_RUNTIME_API_VERSION}. Upgrade both in the same prefix: ${GLOBAL_UPGRADE_CMD}`,
      { fixCommand: GLOBAL_UPGRADE_CMD, kitVersion, runtimeVersion, runtimeApiVersion: api?.RUNTIME_API_VERSION ?? null },
    );
  }

  const requiredFns = [
    'assertNoReparsePointsOnPrefix',
    'assertPrivateDataRootAcl',
    'sharedExtensionDataPath',
    'withLock',
    'validateExplicitDataDir',
    'validateHarnessId',
    'checkStandaloneNpmUpdate',
    'compareSemver',
    'makeRedactor',
  ];
  for (const fnName of requiredFns) {
    if (typeof api[fnName] !== 'function') {
      throw makeError(
        'RUNTIME_API_MISMATCH',
        `Runtime "${RUNTIME_PACKAGE_NAME}@${runtimeVersion}" is missing required export "${fnName}". Upgrade with: ${GLOBAL_UPGRADE_CMD}`,
        { fixCommand: GLOBAL_UPGRADE_CMD, kitVersion, runtimeVersion },
      );
    }
  }

  const verCmp = api.compareSemver(runtimeVersion, MIN_RUNTIME_VERSION);
  if (verCmp === null || verCmp < 0) {
    throw makeError(
      'RUNTIME_VERSION_TOO_OLD',
      `"${RUNTIME_PACKAGE_NAME}@${runtimeVersion}" is older than required >=${MIN_RUNTIME_VERSION}. Upgrade with: ${GLOBAL_UPGRADE_CMD}`,
      { fixCommand: GLOBAL_UPGRADE_CMD, kitVersion, runtimeVersion },
    );
  }

  const serverEntry = path.join(realRuntimeRoot, 'mcp', 'server.mjs');
  if (!existsSync(serverEntry) || !isInsideDir(realRuntimeRoot, realpathSync.native(serverEntry))) {
    throw makeError(
      'RUNTIME_INVALID',
      `Runtime server entry "mcp/server.mjs" is missing or unsafe. Reinstall with: ${GLOBAL_INSTALL_CMD}`,
      { fixCommand: GLOBAL_INSTALL_CMD, kitVersion, runtimeVersion },
    );
  }

  const resolved = Object.freeze({
    kitRoot: realKitRoot,
    kitVersion,
    runtimeRoot: realRuntimeRoot,
    runtimeVersion,
    runtimeApiVersion: api.RUNTIME_API_VERSION,
    serverEntry: realpathSync.native(serverEntry),
    installLayout,
    api,
  });
  if (useCache) runtimeCache.set(realKitRoot, resolved);
  return resolved;
}

function resolveEnvPaths(env = process.env) {
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  return { home, appData, localAppData };
}

function installerStorageRoot(env = process.env) {
  const { localAppData } = resolveEnvPaths(env);
  return path.join(localAppData, 'win-computer-use');
}

export function installerManifestPath(env = process.env) {
  return path.join(installerStorageRoot(env), 'installer-manifest.json');
}

export function installerLockPath(env = process.env) {
  return `${installerManifestPath(env)}.lock`;
}

export function installerBackupDir(harnessId, env = process.env) {
  const id = validateHarnessIdLocal(harnessId);
  return path.join(installerStorageRoot(env), 'installer-backups', id);
}

// Per-user OS-kernel exclusive lock reusing #167 (experience.mjs:withLock via harness-runtime).
// Never steals a live writer's lock by age or PID; releases immediately on process crash via OS kernel.
async function withSafeInstallerLock(runtime, env, fn, { checkAcl = true, waitMs = LOCK_TIMEOUT_MS } = {}) {
  const { assertNoReparsePointsOnPrefix, assertPrivateDataRootAcl, withLock } = runtime.api;
  const root = installerStorageRoot(env);
  assertNoReparsePointsOnPrefix(root);
  mkdirSync(root, { recursive: true });
  assertNoReparsePointsOnPrefix(root);
  if (checkAcl && process.platform === 'win32') assertPrivateDataRootAcl(root);

  const manifestFile = path.resolve(installerManifestPath(env));
  const lockSt = lstatSync(`${manifestFile}.lock`, { throwIfNoEntry: false });
  if (lockSt?.isSymbolicLink()) {
    throw makeError('UNSAFE_TARGET_FILE', `Refusing symlink lock at "${manifestFile}.lock".`);
  }
  try {
    return await withLock(manifestFile, fn, { waitMs });
  } catch (err) {
    if (String(err?.message || '').includes('EXPERIENCE_BUSY')) {
      throw makeError('INSTALLER_LOCK_TIMEOUT', 'Timed out waiting for concurrent wcu-install lock.');
    }
    throw err;
  }
}

// Single authoritative capability table for the 22 curated non-DSH harnesses.
// Conservative auto-write policy: ONLY 7 stable, single-schema pure-JSON configs enable
// safeAutoWrite; TOML, YAML, JSONC, and multi-product/evolving schemas output honest snippets.
export const HARNESS_REGISTRY = Object.freeze([
  Object.freeze({
    id: 'antigravity',
    name: 'Antigravity',
    format: 'json',
    scope: 'user',
    schema: 'mcpServers',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: false, officialCli: false, verified: false }),
    configPath: env => path.join(resolveEnvPaths(env).home, '.gemini', 'config', 'mcp_config.json'),
    detectDirs: env => [
      path.join(resolveEnvPaths(env).home, '.gemini', 'config'),
      path.join(resolveEnvPaths(env).home, '.gemini', 'antigravity'),
    ],
    recommendedEnv: Object.freeze({
      WCU_STANDALONE_LINGER_MS: '30000',
    }),
    skillTemplate: Object.freeze({
      relPath: 'templates/antigravity-wincu-skill.md',
      targetPath: env => path.join(resolveEnvPaths(env).home, '.gemini', 'config', 'skills', 'wincu-windows-control', 'SKILL.md'),
    }),
    notes: 'Emits exact `mcpServers` snippet for ~/.gemini/config/mcp_config.json (legacy builds used ~/.gemini/antigravity/mcp_config.json; `snippet_only`). Native Antigravity plugin & external-browser preference: `wcu-install plugin antigravity` / `wcu-install settings antigravity`.',
  }),
  Object.freeze({
    id: 'openclaw',
    name: 'OpenClaw',
    format: 'json',
    scope: 'user',
    schema: 'openclaw_mcp_servers',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: false, officialCli: false, verified: false }),
    configPath: env => path.join(resolveEnvPaths(env).home, '.openclaw', 'openclaw.json'),
    detectDirs: env => [path.join(resolveEnvPaths(env).home, '.openclaw')],
    notes: 'OpenClaw configures MCP servers under `mcp.servers` inside ~/.openclaw/openclaw.json (mixed with gateway/extension config). Emits snippet_only rather than auto-rewriting the main config.',
  }),
  Object.freeze({
    id: 'cursor',
    name: 'Cursor',
    format: 'json',
    scope: 'user',
    schema: 'mcpServers',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: true, officialCli: false, verified: false }),
    configPath: env => path.join(resolveEnvPaths(env).home, '.cursor', 'mcp.json'),
    detectDirs: env => [path.join(resolveEnvPaths(env).home, '.cursor')],
    notes: 'Safe JSON merge into ~/.cursor/mcp.json.',
  }),
  Object.freeze({
    id: 'workbuddy',
    name: 'WorkBuddy',
    format: 'json',
    scope: 'user',
    schema: 'mcpServers_stdio',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: false, officialCli: false, verified: false }),
    configPath: env => path.join(resolveEnvPaths(env).home, '.workbuddy', 'mcp.json'),
    detectDirs: env => [
      path.join(resolveEnvPaths(env).home, '.workbuddy'),
      path.join(resolveEnvPaths(env).home, '.codebuddy'),
      path.join(resolveEnvPaths(env).appData, 'WorkBuddy'),
    ],
    notes: 'WorkBuddy / CodeBuddy supports custom stdio MCP via Settings -> MCP / Connectors or ~/.workbuddy/mcp.json (~/.codebuddy/.mcp.json on CodeBuddy builds). Emits `snippet_only` with explicit `type: "stdio"`.',
  }),
  Object.freeze({
    id: 'opencode',
    name: 'OpenCode',
    format: 'jsonc',
    scope: 'user',
    schema: 'opencode_mcp',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: false, officialCli: false, verified: true }),
    configPath: env => path.join(resolveEnvPaths(env).home, '.config', 'opencode', 'opencode.json'),
    detectDirs: env => [path.join(resolveEnvPaths(env).home, '.config', 'opencode')],
    notes: 'OpenCode supports JSON/JSONC `mcp` with `type: "local"` and command array (`[nodeExe, serverJs]`). Emits snippet_only to preserve comments and user formatting.',
  }),
  Object.freeze({
    id: 'hermes',
    name: 'Hermes Agent',
    format: 'yaml',
    scope: 'user',
    schema: 'hermes_yaml',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: false, officialCli: false, verified: true }),
    configPath: env => path.join(resolveEnvPaths(env).home, '.hermes', 'config.yaml'),
    detectDirs: env => [path.join(resolveEnvPaths(env).home, '.hermes')],
    notes: 'Hermes Agent configures MCP servers under `mcp_servers` in ~/.hermes/config.yaml (YAML is never regex-edited; emits exact YAML `snippet_only`).',
  }),
  Object.freeze({
    id: 'gemini-cli',
    name: 'Gemini CLI',
    format: 'json',
    scope: 'user',
    schema: 'mcpServers',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: true, officialCli: false, verified: true }),
    configPath: env => path.join(resolveEnvPaths(env).home, '.gemini', 'settings.json'),
    detectDirs: env => [path.join(resolveEnvPaths(env).home, '.gemini')],
    notes: 'Safe JSON merge into ~/.gemini/settings.json.',
  }),
  Object.freeze({
    id: 'vscode',
    name: 'VS Code',
    format: 'json',
    scope: 'user',
    schema: 'servers',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: true, officialCli: false, verified: false }),
    configPath: env => path.join(resolveEnvPaths(env).appData, 'Code', 'User', 'mcp.json'),
    detectDirs: env => [path.join(resolveEnvPaths(env).appData, 'Code', 'User')],
    notes: 'Uses VS Code native `servers` object with `type: "stdio"` in %APPDATA%\\Code\\User\\mcp.json.',
  }),
  Object.freeze({
    id: 'trae',
    name: 'TRAE',
    format: 'json',
    scope: 'user',
    schema: 'mcpServers',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: false, officialCli: false, verified: false }),
    configPath: env => path.join(resolveEnvPaths(env).appData, 'Trae', 'User', 'mcp.json'),
    detectDirs: env => [
      path.join(resolveEnvPaths(env).appData, 'Trae'),
      path.join(resolveEnvPaths(env).appData, 'Trae CN'),
    ],
    notes: 'TRAE global MCP config varies by edition (%APPDATA%\\Trae\\User\\mcp.json vs %APPDATA%\\Trae CN\\User\\mcp.json) and can be pasted directly in Settings -> MCP -> Create Manually / Raw Config (`snippet_only`).',
  }),
  Object.freeze({
    id: 'qoder',
    name: 'Qoder',
    format: 'json',
    scope: 'user',
    schema: 'mcpServers',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: false, officialCli: false, verified: false }),
    configPath: env => path.join(resolveEnvPaths(env).home, '.qoder', 'settings.json'),
    detectDirs: env => [path.join(resolveEnvPaths(env).home, '.qoder'), path.join(resolveEnvPaths(env).appData, 'Qoder')],
    notes: 'Qoder CLI user-level MCP config lives in ~/.qoder/settings.json (`mcpServers`), while Qoder IDE differs by product version. Emits snippet_only so users place it in the right product config.',
  }),
  Object.freeze({
    id: 'zcode',
    name: 'ZCode',
    format: 'json',
    scope: 'user',
    schema: 'mcpServers',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: false, officialCli: false, verified: false }),
    configPath: env => path.join(resolveEnvPaths(env).home, '.zcode', 'cli', 'config.json'),
    detectDirs: env => [path.join(resolveEnvPaths(env).home, '.zcode')],
    notes: 'Use Settings > MCP Servers > JSON to import this mcpServers snippet. Native ~/.zcode/cli/config.json uses mcp.servers instead; do not paste this wrapper directly into the native file.',
  }),
  Object.freeze({
    id: 'kimi-code',
    name: 'Kimi Code',
    format: 'json',
    scope: 'user',
    schema: 'mcpServers',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: false, officialCli: false, verified: false }),
    configPath: env => path.join(resolveEnvPaths(env).home, '.kimi', 'mcp.json'),
    detectDirs: env => [
      path.join(resolveEnvPaths(env).home, '.kimi'),
      path.join(resolveEnvPaths(env).home, '.kimi-code'),
    ],
    notes: 'Kimi Code CLI loads ~/.kimi/mcp.json (or ~/.kimi-code/mcp.json / `kimi --mcp-config-file` / `/mcp-config`). Emits exact `mcpServers` `snippet_only`.',
  }),
  Object.freeze({
    id: 'autoclaw',
    name: 'AutoClaw',
    format: 'json',
    scope: 'user',
    schema: 'openclaw_mcp_servers',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: false, officialCli: false, verified: false }),
    configPath: env => path.join(resolveEnvPaths(env).home, '.openclaw', 'openclaw.json'),
    detectDirs: env => [
      path.join(resolveEnvPaths(env).home, '.openclaw'),
      path.join(resolveEnvPaths(env).appData, 'AutoClaw'),
      path.join(resolveEnvPaths(env).localAppData, 'AutoClaw'),
    ],
    notes: 'AutoClaw follows the OpenClaw `mcp.servers` schema inside ~/.openclaw/openclaw.json. Emits `snippet_only` rather than auto-rewriting gateway config.',
  }),
  Object.freeze({
    id: 'lobsterai',
    name: 'LobsterAI',
    format: 'json',
    scope: 'user',
    schema: 'mcpServers',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: false, officialCli: false, verified: false }),
    configPath: env => path.join(resolveEnvPaths(env).appData, 'LobsterAI', 'mcp.json'),
    detectDirs: env => [
      path.join(resolveEnvPaths(env).appData, 'LobsterAI'),
      path.join(resolveEnvPaths(env).home, '.lobsterai'),
    ],
    notes: 'LobsterAI supports standard `mcpServers` stdio configuration in its Settings -> MCP panel (`snippet_only`).',
  }),
  Object.freeze({
    id: 'windsurf',
    name: 'Windsurf',
    format: 'json',
    scope: 'user',
    schema: 'mcpServers',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: true, officialCli: false, verified: false }),
    configPath: env => path.join(resolveEnvPaths(env).home, '.codeium', 'windsurf', 'mcp_config.json'),
    detectDirs: env => [path.join(resolveEnvPaths(env).home, '.codeium', 'windsurf')],
    notes: 'Safe JSON merge into ~/.codeium/windsurf/mcp_config.json.',
  }),
  Object.freeze({
    id: 'cline',
    name: 'Cline',
    format: 'json',
    scope: 'user',
    schema: 'mcpServers',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: true, officialCli: false, verified: false }),
    configPath: env => path.join(resolveEnvPaths(env).appData, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'),
    detectDirs: env => [path.join(resolveEnvPaths(env).appData, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev')],
    notes: 'Safe JSON merge into Cline MCP settings without setting autoApprove or disabled overrides.',
  }),
  Object.freeze({
    id: 'kilocode',
    name: 'Kilo Code',
    format: 'jsonc',
    scope: 'user',
    schema: 'kilo_mcp',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: false, officialCli: false, verified: false }),
    configPath: env => path.join(resolveEnvPaths(env).home, '.config', 'kilo', 'kilo.jsonc'),
    detectDirs: env => [
      path.join(resolveEnvPaths(env).home, '.config', 'kilo'),
      path.join(resolveEnvPaths(env).appData, 'Code', 'User', 'globalStorage', 'kilocode.kilo-code'),
    ],
    notes: 'Modern Kilo uses `kilo.jsonc` (`mcp` + command array). Emits snippet_only instead of modifying `.jsonc` in place.',
  }),
  Object.freeze({
    id: 'goose',
    name: 'Goose',
    format: 'yaml',
    scope: 'user',
    schema: 'goose_yaml',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: false, officialCli: false, verified: false }),
    configPath: env => path.join(resolveEnvPaths(env).appData, 'Block', 'goose', 'config', 'config.yaml'),
    detectDirs: env => [
      path.join(resolveEnvPaths(env).appData, 'Block', 'goose'),
      path.join(resolveEnvPaths(env).home, '.config', 'goose'),
    ],
    notes: 'Goose YAML config mixes unrelated settings and comments; wcu-install generates an exact YAML snippet (`snippet_only`) rather than rewriting YAML in place.',
  }),
  Object.freeze({
    id: 'copilot',
    name: 'GitHub Copilot',
    format: 'json',
    scope: 'user',
    schema: 'mcpServers',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: false, officialCli: false, verified: false }),
    configPath: env => path.join(resolveEnvPaths(env).home, '.copilot', 'mcp-config.json'),
    detectDirs: env => [path.join(resolveEnvPaths(env).home, '.copilot')],
    notes: 'GitHub Copilot CLI uses ~/.copilot/mcp-config.json (`mcpServers`), whereas Copilot in VS Code uses VS Code `mcp.json` (`servers`). Emits snippet_only to avoid scope confusion.',
  }),
  Object.freeze({
    id: 'codex',
    name: 'OpenAI Codex',
    format: 'toml',
    scope: 'user',
    schema: 'codex_toml',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: false, officialCli: true, verified: true }),
    configPath: env => path.join(resolveEnvPaths(env).home, '.codex', 'config.toml'),
    detectDirs: env => [path.join(resolveEnvPaths(env).home, '.codex')],
    officialCli: { bin: 'codex', addArgs: (name, nodeExe, serverJs, envMap) => ['mcp', 'add', name, ...Object.entries(envMap).flatMap(([k, v]) => ['--env', `${k}=${v}`]), '--', nodeExe, serverJs] },
    notes: 'TOML config (~/.codex/config.toml) is never regex-edited; generates exact TOML snippet or uses official `codex mcp add` when explicitly requested (--use-cli).',
  }),
  Object.freeze({
    id: 'claude-code',
    name: 'Claude Code',
    format: 'json',
    scope: 'user',
    schema: 'mcpServers',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: true, officialCli: true, verified: false }),
    configPath: env => path.join(resolveEnvPaths(env).home, '.claude.json'),
    detectDirs: env => [path.join(resolveEnvPaths(env).home, '.claude'), path.join(resolveEnvPaths(env).home, '.claude.json')],
    officialCli: { bin: 'claude', addArgs: (name, nodeExe, serverJs, envMap) => ['mcp', 'add', '--scope', 'user', '--transport', 'stdio', ...Object.entries(envMap).flatMap(([k, v]) => ['-e', `${k}=${v}`]), name, '--', nodeExe, serverJs] },
    notes: 'Supports safe JSON merge into ~/.claude.json or official `claude mcp add` CLI (--use-cli).',
  }),
  Object.freeze({
    id: 'claude-desktop',
    name: 'Claude Desktop',
    format: 'json',
    scope: 'user',
    schema: 'mcpServers',
    capabilities: Object.freeze({ detect: true, generate: true, safeAutoWrite: true, officialCli: false, verified: false }),
    configPath: env => path.join(resolveEnvPaths(env).appData, 'Claude', 'claude_desktop_config.json'),
    detectDirs: env => [path.join(resolveEnvPaths(env).appData, 'Claude')],
    notes: 'Safe JSON merge into %APPDATA%\\Claude\\claude_desktop_config.json.',
  }),
]);

export const HARNESS_BY_ID = Object.freeze(Object.fromEntries(HARNESS_REGISTRY.map(entry => [entry.id, entry])));

export function getHarnessSpec(id) {
  const normalized = validateHarnessIdLocal(id);
  const spec = HARNESS_BY_ID[normalized];
  if (!spec) {
    throw makeError('UNKNOWN_HARNESS', `Unknown harness "${id}". Supported: ${HARNESS_REGISTRY.map(h => h.id).join(', ')}.`);
  }
  return spec;
}

function normalizeServerName(raw) {
  const name = raw ?? DEFAULT_SERVER_NAME;
  if (typeof name !== 'string' || !SERVER_NAME_RE.test(name)) {
    throw makeError('INVALID_SERVER_NAME', `Server name must match ${SERVER_NAME_RE}.`);
  }
  return name;
}

export function buildServerEnv(harnessId, { toolMode, dataDir, validateExplicitDataDir } = {}) {
  const id = validateHarnessIdLocal(harnessId);
  const spec = HARNESS_BY_ID[id];
  const env = {
    WCU_HARNESS_ID: id,
    ...(spec?.recommendedEnv ? { ...spec.recommendedEnv } : {}),
  };
  if (toolMode !== undefined && toolMode !== null && toolMode !== '') {
    if (!VALID_TOOL_MODES.has(toolMode)) {
      throw makeError('INVALID_TOOL_MODE', `toolMode must be one of: ${[...VALID_TOOL_MODES].join(', ')}.`);
    }
    env.WCU_TOOL_MODE = toolMode;
  }
  if (dataDir !== undefined && dataDir !== null && dataDir !== '') {
    if (typeof validateExplicitDataDir !== 'function') {
      throw makeError('RUNTIME_REQUIRED', 'Runtime validator is required for explicit WCU_DATA_DIR.');
    }
    env.WCU_DATA_DIR = validateExplicitDataDir(dataDir);
  }
  return env;
}

function readKitTemplate(relPath, kitRoot = KIT_ROOT) {
  const absKitRoot = realpathSync.native(path.resolve(kitRoot));
  const templateFile = path.resolve(absKitRoot, relPath);
  if (!isSameOrInsideDir(absKitRoot, templateFile) || !existsSync(templateFile)) {
    throw makeError('SKILL_TEMPLATE_MISSING', `Template "${relPath}" was not found inside the harness kit.`);
  }
  return readFileSync(templateFile, 'utf8');
}

export function readHarnessSkillTemplate(harnessId, { env = process.env, kitRoot = KIT_ROOT } = {}) {
  const spec = getHarnessSpec(harnessId);
  if (!spec.skillTemplate?.relPath) {
    throw makeError('SKILL_TEMPLATE_UNAVAILABLE', `No dedicated skill template is bundled for "${spec.id}".`);
  }
  return {
    harnessId: spec.id,
    harnessName: spec.name,
    targetPath: typeof spec.skillTemplate.targetPath === 'function' ? spec.skillTemplate.targetPath(env) : null,
    content: readKitTemplate(spec.skillTemplate.relPath, kitRoot),
  };
}

export const ANTIGRAVITY_PLUGIN_NAME = 'wincu-antigravity';
const ANTIGRAVITY_PLUGIN_STATE_FILE = '.wcu-plugin-state.json';
const ANTIGRAVITY_MANAGED_REL_FILES = Object.freeze([
  'plugin.json',
  'rules/AGENTS.md',
  'skills/wincu-windows-control/SKILL.md',
]);

export function antigravityPluginDir(env = process.env) {
  return path.join(resolveEnvPaths(env).home, '.gemini', 'config', 'plugins', ANTIGRAVITY_PLUGIN_NAME);
}

export function antigravityLegacySkillPath(env = process.env) {
  return path.join(resolveEnvPaths(env).home, '.gemini', 'config', 'skills', 'wincu-windows-control', 'SKILL.md');
}

function assertNoSymlinkOnPathChain(targetDir) {
  const resolved = path.resolve(targetDir);
  const root = path.parse(resolved).root;
  const parts = resolved.slice(root.length).split(path.sep).filter(Boolean);
  let cur = root;
  for (const part of parts) {
    cur = path.join(cur, part);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) break;
    if (st.isSymbolicLink()) {
      throw makeError('UNSAFE_TARGET_FILE', `Refusing to traverse symlink or junction: ${cur}`);
    }
    if (!st.isDirectory()) {
      throw makeError('UNSAFE_TARGET_FILE', `Expected directory on path chain, found non-directory: ${cur}`);
    }
  }
}

function getAntigravityPluginPaths(pluginDir) {
  return {
    dirs: [
      path.dirname(pluginDir),
      pluginDir,
      path.join(pluginDir, 'rules'),
      path.join(pluginDir, 'skills'),
      path.join(pluginDir, 'skills', 'wincu-windows-control'),
    ],
    files: [
      { rel: 'plugin.json', path: path.join(pluginDir, 'plugin.json') },
      { rel: 'rules/AGENTS.md', path: path.join(pluginDir, 'rules', 'AGENTS.md') },
      { rel: 'skills/wincu-windows-control/SKILL.md', path: path.join(pluginDir, 'skills', 'wincu-windows-control', 'SKILL.md') },
      { rel: ANTIGRAVITY_PLUGIN_STATE_FILE, path: path.join(pluginDir, ANTIGRAVITY_PLUGIN_STATE_FILE) },
    ],
  };
}

function detectRulesExternalPriority(rulesText) {
  const hasActive = rulesText.includes('External Browser Priority (Active)');
  const hasStandard = rulesText.includes('Standard Mode');
  if (hasActive && !hasStandard) return true;
  if (hasStandard && !hasActive) return false;
  return null;
}

function parseStrictExpectedRevision(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    throw makeError('INVALID_EXPECTED_VERSION', 'expectedVersion must be a non-negative safe integer.');
  }
  return raw;
}

export function readAntigravityPluginState({ env = process.env } = {}) {
  const pluginDir = antigravityPluginDir(env);
  const manifestPath = path.join(pluginDir, 'plugin.json');
  const rulesPath = path.join(pluginDir, 'rules', 'AGENTS.md');
  const skillPath = path.join(pluginDir, 'skills', 'wincu-windows-control', 'SKILL.md');
  const statePath = path.join(pluginDir, ANTIGRAVITY_PLUGIN_STATE_FILE);
  const legacySkill = antigravityLegacySkillPath(env);
  const legacyStandaloneSkillExists = Boolean(lstatSync(legacySkill, { throwIfNoEntry: false })?.isFile());

  const { dirs, files } = getAntigravityPluginPaths(pluginDir);
  let installed = false;
  let managed = false;
  let consistent = true;
  let preferExternalBrowser = false;
  let hostVersion = 0;
  let updatedAt = null;
  let error = null;

  try {
    for (const dir of dirs) assertNoSymlinkOnPathChain(dir);
    const existing = new Map();
    for (const f of files) {
      const st = assertSafeTargetFile(f.path);
      if (st) existing.set(f.rel, readFileSync(f.path));
    }
    if (existing.size === 0) {
      consistent = true;
    } else if (existing.size < files.length) {
      consistent = false;
      error = 'PLUGIN_STATE_INCONSISTENT';
    } else {
      const mObj = JSON.parse(STRICT_UTF8_DECODER.decode(existing.get('plugin.json')));
      const sObj = JSON.parse(STRICT_UTF8_DECODER.decode(existing.get(ANTIGRAVITY_PLUGIN_STATE_FILE)));
      const rulesText = STRICT_UTF8_DECODER.decode(existing.get('rules/AGENTS.md'));
      const manifestManaged = mObj?.managedBy === KIT_PACKAGE_NAME;
      const stateManaged = sObj?.managedBy === KIT_PACKAGE_NAME;
      const rev = Number.isSafeInteger(sObj?.revision) && sObj.revision >= 0 ? sObj.revision : null;
      const rulesFlag = detectRulesExternalPriority(rulesText);
      const stateFlag = typeof sObj?.preferExternalBrowser === 'boolean' ? sObj.preferExternalBrowser : null;
      if (!manifestManaged || !stateManaged || rev === null || stateFlag === null || rulesFlag !== stateFlag) {
        consistent = false;
        error = manifestManaged ? 'PLUGIN_STATE_INCONSISTENT' : 'FOREIGN_PLUGIN_CONFLICT';
      } else {
        let hashesMatch = Boolean(sObj.fileHashes && typeof sObj.fileHashes === 'object' && !Array.isArray(sObj.fileHashes));
        if (hashesMatch) {
          for (const rel of ANTIGRAVITY_MANAGED_REL_FILES) {
            if (typeof sObj.fileHashes[rel] !== 'string' || sha256Buffer(existing.get(rel)) !== sObj.fileHashes[rel]) {
              hashesMatch = false;
              break;
            }
          }
        }
        installed = hashesMatch;
        managed = true;
        consistent = hashesMatch;
        preferExternalBrowser = stateFlag;
        hostVersion = rev;
        updatedAt = typeof sObj.updatedAt === 'string' ? sObj.updatedAt : null;
        if (!hashesMatch) error = 'PLUGIN_MODIFIED_BY_USER';
      }
    }
  } catch (err) {
    installed = false;
    managed = false;
    consistent = false;
    preferExternalBrowser = false;
    hostVersion = 0;
    error = err?.code || 'PLUGIN_STATE_UNREADABLE';
  }

  return {
    pluginName: ANTIGRAVITY_PLUGIN_NAME,
    pluginDir,
    manifestPath,
    rulesPath,
    skillPath,
    statePath,
    installed,
    managed,
    consistent,
    preferExternalBrowser,
    hostVersion,
    updatedAt,
    ...(error ? { error } : {}),
    legacyStandaloneSkillExists,
    legacyStandaloneSkillPath: legacySkill,
  };
}

function precheckAntigravityPluginTargets(pluginDir, { assertNoReparsePointsOnPrefix, force = false, expectedVersion } = {}) {
  const checkedExpected = parseStrictExpectedRevision(expectedVersion);
  const { dirs, files } = getAntigravityPluginPaths(pluginDir);

  for (const dir of dirs) {
    if (typeof assertNoReparsePointsOnPrefix === 'function') assertNoReparsePointsOnPrefix(dir);
    assertNoSymlinkOnPathChain(dir);
  }

  const snapshots = new Map();
  for (const f of files) {
    const st = assertSafeTargetFile(f.path, { assertNoReparsePointsOnPrefix });
    if (st) {
      const buf = readFileSync(f.path);
      snapshots.set(f.rel, { path: f.path, buf, hash: sha256Buffer(buf) });
    } else {
      snapshots.set(f.rel, { path: f.path, buf: null, hash: null });
    }
  }

  const existingRels = [...snapshots.entries()].filter(([, v]) => v.buf !== null).map(([rel]) => rel);
  let currentRevision = 0;

  if (existingRels.length > 0) {
    const manifestSnap = snapshots.get('plugin.json');
    const stateSnap = snapshots.get(ANTIGRAVITY_PLUGIN_STATE_FILE);
    let manifestObj = null;
    if (manifestSnap?.buf) {
      try { manifestObj = JSON.parse(STRICT_UTF8_DECODER.decode(manifestSnap.buf)); } catch { }
    }
    let stateObj = null;
    if (stateSnap?.buf) {
      try { stateObj = JSON.parse(STRICT_UTF8_DECODER.decode(stateSnap.buf)); } catch { }
    }
    const manifestOwned = manifestObj?.managedBy === KIT_PACKAGE_NAME;
    const stateOwned = stateObj?.managedBy === KIT_PACKAGE_NAME;
    const parsedRev = Number.isSafeInteger(stateObj?.revision) && stateObj.revision >= 0 ? stateObj.revision : null;

    if (!force) {
      // Never assume an empty directory when any target file exists without a managed manifest,
      // and never allow an old state file to override a foreign or missing plugin.json.
      if (!manifestOwned) {
        throw makeError(
          'FOREIGN_PLUGIN_CONFLICT',
          `Existing unmanaged file(s) detected in "${pluginDir}" (${existingRels.join(', ')}). Re-run with --force to replace.`,
        );
      }
      if (!stateOwned || parsedRev === null || !stateObj.fileHashes || typeof stateObj.fileHashes !== 'object') {
        throw makeError(
          'FOREIGN_PLUGIN_CONFLICT',
          `Existing plugin metadata at "${pluginDir}" cannot prove ownership of all files. Re-run with --force to replace.`,
        );
      }
      for (const rel of ANTIGRAVITY_MANAGED_REL_FILES) {
        const snap = snapshots.get(rel);
        const expectedHash = stateObj.fileHashes[rel];
        if (snap?.buf && (typeof expectedHash !== 'string' || snap.hash !== expectedHash)) {
          throw makeError(
            'PLUGIN_MODIFIED_BY_USER',
            `Managed plugin file "${rel}" in "${pluginDir}" was modified outside ${KIT_PACKAGE_NAME}. Re-run with --force to overwrite.`,
          );
        }
      }
      const rulesSnap = snapshots.get('rules/AGENTS.md');
      if (rulesSnap?.buf) {
        const rulesFlag = detectRulesExternalPriority(STRICT_UTF8_DECODER.decode(rulesSnap.buf));
        if (typeof stateObj.preferExternalBrowser !== 'boolean' || rulesFlag !== stateObj.preferExternalBrowser) {
          throw makeError(
            'PLUGIN_STATE_INCONSISTENT',
            `Plugin rules/AGENTS.md does not match state metadata in "${pluginDir}". Re-run with --force to repair.`,
          );
        }
      }
    }
    if (stateOwned && parsedRev !== null) currentRevision = parsedRev;
  }

  if (checkedExpected !== undefined && currentRevision !== checkedExpected) {
    throw makeError(
      'HOST_PREFERENCE_VERSION_CONFLICT',
      `Expected host preference version ${checkedExpected}, found ${currentRevision}.`,
      { currentHostVersion: currentRevision },
    );
  }

  return { dirs, snapshots, currentRevision };
}

export async function installAntigravityPlugin({
  env = process.env,
  preferExternalBrowser = true,
  dryRun = false,
  force = false,
  expectedVersion,
  kitRoot = KIT_ROOT,
  checkAcl = true,
  lockWaitMs = LOCK_TIMEOUT_MS,
} = {}) {
  const checkedExpected = parseStrictExpectedRevision(expectedVersion);
  const runtime = await resolveRuntime({ kitRoot, useCache: kitRoot === KIT_ROOT });
  const { assertNoReparsePointsOnPrefix } = runtime.api;
  const pluginDir = antigravityPluginDir(env);
  const preferExt = Boolean(preferExternalBrowser);
  const kitVersion = getKitVersion(kitRoot);

  const skillContent = readKitTemplate('templates/antigravity-wincu-skill.md', kitRoot).replace(/\r\n?/g, '\n');
  const rulesRel = preferExt
    ? 'templates/antigravity-plugin-rules-prefer-external.md'
    : 'templates/antigravity-plugin-rules-default.md';
  const rulesContent = readKitTemplate(rulesRel, kitRoot).replace(/\r\n?/g, '\n');
  const manifestObj = {
    name: ANTIGRAVITY_PLUGIN_NAME,
    description: 'Windows Computer Use (wincu) routing & settings helper for Antigravity',
    version: kitVersion,
    managedBy: KIT_PACKAGE_NAME,
  };
  const manifestContent = JSON.stringify(manifestObj, null, 2) + '\n';
  const updatedAt = new Date().toISOString();

  const buildPayloadFiles = revision => {
    const contentFiles = [
      { rel: 'plugin.json', path: path.join(pluginDir, 'plugin.json'), buf: Buffer.from(manifestContent, 'utf8') },
      { rel: 'rules/AGENTS.md', path: path.join(pluginDir, 'rules', 'AGENTS.md'), buf: Buffer.from(rulesContent, 'utf8') },
      { rel: 'skills/wincu-windows-control/SKILL.md', path: path.join(pluginDir, 'skills', 'wincu-windows-control', 'SKILL.md'), buf: Buffer.from(skillContent, 'utf8') },
    ];
    const fileHashes = Object.fromEntries(contentFiles.map(f => [f.rel, sha256Buffer(f.buf)]));
    const stateObj = {
      schemaVersion: 1,
      managedBy: KIT_PACKAGE_NAME,
      version: kitVersion,
      revision,
      preferExternalBrowser: preferExt,
      fileHashes,
      updatedAt,
    };
    return [
      ...contentFiles,
      { rel: ANTIGRAVITY_PLUGIN_STATE_FILE, path: path.join(pluginDir, ANTIGRAVITY_PLUGIN_STATE_FILE), buf: Buffer.from(JSON.stringify(stateObj, null, 2) + '\n', 'utf8') },
    ];
  };

  const execute = async () => {
    const { dirs, snapshots, currentRevision } = precheckAntigravityPluginTargets(pluginDir, {
      assertNoReparsePointsOnPrefix,
      force,
      expectedVersion: checkedExpected,
    });
    const nextRevision = currentRevision + 1;
    const files = buildPayloadFiles(nextRevision);
    const legacySkill = antigravityLegacySkillPath(env);
    const legacyStandaloneSkillExists = Boolean(lstatSync(legacySkill, { throwIfNoEntry: false })?.isFile());

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        written: false,
        pluginName: ANTIGRAVITY_PLUGIN_NAME,
        pluginDir,
        preferExternalBrowser: preferExt,
        hostVersion: currentRevision,
        nextHostVersion: nextRevision,
        files: files.map(f => f.path),
        legacyStandaloneSkillExists,
        legacyStandaloneSkillPath: legacySkill,
      };
    }

    // Create all parent directories and re-verify every segment before staging any temp files.
    for (const dir of dirs) {
      assertNoReparsePointsOnPrefix(dir);
      assertNoSymlinkOnPathChain(dir);
      mkdirSync(dir, { recursive: true });
      assertNoReparsePointsOnPrefix(dir);
      assertNoSymlinkOnPathChain(dir);
    }

    const staged = [];
    const committed = [];
    try {
      // Stage ALL 4 temp files first so any I/O/permission error happens before mutating any live target.
      for (const f of files) {
        assertSafeTargetFile(f.path, { assertNoReparsePointsOnPrefix });
        const tmp = `${f.path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
        const fd = openSync(tmp, 'wx', 0o600);
        try {
          staged.push({ ...f, tmp, writtenHash: sha256Buffer(f.buf) });
          writeFileSync(fd, f.buf);
        } finally { closeSync(fd); }
      }
      // Recheck each target just before its own replacement. State is committed last.
      for (const f of staged) {
        const st = assertSafeTargetFile(f.path, { assertNoReparsePointsOnPrefix });
        const prevSnap = snapshots.get(f.rel);
        const curHash = st ? sha256Buffer(readFileSync(f.path)) : null;
        if (curHash !== (prevSnap?.hash ?? null)) {
          throw makeError('CONCURRENT_MODIFICATION', `Plugin file "${f.rel}" changed on disk during commit; aborted.`);
        }
        renameSync(f.tmp, f.path);
        f.renamed = true;
        committed.push({ rel: f.rel, path: f.path, prevBuf: prevSnap?.buf ?? null, writtenHash: f.writtenHash });
      }
    } catch (err) {
      // Best-effort non-destructive restore ONLY for files whose current content still matches what we just wrote.
      const restoreFailures = [];
      for (let i = committed.length - 1; i >= 0; i--) {
        const item = committed[i];
        try {
          const st = lstatSync(item.path, { throwIfNoEntry: false });
          if (st?.isFile() && sha256Buffer(readFileSync(item.path)) === item.writtenHash) {
            if (item.prevBuf === null) {
              rmSync(item.path, { force: true });
            } else {
              const rbTmp = `${item.path}.${process.pid}.${randomBytes(6).toString('hex')}.rb.tmp`;
              try {
                writeFileSync(rbTmp, item.prevBuf, { mode: 0o600, flag: 'wx' });
                renameSync(rbTmp, item.path);
              } finally {
                try { rmSync(rbTmp, { force: true }); } catch { }
              }
            }
          }
        } catch (rbErr) {
          restoreFailures.push({ rel: item.rel, error: rbErr.message });
        }
      }
      if (committed.length > 0 && restoreFailures.length > 0) {
        err.partialState = { committed: committed.map(c => c.rel), restoreFailures };
      }
      throw err;
    } finally {
      for (const f of staged) {
        if (!f.renamed) {
          try { rmSync(f.tmp, { force: true }); } catch { }
        }
      }
    }

    return {
      ok: true,
      dryRun: false,
      written: true,
      pluginName: ANTIGRAVITY_PLUGIN_NAME,
      pluginDir,
      preferExternalBrowser: preferExt,
      hostVersion: nextRevision,
      updatedAt,
      files: files.map(f => f.path),
      legacyStandaloneSkillExists,
      legacyStandaloneSkillPath: legacySkill,
    };
  };

  if (dryRun) return execute();
  return withSafeInstallerLock(runtime, env, execute, { checkAcl, waitMs: lockWaitMs });
}

export async function createHarnessSettingsExtension({
  harnessId,
  env = process.env,
  kitRoot = KIT_ROOT,
  checkAcl = true,
} = {}) {
  const id = String(harnessId || '').trim().toLowerCase();
  if (id !== 'antigravity') return null;
  return {
    title: 'Antigravity',
    version() {
      return readAntigravityPluginState({ env }).hostVersion;
    },
    items() {
      const st = readAntigravityPluginState({ env });
      return [
        {
          id: 'antigravityPreferExternalBrowser',
          section: 'browser',
          type: 'boolean',
          label: '在 Antigravity 中优先使用外部本地浏览器 (Edge / Chrome)',
          labelEn: 'Prefer external local browser (Edge / Chrome) in Antigravity',
          description: '开启后，Antigravity 访问和操作网页时将优先通过本机已连接的 Edge / Chrome 扩展通道并自动复用登录态，不再默认切去内置浏览器；关闭后即恢复默认内置浏览器行为。',
          descriptionEn: 'When enabled, Antigravity prefers your connected external Edge / Chrome extension channel for live web tasks instead of the built-in browser; turn off to restore default behavior.',
          badge: st.installed && st.consistent ? '推荐 · 下一轮/新对话生效' : (st.error ? '检测到冲突/需排查' : '开启时自动安装本地插件'),
          badgeEn: st.installed && st.consistent ? 'Recommended · Next turn / new chat' : (st.error ? 'Conflict / inspect needed' : 'Auto-installs local plugin'),
          value: Boolean(st.installed && st.consistent && st.preferExternalBrowser),
        },
      ];
    },
    async preflight(patch, { expectedVersion } = {}) {
      if (!patch || typeof patch !== 'object' || !Object.hasOwn(patch, 'antigravityPreferExternalBrowser')) {
        return { ok: true };
      }
      await installAntigravityPlugin({
        env,
        kitRoot,
        preferExternalBrowser: Boolean(patch.antigravityPreferExternalBrowser),
        expectedVersion,
        dryRun: true,
        checkAcl,
      });
      return { ok: true };
    },
    async apply(patch, { expectedVersion } = {}) {
      if (!patch || typeof patch !== 'object' || !Object.hasOwn(patch, 'antigravityPreferExternalBrowser')) {
        return { applied: [], message: '' };
      }
      const next = Boolean(patch.antigravityPreferExternalBrowser);
      const res = await installAntigravityPlugin({
        env,
        kitRoot,
        preferExternalBrowser: next,
        expectedVersion,
        checkAcl,
      });
      return {
        applied: ['antigravityPreferExternalBrowser'],
        hostVersion: res.hostVersion,
        message: next
          ? '已开启 Antigravity 优先使用外部本地浏览器（已同步到本地插件 wincu-antigravity，新对话或重载插件后生效）。'
          : '已关闭优先外部本地浏览器规则，Antigravity 将恢复默认内置浏览器行为。',
      };
    },
  };
}

export function buildHarnessEntry(spec, { nodeExe = process.execPath, serverScript, toolMode, dataDir, validateExplicitDataDir } = {}) {
  if (!serverScript) {
    throw makeError('SERVER_SCRIPT_REQUIRED', 'A resolved absolute mcp/server.mjs path is required.');
  }
  const absNode = path.resolve(nodeExe);
  const absServer = path.resolve(serverScript);
  const envMap = buildServerEnv(spec.id, { toolMode, dataDir, validateExplicitDataDir });
  switch (spec.schema) {
    case 'mcpServers':
      return {
        containerKey: 'mcpServers',
        entry: {
          command: absNode,
          args: [absServer],
          env: envMap,
        },
      };
    case 'mcpServers_stdio':
      return {
        containerKey: 'mcpServers',
        entry: {
          type: 'stdio',
          command: absNode,
          args: [absServer],
          env: envMap,
        },
      };
    case 'openclaw_mcp_servers':
      return {
        containerKey: 'mcp.servers',
        entry: {
          command: absNode,
          args: [absServer],
          env: envMap,
        },
      };
    case 'servers':
      return {
        containerKey: 'servers',
        entry: {
          type: 'stdio',
          command: absNode,
          args: [absServer],
          env: envMap,
        },
      };
    case 'opencode_mcp':
    case 'kilo_mcp':
      return {
        containerKey: 'mcp',
        entry: {
          type: 'local',
          command: [absNode, absServer],
          environment: envMap,
          enabled: true,
        },
      };
    case 'codex_toml':
      return {
        containerKey: 'mcp_servers',
        entry: {
          command: absNode,
          args: [absServer],
          env: envMap,
        },
      };
    case 'goose_yaml':
      return {
        containerKey: 'extensions',
        entry: {
          type: 'stdio',
          name: 'Windows Computer Use',
          cmd: absNode,
          args: [absServer],
          envs: envMap,
          enabled: true,
        },
      };
    case 'hermes_yaml':
      return {
        containerKey: 'mcp_servers',
        entry: {
          command: absNode,
          args: [absServer],
          env: envMap,
          enabled: true,
        },
      };
    default:
      throw makeError('UNSUPPORTED_SCHEMA', `Unsupported schema "${spec.schema}".`);
  }
}

function escapeTomlString(str) {
  return '"' + String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\t/g, '\\t') + '"';
}

function escapeYamlString(str) {
  return '"' + String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\t/g, '\\t') + '"';
}

export function generateHarnessSnippet(spec, options = {}) {
  const serverName = normalizeServerName(options.serverName);
  const { containerKey, entry } = buildHarnessEntry(spec, options);
  if (spec.schema === 'codex_toml') {
    const safeTable = /^[A-Za-z0-9_-]+$/.test(serverName) ? serverName : escapeTomlString(serverName);
    const envLines = Object.entries(entry.env).map(([k, v]) => `${k} = ${escapeTomlString(v)}`);
    return [
      `[mcp_servers.${safeTable}]`,
      `command = ${escapeTomlString(entry.command)}`,
      `args = [${entry.args.map(escapeTomlString).join(', ')}]`,
      '',
      `[mcp_servers.${safeTable}.env]`,
      ...envLines,
    ].join('\n') + '\n';
  }
  if (spec.schema === 'goose_yaml') {
    const envLines = Object.entries(entry.envs).map(([k, v]) => `      ${k}: ${escapeYamlString(v)}`);
    return [
      'extensions:',
      `  ${serverName}:`,
      `    type: ${entry.type}`,
      `    name: ${escapeYamlString(entry.name)}`,
      `    cmd: ${escapeYamlString(entry.cmd)}`,
      '    args:',
      ...entry.args.map(a => `      - ${escapeYamlString(a)}`),
      '    envs:',
      ...envLines,
      '    enabled: true',
    ].join('\n') + '\n';
  }
  if (spec.schema === 'hermes_yaml') {
    const envLines = Object.entries(entry.env).map(([k, v]) => `      ${k}: ${escapeYamlString(v)}`);
    return [
      'mcp_servers:',
      `  ${serverName}:`,
      `    command: ${escapeYamlString(entry.command)}`,
      '    args:',
      ...entry.args.map(a => `      - ${escapeYamlString(a)}`),
      '    env:',
      ...envLines,
      '    enabled: true',
    ].join('\n') + '\n';
  }
  if (spec.schema === 'openclaw_mcp_servers') {
    return JSON.stringify({ mcp: { servers: { [serverName]: entry } } }, null, 2) + '\n';
  }
  return JSON.stringify({ [containerKey]: { [serverName]: entry } }, null, 2) + '\n';
}

function assertLosslessJsonNumber(rawNum, parsedNum) {
  if (!Number.isFinite(parsedNum)) {
    throw makeError('JSON_PRECISION_LOSS', `JSON number "${rawNum}" cannot round-trip losslessly in IEEE-754.`);
  }
  if (/^-?(?:0|[1-9]\d*)$/.test(rawNum)) {
    const normalizedRaw = rawNum === '-0' ? '0' : rawNum;
    if (!Number.isSafeInteger(parsedNum) || String(parsedNum) !== normalizedRaw) {
      throw makeError('JSON_PRECISION_LOSS', `Large integer "${rawNum}" exceeds JS safe integer precision; refusing lossy rewrite.`);
    }
    return;
  }
  // Check non-integer numbers for subnormal/underflow (< 2^-1022) or > 15 significant digits (IEEE-754 precision loss).
  const mantissa = rawNum.replace(/^-/, '').split(/[eE]/)[0].replace('.', '').replace(/^0+/, '').replace(/0+$/, '');
  if ((mantissa.length > 0 && Math.abs(parsedNum) < 2 ** -1022) || mantissa.length > 15) {
    throw makeError('JSON_PRECISION_LOSS', `High-precision number "${rawNum}" may lose precision on JSON round-trip; refusing lossy rewrite.`);
  }
}

// Strict JSON scanner: rejects comments (// or /* */), trailing commas, duplicate keys
// at EVERY object depth, and numbers that cannot round-trip losslessly in JavaScript.
export function parseStrictJsonNoDuplicates(text) {
  let i = 0;
  const n = text.length;
  const skipWs = () => {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0A || c === 0x0D) { i++; continue; }
      if (c === 0x2F && i + 1 < n && (text.charCodeAt(i + 1) === 0x2F || text.charCodeAt(i + 1) === 0x2A)) {
        throw makeError('JSON_COMMENTS_UNSUPPORTED', 'Comments detected in JSON/JSONC file; refusing lossy auto-write.');
      }
      break;
    }
  };
  const parseString = () => {
    const start = i;
    if (text[i] !== '"') throw makeError('JSON_SYNTAX_ERROR', `Expected '"' at offset ${i}.`);
    i++;
    while (i < n) {
      const ch = text[i++];
      if (ch === '"') return JSON.parse(text.slice(start, i));
      if (ch === '\\') {
        if (i >= n) throw makeError('JSON_SYNTAX_ERROR', 'Unterminated escape sequence.');
        const esc = text[i++];
        if (esc === 'u') {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i, i + 4))) {
            throw makeError('JSON_SYNTAX_ERROR', 'Invalid Unicode escape sequence.');
          }
          i += 4;
        }
      } else if (ch.charCodeAt(0) < 0x20) {
        throw makeError('JSON_SYNTAX_ERROR', 'Unescaped control character in string.');
      }
    }
    throw makeError('JSON_SYNTAX_ERROR', 'Unterminated JSON string.');
  };
  const parseValue = () => {
    skipWs();
    if (i >= n) throw makeError('JSON_SYNTAX_ERROR', 'Unexpected end of JSON input.');
    const ch = text[i];
    if (ch === '{') {
      i++;
      const obj = Object.create(null);
      const seen = new Set();
      skipWs();
      if (text[i] === '}') { i++; return obj; }
      while (true) {
        skipWs();
        if (text[i] === '}') throw makeError('JSON_SYNTAX_ERROR', 'Trailing comma in JSON object.');
        const key = parseString();
        if (seen.has(key)) {
          throw makeError('JSON_DUPLICATE_KEY', `Duplicate JSON key "${key}" detected; refusing ambiguous rewrite.`);
        }
        seen.add(key);
        skipWs();
        if (text[i] !== ':') throw makeError('JSON_SYNTAX_ERROR', `Expected ':' after key "${key}".`);
        i++;
        const val = parseValue();
        Object.defineProperty(obj, key, { value: val, enumerable: true, writable: true, configurable: true });
        skipWs();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') { i++; return obj; }
        throw makeError('JSON_SYNTAX_ERROR', `Expected ',' or '}' at offset ${i}.`);
      }
    }
    if (ch === '[') {
      i++;
      const arr = [];
      skipWs();
      if (text[i] === ']') { i++; return arr; }
      while (true) {
        skipWs();
        if (text[i] === ']') throw makeError('JSON_SYNTAX_ERROR', 'Trailing comma in JSON array.');
        arr.push(parseValue());
        skipWs();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; return arr; }
        throw makeError('JSON_SYNTAX_ERROR', `Expected ',' or ']' at offset ${i}.`);
      }
    }
    if (ch === '"') return parseString();
    if (ch === 't' && text.startsWith('true', i)) { i += 4; return true; }
    if (ch === 'f' && text.startsWith('false', i)) { i += 5; return false; }
    if (ch === 'n' && text.startsWith('null', i)) { i += 4; return null; }
    const numMatch = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i));
    if (numMatch) {
      i += numMatch[0].length;
      const num = Number(numMatch[0]);
      assertLosslessJsonNumber(numMatch[0], num);
      return num;
    }
    throw makeError('JSON_SYNTAX_ERROR', `Unexpected token "${ch}" at offset ${i}.`);
  };
  const value = parseValue();
  skipWs();
  if (i !== n) throw makeError('JSON_SYNTAX_ERROR', `Trailing characters at offset ${i}.`);
  return value;
}

function detectFormatStyle(buf) {
  const hasBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
  const body = hasBom ? buf.subarray(3) : buf;
  let text;
  try {
    text = STRICT_UTF8_DECODER.decode(body);
  } catch {
    throw makeError('INVALID_UTF8', 'Config file contains invalid UTF-8 bytes; refusing lossy rewrite.');
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const indentMatch = /\r?\n([ \t]+)"/.exec(text);
  const indent = indentMatch ? indentMatch[1] : '  ';
  const endsWithNewline = text.length === 0 || text.endsWith('\n');
  return { hasBom, text, eol, indent, endsWithNewline };
}

function serializeWithStyle(obj, style) {
  let out = JSON.stringify(obj, null, style.indent);
  if (style.eol === '\r\n') out = out.replace(/\n/g, '\r\n');
  if (style.endsWithNewline) out += style.eol;
  const bodyBuf = Buffer.from(out, 'utf8');
  return style.hasBom ? Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), bodyBuf]) : bodyBuf;
}

function canonicalEntryHash(entry) {
  const canonical = value => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
    }
    return value;
  };
  return createHash('sha256').update(JSON.stringify(canonical(entry))).digest('hex');
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function assertSafeTargetFile(filePath, { requireExist = false, assertNoReparsePointsOnPrefix = null } = {}) {
  const resolved = path.resolve(filePath);
  const parent = path.dirname(resolved);
  if (typeof assertNoReparsePointsOnPrefix === 'function') {
    assertNoReparsePointsOnPrefix(parent);
  }
  const st = lstatSync(resolved, { throwIfNoEntry: false });
  if (!st) {
    if (requireExist) throw makeError('CONFIG_NOT_FOUND', `Config file does not exist: ${resolved}`);
    return null;
  }
  if (st.isSymbolicLink()) {
    throw makeError('UNSAFE_TARGET_FILE', `Refusing to modify symlink or junction: ${resolved}`);
  }
  if (!st.isFile()) {
    throw makeError('UNSAFE_TARGET_FILE', `Target path is not a regular file: ${resolved}`);
  }
  if (st.nlink > 1) {
    throw makeError('UNSAFE_TARGET_HARDLINK', `Refusing to modify file with multiple hard links (nlink=${st.nlink}): ${resolved}`);
  }
  if (st.size > MAX_CONFIG_BYTES) {
    throw makeError('CONFIG_TOO_LARGE', `Target config exceeds ${MAX_CONFIG_BYTES} bytes.`);
  }
  return st;
}

// Strict manifest reader: missing file -> empty manifest; corrupt/unreadable file -> FAIL CLOSED!
function readManifestStrict(env = process.env, assertNoReparsePointsOnPrefix = null) {
  const file = installerManifestPath(env);
  const st = assertSafeTargetFile(file, { assertNoReparsePointsOnPrefix });
  if (!st) return { schemaVersion: 1, entries: {} };
  let parsed;
  try {
    const raw = STRICT_UTF8_DECODER.decode(readFileSync(file));
    parsed = JSON.parse(raw);
  } catch (err) {
    throw makeError('INSTALLER_MANIFEST_CORRUPT', `Installer manifest is unreadable or corrupt (${err.message}); refusing to overwrite.`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
    throw makeError('INSTALLER_MANIFEST_CORRUPT', 'Installer manifest has an invalid structure; refusing to overwrite.');
  }
  return parsed;
}

function readManifestBestEffort(env = process.env) {
  try {
    return readManifestStrict(env);
  } catch {
    return { schemaVersion: 1, entries: {}, corrupt: true };
  }
}

function writeManifest(runtime, manifest, { env = process.env, checkAcl = true } = {}) {
  const { assertNoReparsePointsOnPrefix, assertPrivateDataRootAcl } = runtime.api;
  const file = installerManifestPath(env);
  const dir = path.dirname(file);
  assertNoReparsePointsOnPrefix(dir);
  mkdirSync(dir, { recursive: true });
  assertNoReparsePointsOnPrefix(dir);
  if (checkAcl && process.platform === 'win32') assertPrivateDataRootAcl(dir);
  assertSafeTargetFile(file, { assertNoReparsePointsOnPrefix });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
  } finally {
    try { rmSync(tmp, { force: true }); } catch { }
  }
}

function writePrivateBackup(runtime, harnessId, rawBuf, { env = process.env, checkAcl = true } = {}) {
  const { assertNoReparsePointsOnPrefix, assertPrivateDataRootAcl } = runtime.api;
  const dir = installerBackupDir(harnessId, env);
  assertNoReparsePointsOnPrefix(dir);
  mkdirSync(dir, { recursive: true });
  assertNoReparsePointsOnPrefix(dir);
  if (checkAcl && process.platform === 'win32') assertPrivateDataRootAcl(dir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupFile = path.join(dir, `${stamp}-${randomBytes(4).toString('hex')}.bak`);
  writeFileSync(backupFile, rawBuf, { mode: 0o600, flag: 'wx' });
  try {
    const files = readdirSync(dir)
      .filter(name => name.endsWith('.bak'))
      .map(name => ({ name, full: path.join(dir, name), mtime: statSync(path.join(dir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const stale of files.slice(MAX_BACKUPS_PER_HARNESS)) {
      try { rmSync(stale.full, { force: true }); } catch { }
    }
  } catch { }
  return backupFile;
}

function manifestKey(harnessId, configPath, serverName) {
  return `${harnessId}::${path.resolve(configPath).toLowerCase()}::${serverName}`;
}

export function detectHarnesses({ env = process.env } = {}) {
  const manifest = readManifestBestEffort(env);
  return HARNESS_REGISTRY.map(spec => {
    const configPath = spec.configPath(env);
    const configExists = existsSync(configPath);
    const detected = configExists || spec.detectDirs(env).some(dir => existsSync(dir));
    const mKey = manifestKey(spec.id, configPath, DEFAULT_SERVER_NAME);
    const tracked = Boolean(manifest.entries[mKey]);
    return {
      id: spec.id,
      name: spec.name,
      format: spec.format,
      scope: spec.scope,
      schema: spec.schema,
      capabilities: spec.capabilities,
      detected,
      configExists,
      trackedByInstaller: tracked,
      mode: spec.capabilities.safeAutoWrite ? 'safe_auto_write' : 'snippet_only',
    };
  });
}

function resolveSafeCliExecutable(binName, env = process.env) {
  const cwdLower = path.resolve(process.cwd()).toLowerCase();
  const pathEnv = env.PATH || env.Path || '';
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.trim();
    if (!path.isAbsolute(dir)) continue;
    const absDir = path.resolve(dir);
    if (absDir.toLowerCase() === cwdLower) continue;
    for (const ext of exts) {
      const candidate = path.join(absDir, binName + ext);
      if (existsSync(candidate)) {
        const st = lstatSync(candidate, { throwIfNoEntry: false });
        if (st?.isFile()) return candidate;
      }
    }
  }
  return null;
}

export function resolveSafeCliInvocation(cliExe, cliArgs) {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(cliExe)) {
    // Node.js 20.12+/22+/24 refuses execFileSync on .cmd/.bat without a shell (CVE-2024-27980 EINVAL).
    // Safely unwrap ONLY standard npm .cmd shims directly to node.exe + physical local JS entry (zero shell execution).
    try {
      const content = readFileSync(cliExe, 'utf8');
      const m = /"%_prog%"\s+"%dp0%\\([^"\r\n]+\.(?:m?c?js))"\s+%\*/i.exec(content);
      if (m && /\.cmd$/i.test(cliExe)) {
        const baseDir = path.dirname(path.resolve(cliExe));
        const targetJs = path.resolve(baseDir, m[1]);
        const rel = path.relative(baseDir, targetJs);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && lstatSync(targetJs, { throwIfNoEntry: false })?.isFile()) {
          const physical = path.relative(realpathSync.native(baseDir), realpathSync.native(targetJs));
          if (!physical || physical.startsWith('..') || path.isAbsolute(physical)) {
            throw new Error('Shim target resolves outside npm bin directory');
          }
          return { command: process.execPath, args: [targetJs, ...cliArgs] };
        }
      }
    } catch { }
    throw makeError('UNSUPPORTED_CLI_SHIM', `Refusing shell execution of non-npm batch shim "${cliExe}". Run the official CLI directly or paste the generated snippet.`);
  }
  return { command: cliExe, args: cliArgs };
}

const SNIPPET_FALLBACK_CODES = new Set(['JSON_COMMENTS_UNSUPPORTED', 'JSON_PRECISION_LOSS', 'INVALID_UTF8']);

export async function installHarness(harnessId, options = {}) {
  const runtime = await resolveRuntime({ kitRoot: options.kitRoot, useCache: !options.kitRoot });
  const env = options.env || process.env;
  const spec = getHarnessSpec(harnessId);
  const serverName = normalizeServerName(options.serverName);
  const nodeExe = path.resolve(options.nodeExe || process.execPath);
  const serverScript = path.resolve(options.serverScript || runtime.serverEntry);
  const dryRun = Boolean(options.dryRun);
  const force = Boolean(options.force);
  const useCli = Boolean(options.useCli);
  const allowEphemeral = Boolean(options.allowEphemeral);
  const checkAcl = options.checkAcl !== false;
  const targetPath = options.configPath ? path.resolve(options.configPath) : spec.configPath(env);
  const ephemeralInfo = detectEphemeralServerPath(serverScript);
  const { validateExplicitDataDir, assertNoReparsePointsOnPrefix } = runtime.api;

  const entryOpts = {
    nodeExe,
    serverScript,
    toolMode: options.toolMode,
    dataDir: options.dataDir,
    validateExplicitDataDir,
  };
  const { containerKey, entry } = buildHarnessEntry(spec, entryOpts);
  const snippet = generateHarnessSnippet(spec, { ...entryOpts, serverName });

  if (useCli && spec.officialCli) {
    if (ephemeralInfo && !allowEphemeral) {
      throw makeError('EPHEMERAL_SERVER_PATH', `Refusing to register server inside ${ephemeralInfo.label}. ${ephemeralInfo.guidance} Pass --allow-ephemeral only if intentional.`);
    }
    const cliExe = options.cliExecutable || resolveSafeCliExecutable(spec.officialCli.bin, env);
    if (!cliExe) {
      throw makeError('OFFICIAL_CLI_NOT_FOUND', `Official CLI "${spec.officialCli.bin}" not found in system PATH.`);
    }
    const cliArgs = spec.officialCli.addArgs(
      serverName,
      nodeExe,
      serverScript,
      buildServerEnv(spec.id, { toolMode: options.toolMode, dataDir: options.dataDir, validateExplicitDataDir }),
    );
    const invocation = resolveSafeCliInvocation(cliExe, cliArgs);
    if (dryRun) {
      return {
        ok: true,
        harnessId: spec.id,
        mode: 'official_cli',
        dryRun: true,
        kitVersion: runtime.kitVersion,
        runtimeVersion: runtime.runtimeVersion,
        runtimeApiVersion: runtime.runtimeApiVersion,
        command: [invocation.command, ...invocation.args],
        changedKeys: [`${containerKey}.${serverName}`],
        snippet,
      };
    }
    execFileSync(invocation.command, invocation.args, { env, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
    return {
      ok: true,
      harnessId: spec.id,
      mode: 'official_cli',
      dryRun: false,
      kitVersion: runtime.kitVersion,
      runtimeVersion: runtime.runtimeVersion,
      runtimeApiVersion: runtime.runtimeApiVersion,
      changedKeys: [`${containerKey}.${serverName}`],
      snippet,
    };
  }

  const isJsoncPath = targetPath.toLowerCase().endsWith('.jsonc');
  if (!spec.capabilities.safeAutoWrite || isJsoncPath) {
    return {
      ok: true,
      harnessId: spec.id,
      mode: 'snippet_only',
      written: false,
      dryRun,
      kitVersion: runtime.kitVersion,
      runtimeVersion: runtime.runtimeVersion,
      runtimeApiVersion: runtime.runtimeApiVersion,
      targetPath,
      reason: isJsoncPath
        ? 'JSONC files may contain comments that cannot be preserved losslessly; paste the generated snippet manually.'
        : spec.notes,
      changedKeys: [`${containerKey}.${serverName}`],
      ...(ephemeralInfo ? { ephemeralPathWarning: `Generated path points to ${ephemeralInfo.label}. ${ephemeralInfo.guidance}` } : {}),
      snippet,
    };
  }

  if (ephemeralInfo && !allowEphemeral) {
    throw makeError('EPHEMERAL_SERVER_PATH', `Refusing to write config pointing into ${ephemeralInfo.label}. ${ephemeralInfo.guidance} Pass --allow-ephemeral only if intentional.`);
  }

  const executeMerge = () => {
    const existingStat = assertSafeTargetFile(targetPath, { assertNoReparsePointsOnPrefix });
    const rawBefore = existingStat ? readFileSync(targetPath) : null;
    const fingerprintBefore = rawBefore ? sha256Buffer(rawBefore) : null;
    let style;
    let rootObj = {};
    try {
      style = rawBefore
        ? detectFormatStyle(rawBefore)
        : { hasBom: false, text: '', eol: '\n', indent: '  ', endsWithNewline: true };
      if (rawBefore && style.text.trim().length > 0) {
        rootObj = parseStrictJsonNoDuplicates(style.text);
      }
    } catch (err) {
      if (SNIPPET_FALLBACK_CODES.has(err.code)) {
        return {
          ok: true,
          harnessId: spec.id,
          mode: 'snippet_only',
          written: false,
          dryRun,
          kitVersion: runtime.kitVersion,
          runtimeVersion: runtime.runtimeVersion,
          runtimeApiVersion: runtime.runtimeApiVersion,
          targetPath,
          reason: err.message,
          changedKeys: [`${containerKey}.${serverName}`],
          snippet,
        };
      }
      throw err;
    }

    if (!rootObj || typeof rootObj !== 'object' || Array.isArray(rootObj)) {
      throw makeError('INVALID_CONFIG_ROOT', 'Config JSON root must be an object.');
    }

    const existingContainer = rootObj[containerKey];
    if (existingContainer !== undefined && (!existingContainer || typeof existingContainer !== 'object' || Array.isArray(existingContainer))) {
      throw makeError('INVALID_CONFIG_CONTAINER', `Config key "${containerKey}" must be a JSON object.`);
    }
    const container = existingContainer ? { ...existingContainer } : {};
    const manifest = readManifestStrict(env, assertNoReparsePointsOnPrefix);
    const mKey = manifestKey(spec.id, targetPath, serverName);
    const prevRecord = manifest.entries[mKey] || null;

    if (Object.hasOwn(container, serverName)) {
      const currentEntry = container[serverName];
      if (!prevRecord) {
        const conflict = makeError(
          'FOREIGN_ENTRY_CONFLICT',
          `Entry "${containerKey}.${serverName}" already exists and is not tracked by wcu-install; refusing to overwrite. Merge the snippet manually or choose a different --server-name.`,
        );
        conflict.snippet = snippet;
        throw conflict;
      }
      const currentHash = canonicalEntryHash(currentEntry);
      if (!force && currentHash !== prevRecord.entryHash) {
        const modified = makeError(
          'ENTRY_MODIFIED_BY_USER',
          `Managed entry "${containerKey}.${serverName}" was modified after installation; refusing to overwrite user changes without --force.`,
        );
        modified.snippet = snippet;
        throw modified;
      }
    }

    container[serverName] = entry;
    const nextRoot = { ...rootObj, [containerKey]: container };
    const nextBytes = serializeWithStyle(nextRoot, style);
    const changedKeys = [`${containerKey}.${serverName}`];

    if (dryRun) {
      return {
        ok: true,
        harnessId: spec.id,
        mode: 'safe_auto_write',
        written: false,
        dryRun: true,
        kitVersion: runtime.kitVersion,
        runtimeVersion: runtime.runtimeVersion,
        runtimeApiVersion: runtime.runtimeApiVersion,
        targetPath,
        changedKeys,
        preservedStyle: { bom: style.hasBom, eol: style.eol === '\r\n' ? 'CRLF' : 'LF' },
        snippet,
      };
    }

    const parentDir = path.dirname(targetPath);
    assertNoReparsePointsOnPrefix(parentDir);
    mkdirSync(parentDir, { recursive: true });
    assertNoReparsePointsOnPrefix(parentDir);

    const backupPath = rawBefore ? writePrivateBackup(runtime, spec.id, rawBefore, { env, checkAcl }) : null;
    const tmpFile = `${targetPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      writeFileSync(tmpFile, nextBytes, { mode: 0o600, flag: 'wx' });
      // Tight pre-rename fingerprint & symlink re-verification right before atomic replace.
      const checkStat = assertSafeTargetFile(targetPath, { assertNoReparsePointsOnPrefix });
      const currentFingerprint = checkStat ? sha256Buffer(readFileSync(targetPath)) : null;
      if (currentFingerprint !== fingerprintBefore) {
        throw makeError('CONCURRENT_MODIFICATION', 'Config file changed on disk while preparing update; aborted without overwriting.');
      }
      renameSync(tmpFile, targetPath);
    } finally {
      try { rmSync(tmpFile, { force: true }); } catch { }
    }

    // Post-write readback verification
    const verifiedBytes = readFileSync(targetPath);
    const verifiedStyle = detectFormatStyle(verifiedBytes);
    const verifiedObj = parseStrictJsonNoDuplicates(verifiedStyle.text);
    const verifiedEntry = verifiedObj?.[containerKey]?.[serverName];
    if (!verifiedEntry || canonicalEntryHash(verifiedEntry) !== canonicalEntryHash(entry)) {
      throw makeError('POST_WRITE_VERIFY_FAILED', 'Written config failed readback verification.');
    }

    manifest.entries[mKey] = {
      harnessId: spec.id,
      configPath: targetPath,
      containerKey,
      serverName,
      entryHash: canonicalEntryHash(entry),
      installedAt: new Date().toISOString(),
      packageVersion: runtime.runtimeVersion,
      kitVersion: runtime.kitVersion,
      runtimeApiVersion: runtime.runtimeApiVersion,
    };
    try {
      writeManifest(runtime, manifest, { env, checkAcl });
    } catch (manifestErr) {
      throw makeError(
        'INSTALLER_MANIFEST_WRITE_FAILED',
        `Config was updated at "${targetPath}"${backupPath ? ` (backup: "${backupPath}")` : ''}, but updating installer manifest failed: ${manifestErr.message}`,
      );
    }

    return {
      ok: true,
      harnessId: spec.id,
      mode: 'safe_auto_write',
      written: true,
      dryRun: false,
      kitVersion: runtime.kitVersion,
      runtimeVersion: runtime.runtimeVersion,
      runtimeApiVersion: runtime.runtimeApiVersion,
      targetPath,
      backupPath,
      changedKeys,
      preservedStyle: { bom: style.hasBom, eol: style.eol === '\r\n' ? 'CRLF' : 'LF' },
    };
  };

  // dryRun MUST perform zero disk writes (never creates lock or storage folder!)
  if (dryRun) return executeMerge();
  return withSafeInstallerLock(runtime, env, executeMerge, { checkAcl, waitMs: options.lockWaitMs ?? LOCK_TIMEOUT_MS });
}

export async function uninstallHarness(harnessId, options = {}) {
  const runtime = await resolveRuntime({ kitRoot: options.kitRoot, useCache: !options.kitRoot });
  const env = options.env || process.env;
  const spec = getHarnessSpec(harnessId);
  const serverName = normalizeServerName(options.serverName);
  const dryRun = Boolean(options.dryRun);
  const force = Boolean(options.force);
  const checkAcl = options.checkAcl !== false;
  const targetPath = options.configPath ? path.resolve(options.configPath) : spec.configPath(env);
  const { assertNoReparsePointsOnPrefix } = runtime.api;

  const executeUninstall = () => {
    const manifest = readManifestStrict(env, assertNoReparsePointsOnPrefix);
    const mKey = manifestKey(spec.id, targetPath, serverName);
    const record = manifest.entries[mKey];

    if (!record) {
      throw makeError(
        'NOT_MANAGED_BY_INSTALLER',
        `No installer manifest entry found for "${spec.id}" (${serverName}); refusing to modify unmanaged config.`,
      );
    }

    assertSafeTargetFile(targetPath, { requireExist: true, assertNoReparsePointsOnPrefix });
    const rawBefore = readFileSync(targetPath);
    const fingerprintBefore = sha256Buffer(rawBefore);
    const style = detectFormatStyle(rawBefore);
    const rootObj = parseStrictJsonNoDuplicates(style.text);
    const container = rootObj?.[record.containerKey];
    if (!container || typeof container !== 'object' || !Object.hasOwn(container, serverName)) {
      if (!dryRun) {
        delete manifest.entries[mKey];
        writeManifest(runtime, manifest, { env, checkAcl });
      }
      return { ok: true, harnessId: spec.id, removed: false, dryRun, reason: 'already_absent', targetPath };
    }

    const currentHash = canonicalEntryHash(container[serverName]);
    if (!force && currentHash !== record.entryHash) {
      throw makeError(
        'ENTRY_MODIFIED_BY_USER',
        `Entry "${record.containerKey}.${serverName}" was modified after installation; refusing to delete without --force.`,
      );
    }

    const nextContainer = { ...container };
    delete nextContainer[serverName];
    const nextRoot = { ...rootObj, [record.containerKey]: nextContainer };
    const nextBytes = serializeWithStyle(nextRoot, style);

    if (dryRun) {
      return {
        ok: true,
        harnessId: spec.id,
        removed: false,
        dryRun: true,
        targetPath,
        changedKeys: [`${record.containerKey}.${serverName}`],
      };
    }

    const backupPath = writePrivateBackup(runtime, spec.id, rawBefore, { env, checkAcl });
    const tmpFile = `${targetPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      writeFileSync(tmpFile, nextBytes, { mode: 0o600, flag: 'wx' });
      const checkStat = assertSafeTargetFile(targetPath, { requireExist: true, assertNoReparsePointsOnPrefix });
      const currentFingerprint = checkStat ? sha256Buffer(readFileSync(targetPath)) : null;
      if (currentFingerprint !== fingerprintBefore) {
        throw makeError('CONCURRENT_MODIFICATION', 'Config file changed on disk while uninstalling; aborted.');
      }
      renameSync(tmpFile, targetPath);
    } finally {
      try { rmSync(tmpFile, { force: true }); } catch { }
    }

    delete manifest.entries[mKey];
    try {
      writeManifest(runtime, manifest, { env, checkAcl });
    } catch (manifestErr) {
      throw makeError(
        'INSTALLER_MANIFEST_WRITE_FAILED',
        `Entry was removed from "${targetPath}" (backup: "${backupPath}"), but updating installer manifest failed: ${manifestErr.message}`,
      );
    }

    return {
      ok: true,
      harnessId: spec.id,
      removed: true,
      dryRun: false,
      targetPath,
      backupPath,
      changedKeys: [`${record.containerKey}.${serverName}`],
    };
  };

  if (dryRun) return executeUninstall();
  return withSafeInstallerLock(runtime, env, executeUninstall, { checkAcl, waitMs: options.lockWaitMs ?? LOCK_TIMEOUT_MS });
}

// Redacted doctor: reports existence, separate kit/runtime versions, DLL presence, and redacted errors ONLY.
export async function runInstallerDoctor({ env = process.env, kitRoot = KIT_ROOT } = {}) {
  const kitVersion = getKitVersion(kitRoot);
  const checks = [];
  const nodeMajor = Number(process.versions.node.split('.')[0]) || 0;
  checks.push({
    id: 'node_runtime',
    ok: nodeMajor >= 22,
    version: process.versions.node,
    required: '>=22',
  });

  let runtime = null;
  let runtimeErr = null;
  try {
    runtime = await resolveRuntime({ kitRoot, useCache: kitRoot === KIT_ROOT });
  } catch (err) {
    runtimeErr = err;
  }

  const redact = runtime?.api?.makeRedactor
    ? runtime.api.makeRedactor()
    : (text => String(text ?? '')
        .replace(/[A-Za-z]:\\Users\\[^\\\s"'<>]+/gi, '<USER_DIR>')
        .replace(/\/(?:Users|home)\/[^/\s"'<>]+/g, '<USER_DIR>'));

  checks.push({
    id: 'runtime_package',
    ok: Boolean(runtime),
    kitVersion,
    runtimeVersion: runtime?.runtimeVersion ?? null,
    runtimeApiVersion: runtime?.runtimeApiVersion ?? null,
    ...(runtimeErr ? {
      code: runtimeErr.code || 'RUNTIME_NOT_FOUND',
      error: redact(runtimeErr.message),
      fixCommand: runtimeErr.fixCommand || GLOBAL_INSTALL_CMD,
    } : {}),
  });

  const serverEntry = runtime?.serverEntry ?? null;
  checks.push({
    id: 'server_entry',
    ok: Boolean(serverEntry && existsSync(serverEntry)),
    packageVersion: runtime?.runtimeVersion ?? null,
  });

  const ephemeralRun = serverEntry ? detectEphemeralServerPath(serverEntry) : null;
  checks.push({
    id: 'install_stability',
    ok: !ephemeralRun,
    installKind: ephemeralRun ? ephemeralRun.kind : (runtime ? 'stable' : 'unresolved'),
    ...(ephemeralRun ? { warning: ephemeralRun.guidance } : {}),
  });

  const expectedDlls = ['wcu-native-netfx.dll', 'wcu-ocr-netfx.dll', 'wcu-clipboard-netfx.dll', 'wcu-takeover-netfx.dll'];
  const presentDlls = runtime
    ? expectedDlls.filter(name => existsSync(path.join(runtime.runtimeRoot, 'scripts', 'native', name)))
    : [];
  checks.push({
    id: 'native_helpers',
    ok: presentDlls.length === expectedDlls.length,
    presentCount: presentDlls.length,
    expectedCount: expectedDlls.length,
  });

  let manifestOk = true;
  let manifestError = null;
  try {
    readManifestStrict(env, runtime?.api?.assertNoReparsePointsOnPrefix ?? null);
  } catch (err) {
    manifestOk = false;
    manifestError = redact(err.message);
  }
  checks.push({
    id: 'installer_manifest',
    ok: manifestOk,
    ...(manifestError ? { error: manifestError } : {}),
  });

  let sharedExtOk = false;
  let sharedExtError = null;
  if (runtime?.api?.sharedExtensionDataPath) {
    try {
      const extBase = runtime.api.sharedExtensionDataPath(env);
      sharedExtOk = existsSync(path.join(extBase, 'browser-host', 'com.dsh.computer_use.json'))
        || existsSync(path.join(extBase, 'browser-host', 'host-config.json'))
        || existsSync(path.join(extBase, 'browser-host', 'secret'))
        || existsSync(path.join(extBase, 'browser-extension', 'manifest.json'))
        || existsSync(path.join(extBase, 'browser-host', 'host-manifest.json'))
        || existsSync(path.join(extBase, 'extension', 'manifest.json'));
    } catch (err) {
      sharedExtError = redact(err.message);
    }
  }
  checks.push({
    id: 'shared_extension_host',
    ok: sharedExtOk,
    note: runtime ? (sharedExtOk ? 'present' : 'not_installed_yet') : 'runtime_missing',
    ...(sharedExtError ? { error: sharedExtError } : {}),
  });

  const harnesses = detectHarnesses({ env }).map(h => ({
    id: h.id,
    name: h.name,
    format: h.format,
    mode: h.mode,
    detected: h.detected,
    configExists: h.configExists,
    trackedByInstaller: h.trackedByInstaller,
  }));

  return {
    ok: checks.filter(c => c.id !== 'shared_extension_host' && c.id !== 'install_stability').every(c => c.ok),
    kitVersion,
    runtimeVersion: runtime?.runtimeVersion ?? null,
    runtimeApiVersion: runtime?.runtimeApiVersion ?? null,
    packageVersion: runtime?.runtimeVersion ?? null,
    platform: process.platform,
    checks,
    harnesses,
  };
}

function parseCliArgs(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (['--dry-run', '--json', '--force', '--use-cli', '--allow-ephemeral', '--no-open', '--manual-pair', '--help', '-h'].includes(a)) {
      flags[a.replace(/^-+/, '')] = true;
    } else if (['--tool-mode', '--config-path', '--data-dir', '--server-name', '--prefer-external-browser', '--harness', '--idle-seconds'].includes(a)) {
      if (i + 1 >= argv.length) throw makeError('INVALID_ARGS', `Missing value for ${a}`);
      flags[a.slice(2)] = argv[++i];
    } else if (a.startsWith('-')) {
      throw makeError('INVALID_ARGS', `Unknown option "${a}"`);
    } else {
      args.push(a);
    }
  }
  return { args, flags };
}

function parseOnOffFlag(raw, defaultValue = true) {
  if (raw === undefined || raw === null || raw === '') return defaultValue;
  const low = String(raw).trim().toLowerCase();
  if (['on', 'true', '1', 'yes', 'enable', 'enabled'].includes(low)) return true;
  if (['off', 'false', '0', 'no', 'disable', 'disabled'].includes(low)) return false;
  throw makeError('INVALID_ARGS', `Expected on/off (or true/false), got "${raw}".`);
}

function printUsage() {
  process.stdout.write([
    `wcu-install (kit v${getKitVersion()}) — Optional multi-client MCP setup kit for ${RUNTIME_PACKAGE_NAME} (${HARNESS_REGISTRY.length} harnesses)`,
    '',
    'Install both packages in the same global npm prefix (Node 22+):',
    `  ${GLOBAL_INSTALL_CMD}`,
    '',
    'Usage:',
    '  wcu-install list [--json]',
    '  wcu-install detect [--json]',
    '  wcu-install install <harness-id> [--dry-run] [--force] [--allow-ephemeral] [--tool-mode full|lite|lazy] [--config-path <path>] [--data-dir <path>] [--server-name <name>] [--use-cli] [--json]',
    '  wcu-install uninstall <harness-id> [--dry-run] [--config-path <path>] [--server-name <name>] [--force] [--json]',
    '  wcu-install plugin antigravity [--prefer-external-browser on|off] [--dry-run] [--force] [--json]',
    '  wcu-install settings [harness-id] [--idle-seconds <n>] [--no-open] [--manual-pair]',
    '  wcu-install skill <harness-id> [--json]',
    '  wcu-install doctor [--json]',
    '  wcu-install check-update [--json]',
    '',
    `Harnesses: ${HARNESS_REGISTRY.map(h => h.id).join(', ')}`,
    '',
  ].join('\n'));
}

export async function runCli(argv = process.argv.slice(2)) {
  const { args, flags } = parseCliArgs(argv);
  const cmd = args[0];
  if (!cmd || flags.help || flags.h) {
    printUsage();
    return 0;
  }
  if (cmd === 'list') {
    const rows = HARNESS_REGISTRY.map(h => ({
      id: h.id,
      name: h.name,
      format: h.format,
      scope: h.scope,
      mode: h.capabilities.safeAutoWrite ? 'safe_auto_write' : 'snippet_only',
      capabilities: h.capabilities,
      notes: h.notes,
    }));
    if (flags.json) process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
    else {
      for (const r of rows) {
        process.stdout.write(`${r.id.padEnd(16)} ${r.format.padEnd(6)} ${r.mode.padEnd(16)} ${r.name}\n`);
      }
    }
    return 0;
  }
  if (cmd === 'detect') {
    const rows = detectHarnesses();
    if (flags.json) process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
    else {
      for (const r of rows) {
        process.stdout.write(`${r.detected ? '[found]  ' : '[absent] '} ${r.id.padEnd(16)} ${r.mode.padEnd(16)} ${r.trackedByInstaller ? '(installed)' : ''}\n`);
      }
    }
    return 0;
  }
  if (cmd === 'install') {
    const id = args[1];
    if (!id) throw makeError('INVALID_ARGS', 'Usage: wcu-install install <harness-id>');
    const res = await installHarness(id, {
      dryRun: Boolean(flags['dry-run']),
      force: Boolean(flags.force),
      allowEphemeral: Boolean(flags['allow-ephemeral']),
      toolMode: flags['tool-mode'],
      configPath: flags['config-path'],
      dataDir: flags['data-dir'],
      serverName: flags['server-name'],
      useCli: Boolean(flags['use-cli']),
    });
    if (flags.json) process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    else if (res.mode === 'snippet_only') {
      if (res.ephemeralPathWarning) process.stdout.write(`[warn] ${res.ephemeralPathWarning}\n`);
      process.stdout.write(`[snippet_only] ${res.harnessId}${res.targetPath ? ` (target: ${res.targetPath})` : ''}: ${res.reason}\n\n${res.snippet}`);
    } else if (res.dryRun) {
      process.stdout.write(`[dry-run] ${res.harnessId} (${res.mode})${res.targetPath ? ` target: ${res.targetPath} |` : ''} would update: ${res.changedKeys.join(', ')}\n`);
    } else {
      process.stdout.write(`[installed] ${res.harnessId} (${res.mode})${res.targetPath ? ` target: ${res.targetPath} |` : ''} updated: ${res.changedKeys.join(', ')}\n`);
    }
    return 0;
  }
  if (cmd === 'uninstall') {
    const id = args[1];
    if (!id) throw makeError('INVALID_ARGS', 'Usage: wcu-install uninstall <harness-id>');
    const res = await uninstallHarness(id, {
      dryRun: Boolean(flags['dry-run']),
      configPath: flags['config-path'],
      serverName: flags['server-name'],
      force: Boolean(flags.force),
    });
    if (flags.json) process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    else process.stdout.write(`[${res.dryRun ? 'dry-run' : (res.removed ? 'removed' : 'unchanged')}] ${res.harnessId}${res.targetPath ? ` target: ${res.targetPath}` : ''}${res.changedKeys?.length ? ` | keys: ${res.changedKeys.join(', ')}` : ''}\n`);
    return 0;
  }
  if (cmd === 'plugin') {
    const id = String(args[1] || '').trim().toLowerCase();
    if (id !== 'antigravity') {
      throw makeError('INVALID_ARGS', 'Usage: wcu-install plugin antigravity [--prefer-external-browser on|off] [--dry-run] [--force] [--json]');
    }
    const preferExternalBrowser = parseOnOffFlag(flags['prefer-external-browser'], true);
    const res = await installAntigravityPlugin({
      preferExternalBrowser,
      dryRun: Boolean(flags['dry-run']),
      force: Boolean(flags.force),
    });
    if (flags.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    } else if (res.dryRun) {
      process.stdout.write(`[dry-run] ${res.pluginName} -> ${res.pluginDir} (preferExternalBrowser=${res.preferExternalBrowser})\n`);
    } else {
      process.stdout.write(`[installed] ${res.pluginName} -> ${res.pluginDir} (preferExternalBrowser=${res.preferExternalBrowser})\n`);
      if (res.legacyStandaloneSkillExists) {
        process.stdout.write(`[note] A standalone skill copy also exists at ${res.legacyStandaloneSkillPath}; you may remove it if you prefer managing the skill solely via the plugin.\n`);
      }
    }
    return 0;
  }
  if (cmd === 'settings') {
    const harnessId = flags.harness || args[1] || process.env.WCU_HARNESS_ID || 'wincu';
    const runtime = await resolveRuntime();
    if (typeof runtime.api?.runSettingsWebCli !== 'function') {
      throw makeError('RUNTIME_UPGRADE_REQUIRED', `Sibling "${RUNTIME_PACKAGE_NAME}" does not expose runSettingsWebCli. Upgrade with: ${GLOBAL_UPGRADE_CMD}`);
    }
    const hostPreferences = await createHarnessSettingsExtension({ harnessId });
    return runtime.api.runSettingsWebCli({
      harnessId,
      idleSeconds: flags['idle-seconds'],
      noOpen: Boolean(flags['no-open']),
      manualPair: Boolean(flags['manual-pair']),
      hostPreferences,
    });
  }
  if (cmd === 'skill') {
    const id = args[1];
    if (!id) throw makeError('INVALID_ARGS', 'Usage: wcu-install skill <harness-id>');
    const tpl = readHarnessSkillTemplate(id);
    if (flags.json) {
      process.stdout.write(JSON.stringify(tpl, null, 2) + '\n');
    } else {
      if (tpl.targetPath) process.stdout.write(`# Recommended skill path: ${tpl.targetPath}\n\n`);
      process.stdout.write(tpl.content.endsWith('\n') ? tpl.content : `${tpl.content}\n`);
    }
    return 0;
  }
  if (cmd === 'doctor') {
    const report = await runInstallerDoctor();
    if (flags.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    else {
      process.stdout.write(`Windows Computer Use Doctor (kit v${report.kitVersion}, runtime ${report.runtimeVersion ? 'v' + report.runtimeVersion : 'missing'}, ok=${report.ok})\n`);
      for (const c of report.checks) {
        process.stdout.write(`  [${c.ok ? 'OK' : 'WARN'}] ${c.id}${c.fixCommand ? ` -> ${c.fixCommand}` : ''}\n`);
      }
      const found = report.harnesses.filter(h => h.detected);
      process.stdout.write(`Detected harnesses (${found.length}/${report.harnesses.length}): ${found.map(h => h.id).join(', ') || 'none'}\n`);
    }
    return report.ok ? 0 : 1;
  }
  if (cmd === 'check-update') {
    const runtime = await resolveRuntime();
    const info = await runtime.api.checkStandaloneNpmUpdate({ currentVersion: runtime.runtimeVersion });
    const out = {
      ...info,
      runtimeVersion: runtime.runtimeVersion,
      kitVersion: runtime.kitVersion,
      runtimeApiVersion: runtime.runtimeApiVersion,
    };
    if (flags.json) process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    else if (out.updateAvailable) {
      process.stdout.write(`Runtime update available (${RUNTIME_PACKAGE_NAME}): v${out.runtimeVersion} -> v${out.latestVersion} (kit v${out.kitVersion}, via ${out.registry})\nRun: ${out.upgradeCommand}\nThen restart your MCP client(s).\n`);
    } else {
      process.stdout.write(`Runtime up to date (${RUNTIME_PACKAGE_NAME} v${out.runtimeVersion}, latest v${out.latestVersion}, kit v${out.kitVersion}, via ${out.registry}).\n`);
    }
    return 0;
  }
  throw makeError('INVALID_ARGS', `Unknown command "${cmd}". Run "wcu-install --help".`);
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  }
})();

if (isDirectRun) {
  try {
    process.exitCode = await runCli(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
