// Narrow versioned read-only runtime contract exported by `dsh-computer-use-win`
// (`dsh-computer-use-win/harness-runtime`) for the optional `dsh-computer-use-win-harnesses`
// setup kit (`wcu-install`).
// Intentionally imports ZERO DSH host or Electron modules so it loads cleanly in plain Node 22+.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export {
  assertNoReparsePointsOnPrefix,
  assertPrivateDataRootAcl,
  sharedExtensionDataPath,
} from './data-paths.mjs';
export { withLock } from './experience.mjs';
export {
  CURATED_HARNESS_BRANDS,
  validateExplicitDataDir,
  validateHarnessId,
} from './harness-brand.mjs';
export {
  DEFAULT_NPM_REGISTRIES,
  NPM_PACKAGE_NAME,
  OFFICIAL_NPM_REGISTRY,
  checkStandaloneNpmUpdate,
  compareSemver,
} from './npm-update.mjs';
export { makeRedactor } from './redact-core.mjs';
export {
  runSettingsWebCli,
  runStandaloneDoctor,
  startSettingsWebServer,
} from './settings-web.mjs';

export const RUNTIME_API_VERSION = 1;
export const RUNTIME_PACKAGE_NAME = 'dsh-computer-use-win';
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SERVER_ENTRY = path.join(PACKAGE_ROOT, 'mcp', 'server.mjs');

export function getRuntimeVersion() {
  try {
    return JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).version || 'unknown';
  } catch {
    return 'unknown';
  }
}
