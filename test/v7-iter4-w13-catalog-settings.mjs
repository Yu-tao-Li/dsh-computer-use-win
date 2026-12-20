// Iteration 4 W13 Catalog, Startup Schemas & Settings Instructions Slimming Suite.
// Verifies strictly headless with zero host GUI windows:
//   1. Exact 26 persistent / 12 lite / 1 lazy / 23 browser-only tool invariants (unit + live MCP stdio);
//   2. I4-R4 #4 zero-IO startup schema constants in mcp/catalog.mjs deep-equal to test-cases.mjs & experience.mjs;
//   3. I4-R3 + I4-R6 M6 schema additions on existing 26 tools (0 new tools):
//      - TOOLS_SCHEMA_PROPS register_artifact & rename_artifact + filePath/artifactId/newName/label;
//      - PRECONDITION_PROP (AgentSpec ICSE 2026) with onViolation enum & additionalProperties:false;
//      - DRAG_SEMANTIC_PROPS & SET_VALUE_FORMAT_PROP (plain|html|tsv);
//   4. I4-R1 + I4-R4 #1/#5 + Codex R13 buildServerInstructions() slimming (<= 2450 chars),
//      delta-first observeAfter/finalObservation, bridge_wait_dialog surface, arg guardrails,
//      and 100% compatibility with tool-context.mjs, component-decoupling.mjs, browser-visible.mjs,
//      browser-attach-user.mjs, browser-signin-allowlist.mjs, browser-signin-sso.mjs & iter3-w13.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TOOL_CATALOG,
  TOOL_NAMES,
  LITE_TOOL_NAMES,
  DESKTOP_ONLY_TOOLS,
  BROWSER_CAPABLE_TOOLS,
  DESKTOP_EXTRA_PROPS,
  DESKTOP_ONLY_TOOLS_OPERATIONS,
  TOOLS_OPERATIONS,
  TOOLS_OPERATION_PROP,
  TOOLS_ARTIFACT_PROPS,
  TOOLS_SCHEMA_PROPS,
  PRECONDITION_ON_VIOLATION_MODES,
  PRECONDITION_PROP,
  DRAG_SEMANTIC_PROPS,
  DRAG_FILES_PROP,
  SET_VALUE_FORMAT_VALUES,
  SET_VALUE_FORMAT_PROP,
  OBSERVE_AFTER_MODES,
  BATCH_FINAL_OBSERVATION_MODES,
  WINDOW_REGION_SCHEMA,
  TEST_CASE_SCHEMA,
  EXPERIENCE_SCHEMA,
  WAVE6B_TOOL_SCHEMA_PROPS,
  isToolAvailableForComponents,
  pruneToolSchemaForComponents,
} from '../mcp/catalog.mjs';
import {
  buildServerInstructions,
  browserRoutingInstructions,
  enabledToolsForSettings,
} from '../mcp/settings.mjs';
import { windowRegionSchema, testCaseSchema } from '../mcp/test-cases.mjs';
import { experienceSchema } from '../mcp/experience.mjs';
import { McpTestClient } from './mcp-test-client.mjs';

process.env.NODE_ENV = 'test';
process.env.WCU_BROWSER_HEADLESS = '1';
process.env.WCU_TEST_NO_TAKEOVER = '1';
process.env.WCU_INDICATOR = '0';
process.env.WCU_BIDI_OFFLINE = '1';

const SERVER_PATH = fileURLToPath(new URL('../mcp/server.mjs', import.meta.url));
const CATALOG_PATH = fileURLToPath(new URL('../mcp/catalog.mjs', import.meta.url));
const PFX = 'windows_computer_use_';

// Mirror of server.mjs validateArguments rules for self-contained schema validation tests.
function validateSchema(schema, value, location = 'arguments') {
  const fail = msg => { throw new Error(`INVALID_ARGUMENTS: ${location} ${msg}`); };
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('must be an object');
    const props = schema.properties ?? {};
    if (schema.additionalProperties !== true) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(props, key)) fail(`has unknown property '${key}'`);
      }
    }
    for (const key of schema.required || []) {
      if (!Object.hasOwn(value, key)) fail(`requires '${key}'`);
    }
    const out = {};
    for (const [key, child] of Object.entries(props)) {
      if (Object.hasOwn(value, key)) out[key] = validateSchema(child, value[key], `${location}.${key}`);
      else if (Object.hasOwn(child, 'default')) out[key] = child.default;
    }
    if (schema.additionalProperties === true) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(props, key)) out[key] = structuredClone(value[key]);
      }
    }
    return out;
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) fail('must be an array');
    if (value.length < (schema.minItems || 0)) fail(`needs at least ${schema.minItems} items`);
    if (value.length > (schema.maxItems ?? 10000)) fail('has too many items');
    return value.map((item, idx) => validateSchema(schema.items, item, `${location}[${idx}]`));
  }
  if (schema.type === 'integer' ? !Number.isSafeInteger(value) : typeof value !== schema.type) {
    fail(`must be ${schema.type}`);
  }
  if (schema.enum && !schema.enum.includes(value)) fail(`must be one of ${schema.enum.join(', ')}`);
  if (schema.minLength !== undefined && value.length < schema.minLength) fail(`minLength ${schema.minLength}`);
  if (schema.maxLength !== undefined && value.length > schema.maxLength) fail(`maxLength ${schema.maxLength}`);
  if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) fail(`pattern ${schema.pattern}`);
  if (schema.minimum !== undefined && value < schema.minimum) fail(`minimum ${schema.minimum}`);
  if (schema.maximum !== undefined && value > schema.maximum) fail(`maximum ${schema.maximum}`);
  return value;
}

const results = {};

// ============================================================================
// 1. Exact 26 / 12 / 1 / 23 Tool Count Invariants + Zero-IO catalog.mjs Check
// ============================================================================
{
  assert.equal(TOOL_CATALOG.length, 26, 'TOOL_CATALOG must stay strictly 26');
  assert.equal(TOOL_NAMES.length, 26, 'TOOL_NAMES must stay strictly 26');
  assert.equal(new Set(TOOL_NAMES).size, 26, 'TOOL_NAMES must be unique');
  assert.equal(LITE_TOOL_NAMES.length, 12, 'LITE_TOOL_NAMES must stay strictly 12');
  assert.equal(DESKTOP_ONLY_TOOLS.size, 3, 'DESKTOP_ONLY_TOOLS must stay strictly 3');
  assert.equal(BROWSER_CAPABLE_TOOLS.size, 22, 'BROWSER_CAPABLE_TOOLS must stay strictly 22');
  const browserOnly = TOOL_NAMES.filter(n => isToolAvailableForComponents(n, { computerUseEnabled: false, browserEnabled: true }));
  assert.equal(browserOnly.length, 23, 'Browser-only mode must expose strictly 23 tools');

  const catalogSource = await readFile(CATALOG_PATH, 'utf8');
  assert.doesNotMatch(catalogSource, /^\s*import\s+/m, 'mcp/catalog.mjs must remain dependency-free & zero-IO');
  results.invariantsUnit = { persistent: 26, lite: 12, lazy: 1, browserOnly: 23, catalogZeroImports: true };
}

// ============================================================================
// 2. I4-R4 #4 Startup Schema Constants Deep-Equal Parity
// ============================================================================
{
  assert.deepEqual(WINDOW_REGION_SCHEMA, windowRegionSchema, 'WINDOW_REGION_SCHEMA must deep-equal test-cases.mjs windowRegionSchema');
  assert.deepEqual(TEST_CASE_SCHEMA, testCaseSchema, 'TEST_CASE_SCHEMA must deep-equal test-cases.mjs testCaseSchema');
  assert.deepEqual(EXPERIENCE_SCHEMA, experienceSchema, 'EXPERIENCE_SCHEMA must deep-equal experience.mjs experienceSchema');

  assert.equal(Object.isFrozen(WINDOW_REGION_SCHEMA), true);
  assert.equal(Object.isFrozen(TEST_CASE_SCHEMA), true);
  assert.equal(Object.isFrozen(TEST_CASE_SCHEMA.properties), true);
  assert.equal(Object.isFrozen(EXPERIENCE_SCHEMA), true);
  assert.equal(Object.isFrozen(EXPERIENCE_SCHEMA.properties), true);

  // Spot-check schema validation behavior
  assert.deepEqual(validateSchema(WINDOW_REGION_SCHEMA, [0.1, 0.2, 0.8, 0.9]), [0.1, 0.2, 0.8, 0.9]);
  assert.throws(() => validateSchema(WINDOW_REGION_SCHEMA, [0.1, 0.2, 1.5, 0.9]), /maximum 1/);
  assert.deepEqual(validateSchema(TEST_CASE_SCHEMA, { operation: 'list' }), { operation: 'list' });
  assert.throws(() => validateSchema(TEST_CASE_SCHEMA, { operation: 'list', unknownProp: true }), /unknown property/);
  assert.deepEqual(validateSchema(EXPERIENCE_SCHEMA, { operation: 'save', note: 'Use F12', kind: 'do' }), {
    operation: 'save', note: 'Use F12', kind: 'do',
  });
  assert.throws(() => validateSchema(EXPERIENCE_SCHEMA, { operation: 'save', id: 'bad-id' }), /pattern/);
  results.startupSchemaParity = 'passed';
}

// ============================================================================
// 3. I4-R3 + I4-R6 M6 Schema Properties (0 New Tools)
// ============================================================================
{
  // 3A. TOOLS_SCHEMA_PROPS includes register_artifact & rename_artifact + minimal optional params
  assert.ok(TOOLS_OPERATIONS.includes('register_artifact'), 'TOOLS_OPERATIONS must include register_artifact');
  assert.ok(TOOLS_OPERATIONS.includes('rename_artifact'), 'TOOLS_OPERATIONS must include rename_artifact');
  for (const existingOp of ['list', 'describe', 'enable', 'disable', 'reset', 'browser_borrow', 'browser_return', 'reverify_artifact', 'list_artifacts']) {
    assert.ok(TOOLS_OPERATIONS.includes(existingOp), `TOOLS_OPERATIONS must keep ${existingOp}`);
  }
  assert.equal(TOOLS_OPERATION_PROP.enum, TOOLS_OPERATIONS);
  assert.equal(TOOLS_SCHEMA_PROPS.operation, TOOLS_OPERATION_PROP);
  assert.equal(WAVE6B_TOOL_SCHEMA_PROPS.tools, TOOLS_SCHEMA_PROPS);

  for (const optKey of ['filePath', 'artifactId', 'newName', 'label']) {
    assert.ok(TOOLS_SCHEMA_PROPS[optKey], `TOOLS_SCHEMA_PROPS must expose ${optKey}`);
    assert.ok(TOOLS_ARTIFACT_PROPS[optKey], `TOOLS_ARTIFACT_PROPS must expose ${optKey}`);
    assert.equal(Object.hasOwn(TOOLS_SCHEMA_PROPS[optKey], 'default'), false, `optional ${optKey} must not inject a default`);
  }

  const toolsObjSchema = { type: 'object', additionalProperties: false, properties: TOOLS_SCHEMA_PROPS };
  const regValid = validateSchema(toolsObjSchema, {
    operation: 'register_artifact',
    filePath: 'C:\\Users\\Alice\\Downloads\\report.pdf',
    label: 'Q4 Report',
  });
  assert.equal(regValid.operation, 'register_artifact');
  assert.equal(regValid.filePath, 'C:\\Users\\Alice\\Downloads\\report.pdf');
  assert.equal(regValid.label, 'Q4 Report');

  const renValid = validateSchema(toolsObjSchema, {
    operation: 'rename_artifact',
    artifactId: 'art_deadbeef',
    newName: 'report_final.pdf',
  });
  assert.equal(renValid.operation, 'rename_artifact');
  assert.equal(renValid.artifactId, 'art_deadbeef');
  assert.equal(renValid.newName, 'report_final.pdf');

  assert.throws(() => validateSchema(toolsObjSchema, { operation: 'rename_artifact', artifactId: 'not_an_id', newName: 'a.txt' }), /pattern/);
  assert.throws(() => validateSchema(toolsObjSchema, { operation: 'register_artifact', filePath: '' }), /minLength/);
  assert.throws(() => validateSchema(toolsObjSchema, { operation: 'register_artifact', label: 'x'.repeat(97) }), /maxLength/);

  // 3B. PRECONDITION_PROP (I4-R6 M6 AgentSpec ICSE 2026)
  assert.equal(Object.isFrozen(PRECONDITION_ON_VIOLATION_MODES), true);
  assert.deepEqual(PRECONDITION_ON_VIOLATION_MODES, ['reject_self_examine', 'skip_if_satisfied']);
  assert.equal(Object.isFrozen(PRECONDITION_PROP), true);
  assert.equal(PRECONDITION_PROP.type, 'object');
  assert.equal(PRECONDITION_PROP.additionalProperties, false);
  assert.deepEqual(
    Object.keys(PRECONDITION_PROP.properties).sort(),
    ['noActiveModal', 'onViolation', 'targetState', 'urlPrefix', 'windowTitleContains'],
  );
  assert.deepEqual(PRECONDITION_PROP.properties.onViolation.enum, ['reject_self_examine', 'skip_if_satisfied']);
  assert.equal(PRECONDITION_PROP.properties.onViolation.default, 'reject_self_examine');

  const preDefault = validateSchema(PRECONDITION_PROP, {
    urlPrefix: 'https://example.test/app',
    noActiveModal: true,
  });
  assert.equal(preDefault.onViolation, 'reject_self_examine');
  assert.equal(preDefault.noActiveModal, true);

  const preSkip = validateSchema(PRECONDITION_PROP, {
    windowTitleContains: 'Settings',
    targetState: 'unchecked',
    onViolation: 'skip_if_satisfied',
  });
  assert.equal(preSkip.onViolation, 'skip_if_satisfied');
  assert.equal(preSkip.targetState, 'unchecked');

  assert.throws(() => validateSchema(PRECONDITION_PROP, { onViolation: 'ignore_all' }), /must be one of/);
  assert.throws(() => validateSchema(PRECONDITION_PROP, { noActiveModal: 'yes' }), /must be boolean/);
  assert.throws(() => validateSchema(PRECONDITION_PROP, { unknownKey: 1 }), /unknown property/);

  // 3C. DRAG_SEMANTIC_PROPS & SET_VALUE_FORMAT_PROP
  assert.equal(DRAG_SEMANTIC_PROPS.files, DRAG_FILES_PROP);
  assert.ok(DRAG_SEMANTIC_PROPS.fromElementId && DRAG_SEMANTIC_PROPS.toElementId && DRAG_SEMANTIC_PROPS.modifiers);
  assert.equal(Object.isFrozen(DRAG_SEMANTIC_PROPS), true);
  assert.equal(Object.hasOwn(DRAG_SEMANTIC_PROPS, 'precondition'), false, 'DRAG_SEMANTIC_PROPS stays clean for separate PRECONDITION_PROP wiring');
  const dragWithPrecondition = {
    type: 'object',
    additionalProperties: false,
    properties: {
      ...DRAG_SEMANTIC_PROPS,
      fromText: { type: 'string' },
      toText: { type: 'string' },
      browserTab: { type: 'string' },
      precondition: PRECONDITION_PROP,
    },
  };
  for (const modeOpts of [
    { computerUseEnabled: true, browserEnabled: true },
    { computerUseEnabled: false, browserEnabled: true },
    { computerUseEnabled: true, browserEnabled: false },
  ]) {
    const prunedDrag = pruneToolSchemaForComponents(dragWithPrecondition, 'drag', modeOpts);
    if (modeOpts.browserEnabled) {
      assert.strictEqual(prunedDrag.properties.precondition, PRECONDITION_PROP, 'PRECONDITION_PROP must survive drag component pruning when browser is enabled');
    } else {
      assert.notStrictEqual(prunedDrag.properties.precondition, PRECONDITION_PROP, 'desktopOnly drag precondition must clone PRECONDITION_PROP before pruning urlPrefix');
      assert.equal(Object.hasOwn(prunedDrag.properties.precondition.properties, 'urlPrefix'), false, 'desktopOnly drag precondition must prune browser-only urlPrefix');
      assert.deepEqual(
        Object.keys(prunedDrag.properties.precondition.properties).sort(),
        ['noActiveModal', 'onViolation', 'targetState', 'windowTitleContains'],
        'desktopOnly drag precondition must preserve all desktop precondition fields',
      );
      assert.equal(Object.hasOwn(PRECONDITION_PROP.properties, 'urlPrefix'), true, 'frozen PRECONDITION_PROP must remain unmutated');
    }
    assert.ok(prunedDrag.properties.fromElementId && prunedDrag.properties.toElementId && prunedDrag.properties.files);
  }
  assert.deepEqual(SET_VALUE_FORMAT_VALUES, ['plain', 'html', 'tsv']);
  assert.equal(SET_VALUE_FORMAT_PROP.type, 'string');
  assert.deepEqual(SET_VALUE_FORMAT_PROP.enum, ['plain', 'html', 'tsv']);
  assert.equal(SET_VALUE_FORMAT_PROP.default, 'plain');
  assert.equal(validateSchema(SET_VALUE_FORMAT_PROP, 'tsv'), 'tsv');
  assert.throws(() => validateSchema(SET_VALUE_FORMAT_PROP, 'markdown'), /must be one of/);

  // 3D. Catalog enum ordering puts 'delta' before 'outline'
  assert.ok(OBSERVE_AFTER_MODES.indexOf('delta') < OBSERVE_AFTER_MODES.indexOf('outline'));
  assert.ok(BATCH_FINAL_OBSERVATION_MODES.indexOf('delta') < BATCH_FINAL_OBSERVATION_MODES.indexOf('outline'));

  // 3E. [R2 P0-2] Component pruning for windows_computer_use_tools in browserOnly & disabled modes
  assert.deepEqual([...DESKTOP_ONLY_TOOLS_OPERATIONS], ['register_artifact', 'rename_artifact']);
  for (const key of ['filePath', 'newName', 'label', 'artifactId']) {
    assert.ok(DESKTOP_EXTRA_PROPS.tools.includes(key), `DESKTOP_EXTRA_PROPS.tools must include ${key}`);
  }
  const fullToolsSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      ...TOOLS_SCHEMA_PROPS,
      names: { type: 'array', items: { type: 'string' } },
      taskId: { type: 'string' },
      browserId: { type: 'string' },
      tabs: { type: 'array', items: { type: 'object' } },
    },
  };
  for (const [modeLabel, compOpts] of [
    ['browserOnly', { computerUseEnabled: false, browserEnabled: true }],
    ['disabled', { computerUseEnabled: false, browserEnabled: false }],
  ]) {
    for (const toolNameArg of ['tools', 'windows_computer_use_tools']) {
      const prunedTools = pruneToolSchemaForComponents(fullToolsSchema, toolNameArg, compOpts);
      assert.equal(prunedTools.properties.operation.enum.includes('register_artifact'), false, `${modeLabel} (${toolNameArg}) must remove register_artifact`);
      assert.equal(prunedTools.properties.operation.enum.includes('rename_artifact'), false, `${modeLabel} (${toolNameArg}) must remove rename_artifact`);
      for (const keepOp of ['list', 'describe', 'enable', 'disable', 'reset']) {
        assert.ok(prunedTools.properties.operation.enum.includes(keepOp), `${modeLabel} must keep ${keepOp}`);
      }
      for (const prunedProp of ['filePath', 'newName', 'label', 'artifactId']) {
        assert.equal(Object.hasOwn(prunedTools.properties, prunedProp), false, `${modeLabel} (${toolNameArg}) must prune ${prunedProp}`);
      }
    }
  }
  // Full & desktop-only modes retain register_artifact, rename_artifact, and artifact properties untouched
  for (const compOpts of [
    { computerUseEnabled: true, browserEnabled: true },
    { computerUseEnabled: true, browserEnabled: false },
  ]) {
    const keptTools = pruneToolSchemaForComponents(fullToolsSchema, 'tools', compOpts);
    assert.ok(keptTools.properties.operation.enum.includes('register_artifact'));
    assert.ok(keptTools.properties.operation.enum.includes('rename_artifact'));
    for (const keptProp of ['filePath', 'newName', 'label', 'artifactId']) {
      assert.ok(Object.hasOwn(keptTools.properties, keptProp));
    }
  }
  // Original frozen catalog constants must never be mutated
  assert.ok(TOOLS_OPERATIONS.includes('register_artifact') && TOOLS_OPERATIONS.includes('rename_artifact'));
  assert.ok(TOOLS_OPERATION_PROP.enum.includes('register_artifact') && TOOLS_OPERATION_PROP.enum.includes('rename_artifact'));

  results.schemaProperties = 'passed';
}

// ============================================================================
// 4. I4-R1 + I4-R4 #1/#5 + Codex R13 Instructions Slimming & Compatibility
// ============================================================================
{
  const defaultInstr = buildServerInstructions({}, TOOL_NAMES);
  assert.ok(typeof defaultInstr === 'string' && defaultInstr.length > 0);
  assert.ok(defaultInstr.length <= 2450, `buildServerInstructions() must be <= 2450 chars, got ${defaultInstr.length}`);
  assert.ok(defaultInstr.length <= 2350, `buildServerInstructions() should be within target <= 2350 chars, got ${defaultInstr.length}`);

  // Flip observeAfter & finalObservation to delta-first
  assert.match(defaultInstr, /observeAfter:"delta"\|"outline"/, 'observeAfter must list "delta" before "outline"');
  assert.match(defaultInstr, /finalObservation:"delta"\|"auto"\|"none"/, 'finalObservation must list "delta" first');
  const obsSlice = defaultInstr.slice(defaultInstr.indexOf('observeAfter:'));
  assert.ok(obsSlice.indexOf('"delta"') < obsSlice.indexOf('"outline"'), '"delta" must precede "outline"');

  // Surface bridge_wait_dialog for Save As / Open native OS file dialogs
  assert.match(defaultInstr, /bridge_wait_dialog.*Save As\/Open|bridge_wait_dialog.*dialogs/i, 'must surface bridge_wait_dialog for native OS file dialogs');

  // Codex R13 INVALID_ARGUMENTS 1-line prevention hints (and zero blocked Win/Meta shortcuts)
  assert.match(defaultInstr, /elementId.*steps\[i\]\.arguments/, 'must warn to put elementId in batch steps[i].arguments');
  assert.match(defaultInstr, /snapshot.*screenshots.*accessibility_tree.*includeScreenshot/i, 'must warn that accessibility_tree has no includeScreenshot');
  assert.match(defaultInstr, /Settings via desktop UI.*Start menu.*explorer\.exe ms-settings:/i, 'must guide Settings via desktop UI rather than explorer.exe ms-settings:...');
  assert.doesNotMatch(defaultInstr, /\b(?:Win|Meta)\+/i, 'must NEVER recommend blocked Win/Meta key shortcuts');

  // Single merged Office/Excel paragraph (no duplicate separate Office paragraphs)
  const officeHeadingMatches = defaultInstr.match(/Office/g) || [];
  assert.ok(officeHeadingMatches.length <= 2, 'Office guidance must be merged into a single paragraph');
  assert.equal(defaultInstr.split('\n\n').filter(p => /Office/i.test(p)).length, 1, 'exactly 1 Office paragraph expected');

  // Exact tool-context.mjs:98-101 assertions
  assert.match(buildServerInstructions({ desktopTarget: 'quiet' }), /launch_app desktop:"current".*verify the saved file/);
  assert.doesNotMatch(buildServerInstructions({ desktopTarget: 'hyperv', hypervVm: 'test-vm' }), /Office edits/);
  assert.doesNotMatch(buildServerInstructions({ computerUseEnabled: false }), /Office edits/);
  assert.doesNotMatch(buildServerInstructions({}, ['keypress']), /Office edits/);

  // Exact component-decoupling.mjs assertions
  assert.match(defaultInstr, /Browser-first policy|browserTab/i);
  assert.match(defaultInstr, /Excel:/);
  assert.equal(browserRoutingInstructions({ computerUseEnabled: true, browserEnabled: false }), '');
  const browserOnlyRouting = browserRoutingInstructions({ computerUseEnabled: false, browserEnabled: true });
  assert.doesNotMatch(browserOnlyRouting, /Computer Use is the fallback|Fall back to desktop UIA|For desktop fallback/i);
  assert.match(browserOnlyRouting, /Desktop Computer Use is disabled/i);
  const browserOnlyFull = buildServerInstructions({ computerUseEnabled: false, browserEnabled: true });
  assert.doesNotMatch(browserOnlyFull, /Excel:|Computer Use is the fallback|Fall back to desktop UIA|explorer\.exe ms-settings/i);
  const desktopOnlyFull = buildServerInstructions({ computerUseEnabled: true, browserEnabled: false });
  assert.doesNotMatch(desktopOnlyFull, /Browser-first policy|browserTab/i);
  assert.match(desktopOnlyFull, /browser windows when needed/i);
  assert.match(desktopOnlyFull, /bridge_wait_dialog/);
  assert.match(desktopOnlyFull, /observeAfter:"delta"\|"outline"/);

  // Exact browser-visible.mjs, browser-attach-user.mjs, browser-signin-allowlist.mjs, browser-signin-sso.mjs assertions
  const browserWindowLabel = JSON.parse(await readFile(new URL('../client/strings/en.json', import.meta.url), 'utf8')).browserVisible;
  assert.match(browserRoutingInstructions({}), /isolated DSH browser without the user's sign-ins/);
  assert.match(
    browserRoutingInstructions({ browserSignIn: true }),
    /DSH browser, whose profile is kept.*never type passwords.*sign in once in the DSH browser window.*ask the user unless/,
  );
  assert.match(browserRoutingInstructions({ browserSignIn: true }), /While the user's own browser is connected/);
  assert.doesNotMatch(
    browserRoutingInstructions({ browserSignIn: true, browserExtension: false, browserAttachUser: false }),
    /user's own browser/,
  );
  assert.equal(browserRoutingInstructions({ browserSignIn: true }).includes(browserWindowLabel), false);
  assert.match(browserRoutingInstructions({ browserSignIn: true, browserVisible: false }), /window is hidden now/);
  assert.equal(browserRoutingInstructions({ browserSignIn: true, browserVisible: false }).includes(browserWindowLabel), true);
  assert.match(browserRoutingInstructions({ toolPreset: 'lite' }), /new browser tab is unavailable/);
  // Unified browser-first policy: legacy browserFirst=false never alters routing,
  // tool availability, permissions, browser-only isolation, disabled mode, desktop-only
  // fallback to browser windows, or Firefox headless / approval / stop boundaries.
  assert.equal(browserRoutingInstructions({ browserFirst: false }), browserRoutingInstructions({}));
  assert.match(browserRoutingInstructions({ browserFirst: false }), /Browser-first policy/);
  assert.equal(
    buildServerInstructions({ computerUseEnabled: true, browserEnabled: true, browserFirst: false }),
    buildServerInstructions({ computerUseEnabled: true, browserEnabled: true }),
  );
  assert.equal(
    buildServerInstructions({ computerUseEnabled: false, browserEnabled: true, browserFirst: false }),
    buildServerInstructions({ computerUseEnabled: false, browserEnabled: true }),
  );
  assert.match(
    buildServerInstructions({ computerUseEnabled: false, browserEnabled: true, browserFirst: false }),
    /Browser-only policy.*Desktop Computer Use is disabled/i,
  );
  assert.equal(
    buildServerInstructions({ computerUseEnabled: true, browserEnabled: false, browserFirst: false }),
    buildServerInstructions({ computerUseEnabled: true, browserEnabled: false }),
  );
  assert.equal(
    buildServerInstructions({ computerUseEnabled: false, browserEnabled: false, browserFirst: false }),
    undefined,
  );
  assert.deepEqual(
    enabledToolsForSettings({ computerUseEnabled: false, browserEnabled: false, browserFirst: false }),
    ['tools'],
  );
  assert.deepEqual(
    enabledToolsForSettings({ computerUseEnabled: false, browserEnabled: true, browserFirst: false }),
    enabledToolsForSettings({ computerUseEnabled: false, browserEnabled: true }),
  );
  const ffDualLegacy = browserRoutingInstructions({ computerUseEnabled: true, browserEnabled: true, browserApp: 'firefox', browserFirst: false });
  assert.equal(ffDualLegacy, browserRoutingInstructions({ computerUseEnabled: true, browserEnabled: true, browserApp: 'firefox' }));
  assert.match(ffDualLegacy, /starts headless.*Headless pages have no desktop window.*never act on unrelated windows/i);
  assert.match(ffDualLegacy, /Never enter passwords\/codes; honor disabled tools\/stops.*Ask before sending/i);
  const ffBrowserOnlyLegacy = browserRoutingInstructions({ computerUseEnabled: false, browserEnabled: true, browserApp: 'firefox', browserFirst: false });
  assert.equal(ffBrowserOnlyLegacy, browserRoutingInstructions({ computerUseEnabled: false, browserEnabled: true, browserApp: 'firefox' }));
  assert.match(ffBrowserOnlyLegacy, /Desktop Computer Use is disabled; browser page ops only/i);
  assert.match(browserRoutingInstructions({ browserAttachUser: true }), /Only operate tabs the user mentioned/);
  assert.match(browserRoutingInstructions({ browserAttachUser: true }), /without connecting or asking again/);

  const allowlistInstr = browserRoutingInstructions({
    browserEnabled: true,
    browserSignIn: true,
    browserSignInMode: 'allowlist',
    browserSignInMatch: 'exact',
    browserSignInSites: ['internal-secret-corp.example'],
  });
  assert.equal(allowlistInstr.includes('internal-secret-corp.example'), false);
  assert.equal(allowlistInstr.includes('"dsh:new-tab"'), true);

  const ssoInstr = browserRoutingInstructions({
    browserEnabled: true,
    browserSignIn: true,
    browserSignInMode: 'allowlist',
    browserSignInMatch: 'subdomains',
    browserSignInIsolation: 'shared',
    browserSignInSites: ['secret-rp.example', 'secret-idp.example'],
  });
  assert.match(ssoInstr, /share one persistent profile/i);
  assert.match(ssoInstr, /OAuth\/SSO/i);
  assert.equal(ssoInstr.includes('secret-rp.example'), false);
  assert.equal(ssoInstr.includes('secret-idp.example'), false);

  // learningMode:'off' & lazy managementOnly checks
  const learnOffInstr = buildServerInstructions({ learningMode: 'off' }, TOOL_NAMES);
  assert.ok(learnOffInstr.length < defaultInstr.length);
  assert.doesNotMatch(learnOffInstr, /学一下/);

  const lazyInstr = buildServerInstructions({ toolPreset: 'lazy' }, enabledToolsForSettings({ toolPreset: 'lazy' }), { managementOnly: true });
  assert.match(lazyInstr, /screenshots/i);
  assert.match(lazyInstr, /OCR/i);
  assert.match(lazyInstr, /enable/);

  results.instructions = {
    defaultChars: defaultInstr.length,
    browserRoutingChars: browserRoutingInstructions({}, TOOL_NAMES).length,
    learningOffChars: learnOffInstr.length,
    deltaFirstVerified: true,
    bridgeWaitDialogSurfaced: true,
    codexR13ArgGuardVerified: true,
  };
}

// ============================================================================
// 5. Live Headless MCP Server Verification (26 / 12 / 1 / 23 + Instructions + Prefix Budget)
// ============================================================================
{
  const withServer = async (extraEnv, fn) => {
    const env = {
      ...process.env,
      NODE_ENV: 'test',
      WCU_BROWSER_HEADLESS: '1',
      WCU_TEST_NO_TAKEOVER: '1',
      WCU_INDICATOR: '0',
      WCU_BIDI_OFFLINE: '1',
      WCU_BROWSER_LANE: 'off',
      ...extraEnv,
    };
    delete env.WCU_ENABLED_TOOLS;
    const client = new McpTestClient(process.execPath, [path.resolve(SERVER_PATH)], { env });
    try {
      const init = await client.init();
      await fn(client, init);
    } finally {
      client.close();
    }
  };

  let fullChars = 0;
  let liteChars = 0;

  await withServer({ WCU_TOOL_MODE: 'full' }, async (client, init) => {
    const { tools } = await client.request('tools/list');
    assert.equal(tools.length, 26, 'Live full mode must expose strictly 26 tools');
    fullChars = JSON.stringify({ tools }).length;
    assert.ok(fullChars < 53000, `Live full tools prefix must stay < 53000 chars, got ${fullChars}`);
    assert.ok(typeof init.instructions === 'string' && init.instructions.length <= 2450, `Live init.instructions must be <= 2450 chars, got ${init.instructions?.length}`);
    assert.match(init.instructions, /observeAfter:"delta"\|"outline"/);
    assert.match(init.instructions, /bridge_wait_dialog/);

    const toolsDef = tools.find(t => t.name === `${PFX}tools`);
    assert.ok(toolsDef, 'tools entry must exist');
    assert.ok(toolsDef.inputSchema.properties.operation.enum.includes('register_artifact'));
    assert.ok(toolsDef.inputSchema.properties.operation.enum.includes('rename_artifact'));
    for (const k of ['filePath', 'artifactId', 'newName', 'label']) {
      assert.ok(toolsDef.inputSchema.properties[k], `Live tools schema must expose ${k}`);
    }
  });

  await withServer({ WCU_TOOL_MODE: 'lite' }, async client => {
    const { tools } = await client.request('tools/list');
    assert.equal(tools.length, 12, 'Live lite mode must expose strictly 12 tools');
    liteChars = JSON.stringify({ tools }).length;
    assert.ok(liteChars < 30000, `Live lite tools prefix must stay < 30000 chars, got ${liteChars}`);
  });

  await withServer({ WCU_TOOL_MODE: 'lazy' }, async client => {
    const { tools } = await client.request('tools/list');
    assert.deepEqual(tools.map(t => t.name), [`${PFX}tools`], 'Live lazy mode must expose strictly 1 tool');
  });

  await withServer({ WCU_COMPUTER_USE_ENABLED: '0', WCU_BROWSER_ENABLED: '1', WCU_TOOL_MODE: 'full' }, async (client, init) => {
    const { tools } = await client.request('tools/list');
    assert.equal(tools.length, 23, 'Live browser-only mode must expose strictly 23 tools');
    assert.doesNotMatch(init.instructions, /Excel:|Office edits|explorer\.exe ms-settings/i);
    const toolsDef = tools.find(t => t.name === `${PFX}tools`);
    assert.ok(toolsDef, 'browser-only mode must expose tools');
    assert.equal(toolsDef.inputSchema.properties.operation.enum.includes('register_artifact'), false, 'Live browser-only tools must omit register_artifact');
    assert.equal(toolsDef.inputSchema.properties.operation.enum.includes('rename_artifact'), false, 'Live browser-only tools must omit rename_artifact');
    for (const k of ['filePath', 'newName', 'label', 'artifactId']) {
      assert.equal(Object.hasOwn(toolsDef.inputSchema.properties, k), false, `Live browser-only tools must omit ${k}`);
    }
    const regBlocked = await client.call(`${PFX}tools`, { operation: 'register_artifact', filePath: 'C:\\Users\\Alice\\Downloads\\report.pdf' });
    assert.equal(regBlocked.isError, true, 'Live browser-only register_artifact call must be rejected');
  });

  await withServer({ WCU_COMPUTER_USE_ENABLED: '0', WCU_BROWSER_ENABLED: '0', WCU_TOOL_MODE: 'full' }, async client => {
    const { tools } = await client.request('tools/list');
    assert.deepEqual(tools.map(t => t.name), [`${PFX}tools`], 'Live disabled mode must expose strictly 1 tool');
    const toolsDef = tools[0];
    assert.equal(toolsDef.inputSchema.properties.operation.enum.includes('register_artifact'), false, 'Live disabled tools must omit register_artifact');
    assert.equal(toolsDef.inputSchema.properties.operation.enum.includes('rename_artifact'), false, 'Live disabled tools must omit rename_artifact');
    for (const k of ['filePath', 'newName', 'label', 'artifactId']) {
      assert.equal(Object.hasOwn(toolsDef.inputSchema.properties, k), false, `Live disabled tools must omit ${k}`);
    }
  });

  results.liveMcp = { full: 26, lite: 12, lazy: 1, browserOnly: 23, disabled: 1, fullChars, liteChars };
}

console.log(JSON.stringify({ passed: true, suite: 'v7-iter4-w13-catalog-settings', results }, null, 2));
