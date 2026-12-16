// Iteration 4 W07 regression suite:
//   - I4-R4 #1: TreeDeltas 0.55 ratio tuning + modal/focusQuery/HWND/truncation fallbacks,
//     foldUnchangedDesktopChrome static-chrome folding & safety guards,
//     collapseRepeatedDesktopFilterButtons boilerplate deduplication,
//     and opt-in integration on formatDesktopOutline / budgetDesktopOutline.
//   - I4-R6 M3: Deterministic 1-line formatCausalBehaviorLine (<=140 chars) &
//     Working Anchor ledger helpers (updateWorkingAnchor, formatWorkingAnchorNote).
// Strictly headless; zero host GUI windows.
import assert from 'node:assert/strict';
import {
  CAUSAL_BEHAVIOR_MAX_CHARS,
  TREE_DELTA_MAX_CHANGE_RATIO,
  TreeDeltas,
  WORKING_ANCHOR_MAX_CHARS,
  budgetDesktopOutline,
  bytesOf,
  collapseRepeatedDesktopFilterButtons,
  foldUnchangedDesktopChrome,
  formatCausalBehaviorLine,
  formatDesktopOutline,
  formatWorkingAnchorNote,
  updateWorkingAnchor,
} from '../mcp/observation-budget.mjs';

let passed = 0;
async function runTest(name, fn) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

function makeButtonTree(count, { hwnd = 5001, mutateCount = 0, extraChildren = [], rootExtra = {} } = {}) {
  const children = [];
  for (let i = 0; i < count; i++) {
    children.push({
      id: `uia:rt:${hwnd}:btn-${i}`,
      controlType: 'Button',
      name: i < mutateCount ? `Updated ${i}` : `Item ${i}`,
      isEnabled: true,
    });
  }
  for (const extra of extraChildren) children.push(extra);
  return {
    id: `uia:rt:${hwnd}:root`,
    controlType: 'Window',
    name: `Mock Window ${hwnd}`,
    nativeWindowHandle: hwnd,
    ...rootExtra,
    children,
  };
}

function buildRealisticExplorerTree({
  hwnd = 7001,
  title = 'Documents - File Explorer',
  files = [],
  statusText = '8 items',
  filterButtonCount = 24,
  addressValue = 'C:\\Users\\Admin\\Documents',
  focusId = '',
  pasteDisabled = true,
  extraModal = null,
  extraMenu = null,
} = {}) {
  const mkId = suffix => `uia:rt:${hwnd}:${suffix}`;
  const isFoc = id => (focusId && id === focusId ? { hasKeyboardFocus: true } : {});
  const filterButtons = Array.from({ length: filterButtonCount }, (_, i) => ({
    id: mkId(`flt-${i}`),
    controlType: 'Button',
    name: '筛选器下拉列表',
  }));
  const listItems = files.map((f, i) => ({
    id: mkId(`file-${f.id ?? i}`),
    controlType: 'ListItem',
    name: f.name,
    ...(f.selected ? { selected: true } : {}),
    ...(f.focused ? { hasKeyboardFocus: true } : {}),
    children: [
      { id: mkId(`file-${f.id ?? i}-type`), controlType: 'Edit', name: '类型', value: f.type ?? '文本文档', isReadOnly: true },
      { id: mkId(`file-${f.id ?? i}-size`), controlType: 'Edit', name: '大小', value: f.size ?? '12 KB', isReadOnly: true },
    ],
  }));

  const navItems = [
    '桌面', '下载', '文档', '图片', '音乐', '视频', 'OneDrive - Personal',
    '此电脑', '本地磁盘 (C:)', '数据盘 (D:)', '工作区 (E:)', '网络',
    'Linux', '回收站', '快速访问 - 项目A', '快速访问 - 项目B',
    '快速访问 - 财务报表', '快速访问 - 会议纪要', '快速访问 - 归档2026', '快速访问 - 临时草稿',
  ].map((name, i) => ({
    id: mkId(`nav-${i}`),
    controlType: 'TreeItem',
    name,
    ...isFoc(mkId(`nav-${i}`)),
  }));

  const children = [
    {
      id: mkId('titlebar'),
      controlType: 'TitleBar',
      name: title,
      children: [
        { id: mkId('tb-min'), controlType: 'Button', name: '最小化' },
        { id: mkId('tb-max'), controlType: 'Button', name: '最大化' },
        { id: mkId('tb-close'), controlType: 'Button', name: '关闭' },
      ],
    },
    {
      id: mkId('menubar'),
      controlType: 'MenuBar',
      name: '应用程序',
      children: [
        { id: mkId('m-file'), controlType: 'MenuItem', name: '文件' },
        { id: mkId('m-home'), controlType: 'MenuItem', name: '主页' },
        { id: mkId('m-share'), controlType: 'MenuItem', name: '共享' },
        { id: mkId('m-view'), controlType: 'MenuItem', name: '查看' },
        { id: mkId('m-help'), controlType: 'MenuItem', name: '帮助' },
      ],
    },
    {
      id: mkId('cmdbar'),
      controlType: 'ToolBar',
      name: '命令栏',
      children: [
        { id: mkId('c-new'), controlType: 'Button', name: '新建', ...isFoc(mkId('c-new')) },
        { id: mkId('c-cut'), controlType: 'Button', name: '剪切' },
        { id: mkId('c-copy'), controlType: 'Button', name: '复制' },
        { id: mkId('c-paste'), controlType: 'Button', name: '粘贴', isEnabled: !pasteDisabled },
        { id: mkId('c-rename'), controlType: 'Button', name: '重命名' },
        { id: mkId('c-share'), controlType: 'Button', name: '共享' },
        { id: mkId('c-delete'), controlType: 'Button', name: '删除' },
        { id: mkId('c-sort'), controlType: 'Button', name: '排序' },
        { id: mkId('c-view'), controlType: 'Button', name: '查看' },
        { id: mkId('c-more'), controlType: 'Button', name: '查看更多' },
      ],
    },
    {
      id: mkId('addrbar'),
      controlType: 'ToolBar',
      name: '地址栏',
      children: [
        { id: mkId('a-back'), controlType: 'Button', name: '后退' },
        { id: mkId('a-fwd'), controlType: 'Button', name: '前进' },
        { id: mkId('a-up'), controlType: 'Button', name: '上移到' },
        { id: mkId('a-edit'), controlType: 'Edit', name: '地址', value: addressValue },
      ],
    },
    {
      id: mkId('navtree'),
      controlType: 'Tree',
      name: 'Navigation Pane',
      children: navItems,
    },
    {
      id: mkId('list'),
      controlType: 'List',
      name: '项目视图',
      children: [
        {
          id: mkId('hdr'),
          controlType: 'Header',
          name: '标头控制项',
          children: [
            { id: mkId('h-name'), controlType: 'HeaderItem', name: '名称' },
            { id: mkId('h-date'), controlType: 'HeaderItem', name: '修改日期' },
            { id: mkId('h-type'), controlType: 'HeaderItem', name: '类型' },
            { id: mkId('h-size'), controlType: 'HeaderItem', name: '大小' },
            ...filterButtons,
          ],
        },
        ...listItems,
      ],
    },
    {
      id: mkId('status'),
      controlType: 'StatusBar',
      name: '状态栏',
      children: [
        { id: mkId('st-count'), controlType: 'Text', name: statusText },
        { id: mkId('st-details'), controlType: 'Button', name: '详细信息视图' },
        { id: mkId('st-thumbs'), controlType: 'Button', name: '大缩略图' },
      ],
    },
  ];
  if (extraModal) children.push(extraModal);
  if (extraMenu) children.push(extraMenu);

  return {
    id: mkId('win'),
    controlType: 'Window',
    name: title,
    nativeWindowHandle: hwnd,
    children,
  };
}

function buildRealisticNotepadTree({
  hwnd = 8001,
  title = 'notes.txt - Notepad',
  docText = 'Quarterly summary line 1',
  cursorText = 'Ln 1, Col 24',
  docFocused = true,
  extraModal = null,
} = {}) {
  const mkId = suffix => `uia:rt:${hwnd}:${suffix}`;
  const children = [
    {
      id: mkId('titlebar'),
      controlType: 'TitleBar',
      name: title,
      children: [
        { id: mkId('tb-min'), controlType: 'Button', name: 'Minimize' },
        { id: mkId('tb-max'), controlType: 'Button', name: 'Maximize' },
        { id: mkId('tb-close'), controlType: 'Button', name: 'Close' },
      ],
    },
    {
      id: mkId('menubar'),
      controlType: 'MenuBar',
      name: 'Application',
      children: [
        { id: mkId('m-file'), controlType: 'MenuItem', name: 'File' },
        { id: mkId('m-edit'), controlType: 'MenuItem', name: 'Edit' },
        { id: mkId('m-view'), controlType: 'MenuItem', name: 'View' },
        { id: mkId('m-format'), controlType: 'MenuItem', name: 'Format' },
        { id: mkId('m-help'), controlType: 'MenuItem', name: 'Help' },
      ],
    },
    {
      id: mkId('toolbar'),
      controlType: 'ToolBar',
      name: 'Formatting',
      children: [
        { id: mkId('t-new'), controlType: 'Button', name: 'New tab' },
        { id: mkId('t-open'), controlType: 'Button', name: 'Open' },
        { id: mkId('t-save'), controlType: 'Button', name: 'Save' },
        { id: mkId('t-undo'), controlType: 'Button', name: 'Undo' },
        { id: mkId('t-redo'), controlType: 'Button', name: 'Redo' },
        { id: mkId('t-bold'), controlType: 'Button', name: 'Bold' },
        { id: mkId('t-italic'), controlType: 'Button', name: 'Italic' },
        { id: mkId('t-link'), controlType: 'Button', name: 'Link' },
        { id: mkId('t-bullets'), controlType: 'Button', name: 'Bulleted list' },
        { id: mkId('t-find'), controlType: 'Button', name: 'Find' },
        { id: mkId('t-replace'), controlType: 'Button', name: 'Replace' },
        { id: mkId('t-zoom-in'), controlType: 'Button', name: 'Zoom in' },
        { id: mkId('t-zoom-out'), controlType: 'Button', name: 'Zoom out' },
        { id: mkId('t-wrap'), controlType: 'Button', name: 'Word wrap' },
        { id: mkId('t-settings'), controlType: 'Button', name: 'Settings' },
      ],
    },
    {
      id: mkId('doc'),
      controlType: 'Document',
      name: 'Text Editor',
      value: docText,
      hasKeyboardFocus: docFocused,
    },
    {
      id: mkId('status'),
      controlType: 'StatusBar',
      name: 'Status Bar',
      children: [
        { id: mkId('st-pos'), controlType: 'Text', name: cursorText },
        { id: mkId('st-zoom'), controlType: 'Text', name: '100%' },
        { id: mkId('st-eol'), controlType: 'Text', name: 'Windows (CRLF)' },
        { id: mkId('st-enc'), controlType: 'Text', name: 'UTF-8' },
      ],
    },
  ];
  if (extraModal) children.push(extraModal);
  return {
    id: mkId('win'),
    controlType: 'Window',
    name: title,
    nativeWindowHandle: hwnd,
    children,
  };
}

let explorerReductionPct = 0;
let notepadReductionPct = 0;

// ============================================================================
// 1. TreeDeltas 0.55 ratio tuning & strict fallback guards
// ============================================================================
await runTest('TreeDeltas accepts deltas up to 0.55 change ratio and falls back cleanly on >0.55', () => {
  assert.equal(TREE_DELTA_MAX_CHANGE_RATIO, 0.55);
  const deltas = new TreeDeltas(10);
  const key = 'win-5001';
  // Total flattened nodes = 1 root + 99 buttons = 100 nodes exact.
  const baseTree = makeButtonTree(99, { hwnd: 5001, mutateCount: 0 });
  const r0 = deltas.apply('start', key, { ok: true, tree: baseTree, truncated: false });
  assert.match(r0.treeId, /^t[0-9a-f]{12}$/);

  // 45/100 = 0.45 (previously failed at 0.40, MUST emit delta at 0.55!)
  const r45 = deltas.apply(r0.treeId, key, { ok: true, tree: makeButtonTree(99, { hwnd: 5001, mutateCount: 45 }), truncated: false });
  assert.equal(r45.delta.fallback, undefined, '0.45 ratio must emit delta under 0.55 threshold');
  assert.equal(r45.delta.changed.length, 45);
  assert.equal(r45.tree, undefined);

  // Exact boundary 55/100 = 0.55 MUST emit delta
  const r55 = deltas.apply(r0.treeId, key, { ok: true, tree: makeButtonTree(99, { hwnd: 5001, mutateCount: 55 }), truncated: false });
  assert.equal(r55.delta.fallback, undefined, 'Exact 0.55 boundary must emit delta');
  assert.equal(r55.delta.changed.length, 55);
  assert.equal(r55.delta.unchanged, 45);

  // Just above boundary 56/100 = 0.56 MUST fall back to full outline/tree
  const r56 = deltas.apply(r0.treeId, key, { ok: true, tree: makeButtonTree(99, { hwnd: 5001, mutateCount: 56 }), truncated: false });
  assert.equal(r56.delta.fallback, 'mostlyChanged', '0.56 ratio must fall back to full tree');
  assert.ok(r56.tree, 'Fallback must include full tree');
});

await runTest('TreeDeltas falls back on HWND/window change, focusQuery change, modal appearance, and truncation', () => {
  const deltas = new TreeDeltas(12);
  const key = 'shared-key';
  const baseTree = makeButtonTree(20, { hwnd: 6001 });
  const start = deltas.apply('start', key, { ok: true, tree: baseTree, truncated: false }, { focusQuery: '' });

  // 1. Key change -> targetChanged
  const keyChanged = deltas.apply(start.treeId, 'other-key', { ok: true, tree: baseTree, truncated: false });
  assert.equal(keyChanged.delta.fallback, 'targetChanged');

  // 2. HWND change even with identical key -> targetChanged
  const hwndChanged = deltas.apply(start.treeId, key, { ok: true, tree: makeButtonTree(20, { hwnd: 6002 }), truncated: false });
  assert.equal(hwndChanged.delta.fallback, 'targetChanged');

  // 3. focusQuery change even with identical key -> focusQueryChanged
  const focusChanged = deltas.apply(start.treeId, key, { ok: true, tree: baseTree, truncated: false }, { focusQuery: 'Save' });
  assert.equal(focusChanged.delta.fallback, 'focusQueryChanged');

  // 4. Dialog/modal appears (Dialog, Alert, #32770) -> modalAppeared
  const withDialog = makeButtonTree(20, {
    hwnd: 6001,
    extraChildren: [{ id: 'uia:rt:6001:dlg', controlType: 'Dialog', name: 'Save As', children: [{ id: 'uia:rt:6001:dlg-ok', controlType: 'Button', name: 'Save' }] }],
  });
  const dialogAppeared = deltas.apply(start.treeId, key, { ok: true, tree: withDialog, truncated: false });
  assert.equal(dialogAppeared.delta.fallback, 'modalAppeared');
  assert.ok(dialogAppeared.tree);

  // Native #32770 modal appearing through formatDesktopOutline (even though semantic pruning drops className)
  const outStart = formatDesktopOutline(baseTree, { treeDeltas: deltas, deltaBase: 'start', deltaKey: 'outline-6001' });
  const withNativeModal = makeButtonTree(20, {
    hwnd: 6001,
    extraChildren: [{ id: 'uia:rt:6001:m32770', controlType: 'Window', className: '#32770', name: 'Confirm Replace', children: [{ id: 'uia:rt:6001:yes', controlType: 'Button', name: 'Yes' }] }],
  });
  const outModal = formatDesktopOutline(withNativeModal, { treeDeltas: deltas, deltaBase: outStart.treeId, deltaKey: 'outline-6001' });
  assert.equal(outModal.isDelta, undefined, 'Appearing #32770 modal must disable outline delta');
  assert.equal(outModal.delta?.fallback, 'modalAppeared');
  assert.ok(outModal.text.includes('Confirm Replace'));

  // Existing unchanged Dialog still allows delta when non-modal item changes
  const withDialog2 = makeButtonTree(20, {
    hwnd: 6001,
    mutateCount: 2,
    extraChildren: [{ id: 'uia:rt:6001:dlg', controlType: 'Dialog', name: 'Save As', children: [{ id: 'uia:rt:6001:dlg-ok', controlType: 'Button', name: 'Save' }] }],
  });
  const existingDialogDelta = deltas.apply(dialogAppeared.treeId, key, { ok: true, tree: withDialog2, truncated: false });
  assert.equal(existingDialogDelta.delta.fallback, undefined, 'Already-open unchanged dialog must still allow delta');
  assert.equal(existingDialogDelta.delta.changed.length, 2);

  // 5. Truncation (current OR previous) -> truncated
  const truncNow = deltas.apply(start.treeId, key, { ok: true, tree: baseTree, truncated: true });
  assert.equal(truncNow.delta.fallback, 'truncated');
  const truncPrev = deltas.apply(truncNow.treeId, key, { ok: true, tree: baseTree, truncated: false });
  assert.equal(truncPrev.delta.fallback, 'truncated');
});

// ============================================================================
// 2. foldUnchangedDesktopChrome: byte reduction & CRITICAL SAFETY GUARDS
// ============================================================================
await runTest('foldUnchangedDesktopChrome slashes realistic Windows Explorer outline by >=45% while preserving changed files', () => {
  const pass1Files = [
    { id: 1, name: 'Q3_report.docx', type: 'Microsoft Word 文档', size: '48 KB' },
    { id: 2, name: 'budget_2026.xlsx', type: 'Microsoft Excel 工作表', size: '24 KB' },
    { id: 3, name: 'meeting_notes.txt', type: '文本文档', size: '4 KB' },
    { id: 4, name: 'roadmap.pdf', type: 'PDF 文档', size: '310 KB' },
  ];
  const pass2Files = [
    { id: 1, name: 'Q3_report_FINAL.docx', type: 'Microsoft Word 文档', size: '52 KB', selected: true },
    { id: 2, name: 'budget_2026.xlsx', type: 'Microsoft Excel 工作表', size: '24 KB' },
    { id: 3, name: 'meeting_notes.txt', type: '文本文档', size: '4 KB' },
    { id: 4, name: 'roadmap.pdf', type: 'PDF 文档', size: '310 KB' },
    { id: 5, name: 'new_deliverable.zip', type: '压缩文件夹', size: '1.2 MB' },
  ];

  const exp1 = formatDesktopOutline(buildRealisticExplorerTree({ files: pass1Files, statusText: '4 items' }), { maxLines: 400, maxChars: 40000 });
  const exp2 = formatDesktopOutline(buildRealisticExplorerTree({ files: pass2Files, statusText: '5 items' }), { maxLines: 400, maxChars: 40000 });

  const folded = foldUnchangedDesktopChrome(exp2.text, exp1.text);
  assert.equal(folded.folded, true);
  explorerReductionPct = Number((folded.reductionRatio * 100).toFixed(1));
  assert.ok(
    folded.reductionRatio >= 0.45,
    `Expected Explorer outline byte reduction >=45%, got ${explorerReductionPct}% (${folded.originalBytes}B -> ${folded.bytes}B)`,
  );

  // Static chrome blocks folded into [unchanged chrome: <sectionName> (<N> items)]
  assert.match(folded.text, /\[unchanged chrome: TitleBar "Documents - File Explorer" \(\d+ items\)\]/);
  assert.match(folded.text, /\[unchanged chrome: MenuBar "应用程序" \(\d+ items\)\]/);
  assert.match(folded.text, /\[unchanged chrome: ToolBar "命令栏" \(\d+ items\)\]/);
  assert.match(folded.text, /\[unchanged chrome: Tree "Navigation Pane" \(\d+ items\)\]/);
  assert.match(folded.text, /\[unchanged chrome: Header "标头控制项" \(\d+ items\)\]/);

  // CRITICAL SAFETY: ToolBar "地址栏" contains Edit "地址" -> MUST NOT be folded!
  assert.ok(folded.text.includes('Edit "地址"'), 'ToolBar containing Edit "地址" must NEVER be folded');
  assert.ok(!folded.text.includes('[unchanged chrome: ToolBar "地址栏"'), 'ToolBar with Edit child must not fold');

  // CRITICAL SAFETY: Active content List & ALL file items (both changed AND unchanged) preserved 100%!
  assert.ok(folded.text.includes('List "项目视图"'));
  assert.ok(folded.text.includes('ListItem "Q3_report_FINAL.docx"'));
  assert.ok(folded.text.includes('ListItem "new_deliverable.zip"'));
  assert.ok(folded.text.includes('ListItem "budget_2026.xlsx"'));
  assert.ok(folded.text.includes('ListItem "roadmap.pdf"'));

  // Changed StatusBar ("4 items" -> "5 items") MUST NOT be folded!
  assert.ok(folded.text.includes('5 items'), 'Changed StatusBar must not be folded');
  assert.ok(!folded.text.includes('[unchanged chrome: StatusBar'), 'Changed StatusBar must not fold');
});

await runTest('foldUnchangedDesktopChrome slashes realistic Notepad outline by >=45% while preserving Document text', () => {
  const np1 = formatDesktopOutline(buildRealisticNotepadTree({ docText: 'Draft v1', cursorText: 'Ln 1, Col 8' }), { maxLines: 200 });
  const np2 = formatDesktopOutline(buildRealisticNotepadTree({ docText: 'Draft v2 updated text', cursorText: 'Ln 1, Col 21' }), { maxLines: 200 });
  const folded = foldUnchangedDesktopChrome(np2.text, np1.text);
  assert.equal(folded.folded, true);
  notepadReductionPct = Number((folded.reductionRatio * 100).toFixed(1));
  assert.ok(
    folded.reductionRatio >= 0.45,
    `Expected Notepad outline byte reduction >=45%, got ${notepadReductionPct}% (${folded.originalBytes}B -> ${folded.bytes}B)`,
  );
  assert.match(folded.text, /\[unchanged chrome: MenuBar "Application" \(\d+ items\)\]/);
  assert.match(folded.text, /\[unchanged chrome: ToolBar "Formatting" \(\d+ items\)\]/);
  assert.ok(folded.text.includes('Document "Text Editor"'), 'Document must NEVER be folded');
  assert.ok(folded.text.includes('Draft v2 updated text'), 'Document text must be 100% preserved');
  assert.ok(folded.text.includes('Ln 1, Col 21'), 'Changed StatusBar cursor line must be preserved');

  // Even when Document is 100% UNCHANGED and UNFOCUSED, Document MUST NEVER be folded!
  const npUnfocused1 = formatDesktopOutline(buildRealisticNotepadTree({ docText: 'Immutable content', docFocused: false }), { maxLines: 200 });
  const npUnfocused2 = formatDesktopOutline(buildRealisticNotepadTree({ docText: 'Immutable content', docFocused: false }), { maxLines: 200 });
  const foldedUnchanged = foldUnchangedDesktopChrome(npUnfocused2.text, npUnfocused1.text);
  assert.ok(foldedUnchanged.text.includes('Document "Text Editor" value="Immutable content"'), 'Unchanged unfocused Document must still NEVER be folded');
});

await runTest('foldUnchangedDesktopChrome enforces ALL safety guards (Dialog/#32770, Menu, focus, state diff, truncation, HWND, focusQuery)', () => {
  const baseFiles = [{ id: 1, name: 'alpha.txt' }];
  const exp1 = formatDesktopOutline(buildRealisticExplorerTree({ hwnd: 7001, files: baseFiles }), { maxLines: 400, maxChars: 40000 });

  // Guard 1: Appearing Dialog -> skip folding entirely & preserve all Dialog controls
  const withDialog = formatDesktopOutline(buildRealisticExplorerTree({
    hwnd: 7001,
    files: baseFiles,
    extraModal: {
      id: 'uia:rt:7001:dlg',
      controlType: 'Dialog',
      name: 'Save As',
      children: [
        { id: 'uia:rt:7001:dlg-name', controlType: 'Edit', name: 'File name', value: 'alpha.txt' },
        { id: 'uia:rt:7001:dlg-save', controlType: 'Button', name: 'Save' },
      ],
    },
  }), { maxLines: 400, maxChars: 40000 });
  const resDialog = foldUnchangedDesktopChrome(withDialog.text, exp1.text);
  assert.equal(resDialog.folded, false);
  assert.equal(resDialog.skippedReason, 'modal_appeared');
  assert.equal(resDialog.text, withDialog.text);
  assert.ok(resDialog.text.includes('Dialog "Save As"') && resDialog.text.includes('Button "Save"'));

  // Guard 2: Native #32770 modal marker -> skip folding entirely
  const syntheticNativeModal = `${exp1.text}\n  [uia:rt:7001:m] Window "Confirm" (#32770)\n    [uia:rt:7001:y] Button "Yes"`;
  const resNative = foldUnchangedDesktopChrome(syntheticNativeModal, exp1.text);
  assert.equal(resNative.folded, false);
  assert.equal(resNative.skippedReason, 'modal_appeared');

  // Guard 3: Menu popup is NEVER folded even when identical in baseline and current
  const menuPopup = {
    id: 'uia:rt:7001:popup',
    controlType: 'Menu',
    name: 'Context Menu',
    children: [
      { id: 'uia:rt:7001:p-open', controlType: 'MenuItem', name: 'Open' },
      { id: 'uia:rt:7001:p-del', controlType: 'MenuItem', name: 'Delete' },
    ],
  };
  const expMenu1 = formatDesktopOutline(buildRealisticExplorerTree({ hwnd: 7001, files: baseFiles, extraMenu: menuPopup }), { maxLines: 400, maxChars: 40000 });
  const expMenu2 = formatDesktopOutline(buildRealisticExplorerTree({ hwnd: 7001, files: baseFiles, extraMenu: menuPopup }), { maxLines: 400, maxChars: 40000 });
  const resMenu = foldUnchangedDesktopChrome(expMenu2.text, expMenu1.text);
  assert.ok(resMenu.text.includes('Menu "Context Menu"'), 'Menu popup must NEVER be folded');
  assert.ok(resMenu.text.includes('MenuItem "Open"') && resMenu.text.includes('MenuItem "Delete"'));

  // Guard 4: Focused control inside ToolBar -> that ToolBar must NEVER be folded (even if focused in both passes!)
  const expFocusedTool = formatDesktopOutline(buildRealisticExplorerTree({ hwnd: 7001, files: baseFiles, focusId: 'uia:rt:7001:c-new' }), { maxLines: 400, maxChars: 40000 });
  const resFocusSame = foldUnchangedDesktopChrome(expFocusedTool.text, expFocusedTool.text);
  assert.ok(resFocusSame.text.includes('Button "新建" (focused)'), 'Chrome section with focused control must NEVER fold');
  assert.ok(!resFocusSame.text.includes('[unchanged chrome: ToolBar "命令栏"'));

  // Guard 5: State change inside ToolBar (Paste enabled) -> that ToolBar must NOT be folded
  const expPasteEnabled = formatDesktopOutline(buildRealisticExplorerTree({ hwnd: 7001, files: baseFiles, pasteDisabled: false }), { maxLines: 400, maxChars: 40000 });
  const resStateChanged = foldUnchangedDesktopChrome(expPasteEnabled.text, exp1.text);
  assert.ok(resStateChanged.text.includes('Button "粘贴"'), 'ToolBar with changed button state must not fold');
  assert.ok(!resStateChanged.text.includes('[unchanged chrome: ToolBar "命令栏"'));
  assert.match(resStateChanged.text, /\[unchanged chrome: MenuBar "应用程序"/, 'Other unchanged chrome sections still fold');

  // Guard 6: Truncated baseline -> NEVER fold
  const truncatedBaseline = `${exp1.text}\n... (14 lines omitted)`;
  const resTrunc = foldUnchangedDesktopChrome(exp1.text, truncatedBaseline);
  assert.equal(resTrunc.folded, false);
  assert.equal(resTrunc.skippedReason, 'baseline_truncated');
  const resTruncOpt = foldUnchangedDesktopChrome(exp1.text, exp1.text, { baselineTruncated: true });
  assert.equal(resTruncOpt.folded, false);
  assert.equal(resTruncOpt.skippedReason, 'baseline_truncated');

  // Guard 7: HWND change -> NEVER fold
  const expOtherHwnd = formatDesktopOutline(buildRealisticExplorerTree({ hwnd: 7002, files: baseFiles }), { maxLines: 400, maxChars: 40000 });
  const resHwnd = foldUnchangedDesktopChrome(expOtherHwnd.text, exp1.text);
  assert.equal(resHwnd.folded, false);
  assert.equal(resHwnd.skippedReason, 'hwnd_changed');

  // Guard 8: focusQuery change -> NEVER fold
  const resFocusQ = foldUnchangedDesktopChrome(exp1.text, exp1.text, { focusQuery: '新建', baselineFocusQuery: '' });
  assert.equal(resFocusQ.folded, false);
  assert.equal(resFocusQ.skippedReason, 'focus_query_changed');
});

await runTest('formatDesktopOutline & budgetDesktopOutline integrate opt-in chrome folding with TreeDeltas without changing defaults', async () => {
  const deltas = new TreeDeltas(6);
  const filesA = Array.from({ length: 45 }, (_, i) => ({ id: `a-${i}`, name: `folderA_doc_${i}.txt` }));
  const filesB = Array.from({ length: 45 }, (_, i) => ({ id: `b-${i}`, name: `folderB_spec_${i}.txt` }));
  const treeA = buildRealisticExplorerTree({ hwnd: 7050, files: filesA, statusText: '45 items' });
  const treeB = buildRealisticExplorerTree({ hwnd: 7050, files: filesB, statusText: '45 items' });

  // Default behavior (no foldStaticChrome): chromeFold is absent
  const defaultOut = await budgetDesktopOutline({ ok: true, action: 'accessibility_tree', tree: treeA }, 0, {
    maxLines: 400,
    maxChars: 60000,
  });
  assert.equal(defaultOut.chromeFold, undefined);
  assert.ok(defaultOut.outline.includes('MenuBar "应用程序"'));

  // Opt-in foldStaticChrome + TreeDeltas:
  // Pass 1 remembers untruncated baseline outline; Pass 2 swaps >55% files -> mostlyChanged fallback -> auto-folds unchanged chrome!
  const p1 = await budgetDesktopOutline({ ok: true, action: 'accessibility_tree', tree: treeA }, 0, {
    maxLines: 400,
    maxChars: 60000,
    treeDeltas: deltas,
    deltaBase: 'start',
    deltaKey: 'exp-7050',
    foldStaticChrome: true,
  });
  assert.match(p1.treeId, /^t[0-9a-f]{12}$/);
  assert.equal(p1.chromeFold, undefined);

  const p2 = await budgetDesktopOutline({ ok: true, action: 'accessibility_tree', tree: treeB }, 0, {
    maxLines: 400,
    maxChars: 60000,
    treeDeltas: deltas,
    deltaBase: p1.treeId,
    deltaKey: 'exp-7050',
    foldStaticChrome: true,
  });
  assert.equal(p2.delta?.fallback, 'mostlyChanged', 'Swapping all 45 file items triggers mostlyChanged fallback');
  assert.ok(p2.chromeFold, 'Opt-in foldStaticChrome must fold unchanged chrome on mostlyChanged fallback');
  assert.ok(p2.chromeFold.savedBytes > 0);
  assert.match(p2.outline, /\[unchanged chrome: ToolBar "命令栏"/);
  assert.ok(p2.outline.includes('ListItem "folderB_spec_0.txt"'), 'New folder items preserved 100%');
  assert.ok(p2.outline.includes('Edit "地址"'), 'Address Edit preserved 100%');
});

// ============================================================================
// 3. collapseRepeatedDesktopFilterButtons
// ============================================================================
await runTest('collapseRepeatedDesktopFilterButtons collapses 20x/112x filter buttons while keeping first actionable ID', () => {
  const twentyLines = [
    '[uia:rt:1] Window "Explorer" (hwnd=9001)',
    '  [uia:rt:2] Header "标头控制项"',
    ...Array.from({ length: 20 }, (_, i) => `    [uia:rt:flt-${i}] Button "筛选器下拉列表" (#${i + 1}) @${120 + i * 40},180`),
    '  [uia:rt:3] ListItem "report.docx"',
  ];
  const collapsed = collapseRepeatedDesktopFilterButtons(twentyLines);
  assert.equal(collapsed.length, 5, `Expected 5 lines (Window, Header, first button, summary, ListItem), got ${collapsed.length}`);
  assert.equal(collapsed[2], '    [uia:rt:flt-0] Button "筛选器下拉列表" (#1) @120,180', 'First actionable instance with ID must be preserved verbatim');
  assert.equal(collapsed[3], '    [... +19 identical Button "筛选器下拉列表" omitted (20 total)]');
  assert.equal(collapsed[4], '  [uia:rt:3] ListItem "report.docx"');

  // Realistic 112x Explorer filter buttons + English "Filter drop-down" + nameless Control boilerplate
  const heavyLines = [
    ...Array.from({ length: 112 }, (_, i) => `    [uia:rt:zh-${i}] Button "筛选器下拉列表"`),
    ...Array.from({ length: 5 }, (_, i) => `    [uia:rt:en-${i}] Button "Filter drop-down"`),
    ...Array.from({ length: 6 }, (_, i) => `    [uia:rt:nc-${i}] Control`),
  ];
  const heavyCollapsed = collapseRepeatedDesktopFilterButtons(heavyLines);
  assert.equal(heavyCollapsed.length, 6);
  assert.ok(heavyCollapsed[0].includes('[uia:rt:zh-0]'));
  assert.equal(heavyCollapsed[1], '    [... +111 identical Button "筛选器下拉列表" omitted (112 total)]');
  assert.ok(heavyCollapsed[2].includes('[uia:rt:en-0]'));
  assert.equal(heavyCollapsed[3], '    [... +4 identical Button "Filter drop-down" omitted (5 total)]');
  assert.ok(heavyCollapsed[4].includes('[uia:rt:nc-0] Control'));
  assert.equal(heavyCollapsed[5], '    [... +5 identical nameless Control omitted (6 total)]');

  // Safety checks:
  // - < 3 consecutive items NOT collapsed
  // - Focused filter button NOT collapsed (splits run)
  // - Meaningful named buttons ("Delete") NOT collapsed
  // - Nameless Edit NOT collapsed
  // - Container Control with children NOT collapsed
  const safetyLines = [
    '    [uia:rt:a0] Button "筛选器下拉列表"',
    '    [uia:rt:a1] Button "筛选器下拉列表"',
    '    [uia:rt:f0] Button "筛选器下拉列表" (focused)',
    '    [uia:rt:d0] Button "Delete"',
    '    [uia:rt:d1] Button "Delete"',
    '    [uia:rt:d2] Button "Delete"',
    '    [uia:rt:d3] Button "Delete"',
    '    [uia:rt:e0] Edit',
    '    [uia:rt:e1] Edit',
    '    [uia:rt:e2] Edit',
    '    [uia:rt:p0] Control',
    '      [uia:rt:p0-child] Button "Keep Me"',
    '    [uia:rt:p1] Control',
    '    [uia:rt:p2] Control',
  ];
  assert.deepEqual(collapseRepeatedDesktopFilterButtons(safetyLines), safetyLines);

  // Opt-in formatDesktopOutline({ collapseFilterButtons: true })
  const expTree = buildRealisticExplorerTree({ hwnd: 7099, files: [{ id: 1, name: 'doc.txt' }], filterButtonCount: 20 });
  const outWithCollapse = formatDesktopOutline(expTree, { maxLines: 400, maxChars: 40000, collapseFilterButtons: true });
  assert.ok(outWithCollapse.text.includes('[uia:rt:7099:flt-0] Button "筛选器下拉列表"'));
  assert.ok(outWithCollapse.text.includes('[... +19 identical Button "筛选器下拉列表" omitted (20 total)]'));
});

// ============================================================================
// 4. formatCausalBehaviorLine (zero-LLM, deterministic, <= 140 chars)
// ============================================================================
await runTest('formatCausalBehaviorLine produces deterministic bounded <=140-char causal summaries', () => {
  assert.equal(CAUSAL_BEHAVIOR_MAX_CHARS, 140);

  const line1 = formatCausalBehaviorLine({
    action: 'click',
    target: 'Apply',
    url: '/saved',
    toast: 'Saved',
  });
  assert.equal(line1, 'click "Apply" -> url=/saved, toast="Saved"');
  assert.equal(formatCausalBehaviorLine({ action: 'click', target: 'Apply', url: '/saved', toast: 'Saved' }), line1);

  const line2 = formatCausalBehaviorLine({
    action: 'keypress',
    target: 'Ctrl+S',
    dialog: 'Save As',
  });
  assert.equal(line2, 'keypress Ctrl+S -> dialog="Save As"');

  // Tool prefix normalization + array key chord + error + file basename
  const lineKeyArr = formatCausalBehaviorLine({
    tool: 'mcp__wincu__windows_computer_use_keypress',
    keys: ['Ctrl', 'Shift', 'S'],
    osDialog: { title: 'Save As' },
  });
  assert.equal(lineKeyArr, 'keypress Ctrl+Shift+S -> dialog="Save As"');

  const lineErr = formatCausalBehaviorLine({
    tool: 'windows_computer_use_click',
    args: { name: 'Submit Order' },
    ok: false,
    errorCode: 'ELEMENT_STALE',
  });
  assert.equal(lineErr, 'click "Submit Order" -> error=ELEMENT_STALE');

  const lineFile = formatCausalBehaviorLine({
    action: 'click',
    target: 'Save',
    savedFile: 'C:\\Users\\Admin\\Documents\\Q4_Report.pdf',
    dialogClosed: true,
  });
  assert.ok(lineFile.includes('dialog=closed'));
  assert.ok(lineFile.includes('file="Q4_Report.pdf"'));

  // Password redaction
  const linePwd = formatCausalBehaviorLine({
    action: 'type_text',
    text: 'SuperSecretPass!99',
    confirmedValue: 'SuperSecretPass!99',
    isPassword: true,
  });
  assert.equal(linePwd.includes('SuperSecretPass'), false, 'Must NEVER leak password text');
  assert.ok(linePwd.includes('[redacted]'));

  // Extreme adversarial length & embedded newlines -> guaranteed single-line & <= 140 chars
  const hugeLine = formatCausalBehaviorLine({
    action: 'click',
    target: 'Very\nLong\tButton Name '.repeat(25),
    url: 'https://enterprise.example.com/very/deep/path/segment/'.repeat(6),
    toast: 'Operation completed successfully with extended audit details '.repeat(8),
    windowTitle: 'Dashboard Window Title '.repeat(10),
  });
  assert.ok(hugeLine.length <= 140, `Expected <= 140 chars, got ${hugeLine.length}: ${hugeLine}`);
  assert.equal(/[\r\n]/.test(hugeLine), false, 'Causal line must be strictly single-line');
  assert.ok(hugeLine.includes(' -> '), 'Causal arrow must survive truncation');

  // Null / empty safety
  assert.equal(formatCausalBehaviorLine(null), 'step -> ok');
  assert.equal(formatCausalBehaviorLine({}), 'step -> ok');
});

// ============================================================================
// 5. updateWorkingAnchor & formatWorkingAnchorNote
// ============================================================================
await runTest('updateWorkingAnchor & formatWorkingAnchorNote track confirmedSlots, settle unsettledRisk, and enforce bounds', () => {
  assert.equal(WORKING_ANCHOR_MAX_CHARS, 360);
  assert.equal(formatWorkingAnchorNote(null), '');
  assert.equal(formatWorkingAnchorNote(updateWorkingAnchor(null, null)), '');

  // Step 1: Confirmed form value
  const a1 = updateWorkingAnchor(null, {
    action: 'set_value',
    target: 'Email',
    value: 'alice@example.com',
    confirmed: true,
  });
  assert.equal(a1.stepCount, 1);
  assert.equal(a1.confirmedSlots.length, 1);
  assert.equal(a1.confirmedSlots[0].kind, 'form_value');
  assert.equal(a1.confirmedSlots[0].value, 'alice@example.com');
  assert.equal(a1.unsettledRisk.length, 0);

  // Immutability check: updating a1 MUST NOT mutate a1
  const a1Snapshot = JSON.stringify(a1);

  // Step 2: Unconfirmed write (dirty document)
  const a2 = updateWorkingAnchor(a1, {
    action: 'type_text',
    target: 'notes.txt',
    text: 'Quarterly update',
    confirmed: false,
    dirty: true,
  });
  assert.equal(JSON.stringify(a1), a1Snapshot, 'updateWorkingAnchor must not mutate previous anchor');
  assert.equal(a2.unsettledRisk.length, 1);
  assert.equal(a2.unsettledRisk[0].kind, 'unconfirmed_write');
  assert.equal(a2.unsettledRisk[0].label, 'notes.txt');

  // Step 3: Ctrl+S opens Save As modal -> pending_save_as added
  const a3 = updateWorkingAnchor(a2, {
    action: 'keypress',
    keys: 'Ctrl+S',
    dialog: 'Save As',
  });
  assert.equal(a3.unsettledRisk.length, 2);
  assert.ok(a3.unsettledRisk.some(r => r.kind === 'pending_save_as' && r.label === 'Save As'));
  const note3 = formatWorkingAnchorNote(a3);
  assert.ok(note3.startsWith('[Working Anchor]'));
  assert.ok(note3.includes('form:Email="alice@example.com"'));
  assert.ok(note3.includes('pending_save_as:"Save As"'));
  assert.ok(note3.includes('settle before stopping'));
  assert.ok(note3.length <= WORKING_ANCHOR_MAX_CHARS);

  // Step 4: Verified file save closes Save As -> settles pending_save_as AND matching unconfirmed_write, adds confirmed file slot!
  const a4 = updateWorkingAnchor(a3, {
    action: 'click',
    target: 'Save',
    verifiedFile: 'C:\\Users\\Admin\\Documents\\notes.txt',
    dialogClosed: true,
  });
  assert.equal(a4.unsettledRisk.length, 0, 'Verified file save must settle pending_save_as and matching unconfirmed_write');
  assert.ok(a4.confirmedSlots.some(s => s.kind === 'file' && s.label === 'notes.txt'));

  // Step 5: Pending download + open modal -> both tracked as unsettled
  const a5 = updateWorkingAnchor(a4, {
    action: 'click',
    target: 'Export PDF',
    pendingDownload: 'invoice_2026.pdf',
    openModal: 'Confirm Export',
  });
  assert.equal(a5.unsettledRisk.length, 2);
  assert.ok(a5.unsettledRisk.some(r => r.kind === 'pending_download' && r.label === 'invoice_2026.pdf'));
  assert.ok(a5.unsettledRisk.some(r => r.kind === 'open_modal' && r.label === 'Confirm Export'));

  // Step 6: Modal closes, download completes as saved artifact, and URL is submitted
  const a6 = updateWorkingAnchor(a5, {
    action: 'click',
    target: 'Confirm',
    modalClosed: true,
    downloadVerified: true,
    savedArtifact: { ref: '$artifact:dl-1', filename: 'invoice_2026.pdf' },
    submittedUrl: 'https://portal.example.com/orders/42/submitted',
  });
  assert.equal(a6.unsettledRisk.length, 0, 'Modal close + download verification must settle all remaining risks');
  assert.ok(a6.confirmedSlots.some(s => s.kind === 'artifact' && s.label === 'invoice_2026.pdf'));
  assert.ok(a6.confirmedSlots.some(s => s.kind === 'url' && s.value === 'https://portal.example.com/orders/42/submitted'));
  const note6 = formatWorkingAnchorNote(a6);
  assert.ok(note6.includes('unsettled=none'));
  assert.ok(note6.includes('file:notes.txt'));
  assert.ok(note6.includes('artifact:invoice_2026.pdf'));
  assert.ok(note6.includes('url:portal.example.com/orders/42/submitted'));

  // Password redaction in Working Anchor
  const aPwd = updateWorkingAnchor(a6, {
    action: 'set_value',
    target: 'API Secret',
    value: 'sk-live-secret-token',
    isPassword: true,
    confirmed: true,
  });
  const notePwd = formatWorkingAnchorNote(aPwd);
  assert.equal(notePwd.includes('sk-live-secret-token'), false, 'Anchor note must NEVER expose password');
  assert.ok(notePwd.includes('[redacted]'));

  // Stress test: many confirmed slots + unsettled risks under tight maxChars MUST preserve unsettled risk & obey maxChars
  let crowded = a6;
  for (let i = 0; i < 25; i++) {
    crowded = updateWorkingAnchor(crowded, {
      action: 'click',
      verifiedFile: `C:\\Exports\\quarterly_financial_report_part_${i}.xlsx`,
    });
  }
  crowded = updateWorkingAnchor(crowded, {
    action: 'keypress',
    keys: 'Ctrl+S',
    dialog: 'Save As',
    pendingDownload: 'final_bundle.zip',
  });
  assert.ok(crowded.confirmedSlots.length <= 16, 'confirmedSlots must stay bounded');
  assert.ok(crowded.unsettledRisk.length <= 8, 'unsettledRisk must stay bounded');
  const tightNote = formatWorkingAnchorNote(crowded, { maxChars: 160 });
  assert.ok(tightNote.length <= 160, `Expected tight note <= 160 chars, got ${tightNote.length}: ${tightNote}`);
  assert.equal(/[\r\n]/.test(tightNote), false);
  assert.ok(tightNote.includes('pending_save_as'), 'Tight anchor note must prioritize unsettled risks');
  assert.equal(formatWorkingAnchorNote(crowded, { maxChars: 160 }), tightNote, 'Anchor note must be deterministic');
});

// ============================================================================
// 6. Security & Correctness Audit Regressions (Sensitive Redaction, URL Sanitization,
//    Unconfirmed / Pending / Blocked / Failed State Guard)
// ============================================================================
await runTest('Security: URL credentials/query/hash & sensitive/password values NEVER leak into causal lines, anchor JSON, or notes', () => {
  const SECRET = 'SECRET_AUDIT_MARKER_991';

  // 6a. Sensitive & non-sensitive URL / slot / password leak matrix
  const leakCases = {
    sensitiveSubmittedUrl: { action: 'click', sensitive: true, submittedUrl: `https://a.test/secret/${SECRET}?ref=${SECRET}#${SECRET}` },
    sensitiveSubmittedHost: { action: 'click', sensitive: true, submittedUrl: `https://${SECRET}.internal/reset?k=${SECRET}` },
    sensitiveNavigate: { action: 'navigate', sensitive: true, url: `https://a.test/?s=${SECRET}` },
    nonSensitiveHash: { action: 'navigate', url: `https://a.test/page#s=${SECRET}` },
    nonSensitiveQuery: { action: 'click', submittedUrl: `https://a.test/submitted?token=${SECRET}&ok=1` },
    nonSensitiveUserinfo: { action: 'click', submittedUrl: `https://alice:${SECRET}@a.test/account?x=${SECRET}#top` },
    relativeQueryHash: { action: 'click', submittedUrl: `/saved?token=${SECRET}#${SECRET}` },
    protocolRelative: { action: 'navigate', url: `//user:${SECRET}@a.test/x?q=${SECRET}#h` },
    dataOpaqueUrl: { action: 'navigate', url: `data:text/plain;charset=utf-8,${SECRET}` },
    mailtoOpaqueUrl: { action: 'click', submittedUrl: `mailto:${SECRET}@a.test?subject=${SECRET}` },
    javascriptOpaqueUrl: { action: 'navigate', url: `javascript:alert("${SECRET}")` },
    fileOpaqueUrl: { action: 'navigate', url: `file:///C:/Users/${SECRET}/keys.txt?x=${SECRET}` },
    sensitiveExplicitSlot: { action: 'click', confirmedSlots: [{ kind: 'form', field: 'id', sensitive: true, value: SECRET }] },
    sensitiveSlotAllFields: { action: 'click', confirmedSlots: [{ kind: 'artifact', key: SECRET, label: SECRET, isPassword: true, value: SECRET }] },
    urlTypedExplicitSlot: { action: 'click', confirmedSlots: [{ kind: 'url', key: `url:${SECRET}`, label: `https://a.test/ok?k=${SECRET}`, value: `https://u:${SECRET}@a.test/ok?k=${SECRET}#${SECRET}` }] },
    passwordSetValue: { action: 'set_value', isPassword: true, field: 'password', value: SECRET, confirmed: true },
    sensitiveFormValue: { action: 'set_value', sensitive: true, field: 'api_key', value: SECRET, confirmed: true },
    sensitiveUnsettledRisk: { action: 'type_text', sensitive: true, target: SECRET, text: SECRET, confirmed: false, dirty: true },
  };

  for (const [name, step] of Object.entries(leakCases)) {
    const line = formatCausalBehaviorLine(step);
    const anchor = updateWorkingAnchor(null, step);
    const json = JSON.stringify(anchor);
    const note = formatWorkingAnchorNote(anchor);
    assert.equal(line.includes(SECRET), false, `[${name}] formatCausalBehaviorLine leaked secret: ${line}`);
    assert.equal(json.includes(SECRET), false, `[${name}] anchor JSON leaked secret: ${json}`);
    assert.equal(note.includes(SECRET), false, `[${name}] formatWorkingAnchorNote leaked secret: ${note}`);
  }

  // Positive checks: benign origin + pathname preserved cleanly after stripping query/hash/credentials
  const cleanUrlAnchor = updateWorkingAnchor(null, {
    action: 'click',
    submittedUrl: `https://user:${SECRET}@portal.test/orders/42?token=${SECRET}#frag`,
  });
  assert.equal(cleanUrlAnchor.confirmedSlots.length, 1);
  assert.equal(cleanUrlAnchor.confirmedSlots[0].value, 'https://portal.test/orders/42');
  assert.equal(cleanUrlAnchor.confirmedSlots[0].label, 'portal.test/orders/42');
  assert.ok(formatWorkingAnchorNote(cleanUrlAnchor).includes('url:portal.test/orders/42'));

  // Positive check: non-http opaque URL produces safe redacted token
  const dataLine = formatCausalBehaviorLine({ action: 'navigate', url: `data:text/html,${SECRET}` });
  assert.equal(dataLine, 'navigate [redacted-url:data] -> ok');

  // Positive check: explicit url-typed slot sanitizes to origin + pathname
  const explicitUrlAnchor = updateWorkingAnchor(null, {
    action: 'click',
    confirmedSlots: [{ kind: 'url', value: `https://u:${SECRET}@a.test/done?k=${SECRET}#h` }],
  });
  assert.equal(explicitUrlAnchor.confirmedSlots[0].value, 'https://a.test/done');
  assert.equal(explicitUrlAnchor.confirmedSlots[0].label, 'a.test/done');

  // Defensive check: formatWorkingAnchorNote sanitizes manually constructed anchor objects too
  const manualAnchorNote = formatWorkingAnchorNote({
    stepCount: 2,
    confirmedSlots: [
      { kind: 'url', value: `https://u:${SECRET}@a.test/p?q=${SECRET}#h`, label: `a.test/p?q=${SECRET}` },
      { kind: 'field', field: 'tok', value: SECRET, sensitive: true },
    ],
    unsettledRisk: [
      { kind: 'unconfirmed_write', label: SECRET, sensitive: true },
    ],
  });
  assert.equal(manualAnchorNote.includes(SECRET), false, `Manual anchor note must never leak secret: ${manualAnchorNote}`);
  assert.ok(manualAnchorNote.includes('url:a.test/p'));
  assert.ok(manualAnchorNote.includes('[redacted]'));
});

await runTest('Correctness: unconfirmed, pending, blocked, failed, rejected, and negative steps NEVER confirm slots or settle risks', () => {
  const baseWithSaveAs = updateWorkingAnchor(null, {
    action: 'keypress',
    keys: 'Ctrl+S',
    dialog: 'Save As',
  });
  assert.equal(baseWithSaveAs.unsettledRisk.length, 1);
  assert.equal(baseWithSaveAs.unsettledRisk[0].kind, 'pending_save_as');

  const outcomeMatrix = {
    success: { v7: { outcome: 'confirmed' } },
    failedOkFalse: { ok: false },
    failedIsError: { isError: true },
    failedOutcome: { v7: { outcome: 'failed' } },
    blockedVerification: { verification: 'blocked' },
    blockedOutcome: { v7: { outcome: 'blocked' } },
    rejectedOutcome: { v7: { outcome: 'rejected' } },
    unconfirmedOutcome: { v7: { outcome: 'unconfirmed' } },
    pendingOutcome: { v7: { outcome: 'pending' } },
    confirmedFalse: { confirmed: false },
    verifiedFalse: { verified: false },
  };

  for (const [label, fields] of Object.entries(outcomeMatrix)) {
    const isSuccess = label === 'success';
    const afterSubmitAndSettle = updateWorkingAnchor(baseWithSaveAs, {
      ...fields,
      action: 'click',
      submittedUrl: 'https://example.test/saved',
      settleRisks: ['pending_save_as'],
    });
    const afterSaveAsComplete = updateWorkingAnchor(baseWithSaveAs, {
      ...fields,
      action: 'click',
      saveAsCompleted: true,
    });
    const afterDialogClosed = updateWorkingAnchor(baseWithSaveAs, {
      ...fields,
      action: 'click',
      dialogClosed: true,
    });

    if (isSuccess) {
      assert.equal(afterSubmitAndSettle.confirmedSlots.length, 1, `[${label}] should confirm submittedUrl`);
      assert.equal(afterSubmitAndSettle.unsettledRisk.length, 0, `[${label}] should settle pending_save_as via settleRisks`);
      assert.equal(afterSaveAsComplete.unsettledRisk.length, 0, `[${label}] should settle pending_save_as via saveAsCompleted`);
      assert.equal(afterDialogClosed.unsettledRisk.length, 0, `[${label}] should settle pending_save_as via dialogClosed`);
    } else {
      assert.equal(afterSubmitAndSettle.confirmedSlots.length, 0, `[${label}] must NEVER register submittedUrl in confirmedSlots`);
      assert.equal(afterSubmitAndSettle.unsettledRisk.length, 1, `[${label}] must NEVER allow settleRisks to clear pending_save_as`);
      assert.equal(afterSaveAsComplete.unsettledRisk.length, 1, `[${label}] must NEVER allow saveAsCompleted to clear pending_save_as`);
      assert.equal(afterDialogClosed.unsettledRisk.length, 1, `[${label}] must NEVER allow dialogClosed to clear pending_save_as`);
    }
  }

  // Write actions record unconfirmed_write on every non-confirmed outcome and only confirm on 'confirmed'
  for (const outcome of ['unconfirmed', 'pending', 'unverified', 'uncertain', 'blocked', 'failed', 'confirmed']) {
    const a = updateWorkingAnchor(null, {
      action: 'type_text',
      target: 'Notes',
      text: 'draft content',
      v7: { outcome },
    });
    if (outcome === 'confirmed') {
      assert.equal(a.confirmedSlots.length, 1, 'confirmed write must populate confirmedSlots');
      assert.equal(a.unsettledRisk.length, 0, 'confirmed write must leave zero unsettledRisk');
    } else {
      assert.equal(a.confirmedSlots.length, 0, `write/${outcome} must NOT populate confirmedSlots`);
      assert.ok(a.unsettledRisk.some(r => r.kind === 'unconfirmed_write'), `write/${outcome} must record unconfirmed_write risk`);
    }
  }
});

await runTest('R3 P2-2: Sensitive Save As titles, URL keys (r.key & //user:pass@ slot.key), causal input/valCand URLs, and result.confirmed/verified===false', () => {
  const SECRET = 'PAYROLL_SECRET_TOKEN_7781';

  // 1. Sensitive Save As / Export As modal title MUST redact BOTH key and label to [redacted]
  for (const step of [
    { action: 'keypress', keys: 'Ctrl+S', sensitive: true, dialog: `Save As - ${SECRET}.xlsx` },
    { action: 'click', target: 'Export', sensitive: true, openModal: { title: `Export As - ${SECRET}.pdf` } },
    { action: 'click', target: 'Save', osDialog: { title: `另存为 - ${SECRET}.docx`, sensitive: true } },
  ]) {
    const line = formatCausalBehaviorLine(step);
    const anchor = updateWorkingAnchor(null, step);
    const json = JSON.stringify(anchor);
    const note = formatWorkingAnchorNote(anchor);
    assert.equal(anchor.unsettledRisk.length, 1);
    assert.equal(anchor.unsettledRisk[0].kind, 'pending_save_as');
    assert.equal(anchor.unsettledRisk[0].label, '[redacted]');
    assert.equal(anchor.unsettledRisk[0].key, 'save_as:[redacted]');
    assert.equal(line.includes(SECRET), false, `Sensitive Save As causal line leaked secret: ${line}`);
    assert.equal(json.includes(SECRET), false, `Sensitive Save As anchor JSON leaked secret: ${json}`);
    assert.equal(note.includes(SECRET), false, `Sensitive Save As anchor note leaked secret: ${note}`);
  }

  // 2. Explicit unsettledRisk r.key URL sanitization (?query / #hash / user:pass@ / protocol-relative)
  const riskUrlCases = [
    { kind: 'unconfirmed_write', key: `https://alice:${SECRET}@portal.test/save?tok=${SECRET}#frag`, label: `https://alice:${SECRET}@portal.test/save?tok=${SECRET}#frag` },
    { kind: 'unconfirmed_write', key: `//alice:${SECRET}@portal.test/save?tok=${SECRET}#frag`, label: 'save' },
    { kind: 'unconfirmed_write', key: `write:https://alice:${SECRET}@portal.test/save?tok=${SECRET}#frag`, label: 'save' },
    { kind: 'unconfirmed_write', key: `write:/save?tok=${SECRET}#${SECRET}`, label: '/save' },
    { kind: 'unconfirmed_write', key: `data:text/plain;charset=utf-8,${SECRET}`, label: 'inline' },
  ];
  for (const risk of riskUrlCases) {
    const anchor = updateWorkingAnchor(null, { action: 'click', unsettledRisk: [risk] });
    const json = JSON.stringify(anchor);
    const note = formatWorkingAnchorNote(anchor);
    assert.equal(json.includes(SECRET), false, `unsettledRisk r.key leaked secret: ${json}`);
    assert.equal(note.includes(SECRET), false, `unsettledRisk note leaked secret: ${note}`);
    assert.equal(anchor.unsettledRisk[0].key.includes('?'), false, `r.key must strip query: ${anchor.unsettledRisk[0].key}`);
    assert.equal(anchor.unsettledRisk[0].key.includes('#'), false, `r.key must strip hash: ${anchor.unsettledRisk[0].key}`);
    assert.equal(anchor.unsettledRisk[0].key.includes('@'), false, `r.key must strip credentials: ${anchor.unsettledRisk[0].key}`);
  }
  // Benign prefixed risk key remains untouched
  const benignRiskAnchor = updateWorkingAnchor(null, {
    action: 'click',
    unsettledRisk: [{ kind: 'unconfirmed_write', key: 'write:notes.txt', label: 'notes.txt' }],
  });
  assert.equal(benignRiskAnchor.unsettledRisk[0].key, 'write:notes.txt');

  // 3. Explicit confirmedSlots protocol-relative //user:pass@host/path in slot.key
  for (const slot of [
    { kind: 'artifact', key: `//user:${SECRET}@cdn.test/files/report.pdf`, value: 'report.pdf', label: 'report.pdf' },
    { kind: 'artifact', key: `//user:${SECRET}@cdn.test/files/report.pdf?sig=${SECRET}#v1`, value: 'report.pdf', label: 'report.pdf' },
    { kind: 'artifact', key: `artifact://user:${SECRET}@cdn.test/files/report.pdf`, value: 'report.pdf', label: 'report.pdf' },
  ]) {
    const anchor = updateWorkingAnchor(null, { action: 'click', confirmedSlots: [slot] });
    const json = JSON.stringify(anchor);
    const note = formatWorkingAnchorNote(anchor);
    assert.equal(json.includes(SECRET), false, `slot.key leaked protocol-relative credentials: ${json}`);
    assert.equal(note.includes(SECRET), false, `slot.key note leaked credentials: ${note}`);
    assert.equal(anchor.confirmedSlots[0].key.includes('@'), false, `slot.key must not retain userinfo: ${anchor.confirmedSlots[0].key}`);
  }

  // 4. formatCausalBehaviorLine strips URL ?query/#hash/credentials in input targets, input text, and observed valCand
  const causalUrlCases = [
    { action: 'set_value', target: `https://u:${SECRET}@a.test/form?tok=${SECRET}#h`, value: 'ok' },
    { action: 'set_value', target: `//u:${SECRET}@a.test/form?tok=${SECRET}#h`, value: 'ok' },
    { action: 'type_text', text: `https://u:${SECRET}@a.test/callback?code=${SECRET}#state` },
    { action: 'type_text', text: `//u:${SECRET}@a.test/callback?code=${SECRET}#state` },
    { action: 'set_value', target: 'Redirect URL', confirmedValue: `https://u:${SECRET}@a.test/done?token=${SECRET}#frag` },
    { action: 'set_value', target: 'Redirect URL', observedValue: `//u:${SECRET}@a.test/done?token=${SECRET}#frag` },
    { action: 'set_value', target: 'Path', afterValue: `/oauth/done?code=${SECRET}#frag` },
    { action: 'set_value', target: 'Status', observed: { value: `Redirected to https://u:${SECRET}@a.test/ok?k=${SECRET}#h` } },
  ];
  for (const step of causalUrlCases) {
    const line = formatCausalBehaviorLine(step);
    const anchor = updateWorkingAnchor(null, step);
    const json = JSON.stringify(anchor);
    const note = formatWorkingAnchorNote(anchor);
    assert.equal(line.includes(SECRET), false, `formatCausalBehaviorLine leaked URL secret: ${line}`);
    assert.equal(json.includes(SECRET), false, `anchor JSON leaked URL secret: ${json}`);
    assert.equal(note.includes(SECRET), false, `anchor note leaked URL secret: ${note}`);
  }
  const cleanCausalInput = formatCausalBehaviorLine({
    action: 'set_value',
    target: 'Address',
    confirmedValue: `https://u:${SECRET}@a.test/dashboard?tok=${SECRET}#top`,
  });
  assert.equal(cleanCausalInput, 'set_value "Address" -> value="a.test/dashboard"');

  // 5. canConfirm MUST require stepRecord.result?.confirmed !== false && stepRecord.result?.verified !== false
  const baseWithSaveAs = updateWorkingAnchor(null, { action: 'keypress', keys: 'Ctrl+S', dialog: 'Save As' });
  for (const [label, fields] of Object.entries({
    resultVerifiedFalse: { result: { verified: false } },
    resultConfirmedFalse: { result: { confirmed: false } },
    resultBothFalse: { result: { confirmed: false, verified: false } },
  })) {
    const a1 = updateWorkingAnchor(baseWithSaveAs, {
      ...fields,
      action: 'click',
      submittedUrl: 'https://example.test/saved',
      settleRisks: ['pending_save_as'],
    });
    const a2 = updateWorkingAnchor(baseWithSaveAs, { ...fields, action: 'click', saveAsCompleted: true });
    const a3 = updateWorkingAnchor(baseWithSaveAs, { ...fields, action: 'click', dialogClosed: true });
    assert.equal(a1.confirmedSlots.length, 0, `[${label}] must NEVER confirm submittedUrl`);
    assert.equal(a1.unsettledRisk.length, 1, `[${label}] must NEVER settle via settleRisks`);
    assert.equal(a2.unsettledRisk.length, 1, `[${label}] must NEVER settle via saveAsCompleted`);
    assert.equal(a3.unsettledRisk.length, 1, `[${label}] must NEVER settle via dialogClosed`);

    const w = updateWorkingAnchor(null, {
      ...fields,
      action: 'type_text',
      target: 'Notes',
      text: 'draft',
      confirmed: true,
    });
    assert.equal(w.confirmedSlots.length, 0, `[${label}] write must NOT populate confirmedSlots`);
    assert.ok(w.unsettledRisk.some(r => r.kind === 'unconfirmed_write'), `[${label}] write must record unconfirmed_write`);
  }
});

console.log(JSON.stringify({
  passed: true,
  suite: 'v7-iter4-w07-observation-budget',
  testsPassed: passed,
  explorerChromeFoldReductionPct: explorerReductionPct,
  notepadChromeFoldReductionPct: notepadReductionPct,
}));
