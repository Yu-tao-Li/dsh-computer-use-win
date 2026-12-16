// Iteration 6 W11 Catalog Schema Upgrades, Token Slimming & Dead-Export Cleanup Suite
// (strictly headless, zero GUI windows).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as catalogNs from '../mcp/catalog.mjs';
import * as pslNs from '../mcp/public-suffix-list.mjs';
import {
  TOOL_CATALOG,
  TOOL_NAMES,
  LITE_TOOL_NAMES,
  DESKTOP_ONLY_TOOLS,
  BROWSER_CAPABLE_TOOLS,
  SCREENSHOT_ELEMENT_ID_PROP,
  SCREENSHOT_PADDING_PROP,
  BATCH_SCOPE_ENVELOPE_PROP,
  ACTION_OBSERVE_AFTER_PROP,
  OBSERVE_AFTER_MODES,
  OBSERVATION_FOCUS_QUERY_PROP,
  DRAG_SEMANTIC_PROPS,
  DRAG_FILES_PROP,
  TREE_DETAIL_LEVEL_CONCISE_DESC,
  WAVE5_TOOL_SCHEMA_PROPS,
  WAVE6_TOOL_SCHEMA_PROPS,
  WAVE6B_TOOL_SCHEMA_PROPS,
  applyWave6BToolSchema,
  pruneToolSchemaForComponents,
  isToolAvailableForComponents,
  isBrowserCall,
  isQuietCall,
} from '../mcp/catalog.mjs';
import { SETTINGS_SCHEMA } from '../mcp/settings-schema.mjs';
import {
  buildServerInstructions,
  browserRoutingInstructions,
  enabledToolsForSettings,
} from '../mcp/settings.mjs';
import { McpTestClient } from './mcp-test-client.mjs';

process.env.NODE_ENV = 'test';
process.env.WCU_BROWSER_HEADLESS = '1';
process.env.WCU_TEST_NO_TAKEOVER = '1';
process.env.WCU_INDICATOR = '0';
process.env.WCU_BIDI_OFFLINE = '1';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const MCP_DIR = path.join(REPO_ROOT, 'mcp');
const SERVER_PATH = path.join(MCP_DIR, 'server.mjs');
const PFX = 'windows_computer_use_';

const SUPPORTED_SCHEMA_KEYWORDS = new Set([
  'type', 'properties', 'additionalProperties', 'required',
  'items', 'minItems', 'maxItems', 'enum',
  'minLength', 'maxLength', 'pattern',
  'minimum', 'maximum', 'description', 'default', 'title',
]);

function assertSupportedKeywords(schema, label = 'schema') {
  if (!schema || typeof schema !== 'object') return;
  for (const key of Object.keys(schema)) {
    assert.ok(SUPPORTED_SCHEMA_KEYWORDS.has(key), `${label} uses unsupported schema keyword '${key}'`);
  }
  for (const [k, child] of Object.entries(schema.properties ?? {})) {
    assertSupportedKeywords(child, `${label}.properties.${k}`);
  }
  if (schema.items) assertSupportedKeywords(schema.items, `${label}.items`);
}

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

const stripDescriptions = value => Array.isArray(value)
  ? value.map(stripDescriptions)
  : value && typeof value === 'object'
    ? Object.fromEntries(
      Object.entries(value)
        .filter(([k]) => k !== 'description')
        .map(([k, v]) => [k, stripDescriptions(v)]),
    )
    : value;

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

async function collectTransitiveStaticImports(entryFile) {
  const direct = [];
  const transitive = new Map();
  const queue = [[entryFile, [entryFile]]];
  while (queue.length) {
    const [cur, chain] = queue.shift();
    const raw = await readFile(path.join(MCP_DIR, cur), 'utf8');
    const clean = stripComments(raw);
    const re = /(?:^|[\r\n])\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.\/[^'"]+)['"]/g;
    let m;
    while ((m = re.exec(clean))) {
      const dep = m[1].replace(/^\.\//, '');
      if (cur === entryFile && !direct.includes(dep)) direct.push(dep);
      if (!transitive.has(dep)) {
        const nextChain = [...chain, dep];
        transitive.set(dep, nextChain);
        queue.push([dep, nextChain]);
      }
    }
  }
  return { direct: direct.sort(), transitive };
}

const results = {};

// ============================================================================
// 1. Exact 26/12/1/23/26/1 Tool Counts & Zero-IO / PSL Decoupling Invariants
// ============================================================================
{
  assert.equal(TOOL_CATALOG.length, 26);
  assert.equal(TOOL_NAMES.length, 26);
  assert.equal(new Set(TOOL_NAMES).size, 26);
  assert.equal(LITE_TOOL_NAMES.length, 12);
  assert.equal(DESKTOP_ONLY_TOOLS.size, 3);
  assert.equal(BROWSER_CAPABLE_TOOLS.size, 22);
  assert.equal(enabledToolsForSettings({ toolPreset: 'full' }).length, 26);
  assert.equal(enabledToolsForSettings({ toolPreset: 'lite' }).length, 12);
  assert.equal(enabledToolsForSettings({ computerUseEnabled: false, browserEnabled: true }).length, 23);
  assert.equal(enabledToolsForSettings({ computerUseEnabled: true, browserEnabled: false }).length, 26);
  assert.deepEqual(enabledToolsForSettings({ computerUseEnabled: false, browserEnabled: false }), ['tools']);
  assert.equal(isToolAvailableForComponents('tools', { computerUseEnabled: false, browserEnabled: false }), true);

  const catalogGraph = await collectTransitiveStaticImports('catalog.mjs');
  assert.deepEqual(catalogGraph.direct, [], 'mcp/catalog.mjs must have ZERO local static imports');

  const schemaGraph = await collectTransitiveStaticImports('settings-schema.mjs');
  assert.equal(schemaGraph.transitive.has('public-suffix-list.mjs'), false, 'settings-schema.mjs must stay decoupled from PSL');
  assert.equal(schemaGraph.transitive.has('browser-signin-policy.mjs'), false, 'settings-schema.mjs must stay decoupled from browser-signin-policy.mjs');

  const settingsGraph = await collectTransitiveStaticImports('settings.mjs');
  assert.equal(settingsGraph.transitive.has('public-suffix-list.mjs'), false, 'settings.mjs must not statically import PSL');

  results.toolCountsAndDecoupling = { full: 26, lite: 12, lazy: 1, browserOnly: 23, desktopOnly: 26, disabled: 1 };
}

// ============================================================================
// 2. Bloat-Veto Dead-Export Deletion (DESKTOP_SCOPE_ENUMS & PUBLIC_SUFFIX_META)
// ============================================================================
{
  assert.equal(Object.hasOwn(catalogNs, 'DESKTOP_SCOPE_ENUMS'), false, 'DESKTOP_SCOPE_ENUMS dead export must be deleted from mcp/catalog.mjs');
  assert.equal(Object.hasOwn(pslNs, 'PUBLIC_SUFFIX_META'), false, 'PUBLIC_SUFFIX_META dead export must be deleted from mcp/public-suffix-list.mjs');

  // Verify 0 callers across mcp/, scripts/, client/src/
  for (const relDir of ['mcp', 'scripts', path.join('client', 'src')]) {
    const absDir = path.join(REPO_ROOT, relDir);
    const entries = await readdir(absDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isFile() || !/\.(?:m?js|cjs)$/.test(ent.name)) continue;
      const src = await readFile(path.join(absDir, ent.name), 'utf8');
      assert.equal(src.includes('DESKTOP_SCOPE_ENUMS'), false, `${relDir}/${ent.name} must not reference DESKTOP_SCOPE_ENUMS`);
      assert.equal(src.includes('PUBLIC_SUFFIX_META'), false, `${relDir}/${ent.name} must not reference PUBLIC_SUFFIX_META`);
    }
  }

  // Verify PSL data + matcher + lazy cold-start still work identically after removing PUBLIC_SUFFIX_META
  assert.equal(typeof pslNs.PUBLIC_SUFFIX_DATA, 'string');
  assert.ok(pslNs.PUBLIC_SUFFIX_DATA.length > 50000);
  assert.equal(pslNs.isPublicSuffix('com.cn'), true);
  assert.equal(pslNs.isPublicSuffix('duckdns.org'), true);
  assert.equal(pslNs.getPublicSuffix('a.duckdns.org'), 'duckdns.org');
  assert.equal(pslNs.getRegistrableDomain('a.duckdns.org'), 'a.duckdns.org');

  const coldCheck = execFileSync(
    process.execPath,
    [
      '--no-experimental-require-module',
      '--input-type=module',
      '-e',
      `
        import { SETTINGS_SCHEMA } from './mcp/settings-schema.mjs';
        import { normalizeSettings } from './mcp/settings.mjs';
        import { isPublicSuffix, isPublicSuffixListLoaded } from './mcp/browser-signin-policy.mjs';
        normalizeSettings({});
        const before = isPublicSuffixListLoaded();
        const hit = isPublicSuffix('co.uk');
        const after = isPublicSuffixListLoaded();
        console.log(JSON.stringify({ keys: Object.keys(SETTINGS_SCHEMA).length, before, hit, after }));
      `,
    ],
    { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true },
  );
  const cold = JSON.parse(coldCheck.trim());
  assert.equal(cold.keys, Object.keys(SETTINGS_SCHEMA).length);
  assert.equal(cold.before, false);
  assert.equal(cold.hit, true);
  assert.equal(cold.after, true);

  results.deadExportsDeleted = { DESKTOP_SCOPE_ENUMS: true, PUBLIC_SUFFIX_META: true, pslColdStartIntact: true };
}

// ============================================================================
// 3. Schema Upgrade 1: screenshot elementId & padding across full/browserOnly/desktopOnly
// ============================================================================
{
  assert.equal(Object.isFrozen(SCREENSHOT_ELEMENT_ID_PROP), true);
  assert.equal(Object.isFrozen(SCREENSHOT_PADDING_PROP), true);
  assertSupportedKeywords(SCREENSHOT_ELEMENT_ID_PROP, 'SCREENSHOT_ELEMENT_ID_PROP');
  assertSupportedKeywords(SCREENSHOT_PADDING_PROP, 'SCREENSHOT_PADDING_PROP');

  assert.equal(SCREENSHOT_ELEMENT_ID_PROP.type, 'string');
  assert.equal(SCREENSHOT_ELEMENT_ID_PROP.minLength, 1);
  assert.equal(SCREENSHOT_ELEMENT_ID_PROP.maxLength, 200);
  assert.equal(Object.hasOwn(SCREENSHOT_ELEMENT_ID_PROP, 'default'), false, 'optional elementId must not inject a default');
  assert.ok(SCREENSHOT_ELEMENT_ID_PROP.description.length <= 80);

  assert.equal(SCREENSHOT_PADDING_PROP.type, 'integer');
  assert.equal(SCREENSHOT_PADDING_PROP.minimum, 0);
  assert.equal(SCREENSHOT_PADDING_PROP.maximum, 80);
  assert.equal(Object.hasOwn(SCREENSHOT_PADDING_PROP, 'default'), false, 'optional padding must not inject a default');
  assert.ok(SCREENSHOT_PADDING_PROP.description.length <= 80);

  assert.equal(WAVE6B_TOOL_SCHEMA_PROPS.screenshot.elementId, SCREENSHOT_ELEMENT_ID_PROP);
  assert.equal(WAVE6B_TOOL_SCHEMA_PROPS.screenshot.padding, SCREENSHOT_PADDING_PROP);

  const baseShot = {
    type: 'object',
    additionalProperties: false,
    properties: {
      browserTab: { type: 'string' },
      scope: { type: 'string', enum: ['active_window', 'desktop'], default: 'active_window' },
      clipSpace: { type: 'string', enum: ['window', 'screen'] },
      fullPage: { type: 'boolean', default: false },
    },
  };
  const patchedShot = applyWave6BToolSchema(baseShot, 'screenshot');
  assert.equal(baseShot.properties.elementId, undefined, 'applyWave6BToolSchema must not mutate input');
  assert.equal(patchedShot.properties.elementId, SCREENSHOT_ELEMENT_ID_PROP);
  assert.equal(patchedShot.properties.padding, SCREENSHOT_PADDING_PROP);
  assert.equal(applyWave6BToolSchema(baseShot, 'windows_computer_use_screenshot').properties.elementId, SCREENSHOT_ELEMENT_ID_PROP);

  // Validation positive & boundary checks
  const deskShotVal = validateSchema(patchedShot, { elementId: 'uia:rt:1-2', padding: 0 });
  assert.equal(deskShotVal.elementId, 'uia:rt:1-2');
  assert.equal(deskShotVal.padding, 0);
  const brShotVal = validateSchema(patchedShot, { browserTab: 't1', elementId: 't1:42', padding: 80 });
  assert.equal(brShotVal.browserTab, 't1');
  assert.equal(brShotVal.elementId, 't1:42');
  assert.equal(brShotVal.padding, 80);
  assert.equal(validateSchema(patchedShot, {}).padding, undefined);
  assert.throws(() => validateSchema(patchedShot, { elementId: '' }), /minLength/);
  assert.throws(() => validateSchema(patchedShot, { elementId: 'a'.repeat(201) }), /maxLength/);
  assert.throws(() => validateSchema(patchedShot, { padding: -1 }), /minimum 0/);
  assert.throws(() => validateSchema(patchedShot, { padding: 81 }), /maximum 80/);
  assert.throws(() => validateSchema(patchedShot, { padding: 12.5 }), /must be integer/);

  // Preserved across full, browserOnly, and desktopOnly
  for (const [label, opts] of [
    ['full', { computerUseEnabled: true, browserEnabled: true }],
    ['browserOnly', { computerUseEnabled: false, browserEnabled: true }],
    ['desktopOnly', { computerUseEnabled: true, browserEnabled: false }],
  ]) {
    const pruned = pruneToolSchemaForComponents(patchedShot, 'screenshot', opts);
    assert.equal(pruned.properties.elementId, SCREENSHOT_ELEMENT_ID_PROP, `${label} screenshot must keep elementId`);
    assert.equal(pruned.properties.padding, SCREENSHOT_PADDING_PROP, `${label} screenshot must keep padding`);
    if (!opts.computerUseEnabled) {
      assert.equal(pruned.properties.scope, undefined);
      assert.equal(pruned.properties.clipSpace, undefined);
    }
    if (!opts.browserEnabled) {
      assert.equal(pruned.properties.browserTab, undefined);
      assert.equal(pruned.properties.fullPage, undefined);
    }
  }

  // Routing & quiet-call classification with elementId + padding
  assert.equal(isBrowserCall({ elementId: 't1a2:42', padding: 12 }), true);
  assert.equal(isBrowserCall({ elementId: 'uia:rt:1-2', padding: 12 }), false);
  assert.equal(isQuietCall('screenshot', { elementId: 't1a2:42', padding: 12 }), true);
  assert.equal(isQuietCall('screenshot', { elementId: 'uia:rt:1-2', padding: 12 }), true);
  assert.equal(isQuietCall('screenshot', { elementId: 'uia:rt:1-2', padding: 12, activate: true }), false);

  results.screenshotElementCrop = 'passed';
}

// ============================================================================
// 4. Schema Upgrade 2: BATCH_SCOPE_ENVELOPE_PROP on batch + desktopOnly pruning
// ============================================================================
{
  assert.equal(Object.isFrozen(BATCH_SCOPE_ENVELOPE_PROP), true);
  assert.equal(Object.isFrozen(BATCH_SCOPE_ENVELOPE_PROP.properties), true);
  assertSupportedKeywords(BATCH_SCOPE_ENVELOPE_PROP, 'BATCH_SCOPE_ENVELOPE_PROP');

  assert.equal(BATCH_SCOPE_ENVELOPE_PROP.type, 'object');
  assert.equal(BATCH_SCOPE_ENVELOPE_PROP.additionalProperties, false);
  assert.deepEqual(
    Object.keys(BATCH_SCOPE_ENVELOPE_PROP.properties).sort(),
    ['allowCrossOriginRedirect', 'allowedOrigins', 'allowedPathPrefixes', 'maxWrites'],
  );
  assert.equal(WAVE6B_TOOL_SCHEMA_PROPS.batch.scopeEnvelope, BATCH_SCOPE_ENVELOPE_PROP);

  const baseBatch = {
    type: 'object',
    additionalProperties: false,
    properties: {
      browserTab: { type: 'string' },
      nativeWindowHandle: { type: 'integer', minimum: 1 },
      steps: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'object', properties: { action: { type: 'string' } } } },
    },
  };
  const patchedBatch = applyWave6BToolSchema(baseBatch, 'batch');
  assert.equal(patchedBatch.properties.scopeEnvelope, BATCH_SCOPE_ENVELOPE_PROP);

  // Validation positive & negative cases
  const fullEnv = validateSchema(BATCH_SCOPE_ENVELOPE_PROP, {
    allowedOrigins: ['https://app.example.test'],
    allowedPathPrefixes: ['/orders', '/settings'],
    maxWrites: 3,
    allowCrossOriginRedirect: true,
  });
  assert.deepEqual(fullEnv, {
    allowedOrigins: ['https://app.example.test'],
    allowedPathPrefixes: ['/orders', '/settings'],
    maxWrites: 3,
    allowCrossOriginRedirect: true,
  });
  const defaultRedirectEnv = validateSchema(BATCH_SCOPE_ENVELOPE_PROP, {
    allowedOrigins: ['https://app.example.test'],
    maxWrites: 0,
  });
  assert.equal(defaultRedirectEnv.allowCrossOriginRedirect, false, 'allowCrossOriginRedirect defaults fail-closed to false');
  assert.equal(defaultRedirectEnv.maxWrites, 0);

  assert.throws(() => validateSchema(BATCH_SCOPE_ENVELOPE_PROP, { maxWrites: -1 }), /minimum 0/);
  assert.throws(() => validateSchema(BATCH_SCOPE_ENVELOPE_PROP, { maxWrites: 21 }), /maximum 20/);
  assert.throws(() => validateSchema(BATCH_SCOPE_ENVELOPE_PROP, { maxWrites: 1.5 }), /must be integer/);
  assert.throws(() => validateSchema(BATCH_SCOPE_ENVELOPE_PROP, { allowedOrigins: [] }), /at least 1/);
  assert.throws(() => validateSchema(BATCH_SCOPE_ENVELOPE_PROP, { allowedPathPrefixes: [] }), /at least 1/);
  assert.throws(() => validateSchema(BATCH_SCOPE_ENVELOPE_PROP, { allowCrossOriginRedirect: 'no' }), /must be boolean/);
  assert.throws(() => validateSchema(BATCH_SCOPE_ENVELOPE_PROP, { extraField: true }), /unknown property/);

  // Full & browserOnly retain all 4 properties
  for (const opts of [
    { computerUseEnabled: true, browserEnabled: true },
    { computerUseEnabled: false, browserEnabled: true },
  ]) {
    const kept = pruneToolSchemaForComponents(patchedBatch, 'batch', opts);
    assert.equal(kept.properties.scopeEnvelope, BATCH_SCOPE_ENVELOPE_PROP);
    assert.deepEqual(
      Object.keys(kept.properties.scopeEnvelope.properties).sort(),
      ['allowCrossOriginRedirect', 'allowedOrigins', 'allowedPathPrefixes', 'maxWrites'],
    );
  }

  // desktopOnly prunes allowedOrigins/allowedPathPrefixes/allowCrossOriginRedirect cleanly, keeping maxWrites!
  for (const nameArg of ['batch', 'windows_computer_use_batch']) {
    const dtBatch = pruneToolSchemaForComponents(patchedBatch, nameArg, { computerUseEnabled: true, browserEnabled: false });
    const dtEnv = dtBatch.properties.scopeEnvelope;
    assert.ok(dtEnv, `${nameArg} desktopOnly must retain scopeEnvelope`);
    assert.notStrictEqual(dtEnv, BATCH_SCOPE_ENVELOPE_PROP, 'desktopOnly must clone scopeEnvelope without mutating frozen export');
    assert.deepEqual(Object.keys(dtEnv.properties), ['maxWrites']);
    assert.equal(dtEnv.properties.allowedOrigins, undefined);
    assert.equal(dtEnv.properties.allowedPathPrefixes, undefined);
    assert.equal(dtEnv.properties.allowCrossOriginRedirect, undefined);
    assert.deepEqual(validateSchema(dtEnv, { maxWrites: 4 }), { maxWrites: 4 });
    assert.throws(() => validateSchema(dtEnv, { allowedOrigins: ['https://a.test'] }), /unknown property/);
    assert.throws(() => validateSchema(dtEnv, { allowCrossOriginRedirect: false }), /unknown property/);
    assert.doesNotMatch(dtEnv.description, /allowedOrigins|allowedPathPrefixes|allowCrossOriginRedirect/);
  }
  // Frozen constant untouched
  assert.deepEqual(
    Object.keys(BATCH_SCOPE_ENVELOPE_PROP.properties).sort(),
    ['allowCrossOriginRedirect', 'allowedOrigins', 'allowedPathPrefixes', 'maxWrites'],
  );

  // isQuietCall unaffected by scopeEnvelope
  assert.equal(
    isQuietCall('batch', {
      browserTab: 't1',
      scopeEnvelope: { allowedOrigins: ['https://app.test'], maxWrites: 1 },
      steps: [{ action: 'click', arguments: { elementId: 't1:1' } }],
    }),
    true,
  );
  assert.equal(
    isQuietCall('batch', {
      nativeWindowHandle: 42,
      scopeEnvelope: { maxWrites: 2 },
      steps: [{ action: 'click', arguments: { elementId: 'uia:rt:1' } }],
    }),
    true,
  );

  results.batchScopeEnvelope = 'passed';
}

// ============================================================================
// 5. Schema Upgrade 3: observeAfter + focusQuery on move, scroll, set_value, type_text, drag
// ============================================================================
{
  const newObserveTools = ['move', 'scroll', 'set_value', 'type_text', 'drag'];
  const existingObserveTools = ['click', 'double_click', 'invoke', 'launch_app', 'keypress'];

  assert.deepEqual(OBSERVE_AFTER_MODES, ['none', 'delta', 'outline']);
  assert.ok(OBSERVE_AFTER_MODES.indexOf('delta') < OBSERVE_AFTER_MODES.indexOf('outline'));

  // DRAG_SEMANTIC_PROPS remains clean while WAVE6B_TOOL_SCHEMA_PROPS.drag extends it with observeAfter + focusQuery
  assert.deepEqual(Object.keys(DRAG_SEMANTIC_PROPS).sort(), ['files', 'fromElementId', 'modifiers', 'toElementId']);
  assert.equal(WAVE6B_TOOL_SCHEMA_PROPS.drag.files, DRAG_FILES_PROP);

  for (const toolName of [...newObserveTools, ...existingObserveTools]) {
    const patch = WAVE6B_TOOL_SCHEMA_PROPS[toolName];
    assert.ok(patch, `WAVE6B_TOOL_SCHEMA_PROPS.${toolName} must exist`);
    assert.equal(patch.observeAfter, ACTION_OBSERVE_AFTER_PROP, `${toolName} must reuse shared ACTION_OBSERVE_AFTER_PROP`);
    assert.equal(patch.focusQuery, OBSERVATION_FOCUS_QUERY_PROP, `${toolName} must reuse shared OBSERVATION_FOCUS_QUERY_PROP`);

    const baseSchema = { type: 'object', additionalProperties: false, properties: { browserTab: { type: 'string' } } };
    const merged = applyWave6BToolSchema(baseSchema, toolName);
    assert.equal(merged.properties.observeAfter, ACTION_OBSERVE_AFTER_PROP);
    assert.equal(merged.properties.focusQuery, OBSERVATION_FOCUS_QUERY_PROP);

    const validated = validateSchema(merged, { observeAfter: 'delta', focusQuery: 'Save button' });
    assert.equal(validated.observeAfter, 'delta');
    assert.equal(validated.focusQuery, 'Save button');
    assert.equal(validateSchema(merged, {}).observeAfter, 'none');
    assert.throws(() => validateSchema(merged, { observeAfter: 'full' }), /must be one of/);
    assert.throws(() => validateSchema(merged, { focusQuery: '' }), /minLength/);
    assert.throws(() => validateSchema(merged, { focusQuery: 'x'.repeat(121) }), /maxLength/);

    for (const opts of [
      { computerUseEnabled: true, browserEnabled: true },
      { computerUseEnabled: true, browserEnabled: false },
      { computerUseEnabled: false, browserEnabled: true },
    ]) {
      const pruned = pruneToolSchemaForComponents(merged, toolName, opts);
      assert.equal(pruned.properties.observeAfter, ACTION_OBSERVE_AFTER_PROP, `${toolName} keeps observeAfter under ${JSON.stringify(opts)}`);
      assert.equal(pruned.properties.focusQuery, OBSERVATION_FOCUS_QUERY_PROP, `${toolName} keeps focusQuery under ${JSON.stringify(opts)}`);
    }
  }

  // Verify ALL schema tables use only protocol-validation.mjs supported keywords
  for (const [tableName, table] of [
    ['WAVE5_TOOL_SCHEMA_PROPS', WAVE5_TOOL_SCHEMA_PROPS],
    ['WAVE6_TOOL_SCHEMA_PROPS', WAVE6_TOOL_SCHEMA_PROPS],
    ['WAVE6B_TOOL_SCHEMA_PROPS', WAVE6B_TOOL_SCHEMA_PROPS],
  ]) {
    for (const [toolName, props] of Object.entries(table)) {
      for (const [propName, propSchema] of Object.entries(props)) {
        assertSupportedKeywords(propSchema, `${tableName}.${toolName}.${propName}`);
      }
    }
  }

  // Quiet-call classification with observeAfter + focusQuery on the 5 tools
  assert.equal(isQuietCall('set_value', { elementId: 'uia:rt:1', value: 'ok', observeAfter: 'delta', focusQuery: 'ok' }), true);
  assert.equal(isQuietCall('scroll', { elementId: 'uia:rt:1', deltaY: 240, observeAfter: 'delta', focusQuery: 'row' }), true);
  assert.equal(isQuietCall('type_text', { text: 'hello', observeAfter: 'delta', focusQuery: 'edit' }), true);
  assert.equal(isQuietCall('move', { browserTab: 't1', elementId: 't1:4', observeAfter: 'delta', focusQuery: 'menu' }), true);
  assert.equal(isQuietCall('drag', { browserTab: 't1', fromElementId: 't1:1', toElementId: 't1:2', observeAfter: 'outline' }), true);

  results.observeAfterExpansion = { tools: newObserveTools, totalObserveAfterTools: newObserveTools.length + existingObserveTools.length };
}

// ============================================================================
// 6. Concise Descriptions & buildServerInstructions() <= 2,000 Chars Discipline
// ============================================================================
{
  const defaultInstr = buildServerInstructions({}, TOOL_NAMES);
  assert.ok(typeof defaultInstr === 'string' && defaultInstr.length > 0);
  assert.ok(defaultInstr.length <= 2000, `buildServerInstructions({}, TOOL_NAMES) must be <= 2000 chars, got ${defaultInstr.length}`);
  assert.doesNotMatch(defaultInstr, /\b(?:Win|Meta)\+/i, 'Must NEVER recommend Win+ or Meta+ shortcuts');
  assert.match(defaultInstr, /observeAfter:"delta"\|"outline"/);
  assert.match(defaultInstr, /finalObservation:"delta"\|"auto"\|"none"/);
  assert.match(defaultInstr, /bridge_wait_dialog.*Save As\/Open|bridge_wait_dialog.*dialogs/i);
  assert.match(defaultInstr, /elementId.*steps\[i\]\.arguments/);
  assert.match(defaultInstr, /snapshot.*screenshots.*accessibility_tree.*includeScreenshot/i);
  assert.match(defaultInstr, /Settings via desktop UI.*Start menu.*explorer\.exe ms-settings:/i);
  assert.match(defaultInstr, /Browser-first policy|browserTab/i);
  assert.match(defaultInstr, /Excel:/);
  assert.match(buildServerInstructions({ desktopTarget: 'quiet' }), /launch_app desktop:"current".*verify the saved file/);
  assert.doesNotMatch(buildServerInstructions({ desktopTarget: 'hyperv', hypervVm: 'test-vm' }), /Office edits/);
  assert.doesNotMatch(buildServerInstructions({ computerUseEnabled: false }), /Office edits/);
  assert.doesNotMatch(buildServerInstructions({}, ['keypress']), /Office edits/);

  const dtOnlyInstr = buildServerInstructions({ computerUseEnabled: true, browserEnabled: false });
  const brOnlyInstr = buildServerInstructions({ computerUseEnabled: false, browserEnabled: true });
  const lazyInstr = buildServerInstructions({ toolPreset: 'lazy' }, TOOL_NAMES, { managementOnly: true });
  for (const text of [dtOnlyInstr, brOnlyInstr, lazyInstr]) {
    assert.doesNotMatch(text, /\b(?:Win|Meta)\+/i);
  }
  assert.equal(browserRoutingInstructions({ computerUseEnabled: true, browserEnabled: false }), '');
  assert.equal(buildServerInstructions({ computerUseEnabled: false, browserEnabled: false }), undefined);

  // Concise detailLevel description preserved and tightened
  assert.match(TREE_DETAIL_LEVEL_CONCISE_DESC, /summary keeps only IDs, types, names and states/);
  assert.match(TREE_DETAIL_LEVEL_CONCISE_DESC, /\boutline\b/);
  assert.ok(TREE_DETAIL_LEVEL_CONCISE_DESC.length <= 120, `TREE_DETAIL_LEVEL_CONCISE_DESC should be <= 120 chars, got ${TREE_DETAIL_LEVEL_CONCISE_DESC.length}`);

  results.instructions = {
    fullChars: defaultInstr.length,
    desktopOnlyChars: dtOnlyInstr.length,
    browserOnlyChars: brOnlyInstr.length,
    lazyChars: lazyInstr.length,
    treeDetailConciseChars: TREE_DETAIL_LEVEL_CONCISE_DESC.length,
  };
}

// ============================================================================
// 7. Live Headless MCP Server Verification (All 6 Modes + Parity + Lean Prefix)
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
  let fullBytes = 0;
  let liteChars = 0;
  let desktopOnlyBytes = 0;
  let browserOnlyBytes = 0;

  await withServer({ WCU_TOOL_MODE: 'full', WCU_COMPUTER_USE_ENABLED: '1', WCU_BROWSER_ENABLED: '1' }, async (client, init) => {
    const { tools } = await client.request('tools/list');
    assert.equal(tools.length, 26);
    const json = JSON.stringify({ tools });
    fullChars = json.length;
    fullBytes = Buffer.byteLength(json, 'utf8');
    assert.ok(fullChars <= 43300, `full prefix must stay lean (<= 43300 chars), got ${fullChars}`);
    assert.ok(init.instructions.length <= 2000, `live full instructions must be <= 2000 chars, got ${init.instructions.length}`);
    assert.doesNotMatch(init.instructions, /\b(?:Win|Meta)\+/i);
    for (const tool of tools.filter(t => t.name !== `${PFX}tools`)) {
      const described = JSON.parse((await client.call(`${PFX}tools`, { operation: 'describe', names: [tool.name] })).content[0].text);
      assert.deepEqual(stripDescriptions(tool.inputSchema), stripDescriptions(described.inputSchema), `full describe parity failed for ${tool.name}`);
    }
  });

  await withServer({ WCU_TOOL_MODE: 'lite', WCU_COMPUTER_USE_ENABLED: '1', WCU_BROWSER_ENABLED: '1' }, async client => {
    const { tools } = await client.request('tools/list');
    assert.equal(tools.length, 12);
    liteChars = JSON.stringify({ tools }).length;
    assert.ok(liteChars < 25000, `lite prefix must stay < 25000 chars, got ${liteChars}`);
  });

  await withServer({ WCU_TOOL_MODE: 'lazy', WCU_COMPUTER_USE_ENABLED: '1', WCU_BROWSER_ENABLED: '1' }, async client => {
    const { tools } = await client.request('tools/list');
    assert.deepEqual(tools.map(t => t.name), [`${PFX}tools`]);
  });

  await withServer({ WCU_TOOL_MODE: 'full', WCU_COMPUTER_USE_ENABLED: '1', WCU_BROWSER_ENABLED: '0' }, async (client, init) => {
    const { tools } = await client.request('tools/list');
    assert.equal(tools.length, 26);
    desktopOnlyBytes = Buffer.byteLength(JSON.stringify({ tools }), 'utf8');
    assert.ok(fullBytes - desktopOnlyBytes >= 4000, `desktopOnly must save >= 4000 bytes vs full (full=${fullBytes}, desktopOnly=${desktopOnlyBytes})`);
    assert.doesNotMatch(init.instructions, /Browser-first policy|browserTab/i);
    for (const tool of tools.filter(t => t.name !== `${PFX}tools`)) {
      const described = JSON.parse((await client.call(`${PFX}tools`, { operation: 'describe', names: [tool.name] })).content[0].text);
      assert.deepEqual(stripDescriptions(tool.inputSchema), stripDescriptions(described.inputSchema), `desktopOnly describe parity failed for ${tool.name}`);
    }
  });

  await withServer({ WCU_TOOL_MODE: 'full', WCU_COMPUTER_USE_ENABLED: '0', WCU_BROWSER_ENABLED: '1' }, async client => {
    const { tools } = await client.request('tools/list');
    assert.equal(tools.length, 23);
    browserOnlyBytes = Buffer.byteLength(JSON.stringify({ tools }), 'utf8');
    for (const tool of tools.filter(t => t.name !== `${PFX}tools`)) {
      const described = JSON.parse((await client.call(`${PFX}tools`, { operation: 'describe', names: [tool.name] })).content[0].text);
      assert.deepEqual(stripDescriptions(tool.inputSchema), stripDescriptions(described.inputSchema), `browserOnly describe parity failed for ${tool.name}`);
    }
  });

  await withServer({ WCU_TOOL_MODE: 'full', WCU_COMPUTER_USE_ENABLED: '0', WCU_BROWSER_ENABLED: '0' }, async client => {
    const { tools } = await client.request('tools/list');
    assert.deepEqual(tools.map(t => t.name), [`${PFX}tools`]);
  });

  results.liveMcp = {
    counts: { full: 26, lite: 12, lazy: 1, browserOnly: 23, desktopOnly: 26, disabled: 1 },
    fullChars,
    fullBytes,
    liteChars,
    desktopOnlyBytes,
    desktopOnlyDropVsFullBytes: fullBytes - desktopOnlyBytes,
    browserOnlyBytes,
  };
}

console.log(JSON.stringify({ passed: true, suite: 'v7-iter6-w11-catalog-schemas', results }, null, 2));
