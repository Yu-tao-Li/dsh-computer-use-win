// #136: browser batch steps that name their element by what the page shows
// (target) and check the page (expect), so "read the rows, act only on the
// matching ones, confirm" is one call. First the matcher on fixed
// accessibility trees, then the whole flow in real headless Chromium on a
// list that, like a virtual list, draws its rows again after every change.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserLane, locatePageNodes, runBatchExpect } from '../mcp/browser.mjs';
import { BrowserFrames } from '../mcp/browser-frames.mjs';
import { McpTestClient } from './mcp-test-client.mjs';
import { scaleTimeout } from './wave6/telemetry.mjs';
import '../extension/page-operations.js';
import '../extension/debug-policy.js';

let serial = 0;
const node = (role, name, children = [], extra = {}) => ({ role, name, children, extra });
const states = values => ({ properties: Object.entries(values).map(([name, value]) => ({ name, value: { type: 'tristate', value } })) });
function axTree(spec, frame = 'main') {
  const nodes = [];
  const add = item => {
    const id = ++serial, nodeId = `${frame}|${id}`;
    const ax = { nodeId, role: { value: item.role }, ...(item.name !== undefined ? { name: { value: item.name } } : {}), backendDOMNodeId: id, ...item.extra };
    nodes.push(ax);
    ax.childIds = item.children.map(add);
    return nodeId;
  };
  add(spec);
  return nodes;
}
const box = checked => node('checkbox', '', [], states({ checked: String(checked) }));
const page = axTree(node('RootWebArea', 'Fixture title', [
  node('generic', undefined, [node('StaticText', '共 4 项')]),
  node('row', undefined, [box(false), node('StaticText', '名称')]),
  node('generic', undefined, [
    node('generic', undefined, [box(false), node('StaticText', 'Movie A.mkv'), node('StaticText', '1.2 GB')]),
    node('generic', undefined, [box(false), node('StaticText', 'Show B.mkv')]),
    node('generic', undefined, [box(false), node('generic', undefined, [node('StaticText', 'Movie C.mkv')])]),
    node('generic', undefined, [box(true), node('StaticText', 'Movie D.mkv')])
  ]),
  node('button', '确定', [node('StaticText', '确定')]),
  node('link', 'Movie trailer', [node('StaticText', 'Movie trailer', [node('InlineTextBox', 'Movie trailer')])]),
  node('StaticText', 'ignored text', [], { ignored: true })
]));
const names = found => found.matches.map(hit => hit.node.name?.value);
const rows = found => found.matches.map(hit => hit.row);
const matcher = {};

// A row is the largest part of the tree that holds one element of the type:
// the header checkbox's row is the header, and nested text still belongs.
let found = locatePageNodes(page, { rowText: 'movie', controlType: 'checkbox' });
assert.equal(found.count, 3);
assert.deepEqual(rows(found), ['Movie A.mkv 1.2 GB', 'Movie C.mkv', 'Movie D.mkv']);
assert.equal(locatePageNodes(page, { rowText: 'movie', controlType: 'checkbox', checked: false }).count, 2);
assert.deepEqual(rows(locatePageNodes(page, { rowText: 'MOVIE  d', controlType: 'CheckBox', checked: true })), ['Movie D.mkv'], 'Case and spaces fold as in find');
assert.equal(locatePageNodes(page, { rowText: '名称', controlType: 'checkbox' }).count, 1);
matcher.rows = true;

// A name taken from the contents counts once, as the outer element.
found = locatePageNodes(page, { text: '确定' });
assert.equal(found.count, 1); assert.equal(found.matches[0].node.role.value, 'button');
assert.equal(locatePageNodes(page, { text: '确定', controlType: 'text' }).matches[0].node.role.value, 'StaticText');
assert.deepEqual(names(locatePageNodes(page, { text: 'movie' })), ['Movie A.mkv', 'Movie C.mkv', 'Movie D.mkv', 'Movie trailer']);
assert.equal(locatePageNodes(page, { text: 'movie a.mkv', exact: true }).count, 1);
assert.equal(locatePageNodes(page, { text: 'Movie', exact: true }).count, 0);
matcher.text = true;

// The page itself, ignored nodes and inline text boxes are not targets.
assert.equal(locatePageNodes(page, { text: 'Fixture title' }).count, 0);
assert.equal(locatePageNodes(page, { text: 'Fixture title', controlType: 'document' }).count, 1);
assert.equal(locatePageNodes(page, { text: 'ignored text' }).count, 0);
found = locatePageNodes(page, { text: 'movie' }, 2);
assert.equal(found.count, 4); assert.equal(found.matches.length, 2, 'count covers every match; matches stop at the limit');
matcher.limits = true;

// Negative case: a single checkbox in a div-soup page with no semantic row and
// no peer checkbox must NOT treat the entire page (including a sidebar) as its row.
const singleNoRow = axTree(node('RootWebArea', 'One', [
  node('generic', undefined, [node('StaticText', 'Picker'), node('StaticText', 'Movie')]),
  node('generic', undefined, [box(false), node('StaticText', 'Show B.mkv')])
]));
assert.equal(locatePageNodes(singleNoRow, { rowText: 'Movie', controlType: 'checkbox' }).count, 0, 'Single-control div-soup page must fail closed instead of matching sidebar text');
// A single row WITH an explicit semantic row role still resolves cleanly and ignores sidebar text.
const singleSemantic = axTree(node('RootWebArea', 'OneSemantic', [
  node('generic', undefined, [node('StaticText', 'SidebarOnly')]),
  node('list', undefined, [
    node('listitem', undefined, [box(false), node('StaticText', 'Movie A.mkv')])
  ])
]));
assert.equal(locatePageNodes(singleSemantic, { rowText: 'Movie A', controlType: 'checkbox' }).count, 1);
assert.equal(locatePageNodes(singleSemantic, { rowText: 'SidebarOnly', controlType: 'checkbox' }).count, 0);
// Semantic table row with multiple buttons per row: rowText + text finds the exact button.
const multiBtnTable = axTree(node('RootWebArea', 'Table', [
  node('table', undefined, [
    node('row', undefined, [node('StaticText', 'Movie A.mkv'), node('button', 'Download'), node('button', 'Delete')]),
    node('row', undefined, [node('StaticText', 'Show B.mkv'), node('button', 'Download'), node('button', 'Delete')])
  ])
]));
found = locatePageNodes(multiBtnTable, { rowText: 'Movie A', controlType: 'button', text: 'Download' });
assert.equal(found.count, 1);
assert.equal(found.matches[0].node.name.value, 'Download');
assert.match(found.matches[0].row, /Movie A\.mkv/);
// Div-soup rows with multiple buttons per row also work when text narrows the peer button.
const multiBtnDiv = axTree(node('RootWebArea', 'DivTable', [
  node('generic', undefined, [
    node('generic', undefined, [node('StaticText', 'Movie A.mkv'), node('button', 'Download'), node('button', 'Delete')]),
    node('generic', undefined, [node('StaticText', 'Show B.mkv'), node('button', 'Download'), node('button', 'Delete')])
  ])
]));
assert.equal(locatePageNodes(multiBtnDiv, { rowText: 'Movie A', controlType: 'button', text: 'Download' }).count, 1);
// Negative case (Codex P1.2): a single non-semantic file row plus sidebar
// text "Movie" inside an outer generic container AND an unrelated settings
// checkbox elsewhere on the page must NOT borrow the unrelated checkbox to
// claim "Movie Show B.mkv" as a row.
const crossSectionBorrow = axTree(node('RootWebArea', 'App', [
  node('generic', undefined, [
    node('generic', undefined, [
      node('generic', undefined, [node('StaticText', 'Movie')]),
      node('generic', undefined, [box(false), node('StaticText', 'Show B.mkv')])
    ]),
    node('generic', undefined, [box(false), node('StaticText', 'Dark mode')])
  ])
]));
assert.equal(locatePageNodes(crossSectionBorrow, { rowText: 'Movie', controlType: 'checkbox' }).count, 0, 'Must not borrow unrelated settings checkbox across layout panes');
const crossSectionSameDepth = axTree(node('RootWebArea', 'AppSameDepth', [
  node('generic', undefined, [
    node('generic', undefined, [
      node('generic', undefined, [node('StaticText', 'Movie')]),
      node('generic', undefined, [box(false), node('StaticText', 'Show B.mkv')])
    ]),
    node('generic', undefined, [
      node('generic', undefined, [box(false), node('StaticText', 'Dark mode')])
    ])
  ])
]));
assert.equal(locatePageNodes(crossSectionSameDepth, { rowText: 'Movie', controlType: 'checkbox' }).count, 0, 'Must not match asymmetric layout pane even at equal nesting depth');
matcher.rowBoundaries = true;

// A frame's tree hangs under its iframe, as BrowserFrames.readAX links it.
const main = axTree(node('RootWebArea', 'Main', [node('StaticText', 'ParentOnly'), node('Iframe', 'netdisk')]), 'main');
const child = axTree(node('RootWebArea', 'Netdisk', [
  node('generic', undefined, [
    node('generic', undefined, [box(false), node('StaticText', 'Movie E.mkv')]),
    node('generic', undefined, [box(false), node('StaticText', 'Show F.mkv')])
  ])
]), 'child');
main.find(item => item.role.value === 'Iframe').childIds.push(child[0].nodeId);
found = locatePageNodes([...main, ...child], { rowText: 'movie e', controlType: 'checkbox' });
assert.equal(found.count, 1); assert.ok(found.matches[0].node.nodeId.startsWith('child|'));
// Cross-frame isolation: child iframe must never pull parent frame text into its row.
assert.equal(locatePageNodes([...main, ...child], { rowText: 'ParentOnly', controlType: 'checkbox' }).count, 0);
// A malformed tree that points back at its root still ends.
const loop = axTree(node('RootWebArea', 'Loop', [node('generic', undefined, [box(false), node('StaticText', 'Cycle row')])]));
loop[1].childIds.push(loop[0].nodeId);
assert.ok(locatePageNodes(loop, { rowText: 'cycle', controlType: 'checkbox' }).count <= 1);
matcher.frames = true;

// Nested semantic sub-lists, sub-tables and treeitems must NOT bleed their text
// into the outer row's text, even when Chromium synthesizes a contents-derived
// name on the outer row; explicit non-contents labels (e.g. aria-label) stay.
{
  const nestedList = axTree(node('RootWebArea', 'Nested', [
    node('list', undefined, [
      node('listitem', undefined, [
        box(false),
        node('StaticText', 'Outer-A'),
        node('list', undefined, [
          node('listitem', 'Marker-Nested', [node('StaticText', 'Marker-Nested')])
        ])
      ], { name: { value: 'Outer-A Marker-Nested', sources: [{ type: 'contents', value: { value: 'Outer-A Marker-Nested' } }] } }),
      node('listitem', 'Outer-NoSources Marker-NoSources', [
        box(false),
        node('StaticText', 'Outer-NoSources'),
        node('list', undefined, [
          node('listitem', undefined, [box(false), node('StaticText', 'Marker-NoSources')])
        ])
      ]),
      node('listitem', undefined, [
        box(false),
        node('list', undefined, [
          node('listitem', undefined, [node('StaticText', 'Marker-AriaChild')])
        ])
      ], { name: { value: 'Outer-CustomLabel', sources: [{ type: 'attribute', attribute: 'aria-label', value: { value: 'Outer-CustomLabel' } }, { type: 'contents', superseded: true, value: { value: 'Marker-AriaChild' } }] } })
    ])
  ]));
  assert.equal(locatePageNodes(nestedList, { rowText: 'Marker-Nested', controlType: 'checkbox' }).count, 0, 'Outer listitem must not inherit nested list text');
  const outerA = locatePageNodes(nestedList, { rowText: 'Outer-A', controlType: 'checkbox' });
  assert.equal(outerA.count, 1);
  assert.equal(outerA.matches[0].row, 'Outer-A');
  const innerOnly = locatePageNodes(nestedList, { rowText: 'Marker-NoSources', controlType: 'checkbox' });
  assert.equal(innerOnly.count, 1, 'Only the inner checkbox matches Marker-NoSources');
  assert.equal(innerOnly.matches[0].row, 'Marker-NoSources');
  const outerOnly = locatePageNodes(nestedList, { rowText: 'Outer-NoSources', controlType: 'checkbox' });
  assert.equal(outerOnly.count, 1, 'Only the outer checkbox matches Outer-NoSources');
  assert.equal(outerOnly.matches[0].row, 'Outer-NoSources');
  assert.notEqual(innerOnly.matches[0].container.nodeId, outerOnly.matches[0].container.nodeId, 'Inner and outer rows bind to distinct list containers');
  assert.equal(locatePageNodes(nestedList, { rowText: 'Outer-CustomLabel', controlType: 'checkbox' }).count, 1, 'Explicit aria-label on pruned outer row stays');
  assert.equal(locatePageNodes(nestedList, { rowText: 'Marker-AriaChild', controlType: 'checkbox' }).count, 0, 'Nested child text still pruned when outer row has aria-label');

  // Nested table inside tr and nested treeitem inside group inside treeitem.
  const nestedTableAndTree = axTree(node('RootWebArea', 'NestedTableTree', [
    node('table', undefined, [
      node('row', 'Outer-RowCell Inner-TD', [
        node('cell', undefined, [box(false), node('StaticText', 'Outer-RowCell')]),
        node('cell', undefined, [
          node('table', undefined, [
            node('row', undefined, [node('cell', undefined, [node('StaticText', 'Inner-TD')])])
          ])
        ])
      ])
    ]),
    node('tree', undefined, [
      node('treeitem', 'Outer-Tree Inner-Leaf', [
        box(false),
        node('StaticText', 'Outer-Tree'),
        node('group', 'Inner-Leaf', [
          node('treeitem', 'Inner-Leaf', [node('StaticText', 'Inner-Leaf')])
        ])
      ])
    ])
  ]));
  assert.equal(locatePageNodes(nestedTableAndTree, { rowText: 'Inner-TD', controlType: 'checkbox' }).count, 0, 'Outer tr must not bleed nested table text');
  assert.equal(locatePageNodes(nestedTableAndTree, { rowText: 'Outer-RowCell', controlType: 'checkbox' }).count, 1);
  assert.equal(locatePageNodes(nestedTableAndTree, { rowText: 'Inner-Leaf', controlType: 'checkbox' }).count, 0, 'Outer treeitem must not bleed nested treeitem inside group');
  assert.equal(locatePageNodes(nestedTableAndTree, { rowText: 'Outer-Tree', controlType: 'checkbox' }).count, 1);

  // Truncated row text (>2000 chars), including a single over-2000 segment,
  // must flag rowTruncated and omit rowIdentity (failing closed on redraw)
  // while keeping origRowSig so un-redrawn static rows still work.
  const longText = 'LongRow ' + 'x'.repeat(2050);
  const longTree = axTree(node('RootWebArea', 'Long', [
    node('list', undefined, [
      node('listitem', undefined, [box(false), node('StaticText', longText)])
    ])
  ]));
  const longHit = locatePageNodes(longTree, { rowText: 'LongRow', controlType: 'checkbox' });
  assert.equal(longHit.count, 1);
  assert.equal(longHit.matches[0].rowTruncated, true);
  assert.equal(longHit.matches[0].rowIdentity, undefined);
  assert.ok(longHit.matches[0].origRowSig, 'Static original row keeps full-content signature');

  // Structured rowIdentity preserves case, spaces and column boundaries while skipping ListMarker.
  const segTree = axTree(node('RootWebArea', 'Segments', [
    node('list', undefined, [
      node('listitem', undefined, [node('ListMarker', '1. '), box(false), node('StaticText', 'File A'), node('StaticText', 'B C')]),
      node('listitem', undefined, [node('ListMarker', '2. '), box(false), node('StaticText', 'File A B'), node('StaticText', 'C')]),
      node('listitem', undefined, [box(false), node('StaticText', 'File Project 1.xlsx')]),
      node('listitem', undefined, [box(false), node('StaticText', 'File Project1.xlsx')]),
      node('listitem', undefined, [box(false), node('StaticText', 'File Budget.xlsx')]),
      node('listitem', undefined, [box(false), node('StaticText', 'File budget.xlsx')])
    ])
  ]));
  const segHits = locatePageNodes(segTree, { rowText: 'File', controlType: 'checkbox' }).matches;
  assert.equal(segHits.length, 6);
  assert.equal(new Set(segHits.map(hit => hit.rowIdentity)).size, 6, 'rowIdentity must distinguish column split, whitespace, and case');
  assert.equal(segHits[0].row.includes('1.'), false, 'ListMarker must not enter row text or identity');

  // A semantic container lacking backendDOMNodeId must fail closed (origAncestors/redrawContainers null).
  const missingContainerId = axTree(node('RootWebArea', 'NoBackendContainer', [
    node('list', undefined, [
      node('listitem', undefined, [box(false), node('StaticText', 'File 1')])
    ], { backendDOMNodeId: undefined })
  ]));
  const missingFound = locatePageNodes(missingContainerId, { rowText: 'File 1', controlType: 'checkbox' });
  assert.equal(missingFound.count, 1);
  assert.equal(missingFound.matches[0].origAncestors, null, 'Missing container backendDOMNodeId must fail closed');
  assert.equal(missingFound.matches[0].redrawContainers, null);

  // Sibling lists bind matches to distinct containers.
  const twoLists = axTree(node('RootWebArea', 'TwoLists', [
    node('list', undefined, [node('listitem', undefined, [box(false), node('StaticText', 'File 2')])]),
    node('list', undefined, [node('listitem', undefined, [box(false), node('StaticText', 'File 2')])])
  ]));
  const twoFound = locatePageNodes(twoLists, { rowText: 'File 2', controlType: 'checkbox' });
  assert.equal(twoFound.count, 2);
  assert.notEqual(twoFound.matches[0].container.nodeId, twoFound.matches[1].container.nodeId);

  // Production extension/debug-policy.js AXValue filtering strips name.sources:
  // verify pruned rows reject unverified non-StaticText names (wrap-label,
  // for-label, input-aria-labelledby, sibling-aria-labelledby) while preserving
  // clean StaticText (pruned-positive) and normal unpruned <label>/aria-label rows.
  const extFilter = async rawNodes => {
    const res = await globalThis.dshDebugPolicy.command('Accessibility.getFullAXTree', {}, async method => {
      if (method === 'Accessibility.getFullAXTree') return { nodes: rawNodes };
      return { node: { attributes: [] } };
    });
    return res.nodes;
  };
  const extWrapLabel = await extFilter(axTree(node('RootWebArea', 'ExtWrap', [
    node('list', undefined, [
      node('listitem', undefined, [
        node('LabelText', undefined, [
          node('checkbox', undefined, [], {
            ...states({ checked: 'false' }),
            name: { type: 'computedString', value: 'ParentChildOnly77', sources: [{ type: 'relatedElement', nativeSource: 'labelwrapped', value: { type: 'computedString', value: 'ParentChildOnly77' } }] }
          }),
          node('StaticText', 'Parent'),
          node('list', undefined, [node('listitem', undefined, [node('StaticText', 'ChildOnly77')])])
        ])
      ])
    ])
  ])));
  assert.equal(extWrapLabel.some(n => n.name?.sources), false, 'Production extension debug-policy strips AXValue.sources');
  assert.equal(locatePageNodes(extWrapLabel, { rowText: 'ChildOnly77', controlType: 'checkbox' }).count, 0, 'Extension-filtered wrap-label must NEVER match pruned child text');
  assert.equal(locatePageNodes(extWrapLabel, { rowText: 'Parent', controlType: 'checkbox' }).count, 1, 'Extension-filtered row still matches clean local StaticText');
  const extInputLabelledBy = await extFilter(axTree(node('RootWebArea', 'ExtInputLbl', [
    node('list', undefined, [
      node('listitem', undefined, [
        node('checkbox', undefined, [], { ...states({ checked: 'false' }), name: { type: 'computedString', value: 'ChildOnly77' }, properties: [{ name: 'labelledby', value: {} }] }),
        node('StaticText', 'Parent'),
        node('list', undefined, [node('listitem', undefined, [node('StaticText', 'ChildOnly77')])])
      ])
    ])
  ])));
  assert.equal(locatePageNodes(extInputLabelledBy, { rowText: 'ChildOnly77', controlType: 'checkbox' }).count, 0, 'Extension-filtered input aria-labelledby must NEVER match pruned child text');
  const extNormalUnpruned = await extFilter(axTree(node('RootWebArea', 'ExtNormal', [
    node('list', undefined, [
      node('listitem', undefined, [
        node('checkbox', undefined, [], { ...states({ checked: 'false' }), name: { type: 'computedString', value: 'Movie A' } })
      ])
    ])
  ])));
  assert.equal(locatePageNodes(extNormalUnpruned, { rowText: 'Movie A', controlType: 'checkbox' }).count, 1, 'Normal unpruned rows keep checkbox label matching under extension filtering');
  // Unpruned row with cross-row aria-labelledby under extension filtering (sources stripped,
  // labelledby property kept) must NOT borrow sibling row text, while local StaticText still passes.
  const extSiblingIdref = await extFilter(axTree(node('RootWebArea', 'ExtSiblingIdref', [
    node('list', undefined, [
      node('listitem', undefined, [
        node('StaticText', 'File X'),
        node('checkbox', undefined, [], { ...states({ checked: 'false' }), name: { type: 'computedString', value: 'File Y' }, properties: [{ name: 'labelledby', value: {} }] })
      ]),
      node('listitem', undefined, [node('StaticText', 'File Y')])
    ])
  ])));
  assert.equal(locatePageNodes(extSiblingIdref, { rowText: 'File Y', controlType: 'checkbox' }).count, 0, 'Extension-filtered unpruned row must reject unverified labelledby pointing outside the row');
  const extLocalIdref = await extFilter(axTree(node('RootWebArea', 'ExtLocalIdref', [
    node('list', undefined, [
      node('listitem', undefined, [
        node('StaticText', 'File Y'),
        node('checkbox', undefined, [], { ...states({ checked: 'false' }), name: { type: 'computedString', value: 'File Y' }, properties: [{ name: 'labelledby', value: {} }] })
      ])
    ])
  ])));
  assert.equal(locatePageNodes(extLocalIdref, { rowText: 'File Y', controlType: 'checkbox' }).count, 1, 'Extension-filtered row with local StaticText still matches');
}
matcher.nestedRowPruningAndScopeContainers = true;

// Deterministic unit tests for runBatchExpect (Codex P1.3):
// 1) timeoutMs=0 with generation mismatch between locate and state MUST fail, never pass on stale doc.
{
  let t = 1000;
  const res = await runBatchExpect({
    locator: { text: 'Ready' }, min: 1, max: 50, timeoutMs: 0, deadline: 5000, batchDeadline: 5000,
    locate: async () => ({ count: 1, document: 'doc-1', load: 1, matches: [] }),
    state: async () => ({ document: 'doc-2', load: 2, closed: false, dialog: false }),
    isCancelled: () => false, wait: async () => true, classifyError: () => 'error', now: () => t,
  });
  assert.equal(res.ok, false, 'Must refuse stale-generation match when timeoutMs=0');
  assert.equal(res.reason, 'expectation');
  assert.equal(res.staleDocument, true);
}
// 2) Positive timeoutMs propagates bounded per-read timeout and retries once generation settles.
{
  let t = 1000, calls = 0;
  const locateTimeouts = [], stateTimeouts = [];
  const res = await runBatchExpect({
    locator: { text: 'Ready' }, min: 1, max: 50, timeoutMs: 250, deadline: 10000, batchDeadline: 10000,
    locate: async (_loc, ms) => {
      locateTimeouts.push(ms);
      calls++;
      return { count: 1, document: calls === 1 ? 'doc-1' : 'doc-2', load: calls === 1 ? 1 : 2, matches: [] };
    },
    state: async (ms) => {
      stateTimeouts.push(ms);
      t += 50;
      return { document: 'doc-2', load: 2, closed: false, dialog: false };
    },
    isCancelled: () => false, wait: async () => true, classifyError: () => 'error', now: () => t,
  });
  assert.equal(res.ok, true);
  assert.equal(calls, 2);
  assert.equal(res.syncedBefore.document, 'doc-2');
  assert.ok(locateTimeouts.every(ms => ms >= 100 && ms <= 250), `Bounded locate timeouts: ${locateTimeouts}`);
  assert.ok(stateTimeouts.every(ms => ms >= 100 && ms <= 250), `Bounded state timeouts: ${stateTimeouts}`);
}
// 3) Cancellation happening during the final state() read must return cancelled (never ok).
{
  let cancelled = false;
  const res = await runBatchExpect({
    locator: { text: 'Ready' }, min: 1, max: 50, timeoutMs: 500, deadline: 10000, batchDeadline: 10000,
    locate: async () => ({ count: 1, document: 'doc-1', load: 1, matches: [] }),
    state: async () => { cancelled = true; return { document: 'doc-1', load: 1, closed: false, dialog: false }; },
    isCancelled: () => cancelled, wait: async () => true, classifyError: () => 'error', now: () => 1000,
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'cancelled');
}
// 4) Strict single absolute deadline (Codex Round-3 P1.2):
// 4a) expect.timeoutMs=20, locate takes 45ms -> rejected as expectation; locate budget <= 20, state not called.
{
  let t = 1000, stateCalls = 0;
  const locateBudgets = [];
  const res = await runBatchExpect({
    locator: { text: 'Ready' }, min: 1, max: 50, timeoutMs: 20, deadline: 10000, batchDeadline: 10000,
    locate: async (_loc, ms) => { locateBudgets.push(ms); t += 45; return { count: 1, document: 'd1', load: 1, matches: [] }; },
    state: async () => { stateCalls++; return { document: 'd1', load: 1, closed: false, dialog: false, windows: ['t1'] }; },
    isCancelled: () => false, wait: async () => true, classifyError: () => 'error', now: () => t,
  });
  assert.equal(res.ok, false, 'Late locate after timeoutMs=20 must fail');
  assert.equal(res.reason, 'expectation');
  assert.deepEqual(locateBudgets, [20]);
  assert.equal(stateCalls, 0);
}
// 4b) expect.timeoutMs=20, locate takes 10ms, state takes 35ms -> rejected as expectation; state budget <= 10.
{
  let t = 1000;
  const stateBudgets = [];
  const res = await runBatchExpect({
    locator: { text: 'Ready' }, min: 1, max: 50, timeoutMs: 20, deadline: 10000, batchDeadline: 10000,
    locate: async () => { t += 10; return { count: 1, document: 'd1', load: 1, windows: ['t1'], matches: [] }; },
    state: async (ms) => { stateBudgets.push(ms); t += 35; return { document: 'd1', load: 1, closed: false, dialog: false, windows: ['t1'] }; },
    isCancelled: () => false, wait: async () => true, classifyError: () => 'error', now: () => t,
  });
  assert.equal(res.ok, false, 'Late state after timeoutMs=20 must fail');
  assert.equal(res.reason, 'expectation');
  assert.deepEqual(stateBudgets, [10]);
}
// 4c) Batch hard deadline=25ms while expect.timeoutMs=500 -> rejected as deadline at 55ms.
{
  let t = 1000;
  const locateBudgets = [];
  const res = await runBatchExpect({
    locator: { text: 'Ready' }, min: 1, max: 50, timeoutMs: 500, deadline: 1025, batchDeadline: 1025,
    locate: async (_loc, ms) => { locateBudgets.push(ms); t += 55; return { count: 1, document: 'd1', load: 1, windows: ['t1'], matches: [] }; },
    state: async () => ({ document: 'd1', load: 1, closed: false, dialog: false, windows: ['t1'] }),
    isCancelled: () => false, wait: async () => true, classifyError: () => 'error', now: () => t,
  });
  assert.equal(res.ok, false, 'Match arriving past batch deadline must fail');
  assert.equal(res.reason, 'deadline');
  assert.deepEqual(locateBudgets, [25]);
}
// 4d) New window detected during non-matching expect returns newWindow immediately without updating baseline.
{
  const res = await runBatchExpect({
    locator: { text: 'Never' }, min: 1, max: 50, timeoutMs: 500, deadline: 10000, batchDeadline: 10000,
    baselineWindows: ['t1'],
    locate: async () => ({ count: 0, document: 'd1', load: 1, windows: ['t1', 't2'], matches: [] }),
    state: async () => ({ document: 'd1', load: 1, closed: false, dialog: false, windows: ['t1', 't2'] }),
    isCancelled: () => false, wait: async () => true, classifyError: () => 'error', now: () => 1000,
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'newWindow');
  assert.equal(res.syncedBefore, null);
}
// 4e) Exact-boundary BROWSER_TIMEOUT at t === expectEnd classifies as expectation, not error (Codex R4 P2).
{
  let t = 1000;
  const res = await runBatchExpect({
    locator: { text: 'Ready' }, min: 1, max: 50, timeoutMs: 20, deadline: 10000, batchDeadline: 10000,
    baselineWindows: ['t1'],
    locate: async () => { t = 1020; throw new Error('BROWSER_TIMEOUT: locate exceeded 20 ms'); },
    state: async () => ({ document: 'd1', load: 1, closed: false, dialog: false, windows: ['t1'] }),
    isCancelled: () => false, wait: async () => true, classifyError: () => 'error', now: () => t,
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'expectation');
  assert.equal(res.timedOut, true);
}
// 5) BrowserFrames.readAX & BrowserLane.batchState timeout hygiene (Codex R4 P1 & P2):
//    - exhausted budget before refresh never invokes refresh;
//    - refresh rejecting AFTER timeout triggers ZERO unhandledRejection events;
//    - slow findTab/session in batchState aborts at budget without issuing Target.getTargetInfo.
{
  const unhandled = [];
  const onUnhandled = err => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    // 5a) Budget already elapsed before refresh -> refresh must not be started.
    const framesA = new BrowserFrames({ session: async () => 's' });
    let refreshCalls = 0;
    framesA.refresh = async () => { refreshCalls++; return []; };
    const realNow = Date.now;
    let tick = 5000;
    Date.now = () => { const v = tick; tick += 5; return v; };
    try {
      await assert.rejects(() => framesA.readAX({}, {}, 1), /BROWSER_TIMEOUT/);
    } finally { Date.now = realNow; }
    assert.equal(refreshCalls, 0, 'Exhausted budget must not start refresh');

    // 5b) Refresh rejects AFTER readAX times out -> must NOT emit unhandledRejection.
    const framesB = new BrowserFrames({ session: async () => 's' });
    let rejectLateRefresh = null;
    framesB.refresh = () => new Promise((_, reject) => { rejectLateRefresh = reject; });
    await assert.rejects(() => framesB.readAX({}, {}, 5), /BROWSER_TIMEOUT/);
    assert.ok(rejectLateRefresh, 'refresh must have been started before timeout');
    rejectLateRefresh(new Error('late cdp close'));
    await new Promise(r => setTimeout(r, 20));
    assert.equal(unhandled.length, 0, `Late refresh rejection must be absorbed, got: ${unhandled}`);

    // 5c) Slow session setup in batchState times out within budget without sending Target.getTargetInfo.
    const lane = new BrowserLane({ env: {} });
    let cdpSent = 0;
    let sessionSettled = false;
    let rejectLateSession = null;
    let fallbackSessionTimer = null;
    const fakeTab = { key: 't1', targetId: 'tid', browser: { cdp: { send: async () => { cdpSent++; return {}; } } } };
    lane.findTab = async () => fakeTab;
    lane.session = () => new Promise((_, reject) => {
      rejectLateSession = err => {
        if (sessionSettled) return;
        sessionSettled = true;
        clearTimeout(fallbackSessionTimer);
        reject(err);
      };
      fallbackSessionTimer = setTimeout(() => rejectLateSession(new Error('late session fail')), 500);
    });
    const started = performance.now();
    await assert.rejects(() => lane.batchState({ browserTab: 't1', timeoutMs: 20 }, {}), /BROWSER_TIMEOUT/);
    const elapsed = performance.now() - started;
    assert.equal(sessionSettled, false, 'batchState must short-circuit on 20ms budget before slow session setup settles');
    assert.ok(elapsed < scaleTimeout(300), `batchState must short-circuit promptly on 20ms budget, took ${Math.round(elapsed)} ms`);
    assert.equal(cdpSent, 0, 'Timed-out batchState must not issue Target.getTargetInfo');
    rejectLateSession(new Error('late session fail'));
    await new Promise(r => setTimeout(r, 20));
    assert.equal(unhandled.length, 0, `Late session rejection must be absorbed, got: ${unhandled}`);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
}
matcher.expectGenerationAndCancel = true;
matcher.expectStrictDeadlineAndNewWindow = true;
matcher.timeoutHygieneNoUnhandledRejection = true;

const fixture = `<!doctype html><meta charset="utf-8"><title>Targets fixture</title>
<p id="status">共 0 项</p>
<div class="head"><input type="checkbox" id="all"> <span>名称</span></div>
<div id="list"></div>
<button onclick="document.querySelector('#folders').hidden=false">下一步</button>
<div role="listbox" id="folders" hidden><div role="option" aria-selected="false" onclick="pick(this)">Movie</div><div role="option" aria-selected="false" onclick="pick(this)">TV</div></div>
<button onclick="confirmAdd()">确定</button>
<button onclick="location.href='/destination'">Navigate</button>
<button onclick="setTimeout(()=>{location.href='/destination'},180)">Delayed Navigate</button>
<button onclick="setTimeout(()=>{alert('Popup during expect')},120)">Alert Soon</button>
<button onclick="document.querySelector('#out').textContent='MUST_NOT_RUN'">Forbidden later step</button>
<p id="out">Ready</p><div id="toast" role="status"></div>
<script>
const rows=[['Movie A.mkv','1.2 GB',false],['Show B.mkv','700 MB',false],['Movie C.mkv','2.0 GB',false],['Movie D.mkv','1.5 GB',true]];
let folder='';
// Like a virtual list, every change draws the rows again in new elements.
function draw(){
  const list=document.querySelector('#list');list.replaceChildren();
  rows.forEach((row,index)=>{
    const line=document.createElement('div'),check=document.createElement('input'),name=document.createElement('span'),size=document.createElement('span');
    check.type='checkbox';check.checked=row[2];check.onchange=()=>{rows[index][2]=check.checked;draw();};
    name.textContent=row[0];size.textContent=row[1];line.append(check,name,size);list.append(line);
  });
  document.querySelector('#status').textContent='共 '+rows.length+' 项';
}
setTimeout(draw,400);
function pick(item){for(const option of document.querySelectorAll('[role=option]'))option.setAttribute('aria-selected',String(option===item));folder=item.textContent;}
function confirmAdd(){setTimeout(()=>{document.querySelector('#out').textContent='ADDED:'+rows.filter(row=>row[2]).map(row=>row[0]).join(',')+'>'+folder;document.querySelector('#toast').textContent='下载任务添加成功';},200);}
</script>`;

const destinationFixture = `<!doctype html><meta charset="utf-8"><title>Destination</title>
<h1>Destination</h1>
<button onclick="document.querySelector('#dest-step').textContent='STEP1_OK'">Dest Step 1</button>
<button onclick="document.querySelector('#dest-done').textContent='DEST_DONE'">Dest Step 2</button>
<p id="dest-step">Init</p><p id="dest-done">Pending</p>`;

const edgeFixture = `<!doctype html><meta charset="utf-8"><title>Edge cases</title>
<aside><span>Picker</span> <span>Movie</span></aside>
<div id="single-row"><input type="checkbox" id="only-cb"> <span>Show B.mkv</span></div>
<div id="same-name">
  <button id="dup1" onclick="window.__dups=(window.__dups||0)+1;this.dataset.hit='1';document.querySelector('#dup-out').textContent='DUPS:'+window.__dups">Add</button>
  <button id="dup2" onclick="window.__dups=(window.__dups||0)+1;this.dataset.hit='1';document.querySelector('#dup-out').textContent='DUPS:'+window.__dups">Add</button>
</div>
<p id="dup-out">DUPS:0</p>
<button id="mut" onclick="window.__mut=(window.__mut||0)+1;this.textContent='Toggle Item (clicked '+window.__mut+')';document.querySelector('#mut-out').textContent='MUT:'+window.__mut">Toggle Item</button>
<p id="mut-out">MUT:0</p>
<div id="nav-pair">
  <button onclick="location.href='/destination'">NavBtn</button>
  <button onclick="document.querySelector('#mut-out').textContent='SECOND_NAV_RAN'">NavBtn</button>
</div>
<table>
  <tr><td>Movie A.mkv</td><td><button onclick="document.querySelector('#tbl-out').textContent='DL:MovieA'">Download</button></td><td><button onclick="document.querySelector('#tbl-out').textContent='DEL:MovieA'">Delete</button></td></tr>
  <tr><td>Show B.mkv</td><td><button onclick="document.querySelector('#tbl-out').textContent='DL:ShowB'">Download</button></td><td><button onclick="document.querySelector('#tbl-out').textContent='DEL:ShowB'">Delete</button></td></tr>
</table>
<p id="tbl-out">TBL:NONE</p>
<div role="listbox" id="ctrl-list">
  <div role="option" aria-selected="false" onclick="selRow(this,event)">Row Alpha</div>
  <div role="option" aria-selected="false" onclick="selRow(this,event)">Row Beta</div>
  <div role="option" aria-selected="false" onclick="selRow(this,event)">Row Gamma</div>
</div>
<p id="sel-out">SEL:NONE</p>
<script>
const picked=new Set();
let lastMods='';
function selRow(el,ev){
  if(!ev.ctrlKey && !ev.shiftKey) picked.clear();
  picked.add(el.textContent);
  lastMods=(ev.ctrlKey?'C':'')+(ev.shiftKey?'S':'');
  for(const o of document.querySelectorAll('#ctrl-list [role=option]')) o.setAttribute('aria-selected',String(picked.has(o.textContent)));
  document.querySelector('#sel-out').textContent='SEL:'+Array.from(picked).join(',')+'|MODS:'+lastMods;
}
</script>`;

const r2Fixture = `<!doctype html><meta charset="utf-8"><title>Round 2 adversarial fixture</title>
<div id="layout-outer">
  <div id="dir-pane">
    <div id="sidebar-note"><span>Movie</span></div>
    <div id="lonely-file"><input type="checkbox" id="lonely-cb"> <span>Show B.mkv</span></div>
  </div>
  <div id="settings-pane"><input type="checkbox" id="settings-cb"> <span>Dark mode</span></div>
</div>
<div id="reuse-list">
  <div class="r"><input type="checkbox" id="reuse-1" onchange="onReuse1()"> <span id="reuse-l1">Movie Alpha</span></div>
  <div class="r"><input type="checkbox" id="reuse-2" onchange="onReuse2()"> <span id="reuse-l2">Movie Bravo</span></div>
</div>
<p id="reuse-out">REUSE:NONE</p>
<div id="vanish-list">
  <div class="v"><input type="checkbox" id="vanish-1" onchange="onVanish1()"> <span>Film One</span></div>
  <div class="v" id="vanish-row-2"><input type="checkbox" id="vanish-2"> <span>Film Two</span></div>
</div>
<button id="plain-alert" onclick="setTimeout(()=>{alert('SECRET_DIALOG_PAYLOAD_R2')},120)">Plain Alert Trigger</button>
<script>
const reuseHits=[];
function onReuse1(){reuseHits.push(document.querySelector('#reuse-l1').textContent);document.querySelector('#reuse-l2').textContent='Movie Charlie';document.querySelector('#reuse-out').textContent='REUSE:'+reuseHits.join(',');}
function onReuse2(){reuseHits.push(document.querySelector('#reuse-l2').textContent);document.querySelector('#reuse-out').textContent='REUSE:'+reuseHits.join(',');}
function onVanish1(){document.querySelector('#vanish-row-2')?.remove();}
</script>`;

const r2LonelyFixture = `<!doctype html><meta charset="utf-8"><title>Lonely row with unrelated settings</title>
<div id="layout-outer">
  <div id="dir-pane">
    <div id="sidebar-note"><span>Movie</span></div>
    <div id="lonely-file"><input type="checkbox" id="lonely-cb"> <span>Show B.mkv</span></div>
  </div>
  <div id="settings-pane"><input type="checkbox" id="settings-cb"> <span>Dark mode</span></div>
</div>`;

const r3PopupFixture = `<!doctype html><meta charset="utf-8"><title>Round 3 popup fixture</title>
<button id="delayed-popup" onclick="setTimeout(()=>{const w=window.open('/destination');if(w)document.querySelector('#p-status').textContent='Ready after popup';},300)">Delayed Popup</button>
<button id="instant-popup" onclick="window.open('/destination')">Instant Popup</button>
<button id="after-popup" onclick="document.querySelector('#p-out').textContent='MUST_NOT_CLICK_AFTER_POPUP'">After Popup Click</button>
<p id="p-status">Waiting</p><p id="p-out">Clean</p>`;

const r4ScopeIframeFixture = `<!doctype html><meta charset="utf-8"><title>Scope iframe B</title>
<ul id="listB"></ul><p id="b-log">B:NONE</p>
<script>
const hits=[];
window.addEventListener('message', ev => {
  if (ev.data === 'inject-b2') {
    const li = document.createElement('li');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.onchange = () => { hits.push('B2'); document.querySelector('#b-log').textContent = 'B:' + hits.join(','); };
    li.append(cb, ' File 2');
    document.querySelector('#listB').append(li);
  }
});
</script>`;

const r4ScopeFixture = mode => `<!doctype html><meta charset="utf-8"><title>Scope ${mode}</title>
<ul id="listA">
  <li id="li1"><input type="checkbox" id="a1"> File 1</li>
  <li id="li2"><input type="checkbox" id="a2"> File 2</li>
</ul>
<ul id="listB"></ul>
${mode === 'cross' ? '<iframe id="sub" src="/r4-scope-iframe" style="width:240px;height:120px"></iframe>' : ''}
<p id="log">A:NONE</p>
<script>
const mode = ${JSON.stringify(mode)};
const log = [];
function show() { document.querySelector('#log').textContent = 'A:' + log.join(','); }
function wire(id, label) {
  const el = document.querySelector('#' + id);
  if (el) el.onchange = () => { log.push(label); show(); if (id === 'a1') afterA1(); };
}
function afterA1() {
  if (mode === 'same') {
    const listA = document.querySelector('#listA');
    listA.innerHTML = '<li><input type="checkbox" checked> File 1</li><li><input type="checkbox" id="a2n"> File 2</li>';
    wire('a2n', 'A2');
  } else if (mode === 'otherlist') {
    document.querySelector('#li2')?.remove();
    document.querySelector('#listB').innerHTML = '<li><input type="checkbox" id="b2"> File 2</li>';
    wire('b2', 'B2');
  } else if (mode === 'cross') {
    document.querySelector('#li2')?.remove();
    document.querySelector('#sub').contentWindow.postMessage('inject-b2', '*');
  } else if (mode === 'move' || mode === 'move-norow') {
    document.querySelector('#listB').appendChild(document.querySelector('#li2'));
  } else if (mode === 'inject') {
    document.querySelector('#listB').innerHTML = '<li><input type="checkbox" id="b2"> File 2</li>';
    wire('b2', 'B2');
  }
}
wire('a1', 'A1');
wire('a2', 'A2');
</script>`;

const r4NestedFixture = `<!doctype html><meta charset="utf-8"><title>Nested row isolation</title>
<ul id="tree">
  <li>
    <input type="checkbox" id="outer-only" onchange="document.querySelector('#nested-log').textContent='FIRED-OUTER'"> Outer-A
    <ul>
      <li>Marker-Nested</li>
    </ul>
  </li>
  <li>
    <input type="checkbox" id="parent-cb" onchange="document.querySelector('#pair-log').textContent+='FIRED-PARENT,'"> Parent-Folder
    <ul>
      <li><input type="checkbox" id="inner-cb" onchange="document.querySelector('#pair-log').textContent+='FIRED-INNER,'"> Inner-Only</li>
    </ul>
  </li>
</ul>
<p id="nested-log">CLEAN-OUTER</p>
<p id="pair-log">PAIR:</p>`;

const r5AdversarialCases = (() => {
  const m = 'ChildOnly77', cb = '<input id="a" type=checkbox>';
  const sub = '<ul><li id="inner">' + m + '</li></ul>';
  const subSpan = '<span role="list"><span role="listitem" id="inner">' + m + '</span></span>';
  const ul1 = (body, attrs = '') => '<ul><li ' + attrs + '>' + body + '</li></ul>';
  const li = (id, label) => '<li id="' + id + '-row"><input type=checkbox id="' + id + '">' + label + '</li>';
  const a = li('a', 'File X'), b = li('b', 'File Y');
  const rowAll = { rowText: 'File', controlType: 'checkbox', checked: false, match: 'all' };
  const noRowAll = { controlType: 'checkbox', checked: false, match: 'all' };
  const wrap2 = h => '<ul id=src>' + a + '<li id=y>File Y ' + h + '</li></ul>';
  const cb1 = '<input id=b type=checkbox aria-label="Select file">';
  const cb2 = '<input id=d type=checkbox aria-label="Publish link" checked>';
  const cbRev = '<input id=c type=checkbox aria-label="Select file" checked><input id=e type=checkbox aria-label="Publish link">';
  return {
    'wrap-label': { body: ul1('<label>' + cb + 'Parent' + subSpan + '</label>'), target: { rowText: m, controlType: 'checkbox' }, expected: '' },
    'for-label': { body: ul1(cb + '<label for="a">Parent' + subSpan + '</label>'), target: { rowText: m, controlType: 'checkbox' }, expected: '' },
    'wrap-exclusive': { body: ul1('<label>' + cb + 'Parent</label>' + subSpan), target: { rowText: 'Parent', controlType: 'checkbox' }, expected: 'a' },
    'row-labelledby-child': { body: ul1(cb + 'Parent' + sub, 'aria-labelledby=inner'), target: { rowText: m, controlType: 'checkbox' }, expected: '' },
    'input-labelledby-child': { body: ul1('<input id=a type=checkbox aria-labelledby=inner>Parent' + sub), target: { rowText: m, controlType: 'checkbox' }, expected: '' },
    'row-labelledby-local': { body: ul1(cb + '<span id=tag hidden>Parent</span>' + sub, 'aria-labelledby=tag'), target: { rowText: 'Parent', controlType: 'checkbox' }, expected: 'a' },
    'nested-form-toolbar': { body: ul1(cb + 'Parent<form aria-label="P">' + m + '</form><div role=toolbar aria-label="T">ToolOnly88</div>'), target: { rowText: m, controlType: 'checkbox' }, expected: '' },
    'nested-layout-table': { body: ul1(cb + 'Parent<table><tr><td>' + m + '</td></tr></table>'), target: { rowText: m, controlType: 'checkbox' }, expected: '' },
    'nested-fieldset': { body: ul1(cb + 'Parent<fieldset><legend>Payment</legend>' + m + '</fieldset>'), target: { rowText: m, controlType: 'checkbox' }, expected: '' },
    'fieldset-reverse': { body: ul1('Parent-A <fieldset><legend>Invoices</legend>' + cb + 'January</fieldset>'), target: { rowText: 'Parent-A', controlType: 'checkbox' }, expected: '' },
    'namedgroup-reverse': { body: ul1('Parent-A <div role=group aria-label=Invoices>' + cb + 'January</div>'), target: { rowText: 'Parent-A', controlType: 'checkbox' }, expected: '' },
    'namedgroup-label': { body: ul1('Parent-A <div role=group aria-label=Invoices>' + cb + 'January</div>'), target: { rowText: 'January', controlType: 'checkbox' }, expected: 'a' },
    'table-reverse': { body: ul1('Parent-A <table><tr><td>' + cb + 'January</td></tr></table>'), target: { rowText: 'Parent-A', controlType: 'checkbox' }, expected: '' },
    'unnamedgroup': { body: ul1('Parent-A <div role=group>' + cb + 'January</div>'), target: { rowText: 'Parent-A', controlType: 'checkbox' }, expected: 'a' },
    'no-row-stable': { body: '<ul id=src>' + a + b + '</ul>', target: noRowAll, expected: 'a,b' },
    'move-labeled-group': { body: '<div id=src role=group aria-label=First>' + cb + 'File X<input type=checkbox id=b>File Y</div><div id=dest role=group aria-label=Second></div>', change: "dest.append(by('b'))", target: noRowAll, expected: 'a' },
    'move-div-norow': { body: '<div id=src>' + a.replaceAll('li', 'div') + b.replaceAll('li', 'div') + '</div><div id=dest><div>Other</div></div>', change: "dest.append(by('b-row'))", target: noRowAll, expected: 'a' },
    'move-same-ul-item': { body: '<ul id=src>' + a + b + '<li id=c-row>Project N</li></ul>', change: "by('c-row').prepend(by('b'))", target: noRowAll, expected: 'a' },
    'rename-no-row': { body: '<ul id=src>' + a + b + '</ul>', change: "by('b-row').lastChild.data='Different item'", target: noRowAll, expected: 'a' },
    'textless-rename': { body: '<ul id=src>' + a + '<li id=y><input type=checkbox id=b></li></ul>', change: "by('y').append('New object')", target: noRowAll, expected: 'a' },
    'rename-visible-nonsemantic': { body: '<div><div>' + cb + 'File X</div><div id=y><input id=b type=checkbox>File Y</div></div>', change: "by('y').lastChild.data='Different object'", target: noRowAll, expected: 'a' },
    'rowgroup-redraw': { body: '<table><thead><tr><th>File</th></tr></thead><tbody id=src><tr><td>' + cb + 'File X</td></tr><tr id=b-row><td><input type=checkbox id=b>File Y</td></tr></tbody><tbody id=dest><tr><td>Other</td></tr></tbody></table>', change: "by('b-row').remove();dest.insertAdjacentHTML('beforeend','<tr><td><input id=d type=checkbox>File Y</td></tr>')", target: rowAll, expected: 'a' },
    'spaces-collision': { body: '<ul id=src>' + a + li('b', 'File Project 1.xlsx') + '</ul>', change: "by('b-row').outerHTML='" + li('d', 'File Project1.xlsx') + "'", target: rowAll, expected: 'a' },
    'columns-collision': { body: '<ul id=src>' + a + '<li id=b-row><input type=checkbox id=b><span>File A</span><span>B C</span></li></ul>', change: "by('b-row').outerHTML='<li><input type=checkbox id=d><span>File A B</span><span>C</span></li>'", target: rowAll, expected: 'a' },
    'double-space': { body: '<ul id=src>' + a + '<li id=y><input id=b type=checkbox><span style="white-space:pre">File Sample  1.zip</span></li></ul>', change: "by('y').innerHTML='<input type=checkbox id=d><span style=\"white-space:pre\">File Sample 1.zip</span>'", target: rowAll, expected: 'a' },
    'nbsp-name': { body: '<ul id=src>' + a + '<li id=y><input id=b type=checkbox>File Sample&nbsp;1.zip</li></ul>', change: "by('y').innerHTML='<input type=checkbox id=d>File Sample 1.zip'", target: rowAll, expected: 'a' },
    'whitespace-pre-stable': { body: '<ul id=src>' + a + '<li id=y><input id=b type=checkbox><span style="white-space:pre">File Sample  1.zip</span></li></ul>', change: "by('y').innerHTML='<input type=checkbox id=d><span style=\"white-space:pre\">File Sample  1.zip</span>'", target: rowAll, expected: 'a,d' },
    'swap-checkbox': { body: wrap2(cb1 + cb2), change: "by('b').checked=true;by('d').checked=false", target: rowAll, expected: 'a' },
    'swap-redraw': { body: wrap2(cb1 + cb2), change: "by('y').innerHTML='File Y " + cbRev + "'", target: rowAll, expected: 'a' },
    'swap-disabled': { body: wrap2(cb1 + cb2.replace(' checked', ' disabled')), change: "by('b').disabled=true;by('d').disabled=false", target: { ...rowAll, disabled: false }, expected: 'a' },
    'no-inner-names': { body: wrap2('<input type=checkbox id=b><input type=checkbox checked id=d>'), change: "by('b').checked=true;by('d').checked=false", target: rowAll, expected: 'a' },
    'same-row-react-swap': { body: wrap2(cb1 + cb2), change: "by('y').insertBefore(by('d'),by('b'));by('b').setAttribute('aria-label','Publish link');by('d').setAttribute('aria-label','Select file')", target: rowAll, expected: 'a' },
    'swap-control-redraw': { body: wrap2(cb1 + cb2), change: "by('y').innerHTML='File Y " + cb1.replace('id=b', 'id=c') + cb2 + "'", target: rowAll, expected: 'a,c' },
    'pruned-identity': { body: '<ul id=src>' + a + '<li id=y><input type=checkbox id=b>File <span role=group aria-label=Info>Archive A</span></li></ul>', change: "by('y').innerHTML='<input type=checkbox id=d>File <span role=group aria-label=Info>Archive B</span>'", target: rowAll, expected: 'a' },
    'inner-panel-rename': { body: '<ul id=src>' + a + '<li id=y><input type=checkbox id=b>File <span role=group aria-label=Info>Archive A</span></li></ul>', change: "by('y').querySelector('span').textContent='Archive B'", target: rowAll, expected: 'a' },
    'simple-prune-stable': { body: '<ul id=src>' + a + '<li id=y><input type=checkbox id=b>File <span role=group aria-label=Info>Archive A</span></li></ul>', target: rowAll, expected: 'a,b' },
    'wrap-reflow': { body: '<ul id=src>' + a + '<li id=y style="width:600px"><input id=b type=checkbox>File A reasonably long name to wrap on two lines.xls</li></ul>', change: "by('y').style.width='170px'", target: rowAll, expected: 'a,b' },
    'reflow-original-blank': { body: '<ul id=src>' + a + '<li id=y style="width:600px"><input id=b type=checkbox>File A reasonably long name to wrap on two lines.xls</li></ul>', change: "by('y').style.width='160px'", target: noRowAll, expected: 'a,b' },
    'single-cap-2200': { body: '<ul id=src>' + a + '<li id=b-row><input type=checkbox id=b aria-label="File ' + 'z'.repeat(2200) + '0"></li></ul>', change: "by('b-row').outerHTML='<li id=d-row><input type=checkbox id=d aria-label=\"File " + 'z'.repeat(2200) + "0\"></li>'", target: rowAll, expected: 'a' },
    'stable-long-row': { body: '<ul id=src>' + a + li('b', 'File ' + 'X'.repeat(2100) + '<span>suffix</span>') + '</ul>', target: rowAll, expected: 'a,b' },
    'ol-renumber': { body: '<ol id=src>' + a + b + '</ol>', change: "by('a-row').remove()", target: rowAll, expected: 'a,b' },
    'replace-plus-valid': { body: '<ul id=src>' + a + b + li('c', 'File Z') + '</ul><ul id=dest></ul>', change: "dest.append(by('c-row'))", target: rowAll, expected: 'a' },
    'remove-plus-valid': { body: '<ul id=src>' + a + b + li('c', 'File Z') + '</ul>', change: "by('c-row').remove()", target: rowAll, expected: 'a' },
    'duplicate-uncheck': { body: '<ul>' + a + b + '<li id=z-row><input type=checkbox id=z checked>File Y</li></ul>', change: "by('b').checked=true;by('z').checked=false", target: rowAll, expected: 'a' },
    'duplicate-remove': { body: '<ul>' + a + b + '<li id=z-row><input type=checkbox id=z checked>File Y</li></ul>', change: "by('b-row').remove();by('z').checked=false", target: rowAll, expected: 'a' },
    'duplicate-replace': { body: '<ul>' + a + b + '<li id=z-row><input type=checkbox id=z checked>File Y</li></ul>', change: "by('b-row').innerHTML='<input type=checkbox id=c>File Y'", target: rowAll, expected: 'a' },
    'duplicate-plain': { body: '<ul>' + a + b + '<li id=z-row><input type=checkbox id=z checked>File Y</li></ul>', target: rowAll, expected: 'a,b' },
    'duplicate-both': { body: '<ul>' + a + b + '<li id=z-row><input type=checkbox id=z>File Y</li></ul>', target: rowAll, expected: 'a,b,z' },
    'group-filter': { body: '<div role=group aria-label="Files"><div>File X <input type=checkbox id=a aria-label="Select"></div><div>File Y <input type=checkbox id=b aria-label="Publish"></div></div>', target: { rowText: 'File Y', text: 'Select', controlType: 'checkbox', exact: true }, expected: '' },
    'fieldset-filter': { body: '<fieldset><legend>Files</legend><div>File X <input type=checkbox id=a aria-label="Select"></div><div>File Y <input type=checkbox id=b aria-label="Publish"></div></fieldset>', target: { rowText: 'File Y', text: 'Select', controlType: 'checkbox', exact: true }, expected: '' },
    'group-filter-hit': { body: '<div role=group aria-label="Files"><div>File X <input type=checkbox id=a aria-label="Select"></div><div>File Y <input type=checkbox id=b aria-label="Publish"></div></div>', target: { rowText: 'File X', text: 'Select', controlType: 'checkbox', exact: true }, expected: 'a' },
    'change-column-redraw': { body: '<table><thead><tr><th>Name</th><th>Select file</th><th>Publish link</th></tr></thead><tbody><tr><td>File X</td><td><input type=checkbox id=a></td><td></td></tr><tr id=y><td>File Y</td><td id=l><input type=checkbox id=b></td><td id=r></td></tr></tbody></table>', change: "by('l').innerHTML='';by('r').innerHTML='<input type=checkbox id=d>'", target: rowAll, expected: 'a' },
    'change-column-redraw-row': { body: '<table><thead><tr><th>Name</th><th>Select file</th><th>Publish link</th></tr></thead><tbody><tr><td>File X</td><td><input type=checkbox id=a></td><td></td></tr><tr id=y><td>File Y</td><td id=l><input type=checkbox id=b></td><td id=r></td></tr></tbody></table>', change: "by('y').innerHTML='<td>File Y</td><td></td><td><input type=checkbox id=d></td>'", target: rowAll, expected: 'a' },
    'layout-column-redraw': { body: '<table><tbody><tr><td>Name</td><td>Select file</td><td>Publish link</td></tr><tr><td>File X</td><td><input type=checkbox id=a></td><td></td></tr><tr id=y><td>File Y</td><td id=l><input type=checkbox id=b></td><td id=r></td></tr></tbody></table>', change: "by('l').innerHTML='';by('r').innerHTML='<input type=checkbox id=d>'", target: rowAll, expected: 'a' },
    'same-column-redraw-row': { body: '<table><thead><tr><th>Name</th><th>Select file</th><th>Publish link</th></tr></thead><tbody><tr><td>File X</td><td><input type=checkbox id=a></td><td></td></tr><tr id=y><td>File Y</td><td id=l><input type=checkbox id=b></td><td id=r></td></tr></tbody></table>', change: "by('y').innerHTML='<td>File Y</td><td><input type=checkbox id=c></td><td></td>'", target: rowAll, expected: 'a,c' },
    'slot-cross-text': { body: '<ul>' + a + '<li id=y><span>File Y</span><span>Keep</span><input type=checkbox id=b><span>Publish</span></li></ul>', change: "by('y').append(by('b'))", target: rowAll, expected: 'a' },
    'slot-redraw-text': { body: '<ul>' + a + '<li id=y><span>File Y</span><span>Keep</span><input type=checkbox id=b><span>Publish</span></li></ul>', change: "by('b').remove();by('y').insertAdjacentHTML('beforeend','<input id=d type=checkbox>')", target: rowAll, expected: 'a' },
    'big-budget-no-row': { body: '<ul>' + a + '<li id=y><input type=checkbox id=b>File Y<span role=group aria-label="files">' + '<span>detail</span>'.repeat(3500) + '</span></li></ul>', change: "by('y').childNodes[1].data='Different name Z'", target: noRowAll, expected: 'a' },
    'group-twopairs': { body: '<div role=group aria-label="Files"><div><div>File X <input type=checkbox id=a aria-label="Select"></div><div>File Y <input type=checkbox id=b aria-label="Publish"></div></div><div><div>File Z <input type=checkbox id=c aria-label="Select"></div><div>File W <input type=checkbox id=d aria-label="Publish"></div></div></div>', target: { rowText: 'File Y', text: 'Select', controlType: 'checkbox', exact: true }, expected: '' },
    'group-paired-action': { body: '<div role=group aria-label="Files"><div>File X <input type=checkbox id=a aria-label="Select"><input type=checkbox id=b aria-label="Publish"></div><div>File Y <input type=checkbox id=c aria-label="Select"><input type=checkbox id=d aria-label="Publish"></div></div>', target: { rowText: 'File Y', text: 'Select', controlType: 'checkbox', exact: true }, expected: 'c' },
    'old-unmatched-move': { body: '<ul id=src>' + a + b + '</ul><ul id=second><li id=other><input type=checkbox id=z>Other Z</li></ul>', change: "by('b-row').remove();by('other').lastChild.data='File Y';by('src').append(by('other'))", target: rowAll, expected: 'a' },
    'old-other-control': { body: '<ul><li id=a-row><input type=checkbox id=a aria-label="Select">File X</li><li id=y>File Y <input type=checkbox id=b aria-label="Select"><input type=checkbox id=z aria-label="Other"></li></ul>', change: "by('b').remove();by('z').setAttribute('aria-label','Select');by('y').insertAdjacentHTML('beforeend','<input type=checkbox id=d aria-label=Other>')", target: { ...rowAll, text: 'Select', exact: true }, expected: 'a' },
    'reuse-node': { body: '<ul id=src>' + a + b + '</ul><ul id=second><li>Public link <input type=checkbox id=z></li></ul>', change: "by('b').replaceWith(by('z'))", target: rowAll, expected: 'a' },
    'reuse-new': { body: '<ul id=src>' + a + b + '</ul><ul id=second><li>Public link <input type=checkbox id=z></li></ul>', change: "by('b').outerHTML='<input type=checkbox id=c>'", target: rowAll, expected: 'a,c' },
    'column-label-switch': { body: '<table><thead><tr><th>Name</th><th id=h1>Select</th><th id=h2>Publish</th></tr></thead><tbody><tr><td>File X</td><td><input type=checkbox id=a></td><td></td></tr><tr id=y><td>File Y</td><td id=l><input type=checkbox id=b></td><td></td></tr></tbody></table>', change: "by('h1').textContent='Publish';by('h2').textContent='Select';by('l').innerHTML='<input type=checkbox id=d>'", target: rowAll, expected: 'a' },
    'column-heading-rename': { body: '<table><thead><tr><th>Name</th><th id=h1>Select</th><th id=h2>Publish</th></tr></thead><tbody><tr><td>File X</td><td><input type=checkbox id=a></td><td></td></tr><tr id=y><td>File Y</td><td id=l><input type=checkbox id=b></td><td></td></tr></tbody></table>', change: "by('h1').textContent='Publish';by('h2').textContent='Select'", target: rowAll, expected: 'a' },
    'span-shift-old': { body: '<table><thead><tr><th>Name</th><th>Select</th><th>Publish</th><th>Extra</th></tr></thead><tbody><tr><td>File X</td><td><input type=checkbox id=a></td><td></td><td></td></tr><tr id=y><td id=n>File Y</td><td id=l><input type=checkbox id=b></td><td id=u colspan=2></td></tr></tbody></table>', change: "by('n').colSpan=2;by('u').colSpan=1", target: rowAll, expected: 'a' },
    'span-shift-new': { body: '<table><thead><tr><th>Name</th><th>Select</th><th>Publish</th><th>Extra</th></tr></thead><tbody><tr><td>File X</td><td><input type=checkbox id=a></td><td></td><td></td></tr><tr id=y><td id=n>File Y</td><td id=l><input type=checkbox id=b></td><td id=u colspan=2></td></tr></tbody></table>', change: "by('y').innerHTML='<td colspan=2>File Y</td><td><input type=checkbox id=d></td><td></td>'", target: rowAll, expected: 'a' },
    'span-stable': { body: '<table><thead><tr><th>Name</th><th>Select</th><th>Publish</th><th>Extra</th></tr></thead><tbody><tr><td>File X</td><td><input type=checkbox id=a></td><td></td><td></td></tr><tr id=y><td id=n>File Y</td><td id=l><input type=checkbox id=b></td><td id=u colspan=2></td></tr></tbody></table>', change: "by('l').innerHTML='<input type=checkbox id=c>'", target: rowAll, expected: 'a,c' },
    'equal-count-old': { body: '<table><thead><tr><th>Name</th><th>Select</th><th colspan=2>Publish</th></tr></thead><tbody><tr><td>File X</td><td><input type=checkbox id=a></td><td colspan=2></td></tr><tr id=y><td id=n>File Y</td><td id=l><input type=checkbox id=b></td><td id=u colspan=2></td></tr></tbody></table>', change: "by('n').colSpan=2;by('u').colSpan=1", target: rowAll, expected: 'a' },
    'equal-count-new': { body: '<table><thead><tr><th>Name</th><th>Select</th><th colspan=2>Publish</th></tr></thead><tbody><tr><td>File X</td><td><input type=checkbox id=a></td><td colspan=2></td></tr><tr id=y><td id=n>File Y</td><td id=l><input type=checkbox id=b></td><td id=u colspan=2></td></tr></tbody></table>', change: "by('y').innerHTML='<td colspan=2>File Y</td><td><input type=checkbox id=d></td><td></td>'", target: rowAll, expected: 'a' },
    'equal-count-stable': { body: '<table><thead><tr><th>Name</th><th>Select</th><th colspan=2>Publish</th></tr></thead><tbody><tr><td>File X</td><td><input type=checkbox id=a></td><td colspan=2></td></tr><tr id=y><td id=n>File Y</td><td id=l><input type=checkbox id=b></td><td id=u colspan=2></td></tr></tbody></table>', change: "by('l').innerHTML='<input type=checkbox id=d>'", target: rowAll, expected: 'a,d' },
    'span-header': { body: '<table><thead><tr><th colspan=2>Name and size</th><th>Select</th><th>Publish</th></tr></thead><tbody><tr><td colspan=2>File X</td><td><input type=checkbox id=a></td><td></td></tr><tr id=y><td id=n colspan=2>File Y</td><td id=l><input type=checkbox id=b></td><td id=u></td></tr></tbody></table>', change: "by('n').colSpan=1;by('u').colSpan=2", target: rowAll, expected: 'a' },
    'span-header-static': { body: '<table><thead><tr><th colspan=2>Name and size</th><th>Select</th><th>Publish</th></tr></thead><tbody><tr><td colspan=2>File X</td><td><input type=checkbox id=a></td><td></td></tr><tr id=y><td id=n colspan=2>File Y</td><td id=l><input type=checkbox id=b></td><td id=u></td></tr></tbody></table>', change: "by('l').innerHTML='<input type=checkbox id=d>'", target: rowAll, expected: 'a,d' },
    'wrapped-div': { body: '<div role=group aria-label="Files"><div>File X <div><div><input type=checkbox id=a aria-label="Select"></div><div><input type=checkbox id=b aria-label="Publish"></div></div></div><div>File Y <div><div><input type=checkbox id=c aria-label="Select"></div><div><input type=checkbox id=d aria-label="Publish"></div></div></div></div>', target: { rowText: 'File Y', text: 'Select', controlType: 'checkbox', exact: true }, expected: 'c' },
    'wrapped-label': { body: '<div role=group aria-label="Files"><div>File X <div><label><input type=checkbox id=a aria-label="Select"></label><label><input type=checkbox id=b aria-label="Publish"></label></div></div><div>File Y <div><label><input type=checkbox id=c aria-label="Select"></label><label><input type=checkbox id=d aria-label="Publish"></label></div></div></div>', target: { rowText: 'File Y', text: 'Select', controlType: 'checkbox', exact: true }, expected: 'c' },
    'old-unmatched-keep': { body: '<ul id=src>' + a + b + '</ul><ul id=second><li id=other><input type=checkbox id=z>Other Z</li></ul>', change: "by('other').lastChild.data='Another Z'", target: rowAll, expected: 'a,b' },
    'reuse-untouched': { body: '<ul id=src>' + a + b + '</ul><ul id=second><li>Public link <input type=checkbox id=z></li></ul>', target: rowAll, expected: 'a,b' },
  };
})();

const site = http.createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  const parsed = new URL(request.url, 'http://127.0.0.1');
  if (parsed.pathname === '/destination') response.end(destinationFixture);
  else if (parsed.pathname === '/edges') response.end(edgeFixture);
  else if (parsed.pathname === '/r2-lonely') response.end(r2LonelyFixture);
  else if (parsed.pathname === '/r2') response.end(r2Fixture);
  else if (parsed.pathname === '/r3-popup') response.end(r3PopupFixture);
  else if (parsed.pathname === '/r4-scope-iframe') response.end(r4ScopeIframeFixture);
  else if (parsed.pathname === '/r4-scope') response.end(r4ScopeFixture(parsed.searchParams.get('mode') || 'same'));
  else if (parsed.pathname === '/r4-nested') response.end(r4NestedFixture);
  else if (parsed.pathname === '/r5-adv') {
    const tc = r5AdversarialCases[parsed.searchParams.get('case') || ''];
    response.end(tc ? `<!doctype html><meta charset="utf-8"><p id="r5log">R5RES:</p>${tc.body}<script>const by=k=>document.getElementById(k),dest=by('dest'),src=by('src');document.onchange=e=>{by('r5log').textContent+=' '+e.target.id;if(e.target.id==='a'){${tc.change || ''}}};</script>` : '');
  }
  else response.end(fixture);
});
await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-batch-targets-'));
await mkdir(path.join(root, 'local'));
const client = new McpTestClient(process.execPath, [fileURLToPath(new URL('../mcp/server.mjs', import.meta.url))], { env: { ...process.env, NODE_ENV: 'test', WCU_TEST_NO_TAKEOVER: '1', WCU_BROWSER_HEADLESS: '1', WCU_IMAGE_MODE: 'file', LOCALAPPDATA: path.join(root, 'local'), WCU_BROWSER_PROFILE: path.join(root, 'agent') } });
const call = (name, args = {}) => client.call('windows_computer_use_' + name, args);
const data = result => JSON.parse(result.content[0].text);
const detailsText = result => result.content.find(part => part.type === 'text' && /^Batch page details · </.test(part.text))?.text ?? '';
const good = result => { assert.equal(result.isError, undefined, JSON.stringify(result)); return data(result); };
const open = async (urlPath = '/') => good(await call('set_value', { elementId: 'new-tab', value: `http://127.0.0.1:${site.address().port}${urlPath}` })).opened.id;
const shows = async (tab, query) => good(await call('find', { browserTab: tab, query, maxResults: 20 })).results.length > 0;
const batch = (tab, steps) => call('batch', { browserTab: tab, steps });
const loaded = { action: 'expect', arguments: { target: { text: '共 0 项' }, count: 0, timeoutMs: 5000 } };
const movieBoxes = extra => ({ rowText: 'Movie', controlType: 'checkbox', ...extra });
const checkedMovies = count => ({ action: 'expect', arguments: { target: movieBoxes({ checked: true }), count } });
const report = { matcher };
try {
  await client.init();

  // The #136 flow in one call: wait for the list, tick only the matching rows
  // that are not ticked yet, confirm none is left, then choose the folder,
  // confirm and wait for the toast. The rows are drawn again after each tick.
  let tab = await open();
  const flow = [
    loaded,
    { action: 'click', arguments: { target: movieBoxes({ checked: false, match: 'all' }) } },
    { action: 'expect', arguments: { target: movieBoxes({ checked: false }), count: 0 } },
    checkedMovies(3),
    { action: 'click', arguments: { target: { text: '下一步', controlType: 'button' } } },
    { action: 'click', arguments: { target: { text: 'Movie', exact: true, controlType: 'listitem' } } },
    { action: 'expect', arguments: { target: { text: 'Movie', exact: true, controlType: 'listitem', selected: true } } },
    { action: 'click', arguments: { target: { text: '确定', controlType: 'button' } } },
    { action: 'expect', arguments: { target: { text: '下载任务添加成功' }, timeoutMs: 5000 } }
  ];
  const started = performance.now();
  let result = await batch(tab, flow);
  const outcome = good(result);
  assert.equal(outcome.ok, true); assert.equal(outcome.stopReason, 'completed');
  assert.equal(outcome.planned, flow.length); assert.equal(outcome.completed, flow.length);
  // Untrusted page labels must be isolated behind pageContentBoundary, never inside the first JSON summary.
  assert.match(outcome.pageContentBoundary ?? '', /^wcu_untrusted_[0-9a-f]{32}$/);
  assert.ok(String(outcome.pageContentTrust ?? '').includes(outcome.pageContentBoundary));
  assert.equal(result.content[0].text.includes('Movie A.mkv'), false, 'Trusted JSON block must not contain raw webpage row text');
  const detailBlock = detailsText(result);
  assert.ok(detailBlock.includes(`<${outcome.pageContentBoundary}>`) && detailBlock.includes(`</${outcome.pageContentBoundary}>`));
  assert.ok(detailBlock.includes('Movie A.mkv') && detailBlock.includes('Movie C.mkv'));
  const ticks = outcome.steps.filter(step => step.index === 2);
  assert.equal(ticks.length, 2, 'Each unticked matching row is ticked once; the ticked one is left alone');
  assert.ok(ticks.every(step => step.ok && /^t[0-9a-z]+:\d+$/.test(step.element.id)));
  assert.equal(outcome.steps.find(step => step.index === 4).count, 3);
  assert.ok(await shows(tab, 'ADDED:Movie A.mkv,Movie C.mkv,Movie D.mkv>Movie'), 'The page received the ticks, the folder and the confirmation');
  report.flow = { toolCalls: 1, steps: flow.length, actions: outcome.steps.filter(step => step.action !== 'expect').length, responseBytes: Buffer.byteLength(JSON.stringify(result)), durationMs: Math.round(performance.now() - started) };
  await call('close_window', { browserTab: tab });

  // Nothing is ticked when the plan does not hold: several rows for match
  // "one", more rows than max, an element the page does not have.
  tab = await open();
  result = await batch(tab, [loaded, { action: 'click', arguments: { target: movieBoxes() } }]);
  assert.equal(result.isError, true); assert.equal(data(result).stopReason, 'ambiguous'); assert.equal(data(result).completed, 1);
  assert.equal(data(result).steps.at(-1).candidateCount, 3);
  assert.equal(data(result).steps.at(-1).candidateIds.length, 3);
  assert.ok(detailsText(result).includes('candidate'), 'Ambiguous candidates appear inside the untrusted boundary block');
  result = await batch(tab, [{ action: 'click', arguments: { target: movieBoxes({ checked: false, match: 'all', max: 1 }) } }]);
  assert.equal(data(result).stopReason, 'tooMany'); assert.equal(data(result).completed, 0);
  result = await batch(tab, [{ action: 'click', arguments: { target: { text: 'No such button', controlType: 'button' } } }]);
  assert.equal(data(result).stopReason, 'notFound');
  good(await batch(tab, [checkedMovies(1)]));
  // match "first" takes the first match in page order.
  result = await batch(tab, [{ action: 'click', arguments: { target: movieBoxes({ checked: false, match: 'first' }) } }, checkedMovies(2)]);
  good(result);
  assert.ok(detailsText(result).includes('Movie A.mkv'));
  // A failed expect (including short timeoutMs < 250ms) stops the plan before the next action.
  result = await batch(tab, [{ action: 'expect', arguments: { target: { text: 'Never shown' }, timeoutMs: 180 } }, { action: 'click', arguments: { target: { text: 'Forbidden later step' } } }]);
  assert.equal(result.isError, true); assert.equal(data(result).stopReason, 'expectation');
  assert.equal(data(result).steps.length, 1); assert.equal(data(result).steps[0].count, 0);
  assert.equal(await shows(tab, 'MUST_NOT_RUN'), false);
  report.stops = ['ambiguous', 'tooMany', 'notFound', 'expectation'];

  // Delayed navigation -> expect -> multiple actions on the new page MUST all
  // succeed without a false "navigation" stop after expect refreshes baseline.
  result = good(await batch(tab, [
    { action: 'click', arguments: { target: { text: 'Delayed Navigate', controlType: 'button' } } },
    { action: 'expect', arguments: { target: { text: 'Destination', controlType: 'heading' }, timeoutMs: 5000 } },
    { action: 'click', arguments: { target: { text: 'Dest Step 1', controlType: 'button' } } },
    { action: 'click', arguments: { target: { text: 'Dest Step 2', controlType: 'button' } } },
    { action: 'expect', arguments: { target: { text: 'DEST_DONE' }, timeoutMs: 2000 } }
  ]));
  assert.equal(result.completed, 5); assert.equal(result.stopReason, 'completed');
  await call('close_window', { browserTab: tab });

  // A click that navigates followed immediately by another action (no expect)
  // still stops with navigation.
  tab = await open();
  result = await batch(tab, [{ action: 'click', arguments: { target: { text: 'Navigate', exact: true, controlType: 'button' } } }, { action: 'click', arguments: { target: { text: 'Destination' } } }]);
  assert.equal(data(result).stopReason, 'navigation'); assert.equal(data(result).completed, 1);
  await call('close_window', { browserTab: tab });

  // Trailing wait after navigation completes cleanly (no isError), and wait before expect
  // lets delayed navigation + wait + expect + post-navigation actions all succeed;
  // wait followed by a non-expect action still stops on navigation.
  tab = await open();
  result = good(await batch(tab, [
    { action: 'click', arguments: { target: { text: 'Navigate', exact: true, controlType: 'button' } } },
    { action: 'wait', arguments: { milliseconds: 100 } },
  ]));
  assert.equal(result.completed, 2);
  assert.equal(result.stopReason, 'completed');
  assert.equal(result.afterLastStep, 'navigation');
  await call('close_window', { browserTab: tab });

  tab = await open();
  result = good(await batch(tab, [
    { action: 'click', arguments: { target: { text: 'Delayed Navigate', controlType: 'button' } } },
    { action: 'wait', arguments: { milliseconds: 120 } },
    { action: 'expect', arguments: { target: { text: 'Destination', controlType: 'heading' }, timeoutMs: 5000 } },
    { action: 'click', arguments: { target: { text: 'Dest Step 1', controlType: 'button' } } },
    { action: 'click', arguments: { target: { text: 'Dest Step 2', controlType: 'button' } } },
    { action: 'expect', arguments: { target: { text: 'DEST_DONE' }, timeoutMs: 2000 } },
  ]));
  assert.equal(result.completed, 6);
  assert.equal(result.stopReason, 'completed');
  await call('close_window', { browserTab: tab });

  tab = await open();
  result = await batch(tab, [
    { action: 'click', arguments: { target: { text: 'Navigate', exact: true, controlType: 'button' } } },
    { action: 'wait', arguments: { milliseconds: 80 } },
    { action: 'click', arguments: { target: { text: 'Destination' } } },
  ]);
  assert.equal(result.isError, true);
  assert.equal(data(result).stopReason, 'navigation');
  assert.equal(data(result).completed, 1);
  await call('close_window', { browserTab: tab });

  // Dialog opening during expect must stop immediately with stopReason "dialog",
  // not hang or become "error", and must not run later actions.
  tab = await open();
  const dialogStart = performance.now();
  result = await batch(tab, [
    { action: 'click', arguments: { target: { text: 'Alert Soon', controlType: 'button' } } },
    { action: 'expect', arguments: { target: { text: 'Never Appears' }, timeoutMs: 5000 } },
    { action: 'click', arguments: { target: { text: 'Forbidden later step' } } }
  ]);
  const dialogElapsed = performance.now() - dialogStart;
  assert.equal(result.isError, true);
  assert.equal(data(result).stopReason, 'dialog', JSON.stringify(data(result)));
  assert.ok(dialogElapsed < 4000, `Dialog during expect must return promptly, took ${Math.round(dialogElapsed)} ms`);
  await call('keypress', { browserTab: tab, keys: ['Escape'] });
  assert.equal(await shows(tab, 'MUST_NOT_RUN'), false);
  await call('close_window', { browserTab: tab });
  report.navigation = true;
  report.dialogDuringExpect = true;

  // Real Chromium edge regressions (Codex Round-1 findings + Ctrl/Shift multi-select):
  tab = await open('/edges');
  // 1) Single-row div-soup must NOT falsely match sidebar "Movie".
  result = await batch(tab, [{ action: 'click', arguments: { target: { rowText: 'Movie', controlType: 'checkbox' } } }]);
  assert.equal(data(result).stopReason, 'notFound', 'Single-row div-soup page must not match sidebar text');
  // 2) Semantic table row with two buttons (Download & Delete) matches cleanly.
  good(await batch(tab, [{ action: 'click', arguments: { target: { rowText: 'Movie A', controlType: 'button', text: 'Download' } } }]));
  assert.ok(await shows(tab, 'DL:MovieA'), 'Multi-button table row must click Download on Movie A');
  // 3) Two identically-named buttons with match "all": BOTH clicked once.
  result = good(await batch(tab, [{ action: 'click', arguments: { target: { text: 'Add', exact: true, controlType: 'button', match: 'all' } } }]));
  assert.equal(result.steps.filter(s => s.index === 1).length, 2);
  assert.ok(await shows(tab, 'DUPS:2'), 'Both identical buttons must be clicked');
  // 4) Single button whose text mutates on click while still matching: clicked ONCE, never twice.
  result = good(await batch(tab, [{ action: 'click', arguments: { target: { text: 'Toggle Item', controlType: 'button', match: 'all' } } }]));
  assert.equal(result.steps.filter(s => s.index === 1).length, 1);
  assert.ok(await shows(tab, 'MUT:1'), 'Mutating-label button must be clicked exactly once');
  // 5) Ctrl+click and Shift+click multi-select in browser batch (#136 real NAS requirement).
  good(await batch(tab, [
    { action: 'click', arguments: { target: { text: 'Row Alpha', controlType: 'listitem' } } },
    { action: 'click', arguments: { target: { text: 'Row Beta', controlType: 'listitem' }, modifiers: ['Control'] } },
    { action: 'expect', arguments: { target: { controlType: 'listitem', selected: true }, count: 2 } },
    { action: 'click', arguments: { target: { text: 'Row Gamma', controlType: 'listitem' }, modifiers: ['Shift'] } },
    { action: 'expect', arguments: { target: { controlType: 'listitem', selected: true }, count: 3 } }
  ]));
  assert.ok(await shows(tab, 'SEL:Row Alpha,Row Beta,Row Gamma|MODS:S'), 'Ctrl and Shift modifiers must preserve multi-selection');
  // 6) Partial match "all" interrupted by navigation on click 1 of 2 must NOT count step 1 as completed.
  result = await batch(tab, [{ action: 'click', arguments: { target: { text: 'NavBtn', exact: true, controlType: 'button', match: 'all' } } }]);
  assert.equal(data(result).stopReason, 'navigation');
  assert.equal(data(result).completed, 0, 'Interrupted partial match "all" step must not be counted as completed');
  await call('close_window', { browserTab: tab });
  report.edgeRegressions = true;
  report.ctrlShiftMultiSelect = true;

  // Codex Round-2 real Chromium adversarial regressions (P1.1, P1.2, P1.4):
  // P1.2 exact reproduction: lonely Show B.mkv + sidebar "Movie" + unrelated settings checkbox -> 0 matches!
  tab = await open('/r2-lonely');
  result = await batch(tab, [{ action: 'expect', arguments: { target: { rowText: 'Movie', controlType: 'checkbox' }, count: 0 } }]);
  good(result);
  result = await batch(tab, [{ action: 'click', arguments: { target: { rowText: 'Movie', controlType: 'checkbox' } } }]);
  assert.equal(data(result).stopReason, 'notFound', 'Unrelated settings checkbox must NOT let Show B.mkv borrow sidebar Movie');
  await call('close_window', { browserTab: tab });

  tab = await open('/r2');
  // P1.2 check on mixed page: lonely Show B.mkv must not match rowText either.
  result = await batch(tab, [{ action: 'expect', arguments: { target: { rowText: 'Show B.mkv', controlType: 'checkbox' }, count: 1 } }]);
  assert.equal(data(result).stopReason, 'expectation', 'Unrelated settings checkbox must not synthesize a row for lonely Show B.mkv');
  // P1.1a: In-place DOM node reuse (row 2 label changes Movie Bravo -> Movie Charlie on same checkbox DOM node)
  // must stop instead of clicking Movie Charlie.
  result = await batch(tab, [{ action: 'click', arguments: { target: { rowText: 'Movie', controlType: 'checkbox', checked: false, match: 'all' } } }]);
  assert.equal(result.isError, true);
  assert.equal(data(result).stopReason, 'ambiguous', JSON.stringify(data(result)));
  assert.equal(data(result).completed, 0, 'Partial in-place reuse stop must not mark step completed');
  assert.equal(data(result).steps.at(-1).acted, 1);
  assert.ok(await shows(tab, 'REUSE:Movie Alpha'), 'Only Movie Alpha was clicked');
  assert.equal(await shows(tab, 'Movie Charlie'), true);
  assert.equal(await shows(tab, 'REUSE:Movie Alpha,Movie Charlie'), false, 'Reused checkbox now showing Movie Charlie must NOT be clicked');
  // P1.1b: Disappearing second match (ticking Film One removes Film Two) must stop partial, not completed.
  result = await batch(tab, [{ action: 'click', arguments: { target: { rowText: 'Film', controlType: 'checkbox', checked: false, match: 'all' } } }]);
  assert.equal(result.isError, true);
  assert.equal(data(result).stopReason, 'ambiguous', JSON.stringify(data(result)));
  assert.equal(data(result).completed, 0, 'Disappearing target during match "all" must not mark step completed');
  assert.equal(data(result).steps.at(-1).acted, 1);
  // P1.4: Plain elementId click (ZERO text locators!) + delayed alert during expect ->
  // dialog message MUST NOT appear in trusted first JSON block, and MUST be wrapped behind pageContentBoundary.
  const alertBtnId = good(await call('find', { browserTab: tab, query: 'Plain Alert Trigger', controlType: 'button' })).results[0].id;
  result = await batch(tab, [
    { action: 'click', arguments: { elementId: alertBtnId } },
    { action: 'expect', arguments: { target: { text: 'Never Appears R2' }, timeoutMs: 3000 } }
  ]);
  assert.equal(result.isError, true);
  const dlgSummary = data(result);
  assert.equal(dlgSummary.stopReason, 'dialog', JSON.stringify(dlgSummary));
  assert.equal(result.content[0].text.includes('SECRET_DIALOG_PAYLOAD_R2'), false, 'Trusted JSON block must NEVER leak raw dialog message');
  assert.match(dlgSummary.pageContentBoundary ?? '', /^wcu_untrusted_[0-9a-f]{32}$/);
  assert.ok(detailsText(result).includes('SECRET_DIALOG_PAYLOAD_R2'), 'Dialog message must be isolated inside Batch page details boundary block');
  await call('keypress', { browserTab: tab, keys: ['Escape'] });
  await call('close_window', { browserTab: tab });
  report.round2AdversarialRegressions = true;

  // Codex Round-3 real Chromium adversarial regressions (P1.1 & P2):
  // P1.1: Delayed popup opening DURING expect (even when the expected text then
  // appears) MUST stop with stopReason "newWindow" and never run step 3.
  tab = await open('/r3-popup');
  const delayedPopupBtnId = good(await call('find', { browserTab: tab, query: 'Delayed Popup', controlType: 'button' })).results[0].id;
  result = await batch(tab, [
    { action: 'click', arguments: { elementId: delayedPopupBtnId } },
    { action: 'expect', arguments: { target: { text: 'Ready after popup' }, timeoutMs: 4000 } },
    { action: 'click', arguments: { target: { text: 'After Popup Click', controlType: 'button' } } }
  ]);
  assert.equal(result.isError, true);
  assert.equal(data(result).stopReason, 'newWindow', JSON.stringify(data(result)));
  assert.equal(data(result).completed, 1, 'expect must not consume or continue after a new tab opens');
  assert.equal(await shows(tab, 'MUST_NOT_CLICK_AFTER_POPUP'), false, 'Step 3 must not run after popup opened during expect');
  // Close any popup tab opened during the test.
  for (const listedTab of good(await call('list_windows')).browserLane?.browsers?.flatMap(b => b.tabs ?? []) ?? []) {
    await call('close_window', { browserTab: listedTab.id });
  }
  // P2: Plain elementId click opening a popup must isolate openedTabs title/URL behind pageContentBoundary.
  tab = await open('/r3-popup');
  const instantPopupBtnId = good(await call('find', { browserTab: tab, query: 'Instant Popup', controlType: 'button' })).results[0].id;
  const afterPopupBtnId = good(await call('find', { browserTab: tab, query: 'After Popup Click', controlType: 'button' })).results[0].id;
  result = await batch(tab, [
    { action: 'click', arguments: { elementId: instantPopupBtnId } },
    { action: 'click', arguments: { elementId: afterPopupBtnId } }
  ]);
  assert.equal(result.isError, true);
  const popSummary = data(result);
  assert.equal(popSummary.stopReason, 'newWindow', JSON.stringify(popSummary));
  assert.equal(result.content[0].text.includes('/destination'), false, 'Trusted JSON block must not leak untrusted openedTabs URL');
  assert.match(popSummary.pageContentBoundary ?? '', /^wcu_untrusted_[0-9a-f]{32}$/);
  assert.ok(detailsText(result).includes('/destination'), 'openedTabs URL must appear inside Batch page details boundary block');
  for (const listedTab of good(await call('list_windows')).browserLane?.browsers?.flatMap(b => b.tabs ?? []) ?? []) {
    await call('close_window', { browserTab: listedTab.id });
  }
  report.round3PopupAndBoundaryRegressions = true;

  // Codex Round-4 real Chromium regressions (#136 C-1 scope/container identity & C-2 nested sub-list pruning):
  // 1) Same-container redraw still completes cleanly.
  tab = await open('/r4-scope?mode=same');
  result = good(await batch(tab, [{ action: 'click', arguments: { target: { rowText: 'File', controlType: 'checkbox', checked: false, match: 'all' } } }]));
  assert.equal(result.stopReason, 'completed');
  assert.equal(result.completed, 1);
  assert.equal(JSON.stringify(result).includes('scopeKey'), false, 'Internal scopeKey must not leak into response');
  assert.equal(JSON.stringify(result).includes('rowKey'), false, 'Internal rowKey must not leak into response');
  assert.ok(await shows(tab, 'A:A1,A2'), 'Same-list redraw must tick both A1 and A2');
  await call('close_window', { browserTab: tab });

  // 2) Same-document replacement in another list (#listB) MUST NOT click B2.
  tab = await open('/r4-scope?mode=otherlist');
  result = await batch(tab, [{ action: 'click', arguments: { target: { rowText: 'File', controlType: 'checkbox', checked: false, match: 'all' } } }]);
  assert.equal(result.isError, true);
  assert.equal(data(result).stopReason, 'ambiguous', JSON.stringify(data(result)));
  assert.equal(data(result).steps.at(-1).acted, 1);
  assert.ok(await shows(tab, 'A:A1'));
  assert.equal(await shows(tab, 'B2'), false, 'Replacement row in another list must NEVER be clicked');
  await call('close_window', { browserTab: tab });

  // 3) Cross-iframe replacement (iframe #listB) MUST NOT click B2.
  tab = await open('/r4-scope?mode=cross');
  result = await batch(tab, [{ action: 'click', arguments: { target: { rowText: 'File', controlType: 'checkbox', checked: false, match: 'all' } } }]);
  assert.equal(result.isError, true);
  assert.equal(data(result).stopReason, 'ambiguous', JSON.stringify(data(result)));
  assert.equal(data(result).steps.at(-1).acted, 1);
  assert.ok(await shows(tab, 'A:A1'));
  assert.ok(await shows(tab, 'B:NONE'), 'Cross-iframe replacement row B2 must NEVER be clicked');
  await call('close_window', { browserTab: tab });

  // 4) Original DOM row moved into another list (#listB) MUST NOT click moved A2 (with or without rowText).
  tab = await open('/r4-scope?mode=move');
  result = await batch(tab, [{ action: 'click', arguments: { target: { rowText: 'File', controlType: 'checkbox', checked: false, match: 'all' } } }]);
  assert.equal(result.isError, true);
  assert.equal(data(result).stopReason, 'ambiguous', JSON.stringify(data(result)));
  assert.equal(data(result).steps.at(-1).acted, 1);
  assert.ok(await shows(tab, 'A:A1'));
  assert.equal(await shows(tab, 'A:A1,A2'), false, 'DOM row moved to another list must NEVER be clicked');
  await call('close_window', { browserTab: tab });

  tab = await open('/r4-scope?mode=move-norow');
  result = await batch(tab, [{ action: 'click', arguments: { target: { controlType: 'checkbox', checked: false, match: 'all' } } }]);
  assert.equal(result.isError, true);
  assert.equal(data(result).stopReason, 'ambiguous', JSON.stringify(data(result)));
  assert.equal(data(result).steps.at(-1).acted, 1);
  assert.ok(await shows(tab, 'A:A1'));
  assert.equal(await shows(tab, 'A:A1,A2'), false, 'Moved checkbox without rowText must still be stopped by scopeKey');
  await call('close_window', { browserTab: tab });

  // 5) New matching element injected mid-batch stops immediately instead of clicking extra items.
  tab = await open('/r4-scope?mode=inject');
  result = await batch(tab, [{ action: 'click', arguments: { target: { rowText: 'File', controlType: 'checkbox', checked: false, match: 'all' } } }]);
  assert.equal(result.isError, true);
  assert.equal(data(result).stopReason, 'ambiguous', JSON.stringify(data(result)));
  assert.equal(data(result).steps.at(-1).acted, 1);
  assert.ok(await shows(tab, 'A:A1'));
  assert.equal(await shows(tab, 'B2'), false);
  await call('close_window', { browserTab: tab });

  // 6) Nested sub-list text must NOT trigger the outer row's checkbox, while inner checkboxes stay independently targetable.
  tab = await open('/r4-nested');
  result = await batch(tab, [{ action: 'click', arguments: { target: { rowText: 'Marker-Nested', controlType: 'checkbox' } } }]);
  assert.equal(result.isError, true);
  assert.equal(data(result).stopReason, 'notFound', JSON.stringify(data(result)));
  assert.ok(await shows(tab, 'CLEAN-OUTER'), 'Outer checkbox must NEVER fire on nested sub-list marker');
  assert.equal(await shows(tab, 'FIRED-OUTER'), false);
  good(await batch(tab, [{ action: 'click', arguments: { target: { rowText: 'Outer-A', controlType: 'checkbox' } } }]));
  assert.ok(await shows(tab, 'FIRED-OUTER'), 'Outer checkbox still matches its own Outer-A label');
  good(await batch(tab, [{ action: 'click', arguments: { target: { rowText: 'Inner-Only', controlType: 'checkbox' } } }]));
  assert.ok(await shows(tab, 'PAIR:FIRED-INNER,'), 'Nested checkbox matches Inner-Only without clicking parent');
  assert.equal(await shows(tab, 'FIRED-PARENT'), false);
  await call('close_window', { browserTab: tab });
  report.round4ScopeAndNestedRowRegressions = true;

  // Codex & Qoder Round-5 real Chromium adversarial regressions (relatedElement
  // label/labelledby pruning, form/toolbar/LayoutTable/fieldset boundaries,
  // no-rowText container/row move & rename, rowgroup redraw, exact column/space
  // identity, single-segment >2000 cap vs static long row, <ol> renumber, and
  // whole-pending validation before clicking B).
  for (const [caseName, tc] of Object.entries(r5AdversarialCases)) {
    tab = await open(`/r5-adv?case=${caseName}`);
    result = await batch(tab, [{ action: 'click', arguments: { target: tc.target } }]);
    const rawText = JSON.stringify(result);
    assert.equal(rawText.includes('scopeKey') || rawText.includes('rowKey') || rawText.includes('origRowSig') || rawText.includes('targetSig') || rawText.includes('knownTypedRefs') || rawText.includes('refId'), false, `${caseName}: internal keys must never leak`);
    const foundLog = good(await call('find', { browserTab: tab, query: 'R5RES:', maxResults: 3 }));
    const actualActed = (foundLog.results?.[0]?.name ?? '').slice('R5RES:'.length).trim().split(/\s+/).filter(Boolean).join(',');
    assert.equal(actualActed, tc.expected, `${caseName}: expected "${tc.expected}", got "${actualActed}" (stopReason=${data(result).stopReason})`);
    await call('close_window', { browserTab: tab });
  }
  report.round5AdversarialMatrix = Object.keys(r5AdversarialCases).length;

  // The plan is checked before its first read or action.
  tab = await open();
  const refused = async (args, pattern) => {
    const answer = await call('batch', args);
    assert.equal(answer.isError, true, JSON.stringify(answer));
    assert.match(answer.content.map(part => part.text ?? '').join('\n'), pattern);
  };
  await refused({ browserTab: tab, steps: [{ action: 'click', arguments: { target: { text: 'A' }, elementId: `${tab}:1` } }] }, /INVALID_ARGUMENTS: .*not both/);
  await refused({ browserTab: tab, steps: [{ action: 'click', arguments: { target: { rowText: 'A' } } }] }, /INVALID_ARGUMENTS: .*rowText needs controlType/);
  await refused({ browserTab: tab, steps: [{ action: 'click', arguments: { target: { text: 'A', script: 'x' } } }] }, /INVALID_ARGUMENTS: .*no property script/);
  await refused({ browserTab: tab, steps: [{ action: 'click', arguments: { target: { text: 'A', match: 'all', max: 21 } } }] }, /INVALID_ARGUMENTS: .*max/);
  await refused({ browserTab: tab, steps: [{ action: 'keypress', arguments: { target: { text: 'A' }, keys: ['Enter'] } }] }, /INVALID_ARGUMENTS: .*does not take a target/);
  await refused({ browserTab: tab, steps: [{ action: 'expect', arguments: { target: { text: 'A' }, count: 51 } }] }, /INVALID_ARGUMENTS: .*count/);
  await refused({ browserTab: tab, steps: [{ action: 'expect', arguments: { target: { text: 'A', match: 'all' } } }] }, /INVALID_ARGUMENTS: .*no property match/);
  await refused({ nativeWindowHandle: 1, steps: [{ action: 'click', saveTabAs: 't', arguments: { x: 1, y: 1 } }] }, /INVALID_ARGUMENTS: .*browserTab batch/);
  // Desktop click with modifiers + explicit background dispatch must be refused explicitly.
  const desktopModRes = await call('click', { x: 10, y: 10, modifiers: ['Control'], dispatch: 'background' });
  assert.equal(desktopModRes.isError, true);
  assert.match(desktopModRes.content.map(part => part.text ?? '').join('\n'), /INVALID_ARGUMENTS: .*foreground|background/i);
  report.validation = true;
  await call('close_window', { browserTab: tab });

  // Unified find setting guard: disabling find must refuse BOTH expect AND action target.
  const noFindClient = new McpTestClient(process.execPath, [fileURLToPath(new URL('../mcp/server.mjs', import.meta.url))], {
    env: { ...process.env, NODE_ENV: 'test', WCU_TEST_NO_TAKEOVER: '1', WCU_BROWSER_HEADLESS: '1', WCU_ENABLED_TOOLS: JSON.stringify(['batch', 'click', 'list_windows', 'set_value']) }
  });
  try {
    await noFindClient.init();
    const noFindTarget = await noFindClient.call('windows_computer_use_batch', { browserTab: 't1', steps: [{ action: 'click', arguments: { target: { text: 'Save' } } }] });
    assert.equal(noFindTarget.isError, true);
    assert.match(noFindTarget.content.map(p => p.text ?? '').join('\n'), /TOOL_DISABLED_IN_SETTINGS: .*target reads the page like find/);
    const noFindExpect = await noFindClient.call('windows_computer_use_batch', { browserTab: 't1', steps: [{ action: 'expect', arguments: { target: { text: 'Save' } } }] });
    assert.equal(noFindExpect.isError, true);
    assert.match(noFindExpect.content.map(p => p.text ?? '').join('\n'), /TOOL_DISABLED_IN_SETTINGS: .*expect reads the page like find/);
    report.findSettingGuard = true;
  } finally {
    noFindClient.child.stdin.end();
    const t = setTimeout(() => noFindClient.child.kill(), 4000);
    if (noFindClient.child.exitCode === null) await new Promise(resolve => noFindClient.child.once('exit', resolve));
    clearTimeout(t);
  }

  const artifact = path.join(root, 'results.json');
  await writeFile(artifact, JSON.stringify({ passed: true, report, scope: 'fixed accessibility trees, then real headless Chromium covering virtual list, delayed navigation, dialog racing, single-row fail-closed, multi-button rows, same-name/mutating match-all, Ctrl/Shift multi-select, untrusted boundary, and find-setting guard', root }, null, 2));
  console.log(JSON.stringify({ passed: true, report, artifact }));
} finally {
  client.child.stdin.end(); const timer = setTimeout(() => client.child.kill(), 6000);
  if (client.child.exitCode === null) await new Promise(resolve => client.child.once('exit', resolve)); clearTimeout(timer);
  await new Promise(resolve => site.close(resolve));
}
