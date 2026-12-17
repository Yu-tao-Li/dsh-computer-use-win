import { spawnSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { buildClient } from './build-client.mjs';
import { HARNESS_CATALOG } from '../mcp/harness-catalog.mjs';
import { HARNESS_REGISTRY } from '../harness/install-harness.mjs';

const WORKSPACE_LOG_RE = /(?:^|\/)(?:FILE_LOG\.md|FILE_INDEX\.json|FILE_HISTORY\.jsonl|\.file-log\.lock)$/i;

async function collectFiles(dir, relBase) {
  const entries = await readdir(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (WORKSPACE_LOG_RE.test(rel)) continue;
    if (entry.isDirectory()) {
      results.push(...await collectFiles(path.join(dir, entry.name), rel));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results;
}

const root = path.resolve(import.meta.dirname, '..');
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const pkgVersion = pkg.version;

// Validate static display catalog matches bundled harness registry & package version.
if (HARNESS_CATALOG.packageName !== pkg.name || HARNESS_CATALOG.version !== pkgVersion) {
  throw new Error(`mcp/harness-catalog.mjs (${HARNESS_CATALOG.packageName}@${HARNESS_CATALOG.version}) does not match package.json (${pkg.name}@${pkgVersion}).`);
}
const expectedCatalogList = HARNESS_REGISTRY.map(h => ({
  id: h.id,
  name: h.name,
  mode: h.capabilities.safeAutoWrite ? 'safe_auto_write' : 'snippet_only',
  verified: Boolean(h.capabilities.verified),
}));
if (JSON.stringify(HARNESS_CATALOG.harnesses) !== JSON.stringify(expectedCatalogList)) {
  throw new Error('mcp/harness-catalog.mjs harness list drifted from harness/install-harness.mjs HARNESS_REGISTRY.');
}

// Guard strict lazy-load isolation: no mcp/*.mjs may statically import harness/install-harness.mjs,
// and only mcp/settings-web.mjs may reference it via its non-DSH guarded dynamic import.
const mcpModulesAll = (await collectFiles(path.join(root, 'mcp'), 'mcp')).filter(rel => rel.endsWith('.mjs'));
for (const rel of mcpModulesAll) {
  const src = await readFile(path.join(root, rel), 'utf8');
  if (/^\s*import\b[^;]*install-harness\.mjs/m.test(src)) {
    throw new Error(`Static import of install-harness.mjs is forbidden in ${rel}`);
  }
  if (rel !== 'mcp/settings-web.mjs' && /install-harness\.mjs/.test(src)) {
    throw new Error(`Unexpected reference to install-harness.mjs in ${rel}; only opt-in settings-web.mjs may dynamically load it.`);
  }
}

const client = await buildClient({ check: true });
const shell = path.win32.join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const native = spawnSync(shell, ['-NoProfile', '-File', path.join(import.meta.dirname, 'build-native.ps1'), '-Check'], { windowsHide: true, encoding: 'utf8' });
if (native.error || native.status !== 0) throw new Error(native.error?.message || native.stderr);

let packAudit;
if (process.argv.includes('--pack')) {
  // 1. Assert package-lock.json matches package.json version & bin map.
  const lock = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
  const lockRootVersion = lock?.packages?.['']?.version;
  if (lock?.version !== pkgVersion || (lockRootVersion !== undefined && lockRootVersion !== pkgVersion)) {
    throw new Error(`Version mismatch: package.json is ${pkgVersion} but package-lock.json has version=${lock?.version}, packages[""].version=${lockRootVersion}.`);
  }
  const expectedBins = ['wcu-install', 'wcu-mcp', 'wcu-settings'];
  const actualBins = Object.keys(pkg.bin || {}).sort();
  if (JSON.stringify(actualBins) !== JSON.stringify(expectedBins)) {
    throw new Error(`Main package.json bin must be exactly ${expectedBins.join(', ')}, got: ${actualBins.join(', ')}`);
  }
  const lockBins = Object.keys(lock?.packages?.['']?.bin || {}).sort();
  if (JSON.stringify(lockBins) !== JSON.stringify(expectedBins)) {
    throw new Error(`package-lock.json packages[""].bin (${lockBins.join(', ')}) does not match package.json bin (${expectedBins.join(', ')}).`);
  }
  for (const depField of ['dependencies', 'optionalDependencies', 'bundledDependencies', 'bundleDependencies', 'peerDependencies']) {
    if (pkg[depField] && Object.hasOwn(pkg[depField], 'dsh-computer-use-win-harnesses')) {
      throw new Error(`package.json must not reference deprecated package dsh-computer-use-win-harnesses in "${depField}".`);
    }
  }

  // 2. Assert docs/tool-context-sizes.json matches package.json version.
  const toolContextSizes = JSON.parse(await readFile(path.join(root, 'docs/tool-context-sizes.json'), 'utf8'));
  if (toolContextSizes?.version !== pkgVersion) {
    throw new Error(`docs/tool-context-sizes.json version (${toolContextSizes?.version}) does not match package.json (${pkgVersion}); run "node test/measure-tool-context.mjs --write" before publishing.`);
  }

  // 3. Assert package.json "files" covers all runtime mcp/*.mjs, extension/**/*, extension-firefox/**/*, bin/**/*, and harness/**/* files.
  const listedFiles = new Set(Array.isArray(pkg.files) ? pkg.files : []);
  const extensionFiles = await collectFiles(path.join(root, 'extension'), 'extension');
  const firefoxExtensionFiles = await collectFiles(path.join(root, 'extension-firefox'), 'extension-firefox');
  const binFiles = await collectFiles(path.join(root, 'bin'), 'bin');
  const harnessFiles = await collectFiles(path.join(root, 'harness'), 'harness');
  const unlistedRuntime = [...mcpModulesAll, ...extensionFiles, ...firefoxExtensionFiles, ...binFiles, ...harnessFiles].filter(rel => !listedFiles.has(rel));
  if (unlistedRuntime.length) {
    throw new Error(`Runtime/CLI files missing from package.json "files": ${unlistedRuntime.join(', ')}`);
  }
  const fxAudit = spawnSync(process.execPath, [path.join(import.meta.dirname, 'build-firefox-extension.mjs'), '--check'], {
    cwd: root,
    windowsHide: true,
    encoding: 'utf8',
  });
  if (fxAudit.error || fxAudit.status !== 0) {
    throw new Error(fxAudit.error?.message || fxAudit.stderr || fxAudit.stdout || 'Firefox extension AMO check failed');
  }

  const cmd = process.platform === 'win32' ? 'cmd.exe' : 'npm';
  const cmdArgs = process.platform === 'win32'
    ? ['/d', '/s', '/c', 'npm pack --dry-run --json --ignore-scripts']
    : ['pack', '--dry-run', '--json', '--ignore-scripts'];
  const pack = spawnSync(cmd, cmdArgs, {
    cwd: root,
    windowsHide: true,
    encoding: 'utf8'
  });
  if (pack.error || pack.status !== 0) throw new Error(pack.error?.message || pack.stderr || 'npm pack --dry-run failed');
  const parsed = JSON.parse(pack.stdout);
  const files = (Array.isArray(parsed) ? parsed[0]?.files : parsed?.files) ?? [];
  const names = files.map(entry => entry.path);
  const forbidden = names.filter(name => /fable5p2|FILE_LOG|FILE_INDEX\.json|FILE_HISTORY\.jsonl|\.file-log\.lock|FILE_ORGANIZE|^test\/|^docs\/|^packages\/|^dist\/|^\.secrets\/|^\.env(?:\.|$)|\.log$/i.test(name));
  if (forbidden.length) throw new Error(`Forbidden files in npm package: ${forbidden.join(', ')}`);

  const wikiFiles = (await collectFiles(path.join(root, 'docs/wiki'), 'docs/wiki')).filter(rel => rel.endsWith('.md'));
  const harnessTemplates = harnessFiles.filter(rel => rel.endsWith('.md'));
  const scanTargets = [
    'README.md',
    'README.en.md',
    'CHANGELOG.md',
    'PUBLISH.md',
    'THIRD_PARTY.md',
    'publish/awesome-list-entry.yml',
    'docs/computer-use-settings.md',
    'docs/browser-extension-privacy.md',
    'docs/browser-setup.md',
    'docs/browser-bidi.md',
    'docs/multi-harness.md',
    'docs/tool-context.md',
    'docs/workflow-recording-design.md',
    ...harnessTemplates,
    ...wikiFiles,
    'extension/_locales/en/messages.json',
    'extension/_locales/zh_CN/messages.json',
    'mcp/client.js',
    'package.json'
  ];
  const localPathLeakRe = /[A-Z]:\\Users\\(?!XXX|<|\.\.)|[A-Z]:\\Downloads\\|E:\\(?:ClaudeProfiles|PythonFiles|ResearchBoard)|Documents\\Codex|\.gemini\\antigravity|\/Users\/(?!XXX|<|\.\.)|\/home\/(?!runner\b|<|\.\.)/i;
  for (const rel of scanTargets) {
    const content = await readFile(path.join(root, rel), 'utf8');
    // The internal plan file name stays private; the changelog names the
    // models that worked on a release on purpose.
    if (/fable5p2/i.test(content)) throw new Error(`Internal codename leaked in ${rel}`);
    if (localPathLeakRe.test(content)) throw new Error(`Local path leaked in ${rel}`);
    if (/dsh-computer-use-win-harnesses/i.test(content)) throw new Error(`Deprecated second npm package name leaked in ${rel}`);
  }
  packAudit = {
    checked: true,
    version: pkgVersion,
    scannedFiles: scanTargets.length,
    fileCount: names.length,
    totalBytes: (Array.isArray(parsed) ? parsed[0]?.size : parsed?.size) ?? 0,
    harnessCatalog: {
      packageName: HARNESS_CATALOG.packageName,
      version: HARNESS_CATALOG.version,
      harnesses: HARNESS_CATALOG.harnesses.length,
    },
  };
}

console.log(JSON.stringify({ harnessCatalog: { packageName: HARNESS_CATALOG.packageName, version: HARNESS_CATALOG.version, harnesses: HARNESS_CATALOG.harnesses.length, check: true }, client, native: JSON.parse(native.stdout), ...(packAudit ? { packAudit } : {}) }));
