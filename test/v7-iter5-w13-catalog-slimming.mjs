// Iteration 5 W13 Catalog Slimming, Settings-Schema PSL Cold-Start Decoupling &
// desktopOnly Schema Pruning Verification Suite (strictly headless, zero GUI windows).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
  BROWSER_ONLY_SCHEMA_PROPS,
  BROWSER_SIGNIN_MODES,
  BROWSER_SIGNIN_MATCH_MODES,
  BROWSER_SIGNIN_ISOLATIONS,
  MAX_SIGNIN_SITES,
  MAX_SIGNIN_SITE_LENGTH,
  EXPECT_EFFECT_KINDS,
  BROWSER_ONLY_EXPECT_EFFECT_KINDS,
  EXPECT_EFFECT_PROP,
  WAIT_FOR_CONDITIONS,
  DESKTOP_ONLY_WAIT_FOR_CONDITIONS,
  BROWSER_ONLY_WAIT_FOR_CONDITIONS,
  WAIT_FOR_CONDITION_PROP,
  BATCH_PARALLEL_PROP,
  BROWSER_ONLY_BATCH_STEP_PROPS,
  BROWSER_ONLY_TEST_CASE_OPERATIONS,
  BROWSER_ONLY_TEST_CASE_PROPS,
  DESKTOP_ONLY_TOOLS_OPERATIONS,
  BROWSER_ONLY_TOOLS_OPERATIONS,
  TOOLS_OPERATIONS,
  TOOLS_OPERATION_PROP,
  TOOLS_SCHEMA_PROPS,
  PRECONDITION_PROP,
  TEST_CASE_SCHEMA,
  TREE_DELTA_BASE_PROP,
  WAVE6B_TOOL_SCHEMA_PROPS,
  applyWave6BToolSchema,
  isToolAvailableForComponents,
  pruneToolSchemaForComponents,
} from '../mcp/catalog.mjs';
import {
  SETTINGS_SCHEMA,
  DEFAULT_SETTINGS,
  validateSetting,
} from '../mcp/settings-schema.mjs';
import {
  buildServerInstructions,
  browserRoutingInstructions,
  enabledToolsForSettings,
  normalizeSettings,
  repairStaleSettings,
} from '../mcp/settings.mjs';
import {
  getPublicSuffix,
  getRegistrableDomain,
  isPublicSuffix,
  isPublicSuffixListLoaded,
  normalizeSignInSite,
  normalizeSignInSites,
  repairSignInSites,
  parseSignInSitesInput,
  parseSignInSitesEnv,
  matchSignInSite,
  isUrlAllowedInSiteScope,
  shouldBlockSubresourceInSiteScope,
  isUrlAllowedInSharedAllowlist,
  shouldBlockSubresourceInSharedAllowlist,
  effectiveSignInPolicy,
  effectiveSignInPolicyKey,
  isSignInPolicyTightening,
  safeDisplayOrigin,
  safeDisplayHost,
  allowlistSharedProfileDirName,
  siteProfileDirName,
} from '../mcp/browser-signin-policy.mjs';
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
// 1. I5-R4 Rank 4: settings-schema.mjs PSL Cold-Start Decoupling + Policy Parity
// ============================================================================
{
  const catalogGraph = await collectTransitiveStaticImports('catalog.mjs');
  assert.deepEqual(catalogGraph.direct, [], 'mcp/catalog.mjs must have ZERO local static imports');

  const schemaGraph = await collectTransitiveStaticImports('settings-schema.mjs');
  assert.equal(
    schemaGraph.transitive.has('public-suffix-list.mjs'),
    false,
    `settings-schema.mjs must NOT statically import public-suffix-list.mjs (chain: ${schemaGraph.transitive.get('public-suffix-list.mjs')?.join(' -> ')})`,
  );
  assert.equal(
    schemaGraph.transitive.has('browser-signin-policy.mjs'),
    false,
    `settings-schema.mjs must NOT statically import browser-signin-policy.mjs (chain: ${schemaGraph.transitive.get('browser-signin-policy.mjs')?.join(' -> ')})`,
  );

  const policyGraph = await collectTransitiveStaticImports('browser-signin-policy.mjs');
  assert.equal(
    policyGraph.transitive.has('public-suffix-list.mjs'),
    false,
    'browser-signin-policy.mjs must lazy-load public-suffix-list.mjs rather than statically importing it',
  );

  const settingsGraph = await collectTransitiveStaticImports('settings.mjs');
  assert.equal(
    settingsGraph.transitive.has('public-suffix-list.mjs'),
    false,
    'settings.mjs static transitive import graph must have ZERO public-suffix-list.mjs',
  );

  // R3 P1-8: Zero createRequire / require(esm) in browser-signin-policy.mjs (Node >=22.0 compatible)
  const signInPolicySrc = await readFile(path.join(MCP_DIR, 'browser-signin-policy.mjs'), 'utf8');
  assert.equal(signInPolicySrc.includes('createRequire'), false, 'browser-signin-policy.mjs must NOT use createRequire (Node 22.0-22.11 throws ERR_REQUIRE_ESM)');
  assert.doesNotMatch(stripComments(signInPolicySrc), /\brequire\s*\(/, 'browser-signin-policy.mjs must NOT call require()');

  // Runtime cold-start & Node 22.0-22.11 compatibility check (--no-experimental-require-module):
  // importing settings-schema.mjs + settings.mjs + browser-signin-policy.mjs and calling
  // normalizeSettings({}) must NOT read/compile public-suffix-list.mjs; only calling a
  // PSL/domain helper lazily reads & parses it on demand with ZERO require(esm).
  const coldCheckScript = `
    import { createRequire } from 'node:module';
    import { SETTINGS_SCHEMA } from './mcp/settings-schema.mjs';
    import { normalizeSettings } from './mcp/settings.mjs';
    import { isPublicSuffix, isPublicSuffixListLoaded, getPublicSuffix, getRegistrableDomain } from './mcp/browser-signin-policy.mjs';
    const req = createRequire(import.meta.url);
    const hasPslInCjsCache = () => Object.keys(req.cache).some(k => k.endsWith('public-suffix-list.mjs'));
    const d = normalizeSettings({});
    const loadedBeforeDomain = isPublicSuffixListLoaded();
    const localhostHit = isPublicSuffix('app.localhost');
    const loadedAfterLocalhost = isPublicSuffixListLoaded();
    const hit = isPublicSuffix('duckdns.org');
    const loadedAfterDomain = isPublicSuffixListLoaded();
    const suffix = getPublicSuffix('a.duckdns.org');
    const reg = getRegistrableDomain('a.duckdns.org');
    console.log(JSON.stringify({
      keys: Object.keys(SETTINGS_SCHEMA).length,
      sites: d.browserSignInSites.length,
      loadedBeforeDomain,
      localhostHit,
      loadedAfterLocalhost,
      hit,
      loadedAfterDomain,
      suffix,
      reg,
      cjsCacheHasPsl: hasPslInCjsCache(),
    }));
  `;
  const coldOut = execFileSync(process.execPath, ['--no-experimental-require-module', '--input-type=module', '-e', coldCheckScript], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  const coldParsed = JSON.parse(coldOut.trim());
  assert.equal(coldParsed.keys, Object.keys(SETTINGS_SCHEMA).length);
  assert.equal(coldParsed.sites, 0);
  assert.equal(coldParsed.loadedBeforeDomain, false, 'Cold-start normalizeSettings({}) must NOT load public-suffix-list.mjs');
  assert.equal(coldParsed.localhostHit, false);
  assert.equal(coldParsed.loadedAfterLocalhost, false, 'Localhost check must keep PSL unloaded');
  assert.equal(coldParsed.hit, true);
  assert.equal(coldParsed.loadedAfterDomain, true, 'First real PSL domain check must lazily load and cache PSL');
  assert.equal(coldParsed.suffix, 'duckdns.org');
  assert.equal(coldParsed.reg, 'a.duckdns.org');
  assert.equal(coldParsed.cjsCacheHasPsl, false, 'PSL must NEVER be loaded via require(esm) into CJS require.cache');

  // Differential parity check: browser-signin-policy.mjs lazy PSL parser MUST match public-suffix-list.mjs identically across edge cases!
  const refPsl = await import('../mcp/public-suffix-list.mjs');
  const pslParityCases = [
    '',
    '   ',
    null,
    undefined,
    'com',
    'org',
    'localhost',
    'app.localhost',
    'sub.app.localhost',
    'a..b.com',
    '.example.com',
    'example.com',
    'EXAMPLE.COM.',
    'sub.example.com',
    'github.com',
    'user.github.io',
    'github.io',
    'com.cn',
    'example.com.cn',
    'sub.example.com.cn',
    'co.uk',
    'bbc.co.uk',
    'duckdns.org',
    'a.duckdns.org',
    'b.duckdns.org',
    's3.amazonaws.com',
    'bucket.s3.amazonaws.com',
    // Wildcard & exception rules
    'ck',
    'foo.ck',
    'bar.foo.ck',
    'www.ck',
    'sub.www.ck',
    'kawasaki.jp',
    'foo.kawasaki.jp',
    'a.foo.kawasaki.jp',
    'city.kawasaki.jp',
    'sub.city.kawasaki.jp',
    'city.yokohama.jp',
    'foo.yokohama.jp',
    'city.nagoya.jp',
    'foo.nagoya.jp',
    // IDN / Unicode & Punycode
    'bücher.de',
    'sub.bücher.de',
    '例え.jp',
    'sub.例え.jp',
    '测试.中国',
    'xn--fiqs8s',
    'example.xn--fiqs8s',
    'vercel.app',
    'my-site.vercel.app',
    'blogspot.com',
    'myblog.blogspot.com',
    'unknown-tld-xyz',
    'foo.unknown-tld-xyz',
    'a.b.unknown-tld-xyz',
  ];
  for (const host of pslParityCases) {
    assert.equal(
      isPublicSuffix(host),
      refPsl.isPublicSuffix(host),
      `isPublicSuffix parity mismatch for ${JSON.stringify(host)}`,
    );
    assert.equal(
      getPublicSuffix(host),
      refPsl.getPublicSuffix(host),
      `getPublicSuffix parity mismatch for ${JSON.stringify(host)}`,
    );
    assert.equal(
      getRegistrableDomain(host),
      refPsl.getRegistrableDomain(host),
      `getRegistrableDomain parity mismatch for ${JSON.stringify(host)}`,
    );
  }
  assert.equal(isPublicSuffixListLoaded(), true);

  // Shared sign-in constants remain identical single source of truth
  assert.deepEqual(BROWSER_SIGNIN_MODES, ['all', 'allowlist']);
  assert.deepEqual(BROWSER_SIGNIN_MATCH_MODES, ['subdomains', 'exact']);
  assert.deepEqual(BROWSER_SIGNIN_ISOLATIONS, ['isolated', 'shared']);
  assert.equal(MAX_SIGNIN_SITES, 64);
  assert.equal(MAX_SIGNIN_SITE_LENGTH, 253);
  assert.deepEqual(SETTINGS_SCHEMA.browserSignInMode.values, BROWSER_SIGNIN_MODES);
  assert.deepEqual(SETTINGS_SCHEMA.browserSignInMatch.values, BROWSER_SIGNIN_MATCH_MODES);
  assert.deepEqual(SETTINGS_SCHEMA.browserSignInIsolation.values, BROWSER_SIGNIN_ISOLATIONS);
  assert.equal(SETTINGS_SCHEMA.browserSignInSites.maxItems, MAX_SIGNIN_SITES);
  assert.equal(SETTINGS_SCHEMA.browserSignInSites.maxLength, MAX_SIGNIN_SITE_LENGTH);
  assert.deepEqual(DEFAULT_SETTINGS.browserSignInSites, []);

  // validateSetting structural checks on domains + full PSL enforcement via normalizeSettings
  assert.throws(() => validateSetting('browserSignInSites', 'github.com'), /array/);
  assert.throws(() => validateSetting('browserSignInSites', Array.from({ length: 65 }, (_, i) => `a${i}.example.com`)), /at most 64/);
  assert.throws(() => validateSetting('browserSignInSites', ['bad domain with space']), /invalid website domain/);
  assert.throws(() => normalizeSettings({ browserSignInSites: ['com.cn'] }), /public suffix/i);
  assert.throws(() => normalizeSettings({ browserSignInSites: ['http://github.com'] }), /HTTPS/i);
  assert.deepEqual(normalizeSettings({ browserSignInSites: ['GitHub.COM.', 'docs.github.com'] }).browserSignInSites, ['github.com', 'docs.github.com']);

  // All sync browser-signin-policy exports work seamlessly via lazy sync PSL loader
  assert.equal(isPublicSuffix('duckdns.org'), true);
  assert.equal(isPublicSuffix('com.cn'), true);
  assert.equal(isPublicSuffix('a.duckdns.org'), false);
  assert.equal(getPublicSuffix('a.duckdns.org'), 'duckdns.org');
  assert.equal(getRegistrableDomain('a.duckdns.org'), 'a.duckdns.org');
  assert.notEqual(getRegistrableDomain('a.duckdns.org'), getRegistrableDomain('b.duckdns.org'));
  assert.deepEqual(normalizeSignInSite('www.ck'), { ok: true, site: 'www.ck' });
  assert.equal(normalizeSignInSite('foo.ck').reason, 'publicSuffix');
  assert.equal(normalizeSignInSite('s3.amazonaws.com').reason, 'publicSuffix');
  assert.deepEqual(normalizeSignInSites(['https://GitHub.com/login', 'github.com']), ['github.com']);
  assert.deepEqual(repairSignInSites(['github.com', 'com.cn']).value, ['github.com']);
  assert.deepEqual(parseSignInSitesInput('github.com, com.cn').sites, ['github.com']);
  assert.deepEqual(parseSignInSitesEnv('["github.com","com.cn"]'), ['github.com']);
  assert.equal(matchSignInSite('https://gist.github.com/a', { sites: ['github.com'], match: 'subdomains' }), 'github.com');
  assert.equal(isUrlAllowedInSiteScope('https://www.example.com/', { site: 'example.com', sites: ['example.com'], match: 'subdomains' }).allowed, true);
  assert.equal(shouldBlockSubresourceInSiteScope('http://sub.site-a.localhost:8080/api', { site: 'site-a.localhost', sites: ['site-a.localhost'], match: 'exact' }).blocked, true);
  assert.equal(isUrlAllowedInSharedAllowlist('https://github.com/', { sites: ['github.com'], match: 'exact' }).allowed, true);
  assert.equal(shouldBlockSubresourceInSharedAllowlist('https://evil.example.com/', { sites: ['app.example.com'], match: 'exact' }).blocked, true);
  assert.equal(effectiveSignInPolicy({ browserSignIn: false }).mode, 'off');
  assert.equal(typeof effectiveSignInPolicyKey({ browserSignIn: true }), 'string');
  assert.equal(isSignInPolicyTightening({ browserSignIn: true, browserSignInMode: 'all' }, { browserSignIn: true, browserSignInMode: 'allowlist', browserSignInSites: ['github.com'] }), true);
  assert.equal(safeDisplayOrigin('https://secret.example.com/p?t=1'), 'https://secret.example.com');
  assert.equal(safeDisplayHost('https://Login.Example.COM/a'), 'login.example.com');
  assert.match(allowlistSharedProfileDirName('edge', ''), /^kept-allowlist-edge$/);
  assert.match(siteProfileDirName('edge', '', 'github.com'), /^kept-site-edge-[a-f0-9]{24}$/);
  assert.deepEqual(repairStaleSettings({ browserSignInSites: ['github.com', 'com.cn'] }).value.browserSignInSites, ['github.com']);

  results.pslDecoupling = {
    catalogStaticImports: catalogGraph.direct,
    settingsSchemaStaticImports: [...schemaGraph.transitive.keys()].sort(),
    browserSigninPolicyHasStaticPsl: false,
    settingsHasStaticPsl: false,
    syncExportsVerified: true,
  };
}

// ============================================================================
// 2. Exact 26 / 12 / 1 / 23 / 1 Tool Count Invariants (Unit)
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
  assert.deepEqual(enabledToolsForSettings({ computerUseEnabled: false, browserEnabled: false }), ['tools']);
  assert.equal(isToolAvailableForComponents('tools', { computerUseEnabled: false, browserEnabled: false }), true);
  results.unitCounts = { persistent: 26, lite: 12, lazy: 1, browserOnly: 23, disabled: 1 };
}

// ============================================================================
// 3. I5-R1 / I5-R2 Schema Additions & Component Pruning (Unit + Immutability)
// ============================================================================
{
  // 3A. Unlock treeDeltaBase on snapshot & accessibility_tree and (x, y) on element_info for browserOnly
  assert.equal(DESKTOP_EXTRA_PROPS.snapshot.includes('treeDeltaBase'), false, 'treeDeltaBase must be unlocked for browser snapshot');
  assert.equal(DESKTOP_EXTRA_PROPS.accessibility_tree.includes('treeDeltaBase'), false, 'treeDeltaBase must be unlocked for browser accessibility_tree');
  assert.equal(DESKTOP_EXTRA_PROPS.element_info.includes('x'), false, 'element_info.x must be unlocked for browser');
  assert.equal(DESKTOP_EXTRA_PROPS.element_info.includes('y'), false, 'element_info.y must be unlocked for browser');

  const snapFull = applyWave6BToolSchema({ type: 'object', properties: { browserTab: { type: 'string' }, scope: { type: 'string' } } }, 'snapshot');
  const snapBrowserOnly = pruneToolSchemaForComponents(snapFull, 'snapshot', { computerUseEnabled: false, browserEnabled: true });
  assert.equal(snapBrowserOnly.properties.treeDeltaBase, TREE_DELTA_BASE_PROP, 'browserOnly snapshot must keep treeDeltaBase');
  assert.equal(snapBrowserOnly.properties.scope, undefined, 'browserOnly snapshot still prunes scope');

  const elemSchema = {
    type: 'object',
    properties: {
      elementId: { type: 'string' },
      browserTab: { type: 'string' },
      windowTitle: { type: 'string' },
      x: { type: 'integer' },
      y: { type: 'integer' },
    },
  };
  const elemBrowserOnly = pruneToolSchemaForComponents(elemSchema, 'element_info', { computerUseEnabled: false, browserEnabled: true });
  assert.ok(elemBrowserOnly.properties.x && elemBrowserOnly.properties.y, 'browserOnly element_info must keep x and y');
  assert.equal(elemBrowserOnly.properties.windowTitle, undefined);

  // 3B. print_to_pdf in TOOLS_OPERATIONS / TOOLS_SCHEMA_PROPS (allowed in full & browserOnly, pruned in desktopOnly & disabled)
  assert.ok(TOOLS_OPERATIONS.includes('print_to_pdf'));
  assert.ok(TOOLS_OPERATION_PROP.enum.includes('print_to_pdf'));
  assert.equal(TOOLS_SCHEMA_PROPS.operation, TOOLS_OPERATION_PROP);
  assert.ok(BROWSER_ONLY_TOOLS_OPERATIONS.includes('print_to_pdf'));
  assert.deepEqual([...DESKTOP_ONLY_TOOLS_OPERATIONS], ['register_artifact', 'rename_artifact']);

  const toolsSchemaFull = { type: 'object', additionalProperties: false, properties: { ...TOOLS_SCHEMA_PROPS } };
  const toolsBrowserOnly = pruneToolSchemaForComponents(toolsSchemaFull, 'tools', { computerUseEnabled: false, browserEnabled: true });
  assert.ok(toolsBrowserOnly.properties.operation.enum.includes('print_to_pdf'), 'browserOnly tools must keep print_to_pdf');
  assert.equal(toolsBrowserOnly.properties.operation.enum.includes('register_artifact'), false);
  const toolsDesktopOnly = pruneToolSchemaForComponents(toolsSchemaFull, 'tools', { computerUseEnabled: true, browserEnabled: false });
  assert.equal(toolsDesktopOnly.properties.operation.enum.includes('print_to_pdf'), false, 'desktopOnly tools must prune print_to_pdf');
  assert.equal(toolsDesktopOnly.properties.operation.enum.includes('browser_borrow'), false);
  assert.ok(toolsDesktopOnly.properties.operation.enum.includes('register_artifact'));
  const toolsDisabled = pruneToolSchemaForComponents(toolsSchemaFull, 'tools', { computerUseEnabled: false, browserEnabled: false });
  assert.equal(toolsDisabled.properties.operation.enum.includes('print_to_pdf'), false, 'disabled tools must prune print_to_pdf');
  assert.equal(toolsDisabled.properties.operation.enum.includes('register_artifact'), false);
  assert.equal(toolsDisabled.properties.operation.enum.includes('rename_artifact'), false);
  assert.ok(TOOLS_OPERATIONS.includes('print_to_pdf'), 'frozen TOOLS_OPERATIONS must never be mutated');

  // 3C. EXPECT_EFFECT_KINDS includes network_response, pruned cleanly in desktopOnly
  assert.ok(EXPECT_EFFECT_KINDS.includes('network_response'));
  assert.deepEqual(
    [...BROWSER_ONLY_EXPECT_EFFECT_KINDS].sort(),
    ['download_start', 'network_response', 'tab_open', 'url_change', 'url_contains', 'url_prefix'],
  );

  // 3D. WAIT_FOR_CONDITIONS & component pruning
  assert.deepEqual(WAIT_FOR_CONDITIONS, ['window', 'element', 'text', 'url', 'network_idle', 'network_status']);
  assert.deepEqual(DESKTOP_ONLY_WAIT_FOR_CONDITIONS, ['window']);
  assert.deepEqual(BROWSER_ONLY_WAIT_FOR_CONDITIONS, ['url', 'network_idle', 'network_status']);
  assert.equal(WAIT_FOR_CONDITION_PROP.enum, WAIT_FOR_CONDITIONS);
  assert.equal(WAVE6B_TOOL_SCHEMA_PROPS.wait_for.condition, WAIT_FOR_CONDITION_PROP);

  const wfFull = { type: 'object', properties: { condition: WAIT_FOR_CONDITION_PROP, browserTab: { type: 'string' }, scope: { type: 'string' } } };
  const wfDesktop = pruneToolSchemaForComponents(wfFull, 'wait_for', { computerUseEnabled: true, browserEnabled: false });
  assert.deepEqual(wfDesktop.properties.condition.enum, ['window', 'element', 'text']);
  assert.equal(wfDesktop.properties.condition.default, 'window');
  const wfBrowser = pruneToolSchemaForComponents(wfFull, 'wait_for', { computerUseEnabled: false, browserEnabled: true });
  assert.deepEqual(wfBrowser.properties.condition.enum, ['element', 'text', 'url', 'network_idle', 'network_status']);
  assert.equal(wfBrowser.properties.condition.default, 'element');
  const wfDisabled = pruneToolSchemaForComponents(wfFull, 'wait_for', { computerUseEnabled: false, browserEnabled: false });
  assert.deepEqual(wfDisabled.properties.condition.enum, ['element', 'text']);
  assert.equal(WAIT_FOR_CONDITION_PROP.enum.length, 6, 'frozen WAIT_FOR_CONDITION_PROP must not be mutated');

  // Legacy 3-item wait_for schema stays exact ['element', 'text'] in browserOnly (component-decoupling compat)
  const wfLegacy = { type: 'object', properties: { condition: { type: 'string', enum: ['window', 'element', 'text'], default: 'window' } } };
  assert.deepEqual(
    pruneToolSchemaForComponents(wfLegacy, 'wait_for', { computerUseEnabled: false, browserEnabled: true }).properties.condition.enum,
    ['element', 'text'],
  );

  // 3E. batch.parallel & desktopOnly sub-field pruning (precondition.urlPrefix, expectEffect, batch.recipe/parallel/steps.items.{saveTabAs,expectRow,expectDialog})
  assert.equal(BATCH_PARALLEL_PROP.type, 'boolean');
  assert.equal(WAVE6B_TOOL_SCHEMA_PROPS.batch.parallel, BATCH_PARALLEL_PROP);
  assert.ok(BROWSER_ONLY_SCHEMA_PROPS.batch.includes('recipe') && BROWSER_ONLY_SCHEMA_PROPS.batch.includes('parallel'));
  assert.ok(BROWSER_ONLY_BATCH_STEP_PROPS.includes('saveTabAs') && BROWSER_ONLY_BATCH_STEP_PROPS.includes('expectRow'));
  assert.ok(BROWSER_ONLY_TEST_CASE_OPERATIONS.includes('import_devtools'));
  assert.ok(BROWSER_ONLY_TEST_CASE_PROPS.includes('importRef'));

  const batchUnit = {
    type: 'object',
    properties: {
      recipe: { type: 'object' },
      parallel: BATCH_PARALLEL_PROP,
      testCase: TEST_CASE_SCHEMA,
      steps: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            action: { type: 'string' },
            saveTabAs: { type: 'string' },
            expectRow: { type: 'string' },
            expectDialog: { type: 'object' },
            precondition: PRECONDITION_PROP,
            expectEffect: EXPECT_EFFECT_PROP,
          },
        },
      },
    },
  };
  const batchDesktop = pruneToolSchemaForComponents(batchUnit, 'batch', { computerUseEnabled: true, browserEnabled: false });
  assert.equal(batchDesktop.properties.recipe, undefined);
  assert.equal(batchDesktop.properties.parallel, undefined);
  const stepPropsDesktop = batchDesktop.properties.steps.items.properties;
  assert.equal(stepPropsDesktop.saveTabAs, undefined);
  assert.equal(stepPropsDesktop.expectRow, undefined);
  assert.equal(stepPropsDesktop.expectDialog, undefined);
  assert.equal(stepPropsDesktop.precondition.properties.urlPrefix, undefined);
  assert.ok(stepPropsDesktop.precondition.properties.windowTitleContains);
  for (const brKind of BROWSER_ONLY_EXPECT_EFFECT_KINDS) {
    assert.equal(stepPropsDesktop.expectEffect.properties.kind.enum.includes(brKind), false, `desktopOnly batch expectEffect must omit ${brKind}`);
  }
  assert.equal(batchDesktop.properties.testCase.properties.importRef, undefined);
  assert.equal(batchDesktop.properties.testCase.properties.operation.enum.includes('import_devtools'), false);

  const batchBrowser = pruneToolSchemaForComponents(batchUnit, 'batch', { computerUseEnabled: false, browserEnabled: true });
  assert.equal(batchBrowser.properties.parallel, BATCH_PARALLEL_PROP, 'browserOnly batch must keep parallel');
  assert.ok(batchBrowser.properties.recipe, 'browserOnly batch must keep recipe');
  assert.ok(batchBrowser.properties.steps.items.properties.saveTabAs);

  // Frozen exports untouched
  assert.ok(PRECONDITION_PROP.properties.urlPrefix, 'frozen PRECONDITION_PROP must remain intact');
  assert.ok(EXPECT_EFFECT_PROP.properties.kind.enum.includes('network_response'), 'frozen EXPECT_EFFECT_PROP must remain intact');
  assert.ok(TEST_CASE_SCHEMA.properties.importRef, 'frozen TEST_CASE_SCHEMA must remain intact');

  results.schemaUnit = 'passed';
}

// ============================================================================
// 4. Concise buildServerInstructions (<= 2,200 chars, zero Win+/Meta+, all assertions)
// ============================================================================
{
  const defaultInstr = buildServerInstructions({}, TOOL_NAMES);
  assert.ok(typeof defaultInstr === 'string' && defaultInstr.length > 0);
  assert.ok(defaultInstr.length <= 2200, `buildServerInstructions() must be <= 2200 chars, got ${defaultInstr.length}`);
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
  assert.equal(browserRoutingInstructions({ computerUseEnabled: true, browserEnabled: false }), '');
  const brOnlyInstr = buildServerInstructions({ computerUseEnabled: false, browserEnabled: true });
  assert.match(brOnlyInstr, /Browser-only policy/i);
  assert.match(brOnlyInstr, /Desktop Computer Use is disabled/i);
  assert.doesNotMatch(brOnlyInstr, /Excel:|Office edits|Computer Use is the fallback|Fall back to desktop UIA/i);
  const dtOnlyInstr = buildServerInstructions({ computerUseEnabled: true, browserEnabled: false });
  assert.doesNotMatch(dtOnlyInstr, /Browser-first policy|browserTab/i);
  assert.doesNotMatch(dtOnlyInstr, /\b(?:Win|Meta)\+/i);
  assert.equal(buildServerInstructions({ computerUseEnabled: false, browserEnabled: false }), undefined);

  results.instructions = {
    fullChars: defaultInstr.length,
    desktopOnlyChars: dtOnlyInstr.length,
    browserOnlyChars: brOnlyInstr.length,
    zeroWinMetaShortcuts: true,
  };
}

// ============================================================================
// 5. Live Headless MCP Server Verification across All 5 Modes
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
    assert.ok(fullChars < 44000, `full prefix must stay < 44000 chars, got ${fullChars}`);
    assert.ok(init.instructions.length <= 2200, `live full instructions must be <= 2200 chars, got ${init.instructions.length}`);
    assert.doesNotMatch(init.instructions, /\b(?:Win|Meta)\+/i);
    const clickDef = tools.find(t => t.name === `${PFX}click`);
    assert.ok(clickDef.inputSchema.properties.expectEffect.properties.kind.enum.includes('network_response'));
    assert.ok(clickDef.inputSchema.properties.precondition.properties.urlPrefix);
    const toolsDef = tools.find(t => t.name === `${PFX}tools`);
    assert.ok(toolsDef.inputSchema.properties.operation.enum.includes('print_to_pdf'));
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
    const json = JSON.stringify({ tools });
    desktopOnlyBytes = Buffer.byteLength(json, 'utf8');
    assert.ok(fullBytes - desktopOnlyBytes >= 4000, `desktopOnly must save >= 4000 bytes vs full (full=${fullBytes}, desktopOnly=${desktopOnlyBytes})`);
    assert.doesNotMatch(init.instructions, /Browser-first policy|browserTab/i);

    for (const name of ['click', 'double_click', 'drag', 'type_text', 'keypress', 'invoke', 'set_value', 'close_window']) {
      const def = tools.find(t => t.name === `${PFX}${name}`);
      assert.equal(def.inputSchema.properties.precondition.properties.urlPrefix, undefined, `desktopOnly ${name} must prune precondition.urlPrefix`);
    }
    for (const name of ['click', 'double_click', 'scroll', 'type_text', 'keypress', 'invoke', 'set_value']) {
      const def = tools.find(t => t.name === `${PFX}${name}`);
      const kinds = def.inputSchema.properties.expectEffect.properties.kind.enum;
      for (const brKind of BROWSER_ONLY_EXPECT_EFFECT_KINDS) {
        assert.equal(kinds.includes(brKind), false, `desktopOnly ${name} must prune expectEffect.kind '${brKind}'`);
      }
    }
    const batchDef = tools.find(t => t.name === `${PFX}batch`);
    assert.equal(batchDef.inputSchema.properties.recipe, undefined);
    const stepProps = batchDef.inputSchema.properties.steps.items.properties;
    assert.equal(stepProps.saveTabAs, undefined);
    assert.equal(stepProps.expectRow, undefined);
    assert.equal(stepProps.expectDialog, undefined);
    assert.equal(stepProps.precondition.properties.urlPrefix, undefined);
    for (const brKind of BROWSER_ONLY_EXPECT_EFFECT_KINDS) {
      assert.equal(stepProps.expectEffect.properties.kind.enum.includes(brKind), false);
    }
    const toolsDef = tools.find(t => t.name === `${PFX}tools`);
    assert.equal(toolsDef.inputSchema.properties.operation.enum.includes('print_to_pdf'), false);
    assert.equal(toolsDef.inputSchema.properties.operation.enum.includes('browser_borrow'), false);

    // tools/list vs tools describe stripDescriptions parity in desktopOnly
    for (const tool of tools.filter(t => t.name !== `${PFX}tools`)) {
      const described = JSON.parse((await client.call(`${PFX}tools`, { operation: 'describe', names: [tool.name] })).content[0].text);
      assert.deepEqual(stripDescriptions(tool.inputSchema), stripDescriptions(described.inputSchema), `desktopOnly describe parity failed for ${tool.name}`);
    }
  });

  await withServer({ WCU_TOOL_MODE: 'full', WCU_COMPUTER_USE_ENABLED: '0', WCU_BROWSER_ENABLED: '1' }, async client => {
    const { tools } = await client.request('tools/list');
    assert.equal(tools.length, 23);
    browserOnlyBytes = Buffer.byteLength(JSON.stringify({ tools }), 'utf8');

    const treeDef = tools.find(t => t.name === `${PFX}accessibility_tree`);
    assert.ok(treeDef.inputSchema.properties.treeDeltaBase, 'live browserOnly accessibility_tree must keep treeDeltaBase');
    const elemDef = tools.find(t => t.name === `${PFX}element_info`);
    assert.ok(elemDef.inputSchema.properties.x && elemDef.inputSchema.properties.y, 'live browserOnly element_info must keep x and y');
    const toolsDef = tools.find(t => t.name === `${PFX}tools`);
    assert.ok(toolsDef.inputSchema.properties.operation.enum.includes('print_to_pdf'), 'live browserOnly tools must keep print_to_pdf');
    assert.equal(toolsDef.inputSchema.properties.operation.enum.includes('register_artifact'), false);
  });

  await withServer({ WCU_TOOL_MODE: 'full', WCU_COMPUTER_USE_ENABLED: '0', WCU_BROWSER_ENABLED: '0' }, async client => {
    const { tools } = await client.request('tools/list');
    assert.deepEqual(tools.map(t => t.name), [`${PFX}tools`]);
    const ops = tools[0].inputSchema.properties.operation.enum;
    assert.equal(ops.includes('print_to_pdf'), false, 'live disabled tools must prune print_to_pdf');
    assert.equal(ops.includes('register_artifact'), false);
    assert.equal(ops.includes('rename_artifact'), false);
  });

  results.liveMcp = {
    counts: { full: 26, lite: 12, lazy: 1, browserOnly: 23, disabled: 1 },
    fullChars,
    fullBytes,
    liteChars,
    desktopOnlyBytes,
    desktopOnlyDropVsFullBytes: fullBytes - desktopOnlyBytes,
    browserOnlyBytes,
  };
}

console.log(JSON.stringify({ passed: true, suite: 'v7-iter5-w13-catalog-slimming', results }, null, 2));
