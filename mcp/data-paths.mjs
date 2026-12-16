import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateExplicitDataDir, validateHarnessId } from './harness-brand.mjs';

const CHECK_STORAGE_SCRIPT = fileURLToPath(new URL('../scripts/check-extension-storage.ps1', import.meta.url));
const WIN_POWERSHELL = process.platform === 'win32'
  ? path.win32.join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'powershell.exe';

export function assertNoReparsePointsOnPrefix(targetPath) {
  const normalized = path.resolve(targetPath);
  const root = path.parse(normalized).root;
  const rel = normalized.slice(root.length);
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  let cur = root;
  for (const part of parts) {
    cur = path.join(cur, part);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) break;
    if (st.isSymbolicLink()) {
      const err = new Error(`INVALID_WCU_DATA_DIR: Data root prefix "${cur}" must not be a symlink or junction.`);
      err.code = 'INVALID_WCU_DATA_DIR';
      throw err;
    }
  }
}

// Single shared per-user root for the Chrome/Edge Native Messaging host
// (HKCU\...\NativeMessagingHosts\com.dsh.computer_use is a shared per-user
// registry resource and must never be overwritten per harness).
export function sharedExtensionDataPath(env = process.env) {
  const home = env.USERPROFILE || os.homedir();
  const configured = env.DSH_HOME;
  const absolute = configured && path.isAbsolute(configured) && (process.platform !== 'win32' || path.parse(configured).root.length > 2);
  const dshHome = absolute ? configured : path.join(home, '.dsh');
  const root = path.join(dshHome, 'dsh-computer-use-win');
  // lstat also sees a broken junction. Don't silently start a second data set
  // if a configured drive is currently unavailable.
  if (lstatSync(root, { throwIfNoEntry: false })) return root;
  if (lstatSync(dshHome, { throwIfNoEntry: false })?.isSymbolicLink() && !existsSync(dshHome)) return root;
  const local = env.LOCALAPPDATA || (process.platform === 'win32' ? path.join(home, 'AppData', 'Local') : path.join(home, '.local', 'share'));
  const legacy = path.join(local, 'dsh-computer-use-win');
  return lstatSync(legacy, { throwIfNoEntry: false }) ? legacy : root;
}

function resolveLogicalRoot(logical) {
  let prefix = logical;
  for (;;) {
    try { return path.join(realpathSync.native(prefix), path.relative(prefix, logical)); }
    catch (error) {
      const parent = path.dirname(prefix);
      if (error.code !== 'ENOENT' || parent === prefix) throw error;
      if (lstatSync(prefix, { throwIfNoEntry: false })) return logical;
      prefix = parent;
    }
  }
}

export function sharedExtensionDataRoot(env = process.env) {
  return resolveLogicalRoot(sharedExtensionDataPath(env));
}

// Single pure per-user named-pipe formula shared by installer, DSH host, and standalone server.
export function defaultExtensionPipeName(user = `${process.env.USERDOMAIN ?? ''}\\${os.userInfo().username}`) {
  return `\\\\.\\pipe\\dsh-wincu-browser-${createHash('sha1').update(String(user).toLowerCase()).digest('hex').slice(0, 12)}`;
}

// Use one root for all features. An existing DSH installation stays together
// until its owner moves it with DSH and the browsers closed (#117).
// For standalone / multi-harness instances:
//   1. Explicit WCU_DATA_DIR is validated fail-closed as the final root.
//   2. Non-DSH WCU_HARNESS_ID (when WCU_DSH_HOST !== '1') isolates under
//      %LOCALAPPDATA%\win-computer-use\harnesses\<harnessId>.
//   3. Otherwise preserves the existing DSH_HOME / legacy / junction contract.
export function pluginDataPath(env = process.env) {
  const explicit = validateExplicitDataDir(env?.WCU_DATA_DIR);
  if (explicit) {
    assertNoReparsePointsOnPrefix(explicit);
    return explicit;
  }
  const isDshHost = env?.WCU_DSH_HOST === '1';
  if (!isDshHost) {
    const harnessId = validateHarnessId(env?.WCU_HARNESS_ID);
    if (harnessId && harnessId !== 'dsh') {
      const home = env.USERPROFILE || os.homedir();
      const local = env.LOCALAPPDATA || (process.platform === 'win32' ? path.join(home, 'AppData', 'Local') : path.join(home, '.local', 'share'));
      const isolated = path.join(local, 'win-computer-use', 'harnesses', harnessId);
      assertNoReparsePointsOnPrefix(isolated);
      return isolated;
    }
  }
  return sharedExtensionDataPath(env);
}

// Standalone settings root (NEVER auto-reads DSH settings in standalone mode:
// uses explicit WCU_DATA_DIR, explicit non-DSH WCU_HARNESS_ID, or neutral 'wincu').
export function standaloneDataPath(env = process.env) {
  if (env?.WCU_DSH_HOST === '1') return null;
  const explicit = validateExplicitDataDir(env?.WCU_DATA_DIR);
  if (explicit) {
    assertNoReparsePointsOnPrefix(explicit);
    return explicit;
  }
  const harnessId = validateHarnessId(env?.WCU_HARNESS_ID) || 'wincu';
  const namespace = harnessId === 'dsh' ? 'wincu' : harnessId;
  const home = env.USERPROFILE || os.homedir();
  const local = env.LOCALAPPDATA || (process.platform === 'win32' ? path.join(home, 'AppData', 'Local') : path.join(home, '.local', 'share'));
  const isolated = path.join(local, 'win-computer-use', 'harnesses', namespace);
  assertNoReparsePointsOnPrefix(isolated);
  return isolated;
}

export function standaloneSettingsPath(env = process.env) {
  const base = standaloneDataPath(env);
  if (!base) return null;
  return path.join(resolveLogicalRoot(base), 'settings.json');
}

// Windows can read through a cross-volume junction but refuse mkdir through
// it. Resolve the existing prefix even on the very first write.
export function pluginDataRoot(env = process.env) {
  return resolveLogicalRoot(pluginDataPath(env));
}

// Verify private NTFS ownership/ACL and ancestor reparse points via the
// existing check-extension-storage.ps1 contract before writing secrets/settings
// to a new or explicit isolated root on Windows.
export function assertPrivateDataRootAcl(dirPath, { powershell = WIN_POWERSHELL } = {}) {
  if (process.platform !== 'win32') return true;
  const validated = validateExplicitDataDir(dirPath);
  if (!validated) {
    const err = new Error('INVALID_WCU_DATA_DIR: Data directory path is required.');
    err.code = 'INVALID_WCU_DATA_DIR';
    throw err;
  }
  assertNoReparsePointsOnPrefix(validated);
  try {
    execFileSync(powershell, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', CHECK_STORAGE_SCRIPT,
      '-Root', validated,
    ], { encoding: 'utf8', timeout: 10000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    return true;
  } catch (error) {
    const detail = String(error?.stderr || error?.stdout || error?.message || '').trim();
    const err = new Error(`WCU_DATA_ROOT_ACL_FAILED: ${detail || 'Private NTFS ACL check failed.'}`);
    err.code = 'WCU_DATA_ROOT_ACL_FAILED';
    throw err;
  }
}
