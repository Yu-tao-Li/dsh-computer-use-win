// Hardened standalone settings store for non-DSH MCP launches (Tier-A A3).
//
// Security & isolation invariants:
//   - NEVER sets or reads WCU_CONFIG_FILE, controlDir, handoff.json, or DSH settings.
//   - Strict field allowlist: ONLY high-frequency user-safe runtime/UI knobs that are
//     actually honored in standalone mode. NEVER stores credentials, arbitrary executable
//     paths, login retention lists, extension registry paths, or experience notes.
//   - Rejects unknown keys, invalid types/ranges, prototype keys, symlinks/junctions,
//     corrupt files (fail-closed on startup!), and optimistic version conflicts.
//   - Serializes read-modify-write across processes with an exclusive lock file so
//     concurrent writers with the same expectedVersion never lose updates.
//   - Clearly separates live-reloadable (hot) fields from restart-required fields.

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { assertNoReparsePointsOnPrefix, assertPrivateDataRootAcl, standaloneDataPath, standaloneSettingsPath } from './data-paths.mjs';
import { withLock } from './experience.mjs';
import { resolveStartupIdentity } from './harness-brand.mjs';
import { indicatorText as resolveBrandedIndicatorText, isDefaultIndicatorText, systemLocale } from './overlay-strings.mjs';
import { DEFAULT_SETTINGS, normalizeStopShortcut } from './settings.mjs';

export const STANDALONE_SETTINGS_SCHEMA_VERSION = 1;
export const STANDALONE_RESUME_SCHEMA_VERSION = 2;
const MAX_SETTINGS_FILE_BYTES = 64 * 1024;
const LOCK_TIMEOUT_MS = 8_000;
const RESUME_SIGNAL_TTL_MS = 10 * 60 * 1000;
const MAX_RESUME_PIDS = 64;
const ALLOWED_RECORD_KEYS = new Set(['schemaVersion', 'version', 'updatedAt', 'settings']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const CONTROL_OR_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
const STRICT_PID_RE = /^[1-9]\d{0,9}$/;
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export const STANDALONE_HOT_FIELDS = Object.freeze([
  'desktopTarget',
  'indicatorEnabled',
  'indicatorPosition',
  'indicatorText',
  'indicatorStopHint',
  'physicalEscOnly',
  'privacyCurtainEnabled',
  'cursorIndicatorEnabled',
  'stopShortcut',
  'progressOverlayEnabled',
  'progressOverlayLocked',
  'progressOverlayOpacity',
  'progressOverlayPosition',
  'progressLockShortcut',
  'preventSleepDuringTasks',
]);

export const STANDALONE_RESTART_FIELDS = Object.freeze([
  'toolPreset',
  'computerUseEnabled',
  'browserEnabled',
  'browserVisible',
  'browserAttachUser',
  'learningMode',
]);

// Retired standalone switches tolerated (type-checked & ignored) when reading
// existing user files on upgrade so old configs never fail-closed.
const LEGACY_IGNORED_BOOLEAN_FIELDS = new Set(['browserFirst']);

export const STANDALONE_ALLOWED_FIELDS = Object.freeze([
  ...STANDALONE_HOT_FIELDS,
  ...STANDALONE_RESTART_FIELDS,
]);

const HOT_FIELD_SET = new Set(STANDALONE_HOT_FIELDS);
const RESTART_FIELD_SET = new Set(STANDALONE_RESTART_FIELDS);
const ALLOWED_FIELD_SET = new Set(STANDALONE_ALLOWED_FIELDS);

export const STANDALONE_FIELD_META = Object.freeze({
  desktopTarget: Object.freeze({ type: 'enum', values: ['quiet', 'fast'], nullable: true, apply: 'hot', default: null }),
  indicatorEnabled: Object.freeze({ type: 'boolean', apply: 'hot', default: DEFAULT_SETTINGS.indicatorEnabled }),
  indicatorPosition: Object.freeze({ type: 'enum', values: ['top', 'bottom'], apply: 'hot', default: DEFAULT_SETTINGS.indicatorPosition }),
  indicatorText: Object.freeze({ type: 'string', maxLength: 120, apply: 'hot', default: DEFAULT_SETTINGS.indicatorText }),
  indicatorStopHint: Object.freeze({ type: 'boolean', apply: 'hot', default: DEFAULT_SETTINGS.indicatorStopHint }),
  physicalEscOnly: Object.freeze({ type: 'boolean', apply: 'hot', default: DEFAULT_SETTINGS.physicalEscOnly }),
  privacyCurtainEnabled: Object.freeze({ type: 'boolean', apply: 'hot', default: DEFAULT_SETTINGS.privacyCurtainEnabled }),
  cursorIndicatorEnabled: Object.freeze({ type: 'boolean', apply: 'hot', default: DEFAULT_SETTINGS.cursorIndicatorEnabled }),
  stopShortcut: Object.freeze({ type: 'shortcut', apply: 'hot', default: DEFAULT_SETTINGS.stopShortcut }),
  progressOverlayEnabled: Object.freeze({ type: 'boolean', apply: 'hot', default: DEFAULT_SETTINGS.progressOverlayEnabled }),
  progressOverlayLocked: Object.freeze({ type: 'boolean', apply: 'hot', default: DEFAULT_SETTINGS.progressOverlayLocked }),
  progressOverlayOpacity: Object.freeze({ type: 'integer', min: 40, max: 100, apply: 'hot', default: DEFAULT_SETTINGS.progressOverlayOpacity }),
  progressOverlayPosition: Object.freeze({ type: 'enum', values: ['top-right', 'top-left', 'bottom-right', 'bottom-left', 'custom'], apply: 'hot', default: DEFAULT_SETTINGS.progressOverlayPosition }),
  progressLockShortcut: Object.freeze({ type: 'shortcut', apply: 'hot', default: DEFAULT_SETTINGS.progressLockShortcut }),
  preventSleepDuringTasks: Object.freeze({ type: 'boolean', apply: 'hot', default: DEFAULT_SETTINGS.preventSleepDuringTasks }),
  toolPreset: Object.freeze({ type: 'enum', values: ['full', 'lite', 'lazy'], apply: 'restart', default: 'full' }),
  computerUseEnabled: Object.freeze({ type: 'boolean', apply: 'restart', default: DEFAULT_SETTINGS.computerUseEnabled }),
  browserEnabled: Object.freeze({ type: 'boolean', apply: 'restart', default: DEFAULT_SETTINGS.browserEnabled }),
  browserVisible: Object.freeze({ type: 'boolean', apply: 'restart', default: DEFAULT_SETTINGS.browserVisible }),
  browserAttachUser: Object.freeze({ type: 'boolean', apply: 'restart', default: DEFAULT_SETTINGS.browserAttachUser }),
  learningMode: Object.freeze({ type: 'enum', values: ['explicit', 'auto', 'off'], apply: 'restart', default: DEFAULT_SETTINGS.learningMode }),
});

function makeError(code, message) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

// Cross-process exclusive mutex reusing #167 OS-kernel IPC lock (experience.mjs:withLock).
// Never steals a live writer's lock by age or PID; releases immediately on process crash via OS kernel.
async function withSafeSettingsLock(filePath, fn, { checkAcl = true, waitMs = LOCK_TIMEOUT_MS } = {}) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  assertNoReparsePointsOnPrefix(dir);
  mkdirSync(dir, { recursive: true });
  assertNoReparsePointsOnPrefix(dir);
  if (checkAcl && process.platform === 'win32') {
    assertPrivateDataRootAcl(dir);
  }
  const lockSt = lstatSync(`${resolved}.lock`, { throwIfNoEntry: false });
  if (lockSt?.isSymbolicLink()) {
    throw makeError('STANDALONE_SETTINGS_UNSAFE_PATH', `Refusing symlink lock at "${resolved}.lock".`);
  }
  try {
    return await withLock(resolved, fn, { waitMs });
  } catch (err) {
    if (String(err?.message || '').includes('EXPERIENCE_BUSY')) {
      throw makeError('STANDALONE_SETTINGS_LOCK_TIMEOUT', 'Timed out waiting for concurrent standalone settings lock.');
    }
    throw err;
  }
}

export function parseStrictPositivePid(raw) {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 1 || raw > 2_147_483_647) {
      throw makeError('INVALID_PID', `PID "${raw}" must be a positive integer.`);
    }
    return raw;
  }
  if (typeof raw !== 'string' || !STRICT_PID_RE.test(raw.trim())) {
    throw makeError('INVALID_PID', `PID "${String(raw)}" must be a positive integer.`);
  }
  const num = Number(raw.trim());
  if (!Number.isSafeInteger(num) || num < 1 || num > 2_147_483_647) {
    throw makeError('INVALID_PID', `PID "${raw}" is out of range.`);
  }
  return num;
}

export function standaloneResumePath(env = process.env) {
  const dir = standaloneDataPath(env);
  if (!dir) return null;
  return path.join(dir, 'standalone-resume.json');
}

export function validateStandaloneSettingValue(key, raw) {
  if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key) || !ALLOWED_FIELD_SET.has(key)) {
    throw makeError('STANDALONE_SETTINGS_UNKNOWN_KEY', `Setting "${String(key)}" is not allowed in standalone settings.`);
  }
  const meta = STANDALONE_FIELD_META[key];
  if (meta.type === 'boolean') {
    if (typeof raw !== 'boolean') {
      throw makeError('STANDALONE_SETTINGS_INVALID_VALUE', `Setting "${key}" must be a boolean.`);
    }
    return raw;
  }
  if (meta.type === 'enum') {
    if (typeof raw !== 'string' || !meta.values.includes(raw)) {
      throw makeError('STANDALONE_SETTINGS_INVALID_VALUE', `Setting "${key}" must be one of: ${meta.values.join(', ')}.`);
    }
    return raw;
  }
  if (meta.type === 'integer') {
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < meta.min || raw > meta.max) {
      throw makeError('STANDALONE_SETTINGS_INVALID_VALUE', `Setting "${key}" must be an integer between ${meta.min} and ${meta.max}.`);
    }
    return raw;
  }
  if (meta.type === 'string') {
    if (typeof raw !== 'string') {
      throw makeError('STANDALONE_SETTINGS_INVALID_VALUE', `Setting "${key}" must be a string.`);
    }
    const cleaned = raw.replace(CONTROL_OR_BIDI_RE, '').trim();
    if (cleaned.length > meta.maxLength) {
      throw makeError('STANDALONE_SETTINGS_INVALID_VALUE', `Setting "${key}" exceeds maximum length of ${meta.maxLength} characters.`);
    }
    return cleaned;
  }
  if (meta.type === 'shortcut') {
    try {
      return normalizeStopShortcut(raw);
    } catch (error) {
      throw makeError('STANDALONE_SETTINGS_INVALID_VALUE', error.message);
    }
  }
  throw makeError('STANDALONE_SETTINGS_INVALID_VALUE', `Unsupported setting schema for "${key}".`);
}

export function validateStandalonePatch(patch, existingSettings = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw makeError('STANDALONE_SETTINGS_INVALID_PAYLOAD', 'Settings patch must be a plain JSON object.');
  }
  const normalized = {};
  const hotChanged = [];
  const restartChanged = [];
  for (const [key, raw] of Object.entries(patch)) {
    if (FORBIDDEN_KEYS.has(key) || !ALLOWED_FIELD_SET.has(key)) {
      throw makeError('STANDALONE_SETTINGS_UNKNOWN_KEY', `Setting "${key}" is not allowed in standalone settings.`);
    }
    if (raw === null) {
      normalized[key] = undefined;
    } else {
      normalized[key] = validateStandaloneSettingValue(key, raw);
    }
  }
  const merged = { ...existingSettings };
  for (const [key, value] of Object.entries(normalized)) {
    const prev = Object.hasOwn(existingSettings, key) ? existingSettings[key] : undefined;
    if (value === undefined) delete merged[key];
    else merged[key] = value;
    if (merged[key] !== prev) {
      if (HOT_FIELD_SET.has(key)) hotChanged.push(key);
      if (RESTART_FIELD_SET.has(key)) restartChanged.push(key);
    }
  }
  const effStop = merged.stopShortcut ?? DEFAULT_SETTINGS.stopShortcut;
  const effLock = merged.progressLockShortcut ?? DEFAULT_SETTINGS.progressLockShortcut;
  if (effLock && effLock === effStop) {
    throw makeError('STANDALONE_SETTINGS_INVALID_VALUE', 'progressLockShortcut must differ from stopShortcut.');
  }
  return { merged, hotChanged, restartChanged };
}

function makeFsUnreadableError(err) {
  const fsCode = typeof err?.code === 'string' && err.code ? err.code : 'EIO';
  const out = makeError(
    'STANDALONE_SETTINGS_UNREADABLE',
    `Could not read standalone settings file (${fsCode}): ${err?.message || 'filesystem error'}`,
  );
  out.fsCode = fsCode;
  return out;
}

function assertSafeStandaloneFile(filePath) {
  if (!filePath) return;
  const dir = path.dirname(filePath);
  try {
    assertNoReparsePointsOnPrefix(dir);
  } catch (err) {
    if (err?.code === 'INVALID_WCU_DATA_DIR') throw err;
    if (err?.code === 'ELOOP') {
      throw makeError('STANDALONE_SETTINGS_UNSAFE_PATH', `Refusing symlink in "${dir}".`);
    }
    throw makeFsUnreadableError(err);
  }
  let st;
  try {
    st = lstatSync(filePath, { throwIfNoEntry: false });
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    if (err?.code === 'ELOOP') {
      throw makeError('STANDALONE_SETTINGS_UNSAFE_PATH', `Refusing symlink at "${filePath}".`);
    }
    throw makeFsUnreadableError(err);
  }
  if (st?.isSymbolicLink()) {
    throw makeError('STANDALONE_SETTINGS_UNSAFE_PATH', `Refusing symlink at "${filePath}".`);
  }
  if (st && !st.isFile()) {
    throw makeError('STANDALONE_SETTINGS_UNSAFE_PATH', `Path "${filePath}" is not a regular file.`);
  }
}

function readRegularFileBytesStrict(filePath) {
  assertSafeStandaloneFile(filePath);
  let fd;
  try {
    try {
      fd = openSync(filePath, 'r');
    } catch (err) {
      if (err?.code === 'ENOENT') return undefined;
      if (err?.code === 'ELOOP') {
        throw makeError('STANDALONE_SETTINGS_UNSAFE_PATH', `Refusing symlink at "${filePath}".`);
      }
      if (err?.code === 'EISDIR') {
        throw makeError('STANDALONE_SETTINGS_UNSAFE_PATH', `Path "${filePath}" is not a regular file.`);
      }
      throw makeFsUnreadableError(err);
    }
    let st;
    try {
      st = fstatSync(fd);
    } catch (err) {
      throw makeFsUnreadableError(err);
    }
    if (!st.isFile()) {
      throw makeError('STANDALONE_SETTINGS_UNSAFE_PATH', `Path "${filePath}" is not a regular file.`);
    }
    if (st.size > MAX_SETTINGS_FILE_BYTES) {
      throw makeError('STANDALONE_SETTINGS_TOO_LARGE', `Settings file exceeds ${MAX_SETTINGS_FILE_BYTES} bytes.`);
    }
    const chunks = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(Math.min(Math.max(st.size || 1, 1), 8192));
    for (;;) {
      let bytesRead;
      try {
        bytesRead = readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      } catch (err) {
        throw makeFsUnreadableError(err);
      }
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_SETTINGS_FILE_BYTES) {
        throw makeError('STANDALONE_SETTINGS_TOO_LARGE', `Settings file exceeds ${MAX_SETTINGS_FILE_BYTES} bytes.`);
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }
    const buf = Buffer.concat(chunks, total);
    const contentHash = createHash('sha256').update(buf).digest('hex');
    return { buf, contentHash };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function readJsonFileStrict(filePath) {
  const rawFile = readRegularFileBytesStrict(filePath);
  if (rawFile === undefined) return undefined;
  let raw;
  try {
    raw = STRICT_UTF8_DECODER.decode(rawFile.buf);
  } catch {
    const err = makeError('STANDALONE_SETTINGS_CORRUPT', 'Standalone settings file is not valid UTF-8.');
    err.contentHash = rawFile.contentHash;
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch (parseErr) {
    const err = makeError('STANDALONE_SETTINGS_CORRUPT', `Standalone settings file contains invalid JSON: ${parseErr.message}`);
    err.contentHash = rawFile.contentHash;
    throw err;
  }
}

function parseStandaloneSettingsBuffer(buf, contentHash, filePath, effectiveEnv) {
  const makeCorrupt = message => {
    const err = makeError('STANDALONE_SETTINGS_CORRUPT', message);
    err.contentHash = contentHash;
    return err;
  };
  let raw;
  try {
    raw = STRICT_UTF8_DECODER.decode(buf);
  } catch {
    throw makeCorrupt('Standalone settings file is not valid UTF-8.');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (parseErr) {
    throw makeCorrupt(`Standalone settings file contains invalid JSON: ${parseErr.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw makeCorrupt('Standalone settings root must be a JSON object.');
  }
  for (const topKey of Object.keys(parsed)) {
    if (!ALLOWED_RECORD_KEYS.has(topKey)) {
      throw makeCorrupt(`Unexpected top-level key "${topKey}" in standalone settings record.`);
    }
  }
  if (
    parsed.schemaVersion !== STANDALONE_SETTINGS_SCHEMA_VERSION
    || !Number.isSafeInteger(parsed.version)
    || parsed.version < 0
    || !parsed.settings
    || typeof parsed.settings !== 'object'
    || Array.isArray(parsed.settings)
  ) {
    throw makeCorrupt('Invalid standalone settings record structure or unsupported schemaVersion.');
  }
  if (parsed.updatedAt !== undefined && parsed.updatedAt !== null && typeof parsed.updatedAt !== 'string') {
    throw makeCorrupt('Standalone settings "updatedAt" must be a string or null.');
  }
  const rawSettings = parsed.settings;
  const clean = {};
  for (const [key, val] of Object.entries(rawSettings)) {
    if (LEGACY_IGNORED_BOOLEAN_FIELDS.has(key)) {
      if (typeof val !== 'boolean') {
        throw makeCorrupt(`Invalid value for legacy "${key}" in standalone settings file: Setting "${key}" must be a boolean.`);
      }
      continue;
    }
    if (FORBIDDEN_KEYS.has(key) || !ALLOWED_FIELD_SET.has(key)) {
      throw makeCorrupt(`Disallowed or unknown key "${key}" found in standalone settings file.`);
    }
    try {
      clean[key] = validateStandaloneSettingValue(key, val);
    } catch (valErr) {
      throw makeCorrupt(`Invalid value for "${key}" in standalone settings file: ${valErr.message}`);
    }
  }
  const effStop = clean.stopShortcut ?? DEFAULT_SETTINGS.stopShortcut;
  const effLock = clean.progressLockShortcut ?? DEFAULT_SETTINGS.progressLockShortcut;
  if (effLock && effLock === effStop) {
    throw makeCorrupt('Standalone settings file has colliding stopShortcut and progressLockShortcut.');
  }
  const version = parsed.version;
  return {
    path: filePath,
    exists: true,
    version,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    settings: clean,
    effective: buildEffectiveDefaults(clean, effectiveEnv),
  };
}

function atomicWritePrivateJson(filePath, payload, { checkAcl = true, preRenameCheck = null } = {}) {
  const dir = path.dirname(filePath);
  assertNoReparsePointsOnPrefix(dir);
  mkdirSync(dir, { recursive: true });
  assertNoReparsePointsOnPrefix(dir);
  if (checkAcl && process.platform === 'win32') {
    assertPrivateDataRootAcl(dir);
  }
  assertSafeStandaloneFile(filePath);
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    assertSafeStandaloneFile(filePath);
    if (typeof preRenameCheck === 'function') {
      preRenameCheck();
    }
    renameSync(tmp, filePath);
  } finally {
    try { rmSync(tmp, { force: true }); } catch { }
  }
}

function resolveStandaloneIndicatorDefault(env = null) {
  const brandEnv = env && typeof env === 'object' ? { ...env } : { WCU_HARNESS_ID: 'wincu' };
  delete brandEnv.WCU_DSH_HOST;
  if (!brandEnv.WCU_HARNESS_ID) brandEnv.WCU_HARNESS_ID = 'wincu';
  const brand = resolveStartupIdentity(brandEnv).displayBrand;
  return resolveBrandedIndicatorText('', systemLocale(), brand);
}

export function buildEffectiveDefaults(overrides = {}, env = null) {
  const out = {};
  for (const key of STANDALONE_ALLOWED_FIELDS) {
    if (key === 'indicatorText') {
      const explicit = Object.hasOwn(overrides, key) ? overrides[key] : '';
      out[key] = !isDefaultIndicatorText(explicit) ? explicit : resolveStandaloneIndicatorDefault(env);
      continue;
    }
    out[key] = Object.hasOwn(overrides, key) ? overrides[key] : STANDALONE_FIELD_META[key].default;
  }
  return out;
}

export function readStandaloneSettingsRecord(envOrFile = process.env, { env } = {}) {
  const effectiveEnv = env ?? (typeof envOrFile === 'object' && envOrFile ? envOrFile : null);
  const filePath = typeof envOrFile === 'string' ? envOrFile : standaloneSettingsPath(envOrFile);
  if (!filePath) {
    return { path: null, exists: false, version: 0, updatedAt: null, settings: {}, effective: buildEffectiveDefaults({}, effectiveEnv) };
  }
  const rawFile = readRegularFileBytesStrict(filePath);
  if (rawFile === undefined) {
    return { path: filePath, exists: false, version: 0, updatedAt: null, settings: {}, effective: buildEffectiveDefaults({}, effectiveEnv) };
  }
  return parseStandaloneSettingsBuffer(rawFile.buf, rawFile.contentHash, filePath, effectiveEnv);
}

export function extractHotStandaloneSettings(recordOrSettings) {
  const src = recordOrSettings?.settings && typeof recordOrSettings.settings === 'object'
    ? recordOrSettings.settings
    : (recordOrSettings && typeof recordOrSettings === 'object' ? recordOrSettings : {});
  const out = {};
  for (const key of STANDALONE_HOT_FIELDS) {
    if (Object.hasOwn(src, key)) out[key] = src[key];
  }
  return out;
}

export async function writeStandaloneSettingsPatch(patch, { env = process.env, filePath, expectedVersion, checkAcl = true, lockWaitMs = LOCK_TIMEOUT_MS } = {}) {
  const target = filePath ?? standaloneSettingsPath(env);
  if (!target) {
    throw makeError('STANDALONE_SETTINGS_UNAVAILABLE', 'Standalone settings are disabled in DSH host mode.');
  }
  return withSafeSettingsLock(target, () => {
    const current = readStandaloneSettingsRecord(target);
    if (expectedVersion !== undefined && current.version !== expectedVersion) {
      const err = makeError(
        'STANDALONE_SETTINGS_VERSION_CONFLICT',
        `Settings version conflict: expected ${expectedVersion}, current disk version is ${current.version}.`,
      );
      err.currentVersion = current.version;
      throw err;
    }
    const { merged, hotChanged, restartChanged } = validateStandalonePatch(patch, current.settings);
    const nextVersion = current.version + 1;
    const record = {
      schemaVersion: STANDALONE_SETTINGS_SCHEMA_VERSION,
      version: nextVersion,
      updatedAt: new Date().toISOString(),
      settings: merged,
    };
    atomicWritePrivateJson(target, record, { checkAcl });
    return {
      path: target,
      exists: true,
      version: nextVersion,
      updatedAt: record.updatedAt,
      settings: merged,
      effective: buildEffectiveDefaults(merged, env),
      hotChanged,
      restartChanged,
      restartRequired: restartChanged.length > 0,
    };
  }, { checkAcl, waitMs: lockWaitMs });
}

export async function resetStandaloneSettings({ env = process.env, filePath, expectedVersion, checkAcl = true, lockWaitMs = LOCK_TIMEOUT_MS } = {}) {
  const target = filePath ?? standaloneSettingsPath(env);
  if (!target) {
    throw makeError('STANDALONE_SETTINGS_UNAVAILABLE', 'Standalone settings are disabled in DSH host mode.');
  }
  return withSafeSettingsLock(target, () => {
    let current;
    let recoveredFromCorrupt = false;
    try {
      current = readStandaloneSettingsRecord(target);
    } catch (err) {
      // Never swallow non-corrupt errors (unreadable, permission denied, symlink/reparse, too large, invalid dir).
      if (err?.code !== 'STANDALONE_SETTINGS_CORRUPT') throw err;
      // Explicit user reset is allowed to recover a corrupt file when expectedVersion is not pinned.
      if (expectedVersion !== undefined) throw err;
      recoveredFromCorrupt = true;
      current = { version: 0, settings: {} };
    }
    if (expectedVersion !== undefined && current.version !== expectedVersion) {
      const err = makeError(
        'STANDALONE_SETTINGS_VERSION_CONFLICT',
        `Settings version conflict: expected ${expectedVersion}, current disk version is ${current.version}.`,
      );
      err.currentVersion = current.version;
      throw err;
    }
    const nextVersion = recoveredFromCorrupt ? nextRecoverySettingsVersion() : current.version + 1;
    const restartChanged = Object.keys(current.settings).filter(k => RESTART_FIELD_SET.has(k));
    const hotChanged = Object.keys(current.settings).filter(k => HOT_FIELD_SET.has(k));
    const record = {
      schemaVersion: STANDALONE_SETTINGS_SCHEMA_VERSION,
      version: nextVersion,
      updatedAt: new Date().toISOString(),
      settings: {},
    };
    atomicWritePrivateJson(target, record, { checkAcl });
    return {
      path: target,
      exists: true,
      version: nextVersion,
      updatedAt: record.updatedAt,
      settings: {},
      effective: buildEffectiveDefaults({}, env),
      hotChanged,
      restartChanged,
      restartRequired: restartChanged.length > 0,
    };
  }, { checkAcl, waitMs: lockWaitMs });
}

function writeCorruptBackupExclusive(targetFilePath, rawBuf) {
  const dir = path.dirname(targetFilePath);
  const stamp = new Date().toISOString().replace(/[-:.]/g, '');
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const suffix = attempt === 0 ? stamp : `${stamp}-${randomBytes(4).toString('hex')}`;
    const backupFile = `settings.corrupt-${suffix}.json`;
    const backupPath = path.join(dir, backupFile);
    assertNoReparsePointsOnPrefix(dir);
    let existing;
    try {
      existing = lstatSync(backupPath, { throwIfNoEntry: false });
    } catch (err) {
      const out = makeError(
        'STANDALONE_SETTINGS_BACKUP_FAILED',
        `Failed to inspect backup target for corrupt standalone settings: ${err?.message || 'filesystem error'}`,
      );
      if (err?.code) out.fsCode = err.code;
      throw out;
    }
    if (existing) continue;
    try {
      writeFileSync(backupPath, rawBuf, { mode: 0o600, flag: 'wx' });
      return { backupFile, backupPath };
    } catch (err) {
      if (err?.code === 'EEXIST') continue;
      const out = makeError(
        'STANDALONE_SETTINGS_BACKUP_FAILED',
        `Failed to create backup of corrupt standalone settings file: ${err?.message || 'write error'}`,
      );
      if (err?.code) out.fsCode = err.code;
      throw out;
    }
  }
  throw makeError('STANDALONE_SETTINGS_BACKUP_FAILED', 'Could not allocate a unique backup filename for corrupt standalone settings.');
}

let lastRecoveryVersion = 0;

function nextRecoverySettingsVersion(corruptBuf = null) {
  let floor = Math.max(2, Date.now(), lastRecoveryVersion + 1);
  if (corruptBuf) {
    try {
      const text = STRICT_UTF8_DECODER.decode(corruptBuf);
      const parsed = JSON.parse(text);
      if (
        parsed
        && typeof parsed === 'object'
        && !Array.isArray(parsed)
        && Number.isSafeInteger(parsed.version)
        && parsed.version >= 0
        && parsed.version < Number.MAX_SAFE_INTEGER
      ) {
        floor = Math.max(floor, parsed.version + 1);
      }
    } catch {}
  }
  lastRecoveryVersion = floor;
  return floor;
}

function inspectCorruptStandaloneCandidate(target, env, normalizedExpectedHash) {
  const rawFile = readRegularFileBytesStrict(target);
  if (rawFile === undefined) {
    throw makeError('STANDALONE_SETTINGS_ALREADY_VALID', 'Standalone settings file no longer exists; recovery is no longer needed.');
  }
  let confirmedCorrupt = false;
  try {
    parseStandaloneSettingsBuffer(rawFile.buf, rawFile.contentHash, target, env);
  } catch (err) {
    if (err?.code !== 'STANDALONE_SETTINGS_CORRUPT') throw err;
    confirmedCorrupt = true;
  }
  if (!confirmedCorrupt) {
    throw makeError('STANDALONE_SETTINGS_ALREADY_VALID', 'Standalone settings file is now valid on disk; refusing to overwrite.');
  }
  if (normalizedExpectedHash !== undefined && rawFile.contentHash !== normalizedExpectedHash) {
    throw makeError(
      'STANDALONE_SETTINGS_CONCURRENT_MODIFICATION',
      'Standalone settings file changed on disk since it was last read; reload and verify before recovering.',
    );
  }
  return rawFile;
}

// Safe backup-then-reset recovery for confirmed corrupt standalone settings.json.
// Never overwrites valid, missing, unreadable, permission-denied, symlinked, or concurrently modified files.
export async function recoverCorruptStandaloneSettings({
  env = process.env,
  filePath,
  expectedCorruptHash,
  checkAcl = true,
  lockWaitMs = LOCK_TIMEOUT_MS,
} = {}) {
  const target = filePath ?? standaloneSettingsPath(env);
  if (!target) {
    throw makeError('STANDALONE_SETTINGS_UNAVAILABLE', 'Standalone settings are disabled in DSH host mode.');
  }
  let normalizedExpectedHash;
  if (expectedCorruptHash !== undefined) {
    if (typeof expectedCorruptHash !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedCorruptHash)) {
      throw makeError('INVALID_EXPECTED_CORRUPT_HASH', 'expectedCorruptHash must be a 64-character SHA-256 hex digest.');
    }
    normalizedExpectedHash = expectedCorruptHash.toLowerCase();
  }
  // Fast precheck before acquiring the lock so missing, valid, unreadable, or symlinked targets
  // fail closed without touching the directory; authoritative checks re-run under the exclusive lock.
  inspectCorruptStandaloneCandidate(target, env, normalizedExpectedHash);
  return withSafeSettingsLock(target, () => {
    const rawFile = inspectCorruptStandaloneCandidate(target, env, normalizedExpectedHash);
    const { backupFile, backupPath } = writeCorruptBackupExclusive(target, rawFile.buf);
    const nextVersion = nextRecoverySettingsVersion(rawFile.buf);
    const record = {
      schemaVersion: STANDALONE_SETTINGS_SCHEMA_VERSION,
      version: nextVersion,
      updatedAt: new Date().toISOString(),
      settings: {},
    };
    atomicWritePrivateJson(target, record, {
      checkAcl,
      preRenameCheck: () => {
        // Re-verify immediately before renameSync that the disk file is STILL the exact same
        // corrupt content that was backed up (defends against external editors that bypass the lock).
        inspectCorruptStandaloneCandidate(target, env, rawFile.contentHash);
      },
    });
    return {
      path: target,
      exists: true,
      version: record.version,
      updatedAt: record.updatedAt,
      settings: {},
      effective: buildEffectiveDefaults({}, env),
      backupFile,
      backupPath,
      hotChanged: [],
      restartChanged: [...STANDALONE_RESTART_FIELDS],
      restartRequired: true,
    };
  }, { checkAcl, waitMs: lockWaitMs });
}

function normalizeResumeEntry(raw, now, ttlMs) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.resumeToken !== 'string' || !raw.resumeToken.trim()) return null;
  const resumedAt = Number(raw.resumedAt);
  if (!Number.isFinite(resumedAt) || resumedAt <= 0 || resumedAt > now) return null;
  if (ttlMs > 0 && now - resumedAt > ttlMs) return null;
  return { resumeToken: raw.resumeToken.trim(), resumedAt };
}

export function readStandaloneResumeState(filePath, { now = Date.now(), ttlMs = RESUME_SIGNAL_TTL_MS } = {}) {
  if (!filePath) return null;
  try {
    const parsed = readJsonFileStrict(filePath);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    // Schema v2: per-PID queue + explicit namespace-wide `all` with TTL pruning.
    if (parsed.schemaVersion === STANDALONE_RESUME_SCHEMA_VERSION) {
      const all = normalizeResumeEntry(parsed.all, now, ttlMs);
      const byPid = {};
      if (parsed.byPid && typeof parsed.byPid === 'object' && !Array.isArray(parsed.byPid)) {
        for (const [k, v] of Object.entries(parsed.byPid)) {
          let pidNum;
          try { pidNum = parseStrictPositivePid(k); } catch { continue; }
          const entry = normalizeResumeEntry(v, now, ttlMs);
          if (entry) byPid[String(pidNum)] = entry;
        }
      }
      if (!all && Object.keys(byPid).length === 0) return null;
      return { schemaVersion: STANDALONE_RESUME_SCHEMA_VERSION, all, byPid };
    }
    // Backwards read support for v1 single-signal files (still strict scope + TTL).
    const entry = normalizeResumeEntry(parsed, now, ttlMs);
    if (!entry) return null;
    if (parsed.scope === 'all') {
      return { schemaVersion: STANDALONE_RESUME_SCHEMA_VERSION, all: entry, byPid: {} };
    }
    if (parsed.scope === 'pid') {
      const pidNum = parseStrictPositivePid(parsed.targetPid);
      return { schemaVersion: STANDALONE_RESUME_SCHEMA_VERSION, all: null, byPid: { [String(pidNum)]: entry } };
    }
    return null;
  } catch {
    return null;
  }
}

// Explicit human resume signal for stopped standalone instances.
// Requires EITHER an explicit validated positive PID (single instance) OR explicit all: true.
// Preserves pending per-PID signals (pruned by TTL) so sequential `--pid A` then `--pid B` never overwrite each other.
export async function writeStandaloneResumeSignal({ env = process.env, filePath, pid, all = false, checkAcl = true, lockWaitMs = LOCK_TIMEOUT_MS, ttlMs = RESUME_SIGNAL_TTL_MS } = {}) {
  // Capture request time before ACL checks or lock wait so a later stop always takes precedence.
  const resumedAt = Date.now();
  const target = filePath ?? standaloneResumePath(env);
  if (!target) {
    throw makeError('STANDALONE_RESUME_UNAVAILABLE', 'Standalone resume signal is unavailable in DSH host mode.');
  }
  const hasPid = pid !== undefined && pid !== null && pid !== '';
  if (hasPid && all) {
    throw makeError('INVALID_RESUME_TARGET', 'Specify either a single --pid or --all, not both.');
  }
  if (!hasPid && !all) {
    throw makeError('INVALID_RESUME_TARGET', 'Specify --pid <PID> for a single instance or --all to resume all stopped instances in this namespace.');
  }
  const validatedPid = hasPid ? parseStrictPositivePid(pid) : null;
  return withSafeSettingsLock(target, () => {
    const now = Date.now();
    const prev = readStandaloneResumeState(target, { now, ttlMs }) || { all: null, byPid: {} };
    const nextByPid = { ...prev.byPid };
    let nextAll = prev.all;
    const resumeToken = randomUUID();
    if (all) {
      if (!nextAll || nextAll.resumedAt < resumedAt) nextAll = { resumeToken, resumedAt };
    } else if (!nextByPid[String(validatedPid)] || nextByPid[String(validatedPid)].resumedAt < resumedAt) {
      nextByPid[String(validatedPid)] = { resumeToken, resumedAt };
      // Cap retained PID slots to newest MAX_RESUME_PIDS entries.
      const entries = Object.entries(nextByPid).sort((a, b) => b[1].resumedAt - a[1].resumedAt);
      for (const [staleKey] of entries.slice(MAX_RESUME_PIDS)) delete nextByPid[staleKey];
    }
    const payload = {
      schemaVersion: STANDALONE_RESUME_SCHEMA_VERSION,
      updatedAt: now,
      all: nextAll,
      byPid: nextByPid,
    };
    atomicWritePrivateJson(target, payload, { checkAcl });
    return {
      path: target,
      schemaVersion: STANDALONE_RESUME_SCHEMA_VERSION,
      scope: all ? 'all' : 'pid',
      resumeToken,
      resumedAt,
      ...(validatedPid !== null ? { targetPid: validatedPid } : {}),
    };
  }, { checkAcl, waitMs: lockWaitMs });
}

export function readStandaloneResumeSignal(filePath, targetPid = null, { now = Date.now(), ttlMs = RESUME_SIGNAL_TTL_MS } = {}) {
  const state = readStandaloneResumeState(filePath, { now, ttlMs });
  if (!state) return null;
  if (targetPid !== null && targetPid !== undefined) {
    let pidNum;
    try { pidNum = parseStrictPositivePid(targetPid); } catch { return null; }
    const pidEntry = state.byPid[String(pidNum)] || null;
    const allEntry = state.all || null;
    if (!pidEntry && !allEntry) return null;
    if (pidEntry && (!allEntry || pidEntry.resumedAt >= allEntry.resumedAt)) {
      return { scope: 'pid', resumeToken: pidEntry.resumeToken, resumedAt: pidEntry.resumedAt, targetPid: pidNum };
    }
    return { scope: 'all', resumeToken: allEntry.resumeToken, resumedAt: allEntry.resumedAt, targetPid: null };
  }
  return state;
}

// Startup merge contract: explicit env > WCU_SETTINGS_JSON > validated standalone settings.json > defaults.
// Fail-closed: if standalone settings.json EXISTS but is corrupt/unreadable/invalid,
// disables both computerUseEnabled and browserEnabled and surfaces loadError so disabled
// capabilities can NEVER silently re-enable on file corruption!
export function loadStandaloneStartupSettings(env = process.env) {
  let explicitJson = {};
  try { explicitJson = JSON.parse(env.WCU_SETTINGS_JSON || '{}'); } catch { explicitJson = {}; }
  if (!explicitJson || typeof explicitJson !== 'object' || Array.isArray(explicitJson)) explicitJson = {};

  if (env.WCU_DSH_HOST === '1' || env.WCU_CONFIG_FILE) {
    return {
      settings: explicitJson,
      baseSettings: explicitJson,
      standaloneFile: null,
      standaloneResumeFile: env.WCU_DSH_HOST === '1' ? null : (() => { try { return standaloneResumePath(env); } catch { return null; } })(),
      hasExplicitDesktopTarget: Boolean(env.WCU_CONFIG_FILE) || Object.hasOwn(explicitJson, 'desktopTarget'),
      hasExplicitJsonDesktopTarget: Object.hasOwn(explicitJson, 'desktopTarget'),
      standaloneSettingsVersion: 0,
      loadError: null,
    };
  }

  let filePath = null;
  let resumePath = null;
  try {
    filePath = standaloneSettingsPath(env);
    resumePath = standaloneResumePath(env);
  } catch (pathErr) {
    return {
      settings: { ...explicitJson, computerUseEnabled: false, browserEnabled: false },
      baseSettings: explicitJson,
      standaloneFile: null,
      standaloneResumeFile: null,
      hasExplicitDesktopTarget: Object.hasOwn(explicitJson, 'desktopTarget'),
      hasExplicitJsonDesktopTarget: Object.hasOwn(explicitJson, 'desktopTarget'),
      standaloneSettingsVersion: 0,
      loadError: { code: pathErr.code || 'STANDALONE_SETTINGS_UNSAFE_PATH', message: pathErr.message },
    };
  }

  let fileRecord = null;
  try {
    if (filePath) fileRecord = readStandaloneSettingsRecord(filePath);
  } catch (readErr) {
    // Existing settings file is corrupt or unreadable -> FAIL CLOSED!
    return {
      settings: { ...explicitJson, computerUseEnabled: false, browserEnabled: false },
      baseSettings: explicitJson,
      standaloneFile: filePath,
      standaloneResumeFile: resumePath,
      hasExplicitDesktopTarget: Object.hasOwn(explicitJson, 'desktopTarget'),
      hasExplicitJsonDesktopTarget: Object.hasOwn(explicitJson, 'desktopTarget'),
      standaloneSettingsVersion: 0,
      loadError: {
        code: readErr.code || 'STANDALONE_SETTINGS_CORRUPT',
        message: `${readErr.message} Fix the file or run "wcu-settings reset" explicitly; desktop and browser tools are disabled until resolved.`,
      },
    };
  }

  const fileSettings = fileRecord?.settings ?? {};
  const merged = { ...fileSettings, ...explicitJson };
  return {
    settings: merged,
    baseSettings: explicitJson,
    standaloneFile: filePath,
    standaloneResumeFile: resumePath,
    hasExplicitDesktopTarget: Object.hasOwn(explicitJson, 'desktopTarget') || Object.hasOwn(fileSettings, 'desktopTarget'),
    hasExplicitJsonDesktopTarget: Object.hasOwn(explicitJson, 'desktopTarget'),
    standaloneSettingsVersion: fileRecord?.version ?? 0,
    loadError: null,
  };
}
