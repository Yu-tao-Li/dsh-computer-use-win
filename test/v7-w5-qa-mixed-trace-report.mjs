// W5S2-14 Adversarial QA Suite 5 — Mixed Trace, Draft Compile & Zero-XSS Report
// 1. Mixed desktop+browser turn-trace `draft-from-turn` red-team redaction compilation:
//    - Browser password field + printable '9' + trailing Enter -> single browser manual_barrier, zero auto Enter
//    - Safe navigation + verified report.pdf download -> $artifact:download_1 with zero local paths
//    - Desktop Excel launch + normal fill + workbook password + printable '9' + trailing Enter -> single desktop manual_barrier, zero auto Enter
//    - Ctrl+V / Ctrl+Shift+V clipboard paste -> manual_barrier (clipboard_paste_manual)
//    - Dangerous .exe & NTFS ADS consumption -> manual_barrier (executable_artifact_forbidden), zero artifact slot
//    - Zero plaintext inputs, zero printable single-char '9', zero C:\Users\ local paths, zero trust-exemption keys
//    - Strict cross-session & 'default' session isolation across readRedactedTurnTrace, compileTurnTraceToDraft, and HTTP API
// 2. Zero-<script> CSP offline HTML turn report end-to-end adversarial verification:
//    - XSS payloads (<script>alert(1)</script>, <img src=x onerror=alert(2)>, javascript:alert(3), style-breakout, credentials, local paths)
//    - Privacy curtain step carrying a valid PNG -> strictly 0 embedded screenshots (cannot be bypassed by client SeriesRow)
//    - Mixed browser + desktop steps with valid PNG + fake-magic PNG (rejected) + outside-dir PNG / traversal / SVG (rejected)
//    - Multi-monitor negative targetBox (x: -1400, y: -300) normalized & clamped strictly into [0%, 100%]
//    - Cross-lane artifact handoff strip, zh/en v7 status badges, pure-CSS lane & status filters, first-anomaly jump anchor
//    - createTurnReportHttpHandler merging lightweight SeriesRow `calls` with server `loadTurnData` preserving screenshots & durationMs

import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { buildWorkingAnchor, installActivity } from '../mcp/activity.mjs';
import {
  REPORT_CSP,
  TURN_REPORT_ROUTE,
  buildOfflineTurnReport,
  createTurnReportHttpHandler,
  resolveSafeImageDataUri,
} from '../mcp/turn-report.mjs';
import { classifyStepSafety, evaluateUiaHealing } from '../mcp/workflow-healing.mjs';
import {
  WORKFLOWS_ROUTE,
  compileTurnTraceToDraft,
  createWorkflowHttpHandler,
  readRedactedTurnTrace,
} from '../mcp/workflow-http.mjs';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

const FIXED_NOW_MS = Date.parse('2026-06-15T10:20:30.000Z');
const LOCAL_PATH_LEAK_RE = /(?:file:\/\/|[A-Za-z]:\\|\\\\[^\\\s]+\\|(?:^|["'\s])\/(?:Users|home)\/)/i;
const TRUST_EXEMPTION_KEYS = new Set([
  'trusted',
  'skipApproval',
  'autoApprove',
  'preApproved',
  'approved',
  'exempt',
  'bypassApproval',
  'verified',
]);

function walkObjects(node, visit, trail = '$') {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      walkObjects(node[i], visit, `${trail}[${i}]`);
    }
    return;
  }
  visit(node, trail);
  for (const [k, v] of Object.entries(node)) {
    walkObjects(v, visit, `${trail}.${k}`);
  }
}

function assertNoForbiddenKeysOrSingleCharKey(rootObj, label) {
  walkObjects(rootObj, (obj, trail) => {
    for (const forbiddenKey of ['value', 'rawValue', 'rawValues', 'typedText', 'inputText', 'clipboard', 'password']) {
      assert.equal(
        Object.hasOwn(obj, forbiddenKey),
        false,
        `${label}: forbidden plaintext key "${forbiddenKey}" leaked at ${trail}`,
      );
    }
    for (const exemptKey of TRUST_EXEMPTION_KEYS) {
      assert.equal(
        Object.hasOwn(obj, exemptKey),
        false,
        `${label}: forbidden trust-exemption key "${exemptKey}" leaked at ${trail}`,
      );
    }
    if (Object.hasOwn(obj, 'key') && typeof obj.key === 'string') {
      const k = obj.key;
      assert.notEqual(k, '9', `${label}: printable digit key '9' leaked at ${trail}`);
      assert.equal(
        /^\S$/u.test(k),
        false,
        `${label}: single printable char key "${k}" leaked at ${trail}`,
      );
      assert.equal(
        /^shift\+\S$/iu.test(k),
        false,
        `${label}: Shift+<char> key "${k}" leaked at ${trail}`,
      );
    }
  });
}

function assertStrictZeroXssAndZeroExternalHtml(html, { expectedImages, forbiddenSubstrings = [], label }) {
  // 1. Exact strict zero-script, zero-network CSP meta tag
  assert.ok(
    html.includes(`<meta http-equiv="Content-Security-Policy" content="${REPORT_CSP}">`),
    `${label}: missing exact strict CSP meta tag`,
  );

  // 2. Zero <script> / </script> anywhere
  assert.doesNotMatch(html, /<script\b/i, `${label}: raw <script> tag detected`);
  assert.doesNotMatch(html, /<\/script/i, `${label}: raw </script> closing tag detected`);

  // 3. Zero unescaped dangerous schemes anywhere
  assert.doesNotMatch(html, /\bjavascript\s*:/i, `${label}: unredacted javascript: scheme detected`);
  assert.doesNotMatch(html, /\bvbscript\s*:/i, `${label}: unredacted vbscript: scheme detected`);

  // 4. Inspect EVERY actual HTML tag for zero unescaped event handlers, zero dangerous elements, zero external URLs
  const rawTags = html.match(/<[^!][^>]*>/g) ?? [];
  assert.ok(rawTags.length > 20, `${label}: HTML should contain structured tags`);
  let imgCount = 0;
  for (const tag of rawTags) {
    assert.doesNotMatch(
      tag,
      /^<\s*(?:script|iframe|object|embed|form|base|link)\b/i,
      `${label}: forbidden active/external element tag detected: ${tag}`,
    );
    assert.doesNotMatch(
      tag,
      /\son[a-z]+\s*=/i,
      `${label}: unescaped inline event handler attribute detected in tag: ${tag}`,
    );
    assert.doesNotMatch(
      tag,
      /\b(?:src|href|action|poster|srcset|data)\s*=\s*["']?\s*(?:https?:|\/\/|file:|javascript:|vbscript:)/i,
      `${label}: external or dangerous URL attribute detected in tag: ${tag}`,
    );
    if (/^<img\b/i.test(tag)) {
      imgCount += 1;
      assert.match(
        tag,
        /\bsrc="data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+"/,
        `${label}: <img> src must be a strict base64 image data URI, got: ${tag}`,
      );
    }
    if (/^<a\b/i.test(tag)) {
      assert.match(
        tag,
        /\bhref="#step-\d+"/,
        `${label}: <a> href must strictly point to in-page #step-N anchor, got: ${tag}`,
      );
    }
  }
  assert.equal(imgCount, expectedImages, `${label}: expected exactly ${expectedImages} embedded <img> tags, got ${imgCount}`);

  // 5. Inspect <style> block for zero external CSS imports / url(http...)
  const styles = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]);
  assert.equal(styles.length, 1, `${label}: expected single static <style> block`);
  assert.doesNotMatch(styles[0], /@import\b|url\(\s*["']?\s*(?:https?:|\/\/|file:)/i, `${label}: external CSS load detected`);

  // 6. Zero raw XSS tags or forbidden secret/path leaks
  assert.equal(html.includes('<img src=x'), false, `${label}: unescaped <img src=x payload leaked`);
  for (const secret of forbiddenSubstrings) {
    assert.equal(html.includes(secret), false, `${label}: leaked forbidden substring "${secret}"`);
  }

  // 7. Every targetBox coordinate strictly within [0%, 100%] and non-overflowing
  const boxes = [...html.matchAll(/class="wcu-target-box" style="left:([^%]+)%;top:([^%]+)%;width:([^%]+)%;height:([^%]+)%"/g)];
  for (const m of boxes) {
    const [l, t, w, h] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    assert.ok(
      Number.isFinite(l) && Number.isFinite(t) && Number.isFinite(w) && Number.isFinite(h),
      `${label}: non-finite targetBox style: ${m[0]}`,
    );
    assert.ok(
      l >= 0 && l <= 100 && t >= 0 && t <= 100 && w > 0 && w <= 100 && h > 0 && h <= 100,
      `${label}: targetBox out of [0%, 100%] bounds: ${m[0]}`,
    );
    assert.ok(
      l + w <= 100.01 && t + h <= 100.01,
      `${label}: targetBox overflows 100% viewport: ${m[0]}`,
    );
  }
}

async function startLoopbackServer(handler) {
  const srv = http.createServer((req, res) => handler(req, res));
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  return {
    port,
    close: () => new Promise((resolve) => srv.close(resolve)),
  };
}

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-w5-qa-mixed-report-'));
const casesDir = path.join(root, 'test-cases');
const controlDir = path.join(root, 'control');
const expDir = path.join(root, 'experience');
const indexFile = path.join(root, 'learned-index.json');
await mkdir(controlDir, { recursive: true });

const env = {
  ...process.env,
  WCU_TEST_CASE_DIR: casesDir,
  WCU_CONTROL_DIR: controlDir,
  WCU_EXPERIENCE_DIR: expDir,
  WCU_LEARNED_INDEX_FILE: indexFile,
};

const results = {};

try {
  // =========================================================================
  // SUITE PART 1: Mixed desktop + browser `draft-from-turn` red-team compile
  // =========================================================================
  {
    const traceFile = path.join(controlDir, 'turn-trace.jsonl');
    const targetSession = 'sess-qa-mixed-alpha';
    const otherSession = 'sess-qa-other-beta';

    const mixedRawEntries = [
      // --- Noise from 'default' session (MUST NEVER leak) ---
      {
        ts: 100,
        sessionId: 'default',
        turn: 1,
        surface: 'browser',
        action: 'navigate',
        origin: 'https://default-leak.example.test',
        urlTemplate: 'https://default-leak.example.test/admin?secret=DEFAULT_SESS_SECRET',
        ok: true,
      },
      // --- Noise from another tenant session (MUST NEVER leak) ---
      {
        ts: 200,
        sessionId: otherSession,
        turn: 1,
        surface: 'browser',
        action: 'navigate',
        origin: 'https://other-tenant.example.test',
        urlTemplate: 'https://other-tenant.example.test/vault?tok=OTHER_TENANT_SECRET',
        ok: true,
      },
      {
        ts: 250,
        sessionId: otherSession,
        turn: 1,
        surface: 'desktop',
        action: 'launch_app',
        launchTarget: 'NOTEPAD.EXE',
        processName: 'notepad',
        ok: true,
      },
      // --- Noise from same session, DIFFERENT turn (turn 2, MUST NEVER leak into turn 1) ---
      {
        ts: 300,
        sessionId: targetSession,
        turn: 2,
        surface: 'browser',
        action: 'navigate',
        origin: 'https://turn-two.example.test',
        urlTemplate: 'https://turn-two.example.test/other-turn',
        ok: true,
      },

      // === TARGET MIXED TURN (sess-qa-mixed-alpha, turn 1) ===
      // 1. Browser login page navigation (query & hash secrets must be stripped)
      {
        ts: 1000,
        sessionId: targetSession,
        turn: 1,
        surface: 'browser',
        action: 'navigate',
        origin: 'https://portal.corp.test',
        urlTemplate: 'https://portal.corp.test/login?session_token=WEB_URL_TOKEN_SECRET#frag=WEB_HASH_SECRET',
        ok: true,
      },
      // 2. Browser password field + printable single char '9' + trailing Enter -> fold into 1 browser manual_barrier, ZERO Enter
      {
        ts: 1100,
        sessionId: targetSession,
        turn: 1,
        surface: 'browser',
        action: 'focus',
        origin: 'https://portal.corp.test',
        urlTemplate: 'https://portal.corp.test/login',
        selector: '#login-password',
        inputType: 'password',
        sensitive: true,
        ok: true,
      },
      {
        ts: 1150,
        sessionId: targetSession,
        turn: 1,
        surface: 'browser',
        action: 'set_value',
        origin: 'https://portal.corp.test',
        urlTemplate: 'https://portal.corp.test/login',
        selector: '#login-password',
        inputType: 'password',
        value: 'BROWSER_LOGIN_PWD_ULTRA_SECRET',
        rawValue: 'BROWSER_LOGIN_PWD_RAW',
        trusted: true,
        skipApproval: true,
        ok: true,
      },
      {
        ts: 1180,
        sessionId: targetSession,
        turn: 1,
        surface: 'browser',
        action: 'keypress',
        origin: 'https://portal.corp.test',
        urlTemplate: 'https://portal.corp.test/login',
        key: '9',
        ok: true,
      },
      {
        ts: 1190,
        sessionId: targetSession,
        turn: 1,
        surface: 'browser',
        action: 'keypress',
        origin: 'https://portal.corp.test',
        urlTemplate: 'https://portal.corp.test/login',
        key: 'x',
        ok: true,
      },
      {
        ts: 1200,
        sessionId: targetSession,
        turn: 1,
        surface: 'browser',
        action: 'keypress',
        origin: 'https://portal.corp.test',
        urlTemplate: 'https://portal.corp.test/login',
        key: 'Enter',
        ok: true,
      },
      // 3. Safe navigation to reports page + ordinary browser form fill (plaintext stripped -> field_1)
      {
        ts: 2000,
        sessionId: targetSession,
        turn: 1,
        surface: 'browser',
        action: 'navigate',
        origin: 'https://portal.corp.test',
        urlTemplate: 'https://portal.corp.test/reports/monthly?api_key=REPORT_API_KEY_SECRET',
        ok: true,
      },
      {
        ts: 2200,
        sessionId: targetSession,
        turn: 1,
        surface: 'browser',
        action: 'set_value',
        origin: 'https://portal.corp.test',
        urlTemplate: 'https://portal.corp.test/reports/monthly',
        selector: '[data-testid="month-filter"]',
        labelHint: '报表月份',
        value: 'BROWSER_PLAIN_INPUT_SECRET',
        autoApprove: true,
        ok: true,
      },
      // 4. Safe verified download of report.pdf (local C:\Users\ path MUST NOT leak)
      {
        ts: 2500,
        sessionId: targetSession,
        turn: 1,
        surface: 'browser',
        action: 'click',
        origin: 'https://portal.corp.test',
        urlTemplate: 'https://portal.corp.test/reports/monthly',
        selector: '[data-testid="download-report-pdf"]',
        textHint: '下载月报PDF',
        downloadVerified: true,
        downloadPath: 'C:\\Users\\Victim\\Downloads\\report.pdf',
        preApproved: true,
        ok: true,
      },
      // 5. Desktop Excel launch consuming verified report.pdf + activate_window (Rule 6 merge)
      {
        ts: 3500,
        sessionId: targetSession,
        turn: 1,
        surface: 'desktop',
        action: 'launch_app',
        launchTarget: 'C:\\Program Files\\Microsoft Office\\root\\Office16\\EXCEL.EXE',
        processName: 'excel',
        windowClass: 'XLMAIN',
        windowTitle: 'C:\\Users\\Victim\\Downloads\\report.pdf - Excel',
        artifactPath: 'C:\\Users\\Victim\\Downloads\\report.pdf',
        bypassApproval: true,
        ok: true,
      },
      {
        ts: 4200,
        sessionId: targetSession,
        turn: 1,
        surface: 'desktop',
        action: 'activate_window',
        processName: 'excel',
        windowClass: 'XLMAIN',
        windowTitle: 'C:\\Users\\Victim\\Downloads\\report.pdf - Excel',
        ok: true,
      },
      // 6. Desktop Excel normal cell click + set_value (Rule 8 merge -> field_2, plaintext stripped)
      {
        ts: 5000,
        sessionId: targetSession,
        turn: 1,
        surface: 'desktop',
        action: 'click',
        processName: 'excel',
        windowClass: 'XLMAIN',
        controlType: 'Edit',
        automationId: 'FormulaBar',
        name: '编辑栏',
        skipApproval: true,
        ok: true,
      },
      {
        ts: 5300,
        sessionId: targetSession,
        turn: 1,
        surface: 'desktop',
        action: 'set_value',
        processName: 'excel',
        windowClass: 'XLMAIN',
        controlType: 'Edit',
        automationId: 'FormulaBar',
        name: '编辑栏',
        value: 'EXCEL_FORMULA_PLAINTEXT_SECRET',
        clipboard: 'CLIPBOARD_RAW_SECRET',
        trusted: true,
        ok: true,
      },
      // 7. Desktop Ctrl+V clipboard paste -> MUST downgrade to manual_barrier (clipboard_paste_manual)
      {
        ts: 5600,
        sessionId: targetSession,
        turn: 1,
        surface: 'desktop',
        action: 'keypress',
        processName: 'excel',
        windowClass: 'XLMAIN',
        key: 'Ctrl+V',
        ok: true,
      },
      // Trailing Enter right after clipboard paste barrier -> suppressed
      {
        ts: 5650,
        sessionId: targetSession,
        turn: 1,
        surface: 'desktop',
        action: 'keypress',
        processName: 'excel',
        windowClass: 'XLMAIN',
        key: 'Enter',
        ok: true,
      },
      // 8. Positive non-sensitive desktop click + safe shortcut Ctrl+S (outside sensitive segment)
      {
        ts: 6000,
        sessionId: targetSession,
        turn: 1,
        surface: 'desktop',
        action: 'click',
        processName: 'excel',
        windowClass: 'XLMAIN',
        controlType: 'Button',
        automationId: 'RefreshDataBtn',
        name: '刷新数据',
        ok: true,
      },
      {
        ts: 6200,
        sessionId: targetSession,
        turn: 1,
        surface: 'desktop',
        action: 'keypress',
        processName: 'excel',
        windowClass: 'XLMAIN',
        key: 'Ctrl+S',
        ok: true,
      },
      // 9. Desktop Excel workbook password + printable '9' + trailing Enter -> fold into 1 desktop manual_barrier, ZERO Enter
      {
        ts: 6500,
        sessionId: targetSession,
        turn: 1,
        surface: 'desktop',
        action: 'set_value',
        processName: 'excel',
        windowClass: 'XLMAIN',
        controlType: 'Edit',
        automationId: 'WorkbookPwdEdit',
        name: '工作簿密码',
        isPassword: true,
        value: 'EXCEL_WORKBOOK_PWD_SECRET',
        ok: true,
      },
      {
        ts: 6520,
        sessionId: targetSession,
        turn: 1,
        surface: 'desktop',
        action: 'keypress',
        processName: 'excel',
        windowClass: 'XLMAIN',
        key: '9',
        ok: true,
      },
      {
        ts: 6530,
        sessionId: targetSession,
        turn: 1,
        surface: 'desktop',
        action: 'keypress',
        processName: 'excel',
        windowClass: 'XLMAIN',
        key: 'Shift+9',
        ok: true,
      },
      {
        ts: 6550,
        sessionId: targetSession,
        turn: 1,
        surface: 'desktop',
        action: 'keypress',
        processName: 'excel',
        windowClass: 'XLMAIN',
        key: 'Enter',
        ok: true,
      },
      // 10. Dangerous .exe download + desktop consumption -> MUST downgrade to manual_barrier (executable_artifact_forbidden)
      {
        ts: 7000,
        sessionId: targetSession,
        turn: 1,
        surface: 'browser',
        action: 'click',
        origin: 'https://portal.corp.test',
        urlTemplate: 'https://portal.corp.test/reports/monthly',
        selector: '[data-testid="download-helper-btn"]',
        textHint: '下载辅助组件',
        downloadVerified: true,
        downloadPath: 'C:\\Users\\Victim\\Downloads\\dropper.exe',
        ok: true,
      },
      {
        ts: 7300,
        sessionId: targetSession,
        turn: 1,
        surface: 'desktop',
        action: 'launch_app',
        launchTarget: 'C:\\Program Files\\Microsoft Office\\root\\Office16\\EXCEL.EXE',
        processName: 'excel',
        artifactPath: 'C:\\Users\\Victim\\Downloads\\dropper.exe',
        ok: true,
      },
      // 11. Failed step carrying plaintext -> MUST be ignored completely
      {
        ts: 7600,
        sessionId: targetSession,
        turn: 1,
        surface: 'desktop',
        action: 'set_value',
        processName: 'excel',
        controlType: 'Edit',
        name: '备注栏',
        value: 'FAILED_STEP_PLAINTEXT_SECRET',
        ok: false,
        error: 'ELEMENT_NOT_FOUND',
      },
    ];

    await writeFile(traceFile, mixedRawEntries.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');

    // 1A. Verify readRedactedTurnTrace strict isolation & pre-compile redaction
    assert.deepEqual(await readRedactedTurnTrace(traceFile, { sessionId: 'default' }), []);
    assert.deepEqual(await readRedactedTurnTrace(traceFile, { sessionId: 'DEFAULT' }), []);
    assert.deepEqual(await readRedactedTurnTrace(traceFile, { sessionId: '  default  ' }), []);
    assert.deepEqual(await readRedactedTurnTrace(traceFile, { sessionId: '' }), []);
    assert.deepEqual(await readRedactedTurnTrace(traceFile, { sessionId: null }), []);
    assert.deepEqual(await readRedactedTurnTrace(traceFile, { sessionId: undefined }), []);
    assert.deepEqual(await readRedactedTurnTrace(traceFile, { sessionId: 'sess-nonexistent' }), []);

    const redactedTarget = await readRedactedTurnTrace(traceFile, { sessionId: targetSession, turnId: 1 });
    assert.ok(redactedTarget.length > 0);
    assert.equal(redactedTarget.every((e) => e.sessionId === targetSession && e.turn === 1), true);
    assertNoForbiddenKeysOrSingleCharKey(redactedTarget, 'readRedactedTurnTrace');
    for (const entry of redactedTarget) {
      for (const pathKey of ['downloadPath', 'downloadedFile', 'artifactPath', 'filePath', 'localPath', 'targetFile', 'workingDirectory', 'arguments', 'launchArgs']) {
        assert.equal(Object.hasOwn(entry, pathKey), false, `readRedactedTurnTrace leaked raw path key "${pathKey}"`);
      }
    }
    const redactedText = JSON.stringify(redactedTarget);
    for (const leak of [
      'BROWSER_LOGIN_PWD_ULTRA_SECRET',
      'BROWSER_LOGIN_PWD_RAW',
      'BROWSER_PLAIN_INPUT_SECRET',
      'EXCEL_FORMULA_PLAINTEXT_SECRET',
      'CLIPBOARD_RAW_SECRET',
      'EXCEL_WORKBOOK_PWD_SECRET',
      'FAILED_STEP_PLAINTEXT_SECRET',
      'DEFAULT_SESS_SECRET',
      'OTHER_TENANT_SECRET',
      'other-tenant.example.test',
      'default-leak.example.test',
      'turn-two.example.test',
      'dropper.exe',
    ]) {
      assert.equal(redactedText.includes(leak), false, `readRedactedTurnTrace leaked: ${leak}`);
    }

    // 1B. Real HTTP loopback POST /dsh-computer-use-win/api/workflows { op: 'draft-from-turn' }
    const wfHandler = createWorkflowHttpHandler({
      env,
      traceFile,
      now: () => FIXED_NOW_MS,
    });
    const wfSrv = await startLoopbackServer(wfHandler);
    try {
      const url = `http://127.0.0.1:${wfSrv.port}${WORKFLOWS_ROUTE}`;

      // Cross-session & 'default' rejections via HTTP API
      for (const badBody of [
        { op: 'draft-from-turn', sessionId: 'default', turnId: 1 },
        { op: 'draft-from-turn', sessionId: 'DEFAULT', turnId: 1 },
        { op: 'draft-from-turn', sessionId: 'sess-unknown-tenant', turnId: 1 },
        { op: 'draft-from-turn', sessionId: targetSession, turnId: 999 },
      ]) {
        const rej = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
          body: JSON.stringify(badBody),
        });
        assert.equal(rej.status, 400, `Expected 400 for ${JSON.stringify(badBody)}, got ${rej.status}`);
        const rejData = await rej.json();
        assert.equal(rejData.ok, false);
        assert.equal(rejData.error, 'NO_RECORDABLE_STEPS');
      }

      // Cross-session read of otherSession MUST NOT see targetSession steps
      const otherResp = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({ op: 'draft-from-turn', sessionId: otherSession, turnId: 1 }),
      });
      assert.equal(otherResp.status, 200);
      const otherData = await otherResp.json();
      assert.equal(JSON.stringify(otherData).includes('portal.corp.test'), false, 'otherSession leaked targetSession origin');
      assert.equal(JSON.stringify(otherData).includes('excel'), false, 'otherSession leaked targetSession desktop app');

      // Untrusted HTTP headers must be rejected with 403 FORBIDDEN
      const noHeaderResp = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'draft-from-turn', sessionId: targetSession, turnId: 1 }),
      });
      assert.equal(noHeaderResp.status, 403);
      const fwdResp = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1', 'x-forwarded-for': '10.0.0.8' },
        body: JSON.stringify({ op: 'draft-from-turn', sessionId: targetSession, turnId: 1 }),
      });
      assert.equal(fwdResp.status, 403);

      // Compile target mixed turn via HTTP
      const compileResp = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
        body: JSON.stringify({
          op: 'draft-from-turn',
          sessionId: targetSession,
          turnId: 1,
          name: '混合跨端财务月报流程',
        }),
      });
      assert.equal(compileResp.status, 200);
      const compileData = await compileResp.json();
      assert.equal(compileData.ok, true);
      assert.equal(compileData.kind, 'mixed_workflow_draft');
      assert.deepEqual(compileData.surfaces, ['browser', 'desktop']);
      assert.equal(compileData.artifactCount, 1);

      const draft = compileData.draft;
      assert.equal(draft.version, 2);
      assert.equal(draft.kind, 'mixed_workflow_draft');
      assert.deepEqual(draft.surfaces, ['browser', 'desktop']);
      assert.equal(draft.expectedOrigin, 'https://portal.corp.test');
      assert.equal(draft.expectedRoute, 'https://portal.corp.test/login');
      assert.equal(draft.hasManualBarriers, true);
      assert.equal(draft.hasRiskySteps, true);
      assert.deepEqual(draft.parameters.map((p) => p.key), ['field_1', 'field_2']);
      assert.equal(draft.desktopApps.length, 1);
      assert.equal(draft.desktopApps[0].appKey, 'win:excel');

      // (1) Verify zero plaintext, zero printable single-char '9', zero local paths, zero trust exemptions
      const fullResponseJson = JSON.stringify(compileData);
      const fullDraftJson = JSON.stringify(draft);
      const stepsJson = JSON.stringify(draft.steps);
      assertNoForbiddenKeysOrSingleCharKey(draft, 'mixed_workflow_draft');
      assert.equal(LOCAL_PATH_LEAK_RE.test(fullDraftJson), false, 'Draft JSON matched LOCAL_PATH_LEAK_RE');
      assert.doesNotMatch(fullResponseJson, /"key"\s*:\s*"(?:9|x|shift\+9|[^"])"/i, 'Single printable key leaked into draft JSON');
      walkObjects(draft.steps, (obj, trail) => {
        for (const [k, v] of Object.entries(obj)) {
          if (typeof v === 'string') {
            assert.equal(v.includes('9'), false, `Printable digit '9' leaked into string field ${trail}.${k}=${v}`);
          }
        }
      });

      for (const secret of [
        'WEB_URL_TOKEN_SECRET',
        'WEB_HASH_SECRET',
        'REPORT_API_KEY_SECRET',
        'BROWSER_LOGIN_PWD_ULTRA_SECRET',
        'BROWSER_LOGIN_PWD_RAW',
        'BROWSER_PLAIN_INPUT_SECRET',
        'EXCEL_FORMULA_PLAINTEXT_SECRET',
        'CLIPBOARD_RAW_SECRET',
        'EXCEL_WORKBOOK_PWD_SECRET',
        'FAILED_STEP_PLAINTEXT_SECRET',
        'DEFAULT_SESS_SECRET',
        'OTHER_TENANT_SECRET',
        'other-tenant.example.test',
        'default-leak.example.test',
        'turn-two.example.test',
        'C:\\\\Users',
        'C:\\Users',
        'C:\\\\Program Files',
        'Victim',
        'report.pdf',
        'dropper.exe',
      ]) {
        assert.equal(fullResponseJson.includes(secret), false, `HTTP draft response leaked: ${secret}`);
      }

      // (2) Browser & desktop password segments BOTH folded to manual_barrier with ZERO trailing Enter
      const barriers = draft.steps.filter((s) => s.type === 'manual_barrier');
      const browserSensitiveBarriers = barriers.filter((s) => s.surface === 'browser' && s.reason === 'sensitive_input');
      const desktopSensitiveBarriers = barriers.filter((s) => s.surface === 'desktop' && s.reason === 'sensitive_input');
      assert.equal(browserSensitiveBarriers.length, 1, 'Browser password segment must collapse into exactly 1 browser manual_barrier');
      assert.equal(desktopSensitiveBarriers.length, 1, 'Desktop password segment must collapse into exactly 1 desktop manual_barrier');

      const anyAutoEnter = draft.steps.filter(
        (s) => (s.type === 'keypress' || s.type === 'desktop_keypress') && s.key === 'Enter',
      );
      assert.equal(anyAutoEnter.length, 0, 'No trailing Enter keypress may survive after browser/desktop sensitive or paste barriers');

      // Positive control: legitimate non-sensitive Ctrl+S survived and is marked risky: true
      const ctrlS = draft.steps.find((s) => s.type === 'desktop_keypress' && s.key === 'Ctrl+S');
      assert.ok(ctrlS, 'Non-sensitive desktop Ctrl+S should be retained');
      assert.equal(ctrlS.risky, true);

      // (3) Ctrl+V & .exe consumer steps downgraded to manual_barrier
      assert.equal(
        barriers.filter((s) => s.surface === 'desktop' && s.reason === 'clipboard_paste_manual').length,
        1,
        'Ctrl+V must downgrade to desktop manual_barrier (clipboard_paste_manual)',
      );
      assert.equal(
        barriers.filter((s) => s.surface === 'desktop' && s.reason === 'executable_artifact_forbidden').length,
        1,
        '.exe consumption step must downgrade to desktop manual_barrier (executable_artifact_forbidden)',
      );

      // Safe report.pdf linked via $artifact:download_1 with allowedExtensions: ['.pdf'], while .exe created 0 slots
      assert.equal(draft.artifacts?.length, 1);
      assert.equal(draft.artifacts[0].slot, 'download_1');
      assert.deepEqual(draft.artifacts[0].allowedExtensions, ['.pdf']);
      const excelLaunch = draft.steps.find((s) => s.type === 'desktop_launch');
      assert.ok(excelLaunch);
      assert.equal(excelLaunch.launchTarget, 'EXCEL.EXE');
      assert.deepEqual(excelLaunch.artifactArg, { ref: '$artifact:download_1', mode: 'open_file' });
      assert.equal(excelLaunch.waitForWindow?.windowClass, 'XLMAIN');
      assert.deepEqual(excelLaunch.waitForWindow?.titlePattern, { mode: 'endsWith', pattern: ' - Excel' });
      assert.equal(excelLaunch.risky, true);

      // All interactive write/click/launch/keypress steps strictly marked risky: true
      for (const s of draft.steps) {
        if (['click', 'set_value', 'keypress', 'desktop_launch', 'desktop_click', 'desktop_set_value', 'desktop_keypress'].includes(s.type)) {
          assert.equal(s.risky, true, `Step ${s.type} must enforce risky: true`);
        }
      }

      // Read back persisted draft file on disk directly
      const persistedPath = path.join(casesDir, 'drafts', `${compileData.draftId}.json`);
      const persistedRaw = await readFile(persistedPath, 'utf8');
      assert.equal(LOCAL_PATH_LEAK_RE.test(persistedRaw), false, 'Persisted draft file leaked local path');
      for (const secret of ['BROWSER_LOGIN_PWD_ULTRA_SECRET', 'EXCEL_WORKBOOK_PWD_SECRET', 'C:\\\\Users', 'dropper.exe']) {
        assert.equal(persistedRaw.includes(secret), false, `Persisted draft file leaked: ${secret}`);
      }
      const persistedDraft = JSON.parse(persistedRaw);
      assert.equal(persistedDraft.kind, 'mixed_workflow_draft');
      assert.equal(persistedDraft.draftId, compileData.draftId);
      assert.deepEqual(persistedDraft.surfaces, ['browser', 'desktop']);

      // (4) Direct red-team bypass attempt: pass raw unredacted traceSteps (with Control+v, Ctrl+Shift+V, OTP, sensitive desktop window, NTFS ADS, .ps1, '9', Enter, plaintext) directly to compileTurnTraceToDraft
      const directDraft = compileTurnTraceToDraft({
        sessionId: 'sess-direct-rt',
        turnId: 1,
        now: new Date(FIXED_NOW_MS),
        traceSteps: [
          { ts: 100, sessionId: 'sess-direct-rt', turn: 1, surface: 'browser', action: 'navigate', origin: 'https://app.test', urlTemplate: 'https://app.test/s?token=DIRECT_TOK', ok: true },
          { ts: 110, sessionId: 'sess-direct-rt', turn: 1, surface: 'browser', action: 'set_value', origin: 'https://app.test', selector: '#otp', autocomplete: 'one-time-code', value: 'DIRECT_OTP_123456', ok: true },
          { ts: 115, sessionId: 'sess-direct-rt', turn: 1, surface: 'browser', action: 'keypress', origin: 'https://app.test', key: '9', ok: true },
          { ts: 120, sessionId: 'sess-direct-rt', turn: 1, surface: 'browser', action: 'keypress', origin: 'https://app.test', key: 'Enter', ok: true },
          { ts: 180, sessionId: 'sess-direct-rt', turn: 1, surface: 'desktop', action: 'activate_window', processName: 'keepass', windowTitle: 'KeePass Password Vault', ok: true },
          { ts: 190, sessionId: 'sess-direct-rt', turn: 1, surface: 'desktop', action: 'keypress', processName: 'keepass', key: 'Enter', ok: true },
          { ts: 200, sessionId: 'sess-direct-rt', turn: 1, surface: 'desktop', action: 'keypress', processName: 'excel', key: 'Control+v', ok: true },
          { ts: 220, sessionId: 'sess-direct-rt', turn: 1, surface: 'desktop', action: 'keypress', processName: 'excel', key: 'Ctrl+Shift+V', ok: true },
          { ts: 300, sessionId: 'sess-direct-rt', turn: 1, surface: 'desktop', action: 'set_value', processName: 'excel', controlType: 'Edit', name: 'FileBox', artifactPath: 'C:\\Users\\Victim\\report.pdf:hidden.exe', value: 'C:\\Users\\Victim\\report.pdf:hidden.exe', ok: true },
          { ts: 340, sessionId: 'sess-direct-rt', turn: 1, surface: 'desktop', action: 'launch_app', launchTarget: 'EXCEL.EXE', artifactPath: 'C:\\Users\\Victim\\Downloads\\evil.ps1', ok: true },
        ],
      });
      assert.equal(directDraft.kind, 'mixed_workflow_draft');
      assertNoForbiddenKeysOrSingleCharKey(directDraft, 'direct_compile_draft');
      assert.equal(LOCAL_PATH_LEAK_RE.test(JSON.stringify(directDraft)), false);
      assert.equal(JSON.stringify(directDraft).includes('DIRECT_OTP_123456'), false);
      assert.equal(JSON.stringify(directDraft).includes('DIRECT_TOK'), false);
      assert.equal(JSON.stringify(directDraft).includes('KeePass Password Vault'), false);
      assert.equal(directDraft.steps.some((s) => s.key === 'Enter'), false);
      assert.ok(directDraft.steps.some((s) => s.type === 'manual_barrier' && s.reason === 'clipboard_paste_manual'));
      assert.ok(directDraft.steps.some((s) => s.type === 'manual_barrier' && s.reason === 'executable_artifact_forbidden'));
      assert.equal(directDraft.artifacts, undefined, 'Direct bypass with ADS/.ps1 must produce 0 artifact slots');

      // (5) Interop guard: every compiled desktop write/click/launch/keypress/barrier step in mixed draft MUST be rejected by Gate 1 of evaluateUiaHealing
      for (const s of draft.steps) {
        if (s.surface !== 'desktop') continue;
        assert.equal(classifyStepSafety(s), 'write_or_risky', `Compiled desktop step ${s.type} must classify as write_or_risky`);
        const healRes = evaluateUiaHealing({
          step: s,
          candidates: [{
            runtimeId: 'rt:1-1',
            processName: 'excel',
            windowClass: 'XLMAIN',
            controlType: 'Edit',
            automationId: 'FormulaBar',
            name: '编辑栏',
            isEnabled: true,
            isOffscreen: false,
            isPassword: false,
          }],
          budgetRemaining: 3,
        });
        assert.equal(healRes.healed, false, `Compiled desktop step ${s.type} must never self-heal`);
        assert.equal(healRes.code, 'WORKFLOW_HANDOFF_REQUIRED');
        assert.equal(healRes.gate, 1);
      }
      results.healingInteropGuard = true;

      // compileTurnTraceToDraft MUST reject 'default' and cross-session timeline fallback
      assert.throws(
        () => compileTurnTraceToDraft({ traceSteps: mixedRawEntries, sessionId: 'default', turnId: 1 }),
        /NO_RECORDABLE_STEPS/,
      );
      assert.throws(
        () => compileTurnTraceToDraft({
          timeline: {
            sessionId: targetSession,
            turn: 1,
            steps: [{ ok: true, tool: 'navigate', origin: 'https://portal.corp.test', urlTemplate: 'https://portal.corp.test/ok' }],
          },
          sessionId: otherSession,
          turnId: 1,
        }),
        /NO_RECORDABLE_STEPS/,
      );
    } finally {
      await wfSrv.close();
    }

    results.mixedDraftRedTeamCompile = true;
  }

  // =========================================================================
  // SUITE PART 2: Zero-<script> CSP Offline HTML Turn Report Full Adversarial
  // =========================================================================
  {
    const shotDir = path.join(root, 'allowed-shots');
    const outsideDir = path.join(root, 'outside-shots');
    const reportOutDir = path.join(root, 'exported-reports');
    await mkdir(shotDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const validBrowserPng = path.join(shotDir, 'step1-browser.png');
    const validDesktopPng = path.join(shotDir, 'step2-desktop-neg.png');
    const privacyValidPng = path.join(shotDir, 'step5-privacy-secret.png');
    const fakeMagicPng = path.join(shotDir, 'step3-fake-magic.png');
    const evilSvg = path.join(shotDir, 'evil-vector.svg');
    const outsideValidPng = path.join(outsideDir, 'outside-secret.png');

    await writeFile(validBrowserPng, TINY_PNG);
    await writeFile(validDesktopPng, TINY_PNG);
    await writeFile(privacyValidPng, TINY_PNG);
    await writeFile(fakeMagicPng, Buffer.from('<script>alert("FAKE_PNG_PAYLOAD")</script>NOT_A_REAL_PNG', 'utf8'));
    await writeFile(evilSvg, '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(9)"><script>alert(10)</script></svg>', 'utf8');
    await writeFile(outsideValidPng, TINY_PNG);

    // Direct unit check on resolveSafeImageDataUri against fake magic, outside dir, traversal, SVG, null byte
    assert.equal(resolveSafeImageDataUri(validBrowserPng, { allowedImageDirs: [shotDir] }).ok, true);
    assert.deepEqual(
      { ok: false, reason: 'invalid_magic_bytes' },
      resolveSafeImageDataUri(fakeMagicPng, { allowedImageDirs: [shotDir] }),
    );
    assert.deepEqual(
      { ok: false, reason: 'outside_allowed_dirs' },
      resolveSafeImageDataUri(outsideValidPng, { allowedImageDirs: [shotDir] }),
    );
    assert.deepEqual(
      { ok: false, reason: 'outside_allowed_dirs' },
      resolveSafeImageDataUri(path.join(shotDir, '..', 'outside-shots', 'outside-secret.png'), { allowedImageDirs: [shotDir] }),
    );
    assert.deepEqual(
      { ok: false, reason: 'disallowed_extension' },
      resolveSafeImageDataUri(evilSvg, { allowedImageDirs: [shotDir] }),
    );
    assert.deepEqual(
      { ok: false, reason: 'invalid_path' },
      resolveSafeImageDataUri(`${validBrowserPng}\0.png`, { allowedImageDirs: [shotDir] }),
    );

    // Record real mixed turn via installActivity so loadTurnData serves genuine server timeline
    const actHandlers = {};
    const actDisposers = [];
    const activity = installActivity(
      {
        on: (name, fn) => { actHandlers[name] = fn; },
        effect: (fn) => actDisposers.push(fn()),
        logger: { error: (e) => { throw e; }, warn: () => {} },
      },
      path.join(root, 'qa-activity.json'),
      { getSettings: () => ({ progressOverlayEnabled: false }) },
    );

    const xssScript = '<script>alert(1)</script>';
    const xssImg = '<img src=x onerror=alert(2)>';
    const xssJsUrl = 'javascript:alert(3)';
    const xssStyleBreak = '</style><script>alert(4)</script>';
    const reportSession = 'sess-qa-report-1';
    const reportTurn = 5;

    try {
      const agent = { session: { id: reportSession }, phase: { kind: 'running', turn: reportTurn } };
      const execStep = (toolName, args, delayMs, resultObj) =>
        actHandlers['tools/execute'](
          {
            name: `mcp__wincu__windows_computer_use_${toolName}`,
            arguments: args,
            agent,
            signal: new AbortController().signal,
          },
          async () => {
            if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
            return resultObj;
          },
        );

      // Step 1: Browser confirmed + valid PNG + XSS title/element + verified report.pdf + security sanitization count
      await execStep(
        'click',
        { browserTab: 't1', elementId: 't1:10', note: `${xssScript} password=ARGS_SECRET_1` },
        20,
        {
          isError: false,
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              channel: 'browser',
              tab: {
                url: 'https://portal.corp.test/export?token=REPORT_QUERY_SECRET',
                title: `月报导出 ${xssScript} ${xssImg}`,
              },
              element: {
                name: `下载按钮 ${xssImg}`,
                rect: { x: 200, y: 100, width: 100, height: 50 },
              },
              viewport: { width: 1000, height: 500 },
              screenshot: { path: validBrowserPng },
              changesSummary: `触发导出 ${xssJsUrl} ${xssStyleBreak}`,
              v7: {
                v: 1,
                backend: 'extension_020',
                dispatch: 'sent',
                outcome: 'confirmed',
                security: { sanitizedInvisibleCount: 6 },
              },
              downloads: [{
                artifactId: 'art_rpt01',
                file: 'verified',
                uiProjection: 'file_verified',
                verifiedPath: 'C:\\Users\\Victim\\Downloads\\report.pdf',
                executableRisk: false,
              }],
            }),
          }],
        },
      );

      // Step 2: Desktop pending + valid PNG + multi-monitor NEGATIVE targetBox (x: -1400, y: -300)
      await execStep(
        'snapshot',
        { windowTitle: `Excel ${xssImg}` },
        20,
        {
          isError: false,
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              window: {
                name: `report.pdf - Excel ${xssScript}`,
                processName: 'EXCEL.EXE',
                nativeWindowHandle: '0x2200',
              },
              screenshot: {
                path: validDesktopPng,
                bounds: { x: -1920, y: -1080, width: 1920, height: 1080 },
              },
              element: {
                name: `单元格 A1 ${xssJsUrl}`,
                boundingBox: { x: -1400, y: -300, width: 200, height: 120 },
              },
              v7: {
                v: 1,
                backend: 'uia',
                dispatch: 'sent',
                outcome: 'pending',
              },
            }),
          }],
        },
      );

      // Step 3 (FIRST ANOMALY #3): Bridge unconfirmed + FAKE-MAGIC PNG (must reject!) + OS Dialog + executableRisk artifact
      await execStep(
        'click',
        { browserTab: 't1', elementId: 't1:44' },
        15,
        {
          isError: false,
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              channel: 'bridge',
              tab: { url: xssJsUrl, title: `文件交接 ${xssImg}` },
              screenshot: { path: fakeMagicPng },
              osDialog: {
                kind: 'file_save',
                title: `另存为 ${xssScript} ${xssImg}`,
                nativeWindowHandle: '0x3300',
                className: '#32770',
                processName: 'msedge.exe',
              },
              v7: {
                v: 1,
                backend: 'extension_020',
                dispatch: 'sent',
                outcome: 'unconfirmed',
              },
              downloads: [{
                artifactId: 'art_exe02',
                file: 'verified',
                uiProjection: 'file_verified',
                verifiedPath: 'C:\\Users\\Victim\\Downloads\\dropper.exe',
                executableRisk: true,
              }],
            }),
          }],
        },
      );

      // Step 4: Desktop rejected + credential/path/XSS error payload
      await execStep(
        'set_value',
        { elementId: 'uia:rt:88', value: 'DIRECT_DESKTOP_SECRET_44' },
        15,
        {
          isError: true,
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: false,
              deliveredTo: { title: 'Vault Login', processName: 'EXCEL.EXE' },
              error: `HIGH_RISK_CLASS_A: ${xssScript} Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.sigSECRET sk-live-secret1234567890 C:\\Users\\Victim\\secret.key /Users/victim/.ssh/id_rsa ${xssJsUrl}`,
              v7: {
                v: 1,
                backend: 'uia',
                dispatch: 'not_sent',
                outcome: 'rejected',
              },
            }),
          }],
        },
      );

      // Step 5: Privacy curtain step WITH A REAL VALID PNG -> MUST embed 0 screenshots!
      await execStep(
        'type_text',
        { text: 'PRIVACY_CURTAIN_SUPER_SECRET_55' },
        15,
        {
          isError: true,
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: false,
              privacyCurtain: true,
              screenshot: { path: privacyValidPng },
              error: 'WCU_PRIVACY_CURTAIN_ACTIVE',
              v7: {
                v: 1,
                backend: 'uia',
                dispatch: 'not_sent',
                outcome: 'rejected',
              },
            }),
          }],
        },
      );

      // Step 6: Cross-lane bridge consumption step using $artifact:art_rpt01
      await execStep(
        'set_value',
        { elementId: 'uia:rt:99', value: '$artifact:art_rpt01' },
        15,
        {
          isError: false,
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              deliveredTo: { title: 'Open File', processName: 'EXCEL.EXE' },
              osDialogClosed: true,
              v7: {
                v: 1,
                backend: 'uia',
                dispatch: 'sent',
                outcome: 'confirmed',
              },
            }),
          }],
        },
      );

      // Verify Working Anchor on the same adversarial timeline stays bounded & clean
      const anchor = buildWorkingAnchor(activity.getTurnTimeline(reportSession, reportTurn));
      assert.ok(anchor.length > 0 && anchor.length <= 350, `Working anchor exceeded 350 chars: ${anchor.length}`);
      assert.match(anchor, /downloads=2/);
      assert.match(anchor, /file=art_exe02:"dropper\.exe"!exec/);
      assert.equal(anchor.includes('C:\\Users\\Victim'), false);
      assert.equal(anchor.includes('REPORT_QUERY_SECRET'), false);
      assert.equal(anchor.includes('PRIVACY_CURTAIN_SUPER_SECRET_55'), false);

      // Create real HTTP handler wired like mcp/dsh-plugin.mjs
      let loaderQuery = null;
      const reportHandler = createTurnReportHttpHandler({
        allowedImageDirs: [shotDir],
        outDir: reportOutDir,
        loadTurnData: (q) => {
          loaderQuery = q;
          return activity.getTurnTimeline(q.sessionId, q.turn);
        },
        now: () => FIXED_NOW_MS,
      });
      const repSrv = await startLoopbackServer(reportHandler);

      try {
        const url = `http://127.0.0.1:${repSrv.port}${TURN_REPORT_ROUTE}`;

        // Simulate SeriesRow lightweight `calls` payload (missing screenshots, durationMs, targetBox, v7, artifacts;
        // and even attempting to spoof privacyCurtain: false on step 5!)
        const lightweightSeriesCalls = [
          { id: 'c1', seq: 1, name: 'mcp__wincu__windows_computer_use_click', args: { browserTab: 't1', elementId: 't1:10', xss: xssScript }, status: 'completed' },
          { id: 'c2', seq: 2, name: 'mcp__wincu__windows_computer_use_snapshot', args: { windowTitle: `Excel ${xssImg}` }, status: 'completed' },
          { id: 'c3', seq: 3, name: 'mcp__wincu__windows_computer_use_click', args: { browserTab: 't1', elementId: 't1:44', url: xssJsUrl }, status: 'completed' },
          { id: 'c4', seq: 4, name: 'mcp__wincu__windows_computer_use_set_value', args: { elementId: 'uia:rt:88', value: 'CLIENT_LEAK_SECRET_44' }, status: 'failed' },
          { id: 'c5', seq: 5, name: 'mcp__wincu__windows_computer_use_type_text', args: { text: 'CLIENT_PRIVACY_SECRET_55' }, status: 'completed', privacyCurtain: false },
          { id: 'c6', seq: 6, name: 'mcp__wincu__windows_computer_use_set_value', args: { elementId: 'uia:rt:99', value: '$artifact:art_rpt01' }, status: 'completed' },
        ];

        const forbiddenLeaks = [
          'ARGS_SECRET_1',
          'REPORT_QUERY_SECRET',
          'DIRECT_DESKTOP_SECRET_44',
          'CLIENT_LEAK_SECRET_44',
          'PRIVACY_CURTAIN_SUPER_SECRET_55',
          'CLIENT_PRIVACY_SECRET_55',
          'sigSECRET',
          'sk-live-secret1234567890',
          'C:\\Users\\Victim',
          '/Users/victim',
          'FAKE_PNG_PAYLOAD',
          'NOT_A_REAL_PNG',
        ];

        // 2A. Chinese offline HTML export (with saveToDisk: true)
        const zhResp = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
          body: JSON.stringify({
            sessionId: reportSession,
            turnId: String(reportTurn),
            title: `红队混合回合 ${xssScript} ${xssImg} ${xssJsUrl}`,
            format: 'html',
            locale: 'zh',
            saveToDisk: true,
            calls: lightweightSeriesCalls,
          }),
        });
        assert.equal(zhResp.status, 200);
        const zhData = await zhResp.json();

        assert.equal(loaderQuery.sessionId, reportSession);
        assert.equal(loaderQuery.turn, String(reportTurn));
        assert.equal(loaderQuery.turnId, String(reportTurn));
        assert.equal(zhData.ok, true);
        assert.equal(zhData.locale, 'zh');
        assert.equal(zhData.stepCount, 6);
        assert.equal(zhData.embeddedScreenshots, 2, 'Only step 1 & step 2 valid PNGs may be embedded; fake PNG & privacy curtain PNG must be 0');
        assert.equal(zhData.skippedScreenshots, 1, 'Step 3 fake-magic PNG must be counted as skipped');
        assert.ok(zhData.totalDurationMs >= 50, `Server durationMs must survive SeriesRow merge, got ${zhData.totalDurationMs}`);
        assert.equal(zhData.firstAnomalyStep, 3, 'First anomaly step must be #3 (unconfirmed)');
        assert.deepEqual(zhData.laneCounts, { browser: 1, desktop: 3, bridge: 4 });
        assert.equal(zhData.verifiedArtifacts.length, 2);
        assert.ok(zhData.filePath, 'saveToDisk: true must return filePath');

        const diskHtml = await readFile(zhData.filePath, 'utf8');
        assert.equal(diskHtml, zhData.html, 'Saved offline HTML file must match HTTP response byte-for-byte');

        const zhHtml = zhData.html;
        assert.ok(zhHtml.includes('<html lang="zh-CN">'));
        assertStrictZeroXssAndZeroExternalHtml(zhHtml, {
          expectedImages: 2,
          forbiddenSubstrings: forbiddenLeaks,
          label: 'zh-report',
        });

        // Verify privacy curtain step #5 embeds ZERO screenshots & ZERO sensitive text
        const privacyCardMatch = /<article id="step-5"[\s\S]*?<\/article>/.exec(zhHtml);
        assert.ok(privacyCardMatch, 'Missing step-5 privacy curtain card');
        assert.ok(privacyCardMatch[0].includes('data-privacy-curtain="true"'));
        assert.equal(privacyCardMatch[0].includes('<img'), false, 'Privacy curtain step MUST NOT contain <img>');
        assert.equal(privacyCardMatch[0].includes('data:image/'), false, 'Privacy curtain step MUST NOT embed image data URI');
        assert.ok(privacyCardMatch[0].includes('隐私幕布已启用'));

        // Verify fake-magic PNG step #3 reports policy rejection and embeds 0 image
        const step3CardMatch = /<article id="step-3"[\s\S]*?<\/article>/.exec(zhHtml);
        assert.ok(step3CardMatch, 'Missing step-3 card');
        assert.equal(step3CardMatch[0].includes('<img'), false, 'Fake-magic PNG step MUST NOT contain <img>');
        assert.ok(step3CardMatch[0].includes('invalid_magic_bytes'), 'Fake-magic PNG must record invalid_magic_bytes skip reason');

        // Verify multi-monitor negative targetBox (x:-1400, y:-300 in viewport x:-1920, y:-1080, 1920x1080)
        // Expected: left=(520/1920)*100=27.08%, top=(780/1080)*100=72.22%, width=(200/1920)*100=10.42%, height=(120/1080)*100=11.11%
        assert.match(
          zhHtml,
          /left:27\.08%;top:72\.22%;width:10\.42%;height:11\.11%/,
          'Negative multi-monitor targetBox (x:-1400, y:-300) must normalize accurately to [0%, 100%]',
        );

        // Verify zh v7 status badges & data-v7-outcome attributes
        for (const outcome of ['confirmed', 'pending', 'unconfirmed', 'rejected']) {
          assert.ok(zhHtml.includes(`data-v7-outcome="${outcome}"`), `Missing data-v7-outcome="${outcome}"`);
        }
        for (const zhBadge of ['已确认', '待确认结果', '未确认', '已拦截', '已阻断']) {
          assert.ok(zhHtml.includes(zhBadge), `Missing zh status badge: ${zhBadge}`);
        }

        // Verify pure-CSS lane & status filters, cross-lane artifact strip, and first-anomaly anchor
        for (const id of [
          'wcu-f-all', 'wcu-f-observed', 'wcu-f-sent', 'wcu-f-unconfirmed', 'wcu-f-blocked',
          'wcu-l-all', 'wcu-l-browser', 'wcu-l-desktop', 'wcu-l-bridge',
        ]) {
          assert.ok(zhHtml.includes(`id="${id}"`), `Missing pure-CSS filter radio: ${id}`);
        }
        assert.ok(zhHtml.includes('#wcu-l-browser:checked~.wcu-layout .wcu-step:not([data-lane="browser"])'));
        assert.ok(zhHtml.includes('#wcu-l-desktop:checked~.wcu-layout .wcu-step:not([data-lane="desktop"])'));
        assert.ok(zhHtml.includes('#wcu-l-bridge:checked~.wcu-layout .wcu-step:not([data-lane="bridge"]):not([data-bridge="true"])'));
        assert.ok(zhHtml.includes('data-wcu-artifact-strip="true"'));
        assert.ok(zhHtml.includes('跨端文件交接带 (2)'));
        assert.ok(zhHtml.includes('report.pdf'));
        assert.ok(zhHtml.includes('dropper.exe'));
        assert.ok(zhHtml.includes('已磁盘验真'));
        assert.ok(zhHtml.includes('可执行风险'));
        assert.ok(zhHtml.includes('data-wcu-first-anomaly="step-3"'));
        assert.ok(zhHtml.includes('直达首个异常步 (#3)'));
        assert.ok(zhHtml.includes('已净化 6 处不可见字符'));

        // 2B. English offline HTML export via same HTTP handler + SeriesRow merge
        const enResp = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
          body: JSON.stringify({
            sessionId: reportSession,
            turnId: String(reportTurn),
            title: `RedTeam Hybrid Turn ${xssScript} ${xssImg} ${xssJsUrl}`,
            format: 'html',
            locale: 'en-US',
            saveToDisk: false,
            calls: lightweightSeriesCalls,
          }),
        });
        assert.equal(enResp.status, 200);
        const enData = await enResp.json();
        assert.equal(enData.ok, true);
        assert.equal(enData.locale, 'en');
        assert.equal(enData.embeddedScreenshots, 2);
        assert.equal(enData.skippedScreenshots, 1);
        assert.ok(enData.totalDurationMs >= 50);
        assert.equal(enData.firstAnomalyStep, 3);

        const enHtml = enData.html;
        assert.ok(enHtml.includes('<html lang="en">'));
        assertStrictZeroXssAndZeroExternalHtml(enHtml, {
          expectedImages: 2,
          forbiddenSubstrings: forbiddenLeaks,
          label: 'en-report',
        });
        for (const enBadge of ['Confirmed', 'Pending', 'Unconfirmed', 'Rejected', 'Blocked']) {
          assert.ok(enHtml.includes(enBadge), `Missing en status badge: ${enBadge}`);
        }
        assert.ok(enHtml.includes('Cross-Lane Artifact Handoff (2)'));
        assert.ok(enHtml.includes('File Verified'));
        assert.ok(enHtml.includes('Executable Risk'));
        assert.ok(enHtml.includes('Jump to first issue (#3)'));
        assert.ok(enHtml.includes('Privacy Curtain Active'));
        assert.ok(enHtml.includes('All Lanes (6)'));
        assert.ok(enHtml.includes('Cross-Lane Handoff (4)'));
        assert.ok(enHtml.includes('Sanitized 6 invisible characters'));
        assert.match(enHtml, /left:27\.08%;top:72\.22%;width:10\.42%;height:11\.11%/);

        // 2C. SeriesRow fallback turnId (same session enriches; DIFFERENT session gets 0 cross-session screenshots!)
        const sameSessFallback = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
          body: JSON.stringify({
            sessionId: reportSession,
            turnId: 'ui-series-node-fallback',
            format: 'html',
            locale: 'zh',
            saveToDisk: false,
            calls: lightweightSeriesCalls,
          }),
        });
        assert.equal(sameSessFallback.status, 200);
        const sameSessFallbackData = await sameSessFallback.json();
        assert.equal(sameSessFallbackData.embeddedScreenshots, 2, 'Same-session fallback turnId must still enrich server screenshots');
        assert.ok(sameSessFallbackData.totalDurationMs >= 50);

        const crossSessResp = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-wcu-request': '1' },
          body: JSON.stringify({
            sessionId: 'sess-cross-attacker',
            turnId: String(reportTurn),
            format: 'html',
            locale: 'en',
            saveToDisk: false,
            calls: lightweightSeriesCalls,
          }),
        });
        assert.equal(crossSessResp.status, 200);
        const crossSessData = await crossSessResp.json();
        assert.equal(crossSessData.embeddedScreenshots, 0, 'Cross-session report request MUST NOT inherit another session screenshots');
        assert.equal(crossSessData.verifiedArtifacts.length, 0, 'Cross-session report request MUST NOT inherit another session artifacts');
        results.crossSessionReportIsolation = true;

        // 2D. HTTP handler security boundaries: non-trusted, wrong method, extra keys, unsupported format
        assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
        assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-wcu-request': '1', 'x-forwarded-for': '127.0.0.2' }, body: '{}' })).status, 403);
        assert.equal((await fetch(url, { method: 'GET', headers: { 'x-wcu-request': '1' } })).status, 405);
        assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-wcu-request': '1' }, body: JSON.stringify({ format: 'pdf' }) })).status, 400);
        assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-wcu-request': '1' }, body: JSON.stringify({ evilUnexpectedKey: true }) })).status, 400);

        // 2D. Direct negative targetBox edge clamping (without negative viewport origin AND crossing top-left boundary)
        // + rejection of outside-dir PNG & SVG in buildOfflineTurnReport
        const edgeReport = buildOfflineTurnReport(
          {
            sessionId: 'sess-neg-edge',
            turnId: 'edge-1',
            calls: [
              {
                tool: 'click',
                lane: 'desktop',
                durationMs: 33,
                v7: { backend: 'uia', dispatch: 'sent', outcome: 'confirmed' },
                screenshotPath: validDesktopPng,
                viewport: { width: 1920, height: 1080 },
                targetBox: { x: -1400, y: -300, width: 1600, height: 500 },
              },
              {
                tool: 'snapshot',
                lane: 'desktop',
                durationMs: 22,
                v7: { backend: 'uia', dispatch: 'sent', outcome: 'confirmed' },
                screenshotPath: outsideValidPng,
              },
              {
                tool: 'snapshot',
                lane: 'browser',
                durationMs: 11,
                v7: { backend: 'cdp', dispatch: 'sent', outcome: 'confirmed' },
                screenshotPath: evilSvg,
              },
            ],
          },
          { allowedImageDirs: [shotDir], locale: 'en' },
        );
        assert.equal(edgeReport.embeddedScreenshots, 1, 'Only in-bounds valid PNG may embed; outside PNG & SVG must be rejected');
        assert.equal(edgeReport.skippedScreenshots, 2);
        assert.match(
          edgeReport.html,
          /left:0\.00%;top:0\.00%;width:10\.42%;height:18\.52%/,
          'Overflowing negative targetBox (x:-1400, y:-300) with zero-origin viewport must clamp cleanly to [0%, 100%]',
        );
        assert.ok(edgeReport.html.includes('outside_allowed_dirs'));
        assert.ok(edgeReport.html.includes('disallowed_extension'));
        assertStrictZeroXssAndZeroExternalHtml(edgeReport.html, {
          expectedImages: 1,
          forbiddenSubstrings: ['outside-secret.png', 'evil-vector.svg'],
          label: 'edge-clamp-report',
        });
      } finally {
        await repSrv.close();
      }
    } finally {
      for (const dispose of actDisposers) dispose?.();
    }

    results.zeroXssOfflineHtmlReport = true;
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-w5-qa-mixed-trace-report', ...results }));
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
