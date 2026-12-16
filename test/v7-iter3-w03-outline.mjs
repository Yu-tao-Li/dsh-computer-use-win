// Iteration 3 Wave-3A (Iter3-W03) regression & byte-savings tests for mcp/browser-outline.mjs:
//   1. B07 #1: Browser outline compact parity (cell->StaticText merge with CDP backendDOMNodeId,
//      static role ID omission with strict interactive/special allowlist, unnamed single-child
//      listitem/list shell collapse, 1-space compact indentation, real byte-reduction benchmark).
//   2. B10 P1: Non-blank 0-line outline MUST NEVER report coverage.complete=true or full-DOM complete.
//   3. B07 #5: Compact v7.coverage omits zero-information default fields while honoring contract tests.
//   4. B08: Duplicate same-role same-name interactive disambiguation (row context + compact @x,y coords).
// Zero third-party dependencies; deterministic unit tests.
import assert from 'node:assert/strict';

import {
  budgetBrowserOutline,
  buildCoverageMeta,
  buildOutline,
  diffOutlineLines,
  isBlankPageUrl,
  renderOutline,
  shouldRenderOutlineId,
} from '../mcp/browser-outline.mjs';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

const TAB_KEY = 't8f1c2a9b4e0d7315';
const cdpIdOf = b => (b !== undefined && b !== null ? `${TAB_KEY}:${b}` : '');

// ============================================================================
// 1. B07 #1a: cell -> StaticText merge bugfix (CDP StaticText has backendDOMNodeId)
// ============================================================================

test('B07 #1a: cell/columnheader/gridcell merge single CDP StaticText child even when StaticText has backendDOMNodeId, preserving full text up to 200 chars', () => {
  const long185 = 'Order summary for seismic damper assembly batch #2026-Q4 verified by structural laboratory engineering team with complete calibration certificate attached and signed off by QA lead.';
  assert.ok(long185.length > 160 && long185.length <= 200, `expected 161..200 chars, got ${long185.length}`);

  const nodes = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Orders' }, childIds: ['tbl'] },
    { nodeId: 'tbl', backendDOMNodeId: 10, role: { value: 'table' }, childIds: ['r-hdr', 'r-1', 'r-2'] },

    // Header row: unnamed columnheader wrapping StaticText WITH backendDOMNodeId, plus named columnheader duplicating StaticText WITH backendDOMNodeId
    { nodeId: 'r-hdr', backendDOMNodeId: 11, role: { value: 'row' }, childIds: ['th-1', 'th-2'] },
    { nodeId: 'th-1', backendDOMNodeId: 12, role: { value: 'columnheader' }, name: { value: '' }, childIds: ['th-1-t'] },
    { nodeId: 'th-1-t', backendDOMNodeId: 13, role: { value: 'StaticText' }, name: { value: 'Order ID' } },
    { nodeId: 'th-2', backendDOMNodeId: 14, role: { value: 'columnheader' }, name: { value: 'Description' }, childIds: ['th-2-t'] },
    { nodeId: 'th-2-t', backendDOMNodeId: 15, role: { value: 'StaticText' }, name: { value: 'Description' } },

    // Data row 1: unnamed cell with 185-char StaticText (must not lose chars 161..185!), named cell duplicating StaticText, and gridcell merging StaticText
    { nodeId: 'r-1', backendDOMNodeId: 20, role: { value: 'row' }, childIds: ['c-long', 'c-dup', 'gc-1'] },
    { nodeId: 'c-long', backendDOMNodeId: 21, role: { value: 'cell' }, name: { value: '' }, childIds: ['c-long-t'] },
    { nodeId: 'c-long-t', backendDOMNodeId: 22, role: { value: 'StaticText' }, name: { value: long185 } },
    { nodeId: 'c-dup', backendDOMNodeId: 23, role: { value: 'cell' }, name: { value: 'Approved' }, childIds: ['c-dup-t'] },
    { nodeId: 'c-dup-t', backendDOMNodeId: 24, role: { value: 'StaticText' }, name: { value: 'Approved' } },
    { nodeId: 'gc-1', backendDOMNodeId: 25, role: { value: 'gridcell' }, name: { value: '' }, childIds: ['gc-1-t'] },
    { nodeId: 'gc-1-t', backendDOMNodeId: 26, role: { value: 'StaticText' }, name: { value: '29' } },

    // Data row 2: multi-child cell (StaticText + button) and cell wrapping <pre> MUST NOT merge
    { nodeId: 'r-2', backendDOMNodeId: 30, role: { value: 'row' }, childIds: ['c-multi', 'c-pre'] },
    { nodeId: 'c-multi', backendDOMNodeId: 31, role: { value: 'cell' }, name: { value: '' }, childIds: ['c-multi-t', 'c-multi-btn'] },
    { nodeId: 'c-multi-t', backendDOMNodeId: 32, role: { value: 'StaticText' }, name: { value: 'Pending' } },
    { nodeId: 'c-multi-btn', backendDOMNodeId: 33, role: { value: 'button' }, name: { value: 'Retry' } },
    { nodeId: 'c-pre', backendDOMNodeId: 34, role: { value: 'cell' }, name: { value: '' }, childIds: ['pre-box'] },
    { nodeId: 'pre-box', backendDOMNodeId: 35, role: { value: 'Pre' }, childIds: ['pre-t'] },
    { nodeId: 'pre-t', backendDOMNodeId: 36, role: { value: 'StaticText' }, name: { value: 'line1\nline2' } },
  ];

  const built = buildOutline(nodes, cdpIdOf, 200);
  const rendered = renderOutline(built.allLines);

  // Merged columnheader & cells have NO redundant child StaticText lines
  assert.equal(built.allLines.filter(l => l.text.includes('Order ID')).length, 1, `expected single merged columnheader:\n${rendered}`);
  assert.ok(built.allLines.some(l => l.role === 'columnheader' && l.text === 'columnheader "Order ID"'));

  assert.equal(built.allLines.filter(l => l.text.includes('Description')).length, 1, `expected deduplicated columnheader:\n${rendered}`);
  assert.equal(built.allLines.filter(l => l.text.includes('Approved')).length, 1, `expected deduplicated named cell:\n${rendered}`);

  // 185-char StaticText merged into cell keeps full text without clipping at 160
  const longCell = built.allLines.find(l => l.id === `${TAB_KEY}:21`);
  assert.ok(longCell, 'long cell line must exist');
  assert.equal(longCell.text, `cell "${long185}"`, `merged cell must preserve full <=200-char text, got: ${longCell.text}`);
  assert.equal(built.allLines.filter(l => l.id === `${TAB_KEY}:22`).length, 0, 'merged StaticText child must be popped');

  // gridcell merged and STILL keeps its [id] in rendered output
  assert.ok(rendered.includes(`[${TAB_KEY}:25] gridcell "29"`), `gridcell must merge text and retain [id]:\n${rendered}`);
  assert.equal(built.allLines.filter(l => l.id === `${TAB_KEY}:26`).length, 0, 'gridcell StaticText child must be popped');

  // Multi-child cell and <pre> cell remain unmerged
  assert.ok(rendered.includes('text "Pending"') && rendered.includes(`[${TAB_KEY}:33] button "Retry"`));
  assert.ok(rendered.includes(`[${TAB_KEY}:35] pre "line1\\nline2"`), `pre inside cell must retain [id] and not merge:\n${rendered}`);

  // Named cell > 160 chars duplicating its sole StaticText child (e.g. webmail subject+preview row)
  // must fold onto ONE cell line (preserving up to 200 chars) instead of emitting duplicate text lines.
  const longNamed210 = 'PLEASE TAKE ACTION - Production Query [SDEE_110851] ' + 'Local error estimation using prescribed seismic excitation '.repeat(3);
  const longNamedBuilt = buildOutline([
    { nodeId: 'r', role: { value: 'RootWebArea' }, name: { value: 'Inbox' }, childIds: ['tbl'] },
    { nodeId: 'tbl', role: { value: 'table' }, childIds: ['row1'] },
    { nodeId: 'row1', backendDOMNodeId: 90, role: { value: 'row' }, childIds: ['cell1'] },
    { nodeId: 'cell1', backendDOMNodeId: 91, role: { value: 'cell' }, name: { value: longNamed210 }, childIds: ['cell1-t'] },
    { nodeId: 'cell1-t', backendDOMNodeId: 92, role: { value: 'StaticText' }, name: { value: longNamed210 } },
  ], cdpIdOf, 100);
  const longNamedText = renderOutline(longNamedBuilt.allLines);
  assert.equal(longNamedBuilt.allLines.filter(l => l.role === 'StaticText' || l.role === 'text').length, 0, `>160-char named cell must drop duplicate sole StaticText child:\n${longNamedText}`);
  const mergedNamedCell = longNamedBuilt.allLines.find(l => l.role === 'cell');
  assert.ok(mergedNamedCell && mergedNamedCell.text.length > 175, `>160-char named cell should promote fuller <=200-char text, got:\n${longNamedText}`);

  // Unnamed draggable/dropzone containers wrapping single StaticText fold onto one line with [id] intact
  const dndBuilt = buildOutline([
    { nodeId: 'r', role: { value: 'RootWebArea' }, name: { value: 'Board' }, childIds: ['drag', 'drop'] },
    { nodeId: 'drag', backendDOMNodeId: 81, role: { value: 'group' }, dshDraggable: true, childIds: ['drag-t'] },
    { nodeId: 'drag-t', backendDOMNodeId: 82, role: { value: 'StaticText' }, name: { value: 'TaskCardAlpha' } },
    { nodeId: 'drop', backendDOMNodeId: 83, role: { value: 'generic' }, dshDropzone: true, childIds: ['drop-t'] },
    { nodeId: 'drop-t', backendDOMNodeId: 84, role: { value: 'StaticText' }, name: { value: 'DoneColumn' } },
  ], cdpIdOf, 100);
  const dndText = renderOutline(dndBuilt.allLines);
  assert.equal(dndBuilt.allLines.length, 2, `draggable/dropzone single StaticText should fold cleanly:\n${dndText}`);
  assert.ok(dndText.includes(`[${TAB_KEY}:81] group "TaskCardAlpha" (draggable)`), dndText);
  assert.ok(dndText.includes(`[${TAB_KEY}:83] generic "DoneColumn" (dropzone)`), dndText);
});

// ============================================================================
// 2. B07 #1b & #1d: Static role ID omission, strict interactive ID preservation,
//    stable line.key for diffOutlineLines, and 1-space compact indentation
// ============================================================================

test('B07 #1b & #1d: static/structural roles omit [id] in compact render while preserving line.key and strictly retaining IDs on all interactive/special roles, with 1-space indent', () => {
  const makeNodes = (headingTitle) => [
    {
      nodeId: 'root',
      role: { value: 'RootWebArea' },
      name: { value: 'Workspace' },
      childIds: ['nav', 'main', 'dlg', 'portal'],
    },
    // Static chrome + list + image + time + heading + text
    { nodeId: 'nav', backendDOMNodeId: 100, role: { value: 'navigation' }, name: { value: 'Primary' }, childIds: ['nav-img', 'nav-lnk'] },
    { nodeId: 'nav-img', backendDOMNodeId: 101, role: { value: 'image' }, name: { value: 'Brand Logo' } },
    { nodeId: 'nav-lnk', backendDOMNodeId: 102, role: { value: 'link' }, name: { value: 'Home' } },

    {
      nodeId: 'main',
      backendDOMNodeId: 200,
      role: { value: 'main' },
      name: { value: 'Content' },
      childIds: [
        'h1', 'p-time', 'p-text', 'reg-static', 'reg-scroll', 'reg-drop', 'drag-item',
        'h2-focus', 'h2-expand', 'clickable-card', 'pre-block',
        'btn', 'txt', 'cb', 'chk', 'rad', 'sw', 'tab', 'mi', 'opt', 'sld', 'spn', 'sb', 'ti', 'tbl', 'cvs',
      ],
    },
    { nodeId: 'h1', backendDOMNodeId: 201, role: { value: 'heading' }, name: { value: headingTitle }, properties: [{ name: 'level', value: { value: 1 } }] },
    { nodeId: 'p-time', backendDOMNodeId: 202, role: { value: 'time' }, name: { value: '2026-12-14' } },
    { nodeId: 'p-text', backendDOMNodeId: 203, role: { value: 'StaticText' }, name: { value: 'Static paragraph body' } },
    { nodeId: 'reg-static', backendDOMNodeId: 204, role: { value: 'region' }, name: { value: 'Summary' }, childIds: ['reg-st'] },
    { nodeId: 'reg-st', backendDOMNodeId: 205, role: { value: 'StaticText' }, name: { value: 'Summary line' } },

    // Special stateful/interactive containers that MUST KEEP [id]
    { nodeId: 'reg-scroll', backendDOMNodeId: 206, role: { value: 'region' }, name: { value: 'Feed' }, scrollInfo: { scrollTop: 0, scrollHeight: 1500, clientHeight: 300 }, childIds: ['reg-scroll-t'] },
    { nodeId: 'reg-scroll-t', backendDOMNodeId: 207, role: { value: 'StaticText' }, name: { value: 'Feed item 1' } },
    { nodeId: 'reg-drop', backendDOMNodeId: 208, role: { value: 'region' }, name: { value: 'Drop Target' }, dshDropzone: true },
    { nodeId: 'drag-item', backendDOMNodeId: 209, role: { value: 'listitem' }, name: { value: 'Draggable Card' }, dshDraggable: true },
    { nodeId: 'h2-focus', backendDOMNodeId: 210, role: { value: 'heading' }, name: { value: 'Focused Heading' }, properties: [{ name: 'focused', value: { value: true } }] },
    { nodeId: 'h2-expand', backendDOMNodeId: 211, role: { value: 'heading' }, name: { value: 'Accordion Section' }, properties: [{ name: 'expanded', value: { value: false } }] },
    { nodeId: 'clickable-card', backendDOMNodeId: 212, role: { value: 'region' }, name: { value: 'Clickable Card' }, attributes: { onclick: 'openCard()' } },
    { nodeId: 'pre-block', backendDOMNodeId: 213, role: { value: 'Pre' }, childIds: ['pre-block-t'] },
    { nodeId: 'pre-block-t', backendDOMNodeId: 214, role: { value: 'StaticText' }, name: { value: 'const a = 1;\nconst b = 2;' } },

    // Interactive controls (ALL MUST KEEP [id])
    { nodeId: 'btn', backendDOMNodeId: 220, role: { value: 'button' }, name: { value: 'Save' } },
    { nodeId: 'txt', backendDOMNodeId: 221, role: { value: 'textbox' }, name: { value: 'Name' }, value: { value: 'Alice' } },
    { nodeId: 'cb', backendDOMNodeId: 222, role: { value: 'combobox' }, name: { value: 'Country' }, properties: [{ name: 'expanded', value: { value: true } }, { name: 'controls', value: { relatedNodes: [{ backendDOMNodeId: 400 }] } }] },
    { nodeId: 'chk', backendDOMNodeId: 223, role: { value: 'checkbox' }, name: { value: 'Agree' } },
    { nodeId: 'rad', backendDOMNodeId: 224, role: { value: 'radio' }, name: { value: 'Option A' } },
    { nodeId: 'sw', backendDOMNodeId: 225, role: { value: 'switch' }, name: { value: 'Dark Mode' } },
    { nodeId: 'tab', backendDOMNodeId: 226, role: { value: 'tab' }, name: { value: 'General' } },
    { nodeId: 'mi', backendDOMNodeId: 227, role: { value: 'menuitem' }, name: { value: 'Export' } },
    { nodeId: 'opt', backendDOMNodeId: 228, role: { value: 'option' }, name: { value: 'China' } },
    { nodeId: 'sld', backendDOMNodeId: 229, role: { value: 'slider' }, name: { value: 'Volume' } },
    { nodeId: 'spn', backendDOMNodeId: 230, role: { value: 'spinbutton' }, name: { value: 'Quantity' } },
    { nodeId: 'sb', backendDOMNodeId: 231, role: { value: 'searchbox' }, name: { value: 'Search' } },
    { nodeId: 'ti', backendDOMNodeId: 232, role: { value: 'treeitem' }, name: { value: 'src/' } },
    { nodeId: 'tbl', backendDOMNodeId: 233, role: { value: 'table' }, childIds: ['tbl-row'] },
    { nodeId: 'tbl-row', backendDOMNodeId: 234, role: { value: 'row' }, childIds: ['tbl-cell', 'tbl-gcell'] },
    { nodeId: 'tbl-cell', backendDOMNodeId: 235, role: { value: 'cell' }, name: { value: 'Static Cell' } },
    { nodeId: 'tbl-gcell', backendDOMNodeId: 236, role: { value: 'gridcell' }, name: { value: 'Interactive Grid Cell' } },
    { nodeId: 'cvs', backendDOMNodeId: 237, role: { value: 'canvas' }, name: { value: 'Chart' } },

    // Dialog & Portal panel (MUST KEEP [id])
    { nodeId: 'dlg', backendDOMNodeId: 300, role: { value: 'dialog' }, name: { value: 'Confirm' }, childIds: ['dlg-ok'] },
    { nodeId: 'dlg-ok', backendDOMNodeId: 301, role: { value: 'button' }, name: { value: 'OK' } },
    { nodeId: 'portal', backendDOMNodeId: 400, role: { value: 'region' }, name: { value: 'Country Popup' }, childIds: ['portal-opt'] },
    { nodeId: 'portal-opt', backendDOMNodeId: 401, role: { value: 'option' }, name: { value: 'Japan' } },
  ];

  const built = buildOutline(makeNodes('Initial Title'), cdpIdOf, 500);
  const compact = renderOutline(built.allLines);
  const legacy = renderOutline(built.allLines, { compact: false });

  // Static roles MUST omit [id] prefix in compact render
  for (const staticId of [100, 101, 200, 201, 202, 203, 204, 205, 207, 233, 235]) {
    assert.ok(!compact.includes(`[${TAB_KEY}:${staticId}]`), `static node ${staticId} must omit [id] in compact output:\n${compact}`);
    assert.ok(legacy.includes(`[${TAB_KEY}:${staticId}]`), `legacy mode should still include ${staticId} for comparison`);
    // Underlying line.id & line.key stay intact for diff/viewport/find
    const lineObj = built.allLines.find(l => l.id === `${TAB_KEY}:${staticId}`);
    assert.ok(lineObj && lineObj.key === `${TAB_KEY}:${staticId}`, `static node ${staticId} must retain stable line.key & line.id`);
  }

  // Every interactive / special role MUST retain [id] prefix in compact render
  const mustKeepIds = [
    102, // link
    206, // scrollable region
    208, // dropzone region
    209, // draggable listitem
    210, // focused heading
    211, // collapsed/expanded heading
    212, // clickable region (onclick)
    213, // pre block
    220, 221, 222, 223, 224, 225, 226, 227, 228, 229, 230, 231, 232, // interactive controls
    234, // row
    236, // gridcell
    237, // canvas
    300, 301, // dialog & dialog button
    400, 401, // portalPanel & option
  ];
  for (const keepId of mustKeepIds) {
    assert.ok(compact.includes(`[${TAB_KEY}:${keepId}] `), `interactive/special node ${keepId} MUST keep [id] prefix:\n${compact}`);
  }

  // 1-space indentation check (depth 0 = 0 spaces, depth 1 = 1 space, depth 2 = 2 spaces, depth 3 = 3 spaces)
  const compactLines = compact.split('\n');
  assert.ok(compactLines.includes('navigation "Primary"'), 'depth 0 has 0 leading spaces');
  assert.ok(compactLines.includes(` [${TAB_KEY}:102] link "Home"`), 'depth 1 has 1 leading space');
  assert.ok(compactLines.includes('  text "Summary line"'), 'depth 2 has 2 leading spaces');
  assert.ok(compactLines.includes(`   [${TAB_KEY}:236] gridcell "Interactive Grid Cell"`), 'depth 3 has 3 leading spaces');

  // line.key diffing continues working seamlessly even for static ID-omitted nodes
  const updated = buildOutline(makeNodes('Updated Title'), cdpIdOf, 500);
  const diff = diffOutlineLines(built.allLines, updated.allLines);
  assert.equal(diff.added.length, 0);
  assert.equal(diff.removed.length, 0);
  assert.equal(diff.changed.length, 1);
  assert.equal(diff.changed[0].key, `${TAB_KEY}:201`);
  assert.equal(diff.changed[0].text, 'heading "Updated Title"');

  // shouldRenderOutlineId fail-safe on unknown custom role
  assert.equal(shouldRenderOutlineId({ id: 't1:999', role: 'customwidget', text: 'customwidget "Dial"' }), true);
});

test('B07 #1b-dblclick: ondblclick/clickable transparent parents, clickableBackendNodeIds, and sparse interactive top-level text retain [id] while dense/nested static text stays compact', () => {
  // 1) Explicit ondblclick / dblclickable / clickableBackendNodeIds on transparent <p>/<div> inside <main> (depth >= 1)
  //    MUST pass through to single-line `text "..."` WITH [id] preserved!
  const nodesWithHandlers = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Interactive Text' }, childIds: ['main'] },
    { nodeId: 'main', backendDOMNodeId: 10, role: { value: 'main' }, name: { value: 'Body' }, childIds: ['p-dbl', 'p-opt', 'p-static', 'reg-dbl'] },
    { nodeId: 'p-dbl', backendDOMNodeId: 11, role: { value: 'paragraph' }, attributes: { ondblclick: 'editRow()' }, childIds: ['p-dbl-t'] },
    { nodeId: 'p-dbl-t', backendDOMNodeId: 12, role: { value: 'StaticText' }, name: { value: '双击编辑这行' } },
    { nodeId: 'p-opt', backendDOMNodeId: 13, role: { value: 'paragraph' }, childIds: ['p-opt-t'] },
    { nodeId: 'p-opt-t', backendDOMNodeId: 14, role: { value: 'StaticText' }, name: { value: '后端探测可双击项' } },
    { nodeId: 'p-static', backendDOMNodeId: 15, role: { value: 'paragraph' }, childIds: ['p-static-t'] },
    { nodeId: 'p-static-t', backendDOMNodeId: 16, role: { value: 'StaticText' }, name: { value: '纯静态说明文字' } },
    { nodeId: 'reg-dbl', backendDOMNodeId: 17, role: { value: 'region' }, name: { value: '可双击区域' }, dshDblclickable: true, childIds: ['reg-dbl-t'] },
    { nodeId: 'reg-dbl-t', backendDOMNodeId: 18, role: { value: 'StaticText' }, name: { value: '区域内双击行' } },
  ];
  const builtHandlers = buildOutline(nodesWithHandlers, cdpIdOf, 200, { clickableBackendNodeIds: new Set([13]) });
  const textHandlers = renderOutline(builtHandlers.allLines);
  assert.ok(textHandlers.includes(`[${TAB_KEY}:12] text "双击编辑这行"`), `ondblclick <p> must preserve [id] on text line:\n${textHandlers}`);
  assert.ok(textHandlers.includes(`[${TAB_KEY}:14] text "后端探测可双击项"`), `clickableBackendNodeIds <p> must preserve [id] on text line:\n${textHandlers}`);
  assert.ok(textHandlers.includes(`[${TAB_KEY}:17] region "可双击区域"`), `dshDblclickable parent must preserve [id]:\n${textHandlers}`);
  assert.ok(textHandlers.includes(`[${TAB_KEY}:18] text "区域内双击行"`), `child text of dshDblclickable parent must preserve [id]:\n${textHandlers}`);
  assert.ok(!textHandlers.includes(`[${TAB_KEY}:16]`), `nested plain static text must still omit [id]:\n${textHandlers}`);

  // 2) Real CDP /more-like structure (CDP AXTree does not expose DOM ondblclick):
  //    sparse top-level short text alongside interactive controls keeps [id], while 60 nested static rows omit [id].
  const moreNodes = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: '更多' }, childIds: ['btn', 'p-dbl', 'lnk', 'scroll-reg'] },
    { nodeId: 'btn', backendDOMNodeId: 101, role: { value: 'button' }, name: { value: '提问' } },
    { nodeId: 'p-dbl', backendDOMNodeId: 102, role: { value: 'paragraph' }, childIds: ['p-dbl-t'] },
    { nodeId: 'p-dbl-t', backendDOMNodeId: 103, role: { value: 'StaticText' }, name: { value: '双击这行' } },
    { nodeId: 'lnk', backendDOMNodeId: 104, role: { value: 'link' }, name: { value: '新窗口' } },
    {
      nodeId: 'scroll-reg',
      backendDOMNodeId: 105,
      role: { value: 'region' },
      name: { value: '滚动区' },
      scrollInfo: { scrollTop: 0, scrollHeight: 1500, clientHeight: 120 },
      childIds: Array.from({ length: 60 }, (_, i) => `row-p-${i}`),
    },
  ];
  for (let i = 0; i < 60; i++) {
    moreNodes.push({ nodeId: `row-p-${i}`, backendDOMNodeId: 200 + i * 2, role: { value: 'paragraph' }, childIds: [`row-t-${i}`] });
    moreNodes.push({ nodeId: `row-t-${i}`, backendDOMNodeId: 201 + i * 2, role: { value: 'StaticText' }, name: { value: `行 ${i}` } });
  }
  const builtMore = buildOutline(moreNodes, cdpIdOf, 200);
  const textMore = renderOutline(builtMore.allLines);
  assert.ok(textMore.includes(`[${TAB_KEY}:103] text "双击这行"`), `sparse top-level interactive text must retain [id]:\n${textMore}`);
  assert.ok(!textMore.includes(`[${TAB_KEY}:201]`), `nested static rows inside scroll region must omit [id]:\n${textMore}`);
  assert.ok(!textMore.includes(`[${TAB_KEY}:319]`), `all 60 nested static rows must omit [id]`);

  // 3) Dense top-level static <p> page (50 bare paragraphs at depth 0) -> omits [id] on static paragraphs to preserve lightness
  const denseNodes = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Long Static' }, childIds: ['b0', ...Array.from({ length: 50 }, (_, i) => `dp-${i}`)] },
    { nodeId: 'b0', backendDOMNodeId: 500, role: { value: 'button' }, name: { value: 'Action' } },
  ];
  for (let i = 0; i < 50; i++) {
    denseNodes.push({ nodeId: `dp-${i}`, backendDOMNodeId: 600 + i * 2, role: { value: 'paragraph' }, childIds: [`dt-${i}`] });
    denseNodes.push({ nodeId: `dt-${i}`, backendDOMNodeId: 601 + i * 2, role: { value: 'StaticText' }, name: { value: `Static row ${i}` } });
  }
  const builtDense = buildOutline(denseNodes, cdpIdOf, 200);
  const textDense = renderOutline(builtDense.allLines);
  assert.ok(textDense.includes(`[${TAB_KEY}:500] button "Action"`), 'button keeps [id]');
  assert.ok(!textDense.includes(`[${TAB_KEY}:601]`) && !textDense.includes(`[${TAB_KEY}:699]`), `dense top-level static <p> page must still omit [id]:\n${textDense.slice(0, 400)}`);
});

// ============================================================================
// 3. B07 #1c: Collapse unnamed single-child listitem/list pure structural shells
// ============================================================================

test('B07 #1c: collapses unnamed single-child and empty listitem/list shells while preserving multi-child listitem, named list/listitem, and stateful shells', () => {
  const nodes = [
    {
      nodeId: 'root',
      role: { value: 'RootWebArea' },
      name: { value: 'Lists' },
      childIds: ['nav-list', 'single-list', 'multi-child-list', 'named-list', 'stateful-list', 'empty-list'],
    },
    // 1) Multi-item list where each listitem wraps a single link -> listitems collapse, list stays (3 direct children)
    { nodeId: 'nav-list', backendDOMNodeId: 1, role: { value: 'list' }, childIds: ['li-1', 'li-2', 'li-3'] },
    { nodeId: 'li-1', backendDOMNodeId: 2, role: { value: 'listitem' }, childIds: ['a-1'] },
    { nodeId: 'a-1', backendDOMNodeId: 3, role: { value: 'link' }, name: { value: 'Home' } },
    { nodeId: 'li-2', backendDOMNodeId: 4, role: { value: 'listitem' }, childIds: ['a-2'] },
    { nodeId: 'a-2', backendDOMNodeId: 5, role: { value: 'link' }, name: { value: 'Docs' } },
    { nodeId: 'li-3', backendDOMNodeId: 6, role: { value: 'listitem' }, childIds: ['a-3'] },
    { nodeId: 'a-3', backendDOMNodeId: 7, role: { value: 'link' }, name: { value: 'Pricing' } },

    // 2) Single-item unnamed list -> BOTH listitem and list collapse, leaving link directly at depth 0
    { nodeId: 'single-list', backendDOMNodeId: 10, role: { value: 'list' }, childIds: ['s-li'] },
    { nodeId: 's-li', backendDOMNodeId: 11, role: { value: 'listitem' }, childIds: ['s-a'] },
    { nodeId: 's-a', backendDOMNodeId: 12, role: { value: 'link' }, name: { value: 'Only Link' } },

    // 3) Record-style listitem with 2 direct children (text + button) -> listitem MUST NOT collapse
    { nodeId: 'multi-child-list', backendDOMNodeId: 20, role: { value: 'list' }, childIds: ['m-li-1', 'm-li-2'] },
    { nodeId: 'm-li-1', backendDOMNodeId: 21, role: { value: 'listitem' }, childIds: ['m-t-1', 'm-b-1'] },
    { nodeId: 'm-t-1', backendDOMNodeId: 22, role: { value: 'StaticText' }, name: { value: 'Task Alpha' } },
    { nodeId: 'm-b-1', backendDOMNodeId: 23, role: { value: 'button' }, name: { value: 'Delete' } },
    { nodeId: 'm-li-2', backendDOMNodeId: 24, role: { value: 'listitem' }, childIds: ['m-t-2', 'm-b-2'] },
    { nodeId: 'm-t-2', backendDOMNodeId: 25, role: { value: 'StaticText' }, name: { value: 'Task Beta' } },
    { nodeId: 'm-b-2', backendDOMNodeId: 26, role: { value: 'button' }, name: { value: 'Delete' } },

    // 4) Named list and named listitem -> MUST NOT collapse
    { nodeId: 'named-list', backendDOMNodeId: 30, role: { value: 'list' }, name: { value: 'Breadcrumbs' }, childIds: ['n-li'] },
    { nodeId: 'n-li', backendDOMNodeId: 31, role: { value: 'listitem' }, name: { value: 'Current Step' }, childIds: ['n-lnk'] },
    { nodeId: 'n-lnk', backendDOMNodeId: 32, role: { value: 'link' }, name: { value: 'Checkout' } },

    // 5) Stateful (selected) single-child listitem -> MUST NOT collapse and keeps [id]
    { nodeId: 'stateful-list', backendDOMNodeId: 40, role: { value: 'list' }, childIds: ['st-li', 'st-li-2'] },
    { nodeId: 'st-li', backendDOMNodeId: 41, role: { value: 'listitem' }, properties: [{ name: 'selected', value: { value: true } }], childIds: ['st-t'] },
    { nodeId: 'st-t', backendDOMNodeId: 42, role: { value: 'StaticText' }, name: { value: 'Active Item' } },
    { nodeId: 'st-li-2', backendDOMNodeId: 43, role: { value: 'listitem' }, childIds: ['st-t-2'] },
    { nodeId: 'st-t-2', backendDOMNodeId: 44, role: { value: 'StaticText' }, name: { value: 'Normal Item' } },

    // 6) Completely empty unnamed list -> dropped cleanly
    { nodeId: 'empty-list', backendDOMNodeId: 50, role: { value: 'list' }, childIds: ['empty-li'] },
    { nodeId: 'empty-li', backendDOMNodeId: 51, role: { value: 'listitem' }, childIds: [] },
  ];

  const built = buildOutline(nodes, cdpIdOf, 200);
  const rendered = renderOutline(built.allLines);

  // Verify parentIndex and depth integrity across all lines after folding
  for (let i = 0; i < built.allLines.length; i++) {
    const line = built.allLines[i];
    assert.ok(line.parentIndex < i, `line ${i} parentIndex ${line.parentIndex} must be < ${i}`);
    if (line.parentIndex >= 0) {
      assert.equal(line.depth, built.allLines[line.parentIndex].depth + 1, `line ${i} depth must equal parent.depth + 1`);
    } else {
      assert.equal(line.depth, 0, `root-level line ${i} must have depth 0`);
    }
  }

  // Case 1: nav-list keeps `list`, drops 3 single-child listitems
  assert.ok(!built.allLines.some(l => ['t8f1c2a9b4e0d7315:2', 't8f1c2a9b4e0d7315:4', 't8f1c2a9b4e0d7315:6'].includes(l.id)));
  const homeLine = built.allLines.find(l => l.id === `${TAB_KEY}:3`);
  assert.equal(homeLine.depth, 1, 'collapsed nav-list link sits directly under list at depth 1');

  // Case 2: single-list & s-li both collapsed -> Only Link sits at depth 0
  const onlyLink = built.allLines.find(l => l.id === `${TAB_KEY}:12`);
  assert.equal(onlyLink.depth, 0, 'single-child unnamed list + listitem both collapse to depth 0');
  assert.equal(onlyLink.parentIndex, -1);

  // Case 3: multi-child listitems preserved AND duplicate Delete buttons still get row hints!
  assert.ok(built.allLines.some(l => l.id === `${TAB_KEY}:21`), 'multi-child listitem 1 preserved');
  assert.ok(built.allLines.some(l => l.id === `${TAB_KEY}:24`), 'multi-child listitem 2 preserved');
  assert.ok(rendered.includes(`[${TAB_KEY}:23] button "Delete" hint="row:Task Alpha"`), `row context preserved:\n${rendered}`);
  assert.ok(rendered.includes(`[${TAB_KEY}:26] button "Delete" hint="row:Task Beta"`), `row context preserved:\n${rendered}`);

  // Case 4: named list & named listitem preserved
  assert.ok(rendered.includes('list "Breadcrumbs"'), 'named list preserved');
  assert.ok(rendered.includes('listitem "Current Step"'), 'named listitem preserved');

  // Case 5: stateful selected listitem preserved WITH [id]
  assert.ok(rendered.includes(`[${TAB_KEY}:41] listitem (selected)`), `stateful listitem preserved with [id]:\n${rendered}`);
  assert.ok(!built.allLines.some(l => l.id === `${TAB_KEY}:43`), 'plain sibling single-child listitem collapsed');

  // Case 6: empty list/listitem dropped
  assert.ok(!built.allLines.some(l => l.id === `${TAB_KEY}:50` || l.id === `${TAB_KEY}:51`), 'empty list shells dropped');
});

// ============================================================================
// 4. B10 P1: Non-blank 0-line outline MUST NEVER claim complete=true
// ============================================================================

test('B10 P1: non-blank 0-line outline reports complete=false with empty_outline_non_blank and suppresses full-DOM complete header note', async () => {
  assert.equal(isBlankPageUrl('about:blank'), true);
  assert.equal(isBlankPageUrl('about:srcdoc'), true);
  assert.equal(isBlankPageUrl('chrome://newtab/'), true);
  assert.equal(isBlankPageUrl(''), true);
  assert.equal(isBlankPageUrl('https://spa.example/dashboard'), false);
  assert.equal(isBlankPageUrl('http://127.0.0.1:3000/'), false);

  // 1) Explicit non-blank URL with 0 lines -> complete=false + empty_outline_non_blank + NO note
  const spaCov = buildCoverageMeta({
    scope: 'full',
    totalLines: 0,
    keptLines: 0,
    truncated: false,
    url: 'https://spa.example/dashboard',
  });
  assert.equal(spaCov.complete, false, 'non-blank 0-line SPA MUST NOT report complete=true');
  assert.ok(spaCov.omitted.includes('empty_outline_non_blank'), `expected empty_outline_non_blank, got ${JSON.stringify(spaCov)}`);
  assert.equal(spaCov.note, undefined, 'incomplete 0-line SPA must NOT emit full-DOM complete note');

  // 2) Omitted URL with 0 lines -> fail-closed complete=false (protects callers that do not pass url)
  const unknownZeroCov = buildCoverageMeta({
    scope: 'full',
    totalLines: 0,
    keptLines: 0,
    truncated: false,
  });
  assert.equal(unknownZeroCov.complete, false, '0-line outline without explicit blank URL must fail closed');
  assert.ok(unknownZeroCov.omitted.includes('empty_outline_non_blank'));
  assert.equal(unknownZeroCov.note, undefined);

  // 3) Explicit blank pages (about:blank, empty URL, isBlank:true) MAY report complete=true
  for (const blankOpts of [
    { url: 'about:blank' },
    { url: 'about:srcdoc' },
    { url: '' },
    { isBlank: true },
  ]) {
    const blankCov = buildCoverageMeta({ scope: 'full', totalLines: 0, keptLines: 0, ...blankOpts });
    assert.equal(blankCov.complete, true, `explicit blank page (${JSON.stringify(blankOpts)}) should stay complete=true`);
    assert.deepEqual(blankCov.omitted, []);
  }

  // 4) budgetBrowserOutline suppresses "full-DOM complete" header suffix on 0-line non-blank page
  const spaBudgeted = await budgetBrowserOutline([], {
    header: 'tab t1 · Chrome · "Loading..." · https://spa.example/dashboard',
    url: 'https://spa.example/dashboard',
    maxLines: 500,
    maxBytes: 8000,
  });
  assert.doesNotMatch(spaBudgeted.text, /full-DOM complete/i, `0-line non-blank page header must NEVER say full-DOM complete:\n${spaBudgeted.text}`);

  // Even when url option is omitted, extractUrlFromHeader still catches non-blank URL from header
  const headerOnlyBudgeted = await budgetBrowserOutline([], {
    header: 'tab t1 · Chrome · "App" · https://app.example/slow-hydrate',
    maxLines: 500,
    maxBytes: 8000,
  });
  assert.doesNotMatch(headerOnlyBudgeted.text, /full-DOM complete/i, `header-inferred non-blank URL must suppress full-DOM complete:\n${headerOnlyBudgeted.text}`);
});

// ============================================================================
// 5. B07 #5: Compact v7.coverage omits zero-information default fields
// ============================================================================

test('B07 #5: buildCoverageMeta omits redundant default fields on clean snapshots while preserving contract fields and full info on truncated/unread snapshots', () => {
  const cleanCov = buildCoverageMeta({
    scope: 'full',
    totalLines: 42,
    keptLines: 42,
    truncated: false,
    omitted: [],
    frames: { total: 1, read: 1, unread: 0, unreadReasons: [], detachedFrameOwnerFallback: 0 },
  });

  // Contract fields preserved
  assert.equal(cleanCov.scope, 'full');
  assert.equal(cleanCov.complete, true);
  assert.deepEqual(cleanCov.omitted, [], 'omitted array kept for existing contract tests');
  assert.equal(cleanCov.totalLines, 42);
  assert.equal(cleanCov.note, 'full-DOM complete (includes below-fold text)');
  assert.deepEqual(cleanCov.frames, { total: 1, read: 1, unread: 0 }, 'single-frame counts kept for soak tests, empty unreadReasons/0 fallback omitted');

  // Zero-information / duplicate default fields omitted
  assert.equal('truncated' in cleanCov, false, 'truncated:false must be omitted');
  assert.equal('omittedLines' in cleanCov, false, 'omittedLines:0 must be omitted');
  assert.equal('keptLines' in cleanCov, false, 'redundant keptLines === totalLines must be omitted when not truncated');
  assert.equal('unreadReasons' in cleanCov.frames, false, 'empty frames.unreadReasons must be omitted');
  assert.equal('detachedFrameOwnerFallback' in cleanCov.frames, false, 'zero detachedFrameOwnerFallback must be omitted');

  // Partial / truncated / unread snapshot retains every meaningful non-default field
  const partialCov = buildCoverageMeta({
    scope: 'full',
    totalLines: 300,
    keptLines: 120,
    truncated: true,
    omitted: [],
    frames: { total: 3, read: 2, unread: 1, unreadReasons: ['cross_origin_frame'], detachedFrameOwnerFallback: 2 },
  });
  assert.equal(partialCov.complete, false);
  assert.equal(partialCov.truncated, true);
  assert.equal(partialCov.totalLines, 300);
  assert.equal(partialCov.keptLines, 120);
  assert.equal(partialCov.omittedLines, 180);
  assert.ok(partialCov.omitted.includes('budget'));
  assert.ok(partialCov.omitted.includes('cross_origin_frame'));
  assert.deepEqual(partialCov.frames.unreadReasons, ['cross_origin_frame']);
  assert.equal(partialCov.frames.detachedFrameOwnerFallback, 2);
});

// ============================================================================
// 6. B08: Duplicate interactive sibling/row disambiguation (coords & row context)
// ============================================================================

test('B08: duplicate interactive nodes disambiguate via compact @x,y coordinates (calendar "29") and semantic row context (table "编辑", skipping numeric index column)', () => {
  // Part A: Calendar with two "29" gridcells (merged from unnamed gridcell -> StaticText!)
  //         plus two flat sibling buttons "29" with coordinates supplied via node.bounds and options.boundsByBackendNodeId.
  const calNodes = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Calendar' }, childIds: ['cal-grid', 'flat-cal'] },
    { nodeId: 'cal-grid', backendDOMNodeId: 10, role: { value: 'grid' }, name: { value: '2026年5月' }, childIds: ['wk-1', 'wk-5'] },
    { nodeId: 'wk-1', backendDOMNodeId: 11, role: { value: 'row' }, childIds: ['d-28', 'd-29a'] },
    { nodeId: 'd-28', backendDOMNodeId: 12, role: { value: 'gridcell' }, name: { value: '' }, bounds: { x: 80, y: 160, width: 32, height: 32 }, childIds: ['d-28-t'] },
    { nodeId: 'd-28-t', backendDOMNodeId: 13, role: { value: 'StaticText' }, name: { value: '28' } },
    { nodeId: 'd-29a', backendDOMNodeId: 14, role: { value: 'gridcell' }, name: { value: '' }, bounds: { x: 116, y: 160, width: 32, height: 32 }, childIds: ['d-29a-t'] },
    { nodeId: 'd-29a-t', backendDOMNodeId: 15, role: { value: 'StaticText' }, name: { value: '29' } },

    { nodeId: 'wk-5', backendDOMNodeId: 16, role: { value: 'row' }, childIds: ['d-24', 'd-29b'] },
    { nodeId: 'd-24', backendDOMNodeId: 17, role: { value: 'gridcell' }, name: { value: '' }, bounds: { x: 40, y: 320, width: 32, height: 32 }, childIds: ['d-24-t'] },
    { nodeId: 'd-24-t', backendDOMNodeId: 18, role: { value: 'StaticText' }, name: { value: '24' } },
    { nodeId: 'd-29b', backendDOMNodeId: 19, role: { value: 'gridcell' }, name: { value: '' }, bounds: { x: 260, y: 320, width: 32, height: 32 }, properties: [{ name: 'selected', value: { value: true } }], childIds: ['d-29b-t'] },
    { nodeId: 'd-29b-t', backendDOMNodeId: 20, role: { value: 'StaticText' }, name: { value: '29' } },

    // Flat sibling buttons "29" with coordinates via options.boundsByBackendNodeId
    { nodeId: 'flat-cal', backendDOMNodeId: 30, role: { value: 'region' }, name: { value: 'Quick Picker' }, childIds: ['fb-1', 'fb-2'] },
    { nodeId: 'fb-1', backendDOMNodeId: 31, role: { value: 'button' }, name: { value: '29' } },
    { nodeId: 'fb-2', backendDOMNodeId: 32, role: { value: 'button' }, name: { value: '29' }, properties: [{ name: 'focused', value: { value: true } }] },
  ];

  const boundsByBackendNodeId = new Map([
    [31, { x: 100, y: 140, width: 40, height: 20 }], // center 120,150
    [32, [320, 340, 360, 340, 360, 360, 320, 360]], // CDP quad -> center 340,350
  ]);
  const calOutline = buildOutline(calNodes, cdpIdOf, 200, { boundsByBackendNodeId });
  const calText = renderOutline(calOutline.allLines);

  // Calendar gridcell "29" merged from StaticText gets @x,y instead of bogus hint="row:28"/"row:24"
  const gc29a = calOutline.allLines.find(l => l.id === `${TAB_KEY}:14`);
  const gc29b = calOutline.allLines.find(l => l.id === `${TAB_KEY}:19`);
  assert.equal(gc29a.text, 'gridcell "29" @132,176', `unexpected first 29:\n${calText}`);
  assert.equal(gc29b.text, 'gridcell "29" @276,336 (selected)', `selected calendar 29 should merge StaticText and place @x,y before (selected):\n${calText}`);
  assert.ok(!gc29a.text.includes('hint="row:28"'), 'must not use neighboring calendar date number as row label');
  assert.ok(!gc29b.text.includes('hint="row:24"'), 'must not use neighboring calendar date number as row label');
  assert.ok(calText.includes(`[${TAB_KEY}:31] button "29" @120,150`), `first flat button "29" should carry @120,150:\n${calText}`);
  assert.ok(calText.includes(`[${TAB_KEY}:32] button "29" @340,350 (focused)`), `second flat button "29" should place @340,350 before (focused):\n${calText}`);
  assert.equal(gc29a.key, `${TAB_KEY}:14`, 'disambiguation post-pass must preserve stable line.key');
  assert.equal(gc29b.key, `${TAB_KEY}:19`, 'disambiguation post-pass must preserve stable line.key');

  // Part B: Data table with numeric index column + semantic label column (including link inside cell)
  //         + same-row colliding duplicate "编辑" buttons disambiguated by @x,y.
  const tblNodes = [
    { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Users' }, childIds: ['tbl'] },
    { nodeId: 'tbl', backendDOMNodeId: 50, role: { value: 'table' }, childIds: ['r1', 'r2', 'r3'] },

    // Row 1: index "1", name "张三", button "编辑"
    { nodeId: 'r1', backendDOMNodeId: 51, role: { value: 'row' }, childIds: ['r1-idx', 'r1-name', 'r1-act'] },
    { nodeId: 'r1-idx', backendDOMNodeId: 52, role: { value: 'cell' }, childIds: ['r1-idx-t'] },
    { nodeId: 'r1-idx-t', backendDOMNodeId: 53, role: { value: 'StaticText' }, name: { value: '1' } },
    { nodeId: 'r1-name', backendDOMNodeId: 54, role: { value: 'cell' }, childIds: ['r1-name-t'] },
    { nodeId: 'r1-name-t', backendDOMNodeId: 55, role: { value: 'StaticText' }, name: { value: '张三' } },
    { nodeId: 'r1-act', backendDOMNodeId: 56, role: { value: 'cell' }, childIds: ['r1-edit'] },
    { nodeId: 'r1-edit', backendDOMNodeId: 57, role: { value: 'button' }, name: { value: '编辑' }, bounds: { x: 600, y: 100, width: 60, height: 28 } },

    // Row 2: index "2", cell wrapping link "李四", button "编辑"
    { nodeId: 'r2', backendDOMNodeId: 61, role: { value: 'row' }, childIds: ['r2-idx', 'r2-name', 'r2-act'] },
    { nodeId: 'r2-idx', backendDOMNodeId: 62, role: { value: 'cell' }, childIds: ['r2-idx-t'] },
    { nodeId: 'r2-idx-t', backendDOMNodeId: 63, role: { value: 'StaticText' }, name: { value: '2' } },
    { nodeId: 'r2-name', backendDOMNodeId: 64, role: { value: 'cell' }, childIds: ['r2-name-lnk'] },
    { nodeId: 'r2-name-lnk', backendDOMNodeId: 65, role: { value: 'link' }, name: { value: '李四' } },
    { nodeId: 'r2-act', backendDOMNodeId: 66, role: { value: 'cell' }, childIds: ['r2-edit'] },
    { nodeId: 'r2-edit', backendDOMNodeId: 67, role: { value: 'button' }, name: { value: '编辑' }, bounds: { x: 600, y: 150, width: 60, height: 28 } },

    // Row 3: two colliding "编辑" buttons inside the SAME row ("王五") -> both get row:王五 AND distinct @x,y!
    { nodeId: 'r3', backendDOMNodeId: 71, role: { value: 'row' }, childIds: ['r3-name', 'r3-act1', 'r3-act2'] },
    { nodeId: 'r3-name', backendDOMNodeId: 72, role: { value: 'cell' }, name: { value: '王五' } },
    { nodeId: 'r3-act1', backendDOMNodeId: 73, role: { value: 'cell' }, childIds: ['r3-edit1'] },
    { nodeId: 'r3-edit1', backendDOMNodeId: 74, role: { value: 'button' }, name: { value: '编辑' }, bounds: { x: 500, y: 200, width: 60, height: 28 } },
    { nodeId: 'r3-act2', backendDOMNodeId: 75, role: { value: 'cell' }, childIds: ['r3-edit2'] },
    { nodeId: 'r3-edit2', backendDOMNodeId: 76, role: { value: 'button' }, name: { value: '编辑' }, bounds: { x: 620, y: 200, width: 60, height: 28 } },
  ];

  const tblOutline = buildOutline(tblNodes, cdpIdOf, 200);
  const tblText = renderOutline(tblOutline.allLines);

  assert.ok(tblText.includes(`[${TAB_KEY}:57] button "编辑" hint="row:张三"`), `row 1 edit should skip numeric index "1" and pick "张三":\n${tblText}`);
  assert.ok(tblText.includes(`[${TAB_KEY}:67] button "编辑" hint="row:李四"`), `row 2 edit should pierce cell->link and pick "李四":\n${tblText}`);
  assert.ok(tblText.includes(`[${TAB_KEY}:74] button "编辑" hint="row:王五" @530,214`), `same-row duplicate #1 gets @x,y:\n${tblText}`);
  assert.ok(tblText.includes(`[${TAB_KEY}:76] button "编辑" hint="row:王五" @650,214`), `same-row duplicate #2 gets @x,y:\n${tblText}`);
});

// ============================================================================
// 7. Real-world scale byte-reduction benchmark (assert >= 50% byte savings)
// ============================================================================

test('Benchmark: realistic CDP table + navigation list + static content page achieves >= 50% byte reduction vs pre-Iter3 verbose format', () => {
  // Build a realistic page with:
  // - Top navigation (list -> 25 single-child listitems -> link)
  // - Data table (80 rows x 6 cells: 5 unnamed cell->StaticText with backendDOMNodeId + 1 action button)
  // - Sidebar region (15 headings + 30 static text paragraphs + 10 images + 15 single-child listitems)
  let seq = 1000;
  const nextId = () => seq++;
  const nodes = [];
  const rootChildren = [];
  nodes.push({ nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Admin Console' }, childIds: rootChildren });

  // Navigation list
  const navId = 'nav';
  const navListId = 'nav-list';
  const navItems = [];
  rootChildren.push(navId);
  nodes.push({ nodeId: navId, backendDOMNodeId: nextId(), role: { value: 'navigation' }, name: { value: 'Top Navigation' }, childIds: [navListId] });
  nodes.push({ nodeId: navListId, backendDOMNodeId: nextId(), role: { value: 'list' }, childIds: navItems });
  for (let i = 0; i < 25; i++) {
    const li = `nav-li-${i}`;
    const lnk = `nav-lnk-${i}`;
    navItems.push(li);
    nodes.push({ nodeId: li, backendDOMNodeId: nextId(), role: { value: 'listitem' }, childIds: [lnk] });
    nodes.push({ nodeId: lnk, backendDOMNodeId: nextId(), role: { value: 'link' }, name: { value: `Section ${i + 1}` } });
  }

  // Main table
  const mainId = 'main';
  const mainChildren = [];
  rootChildren.push(mainId);
  nodes.push({ nodeId: mainId, backendDOMNodeId: nextId(), role: { value: 'main' }, name: { value: 'Orders Table' }, childIds: mainChildren });

  const tblId = 'tbl';
  const tblRows = [];
  mainChildren.push(tblId);
  nodes.push({ nodeId: tblId, backendDOMNodeId: nextId(), role: { value: 'table' }, childIds: tblRows });

  // Header row
  const hdrRow = 'hdr-row';
  const hdrCells = [];
  tblRows.push(hdrRow);
  nodes.push({ nodeId: hdrRow, backendDOMNodeId: nextId(), role: { value: 'row' }, childIds: hdrCells });
  for (const col of ['Order', 'Customer', 'Status', 'Amount', 'Updated', 'Action']) {
    const th = `th-${col}`;
    const thT = `th-${col}-t`;
    hdrCells.push(th);
    nodes.push({ nodeId: th, backendDOMNodeId: nextId(), role: { value: 'columnheader' }, childIds: [thT] });
    nodes.push({ nodeId: thT, backendDOMNodeId: nextId(), role: { value: 'StaticText' }, name: { value: col } });
  }

  // 80 data rows
  for (let r = 0; r < 80; r++) {
    const rowId = `r-${r}`;
    const cellIds = [];
    tblRows.push(rowId);
    nodes.push({ nodeId: rowId, backendDOMNodeId: nextId(), role: { value: 'row' }, childIds: cellIds });
    const vals = [`ORD-${10000 + r}`, `Customer ${r}`, r % 2 === 0 ? 'Shipped' : 'Processing', `$${(120 + r * 3.5).toFixed(2)}`, `2026-12-${String((r % 28) + 1).padStart(2, '0')}`];
    for (let c = 0; c < vals.length; c++) {
      const cid = `r-${r}-c-${c}`;
      const tid = `r-${r}-t-${c}`;
      cellIds.push(cid);
      nodes.push({ nodeId: cid, backendDOMNodeId: nextId(), role: { value: 'cell' }, childIds: [tid] });
      nodes.push({ nodeId: tid, backendDOMNodeId: nextId(), role: { value: 'StaticText' }, name: { value: vals[c] } });
    }
    const actCell = `r-${r}-act`;
    const actBtn = `r-${r}-btn`;
    cellIds.push(actCell);
    nodes.push({ nodeId: actCell, backendDOMNodeId: nextId(), role: { value: 'cell' }, childIds: [actBtn] });
    nodes.push({ nodeId: actBtn, backendDOMNodeId: nextId(), role: { value: 'button' }, name: { value: 'Details' } });
  }

  // Sidebar static content
  const sideId = 'side';
  const sideKids = [];
  rootChildren.push(sideId);
  nodes.push({ nodeId: sideId, backendDOMNodeId: nextId(), role: { value: 'complementary' }, name: { value: 'Sidebar' }, childIds: sideKids });
  for (let i = 0; i < 15; i++) {
    const h = `sh-${i}`, p = `sp-${i}`, img = `si-${i}`;
    sideKids.push(h, p, img);
    nodes.push({ nodeId: h, backendDOMNodeId: nextId(), role: { value: 'heading' }, name: { value: `Metric Group ${i}` } });
    nodes.push({ nodeId: p, backendDOMNodeId: nextId(), role: { value: 'StaticText' }, name: { value: `Aggregated telemetry summary value ${i * 17}` } });
    nodes.push({ nodeId: img, backendDOMNodeId: nextId(), role: { value: 'image' }, name: { value: `Sparkline ${i}` } });
  }

  // Simulate pre-Iter3 verbose baseline on the exact same AXTree:
  // - 2-space indentation
  // - [t<16hex>:<id>] on every node with backendDOMNodeId
  // - NO cell->StaticText merge (broken !childLine.id check)
  // - NO single-child listitem collapse
  const byId = new Map(nodes.map(n => [n.nodeId, n]));
  const baselineLines = [];
  const walkBaseline = (ids, depth) => {
    for (const nid of ids ?? []) {
      const n = byId.get(nid);
      if (!n) continue;
      const r = n.role.value === 'StaticText' ? 'text' : n.role.value;
      const id = cdpIdOf(n.backendDOMNodeId);
      const nm = n.name?.value ? ` "${n.name.value}"` : '';
      baselineLines.push(`${'  '.repeat(depth)}${id ? `[${id}] ` : ''}${r}${nm}`);
      walkBaseline(n.childIds, depth + 1);
    }
  };
  walkBaseline(rootChildren, 0);
  const baselineText = baselineLines.join('\n');
  const baselineBytes = Buffer.byteLength(baselineText, 'utf8');

  const built = buildOutline(nodes, cdpIdOf, Number.MAX_SAFE_INTEGER);
  const compactText = renderOutline(built.allLines);
  const compactBytes = Buffer.byteLength(compactText, 'utf8');
  const savedBytes = baselineBytes - compactBytes;
  const reductionPct = (savedBytes / baselineBytes) * 100;

  console.log(
    `[Benchmark] lines: ${baselineLines.length} -> ${built.allLines.length}, ` +
    `bytes: ${baselineBytes} -> ${compactBytes} (saved ${savedBytes} B, -${reductionPct.toFixed(1)}%)`,
  );

  // Verify >= 50% byte reduction AND 100% interactive fidelity (all 25 nav links + 80 Details buttons keep [id])
  assert.ok(reductionPct >= 50, `expected >= 50% byte reduction, got ${reductionPct.toFixed(1)}%`);
  assert.ok(built.allLines.length < baselineLines.length * 0.65, `expected significant line reduction: ${baselineLines.length} -> ${built.allLines.length}`);
  const interactiveLinks = (compactText.match(new RegExp(`\\[${TAB_KEY}:\\d+\\] link "Section `, 'g')) ?? []).length;
  const interactiveButtons = (compactText.match(new RegExp(`\\[${TAB_KEY}:\\d+\\] button "Details"`, 'g')) ?? []).length;
  assert.equal(interactiveLinks, 25, 'all 25 navigation links must keep their [id]');
  assert.equal(interactiveButtons, 80, 'all 80 row Details buttons must keep their [id]');
  // Verify every row's customer data text is preserved verbatim
  assert.ok(compactText.includes('cell "ORD-10079"') && compactText.includes('cell "Customer 79"'), 'all cell texts preserved');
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
console.log(`\nSummary: ${passed}/${tests.length} v7-iter3-w03-outline tests passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
