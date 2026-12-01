import { existsSync, lstatSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Use one root for all features. An existing installation stays together until
// its owner moves it with DSH and the browsers closed (#117).
export function pluginDataPath(env = process.env) {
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

// Windows can read through a cross-volume junction but refuse mkdir through
// it. Resolve the existing prefix even on the very first write.
export function pluginDataRoot(env = process.env) {
  const logical = pluginDataPath(env);
  let prefix = logical;
  for (;;) {
    try { return path.join(realpathSync.native(prefix), path.relative(prefix, logical)); }
    catch (error) {
      const parent = path.dirname(prefix);
      if (error.code !== 'ENOENT' || parent === prefix) throw error;
      if (lstatSync(prefix, {throwIfNoEntry:false})) return logical;
      prefix = parent;
    }
  }
}
