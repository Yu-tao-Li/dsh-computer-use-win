// Wave 6A W6A-07 comprehensive regression & acceptance suite:
// 1. mcp/turn-report.mjs:
//    - R3-07: distinct non-empty artifact IDs sharing a basename stay independent (top-level & cross-step,
//      preserving step ownership, safe directory source, and distinct executableRisk flags);
//      missing-ID entries inherit an ID only when basename->ID mapping is unique; duplicate IDs merge cleanly.
//    - Expanded redaction: URL #fragment secrets, ws(s):// tokens, WSL /mnt/<drive>/... & ~/ paths,
//      AWS ASIA temporary keys, PEM private key blocks (complete & truncated), Unicode Bidi control chars.
//    - Strict zero-<script> CSP, x-content-type-options: nosniff, WCAG AA >= 4.5:1 dark/light active filter pills,
//      .wcu-tree max-height scroll, bilingual zh/en parity, and droppedStepsCount visibility.
//    - Two-pass prioritized screenshot budget preserving first step, tail failure/anomaly steps, and last step.
// 2. mcp/activity.mjs:
//    - Zero-Chinese non-comment invariant & zero 150ms fs.watchFile polling.
//    - Captures registeredArtifact with the same semantics as verified browser downloads (including R3-07 dedup & Working Anchor).
//    - Tracks droppedStepsCount & totalSteps beyond MAX_TIMELINE_STEPS (80) instead of silent truncation.
//    - Idle-zero stateFile watch + active-owner stop responsiveness + idempotent close() resource cleanup.
// 3. mcp/visual-controls.mjs:
//    - Aligns visualRegion & extractWindowBounds to DWMWA_EXTENDED_FRAME_BOUNDS (ignoring GetWindowRect shadows).
//    - Emits full local crop guard parameters (clip, clipSpace, maxWidth, windowBounds, windowLocalClip,
//      windowDx, windowDy, scaleX, scaleY) compatible with Confirm-VisualPoint (eliminating false WCU_VISUAL_STALE).
//    - Anisotropic scaleX/scaleY mapping & zero-dependency 4K 4x3 grid regionSummary (edgeDensity, isDark, blind cells).

import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';

import {
  buildWorkingAnchor,
  installActivity,
  parseToolResultMetadata,
} from '../mcp/activity.mjs';
import { atomicJson } from '../mcp/takeover.mjs';
import {
  REPORT_CSP,
  TURN_REPORT_ROUTE,
  buildOfflineTurnReport,
  createTurnReportHttpHandler,
  redactSensitiveText,
} from '../mcp/turn-report.mjs';
import {
  VisualControls,
  buildRegionSummary,
  buildVisualRegionClip,
  extractWindowBounds,
  mapVisualBoxToScreen,
  mapVisualPointToScreen,
  shouldBuildRegionSummary,
} from '../mcp/visual-controls.mjs';

const PNG_SIG = Buffer.from('89504e470d0a1a0a', 'hex');

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

function encodeRgbaPng(width, height, pixelFn) {
  const stride = width * 4 + 1;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    rows[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b, a = 255] = pixelFn(x, y);
      const off = rowOff + 1 + x * 4;
      rows[off] = r;
      rows[off + 1] = g;
      rows[off + 2] = b;
      rows[off + 3] = a;
    }
  }
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(rows, { level: 1 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function parseHexColor(hex) {
  const clean = hex.trim().replace(/^#/, '');
  const full = clean.length === 3 ? clean.split('').map((ch) => ch + ch).join('') : clean;
  return [
    Number.parseInt(full.slice(0, 2), 16),
    Number.parseInt(full.slice(2, 4), 16),
    Number.parseInt(full.slice(4, 6), 16),
  ];
}

function wcagContrastRatio(hexA, hexB) {
  const relLum = ([r, g, b]) => {
    const chan = [r, g, b].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * chan[0] + 0.7152 * chan[1] + 0.0722 * chan[2];
  };
  const l1 = relLum(parseHexColor(hexA));
  const l2 = relLum(parseHexColor(hexB));
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-v7-w6-rav-'));
const summary = {};

try {
  // =========================================================================
  // 1. R3-07: Distinct artifact IDs sharing a basename + unique-name completion + dedup
  // =========================================================================
  {
    // 1a. Top-level same basename (report.csv), distinct IDs, distinct dirs, distinct executableRisk
    const topLevelReport = buildOfflineTurnReport({
      sessionId: 'sess-r307-top',
      turnId: '1',
      verifiedArtifacts: [
        {
          id: 'art_aaaaaaaa',
          verifiedPath: 'C:\\Users\\Alice\\dirA\\report.csv',
          executableRisk: false,
          sourceLane: 'browser_download',
        },
        {
          id: 'art_bbbbbbbb',
          verifiedPath: 'C:\\Users\\Alice\\dirB\\report.csv',
          executableRisk: true,
          sourceLane: 'desktop_dialog',
        },
      ],
      calls: [
        { tool: 'snapshot', lane: 'browser', v7: { outcome: 'confirmed' } },
      ],
    });
    assert.equal(topLevelReport.verifiedArtifacts.length, 2, 'R3-07 top-level: two distinct non-empty IDs must remain two records');
    const aTop = topLevelReport.verifiedArtifacts.find((a) => a.id === 'art_aaaaaaaa');
    const bTop = topLevelReport.verifiedArtifacts.find((a) => a.id === 'art_bbbbbbbb');
    assert.ok(aTop && bTop, 'Both art_aaaaaaaa and art_bbbbbbbb must be retained');
    assert.equal(aTop.basename, 'report.csv');
    assert.equal(bTop.basename, 'report.csv');
    assert.equal(aTop.executableRisk, false, 'art_aaaaaaaa must keep executableRisk=false');
    assert.equal(bTop.executableRisk, true, 'art_bbbbbbbb must keep executableRisk=true');
    assert.equal(aTop.sourceDir, 'dirA');
    assert.equal(bTop.sourceDir, 'dirB');
    assert.equal(aTop.sourceLane, 'browser_download');
    assert.equal(bTop.sourceLane, 'desktop_dialog');
    assert.ok(topLevelReport.html.includes('data-artifact-id="art_aaaaaaaa"'));
    assert.ok(topLevelReport.html.includes('data-artifact-id="art_bbbbbbbb"'));
    assert.ok(topLevelReport.html.includes('dirA'));
    assert.ok(topLevelReport.html.includes('dirB'));
    assert.equal(topLevelReport.html.includes('Alice'), false, 'Username must never leak from verifiedPath');
    assert.equal(topLevelReport.html.includes('C:\\Users'), false, 'Full Windows path must never leak');

    // 1b. Cross-step same basename, different IDs, different dirs, different risk, plus duplicate same-ID and unique-name completion
    const crossStepReport = buildOfflineTurnReport({
      sessionId: 'sess-r307-steps',
      turnId: '2',
      verifiedArtifacts: [
        // Missing ID, unique basename across turn -> MUST inherit art_unique01 from step 2
        { basename: 'invoice.pdf', executableRisk: false },
        // Same ID repeated in step 4 -> MUST merge into single record
        { id: 'art_dedup01', basename: 'ledger.xlsx', executableRisk: false },
      ],
      calls: [
        {
          tool: 'click',
          lane: 'browser',
          v7: { outcome: 'confirmed' },
          downloads: [{
            artifactId: 'art_aaaaaaaa',
            file: 'verified',
            uiProjection: 'file_verified',
            verifiedPath: 'C:\\Users\\Bob\\exports_q1\\report.csv',
            executableRisk: false,
          }],
        },
        {
          tool: 'click',
          lane: 'browser',
          v7: { outcome: 'confirmed' },
          downloads: [{
            artifactId: 'art_unique01',
            file: 'verified',
            verifiedPath: 'C:\\Users\\Bob\\Downloads\\invoice.pdf',
            executableRisk: false,
          }],
        },
        {
          tool: 'click',
          lane: 'desktop',
          v7: { outcome: 'confirmed' },
          registeredArtifact: {
            id: 'art_bbbbbbbb',
            verifiedPath: 'C:\\Users\\Bob\\exports_q2\\report.csv',
            executableRisk: true,
            sourceLane: 'desktop_dialog',
          },
        },
        {
          tool: 'click',
          lane: 'desktop',
          v7: { outcome: 'confirmed' },
          verifiedArtifacts: [
            { id: 'art_dedup01', verifiedPath: 'C:\\Users\\Bob\\finance\\ledger.xlsx', executableRisk: false },
            // Missing ID with ambiguous basename report.csv (maps to both art_aaaaaaaa & art_bbbbbbbb):
            // MUST NOT attach to either ID or taint art_aaaaaaaa's risk!
            { basename: 'report.csv', executableRisk: true },
          ],
        },
        {
          tool: 'click',
          lane: 'desktop',
          v7: { outcome: 'confirmed' },
          verifiedArtifacts: [
            // Direct username parent dir MUST NOT leak username into sourceDir!
            { id: 'art_userdir', verifiedPath: 'C:\\Users\\SecretOwnerName\\direct.txt', executableRisk: false },
            // Repeat art_dedup01 in step 5 -> merge cleanly and keep stepNos [4, 5]
            { id: 'art_dedup01', basename: 'ledger.xlsx', executableRisk: false },
          ],
        },
      ],
    });

    const arts = crossStepReport.verifiedArtifacts;
    const artA = arts.find((a) => a.id === 'art_aaaaaaaa');
    const artB = arts.find((a) => a.id === 'art_bbbbbbbb');
    const artUniq = arts.find((a) => a.id === 'art_unique01');
    const artDedup = arts.find((a) => a.id === 'art_dedup01');
    const artAmbig = arts.find((a) => a.id === '' && a.basename === 'report.csv');
    const artUserDir = arts.find((a) => a.id === 'art_userdir');

    assert.equal(arts.length, 6, `Expected 6 distinct records (2 report.csv IDs + 1 ambiguous nameless + invoice + dedup + userdir), got ${arts.length}`);
    assert.ok(artA && artB);
    assert.equal(artA.stepNo, 1);
    assert.deepEqual(artA.stepNos, [1]);
    assert.equal(artA.sourceDir, 'exports_q1');
    assert.equal(artA.executableRisk, false);

    assert.equal(artB.stepNo, 3);
    assert.deepEqual(artB.stepNos, [3]);
    assert.equal(artB.sourceDir, 'exports_q2');
    assert.equal(artB.executableRisk, true);

    assert.ok(artUniq, 'Missing-ID invoice.pdf must complete to unique art_unique01');
    assert.equal(artUniq.stepNo, 2);
    assert.equal(artUniq.sourceDir, 'Downloads');

    assert.ok(artDedup, 'Repeated art_dedup01 must deduplicate into one record');
    assert.equal(artDedup.stepNo, 4);
    assert.deepEqual(artDedup.stepNos, [4, 5]);
    assert.equal(artDedup.sourceDir, 'finance');

    assert.ok(artAmbig, 'Ambiguous missing-ID report.csv must remain independent without hijacking art_aaaaaaaa or art_bbbbbbbb');
    assert.equal(artAmbig.stepNo, 4);
    assert.equal(artAmbig.executableRisk, true);

    assert.ok(artUserDir);
    assert.equal(artUserDir.sourceDir, undefined, 'Direct username parent segment must be suppressed');
    assert.equal(crossStepReport.html.includes('SecretOwnerName'), false, 'OS username must never leak into report HTML');
    assert.ok(crossStepReport.html.includes('href="#step-1"'));
    assert.ok(crossStepReport.html.includes('href="#step-3"'));
    assert.ok(crossStepReport.html.includes('href="#step-5"'));

    summary.r307ArtifactIdentity = true;
  }

  // =========================================================================
  // 2. Expanded redaction, dark/light WCAG contrast, .wcu-tree scroll, CSP & nosniff
  // =========================================================================
  {
    const pemBlock = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEpAIBAAKCAQEA_SUPER_SECRET_PEM_BODY_LINE1',
      'SECOND_SECRET_PEM_BODY_LINE2',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');
    const truncatedPem = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE_TRUNCATED_KEY_SECRET';
    const bidiName = 'invoice_\u202efdp.exe';
    const wsUrl = 'wss://bot:WsPass999@rt.example.test/stream?token=WS_TOK_SECRET#auth=WS_FRAG_SECRET';
    const oauthFragUrl = 'https://sso.example.test/callback#access_token=OAUTH_FRAG_TOKEN_88&id_token=ID_FRAG_77';
    const wslPath1 = '/mnt/c/Users/Alice/Desktop/secret.txt';
    const wslPath2 = '/mnt/d/corp_payroll/q4_salaries.xlsx';
    const tildePath = '~/secrets/prod.env';
    const awsTempKey = 'ASIAIOSFODNN7EXAMPLE';

    // Verify redactSensitiveText directly even with a passthrough baseRedactor!
    const directRedacted = redactSensitiveText(
      [oauthFragUrl, wsUrl, wslPath1, wslPath2, tildePath, awsTempKey, pemBlock, truncatedPem, `file=${bidiName}`].join(' | '),
      (s) => s,
    );
    for (const secret of [
      'OAUTH_FRAG_TOKEN_88',
      'ID_FRAG_77',
      'WsPass999',
      'WS_TOK_SECRET',
      'WS_FRAG_SECRET',
      '/mnt/c/Users/Alice',
      '/mnt/d/corp_payroll',
      'q4_salaries.xlsx',
      '~/secrets/prod.env',
      awsTempKey,
      'MIIEpAIBAAKCAQEA_SUPER_SECRET_PEM_BODY_LINE1',
      'SECOND_SECRET_PEM_BODY_LINE2',
      'b3BlbnNzaC1rZXktdjE_TRUNCATED_KEY_SECRET',
      '\u202e',
    ]) {
      assert.equal(directRedacted.includes(secret), false, `redactSensitiveText leaked: ${secret}`);
    }
    assert.ok(directRedacted.includes('https://sso.example.test/callback#<redacted>'));
    assert.ok(directRedacted.includes('wss://rt.example.test/stream?<redacted>#<redacted>'));
    assert.ok(directRedacted.includes('<redacted-private-key>'));

    // End-to-end HTML report check with all newly added redaction classes & Bidi filename
    const secReport = buildOfflineTurnReport({
      sessionId: 'sess-sec-w6',
      turnId: '9',
      title: `Audit \u202e${awsTempKey} ${oauthFragUrl}`,
      calls: [
        {
          tool: 'click',
          lane: 'browser',
          origin: oauthFragUrl,
          changesSummary: `${wsUrl} ${wslPath2} ${tildePath}`,
          error: `${pemBlock}\n${truncatedPem}\n${wslPath1}`,
          verifiedArtifacts: [
            { id: 'art_bidi1', basename: `safe_\u202e\u2066\u2069gpj.exe`, executableRisk: true },
          ],
          v7: { outcome: 'rejected' },
        },
      ],
    }, { locale: 'en' });

    assert.ok(secReport.html.includes(`<meta http-equiv="Content-Security-Policy" content="${REPORT_CSP}">`));
    assert.doesNotMatch(secReport.html, /<script\b/i);
    assert.doesNotMatch(secReport.html, /\son[a-z]+\s*=/i);
    assert.doesNotMatch(secReport.html, /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/, 'Zero Unicode Bidi control chars allowed anywhere in report HTML');
    assert.equal(secReport.verifiedArtifacts[0].basename, 'safe_gpj.exe', 'Bidi control chars must be stripped from artifact basename');
    for (const secret of [
      'OAUTH_FRAG_TOKEN_88',
      'WS_TOK_SECRET',
      'WS_FRAG_SECRET',
      'WsPass999',
      'q4_salaries.xlsx',
      'prod.env',
      awsTempKey,
      'MIIEpAIBAAKCAQEA_SUPER_SECRET_PEM_BODY_LINE1',
      'b3BlbnNzaC1rZXktdjE_TRUNCATED_KEY_SECRET',
    ]) {
      assert.equal(secReport.html.includes(secret), false, `HTML report leaked sensitive pattern: ${secret}`);
    }

    // Verify WCAG AA (>= 4.5:1) contrast on active filter pills in BOTH dark & light themes
    const darkVarsMatch = /:root\{([^}]+)\}/.exec(secReport.html);
    const lightVarsMatch = /@media \(prefers-color-scheme:light\)\{:root\{([^}]+)\}\}/.exec(secReport.html);
    assert.ok(darkVarsMatch && lightVarsMatch, 'Both dark and light theme CSS custom properties must exist');
    const parseCssVars = (block) => Object.fromEntries(
      [...block.matchAll(/(--[a-z0-9-]+):([^;]+)/gi)].map((m) => [m[1], m[2].trim()]),
    );
    const darkVars = parseCssVars(darkVarsMatch[1]);
    const lightVars = parseCssVars(lightVarsMatch[1]);
    assert.ok(darkVars['--pill-fg'] && lightVars['--pill-fg'], 'Active pill foreground var --pill-fg must be defined');
    assert.ok(secReport.html.includes('background:var(--accent);color:var(--pill-fg)'));
    assert.ok(secReport.html.includes('background:var(--bridge);color:var(--pill-fg)'));

    const darkAccentRatio = wcagContrastRatio(darkVars['--accent'], darkVars['--pill-fg']);
    const darkBridgeRatio = wcagContrastRatio(darkVars['--bridge'], darkVars['--pill-fg']);
    const lightAccentRatio = wcagContrastRatio(lightVars['--accent'], lightVars['--pill-fg']);
    const lightBridgeRatio = wcagContrastRatio(lightVars['--bridge'], lightVars['--pill-fg']);
    assert.ok(darkAccentRatio >= 4.5, `Dark status pill contrast must be >= 4.5:1, got ${darkAccentRatio.toFixed(2)}`);
    assert.ok(darkBridgeRatio >= 4.5, `Dark lane pill contrast must be >= 4.5:1, got ${darkBridgeRatio.toFixed(2)}`);
    assert.ok(lightAccentRatio >= 4.5, `Light status pill contrast must be >= 4.5:1, got ${lightAccentRatio.toFixed(2)}`);
    assert.ok(lightBridgeRatio >= 4.5, `Light lane pill contrast must be >= 4.5:1, got ${lightBridgeRatio.toFixed(2)}`);

    // Verify .wcu-tree sticky scroll container
    assert.match(secReport.html, /\.wcu-tree\{[^}]*max-height:calc\(100vh - 32px\);overflow-y:auto/, '.wcu-tree must have bounded max-height and vertical scrollbar');

    // Verify HTTP response carries x-content-type-options: nosniff
    const handler = createTurnReportHttpHandler({ allowedImageDirs: [] });
    const srv = http.createServer((req, res) => handler(req, res));
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    try {
      const resp = await fetch(`http://127.0.0.1:${srv.address().port}${TURN_REPORT_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ sessionId: 's1', turnId: '1', format: 'html', saveToDisk: false, locale: 'en', calls: [] }),
      });
      assert.equal(resp.status, 200);
      assert.equal(resp.headers.get('x-content-type-options'), 'nosniff');
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }

    summary.redactionAndUxCss = {
      darkAccentRatio: Number(darkAccentRatio.toFixed(2)),
      darkBridgeRatio: Number(darkBridgeRatio.toFixed(2)),
      lightAccentRatio: Number(lightAccentRatio.toFixed(2)),
      lightBridgeRatio: Number(lightBridgeRatio.toFixed(2)),
    };
  }

  // =========================================================================
  // 3. Prioritized screenshot budget: protect first, tail failure, and last step
  // =========================================================================
  {
    const shotDir = path.join(root, 'budget-shots');
    await mkdir(shotDir, { recursive: true });
    // Build a deterministic ~300-byte PNG so we can set an exact 3-image total budget across 25 steps.
    const stepPng = encodeRgbaPng(16, 16, (x, y) => [(x * 13) & 255, (y * 17) & 255, ((x + y) * 7) & 255]);
    const shotPath = path.join(shotDir, 'frame.png');
    await writeFile(shotPath, stepPng);

    // 25 steps: step 1 normal, steps 2..23 normal, step 24 tail failure/error, step 25 normal last step.
    const calls25 = Array.from({ length: 25 }, (_, i) => {
      const stepNo = i + 1;
      if (stepNo === 24) {
        return {
          tool: 'click',
          lane: 'desktop',
          ok: false,
          v7: { outcome: 'rejected' },
          error: 'TAIL_FAILURE_STEP_24',
          screenshotPath: shotPath,
        };
      }
      return {
        tool: 'snapshot',
        lane: 'desktop',
        ok: true,
        v7: { outcome: 'confirmed' },
        screenshotPath: shotPath,
      };
    });

    const tightBudgetReport = buildOfflineTurnReport(
      { sessionId: 'sess-budget', turnId: '25', calls: calls25 },
      {
        allowedImageDirs: [shotDir],
        maxImageBytes: stepPng.length + 1024,
        maxTotalImageBytes: stepPng.length * 3 + 16,
      },
    );
    assert.equal(tightBudgetReport.embeddedScreenshots, 3, 'Tight 3-slot budget must embed exactly 3 screenshots');
    assert.equal(tightBudgetReport.skippedScreenshots, 22, 'Remaining 22 normal middle steps must be skipped');

    const cardHtml = (html, n) => {
      const m = new RegExp(`<article id="step-${n}"[\\s\\S]*?<\\/article>`).exec(html);
      assert.ok(m, `Missing step-${n} article`);
      return m[0];
    };
    assert.ok(cardHtml(tightBudgetReport.html, 1).includes('<img src="data:image/png;base64,'), 'First step (#1) must keep its screenshot');
    assert.ok(cardHtml(tightBudgetReport.html, 24).includes('<img src="data:image/png;base64,'), 'Tail failure step (#24) must keep its screenshot');
    assert.ok(cardHtml(tightBudgetReport.html, 25).includes('<img src="data:image/png;base64,'), 'Last step (#25) must keep its screenshot');
    assert.equal(cardHtml(tightBudgetReport.html, 10).includes('<img '), false, 'Middle normal step (#10) should be skipped under tight budget');
    assert.ok(cardHtml(tightBudgetReport.html, 10).includes('total_size_limit'));

    // Also test a 2-slot budget where step 25 itself is the tail failure + last step
    const calls25TailErr = calls25.map((c, idx) => idx === 23
      ? { tool: 'snapshot', lane: 'desktop', ok: true, v7: { outcome: 'confirmed' }, screenshotPath: shotPath }
      : (idx === 24
        ? { tool: 'click', lane: 'desktop', ok: false, v7: { outcome: 'rejected' }, error: 'FINAL_CRASH', screenshotPath: shotPath }
        : c));
    const twoSlotReport = buildOfflineTurnReport(
      { sessionId: 'sess-budget-2', turnId: '26', calls: calls25TailErr },
      {
        allowedImageDirs: [shotDir],
        maxImageBytes: stepPng.length + 1024,
        maxTotalImageBytes: stepPng.length * 2 + 16,
      },
    );
    assert.equal(twoSlotReport.embeddedScreenshots, 2);
    assert.ok(cardHtml(twoSlotReport.html, 1).includes('<img src="data:image/png;base64,'), '2-slot budget preserves first step');
    assert.ok(cardHtml(twoSlotReport.html, 25).includes('<img src="data:image/png;base64,'), '2-slot budget preserves tail error step #25');

    summary.prioritizedScreenshotBudget = true;
  }

  // =========================================================================
  // 4. mcp/activity.mjs: zero Chinese, zero watchFile, registeredArtifact, droppedStepsCount, close()
  // =========================================================================
  {
    const activitySrc = await readFile(new URL('../mcp/activity.mjs', import.meta.url), 'utf8');
    const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'])\/\/.*$/gm, '$1');
    assert.equal(/[\u4e00-\u9fff]/.test(stripComments(activitySrc)), false, 'mcp/activity.mjs must have 0 Chinese characters');
    assert.equal(/\bwatchFile\b/.test(stripComments(activitySrc)), false, 'mcp/activity.mjs must not use 150ms fs.watchFile polling');

    // 4a. parseToolResultMetadata captures registeredArtifact with same semantics as verified browser downloads
    const regMeta = parseToolResultMetadata(
      {
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            deliveredTo: { title: 'Save As', processName: 'EXCEL.EXE' },
            registeredArtifact: {
              id: 'art_desk_save1',
              basename: 'Q4_Summary_\u202efdp.xlsx',
              size: 4096,
              executableRisk: false,
            },
          }),
        }],
      },
      { nativeWindowHandle: '0x1010' },
      'click',
    );
    assert.equal(regMeta.downloadVerified, true);
    assert.equal(regMeta.verifiedDownloads, 1);
    assert.deepEqual(regMeta.verifiedArtifacts, [
      { id: 'art_desk_save1', basename: 'Q4_Summary_fdp.xlsx', executableRisk: false },
    ]);

    // Same basename with distinct IDs across downloads + registeredArtifact must stay distinct in activity.mjs too!
    const dualMeta = parseToolResultMetadata({
      isError: false,
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok: true,
          downloads: [{ artifactId: 'art_aaaaaaaa', file: 'verified', verifiedPath: 'C:\\Users\\Alice\\a\\report.csv', executableRisk: false }],
          registeredArtifact: { id: 'art_bbbbbbbb', basename: 'report.csv', executableRisk: true },
        }),
      }],
    });
    assert.equal(dualMeta.verifiedDownloads, 2);
    assert.deepEqual(dualMeta.verifiedArtifacts, [
      { id: 'art_aaaaaaaa', basename: 'report.csv', executableRisk: false },
      { id: 'art_bbbbbbbb', basename: 'report.csv', executableRisk: true },
    ]);

    // 4b. Live installActivity: registeredArtifact + Working Anchor + >80 steps droppedStepsCount + active stop watcher + close()
    const handlers = {};
    const disposers = [];
    const stateFile = path.join(root, 'w6-state.json');
    await writeFile(stateFile, JSON.stringify({ stoppedAt: 0 }));

    const activity = installActivity(
      {
        on: (name, fn) => { handlers[name] = fn; },
        effect: (fn) => disposers.push(fn()),
        logger: { error: (e) => { throw e; }, warn: () => {} },
      },
      path.join(root, 'w6-activity.json'),
      { getSettings: () => ({ progressOverlayEnabled: false }), stateFile, stateIntervalMs: 30 },
    );

    const cancels = [];
    const agent = {
      session: { id: 'sess-w6-act' },
      phase: { kind: 'running', turn: 1 },
      cancel: (...args) => cancels.push(args),
    };

    try {
      // Run 95 steps (> MAX_TIMELINE_STEPS=80), with step 5 producing a desktop registeredArtifact
      for (let i = 1; i <= 95; i++) {
        const payload = i === 5
          ? {
            ok: true,
            deliveredTo: { title: 'Budget.xlsx - Excel', processName: 'EXCEL.EXE' },
            registeredArtifact: { id: 'art_saved95', basename: 'Budget_Final.xlsx', size: 1024, executableRisk: false },
          }
          : { ok: true, deliveredTo: { title: 'Budget.xlsx - Excel', processName: 'EXCEL.EXE' } };
        await handlers['tools/execute'](
          {
            name: 'mcp__wincu__windows_computer_use_click',
            arguments: { elementId: `uia:rt:${i}` },
            agent,
            signal: new AbortController().signal,
          },
          async () => ({ isError: false, content: [{ type: 'text', text: JSON.stringify(payload) }] }),
        );
      }

      const tl = activity.getTurnTimeline('sess-w6-act', 1);
      assert.equal(tl.steps.length, 80, 'Timeline keeps capped 80 steps');
      assert.equal(tl.totalSteps, 95, 'Timeline tracks totalSteps=95');
      assert.equal(tl.droppedStepsCount, 15, 'Timeline records droppedStepsCount=15 instead of silent drop');
      assert.deepEqual(tl.steps[4].verifiedArtifacts, [
        { id: 'art_saved95', basename: 'Budget_Final.xlsx', executableRisk: false },
      ]);

      // Working Anchor picks up registeredArtifact with same contract as downloads
      const anchor = buildWorkingAnchor(tl);
      assert.match(anchor, /downloads=1/);
      assert.match(anchor, /file=art_saved95:"Budget_Final\.xlsx"/);

      // Turn report reflects droppedStepsCount & registeredArtifact in both zh & en
      const repZh = buildOfflineTurnReport(tl, { locale: 'zh' });
      assert.equal(repZh.droppedStepsCount, 15);
      assert.ok(repZh.html.includes('已截断超限 15 步'));
      assert.equal(repZh.verifiedArtifacts.length, 1);
      assert.equal(repZh.verifiedArtifacts[0].id, 'art_saved95');

      const repEn = buildOfflineTurnReport(tl, { locale: 'en' });
      assert.equal(repEn.droppedStepsCount, 15);
      assert.ok(repEn.html.includes('15 steps omitted (cap)'));

      // Active-owner event-driven stop via stateFile still cancels promptly
      await delay(20);
      atomicJson(stateFile, {
        stoppedAt: Date.now() + 5,
        stopEventSeriesKey: JSON.stringify(['sess-w6-act', 1]),
      });
      for (let i = 0; i < 50 && cancels.length < 1; i++) await delay(20);
      assert.equal(cancels.length, 1, 'Active turn must still cancel promptly when stateFile records stop');

      // close() releases watcher, timers, and internal maps idempotently
      assert.equal(typeof activity.close, 'function');
      activity.close();
      activity.close(); // idempotent second call must not throw
      assert.equal(activity.getTurnTimeline('sess-w6-act', 1), null, 'close() clears cached turnTimelines');

      // Writing stateFile after close() must never fire callbacks
      atomicJson(stateFile, {
        stoppedAt: Date.now() + 100,
        stopEventSeriesKey: JSON.stringify(['sess-w6-act', 1]),
      });
      await delay(80);
      assert.equal(cancels.length, 1, 'Closed activity must not react to subsequent stateFile writes');
    } finally {
      for (const d of disposers) d?.();
    }

    summary.activityHardening = true;
  }

  // =========================================================================
  // 5. mcp/visual-controls.mjs: DWMWA_EXTENDED_FRAME_BOUNDS alignment, full _visualGuard & 4K 4x3 regionSummary
  // =========================================================================
  {
    // 5a. extractWindowBounds prefers DWMWA_EXTENDED_FRAME_BOUNDS over shadow-inflated GetWindowRect / tree.boundingBox
    const shadowTreeBox = { x: 86, y: 100, width: 1948, height: 1094 }; // 14px DWM shadow borders
    const dwmExtendedBox = { x: 100, y: 100, width: 1920, height: 1080 };
    assert.deepEqual(
      extractWindowBounds({
        tree: { boundingBox: shadowTreeBox },
        windowObservation: { bounds: shadowTreeBox, visibleBounds: dwmExtendedBox },
      }),
      dwmExtendedBox,
      'extractWindowBounds must prefer visibleBounds (DWMWA_EXTENDED_FRAME_BOUNDS) over GetWindowRect/UIA shadow box',
    );
    assert.deepEqual(
      extractWindowBounds({
        tree: { boundingBox: shadowTreeBox },
        windowBounds: shadowTreeBox,
        screenshot: { sourceBounds: dwmExtendedBox, bounds: { x: 580, y: 370, width: 480, height: 270 }, clip: { x: 580, y: 370, width: 480, height: 270 } },
      }),
      dwmExtendedBox,
      'extractWindowBounds must prefer screenshot.sourceBounds over shadow-inflated windowBounds',
    );

    // 5b. Anisotropic scaleX / scaleY coordinate mapping
    assert.deepEqual(
      mapVisualPointToScreen({ x: 100, y: 90 }, { origin: { x: 200, y: 300 }, imageScale: 0.5, scaleX: 0.5, scaleY: 0.45 }),
      { x: 400, y: 500 },
    );
    assert.deepEqual(
      mapVisualBoxToScreen({ x: 50, y: 45, width: 100, height: 90 }, { origin: { x: 100, y: 200 }, imageScale: 0.5, scaleX: 0.5, scaleY: 0.45 }),
      { x: 200, y: 300, width: 200, height: 200 },
    );

    // 5c. visualRegion local crop aligned with DWMWA_EXTENDED_FRAME_BOUNDS + full _visualGuard + Confirm-VisualPoint simulation
    const target = { nativeWindowHandle: 555, processId: 666 };
    let liveDwmBounds = { x: 100, y: 100, width: 3840, height: 2160 };
    const shadowInflatedBounds = { x: 86, y: 100, width: 3868, height: 2174 };
    const region = [0.25, 0.25, 0.5, 0.5]; // exact DWM clip: { x: 1060, y: 640, width: 960, height: 540 }
    const expectedDwmClip = buildVisualRegionClip(region, liveDwmBounds);
    assert.deepEqual(expectedDwmClip, { x: 1060, y: 640, width: 960, height: 540 });

    const cropPng = encodeRgbaPng(960, 540, (x) => (x < 480 ? [30, 50, 70] : [200, 210, 220]));
    let scaleJitter = 0;
    const captureArgsSeen = [];
    const visual = new VisualControls(
      {
        parse: async () => ({
          device: 'cpu',
          controls: [{ bbox: [0.5, 0.5, 0.75, 0.75], name: 'AlignButton' }],
        }),
      },
      async (_target, _req, options) => {
        captureArgsSeen.push(options);
        const liveClip = options?.region
          ? buildVisualRegionClip(options.region, liveDwmBounds)
          : options?.clip;
        return {
          windowObservation: { hwnd: 555, processId: 666, token: 'tok-dwm', visibleBounds: { ...liveDwmBounds } },
          screenshot: {
            method: 'screen-region',
            bounds: liveClip,
            origin: { x: liveClip.x, y: liveClip.y },
            sourceBounds: { ...liveDwmBounds },
            clip: { ...liveClip, space: 'screen' },
            imageScale: 1 + scaleJitter,
            scaleX: 1,
            scaleY: 1,
            width: 960,
            height: 540,
            base64: cropPng.toString('base64'),
          },
        };
      },
    );

    const observed = await visual.observe(
      {
        tree: { controlType: 'Window', boundingBox: shadowInflatedBounds, children: [] },
        windowObservation: { bounds: shadowInflatedBounds, visibleBounds: liveDwmBounds },
      },
      target,
      undefined,
      region,
      false,
      true,
    );
    assert.equal(observed.status, 'ready');
    // First capture MUST already use DWMWA_EXTENDED_FRAME_BOUNDS clip (x=1060), NOT shadow-shifted clip (x=1053)!
    assert.deepEqual(captureArgsSeen[0].clip, expectedDwmClip);

    const btn = observed.controls[0];
    // bbox [0.5..0.75, 0.5..0.75] inside { x: 1060, y: 640, w: 960, h: 540 } -> { x: 1540, y: 910, w: 240, h: 135 }
    assert.deepEqual(btn.boundingBox, { x: 1540, y: 910, width: 240, height: 135 });

    // Tiny floating-point rounding jitter (1e-6) must NOT trigger false WCU_VISUAL_STALE
    scaleJitter = 1e-6;
    const resolved = await visual.resolve('click', { elementId: btn.id });
    scaleJitter = 0;

    const g = resolved.args._visualGuard;
    assert.deepEqual(g.clip, expectedDwmClip);
    assert.equal(g.clipSpace, 'screen');
    assert.ok(g.maxWidth >= 3840);
    assert.deepEqual(g.visualRegion, region);
    assert.deepEqual(g.windowBounds, liveDwmBounds);
    assert.deepEqual(g.windowLocalClip, { x: 960, y: 540, width: 960, height: 540 });
    assert.equal(g.windowDx, resolved.args.x - liveDwmBounds.x);
    assert.equal(g.windowDy, resolved.args.y - liveDwmBounds.y);
    assert.equal(g.scaleX, 1);
    assert.equal(g.scaleY, 1);

    // Simulate backend Confirm-VisualPoint after window translates (+180, -40)
    const translatedWin = { x: liveDwmBounds.x + 180, y: liveDwmBounds.y - 40, width: liveDwmBounds.width, height: liveDwmBounds.height };
    const sx = translatedWin.x - g.windowBounds.x;
    const sy = translatedWin.y - g.windowBounds.y;
    const confirmLiveClip = { x: g.clip.x + sx, y: g.clip.y + sy, width: g.clip.width, height: g.clip.height };
    assert.deepEqual(confirmLiveClip, { x: 1240, y: 600, width: 960, height: 540 });
    const confirmedClick = { x: translatedWin.x + g.windowDx, y: translatedWin.y + g.windowDy };
    assert.deepEqual(confirmedClick, { x: resolved.args.x + 180, y: resolved.args.y - 40 });

    // Resizing window while keeping clip dimensions MUST throw WCU_VISUAL_STALE
    liveDwmBounds = { ...liveDwmBounds, width: liveDwmBounds.width + 100 };
    await assert.rejects(visual.resolve('click', { elementId: btn.id }), /WCU_VISUAL_STALE/);

    // 5d. Zero-dependency 4K 4x3 grid regionSummary (standalone & auto-attached in VisualControls.observe)
    const src4k = { x: 0, y: 0, width: 3840, height: 2160 };
    assert.equal(shouldBuildRegionSummary(src4k, 1280 / 3840), true);
    assert.equal(shouldBuildRegionSummary(src4k, 1280 / 3840, { cropped: true }), false);
    assert.equal(shouldBuildRegionSummary({ x: 0, y: 0, width: 1280, height: 720 }, 1), false);

    // Build a 1280x720 downscaled 4K screenshot (4x3 grid -> each cell is 320x240 px in image, 960x720 px on 4K screen):
    // - R1C1 (x in [0..320), y in [0..240)): dark background with crisp bright stripes -> dense & isDark=true
    // - R2C3 (x in [640..960), y in [240..480)): light background with crisp dark stripes -> dense & isDark=false
    // - All other 10 cells: solid light background -> empty
    const downscaled4kPng = encodeRgbaPng(1280, 720, (x, y) => {
      if (x < 320 && y < 240) {
        // Dark UI cell with bright text-like bars every 4 pixels (high edgeDensity, median luma < 105)
        return (x % 4 === 0) ? [220, 230, 240] : [18, 22, 28];
      }
      if (x >= 640 && x < 960 && y >= 240 && y < 480) {
        // Light canvas cell with dark strokes every 4 pixels (high edgeDensity, median luma > 180)
        return (y % 4 === 0) ? [25, 25, 30] : [245, 247, 250];
      }
      return [245, 247, 250];
    });

    const uiaBoxes = [
      // Two UIA buttons inside R1C1 (0..960, 0..720) -> R1C1 is NOT blind
      { x: 100, y: 80, width: 140, height: 40 },
      { x: 320, y: 120, width: 140, height: 40 },
      // Zero UIA controls inside R2C3 (1920..2880, 720..1440) -> R2C3 MUST be flagged blind=true!
    ];

    const compactSummary = buildRegionSummary({
      bytes: downscaled4kPng,
      sourceBounds: src4k,
      imageScale: 1280 / 3840,
      uiaBoxes,
    });
    assert.equal(compactSummary.grid, '4x3');
    assert.equal(compactSummary.cols, 4);
    assert.equal(compactSummary.rows, 3);
    assert.equal(compactSummary.totalCells, 12);
    assert.equal(compactSummary.activeCellCount, 2);
    assert.equal(compactSummary.blindCellCount, 1);
    assert.equal(compactSummary.cells.length, 2, 'Compact summary omits pure empty cells');

    const r1c1 = compactSummary.cells.find((c) => c.id === 'R1C1');
    const r2c3 = compactSummary.cells.find((c) => c.id === 'R2C3');
    assert.ok(r1c1 && r2c3);
    assert.equal(r1c1.density, 'dense');
    assert.equal(r1c1.isDark, true);
    assert.equal(r1c1.uiaControls, 2);
    assert.equal(r1c1.blind, false);
    assert.deepEqual(r1c1.clip, { x: 0, y: 0, width: 984, height: 744 }, 'R1C1 clip adds 24px pad clamped to window edge');
    assert.deepEqual(r1c1.visualRegion, [0, 0, 0.25, 0.3333]);

    assert.equal(r2c3.density, 'dense');
    assert.equal(r2c3.isDark, false);
    assert.equal(r2c3.uiaControls, 0);
    assert.equal(r2c3.blind, true, 'Dense visual cell with 0 UIA controls must be flagged blind=true');
    assert.equal(r2c3.recommendedZoom, 1.5);
    assert.deepEqual(r2c3.clip, { x: 1896, y: 696, width: 1008, height: 768 }, 'R2C3 interior clip adds 24px pad on all 4 sides');

    // includeEmpty: true returns all 12 cells R1C1..R3C4 with every clip strictly inside sourceBounds
    const fullGrid = buildRegionSummary(
      { bytes: downscaled4kPng, sourceBounds: src4k, imageScale: 1280 / 3840, uiaBoxes },
      { includeEmpty: true },
    );
    assert.equal(fullGrid.cells.length, 12);
    for (const cell of fullGrid.cells) {
      assert.ok(cell.clip.x >= 0 && cell.clip.y >= 0);
      assert.ok(cell.clip.x + cell.clip.width <= 3840);
      assert.ok(cell.clip.y + cell.clip.height <= 2160);
    }

    // VisualControls.observe() automatically attaches regionSummary on downscaled 4K full-window captures
    const visual4k = new VisualControls(
      { parse: async () => ({ device: 'cpu', controls: [] }) },
      async () => ({
        windowObservation: { hwnd: 999, processId: 1000, visibleBounds: src4k },
        screenshot: {
          method: 'screen-region',
          bounds: src4k,
          sourceBounds: src4k,
          imageScale: 1280 / 3840,
          width: 1280,
          height: 720,
          base64: downscaled4kPng.toString('base64'),
        },
      }),
    );
    const res4k = await visual4k.observe(
      {
        tree: {
          controlType: 'Window',
          boundingBox: src4k,
          children: uiaBoxes.map((b, idx) => ({ controlType: 'Button', name: `Btn${idx}`, boundingBox: b })),
        },
      },
      { nativeWindowHandle: 999, processId: 1000 },
      undefined,
      undefined,
      false,
      true,
    );
    assert.equal(res4k.status, 'ready');
    assert.ok(res4k.regionSummary, 'VisualControls.observe must attach 4x3 regionSummary for downscaled 4K window');
    assert.equal(res4k.regionSummary.grid, '4x3');
    assert.equal(res4k.regionSummary.blindCellCount, 1);
    assert.equal(res4k.regionSummary.cells.find((c) => c.id === 'R2C3')?.blind, true);

    summary.visualControlsAnd4kGrid = true;
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-w6-report-activity-visual', ...summary }));
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
