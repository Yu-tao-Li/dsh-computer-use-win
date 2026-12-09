import { createHash, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { mkdir, open, readdir, link, unlink, rename, lstat } from 'node:fs/promises';
import { pluginDataRoot } from './data-paths.mjs';
import { appForImage, appForUrl, withLock } from './experience.mjs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { assertBrowserUrl, collectWorkflowOrigins, computeWorkflowDigest } from './policy.mjs';
import {
  MAX_SELECTOR_LENGTH,
  MAX_WORKFLOW_STEPS,
  RISKY_KEYWORDS_RE,
  buildDraftParameters,
  classifyWorkflowClickRisk,
  cleanTextHint,
  discardDraft,
  getDraft,
  isSensitiveFieldMeta,
  listDrafts,
  parseWorkflowRoute,
  routeMatchesPrefix,
  routeMatchesTemplate,
  sanitizeUrlForWorkflow,
  summarizeDraft,
  testCasesRoot,
  writeDraft
} from './workflow-recorder.mjs';
import { WORKFLOW_REF_RE, consumeValuesRef } from './workflow-refs.mjs';

export { computeWorkflowDigest, discardDraft, getDraft, listDrafts, summarizeDraft, writeDraft };

const label = { type: 'string', minLength: 1, maxLength: 200 };
const actions = ['click', 'invoke', 'set_value', 'expect', 'expectText', 'clickText'];
export const MAX_WORKFLOW_ALIASES = 12;
export const MAX_ALIAS_LENGTH = 40;
export const WORKFLOW_OPERATIONS = Object.freeze([
  'list',
  'show',
  'save',
  'run',
  'start_record',
  'stop_record',
  'save_draft',
  'discard_draft',
  'list_drafts',
  'import_devtools'
]);

export const windowRegionSchema = {
  type: 'array',
  minItems: 4,
  maxItems: 4,
  items: { type: 'number', minimum: 0, maximum: 1 }
};
export const caseStepSchema = {
  type: 'array',
  minItems: 1,
  maxItems: 20,
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['action', 'name'],
    properties: {
      action: { type: 'string', enum: actions },
      name: label,
      region: windowRegionSchema,
      controlType: label,
      automationId: label,
      parameter: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_]{0,39}$' }
    }
  }
};
const workflowRefField = { type: 'string', pattern: '^wcu-ref-[a-f0-9]{32,64}$' };
export const testCaseSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['operation'],
  properties: {
    operation: { type: 'string', enum: [...WORKFLOW_OPERATIONS] },
    name: label,
    description: { type: 'string', maxLength: 500 },
    draftId: { type: 'string', pattern: '^[A-Za-z0-9_-]{4,80}$' },
    importRef: workflowRefField,
    valuesRef: workflowRefField,
    intentRef: workflowRefField,
    stepIndices: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_WORKFLOW_STEPS,
      items: { type: 'integer', minimum: 1, maximum: MAX_WORKFLOW_STEPS }
    },
    parameters: { type: 'object', additionalProperties: true },
    steps: caseStepSchema,
    values: { type: 'object', additionalProperties: true },
    replace: { type: 'boolean' },
    aliases: {
      type: 'array',
      maxItems: MAX_WORKFLOW_ALIASES,
      items: { type: 'string', minLength: 1, maxLength: MAX_ALIAS_LENGTH }
    }
  }
};

const invalid = (message) => {
  throw Error('INVALID_TEST_CASE: ' + message);
};
const clean = (text) =>
  typeof text === 'string' &&
  text.trim() &&
  text === text.trim() &&
  !/[\x00-\x1f\x7f]/.test(text) &&
  [...text].length <= 200;
const digest = (text) => createHash('sha256').update(text).digest('hex');
const folder = (env = process.env) => testCasesRoot(env);
function fileFor(name, env = process.env) {
  const readable = Array.from(name.replace(/[^\p{L}\p{N}_-]+/gu, '-'))
    .slice(0, 36)
    .join('');
  return path.join(folder(env), 'case-' + readable + '-' + digest(name) + '.md');
}
const fence = String.fromCharCode(96).repeat(3);

function validateSteps(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > 20) invalid('Use 1–20 steps.');
  for (const [index, step] of steps.entries()) {
    if (
      !step ||
      !actions.includes(step.action) ||
      !clean(step.name) ||
      Object.keys(step).some((k) => !Object.hasOwn(caseStepSchema.items.properties, k))
    )
      invalid('Invalid step or control name.');
    if (
      step.region !== undefined &&
      (!Array.isArray(step.region) ||
        step.region.length !== 4 ||
        step.region.some((n) => !Number.isFinite(n) || n < 0 || n > 1) ||
        step.region[0] >= step.region[2] ||
        step.region[1] >= step.region[3])
    )
      invalid('region must be normalized [left,top,right,bottom].');
    if (
      step.action === 'clickText' &&
      (steps[index + 1]?.action !== 'expectText' || !steps[index + 1].region)
    )
      invalid('Follow a visual click with a region and its expected new text.');
    if (step.action === 'clickText' && !step.region)
      invalid('clickText requires a recorded window region.');
    if (step.region && !['clickText', 'expectText'].includes(step.action))
      invalid('Only text-image steps take a region.');
    if (['expectText', 'clickText'].includes(step.action)) {
      if (step.controlType || step.automationId) invalid('An OCR/text step takes visible text in name.');
    } else if (!clean(step.controlType)) invalid('Give each control a name and controlType.');
    if (step.automationId !== undefined && !clean(step.automationId)) invalid('Invalid automationId.');
    if (
      step.action === 'set_value'
        ? typeof step.parameter !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(step.parameter)
        : step.parameter !== undefined
    )
      invalid('Only set_value takes a named parameter.');
  }
  if (!['expect', 'expectText'].includes(steps.at(-1).action)) invalid('End with an expected result.');
}

export function normalizeWorkflowAliases(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) invalid('aliases must be an array of short phrases.');
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') invalid('Each alias must be a non-empty string.');
    const cleaned = item.normalize('NFC').replace(/\s+/gu, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (!cleaned || [...cleaned].length > MAX_ALIAS_LENGTH) {
      invalid(`Each alias must be 1–${MAX_ALIAS_LENGTH} characters without control characters.`);
    }
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length > MAX_WORKFLOW_ALIASES) {
      invalid(`Use at most ${MAX_WORKFLOW_ALIASES} aliases.`);
    }
  }
  return out;
}

const VALID_V2_STEP_TYPES = new Set(['navigate', 'click', 'set_value', 'wait_for', 'keypress', 'manual_barrier']);
const VALID_SELECTOR = (sel) => typeof sel === 'string' && sel.trim().length > 0 && sel.length <= MAX_SELECTOR_LENGTH && !/[\x00-\x1f\x7f]/.test(sel);
const VALID_PARAM_KEY = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

function validateV2Steps(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > MAX_WORKFLOW_STEPS) {
    invalid(`Use 1–${MAX_WORKFLOW_STEPS} browser workflow steps.`);
  }
  for (const [index, step] of steps.entries()) {
    if (!step || typeof step !== 'object' || Array.isArray(step) || !VALID_V2_STEP_TYPES.has(step.type)) {
      invalid(`Invalid workflow step at ${index + 1}.`);
    }
    if (Object.hasOwn(step, 'value')) {
      invalid('Stored workflow steps must never contain raw input values.');
    }
    if (step.fallbackSelectors !== undefined) {
      if (!Array.isArray(step.fallbackSelectors) || step.fallbackSelectors.length > 3 || !step.fallbackSelectors.every(VALID_SELECTOR)) {
        invalid(`Invalid fallbackSelectors at step ${index + 1}.`);
      }
    }
    if (step.expectedRoute !== undefined) {
      if (typeof step.expectedRoute !== 'string' || !step.expectedRoute.trim()) {
        invalid(`Invalid expectedRoute at step ${index + 1}.`);
      }
      const sanitizedRoute = sanitizeUrlForWorkflow(step.expectedRoute);
      if (sanitizedRoute.urlTemplate !== step.expectedRoute) {
        invalid(`expectedRoute must be sanitized origin+pathname at step ${index + 1}.`);
      }
    }
    switch (step.type) {
      case 'navigate': {
        if (typeof step.urlTemplate !== 'string') invalid(`navigate requires urlTemplate at step ${index + 1}.`);
        const sanitized = sanitizeUrlForWorkflow(step.urlTemplate);
        if (sanitized.urlTemplate !== step.urlTemplate || (step.origin && step.origin !== sanitized.origin)) {
          invalid(`navigate URL must be sanitized origin+pathname at step ${index + 1}.`);
        }
        break;
      }
      case 'click': {
        if (!VALID_SELECTOR(step.selector)) invalid(`click requires a valid selector at step ${index + 1}.`);
        if (step.clickCount !== undefined && ![1, 2].includes(step.clickCount)) {
          invalid(`Invalid clickCount at step ${index + 1}.`);
        }
        break;
      }
      case 'set_value': {
        if (!VALID_SELECTOR(step.selector)) invalid(`set_value requires a valid selector at step ${index + 1}.`);
        if (typeof step.inputKey !== 'string' || !VALID_PARAM_KEY.test(step.inputKey)) {
          invalid(`set_value requires a valid inputKey at step ${index + 1}.`);
        }
        break;
      }
      case 'wait_for': {
        if (!step.selector && !step.urlPrefix) invalid(`wait_for requires selector or urlPrefix at step ${index + 1}.`);
        if (step.selector !== undefined && !VALID_SELECTOR(step.selector)) invalid(`Invalid selector at step ${index + 1}.`);
        if (step.urlPrefix !== undefined && (typeof step.urlPrefix !== 'string' || /[?#]/.test(step.urlPrefix))) {
          invalid(`Invalid urlPrefix at step ${index + 1}.`);
        }
        if (step.timeoutMs !== undefined && (!Number.isInteger(step.timeoutMs) || step.timeoutMs < 100 || step.timeoutMs > 60000)) {
          invalid(`Invalid timeoutMs at step ${index + 1}.`);
        }
        break;
      }
      case 'keypress': {
        if (step.key !== 'Enter') invalid(`Only Enter keypress is supported at step ${index + 1}.`);
        if (step.selector !== undefined && !VALID_SELECTOR(step.selector)) invalid(`Invalid selector at step ${index + 1}.`);
        break;
      }
      case 'manual_barrier': {
        if (typeof step.reason !== 'string' || !step.reason.trim()) invalid(`Invalid manual_barrier at step ${index + 1}.`);
        break;
      }
    }
  }
}

export function validateCaseRequest(input) {
  const { operation, name, description, draftId, importRef, valuesRef, intentRef, stepIndices, parameters, steps, values, replace, aliases } = input;
  if (Object.hasOwn(input, 'devtoolsJson') || Object.hasOwn(input, 'devtoolsPath') || Object.hasOwn(input, 'valuesPath')) {
    invalid('Raw devtoolsJson, devtoolsPath, and valuesPath inputs are not accepted on the model interface; use a trusted local importRef or valuesRef.');
  }
  if (Object.hasOwn(input, 'disabled') || Object.hasOwn(input, 'clearRecheck') || Object.hasOwn(input, 'needsRecheck')) {
    invalid('Workflow enable/disable and recheck status can only be changed by the user in Settings.');
  }
  if (!WORKFLOW_OPERATIONS.includes(operation)) invalid('Unsupported testCase operation: ' + operation);
  const validRef = (ref) => typeof ref === 'string' && WORKFLOW_REF_RE.test(ref);
  const forbidden = (cond, msg) => {
    if (cond) invalid(msg);
  };
  switch (operation) {
    case 'list':
      forbidden(
        name !== undefined || description !== undefined || draftId !== undefined || importRef !== undefined || valuesRef !== undefined || intentRef !== undefined ||
          stepIndices !== undefined || parameters !== undefined || steps !== undefined || values !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for list.'
      );
      break;
    case 'show':
      if (!clean(name)) invalid('Give the case a name.');
      forbidden(
        description !== undefined || draftId !== undefined || importRef !== undefined || valuesRef !== undefined || intentRef !== undefined ||
          stepIndices !== undefined || parameters !== undefined || steps !== undefined || values !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for show.'
      );
      break;
    case 'save':
      if (!clean(name)) invalid('Give the case a name.');
      if (aliases !== undefined) normalizeWorkflowAliases(aliases);
      if (description !== undefined && (typeof description !== 'string' || [...description].length > 500)) invalid('Invalid description.');
      forbidden(
        draftId !== undefined || importRef !== undefined || valuesRef !== undefined || intentRef !== undefined ||
          stepIndices !== undefined || parameters !== undefined || values !== undefined,
        'Unexpected options for save.'
      );
      validateSteps(steps);
      break;
    case 'run':
      if (!clean(name)) invalid('Give the case a name.');
      if (values !== undefined && valuesRef !== undefined) invalid('Provide values (v1) or valuesRef (v2), not both.');
      if (valuesRef !== undefined && !validRef(valuesRef)) invalid('Provide a valid valuesRef.');
      forbidden(
        description !== undefined || draftId !== undefined || importRef !== undefined || intentRef !== undefined ||
          stepIndices !== undefined || parameters !== undefined || steps !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for run.'
      );
      break;
    case 'start_record':
      if (name !== undefined && !clean(name)) invalid('Invalid recording name.');
      if (description !== undefined && (typeof description !== 'string' || [...description].length > 500)) invalid('Invalid description.');
      if (intentRef !== undefined && !validRef(intentRef)) invalid('Invalid intentRef.');
      forbidden(
        draftId !== undefined || importRef !== undefined || valuesRef !== undefined || stepIndices !== undefined ||
          parameters !== undefined || steps !== undefined || values !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for start_record.'
      );
      break;
    case 'stop_record':
      forbidden(
        name !== undefined || description !== undefined || draftId !== undefined || importRef !== undefined || valuesRef !== undefined || intentRef !== undefined ||
          stepIndices !== undefined || parameters !== undefined || steps !== undefined || values !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for stop_record.'
      );
      break;
    case 'list_drafts':
      forbidden(
        name !== undefined || description !== undefined || draftId !== undefined || importRef !== undefined || valuesRef !== undefined || intentRef !== undefined ||
          stepIndices !== undefined || parameters !== undefined || steps !== undefined || values !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for list_drafts.'
      );
      break;
    case 'discard_draft':
      if (typeof draftId !== 'string' || !/^[A-Za-z0-9_-]{4,80}$/.test(draftId)) invalid('Provide a valid draftId.');
      forbidden(
        name !== undefined || description !== undefined || importRef !== undefined || valuesRef !== undefined || intentRef !== undefined ||
          stepIndices !== undefined || parameters !== undefined || steps !== undefined || values !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for discard_draft.'
      );
      break;
    case 'save_draft':
      if (typeof draftId !== 'string' || !/^[A-Za-z0-9_-]{4,80}$/.test(draftId)) invalid('Provide a valid draftId.');
      if (!clean(name)) invalid('Give the workflow a name.');
      if (description !== undefined && (typeof description !== 'string' || [...description].length > 500)) invalid('Invalid description.');
      if (intentRef !== undefined && !validRef(intentRef)) invalid('Invalid intentRef.');
      if (aliases !== undefined) normalizeWorkflowAliases(aliases);
      forbidden(
        importRef !== undefined || valuesRef !== undefined || steps !== undefined || values !== undefined,
        'Unexpected options for save_draft.'
      );
      break;
    case 'import_devtools':
      if (!validRef(importRef)) invalid('Provide a valid importRef created by the local workflow CLI or host.');
      if (name !== undefined && !clean(name)) invalid('Invalid workflow name.');
      if (description !== undefined && (typeof description !== 'string' || [...description].length > 500)) invalid('Invalid description.');
      forbidden(
        draftId !== undefined || valuesRef !== undefined || intentRef !== undefined || stepIndices !== undefined || parameters !== undefined ||
          steps !== undefined || values !== undefined || replace !== undefined || aliases !== undefined,
        'Unexpected options for import_devtools.'
      );
      break;
  }
}

const V1_ALLOWED_KEYS = new Set([
  'version',
  'name',
  'description',
  'target',
  'appKey',
  'appLabel',
  'aliases',
  'disabled',
  'needsRecheck',
  'lastRunAt',
  'lastSuccessAt',
  'lastFailureReason',
  'updatedAt',
  'steps'
]);

const V2_ALLOWED_KEYS = new Set([
  'version',
  'kind',
  'name',
  'description',
  'source',
  'target',
  'viewport',
  'parameters',
  'risky',
  'hasRiskySteps',
  'hasManualBarriers',
  'digest',
  'aliases',
  'disabled',
  'needsRecheck',
  'lastRunAt',
  'lastSuccessAt',
  'lastFailureReason',
  'createdAt',
  'updatedAt',
  'steps'
]);

function validateOptionalMeta(data) {
  if (data.aliases !== undefined) normalizeWorkflowAliases(data.aliases);
  if (data.disabled !== undefined && typeof data.disabled !== 'boolean') invalid('Invalid disabled metadata.');
  if (data.needsRecheck !== undefined && typeof data.needsRecheck !== 'boolean') invalid('Invalid needsRecheck metadata.');
  for (const field of ['lastRunAt', 'lastSuccessAt', 'updatedAt']) {
    if (data[field] !== undefined && (typeof data[field] !== 'string' || data[field].length > 64 || /[\x00-\x1f\x7f]/.test(data[field]))) {
      invalid(`Invalid ${field} metadata.`);
    }
  }
  if (data.lastFailureReason !== undefined && (typeof data.lastFailureReason !== 'string' || data.lastFailureReason.length > 120 || /[\x00-\x1f\x7f]/.test(data.lastFailureReason))) {
    invalid('Invalid lastFailureReason metadata.');
  }
  if (data.appKey !== undefined && (typeof data.appKey !== 'string' || !/^(?:win|web):[^\x00-\x1f\x7f]{1,200}$/u.test(data.appKey))) {
    invalid('Invalid appKey metadata.');
  }
  if (data.appLabel !== undefined && (typeof data.appLabel !== 'string' || !clean(data.appLabel))) {
    invalid('Invalid appLabel metadata.');
  }
}

export function workflowDigest(data) {
  return computeWorkflowDigest(data);
}

export function computeWorkflowContentDigest(data) {
  if (!data || typeof data !== 'object') return '';
  if (data.version === 2) return computeWorkflowDigest(data);
  return createHash('sha256')
    .update(JSON.stringify({ version: 1, name: data.name ?? '', target: data.target ?? null, steps: data.steps ?? [] }))
    .digest('hex');
}

export function computeWorkflowRevision(data) {
  if (!data || typeof data !== 'object') return '';
  return createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 24);
}

function validateDefinition(data) {
  if (!data || typeof data !== 'object') invalid('Unsupported saved case.');
  if (data.version === 1) {
    if (
      Object.keys(data).some((k) => !V1_ALLOWED_KEYS.has(k)) ||
      !clean(data.name) ||
      !data.target ||
      Object.keys(data.target).some((k) => !['kind', 'key'].includes(k)) ||
      !['browser', 'window'].includes(data.target.kind) ||
      !/^[a-f0-9]{64}$/.test(data.target.key)
    )
      invalid('Unsupported saved case.');
    validateOptionalMeta(data);
    validateSteps(data.steps);
    return data;
  }
  if (data.version === 2) {
    if (
      Object.keys(data).some((k) => !V2_ALLOWED_KEYS.has(k)) ||
      data.kind !== 'browser_workflow' ||
      !clean(data.name) ||
      !data.target ||
      data.target.kind !== 'browser' ||
      typeof data.target.origin !== 'string'
    ) {
      invalid('Unsupported saved browser workflow.');
    }
    if (data.target.origin) {
      const sanitized = sanitizeUrlForWorkflow(data.target.origin === 'file://' ? 'file:///' : data.target.origin);
      if (sanitized.origin !== data.target.origin) invalid('Invalid workflow origin.');
    }
    validateOptionalMeta(data);
    validateV2Steps(data.steps);
    const expected = computeWorkflowDigest(data);
    if (data.digest && data.digest !== expected) {
      invalid('Saved workflow integrity digest mismatch.');
    }
    return data;
  }
  invalid('Unsupported saved case.');
}

function parseDefinitionFromMarkdown(rawText) {
  const text = rawText.replace(/\r\n/g, '\n');
  const start = '\n' + fence + 'json\n',
    end = '\n' + fence;
  const at = text.indexOf(start),
    until = text.indexOf(end, at + start.length);
  if (at === -1 || until === -1) invalid('Missing case definition.');
  let data;
  try {
    data = JSON.parse(text.slice(at + start.length, until));
  } catch {
    invalid('Invalid JSON in local case.');
  }
  return validateDefinition(data);
}

async function readCase(file) {
  const info = await lstat(file);
  if (!info.isFile() || info.size > 262144) invalid('Invalid local case file.');
  const handle = await open(file, 'r');
  try {
    const bytes = Buffer.alloc(262145);
    const size = (await handle.read(bytes, 0, bytes.length, 0)).bytesRead;
    if (size !== info.size || size > 262144) invalid('File changed while reading.');
    return parseDefinitionFromMarkdown(bytes.subarray(0, size).toString('utf8'));
  } finally {
    await handle.close();
  }
}

export function getCaseSync(name, env = process.env) {
  if (!clean(name)) return null;
  const file = fileFor(name, env);
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 262144) return null;
    const data = parseDefinitionFromMarkdown(readFileSync(file, 'utf8'));
    if (data.name !== name) return null;
    if (data.version === 1) return { version: 1, name: data.name, target: data.target };
    const riskySteps = data.steps
      .map((s, i) => (s.risky ? { step: i + 1, type: s.type, riskReason: s.riskReason || 'sensitive_action' } : null))
      .filter(Boolean);
    return {
      version: 2,
      kind: 'browser_workflow',
      name: data.name,
      origin: data.target.origin,
      digest: data.digest ?? computeWorkflowDigest(data),
      hasRiskySteps: Boolean(data.hasRiskySteps || riskySteps.length > 0),
      riskySteps
    };
  } catch {
    return null;
  }
}

export async function getCase(name, env = process.env) {
  const file = fileFor(name, env);
  try {
    const data = await readCase(file);
    if (data.name !== name) invalid('Stored name changed. Save under a new name.');
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') throw Error('TEST_CASE_NOT_FOUND: ' + name);
    throw error;
  }
}

export async function listCaseDetails(env = process.env) {
  const dir = folder(env);
  let files;
  try {
    files = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return { cases: [], skipped: 0 };
    throw error;
  }
  const cases = [];
  let skipped = 0;
  for (const file of files) {
    if (!file.isFile() || !/^case-.*-[a-f0-9]{64}\.md$/u.test(file.name)) continue;
    try {
      const data = await readCase(path.join(dir, file.name));
      if (path.basename(fileFor(data.name, env)) !== file.name) throw Error('renamed');
      cases.push(data);
    } catch {
      skipped++;
    }
  }
  cases.sort((a, b) => a.name.localeCompare(b.name));
  return { cases, skipped };
}

export async function listCases(env = process.env) {
  const { cases, skipped } = await listCaseDetails(env);
  return { cases: cases.map((item) => item.name), skipped };
}

export async function updateWorkflowMeta(name, patch = {}, env = process.env) {
  if (!clean(name)) invalid('Give the workflow a name.');
  const file = fileFor(name, env);
  return withLock(file, async () => {
    const data = await getCase(name, env);
    const liveRevision = computeWorkflowRevision(data);
    const liveDigest = computeWorkflowContentDigest(data);
    if (patch.requireExpectedVersion === true && (!patch.expectedRevision || !patch.expectedDigest)) {
      throw Error('WORKFLOW_CONFLICT: workflow version check requires revision and digest.');
    }
    if (patch.expectedRevision !== undefined && liveRevision !== String(patch.expectedRevision)) {
      throw Error('WORKFLOW_CONFLICT: workflow was modified since it was loaded.');
    }
    if (patch.expectedDigest !== undefined && liveDigest !== String(patch.expectedDigest)) {
      throw Error('WORKFLOW_CONFLICT: workflow content changed.');
    }
    if (patch.requireEnabled === true && data.disabled === true) {
      return null;
    }
    const next = { ...data };
    if (Object.hasOwn(patch, 'aliases')) {
      const aliases = normalizeWorkflowAliases(patch.aliases);
      if (aliases.length) next.aliases = aliases;
      else delete next.aliases;
    }
    if (Object.hasOwn(patch, 'disabled')) {
      if (typeof patch.disabled !== 'boolean') invalid('disabled must be boolean.');
      if (patch.disabled) next.disabled = true;
      else delete next.disabled;
    }
    if (Object.hasOwn(patch, 'needsRecheck')) {
      if (typeof patch.needsRecheck !== 'boolean') invalid('needsRecheck must be boolean.');
      if (patch.needsRecheck) next.needsRecheck = true;
      else {
        delete next.needsRecheck;
        delete next.lastFailureReason;
      }
    }
    if (Object.hasOwn(patch, 'lastRunAt') && typeof patch.lastRunAt === 'string') {
      next.lastRunAt = patch.lastRunAt;
    }
    if (Object.hasOwn(patch, 'lastSuccessAt') && typeof patch.lastSuccessAt === 'string') {
      next.lastSuccessAt = patch.lastSuccessAt;
    }
    if (Object.hasOwn(patch, 'lastFailureReason')) {
      const cleanedReason = cleanTextHint(patch.lastFailureReason, 100);
      if (cleanedReason) next.lastFailureReason = cleanedReason;
      else delete next.lastFailureReason;
    }
    next.updatedAt = new Date().toISOString();
    validateDefinition(next);
    await saveCase(next, true, env);
    return next;
  });
}

const RECHECK_IGNORED_REASONS = new Set([
  'COMPUTER_USE_CANCELLED',
  'WCU_APPROVAL_REQUIRED',
  'WCU_POLICY_DENIED',
  'WORKFLOW_DISABLED',
  'WORKFLOW_MANUAL_BARRIER',
  'WORKFLOW_REF_INVALID',
  'WORKFLOW_EXTENSION_UPDATE_REQUIRED',
  'INVALID_ARGUMENTS',
  'INVALID_TEST_CASE'
]);

export async function recordWorkflowOutcome(name, { ok, reason, expectedDigest } = {}, env = process.env) {
  if (!clean(name)) return null;
  const nowIso = new Date().toISOString();
  const code = String(reason ?? '').replace(/^WORKFLOW_STEP_FAILED\s*\(([^)]+)\).*$/, '$1').split(/[:\s]/)[0].trim();
  const identityGuard = {
    requireEnabled: true,
    ...(expectedDigest !== undefined ? { expectedDigest } : {})
  };
  if (ok) {
    return updateWorkflowMeta(name, { ...identityGuard, needsRecheck: false, lastRunAt: nowIso, lastSuccessAt: nowIso }, env).catch(() => null);
  }
  if (RECHECK_IGNORED_REASONS.has(code)) {
    return updateWorkflowMeta(name, { ...identityGuard, lastRunAt: nowIso }, env).catch(() => null);
  }
  return updateWorkflowMeta(
    name,
    { ...identityGuard, needsRecheck: true, lastRunAt: nowIso, lastFailureReason: cleanTextHint(reason || code || 'failed', 100) || 'failed' },
    env
  ).catch(() => null);
}

export async function deleteCase(name, { expectedRevision, expectedDigest, requireExpectedVersion = false } = {}, env = process.env) {
  if (!clean(name)) invalid('Give the workflow a name.');
  const file = fileFor(name, env);
  return withLock(file, async () => {
    try {
      const data = await readCase(file);
      if (data.name !== name) return false;
      const liveRevision = computeWorkflowRevision(data);
      const liveDigest = computeWorkflowContentDigest(data);
      if (requireExpectedVersion && (!expectedRevision || !expectedDigest)) {
        throw Error('WORKFLOW_CONFLICT: workflow delete requires revision and digest.');
      }
      if (expectedRevision !== undefined && liveRevision !== String(expectedRevision)) {
        throw Error('WORKFLOW_CONFLICT: workflow was modified since it was loaded.');
      }
      if (expectedDigest !== undefined && liveDigest !== String(expectedDigest)) {
        throw Error('WORKFLOW_CONFLICT: workflow content changed.');
      }
      await unlink(file);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  });
}

function formatStepMarkdown(step, index) {
  if (step.type) {
    if (step.type === 'navigate') return `    ${index + 1}. navigate  ${step.urlTemplate}`;
    if (step.type === 'set_value') {
      const tag = step.sensitive ? ' [sensitive]' : '';
      return `    ${index + 1}. set_value  ${step.selector}  ($${step.inputKey})${tag}`;
    }
    if (step.type === 'click') {
      const labelPart = step.textHint ? ` "${step.textHint}"` : '';
      const riskPart = step.risky ? ' [risky]' : '';
      return `    ${index + 1}. click  ${step.selector}${labelPart}${riskPart}`;
    }
    if (step.type === 'wait_for') return `    ${index + 1}. wait_for  ${step.selector ?? step.urlPrefix}`;
    if (step.type === 'keypress') return `    ${index + 1}. keypress  ${step.key}${step.risky ? ' [risky]' : ''}`;
    if (step.type === 'manual_barrier') return `    ${index + 1}. manual_barrier  ${step.reason}`;
  }
  const target = [step.controlType, step.name].filter(Boolean).join(' · ');
  const parameter = step.parameter ? '  ($' + step.parameter + ')' : '';
  const region = step.region ? '  [' + step.region.join(', ') + ']' : '';
  return '    ' + (index + 1) + '. ' + step.action + '  ' + target + parameter + region;
}

export async function saveCase(data, replace, env = process.env) {
  const dir = folder(env);
  await mkdir(dir, { recursive: true });
  const file = fileFor(data.name, env),
    tmp = path.join(dir, '.pending-' + randomUUID());
  // Indented Markdown displays user-supplied names literally, even if they contain links or HTML.
  const lines = data.steps.map(formatStepMarkdown);
  const content = [
    '# Saved workflow',
    '',
    '    ' + data.name,
    ...(data.description ? ['', '    ' + data.description] : []),
    '',
    '## Steps',
    '',
    ...lines,
    '',
    '## Definition',
    '',
    fence + 'json',
    JSON.stringify(data, null, 2),
    fence,
    ''
  ].join('\n');
  const maxBytes = data.version === 2 ? 262144 : 65536;
  if (Buffer.byteLength(content) > maxBytes) {
    invalid(`The case exceeds ${data.version === 2 ? '256' : '64'} KiB. Shorten it before saving.`);
  }
  const handle = await open(tmp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (replace) await rename(tmp, file);
    else await link(tmp, file);
  } catch (error) {
    if (error.code === 'EEXIST')
      throw Error('TEST_CASE_EXISTS: choose a new name or explicitly replace this case.');
    throw error;
  } finally {
    await unlink(tmp).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  return file;
}

export function summarizeWorkflowForModel(def) {
  if (!def || def.version !== 2) return def;
  return {
    version: 2,
    kind: 'browser_workflow',
    name: def.name,
    source: def.source,
    target: { kind: 'browser', origin: def.target?.origin || '' },
    parameters: (Array.isArray(def.parameters) ? def.parameters : []).map((p) => ({
      key: p.key,
      inputType: p.inputType || 'text',
      sensitive: p.sensitive === true,
      required: p.required !== false
    })),
    risky: def.risky === true,
    hasRiskySteps: def.hasRiskySteps === true,
    hasManualBarriers: def.hasManualBarriers === true,
    ...(Array.isArray(def.aliases) && def.aliases.length ? { aliases: def.aliases } : {}),
    ...(def.disabled ? { disabled: true } : {}),
    ...(def.needsRecheck ? { needsRecheck: true, ...(def.lastFailureReason ? { lastFailureReason: def.lastFailureReason } : {}) } : {}),
    ...(def.lastSuccessAt ? { lastSuccessAt: def.lastSuccessAt } : {}),
    digest: def.digest ?? computeWorkflowDigest(def),
    createdAt: def.createdAt,
    updatedAt: def.updatedAt,
    stepCount: Array.isArray(def.steps) ? def.steps.length : 0,
    steps: (def.steps ?? []).map((step, index) => ({
      step: index + 1,
      type: step.type,
      ...(step.inputKey ? { inputKey: step.inputKey, sensitive: step.sensitive === true } : {}),
      ...(step.key ? { key: step.key } : {}),
      ...(step.reason ? { reason: step.reason } : {}),
      ...(step.risky ? { risky: true, riskReason: step.riskReason } : {})
    }))
  };
}

export async function saveDraftAsWorkflow(input, env = process.env, preloadedDraft = null) {
  const draft = preloadedDraft ?? (await getDraft(input.draftId, env));
  let selectedSteps = draft.steps;
  if (Array.isArray(input.stepIndices)) {
    const seen = new Set();
    selectedSteps = [];
    for (const idx of input.stepIndices) {
      if (!Number.isInteger(idx) || idx < 1 || idx > draft.steps.length) {
        invalid(`stepIndices entry ${idx} is out of range (1..${draft.steps.length}).`);
      }
      if (!seen.has(idx)) {
        seen.add(idx);
        selectedSteps.push(draft.steps[idx - 1]);
      }
    }
  }
  if (!selectedSteps.length) {
    invalid('Draft has no steps to save.');
  }
  // Ensure every saved v2 click step is marked risky so host pre-execute always
  // prompts and signs the step index before replay.
  selectedSteps = selectedSteps.map((step) => {
    if (step?.type === 'click' && step.risky !== true) {
      const risk = classifyWorkflowClickRisk({
        selector: step.selector,
        fallbackSelectors: step.fallbackSelectors,
        textHint: step.textHint
      });
      return { ...step, risky: true, riskReason: risk.riskReason };
    }
    return step;
  });
  validateV2Steps(selectedSteps);

  const parameters = buildDraftParameters(selectedSteps);
  if (input.parameters && typeof input.parameters === 'object') {
    for (const param of parameters) {
      const override = input.parameters[param.key];
      if (!override || typeof override !== 'object') continue;
      if (typeof override.description === 'string') {
        param.description = cleanTextHint(override.description, 200);
      }
      if (typeof override.required === 'boolean') {
        param.required = override.required;
      }
    }
  }

  const firstNav = selectedSteps.find((s) => s.type === 'navigate');
  const origin = draft.expectedOrigin || firstNav?.origin || '';
  const route = draft.expectedRoute || firstNav?.urlTemplate || '';
  const routeQueryOrHashRedacted = Boolean(draft.expectedRouteQueryOrHashRedacted || firstNav?.queryOrHashRedacted);
  const nowIso = new Date().toISOString();
  const definition = {
    version: 2,
    kind: 'browser_workflow',
    name: input.name,
    ...(input.description || draft.description
      ? { description: cleanTextHint(input.description || draft.description, 500) }
      : {}),
    source: draft.source,
    target: {
      kind: 'browser',
      origin,
      ...(route ? { route } : {}),
      ...(routeQueryOrHashRedacted ? { routeQueryOrHashRedacted: true } : {}),
      ...(draft.expectedTitleHint ? { titleHint: draft.expectedTitleHint } : {})
    },
    ...(draft.viewport ? { viewport: draft.viewport } : {}),
    parameters,
    risky: selectedSteps.some((s) => s.risky === true),
    hasRiskySteps: selectedSteps.some((s) => s.risky === true),
    hasManualBarriers: selectedSteps.some((s) => s.type === 'manual_barrier'),
    ...(Array.isArray(input.aliases) && input.aliases.length ? { aliases: normalizeWorkflowAliases(input.aliases) } : {}),
    createdAt: draft.createdAt || nowIso,
    updatedAt: nowIso,
    steps: selectedSteps
  };
  definition.digest = workflowDigest(definition);

  validateDefinition(definition);
  const file = await saveCase(definition, input.replace === true, env);
  await discardDraft(input.draftId, env);
  return {
    saved: definition.name,
    file,
    version: 2,
    digest: definition.digest,
    stepCount: definition.steps.length,
    hasRiskySteps: definition.hasRiskySteps,
    hasManualBarriers: definition.hasManualBarriers,
    parameters: definition.parameters
  };
}

function identity(state) {
  if (state.url !== undefined) {
    const url = new URL(state.url);
    if (!['https:', 'http:', 'file:'].includes(url.protocol)) invalid('Use an application page.');
    return { kind: 'browser', key: digest(url.protocol + '//' + url.host + '\n' + url.pathname) };
  }
  // WinForms appends a process-specific suffix to its registered window class.
  if (!state.application) invalid('Cannot identify the target application.');
  return {
    kind: 'window',
    key: digest(
      state.application.toLowerCase() +
        '\n' +
        state.title +
        '\n' +
        String(state.className).replace(/\.app\.0\..*$/i, '.app')
    )
  };
}

function bindings(steps, values = {}) {
  const needed = new Set(steps.filter((s) => s.action === 'set_value').map((s) => s.parameter));
  if (Object.keys(values).some((k) => !needed.has(k))) invalid('Unknown input parameter.');
  for (const key of needed)
    if (!Object.hasOwn(values, key) || typeof values[key] !== 'string' || values[key].length > 8192)
      invalid('Supply a string for ' + key + '.');
  return values;
}

function bindWorkflowValues(steps, rawInput = {}) {
  if (rawInput !== undefined && (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput))) {
    invalid('values must be an object.');
  }
  const inputMap = rawInput ?? {};
  const needed = new Map();
  for (const step of steps) {
    if (step.type !== 'set_value') continue;
    const prev = needed.get(step.inputKey);
    needed.set(step.inputKey, {
      required: (prev?.required ?? false) || step.required !== false,
      sensitive: (prev?.sensitive ?? false) || step.sensitive === true
    });
  }
  if (Object.keys(inputMap).some((k) => !needed.has(k))) {
    invalid('Unknown input parameter.');
  }
  for (const [key, meta] of needed) {
    // Sensitive parameters ALWAYS halt at execution with WORKFLOW_MANUAL_BARRIER in 0.6.9.
    if (meta.sensitive) continue;
    if (!Object.hasOwn(inputMap, key) || typeof inputMap[key] !== 'string' || inputMap[key].length > 8192) {
      invalid('Supply a string for ' + key + '.');
    }
  }
  return inputMap;
}

function requiredTools(step) {
  if (step.action === 'clickText') return ['ocr', 'click'];
  if (step.region) return ['ocr'];
  if (step.action === 'expectText') return ['wait_for'];
  return step.action === 'expect' ? ['find'] : ['find', step.action];
}

function requiredV2Tools(step) {
  switch (step.type) {
    case 'navigate':
      return ['set_value'];
    case 'click':
      return [step.clickCount === 2 ? 'double_click' : 'click'];
    case 'set_value':
      return ['set_value'];
    case 'wait_for':
      return ['wait_for'];
    case 'keypress':
      return ['keypress'];
    default:
      return [];
  }
}

const nativeOptions = {
  invoke: { fallbackClick: false },
  click: { dispatch: 'background' },
  set_value: { fallbackType: false }
};

const isExpectation = (step) => step.action === 'expect' || step.action === 'expectText';
const sameControl = (step) => (candidate) =>
  candidate.name === step.name && (!step.automationId || candidate.automationId === step.automationId);
const STALE_HINT =
  'The expected result was already showing before the step that should produce it, so this run could not tell a working step from a broken one. Reset the window or page (or record an expected result that appears only after the steps) and run again.';

function checkActionResult(result, allowQueuedClick = false) {
  if (
    result?.dialog ||
    result?.fileChooser ||
    result?.openedTabs?.length ||
    result?.tabClosed ||
    result?.stillLoading
  )
    throw Error('TEST_CASE_TARGET_CHANGED');
  if (result?.ok !== true) throw Error('unconfirmedAction');
  if (allowQueuedClick && result.method === 'postmessage') return;
  if (result.verified === false || result.verification === 'unconfirmed') throw Error('unconfirmedAction');
}

async function resolveSingleSelector(lane, tab, selector) {
  const send = (method, params) =>
    typeof lane.send === 'function' ? lane.send(tab, method, params) : tab.browser.cdp.send(method, params, tab.sessionId);

  // Extension 0.1.2+ static MV3 selector resolution (zero dynamic JS over native pipe).
  if (tab?.browser?.source === 'extension') {
    const res = await send('DSH.workflowResolveSelector', { selector });
    if (!res || typeof res !== 'object') return { status: 'missing' };
    if (res.documentChanged) return { status: 'missing', documentChanged: true, documentVersion: res.documentVersion };
    if (res.status === 'found' && Number.isInteger(res.backendNodeId) && res.backendNodeId > 0) {
      return { status: 'found', backendNodeId: res.backendNodeId, ...(res.documentVersion !== undefined ? { documentVersion: res.documentVersion } : {}) };
    }
    if (res.status === 'ambiguous' && Number.isInteger(res.count)) {
      return { status: 'ambiguous', count: res.count, ...(res.documentVersion !== undefined ? { documentVersion: res.documentVersion } : {}) };
    }
    return { status: 'missing', ...(res.documentVersion !== undefined ? { documentVersion: res.documentVersion } : {}) };
  }

  if (!selector.startsWith('text=') && typeof lane.getBackendNodeForSelector === 'function') {
    let res;
    try {
      res = await lane.getBackendNodeForSelector(tab, selector);
    } catch (error) {
      if (/Could not find node/i.test(String(error?.message)) && typeof lane.send === 'function') {
        await lane.send(tab, 'DOM.getDocument', { depth: 0 }).catch(() => {});
        res = await lane.getBackendNodeForSelector(tab, selector);
      } else {
        throw error;
      }
    }
    if (!res) return { status: 'missing' };
    if (typeof res === 'number' && res > 0) return { status: 'found', backendNodeId: res };
    if (typeof res === 'object') {
      if (Number.isInteger(res.count) && res.count === 0) return { status: 'missing' };
      if (Number.isInteger(res.count) && res.count > 1) return { status: 'ambiguous', count: res.count };
      if (res.backendNodeId) return { status: 'found', backendNodeId: res.backendNodeId };
    }
    return { status: 'missing' };
  }

  const resolveInFrame = async () => {
    if (selector.startsWith('text=')) {
      const targetText = selector.slice('text='.length).trim();
      let objectId = '';
      try {
        const evalRes = await send('Runtime.evaluate', {
          expression: `(() => {
            const want = ${JSON.stringify(targetText)}.replace(/\\s+/g, ' ').trim();
            const nodes = Array.from(document.querySelectorAll('button, a, [role="button"], [role="link"], label, input[type="submit"], input[type="button"]'));
            const matches = nodes.filter(el => {
              const t = String(el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
              return t === want;
            });
            globalThis.__wcuWorkflowMatchedNodes = matches;
            return matches.length;
          })()`,
          returnByValue: true
        });
        const count = Number(evalRes?.result?.value ?? 0);
        if (count === 0) return { status: 'missing' };
        if (count > 1) return { status: 'ambiguous', count };
        const obj = await send('Runtime.evaluate', {
          expression: 'globalThis.__wcuWorkflowMatchedNodes && globalThis.__wcuWorkflowMatchedNodes[0]',
          returnByValue: false
        });
        objectId = obj?.result?.objectId || '';
        if (!objectId) return { status: 'missing' };
        const described = await send('DOM.describeNode', { objectId });
        const backendNodeId = described?.node?.backendNodeId;
        return backendNodeId ? { status: 'found', backendNodeId } : { status: 'missing' };
      } finally {
        if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => {});
        await send('Runtime.evaluate', {
          expression: 'try { delete globalThis.__wcuWorkflowMatchedNodes; } catch {}',
          returnByValue: true
        }).catch(() => {});
      }
    }

    let objectId = '';
    try {
      const evalRes = await send('Runtime.evaluate', {
        expression: `(() => {
          try {
            return document.querySelectorAll(${JSON.stringify(selector)}).length;
          } catch {
            return -1;
          }
        })()`,
        returnByValue: true
      });
      const count = Number(evalRes?.result?.value ?? 0);
      if (count <= 0) return { status: 'missing' };
      if (count > 1) return { status: 'ambiguous', count };
      const obj = await send('Runtime.evaluate', {
        expression: `document.querySelector(${JSON.stringify(selector)})`,
        returnByValue: false
      });
      objectId = obj?.result?.objectId || '';
      if (!objectId) return { status: 'missing' };
      const described = await send('DOM.describeNode', { objectId });
      const backendNodeId = described?.node?.backendNodeId;
      return backendNodeId ? { status: 'found', backendNodeId } : { status: 'missing' };
    } finally {
      if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => {});
    }
  };

  if (typeof lane.frames?.scope === 'function') {
    return lane.frames.scope(resolveInFrame);
  }
  return resolveInFrame();
}

async function resolveWorkflowTarget(lane, tab, step) {
  const candidates = [step.selector, ...(step.fallbackSelectors ?? [])].filter(Boolean);
  let ambiguousCount = 0;
  let documentChanged = false;
  const uniqueMatches = new Map();
  for (const cand of candidates) {
    try {
      const outcome = await resolveSingleSelector(lane, tab, cand);
      if (outcome.documentChanged) {
        documentChanged = true;
        break;
      }
      if (outcome.status === 'found') {
        if (!uniqueMatches.has(outcome.backendNodeId)) {
          uniqueMatches.set(outcome.backendNodeId, { selector: cand, documentVersion: outcome.documentVersion });
        }
      } else if (outcome.status === 'ambiguous') {
        ambiguousCount ||= outcome.count;
      }
    } catch {
      // Try next fallback selector cleanly.
    }
  }
  if (documentChanged) {
    return { found: false, documentChanged: true };
  }
  if (uniqueMatches.size > 1) {
    return { found: false, conflicting: true, distinctMatches: uniqueMatches.size };
  }
  if (uniqueMatches.size === 1) {
    const [[backendNodeId, info]] = uniqueMatches.entries();
    return { found: true, backendNodeId, selector: info.selector, ...(info.documentVersion !== undefined ? { documentVersion: info.documentVersion } : {}) };
  }
  return { found: false, ...(ambiguousCount ? { ambiguous: true, count: ambiguousCount } : {}) };
}

function originOfUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl ?? ''));
    if (parsed.protocol === 'file:') return 'file://';
    return parsed.origin;
  } catch {
    return '';
  }
}

function hasRedactedPath(route) {
  return parseWorkflowRoute(route)?.segments.includes(':token') ?? false;
}

async function inspectLiveInputSensitivity(lane, tab, backendNodeId, expectedDocVersion) {
  const send =
    typeof lane?.send === 'function'
      ? (m, p) => lane.send(tab, m, p)
      : tab?.browser?.cdp?.send
        ? (m, p) => tab.browser.cdp.send(m, p, tab.sessionId)
        : tab?.cdp?.send
          ? tab.cdp.send.bind(tab.cdp)
          : null;
  if (!send || typeof backendNodeId !== 'number') {
    return { sensitive: true, reason: 'unverified_input' };
  }
  if (tab?.browser?.source === 'extension') {
    try {
      const res = await send('DSH.workflowInspectInput', {
        backendNodeId,
        ...(expectedDocVersion !== undefined ? { expectedDocVersion } : {})
      });
      if (!res || typeof res.sensitive !== 'boolean') return { sensitive: true, reason: 'unverified_input' };
      return {
        sensitive: res.sensitive,
        ...(res.reason ? { reason: res.reason } : {}),
        ...(res.documentVersion !== undefined ? { documentVersion: res.documentVersion } : {})
      };
    } catch {
      return { sensitive: true, reason: 'unverified_input' };
    }
  }
  let objectId = '';
  try {
    const described = await send('DOM.describeNode', { backendNodeId });
    const attrs = described?.node?.attributes;
    if (!described?.node || !Array.isArray(attrs)) {
      return { sensitive: true, reason: 'unverified_input' };
    }
    const attrMap = Object.create(null);
    for (let i = 0; i + 1 < attrs.length; i += 2) {
      const k = String(attrs[i] ?? '').toLowerCase();
      attrMap[k] = String(attrs[i + 1] ?? '').trim();
    }
    if (
      isSensitiveFieldMeta({
        inputType: attrMap.type || '',
        autocomplete: attrMap.autocomplete || '',
        name: attrMap.name || '',
        id: attrMap.id || '',
        ariaLabel: attrMap['aria-label'] || '',
        placeholder: attrMap.placeholder || ''
      })
    ) {
      return { sensitive: true, reason: 'live_sensitive_field' };
    }
    const resolved = await send('DOM.resolveNode', { backendNodeId });
    objectId = resolved?.object?.objectId || '';
    if (!objectId) {
      return { sensitive: true, reason: 'unverified_input' };
    }
    let liveMeta = null;
    try {
      const evalRes = await send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function() {
          if (!this || this.nodeType !== 1) return null;
          const attr = (k) => String(this.getAttribute(k) || '').trim();
          const labelParts = [];
          if (this.labels && this.labels.length) {
            for (const lbl of Array.from(this.labels).slice(0, 4)) {
              const txt = String(lbl.innerText || lbl.textContent || '').trim();
              if (txt) labelParts.push(txt);
            }
          }
          const labelledBy = attr('aria-labelledby');
          if (labelledBy) {
            for (const refId of labelledBy.split(/\\s+/).slice(0, 4)) {
              const refEl = refId ? document.getElementById(refId) : null;
              const txt = refEl ? String(refEl.innerText || refEl.textContent || '').trim() : '';
              if (txt) labelParts.push(txt);
            }
          }
          const closestLabel = this.closest ? this.closest('label') : null;
          if (closestLabel) {
            const txt = String(closestLabel.innerText || closestLabel.textContent || '').trim();
            if (txt) labelParts.push(txt);
          }
          return {
            inputType: String((typeof this.type === 'string' && this.type) || attr('type') || '').trim(),
            autocomplete: attr('autocomplete'),
            name: attr('name'),
            id: attr('id'),
            ariaLabel: [attr('aria-label'), ...labelParts].filter(Boolean).join(' ').slice(0, 240),
            placeholder: attr('placeholder')
          };
        }`,
        returnByValue: true
      });
      if (evalRes?.exceptionDetails) {
        return { sensitive: true, reason: 'unverified_input' };
      }
      liveMeta = evalRes?.result?.value ?? null;
    } finally {
      if (objectId) {
        await send('Runtime.releaseObject', { objectId }).catch(() => {});
      }
    }
    if (!liveMeta || typeof liveMeta !== 'object') {
      return { sensitive: true, reason: 'unverified_input' };
    }
    const meta = {
      inputType: liveMeta.inputType || attrMap.type || '',
      autocomplete: liveMeta.autocomplete || attrMap.autocomplete || '',
      name: liveMeta.name || attrMap.name || '',
      id: liveMeta.id || attrMap.id || '',
      ariaLabel: liveMeta.ariaLabel || attrMap['aria-label'] || '',
      placeholder: liveMeta.placeholder || attrMap.placeholder || ''
    };
    if (isSensitiveFieldMeta(meta)) {
      return { sensitive: true, reason: 'live_sensitive_field' };
    }
    return { sensitive: false };
  } catch {
    return { sensitive: true, reason: 'unverified_input' };
  }
}

function collectNodeText(node, depth = 0) {
  if (!node || depth > 4) return '';
  if (node.nodeType === 3) return String(node.nodeValue ?? '');
  if (!Array.isArray(node.children)) return '';
  return node.children.map((c) => collectNodeText(c, depth + 1)).join(' ');
}

async function inspectLiveClickRisk(lane, tab, backendNodeId, expectedDocVersion) {
  const send =
    typeof lane?.send === 'function'
      ? (m, p) => lane.send(tab, m, p)
      : tab?.browser?.cdp?.send
        ? (m, p) => tab.browser.cdp.send(m, p, tab.sessionId)
        : tab?.cdp?.send
          ? tab.cdp.send.bind(tab.cdp)
          : null;
  if (!send || typeof backendNodeId !== 'number') {
    return { risky: true, reason: 'unverified_click_target' };
  }
  if (tab?.browser?.source === 'extension') {
    try {
      const res = await send('DSH.workflowInspectClick', {
        backendNodeId,
        ...(expectedDocVersion !== undefined ? { expectedDocVersion } : {})
      });
      if (!res || typeof res.risky !== 'boolean') return { risky: true, reason: 'unverified_click_target' };
      return {
        risky: res.risky,
        ...(res.reason ? { reason: res.reason } : {}),
        ...(res.documentVersion !== undefined ? { documentVersion: res.documentVersion } : {})
      };
    } catch {
      return { risky: true, reason: 'unverified_click_target' };
    }
  }

  let info = null;
  let objectId = '';
  try {
    const resolved = await send('DOM.resolveNode', { backendNodeId }).catch(() => null);
    objectId = resolved?.object?.objectId || '';
    if (objectId) {
      const evalRes = await send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function() {
          if (!this || this.nodeType !== 1) return null;
          const tag = String(this.tagName || '').toLowerCase();
          const attrType = String(this.getAttribute('type') || '').toLowerCase().trim();
          const propType = typeof this.type === 'string' ? this.type.toLowerCase().trim() : '';
          const type = propType || attrType;
          const role = String(this.getAttribute('role') || '').toLowerCase().trim();
          const name = String(this.getAttribute('name') || '').trim();
          const id = String(this.getAttribute('id') || '').trim();
          const ariaLabel = String(this.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
          const text = String(this.innerText || this.textContent || '').replace(/\\s+/g, ' ').trim();
          const inForm = Boolean(this.form || (typeof this.closest === 'function' && this.closest('form')));
          return { tag, type, role, name, id, ariaLabel, text, inForm };
        }`,
        returnByValue: true
      });
      if (evalRes?.result?.value && typeof evalRes.result.value === 'object') {
        info = evalRes.result.value;
      }
    }
  } catch {
    return { risky: true, reason: 'unverified_click_target' };
  } finally {
    if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => {});
  }

  if (!info) {
    try {
      const described = await send('DOM.describeNode', { backendNodeId, depth: 2 });
      const node = described?.node;
      if (!node || typeof node.nodeName !== 'string' || !node.nodeName.trim()) {
        return { risky: true, reason: 'unverified_click_target' };
      }
      const attrs = Array.isArray(node.attributes) ? node.attributes : [];
      let type = '';
      let role = '';
      let ariaLabel = '';
      let name = '';
      let id = '';
      for (let i = 0; i + 1 < attrs.length; i += 2) {
        const k = String(attrs[i] ?? '').toLowerCase();
        const v = String(attrs[i + 1] ?? '').trim();
        if (k === 'type') type = v.toLowerCase();
        if (k === 'role') role = v.toLowerCase();
        if (k === 'name') name = v;
        if (k === 'id') id = v;
        if (k === 'aria-label') ariaLabel = v.replace(/\s+/g, ' ').trim();
      }
      const text = String(node.innerText ?? collectNodeText(node)).replace(/\s+/g, ' ').trim();
      info = { tag: node.nodeName.toLowerCase(), type, role, name, id, ariaLabel, text, inForm: false };
    } catch {
      return { risky: true, reason: 'unverified_click_target' };
    }
  }

  if (!info || !info.tag) {
    return { risky: true, reason: 'unverified_click_target' };
  }
  if (info.type === 'submit' || (info.tag === 'button' && !info.type && info.inForm)) {
    return { risky: true, reason: 'submit_button' };
  }
  const combinedText = [info.text, info.ariaLabel, info.name, info.id].filter(Boolean).join(' ');
  if (RISKY_KEYWORDS_RE.test(combinedText)) {
    return { risky: true, reason: 'sensitive_action_label' };
  }
  const isButton =
    info.tag === 'button' ||
    (info.tag === 'input' && (info.type === 'button' || info.type === 'submit' || info.type === 'image')) ||
    info.role === 'button';
  if (isButton && !info.text && !info.ariaLabel) {
    return { risky: true, reason: 'unlabeled_button_click' };
  }
  return { risky: false };
}

export async function executeBrowserWorkflow(
  input,
  data,
  { lane, tab, state, call, allowed, deadline, check, env = process.env, policyApproved = false, approvalGrants, resolvedValues }
) {
  if (!data || data.version !== 2 || data.kind !== 'browser_workflow') {
    invalid('Unsupported browser workflow.');
  }
  if (data.disabled === true) {
    throw Error('WORKFLOW_DISABLED: this saved workflow is disabled in Settings; re-enable it before running.');
  }
  if (input?.values !== undefined || input?.valuesPath !== undefined) {
    invalid('v2 browser workflows do not accept model-supplied inline values or file paths; supply a trusted valuesRef.');
  }
  const browserSource = tab?.browser?.source;
  if (browserSource && browserSource !== 'agent' && browserSource !== 'extension') {
    throw Error('WCU_POLICY_DENIED: browser workflow replay requires the DSH dedicated browser or a connected DSH browser extension.');
  }
  const isPersonalExtension = browserSource === 'extension';
  if (isPersonalExtension && tab.browser?.workflowReplay !== true) {
    throw Error('WORKFLOW_EXTENSION_UPDATE_REQUIRED: update or reload the DSH browser extension to 0.1.2 or later to replay workflows in your personal browser.');
  }
  const expectedDigest = computeWorkflowDigest(data);
  if (data.digest && data.digest !== expectedDigest) {
    invalid('Saved workflow integrity digest mismatch.');
  }
  const stepsSnapshot = Object.freeze(structuredClone(data.steps));
  const riskyIndices = [];
  for (let i = 0; i < stepsSnapshot.length; i++) {
    if (stepsSnapshot[i]?.risky === true) riskyIndices.push(i);
  }
  const hasRisky = Boolean(data.risky === true || data.hasRiskySteps || riskyIndices.length > 0);
  const approvedSteps = approvalGrants?.workflowSteps?.get?.(data.name);
  const digestMatchesGrant =
    typeof data.digest === 'string' &&
    data.digest === expectedDigest &&
    approvalGrants?.workflowDigests?.get?.(data.name) === expectedDigest;
  const initialBrowserKey = String(tab?.browser?.key ?? '').trim();
  const initialConnectionId = String(tab?.browser?.connectionId ?? tab?.browser?.url ?? '').trim();
  const initialTabGeneration = String(tab?.targetId ?? tab?.key ?? '').trim();
  const extSend = isPersonalExtension
    ? (typeof lane?.send === 'function'
        ? (m, p) => lane.send(tab, m, p)
        : tab?.browser?.cdp?.send
          ? (m, p) => tab.browser.cdp.send(m, p, tab.sessionId)
          : tab?.cdp?.send
            ? tab.cdp.send.bind(tab.cdp)
            : null)
    : null;
  let personalAllowedOrigin = '';
  let activeDocVersion;
  let currentTabOrigin = '';
  let lastFocusedBackendNodeId = null;
  let lastFocusedDocVersion = null;
  const readExtensionTabState = async () => {
    if (!isPersonalExtension || !extSend) return null;
    if (typeof lane?.session === 'function' && !tab.sessionId) {
      await lane.session(tab);
    }
    try {
      const res = await extSend('DSH.workflowTabState', {});
      if (res && typeof res === 'object') return res;
    } catch {}
    return null;
  };
  if (isPersonalExtension) {
    const { origins, hasNonHttpOrigin } = collectWorkflowOrigins(data);
    if (hasNonHttpOrigin || origins.length !== 1) {
      throw Error('WCU_POLICY_DENIED: personal browser workflow replay in 0.6.9 supports a single disclosed http(s) origin only.');
    }
    personalAllowedOrigin = origins[0];
    if (!initialBrowserKey || !initialConnectionId || !initialTabGeneration) {
      throw Error('WCU_POLICY_DENIED: personal browser workflow replay requires verified tab identity metadata.');
    }
    const personalGrant = (approvalGrants?.workflowRunEntries ?? []).find(
      (entry) =>
        entry?.personalReplay === true &&
        entry?.browserSource === 'extension' &&
        entry?.name === data.name &&
        entry?.digest === expectedDigest &&
        entry?.allowedOrigin === personalAllowedOrigin &&
        entry?.tabKey === tab.key &&
        entry?.browserKey === initialBrowserKey &&
        entry?.connectionId === initialConnectionId &&
        entry?.tabGeneration === initialTabGeneration &&
        typeof entry?.tabOrigin === 'string' &&
        entry.tabOrigin.length > 0
    );
    const liveRiskOk =
      riskyIndices.length === 0 ||
      (approvedSteps instanceof Set && riskyIndices.every((idx) => approvedSteps.has(idx)));
    if (!personalGrant || !digestMatchesGrant || !liveRiskOk) {
      throw Error('WCU_APPROVAL_REQUIRED: replaying a workflow in your personal browser requires explicit signed approval bound to this browser tab, origin, generation, and workflow digest.');
    }
    if (!extSend) {
      throw Error('WCU_POLICY_DENIED: personal browser workflow replay requires constrained extension dispatch.');
    }
    if (!Number.isInteger(personalGrant.documentVersion) || personalGrant.documentVersion < 0) {
      throw Error('WCU_APPROVAL_REQUIRED: personal browser workflow replay requires a signed documentVersion from approval time.');
    }
    const liveState = await state();
    if (liveState?.closed || liveState?.dialog) {
      return { ok: false, reason: liveState?.closed ? 'targetClosed' : 'TEST_CASE_TARGET_CHANGED', step: 1, completed: 0 };
    }
    const extState = await readExtensionTabState();
    const liveOrigin = extState?.origin || originOfUrl(liveState?.url);
    if (!liveOrigin || liveOrigin !== personalGrant.tabOrigin) {
      return { ok: false, reason: 'WORKFLOW_PAGE_DRIFT', step: 1, completed: 0 };
    }
    if (!Number.isInteger(extState?.documentVersion)) {
      return { ok: false, reason: 'WORKFLOW_PAGE_DRIFT', step: 1, completed: 0 };
    }
    if (extState.documentVersion !== personalGrant.documentVersion) {
      return { ok: false, reason: 'WORKFLOW_PAGE_DRIFT', step: 1, completed: 0 };
    }
    activeDocVersion = extState.documentVersion;
    currentTabOrigin = liveOrigin;
  } else {
    const workflowRunGranted =
      digestMatchesGrant &&
      (approvedSteps instanceof Set
        ? riskyIndices.every((idx) => approvedSteps.has(idx))
        : riskyIndices.length === 0 &&
          (policyApproved === true ||
            approvalGrants?.workflows?.has?.(data.name) === true ||
            approvalGrants?.workflowRuns?.has?.(JSON.stringify({ name: data.name, operation: 'run' })) === true));
    if (hasRisky && !workflowRunGranted) {
      throw Error('WCU_APPROVAL_REQUIRED: executing this workflow requires signed approval matching workflow digest and risky steps.');
    }
  }
  const consumedSteps = new Set();
  const consumeRiskyStep = (stepIndex) => {
    if (!digestMatchesGrant || !(approvedSteps instanceof Set) || !approvedSteps.has(stepIndex) || consumedSteps.has(stepIndex)) {
      throw Error(`WCU_APPROVAL_REQUIRED: step ${stepIndex + 1} is not covered by signed workflow approval.`);
    }
    consumedSteps.add(stepIndex);
  };

  for (const step of stepsSnapshot) {
    for (const tool of requiredV2Tools(step)) {
      if (!allowed(tool)) throw Error('TOOL_DISABLED_IN_SETTINGS: ' + tool);
    }
  }

  let runtimeRawValues = resolvedValues;
  if (runtimeRawValues === undefined && input?.valuesRef !== undefined) {
    runtimeRawValues = await consumeValuesRef(input.valuesRef, {
      workflowName: data.name,
      workflowDigest: expectedDigest,
      env
    });
  }
  const values = bindWorkflowValues(stepsSnapshot, runtimeRawValues ?? {});
  let completed = 0;
  let lastOrigin = data.target?.origin || '';
  let lastRoute = data.target?.route || '';
  let lastRouteQueryOrHashRedacted = data.target?.routeQueryOrHashRedacted === true;

  const checkLiveConnection = (stepIndex) => {
    if (!isPersonalExtension) return null;
    const liveConn = String(tab?.browser?.connectionId ?? tab?.browser?.url ?? '');
    if (tab?.closed || tab?.browser?.cdp?.closed || tab?.browser?.status === 'disconnected' ||
        String(tab?.browser?.key ?? '') !== initialBrowserKey || liveConn !== initialConnectionId) {
      return { ok: false, reason: 'TEST_CASE_TARGET_CHANGED', step: stepIndex + 1, completed };
    }
    return null;
  };

  const checkDrift = async (expectedOrigin, expectedRoute, stepIndex, queryOrHashRedacted = false) => {
    const connErr = checkLiveConnection(stepIndex);
    if (connErr) return connErr;
    if (!expectedOrigin && !expectedRoute && !queryOrHashRedacted) return null;
    if (expectedRoute && hasRedactedPath(expectedRoute)) {
      return {
        ok: false,
        reason: 'WORKFLOW_MANUAL_BARRIER',
        barrier: 'REDACTED_ACTION_ROUTE',
        step: stepIndex + 1,
        completed
      };
    }
    if (queryOrHashRedacted) {
      return {
        ok: false,
        reason: 'WORKFLOW_MANUAL_BARRIER',
        barrier: 'REDACTED_QUERY_OR_HASH_ROUTE',
        step: stepIndex + 1,
        completed
      };
    }
    const now = await state();
    if (now.closed || now.dialog) {
      return {
        ok: false,
        reason: now.closed ? 'targetClosed' : 'TEST_CASE_TARGET_CHANGED',
        step: stepIndex + 1,
        completed
      };
    }
    if (expectedOrigin) {
      const actualOrigin = originOfUrl(now.url);
      if (actualOrigin !== expectedOrigin) {
        return {
          ok: false,
          reason: 'WORKFLOW_PAGE_DRIFT',
          step: stepIndex + 1,
          completed
        };
      }
    }
    if (expectedRoute && !routeMatchesTemplate(now.url, expectedRoute)) {
      return {
        ok: false,
        reason: 'WORKFLOW_PAGE_DRIFT',
        step: stepIndex + 1,
        completed
      };
    }
    return null;
  };

  for (const [index, step] of stepsSnapshot.entries()) {
    check();
    if (Date.now() >= deadline) {
      return { ok: false, reason: 'TEST_CASE_TIMEOUT', step: index + 1, completed };
    }

    const failed = (reason, extra = {}) => ({
      ok: false,
      reason,
      step: index + 1,
      completed,
      ...extra
    });

    if (step.type === 'manual_barrier') {
      return failed('WORKFLOW_MANUAL_BARRIER', {
        barrier: step.reason,
        message: 'Manual verification barrier encountered; complete manually before continuing.'
      });
    }

    if (step.type === 'navigate') {
      if (hasRedactedPath(step.urlTemplate)) {
        return failed('WORKFLOW_MANUAL_BARRIER', {
          barrier: 'REDACTED_NAVIGATION_URL',
          message: 'The recorded address contains a private path segment. Complete this step manually.'
        });
      }
      if (step.queryOrHashRedacted === true) {
        return failed('WORKFLOW_MANUAL_BARRIER', {
          barrier: 'REDACTED_QUERY_OR_HASH_URL',
          message: 'The recorded address relied on query or hash parameters that were omitted for privacy. Complete this step manually.'
        });
      }
      if (isPersonalExtension) {
        const navOrigin = originOfUrl(step.urlTemplate);
        if (!navOrigin || navOrigin !== personalAllowedOrigin || (step.origin && step.origin !== personalAllowedOrigin)) {
          throw Error('WCU_POLICY_DENIED: navigation target is outside the approved personal browser workflow origin.');
        }
        assertBrowserUrl(step.urlTemplate, { env, approved: false, grants: approvalGrants });
        if (!Number.isInteger(activeDocVersion) || !currentTabOrigin) return failed('WORKFLOW_PAGE_DRIFT');
        const navDispatch = await extSend('DSH.workflowNavigate', {
          expectedDocVersion: activeDocVersion,
          expectedCurrentOrigin: currentTabOrigin,
          expectedTargetOrigin: personalAllowedOrigin,
          url: step.urlTemplate
        });
        if (!navDispatch?.ok) {
          if (navDispatch?.reason === 'navigation_failed') return failed('BROWSER_NAVIGATION_FAILED');
          return failed('WORKFLOW_PAGE_DRIFT');
        }
        // Allow top-level navigation to land on the expected route/new document generation.
        const settleUntil = Math.min(deadline, Date.now() + 5000);
        let extAfter = null;
        while (Date.now() <= settleUntil) {
          check();
          const now = await state();
          if (now?.closed || now?.dialog) return failed(now?.closed ? 'targetClosed' : 'TEST_CASE_TARGET_CHANGED');
          extAfter = await readExtensionTabState();
          const landedRoute = routeMatchesTemplate(extAfter?.url || now?.url || '', step.urlTemplate);
          const docAdvanced = Number.isInteger(extAfter?.documentVersion) && extAfter.documentVersion !== activeDocVersion;
          if (extAfter && extAfter.origin === personalAllowedOrigin && Number.isInteger(extAfter.documentVersion) && (landedRoute || docAdvanced)) {
            if (landedRoute) break;
          }
          if (Date.now() >= settleUntil) break;
          await delay(50);
        }
        const postNavDrift = await checkDrift(step.origin, step.urlTemplate, index);
        if (postNavDrift) return postNavDrift;
        if (!extAfter || extAfter.origin !== personalAllowedOrigin || !Number.isInteger(extAfter.documentVersion)) {
          return failed('WORKFLOW_PAGE_DRIFT');
        }
        activeDocVersion = extAfter.documentVersion;
        currentTabOrigin = extAfter.origin;
        lastFocusedBackendNodeId = null;
        lastFocusedDocVersion = null;
        if (tab && typeof tab === 'object') {
          tab.documentVersion = extAfter.documentVersion;
          lane?.syncUserTabs?.();
        }
      } else {
        assertBrowserUrl(step.urlTemplate, { env, approved: false, grants: approvalGrants });
        const res = await call('set_value', {
          elementId: `${tab.key}:address`,
          value: step.urlTemplate
        });
        if (res?.dialog || res?.tabClosed) return failed('TEST_CASE_TARGET_CHANGED');
        const postNavDrift = await checkDrift(step.origin, step.urlTemplate, index);
        if (postNavDrift) return postNavDrift;
      }
      lastOrigin = step.origin;
      lastRoute = step.urlTemplate;
      lastRouteQueryOrHashRedacted = false;
      completed++;
      continue;
    }

    if (step.type === 'wait_for') {
      const expectedOrigin = step.origin || lastOrigin || data.target?.origin || '';
      const navigationOrigin = step.urlPrefix ? originOfUrl(step.urlPrefix) : '';
      if (isPersonalExtension && step.urlPrefix && navigationOrigin !== personalAllowedOrigin) {
        throw Error('WCU_POLICY_DENIED: wait_for target is outside the approved personal browser workflow origin.');
      }
      if (!step.urlPrefix) {
        const drift = await checkDrift(expectedOrigin, '', index);
        if (drift) return drift;
      }
      const waitBudget = Math.max(100, Math.min(step.timeoutMs ?? 5000, deadline - Date.now()));
      const waitUntil = Date.now() + waitBudget;
      let matched = false;
      while (Date.now() <= waitUntil) {
        check();
        if (step.urlPrefix) {
          const now = await state();
          if (now.closed || now.dialog) return failed(now.closed ? 'targetClosed' : 'TEST_CASE_TARGET_CHANGED');
          if (routeMatchesPrefix(now.url, step.urlPrefix)) {
            matched = true;
            try {
              const sanitizedNow = sanitizeUrlForWorkflow(now.url);
              lastOrigin = sanitizedNow.origin;
              lastRoute = sanitizedNow.urlTemplate;
              lastRouteQueryOrHashRedacted = Boolean(step.queryOrHashRedacted || sanitizedNow.queryOrHashRedacted);
            } catch {}
            break;
          }
          const currentOrigin = originOfUrl(now.url);
          if (expectedOrigin && currentOrigin !== expectedOrigin && currentOrigin !== navigationOrigin) {
            return failed('WORKFLOW_PAGE_DRIFT');
          }
        } else if (step.selector) {
          const target = await resolveWorkflowTarget(lane, tab, step);
          if (isPersonalExtension && target.documentChanged) {
            return failed('WORKFLOW_PAGE_DRIFT');
          }
          if (target.found) {
            if (isPersonalExtension && (!Number.isInteger(target.documentVersion) || target.documentVersion !== activeDocVersion)) {
              return failed('WORKFLOW_PAGE_DRIFT');
            }
            matched = true;
            break;
          }
        }
        if (Date.now() >= waitUntil) break;
        await delay(150);
      }
      if (!matched) return failed('WORKFLOW_WAIT_TIMEOUT');
      if (isPersonalExtension) {
        const extAfter = await readExtensionTabState();
        if (!extAfter || extAfter.origin !== personalAllowedOrigin || !Number.isInteger(extAfter.documentVersion)) {
          return failed('WORKFLOW_PAGE_DRIFT');
        }
        if (step.urlPrefix) {
          activeDocVersion = extAfter.documentVersion;
          currentTabOrigin = extAfter.origin;
          lastFocusedBackendNodeId = null;
          lastFocusedDocVersion = null;
        } else if (extAfter.documentVersion !== activeDocVersion) {
          // Plain selector waits do not record an expected document transition;
          // reject any unexpected same-URL reload/replacement.
          return failed('WORKFLOW_PAGE_DRIFT');
        }
      }
      completed++;
      continue;
    }

    const expectedOrigin = step.origin || lastOrigin || data.target?.origin || '';
    if (isPersonalExtension && expectedOrigin !== personalAllowedOrigin) {
      throw Error('WCU_POLICY_DENIED: step target origin is outside the approved personal browser workflow origin.');
    }
    const expectedRoute = step.expectedRoute || lastRoute || data.target?.route || '';
    const expectedQueryOrHashRedacted = step.queryOrHashRedacted === true || (!step.expectedRoute && lastRouteQueryOrHashRedacted);
    const drift = await checkDrift(expectedOrigin, expectedRoute, index, expectedQueryOrHashRedacted);
    if (drift) return drift;

    if (step.type === 'keypress') {
      if (step.risky) consumeRiskyStep(index);
      if (isPersonalExtension) {
        if (!Number.isInteger(activeDocVersion)) return failed('WORKFLOW_PAGE_DRIFT');
        let expectedBackendNodeId = null;
        if (step.selector) {
          const target = await resolveWorkflowTarget(lane, tab, step);
          if (!target.found) {
            if (target.documentChanged) return failed('WORKFLOW_PAGE_DRIFT');
            return failed('WORKFLOW_TARGET_NOT_FOUND', {
              ...(target.ambiguous ? { ambiguous: target.count } : {}),
              ...(target.conflicting ? { conflicting: true, distinctMatches: target.distinctMatches } : {})
            });
          }
          if (!Number.isInteger(target.documentVersion) || target.documentVersion !== activeDocVersion) {
            return failed('WORKFLOW_PAGE_DRIFT');
          }
          expectedBackendNodeId = target.backendNodeId;
        } else if (Number.isInteger(lastFocusedBackendNodeId) && lastFocusedDocVersion === activeDocVersion) {
          expectedBackendNodeId = lastFocusedBackendNodeId;
        } else {
          return failed('WORKFLOW_MANUAL_BARRIER', {
            barrier: 'UNVERIFIED_KEYPRESS_TARGET',
            detail: 'missing_expected_focus_target',
            message: 'Enter keypress target could not be verified on this page; complete manually.'
          });
        }
        const dispatch = await extSend('DSH.workflowKeypress', {
          expectedDocVersion: activeDocVersion,
          expectedOrigin: personalAllowedOrigin,
          key: step.key,
          expectedBackendNodeId,
          allowRisky: step.risky === true
        });
        if (!dispatch?.ok) {
          if (dispatch?.reason === 'document_changed' || dispatch?.reason === 'origin_mismatch') {
            return failed('WORKFLOW_PAGE_DRIFT');
          }
          if (dispatch?.reason === 'target_missing') return failed('WORKFLOW_TARGET_NOT_FOUND');
          return failed('WORKFLOW_MANUAL_BARRIER', {
            barrier: 'UNVERIFIED_KEYPRESS_TARGET',
            detail: typeof dispatch?.reason === 'string' ? dispatch.reason : 'unverified_focus',
            message: 'Focused control did not match the expected step target; complete manually.'
          });
        }
      } else {
        const res = await call('keypress', { browserTab: tab.key, keys: [step.key] });
        if (res?.dialog || res?.tabClosed) return failed('TEST_CASE_TARGET_CHANGED');
      }
      completed++;
      continue;
    }

    // click or set_value
    const connErr = checkLiveConnection(index);
    if (connErr) return connErr;
    const resolved = await resolveWorkflowTarget(lane, tab, step);
    if (!resolved.found) {
      if (resolved.documentChanged) return failed('WORKFLOW_PAGE_DRIFT');
      return failed('WORKFLOW_TARGET_NOT_FOUND', {
        ...(resolved.ambiguous ? { ambiguous: resolved.count } : {}),
        ...(resolved.conflicting ? { conflicting: true, distinctMatches: resolved.distinctMatches } : {})
      });
    }
    if (isPersonalExtension) {
      if (!Number.isInteger(resolved.documentVersion) || !Number.isInteger(activeDocVersion) || resolved.documentVersion !== activeDocVersion) {
        return failed('WORKFLOW_PAGE_DRIFT');
      }
    }
    let nodeRef = resolved.backendNodeId;
    if (typeof nodeRef === 'number' && typeof lane.frames?.node === 'function') {
      if (!tab.frames?.get(tab.mainFrameId) && typeof lane.frames?.refresh === 'function') {
        await lane.frames.refresh(tab).catch(() => {});
      }
      const frame = tab.frames?.get(tab.mainFrameId);
      if (frame) nodeRef = lane.frames.node(frame, nodeRef);
    }
    const elementId = typeof lane.idFor === 'function' ? lane.idFor(tab, nodeRef) : `${tab.key}:${resolved.backendNodeId}`;

    if (step.type === 'click') {
      if (step.risky) {
        consumeRiskyStep(index);
      } else {
        // Always inspect live DOM on any non-risky click (never skip by aria-label/name/textHint).
        // Stop cleanly with WORKFLOW_MANUAL_BARRIER instead of an un-approvable approval loop.
        const liveClick = await inspectLiveClickRisk(lane, tab, resolved.backendNodeId, resolved.documentVersion);
        if (liveClick.reason === 'document_changed') return failed('WORKFLOW_PAGE_DRIFT');
        if (liveClick.risky) {
          return failed('WORKFLOW_MANUAL_BARRIER', {
            barrier: 'UNAPPROVED_RISKY_CLICK',
            ...(liveClick.reason ? { detail: liveClick.reason } : {}),
            message: 'Click target requires user confirmation or manual action.'
          });
        }
      }
      const latestDrift = await checkDrift(expectedOrigin, expectedRoute, index, expectedQueryOrHashRedacted);
      if (latestDrift) return latestDrift;
      if (isPersonalExtension) {
        const dispatch = await extSend('DSH.workflowClick', {
          backendNodeId: resolved.backendNodeId,
          expectedDocVersion: resolved.documentVersion,
          expectedOrigin: personalAllowedOrigin,
          clickCount: step.clickCount === 2 ? 2 : 1,
          allowRisky: step.risky === true
        });
        if (!dispatch?.ok) {
          if (dispatch?.reason === 'unapproved_risky_click') {
            return failed('WORKFLOW_MANUAL_BARRIER', {
              barrier: 'UNAPPROVED_RISKY_CLICK',
              detail: dispatch.reason,
              message: 'Click target requires user confirmation or manual action.'
            });
          }
          if (['target_covered', 'target_not_visible', 'target_disabled', 'frame_mismatch', 'hit_test_failed'].includes(dispatch?.reason)) {
            return failed('WORKFLOW_MANUAL_BARRIER', {
              barrier: 'CLICK_TARGET_OCCLUDED',
              detail: dispatch.reason,
              message: 'Click target is obscured, outside the viewport, disabled, or in a different frame; complete manually.'
            });
          }
          if (dispatch?.reason === 'target_missing') return failed('WORKFLOW_TARGET_NOT_FOUND');
          return failed('WORKFLOW_PAGE_DRIFT');
        }
        if (dispatch.documentVersion === activeDocVersion) {
          lastFocusedBackendNodeId = resolved.backendNodeId;
          lastFocusedDocVersion = activeDocVersion;
        } else {
          lastFocusedBackendNodeId = null;
          lastFocusedDocVersion = null;
        }
      } else {
        const res = await call(step.clickCount === 2 ? 'double_click' : 'click', { elementId });
        if (res?.dialog || res?.tabClosed) return failed('TEST_CASE_TARGET_CHANGED');
      }
      completed++;
      continue;
    }

    if (step.type === 'set_value') {
      const liveCheck = step.sensitive
        ? { sensitive: true, reason: 'recorded_sensitive' }
        : await inspectLiveInputSensitivity(lane, tab, resolved.backendNodeId, resolved.documentVersion);
      if (liveCheck.reason === 'document_changed') return failed('WORKFLOW_PAGE_DRIFT');
      if (liveCheck?.sensitive) {
        return failed('WORKFLOW_MANUAL_BARRIER', {
          barrier: 'SENSITIVE_INPUT',
          ...(liveCheck.reason ? { detail: liveCheck.reason } : {}),
          inputKey: step.inputKey,
          message: 'Sensitive or unverified input requires manual entry during replay.'
        });
      }
      if (!Object.hasOwn(values, step.inputKey) || typeof values[step.inputKey] !== 'string') {
        return failed('WORKFLOW_VALUE_MISSING', {
          inputKey: step.inputKey,
          message: `Missing runtime value for "${step.inputKey}".`
        });
      }
      // Never leak runtime values or verifyValue into logs or responses.
      const latestDrift = await checkDrift(expectedOrigin, expectedRoute, index, expectedQueryOrHashRedacted);
      if (latestDrift) return latestDrift;
      if (isPersonalExtension) {
        const dispatch = await extSend('DSH.workflowSetValue', {
          backendNodeId: resolved.backendNodeId,
          expectedDocVersion: resolved.documentVersion,
          expectedOrigin: personalAllowedOrigin,
          value: values[step.inputKey]
        });
        if (!dispatch?.ok) {
          if (dispatch?.reason === 'sensitive_input') {
            return failed('WORKFLOW_MANUAL_BARRIER', {
              barrier: 'SENSITIVE_INPUT',
              detail: 'live_sensitive_field',
              inputKey: step.inputKey,
              message: 'Sensitive or unverified input requires manual entry during replay.'
            });
          }
          if (['unsupported_control', 'control_readonly', 'control_disabled', 'option_not_found', 'option_disabled'].includes(dispatch?.reason)) {
            return failed('WORKFLOW_MANUAL_BARRIER', {
              barrier: 'UNSUPPORTED_OR_LOCKED_CONTROL',
              detail: dispatch.reason,
              inputKey: step.inputKey,
              message: 'Control is read-only, disabled, or unsupported for automated replay; complete manually.'
            });
          }
          if (dispatch?.reason === 'target_missing') return failed('WORKFLOW_TARGET_NOT_FOUND');
          if (['set_value_exception', 'set_value_failed', 'value_rejected', 'setter_unavailable'].includes(dispatch?.reason)) {
            return failed('WORKFLOW_SET_VALUE_FAILED', { detail: dispatch.reason });
          }
          return failed('WORKFLOW_PAGE_DRIFT');
        }
        lastFocusedBackendNodeId = resolved.backendNodeId;
        lastFocusedDocVersion = activeDocVersion;
      } else {
        let res;
        try {
          res = await call('set_value', { elementId, value: values[step.inputKey] });
        } catch (err) {
          const code = /^[A-Z][A-Z0-9_]+/.exec(String(err?.message ?? ''))?.[0] || 'TEST_CASE_STEP_FAILED';
          if (code === 'WCU_APPROVAL_REQUIRED' || code === 'WCU_POLICY_DENIED' || code === 'COMPUTER_USE_CANCELLED') {
            throw new Error(`${code}: browser workflow execution aborted.`);
          }
          return failed(code);
        }
        if (res && Object.hasOwn(res, 'verifyValue')) delete res.verifyValue;
        if (res?.dialog || res?.tabClosed) return failed('TEST_CASE_TARGET_CHANGED');
      }
      completed++;
      continue;
    }
  }

  return {
    ok: true,
    name: data.name,
    version: 2,
    completed,
    stepCount: stepsSnapshot.length,
    verification: 'observed'
  };
}

// Only the caller owns the target, permissions and cancellation. The template
// contains selectors and assertions, never runtime inputs, absolute click coordinates or stale element handles.
export async function executeCase(input, { first, state, call, check, allowed, deadline }) {
  const saving = input.operation === 'save',
    target = identity(first);
  const appMeta = saving
    ? (first.url !== undefined ? appForUrl(first.url) : appForImage(first.application))
    : null;
  const aliases = saving && Array.isArray(input.aliases) ? normalizeWorkflowAliases(input.aliases) : [];
  const data = saving
    ? {
        version: 1,
        name: input.name,
        ...(input.description ? { description: cleanTextHint(input.description, 500) } : {}),
        target,
        ...(appMeta ? { appKey: appMeta.key, appLabel: appMeta.label } : {}),
        ...(aliases.length ? { aliases } : {}),
        updatedAt: new Date().toISOString(),
        steps: input.steps
      }
    : await getCase(input.name);
  if (data.version !== 1) invalid('Use browser workflow execution for version 2 workflows.');
  if (!saving && data.disabled === true) {
    throw Error('WORKFLOW_DISABLED: this saved workflow is disabled in Settings; re-enable it before running.');
  }
  if (target.kind !== data.target.kind || target.key !== data.target.key)
    return { ok: false, reason: 'targetChanged' };
  const values = saving ? {} : bindings(data.steps, input.values);
  const planned = saving ? [data.steps.at(-1)] : data.steps;
  for (const step of data.steps) {
    if (target.kind === 'browser' && step.region)
      invalid('Window OCR regions require a native Windows window.');
    if (target.kind === 'browser' && step.automationId) invalid('automationId is for Windows controls.');
    for (const tool of requiredTools(step)) {
      if (!allowed(tool)) throw Error('TOOL_DISABLED_IN_SETTINGS: ' + tool);
    }
  }
  async function guard() {
    check();
    if (Date.now() >= deadline) throw Error('TEST_CASE_TIMEOUT');
    const now = await state();
    check();
    if (
      now.closed ||
      now.dialog ||
      now.title !== first.title ||
      now.document !== first.document ||
      now.load !== first.load ||
      now.url !== first.url ||
      now.windows.some((id) => !first.windows.includes(id))
    )
      throw Error('TEST_CASE_TARGET_CHANGED');
  }
  const observations = { find: 0, ocr: 0, wait_for: 0 };
  async function read(tool, args) {
    observations[tool]++;
    return call(tool, args);
  }
  async function readRegion(step) {
    const result = await read('ocr', { region: step.region, query: step.name, includeScreenshot: false });
    if (result.occludedPossible || result.source !== 'window') throw Error('unreliableCapture');
    const hits = result.matched ?? [];
    if (hits.length > 1) throw Error('ambiguous');
    const literal = (value) =>
      String(value ?? '')
        .normalize('NFC')
        .replace(/\s+/gu, ' ')
        .trim()
        .toLowerCase();
    const hit = hits[0];
    return {
      hit: hit && literal(hit.line) === literal(step.name) ? hit : null,
      observation: result.windowObservation
    };
  }
  const controlQuery = (step) => ({
    controlType: step.controlType,
    query: step.automationId ?? step.name,
    maxResults: 200,
    ...(target.kind === 'window' ? { ocrFallback: false } : {})
  });
  // An expected result has to come from the action just before it. Already
  // showing before that action (a success message left by an earlier run, for
  // example), it would pass even when the action did nothing.
  async function alreadyShown(expectation) {
    if (expectation.region) return Boolean((await readRegion(expectation)).hit);
    if (expectation.action === 'expectText') {
      const seen = await read('wait_for', {
        condition: 'text',
        query: expectation.name,
        appear: true,
        timeoutMs: 100
      });
      return seen?.verification === 'observed' || seen?.found === true;
    }
    const found = await read('find', controlQuery(expectation));
    const candidates = found.results ?? [];
    if (found.truncated || candidates.length >= 200) throw Error('incompleteSearch');
    return candidates.some(sameControl(expectation));
  }
  let completed = 0;
  for (const step of planned) {
    const index = saving ? data.steps.length : completed + 1;
    const next = saving ? undefined : data.steps[completed + 1];
    // Only the action right before an expectation must produce it; saving
    // checks the final expectation alone and runs no action.
    const produces = !isExpectation(step) && next !== undefined && isExpectation(next);
    const failed = (reason, actual) => ({
      ok: false,
      reason,
      step: index,
      completed,
      observations,
      expected: step.name,
      ...(actual === undefined ? {} : { actual })
    });
    const stale = () => ({
      ...failed('checkpointAlreadyPresent'),
      step: index + 1,
      expected: next.name,
      hint: STALE_HINT
    });
    try {
      await guard();
      if (step.region) {
        const until = Math.min(deadline, Date.now() + 3000);
        let hit, observation;
        if (produces) {
          // PostMessage confirms queueing only, so the result must be new.
          if (await alreadyShown(next)) return stale();
          await guard();
        }
        for (;;) {
          ({ hit, observation } = await readRegion(step));
          if (hit) break;
          if (Date.now() >= until) return failed('expectationNotMet');
          await delay(150);
          await guard();
        }
        if (step.action === 'clickText') {
          if (!observation?.token || !Number.isFinite(hit.word?.x) || !Number.isFinite(hit.word?.y))
            return failed('unreliableCapture');
          await guard();
          const acted = await call('click', {
            x: hit.word.x,
            y: hit.word.y,
            dispatch: 'background',
            observationToken: observation.token
          });
          checkActionResult(acted, true);
        }
      } else if (step.action === 'expectText') {
        const observed = await read('wait_for', {
          condition: 'text',
          query: step.name,
          appear: true,
          timeoutMs: Math.max(100, Math.min(3000, deadline - Date.now()))
        });
        if (observed?.verification !== 'observed')
          return failed('expectationNotMet', observed?.verification);
      } else {
        const until = Math.min(deadline, Date.now() + 3000);
        let hit;
        for (;;) {
          const found = await read('find', controlQuery(step));
          const candidates = found.results ?? [];
          if (found.truncated || candidates.length >= 200) return failed('incompleteSearch');
          const matches = candidates.filter(sameControl(step));
          if (matches.length > 1) return failed('ambiguous', matches.length);
          if (matches.length === 1) {
            hit = matches[0];
            break;
          }
          if (Date.now() >= until)
            return failed(
              step.action === 'expect' ? 'expectationNotMet' : 'controlMissing',
              candidates
                .filter((c) => step.automationId && c.automationId === step.automationId)
                .slice(0, 3)
                .map((c) => c.name)
            );
          await delay(120);
          await guard();
        }
        if (step.action !== 'expect') {
          if (produces && (await alreadyShown(next))) return stale();
          await guard();
          const opts = target.kind === 'window' ? nativeOptions[step.action] : {};
          const acted = await call(step.action, {
            elementId: hit.id,
            ...opts,
            ...(step.action === 'set_value' ? { value: values[step.parameter] } : {})
          });
          checkActionResult(acted);
        }
      }
      await guard();
    } catch (error) {
      return failed(String(error.message).split(':')[0].slice(0, 100));
    }
    completed++;
  }
  if (saving)
    return {
      ok: true,
      saved: data.name,
      file: await saveCase(data, input.replace),
      verified: 'finalExpectation',
      actionsReplayed: 0,
      observations
    };
  return { ok: true, name: data.name, completed, observations, verification: 'observed' };
}
