// #136 v0.7.0 UGREEN NAS declarative locator tests:
// 1. text + rowText across 4-column rows (both sibling listitem cells and sibling text cells),
//    plus negative guards (standard ul>li, virtual-scroll spacer, multi-checkbox groups).
// 2. Dual overlapping lists: read-only, zero-scroll hit-test skips covered mirror duplicates
//    for match "first" / "all" / "one" / "last" / nth (including inside iframes).
// 3. Security negative cases: full-screen modal/backdrop and partial modal dialog MUST NEVER
//    be bypassed and MUST still fail with BROWSER_ELEMENT_COVERED.
// 4. match "last" (including >50 matches truncation guard) and 1-based ordinal `nth`
//    (including out-of-range BATCH_TARGET_NOT_FOUND with actual candidate count).
// 5. foldText normalization of leading/embedded PUA iconfont glyphs (U+E000..U+F8FF,
//    Supplementary PUA), U+FFFC, NBSP, ZWSP/BOM with exact:true and pure-PUA fallback.
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BrowserLane,
  foldText,
  locatePageNodes,
  selectLocatedTargets,
  filterCoveredCandidateEntries,
} from '../mcp/browser.mjs';
import {
  areVerticalIntervalsSameRow,
  quadsUnionBounds,
} from '../mcp/browser-hit.mjs';
import { annotatePngBuffer, compareActionRoiBuffers } from '../mcp/visual-controls.mjs';
import { McpTestClient } from './mcp-test-client.mjs';

let serial = 0;
const node = (role, name, children = [], extra = {}) => ({ role, name, children, extra });
const states = values => ({
  properties: Object.entries(values).map(([name, value]) => ({ name, value: { type: 'tristate', value } })),
});
function axTree(spec, frame = 'main') {
  const nodes = [];
  const add = item => {
    const id = ++serial;
    const nodeId = `${frame}|${id}`;
    const ax = {
      nodeId,
      role: { value: item.role },
      ...(item.name !== undefined ? { name: { value: item.name } } : {}),
      backendDOMNodeId: id,
      ...item.extra,
    };
    nodes.push(ax);
    ax.childIds = item.children.map(add);
    return nodeId;
  };
  add(spec);
  return nodes;
}
const box = checked => node('checkbox', '', [], states({ checked: String(checked) }));

const report = { unit: {}, e2e: {} };

// ============================================================================
// PART 1: Pure unit tests (foldText, locatePageNodes, selectLocatedTargets,
//         filterCoveredCandidateEntries)
// ============================================================================

// 1.1 foldText: PUA iconfont glyphs, U+FFFC, ZWSP/BOM/NBSP, pure-PUA fallback
{
  assert.equal(foldText('\ue601 Movie - 共享文件夹'), foldText('Movie - 共享文件夹'));
  assert.equal(foldText('\ue90f\u00a0\u200b Movie - 共享文件夹'), 'movie-共享文件夹');
  assert.equal(foldText('\ufeff\ufffc Movie - 共享文件夹'), 'movie-共享文件夹');
  assert.equal(foldText('\u{F0123} Movie - 共享文件夹'), 'movie-共享文件夹');
  assert.equal(foldText('Movie \ue602 - 共享文件夹'), 'movie-共享文件夹');
  // Pure PUA string must NOT collapse to empty string (prevents matching every node).
  assert.equal(foldText('\ue601'), '\ue601');
  assert.notEqual(foldText('\ue601'), '');
  assert.equal(foldText(''), '');
  // Standard emoji & punctuation remain intact.
  assert.equal(foldText('📁 Movie - 共享文件夹'), '📁movie-共享文件夹');

  const puaTree = axTree(node('RootWebArea', 'NAS', [
    node('list', undefined, [
      node('listitem', '\ue601 Movie - 共享文件夹', [node('StaticText', '\ue601 Movie - 共享文件夹')]),
      node('listitem', '\ufffc TV - 共享文件夹', [node('StaticText', '\ufffc TV - 共享文件夹')]),
      node('button', '\ue601', []),
    ]),
  ]));
  const exactHit = locatePageNodes(puaTree, { text: 'Movie - 共享文件夹', exact: true });
  assert.equal(exactHit.count, 1);
  assert.equal(exactHit.matches[0].node.role.value, 'listitem');
  const substrHit = locatePageNodes(puaTree, { text: 'Movie - 共享文件夹', controlType: 'text' });
  assert.equal(substrHit.count, 1);
  assert.equal(substrHit.matches[0].node.role.value, 'StaticText');
  const fffcHit = locatePageNodes(puaTree, { text: 'TV - 共享文件夹', exact: true });
  assert.equal(fffcHit.count, 1);
  // Searching pure PUA icon must only match that icon button, not Movie/TV.
  const pureIconHit = locatePageNodes(puaTree, { text: '\ue601' });
  assert.equal(pureIconHit.count, 1);
  assert.equal(pureIconHit.matches[0].node.role.value, 'button');
  report.unit.foldPua = true;
}

// 1.2 Multi-cell rows: 4 sibling listitem cells per row (UGREEN NAS exact pattern)
{
  const nasListItemCells = axTree(node('RootWebArea', 'UGREEN NAS', [
    node('list', undefined, [
      node('generic', undefined, [
        node('listitem', '特工.mkv', [box(false), node('StaticText', '特工.mkv')]),
        node('listitem', '4.2 GB', [node('StaticText', '4.2 GB')]),
        node('listitem', '文件夹', [node('StaticText', '文件夹')]),
        node('listitem', '2026-12-10', [node('StaticText', '2026-12-10')]),
      ]),
      node('generic', undefined, [
        node('listitem', '特立.mkv', [box(false), node('StaticText', '特立.mkv')]),
        node('listitem', '3.8 GB', [node('StaticText', '3.8 GB')]),
        node('listitem', '文件夹', [node('StaticText', '文件夹')]),
        node('listitem', '2026-12-11', [node('StaticText', '2026-12-11')]),
      ]),
    ]),
  ]));
  const hit = locatePageNodes(nasListItemCells, { text: '文件夹', rowText: '特工', controlType: 'text' });
  assert.equal(hit.count, 1, 'text + rowText must match the exact type cell on the 特工 row');
  assert.equal(hit.matches[0].node.name.value, '文件夹');
  assert.match(hit.matches[0].row, /特工\.mkv/);
  assert.match(hit.matches[0].row, /文件夹/);
  assert.doesNotMatch(hit.matches[0].row, /特立\.mkv/, 'Row must NEVER bleed into sibling rows');

  // Matching directly on controlType: "listitem" must also work.
  const liHit = locatePageNodes(nasListItemCells, { text: '文件夹', rowText: '特立', controlType: 'listitem' });
  assert.equal(liHit.count, 1);
  assert.equal(liHit.matches[0].node.role.value, 'listitem');
  assert.match(liHit.matches[0].row, /特立\.mkv/);

  // match: "all" across both rows produces distinct rowIdentity for each row.
  const allTypes = locatePageNodes(nasListItemCells, { text: '文件夹', rowText: '特', controlType: 'text', match: 'all' });
  assert.equal(allTypes.count, 2);
  assert.ok(allTypes.matches[0].rowIdentity && allTypes.matches[1].rowIdentity);
  assert.notEqual(allTypes.matches[0].rowIdentity, allTypes.matches[1].rowIdentity);

  // Explicit single semantic row containing 4 listitem cells (works even with 1 row).
  const singleSemanticRow = axTree(node('RootWebArea', 'SingleRow', [
    node('row', undefined, [
      node('listitem', '特工.mkv', [node('StaticText', '特工.mkv')]),
      node('listitem', '4.2 GB', [node('StaticText', '4.2 GB')]),
      node('listitem', '文件夹', [node('StaticText', '文件夹')]),
      node('listitem', '2026-12-10', [node('StaticText', '2026-12-10')]),
    ]),
  ]));
  const singleRowHit = locatePageNodes(singleSemanticRow, { text: '文件夹', rowText: '特工', controlType: 'text' });
  assert.equal(singleRowHit.count, 1);
  assert.match(singleRowHit.matches[0].row, /特工\.mkv.*文件夹/);
  report.unit.nasListItemCells = true;
}

// 1.3 Multi-cell non-semantic rows (4 sibling text cells, including ONLY 1 row matching text!)
{
  const nasDivCells = axTree(node('RootWebArea', 'DivTable', [
    node('generic', undefined, [
      node('generic', undefined, [
        node('generic', '特工.mkv', [node('StaticText', '特工.mkv')]),
        node('generic', '4.2 GB', [node('StaticText', '4.2 GB')]),
        node('generic', '文件夹', [node('StaticText', '文件夹')]),
        node('generic', '2026-12-10', [node('StaticText', '2026-12-10')]),
      ]),
      node('generic', undefined, [
        node('generic', '电影.mp4', [node('StaticText', '电影.mp4')]),
        node('generic', '1.5 GB', [node('StaticText', '1.5 GB')]),
        node('generic', '视频', [node('StaticText', '视频')]),
        node('generic', '2026-12-11', [node('StaticText', '2026-12-11')]),
      ]),
    ]),
  ]));
  // Even though only 1 row has "文件夹", multi-cell row resolution must still assemble the full row.
  const hit = locatePageNodes(nasDivCells, { text: '文件夹', rowText: '特工', controlType: 'text' });
  assert.equal(hit.count, 1);
  assert.equal(hit.matches[0].node.name.value, '文件夹');
  assert.match(hit.matches[0].row, /特工\.mkv.*文件夹/);
  assert.equal(locatePageNodes(nasDivCells, { text: '文件夹', rowText: '电影', controlType: 'text' }).count, 0);

  // Virtual-list positioning wrapper around each multi-cell row (1-child shell > 4 columns).
  const virtualShellRows = axTree(node('RootWebArea', 'VirtualShell', [
    node('generic', undefined, [
      node('generic', undefined, [
        node('generic', undefined, [
          node('StaticText', '特工.mkv'),
          node('StaticText', '4.2 GB'),
          node('StaticText', '文件夹'),
          node('StaticText', '2026-12-10'),
        ]),
      ]),
      node('generic', undefined, [
        node('generic', undefined, [
          node('StaticText', '电影.mp4'),
          node('StaticText', '1.5 GB'),
          node('StaticText', '视频'),
          node('StaticText', '2026-12-11'),
        ]),
      ]),
    ]),
  ]));
  const vHit = locatePageNodes(virtualShellRows, { text: '文件夹', rowText: '特工', controlType: 'text' });
  assert.equal(vHit.count, 1);
  assert.match(vHit.matches[0].row, /特工\.mkv.*文件夹/);
  report.unit.nasTextCells = true;
}

// 1.4 Strict anti-cross-row guards (standard ul>li, virtual spacer, multi-checkbox group)
{
  // Standard ul > li: NEVER merge sibling listitems into one row.
  const stdList = axTree(node('RootWebArea', 'StdList', [
    node('list', undefined, [
      node('listitem', '特工.mkv', [node('StaticText', '特工.mkv')]),
      node('listitem', '文件夹', [node('StaticText', '文件夹')]),
    ]),
  ]));
  assert.equal(locatePageNodes(stdList, { text: '文件夹', rowText: '特工', controlType: 'text' }).count, 0, 'Standard ul>li must NEVER merge sibling rows');

  // Virtual-scroll single spacer wrapping multiple listitems: NEVER treat spacer as one row.
  const virtualSpacer = axTree(node('RootWebArea', 'Spacer', [
    node('list', undefined, [
      node('generic', undefined, [
        node('listitem', '特工.mkv', [node('StaticText', '特工.mkv')]),
        node('listitem', '文件夹', [node('StaticText', '文件夹')]),
        node('listitem', '其他.mkv', [node('StaticText', '其他.mkv')]),
      ]),
    ]),
  ]));
  assert.equal(locatePageNodes(virtualSpacer, { text: '文件夹', rowText: '特工', controlType: 'text' }).count, 0, 'Single virtual-scroll spacer must NEVER merge sibling listitems');

  // Grouped multi-row list where every listitem has its own checkbox: NEVER merge rows.
  const multiCbGroups = axTree(node('RootWebArea', 'MultiCb', [
    node('generic', undefined, [
      node('generic', undefined, [
        node('listitem', undefined, [box(false), node('StaticText', '特工.mkv')]),
        node('listitem', undefined, [box(false), node('StaticText', '文件夹')]),
      ]),
      node('generic', undefined, [
        node('listitem', undefined, [box(false), node('StaticText', '特立.mkv')]),
        node('listitem', undefined, [box(false), node('StaticText', '视频')]),
      ]),
    ]),
  ]));
  assert.equal(locatePageNodes(multiCbGroups, { text: '文件夹', rowText: '特工', controlType: 'text' }).count, 0, 'Multi-checkbox listitem groups must NEVER collapse into one row');
  report.unit.antiCrossRowGuards = true;
}

// 1.5 selectLocatedTargets + match:"last" >50 truncation guard + 1-based nth
{
  const manyItems = axTree(node('RootWebArea', 'Many', [
    node('list', undefined, Array.from({ length: 75 }, (_, i) =>
      node('button', `选择文件 #${i + 1}`, [node('StaticText', `选择文件 #${i + 1}`)]),
    )),
  ]));
  const lastLoc = locatePageNodes(manyItems, { text: '选择文件', controlType: 'button', match: 'last' }, 50);
  assert.equal(lastLoc.count, 75);
  assert.equal(lastLoc.matches.length, 50);
  assert.equal(lastLoc.matches.at(-1).node.name.value, '选择文件 #75', 'match:"last" must never silently truncate to #50');
  const pickedLast = selectLocatedTargets(lastLoc.matches, { match: 'last', totalCount: lastLoc.count });
  assert.equal(pickedLast.ok, true);
  assert.equal(pickedLast.selected.node.name.value, '选择文件 #75');

  const nthLoc = locatePageNodes(manyItems, { text: '选择文件', controlType: 'button', nth: 62 }, 50);
  assert.equal(nthLoc.count, 75);
  assert.ok(nthLoc.matches.length >= 62);
  const picked62 = selectLocatedTargets(nthLoc.matches, { nth: 62, totalCount: nthLoc.count });
  assert.equal(picked62.ok, true);
  assert.equal(picked62.selected.node.name.value, '选择文件 #62');

  const two = [{ id: 't1:1', name: '选择文件' }, { id: 't1:2', name: '选择文件' }];
  assert.equal(selectLocatedTargets(two, { nth: 2 }).selected.id, 't1:2');
  assert.equal(selectLocatedTargets(two, { match: 'last' }).selected.id, 't1:2');
  const outOfRange = selectLocatedTargets(two, { nth: 3 });
  assert.equal(outOfRange.ok, false);
  assert.equal(outOfRange.reason, 'notFound');
  assert.match(outOfRange.error, /BATCH_TARGET_NOT_FOUND.*nth=3.*2/);
  const invalidCombo = selectLocatedTargets(two, { match: 'all', nth: 2 });
  assert.equal(invalidCombo.ok, false);
  assert.equal(invalidCombo.reason, 'invalid');
  report.unit.lastAndNth = true;
}

// 1.6 filterCoveredCandidateEntries pure security contract
{
  // Dual list: bottom coveredByDuplicate, top hit -> keeps only top.
  const dual = filterCoveredCandidateEntries([
    { index: 0, status: 'covered', coveredByDuplicate: true, coveredByModal: false },
    { index: 1, status: 'hit', coveredByDuplicate: false, coveredByModal: false },
  ], { mode: 'first' });
  assert.deepEqual(dual.keptIndices, [1]);
  assert.equal(dual.modalBlocked, false);

  // Full modal overlay covering ALL candidates -> zero skipping (allCovered=true).
  const fullModal = filterCoveredCandidateEntries([
    { index: 0, status: 'covered', coveredByDuplicate: false, coveredByModal: true },
    { index: 1, status: 'covered', coveredByDuplicate: false, coveredByModal: true },
  ], { mode: 'first' });
  assert.deepEqual(fullModal.keptIndices, [0, 1]);
  assert.equal(fullModal.allCovered, true);

  // Partial modal dialog covering ONLY candidate 0 while candidate 1 is hit -> MUST NOT bypass modal!
  const partialModal = filterCoveredCandidateEntries([
    { index: 0, status: 'covered', coveredByDuplicate: false, coveredByModal: true },
    { index: 1, status: 'hit', coveredByDuplicate: false, coveredByModal: false },
  ], { mode: 'first' });
  assert.deepEqual(partialModal.keptIndices, [0, 1]);
  assert.equal(partialModal.modalBlocked, true);

  // Offscreen candidate 0 + visible candidate 1 -> keep both in page order.
  const offscreen = filterCoveredCandidateEntries([
    { index: 0, status: 'offscreen', coveredByDuplicate: false, coveredByModal: false },
    { index: 1, status: 'hit', coveredByDuplicate: false, coveredByModal: false },
  ], { mode: 'first' });
  assert.deepEqual(offscreen.keptIndices, [0, 1]);
  assert.equal(offscreen.hasUnprobed, false);

  // P1-1: Ordinary non-duplicate overlay (e.g. Loading div without role="dialog")
  // covering ONLY first or last item MUST NOT be bypassed!
  const loadingFirst = filterCoveredCandidateEntries([
    { index: 0, status: 'covered', coveredByDuplicate: false, coveredByModal: false },
    { index: 1, status: 'hit', coveredByDuplicate: false, coveredByModal: false },
  ], { mode: 'first' });
  assert.deepEqual(loadingFirst.keptIndices, [0, 1], 'P1-1: non-duplicate overlay on first item must NOT be skipped');
  assert.deepEqual(loadingFirst.skippedCoveredIndices, []);

  const loadingLast = filterCoveredCandidateEntries([
    { index: 0, status: 'hit', coveredByDuplicate: false, coveredByModal: false },
    { index: 1, status: 'covered', coveredByDuplicate: false, coveredByModal: false },
  ], { mode: 'last' });
  assert.deepEqual(loadingLast.keptIndices, [0, 1], 'P1-1: non-duplicate overlay on last item must NOT be skipped');
  assert.deepEqual(loadingLast.skippedCoveredIndices, []);

  // P0-1: Unprobed entries are explicitly tracked and never conflated with offscreen.
  const withUnprobed = filterCoveredCandidateEntries([
    { index: 0, status: 'hit', coveredByDuplicate: false, coveredByModal: false },
    { index: 1, status: 'unprobed', coveredByDuplicate: false, coveredByModal: false },
  ], { mode: 'nth' });
  assert.equal(withUnprobed.hasUnprobed, true);
  assert.deepEqual(withUnprobed.unprobedIndices, [1]);

  // P1-2: Same-frame horizontal alignment geometry helper unit checks.
  assert.equal(areVerticalIntervalsSameRow({ minY: 10, maxY: 30 }, { minY: 12, maxY: 32 }), true);
  assert.equal(areVerticalIntervalsSameRow({ minY: 12, maxY: 28 }, { minY: 0, maxY: 40 }), true);
  assert.equal(areVerticalIntervalsSameRow({ minY: 0, maxY: 20 }, { minY: 20, maxY: 40 }), false, 'Vertically stacked rows must not align');
  assert.equal(areVerticalIntervalsSameRow({ minY: 0, maxY: 20 }, { minY: 40, maxY: 60 }), false);
  assert.equal(areVerticalIntervalsSameRow(null, { minY: 0, maxY: 20 }), false);
  const uBounds = quadsUnionBounds([[10, 100, 110, 100, 110, 120, 10, 120]]);
  assert.deepEqual(uBounds, { minX: 10, minY: 100, maxX: 110, maxY: 120, width: 100, height: 20, cx: 60, cy: 110 });
  assert.equal(quadsUnionBounds([]), null);

  report.unit.coveredFilterContract = true;
}

// ============================================================================
// PART 2: Real headless Chromium end-to-end tests (UGREEN NAS simulation)
// ============================================================================

const nasIframeHtml = `<!doctype html><meta charset="utf-8"><title>NAS File Picker Iframe</title>
<style>
  body { margin: 0; font-family: sans-serif; font-size: 14px; }
  .toolbar { padding: 8px; border-bottom: 1px solid #ddd; display: flex; gap: 12px; }
  .stage { position: relative; height: 220px; margin: 10px; border: 1px solid #ccc; }
  .list-layer { position: absolute; inset: 0; background: #fff; }
  .list-bottom { z-index: 1; }
  .list-top { z-index: 2; }
  .row { display: grid; grid-template-columns: 200px 80px 80px 110px; height: 40px; align-items: center; border-bottom: 1px solid #eee; }
  .cell { padding: 0 8px; height: 40px; line-height: 40px; cursor: pointer; }
  .hidden-cb { width: 0; height: 0; opacity: 0; position: absolute; pointer-events: none; }
  .modal-backdrop { position: fixed; inset: 0; z-index: 999; background: rgba(0,0,0,0.45); display: flex; align-items: center; justify-content: center; }
  .modal-box { background: #fff; padding: 20px; border-radius: 6px; width: 260px; }
  .partial-modal { position: fixed; top: 0; left: 0; width: 140px; height: 90px; z-index: 999; background: #fff; border: 2px solid red; }
</style>
<div class="toolbar">
  <button id="pick-1" onclick="document.querySelector('#btn-log').textContent='PICK:1'">选择文件</button>
  <button id="pick-2" onclick="document.querySelector('#btn-log').textContent='PICK:2'">选择文件</button>
  <span id="counter">共 2 项，选择 0项</span>
  <span id="btn-log">PICK:NONE</span>
  <span id="dbl-log">DBL:NONE</span>
  <span id="pua-log">PUA:NONE</span>
</div>
<div class="stage" id="nas-stage">
  <!-- Dual overlapping list containers (bottom layer first in DOM, covered by top layer) -->
  <div role="list" class="list-layer list-bottom" id="layer-bottom">
    <div class="row">
      <div role="listitem" class="cell"><input type="checkbox" class="hidden-cb" id="b-cb-1"><span>特工.mkv</span></div>
      <div role="listitem" class="cell"><span>4.2 GB</span></div>
      <div role="listitem" class="cell" onclick="toggleRow(0,'bottom')"><span>文件夹</span></div>
      <div role="listitem" class="cell"><span>2026-12-10</span></div>
    </div>
    <div class="row">
      <div role="listitem" class="cell"><input type="checkbox" class="hidden-cb" id="b-cb-2"><span>特立.mkv</span></div>
      <div role="listitem" class="cell"><span>3.8 GB</span></div>
      <div role="listitem" class="cell" onclick="toggleRow(1,'bottom')"><span>文件夹</span></div>
      <div role="listitem" class="cell"><span>2026-12-11</span></div>
    </div>
    <div class="row">
      <div role="listitem" class="cell" ondblclick="document.querySelector('#dbl-log').textContent='DBL:BOTTOM'"><span>来自：BT磁力链下载</span></div>
      <div role="listitem" class="cell"><span>-</span></div>
      <div role="listitem" class="cell"><span>目录</span></div>
      <div role="listitem" class="cell"><span>2026-12-09</span></div>
    </div>
  </div>
  <div role="list" class="list-layer list-top" id="layer-top">
    <div class="row">
      <div role="listitem" class="cell"><input type="checkbox" class="hidden-cb" id="t-cb-1"><span>特工.mkv</span></div>
      <div role="listitem" class="cell"><span>4.2 GB</span></div>
      <div role="listitem" class="cell" onclick="toggleRow(0,'top',event)"><span>文件夹</span></div>
      <div role="listitem" class="cell"><span>2026-12-10</span></div>
    </div>
    <div class="row">
      <div role="listitem" class="cell"><input type="checkbox" class="hidden-cb" id="t-cb-2"><span>特立.mkv</span></div>
      <div role="listitem" class="cell"><span>3.8 GB</span></div>
      <div role="listitem" class="cell" onclick="toggleRow(1,'top',event)"><span>文件夹</span></div>
      <div role="listitem" class="cell"><span>2026-12-11</span></div>
    </div>
    <div class="row">
      <div role="listitem" class="cell" ondblclick="document.querySelector('#dbl-log').textContent='DBL:TOP'"><span>来自：BT磁力链下载</span></div>
      <div role="listitem" class="cell"><span>-</span></div>
      <div role="listitem" class="cell"><span>目录</span></div>
      <div role="listitem" class="cell"><span>2026-12-09</span></div>
    </div>
  </div>
</div>
<!-- PUA iconfont prefix item (like UGREEN NAS "\ue601 Movie - 共享文件夹") -->
<div role="list" id="fav-list" style="margin: 10px;">
  <div role="listitem" style="padding: 6px; cursor: pointer;" ondblclick="document.querySelector('#pua-log').textContent='PUA:MOVIE'">\ue601 Movie - 共享文件夹</div>
</div>
<!-- Non-semantic 4-column div table where ONLY 1 row is "文件夹" -->
<div id="div-table" style="margin: 10px;">
  <div class="row">
    <div class="cell"><span>星际穿越.mkv</span></div>
    <div class="cell"><span>8.1 GB</span></div>
    <div class="cell" onclick="document.querySelector('#div-log').textContent='DIV:INTERSTELLAR'"><span>文件夹</span></div>
    <div class="cell"><span>2026-12-08</span></div>
  </div>
  <div class="row">
    <div class="cell"><span>纪录片.mp4</span></div>
    <div class="cell"><span>1.2 GB</span></div>
    <div class="cell" onclick="document.querySelector('#div-log').textContent='DIV:DOC'"><span>视频</span></div>
    <div class="cell"><span>2026-12-07</span></div>
  </div>
</div>
<p id="div-log">DIV:NONE</p>
<p id="row-log">ROW:NONE</p>
<script>
const picked = new Set();
const hits = [];
function toggleRow(idx, layer, ev) {
  if (!ev || !ev.ctrlKey) picked.clear();
  picked.add(idx);
  hits.push(layer + ':' + idx);
  ['b-cb-1','t-cb-1'].forEach(id => { document.getElementById(id).checked = picked.has(0); });
  ['b-cb-2','t-cb-2'].forEach(id => { document.getElementById(id).checked = picked.has(1); });
  document.querySelector('#counter').textContent = '共 2 项，选择 ' + picked.size + '项';
  document.querySelector('#row-log').textContent = 'ROW:' + hits.join(',');
}
</script>`;

const nasHostHtml = `<!doctype html><meta charset="utf-8"><title>UGREEN NAS Host</title>
<div role="dialog" aria-label="选择文件弹窗" style="width:620px;height:520px;border:1px solid #999;">
  <iframe id="nas-frame" src="/nas-iframe" style="width:600px;height:500px;border:0"></iframe>
</div>`;

const modalGuardHtml = mode => `<!doctype html><meta charset="utf-8"><title>Modal Guard ${mode}</title>
<style>
  body { margin: 0; font-family: sans-serif; }
  .stage { position: relative; width: 420px; height: 120px; margin: 10px; }
  .layer { position: absolute; inset: 0; }
  .row { display: flex; gap: 10px; height: 40px; align-items: center; }
  .backdrop { position: fixed; inset: 0; z-index: 999; background: rgba(0,0,0,0.4); }
  .partial-dialog { position: fixed; top: 0; left: 0; width: 150px; height: 80px; z-index: 999; background: #fff; border: 2px solid #c00; }
</style>
${mode === 'full' ? '<div class="backdrop" id="modal-backdrop"><div role="dialog" aria-modal="true">请先处理安全确认弹窗</div></div>' : ''}
${mode === 'plain-overlay' ? '<div class="backdrop" id="plain-overlay">加载遮罩</div>' : ''}
${mode === 'partial' ? '<div role="dialog" aria-modal="true" class="partial-dialog">确认弹窗挡住第1个按钮</div>' : ''}
${mode === 'sibling-backdrop' ? '<div class="partial-dialog" id="sib-mask"></div><div role="dialog" aria-modal="true" style="position:fixed;bottom:10px;right:10px;z-index:1000;background:#fff;border:1px solid #333;">安全提示</div>' : ''}
${(mode === 'full' || mode === 'plain-overlay') ? `
<div class="stage">
  <div role="list" class="layer" style="z-index:1"><div class="row"><button onclick="document.querySelector('#m-out').textContent='LEAK:BOTTOM'">提交</button></div></div>
  <div role="list" class="layer" style="z-index:2"><div class="row"><button onclick="document.querySelector('#m-out').textContent='LEAK:TOP'">提交</button></div></div>
</div>` : `
<div style="display:flex; gap: 180px; padding: 20px;">
  <button id="del-1" onclick="document.querySelector('#m-out').textContent='LEAK:DEL1'">删除</button>
  <button id="del-2" onclick="document.querySelector('#m-out').textContent='LEAK:DEL2'">删除</button>
</div>`}
<p id="m-out">CLEAN</p>`;

const reversedDualHtml = `<!doctype html><meta charset="utf-8"><title>Reversed Dual List</title>
<style>
  .stage { position: relative; width: 320px; height: 120px; }
  .layer { position: absolute; inset: 0; background: #fff; }
  .row { height: 40px; display: flex; align-items: center; }
</style>
<div class="stage">
  <!-- Earlier in DOM, HIGHER z-index (visible top layer) -->
  <div role="list" class="layer" style="z-index: 2;">
    <div class="row"><button onclick="document.querySelector('#rev-out').textContent='REV:TOP1'">操作</button></div>
    <div class="row"><button onclick="document.querySelector('#rev-out').textContent='REV:TOP2'">操作</button></div>
  </div>
  <!-- Later in DOM, LOWER z-index (covered bottom layer) -->
  <div role="list" class="layer" style="z-index: 1;">
    <div class="row"><button onclick="document.querySelector('#rev-out').textContent='REV:BOT1'">操作</button></div>
    <div class="row"><button onclick="document.querySelector('#rev-out').textContent='REV:BOT2'">操作</button></div>
  </div>
</div>
<p id="rev-out">REV:NONE</p>`;

const longLastHtml = `<!doctype html><meta charset="utf-8"><title>Long List Last Test</title>
<div id="long-btns">${Array.from({ length: 65 }, (_, i) =>
  `<button style="display:block;height:28px;margin:2px" onclick="document.querySelector('#long-out').textContent='LONG:${i + 1}'">选择文件</button>`,
).join('')}</div>
<p id="long-out">LONG:NONE</p>`;

// R2 P0-1 / P1-1 / P1-2 / P2-1 regression fixtures (matching Codex adversarial probes)
let r2Logs = [];
const r2Btn = (label, y, extraStyle = '') =>
  `<button style="position:absolute;left:40px;top:${y}px;width:140px;height:19px;${extraStyle}" onclick="fetch('/r2-log/${label}')">Choose</button>`;
const r2PairsHtml = n => `<!doctype html><meta charset="utf-8"><title>Pair ${n}</title><body style="margin:0">${
  Array.from({ length: n }, (_, i) =>
    `<div>${r2Btn(`top${i + 1}`, 5 + i * 21, 'z-index:3')}${r2Btn(`bot${i + 1}`, 5 + i * 21)}</div>`,
  ).join('')
}</body>`;
const r2DupHtml = n => {
  const layer = prefix => Array.from({ length: n }, (_, i) => r2Btn(`${prefix}${i + 1}`, 5 + i * 20)).join('');
  return `<!doctype html><meta charset="utf-8"><title>Dup ${n}</title><body style="margin:0"><div>${layer('bot')}</div><div>${layer('top')}</div></body>`;
};
const r2LoadingHtml = mode => {
  const block = (y, attrs = '') =>
    `<div ${attrs} style="position:absolute;left:20px;top:${y}px;width:220px;height:23px;z-index:5;background:#aaa">Loading</div>`;
  const overlay = mode === 'first' ? block(39)
    : mode === 'last' ? block(139)
    : mode === 'modal' ? block(39, 'role="dialog" aria-modal="true"')
    : '';
  return `<!doctype html><meta charset="utf-8"><title>Loading ${mode}</title><body style="margin:0">${r2Btn('1', 40)}${r2Btn('2', 140)}${overlay}</body>`;
};
const r2RowHtml = (kind, horizontal) => {
  const isListItem = kind === 'listitem';
  const one = (id, t) => `<div ${isListItem ? 'role="listitem"' : ''} onclick="fetch('/r2-log/${id}')">${t}</div>`;
  const group = (id, texts) =>
    `<div role="group" style="display:flex;flex-direction:${horizontal ? 'row' : 'column'};gap:8px">${texts.map((t, i) => one(`${id}${i}`, t)).join('')}</div>`;
  return `<!doctype html><meta charset="utf-8"><title>Row ${kind} ${horizontal ? 'horiz' : 'vert'}</title><body><main ${isListItem ? 'role="list"' : ''}>${
    group('A', ['Alice', '42', 'Folder', 'one']) + group('B', ['Bob', '89', 'Image', 'two'])
  }</main></body>`;
};
const r2PwdHtml = `<!doctype html><meta charset="utf-8"><title>Password Direct Shot</title>
<body style="margin:0;height:1600px;position:relative;background:#fff">
  <input type="password" aria-label="Password" style="position:absolute;left:100px;top:100px;width:240px;height:100px;border:0;padding:0;box-sizing:border-box">
  <input type="text" autocomplete="one-time-code" aria-label="OTP" style="position:absolute;left:100px;top:900px;width:200px;height:40px;border:0;padding:0;box-sizing:border-box">
  <iframe src="/r2-pwd-iframe" style="position:absolute;left:400px;top:120px;width:220px;height:80px;border:0;padding:0"></iframe>
</body>`;
const r2PwdIframeHtml = `<!doctype html><meta charset="utf-8"><body style="margin:0;background:#fff">
  <input type="text" style="position:absolute;left:10px;top:15px;width:160px;height:36px;border:0;padding:0;-webkit-text-security:disc">
</body>`;
const r2OffscreenPairsHtml = n => `<!doctype html><meta charset="utf-8"><title>Offscreen Pair ${n}</title><body style="margin:0;height:${1300 + n * 30}px">${
  Array.from({ length: n }, (_, i) =>
    `<div>${r2Btn(`top${i + 1}`, 1200 + i * 25, 'z-index:3')}${r2Btn(`bot${i + 1}`, 1200 + i * 25)}</div>`,
  ).join('')
}</body>`;
const r2OffscreenDupHtml = n => {
  const layer = prefix => Array.from({ length: n }, (_, i) => r2Btn(`${prefix}${i + 1}`, 1200 + i * 25)).join('');
  return `<!doctype html><meta charset="utf-8"><title>Offscreen Dup ${n}</title><body style="margin:0;height:${1300 + n * 30}px"><div>${layer('bot')}</div><div>${layer('top')}</div></body>`;
};
const r2OffscreenUniqueHtml = n => `<!doctype html><meta charset="utf-8"><title>Offscreen Unique ${n}</title><body style="margin:0;height:${1300 + n * 30}px">${
  Array.from({ length: n }, (_, i) => r2Btn(`top${i + 1}`, 1200 + i * 25)).join('')
}</body>`;
const r2AlertRow3Html = isModal => `<!doctype html><meta charset="utf-8"><title>Alert Row3 ${isModal ? 'modal' : 'loading'}</title><body style="margin:0">${
  Array.from({ length: 4 }, (_, i) =>
    `<div>${r2Btn(`top${i + 1}`, 20 + i * 35, 'z-index:3')}${r2Btn(`bot${i + 1}`, 20 + i * 35)}</div>`,
  ).join('')
}<div ${isModal ? 'role="dialog" aria-modal="true"' : ''} style="position:absolute;left:20px;top:${20 + 2 * 35 - 4}px;width:220px;height:28px;z-index:10;background:#ccc">Loading</div></body>`;
const r2PwdTransformHtml = `<!doctype html><meta charset="utf-8"><title>Transform Password Iframe</title>
<body style="margin:0;height:900px;position:relative;background:#fff">
  <iframe src="/r2-pwd-scaled-child" style="position:absolute;left:60px;top:60px;width:500px;height:280px;border:0;padding:0;transform:scale(2);transform-origin:0 0"></iframe>
  <iframe src="/r2-pwd-rotated-child" style="position:absolute;left:640px;top:420px;width:120px;height:60px;border:0;padding:0;transform:rotate(15deg);transform-origin:0 0"></iframe>
</body>`;
const r2PwdScaledChildHtml = `<!doctype html><meta charset="utf-8"><body style="margin:0;background:#fff">
  <input type="password" aria-label="ScaledPwd" style="position:absolute;left:40px;top:40px;width:240px;height:100px;border:0;padding:0;box-sizing:border-box">
</body>`;
const r2PwdRotatedChildHtml = `<!doctype html><meta charset="utf-8"><body style="margin:0;background:#fff">
  <input type="password" aria-label="RotatedPwd" style="position:absolute;left:10px;top:10px;width:90px;height:36px;border:0;padding:0;box-sizing:border-box">
</body>`;
const r3FrameListHtml = mode => {
  const btn = (s, y) => `<button style="position:absolute;left:40px;top:${y}px;width:140px;height:19px" onclick="fetch('/r2-log/${s}')">Choose</button>`;
  const fr = (s, y, z) => `<iframe style="position:absolute;left:15px;top:${y}px;z-index:${z};border:none;width:190px;height:27px" srcdoc="${btn(s, 2).replace('left:40', 'left:25').replaceAll('"', '&quot;')}"></iframe>`;
  const base = mode.endsWith('in') ? 20 : 1200;
  return `<!doctype html><meta charset="utf-8"><title>FrameList ${mode}</title><body style="margin:0;height:1600px">${
    Array.from({ length: 6 }, (_, i) => {
      const y = base + 36 * i;
      return fr(`top${i + 1}`, y, 3) + (mode.startsWith('dual') ? fr(`bot${i + 1}`, y, 1) : mode.startsWith('mix') ? btn(`bot${i + 1}`, y + 2) : '');
    }).join('')
  }</body>`;
};

const site = http.createServer((req, res) => {
  const parsed = new URL(req.url, 'http://127.0.0.1');
  if (parsed.pathname.startsWith('/r2-log/')) {
    r2Logs.push(parsed.pathname);
    res.writeHead(204);
    res.end();
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  if (parsed.pathname === '/nas-iframe') res.end(nasIframeHtml);
  else if (parsed.pathname === '/modal-full') res.end(modalGuardHtml('full'));
  else if (parsed.pathname === '/modal-plain-overlay') res.end(modalGuardHtml('plain-overlay'));
  else if (parsed.pathname === '/modal-partial') res.end(modalGuardHtml('partial'));
  else if (parsed.pathname === '/modal-sibling-backdrop') res.end(modalGuardHtml('sibling-backdrop'));
  else if (parsed.pathname === '/reversed-dual') res.end(reversedDualHtml);
  else if (parsed.pathname === '/long-last') res.end(longLastHtml);
  else if (/^\/pair(\d+)$/.test(parsed.pathname)) res.end(r2PairsHtml(Number(parsed.pathname.slice(5))));
  else if (/^\/dup(\d+)$/.test(parsed.pathname)) res.end(r2DupHtml(Number(parsed.pathname.slice(4))));
  else if (parsed.pathname === '/loading-first') res.end(r2LoadingHtml('first'));
  else if (parsed.pathname === '/loading-last') res.end(r2LoadingHtml('last'));
  else if (parsed.pathname === '/loading-modal') res.end(r2LoadingHtml('modal'));
  else if (parsed.pathname === '/row-listitem') res.end(r2RowHtml('listitem', false));
  else if (parsed.pathname === '/row-horizontal-listitem') res.end(r2RowHtml('listitem', true));
  else if (parsed.pathname === '/row-plain') res.end(r2RowHtml('plain', false));
  else if (parsed.pathname === '/row-horizontal-plain') res.end(r2RowHtml('plain', true));
  else if (parsed.pathname === '/r2-pwd') res.end(r2PwdHtml);
  else if (parsed.pathname === '/r2-pwd-iframe') res.end(r2PwdIframeHtml);
  else if (/^\/offscreen-pair(\d+)$/.test(parsed.pathname)) res.end(r2OffscreenPairsHtml(Number(parsed.pathname.slice(15))));
  else if (/^\/offscreen-dup(\d+)$/.test(parsed.pathname)) res.end(r2OffscreenDupHtml(Number(parsed.pathname.slice(14))));
  else if (/^\/offscreen-unique(\d+)$/.test(parsed.pathname)) res.end(r2OffscreenUniqueHtml(Number(parsed.pathname.slice(17))));
  else if (parsed.pathname === '/alert-modal') res.end(r2AlertRow3Html(true));
  else if (parsed.pathname === '/alert-loading') res.end(r2AlertRow3Html(false));
  else if (parsed.pathname === '/r2-pwd-transform') res.end(r2PwdTransformHtml);
  else if (parsed.pathname === '/r2-pwd-scaled-child') res.end(r2PwdScaledChildHtml);
  else if (parsed.pathname === '/r2-pwd-rotated-child') res.end(r2PwdRotatedChildHtml);
  else if (/^\/frame-(solo|dual|dualin|mix|mixin)$/.test(parsed.pathname)) res.end(r3FrameListHtml(parsed.pathname.slice(7)));
  else res.end(nasHostHtml);
});
await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${site.address().port}`;
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-issue136-nas-'));
await mkdir(path.join(root, 'local'));

// 2A: End-to-end through full MCP server (`windows_computer_use_batch`)
const client = new McpTestClient(process.execPath, [fileURLToPath(new URL('../mcp/server.mjs', import.meta.url))], {
  env: {
    ...process.env,
    NODE_ENV: 'test',
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_BROWSER_HEADLESS: '1',
    WCU_IMAGE_MODE: 'file',
    LOCALAPPDATA: path.join(root, 'local'),
    WCU_BROWSER_PROFILE: path.join(root, 'agent-mcp'),
  },
});
const call = (name, args = {}) => client.call('windows_computer_use_' + name, args);
const data = result => JSON.parse(result.content[0].text);
const good = result => { assert.equal(result.isError, undefined, JSON.stringify(result)); return data(result); };
const open = async urlPath => good(await call('set_value', { elementId: 'new-tab', value: `${baseUrl}${urlPath}` })).opened.id;
const shows = async (tab, query) => good(await call('find', { browserTab: tab, query, maxResults: 20 })).results.length > 0;
const batch = (tab, steps) => call('batch', { browserTab: tab, steps });

try {
  await client.init();

  // E2E-1: Full UGREEN NAS flow inside iframe inside dialog:
  // - text + rowText on 4 listitem cells (with dual overlapping lists!)
  // - Ctrl multi-select on second row
  // - double_click on dual overlapping BT folder with match:"first" (zero BROWSER_ELEMENT_COVERED!)
  // - double_click on PUA-prefixed "\ue601 Movie - 共享文件夹" with exact:true
  // - text + rowText on 4 non-semantic div text cells (only 1 row has "文件夹")
  let tab = await open('/');
  const nasFlow = [
    { action: 'click', arguments: { target: { text: '文件夹', rowText: '特工', controlType: 'text', match: 'first' } } },
    { action: 'expect', arguments: { target: { text: '共 2 项，选择 1项' }, timeoutMs: 2000 } },
    { action: 'click', arguments: { target: { text: '文件夹', rowText: '特立', controlType: 'text', match: 'first' }, modifiers: ['Control'] } },
    { action: 'expect', arguments: { target: { text: '共 2 项，选择 2项' }, timeoutMs: 2000 } },
    { action: 'double_click', arguments: { target: { text: '来自：BT磁力链下载', controlType: 'text', match: 'first' } } },
    { action: 'double_click', arguments: { target: { text: 'Movie - 共享文件夹', exact: true } } },
    { action: 'click', arguments: { target: { text: '文件夹', rowText: '星际穿越', controlType: 'text' } } },
  ];
  const nasRes = good(await batch(tab, nasFlow));
  assert.equal(nasRes.ok, true);
  assert.equal(nasRes.completed, nasFlow.length);
  assert.ok(await shows(tab, 'ROW:top:0,top:1'), 'Both rows clicked on TOP visible layer, never bottom covered layer');
  assert.ok(await shows(tab, 'DBL:TOP'), 'Double-click on dual-list entry hit TOP layer cleanly');
  assert.ok(await shows(tab, 'PUA:MOVIE'), 'PUA-prefixed Movie folder matched with exact:true');
  assert.ok(await shows(tab, 'DIV:INTERSTELLAR'), '4-column non-semantic div row matched unique type cell');
  // Verify no internal fields leaked.
  assert.equal(JSON.stringify(nasRes).includes('rowTopNode'), false);
  await call('close_window', { browserTab: tab });
  report.e2e.nasFullIframeFlow = true;

  // E2E-2: match:"all" on dual overlapping lists clicks ONLY top layer (2 rows, not 4, zero BROWSER_ELEMENT_COVERED).
  tab = await open('/');
  const allRes = good(await batch(tab, [
    { action: 'click', arguments: { target: { text: '文件夹', rowText: '特', controlType: 'text', match: 'all' } } },
  ]));
  assert.equal(allRes.ok, true);
  assert.equal(allRes.steps.filter(s => s.index === 1).length, 2, 'match:"all" must deduplicate covered bottom mirror layer and act only on top 2 rows');
  assert.ok(await shows(tab, 'ROW:top:0,top:1'));
  await call('close_window', { browserTab: tab });
  report.e2e.dualListMatchAll = true;

  // E2E-3 (Security Negative): Full-screen modal backdrop over dual overlapping lists MUST still fail with BROWSER_ELEMENT_COVERED.
  tab = await open('/modal-full');
  const fullModalRes = await batch(tab, [
    { action: 'click', arguments: { target: { text: '提交', controlType: 'button', match: 'first' } } },
  ]);
  assert.equal(fullModalRes.isError, true, 'Full modal backdrop must block click');
  assert.match(JSON.stringify(data(fullModalRes)), /BROWSER_ELEMENT_COVERED/, 'Full modal must report BROWSER_ELEMENT_COVERED');
  assert.ok(await shows(tab, 'CLEAN'), 'Blocked button under full modal must NOT fire');
  await call('close_window', { browserTab: tab });
  report.e2e.fullModalBlocked = true;

  // E2E-4 (Security Negative): Partial modal dialog covering button 1 MUST NOT be bypassed to click button 2.
  tab = await open('/modal-partial');
  const partialModalRes = await batch(tab, [
    { action: 'click', arguments: { target: { text: '删除', controlType: 'button', match: 'first' } } },
  ]);
  assert.equal(partialModalRes.isError, true, 'Partial modal covering match 1 must NOT be bypassed');
  assert.match(JSON.stringify(data(partialModalRes)), /BROWSER_ELEMENT_COVERED/, 'Partial modal must report BROWSER_ELEMENT_COVERED');
  assert.ok(await shows(tab, 'CLEAN'), 'Must NOT skip past modal to click Delete #2');
  await call('close_window', { browserTab: tab });
  report.e2e.partialModalBlocked = true;

  // E2E-5 (Security Negative): Plain non-ARIA full-screen overlay covering all candidates MUST still fail closed.
  tab = await open('/modal-plain-overlay');
  const plainOverlayRes = await batch(tab, [
    { action: 'click', arguments: { target: { text: '提交', controlType: 'button', match: 'first' } } },
  ]);
  assert.equal(plainOverlayRes.isError, true, 'Plain full-screen overlay must block click');
  assert.match(JSON.stringify(data(plainOverlayRes)), /BROWSER_ELEMENT_COVERED/);
  assert.ok(await shows(tab, 'CLEAN'));
  await call('close_window', { browserTab: tab });
  report.e2e.plainOverlayBlocked = true;

  // E2E-6 (Security Negative): Sibling backdrop covering button 1 while external aria-modal dialog is active MUST NOT be bypassed.
  tab = await open('/modal-sibling-backdrop');
  const sibBackdropRes = await batch(tab, [
    { action: 'click', arguments: { target: { text: '删除', controlType: 'button', match: 'first' } } },
  ]);
  assert.equal(sibBackdropRes.isError, true, 'Sibling modal backdrop must NOT be bypassed');
  assert.match(JSON.stringify(data(sibBackdropRes)), /BROWSER_ELEMENT_COVERED/);
  assert.ok(await shows(tab, 'CLEAN'));
  await call('close_window', { browserTab: tab });
  report.e2e.siblingBackdropBlocked = true;

  // E2E-7 (#136 MCP server.mjs E2E): batch nth:2, match:"last" on 65 items, out-of-range nth, nth+match conflict, expect rejects nth.
  tab = await open('/');
  const badNthMatch = await batch(tab, [
    { action: 'click', arguments: { target: { text: '选择文件', controlType: 'button', match: 'first', nth: 2 } } },
  ]);
  assert.equal(badNthMatch.isError, true, 'nth + match must be rejected by server.mjs');
  assert.match(badNthMatch.content[0].text, /INVALID_ARGUMENTS/);

  const badExpectNth = await batch(tab, [
    { action: 'expect', arguments: { target: { text: '选择文件', controlType: 'button', nth: 2 } } },
  ]);
  assert.equal(badExpectNth.isError, true, 'expect must reject nth');
  assert.match(badExpectNth.content[0].text, /INVALID_ARGUMENTS/);

  const mcpNth2 = await batch(tab, [
    { action: 'click', arguments: { target: { text: '选择文件', controlType: 'button', nth: 2 } } },
  ]);
  assert.equal(mcpNth2.isError, undefined, `MCP batch nth:2 failed: ${JSON.stringify(mcpNth2)}`);
  assert.equal(data(mcpNth2).ok, true);
  assert.ok(await shows(tab, 'PICK:2'), 'MCP batch nth:2 must click second 选择文件');

  const mcpNthOob = await batch(tab, [
    { action: 'click', arguments: { target: { text: '选择文件', controlType: 'button', nth: 3 } } },
  ]);
  assert.equal(mcpNthOob.isError, true);
  assert.equal(data(mcpNthOob).stopReason, 'notFound');
  assert.match(JSON.stringify(data(mcpNthOob)), /nth=3/);
  await call('close_window', { browserTab: tab });

  tab = await open('/long-last');
  const mcpLast65 = await batch(tab, [
    { action: 'click', arguments: { target: { text: '选择文件', controlType: 'button', match: 'last' } } },
  ]);
  assert.equal(mcpLast65.isError, undefined, `MCP batch match:"last" on 65 items failed: ${JSON.stringify(mcpLast65)}`);
  assert.equal(data(mcpLast65).ok, true);
  assert.ok(await shows(tab, 'LONG:65'), 'MCP batch match:"last" must click #65, not #50');
  await call('close_window', { browserTab: tab });
  report.e2e.mcpBatchNthAndLast65 = true;

  // E2E-8 (#165 MCP server.mjs + browserTab): grid:"coords" breaks skipIfUnchanged cache when grid options change and caches on exact repeat.
  tab = await open('/modal-full');
  const shotBase = await call('screenshot', { browserTab: tab, skipIfUnchanged: true });
  assert.equal(shotBase.isError, undefined);
  const shotBaseMeta = data(shotBase);
  assert.ok(shotBaseMeta.screenshot?.path || shotBase.content.some(c => c.type === 'image'), 'Initial screenshot must return image path or payload');
  const basePngBytes = shotBaseMeta.screenshot?.path ? readFileSync(shotBaseMeta.screenshot.path) : null;

  const shotCoords = await call('screenshot', {
    browserTab: tab,
    grid: 'coords',
    gridStep: 50,
    gridMajorStep: 200,
    gridLabels: true,
    skipIfUnchanged: true,
  });
  assert.equal(shotCoords.isError, undefined, `browserTab grid:"coords" failed: ${JSON.stringify(shotCoords)}`);
  const shotCoordsMeta = data(shotCoords);
  assert.equal(shotCoordsMeta.unchangedSinceLastCapture, false, 'Switching from none to grid:"coords" must break skipIfUnchanged cache');
  assert.equal(shotCoordsMeta.grid, 'coords');
  assert.equal(shotCoordsMeta.gridStep, 50);
  assert.equal(shotCoordsMeta.gridMajorStep, 200);
  assert.equal(shotCoordsMeta.gridLabels, true);
  assert.equal(shotCoordsMeta.screenshot?.annotated, true);
  assert.ok(shotCoordsMeta.screenshot?.path || shotCoords.content.some(c => c.type === 'image'), 'grid:"coords" screenshot must return annotated image');
  const coordsPngBytes = shotCoordsMeta.screenshot?.path ? readFileSync(shotCoordsMeta.screenshot.path) : null;
  if (basePngBytes && coordsPngBytes) {
    assert.equal(coordsPngBytes.equals(basePngBytes), false, 'grid:"coords" annotated PNG must differ from ungridded PNG');
  }

  const shotNoLabels = await call('screenshot', {
    browserTab: tab,
    grid: 'coords',
    gridStep: 50,
    gridMajorStep: 200,
    gridLabels: false,
    skipIfUnchanged: true,
  });
  assert.equal(shotNoLabels.isError, undefined);
  const shotNoLabelsMeta = data(shotNoLabels);
  assert.equal(shotNoLabelsMeta.unchangedSinceLastCapture, false, 'Toggling gridLabels must break skipIfUnchanged cache');
  assert.equal(shotNoLabelsMeta.gridLabels, false);
  assert.equal(shotNoLabelsMeta.screenshot?.annotated, true);
  const noLabelsPngBytes = shotNoLabelsMeta.screenshot?.path ? readFileSync(shotNoLabelsMeta.screenshot.path) : null;
  if (coordsPngBytes && noLabelsPngBytes) {
    assert.equal(noLabelsPngBytes.equals(coordsPngBytes), false, 'gridLabels:false PNG must differ from gridLabels:true PNG');
  }

  const shotNoLabelsRepeat = await call('screenshot', {
    browserTab: tab,
    grid: 'coords',
    gridStep: 50,
    gridMajorStep: 200,
    gridLabels: false,
    skipIfUnchanged: true,
  });
  assert.equal(shotNoLabelsRepeat.isError, undefined);
  assert.equal(data(shotNoLabelsRepeat).unchangedSinceLastCapture, true, 'Identical grid:"coords" capture must hit skipIfUnchanged cache');
  await call('close_window', { browserTab: tab });
  report.e2e.mcpBrowserCoordGridCache = true;

  // E2E-9 (P0-1): Overlapping pair12/pair13/pair15/pair30 and layered dup26 ordinal & batch-all accuracy.
  const runLoggedClick = async (route, selector) => {
    const t = await open(route);
    r2Logs = [];
    const res = await batch(t, [{ action: 'click', arguments: { target: { text: 'Choose', controlType: 'button', ...selector } } }]);
    await new Promise(resolve => setTimeout(resolve, 100));
    const logs = [...r2Logs];
    await call('close_window', { browserTab: t });
    return { raw: res, meta: data(res), logs };
  };

  for (const [route, selector, expectedLogs] of [
    ['/pair12', { nth: 12 }, ['/r2-log/top12']],
    ['/pair13', { nth: 13 }, ['/r2-log/top13']],
    ['/pair15', { match: 'all', max: 20 }, Array.from({ length: 15 }, (_, i) => `/r2-log/top${i + 1}`)],
    ['/pair30', { nth: 10 }, ['/r2-log/top10']],
    ['/pair30', { nth: 13 }, ['/r2-log/top13']],
    ['/pair30', { nth: 15 }, ['/r2-log/top15']],
    ['/pair30', { nth: 25 }, ['/r2-log/top25']],
    ['/pair30', { match: 'last' }, ['/r2-log/top30']],
    ['/dup2', { match: 'first' }, ['/r2-log/top1']],
    ['/dup26', { match: 'first' }, ['/r2-log/top1']],
    ['/dup26', { nth: 25 }, ['/r2-log/top25']],
  ]) {
    const out = await runLoggedClick(route, selector);
    assert.equal(out.raw.isError, undefined, `Expected success on ${route} ${JSON.stringify(selector)}: ${JSON.stringify(out.meta)}`);
    assert.equal(out.meta.completed, 1, `Expected completed=1 on ${route} ${JSON.stringify(selector)}`);
    assert.deepEqual(out.logs, expectedLogs, `Wrong click targets on ${route} ${JSON.stringify(selector)}`);
  }
  const pair30Oob = await runLoggedClick('/pair30', { nth: 31 });
  assert.equal(pair30Oob.raw.isError, true);
  assert.equal(pair30Oob.meta.stopReason, 'notFound');
  assert.deepEqual(pair30Oob.logs, [], 'pair30 nth:31 must fail notFound with 0 clicks');

  const pair30TooMany = await runLoggedClick('/pair30', { match: 'all', max: 20 });
  assert.equal(pair30TooMany.raw.isError, true);
  assert.equal(pair30TooMany.meta.stopReason, 'tooMany');
  assert.deepEqual(pair30TooMany.logs, [], 'pair30 match:all max:20 must fail tooMany with 0 clicks');
  report.e2e.r2PairsAndDup26 = true;

  // E2E-10 (P1-1): Plain non-modal Loading div covering first or last item MUST NOT be skipped.
  for (const [route, selector] of [
    ['/loading-first', { match: 'first' }],
    ['/loading-last', { match: 'last' }],
    ['/loading-modal', { match: 'first' }],
  ]) {
    const out = await runLoggedClick(route, selector);
    assert.equal(out.raw.isError, true, `${route} must reject with BROWSER_ELEMENT_COVERED`);
    assert.match(JSON.stringify(out.meta), /BROWSER_ELEMENT_COVERED/, `${route} must report BROWSER_ELEMENT_COVERED`);
    assert.deepEqual(out.logs, [], `${route} must dispatch 0 clicks`);
  }
  report.e2e.r2LoadingOverlayGuarded = true;

  // E2E-11 (P1-2): Vertical column pseudo-rows MUST fail notFound while horizontal rows succeed (zero internal field leak).
  for (const [route, shouldHit] of [
    ['/row-listitem', false],
    ['/row-plain', false],
    ['/row-horizontal-listitem', true],
    ['/row-horizontal-plain', true],
  ]) {
    const t = await open(route);
    r2Logs = [];
    const res = await batch(t, [{ action: 'click', arguments: { target: { text: 'Folder', rowText: 'Alice', controlType: 'text', exact: true } } }]);
    await new Promise(resolve => setTimeout(resolve, 100));
    const meta = data(res);
    const serialized = JSON.stringify(meta);
    assert.equal(serialized.includes('implicitRowUpgrade'), false, 'Internal implicitRowUpgrade must not leak');
    assert.equal(serialized.includes('implicitRowContainerId'), false, 'Internal implicitRowContainerId must not leak');
    assert.equal(serialized.includes('rowTextPeerNodeIds'), false, 'Internal rowTextPeerNodeIds must not leak');
    assert.equal(serialized.includes('implicitRowCells'), false, 'Internal implicitRowCells must not leak');
    if (shouldHit) {
      assert.equal(res.isError, undefined, `${route} horizontal row must succeed: ${serialized}`);
      assert.equal(meta.completed, 1);
      assert.deepEqual(r2Logs, ['/r2-log/A2'], `${route} must click /r2-log/A2`);
    } else {
      assert.equal(res.isError, true, `${route} vertical column must NOT upgrade to a fake row`);
      assert.equal(meta.stopReason, 'notFound');
      assert.deepEqual(r2Logs, [], `${route} vertical column must dispatch 0 clicks`);
    }
    await call('close_window', { browserTab: t });
  }
  report.e2e.r2RowHorizontalAlignment = true;

  // E2E-12 (R2 P0-1): Offscreen overlapping dual-layer lists MUST fail closed with
  // BROWSER_LOCATE_PROBE_INCOMPLETE and 0 clicks, while single-layer offscreen lists succeed.
  for (const [route, selector] of [
    ['/offscreen-pair30', { nth: 15 }],
    ['/offscreen-pair30', { nth: 25 }],
    ['/offscreen-pair30', { nth: 31 }],
    ['/offscreen-pair30', { match: 'last' }],
    ['/offscreen-pair15', { match: 'all', max: 20 }],
    ['/offscreen-dup30', { nth: 15 }],
  ]) {
    const out = await runLoggedClick(route, selector);
    assert.equal(out.raw.isError, true, `${route} ${JSON.stringify(selector)} must fail closed`);
    assert.match(JSON.stringify(out.meta), /BROWSER_LOCATE_PROBE_INCOMPLETE/, `${route} ${JSON.stringify(selector)} must report BROWSER_LOCATE_PROBE_INCOMPLETE`);
    assert.deepEqual(out.logs, [], `${route} ${JSON.stringify(selector)} must dispatch 0 clicks`);
  }
  const unique15 = await runLoggedClick('/offscreen-unique30', { nth: 15 });
  assert.equal(unique15.raw.isError, undefined, `Single-layer offscreen /offscreen-unique30 nth:15 must succeed: ${JSON.stringify(unique15.meta)}`);
  assert.equal(unique15.meta.completed, 1);
  assert.deepEqual(unique15.logs, ['/r2-log/top15'], '/offscreen-unique30 nth:15 must click top15');
  const unique31 = await runLoggedClick('/offscreen-unique30', { nth: 31 });
  assert.equal(unique31.raw.isError, true, '/offscreen-unique30 nth:31 must fail out-of-range');
  assert.equal(unique31.meta.stopReason, 'notFound');
  assert.match(JSON.stringify(unique31.meta), /BATCH_TARGET_NOT_FOUND/);
  assert.deepEqual(unique31.logs, [], '/offscreen-unique30 nth:31 must dispatch 0 clicks');
  report.e2e.r2OffscreenOverlapGuard = true;

  // E2E-13 (R2 P0-2): Modal & non-modal overlay on row 3 of 4-row dual-layer list
  // MUST fail closed with 0 clicks (never fall back to raw un-deduplicated matches).
  for (const selector of [
    { nth: 3 },
    { nth: 5 },
    { match: 'all', max: 12 },
  ]) {
    const out = await runLoggedClick('/alert-modal', selector);
    assert.equal(out.raw.isError, true, `/alert-modal ${JSON.stringify(selector)} must reject`);
    assert.match(JSON.stringify(out.meta), /BROWSER_ELEMENT_COVERED/, `/alert-modal ${JSON.stringify(selector)} must report BROWSER_ELEMENT_COVERED`);
    assert.deepEqual(out.logs, [], `/alert-modal ${JSON.stringify(selector)} must dispatch 0 clicks (never misclick top1/top2)`);
  }
  const alertLoad3 = await runLoggedClick('/alert-loading', { nth: 3 });
  assert.equal(alertLoad3.raw.isError, true, '/alert-loading nth:3 must reject');
  assert.match(JSON.stringify(alertLoad3.meta), /BROWSER_ELEMENT_COVERED/);
  assert.deepEqual(alertLoad3.logs, [], '/alert-loading nth:3 must dispatch 0 clicks');
  const alertLoad5 = await runLoggedClick('/alert-loading', { nth: 5 });
  assert.equal(alertLoad5.raw.isError, true, '/alert-loading nth:5 must reject (never misclick top4)');
  assert.deepEqual(alertLoad5.logs, [], '/alert-loading nth:5 must dispatch 0 clicks');
  report.e2e.r2ModalAndLoadingRow3Guard = true;

  // E2E-14 (R3 P0-1): Same-CDP-session cross-frame offscreen duplicates (iframe-over-iframe & iframe-over-parent)
  // MUST fail closed with BROWSER_LOCATE_PROBE_INCOMPLETE and 0 clicks, while onscreen and single-layer controls pass.
  for (const [route, selector] of [
    ['/frame-dual', { nth: 3 }],
    ['/frame-dual', { nth: 7 }],
    ['/frame-mix', { nth: 3 }],
    ['/frame-mix', { nth: 7 }],
  ]) {
    const out = await runLoggedClick(route, selector);
    assert.equal(out.raw.isError, true, `${route} ${JSON.stringify(selector)} must fail closed`);
    assert.match(JSON.stringify(out.meta), /BROWSER_LOCATE_PROBE_INCOMPLETE/, `${route} ${JSON.stringify(selector)} must report BROWSER_LOCATE_PROBE_INCOMPLETE`);
    assert.deepEqual(out.logs, [], `${route} ${JSON.stringify(selector)} must dispatch 0 clicks`);
  }
  for (const route of ['/frame-solo', '/frame-dualin', '/frame-mixin']) {
    const ok3 = await runLoggedClick(route, { nth: 3 });
    assert.equal(ok3.raw.isError, undefined, `${route} nth:3 control must succeed: ${JSON.stringify(ok3.meta)}`);
    assert.equal(ok3.meta.completed, 1);
    assert.deepEqual(ok3.logs, ['/r2-log/top3'], `${route} nth:3 must click top3`);
    const oob7 = await runLoggedClick(route, { nth: 7 });
    assert.equal(oob7.raw.isError, true, `${route} nth:7 control must fail notFound`);
    assert.equal(oob7.meta.stopReason, 'notFound');
    assert.deepEqual(oob7.logs, [], `${route} nth:7 must dispatch 0 clicks`);
  }
  report.e2e.r3CrossFrameOffscreenOverlap = true;
} finally {
  client.child.stdin.end();
  const timer = setTimeout(() => client.child.kill(), 6000);
  if (client.child.exitCode === null) await new Promise(resolve => client.child.once('exit', resolve));
  clearTimeout(timer);
}

// 2B: Direct BrowserLane real headless Chromium tests for match:"last", 1-based nth,
//     >50-item last truncation guard, and ZERO scroll side-effect verification.
const lane = new BrowserLane({
  env: {
    ...process.env,
    NODE_ENV: 'test',
    WCU_BROWSER_HEADLESS: '1',
    LOCALAPPDATA: path.join(root, 'local'),
    WCU_BROWSER_PROFILE: path.join(root, 'agent-lane'),
  },
});
try {
  // Test nth:2, match:"last", nth:3 out-of-range on two "选择文件" buttons inside NAS iframe
  const opened = await lane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/` });
  const tabId = opened.meta.opened.id;

  const nth2Loc = await lane.run('locate', { browserTab: tabId, locator: { text: '选择文件', controlType: 'button', nth: 2 } });
  const nth2Sel = selectLocatedTargets(nth2Loc.meta.matches, { nth: 2, totalCount: nth2Loc.meta.count });
  assert.equal(nth2Sel.ok, true);
  await lane.run('click', { elementId: nth2Sel.selected.id });
  const afterNth2 = await lane.run('find', { browserTab: tabId, query: 'PICK:2', maxResults: 5 });
  assert.equal(afterNth2.meta.count, 1, 'nth:2 must click the second 选择文件 button');

  const nth3Sel = selectLocatedTargets(nth2Loc.meta.matches, { nth: 3, totalCount: nth2Loc.meta.count });
  assert.equal(nth3Sel.ok, false);
  assert.equal(nth3Sel.reason, 'notFound');
  assert.match(nth3Sel.error, /BATCH_TARGET_NOT_FOUND.*nth=3.*2/);

  // match:"last" on 65 buttons (>50 default limit!) must locate #65 AND must NOT scroll during locate!
  const longOpened = await lane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/long-last` });
  const longTabId = longOpened.meta.opened.id;
  const tabObj = await lane.findTab(longTabId);
  const scrollBefore = (await lane.send(tabObj, 'Runtime.evaluate', { expression: 'window.scrollY', returnByValue: true })).result.value;
  assert.equal(scrollBefore, 0);

  const lastLoc = await lane.run('locate', { browserTab: longTabId, locator: { text: '选择文件', controlType: 'button', match: 'last' } });
  const scrollAfterLocate = (await lane.send(tabObj, 'Runtime.evaluate', { expression: 'window.scrollY', returnByValue: true })).result.value;
  assert.equal(scrollAfterLocate, 0, 'Read-only locate hit-test probe MUST produce zero scroll side effects');
  assert.equal(lastLoc.meta.count, 65);
  const lastSel = selectLocatedTargets(lastLoc.meta.matches, { match: 'last', totalCount: lastLoc.meta.count });
  assert.equal(lastSel.ok, true);
  await lane.run('click', { elementId: lastSel.selected.id });
  const afterLongLast = await lane.run('find', { browserTab: longTabId, query: 'LONG:65', maxResults: 5 });
  assert.equal(afterLongLast.meta.count, 1, 'match:"last" on 65 items must click item #65, not #50');

  // Verify nth:60 on 65 items also succeeds without truncation.
  const nth60Loc = await lane.run('locate', { browserTab: longTabId, locator: { text: '选择文件', controlType: 'button', nth: 60 } });
  const nth60Sel = selectLocatedTargets(nth60Loc.meta.matches, { nth: 60, totalCount: nth60Loc.meta.count });
  assert.equal(nth60Sel.ok, true);
  await lane.run('click', { elementId: nth60Sel.selected.id });
  const afterLong60 = await lane.run('find', { browserTab: longTabId, query: 'LONG:60', maxResults: 5 });
  assert.equal(afterLong60.meta.count, 1, 'nth:60 on 65 items must click item #60');

  // Verify reversed z-index dual list (visible top layer earlier in DOM, covered bottom layer later in DOM)
  // picks the topmost last item (REV:TOP2) on match:"last" instead of covered REV:BOT2.
  const revOpened = await lane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/reversed-dual` });
  const revTabId = revOpened.meta.opened.id;
  const revLastLoc = await lane.run('locate', { browserTab: revTabId, locator: { text: '操作', controlType: 'button', match: 'last' } });
  assert.equal(revLastLoc.meta.count, 2, 'Covered bottom mirror layer must be deduplicated even when later in DOM');
  const revSel = selectLocatedTargets(revLastLoc.meta.matches, { match: 'last', totalCount: revLastLoc.meta.count });
  assert.equal(revSel.ok, true);
  await lane.run('click', { elementId: revSel.selected.id });
  const afterRev = await lane.run('find', { browserTab: revTabId, query: 'REV:TOP2', maxResults: 5 });
  assert.equal(afterRev.meta.count, 1, 'Reversed dual list match:"last" must click visible TOP2');

  await lane.run('close_window', { browserTab: tabId });
  await lane.run('close_window', { browserTab: longTabId });
  await lane.run('close_window', { browserTab: revTabId });
  report.e2e.laneLastAndNthAndZeroScroll = true;

  // R2 P0-1 fail-closed negative tests: probe budget & deadline exhaustion MUST throw BROWSER_LOCATE_PROBE_INCOMPLETE.
  const pair30Opened = await lane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/pair30` });
  const pair30TabId = pair30Opened.meta.opened.id;
  await assert.rejects(
    () => lane.run('locate', { browserTab: pair30TabId, locator: { text: 'Choose', controlType: 'button', nth: 15 }, probeBudget: 10 }),
    /BROWSER_LOCATE_PROBE_INCOMPLETE/,
    'nth:15 on pair30 with probeBudget=10 must fail closed with BROWSER_LOCATE_PROBE_INCOMPLETE',
  );
  await assert.rejects(
    () => lane.run('locate', { browserTab: pair30TabId, locator: { text: 'Choose', controlType: 'button', match: 'all', max: 20 }, probeBudget: 10 }),
    /BROWSER_LOCATE_PROBE_INCOMPLETE/,
    'match:all on pair30 with probeBudget=10 must fail closed with BROWSER_LOCATE_PROBE_INCOMPLETE',
  );
  await assert.rejects(
    () => lane.run('locate', { browserTab: pair30TabId, locator: { text: 'Choose', controlType: 'button', nth: 15 }, probeDeadlineMs: 1 }),
    /BROWSER_LOCATE_PROBE_INCOMPLETE/,
    'nth:15 on pair30 with probeDeadlineMs=1 must fail closed with BROWSER_LOCATE_PROBE_INCOMPLETE',
  );
  await lane.run('close_window', { browserTab: pair30TabId });

  const dup26Opened = await lane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/dup26` });
  const dup26TabId = dup26Opened.meta.opened.id;
  await assert.rejects(
    () => lane.run('locate', { browserTab: dup26TabId, locator: { text: 'Choose', controlType: 'button', match: 'first' }, probeBudget: 10 }),
    /BROWSER_LOCATE_PROBE_INCOMPLETE/,
    'first on dup26 with probeBudget=10 must fail closed with BROWSER_LOCATE_PROBE_INCOMPLETE',
  );
  await lane.run('close_window', { browserTab: dup26TabId });
  report.e2e.r2ProbeIncompleteFailClosed = true;

  // R3 P0-2 fail-closed negative test: simulated DOM.getContentQuads failure during filtering
  // MUST fail closed with BROWSER_LOCATE_PROBE_INCOMPLETE instead of keeping unknown entries.
  const pair4Opened = await lane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/pair4` });
  const pair4TabId = pair4Opened.meta.opened.id;
  const origSend = lane.send.bind(lane);
  let quadFailCount = 0;
  lane.send = async (tabObj, method, params, timeoutMs) => {
    if (method === 'DOM.getContentQuads' && ++quadFailCount === 2) {
      throw new Error('simulated DOM.getContentQuads failure');
    }
    return origSend(tabObj, method, params, timeoutMs);
  };
  try {
    quadFailCount = 0;
    await assert.rejects(
      () => lane.run('locate', { browserTab: pair4TabId, locator: { text: 'Choose', controlType: 'button', nth: 3 } }),
      /BROWSER_LOCATE_PROBE_INCOMPLETE/,
      'nth:3 with failed DOM.getContentQuads must fail closed with BROWSER_LOCATE_PROBE_INCOMPLETE',
    );
    quadFailCount = 0;
    await assert.rejects(
      () => lane.run('locate', { browserTab: pair4TabId, locator: { text: 'Choose', controlType: 'button', nth: 5 } }),
      /BROWSER_LOCATE_PROBE_INCOMPLETE/,
      'nth:5 with failed DOM.getContentQuads must fail closed with BROWSER_LOCATE_PROBE_INCOMPLETE',
    );
  } finally {
    lane.send = origSend;
    await lane.run('close_window', { browserTab: pair4TabId });
  }
  report.e2e.r3GeometryUnavailableFailClosed = true;

  // R2 P2-1: Direct BrowserLane.screenshot on a fresh /r2-pwd tab (NO prior snapshot/outline!)
  // MUST return live passwordRects for viewport, clip+zoom=2, and scrolled fullPage (including same-origin iframe).
  const pwdOpened = await lane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/r2-pwd` });
  const pwdTabId = pwdOpened.meta.opened.id;
  const pwdTabObj = await lane.findTab(pwdTabId);
  assert.equal(Boolean(pwdTabObj.last?.controls?.length), false, 'Tab must have NO prior snapshot/outline controls');

  // Plain screenshot without overlay omits passwordRects.
  const plainShot = await lane.run('screenshot', { browserTab: pwdTabId });
  assert.equal(plainShot.screenshot.passwordRects, undefined, 'Non-overlay screenshot should not collect passwordRects');

  // Viewport grid:"coords" returns live passwordRects matching main password input (100,100,240x100) + iframe -webkit-text-security input (410,135,160x36).
  const vpShot = await lane.run('screenshot', { browserTab: pwdTabId, grid: 'coords', gridStep: 50, gridLabels: false });
  assert.ok(Array.isArray(vpShot.screenshot.passwordRects) && vpShot.screenshot.passwordRects.length >= 2, `Expected >=2 viewport passwordRects, got ${JSON.stringify(vpShot.screenshot.passwordRects)}`);
  const mainPwdRect = vpShot.screenshot.passwordRects.find(r => Math.abs(r.x - 100) <= 1 && Math.abs(r.y - 100) <= 1 && Math.abs(r.width - 240) <= 1 && Math.abs(r.height - 100) <= 1);
  assert.ok(mainPwdRect, `Main password rect missing from viewport passwordRects: ${JSON.stringify(vpShot.screenshot.passwordRects)}`);
  const iframePwdRect = vpShot.screenshot.passwordRects.find(r => Math.abs(r.x - 410) <= 2 && Math.abs(r.y - 135) <= 2 && Math.abs(r.width - 160) <= 2 && Math.abs(r.height - 36) <= 2);
  assert.ok(iframePwdRect, `Same-origin iframe -webkit-text-security rect missing: ${JSON.stringify(vpShot.screenshot.passwordRects)}`);

  // clip + zoom=2 returns viewport CSS passwordRects aligned with origin=clip and cssScale=2, protecting interior pixels when annotated.
  const clipShot = await lane.run('screenshot', { browserTab: pwdTabId, clip: { x: 75, y: 75, width: 300, height: 150 }, zoom: 2, grid: 'coords', gridStep: 50, gridLabels: false });
  assert.equal(clipShot.screenshot.cssScale, 2);
  assert.ok(Array.isArray(clipShot.screenshot.passwordRects) && clipShot.screenshot.passwordRects.length >= 1);
  const clipMainPwd = clipShot.screenshot.passwordRects.find(r => Math.abs(r.x - 100) <= 1 && Math.abs(r.y - 100) <= 1 && Math.abs(r.width - 240) <= 1 && Math.abs(r.height - 100) <= 1);
  assert.ok(clipMainPwd, `clip+zoom passwordRect missing: ${JSON.stringify(clipShot.screenshot.passwordRects)}`);
  const rawClipPng = Buffer.from(clipShot.screenshot.base64, 'base64');
  const annClipPng = annotatePngBuffer(rawClipPng, {
    grid: 'coords',
    gridStep: 50,
    gridLabels: false,
    origin: clipShot.screenshot.clip,
    scaleX: clipShot.screenshot.cssScale,
    scaleY: clipShot.screenshot.cssScale,
    passwordRects: clipShot.screenshot.passwordRects,
  });
  assert.ok(Buffer.isBuffer(annClipPng) && !annClipPng.equals(rawClipPng), 'Annotated clip PNG should draw grid outside password box');

  // fullPage:true after scrolling down 300px returns absolute document CSS coordinates for ALL password/OTP fields (top=100 and top=900).
  await lane.send(pwdTabObj, 'Runtime.evaluate', { expression: 'window.scrollTo(0, 300)', returnByValue: true });
  const fullShot = await lane.run('screenshot', { browserTab: pwdTabId, fullPage: true, grid: 'coords', gridStep: 50, gridLabels: false });
  assert.ok(Array.isArray(fullShot.screenshot.passwordRects) && fullShot.screenshot.passwordRects.length >= 3, `Expected >=3 fullPage passwordRects, got ${JSON.stringify(fullShot.screenshot.passwordRects)}`);
  assert.ok(fullShot.screenshot.passwordRects.some(r => Math.abs(r.x - 100) <= 1 && Math.abs(r.y - 100) <= 1 && Math.abs(r.width - 240) <= 1 && Math.abs(r.height - 100) <= 1), 'fullPage must preserve absolute doc y=100 after scrolling');
  assert.ok(fullShot.screenshot.passwordRects.some(r => Math.abs(r.x - 100) <= 1 && Math.abs(r.y - 900) <= 1 && Math.abs(r.width - 200) <= 1 && Math.abs(r.height - 40) <= 1), 'fullPage must include autocomplete=one-time-code input at absolute doc y=900');

  await lane.run('close_window', { browserTab: pwdTabId });

  // R2 P2 (#165 Chrome CDP): Transform-aware iframe password rect mapping (scale(2) exact + rotate(15deg) conservative AABB).
  const tfOpened = await lane.run('set_value', { elementId: 'new-tab', value: `${baseUrl}/r2-pwd-transform` });
  const tfTabId = tfOpened.meta.opened.id;
  const tfShot = await lane.run('screenshot', { browserTab: tfTabId, grid: 'coords', gridStep: 50, gridLabels: false });
  assert.ok(Array.isArray(tfShot.screenshot.passwordRects) && tfShot.screenshot.passwordRects.length >= 2, `Expected >=2 transform iframe passwordRects, got ${JSON.stringify(tfShot.screenshot.passwordRects)}`);
  const scaledPwdRect = tfShot.screenshot.passwordRects.find(r => Math.abs(r.x - 140) <= 2 && Math.abs(r.y - 140) <= 2 && Math.abs(r.width - 480) <= 2 && Math.abs(r.height - 200) <= 2);
  assert.ok(scaledPwdRect, `Scaled iframe password rect (140,140,480x200) missing: ${JSON.stringify(tfShot.screenshot.passwordRects)}`);
  const rotatedIframeRect = tfShot.screenshot.passwordRects.find(r => r.x >= 615 && r.x <= 635 && r.y >= 415 && r.y <= 425 && r.width >= 120 && r.height >= 80);
  assert.ok(rotatedIframeRect, `Rotated iframe conservative password rect missing: ${JSON.stringify(tfShot.screenshot.passwordRects)}`);
  const rawTfPng = Buffer.from(tfShot.screenshot.base64, 'base64');
  const annTfPng = annotatePngBuffer(rawTfPng, {
    grid: 'coords',
    gridStep: 50,
    gridLabels: false,
    scaleX: tfShot.screenshot.cssScale,
    scaleY: tfShot.screenshot.cssScale,
    passwordRects: tfShot.screenshot.passwordRects,
  });
  assert.ok(Buffer.isBuffer(annTfPng) && !annTfPng.equals(rawTfPng), 'Annotated transform PNG must draw grid outside password boxes');
  const scaledInteriorDiff = compareActionRoiBuffers(rawTfPng, annTfPng, {
    x: 400,
    y: 210,
    width: 180,
    height: 110,
    radius: 4,
    diffThreshold: 1,
    scaleX: tfShot.screenshot.cssScale,
    scaleY: tfShot.screenshot.cssScale,
  });
  assert.equal(scaledInteriorDiff.ok, true, `ROI compare failed: ${JSON.stringify(scaledInteriorDiff)}`);
  assert.equal(scaledInteriorDiff.roiDiffRatio, 0, `Coord grid leaked pixels inside scaled iframe password box: ${JSON.stringify(scaledInteriorDiff)}`);
  await lane.run('close_window', { browserTab: tfTabId });
  report.e2e.r2DirectScreenshotPasswordRects = true;
} finally {
  await lane.shutdown?.(3000).catch(() => {});
  await new Promise(resolve => site.close(resolve));
  await rm(root, { recursive: true, force: true }).catch(() => {});
}

console.log(JSON.stringify({ passed: true, report }));
