// Unit tests for verifiable prior CUWin usage detection (mcp/usage-history.mjs).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { saveNote } from '../mcp/experience.mjs';
import { saveCase } from '../mcp/test-cases.mjs';
import os from 'node:os';
import path from 'node:path';
import { detectPriorCuwinUsage, recordCuwinToolUse, USAGE_HISTORY_FILENAME } from '../mcp/usage-history.mjs';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'wcu-usage-history-'));
try {
  // 1. Non-existent directory -> false
  const missing = detectPriorCuwinUsage({ dataRoot: path.join(tmp, 'does-not-exist') });
  assert.deepEqual(missing, { hasEvidence: false, reasons: [], firstToolUseAt: null });

  // 2. Empty directory + install/extension/builtin artifacts MUST remain false
  const freshDir = path.join(tmp, 'fresh');
  await mkdir(path.join(freshDir, 'browser-host'), { recursive: true });
  await mkdir(path.join(freshDir, 'reports'), { recursive: true });
  await mkdir(path.join(freshDir, 'experience'), { recursive: true });
  await mkdir(path.join(freshDir, 'test-cases'), { recursive: true });
  await writeFile(path.join(freshDir, 'browser-host', 'seen.json'), JSON.stringify({ lastSeenAt: Date.now() }), 'utf8');
  await writeFile(path.join(freshDir, 'reports', 'not-a-report.txt'), 'doctor', 'utf8');
  await writeFile(path.join(freshDir, 'experience', '.hidden.json'), '{}', 'utf8');
  await writeFile(path.join(freshDir, 'learned-index.json'), JSON.stringify({
    entries: [
      { id: 'builtin:github', kind: 'recipe', source: 'builtin', origin: 'builtin' },
      { id: 'builtin:arxiv', kind: 'recipe', builtin: true },
    ],
  }), 'utf8');
  assert.deepEqual(detectPriorCuwinUsage({ dataRoot: freshDir }), {
    hasEvidence: false,
    reasons: [],
    firstToolUseAt: null,
  }, 'Fresh install with browser-host/seen.json and built-in recipes must not fabricate prior usage');

  // 3. Real turn report file -> true (turn_reports)
  const reportDir = path.join(tmp, 'report-only');
  await mkdir(path.join(reportDir, 'reports'), { recursive: true });
  await writeFile(path.join(reportDir, 'reports', 'wincu-report-20261216-120000.html'), '<html></html>', 'utf8');
  const repRes = detectPriorCuwinUsage({ dataRoot: reportDir });
  assert.equal(repRes.hasEvidence, true);
  assert.deepEqual(repRes.reasons, ['turn_reports']);

  // 4. Real saved workflow in test-cases/ -> true (saved_workflows)
  const wfDir = path.join(tmp, 'wf-only');
  await mkdir(path.join(wfDir, 'test-cases'), { recursive: true });
  await saveCase({ version: 1, name: 'Daily', target: { kind: 'window', key: 'a'.repeat(64) },
    steps: [{ action: 'expectText', name: 'Example' }], updatedAt: new Date().toISOString() },
    false, { WCU_TEST_CASE_DIR: path.join(wfDir, 'test-cases') });
  const wfRes = detectPriorCuwinUsage({ dataRoot: wfDir });
  assert.equal(wfRes.hasEvidence, true);
  assert.deepEqual(wfRes.reasons, ['saved_workflows']);

  // 5. Real user note in experience/ -> true (experience_notes)
  const expDir = path.join(tmp, 'exp-only');
  await mkdir(path.join(expDir, 'experience'), { recursive: true });
  const experience = path.join(expDir, 'experience');
  await writeFile(path.join(experience, 'learning-state.json'), '{}');
  assert.equal(detectPriorCuwinUsage({ dataRoot: expDir }).hasEvidence, false);
  await saveNote({ key: 'web:example.org', label: 'Example' }, { text: 'Open the home tab first.' },
    { WCU_EXPERIENCE_DIR: experience });
  const expRes = detectPriorCuwinUsage({ dataRoot: expDir });
  assert.equal(expRes.hasEvidence, true);
  assert.deepEqual(expRes.reasons, ['experience_notes']);

  // 6. Non-builtin learned-index.json entry -> true (learned_index)
  const idxDir = path.join(tmp, 'idx-only');
  await mkdir(idxDir, { recursive: true });
  await writeFile(path.join(idxDir, 'learned-index.json'), JSON.stringify({
    entries: [
      { id: 'builtin:github', kind: 'recipe', source: 'builtin' },
      { id: 'user:invoice', kind: 'workflow', source: 'user' },
    ],
  }), 'utf8');
  const idxRes = detectPriorCuwinUsage({ dataRoot: idxDir });
  assert.equal(idxRes.hasEvidence, true);
  assert.deepEqual(idxRes.reasons, ['learned_index']);

  // 7. recordCuwinToolUse writes atomic usage-history.json, preserves firstToolUseAt, increments count
  const recDir = path.join(tmp, 'recorded');
  assert.equal(detectPriorCuwinUsage({ dataRoot: recDir }).hasEvidence, false);
  const t1 = 1797400000000;
  const t2 = 1797400060000;
  assert.equal(recordCuwinToolUse({ dataRoot: recDir, at: t1 }), true);
  assert.equal(recordCuwinToolUse({ dataRoot: recDir, at: t2 }), true);
  const recRes = detectPriorCuwinUsage({ dataRoot: recDir });
  assert.equal(recRes.hasEvidence, true);
  assert.deepEqual(recRes.reasons, ['tool_history']);
  assert.equal(recRes.firstToolUseAt, t1);

  // Corrupt JSON does not crash and reports false
  const badDir = path.join(tmp, 'corrupt');
  await mkdir(badDir, { recursive: true });
  await writeFile(path.join(badDir, USAGE_HISTORY_FILENAME), '{bad json', 'utf8');
  assert.equal(detectPriorCuwinUsage({ dataRoot: badDir }).hasEvidence, false);

  console.log(JSON.stringify({ passed: true, suite: 'usage-history', cases: 8 }));
} finally {
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
}
