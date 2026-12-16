// Wave 5 Stage 2 Catalog Schema & Tool Contract Parity Suite:
// Verifies 26-tool / 12-lite / 1-lazy zero-increment redlines, desktop lossless
// screenshot crop-zoom (clip/zoom/clipSpace), move_window optional width/height,
// accessibility_tree/snapshot detailLevel 'outline', concise $artifact:<id> & #32770
// descriptions with token-bloat ceilings, and live MCP stdio + session-tools parity.
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TOOL_CATALOG,
  TOOL_NAMES,
  LITE_TOOL_NAMES,
  DESKTOP_ONLY_TOOLS,
  BROWSER_CAPABLE_TOOLS,
  DESKTOP_SHARED_PROPS,
  DESKTOP_EXTRA_PROPS,
  BROWSER_ONLY_SHARED_PROPS,
  BROWSER_ONLY_SCHEMA_PROPS,
  SCREENSHOT_CLIP_SPACES,
  SCREENSHOT_CROP_ZOOM_PROPS,
  MOVE_WINDOW_MIN_SIZE,
  MOVE_WINDOW_REQUIRED_PROPS,
  MOVE_WINDOW_SIZE_PROPS,
  TREE_DETAIL_LEVELS,
  DEFAULT_TREE_DETAIL_LEVEL,
  TREE_DETAIL_LEVEL_PROP,
  TREE_DETAIL_LEVEL_CONCISE_DESC,
  ARTIFACT_REF_PREFIX,
  ARTIFACT_REF_PATTERN,
  ARTIFACT_REF_RE,
  OS_DIALOG_CLASS_NAME,
  isArtifactRef,
  WAVE5_TOOL_SCHEMA_PROPS,
  WAVE5_TOOL_CONCISE_DESCRIPTIONS,
  WAVE5_DESKTOP_ONLY_CONCISE_DESCRIPTIONS,
  WAVE5_TOOL_FULL_DESCRIPTION_NOTES,
  applyWave5ToolSchema,
  pruneToolSchemaForComponents,
  isBrowserElementId,
  isQuietCall,
  isToolAvailableForComponents,
  toolAnnotations,
} from '../mcp/catalog.mjs';
import {
  ARTIFACT_REF_PREFIX as BRIDGE_ARTIFACT_REF_PREFIX,
  ARTIFACT_REF_RE as BRIDGE_ARTIFACT_REF_RE,
} from '../mcp/artifact-bridge.mjs';
import { sessionToolDefinitions } from '../mcp/session-tools.mjs';
import { McpTestClient } from './mcp-test-client.mjs';

const SERVER_PATH = fileURLToPath(new URL('../mcp/server.mjs', import.meta.url));
const PFX = 'windows_computer_use_';

// Mirror of server.mjs validateArguments rules for schema contract checks.
function validateAgainstSchema(schema, value, location = 'arguments') {
  const fail = msg => { throw new Error(`INVALID_ARGUMENTS: ${location} ${msg}`); };
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('must be an object');
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(schema.properties, key)) fail(`has unknown property '${key}'`);
    }
    for (const key of schema.required || []) {
      if (!Object.hasOwn(value, key)) fail(`requires '${key}'`);
    }
    const out = {};
    for (const [key, child] of Object.entries(schema.properties)) {
      if (Object.hasOwn(value, key)) out[key] = validateAgainstSchema(child, value[key], `${location}.${key}`);
      else if (Object.hasOwn(child, 'default')) out[key] = child.default;
    }
    return out;
  }
  if (schema.type === 'integer' ? !Number.isSafeInteger(value) : typeof value !== schema.type) {
    fail(`must be ${schema.type}`);
  }
  if (schema.enum && !schema.enum.includes(value)) fail(`must be one of ${schema.enum.join(', ')}`);
  if (schema.minimum !== undefined && value < schema.minimum) fail(`must be >= ${schema.minimum}`);
  if (schema.maximum !== undefined && value > schema.maximum) fail(`must be <= ${schema.maximum}`);
  return value;
}

const stripDescriptions = value => Array.isArray(value)
  ? value.map(stripDescriptions)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'description').map(([k, v]) => [k, stripDescriptions(v)]))
    : value;

// ============================================================================
// 1. Absolute Zero-Increment Tool Count & Immutability Redlines
// ============================================================================
assert.equal(TOOL_CATALOG.length, 26, 'TOOL_CATALOG must stay strictly 26');
assert.equal(TOOL_NAMES.length, 26, 'TOOL_NAMES.length must stay strictly 26');
assert.equal(new Set(TOOL_NAMES).size, 26, 'TOOL_NAMES must contain 26 unique entries');
assert.equal(LITE_TOOL_NAMES.length, 12, 'LITE_TOOL_NAMES.length must stay strictly 12');
assert.equal(DESKTOP_ONLY_TOOLS.size, 3, 'DESKTOP_ONLY_TOOLS must stay strictly 3');
assert.deepEqual([...DESKTOP_ONLY_TOOLS].sort(), ['launch_app', 'move_window', 'ocr']);
assert.equal(BROWSER_CAPABLE_TOOLS.size, 22, 'BROWSER_CAPABLE_TOOLS must stay strictly 22');
assert.equal(Object.isFrozen(TOOL_CATALOG), true);
assert.equal(Object.isFrozen(BROWSER_ONLY_SHARED_PROPS), true);
assert.equal(Object.isFrozen(BROWSER_ONLY_SCHEMA_PROPS), true);
assert.equal(Object.isFrozen(SCREENSHOT_CLIP_SPACES), true);
assert.equal(Object.isFrozen(SCREENSHOT_CROP_ZOOM_PROPS), true);
assert.equal(Object.isFrozen(MOVE_WINDOW_SIZE_PROPS), true);
assert.equal(Object.isFrozen(TREE_DETAIL_LEVELS), true);
assert.equal(Object.isFrozen(TREE_DETAIL_LEVEL_PROP), true);
assert.equal(Object.isFrozen(WAVE5_TOOL_SCHEMA_PROPS), true);
assert.equal(Object.isFrozen(WAVE5_TOOL_CONCISE_DESCRIPTIONS), true);
assert.equal(Object.isFrozen(WAVE5_DESKTOP_ONLY_CONCISE_DESCRIPTIONS), true);
assert.equal(Object.isFrozen(WAVE5_TOOL_FULL_DESCRIPTION_NOTES), true);

// ============================================================================
// 2. Update 1: Desktop screenshot lossless clip, zoom & clipSpace
// ============================================================================
assert.ok(Array.isArray(BROWSER_ONLY_SCHEMA_PROPS.screenshot), 'BROWSER_ONLY_SCHEMA_PROPS.screenshot must be defined');
assert.equal(BROWSER_ONLY_SCHEMA_PROPS.screenshot.includes('clip'), false, 'clip must NOT be browser-only');
assert.equal(BROWSER_ONLY_SCHEMA_PROPS.screenshot.includes('zoom'), false, 'zoom must NOT be browser-only');
assert.equal(BROWSER_ONLY_SCHEMA_PROPS.screenshot.length, 0);
assert.ok(DESKTOP_EXTRA_PROPS.screenshot.includes('scope'), 'scope remains desktop-only');
assert.ok(DESKTOP_EXTRA_PROPS.screenshot.includes('clipSpace'), 'clipSpace must be desktop-only for browser-only pruning');

assert.deepEqual(SCREENSHOT_CLIP_SPACES, ['window', 'screen']);
assert.equal(SCREENSHOT_CROP_ZOOM_PROPS.clipSpace.type, 'string');
assert.deepEqual(SCREENSHOT_CROP_ZOOM_PROPS.clipSpace.enum, ['window', 'screen']);
assert.match(SCREENSHOT_CROP_ZOOM_PROPS.clipSpace.description, /screen = bounds\.origin \+ img \/ imageScale/);
assert.match(SCREENSHOT_CROP_ZOOM_PROPS.clip.description, /screen = bounds\.origin \+ img \/ imageScale/);
assert.match(SCREENSHOT_CROP_ZOOM_PROPS.zoom.description, /screen = bounds\.origin \+ img \/ imageScale/);
assert.deepEqual(SCREENSHOT_CROP_ZOOM_PROPS.clip.required, ['x', 'y', 'width', 'height']);
assert.equal(SCREENSHOT_CROP_ZOOM_PROPS.clip.additionalProperties, false);
assert.equal(SCREENSHOT_CROP_ZOOM_PROPS.clip.properties.width.minimum, 4);
assert.equal(SCREENSHOT_CROP_ZOOM_PROPS.clip.properties.height.minimum, 4);
assert.equal(SCREENSHOT_CROP_ZOOM_PROPS.zoom.type, 'number');
assert.equal(SCREENSHOT_CROP_ZOOM_PROPS.zoom.minimum, 1);
assert.equal(SCREENSHOT_CROP_ZOOM_PROPS.zoom.maximum, 4);

const baseScreenshotSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    windowTitle: { type: 'string' },
    nativeWindowHandle: { type: 'integer', minimum: 1 },
    activate: { type: 'boolean', default: false },
    browserTab: { type: 'string' },
    scope: { type: 'string', enum: ['active_window', 'desktop'], default: 'active_window' },
    maxWidth: { type: 'integer', minimum: 0, maximum: 7680, default: 1600 },
  },
};
const w5ScreenshotSchema = applyWave5ToolSchema(baseScreenshotSchema, 'screenshot');
assert.equal(baseScreenshotSchema.properties.clipSpace, undefined, 'applyWave5ToolSchema must not mutate original schema');
assert.ok(w5ScreenshotSchema.properties.clip && w5ScreenshotSchema.properties.zoom && w5ScreenshotSchema.properties.clipSpace);

// Validate screenshot args against merged schema
const validWinClip = validateAgainstSchema(w5ScreenshotSchema, {
  windowTitle: 'Fixture',
  clip: { x: 24, y: 120, width: 180, height: 110 },
  clipSpace: 'window',
  zoom: 2,
});
assert.equal(validWinClip.clipSpace, 'window');
assert.equal(validWinClip.zoom, 2);
const validScreenClip = validateAgainstSchema(w5ScreenshotSchema, {
  clip: { x: -1200, y: 40, width: 320, height: 240 },
  clipSpace: 'screen',
  zoom: 4,
});
assert.equal(validScreenClip.clipSpace, 'screen');
assert.throws(() => validateAgainstSchema(w5ScreenshotSchema, { clipSpace: 'viewport' }), /must be one of window, screen/);
assert.throws(() => validateAgainstSchema(w5ScreenshotSchema, { zoom: 5 }), /must be <= 4/);
assert.throws(() => validateAgainstSchema(w5ScreenshotSchema, { zoom: 0.5 }), /must be >= 1/);
assert.throws(() => validateAgainstSchema(w5ScreenshotSchema, { clip: { x: 0, y: 0, width: 3, height: 10 } }), /must be >= 4/);

// Component pruning across (T,T), (T,F), (F,T)
const shotTT = pruneToolSchemaForComponents(w5ScreenshotSchema, 'screenshot', { computerUseEnabled: true, browserEnabled: true });
assert.ok(shotTT.properties.clip && shotTT.properties.zoom && shotTT.properties.clipSpace && shotTT.properties.scope && shotTT.properties.browserTab);

const shotDesktopOnly = pruneToolSchemaForComponents(w5ScreenshotSchema, 'screenshot', { computerUseEnabled: true, browserEnabled: false });
assert.equal(shotDesktopOnly.properties.browserTab, undefined, 'desktop-only screenshot must drop browserTab');
assert.ok(shotDesktopOnly.properties.clip, 'desktop-only screenshot must keep clip');
assert.ok(shotDesktopOnly.properties.zoom, 'desktop-only screenshot must keep zoom');
assert.ok(shotDesktopOnly.properties.clipSpace, 'desktop-only screenshot must keep clipSpace');
assert.ok(shotDesktopOnly.properties.scope, 'desktop-only screenshot must keep scope');

const shotBrowserOnly = pruneToolSchemaForComponents(w5ScreenshotSchema, 'screenshot', { computerUseEnabled: false, browserEnabled: true });
assert.ok(shotBrowserOnly.properties.browserTab, 'browser-only screenshot must keep browserTab');
assert.ok(shotBrowserOnly.properties.clip, 'browser-only screenshot must keep clip');
assert.ok(shotBrowserOnly.properties.zoom, 'browser-only screenshot must keep zoom');
assert.equal(shotBrowserOnly.properties.scope, undefined, 'browser-only screenshot must drop scope');
assert.equal(shotBrowserOnly.properties.clipSpace, undefined, 'browser-only screenshot must drop desktop-only clipSpace');
assert.equal(shotBrowserOnly.properties.windowTitle, undefined, 'browser-only screenshot must drop desktop shared props');

// Regression: other browser-only schema props still prune cleanly in desktop-only mode
for (const [toolName, browserOnlyKeys] of [
  ['set_value', ['matchBy']],
  ['click', ['expectDialog']],
  ['batch', ['recipe']],
  ['tools', ['taskId', 'browserId', 'tabs']],
]) {
  const sample = {
    type: 'object',
    properties: {
      keep: { type: 'string' },
      browserTab: { type: 'string' },
      expectRow: { type: 'string' },
      viewportFingerprint: { type: 'string' },
      ...Object.fromEntries(browserOnlyKeys.map(k => [k, { type: 'string' }])),
    },
  };
  const pruned = pruneToolSchemaForComponents(sample, toolName, { computerUseEnabled: true, browserEnabled: false });
  assert.ok(pruned.properties.keep, `${toolName} keeps non-browser props`);
  for (const key of [...BROWSER_ONLY_SHARED_PROPS, ...browserOnlyKeys]) {
    assert.equal(pruned.properties[key], undefined, `${toolName} desktop-only must strip ${key}`);
  }
}
{
  const clickDesktop = pruneToolSchemaForComponents(
    { type: 'object', properties: { modifiers: { type: 'array' }, expectDialog: { type: 'object' } } },
    'click',
    { computerUseEnabled: true, browserEnabled: false },
  );
  assert.ok(clickDesktop.properties.modifiers, 'click desktop-only keeps modifiers for Ctrl/Shift/Alt desktop selection');
  assert.equal(clickDesktop.properties.expectDialog, undefined, 'click desktop-only still strips expectDialog');
}

assert.equal(isQuietCall('screenshot', { clip: { x: 0, y: 0, width: 100, height: 100 }, clipSpace: 'window', zoom: 2 }), true);
assert.equal(isQuietCall('screenshot', { clip: { x: 0, y: 0, width: 100, height: 100 }, clipSpace: 'window', zoom: 2, activate: true }), false);

// ============================================================================
// 3. Update 2: move_window optional width & height (>= 100)
// ============================================================================
assert.equal(MOVE_WINDOW_MIN_SIZE, 100);
assert.deepEqual(MOVE_WINDOW_REQUIRED_PROPS, ['x', 'y']);
assert.equal(MOVE_WINDOW_SIZE_PROPS.width.type, 'integer');
assert.equal(MOVE_WINDOW_SIZE_PROPS.width.minimum, 100);
assert.equal(MOVE_WINDOW_SIZE_PROPS.height.type, 'integer');
assert.equal(MOVE_WINDOW_SIZE_PROPS.height.minimum, 100);

const baseMoveWindowSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['x', 'y'],
  properties: {
    windowTitle: { type: 'string' },
    nativeWindowHandle: { type: 'integer', minimum: 1 },
    activate: { type: 'boolean', default: false },
    x: { type: 'integer' },
    y: { type: 'integer' },
  },
};
const w5MoveWindowSchema = applyWave5ToolSchema(baseMoveWindowSchema, 'move_window');
assert.equal(baseMoveWindowSchema.properties.width, undefined, 'must not mutate base move_window schema');
assert.deepEqual(w5MoveWindowSchema.required, ['x', 'y'], 'x/y remain required; width/height stay optional');
assert.ok(w5MoveWindowSchema.properties.width && w5MoveWindowSchema.properties.height);

// Backward-compatible move-only call & new resize calls
assert.deepEqual(validateAgainstSchema(w5MoveWindowSchema, { x: 0, y: 0 }), { activate: false, x: 0, y: 0 });
assert.deepEqual(validateAgainstSchema(w5MoveWindowSchema, { x: -1920, y: 0, width: 960, height: 1040 }), {
  activate: false, x: -1920, y: 0, width: 960, height: 1040,
});
assert.deepEqual(validateAgainstSchema(w5MoveWindowSchema, { x: 50, y: 50, width: 100 }), {
  activate: false, x: 50, y: 50, width: 100,
});
assert.throws(() => validateAgainstSchema(w5MoveWindowSchema, { x: 0, y: 0, width: 99 }), /must be >= 100/);
assert.throws(() => validateAgainstSchema(w5MoveWindowSchema, { x: 0, y: 0, height: 99 }), /must be >= 100/);
assert.throws(() => validateAgainstSchema(w5MoveWindowSchema, { x: 0, y: 0, width: 120.5 }), /must be integer/);
assert.throws(() => validateAgainstSchema(w5MoveWindowSchema, { width: 800, height: 600 }), /requires 'x'/);

const moveDesktopOnly = pruneToolSchemaForComponents(w5MoveWindowSchema, 'move_window', { computerUseEnabled: true, browserEnabled: false });
assert.deepEqual(moveDesktopOnly.required, ['x', 'y']);
assert.ok(moveDesktopOnly.properties.width && moveDesktopOnly.properties.height);
assert.equal(isToolAvailableForComponents('move_window', { computerUseEnabled: true, browserEnabled: false }), true);
assert.equal(isToolAvailableForComponents('move_window', { computerUseEnabled: false, browserEnabled: true }), false);
assert.equal(isQuietCall('move_window', { x: 0, y: 0, width: 960, height: 1040 }), false);

// ============================================================================
// 4. Update 3: accessibility_tree & snapshot detailLevel extends with 'outline'
// ============================================================================
assert.deepEqual(TREE_DETAIL_LEVELS, ['outline', 'summary', 'compact', 'full']);
assert.equal(DEFAULT_TREE_DETAIL_LEVEL, 'compact');
assert.equal(TREE_DETAIL_LEVEL_PROP.type, 'string');
assert.deepEqual(TREE_DETAIL_LEVEL_PROP.enum, ['outline', 'summary', 'compact', 'full']);
assert.equal(TREE_DETAIL_LEVEL_PROP.default, 'compact');
assert.match(TREE_DETAIL_LEVEL_CONCISE_DESC, /summary keeps only IDs, types, names and states/, 'must preserve tool-context.mjs contract');
assert.match(TREE_DETAIL_LEVEL_CONCISE_DESC, /\boutline\b/);

const baseTreeSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    browserTab: { type: 'string' },
    detailLevel: { type: 'string', enum: ['summary', 'compact', 'full'], default: 'compact' },
  },
};
for (const toolName of ['accessibility_tree', 'snapshot']) {
  const merged = applyWave5ToolSchema(baseTreeSchema, toolName);
  assert.deepEqual(merged.properties.detailLevel.enum, ['outline', 'summary', 'compact', 'full']);
  assert.equal(merged.properties.detailLevel.default, 'compact');
  assert.equal(validateAgainstSchema(merged, {}).detailLevel, 'compact', `${toolName} default detailLevel stays compact`);
  assert.equal(validateAgainstSchema(merged, { detailLevel: 'outline' }).detailLevel, 'outline');
  assert.throws(() => validateAgainstSchema(merged, { detailLevel: 'minimal' }), /must be one of outline, summary, compact, full/);

  const desktopOnly = pruneToolSchemaForComponents(merged, toolName, { computerUseEnabled: true, browserEnabled: false });
  assert.equal(desktopOnly.properties.browserTab, undefined);
  assert.deepEqual(desktopOnly.properties.detailLevel.enum, ['outline', 'summary', 'compact', 'full']);

  const browserOnly = pruneToolSchemaForComponents(merged, toolName, { computerUseEnabled: false, browserEnabled: true });
  assert.ok(browserOnly.properties.browserTab);
  assert.equal(browserOnly.properties.detailLevel, undefined, 'detailLevel remains in DESKTOP_SHARED_PROPS');
  assert.equal(isQuietCall(toolName, { detailLevel: 'outline' }), true);
}

// element_info must NOT inherit 'outline'
const elementInfoSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    detailLevel: { type: 'string', enum: ['compact', 'full'], default: 'compact' },
  },
};
assert.equal(applyWave5ToolSchema(elementInfoSchema, 'element_info'), elementInfoSchema);
assert.equal(elementInfoSchema.properties.detailLevel.enum.includes('outline'), false);
assert.ok(DESKTOP_SHARED_PROPS.has('detailLevel'));

// ============================================================================
// 5. Update 4: Cross-lane $artifact:<id> & #32770 descriptions + Token budget
// ============================================================================
assert.equal(ARTIFACT_REF_PREFIX, BRIDGE_ARTIFACT_REF_PREFIX);
assert.equal(ARTIFACT_REF_RE.source, BRIDGE_ARTIFACT_REF_RE.source);
assert.equal(new RegExp(ARTIFACT_REF_PATTERN).source, ARTIFACT_REF_RE.source);
assert.equal(OS_DIALOG_CLASS_NAME, '#32770');

assert.equal(isArtifactRef('$artifact:art_0123abcd'), true);
assert.equal(isArtifactRef('  $artifact:art_deadbeef  '), true);
assert.equal(isArtifactRef('$artifact:art_123'), false);
assert.equal(isArtifactRef('$artifact:art_0123ABCD'), false);
assert.equal(isArtifactRef('art_0123abcd'), false);
assert.equal(isArtifactRef('$artifact:../secret.txt'), false);
assert.equal(isArtifactRef(''), false);
assert.equal(isArtifactRef(null), false);
assert.equal(isBrowserElementId('$artifact:art_0123abcd'), false);

const toolNameSet = new Set(TOOL_NAMES);
for (const [label, map] of [
  ['WAVE5_TOOL_CONCISE_DESCRIPTIONS', WAVE5_TOOL_CONCISE_DESCRIPTIONS],
  ['WAVE5_DESKTOP_ONLY_CONCISE_DESCRIPTIONS', WAVE5_DESKTOP_ONLY_CONCISE_DESCRIPTIONS],
  ['WAVE5_TOOL_FULL_DESCRIPTION_NOTES', WAVE5_TOOL_FULL_DESCRIPTION_NOTES],
]) {
  for (const key of Object.keys(map)) {
    assert.ok(toolNameSet.has(key), `${label} key '${key}' must exist in TOOL_NAMES`);
  }
}

assert.match(WAVE5_TOOL_CONCISE_DESCRIPTIONS.screenshot, /clip\/zoom.*1\.\.4/);
assert.match(WAVE5_TOOL_CONCISE_DESCRIPTIONS.screenshot, /clipSpace/);
assert.match(WAVE5_TOOL_CONCISE_DESCRIPTIONS.screenshot, /screen = bounds\.origin \+ img \/ imageScale/);
assert.match(WAVE5_TOOL_CONCISE_DESCRIPTIONS.move_window, /width\/height >= 100/);
assert.match(WAVE5_TOOL_CONCISE_DESCRIPTIONS.snapshot, /outline/);
assert.match(WAVE5_TOOL_CONCISE_DESCRIPTIONS.accessibility_tree, /outline/);
assert.match(WAVE5_TOOL_CONCISE_DESCRIPTIONS.set_value, /\$artifact:<id>/);
assert.match(WAVE5_TOOL_CONCISE_DESCRIPTIONS.set_value, /#32770/);
assert.match(WAVE5_TOOL_CONCISE_DESCRIPTIONS.type_text, /\$artifact:<id>/);
assert.match(WAVE5_TOOL_CONCISE_DESCRIPTIONS.type_text, /#32770/);
assert.match(WAVE5_TOOL_CONCISE_DESCRIPTIONS.launch_app, /\$artifact:<id>/);
assert.match(WAVE5_TOOL_CONCISE_DESCRIPTIONS.list_windows, /#32770/);
assert.match(WAVE5_TOOL_CONCISE_DESCRIPTIONS.list_windows, /pinned/i);

// Strict description length budget to prevent token bloat
let totalConciseChars = 0;
for (const [name, desc] of Object.entries(WAVE5_TOOL_CONCISE_DESCRIPTIONS)) {
  assert.ok(desc.length <= 200, `Concise description for ${name} exceeds 200 chars (${desc.length})`);
  totalConciseChars += desc.length;
}
assert.ok(totalConciseChars <= 1300, `Combined Wave 5 concise descriptions too long (${totalConciseChars})`);

for (const [name, desc] of Object.entries(WAVE5_DESKTOP_ONLY_CONCISE_DESCRIPTIONS)) {
  assert.ok(desc.length <= 180, `Desktop-only description for ${name} exceeds 180 chars (${desc.length})`);
  assert.doesNotMatch(desc, /browserTab|browserLane|new-tab|<tab>:address|page IDs/i, `Desktop-only ${name} must not leak browser jargon`);
}

// ============================================================================
// 6. Session-Tools & Live MCP Stdio Contract Verification
// ============================================================================
const sessionSampleTools = [
  { name: `mcp__wincu__${PFX}screenshot`, parameters: w5ScreenshotSchema },
  { name: `mcp__wincu__${PFX}move_window`, parameters: w5MoveWindowSchema },
  { name: `mcp__wincu__${PFX}accessibility_tree`, parameters: applyWave5ToolSchema(baseTreeSchema, 'accessibility_tree') },
];

const sessionDesktopOnly = sessionToolDefinitions(sessionSampleTools, { computerUse: true, browser: false });
assert.equal(sessionDesktopOnly.length, 3);
const sessShotDesktop = sessionDesktopOnly.find(t => t.name.endsWith('_screenshot'));
assert.ok(sessShotDesktop.parameters.properties.clip && sessShotDesktop.parameters.properties.zoom && sessShotDesktop.parameters.properties.clipSpace);
assert.equal(sessShotDesktop.parameters.properties.browserTab, undefined);
const sessTreeDesktop = sessionDesktopOnly.find(t => t.name.endsWith('_accessibility_tree'));
assert.deepEqual(sessTreeDesktop.parameters.properties.detailLevel.enum, ['outline', 'summary', 'compact', 'full']);

const sessionBrowserOnly = sessionToolDefinitions(sessionSampleTools, { computerUse: false, browser: true });
assert.equal(sessionBrowserOnly.length, 2, 'move_window omitted in browser-only session');
const sessShotBrowser = sessionBrowserOnly.find(t => t.name.endsWith('_screenshot'));
assert.ok(sessShotBrowser.parameters.properties.clip && sessShotBrowser.parameters.properties.zoom && sessShotBrowser.parameters.properties.browserTab);
assert.equal(sessShotBrowser.parameters.properties.clipSpace, undefined);
assert.equal(sessShotBrowser.parameters.properties.scope, undefined);

const withServer = async (extraEnv, fn) => {
  const env = { ...process.env, NODE_ENV: 'test', WCU_TEST_NO_TAKEOVER: '1', ...extraEnv };
  delete env.WCU_ENABLED_TOOLS;
  const client = new McpTestClient(process.execPath, [path.resolve(SERVER_PATH)], { env });
  try {
    await client.init();
    await fn(client);
  } finally {
    client.close();
  }
};

// Live desktop-only server: screenshot MUST retain clip & zoom immediately via pruneToolSchemaForComponents
await withServer({ WCU_COMPUTER_USE_ENABLED: '1', WCU_BROWSER_ENABLED: '0', WCU_TOOL_MODE: 'full' }, async client => {
  const listed = (await client.request('tools/list')).tools;
  assert.equal(listed.length, 26);
  const shot = listed.find(t => t.name === `${PFX}screenshot`);
  assert.ok(shot.inputSchema.properties.clip, 'Live desktop-only screenshot must expose clip');
  assert.ok(shot.inputSchema.properties.zoom, 'Live desktop-only screenshot must expose zoom');
  assert.deepEqual(shot.inputSchema.properties.clipSpace?.enum, SCREENSHOT_CLIP_SPACES, 'Live desktop-only screenshot must expose clipSpace enum');
  assert.equal(shot.inputSchema.properties.browserTab, undefined, 'Live desktop-only screenshot must omit browserTab');
  for (const treeTool of ['accessibility_tree', 'snapshot']) {
    const schema = listed.find(t => t.name === `${PFX}${treeTool}`).inputSchema;
    assert.deepEqual(schema.properties.detailLevel.enum, TREE_DETAIL_LEVELS, `Live ${treeTool} detailLevel must match TREE_DETAIL_LEVELS`);
    assert.equal(schema.properties.detailLevel.default, DEFAULT_TREE_DETAIL_LEVEL);
  }
  assert.deepEqual(
    listed.find(t => t.name === `${PFX}element_info`).inputSchema.properties.detailLevel.enum,
    ['compact', 'full'],
    'Live element_info detailLevel must stay compact/full',
  );
  assert.equal(listed.find(t => t.name === `${PFX}element_info`).inputSchema.properties.browserTab, undefined, 'Live desktop-only element_info must omit browserTab');
  const described = JSON.parse((await client.call(`${PFX}tools`, { operation: 'describe', names: ['screenshot'] })).content[0].text);
  assert.deepEqual(stripDescriptions(shot.inputSchema), stripDescriptions(described.inputSchema));
  assert.equal(listed.find(t => t.name === `${PFX}set_value`).inputSchema.properties.matchBy, undefined);
  assert.ok(listed.find(t => t.name === `${PFX}click`).inputSchema.properties.modifiers, 'Live desktop-only click keeps modifiers');
  assert.equal(listed.find(t => t.name === `${PFX}click`).inputSchema.properties.expectDialog, undefined);
  assert.equal(listed.find(t => t.name === `${PFX}batch`).inputSchema.properties.recipe, undefined);
  const toolsSchema = listed.find(t => t.name === `${PFX}tools`).inputSchema.properties;
  assert.equal(toolsSchema.taskId, undefined);
  assert.equal(toolsSchema.browserId, undefined);
  assert.equal(toolsSchema.tabs, undefined);
  for (const tool of listed) {
    assert.deepEqual(tool.annotations, toolAnnotations(tool.name));
  }
});

// Live browser-only server: screenshot retains clip & zoom and hides desktop-only tools
await withServer({ WCU_COMPUTER_USE_ENABLED: '0', WCU_BROWSER_ENABLED: '1', WCU_TOOL_MODE: 'full' }, async client => {
  const listed = (await client.request('tools/list')).tools;
  assert.equal(listed.length, 23);
  const shot = listed.find(t => t.name === `${PFX}screenshot`);
  assert.ok(shot.inputSchema.properties.clip && shot.inputSchema.properties.zoom && shot.inputSchema.properties.browserTab);
  assert.equal(shot.inputSchema.properties.scope, undefined);
  assert.equal(shot.inputSchema.properties.clipSpace, undefined);
  assert.ok(listed.find(t => t.name === `${PFX}element_info`).inputSchema.properties.browserTab, 'Live browser-only element_info must expose browserTab');
});

// Live lazy & lite tool count redlines
await withServer({ WCU_TOOL_MODE: 'lazy' }, async client => {
  const listed = (await client.request('tools/list')).tools;
  assert.deepEqual(listed.map(t => t.name), [`${PFX}tools`]);
});
await withServer({ WCU_TOOL_MODE: 'lite' }, async client => {
  const listed = (await client.request('tools/list')).tools;
  assert.equal(listed.length, 12);
});

console.log(JSON.stringify({
  passed: true,
  tools: TOOL_NAMES.length,
  lite: LITE_TOOL_NAMES.length,
  lazy: 1,
  desktopScreenshotCropZoomUnlocked: true,
  clipSpaceContract: SCREENSHOT_CLIP_SPACES,
  moveWindowResizeContract: { required: MOVE_WINDOW_REQUIRED_PROPS, minSize: MOVE_WINDOW_MIN_SIZE },
  treeDetailLevels: TREE_DETAIL_LEVELS,
  defaultTreeDetailLevel: DEFAULT_TREE_DETAIL_LEVEL,
  conciseDescriptionsCount: Object.keys(WAVE5_TOOL_CONCISE_DESCRIPTIONS).length,
  totalConciseChars,
  liveMcpParity: true,
}));
