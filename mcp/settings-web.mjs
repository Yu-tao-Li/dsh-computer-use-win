#!/usr/bin/env node
// Standalone settings CLI & optional short-lived hardened localhost Web UI (bin: wcu-settings).
//
// Security invariants (Tier-A A3):
//   - CLI-first (`get`, `set`, `reset`, `resume`, `doctor`, `web`).
//   - Strict field allowlist ONLY via mcp/standalone-settings.mjs (hot vs restart clearly labeled).
//     NEVER edits experience notes, credentials, executable paths, login retention lists, or extension registry.
//   - Hardened optional Web UI:
//     * Listens strictly on 127.0.0.1 with ephemeral random port (port: 0).
//     * Exact Host header check (`127.0.0.1:${port}`) rejecting DNS rebinding & alternate hosts.
//     * One-time short-lived pairing secret delivered via URI fragment (`#pair=...`) or manual entry;
//       immediately wiped via `history.replaceState` and exchanged ONCE via POST /api/pair for an
//       in-memory `X-WCU-Token` header (never query string, never localStorage/sessionStorage, never cookie auth).
//     * Zero CORS headers; strict same-origin `Origin` + `Sec-Fetch-Site: same-origin` on all POST mutations;
//       strict `Content-Type: application/json` + 16 KiB body cap; read-only GETs; static shell has ZERO data;
//       CSP `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
//       `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`.
//     * Idle auto-exit timer. Does NOT claim defense against same-user local malicious processes.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sharedExtensionDataPath, sharedExtensionDataRoot, standaloneSettingsPath } from './data-paths.mjs';
import { inspectStorageRootAcl } from './doctor.mjs';
import { CURATED_HARNESS_BRANDS, resolveStartupIdentity, validateHarnessId } from './harness-brand.mjs';
import { checkStandaloneNpmUpdate } from './npm-update.mjs';
import { indicatorText as resolveBrandedIndicatorText } from './overlay-strings.mjs';
import { classifyStorageSecurityError, formatAclRuleHintText, parseSanitizedAclRuleHint } from './acl-hint.mjs';
import { makeRedactor } from './redact-core.mjs';
import { SHELL_CSS, SHELL_HTML, SHELL_JS } from './settings-web-ui.mjs';
import {
  STANDALONE_ALLOWED_FIELDS,
  STANDALONE_FIELD_META,
  STANDALONE_HOT_FIELDS,
  STANDALONE_RESTART_FIELDS,
  parseStrictPositivePid,
  readStandaloneSettingsRecord,
  recoverCorruptStandaloneSettings,
  resetStandaloneSettings,
  standaloneResumePath,
  validateStandalonePatch,
  validateStandaloneSettingValue,
  writeStandaloneResumeSignal,
  writeStandaloneSettingsPatch,
} from './standalone-settings.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(__dirname, '..');
const MAX_BODY_BYTES = 16 * 1024;
const DEFAULT_PAIR_TTL_MS = 120_000;
const DEFAULT_IDLE_SECONDS = 300;
const EXPECTED_NATIVE_DLLS = Object.freeze([
  'wcu-native-netfx.dll',
  'wcu-ocr-netfx.dll',
  'wcu-clipboard-netfx.dll',
  'wcu-takeover-netfx.dll',
]);

function makeError(code, message) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

function getPackageVersion() {
  try {
    return JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).version || 'unknown';
  } catch {
    return 'unknown';
  }
}

function safeTokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function scopedEnv(baseEnv = process.env, harnessId = undefined) {
  const env = { ...baseEnv };
  delete env.WCU_DSH_HOST;
  if (harnessId !== undefined && harnessId !== '') {
    env.WCU_HARNESS_ID = validateHarnessId(harnessId);
  }
  return env;
}

function inspectStandaloneStoragePrecheck(base, { inspectRootAcl, redact } = {}) {
  let lstatRes = null;
  try {
    lstatRes = typeof inspectRootAcl === 'function'
      ? inspectRootAcl({ root: base })
      : inspectStorageRootAcl({ root: base });
  } catch (err) {
    return classifyStandaloneAclError(err, { redact });
  }
  if (lstatRes && lstatRes.reparsePoint) {
    const target = lstatRes.unresolvedRootReparsePoint
      ? 'root'
      : (Array.isArray(lstatRes.reparseTargets) && lstatRes.reparseTargets.length ? lstatRes.reparseTargets[0] : 'root');
    return {
      ok: false,
      code: 'STORAGE_REPARSE_POINT_DENIED',
      reparsePoint: true,
      ruleHint: { kind: 'reparse_point', target },
    };
  }
  if (lstatRes && lstatRes.ok === false) {
    const issues = Array.isArray(lstatRes.issues) ? lstatRes.issues : [];
    const firstIssue = issues.length ? issues[0] : null;
    const reason = typeof firstIssue?.reason === 'string' && firstIssue.reason.trim() ? firstIssue.reason.trim() : 'acl_unreadable';
    const target = typeof firstIssue?.target === 'string' && firstIssue.target.trim() ? firstIssue.target.trim() : 'root';
    const hasConfirmedAclEvidence = Boolean(
      (lstatRes.ruleHint && (lstatRes.ruleHint.kind === 'allow_rule' || lstatRes.ruleHint.kind === 'owner')) ||
      issues.some((i) => i && (i.reason === 'acl_error' || i.reason === 'allow_rule' || i.reason === 'owner')),
    );
    if (hasConfirmedAclEvidence) {
      return {
        ok: false,
        code: 'STORAGE_ACL_DENIED',
        reparsePoint: false,
        ...(lstatRes.ruleHint ? { ruleHint: lstatRes.ruleHint } : {}),
        issue: reason,
        detail: `${reason} on ${target}`,
      };
    }
    return {
      ok: false,
      code: 'STORAGE_ACL_CHECK_FAILED',
      reparsePoint: false,
      issue: reason === 'not_a_directory' ? 'path-not-directory' : 'acl-check-failed',
      detail: `${reason} on ${target}`,
    };
  }
  return null;
}

function classifyStandaloneAclError(err, { redact } = {}) {
  const classified = classifyStorageSecurityError(err, { includeRawSid: false });
  if (classified.kind === 'reparse_point') {
    return {
      ok: false,
      code: 'STORAGE_REPARSE_POINT_DENIED',
      reparsePoint: true,
      ...(classified.ruleHint ? { ruleHint: classified.ruleHint } : {}),
    };
  }
  if (classified.kind === 'acl_violation') {
    return {
      ok: false,
      code: 'STORAGE_ACL_DENIED',
      reparsePoint: false,
      ...(classified.ruleHint ? { ruleHint: classified.ruleHint } : {}),
    };
  }
  const safeRedact = typeof redact === 'function' ? redact : makeRedactor();
  const detail = classified.category === 'timeout'
    ? 'ACL check timed out'
    : safeRedact(classified.errorCode || 'ACL check failed').slice(0, 240);
  return {
    ok: false,
    code: 'STORAGE_ACL_CHECK_FAILED',
    issue: 'acl-check-failed',
    reparsePoint: false,
    detail,
  };
}

function resolveStandaloneAclCheckTarget(base, { aclScriptPath } = {}) {
  if (process.platform !== 'win32' || !existsSync(base)) return { skip: true };
  const scriptPath = typeof aclScriptPath === 'string' && aclScriptPath
    ? aclScriptPath
    : path.join(PACKAGE_ROOT, 'scripts', 'check-extension-storage.ps1');
  if (!existsSync(scriptPath)) {
    return {
      missing: {
        ok: false,
        code: 'STORAGE_ACL_CHECK_FAILED',
        issue: 'acl-check-failed',
        reparsePoint: false,
        detail: 'ACL check script missing',
      },
    };
  }
  const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return {
    psExe,
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Root', base],
  };
}

function inspectStandaloneExtensionStorageAcl(base, { checkStorageAcl, inspectRootAcl, redact, aclScriptPath } = {}) {
  const precheck = inspectStandaloneStoragePrecheck(base, { inspectRootAcl, redact });
  if (precheck) return precheck;
  if (typeof checkStorageAcl === 'function') {
    try {
      checkStorageAcl(base);
      return { ok: true };
    } catch (err) {
      return classifyStandaloneAclError(err, { redact });
    }
  }
  const target = resolveStandaloneAclCheckTarget(base, { aclScriptPath });
  if (target.skip) return { ok: true };
  if (target.missing) return target.missing;
  try {
    execFileSync(target.psExe, target.args, {
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return { ok: true };
  } catch (err) {
    return classifyStandaloneAclError(err, { redact });
  }
}

async function inspectStandaloneExtensionStorageAclAsync(base, { checkStorageAcl, inspectRootAcl, redact, aclScriptPath } = {}) {
  const precheck = inspectStandaloneStoragePrecheck(base, { inspectRootAcl, redact });
  if (precheck) return precheck;
  if (typeof checkStorageAcl === 'function') {
    try {
      await checkStorageAcl(base);
      return { ok: true };
    } catch (err) {
      return classifyStandaloneAclError(err, { redact });
    }
  }
  const target = resolveStandaloneAclCheckTarget(base, { aclScriptPath });
  if (target.skip) return { ok: true };
  if (target.missing) return target.missing;
  try {
    await new Promise((resolve, reject) => {
      execFile(target.psExe, target.args, {
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
      }, (error, _stdout, stderr) => {
        if (!error) return resolve();
        if (stderr && !error.stderr) error.stderr = stderr;
        reject(error);
      });
    });
    return { ok: true };
  } catch (err) {
    return classifyStandaloneAclError(err, { redact });
  }
}

function collectStandaloneDoctorPrefix({ effEnv, redact }) {
  const pkgVersion = getPackageVersion();
  const nodeMajor = Number(process.versions.node.split('.')[0]) || 0;
  const nativeDir = path.join(PACKAGE_ROOT, 'scripts', 'native');
  const presentDlls = EXPECTED_NATIVE_DLLS.filter(name => existsSync(path.join(nativeDir, name)));

  let settingsExists = false;
  let settingsVersion = 0;
  let settingsError = null;
  let settingsErrorCode = null;
  try {
    const rec = readStandaloneSettingsRecord(effEnv);
    settingsExists = rec.exists;
    settingsVersion = rec.version;
  } catch (err) {
    settingsError = redact(err.message);
    settingsErrorCode = err?.code || 'STANDALONE_SETTINGS_UNREADABLE';
  }
  return { pkgVersion, nodeMajor, presentDlls, settingsExists, settingsVersion, settingsError, settingsErrorCode };
}

function finalizeStandaloneDoctorReport({ effEnv, prefix, extensionPresent, aclCheck, extensionCaughtError }) {
  let extensionOk = extensionPresent;
  let extensionStatus = extensionPresent ? 'present' : 'not_installed_yet';
  let extensionCode = null;
  let extensionIssue = null;
  let extensionRuleHint = null;
  let extensionError = null;

  if (extensionCaughtError) {
    extensionOk = false;
    extensionError = extensionCaughtError;
  } else if (aclCheck && !aclCheck.ok) {
    extensionOk = false;
    extensionCode = aclCheck.code;
    extensionIssue = aclCheck.issue || null;
    extensionRuleHint = aclCheck.ruleHint || null;
    if (aclCheck.code === 'STORAGE_REPARSE_POINT_DENIED') {
      extensionStatus = 'reparse_point_denied';
      extensionError = formatAclRuleHintText(extensionRuleHint, { isEn: true })
        || 'Blocked registering com.dsh.computer_use: symlink/junction (reparse point) is not allowed on the extension data folder. See README [WCU-ACL].';
    } else if (aclCheck.code === 'STORAGE_ACL_CHECK_FAILED') {
      extensionStatus = 'acl_check_failed';
      extensionError = aclCheck.detail || 'Extension data folder permission check timed out or failed. See README [WCU-ACL].';
    } else {
      extensionStatus = 'acl_denied';
      extensionError = formatAclRuleHintText(extensionRuleHint, { isEn: true })
        || (aclCheck.detail
          ? `Blocked registering com.dsh.computer_use: extension data folder failed private NTFS permission check (${aclCheck.detail}). See README [WCU-ACL].`
          : 'Blocked registering com.dsh.computer_use: extension data folder failed private NTFS permission check. See README [WCU-ACL].');
    }
  }

  const checks = [
    { id: 'node_runtime', ok: prefix.nodeMajor >= 22, version: process.versions.node, required: '>=22' },
    { id: 'native_helpers', ok: prefix.presentDlls.length === EXPECTED_NATIVE_DLLS.length, presentCount: prefix.presentDlls.length, expectedCount: EXPECTED_NATIVE_DLLS.length },
    { id: 'standalone_settings', ok: prefix.settingsError === null, exists: prefix.settingsExists, version: prefix.settingsVersion, ...(prefix.settingsErrorCode ? { code: prefix.settingsErrorCode } : {}), ...(prefix.settingsError ? { error: prefix.settingsError } : {}) },
    {
      id: 'shared_extension_host',
      ok: extensionOk,
      status: extensionStatus,
      ...(extensionCode ? { code: extensionCode } : {}),
      ...(extensionIssue ? { issue: extensionIssue } : {}),
      ...(extensionRuleHint ? { ruleHint: extensionRuleHint } : {}),
      ...(extensionError ? { error: extensionError } : {}),
    },
  ];

  return {
    ok: checks.filter(c => c.id !== 'shared_extension_host' || Boolean(c.error)).every(c => c.ok),
    packageVersion: prefix.pkgVersion,
    platform: process.platform,
    harnessNamespace: effEnv.WCU_HARNESS_ID || 'wincu',
    checks,
  };
}

function detectExtensionPresence(base) {
  return existsSync(path.join(base, 'browser-host', 'com.dsh.computer_use.json'))
    || existsSync(path.join(base, 'browser-host', 'host-config.json'))
    || existsSync(path.join(base, 'browser-host', 'secret'))
    || existsSync(path.join(base, 'browser-extension', 'manifest.json'))
    || existsSync(path.join(base, 'browser-host', 'host-manifest.json'))
    || existsSync(path.join(base, 'extension', 'manifest.json'));
}

export function runStandaloneDoctor({ env = process.env, harnessId, checkAcl = true, checkStorageAcl, inspectRootAcl, aclScriptPath } = {}) {
  const effEnv = scopedEnv(env, harnessId);
  const redact = makeRedactor();
  const prefix = collectStandaloneDoctorPrefix({ effEnv, redact });

  let extensionPresent = false;
  let aclCheck = null;
  let extensionCaughtError = null;
  try {
    const logicalBase = sharedExtensionDataPath(effEnv);
    if (lstatSync(logicalBase, { throwIfNoEntry: false })?.isSymbolicLink()) {
      aclCheck = {
        ok: false,
        code: 'STORAGE_REPARSE_POINT_DENIED',
        reparsePoint: true,
        ruleHint: { kind: 'reparse_point', target: 'root' },
      };
    } else {
      const base = sharedExtensionDataRoot(effEnv);
      extensionPresent = detectExtensionPresence(base);
      if (checkAcl !== false || typeof checkStorageAcl === 'function' || typeof inspectRootAcl === 'function') {
        aclCheck = inspectStandaloneExtensionStorageAcl(base, { checkStorageAcl, inspectRootAcl, redact, aclScriptPath });
      }
    }
  } catch (err) {
    extensionCaughtError = redact(err.message);
  }
  return finalizeStandaloneDoctorReport({ effEnv, prefix, extensionPresent, aclCheck, extensionCaughtError });
}

export async function runStandaloneDoctorAsync({ env = process.env, harnessId, checkAcl = true, checkStorageAcl, inspectRootAcl, aclScriptPath } = {}) {
  const effEnv = scopedEnv(env, harnessId);
  const redact = makeRedactor();
  const prefix = collectStandaloneDoctorPrefix({ effEnv, redact });

  let extensionPresent = false;
  let aclCheck = null;
  let extensionCaughtError = null;
  try {
    const logicalBase = sharedExtensionDataPath(effEnv);
    if (lstatSync(logicalBase, { throwIfNoEntry: false })?.isSymbolicLink()) {
      aclCheck = {
        ok: false,
        code: 'STORAGE_REPARSE_POINT_DENIED',
        reparsePoint: true,
        ruleHint: { kind: 'reparse_point', target: 'root' },
      };
    } else {
      const base = sharedExtensionDataRoot(effEnv);
      extensionPresent = detectExtensionPresence(base);
      if (checkAcl !== false || typeof checkStorageAcl === 'function' || typeof inspectRootAcl === 'function') {
        aclCheck = await inspectStandaloneExtensionStorageAclAsync(base, { checkStorageAcl, inspectRootAcl, redact, aclScriptPath });
      }
    }
  } catch (err) {
    extensionCaughtError = redact(err.message);
  }
  return finalizeStandaloneDoctorReport({ effEnv, prefix, extensionPresent, aclCheck, extensionCaughtError });
}

function parseScalarCliValue(key, raw) {
  const meta = STANDALONE_FIELD_META[key];
  if (!meta) throw makeError('STANDALONE_SETTINGS_UNKNOWN_KEY', `Setting "${key}" is not allowed in standalone settings.`);
  if (raw === 'null' || raw === 'default') return null;
  if (meta.type === 'boolean') {
    const low = String(raw).trim().toLowerCase();
    if (['true', '1', 'on', 'yes'].includes(low)) return true;
    if (['false', '0', 'off', 'no'].includes(low)) return false;
    throw makeError('STANDALONE_SETTINGS_INVALID_VALUE', `Setting "${key}" expects true or false.`);
  }
  if (meta.type === 'integer') {
    const num = Number(raw);
    if (!Number.isInteger(num)) throw makeError('STANDALONE_SETTINGS_INVALID_VALUE', `Setting "${key}" expects an integer.`);
    return num;
  }
  return validateStandaloneSettingValue(key, raw);
}

const HOST_PREF_ID_RE = /^[a-z][a-zA-Z0-9_-]{0,63}$/;
const HOST_PREF_SECTIONS = new Set(['browser', 'work', 'extra']);

function isDshHostEnvFlag(env) {
  const raw = String(env?.WCU_DSH_HOST ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

function parseOptionalExpectedVersion(raw, fieldName = 'expectedVersion') {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    throw makeError('INVALID_EXPECTED_VERSION', `${fieldName} must be a non-negative safe integer.`);
  }
  return raw;
}

function serializeHostPreferences(adapter) {
  if (!adapter || typeof adapter.items !== 'function') return null;
  const rawItems = adapter.items();
  if (!Array.isArray(rawItems) || rawItems.length === 0) return null;
  const items = [];
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.id !== 'string' || !HOST_PREF_ID_RE.test(item.id)) continue;
    if (typeof item.label !== 'string' || !item.label.trim()) continue;
    const section = HOST_PREF_SECTIONS.has(item.section) ? item.section : 'extra';
    items.push({
      id: item.id,
      section,
      type: 'boolean',
      label: String(item.label).slice(0, 120),
      ...(typeof item.labelEn === 'string' ? { labelEn: item.labelEn.slice(0, 120) } : {}),
      ...(typeof item.description === 'string' ? { description: item.description.slice(0, 320) } : {}),
      ...(typeof item.descriptionEn === 'string' ? { descriptionEn: item.descriptionEn.slice(0, 320) } : {}),
      ...(typeof item.badge === 'string' ? { badge: item.badge.slice(0, 64) } : {}),
      ...(typeof item.badgeEn === 'string' ? { badgeEn: item.badgeEn.slice(0, 64) } : {}),
      value: Boolean(item.value),
    });
  }
  if (items.length === 0) return null;
  const rawVer = typeof adapter.version === 'function' ? adapter.version() : 0;
  const version = Number.isSafeInteger(rawVer) && rawVer >= 0 ? rawVer : 0;
  return {
    title: typeof adapter.title === 'string' ? adapter.title.slice(0, 80) : '',
    version,
    items,
  };
}

function validateHostPreferencePatch(rawPatch, serializedPrefs) {
  if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
    throw makeError('INVALID_HOST_PREFERENCE', 'hostPatch must be a plain JSON object.');
  }
  if (!serializedPrefs || !Array.isArray(serializedPrefs.items)) {
    throw makeError('HOST_PREFERENCES_UNAVAILABLE', 'No host preference extensions are registered for this session.');
  }
  const allowedIds = new Set(serializedPrefs.items.map(it => it.id));
  const cleaned = {};
  for (const [key, val] of Object.entries(rawPatch)) {
    if (!HOST_PREF_ID_RE.test(key) || !allowedIds.has(key)) {
      throw makeError('INVALID_HOST_PREFERENCE', `Host preference "${key}" is not allowed.`);
    }
    if (typeof val !== 'boolean') {
      throw makeError('INVALID_HOST_PREFERENCE', `Host preference "${key}" must be a boolean.`);
    }
    cleaned[key] = val;
  }
  return cleaned;
}

function isInsideOrSameDir(baseDir, candidatePath) {
  const rel = path.relative(baseDir, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function verifyBundledHarnessEntryBeforeImport(realRoot) {
  const pkgPath = path.join(realRoot, 'package.json');
  const pkgSt = lstatSync(pkgPath, { throwIfNoEntry: false });
  if (!pkgSt || pkgSt.isSymbolicLink() || !pkgSt.isFile()) return null;
  const rootPkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  if (rootPkg?.name !== 'dsh-computer-use-win') return null;
  if (typeof rootPkg?.version !== 'string' || !rootPkg.version.trim()) return null;
  const harnessDir = path.join(realRoot, 'harness');
  const harnessDirSt = lstatSync(harnessDir, { throwIfNoEntry: false });
  if (!harnessDirSt || harnessDirSt.isSymbolicLink() || !harnessDirSt.isDirectory()) return null;
  const entryPath = path.join(harnessDir, 'install-harness.mjs');
  const entrySt = lstatSync(entryPath, { throwIfNoEntry: false });
  if (!entrySt || entrySt.isSymbolicLink() || !entrySt.isFile()) return null;
  const realEntry = realpathSync.native(entryPath);
  if (!isInsideOrSameDir(realRoot, realEntry)) return null;
  return realEntry;
}

export async function loadOptionalSiblingHostPreferences(effEnv, { rawEnv = effEnv, packageRoot = PACKAGE_ROOT, explicitHarnessId } = {}) {
  if (isDshHostEnvFlag(rawEnv) || isDshHostEnvFlag(effEnv)) return null;
  const harnessId = typeof explicitHarnessId === 'string' ? explicitHarnessId.trim() : '';
  if (!harnessId || harnessId.toLowerCase() !== 'antigravity') return null;
  try {
    const absRoot = path.resolve(packageRoot);
    if (/[/\\]\.pnpm[/\\]/i.test(absRoot)) return null;
    const realRoot = realpathSync.native(absRoot);
    if (/[/\\]\.pnpm[/\\]/i.test(realRoot)) return null;
    const parentDir = path.dirname(realRoot);

    if (path.basename(parentDir).toLowerCase() === 'node_modules') {
      const prefixDir = path.dirname(parentDir);
      // Refuse DSH Desktop profiles AND project-local node_modules BEFORE any dynamic import.
      if (existsSync(path.join(prefixDir, 'package.json'))) return null;
    }

    const candidate = verifyBundledHarnessEntryBeforeImport(realRoot);
    if (!candidate) return null;
    const kit = await import(pathToFileURL(candidate).href);
    if (kit?.KIT_PACKAGE_NAME !== 'dsh-computer-use-win') return null;
    if (kit?.EXPECTED_RUNTIME_API_VERSION !== 1) return null;
    if (typeof kit?.createHarnessSettingsExtension !== 'function') return null;
    return await kit.createHarnessSettingsExtension({ harnessId, env: effEnv, kitRoot: realRoot });
  } catch {
    return null;
  }
}

const CSP_HEADER = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

function applySecurityHeaders(res, contentType) {
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Security-Policy', CSP_HEADER);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
}

function sendJson(res, status, payload) {
  applySecurityHeaders(res, 'application/json; charset=utf-8');
  res.writeHead(status);
  res.end(JSON.stringify(payload));
}

function readLimitedJson(req) {
  return new Promise((resolve, reject) => {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.startsWith('application/json')) {
      reject(Object.assign(new Error('Content-Type must be application/json'), { status: 415 }));
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', chunk => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        req.resume();
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        const parsed = text.trim() ? JSON.parse(text) : {};
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('JSON body must be an object'), { status: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', err => {
      if (!settled) { settled = true; reject(err); }
    });
  });
}

function classifyStandaloneAclResetError(err) {
  const code = typeof err?.code === 'string' ? err.code : '';
  const errText = `${String(err?.stderr || '')}\n${String(err?.message || err || '')}`;
  if (code === 'WCU_ACL_RESET_CONFIRMATION_REQUIRED' || code === 'CONFIRMATION_REQUIRED') {
    return {
      status: 400,
      code: 'CONFIRMATION_REQUIRED',
      message: '请先明确确认后，再重设 CUWin 数据目录权限。',
      messageEn: 'Explicit confirmation is required before resetting CUWin data folder permissions.',
    };
  }
  if (code === 'WCU_ACL_RESET_OWNER_DENIED') {
    return {
      status: 400,
      code: 'WCU_ACL_RESET_OWNER_DENIED',
      message: '数据目录所有者不是当前账户或本机管理员，出于安全限制已拒绝重设权限；请先核对目录归属或改用私有 NTFS 目录，详见 README [WCU-ACL]。',
      messageEn: 'Refused to reset permissions because the data folder is not owned by your account or local Administrators; verify folder ownership or use a private NTFS folder per README [WCU-ACL].',
    };
  }
  if (
    code === 'ELOOP' ||
    /reparse\s+point\s+is\s+not\s+allowed|hard\s+link\s+is\s+not\s+allowed|\[WCU-ACL-HARDLINK-DENIED\]|symlink\s+or\s+junction|reparse\s*point|\bELOOP\b/i.test(errText)
  ) {
    return {
      status: 400,
      code: code === 'ELOOP' ? 'ELOOP' : 'STORAGE_REPARSE_POINT_DENIED',
      message: '检测到数据目录或其子项包含符号链接、目录联接或硬链接，出于安全限制已拒绝重设权限；请改用真实私有 NTFS 目录，详见 README [WCU-ACL]。',
      messageEn: 'Refused to reset permissions because the data folder or a child entry is a symlink, junction, or hard link; use a real private NTFS folder per README [WCU-ACL].',
    };
  }
  if (err?.killed || code === 'ETIMEDOUT' || err?.signal === 'SIGTERM') {
    return {
      status: 504,
      code: 'WCU_ACL_RESET_TIMEOUT',
      message: '重设 CUWin 数据目录权限超时（超过 45 秒）；该操作具有幂等性，不会修改父目录，可安全重试。',
      messageEn: 'Resetting CUWin data folder permissions timed out (exceeded 45 s); this operation is idempotent and never modifies parent folders, so it is safe to retry.',
    };
  }
  if (code === 'WCU_ACL_RESET_UNSAFE_PATH') {
    return {
      status: 400,
      code: 'WCU_ACL_RESET_UNSAFE_PATH',
      message: '目标目录不符合 CUWin 自身私有数据目录安全边界，已拒绝重设权限（绝不修改父目录或系统目录）；请检查安装环境与 README [WCU-ACL]。',
      messageEn: 'Refused to reset permissions because the resolved folder is outside the allowed CUWin private data directory boundary (parent and system folders are never modified); see README [WCU-ACL].',
    };
  }
  if (
    code === 'STORAGE_ACL_DENIED' ||
    /\[WCU-ACL\]|private\s+NTFS\s+folder|Check\s+(?:explicit|inherited)\s+Allow\s+rule|Check\s+owner\s+on/i.test(errText)
  ) {
    const ruleHint = parseSanitizedAclRuleHint(errText, { includeRawSid: false });
    const hintZh = formatAclRuleHintText(ruleHint, { isEn: false });
    const hintEn = formatAclRuleHintText(ruleHint, { isEn: true });
    return {
      status: 400,
      code: 'STORAGE_ACL_DENIED',
      message: hintZh || '重设数据目录权限后仍未通过私有 NTFS ACL 校验，请按 README [WCU-ACL] 使用 icacls 核对权限或改用私有 NTFS 目录。',
      messageEn: hintEn || 'Data folder still failed private NTFS ACL verification after reset; inspect with icacls or use a private NTFS folder per README [WCU-ACL].',
    };
  }
  return {
    status: 500,
    code: 'WCU_ACL_RESET_FAILED',
    message: '重设 CUWin 数据目录权限失败；请确认当前账户具备权限后按 README [WCU-ACL] 手动核对目录权限。',
    messageEn: 'Failed to reset CUWin data folder permissions; verify account permissions and inspect folder ACLs per README [WCU-ACL].',
  };
}

export async function startSettingsWebServer({
  env = process.env,
  harnessId,
  idleSeconds = DEFAULT_IDLE_SECONDS,
  pairTtlMs = DEFAULT_PAIR_TTL_MS,
  checkAcl = true,
  checkUpdateFn = null,
  hostPreferences = null,
  resetStorageAcl = null,
} = {}) {
  const effEnv = scopedEnv(env, harnessId);
  const harnessNamespace = effEnv.WCU_HARNESS_ID || 'wincu';
  const startupBrand = resolveStartupIdentity({ ...effEnv, WCU_HARNESS_ID: harnessNamespace }).displayBrand;
  const harnessDisplayName = CURATED_HARNESS_BRANDS[harnessNamespace]?.name || (harnessNamespace === 'wincu' ? '独立 MCP' : startupBrand.name);
  const defaultIndicatorTexts = {
    zh: resolveBrandedIndicatorText('', 'zh', startupBrand),
    en: resolveBrandedIndicatorText('', 'en', startupBrand),
  };
  const packageVersion = getPackageVersion();
  const redact = makeRedactor();
  const settingsFile = standaloneSettingsPath(effEnv);
  const resumeFile = standaloneResumePath(effEnv);
  if (!settingsFile) {
    throw makeError('STANDALONE_SETTINGS_UNAVAILABLE', 'Standalone settings Web UI is disabled in DSH host mode.');
  }
  const pairCode = randomBytes(32).toString('hex');
  const pairExpiresAt = Date.now() + pairTtlMs;
  let pairConsumed = false;
  let pairAttempts = 0;
  const MAX_PAIR_ATTEMPTS = 5;
  let activeSessionToken = null;
  let expectedHost = '';
  let expectedOrigin = '';
  let closed = false;
  let idleTimer = null;

  const server = http.createServer(async (req, res) => {
    try {
      touchIdle();
      // 1. Exact Host header check (prevents DNS rebinding & alternate Host headers)
      if (String(req.headers.host || '') !== expectedHost) {
        sendJson(res, 403, { error: 'FORBIDDEN_HOST' });
        return;
      }
      const rawUrl = String(req.url || '/');
      if (rawUrl.includes('?')) {
        // Refuse query strings (especially ?token=...) on all routes!
        sendJson(res, 400, { error: 'QUERY_PARAMETERS_NOT_ALLOWED' });
        return;
      }
      const method = req.method || 'GET';

      // Static read-only assets (ZERO sensitive data)
      if (method === 'GET' && rawUrl === '/') {
        applySecurityHeaders(res, 'text/html; charset=utf-8');
        res.writeHead(200);
        res.end(SHELL_HTML);
        return;
      }
      if (method === 'GET' && rawUrl === '/app.css') {
        applySecurityHeaders(res, 'text/css; charset=utf-8');
        res.writeHead(200);
        res.end(SHELL_CSS);
        return;
      }
      if (method === 'GET' && rawUrl === '/app.js') {
        applySecurityHeaders(res, 'application/javascript; charset=utf-8');
        res.writeHead(200);
        res.end(SHELL_JS);
        return;
      }

      // Reject CORS preflight or cross-origin requests unconditionally
      if (method === 'OPTIONS') {
        sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
        return;
      }

      // Strict Fetch Metadata & Origin check on ALL state-changing POST endpoints
      if (method === 'POST') {
        if (String(req.headers.origin || '') !== expectedOrigin) {
          sendJson(res, 403, { error: 'FORBIDDEN_ORIGIN' });
          return;
        }
        const fetchSite = req.headers['sec-fetch-site'];
        if (fetchSite !== undefined && String(fetchSite) !== 'same-origin') {
          sendJson(res, 403, { error: 'FORBIDDEN_FETCH_SITE' });
          return;
        }
      }

      // One-time pairing exchange -> returns in-memory session token
      if (method === 'POST' && rawUrl === '/api/pair') {
        const body = await readLimitedJson(req);
        if (pairConsumed || pairAttempts >= MAX_PAIR_ATTEMPTS || Date.now() > pairExpiresAt) {
          sendJson(res, 401, { error: 'PAIR_CODE_EXPIRED_OR_USED' });
          return;
        }
        if (!safeTokenEquals(String(body.pairCode || ''), pairCode)) {
          pairAttempts += 1;
          if (pairAttempts >= MAX_PAIR_ATTEMPTS) pairConsumed = true;
          sendJson(res, 401, { error: 'INVALID_PAIR_CODE' });
          return;
        }
        pairConsumed = true;
        activeSessionToken = randomBytes(32).toString('hex');
        sendJson(res, 200, { ok: true, token: activeSessionToken });
        return;
      }

      // Every other /api/* route requires valid in-memory X-WCU-Token header
      const suppliedToken = String(req.headers['x-wcu-token'] || '');
      if (!activeSessionToken || !safeTokenEquals(suppliedToken, activeSessionToken)) {
        sendJson(res, 401, { error: 'UNAUTHORIZED' });
        return;
      }

      if (method === 'GET' && rawUrl === '/api/state') {
        try {
          const record = readStandaloneSettingsRecord(settingsFile, { env: effEnv });
          sendJson(res, 200, {
            ok: true,
            version: record.version,
            updatedAt: record.updatedAt,
            settings: record.settings,
            effective: record.effective,
            hotFields: STANDALONE_HOT_FIELDS,
            restartFields: STANDALONE_RESTART_FIELDS,
            meta: STANDALONE_FIELD_META,
            harnessNamespace,
            harnessDisplayName,
            defaultIndicatorTexts,
            packageVersion,
            hostPreferences: serializeHostPreferences(hostPreferences),
          });
        } catch (err) {
          const code = err?.code || 'STANDALONE_SETTINGS_UNREADABLE';
          const isConfirmedCorrupt = code === 'STANDALONE_SETTINGS_CORRUPT';
          const status = isConfirmedCorrupt ? 422
            : code === 'STANDALONE_SETTINGS_TOO_LARGE' ? 422
            : (code === 'STANDALONE_SETTINGS_UNSAFE_PATH' || code === 'INVALID_WCU_DATA_DIR' || err?.fsCode === 'EACCES' || err?.fsCode === 'EPERM') ? 403
            : (err?.fsCode === 'EBUSY' ? 503 : 500);
          sendJson(res, status, {
            ok: false,
            error: redact(err.message),
            code,
            corrupt: isConfirmedCorrupt,
            recoverable: isConfirmedCorrupt,
            ...(isConfirmedCorrupt && typeof err.contentHash === 'string' ? { corruptHash: err.contentHash } : {}),
            harnessNamespace,
            harnessDisplayName,
            packageVersion,
          });
        }
        return;
      }

      if (method === 'POST' && rawUrl === '/api/settings/recover') {
        const body = await readLimitedJson(req);
        const allowedKeys = new Set(['confirmed', 'expectedCorruptHash']);
        const unsupportedKeys = Object.keys(body).filter(k => !allowedKeys.has(k));
        if (unsupportedKeys.length > 0) {
          sendJson(res, 400, {
            ok: false,
            recovered: false,
            error: 'UNSUPPORTED_FIELD',
            code: 'UNSUPPORTED_FIELD',
          });
          return;
        }
        if (body.confirmed !== true) {
          sendJson(res, 400, {
            ok: false,
            recovered: false,
            error: 'CONFIRMATION_REQUIRED',
            code: 'CONFIRMATION_REQUIRED',
            message: '请先明确确认后，再备份损坏配置并恢复默认设置。',
            messageEn: 'Explicit confirmation is required before backing up the corrupt file and resetting to defaults.',
          });
          return;
        }
        if (typeof body.expectedCorruptHash !== 'string' || !/^[a-f0-9]{64}$/i.test(body.expectedCorruptHash)) {
          sendJson(res, 400, {
            ok: false,
            recovered: false,
            error: 'INVALID_EXPECTED_CORRUPT_HASH',
            code: 'INVALID_EXPECTED_CORRUPT_HASH',
            message: '缺少或无效的损坏配置文件校验摘要，请刷新页面后重新确认恢复。',
            messageEn: 'A valid corrupt settings digest (expectedCorruptHash) is required; reload and confirm recovery again.',
          });
          return;
        }
        const expectedCorruptHash = body.expectedCorruptHash.toLowerCase();
        try {
          const recovered = await recoverCorruptStandaloneSettings({
            env: effEnv,
            filePath: settingsFile,
            expectedCorruptHash,
            checkAcl,
          });
          sendJson(res, 200, {
            ok: true,
            recovered: true,
            backupFile: recovered.backupFile,
            version: recovered.version,
            updatedAt: recovered.updatedAt,
            settings: recovered.settings,
            effective: recovered.effective,
            hotFields: STANDALONE_HOT_FIELDS,
            restartFields: STANDALONE_RESTART_FIELDS,
            meta: STANDALONE_FIELD_META,
            harnessNamespace,
            harnessDisplayName,
            defaultIndicatorTexts,
            packageVersion,
            hostPreferences: serializeHostPreferences(hostPreferences),
            restartRequired: recovered.restartRequired,
          });
        } catch (err) {
          const code = err?.code || 'RECOVERY_ERROR';
          const status = (code === 'STANDALONE_SETTINGS_ALREADY_VALID' || code === 'STANDALONE_SETTINGS_CONCURRENT_MODIFICATION') ? 409
            : code === 'STANDALONE_SETTINGS_LOCK_TIMEOUT' ? 503
            : code === 'STANDALONE_SETTINGS_TOO_LARGE' ? 422
            : (code === 'STANDALONE_SETTINGS_UNSAFE_PATH' || code === 'INVALID_WCU_DATA_DIR' || code === 'WCU_DATA_ROOT_ACL_FAILED' || err?.fsCode === 'EACCES' || err?.fsCode === 'EPERM') ? 403
            : (code === 'STANDALONE_SETTINGS_UNREADABLE' && err?.fsCode === 'EBUSY') ? 503
            : (code === 'STANDALONE_SETTINGS_UNREADABLE' || code === 'STANDALONE_SETTINGS_BACKUP_FAILED') ? 500
            : 400;
          sendJson(res, status, {
            ok: false,
            recovered: false,
            error: redact(err.message),
            code,
          });
        }
        return;
      }

      if (method === 'GET' && rawUrl === '/api/doctor') {
        sendJson(res, 200, await runStandaloneDoctorAsync({ env: effEnv, checkAcl }));
        return;
      }

      if (method === 'POST' && rawUrl === '/api/doctor/reset-storage-acl') {
        const body = await readLimitedJson(req);
        const unsupportedKeys = Object.keys(body).filter(k => k !== 'confirmed');
        if (
          body.root !== undefined ||
          body.path !== undefined ||
          body.dir !== undefined ||
          body.target !== undefined ||
          unsupportedKeys.length > 0
        ) {
          sendJson(res, 400, {
            ok: false,
            reset: false,
            error: 'UNSUPPORTED_FIELD',
            code: 'UNSUPPORTED_FIELD',
            message: '不允许传入自定义路径或其他未授权字段；权限重设仅针对 CUWin 默认数据目录。',
            messageEn: 'Custom paths and unsupported fields are not allowed; permission reset only targets the default CUWin data folder.',
          });
          return;
        }
        if (body.confirmed !== true) {
          sendJson(res, 400, {
            ok: false,
            reset: false,
            error: 'CONFIRMATION_REQUIRED',
            code: 'CONFIRMATION_REQUIRED',
            message: '请先明确确认后，再重设 CUWin 数据目录权限。',
            messageEn: 'Explicit confirmation is required before resetting CUWin data folder permissions.',
          });
          return;
        }
        try {
          if (typeof resetStorageAcl === 'function') {
            await resetStorageAcl({ pluginRoot: PACKAGE_ROOT, confirmExplicit: true, env: effEnv });
          } else {
            const extInstallMod = await import('./browser-extension-install.mjs');
            if (typeof extInstallMod?.resetExtensionStorageAcl !== 'function') {
              throw makeError('WCU_ACL_RESET_UNAVAILABLE', 'Storage ACL reset helper is unavailable.');
            }
            await extInstallMod.resetExtensionStorageAcl({
              pluginRoot: PACKAGE_ROOT,
              confirmExplicit: true,
              env: effEnv,
            });
          }
          const doctor = await runStandaloneDoctorAsync({ env: effEnv, checkAcl });
          sendJson(res, 200, { ok: true, reset: true, doctor });
        } catch (err) {
          const failure = classifyStandaloneAclResetError(err);
          let doctor = null;
          try {
            doctor = await runStandaloneDoctorAsync({ env: effEnv, checkAcl });
          } catch {}
          sendJson(res, failure.status, {
            ok: false,
            reset: false,
            error: failure.code,
            code: failure.code,
            message: failure.message,
            messageEn: failure.messageEn,
            doctor,
          });
        }
        return;
      }

      if (method === 'GET' && rawUrl === '/api/update-check') {
        try {
          const checker = typeof checkUpdateFn === 'function' ? checkUpdateFn : checkStandaloneNpmUpdate;
          const info = await checker({ currentVersion: getPackageVersion() });
          sendJson(res, 200, info);
        } catch (err) {
          sendJson(res, 502, { error: err?.message || 'Update check failed', code: err?.updateCode || 'NPM_CHECK_FAILED' });
        }
        return;
      }

      if (method === 'POST' && rawUrl === '/api/settings') {
        const body = await readLimitedJson(req);
        if (!body.patch || typeof body.patch !== 'object' || Array.isArray(body.patch)) {
          sendJson(res, 400, { error: 'MISSING_PATCH_OBJECT' });
          return;
        }
        let mainSaved = null;
        try {
          const expectedVersion = parseOptionalExpectedVersion(body.expectedVersion, 'expectedVersion');
          const expectedHostVersion = parseOptionalExpectedVersion(body.expectedHostVersion, 'expectedHostVersion');
          const hasMainKeys = Object.keys(body.patch).length > 0;
          const currentHostPrefs = serializeHostPreferences(hostPreferences);
          let validatedHostPatch = null;
          if (body.hostPatch !== undefined) {
            validatedHostPatch = validateHostPreferencePatch(body.hostPatch, currentHostPrefs);
          }
          const hasHostKeys = Boolean(validatedHostPatch && Object.keys(validatedHostPatch).length > 0);

          // Preflight BOTH main settings and host preferences BEFORE committing either side
          // so mixed-save validation/ownership/version conflicts fail cleanly with zero partial mutation.
          const currentRec = readStandaloneSettingsRecord(settingsFile, { env: effEnv });
          if (expectedVersion !== undefined && currentRec.version !== expectedVersion) {
            const conflict = makeError('STANDALONE_SETTINGS_VERSION_CONFLICT', `Expected version ${expectedVersion}, found ${currentRec.version}.`);
            conflict.currentVersion = currentRec.version;
            throw conflict;
          }
          if (hasMainKeys) {
            validateStandalonePatch(body.patch, currentRec.settings);
          }
          if (hasHostKeys) {
            if (typeof hostPreferences?.apply !== 'function') {
              throw makeError('HOST_PREFERENCES_UNAVAILABLE', 'Host preference extension is read-only.');
            }
            if (expectedHostVersion !== undefined && currentHostPrefs && currentHostPrefs.version !== expectedHostVersion) {
              const hConflict = makeError(
                'HOST_PREFERENCE_VERSION_CONFLICT',
                `Expected host preference version ${expectedHostVersion}, found ${currentHostPrefs.version}.`,
              );
              hConflict.currentHostVersion = currentHostPrefs.version;
              throw hConflict;
            }
            if (typeof hostPreferences.preflight === 'function') {
              await hostPreferences.preflight(validatedHostPatch, { expectedVersion: expectedHostVersion });
            }
          }

          let saved;
          if (hasMainKeys || !hasHostKeys) {
            saved = await writeStandaloneSettingsPatch(body.patch, {
              env: effEnv,
              filePath: settingsFile,
              expectedVersion,
              checkAcl,
            });
            if (hasMainKeys) mainSaved = saved;
          } else {
            saved = {
              version: currentRec.version,
              updatedAt: currentRec.updatedAt,
              settings: currentRec.settings,
              effective: currentRec.effective,
              hotChanged: [],
              restartChanged: [],
              restartRequired: false,
            };
          }

          let hostApplied = null;
          let hostMessage = '';
          if (hasHostKeys) {
            const hostRes = await hostPreferences.apply(validatedHostPatch, { expectedVersion: expectedHostVersion });
            hostApplied = hostRes?.applied ?? Object.keys(validatedHostPatch);
            hostMessage = typeof hostRes?.message === 'string' ? hostRes.message.slice(0, 240) : '';
          }
          sendJson(res, 200, {
            ok: true,
            version: saved.version,
            updatedAt: saved.updatedAt,
            settings: saved.settings,
            effective: saved.effective,
            hotChanged: saved.hotChanged,
            restartChanged: saved.restartChanged,
            restartRequired: saved.restartRequired,
            hostPreferences: serializeHostPreferences(hostPreferences),
            ...(hostApplied ? { hostApplied, hostMessage } : {}),
          });
        } catch (err) {
          const isConflict = err.code === 'STANDALONE_SETTINGS_VERSION_CONFLICT'
            || err.code === 'HOST_PREFERENCE_VERSION_CONFLICT';
          const isLockBusy = err.code === 'STANDALONE_SETTINGS_LOCK_TIMEOUT'
            || err.code === 'INSTALLER_LOCK_TIMEOUT'
            || err.code === 'EXPERIENCE_BUSY';
          const status = isConflict ? 409 : (isLockBusy ? 503 : 400);
          sendJson(res, status, {
            error: err.message,
            code: err.code || 'SETTINGS_ERROR',
            ...(err.currentVersion !== undefined ? { currentVersion: err.currentVersion } : {}),
            ...(err.currentHostVersion !== undefined ? { currentHostVersion: err.currentHostVersion } : {}),
            ...(mainSaved ? {
              partialSuccess: true,
              mainSaved: true,
              version: mainSaved.version,
              updatedAt: mainSaved.updatedAt,
              settings: mainSaved.settings,
              effective: mainSaved.effective,
              hotChanged: mainSaved.hotChanged,
              restartChanged: mainSaved.restartChanged,
              restartRequired: mainSaved.restartRequired,
              hostPreferences: serializeHostPreferences(hostPreferences),
            } : {}),
          });
        }
        return;
      }

      if (method === 'POST' && rawUrl === '/api/reset') {
        const body = await readLimitedJson(req);
        try {
          const expectedVersion = parseOptionalExpectedVersion(body.expectedVersion, 'expectedVersion');
          const saved = await resetStandaloneSettings({
            env: effEnv,
            filePath: settingsFile,
            expectedVersion,
            checkAcl,
          });
          sendJson(res, 200, {
            ok: true,
            version: saved.version,
            updatedAt: saved.updatedAt,
            settings: saved.settings,
            effective: saved.effective,
            restartRequired: saved.restartRequired,
          });
        } catch (err) {
          const code = err?.code || 'RESET_ERROR';
          const status = code === 'STANDALONE_SETTINGS_VERSION_CONFLICT' ? 409
            : code === 'STANDALONE_SETTINGS_LOCK_TIMEOUT' ? 503
            : (code === 'STANDALONE_SETTINGS_UNSAFE_PATH' || code === 'INVALID_WCU_DATA_DIR' || code === 'WCU_DATA_ROOT_ACL_FAILED' || err?.fsCode === 'EACCES' || err?.fsCode === 'EPERM') ? 403
            : (code === 'STANDALONE_SETTINGS_UNREADABLE' && err?.fsCode === 'EBUSY') ? 503
            : code === 'STANDALONE_SETTINGS_UNREADABLE' ? 500
            : 400;
          sendJson(res, status, { error: redact(err.message), code });
        }
        return;
      }

      if (method === 'POST' && rawUrl === '/api/resume') {
        const body = await readLimitedJson(req);
        try {
          const all = body.all === true;
          const pid = body.pid !== undefined ? parseStrictPositivePid(body.pid) : undefined;
          const sig = await writeStandaloneResumeSignal({ filePath: resumeFile, pid, all, checkAcl });
          sendJson(res, 200, { ok: true, scope: sig.scope, resumedAt: sig.resumedAt, ...(sig.targetPid ? { targetPid: sig.targetPid } : {}) });
        } catch (err) {
          const status = err.code === 'STANDALONE_SETTINGS_LOCK_TIMEOUT' ? 503 : 400;
          sendJson(res, status, { error: err.message, code: err.code || 'INVALID_RESUME_TARGET' });
        }
        return;
      }

      if (method === 'POST' && rawUrl === '/api/shutdown') {
        await readLimitedJson(req);
        sendJson(res, 200, { ok: true, closing: true });
        setTimeout(() => { void close(); }, 25).unref?.();
        return;
      }

      sendJson(res, 404, { error: 'NOT_FOUND' });
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500;
      if (status === 413) res.setHeader('Connection', 'close');
      sendJson(res, status, { error: status === 500 ? 'INTERNAL_ERROR' : err.message });
    }
  });

  const close = () => {
    if (closed) return Promise.resolve();
    closed = true;
    clearTimeout(idleTimer);
    return new Promise(resolve => server.close(() => resolve()));
  };

  const idleMs = Math.max(5, Number(idleSeconds) || DEFAULT_IDLE_SECONDS) * 1000;
  function touchIdle() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { void close(); }, idleMs);
    idleTimer.unref?.();
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  expectedHost = `127.0.0.1:${port}`;
  expectedOrigin = `http://${expectedHost}`;
  touchIdle();

  return {
    host: expectedHost,
    origin: expectedOrigin,
    port,
    pairCode,
    urlWithFragment: `${expectedOrigin}/#pair=${pairCode}`,
    baseUrl: `${expectedOrigin}/`,
    close,
    server,
  };
}

export async function runSettingsWebCli({
  env = process.env,
  harnessId,
  idleSeconds = DEFAULT_IDLE_SECONDS,
  noOpen = false,
  manualPair = false,
  hostPreferences = null,
} = {}) {
  const effEnv = scopedEnv(env, harnessId);
  const idleSec = Number.isFinite(Number(idleSeconds)) ? Number(idleSeconds) : DEFAULT_IDLE_SECONDS;
  const explicitHarness = typeof harnessId === 'string' && harnessId.trim().toLowerCase() === 'antigravity';
  const resolvedHostPrefs = hostPreferences ?? (explicitHarness
    ? await loadOptionalSiblingHostPreferences(effEnv, { rawEnv: env, explicitHarnessId: harnessId })
    : null);
  const srv = await startSettingsWebServer({
    env: effEnv,
    idleSeconds: idleSec,
    hostPreferences: resolvedHostPrefs,
  });
  process.stdout.write(`Local settings UI listening at ${srv.baseUrl} (idle exit after ${idleSec}s).\n`);
  if (manualPair || noOpen) {
    process.stdout.write(`One-time pairing code (expires in 120s, never logged to URL): ${srv.pairCode}\n`);
    if (!noOpen) openBrowserQuiet(srv.baseUrl);
  } else {
    openBrowserQuiet(srv.urlWithFragment);
  }
  await new Promise(resolve => {
    srv.server.once('close', resolve);
    process.once('SIGINT', () => { void srv.close(); });
    process.once('SIGTERM', () => { void srv.close(); });
  });
  return 0;
}

function openBrowserQuiet(url) {
  if (process.platform === 'win32') {
    spawn('cmd.exe', ['/d', '/c', 'start', '', url], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
  }
}

function parseCliArgs(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (['--json', '--no-open', '--manual-pair', '--all', '--help', '-h'].includes(a)) {
      flags[a.replace(/^-+/, '')] = true;
    } else if (['--harness', '--expected-version', '--idle-seconds', '--pid'].includes(a)) {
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

function printUsage() {
  process.stdout.write([
    'wcu-settings — Standalone MCP settings & control CLI (non-DSH)',
    '',
    'Usage:',
    '  wcu-settings get [key] [--harness <id>] [--json]',
    '  wcu-settings set <key> <value> [--harness <id>] [--expected-version <n>] [--json]',
    '  wcu-settings reset [--harness <id>] [--expected-version <n>] [--json]',
    '  wcu-settings resume --pid <pid> | --all [--harness <id>] [--json]',
    '  wcu-settings doctor [--harness <id>] [--json]',
    '  wcu-settings check-update [--json]',
    '  wcu-settings web [--harness <id>] [--idle-seconds <n>] [--no-open] [--manual-pair]',
    '',
    `Hot-reload fields: ${STANDALONE_HOT_FIELDS.join(', ')}`,
    `Restart fields:    ${STANDALONE_RESTART_FIELDS.join(', ')}`,
    '',
  ].join('\n'));
}

function parseCliExpectedVersion(raw) {
  if (raw === undefined) return undefined;
  const s = String(raw).trim();
  if (!/^(?:0|[1-9]\d{0,15})$/.test(s)) {
    throw makeError('INVALID_EXPECTED_VERSION', `--expected-version must be a non-negative integer, got "${raw}".`);
  }
  return parseOptionalExpectedVersion(Number(s), 'expectedVersion');
}

export async function runCli(argv = process.argv.slice(2), env = process.env) {
  const { args, flags } = parseCliArgs(argv);
  const cmd = args[0];
  if (!cmd || flags.help || flags.h) {
    printUsage();
    return 0;
  }
  const effEnv = scopedEnv(env, flags.harness);

  if (cmd === 'get') {
    const key = args[1];
    const rec = readStandaloneSettingsRecord(effEnv);
    if (key) {
      if (!STANDALONE_ALLOWED_FIELDS.includes(key)) {
        throw makeError('STANDALONE_SETTINGS_UNKNOWN_KEY', `Setting "${key}" is not allowed in standalone settings.`);
      }
      const out = { key, value: rec.effective[key], overridden: Object.hasOwn(rec.settings, key), apply: STANDALONE_FIELD_META[key].apply, version: rec.version };
      if (flags.json) process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      else process.stdout.write(`${key} = ${JSON.stringify(out.value)} (${out.apply})\n`);
      return 0;
    }
    const out = { version: rec.version, updatedAt: rec.updatedAt, settings: rec.settings, effective: rec.effective };
    if (flags.json) process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    else {
      process.stdout.write(`Standalone settings (version=${rec.version}, namespace=${effEnv.WCU_HARNESS_ID || 'wincu'})\n`);
      for (const k of STANDALONE_ALLOWED_FIELDS) {
        const tag = STANDALONE_FIELD_META[k].apply === 'hot' ? 'hot' : 'restart';
        const mark = Object.hasOwn(rec.settings, k) ? '*' : ' ';
        process.stdout.write(`  ${mark} ${k.padEnd(26)} ${JSON.stringify(rec.effective[k]).padEnd(14)} [${tag}]\n`);
      }
    }
    return 0;
  }

  if (cmd === 'set') {
    const key = args[1];
    const rawVal = args[2];
    if (!key || rawVal === undefined) throw makeError('INVALID_ARGS', 'Usage: wcu-settings set <key> <value>');
    const val = parseScalarCliValue(key, rawVal);
    const expectedVersion = parseCliExpectedVersion(flags['expected-version']);
    const saved = await writeStandaloneSettingsPatch({ [key]: val }, { env: effEnv, expectedVersion });
    if (flags.json) process.stdout.write(JSON.stringify(saved, null, 2) + '\n');
    else {
      process.stdout.write(`Saved ${key} (version=${saved.version}). ${saved.restartRequired ? 'Restart the MCP server instance for this change to take effect.' : 'Applies live on next operation.'}\n`);
    }
    return 0;
  }

  if (cmd === 'reset') {
    const expectedVersion = parseCliExpectedVersion(flags['expected-version']);
    const saved = await resetStandaloneSettings({ env: effEnv, expectedVersion });
    if (flags.json) process.stdout.write(JSON.stringify(saved, null, 2) + '\n');
    else process.stdout.write(`Reset standalone settings to defaults (version=${saved.version}).\n`);
    return 0;
  }

  if (cmd === 'resume') {
    const pid = flags.pid !== undefined ? parseStrictPositivePid(flags.pid) : undefined;
    const all = Boolean(flags.all);
    const sig = await writeStandaloneResumeSignal({ env: effEnv, pid, all });
    if (flags.json) process.stdout.write(JSON.stringify({ ok: true, scope: sig.scope, resumedAt: sig.resumedAt, ...(sig.targetPid ? { targetPid: sig.targetPid } : {}) }, null, 2) + '\n');
    else process.stdout.write(`Resume signal written (scope=${sig.scope}${sig.targetPid ? `, pid=${sig.targetPid}` : ''}, resumedAt=${sig.resumedAt}).\n`);
    return 0;
  }

  if (cmd === 'doctor') {
    const report = runStandaloneDoctor({ env: effEnv });
    if (flags.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    else {
      process.stdout.write(`Windows Computer Use Standalone Doctor (v${report.packageVersion}, ok=${report.ok})\n`);
      for (const c of report.checks) {
        process.stdout.write(`  [${c.ok ? 'OK' : 'WARN'}] ${c.id}\n`);
      }
    }
    return report.ok ? 0 : 1;
  }

  if (cmd === 'check-update') {
    const info = await checkStandaloneNpmUpdate({ currentVersion: getPackageVersion() });
    if (flags.json) process.stdout.write(JSON.stringify(info, null, 2) + '\n');
    else if (info.updateAvailable) {
      process.stdout.write(`Update available: ${info.currentVersion} -> ${info.latestVersion} (via ${info.registry})\nRun: ${info.upgradeCommand}\nThen restart your MCP client(s).\n`);
    } else {
      process.stdout.write(`Up to date: v${info.currentVersion} (latest v${info.latestVersion} via ${info.registry}).\n`);
    }
    return 0;
  }

  if (cmd === 'web') {
    const idleSec = flags['idle-seconds'] !== undefined ? Number(flags['idle-seconds']) : DEFAULT_IDLE_SECONDS;
    return runSettingsWebCli({
      env,
      harnessId: flags.harness,
      idleSeconds: idleSec,
      noOpen: Boolean(flags['no-open']),
      manualPair: Boolean(flags['manual-pair']),
    });
  }

  throw makeError('INVALID_ARGS', `Unknown command "${cmd}". Run "wcu-settings --help".`);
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
  runCli(process.argv.slice(2)).then(
    code => { process.exitCode = code; },
    err => { process.stderr.write(`${err?.message ?? err}\n`); process.exitCode = 1; },
  );
}
