// Lightweight leaf module for workflow/draft digesting, draft directory lookup,
// and stateless synchronous intent-ref verification.
// Zero heavy imports (never imports workflow-recorder.mjs, selector-bundle.mjs,
// devtools-importer.mjs, or workflow-refs.mjs) so policy.mjs stays cold-start lean.
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import { pluginDataRoot } from './data-paths.mjs';

export const DRAFT_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;
export const WORKFLOW_REF_RE = /^wcu-ref-[a-f0-9]{32,64}$/;
const MAX_REF_BYTES = 512 * 1024;

export const stableWorkflowJson = (value) =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]))
      : item
  );

export function computeWorkflowDigest(def) {
  return createHash('sha256')
    .update(
      stableWorkflowJson({
        version: 2,
        kind: def?.kind,
        name: def?.name,
        target: def?.target,
        steps: def?.steps
      })
    )
    .digest('hex');
}

export function computeDraftDigest(draft) {
  return createHash('sha256').update(stableWorkflowJson(draft)).digest('hex');
}

export function testCasesRoot(env = process.env) {
  return env.WCU_TEST_CASE_DIR || path.join(pluginDataRoot(env), 'test-cases');
}

export function draftsDir(env = process.env) {
  return path.join(testCasesRoot(env), 'drafts');
}

export function workflowRefsDir(env = process.env) {
  return path.join(testCasesRoot(env), 'refs');
}

export function workflowProfileKey(env = process.env) {
  return createHash('sha256').update(path.resolve(testCasesRoot(env))).digest('hex');
}

function readRefRecordSync(refId, env = process.env) {
  if (!WORKFLOW_REF_RE.test(String(refId ?? ''))) return null;
  const file = path.join(workflowRefsDir(env), `${refId}.json`);
  let info;
  try {
    info = lstatSync(file);
  } catch {
    return null;
  }
  if (!info.isFile() || info.size > MAX_REF_BYTES) return null;
  let fd;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(MAX_REF_BYTES + 1);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead !== info.size || bytesRead > MAX_REF_BYTES) return null;
    const parsed = JSON.parse(buf.subarray(0, bytesRead).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || parsed.refId !== refId) return null;
    return parsed;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function intentBindingMatches(binding, expected) {
  if (!binding || binding.operation !== expected?.operation) return false;
  if (expected.operation === 'start_record') {
    return typeof expected.browserTab === 'string' && binding.browserTab === expected.browserTab;
  }
  if (expected.operation === 'save_draft') {
    return (
      binding.draftId === expected.draftId &&
      binding.name === expected.name &&
      binding.draftDigest === expected.draftDigest
    );
  }
  return false;
}

export function peekValidIntentRefSync(intentRef, expected, env = process.env, now = Date.now()) {
  if (!WORKFLOW_REF_RE.test(String(intentRef ?? ''))) return false;
  const record = readRefRecordSync(intentRef, env);
  if (!record || record.kind !== 'intent') return false;
  if (record.profileKey !== workflowProfileKey(env)) return false;
  if (record.taskId && record.taskId !== expected?.taskId) return false;
  if (record.sessionId && record.sessionId !== expected?.sessionId) return false;
  if (!Number.isFinite(record.expiresAt) || record.expiresAt < now) return false;
  return intentBindingMatches(record.binding, expected);
}
