import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, link, unlink, rename, lstat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const label = { type: 'string', minLength: 1, maxLength: 200 };
const actions = ['click', 'invoke', 'set_value', 'expect', 'expectText', 'clickText'];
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
export const testCaseSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['operation'],
  properties: {
    operation: { type: 'string', enum: ['list', 'show', 'save', 'run'] },
    name: label,
    steps: caseStepSchema,
    values: { type: 'object', additionalProperties: true },
    replace: { type: 'boolean' }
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
const folder = () =>
  process.env.WCU_TEST_CASE_DIR ||
  path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'),
    'dsh-computer-use-win',
    'test-cases'
  );
function fileFor(name) {
  const readable = Array.from(name.replace(/[^\p{L}\p{N}_-]+/gu, '-'))
    .slice(0, 36)
    .join('');
  return path.join(folder(), 'case-' + readable + '-' + digest(name) + '.md');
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
export function validateCaseRequest(input) {
  const { operation, name, steps, values, replace } = input;
  if (operation !== 'list' && !clean(name)) invalid('Give the case a name.');
  if (
    (operation === 'list' && name !== undefined) ||
    (operation !== 'save' && (steps !== undefined || replace !== undefined)) ||
    (operation !== 'run' && values !== undefined)
  )
    invalid('Unexpected options for ' + operation + '.');
  if (operation === 'save') validateSteps(steps);
}
function validateDefinition(data) {
  if (
    !data ||
    Object.keys(data).some((k) => !['version', 'name', 'target', 'steps'].includes(k)) ||
    data.version !== 1 ||
    !clean(data.name) ||
    !data.target ||
    Object.keys(data.target).some((k) => !['kind', 'key'].includes(k)) ||
    !['browser', 'window'].includes(data.target.kind) ||
    !/^[a-f0-9]{64}$/.test(data.target.key)
  )
    invalid('Unsupported saved case.');
  validateSteps(data.steps);
  return data;
}
async function readCase(file) {
  const info = await lstat(file);
  if (!info.isFile() || info.size > 65536) invalid('Invalid local case file.');
  const handle = await open(file, 'r');
  try {
    const bytes = Buffer.alloc(65537);
    const size = (await handle.read(bytes, 0, bytes.length, 0)).bytesRead;
    if (size !== info.size || size > 65536) invalid('File changed while reading.');
    const text = bytes.subarray(0, size).toString('utf8').replace(/\r\n/g, '\n');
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
  } finally {
    await handle.close();
  }
}
export async function getCase(name) {
  const file = fileFor(name);
  try {
    const data = await readCase(file);
    if (data.name !== name) invalid('Stored name changed. Save under a new name.');
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') throw Error('TEST_CASE_NOT_FOUND: ' + name);
    throw error;
  }
}
export async function listCases() {
  let files;
  try {
    files = await readdir(folder(), { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return { cases: [], skipped: 0 };
    throw error;
  }
  const cases = [];
  let skipped = 0;
  for (const file of files) {
    if (!file.isFile() || !/^case-.*-[a-f0-9]{64}\.md$/u.test(file.name)) continue;
    try {
      const data = await readCase(path.join(folder(), file.name));
      if (path.basename(fileFor(data.name)) !== file.name) throw Error('renamed');
      cases.push(data.name);
    } catch {
      skipped++;
    }
  }
  return { cases: cases.sort(), skipped };
}
async function saveCase(data, replace) {
  await mkdir(folder(), { recursive: true });
  const file = fileFor(data.name),
    tmp = path.join(folder(), '.pending-' + randomUUID());
  // Indented Markdown displays user-supplied names literally, even if they contain links or HTML.
  const lines = data.steps.map((step, index) => {
    const target = [step.controlType, step.name].filter(Boolean).join(' · ');
    const parameter = step.parameter ? '  ($' + step.parameter + ')' : '';
    const region = step.region ? '  [' + step.region.join(', ') + ']' : '';
    return '    ' + (index + 1) + '. ' + step.action + '  ' + target + parameter + region;
  });
  const content = [
    '# Saved workflow',
    '',
    '    ' + data.name,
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
  if (Buffer.byteLength(content) > 65536) invalid('The case exceeds 64 KiB. Shorten it before saving.');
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

function requiredTools(step) {
  if (step.action === 'clickText') return ['ocr', 'click'];
  if (step.region) return ['ocr'];
  if (step.action === 'expectText') return ['wait_for'];
  return step.action === 'expect' ? ['find'] : ['find', step.action];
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

// Only the caller owns the target, permissions and cancellation. The template
// contains selectors and assertions, never runtime inputs, absolute click coordinates or stale element handles.
export async function executeCase(input, { first, state, call, check, allowed, deadline }) {
  const saving = input.operation === 'save',
    target = identity(first);
  const data = saving
    ? { version: 1, name: input.name, target, steps: input.steps }
    : await getCase(input.name);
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
