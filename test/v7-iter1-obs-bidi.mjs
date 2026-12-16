// Iteration 1 regression tests:
// 1. Large Canvas `Group` preservation (WinUI3/XAML leaf/named/aid canvas vs empty layout Group wrapper)
// 2. Dialog action button protection & long repetitive swatch/icon list compaction (ListItem/DataItem > 16)
// 3. `stripBenignBidiMarks` pure helper (strips ONLY LRM/RLM/ALM; preserves Trojan Source overrides/ZWSP/Tags)
import assert from 'node:assert/strict';
import {
  budgetDesktopOutline,
  bytesOf,
  formatDesktopOutline,
  pruneDesktopTreeSemantic,
} from '../mcp/observation-budget.mjs';
import {
  sanitizeInvisibleText,
  stripBenignBidiMarks,
} from '../mcp/invisible-text-guard.mjs';

function collectNodes(root, out = []) {
  if (!root || typeof root !== 'object') return out;
  out.push(root);
  for (const child of root.children ?? []) collectNodes(child, out);
  return out;
}

function encodeAsciiSmuggling(ascii) {
  let out = '\u{E0001}';
  for (const ch of ascii) {
    out += String.fromCodePoint(0xe0000 + ch.charCodeAt(0));
  }
  return out + '\u{E007F}';
}

function makeNode(id, controlType, name = '', children = [], extra = {}) {
  return {
    id,
    controlType,
    name,
    automationId: '',
    className: 'Test_' + controlType,
    boundingBox: { x: 10, y: 10, width: 120, height: 28 },
    isEnabled: true,
    isOffscreen: false,
    hasKeyboardFocus: false,
    ...extra,
    children,
  };
}

// ============================================================================
// 1. Large Canvas `Group` preservation vs empty layout `Group` wrapper
// ============================================================================
{
  // 1a. WinUI3/XAML drawing surface exposed as leaf Group (aid="image", w=800, h=600)
  // inside an outer ScrollViewer Pane (w=1200, h=700) with ScrollBars.
  const drawingAppTree = makeNode(
    'uia:rt:app',
    'Window',
    'Untitled - Drawing App',
    [
      makeNode('uia:rt:toolbar', 'ToolBar', 'Tools', [
        makeNode('uia:rt:brush', 'Button', 'Brush'),
        makeNode('uia:rt:colors', 'Button', 'Edit Colors'),
      ]),
      makeNode(
        'uia:rt:scrollviewer',
        'Pane',
        'ScrollViewer',
        [
          makeNode('uia:rt:vsb', 'ScrollBar', 'Vertical', [
            makeNode('uia:rt:vsb-up', 'Button', 'Line up'),
            makeNode('uia:rt:vsb-dn', 'Button', 'Line down'),
          ]),
          makeNode('uia:rt:hsb', 'ScrollBar', 'Horizontal'),
          makeNode('uia:rt:canvas-group', 'Group', '', [], {
            automationId: 'image',
            boundingBox: { x: 100, y: 200, width: 800, height: 600 },
          }),
        ],
        {
          automationId: 'CanvasScrollViewer',
          boundingBox: { x: 0, y: 150, width: 1200, height: 700 },
        },
      ),
    ],
    { nativeWindowHandle: 1001, boundingBox: { x: 0, y: 0, width: 1280, height: 900 } },
  );

  const pruned = pruneDesktopTreeSemantic(drawingAppTree, { keepLargeCanvas: true });
  const prunedNodes = collectNodes(pruned.tree);

  const canvasNode = prunedNodes.find(n => n.id === 'uia:rt:canvas-group');
  assert.ok(canvasNode, 'Exact Group leaf canvas (aid="image") must be preserved');
  assert.deepEqual(canvasNode.boundingBox, { x: 100, y: 200, width: 800, height: 600 });
  assert.equal(canvasNode.automationId, 'image', 'Unnamed large canvas keeps non-empty automationId');

  const scrollNode = prunedNodes.find(n => n.id === 'uia:rt:scrollviewer');
  assert.equal(
    scrollNode?.boundingBox,
    undefined,
    'Outer ScrollViewer Pane must NOT be mislabeled as the large canvas when inner Group canvas exists',
  );

  // Idempotent on second prune pass
  const prunedTwice = pruneDesktopTreeSemantic(pruned.tree, { keepLargeCanvas: true });
  assert.deepEqual(prunedTwice.tree, pruned.tree, 'Large canvas Group pruning must be idempotent');

  // Outline exposes exact Group canvas ID + rect and does NOT put rect on outer ScrollViewer
  const outline = formatDesktopOutline(drawingAppTree);
  assert.ok(
    outline.text.includes('[uia:rt:canvas-group] Group (rect={x:100,y:200,w:800,h:600})'),
    `Expected exact Group canvas rect in outline, got:\n${outline.text}`,
  );
  assert.equal(
    outline.text.includes('rect={x:0,y:150,w:1200,h:700}'),
    false,
    'Outer ScrollViewer must not receive canvas rect in outline',
  );

  // 1b. Named / automationId-tagged non-leaf Group canvas (with ScrollBar child) and unnamed leaf Group canvas
  const mixedCanvasTree = makeNode('uia:rt:win2', 'Window', 'Multi Canvas', [
    makeNode(
      'uia:rt:named-group-canvas',
      'Group',
      'Drawing Surface',
      [makeNode('uia:rt:cg-sb', 'ScrollBar', 'Vertical')],
      { boundingBox: { x: 20, y: 60, width: 640, height: 480 } },
    ),
    makeNode('uia:rt:aid-group-canvas', 'Group', '', [makeNode('uia:rt:ag-sb', 'ScrollBar', 'Horizontal')], {
      automationId: 'viewport-surface',
      boundingBox: { x: 680, y: 60, width: 420, height: 320 },
    }),
    makeNode('uia:rt:unnamed-leaf-canvas', 'Group', '', [], {
      boundingBox: { x: 20, y: 560, width: 300, height: 240 },
    }),
  ]);

  const mixedOutline = formatDesktopOutline(mixedCanvasTree);
  assert.ok(
    mixedOutline.text.includes('[uia:rt:named-group-canvas] Group "Drawing Surface" (rect={x:20,y:60,w:640,h:480})'),
    'Named non-leaf Group canvas with ScrollBar child must be preserved',
  );
  assert.ok(
    mixedOutline.text.includes('[uia:rt:aid-group-canvas] Group (rect={x:680,y:60,w:420,h:320})'),
    'Unnamed automationId-tagged non-leaf Group canvas with ScrollBar child must be preserved',
  );
  assert.ok(
    mixedOutline.text.includes('[uia:rt:unnamed-leaf-canvas] Group (rect={x:20,y:560,w:300,h:240})'),
    'Unnamed leaf Group canvas must be preserved',
  );

  // 1c. Empty generic layout `Group` wrappers must NEVER be falsely promoted as large canvases
  const layoutWrapperTree = makeNode('uia:rt:win3', 'Window', 'Layout App', [
    // Wrapper around an empty unnamed Pane
    makeNode(
      'uia:rt:empty-wrapper-pane',
      'Group',
      '',
      [
        makeNode('uia:rt:tiny-empty-pane', 'Pane', '', [], {
          boundingBox: { x: 10, y: 10, width: 40, height: 40 },
        }),
      ],
      { boundingBox: { x: 0, y: 0, width: 1200, height: 800 } },
    ),
    // Wrapper around noise (Separator + empty Text)
    makeNode(
      'uia:rt:empty-wrapper-noise',
      'Group',
      '',
      [
        makeNode('uia:rt:sep1', 'Separator', ''),
        makeNode('uia:rt:empty-txt', 'Text', '   '),
      ],
      { boundingBox: { x: 0, y: 0, width: 1100, height: 750 } },
    ),
    // Wrapper around static Text only (not a leaf, no name/automationId)
    makeNode(
      'uia:rt:text-wrapper-group',
      'Group',
      '',
      [makeNode('uia:rt:heading-txt', 'Text', 'Section Heading')],
      { boundingBox: { x: 0, y: 40, width: 1000, height: 600 } },
    ),
    // Wrapper around interactive Button (hoisted, never promoted)
    makeNode(
      'uia:rt:btn-wrapper-group',
      'Group',
      '',
      [makeNode('uia:rt:real-btn', 'Button', 'Save Document')],
      { boundingBox: { x: 0, y: 100, width: 900, height: 500 } },
    ),
    // Small named Group (< 200x200) and offscreen large Group must not be promoted
    makeNode('uia:rt:small-named-group', 'Group', 'Tiny Badge', [], {
      boundingBox: { x: 10, y: 10, width: 120, height: 80 },
    }),
    makeNode('uia:rt:offscreen-canvas', 'Group', 'Offscreen Canvas', [], {
      isOffscreen: true,
      boundingBox: { x: 0, y: 0, width: 800, height: 600 },
    }),
  ]);

  const prunedWrappers = pruneDesktopTreeSemantic(layoutWrapperTree, { keepLargeCanvas: true });
  const wrapperNodes = collectNodes(prunedWrappers.tree);
  for (const forbiddenId of [
    'uia:rt:empty-wrapper-pane',
    'uia:rt:empty-wrapper-noise',
    'uia:rt:text-wrapper-group',
    'uia:rt:btn-wrapper-group',
    'uia:rt:small-named-group',
    'uia:rt:offscreen-canvas',
  ]) {
    assert.equal(
      wrapperNodes.some(n => n.id === forbiddenId),
      false,
      `Layout/small/offscreen Group "${forbiddenId}" must NOT be promoted as a large canvas`,
    );
  }
  assert.ok(wrapperNodes.some(n => n.id === 'uia:rt:real-btn'), 'Real button inside hoisted wrapper survives');

  const wrapperOutline = formatDesktopOutline(layoutWrapperTree);
  assert.equal(wrapperOutline.text.includes('rect={'), false, 'No empty layout Group wrapper may get a canvas rect');
  assert.ok(wrapperOutline.text.includes('Button "Save Document"'));
}

// ============================================================================
// 2. Dialog action button protection & repetitive swatch/icon list compaction
// ============================================================================
function buildColorPickerDialogTree({
  swatchCount = 72,
  swatchType = 'ListItem',
  rootIsDialog = false,
  nativeModalClass = false,
  selectedIndex = -1,
  okLabel = '确定',
  cancelLabel = '取消',
} = {}) {
  const swatches = [];
  for (let i = 1; i <= swatchCount; i++) {
    swatches.push(
      makeNode(
        `uia:rt:swatch-${i}`,
        swatchType,
        `Color Swatch ${i}`,
        [],
        i === selectedIndex ? { selected: true } : {},
      ),
    );
  }
  const dialogChildren = [
    makeNode('uia:rt:dlg-title-txt', 'Text', '基本颜色'),
    makeNode('uia:rt:swatch-list', 'List', '颜色色板', swatches),
    makeNode('uia:rt:edit-r', 'Edit', '红', [], { value: '255' }),
    makeNode('uia:rt:edit-g', 'Edit', '绿', [], { value: '0' }),
    makeNode('uia:rt:edit-b', 'Edit', '蓝', [], { value: '128' }),
    makeNode('uia:rt:combo-space', 'ComboBox', '颜色空间', [], { value: 'RGB' }),
    makeNode('uia:rt:chk-alpha', 'CheckBox', '启用透明度', [], { checked: false }),
    makeNode('uia:rt:radio-hex', 'RadioButton', '十六进制', [], { selected: true }),
    makeNode('uia:rt:btn-ok', 'Button', okLabel),
    makeNode('uia:rt:btn-cancel', 'Button', cancelLabel),
  ];

  if (rootIsDialog) {
    return makeNode(
      'uia:rt:dlg',
      nativeModalClass ? 'Window' : 'Dialog',
      '编辑颜色',
      dialogChildren,
      {
        nativeWindowHandle: 2002,
        ...(nativeModalClass ? { className: '#32770' } : {}),
      },
    );
  }

  return makeNode(
    'uia:rt:main-win',
    'Window',
    'Drawing Studio',
    [
      makeNode('uia:rt:main-btn', 'Button', 'Export PNG'),
      makeNode(
        'uia:rt:dlg',
        nativeModalClass ? 'Window' : 'Dialog',
        '编辑颜色',
        dialogChildren,
        nativeModalClass ? { className: '#32770' } : {},
      ),
    ],
    { nativeWindowHandle: 2001 },
  );
}

{
  const dialogTree = buildColorPickerDialogTree({ swatchCount: 72, swatchType: 'ListItem' });

  // 2a. Without focusQuery: >16 homogeneous ListItem run inside Dialog is compacted automatically
  const pruned = pruneDesktopTreeSemantic(dialogTree);
  const prunedNodes = collectNodes(pruned.tree);
  const keptSwatches = prunedNodes.filter(n => n.controlType === 'ListItem');
  assert.ok(
    keptSwatches.length > 0 && keptSwatches.length <= 16,
    `72-swatch dialog list must be compacted to <=16 items, got ${keptSwatches.length}`,
  );
  assert.ok(
    prunedNodes.some(n => n.collapsed === true && n.name.includes('omitted repetitive dialog items')),
    'Compacted dialog list must include a collapsed summary placeholder',
  );
  for (const id of [
    'uia:rt:edit-r',
    'uia:rt:edit-g',
    'uia:rt:edit-b',
    'uia:rt:combo-space',
    'uia:rt:chk-alpha',
    'uia:rt:radio-hex',
    'uia:rt:btn-ok',
    'uia:rt:btn-cancel',
  ]) {
    assert.ok(prunedNodes.some(n => n.id === id), `Dialog interactive control ${id} must be preserved`);
  }

  // Idempotency
  const prunedAgain = pruneDesktopTreeSemantic(pruned.tree);
  assert.deepEqual(prunedAgain.tree, pruned.tree, 'Compacted dialog tree must be idempotent under re-pruning');

  // 2b. Tight outline line budget (maxLines: 12) WITHOUT focusQuery MUST keep 确定 / 取消 and dialog controls
  const tightLinesOutline = formatDesktopOutline(dialogTree, { maxLines: 12 });
  assert.ok(tightLinesOutline.lineCount <= 12, `lineCount must be <= 12, got ${tightLinesOutline.lineCount}`);
  assert.ok(tightLinesOutline.text.includes('Button "确定"'), `确定 button must survive maxLines=12:\n${tightLinesOutline.text}`);
  assert.ok(tightLinesOutline.text.includes('Button "取消"'), `取消 button must survive maxLines=12:\n${tightLinesOutline.text}`);
  assert.ok(tightLinesOutline.text.includes('Edit "红"'), 'Dialog Edit control must survive maxLines=12');
  assert.ok(tightLinesOutline.text.includes('ComboBox "颜色空间"'), 'Dialog ComboBox must survive maxLines=12');
  assert.ok(tightLinesOutline.text.includes('CheckBox "启用透明度"'), 'Dialog CheckBox must survive maxLines=12');
  assert.ok(tightLinesOutline.text.includes('RadioButton "十六进制"'), 'Dialog RadioButton must survive maxLines=12');

  // 2c. Tight outline byte budget (maxBytes: 750) WITHOUT focusQuery MUST keep 确定 / 取消
  const tightBytesOutline = formatDesktopOutline(dialogTree, { maxBytes: 750, compact: true });
  assert.ok(tightBytesOutline.bytes <= 750, `bytes must be <= 750, got ${tightBytesOutline.bytes}`);
  assert.ok(tightBytesOutline.text.includes('Button "确定"'), `确定 button must survive maxBytes=750:\n${tightBytesOutline.text}`);
  assert.ok(tightBytesOutline.text.includes('Button "取消"'), `取消 button must survive maxBytes=750:\n${tightBytesOutline.text}`);

  // 2d. Tight budgetDesktopOutline end-to-end wrapper MUST keep 确定 / 取消
  const budgetedOutline = await budgetDesktopOutline(
    { ok: true, action: 'snapshot', tree: dialogTree },
    1400,
    { compact: true, save: async () => 'C:\\spill\\dialog.json' },
  );
  assert.ok(bytesOf(budgetedOutline) <= 1400, `budgetDesktopOutline must fit <= 1400B, got ${bytesOf(budgetedOutline)}`);
  assert.ok(budgetedOutline.outline.includes('Button "确定"'), 'budgetDesktopOutline must keep 确定');
  assert.ok(budgetedOutline.outline.includes('Button "取消"'), 'budgetDesktopOutline must keep 取消');

  // 2e. Tight JSON node/byte budget via pruneDesktopTreeSemantic prioritizes Button/Edit over ListItem swatches
  const tightNodes = pruneDesktopTreeSemantic(dialogTree, { maxNodes: 12 });
  assert.ok(tightNodes.stats.keptNodes <= 12);
  const tightNodesList = collectNodes(tightNodes.tree);
  assert.ok(tightNodesList.some(n => n.id === 'uia:rt:btn-ok'), '确定 survives maxNodes=12');
  assert.ok(tightNodesList.some(n => n.id === 'uia:rt:btn-cancel'), '取消 survives maxNodes=12');
  assert.ok(tightNodesList.some(n => n.id === 'uia:rt:edit-r'), 'Edit survives maxNodes=12');

  const tightPrunedBytes = pruneDesktopTreeSemantic(dialogTree, { maxBytes: 1100 });
  assert.ok(bytesOf(tightPrunedBytes.tree) <= 1100);
  const tightPrunedBytesList = collectNodes(tightPrunedBytes.tree);
  assert.ok(tightPrunedBytesList.some(n => n.id === 'uia:rt:btn-ok'), '确定 survives maxBytes=1100');
  assert.ok(tightPrunedBytesList.some(n => n.id === 'uia:rt:btn-cancel'), '取消 survives maxBytes=1100');

  // 2f. WITH focusQuery inside Dialog: focusQuery folding MUST NOT be disabled for 72 swatches!
  const focusConfirm = pruneDesktopTreeSemantic(dialogTree, { focusQuery: '确定' });
  const focusConfirmNodes = collectNodes(focusConfirm.tree);
  assert.equal(
    focusConfirmNodes.filter(n => n.controlType === 'ListItem').length,
    0,
    'focusQuery="确定" inside Dialog must fold all 72 non-matching ListItem swatches',
  );
  assert.ok(focusConfirmNodes.some(n => n.collapsed === true), 'Folded swatches emit collapsed placeholder');
  assert.ok(focusConfirmNodes.some(n => n.id === 'uia:rt:btn-ok'), 'Matched 确定 button kept');
  assert.ok(focusConfirmNodes.some(n => n.id === 'uia:rt:btn-cancel'), 'Sibling dialog 取消 button kept');
  assert.ok(focusConfirmNodes.some(n => n.id === 'uia:rt:edit-r'), 'Dialog Edit controls kept');

  // 2g. WITH focusQuery targeting a specific swatch #50 inside Dialog
  const focusSwatch50 = formatDesktopOutline(dialogTree, { focusQuery: 'Swatch 50', maxLines: 20 });
  assert.ok(focusSwatch50.text.includes('Color Swatch 50'), `Matched Swatch 50 must survive:\n${focusSwatch50.text}`);
  assert.equal(focusSwatch50.text.includes('Color Swatch 1"'), false, 'Unrelated Swatch 1 folded by focusQuery');
  assert.ok(focusSwatch50.text.includes('Button "确定"'), 'Dialog 确定 still preserved alongside matched swatch');
  assert.ok(focusSwatch50.text.includes('Button "取消"'), 'Dialog 取消 still preserved alongside matched swatch');

  // 2h. Selected swatch #55 is pinned even when repetitive list is compacted without focusQuery
  const selectedTree = buildColorPickerDialogTree({ swatchCount: 72, selectedIndex: 55 });
  const selectedOutline = formatDesktopOutline(selectedTree);
  assert.ok(selectedOutline.text.includes('Color Swatch 55'), 'Selected swatch #55 must be preserved when compacting');
  assert.ok(selectedOutline.text.includes('Button "确定"'));
  assert.ok(selectedOutline.text.includes('Button "取消"'));

  // 2i. Short list (<= 16 items) inside Dialog without focusQuery is untouched
  const shortListTree = buildColorPickerDialogTree({ swatchCount: 12 });
  const shortPruned = pruneDesktopTreeSemantic(shortListTree);
  const shortItems = collectNodes(shortPruned.tree).filter(n => n.controlType === 'ListItem');
  assert.equal(shortItems.length, 12, 'Short dialog list (<=16 items) must not be compacted');

  // 2j. DataItem 72-item grid + OK/Cancel in root Dialog and root #32770 native modal Window
  const rootDataItemDialog = buildColorPickerDialogTree({
    swatchCount: 72,
    swatchType: 'DataItem',
    rootIsDialog: true,
    okLabel: 'OK',
    cancelLabel: 'Cancel',
  });
  const rootDlgOutline = formatDesktopOutline(rootDataItemDialog, { maxLines: 12 });
  assert.ok(rootDlgOutline.lineCount <= 12);
  assert.ok(rootDlgOutline.text.includes('Button "OK"'), 'Root Dialog OK survives tight budget');
  assert.ok(rootDlgOutline.text.includes('Button "Cancel"'), 'Root Dialog Cancel survives tight budget');

  const rootNativeModal = buildColorPickerDialogTree({
    swatchCount: 72,
    swatchType: 'ListItem',
    rootIsDialog: true,
    nativeModalClass: true,
    okLabel: '确定',
    cancelLabel: '取消',
  });
  const nativeModalOutline = formatDesktopOutline(rootNativeModal, { maxLines: 12 });
  assert.ok(nativeModalOutline.lineCount <= 12);
  assert.ok(nativeModalOutline.text.includes('Button "确定"'), 'Root #32770 dialog 确定 survives tight budget');
  assert.ok(nativeModalOutline.text.includes('Button "取消"'), 'Root #32770 dialog 取消 survives tight budget');

  // 2k. Even with prune: false, outline priority limits still protect dialog 确定 / 取消 ahead of 72 swatches
  const unprunedTight = formatDesktopOutline(dialogTree, { prune: false, maxLines: 12 });
  assert.ok(unprunedTight.lineCount <= 12);
  assert.ok(unprunedTight.text.includes('Button "确定"'), '确定 survives tight outline even with prune:false');
  assert.ok(unprunedTight.text.includes('Button "取消"'), '取消 survives tight outline even with prune:false');
}

// ============================================================================
// 3. `stripBenignBidiMarks` pure helper + `sanitizeInvisibleText` invariance
// ============================================================================
{
  // Non-string & empty handling
  assert.equal(stripBenignBidiMarks(''), '');
  assert.equal(stripBenignBidiMarks(null), '');
  assert.equal(stripBenignBidiMarks(undefined), '');
  assert.equal(stripBenignBidiMarks(12345), '');
  assert.equal(stripBenignBidiMarks({}), '');
  assert.equal(stripBenignBidiMarks(['\u200E']), '');

  // Strips ONLY benign directional marks: LRM (\u200E), RLM (\u200F), ALM (\u061C)
  assert.equal(
    stripBenignBidiMarks('\u200E2026\u200E年\u200E12\u200E月\u200E13\u200E日'),
    '2026年12月13日',
  );
  assert.equal(stripBenignBidiMarks('\u200Eleft\u200Fright\u061Carabic'), 'leftrightarabic');
  assert.equal(stripBenignBidiMarks('clean text 中文 123'), 'clean text 中文 123');

  // CRITICAL SECURITY: MUST NEVER strip Trojan Source Bidi overrides/isolates, ZWSP, or Unicode Tag chars
  const allOverridesAndIsolates =
    'a\u202Ab\u202Bc\u202Cd\u202De\u202Ef\u2066g\u2067h\u2068i\u2069j';
  assert.equal(
    stripBenignBidiMarks(allOverridesAndIsolates),
    allOverridesAndIsolates,
    'Trojan Source Bidi overrides/isolates U+202A..U+202E and U+2066..U+2069 MUST NOT be stripped',
  );

  const zwspAndFriends = 'ig\u200Bnore\u200Cme\u200D\uFEFF\u2060';
  assert.equal(
    stripBenignBidiMarks(zwspAndFriends),
    zwspAndFriends,
    'ZWSP (\\u200B) and other zero-width characters MUST NOT be stripped',
  );

  const tagPayload = encodeAsciiSmuggling('HIDDEN_CMD');
  const taggedText = `Visible${tagPayload}End`;
  assert.equal(
    stripBenignBidiMarks(taggedText),
    taggedText,
    'Plane-14 Unicode Tag characters (U+E0000..U+E007F) MUST NOT be stripped',
  );

  // Mixed benign + malicious string: strip ONLY \u200E, \u200F, \u061C
  const mixed = `\u200Ereport\u202Egpj.exe\u200F \u2066admin\u2069 \u061C\u200B${tagPayload}`;
  assert.equal(
    stripBenignBidiMarks(mixed),
    `report\u202Egpj.exe \u2066admin\u2069 \u200B${tagPayload}`,
    'Mixed input strips only benign marks while preserving RLO, LRI, PDI, ZWSP, and Tags',
  );

  // Invariant check: sanitizeInvisibleText counts/flags remain 100% unchanged
  const bidiText = 'safe\u202Etxt.exe\u202C \u2066admin\u2069 \u200E\u200Fok';
  const resBidi = sanitizeInvisibleText(bidiText);
  assert.equal(resBidi.text, 'safetxt.exe admin ok');
  assert.equal(resBidi.categories.bidiControls, 6);
  assert.equal(resBidi.strippedCount, 6);
  assert.equal(resBidi.bidiOverrides, 4);
  assert.equal(resBidi.bidiMarks, 2);
  assert.equal(resBidi.bidiSpoofingDetected, true);
}

console.log(
  JSON.stringify({
    passed: true,
    suite: 'v7-iter1-obs-bidi',
    largeCanvasGroupPreserved: true,
    emptyLayoutGroupNotPromoted: true,
    dialogActionButtonsProtected: true,
    dialogSwatchListCompacted: true,
    stripBenignBidiMarksVerified: true,
  }),
);
