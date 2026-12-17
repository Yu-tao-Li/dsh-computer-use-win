// Assembles the AMO-compliant Firefox MV3 Browser Connector (0.2.0) by merging
// canonical shared 0.2.0 UI/policy/state files from extension/ with Firefox-specific
// runtime files from extension-firefox/. Supports --out <dir>, --zip <file>, and --check.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROMIUM_EXT = path.join(ROOT, 'extension');
const FIREFOX_SRC = path.join(ROOT, 'extension-firefox');

export const FIREFOX_SHARED_FILES = Object.freeze([
  'access-policy.js',
  'browser-tools.js',
  'diagnostics-buffer.js',
  'download-tracker.js',
  'library-requests.js',
  'popup.css',
  'session-store.js',
  'icons/icon-16.png',
  'icons/icon-32.png',
  'icons/icon-48.png',
  'icons/icon-128.png',
]);

export const FIREFOX_SPECIFIC_FILES = Object.freeze([
  'manifest.json',
  'fx-compat.js',
  'background.js',
  'content-agent.js',
  'popup.html',
  'library.html',
  // Firefox-specific UI takes precedence over shared Chromium assets, as in firefoxSourceEntries().
  '_locales/en/messages.json',
  '_locales/zh_CN/messages.json',
  'library.css',
  'library.js',
  'popup-update.js',
  'popup.js',
  'tab-access.js',
  'task-tab-groups.js',
]);

export function validateFirefoxManifest(manifest) {
  const errors = [];
  if (manifest.manifest_version !== 3) errors.push('manifest_version must be 3');
  if (!/^\d+\.\d+\.\d+$/.test(String(manifest.version || ''))) errors.push('version must be x.y.z');
  if (manifest.key) errors.push('Firefox manifest must not contain Chromium "key"');
  if (manifest.background?.service_worker) errors.push('Firefox MV3 manifest must use background.scripts, not service_worker');
  if (manifest.side_panel) errors.push('Firefox manifest must use sidebar_action, not side_panel');
  if (manifest.minimum_chrome_version) errors.push('Firefox manifest must not contain minimum_chrome_version');
  const gecko = manifest.browser_specific_settings?.gecko;
  if (!gecko?.id || !/@/.test(gecko.id)) errors.push('browser_specific_settings.gecko.id must be a valid email-style add-on ID');
  if (!gecko?.strict_min_version) errors.push('browser_specific_settings.gecko.strict_min_version is required');
  const reqData = gecko?.data_collection_permissions?.required;
  if (!Array.isArray(reqData) || reqData.length === 0) {
    errors.push('browser_specific_settings.gecko.data_collection_permissions.required is mandatory for AMO');
  } else if (Array.isArray(manifest.permissions) && manifest.permissions.includes('nativeMessaging') && reqData.includes('none')) {
    errors.push('AMO policy §6 covers nativeMessaging: data_collection_permissions.required must declare transmitted data categories instead of "none"');
  }
  if (!Array.isArray(manifest.background?.scripts) || !manifest.background.scripts.includes('background.js')) {
    errors.push('background.scripts must include background.js');
  }
  if (!Array.isArray(manifest.permissions) || !manifest.permissions.includes('nativeMessaging')) {
    errors.push('permissions must include nativeMessaging');
  }
  if (manifest.permissions?.includes('debugger')) {
    errors.push('Firefox does not support chrome.debugger permission');
  }
  return errors;
}

export function auditFirefoxSources(assembledDir) {
  const errors = [];
  const manifestPath = path.join(assembledDir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  errors.push(...validateFirefoxManifest(manifest));

  const allFiles = [...FIREFOX_SHARED_FILES, ...FIREFOX_SPECIFIC_FILES];
  for (const rel of allFiles) {
    const full = path.join(assembledDir, rel);
    if (!existsSync(full)) {
      errors.push(`Missing file in assembled Firefox extension: ${rel}`);
      continue;
    }
    if (rel.endsWith('.json')) {
      try { JSON.parse(readFileSync(full, 'utf8')); }
      catch (err) { errors.push(`Invalid JSON in ${rel}: ${err.message}`); }
    }
  }

  // Verify valid JS syntax across ALL assembled JS files (shared + Firefox-specific).
  for (const rel of allFiles.filter(f => f.endsWith('.js'))) {
    const full = path.join(assembledDir, rel);
    if (!existsSync(full)) continue;
    try {
      execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
    } catch (err) {
      errors.push(`Syntax error in ${rel}: ${String(err?.stderr || err?.message || err).slice(0, 200)}`);
    }
  }

  // Strict AMO static audit on Firefox-specific scripts: zero eval, zero new Function, zero innerHTML.
  for (const rel of ['fx-compat.js', 'background.js', 'content-agent.js']) {
    const full = path.join(assembledDir, rel);
    const src = readFileSync(full, 'utf8');
    if (/\beval\s*\(/.test(src)) errors.push(`AMO forbidden eval() in ${rel}`);
    if (/\bnew\s+Function\s*\(/.test(src)) errors.push(`AMO forbidden new Function() in ${rel}`);
    if (/\.(?:innerHTML|outerHTML)\s*=/.test(src) || /\binsertAdjacentHTML\s*\(/.test(src)) {
      errors.push(`AMO unsafe DOM HTML assignment in ${rel}`);
    }
    if (/\bdocument\.write\s*\(/.test(src)) errors.push(`AMO forbidden document.write() in ${rel}`);
    if (/__(?:NATIVE|FIXTURE)__/.test(src)) errors.push(`Unreplaced prototype placeholder in ${rel}`);
  }

  // Verify every script referenced by manifest.json exists in assembledDir.
  for (const script of manifest.background?.scripts ?? []) {
    if (!existsSync(path.join(assembledDir, script))) {
      errors.push(`manifest background.scripts references missing file: ${script}`);
    }
  }

  return { ok: errors.length === 0, errors, version: manifest.version, id: manifest.browser_specific_settings?.gecko?.id, fileCount: allFiles.length };
}

export function assembleFirefoxExtension(outDir, { chromiumExtDir = CHROMIUM_EXT, firefoxSrcDir = FIREFOX_SRC } = {}) {
  mkdirSync(outDir, { recursive: true });
  for (const rel of FIREFOX_SHARED_FILES) {
    const src = path.join(chromiumExtDir, rel);
    const dst = path.join(outDir, rel);
    mkdirSync(path.dirname(dst), { recursive: true });
    cpSync(src, dst, { force: true });
  }
  for (const rel of FIREFOX_SPECIFIC_FILES) {
    const src = path.join(firefoxSrcDir, rel);
    const dst = path.join(outDir, rel);
    mkdirSync(path.dirname(dst), { recursive: true });
    cpSync(src, dst, { force: true });
  }
  return auditFirefoxSources(outDir);
}

export function buildFirefoxZip(assembledDir, zipPath) {
  mkdirSync(path.dirname(zipPath), { recursive: true });
  rmSync(zipPath, { force: true });
  // Use Python zipfile for deterministic forward-slash POSIX paths required by Mozilla AMO & web-ext!
  const pyCode = [
    'import os, sys, zipfile',
    'src, dst = sys.argv[1], sys.argv[2]',
    'files = []',
    'for r, _, fs in os.walk(src):',
    '    for f in fs:',
    '        full = os.path.join(r, f)',
    '        rel = os.path.relpath(full, src).replace(os.sep, "/")',
    '        files.append((rel, full))',
    'files.sort()',
    'with zipfile.ZipFile(dst, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:',
    '    for rel, full in files:',
    '        zi = zipfile.ZipInfo(rel, date_time=(2026, 12, 17, 0, 0, 0))',
    '        zi.compress_type = zipfile.ZIP_DEFLATED',
    '        zi.external_attr = 0o644 << 16',
    '        with open(full, "rb") as fp:',
    '            zf.writestr(zi, fp.read())',
  ].join('\n');
  execFileSync('python', ['-c', pyCode, assembledDir, zipPath], { stdio: 'pipe', windowsHide: true });
  const data = readFileSync(zipPath);
  return {
    zipPath,
    bytes: data.length,
    sha256: createHash('sha256').update(data).digest('hex'),
  };
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let outDir = '';
  let zipPath = '';
  let checkOnly = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--out' && args[i + 1]) outDir = path.resolve(args[++i]);
    else if (args[i] === '--zip' && args[i + 1]) zipPath = path.resolve(args[++i]);
    else if (args[i] === '--check') checkOnly = true;
  }
  const tempDir = outDir ? null : mkdtempSync(path.join(os.tmpdir(), 'cuwin-fx-ext-'));
  const targetDir = outDir || tempDir;
  try {
    const audit = assembleFirefoxExtension(targetDir);
    if (!audit.ok) {
      console.error(JSON.stringify(audit, null, 2));
      process.exit(1);
    }
    const zipInfo = zipPath ? buildFirefoxZip(targetDir, zipPath) : null;
    console.log(JSON.stringify({ ...audit, ...(zipInfo ? { zip: zipInfo } : {}), checkOnly }));
  } finally {
    if (tempDir && !outDir) rmSync(tempDir, { recursive: true, force: true });
  }
}
