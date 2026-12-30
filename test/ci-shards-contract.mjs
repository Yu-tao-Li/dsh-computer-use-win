// Contract test for CI shard partitioning and host-integration matrix integrity.
import assert from 'node:assert/strict';
import { load } from 'js-yaml';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planShards } from './ci-shards.mjs';
import { testedBridges } from '../mcp/host-compat.mjs';

if (process.platform !== 'win32') {
  console.log(JSON.stringify({ passed: true, skipped: 'win32-only' }));
  process.exit(0);
}

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const runTestsPath = path.join(repoRoot, 'test', 'run-tests.mjs');
const hostSuite = 'v7-w5-dsh-plugin-hub';

function runList(overrides = {}) {
  const env = { ...process.env };
  delete env.WCU_TEST_SUITES;
  delete env.WCU_TEST_SHARD;
  delete env.WCU_HOST_SUITE;
  delete env.WINDOWS_CU_POWERSHELL;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return spawnSync(process.execPath, [runTestsPath, '--list'], {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
}

// 1. Direct planShards unit invariants (backwards-compatible 2-arg + shell-aware 3-arg).
const syntheticSuites = [
  ['backend-lifecycle', process.execPath, ['test/backend-lifecycle.mjs']],
  ['v7-iter4-w16-server-ultra', process.execPath, ['test/v7-iter4-w16-server-ultra.mjs']],
  ['tiny-a', process.execPath, ['test/tiny-a.mjs']],
  ['tiny-b', process.execPath, ['test/tiny-b.mjs']],
];
const defaultBins = planShards(syntheticSuites, 4);
const ps51Bins = planShards(syntheticSuites, 4, 'powershell.exe');
const pwshBins = planShards(syntheticSuites, 4, 'pwsh.exe');
assert.equal(defaultBins.length, 4);
assert.deepEqual(
  defaultBins.map((b) => ({ seconds: b.seconds, names: b.tasks.map((t) => t.name) })),
  ps51Bins.map((b) => ({ seconds: b.seconds, names: b.tasks.map((t) => t.name) })),
  '2-arg planShards must default to powershell.exe weights and tails',
);
assert.notDeepEqual(
  ps51Bins.map((b) => b.seconds),
  pwshBins.map((b) => b.seconds),
  'pwsh.exe shard estimates must reflect pwsh-specific weights/tails',
);
for (const badCount of [0, -1, 1.5, syntheticSuites.length + 1]) {
  assert.throws(() => planShards(syntheticSuites, badCount), /Invalid CI shard count/);
}

// 2. Full run-tests.mjs --list partition invariants for both Windows shells.
const fullByShell = {};
for (const shell of ['powershell.exe', 'pwsh.exe']) {
  const fullRes = runList({ WINDOWS_CU_POWERSHELL: shell, WCU_TEST_SHARD: '1/1', WCU_HOST_SUITE: hostSuite });
  assert.equal(fullRes.status, 0, `${shell} 1/1 --list failed: ${fullRes.stderr}`);
  const fullTasks = JSON.parse(fullRes.stdout);
  assert.ok(Array.isArray(fullTasks) && fullTasks.length > 0, `${shell} 1/1 task list must be non-empty`);
  assert.equal(new Set(fullTasks).size, fullTasks.length, `${shell} 1/1 contains duplicate task names`);
  assert.equal(fullTasks.includes(hostSuite), false, `${shell} 1/1 must exclude WCU_HOST_SUITE`);
  fullByShell[shell] = new Set(fullTasks);

  const seen = new Set();
  const shardSizes = [];
  for (let i = 1; i <= 8; i++) {
    const res = runList({ WINDOWS_CU_POWERSHELL: shell, WCU_TEST_SHARD: `${i}/8`, WCU_HOST_SUITE: hostSuite });
    assert.equal(res.status, 0, `${shell} ${i}/8 --list failed: ${res.stderr}`);
    const shardTasks = JSON.parse(res.stdout);
    assert.ok(Array.isArray(shardTasks) && shardTasks.length > 0, `${shell} ${i}/8 must be non-empty`);
    shardSizes.push(shardTasks.length);
    for (const task of shardTasks) {
      assert.equal(seen.has(task), false, `${shell} duplicate task across shards: ${task}`);
      assert.notEqual(task, hostSuite, `${shell} ${i}/8 must not include WCU_HOST_SUITE`);
      seen.add(task);
    }
  }
  assert.equal(seen.size, fullTasks.length, `${shell} 1/8..8/8 union count mismatch vs 1/1`);
  for (const task of fullTasks) {
    assert.equal(seen.has(task), true, `${shell} missing task from 1/8..8/8 union: ${task}`);
  }
}
assert.deepEqual([...fullByShell['powershell.exe']].sort(), [...fullByShell['pwsh.exe']].sort(), 'powershell.exe and pwsh.exe must cover identical task sets');

// 3. Invalid shard / selection rejection.
for (const badEnv of [
  { WCU_TEST_SHARD: '0/8' },
  { WCU_TEST_SHARD: '9/8' },
  { WCU_TEST_SHARD: 'abc' },
  { WCU_TEST_SHARD: '1/8', WCU_TEST_SUITES: 'source-encoding' },
  { WCU_TEST_SUITES: 'nonexistent-suite-name-xyz' },
  { WCU_TEST_SHARD: '1/8', WCU_HOST_SUITE: 'nonexistent-host-suite-xyz' },
]) {
  const res = runList(badEnv);
  assert.notEqual(res.status, 0, `Expected non-zero exit for ${JSON.stringify(badEnv)}`);
}

// 4. CI workflow host-integration matrix vs install-host-fixture allowlist, testedBridges, and action.yml.
const ciYml = await readFile(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
const fixtureAllowlist = JSON.parse(await readFile(path.join(repoRoot, 'test', 'host-fixture-versions.json'), 'utf8'));
const actionYml = await readFile(path.join(repoRoot, '.github', 'actions', 'test-host', 'action.yml'), 'utf8');

assert.match(ciYml, /powershell:\s*\[powershell\.exe,\s*pwsh\.exe\]/, 'ci.yml must test both powershell.exe and pwsh.exe');
for (let i = 1; i <= 8; i++) {
  assert.ok(ciYml.includes(`'${i}/8'`), `ci.yml must include shard '${i}/8'`);
}

const hostSection = ciYml.slice(ciYml.indexOf('host-integration:'));
const includeLines = hostSection.split(/\r?\n/);
const includeIdx = includeLines.findIndex((line) => /^\s*include:\s*$/.test(line));
assert.ok(includeIdx >= 0, 'ci.yml host-integration matrix.include block not found');
const includeIndent = includeLines[includeIdx].match(/^(\s*)/)[1].length;
const groupLines = [];
for (let i = includeIdx + 1; i < includeLines.length; i++) {
  const line = includeLines[i];
  if (!line.trim() || /^\s*#/.test(line)) continue;
  const indent = line.match(/^(\s*)/)[1].length;
  if (indent <= includeIndent) break;
  if (/^\s*-\s*\{/.test(line)) groupLines.push(line.trim());
}
assert.equal(groupLines.length, 4, 'host-integration must stay within 4 concurrent Windows groups');

const matrixHosts = [];
for (const line of groupLines) {
  const slots = [...line.matchAll(/\b(first|second|third|fourth)\s*:\s*'([^']+)'/g)];
  assert.deepEqual(slots.map((m) => m[1]), ['first', 'second', 'third', ...(slots.length === 4 ? ['fourth'] : [])], line);
  for (const [, slot, version] of slots) {
    assert.ok(hostSection.includes('host: ${{ matrix.' + slot + ' }}'), `Missing host step for ${slot}`);
    assert.ok(hostSection.includes('WCU_HOST_MODULES: ${{ runner.temp }}/wcu-host-${{ matrix.' + slot + ' }}/node_modules'), `Missing isolated fixture for ${slot}`);
    matrixHosts.push(version);
  }
}
assert.equal(new Set(matrixHosts).size, matrixHosts.length, 'host-integration matrix contains duplicate DSH versions');

assert.ok(Array.isArray(fixtureAllowlist), 'host fixture allowlist must be an array');
assert.deepEqual([...matrixHosts].sort(), [...fixtureAllowlist].sort(), 'ci.yml host-integration versions must match host-fixture-versions.json');

for (const ver of matrixHosts) {
  assert.equal(testedBridges.has(ver), true, `ci.yml host version ${ver} must be present in mcp/host-compat.mjs testedBridges`);
}

const actionPinnedVersions = [...actionYml.matchAll(/inputs\.host\s*==\s*'([^']+)'/g)].map((m) => m[1]);
assert.ok(actionPinnedVersions.length > 0, 'test-host action.yml should pin exact host versions for conditional checks');
for (const ver of actionPinnedVersions) {
  assert.equal(matrixHosts.includes(ver), true, `test-host action.yml references host ${ver} not present in ci.yml matrix`);
}

// 5. A green tag, including a retry, can archive but cannot publish.
const workflow = load(await readFile(path.join(repoRoot, '.github/workflows/release.yml'), 'utf8'));
assert.deepEqual(Object.keys(workflow.on).sort(), ['push', 'workflow_dispatch']);
assert.deepEqual(workflow.permissions, { contents: 'read' });
const { verify, prepare, release } = workflow.jobs;
assert.equal(verify.if, "github.event_name == 'push'");
assert.equal(verify.uses, './.github/workflows/ci.yml');
assert.equal(prepare.needs, 'verify');
assert.ok(prepare.steps.some(step => step.uses?.startsWith('actions/upload-artifact@')));
for (const [name, job] of Object.entries(workflow.jobs)) {
  if (name === 'release') continue;
  assert.ok(!job.permissions?.['id-token'], name);
  assert.doesNotMatch(JSON.stringify(job), /npm\s+publish/);
}
for (const field of ['verified_run', 'commit', 'sha256']) {
  assert.equal(workflow.on.workflow_dispatch.inputs[field].required, true, field);
}
assert.equal(release.if, "github.event_name == 'workflow_dispatch' && github.ref_type == 'tag' && github.run_attempt == '1'");
assert.equal(release.permissions['id-token'], 'write');
assert.match(release.steps.at(-1).run, /npm publish "\.\/\$env:REVIEWED_ARCHIVE" --ignore-scripts/);

console.log(JSON.stringify({
  passed: true,
  tasksPerShell: fullByShell['powershell.exe'].size,
  hostGroups: groupLines.length,
  hostVersions: matrixHosts.length,
}));
