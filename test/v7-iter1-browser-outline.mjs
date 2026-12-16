// Iteration 1 regression tests for mcp/browser-outline.mjs:
//   1. LayoutTableCell >160-char truncation swallowing child StaticText paragraphs
//   2. Icon-font-only context labels filtered in findContextLabelForIndex
//   3. Protecting in-viewport <main> primary heading ahead of offscreen <pre> blocks & demoting empty status nodes
//   4. Updated concise scroll_until hint (containerElementId + stopAtBottom: true without requiring find)
// Zero third-party dependencies; deterministic unit tests.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  budgetBrowserOutline,
  buildCoverageMeta,
  buildOutline,
  isIconFontOnlyName,
  nodeLine,
} from '../mcp/browser-outline.mjs';
import { bytesOf, spill } from '../mcp/observation-budget.mjs';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// ============================================================================
// 1. LayoutTableCell >160-char Truncation & Child StaticText Paragraphs
// ============================================================================

test('Fix 1a: realistic HIT Coremail LayoutTableCell (>160 chars) preserves all child paragraphs without duplicate prefix noise while short cells stay compact', () => {
  const p1 = '尊敬的各位老师、同学：欢迎参加哈尔滨工业大学2026年冬季智能结构与系统研讨会，会议将于12月20日上午9:00在活动中心301报告厅正式召开，请提前15分钟到场签到并携带校园卡。';
  const p2 = '第二部分议程安排：上午主旨报告由土木与智能感知团队主讲非线性动力学仿真与监测预警，下午分为三个平行专题论坛讨论实验复现、数据基准与工程应用。';
  const p3 = '请于12月18日17:00前完成在线回执，本次参会确认验证码为 HIT-2026-8841，如有日程调整或材料提交问题，请直接回复本邮件联系会务组秘书处。';
  const fullAggregatedBody = `${p1} ${p2} ${p3}`;
  assert.ok(fullAggregatedBody.length > 220, 'fixture body must exceed 160-char clip limit');

  const shortSender = '发件人：教务处通知 <jwc@hit.edu.cn>';
  const shortSubject = '主题：2026年冬季智能结构与系统研讨会通知';
  assert.ok(shortSender.length <= 160 && shortSubject.length <= 160);

  const nodes = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: '哈工大电子邮件系统 - 读信' }, childIds: ['tbl'] },
    { nodeId: 'tbl', role: { value: 'LayoutTable' }, childIds: ['r-sender', 'r-subject', 'r-body'] },

    // Short metadata LayoutTableCells (<=160 chars) -> must stay compact on a single line each
    { nodeId: 'r-sender', role: { value: 'LayoutTableRow' }, childIds: ['c-sender'] },
    { nodeId: 'c-sender', backendDOMNodeId: 10, role: { value: 'LayoutTableCell' }, name: { value: shortSender }, childIds: ['t-sender'] },
    { nodeId: 't-sender', role: { value: 'StaticText' }, name: { value: shortSender } },

    { nodeId: 'r-subject', role: { value: 'LayoutTableRow' }, childIds: ['c-subject'] },
    { nodeId: 'c-subject', backendDOMNodeId: 11, role: { value: 'LayoutTableCell' }, name: { value: shortSubject }, childIds: ['t-subject'] },
    { nodeId: 't-subject', role: { value: 'StaticText' }, name: { value: shortSubject } },

    // Long webmail body LayoutTableCell (>160 chars) aggregating all child paragraphs
    { nodeId: 'r-body', role: { value: 'LayoutTableRow' }, childIds: ['c-body'] },
    {
      nodeId: 'c-body',
      backendDOMNodeId: 12,
      role: { value: 'LayoutTableCell' },
      name: { value: `${fullAggregatedBody} 在线报名入口` },
      childIds: ['p-1', 'p-2', 'p-3', 'p-link'],
    },
    { nodeId: 'p-1', role: { value: 'paragraph' }, childIds: ['st-1'] },
    { nodeId: 'st-1', role: { value: 'StaticText' }, name: { value: p1 } },
    { nodeId: 'p-2', role: { value: 'paragraph' }, childIds: ['st-2'] },
    { nodeId: 'st-2', role: { value: 'StaticText' }, name: { value: p2 } },
    { nodeId: 'p-3', role: { value: 'paragraph' }, childIds: ['st-3'] },
    { nodeId: 'st-3', role: { value: 'StaticText' }, name: { value: p3 } },
    { nodeId: 'p-link', role: { value: 'paragraph' }, childIds: ['lnk-1'] },
    { nodeId: 'lnk-1', backendDOMNodeId: 13, role: { value: 'link' }, name: { value: '在线报名入口' }, childIds: ['lnk-1-t'] },
    { nodeId: 'lnk-1-t', role: { value: 'StaticText' }, name: { value: '在线报名入口' } },
  ];

  const outline = buildOutline(nodes, b => (b ? `t1:${b}` : ''), 200);
  const rendered = outline.allLines.map(l => l.text).join('\n');

  // Short LayoutTableCells stay compact (emitted once, child StaticText deduplicated)
  assert.equal(
    outline.allLines.filter(l => l.text.includes('教务处通知')).length,
    1,
    `short sender LayoutTableCell should remain compact (1 line), got:\n${rendered}`,
  );
  assert.equal(
    outline.allLines.filter(l => l.text.includes('研讨会通知')).length,
    1,
    `short subject LayoutTableCell should remain compact (1 line), got:\n${rendered}`,
  );

  // Long LayoutTableCell is treated as transparent container: no truncated LayoutTableCell prefix line
  assert.ok(
    !outline.allLines.some(l => l.role === 'LayoutTableCell' && l.text.includes('尊敬的各位老师')),
    `long LayoutTableCell should not emit a duplicate truncated prefix line, got:\n${rendered}`,
  );

  // All 3 child paragraphs (including post-160-char body & confirmation code) + link are intact
  assert.ok(rendered.includes('活动中心301报告厅'), `paragraph 1 missing:\n${rendered}`);
  assert.ok(rendered.includes('非线性动力学仿真与监测预警'), `paragraph 2 missing:\n${rendered}`);
  assert.ok(rendered.includes('HIT-2026-8841'), `paragraph 3 confirmation code missing:\n${rendered}`);
  assert.ok(rendered.includes('会务组秘书处'), `paragraph 3 tail missing:\n${rendered}`);
  assert.ok(
    outline.allLines.some(l => l.id === 't1:13' && l.text === 'link "在线报名入口"'),
    `embedded link must remain intact without duplicate StaticText:\n${rendered}`,
  );
  assert.equal(
    outline.allLines.filter(l => l.text.includes('在线报名入口')).length,
    1,
    'embedded link StaticText must still deduplicate against its link parent',
  );
});

test('Fix 1b: <br>-separated long LayoutTableCell, childless long LayoutTableCell, and non-transparent long container fallback all preserve text', () => {
  const seg1 = 'Segment 1: Please review the quarterly budget reconciliation workbook uploaded to the shared drive before noon tomorrow for sign-off.';
  const seg2 = 'Segment 2: Confirm travel reimbursements for lab equipment calibration and attach stamped receipts to voucher code VCH-9042.';
  const seg3 = 'Segment 3: Final approval window closes Friday 18:00 CST; contact finance-ops@example.edu for escalations.';
  const combined = `${seg1} ${seg2} ${seg3}`;
  assert.ok(combined.length > 300);

  const nodes = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Mail View' }, childIds: ['br-cell', 'leaf-cell', 'scroll-cell'] },

    // (i) Long LayoutTableCell using <br> (LineBreak) without <p> wrappers
    {
      nodeId: 'br-cell',
      backendDOMNodeId: 20,
      role: { value: 'LayoutTableCell' },
      name: { value: combined },
      childIds: ['br-1', 'lb-1', 'br-2', 'lb-2', 'br-3'],
    },
    { nodeId: 'br-1', role: { value: 'StaticText' }, name: { value: seg1 } },
    { nodeId: 'lb-1', role: { value: 'LineBreak' } },
    { nodeId: 'br-2', role: { value: 'StaticText' }, name: { value: seg2 } },
    { nodeId: 'lb-2', role: { value: 'LineBreak' } },
    { nodeId: 'br-3', role: { value: 'StaticText' }, name: { value: seg3 } },

    // (ii) Long LayoutTableCell with NO child StaticText (aria-label only) -> must NOT disappear
    {
      nodeId: 'leaf-cell',
      backendDOMNodeId: 21,
      role: { value: 'LayoutTableCell' },
      name: { value: 'LEAF_ONLY_LONG_CELL_TEXT ' + 'A'.repeat(180) },
      childIds: [],
    },

    // (iii) Long non-transparent container (scrollable LayoutTableCell) -> flush() compares against clipped parent text
    {
      nodeId: 'scroll-cell',
      backendDOMNodeId: 22,
      role: { value: 'LayoutTableCell' },
      name: { value: combined },
      scrollInfo: { scrollTop: 0, scrollHeight: 800, clientHeight: 200 },
      childIds: ['sc-p1', 'sc-p2', 'sc-p3'],
    },
    { nodeId: 'sc-p1', role: { value: 'paragraph' }, childIds: ['sc-t1'] },
    { nodeId: 'sc-t1', role: { value: 'StaticText' }, name: { value: seg1 } },
    { nodeId: 'sc-p2', role: { value: 'paragraph' }, childIds: ['sc-t2'] },
    { nodeId: 'sc-t2', role: { value: 'StaticText' }, name: { value: seg2 } },
    { nodeId: 'sc-p3', role: { value: 'paragraph' }, childIds: ['sc-t3'] },
    { nodeId: 'sc-t3', role: { value: 'StaticText' }, name: { value: seg3 } },
  ];

  const outline = buildOutline(nodes, b => (b ? `t1:${b}` : ''), 200);
  const rendered = outline.allLines.map(l => l.text).join('\n');

  // (i) All 3 <br>-separated segments preserved
  assert.ok(rendered.includes('VCH-9042'), `<br>-separated segment 2 missing:\n${rendered}`);
  assert.ok(rendered.includes('finance-ops@example.edu'), `<br>-separated segment 3 missing:\n${rendered}`);

  // (ii) Childless long LayoutTableCell preserved
  assert.ok(
    outline.allLines.some(l => l.id === 't1:21' && l.text.includes('LEAF_ONLY_LONG_CELL_TEXT')),
    `childless long LayoutTableCell must remain emitted:\n${rendered}`,
  );

  // (iii) Scrollable long LayoutTableCell emits container AND preserves post-160-char child paragraphs
  const scrollCellIdx = outline.allLines.findIndex(l => l.id === 't1:22');
  assert.ok(scrollCellIdx >= 0, 'scrollable LayoutTableCell container should be preserved');
  assert.ok(outline.allLines[scrollCellIdx].text.includes('scroll 0%'));
  const scrollChildrenText = outline.allLines
    .filter(l => l.parentIndex === scrollCellIdx)
    .map(l => l.text)
    .join('\n');
  assert.ok(scrollChildrenText.includes('VCH-9042'), `scrollable cell post-160 segment 2 swallowed:\n${scrollChildrenText}`);
  assert.ok(scrollChildrenText.includes('finance-ops@example.edu'), `scrollable cell post-160 segment 3 swallowed:\n${scrollChildrenText}`);
});

// ============================================================================
// 2. Icon-Font-Only Context Labels Filtered in findContextLabelForIndex
// ============================================================================

test('Fix 2: findContextLabelForIndex filters PUA icon-font-only candidates so Prev/Next webmail links never get bogus row/near icon hints', () => {
  assert.equal(isIconFontOnlyName('\ue633'), true);
  assert.equal(isIconFontOnlyName(' \ue633\ue65d '), true);
  assert.equal(isIconFontOnlyName('\ue633 下一封'), false);
  assert.equal(isIconFontOnlyName('下一封'), false);

  const nodes = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Coremail Inbox' }, childIds: ['row-icon-only', 'row-icon-then-text', 'toolbar-top', 'toolbar-bottom', 'near-box'] },

    // Case A: Row with ONLY an icon-font StaticText sibling ("\ue633") + unnamed/icon Prev/Next links
    { nodeId: 'row-icon-only', role: { value: 'row' }, childIds: ['r1-glyph', 'r1-prev', 'r1-next'] },
    { nodeId: 'r1-glyph', role: { value: 'StaticText' }, name: { value: '\ue633' } },
    { nodeId: 'r1-prev', backendDOMNodeId: 101, role: { value: 'link' }, name: { value: '\ue634' } },
    { nodeId: 'r1-next', backendDOMNodeId: 102, role: { value: 'link' }, name: { value: '\ue65d' }, description: { value: '下一封' } },

    // Case B: Row where first cell is icon-font "\ue633" and second cell is real email subject
    { nodeId: 'row-icon-then-text', role: { value: 'row' }, childIds: ['r2-c1', 'r2-c2', 'r2-act'] },
    { nodeId: 'r2-c1', role: { value: 'cell' }, name: { value: '\ue633' } },
    { nodeId: 'r2-c2', role: { value: 'cell' }, name: { value: '关于期中答辩安排的通知' } },
    { nodeId: 'r2-act', backendDOMNodeId: 103, role: { value: 'button' }, name: { value: '' } },

    // Case C: Duplicate "下一封" links in two toolbars preceded by distinct icon glyphs "\ue633" / "\ue635"
    { nodeId: 'toolbar-top', role: { value: 'row' }, childIds: ['tb1-glyph', 'tb1-next'] },
    { nodeId: 'tb1-glyph', role: { value: 'StaticText' }, name: { value: '\ue633' } },
    { nodeId: 'tb1-next', backendDOMNodeId: 104, role: { value: 'link' }, name: { value: '下一封' } },

    { nodeId: 'toolbar-bottom', role: { value: 'row' }, childIds: ['tb2-glyph', 'tb2-next'] },
    { nodeId: 'tb2-glyph', role: { value: 'StaticText' }, name: { value: '\ue635' } },
    { nodeId: 'tb2-next', backendDOMNodeId: 105, role: { value: 'link' }, name: { value: '下一封' } },

    // Case D: Fallback preceding siblings: real heading -> icon-font StaticText -> unnamed button
    { nodeId: 'near-box', role: { value: 'region' }, name: { value: 'Actions' }, childIds: ['nb-h', 'nb-glyph', 'nb-btn'] },
    { nodeId: 'nb-h', role: { value: 'heading' }, name: { value: '邮件操作' } },
    { nodeId: 'nb-glyph', role: { value: 'StaticText' }, name: { value: '\ue633' } },
    { nodeId: 'nb-btn', backendDOMNodeId: 106, role: { value: 'button' }, name: { value: '\ue636' } },
  ];

  const outline = buildOutline(nodes, b => (b ? `t1:${b}` : ''), 200);
  const byId = new Map(outline.allLines.filter(l => l.id).map(l => [l.id, l.text]));

  // Case A: icon-only Prev link must NOT get hint="row:\ue633"; Next link keeps its own desc hint
  assert.ok(!byId.get('t1:101').includes('hint='), `icon-only row sibling must not create bogus hint, got: ${byId.get('t1:101')}`);
  assert.equal(byId.get('t1:102'), 'link "\ue65d" hint="desc:下一封"');

  // Case B: skips icon cell "\ue633" and picks real subject cell
  assert.equal(byId.get('t1:103'), 'button hint="row:关于期中答辩安排的通知"');

  // Case C: duplicate "下一封" links must NOT get bogus hint="row:\ue633" or hint="row:\ue635"
  assert.ok(!byId.get('t1:104').includes('\ue633'), `duplicate link must not get icon hint, got: ${byId.get('t1:104')}`);
  assert.ok(!byId.get('t1:105').includes('\ue635'), `duplicate link must not get icon hint, got: ${byId.get('t1:105')}`);

  // Case D: fallback skips preceding "\ue633" StaticText and finds real heading "邮件操作"
  assert.equal(byId.get('t1:106'), 'button "\ue636" hint="near:邮件操作"');

  // Own hint sanitizer also rejects icon-font-only title/description values
  const bogusTitleLine = nodeLine({
    role: { value: 'link' },
    name: { value: '\ue633' },
    title: '\ue634',
    description: { value: '\ue635' },
  }, '\ue633');
  assert.equal(bogusTitleLine, 'link "\ue633"');
});

// ============================================================================
// 3. Protect In-Viewport <main> Primary Heading & Demote Empty status Nodes
// ============================================================================

test('Fix 3a: under tight focusQuery + maxBytes budgets, in-viewport <main> primary heading (h1) is protected ahead of offscreen <pre> blocks', async () => {
  const preBlock1 = Array.from({ length: 8 }, (_, i) => `uvicorn app.main:api --host 0.0.0.0 --port ${8000 + i} --workers 4 # fastapi deploy step ${i}`).join('\n');
  const preBlock2 = Array.from({ length: 8 }, (_, i) => `pip install "fastapi[standard]==0.115.${i}" && uvicorn app.main:api --reload # fastapi setup ${i}`).join('\n');
  const preBlock3 = Array.from({ length: 8 }, (_, i) => `gunicorn app.main:api -k uvicorn.workers.UvicornWorker --bind 0.0.0.0:${9000 + i} # fastapi prod ${i}`).join('\n');

  const axNodes = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Docs' }, childIds: ['nav', 'main'] },
    { nodeId: 'nav', backendDOMNodeId: 1, role: { value: 'navigation' }, name: { value: 'Site Nav' }, childIds: ['nav-h', 'nav-l1'] },
    { nodeId: 'nav-h', backendDOMNodeId: 2, role: { value: 'heading' }, name: { value: 'Nav Brand' }, properties: [{ name: 'level', value: { value: 1 } }] },
    { nodeId: 'nav-l1', backendDOMNodeId: 3, role: { value: 'link' }, name: { value: 'Home' } },

    { nodeId: 'main', backendDOMNodeId: 10, role: { value: 'main' }, name: { value: 'Documentation' }, childIds: ['h1', 'h2-sub', 'intro-p', 'hit-btn', 'pre-1', 'pre-2', 'pre-3'] },
    { nodeId: 'h1', backendDOMNodeId: 11, role: { value: 'heading' }, name: { value: 'Acme Runtime Architecture' }, properties: [{ name: 'level', value: { value: 1 } }] },
    { nodeId: 'h2-sub', backendDOMNodeId: 12, role: { value: 'heading' }, name: { value: 'Overview' }, properties: [{ name: 'level', value: { value: 2 } }] },
    { nodeId: 'intro-p', role: { value: 'paragraph' }, childIds: ['intro-t'] },
    { nodeId: 'intro-t', role: { value: 'StaticText' }, name: { value: 'Core architecture notes for distributed workers.' } },
    { nodeId: 'hit-btn', backendDOMNodeId: 13, role: { value: 'button' }, name: { value: 'Copy uvicorn fastapi command' } },

    { nodeId: 'pre-1', backendDOMNodeId: 21, role: { value: 'Pre' }, childIds: ['pre-1-t'] },
    { nodeId: 'pre-1-t', role: { value: 'StaticText' }, name: { value: preBlock1 } },
    { nodeId: 'pre-2', backendDOMNodeId: 22, role: { value: 'Pre' }, childIds: ['pre-2-t'] },
    { nodeId: 'pre-2-t', role: { value: 'StaticText' }, name: { value: preBlock2 } },
    { nodeId: 'pre-3', backendDOMNodeId: 23, role: { value: 'Pre' }, childIds: ['pre-3-t'] },
    { nodeId: 'pre-3-t', role: { value: 'StaticText' }, name: { value: preBlock3 } },
  ];

  const built = buildOutline(axNodes, b => (b ? `t1:${b}` : ''), 200);
  const h1Line = built.allLines.find(l => l.id === 't1:11');
  assert.equal(h1Line?.level, 1, 'buildOutline should preserve heading level=1 metadata');

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-iter1-h1-'));
  try {
    // Tight budget: room for header + meta + <main> + h1 + short focus button, NOT enough for all 3 offscreen <pre> blocks
    const maxBytes = 1250;
    const res = await budgetBrowserOutline(built, {
      header: 'tab t1 · Chrome · "Docs" · https://docs.example/arch',
      maxLines: 40,
      maxBytes,
      focusQuery: 'uvicorn fastapi',
      viewportIds: new Set(['t1:2', 't1:11', 't1:12']),
      save: payload => spill(payload, tmpDir),
    });

    assert.equal(res.truncated, true);
    assert.ok(bytesOf({ meta: res.meta, text: res.text }) <= maxBytes, `must respect maxBytes=${maxBytes}`);
    assert.ok(res.text.includes('heading "Acme Runtime Architecture"'), `in-viewport <main> h1 must be protected ahead of offscreen <pre> blocks:\n${res.text}`);
    assert.ok(res.text.includes('Copy uvicorn fastapi command'), `concise focusQuery control should be preserved ahead of offscreen <pre> blocks:\n${res.text}`);
    assert.ok(!res.text.includes('Nav Brand'), `chrome nav heading must not steal <main> primary heading priority:\n${res.text}`);

    // Also verify hand-constructed lines without explicit `level` still protect first in-viewport <main> heading
    const manualLines = [
      { key: 'm', id: 't2:1', depth: 0, role: 'main', text: 'main "Package"' },
      { key: 'mh', id: 't2:2', depth: 1, role: 'heading', text: 'heading "SensorKit 3.4"' },
      { key: 'p1', id: 't2:20', depth: 1, role: 'StaticText', text: `pre "${'uvicorn fastapi deploy '.repeat(26)}"`, plain: 'uvicorn fastapi deploy '.repeat(26) },
      { key: 'p2', id: 't2:21', depth: 1, role: 'StaticText', text: `pre "${'uvicorn fastapi worker '.repeat(26)}"`, plain: 'uvicorn fastapi worker '.repeat(26) },
    ];
    const manualRes = await budgetBrowserOutline(manualLines, {
      header: 'tab t2 · Chrome · "SensorKit" · https://pkg.example/sensorkit',
      maxLines: 20,
      maxBytes: 1050,
      focusQuery: 'uvicorn fastapi',
      viewportIds: new Set(['t2:2']),
      save: payload => spill(payload, tmpDir),
    });
    assert.ok(manualRes.text.includes('heading "SensorKit 3.4"'), `first in-viewport <main> heading without explicit level must be protected:\n${manualRes.text}`);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Fix 3b: empty status live-region stubs are demoted out of P0 while non-empty status nodes stay in P0', async () => {
  const axNodes = [
    {
      nodeId: 'root',
      role: { value: 'RootWebArea' },
      name: { value: 'Dashboard' },
      childIds: [
        'st-empty-1', 'st-empty-2', 'st-empty-3', 'st-empty-4', 'st-empty-5', 'st-empty-busy', 'st-empty-icon',
        'st-named', 'st-child', 'main',
      ],
    },
    { nodeId: 'st-empty-1', backendDOMNodeId: 201, role: { value: 'status' }, name: { value: '' } },
    { nodeId: 'st-empty-2', backendDOMNodeId: 202, role: { value: 'status' }, name: { value: '' } },
    { nodeId: 'st-empty-3', backendDOMNodeId: 203, role: { value: 'status' }, name: { value: '' } },
    { nodeId: 'st-empty-4', backendDOMNodeId: 204, role: { value: 'status' }, name: { value: '' } },
    { nodeId: 'st-empty-5', backendDOMNodeId: 205, role: { value: 'status' }, name: { value: '' } },
    {
      nodeId: 'st-empty-busy',
      backendDOMNodeId: 206,
      role: { value: 'status' },
      name: { value: '' },
      properties: [{ name: 'busy', value: { value: true } }],
    },
    {
      nodeId: 'st-empty-icon',
      backendDOMNodeId: 207,
      role: { value: 'status' },
      name: { value: '\ue633' },
    },

    // Non-empty status #1: direct name
    { nodeId: 'st-named', backendDOMNodeId: 210, role: { value: 'status' }, name: { value: 'Draft saved at 14:05' } },

    // Non-empty status #2: unnamed wrapper with child StaticText
    { nodeId: 'st-child', backendDOMNodeId: 211, role: { value: 'status' }, name: { value: '' }, childIds: ['st-child-txt'] },
    { nodeId: 'st-child-txt', role: { value: 'StaticText' }, name: { value: '3 new messages arrived' } },

    { nodeId: 'main', backendDOMNodeId: 220, role: { value: 'main' }, name: { value: 'Workspace' }, childIds: ['m-h1', 'm-btn'] },
    { nodeId: 'm-h1', backendDOMNodeId: 221, role: { value: 'heading' }, name: { value: 'Active Deployments' }, properties: [{ name: 'level', value: { value: 1 } }] },
    { nodeId: 'm-btn', backendDOMNodeId: 222, role: { value: 'button' }, name: { value: 'Trigger Rollout' } },
  ];

  const built = buildOutline(axNodes, b => (b ? `t1:${b}` : ''), 200);
  for (const emptyId of ['t1:201', 't1:202', 't1:203', 't1:204', 't1:205', 't1:206', 't1:207']) {
    const line = built.allLines.find(l => l.id === emptyId);
    assert.ok(line, `empty status ${emptyId} should exist in full allLines`);
    assert.notEqual(line.inDialog, true, `empty status ${emptyId} must NOT get inDialog=true in buildOutline`);
  }
  assert.equal(built.allLines.find(l => l.id === 't1:210')?.inDialog, true, 'named status must stay inDialog=true');
  assert.equal(built.allLines.find(l => l.id === 't1:211')?.inDialog, true, 'status with child text must stay inDialog=true');

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-iter1-status-'));
  try {
    // Tight line budget (maxLines=7): 1 omitted placeholder + 3 non-empty status lines + 3 main/h1/button lines = 7.
    // If the 7 empty status stubs were still in P0 they would consume the entire budget and evict main/h1/button.
    const res = await budgetBrowserOutline(built, {
      header: 'tab t1 · Chrome · "Dashboard" · https://app.example/dash',
      maxLines: 7,
      maxBytes: 4000,
      viewportIds: new Set(['t1:201', 't1:202', 't1:221', 't1:222']),
      save: payload => spill(payload, tmpDir),
    });

    assert.ok(res.text.includes('Draft saved at 14:05'), `non-empty named status must stay in P0:\n${res.text}`);
    assert.ok(res.text.includes('3 new messages arrived'), `non-empty child-text status must stay in P0:\n${res.text}`);
    assert.ok(res.text.includes('Active Deployments'), `in-viewport main heading must not be crowded out by empty status stubs:\n${res.text}`);
    assert.ok(res.text.includes('Trigger Rollout'), `main action button must not be crowded out by empty status stubs:\n${res.text}`);
    for (const emptyId of ['t1:201', 't1:202', 't1:203', 't1:204', 't1:205', 't1:206', 't1:207']) {
      assert.ok(!res.text.includes(`[${emptyId}]`), `empty status ${emptyId} must be demoted out of tight budget:\n${res.text}`);
    }

    // Active modal background folding: empty status stub in background is folded away while non-empty toast status stays
    const modalLines = [
      { key: 'bg-m', id: 't4:1', depth: 0, role: 'main', text: 'main "Background"' },
      { key: 'bg-1', id: 't4:2', depth: 1, role: 'button', text: 'button "BG Action 1"' },
      { key: 'bg-2', id: 't4:3', depth: 1, role: 'button', text: 'button "BG Action 2"' },
      { key: 'bg-3', id: 't4:4', depth: 1, role: 'button', text: 'button "BG Action 3"' },
      { key: 'bg-es', id: 't4:5', depth: 0, role: 'status', text: 'status' },
      { key: 'bg-ns', id: 't4:6', depth: 0, role: 'status', text: 'status "Validation warning"' },
      { key: 'dlg', id: 't4:7', depth: 0, role: 'dialog', text: 'dialog "Confirm" (modal)', modal: true },
      { key: 'dlg-ok', id: 't4:8', depth: 1, role: 'button', text: 'button "Proceed"' },
    ];
    const modalRes = await budgetBrowserOutline(modalLines, {
      header: 'tab t4 · Chrome · "Modal" · https://app.example/modal',
      maxLines: 50,
      maxBytes: 4000,
    });
    assert.equal(modalRes.meta.modalBackgroundCollapsed, true);
    assert.ok(modalRes.text.includes('dialog "Confirm" (modal)'));
    assert.ok(modalRes.text.includes('Validation warning'), 'non-empty status toast should remain visible with active modal');
    assert.ok(!modalRes.text.includes('[t4:5]'), `empty background status stub should be omitted behind modal:\n${modalRes.text}`);

    // Even if a caller passes raw lines with stale inDialog=true on empty status, enrichOutlineLines demotes it
    const rawLines = [
      { key: 'es1', id: 't3:1', depth: 0, role: 'status', text: 'status', inDialog: true },
      { key: 'es2', id: 't3:2', depth: 0, role: 'status', text: 'status (busy)', inDialog: true },
      { key: 'ns1', id: 't3:3', depth: 0, role: 'status', text: 'status "Sync complete"' },
      { key: 'm1', id: 't3:4', depth: 0, role: 'main', text: 'main "Feed"' },
      { key: 'b1', id: 't3:5', depth: 1, role: 'button', text: 'button "Refresh"' },
    ];
    const rawRes = await budgetBrowserOutline(rawLines, {
      header: 'tab t3 · Chrome · "Feed" · https://app.example/feed',
      maxLines: 3,
      maxBytes: 4000,
      save: payload => spill(payload, tmpDir),
    });
    assert.ok(rawRes.text.includes('Sync complete'), `non-empty status must stay in P0:\n${rawRes.text}`);
    assert.ok(rawRes.text.includes('Refresh'), `main button must beat demoted empty statuses:\n${rawRes.text}`);
    assert.ok(!rawRes.text.includes('[t3:1]') && !rawRes.text.includes('[t3:2]'), `empty statuses must not appear in tight P0 output:\n${rawRes.text}`);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Updated scroll_until Hint
// ============================================================================

test('Fix 4: scrollable container hint concisely documents batch step scroll_until with containerElementId and stopAtBottom:true without requiring find', async () => {
  const nodes = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Virtual Feed' }, childIds: ['list-box'] },
    {
      nodeId: 'list-box',
      backendDOMNodeId: 301,
      role: { value: 'region' },
      name: { value: 'Messages' },
      scrollInfo: { scrollTop: 0, scrollHeight: 2400, clientHeight: 400 },
      childIds: ['item-1'],
    },
    { nodeId: 'item-1', role: { value: 'StaticText' }, name: { value: 'Message 1' } },
  ];

  const built = buildOutline(nodes, b => (b ? `t1:${b}` : ''), 200);
  assert.equal(built.hasScrollableContainers, true);

  const budgeted = await budgetBrowserOutline(built, {
    header: 'tab t1 · Chrome · "Virtual Feed" · https://mail.example/inbox',
    maxLines: 200,
    maxBytes: 8000,
  });
  const cov = buildCoverageMeta({
    scope: 'full',
    totalLines: built.allLines.length,
    keptLines: built.allLines.length,
    truncated: false,
    hasScrollableContainers: built.hasScrollableContainers,
  });

  assert.ok(cov.note, 'buildCoverageMeta must emit scrollable container note');
  assert.ok(budgeted.text.includes(cov.note), `budgetBrowserOutline header must use the same note:\n${budgeted.text}`);
  assert.ok(cov.note.includes('scrollable container(s) present'));
  assert.ok(cov.note.includes('scroll_until'));
  assert.ok(cov.note.includes('containerElementId'));
  assert.ok(/batch step\s*\{action:"scroll_until",\s*containerElementId,\s*stopAtBottom:\s*true\}/.test(cov.note), `note must put containerElementId inside batch step, got: ${cov.note}`);
  assert.ok(/stopAtBottom:\s*true/.test(cov.note), `note must mention stopAtBottom: true, got: ${cov.note}`);
  assert.ok(/find\s+optional/i.test(cov.note), `note must clarify find is optional, got: ${cov.note}`);
  assert.ok(cov.note.includes('scroll(elementId)'), `note must mention scroll(elementId), got: ${cov.note}`);
  assert.ok(cov.note.length <= 180, `note must stay concise (<=180 chars), got ${cov.note.length}: ${cov.note}`);

  // When container is already atBottom, full-DOM complete note stays standard without scrollable hint
  const atBottomBuilt = buildOutline([
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Done' }, childIds: ['done-box'] },
    {
      nodeId: 'done-box',
      backendDOMNodeId: 302,
      role: { value: 'region' },
      name: { value: 'Messages' },
      scrollInfo: { scrollTop: 2000, scrollHeight: 2400, clientHeight: 400, atBottom: true },
      childIds: ['item-end'],
    },
    { nodeId: 'item-end', role: { value: 'StaticText' }, name: { value: 'End of messages' } },
  ], b => (b ? `t1:${b}` : ''), 200);
  assert.equal(atBottomBuilt.hasScrollableContainers, undefined);
  const atBottomCov = buildCoverageMeta({
    scope: 'full',
    totalLines: atBottomBuilt.allLines.length,
    keptLines: atBottomBuilt.allLines.length,
    truncated: false,
    hasScrollableContainers: Boolean(atBottomBuilt.hasScrollableContainers),
  });
  assert.equal(atBottomCov.note, 'full-DOM complete (includes below-fold text)');
});

// ============================================================================
// Runner
// ============================================================================

let passed = 0;
let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL: ${name}`);
    console.error(err?.stack || err);
  }
}
console.log(`\nSummary: ${passed}/${tests.length} v7-iter1-browser-outline tests passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
