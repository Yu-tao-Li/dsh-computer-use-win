// Iteration 4 W10 comprehensive regression suite:
// 1. I4-R4 #4: Static & runtime cold-start decoupling of handoff-store.mjs
//    (zero static imports of experience-learner.mjs / activity.mjs / diagnostics.mjs)
// 2. I4-R4 #4: Static & runtime cold-start decoupling of learned-index.mjs and
//    experience-learner.mjs (zero static drag of test-cases.mjs / recipe-store.mjs /
//    workflow-recorder.mjs / workflow-healing.mjs / selector-bundle.mjs /
//    public-suffix-list.mjs / devtools-importer.mjs)
// 3. I4-R3: Clean lock_screen vs uac_prompt distinction & automatic transition to
//    resuming_verify (with unlockDetectedAt & verifyReason) upon unlock /
//    secure-desktop exit via direct API, probeDesktopUnlock watcher, and reverse inbox
// 4. I4-R3: All desktop Class-A handoffs accept, persist, rehydrate, and surface
//    fallbackVerifyTarget ({ nativeWindowHandle, windowTitle, processName, expectedState })
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import {
  CLASS_A_REASONS,
  DESKTOP_CLASS_A_REASONS,
  HANDOFF_ROUTE,
  HANDOFF_STREAM_ROUTE,
  PRIVACY_CURTAIN_ERROR,
  SECURE_DESKTOP_HANDOFF_KINDS,
  buildHandoffResumePayload,
  classifySecureDesktopHandoffKind,
  createHandoffHttpHandler,
  createHandoffStore,
  getHandoffVerifyTargets,
  isClassAReason,
  isDesktopClassAReason,
  readPrivacyCurtain,
  writeHandoffInboxAction,
} from '../mcp/handoff-store.mjs';
import {
  createExperienceHandler,
  installLearner,
  isNonExperienceError,
  isTrustedLocalExperienceRequest,
  shouldSuppressLearningTurn,
} from '../mcp/experience-learner.mjs';
import {
  hasExplicitLearningIntent,
  invalidateLearnedIndexCache,
  matchLearnedCandidates,
  normalizeDesktopAppKey,
  readOrRebuildLearnedIndex,
  resolveRecipeRootsLocal,
  syncLearnedIndex,
} from '../mcp/learned-index.mjs';
import * as learning from '../mcp/experience.mjs';
import { createHandoffExecuteMiddleware, matchHandoffVerifyTarget } from '../mcp/dsh-plugin.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MCP_DIR = path.join(REPO_ROOT, 'mcp');

function getStaticRelativeImports(fileName) {
  const full = path.join(MCP_DIR, fileName);
  return readFile(full, 'utf8').then((src) => {
    const found = new Set();
    const re = /^\s*import\s+(?:[\s\S]*?\s+from\s+)?['"](\.\/[^'"]+)['"]/gm;
    let m;
    while ((m = re.exec(src))) {
      found.add(m[1].replace(/^\.\//, ''));
    }
    return { src, imports: [...found] };
  });
}

async function computeTransitiveStaticImports(entryFile) {
  const visited = new Map();
  const stack = [[entryFile, [entryFile]]];
  while (stack.length) {
    const [cur, chain] = stack.pop();
    if (visited.has(cur)) continue;
    visited.set(cur, chain);
    const { imports } = await getStaticRelativeImports(cur);
    for (const next of imports) {
      if (!visited.has(next)) {
        stack.push([next, [...chain, next]]);
      }
    }
  }
  return visited;
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(predicate, label, timeoutMs = 3000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await predicate();
    if (val) return val;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${label}`);
    await pause(intervalMs);
  }
}

async function startServer(handler) {
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-iter4-w10-'));
const results = {};

try {
  // =========================================================================
  // 1. Static & Transitive Import Graph Decoupling (I4-R4 #4)
  // =========================================================================
  {
    const handoffInfo = await getStaticRelativeImports('handoff-store.mjs');
    const handoffGraph = await computeTransitiveStaticImports('handoff-store.mjs');
    assert.deepEqual(
      handoffInfo.imports,
      [],
      `mcp/handoff-store.mjs must have ZERO top-level static local imports, found: ${handoffInfo.imports.join(', ')}`,
    );
    for (const forbidden of [
      'experience-learner.mjs',
      'activity.mjs',
      'diagnostics.mjs',
      'test-cases.mjs',
      'recipe-store.mjs',
      'workflow-recorder.mjs',
      'workflow-healing.mjs',
      'selector-bundle.mjs',
      'public-suffix-list.mjs',
      'devtools-importer.mjs',
    ]) {
      assert.equal(
        handoffGraph.has(forbidden),
        false,
        `handoff-store.mjs transitive static graph must NOT include ${forbidden} (chain: ${handoffGraph.get(forbidden)?.join(' -> ')})`,
      );
    }
    assert.ok(
      handoffInfo.src.includes("import('./experience-learner.mjs')"),
      'handoff-store.mjs must lazily import experience-learner.mjs inside async HTTP trust check',
    );

    const learnedInfo = await getStaticRelativeImports('learned-index.mjs');
    const learnedGraph = await computeTransitiveStaticImports('learned-index.mjs');
    const forbiddenForLearning = [
      'test-cases.mjs',
      'recipe-store.mjs',
      'workflow-recorder.mjs',
      'workflow-healing.mjs',
      'selector-bundle.mjs',
      'public-suffix-list.mjs',
      'devtools-importer.mjs',
      'experience-learner.mjs',
      'activity.mjs',
      'diagnostics.mjs',
    ];
    for (const forbidden of forbiddenForLearning) {
      assert.equal(
        learnedGraph.has(forbidden),
        false,
        `learned-index.mjs transitive static graph must NOT include ${forbidden} (chain: ${learnedGraph.get(forbidden)?.join(' -> ')})`,
      );
    }
    assert.ok(learnedInfo.src.includes("import('./recipe-store.mjs')"), 'learned-index.mjs must lazily import recipe-store.mjs');
    assert.ok(learnedInfo.src.includes("import('./test-cases.mjs')"), 'learned-index.mjs must lazily import test-cases.mjs');
    assert.ok(learnedInfo.src.includes("import('./public-suffix-list.mjs')"), 'learned-index.mjs must lazily import public-suffix-list.mjs');

    const expLearnerInfo = await getStaticRelativeImports('experience-learner.mjs');
    const expLearnerGraph = await computeTransitiveStaticImports('experience-learner.mjs');
    for (const forbidden of [
      'test-cases.mjs',
      'recipe-store.mjs',
      'workflow-recorder.mjs',
      'workflow-healing.mjs',
      'selector-bundle.mjs',
      'public-suffix-list.mjs',
      'devtools-importer.mjs',
      'learned-index.mjs',
      'activity.mjs',
      'diagnostics.mjs',
    ]) {
      assert.equal(
        expLearnerGraph.has(forbidden),
        false,
        `experience-learner.mjs transitive static graph must NOT include ${forbidden} (chain: ${expLearnerGraph.get(forbidden)?.join(' -> ')})`,
      );
    }
    assert.ok(expLearnerInfo.src.includes("import('./test-cases.mjs')"), 'experience-learner.mjs must lazily import test-cases.mjs');
    assert.ok(expLearnerInfo.src.includes("import('./learned-index.mjs')"), 'experience-learner.mjs must lazily import learned-index.mjs');

    // Runtime cold-import subprocess proof with Node module loader hook:
    // verifies zero parasitic modules are loaded into V8 on real dynamic import.
    const hookFile = path.join(root, 'load-tracker.mjs');
    await writeFile(
      hookFile,
      `
import { registerHooks } from 'node:module';
const loaded = [];
globalThis.__WCU_LOADED_URLS = loaded;
if (typeof registerHooks === 'function') {
  registerHooks({
    load(url, context, nextLoad) {
      loaded.push(String(url));
      return nextLoad(url, context);
    }
  });
}
`,
      'utf8',
    );
    const probeScript = path.join(root, 'cold-import-probe.mjs');
    const handoffUrl = pathToFileURL(path.join(MCP_DIR, 'handoff-store.mjs')).href;
    const learnedUrl = pathToFileURL(path.join(MCP_DIR, 'learned-index.mjs')).href;
    const expUrl = pathToFileURL(path.join(MCP_DIR, 'experience-learner.mjs')).href;
    await writeFile(
      probeScript,
      `
const mode = process.argv[2];
if (mode === 'handoff') {
  const m = await import(${JSON.stringify(handoffUrl)});
  m.readPrivacyCurtain(process.argv[3]);
  const s = m.createHandoffStore({ controlDir: process.argv[3] });
  s.close();
} else if (mode === 'learning') {
  const l = await import(${JSON.stringify(learnedUrl)});
  const e = await import(${JSON.stringify(expUrl)});
  l.normalizeDesktopAppKey({ processName: 'wps.exe', windowClass: 'XLMAIN' });
  l.hasExplicitLearningIntent('学一下刚才的步骤');
  l.matchLearnedCandidates({ entries: [{ id: 'w1', kind: 'workflow', name: 'ERP Portal', capability: 'browser', origins: ['https://app.erp.co.uk'], appKeys: ['web:app.erp.co.uk'], aliases: [], keywords: ['erp'], enabled: true }] }, { queryText: 'open erp.co.uk' });
  e.isTrustedLocalExperienceRequest({ headers: { host: '127.0.0.1:8080', 'x-wcu-request': '1' }, socket: { remoteAddress: '127.0.0.1' } });
  e.isNonExperienceError('WCU_POLICY_DENIED');
}
const basenames = (globalThis.__WCU_LOADED_URLS || []).map((u) => u.split('/').pop());
console.log(JSON.stringify({ hookSupported: Array.isArray(globalThis.__WCU_LOADED_URLS) && globalThis.__WCU_LOADED_URLS.length > 0, loaded: basenames }));
`,
      'utf8',
    );
    const probeEnv = {
      ...process.env,
      NODE_ENV: 'test',
      WCU_BROWSER_HEADLESS: '1',
      WCU_TEST_NO_TAKEOVER: '1',
      WCU_INDICATOR: '0',
      WCU_BIDI_OFFLINE: '1',
    };
    const handoffProbeDir = path.join(root, 'cold-handoff-dir');
    const handoffRun = await execFileAsync(
      process.execPath,
      ['--import', pathToFileURL(hookFile).href, probeScript, 'handoff', handoffProbeDir],
      { env: probeEnv, windowsHide: true },
    );
    const handoffLoaded = JSON.parse(handoffRun.stdout.trim());
    if (handoffLoaded.hookSupported) {
      for (const bad of ['experience-learner.mjs', 'activity.mjs', 'diagnostics.mjs', 'test-cases.mjs', 'recipe-store.mjs']) {
        assert.equal(handoffLoaded.loaded.includes(bad), false, `Cold handoff-store import must NOT load ${bad}`);
      }
    }

    const learningRun = await execFileAsync(
      process.execPath,
      ['--import', pathToFileURL(hookFile).href, probeScript, 'learning'],
      { env: probeEnv, windowsHide: true },
    );
    const learningLoaded = JSON.parse(learningRun.stdout.trim());
    if (learningLoaded.hookSupported) {
      for (const bad of [
        'test-cases.mjs',
        'recipe-store.mjs',
        'workflow-recorder.mjs',
        'workflow-healing.mjs',
        'selector-bundle.mjs',
        'public-suffix-list.mjs',
        'devtools-importer.mjs',
        'activity.mjs',
        'diagnostics.mjs',
      ]) {
        assert.equal(learningLoaded.loaded.includes(bad), false, `Cold learned-index+experience-learner import must NOT load ${bad}`);
      }
    }

    results.staticAndRuntimeDecoupling = {
      passed: true,
      handoffStaticGraphFiles: handoffGraph.size,
      learnedStaticGraphFiles: learnedGraph.size,
      experienceLearnerStaticGraphFiles: expLearnerGraph.size,
      runtimeHookVerified: Boolean(handoffLoaded.hookSupported && learningLoaded.hookSupported),
    };
  }

  // =========================================================================
  // 2. Preserved Security Checks, Lazy HTTP Trust & Sync Signatures
  // =========================================================================
  {
    // Sync isTrustedLocalExperienceRequest preserves all 4 loopback security gates.
    assert.equal(
      isTrustedLocalExperienceRequest({
        headers: { host: '127.0.0.1:4321', 'x-wcu-request': '1' },
        socket: { remoteAddress: '127.0.0.1' },
      }),
      true,
    );
    assert.equal(
      isTrustedLocalExperienceRequest({
        headers: { host: '127.0.0.1:4321', 'x-wcu-request': '1' },
        socket: { remoteAddress: '192.168.1.50' },
      }),
      false,
    );
    assert.equal(
      isTrustedLocalExperienceRequest({
        headers: { host: '127.0.0.1:4321', 'x-wcu-request': '1', 'x-forwarded-for': '127.0.0.1' },
        socket: { remoteAddress: '127.0.0.1' },
      }),
      false,
    );
    assert.equal(
      isTrustedLocalExperienceRequest({
        headers: { host: '127.0.0.1:4321', 'x-wcu-request': '1', origin: 'https://evil.example' },
        socket: { remoteAddress: '127.0.0.1' },
      }),
      false,
    );
    assert.equal(
      isTrustedLocalExperienceRequest({
        headers: { host: '127.0.0.1:4321' },
        socket: { remoteAddress: '127.0.0.1' },
      }),
      false,
    );

    // Sync learned-index matching works cleanly on multi-part public suffixes even before async warm-up.
    const coldUkMatch = matchLearnedCandidates(
      {
        version: 3,
        entries: [
          {
            id: 'wf:uk1',
            kind: 'workflow',
            version: 2,
            name: 'HR Portal Submit',
            capability: 'browser',
            appKeys: ['web:hr.acme.co.uk'],
            appLabel: 'hr.acme.co.uk',
            origins: ['https://hr.acme.co.uk'],
            aliases: [],
            keywords: ['hr', 'portal', 'acme'],
            enabled: true,
          },
        ],
      },
      { queryText: 'Check acme.co.uk HR portal status' },
    );
    assert.equal(coldUkMatch.length, 1, 'Sync matchLearnedCandidates must match multi-part public suffix acme.co.uk');
    assert.equal(normalizeDesktopAppKey({ processName: 'wps.exe', windowClass: 'XLMAIN' }), 'win:wps#et');
    assert.equal(hasExplicitLearningIntent('学一下刚才的流程'), true);
    assert.equal(isNonExperienceError('WCU_PRIVACY_CURTAIN_ACTIVE'), true);
    assert.equal(shouldSuppressLearningTurn({ promptText: '什么是快速排序？', hasComputerUseCalls: false }).suppress, true);

    // Async lazy loading end-to-end: learned-index & experience-learner status/handler work cleanly.
    const lazyBase = path.join(root, 'lazy-e2e');
    const lazyEnv = {
      ...process.env,
      DSH_HOME: path.join(lazyBase, 'dsh'),
      WCU_EXPERIENCE_DIR: path.join(lazyBase, 'exp'),
      WCU_TEST_CASE_DIR: path.join(lazyBase, 'cases'),
      WCU_LEARNED_INDEX_FILE: path.join(lazyBase, 'learned-index.json'),
    };
    await learning.saveNote(
      { key: 'win:notepad', label: 'Notepad', kind: 'window' },
      { text: 'Use Ctrl+S after editing UTF-8 files.', kind: 'do', source: 'user' },
      lazyEnv,
    );
    const builtIdx = await syncLearnedIndex(lazyEnv);
    assert.ok(builtIdx.entries.some((e) => e.kind === 'note' && e.appKeys.includes('win:notepad')));
    const cachedIdx = await readOrRebuildLearnedIndex(lazyEnv);
    assert.equal(cachedIdx, builtIdx, '3s TTL cache still hits after lazy decoupling');
    invalidateLearnedIndexCache(lazyEnv);
    const rebuiltAfterInv = await readOrRebuildLearnedIndex(lazyEnv);
    assert.notEqual(rebuiltAfterInv, builtIdx, 'Sync invalidateLearnedIndexCache still invalidates cache cleanly');

    // Lazy HTTP trust check in createHandoffHttpHandler + HTTP unlock rejection.
    const httpDir = path.join(root, 'http-lazy');
    const httpStore = createHandoffStore({ controlDir: httpDir });
    const srv = await startServer(createHandoffHttpHandler(httpStore));
    try {
      const noHeader = await fetch(`${srv.baseUrl}${HANDOFF_ROUTE}`);
      assert.equal(noHeader.status, 403, 'Lazy HTTP trust check must reject missing x-wcu-request');
      const okGet = await fetch(`${srv.baseUrl}${HANDOFF_ROUTE}`, { headers: { 'x-wcu-request': '1' } });
      assert.equal(okGet.status, 200);
      assert.equal((await okGet.json()).state, 'idle');

      // HTTP MUST NEVER allow desktop_unlocked / secure_desktop_exited to lift a privacy curtain!
      const lockRec = httpStore.requestHandoff({
        sessionId: 'sess-http-lock',
        reason: 'lock_screen',
        riskLevel: 'high',
      });
      for (const forbiddenOp of ['desktop_unlocked', 'secure_desktop_exited']) {
        const res = await fetch(`${srv.baseUrl}${HANDOFF_ROUTE}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
          body: JSON.stringify({ op: forbiddenOp, handoffId: lockRec.handoffId, source: 'chat_card' }),
        });
        assert.equal(res.status, 400, `HTTP POST ${forbiddenOp} must be rejected fail-closed`);
      }
      assert.equal(httpStore.getSnapshot().state, 'awaiting_human', 'HTTP unlock spoof must NOT transition lock_screen');
      assert.equal(readPrivacyCurtain(httpDir).privacyCurtain, true);

      // Even direct handleAction with channel:'http' must reject unlock ops.
      const directHttpUnlock = httpStore.handleAction(
        { op: 'desktop_unlocked', handoffId: lockRec.handoffId, source: 'native_overlay' },
        { channel: 'http' },
      );
      assert.equal(directHttpUnlock.ok, false);
      assert.equal(directHttpUnlock.error, 'UNTRUSTED_SOURCE');
      httpStore.handleAction({ op: 'stop', handoffId: lockRec.handoffId, source: 'native_overlay' });
    } finally {
      httpStore.close();
      await srv.close();
    }

    // Experience learner lazy status() + HTTP handler with no static test-cases import.
    const fakeCtx = { on() {}, effect() {} };
    const prevExpDir = process.env.WCU_EXPERIENCE_DIR;
    const prevCasesDir = process.env.WCU_TEST_CASE_DIR;
    const prevIdxFile = process.env.WCU_LEARNED_INDEX_FILE;
    process.env.WCU_EXPERIENCE_DIR = lazyEnv.WCU_EXPERIENCE_DIR;
    process.env.WCU_TEST_CASE_DIR = lazyEnv.WCU_TEST_CASE_DIR;
    process.env.WCU_LEARNED_INDEX_FILE = lazyEnv.WCU_LEARNED_INDEX_FILE;
    try {
      const learner = installLearner(fakeCtx, { getSettings: () => ({ learningMode: 'explicit' }) });
      const expSrv = await startServer(createExperienceHandler(learner));
      try {
        const expForbidden = await fetch(`${expSrv.baseUrl}/dsh-computer-use-win/api/experience`);
        assert.equal(expForbidden.status, 403);
        const expOk = await fetch(`${expSrv.baseUrl}/dsh-computer-use-win/api/experience`, {
          headers: { 'x-wcu-request': '1' },
        });
        assert.equal(expOk.status, 200);
        const expJson = await expOk.json();
        assert.equal(expJson.ok, true);
        assert.ok(Array.isArray(expJson.workflows));
        assert.ok(expJson.notes >= 1);
      } finally {
        await expSrv.close();
      }
    } finally {
      if (prevExpDir === undefined) delete process.env.WCU_EXPERIENCE_DIR;
      else process.env.WCU_EXPERIENCE_DIR = prevExpDir;
      if (prevCasesDir === undefined) delete process.env.WCU_TEST_CASE_DIR;
      else process.env.WCU_TEST_CASE_DIR = prevCasesDir;
      if (prevIdxFile === undefined) delete process.env.WCU_LEARNED_INDEX_FILE;
      else process.env.WCU_LEARNED_INDEX_FILE = prevIdxFile;
    }

    results.securityAndLazyRuntime = { passed: true };
  }

  // =========================================================================
  // 3. I4-R3: lock_screen vs uac_prompt Classification & Unlock Auto-Transition
  // =========================================================================
  {
    assert.deepEqual([...SECURE_DESKTOP_HANDOFF_KINDS], ['lock_screen', 'uac_prompt']);
    assert.equal(classifySecureDesktopHandoffKind('lock_screen'), 'lock_screen');
    assert.equal(classifySecureDesktopHandoffKind('uac_prompt'), 'uac_prompt');
    assert.equal(
      classifySecureDesktopHandoffKind({ reason: 'secure_desktop', where: { processName: 'LockApp.exe' } }),
      'lock_screen',
    );
    assert.equal(
      classifySecureDesktopHandoffKind({ reason: 'secure_desktop', where: { processName: 'consent.exe' } }),
      'uac_prompt',
    );
    assert.equal(
      classifySecureDesktopHandoffKind({ reason: 'secure_desktop', sourceCode: 'WCU_DESKTOP_LOCKED' }),
      'lock_screen',
    );
    assert.equal(
      classifySecureDesktopHandoffKind({ reason: 'secure_desktop', where: { windowTitle: 'User Account Control' } }),
      'uac_prompt',
    );
    // Ambiguous headline mentioning BOTH UAC and lock screen must NOT guess.
    assert.equal(
      classifySecureDesktopHandoffKind({
        reason: 'secure_desktop',
        whatToDo: { headline: '当前处于 Windows 安全桌面（UAC/锁屏），请手动处理' },
      }),
      null,
    );
    // Non-secure-desktop Class-A reasons MUST NEVER classify as lock_screen / uac_prompt even with spoofed handoffKind.
    for (const nonUnlockReason of ['password', 'captcha', '2fa', 'desktop_password_field', 'confirm_overwrite']) {
      assert.equal(
        classifySecureDesktopHandoffKind({ reason: nonUnlockReason, handoffKind: 'lock_screen' }),
        null,
        `${nonUnlockReason} must never be classified for unlock auto-resume`,
      );
    }

    // 3a. lock_screen direct unlock transition -> resuming_verify + persistence across restart
    const lockDir = path.join(root, 'lock-screen-auto');
    let clock = 1700000100000;
    const storeLock = createHandoffStore({ controlDir: lockDir, now: () => clock });
    const lockRec = storeLock.requestHandoff({
      sessionId: 'sess-lock',
      reason: 'lock_screen',
      riskLevel: 'high',
      allowApproveOnce: true, // must be forced false (Class A)
      where: {
        surface: 'desktop',
        processName: 'LockApp.exe',
        windowTitle: 'Windows Default Lock Screen',
        transient: true,
      },
      fallbackVerifyTarget: {
        surface: 'desktop',
        nativeWindowHandle: '0x4010',
        windowTitle: 'Quarterly.xlsx - Excel',
        processName: 'EXCEL.EXE',
        expectedState: 'desktop_unlocked_foreground_excel',
      },
    });
    assert.equal(lockRec.state, 'awaiting_human');
    assert.equal(lockRec.privacyCurtain, true);
    assert.equal(lockRec.allowApproveOnce, false);
    assert.equal(lockRec.handoffKind, 'lock_screen');
    assert.equal(lockRec.autoResumeOnUnlock, true);
    assert.deepEqual(lockRec.fallbackVerifyTarget, {
      surface: 'desktop',
      nativeWindowHandle: '0x4010',
      windowTitle: 'Quarterly.xlsx - Excel',
      processName: 'EXCEL.EXE',
      expectedState: 'desktop_unlocked_foreground_excel',
    });

    // Wrong handoffKind (uac_prompt) must NOT unlock a lock_screen handoff!
    const kindMismatch = storeLock.notifyDesktopUnlock({
      handoffId: lockRec.handoffId,
      handoffKind: 'uac_prompt',
    });
    assert.equal(kindMismatch.ok, false);
    assert.equal(kindMismatch.error, 'HANDOFF_KIND_MISMATCH');
    assert.equal(storeLock.getSnapshot().state, 'awaiting_human');

    // Still-locked signal must keep state in awaiting_human!
    const stillLocked = storeLock.notifyDesktopUnlock({
      handoffId: lockRec.handoffId,
      desktopLocked: true,
    });
    assert.equal(stillLocked.ok, true);
    assert.equal(stillLocked.applied, false);
    assert.equal(stillLocked.reason, 'still_locked');
    assert.equal(storeLock.getSnapshot().state, 'awaiting_human');
    assert.equal(readPrivacyCurtain(lockDir).privacyCurtain, true);

    // Waiter resolves cleanly when unlock is detected!
    const lockWait = storeLock.awaitResolution(lockRec.handoffId);
    clock = 1700000123456;
    const unlockRes = storeLock.notifyDesktopUnlock({
      handoffId: lockRec.handoffId,
      source: 'wts_session_unlock',
    });
    assert.equal(unlockRes.ok, true);
    assert.equal(unlockRes.applied, true);
    assert.equal(unlockRes.state, 'resuming_verify');
    assert.equal(unlockRes.handoffKind, 'lock_screen');
    assert.equal(unlockRes.unlockDetectedAt, 1700000123456);
    assert.equal(unlockRes.verifyReason, 'lock_screen_unlocked');
    assert.equal(unlockRes.autoResumedOnUnlock, true);
    assert.equal(storeLock.getSnapshot().state, 'resuming_verify');
    assert.equal(storeLock.getSnapshot().privacyCurtain, false);
    assert.equal(readPrivacyCurtain(lockDir).privacyCurtain, false);
    assert.equal(readPrivacyCurtain(lockDir).state, 'resuming_verify');

    const lockResolved = await lockWait;
    assert.equal(lockResolved.ok, true);
    assert.equal(lockResolved.state, 'resuming_verify');
    assert.equal(lockResolved.handoffKind, 'lock_screen');
    assert.equal(lockResolved.unlockDetectedAt, 1700000123456);
    assert.equal(lockResolved.verifyReason, 'lock_screen_unlocked');
    assert.equal(lockResolved.resumePayload.handoffKind, 'lock_screen');
    assert.equal(lockResolved.resumePayload.unlockDetectedAt, 1700000123456);
    assert.equal(lockResolved.resumePayload.verifyReason, 'lock_screen_unlocked');
    assert.equal(lockResolved.resumePayload.replayPreviousWrite, false);
    assert.equal(lockResolved.resumePayload.readOnlyVerifyRequired, true);
    assert.equal(lockResolved.resumePayload.fallbackVerifyTarget.nativeWindowHandle, '0x4010');
    assert.equal(lockResolved.resumePayload.fallbackVerifyTarget.processName, 'EXCEL.EXE');
    assert.equal(lockResolved.resumePayload.fallbackVerifyTarget.expectedState, 'desktop_unlocked_foreground_excel');

    // Duplicate unlock notification is idempotent.
    const dupUnlock = storeLock.notifyDesktopUnlock({ handoffId: lockRec.handoffId });
    assert.equal(dupUnlock.ok, true);
    assert.equal(dupUnlock.applied, false);

    // Bridge restart hydration preserves resuming_verify + unlockDetectedAt + verifyReason + fallbackVerifyTarget!
    storeLock.close();
    const rehydratedLock = createHandoffStore({ controlDir: lockDir });
    const reSnap = rehydratedLock.getSnapshot();
    assert.equal(reSnap.state, 'resuming_verify');
    assert.equal(reSnap.current.handoffKind, 'lock_screen');
    assert.equal(reSnap.current.unlockDetectedAt, 1700000123456);
    assert.equal(reSnap.current.verifyReason, 'lock_screen_unlocked');
    assert.equal(reSnap.current.fallbackVerifyTarget.nativeWindowHandle, '0x4010');
    assert.equal(reSnap.current.fallbackVerifyTarget.expectedState, 'desktop_unlocked_foreground_excel');

    // Post-handoff verification via fallbackVerifyTarget (even after LockApp disappeared) passes!
    const fbMatch = matchHandoffVerifyTarget(
      reSnap.current,
      'snapshot',
      { nativeWindowHandle: '0x4010' },
      { ok: true, window: { hwnd: '0x4010', title: 'Quarterly.xlsx - Excel' } },
    );
    assert.equal(fbMatch.matched, true);
    assert.equal(fbMatch.verifiedVia, 'fallback');

    const verifiedLock = rehydratedLock.completeVerification(lockRec.handoffId, {
      sessionId: 'sess-lock',
      verifiedByTool: 'snapshot',
      verifiedVia: 'fallback',
    });
    assert.equal(verifiedLock.ok, true);
    assert.equal(verifiedLock.state, 'idle');
    rehydratedLock.close();

    // 3b. uac_prompt automatic transition via probeDesktopUnlock inside live watcher!
    const uacDir = path.join(root, 'uac-prompt-auto');
    let secureDesktopActive = true;
    const storeUac = createHandoffStore({
      controlDir: uacDir,
      probeDesktopUnlock: () => ({
        secureDesktopActive,
        unlocked: !secureDesktopActive,
        source: 'uac_desktop_probe',
      }),
    });
    const uacRec = storeUac.requestHandoff({
      sessionId: 'sess-uac',
      reason: 'uac_prompt',
      riskLevel: 'high',
      where: {
        surface: 'desktop',
        processName: 'consent.exe',
        windowTitle: 'User Account Control',
        transient: true,
      },
      fallbackVerifyTarget: {
        surface: 'desktop',
        nativeWindowHandle: '0x5020',
        windowTitle: 'Installer Setup',
        processName: 'setup.exe',
        expectedState: { uacDismissed: true, windowVisible: true },
      },
    });
    assert.equal(uacRec.handoffKind, 'uac_prompt');
    assert.equal(uacRec.allowApproveOnce, false);
    assert.equal(uacRec.privacyCurtain, true);

    const uacWait = storeUac.awaitResolution(uacRec.handoffId);
    storeUac.startWatching({ pollIntervalMs: 30, idlePollIntervalMs: 60 });
    try {
      // While UAC secure desktop is still active, state stays awaiting_human.
      await pause(80);
      assert.equal(storeUac.getSnapshot().state, 'awaiting_human');

      // User completes UAC -> secure desktop exits -> watcher auto-transitions to resuming_verify!
      secureDesktopActive = false;
      const uacResolved = await uacWait;
      assert.equal(uacResolved.ok, true);
      assert.equal(uacResolved.state, 'resuming_verify');
      assert.equal(uacResolved.handoffKind, 'uac_prompt');
      assert.equal(uacResolved.verifyReason, 'uac_secure_desktop_exited');
      assert.ok(Number.isFinite(uacResolved.unlockDetectedAt) && uacResolved.unlockDetectedAt > 0);
      assert.equal(storeUac.getSnapshot().state, 'resuming_verify');
      assert.equal(storeUac.getSnapshot().current.fallbackVerifyTarget.processName, 'setup.exe');
      assert.deepEqual(storeUac.getSnapshot().current.fallbackVerifyTarget.expectedState, {
        uacDismissed: true,
        windowVisible: true,
      });

      // STOP still beats resuming_verify even after auto-unlock!
      const stopAfterUnlock = storeUac.handleAction({
        op: 'stop',
        handoffId: uacRec.handoffId,
        source: 'desktop_overlay',
      });
      assert.equal(stopAfterUnlock.ok, true);
      assert.equal(stopAfterUnlock.overrodeResume, true);
      assert.equal(storeUac.getSnapshot().state, 'idle');
    } finally {
      storeUac.close();
    }

    // 3b-ii. Async probeDesktopUnlock on an in-memory store (no controlDir) + re-entrancy guard
    let asyncProbeCalls = 0;
    let asyncUnlocked = false;
    const storeAsyncProbe = createHandoffStore({
      probeDesktopUnlock: async () => {
        asyncProbeCalls += 1;
        await pause(15);
        return { unlocked: asyncUnlocked, source: 'async_unlock_probe' };
      },
    });
    try {
      const asyncLockRec = storeAsyncProbe.requestHandoff({
        sessionId: 'sess-async-probe',
        handoffKind: 'lock_screen', // omitting reason defaults to Class-A 'lock_screen'
        fallbackVerifyTarget: {
          nativeWindowHandle: '0x8080',
          windowTitle: 'VS Code',
          processName: 'Code.exe',
          expectedState: 'interactive_desktop',
        },
      });
      assert.equal(asyncLockRec.reason, 'lock_screen');
      assert.equal(asyncLockRec.allowApproveOnce, false);
      assert.equal(asyncLockRec.handoffKind, 'lock_screen');

      const p1 = storeAsyncProbe.checkDesktopUnlock();
      const concurrentGuard = storeAsyncProbe.checkDesktopUnlock();
      assert.equal(concurrentGuard.reason, 'probe_in_flight', 'Concurrent async probe must be guarded against re-entrancy');
      const r1 = await p1;
      assert.equal(r1.applied, false);
      assert.equal(r1.reason, 'still_locked');

      asyncUnlocked = true;
      const r2 = await storeAsyncProbe.checkDesktopUnlock();
      assert.equal(r2.ok, true);
      assert.equal(r2.applied, true);
      assert.equal(r2.state, 'resuming_verify');
      assert.equal(r2.handoffKind, 'lock_screen');
      assert.equal(r2.verifyReason, 'lock_screen_unlocked');
      assert.equal(r2.handoff.fallbackVerifyTarget.processName, 'Code.exe');
      assert.equal(asyncProbeCalls, 2);
    } finally {
      storeAsyncProbe.close();
    }

    // 3c. Reverse inbox (writeHandoffInboxAction + handoff-inbox.jsonl) & STOP > unlock priority!
    const inboxDir = path.join(root, 'inbox-unlock');
    const storeInbox = createHandoffStore({ controlDir: inboxDir });
    try {
      const uacViaSecure = storeInbox.requestHandoff({
        sessionId: 'sess-inbox-uac',
        reason: 'secure_desktop',
        where: { surface: 'desktop', processName: 'consent.exe', windowTitle: 'User Account Control' },
        fallbackVerifyTarget: { nativeWindowHandle: '0x6030', windowTitle: 'PowerShell', processName: 'powershell.exe', expectedState: 'ready' },
      });
      assert.equal(uacViaSecure.handoffKind, 'uac_prompt', 'secure_desktop with consent.exe must classify as uac_prompt');
      await writeHandoffInboxAction(inboxDir, {
        op: 'secure_desktop_exited',
        handoffId: uacViaSecure.handoffId,
        source: 'native_overlay',
        unlockDetectedAt: 1700000999000,
      });
      const polled = storeInbox.pollInbox();
      assert.equal(polled.length, 1);
      assert.equal(polled[0].result.applied, true);
      assert.equal(storeInbox.getSnapshot().state, 'resuming_verify');
      assert.equal(storeInbox.getSnapshot().current.unlockDetectedAt, 1700000999000);
      assert.equal(storeInbox.getSnapshot().current.verifyReason, 'uac_secure_desktop_exited');
      storeInbox.completeVerification(uacViaSecure.handoffId, { sessionId: 'sess-inbox-uac' });

      // Concurrency: STOP in handoff-inbox.jsonl MUST beat desktop_unlocked in handoff-inbox/*.json!
      const raceRec = storeInbox.requestHandoff({ sessionId: 'sess-race', reason: 'lock_screen' });
      await writeHandoffInboxAction(inboxDir, {
        op: 'desktop_unlocked',
        handoffId: raceRec.handoffId,
        source: 'native_overlay',
      });
      await appendFile(
        path.join(inboxDir, 'handoff-inbox.jsonl'),
        JSON.stringify({
          op: 'stop',
          handoffId: raceRec.handoffId,
          source: 'native_overlay',
          createdAt: Date.now() + 50,
        }) + '\n',
        'utf8',
      );
      const raceBatch = storeInbox.pollInbox();
      assert.equal(raceBatch.length, 2);
      assert.equal(raceBatch[0].op, 'stop', 'STOP must preempt desktop_unlocked');
      assert.equal(raceBatch[0].result.applied, true);
      assert.equal(raceBatch[1].op, 'desktop_unlocked');
      assert.equal(raceBatch[1].result.applied, false);
      assert.equal(raceBatch[1].result.resolution, 'stop');
      assert.equal(storeInbox.getSnapshot().state, 'idle');

      // Non-unlock Class-A handoffs & paused_by_user MUST NOT auto-resume on desktop unlock!
      for (const blockedReason of ['password', 'desktop_password_field', 'captcha', 'confirm_overwrite']) {
        const nonUnlockRec = storeInbox.requestHandoff({
          sessionId: 'sess-guard',
          reason: blockedReason,
        });
        const attempt = storeInbox.notifyDesktopUnlock({ handoffId: nonUnlockRec.handoffId });
        assert.equal(attempt.ok, false, `${blockedReason} must refuse unlock auto-resume`);
        assert.equal(attempt.error, 'UNLOCK_AUTO_RESUME_NOT_SUPPORTED');
        assert.equal(storeInbox.getSnapshot().state, 'awaiting_human');
        assert.equal(readPrivacyCurtain(inboxDir).privacyCurtain, true);
        storeInbox.handleAction({ op: 'stop', handoffId: nonUnlockRec.handoffId, source: 'native_overlay' });
      }

      // Opt-out lock_screen (autoResumeOnUnlock: false) stays in awaiting_human.
      const optOutRec = storeInbox.requestHandoff({
        sessionId: 'sess-optout',
        reason: 'lock_screen',
        autoResumeOnUnlock: false,
      });
      const optOutAttempt = storeInbox.notifyDesktopUnlock({ handoffId: optOutRec.handoffId });
      assert.equal(optOutAttempt.ok, false);
      assert.equal(optOutAttempt.error, 'UNLOCK_AUTO_RESUME_NOT_SUPPORTED');
      assert.equal(storeInbox.getSnapshot().state, 'awaiting_human');
      storeInbox.handleAction({ op: 'stop', handoffId: optOutRec.handoffId, source: 'native_overlay' });
    } finally {
      storeInbox.close();
    }

    results.lockScreenAndUacAutoTransition = { passed: true };
  }

  // =========================================================================
  // 4. I4-R3: ALL Desktop Class-A Handoffs Persist & Preserve fallbackVerifyTarget
  // =========================================================================
  {
    const fbDir = path.join(root, 'desktop-class-a-fallback');
    assert.ok(DESKTOP_CLASS_A_REASONS.length >= 14);
    for (const reason of DESKTOP_CLASS_A_REASONS) {
      assert.equal(isClassAReason(reason), true, `${reason} must be in CLASS_A_REASONS`);
      assert.equal(isDesktopClassAReason(reason), true, `${reason} must be in DESKTOP_CLASS_A_REASONS`);

      const store = createHandoffStore({ controlDir: fbDir });
      const rec = store.requestHandoff({
        sessionId: `sess-${reason}`,
        reason,
        riskLevel: 'high',
        allowApproveOnce: true, // must be forced false
        where: {
          surface: 'desktop',
          nativeWindowHandle: '0xDEAD',
          windowTitle: `Transient ${reason} Prompt`,
          transient: true,
        },
        fallbackVerifyTarget: {
          surface: 'desktop',
          nativeWindowHandle: '0xBEEF',
          windowTitle: `Owner App for ${reason} (Bearer secret_token_1234567890)`,
          processName: 'notepad.exe',
          expectedState: `post_${reason}_recovered`,
        },
      });
      assert.equal(rec.privacyCurtain, true);
      assert.equal(rec.allowApproveOnce, false);
      assert.ok(rec.fallbackVerifyTarget, `${reason}: fallbackVerifyTarget must be surfaced immediately on awaiting_human`);
      assert.equal(rec.fallbackVerifyTarget.nativeWindowHandle, '0xBEEF');
      assert.equal(rec.fallbackVerifyTarget.processName, 'notepad.exe');
      assert.equal(rec.fallbackVerifyTarget.expectedState, `post_${reason}_recovered`);
      assert.equal(
        rec.fallbackVerifyTarget.windowTitle.includes('secret_token_1234567890'),
        false,
        `${reason}: fallbackVerifyTarget.windowTitle must redact Bearer secrets`,
      );
      assert.ok(rec.fallbackVerifyTarget.windowTitle.includes('<secret>'));
      assert.equal(rec.where.fallbackVerifyTarget.nativeWindowHandle, '0xBEEF');

      // Verify persistence on disk & restart hydration BEFORE resolution.
      const rawDisk = JSON.parse(await readFile(path.join(fbDir, 'handoff.json'), 'utf8'));
      assert.equal(rawDisk.active.fallbackVerifyTarget.nativeWindowHandle, '0xBEEF');
      assert.equal(rawDisk.current.fallbackVerifyTarget.processName, 'notepad.exe');
      assert.equal(rawDisk.current.fallbackVerifyTarget.expectedState, `post_${reason}_recovered`);
      store.close();

      const restarted = createHandoffStore({ controlDir: fbDir });
      assert.equal(restarted.getSnapshot().current.fallbackVerifyTarget.nativeWindowHandle, '0xBEEF');
      assert.equal(restarted.getSnapshot().current.fallbackVerifyTarget.expectedState, `post_${reason}_recovered`);

      // Complete -> resuming_verify -> verifyTargets & resumePayload preserve fallbackVerifyTarget!
      const done = restarted.handleAction({
        op: 'complete',
        handoffId: rec.handoffId,
        revision: rec.revision,
        sessionId: `sess-${reason}`,
        source: 'desktop_overlay',
      });
      assert.equal(done.ok, true);
      assert.equal(done.state, 'resuming_verify');
      assert.equal(done.handoff.fallbackVerifyTarget.nativeWindowHandle, '0xBEEF');
      assert.equal(done.handoff.fallbackVerifyTarget.processName, 'notepad.exe');
      assert.equal(done.handoff.fallbackVerifyTarget.expectedState, `post_${reason}_recovered`);
      assert.equal(done.resumePayload.fallbackVerifyTarget.nativeWindowHandle, '0xBEEF');
      assert.equal(done.resumePayload.fallbackVerifyTarget.expectedState, `post_${reason}_recovered`);

      const verifyTargets = getHandoffVerifyTargets(done.handoff);
      assert.equal(verifyTargets.length, 2);
      assert.equal(verifyTargets[0].nativeWindowHandle, '0xDEAD');
      assert.equal(verifyTargets[1].nativeWindowHandle, '0xBEEF');
      assert.equal(verifyTargets[1].processName, 'notepad.exe');
      assert.equal(verifyTargets[1].expectedState, `post_${reason}_recovered`);

      restarted.completeVerification(rec.handoffId, {
        sessionId: `sess-${reason}`,
        verifiedByTool: 'snapshot',
        verifiedVia: 'fallback',
      });
      assert.equal(restarted.getSnapshot().lastResolved.fallbackVerifyTarget.nativeWindowHandle, '0xBEEF');
      restarted.close();
    }

    // Also verify top-level fallbackVerifyTarget works even when opts.where is omitted.
    const fbOnlyStore = createHandoffStore({ controlDir: path.join(root, 'fb-only') });
    try {
      const recOnly = fbOnlyStore.requestHandoff({
        sessionId: 'sess-fb-only',
        reason: 'uac_prompt',
        fallbackVerifyTarget: {
          nativeWindowHandle: '0x7777',
          windowTitle: 'Main App',
          processName: 'app.exe',
          expectedState: 'uac_resolved',
        },
      });
      assert.equal(recOnly.fallbackVerifyTarget.nativeWindowHandle, '0x7777');
      assert.equal(recOnly.fallbackVerifyTarget.expectedState, 'uac_resolved');
      const targetsOnly = getHandoffVerifyTargets(recOnly);
      assert.equal(targetsOnly.length, 1);
      assert.equal(targetsOnly[0].nativeWindowHandle, '0x7777');
      assert.equal(buildHandoffResumePayload(recOnly).fallbackVerifyTarget.expectedState, 'uac_resolved');
    } finally {
      fbOnlyStore.close();
    }

    results.desktopClassAFallbackVerifyTarget = {
      passed: true,
      reasonsVerified: DESKTOP_CLASS_A_REASONS.length,
    };
  }

  // =========================================================================
  // 5. Wave4D-5 R3 P1-4 & P2-4: Fallback-Only `resuming_verify` Non-Bypass
  //    & `buildHandoffResumePayloadLocal` Unlock Metadata Propagation
  // =========================================================================
  {
    const fbGuardDir = path.join(root, 'r3-fb-only-guard');
    let clock = 1700002000000;
    const store = createHandoffStore({ controlDir: fbGuardDir, now: () => clock });
    try {
      // 5a. Fallback-only handoff record MUST NOT match unrelated windows or tabs!
      const fbOnlyRec = store.requestHandoff({
        sessionId: 'sess-fb-guard',
        reason: 'uac_prompt',
        fallbackVerifyTarget: {
          nativeWindowHandle: '0x7777',
          windowTitle: 'Main App',
          processName: 'app.exe',
          expectedState: 'uac_resolved',
        },
      });
      const done = store.handleAction({
        op: 'complete',
        handoffId: fbOnlyRec.handoffId,
        revision: fbOnlyRec.revision,
        sessionId: 'sess-fb-guard',
        source: 'desktop_overlay',
      });
      assert.equal(done.state, 'resuming_verify');

      const unrelatedWin = matchHandoffVerifyTarget(
        done.handoff,
        'snapshot',
        { nativeWindowHandle: '0x9999' },
        { content: [{ type: 'text', text: JSON.stringify({ ok: true, nativeWindowHandle: '0x9999', title: 'Other App' }) }] },
      );
      assert.deepEqual(unrelatedWin, { matched: false, verifiedVia: null }, 'fallback-only handoff MUST NOT match unrelated window');

      const unrelatedTab = matchHandoffVerifyTarget(
        done.handoff,
        'snapshot',
        { browserTab: 't99' },
        { content: [{ type: 'text', text: JSON.stringify({ ok: true, browserTab: 't99', url: 'https://unrelated.example' }) }] },
      );
      assert.deepEqual(unrelatedTab, { matched: false, verifiedVia: null }, 'fallback-only handoff MUST NOT match unrelated browser tab');

      const directNoWhere = matchHandoffVerifyTarget(
        { handoffId: 'h-direct-fb', fallbackVerifyTarget: { nativeWindowHandle: '0x7777' } },
        'snapshot',
        { nativeWindowHandle: '0x1111' },
        { content: [{ type: 'text', text: JSON.stringify({ ok: true, nativeWindowHandle: '0x1111' }) }] },
      );
      assert.deepEqual(directNoWhere, { matched: false, verifiedVia: null }, 'top-level fallbackVerifyTarget without where MUST NOT match unrelated window');

      const matchedFallback = matchHandoffVerifyTarget(
        done.handoff,
        'snapshot',
        { nativeWindowHandle: '0x7777' },
        { content: [{ type: 'text', text: JSON.stringify({ ok: true, nativeWindowHandle: '0x7777', title: 'Main App' }) }] },
      );
      assert.deepEqual(matchedFallback, { matched: true, verifiedVia: 'fallback' });

      // Middleware enforcement: unrelated observation keeps resuming_verify; matching fallback clears it
      const middleware = createHandoffExecuteMiddleware({ handoffStore: store });
      const agent = { id: 'sess-fb-guard', session: { id: 'sess-fb-guard' }, phase: { kind: 'running', turn: 1 } };
      await middleware(
        { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { nativeWindowHandle: '0x9999' }, agent },
        async () => ({ isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, nativeWindowHandle: '0x9999' }) }] }),
      );
      assert.equal(store.getSnapshot().state, 'resuming_verify', 'unrelated window must NEVER clear fallback-only resuming_verify');

      let blockedWriteRan = false;
      const blockedWrite = await middleware(
        { name: 'mcp__wincu__windows_computer_use_click', arguments: { nativeWindowHandle: '0x9999', elementId: 'x' }, agent },
        async () => { blockedWriteRan = true; return { isError: false, content: [{ type: 'text', text: '{"ok":true}' }] }; },
      );
      assert.equal(blockedWriteRan, false);
      assert.equal(blockedWrite.code, 'WCU_HANDOFF_VERIFY_REQUIRED');

      await middleware(
        { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { nativeWindowHandle: '0x7777' }, agent },
        async () => ({ isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, nativeWindowHandle: '0x7777' }) }] }),
      );
      assert.equal(store.getSnapshot().state, 'idle');
      assert.equal(store.getSnapshot().lastResolved.verifiedVia, 'fallback');

      // 5b. R3 P2-4: Middleware resume payload propagates handoffKind, unlockDetectedAt, verifyReason
      const unlockAgent = { id: 'sess-unlock-meta', session: { id: 'sess-unlock-meta' }, phase: { kind: 'running', turn: 2 } };
      const suspendedCall = middleware(
        { name: 'mcp__wincu__windows_computer_use_click', arguments: { elementId: 'btn1' }, agent: unlockAgent },
        async () => ({
          isError: false,
          content: [{
            type: 'text',
            text: JSON.stringify({
              handoffSuspend: true,
              reason: 'lock_screen',
              riskLevel: 'high',
              where: { surface: 'desktop', processName: 'LockApp.exe', windowTitle: 'Windows Default Lock Screen' },
              fallbackVerifyTarget: { nativeWindowHandle: '0x4010', processName: 'EXCEL.EXE' },
            }),
          }],
        }),
      );
      const activeLock = await waitUntil(() => store.getSnapshot().state === 'awaiting_human' && store.getSnapshot().current, 'awaiting_human lock_screen');
      clock = 1700002345678;
      store.notifyDesktopUnlock({ handoffId: activeLock.handoffId, source: 'wts_session_unlock' });

      const resumed = await suspendedCall;
      assert.equal(resumed.handoffResumed, true);
      assert.equal(resumed.resumePayload.handoffKind, 'lock_screen', 'buildHandoffResumePayloadLocal must propagate handoffKind');
      assert.equal(resumed.resumePayload.unlockDetectedAt, 1700002345678, 'buildHandoffResumePayloadLocal must propagate unlockDetectedAt');
      assert.equal(resumed.resumePayload.verifyReason, 'lock_screen_unlocked', 'buildHandoffResumePayloadLocal must propagate verifyReason');
      assert.equal(resumed.resumePayload.fallbackVerifyTarget.nativeWindowHandle, '0x4010');
      const parsedTextPayload = JSON.parse(resumed.content[0].text);
      assert.equal(parsedTextPayload.handoffKind, 'lock_screen');
      assert.equal(parsedTextPayload.unlockDetectedAt, 1700002345678);
      assert.equal(parsedTextPayload.verifyReason, 'lock_screen_unlocked');
    } finally {
      store.close();
    }

    results.r3P14AndP24HandoffGuardAndUnlockMeta = { passed: true };
  }

  // Keep late tool replies from replacing an active card or reversing a human decision.
  for (const decision of ['superseded', 'turn_ended', 'parallel', 'stop', 'complete', 'complete_then_stop']) {
    const store = createHandoffStore({ controlDir: path.join(root, 'handoff-' + decision) });
    try {
      const run = createHandoffExecuteMiddleware({ handoffStore: store });
      const sessionId = 'handoff-races';
      const agent = { session: { id: sessionId }, phase: { kind: 'running', turn: 1 } };
      const exec = { name: 'mcp__wincu__windows_computer_use_click', agent };
      const event = { handoffSuspend: true, handoff: { reason: 'confirm_choice', outcomeState: 'dispatched_unverified' } };
      let release;
      const late = run(exec, () => new Promise(resolve => { release = resolve; }));
      const sent = run(exec, async () => event);
      const card = await waitUntil(() => store.getSnapshot().current, 'manual choice');
      const blocked = run(exec, () => assert.fail('must not replay a write'));
      const respond = op => {
        const current = store.getSnapshot().current;
        assert.equal(current.handoffId, card.handoffId);
        assert.equal(store.handleAction({ op, sessionId, handoffId: card.handoffId,
          revision: current.revision, source: 'desktop_overlay' }).ok, true);
      };
      if (decision === 'superseded') store.requestHandoff({ sessionId, reason: 'confirm_exit' });
      if (decision === 'turn_ended') store.markTurnEnded(card.handoffId);
      if (decision.startsWith('complete')) respond('complete');
      if (decision.endsWith('stop')) respond('stop');
      const before = store.getSnapshot();
      release(event);
      await new Promise(resolve => setImmediate(resolve));
      const after = store.getSnapshot();
      assert.equal(after.epoch, before.epoch, 'a late result must not create another card');
      assert.equal(after.state, before.state);
      assert.equal(after.current?.handoffId, before.current?.handoffId);
      if (decision === 'parallel') respond('stop');
      const interrupted = result => {
        assert.equal(result.isError, true);
        assert.equal(result.code, 'WCU_HANDOFF_INTERRUPTED');
        assert.doesNotMatch(JSON.stringify(result), /USER_HANDOFF_COMPLETED|handoffResumed/);
      };
      interrupted(await late);
      for (const result of await Promise.all([sent, blocked])) {
        if (decision === 'complete') {
          assert.equal(result.handoffResumed, true);
          assert.equal(result.resumePayload.readOnlyVerifyRequired, true);
          assert.equal(result.resumePayload.replayPreviousWrite, false);
        } else if (decision.endsWith('stop') || decision === 'parallel') {
          assert.equal(result.error.message, 'COMPUTER_USE_STOPPED_IN_DSH');
        } else interrupted(result);
      }
    } finally {
      store.close();
    }
  }
  // Only an exact in-flight match may join a prompt. An unscoped session is stored as null.
  for (const [sessionId, turn, joins] of [[null, null, true], ['other', null, false], [null, 2, false]]) {
    const store = createHandoffStore({ controlDir: path.join(root, 'join-' + (sessionId || turn || 'unscoped')) });
    try {
      const run = createHandoffExecuteMiddleware({ handoffStore: store });
      const result = run({ name: 'mcp__wincu__windows_computer_use_click' }, async () => {
        const record = store.requestHandoff({ sessionId, turn, reason: 'confirm_choice' });
        return { handoffSuspend: true, handoff: { handoffId: record.handoffId } };
      });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(store.getSnapshot().epoch, 1);
      const { handoffId, revision } = store.getSnapshot().current;
      assert.equal(store.handleAction({ op: 'stop', sessionId, handoffId, revision, source: 'desktop_overlay' }).ok, true);
      assert.equal((await result).error.message, joins ? 'COMPUTER_USE_STOPPED_IN_DSH' : 'WCU_HANDOFF_INTERRUPTED');
    } finally {
      store.close();
    }
  }
  results.handoffInterruption = { passed: true };

  // =========================================================================
  // 6. Wave4D-5 R3 P2-8: `resolveRecipeRootsLocal(env)` Direct Env Support
  // =========================================================================
  {
    const customDataDir = path.join(root, 'custom-wcu-data');
    const rootsFromWcuData = resolveRecipeRootsLocal({ WCU_DATA_DIR: customDataDir });
    assert.equal(rootsFromWcuData.installedDir, path.join(customDataDir, 'recipes', 'installed'));
    assert.equal(rootsFromWcuData.overridesDir, path.join(customDataDir, 'recipes', 'overrides'));
    assert.equal(rootsFromWcuData.indexFile, path.join(customDataDir, 'recipes', 'index.json'));

    const customDshHome = path.join(root, 'custom-dsh-home');
    const rootsFromDshHome = resolveRecipeRootsLocal({
      DSH_HOME: customDshHome,
      LOCALAPPDATA: path.join(root, 'empty-localappdata'),
    });
    assert.ok(
      rootsFromDshHome.installedDir.toLowerCase().includes(path.basename(customDshHome).toLowerCase()),
      `direct DSH_HOME env must NOT be silently ignored: ${rootsFromDshHome.installedDir}`,
    );

    const customPluginRoot = path.join(root, 'custom-plugin-root');
    const rootsFromOpts = resolveRecipeRootsLocal({
      env: { WCU_DATA_DIR: customDataDir },
      pluginRoot: customPluginRoot,
    });
    assert.equal(rootsFromOpts.builtinDir, path.resolve(customPluginRoot, 'recipes', 'builtin'));
    assert.equal(rootsFromOpts.installedDir, path.join(customDataDir, 'recipes', 'installed'));

    // End-to-end syncLearnedIndex honors custom WCU_DATA_DIR recipe directory directly
    const customEnvBase = path.join(root, 'custom-env-recipe-e2e');
    const customEnv = {
      ...process.env,
      DSH_HOME: path.join(customEnvBase, 'dsh'),
      WCU_DATA_DIR: path.join(customEnvBase, 'data'),
      WCU_EXPERIENCE_DIR: path.join(customEnvBase, 'exp'),
      WCU_TEST_CASE_DIR: path.join(customEnvBase, 'cases'),
      WCU_LEARNED_INDEX_FILE: path.join(customEnvBase, 'learned-index.json'),
    };
    const customRoots = resolveRecipeRootsLocal(customEnv);
    const customSiteDir = path.join(customRoots.installedDir, 'custom-env-site');
    await mkdir(customSiteDir, { recursive: true });
    await writeFile(
      path.join(customSiteDir, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 'dsh-site-recipe/v1',
        site: 'custom-env-site',
        version: '1.0.0',
        title: 'Custom Env Site',
        description: 'Direct env WCU_DATA_DIR recipe indexing check',
        author: 'test',
        license: 'MIT',
        match: {
          origins: ['https://custom-env.example'],
          domains: ['custom-env.example'],
          pathPrefixes: ['/query'],
        },
        commands: {
          search: {
            summary: 'Search Custom Env Site',
            aliases: ['custom env search'],
            risk: { readOnly: true, level: 'read', sideEffects: [] },
            parameters: { q: { type: 'string', required: true, minLength: 1, maxLen: 64, maxLength: 64 } },
            steps: [
              {
                type: 'navigate',
                urlTemplate: 'https://custom-env.example/query',
                origin: 'https://custom-env.example',
                queryParams: [{ name: 'q', paramKey: 'q', required: true, maxLen: 64 }],
              },
              {
                type: 'extract',
                mode: 'single',
                containerSelector: '#main',
                fields: { title: { selector: 'h1', attr: 'text', maxLen: 120 } },
              },
            ],
          },
        },
      }, null, 2),
      'utf8',
    );
    const customIdx = await syncLearnedIndex(customEnv);
    assert.ok(
      customIdx.entries.some((e) => e.kind === 'recipe' && e.site === 'custom-env-site'),
      'syncLearnedIndex must index recipes from custom WCU_DATA_DIR env',
    );

    results.r3P28ResolveRecipeRootsLocal = { passed: true, installedDir: customRoots.installedDir };
  }

  assert.equal(PRIVACY_CURTAIN_ERROR, 'WCU_PRIVACY_CURTAIN_ACTIVE');
  assert.equal(HANDOFF_STREAM_ROUTE, '/dsh-computer-use-win/api/handoff/stream');
  assert.ok(CLASS_A_REASONS.includes('lock_screen') && CLASS_A_REASONS.includes('uac_prompt'));

  console.log(JSON.stringify({ passed: true, suite: 'v7-iter4-w10-handoff-decouple', results }));
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
