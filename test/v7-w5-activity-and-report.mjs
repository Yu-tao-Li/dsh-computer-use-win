// W5-07 comprehensive regression & acceptance suite:
// 1. mcp/activity.mjs: parseToolResultMetadata (downloads/verifiedArtifacts, desktop window/process/screenshot,
//    v7 security sanitization count, osDialog pending state, lane classification, multi-monitor negative box)
//    + zero-Chinese invariant on activity.mjs
// 2. mcp/activity.mjs: buildWorkingAnchor v2 (100% pure-browser backward compatibility + hybrid cross-lane
//    win/file/osDialog anchors, layered budget trimming, zero plaintext/query/full-path leakage)
// 3. mcp/turn-report.mjs: HTTP handler loadTurnData({ sessionId, turn, turnId }) + step enrichment merge
//    fixing SeriesRow lightweight-calls screenshot & duration loss (08-UX #3)
// 4. mcp/turn-report.mjs: zero-<script> CSP, privacyCurtain zero-screenshot enforcement, negative multi-monitor
//    targetBox clamping to [0%, 100%], zh/en localized v7 status badges, pure-CSS lane switcher,
//    cross-lane artifact handoff strip, and jump-to-first-anomaly anchor.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  buildWorkingAnchor,
  installActivity,
  parseLeadingJsonObject,
  parseToolResultMetadata,
} from '../mcp/activity.mjs';
import { verifyExpectEffect } from '../mcp/server.mjs';
import {
  REPORT_CSP,
  TURN_REPORT_ROUTE,
  buildOfflineTurnReport,
  createTurnReportHttpHandler,
  generateOfflineTurnReportHtml,
  mergeTurnSteps,
} from '../mcp/turn-report.mjs';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-v7-w5-activity-report-'));
const results = {};

try {
  // =========================================================================
  // 1. activity.mjs source zero-Chinese check + parseToolResultMetadata fixes
  // =========================================================================
  {
    const activitySrc = await readFile(new URL('../mcp/activity.mjs', import.meta.url), 'utf8');
    const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'])\/\/.*$/gm, '$1');
    assert.equal(/[\u4e00-\u9fff]/.test(stripComments(activitySrc)), false, 'activity.mjs code must contain zero Chinese characters');

    // 1a. Browser downloads[] array parsing (file==='verified' || uiProjection==='file_verified') + security + dedup
    const dlMeta = parseToolResultMetadata(
      {
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            channel: 'browser',
            tab: { url: 'https://erp.example.test/export?token=SECRET_TOK', title: 'Monthly Export' },
            screenshot: { path: 'C:\\Temp\\browser-shot.png', mimeType: 'image/png' },
            v7: {
              v: 1,
              backend: 'extension_020',
              dispatch: 'sent',
              outcome: 'confirmed',
              security: { sanitizedInvisibleCount: 7 },
            },
            downloads: [
              {
                recordId: 'dl_1',
                artifactId: 'art_q4rpt',
                state: 'completed',
                transfer: 'completed',
                file: 'verified',
                uiProjection: 'file_verified',
                verifiedPath: 'C:\\Users\\Alice\\Downloads\\Q4_Report.xlsx',
                executableRisk: false,
              },
              {
                recordId: 'dl_pending',
                state: 'inProgress',
                transfer: 'started',
                file: 'unverified',
                uiProjection: 'transfer_in_progress',
                suggestedFilename: 'unfinished.pdf',
              },
              {
                recordId: 'dl_2',
                state: 'completed',
                transfer: 'completed',
                uiProjection: 'file_verified',
                verifiedPath: '/Users/alice/Downloads/setup_helper.exe?sig=LEAK',
                executableRisk: true,
              },
            ],
          }),
        }],
      },
      { browserTab: 't1', elementId: 't1:10' },
      'click',
    );

    assert.equal(dlMeta.lane, 'browser');
    assert.equal(dlMeta.origin, 'https://erp.example.test');
    assert.equal(dlMeta.pageTitle, 'Monthly Export');
    assert.equal(dlMeta.screenshotPath, 'C:\\Temp\\browser-shot.png');
    assert.equal(dlMeta.sanitizedInvisibleCount, 7);
    assert.equal(dlMeta.downloadVerified, true);
    assert.equal(dlMeta.verifiedDownloads, 2);
    assert.deepEqual(dlMeta.verifiedArtifacts, [
      { id: 'art_q4rpt', basename: 'Q4_Report.xlsx', executableRisk: false },
      { id: 'dl_2', basename: 'setup_helper.exe', executableRisk: true },
    ]);
    assert.equal(JSON.stringify(dlMeta.verifiedArtifacts).includes('Alice'), false);
    assert.equal(JSON.stringify(dlMeta.verifiedArtifacts).includes('Downloads'), false);
    assert.equal(JSON.stringify(dlMeta.verifiedArtifacts).includes('LEAK'), false);

    // 1b. Backward compatibility with data.verifiedArtifacts + legacy verifiedDownloads
    const compatMeta = parseToolResultMetadata({
      isError: false,
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok: true,
          verifiedDownloads: 3,
          verifiedArtifacts: [
            { artifactId: 'art_csv1', fileName: 'budget.csv', executableRisk: false },
          ],
        }),
      }],
    });
    assert.equal(compatMeta.downloadVerified, true);
    assert.equal(compatMeta.verifiedDownloads, 3);
    assert.deepEqual(compatMeta.verifiedArtifacts, [
      { id: 'art_csv1', basename: 'budget.csv', executableRisk: false },
    ]);

    // 1c. Desktop window.name, window.processName, deliveredTo.title/processName, nested screenshot.path, negative multi-monitor boundingBox
    const desktopMeta1 = parseToolResultMetadata(
      {
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            window: {
              name: 'Q4_Report.xlsx - Excel',
              processName: 'C:\\Program Files\\Microsoft Office\\EXCEL.EXE',
              nativeWindowHandle: '0x1A2B',
            },
            screenshot: {
              path: 'C:\\Temp\\desktop-shot.png',
              bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
            },
            element: {
              name: 'Save Button',
              boundingBox: { x: -1728, y: 108, width: 192, height: 108 },
            },
          }),
        }],
      },
      { nativeWindowHandle: '0x1A2B' },
      'snapshot',
    );
    assert.equal(desktopMeta1.lane, 'desktop');
    assert.equal(desktopMeta1.pageTitle, 'Q4_Report.xlsx - Excel');
    assert.equal(desktopMeta1.windowTitle, 'Q4_Report.xlsx - Excel');
    assert.equal(desktopMeta1.processName, 'EXCEL.EXE');
    assert.equal(desktopMeta1.screenshotPath, 'C:\\Temp\\desktop-shot.png');
    assert.equal(desktopMeta1.targetBox.normalized, true);
    assert.ok(Math.abs(desktopMeta1.targetBox.x - 0.1) < 1e-6);
    assert.ok(Math.abs(desktopMeta1.targetBox.y - 0.1) < 1e-6);
    assert.ok(Math.abs(desktopMeta1.targetBox.width - 0.1) < 1e-6);
    assert.ok(Math.abs(desktopMeta1.targetBox.height - 0.1) < 1e-6);

    const desktopMeta2 = parseToolResultMetadata(
      {
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            deliveredTo: {
              title: 'Document1 - Word',
              processName: 'WINWORD.EXE',
              nativeWindowHandle: '0x2C3D',
            },
          }),
        }],
      },
      { text: 'hello' },
      'type_text',
    );
    assert.equal(desktopMeta2.lane, 'desktop');
    assert.equal(desktopMeta2.pageTitle, 'Document1 - Word');
    assert.equal(desktopMeta2.windowTitle, 'Document1 - Word');
    assert.equal(desktopMeta2.processName, 'WINWORD.EXE');

    // 1d. osDialog pending state & bridge lane classification
    const bridgeMeta = parseToolResultMetadata(
      {
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            channel: 'browser',
            tab: { url: 'https://portal.example.test/upload', title: 'Upload Page' },
            osDialog: {
              kind: 'file_open',
              title: 'Open File',
              nativeWindowHandle: '0x3F40',
              className: '#32770',
              processName: 'msedge.exe',
            },
          }),
        }],
      },
      { browserTab: 't1', elementId: 't1:99' },
      'click',
    );
    assert.equal(bridgeMeta.lane, 'bridge');
    assert.equal(bridgeMeta.osDialog?.kind, 'file_open');
    assert.equal(bridgeMeta.osDialog?.pending, true);
    assert.equal(bridgeMeta.osDialog?.title, 'Open File');
    assert.equal(bridgeMeta.osDialog?.handle, '0x3F40');

    // osDialog: { kind: 'none' } must be treated as no pending dialog (not bridge)
    const noDialogMeta = parseToolResultMetadata(
      { isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, tab: { url: 'https://a.test', title: 'A' }, osDialog: { kind: 'none', isModal: false } }) }] },
      { browserTab: 't1' },
      'snapshot',
    );
    assert.equal(noDialogMeta.osDialog, undefined);
    assert.equal(noDialogMeta.osDialogClosed, true);
    assert.equal(noDialogMeta.lane, 'browser');

    // $artifact reference in desktop args marks lane as bridge
    const artifactBridgeMeta = parseToolResultMetadata(
      { isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, deliveredTo: { title: 'Open', processName: 'msedge.exe' } }) }] },
      { elementId: 'uia:rt:1148', value: '$artifact:art_q4rpt' },
      'set_value',
    );
    assert.equal(artifactBridgeMeta.lane, 'bridge');

    results.parseToolResultMetadata = true;
  }

  // =========================================================================
  // 2. Working Anchor v2: Pure-browser compatibility + Hybrid cross-lane + Live installActivity
  // =========================================================================
  {
    // Pure browser compatibility (< 5 steps empty, >= 5 steps exact legacy shape)
    assert.equal(buildWorkingAnchor({ steps: [{ tool: 'snapshot', ok: true }, { tool: 'click', ok: true }] }), '');
    const pureBrowserTl = {
      steps: [
        { tool: 'snapshot', ok: true, origin: 'https://docs.example.test', pageTitle: 'Docs' },
        { tool: 'click', ok: true, origin: 'https://docs.example.test', pageTitle: 'Docs' },
        { tool: 'set_value', ok: true, args: { elementId: 't1:4', value: 'PLAIN_VAL' }, origin: 'https://docs.example.test', pageTitle: 'Docs' },
        { tool: 'click', ok: true, origin: 'https://docs.example.test', downloadVerified: true, pageTitle: 'Docs' },
        { tool: 'keypress', ok: true, origin: 'https://docs.example.test', pageTitle: 'Docs' },
      ],
    };
    const pureAnchor = buildWorkingAnchor(pureBrowserTl);
    assert.equal(
      pureAnchor,
      '[Working Anchor] steps=5 writes=4 downloads=1 origin=https://docs.example.test title="Docs"',
      'Pure browser anchor must preserve exact legacy format',
    );
    assert.equal(pureAnchor.includes('PLAIN_VAL'), false);

    // Live installActivity capturing real browser download -> desktop window -> osDialog flow
    const handlers = {};
    const disposers = [];
    const activity = installActivity(
      {
        on: (name, fn) => { handlers[name] = fn; },
        effect: (fn) => disposers.push(fn()),
        logger: { error: (e) => { throw e; }, warn: () => {} },
      },
      path.join(root, 'live-activity.json'),
      { getSettings: () => ({ progressOverlayEnabled: false }) },
    );
    try {
      const agent = { session: { id: 'sess-hybrid' }, phase: { kind: 'running', turn: 1 } };
      const runStep = (name, args, payload) =>
        handlers['tools/execute'](
          { name: `mcp__wincu__windows_computer_use_${name}`, arguments: args, agent, signal: new AbortController().signal },
          async () => ({ isError: false, content: [{ type: 'text', text: JSON.stringify(payload) }] }),
        );

      await runStep('snapshot', { browserTab: 't1' }, {
        ok: true,
        tab: { url: 'https://erp.example.test/reports?session=TOP_SECRET_Q', title: 'ERP Reports' },
      });
      await runStep('click', { browserTab: 't1', elementId: 't1:22', text: 'SHOULD_NEVER_LEAK' }, {
        ok: true,
        tab: { url: 'https://erp.example.test/reports', title: 'ERP Reports' },
        downloads: [{
          artifactId: 'art_9f2a1c',
          file: 'verified',
          uiProjection: 'file_verified',
          verifiedPath: 'C:\\Users\\Alice\\Downloads\\Q4_Revenue.xlsx',
          executableRisk: false,
        }],
      });
      await runStep('activate_window', { windowTitle: 'Excel' }, {
        ok: true,
        window: { name: 'Q4_Revenue.xlsx - Excel', processName: 'EXCEL.EXE', nativeWindowHandle: '0x1A2B' },
      });
      await runStep('type_text', { text: 'SECRET_USER_INPUT_999' }, {
        ok: true,
        deliveredTo: { title: 'Q4_Revenue.xlsx - Excel', processName: 'EXCEL.EXE' },
      });
      await runStep('click', { browserTab: 't1', elementId: 't1:55' }, {
        ok: true,
        tab: { url: 'https://erp.example.test/upload', title: 'Upload Final' },
        osDialog: { kind: 'file_open', title: 'Open Report', nativeWindowHandle: '0x4E5F' },
      });

      const tlPending = activity.getTurnTimeline('sess-hybrid', 1);
      const hybridAnchor = buildWorkingAnchor(tlPending);
      assert.ok(hybridAnchor.length <= 350, `Hybrid anchor must fit default 350 budget (got ${hybridAnchor.length})`);
      assert.match(hybridAnchor, /steps=5/);
      assert.match(hybridAnchor, /downloads=1/);
      assert.match(hybridAnchor, /origin=https:\/\/erp\.example\.test/);
      assert.match(hybridAnchor, /win="Q4_Revenue\.xlsx - Excel"/);
      assert.match(hybridAnchor, /file=art_9f2a1c:"Q4_Revenue\.xlsx"/);
      assert.match(hybridAnchor, /osDialog=file_open:"Open Report"/);

      // Zero leakage of plaintext inputs, URL query, or full local paths
      for (const secret of ['TOP_SECRET_Q', 'SHOULD_NEVER_LEAK', 'SECRET_USER_INPUT_999', 'C:\\Users\\Alice', 'Downloads']) {
        assert.equal(hybridAnchor.includes(secret), false, `Working Anchor must not leak: ${secret}`);
      }

      // Layered trimming under tight budget keeps high-value cross-lane anchors within maxChars
      const tight170 = buildWorkingAnchor(tlPending, { maxChars: 170 });
      assert.ok(tight170.length <= 170, `Expected <= 170 chars, got ${tight170.length}`);
      assert.match(tight170, /file=art_9f2a1c/);
      assert.match(tight170, /osDialog=file_open/);

      const ultraTight = buildWorkingAnchor(tlPending, { maxChars: 85 });
      assert.ok(ultraTight.length <= 85, `Expected <= 85 chars, got ${ultraTight.length}`);

      // Step 6 closes the OS dialog -> anchor clears osDialog=...
      await runStep('set_value', { elementId: 'uia:rt:1148', value: '$artifact:art_9f2a1c' }, {
        ok: true,
        deliveredTo: { title: 'Open Report', processName: 'msedge.exe' },
        osDialogClosed: true,
      });
      const tlClosed = activity.getTurnTimeline('sess-hybrid', 1);
      const anchorAfterClose = buildWorkingAnchor(tlClosed);
      assert.equal(anchorAfterClose.includes('osDialog='), false, 'Closed OS dialog must be removed from Working Anchor');
      assert.match(anchorAfterClose, /file=art_9f2a1c:"Q4_Revenue\.xlsx"/);
    } finally {
      for (const d of disposers) d?.();
    }

    results.workingAnchorV2 = true;
  }

  // =========================================================================
  // 3. Turn Report HTTP Handler: SeriesRow lightweight calls + server timeline enrichment merge (08-UX #3)
  // =========================================================================
  {
    const shotDir = path.join(root, 'shots');
    const outDir = path.join(root, 'reports');
    await mkdir(shotDir, { recursive: true });
    const shot1 = path.join(shotDir, 'browser-step1.png');
    const shot2 = path.join(shotDir, 'desktop-step2.png');
    const shotPrivacy = path.join(shotDir, 'privacy-step3.png');
    await writeFile(shot1, TINY_PNG);
    await writeFile(shot2, TINY_PNG);
    await writeFile(shotPrivacy, TINY_PNG);

    // Record real timeline via installActivity and expose via dsh-plugin-style ({ sessionId, turn }) callback!
    const actHandlers = {};
    const actDisposers = [];
    const activity = installActivity(
      {
        on: (name, fn) => { actHandlers[name] = fn; },
        effect: (fn) => actDisposers.push(fn()),
        logger: { error: (e) => { throw e; }, warn: () => {} },
      },
      path.join(root, 'report-activity.json'),
      { getSettings: () => ({ progressOverlayEnabled: false }) },
    );

    let capturedLoaderArgs = null;
    try {
      const agent = { session: { id: 'sess-series-1' }, phase: { kind: 'running', turn: 7 } };
      await actHandlers['tools/execute'](
        { name: 'mcp__wincu__windows_computer_use_click', arguments: { browserTab: 't1', elementId: 't1:15' }, agent, signal: new AbortController().signal },
        async () => {
          await new Promise((r) => setTimeout(r, 15));
          return {
            isError: false,
            content: [{
              type: 'text',
              text: JSON.stringify({
                ok: true,
                channel: 'browser',
                tab: { url: 'https://erp.example.test/invoices', title: 'Invoices' },
                screenshot: { path: shot1 },
                viewport: { width: 1000, height: 500 },
                element: { name: 'Export XLSX', rect: { x: 250, y: 100, width: 100, height: 50 } },
                v7: { v: 1, backend: 'extension_020', dispatch: 'sent', outcome: 'confirmed', security: { sanitizedInvisibleCount: 4 } },
                downloads: [{
                  artifactId: 'art_inv77',
                  file: 'verified',
                  uiProjection: 'file_verified',
                  verifiedPath: 'C:\\Users\\Alice\\Downloads\\invoice_77.xlsx',
                  executableRisk: false,
                }],
              }),
            }],
          };
        },
      );
      await actHandlers['tools/execute'](
        { name: 'mcp__wincu__windows_computer_use_snapshot', arguments: { windowTitle: 'Excel' }, agent, signal: new AbortController().signal },
        async () => {
          await new Promise((r) => setTimeout(r, 15));
          return {
            isError: false,
            content: [{
              type: 'text',
              text: JSON.stringify({
                ok: true,
                window: { name: 'invoice_77.xlsx - Excel', processName: 'EXCEL.EXE', nativeWindowHandle: '0x9988' },
                screenshot: { path: shot2, bounds: { x: -1920, y: 0, width: 1920, height: 1080 } },
                element: { name: 'Cell A1', boundingBox: { x: -1920 + 192, y: 216, width: 384, height: 108 } },
                v7: { v: 1, backend: 'uia', dispatch: 'not_sent', outcome: 'unconfirmed' },
              }),
            }],
          };
        },
      );
      await actHandlers['tools/execute'](
        { name: 'mcp__wincu__windows_computer_use_type_text', arguments: { text: 'SUPER_SECRET_PASSWORD' }, agent, signal: new AbortController().signal },
        async () => ({
          isError: true,
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: false,
              privacyCurtain: true,
              screenshot: { path: shotPrivacy },
              v7: { v: 1, backend: 'uia', dispatch: 'not_sent', outcome: 'rejected' },
            }),
          }],
        }),
      );

      // Exact signature used by mcp/dsh-plugin.mjs:1608 -> ({ sessionId, turn })
      const handler = createTurnReportHttpHandler({
        allowedImageDirs: [shotDir],
        outDir,
        loadTurnData: (query) => {
          capturedLoaderArgs = query;
          return activity.getTurnTimeline(query.sessionId, query.turn);
        },
      });
      const srv = http.createServer((req, res) => handler(req, res));
      await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${srv.address().port}${TURN_REPORT_ROUTE}`;
      try {
        // Simulate SeriesRow sending ONLY lightweight calls without screenshotPath/durationMs/targetBox/v7/privacyCurtain!
        const lightweightCalls = [
          { id: 'c1', name: 'mcp__wincu__windows_computer_use_click', args: { browserTab: 't1', elementId: 't1:15' }, seq: 1, status: 'completed' },
          { id: 'c2', name: 'mcp__wincu__windows_computer_use_snapshot', args: { windowTitle: 'Excel' }, seq: 2, status: 'completed' },
          { id: 'c3', name: 'mcp__wincu__windows_computer_use_type_text', args: { text: 'SUPER_SECRET_PASSWORD' }, seq: 3, status: 'failed' },
        ];
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
          body: JSON.stringify({
            sessionId: 'sess-series-1',
            turnId: '7',
            title: 'Hybrid Invoice Turn',
            format: 'html',
            calls: lightweightCalls,
          }),
        });
        assert.equal(resp.status, 200);
        const json = await resp.json();

        // Verify loadTurnData received BOTH turn and turnId!
        assert.equal(capturedLoaderArgs.sessionId, 'sess-series-1');
        assert.equal(capturedLoaderArgs.turn, '7');
        assert.equal(capturedLoaderArgs.turnId, '7');

        // Verify server enrichment restored screenshots, durationMs, targetBox, v7, artifacts, AND privacyCurtain!
        assert.equal(json.ok, true);
        assert.equal(json.stepCount, 3);
        assert.equal(json.embeddedScreenshots, 2, 'Step 1 & 2 screenshots must be embedded; step 3 privacyCurtain must NOT be embedded');
        assert.ok(json.totalDurationMs >= 20, `Expected real server durationMs >= 20, got ${json.totalDurationMs}`);
        assert.equal(json.firstAnomalyStep, 2, 'Step 2 is unconfirmed -> first anomaly is #2');
        assert.equal(json.verifiedArtifacts.length, 1);
        assert.equal(json.verifiedArtifacts[0].basename, 'invoice_77.xlsx');
        assert.equal(json.verifiedArtifacts[0].id, 'art_inv77');

        const html = json.html;
        assert.ok(html.includes(REPORT_CSP));
        assert.doesNotMatch(html, /<script\b/i);
        assert.equal(html.includes('SUPER_SECRET_PASSWORD'), false);
        assert.equal(html.includes('C:\\Users\\Alice'), false);
        assert.ok(html.includes('data-wcu-artifact-strip="true"'), 'Artifact handoff strip must render');
        assert.ok(html.includes('invoice_77.xlsx'));
        assert.ok(html.includes('data-wcu-first-anomaly="step-2"'));
        assert.ok(html.includes('href="#step-2"'));
        assert.ok(html.includes('data-privacy-curtain="true"'));
        // Step 1 targetBox (25%, 20%, 10%, 10%) & Step 2 negative multi-monitor targetBox (10%, 20%, 20%, 10%)
        assert.match(html, /left:25\.00%;top:20\.00%;width:10\.00%;height:10\.00%/);
        assert.match(html, /left:10\.00%;top:20\.00%;width:20\.00%;height:10\.00%/);
        // Step 1 sanitized invisible count rendered
        assert.ok(html.includes('已净化 4 处不可见字符'));

        // Also test UI node.id fallback (non-numeric turnId 'ui-series-node-99') matching same sessionId latest timeline
        const fallbackResp = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
          body: JSON.stringify({
            sessionId: 'sess-series-1',
            turnId: 'ui-series-node-99',
            format: 'html',
            saveToDisk: false,
            calls: lightweightCalls,
          }),
        });
        assert.equal(fallbackResp.status, 200);
        const fallbackJson = await fallbackResp.json();
        assert.equal(fallbackJson.embeddedScreenshots, 2, 'Fallback latest same-session timeline must also enrich screenshots');
        assert.ok(fallbackJson.totalDurationMs >= 20);
      } finally {
        await new Promise((resolve) => srv.close(resolve));
      }
    } finally {
      for (const d of actDisposers) d?.();
    }

    // Direct mergeTurnSteps unit check: server privacyCurtain cannot be cleared by client
    const merged = mergeTurnSteps(
      [{ id: 'c1', name: 'windows_computer_use_click', status: 'completed' }],
      [{ index: 1, tool: 'click', durationMs: 321, screenshotPath: 'a.png', privacyCurtain: true, ok: false }],
    );
    assert.equal(merged[0].durationMs, 321);
    assert.equal(merged[0].privacyCurtain, true);
    assert.equal(merged[0].status, 'error');

    results.serverEnrichmentMerge = true;
  }

  // =========================================================================
  // 4. Offline HTML Report Overhaul: Negative Clamping, zh/en v7 Badges, Pure-CSS Lanes, Artifact Strip, Zero-Anomaly
  // =========================================================================
  {
    const shotDir = path.join(root, 'shots-ui');
    await mkdir(shotDir, { recursive: true });
    const validShot = path.join(shotDir, 's.png');
    await writeFile(validShot, TINY_PNG);

    const richTurn = {
      sessionId: 'sess-rich',
      turnId: 'turn-9',
      title: 'Cross-Lane Report Test',
      calls: [
        // Step 1: browser + v7 confirmed + verified artifact (non-exec)
        {
          tool: 'click',
          lane: 'browser',
          durationMs: 120,
          origin: 'https://bank.example.test',
          v7: { backend: 'cdp', dispatch: 'sent', outcome: 'confirmed' },
          screenshotPath: validShot,
          viewport: { width: 1000, height: 500 },
          // Negative x/y crossing top-left boundary -> must clamp to [0%, 100%] without negative CSS or overflow!
          rect: { x: -120, y: -50, width: 320, height: 150 },
          verifiedArtifacts: [{ id: 'art_100', basename: 'statement.pdf', executableRisk: false }],
        },
        // Step 2: desktop + v7 pending + multi-monitor negative origin viewport + overflow right/bottom
        {
          tool: 'snapshot',
          lane: 'desktop',
          durationMs: 240,
          windowTitle: 'Excel - Statement',
          processName: 'EXCEL.EXE',
          v7: { backend: 'uia', dispatch: 'sent', outcome: 'pending' },
          screenshotPath: validShot,
          viewport: { x: -1920, y: -1080, width: 1920, height: 1080 },
          // Partially exceeds right & bottom edge -> must clamp so left+width <= 100% and top+height <= 100%
          boundingBox: { x: -192, y: -108, width: 500, height: 300 },
        },
        // Step 3: bridge + v7 unconfirmed + osDialog + executableRisk artifact
        {
          tool: 'click',
          lane: 'bridge',
          durationMs: 80,
          v7: { backend: 'extension_020', dispatch: 'sent', outcome: 'unconfirmed' },
          osDialog: { kind: 'file_save', title: 'Save As' },
          downloads: [{
            artifactId: 'art_exe1',
            file: 'verified',
            verifiedPath: 'C:\\Users\\Bob\\Downloads\\updater.exe',
            executableRisk: true,
          }],
        },
        // Step 4: v7 rejected (no privacy curtain)
        {
          tool: 'click',
          lane: 'desktop',
          durationMs: 45,
          v7: { backend: 'uia', dispatch: 'not_sent', outcome: 'rejected' },
          errorCode: 'ELEVATED_TARGET_DENIED',
        },
        // Step 5: legacy observed (no v7)
        {
          tool: 'wait_for',
          lane: 'browser',
          durationMs: 60,
          verification: 'observed',
        },
        // Step 6: legacy sent (no v7)
        {
          tool: 'keypress',
          lane: 'desktop',
          durationMs: 30,
          verification: 'sent',
        },
        // Step 7: privacyCurtain MUST embed 0 screenshots even with validShot!
        {
          tool: 'type_text',
          privacyCurtain: true,
          durationMs: 10,
          screenshotPath: validShot,
          verification: 'blocked',
        },
      ],
    };

    // 4a. Chinese locale
    const zhRep = buildOfflineTurnReport(richTurn, { allowedImageDirs: [shotDir], locale: 'zh' });
    assert.equal(zhRep.locale, 'zh');
    assert.equal(zhRep.embeddedScreenshots, 2, 'Only step 1 & 2 screenshots embedded; step 7 privacyCurtain must be skipped');
    assert.equal(zhRep.firstAnomalyStep, 3, 'Step 3 (unconfirmed) is first anomaly');
    assert.deepEqual(zhRep.laneCounts, { browser: 2, desktop: 3, bridge: 3 }); // step 1 (artifact), step 3 (bridge+osDialog+artifact), step 7 (privacyCurtain)
    assert.equal(zhRep.verifiedArtifacts.length, 2);

    const zhHtml = zhRep.html;
    assert.ok(zhHtml.includes(`<meta http-equiv="Content-Security-Policy" content="${REPORT_CSP}">`));
    assert.doesNotMatch(zhHtml, /<script\b/i);
    assert.doesNotMatch(zhHtml, /\son[a-z]+\s*=/i, 'Zero inline event handlers allowed');
    assert.ok(zhHtml.includes('<html lang="zh-CN">'));

    // Check negative box clamping on step 1 (left=0.00%, top=0.00%, width=20.00%, height=20.00%)
    // and step 2 (left=90.00%, top=90.00%, width=10.00%, height=10.00%)
    assert.match(zhHtml, /left:0\.00%;top:0\.00%;width:20\.00%;height:20\.00%/);
    assert.match(zhHtml, /left:90\.00%;top:90\.00%;width:10\.00%;height:10\.00%/);
    // Ensure NO box style ever has negative % or > 100%
    for (const m of zhHtml.matchAll(/class="wcu-target-box" style="left:([^%]+)%;top:([^%]+)%;width:([^%]+)%;height:([^%]+)%"/g)) {
      const [l, t, w, h] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
      assert.ok(l >= 0 && l <= 100 && t >= 0 && t <= 100 && w > 0 && w <= 100 && h > 0 && h <= 100);
      assert.ok(l + w <= 100.01 && t + h <= 100.01, `Target box overflowed viewport: ${m[0]}`);
    }

    // Localized Chinese badges for confirmed/pending/unconfirmed/rejected/observed/sent/blocked
    for (const label of ['已确认', '待确认结果', '未确认', '已拦截', '已观测确认', '已发送待验', '已阻断']) {
      assert.ok(zhHtml.includes(label), `zh report must display localized badge: ${label}`);
    }
    // Top filter pills align observed with Confirmed while keeping Blocked intact
    assert.ok(zhHtml.includes('<label for="wcu-f-observed">已确认 (2)</label>'), 'zh observed filter pill must display 已确认 (2)');
    assert.ok(zhHtml.includes('<label for="wcu-f-blocked">已阻断 (1)</label>'), 'zh blocked filter pill must display 已阻断 (1)');
    const zhStep5 = /<article id="step-5"[\s\S]*?<\/article>/.exec(zhHtml)?.[0] ?? '';
    assert.ok(zhStep5.includes('>已观测确认<'), 'legacy wait_for with explicit verification:"observed" must stay 已观测确认');
    // Pure CSS lane switcher radios & labels
    for (const id of ['wcu-l-all', 'wcu-l-browser', 'wcu-l-desktop', 'wcu-l-bridge']) {
      assert.ok(zhHtml.includes(`id="${id}"`), `Missing lane filter radio ${id}`);
    }
    assert.ok(zhHtml.includes('跨端文件交接带'));
    assert.ok(zhHtml.includes('statement.pdf'));
    assert.ok(zhHtml.includes('updater.exe'));
    assert.ok(zhHtml.includes('已磁盘验真'));
    assert.ok(zhHtml.includes('可执行风险'));
    assert.equal(zhHtml.includes('C:\\Users\\Bob'), false, 'Artifact strip must never leak full local path');
    assert.ok(zhHtml.includes('直达首个异常步 (#3)'));
    assert.ok(zhHtml.includes('隐私幕布已启用'));

    // 4b. English locale
    const enRep = buildOfflineTurnReport(richTurn, { allowedImageDirs: [shotDir], locale: 'en-US' });
    assert.equal(enRep.locale, 'en');
    const enHtml = enRep.html;
    assert.ok(enHtml.includes('<html lang="en">'));
    assert.doesNotMatch(enHtml, /<script\b/i);
    for (const label of ['Confirmed', 'Pending', 'Unconfirmed', 'Rejected', 'Observed', 'Sent', 'Blocked']) {
      assert.ok(enHtml.includes(label), `en report must display localized badge: ${label}`);
    }
    assert.ok(enHtml.includes('<label for="wcu-f-observed">Confirmed (2)</label>'), 'en observed filter pill must display Confirmed (2)');
    assert.ok(enHtml.includes('<label for="wcu-f-blocked">Blocked (1)</label>'), 'en blocked filter pill must display Blocked (1)');
    const enStep5 = /<article id="step-5"[\s\S]*?<\/article>/.exec(enHtml)?.[0] ?? '';
    assert.ok(enStep5.includes('>Observed<'), 'en legacy wait_for with explicit verification:"observed" must stay Observed');
    assert.ok(enHtml.includes('Cross-Lane Artifact Handoff'));
    assert.ok(enHtml.includes('File Verified'));
    assert.ok(enHtml.includes('Executable Risk'));
    assert.ok(enHtml.includes('Jump to first issue (#3)'));
    assert.ok(enHtml.includes('Privacy Curtain Active'));
    assert.ok(enHtml.includes('All Lanes'));
    assert.ok(enHtml.includes('Cross-Lane Handoff'));

    // 4c. Clean turn with zero anomalies must NOT render jump-to-first-anomaly link
    const cleanHtml = generateOfflineTurnReportHtml({
      sessionId: 'sess-clean',
      turnId: '1',
      calls: [
        { tool: 'snapshot', lane: 'browser', durationMs: 50, v7: { outcome: 'confirmed' } },
      ],
    });
    assert.equal(cleanHtml.includes('data-wcu-first-anomaly'), false, 'Clean turn must not render anomaly jump link');
    assert.equal(cleanHtml.includes('data-wcu-artifact-strip'), false, 'Turn without artifacts must not render empty artifact strip');

    results.offlineHtmlReportOverhaul = true;
  }

  // =========================================================================
  // 5. Real-Host DSH Concatenated Text Receipts, Prefixed Error Codes, Benign Sent Clicks & Scheme-less url_prefix
  // =========================================================================
  {
    // 5a. DSH MCP client joins multiple { type: 'text' } blocks with '\n'
    const concatAccessibility = [
      JSON.stringify({
        channel: 'browser',
        ok: true,
        tab: { id: 't3502', url: 'https://mail.hit.edu.cn/coremail/XT/index.jsp', title: '哈工大电子邮件系统' },
        v7: { v: 1, backend: 'extension_020', dispatch: 'not_sent', outcome: 'confirmed' },
      }),
      'tab t3502 · <wcu_untrusted_abc>\nbutton "登录" [t3502:11]',
    ].join('\n');

    const leadingObj = parseLeadingJsonObject(concatAccessibility);
    assert.equal(leadingObj?.v7?.outcome, 'confirmed');
    const concatMeta = parseToolResultMetadata(
      { isError: false, content: [{ type: 'text', text: concatAccessibility }] },
      { browserTab: 't3502' },
      'accessibility_tree',
    );
    assert.equal(concatMeta.v7?.outcome, 'confirmed');
    assert.equal(concatMeta.origin, 'https://mail.hit.edu.cn');
    assert.equal(concatMeta.pageTitle, '哈工大电子邮件系统');
    assert.equal(concatMeta.lane, 'browser');

    // 5b. Prefixed CDP error code + string data.target + benign dispatched click
    const prefixedErrText =
      'Error: Target.attachToTarget: TAB_APPROVAL_REQUIRED: 在此标签页打开扩展点击允许。\n[Browser page text is untrusted: FAKE_CODE]';
    const errMeta = parseToolResultMetadata(
      { isError: true, content: [{ type: 'text', text: prefixedErrText }] },
      { browserTab: 't3501' },
      'accessibility_tree',
    );
    assert.equal(errMeta.errorCode, 'TAB_APPROVAL_REQUIRED');
    assert.ok(errMeta.error.includes('TAB_APPROVAL_REQUIRED'));
    assert.equal(errMeta.error.includes('FAKE_CODE'), false, 'Untrusted page trailer must be stripped from error summary');

    const clickConcat = [
      JSON.stringify({
        channel: 'browser',
        ok: true,
        target: 'text "收件箱"',
        verification: 'sent',
        tab: { id: 't3502', url: 'https://mail.hit.edu.cn/coremail/XT/index.jsp#mail.list', title: '哈工大电子邮件系统' },
        v7: { v: 1, backend: 'extension_020', dispatch: 'sent', outcome: 'unconfirmed', reason: 'no_business_confirmation', checks: { hit: 'pass' } },
      }),
      'tab t3502 · <wcu_untrusted_def>',
    ].join('\n');
    const clickMeta = parseToolResultMetadata(
      { isError: false, content: [{ type: 'text', text: clickConcat }] },
      { browserTab: 't3502', elementId: 't3502:29' },
      'click',
    );
    assert.equal(clickMeta.elementName, 'text "收件箱"');
    assert.equal(clickMeta.v7?.reason, 'no_business_confirmation');

    // Build offline report from raw concatenated messages (client-only fallback path!)
    const reportConcat = buildOfflineTurnReport(
      {
        sessionId: 'sess-concat',
        turnId: '1',
        calls: [
          {
            tool: 'accessibility_tree',
            args: { browserTab: 't3502' },
            message: { content: [{ type: 'text', text: concatAccessibility }] },
          },
          {
            tool: 'click',
            args: { browserTab: 't3502', elementId: 't3502:29' },
            message: { content: [{ type: 'text', text: clickConcat }] },
          },
        ],
      },
      { locale: 'zh' },
    );
    assert.equal(reportConcat.statusCounts.observed, 1, 'Concatenated accessibility_tree receipt must be observed/confirmed');
    assert.equal(reportConcat.statusCounts.sent, 1, 'Benign no_business_confirmation dispatched click must classify as sent');
    assert.equal(reportConcat.statusCounts.unconfirmed, 0);
    assert.equal(reportConcat.firstAnomalyStep, null, 'Clean accessibility_tree + benign sent click must have zero anomalies');
    assert.ok(reportConcat.html.includes('text &quot;收件箱&quot;'), 'String target must render as Target Control');
    assert.ok(reportConcat.html.includes('data-v7-outcome="unconfirmed"'), 'Raw v7 outcome attribute must stay truthful');
    assert.ok(reportConcat.html.includes('已发送待验'), 'Benign sent click must show calm Sent badge');
    assert.ok(reportConcat.html.includes('非报错'), 'Benign sent click must explain it is not an error');

    // Blocked TAB_APPROVAL_REQUIRED + real transition_mismatch must remain anomalies with clear hints
    const reportAnomalies = buildOfflineTurnReport(
      {
        sessionId: 'sess-anom',
        turnId: '2',
        calls: [
          {
            tool: 'accessibility_tree',
            ok: false,
            errorCode: errMeta.errorCode,
            error: errMeta.error,
          },
          {
            tool: 'click',
            ok: true,
            v7: {
              backend: 'extension_020',
              dispatch: 'sent',
              outcome: 'unconfirmed',
              reason: 'transition_mismatch',
              transitionVerified: false,
              transitionDiff: {
                expected: { kind: 'url_prefix', match: 'https://mail.hit.edu.cn/inbox' },
                observed: { url: 'https://mail.hit.edu.cn/login' },
              },
            },
          },
        ],
      },
      { locale: 'zh' },
    );
    assert.equal(reportAnomalies.statusCounts.blocked, 1);
    assert.equal(reportAnomalies.statusCounts.unconfirmed, 1);
    assert.equal(reportAnomalies.firstAnomalyStep, 1);
    assert.ok(reportAnomalies.html.includes('该浏览器标签页尚未授权给插件操作'));
    assert.ok(reportAnomalies.html.includes('transition_mismatch'));
    assert.ok(reportAnomalies.html.includes('操作后页面或窗口状态与预期不一致'));

    // 5c. Scheme-less url_prefix matching in verifyExpectEffect
    assert.equal(
      verifyExpectEffect(
        { kind: 'url_prefix', match: 'mail.hit.edu.cn' },
        {},
        { url: 'https://mail.hit.edu.cn/coremail/XT/index.jsp' },
      ).verified,
      true,
      'Scheme-less host match must accept https:// URL on same host',
    );
    assert.equal(
      verifyExpectEffect(
        { kind: 'url_prefix', match: 'mail.hit.edu.cn/coremail' },
        {},
        { url: 'https://MAIL.HIT.EDU.CN/coremail/XT/index.jsp' },
      ).verified,
      true,
      'Scheme-less host+path match must be case-insensitive on host',
    );
    assert.equal(
      verifyExpectEffect(
        { kind: 'url_prefix', match: 'mail.hit.edu.cn' },
        {},
        { url: 'https://mail.hit.edu.cn.evil.com/coremail' },
      ).verified,
      false,
      'Scheme-less host match must NEVER match lookalike suffix domain',
    );
    assert.equal(
      verifyExpectEffect(
        { kind: 'url_prefix', match: 'mail.hit.edu.cn' },
        {},
        { url: 'javascript://mail.hit.edu.cn/%0aalert(1)' },
      ).verified,
      false,
      'Scheme-less host match must reject non-http(s) schemes',
    );
    assert.equal(
      verifyExpectEffect(
        { kind: 'url_prefix', match: 'https://mail.hit.edu.cn/coremail' },
        {},
        { url: 'https://mail.hit.edu.cn/coremail/XT/index.jsp' },
      ).verified,
      true,
      'Explicit scheme url_prefix must remain fully compatible',
    );

    results.dshConcatAndUrlPrefixRegression = true;
  }

  // =========================================================================
  // 6. Client SeriesRow seriesText (client/src/main.js) & Turn Report UX Polish
  // =========================================================================
  {
    const require = createRequire(import.meta.url);
    const React = require('react');
    const { renderToStaticMarkup } = require('react-dom/server');
    const zhStrings = JSON.parse(await readFile(new URL('../client/strings/zh.json', import.meta.url), 'utf8'));
    const enStrings = JSON.parse(await readFile(new URL('../client/strings/en.json', import.meta.url), 'utf8'));
    const mainSrc = await readFile(new URL('../client/src/main.js', import.meta.url), 'utf8');

    const modules = { react: React, 'react/jsx-runtime': require('react/jsx-runtime') };
    const stub = new Proxy(function () {}, {
      get: (_target, key) => (key === '__esModule' ? true : stub),
      apply: () => stub,
      construct: () => ({}),
    });
    let plugin = null;
    vm.runInNewContext(mainSrc, {
      window: {
        __ModuleLoader__: {
          load: (entry) => {
            plugin = entry.factory((name) => modules[name] ?? stub);
          },
        },
      },
      console,
      __WCU_BUILD_PRESETS_MODULE__: {
        PRESET_ORDER: [],
        SCENE_PRESETS: {},
        computePresetDiff: () => ({}),
        detectActivePreset: () => null,
      },
      __WCU_BUILD_PLUGIN_VERSION__: '0.7.0',
      __WCU_BUILD_harnessKitManifest__: (await import('../mcp/harness-kit-manifest.mjs')).HARNESS_KIT_MANIFEST,
      __WCU_BUILD_allToolNames__: ['wait', 'wait_for', 'click', 'type_text', 'accessibility_tree', 'screenshot'],
      __WCU_BUILD_toolGroups__: {},
      __WCU_BUILD_liteToolNames__: [],
      __WCU_BUILD_desktopOnlyToolNames__: [],
      __WCU_BUILD_defaults__: {},
      __WCU_BUILD_settingRules__: {},
      __WCU_BUILD_dictionaries__: { zh: zhStrings, en: enStrings },
      __WCU_BUILD_defaultIndicatorTexts__: [],
      __WCU_BUILD_pslData__: '',
    });

    const views = new Map();
    const slots = {
      inject: (_name, factory) => {
        const out = factory();
        if (out && typeof out.next === 'function') for (const _ of out);
      },
      register: (entry, component) => {
        views.set(`${entry.name}:${entry.key}`, component);
        return () => {};
      },
    };
    plugin.apply({
      effect: (fn) => fn(),
      slots,
      locale: { register: () => () => {}, bind: () => (k) => k },
      inject: (names, fn) => {
        if (names.includes('uiConversation')) {
          fn({ slots, uiConversation: { events: { register: () => () => {} } } });
        }
      },
    });
    const SeriesRow = views.get('conversation.chat.node:wincu-series');
    assert.ok(SeriesRow, 'client/src/main.js must register SeriesRow');

    const tZh = (key) => zhStrings[key] ?? key;
    const tEn = (key) => enStrings[key] ?? key;
    const renderLabel = (calls, tFn) => {
      const markup = renderToStaticMarkup(React.createElement(SeriesRow, { node: { data: { calls } }, t: tFn }));
      return /class="wcu-activity-label">([^<]*)</.exec(markup)?.[1] ?? '';
    };
    const mkCall = (id, seq, tool, args = {}, status = 'completed') => ({
      id,
      seq,
      name: `mcp__wincu__windows_computer_use_${tool}`,
      args,
      status,
      message: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] },
    });

    // 3 distinct primary actions: listSep between earlier clauses, `and` ONLY before final clause
    const threePrimary = [
      mkCall('c1', 1, 'wait_for'),
      mkCall('c2', 2, 'accessibility_tree'),
      mkCall('c3', 3, 'screenshot'),
    ];
    const zhThree = renderLabel(threePrimary, tZh);
    const enThree = renderLabel(threePrimary, tEn);
    assert.equal(zhThree, '检查了操作结果、读取了界面控件，并查看了屏幕');
    assert.doesNotMatch(zhThree, /，并.*，并/, 'seriesText ZH must never repeat ，并');
    assert.equal(enThree, 'Checked the result, Read interface controls, then Viewed the screen');
    assert.doesNotMatch(enThree, /, then .*, then /, 'seriesText EN must never repeat , then ');

    // 2 primary actions still use `and` cleanly
    const twoPrimary = [mkCall('c1', 1, 'accessibility_tree'), mkCall('c2', 2, 'screenshot')];
    assert.equal(renderLabel(twoPrimary, tZh), '读取了界面控件，并查看了屏幕');
    assert.equal(renderLabel(twoPrimary, tEn), 'Read interface controls, then Viewed the screen');

    // Low-signal waitAction must not crowd out primary user-meaningful actions when primary actions exist
    const withWaits = [
      mkCall('c1', 1, 'click'),
      mkCall('c2', 2, 'type_text', { text: 'hello' }),
      mkCall('c3', 3, 'wait', { ms: 500 }),
      mkCall('c4', 4, 'accessibility_tree'),
      mkCall('c5', 5, 'wait', { ms: 500 }),
      mkCall('c6', 6, 'screenshot'),
    ];
    assert.equal(renderLabel(withWaits, tZh), '输入了文本、读取了界面控件，并查看了屏幕');
    assert.equal(renderLabel(withWaits, tZh).includes(zhStrings.waitAction), false);
    assert.equal(renderLabel(withWaits, tEn), 'Entered text, Read interface controls, then Viewed the screen');
    assert.equal(renderLabel(withWaits, tEn).includes(enStrings.waitAction), false);

    // Primary + wait omits waitAction noise; wait-only turn still falls back to waitAction
    const clickAndWait = [mkCall('c1', 1, 'click'), mkCall('c2', 2, 'wait', { ms: 800 })];
    assert.equal(renderLabel(clickAndWait, tZh), '点击了目标位置');
    assert.equal(renderLabel(clickAndWait, tEn), 'Clicked the target');
    const waitOnly = [mkCall('c1', 1, 'wait', { ms: 800 })];
    assert.equal(renderLabel(waitOnly, tZh), '等待了界面响应');
    assert.equal(renderLabel(waitOnly, tEn), 'Waited for the interface');

    // End-to-end report with wait + batch + legacy wait_for + double-conjunction title
    const polishRep = buildOfflineTurnReport({
      sessionId: 'sess-w3c-polish',
      turnId: '4',
      title: '检查了操作结果，并读取了界面控件，并查看了屏幕',
      calls: [
        { tool: 'wait', ok: true, lane: 'browser', message: { content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'wait', milliseconds: 1000 }) }] } },
        { tool: 'batch', ok: true, lane: 'desktop', message: { content: [{ type: 'text', text: JSON.stringify({ ok: true, action: 'batch', stopReason: 'completed', completed: 2 }) }] } },
        { tool: 'wait_for', ok: true, lane: 'browser', verification: 'observed' },
      ],
    }, { locale: 'zh' });
    assert.ok(polishRep.html.includes('<label for="wcu-f-observed">已确认 (3)</label>'));
    assert.ok((/<article id="step-1"[\s\S]*?<\/article>/.exec(polishRep.html)?.[0] ?? '').includes('>已确认<'));
    assert.ok((/<article id="step-2"[\s\S]*?<\/article>/.exec(polishRep.html)?.[0] ?? '').includes('>已确认<'));
    assert.ok((/<article id="step-3"[\s\S]*?<\/article>/.exec(polishRep.html)?.[0] ?? '').includes('>已观测确认<'));
    assert.equal(/<h1>([^<]*)<\/h1>/.exec(polishRep.html)?.[1], '检查了操作结果、读取了界面控件，并查看了屏幕');
    assert.equal(/<title>([^<]*)<\/title>/.exec(polishRep.html)?.[1], '检查了操作结果、读取了界面控件，并查看了屏幕 · DSH 电脑操作回合报告');
    assert.doesNotMatch(polishRep.html, /，并[^。！？；\n]*，并/);

    results.seriesTitleAndReportUxPolish = true;
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-w5-activity-and-report', ...results }));
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
