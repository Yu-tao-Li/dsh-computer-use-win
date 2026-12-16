import { spawnSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { buildClient } from './build-client.mjs';
import { buildHarnessKit } from './build-harness-kit.mjs';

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

const harnessKit = await buildHarnessKit({ check: true, writeTarball: false });
const client = await buildClient({ check: true });
const shell = path.win32.join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const native = spawnSync(shell, ['-NoProfile', '-File', path.join(import.meta.dirname, 'build-native.ps1'), '-Check'], { windowsHide: true, encoding: 'utf8' });
if (native.error || native.status !== 0) throw new Error(native.error?.message || native.stderr);

let packAudit;
if (process.argv.includes('--pack')) {
  const root = path.resolve(import.meta.dirname, '..');
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const pkgVersion = pkg.version;

  // 1. Assert package-lock.json matches package.json version & bin map.
  const lock = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
  const lockRootVersion = lock?.packages?.['']?.version;
  if (lock?.version !== pkgVersion || (lockRootVersion !== undefined && lockRootVersion !== pkgVersion)) {
    throw new Error(`Version mismatch: package.json is ${pkgVersion} but package-lock.json has version=${lock?.version}, packages[""].version=${lockRootVersion}.`);
  }
  const expectedBins = ['wcu-mcp', 'wcu-settings'];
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
      throw new Error(`Main package.json must not depend on optional kit in "${depField}".`);
    }
  }

  // 2. Assert docs/tool-context-sizes.json matches package.json version.
  const toolContextSizes = JSON.parse(await readFile(path.join(root, 'docs/tool-context-sizes.json'), 'utf8'));
  if (toolContextSizes?.version !== pkgVersion) {
    throw new Error(`docs/tool-context-sizes.json version (${toolContextSizes?.version}) does not match package.json (${pkgVersion}); run "node test/measure-tool-context.mjs --write" before publishing.`);
  }

  // 3. Assert package.json "files" covers all runtime mcp/*.mjs and extension/**/* files.
  const listedFiles = new Set(Array.isArray(pkg.files) ? pkg.files : []);
  const mcpModules = (await collectFiles(path.join(root, 'mcp'), 'mcp')).filter(rel => rel.endsWith('.mjs'));
  const extensionFiles = await collectFiles(path.join(root, 'extension'), 'extension');
  const unlistedRuntime = [...mcpModules, ...extensionFiles].filter(rel => !listedFiles.has(rel));
  if (unlistedRuntime.length) {
    throw new Error(`Runtime files missing from package.json "files": ${unlistedRuntime.join(', ')}`);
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
  const forbidden = names.filter(name => /fable5p2|FILE_LOG|FILE_INDEX\.json|FILE_HISTORY\.jsonl|\.file-log\.lock|FILE_ORGANIZE|^test\/|^docs\/|^packages\/|^dist\/|install-harness\.mjs|^\.secrets\/|^\.env(?:\.|$)|\.log$/i.test(name));
  if (forbidden.length) throw new Error(`Forbidden files in npm package: ${forbidden.join(', ')}`);

  const wikiFiles = (await collectFiles(path.join(root, 'docs/wiki'), 'docs/wiki')).filter(rel => rel.endsWith('.md'));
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
    'packages/harness-kit/README.md',
    'packages/harness-kit/package.json',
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
  }
  packAudit = {
    checked: true,
    version: pkgVersion,
    scannedFiles: scanTargets.length,
    fileCount: names.length,
    totalBytes: (Array.isArray(parsed) ? parsed[0]?.size : parsed?.size) ?? 0,
    harnessKit: {
      packageName: harnessKit.packageName,
      version: harnessKit.version,
      sha256: harnessKit.sha256,
      bytes: harnessKit.bytes,
      fileCount: harnessKit.fileCount,
    },
  };
}

console.log(JSON.stringify({ harnessKit, client, native: JSON.parse(native.stdout), ...(packAudit ? { packAudit } : {}) }));
