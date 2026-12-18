// Iteration 6 Wave-08 (I6-W08) comprehensive headless regression suite:
// 1. [I6-R3 #2] SSO/OAuth Popup & Desktop Login-Modal `resuming_verify` Deadlock Fix:
//    - `handoff-store.mjs`: preserves `fallbackVerifyTarget` (`openerTabKey`, `ownerHwnd`,
//      `browserKey`, `parentBrowserTab`, `ownerWindowHandle`) alongside `verifyTarget`,
//      provides single-use `unlockFallbackVerifyOnTargetGone(sessionId, { reason })`
//      that NEVER bypasses mandatory read-only observation, persists across restarts,
//      and keeps strict 1-file static closure (0 static local imports).
//    - `dsh-plugin.mjs`: accepts `fallbackVerifyTarget` and detects confirmed target-gone
//      failures (`BROWSER_TAB_NOT_FOUND`, `No tab`, `Target closed`, `WINDOW_NOT_FOUND`,
//      `!IsWindow`) strictly on read-only observations targeting `verifyTarget`, calling
//      `unlockFallbackVerifyOnTargetGone` and allowing the next real read-only observation
//      of an active same-session parent tab/window to clear `resuming_verify` while keeping
//      ALL write tools strictly blocked until that observation succeeds.
// 2. [M6] Lossless Desktop Homogeneous-Sibling Outline Folding (`mcp/observation-budget.mjs`):
//    - Exports `foldDesktopHomogeneousSiblings(lines, options)` and integrates into desktop
//      outline formatting (opt-out via `foldHomogeneousSiblings: false`), emitting `@repeat(N)`
//      headers + compact pipe rows retaining 100% of clickable `[id]`s & names with >= 35-40%
//      byte reduction on 60-file Explorer folders.
// 3. [Cold-Start & RoleKV]: preserves lazy `camel-taint.mjs` & `usage-history.mjs`,
//    fast cold-start (`<= 45 ms` local / `<= 65 ms` on shared CI runners), and `stride=6` quantization (`<= ceil(steps/6)` mutations).
// Strictly headless; zero host GUI windows.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  buildHandoffResumePayload,
  createHandoffStore,
  getHandoffVerifyTargets,
  readPrivacyCurtain,
} from '../mcp/handoff-store.mjs';
import {
  compactHistoricalObservationsWithAnchor,
  createCompactionEpochStore,
  createHandoffExecuteMiddleware,
  detectVerifyTargetGoneFailure,
  matchHandoffVerifyTarget,
} from '../mcp/dsh-plugin.mjs';
import {
  budgetDesktopOutline,
  foldDesktopHomogeneousSiblings,
  formatDesktopOutline,
} from '../mcp/observation-budget.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MCP_DIR = path.join(REPO_ROOT, 'mcp');
const root = mkdtempSync(path.join(os.tmpdir(), 'wcu-iter6-w08-'));
const results = {};

function makeToolJson(obj, { isError = false } = {}) {
  return {
    isError,
    content: [{ type: 'text', text: JSON.stringify(obj) }],
  };
}

function makeNavSnapshot(step) {
  return {
    role: 'tool',
    toolName: 'mcp__wincu__windows_computer_use_snapshot',
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: true,
          action: 'snapshot',
          tab: { url: `https://portal.example.test/step/${step}?tok=sec_${step}`, title: `Nav ${step}` },
          v7: { v: 1, backend: 'cdp', dispatch: 'not_sent', outcome: 'confirmed' },
          outline: `OUTLINE_${step}_` + 'X'.repeat(600),
        }),
      },
    ],
  };
}

function buildExplorer60InlineTree({ hwnd = 7101, mixed = false, lang = 'zh' } = {}) {
  const typesZh = ['Microsoft Word 文档', 'PDF 文档', 'Microsoft Excel 工作表', '文本文档'];
  const typesEn = ['Microsoft Word Document', 'PDF File', 'Microsoft Excel Worksheet', 'Text Document'];
  const exts = ['.docx', '.pdf', '.xlsx', '.txt'];
  const files = Array.from({ length: 60 }, (_, i) => {
    const idxStr = String(i + 1).padStart(2, '0');
    const name = `Q4_report_${idxStr}${mixed ? exts[i % 4] : '.pdf'}`;
    const dateVal = `2026/12/${String(10 + (i % 20)).padStart(2, '0')} 14:${String(i % 60).padStart(2, '0')}`;
    const typeVal = mixed
      ? (lang === 'zh' ? typesZh[i % 4] : typesEn[i % 4])
      : (lang === 'zh' ? 'PDF 文档' : 'PDF File');
    const sizeVal = `${(i + 1) * 16} KB`;
    return {
      id: `uia:rt:${hwnd}:f${String(i).padStart(2, '0')}`,
      controlType: 'ListItem',
      name,
      children: [
        { id: `uia:rt:${hwnd}:f${i}-d`, controlType: 'Edit', name: lang === 'zh' ? '修改日期' : 'Date modified', value: dateVal, isReadOnly: true },
        { id: `uia:rt:${hwnd}:f${i}-t`, controlType: 'Edit', name: lang === 'zh' ? '类型' : 'Type', value: typeVal, isReadOnly: true },
        { id: `uia:rt:${hwnd}:f${i}-s`, controlType: 'Edit', name: lang === 'zh' ? '大小' : 'Size', value: sizeVal, isReadOnly: true },
      ],
    };
  });
  return {
    id: `uia:rt:${hwnd}:win`,
    controlType: 'Window',
    name: 'Reports - File Explorer',
    nativeWindowHandle: hwnd,
    className: 'CabinetWClass',
    children: [
      { id: `uia:rt:${hwnd}:list`, controlType: 'List', name: '项目视图', children: files },
    ],
  };
}

function buildExplorer60MultiLineTree({ hwnd = 7102, mixed = true } = {}) {
  const types = ['PDF Document', 'Word Document', 'Excel Sheet', 'Text File'];
  const rows = Array.from({ length: 60 }, (_, i) => ({
    id: `uia:rt:${hwnd}:row-${String(i).padStart(2, '0')}`,
    controlType: 'DataItem',
    name: `invoice_${String(i + 1).padStart(3, '0')}.pdf`,
    children: [
      { id: `uia:rt:${hwnd}:r${i}-d`, controlType: 'Text', name: `2026-12-${String(10 + (i % 20)).padStart(2, '0')} 09:${String(i % 60).padStart(2, '0')}` },
      { id: `uia:rt:${hwnd}:r${i}-t`, controlType: 'Text', name: mixed ? types[i % 4] : 'PDF Document' },
      { id: `uia:rt:${hwnd}:r${i}-s`, controlType: 'Text', name: `${(i + 1) * 24} KB` },
      { id: `uia:rt:${hwnd}:r${i}-open`, controlType: 'Button', name: 'Open' },
    ],
  }));
  return {
    id: `uia:rt:${hwnd}:win`,
    controlType: 'Window',
    name: 'Invoices - File Explorer',
    nativeWindowHandle: hwnd,
    children: [
      { id: `uia:rt:${hwnd}:grid`, controlType: 'DataGrid', name: 'Files', children: rows },
    ],
  };
}

try {
  // =========================================================================
  // 1. I6-R3 #2: handoff-store.mjs fallbackVerifyTarget + Single-Use Unlock
  //    + 1-File Static Closure (0 Static Local Imports)
  // =========================================================================
  {
    const handoffSrc = readFileSync(path.join(MCP_DIR, 'handoff-store.mjs'), 'utf8');
    const staticLocalImports = [];
    const importRe = /^\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.\/[^'"]+)['"]/gm;
    let m;
    while ((m = importRe.exec(handoffSrc))) {
      staticLocalImports.push(m[1]);
    }
    assert.deepEqual(
      staticLocalImports,
      [],
      `mcp/handoff-store.mjs must remain a 1-file static closure (0 static local imports), found: ${staticLocalImports.join(', ')}`,
    );

    const storeDir = path.join(root, 'handoff-unlock-store');
    let clock = 1_770_000_000_000;
    const store = createHandoffStore({ controlDir: storeDir, now: () => clock, watchInbox: false });

    try {
      // 1a. openerTabKey + ownerHwnd preserved & auto-derived into fallbackVerifyTarget
      const ssoRec = store.requestHandoff({
        sessionId: 'sess-sso-1',
        reason: 'password',
        riskLevel: 'high',
        where: {
          surface: 'extension_tab',
          browserTab: 't_popup_2',
          openerTabKey: 't_parent_1',
          origin: 'https://idp.sso.example.test/oauth?code=SECRET_CODE',
          title: 'SSO Sign In',
        },
      });
      assert.equal(ssoRec.where.browserTab, 't_popup_2');
      assert.equal(ssoRec.where.openerTabKey, 't_parent_1');
      assert.equal(ssoRec.fallbackVerifyTarget.openerTabKey, 't_parent_1');
      assert.equal(ssoRec.fallbackVerifyTarget.browserTab, 't_parent_1');

      // Unlock MUST fail while in awaiting_human (privacyCurtain stays active!)
      const earlyUnlock = store.unlockFallbackVerifyOnTargetGone('sess-sso-1', { reason: 'BROWSER_TAB_NOT_FOUND' });
      assert.equal(earlyUnlock.ok, false);
      assert.equal(earlyUnlock.unlocked, false);
      assert.equal(earlyUnlock.error, 'NOT_RESUMING_VERIFY');
      assert.equal(store.getSnapshot().state, 'awaiting_human');
      assert.equal(readPrivacyCurtain(storeDir).privacyCurtain, true);

      const compSso = store.complete({
        handoffId: ssoRec.handoffId,
        revision: ssoRec.revision,
        sessionId: 'sess-sso-1',
        source: 'chat_card',
      });
      assert.equal(compSso.ok, true);
      assert.equal(compSso.state, 'resuming_verify');
      assert.equal(compSso.handoff.verifyTarget.browserTab, 't_popup_2');
      assert.equal(compSso.handoff.fallbackVerifyTarget.openerTabKey, 't_parent_1');
      assert.equal(compSso.handoff.fallbackVerifyTarget.browserTab, 't_parent_1');
      assert.equal(compSso.resumePayload.fallbackVerifyTarget.browserTab, 't_parent_1');

      const targets = getHandoffVerifyTargets(compSso.handoff);
      assert.equal(targets.length, 2);
      assert.equal(targets[0].browserTab, 't_popup_2');
      assert.equal(targets[1].browserTab, 't_parent_1');

      // Cross-session & missing-session unlock attempts MUST fail closed
      assert.equal(
        store.unlockFallbackVerifyOnTargetGone('sess-other', { reason: 'BROWSER_TAB_NOT_FOUND' }).error,
        'HANDOFF_SESSION_MISMATCH',
      );
      assert.equal(
        store.unlockFallbackVerifyOnTargetGone(undefined, { reason: 'BROWSER_TAB_NOT_FOUND' }).error,
        'HANDOFF_SESSION_MISMATCH',
      );
      assert.equal(
        store.unlockFallbackVerifyOnTargetGone('sess-sso-1', { handoffId: 'hf_wrong', reason: 'BROWSER_TAB_NOT_FOUND' }).error,
        'HANDOFF_NOT_FOUND',
      );
      assert.equal(store.getSnapshot().current.fallbackVerifyUnlocked, undefined);

      // Owning session unlock succeeds ONCE and KEEPS state in resuming_verify!
      clock += 1000;
      const unlocked1 = store.unlockFallbackVerifyOnTargetGone('sess-sso-1', { reason: 'BROWSER_TAB_NOT_FOUND' });
      assert.equal(unlocked1.ok, true);
      assert.equal(unlocked1.unlocked, true);
      assert.equal(unlocked1.applied, true);
      assert.equal(unlocked1.state, 'resuming_verify', 'Unlock MUST NEVER bypass resuming_verify');
      assert.equal(unlocked1.readOnlyVerifyRequired, true);
      assert.equal(unlocked1.reason, 'BROWSER_TAB_NOT_FOUND');
      assert.equal(store.getSnapshot().state, 'resuming_verify');
      assert.equal(store.getSnapshot().current.fallbackVerifyUnlocked, true);
      assert.equal(store.getSnapshot().current.fallbackVerifyConsumed, false);
      assert.equal(buildHandoffResumePayload(store.getSnapshot().current).fallbackVerifyUnlocked, true);

      // Strict single-use: 2nd unlock call on the SAME handoff record is rejected!
      const unlocked2 = store.unlockFallbackVerifyOnTargetGone('sess-sso-1', { reason: 'Target closed' });
      assert.equal(unlocked2.ok, false);
      assert.equal(unlocked2.unlocked, false);
      assert.equal(unlocked2.alreadyUnlocked, true);
      assert.equal(unlocked2.error, 'FALLBACK_VERIFY_ALREADY_UNLOCKED');

      // Persistence across bridge restart: single-use & unlocked state survive handoff.json rehydration!
      store.close();
      const rehydrated = createHandoffStore({ controlDir: storeDir, now: () => clock, watchInbox: false });
      try {
        assert.equal(rehydrated.getSnapshot().state, 'resuming_verify');
        assert.equal(rehydrated.getSnapshot().current.fallbackVerifyUnlocked, true);
        assert.equal(rehydrated.getSnapshot().current.fallbackVerifyUnlockReason, 'BROWSER_TAB_NOT_FOUND');
        assert.equal(
          rehydrated.unlockFallbackVerifyOnTargetGone('sess-sso-1', { reason: 'No tab' }).error,
          'FALLBACK_VERIFY_ALREADY_UNLOCKED',
          'Single-use unlock guard must persist across store restarts',
        );

        const settled = rehydrated.completeVerification(ssoRec.handoffId, {
          sessionId: 'sess-sso-1',
          verifiedByTool: 'snapshot',
          verifiedVia: 'target_gone_fallback',
        });
        assert.equal(settled.ok, true);
        assert.equal(settled.state, 'idle');
        assert.equal(settled.handoff.verifiedVia, 'target_gone_fallback');
        assert.equal(settled.handoff.fallbackVerifyConsumed, true);

        // 1b. Desktop ownerHwnd preservation + fresh handoff gets its own single-use allowance
        const desktopRec = rehydrated.requestHandoff({
          sessionId: 'sess-sso-1',
          reason: 'credential_ui',
          where: {
            surface: 'desktop',
            nativeWindowHandle: '0x9001',
            ownerHwnd: '0x1001',
            windowTitle: 'Corporate Login',
          },
        });
        assert.equal(desktopRec.where.ownerHwnd, '0x1001');
        assert.equal(desktopRec.fallbackVerifyTarget.ownerHwnd, '0x1001');
        assert.equal(desktopRec.fallbackVerifyTarget.nativeWindowHandle, '0x1001');
        assert.equal(desktopRec.fallbackVerifyUnlocked, undefined, 'New handoff must start with clean unlock state');
        rehydrated.handleAction({ op: 'stop', handoffId: desktopRec.handoffId, sessionId: 'sess-sso-1', source: 'desktop_overlay' });
      } finally {
        rehydrated.close();
      }
    } finally {
      store.close();
    }

    results.handoffStoreFallbackAndSingleUseUnlock = { passed: true, staticLocalImports: 0 };
  }

  // =========================================================================
  // 2. I6-R3 #2: Middleware E2E — SSO/OAuth Popup & Desktop Login-Modal
  //    Target-Gone Deadlock Recovery + Strict Write-Tool Blocking
  // =========================================================================
  {
    const mwDir = path.join(root, 'mw-sso-deadlock');
    const store = createHandoffStore({ controlDir: mwDir, watchInbox: false });
    const middleware = createHandoffExecuteMiddleware({ handoffStore: store });
    const agentOwner = { session: { id: 'sess-oauth-1' }, phase: { kind: 'running', turn: 1 } };
    const agentOther = { session: { id: 'sess-attacker' }, phase: { kind: 'running', turn: 1 } };
    const sig = new AbortController().signal;

    try {
      // 2a. Explicit fallbackVerifyTarget via openerTabKey (no target-gone needed)
      const recOpener = store.requestHandoff({
        sessionId: 'sess-oauth-1',
        reason: 'password',
        where: { surface: 'extension_tab', browserTab: 't_idp', openerTabKey: 't_app' },
      });
      store.complete({ handoffId: recOpener.handoffId, revision: recOpener.revision, sessionId: 'sess-oauth-1', source: 'chat_card' });
      assert.equal(store.getSnapshot().state, 'resuming_verify');

      // Wrong tab rejected
      await middleware(
        { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { browserTab: 't_random' }, agent: agentOwner, signal: sig },
        async () => makeToolJson({ ok: true, browserTab: 't_random' }),
      );
      assert.equal(store.getSnapshot().state, 'resuming_verify');

      // Opener tab clears resuming_verify via 'fallback'
      await middleware(
        { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { browserTab: 't_app' }, agent: agentOwner, signal: sig },
        async () => makeToolJson({ ok: true, browserTab: 't_app', url: 'https://app.example.test/home' }),
      );
      assert.equal(store.getSnapshot().state, 'idle');
      assert.equal(store.getSnapshot().lastResolved.verifiedVia, 'fallback');

      // 2b. Explicit same-browser fallbackVerifyTarget ({ browserApp: 'chrome' })
      const recSameBrowser = store.requestHandoff({
        sessionId: 'sess-oauth-1',
        reason: '2fa',
        where: {
          surface: 'extension_tab',
          browserTab: 't_sso_popup',
          fallbackVerifyTarget: { surface: 'extension_tab', browserApp: 'chrome' },
        },
      });
      store.complete({ handoffId: recSameBrowser.handoffId, revision: recSameBrowser.revision, sessionId: 'sess-oauth-1', source: 'chat_card' });
      // Different browser (edge) rejected
      await middleware(
        { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { browserTab: 't_edge_1' }, agent: agentOwner, signal: sig },
        async () => makeToolJson({ ok: true, browserTab: 't_edge_1', browserApp: 'edge' }),
      );
      assert.equal(store.getSnapshot().state, 'resuming_verify');
      // Same browser (chrome) parent tab accepted
      await middleware(
        { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { browserTab: 't_chrome_parent' }, agent: agentOwner, signal: sig },
        async () => makeToolJson({ ok: true, browserTab: 't_chrome_parent', browserApp: 'chrome' }),
      );
      assert.equal(store.getSnapshot().state, 'idle');
      assert.equal(store.getSnapshot().lastResolved.verifiedVia, 'fallback');

      // 2c. PURE SSO/OAuth POPUP DEADLOCK (NO fallbackVerifyTarget recorded!)
      //     Test all 3 browser target-gone error signals: BROWSER_TAB_NOT_FOUND, No tab, Target closed (thrown)
      const browserGoneCases = [
        {
          label: 'BROWSER_TAB_NOT_FOUND_json',
          expectedReason: 'BROWSER_TAB_NOT_FOUND',
          failNext: async () => makeToolJson({ ok: false, code: 'BROWSER_TAB_NOT_FOUND', error: 'no open browser tab t_popup' }, { isError: true }),
        },
        {
          label: 'No_tab_plaintext',
          expectedReason: 'No tab',
          failNext: async () => ({ isError: true, content: [{ type: 'text', text: 'Error: No tab with given id t_popup' }] }),
        },
        {
          label: 'Target_closed_thrown',
          expectedReason: 'Target closed',
          failNext: async () => { throw new Error('Protocol error (Page.captureSnapshot): Target closed'); },
          throws: true,
        },
      ];

      for (const tc of browserGoneCases) {
        const rec = store.requestHandoff({
          sessionId: 'sess-oauth-1',
          reason: 'password',
          where: {
            surface: 'extension_tab',
            browserTab: 't_popup',
            origin: 'https://accounts.sso.example.test',
          },
        });
        store.complete({ handoffId: rec.handoffId, revision: rec.revision, sessionId: 'sess-oauth-1', source: 'chat_card' });
        assert.equal(store.getSnapshot().state, 'resuming_verify');

        // Before target-gone proof: observing parent tab t_parent MUST NOT clear resuming_verify!
        await middleware(
          { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { browserTab: 't_parent' }, agent: agentOwner, signal: sig },
          async () => makeToolJson({ ok: true, browserTab: 't_parent', url: 'https://app.example.test/dashboard' }),
        );
        assert.equal(store.getSnapshot().state, 'resuming_verify', `[${tc.label}] parent tab must be rejected before target-gone proof`);

        // Transient error on t_popup MUST NOT unlock fallback!
        await middleware(
          { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { browserTab: 't_popup' }, agent: agentOwner, signal: sig },
          async () => makeToolJson({ ok: false, error: 'TIMEOUT: page busy' }, { isError: true }),
        );
        assert.equal(store.getSnapshot().current.fallbackVerifyUnlocked, undefined, `[${tc.label}] transient TIMEOUT must NOT unlock`);

        // Target-gone error on WRONG tab t_bogus MUST NOT unlock fallback!
        await middleware(
          { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { browserTab: 't_bogus' }, agent: agentOwner, signal: sig },
          async () => makeToolJson({ ok: false, error: 'BROWSER_TAB_NOT_FOUND: no open browser tab t_bogus' }, { isError: true }),
        );
        assert.equal(store.getSnapshot().current.fallbackVerifyUnlocked, undefined, `[${tc.label}] wrong-tab BROWSER_TAB_NOT_FOUND must NOT unlock`);

        // Wrong-lane desktop error on t_popup MUST NOT unlock fallback!
        await middleware(
          { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { browserTab: 't_popup' }, agent: agentOwner, signal: sig },
          async () => makeToolJson({ ok: false, error: 'WINDOW_NOT_FOUND: !IsWindow' }, { isError: true }),
        );
        assert.equal(store.getSnapshot().current.fallbackVerifyUnlocked, undefined, `[${tc.label}] wrong-lane desktop error must NOT unlock browser verifyTarget`);

        // Confirmed target-gone failure SPECIFICALLY targeting t_popup -> unlocks single-use fallback!
        if (tc.throws) {
          await assert.rejects(
            () => middleware(
              { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { browserTab: 't_popup' }, agent: agentOwner, signal: sig },
              tc.failNext,
            ),
            /Target closed/,
          );
        } else {
          await middleware(
            { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { browserTab: 't_popup' }, agent: agentOwner, signal: sig },
            tc.failNext,
          );
        }

        const afterGone = store.getSnapshot();
        assert.equal(afterGone.state, 'resuming_verify', `[${tc.label}] state MUST stay resuming_verify after unlock`);
        assert.equal(afterGone.current.fallbackVerifyUnlocked, true, `[${tc.label}] fallbackVerifyUnlocked must flip true`);
        assert.equal(afterGone.current.fallbackVerifyUnlockReason, tc.expectedReason);

        // CRITICAL SECURITY: ALL write tools remain STRICTLY BLOCKED (0 next() calls)!
        let blockedWriteCalls = 0;
        for (const writeTool of ['click', 'type_text', 'set_value', 'keypress']) {
          const blocked = await middleware(
            { name: `mcp__wincu__windows_computer_use_${writeTool}`, arguments: { browserTab: 't_parent', elementId: 't_parent:1' }, agent: agentOwner, signal: sig },
            async () => { blockedWriteCalls++; return makeToolJson({ ok: true }); },
          );
          assert.equal(blocked.code, 'WCU_HANDOFF_VERIFY_REQUIRED', `[${tc.label}] write tool ${writeTool} must remain blocked`);
          const parsedBlocked = JSON.parse(blocked.content[0].text);
          assert.equal(parsedBlocked.fallbackVerifyUnlocked, true);
        }
        assert.equal(blockedWriteCalls, 0, `[${tc.label}] zero write next() invocations allowed before read-only verify`);

        // list_windows, untargeted empty snapshot, desktop ocr, cross-session snapshot, and failed parent snapshot MUST NOT clear!
        await middleware(
          { name: 'mcp__wincu__windows_computer_use_list_windows', arguments: {}, agent: agentOwner, signal: sig },
          async () => makeToolJson({ ok: true, windows: [{ browserTab: 't_parent' }] }),
        );
        await middleware(
          { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: {}, agent: agentOwner, signal: sig },
          async () => makeToolJson({ ok: true }),
        );
        await middleware(
          { name: 'mcp__wincu__windows_computer_use_ocr', arguments: {}, agent: agentOwner, signal: sig },
          async () => makeToolJson({ ok: true, lines: ['Desktop text'] }),
        );
        await middleware(
          { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { browserTab: 't_parent' }, agent: agentOther, signal: sig },
          async () => makeToolJson({ ok: true, browserTab: 't_parent' }),
        );
        await middleware(
          { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { browserTab: 't_parent' }, agent: agentOwner, signal: sig },
          async () => makeToolJson({ ok: false, error: 'NETWORK_ERROR' }, { isError: true }),
        );
        assert.equal(store.getSnapshot().state, 'resuming_verify', `[${tc.label}] non-qualifying observations must NOT clear resuming_verify`);

        // Next REAL successful read-only observation of active same-session parent tab completes resuming_verify!
        await middleware(
          { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { browserTab: 't_parent' }, agent: agentOwner, signal: sig },
          async () => makeToolJson({ ok: true, browserTab: 't_parent', url: 'https://app.example.test/dashboard' }),
        );
        const cleared = store.getSnapshot();
        assert.equal(cleared.state, 'idle', `[${tc.label}] active parent tab observation must clear resuming_verify`);
        assert.equal(cleared.lastResolved.verifiedVia, 'target_gone_fallback');
        assert.equal(cleared.lastResolved.fallbackVerifyConsumed, true);

        // Writes now succeed cleanly!
        let postWriteCalls = 0;
        const postWrite = await middleware(
          { name: 'mcp__wincu__windows_computer_use_click', arguments: { browserTab: 't_parent', elementId: 't_parent:5' }, agent: agentOwner, signal: sig },
          async () => { postWriteCalls++; return makeToolJson({ ok: true }); },
        );
        assert.equal(postWriteCalls, 1);
        assert.equal(postWrite.isError, false);
      }

      // 2d. PURE DESKTOP LOGIN-MODAL DEADLOCK (NO fallbackVerifyTarget recorded!)
      //     Test WINDOW_NOT_FOUND and !IsWindow (including decimal HWND matching hex verifyTarget)
      const desktopGoneCases = [
        {
          label: 'WINDOW_NOT_FOUND',
          expectedReason: 'WINDOW_NOT_FOUND',
          reqHandle: '0x9000',
          failNext: async () => makeToolJson({ ok: false, code: 'WINDOW_NOT_FOUND', error: 'WINDOW_NOT_FOUND: window 0x9000 closed' }, { isError: true }),
        },
        {
          label: 'not_IsWindow_decimal_handle',
          expectedReason: '!IsWindow',
          reqHandle: 0x9000, // decimal 36864 matches hex '0x9000'
          failNext: async () => ({ isError: true, content: [{ type: 'text', text: 'Error: target handle failed !IsWindow check' }] }),
        },
      ];

      for (const dc of desktopGoneCases) {
        const rec = store.requestHandoff({
          sessionId: 'sess-oauth-1',
          reason: 'desktop_password_field',
          where: {
            surface: 'desktop',
            nativeWindowHandle: '0x9000',
            windowTitle: 'Enterprise SSO Login',
          },
        });
        store.complete({ handoffId: rec.handoffId, revision: rec.revision, sessionId: 'sess-oauth-1', source: 'desktop_overlay' });
        assert.equal(store.getSnapshot().state, 'resuming_verify');

        // Before target-gone: observing parent app window 0x1000 is rejected
        await middleware(
          { name: 'mcp__wincu__windows_computer_use_accessibility_tree', arguments: { nativeWindowHandle: '0x1000' }, agent: agentOwner, signal: sig },
          async () => makeToolJson({ ok: true, nativeWindowHandle: '0x1000', windowTitle: 'Enterprise App' }),
        );
        assert.equal(store.getSnapshot().state, 'resuming_verify');

        // Wrong HWND WINDOW_NOT_FOUND MUST NOT unlock!
        await middleware(
          { name: 'mcp__wincu__windows_computer_use_accessibility_tree', arguments: { nativeWindowHandle: '0xDEAD' }, agent: agentOwner, signal: sig },
          async () => makeToolJson({ ok: false, error: 'WINDOW_NOT_FOUND: !IsWindow(0xDEAD)' }, { isError: true }),
        );
        assert.equal(store.getSnapshot().current.fallbackVerifyUnlocked, undefined);

        // Confirmed target-gone targeting 0x9000 -> unlocks fallback, keeps resuming_verify!
        await middleware(
          { name: 'mcp__wincu__windows_computer_use_accessibility_tree', arguments: { nativeWindowHandle: dc.reqHandle }, agent: agentOwner, signal: sig },
          dc.failNext,
        );
        assert.equal(store.getSnapshot().state, 'resuming_verify');
        assert.equal(store.getSnapshot().current.fallbackVerifyUnlocked, true);
        assert.equal(store.getSnapshot().current.fallbackVerifyUnlockReason, dc.expectedReason);

        // Write still strictly blocked!
        let desktopWriteBlocked = 0;
        const blockedDesktopWrite = await middleware(
          { name: 'mcp__wincu__windows_computer_use_click', arguments: { nativeWindowHandle: '0x1000', elementId: 'uia:1' }, agent: agentOwner, signal: sig },
          async () => { desktopWriteBlocked++; return makeToolJson({ ok: true }); },
        );
        assert.equal(desktopWriteBlocked, 0);
        assert.equal(blockedDesktopWrite.code, 'WCU_HANDOFF_VERIFY_REQUIRED');

        // Next real read-only observation of active parent window 0x1000 clears resuming_verify!
        await middleware(
          { name: 'mcp__wincu__windows_computer_use_accessibility_tree', arguments: { nativeWindowHandle: '0x1000' }, agent: agentOwner, signal: sig },
          async () => makeToolJson({ ok: true, nativeWindowHandle: '0x1000', windowTitle: 'Enterprise App' }),
        );
        assert.equal(store.getSnapshot().state, 'idle');
        assert.equal(store.getSnapshot().lastResolved.verifiedVia, 'target_gone_fallback');
        assert.equal(store.getSnapshot().lastResolved.fallbackVerifyConsumed, true);
      }

      // Direct helper sanity check
      assert.equal(
        detectVerifyTargetGoneFailure(
          { verifyTarget: { browserTab: 't2' } },
          'snapshot',
          { browserTab: 't2' },
          makeToolJson({ ok: false, error: 'BROWSER_TAB_NOT_FOUND' }, { isError: true }),
        ).gone,
        true,
      );
      assert.equal(
        matchHandoffVerifyTarget(
          { verifyTarget: { nativeWindowHandle: '0x9000' }, fallbackVerifyTarget: { ownerHwnd: '0x1000' } },
          'snapshot',
          { nativeWindowHandle: '0x1000' },
          makeToolJson({ ok: true, nativeWindowHandle: '0x1000' }),
        ).verifiedVia,
        'fallback',
      );
    } finally {
      store.close();
    }

    results.middlewareSsoAndDesktopModalDeadlockFix = { passed: true, browserCases: 3, desktopCases: 2 };
  }

  // =========================================================================
  // 3. M6 Lossless Desktop Homogeneous-Sibling Outline Folding
  //    (>= 4 rows -> @repeat(N) + compact pipe rows, 100% [id]s & names, >= 35-40% savings)
  // =========================================================================
  {
    // 3a. < 4 consecutive rows MUST NOT fold
    const threeRows = [
      '[uia:rt:1] Window "App" (hwnd=1)',
      '  [uia:rt:2] List "Files"',
      '    [uia:rt:f0] ListItem "a.txt" [Type: Text File | Size: 1 KB]',
      '    [uia:rt:f1] ListItem "b.txt" [Type: Text File | Size: 2 KB]',
      '    [uia:rt:f2] ListItem "c.txt" [Type: Text File | Size: 3 KB]',
    ];
    assert.deepEqual(foldDesktopHomogeneousSiblings(threeRows), threeRows, '< 4 consecutive rows must stay verbatim');

    // 3b. Direct foldDesktopHomogeneousSiblings on 60-file Explorer UIA multi-line Edit rows (>= 50% reduction!)
    const rawExplorer60Lines = [
      '[uia:rt:7200:win] Window "Archive - File Explorer" (hwnd=7200)',
      '  [uia:rt:7200:list] List "Items View"',
    ];
    for (let i = 0; i < 60; i++) {
      const idx = String(i + 1).padStart(2, '0');
      rawExplorer60Lines.push(`    [uia:rt:7200:f${idx}] DataItem "archive_2026_${idx}.pdf"`);
      rawExplorer60Lines.push(`      Edit "Date modified" value="2026-12-${String(10 + (i % 20)).padStart(2, '0')} 10:${String(i % 60).padStart(2, '0')}"`);
      rawExplorer60Lines.push(`      Edit "Type" value="${i % 2 === 0 ? 'PDF Document' : 'Word Document'}"`);
      rawExplorer60Lines.push(`      Edit "Size" value="${(i + 1) * 32} KB"`);
    }
    const directFoldStats = foldDesktopHomogeneousSiblings(rawExplorer60Lines, { withStats: true });
    assert.equal(directFoldStats.folded, true);
    assert.equal(directFoldStats.foldedBlocks, 1);
    assert.equal(directFoldStats.foldedRowCount, 60);
    assert.ok(directFoldStats.text.includes('@repeat(60) DataItem | Edit "Date modified" | Edit "Type" | Edit "Size"'));
    assert.ok(
      directFoldStats.reductionRatio >= 0.45,
      `Expected >= 45% byte reduction on 60-file multi-line Explorer rows, got ${(directFoldStats.reductionRatio * 100).toFixed(1)}%`,
    );
    for (let i = 0; i < 60; i++) {
      const idx = String(i + 1).padStart(2, '0');
      assert.ok(directFoldStats.text.includes(`[uia:rt:7200:f${idx}]`), `Missing clickable ID f${idx}`);
      assert.ok(directFoldStats.text.includes(`archive_2026_${idx}.pdf`), `Missing filename archive_2026_${idx}.pdf`);
    }
    // Idempotency
    const directFoldLines = foldDesktopHomogeneousSiblings(rawExplorer60Lines);
    assert.deepEqual(foldDesktopHomogeneousSiblings(directFoldLines), directFoldLines, 'Folding must be strictly idempotent');
    // String input returns string
    const foldedStr = foldDesktopHomogeneousSiblings(rawExplorer60Lines.join('\n'));
    assert.equal(typeof foldedStr, 'string');
    assert.equal(foldedStr, directFoldLines.join('\n'));

    // 3c. Integrated formatDesktopOutline & budgetDesktopOutline on 60-file Explorer folders
    //     + opt-out via `foldHomogeneousSiblings: false`
    const explorerZhUniform = buildExplorer60InlineTree({ hwnd: 7101, mixed: false, lang: 'zh' });
    const outOptOut = formatDesktopOutline(explorerZhUniform, {
      compact: true,
      maxLines: 400,
      maxChars: 60000,
      foldHomogeneousSiblings: false,
    });
    const outFolded = formatDesktopOutline(explorerZhUniform, {
      compact: true,
      maxLines: 400,
      maxChars: 60000,
    });
    assert.equal(outOptOut.text.includes('@repeat('), false, 'foldHomogeneousSiblings:false must opt out cleanly');
    assert.ok(outFolded.text.includes('@repeat(60) ListItem'), 'compact formatDesktopOutline must fold 60 Explorer rows by default');
    const zhUniformRed = (outOptOut.bytes - outFolded.bytes) / outOptOut.bytes;
    assert.ok(
      zhUniformRed >= 0.40,
      `Expected >= 40% byte reduction on 60-file Explorer folder (ZH uniform), got ${(zhUniformRed * 100).toFixed(1)}% (${outOptOut.bytes}B -> ${outFolded.bytes}B)`,
    );
    for (let i = 0; i < 60; i++) {
      const idTok = `[uia:rt:7101:f${String(i).padStart(2, '0')}]`;
      const nameTok = `Q4_report_${String(i + 1).padStart(2, '0')}.pdf`;
      assert.ok(outFolded.text.includes(idTok), `Retained 100% clickable ID ${idTok}`);
      assert.ok(outFolded.text.includes(nameTok), `Retained 100% filename ${nameTok}`);
    }

    // Mixed-type 60-file Explorer folder (>= 35% reduction!)
    const explorerZhMixed = buildExplorer60InlineTree({ hwnd: 7103, mixed: true, lang: 'zh' });
    const outMixedOff = formatDesktopOutline(explorerZhMixed, { compact: true, maxLines: 400, maxChars: 60000, foldHomogeneousSiblings: false });
    const outMixedOn = formatDesktopOutline(explorerZhMixed, { compact: true, maxLines: 400, maxChars: 60000 });
    const zhMixedRed = (outMixedOff.bytes - outMixedOn.bytes) / outMixedOff.bytes;
    assert.ok(
      zhMixedRed >= 0.35,
      `Expected >= 35% byte reduction on 60-file mixed Explorer folder, got ${(zhMixedRed * 100).toFixed(1)}% (${outMixedOff.bytes}B -> ${outMixedOn.bytes}B)`,
    );
    for (let i = 0; i < 60; i++) {
      assert.ok(outMixedOn.text.includes(`[uia:rt:7103:f${String(i).padStart(2, '0')}]`));
    }

    // 60-row multi-line DataItem table with clickable child Button "Open" (retains 100% of row IDs AND child Button IDs!)
    const multiLine60 = buildExplorer60MultiLineTree({ hwnd: 7102, mixed: true });
    const outTableOff = formatDesktopOutline(multiLine60, { maxLines: 500, maxChars: 80000, foldHomogeneousSiblings: false });
    const outTableOn = formatDesktopOutline(multiLine60, { maxLines: 500, maxChars: 80000, foldHomogeneousSiblings: true });
    assert.ok(outTableOn.text.includes('@repeat(60) DataItem | Text | Text | Text | Button "Open"'));
    const tableRed = (outTableOff.bytes - outTableOn.bytes) / outTableOff.bytes;
    assert.ok(
      tableRed >= 0.35,
      `Expected >= 35% byte reduction on 60-row DataItem table, got ${(tableRed * 100).toFixed(1)}% (${outTableOff.bytes}B -> ${outTableOn.bytes}B)`,
    );
    for (let i = 0; i < 60; i++) {
      assert.ok(outTableOn.text.includes(`[uia:rt:7102:row-${String(i).padStart(2, '0')}]`), `Row ID ${i} preserved`);
      assert.ok(outTableOn.text.includes(`[uia:rt:7102:r${i}-open]`), `Child clickable Button ID ${i} preserved`);
      assert.ok(outTableOn.text.includes(`invoice_${String(i + 1).padStart(3, '0')}.pdf`), `Row name ${i} preserved`);
    }

    // budgetDesktopOutline integration & opt-out passthrough
    const budgetedOn = await budgetDesktopOutline({ ok: true, action: 'accessibility_tree', tree: explorerZhUniform }, 0, {
      compact: true,
      maxLines: 400,
      maxChars: 60000,
    });
    assert.ok(budgetedOn.outline.includes('@repeat(60) ListItem'));
    const budgetedOff = await budgetDesktopOutline({ ok: true, action: 'accessibility_tree', tree: explorerZhUniform }, 0, {
      compact: true,
      maxLines: 400,
      maxChars: 60000,
      foldHomogeneousSiblings: false,
    });
    assert.equal(budgetedOff.outline.includes('@repeat('), false);

    // 3d. Safety guards: focused, selected, password, and warning banner rows MUST NOT fold into normal rows!
    const guardedLines = [
      '[uia:rt:9:win] Window "Explorer" (hwnd=9)',
      '  [uia:rt:9:list] List "Items View"',
      ...Array.from({ length: 4 }, (_, i) => `    [uia:rt:9:a${i}] ListItem "before_${i}.pdf" [Type: PDF | Size: ${i + 1} KB]`),
      '    [uia:rt:9:foc] ListItem "active.pdf" (focused) [Type: PDF | Size: 9 KB]',
      '    [uia:rt:9:sel] ListItem "picked.pdf" (selected) [Type: PDF | Size: 8 KB]',
      '    [uia:rt:9:pwd] ListItem "vault.key" (password) [Type: PDF | Size: 1 KB]',
      '    [uia:rt:9:ban] ListItem "Protected View Enable Editing" [Type: PDF | Size: 2 KB]',
      ...Array.from({ length: 4 }, (_, i) => `    [uia:rt:9:b${i}] ListItem "after_${i}.pdf" [Type: PDF | Size: ${i + 10} KB]`),
    ];
    const guardedFolded = foldDesktopHomogeneousSiblings(guardedLines);
    const guardedText = guardedFolded.join('\n');
    assert.equal((guardedText.match(/@repeat\(4\)/g) ?? []).length, 2, 'Two clean runs of 4 fold while safety rows split runs');
    assert.ok(guardedText.includes('    [uia:rt:9:foc] ListItem "active.pdf" (focused) [Type: PDF | Size: 9 KB]'));
    assert.ok(guardedText.includes('    [uia:rt:9:sel] ListItem "picked.pdf" (selected) [Type: PDF | Size: 8 KB]'));
    assert.ok(guardedText.includes('    [uia:rt:9:pwd] ListItem "vault.key" (password) [Type: PDF | Size: 1 KB]'));
    assert.ok(guardedText.includes('    [uia:rt:9:ban] ListItem "Protected View Enable Editing" [Type: PDF | Size: 2 KB]'));

    // 3e. P1 regression: 64-bitmask distribution matrix for unnamed read-only Edit inline columns
    // Verifies 0 inline columns (`[]`) vs 1 unnamed inline column (`[{ label: '' }]`) NEVER collide,
    // with 0 throws and 100% ID, name, and `SIZE_i` value preservation across all 64 bitmasks (0..63).
    let bitmask64Passed = 0;
    let bitmask64FoldedCount = 0;
    for (let mask = 0; mask < 64; mask++) {
      const bitmaskTree = {
        controlType: 'List',
        children: Array.from({ length: 6 }, (_, i) => ({
          id: `uia:rt:8800:item-${i}`,
          controlType: 'ListItem',
          name: `row_${i}.dat`,
          children: [
            {
              controlType: 'Edit',
              name: '',
              value: (mask & (1 << i)) ? `SIZE_${i}` : '',
              isReadOnly: true,
            },
          ],
        })),
      };
      const foldedOut = formatDesktopOutline(bitmaskTree, { compact: true, maxLines: 300 });
      const baseOut = formatDesktopOutline(bitmaskTree, {
        compact: true,
        maxLines: 300,
        foldHomogeneousSiblings: false,
      });
      if (foldedOut.text.includes('@repeat(')) bitmask64FoldedCount++;
      for (let i = 0; i < 6; i++) {
        const idToken = `[uia:rt:8800:item-${i}]`;
        const nameToken = `row_${i}.dat`;
        assert.ok(baseOut.text.includes(idToken), `mask=${mask}: baseline must contain ${idToken}`);
        assert.ok(foldedOut.text.includes(idToken), `mask=${mask}: folded must preserve ${idToken}`);
        assert.ok(foldedOut.text.includes(nameToken), `mask=${mask}: folded must preserve ${nameToken}`);
        const sizeToken = `SIZE_${i}`;
        const expectPresent = Boolean(mask & (1 << i));
        assert.equal(
          baseOut.text.includes(sizeToken),
          expectPresent,
          `mask=${mask}: baseline presence mismatch for ${sizeToken}`,
        );
        assert.equal(
          foldedOut.text.includes(sizeToken),
          expectPresent,
          `mask=${mask}: folded presence mismatch for ${sizeToken}`,
        );
      }
      if (mask === 0 || mask === 63) {
        assert.ok(
          foldedOut.text.includes('@repeat(6)'),
          `mask=${mask}: homogeneous 6-row run must fold with @repeat(6), got:\n${foldedOut.text}`,
        );
      }
      bitmask64Passed++;
    }
    assert.equal(bitmask64Passed, 64, 'All 64/64 bitmasks must pass with 0 throws and 100% lossless preservation');

    results.m6DesktopHomogeneousSiblingFolding = {
      passed: true,
      directMultiLineExplorer60ReductionPct: Number((directFoldStats.reductionRatio * 100).toFixed(1)),
      inlineExplorer60UniformReductionPct: Number((zhUniformRed * 100).toFixed(1)),
      inlineExplorer60MixedReductionPct: Number((zhMixedRed * 100).toFixed(1)),
      multiLineTable60ReductionPct: Number((tableRed * 100).toFixed(1)),
      bitmask64Passed,
      bitmask64FoldedCount,
    };
  }

  // =========================================================================
  // 4. Cold-Start (`camelLoadedAtImport: false`, <= 45 ms) & RoleKV stride=6
  // =========================================================================
  {
    const pluginUrl = pathToFileURL(path.join(MCP_DIR, 'dsh-plugin.mjs')).href;
    const probeCode = `
      import module from 'node:module';
      let camelLoaded = false;
      let usageHistoryLoaded = false;
      if (process.env.WCU_PROBE_IMPORT_GRAPH === '1' && typeof module.registerHooks === 'function') {
        module.registerHooks({
          resolve(specifier, context, nextResolve) {
            if (specifier.includes('camel-taint.mjs')) camelLoaded = true;
            if (specifier.includes('usage-history.mjs')) usageHistoryLoaded = true;
            return nextResolve(specifier, context);
          },
        });
      }
      const t0 = performance.now();
      const mod = await import(${JSON.stringify(pluginUrl)});
      const coldMs = Number((performance.now() - t0).toFixed(2));
      console.log(JSON.stringify({ camelLoaded, usageHistoryLoaded, coldMs, hasDetect: typeof mod.detectVerifyTargetGoneFailure === 'function' }));
    `;
    const env = {
      ...process.env,
      NODE_ENV: 'test',
      WCU_BROWSER_HEADLESS: '1',
      WCU_TEST_NO_TAKEOVER: '1',
      WCU_INDICATOR: '0',
      WCU_BIDI_OFFLINE: '1',
    };
    const samples = [];
    // Check the import graph separately. Resolver instrumentation is not part of
    // production startup. Every timing sample still starts a fresh Node process.
    for (let i = 0; i <= 7; i++) {
      const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', probeCode], {
        encoding: 'utf8', env: { ...env, WCU_PROBE_IMPORT_GRAPH: i === 0 ? '1' : '0' },
      }).trim());
      assert.equal(out.camelLoaded, false, 'camel-taint.mjs must NOT load during dsh-plugin.mjs cold import');
      assert.equal(out.usageHistoryLoaded, false, 'usage-history.mjs must NOT load during dsh-plugin.mjs cold import');
      assert.equal(out.hasDetect, true);
      if (i > 0) samples.push(out.coldMs);
    }
    samples.sort((a, b) => a - b);
    const medianColdMs = samples[Math.floor(samples.length / 2)];
    const coldBudgetMs = process.env.GITHUB_ACTIONS === 'true' ? 65 : 45;
    assert.ok(medianColdMs <= coldBudgetMs, `dsh-plugin.mjs cold-import must remain fast (<=${coldBudgetMs} ms), got median ${medianColdMs} ms (samples=${samples.join(',')})`);

    // RoleKV stride=6 stability check (30 steps -> <= ceil(30/6) = 5 prefix mutations)
    const epochStore = createCompactionEpochStore({ maxSessions: 8 });
    const history = [{ role: 'user', content: [{ type: 'text', text: 'Verify RoleKV stride=6' }] }];
    let prevSnap = null;
    let mutations = 0;
    for (let step = 1; step <= 30; step++) {
      if (step === 2) {
        history.push(
          {
            role: 'assistant',
            tool_calls: [{ id: 'ev_2', type: 'function', function: { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: JSON.stringify({ viewMode: 'content' }) } }],
          },
          {
            role: 'tool',
            tool_call_id: 'ev_2',
            name: 'mcp__wincu__windows_computer_use_snapshot',
            content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'snapshot', viewMode: 'content', contentMarkdown: '# KPI\nARR: $4,321,000', v7: { outcome: 'confirmed' } }) }],
          },
        );
      } else {
        history.push(makeNavSnapshot(step));
      }
      const res = compactHistoricalObservationsWithAnchor(history, {
        keepRecent: 3,
        keepEvidence: 6,
        stride: 6,
        sessionId: 'sess-w08-rolekv',
        compactionEpochStore: epochStore,
      });
      if (prevSnap && JSON.stringify(res.messages.slice(0, prevSnap.length)) !== JSON.stringify(prevSnap)) {
        mutations++;
      }
      prevSnap = res.messages;
    }
    assert.ok(mutations <= Math.ceil(30 / 6), `Expected <= 5 prefix mutations over 30 steps, got ${mutations}`);
    assert.ok(JSON.stringify(prevSnap).includes('$4,321,000'), 'Step-2 content fact must survive to step 30');

    results.coldStartAndRoleKv = {
      passed: true,
      camelLoadedAtImport: false,
      coldImportSamplesMs: samples,
      medianColdMs,
      prefixMutationsIn30Steps: mutations,
    };
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-iter6-w08-sso-handoff-tar', results }));
} finally {
  rmSync(root, { recursive: true, force: true });
}
