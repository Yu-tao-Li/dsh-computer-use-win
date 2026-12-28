// Contract & round-trip verification for `package.json#dsh.dataDirs` (protocol v2).
// Validates declaration structure, normative §5.5 include/exclude glob semantics,
// privacy/ephemeral exclusions, alignment with mcp/data-paths.mjs / experience.mjs /
// test-cases.mjs, and clean migration into a fresh DSH_HOME without stale locks.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appForImage, appForUrl, experienceDir, listApps, readApp, saveNote } from '../mcp/experience.mjs';
import { getCase, listCases, saveCase, updateWorkflowMeta } from '../mcp/test-cases.mjs';
import { testCasesRoot } from '../mcp/workflow-recorder.mjs';
import { makePrivateTemp } from './private-temp.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
const dsh = pkg.dsh;

// --- 1. Static schema & protocol v2 invariants (dsh-data-dirs Draft 2020-12) ---
assert.equal(dsh?.dataDirsVersion, 2, 'dsh.dataDirsVersion must be integer 2');
assert.ok(Array.isArray(dsh?.dataDirs) && dsh.dataDirs.length === 2, 'dsh.dataDirs must declare exactly experience & workflows areas');

const KNOWN_V2_KEYS = new Set([
  'path', 'root', 'role', 'backup', 'id', 'children', 'label', 'required',
  'include', 'exclude', 'env', 'resolve', 'allowOutsideHome',
]);
const REL_HOME_PATH_RE = /^(?!(?:@\$|~(?:\/|$)|\/|\\|[a-zA-Z]:))(?!.*\\)(?!.*\/\/)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*(?:^|\/)\.(?:\/|$))(?!.*(?:^|\/)~(?:\/|$))(?!.*\/$)[^\u0000-\u001f]+$/;
const AREA_PATTERN_RE = /^(?!(?:!|@\$|~(?:\/|$)|\/|\\|[a-zA-Z]:))(?!.*\\)(?!.*\/\/)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*(?:^|\/)\.(?:\/|$))(?!.*(?:^|\/)~(?:\/|$))(?!.*\/$)[^?[\]{}\u0000-\u001f]+$/;
const AREA_ID_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const LOCALE_KEY_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const LABEL_TEXT_RE = /^(?=.*\S)[^\u0000-\u001f\u007f]+$/;
const FORBIDDEN_DSH_HOME_ROOTS = new Set([
  'settings.yaml', 'cordis.patch.yml', 'agents.md', '.credentials.yaml',
  'profiles', 'sessions', 'credentials', 'storages', 'attachments', 'skills',
  '.agent-presets', 'dsh-config-manager', 'sync', 'market', 'exports',
  'plugin-data', 'node_modules', '.git', 'cache', 'logs', 'tmp', '.tmp',
]);

const seenIds = new Set();
for (const area of dsh.dataDirs) {
  assert.ok(area && typeof area === 'object' && !Array.isArray(area));
  for (const key of Object.keys(area)) {
    assert.ok(KNOWN_V2_KEYS.has(key), `unexpected v2 area key: ${key}`);
  }
  assert.match(area.id, AREA_ID_RE, `invalid area id: ${area.id}`);
  assert.equal(seenIds.has(area.id), false, `duplicate area id: ${area.id}`);
  seenIds.add(area.id);
  assert.equal(area.root, 'dshHome');
  assert.match(area.path, REL_HOME_PATH_RE, `invalid relative path: ${area.path}`);
  const firstSeg = area.path.split('/')[0].toLowerCase();
  assert.equal(FORBIDDEN_DSH_HOME_ROOTS.has(firstSeg), false, `forbidden $DSH_HOME claim: ${area.path}`);
  assert.equal(area.role, 'config');
  assert.equal(area.required, false);
  assert.equal(area.allowOutsideHome, false, 'keep allowOutsideHome conservative (false) by default');
  assert.ok(Array.isArray(area.env) && area.env.length === 1);
  assert.ok(Array.isArray(area.include) && area.include.length >= 1, `${area.id} must use an explicit include whitelist`);
  assert.ok(Array.isArray(area.exclude) && area.exclude.length >= 1, `${area.id} must declare explicit hard excludes`);
  for (const pat of [...area.include, ...area.exclude]) {
    assert.match(pat, AREA_PATTERN_RE, `invalid area pattern in ${area.id}: ${pat}`);
  }
  assert.ok(area.label && typeof area.label === 'object' && !Array.isArray(area.label));
  assert.ok(area.label.zh && area.label.en, `${area.id} must declare bilingual zh/en labels`);
  for (const [loc, text] of Object.entries(area.label)) {
    assert.match(loc, LOCALE_KEY_RE);
    assert.ok(typeof text === 'string' && text.length >= 1 && text.length <= 40 && LABEL_TEXT_RE.test(text));
  }
}

const byId = new Map(dsh.dataDirs.map((a) => [a.id, a]));
const expArea = byId.get('wcu-experience');
const wfArea = byId.get('wcu-workflows');
assert.ok(expArea && wfArea);

// Never declare sensitive/runtime/cache directories anywhere in dsh.dataDirs.
const declaredSerialized = JSON.stringify(dsh.dataDirs).toLowerCase();
for (const forbiddenDir of ['agent-browser', 'browser-extension', 'downloads', 'reports', 'recipes', 'wcu_data_dir']) {
  assert.equal(declaredSerialized.includes(forbiddenDir), false, `dsh.dataDirs must never claim or reference ${forbiddenDir}`);
}

// --- 2. Normative §5.5 segment-level glob matcher (matches dsh-data-dirs spec) ---
function globSegmentMatch(pattern, value) {
  const pSegs = pattern.split('/');
  const vSegs = value.split('/');
  let dp = new Array(vSegs.length + 1).fill(false);
  dp[0] = true;
  for (const seg of pSegs) {
    const next = new Array(vSegs.length + 1).fill(false);
    if (seg === '**') {
      let reachable = false;
      for (let j = 0; j <= vSegs.length; j += 1) {
        reachable = reachable || dp[j] === true;
        next[j] = reachable;
      }
    } else {
      const re = new RegExp(
        '^' + seg.split('').map((ch) => (ch === '*' ? '[^/]*' : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('') + '$',
      );
      for (let j = 1; j <= vSegs.length; j += 1) {
        next[j] = dp[j - 1] === true && re.test(vSegs[j - 1]);
      }
    }
    dp = next;
  }
  return dp[vSegs.length] === true;
}

function matchesAreaPatterns(patterns, inner) {
  const normInner = inner.replace(/\\/g, '/');
  for (const raw of patterns) {
    const pat = raw.replace(/\\/g, '/');
    if (pat.includes('*')) {
      if (globSegmentMatch(pat, normInner)) return true;
      if (!pat.includes('/') && globSegmentMatch(pat, normInner.slice(normInner.lastIndexOf('/') + 1))) return true;
      continue;
    }
    if (normInner === pat || normInner.startsWith(pat + '/')) return true;
  }
  return false;
}

function areaCollectsFile(area, innerRel) {
  if (matchesAreaPatterns(area.exclude ?? [], innerRel)) return false;
  if (Array.isArray(area.include) && area.include.length > 0) {
    return matchesAreaPatterns(area.include, innerRel);
  }
  return true;
}

// Unit-verify include/exclude precision for both areas (including dotted hosts/apps
// whose names legitimately contain `.tmp.`, `.lock.`, or `.damaged-`).
for (const allowed of [
  'apps/win-notepad-0123456789abcdef.json',
  'apps/web-example.org-0123456789abcdef.json',
  'apps/web-docs.tmp.example.org-0123456789abcdef.json',
  'apps/win-app.tmpworker-0123456789abcdef.json',
  'apps/web-ops.lock.example.org-0123456789abcdef.json',
  'apps/web-demo.damaged-test.example.org-0123456789abcdef.json',
]) {
  assert.equal(areaCollectsFile(expArea, allowed), true, `wcu-experience must include ${allowed}`);
}
for (const rejected of [
  'calls.jsonl',
  'traces.jsonl',
  'learning-state.json',
  'learned-index.json',
  '.learned-index.json',
  'apps/win-notepad-0123456789abcdef.json.lock',
  'apps/win-notepad-0123456789abcdef.json.lock.1',
  'apps/win-notepad-0123456789abcdef.json.lock.uuid.tmp',
  'apps/win-notepad-0123456789abcdef.json.uuid.tmp',
  'apps/win-notepad-0123456789abcdef.json.bak',
  'apps/win-notepad-0123456789abcdef.json.damaged-1700000000000',
  'apps/nested/win-notepad-0123456789abcdef.json',
  'apps/other-file.json',
  'credentials.json',
]) {
  assert.equal(areaCollectsFile(expArea, rejected), false, `wcu-experience must exclude ${rejected}`);
}

const sampleSha = createHash('sha256').update('Open report').digest('hex');
assert.equal(areaCollectsFile(wfArea, `case-Open-report-${sampleSha}.md`), true);
for (const rejected of [
  'drafts/draft-1.json',
  `drafts/case-Open-report-${sampleSha}.md`,
  `nested/case-Open-report-${sampleSha}.md`,
  `a/b/case-Open-report-${sampleSha}.md`,
  '.pending-12345678',
  `case-Open-report-${sampleSha}.md.lock`,
  `case-Open-report-${sampleSha}.md.lock.old`,
  `case-Open-report-${sampleSha}.md.tmp`,
  `case-Open-report-${sampleSha}.md.bak`,
  'learned-index.json',
  '.learned-index.json',
  'README.md',
  'secrets.env',
]) {
  assert.equal(areaCollectsFile(wfArea, rejected), false, `wcu-workflows must exclude ${rejected}`);
}

// --- 3. Real-disk alignment & end-to-end migration round-trip ---
const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'wcu-data-dirs-')));
makePrivateTemp(root);
const prevEnv = {
  DSH_HOME: process.env.DSH_HOME,
  USERPROFILE: process.env.USERPROFILE,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  WCU_DATA_DIR: process.env.WCU_DATA_DIR,
  WCU_EXPERIENCE_DIR: process.env.WCU_EXPERIENCE_DIR,
  WCU_TEST_CASE_DIR: process.env.WCU_TEST_CASE_DIR,
  WCU_DSH_HOST: process.env.WCU_DSH_HOST,
};

function walkRelFiles(dir, prefix = '') {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walkRelFiles(path.join(dir, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

try {
  const srcHome = path.join(root, 'src-user');
  const srcDsh = path.join(root, 'src-dsh');
  const dstHome = path.join(root, 'dst-user');
  const dstDsh = path.join(root, 'dst-dsh');
  mkdirSync(srcDsh, { recursive: true });
  mkdirSync(dstDsh, { recursive: true });

  const srcEnv = {
    ...process.env,
    USERPROFILE: srcHome,
    LOCALAPPDATA: path.join(srcHome, 'AppData', 'Local'),
    DSH_HOME: srcDsh,
    WCU_DSH_HOST: '1',
  };
  delete srcEnv.WCU_DATA_DIR;
  delete srcEnv.WCU_EXPERIENCE_DIR;
  delete srcEnv.WCU_TEST_CASE_DIR;

  // Verify declared dshHome paths match runtime resolvers identically.
  assert.equal(path.resolve(experienceDir(srcEnv)), path.resolve(srcDsh, expArea.path));
  assert.equal(path.resolve(testCasesRoot(srcEnv)), path.resolve(srcDsh, wfArea.path));
  // Verify declared env overrides match runtime resolvers identically.
  const customExp = path.join(root, 'custom-exp');
  const customWf = path.join(root, 'custom-wf');
  assert.equal(path.resolve(experienceDir({ ...srcEnv, [expArea.env[0]]: customExp })), path.resolve(customExp));
  assert.equal(path.resolve(testCasesRoot({ ...srcEnv, [wfArea.env[0]]: customWf })), path.resolve(customWf));

  // Populate real notes, real saved workflow, and realistic noise/privacy files in srcDsh.
  Object.assign(process.env, {
    USERPROFILE: srcHome,
    LOCALAPPDATA: path.join(srcHome, 'AppData', 'Local'),
    DSH_HOME: srcDsh,
    WCU_DSH_HOST: '1',
  });
  delete process.env.WCU_DATA_DIR;
  delete process.env.WCU_EXPERIENCE_DIR;
  delete process.env.WCU_TEST_CASE_DIR;

  const notepad = appForImage('C:\\Windows\\System32\\Notepad.exe');
  const cnApp = appForImage('C:\\Tools\\测试程序.exe');
  const tmpWorkerApp = appForImage('C:\\Tools\\App.tmpWorker.exe');
  const site = appForUrl('https://example.org/docs');
  const tmpSite = appForUrl('https://docs.tmp.example.org/guide');
  const lockSite = appForUrl('https://ops.lock.example.org/status');
  const damagedSite = appForUrl('https://demo.damaged-test.example.org/panel');
  const positiveApps = [
    { app: notepad, text: 'Use invoke on File menu items.' },
    { app: cnApp, text: '等待主窗口加载完成后再操作。' },
    { app: tmpWorkerApp, text: 'Click Refresh before reading rows.' },
    { app: site, text: 'Dismiss cookie banner before typing.' },
    { app: tmpSite, text: 'Expand sidebar before clicking search.' },
    { app: lockSite, text: 'Use keyboard shortcut to open status tab.' },
    { app: damagedSite, text: 'Confirm dialog button via invoke.' },
  ];
  const savedNotes = new Map();
  for (const item of positiveApps) {
    const saved = await saveNote(item.app, { text: item.text });
    savedNotes.set(item.app.key, saved.note.id);
  }
  const wfData = {
    version: 1,
    name: '打开日报 Open daily report',
    description: 'Simple migrated workflow fixture',
    target: { kind: 'window', key: createHash('sha256').update('notepad').digest('hex') },
    steps: [
      { action: 'invoke', name: 'Open', controlType: 'Button' },
      { action: 'expect', name: 'Daily Report', controlType: 'Document' },
    ],
  };
  await saveCase(wfData, false, srcEnv);

  // Add ephemeral, lock, telemetry, draft, and privacy files that MUST NOT migrate.
  const srcPluginRoot = path.join(srcDsh, 'dsh-computer-use-win');
  writeFileSync(path.join(srcPluginRoot, 'experience', 'calls.jsonl'), '{"kind":"call"}\n');
  writeFileSync(path.join(srcPluginRoot, 'experience', 'traces.jsonl'), '{"outcome":"done"}\n');
  writeFileSync(path.join(srcPluginRoot, 'experience', 'learning-state.json'), '{"lastRun":1}\n');
  writeFileSync(path.join(srcPluginRoot, 'experience', 'learned-index.json'), '{"v":1}\n');
  const expAppFiles = walkRelFiles(path.join(srcPluginRoot, 'experience', 'apps'));
  assert.equal(expAppFiles.length, positiveApps.length);
  writeFileSync(path.join(srcPluginRoot, 'experience', 'apps', expAppFiles[0] + '.lock'), '{"v":2,"host":"foreign-machine","token":"stale"}\n');
  writeFileSync(path.join(srcPluginRoot, 'experience', 'apps', expAppFiles[0] + '.lock.uuid.tmp'), '{}\n');
  writeFileSync(path.join(srcPluginRoot, 'experience', 'apps', expAppFiles[0] + '.tmp'), '{}\n');
  writeFileSync(path.join(srcPluginRoot, 'experience', 'apps', expAppFiles[0] + '.damaged-1'), 'broken\n');

  mkdirSync(path.join(srcPluginRoot, 'test-cases', 'drafts'), { recursive: true });
  writeFileSync(path.join(srcPluginRoot, 'test-cases', 'drafts', 'draft-1.json'), '{"steps":[]}\n');
  writeFileSync(path.join(srcPluginRoot, 'test-cases', 'drafts', `case-spoof-${sampleSha}.md`), '# draft\n');
  writeFileSync(path.join(srcPluginRoot, 'test-cases', '.pending-abc'), 'partial\n');
  writeFileSync(path.join(srcPluginRoot, 'test-cases', '.learned-index.json'), '{"v":1}\n');
  const wfFiles = walkRelFiles(path.join(srcPluginRoot, 'test-cases')).filter((f) => /^case-.*\.md$/.test(f));
  assert.equal(wfFiles.length, 1);
  writeFileSync(path.join(srcPluginRoot, 'test-cases', wfFiles[0] + '.lock'), '{"v":2,"host":"foreign-machine","token":"stale"}\n');

  mkdirSync(path.join(srcPluginRoot, 'agent-browser'), { recursive: true });
  writeFileSync(path.join(srcPluginRoot, 'agent-browser', 'Cookies'), 'SECRET_COOKIE_DATA');
  mkdirSync(path.join(srcPluginRoot, 'browser-extension'), { recursive: true });
  writeFileSync(path.join(srcPluginRoot, 'browser-extension', 'secret.key'), 'SECRET_CONNECTOR_KEY');
  mkdirSync(path.join(srcPluginRoot, 'downloads'), { recursive: true });
  writeFileSync(path.join(srcPluginRoot, 'downloads', 'invoice.pdf'), 'PDF');

  // Simulate compliant dsh.dataDirs export -> restore into clean dstDsh.
  const copiedByArea = {};
  for (const area of dsh.dataDirs) {
    const srcAreaDir = path.join(srcDsh, area.path);
    const dstAreaDir = path.join(dstDsh, area.path);
    const copied = [];
    for (const rel of walkRelFiles(srcAreaDir)) {
      if (!areaCollectsFile(area, rel)) continue;
      const dstFile = path.join(dstAreaDir, rel);
      mkdirSync(path.dirname(dstFile), { recursive: true });
      cpSync(path.join(srcAreaDir, rel), dstFile);
      copied.push(rel);
    }
    copiedByArea[area.id] = copied;
  }

  assert.equal(copiedByArea['wcu-experience'].length, positiveApps.length, `expected all ${positiveApps.length} note files migrated, got ${JSON.stringify(copiedByArea['wcu-experience'])}`);
  assert.equal(copiedByArea['wcu-workflows'].length, 1, `expected exactly 1 workflow file migrated, got ${JSON.stringify(copiedByArea['wcu-workflows'])}`);

  const dstPluginRoot = path.join(dstDsh, 'dsh-computer-use-win');
  for (const forbiddenDst of [
    'agent-browser',
    'browser-extension',
    'downloads',
    'experience/calls.jsonl',
    'experience/traces.jsonl',
    'experience/learning-state.json',
    'experience/learned-index.json',
    'test-cases/drafts',
    'test-cases/.pending-abc',
    'test-cases/.learned-index.json',
  ]) {
    assert.equal(existsSync(path.join(dstPluginRoot, forbiddenDst)), false, `migrated target must NOT contain ${forbiddenDst}`);
  }
  const allDstFiles = walkRelFiles(dstPluginRoot);
  assert.equal(
    allDstFiles.some((f) => /\.(?:lock|tmp|bak)$|\.(?:json|md)\.(?:lock\.[^/]+|damaged-\d+)$/.test(f)),
    false,
    `migrated target must contain zero lock/tmp/bak/damaged sidecar files, got: ${JSON.stringify(allDstFiles)}`,
  );
  assert.deepEqual(
    allDstFiles.slice().sort(),
    [
      ...expAppFiles.map((f) => `experience/apps/${f}`),
      ...wfFiles.map((f) => `test-cases/${f}`),
    ].sort(),
  );

  // Verify clean read + write in destination DSH_HOME (no EXPERIENCE_BUSY from foreign lock!).
  const dstEnv = {
    ...process.env,
    USERPROFILE: dstHome,
    LOCALAPPDATA: path.join(dstHome, 'AppData', 'Local'),
    DSH_HOME: dstDsh,
    WCU_DSH_HOST: '1',
  };
  Object.assign(process.env, {
    USERPROFILE: dstHome,
    LOCALAPPDATA: path.join(dstHome, 'AppData', 'Local'),
    DSH_HOME: dstDsh,
    WCU_DSH_HOST: '1',
  });

  const apps = await listApps(dstEnv);
  assert.equal(apps.length, positiveApps.length, `expected all ${positiveApps.length} apps readable after migration, got ${apps.length}`);
  for (const item of positiveApps) {
    assert.equal((await readApp(item.app.key, dstEnv))?.notes?.[0]?.id, savedNotes.get(item.app.key), `note for ${item.app.key} must round-trip intact`);
  }
  // Write a new note into the migrated file -> proves no stale lock blocked writes.
  const followUp = await saveNote(notepad, { text: 'Second note after clean migration.' });
  assert.ok(followUp.note.id);

  const listedWf = await listCases(dstEnv);
  assert.deepEqual(listedWf, { cases: ['打开日报 Open daily report'], skipped: 0 });
  const loadedWf = await getCase('打开日报 Open daily report', dstEnv);
  assert.equal(loadedWf.name, '打开日报 Open daily report');
  const updatedWf = await updateWorkflowMeta('打开日报 Open daily report', { aliases: ['daily report'] }, dstEnv);
  assert.deepEqual(updatedWf.aliases, ['daily report']);

  console.log(JSON.stringify({
    passed: true,
    suite: 'data-dirs-contract',
    protocolVersion: dsh.dataDirsVersion,
    areas: dsh.dataDirs.map((a) => a.id),
    migrated: copiedByArea,
  }));
} finally {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
}
