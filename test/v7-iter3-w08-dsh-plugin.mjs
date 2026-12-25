// Iteration 3 Wave-3A (Iter3-W08) comprehensive verification suite for mcp/dsh-plugin.mjs:
// 1. B02: KV-cache stride-quantized observation compaction (stride=6 prefix stability)
// 2. B03: Decoupled image history retention (keep latest 1 full-res screenshot, fold older images)
// 3. B06a: Extension host install fingerprint stamp cache (hit, subset hit, 6 invalidation paths, force bypass)
// 4. B06b: 250ms settings poll stat + zero-alloc guard short-circuit
// 5. B06c: Lazy imports for non-hot-path modules + learner TDZ elimination
// 6. B05: DirtyEditLedger host bridge (recordDirtyLedgerToolResult + real DirtyEditLedger + pre-step anchor)
// 7. B11: Custom browser registration & doctor probes accepting 'chromium' and 'chrome' (Chromium, Vivaldi)
// 8. Wave-3D R2 fixes: array keys & batch.steps DirtyEditLedger, serialized forceExtensionHostSetup,
//    registerRoute 500 error boundary on lazy routes, learned-index subdir recipe quick-sig & omitted-turn
//    cooldown recovery, and workflow-healing multi-layer same-controlType ancestor className matching.
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createDirtyEditLedger } from '../mcp/cross-lane-guard.mjs';
import { createDoctorHttpHandler, runFourLayerDoctor } from '../mcp/doctor.mjs';
import * as dshPlugin from '../mcp/dsh-plugin.mjs';
import {
  attachWorkingAnchorToDecision,
  compactHistoricalObservations,
  computeExtensionHostFingerprint,
  createHostDoctorProbes,
  createHostHypervRoute,
  createHostTurnReportRoute,
  createHostWorkflowRoute,
  createLiveReference,
  createRegisterCustomBrowserHandler,
  createRepairNativeHostHandler,
  createSerializedExtensionHostController,
  createSettingsPollGuard,
  installExtensionHostWithStampCache,
  recordDirtyLedgerToolResult,
  resolveCustomExtensionBrowser,
  resolveExtensionBrowsersAsync,
  resolveExtensionBrowsersFor,
} from '../mcp/dsh-plugin.mjs';
import { extensionPaths, uninstallExtensionHost } from '../mcp/browser-extension-install.mjs';
import * as learning from '../mcp/experience.mjs';
import {
  applyLearnedRecallPreStep,
  createSessionRecallTracker,
  readOrRebuildLearnedIndex,
  syncLearnedIndex,
} from '../mcp/learned-index.mjs';
import { resolveRecipeRoots } from '../mcp/recipe-store.mjs';
import { buildUiaSelectorBundle } from '../mcp/selector-bundle.mjs';
import { normalizeSettings } from '../mcp/settings.mjs';
import { evaluateUiaHealing } from '../mcp/workflow-healing.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const root = mkdtempSync(path.join(os.tmpdir(), 'wcu-iter3-w08-'));
const results = {};

function makeObsMessage(index, { withImage = false, tool = 'snapshot', imageCount = 1, extraImageUrl = false } = {}) {
  const bigBody = `STEP_${index}_` + 'Z'.repeat(900);
  const payload = tool === 'screenshot'
    ? {
        ok: true,
        action: 'screenshot',
        windowObservation: { hwnd: 200 + index, title: `App Window ${index}` },
        v7: { v: 1, backend: 'uia', dispatch: 'not_sent', outcome: 'confirmed' },
        budget: { fullResultPath: `C:\\Temp\\shot-${index}.json` },
        note: bigBody,
      }
    : {
        ok: true,
        action: 'snapshot',
        tab: { url: `https://app.example.test/step/${index}?token=secret_${index}`, title: `Page ${index}` },
        v7: { v: 1, backend: 'cdp', dispatch: 'not_sent', outcome: 'confirmed' },
        budget: { fullResultPath: `C:\\Temp\\snap-${index}.json` },
        outline: bigBody,
      };
  const blocks = [{ type: 'text', text: JSON.stringify(payload) }];
  if (withImage) {
    for (let i = 0; i < imageCount; i++) {
      if (extraImageUrl && i > 0) {
        blocks.push({ type: 'image_url', image_url: { url: `data:image/png;base64,IMG_${index}_${i}_${'B'.repeat(2000)}` } });
      } else {
        blocks.push({ type: 'image', data: `IMG_${index}_${i}_${'A'.repeat(2000)}`, mimeType: 'image/png' });
      }
    }
  }
  return {
    role: 'tool',
    toolName: `mcp__wincu__windows_computer_use_${tool}`,
    content: blocks,
  };
}

function countInlineImagesInMessages(messages) {
  let total = 0;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const content = msg.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'image' || part.type === 'image_url') total++;
      if ((part.type === 'tool-result' || part.type === 'tool_result') && Array.isArray(part.content)) {
        for (const inner of part.content) {
          if (inner && typeof inner === 'object' && (inner.type === 'image' || inner.type === 'image_url')) total++;
        }
      }
    }
  }
  return total;
}

function isCompactedTextMsg(msg) {
  const txt = typeof msg?.content === 'string'
    ? msg.content
    : (Array.isArray(msg?.content) && msg.content.length === 1 && msg.content[0]?.type === 'text' ? msg.content[0].text : '');
  return typeof txt === 'string' && txt.startsWith('[compacted ') && !txt.startsWith('[compacted image:');
}

try {
  // =========================================================================
  // 1. B02: KV-Cache Stride-Quantized Compaction (stride=6 prefix stability)
  // =========================================================================
  {
    const baseUser = { role: 'user', content: [{ type: 'text', text: 'Run 20-step workflow' }] };
    const history = [baseUser];
    const snapshots = [];
    let prefixMutations = 0;

    for (let step = 1; step <= 20; step++) {
      history.push(makeObsMessage(step, { withImage: false, tool: 'snapshot' }));
      const beforeClone = structuredClone(history);
      const compacted = compactHistoricalObservations(history);
      assert.deepEqual(history, beforeClone, `step ${step}: must never mutate input messages`);
      assert.equal(compacted.length, history.length);

      if (snapshots.length > 0) {
        const prev = snapshots[snapshots.length - 1];
        const prefixNow = compacted.slice(0, prev.length);
        const samePrefix = JSON.stringify(prefixNow) === JSON.stringify(prev);
        if (!samePrefix) prefixMutations++;
      }
      snapshots.push(compacted);
    }

    // Steps 1..5: zero compactions
    for (let s = 1; s <= 5; s++) {
      const compactedCount = snapshots[s - 1].slice(1).filter(isCompactedTextMsg).length;
      assert.equal(compactedCount, 0, `step ${s} must not compact before first quantized boundary`);
    }
    // Step 6..11 (6 consecutive steps): boundary fixed at 3, prefix byte-identical!
    const snap6 = snapshots[5];
    assert.equal(snap6.slice(1).filter(isCompactedTextMsg).length, 3, 'step 6 compacts first 3 observations');
    for (let s = 7; s <= 11; s++) {
      assert.deepEqual(
        snapshots[s - 1].slice(0, snap6.length),
        snap6,
        `step ${s} must preserve 100% byte-identical KV-cache prefix with step 6`,
      );
    }
    // Step 12..17 (6 consecutive steps): boundary fixed at 9, prefix byte-identical!
    const snap12 = snapshots[11];
    assert.equal(snap12.slice(1).filter(isCompactedTextMsg).length, 9, 'step 12 advances quantized boundary by stride=6 to 9');
    for (let s = 13; s <= 17; s++) {
      assert.deepEqual(
        snapshots[s - 1].slice(0, snap12.length),
        snap12,
        `step ${s} must preserve 100% byte-identical KV-cache prefix with step 12`,
      );
    }
    // Step 18..20: boundary fixed at 15, prefix byte-identical!
    const snap18 = snapshots[17];
    assert.equal(snap18.slice(1).filter(isCompactedTextMsg).length, 15, 'step 18 advances quantized boundary by stride=6 to 15');
    for (let s = 19; s <= 20; s++) {
      assert.deepEqual(
        snapshots[s - 1].slice(0, snap18.length),
        snap18,
        `step ${s} must preserve 100% byte-identical KV-cache prefix with step 18`,
      );
    }
    // Total prefix mutations across 19 transitions must be exactly 3 (steps 6, 12, 18), vs 17 for rolling!
    assert.equal(prefixMutations, 3, `expected exactly 3 quantized prefix mutations over 20 steps, got ${prefixMutations}`);

    // Explicit stride=1 restores legacy step-by-step rolling compaction
    const rolling4 = compactHistoricalObservations(history.slice(0, 5), { keepRecent: 3, stride: 1 });
    assert.equal(rolling4.slice(1).filter(isCompactedTextMsg).length, 1, 'stride=1 compacts immediately at 4 observations');

    // Mixed obs + heavy action outlines stay aligned inside stride window [6..11]
    const mixed = [baseUser];
    for (let s = 1; s <= 6; s++) {
      mixed.push(makeObsMessage(s, { withImage: false, tool: 'snapshot' }));
      if (s % 2 === 0) {
        mixed.push({
          role: 'tool',
          toolName: 'mcp__wincu__windows_computer_use_batch',
          content: JSON.stringify({
            ok: true,
            action: 'batch',
            completed: 3,
            results: [{ ok: true, detail: 'R'.repeat(700) }],
            v7: { outcome: 'confirmed' },
          }),
        });
      }
    }
    const mixed6 = compactHistoricalObservations(mixed);
    const mixed7 = compactHistoricalObservations([
      ...mixed,
      makeObsMessage(7, { withImage: false, tool: 'snapshot' }),
      {
        role: 'tool',
        toolName: 'mcp__wincu__windows_computer_use_batch',
        content: JSON.stringify({
          ok: true,
          action: 'batch',
          completed: 2,
          results: [{ ok: true, detail: 'R'.repeat(700) }],
          v7: { outcome: 'confirmed' },
        }),
      },
    ]);
    assert.deepEqual(
      mixed7.slice(0, mixed6.length),
      mixed6,
      'mixed obs + heavy action outlines must not bust KV-cache mid-stride',
    );

    results.b02KvCacheQuantizedCompaction = { passed: true, prefixMutationsIn20Steps: prefixMutations };
  }

  // =========================================================================
  // 2. B03: Decoupled Image History Retention (latest 1 full-res + KV stable)
  // =========================================================================
  {
    const userWithPhoto = {
      role: 'user',
      content: [
        { type: 'text', text: 'Here is my reference diagram' },
        { type: 'image', data: 'USER_REF_IMAGE_MUST_STAY', mimeType: 'image/png' },
      ],
    };
    const imgStream = [userWithPhoto];
    const imgSnaps = [];

    for (let step = 1; step <= 13; step++) {
      imgStream.push(makeObsMessage(step, { withImage: true, tool: 'screenshot' }));
      const compacted = compactHistoricalObservations(imgStream, {
        keepRecent: 3,
        keepRecentImages: 1,
        stride: 6,
        maxSummaryChars: 220,
      });
      imgSnaps.push(compacted);
    }

    // User-uploaded image is NEVER compacted in any step
    for (let s = 1; s <= 13; s++) {
      assert.deepEqual(imgSnaps[s - 1][0], userWithPhoto, `step ${s}: user image must never be modified`);
    }

    // Step 2: decouples immediately to keep latest 1 wincu image (plus 1 user image = 2 total)
    assert.equal(countInlineImagesInMessages(imgSnaps[1].slice(1)), 1, 'step 2 must keep only 1 latest wincu screenshot');
    assert.equal(imgSnaps[1][1].content.length, 2, 'image-only fold keeps text payload + placeholder');
    assert.ok(imgSnaps[1][1].content[0].text.includes('STEP_1_'), 'image-only fold preserves text JSON of recent obs');
    assert.match(imgSnaps[1][1].content[1].text, /^\[compacted image: screenshot\]/);
    assert.ok(imgSnaps[1][1].content[1].text.length <= 220);

    // Steps 2..5 keep prefix byte-identical
    const imgSnap2 = imgSnaps[1];
    for (let s = 3; s <= 5; s++) {
      assert.deepEqual(imgSnaps[s - 1].slice(0, imgSnap2.length), imgSnap2, `image step ${s} keeps step 2 prefix stable`);
    }

    // Step 6 (first obs quantized boundary):
    // - obs 1..3 compacted to single text summaries (0 images)
    // - obs 4..5 keep text JSON verbatim, fold images to compact placeholders (0 images)
    // - obs 6 keeps full text + full-res image (1 image total!)
    const imgSnap6 = imgSnaps[5];
    assert.equal(countInlineImagesInMessages(imgSnap6.slice(1)), 1, 'at quantized boundary step 6, only 1 full-res wincu image remains');
    assert.equal(isCompactedTextMsg(imgSnap6[1]), true);
    assert.equal(isCompactedTextMsg(imgSnap6[2]), true);
    assert.equal(isCompactedTextMsg(imgSnap6[3]), true);
    assert.ok(imgSnap6[4].content[0].text.includes('STEP_4_'), 'obs 4 text kept verbatim');
    assert.match(imgSnap6[4].content[1].text, /^\[compacted image: screenshot\].*App Window 4/);
    assert.ok(imgSnap6[5].content[0].text.includes('STEP_5_'), 'obs 5 text kept verbatim');
    assert.match(imgSnap6[5].content[1].text, /^\[compacted image: screenshot\].*App Window 5/);
    assert.equal(imgSnap6[6].content[1].type, 'image', 'obs 6 retains latest full-resolution image');

    // Steps 6..11 (6 consecutive steps): prefix stays 100% byte-identical even with new screenshots arriving!
    for (let s = 7; s <= 11; s++) {
      assert.deepEqual(
        imgSnaps[s - 1].slice(0, imgSnap6.length),
        imgSnap6,
        `image step ${s} must keep step 6 KV-cache prefix byte-identical`,
      );
    }

    // Step 12 (second quantized boundary): converges again to exactly 1 full-res wincu screenshot (obs 12)!
    const imgSnap12 = imgSnaps[11];
    assert.equal(countInlineImagesInMessages(imgSnap12.slice(1)), 1, 'at quantized boundary step 12, only 1 full-res wincu image remains');
    assert.equal(imgSnap12[12].content[1].type, 'image', 'obs 12 retains latest full-resolution image');
    assert.match(imgSnap12[11].content[1].text, /^\[compacted image: screenshot\]/);
    assert.deepEqual(imgSnaps[12].slice(0, imgSnap12.length), imgSnap12, 'step 13 keeps step 12 prefix stable');

    // Multi-image block + URL query stripping in image placeholder
    const multiImgMsgs = [
      makeObsMessage(1, { withImage: true, tool: 'snapshot', imageCount: 2, extraImageUrl: true }),
      makeObsMessage(2, { withImage: true, tool: 'snapshot' }),
    ];
    const multiCompacted = compactHistoricalObservations(multiImgMsgs, { keepRecent: 3, keepRecentImages: 1, stride: 6 });
    assert.equal(countInlineImagesInMessages(multiCompacted), 1);
    assert.equal(multiCompacted[0].content.length, 2, '2 inline images collapse into 1 placeholder');
    const multiPh = multiCompacted[0].content[1].text;
    assert.match(multiPh, /^\[compacted image: snapshot\]/);
    assert.match(multiPh, /images=2/);
    assert.equal(multiPh.includes('token=secret_1'), false, 'image placeholder must strip URL query secrets');

    results.b03DecoupledImageHistory = { passed: true };
  }

  // =========================================================================
  // 3. B06a: Extension Host Stamp Cache (skip ~250ms PS ACL + probe when clean)
  // =========================================================================
  {
    const fakePluginRoot = path.join(root, 'fake-plugin');
    const fakeLocalAppData = path.join(root, 'fake-localappdata');
    mkdirSync(path.join(fakePluginRoot, 'extension'), { recursive: true });
    mkdirSync(path.join(fakePluginRoot, 'extension-host'), { recursive: true });
    writeFileSync(path.join(fakePluginRoot, 'package.json'), JSON.stringify({ name: 'test', version: '0.7.0' }));
    writeFileSync(path.join(fakePluginRoot, 'extension', 'manifest.json'), JSON.stringify({ version: '0.2.0' }));
    writeFileSync(path.join(fakePluginRoot, 'extension', 'background.js'), 'console.log("v1");');
    writeFileSync(path.join(fakePluginRoot, 'extension-host', 'browser-host.cs'), '// host v1');
    writeFileSync(path.join(fakePluginRoot, 'extension-host', 'host.mjs'), '// host mjs v1');

    const paths = extensionPaths(fakeLocalAppData);
    const pipe = '\\\\.\\pipe\\dsh-wincu-test-stamp';
    const hostName = 'com.dsh.computer_use.test';
    const programName = 'browser-host-deadbeef1234.exe';

    let installCalls = 0;
    let simulatePolicyBlocked = false;
    const mockInstall = async ({ browsers, native = true }) => {
      installCalls++;
      if (simulatePolicyBlocked) {
        return { pipe, secretFile: paths.secretFile, manifest: path.join(paths.host, `${hostName}.json`), extension: paths.installFolder, program: null, nativeHostIssue: 'policy-blocked', registrations: {} };
      }
      mkdirSync(paths.host, { recursive: true });
      mkdirSync(paths.extension, { recursive: true });
      writeFileSync(paths.secretFile, Buffer.alloc(32, 7));
      writeFileSync(paths.config, JSON.stringify({ pipe, secretFile: paths.secretFile, extensionDir: paths.installFolder }) + '\n');
      writeFileSync(path.join(paths.host, 'host.mjs'), '// copied');
      writeFileSync(path.join(paths.host, 'host.cmd'), '@echo off\r\n');
      const manifest = path.join(paths.host, `${hostName}.json`);
      const prog = native ? programName : 'host.cmd';
      writeFileSync(manifest, JSON.stringify({ name: hostName, path: prog }));
      writeFileSync(path.join(paths.host, prog), 'MZ-fake-binary');
      writeFileSync(path.join(paths.extension, 'manifest.json'), JSON.stringify({ version: '0.2.0' }));
      return {
        pipe,
        secretFile: paths.secretFile,
        manifest,
        extension: paths.installFolder,
        extensionVersion: '0.2.0',
        extensionUpdated: installCalls === 1,
        program: prog,
        registrations: Object.fromEntries(browsers.map(b => [b, 'added'])),
      };
    };

    const callInstall = (overrides = {}) => installExtensionHostWithStampCache({
      pluginRoot: fakePluginRoot,
      executable: 'C:\\DSH\\DSH.exe',
      localAppData: fakeLocalAppData,
      hostName,
      ids: ['pjibdllmlcihclpkkdagglpoghdnhdoi'],
      browsers: ['chrome', 'edge'],
      pipe,
      install: mockInstall,
      ...overrides,
    });

    // 1st run: cold miss -> runs installer and writes stamp file
    const r1 = await callInstall();
    assert.equal(installCalls, 1);
    assert.equal(r1.fromStampCache, undefined);
    const fp1 = computeExtensionHostFingerprint({
      pluginRoot: fakePluginRoot,
      executable: 'C:\\DSH\\DSH.exe',
      localAppData: fakeLocalAppData,
      hostName,
      ids: ['pjibdllmlcihclpkkdagglpoghdnhdoi'],
      pipe,
      program: programName,
    });
    assert.equal(fp1.targetReady, true);
    assert.equal(existsSync(fp1.stampFile), true);

    // 2nd run: identical inputs & files -> stamp cache HIT (0 installer calls!)
    const r2 = await callInstall();
    assert.equal(installCalls, 1, 'identical second startup must hit stamp cache');
    assert.equal(r2.fromStampCache, true);
    assert.equal(r2.extensionUpdated, false);
    assert.deepEqual(r2.registrations, { chrome: 'kept', edge: 'kept' });

    // 3rd run: subset of already-registered browsers -> stamp cache HIT
    const r3 = await callInstall({ browsers: ['chrome'] });
    assert.equal(installCalls, 1, 'registered browser subset must hit stamp cache');
    assert.equal(r3.fromStampCache, true);
    assert.deepEqual(r3.registrations, { chrome: 'kept' });

    // Invalidation 1: new unregistered browser ('chromium') -> MISS, then subsequent HIT
    const r4 = await callInstall({ browsers: ['chrome', 'edge', 'chromium'] });
    assert.equal(installCalls, 2, 'adding a new browser must invalidate stamp cache');
    assert.equal(r4.fromStampCache, undefined);
    const r4b = await callInstall({ browsers: ['chrome', 'edge', 'chromium'] });
    assert.equal(installCalls, 2, 'after registering chromium, stamp cache hits again');
    assert.equal(r4b.fromStampCache, true);

    // Invalidation 2: source extension file modified -> MISS
    const bgFile = path.join(fakePluginRoot, 'extension', 'background.js');
    writeFileSync(bgFile, 'console.log("v2-updated-payload");');
    const bump1 = new Date(Date.now() + 5000);
    utimesSync(bgFile, bump1, bump1);
    await callInstall({ browsers: ['chrome', 'edge'] });
    assert.equal(installCalls, 3, 'changing extension source file must invalidate stamp cache');

    // Invalidation 3: host-config.json tampered -> MISS
    writeFileSync(paths.config, JSON.stringify({ pipe: '\\\\.\\pipe\\tampered', secretFile: paths.secretFile, extensionDir: paths.installFolder }));
    await callInstall({ browsers: ['chrome', 'edge'] });
    assert.equal(installCalls, 4, 'tampered host-config.json must invalidate stamp cache');

    // Invalidation 4: secret file corrupted (wrong size != 32) -> MISS
    writeFileSync(paths.secretFile, Buffer.alloc(16, 1));
    await callInstall({ browsers: ['chrome', 'edge'] });
    assert.equal(installCalls, 5, 'corrupted secret file must invalidate stamp cache');

    // Invalidation 5: compiled native host binary removed -> MISS
    rmSync(path.join(paths.host, programName), { force: true });
    await callInstall({ browsers: ['chrome', 'edge'] });
    assert.equal(installCalls, 6, 'missing compiled host binary must invalidate stamp cache');

    // Invalidation 6: explicit force=true (manual repair button) -> bypasses cache
    await callInstall({ browsers: ['chrome', 'edge'], force: true });
    assert.equal(installCalls, 7, 'force=true must bypass stamp cache');

    // Policy-blocked failure must not pollute existing valid stamp cache
    simulatePolicyBlocked = true;
    const blocked = await callInstall({ browsers: ['chrome', 'edge'], force: true });
    assert.equal(blocked.nativeHostIssue, 'policy-blocked');
    assert.equal(installCalls, 8);
    simulatePolicyBlocked = false;
    const afterBlocked = await callInstall({ browsers: ['chrome', 'edge'] });
    assert.equal(afterBlocked.fromStampCache, true, 'failed policy-blocked run must not overwrite valid stamp');
    assert.equal(installCalls, 8);

    // Issue #197 (P1-01): legacy v1 stamp claiming Brave was registered must NOT hit v2 cache.
    const savedV2 = JSON.parse(readFileSync(fp1.stampFile, 'utf8'));
    assert.equal(savedV2.version, 2);
    writeFileSync(fp1.stampFile, JSON.stringify({ ...savedV2, version: 1, registrations: { brave: 'kept' } }));
    const afterLegacyStamp = await callInstall({ browsers: ['brave'] });
    assert.equal(afterLegacyStamp.fromStampCache, undefined, 'legacy v1 Brave stamp must invalidate cache');
    assert.equal(installCalls, 9);
    assert.equal(JSON.parse(readFileSync(fp1.stampFile, 'utf8')).version, 2);

    // Issue #197 (P2-01): partial uninstall removes persisted install stamp so next startup re-registers.
    const manifestPath = path.join(paths.host, `${hostName}.json`);
    const regStore = new Map([[`hkcu\\software\\google\\chrome\\nativemessaginghosts\\${hostName}`, manifestPath]]);
    const mockReg = async (cmd, key) => {
      const k = key.toLowerCase();
      if (cmd === 'query') return regStore.has(k) ? { status: 0, stdout: `\r\n${key}\r\n    (Default)    REG_SZ    ${regStore.get(k)}\r\n` } : { status: 1, stdout: '' };
      if (cmd === 'delete') return { status: regStore.delete(k) ? 0 : 1, stdout: '' };
      return { status: 1, stdout: '' };
    };
    const partialUninstalled = await uninstallExtensionHost({ localAppData: fakeLocalAppData, hostName, browsers: ['brave'], reg: mockReg });
    assert.deepEqual(partialUninstalled, { brave: true });
    assert.equal(existsSync(manifestPath), true, 'partial uninstall keeps host manifest intact');
    assert.equal(existsSync(fp1.stampFile), false, 'partial uninstall invalidates persisted host-install-stamp.json');
    const afterPartialUninstall = await callInstall({ browsers: ['brave'] });
    assert.equal(afterPartialUninstall.fromStampCache, undefined, 're-install after partial uninstall must not return fake kept');
    assert.equal(installCalls, 10);

    // Issue #197 (R2-P2-01): partial uninstall invalidates stamp even when the key is already missing,
    // and surfaces stamp-removal errors before mutating registry keys.
    assert.equal(existsSync(fp1.stampFile), true);
    const missingRemoved = await uninstallExtensionHost({ localAppData: fakeLocalAppData, hostName, browsers: ['brave'], reg: mockReg });
    assert.deepEqual(missingRemoved, { brave: false });
    assert.equal(existsSync(fp1.stampFile), false, 'missing-key partial uninstall must still clear persisted stamp');
    const afterMissingUninstall = await callInstall({ browsers: ['brave'] });
    assert.equal(afterMissingUninstall.fromStampCache, undefined);
    assert.equal(installCalls, 11);

    let deleteCallsOnStampErr = 0;
    const blockingReg = async (cmd) => {
      if (cmd === 'delete') deleteCallsOnStampErr++;
      return { status: 0, stdout: `\r\nkey\r\n    (Default)    REG_SZ    ${manifestPath}\r\n` };
    };
    rmSync(fp1.stampFile, { force: true });
    mkdirSync(fp1.stampFile);
    try {
      await assert.rejects(() => uninstallExtensionHost({ localAppData: fakeLocalAppData, hostName, browsers: ['brave'], reg: blockingReg }));
      assert.equal(deleteCallsOnStampErr, 0, 'stamp removal failure must abort before deleting registry keys');
    } finally {
      rmSync(fp1.stampFile, { recursive: true, force: true });
    }

    // Preserve Smart App Control fallback metadata (`fallbackToNodeHost`, `fallbackMode`) across stamp cache hits
    // so Doctor Layer 2 continues reporting NODE_HOST_FALLBACK_ACTIVE after restart.
    {
      const sacLocalAppData = path.join(root, 'fake-sac-localappdata');
      const sacPaths = extensionPaths(sacLocalAppData);
      let sacInstallCalls = 0;
      const sacInstall = async ({ browsers }) => {
        sacInstallCalls++;
        mkdirSync(sacPaths.host, { recursive: true });
        mkdirSync(sacPaths.extension, { recursive: true });
        writeFileSync(sacPaths.secretFile, Buffer.alloc(32, 9));
        writeFileSync(sacPaths.config, JSON.stringify({ pipe, secretFile: sacPaths.secretFile, extensionDir: sacPaths.installFolder }) + '\n');
        writeFileSync(path.join(sacPaths.host, 'host.mjs'), '// copied');
        writeFileSync(path.join(sacPaths.host, 'host.cmd'), '@echo off\r\n');
        const manifest = path.join(sacPaths.host, `${hostName}.json`);
        writeFileSync(manifest, JSON.stringify({ name: hostName, path: 'host.cmd' }));
        writeFileSync(path.join(sacPaths.extension, 'manifest.json'), JSON.stringify({ version: '0.2.0' }));
        return {
          pipe,
          secretFile: sacPaths.secretFile,
          manifest,
          extension: sacPaths.installFolder,
          extensionVersion: '0.2.0',
          extensionUpdated: sacInstallCalls === 1,
          program: 'host.cmd',
          fallbackMode: 'node-policy-blocked',
          fallbackToNodeHost: true,
          nativeHostFallbackReason: 'policy-blocked',
          registrations: Object.fromEntries(browsers.map(b => [b, 'added'])),
        };
      };
      const sacCall = (overrides = {}) => installExtensionHostWithStampCache({
        pluginRoot: fakePluginRoot,
        executable: 'C:\\DSH\\DSH.exe',
        localAppData: sacLocalAppData,
        hostName,
        ids: ['pjibdllmlcihclpkkdagglpoghdnhdoi'],
        browsers: ['edge'],
        pipe,
        native: true,
        install: sacInstall,
        ...overrides,
      });
      const sacFirst = await sacCall();
      assert.equal(sacInstallCalls, 1);
      assert.equal(sacFirst.fallbackToNodeHost, true);
      assert.equal(sacFirst.fallbackMode, 'node-policy-blocked');
      const savedSacStamp = JSON.parse(readFileSync(path.join(sacPaths.host, 'host-install-stamp.json'), 'utf8'));
      assert.equal(savedSacStamp.result.fallbackToNodeHost, true);
      assert.equal(savedSacStamp.result.fallbackMode, 'node-policy-blocked');
      assert.equal(savedSacStamp.result.nativeHostFallbackReason, 'policy-blocked');

      const sacCached = await sacCall();
      assert.equal(sacInstallCalls, 1, 'second SAC startup must hit stamp cache');
      assert.equal(sacCached.fromStampCache, true);
      assert.equal(sacCached.fallbackToNodeHost, true);
      assert.equal(sacCached.fallbackMode, 'node-policy-blocked');
      assert.equal(sacCached.nativeHostFallbackReason, 'policy-blocked');

      const sacDoctorRep = await runFourLayerDoctor({
        desktopBackend: { bridgeState: 'connected', registeredTools: 26, uiaOk: true, screenshotOk: true, controlDirWritable: true },
        extensionPipe: { enabled: true, listener: { state: 'listening' }, secretReadable: true, configReadable: true, extensionHost: sacCached },
        extensionConnection: { enabled: true, connected: true, connectedBrowsers: [{ app: 'edge', version: '0.2.0' }] },
        targetProbe: { activeTabs: 1 },
      }, { locale: 'en', deps: { skipDefaultNativeCheck: true, platform: 'win32' } });
      assert.equal(sacDoctorRep.layers[1].code, 'NODE_HOST_FALLBACK_ACTIVE');

      // End-to-end real createHostDoctorProbes -> browserExtensionDiagnostics -> runFourLayerDoctor:
      // (a) stamp cache hit with policy-blocked fallback + listening pipe -> NODE_HOST_FALLBACK_ACTIVE (sanitized, no path leak)
      // (b) explicit/manual Node host selection (non policy-blocked) -> OK (never misreports policy fallback)
      // (c) real listener faults (storage_untrusted / listener error) take precedence over NODE_HOST_FALLBACK_ACTIVE
      const sacCtrlDir = path.join(root, 'sac-e2e-ctrl');
      mkdirSync(sacCtrlDir, { recursive: true });
      const sacCfgFile = path.join(sacCtrlDir, 'settings.json');
      const sacStateFile = path.join(sacCtrlDir, 'state.json');
      const sacExtStateFile = path.join(sacCtrlDir, 'browser-extension.json');
      writeFileSync(sacCfgFile, '{}');
      writeFileSync(sacStateFile, JSON.stringify({ active: 0 }));

      const makeRealSacProbes = (setupResult, { listenerStatePayload } = {}) => {
        writeFileSync(sacExtStateFile, JSON.stringify(listenerStatePayload));
        return createHostDoctorProbes({
          getDesired: () => normalizeSettings({ computerUseEnabled: true, browserEnabled: true, browserExtension: true }),
          getBridgeDiag: () => ({ state: 'connected', configuredToolCount: 26, registeredToolCount: 26 }),
          getConnection: () => ({}),
          getSelectionPending: () => 0,
          root: sacCtrlDir,
          runtime: {
            configFile: sacCfgFile,
            stateFile: sacStateFile,
            browserExtension: {
              secretFile: sacPaths.secretFile,
              stateFile: sacExtStateFile,
            },
          },
          getExtensionHostResult: () => setupResult,
          getExtensionHostState: async () => ({ registrations: { chrome: true, edge: true }, seen: {} }),
          getExtensionInProfiles: async () => ({ profiles: 1, installed: true, enabled: true }),
          getInstalledBrowsers: () => ['chrome', 'edge'],
        });
      };

      const sacChromeCached = await sacCall({ browsers: ['chrome'] });
      assert.equal(sacChromeCached.fromStampCache, undefined);
      const sacChromeStampHit = await sacCall({ browsers: ['chrome'] });
      assert.equal(sacChromeStampHit.fromStampCache, true);
      assert.deepEqual(sacChromeStampHit.registrations, { chrome: 'kept' });
      const probesWithLeakFields = makeRealSacProbes(
        {
          ...sacChromeStampHit,
          registrations: { chrome: 'kept', 'C:\\Users\\Victim\\bad': 'added', edge: 'C:\\leak\\path' },
          error: 'RAW_SECRET_ERROR_MUST_NOT_LEAK',
        },
        { listenerStatePayload: { listener: { state: 'listening' }, browsers: [] } },
      );
      const sanitizedHostProbe = await probesWithLeakFields.extensionHost();
      assert.deepEqual(
        sanitizedHostProbe,
        { fallbackToNodeHost: true, fallbackMode: 'node-policy-blocked', registrations: { chrome: 'kept' } },
        'probes.extensionHost must strictly allowlist policy fallback metadata and browser registrations without leaking paths or errors',
      );
      const realFallbackDoc = await runFourLayerDoctor(probesWithLeakFields, {
        locale: 'en',
        deps: { skipDefaultNativeCheck: true, platform: 'win32' },
      });
      assert.equal(realFallbackDoc.layers[1].code, 'NODE_HOST_FALLBACK_ACTIVE');
      assert.equal(realFallbackDoc.layers[1].status, 'ok');
      assert.equal(realFallbackDoc.layers[1].healthy, true);
      assert.equal(realFallbackDoc.layers[1].facts.fallbackToNodeHost, true);
      assert.equal(realFallbackDoc.layers[1].facts.fallbackMode, 'node-policy-blocked');
      assert.equal(JSON.stringify(realFallbackDoc).includes('RAW_SECRET_ERROR_MUST_NOT_LEAK'), false);
      assert.equal(JSON.stringify(realFallbackDoc).includes('Victim'), false);

      // (b) Explicit/manual Node host selection (non-policy-blocked) must NEVER misreport NODE_HOST_FALLBACK_ACTIVE
      for (const manualNodeRes of [
        { program: 'host.cmd', registrations: { chrome: 'kept' } },
        { program: 'host.cmd', fallbackToNodeHost: true, fallbackMode: 'explicit-node', registrations: { chrome: 'kept' } },
        { program: 'host.cmd', fallbackToNodeHost: true, registrations: { chrome: 'kept' } },
      ]) {
        const manualProbes = makeRealSacProbes(manualNodeRes, {
          listenerStatePayload: { listener: { state: 'listening' }, browsers: [] },
        });
        assert.equal(await manualProbes.extensionHost(), null, 'explicit/non-policy Node host must not be surfaced as policy fallback');
        const manualDoc = await runFourLayerDoctor(manualProbes, {
          locale: 'en',
          deps: { skipDefaultNativeCheck: true, platform: 'win32' },
        });
        assert.equal(manualDoc.layers[1].code, 'OK');
        assert.equal(manualDoc.layers[1].facts.fallbackToNodeHost, undefined);
      }

      // (c) Real listener / ACL errors take precedence over NODE_HOST_FALLBACK_ACTIVE
      const aclOverFallbackProbes = makeRealSacProbes(sacChromeStampHit, {
        listenerStatePayload: {
          listener: {
            state: 'error',
            reason: 'storage_untrusted',
            errorCode: 'WCU_STORAGE_ACL_DENIED',
            aclRuleHint: {
              kind: 'allow_rule',
              ruleSource: 'inherited',
              target: 'root',
              principal: 'local group: CodexSandboxUsers',
              rights: 'ReadData',
            },
          },
          browsers: [],
        },
      });
      const aclOverFallbackDoc = await runFourLayerDoctor(aclOverFallbackProbes, {
        locale: 'zh',
        deps: { skipDefaultNativeCheck: true, platform: 'win32' },
      });
      assert.equal(aclOverFallbackDoc.layers[1].code, 'STORAGE_ACL_DENIED');
      assert.equal(aclOverFallbackDoc.layers[1].status, 'error');
      assert.equal(aclOverFallbackDoc.layers[1].healthy, false);

      const errOverFallbackProbes = makeRealSacProbes(sacChromeStampHit, {
        listenerStatePayload: {
          listener: { state: 'error', errorCode: 'EPERM' },
          browsers: [],
        },
      });
      const errOverFallbackDoc = await runFourLayerDoctor(errOverFallbackProbes, {
        locale: 'en',
        deps: { skipDefaultNativeCheck: true, platform: 'win32' },
      });
      assert.equal(errOverFallbackDoc.layers[1].code, 'PIPE_LISTENER_ERROR');
      assert.equal(errOverFallbackDoc.layers[1].status, 'error');
      assert.equal(errOverFallbackDoc.layers[1].healthy, false);
    }

    // Custom WCU_DATA_DIR must NOT diverge extensionPathsLocal() from extensionPaths() (shared per-user extension root).
    {
      const isoDshHome = path.join(root, 'wcu-data-dir-dsh-home');
      const isoCustomDataDir = path.join(root, 'wcu-data-dir-custom');
      const isoLocalAppData = path.join(root, 'wcu-data-dir-local');
      mkdirSync(isoDshHome, { recursive: true });
      mkdirSync(isoCustomDataDir, { recursive: true });
      mkdirSync(isoLocalAppData, { recursive: true });
      const prevDshHome = process.env.DSH_HOME;
      const prevWcuDataDir = process.env.WCU_DATA_DIR;
      const prevLocalAppData = process.env.LOCALAPPDATA;
      try {
        process.env.DSH_HOME = isoDshHome;
        process.env.WCU_DATA_DIR = isoCustomDataDir;
        process.env.LOCALAPPDATA = isoLocalAppData;

        const sharedPaths = extensionPaths();
        const realIsoDshHome = realpathSync.native(isoDshHome);
        const realIsoCustomDataDir = realpathSync.native(isoCustomDataDir);
        assert.ok(sharedPaths.base.startsWith(realIsoDshHome), 'extensionPaths() resolves under shared DSH_HOME root');
        let envInstallCalls = 0;
        const envInstall = async ({ browsers }) => {
          envInstallCalls++;
          mkdirSync(sharedPaths.host, { recursive: true });
          mkdirSync(sharedPaths.extension, { recursive: true });
          writeFileSync(sharedPaths.secretFile, Buffer.alloc(32, 5));
          writeFileSync(sharedPaths.config, JSON.stringify({ pipe, secretFile: sharedPaths.secretFile, extensionDir: sharedPaths.installFolder }) + '\n');
          writeFileSync(path.join(sharedPaths.host, 'host.mjs'), '// copied');
          writeFileSync(path.join(sharedPaths.host, 'host.cmd'), '@echo off\r\n');
          const manifest = path.join(sharedPaths.host, `${hostName}.json`);
          writeFileSync(manifest, JSON.stringify({ name: hostName, path: programName }));
          writeFileSync(path.join(sharedPaths.host, programName), 'MZ-fake');
          writeFileSync(path.join(sharedPaths.extension, 'manifest.json'), JSON.stringify({ version: '0.2.0' }));
          return {
            pipe,
            secretFile: sharedPaths.secretFile,
            manifest,
            extension: sharedPaths.installFolder,
            extensionVersion: '0.2.0',
            program: programName,
            registrations: Object.fromEntries(browsers.map(b => [b, 'added'])),
          };
        };

        const fpAligned = computeExtensionHostFingerprint({
          pluginRoot: fakePluginRoot,
          executable: 'C:\\DSH\\DSH.exe',
          hostName,
          ids: ['pjibdllmlcihclpkkdagglpoghdnhdoi'],
          pipe,
          program: programName,
        });
        assert.equal(
          fpAligned.stampFile,
          path.join(sharedPaths.host, 'host-install-stamp.json'),
          'computeExtensionHostFingerprint must align with extensionPaths() under custom WCU_DATA_DIR',
        );
        assert.equal(fpAligned.stampFile.startsWith(realIsoCustomDataDir), false);

        await installExtensionHostWithStampCache({
          pluginRoot: fakePluginRoot,
          executable: 'C:\\DSH\\DSH.exe',
          hostName,
          ids: ['pjibdllmlcihclpkkdagglpoghdnhdoi'],
          browsers: ['edge'],
          pipe,
          install: envInstall,
        });
        assert.equal(envInstallCalls, 1);
        const secondEnvRes = await installExtensionHostWithStampCache({
          pluginRoot: fakePluginRoot,
          executable: 'C:\\DSH\\DSH.exe',
          hostName,
          ids: ['pjibdllmlcihclpkkdagglpoghdnhdoi'],
          browsers: ['edge'],
          pipe,
          install: envInstall,
        });
        assert.equal(envInstallCalls, 1, 'stamp cache must hit when WCU_DATA_DIR is set');
        assert.equal(secondEnvRes.fromStampCache, true);
      } finally {
        if (prevDshHome === undefined) delete process.env.DSH_HOME;
        else process.env.DSH_HOME = prevDshHome;
        if (prevWcuDataDir === undefined) delete process.env.WCU_DATA_DIR;
        else process.env.WCU_DATA_DIR = prevWcuDataDir;
        if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
        else process.env.LOCALAPPDATA = prevLocalAppData;
      }
    }

    results.b06StampCache = { passed: true, totalRealInstallCalls: installCalls };
  }

  // =========================================================================
  // 4. B06b: 250ms Settings Poll Stat + Zero-Alloc Short-Circuit Guard
  // =========================================================================
  {
    const patchFile = path.join(root, 'profile-patch.json');
    writeFileSync(patchFile, JSON.stringify({ mode: 'full', browserFirst: true }));

    let source = 'entry';
    let entryCfg = { mode: 'full', browserFirst: true, enabledTools: ['snapshot', 'click'] };
    let nsCfg = { mode: 'lite' };
    const volRef = createLiveReference(true);
    let statCalls = 0;
    let parseNormalizeCalls = 0;

    const guard = createSettingsPollGuard({
      getFilePath: () => patchFile,
      getSource: () => source,
      getNamespaceConfig: () => nsCfg,
      getEntryConfig: () => entryCfg,
      volatileEntries: [['browserFirst', volRef]],
      statFile: (fp) => {
        statCalls++;
        return fp && existsSync(fp) ? { mtimeMs: Math.trunc(readFileSync(fp).length * 1000) + mtimeBump, size: readFileSync(fp).length } : undefined;
      },
    });
    let mtimeBump = 0;

    const tick = () => {
      if (guard.hasChanged()) {
        parseNormalizeCalls++;
        normalizeSettings(entryCfg);
        JSON.stringify(entryCfg);
        guard.commitSnapshot();
      }
    };

    // Initial tick reads once
    tick();
    assert.equal(parseNormalizeCalls, 1);

    // 50 idle ticks -> 0 normalizeSettings / JSON.stringify calls!
    const statBeforeIdle = statCalls;
    for (let i = 0; i < 50; i++) tick();
    assert.equal(parseNormalizeCalls, 1, '50 idle 250ms polls must execute 0 normalizeSettings/JSON.stringify calls');
    assert.ok(statCalls > statBeforeIdle, 'idle ticks must still check lightweight file stat');

    // Change 1: file stat changes (mtime/size) -> triggers exactly 1 parse
    mtimeBump += 5000;
    writeFileSync(patchFile, JSON.stringify({ mode: 'full', browserFirst: true, indicatorPosition: 'bottom' }));
    tick();
    assert.equal(parseNormalizeCalls, 2, 'file stat change must trigger re-read');
    for (let i = 0; i < 10; i++) tick();
    assert.equal(parseNormalizeCalls, 2, 'returns immediately to 0-parse idle state');

    // Change 2: volatile reference updated in memory -> triggers 1 parse
    volRef[Symbol.for('cosmokit.volatile.write')](false);
    tick();
    assert.equal(parseNormalizeCalls, 3, 'volatile ref change must trigger re-read');
    tick();
    assert.equal(parseNormalizeCalls, 3);

    // Change 3: in-place mutation on entryCfg -> triggers 1 parse
    entryCfg.mode = 'lite';
    tick();
    assert.equal(parseNormalizeCalls, 4, 'in-place entry config mutation must be detected');

    // Change 4: explicit markDirty() (e.g. failed write retry or document-updated) -> triggers 1 parse
    guard.markDirty();
    tick();
    assert.equal(parseNormalizeCalls, 5);

    // Change 5: settingsSource switch entry -> namespace -> triggers 1 parse
    source = 'namespace';
    tick();
    assert.equal(parseNormalizeCalls, 6);
    for (let i = 0; i < 10; i++) tick();
    assert.equal(parseNormalizeCalls, 6);

    results.b06SettingsPollGuard = { passed: true, idleTicksSkipped: 70, totalParses: parseNormalizeCalls };
  }

  // =========================================================================
  // 5. B06c: Lazy Imports & learner TDZ Elimination
  // =========================================================================
  {
    const pluginSrc = readFileSync(path.join(REPO_ROOT, 'mcp', 'dsh-plugin.mjs'), 'utf8');
    const lazyModules = [
      './workflow-http.mjs',
      './workflow-recorder.mjs',
      './recipe-store.mjs',
      './test-cases.mjs',
      './doctor.mjs',
      './turn-report.mjs',
      './hyperv-relay.mjs',
      './vm-backends.mjs',
      './restart.mjs',
      './update-guard.mjs',
      './npm-update.mjs',
      './vision-check.mjs',
      './browser-check.mjs',
      './browser-signin-store.mjs',
    ];
    for (const mod of lazyModules) {
      const staticImportRe = new RegExp(`^import\\s+[\\s\\S]*?from\\s+['"]${mod.replace('.', '\\.')}['"]`, 'm');
      assert.equal(staticImportRe.test(pluginSrc), false, `${mod} must be lazily imported, not statically imported at top level`);
      assert.ok(pluginSrc.includes(`import('${mod}')`), `${mod} must be loaded via dynamic import()`);
    }

    // Verify all core exports remain intact
    for (const sym of [
      'name',
      'inject',
      'createLiveReference',
      'SettingsConfig',
      'Config',
      'REPAIRED_SETTINGS',
      'limitedErrorLog',
      'holdControlDir',
      'removeControlDir',
      'sweepControlDirs',
      'readDshLocale',
      'extractHandoffSuspendPayload',
      'matchHandoffVerifyTarget',
      'matchesHandoffVerifyTarget',
      'writeHandoffFocusRequest',
      'classifyWorkflowDraftKind',
      'extractActiveAppHint',
      'extractTargetWindowFromTimeline',
      'buildTurnReportAllowedImageDirs',
      'resolveHostRequestSessionId',
      'createHostWorkflowRoute',
      'createHostHandoffRoute',
      'createHostTurnReportRoute',
      'createHostHypervRoute',
      'createHostDoctorProbes',
      'createHandoffExecuteMiddleware',
      'attachWorkingAnchorToDecision',
      'compactHistoricalObservations',
      'createHostTaintBridge',
      'createIdleHibernationController',
      'bridgeConfig',
      'apply',
    ]) {
      assert.notEqual(dshPlugin[sym], undefined, `export ${sym} must not be missing`);
    }

    // Verify learner TDZ is eliminated: `let learner = null;` declared before EXPERIENCE_ROUTE handler
    const learnerDeclIdx = pluginSrc.indexOf('let learner = null;');
    const expRouteIdx = pluginSrc.indexOf('path: EXPERIENCE_ROUTE');
    const learnerAssignIdx = pluginSrc.indexOf('learner = installLearner(');
    assert.ok(learnerDeclIdx > 0, 'let learner = null; must be explicitly declared');
    assert.ok(learnerDeclIdx < expRouteIdx, 'learner must be declared before EXPERIENCE_ROUTE registration to avoid TDZ');
    assert.ok(expRouteIdx < learnerAssignIdx, 'assignment happens later without const TDZ');
    assert.equal(pluginSrc.includes('const learner = installLearner('), false, 'const learner TDZ declaration must be removed');

    // Verify lazy route factories work seamlessly on first HTTP request (returns 403 for untrusted req without crashing)
    for (const [label, handler] of [
      ['workflow', createHostWorkflowRoute({ env: process.env })],
      ['turn-report', createHostTurnReportRoute({ loadTurnTimeline: () => null })],
      ['hyperv', createHostHypervRoute({ settings: () => normalizeSettings({}), reconnect: async () => {} })],
    ]) {
      let status = 0;
      let body = '';
      await handler(
        { method: 'GET', url: '/test', headers: { host: 'evil.example.com' }, socket: { remoteAddress: '203.0.113.10' } },
        { writeHead(s) { status = s; }, end(b) { body = String(b ?? ''); } },
      );
      assert.equal(status, 403, `lazy ${label} route must initialize and enforce loopback guard on first request (got ${status}: ${body})`);
    }

    results.b06LazyImportsAndTdz = { passed: true, lazyModuleCount: lazyModules.length };
  }

  // =========================================================================
  // 6. B05: DirtyEditLedger Bridge (recordDirtyLedgerToolResult -> real ledger)
  // =========================================================================
  {
    const ledger = createDirtyEditLedger();
    const sid = 'sess-iter3-b05';

    // 6a. Desktop set_value with dirty '*' window title & MCP content wrapper -> updates real DirtyEditLedger (zero plaintext!)
    const pending1 = recordDirtyLedgerToolResult(ledger, {
      sessionId: sid,
      tool: 'mcp__wincu__windows_computer_use_set_value',
      args: {
        nativeWindowHandle: 4040,
        elementId: 'uia:rt:cell-b2',
        fieldLabel: 'Amount',
        value: 'TOP_SECRET_VALUE_42',
      },
      result: {
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            action: 'set_value',
            windowObservation: { hwnd: 4040, title: 'budget.xlsx* - Excel', processName: 'EXCEL.EXE' },
            v7: { v: 1, backend: 'uia', dispatch: 'sent', outcome: 'confirmed' },
          }),
        }],
      },
    });
    assert.ok(pending1, 'DirtyEditLedger must record pending commit after successful desktop set_value');
    assert.equal(pending1.uncommittedCount, 1);
    assert.equal(pending1.unsavedWindows.length, 1);
    assert.match(pending1.unsavedWindows[0].title, /budget\.xlsx\*/);
    assert.equal(JSON.stringify(pending1).includes('TOP_SECRET_VALUE_42'), false, 'DirtyEditLedger must NEVER retain plaintext input');

    // End-to-end pre-step working anchor integration picks up dirtyLedger reminder
    const decision = attachWorkingAnchorToDecision(
      { kind: 'enter', messages: [] },
      { sessionId: sid, steps: [] },
      { dirtyLedger: ledger, sessionId: sid },
    );
    const anchorText = decision.messages[0]?.content?.[0]?.text ?? '';
    assert.match(anchorText, /UNSAVED:.*budget\.xlsx/i, `pre-step anchor must surface dirtyLedger reminder, got: ${anchorText}`);

    // 6b. Failed / blocked tool result must NOT corrupt dirtyLedger
    const failedLedger = createDirtyEditLedger();
    const blockedRes = recordDirtyLedgerToolResult(failedLedger, {
      sessionId: 'sess-blocked',
      tool: 'windows_computer_use_type_text',
      args: { nativeWindowHandle: 5050, text: 'blocked' },
      result: {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify({ ok: false, verification: 'blocked', v7: { outcome: 'rejected' } }) }],
      },
    });
    assert.equal(blockedRes, null);
    assert.equal(failedLedger.getPendingCommit('sess-blocked'), null);

    // 6c. Ctrl+S keypress clears unsaved window + uncommitted fields
    const afterSave = recordDirtyLedgerToolResult(ledger, {
      sessionId: sid,
      tool: 'mcp__wincu__windows_computer_use_keypress',
      args: { nativeWindowHandle: 4040, keys: 'Ctrl+S' },
      result: {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'keypress', v7: { backend: 'uia', outcome: 'confirmed' } }) }],
      },
    });
    assert.equal(afterSave, null, 'Ctrl+S must clear dirty window and uncommitted edit');
    assert.equal(ledger.getPendingCommit(sid), null);

    // 6d. Browser inline edit wrapped in `{ value: { content: [...] } }` + Enter commit clear
    const browserPending = recordDirtyLedgerToolResult(ledger, {
      sessionId: sid,
      tool: 'windows_computer_use_type_text',
      args: { browserTab: 't7', elementId: 't7:e12', text: 'PRIVATE_NOTE_88' },
      result: {
        isError: false,
        value: {
          content: [{
            type: 'text',
            text: JSON.stringify({ ok: true, action: 'type_text', browserTab: 't7', v7: { backend: 'cdp', outcome: 'confirmed' } }),
          }],
        },
      },
    });
    assert.equal(browserPending?.uncommittedCount, 1);
    assert.equal(JSON.stringify(browserPending).includes('PRIVATE_NOTE_88'), false);
    const afterEnter = recordDirtyLedgerToolResult(ledger, {
      sessionId: sid,
      tool: 'windows_computer_use_keypress',
      args: { browserTab: 't7', keys: 'Enter' },
      result: { isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, browserTab: 't7', v7: { backend: 'cdp', outcome: 'confirmed' } }) }] },
    });
    assert.equal(afterEnter, null, 'Enter keypress must clear browser uncommitted field');

    // 6e. list_windows observes dirty title appearing and disappearing after save
    recordDirtyLedgerToolResult(ledger, {
      sessionId: sid,
      tool: 'windows_computer_use_list_windows',
      args: {},
      result: {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify({ ok: true, windows: [{ nativeWindowHandle: 7777, title: '*notes.txt - Notepad', processName: 'notepad.exe' }] }) }],
      },
    });
    assert.equal(ledger.getPendingCommit(sid)?.unsavedWindows?.length, 1);
    recordDirtyLedgerToolResult(ledger, {
      sessionId: sid,
      tool: 'windows_computer_use_list_windows',
      args: {},
      result: {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify({ ok: true, windows: [{ nativeWindowHandle: 7777, title: 'notes.txt - Notepad', processName: 'notepad.exe' }] }) }],
      },
    });
    assert.equal(ledger.getPendingCommit(sid), null, 'clean window title in list_windows must clear unsaved window');

    // 6f. batch action records successful sub-steps into dirtyLedger
    const batchPending = recordDirtyLedgerToolResult(ledger, {
      sessionId: sid,
      tool: 'windows_computer_use_batch',
      args: {
        nativeWindowHandle: 8888,
        steps: [
          { action: 'set_value', arguments: { elementId: 'uia:rt:memo', value: 'SECRET_BATCH_VAL' } },
          { action: 'click', arguments: { elementId: 'uia:rt:missing' } },
        ],
      },
      result: {
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            action: 'batch',
            results: [
              { ok: true, action: 'set_value', windowObservation: { hwnd: 8888, title: 'draft.docx* - Word' } },
              { ok: false, action: 'click', error: 'ELEMENT_NOT_FOUND' },
            ],
          }),
        }],
      },
    });
    assert.equal(batchPending?.uncommittedCount, 1);
    assert.equal(batchPending?.unsavedWindows?.length, 1);
    assert.equal(JSON.stringify(batchPending).includes('SECRET_BATCH_VAL'), false);

    // 6g. R2 P1-4: Array keys (['ctrl', 's'] & ['Enter']) clear DirtyEditLedger cleanly
    const arrLedger = createDirtyEditLedger();
    const arrSid = 'sess-r2-array-keys';
    const arrDirty = recordDirtyLedgerToolResult(arrLedger, {
      sessionId: arrSid,
      tool: 'mcp__wincu__windows_computer_use_set_value',
      args: { nativeWindowHandle: 9200, elementId: 'uia:rt:editor', value: 'SECRET_ARRAY_KEY_TEXT' },
      result: {
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            action: 'set_value',
            windowObservation: { hwnd: 9200, title: '*notes.txt - Notepad', processName: 'notepad.exe' },
            v7: { v: 1, backend: 'uia', dispatch: 'sent', outcome: 'confirmed' },
          }),
        }],
      },
    });
    assert.equal(arrDirty?.uncommittedCount, 1);
    assert.equal(arrDirty?.unsavedWindows?.length, 1);
    const afterArrayCtrlS = recordDirtyLedgerToolResult(arrLedger, {
      sessionId: arrSid,
      tool: 'mcp__wincu__windows_computer_use_keypress',
      args: { nativeWindowHandle: 9200, keys: ['ctrl', 's'] },
      result: {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'keypress', v7: { backend: 'uia', outcome: 'confirmed' } }) }],
      },
    });
    assert.equal(afterArrayCtrlS, null, "array keys: ['ctrl', 's'] must clear DirtyEditLedger unsaved window & edits");
    assert.equal(arrLedger.getPendingCommit(arrSid), null);

    // Browser array keys: ['Enter'] clears uncommitted browser field
    const brDirty = recordDirtyLedgerToolResult(arrLedger, {
      sessionId: arrSid,
      tool: 'windows_computer_use_type_text',
      args: { browserTab: 't9', elementId: 't9:e5', text: 'SECRET_BR_VAL' },
      result: { isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, browserTab: 't9', v7: { backend: 'cdp', outcome: 'confirmed' } }) }] },
    });
    assert.equal(brDirty?.uncommittedCount, 1);
    const afterArrEnter = recordDirtyLedgerToolResult(arrLedger, {
      sessionId: arrSid,
      tool: 'windows_computer_use_keypress',
      args: { browserTab: 't9', keys: ['Enter'] },
      result: { isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, browserTab: 't9', v7: { backend: 'cdp', outcome: 'confirmed' } }) }] },
    });
    assert.equal(afterArrEnter, null, "array keys: ['Enter'] must clear browser uncommitted field");

    // 6h. R2 P1-4: batch reads runBatch's `parsed.steps`, skips `ok: false` failed steps,
    //     and extracts per-step windowObservation / registeredArtifact / saved
    const stepsLedger = createDirtyEditLedger();
    const stepsSid = 'sess-r2-batch-steps';
    const partialBatchPending = recordDirtyLedgerToolResult(stepsLedger, {
      sessionId: stepsSid,
      tool: 'windows_computer_use_batch',
      args: {
        nativeWindowHandle: 9300,
        steps: [
          { action: 'set_value', arguments: { elementId: 'uia:rt:body', value: 'SECRET_STEP_EDIT' } },
          { action: 'keypress', arguments: { keys: ['ctrl', 's'] } },
        ],
      },
      result: {
        isError: true,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: false,
            action: 'batch',
            planned: 2,
            completed: 1,
            stopReason: 'error',
            steps: [
              { index: 1, action: 'set_value', ok: true, windowObservation: { hwnd: 9300, title: 'spec.docx* - Word', processName: 'WINWORD.EXE' } },
              { index: 2, action: 'keypress', ok: false, error: 'KEYPRESS_DISPATCH_FAILED' },
            ],
          }),
        }],
      },
    });
    assert.equal(partialBatchPending?.uncommittedCount, 1, 'successful step 1 in parsed.steps must be recorded even when batch stops on step 2');
    assert.equal(partialBatchPending?.unsavedWindows?.length, 1, 'step 1 windowObservation in parsed.steps must record dirty window');
    assert.match(partialBatchPending?.unsavedWindows?.[0]?.title ?? '', /spec\.docx\*/);
    assert.equal(JSON.stringify(partialBatchPending).includes('SECRET_STEP_EDIT'), false);

    // Step with registeredArtifact in parsed.steps clears dirty window
    const afterArtifactBatch = recordDirtyLedgerToolResult(stepsLedger, {
      sessionId: stepsSid,
      tool: 'windows_computer_use_batch',
      args: {
        nativeWindowHandle: 9300,
        steps: [{ action: 'bridge_wait_dialog', arguments: { expectedKind: 'file_save', confirm: true } }],
      },
      result: {
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            action: 'batch',
            planned: 1,
            completed: 1,
            stopReason: 'completed',
            steps: [
              { index: 1, action: 'bridge_wait_dialog', ok: true, dialogHandle: 9399, dialogKind: 'file_save', registeredArtifact: { id: 'art-spec-1' } },
            ],
          }),
        }],
      },
    });
    assert.equal(afterArtifactBatch, null, 'registeredArtifact in parsed.steps must clear dirty window');

    // Step with saved:true in parsed.steps clears dirty window; failed saved:true step is skipped
    recordDirtyLedgerToolResult(stepsLedger, {
      sessionId: stepsSid,
      tool: 'windows_computer_use_set_value',
      args: { nativeWindowHandle: 9400, elementId: 'uia:rt:sheet', value: 'SECRET_SHEET' },
      result: {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'set_value', windowObservation: { hwnd: 9400, title: 'ledger.xlsx* - Excel' } }) }],
      },
    });
    assert.equal(stepsLedger.getPendingCommit(stepsSid)?.unsavedWindows?.length, 1);
    const failedSaveBatch = recordDirtyLedgerToolResult(stepsLedger, {
      sessionId: stepsSid,
      tool: 'windows_computer_use_batch',
      args: { nativeWindowHandle: 9400, steps: [{ action: 'click', arguments: { name: 'Save' } }] },
      result: {
        isError: true,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: false,
            action: 'batch',
            completed: 0,
            stopReason: 'error',
            steps: [{ index: 1, action: 'click', ok: false, saved: true, error: 'CLICK_FAILED' }],
          }),
        }],
      },
    });
    assert.equal(failedSaveBatch, null, 'all-failed batch returns null without clearing ledger');
    assert.equal(stepsLedger.getPendingCommit(stepsSid)?.unsavedWindows?.length, 1, 'failed saved:true step must NOT clear dirty window');
    const okSaveBatch = recordDirtyLedgerToolResult(stepsLedger, {
      sessionId: stepsSid,
      tool: 'windows_computer_use_batch',
      args: { nativeWindowHandle: 9400, steps: [{ action: 'click', arguments: { name: 'Save' } }] },
      result: {
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            action: 'batch',
            completed: 1,
            stopReason: 'completed',
            steps: [{ index: 1, action: 'click', ok: true, saved: true }],
          }),
        }],
      },
    });
    assert.equal(okSaveBatch, null, 'ok:true saved:true step in parsed.steps must clear dirty window');
    assert.equal(stepsLedger.getPendingCommit(stepsSid), null);

    results.b05DirtyLedger = { passed: true };
  }

  // =========================================================================
  // 7. B11: Custom Browser Registration ('chromium' & 'chrome' / Vivaldi)
  // =========================================================================
  {
    const browserFixtures = path.join(root, 'custom-browsers');
    const chromiumDir = path.join(browserFixtures, 'Chromium', 'Application');
    const vivaldiDir = path.join(browserFixtures, 'Vivaldi', 'Application');
    const geckoFakeDir = path.join(browserFixtures, 'GeckoFake');
    const electronFakeDir = path.join(browserFixtures, 'ElectronFake');
    mkdirSync(path.join(chromiumDir, '134.0.0.1'), { recursive: true });
    mkdirSync(path.join(vivaldiDir, '7.0.3495.20'), { recursive: true });
    mkdirSync(geckoFakeDir, { recursive: true });
    mkdirSync(electronFakeDir, { recursive: true });

    const chromiumExe = path.join(chromiumDir, 'chromium.exe');
    const vivaldiExe = path.join(vivaldiDir, 'vivaldi.exe');
    const geckoFakeExe = path.join(geckoFakeDir, 'chromium.exe');
    const electronFakeExe = path.join(electronFakeDir, 'vivaldi.exe');

    writeFileSync(chromiumExe, 'fixture');
    writeFileSync(path.join(chromiumDir, '134.0.0.1', 'chrome.dll'), 'fixture');
    writeFileSync(vivaldiExe, 'fixture');
    writeFileSync(path.join(vivaldiDir, '7.0.3495.20', 'vivaldi.dll'), 'fixture');
    writeFileSync(geckoFakeExe, 'fixture');
    writeFileSync(path.join(geckoFakeDir, 'chrome.dll'), 'fixture');
    writeFileSync(path.join(geckoFakeDir, 'application.ini'), '[App]\nID={ec8030f7-c20a-464f-9b0e-13a3a9e97384}\n');
    writeFileSync(electronFakeExe, 'fixture');

    // Resolution accepts Chromium ('chromium') & Vivaldi ('chrome') and rejects Gecko/Electron/UNC
    assert.equal(resolveCustomExtensionBrowser(chromiumExe), 'chromium');
    assert.equal(resolveCustomExtensionBrowser(vivaldiExe), 'chrome');
    assert.equal(resolveCustomExtensionBrowser('D:\\Any\\chromium.exe', { lookup: () => 'chromium' }), 'chromium');
    assert.equal(resolveCustomExtensionBrowser('D:\\Any\\vivaldi.exe', { lookup: () => 'chrome' }), 'chrome');
    assert.equal(resolveCustomExtensionBrowser(geckoFakeExe), null, 'Gecko disguised as chromium.exe must be rejected');
    assert.equal(resolveCustomExtensionBrowser(electronFakeExe), null, 'Electron app without Chromium DLL must be rejected');
    assert.equal(resolveCustomExtensionBrowser('\\\\server\\share\\chromium.exe'), null, 'UNC path must be rejected');

    // resolveExtensionBrowsersFor includes 'chromium' for Chromium and 'chrome' for Vivaldi
    assert.deepEqual(
      resolveExtensionBrowsersFor({ browserApp: 'custom', browserPath: chromiumExe }, { env: {} }),
      ['chromium'],
    );
    assert.deepEqual(
      resolveExtensionBrowsersFor({ browserApp: 'custom', browserPath: vivaldiExe }, { env: {} }),
      ['chrome'],
    );

    // register_custom_browser handler accepts 'chromium' and Vivaldi ('chrome') without whitelist rejection
    const regChromium = createRegisterCustomBrowserHandler({
      getLatestSettings: () => normalizeSettings({ browserApp: 'custom', browserPath: chromiumExe }),
      isExtensionSetupEnabled: () => true,
      setupExtensionHost: async () => ({ registrations: { chromium: 'added' } }),
    });
    const resChromium = await regChromium();
    assert.equal(resChromium.ok, true);
    assert.equal(resChromium.registered, true);
    assert.equal(resChromium.browser, 'chromium');
    assert.equal(resChromium.reason, undefined);

    const regVivaldi = createRegisterCustomBrowserHandler({
      getLatestSettings: () => normalizeSettings({ browserApp: 'custom', browserPath: vivaldiExe }),
      isExtensionSetupEnabled: () => true,
      setupExtensionHost: async () => ({ registrations: { chrome: 'kept' } }),
    });
    const resVivaldi = await regVivaldi();
    assert.equal(resVivaldi.ok, true);
    assert.equal(resVivaldi.registered, true);
    assert.equal(resVivaldi.browser, 'chrome');

    // Failed registry write for 'chromium' reports honest registry_write_failed
    const regChromiumFail = createRegisterCustomBrowserHandler({
      getLatestSettings: () => normalizeSettings({ browserApp: 'custom', browserPath: chromiumExe }),
      isExtensionSetupEnabled: () => true,
      setupExtensionHost: async () => ({ registrations: { chromium: 'failed' } }),
    });
    const resFail = await regChromiumFail();
    assert.equal(resFail.ok, false);
    assert.equal(resFail.registered, false);
    assert.equal(resFail.reason, 'registry_write_failed');

    // Unsupported custom browser reports unsupported_custom_browser
    const regUnsupported = createRegisterCustomBrowserHandler({
      getLatestSettings: () => normalizeSettings({ browserApp: 'custom', browserPath: electronFakeExe }),
      isExtensionSetupEnabled: () => true,
      setupExtensionHost: async () => ({ registrations: {} }),
    });
    const resUnsup = await regUnsupported();
    assert.equal(resUnsup.ok, false);
    assert.equal(resUnsup.reason, 'unsupported_custom_browser');

    // Doctor L3 extensionConnection probe handles custom 'chromium' (unregistered -> fix, then registered -> healthy)
    const probeCtrl = path.join(root, 'b11-doctor');
    mkdirSync(path.join(probeCtrl, 'ext-host'), { recursive: true });
    writeFileSync(path.join(probeCtrl, 'settings.json'), '{}');
    writeFileSync(path.join(probeCtrl, 'browser-extension.json'), JSON.stringify({ browsers: [], listener: { state: 'listening' } }));

    const makeChromiumProbes = (registered, enabled) => createHostDoctorProbes({
      getDesired: () => normalizeSettings({ computerUseEnabled: true, browserEnabled: true, browserExtension: true, browserApp: 'custom', browserPath: chromiumExe }),
      getBridgeDiag: (_s, configured) => ({ registeredToolCount: configured }),
      getConnection: () => ({}),
      getSelectionPending: () => 0,
      root: probeCtrl,
      runtime: {
        configFile: path.join(probeCtrl, 'settings.json'),
        stateFile: path.join(probeCtrl, 'state.json'),
        browserExtension: {
          secretFile: path.join(probeCtrl, 'ext-host', 'secret'),
          stateFile: path.join(probeCtrl, 'browser-extension.json'),
        },
        browserSignInPending: () => false,
      },
      getExtensionHostResult: () => null,
      getExtensionHostState: async () => ({ registrations: { chromium: registered, chrome: false }, seen: {} }),
      getExtensionInProfiles: async (b) => b === 'chromium'
        ? { profiles: 1, installed: true, enabled }
        : { profiles: 0, installed: false, enabled: false },
      getInstalledBrowsers: () => [],
      getHandoffSnapshot: () => ({ privacyCurtain: false, state: 'idle' }),
      getHibernationState: () => ({ hibernated: false, hibernationCount: 0 }),
      platform: 'win32',
      inWsl: false,
    });

    const unregRep = await runFourLayerDoctor(makeChromiumProbes(false, true), { deps: { platform: 'win32' } });
    assert.equal(unregRep.layers[2].code, 'CUSTOM_PROFILE_UNREGISTERED');
    assert.equal(unregRep.layers[2].fix?.action, 'register_custom_browser');

    const regExtConn = await makeChromiumProbes(true, true).extensionConnection();
    assert.equal(regExtConn.customProfileRegistered, true, 'registered custom chromium must be recognized');
    assert.equal(regExtConn.customProfileExtensionEnabled, true, 'enabled extension in custom chromium profile must be recognized');

    results.b11CustomChromiumAndVivaldi = { passed: true };
  }

  // =========================================================================
  // 8. Live apply() End-to-End Wiring:
  //    - Zero learner TDZ when /api/experience is hit during webServer mount
  //    - tools/execute -> real DirtyEditLedger -> agent/pre-step reminder -> Ctrl+S clear
  //    - agent/pre-step quantized compaction + decoupled image retention
  // =========================================================================
  {
    const disposers = [];
    const hooks = new Map();
    const routes = new Map();
    let earlyExpGetStatus = 0;
    let earlyExpGetBody = null;
    let earlyExpPostStatus = 0;
    let earlyExpPostBody = null;
    let earlyExpPromise = Promise.resolve();

    const makeCtx = () => {
      const ctx = {
        fiber: { entry: { options: { config: {} } } },
        logger: { info() {}, warn() {}, error() {} },
        tools: { schemas: () => [] },
        get: () => undefined,
        emit() {},
        effect(fn) {
          const cleanup = fn();
          if (typeof cleanup === 'function') disposers.push(cleanup);
          return () => {};
        },
        on(event, handler) {
          const list = hooks.get(event) ?? [];
          list.push(handler);
          hooks.set(event, list);
          return () => {};
        },
        inject(names, fn) {
          if (names.length === 1 && names[0] === 'webServer') {
            const owner = {
              ...ctx,
              webServer: {
                port: 0,
                register({ path: routePath, handler }) {
                  routes.set(routePath, handler);
                  // Immediately invoke EXPERIENCE_ROUTE BEFORE apply() reaches learner = installLearner(...)
                  // to prove zero TDZ ReferenceError during early host startup!
                  if (routePath === '/dsh-computer-use-win/api/experience') {
                    earlyExpPromise = (async () => {
                      await handler(
                        {
                          method: 'GET',
                          url: routePath,
                          headers: { host: '127.0.0.1:7000', 'x-wcu-request': '1' },
                          socket: { remoteAddress: '127.0.0.1' },
                        },
                        {
                          writeHead(s) { earlyExpGetStatus = s; },
                          end(b) { earlyExpGetBody = JSON.parse(String(b)); },
                        },
                      );
                      const postReq = {
                        method: 'POST',
                        url: routePath,
                        headers: { host: '127.0.0.1:7000', 'x-wcu-request': '1', 'content-type': 'application/json' },
                        socket: { remoteAddress: '127.0.0.1' },
                        async *[Symbol.asyncIterator]() {
                          yield Buffer.from(JSON.stringify({ op: 'review' }));
                        },
                      };
                      await handler(postReq, {
                        writeHead(s) { earlyExpPostStatus = s; },
                        end(b) { earlyExpPostBody = JSON.parse(String(b)); },
                      });
                    })();
                  }
                  return () => routes.delete(routePath);
                },
              },
            };
            fn(owner);
          }
          return () => {};
        },
        plugin() {
          return {
            dispose: async () => {},
            await: async () => {},
            then: (resolve) => Promise.resolve().then(resolve),
          };
        },
      };
      return ctx;
    };

    const runChain = async (eventName, args, finalFn) => {
      const list = hooks.get(eventName) ?? [];
      let idx = 0;
      const invoke = async () => {
        if (idx >= list.length) return await finalFn();
        const fn = list[idx++];
        return await fn(...args, invoke);
      };
      return await invoke();
    };

    // Build an isolated, offline-hermetic pluginRoot with a minimal @deepseek-ai/dsh-mcp-client stub
    // so apply() runs cleanly without requiring an external DSH installation.
    const livePluginRoot = path.join(root, 'live-apply-plugin');
    const livePeers = path.join(livePluginRoot, 'node_modules', '@deepseek-ai');
    mkdirSync(path.join(livePeers, 'dsh-mcp-client'), { recursive: true });
    cpSync(path.join(REPO_ROOT, 'mcp'), path.join(livePluginRoot, 'mcp'), {
      recursive: true,
      filter: (src) => !/^FILE_(LOG|INDEX|HISTORY)\./.test(path.basename(String(src))) && !String(src).endsWith('.file-log.lock'),
    });
    cpSync(path.join(REPO_ROOT, 'package.json'), path.join(livePluginRoot, 'package.json'));
    for (const pkg of ['schemastery', 'cosmokit']) {
      symlinkSync(path.join(REPO_ROOT, 'node_modules', '@deepseek-ai', pkg), path.join(livePeers, pkg), 'junction');
    }
    writeFileSync(
      path.join(livePeers, 'dsh-mcp-client', 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh-mcp-client', version: '0.2.2', type: 'module', main: './index.mjs' }),
    );
    writeFileSync(
      path.join(livePeers, 'dsh-mcp-client', 'index.mjs'),
      'export const name = "dsh-mcp-client-stub"; export function apply() {}\n',
    );
    const liveAdapter = await import(pathToFileURL(path.join(livePluginRoot, 'mcp', 'dsh-plugin.mjs')).href);

    const liveCtx = makeCtx();
    try {
      await liveAdapter.apply(liveCtx, {
        computerUseEnabled: true,
        browserEnabled: true,
        browserExtension: false,
        indicatorEnabled: false,
        progressOverlayEnabled: false,
        taskListMode: 'auto',
      });
      await earlyExpPromise;

      // 8a. Early /api/experience GET & POST before installLearner() -> zero TDZ, valid JSON
      assert.equal(earlyExpGetStatus, 200, 'early GET /api/experience before installLearner must not throw TDZ');
      assert.equal(earlyExpGetBody?.ok, true);
      assert.equal(earlyExpPostStatus, 200, 'early POST /api/experience reviewNow before installLearner must not throw TDZ');
      assert.equal(earlyExpPostBody?.started, false);

      // 8b. Live tools/execute -> DirtyEditLedger -> agent/pre-step reminder -> Ctrl+S clear
      const liveSid = 'sess-live-apply-b05';
      const fakeAgent = { id: liveSid, session: { id: liveSid }, phase: { kind: 'running', turn: 1 } };
      await runChain(
        'tools/execute',
        [{
          name: 'mcp__wincu__windows_computer_use_set_value',
          arguments: JSON.stringify({ nativeWindowHandle: 9100, elementId: 'uia:rt:title', value: 'SECRET_LIVE_TEXT' }),
          agent: fakeAgent,
        }],
        async () => ({
          isError: false,
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              action: 'set_value',
              windowObservation: { hwnd: 9100, title: 'report.docx* - Word', processName: 'WINWORD.EXE' },
              v7: { v: 1, backend: 'uia', dispatch: 'sent', outcome: 'confirmed' },
            }),
          }],
        }),
      );

      const preStepDirty = await runChain(
        'agent/pre-step',
        [{ agent: fakeAgent, turn: 1, messages: [{ role: 'user', content: [{ type: 'text', text: 'Continue editing' }] }] }],
        async () => ({ kind: 'enter', messages: [] }),
      );
      const joinedDirty = JSON.stringify(preStepDirty.messages);
      assert.match(joinedDirty, /UNSAVED:.*report\.docx/i, `live apply() tools/execute must feed dirtyLedger into agent/pre-step, got: ${joinedDirty}`);
      assert.equal(joinedDirty.includes('SECRET_LIVE_TEXT'), false, 'live dirty reminder must never contain plaintext value');

      // Ctrl+S clears dirty state
      await runChain(
        'tools/execute',
        [{
          name: 'mcp__wincu__windows_computer_use_keypress',
          arguments: JSON.stringify({ nativeWindowHandle: 9100, keys: 'Ctrl+S' }),
          agent: fakeAgent,
        }],
        async () => ({
          isError: false,
          content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'keypress', v7: { backend: 'uia', outcome: 'confirmed' } }) }],
        }),
      );

      const preStepClean = await runChain(
        'agent/pre-step',
        [{ agent: fakeAgent, turn: 1, messages: [{ role: 'user', content: [{ type: 'text', text: 'Done' }] }] }],
        async () => ({ kind: 'enter', messages: [] }),
      );
      assert.doesNotMatch(JSON.stringify(preStepClean.messages), /UNSAVED:|UNCOMMITTED:/, 'Ctrl+S through live tools/execute must clear dirtyLedger');

      // 8c. Live agent/pre-step compacts 6 screenshots to latest 1 full-res + keeps prefix stable at step 7
      const sixShots = Array.from({ length: 6 }, (_, i) => makeObsMessage(i + 1, { withImage: true, tool: 'screenshot' }));
      const sevenShots = [...sixShots, makeObsMessage(7, { withImage: true, tool: 'screenshot' })];
      const dec6 = await runChain(
        'agent/pre-step',
        [{ agent: fakeAgent, turn: 1, messages: [] }],
        async () => ({ kind: 'enter', messages: sixShots }),
      );
      const dec7 = await runChain(
        'agent/pre-step',
        [{ agent: fakeAgent, turn: 1, messages: [] }],
        async () => ({ kind: 'enter', messages: sevenShots }),
      );
      assert.equal(countInlineImagesInMessages(dec6.messages), 1, 'live agent/pre-step must retain only 1 full-res screenshot at stride boundary');
      assert.deepEqual(
        dec7.messages.slice(0, sixShots.length),
        dec6.messages.slice(0, sixShots.length),
        'live agent/pre-step must preserve byte-identical KV-cache prefix from step 6 to step 7',
      );
      // 8d. R2 P2-3: Lazy routes (UPDATE_READY, VISION_CHECK, BROWSER_CHECK) wrapped in registerRoute
      //     catch dynamic import() failures cleanly with HTTP 500 JSON instead of escaping to webServer
      const pluginSrc = readFileSync(path.join(REPO_ROOT, 'mcp', 'dsh-plugin.mjs'), 'utf8');
      assert.equal(pluginSrc.includes('forceNextExtensionInstall'), false, 'shared mutable forceNextExtensionInstall boolean must be removed');
      for (const routeSym of ['UPDATE_READY_ROUTE', 'VISION_CHECK_ROUTE', 'BROWSER_CHECK_ROUTE']) {
        assert.match(pluginSrc, new RegExp(`registerRoute\\(\\s*${routeSym}\\s*,`), `${routeSym} must be registered via registerRoute`);
      }
      assert.equal(typeof routes.get('/dsh-computer-use-win/api/update-ready'), 'function');
      assert.equal(typeof routes.get('/dsh-computer-use-win/api/vision-check'), 'function');
      assert.equal(typeof routes.get('/dsh-computer-use-win/api/browser-check'), 'function');

      // Remove vision-check.mjs in the isolated temp plugin copy so dynamic import() throws!
      rmSync(path.join(livePluginRoot, 'mcp', 'vision-check.mjs'), { force: true });
      let lazyFailStatus = 0;
      let lazyFailBody = '';
      await routes.get('/dsh-computer-use-win/api/vision-check')(
        {
          method: 'POST',
          url: '/dsh-computer-use-win/api/vision-check',
          headers: { host: '127.0.0.1:7000', 'x-wcu-request': '1' },
          socket: { remoteAddress: '127.0.0.1' },
        },
        {
          destroyed: false,
          writableEnded: false,
          headersSent: false,
          writeHead(s) { lazyFailStatus = s; this.headersSent = true; },
          end(b) { lazyFailBody = String(b ?? ''); this.writableEnded = true; },
        },
      );
      assert.equal(lazyFailStatus, 500, 'lazy import failure on VISION_CHECK_ROUTE must be caught and return HTTP 500');
      assert.deepEqual(JSON.parse(lazyFailBody), { ok: false, error: 'WCU_HOST_REQUEST_FAILED' });

      // Live tools/execute with array keys: ['ctrl', 's'] also clears DirtyEditLedger end-to-end
      await runChain(
        'tools/execute',
        [{
          name: 'mcp__wincu__windows_computer_use_set_value',
          arguments: JSON.stringify({ nativeWindowHandle: 9101, elementId: 'uia:rt:doc', value: 'SECRET_LIVE_ARR' }),
          agent: fakeAgent,
        }],
        async () => ({
          isError: false,
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              action: 'set_value',
              windowObservation: { hwnd: 9101, title: 'live-arr.txt* - Notepad', processName: 'notepad.exe' },
              v7: { v: 1, backend: 'uia', dispatch: 'sent', outcome: 'confirmed' },
            }),
          }],
        }),
      );
      await runChain(
        'tools/execute',
        [{
          name: 'mcp__wincu__windows_computer_use_keypress',
          arguments: JSON.stringify({ nativeWindowHandle: 9101, keys: ['ctrl', 's'] }),
          agent: fakeAgent,
        }],
        async () => ({
          isError: false,
          content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'keypress', v7: { backend: 'uia', outcome: 'confirmed' } }) }],
        }),
      );
      const preStepCleanArr = await runChain(
        'agent/pre-step',
        [{ agent: fakeAgent, turn: 1, messages: [{ role: 'user', content: [{ type: 'text', text: 'Verify clean' }] }] }],
        async () => ({ kind: 'enter', messages: [] }),
      );
      assert.doesNotMatch(JSON.stringify(preStepCleanArr.messages), /UNSAVED:|UNCOMMITTED:/, "live tools/execute keypress with keys: ['ctrl', 's'] must clear dirtyLedger");
    } finally {
      for (const dispose of disposers.reverse()) {
        try { dispose(); } catch {}
      }
    }

    results.liveApplyEndToEnd = { passed: true };
  }

  // =========================================================================
  // 9. Wave-3D R2 P1-5: Serialized forceExtensionHostSetup concurrency safety
  // =========================================================================
  {
    const deferred = () => {
      let resolve, reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    };

    // 9a. Same-tick microtask race: forceSetup() followed immediately by ensure() NEVER loses force:true
    {
      const calls = [];
      let inFlight = 0;
      let maxConcurrent = 0;
      const ctrl = createSerializedExtensionHostController({
        browsersFor: (s) => s.browsers,
        install: async (browsers, { force }) => {
          inFlight++;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          calls.push({ browsers: [...browsers], force: Boolean(force) });
          await new Promise((r) => setTimeout(r, 10));
          inFlight--;
          return { registrations: Object.fromEntries(browsers.map((b) => [b, 'added'])) };
        },
      });
      const pForce = ctrl.forceSetup({ browsers: ['chrome', 'edge'] });
      const pEnsure = ctrl.ensure({ browsers: ['chrome', 'edge'] });
      await Promise.all([pForce, pEnsure]);
      assert.equal(maxConcurrent, 1, 'install must remain strictly serialized');
      assert.equal(calls.length, 1, 'ensure() on same browsers coalesces onto in-flight forceSetup()');
      assert.equal(calls[0].force, true, 'forceSetup() must NEVER be downgraded to force:false by concurrent ensure()');
    }

    // 9b. In-flight ensure() + concurrent forceSetup() on SAME browsers:
    //     forceSetup() MUST wait for ensure() to finish and then run with force:true (never coalesced!)
    {
      const calls = [];
      let inFlight = 0;
      let maxConcurrent = 0;
      const gate1 = deferred();
      const gate2 = deferred();
      let idx = 0;
      const ctrl = createSerializedExtensionHostController({
        browsersFor: (s) => s.browsers,
        install: async (browsers, { force }) => {
          const myIdx = ++idx;
          inFlight++;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          calls.push({ phase: 'start', idx: myIdx, browsers: [...browsers], force: Boolean(force) });
          if (myIdx === 1) await gate1.promise;
          else await gate2.promise;
          calls.push({ phase: 'end', idx: myIdx, force: Boolean(force) });
          inFlight--;
          return { registrations: Object.fromEntries(browsers.map((b) => [b, 'kept'])), callIdx: myIdx, forced: force };
        },
      });

      const pEnsure = ctrl.ensure({ browsers: ['chrome'] });
      await new Promise((r) => setTimeout(r, 5));
      const pForce = ctrl.forceSetup({ browsers: ['chrome'] });
      // Release job 1 first, then job 2
      gate1.resolve();
      await new Promise((r) => setTimeout(r, 5));
      gate2.resolve();
      const [ensureRes, forceRes] = await Promise.all([pEnsure, pForce]);
      assert.equal(maxConcurrent, 1, 'in-flight ensure and forceSetup must NEVER overlap');
      assert.equal(ensureRes.forced, false);
      assert.equal(forceRes.forced, true, 'concurrent forceSetup must execute its own force:true install after ensure settles');
      assert.deepEqual(
        calls.map((c) => `${c.phase}:${c.idx}:${c.force}`),
        ['start:1:false', 'end:1:false', 'start:2:true', 'end:2:true'],
      );
    }

    // 9c. In-flight forceSetup() + concurrent ensure() for extra browser + failing forceSetup recovery:
    //     forceSetup's force:true MUST NOT leak into subsequent ensure()!
    {
      const calls = [];
      let inFlight = 0;
      let maxConcurrent = 0;
      const gateForce = deferred();
      let failNext = false;
      const ctrl = createSerializedExtensionHostController({
        browsersFor: (s) => s.browsers,
        install: async (browsers, { force }) => {
          inFlight++;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          calls.push({ browsers: [...browsers], force: Boolean(force) });
          try {
            if (calls.length === 1) await gateForce.promise;
            if (failNext) {
              failNext = false;
              throw new Error('SIMULATED_INSTALL_ERR');
            }
            return { registrations: Object.fromEntries(browsers.map((b) => [b, 'added'])), forced: force };
          } finally {
            inFlight--;
          }
        },
      });

      const pForce = ctrl.forceSetup({ browsers: ['chrome'] });
      const pEnsureExtra = ctrl.ensure({ browsers: ['chrome', 'chromium'] });
      gateForce.resolve();
      await Promise.all([pForce, pEnsureExtra]);
      assert.equal(maxConcurrent, 1);
      assert.equal(calls.length, 2);
      assert.equal(calls[0].force, true);
      assert.equal(calls[1].force, false, 'forceSetup() must NEVER leak force:true to subsequent ensure()');

      // Failed forceSetup rejects to caller, resets getResult() to null, and next ensure runs with force:false
      failNext = true;
      await assert.rejects(ctrl.forceSetup({ browsers: ['chrome'] }), /SIMULATED_INSTALL_ERR/);
      assert.equal(ctrl.getResult(), null);
      const recovered = await ctrl.ensure({ browsers: ['chrome'] });
      assert.equal(recovered.forced, false);
      assert.equal(calls[calls.length - 1].force, false);
    }

    // 9d. Issue #208: ACL / reparse-point install rejections preserve redacted nativeHostIssue
    //     without leaking raw paths/SIDs/accounts/PS stacks, stay retryable, clear on recovery,
    //     and never let a stale generation overwrite a newer generation.
    {
      let mode = 'acl';
      let calls = 0;
      const warnings = [];
      const ctrl = createSerializedExtensionHostController({
        browsersFor: (s) => s.browsers,
        logger: { warn: (...args) => warnings.push(args.join(' ')), info() {} },
        install: async (browsers) => {
          calls++;
          if (mode === 'acl') {
            throw new Error(
              'Use a private NTFS folder for DSH data. Check inherited Allow rule on root for S-1-5-11 (Authenticated Users) (Modify, Synchronize). See README [WCU-ACL].\nAt E:\\AI\\DeepSeekHarness\\home\\dsh-computer-use-win\\check.ps1:78 char:5',
            );
          }
          if (mode === 'reparse') {
            const err = new Error('Refusing symlink or junction at extension storage root: E:\\AI\\DeepSeekHarness\\home\\dsh-computer-use-win');
            err.code = 'ELOOP';
            throw err;
          }
          return { registrations: Object.fromEntries(browsers.map((b) => [b, 'added'])) };
        },
      });

      // ensure() failure keeps redacted acl-failed issue + sanitized aclRuleHint and stays retryable
      await ctrl.ensure({ browsers: ['chrome'] });
      const aclRes = await Promise.resolve(ctrl.getResult());
      assert.deepEqual(aclRes, {
        nativeHostIssue: 'acl-failed',
        aclRuleHint: {
          kind: 'allow_rule',
          ruleSource: 'inherited',
          target: 'root',
          sidMarker: '(Authenticated Users)',
          principal: 'Authenticated Users',
          rights: 'Modify, Synchronize',
          unresolvedSid: false,
        },
      });
      assert.equal(JSON.stringify(aclRes).includes('S-1-5-11'), false, 'Controller summary must never leak SIDs');
      assert.equal(JSON.stringify(aclRes).includes('DeepSeekHarness'), false, 'Controller summary must never leak raw paths');
      assert.ok(warnings.some((w) => w.includes('setup failed')), 'ensure() still logs warning');

      // Second ensure() retries (not locked out) and transitions cleanly to reparse-point
      mode = 'reparse';
      await ctrl.ensure({ browsers: ['chrome'] });
      assert.equal(calls, 2, 'ensure() must remain retryable after ACL failure');
      assert.deepEqual(await Promise.resolve(ctrl.getResult()), { nativeHostIssue: 'reparse-point' });

      // forceSetup() still rejects to caller while keeping redacted issue + sanitized aclRuleHint on getResult()
      mode = 'acl';
      await assert.rejects(ctrl.forceSetup({ browsers: ['chrome'] }), /\[WCU-ACL\]/);
      assert.deepEqual(await Promise.resolve(ctrl.getResult()), {
        nativeHostIssue: 'acl-failed',
        aclRuleHint: {
          kind: 'allow_rule',
          ruleSource: 'inherited',
          target: 'root',
          sidMarker: '(Authenticated Users)',
          principal: 'Authenticated Users',
          rights: 'Modify, Synchronize',
          unresolvedSid: false,
        },
      });

      // Issue #219: CodexSandboxUsers inherited local group preserves allowlisted principal without leaking raw S-1-5-21-* SID
      const codexCtrl = createSerializedExtensionHostController({
        browsersFor: (s) => s.browsers,
        install: async () => {
          throw new Error(
            'Use a private NTFS folder for DSH data. Check inherited Allow rule on root for S-1-5-21-123456-789012-345678-1009 [local group: CodexSandboxUsers] (ReadAndExecute, Synchronize). See README [WCU-ACL].',
          );
        },
      });
      await codexCtrl.ensure({ browsers: ['chrome', 'edge'] });
      const codexRes = await Promise.resolve(codexCtrl.getResult());
      assert.deepEqual(codexRes, {
        nativeHostIssue: 'acl-failed',
        aclRuleHint: {
          kind: 'allow_rule',
          ruleSource: 'inherited',
          target: 'root',
          sidMarker: '[local group: CodexSandboxUsers]',
          principal: 'local group: CodexSandboxUsers',
          rights: 'ReadAndExecute, Synchronize',
          unresolvedSid: false,
        },
      });
      assert.equal(JSON.stringify(codexRes).includes('S-1-5-21-123456'), false, 'CodexSandboxUsers hint must never leak raw SID');

      // Explicit nativeHostIssue errors must also preserve sanitized aclRuleHint (from error.aclRuleHint or error.message)
      const explicitHintCtrl = createSerializedExtensionHostController({
        browsersFor: (s) => s.browsers,
        install: async () => {
          const err = new Error('Explicit ACL error for S-1-5-21-999-888-777-1009');
          err.nativeHostIssue = 'acl-failed';
          err.aclRuleHint = {
            kind: 'allow_rule',
            ruleSource: 'inherited',
            target: 'root',
            sid: 'S-1-5-21-999-888-777-1009',
            sidMarker: '[local group: CodexSandboxUsers]',
            principal: 'local group: CodexSandboxUsers',
            rights: 'ReadAndExecute, Synchronize',
          };
          throw err;
        },
      });
      await explicitHintCtrl.ensure({ browsers: ['chrome'] });
      const explicitHintRes = await Promise.resolve(explicitHintCtrl.getResult());
      assert.equal(explicitHintRes?.nativeHostIssue, 'acl-failed');
      assert.equal(explicitHintRes?.aclRuleHint?.principal, 'local group: CodexSandboxUsers');
      assert.equal(JSON.stringify(explicitHintRes).includes('S-1-5-21-999'), false, 'Explicit aclRuleHint must stay stripped of raw SID');

      // Recovery via ensure() clears stale failure immediately
      mode = 'ok';
      const okRes = await ctrl.ensure({ browsers: ['chrome'] });
      assert.equal(okRes.registrations.chrome, 'added');
      const liveAfterOk = await Promise.resolve(ctrl.getResult());
      assert.equal(liveAfterOk?.nativeHostIssue, undefined);
      assert.equal(liveAfterOk?.registrations?.chrome, 'added');

      // P2-2 negative test: ordinary EACCES with "Junction" in directory path must NOT misclassify as reparse-point
      const pathFragCtrl = createSerializedExtensionHostController({
        browsersFor: (s) => s.browsers,
        install: async () => {
          const err = new Error("EACCES: permission denied, mkdir 'E:\\JunctionLab\\dsh-computer-use-win'");
          err.code = 'EACCES';
          throw err;
        },
      });
      await pathFragCtrl.ensure({ browsers: ['chrome'] });
      assert.equal(await Promise.resolve(pathFragCtrl.getResult()), null, 'Path containing "Junction" must not misclassify as reparse-point');

      // Generation guard: queued forceSetup() success must not be overwritten by older ensure() ACL rejection,
      // and an in-flight diagnostic holding the older tracked promise gets null (never another generation's summary).
      const gate1 = deferred();
      const gate2 = deferred();
      let seq = 0;
      const raceCtrl = createSerializedExtensionHostController({
        browsersFor: (s) => s.browsers,
        install: async (browsers) => {
          const id = ++seq;
          if (id === 1) {
            await gate1.promise;
            throw new Error('Use a private NTFS folder for DSH data. See README [WCU-ACL].');
          }
          await gate2.promise;
          return { registrations: Object.fromEntries(browsers.map((b) => [b, 'added'])) };
        },
      });
      const pSlowFail = raceCtrl.ensure({ browsers: ['chrome'] });
      const capturedStaleTracked = raceCtrl.getResult();
      await new Promise((r) => setTimeout(r, 5));
      const pNewOk = raceCtrl.forceSetup({ browsers: ['chrome'] });
      gate1.resolve();
      await pSlowFail;
      assert.equal(await capturedStaleTracked, null, 'Stale in-flight promise must resolve to null, never leaking another generation summary');
      gate2.resolve();
      const raceWinner = await pNewOk;
      assert.equal(raceWinner.registrations.chrome, 'added');
      const raceFinal = await Promise.resolve(raceCtrl.getResult());
      assert.equal(raceFinal?.nativeHostIssue, undefined);
      assert.equal(raceFinal?.registrations?.chrome, 'added');
    }

    results.r2SerializedForceExtensionHost = { passed: true };
  }

  // =========================================================================
  // 10. Wave-3D R2 P2-2: learned-index subdir recipe quick-sig + omitted-turn cooldown recovery
  // =========================================================================
  {
    const lrBase = path.join(root, 'r2-learned-index');
    const lrEnv = {
      ...process.env,
      DSH_HOME: path.join(lrBase, 'dsh-home'),
      WCU_EXPERIENCE_DIR: path.join(lrBase, 'experience'),
      WCU_TEST_CASE_DIR: path.join(lrBase, 'test-cases'),
      WCU_LEARNED_INDEX_FILE: path.join(lrBase, 'learned-index.json'),
      WCU_RECIPES_DIR: path.join(lrBase, 'recipes'),
      WCU_CONTROL_DIR: path.join(lrBase, 'control'),
    };
    const recipeRoots = resolveRecipeRoots(lrEnv);
    const siteDir = path.join(recipeRoots.installedDir, 'acme-portal');
    mkdirSync(siteDir, { recursive: true });
    const manifestPath = path.join(siteDir, 'manifest.json');
    const makeManifest = (summaryText) => ({
      schemaVersion: 'dsh-site-recipe/v1',
      site: 'acme-portal',
      version: '1.0.0',
      title: 'Acme Portal',
      description: summaryText,
      author: 'test',
      license: 'MIT',
      match: {
        origins: ['https://portal.acme.example'],
        domains: ['portal.acme.example'],
        pathPrefixes: ['/search'],
      },
      commands: {
        lookup: {
          summary: summaryText,
          aliases: ['acme lookup'],
          risk: { readOnly: true, level: 'read', sideEffects: [] },
          parameters: {
            q: { type: 'string', required: true, minLength: 1, maxLength: 64 },
          },
          steps: [
            {
              type: 'navigate',
              urlTemplate: 'https://portal.acme.example/search',
              origin: 'https://portal.acme.example',
              queryParams: [{ name: 'q', paramKey: 'q', required: true, maxLen: 64 }],
            },
            {
              type: 'extract',
              mode: 'single',
              containerSelector: '#result',
              fields: { title: { selector: 'h1', attr: 'text', maxLen: 120 } },
            },
          ],
        },
      },
    });

    writeFileSync(manifestPath, JSON.stringify(makeManifest('Initial Acme summary v1'), null, 2));
    const idx1 = await readOrRebuildLearnedIndex(lrEnv);
    const idx2 = await readOrRebuildLearnedIndex(lrEnv);
    assert.equal(idx1, idx2, 'unchanged recipe subdir must still hit 3s in-process cache');
    const rec1 = idx1.entries.find((e) => e.kind === 'recipe' && e.site === 'acme-portal');
    assert.ok(rec1, 'installed/<site>/manifest.json must be indexed');
    assert.match(rec1.name, /Initial Acme summary v1/);

    // Edit installed/acme-portal/manifest.json in-place immediately (< 100ms, inside 3s TTL!)
    // without touching installedDir itself -> must immediately invalidate quickSig & rebuild!
    writeFileSync(manifestPath, JSON.stringify(makeManifest('Updated Acme summary v2 with brand new details'), null, 2));
    const futureTime = new Date(Date.now() + 5000);
    utimesSync(manifestPath, futureTime, futureTime);
    const idx3 = await readOrRebuildLearnedIndex(lrEnv);
    assert.notEqual(idx3, idx2, 'editing installed/<site>/manifest.json must immediately invalidate 3s cache');
    const rec3 = idx3.entries.find((e) => e.kind === 'recipe' && e.site === 'acme-portal');
    assert.match(rec3?.name ?? '', /Updated Acme summary v2/, 'refreshed learned index must immediately reflect edited subdir recipe');

    // Omitted-turn cooldown recovery in createSessionRecallTracker (no permanent lockout!)
    const omitTracker = createSessionRecallTracker({ cooldownTurns: 3 });
    const cand = [{ id: 'note-app:win:notepad', kind: 'note' }];
    assert.equal(omitTracker.filterCandidates('sess-noturn', cand).length, 1, 'turn 1 (omitted) allows recall');
    omitTracker.markRecalled('sess-noturn', cand);
    assert.equal(omitTracker.filterCandidates('sess-noturn', cand).length, 0, 'turn 2 (omitted) suppressed');
    assert.equal(omitTracker.filterCandidates('sess-noturn', cand).length, 0, 'turn 3 (omitted) suppressed');
    assert.equal(omitTracker.filterCandidates('sess-noturn', cand).length, 1, 'turn 4 (omitted, +3 turns) MUST recover from cooldown');
    omitTracker.markRecalled('sess-noturn', cand);
    assert.equal(omitTracker.filterCandidates('sess-noturn', cand).length, 0, 'turn 5 (immediately after re-recall) suppressed again');
    assert.equal(omitTracker.filterCandidates('sess-noturn', cand).length, 0, 'turn 6 suppressed');
    assert.equal(omitTracker.filterCandidates('sess-noturn', cand).length, 1, 'turn 7 (+3 turns after re-recall) recovers again');

    // End-to-end applyLearnedRecallPreStep with omitted turn recovers after cooldownTurns=3
    await learning.saveNote(
      { key: 'win:r2notepad', label: 'R2Notepad', kind: 'window' },
      { text: '保存前检查编码选项为 UTF-8。', source: 'user' },
      lrEnv,
    );
    await syncLearnedIndex(lrEnv);
    const e2eTracker = createSessionRecallTracker({ cooldownTurns: 3 });
    const noteMsg = [{ id: 'u-r2n', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '在 R2Notepad 里保存编码设置' }] }];
    const pre1 = await applyLearnedRecallPreStep({
      messages: noteMsg,
      decision: { kind: 'enter', messages: noteMsg },
      sessionState: { computerUse: true, browser: true },
      globalSettings: { learningMode: 'explicit' },
      recallTracker: e2eTracker,
      sessionId: 'sess-e2e-noturn',
      env: lrEnv,
    });
    assert.equal(pre1.messages.length, 2, 'omitted-turn call 1 recalls');
    for (const stepNum of [2, 3]) {
      const sup = await applyLearnedRecallPreStep({
        messages: noteMsg,
        decision: { kind: 'enter', messages: noteMsg },
        sessionState: { computerUse: true, browser: true },
        globalSettings: { learningMode: 'explicit' },
        recallTracker: e2eTracker,
        sessionId: 'sess-e2e-noturn',
        env: lrEnv,
      });
      assert.equal(sup.messages.length, 1, `omitted-turn call ${stepNum} suppressed inside cooldown=3`);
    }
    const pre4 = await applyLearnedRecallPreStep({
      messages: noteMsg,
      decision: { kind: 'enter', messages: noteMsg },
      sessionState: { computerUse: true, browser: true },
      globalSettings: { learningMode: 'explicit' },
      recallTracker: e2eTracker,
      sessionId: 'sess-e2e-noturn',
      env: lrEnv,
    });
    assert.equal(pre4.messages.length, 2, 'omitted-turn call 4 must recover from cooldown instead of permanently locking out');

    results.r2LearnedIndexSubdirAndCooldown = { passed: true };
  }

  // =========================================================================
  // 11. Wave-3D R2 P2-4: workflow-healing multi-layer same-controlType ancestor className alignment
  // =========================================================================
  {
    const multiPaneBundle = buildUiaSelectorBundle({
      windowSpec: { processName: 'excel', windowClass: 'XLMAIN', windowTitle: 'budget.xlsx - Excel' },
      controlType: 'Button',
      name: '导出',
      ancestorSig: [{ controlType: 'Pane', className: 'RibbonHostPane' }],
      patterns: ['Invoke'],
    });
    const multiPaneStep = {
      surface: 'desktop',
      type: 'desktop_click',
      actionIntent: 'readonly_nav',
      risky: false,
      windowSpec: multiPaneBundle.windowSpec,
      uiaBundle: multiPaneBundle,
    };
    const outerMatchCand = {
      runtimeId: 'rt:r2-outer-match',
      processName: 'excel',
      windowClass: 'XLMAIN',
      windowTitle: 'budget.xlsx - Excel',
      controlType: 'Button',
      name: '导出',
      // Inner Pane has a different className; outer Pane matches expected RibbonHostPane!
      ancestorSig: [
        { controlType: 'Pane', className: 'InnerWrapperPane' },
        { controlType: 'Pane', className: 'RibbonHostPane' },
      ],
      patterns: ['Invoke'],
      isEnabled: true,
      isOffscreen: false,
    };
    const wrongPaneCand = {
      runtimeId: 'rt:r2-wrong-pane',
      processName: 'excel',
      windowClass: 'XLMAIN',
      windowTitle: 'budget.xlsx - Excel',
      controlType: 'Button',
      name: '导出',
      ancestorSig: [
        { controlType: 'Pane', className: 'InnerWrapperPane' },
        { controlType: 'Pane', className: 'FooterStatusPane' },
      ],
      patterns: ['Invoke'],
      isEnabled: true,
      isOffscreen: false,
    };
    const healed = evaluateUiaHealing({
      step: multiPaneStep,
      candidates: [wrongPaneCand, outerMatchCand],
      budgetRemaining: 3,
      workflowName: 'excel-multi-pane',
      workflowDigest: 'e'.repeat(64),
    });
    assert.equal(healed.healed, true, `multi-layer Pane ancestor exact outer match must heal without penalty, got: ${JSON.stringify(healed)}`);
    assert.equal(healed.target.runtimeId, 'rt:r2-outer-match');
    assert.ok(
      healed.match.matchedSignals.includes('ancestorClassName'),
      'outer matching Pane ancestor must earn ancestorClassName bonus via .some()',
    );

    results.r2WorkflowHealingMultiLayerAncestors = { passed: true };
  }

  // =========================================================================
  // 12. applySettings() Doctor cache invalidation wiring & non-stale GET /api/doctor
  // =========================================================================
  {
    const pluginSrc = readFileSync(path.join(REPO_ROOT, 'mcp', 'dsh-plugin.mjs'), 'utf8');
    const applySettingsIdx = pluginSrc.indexOf('const applySettings = (next, nextJson, reconnectOptions) => {');
    const restoreIdx = pluginSrc.indexOf('const restoreControlFiles =', applySettingsIdx);
    assert.ok(applySettingsIdx > 0 && restoreIdx > applySettingsIdx, 'must locate applySettings block');
    const applySettingsBody = pluginSrc.slice(applySettingsIdx, restoreIdx);
    const invalidateMatches = [...applySettingsBody.matchAll(/invalidateAllDoctorCaches\(\s*\{\s*preserveWritable:\s*true\s*\}\s*\)/g)];
    assert.ok(
      invalidateMatches.length >= 2,
      `applySettings() must invalidate doctor caches on settings change and after bridge replacement, found ${invalidateMatches.length}`,
    );

    const cacheCtrlDir = path.join(root, 'doctor-cache-invalidation');
    mkdirSync(cacheCtrlDir, { recursive: true });
    const cacheCfgFile = path.join(cacheCtrlDir, 'settings.json');
    const cacheStateFile = path.join(cacheCtrlDir, 'state.json');
    const cacheExtHostDir = path.join(cacheCtrlDir, 'ext-host');
    mkdirSync(cacheExtHostDir, { recursive: true });
    const cacheSecretFile = path.join(cacheExtHostDir, 'secret');
    writeFileSync(cacheSecretFile, Buffer.alloc(32, 3));
    writeFileSync(cacheCfgFile, '{}');
    writeFileSync(cacheStateFile, JSON.stringify({ active: 0 }));

    let desiredState = normalizeSettings({ computerUseEnabled: true, browserEnabled: true, browserExtension: true });
    const probes = createHostDoctorProbes({
      getDesired: () => desiredState,
      getBridgeDiag: () => ({ state: 'connected', configuredToolCount: 26, registeredToolCount: 26 }),
      getConnection: () => ({}),
      getSelectionPending: () => 0,
      root: cacheCtrlDir,
      runtime: {
        configFile: cacheCfgFile,
        stateFile: cacheStateFile,
        browserExtension: { secretFile: cacheSecretFile, stateFile: path.join(cacheCtrlDir, 'browser-extension.json') },
      },
      getExtensionDiagnostics: async () => ({ listener: { state: 'listening' }, connected: false, connectedBrowsers: [] }),
      getExtensionHostState: async () => ({ registrations: { edge: true }, seen: {} }),
      getExtensionInProfiles: async () => ({ profiles: 1, installed: true, enabled: true }),
      getInstalledBrowsers: () => ['edge'],
    });
    const doctorHandler = createDoctorHttpHandler({
      probes,
      trustedRequest: () => true,
      cacheTtlMs: 15000,
    });
    const callDoctorGet = async () => {
      let status = 0;
      let body = '';
      await doctorHandler(
        { method: 'GET', url: '/dsh-computer-use-win/api/doctor?locale=en', headers: { 'x-wcu-request': '1' } },
        { writeHead: (s) => { status = s; }, end: (d) => { body = String(d ?? ''); } },
      );
      assert.equal(status, 200);
      return JSON.parse(body);
    };
    const beforeChange = await callDoctorGet();
    assert.equal(beforeChange.layers[1].code, 'OK');
    assert.equal(beforeChange.layers[2].code, 'EXT_NOT_CONNECTED');
    const cachedBefore = await callDoctorGet();
    assert.equal(cachedBefore.cached, true);

    // Simulate applySettings(): update desired settings and invalidate both probe + HTTP caches
    desiredState = normalizeSettings({ computerUseEnabled: true, browserEnabled: true, browserExtension: false });
    probes.invalidateCache({ preserveWritable: true });
    doctorHandler.invalidateCache();

    const afterChange = await callDoctorGet();
    assert.notEqual(afterChange.cached, true, 'GET /api/doctor after settings change must not serve stale cached report');
    assert.equal(afterChange.layers[1].code, 'EXTENSION_DISABLED');
    assert.equal(afterChange.layers[2].code, 'EXTENSION_DISABLED');

    results.applySettingsDoctorCacheInvalidation = { passed: true };
  }

  // ---------------------------------------------------------------------------
  // 13. Issue #246: non-default registered Firefox discovery wiring in dsh-plugin
  //     (resolveExtensionBrowsersAsync, controller + stamp cache, Doctor L2/L3)
  // ---------------------------------------------------------------------------
  {
    // Sync resolveExtensionBrowsersFor stays pure for synthetic empty env while
    // resolveExtensionBrowsersAsync merges deduplicated registered Firefox.
    assert.deepEqual(
      resolveExtensionBrowsersFor({ browserApp: 'edge' }, { env: {} }),
      [],
      'Sync resolveExtensionBrowsersFor with empty env must not touch real OS registry',
    );
    let detectCalls = 0;
    assert.deepEqual(
      await resolveExtensionBrowsersAsync({ browserApp: 'edge' }, {
        env: {},
        inWsl: false,
        platform: 'win32',
        detectFirefox: async () => { detectCalls++; return true; },
      }),
      ['firefox'],
    );
    assert.equal(detectCalls, 1);

    // Mixed standard Edge + registered Firefox
    const stdEdgeRoot = path.join(root, 'issue246-std-edge');
    mkdirSync(path.join(stdEdgeRoot, 'Microsoft', 'Edge', 'Application'), { recursive: true });
    writeFileSync(path.join(stdEdgeRoot, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), '');
    assert.deepEqual(
      await resolveExtensionBrowsersAsync({ browserApp: 'auto' }, {
        env: { ProgramFiles: stdEdgeRoot },
        inWsl: false,
        platform: 'win32',
        detectFirefox: async () => true,
      }),
      ['edge', 'firefox'],
    );

    // Fast-path skips: standard Firefox present, custom Firefox configured, WSL, or non-win32
    const stdFxRoot = path.join(root, 'issue246-std-fx');
    mkdirSync(path.join(stdFxRoot, 'Mozilla Firefox'), { recursive: true });
    writeFileSync(path.join(stdFxRoot, 'Mozilla Firefox', 'firefox.exe'), '');
    let skippedCalls = 0;
    const mustNotCall = async () => { skippedCalls++; return true; };
    assert.deepEqual(
      await resolveExtensionBrowsersAsync({ browserApp: 'auto' }, {
        env: { ProgramFiles: stdFxRoot },
        inWsl: false,
        platform: 'win32',
        detectFirefox: mustNotCall,
      }),
      ['firefox'],
    );
    assert.deepEqual(
      await resolveExtensionBrowsersAsync({ browserApp: 'auto' }, {
        env: {},
        inWsl: true,
        platform: 'win32',
        detectFirefox: mustNotCall,
      }),
      [],
    );
    assert.equal(skippedCalls, 0, 'Standard Firefox and WSL must skip registered Firefox probe');

    // Controller ensure/forceSetup accepts pre-resolved browsers array while preserving
    // sync browsersFor contract, attemptedBrowsers dedup, and stamp cache completeness.
    const stampPluginRoot = path.join(root, 'issue246-stamp-plugin');
    mkdirSync(path.join(stampPluginRoot, 'extension'), { recursive: true });
    mkdirSync(path.join(stampPluginRoot, 'extension-host'), { recursive: true });
    writeFileSync(path.join(stampPluginRoot, 'extension', 'manifest.json'), JSON.stringify({ version: '0.2.0' }));
    writeFileSync(path.join(stampPluginRoot, 'extension-host', 'host.mjs'), '// host\n');
    const stampLocalAppData = path.join(root, 'issue246-stamp-localappdata');
    const stampPaths = extensionPaths(stampLocalAppData);
    mkdirSync(stampPaths.host, { recursive: true });
    mkdirSync(stampPaths.extension, { recursive: true });
    writeFileSync(path.join(stampPaths.host, 'host.mjs'), '// host\n');
    writeFileSync(path.join(stampPaths.host, 'host.cmd'), '@echo off\r\n');
    writeFileSync(path.join(stampPaths.host, 'host-config.json'), JSON.stringify({ pipe: '\\\\.\\pipe\\test246' }));
    writeFileSync(path.join(stampPaths.host, 'secret'), Buffer.alloc(32, 7));
    writeFileSync(path.join(stampPaths.extension, 'manifest.json'), JSON.stringify({ version: '0.2.0' }));

    const installedBatches = [];
    const ctrl246 = createSerializedExtensionHostController({
      browsersFor: () => ['edge'],
      install: async (browsers, { force }) => {
        installedBatches.push({ browsers: [...browsers], force });
        return installExtensionHostWithStampCache({
          pluginRoot: stampPluginRoot,
          localAppData: stampLocalAppData,
          browsers,
          native: false,
          force,
          install: async ({ browsers: targetBrowsers }) => ({
            program: 'host.cmd',
            registrations: Object.fromEntries(targetBrowsers.map(b => [b, 'added'])),
          }),
        });
      },
    });
    const resEdgeOnly = await ctrl246.ensure({ browserApp: 'auto' }, { browsers: ['edge'] });
    assert.deepEqual(resEdgeOnly.registrations, { edge: 'added' });
    // Now non-default Firefox is discovered: ensure must register full ['edge', 'firefox'] list and update stamp.
    const resWithFx = await ctrl246.ensure({ browserApp: 'auto' }, { browsers: ['edge', 'firefox'] });
    assert.deepEqual(resWithFx.registrations, { edge: 'added', firefox: 'added' });
    // Repeat ensure with same resolved list must hit attemptedBrowsers without re-running install.
    await ctrl246.ensure({ browserApp: 'auto' }, { browsers: ['edge', 'firefox'] });
    assert.equal(installedBatches.length, 2);
    assert.deepEqual(installedBatches[1].browsers, ['edge', 'firefox']);
    // forceSetup with resolved list passes full list including firefox and force=true.
    const resForced = await ctrl246.forceSetup({ browserApp: 'auto' }, { browsers: ['edge', 'firefox'] });
    assert.deepEqual(resForced.registrations, { edge: 'added', firefox: 'added' });
    assert.equal(installedBatches.length, 3);
    assert.equal(installedBatches[2].force, true);

    // R1-P1 sequencing & stale-probe guards inside createSerializedExtensionHostController:
    // a) Old ensure probe hangs and eventually resolves true (['edge','firefox']) AFTER a newer
    //    forceSetup(fresh=true) resolves false (['edge']) -> ONLY force['edge'] runs; latest stays edge-only.
    {
      let releaseOldEnsure;
      const seqInstalls = [];
      const seqCtrl = createSerializedExtensionHostController({
        browsersFor: () => ['edge'],
        discoverBrowsers: ({ fresh }) => {
          if (!fresh) {
            return new Promise((resolve) => { releaseOldEnsure = () => resolve(['edge', 'firefox']); });
          }
          return Promise.resolve(['edge']);
        },
        install: async (browsers, { force }) => {
          seqInstalls.push({ browsers: [...browsers], force });
          return { registrations: Object.fromEntries(browsers.map(b => [b, 'added'])) };
        },
      });
      const ensureP = seqCtrl.ensure({ browserApp: 'default' });
      const forceRes = await seqCtrl.forceSetup({ browserApp: 'default' });
      assert.deepEqual(forceRes.registrations, { edge: 'added' });
      releaseOldEnsure();
      await ensureP;
      assert.deepEqual(seqInstalls, [{ browsers: ['edge'], force: true }], 'Superseded slow ensure(true) must never install after force(false)');
      const latestAfter = await seqCtrl.getResult();
      assert.deepEqual(latestAfter.registrations, { edge: 'added' }, 'latest must reflect newer force(false), not stale Firefox');
    }

    // b) Dual forceSetup resolving out of order: slow force #1 (['edge','firefox']) superseded by
    //    fast force #2 (['edge']) must NOT run install #1 and must resolve to force #2's outcome
    //    (including propagating force #2's nativeHostIssue/error without empty success).
    {
      let releaseForce1;
      let forceCall = 0;
      const dualInstalls = [];
      const dualCtrl = createSerializedExtensionHostController({
        browsersFor: () => ['edge'],
        discoverBrowsers: () => {
          forceCall++;
          if (forceCall === 1) {
            return new Promise((resolve) => { releaseForce1 = () => resolve(['edge', 'firefox']); });
          }
          return Promise.resolve(['edge']);
        },
        install: async (browsers, { force }) => {
          dualInstalls.push({ browsers: [...browsers], force });
          return { registrations: Object.fromEntries(browsers.map(b => [b, 'added'])), nativeHostIssue: 'acl-failed' };
        },
      });
      const f1 = dualCtrl.forceSetup({ browserApp: 'default' });
      const f2Res = await dualCtrl.forceSetup({ browserApp: 'default' });
      assert.equal(f2Res.nativeHostIssue, 'acl-failed');
      releaseForce1();
      const f1Res = await f1;
      assert.deepEqual(dualInstalls, [{ browsers: ['edge'], force: true }], 'Superseded force #1 must never invoke install');
      assert.equal(f1Res.nativeHostIssue, 'acl-failed', 'Superseded force #1 must inherit newer force #2 outcome instead of empty success');
    }

    // c) Ordinary ensure arriving while explicit forceSetup is in flight must coalesce
    //    and MUST NOT cancel the running explicit repair.
    {
      let releaseForce;
      let discoverCount = 0;
      const coalescedInstalls = [];
      const coalescedCtrl = createSerializedExtensionHostController({
        browsersFor: () => ['edge'],
        discoverBrowsers: () => {
          discoverCount++;
          return new Promise((resolve) => { releaseForce = () => resolve(['edge', 'firefox']); });
        },
        install: async (browsers, { force }) => {
          coalescedInstalls.push({ browsers: [...browsers], force });
          return { registrations: Object.fromEntries(browsers.map(b => [b, 'added'])) };
        },
      });
      const runningForce = coalescedCtrl.forceSetup({ browserApp: 'default' });
      const concurrentEnsure = coalescedCtrl.ensure({ browserApp: 'default' });
      assert.equal(discoverCount, 1, 'Ordinary ensure during active force must not spawn a second probe');
      releaseForce();
      const [rf, ce] = await Promise.all([runningForce, concurrentEnsure]);
      assert.deepEqual(coalescedInstalls, [{ browsers: ['edge', 'firefox'], force: true }], 'Ordinary ensure must never cancel running force repair');
      assert.deepEqual(rf.registrations, { edge: 'added', firefox: 'added' });
      assert.deepEqual(ce.registrations, { edge: 'added', firefox: 'added' });
    }

    // d) Disable / config switch / stopped unload while ensure & force await discovery:
    //    zero late installs, force rejects explicitly (never empty success triggering reconnect).
    {
      let enabled = true;
      let releaseEnsureWait;
      let releaseForceWait;
      let probeIdx = 0;
      let lateInstalls = 0;
      let reconnectTriggered = 0;
      const abortCtrl = createSerializedExtensionHostController({
        browsersFor: () => ['edge'],
        canRun: () => enabled,
        discoverBrowsers: () => {
          probeIdx++;
          return new Promise((resolve) => {
            if (probeIdx === 1) releaseEnsureWait = () => resolve(['edge', 'firefox']);
            else releaseForceWait = () => resolve(['edge', 'firefox']);
          });
        },
        install: async () => { lateInstalls++; return { registrations: { edge: 'added', firefox: 'added' } }; },
      });
      const pendingEnsure = abortCtrl.ensure({ browserApp: 'default' });
      const pendingForce = abortCtrl.forceSetup({ browserApp: 'default' });
      enabled = false;
      abortCtrl.invalidate();
      releaseEnsureWait();
      releaseForceWait();
      assert.equal(await pendingEnsure, null, 'Disabled/unloaded ensure must return null without installing');
      let forceThrew = false;
      try {
        const res = await pendingForce;
        if (!res?.nativeHostIssue) reconnectTriggered++;
      } catch (err) {
        forceThrew = /WCU_EXTENSION_SETUP_ABORTED/.test(String(err?.message ?? err));
      }
      assert.equal(forceThrew, true, 'Disabled/unloaded force must reject explicitly instead of returning empty success');
      assert.equal(reconnectTriggered, 0, 'Aborted force must never trigger bridge reconnect');
      assert.equal(lateInstalls, 0, 'Disabled/unloaded probes must trigger zero late installs');
    }

    // e) Delayed install() + config switch (invalidate + ensure with switches still true):
    //    old repair must NOT return ok:true or invoke onRecovered when new config fails with acl-failed.
    {
      let releaseOldInstall;
      let installStep = 0;
      let recoveredCalls = 0;
      let currentCfg = normalizeSettings({ computerUseEnabled: true, browserEnabled: true, browserExtension: true, browserApp: 'default' });
      const repairCtrl = createSerializedExtensionHostController({
        browsersFor: () => ['edge'],
        canRun: () => Boolean(currentCfg.browserEnabled && currentCfg.browserExtension),
        install: async () => {
          installStep++;
          if (installStep === 1) {
            return await new Promise((resolve) => {
              releaseOldInstall = () => resolve({ registrations: { edge: 'added' } });
            });
          }
          return { registrations: { edge: 'failed' }, nativeHostIssue: 'acl-failed' };
        },
      });
      const repairHandler = createRepairNativeHostHandler({
        getLatestSettings: () => currentCfg,
        isExtensionSetupEnabled: () => true,
        setupExtensionHost: (latest, opts) => repairCtrl.forceSetup(latest, opts),
        onRecovered: () => { recoveredCalls++; },
      });
      const oldRepairP = repairHandler();
      for (let i = 0; i < 8 && typeof releaseOldInstall !== 'function'; i++) await Promise.resolve();
      assert.equal(typeof releaseOldInstall, 'function', 'first force install must be in flight');
      // Switch browser config while both switches remain enabled: invalidate() + ensure(newCfg)
      currentCfg = normalizeSettings({ computerUseEnabled: true, browserEnabled: true, browserExtension: true, browserApp: 'firefox' });
      repairCtrl.invalidate();
      const newEnsureP = repairCtrl.ensure(currentCfg);
      releaseOldInstall();
      await assert.rejects(oldRepairP, /WCU_EXTENSION_SETUP_ABORTED/, 'Superseded repair after config switch must reject with WCU_EXTENSION_SETUP_ABORTED');
      const newEnsureRes = await newEnsureP;
      assert.equal(recoveredCalls, 0, 'Superseded repair must not call onRecovered');
      assert.equal(newEnsureRes.nativeHostIssue, 'acl-failed');
      assert.equal((await repairCtrl.getResult()).nativeHostIssue, 'acl-failed');
    }

    // f) Delayed install() rejects during dual forceSetup: superseded force #1 must inherit
    //    newer force #2's result instead of surfacing the stale rejection.
    {
      let rejectOldInstall;
      let callIdx = 0;
      const dualErrCtrl = createSerializedExtensionHostController({
        browsersFor: () => ['edge'],
        install: async () => {
          callIdx++;
          if (callIdx === 1) {
            return await new Promise((_, reject) => {
              rejectOldInstall = () => reject(new Error('stale transient install error'));
            });
          }
          return { registrations: { edge: 'added' } };
        },
      });
      const f1 = dualErrCtrl.forceSetup({ browserApp: 'default' });
      for (let i = 0; i < 8 && typeof rejectOldInstall !== 'function'; i++) await Promise.resolve();
      assert.equal(typeof rejectOldInstall, 'function', 'first force install must be in flight before second force arrives');
      const f2 = dualErrCtrl.forceSetup({ browserApp: 'default' });
      rejectOldInstall();
      const [r1, r2] = await Promise.all([f1, f2]);
      assert.deepEqual(r2.registrations, { edge: 'added' });
      assert.deepEqual(r1.registrations, { edge: 'added' }, 'Superseded rejecting force #1 must inherit newer force #2 result');
    }

    // g) Node policy-blocked fallback during invalidate(): stale fallback must NOT commit
    //    preferNodeHost=true into the new configuration (native sequence must be [true, false, true]).
    {
      let releaseFallbackInstall;
      const nativeFlags = [];
      const fbCtrl = createSerializedExtensionHostController({
        browsersFor: () => ['edge'],
        install: async (_browsers, { native }) => {
          nativeFlags.push(native);
          if (nativeFlags.length === 1) return { registrations: {}, nativeHostIssue: 'policy-blocked' };
          if (nativeFlags.length === 2) {
            return await new Promise((resolve) => {
              releaseFallbackInstall = () => resolve({ registrations: { edge: 'added' } });
            });
          }
          return { registrations: { edge: 'added' } };
        },
      });
      const oldFbForce = fbCtrl.forceSetup({ browserApp: 'default' });
      for (let i = 0; i < 6 && typeof releaseFallbackInstall !== 'function'; i++) await Promise.resolve();
      assert.equal(typeof releaseFallbackInstall, 'function', 'Node fallback install must be in flight');
      fbCtrl.invalidate();
      const nextEnsure = fbCtrl.ensure({ browserApp: 'firefox' });
      releaseFallbackInstall();
      await assert.rejects(oldFbForce, /WCU_EXTENSION_SETUP_ABORTED/);
      const nextRes = await nextEnsure;
      assert.deepEqual(nextRes.registrations, { edge: 'added' });
      assert.deepEqual(nativeFlags, [true, false, true], 'Invalidated Node fallback must not leak preferNodeHost into new config');
    }

    // Doctor L2 & L3 probes honor async getInstalledBrowsers returning non-default Firefox
    const doc246Ctrl = path.join(root, 'issue246-doctor');
    mkdirSync(path.join(doc246Ctrl, 'ext-host'), { recursive: true });
    writeFileSync(path.join(doc246Ctrl, 'settings.json'), '{}');
    writeFileSync(path.join(doc246Ctrl, 'ext-host', 'secret'), Buffer.alloc(32, 9));
    writeFileSync(path.join(doc246Ctrl, 'browser-extension.json'), JSON.stringify({ browsers: [], listener: { state: 'listening' } }));
    const scannedByDoctor = [];
    const makeDoc246 = (fxRegistered) => createHostDoctorProbes({
      getDesired: () => normalizeSettings({ computerUseEnabled: true, browserEnabled: true, browserExtension: true, browserApp: 'default' }),
      getBridgeDiag: (_s, configured) => ({ registeredToolCount: configured }),
      getConnection: () => ({}),
      getSelectionPending: () => 0,
      root: doc246Ctrl,
      runtime: {
        configFile: path.join(doc246Ctrl, 'settings.json'),
        stateFile: path.join(doc246Ctrl, 'state.json'),
        browserExtension: {
          storageRoot: path.join(doc246Ctrl, 'ext-host'),
          secretFile: path.join(doc246Ctrl, 'ext-host', 'secret'),
          stateFile: path.join(doc246Ctrl, 'browser-extension.json'),
        },
        browserSignInPending: () => false,
      },
      getExtensionHostResult: () => null,
      getExtensionDiagnostics: async () => ({ listener: { state: 'listening' }, connected: false, connectedBrowsers: [] }),
      getExtensionHostState: async () => ({ registrations: { firefox: fxRegistered }, seen: {} }),
      getExtensionInProfiles: async (b) => {
        scannedByDoctor.push(b);
        return b === 'firefox' ? { profiles: 1, installed: true, enabled: true } : { profiles: 0, installed: false, enabled: false };
      },
      getInstalledBrowsers: async () => ['firefox'],
      getHandoffSnapshot: () => ({ privacyCurtain: false, state: 'idle' }),
      getHibernationState: () => ({ hibernated: false, hibernationCount: 0 }),
      platform: 'win32',
      inWsl: false,
    });
    const docUnreg = await runFourLayerDoctor(makeDoc246(false), { locale: 'en' });
    assert.equal(docUnreg.layers[1].code, 'NATIVE_HOST_NOT_REGISTERED', 'Doctor L2 must flag unregistered non-default Firefox');
    const docReg = await runFourLayerDoctor(makeDoc246(true), { locale: 'en' });
    assert.equal(docReg.layers[1].code, 'OK', 'Doctor L2 must pass once non-default Firefox is registered');
    assert.ok(scannedByDoctor.includes('firefox'), 'Doctor L3 must scan Firefox profiles for non-default Firefox');

    results.issue246RegisteredFirefoxWiring = { passed: true };
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-iter3-w08-dsh-plugin', results }));
} finally {
  rmSync(root, { recursive: true, force: true });
}
