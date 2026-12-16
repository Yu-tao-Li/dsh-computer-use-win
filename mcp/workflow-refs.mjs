import { createHash, randomBytes } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, open, readdir, rename, unlink, lstat } from 'node:fs/promises';
import path from 'node:path';
import { importDevtoolsFromFile, importDevtoolsRecording } from './devtools-importer.mjs';
import { cleanTextHint, computeDraftDigest, computeWorkflowDigest, getDraft, summarizeDraft, testCasesRoot } from './workflow-recorder.mjs';

export const WORKFLOW_REF_RE = /^wcu-ref-[a-f0-9]{32,64}$/;
export const DEFAULT_REF_TTL_MS = 5 * 60 * 1000;
export const MAX_REF_TTL_MS = 15 * 60 * 1000;
const MAX_REF_BYTES = 512 * 1024;
const MAX_VALUES_BYTES = 262144;
const CLAIMED_STALE_MS = 60 * 1000;
const UNC_OR_FILE_URL_RE = /^(?:[\\/]{2}|[\\/]\?[\\/]|file:\/\/)/i;
const inFlightConsumes = new Set();

const invalidRef = (message) => {
  throw Error('WORKFLOW_REF_INVALID: ' + message);
};

export function workflowRefsDir(env = process.env) {
  return path.join(testCasesRoot(env), 'refs');
}

export function workflowProfileKey(env = process.env) {
  return createHash('sha256').update(path.resolve(testCasesRoot(env))).digest('hex');
}

function clampTtl(ttlMs) {
  const n = Number(ttlMs);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_REF_TTL_MS;
  return Math.max(1000, Math.min(MAX_REF_TTL_MS, Math.round(n)));
}

function refFilePath(refId, env = process.env) {
  if (!WORKFLOW_REF_RE.test(String(refId ?? ''))) invalidRef('invalid reference token.');
  return path.join(workflowRefsDir(env), `${refId}.json`);
}

function newRefId() {
  return `wcu-ref-${randomBytes(24).toString('hex')}`;
}

export function sweepExpiredRefsSync(env = process.env, now = Date.now()) {
  const dir = workflowRefsDir(env);
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = path.join(dir, entry.name);
    if (entry.name.startsWith('.claimed-') || entry.name.startsWith('.pending-')) {
      try {
        const info = lstatSync(full);
        if (info.isFile() && now - info.mtimeMs > CLAIMED_STALE_MS) {
          unlinkSync(full);
        }
      } catch {}
      continue;
    }
    if (!entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
    try {
      const info = lstatSync(full);
      if (!info.isFile() || info.size > MAX_REF_BYTES) continue;
      const parsed = JSON.parse(readFileSync(full, 'utf8'));
      if (!Number.isFinite(parsed?.expiresAt) || parsed.expiresAt < now) {
        unlinkSync(full);
      }
    } catch {
      // Leave unreadable entries alone.
    }
  }
}

async function writeRefRecord(record, env = process.env) {
  const dir = workflowRefsDir(env);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  sweepExpiredRefsSync(env);
  const file = refFilePath(record.refId, env);
  const tmp = path.join(dir, `.pending-${randomBytes(12).toString('hex')}.json`);
  const payload = JSON.stringify(record) + '\n';
  if (Buffer.byteLength(payload, 'utf8') > MAX_REF_BYTES) {
    invalidRef('reference payload exceeds size limit.');
  }
  const handle = await open(tmp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, file);
  } finally {
    await unlink(tmp).catch((err) => {
      if (err?.code !== 'ENOENT') throw err;
    });
  }
  return file;
}

function readRefRecordSync(refId, env = process.env) {
  const file = refFilePath(refId, env);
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

async function consumeRefRecord(refId, expectedKind, env = process.env, now = Date.now(), { taskId, sessionId } = {}) {
  const file = refFilePath(refId, env);
  const claimKey = `${workflowProfileKey(env)}:${refId}`;
  // Synchronous in-process guard + atomic filesystem rename prevents concurrent
  // single-use consumption races both within one process and across processes.
  if (inFlightConsumes.has(claimKey)) {
    invalidRef('reference is already being consumed.');
  }
  inFlightConsumes.add(claimKey);
  const claimed = path.join(workflowRefsDir(env), `.claimed-${refId}-${randomBytes(8).toString('hex')}.json`);
  try {
    let preInfo;
    try {
      preInfo = await lstat(file);
    } catch {
      invalidRef('reference is missing, expired, or already used.');
    }
    if (!preInfo.isFile() || preInfo.size > MAX_REF_BYTES) {
      invalidRef('invalid reference record.');
    }
    try {
      await rename(file, claimed);
    } catch (err) {
      if (err?.code === 'ENOENT') invalidRef('reference was already consumed.');
      throw err;
    }

    let info;
    let parsed;
    try {
      info = await lstat(claimed);
      if (!info.isFile() || info.size > MAX_REF_BYTES) {
        invalidRef('invalid reference record.');
      }
      const handle = await open(claimed, 'r');
      try {
        const buf = Buffer.alloc(MAX_REF_BYTES + 1);
        const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
        if (bytesRead !== info.size || bytesRead > MAX_REF_BYTES) invalidRef('reference changed while reading.');
        try {
          parsed = JSON.parse(buf.subarray(0, bytesRead).toString('utf8'));
        } catch {
          invalidRef('malformed reference record.');
        }
      } finally {
        await handle.close();
      }
    } finally {
      await unlink(claimed).catch(() => {});
    }

    if (!parsed || typeof parsed !== 'object' || parsed.refId !== refId || parsed.kind !== expectedKind) {
      invalidRef('reference kind mismatch.');
    }
    if (parsed.profileKey !== workflowProfileKey(env)) {
      invalidRef('reference does not belong to this profile.');
    }
    if (parsed.taskId && parsed.taskId !== taskId) {
      invalidRef('reference does not belong to this task.');
    }
    if (parsed.sessionId && parsed.sessionId !== sessionId) {
      invalidRef('reference does not belong to this session.');
    }
    if (!Number.isFinite(parsed.expiresAt) || parsed.expiresAt < now) {
      invalidRef('reference has expired.');
    }
    sweepExpiredRefsSync(env, now);
    return parsed;
  } finally {
    inFlightConsumes.delete(claimKey);
  }
}

function readValuesJsonFile(valuesPath) {
  const filePath = String(valuesPath ?? '').trim();
  if (!filePath || filePath.includes('\0') || UNC_OR_FILE_URL_RE.test(filePath) || !path.isAbsolute(filePath)) {
    throw Error('INVALID_TEST_CASE: valuesPath must be a local absolute path to a JSON file.');
  }
  let rawText;
  let fd;
  try {
    const info = lstatSync(filePath);
    if (!info.isFile() || info.size > MAX_VALUES_BYTES) throw Error('INVALID_TEST_CASE: invalid values file.');
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(MAX_VALUES_BYTES + 1);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead !== info.size || bytesRead > MAX_VALUES_BYTES) throw Error('INVALID_TEST_CASE: invalid values file.');
    rawText = buf.subarray(0, bytesRead).toString('utf8');
  } catch (error) {
    if (error.message?.startsWith('INVALID_TEST_CASE:')) throw error;
    throw Error('INVALID_TEST_CASE: unable to read values file.');
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw Error('INVALID_TEST_CASE: values file does not contain valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Error('INVALID_TEST_CASE: values JSON must be an object.');
  }
  return parsed;
}

const FENCE = String.fromCharCode(96).repeat(3);
const SUPPORTED_V2_WORKFLOW_KINDS = new Set(['browser_workflow', 'desktop_workflow', 'mixed_workflow']);
function readSavedCaseSyncLocal(name, env = process.env) {
  const readable = Array.from(String(name).replace(/[^\p{L}\p{N}_-]+/gu, '-')).slice(0, 36).join('');
  const hash = createHash('sha256').update(String(name)).digest('hex');
  const file = path.join(testCasesRoot(env), `case-${readable}-${hash}.md`);
  const info = lstatSync(file);
  if (!info.isFile() || info.size > 262144) throw Error('INVALID_TEST_CASE: invalid saved workflow file.');
  const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const start = '\n' + FENCE + 'json\n';
  const end = '\n' + FENCE;
  const at = text.indexOf(start);
  const until = at === -1 ? -1 : text.indexOf(end, at + start.length);
  if (at === -1 || until === -1) throw Error('INVALID_TEST_CASE: missing saved workflow JSON.');
  const parsed = JSON.parse(text.slice(at + start.length, until));
  if (!parsed || parsed.version !== 2 || !SUPPORTED_V2_WORKFLOW_KINDS.has(parsed.kind) || parsed.name !== name) {
    throw Error('INVALID_TEST_CASE: valuesRef requires a saved v2 workflow.');
  }
  return parsed;
}

export { computeDraftDigest };

export async function createImportRef({ devtoolsPath, devtoolsJson, title, description, ttlMs, taskId, sessionId, env = process.env, now = Date.now() } = {}) {
  if ((devtoolsJson === undefined || devtoolsJson === null) && !devtoolsPath) {
    throw Error('WORKFLOW_IMPORT_INVALID: provide devtoolsPath or devtoolsJson.');
  }
  if (devtoolsJson !== undefined && devtoolsJson !== null && devtoolsPath !== undefined) {
    throw Error('WORKFLOW_IMPORT_INVALID: provide devtoolsPath or devtoolsJson, not both.');
  }
  const opts = { title, description, now: new Date(now) };
  // Parse & sanitize immediately so raw change.value and URL secrets never touch disk.
  const draft = devtoolsPath ? importDevtoolsFromFile(devtoolsPath, opts) : importDevtoolsRecording(devtoolsJson, opts);
  const draftDigest = computeDraftDigest(draft);
  const refId = newRefId();
  const expiresAt = now + clampTtl(ttlMs);
  await writeRefRecord(
    {
      version: 1,
      kind: 'import',
      refId,
      profileKey: workflowProfileKey(env),
      draftDigest,
      ...(typeof taskId === 'string' && taskId ? { taskId } : {}),
      ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
      createdAt: new Date(now).toISOString(),
      expiresAt,
      draft
    },
    env
  );
  return {
    importRef: refId,
    draftDigest,
    expiresAt: new Date(expiresAt).toISOString(),
    summary: summarizeDraft(draft)
  };
}

export async function consumeImportRef(importRef, { expectedDraftDigest, taskId, sessionId, env = process.env, now = Date.now() } = {}) {
  const record = await consumeRefRecord(importRef, 'import', env, now, { taskId, sessionId });
  if (!record.draft || record.draft.kind !== 'browser_workflow_draft') {
    invalidRef('corrupted import reference.');
  }
  const liveDigest = computeDraftDigest(record.draft);
  if (record.draftDigest && record.draftDigest !== liveDigest) {
    invalidRef('importRef integrity digest mismatch.');
  }
  if (expectedDraftDigest !== undefined && liveDigest !== expectedDraftDigest) {
    invalidRef('importRef does not match expected draft digest.');
  }
  return record.draft;
}

export async function createValuesRef({ name, values, valuesPath, ttlMs, taskId, sessionId, env = process.env, now = Date.now() } = {}) {
  if (typeof name !== 'string' || !name.trim()) {
    throw Error('INVALID_TEST_CASE: workflow name is required.');
  }
  if (values !== undefined && valuesPath !== undefined) {
    throw Error('INVALID_TEST_CASE: provide values or valuesPath, not both.');
  }
  const rawInput = valuesPath !== undefined ? readValuesJsonFile(valuesPath) : values;
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw Error('INVALID_TEST_CASE: values must be an object.');
  }
  let def;
  try {
    def = readSavedCaseSyncLocal(name, env);
  } catch (err) {
    if (err?.code === 'ENOENT') throw Error('TEST_CASE_NOT_FOUND: ' + name);
    throw err;
  }
  const expectedDigest = computeWorkflowDigest(def);
  if (def.digest && def.digest !== expectedDigest) {
    throw Error('INVALID_TEST_CASE: saved workflow integrity digest mismatch.');
  }
  const needed = new Map();
  for (const step of def.steps ?? []) {
    if ((step?.type === 'set_value' || step?.type === 'desktop_set_value') && step.inputKey) {
      const prev = needed.get(step.inputKey);
      needed.set(step.inputKey, {
        required: (prev?.required ?? false) || step.required !== false,
        sensitive: (prev?.sensitive ?? false) || step.sensitive === true
      });
    } else if (step?.type === 'navigate' && Array.isArray(step.queryParams)) {
      for (const spec of step.queryParams) {
        const paramKey = typeof spec?.paramKey === 'string' ? spec.paramKey : '';
        if (!paramKey) continue;
        const prev = needed.get(paramKey);
        needed.set(paramKey, {
          required: (prev?.required ?? false) || (spec.required === true && spec.default === undefined),
          sensitive: false
        });
      }
    } else if (step?.type === 'click' && step.targetTextParam && typeof step.targetTextParam === 'object') {
      const paramKey = typeof step.targetTextParam.paramKey === 'string' ? step.targetTextParam.paramKey : '';
      if (paramKey) {
        const prev = needed.get(paramKey);
        needed.set(paramKey, {
          required: (prev?.required ?? false) || step.targetTextParam.required !== false,
          sensitive: false
        });
      }
    }
  }
  const cleanValues = {};
  for (const [k, v] of Object.entries(rawInput)) {
    if (!needed.has(k)) throw Error('INVALID_TEST_CASE: unknown input parameter ' + k);
    if (needed.get(k).sensitive) {
      throw Error('INVALID_TEST_CASE: sensitive parameters cannot be supplied in valuesRef; enter them manually during replay.');
    }
    if (typeof v !== 'string' || v.length > 8192) {
      throw Error('INVALID_TEST_CASE: supply a string <= 8192 chars for ' + k);
    }
    cleanValues[k] = v;
  }
  for (const [k, meta] of needed) {
    if (meta.sensitive || !meta.required) continue;
    if (!Object.hasOwn(cleanValues, k)) {
      throw Error('INVALID_TEST_CASE: missing required runtime value for ' + k);
    }
  }
  const refId = newRefId();
  const expiresAt = now + clampTtl(ttlMs);
  await writeRefRecord(
    {
      version: 1,
      kind: 'values',
      refId,
      profileKey: workflowProfileKey(env),
      workflowName: def.name,
      workflowDigest: expectedDigest,
      ...(typeof taskId === 'string' && taskId ? { taskId } : {}),
      ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
      createdAt: new Date(now).toISOString(),
      expiresAt,
      values: cleanValues
    },
    env
  );
  return {
    valuesRef: refId,
    workflowName: def.name,
    digest: expectedDigest,
    boundKeys: Object.keys(cleanValues).sort(),
    expiresAt: new Date(expiresAt).toISOString()
  };
}

export function peekValuesRef(valuesRef, { workflowName, workflowDigest, taskId, sessionId, env = process.env, now = Date.now() } = {}) {
  const record = readRefRecordSync(valuesRef, env);
  if (!record) {
    invalidRef('reference is missing, expired, or already used.');
  }
  if (record.kind !== 'values') {
    invalidRef('reference kind mismatch.');
  }
  if (record.profileKey !== workflowProfileKey(env)) {
    invalidRef('reference does not belong to this profile.');
  }
  if (record.taskId && record.taskId !== taskId) {
    invalidRef('reference does not belong to this task.');
  }
  if (record.sessionId && record.sessionId !== sessionId) {
    invalidRef('reference does not belong to this session.');
  }
  if (!Number.isFinite(record.expiresAt) || record.expiresAt < now) {
    invalidRef('reference has expired.');
  }
  if (typeof workflowDigest !== 'string' || !workflowDigest || record.workflowName !== workflowName || record.workflowDigest !== workflowDigest) {
    invalidRef('valuesRef is not bound to this workflow version.');
  }
  if (!record.values || typeof record.values !== 'object' || Array.isArray(record.values)) {
    invalidRef('corrupted values reference.');
  }
  return structuredClone(record.values);
}

export async function consumeValuesRef(valuesRef, { workflowName, workflowDigest, taskId, sessionId, env = process.env, now = Date.now() } = {}) {
  const record = await consumeRefRecord(valuesRef, 'values', env, now, { taskId, sessionId });
  if (typeof workflowDigest !== 'string' || !workflowDigest || record.workflowName !== workflowName || record.workflowDigest !== workflowDigest) {
    invalidRef('valuesRef is not bound to this workflow version.');
  }
  if (!record.values || typeof record.values !== 'object' || Array.isArray(record.values)) {
    invalidRef('corrupted values reference.');
  }
  return record.values;
}

export async function createIntentRef({ operation, browserTab, draftId, name, ttlMs, taskId, sessionId, env = process.env, now = Date.now() } = {}) {
  if (!['start_record', 'save_draft'].includes(operation)) {
    invalidRef('intentRef supports start_record or save_draft only.');
  }
  const binding = { operation };
  if (operation === 'start_record') {
    const tab = String(browserTab ?? '').trim();
    if (!tab) invalidRef('start_record intent requires browserTab.');
    binding.browserTab = tab;
  } else if (operation === 'save_draft') {
    const draft = await getDraft(draftId, env);
    const cleanName = cleanTextHint(name, 200);
    if (!cleanName || cleanName !== String(name ?? '')) invalidRef('save_draft intent requires a valid workflow name.');
    binding.draftId = draft.draftId;
    binding.draftDigest = computeDraftDigest(draft);
    binding.name = cleanName;
  }
  const refId = newRefId();
  const expiresAt = now + clampTtl(ttlMs);
  await writeRefRecord(
    {
      version: 1,
      kind: 'intent',
      refId,
      profileKey: workflowProfileKey(env),
      ...(typeof taskId === 'string' && taskId ? { taskId } : {}),
      ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
      createdAt: new Date(now).toISOString(),
      expiresAt,
      binding
    },
    env
  );
  return {
    intentRef: refId,
    operation,
    expiresAt: new Date(expiresAt).toISOString()
  };
}

function intentBindingMatches(binding, expected) {
  if (!binding || binding.operation !== expected.operation) return false;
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

export async function consumeIntentRef(intentRef, expected, { taskId, sessionId, env = process.env, now = Date.now() } = {}) {
  const record = await consumeRefRecord(intentRef, 'intent', env, now, {
    taskId: taskId ?? expected?.taskId,
    sessionId: sessionId ?? expected?.sessionId
  });
  if (!intentBindingMatches(record.binding, expected)) {
    invalidRef('intentRef does not match the requested operation and target.');
  }
  return record.binding;
}
