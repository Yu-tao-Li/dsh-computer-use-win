// Tool identity and action classes. Keep this module free of host/browser IO.
export const TOOL_CATALOG = Object.freeze([
  {name:'health',uiOrder:0,group:'observe',readOnly:true,quiet:'always',interruptible:true,browserCapable:true},
  {name:'snapshot',uiOrder:1,group:'observe',readOnly:true,quiet:'read',interruptible:true,browserCapable:true},
  {name:'accessibility_tree',uiOrder:2,group:'observe',readOnly:true,quiet:'read',interruptible:true,backend:'tree',browserCapable:true},
  {name:'list_windows',uiOrder:1,group:'windows',lite:true,readOnly:true,quiet:'always',interruptible:true,browserCapable:true},
  {name:'find',uiOrder:3,group:'observe',lite:true,readOnly:true,quiet:'read',interruptible:true,browserCapable:true},
  {name:'element_info',uiOrder:4,group:'observe',readOnly:true,quiet:'read',interruptible:true,browserCapable:true},
  {name:'click',uiOrder:0,group:'input',lite:true,input:true,browserCapable:true},
  {name:'double_click',uiOrder:1,group:'input',input:true,browserCapable:true},
  {name:'move',uiOrder:2,group:'input',input:true,browserCapable:true},
  {name:'drag',uiOrder:3,group:'input',input:true,browserCapable:true},
  {name:'scroll',uiOrder:4,group:'input',lite:true,input:true,backgroundFirst:true,browserCapable:true},
  {name:'type_text',uiOrder:5,group:'input',lite:true,input:true,backgroundFirst:true,browserCapable:true},
  {name:'keypress',uiOrder:6,group:'input',lite:true,input:true,browserCapable:true},
  {name:'focus',uiOrder:5,group:'windows',input:true,browserCapable:true},
  {name:'invoke',uiOrder:6,group:'windows',input:true,backgroundFirst:true,browserCapable:true},
  {name:'set_value',uiOrder:7,group:'windows',input:true,backgroundFirst:true,browserCapable:true},
  {name:'activate_window',uiOrder:2,group:'windows',input:true,browserCapable:true},
  {name:'wait',uiOrder:1,group:'other',readOnly:true,quiet:'always',interruptible:true,browserCapable:true},
  {name:'ocr',uiOrder:5,group:'observe',lite:true,readOnly:true,quiet:'read',interruptible:true,desktopOnly:true},
  {name:'screenshot',uiOrder:6,group:'observe',lite:true,readOnly:true,quiet:'read',interruptible:true,browserCapable:true},
  {name:'wait_for',uiOrder:2,group:'other',lite:true,readOnly:true,quiet:'read',interruptible:true,browserCapable:true},
  {name:'close_window',uiOrder:4,group:'windows',input:true,browserCapable:true},
  {name:'move_window',uiOrder:3,group:'windows',input:true,desktopOnly:true},
  {name:'launch_app',uiOrder:0,group:'windows',lite:true,quiet:'launch',desktopOnly:true},
  {name:'batch',uiOrder:0,group:'other',lite:true,browserCapable:true},
  {name:'tools',uiOrder:3,group:'other',lite:true,management:true}
].map(Object.freeze));

export const TOOL_NAMES = Object.freeze(TOOL_CATALOG.map(tool=>tool.name));
export const LITE_TOOL_NAMES = Object.freeze(TOOL_CATALOG.filter(tool=>tool.lite).map(tool=>tool.name));
export const DESKTOP_ONLY_TOOLS = new Set(TOOL_CATALOG.filter(tool=>tool.desktopOnly).map(tool=>tool.name));
export const BROWSER_CAPABLE_TOOLS = new Set(TOOL_CATALOG.filter(tool=>tool.browserCapable).map(tool=>tool.name));
export const DESKTOP_SHARED_PROPS = new Set([
  'observationToken', 'windowTitle', 'processId', 'nativeWindowHandle', 'activate',
  'includeOffscreen', 'visualRegion', 'vision',
  'detailLevel', 'treeTimeoutMs'
]);
export const DESKTOP_EXTRA_PROPS = Object.freeze({
  snapshot: Object.freeze(['scope', 'captureWindow', 'maxDepth', 'monitor', 'includeBounds']),
  accessibility_tree: Object.freeze(['scope', 'maxDepth', 'includeBounds']),
  list_windows: Object.freeze(['includeInvisible', 'maxWindows']),
  find: Object.freeze(['scope', 'ocrFallback', 'maxDepth', 'maxNodes']),
  element_info: Object.freeze([]),
  click: Object.freeze(['dispatch']),
  double_click: Object.freeze(['dispatch']),
  drag: Object.freeze(['fromText', 'toText']),
  type_text: Object.freeze(['method', 'focusMode', 'restoreClipboard']),
  keypress: Object.freeze(['dispatch']),
  invoke: Object.freeze(['action', 'fallbackClick']),
  set_value: Object.freeze(['fallbackType', 'restoreClipboard', 'allowSelectAll']),
  screenshot: Object.freeze(['scope', 'captureWindow', 'clipSpace', 'monitor']),
  wait_for: Object.freeze(['scope', 'maxDepth', 'maxNodes']),
  tools: Object.freeze(['filePath', 'newName', 'label', 'artifactId']),
});
export const BROWSER_SIGNIN_MODES = Object.freeze(['all', 'allowlist']);
export const BROWSER_SIGNIN_MATCH_MODES = Object.freeze(['subdomains', 'exact']);
export const BROWSER_SIGNIN_ISOLATIONS = Object.freeze(['isolated', 'shared']);
export const MAX_SIGNIN_SITES = 64;
export const MAX_SIGNIN_SITE_LENGTH = 253;
export const BROWSER_ONLY_SHARED_PROPS = Object.freeze([
  'browserTab', 'expectRow', 'viewportFingerprint',
]);
export const BROWSER_ONLY_SCHEMA_PROPS = Object.freeze({
  set_value: Object.freeze(['matchBy']),
  // Desktop click/double_click modifiers are unlocked alongside Chromium browser tabs.
  click: Object.freeze([]),
  // Wave 5: screenshot clip & zoom are unlocked for desktop lossless crop-zoom too.
  screenshot: Object.freeze([]),
  batch: Object.freeze(['recipe', 'parallel']),
  tools: Object.freeze(['taskId', 'browserId', 'tabs']),
});
export const SCREENSHOT_CLIP_SPACES = Object.freeze(['window', 'screen']);
export const SCREENSHOT_CROP_ZOOM_PROPS = Object.freeze({
  clip: Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: Object.freeze(['x', 'y', 'width', 'height']),
    properties: Object.freeze({
      x: Object.freeze({ type: 'integer' }),
      y: Object.freeze({ type: 'integer' }),
      width: Object.freeze({ type: 'integer', minimum: 4 }),
      height: Object.freeze({ type: 'integer', minimum: 4 }),
    }),
    description: 'Lossless crop ROI (desktop physical px per clipSpace; browserTab CSS px). Invariant: screen = origin + img / imageScale (compat: screen = bounds.origin + img / imageScale).',
  }),
  clipSpace: Object.freeze({
    type: 'string',
    enum: SCREENSHOT_CLIP_SPACES,
    description: "Desktop clip space: 'window' (default with target) or 'screen' (signed physical px). Invariant: screen = origin + img / imageScale (compat: screen = bounds.origin + img / imageScale).",
  }),
  zoom: Object.freeze({
    type: 'number',
    minimum: 1,
    maximum: 4,
    description: 'Lossless crop-zoom (1..4); screen = origin + img / imageScale (compat: screen = bounds.origin + img / imageScale).',
  }),
});
export const SCREENSHOT_ELEMENT_ID_PROP = Object.freeze({
  type: 'string',
  minLength: 1,
  maxLength: 200,
  description: 'Optional element ID to crop-capture around its bounds.',
});
export const SCREENSHOT_PADDING_PROP = Object.freeze({
  type: 'integer',
  minimum: 0,
  maximum: 80,
  description: 'Optional padding in px (0..80) around elementId crop bounds.',
});
export const MOVE_WINDOW_MIN_SIZE = 100;
export const MOVE_WINDOW_REQUIRED_PROPS = Object.freeze(['x', 'y']);
export const MOVE_WINDOW_SIZE_PROPS = Object.freeze({
  width: Object.freeze({
    type: 'integer',
    minimum: MOVE_WINDOW_MIN_SIZE,
    description: 'Optional width in physical px (>=100); omit to keep current.',
  }),
  height: Object.freeze({
    type: 'integer',
    minimum: MOVE_WINDOW_MIN_SIZE,
    description: 'Optional height in physical px (>=100); omit to keep current.',
  }),
});
export const SCREENSHOT_MONITOR_PROP = Object.freeze({
  type: 'integer',
  minimum: 0,
  maximum: 31,
  description: 'Desktop only: monitor index from health.monitors[].',
});
export const SCREENSHOT_FULL_PAGE_PROP = Object.freeze({
  type: 'boolean',
  default: false,
  description: 'Browser tab only: full scrollable page (mutually exclusive with clip/zoom/elementId).',
});
export const MOVE_WINDOW_STATE_VALUES = Object.freeze(['normal', 'maximize', 'minimize', 'restore']);
export const MOVE_WINDOW_SNAP_VALUES = Object.freeze(['left', 'right', 'top_left', 'top_right', 'bottom_left', 'bottom_right', 'center']);
export const MOVE_WINDOW_LAYOUT_PROPS = Object.freeze({
  state: Object.freeze({
    type: 'string',
    enum: MOVE_WINDOW_STATE_VALUES,
    description: 'Window state (normal|maximize|minimize|restore); allows omitting x/y.',
  }),
  snap: Object.freeze({
    type: 'string',
    enum: MOVE_WINDOW_SNAP_VALUES,
    description: 'Monitor work-area snap preset; allows omitting x/y.',
  }),
  monitor: Object.freeze({
    type: 'integer',
    minimum: 0,
    maximum: 31,
    description: 'Target monitor index from health.monitors[].',
  }),
});
export const OBSERVATION_FOCUS_QUERY_PROP = Object.freeze({
  type: 'string',
  minLength: 1,
  maxLength: 120,
  description: 'Focus query to prioritize matching controls and fold unrelated branches.',
});
export const OBSERVATION_INCLUDE_DIAGNOSTICS_PROP = Object.freeze({
  type: 'boolean',
  default: false,
  description: 'Browser tab only: include redacted console/network error diagnostics.',
});
export const OBSERVATION_INCLUDE_BOUNDS_PROP = Object.freeze({
  type: 'boolean',
  default: false,
  description: 'Desktop outline only: attach @x,y,w×h physical bounds to ID controls.',
});
export const OBSERVE_AFTER_MODES = Object.freeze(['none', 'delta', 'outline']);
export const ACTION_OBSERVE_AFTER_PROP = Object.freeze({
  type: 'string',
  enum: OBSERVE_AFTER_MODES,
  default: 'none',
  description: "Post-action observation: 'none' (default), 'delta', or 'outline'.",
});
export const BATCH_FINAL_OBSERVATION_MODES = Object.freeze(['auto', 'delta', 'outline', 'tree', 'screenshot', 'ocr', 'none']);
export const BATCH_FINAL_OBSERVATION_PROP = Object.freeze({
  type: 'string',
  enum: BATCH_FINAL_OBSERVATION_MODES,
  default: 'auto',
  description: "Post-batch observation: 'auto'|'delta'|'outline'|'tree'|'screenshot'|'ocr'|'none'.",
});
export const BATCH_READ_BACK_IDS_PROP = Object.freeze({
  type: 'array',
  items: Object.freeze({ type: 'string', minLength: 1, maxLength: 200 }),
  maxItems: 8,
  description: 'Up to 8 IDs. Desktop: $step:1 reads step 1’s target after batch.',
});
export const BATCH_SCOPE_ENVELOPE_PROP = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: Object.freeze({
    allowedOrigins: Object.freeze({
      type: 'array',
      minItems: 1,
      maxItems: 32,
      items: Object.freeze({ type: 'string', minLength: 1, maxLength: 256 }),
    }),
    allowedPathPrefixes: Object.freeze({
      type: 'array',
      minItems: 1,
      maxItems: 32,
      items: Object.freeze({ type: 'string', minLength: 1, maxLength: 512 }),
    }),
    maxWrites: Object.freeze({
      type: 'integer',
      minimum: 0,
      maximum: 20,
    }),
    allowCrossOriginRedirect: Object.freeze({
      type: 'boolean',
      default: false,
    }),
  }),
  description: 'Optional execution scope envelope (allowedOrigins, allowedPathPrefixes, maxWrites, allowCrossOriginRedirect).',
});
const BROWSER_ONLY_BATCH_SCOPE_ENVELOPE_PROPS = Object.freeze([
  'allowedOrigins',
  'allowedPathPrefixes',
  'allowCrossOriginRedirect',
]);
export const WAVE6_BROWSER_ONLY_PROPS = Object.freeze({
  screenshot: Object.freeze(['fullPage']),
  snapshot: Object.freeze(['includeDiagnostics']),
  accessibility_tree: Object.freeze(['includeDiagnostics']),
});
export const ANNOTATE_MODES = Object.freeze(['none', 'som', 'history', 'som+history']);
export const GRID_MODES = Object.freeze(['none', '3x3', '4x3', 'coords']);
export const GRID_CELL_PATTERN = '^[A-Da-d][1-3]$';
export const GRID_CELL_RE = /^[A-Da-d][1-3]$/;
export const OBSERVATION_ANNOTATE_PROP = Object.freeze({
  type: 'string',
  enum: ANNOTATE_MODES,
  default: 'none',
  description: 'Overlay: som (interactive boxes), history (failed clicks), or som+history.',
});
export const OBSERVATION_GRID_PROP = Object.freeze({
  type: 'string',
  enum: GRID_MODES,
  default: 'none',
  description: 'Grid overlay: 3x3/4x3 cells (A1..D3), or coords ruler (desktop physical px; browserTab CSS px).',
});
export const OBSERVATION_GRID_CELL_PROP = Object.freeze({
  type: 'string',
  pattern: GRID_CELL_PATTERN,
  description: 'Grid cell (A1..D3) to crop-zoom.',
});
export const OBSERVATION_GRID_STEP_PROP = Object.freeze({
  type: 'integer',
  minimum: 4,
  maximum: 1000,
  description: 'Minor spacing for grid:"coords" (px; default 50).',
});
export const OBSERVATION_GRID_MAJOR_STEP_PROP = Object.freeze({
  type: 'integer',
  minimum: 4,
  maximum: 4000,
  description: 'Major/label spacing for grid:"coords" (>=gridStep; default 200).',
});
export const OBSERVATION_GRID_LABELS_PROP = Object.freeze({
  type: 'boolean',
  description: 'Label major grid:"coords" lines (default true; false for lines only).',
});
export const SCREENSHOT_SKIP_IF_UNCHANGED_PROP = Object.freeze({
  type: 'boolean',
  default: false,
  description: 'Skip image bytes if perceptual hash matches previous capture.',
});
export const INCLUDE_STRUCTURED_EXCERPT_PROP = Object.freeze({
  type: 'boolean',
  default: false,
  description: 'Include bounded table/grid or Explorer metadata excerpt if available.',
});
export const EXPECT_EFFECT_KINDS = Object.freeze([
  'same_page_update',
  'url_prefix',
  'url_contains',
  'url_change',
  'text_appear',
  'text_disappear',
  'dialog_open',
  'dialog_close',
  'download_start',
  'tab_open',
  'value_equals',
  'window_change',
  'network_response',
]);
export const BROWSER_ONLY_EXPECT_EFFECT_KINDS = Object.freeze([
  'url_prefix',
  'url_contains',
  'url_change',
  'download_start',
  'tab_open',
  'network_response',
]);
const BROWSER_ONLY_EXPECT_EFFECT_KIND_SET = new Set(BROWSER_ONLY_EXPECT_EFFECT_KINDS);
export const WAIT_FOR_CONDITIONS = Object.freeze([
  'window',
  'element',
  'text',
  'url',
  'network_idle',
  'network_status',
]);
export const DESKTOP_ONLY_WAIT_FOR_CONDITIONS = Object.freeze(['window']);
export const BROWSER_ONLY_WAIT_FOR_CONDITIONS = Object.freeze([
  'url',
  'network_idle',
  'network_status',
]);
const DESKTOP_ONLY_WAIT_FOR_COND_SET = new Set(DESKTOP_ONLY_WAIT_FOR_CONDITIONS);
const BROWSER_ONLY_WAIT_FOR_COND_SET = new Set(BROWSER_ONLY_WAIT_FOR_CONDITIONS);
export const WAIT_FOR_CONDITION_PROP = Object.freeze({
  type: 'string',
  enum: WAIT_FOR_CONDITIONS,
  default: 'window',
  description: 'Wait condition: window (desktop), element, text, or browser url/network_idle/network_status.',
});
export const BATCH_PARALLEL_PROP = Object.freeze({
  type: 'boolean',
  description: 'Browser tab only: parallel read-only multi-tab fan-out.',
});
export const BROWSER_ONLY_BATCH_STEP_PROPS = Object.freeze([
  'saveTabAs',
  'expectRow',
  'expectDialog',
]);
export const BROWSER_ONLY_TEST_CASE_OPERATIONS = Object.freeze([
  'start_record',
  'stop_record',
  'save_draft',
  'discard_draft',
  'list_drafts',
  'import_devtools',
]);
const BROWSER_ONLY_TEST_CASE_OP_SET = new Set(BROWSER_ONLY_TEST_CASE_OPERATIONS);
export const BROWSER_ONLY_TEST_CASE_PROPS = Object.freeze([
  'draftId',
  'importRef',
  'stepIndices',
]);
export const EXPECT_EFFECT_PROP = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: Object.freeze(['kind']),
  properties: Object.freeze({
    kind: Object.freeze({ type: 'string', enum: EXPECT_EFFECT_KINDS }),
    match: Object.freeze({ type: 'string', minLength: 1, maxLength: 300 }),
    timeoutMs: Object.freeze({ type: 'integer', minimum: 50, maximum: 15000 }),
  }),
  description: 'Post-action transition check (collapses action + wait_for).',
});
export const EXPECT_DIALOG_ACTIONS = Object.freeze(['accept', 'dismiss']);
export const EXPECT_DIALOG_PROP = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: Object.freeze(['action']),
  properties: Object.freeze({
    action: Object.freeze({ type: 'string', enum: EXPECT_DIALOG_ACTIONS }),
    promptText: Object.freeze({ type: 'string', maxLength: 500 }),
  }),
  description: 'Browser tab only: pre-authorize non-high-risk JS alert/confirm/prompt (never beforeunload/Class A).',
});
export const DRAG_MODIFIER_VALUES = Object.freeze(['Shift', 'Control', 'Alt']);
export const DRAG_FILES_PROP = Object.freeze({
  type: 'array',
  minItems: 1,
  maxItems: 20,
  items: Object.freeze({ type: 'string', minLength: 1, maxLength: 32767 }),
  description: 'Local file paths or $artifact:<id> refs to drop (same root/upload approval rules as set_value).',
});
export const DRAG_SEMANTIC_PROPS = Object.freeze({
  fromElementId: Object.freeze({
    type: 'string',
    minLength: 1,
    maxLength: 200,
    description: 'Drag source element ID (pair with toElementId).',
  }),
  toElementId: Object.freeze({
    type: 'string',
    minLength: 1,
    maxLength: 200,
    description: 'Drag target element ID (pair with fromElementId).',
  }),
  modifiers: Object.freeze({
    type: 'array',
    items: Object.freeze({ type: 'string', enum: DRAG_MODIFIER_VALUES }),
    maxItems: 3,
    description: 'Modifier keys held during drag (Shift, Control, Alt).',
  }),
  files: DRAG_FILES_PROP,
});
export const TREE_DELTA_BASE_PATTERN = '^(?:start|t[0-9a-f]{12})$';
export const TREE_DELTA_BASE_PROP = Object.freeze({
  type: 'string',
  pattern: TREE_DELTA_BASE_PATTERN,
  description: "Tree delta baseline: 'start' mints a treeId; passing it on a later same-window read (same view/detail) returns only added/removed/changed nodes (or full tree with delta.fallback). Unrelated to observationToken.",
});
export const DESKTOP_ONLY_TOOLS_OPERATIONS = Object.freeze([
  'register_artifact',
  'rename_artifact',
]);
const DESKTOP_ONLY_TOOLS_OP_SET = new Set(DESKTOP_ONLY_TOOLS_OPERATIONS);
export const BROWSER_ONLY_TOOLS_OPERATIONS = Object.freeze([
  'browser_borrow',
  'browser_return',
  'print_to_pdf',
]);
const BROWSER_ONLY_TOOLS_OP_SET = new Set(BROWSER_ONLY_TOOLS_OPERATIONS);
export const TOOLS_OPERATIONS = Object.freeze([
  'list',
  'describe',
  'enable',
  'disable',
  'reset',
  'browser_borrow',
  'browser_return',
  'reverify_artifact',
  'list_artifacts',
  'register_artifact',
  'rename_artifact',
  'print_to_pdf',
]);
export const TOOLS_OPERATION_PROP = Object.freeze({
  type: 'string',
  enum: TOOLS_OPERATIONS,
  default: 'list',
  description: 'Tool/artifact op: list, describe, enable, disable, reset, browser_borrow, browser_return, reverify_artifact, list_artifacts, register_artifact, rename_artifact, print_to_pdf.',
});
export const TOOLS_ARTIFACT_PROPS = Object.freeze({
  artifactId: Object.freeze({
    type: 'string',
    pattern: '^(?:\\$artifact:)?art_[0-9a-f]{8}$',
    description: 'Artifact ID (art_<8hex> or $artifact:art_<8hex>) for reverify_artifact/rename_artifact.',
  }),
  filePath: Object.freeze({
    type: 'string',
    minLength: 1,
    maxLength: 32767,
    description: 'Absolute path inside allowed roots for register_artifact.',
  }),
  newName: Object.freeze({
    type: 'string',
    minLength: 1,
    maxLength: 255,
    description: 'Same-directory target filename (no separators) for rename_artifact.',
  }),
  label: Object.freeze({
    type: 'string',
    minLength: 1,
    maxLength: 96,
    description: 'Short metadata label for register_artifact.',
  }),
  mintRevision: Object.freeze({
    type: 'boolean',
    default: true,
    description: 'For reverify_artifact: mint child revision on change (default true).',
  }),
  limit: Object.freeze({
    type: 'integer',
    minimum: 1,
    maximum: 64,
    default: 10,
    description: 'For list_artifacts: max recent artifacts (1..64).',
  }),
});
export const TOOLS_SCHEMA_PROPS = Object.freeze({
  operation: TOOLS_OPERATION_PROP,
  ...TOOLS_ARTIFACT_PROPS,
});
export const PRECONDITION_ON_VIOLATION_MODES = Object.freeze([
  'reject_self_examine',
  'skip_if_satisfied',
]);
export const PRECONDITION_PROP = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: Object.freeze({
    urlPrefix: Object.freeze({ type: 'string', minLength: 1, maxLength: 512 }),
    windowTitleContains: Object.freeze({ type: 'string', minLength: 1, maxLength: 200 }),
    targetState: Object.freeze({ type: 'string', minLength: 1, maxLength: 64 }),
    noActiveModal: Object.freeze({ type: 'boolean' }),
    onViolation: Object.freeze({
      type: 'string',
      enum: PRECONDITION_ON_VIOLATION_MODES,
      default: 'reject_self_examine',
    }),
  }),
  description: 'Pre-execution guard (urlPrefix, windowTitleContains, targetState, noActiveModal; onViolation: reject_self_examine|skip_if_satisfied).',
});
export const BATCH_ON_MISMATCH_MODES = Object.freeze(['stop', 'skip']);
export const BATCH_ON_MISMATCH_PROP = Object.freeze({
  type: 'string',
  enum: BATCH_ON_MISMATCH_MODES,
  default: 'stop',
  description: 'Mismatch policy: skip is read-only/idempotent only; writes always fail-closed stop.',
});
export const SET_VALUE_COMMIT_VALUES = Object.freeze(['none', 'blur', 'enter']);
export const SET_VALUE_FORMAT_VALUES = Object.freeze(['plain', 'html', 'tsv']);
export const SET_VALUE_FORMAT_PROP = Object.freeze({
  type: 'string',
  enum: SET_VALUE_FORMAT_VALUES,
  default: 'plain',
  description: "Content format: 'plain' (default), 'html' (rich editors), or 'tsv' (multi-cell paste).",
});
const TEST_CASE_LABEL_SCHEMA = Object.freeze({ type: 'string', minLength: 1, maxLength: 200 });
const TEST_CASE_WORKFLOW_REF_SCHEMA = Object.freeze({ type: 'string', pattern: '^wcu-ref-[a-f0-9]{32,64}$' });
export const WINDOW_REGION_SCHEMA = Object.freeze({
  type: 'array',
  minItems: 4,
  maxItems: 4,
  items: Object.freeze({ type: 'number', minimum: 0, maximum: 1 }),
});
export const TEST_CASE_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: Object.freeze(['operation']),
  properties: Object.freeze({
    operation: Object.freeze({
      type: 'string',
      enum: Object.freeze([
        'list',
        'show',
        'save',
        'run',
        'start_record',
        'stop_record',
        'save_draft',
        'discard_draft',
        'list_drafts',
        'import_devtools',
      ]),
    }),
    name: TEST_CASE_LABEL_SCHEMA,
    description: Object.freeze({ type: 'string', maxLength: 500 }),
    draftId: Object.freeze({ type: 'string', pattern: '^[A-Za-z0-9_-]{4,80}$' }),
    importRef: TEST_CASE_WORKFLOW_REF_SCHEMA,
    valuesRef: TEST_CASE_WORKFLOW_REF_SCHEMA,
    intentRef: TEST_CASE_WORKFLOW_REF_SCHEMA,
    stepIndices: Object.freeze({
      type: 'array',
      minItems: 1,
      maxItems: 100,
      items: Object.freeze({ type: 'integer', minimum: 1, maximum: 100 }),
    }),
    parameters: Object.freeze({ type: 'object', additionalProperties: true }),
    steps: Object.freeze({
      type: 'array',
      minItems: 1,
      maxItems: 20,
      items: Object.freeze({
        type: 'object',
        additionalProperties: false,
        required: Object.freeze(['action', 'name']),
        properties: Object.freeze({
          action: Object.freeze({
            type: 'string',
            enum: Object.freeze(['click', 'invoke', 'set_value', 'expect', 'expectText', 'clickText']),
          }),
          name: TEST_CASE_LABEL_SCHEMA,
          region: WINDOW_REGION_SCHEMA,
          controlType: TEST_CASE_LABEL_SCHEMA,
          automationId: TEST_CASE_LABEL_SCHEMA,
          parameter: Object.freeze({ type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_]{0,39}$' }),
        }),
      }),
    }),
    values: Object.freeze({ type: 'object', additionalProperties: true }),
    replace: Object.freeze({ type: 'boolean' }),
    aliases: Object.freeze({
      type: 'array',
      maxItems: 12,
      items: Object.freeze({ type: 'string', minLength: 1, maxLength: 40 }),
    }),
  }),
});
export const EXPERIENCE_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: Object.freeze(['operation']),
  properties: Object.freeze({
    operation: Object.freeze({ type: 'string', enum: Object.freeze(['list', 'save', 'forget', 'recent']) }),
    note: Object.freeze({ type: 'string', minLength: 1, maxLength: 200 }),
    kind: Object.freeze({ type: 'string', enum: Object.freeze(['do', 'avoid']) }),
    id: Object.freeze({ type: 'string', pattern: '^[a-f0-9]{8}$' }),
  }),
});
export const ACTION_DIFF_CROP_PROP = Object.freeze({
  type: 'boolean',
  default: false,
  description: 'Compute before/after action ROI diff ratio and micro-crop when changed.',
});
export const BATCH_BACKTRACK_PROP = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: Object.freeze({
    toStateId: Object.freeze({ type: 'string', minLength: 1, maxLength: 64 }),
    steps: Object.freeze({ type: 'integer', minimum: 1, maximum: 5 }),
  }),
  description: 'Bounded rollback (1..5 steps or toStateId, mutually exclusive; stops at irreversible writes).',
});
export const WAVE6B_BROWSER_ONLY_PROPS = Object.freeze({
  click: Object.freeze(['expectDialog']),
  double_click: Object.freeze(['expectDialog']),
  batch: Object.freeze(['expectDialog']),
});
export const TREE_DETAIL_LEVELS = Object.freeze(['outline', 'summary', 'compact', 'full']);
export const DEFAULT_TREE_DETAIL_LEVEL = 'compact';
export const TREE_DETAIL_LEVEL_PROP = Object.freeze({
  type: 'string',
  enum: TREE_DETAIL_LEVELS,
  default: DEFAULT_TREE_DETAIL_LEVEL,
  description: 'outline: compact indented text (85%+ smaller); summary: id, type, name, states; compact: omits empty/heavy fields; full: all node metadata/patterns.',
});
export const TREE_DETAIL_LEVEL_CONCISE_DESC =
  'compact skips empty/heavy. summary keeps only IDs, types, names and states. outline: text.';
export const ARTIFACT_REF_PREFIX = '$artifact:';
export const ARTIFACT_REF_PATTERN = '^\\$artifact:(art_[0-9a-f]{8})$';
export const ARTIFACT_REF_RE = /^\$artifact:(art_[0-9a-f]{8})$/;
export const OS_DIALOG_CLASS_NAME = '#32770';
export function isArtifactRef(value) {
  return typeof value === 'string' && ARTIFACT_REF_RE.test(value.trim());
}
export const WAVE5_TOOL_SCHEMA_PROPS = Object.freeze({
  screenshot: SCREENSHOT_CROP_ZOOM_PROPS,
  move_window: MOVE_WINDOW_SIZE_PROPS,
  accessibility_tree: Object.freeze({ detailLevel: TREE_DETAIL_LEVEL_PROP }),
  snapshot: Object.freeze({ detailLevel: TREE_DETAIL_LEVEL_PROP }),
});
export const WAVE6_TOOL_SCHEMA_PROPS = Object.freeze({
  screenshot: Object.freeze({
    ...SCREENSHOT_CROP_ZOOM_PROPS,
    fullPage: SCREENSHOT_FULL_PAGE_PROP,
    monitor: SCREENSHOT_MONITOR_PROP,
  }),
  move_window: Object.freeze({
    ...MOVE_WINDOW_SIZE_PROPS,
    ...MOVE_WINDOW_LAYOUT_PROPS,
  }),
  accessibility_tree: Object.freeze({
    detailLevel: TREE_DETAIL_LEVEL_PROP,
    focusQuery: OBSERVATION_FOCUS_QUERY_PROP,
    includeDiagnostics: OBSERVATION_INCLUDE_DIAGNOSTICS_PROP,
    includeBounds: OBSERVATION_INCLUDE_BOUNDS_PROP,
    treeDeltaBase: TREE_DELTA_BASE_PROP,
  }),
  snapshot: Object.freeze({
    detailLevel: TREE_DETAIL_LEVEL_PROP,
    focusQuery: OBSERVATION_FOCUS_QUERY_PROP,
    includeDiagnostics: OBSERVATION_INCLUDE_DIAGNOSTICS_PROP,
    includeBounds: OBSERVATION_INCLUDE_BOUNDS_PROP,
    treeDeltaBase: TREE_DELTA_BASE_PROP,
    monitor: SCREENSHOT_MONITOR_PROP,
  }),
});
export const WAVE6B_TOOL_SCHEMA_PROPS = Object.freeze({
  snapshot: Object.freeze({
    annotate: OBSERVATION_ANNOTATE_PROP,
    grid: OBSERVATION_GRID_PROP,
    gridCell: OBSERVATION_GRID_CELL_PROP,
    gridStep: OBSERVATION_GRID_STEP_PROP,
    gridMajorStep: OBSERVATION_GRID_MAJOR_STEP_PROP,
    gridLabels: OBSERVATION_GRID_LABELS_PROP,
    includeStructuredExcerpt: INCLUDE_STRUCTURED_EXCERPT_PROP,
    treeDeltaBase: TREE_DELTA_BASE_PROP,
  }),
  screenshot: Object.freeze({
    elementId: SCREENSHOT_ELEMENT_ID_PROP,
    padding: SCREENSHOT_PADDING_PROP,
    annotate: OBSERVATION_ANNOTATE_PROP,
    grid: OBSERVATION_GRID_PROP,
    gridCell: OBSERVATION_GRID_CELL_PROP,
    gridStep: OBSERVATION_GRID_STEP_PROP,
    gridMajorStep: OBSERVATION_GRID_MAJOR_STEP_PROP,
    gridLabels: OBSERVATION_GRID_LABELS_PROP,
    skipIfUnchanged: SCREENSHOT_SKIP_IF_UNCHANGED_PROP,
  }),
  element_info: Object.freeze({
    includeStructuredExcerpt: INCLUDE_STRUCTURED_EXCERPT_PROP,
  }),
  click: Object.freeze({
    expectEffect: EXPECT_EFFECT_PROP,
    expectDialog: EXPECT_DIALOG_PROP,
    observeAfter: ACTION_OBSERVE_AFTER_PROP,
    focusQuery: OBSERVATION_FOCUS_QUERY_PROP,
  }),
  double_click: Object.freeze({
    expectEffect: EXPECT_EFFECT_PROP,
    includeActionDiffCrop: ACTION_DIFF_CROP_PROP,
    expectDialog: EXPECT_DIALOG_PROP,
    observeAfter: ACTION_OBSERVE_AFTER_PROP,
    focusQuery: OBSERVATION_FOCUS_QUERY_PROP,
  }),
  move: Object.freeze({
    observeAfter: ACTION_OBSERVE_AFTER_PROP,
    focusQuery: OBSERVATION_FOCUS_QUERY_PROP,
  }),
  invoke: Object.freeze({
    expectEffect: EXPECT_EFFECT_PROP,
    observeAfter: ACTION_OBSERVE_AFTER_PROP,
    focusQuery: OBSERVATION_FOCUS_QUERY_PROP,
  }),
  launch_app: Object.freeze({
    observeAfter: ACTION_OBSERVE_AFTER_PROP,
    focusQuery: OBSERVATION_FOCUS_QUERY_PROP,
  }),
  set_value: Object.freeze({
    expectEffect: EXPECT_EFFECT_PROP,
    observeAfter: ACTION_OBSERVE_AFTER_PROP,
    focusQuery: OBSERVATION_FOCUS_QUERY_PROP,
  }),
  keypress: Object.freeze({
    expectEffect: EXPECT_EFFECT_PROP,
    observeAfter: ACTION_OBSERVE_AFTER_PROP,
    focusQuery: OBSERVATION_FOCUS_QUERY_PROP,
  }),
  type_text: Object.freeze({
    expectEffect: EXPECT_EFFECT_PROP,
    observeAfter: ACTION_OBSERVE_AFTER_PROP,
    focusQuery: OBSERVATION_FOCUS_QUERY_PROP,
  }),
  scroll: Object.freeze({
    expectEffect: EXPECT_EFFECT_PROP,
    observeAfter: ACTION_OBSERVE_AFTER_PROP,
    focusQuery: OBSERVATION_FOCUS_QUERY_PROP,
  }),
  drag: Object.freeze({
    ...DRAG_SEMANTIC_PROPS,
    observeAfter: ACTION_OBSERVE_AFTER_PROP,
    focusQuery: OBSERVATION_FOCUS_QUERY_PROP,
  }),
  wait_for: Object.freeze({
    condition: WAIT_FOR_CONDITION_PROP,
  }),
  batch: Object.freeze({
    expectDialog: EXPECT_DIALOG_PROP,
    finalObservation: BATCH_FINAL_OBSERVATION_PROP,
    focusQuery: OBSERVATION_FOCUS_QUERY_PROP,
    readBackIds: BATCH_READ_BACK_IDS_PROP,
    parallel: BATCH_PARALLEL_PROP,
    unattended: {type:'boolean', description:'Opt-in one-shot desktop task: PID + nativeWindowHandle, scopeEnvelope.maxWrites, timeoutMs <= 60000, exact:true named targets, expect count:1 before/after each invoke Button with fallbackClick:false and precondition windowTitleContains + noActiveModal:true. Requires interactive approval.'},
    scopeEnvelope: BATCH_SCOPE_ENVELOPE_PROP,
  }),
  tools: TOOLS_SCHEMA_PROPS,
});
export const WAVE5_TOOL_CONCISE_DESCRIPTIONS = Object.freeze({
  screenshot: 'Capture window/screen with lossless clip/zoom (1..4, clipSpace: window|screen); screen = origin + img / imageScale (compat: screen = bounds.origin + img / imageScale). browserTab: CSS px.',
  move_window: 'Move and optionally resize (width/height >= 100) a window at physical SCREEN x/y (not DPI-scaled); updates coordinate homing.',
  snapshot: 'Screenshot and bounded UIA tree (detailLevel:"outline" for compact outline; OCR if sparse). browserTab: page outline and viewport.',
  accessibility_tree: 'Read bounded UIA tree (detailLevel:"outline" for compact indented outline). browserTab: page outline with element IDs. Check changes with find/wait_for.',
  set_value: 'Set value in background (accepts verified $artifact:<id> refs and pinned #32770 dialog controls; focus first before Enter); page IDs fill fields; <tab>:address navigates; new-tab opens tab.',
  type_text: 'Type into focus (Win32 background or clipboard-preserving paste; accepts verified $artifact:<id> refs for #32770 dialogs).',
  launch_app: 'Launch an executable, shortcut (.lnk), or installed app (arguments accept verified $artifact:<id> refs); Low disruption uses hidden desktop. Args/shortcuts need approval.',
  list_windows: 'List native top-level windows (HWND/PID, minimized:true, #32770 dialogs with key controls pinned) and browserLane tabs.',
});
export const WAVE5_DESKTOP_ONLY_CONCISE_DESCRIPTIONS = Object.freeze({
  screenshot: 'Capture window/screen with lossless clip/zoom (1..4, clipSpace: window|screen); screen = origin + img / imageScale.',
  move_window: WAVE5_TOOL_CONCISE_DESCRIPTIONS.move_window,
  snapshot: 'Screenshot and bounded UIA tree (detailLevel:"outline" for compact outline; OCR if sparse).',
  accessibility_tree: 'Read bounded UIA tree (detailLevel:"outline" for compact indented outline). Check changes with find/wait_for instead of rereading.',
  set_value: 'Set UIA element value in background (accepts verified $artifact:<id> refs and pinned #32770 dialog controls; focus first before Enter).',
  type_text: WAVE5_TOOL_CONCISE_DESCRIPTIONS.type_text,
  launch_app: WAVE5_TOOL_CONCISE_DESCRIPTIONS.launch_app,
  list_windows: 'List native top-level windows (HWND/PID, minimized:true, #32770 dialogs with key controls pinned).',
});
export const WAVE5_TOOL_FULL_DESCRIPTION_NOTES = Object.freeze({
  screenshot: 'Supports lossless desktop crop-zoom via clip, clipSpace ("window"|"screen"), and zoom (1..4); physical pixel invariant screen = origin + img / imageScale.',
  move_window: 'Optional integer width and height (>= 100) resize the window in physical pixels while keeping x/y required.',
  snapshot: 'detailLevel:"outline" returns a compact indented text outline saving 85%+ tokens.',
  accessibility_tree: 'detailLevel:"outline" returns a compact indented text outline saving 85%+ tokens.',
  set_value: 'Supports verified $artifact:<id> references and pinned #32770 dialog key controls (e.g. fileNameInput).',
  type_text: 'Supports verified $artifact:<id> references (e.g. for #32770 native file dialogs).',
  launch_app: 'Arguments support verified non-executable $artifact:<id> references.',
  list_windows: 'Surfaces #32770 OS dialogs with dialogMeta and pinned key-control priority.',
});
export function applyWave5ToolSchema(schema, shortName) {
  if (!schema || typeof schema !== 'object') return schema;
  const patch = WAVE5_TOOL_SCHEMA_PROPS[shortName];
  if (!patch) return schema;
  const props = schema.properties && typeof schema.properties === 'object' ? { ...schema.properties } : {};
  for (const [key, propSchema] of Object.entries(patch)) {
    props[key] = propSchema;
  }
  return { ...schema, properties: props };
}
export function applyWave6BToolSchema(schema, shortName) {
  if (!schema || typeof schema !== 'object') return schema;
  const toolKey = String(shortName ?? '').replace(/^windows_computer_use_/, '');
  const patch = WAVE6B_TOOL_SCHEMA_PROPS[toolKey];
  if (!patch) return schema;
  const props = schema.properties && typeof schema.properties === 'object' ? { ...schema.properties } : {};
  for (const [key, propSchema] of Object.entries(patch)) {
    props[key] = propSchema;
  }
  return { ...schema, properties: props };
}
export const UIA_TREE_SCOPES = Object.freeze(['active_window', 'desktop', 'web_content']);
export const BATCH_ACTIONS = Object.freeze([
  'click', 'double_click', 'move', 'drag', 'scroll', 'type_text',
  'keypress', 'focus', 'invoke', 'set_value', 'wait', 'expect', 'scroll_until',
  'backtrack', 'bridge_wait_dialog',
]);
export const TAB_ALIAS_NAME_PATTERN = '^[A-Za-z_][A-Za-z0-9_-]{0,31}$';
export const TAB_ALIAS_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,31}$/;
export const TAB_ALIAS_REF_RE = /^\$alias:([A-Za-z_][A-Za-z0-9_-]{0,31})$/;
export const TAB_ALIAS_ELEMENT_RE = /^\$alias:([A-Za-z_][A-Za-z0-9_-]{0,31}):(\d+|address)$/;
function prunePreconditionForDesktopOnly(preconditionSchema) {
  if (!preconditionSchema || typeof preconditionSchema !== 'object') return preconditionSchema;
  const subProps = preconditionSchema.properties;
  if (!subProps || typeof subProps !== 'object' || !Object.hasOwn(subProps, 'urlPrefix')) return preconditionSchema;
  const nextSubProps = { ...subProps };
  delete nextSubProps.urlPrefix;
  const next = { ...preconditionSchema, properties: nextSubProps };
  if (Array.isArray(preconditionSchema.required)) {
    next.required = preconditionSchema.required.filter(k => k !== 'urlPrefix');
  }
  if (typeof next.description === 'string' && next.description.includes('urlPrefix')) {
    next.description = next.description.replace(/\burlPrefix,\s*/g, '');
  }
  return next;
}
function pruneExpectEffectForDesktopOnly(expectEffectSchema) {
  if (!expectEffectSchema || typeof expectEffectSchema !== 'object') return expectEffectSchema;
  const kindProp = expectEffectSchema.properties?.kind;
  if (!kindProp || typeof kindProp !== 'object' || !Array.isArray(kindProp.enum)) return expectEffectSchema;
  const nextEnum = kindProp.enum.filter(k => !BROWSER_ONLY_EXPECT_EFFECT_KIND_SET.has(k));
  if (nextEnum.length === kindProp.enum.length) return expectEffectSchema;
  return {
    ...expectEffectSchema,
    properties: {
      ...expectEffectSchema.properties,
      kind: { ...kindProp, enum: nextEnum },
    },
  };
}
function pruneBatchStepsForDesktopOnly(stepsSchema) {
  if (!stepsSchema || typeof stepsSchema !== 'object') return stepsSchema;
  const itemProps = stepsSchema.items?.properties;
  if (!itemProps || typeof itemProps !== 'object') return stepsSchema;
  const nextItemProps = { ...itemProps };
  let changed = false;
  for (const key of BROWSER_ONLY_BATCH_STEP_PROPS) {
    if (Object.hasOwn(nextItemProps, key)) {
      delete nextItemProps[key];
      changed = true;
    }
  }
  if (nextItemProps.precondition) {
    const prunedPre = prunePreconditionForDesktopOnly(nextItemProps.precondition);
    if (prunedPre !== nextItemProps.precondition) {
      nextItemProps.precondition = prunedPre;
      changed = true;
    }
  }
  if (nextItemProps.expectEffect) {
    const prunedEff = pruneExpectEffectForDesktopOnly(nextItemProps.expectEffect);
    if (prunedEff !== nextItemProps.expectEffect) {
      nextItemProps.expectEffect = prunedEff;
      changed = true;
    }
  }
  if (!changed) return stepsSchema;
  const nextItems = { ...stepsSchema.items, properties: nextItemProps };
  if (Array.isArray(stepsSchema.items.required)) {
    nextItems.required = stepsSchema.items.required.filter(k => Object.hasOwn(nextItemProps, k));
  }
  return { ...stepsSchema, items: nextItems };
}
function pruneTestCaseForDesktopOnly(testCaseSchema) {
  if (!testCaseSchema || typeof testCaseSchema !== 'object') return testCaseSchema;
  const tcProps = testCaseSchema.properties;
  if (!tcProps || typeof tcProps !== 'object') return testCaseSchema;
  const nextTcProps = { ...tcProps };
  let changed = false;
  if (nextTcProps.operation && typeof nextTcProps.operation === 'object' && Array.isArray(nextTcProps.operation.enum)) {
    const nextOps = nextTcProps.operation.enum.filter(op => !BROWSER_ONLY_TEST_CASE_OP_SET.has(op));
    if (nextOps.length !== nextTcProps.operation.enum.length) {
      nextTcProps.operation = { ...nextTcProps.operation, enum: nextOps };
      changed = true;
    }
  }
  for (const key of BROWSER_ONLY_TEST_CASE_PROPS) {
    if (Object.hasOwn(nextTcProps, key)) {
      delete nextTcProps[key];
      changed = true;
    }
  }
  if (!changed) return testCaseSchema;
  const next = { ...testCaseSchema, properties: nextTcProps };
  if (Array.isArray(testCaseSchema.required)) {
    next.required = testCaseSchema.required.filter(k => Object.hasOwn(nextTcProps, k));
  }
  return next;
}
function pruneBatchScopeEnvelopeForDesktopOnly(scopeEnvelopeSchema) {
  if (!scopeEnvelopeSchema || typeof scopeEnvelopeSchema !== 'object') return scopeEnvelopeSchema;
  const subProps = scopeEnvelopeSchema.properties;
  if (!subProps || typeof subProps !== 'object') return scopeEnvelopeSchema;
  const nextSubProps = { ...subProps };
  let changed = false;
  for (const key of BROWSER_ONLY_BATCH_SCOPE_ENVELOPE_PROPS) {
    if (Object.hasOwn(nextSubProps, key)) {
      delete nextSubProps[key];
      changed = true;
    }
  }
  if (!changed) return scopeEnvelopeSchema;
  const next = { ...scopeEnvelopeSchema, properties: nextSubProps };
  if (Array.isArray(scopeEnvelopeSchema.required)) {
    next.required = scopeEnvelopeSchema.required.filter(k => Object.hasOwn(nextSubProps, k));
  }
  if (typeof next.description === 'string') {
    next.description = 'Optional execution scope envelope (maxWrites).';
  }
  return next;
}
export function pruneToolSchemaForComponents(schema, shortName, { computerUseEnabled = true, browserEnabled = true } = {}) {
  if (!schema || typeof schema !== 'object' || (computerUseEnabled && browserEnabled)) return schema;
  const props = schema.properties && typeof schema.properties === 'object' ? { ...schema.properties } : undefined;
  if (!props) return schema;
  const toolKey = String(shortName ?? '').replace(/^windows_computer_use_/, '');
  if (!computerUseEnabled) {
    for (const key of DESKTOP_SHARED_PROPS) delete props[key];
    for (const key of DESKTOP_EXTRA_PROPS[toolKey] ?? []) delete props[key];
    if (toolKey === 'wait_for' && props.condition && typeof props.condition === 'object' && Array.isArray(props.condition.enum)) {
      const nextEnum = props.condition.enum.filter(cond => !DESKTOP_ONLY_WAIT_FOR_COND_SET.has(cond));
      if (nextEnum.length !== props.condition.enum.length) {
        const nextDefault = nextEnum.includes(props.condition.default)
          ? props.condition.default
          : (nextEnum.includes('element') ? 'element' : nextEnum[0]);
        props.condition = { ...props.condition, enum: nextEnum, ...(nextDefault !== undefined ? { default: nextDefault } : {}) };
      }
    }
    if (toolKey === 'tools' && props.operation && typeof props.operation === 'object' && Array.isArray(props.operation.enum)) {
      const nextEnum = props.operation.enum.filter(op => !DESKTOP_ONLY_TOOLS_OP_SET.has(op));
      if (nextEnum.length !== props.operation.enum.length) {
        const nextOp = { ...props.operation, enum: nextEnum };
        if (typeof nextOp.description === 'string') {
          nextOp.description = `Tool/artifact op: ${nextEnum.join(', ')}.`;
        }
        props.operation = nextOp;
      }
    }
  }
  if (!browserEnabled) {
    for (const key of BROWSER_ONLY_SHARED_PROPS) delete props[key];
    for (const key of BROWSER_ONLY_SCHEMA_PROPS[toolKey] ?? []) delete props[key];
    for (const key of WAVE6_BROWSER_ONLY_PROPS[toolKey] ?? []) delete props[key];
    for (const key of WAVE6B_BROWSER_ONLY_PROPS[toolKey] ?? []) delete props[key];
    if (props.precondition) {
      props.precondition = prunePreconditionForDesktopOnly(props.precondition);
    }
    if (props.expectEffect) {
      props.expectEffect = pruneExpectEffectForDesktopOnly(props.expectEffect);
    }
    if (toolKey === 'wait_for' && props.condition && typeof props.condition === 'object' && Array.isArray(props.condition.enum)) {
      const nextEnum = props.condition.enum.filter(cond => !BROWSER_ONLY_WAIT_FOR_COND_SET.has(cond));
      if (nextEnum.length !== props.condition.enum.length) {
        const nextDefault = nextEnum.includes(props.condition.default)
          ? props.condition.default
          : (nextEnum.includes('window') ? 'window' : (nextEnum.includes('element') ? 'element' : nextEnum[0]));
        props.condition = { ...props.condition, enum: nextEnum, ...(nextDefault !== undefined ? { default: nextDefault } : {}) };
      }
    }
    if (toolKey === 'tools' && props.operation && typeof props.operation === 'object' && Array.isArray(props.operation.enum)) {
      const nextEnum = props.operation.enum.filter(op => !BROWSER_ONLY_TOOLS_OP_SET.has(op));
      if (nextEnum.length !== props.operation.enum.length) {
        const nextOp = { ...props.operation, enum: nextEnum };
        if (typeof nextOp.description === 'string') {
          nextOp.description = `Tool/artifact op: ${nextEnum.join(', ')}.`;
        }
        props.operation = nextOp;
      }
    }
    if (toolKey === 'batch') {
      if (props.steps) props.steps = pruneBatchStepsForDesktopOnly(props.steps);
      if (props.testCase) props.testCase = pruneTestCaseForDesktopOnly(props.testCase);
      if (props.scopeEnvelope) props.scopeEnvelope = pruneBatchScopeEnvelopeForDesktopOnly(props.scopeEnvelope);
    }
  }
  const next = { ...schema, properties: props };
  if (Array.isArray(schema.required)) {
    next.required = schema.required.filter(key => Object.hasOwn(props, key));
  }
  return next;
}
export const INPUT_ACTIONS = new Set(TOOL_CATALOG.filter(tool=>tool.input).map(tool=>tool.name));
export const BACKGROUND_FIRST = new Set(TOOL_CATALOG.filter(tool=>tool.backgroundFirst).map(tool=>tool.name));
export const INTERRUPTIBLE_ACTIONS = new Set(TOOL_CATALOG.filter(tool=>tool.interruptible).flatMap(tool=>[tool.name,tool.backend??tool.name]));
const byAction = new Map(TOOL_CATALOG.flatMap(tool=>[[tool.name,tool],...(tool.backend?[[tool.backend,tool]]:[])]));
export function isToolAvailableForComponents(name,{computerUseEnabled=true,browserEnabled=true}={}) {
  const short=String(name??'').replace(/^windows_computer_use_/,'');
  const tool=byAction.get(short);
  if(!tool)return false;
  if(tool.management)return true;
  if(tool.desktopOnly)return Boolean(computerUseEnabled);
  return Boolean(computerUseEnabled||browserEnabled);
}

export const ELEMENT_ID = /^(?:web:)?(t[0-9a-z]+):(\d+|address)$/;
// new-tab opens in the user's connected browser first; dsh:new-tab (or neutral
// alias agent:new-tab) always opens the dedicated browser; <browser id>:new-tab
// opens in that browser. Arbitrary <harnessId>:new-tab is intentionally forbidden
// so browser ids (b...) never collide with harness names.
export const NEW_TAB = /^(?:(b[0-9a-z]+|dsh|agent):)?new-tab$/;
export function normalizeNewTabElementId(id) {
  return typeof id === 'string' && id === 'agent:new-tab' ? 'dsh:new-tab' : id;
}
export const USER_CONNECT = /^(b[0-9a-z]+):connect$/;
export const LIBRARY_TARGET = /^(b[0-9a-z]+):library-(bookmarks|history|sessions|topSites|downloads|result)$/;
export function isBrowserElementId(id) {
  return typeof id==='string'&&(ELEMENT_ID.test(id)||NEW_TAB.test(id)||USER_CONNECT.test(id)||LIBRARY_TARGET.test(id)||TAB_ALIAS_ELEMENT_RE.test(id));
}
export function isBrowserCall(args) {
  const rawTab = typeof args?.browserTab === 'string' ? args.browserTab.trim() : '';
  return !!args&&(
    (rawTab !== '' && rawTab !== 'desktop')||
    isBrowserElementId(args.elementId)||
    isBrowserElementId(args.fromElementId)||
    isBrowserElementId(args.toElementId)||
    isBrowserElementId(args.containerElementId)
  );
}
export function isQuietCall(action,args={}) {
  const kind=byAction.get(action)?.quiet;
  if(isBrowserCall(args)||kind==='always')return true;
  if(action==='scroll_until'){
    if(!args||args.activate===true)return false;
    const containerId=typeof args.containerElementId==='string'?args.containerElementId.trim():'';
    return containerId!==''&&isQuietCall('scroll',{...args,elementId:containerId});
  }
  if(action==='batch'){
    if(!args||typeof args!=='object')return true;
    const modeCount=['steps','testCase','experience','recipe'].filter(k=>args[k]!==undefined).length;
    // Missing or mutually-exclusive invalid batch arguments fail validation without touching the desktop.
    if(modeCount!==1)return true;
    // Local experience notes, browser recipes, and workflow definitions never touch the foreground screen directly
    // (testCase run acquires foreground takeover per desktop step inside server.mjs only when needed).
    if(args.experience!==undefined||args.recipe!==undefined||args.testCase!==undefined)return true;
    if(!Array.isArray(args.steps)||args.steps.length===0)return true;
    if(args.activate===true)return false;
    const sharedTab=typeof args.browserTab==='string'&&args.browserTab.trim()&&args.browserTab.trim()!=='desktop'
      ? args.browserTab.trim()
      : '';
    return args.steps.every(step=>{
      if(!step||typeof step!=='object')return true;
      const stepAction=String(step.action??'').trim();
      if(!stepAction||stepAction==='wait'||stepAction==='expect')return true;
      if(stepAction==='backtrack'||stepAction==='bridge_wait_dialog')return false;
      const stepArgs={
        ...(sharedTab?{browserTab:sharedTab}:{}),
        ...(step.arguments&&typeof step.arguments==='object'?step.arguments:{}),
      };
      if(stepAction==='scroll_until'){
        if(stepArgs.containerElementId===undefined&&typeof step.containerElementId==='string'&&step.containerElementId.trim()){
          stepArgs.containerElementId=step.containerElementId.trim();
        }
        return isQuietCall('scroll_until',stepArgs);
      }
      const stepTarget=(step.target&&typeof step.target==='object'&&!Array.isArray(step.target))
        ? step.target
        : (stepArgs.target&&typeof stepArgs.target==='object'&&!Array.isArray(stepArgs.target)?stepArgs.target:null);
      if(stepTarget&&stepArgs.elementId===undefined&&stepArgs.x===undefined&&stepArgs.y===undefined){
        const tKeys=Object.keys(stepTarget);
        const onlyDirectIdKey=(tKeys.length===1&&(tKeys[0]==='elementId'||tKeys[0]==='id'))
          ||(tKeys.length===2&&tKeys.includes('elementId')&&tKeys.includes('id')&&stepTarget.elementId===stepTarget.id);
        const directTargetId=onlyDirectIdKey&&typeof (stepTarget.elementId??stepTarget.id)==='string'
          ? String(stepTarget.elementId??stepTarget.id).trim()
          : '';
        stepArgs.elementId=directTargetId||'__target__';
      }
      return isQuietCall(stepAction,stepArgs);
    });
  }
  if(!args||args.activate===true)return false;
  if(kind==='launch')return !String(args.arguments??'').trim()&&!/\.lnk$/i.test(args.target??'');
  if(kind==='read')return true;
  if((['click','double_click','keypress'].includes(action)&&args.dispatch==='background')||(action==='type_text'&&args.method==='background'))return true;
  if(action==='type_text')return (args.method??'auto')==='auto'&&args.focusMode!=='main';
  if(action==='set_value'&&(args.format==='html'||(args.commit&&args.commit!=='none')))return false;
  if(args.elementId===undefined||args.elementId===null)return false;
  if(BACKGROUND_FIRST.has(action))return true;
  return action==='click'&&(args.clickCount??1)===1&&(args.dispatch??'auto')==='auto'&&(args.button??'left')==='left'&&!(Array.isArray(args.modifiers)&&args.modifiers.length);
}
export function toolAnnotations(name) {
  const tool=byAction.get(String(name).replace(/^windows_computer_use_/,''));
  if(!tool)throw Error('Tool missing from catalog: '+name);
  return {
    readOnlyHint:tool.readOnly===true,
    destructiveHint:!tool.readOnly&&!tool.management,
    idempotentHint:tool.readOnly===true||tool.management===true,
    openWorldHint:tool.management!==true
  };
}
