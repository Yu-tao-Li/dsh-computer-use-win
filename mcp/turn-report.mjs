// Midscene-style single-file offline HTML turn report generator and loopback HTTP API.
// Hard security guarantees:
// 1. Strict zero-script, zero-network CSP:
//    default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'
// 2. Zero <script> tags, zero inline event handlers, zero external http(s) assets.
// 3. Only .png/.jpg/.jpeg/.webp files strictly inside allowedImageDirs (verified
//    via lstatSync non-symlink + realpathSync containment + binary magic bytes)
//    may be embedded as data: URIs.
// 4. Complete HTML/attribute escaping and mandatory secret/credential/path redaction.
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { describeArgs, makeRedactor } from './diagnostics.mjs';
import { isTrustedLocalExperienceRequest } from './experience-learner.mjs';
import { exactKeys, readJsonBody } from './shared-utils.mjs';

export const TURN_REPORT_ROUTE = '/dsh-computer-use-win/api/turn-report';
export const REPORT_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

const ALLOWED_IMAGE_MIMES = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
});
const DEFAULT_MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_IMAGE_BYTES = 24 * 1024 * 1024;
const DEFAULT_MAX_BODY_BYTES = 512 * 1024;
const TERMINAL_TAGS = Object.freeze(['observed', 'sent', 'unconfirmed', 'blocked', 'privacy']);
const LANE_TAGS = Object.freeze(['browser', 'desktop', 'bridge']);
const VALID_V7_OUTCOMES = new Set(['confirmed', 'unconfirmed', 'pending', 'rejected']);
const BROWSER_V7_BACKENDS = new Set(['cdp', 'extension_020', 'extension_012', 'bidi']);
const DESKTOP_V7_BACKENDS = new Set(['uia', 'uia_background', 'win32', 'vision', 'hidden_desktop', 'desktop_vm']);
const ARTIFACT_ID_RE = /^[A-Za-z0-9._-]{1,32}$/;
const ARTIFACT_REF_RE = /\$artifact:[A-Za-z0-9._-]+/;
const REPORT_FILE_NAME_RE = /^wincu-report-[0-9]{8}-[0-9]{6}(?:-\d+)?\.html$/;
const ALLOWED_POST_KEYS = Object.freeze([
  'op',
  'fileName',
  'sessionId',
  'turnId',
  'turn',
  'format',
  'locale',
  'calls',
  'steps',
  'title',
  'startedAt',
  'endedAt',
  'openAfterSave',
  'redactMode',
  'saveToDisk',
  'dirtyEdits',
  'dirtyEditLedger',
  'workingAnchor',
  'workingAnchorSummary',
  'anchor',
  'telemetry',
  'compaction',
  'causalSummary',
  'causalBehaviors',
  'causalLines',
  'compactedScreenshots',
  'compactedImageCount',
  'readImageCompactedCount',
  'batchContinuation',
  'pendingSafetyChecks',
  'validationErrors',
  'blockingOverlay',
]);

const JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g;
const AUTH_SCHEME_RE = /\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi;
const COOKIE_PAIR_RE = /\b(?:Cookie|Set-Cookie)\s*[:=]\s*[^\r\n<>"']+/gi;
const SENSITIVE_KV_RE = /(["']?\b(?:password|passwd|pwd|secret|token|access_token|refresh_token|id_token|api[_-]?key|apikey|session_id|sid|cookie|jwt|otp|csrf[_-]?token|xsrf[_-]?token|authorization)\b["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s&;,<>]+)/gi;
const URL_WITH_CREDS_OR_QUERY_RE = /\b((?:https?|wss?):\/\/)(?:[^/\s:@"'<>]+(?::[^/\s@"'<>]*)?@)?([A-Za-z0-9.-]+(?::\d{1,5})?)([^\s"'<>]*)/gi;
const DANGEROUS_SCHEME_RE = /\b(?:javascript|vbscript|data)\s*:/gi;
const EXTRA_KEY_PREFIX_RE = /\b(?:sk-[A-Za-z0-9_-]{12,}|(?:AKIA|ASIA)[0-9A-Z]{16}|(?:gh[pousr]_|github_pat_|npm_)[A-Za-z0-9_]{12,})\b/g;
const PEM_PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi;
const PEM_PRIVATE_KEY_PARTIAL_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\r\n]+[A-Za-z0-9+/=\s]{8,})*/gi;
const POSIX_USER_PATH_RE = /(?<![A-Za-z0-9])(?:\/(?:Users|home|mnt\/[a-z])\/[^\s"'<>]+|~\/[^\s"'<>]+)/gi;
const UNICODE_BIDI_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const SOURCE_LANE_RE = /^[A-Za-z0-9._-]{1,32}$/;
const GENERIC_DIR_SEGMENTS = new Set(['users', 'home', 'mnt', 'root', 'tmp', 'temp']);

const REPORT_STRINGS = Object.freeze({
  zh: Object.freeze({
    htmlLang: 'zh-CN',
    kvSep: '：',
    defaultTitle: 'DSH 电脑操作回合报告',
    sessionLabel: '会话',
    turnLabel: '回合',
    generatedLabel: '生成时间 (UTC)',
    stepsCount: (n, dur) => `共 ${n} 步 · 总耗时 ${dur}`,
    droppedStepsNote: (n) => `已截断超限 ${n} 步`,
    embeddedShots: (n, skipped = 0) => skipped > 0 ? `内嵌截图 ${n} 张（另有 ${skipped} 张未内嵌）` : `内嵌截图 ${n} 张`,
    offlineBadge: '离线只读 · 零外链 · 已脱敏',
    themeLightLabel: '浅色视图',
    themeDarkLabel: '深色视图',
    jumpFirstAnomaly: (stepNo) => `直达首个异常步 (#${stepNo})`,
    filterStatusAria: '按终态筛选',
    filterLaneAria: '按执行通道筛选',
    filterAll: (n) => `全部 (${n})`,
    laneAll: (n) => `全部通道 (${n})`,
    laneBridgeTitle: '包含涉及文件交接、系统弹窗或隐私幕布的步骤（可与浏览器/桌面重叠）',
    filterActiveNote: '已启用筛选，部分步骤已隐藏（点击锚点仍会直达目标步）。',
    filterResetStatus: '重置状态筛选',
    filterResetLane: '重置通道筛选',
    filterEmptyTitle: '当前筛选条件下没有匹配的步骤。',
    filterEmptyHint: '请点击上方或下方按钮重置状态与通道筛选查看全部步骤。',
    laneNames: Object.freeze({
      browser: '浏览器',
      desktop: '桌面',
      bridge: '跨端交接',
    }),
    statusLabels: Object.freeze({
      confirmed: '已确认',
      observed: '已观测确认',
      pending: '待确认结果',
      sent: '已发送待验',
      unconfirmed: '未确认',
      rejected: '已拦截',
      blocked: '已阻断',
      privacy: '隐私保护',
    }),
    filterStatusLabels: Object.freeze({
      observed: '已确认',
      sent: '已发送待验',
      unconfirmed: '未确认',
      blocked: '已阻断',
      privacy: '隐私保护',
    }),
    artifactStripTitle: '传递的文件',
    artifactVerified: '文件已核验',
    artifactExecRisk: '可执行风险',
    artifactStepRef: (n) => `步骤 #${n}`,
    dirtyStripTitle: '未保存的更改',
    dirtyStripNote: '以下窗口存在未保存的更改，请先确认保存或放弃后再关闭。',
    dirtyEditsCount: (n) => `${n} 处未保存更改`,
    dirtyUnsavedTag: '未保存',
    timelineTitle: '步骤时间线',
    emptyTree: '暂无步骤记录',
    emptyBody: '本回合没有可展示的操作步骤。',
    privacyStepLabel: '隐私幕布',
    privacyPlaceholder: '🔒 隐私幕布已启用（人工接管或敏感输入期间未采集截图、控件与页面内容）',
    kvOrigin: '目标源',
    kvPageTitle: '页面标题',
    kvWindow: '桌面窗口',
    kvProcess: '应用进程',
    kvElement: '目标控件',
    kvOsDialog: '系统弹窗',
    kvArtifacts: '已核验文件',
    kvDirtyEdits: '未保存的更改',
    kvSecurity: '安全净化',
    kvSecurityText: (n) => `已净化 ${n} 处不可见字符`,
    kvChanges: '变化摘要',
    kvCausal: '因果摘要',
    kvPrecondition: '前置条件',
    kvPendingSafetyChecks: '待确认安全检查',
    kvValidationErrors: '表单校验错误',
    kvBlockingOverlay: '遮挡浮层',
    kvBatchContinuation: '批处理续跑',
    kvStatusNote: '状态说明',
    causalStripTitle: '因果行为摘要',
    telemetryAria: '回合遥测摘要',
    workingAnchorLabel: '工作上下文',
    readImageCompacted: (n) => `read_image 已压缩截图 ${n} 张`,
    readImageCompactedStepBadge: (n) => n > 1 ? `read_image 已压缩 (${n})` : 'read_image 已压缩',
    pendingSafetyChecksBadge: (n) => n > 1 ? `待安全确认 (${n})` : '待安全确认',
    validationErrorsBadge: (n) => n > 1 ? `校验错误 (${n})` : '校验错误',
    blockingOverlayBadge: (label) => label ? `遮挡浮层 · ${label}` : '遮挡浮层',
    batchContinuationBadge: (rem) => rem > 0 ? `批处理续跑（余 ${rem} 步）` : '批处理续跑',
    batchContinuationStripLabel: '批处理续跑',
    preconditionSkipBadge: (skipped) => skipped
      ? '条件已满足，已跳过'
      : '条件满足时跳过',
    benignSentNote: '操作已发送，结果待确认（非报错）。',
    kvError: '错误/拦截',
    argsSummary: '脱敏参数摘要',
    shotSkippedReasons: Object.freeze({
      total_size_limit: '超出总大小上限',
      exceeds_max_bytes: '单张截图超限',
      outside_allowed_dirs: '路径不在允许目录内',
      disallowed_extension: '不支持的文件类型',
      invalid_magic_bytes: '图片文件头校验未通过',
      symlink_or_non_file: '符号链接或非普通文件',
      not_found: '截图文件已不存在',
      no_allowed_dirs: '未配置允许截图目录',
      no_valid_allowed_dirs: '允许截图目录不可用',
    }),
    shotSkipped: (reason, human) => human
      ? `截图未内嵌（${human}：${reason}）`
      : `截图未内嵌（安全策略：${reason}）`,
    shotAlt: (n) => `第 ${n} 步截图`,
  }),
  en: Object.freeze({
    htmlLang: 'en',
    kvSep: ': ',
    defaultTitle: 'DSH Computer Use Turn Report',
    sessionLabel: 'Session',
    turnLabel: 'Turn',
    generatedLabel: 'Generated (UTC)',
    stepsCount: (n, dur) => `${n} steps · Total ${dur}`,
    droppedStepsNote: (n) => `${n} steps omitted (cap)`,
    embeddedShots: (n, skipped = 0) => skipped > 0 ? `${n} embedded screenshots (${skipped} omitted)` : `${n} embedded screenshots`,
    offlineBadge: 'Offline Read-Only · Zero Network · Redacted',
    themeLightLabel: 'Light view',
    themeDarkLabel: 'Dark view',
    jumpFirstAnomaly: (stepNo) => `Jump to first issue (#${stepNo})`,
    filterStatusAria: 'Filter by terminal status',
    filterLaneAria: 'Filter by execution lane',
    filterAll: (n) => `All (${n})`,
    laneAll: (n) => `All Lanes (${n})`,
    laneBridgeTitle: 'Includes file handoff, OS dialog, or privacy curtain steps (may overlap with Browser/Desktop)',
    filterActiveNote: 'Filter active — some steps are hidden (direct step anchors still reveal their target).',
    filterResetStatus: 'Reset status',
    filterResetLane: 'Reset lane',
    filterEmptyTitle: 'No steps match the active filters.',
    filterEmptyHint: 'Reset status or lane filters to view all recorded steps.',
    laneNames: Object.freeze({
      browser: 'Browser',
      desktop: 'Desktop',
      bridge: 'Cross-Lane Handoff',
    }),
    statusLabels: Object.freeze({
      confirmed: 'Confirmed',
      observed: 'Observed',
      pending: 'Pending',
      sent: 'Sent',
      unconfirmed: 'Unconfirmed',
      rejected: 'Rejected',
      blocked: 'Blocked',
      privacy: 'Privacy Curtain',
    }),
    filterStatusLabels: Object.freeze({
      observed: 'Confirmed',
      sent: 'Sent',
      unconfirmed: 'Unconfirmed',
      blocked: 'Blocked',
      privacy: 'Privacy Curtain',
    }),
    artifactStripTitle: 'Transferred files',
    artifactVerified: 'File verified',
    artifactExecRisk: 'Executable Risk',
    artifactStepRef: (n) => `Step #${n}`,
    dirtyStripTitle: 'Unsaved changes',
    dirtyStripNote: 'The following windows had unsaved changes during this turn. Save or discard them before closing.',
    dirtyEditsCount: (n) => `${n} unsaved change(s)`,
    dirtyUnsavedTag: 'Unsaved',
    timelineTitle: 'Step Timeline',
    emptyTree: 'No steps recorded',
    emptyBody: 'No displayable steps in this turn.',
    privacyStepLabel: 'Privacy Curtain',
    privacyPlaceholder: '🔒 Privacy Curtain Active (No screenshots, controls, or page content captured during human handoff)',
    kvOrigin: 'Origin',
    kvPageTitle: 'Page Title',
    kvWindow: 'Desktop Window',
    kvProcess: 'Application',
    kvElement: 'Target Control',
    kvOsDialog: 'OS Dialog',
    kvArtifacts: 'Verified files',
    kvDirtyEdits: 'Unsaved changes',
    kvSecurity: 'Sanitization',
    kvSecurityText: (n) => `Sanitized ${n} invisible characters`,
    kvChanges: 'Changes',
    kvCausal: 'Causal Summary',
    kvPrecondition: 'Precondition',
    kvPendingSafetyChecks: 'Pending Safety Checks',
    kvValidationErrors: 'Validation Errors',
    kvBlockingOverlay: 'Blocking Overlay',
    kvBatchContinuation: 'Batch Continuation',
    kvStatusNote: 'Status Note',
    causalStripTitle: 'Causal Behavior Summary',
    telemetryAria: 'Turn Telemetry Summary',
    workingAnchorLabel: 'Working context',
    readImageCompacted: (n) => `read_image compacted screenshots: ${n}`,
    readImageCompactedStepBadge: (n) => n > 1 ? `read_image compacted (${n})` : 'read_image compacted',
    pendingSafetyChecksBadge: (n) => n > 1 ? `Safety Check (${n})` : 'Safety Check',
    validationErrorsBadge: (n) => n > 1 ? `Validation Errors (${n})` : 'Validation Error',
    blockingOverlayBadge: (label) => label ? `Blocking Overlay · ${label}` : 'Blocking Overlay',
    batchContinuationBadge: (rem) => rem > 0 ? `Batch Continuation (${rem} left)` : 'Batch Continuation',
    batchContinuationStripLabel: 'Batch Continuation',
    preconditionSkipBadge: (skipped) => skipped
      ? 'Condition met, step skipped'
      : 'Skip if condition met',
    benignSentNote: 'Action sent, result unconfirmed (not an error).',
    kvError: 'Error / Blocked',
    argsSummary: 'Redacted Arguments',
    shotSkippedReasons: Object.freeze({
      total_size_limit: 'total size budget reached',
      exceeds_max_bytes: 'single image exceeds cap',
      outside_allowed_dirs: 'outside allowed directories',
      disallowed_extension: 'unsupported file extension',
      invalid_magic_bytes: 'image header check failed',
      symlink_or_non_file: 'symlink or non-file rejected',
      not_found: 'file not found',
      no_allowed_dirs: 'no allowed directories configured',
      no_valid_allowed_dirs: 'allowed directory unavailable',
    }),
    shotSkipped: (reason, human) => human
      ? `Screenshot omitted (${human}: ${reason})`
      : `Screenshot omitted (policy: ${reason})`,
    shotAlt: (n) => `Step ${n} screenshot`,
  }),
});

const REPORT_ERROR_HINTS = Object.freeze({
  BROWSER_LOOP_CIRCUIT_BREAKER: {
    tag: 'loop_detected',
    zh: '连续操作同一页面位置无变化，已自动熔断防止死循环。请检查弹窗或页面状态后再继续。',
    en: 'Repeated page actions had no effect; circuit breaker stopped the loop. Check popups or page state first.',
  },
  DESKTOP_LOOP_CIRCUIT_BREAKER: {
    tag: 'loop_detected',
    zh: '连续桌面操作无可见进展，已自动熔断。请核对目标窗口状态或调整路径。',
    en: 'Repeated desktop actions made no progress; circuit breaker stopped the loop.',
  },
  CROSS_LANE_LOOP_CIRCUIT_BREAKER: {
    tag: 'loop_detected',
    zh: '桌面与浏览器反复切换未见进展，已自动熔断。请核对当前窗口与标签页状态。',
    en: 'Browser and desktop alternated without progress; circuit breaker paused safely.',
  },
  WCU_TAINT_ESCALATION_APPROVAL: {
    tag: 'approval_required',
    zh: '检测到外部网页或应用内容影响敏感写入操作，本次操作未执行，需要明确确认后继续。',
    en: 'External web or app content reached a sensitive write action; it was not executed and requires explicit confirmation.',
  },
  BACKTRACK_IRREVERSIBLE_BARRIER: {
    tag: 'safety_barrier',
    zh: '遇到不可逆操作，无法自动回退。请人工核对当前结果后再决定下一步。',
    en: 'Cannot auto-backtrack across an irreversible action; inspect state before proceeding.',
  },
  BACKTRACK_LIMIT_EXCEEDED: {
    tag: 'safety_barrier',
    zh: '请求的自动回退步数超过安全上限（最多 5 步）。请分步确认或手动恢复。',
    en: 'Requested backtrack exceeded the 5-step safety limit.',
  },
  TRANSITION_MISMATCH: {
    tag: 'state_mismatch',
    zh: '操作后页面或窗口状态与预期不一致。请先只读核查当前界面状态。',
    en: 'Post-action state did not match the expected transition; inspect read-only first.',
  },
  WCU_ELEVATED_WINDOW_UIPI: {
    tag: 'permission_boundary',
    zh: '目标窗口以管理员权限运行，Windows 安全隔离阻止普通权限操控。',
    en: 'Windows blocked input because the target app is running as administrator.',
  },
  ELEVATED_TARGET_DENIED: {
    tag: 'permission_boundary',
    zh: '目标窗口以管理员权限运行，Windows 安全隔离阻止普通权限操控。',
    en: 'Windows blocked input because the target app is running as administrator.',
  },
  HIGH_RISK_CLASS_A: {
    tag: 'approval_required',
    zh: '命中高敏感或密码类操作，已安全拦截且未发送输入。',
    en: 'High-sensitivity or password action was blocked before dispatch.',
  },
  DESKTOP_PASSWORD_FIELD_BLOCKED: {
    tag: 'approval_required',
    zh: '检测到桌面密码输入框，已安全拦截且未写入内容。',
    en: 'Desktop password field was blocked safely before input.',
  },
  WCU_TARGET_MODAL_BLOCKED: {
    tag: 'target_obstructed',
    zh: '目标窗口被前景模态弹窗阻塞，请先处理弹窗。',
    en: 'A foreground modal dialog blocked the target window.',
  },
  BROWSER_ELEMENT_COVERED: {
    tag: 'target_obstructed',
    zh: '目标控件被浮层或弹窗遮挡，未误点其他位置。',
    en: 'Target element was covered by an overlay; no stray click sent.',
  },
  POINT_COVERED: {
    tag: 'target_obstructed',
    zh: '目标坐标被其他窗口遮挡，已安全取消点击。',
    en: 'Target coordinates were covered by another window.',
  },
  BROWSER_OS_DIALOG_OPEN: {
    tag: 'os_dialog',
    zh: '浏览器打开了系统文件/打印对话框，需要人工处理后继续。',
    en: 'A native browser OS dialog is open and needs user attention.',
  },
  BROWSER_TIMEOUT: {
    tag: 'timeout',
    zh: '浏览器页面或命令响应超时，请确认页面加载正常后重试。',
    en: 'Browser page or command timed out; verify page responsiveness and retry.',
  },
  BROWSER_DISCONNECTED: {
    tag: 'connection_lost',
    zh: '浏览器连接已断开，请检查浏览器窗口或扩展连接状态。',
    en: 'Browser connection was lost; check browser window or extension status.',
  },
  WCU_ARTIFACT_TOCTOU_CHANGED: {
    tag: 'artifact_integrity',
    zh: '传递文件在核验后发生了变更，已拦截使用以防误传错误文件。',
    en: 'Transferred file changed on disk after verification; blocked for integrity.',
  },
  WCU_ARTIFACT_AMBIGUOUS: {
    tag: 'artifact_integrity',
    zh: '检测到多个候选传递文件，无法唯一确定目标文件。',
    en: 'Multiple candidate transferred files matched ambiguously.',
  },
  WCU_TARGET_DRIFTED_BEFORE_COMMIT: {
    tag: 'stale_state',
    zh: '提交前目标控件位置或状态已漂移，已中止提交避免误操作。',
    en: 'Target control drifted before commit; aborted safely.',
  },
  SET_VALUE_UNSAFE_SELECT_ALL: {
    tag: 'safety_barrier',
    zh: '输入前未能安全锁定目标输入框，已取消全选覆写防止清空别处内容。',
    en: 'Could not verify target input focus; canceled select-all overwrite safely.',
  },
  WORKFLOW_STEP_UNCONFIRMED: {
    tag: 'state_mismatch',
    zh: '工作流步骤结果未获确认，已暂停后续步骤以防级联错误。',
    en: 'Workflow step result remained unconfirmed; paused to prevent cascading errors.',
  },
  WORKFLOW_ARTIFACT_AMBIGUOUS: {
    tag: 'artifact_integrity',
    zh: '工作流产物绑定存在多标签页歧义，已按安全策略中止。',
    en: 'Workflow artifact binding was ambiguous across tabs; stopped fail-closed.',
  },
  TAB_APPROVAL_REQUIRED: {
    tag: 'approval_required',
    zh: '该浏览器标签页尚未授权给插件操作。请切换到该标签页，点击扩展图标中的“允许操作此标签页”后重试。',
    en: 'This browser tab has not been approved yet. Open the extension popup on that tab and click "Allow this tab", then retry.',
  },
  TAB_READ_ONLY_BORROW: {
    tag: 'permission_boundary',
    zh: '该标签页当前仅授予只读查看权限，不允许点击或输入。',
    en: 'This tab was borrowed in read-only mode; interactive clicks and input are blocked.',
  },
  POLICY_STRICT_SINGLE_TAB: {
    tag: 'policy_limit',
    zh: '当前处于严格单标签页策略，不允许操作其他标签页。',
    en: 'Strict single-tab policy prevented acting on another tab.',
  },
  BROWSER_TAB_NOT_FOUND: {
    tag: 'tab_unavailable',
    zh: '目标浏览器标签页不存在或已被关闭，请刷新标签页列表后重试。',
    en: 'Target browser tab was not found or has already closed.',
  },
  BROWSER_TAB_CLOSED: {
    tag: 'tab_unavailable',
    zh: '目标浏览器标签页已关闭，无法继续执行操作。',
    en: 'Target browser tab is closed.',
  },
  PLAN_REQUIRED: {
    tag: 'plan_required',
    zh: '当前设置要求回合首步附带任务计划，模型补充计划后会自动重试。',
    en: 'Settings require a task plan on the first computer-use call; the model will retry with a plan.',
  },
  NO_OBSERVED_EFFECT: {
    tag: 'no_effect',
    zh: '操作已派发，但页面未观测到可见变化。请检查页面是否卡住、被弹窗遮挡或需要二次确认。',
    en: 'Action was dispatched, but no visible page change was observed. Check for overlays or missing focus.',
  },
  INVALID_ARGUMENTS: {
    tag: 'invalid_arguments',
    zh: '调用参数不符合工具要求（例如缺少必填字段或同时传入了互斥参数），未执行任何操作。',
    en: 'Tool arguments were invalid or mutually exclusive; no action was executed.',
  },
  BATCH_TARGET_UNAVAILABLE: {
    tag: 'target_unavailable',
    zh: '批处理步骤的目标控件已失效、关闭或不可访问，已安全停止后续步骤。',
    en: 'Batch target control became unavailable or closed; remaining steps stopped safely.',
  },
  BATCH_TARGET_NOT_FOUND: {
    tag: 'target_missing',
    zh: '批处理未在当前界面找到匹配的目标控件，已中止后续步骤。',
    en: 'Batch step could not find the matching target control; remaining steps stopped.',
  },
  BATCH_TARGET_AMBIGUOUS: {
    tag: 'ambiguous_target',
    zh: '批处理匹配到多个相似控件，无法唯一确定目标，已安全停止。',
    en: 'Batch step matched multiple candidate controls ambiguously; stopped safely.',
  },
  BATCH_TARGET_CHANGED: {
    tag: 'stale_state',
    zh: '批处理执行期间目标控件或界面发生了变化，已停止防止误操作。',
    en: 'Target control changed during batch execution; stopped to avoid unintended input.',
  },
  BATCH_TARGET_CLOSED: {
    tag: 'target_unavailable',
    zh: '目标窗口或标签页在批处理执行过程中已关闭。',
    en: 'Target window or tab closed during batch execution.',
  },
  BATCH_EXPECTATION_FAILED: {
    tag: 'state_mismatch',
    zh: '批处理内嵌断言未满足预期条件，已按安全策略中止后续步骤。',
    en: 'Inline batch expectation did not match; remaining steps stopped fail-closed.',
  },
  BATCH_SCROLL_UNTIL_NOT_FOUND: {
    tag: 'target_missing',
    zh: '连续滚动到底后仍未找到目标内容，已停止滚动。',
    en: 'Reached scroll limit without finding the requested target.',
  },
  BATCH_DEADLINE_EXCEEDED: {
    tag: 'timeout',
    zh: '批处理整体耗时超出时间预算，已停止剩余步骤。',
    en: 'Batch execution exceeded its time budget; remaining steps stopped.',
  },
  BATCH_MODAL_POPUP: {
    tag: 'target_obstructed',
    zh: '批处理执行过程中弹出模态对话框，已自动暂停等待处理。',
    en: 'A modal popup appeared during batch execution; paused safely.',
  },
  BATCH_NEW_WINDOW: {
    tag: 'state_mismatch',
    zh: '批处理执行期间打开了新窗口，已自动停止以便重新确认目标。',
    en: 'A new window opened during batch execution; stopped to re-verify target.',
  },
  BATCH_WINDOW_CHANGED: {
    tag: 'state_mismatch',
    zh: '批处理执行期间活动窗口发生切换，已安全中止后续步骤。',
    en: 'Active window changed during batch execution; stopped safely.',
  },
  BATCH_PAGE_CHANGED: {
    tag: 'state_mismatch',
    zh: '批处理执行期间网页发生了跳转或重载，已安全中止后续步骤。',
    en: 'Web page navigated or reloaded during batch execution; stopped safely.',
  },
  E_FAIL: {
    tag: 'com_error',
    zh: 'Windows 界面自动化底层接口调用失败（COM E_FAIL），目标控件可能正忙、已销毁或不支持此操作；刷新界面后重试即可。',
    en: 'Windows UI Automation COM call failed (E_FAIL); the control may be busy, closed, or unsupported. Refresh and retry.',
  },
  WCU_VISUAL_STALE: {
    tag: 'stale_state',
    zh: '点击前发现目标区域画面已变化，原有视觉坐标可能偏移，已中止点击防止误点。',
    en: 'Target visual region changed before click; aborted to avoid clicking a shifted target.',
  },
  BROWSER_DIALOG_OPEN: {
    tag: 'browser_dialog',
    zh: '网页弹出了浏览器提示框（alert / confirm / prompt），需先响应或关闭弹窗后再继续。',
    en: 'A browser JavaScript dialog (alert/confirm/prompt) is open and must be handled first.',
  },
  BROWSER_ELEMENT_STALE: {
    tag: 'stale_state',
    zh: '页面元素已重新渲染或被移除，旧的元素编号已过期，重新读取页面即可恢复。',
    en: 'Page element detached or re-rendered; re-observe the page for a fresh element ID.',
  },
  BROWSER_ELEMENT_NOT_VISIBLE: {
    tag: 'target_obstructed',
    zh: '目标网页元素当前不可见（可能折叠在面板内或在可视区外），需先滚动或展开后再操作。',
    en: 'Target web element is not visible; scroll it into view or expand its container first.',
  },
  BROWSER_ELEMENT_DISABLED: {
    tag: 'target_disabled',
    zh: '目标网页按钮或控件处于禁用状态，请先完成前置填写或勾选条件。',
    en: 'Target web control is disabled; complete prerequisite fields first.',
  },
  BROWSER_NOT_EDITABLE: {
    tag: 'target_disabled',
    zh: '目标网页元素不是可编辑输入框，无法直接写入文字。',
    en: 'Target element is not editable and cannot accept text input.',
  },
  BROWSER_NOT_FOCUSABLE: {
    tag: 'target_disabled',
    zh: '目标网页元素无法获取键盘焦点，无法直接发送输入。',
    en: 'Target element cannot receive keyboard focus.',
  },
  BROWSER_NO_FOCUSED_FIELD: {
    tag: 'focus_mismatch',
    zh: '当前网页没有处于聚焦状态的输入框，请先点击或指定目标输入控件。',
    en: 'No input field is currently focused on the page.',
  },
  BROWSER_FOCUS_MISMATCH: {
    tag: 'focus_mismatch',
    zh: '输入前焦点未落在预期控件上，已拦截避免误输入到其他位置。',
    en: 'Keyboard focus did not match the intended target; input was blocked safely.',
  },
  BROWSER_VIEWPORT_CHANGED: {
    tag: 'stale_state',
    zh: '网页视口尺寸或滚动位置已改变，原坐标失效，需重新截图定位。',
    en: 'Page viewport or scroll position shifted since capture; re-observe before acting.',
  },
  BROWSER_VIRTUAL_ROW_RECYCLED: {
    tag: 'stale_state',
    zh: '虚拟滚动列表已回收并复用了原行节点，请重新定位目标行后再操作。',
    en: 'Virtualized list row was recycled after scrolling; re-locate the row first.',
  },
  BROWSER_HIT_TEST_FAILED: {
    tag: 'target_obstructed',
    zh: '坐标命中检测未落到目标元素（可能被遮挡或移位），已安全取消点击。',
    en: 'Hit-test did not land on the target element; click canceled safely.',
  },
  BROWSER_LOCATE_PROBE_INCOMPLETE: {
    tag: 'probe_incomplete',
    zh: '定位探针未能完整读取所有同源子框架或全部候选项命中测试，已按安全策略中止以防误选目标。',
    en: 'Locate probe could not finish reading all eligible same-origin frames or candidate hit-tests; stopped fail-closed to avoid mis-targeting.',
  },
  BROWSER_ACTION_BLOCKED: {
    tag: 'policy_limit',
    zh: '该浏览器操作命中安全限制策略，已被拦截未执行。',
    en: 'Browser action was blocked by safety policy.',
  },
  BROWSER_VALUE_REJECTED: {
    tag: 'invalid_value',
    zh: '网页控件拒绝了填入的值（可能不符合格式校验或受只读限制）。',
    en: 'The web control rejected the value due to validation or read-only constraints.',
  },
  BROWSER_OPTION_NOT_FOUND: {
    tag: 'target_missing',
    zh: '下拉框中未找到指定选项，请核对可选列表名称后重试。',
    en: 'Requested dropdown option was not found.',
  },
  BROWSER_OPTION_AMBIGUOUS: {
    tag: 'ambiguous_target',
    zh: '下拉框匹配到多个相似选项，需提供更精确的选项名称或索引。',
    en: 'Multiple dropdown options matched ambiguously; specify an exact label or index.',
  },
  BROWSER_OPTION_DISABLED: {
    tag: 'target_disabled',
    zh: '匹配到的下拉选项处于禁用状态，无法选中。',
    en: 'Matched dropdown option is disabled and cannot be selected.',
  },
  BROWSER_OPTION_UNSUPPORTED: {
    tag: 'unsupported_action',
    zh: '该控件不是标准下拉选择框，不支持按选项匹配方式设置。',
    en: 'Target control does not support dropdown option matching.',
  },
  BROWSER_EXTENSION_UPGRADE_REQUIRED: {
    tag: 'upgrade_required',
    zh: '浏览器扩展版本过旧，请升级至 0.2.0 或以上版本后重新连接。',
    en: 'Browser extension version is too old; upgrade to 0.2.0 or later.',
  },
  BROWSER_LANE_UNAVAILABLE: {
    tag: 'connection_lost',
    zh: '浏览器操控暂不可用，请确认浏览器窗口已打开或扩展连接正常。',
    en: 'Browser control is unavailable; check the browser window or extension connection.',
  },
  BROWSER_SCRIPT_FAILED: {
    tag: 'script_error',
    zh: '页面辅助脚本执行失败（可能受页面安全策略或页面跳转中断影响）。',
    en: 'In-page helper script failed (possibly due to page CSP or navigation).',
  },
  BROWSER_BIDI_UNSUPPORTED: {
    tag: 'unsupported_backend',
    zh: '当前 Firefox BiDi 通道不支持此操作，可改用其他操作方式或人工接管。',
    en: 'This operation is not supported by the Firefox BiDi backend.',
  },
  BROWSER_RECIPE_UNSUPPORTED_BACKEND: {
    tag: 'unsupported_backend',
    zh: '当前浏览器后端不支持运行该站点配方。',
    en: 'The active browser backend does not support this site recipe.',
  },
  CLIPBOARD_LEASE_LOST: {
    tag: 'clipboard_conflict',
    zh: '粘贴输入期间剪贴板被其他程序抢占，已中止输入防止错贴无关内容。',
    en: 'Clipboard ownership changed during paste; input aborted to prevent pasting wrong content.',
  },
  WCU_BACKEND_TIMEOUT: {
    tag: 'timeout',
    zh: 'Windows 桌面自动化后端响应超时，未能确认操作结果，请先只读刷新窗口状态。',
    en: 'Windows desktop automation backend timed out; inspect window state read-only first.',
  },
  WCU_TARGET_UNRESPONSIVE: {
    tag: 'target_unresponsive',
    zh: '目标桌面窗口当前卡死无响应，已拦截输入避免堆积操作；请等待恢复或重启该软件。',
    en: 'Target desktop window is unresponsive (hung); no input was sent.',
  },
  WCU_SECURE_DESKTOP_BLOCKED: {
    tag: 'permission_boundary',
    zh: '系统正处于锁屏界面或 UAC 权限确认安全桌面，无法自动读取或输入，需人工解锁确认。',
    en: 'Windows lock screen or UAC secure desktop is active; manual unlock/confirmation required.',
  },
  WCU_HYPERV_DESKTOP_LOCKED: {
    tag: 'permission_boundary',
    zh: '虚拟机客机桌面已锁屏，无法截屏或发送输入，请先在虚拟机窗口中解锁登录。',
    en: 'VM guest desktop is locked; unlock and sign in inside the VM window first.',
  },
  WCU_WINDOW_ON_OTHER_VIRTUAL_DESKTOP: {
    tag: 'target_obstructed',
    zh: '目标窗口位于其他 Windows 虚拟桌面，无法在当前桌面直接操控。',
    en: 'Target window is on another Windows virtual desktop.',
  },
  WCU_APPROVAL_REQUIRED: {
    tag: 'approval_required',
    zh: '该敏感操作需要你明确批准后才能继续执行。',
    en: 'Explicit user approval is required before executing this action.',
  },
  WCU_POLICY_DENIED: {
    tag: 'policy_limit',
    zh: '该操作被安全策略拒绝执行。',
    en: 'Action was denied by safety policy.',
  },
  WCU_BROWSER_DISABLED: {
    tag: 'policy_limit',
    zh: '浏览器操控开关已在插件设置中关闭。',
    en: 'Browser control is disabled in plugin settings.',
  },
  WCU_PRIVACY_CURTAIN_ACTIVE: {
    tag: 'privacy_curtain',
    zh: '隐私幕布保护生效中，人工接管期间暂停截屏与界面操作。',
    en: 'Privacy curtain is active; capture and automation are paused during human handoff.',
  },
  PRIVACY_CURTAIN_ACTIVE: {
    tag: 'privacy_curtain',
    zh: '隐私幕布保护生效中，人工接管期间暂停截屏与界面操作。',
    en: 'Privacy curtain is active; capture and automation are paused during human handoff.',
  },
  WCU_USER_FULLSCREEN: {
    tag: 'user_busy',
    zh: '检测到全屏应用正在运行，少打扰模式下已主动避让，未打断当前画面。',
    en: 'A fullscreen app is active; low-disruption mode deferred input to avoid interrupting you.',
  },
  WCU_USER_INPUT_HELD: {
    tag: 'user_busy',
    zh: '检测到你正在使用鼠标或键盘，已主动避让等待操作空闲。',
    en: 'Active user mouse/keyboard input detected; automation deferred safely.',
  },
  WCU_USER_COMPOSING: {
    tag: 'user_busy',
    zh: '检测到你正在输入法拼写未上屏，少打扰模式下已停步等待，未强行切走前台。',
    en: 'Uncommitted IME composition detected; low-disruption mode deferred without stealing focus.',
  },
  WCU_USER_BUSY: {
    tag: 'user_busy',
    zh: '检测到你正在连续打字，少打扰模式下已避让等待停顿，未打断当前输入。',
    en: 'Continuous user typing detected; low-disruption mode deferred without interrupting you.',
  },
  WCU_USER_STATE_UNAVAILABLE: {
    tag: 'user_busy',
    zh: '暂时无法核对当前键鼠占用状态，少打扰模式下已暂停借用前台，未发送输入。',
    en: 'Could not read current desktop input state; low-disruption mode deferred without borrowing foreground.',
  },
  WCU_USER_SWITCHED_WINDOW: {
    tag: 'user_busy',
    zh: '检测到你已切换到其他窗口，少打扰模式下已停下后续前台步骤，未把原窗口拉回。',
    en: 'You switched to another window; low-disruption mode stopped the remaining foreground steps without reclaiming focus.',
  },
  WCU_TARGET_MINIMIZED: {
    tag: 'target_minimized',
    zh: '目标窗口当前处于最小化状态，少打扰模式下已保持最小化且未发送输入；仅在确需前台操作时显式恢复并重读。',
    en: 'The target window is minimized; low-disruption mode kept it minimized without sending input. Restore and re-read it only if foreground input is needed.',
  },
  INPUT_TARGET_LOST: {
    tag: 'target_lost',
    zh: '原目标窗口已关闭或隐藏，已拦下无目标输入，未误发到当前前台窗口。',
    en: 'The previously bound target window is no longer open or visible; untargeted input was stopped instead of sent to the foreground window.',
  },
  WCU_ARTIFACT_EXECUTABLE_FORBIDDEN: {
    tag: 'artifact_integrity',
    zh: '安全策略禁止传递或自动执行可执行程序文件。',
    en: 'Executable files are forbidden in file transfers.',
  },
  WCU_ARTIFACT_NOT_FOUND: {
    tag: 'artifact_integrity',
    zh: '引用的传递文件已不存在或已被移动，无法继续使用。',
    en: 'Referenced transferred file was not found on disk.',
  },
  WCU_ARTIFACT_CLOUD_PLACEHOLDER: {
    tag: 'artifact_integrity',
    zh: '目标文件当前为云盘离线占位符（如 OneDrive 按需文件），尚未完整下载到本地磁盘，请先保留到本地后重试。',
    en: 'Target file is an offline cloud placeholder (e.g., OneDrive Files On-Demand) not yet hydrated on local disk; download it locally and retry.',
  },
  WCU_ARTIFACT_HARDLINK_FORBIDDEN: {
    tag: 'artifact_integrity',
    zh: '目标传递文件存在多个 NTFS 硬链接别名，存在跨目录伪造风险，已按安全策略拦截。',
    en: 'Target transferred file has multiple NTFS hard links (alias risk); blocked by file integrity policy.',
  },
  WCU_ARTIFACT_FILE_TOO_LARGE: {
    tag: 'artifact_integrity',
    zh: '目标传递文件体积超过安全上限，已拦截以避免内存占用过高或误传超大文件。',
    en: 'Transferred file exceeds the maximum allowed size limit and was blocked safely.',
  },
  WCU_PRECONDITION_FAILED: {
    tag: 'precondition_failed',
    zh: '步骤前置条件校验未满足，已按安全策略在派发前拦截，未对界面发送修改操作。',
    en: 'Step precondition check was not satisfied; blocked before dispatch with no UI mutation sent.',
  },
  WCU_DEAD_END_LOOP: {
    tag: 'loop_detected',
    zh: '检测到操作陷入死胡同或重复无效循环，已自动停步以防继续空转，请核查当前界面状态或调整路径。',
    en: 'Detected a dead-end or unproductive action loop; paused automatically so you can inspect state or change approach.',
  },
  DEAD_END_ACTION_BLOCKED: {
    tag: 'loop_detected',
    zh: '该操作已被状态图判定为无进展死胡同，已提前拦截避免重复空转，请切换其他操作路径。',
    en: 'This action was previously identified as a dead end with no state progress; blocked early so you can choose another path.',
  },
  BROWSER_DECEPTIVE_DESTINATION: {
    tag: 'security_blocked',
    zh: '检测到链接可见域名与实际跳转地址不一致（视觉 URL 仿冒风险），已在点击前安全拦截。',
    en: 'Visual-URL spoofing detected: visible link text displays a different domain than its actual destination; click was blocked before dispatch.',
  },
  BROWSER_CLICKJACKING_SUSPECTED: {
    tag: 'security_blocked',
    zh: '检测到目标控件上方存在疑似透明覆盖层或点击劫持风险，已取消点击以防误触隐藏控件。',
    en: 'Suspected clickjacking or transparent overlay detected above the target control; click was canceled safely.',
  },
  COORDINATE_AMBIGUOUS_MICROTARGET: {
    tag: 'ambiguous_target',
    zh: '目标坐标周围存在多个紧邻的小型控件，直接按坐标点击易误点；请放大局部或改用明确控件 ID 定位。',
    en: 'Multiple tiny interactive controls crowd the target coordinate; zoom in or target an explicit element ID instead.',
  },
  ELEMENT_OFFSCREEN: {
    tag: 'target_obstructed',
    zh: '目标桌面控件位于窗口可视区域之外，需先滚动使其露出后再点击。',
    en: 'Target desktop control is offscreen; scroll it into view first.',
  },
  ELEMENT_DISABLED: {
    tag: 'target_disabled',
    zh: '目标桌面控件当前处于禁用状态，无法触发操作。',
    en: 'Target desktop control is disabled.',
  },
  INPUT_TARGET_ACCESS_UNCONFIRMED: {
    tag: 'focus_mismatch',
    zh: '未能确认目标输入框的访问权限与焦点状态，已安全取消写入。',
    en: 'Could not confirm target input focus/access; write canceled safely.',
  },
  IM_NEWLINE_SEND_GUARDED: {
    tag: 'safety_barrier',
    zh: '在聊天软件中拦截了可能触发误发送的换行按键，请改用单次多行输入。',
    en: 'Blocked newline key in an IM app to prevent accidental message send.',
  },
  IM_SEARCHBOX_MULTILINE_BLOCKED: {
    tag: 'safety_barrier',
    zh: '聊天搜索框禁止多行输入，请去掉换行或先切换到消息发送框。',
    en: 'Multiline input is blocked in an IM search box.',
  },
  USER_TAB_CLOSE_FORBIDDEN: {
    tag: 'safety_barrier',
    zh: '安全策略禁止自动关闭用户自己打开的浏览器标签页。',
    en: 'Closing a user-opened browser tab is forbidden by safety policy.',
  },
  TAB_LEASED_BY_OTHER_SESSION: {
    tag: 'tab_unavailable',
    zh: '该浏览器标签页正被其他会话占用，当前会话暂不可操作。',
    en: 'This browser tab is currently leased by another session.',
  },
  COMPUTER_USE_STOPPED_BY_USER: {
    tag: 'user_stopped',
    zh: '本次操作已被你按下停止快捷键中止。',
    en: 'Automation was stopped by the user shortcut.',
  },
  COMPUTER_USE_STOPPED_IN_DSH: {
    tag: 'user_stopped',
    zh: '本次操作已被你在 DSH 界面点击停止按钮中止。',
    en: 'Automation was stopped from the DSH stop button.',
  },
  COMPUTER_USE_CANCELLED: {
    tag: 'user_stopped',
    zh: '本次操作在完成前已被取消。',
    en: 'Operation was cancelled before completion.',
  },
  COMPUTER_USE_BUSY: {
    tag: 'busy',
    zh: '另一个对话正在使用电脑控制权，请等待其结束或停止后再试。',
    en: 'Another conversation currently holds desktop control.',
  },
  BATCH_PARALLEL_IMAGE_BUDGET_EXCEEDED: {
    tag: 'policy_limit',
    zh: '并行批处理请求的截图数量或体积超出单次图像预算上限，已按安全策略拦截以防上下文过载；请拆分批次或减少并发截图。',
    en: 'Parallel batch exceeded the per-batch image capture budget; stopped to prevent context overload. Split the batch or capture fewer screenshots at once.',
  },
  BROWSER_NETWORK_UNAVAILABLE: {
    tag: 'connection_lost',
    zh: '浏览器当前网络不可用或目标站点无法连通（离线、DNS 解析失败或连接被拒绝），请检查网络连接与代理设置后重试。',
    en: 'Browser network is unavailable or the target site cannot be reached (offline, DNS failure, or connection refused); check connectivity and retry.',
  },
  BRIDGE_DIALOG_STILL_OPEN: {
    tag: 'os_dialog',
    zh: '文件或系统对话框仍处于打开状态，尚未关闭完成；请先确认保存、取消或人工关闭弹窗后再继续。',
    en: 'An OS file or system dialog is still open; confirm, cancel, or dismiss the dialog before resuming.',
  },
  WCU_MEMORY_WRITE_APPROVAL: {
    tag: 'approval_required',
    zh: '检测到向持久化记忆或本地知识存储写入内容，需经你明确批准后才可落盘保存。',
    en: 'Writing to persistent memory or local knowledge storage requires your explicit approval before saving.',
  },
  WCU_CONFIDENTIAL_PUBLIC_SINK_APPROVAL: {
    tag: 'approval_required',
    zh: '检测到机密或敏感内容即将发送至公开或外部目标，已拦截等待你明确确认后放行。',
    en: 'Confidential data was about to be sent to a public or external sink; blocked pending your explicit approval.',
  },
  WCU_SCOPE_ENVELOPE_VIOLATION: {
    tag: 'security_blocked',
    zh: '该操作试图访问当前任务授权范围（应用、窗口、站点或目录边界）之外的目标，已按安全策略拦截。',
    en: 'Action targeted an app, window, origin, or path outside the authorized task scope envelope and was blocked by safety policy.',
  },
});

const REPORT_ERROR_CODES_BY_LENGTH = Object.freeze(
  Object.keys(REPORT_ERROR_HINTS).sort((a, b) => b.length - a.length),
);

const KNOWN_APP_NAMES = Object.freeze({
  notepad: Object.freeze({ zh: '记事本 (Notepad)', en: 'Notepad' }),
  calc: Object.freeze({ zh: '计算器 (Calculator)', en: 'Calculator' }),
  calculator: Object.freeze({ zh: '计算器 (Calculator)', en: 'Calculator' }),
  calculatorapp: Object.freeze({ zh: '计算器 (Calculator)', en: 'Calculator' }),
  mspaint: Object.freeze({ zh: '画图 (Paint)', en: 'Paint' }),
  explorer: Object.freeze({ zh: '文件资源管理器 (Explorer)', en: 'File Explorer' }),
  cmd: Object.freeze({ zh: '命令提示符 (CMD)', en: 'Command Prompt' }),
  powershell: Object.freeze({ zh: 'PowerShell', en: 'PowerShell' }),
  pwsh: Object.freeze({ zh: 'PowerShell', en: 'PowerShell' }),
  wt: Object.freeze({ zh: 'Windows 终端 (Terminal)', en: 'Windows Terminal' }),
  windowsterminal: Object.freeze({ zh: 'Windows 终端 (Terminal)', en: 'Windows Terminal' }),
  msedge: Object.freeze({ zh: 'Microsoft Edge', en: 'Microsoft Edge' }),
  chrome: Object.freeze({ zh: 'Google Chrome', en: 'Google Chrome' }),
  firefox: Object.freeze({ zh: 'Mozilla Firefox', en: 'Mozilla Firefox' }),
  brave: Object.freeze({ zh: 'Brave 浏览器', en: 'Brave' }),
  winword: Object.freeze({ zh: 'Microsoft Word', en: 'Microsoft Word' }),
  excel: Object.freeze({ zh: 'Microsoft Excel', en: 'Microsoft Excel' }),
  powerpnt: Object.freeze({ zh: 'Microsoft PowerPoint', en: 'Microsoft PowerPoint' }),
  outlook: Object.freeze({ zh: 'Microsoft Outlook', en: 'Microsoft Outlook' }),
  olk: Object.freeze({ zh: 'Microsoft Outlook', en: 'Microsoft Outlook' }),
  wps: Object.freeze({ zh: 'WPS Office', en: 'WPS Office' }),
  et: Object.freeze({ zh: 'WPS 表格', en: 'WPS Spreadsheets' }),
  wpp: Object.freeze({ zh: 'WPS 演示', en: 'WPS Presentation' }),
  code: Object.freeze({ zh: 'Visual Studio Code', en: 'Visual Studio Code' }),
  wechat: Object.freeze({ zh: '微信 (WeChat)', en: 'WeChat' }),
  weixin: Object.freeze({ zh: '微信 (WeChat)', en: 'WeChat' }),
  qq: Object.freeze({ zh: 'QQ', en: 'QQ' }),
  dingtalk: Object.freeze({ zh: '钉钉 (DingTalk)', en: 'DingTalk' }),
  feishu: Object.freeze({ zh: '飞书 (Feishu)', en: 'Lark / Feishu' }),
  lark: Object.freeze({ zh: '飞书 (Lark)', en: 'Lark' }),
  snippingtool: Object.freeze({ zh: '截图工具 (Snipping Tool)', en: 'Snipping Tool' }),
  taskmgr: Object.freeze({ zh: '任务管理器 (Task Manager)', en: 'Task Manager' }),
  control: Object.freeze({ zh: '控制面板 (Control Panel)', en: 'Control Panel' }),
  regedit: Object.freeze({ zh: '注册表编辑器 (Registry Editor)', en: 'Registry Editor' }),
  mstsc: Object.freeze({ zh: '远程桌面连接 (Remote Desktop)', en: 'Remote Desktop' }),
  wordpad: Object.freeze({ zh: '写字板 (WordPad)', en: 'WordPad' }),
});

const STRUCTURED_FIELD_LABELS = Object.freeze({
  zh: Object.freeze({
    code: '错误码',
    errorCode: '错误码',
    reason: '原因',
    message: '说明',
    detail: '详情',
    action: '动作',
    step: '步骤',
    stepIndex: '步骤',
    stopReason: '停止原因',
    target: '目标',
    url: '网址',
    title: '标题',
    value: '值',
    count: '数量',
    matched: '匹配',
    ok: '状态',
    ms: '耗时(ms)',
    timeoutMs: '超时(ms)',
  }),
  en: Object.freeze({
    code: 'code',
    errorCode: 'code',
    reason: 'reason',
    message: 'message',
    detail: 'detail',
    action: 'action',
    step: 'step',
    stepIndex: 'step',
    stopReason: 'stopReason',
    target: 'target',
    url: 'url',
    title: 'title',
    value: 'value',
    count: 'count',
    matched: 'matched',
    ok: 'ok',
    ms: 'ms',
    timeoutMs: 'timeoutMs',
  }),
});

function formatPlainStructuredObject(obj, safeText, locale, depth = 0) {
  if (!obj || typeof obj !== 'object') return safeText(String(obj ?? '')).trim();
  if (Array.isArray(obj)) {
    const sep = locale === 'zh' ? '、' : ', ';
    const items = obj.slice(0, 4).map((item) => (
      item && typeof item === 'object'
        ? (depth < 1 ? formatPlainStructuredObject(item, safeText, locale, depth + 1) : '')
        : safeText(String(item ?? '')).trim()
    )).filter(Boolean);
    if (obj.length > 4) items.push(locale === 'zh' ? `等 ${obj.length} 项` : `and ${obj.length - 4} more`);
    return items.join(sep);
  }
  const labels = STRUCTURED_FIELD_LABELS[locale] ?? STRUCTURED_FIELD_LABELS.en;
  const parts = [];
  const used = new Set();
  const code = typeof (obj.code ?? obj.errorCode) === 'string' ? String(obj.code ?? obj.errorCode).trim() : '';
  const msg = typeof (obj.message ?? obj.error ?? obj.detail) === 'string' ? String(obj.message ?? obj.error ?? obj.detail).trim() : '';
  if (code) {
    parts.push(safeText(code));
    used.add('code');
    used.add('errorCode');
  }
  if (msg && msg !== code) {
    parts.push(safeText(msg).slice(0, 160));
    used.add('message');
    used.add('error');
    used.add('detail');
  }
  const priorityKeys = ['reason', 'stopReason', 'action', 'step', 'stepIndex', 'target', 'title', 'url', 'value', 'count', 'matched', 'timeoutMs', 'ms'];
  const allKeys = [...priorityKeys, ...Object.keys(obj).filter((k) => !priorityKeys.includes(k))];
  for (const key of allKeys) {
    if (used.has(key) || !(key in obj)) continue;
    if (key === 'ok' && parts.length > 0) continue;
    if (key === 'v7' || key === 'meta' || key === 'stack') continue;
    const val = obj[key];
    if (val === undefined || val === null || val === '') continue;
    let formattedVal = '';
    if (typeof val === 'object') {
      if (depth >= 1) continue;
      formattedVal = formatPlainStructuredObject(val, safeText, locale, depth + 1);
    } else if (typeof val === 'boolean') {
      formattedVal = locale === 'zh' ? (val ? '是' : '否') : (val ? 'true' : 'false');
    } else {
      formattedVal = safeText(String(val)).trim();
    }
    if (!formattedVal) continue;
    const keyLabel = labels[key] ?? safeText(key);
    parts.push(locale === 'zh' ? `${keyLabel}：${formattedVal}` : `${keyLabel}: ${formattedVal}`);
    used.add(key);
    if (parts.length >= 4) break;
  }
  return parts.join(' · ').slice(0, 260);
}

function humanizeStructuredField(raw, safeText, locale) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw === 'object') {
    return formatPlainStructuredObject(raw, safeText, locale);
  }
  const str = String(raw).trim();
  if (!str) return '';
  // Direct JSON object/array string -> convert to structured human-readable summary, never raw JSON in <dd>.
  if (str.startsWith('{') || str.startsWith('[')) {
    try {
      const parsed = JSON.parse(str);
      if (parsed && typeof parsed === 'object') {
        const formatted = formatPlainStructuredObject(parsed, safeText, locale);
        if (formatted) return formatted;
      }
    } catch {}
  }
  // Prefixed error/status string containing an inline JSON payload, e.g. `Error: {"code":...}` or `CODE: {...}`
  const jsonStart = str.indexOf('{');
  if (jsonStart > 0 && jsonStart < 96 && str.endsWith('}')) {
    const prefix = str.slice(0, jsonStart).replace(/^Error:\s*/i, '').replace(/[:\s-]+$/, '').trim();
    const jsonPart = str.slice(jsonStart);
    try {
      const parsed = JSON.parse(jsonPart);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const formatted = formatPlainStructuredObject(parsed, safeText, locale);
        if (formatted) {
          const safePrefix = safeText(prefix).trim();
          if (safePrefix && !formatted.includes(safePrefix)) {
            return `${safePrefix} — ${formatted}`.slice(0, 260);
          }
          return formatted;
        }
      }
    } catch {}
  }
  return safeText(str);
}

const EXECUTABLE_EXT_RE = /\.(?:exe|com|msc|cpl|bat|cmd|lnk)$/i;

function resolveReadableAppName(raw, safeText, locale) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw
    .replace(UNICODE_BIDI_RE, '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim();
  if (!trimmed) return '';
  if (/^<(?:path|url|secret|user|computer|\d+ chars|\d+ items|redacted[^>]*|object)>$/i.test(trimmed)) return '';
  if (/^(?:https?|wss?|file|javascript|vbscript):/i.test(trimmed)) return '';
  const unquoted = trimmed.replace(/^["']|["']$/g, '').trim();
  if (!unquoted) return '';
  const hasPathSep = /[\\/]/.test(unquoted);
  const base = unquoted.split(/[\\/]+/).filter(Boolean).at(-1) || '';
  if (!base || base === '.' || base === '..') return '';
  // Allow ONLY explicit executable extensions or bare whitelisted known app names.
  // Never strip directories from non-executable local document paths (e.g. .pdf, .docx, .xlsx)
  // to expose filenames or overwrite redacted <path> placeholders.
  if (EXECUTABLE_EXT_RE.test(base) && !base.includes('"') && !base.includes("'") && !/\s--?[A-Za-z]/.test(base)) {
    const stem = base.replace(EXECUTABLE_EXT_RE, '').trim();
    if (!stem) return '';
    const known = KNOWN_APP_NAMES[stem.toLowerCase()];
    if (known) return known[locale] || known.en;
    const redactedBase = safeText(base).replace(UNICODE_BIDI_RE, '').trim();
    if (!redactedBase || /^<(?:path|url|secret|user|computer|redacted[^>]*)>$/i.test(redactedBase)) return '';
    return redactedBase.slice(0, 64);
  }
  if (hasPathSep || base.includes('.')) return '';
  const known = KNOWN_APP_NAMES[base.toLowerCase()];
  return known ? (known[locale] || known.en) : '';
}

function extractStepAppName(step, receipt, parsedMsg, toolLabel, safeText, locale) {
  const args = step?.args ?? step?.arguments ?? {};
  const isLaunch = toolLabel === 'launch_app';
  const candidates = isLaunch
    ? [
      args?.target,
      args?.app,
      args?.executable,
      args?.path,
      parsedMsg?.appName,
      parsedMsg?.processName,
      parsedMsg?.executable,
      parsedMsg?.launched,
      parsedMsg?.target,
      parsedMsg?.window?.processName,
      parsedMsg?.deliveredTo?.processName,
      step?.processName,
      step?.desktopWindow?.processName,
      receipt?.deliveredTo?.processName,
    ]
    : [
      step?.processName,
      step?.desktopWindow?.processName,
      parsedMsg?.window?.processName,
      parsedMsg?.deliveredTo?.processName,
      receipt?.deliveredTo?.processName,
    ];
  for (const cand of candidates) {
    if (typeof cand !== 'string' || !cand.trim()) continue;
    if (isLaunch) {
      const readable = resolveReadableAppName(cand, safeText, locale);
      if (readable) return readable;
    } else {
      // If a full filesystem path was passed as processName, extract safe basename so it never shows raw <path>.
      if (/[\\/]/.test(cand)) {
        const readable = resolveReadableAppName(cand, safeText, locale);
        if (readable) return readable;
      } else {
        const cleaned = safeText(cand).trim();
        if (cleaned && cleaned !== '<path>') return cleaned;
      }
    }
  }
  return '';
}

const BENIGN_DISPATCH_SENT_REASONS = new Set([
  'no_business_confirmation',
  'local_value_observed',
  'local_typed_text_observed',
  'unconfirmed_desktop_write',
]);

function parseLeadingJsonObject(rawText) {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trimStart();
  if (!trimmed.startsWith('{')) return null;
  try {
    const full = JSON.parse(trimmed);
    if (full && typeof full === 'object' && !Array.isArray(full)) return full;
  } catch {}
  const nlIdx = trimmed.indexOf('\n');
  if (nlIdx > 0) {
    const firstLine = trimmed.slice(0, nlIdx).trim();
    if (firstLine.endsWith('}')) {
      try {
        const parsedLine = JSON.parse(firstLine);
        if (parsedLine && typeof parsedLine === 'object' && !Array.isArray(parsedLine)) return parsedLine;
      } catch {}
    }
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          const slice = JSON.parse(trimmed.slice(0, i + 1));
          if (slice && typeof slice === 'object' && !Array.isArray(slice)) return slice;
        } catch {}
        return null;
      }
    }
  }
  return null;
}

function isBenignSentDispatch(step, parsedMsg, v7) {
  if (!v7 || typeof v7 !== 'object') return false;
  const outcome = String(v7.outcome ?? '').toLowerCase().trim();
  const dispatch = String(v7.dispatch ?? '').toLowerCase().trim();
  const reason = String(v7.reason ?? '').toLowerCase().trim();
  if (outcome !== 'unconfirmed' || dispatch !== 'sent' || !BENIGN_DISPATCH_SENT_REASONS.has(reason)) {
    return false;
  }
  if (
    step?.ok === false ||
    Boolean(step?.errorCode) ||
    Boolean(step?.error) ||
    Boolean(step?.receipt?.error) ||
    Boolean(parsedMsg?.error) ||
    v7.noVisibleEffect === true ||
    v7.noObservedEffect === true ||
    v7.transitionVerified === false ||
    v7.valueMatch === false
  ) {
    return false;
  }
  return true;
}

function formatV7DiagnosticReason(v7, safeText, locale = 'zh') {
  if (!v7 || typeof v7 !== 'object') return '';
  const reason = String(v7.reason ?? '').trim();
  if (!reason) return '';
  if (reason === 'transition_mismatch' && v7.transitionDiff && typeof v7.transitionDiff === 'object') {
    const exp = v7.transitionDiff.expected;
    const obs = v7.transitionDiff.observed;
    const expStr = exp && typeof exp === 'object'
      ? [exp.kind, exp.match].filter(Boolean).join('=')
      : String(exp ?? '');
    const obsStr = obs && typeof obs === 'object'
      ? String(obs.url ?? obs.title ?? obs.value ?? formatPlainStructuredObject(obs, safeText, locale))
      : String(obs ?? '');
    const parts = [reason];
    if (expStr) parts.push(`expected ${safeText(expStr).slice(0, 80)}`);
    if (obsStr) parts.push(`observed ${safeText(obsStr).slice(0, 120)}`);
    return parts.join(' · ');
  }
  return safeText(reason).slice(0, 120);
}

function lookupReportErrorHint(errorText, locale) {
  const raw = String(errorText ?? '').trim();
  if (!raw) return null;
  const upper = raw.toUpperCase();
  for (const code of REPORT_ERROR_CODES_BY_LENGTH) {
    const re = new RegExp(`(?:^|[^A-Z0-9_])${code}(?:$|[^A-Z0-9_])`);
    if (re.test(upper)) {
      const info = REPORT_ERROR_HINTS[code];
      return { code, tag: info.tag, text: info[locale] || info.en };
    }
  }
  if (/\b0X80004005\b/.test(upper)) {
    const info = REPORT_ERROR_HINTS.E_FAIL;
    return { code: 'E_FAIL', tag: info.tag, text: info[locale] || info.en };
  }
  return null;
}

function formatCausalEntry(item, safeText, locale) {
  if (item === undefined || item === null) return '';
  if (typeof item === 'string') {
    return normalizeRepeatedConjunction(humanizeStructuredField(item, safeText, locale)).trim().slice(0, 240);
  }
  if (typeof item === 'object' && !Array.isArray(item)) {
    const directText = item.summary ?? item.line ?? item.text ?? item.description ?? '';
    if (typeof directText === 'string' && directText.trim()) {
      return normalizeRepeatedConjunction(humanizeStructuredField(directText, safeText, locale)).trim().slice(0, 240);
    }
    const cause = typeof (item.cause ?? item.trigger ?? item.action) === 'string'
      ? safeText(item.cause ?? item.trigger ?? item.action).trim()
      : '';
    const effect = typeof (item.effect ?? item.outcome ?? item.result ?? item.observation) === 'string'
      ? safeText(item.effect ?? item.outcome ?? item.result ?? item.observation).trim()
      : '';
    if (cause && effect) {
      return `${cause} → ${effect}`.slice(0, 240);
    }
    return formatPlainStructuredObject(item, safeText, locale).slice(0, 240);
  }
  return '';
}

function collectCausalLinesFromSource(source, safeText, locale, out, stepNo = null, maxItems = 12) {
  if (!source || typeof source !== 'object' || out.length >= maxItems) return;
  const boxes = [
    source.causalSummary,
    source.causalBehavior,
    source.causalLine,
    source.causalLines,
    source.causalBehaviors,
    source.causalChain,
    source.causal,
    source.meta?.causalSummary,
    source.meta?.causalBehavior,
    source.meta?.causalLines,
    source.v7?.causalSummary,
    source.v7?.causalBehavior,
    source.v7?.causalLines,
    source.telemetry?.causalSummary,
    source.telemetry?.causalBehaviors,
    source.telemetry?.causalLines,
  ];
  for (const box of boxes) {
    if (box === undefined || box === null || out.length >= maxItems) continue;
    const list = Array.isArray(box) ? box : [box];
    for (const item of list) {
      if (out.length >= maxItems) break;
      const line = formatCausalEntry(item, safeText, locale);
      if (line) out.push({ text: line, stepNo });
    }
  }
}

function dedupeCausalLines(entries, maxItems = 12) {
  const seen = new Map();
  const out = [];
  for (const entry of entries) {
    if (!entry || !entry.text) continue;
    const key = entry.text.toLowerCase();
    const existing = seen.get(key);
    if (existing !== undefined) {
      if (entry.stepNo !== null && entry.stepNo !== undefined && !out[existing].stepNos.includes(entry.stepNo)) {
        out[existing].stepNos.push(entry.stepNo);
      }
      continue;
    }
    if (out.length >= maxItems) break;
    seen.set(key, out.length);
    out.push({
      text: entry.text,
      stepNos: entry.stepNo !== null && entry.stepNo !== undefined ? [entry.stepNo] : [],
    });
  }
  return out;
}

function extractStepPreconditionBadge(step, receipt, parsedMsg, v7, safeText, locale) {
  const args = step?.args ?? step?.arguments ?? {};
  const candidates = [
    step?.precondition,
    receipt?.precondition,
    parsedMsg?.precondition,
    parsedMsg?.meta?.precondition,
    v7?.precondition,
    args?.precondition,
  ];
  const explicitSkipFlag = Boolean(
    step?.skippedByPrecondition === true ||
    step?.preconditionSkipped === true ||
    receipt?.skippedByPrecondition === true ||
    parsedMsg?.skippedByPrecondition === true ||
    v7?.skippedByPrecondition === true ||
    /^(?:skip_if_satisfied|precondition_(?:already_)?satisfied)$/i.test(String(v7?.reason ?? '').trim()),
  );
  let hasSkipIfSatisfied = explicitSkipFlag;
  let skipped = explicitSkipFlag;
  let detail = '';

  for (const cand of candidates) {
    if (!cand) continue;
    if (typeof cand === 'string') {
      const norm = cand.trim().toLowerCase();
      if (norm === 'skip_if_satisfied' || norm.includes('skip_if_satisfied')) {
        hasSkipIfSatisfied = true;
      }
      continue;
    }
    if (typeof cand === 'object' && !Array.isArray(cand)) {
      const modeFields = [cand.mode, cand.policy, cand.onSatisfied, cand.action, cand.strategy, cand.behavior, cand.type]
        .filter((v) => typeof v === 'string')
        .map((v) => v.trim().toLowerCase());
      if (modeFields.some((v) => v === 'skip_if_satisfied') || cand.skipIfSatisfied === true || cand.skip_if_satisfied === true) {
        hasSkipIfSatisfied = true;
      }
      if (
        cand.skipped === true ||
        String(cand.status ?? '').toLowerCase() === 'skipped' ||
        String(cand.outcome ?? '').toLowerCase() === 'skipped' ||
        (cand.satisfied === true && hasSkipIfSatisfied)
      ) {
        skipped = true;
      }
      if (!detail) {
        const rawDet = cand.reason ?? cand.summary ?? cand.detail ?? cand.condition ?? cand.expect ?? '';
        if (rawDet) {
          detail = humanizeStructuredField(rawDet, safeText, locale).slice(0, 180);
        }
      }
    }
  }
  if (!hasSkipIfSatisfied) return null;
  return {
    mode: 'skip_if_satisfied',
    skipped,
    detail,
  };
}

function extractStepPendingSafetyChecks(step, receipt, parsedMsg, v7, safeText, locale) {
  const sources = [
    step?.pendingSafetyChecks,
    receipt?.pendingSafetyChecks,
    parsedMsg?.pendingSafetyChecks,
    parsedMsg?.meta?.pendingSafetyChecks,
    v7?.pendingSafetyChecks,
  ];
  const out = [];
  const seen = new Set();
  for (const src of sources) {
    if (!src) continue;
    const list = Array.isArray(src) ? src : [src];
    for (const item of list) {
      if (out.length >= 6 || item === null || item === undefined) continue;
      let text = '';
      if (typeof item === 'string') {
        text = safeText(item).trim();
      } else if (typeof item === 'object' && !Array.isArray(item)) {
        const code = typeof (item.code ?? item.kind ?? item.id) === 'string' ? safeText(item.code ?? item.kind ?? item.id).trim() : '';
        const msg = typeof (item.message ?? item.reason ?? item.summary ?? item.description) === 'string'
          ? safeText(item.message ?? item.reason ?? item.summary ?? item.description).trim()
          : '';
        text = code && msg && !msg.includes(code)
          ? `${code}: ${msg}`
          : (msg || code || formatPlainStructuredObject(item, safeText, locale));
      }
      const clipped = text.replace(/\s+/g, ' ').trim().slice(0, 140);
      if (!clipped) continue;
      const key = clipped.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clipped);
    }
  }
  return out;
}

function extractStepValidationErrors(step, receipt, parsedMsg, v7, safeText, locale) {
  const sources = [
    step?.validationErrors,
    receipt?.validationErrors,
    parsedMsg?.validationErrors,
    parsedMsg?.meta?.validationErrors,
    v7?.validationErrors,
  ];
  const out = [];
  const seen = new Set();
  for (const src of sources) {
    if (!src) continue;
    const list = Array.isArray(src) ? src : [src];
    for (const item of list) {
      if (out.length >= 6 || item === null || item === undefined) continue;
      let text = '';
      if (typeof item === 'string') {
        text = safeText(item).trim();
      } else if (typeof item === 'object' && !Array.isArray(item)) {
        const field = typeof (item.field ?? item.name ?? item.label) === 'string' ? safeText(item.field ?? item.name ?? item.label).trim() : '';
        const msg = typeof (item.message ?? item.error ?? item.reason ?? item.summary) === 'string'
          ? safeText(item.message ?? item.error ?? item.reason ?? item.summary).trim()
          : '';
        text = field && msg && !msg.includes(field)
          ? `${field}: ${msg}`
          : (msg || field || formatPlainStructuredObject(item, safeText, locale));
      }
      const clipped = text.replace(/\s+/g, ' ').trim().slice(0, 140);
      if (!clipped) continue;
      const key = clipped.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clipped);
    }
  }
  return out;
}

function extractStepBlockingOverlay(step, receipt, parsedMsg, v7, safeText, locale) {
  const sources = [
    step?.blockingOverlay,
    receipt?.blockingOverlay,
    parsedMsg?.blockingOverlay,
    parsedMsg?.meta?.blockingOverlay,
    v7?.blockingOverlay,
  ];
  for (const src of sources) {
    if (!src) continue;
    if (src === true) return { detected: true, label: '', detail: '' };
    if (typeof src === 'string') {
      const clean = safeText(src).replace(/\s+/g, ' ').trim().slice(0, 140);
      if (clean) return { detected: true, label: clean.slice(0, 36), detail: clean };
      continue;
    }
    if (typeof src === 'object' && !Array.isArray(src)) {
      if (src.detected === false || src.active === false || src.blocking === false) continue;
      const rawKind = typeof (src.kind ?? src.type ?? src.role) === 'string' ? safeText(src.kind ?? src.type ?? src.role).trim() : '';
      const rawDetail = typeof (src.summary ?? src.text ?? src.title ?? src.message ?? src.reason) === 'string'
        ? safeText(src.summary ?? src.text ?? src.title ?? src.message ?? src.reason).trim()
        : '';
      const detail = rawKind && rawDetail && !rawDetail.includes(rawKind)
        ? `${rawKind}: ${rawDetail}`.slice(0, 160)
        : (rawDetail || rawKind || formatPlainStructuredObject(src, safeText, locale).slice(0, 160));
      const label = (rawKind || rawDetail).replace(/\s+/g, ' ').trim().slice(0, 36);
      return { detected: true, label, detail };
    }
  }
  return null;
}

function formatBatchContinuationInfo(src, safeText, locale) {
  if (!src) return null;
  if (typeof src === 'string') {
    const clean = safeText(src).replace(/\s+/g, ' ').trim().slice(0, 180);
    return clean ? { remainingCount: 0, resumeFromStep: null, summary: clean } : null;
  }
  if (typeof src !== 'object' || Array.isArray(src)) return null;
  if (src.available === false || src.canResume === false) return null;
  const remRaw = Number(
    src.remainingCount ??
    (Array.isArray(src.remainingSteps) ? src.remainingSteps.length : src.remainingSteps) ??
    0,
  );
  const remainingCount = Number.isFinite(remRaw) && remRaw > 0 ? Math.trunc(remRaw) : 0;
  const resumeRaw = Number(src.resumeFromStep ?? src.nextStep ?? src.fromStep);
  const resumeFromStep = Number.isInteger(resumeRaw) && resumeRaw >= 0 ? resumeRaw : null;
  const reason = typeof (src.reason ?? src.stopReason ?? src.summary ?? src.hint) === 'string'
    ? safeText(src.reason ?? src.stopReason ?? src.summary ?? src.hint).replace(/\s+/g, ' ').trim().slice(0, 120)
    : '';
  const parts = [];
  if (resumeFromStep !== null) {
    parts.push(locale === 'zh' ? `从第 ${resumeFromStep} 步继续` : `resume from step ${resumeFromStep}`);
  }
  if (remainingCount > 0) {
    parts.push(locale === 'zh' ? `剩余 ${remainingCount} 步` : `${remainingCount} remaining`);
  }
  if (reason) parts.push(reason);
  const summary = parts.join(' · ').slice(0, 180);
  if (!summary && remainingCount === 0 && resumeFromStep === null) return null;
  return {
    remainingCount,
    resumeFromStep,
    summary: summary || (locale === 'zh' ? '可续跑剩余批处理步骤' : 'Remaining batch steps can be resumed'),
  };
}

function extractStepBatchContinuation(step, receipt, parsedMsg, v7, safeText, locale) {
  const sources = [
    step?.batchContinuation,
    receipt?.batchContinuation,
    parsedMsg?.batchContinuation,
    parsedMsg?.meta?.batchContinuation,
    v7?.batchContinuation,
  ];
  for (const src of sources) {
    const info = formatBatchContinuationInfo(src, safeText, locale);
    if (info) return info;
  }
  return null;
}

function extractWorkingAnchorSummary(turnData, rawSteps, safeText, locale) {
  const formatOne = (cand) => {
    if (!cand) return '';
    if (typeof cand === 'string') return safeText(cand).trim().slice(0, 360);
    if (typeof cand === 'object' && !Array.isArray(cand)) {
      const direct = cand.text ?? cand.summary ?? cand.anchor ?? '';
      if (typeof direct === 'string' && direct.trim()) return safeText(direct).trim().slice(0, 360);
      return formatPlainStructuredObject(cand, safeText, locale).slice(0, 360);
    }
    return '';
  };
  const turnCandidates = [
    turnData?.workingAnchor,
    turnData?.telemetry?.workingAnchor,
    turnData?.workingAnchorSummary,
    turnData?.anchor,
  ];
  for (const cand of turnCandidates) {
    const formatted = formatOne(cand);
    if (formatted) return formatted;
  }
  if (Array.isArray(rawSteps)) {
    for (let i = rawSteps.length - 1; i >= 0; i--) {
      const s = rawSteps[i];
      if (!s || typeof s !== 'object') continue;
      if (
        s.privacyCurtain === true ||
        s.kind === 'privacy_curtain' ||
        s.receipt?.privacyCurtain === true ||
        s.meta?.privacyCurtain === true
      ) {
        continue;
      }
      const parsedMsg = parseMessagePayload(s);
      if (parsedMsg?.privacyCurtain === true || parsedMsg?.meta?.privacyCurtain === true) {
        continue;
      }
      for (const cand of [s.workingAnchor, s.receipt?.workingAnchor, s.v7?.workingAnchor, s.meta?.workingAnchor]) {
        const formatted = formatOne(cand);
        if (formatted) return formatted;
      }
    }
  }
  return '';
}

const COMPACTED_READ_IMAGE_PLACEHOLDER_RE =
  /(?:\[compacted wincu screenshot:[^\]]*\]|\[compacted image:\s*read_image\b[^\]]*\])(?:\s*\(images=(\d+)\))?/gi;

function collectMessageTextParts(content, out) {
  if (typeof content === 'string') {
    out.push(content);
    return;
  }
  if (!Array.isArray(content)) return;
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      out.push(part.text);
    } else if ((part.type === 'tool-result' || part.type === 'tool_result') && part.content !== undefined) {
      collectMessageTextParts(part.content, out);
    }
  }
}

function extractStepReadImageCompactedCount(step, receipt, parsedMsg, v7, toolLabel) {
  const numCandidates = [
    step?.readImageCompactedCount,
    receipt?.readImageCompactedCount,
    parsedMsg?.readImageCompactedCount,
    v7?.readImageCompactedCount,
  ];
  if (toolLabel === 'read_image') {
    numCandidates.push(
      step?.compactedImageCount,
      step?.compactedImages,
      step?.compactedScreenshots,
      receipt?.compactedImageCount,
      receipt?.compactedImages,
      parsedMsg?.compactedImageCount,
      parsedMsg?.compactedImages,
      v7?.compactedImageCount,
      v7?.compactedImages,
    );
  }
  for (const val of numCandidates) {
    const n = Number(val);
    if (Number.isFinite(n) && n > 0) return Math.trunc(n);
  }
  const msg = step?.message;
  if (msg && typeof msg === 'object') {
    const parts = [];
    if (msg.content !== undefined) {
      collectMessageTextParts(msg.content, parts);
    } else if (typeof msg.text === 'string') {
      parts.push(msg.text);
    }
    let hits = 0;
    for (const txt of parts) {
      for (const match of txt.matchAll(COMPACTED_READ_IMAGE_PLACEHOLDER_RE)) {
        const mult = match[1] ? Number.parseInt(match[1], 10) : 1;
        hits += Number.isFinite(mult) && mult > 0 ? mult : 1;
      }
    }
    if (hits > 0) return hits;
  }
  if (
    toolLabel === 'read_image' && (
      step?.compacted === true ||
      step?.imageCompacted === true ||
      receipt?.compacted === true ||
      parsedMsg?.compacted === true ||
      v7?.compacted === true
    )
  ) {
    return 1;
  }
  return 0;
}

function extractTurnReadImageCompactedCount(turnData, renderedSteps) {
  const explicitCandidates = [
    turnData?.readImageCompactedCount,
    turnData?.compactedReadImageCount,
    turnData?.telemetry?.readImageCompactedCount,
    turnData?.telemetry?.readImage?.compactedCount,
    turnData?.telemetry?.compactedScreenshots,
    turnData?.telemetry?.compactedImages,
    turnData?.compaction?.readImageCompactedCount,
    turnData?.compaction?.readImageCount,
    turnData?.compaction?.compactedImages,
    turnData?.compactedScreenshots,
    turnData?.compactedImageCount,
    turnData?.compactedImagesCount,
  ];
  let explicitCount = 0;
  for (const val of explicitCandidates) {
    const n = Number(val);
    if (Number.isFinite(n) && n > explicitCount) {
      explicitCount = Math.trunc(n);
    }
  }
  const stepSum = Array.isArray(renderedSteps)
    ? renderedSteps.reduce((acc, s) => acc + (Number(s?.readImageCompactedCount) || 0), 0)
    : 0;
  return Math.max(explicitCount, stepSum);
}

function normalizeDirtyEditEntry(item, safeText, stepNo = null) {
  if (!item || typeof item !== 'object') return null;
  const rawTitle = item.windowTitle ?? item.title ?? item.name ?? '';
  const rawProc = item.processName ?? item.app ?? item.process ?? '';
  const windowTitle = safeText(rawTitle).trim().slice(0, 96);
  const processName = safeText(rawProc).trim().slice(0, 64);
  if (!windowTitle && !processName) return null;
  const rawCount = Number(item.editCount ?? item.edits ?? item.uncommittedCount ?? 0);
  const editCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.trunc(rawCount) : 0;
  const unsaved = Boolean(item.unsaved || item.hasUnsavedMarker || item.dirty !== false);
  return {
    windowTitle,
    processName,
    editCount,
    unsaved,
    stepNo,
  };
}

function collectDirtyEditsFromSource(source, safeText, out, stepNo = null) {
  if (!source || typeof source !== 'object') return;
  const containers = [
    source.dirtyEdits,
    source.dirtyEditLedger,
    source.dirtyWindows,
    source.meta?.dirtyEdits,
    source.v7?.dirtyEdits,
  ];
  for (const box of containers) {
    if (!box) continue;
    const list = Array.isArray(box)
      ? box
      : (Array.isArray(box.windows) ? box.windows : (Array.isArray(box.entries) ? box.entries : []));
    for (const item of list) {
      const norm = normalizeDirtyEditEntry(item, safeText, stepNo);
      if (norm) out.push(norm);
    }
  }
}

function reconcileDirtyEdits(rawEntries) {
  const out = [];
  const byKey = new Map();
  for (const item of rawEntries) {
    if (!item) continue;
    const key = `${item.processName.toLowerCase()}|${item.windowTitle.toLowerCase()}`;
    const idx = byKey.get(key);
    if (idx !== undefined) {
      const prev = out[idx];
      const nextStepNos = prev.stepNos.slice();
      if (item.stepNo !== null && item.stepNo !== undefined && !nextStepNos.includes(item.stepNo)) {
        nextStepNos.push(item.stepNo);
      }
      out[idx] = {
        ...prev,
        editCount: Math.max(prev.editCount, item.editCount),
        unsaved: prev.unsaved || item.unsaved,
        stepNos: nextStepNos,
      };
    } else {
      byKey.set(key, out.length);
      out.push({
        windowTitle: item.windowTitle,
        processName: item.processName,
        editCount: item.editCount,
        unsaved: item.unsaved,
        stepNos: item.stepNo !== null && item.stepNo !== undefined ? [item.stepNo] : [],
      });
    }
  }
  return out;
}

function normalizeReportLocale(raw) {
  const tag = String(raw ?? 'zh').toLowerCase().trim();
  return tag.startsWith('en') ? 'en' : 'zh';
}

function normalizeRepeatedConjunction(text) {
  const str = String(text ?? '');
  if (!str) return '';
  return str
    .replace(/，并(?!且)(?=[^。！？；\n]*，并(?!且))/g, '、')
    .replace(/, then (?=[^.!?;\n]*, then )/g, ', ')
    .replace(/, and (?=[^.!?;\n]*, and )/g, ', ');
}

function stripReportTitleAffix(text, defaultTitle) {
  let cur = String(text ?? '').trim();
  if (!cur) return '';
  const defaults = [defaultTitle, REPORT_STRINGS.zh.defaultTitle, REPORT_STRINGS.en.defaultTitle].filter(Boolean);
  for (const affix of defaults) {
    if (cur === affix) return '';
    if (cur.startsWith(affix)) {
      const tail = cur.slice(affix.length);
      if (/^[\s·—–\-:：|/]+/.test(tail)) {
        cur = tail.replace(/^[\s·—–\-:：|/]+/, '').trim();
      }
    }
    if (cur === affix) return '';
    if (cur.endsWith(affix)) {
      const head = cur.slice(0, cur.length - affix.length);
      if (/[\s·—–\-:：|/]+$/.test(head)) {
        cur = head.replace(/[\s·—–\-:：|/]+$/, '').trim();
      }
    }
  }
  return cur;
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('`', '&#96;');
}

function sanitizeSafeOrigin(raw) {
  const str = String(raw ?? '').trim();
  if (!str) return '';
  if (DANGEROUS_SCHEME_RE.test(str)) {
    DANGEROUS_SCHEME_RE.lastIndex = 0;
    return '[blocked-scheme]';
  }
  try {
    const parsed = new URL(str);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
    return '[blocked-scheme]';
  } catch {
    return '';
  }
}

export function redactSensitiveText(value, baseRedactor = makeRedactor()) {
  let text = String(value ?? '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(UNICODE_BIDI_RE, '');
  if (!text) return '';
  text = text.replace(PEM_PRIVATE_KEY_BLOCK_RE, '<redacted-private-key>');
  text = text.replace(PEM_PRIVATE_KEY_PARTIAL_RE, '<redacted-private-key>');
  text = text.replace(DANGEROUS_SCHEME_RE, '[blocked-scheme]:');
  text = text.replace(URL_WITH_CREDS_OR_QUERY_RE, (_m, proto, host, rest) => {
    const qIdx = rest.indexOf('?');
    const hIdx = rest.indexOf('#');
    const cutIdx = qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : (qIdx >= 0 ? qIdx : hIdx);
    const hasQuery = qIdx >= 0 && (hIdx < 0 || qIdx < hIdx);
    const hasHash = hIdx >= 0;
    const rawPath = cutIdx >= 0 ? rest.slice(0, cutIdx) : rest;
    const cleanPath = rawPath.replace(SENSITIVE_KV_RE, '$1<secret>');
    return `${proto}${host}${cleanPath}${hasQuery ? '?<redacted>' : ''}${hasHash ? '#<redacted>' : ''}`;
  });
  text = text.replace(POSIX_USER_PATH_RE, '<path>');
  text = text.replace(JWT_RE, '<secret>');
  text = text.replace(AUTH_SCHEME_RE, '<secret>');
  text = text.replace(COOKIE_PAIR_RE, 'Cookie: <secret>');
  text = text.replace(EXTRA_KEY_PREFIX_RE, '<secret>');
  text = text.replace(SENSITIVE_KV_RE, '$1<secret>');
  text = baseRedactor(text);
  // Second pass after baseRedactor in case nested text exposed another pattern.
  text = text.replace(UNICODE_BIDI_RE, '');
  text = text.replace(PEM_PRIVATE_KEY_BLOCK_RE, '<redacted-private-key>');
  text = text.replace(PEM_PRIVATE_KEY_PARTIAL_RE, '<redacted-private-key>');
  text = text.replace(POSIX_USER_PATH_RE, '<path>');
  text = text.replace(JWT_RE, '<secret>');
  text = text.replace(EXTRA_KEY_PREFIX_RE, '<secret>');
  text = text.replace(SENSITIVE_KV_RE, '$1<secret>');
  text = text.replace(DANGEROUS_SCHEME_RE, '[blocked-scheme]:');
  return text;
}

function redactRecursive(value, redactFn) {
  if (typeof value === 'string') return redactFn(value);
  if (Array.isArray(value)) return value.map((item) => redactRecursive(item, redactFn));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[redactFn(k)] = redactRecursive(v, redactFn);
    }
    return out;
  }
  return value;
}

function resolveRealPath(p) {
  return typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p);
}

function isStrictlyInsideDir(realFile, realDir) {
  const from = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
  const to = process.platform === 'win32' ? realFile.toLowerCase() : realFile;
  const rel = path.relative(from, to);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function verifyImageMagic(buffer, mime) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  if (mime === 'image/png') {
    return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
      && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a;
  }
  if (mime === 'image/jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mime === 'image/webp') {
    return buffer.subarray(0, 4).toString('ascii') === 'RIFF'
      && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  return false;
}

export function resolveSafeImageDataUri(
  imagePath,
  { allowedImageDirs = [], maxImageBytes = DEFAULT_MAX_IMAGE_BYTES } = {},
) {
  if (typeof imagePath !== 'string' || !imagePath.trim() || imagePath.includes('\0')) {
    return { ok: false, reason: 'invalid_path' };
  }
  if (!Array.isArray(allowedImageDirs) || allowedImageDirs.length === 0) {
    return { ok: false, reason: 'no_allowed_dirs' };
  }

  const normalizedDirs = [];
  for (const dir of allowedImageDirs) {
    if (typeof dir !== 'string' || !dir.trim()) continue;
    try {
      const realDir = resolveRealPath(dir);
      if (lstatSync(realDir).isDirectory()) normalizedDirs.push(realDir);
    } catch { /* skip non-existent allowed dir */ }
  }
  if (!normalizedDirs.length) return { ok: false, reason: 'no_valid_allowed_dirs' };

  const rawExt = path.extname(imagePath).toLowerCase();
  if (!Object.hasOwn(ALLOWED_IMAGE_MIMES, rawExt)) {
    return { ok: false, reason: 'disallowed_extension' };
  }

  let lstat;
  try {
    lstat = lstatSync(imagePath);
  } catch {
    return { ok: false, reason: 'not_found' };
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return { ok: false, reason: 'symlink_or_non_file' };
  }

  let realFile;
  try {
    realFile = resolveRealPath(imagePath);
  } catch {
    return { ok: false, reason: 'realpath_failed' };
  }

  const realExt = path.extname(realFile).toLowerCase();
  if (!Object.hasOwn(ALLOWED_IMAGE_MIMES, realExt)) {
    return { ok: false, reason: 'disallowed_extension' };
  }
  if (!normalizedDirs.some((dir) => isStrictlyInsideDir(realFile, dir))) {
    return { ok: false, reason: 'outside_allowed_dirs' };
  }

  const mime = ALLOWED_IMAGE_MIMES[realExt];
  let fd;
  try {
    fd = openSync(realFile, 'r');
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return { ok: false, reason: 'empty_or_non_file' };
    if (st.size > maxImageBytes) return { ok: false, reason: 'exceeds_max_bytes' };
    const buf = Buffer.alloc(st.size);
    const got = readSync(fd, buf, 0, st.size, 0);
    const bytes = buf.subarray(0, got);
    if (!verifyImageMagic(bytes, mime)) {
      return { ok: false, reason: 'invalid_magic_bytes' };
    }
    return {
      ok: true,
      mime,
      bytes: bytes.length,
      dataUri: `data:${mime};base64,${bytes.toString('base64')}`,
    };
  } catch {
    return { ok: false, reason: 'read_failed' };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function parseMessagePayload(step) {
  const msg = step?.message;
  if (!msg || typeof msg !== 'object') return null;
  const textParts = Array.isArray(msg.content)
    ? msg.content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text)
    : (typeof msg.text === 'string' ? [msg.text] : []);
  if (!textParts.length) return null;
  for (const text of textParts) {
    const parsed = parseLeadingJsonObject(text);
    if (parsed) return parsed;
  }
  const trimmed = textParts[0].trim();
  if (/^Error:/i.test(trimmed)) {
    const first = trimmed
      .replace(/^Error:\s*/i, '')
      .split(/\r?\n\s*\[Browser page text\b/i)[0]
      .split(/\r?\n/)[0]
      .trim();
    return { error: first || trimmed.replace(/^Error:\s*/i, '') };
  }
  return null;
}

function extractV7Meta(step, parsedMsg = null) {
  const candidates = [
    step?.v7,
    step?.meta?.v7,
    step?.receipt?.meta?.v7,
    step?.receipt?.v7,
    parsedMsg?.v7,
    parsedMsg?.meta?.v7,
  ];
  for (const cand of candidates) {
    if (cand && typeof cand === 'object') return cand;
  }
  return null;
}

function extractV7Outcome(step, parsedMsg = null) {
  const v7 = extractV7Meta(step, parsedMsg);
  const outcome = String(v7?.outcome ?? '').toLowerCase().trim();
  return VALID_V7_OUTCOMES.has(outcome) ? outcome : '';
}

function normalizeTerminalStatus(step, parsedMsg = null) {
  if (
    step?.privacyCurtain === true ||
    step?.kind === 'privacy_curtain' ||
    step?.receipt?.privacyCurtain === true ||
    parsedMsg?.privacyCurtain === true ||
    parsedMsg?.meta?.privacyCurtain === true
  ) {
    return 'privacy';
  }
  const v7 = extractV7Meta(step, parsedMsg);
  const v7Outcome = String(v7?.outcome ?? '').toLowerCase().trim();
  const v7Dispatch = String(v7?.dispatch ?? '').toLowerCase().trim();
  if (v7Outcome === 'confirmed') return 'observed';
  if (v7Outcome === 'rejected') return 'blocked';
  if (v7Outcome === 'unconfirmed') {
    if (isBenignSentDispatch(step, parsedMsg, v7)) return 'sent';
    return 'unconfirmed';
  }
  if (v7Outcome === 'pending' || v7Dispatch === 'sent') return 'sent';

  const raw = String(
    step?.receipt?.verification ??
    step?.verification ??
    parsedMsg?.verification ??
    step?.status ??
    '',
  ).toLowerCase().trim();
  if (raw === 'observed' || raw === 'confirmed' || raw === 'ok' || raw === 'completed') return 'observed';
  if (raw === 'sent' || raw === 'dispatched' || raw === 'pending') return 'sent';
  if (raw === 'unconfirmed' || raw === 'unknown' || raw === 'timeout') return 'unconfirmed';
  if (raw === 'blocked' || raw === 'rejected' || raw === 'failed' || raw === 'error' || raw === 'denied') return 'blocked';
  if (step?.ok === false || Boolean(step?.errorCode) || Boolean(parsedMsg?.error)) return 'blocked';
  const isSucceeded = step?.ok === true || (step?.ok !== false && parsedMsg?.ok === true);
  if (isSucceeded && !step?.error) {
    const toolName = shortToolName(step?.tool ?? step?.name ?? '');
    const actionName = String(parsedMsg?.action ?? '').toLowerCase().trim();
    const isCompletedBatch = toolName === 'batch' && (
      (parsedMsg?.ok === true && parsedMsg?.stopReason === 'completed') ||
      (parsedMsg?.ok === true && actionName === 'test_case') ||
      step?.args?.experience !== undefined ||
      step?.args?.recipe !== undefined
    );
    if (
      toolName === 'wait' ||
      toolName === 'list_windows' ||
      toolName === 'health' ||
      toolName === 'snapshot' ||
      toolName === 'screenshot' ||
      toolName === 'accessibility_tree' ||
      toolName === 'find' ||
      toolName === 'element_info' ||
      toolName === 'ocr' ||
      toolName === 'wait_for' ||
      toolName === 'tools' ||
      actionName === 'wait' ||
      actionName === 'experience' ||
      actionName === 'recipe' ||
      isCompletedBatch
    ) {
      return 'observed';
    }
  }
  return 'unconfirmed';
}

function safeArtifactBasename(raw, safeText) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const cleaned = raw
    .replace(UNICODE_BIDI_RE, '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\?[^\s]*/g, '')
    .replace(/#[^\s]*/g, '')
    .trim();
  if (!cleaned) return '';
  const base = cleaned.split(/[\\/]+/).filter(Boolean).at(-1) || '';
  if (!base || base === '.' || base === '..') return '';
  const redacted = safeText(base).replace(UNICODE_BIDI_RE, '').trim();
  if (!redacted || redacted === '<path>' || redacted === '<url>' || redacted === '<redacted diagnostic entry>') {
    return '';
  }
  return redacted.slice(0, 96);
}

function safeArtifactDirLabel(item, safeText) {
  const explicitDir = item?.sourceDir ?? item?.directory ?? item?.dirLabel;
  const fullPath = item?.verifiedPath ?? item?.path;
  const extractParentSegment = (raw, isFilePath) => {
    if (typeof raw !== 'string' || !raw.trim()) return '';
    const cleaned = raw
      .replace(UNICODE_BIDI_RE, '')
      .replace(/[\x00-\x1f\x7f]+/g, ' ')
      .replace(/\?[^\s]*/g, '')
      .replace(/#[^\s]*/g, '')
      .trim();
    if (!cleaned) return '';
    const parts = cleaned.split(/[\\/]+/).filter(Boolean);
    const dirIdx = isFilePath ? parts.length - 2 : parts.length - 1;
    if (dirIdx < 0) return '';
    const candidate = parts[dirIdx];
    if (!candidate || candidate === '.' || candidate === '..' || /^[A-Za-z]:$/.test(candidate)) return '';
    const lower = candidate.toLowerCase();
    if (GENERIC_DIR_SEGMENTS.has(lower)) return '';
    // Never expose the OS username segment immediately following Users/ or home/.
    const prevLower = dirIdx > 0 ? parts[dirIdx - 1].toLowerCase() : '';
    if (prevLower === 'users' || prevLower === 'home') return '';
    // Also skip drive letter segment right after /mnt/.
    if (prevLower === 'mnt' && /^[a-z]$/.test(lower)) return '';
    const redacted = safeText(candidate).replace(UNICODE_BIDI_RE, '').trim();
    if (
      !redacted ||
      redacted === '<path>' ||
      redacted === '<url>' ||
      redacted === '<user>' ||
      redacted === '<computer>' ||
      redacted === '<secret>' ||
      redacted === '<redacted diagnostic entry>'
    ) {
      return '';
    }
    return redacted.slice(0, 48);
  };

  if (typeof explicitDir === 'string' && explicitDir.trim()) {
    const label = extractParentSegment(explicitDir, false);
    if (label) return label;
  }
  if (typeof fullPath === 'string' && fullPath.trim()) {
    return extractParentSegment(fullPath, true);
  }
  return '';
}

function safeSourceLane(raw) {
  const text = String(raw ?? '').trim();
  return SOURCE_LANE_RE.test(text) ? text : '';
}

function normalizeArtifactEntry(item, safeText, stepNo = null) {
  if (!item || typeof item !== 'object') return null;
  const rawId = String(item.artifactId ?? item.id ?? item.recordId ?? '').trim();
  const id = ARTIFACT_ID_RE.test(rawId) ? rawId : '';
  const basename = safeArtifactBasename(
    item.basename ?? item.fileName ?? item.filename ?? item.suggestedFilename ?? item.name ?? item.verifiedPath ?? item.path,
    safeText,
  );
  if (!id && !basename) return null;
  const sourceDir = safeArtifactDirLabel(item, safeText);
  const sourceLane = safeSourceLane(item.sourceLane);
  return {
    id,
    basename,
    executableRisk: Boolean(item.executableRisk),
    sourceDir,
    sourceLane,
    stepNo,
  };
}

// Reconcile verified artifacts without colliding distinct non-empty IDs (R3-07):
// 1. Two non-empty distinct IDs ALWAYS stay as two independent records (preserving their own
//    step ownership, directory source, and executableRisk flag), even when sharing a basename.
// 2. Same non-empty ID appearing multiple times merges/deduplicates cleanly.
// 3. A missing-ID entry only inherits an ID by basename when that basename maps to a SINGLE
//    unique non-empty ID across the batch (and does not conflict on explicit sourceDir).
function reconcileVerifiedArtifacts(rawEntries) {
  const idsByBasename = new Map();
  const dirsById = new Map();
  for (const art of rawEntries) {
    if (!art) continue;
    if (art.id && art.basename) {
      const bnKey = art.basename.toLowerCase();
      let set = idsByBasename.get(bnKey);
      if (!set) {
        set = new Set();
        idsByBasename.set(bnKey, set);
      }
      set.add(art.id);
    }
    if (art.id && art.sourceDir) {
      let dirSet = dirsById.get(art.id);
      if (!dirSet) {
        dirSet = new Set();
        dirsById.set(art.id, dirSet);
      }
      dirSet.add(art.sourceDir.toLowerCase());
    }
  }

  const out = [];
  const byId = new Map();
  const byNameless = new Map();

  const mergeInto = (idx, art, resolvedId) => {
    const prev = out[idx];
    const nextStepNos = prev.stepNos.slice();
    if (art.stepNo !== null && art.stepNo !== undefined && !nextStepNos.includes(art.stepNo)) {
      nextStepNos.push(art.stepNo);
    }
    out[idx] = {
      id: prev.id || resolvedId,
      basename: prev.basename || art.basename,
      executableRisk: prev.executableRisk || Boolean(art.executableRisk),
      verifiedState: 'file_verified',
      stepNo: prev.stepNo ?? art.stepNo ?? null,
      stepNos: nextStepNos,
      ...(prev.sourceDir || art.sourceDir ? { sourceDir: prev.sourceDir || art.sourceDir } : {}),
      ...(prev.sourceLane || art.sourceLane ? { sourceLane: prev.sourceLane || art.sourceLane } : {}),
    };
  };

  for (const art of rawEntries) {
    if (!art) continue;
    let effectiveId = art.id;
    if (!effectiveId && art.basename) {
      const candidates = idsByBasename.get(art.basename.toLowerCase());
      if (candidates && candidates.size === 1) {
        const [onlyId] = candidates;
        const idDirs = dirsById.get(onlyId);
        const dirConflict = Boolean(art.sourceDir && idDirs && idDirs.size > 0 && !idDirs.has(art.sourceDir.toLowerCase()));
        if (!dirConflict) {
          effectiveId = onlyId;
        }
      }
    }

    if (effectiveId) {
      const existingIdx = byId.get(effectiveId);
      if (existingIdx !== undefined) {
        mergeInto(existingIdx, art, effectiveId);
      } else {
        const idx = out.length;
        out.push({
          id: effectiveId,
          basename: art.basename,
          executableRisk: Boolean(art.executableRisk),
          verifiedState: 'file_verified',
          stepNo: art.stepNo ?? null,
          stepNos: art.stepNo !== null && art.stepNo !== undefined ? [art.stepNo] : [],
          ...(art.sourceDir ? { sourceDir: art.sourceDir } : {}),
          ...(art.sourceLane ? { sourceLane: art.sourceLane } : {}),
        });
        byId.set(effectiveId, idx);
      }
      continue;
    }

    const bnKey = art.basename.toLowerCase();
    const namelessKey = art.sourceDir ? `bn:${bnKey}|dir:${art.sourceDir.toLowerCase()}` : `bn:${bnKey}`;
    const existingIdx = byNameless.get(namelessKey);
    if (existingIdx !== undefined) {
      mergeInto(existingIdx, art, '');
    } else {
      const idx = out.length;
      out.push({
        id: '',
        basename: art.basename,
        executableRisk: Boolean(art.executableRisk),
        verifiedState: 'file_verified',
        stepNo: art.stepNo ?? null,
        stepNos: art.stepNo !== null && art.stepNo !== undefined ? [art.stepNo] : [],
        ...(art.sourceDir ? { sourceDir: art.sourceDir } : {}),
        ...(art.sourceLane ? { sourceLane: art.sourceLane } : {}),
      });
      byNameless.set(namelessKey, idx);
    }
  }

  return out;
}

function collectVerifiedArtifactsFromSource(source, safeText, rawOut, stepNo = null) {
  if (!source || typeof source !== 'object') return;
  const pushOne = (item) => {
    const norm = normalizeArtifactEntry(item, safeText, stepNo);
    if (norm) rawOut.push(norm);
  };

  for (const list of [source.verifiedArtifacts, source.meta?.verifiedArtifacts]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item && typeof item === 'object' && item.file && item.file !== 'verified' && item.uiProjection !== 'file_verified') {
        continue;
      }
      pushOne(item);
    }
  }
  for (const list of [source.downloads, source.meta?.downloads]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      if (item.file === 'verified' || item.uiProjection === 'file_verified') {
        pushOne(item);
      }
    }
  }
  for (const reg of [
    source.registeredArtifact,
    source.meta?.registeredArtifact,
    ...(Array.isArray(source.registeredArtifacts) ? source.registeredArtifacts : []),
    ...(Array.isArray(source.meta?.registeredArtifacts) ? source.meta.registeredArtifacts : []),
  ]) {
    if (reg && typeof reg === 'object') pushOne(reg);
  }
}

function extractStepVerifiedArtifacts(step, receipt, parsedMsg, safeText, stepNo = null) {
  const rawEntries = [];
  collectVerifiedArtifactsFromSource(step, safeText, rawEntries, stepNo);
  collectVerifiedArtifactsFromSource(receipt, safeText, rawEntries, stepNo);
  collectVerifiedArtifactsFromSource(parsedMsg, safeText, rawEntries, stepNo);
  return reconcileVerifiedArtifacts(rawEntries);
}

function stepArgsContainArtifactRef(args) {
  if (!args || typeof args !== 'object') return false;
  for (const key of ['value', 'text', 'arguments', 'path', 'paths', 'target']) {
    const val = args[key];
    if (typeof val === 'string' && ARTIFACT_REF_RE.test(val)) return true;
    if (Array.isArray(val) && val.some((x) => typeof x === 'string' && ARTIFACT_REF_RE.test(x))) return true;
  }
  return false;
}

function normalizeStepLane(step, receipt, parsedMsg, v7, osDialog, privacyCurtain) {
  const explicit = step?.lane ?? receipt?.lane ?? parsedMsg?.lane ?? parsedMsg?.meta?.lane;
  if (explicit === 'browser' || explicit === 'desktop' || explicit === 'bridge') return explicit;
  if (
    step?.channel === 'bridge' ||
    parsedMsg?.channel === 'bridge' ||
    Boolean(osDialog) ||
    stepArgsContainArtifactRef(step?.args ?? step?.arguments)
  ) {
    return 'bridge';
  }
  const backend = String(v7?.backend ?? '').toLowerCase();
  const args = step?.args ?? step?.arguments ?? {};
  const isBrowserEl = typeof args?.elementId === 'string' && /^(?:web:)?(?:t[0-9a-z]+:|(?:b[0-9a-z]+|dsh):new-tab|(?:b[0-9a-z]+):connect|\$alias:)/.test(args.elementId);
  if (
    step?.channel === 'browser' ||
    parsedMsg?.channel === 'browser' ||
    BROWSER_V7_BACKENDS.has(backend) ||
    (args?.browserTab !== undefined && args?.browserTab !== 'desktop') ||
    isBrowserEl ||
    Boolean(step?.origin || receipt?.deliveredTo?.origin || receipt?.origin || parsedMsg?.tab)
  ) {
    return 'browser';
  }
  if (
    step?.channel === 'desktop' ||
    parsedMsg?.channel === 'desktop' ||
    DESKTOP_V7_BACKENDS.has(backend) ||
    Boolean(step?.desktopWindow || step?.windowTitle || step?.processName || parsedMsg?.window || parsedMsg?.deliveredTo)
  ) {
    return 'desktop';
  }
  if (privacyCurtain) return 'bridge';
  return 'desktop';
}

function computeRelativeBox(rect, viewport) {
  if (!rect || typeof rect !== 'object') return null;
  const x = Number(rect.x ?? rect.left);
  const y = Number(rect.y ?? rect.top);
  const w = Number(rect.w ?? rect.width ?? (Number.isFinite(Number(rect.right)) && Number.isFinite(x) ? Number(rect.right) - x : NaN));
  const h = Number(rect.h ?? rect.height ?? (Number.isFinite(Number(rect.bottom)) && Number.isFinite(y) ? Number(rect.bottom) - y : NaN));
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null;

  const vw = Number(viewport?.width ?? viewport?.w ?? rect.viewportWidth);
  const vh = Number(viewport?.height ?? viewport?.h ?? rect.viewportHeight);
  const vx = Number.isFinite(Number(viewport?.x ?? viewport?.left)) ? Number(viewport?.x ?? viewport?.left) : 0;
  const vy = Number.isFinite(Number(viewport?.y ?? viewport?.top)) ? Number(viewport?.y ?? viewport?.top) : 0;

  let x1Pct, y1Pct, x2Pct, y2Pct;
  if (rect.normalized === true) {
    x1Pct = x * 100;
    y1Pct = y * 100;
    x2Pct = (x + w) * 100;
    y2Pct = (y + h) * 100;
  } else if (Number.isFinite(vw) && Number.isFinite(vh) && vw > 0 && vh > 0) {
    const rx = x - vx;
    const ry = y - vy;
    x1Pct = (rx / vw) * 100;
    y1Pct = (ry / vh) * 100;
    x2Pct = ((rx + w) / vw) * 100;
    y2Pct = ((ry + h) / vh) * 100;
  } else if (x >= 0 && y >= 0 && x <= 1 && y <= 1 && w <= 1 && h <= 1) {
    x1Pct = x * 100;
    y1Pct = y * 100;
    x2Pct = (x + w) * 100;
    y2Pct = (y + h) * 100;
  } else {
    return null;
  }

  const clampPct = (n) => Math.max(0, Math.min(100, n));
  const left = clampPct(x1Pct);
  const top = clampPct(y1Pct);
  const right = clampPct(x2Pct);
  const bottom = clampPct(y2Pct);
  const width = Math.max(0, right - left);
  const height = Math.max(0, bottom - top);
  if (width <= 0 || height <= 0) return null;

  return {
    left: left.toFixed(2),
    top: top.toFixed(2),
    width: width.toFixed(2),
    height: height.toFixed(2),
  };
}

function computeRelativePoint(point, viewport) {
  if (!point || typeof point !== 'object') return null;
  const x = Number(point.x);
  const y = Number(point.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const vw = Number(viewport?.width ?? viewport?.w);
  const vh = Number(viewport?.height ?? viewport?.h);
  if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) return null;
  const vx = Number.isFinite(Number(viewport?.x ?? viewport?.left)) ? Number(viewport?.x ?? viewport?.left) : 0;
  const vy = Number.isFinite(Number(viewport?.y ?? viewport?.top)) ? Number(viewport?.y ?? viewport?.top) : 0;
  const clamp = (n) => Math.max(0, Math.min(100, n));
  return {
    left: clamp(((x - vx) / vw) * 100).toFixed(2),
    top: clamp(((y - vy) / vh) * 100).toFixed(2),
  };
}

function shortToolName(name) {
  return String(name ?? 'action').replace(/^(?:mcp__[^_]+__)?windows_computer_use_/, '');
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

function mergeStepObjects(clientStep, serverStep) {
  if (!clientStep || typeof clientStep !== 'object') return serverStep;
  if (!serverStep || typeof serverStep !== 'object') return clientStep;

  const clientReceipt = clientStep.receipt && typeof clientStep.receipt === 'object' ? clientStep.receipt : {};
  const serverReceipt = serverStep.receipt && typeof serverStep.receipt === 'object' ? serverStep.receipt : {};

  const serverDur = Number(serverReceipt.durationMs ?? serverStep.durationMs);
  const clientDur = Number(clientReceipt.durationMs ?? clientStep.durationMs);
  const durationMs = Number.isFinite(serverDur) && serverDur > 0
    ? serverDur
    : (Number.isFinite(clientDur) && clientDur > 0
      ? clientDur
      : (Number.isFinite(serverDur) && serverDur >= 0
        ? serverDur
        : (Number.isFinite(clientDur) && clientDur >= 0 ? clientDur : undefined)));

  const screenshotPath =
    serverStep.screenshotPath ??
    serverReceipt.screenshot?.path ??
    clientStep.screenshotPath ??
    clientReceipt.screenshot?.path ??
    undefined;

  const targetBox =
    serverStep.targetBox ??
    serverReceipt.targetBox ??
    clientStep.targetBox ??
    clientReceipt.targetBox ??
    undefined;

  const serverV7 = serverStep.v7 ?? serverStep.meta?.v7 ?? serverReceipt.meta?.v7;
  const clientV7 = clientStep.v7 ?? clientStep.meta?.v7 ?? clientReceipt.meta?.v7;
  const v7 = serverV7 && typeof serverV7 === 'object' && clientV7 && typeof clientV7 === 'object'
    ? { ...clientV7, ...serverV7 }
    : (serverV7 ?? clientV7);

  const privacyCurtain = Boolean(
    serverStep.privacyCurtain === true ||
    serverStep.kind === 'privacy_curtain' ||
    clientStep.privacyCurtain === true ||
    clientStep.kind === 'privacy_curtain',
  );

  const mergedArtifacts = [];
  for (const list of [serverStep.verifiedArtifacts, clientStep.verifiedArtifacts]) {
    if (Array.isArray(list)) mergedArtifacts.push(...list);
  }

  const mergedReceipt = (Object.keys(clientReceipt).length > 0 || Object.keys(serverReceipt).length > 0)
    ? {
      ...clientReceipt,
      ...serverReceipt,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(screenshotPath ? { screenshot: { ...(clientReceipt.screenshot || {}), ...(serverReceipt.screenshot || {}), path: screenshotPath } } : {}),
    }
    : undefined;

  const hasNonEmptyObject = (obj) => obj && typeof obj === 'object' && Object.keys(obj).length > 0;
  const mergedArgs = hasNonEmptyObject(serverStep.args)
    ? serverStep.args
    : (clientStep.args ?? clientStep.arguments ?? serverStep.args);

  return {
    ...clientStep,
    ...serverStep,
    id: clientStep.id ?? serverStep.id,
    seq: clientStep.seq ?? serverStep.seq ?? serverStep.index,
    name: clientStep.name ?? serverStep.name ?? serverStep.tool,
    tool: serverStep.tool ?? clientStep.tool ?? shortToolName(clientStep.name),
    args: mergedArgs,
    ...(serverStep.ok === false && String(clientStep.status ?? '').toLowerCase() === 'completed' ? { status: 'error' } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(screenshotPath ? { screenshotPath } : {}),
    ...(targetBox ? { targetBox } : {}),
    ...(serverStep.viewport || clientStep.viewport ? { viewport: serverStep.viewport ?? clientStep.viewport } : {}),
    ...(serverStep.clickPoint || clientStep.clickPoint ? { clickPoint: serverStep.clickPoint ?? clientStep.clickPoint } : {}),
    ...(v7 !== undefined ? { v7 } : {}),
    ...(privacyCurtain ? { privacyCurtain: true } : {}),
    ...(mergedArtifacts.length > 0 ? { verifiedArtifacts: mergedArtifacts } : {}),
    ...(serverStep.origin || clientStep.origin ? { origin: serverStep.origin ?? clientStep.origin } : {}),
    ...(serverStep.pageTitle || clientStep.pageTitle ? { pageTitle: serverStep.pageTitle ?? clientStep.pageTitle } : {}),
    ...(serverStep.windowTitle || clientStep.windowTitle ? { windowTitle: serverStep.windowTitle ?? clientStep.windowTitle } : {}),
    ...(serverStep.processName || clientStep.processName ? { processName: serverStep.processName ?? clientStep.processName } : {}),
    ...(serverStep.desktopWindow || clientStep.desktopWindow ? { desktopWindow: serverStep.desktopWindow ?? clientStep.desktopWindow } : {}),
    ...(serverStep.elementName || clientStep.elementName ? { elementName: serverStep.elementName ?? clientStep.elementName } : {}),
    ...(serverStep.changesSummary || clientStep.changesSummary ? { changesSummary: serverStep.changesSummary ?? clientStep.changesSummary } : {}),
    ...(serverStep.osDialog || clientStep.osDialog ? { osDialog: serverStep.osDialog ?? clientStep.osDialog } : {}),
    ...(serverStep.sanitizedInvisibleCount || clientStep.sanitizedInvisibleCount
      ? { sanitizedInvisibleCount: serverStep.sanitizedInvisibleCount ?? clientStep.sanitizedInvisibleCount }
      : {}),
    ...(serverStep.lane || clientStep.lane ? { lane: serverStep.lane ?? clientStep.lane } : {}),
    ...(serverStep.errorCode || clientStep.errorCode ? { errorCode: serverStep.errorCode ?? clientStep.errorCode } : {}),
    ...(serverStep.error || clientStep.error ? { error: serverStep.error ?? clientStep.error } : {}),
    ...(serverStep.dirtyEdits || clientStep.dirtyEdits ? { dirtyEdits: serverStep.dirtyEdits ?? clientStep.dirtyEdits } : {}),
    ...(serverStep.causalSummary || clientStep.causalSummary ? { causalSummary: serverStep.causalSummary ?? clientStep.causalSummary } : {}),
    ...(serverStep.causalBehavior || clientStep.causalBehavior ? { causalBehavior: serverStep.causalBehavior ?? clientStep.causalBehavior } : {}),
    ...(serverStep.causal || clientStep.causal ? { causal: serverStep.causal ?? clientStep.causal } : {}),
    ...(serverStep.causalLines || clientStep.causalLines ? { causalLines: serverStep.causalLines ?? clientStep.causalLines } : {}),
    ...(serverStep.causalChain || clientStep.causalChain ? { causalChain: serverStep.causalChain ?? clientStep.causalChain } : {}),
    ...(serverStep.precondition !== undefined || clientStep.precondition !== undefined ? { precondition: serverStep.precondition ?? clientStep.precondition } : {}),
    ...(serverStep.skippedByPrecondition || clientStep.skippedByPrecondition ? { skippedByPrecondition: true } : {}),
    ...(serverStep.pendingSafetyChecks || clientStep.pendingSafetyChecks ? { pendingSafetyChecks: serverStep.pendingSafetyChecks ?? clientStep.pendingSafetyChecks } : {}),
    ...(serverStep.validationErrors || clientStep.validationErrors ? { validationErrors: serverStep.validationErrors ?? clientStep.validationErrors } : {}),
    ...(serverStep.blockingOverlay || clientStep.blockingOverlay ? { blockingOverlay: serverStep.blockingOverlay ?? clientStep.blockingOverlay } : {}),
    ...(serverStep.batchContinuation || clientStep.batchContinuation ? { batchContinuation: serverStep.batchContinuation ?? clientStep.batchContinuation } : {}),
    ...(serverStep.workingAnchor || clientStep.workingAnchor ? { workingAnchor: serverStep.workingAnchor ?? clientStep.workingAnchor } : {}),
    ...(serverStep.readImageCompactedCount || clientStep.readImageCompactedCount ? { readImageCompactedCount: serverStep.readImageCompactedCount ?? clientStep.readImageCompactedCount } : {}),
    ...(serverStep.compacted || clientStep.compacted ? { compacted: true } : {}),
    ...(serverStep.imageCompacted || clientStep.imageCompacted ? { imageCompacted: true } : {}),
    ...(serverStep.verification || clientStep.verification ? { verification: serverStep.verification ?? clientStep.verification } : {}),
    ...(clientStep.message ? { message: clientStep.message } : {}),
    ...(mergedReceipt ? { receipt: mergedReceipt } : {}),
  };
}

export function mergeTurnSteps(clientSteps, serverSteps) {
  const hasClient = Array.isArray(clientSteps) && clientSteps.length > 0;
  const hasServer = Array.isArray(serverSteps) && serverSteps.length > 0;
  if (!hasClient && !hasServer) return [];
  if (!hasClient) return serverSteps.slice();
  if (!hasServer) return clientSteps.slice();

  const usedServer = new Set();
  let serverCursor = 0;

  return clientSteps.map((cStep, idx) => {
    const cTool = shortToolName(cStep?.tool ?? cStep?.name ?? '');
    let matchIdx = -1;

    // 1. Exact id match when both sides carry call IDs.
    if (cStep?.id !== undefined && cStep?.id !== null && cStep?.id !== '') {
      matchIdx = serverSteps.findIndex(
        (sStep, sIdx) => !usedServer.has(sIdx) && sStep?.id !== undefined && String(sStep.id) === String(cStep.id),
      );
    }

    // 2. Exact 1-based seq / index match with same short tool name.
    const cSeq = Number(cStep?.seq ?? cStep?.index);
    if (matchIdx < 0 && Number.isInteger(cSeq) && cSeq > 0) {
      matchIdx = serverSteps.findIndex((sStep, sIdx) => {
        if (usedServer.has(sIdx)) return false;
        const sSeq = Number(sStep?.index ?? sStep?.seq ?? (sIdx + 1));
        return sSeq === cSeq && shortToolName(sStep?.tool ?? sStep?.name ?? '') === cTool;
      });
    }

    // 3. Same-position match with matching tool name.
    if (
      matchIdx < 0 &&
      idx < serverSteps.length &&
      !usedServer.has(idx) &&
      shortToolName(serverSteps[idx]?.tool ?? serverSteps[idx]?.name ?? '') === cTool
    ) {
      matchIdx = idx;
    }

    // 4. Forward cursor scan for matching short tool name.
    if (matchIdx < 0) {
      for (let sIdx = serverCursor; sIdx < serverSteps.length; sIdx++) {
        if (usedServer.has(sIdx)) continue;
        if (shortToolName(serverSteps[sIdx]?.tool ?? serverSteps[sIdx]?.name ?? '') === cTool) {
          matchIdx = sIdx;
          break;
        }
      }
    }

    // 5. Fallback positional match if counts align cleanly.
    if (matchIdx < 0 && clientSteps.length === serverSteps.length && !usedServer.has(idx)) {
      matchIdx = idx;
    }

    if (matchIdx >= 0) {
      usedServer.add(matchIdx);
      serverCursor = Math.max(serverCursor, matchIdx + 1);
      return mergeStepObjects(cStep, serverSteps[matchIdx]);
    }
    return cStep;
  });
}

function stepsLookCompatible(clientSteps, serverSteps) {
  if (!Array.isArray(clientSteps) || !clientSteps.length) return true;
  if (!Array.isArray(serverSteps) || !serverSteps.length) return false;
  let matched = 0;
  let cursor = 0;
  for (const cStep of clientSteps) {
    const cTool = shortToolName(cStep?.tool ?? cStep?.name ?? '');
    for (let i = cursor; i < serverSteps.length; i++) {
      if (shortToolName(serverSteps[i]?.tool ?? serverSteps[i]?.name ?? '') === cTool) {
        matched += 1;
        cursor = i + 1;
        break;
      }
    }
  }
  return matched >= Math.ceil(clientSteps.length * 0.6);
}

const FILTER_EMPTY_SELECTORS = (() => {
  const statusList = ['all', ...TERMINAL_TAGS];
  const laneList = ['all', ...LANE_TAGS];
  const selectors = [];
  for (const s of statusList) {
    for (const l of laneList) {
      if (s === 'all' && l === 'all') continue;
      const sAttr = s === 'all' ? '' : `[data-status="${s}"]`;
      let cardMatch;
      if (l === 'all') {
        cardMatch = `>.wcu-card${sAttr}`;
      } else if (l === 'bridge') {
        cardMatch = `>.wcu-card${sAttr}[data-lane="bridge"],>.wcu-card${sAttr}[data-bridge="true"]`;
      } else {
        cardMatch = `>.wcu-card${sAttr}[data-lane="${l}"]`;
      }
      selectors.push(`#wcu-f-${s}:checked~#wcu-l-${l}:checked~.wcu-layout .wcu-cards:not(:has(${cardMatch})) .wcu-filter-empty`);
    }
  }
  return `${selectors.join(',')}{display:block}`;
})();

// 100% static CSS — zero dynamic interpolation, works with zero JS under strict CSP.
const REPORT_CSS = `
:root{--bg:#0f141b;--panel:#161d26;--panel2:#1c2530;--fg:#e8eef6;--muted:#93a1b5;--line:#283444;--obs:#22c55e;--sent:#38bdf8;--unc:#f59e0b;--blk:#f87171;--priv:#c4b5fd;--accent:#60a5fa;--bridge:#a78bfa;--pill-fg:#0b1220}
@media (prefers-color-scheme:light){:root{--bg:#f4f7fb;--panel:#ffffff;--panel2:#f8fafc;--fg:#111827;--muted:#4b5563;--line:#d8e0ea;--obs:#15803d;--sent:#0369a1;--unc:#b45309;--blk:#b91c1c;--priv:#6d28d9;--accent:#2563eb;--bridge:#6d28d9;--pill-fg:#ffffff}}
*{box-sizing:border-box}
body{margin:0;padding:0;background:var(--bg);color:var(--fg);font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}
#wcu-theme-light:checked~.wcu-page{--bg:#f4f7fb;--panel:#ffffff;--panel2:#f8fafc;--fg:#111827;--muted:#4b5563;--line:#d8e0ea;--obs:#15803d;--sent:#0369a1;--unc:#b45309;--blk:#b91c1c;--priv:#6d28d9;--accent:#2563eb;--bridge:#6d28d9;--pill-fg:#ffffff}
body:has(#wcu-theme-light:checked){--bg:#f4f7fb;--fg:#111827}
.wcu-theme-to-dark{display:none}
#wcu-theme-light:checked~.wcu-page .wcu-theme-to-light{display:none}
#wcu-theme-light:checked~.wcu-page .wcu-theme-to-dark{display:inline}
@media (prefers-color-scheme:light){
  #wcu-theme-light:checked~.wcu-page{--bg:#0f141b;--panel:#161d26;--panel2:#1c2530;--fg:#e8eef6;--muted:#93a1b5;--line:#283444;--obs:#22c55e;--sent:#38bdf8;--unc:#f59e0b;--blk:#f87171;--priv:#c4b5fd;--accent:#60a5fa;--bridge:#a78bfa;--pill-fg:#0b1220}
  body:has(#wcu-theme-light:checked){--bg:#0f141b;--fg:#e8eef6}
  .wcu-theme-to-light{display:none}
  .wcu-theme-to-dark{display:inline}
  #wcu-theme-light:checked~.wcu-page .wcu-theme-to-light{display:inline}
  #wcu-theme-light:checked~.wcu-page .wcu-theme-to-dark{display:none}
}
.wcu-page{min-height:100vh;padding:20px;background:var(--bg);color:var(--fg)}
.wcu-wrap{max-width:1200px;margin:0 auto}
.wcu-head{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:16px 20px;margin-bottom:14px}
.wcu-head-top{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;margin-bottom:6px}
.wcu-head-actions{display:inline-flex;flex-wrap:wrap;align-items:center;gap:8px}
.wcu-head h1{margin:0;font-size:18px;line-height:1.35;overflow-wrap:anywhere}
.wcu-theme-toggle{cursor:pointer;display:inline-flex;align-items:center;gap:5px;padding:4px 10px;border-radius:999px;border:1px solid var(--line);background:var(--panel2);color:var(--muted);font-size:12px;user-select:none}
#wcu-theme-light:checked~.wcu-page .wcu-theme-toggle{border-color:var(--accent);color:var(--accent);font-weight:600}
.wcu-jump-anomaly{display:inline-flex;align-items:center;gap:6px;padding:4px 12px;border-radius:999px;border:1px solid var(--blk);background:rgba(248,113,113,.14);color:var(--blk);font-size:12.5px;font-weight:600;text-decoration:none}
.wcu-jump-anomaly:hover{background:var(--blk);color:var(--pill-fg)}
.wcu-meta{display:flex;flex-wrap:wrap;gap:12px;align-items:center;color:var(--muted);font-size:12.5px}
.wcu-handoff-strip{background:var(--panel);border:1px solid var(--line);border-left:3px solid var(--bridge);border-radius:12px;padding:12px 16px;margin-bottom:14px}
.wcu-handoff-strip h2{margin:0 0 8px;font-size:13px;color:var(--bridge);font-weight:700}
.wcu-dirty-strip{background:var(--panel);border:1px solid var(--line);border-left:3px solid var(--unc);border-radius:12px;padding:12px 16px;margin-bottom:14px}
.wcu-dirty-strip h2{margin:0 0 4px;font-size:13px;color:var(--unc);font-weight:700}
.wcu-dirty-note{margin:0 0 8px;font-size:12px;color:var(--muted)}
.wcu-telemetry-strip{display:flex;flex-wrap:wrap;align-items:center;gap:8px;background:var(--panel);border:1px solid var(--line);border-left:3px solid var(--accent);border-radius:12px;padding:10px 14px;margin-bottom:14px}
.wcu-anchor-chip{display:inline-flex;flex-wrap:wrap;align-items:center;gap:6px;padding:4px 10px;border-radius:8px;border:1px solid var(--line);background:var(--panel2);font-size:12px;max-width:100%}
.wcu-chip-label{font-weight:700;color:var(--accent);font-family:ui-monospace,Consolas,monospace;font-size:11.5px}
.wcu-anchor-text{color:var(--fg);font-family:ui-monospace,Consolas,monospace;font-size:11.5px;overflow-wrap:anywhere}
.wcu-compacted-chip{color:var(--sent);border-color:var(--sent)}
.wcu-precond-badge{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11.5px;font-weight:600;border:1px solid var(--obs);color:var(--obs);background:var(--panel2);font-family:ui-monospace,Consolas,monospace}
.wcu-safety-badge{color:var(--blk);border-color:var(--blk);background:rgba(248,113,113,.12)}
.wcu-validation-badge{color:var(--unc);border-color:var(--unc);background:rgba(245,158,11,.12)}
.wcu-overlay-badge{color:var(--blk);border-color:var(--unc);background:rgba(245,158,11,.12)}
.wcu-continuation-badge{color:var(--sent);border-color:var(--sent);background:rgba(56,189,248,.12)}
.wcu-causal-strip{background:var(--panel);border:1px solid var(--line);border-left:3px solid var(--sent);border-radius:12px;padding:12px 16px;margin-bottom:14px}
.wcu-causal-strip h2{margin:0 0 8px;font-size:13px;color:var(--sent);font-weight:700}
.wcu-causal-list{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px;font-size:12.5px}
.wcu-causal-line{color:var(--fg)}
.wcu-artifact-list{display:flex;flex-wrap:wrap;gap:8px;list-style:none;margin:0;padding:0}
.wcu-artifact-chip{display:inline-flex;flex-wrap:wrap;align-items:center;gap:6px;padding:5px 10px;border-radius:8px;border:1px solid var(--line);background:var(--panel2);font-size:12.5px}
.wcu-artifact-name{font-family:ui-monospace,Consolas,monospace;font-weight:600}
.wcu-artifact-id{color:var(--muted);font-size:11.5px;font-family:ui-monospace,Consolas,monospace}
.wcu-artifact-dir{color:var(--muted);font-size:11.5px;padding:1px 6px;border-radius:4px;border:1px solid var(--line);background:var(--panel)}
.wcu-artifact-step{color:var(--accent);text-decoration:none;font-size:12px}
.wcu-artifact-step:hover{text-decoration:underline}
.wcu-pill{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;font-size:12px;font-weight:600;border:1px solid var(--line);background:var(--panel2)}
.wcu-pill[data-status="observed"]{color:var(--obs);border-color:var(--obs)}
.wcu-pill[data-status="sent"]{color:var(--sent);border-color:var(--sent)}
.wcu-pill[data-status="unconfirmed"]{color:var(--unc);border-color:var(--unc)}
.wcu-pill[data-status="blocked"]{color:var(--blk);border-color:var(--blk)}
.wcu-pill[data-status="privacy"]{color:var(--priv);border-color:var(--priv)}
.wcu-lane-pill{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:11.5px;font-weight:600;border:1px solid var(--line);color:var(--muted);background:var(--panel2)}
.wcu-lane-pill[data-lane="browser"]{color:var(--sent);border-color:var(--sent)}
.wcu-lane-pill[data-lane="desktop"]{color:var(--obs);border-color:var(--obs)}
.wcu-lane-pill[data-lane="bridge"]{color:var(--bridge);border-color:var(--bridge)}
.wcu-filter-input{position:absolute;opacity:0;pointer-events:none}
.wcu-filter-bar{display:flex;flex-direction:column;gap:8px;margin-bottom:14px}
.wcu-filters,.wcu-lane-filters{display:flex;flex-wrap:wrap;gap:8px}
.wcu-filters label,.wcu-lane-filters label,.wcu-reset-chip{cursor:pointer;padding:4px 11px;border-radius:999px;border:1px solid var(--line);background:var(--panel);font-size:12.5px;color:var(--muted)}
.wcu-filter-active-bar{display:none;flex-wrap:wrap;align-items:center;gap:8px;padding:6px 12px;border-radius:8px;border:1px solid var(--line);background:var(--panel2);font-size:12px;color:var(--muted)}
.wcu-reset-chip{padding:2px 9px;font-size:12px;color:var(--accent);border-color:var(--accent)}
#wcu-f-all:checked~.wcu-filter-bar .wcu-filters label[for="wcu-f-all"],
#wcu-f-observed:checked~.wcu-filter-bar .wcu-filters label[for="wcu-f-observed"],
#wcu-f-sent:checked~.wcu-filter-bar .wcu-filters label[for="wcu-f-sent"],
#wcu-f-unconfirmed:checked~.wcu-filter-bar .wcu-filters label[for="wcu-f-unconfirmed"],
#wcu-f-blocked:checked~.wcu-filter-bar .wcu-filters label[for="wcu-f-blocked"],
#wcu-f-privacy:checked~.wcu-filter-bar .wcu-filters label[for="wcu-f-privacy"]{background:var(--accent);color:var(--pill-fg);border-color:var(--accent);font-weight:600}
#wcu-l-all:checked~.wcu-filter-bar .wcu-lane-filters label[for="wcu-l-all"],
#wcu-l-browser:checked~.wcu-filter-bar .wcu-lane-filters label[for="wcu-l-browser"],
#wcu-l-desktop:checked~.wcu-filter-bar .wcu-lane-filters label[for="wcu-l-desktop"],
#wcu-l-bridge:checked~.wcu-filter-bar .wcu-lane-filters label[for="wcu-l-bridge"]{background:var(--bridge);color:var(--pill-fg);border-color:var(--bridge);font-weight:600}
#wcu-f-observed:checked~.wcu-filter-bar .wcu-filter-active-bar,
#wcu-f-sent:checked~.wcu-filter-bar .wcu-filter-active-bar,
#wcu-f-unconfirmed:checked~.wcu-filter-bar .wcu-filter-active-bar,
#wcu-f-blocked:checked~.wcu-filter-bar .wcu-filter-active-bar,
#wcu-f-privacy:checked~.wcu-filter-bar .wcu-filter-active-bar,
#wcu-l-browser:checked~.wcu-filter-bar .wcu-filter-active-bar,
#wcu-l-desktop:checked~.wcu-filter-bar .wcu-filter-active-bar,
#wcu-l-bridge:checked~.wcu-filter-bar .wcu-filter-active-bar{display:flex}
#wcu-f-all:focus-visible~.wcu-filter-bar .wcu-filters label[for="wcu-f-all"],
#wcu-f-observed:focus-visible~.wcu-filter-bar .wcu-filters label[for="wcu-f-observed"],
#wcu-f-sent:focus-visible~.wcu-filter-bar .wcu-filters label[for="wcu-f-sent"],
#wcu-f-unconfirmed:focus-visible~.wcu-filter-bar .wcu-filters label[for="wcu-f-unconfirmed"],
#wcu-f-blocked:focus-visible~.wcu-filter-bar .wcu-filters label[for="wcu-f-blocked"],
#wcu-f-privacy:focus-visible~.wcu-filter-bar .wcu-filters label[for="wcu-f-privacy"],
#wcu-l-all:focus-visible~.wcu-filter-bar .wcu-lane-filters label[for="wcu-l-all"],
#wcu-l-browser:focus-visible~.wcu-filter-bar .wcu-lane-filters label[for="wcu-l-browser"],
#wcu-l-desktop:focus-visible~.wcu-filter-bar .wcu-lane-filters label[for="wcu-l-desktop"],
#wcu-l-bridge:focus-visible~.wcu-filter-bar .wcu-lane-filters label[for="wcu-l-bridge"]{outline:2px solid var(--accent);outline-offset:2px}
#wcu-f-observed[data-zero="true"]:not(:checked)~.wcu-filter-bar .wcu-filters label[for="wcu-f-observed"],
#wcu-f-sent[data-zero="true"]:not(:checked)~.wcu-filter-bar .wcu-filters label[for="wcu-f-sent"],
#wcu-f-unconfirmed[data-zero="true"]:not(:checked)~.wcu-filter-bar .wcu-filters label[for="wcu-f-unconfirmed"],
#wcu-f-blocked[data-zero="true"]:not(:checked)~.wcu-filter-bar .wcu-filters label[for="wcu-f-blocked"],
#wcu-f-privacy[data-zero="true"]:not(:checked)~.wcu-filter-bar .wcu-filters label[for="wcu-f-privacy"],
#wcu-l-browser[data-zero="true"]:not(:checked)~.wcu-filter-bar .wcu-lane-filters label[for="wcu-l-browser"],
#wcu-l-desktop[data-zero="true"]:not(:checked)~.wcu-filter-bar .wcu-lane-filters label[for="wcu-l-desktop"],
#wcu-l-bridge[data-zero="true"]:not(:checked)~.wcu-filter-bar .wcu-lane-filters label[for="wcu-l-bridge"]{display:none}
#wcu-f-observed:checked~.wcu-layout .wcu-step:not([data-status="observed"]),
#wcu-f-sent:checked~.wcu-layout .wcu-step:not([data-status="sent"]),
#wcu-f-unconfirmed:checked~.wcu-layout .wcu-step:not([data-status="unconfirmed"]),
#wcu-f-blocked:checked~.wcu-layout .wcu-step:not([data-status="blocked"]),
#wcu-f-privacy:checked~.wcu-layout .wcu-step:not([data-status="privacy"]),
#wcu-l-browser:checked~.wcu-layout .wcu-step:not([data-lane="browser"]),
#wcu-l-desktop:checked~.wcu-layout .wcu-step:not([data-lane="desktop"]),
#wcu-l-bridge:checked~.wcu-layout .wcu-step:not([data-lane="bridge"]):not([data-bridge="true"]){display:none}
.wcu-filter-empty{display:none;text-align:center;padding:24px 16px}
.wcu-filter-empty-actions{display:flex;justify-content:center;gap:8px;margin-top:10px;flex-wrap:wrap}
${FILTER_EMPTY_SELECTORS}
.wcu-layout{display:grid;grid-template-columns:290px 1fr;gap:16px;align-items:start}
@media (max-width:860px){.wcu-layout{grid-template-columns:1fr}.wcu-tree{position:static;max-height:45vh}}
.wcu-tree{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:12px;position:sticky;top:16px;max-height:calc(100vh - 32px);overflow-y:auto}
.wcu-tree h2{margin:0 0 10px;font-size:13.5px;color:var(--muted)}
.wcu-tree ol{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}
.wcu-tree-item{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:7px 9px;border-radius:8px;border:1px solid var(--line);background:var(--panel2);font-size:12.5px;text-decoration:none;color:var(--fg)}
.wcu-tree-item:hover{border-color:var(--accent)}
.wcu-tree-main{display:flex;flex-direction:column;gap:1px;min-width:0}
.wcu-tree-top{display:flex;align-items:center;gap:5px}
.wcu-tree-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--muted)}
.wcu-tree-dot[data-lane="browser"]{background:var(--sent)}
.wcu-tree-dot[data-lane="desktop"]{background:var(--obs)}
.wcu-tree-dot[data-lane="bridge"]{background:var(--bridge)}
.wcu-tree-sub{font-size:11px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:165px}
.wcu-cards{display:flex;flex-direction:column;gap:12px}
.wcu-card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px 16px}
.wcu-card[data-status="blocked"]{border-left:4px solid var(--blk)}
.wcu-card[data-status="unconfirmed"]{border-left:4px solid var(--unc)}
.wcu-card[data-status="privacy"]{border-left:3px solid var(--priv)}
.wcu-card.wcu-step:target{display:block!important;outline:2px solid var(--accent);outline-offset:2px}
.wcu-card-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:10px}
.wcu-step-idx{font-weight:700;color:var(--accent)}
.wcu-tool{font-family:ui-monospace,Consolas,monospace;font-weight:600;font-size:13px}
.wcu-dur{margin-left:auto;color:var(--muted);font-size:12px;font-variant-numeric:tabular-nums}
.wcu-privacy{padding:10px 12px;border-radius:8px;border:1px dashed var(--priv);background:var(--panel2);color:var(--priv);font-size:13px}
.wcu-kv{display:grid;grid-template-columns:110px 1fr;gap:4px 10px;font-size:12.5px;margin:8px 0}
.wcu-kv dt{color:var(--muted)}
.wcu-kv dd{margin:0;overflow-wrap:anywhere}
.wcu-err-explain{margin:6px 0 2px;padding:7px 10px;border-radius:8px;border:1px solid var(--blk);background:rgba(248,113,113,.09);font-size:12.5px;line-height:1.5;color:var(--fg)}
.wcu-err-tag{display:inline-block;margin-right:6px;padding:1px 6px;border-radius:4px;background:rgba(248,113,113,.18);color:var(--blk);font:600 11px/1.3 ui-monospace,Consolas,monospace}
.wcu-card details{margin-top:8px}
.wcu-card details>summary{cursor:pointer;color:var(--muted);font-size:12.5px;user-select:none;padding:2px 0}
.wcu-card details>summary:hover{color:var(--fg)}
.wcu-pre{margin:8px 0 0;padding:10px;border-radius:8px;background:var(--panel2);border:1px solid var(--line);font:12px/1.45 ui-monospace,Consolas,monospace;overflow-x:auto;white-space:pre-wrap;word-break:break-word}
.wcu-stage{position:relative;display:inline-block;max-width:100%;margin-top:10px;border:1px solid var(--line);border-radius:8px;overflow:hidden;background:#000}
.wcu-stage img{display:block;max-width:100%;height:auto}
.wcu-card[data-normal-step="true"] .wcu-stage img{max-height:480px;object-fit:contain}
.wcu-target-box{position:absolute;border:2px solid #ef4444;background:rgba(239,68,68,.16);box-shadow:0 0 0 1px rgba(255,255,255,.85),0 0 0 3px rgba(0,0,0,.55);box-sizing:border-box;pointer-events:none}
.wcu-click-point{position:absolute;width:12px;height:12px;margin:-6px 0 0 -6px;border-radius:50%;border:2px solid #fff;background:#ef4444;box-shadow:0 0 0 2px rgba(0,0,0,.5);pointer-events:none}
.wcu-note{margin-top:8px;font-size:12px;color:var(--muted)}
@media print{
  :root,.wcu-page{--bg:#ffffff;--panel:#ffffff;--panel2:#f8fafc;--fg:#111827;--muted:#4b5563;--line:#d8e0ea;--obs:#15803d;--sent:#0369a1;--unc:#b45309;--blk:#b91c1c;--priv:#6d28d9;--accent:#2563eb;--bridge:#6d28d9;--pill-fg:#ffffff;background:#ffffff;color:#111827}
  .wcu-page{padding:0}
  .wcu-filter-bar,.wcu-theme-toggle,.wcu-jump-anomaly{display:none!important}
  .wcu-layout{display:block}
  .wcu-tree{position:static;max-height:none;overflow:visible;margin-bottom:12px;page-break-after:avoid}
  .wcu-card{break-inside:avoid;margin-bottom:10px}
}
`.trim();

const ALREADY_DESCRIBED_RE = /^<(?:path|url|secret|user|computer|(?:\d+ (?:chars|items))|(?:test inputs|values path|devtools path|draftId|workflow ref) omitted|devtools json (?:\d+ chars )?omitted|object)>$/;

function preserveDescribedPlaceholders(rawArgs, described) {
  if (Array.isArray(rawArgs) && Array.isArray(described)) {
    for (let i = 0; i < rawArgs.length && i < described.length; i++) {
      if (typeof rawArgs[i] === 'string' && ALREADY_DESCRIBED_RE.test(rawArgs[i])) {
        described[i] = rawArgs[i];
      } else if (rawArgs[i] && typeof rawArgs[i] === 'object' && described[i] && typeof described[i] === 'object') {
        preserveDescribedPlaceholders(rawArgs[i], described[i]);
      }
    }
    return described;
  }
  if (!rawArgs || typeof rawArgs !== 'object' || !described || typeof described !== 'object') return described;
  for (const [k, rawVal] of Object.entries(rawArgs)) {
    if (!Object.hasOwn(described, k)) continue;
    if (typeof rawVal === 'string' && ALREADY_DESCRIBED_RE.test(rawVal)) {
      described[k] = rawVal;
    } else if (rawVal && typeof rawVal === 'object' && described[k] && typeof described[k] === 'object') {
      preserveDescribedPlaceholders(rawVal, described[k]);
    }
  }
  return described;
}

function describeSafeArgs(rawArgs, baseRedactor, safeText) {
  if (!rawArgs || typeof rawArgs !== 'object') return {};
  const described = preserveDescribedPlaceholders(rawArgs, describeArgs(rawArgs, baseRedactor));
  return redactRecursive(described, safeText);
}

export function buildOfflineTurnReport(
  turnData = {},
  {
    allowedImageDirs = [],
    maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
    maxTotalImageBytes = DEFAULT_MAX_TOTAL_IMAGE_BYTES,
    locale,
    redact,
    now = Date.now,
  } = {},
) {
  const reportLocale = normalizeReportLocale(locale ?? turnData?.locale ?? 'zh');
  const t = REPORT_STRINGS[reportLocale];
  const baseRedactor = typeof redact === 'function' ? redact : makeRedactor();
  const safeText = (val) => redactSensitiveText(val, baseRedactor);
  const rawSteps = Array.isArray(turnData?.calls)
    ? turnData.calls
    : (Array.isArray(turnData?.steps) ? turnData.steps : []);

  const statusCounts = { observed: 0, sent: 0, unconfirmed: 0, blocked: 0, privacy: 0 };
  const laneCounts = { browser: 0, desktop: 0, bridge: 0 };
  const rawTurnArtifacts = [];
  const rawDirtyEdits = [];
  const rawTurnCausal = [];
  let totalDurationMs = 0;
  let hasAnyDuration = false;
  let embeddedScreenshots = 0;
  let skippedScreenshots = 0;
  let embeddedBytes = 0;
  let firstAnomalyStep = null;
  let preconditionSkippedCount = 0;
  let pendingSafetyChecksCount = 0;
  let validationErrorsCount = 0;
  let blockingOverlayCount = 0;
  let batchContinuationCount = 0;
  const droppedStepsCount = Number.isSafeInteger(turnData?.droppedStepsCount) && turnData.droppedStepsCount > 0
    ? turnData.droppedStepsCount
    : 0;

  collectDirtyEditsFromSource(turnData, safeText, rawDirtyEdits, null);
  collectCausalLinesFromSource(turnData, safeText, reportLocale, rawTurnCausal, null, 12);
  const workingAnchor = extractWorkingAnchorSummary(turnData, rawSteps, safeText, reportLocale);

  if (Array.isArray(turnData?.verifiedArtifacts) || turnData?.registeredArtifact) {
    collectVerifiedArtifactsFromSource(
      {
        verifiedArtifacts: turnData.verifiedArtifacts,
        registeredArtifact: turnData.registeredArtifact,
      },
      safeText,
      rawTurnArtifacts,
      null,
    );
  }

  const renderedSteps = rawSteps.map((rawStep, idx) => {
    const stepNo = idx + 1;
    const step = rawStep && typeof rawStep === 'object' ? rawStep : {};
    const receipt = step.receipt && typeof step.receipt === 'object' ? step.receipt : {};
    const parsedMsg = parseMessagePayload(step);
    const privacyCurtain =
      step.privacyCurtain === true ||
      step.kind === 'privacy_curtain' ||
      receipt.privacyCurtain === true ||
      parsedMsg?.privacyCurtain === true ||
      parsedMsg?.meta?.privacyCurtain === true;

    const v7 = extractV7Meta(step, parsedMsg);
    const v7Outcome = privacyCurtain ? '' : extractV7Outcome(step, parsedMsg);
    const benignSent = !privacyCurtain && isBenignSentDispatch(step, parsedMsg, v7);
    const status = normalizeTerminalStatus(step, parsedMsg);
    statusCounts[status] = (statusCounts[status] ?? 0) + 1;
    const rawVerification = String(
      receipt.verification ??
      step.verification ??
      parsedMsg?.verification ??
      '',
    ).toLowerCase().trim();
    const badgeKey = benignSent
      ? 'sent'
      : (v7Outcome || (status === 'observed' && rawVerification !== 'observed' ? 'confirmed' : status));
    const badgeLabel = t.statusLabels[badgeKey] ?? t.statusLabels[status] ?? status;

    const rawDuration = receipt.durationMs ?? step.durationMs;
    const hasDuration = rawDuration !== undefined && rawDuration !== null && rawDuration !== '' && Number.isFinite(Number(rawDuration)) && Number(rawDuration) >= 0;
    const durationMs = hasDuration ? Number(rawDuration) : NaN;
    if (hasDuration) hasAnyDuration = true;
    if (Number.isFinite(durationMs) && durationMs > 0) totalDurationMs += durationMs;

    const toolLabel = shortToolName(step.name ?? step.tool ?? 'step');
    const safeOrigin = sanitizeSafeOrigin(
      receipt.deliveredTo?.origin ?? step.origin ?? receipt.origin ?? parsedMsg?.tab?.url ?? parsedMsg?.url ?? '',
    );
    const pageTitle = humanizeStructuredField(
      receipt.deliveredTo?.title ?? step.pageTitle ?? parsedMsg?.tab?.title ?? '',
      safeText,
      reportLocale,
    );
    const windowTitle = humanizeStructuredField(
      step.windowTitle ??
      step.desktopWindow?.title ??
      parsedMsg?.window?.name ??
      parsedMsg?.window?.title ??
      parsedMsg?.deliveredTo?.title ??
      '',
      safeText,
      reportLocale,
    );
    const processName = extractStepAppName(step, receipt, parsedMsg, toolLabel, safeText, reportLocale);
    const elementName = humanizeStructuredField(
      receipt.element?.name ??
      step.elementName ??
      (typeof receipt.target === 'string' ? receipt.target : receipt.target?.name) ??
      parsedMsg?.element?.name ??
      (typeof parsedMsg?.target === 'string' ? parsedMsg.target : parsedMsg?.target?.name) ??
      '',
      safeText,
      reportLocale,
    );
    const changesSummary = normalizeRepeatedConjunction(humanizeStructuredField(
      receipt.changesSummary ?? step.changesSummary ?? parsedMsg?.changesSummary ?? '',
      safeText,
      reportLocale,
    ));
    const explicitStepError = step.error && step.error !== step.errorCode ? step.error : '';
    const rawErrorSource = receipt.error ?? explicitStepError ?? parsedMsg?.error ?? step.error ?? step.errorCode ?? '';
    const rawErrorForHint = typeof rawErrorSource === 'string'
      ? rawErrorSource
      : (rawErrorSource && typeof rawErrorSource === 'object'
        ? [rawErrorSource.code, rawErrorSource.errorCode, rawErrorSource.message, rawErrorSource.error, rawErrorSource.reason].filter(Boolean).join(' ')
        : '');
    const rawErrorText = humanizeStructuredField(rawErrorSource, safeText, reportLocale);
    const v7DiagReason = !benignSent && (status === 'unconfirmed' || status === 'blocked')
      ? formatV7DiagnosticReason(v7, safeText, reportLocale)
      : '';
    const errorText = rawErrorText || v7DiagReason;
    const statusNote = benignSent ? t.benignSentNote : '';

    const rawOsDialog = step.osDialog ?? receipt.osDialog ?? parsedMsg?.osDialog ?? parsedMsg?.nativeDialog ?? null;
    const rawDialogKind = String(rawOsDialog?.kind ?? rawOsDialog?.type ?? '').trim();
    const osDialog =
      rawOsDialog &&
      typeof rawOsDialog === 'object' &&
      rawOsDialog.closed !== true &&
      rawOsDialog.active !== false &&
      rawOsDialog.pending !== false &&
      rawDialogKind.toLowerCase() !== 'none'
        ? {
          kind: safeText(rawDialogKind || 'os_dialog'),
          title: safeText(rawOsDialog.title || rawOsDialog.name || ''),
        }
        : null;

    const sanitizedInvisibleCount = Number(
      step.sanitizedInvisibleCount ??
      v7?.security?.sanitizedInvisibleCount ??
      parsedMsg?.security?.sanitizedInvisibleCount ??
      0,
    );

    const stepArtifacts = privacyCurtain ? [] : extractStepVerifiedArtifacts(step, receipt, parsedMsg, safeText, stepNo);
    const stepDirtyEdits = [];
    const stepCausalRaw = [];
    if (!privacyCurtain) {
      collectVerifiedArtifactsFromSource(step, safeText, rawTurnArtifacts, stepNo);
      collectVerifiedArtifactsFromSource(receipt, safeText, rawTurnArtifacts, stepNo);
      collectVerifiedArtifactsFromSource(parsedMsg, safeText, rawTurnArtifacts, stepNo);
      collectDirtyEditsFromSource(step, safeText, stepDirtyEdits, stepNo);
      collectDirtyEditsFromSource(receipt, safeText, stepDirtyEdits, stepNo);
      collectDirtyEditsFromSource(parsedMsg, safeText, stepDirtyEdits, stepNo);
      rawDirtyEdits.push(...stepDirtyEdits);
      collectCausalLinesFromSource(step, safeText, reportLocale, stepCausalRaw, stepNo, 4);
      collectCausalLinesFromSource(receipt, safeText, reportLocale, stepCausalRaw, stepNo, 4);
      collectCausalLinesFromSource(parsedMsg, safeText, reportLocale, stepCausalRaw, stepNo, 4);
      collectCausalLinesFromSource(v7, safeText, reportLocale, stepCausalRaw, stepNo, 4);
      rawTurnCausal.push(...stepCausalRaw);
    }
    const stepCausalLines = dedupeCausalLines(stepCausalRaw, 4).map((item) => item.text);
    const preconditionBadge = privacyCurtain
      ? null
      : extractStepPreconditionBadge(step, receipt, parsedMsg, v7, safeText, reportLocale);
    if (preconditionBadge?.skipped) preconditionSkippedCount += 1;
    const pendingSafetyChecks = privacyCurtain
      ? []
      : extractStepPendingSafetyChecks(step, receipt, parsedMsg, v7, safeText, reportLocale);
    if (pendingSafetyChecks.length > 0) pendingSafetyChecksCount += pendingSafetyChecks.length;
    const validationErrors = privacyCurtain
      ? []
      : extractStepValidationErrors(step, receipt, parsedMsg, v7, safeText, reportLocale);
    if (validationErrors.length > 0) validationErrorsCount += validationErrors.length;
    const blockingOverlay = privacyCurtain
      ? null
      : extractStepBlockingOverlay(step, receipt, parsedMsg, v7, safeText, reportLocale);
    if (blockingOverlay) blockingOverlayCount += 1;
    const batchContinuation = privacyCurtain
      ? null
      : extractStepBatchContinuation(step, receipt, parsedMsg, v7, safeText, reportLocale);
    if (batchContinuation) batchContinuationCount += 1;
    const readImageCompactedCount = privacyCurtain
      ? 0
      : extractStepReadImageCompactedCount(step, receipt, parsedMsg, v7, toolLabel);

    const lane = normalizeStepLane(step, receipt, parsedMsg, v7, osDialog, privacyCurtain);
    const isBridgeStep = lane === 'bridge' || Boolean(osDialog) || privacyCurtain || stepArtifacts.length > 0;
    if (lane === 'browser') laneCounts.browser += 1;
    else if (lane === 'desktop') laneCounts.desktop += 1;
    if (isBridgeStep) laneCounts.bridge += 1;

    const isPrivacyOnlyError = !errorText || /^(?:WCU_)?PRIVACY_CURTAIN_ACTIVE\b/i.test(errorText);
    const isAnomaly = privacyCurtain
      ? !isPrivacyOnlyError
      : (status === 'blocked' || status === 'unconfirmed' || Boolean(errorText) || step.ok === false);
    if (firstAnomalyStep === null && isAnomaly) {
      firstAnomalyStep = stepNo;
    }
    const errorHint = !privacyCurtain
      ? (
        lookupReportErrorHint(step.errorCode, reportLocale)
        || lookupReportErrorHint(rawErrorForHint, reportLocale)
        || lookupReportErrorHint(errorText, reportLocale)
        || lookupReportErrorHint(v7?.reason, reportLocale)
      )
      : null;

    const rawArgs = step.args ?? step.arguments ?? {};
    const describedArgs = describeSafeArgs(rawArgs, baseRedactor, safeText);
    if (toolLabel === 'launch_app' && describedArgs && typeof describedArgs === 'object' && 'target' in describedArgs) {
      const readableTarget = resolveReadableAppName(rawArgs?.target, safeText, reportLocale);
      if (readableTarget) describedArgs.target = readableTarget;
    }
    const argsJson = JSON.stringify(describedArgs, null, 2);

    const shotPath =
      receipt.screenshot?.path ??
      step.screenshotPath ??
      step.screenshot?.path ??
      parsedMsg?.screenshot?.path ??
      parsedMsg?.screenshotPath ??
      null;

    const viewport =
      receipt.viewport ??
      receipt.screenshotSize ??
      step.viewport ??
      parsedMsg?.viewport ??
      parsedMsg?.screenshot?.bounds ??
      null;
    const rawBox =
      step.targetBox ??
      receipt.targetBox ??
      receipt.element?.rect ??
      receipt.element?.boundingBox ??
      step.rect ??
      step.boundingBox ??
      parsedMsg?.element?.rect ??
      parsedMsg?.element?.boundingBox ??
      null;
    const targetBox = !privacyCurtain ? computeRelativeBox(rawBox, viewport) : null;
    const clickPoint = !privacyCurtain
      ? computeRelativePoint(receipt.clickPoint ?? step.clickPoint ?? parsedMsg?.clickPoint, viewport)
      : null;

    return {
      stepNo,
      toolLabel,
      status,
      v7Outcome,
      badgeLabel,
      lane,
      laneLabel: t.laneNames[lane] ?? lane,
      isBridgeStep,
      isAnomaly,
      durationMs,
      privacyCurtain,
      safeOrigin,
      pageTitle,
      windowTitle,
      processName,
      elementName,
      osDialog,
      stepArtifacts,
      stepDirtyEdits: reconcileDirtyEdits(stepDirtyEdits),
      sanitizedInvisibleCount: Number.isFinite(sanitizedInvisibleCount) && sanitizedInvisibleCount > 0
        ? Math.trunc(sanitizedInvisibleCount)
        : 0,
      changesSummary,
      causalLines: stepCausalLines,
      preconditionBadge,
      pendingSafetyChecks,
      validationErrors,
      blockingOverlay,
      batchContinuation,
      readImageCompactedCount,
      statusNote,
      errorText,
      errorHint,
      argsJson,
      shotPath,
      imageUri: null,
      imageSkippedReason: null,
      targetBox,
      clickPoint,
    };
  });

  // Two-pass prioritized screenshot budget allocation:
  // Always prioritize first/last failure/anomaly steps, first step, last step, remaining anomaly steps,
  // bridge steps, and finally remaining normal steps — preventing early normal steps from starving
  // tail failure screenshots on long turns.
  const shotCandidates = renderedSteps.filter((s) => !s.privacyCurtain && Boolean(s.shotPath));
  if (shotCandidates.length > 0) {
    const orderedCandidates = [];
    const queued = new Set();
    const enqueue = (stepObj) => {
      if (!stepObj || queued.has(stepObj.stepNo)) return;
      queued.add(stepObj.stepNo);
      orderedCandidates.push(stepObj);
    };
    const anomalyShots = shotCandidates.filter((s) => s.isAnomaly);
    enqueue(anomalyShots[0]);
    enqueue(anomalyShots.at(-1));
    enqueue(shotCandidates[0]);
    enqueue(shotCandidates.at(-1));
    for (const s of anomalyShots) enqueue(s);
    for (const s of shotCandidates) {
      if (s.isBridgeStep) enqueue(s);
    }
    for (const s of shotCandidates) enqueue(s);

    for (const s of orderedCandidates) {
      const remaining = maxTotalImageBytes - embeddedBytes;
      const cap = Math.min(maxImageBytes, Math.max(0, remaining));
      if (cap <= 0) {
        skippedScreenshots += 1;
        s.imageSkippedReason = 'total_size_limit';
      } else {
        const res = resolveSafeImageDataUri(s.shotPath, { allowedImageDirs, maxImageBytes: cap });
        if (res.ok) {
          s.imageUri = res.dataUri;
          embeddedScreenshots += 1;
          embeddedBytes += res.bytes;
        } else {
          skippedScreenshots += 1;
          s.imageSkippedReason = (res.reason === 'exceeds_max_bytes' && cap < maxImageBytes)
            ? 'total_size_limit'
            : res.reason;
        }
      }
    }
  }

  const turnArtifacts = reconcileVerifiedArtifacts(rawTurnArtifacts);
  const turnDirtyEdits = reconcileDirtyEdits(rawDirtyEdits);
  const turnCausalLines = dedupeCausalLines(rawTurnCausal, 12);
  const readImageCompactedCount = extractTurnReadImageCompactedCount(turnData, renderedSteps);
  const allStepsPrivacyCurtain = renderedSteps.length > 0 && renderedSteps.every((s) => s.privacyCurtain === true);
  const suppressTurnBatchContinuation =
    turnData?.privacyCurtain === true ||
    turnData?.telemetry?.privacyCurtain === true ||
    allStepsPrivacyCurtain;
  const turnBatchContinuation = suppressTurnBatchContinuation
    ? null
    : formatBatchContinuationInfo(
      turnData?.batchContinuation ?? turnData?.telemetry?.batchContinuation,
      safeText,
      reportLocale,
    );

  const generatedAt = new Date(now()).toISOString();
  const sessionText = safeText(turnData?.sessionId || '—');
  const turnText = safeText(turnData?.turnId ?? turnData?.turn ?? '—');
  const rawSafeTitle = normalizeRepeatedConjunction(safeText(turnData?.title || '')).trim();
  const customHeading = stripReportTitleAffix(rawSafeTitle, t.defaultTitle);
  const headingTitle = customHeading || t.defaultTitle;
  const documentTitle = customHeading
    ? `${customHeading} · ${t.defaultTitle}`
    : (turnText && turnText !== '—' ? `${t.defaultTitle} · ${t.turnLabel} ${turnText}` : t.defaultTitle);
  const totalDurLabel = hasAnyDuration ? formatDuration(totalDurationMs) : '—';
  const isLongTurn = renderedSteps.length > 6;

  const jumpAnomalyHtml = firstAnomalyStep !== null
    ? `<a class="wcu-jump-anomaly" data-wcu-first-anomaly="step-${firstAnomalyStep}" href="#step-${firstAnomalyStep}">${escapeHtml(t.jumpFirstAnomaly(firstAnomalyStep))}</a>`
    : '';

  const artifactStripHtml = turnArtifacts.length > 0
    ? `
  <section class="wcu-handoff-strip" data-wcu-artifact-strip="true" aria-label="${escapeHtml(t.artifactStripTitle)}">
    <h2>${escapeHtml(t.artifactStripTitle)} (${turnArtifacts.length})</h2>
    <ul class="wcu-artifact-list">${turnArtifacts.map((art) => {
      const stepLinks = Array.isArray(art.stepNos) && art.stepNos.length > 0
        ? art.stepNos.map((n) => `<a class="wcu-artifact-step" href="#step-${n}">${escapeHtml(t.artifactStepRef(n))}</a>`).join(' ')
        : (art.stepNo !== null ? `<a class="wcu-artifact-step" href="#step-${art.stepNo}">${escapeHtml(t.artifactStepRef(art.stepNo))}</a>` : '');
      return `
      <li class="wcu-artifact-chip" data-artifact-verified="${escapeHtml(art.verifiedState)}"${art.id ? ` data-artifact-id="${escapeHtml(art.id)}"` : ''}${art.sourceDir ? ` data-artifact-dir="${escapeHtml(art.sourceDir)}"` : ''}${art.executableRisk ? ' data-executable-risk="true"' : ''}>
        <span class="wcu-artifact-name">${escapeHtml(art.basename || art.id)}</span>
        ${art.id ? `<span class="wcu-artifact-id">${escapeHtml(art.id)}</span>` : ''}
        ${art.sourceDir ? `<span class="wcu-artifact-dir">${escapeHtml(art.sourceDir)}</span>` : ''}
        <span class="wcu-pill" data-status="observed">${escapeHtml(t.artifactVerified)}</span>
        ${art.executableRisk ? `<span class="wcu-pill" data-status="blocked">${escapeHtml(t.artifactExecRisk)}</span>` : ''}
        ${stepLinks}
      </li>`;
    }).join('')}
    </ul>
  </section>`
    : '';

  const telemetryStripHtml = (workingAnchor || readImageCompactedCount > 0 || turnBatchContinuation)
    ? `
  <section class="wcu-telemetry-strip" data-wcu-telemetry-strip="true" aria-label="${escapeHtml(t.telemetryAria)}">
    ${workingAnchor ? `<div class="wcu-anchor-chip" data-wcu-working-anchor="true"><span class="wcu-chip-label">${escapeHtml(t.workingAnchorLabel)}</span><span class="wcu-anchor-text">${escapeHtml(workingAnchor)}</span></div>` : ''}
    ${turnBatchContinuation ? `<div class="wcu-anchor-chip wcu-continuation-badge" data-wcu-batch-continuation-strip="true"><span class="wcu-chip-label">${escapeHtml(t.batchContinuationStripLabel)}</span><span class="wcu-anchor-text">${escapeHtml(turnBatchContinuation.summary)}</span></div>` : ''}
    ${readImageCompactedCount > 0 ? `<span class="wcu-pill wcu-compacted-chip" data-wcu-read-image-compacted="${readImageCompactedCount}">${escapeHtml(t.readImageCompacted(readImageCompactedCount))}</span>` : ''}
  </section>`
    : '';

  const causalStripHtml = turnCausalLines.length > 0
    ? `
  <section class="wcu-causal-strip" data-wcu-causal-strip="true" aria-label="${escapeHtml(t.causalStripTitle)}">
    <h2>${escapeHtml(t.causalStripTitle)} (${turnCausalLines.length})</h2>
    <ul class="wcu-causal-list">${turnCausalLines.map((item) => {
      const stepLinks = Array.isArray(item.stepNos) && item.stepNos.length > 0
        ? ' ' + item.stepNos.map((n) => `<a class="wcu-artifact-step" href="#step-${n}">${escapeHtml(t.artifactStepRef(n))}</a>`).join(' ')
        : '';
      return `
      <li class="wcu-causal-line" data-wcu-causal="true">${escapeHtml(item.text)}${stepLinks}</li>`;
    }).join('')}
    </ul>
  </section>`
    : '';

  const dirtyStripHtml = turnDirtyEdits.length > 0
    ? `
  <section class="wcu-dirty-strip" data-wcu-dirty-edits="true" aria-label="${escapeHtml(t.dirtyStripTitle)}">
    <h2>${escapeHtml(t.dirtyStripTitle)} (${turnDirtyEdits.length})</h2>
    <p class="wcu-dirty-note">${escapeHtml(t.dirtyStripNote)}</p>
    <ul class="wcu-artifact-list">${turnDirtyEdits.map((item) => {
      const stepLinks = Array.isArray(item.stepNos) && item.stepNos.length > 0
        ? item.stepNos.map((n) => `<a class="wcu-artifact-step" href="#step-${n}">${escapeHtml(t.artifactStepRef(n))}</a>`).join(' ')
        : '';
      return `
      <li class="wcu-artifact-chip" data-dirty-unsaved="${item.unsaved ? 'true' : 'false'}">
        <span class="wcu-artifact-name">${escapeHtml(item.windowTitle || item.processName)}</span>
        ${item.processName && item.windowTitle ? `<span class="wcu-artifact-id">${escapeHtml(item.processName)}</span>` : ''}
        ${item.editCount > 0 ? `<span class="wcu-artifact-dir">${escapeHtml(t.dirtyEditsCount(item.editCount))}</span>` : ''}
        ${item.unsaved ? `<span class="wcu-pill" data-status="unconfirmed">${escapeHtml(t.dirtyUnsavedTag)}</span>` : ''}
        ${stepLinks}
      </li>`;
    }).join('')}
    </ul>
  </section>`
    : '';

  const treeItemsHtml = renderedSteps.map((s) => {
    const rawSub = s.privacyCurtain
      ? ''
      : (s.elementName || s.pageTitle || s.windowTitle || s.processName || s.safeOrigin || '');
    const shortSub = rawSub.length > 22 ? `${rawSub.slice(0, 21)}…` : rawSub;
    const durTag = Number.isFinite(s.durationMs) ? formatDuration(s.durationMs) : '';
    const subParts = [shortSub, durTag].filter(Boolean).join(' · ');
    return `
        <li class="wcu-step" data-status="${s.status}" data-lane="${s.lane}"${s.isBridgeStep ? ' data-bridge="true"' : ''}>
          <a class="wcu-tree-item" href="#step-${s.stepNo}">
            <span class="wcu-tree-main">
              <span class="wcu-tree-top"><span class="wcu-tree-dot" data-lane="${s.lane}" aria-hidden="true"></span><strong>#${s.stepNo}</strong> ${escapeHtml(s.privacyCurtain ? t.privacyStepLabel : s.toolLabel)}</span>
              ${subParts ? `<span class="wcu-tree-sub">${escapeHtml(subParts)}</span>` : ''}
            </span>
            <span class="wcu-pill" data-status="${s.status}"${s.v7Outcome ? ` data-v7-outcome="${s.v7Outcome}"` : ''} title="${escapeHtml(s.v7Outcome || s.status)}">${escapeHtml(s.badgeLabel)}</span>
          </a>
        </li>`;
  }).join('');

  const cardsHtml = renderedSteps.map((s) => {
    if (s.privacyCurtain) {
      return `
      <article id="step-${s.stepNo}" class="wcu-card wcu-step" data-status="${s.status}" data-lane="${s.lane}" data-bridge="true" data-privacy-curtain="true">
        <header class="wcu-card-head">
          <span class="wcu-step-idx">#${s.stepNo}</span>
          <span class="wcu-tool">${escapeHtml(s.toolLabel)}</span>
          <span class="wcu-lane-pill" data-lane="${s.lane}">${escapeHtml(s.laneLabel)}</span>
          <span class="wcu-pill" data-status="${s.status}" title="${escapeHtml(s.status)}">${escapeHtml(s.badgeLabel)}</span>
          <span class="wcu-dur">${escapeHtml(formatDuration(s.durationMs))}</span>
        </header>
        <div class="wcu-privacy">${escapeHtml(t.privacyPlaceholder)}</div>
      </article>`;
    }

    const showPageTitle = s.pageTitle && s.pageTitle !== s.windowTitle;
    const osDialogText = s.osDialog
      ? (s.osDialog.title ? `${s.osDialog.kind}: ${s.osDialog.title}` : s.osDialog.kind)
      : '';
    const stepArtifactSummary = s.stepArtifacts
      .map((a) => `${a.basename || a.id}${a.id && a.basename ? ` (${a.id})` : ''}${a.sourceDir ? ` [${a.sourceDir}]` : ''}${a.executableRisk ? ` [${t.artifactExecRisk}]` : ''}`)
      .join(', ');
    const stepDirtySummary = s.stepDirtyEdits
      .map((d) => `${d.windowTitle || d.processName}${d.editCount > 0 ? ` (${t.dirtyEditsCount(d.editCount)})` : ''}`)
      .join(', ');

    const kvRows = [
      s.safeOrigin ? `<dt>${escapeHtml(t.kvOrigin)}</dt><dd>${escapeHtml(s.safeOrigin)}</dd>` : '',
      showPageTitle ? `<dt>${escapeHtml(t.kvPageTitle)}</dt><dd>${escapeHtml(s.pageTitle)}</dd>` : '',
      s.windowTitle ? `<dt>${escapeHtml(t.kvWindow)}</dt><dd>${escapeHtml(s.windowTitle)}</dd>` : '',
      s.processName ? `<dt>${escapeHtml(t.kvProcess)}</dt><dd>${escapeHtml(s.processName)}</dd>` : '',
      s.elementName ? `<dt>${escapeHtml(t.kvElement)}</dt><dd>${escapeHtml(s.elementName)}</dd>` : '',
      osDialogText ? `<dt>${escapeHtml(t.kvOsDialog)}</dt><dd>${escapeHtml(osDialogText)}</dd>` : '',
      stepArtifactSummary ? `<dt>${escapeHtml(t.kvArtifacts)}</dt><dd>${escapeHtml(stepArtifactSummary)}</dd>` : '',
      stepDirtySummary ? `<dt>${escapeHtml(t.kvDirtyEdits)}</dt><dd>${escapeHtml(stepDirtySummary)}</dd>` : '',
      s.sanitizedInvisibleCount > 0 ? `<dt>${escapeHtml(t.kvSecurity)}</dt><dd>${escapeHtml(t.kvSecurityText(s.sanitizedInvisibleCount))}</dd>` : '',
      s.changesSummary ? `<dt>${escapeHtml(t.kvChanges)}</dt><dd>${escapeHtml(s.changesSummary)}</dd>` : '',
      s.causalLines?.length ? `<dt>${escapeHtml(t.kvCausal)}</dt><dd class="wcu-causal-line" data-wcu-causal="true">${escapeHtml(s.causalLines.join(' · '))}</dd>` : '',
      s.preconditionBadge?.detail ? `<dt>${escapeHtml(t.kvPrecondition)}</dt><dd>${escapeHtml(s.preconditionBadge.detail)}</dd>` : '',
      s.pendingSafetyChecks?.length ? `<dt>${escapeHtml(t.kvPendingSafetyChecks)}</dt><dd data-wcu-kv-safety="true">${escapeHtml(s.pendingSafetyChecks.join(' · '))}</dd>` : '',
      s.validationErrors?.length ? `<dt>${escapeHtml(t.kvValidationErrors)}</dt><dd data-wcu-kv-validation="true">${escapeHtml(s.validationErrors.join(' · '))}</dd>` : '',
      s.blockingOverlay?.detail ? `<dt>${escapeHtml(t.kvBlockingOverlay)}</dt><dd data-wcu-kv-overlay="true">${escapeHtml(s.blockingOverlay.detail)}</dd>` : '',
      s.batchContinuation?.summary ? `<dt>${escapeHtml(t.kvBatchContinuation)}</dt><dd data-wcu-kv-continuation="true">${escapeHtml(s.batchContinuation.summary)}</dd>` : '',
      s.statusNote ? `<dt>${escapeHtml(t.kvStatusNote)}</dt><dd>${escapeHtml(s.statusNote)}</dd>` : '',
      s.errorText ? `<dt>${escapeHtml(t.kvError)}</dt><dd>${escapeHtml(s.errorText)}</dd>` : '',
    ].filter(Boolean).join('');

    const errorExplainHtml = s.errorHint
      ? `<div class="wcu-err-explain" data-wcu-error-tag="${escapeHtml(s.errorHint.tag)}"><span class="wcu-err-tag">${escapeHtml(s.errorHint.tag)}</span>${escapeHtml(s.errorHint.text)}</div>`
      : '';

    const boxHtml = s.targetBox
      ? `<div class="wcu-target-box" style="left:${s.targetBox.left}%;top:${s.targetBox.top}%;width:${s.targetBox.width}%;height:${s.targetBox.height}%"></div>`
      : '';
    const dotHtml = s.clickPoint
      ? `<div class="wcu-click-point" style="left:${s.clickPoint.left}%;top:${s.clickPoint.top}%"></div>`
      : '';
    const skippedHuman = s.imageSkippedReason ? (t.shotSkippedReasons?.[s.imageSkippedReason] ?? '') : '';
    const stageHtml = s.imageUri
      ? `<div class="wcu-stage"><img src="${s.imageUri}" loading="lazy" alt="${escapeHtml(t.shotAlt(s.stepNo))}">${boxHtml}${dotHtml}</div>`
      : (s.imageSkippedReason
        ? `<div class="wcu-note">${escapeHtml(t.shotSkipped(s.imageSkippedReason, skippedHuman))}</div>`
        : '');

    const safeArgsText = argsJsonOrEmpty(s.argsJson);
    const hasNonEmptyArgs = safeArgsText !== '{}';
    const openArgsByDefault = !isLongTurn || s.isAnomaly || s.isBridgeStep;
    const argsDetailsHtml = hasNonEmptyArgs
      ? `
        <details${openArgsByDefault ? ' open' : ''}>
          <summary>${escapeHtml(t.argsSummary)}</summary>
          <pre class="wcu-pre">${escapeHtml(safeArgsText)}</pre>
        </details>`
      : '';
    const isNormalStep = !s.isAnomaly && !s.isBridgeStep;

    const preconditionBadgeHtml = s.preconditionBadge
      ? `<span class="wcu-precond-badge" data-wcu-precondition="skip_if_satisfied" data-precondition-skipped="${s.preconditionBadge.skipped ? 'true' : 'false'}">${escapeHtml(t.preconditionSkipBadge(s.preconditionBadge.skipped))}</span>`
      : '';
    const safetyChecksBadgeHtml = s.pendingSafetyChecks?.length
      ? `<span class="wcu-pill wcu-safety-badge" data-wcu-pending-safety-checks="${s.pendingSafetyChecks.length}">${escapeHtml(t.pendingSafetyChecksBadge(s.pendingSafetyChecks.length))}</span>`
      : '';
    const validationErrorsBadgeHtml = s.validationErrors?.length
      ? `<span class="wcu-pill wcu-validation-badge" data-wcu-validation-errors="${s.validationErrors.length}">${escapeHtml(t.validationErrorsBadge(s.validationErrors.length))}</span>`
      : '';
    const blockingOverlayBadgeHtml = s.blockingOverlay
      ? `<span class="wcu-pill wcu-overlay-badge" data-wcu-blocking-overlay="true">${escapeHtml(t.blockingOverlayBadge(s.blockingOverlay.label))}</span>`
      : '';
    const batchContinuationBadgeHtml = s.batchContinuation
      ? `<span class="wcu-pill wcu-continuation-badge" data-wcu-batch-continuation="true">${escapeHtml(t.batchContinuationBadge(s.batchContinuation.remainingCount))}</span>`
      : '';
    const compactedStepBadgeHtml = s.readImageCompactedCount > 0
      ? `<span class="wcu-pill wcu-compacted-chip" data-wcu-compacted-image="true" data-compacted-count="${s.readImageCompactedCount}">${escapeHtml(t.readImageCompactedStepBadge(s.readImageCompactedCount))}</span>`
      : '';

    return `
      <article id="step-${s.stepNo}" class="wcu-card wcu-step" data-status="${s.status}" data-lane="${s.lane}"${s.isBridgeStep ? ' data-bridge="true"' : ''}${isNormalStep ? ' data-normal-step="true"' : ''}>
        <header class="wcu-card-head">
          <span class="wcu-step-idx">#${s.stepNo}</span>
          <span class="wcu-tool">${escapeHtml(s.toolLabel)}</span>
          <span class="wcu-lane-pill" data-lane="${s.lane}">${escapeHtml(s.laneLabel)}</span>
          <span class="wcu-pill" data-status="${s.status}"${s.v7Outcome ? ` data-v7-outcome="${s.v7Outcome}"` : ''} title="${escapeHtml(s.v7Outcome || s.status)}">${escapeHtml(s.badgeLabel)}</span>
          ${preconditionBadgeHtml}${safetyChecksBadgeHtml}${validationErrorsBadgeHtml}${blockingOverlayBadgeHtml}${batchContinuationBadgeHtml}${compactedStepBadgeHtml}
          <span class="wcu-dur">${escapeHtml(formatDuration(s.durationMs))}</span>
        </header>
        ${kvRows ? `<dl class="wcu-kv">${kvRows}</dl>` : ''}
        ${errorExplainHtml}${argsDetailsHtml}
        ${stageHtml}
      </article>`;
  }).join('');

  const filterEmptyHtml = renderedSteps.length > 0
    ? `
      <article class="wcu-card wcu-filter-empty" data-wcu-filter-empty="true">
        <strong>${escapeHtml(t.filterEmptyTitle)}</strong>
        <div class="wcu-note">${escapeHtml(t.filterEmptyHint)}</div>
        <div class="wcu-filter-empty-actions">
          <label class="wcu-reset-chip" for="wcu-f-all">${escapeHtml(t.filterResetStatus)}</label>
          <label class="wcu-reset-chip" for="wcu-l-all">${escapeHtml(t.filterResetLane)}</label>
        </div>
      </article>`
    : '';

  const html = `<!DOCTYPE html>
<html lang="${t.htmlLang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${REPORT_CSP}">
<title>${escapeHtml(documentTitle)}</title>
<style>${REPORT_CSS}</style>
</head>
<body>
<input class="wcu-filter-input" type="checkbox" id="wcu-theme-light">
<div class="wcu-page">
<div class="wcu-wrap">
  <header class="wcu-head">
    <div class="wcu-head-top">
      <h1>${escapeHtml(headingTitle)}</h1>
      <div class="wcu-head-actions">
        ${jumpAnomalyHtml}
        <label class="wcu-theme-toggle" for="wcu-theme-light"><span class="wcu-theme-to-light">${escapeHtml(t.themeLightLabel)}</span><span class="wcu-theme-to-dark">${escapeHtml(t.themeDarkLabel)}</span></label>
      </div>
    </div>
    <div class="wcu-meta">
      <span>${escapeHtml(t.sessionLabel)}${t.kvSep}${escapeHtml(sessionText)}</span>
      <span>${escapeHtml(t.turnLabel)}${t.kvSep}${escapeHtml(turnText)}</span>
      <span>${escapeHtml(t.generatedLabel)}${t.kvSep}${escapeHtml(generatedAt)}</span>
      <span>${escapeHtml(t.stepsCount(renderedSteps.length, totalDurLabel))}</span>
      ${droppedStepsCount > 0 ? `<span class="wcu-pill" data-status="unconfirmed" data-dropped-steps="${droppedStepsCount}">${escapeHtml(t.droppedStepsNote(droppedStepsCount))}</span>` : ''}
      <span>${escapeHtml(t.embeddedShots(embeddedScreenshots, skippedScreenshots))}</span>
      ${readImageCompactedCount > 0 ? `<span class="wcu-pill wcu-compacted-chip" data-wcu-meta-read-image-compacted="${readImageCompactedCount}">${escapeHtml(t.readImageCompacted(readImageCompactedCount))}</span>` : ''}
      <span class="wcu-pill">${escapeHtml(t.offlineBadge)}</span>
    </div>
  </header>${telemetryStripHtml}${causalStripHtml}${artifactStripHtml}${dirtyStripHtml}
  <input class="wcu-filter-input" type="radio" name="wcu-filter" id="wcu-f-all" checked>
  <input class="wcu-filter-input" type="radio" name="wcu-filter" id="wcu-f-observed"${statusCounts.observed === 0 ? ' data-zero="true"' : ''}>
  <input class="wcu-filter-input" type="radio" name="wcu-filter" id="wcu-f-sent"${statusCounts.sent === 0 ? ' data-zero="true"' : ''}>
  <input class="wcu-filter-input" type="radio" name="wcu-filter" id="wcu-f-unconfirmed"${statusCounts.unconfirmed === 0 ? ' data-zero="true"' : ''}>
  <input class="wcu-filter-input" type="radio" name="wcu-filter" id="wcu-f-blocked"${statusCounts.blocked === 0 ? ' data-zero="true"' : ''}>
  <input class="wcu-filter-input" type="radio" name="wcu-filter" id="wcu-f-privacy"${statusCounts.privacy === 0 ? ' data-zero="true"' : ''}>
  <input class="wcu-filter-input" type="radio" name="wcu-lane" id="wcu-l-all" checked>
  <input class="wcu-filter-input" type="radio" name="wcu-lane" id="wcu-l-browser"${laneCounts.browser === 0 ? ' data-zero="true"' : ''}>
  <input class="wcu-filter-input" type="radio" name="wcu-lane" id="wcu-l-desktop"${laneCounts.desktop === 0 ? ' data-zero="true"' : ''}>
  <input class="wcu-filter-input" type="radio" name="wcu-lane" id="wcu-l-bridge"${laneCounts.bridge === 0 ? ' data-zero="true"' : ''}>
  <div class="wcu-filter-bar">
    <nav class="wcu-filters" aria-label="${escapeHtml(t.filterStatusAria)}">
      <label for="wcu-f-all">${escapeHtml(t.filterAll(renderedSteps.length))}</label>
      ${TERMINAL_TAGS.map((tag) => `<label for="wcu-f-${tag}">${escapeHtml(t.filterStatusLabels?.[tag] ?? t.statusLabels[tag])} (${statusCounts[tag]})</label>`).join('\n      ')}
    </nav>
    <nav class="wcu-lane-filters" aria-label="${escapeHtml(t.filterLaneAria)}">
      <label for="wcu-l-all">${escapeHtml(t.laneAll(renderedSteps.length))}</label>
      ${LANE_TAGS.map((lane) => `<label for="wcu-l-${lane}"${lane === 'bridge' ? ` title="${escapeHtml(t.laneBridgeTitle)}"` : ''}>${escapeHtml(t.laneNames[lane])} (${laneCounts[lane]})</label>`).join('\n      ')}
    </nav>
    <div class="wcu-filter-active-bar" data-wcu-filter-active="true">
      <span>${escapeHtml(t.filterActiveNote)}</span>
      <label class="wcu-reset-chip" for="wcu-f-all">${escapeHtml(t.filterResetStatus)}</label>
      <label class="wcu-reset-chip" for="wcu-l-all">${escapeHtml(t.filterResetLane)}</label>
    </div>
  </div>
  <div class="wcu-layout">
    <aside class="wcu-tree">
      <h2>${escapeHtml(t.timelineTitle)}</h2>
      <ol>${treeItemsHtml || `<li class="wcu-note">${escapeHtml(t.emptyTree)}</li>`}</ol>
    </aside>
    <main class="wcu-cards">
      ${cardsHtml || `<article class="wcu-card"><div class="wcu-note">${escapeHtml(t.emptyBody)}</div></article>`}${filterEmptyHtml}
    </main>
  </div>
</div>
</div>
</body>
</html>
`;

  return {
    html,
    locale: reportLocale,
    stepCount: renderedSteps.length,
    droppedStepsCount,
    embeddedScreenshots,
    skippedScreenshots,
    statusCounts,
    laneCounts,
    verifiedArtifacts: turnArtifacts,
    dirtyEdits: turnDirtyEdits,
    ...(workingAnchor ? { workingAnchor } : {}),
    ...(turnCausalLines.length > 0 ? { causalSummaryLines: turnCausalLines.map((item) => item.text) } : {}),
    ...(readImageCompactedCount > 0 ? { readImageCompactedCount } : {}),
    ...(preconditionSkippedCount > 0 ? { preconditionSkippedCount } : {}),
    ...(pendingSafetyChecksCount > 0 ? { pendingSafetyChecksCount } : {}),
    ...(validationErrorsCount > 0 ? { validationErrorsCount } : {}),
    ...(blockingOverlayCount > 0 ? { blockingOverlayCount } : {}),
    ...(batchContinuationCount > 0 || turnBatchContinuation ? { batchContinuationCount: batchContinuationCount + (turnBatchContinuation ? 1 : 0) } : {}),
    firstAnomalyStep,
    totalDurationMs,
    bytes: Buffer.byteLength(html, 'utf8'),
  };
}

function argsJsonOrEmpty(text) {
  return typeof text === 'string' && text.trim() ? text : '{}';
}

export function generateOfflineTurnReportHtml(turnData, options = {}) {
  return buildOfflineTurnReport(turnData, options).html;
}

function formatStamp(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function saveReportFile(outDir, html, ts) {
  const folder = path.resolve(outDir);
  mkdirSync(folder, { recursive: true });
  const baseName = `wincu-report-${formatStamp(ts)}.html`;
  for (let i = 1; i <= 100; i++) {
    const fileName = i === 1 ? baseName : baseName.replace(/\.html$/, `-${i}.html`);
    const filePath = path.join(folder, fileName);
    try {
      writeFileSync(filePath, html, { encoding: 'utf8', flag: 'wx' });
      return { fileName, filePath };
    } catch (error) {
      if (error?.code === 'EEXIST' && i < 100) continue;
      throw error;
    }
  }
  throw new Error('Could not allocate unique report file name');
}

export function createTurnReportHttpHandler({
  allowedImageDirs = [],
  outDir = null,
  loadTurnData,
  openReport,
  trustedRequest,
  trustTransport = false,
  locale,
  getLocale,
  maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
  maxTotalImageBytes = DEFAULT_MAX_TOTAL_IMAGE_BYTES,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  now = Date.now,
} = {}) {
  const isTrusted = typeof trustedRequest === 'function'
    ? trustedRequest
    : (req) => isTrustedLocalExperienceRequest(req, { trustTransport });

  return async (request, response) => {
    const sendJson = (status, body, extraHeaders = {}) => {
      response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...extraHeaders,
      });
      response.end(JSON.stringify(body));
    };

    if (!isTrusted(request)) {
      return sendJson(403, { ok: false, error: 'FORBIDDEN' });
    }

    const method = String(request?.method ?? '').toUpperCase();
    if (method !== 'POST') {
      return sendJson(405, { ok: false, error: 'METHOD_NOT_ALLOWED' }, { allow: 'POST' });
    }

    const parsed = await readJsonBody(request, maxBodyBytes);
    if (!parsed.ok) return sendJson(parsed.status, { ok: false, error: parsed.error });
    const body = parsed.body;
    if (!exactKeys(body, ALLOWED_POST_KEYS)) {
      return sendJson(400, { ok: false, error: 'INVALID_BODY' });
    }
    if (body.op !== undefined) {
      if (body.op !== 'open' || !exactKeys(body, ['op', 'fileName'])) {
        return sendJson(400, { ok: false, error: 'INVALID_BODY' });
      }
      const requestedName = typeof body.fileName === 'string' ? body.fileName.trim() : '';
      if (!REPORT_FILE_NAME_RE.test(requestedName)) {
        return sendJson(400, { ok: false, error: 'INVALID_FILE_NAME' });
      }
      if (!outDir || typeof openReport !== 'function') {
        return sendJson(501, { ok: false, error: 'OPEN_UNAVAILABLE' });
      }
      let realRoot;
      let resolvedPath;
      try {
        realRoot = realpathSync(outDir);
        const candidate = path.join(realRoot, requestedName);
        const lst = lstatSync(candidate);
        if (lst.isSymbolicLink() || !lst.isFile()) {
          return sendJson(404, { ok: false, error: 'REPORT_NOT_FOUND' });
        }
        resolvedPath = realpathSync(candidate);
        const rel = path.relative(realRoot, resolvedPath);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
          return sendJson(403, { ok: false, error: 'FORBIDDEN' });
        }
      } catch {
        return sendJson(404, { ok: false, error: 'REPORT_NOT_FOUND' });
      }
      let openedExisting = false;
      try {
        openedExisting = Boolean(await openReport({ fileName: requestedName, filePath: resolvedPath }));
      } catch {
        openedExisting = false;
      }
      if (!openedExisting) {
        return sendJson(500, { ok: false, error: 'OPEN_FAILED', fileName: requestedName, filePath: resolvedPath });
      }
      return sendJson(200, { ok: true, opened: true, fileName: requestedName, filePath: resolvedPath });
    }
    if (body.fileName !== undefined) {
      return sendJson(400, { ok: false, error: 'INVALID_BODY' });
    }
    if (body.format !== undefined && body.format !== 'html') {
      return sendJson(400, { ok: false, error: 'UNSUPPORTED_FORMAT' });
    }
    if (body.locale !== undefined && typeof body.locale !== 'string') {
      return sendJson(400, { ok: false, error: 'INVALID_BODY' });
    }
    if (body.calls !== undefined && !Array.isArray(body.calls)) {
      return sendJson(400, { ok: false, error: 'INVALID_BODY' });
    }
    if (body.steps !== undefined && !Array.isArray(body.steps)) {
      return sendJson(400, { ok: false, error: 'INVALID_BODY' });
    }

    const clientSteps = Array.isArray(body.calls)
      ? body.calls
      : (Array.isArray(body.steps) ? body.steps : null);
    let turnData = body;

    if (typeof loadTurnData === 'function') {
      const resolvedTurn = body.turnId ?? body.turn;
      let loaded = await loadTurnData({
        sessionId: body.sessionId,
        turn: resolvedTurn,
        turnId: resolvedTurn,
      });
      if ((!loaded || typeof loaded !== 'object') && body.sessionId && resolvedTurn !== undefined && resolvedTurn !== null && resolvedTurn !== '') {
        const latest = await loadTurnData({
          sessionId: body.sessionId,
          turn: undefined,
          turnId: undefined,
        });
        if (latest && typeof latest === 'object' && (!latest.sessionId || latest.sessionId === body.sessionId)) {
          const latestSteps = Array.isArray(latest.calls)
            ? latest.calls
            : (Array.isArray(latest.steps) ? latest.steps : []);
          if (!clientSteps || clientSteps.length === 0 || stepsLookCompatible(clientSteps, latestSteps)) {
            loaded = latest;
          }
        }
      }
      if (loaded && typeof loaded === 'object') {
        const serverSteps = Array.isArray(loaded.calls)
          ? loaded.calls
          : (Array.isArray(loaded.steps) ? loaded.steps : []);
        const mergedSteps = mergeTurnSteps(clientSteps, serverSteps);
        turnData = {
          ...loaded,
          ...body,
          turn: resolvedTurn ?? loaded.turn ?? loaded.turnId,
          turnId: resolvedTurn ?? loaded.turnId ?? loaded.turn,
          calls: mergedSteps,
        };
      }
    }

    const resolvedLocale = body.locale ?? (typeof getLocale === 'function' ? getLocale() : locale);
    const ts = now();
    const built = buildOfflineTurnReport(turnData, {
      allowedImageDirs,
      maxImageBytes,
      maxTotalImageBytes,
      locale: resolvedLocale,
      now: () => ts,
    });

    // Avoid writing orphan 0-step HTML files when caller asked for a server-backed saved report
    // without explicit calls and no recorded steps exist for this turn.
    if (body.saveToDisk !== false && built.stepCount === 0 && clientSteps === null) {
      return sendJson(200, {
        ok: false,
        code: 'EMPTY_TURN_TIMELINE',
        error: 'EMPTY_TURN_TIMELINE',
        format: 'html',
        locale: built.locale,
        stepCount: 0,
        embeddedScreenshots: 0,
        skippedScreenshots: 0,
        statusCounts: built.statusCounts,
        laneCounts: built.laneCounts,
        verifiedArtifacts: [],
        dirtyEdits: [],
        firstAnomalyStep: null,
        totalDurationMs: 0,
      });
    }

    let fileName = `wincu-report-${formatStamp(ts)}.html`;
    let filePath = null;
    let opened = false;
    if (outDir && body.saveToDisk !== false) {
      const saved = saveReportFile(outDir, built.html, ts);
      fileName = saved.fileName;
      filePath = saved.filePath;
      if (body.openAfterSave === true && typeof openReport === 'function') {
        try {
          opened = Boolean(await openReport({ fileName, filePath }));
        } catch {
          opened = false;
        }
      }
    }

    return sendJson(200, {
      ok: true,
      format: 'html',
      locale: built.locale,
      fileName,
      ...(filePath ? { filePath } : {}),
      opened,
      canOpenInBrowser: Boolean(outDir && typeof openReport === 'function'),
      stepCount: built.stepCount,
      ...(built.droppedStepsCount > 0 ? { droppedStepsCount: built.droppedStepsCount } : {}),
      embeddedScreenshots: built.embeddedScreenshots,
      skippedScreenshots: built.skippedScreenshots,
      statusCounts: built.statusCounts,
      laneCounts: built.laneCounts,
      verifiedArtifacts: built.verifiedArtifacts,
      ...(built.dirtyEdits.length > 0 ? { dirtyEdits: built.dirtyEdits } : {}),
      ...(built.workingAnchor ? { workingAnchor: built.workingAnchor } : {}),
      ...(built.causalSummaryLines?.length > 0 ? { causalSummaryLines: built.causalSummaryLines } : {}),
      ...(built.readImageCompactedCount > 0 ? { readImageCompactedCount: built.readImageCompactedCount } : {}),
      ...(built.preconditionSkippedCount > 0 ? { preconditionSkippedCount: built.preconditionSkippedCount } : {}),
      ...(built.pendingSafetyChecksCount > 0 ? { pendingSafetyChecksCount: built.pendingSafetyChecksCount } : {}),
      ...(built.validationErrorsCount > 0 ? { validationErrorsCount: built.validationErrorsCount } : {}),
      ...(built.blockingOverlayCount > 0 ? { blockingOverlayCount: built.blockingOverlayCount } : {}),
      ...(built.batchContinuationCount > 0 ? { batchContinuationCount: built.batchContinuationCount } : {}),
      firstAnomalyStep: built.firstAnomalyStep,
      totalDurationMs: built.totalDurationMs,
      bytes: built.bytes,
      html: built.html,
    });
  };
}
