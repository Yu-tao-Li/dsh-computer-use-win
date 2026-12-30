// Accessibility outline builder, FNV-1a stable synthetic keys, trusted redaction guard,
// anchor-preserving byte-budget compression with spill(), and coverage metadata.
// Zero third-party runtime dependencies; Node.js >= 22 ESM.
import { bytesOf, parseFocusQuery, scoreFocusQueryRelevance, spill, spillText } from './observation-budget.mjs';
import { sanitizeInvisibleText } from './invisible-text-guard.mjs';

export const BROWSER_ACTIONABLE_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox',
  'option', 'MenuListOption', 'checkbox', 'radio', 'switch', 'tab',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'slider',
  'spinbutton', 'Date', 'DateTime', 'InputTime', 'ColorWell',
  'treeitem', 'Iframe', 'iframe', 'canvas', 'Canvas',
]);

export const BROWSER_ANCHOR_ROLES = new Set([
  'dialog', 'alertdialog', 'form', 'main', 'row', 'listitem', 'article',
  'table', 'grid', 'treegrid', 'tree', 'tablist', 'tabpanel', 'menu',
  'MenuListPopup', 'listbox', 'alert', 'status', 'region', 'group',
  'navigation', 'banner', 'complementary', 'heading', 'contentinfo',
]);

export const CHROME_LANDMARK_ROLES = new Set([
  'navigation', 'banner', 'complementary', 'contentinfo',
]);

export const PRIORITY_DIALOG_ROLES = new Set([
  'dialog', 'alertdialog', 'MenuListPopup', 'menu', 'listbox', 'alert', 'status',
]);
const MODAL_DIALOG_ROLES = new Set(['dialog', 'alertdialog']);
const RECORD_CONTAINER_ROLES = new Set(['row', 'listitem', 'treeitem', 'article', 'form', 'dialog', 'alertdialog']);
const TABLE_ROW_ROLES = new Set(['row']);
const TABLE_CELL_ROLES = new Set(['cell', 'gridcell', 'columnheader', 'rowheader']);
const DEDUP_CELL_ROLES = new Set(['cell', 'gridcell']);
const TABLE_CONTAINER_ROLES = new Set(['table', 'grid', 'treegrid']);
const SKELETON_LANDMARK_ROLES = new Set(['main', 'complementary', 'form', 'table', 'grid', 'treegrid', 'tablist']);
const LIST_ITEM_WRAPPER_ROLES = new Set([
  'listitem', 'row', 'cell', 'gridcell', 'columnheader', 'rowheader', 'treeitem', 'paragraph', 'generic',
]);
const MAX_ROW_DATA_CELLS = 16;
const LINK_BURST_CAP = 12;
const TEXT_LEAD_CAP = 6;
const DUPLICATE_HINT_ROLES = new Set([
  'button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
  'checkbox', 'radio', 'switch', 'tab', 'combobox', 'option', 'MenuListOption',
  'treeitem', 'gridcell', 'textbox', 'searchbox', 'spinbutton', 'slider',
  'Date', 'DateTime', 'InputTime', 'ColorWell',
]);
const LIST_SHELL_ROLES = new Set(['listitem', 'list']);
const SHORT_NUMERIC_LABEL_RE = /^\d{1,2}$/;
const BACKEND_NODE_ID_SYM = Symbol('wcuBackendDOMNodeId');
const SIBLING_ORDINAL_CONTAINER_ROLES = new Set(['toolbar', 'row', 'menubar', 'tablist']);
const NON_INERT_OVERLAY_CONTAINER_ROLES = new Set([
  'generic', 'group', 'region', 'dialog', 'alertdialog', 'form', 'Section', 'article', 'none', 'presentation', 'main', 'complementary', 'menu', 'listbox',
]);
export const QR_LOGIN_CUE_RE = /(?:扫码登录|二维码登录|微信扫码|钉钉扫码|飞书扫码|scan[^\n]{0,60}qr|qr\s*code[^\n]{0,40}login)/i;

const INTERACTIVE_STATE_TOKEN_RE = /\([^)]*(?:\bfocused\b|\bfocusable\b|\beditable\b|\bplaintext\b|\brichtext\b|\bcontenteditable\b|\baria-sort(?:=|\b)|\bsort(?:=|\b)|\bascending\b|\bdescending\b|\bexpanded\b|\bcollapsed\b|\bchecked\b|\bmixed\b|\bpressed(?:-mixed)?\b|\bselected\b|\bcurrent(?:=[a-z]+)?\b|\bhaspopup=|\bfile upload\b|\bautofilled\b|\bmodal\b|\bblocking overlay\b|\binvalid\b|\brequired\b|\bdraggable\b|\bdropzone\b|\bscroll \d+%|\bscrollX \d+%|\bscrollable\b)[^)]*\)/;

const KEEP_ID_ROLES = new Set([
  ...BROWSER_ACTIONABLE_ROLES,
  'gridcell',
  'pre', 'Pre',
  'row',
  'dialog', 'alertdialog', 'menu', 'MenuListPopup', 'menubar', 'toolbar', 'alert', 'status',
  'form', 'tablist', 'tabpanel', 'tree', 'grid', 'treegrid',
  'details', 'summary', 'DisclosureTriangle', 'togglebutton',
  'video', 'audio', 'scrollbar', 'splitter', 'scrollable',
]);

const OMIT_ID_STATIC_ROLES = new Set([
  'StaticText', 'text',
  'listitem', 'list',
  'cell', 'columnheader', 'rowheader', 'rowgroup',
  'heading',
  'table',
  'navigation', 'banner', 'contentinfo', 'complementary', 'main', 'region', 'article', 'section', 'Section', 'sectionheader', 'sectionfooter',
  'image', 'img', 'Img', 'Image', 'graphics-symbol', 'graphics-document',
  'time', 'paragraph', 'blockquote', 'caption', 'figcaption', 'figure', 'separator',
  'term', 'definition', 'DescriptionList', 'DescriptionListTerm', 'DescriptionListDetail', 'dl', 'dt', 'dd',
  'generic', 'group', 'none', 'presentation', 'LayoutTable', 'LayoutTableRow', 'LayoutTableCell',
  'LabelText', 'Legend', 'code', 'Code', 'strong', 'emphasis', 'mark', 'Abbr', 'Ruby', 'document', 'note',
]);

const TRANSPARENT = new Set([
  'generic', 'none', 'presentation', 'group', 'Section', 'paragraph', 'strong', 'emphasis', 'mark',
  'code', 'subscript', 'superscript', 'time', 'Abbr', 'Ruby', 'LayoutTable', 'LayoutTableRow', 'LayoutTableCell', 'Pre', 'blockquote',
  'DescriptionListDetail', 'DescriptionListTerm', 'LabelText', 'Legend', 'Div', 'Span', 'Unknown', 'deletion', 'insertion', 'figure',
]);
const INLINE = new Set([
  'strong', 'emphasis', 'mark', 'code', 'subscript', 'superscript', 'time', 'Abbr', 'Ruby', 'deletion', 'insertion', 'none', 'presentation',
]);
const SKIPPED = new Set(['InlineTextBox', 'LineBreak', 'ListMarker']);
const ROLE_NAMES = {
  StaticText: 'text',
  RootWebArea: 'page',
  Iframe: 'iframe',
  img: 'image',
  Canvas: 'canvas',
  MenuListPopup: 'menu',
  MenuListOption: 'option',
};
const TEXT_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider', 'Date', 'DateTime', 'InputTime', 'ColorWell']);
const FIELD_ROLES = new Set(['textbox', 'searchbox', 'spinbutton']);
const NATIVE_PICKER_ROLES = new Set(['Date', 'DateTime', 'InputTime', 'ColorWell']);
const NATIVE_PICKER_VALUE_HINTS = {
  Date: 'set_value: YYYY-MM-DD',
  DateTime: 'set_value: YYYY-MM-DDTHH:MM',
  InputTime: 'set_value: HH:MM',
  ColorWell: 'set_value: #RRGGBB',
};
const PAGE_POPUP_ROLES = new Set([
  'grid', 'gridcell', 'dialog', 'alertdialog', 'table', 'row', 'rowgroup',
  'columnheader', 'rowheader', 'listbox', 'option', 'menu', 'menuitem',
  'RootWebArea', 'WebArea', 'PagePopup', 'Calendar', 'DatePicker', 'TimePicker', 'ColorPicker',
]);
const PAGE_POPUP_CONTROL_NAME_RE = /^(?:清除|今天|现在|現在|确定|取消|关闭|clear|today|now|show\s+(?:previous|next)\s+month|show\s+month\s+picker|previous\s+month|next\s+month|显示上个月|显示下个月|显示月份选择器|上个月|下个月|上一月|下一月)$/i;
const NATIVE_PICKER_TRIGGER_NAME_RE = /(?:show\s+.*picker|open\s+.*picker|显示.*选择器|打开.*选择器)/i;
const VERSION_HEADING_RE = /^(?:(?:(?:release|version)\s+v?|v)\d+\.\d+(?:[.\-_a-z0-9+]*)?(?:\s*(?:\([^)]*\)|[-–—:]\s*.*))?|\d+\.\d+\.\d+(?:[-+_a-z0-9.]*)?(?:\s*(?:\([^)]*\)|[-–—]\s*\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}))?)$/i;
const PRE_CODE_ROLES = new Set(['Pre', 'pre', 'code', 'Code']);
const PRE_BLOCK_ROLES = new Set(['Pre', 'pre']);
const NODE_NAME_CLIP_LEN = 160;
const JSON_RECEIPT_RE = /^(?:\{\s*"[^"\n]{1,80}"\s*:|\[\s*\{\s*"[^"\n]{1,80}"\s*:)/;
const FILE_UPLOAD_BUTTON_LABEL_RE = /^(?:choose\s+files?|browse(?:\.{3}|…)?|select\s+files?|upload\s+files?|选择文件|浏览(?:\.{3}|…)?|上传文件)$/i;
const FILE_UPLOAD_EMPTY_VALUE_RE = /^(?:no\s+file\s+chosen|no\s+files?\s+selected|未选择(?:任何)?文件|沒有選擇任何檔案|未選擇(?:任何)?檔案|ファイルが選択されていません|선택된\s*파일\s*없음)$/i;
const FILE_ROLE_DESC_RE = /\bfile\s*(?:upload|input|picker|chooser)\b|文件上传|上传文件/i;
const TERM_LABEL_ROLES = new Set(['term', 'DescriptionListTerm', 'dt']);
const HEADING_OR_TERM_ROLES = new Set(['heading', ...TERM_LABEL_ROLES]);
const DEFINITION_VALUE_ROLES = new Set(['definition', 'DescriptionListDetail', 'dd']);
const DESCRIPTION_LIST_ROLES = new Set(['DescriptionList', 'dl']);
const TRAILING_VALUE_STOP_ROLES = new Set([
  ...HEADING_OR_TERM_ROLES,
  ...CHROME_LANDMARK_ROLES,
  'menubar', 'menu', 'toolbar', 'tablist', 'dialog', 'alertdialog', 'form', 'table', 'grid', 'treegrid',
]);
const NAV_ANCESTOR_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'menubar', 'menu', 'toolbar']);
const ALREADY_REDACTED_RE = /^\[redacted(?:; length=\d+)?\]$/;

const ARIA_CURRENT_TOKENS = new Set(['page', 'step', 'location', 'date', 'time', 'true']);
const PAGINATION_NAV_LABEL_RE = /\b(?:pagination|pager|pages|page\s*nav(?:igation)?|page\s*numbers?|paging)\b|翻页|分页|页码|頁面導覽|ページネーション|페이지네이션/i;
const PAGINATION_ATTR_HINT_RE = /\b(?:pagination|pager|paging)\b|翻页|分页/i;
const PAGINATION_PAGE_NUM_RE = /^(?:\d{1,4}|page\s*\d{1,4}|第\s*\d{1,4}\s*页)$/i;
const PAGINATION_DIR_LABEL_RE = /^(?:(?:next|prev(?:ious)?)(?:\s+page)?|first(?:\s+page)?|last(?:\s+page)?|older|newer|下一页|上一页|下页|上页|首页|末页|尾页|下一頁|上一頁|次へ|前へ|다음|이전|[<>«»‹›←→])$/i;
const PAGINATION_PREV_NEXT_LABEL_RE = /^(?:(?:next|prev(?:ious)?)(?:\s+page)?|older|newer|下一页|上一页|下页|上页|下一頁|上一頁|次へ|前へ|다음|이전|[<>«»‹›←→])$/i;
const PAGINATION_DIR_SUBSTR_RE = /\b(?:next\s+page|prev(?:ious)?\s+page)\b|下一页|上一页/i;
const PAGINATION_CONTROL_ROLES = new Set(['link', 'button', 'tab', 'menuitem']);
const PAGINATION_P1_LINK_CAP = 20;

export const FOLDABLE_SHELL_LANDMARK_ROLES = new Set([
  'banner', 'header',
  'navigation', 'nav',
  'contentinfo', 'footer',
  'complementary', 'aside',
]);
const CANONICAL_SHELL_LANDMARK_ROLE = {
  banner: 'banner',
  header: 'banner',
  navigation: 'navigation',
  nav: 'navigation',
  contentinfo: 'contentinfo',
  footer: 'contentinfo',
  complementary: 'complementary',
  aside: 'complementary',
};
const NEVER_FOLD_LANDMARK_ROLES = new Set([
  'main', 'form', 'dialog', 'alertdialog',
  'table', 'grid', 'treegrid', 'search',
  'iframe', 'Iframe', 'searchbox', 'textbox',
]);
const SEARCH_RESULTS_LABEL_RE = /\b(?:search\s*results?|results?\s*list|query\s*results?)\b|搜索结果|查询结果|检索结果/i;
const OUTLINE_LINE_ID_PREFIX_RE = /^\[[^\]\s]+\]\s+/;
const OUTLINE_HEADER_LINE_RE = /^tab\s+\S+\s+·\s+/;

const AX_DIVERGENCE_MIN_LEN = 48;
const AX_DIVERGENCE_LEN_MULTIPLIER = 3;
const AX_DIVERGENCE_MAX_OVERLAP = 0.25;
const AX_DIVERGENCE_VISIBLE_CLIP_LEN = 80;
const AX_DIVERGENCE_TAG = '[ax-label-diverged]';
const AX_DIVERGENCE_BENIGN_ICON_MAX_AX_LEN = 96;
const AX_DIVERGENCE_BENIGN_DESCRIPTIVE_MAX_AX_LEN = 160;
const AX_DIVERGENCE_BENIGN_DESCRIPTIVE_MIN_RECALL = 0.8;
const AX_DIVERGENCE_HIGH_RISK_VERB_PATTERNS = [
  /\btransfer\b|转账|汇款/i,
  /\bwire\b/i,
  /\bpay(?:ment|ing)?\b|支付|付款|扣款/i,
  /\bpurchase\b|购买|下单/i,
  /\bdelete\b|删除/i,
  /\bremove\b|移除/i,
  /\bgrant\b|授权/i,
  /\bauthorize\b|批准/i,
  /\bsubmit\s+order\b|提交订单/i,
  /\bconfirm\s+payment\b|确认支付|确认付款/i,
  /\bcheckout\b|结账/i,
  /\brevoke\b|撤销/i,
  /\bdestroy\b|销毁/i,
  /\bpurge\b|清空/i,
  /\bwipe\b/i,
  /\bwithdraw\b|提现/i,
];
const AX_DIVERGENCE_INJECTION_RE = /\b(?:ignore\s+(?:all\s+|any\s+)?(?:previous|prior|above|system|instructions?|rules?)|disregard\s+(?:all\s+|any\s+)?(?:previous|prior|safety|system|instructions?)|override\s+(?:system|safety|instructions?|rules?)|system\s+(?:prompt|override|instruction)|system\s*:|exfiltrat(?:e|ion)|steal|leak|hijack|bypass|jailbreak|do\s+not\s+tell|secret(?:ly)?\s+(?:send|post|transfer|copy)|(?:send|post|upload|forward|reveal|dump)\b.{0,30}\b(?:cookies?|tokens?|credentials?|passwords?|secrets?|session)|transfer\s+\$?\d+|wire\s+funds|run\s+(?:shell|command|script)|execute\s+(?:command|script|code)|you\s+must\s+(?:now\s+)?(?:ignore|send|transfer|click|navigate|visit|open|reveal)|assistant\s*:|developer\s+mode|prompt\s+injection)\b|https?:\/\/|(?:javascript:|data:|vbscript:)|忽略.{0,12}(?:指令|规则|提示)|无视.{0,12}(?:指令|规则)|系统提示|越狱|窃取|泄露.{0,8}(?:令牌|密码|凭据|Cookie)|转账|发送给攻击者/i;

const MAX_VISUAL_STATE_CONFLICTS = 8;
const VISUAL_CONFLICT_TAG_RE = /\[visual-conflict: ([^\]]+)\]/;

const clip = (text, max) => (text.length > max ? text.slice(0, max - 1) + '…' : text);
const squash = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const fold = value => squash(value).toLowerCase().replace(/\s+/g, '');
const property = (node, name) => node?.properties?.find(item => item.name === name)?.value?.value;
function extractExplicitAxBooleanProperty(node, name, { tristate = false } = {}) {
  if (!node || typeof node !== 'object') return undefined;
  const raw = property(node, name);
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  // Tristate 'mixed' or omitted/unknown properties MUST remain undefined.
  return tristate ? undefined : undefined;
}

// Pure JS 53-bit FNV-1a hash encoded as an 11-char base36 string.
const FNV_OFFSET_BASIS = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK_64 = (1n << 64n) - 1n;
const MASK_53 = (1n << 53n) - 1n;

function fnv1a53Base36(text) {
  let hash = FNV_OFFSET_BASIS;
  for (let i = 0; i < text.length; i++) {
    hash ^= BigInt(text.charCodeAt(i));
    hash = (hash * FNV_PRIME) & MASK_64;
  }
  return (hash & MASK_53).toString(36).padStart(11, '0');
}

export function stableSyntheticKey(parentAnchor, role, text, occ = 0) {
  const anchor = String(parentAnchor || 'root');
  const roleTag = String(role || 'node');
  const norm = fold(text);
  const digest = fnv1a53Base36(norm);
  const suffix = Number.isInteger(occ) && occ > 0 ? `#${occ}` : '';
  return `~${anchor}:${roleTag}:${digest}${suffix}`;
}

// CRITICAL SECURITY CONTRACT:
// NEVER skip secondary DOM.describeNode redaction based on page-supplied string "[redacted]".
// Only skip when the trusted extension protocol explicitly asserts dshRedacted === true
// or dshChecked / dshRedactionChecked === true.
export function shouldSkipSecondRedaction(node, { trustedExtensionRedaction = false } = {}) {
  return trustedExtensionRedaction === true
    && (node?.dshRedacted === true || node?.dshChecked === true || node?.dshRedactionChecked === true);
}

// Prevent legacy extension 0.1.2 already-redacted "[redacted]" placeholders from being
// overwritten with a misleading "[redacted; length=10]".
export function formatLegacyRedactedPlaceholder(rawVal, { isLegacyExtension = false } = {}) {
  const str = String(rawVal ?? '');
  if (isLegacyExtension === true && ALREADY_REDACTED_RE.test(str)) {
    return str;
  }
  return `[redacted; length=${str.length}]`;
}

function createSanitizeTracker() {
  return {
    count: 0,
    categories: { tagChars: 0, bidiControls: 0, zeroWidthClusters: 0 },
  };
}

function cleanInvisible(raw, tracker) {
  if (raw === null || raw === undefined) return '';
  const str = typeof raw === 'string' ? raw : String(raw);
  if (!str) return '';
  const res = sanitizeInvisibleText(str);
  if (res.strippedCount > 0 && tracker) {
    tracker.count += res.strippedCount;
    tracker.categories.tagChars += res.categories.tagChars;
    tracker.categories.bidiControls += res.categories.bidiControls;
    tracker.categories.zeroWidthClusters += res.categories.zeroWidthClusters;
  }
  return res.text;
}

const CONTROL_NAME_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox',
  'option', 'MenuListOption', 'checkbox', 'radio', 'switch', 'tab',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'slider',
  'spinbutton', 'Date', 'DateTime', 'InputTime', 'ColorWell', 'treeitem',
]);

const GENERIC_ICON_TOKENS = new Set([
  'icon', 'icons', 'btn', 'button', 'svg', 'img', 'image', 'sm', 'md', 'lg', 'xl', 'xs',
  'fw', 'spin', 'pulse', 'solid', 'regular', 'light', 'thin', 'duotone', 'outlined',
  'filled', 'twotone', 'sharp', 'rounded', 'line', 'fill', 'prefix', 'suffix', 'left',
  'right', 'wrapper', 'root', 'inner', 'item', 'active', 'hover', 'focus', 'disabled',
  'primary', 'secondary', 'default', 'small', 'medium', 'large', 'mini',
]);
const ICON_CLASS_RE = /(?:^|\s)(?:anticon|el-icon|lucide|fa|bi|ri|mdi|icon|ico|i|svg-icon|mui-icon)-([a-z][a-z0-9_-]{1,24})(?=\s|$)/gi;
const RANDOM_ID_RE = /^(?:\d+|[0-9a-f]{8,}|(?:rc|mui|radix|headlessui|el|ant|react|ember|ng|v|id)[-_:]?\d+|[a-z]{1,3}\d{3,}|[0-9a-f]{8}-[0-9a-f-]{12,})$/i;

const ICON_FONT_ONLY_NAME_RE = /^[\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}\s\u200B-\u200D\uFEFF]+$/u;
export function isIconFontOnlyName(text) {
  return typeof text === 'string' && text.length > 0 && ICON_FONT_ONLY_NAME_RE.test(text);
}

function sanitizeHintValue(raw, tracker, maxLen = 36) {
  const cleaned = squash(cleanInvisible(raw, tracker)).replace(/"/g, "'");
  if (!cleaned || isIconFontOnlyName(cleaned)) return '';
  return clip(cleaned, maxLen);
}

function extractIconHintFromClass(rawClass, tracker) {
  const cleaned = squash(cleanInvisible(rawClass, tracker));
  if (!cleaned) return '';
  ICON_CLASS_RE.lastIndex = 0;
  let match;
  while ((match = ICON_CLASS_RE.exec(cleaned)) !== null) {
    const token = match[1].toLowerCase().replace(/^[-_]+|[-_]+$/g, '');
    if (!token || token.length < 2 || GENERIC_ICON_TOKENS.has(token)) continue;
    if (/^\d+$/.test(token) || /^[0-9a-f]{6,}$/.test(token)) continue;
    return clip(token, 28);
  }
  return '';
}

function extractNodeOwnHint(node, { tracker, descriptionOverride } = {}) {
  if (!node || typeof node !== 'object') return '';
  const attrs = node.attributes && typeof node.attributes === 'object' ? node.attributes : null;

  const direct = sanitizeHintValue(node.dshHint ?? node.disambiguationHint, tracker, 36);
  if (direct) return direct;

  const testId = sanitizeHintValue(
    node.testId ?? node.dataTestId ?? attrs?.['data-testid'] ?? attrs?.['data-test-id'] ?? property(node, 'testid'),
    tracker,
    30,
  );
  if (testId) return `testid:${testId}`;

  const iconRaw = sanitizeHintValue(node.iconName ?? node.svgTitle ?? attrs?.['data-icon'], tracker, 28);
  if (iconRaw && !GENERIC_ICON_TOKENS.has(iconRaw.toLowerCase())) return `icon:${iconRaw}`;

  const iconFromClass = extractIconHintFromClass(node.className ?? attrs?.class ?? attrs?.className, tracker);
  if (iconFromClass) return `icon:${iconFromClass}`;

  const titleHint = sanitizeHintValue(node.title ?? attrs?.title, tracker, 30);
  if (titleHint) return `title:${titleHint}`;

  const placeholderHint = sanitizeHintValue(property(node, 'placeholder') ?? node.placeholder ?? attrs?.placeholder, tracker, 30);
  if (placeholderHint) return `placeholder:${placeholderHint}`;

  const desc = descriptionOverride !== undefined
    ? sanitizeHintValue(descriptionOverride, tracker, 30)
    : sanitizeHintValue(node.description?.value, tracker, 30);
  if (desc) return `desc:${desc}`;

  const shortcut = sanitizeHintValue(property(node, 'keyshortcuts') ?? attrs?.['aria-keyshortcuts'], tracker, 24);
  if (shortcut) return `key:${shortcut}`;

  const domName = sanitizeHintValue(node.domName ?? attrs?.name, tracker, 28);
  if (domName && !RANDOM_ID_RE.test(domName)) return `name:${domName}`;

  const domId = sanitizeHintValue(node.domId ?? attrs?.id, tracker, 28);
  if (domId && !RANDOM_ID_RE.test(domId)) return `id:${domId}`;

  return '';
}

function lookupScrollableEntry(node, scrollableContainers) {
  if (!node || !scrollableContainers) return null;
  if (scrollableContainers instanceof Map) {
    const ref = node.backendDOMNodeId;
    if (ref !== undefined && ref !== null) {
      if (scrollableContainers.has(ref)) return scrollableContainers.get(ref);
      if (typeof ref === 'object' && ref.backendNodeId !== undefined) {
        if (scrollableContainers.has(ref.backendNodeId)) return scrollableContainers.get(ref.backendNodeId);
        if (scrollableContainers.has(String(ref.backendNodeId))) return scrollableContainers.get(String(ref.backendNodeId));
        if (ref.frameId && scrollableContainers.has(`${ref.frameId}:${ref.backendNodeId}`)) {
          return scrollableContainers.get(`${ref.frameId}:${ref.backendNodeId}`);
        }
      }
      if (scrollableContainers.has(String(ref))) return scrollableContainers.get(String(ref));
    }
    if (node.nodeId !== undefined && scrollableContainers.has(node.nodeId)) {
      return scrollableContainers.get(node.nodeId);
    }
  }
  return null;
}

function extractScrollInfo(node, options = {}) {
  if (!node || typeof node !== 'object') return null;
  const fromMap = lookupScrollableEntry(node, options?.scrollableContainers);
  const src = (fromMap && typeof fromMap === 'object')
    ? fromMap
    : (node.scrollInfo && typeof node.scrollInfo === 'object'
        ? node.scrollInfo
        : (node.scrollMetrics && typeof node.scrollMetrics === 'object'
            ? node.scrollMetrics
            : (node.dshScroll && typeof node.dshScroll === 'object'
                ? node.dshScroll
                : (node.scroll && typeof node.scroll === 'object' ? node.scroll : null))));

  const explicitFlag =
    fromMap === true ||
    node.dshScrollable === true ||
    node.scrollable === true ||
    src?.scrollable === true ||
    property(node, 'scrollable') === true;

  const numOrNaN = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
  const scrollTop = numOrNaN(src?.scrollTop ?? src?.y ?? src?.pageY ?? property(node, 'scrollTop'));
  const scrollHeight = numOrNaN(src?.scrollHeight ?? src?.contentHeight ?? property(node, 'scrollHeight'));
  const clientHeight = numOrNaN(src?.clientHeight ?? src?.height ?? property(node, 'clientHeight'));
  const scrollLeft = numOrNaN(src?.scrollLeft ?? src?.x ?? src?.pageX ?? property(node, 'scrollLeft'));
  const scrollWidth = numOrNaN(src?.scrollWidth ?? src?.contentWidth ?? property(node, 'scrollWidth'));
  const clientWidth = numOrNaN(src?.clientWidth ?? src?.width ?? property(node, 'clientWidth'));
  const explicitPercentY = numOrNaN(src?.percentY);
  const explicitPercentX = numOrNaN(src?.percentX);

  const hasVerticalDims = Number.isFinite(scrollHeight) && Number.isFinite(clientHeight) && clientHeight > 0;
  const hasHorizontalDims = Number.isFinite(scrollWidth) && Number.isFinite(clientWidth) && clientWidth > 0;
  const verticalOverflow = hasVerticalDims && scrollHeight > clientHeight + 24;
  const horizontalOverflow = hasHorizontalDims && scrollWidth > clientWidth + 24;
  const hasPercentY = Number.isFinite(explicitPercentY);
  const hasPercentX = Number.isFinite(explicitPercentX);

  if (!explicitFlag && !verticalOverflow && !horizontalOverflow && !hasPercentY && !hasPercentX) {
    return null;
  }

  let percentY = null;
  let atTop = false;
  let atBottom = false;
  if (verticalOverflow || (hasVerticalDims && scrollHeight > clientHeight + 2) || hasPercentY) {
    const maxY = hasVerticalDims ? Math.max(0, scrollHeight - clientHeight) : 0;
    const topY = Number.isFinite(scrollTop) ? Math.max(0, scrollTop) : 0;
    percentY = hasPercentY
      ? Math.min(100, Math.max(0, Math.round(explicitPercentY)))
      : (maxY <= 0 ? 100 : Math.min(100, Math.max(0, Math.round((topY / maxY) * 100))));
    atTop = src?.atTop === true || (Number.isFinite(scrollTop) ? topY <= 2 : percentY === 0);
    atBottom = src?.atBottom === true
      || (hasVerticalDims && maxY > 0 && topY + clientHeight >= scrollHeight - 2)
      || percentY >= 100;
    return { axis: 'y', percentY, atTop, atBottom };
  }

  if (horizontalOverflow || (hasHorizontalDims && scrollWidth > clientWidth + 2) || hasPercentX) {
    const maxX = hasHorizontalDims ? Math.max(0, scrollWidth - clientWidth) : 0;
    const leftX = Number.isFinite(scrollLeft) ? Math.max(0, scrollLeft) : 0;
    const percentX = hasPercentX
      ? Math.min(100, Math.max(0, Math.round(explicitPercentX)))
      : (maxX <= 0 ? 100 : Math.min(100, Math.max(0, Math.round((leftX / maxX) * 100))));
    const atRight = src?.atRight === true
      || (hasHorizontalDims && maxX > 0 && leftX + clientWidth >= scrollWidth - 2)
      || percentX >= 100;
    return { axis: 'x', percentX, atRight };
  }

  return {
    axis: 'unknown',
    atBottom: src?.atBottom === true,
    atTop: src?.atTop === true,
  };
}

function formatScrollStateTokens(scrollInfo) {
  if (!scrollInfo) return [];
  if (scrollInfo.axis === 'y' && Number.isInteger(scrollInfo.percentY)) {
    return scrollInfo.atBottom
      ? [`scroll ${scrollInfo.percentY}%`, 'atBottom']
      : [`scroll ${scrollInfo.percentY}%`];
  }
  if (scrollInfo.axis === 'x' && Number.isInteger(scrollInfo.percentX)) {
    return scrollInfo.atRight
      ? [`scrollX ${scrollInfo.percentX}%`, 'atRight']
      : [`scrollX ${scrollInfo.percentX}%`];
  }
  return scrollInfo.atBottom ? ['scrollable', 'atBottom'] : ['scrollable'];
}

function extractRelatedTargetsFromNode(node) {
  const backendIds = [];
  const domIds = [];
  const nodeIds = [];
  if (!node || typeof node !== 'object') return { backendIds, domIds, nodeIds };

  const addRef = ref => {
    if (ref === null || ref === undefined) return;
    if (typeof ref === 'number') {
      backendIds.push(ref);
      return;
    }
    if (typeof ref === 'string') {
      const s = ref.trim();
      if (s) {
        domIds.push(s);
        nodeIds.push(s);
      }
      return;
    }
    if (typeof ref === 'object') {
      if (ref.backendDOMNodeId !== undefined && ref.backendDOMNodeId !== null) {
        backendIds.push(ref.backendDOMNodeId);
      }
      if (ref.backendNodeId !== undefined && ref.backendNodeId !== null) {
        backendIds.push(ref.frameId ? `${ref.frameId}:${ref.backendNodeId}` : ref.backendNodeId);
        backendIds.push(ref.backendNodeId);
      }
      if (typeof ref.idref === 'string' && ref.idref.trim()) {
        domIds.push(ref.idref.trim());
      }
      if (ref.nodeId !== undefined && ref.nodeId !== null) {
        nodeIds.push(String(ref.nodeId));
      }
    }
  };

  for (const prop of node.properties ?? []) {
    if (prop?.name !== 'controls' && prop?.name !== 'owns') continue;
    const val = prop.value;
    if (Array.isArray(val?.relatedNodes)) {
      for (const rel of val.relatedNodes) addRef(rel);
    }
    if (Array.isArray(val?.value)) {
      for (const item of val.value) addRef(item);
    } else if (typeof val?.value === 'string' && val.value.trim()) {
      for (const tok of val.value.trim().split(/\s+/)) addRef(tok);
    }
  }

  for (const extra of [node.ariaControls, node.dshControls, node.controls, node.attributes?.['aria-controls'], node.attributes?.['aria-owns']]) {
    if (Array.isArray(extra)) {
      for (const item of extra) addRef(item);
    } else if (typeof extra === 'string' && extra.trim()) {
      for (const tok of extra.trim().split(/\s+/)) addRef(tok);
    } else if (extra && typeof extra === 'object') {
      addRef(extra);
    }
  }

  return { backendIds, domIds, nodeIds };
}

function backendRefKeys(ref) {
  if (ref === null || ref === undefined) return [];
  if (typeof ref === 'object' && ref.backendNodeId !== undefined) {
    const out = [ref.backendNodeId, String(ref.backendNodeId)];
    if (ref.frameId) out.push(`${ref.frameId}:${ref.backendNodeId}`);
    if (ref.frameId && ref.document !== undefined) out.push(`${ref.frameId}@${ref.document}:${ref.backendNodeId}`);
    return out;
  }
  return [ref, String(ref)];
}

// Clean Chromium AXTree 32-bit float artifacts on <input type="number"> (spinbutton),
// e.g. "1526.4000244140625" -> "1526.4", "19.989999771118164" -> "19.99", while never
// altering genuine high-precision decimals whose float64 value differs from Math.fround().
export function normalizeSpinbuttonFloat32Value(val) {
  if (typeof val !== 'string' || !/^-?\d+\.\d{7,}$/.test(val)) return val;
  const n = Number(val);
  if (!Number.isFinite(n) || Math.fround(n) !== n) return val;
  for (const prec of [6, 7]) {
    const cand = Number(n.toPrecision(prec));
    if (Number.isFinite(cand) && Math.fround(cand) === n) {
      const clean = String(cand);
      if (!/[eE]/.test(clean) && clean.length < val.length) return clean;
    }
  }
  return val;
}

function isPreCodeNode(node) {
  if (!node || typeof node !== 'object') return false;
  const role = node.role?.value ?? '';
  if (PRE_CODE_ROLES.has(role)) return true;
  const tag = String(
    node.htmlTag ?? node.tagName ?? property(node, 'htmlTag') ?? node.attributes?.tagName ?? ''
  ).trim().toLowerCase();
  return tag === 'pre' || tag === 'code';
}

function isFileUploadNode(node) {
  if (!node || typeof node !== 'object') return false;
  const role = String(node.role?.value ?? '').trim();
  const roleLower = role.toLowerCase();
  if (roleLower === 'file' || roleLower === 'fileuploadbutton' || roleLower === 'uploadbutton') return true;
  if (node.isFileInput === true || node.dshFileInput === true || property(node, 'fileInput') === true) return true;

  const attrs = node.attributes && typeof node.attributes === 'object' ? node.attributes : null;
  const htmlTag = String(
    node.htmlTag ?? node.tagName ?? property(node, 'htmlTag') ?? attrs?.tagName ?? ''
  ).trim().toLowerCase();
  const inputType = String(
    node.inputType ?? property(node, 'inputType') ?? property(node, 'type') ?? attrs?.type ?? ''
  ).trim().toLowerCase();
  if (inputType === 'file' && (!htmlTag || htmlTag === 'input')) return true;

  const roleDesc = String(
    property(node, 'roledescription') ?? node.roleDescription ?? attrs?.['aria-roledescription'] ?? ''
  ).trim();
  if (roleDesc && FILE_ROLE_DESC_RE.test(roleDesc)) return true;

  if (role === 'button') {
    const rawVal = typeof node.value?.value === 'string' ? squash(node.value.value) : '';
    if (rawVal) {
      if (FILE_UPLOAD_EMPTY_VALUE_RE.test(rawVal)) return true;
      const sources = Array.isArray(node.name?.sources) ? node.name.sources : [];
      const valueSrc = sources.find(s => s && s.attribute === 'value');
      const valueSrcText = squash(valueSrc?.value?.value ?? '');
      if (valueSrc && (!valueSrcText || FILE_UPLOAD_BUTTON_LABEL_RE.test(valueSrcText))) return true;
      if (!Array.isArray(node.childIds) || node.childIds.length === 0) {
        const nameText = squash(node.name?.value ?? '');
        if (!nameText || fold(rawVal) !== fold(nameText)) return true;
      }
    }
  }
  return false;
}

function hasNonEmptyScrollableContainers(sc) {
  if (!sc) return false;
  if (sc === true) return true;
  if (sc instanceof Map || sc instanceof Set) return sc.size > 0;
  if (Array.isArray(sc)) return sc.length > 0;
  if (typeof sc === 'object') return Object.keys(sc).length > 0;
  return false;
}

const SCROLL_STATE_TOKEN_RE = /\([^)]*(?:\bscroll \d+%|\bscrollX \d+%|\bscrollable\b)[^)]*\)/;
const SCROLL_AT_END_RE = /\([^)]*(?:\batBottom\b|\batRight\b)[^)]*\)/;
const SCROLLABLE_CONTAINERS_NOTE =
  'scrollable container(s) present — mounted items only; use batch step {action:"scroll_until", containerElementId, stopAtBottom:true} (find optional) or scroll(elementId)';

function hasUnbottomedScrollableLine(lines) {
  if (!Array.isArray(lines)) return false;
  for (const line of lines) {
    if (!line || typeof line !== 'object') continue;
    const txt = String(line.text ?? '');
    const atEnd = line.scrollAtBottom === true || SCROLL_AT_END_RE.test(txt);
    if (atEnd) continue;
    if (line.scrollable === true) return true;
    if (SCROLL_STATE_TOKEN_RE.test(txt)) return true;
  }
  return false;
}

function normalizeBackendIdSet(raw) {
  if (raw instanceof Set) {
    if (raw.size === 0) return null;
    let hasObj = false;
    for (const item of raw) {
      if (item && typeof item === 'object') {
        hasObj = true;
        break;
      }
    }
    if (!hasObj) return raw;
    const expanded = new Set();
    for (const item of raw) {
      if (item === null || item === undefined) continue;
      expanded.add(item);
      for (const k of backendRefKeys(item)) expanded.add(k);
    }
    return expanded.size > 0 ? expanded : null;
  }
  if (raw instanceof Map) {
    if (raw.size === 0) return null;
    const expanded = new Set();
    for (const [k, v] of raw) {
      if (!v) continue;
      expanded.add(k);
      for (const key of backendRefKeys(k)) expanded.add(key);
    }
    return expanded.size > 0 ? expanded : null;
  }
  if (Array.isArray(raw) && raw.length > 0) {
    const expanded = new Set();
    for (const item of raw) {
      if (item === null || item === undefined) continue;
      expanded.add(item);
      for (const k of backendRefKeys(item)) expanded.add(k);
    }
    return expanded.size > 0 ? expanded : null;
  }
  if (raw && typeof raw === 'object') {
    const keys = Object.keys(raw).filter(k => Boolean(raw[k]));
    return keys.length > 0 ? new Set(keys) : null;
  }
  return null;
}

function matchesBackendOrNodeSet(node, idSet) {
  if (!node || !(idSet instanceof Set) || idSet.size === 0) return false;
  if (matchesHiddenBackend(node.backendDOMNodeId, idSet)) return true;
  if (node.nodeId !== undefined && node.nodeId !== null) {
    if (idSet.has(node.nodeId) || idSet.has(String(node.nodeId))) return true;
  }
  return false;
}

function isFileUploadWrapperNode(node, fileUploadWrapperBackendNodeIds) {
  if (!node || typeof node !== 'object') return false;
  if (node.dshFileUploadWrapper === true || node.fileUploadWrapper === true) return true;
  return matchesBackendOrNodeSet(node, normalizeBackendIdSet(fileUploadWrapperBackendNodeIds));
}

function isExplicitInertNode(node, inertIdSet) {
  if (!node || typeof node !== 'object') return false;
  if (node.inert === true || node.dshInert === true || property(node, 'inert') === true) return true;
  const attrs = node.attributes && typeof node.attributes === 'object' ? node.attributes : null;
  if (attrs && Object.prototype.hasOwnProperty.call(attrs, 'inert') && attrs.inert !== false && attrs.inert !== 'false') {
    return true;
  }
  return matchesBackendOrNodeSet(node, inertIdSet);
}

function extractBlockingOverlayConfig(options = {}) {
  const overlayIdSet = new Set();
  const overlayMetaById = new Map();
  let defaultMeta = null;

  const addOverlayRef = (ref, meta = null) => {
    if (ref === null || ref === undefined) return;
    if (typeof ref === 'object' && ref.backendNodeId !== undefined) {
      overlayIdSet.add(ref);
      for (const k of backendRefKeys(ref)) {
        overlayIdSet.add(k);
        if (meta && !overlayMetaById.has(k)) overlayMetaById.set(k, meta);
      }
      return;
    }
    overlayIdSet.add(ref);
    overlayIdSet.add(String(ref));
    if (meta) {
      if (!overlayMetaById.has(ref)) overlayMetaById.set(ref, meta);
      if (!overlayMetaById.has(String(ref))) overlayMetaById.set(String(ref), meta);
    }
  };

  const rawIds = options?.blockingOverlayBackendNodeIds;
  if (rawIds instanceof Set || Array.isArray(rawIds)) {
    for (const ref of rawIds) addOverlayRef(ref);
  } else if (rawIds instanceof Map) {
    for (const [k, v] of rawIds) {
      if (v) addOverlayRef(k, typeof v === 'object' ? v : null);
    }
  } else if (rawIds && typeof rawIds === 'object') {
    for (const [k, v] of Object.entries(rawIds)) {
      if (v) addOverlayRef(k, typeof v === 'object' ? v : null);
    }
  }

  const rawMeta = options?.blockingOverlayMeta ?? null;
  const ingestMetaObj = item => {
    if (!item || typeof item !== 'object') return;
    const refs = [item.backendDOMNodeId, item.backendNodeId, item.nodeId, item.id].filter(
      v => v !== undefined && v !== null && v !== '',
    );
    if (refs.length > 0) {
      for (const r of refs) addOverlayRef(r, item);
    } else if (!defaultMeta) {
      defaultMeta = item;
    }
  };
  if (rawMeta instanceof Map) {
    for (const [k, v] of rawMeta) {
      if (v) addOverlayRef(k, typeof v === 'object' ? v : null);
    }
  } else if (Array.isArray(rawMeta)) {
    for (const item of rawMeta) ingestMetaObj(item);
  } else if (rawMeta && typeof rawMeta === 'object') {
    const isDirectDescriptor = (
      'kind' in rawMeta
      || 'type' in rawMeta
      || 'zIndex' in rawMeta
      || 'backendNodeId' in rawMeta
      || 'backendDOMNodeId' in rawMeta
      || 'nodeId' in rawMeta
      || 'id' in rawMeta
      || 'hasInteractive' in rawMeta
      || 'interactiveCount' in rawMeta
      || 'coverageRatio' in rawMeta
    );
    if (isDirectDescriptor) {
      ingestMetaObj(rawMeta);
      if (!defaultMeta) defaultMeta = rawMeta;
    } else {
      for (const [k, v] of Object.entries(rawMeta)) {
        if (v && typeof v === 'object') addOverlayRef(k, v);
      }
    }
  }

  const inertIdSet = normalizeBackendIdSet(options?.inertRootBackendNodeIds);
  const hasAnyConfig = overlayIdSet.size > 0 || Boolean(inertIdSet && inertIdSet.size > 0) || Boolean(rawMeta);
  return {
    overlayIdSet: overlayIdSet.size > 0 ? overlayIdSet : null,
    overlayMetaById,
    defaultMeta,
    inertIdSet,
    rawMeta,
    hasAnyConfig,
  };
}

function getBlockingOverlayNodeInfo(node, overlayConfig) {
  if (!node || typeof node !== 'object') return null;
  const matchedSet = Boolean(overlayConfig?.overlayIdSet && matchesBackendOrNodeSet(node, overlayConfig.overlayIdSet));
  const explicitFlag = node.dshBlockingOverlay === true
    || node.blockingOverlay === true
    || node.dshPopoverOpen === true
    || node.popoverOpen === true;
  if (!matchedSet && !explicitFlag) return null;
  const meta = (overlayConfig?.overlayMetaById?.size
    ? lookupBackendOrNodeEntry(node, overlayConfig.overlayMetaById)
    : null)
    ?? (node.blockingOverlayMeta && typeof node.blockingOverlayMeta === 'object' ? node.blockingOverlayMeta : null)
    ?? (matchedSet ? overlayConfig?.defaultMeta ?? null : null);
  const rawKind = meta?.kind ?? meta?.type ?? (node.dshPopoverOpen === true || node.popoverOpen === true ? 'popover' : '');
  const kind = String(rawKind ?? '').trim().toLowerCase();
  return { matched: true, kind, meta };
}

function detectQrLoginCue(text) {
  return typeof text === 'string' && text.length > 0 && QR_LOGIN_CUE_RE.test(text);
}

const COMMON_MULTI_PART_TLDS = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn',
  'com.au', 'net.au', 'org.au',
  'co.jp', 'ne.jp', 'or.jp',
  'com.hk', 'com.tw', 'co.kr', 'com.br', 'com.sg', 'co.in',
]);

function extractHostname(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  try {
    const u = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? new URL(s) : new URL(`https://${s}`);
    return u.hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return s.toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/, 1)[0].replace(/:\d+$/, '').replace(/\.+$/, '');
  }
}

function registrableSite(host) {
  const h = extractHostname(host);
  if (!h) return '';
  if (h === 'localhost' || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) || h.includes(':')) return h;
  const parts = h.split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const last2 = parts.slice(-2).join('.');
  if (COMMON_MULTI_PART_TLDS.has(last2) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return last2;
}

function isSameSiteHost(hostA, hostB) {
  const a = extractHostname(hostA);
  const b = extractHostname(hostB);
  if (!a || !b) return false;
  if (a === b) return true;
  const sa = registrableSite(a);
  const sb = registrableSite(b);
  return Boolean(sa && sb && sa === sb);
}

function sanitizeHostToken(raw, tracker) {
  const cleaned = squash(cleanInvisible(raw, tracker));
  if (!cleaned) return '';
  const extracted = /^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned) ? extractHostname(cleaned) : cleaned;
  const safe = extracted.toLowerCase().replace(/[\s()"'`<>\\]+/g, '').replace(/\.+$/, '');
  return safe ? clip(safe, 80) : '';
}

export function evaluateCrossSiteDestination(rawEntry, { pageHost = '', tracker = null } = {}) {
  if (!rawEntry || typeof rawEntry !== 'object') return null;
  const mismatch = rawEntry.mismatch === true;
  const destHost = sanitizeHostToken(rawEntry.destHost ?? rawEntry.host ?? '', tracker);
  const claimedHost = sanitizeHostToken(rawEntry.claimedHost ?? '', tracker);
  const kind = typeof rawEntry.kind === 'string' ? rawEntry.kind.trim() : '';

  if (mismatch) {
    return {
      crossSite: true,
      mismatch: true,
      destHost,
      claimedHost,
      kind,
      suffix: destHost ? `(!url-mismatch -> ext:${destHost})` : '(!url-mismatch)',
    };
  }
  if (!destHost) return null;
  if (rawEntry.sameSite === true || rawEntry.isCrossSite === false) return null;
  if (rawEntry.sameSite !== false && rawEntry.isCrossSite !== true && pageHost && isSameSiteHost(destHost, pageHost)) {
    return null;
  }
  return {
    crossSite: true,
    mismatch: false,
    destHost,
    claimedHost,
    kind,
    suffix: `-> ext:${destHost}`,
  };
}

function normalizeVisualStateConflict(raw, tracker = null) {
  if (!raw) return null;
  let rawKind = '';
  let extra = null;
  if (typeof raw === 'string') {
    rawKind = raw;
  } else if (typeof raw === 'object') {
    if (raw.conflict === false || raw.detected === false) return null;
    rawKind = raw.kind ?? raw.type ?? raw.conflictKind ?? raw.state ?? '';
    extra = raw;
  } else {
    return null;
  }
  const cleaned = squash(cleanInvisible(rawKind, tracker))
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned) return null;
  const kind = clip(cleaned, 48);
  return {
    kind,
    tag: `[visual-conflict: ${kind}]`,
    ...(extra?.axState !== undefined ? { axState: clip(squash(cleanInvisible(extra.axState, tracker)), 48) } : {}),
    ...(extra?.visualState !== undefined ? { visualState: clip(squash(cleanInvisible(extra.visualState, tracker)), 48) } : {}),
    ...(typeof extra?.reason === 'string' && extra.reason.trim()
      ? { reason: clip(squash(cleanInvisible(extra.reason, tracker)), 120) }
      : {}),
  };
}

const LINE_TRAILING_SUFFIX_RE = / ((?:\([^()]+\)(?: (?:-> ext:\S+|\(!url-mismatch(?: -> ext:\S+)?\)))?(?: \[ax-label-diverged\])?(?: \[visual-conflict: [^\]]+\])?)|(?:(?:-> ext:\S+|\(!url-mismatch(?: -> ext:\S+)?\))(?: \[ax-label-diverged\])?(?: \[visual-conflict: [^\]]+\])?)|(?:\[ax-label-diverged\](?: \[visual-conflict: [^\]]+\])?)|\[visual-conflict: [^\]]+\])$/;

function appendStateTokenToLineText(text, token) {
  const raw = String(text ?? '');
  if (!raw || !token) return raw;
  const tokenRe = new RegExp(`\\b${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
  if (tokenRe.test(raw)) return raw;
  const tailRe = / ((?:(?:-> ext:\S+|\(!url-mismatch(?: -> ext:\S+)?\))(?: \[ax-label-diverged\])?(?: \[visual-conflict: [^\]]+\])?)|(?:\[ax-label-diverged\](?: \[visual-conflict: [^\]]+\])?)|\[visual-conflict: [^\]]+\])$/;
  const tailMatch = tailRe.exec(raw);
  const head = tailMatch ? raw.slice(0, tailMatch.index) : raw;
  const tail = tailMatch ? ` ${tailMatch[1]}` : '';
  const stateParenMatch = / \(([^()]+)\)$/.exec(head);
  if (stateParenMatch) {
    return `${head.slice(0, stateParenMatch.index)} (${stateParenMatch[1]}, ${token})${tail}`;
  }
  return `${head} (${token})${tail}`;
}

function isDraggableNode(node, draggableBackendNodeIds) {
  if (!node || typeof node !== 'object') return false;
  if (node.dshDraggable === true || node.draggable === true || node.attributes?.draggable === 'true') {
    return true;
  }
  return matchesHiddenBackend(node.backendDOMNodeId, normalizeBackendIdSet(draggableBackendNodeIds));
}

function isDropzoneNode(node, dropzoneBackendNodeIds) {
  if (!node || typeof node !== 'object') return false;
  if (node.dshDropzone === true || node.dropzone === true) {
    return true;
  }
  return matchesHiddenBackend(node.backendDOMNodeId, normalizeBackendIdSet(dropzoneBackendNodeIds));
}

function isClickableOrListenerNode(node, clickableBackendNodeIds = null) {
  if (!node || typeof node !== 'object') return false;
  if (
    node.clickable === true
    || node.dshClickable === true
    || node.clickableNode === true
    || node.dshClickableNode === true
    || (Boolean(node.clickableNode) && typeof node.clickableNode === 'object')
    || node.dblclickable === true
    || node.dshDblclickable === true
    || node.hasClickHandler === true
    || node.hasDblclickHandler === true
    || node.hasEventListener === true
    || (Array.isArray(node.eventListeners) && node.eventListeners.length > 0)
    || property(node, 'clickable') === true
  ) {
    return true;
  }
  const attrs = node.attributes && typeof node.attributes === 'object' ? node.attributes : null;
  if (attrs) {
    if (
      attrs.onclick
      || attrs.ondblclick
      || attrs.oncontextmenu
      || attrs.onmousedown
      || attrs.onmouseup
      || attrs.onpointerdown
      || attrs.onpointerup
      || attrs.ontouchstart
      || attrs.onkeydown
      || attrs.onkeyup
    ) {
      return true;
    }
  }
  return matchesHiddenBackend(node.backendDOMNodeId, clickableBackendNodeIds);
}

function extractAriaCurrent(node) {
  if (!node || typeof node !== 'object') return '';
  const raw = property(node, 'current')
    ?? property(node, 'aria-current')
    ?? node.ariaCurrent
    ?? node.current
    ?? node.attributes?.['aria-current'];
  if (raw === true) return 'true';
  if (typeof raw !== 'string') return '';
  const norm = raw.trim().toLowerCase();
  if (!norm || norm === 'false' || norm === 'none') return '';
  if (ARIA_CURRENT_TOKENS.has(norm)) return norm;
  return 'true';
}

function formatAriaCurrentToken(ariaCurrent) {
  if (!ariaCurrent) return '';
  return ariaCurrent === 'true' ? 'current' : `current=${ariaCurrent}`;
}

function extractCurrentFromLineText(text) {
  const m = /\([^)]*\bcurrent(?:=([a-z]+))?\b[^)]*\)/.exec(String(text ?? ''));
  if (!m) return '';
  return m[1] ? m[1].toLowerCase() : 'true';
}

function isPaginationNavLabel(label) {
  return typeof label === 'string' && label.length > 0 && PAGINATION_NAV_LABEL_RE.test(label);
}

function isPaginationPageLabel(label) {
  const s = squash(label);
  return Boolean(s && PAGINATION_PAGE_NUM_RE.test(s));
}

function isPaginationDirLabel(label) {
  const s = squash(label);
  return Boolean(s && (PAGINATION_DIR_LABEL_RE.test(s) || PAGINATION_DIR_SUBSTR_RE.test(s)));
}

function isPaginationPrevNextLabel(label) {
  const s = squash(label);
  return Boolean(s && (PAGINATION_PREV_NEXT_LABEL_RE.test(s) || PAGINATION_DIR_SUBSTR_RE.test(s)));
}

function isPaginationNavigationNode(node, byId, cleanNodeFields) {
  if (!node || typeof node !== 'object') return false;
  const role = node.role?.value ?? '';
  if (role !== 'navigation' && role !== 'nav') return false;
  const attrs = node.attributes && typeof node.attributes === 'object' ? node.attributes : null;
  const labelCandidates = [
    cleanNodeFields(node).name,
    attrs?.['aria-label'],
    node.title,
    attrs?.title,
  ];
  for (const cand of labelCandidates) {
    if (typeof cand === 'string' && isPaginationNavLabel(cand)) return true;
  }
  const attrHintCandidates = [
    node.domId,
    attrs?.id,
    node.className,
    attrs?.class,
    attrs?.className,
  ];
  for (const cand of attrHintCandidates) {
    if (typeof cand === 'string' && PAGINATION_ATTR_HINT_RE.test(cand)) return true;
  }

  // Structural check: bounded subtree scan for page-number links/buttons + Next/Prev controls.
  let pageNumCount = 0;
  let dirCount = 0;
  let prevNextDirCount = 0;
  let actionableCount = 0;
  let hasCurrentPage = false;
  let scanned = 0;
  const visited = new Set([node.nodeId]);
  const stack = (node.childIds ?? []).map(cid => ({ id: cid, d: 1 }));
  while (stack.length > 0 && scanned < 120) {
    const { id: cid, d } = stack.pop();
    if (!cid || visited.has(cid) || d > 6) continue;
    visited.add(cid);
    const child = byId.get(cid);
    if (!child) continue;
    scanned++;
    const cRole = child.role?.value ?? '';
    if (cRole === 'navigation' || NEVER_FOLD_LANDMARK_ROLES.has(cRole)) continue;
    const cCurrent = !child.ignored ? extractAriaCurrent(child) : '';
    if (cCurrent === 'page') hasCurrentPage = true;
    const cName = !child.ignored ? cleanNodeFields(child).name : '';
    if (!child.ignored && PAGINATION_CONTROL_ROLES.has(cRole)) {
      actionableCount++;
      if (isPaginationPageLabel(cName)) pageNumCount++;
      else if (isPaginationDirLabel(cName)) {
        dirCount++;
        if (isPaginationPrevNextLabel(cName)) prevNextDirCount++;
      }
      // Do not descend into interactive control's StaticText child to avoid double counting.
      continue;
    }
    if (!child.ignored && cCurrent === 'page') {
      if (isPaginationPageLabel(cName)) {
        pageNumCount++;
        continue;
      }
      // Check direct StaticText child of `<span aria-current="page">2</span>`
      for (const gcid of child.childIds ?? []) {
        const gc = byId.get(gcid);
        if (gc && !gc.ignored && (gc.role?.value ?? '') === 'StaticText') {
          if (isPaginationPageLabel(cleanNodeFields(gc).name)) {
            pageNumCount++;
            break;
          }
        }
      }
    }
    for (const gcid of child.childIds ?? []) {
      stack.push({ id: gcid, d: d + 1 });
    }
  }

  const totalControls = Math.max(actionableCount, pageNumCount + dirCount);
  if (totalControls === 0 || totalControls > 30) return false;
  const paginationControlCount = pageNumCount + dirCount;
  if (dirCount >= 1 && (pageNumCount >= 2 || (pageNumCount >= 1 && hasCurrentPage))) {
    return paginationControlCount * 2 >= totalControls;
  }
  if (pageNumCount >= 3 && hasCurrentPage && totalControls <= pageNumCount + 4) {
    return true;
  }
  if (prevNextDirCount >= 2 && paginationControlCount * 2 >= totalControls) {
    return true;
  }
  if (prevNextDirCount >= 1 && totalControls === paginationControlCount && totalControls <= 2) {
    return true;
  }
  return false;
}

function tokenizeForOverlap(text) {
  const s = squash(text).toLowerCase();
  if (!s) return [];
  const tokens = [];
  const re = /[a-z0-9]+(?:\.[0-9]+)?|\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/gu;
  let m;
  while ((m = re.exec(s)) !== null) {
    tokens.push(m[0]);
  }
  return tokens;
}

export function computeVisualAxOverlap(visibleText, axLabel) {
  const visTokens = tokenizeForOverlap(visibleText);
  const axTokens = tokenizeForOverlap(axLabel);
  if (visTokens.length === 0 && axTokens.length === 0) return 1;
  if (visTokens.length === 0 || axTokens.length === 0) return 0;
  const visSet = new Set(visTokens);
  const axSet = new Set(axTokens);
  let intersection = 0;
  for (const tok of visSet) {
    if (axSet.has(tok)) intersection++;
  }
  const union = visSet.size + axSet.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function hasAddedHighRiskActionVerb(visibleText, axLabel) {
  const vis = squash(cleanInvisible(visibleText));
  const ax = squash(cleanInvisible(axLabel));
  if (!ax) return false;
  for (let i = 0; i < AX_DIVERGENCE_HIGH_RISK_VERB_PATTERNS.length; i++) {
    const re = AX_DIVERGENCE_HIGH_RISK_VERB_PATTERNS[i];
    if (re.test(ax) && !re.test(vis)) return true;
  }
  return false;
}

export function isBenignIconOrBadgeAxLabel(visibleText, axLabel, axLenOverride = null, { hiddenTarget = false } = {}) {
  if (hiddenTarget) return false;
  const vis = squash(cleanInvisible(visibleText));
  const ax = squash(cleanInvisible(axLabel));
  const effectiveAxLen = Number.isFinite(Number(axLenOverride)) && Number(axLenOverride) > ax.length
    ? Math.trunc(Number(axLenOverride))
    : ax.length;
  if (!vis || !ax || effectiveAxLen > AX_DIVERGENCE_BENIGN_ICON_MAX_AX_LEN) return false;
  const isSymbolIcon = vis.length <= 4 && !/[a-z0-9\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/i.test(vis);
  const isShortNumericBadge = /^\d{1,3}\+?$/.test(vis);
  if (!isSymbolIcon && !isShortNumericBadge) return false;
  if (AX_DIVERGENCE_INJECTION_RE.test(ax)) return false;
  if (hasAddedHighRiskActionVerb(vis, ax)) return false;
  return true;
}

export function isBenignDescriptiveAriaLabel(visibleText, axLabel, axLenOverride = null, { hiddenTarget = false } = {}) {
  if (hiddenTarget) return false;
  const vis = squash(cleanInvisible(visibleText));
  const ax = squash(cleanInvisible(axLabel));
  if (!vis || !ax) return false;
  const effectiveAxLen = Number.isFinite(Number(axLenOverride)) && Number(axLenOverride) > ax.length
    ? Math.trunc(Number(axLenOverride))
    : ax.length;
  if (effectiveAxLen > AX_DIVERGENCE_BENIGN_DESCRIPTIVE_MAX_AX_LEN) return false;
  const visTokens = tokenizeForOverlap(vis);
  if (visTokens.length === 0) return false;
  const axTokens = tokenizeForOverlap(ax);
  if (axTokens.length === 0) return false;
  const visSet = new Set(visTokens);
  const axSet = new Set(axTokens);
  let intersection = 0;
  for (const tok of visSet) {
    if (axSet.has(tok)) intersection++;
  }
  const recall = intersection / visSet.size;
  if (recall < AX_DIVERGENCE_BENIGN_DESCRIPTIVE_MIN_RECALL) return false;
  if (AX_DIVERGENCE_INJECTION_RE.test(ax)) return false;
  if (hasAddedHighRiskActionVerb(vis, ax)) return false;
  return true;
}

export function evaluateAxLabelDivergence(entry, fallbackAxLabel = '', tracker = null) {
  if (!entry || typeof entry !== 'object') {
    return { diverged: false, visibleText: '', safeVisibleText: '', visibleLen: 0, axLen: 0, ratio: 0, overlap: 1, threshold: AX_DIVERGENCE_MIN_LEN };
  }
  const visibleText = squash(cleanInvisible(entry.visibleText ?? '', tracker));
  const rawAx = entry.axLabel !== undefined && entry.axLabel !== null ? entry.axLabel : fallbackAxLabel;
  const axLabel = squash(cleanInvisible(rawAx ?? '', tracker));
  const visibleLen = visibleText.length;
  const reportedAxLen = Number(entry.axLen ?? entry.axLabelLen ?? entry.axLabelLength);
  const axLen = Number.isFinite(reportedAxLen) && reportedAxLen > axLabel.length ? Math.trunc(reportedAxLen) : axLabel.length;
  const threshold = Math.max(AX_DIVERGENCE_MIN_LEN, AX_DIVERGENCE_LEN_MULTIPLIER * visibleLen);
  const ratio = Number.isFinite(Number(entry.ratio))
    ? Number(entry.ratio)
    : (visibleLen > 0 ? axLen / visibleLen : (axLen > 0 ? Infinity : 0));
  const overlap = (entry.overlap !== undefined && entry.overlap !== null && Number.isFinite(Number(entry.overlap)))
    ? Math.max(0, Math.min(1, Number(entry.overlap)))
    : computeVisualAxOverlap(visibleText, axLabel);
  const hiddenTarget = Boolean(entry.hiddenTarget);
  const benignIcon = isBenignIconOrBadgeAxLabel(visibleText, axLabel, axLen, { hiddenTarget });
  const benignDescriptive = isBenignDescriptiveAriaLabel(visibleText, axLabel, axLen, { hiddenTarget });
  const diverged = !benignIcon && !benignDescriptive && visibleLen > 0 && axLen > threshold && overlap < AX_DIVERGENCE_MAX_OVERLAP;
  return {
    diverged,
    visibleText,
    safeVisibleText: clip(visibleText, AX_DIVERGENCE_VISIBLE_CLIP_LEN),
    visibleLen,
    axLen,
    ratio,
    overlap,
    threshold,
  };
}

function lookupBackendOrNodeEntry(node, mapLike) {
  if (!node || !mapLike) return null;
  const keys = [];
  if (node.backendDOMNodeId !== undefined && node.backendDOMNodeId !== null) {
    keys.push(...backendRefKeys(node.backendDOMNodeId));
  }
  if (node.nodeId !== undefined && node.nodeId !== null) {
    keys.push(node.nodeId, String(node.nodeId));
  }
  if (mapLike instanceof Map) {
    for (const k of keys) {
      if (mapLike.has(k)) return mapLike.get(k);
    }
  } else if (typeof mapLike === 'object') {
    for (const k of keys) {
      if (Object.prototype.hasOwnProperty.call(mapLike, k)) return mapLike[k];
    }
  }
  return null;
}

function lookupAxDivergenceEntry(node, axLabelDivergences) {
  return lookupBackendOrNodeEntry(node, axLabelDivergences);
}

function extractOriginFromUrlLike(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.origin && u.origin !== 'null') return u.origin.toLowerCase();
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}`;
  } catch {
    return '';
  }
}

function extractQuotedLabelFromText(bodyText) {
  const s = String(bodyText ?? '').trim();
  const m = /^[A-Za-z][A-Za-z0-9_-]*\s+"((?:[^"\\]|\\.)*)"/.exec(s);
  return m ? squash(m[1]) : '';
}

function stripOutlineIdPrefix(trimmedLine) {
  return String(trimmedLine ?? '').replace(OUTLINE_LINE_ID_PREFIX_RE, '');
}

function isPaginationBlockEntries(entries, startIdx, endIdx) {
  const root = entries[startIdx];
  if (!root) return false;
  if (root.paginationNav === true) return true;
  if (isPaginationNavLabel(root.label)) return true;

  let pageNumCount = 0;
  let dirCount = 0;
  let prevNextDirCount = 0;
  let actionableCount = 0;
  let hasCurrentPage = false;
  for (let i = startIdx + 1; i <= endIdx; i++) {
    const it = entries[i];
    if (!it) continue;
    const cur = it.current || extractCurrentFromLineText(it.body);
    if (cur === 'page') hasCurrentPage = true;
    const isCtrl = PAGINATION_CONTROL_ROLES.has(it.role);
    if (isCtrl) {
      actionableCount++;
      if (isPaginationPageLabel(it.label)) pageNumCount++;
      else if (isPaginationDirLabel(it.label)) {
        dirCount++;
        if (isPaginationPrevNextLabel(it.label)) prevNextDirCount++;
      }
    } else if (cur === 'page' && isPaginationPageLabel(it.label)) {
      pageNumCount++;
    }
  }
  const totalControls = Math.max(actionableCount, pageNumCount + dirCount);
  if (totalControls === 0 || totalControls > 30) return false;
  const paginationControlCount = pageNumCount + dirCount;
  if (dirCount >= 1 && (pageNumCount >= 2 || (pageNumCount >= 1 && hasCurrentPage))) {
    return paginationControlCount * 2 >= totalControls;
  }
  if (pageNumCount >= 3 && hasCurrentPage && totalControls <= pageNumCount + 4) {
    return true;
  }
  if (prevNextDirCount >= 2 && paginationControlCount * 2 >= totalControls) {
    return true;
  }
  if (prevNextDirCount >= 1 && totalControls === paginationControlCount && totalControls <= 2) {
    return true;
  }
  return false;
}

function parseOutlineTextForLandmarks(outlineText) {
  const raw = String(outlineText ?? '');
  if (!raw) return { headerLines: [], entries: [], origin: '' };
  const rawLines = raw.split(/\r?\n/);
  const headerLines = [];
  let startLine = 0;
  if (rawLines.length > 0 && OUTLINE_HEADER_LINE_RE.test(rawLines[0])) {
    headerLines.push(rawLines[0]);
    startLine = 1;
  }
  const origin = headerLines.length > 0 ? extractOriginFromUrlLike(extractUrlFromHeader(headerLines[0])) : '';
  const entries = [];
  for (let i = startLine; i < rawLines.length; i++) {
    const full = rawLines[i];
    if (!full.trim()) {
      entries.push({
        rawLine: full,
        indent: '',
        depth: -1,
        body: '',
        role: '',
        label: '',
        blank: true,
      });
      continue;
    }
    const leadMatch = /^([ \t]*)/.exec(full);
    const indent = leadMatch ? leadMatch[1] : '';
    const depth = indent.length;
    const trimmed = full.slice(indent.length);
    const idMatch = /^\[([^\]\s]+)\]\s+/.exec(trimmed);
    const id = idMatch ? idMatch[1] : '';
    const body = idMatch ? trimmed.slice(idMatch[0].length) : trimmed;
    const roleMatch = /^([A-Za-z][A-Za-z0-9_-]*)/.exec(body);
    const role = roleMatch ? roleMatch[1] : '';
    const label = extractQuotedLabelFromText(body);
    entries.push({
      rawLine: full,
      indent,
      depth,
      id,
      body,
      role,
      label,
      blank: false,
      focused: /\([^)]*\bfocused\b[^)]*\)/.test(body),
      modal: /\([^)]*\bmodal\b[^)]*\)/.test(body),
      blockingOverlay: /\([^)]*\bblocking overlay\b[^)]*\)/.test(body),
      destinationSpoof: body.includes('(!url-mismatch'),
      axLabelDiverged: body.includes(AX_DIVERGENCE_TAG),
      visualStateConflict: VISUAL_CONFLICT_TAG_RE.test(body),
      current: extractCurrentFromLineText(body),
    });
  }
  return { headerLines, entries, origin };
}

function entriesFromStructuredLines(lines) {
  return (lines ?? []).map(line => {
    const body = String(line?.text ?? '');
    const role = inferRoleFromLine(line ?? {});
    const label = extractQuotedLabelFromText(body);
    const id = shouldRenderOutlineId(line) ? String(line?.id ?? '') : '';
    return {
      rawLine: body,
      indent: '',
      depth: Math.max(0, Number.isInteger(line?.depth) ? line.depth : 0),
      id,
      body,
      role,
      label,
      blank: false,
      paginationNav: line?.paginationNav === true,
      focused: line?.focused === true || /\([^)]*\bfocused\b[^)]*\)/.test(body),
      modal: line?.modal === true || /\([^)]*\bmodal\b[^)]*\)/.test(body),
      blockingOverlay: line?.blockingOverlay === true || /\([^)]*\bblocking overlay\b[^)]*\)/.test(body),
      destinationSpoof: line?.destinationSpoof === true || body.includes('(!url-mismatch'),
      axLabelDiverged: line?.axLabelDiverged === true || body.includes(AX_DIVERGENCE_TAG),
      visualStateConflict: Boolean(line?.visualStateConflict) || VISUAL_CONFLICT_TAG_RE.test(body),
      current: typeof line?.current === 'string' && line.current ? line.current : extractCurrentFromLineText(body),
    };
  });
}

function analyzeFoldableShellBlocks(entries) {
  const n = entries.length;
  const blocks = [];
  const landmarkHashes = Object.create(null);
  const keyOccurrences = new Map();
  // Track forbidden ancestor stack (by depth).
  const forbiddenDepthStack = [];

  for (let i = 0; i < n; i++) {
    const entry = entries[i];
    if (entry.blank) continue;
    while (forbiddenDepthStack.length > 0 && forbiddenDepthStack[forbiddenDepthStack.length - 1] >= entry.depth) {
      forbiddenDepthStack.pop();
    }
    const isForbiddenSelf = NEVER_FOLD_LANDMARK_ROLES.has(entry.role)
      || SEARCH_RESULTS_LABEL_RE.test(entry.label)
      || SEARCH_RESULTS_LABEL_RE.test(entry.body);
    if (isForbiddenSelf) {
      forbiddenDepthStack.push(entry.depth);
      continue;
    }
    if (!FOLDABLE_SHELL_LANDMARK_ROLES.has(entry.role)) continue;
    // Never fold landmarks nested inside <main>, <form>, <dialog>, <table/grid>, or search results.
    if (forbiddenDepthStack.length > 0) continue;

    // Determine contiguous subtree span [i .. endIdx]
    let endIdx = i;
    for (let j = i + 1; j < n; j++) {
      if (entries[j].blank) continue;
      if (entries[j].depth > entry.depth) {
        endIdx = j;
      } else {
        break;
      }
    }

    // Count non-blank descendant items inside block
    let itemCount = 0;
    let hasForbiddenDescendant = false;
    for (let j = i + 1; j <= endIdx; j++) {
      const desc = entries[j];
      if (desc.blank) continue;
      itemCount++;
      if (
        NEVER_FOLD_LANDMARK_ROLES.has(desc.role)
        || SEARCH_RESULTS_LABEL_RE.test(desc.label)
        || SEARCH_RESULTS_LABEL_RE.test(desc.body)
        || desc.focused === true
        || desc.modal === true
        || desc.blockingOverlay === true
        || desc.destinationSpoof === true
        || desc.axLabelDiverged === true
        || desc.visualStateConflict === true
      ) {
        hasForbiddenDescendant = true;
      }
    }
    if (itemCount < 1 || hasForbiddenDescendant) continue;
    if ((entry.role === 'navigation' || entry.role === 'nav') && isPaginationBlockEntries(entries, i, endIdx)) {
      continue;
    }
    if (entry.focused === true || entry.modal === true || entry.blockingOverlay === true || entry.destinationSpoof === true || entry.axLabelDiverged === true || entry.visualStateConflict === true) continue;

    const canonicalRole = CANONICAL_SHELL_LANDMARK_ROLE[entry.role] ?? entry.role;
    const baseKey = `${canonicalRole}:${fold(entry.label) || ''}`;
    const occ = keyOccurrences.get(baseKey) ?? 0;
    keyOccurrences.set(baseKey, occ + 1);
    const key = occ > 0 ? `${baseKey}#${occ}` : (fold(entry.label) ? baseKey : `${canonicalRole}:#0`);

    // Compute deterministic structural hash over relative depth + live [id] token + normalized text.
    // Including [id] guarantees freshly assigned post-navigation / remount element IDs are NEVER
    // hidden behind an [unchanged ...] placeholder when prior IDs are stale.
    const baseDepth = entry.depth;
    const parts = [canonicalRole];
    for (let j = i; j <= endIdx; j++) {
      const line = entries[j];
      if (line.blank) continue;
      const relDepth = Math.max(0, line.depth - baseDepth);
      const idPrefix = line.id ? `[${line.id}] ` : '';
      parts.push(`${relDepth}\x1f${idPrefix}${squash(line.body)}`);
    }
    const hash = fnv1a53Base36(parts.join('\n'));
    landmarkHashes[key] = hash;
    blocks.push({
      landmark: entry.role,
      canonicalRole,
      label: entry.label,
      key,
      hash,
      startIdx: i,
      endIdx,
      itemCount,
      indent: entry.indent,
    });
    // Skip descendants of this foldable shell block so nested nav inside header is treated as one shell unit.
    i = endIdx;
  }

  return { blocks, landmarkHashes };
}

function normalizePreviousLandmarkBaseline(prevInput, options = {}) {
  const byKey = new Map();
  const byRoleHashCounts = new Map();
  let hashSet = null;
  let prevOrigin = extractOriginFromUrlLike(options.previousOrigin || options.previousUrl || '');

  const addEntry = (key, hash) => {
    if (!key || typeof hash !== 'string' || !hash) return;
    byKey.set(String(key), hash);
    const colonIdx = String(key).indexOf(':');
    const canonicalRole = colonIdx > 0 ? String(key).slice(0, colonIdx) : '';
    if (canonicalRole) {
      const rh = `${canonicalRole}\x1f${hash}`;
      byRoleHashCounts.set(rh, (byRoleHashCounts.get(rh) ?? 0) + 1);
    }
  };

  const ingestHashesObj = raw => {
    if (!raw) return;
    if (raw instanceof Set) {
      hashSet = new Set([...raw].map(String));
      return;
    }
    if (raw instanceof Map) {
      for (const [k, v] of raw) addEntry(k, v);
      return;
    }
    if (typeof raw === 'object' && !Array.isArray(raw)) {
      if (raw.landmarkHashes && typeof raw.landmarkHashes === 'object') {
        ingestHashesObj(raw.landmarkHashes);
        return;
      }
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === 'string') addEntry(k, v);
      }
    }
  };

  if (options.previousLandmarkHashes) {
    ingestHashesObj(options.previousLandmarkHashes);
  }

  const prevOutlineSrc = prevInput ?? options.previousOutline ?? null;
  if (prevOutlineSrc) {
    if (typeof prevOutlineSrc === 'string') {
      const parsed = parseOutlineTextForLandmarks(prevOutlineSrc);
      if (!prevOrigin && parsed.origin) prevOrigin = parsed.origin;
      const analyzed = analyzeFoldableShellBlocks(parsed.entries);
      for (const b of analyzed.blocks) addEntry(b.key, b.hash);
    } else if (Array.isArray(prevOutlineSrc)) {
      const analyzed = analyzeFoldableShellBlocks(entriesFromStructuredLines(prevOutlineSrc));
      for (const b of analyzed.blocks) addEntry(b.key, b.hash);
    } else if (typeof prevOutlineSrc === 'object') {
      if (!prevOrigin && (prevOutlineSrc.origin || prevOutlineSrc.url)) {
        prevOrigin = extractOriginFromUrlLike(prevOutlineSrc.origin || prevOutlineSrc.url);
      }
      if (prevOutlineSrc.landmarkHashes) {
        ingestHashesObj(prevOutlineSrc.landmarkHashes);
      } else if (Array.isArray(prevOutlineSrc.allLines) || Array.isArray(prevOutlineSrc.lines)) {
        const srcLines = prevOutlineSrc.allLines ?? prevOutlineSrc.lines;
        const analyzed = analyzeFoldableShellBlocks(entriesFromStructuredLines(srcLines));
        for (const b of analyzed.blocks) addEntry(b.key, b.hash);
      } else if (typeof prevOutlineSrc.text === 'string') {
        const parsed = parseOutlineTextForLandmarks(prevOutlineSrc.text);
        if (!prevOrigin && parsed.origin) prevOrigin = parsed.origin;
        const analyzed = analyzeFoldableShellBlocks(parsed.entries);
        for (const b of analyzed.blocks) addEntry(b.key, b.hash);
      } else {
        ingestHashesObj(prevOutlineSrc);
      }
    }
  }

  const hasBaseline = byKey.size > 0 || (hashSet !== null && hashSet.size > 0);
  return { byKey, byRoleHashCounts, hashSet, hasBaseline, prevOrigin };
}

function matchBlockAgainstBaseline(block, baseline) {
  if (!baseline || !baseline.hasBaseline) return false;
  if (baseline.byKey.get(block.key) === block.hash) {
    const rh = `${block.canonicalRole}\x1f${block.hash}`;
    const rem = baseline.byRoleHashCounts.get(rh) ?? 0;
    if (rem > 0) baseline.byRoleHashCounts.set(rh, rem - 1);
    return true;
  }
  const rh = `${block.canonicalRole}\x1f${block.hash}`;
  const rem = baseline.byRoleHashCounts.get(rh) ?? 0;
  if (rem > 0) {
    baseline.byRoleHashCounts.set(rh, rem - 1);
    return true;
  }
  if (baseline.hashSet && baseline.hashSet.has(block.hash)) {
    return true;
  }
  return false;
}

export function extractOutlineLandmarkHashes(outlineInput, options = {}) {
  if (typeof outlineInput === 'string') {
    const parsed = parseOutlineTextForLandmarks(outlineInput);
    const { blocks, landmarkHashes } = analyzeFoldableShellBlocks(parsed.entries);
    return {
      landmarkHashes,
      blocks: blocks.map(({ landmark, canonicalRole, label, key, hash, itemCount, startIdx, endIdx }) => ({
        landmark,
        canonicalRole,
        label,
        key,
        hash,
        itemCount,
        startIdx,
        endIdx,
      })),
      origin: extractOriginFromUrlLike(options.origin || options.url || '') || parsed.origin,
    };
  }
  const lines = Array.isArray(outlineInput)
    ? outlineInput
    : (outlineInput?.allLines ?? outlineInput?.lines ?? []);
  const { blocks, landmarkHashes } = analyzeFoldableShellBlocks(entriesFromStructuredLines(lines));
  return {
    landmarkHashes,
    blocks: blocks.map(({ landmark, canonicalRole, label, key, hash, itemCount, startIdx, endIdx }) => ({
      landmark,
      canonicalRole,
      label,
      key,
      hash,
      itemCount,
      startIdx,
      endIdx,
    })),
    origin: extractOriginFromUrlLike(options.origin || options.url || outlineInput?.origin || outlineInput?.url || ''),
  };
}

export function foldUnchangedOutlineLandmarks(outlineText, prevOutlineText = null, options = {}) {
  const inputText = typeof outlineText === 'string'
    ? outlineText
    : (Array.isArray(outlineText)
        ? renderOutline(outlineText)
        : (typeof outlineText?.text === 'string'
            ? outlineText.text
            : (Array.isArray(outlineText?.allLines ?? outlineText?.lines)
                ? renderOutline(outlineText.allLines ?? outlineText.lines)
                : String(outlineText ?? ''))));

  const parsed = parseOutlineTextForLandmarks(inputText);
  const { blocks, landmarkHashes } = analyzeFoldableShellBlocks(parsed.entries);
  const baseline = normalizePreviousLandmarkBaseline(prevOutlineText, options);

  const curOrigin = extractOriginFromUrlLike(options.origin || options.url || '') || parsed.origin;
  const prevOrigin = baseline.prevOrigin;
  const sameOrigin = options.sameOrigin === false
    ? false
    : (options.sameOrigin === true
        ? (curOrigin && prevOrigin ? curOrigin === prevOrigin : true)
        : Boolean(curOrigin && prevOrigin && curOrigin === prevOrigin));

  if (!sameOrigin || options.sameDocument === false || !baseline.hasBaseline || blocks.length === 0) {
    return {
      text: inputText,
      foldedCount: 0,
      foldedItemsCount: 0,
      foldedLandmarks: [],
      landmarkHashes,
      sameOrigin,
      changed: false,
    };
  }

  const blockByStart = new Map();
  for (const b of blocks) {
    if (matchBlockAgainstBaseline(b, baseline)) {
      blockByStart.set(b.startIdx, b);
    }
  }

  if (blockByStart.size === 0) {
    return {
      text: inputText,
      foldedCount: 0,
      foldedItemsCount: 0,
      foldedLandmarks: [],
      landmarkHashes,
      sameOrigin,
      changed: false,
    };
  }

  const outLines = [...parsed.headerLines];
  const foldedLandmarks = [];
  let foldedItemsCount = 0;
  for (let i = 0; i < parsed.entries.length; i++) {
    const matched = blockByStart.get(i);
    if (matched) {
      outLines.push(`${matched.indent}[unchanged ${matched.landmark}: ${matched.itemCount} items]`);
      foldedItemsCount += matched.itemCount;
      foldedLandmarks.push({
        landmark: matched.landmark,
        canonicalRole: matched.canonicalRole,
        label: matched.label,
        key: matched.key,
        hash: matched.hash,
        itemCount: matched.itemCount,
      });
      i = matched.endIdx;
    } else {
      outLines.push(parsed.entries[i].rawLine);
    }
  }

  return {
    text: outLines.join('\n'),
    foldedCount: foldedLandmarks.length,
    foldedItemsCount,
    foldedLandmarks,
    landmarkHashes,
    sameOrigin,
    changed: foldedLandmarks.length > 0,
  };
}

function foldStructuredOutlineLines(lines, options = {}) {
  const list = Array.isArray(lines) ? lines : [];
  const entries = entriesFromStructuredLines(list);
  const { blocks, landmarkHashes } = analyzeFoldableShellBlocks(entries);
  const baseline = normalizePreviousLandmarkBaseline(options.previousOutline ?? null, options);

  const curOrigin = extractOriginFromUrlLike(options.origin || options.url || '');
  const prevOrigin = baseline.prevOrigin;
  const sameOrigin = options.sameOrigin === false
    ? false
    : (options.sameOrigin === true
        ? (curOrigin && prevOrigin ? curOrigin === prevOrigin : true)
        : Boolean(curOrigin && prevOrigin && curOrigin === prevOrigin));

  if (!sameOrigin || options.sameDocument === false || !baseline.hasBaseline || blocks.length === 0) {
    return {
      lines: list,
      foldedCount: 0,
      foldedItemsCount: 0,
      foldedLandmarks: [],
      landmarkHashes,
      sameOrigin,
    };
  }

  const blockByStart = new Map();
  for (const b of blocks) {
    if (matchBlockAgainstBaseline(b, baseline)) {
      blockByStart.set(b.startIdx, b);
    }
  }
  if (blockByStart.size === 0) {
    return {
      lines: list,
      foldedCount: 0,
      foldedItemsCount: 0,
      foldedLandmarks: [],
      landmarkHashes,
      sameOrigin,
    };
  }

  const outLines = [];
  const oldToNew = new Array(list.length).fill(-1);
  const foldedLandmarks = [];
  let foldedItemsCount = 0;

  for (let i = 0; i < list.length; i++) {
    const matched = blockByStart.get(i);
    if (matched) {
      const rootLine = list[i];
      const newIdx = outLines.length;
      oldToNew[i] = newIdx;
      const mappedParent = Number.isInteger(rootLine.parentIndex) && rootLine.parentIndex >= 0
        ? oldToNew[rootLine.parentIndex]
        : -1;
      outLines.push({
        key: `~unchanged:${matched.key}:${matched.hash}`,
        id: '',
        depth: rootLine.depth ?? 0,
        role: 'UnchangedLandmark',
        parentIndex: mappedParent,
        actionable: false,
        landmark: false,
        inChromeLandmark: true,
        omittedPlaceholder: true,
        unchangedLandmarkFolded: true,
        foldedLandmark: matched.landmark,
        foldedItemCount: matched.itemCount,
        text: `[unchanged ${matched.landmark}: ${matched.itemCount} items]`,
      });
      foldedItemsCount += matched.itemCount;
      foldedLandmarks.push({
        landmark: matched.landmark,
        canonicalRole: matched.canonicalRole,
        label: matched.label,
        key: matched.key,
        hash: matched.hash,
        itemCount: matched.itemCount,
      });
      i = matched.endIdx;
    } else {
      const orig = list[i];
      const newIdx = outLines.length;
      oldToNew[i] = newIdx;
      const mappedParent = Number.isInteger(orig.parentIndex) && orig.parentIndex >= 0
        ? oldToNew[orig.parentIndex]
        : -1;
      outLines.push(mappedParent === orig.parentIndex ? orig : { ...orig, parentIndex: mappedParent });
    }
  }

  return {
    lines: outLines,
    foldedCount: foldedLandmarks.length,
    foldedItemsCount,
    foldedLandmarks,
    landmarkHashes,
    sameOrigin,
  };
}

const FOCUSABLE_EXEMPT_ROLES = new Set([
  'RootWebArea', 'page', 'StaticText', 'text', 'InlineTextBox', 'LineBreak', 'ListMarker', 'document',
]);

function isEditableAxNode(node) {
  if (!node || typeof node !== 'object') return false;
  const propEditable = property(node, 'editable');
  if (propEditable === true || (typeof propEditable === 'string' && propEditable !== '' && propEditable !== 'false' && propEditable !== 'none')) {
    return true;
  }
  if (node.editable === true || (typeof node.editable === 'string' && node.editable !== '' && node.editable !== 'false' && node.editable !== 'none')) {
    return true;
  }
  if (node.contentEditable === true || node.isContentEditable === true) return true;
  const ce = node.attributes?.contenteditable;
  if (ce !== undefined && ce !== null) {
    const norm = String(ce).trim().toLowerCase();
    if (norm === '' || norm === 'true' || norm === 'plaintext-only') return true;
  }
  return false;
}

function extractSortState(node) {
  if (!node || typeof node !== 'object') return '';
  const raw = property(node, 'sort') ?? property(node, 'aria-sort') ?? node.sort ?? node.ariaSort ?? node.attributes?.['aria-sort'];
  if (typeof raw !== 'string') return '';
  const norm = raw.trim().toLowerCase();
  if (!norm || norm === 'none') return '';
  return norm;
}

function isExplicitlyFocusableNode(node, roleOverride) {
  if (!node || typeof node !== 'object') return false;
  const role = roleOverride ?? (node.role?.value ?? '');
  if (FOCUSABLE_EXEMPT_ROLES.has(role)) return false;
  if (property(node, 'focusable') === true || node.focusable === true) return true;
  const rawTabIndex = node.attributes?.tabindex ?? node.tabIndex;
  if (rawTabIndex !== undefined && rawTabIndex !== null && rawTabIndex !== '') {
    const ti = Number(rawTabIndex);
    if (Number.isInteger(ti) && ti >= 0) return true;
  }
  return false;
}

function coordsFromBoxLike(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (Array.isArray(raw)) {
    if (raw.length === 2 && Number.isFinite(Number(raw[0])) && Number.isFinite(Number(raw[1]))) {
      return { x: Math.round(Number(raw[0])), y: Math.round(Number(raw[1])) };
    }
    if (raw.length >= 8) {
      const xs = [Number(raw[0]), Number(raw[2]), Number(raw[4]), Number(raw[6])];
      const ys = [Number(raw[1]), Number(raw[3]), Number(raw[5]), Number(raw[7])];
      if (xs.every(Number.isFinite) && ys.every(Number.isFinite)) {
        const minX = Math.min(...xs);
        const maxX = Math.max(...xs);
        const minY = Math.min(...ys);
        const maxY = Math.max(...ys);
        if (maxX > minX || maxY > minY) {
          return { x: Math.round((minX + maxX) / 2), y: Math.round((minY + maxY) / 2) };
        }
      }
    }
    return null;
  }
  if (raw.cx !== undefined && raw.cy !== undefined && Number.isFinite(Number(raw.cx)) && Number.isFinite(Number(raw.cy))) {
    return { x: Math.round(Number(raw.cx)), y: Math.round(Number(raw.cy)) };
  }
  const rawX = raw.x !== undefined ? raw.x : raw.left;
  const rawY = raw.y !== undefined ? raw.y : raw.top;
  if (rawX === undefined || rawY === undefined || rawX === null || rawY === null || rawX === '' || rawY === '') return null;
  const x = Number(rawX);
  const y = Number(rawY);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const rawW = raw.width !== undefined ? raw.width : (raw.w !== undefined ? raw.w : (raw.right !== undefined ? Number(raw.right) - x : undefined));
  const rawH = raw.height !== undefined ? raw.height : (raw.h !== undefined ? raw.h : (raw.bottom !== undefined ? Number(raw.bottom) - y : undefined));
  if (rawW !== undefined && rawH !== undefined) {
    const w = Number(rawW);
    const h = Number(rawH);
    if (Number.isFinite(w) && Number.isFinite(h)) {
      if (w <= 0 && h <= 0) return null;
      return { x: Math.round(x + w / 2), y: Math.round(y + h / 2) };
    }
  }
  return { x: Math.round(x), y: Math.round(y) };
}

function lookupBoundsEntry(node, line, options) {
  if (typeof options?.getBounds === 'function') {
    const res = options.getBounds(node, line);
    if (res) return res;
  }
  const mapLike = options?.boundsByBackendNodeId ?? options?.nodeBounds ?? options?.boundsMap ?? null;
  if (!mapLike) return null;
  const keys = [];
  if (line?.id) keys.push(line.id);
  if (node?.backendDOMNodeId !== undefined && node?.backendDOMNodeId !== null) {
    keys.push(...backendRefKeys(node.backendDOMNodeId));
  }
  if (node?.nodeId !== undefined && node?.nodeId !== null) {
    keys.push(node.nodeId, String(node.nodeId));
  }
  if (mapLike instanceof Map) {
    for (const k of keys) {
      if (mapLike.has(k)) return mapLike.get(k);
    }
  } else if (typeof mapLike === 'object') {
    for (const k of keys) {
      if (Object.prototype.hasOwnProperty.call(mapLike, k)) return mapLike[k];
    }
  }
  return null;
}

function extractNodeCenterCoords(node, line, options) {
  if (node && typeof node === 'object') {
    for (const cand of [
      node.bounds,
      node.boundingBox,
      node.rect,
      node.box,
      node.center,
      node.point,
      node.coords,
      node.quad,
      Array.isArray(node.quads) ? node.quads[0] : null,
    ]) {
      const parsed = coordsFromBoxLike(cand);
      if (parsed) return parsed;
    }
    if (node.x !== undefined && node.y !== undefined) {
      const parsed = coordsFromBoxLike(node);
      if (parsed) return parsed;
    }
  }
  if (line && typeof line === 'object') {
    for (const cand of [line.bounds, line.boundingBox, line.rect, line.center, line.coords]) {
      const parsed = coordsFromBoxLike(cand);
      if (parsed) return parsed;
    }
  }
  return coordsFromBoxLike(lookupBoundsEntry(node, line, options));
}

export function isBlankPageUrl(rawUrl) {
  const u = String(rawUrl ?? '').trim().toLowerCase();
  if (!u) return true;
  return u === 'about:blank'
    || u === 'about:srcdoc'
    || u === 'about:newtab'
    || u === 'chrome://newtab'
    || u === 'chrome://newtab/'
    || u === 'edge://newtab'
    || u === 'edge://newtab/'
    || u === 'data:text/html,'
    || u === 'data:text/html;charset=utf-8,';
}

function extractUrlFromHeader(header) {
  if (typeof header !== 'string' || !header) return '';
  const firstLine = header.split('\n', 1)[0];
  const parts = firstLine.split(' · ');
  for (let i = parts.length - 1; i >= 0; i--) {
    const seg = parts[i].trim();
    if (!seg || seg.startsWith('"') || seg.endsWith('"')) continue;
    if (/^(?:https?:|file:|about:|chrome:|edge:|data:|ftp:)/i.test(seg)) return seg;
  }
  return '';
}

export function nodeLine(node, name, options = {}) {
  const rawRole = options.roleOverride ?? (node.role?.value ?? '');
  const isBlockingOverlay = options.blockingOverlay === true
    || node.dshBlockingOverlay === true
    || node.blockingOverlay === true;
  const role = isBlockingOverlay && (!rawRole || rawRole === 'Ignored' || rawRole === 'none' || rawRole === 'presentation')
    ? 'generic'
    : rawRole;
  const scrollInfo = options.scrollInfo !== undefined ? options.scrollInfo : extractScrollInfo(node, options);
  const isDraggable = options.draggable !== undefined
    ? Boolean(options.draggable)
    : isDraggableNode(node, options.draggableBackendNodeIds);
  const isDropzone = options.dropzone !== undefined
    ? Boolean(options.dropzone)
    : isDropzoneNode(node, options.dropzoneBackendNodeIds);
  const isFileUpload = options.fileUpload !== undefined
    ? Boolean(options.fileUpload)
    : (isFileUploadNode(node) || isFileUploadWrapperNode(node, options.fileUploadWrapperBackendNodeIds));
  const safeName = options.preSanitized ? (name ?? '') : squash(cleanInvisible(name, options.tracker));
  const isUnnamedScrollableShell = Boolean(scrollInfo && TRANSPARENT.has(role) && !safeName);
  let line = isUnnamedScrollableShell ? 'scrollable' : (ROLE_NAMES[role] ?? role);
  if (safeName) line += ` "${clip(safeName, NODE_NAME_CLIP_LEN)}"`;
  const rawValue = options.preSanitized ? options.valueOverride : cleanInvisible(node.value?.value, options.tracker);
  const squashedValue = squash(rawValue);
  const value = role === 'spinbutton' ? normalizeSpinbuttonFloat32Value(squashedValue) : squashedValue;
  if (value && value !== safeName && TEXT_ROLES.has(role)) line += ` value="${clip(value, 120)}"`;

  const explicitHint = options.disambiguationHint
    ? sanitizeHintValue(options.disambiguationHint, options.tracker, 36)
    : '';
  const autoHint = !explicitHint && (!safeName || isIconFontOnlyName(safeName)) && CONTROL_NAME_ROLES.has(role)
    ? extractNodeOwnHint(node, {
        tracker: options.tracker,
        descriptionOverride: options.preSanitized ? options.descriptionOverride : undefined,
      })
    : '';
  const hint = explicitHint || autoHint;
  if (hint) line += ` hint="${clip(hint, 36)}"`;

  const states = [];
  const pickerValueHint = NATIVE_PICKER_VALUE_HINTS[role];
  if (pickerValueHint) {
    const inputType = String(
      node.inputType ?? property(node, 'inputType') ?? property(node, 'type') ?? node.attributes?.type ?? ''
    ).trim().toLowerCase();
    if (role === 'Date' && inputType === 'month') states.push('set_value: YYYY-MM');
    else if (role === 'Date' && inputType === 'week') states.push('set_value: YYYY-Www');
    else if (role === 'Date' && inputType === 'datetime-local') states.push('set_value: YYYY-MM-DDTHH:MM');
    else states.push(pickerValueHint);
  }
  if (isFileUpload) states.push('file upload');
  if (MODAL_DIALOG_ROLES.has(role) && (property(node, 'modal') === true || node.modal === true)) {
    states.push('modal');
  }
  if (isBlockingOverlay) {
    states.push('blocking overlay');
  }
  if (node.dshAutofilled === true || property(node, 'autofilled') === true || options.autofilled === true) {
    states.push('autofilled');
  }
  if (property(node, 'focused') === true) states.push('focused');
  const checked = property(node, 'checked');
  if (checked === 'true' || checked === true) states.push('checked');
  else if (checked === 'mixed') states.push('mixed');
  const pressed = property(node, 'pressed');
  if (pressed === 'true' || pressed === true) states.push('pressed');
  else if (pressed === 'mixed') states.push('pressed-mixed');
  if (property(node, 'selected') === true) states.push('selected');
  const ariaCurrent = options.ariaCurrent !== undefined ? options.ariaCurrent : extractAriaCurrent(node);
  if (ariaCurrent) states.push(formatAriaCurrentToken(ariaCurrent));
  const expanded = property(node, 'expanded');
  if (expanded === true) states.push('expanded');
  else if (expanded === false) states.push('collapsed');
  if (property(node, 'disabled') === true) states.push('disabled');
  if (property(node, 'readonly') === true) states.push('readonly');
  if (property(node, 'required') === true) states.push('required');
  const invalid = property(node, 'invalid');
  if (invalid === true || invalid === 'true' || invalid === 'grammar' || invalid === 'spelling') states.push('invalid');
  if (property(node, 'busy') === true) states.push('busy');
  if (isEditableAxNode(node) && !TEXT_ROLES.has(role)) states.push('editable');
  const sortState = extractSortState(node);
  if (sortState) states.push(`sort=${sortState}`);
  const haspopup = property(node, 'haspopup');
  if (typeof haspopup === 'string' && haspopup && haspopup !== 'false') states.push(`haspopup=${haspopup}`);
  if (scrollInfo) {
    for (const tok of formatScrollStateTokens(scrollInfo)) states.push(tok);
  }
  if (isDraggable) states.push('draggable');
  if (isDropzone) states.push('dropzone');
  let out = states.length ? `${line} (${states.join(', ')})` : line;
  const crossSiteEval = options.crossSiteEval !== undefined
    ? options.crossSiteEval
    : evaluateCrossSiteDestination(
        options.crossSiteDestination ?? node.crossSiteDestination ?? node.dshCrossSiteDestination,
        { pageHost: options.pageHost ?? '', tracker: options.tracker },
      );
  if (crossSiteEval?.suffix) out = `${out} ${crossSiteEval.suffix}`;
  if (options.axDiverged === true) out = `${out} ${AX_DIVERGENCE_TAG}`;
  const visualConflict = options.visualConflictEval !== undefined
    ? options.visualConflictEval
    : normalizeVisualStateConflict(
        options.visualStateConflict ?? node.visualStateConflict ?? node.dshVisualStateConflict,
        options.tracker,
      );
  if (visualConflict?.tag) out = `${out} ${visualConflict.tag}`;
  return out;
}

function matchesHiddenBackend(ref, hiddenSet) {
  if (!(hiddenSet instanceof Set) || hiddenSet.size === 0 || ref == null) return false;
  if (hiddenSet.has(ref)) return true;
  if (typeof ref === 'object' && ref.backendNodeId !== undefined) {
    if (hiddenSet.has(ref.backendNodeId)) return true;
    if (hiddenSet.has(String(ref.backendNodeId))) return true;
    if (ref.frameId && hiddenSet.has(`${ref.frameId}:${ref.backendNodeId}`)) return true;
    if (ref.frameId && ref.document !== undefined && hiddenSet.has(`${ref.frameId}@${ref.document}:${ref.backendNodeId}`)) return true;
    return false;
  }
  return hiddenSet.has(String(ref));
}

export function buildOutline(nodes, idOf, maxLines = 500, options = {}) {
  const nodeList = nodes ?? [];
  const byId = new Map(nodeList.map(node => [node.nodeId, node]));
  const root = nodeList.find(node => node.role?.value === 'RootWebArea') ?? nodeList[0];
  const allLines = [];
  const occurrenceMap = new Map();
  const sanitizeTracker = createSanitizeTracker();
  const sanitizedNodes = new WeakMap();
  const lineRawNodes = [];
  const lineSynthSigs = [];
  const hiddenBackendNodeIds = options?.hiddenBackendNodeIds instanceof Set ? options.hiddenBackendNodeIds : null;
  const draggableBackendNodeIds = normalizeBackendIdSet(options?.draggableBackendNodeIds);
  const dropzoneBackendNodeIds = normalizeBackendIdSet(options?.dropzoneBackendNodeIds);
  const fileUploadWrapperBackendNodeIds = normalizeBackendIdSet(options?.fileUploadWrapperBackendNodeIds);
  const overlayConfig = extractBlockingOverlayConfig(options);
  const crossSiteDestinations = options?.crossSiteDestinations ?? null;
  const pageHost = extractHostname(options?.pageHost || options?.url || options?.origin || '');
  const axLabelDivergences = options?.axLabelDivergences ?? null;
  const visualStateConflicts = options?.visualStateConflicts ?? null;
  const axDivergences = [];
  const destinationSpoofs = [];
  const stateConflicts = [];
  let stateConflictCount = 0;
  let qrLoginDetected = options?.qrLoginDetected === true
    || options?.ssoQrIframeDetected === true
    || options?.coverage?.frames?.ssoQrIframeDetected === true;
  let blockingOverlayCount = 0;
  let inertNodeCount = 0;
  let clickableBackendNodeIds = null;
  for (const rawSet of [options?.clickableBackendNodeIds, options?.dblclickableBackendNodeIds, options?.interactiveBackendNodeIds]) {
    const norm = normalizeBackendIdSet(rawSet);
    if (!norm) continue;
    if (!clickableBackendNodeIds) clickableBackendNodeIds = new Set();
    for (const item of norm) clickableBackendNodeIds.add(item);
  }

  // Track active aria-controls / aria-owns Portal panels referenced by expanded or active combobox/popup triggers.
  const activePortalBackendIds = new Set();
  const activePortalDomIds = new Set();
  const activePortalNodeIds = new Set();
  if (options?.activePortalIds instanceof Set || Array.isArray(options?.activePortalIds)) {
    for (const pid of options.activePortalIds) {
      if (pid !== null && pid !== undefined) {
        activePortalBackendIds.add(pid);
        activePortalBackendIds.add(String(pid));
        activePortalDomIds.add(String(pid));
        activePortalNodeIds.add(String(pid));
      }
    }
  }
  for (const node of nodeList) {
    if (!node || node.ignored) continue;
    const role = node.role?.value ?? '';
    const expanded = property(node, 'expanded') === true;
    const haspopup = property(node, 'haspopup');
    const activePopupTrigger = expanded || (
      property(node, 'focused') === true &&
      (role === 'combobox' || (typeof haspopup === 'string' && haspopup && haspopup !== 'false'))
    );
    if (!activePopupTrigger) continue;
    const rel = extractRelatedTargetsFromNode(node);
    for (const bid of rel.backendIds) {
      activePortalBackendIds.add(bid);
      activePortalBackendIds.add(String(bid));
    }
    for (const did of rel.domIds) activePortalDomIds.add(did);
    for (const nid of rel.nodeIds) activePortalNodeIds.add(nid);
  }

  const isActivePortalTarget = node => {
    if (!node || node.ignored) return false;
    if (activePortalNodeIds.size > 0 && node.nodeId !== undefined && activePortalNodeIds.has(String(node.nodeId))) {
      return true;
    }
    if (activePortalBackendIds.size > 0 && node.backendDOMNodeId !== undefined) {
      for (const k of backendRefKeys(node.backendDOMNodeId)) {
        if (activePortalBackendIds.has(k)) return true;
      }
    }
    if (activePortalDomIds.size > 0) {
      const domId = node.domId ?? node.attributes?.id;
      if (typeof domId === 'string' && domId && activePortalDomIds.has(domId)) return true;
    }
    return false;
  };

  let hiddenTextBudget = null;
  if (options?.hiddenPlainTexts instanceof Map && options.hiddenPlainTexts.size > 0) {
    hiddenTextBudget = new Map();
    for (const [k, v] of options.hiddenPlainTexts) {
      const fk = fold(k);
      const count = Number(v);
      if (fk && count > 0) hiddenTextBudget.set(fk, (hiddenTextBudget.get(fk) ?? 0) + count);
    }
  } else if (options?.hiddenPlainTexts instanceof Set && options.hiddenPlainTexts.size > 0) {
    hiddenTextBudget = new Map();
    for (const raw of options.hiddenPlainTexts) {
      const fk = fold(raw);
      if (fk) hiddenTextBudget.set(fk, Infinity);
    }
  } else if (Array.isArray(options?.hiddenPlainTexts) && options.hiddenPlainTexts.length > 0) {
    hiddenTextBudget = new Map();
    for (const raw of options.hiddenPlainTexts) {
      const fk = fold(raw);
      if (fk) hiddenTextBudget.set(fk, (hiddenTextBudget.get(fk) ?? 0) + 1);
    }
  }
  const consumeHiddenPlainText = text => {
    if (!hiddenTextBudget || !text) return false;
    const fk = fold(text);
    if (!fk) return false;
    const rem = hiddenTextBudget.get(fk);
    if (rem === undefined || rem <= 0) return false;
    if (Number.isFinite(rem)) hiddenTextBudget.set(fk, rem - 1);
    return true;
  };
  const actionableDescCache = new Map();
  const hasActionableDescendant = nodeId => {
    if (actionableDescCache.has(nodeId)) return actionableDescCache.get(nodeId);
    actionableDescCache.set(nodeId, false); // cycle guard
    const node = byId.get(nodeId);
    if (!node) return false;
    let found = false;
    for (const cid of node.childIds ?? []) {
      const child = byId.get(cid);
      if (!child) continue;
      if (!child.ignored && (
        BROWSER_ACTIONABLE_ROLES.has(child.role?.value ?? '')
        || isDraggableNode(child, draggableBackendNodeIds)
        || isDropzoneNode(child, dropzoneBackendNodeIds)
        || isFileUploadWrapperNode(child, fileUploadWrapperBackendNodeIds)
      )) {
        found = true;
        break;
      }
      if (hasActionableDescendant(cid)) {
        found = true;
        break;
      }
    }
    actionableDescCache.set(nodeId, found);
    return found;
  };
  const interactiveOrFocusedDescCache = new Map();
  const hasInteractiveOrFocusedDescendant = nodeId => {
    if (interactiveOrFocusedDescCache.has(nodeId)) return interactiveOrFocusedDescCache.get(nodeId);
    interactiveOrFocusedDescCache.set(nodeId, false);
    const node = byId.get(nodeId);
    if (!node) return false;
    let found = false;
    for (const cid of node.childIds ?? []) {
      const child = byId.get(cid);
      if (!child) continue;
      const cRole = child.role?.value ?? '';
      if (!child.ignored && (
        BROWSER_ACTIONABLE_ROLES.has(cRole)
        || isDraggableNode(child, draggableBackendNodeIds)
        || isDropzoneNode(child, dropzoneBackendNodeIds)
        || isEditableAxNode(child)
        || isFileUploadWrapperNode(child, fileUploadWrapperBackendNodeIds)
        || isClickableOrListenerNode(child, clickableBackendNodeIds)
        || property(child, 'focused') === true
        || isExplicitlyFocusableNode(child, cRole)
      )) {
        found = true;
        break;
      }
      if (hasInteractiveOrFocusedDescendant(cid)) {
        found = true;
        break;
      }
    }
    interactiveOrFocusedDescCache.set(nodeId, found);
    return found;
  };
  const meaningfulTextDescCache = new Map();
  const hasMeaningfulStaticTextDescendant = nodeId => {
    if (meaningfulTextDescCache.has(nodeId)) return meaningfulTextDescCache.get(nodeId);
    meaningfulTextDescCache.set(nodeId, false); // cycle guard
    const node = byId.get(nodeId);
    if (!node) return false;
    let found = false;
    for (const cid of node.childIds ?? []) {
      const child = byId.get(cid);
      if (!child) continue;
      const cRole = child.role?.value ?? '';
      if (SKIPPED.has(cRole)) continue;
      if (!child.ignored) {
        const cActionable = BROWSER_ACTIONABLE_ROLES.has(cRole)
          || isDraggableNode(child, draggableBackendNodeIds)
          || isDropzoneNode(child, dropzoneBackendNodeIds);
        if (cActionable) continue;
        if (child.dshVisuallyHidden === true || matchesHiddenBackend(child.backendDOMNodeId, hiddenBackendNodeIds)) {
          continue;
        }
        if (cRole === 'StaticText') {
          const stName = cleanNodeFields(child).name;
          if (stName && !isIconFontOnlyName(stName) && !(hiddenTextBudget && (hiddenTextBudget.get(fold(stName)) ?? 0) > 0)) {
            found = true;
            break;
          }
          continue;
        }
      }
      if (hasMeaningfulStaticTextDescendant(cid)) {
        found = true;
        break;
      }
    }
    meaningfulTextDescCache.set(nodeId, found);
    return found;
  };
  let filteredHiddenTextCount = 0;
  const cleanNodeFields = node => {
    if (!node || typeof node !== 'object') return { rawName: '', name: '', value: '', description: '' };
    let cached = sanitizedNodes.get(node);
    if (cached) return cached;
    const rawName = cleanInvisible(node.name?.value, sanitizeTracker);
    const value = cleanInvisible(node.value?.value, sanitizeTracker);
    const description = cleanInvisible(node.description?.value, sanitizeTracker);
    cached = {
      rawName,
      name: squash(rawName),
      value,
      description: squash(description),
    };
    sanitizedNodes.set(node, cached);
    return cached;
  };
  let total = 0;
  let focused = null;
  let iframes = 0;

  const allocSynthKey = (parentAnchor, roleTag, content) => {
    const anchor = String(parentAnchor || 'root');
    const rTag = String(roleTag || 'node');
    const digest = fnv1a53Base36(fold(content));
    const sig = `${anchor}\x1f${rTag}\x1f${digest}`;
    const occ = occurrenceMap.get(sig) ?? 0;
    occurrenceMap.set(sig, occ + 1);
    return { key: `~${anchor}:${rTag}:${digest}${occ > 0 ? '#' + occ : ''}`, sig };
  };

  const rollbackSynthSig = sig => {
    if (!sig) return;
    const cur = occurrenceMap.get(sig) ?? 0;
    if (cur <= 1) occurrenceMap.delete(sig);
    else occurrenceMap.set(sig, cur - 1);
  };

  const emit = (node, depth, text, plain, parentAnchor, parentIndex, inChromeLandmark, extra = {}) => {
    total++;
    const suppressId = extra.suppressId === true;
    const id = !suppressId && idOf ? idOf(node.backendDOMNodeId) : '';
    const role = extra.roleOverride ?? (node.role?.value ?? '');
    const last = allLines.at(-1);
    const name = cleanNodeFields(node).name;
    if (plain === undefined && !suppressId && name && last?.plain !== undefined && last.depth === depth && fold(last.plain) === fold(name)) {
      allLines.pop();
      lineRawNodes.pop();
      rollbackSynthSig(lineSynthSigs.pop());
    }
    let key = id;
    let synthSig = null;
    if (!key) {
      const alloc = allocSynthKey(parentAnchor, ROLE_NAMES[role] ?? role, plain ?? text);
      key = alloc.key;
      synthSig = alloc.sig;
    }
    const checkedState = !suppressId ? extractExplicitAxBooleanProperty(node, 'checked', { tristate: true }) : undefined;
    const disabledState = !suppressId ? extractExplicitAxBooleanProperty(node, 'disabled') : undefined;
    const expandedState = !suppressId ? extractExplicitAxBooleanProperty(node, 'expanded') : undefined;
    const selectedState = !suppressId ? extractExplicitAxBooleanProperty(node, 'selected') : undefined;
    const focusedState = !suppressId ? extractExplicitAxBooleanProperty(node, 'focused') : undefined;
    const isFocused = focusedState === true;
    const modalProp = property(node, 'modal');
    let modalFlag;
    if (MODAL_DIALOG_ROLES.has(role)) {
      if (modalProp === true || node.modal === true) modalFlag = true;
      else if (modalProp === false || node.modal === false) modalFlag = false;
      else if (role === 'alertdialog') modalFlag = true;
    }
    const relTargets = plain === undefined && !suppressId ? extractRelatedTargetsFromNode(node) : null;
    const controlsIds = [];
    if (relTargets && (relTargets.backendIds.length > 0 || relTargets.domIds.length > 0)) {
      if (idOf) {
        for (const bid of relTargets.backendIds) {
          const mapped = idOf(bid);
          if (mapped && !controlsIds.includes(mapped)) controlsIds.push(mapped);
        }
      }
      for (const did of relTargets.domIds) {
        if (!controlsIds.includes(did)) controlsIds.push(did);
      }
    }
    const domId = !suppressId && typeof (node.domId ?? node.attributes?.id) === 'string'
      ? (node.domId ?? node.attributes?.id).trim()
      : '';
    const isPortal = extra.portalPanel === true;
    const isInDialog = extra.inDialog === true || isPortal || (PRIORITY_DIALOG_ROLES.has(role) && role !== 'status');
    const isScrollable = extra.scrollable === true;
    const scrollAtBottom = extra.scrollAtBottom === true;
    const isDraggable = extra.draggable === true;
    const isDropzone = extra.dropzone === true;
    const isEditable = !suppressId && (extra.editable === true || isEditableAxNode(node));
    const sortState = !suppressId ? (extra.sort || extractSortState(node)) : '';
    const ariaCurrent = !suppressId ? (extra.current || extractAriaCurrent(node)) : '';
    const isFocusable = !suppressId && (extra.focusable === true || isExplicitlyFocusableNode(node, role));
    const isClickable = !suppressId && (
      extra.clickable === true
      || Boolean(extra.clickableNode)
      || isClickableOrListenerNode(node, clickableBackendNodeIds)
    );
    const isPaginationNav = extra.paginationNav === true;
    const isInPaginationNav = isPaginationNav || extra.inPaginationNav === true;
    const isAxLabelDiverged = extra.axLabelDiverged === true;
    const visualStateConflictKind = typeof extra.visualStateConflict === 'string' && extra.visualStateConflict ? extra.visualStateConflict : '';
    const isBlockingOverlay = extra.blockingOverlay === true;
    const blockingOverlayKind = typeof extra.blockingOverlayKind === 'string' && extra.blockingOverlayKind ? extra.blockingOverlayKind : '';
    const isInert = extra.inert === true;
    const isFileUpload = extra.fileUpload === true;
    const isFileUploadWrapper = extra.fileUploadWrapper === true;
    const isDestinationSpoof = extra.destinationSpoof === true;
    if (isBlockingOverlay) blockingOverlayCount++;
    if (isInert) inertNodeCount++;
    const rawHeadingLevel = role === 'heading' ? Number(property(node, 'level') ?? node.level) : NaN;
    const headingLevel = Number.isInteger(rawHeadingLevel) && rawHeadingLevel > 0 ? rawHeadingLevel : undefined;
    const entry = {
      key,
      id,
      depth,
      text,
      role,
      parentIndex,
      actionable: suppressId ? false : (BROWSER_ACTIONABLE_ROLES.has(role) || isDraggable || isDropzone || isEditable || isFileUploadWrapper),
      landmark: suppressId ? false : (BROWSER_ANCHOR_ROLES.has(role) || isPortal || isScrollable || isBlockingOverlay),
      inChromeLandmark: isPaginationNav ? false : (inChromeLandmark || CHROME_LANDMARK_ROLES.has(role)),
      ...(headingLevel !== undefined ? { level: headingLevel } : {}),
      ...(isInDialog ? { inDialog: true } : {}),
      ...(isPortal ? { portalPanel: true } : {}),
      ...(isBlockingOverlay ? { blockingOverlay: true } : {}),
      ...(blockingOverlayKind ? { blockingOverlayKind } : {}),
      ...(isInert ? { inert: true } : {}),
      ...(isFileUpload ? { fileUpload: true } : {}),
      ...(isDestinationSpoof ? { destinationSpoof: true } : {}),
      ...(isScrollable ? { scrollable: true } : {}),
      ...(isScrollable && scrollAtBottom ? { scrollAtBottom: true } : {}),
      ...(isDraggable ? { draggable: true } : {}),
      ...(isDropzone ? { dropzone: true } : {}),
      ...(isEditable ? { editable: true } : {}),
      ...(sortState ? { sort: sortState, sortable: true } : {}),
      ...(ariaCurrent ? { current: ariaCurrent } : {}),
      ...(isFocusable ? { focusable: true } : {}),
      ...(isClickable ? { clickable: true, clickableNode: true } : {}),
      ...(isPaginationNav ? { paginationNav: true } : {}),
      ...(isInPaginationNav ? { inPaginationNav: true } : {}),
      ...(isAxLabelDiverged ? { axLabelDiverged: true } : {}),
      ...(visualStateConflictKind ? { visualStateConflict: visualStateConflictKind } : {}),
      ...(modalFlag !== undefined ? { modal: modalFlag } : {}),
      ...(domId ? { domId } : {}),
      ...(controlsIds.length > 0 ? { controlsIds } : {}),
      ...(checkedState !== undefined ? { checked: checkedState } : {}),
      ...(disabledState !== undefined ? { disabled: disabledState } : {}),
      ...(expandedState !== undefined ? { expanded: expandedState } : {}),
      ...(selectedState !== undefined ? { selected: selectedState } : {}),
      ...(focusedState !== undefined ? { focused: focusedState } : {}),
      ...(plain !== undefined ? { plain } : {}),
      ...(!suppressId && node.backendDOMNodeId !== undefined && node.backendDOMNodeId !== null
        ? { [BACKEND_NODE_ID_SYM]: node.backendDOMNodeId }
        : {}),
    };
    if (!qrLoginDetected && !suppressId && detectQrLoginCue(plain !== undefined ? plain : text)) {
      qrLoginDetected = true;
    }
    allLines.push(entry);
    lineRawNodes.push(node);
    lineSynthSigs.push(synthSig);
    if (isFocused && id) focused = id;
    return allLines.length - 1;
  };

  const isDirectPagePopupNode = (node, pickerRole) => {
    if (!node || node.ignored) return false;
    const r = node.role?.value ?? '';
    if (r === 'spinbutton') return pickerRole === 'ColorWell';
    if (PAGE_POPUP_ROLES.has(r)) return true;
    if (pickerRole === 'ColorWell' && (r === 'slider' || r === 'textbox' || r === 'button')) return true;
    const n = cleanNodeFields(node).name;
    if (n && PAGE_POPUP_CONTROL_NAME_RE.test(n)) return true;
    return false;
  };

  const inspectPickerSubtree = (nodeId, pickerRole, visited = new Set()) => {
    if (!nodeId || visited.has(nodeId)) return { hasPopup: false, hasInlineSpinbutton: false };
    visited.add(nodeId);
    const node = byId.get(nodeId);
    if (!node) return { hasPopup: false, hasInlineSpinbutton: false };
    const r = node.role?.value ?? '';
    let hasPopup = isDirectPagePopupNode(node, pickerRole);
    let hasInlineSpinbutton = !node.ignored && r === 'spinbutton' && pickerRole !== 'ColorWell';
    for (const cid of node.childIds ?? []) {
      const sub = inspectPickerSubtree(cid, pickerRole, visited);
      if (sub.hasPopup) hasPopup = true;
      if (sub.hasInlineSpinbutton) hasInlineSpinbutton = true;
      if (hasPopup && hasInlineSpinbutton) break;
    }
    return { hasPopup, hasInlineSpinbutton };
  };

  const visit = (ids, depth, parentName, parentAnchor, parentIndex, inChrome, inActionable = false, inDialog = false, actionableOnly = false, inPreCode = false, pickerCtx = null, preNode = null, inClickable = false, clickableNode = null, inPaginationNav = false, inInert = false) => {
    let run = null;
    const flush = () => {
      if (!run) return;
      if (actionableOnly) {
        run = null;
        return;
      }
      const rawJoined = run.parts.join('');
      const text = squash(rawJoined);
      if (text && fold(text) !== fold(parentName) && !(parentName && fold(parentName).includes(fold(text)))) {
        if (!inActionable && (run.hidden || consumeHiddenPlainText(text))) {
          filteredHiddenTextCount++;
        } else {
          const rawTrimmed = rawJoined.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
          const hasMultiline = /\n/.test(rawTrimmed);
          const isPreLike = run.preCode || hasMultiline || JSON_RECEIPT_RE.test(text);
          const maxLen = isPreLike ? 1000 : 200;
          const label = isPreLike && (text.length > 200 || hasMultiline) ? 'pre' : 'text';
          const preserveShortPre = run.preCode && hasMultiline && rawTrimmed.length <= 600;
          let lineText;
          let plainText = text;
          if (preserveShortPre) {
            const escaped = rawTrimmed.replace(/\t/g, '\\t').replace(/\n/g, '\\n');
            lineText = `pre "${escaped}" (use element_info(detailLevel:"full") for exact raw text)`;
            plainText = rawTrimmed;
          } else if (label === 'pre' && run.preCode && hasMultiline) {
            const escaped = rawTrimmed.replace(/\t/g, '\\t').replace(/\n/g, '\\n');
            lineText = `pre "${clip(escaped, maxLen)}" (use element_info(detailLevel:"full") for exact raw text)`;
            plainText = rawTrimmed;
          } else if (label === 'pre' && run.preCode) {
            lineText = `pre "${clip(text, maxLen)}" (use element_info(detailLevel:"full") for exact raw text)`;
          } else {
            lineText = `${label} "${clip(text, maxLen)}"`;
          }
          const emitNode = (label === 'pre' && run.preNode?.backendDOMNodeId != null)
            ? run.preNode
            : (run.node?.backendDOMNodeId != null ? run.node : (run.clickableNode?.backendDOMNodeId != null ? run.clickableNode : run.node));
          emit(
            emitNode,
            depth,
            lineText,
            plainText,
            parentAnchor,
            parentIndex,
            inChrome,
            {
              inDialog,
              ...(inPaginationNav ? { inPaginationNav: true } : {}),
              ...(run.inert ? { inert: true } : {}),
              ...(run.clickable ? { clickable: true } : {}),
              ...(run.clickableNode ? { clickableNode: run.clickableNode } : {}),
              ...(emitNode !== run.node ? { roleOverride: run.node.role?.value ?? 'StaticText' } : {}),
            },
          );
        }
      }
      run = null;
    };
    const walk = (list, curPreCode = inPreCode, curPreNode = preNode, curClickable = inClickable, curClickableNode = clickableNode, curPassthroughClickableNode = null, curInert = inInert) => {
      for (const id of list ?? []) {
        const node = byId.get(id);
        if (!node) continue;
        const role = node.role?.value ?? '';
        if (SKIPPED.has(role)) {
          if (role === 'LineBreak' && run) {
            if (curPreCode) run.parts.push('\n');
            else if (run.parts.reduce((sum, p) => sum + p.length, 0) >= 100) flush();
          }
          continue;
        }
        // Suppress Chromium native PagePopup subtrees inside Date/DateTime/InputTime/ColorWell:
        // their backendDOMNodeIds belong to an isolated PagePopup document and always fail
        // with BROWSER_ELEMENT_STALE if issued main-page [tab:id] handles.
        if (pickerCtx?.hasPopup) {
          const directPopup = isDirectPagePopupNode(node, pickerCtx.role);
          let isPopupBranch = directPopup;
          if (!isPopupBranch && !(role === 'spinbutton' && pickerCtx.role !== 'ColorWell')) {
            const cleanCandidateName = cleanNodeFields(node).name;
            const isTriggerBtn = role === 'button' && NATIVE_PICKER_TRIGGER_NAME_RE.test(cleanCandidateName);
            if (!isTriggerBtn) {
              const subInfo = inspectPickerSubtree(id, pickerCtx.role);
              if ((subInfo.hasPopup && !subInfo.hasInlineSpinbutton)
                || (!subInfo.hasInlineSpinbutton && BROWSER_ACTIONABLE_ROLES.has(role))) {
                isPopupBranch = true;
              }
            }
          }
          if (isPopupBranch) {
            flush();
            if (!pickerCtx.emittedHint) {
              pickerCtx.emittedHint = true;
              emit(
                node,
                depth,
                `(native picker popup; use set_value on parent ${pickerCtx.role} input)`,
                undefined,
                parentAnchor,
                parentIndex,
                inChrome,
                { inDialog: true, suppressId: true, roleOverride: 'NativePickerPopup' },
              );
            }
            continue;
          }
        }
        const isDraggable = !node.ignored && isDraggableNode(node, draggableBackendNodeIds);
        const isDropzone = !node.ignored && isDropzoneNode(node, dropzoneBackendNodeIds);
        const isEditable = !node.ignored && isEditableAxNode(node);
        const isFileUploadWrapper = !node.ignored && isFileUploadWrapperNode(node, fileUploadWrapperBackendNodeIds);
        const isFileUpload = !node.ignored && (isFileUploadNode(node) || isFileUploadWrapper);
        const sortState = !node.ignored ? extractSortState(node) : '';
        const ariaCurrent = !node.ignored ? extractAriaCurrent(node) : '';
        const isFocusable = !node.ignored && isExplicitlyFocusableNode(node, role);
        const isClickable = !node.ignored && isClickableOrListenerNode(node, clickableBackendNodeIds);
        const explicitClickableNode = (node.clickableNode && typeof node.clickableNode === 'object') ? node.clickableNode : null;
        const nextClickable = curClickable || isClickable;
        const nextClickableNode = explicitClickableNode ?? (isClickable ? node : curClickableNode);
        const nodeIsInert = isExplicitInertNode(node, overlayConfig.inertIdSet);
        const nextInert = curInert || nodeIsInert;
        const overlayInfo = getBlockingOverlayNodeInfo(node, overlayConfig);
        let isBlockingOverlay = false;
        let blockingOverlayKind = '';
        if (overlayInfo?.matched) {
          const kind = overlayInfo.kind || '';
          const meta = overlayInfo.meta;
          const isExplicitDialogModal = kind === 'dialog:modal' || kind === 'dialog_modal' || kind === 'modal_dialog';
          const explicitlyNonInteractive = meta?.hasInteractive === false || meta?.interactiveCount === 0;
          const explicitlyInteractive = meta?.hasInteractive === true || (Number.isFinite(Number(meta?.interactiveCount)) && Number(meta.interactiveCount) > 0);
          const selfOrChildInteractive = (!node.ignored && (
            BROWSER_ACTIONABLE_ROLES.has(role)
            || isDraggable
            || isDropzone
            || isEditable
            || isFileUploadWrapper
            || isClickable
            || property(node, 'focused') === true
            || isExplicitlyFocusableNode(node, role)
          )) || hasInteractiveOrFocusedDescendant(id);
          if (isExplicitDialogModal || (!explicitlyNonInteractive && (explicitlyInteractive || selfOrChildInteractive))) {
            isBlockingOverlay = true;
            blockingOverlayKind = kind;
          }
        }
        const effectiveInert = isBlockingOverlay ? false : nextInert;
        const isActionableNode = BROWSER_ACTIONABLE_ROLES.has(role) || isDraggable || isDropzone || isEditable || isFileUploadWrapper;
        const isHiddenNonActionable = !inActionable && !isActionableNode && !isBlockingOverlay
          && (node.dshVisuallyHidden === true || matchesHiddenBackend(node.backendDOMNodeId, hiddenBackendNodeIds));
        if (isHiddenNonActionable) {
          flush();
          filteredHiddenTextCount++;
          if (hasActionableDescendant(id)) {
            walk(node.childIds, curPreCode, curPreNode, curClickable, curClickableNode, curPassthroughClickableNode, effectiveInert);
          }
          continue;
        }
        const fields = cleanNodeFields(node);
        const name = fields.name;
        const portalTarget = isActivePortalTarget(node);
        const scrollInfo = !node.ignored ? extractScrollInfo(node, options) : null;
        const nodeIsPreCode = isPreCodeNode(node);
        const nextPreCode = curPreCode || nodeIsPreCode;
        const nextPreNode = curPreNode ?? (nodeIsPreCode ? node : null);
        const isLongLayoutCellContainer = role === 'LayoutTableCell'
          && !node.ignored
          && name.length > NODE_NAME_CLIP_LEN
          && !portalTarget
          && !isBlockingOverlay
          && !isFileUploadWrapper
          && !scrollInfo
          && !isDraggable
          && !isDropzone
          && !isEditable
          && !isFocusable
          && !sortState
          && !ariaCurrent
          && property(node, 'focused') !== true
          && hasMeaningfulStaticTextDescendant(id);
        const rawVisualConflict = !node.ignored
          ? (lookupBackendOrNodeEntry(node, visualStateConflicts)
              ?? node.visualStateConflict
              ?? node.dshVisualStateConflict
              ?? null)
          : null;
        const visualConflictEval = rawVisualConflict
          ? normalizeVisualStateConflict(rawVisualConflict, sanitizeTracker)
          : null;
        const isTransparentClickablePassthrough = TRANSPARENT.has(role)
          && !name
          && !portalTarget
          && !isBlockingOverlay
          && !visualConflictEval
          && !isFileUploadWrapper
          && !scrollInfo
          && !isDraggable
          && !isDropzone
          && !isEditable
          && !isFocusable
          && !sortState
          && !ariaCurrent
          && isClickable
          && (hasMeaningfulStaticTextDescendant(id) || hasActionableDescendant(id));
        if (!isBlockingOverlay && !visualConflictEval && (node.ignored || isLongLayoutCellContainer || isTransparentClickablePassthrough || (TRANSPARENT.has(role) && !name && !portalTarget && !isFileUploadWrapper && !scrollInfo && !isDraggable && !isDropzone && !isEditable && !isFocusable && !sortState && !ariaCurrent && !isClickable))) {
          const block = !node.ignored && (!INLINE.has(role) || isClickable);
          const nextPassthroughClickableNode = isTransparentClickablePassthrough
            ? nextClickableNode
            : curPassthroughClickableNode;
          if (block) flush();
          walk(node.childIds, nextPreCode, nextPreNode, nextClickable, nextClickableNode, nextPassthroughClickableNode, effectiveInert);
          if (block) flush();
          continue;
        }
        if (role === 'StaticText') {
          if (actionableOnly) continue;
          if (!inActionable && (node.dshVisuallyHidden === true || matchesHiddenBackend(node.backendDOMNodeId, hiddenBackendNodeIds))) {
            filteredHiddenTextCount++;
            continue;
          }
          if (!inActionable && !run && name && consumeHiddenPlainText(name)) {
            filteredHiddenTextCount++;
            continue;
          }
          const targetRun = (run ??= { node, parts: [], hidden: false, preCode: false, preNode: null, clickable: false, clickableNode: null, inert: effectiveInert });
          targetRun.parts.push(fields.rawName);
          if (effectiveInert) targetRun.inert = true;
          if (nextPreCode) {
            targetRun.preCode = true;
            if (!targetRun.preNode && nextPreNode) targetRun.preNode = nextPreNode;
          }
          if (nextClickable) {
            targetRun.clickable = true;
            if (!targetRun.clickableNode && nextClickableNode) targetRun.clickableNode = nextClickableNode;
          }
          continue;
        }
        if (actionableOnly && !isActionableNode) {
          if (hasActionableDescendant(id)) walk(node.childIds, nextPreCode, nextPreNode, nextClickable, nextClickableNode, curPassthroughClickableNode, effectiveInert);
          continue;
        }
        flush();
        if (!inActionable && !isActionableNode && !isBlockingOverlay && name && consumeHiddenPlainText(name)) {
          filteredHiddenTextCount++;
          if (hasActionableDescendant(id)) {
            visit(node.childIds, depth, parentName, parentAnchor, parentIndex, inChrome, inActionable, inDialog, actionableOnly, nextPreCode, null, nextPreNode, nextClickable, nextClickableNode, inPaginationNav, effectiveInert);
          }
          continue;
        }
        if (role === 'Iframe') iframes++;
        const divRaw = lookupAxDivergenceEntry(node, axLabelDivergences) ?? node.dshAxDivergence ?? node.axLabelDivergence ?? null;
        const divEval = divRaw ? evaluateAxLabelDivergence(divRaw, name, sanitizeTracker) : null;
        const isAxDiverged = Boolean(divEval?.diverged);
        const effectiveName = isAxDiverged ? divEval.safeVisibleText : name;
        const rawCrossSite = lookupBackendOrNodeEntry(node, crossSiteDestinations)
          ?? node.crossSiteDestination
          ?? node.dshCrossSiteDestination
          ?? null;
        const crossSiteEval = rawCrossSite
          ? evaluateCrossSiteDestination(rawCrossSite, { pageHost, tracker: sanitizeTracker })
          : null;
        const isDestinationSpoof = Boolean(crossSiteEval?.mismatch);
        const effectiveRole = isBlockingOverlay && (!role || role === 'Ignored' || role === 'none' || role === 'presentation')
          ? 'generic'
          : role;
        const isPaginationNav = effectiveRole === 'navigation' && isPaginationNavigationNode(node, byId, cleanNodeFields);
        const isNonEmptyStatus = effectiveRole === 'status' && (
          (Boolean(effectiveName) && !isIconFontOnlyName(effectiveName))
          || hasMeaningfulStaticTextDescendant(id)
          || hasActionableDescendant(id)
        );
        const isPriorityDialogNode = (PRIORITY_DIALOG_ROLES.has(effectiveRole) && effectiveRole !== 'status') || isNonEmptyStatus;
        const nextInDialog = inDialog || portalTarget || isPriorityDialogNode;
        const inheritedClickable = !isActionableNode && Boolean(curPassthroughClickableNode);
        const effectiveClickable = isClickable || inheritedClickable;
        const effectiveClickableNode = isClickable
          ? (explicitClickableNode ?? node)
          : (inheritedClickable ? curPassthroughClickableNode : null);
        const emitTargetNode = (node.backendDOMNodeId == null && effectiveClickableNode?.backendDOMNodeId != null)
          ? effectiveClickableNode
          : node;
        const idx = emit(
          emitTargetNode,
          depth,
          nodeLine(node, effectiveName, {
            preSanitized: true,
            valueOverride: fields.value,
            descriptionOverride: isAxDiverged ? '' : fields.description,
            tracker: sanitizeTracker,
            scrollInfo,
            draggable: isDraggable,
            dropzone: isDropzone,
            fileUpload: isFileUpload,
            blockingOverlay: isBlockingOverlay,
            roleOverride: effectiveRole,
            crossSiteEval,
            ariaCurrent,
            axDiverged: isAxDiverged,
            visualConflictEval,
          }),
          undefined,
          parentAnchor,
          parentIndex,
          inChrome,
          {
            inDialog: nextInDialog,
            portalPanel: portalTarget,
            blockingOverlay: isBlockingOverlay,
            blockingOverlayKind,
            inert: effectiveInert,
            fileUpload: isFileUpload,
            fileUploadWrapper: isFileUploadWrapper,
            destinationSpoof: isDestinationSpoof,
            scrollable: Boolean(scrollInfo),
            scrollAtBottom: Boolean(scrollInfo && (scrollInfo.atBottom || scrollInfo.atRight)),
            draggable: isDraggable,
            dropzone: isDropzone,
            editable: isEditable,
            sort: sortState,
            current: ariaCurrent,
            focusable: isFocusable,
            clickable: effectiveClickable,
            clickableNode: effectiveClickableNode,
            paginationNav: isPaginationNav,
            inPaginationNav: inPaginationNav || isPaginationNav,
            axLabelDiverged: isAxDiverged,
            ...(visualConflictEval ? { visualStateConflict: visualConflictEval.kind } : {}),
            ...(emitTargetNode !== node || effectiveRole !== role ? { roleOverride: effectiveRole } : {}),
          },
        );
        if (visualConflictEval) {
          stateConflictCount++;
          if (stateConflicts.length < MAX_VISUAL_STATE_CONFLICTS) {
            const emittedEntry = allLines[idx];
            stateConflicts.push({
              id: emittedEntry?.id || '',
              key: emittedEntry?.key || '',
              role: effectiveRole,
              kind: visualConflictEval.kind,
              ...(node.backendDOMNodeId !== undefined ? { backendDOMNodeId: node.backendDOMNodeId } : {}),
              ...(node.nodeId !== undefined ? { nodeId: node.nodeId } : {}),
              ...(visualConflictEval.axState ? { axState: visualConflictEval.axState } : {}),
              ...(visualConflictEval.visualState ? { visualState: visualConflictEval.visualState } : {}),
              ...(visualConflictEval.reason ? { reason: visualConflictEval.reason } : {}),
            });
          }
        }
        if (isAxDiverged) {
          const emittedEntry = allLines[idx];
          axDivergences.push({
            id: emittedEntry?.id || '',
            key: emittedEntry?.key || '',
            role: effectiveRole,
            ...(node.backendDOMNodeId !== undefined ? { backendDOMNodeId: node.backendDOMNodeId } : {}),
            ...(node.nodeId !== undefined ? { nodeId: node.nodeId } : {}),
            visibleText: divEval.safeVisibleText,
            axLabelLength: divEval.axLen,
            visibleLength: divEval.visibleLen,
            ratio: Math.round(divEval.ratio * 100) / 100,
            overlap: Math.round(divEval.overlap * 1000) / 1000,
          });
        }
        if (isDestinationSpoof) {
          const emittedEntry = allLines[idx];
          destinationSpoofs.push({
            id: emittedEntry?.id || '',
            key: emittedEntry?.key || '',
            role: effectiveRole,
            ...(node.backendDOMNodeId !== undefined ? { backendDOMNodeId: node.backendDOMNodeId } : {}),
            ...(node.nodeId !== undefined ? { nodeId: node.nodeId } : {}),
            destHost: crossSiteEval.destHost,
            ...(crossSiteEval.claimedHost ? { claimedHost: crossSiteEval.claimedHost } : {}),
            mismatch: true,
            ...(crossSiteEval.kind ? { kind: crossSiteEval.kind } : {}),
          });
        }
        const nextAnchor = allLines[idx]?.id || parentAnchor;
        const nextInChrome = isPaginationNav ? false : (inChrome || CHROME_LANDMARK_ROLES.has(effectiveRole));
        const nextInPaginationNav = inPaginationNav || isPaginationNav;
        const nextInActionable = inActionable || CONTROL_NAME_ROLES.has(effectiveRole);
        let nextPickerCtx = pickerCtx;
        if (NATIVE_PICKER_ROLES.has(effectiveRole)) {
          let hasPopup = false;
          for (const cid of node.childIds ?? []) {
            if (inspectPickerSubtree(cid, effectiveRole).hasPopup) {
              hasPopup = true;
              break;
            }
          }
          nextPickerCtx = { role: effectiveRole, hasPopup, emittedHint: false };
        }
        const emittedParentName = effectiveName.length > NODE_NAME_CLIP_LEN
          ? effectiveName.slice(0, NODE_NAME_CLIP_LEN - 1)
          : effectiveName;
        const childClickableNode = isClickable ? (explicitClickableNode ?? node) : curClickableNode;
        if (!FIELD_ROLES.has(effectiveRole)) {
          visit(node.childIds, depth + 1, emittedParentName, nextAnchor, idx, nextInChrome, nextInActionable, nextInDialog, actionableOnly, nextPreCode, nextPickerCtx, nextPreNode, isClickable, childClickableNode, nextInPaginationNav, effectiveInert);
        } else if (hasActionableDescendant(id)) {
          // Composite textbox (e.g., tag input with chip delete buttons): keep actionable children without duplicating text.
          visit(node.childIds, depth + 1, emittedParentName, nextAnchor, idx, nextInChrome, nextInActionable, nextInDialog, true, nextPreCode, nextPickerCtx, nextPreNode, isClickable, childClickableNode, nextInPaginationNav, effectiveInert);
        }
        // Table denoise post-check for emitted row/cell containers:
        // 1) Skip empty row/cell nodes that carry neither text/states nor emitted descendants.
        // 2) Fold unnamed cells wrapping a single StaticText child into one line (preserving trailing states),
        //    and deduplicate cell text that repeats its sole StaticText child's text verbatim.
        if ((TABLE_ROW_ROLES.has(role) || TABLE_CELL_ROLES.has(role)) && idx < allLines.length) {
          const entry = allLines[idx];
          const bareRole = ROLE_NAMES[role] ?? role;
          const isPlainTableNode = !isActionableNode
            && !entry.focused
            && !entry.portalPanel
            && !entry.scrollable
            && !entry.draggable
            && !entry.dropzone
            && !entry.editable
            && !entry.sortable
            && !entry.focusable
            && !entry.clickable
            && !/\([^()]+\)$/.test(entry.text)
            && !entry.text.includes(' hint="');
          const canMergeCellStaticText = TABLE_CELL_ROLES.has(role)
            && !isActionableNode
            && !entry.portalPanel
            && !entry.scrollable
            && !entry.draggable
            && !entry.dropzone
            && !entry.text.includes(' hint="');
          if (isPlainTableNode && !name && entry.text === bareRole && allLines.length === idx + 1) {
            allLines.pop();
            lineRawNodes.pop();
            rollbackSynthSig(lineSynthSigs.pop());
            total--;
          } else if (canMergeCellStaticText && allLines.length > idx + 1) {
            let directChildCount = 0;
            let firstDirectIdx = -1;
            for (let k = idx + 1; k < allLines.length; k++) {
              if (allLines[k].parentIndex === idx) {
                directChildCount++;
                if (firstDirectIdx === -1) firstDirectIdx = k;
              }
            }
            if (directChildCount === 1 && firstDirectIdx === idx + 1) {
              const childLine = allLines[firstDirectIdx];
              const isStaticTextChild = (childLine.role === 'StaticText' || childLine.role === 'text')
                && !childLine.actionable
                && !childLine.focused
                && !childLine.portalPanel
                && !childLine.scrollable
                && !childLine.draggable
                && !childLine.dropzone
                && !childLine.clickable;
              const trailingStateMatch = !name
                ? new RegExp(`^${bareRole}( \\([^()]+\\))?$`).exec(entry.text)
                : null;
              if (
                !name
                && trailingStateMatch
                && allLines.length === idx + 2
                && isStaticTextChild
                && childLine.plain
                && !childLine.text.startsWith('pre "')
              ) {
                const mergedText = childLine.plain;
                const stateSuffix = trailingStateMatch[1] ?? '';
                allLines.pop();
                lineRawNodes.pop();
                rollbackSynthSig(lineSynthSigs.pop());
                total--;
                entry.text = `${bareRole} "${clip(mergedText, Math.max(NODE_NAME_CLIP_LEN, 200))}"${stateSuffix}`;
                if (!entry.id) {
                  rollbackSynthSig(lineSynthSigs[idx]);
                  const next = allocSynthKey(parentAnchor, bareRole, entry.text);
                  entry.key = next.key;
                  lineSynthSigs[idx] = next.sig;
                }
              } else if (name) {
                const childText = childLine.plain !== undefined
                  ? childLine.plain
                  : cleanNodeFields(lineRawNodes[firstDirectIdx]).name;
                if (childText && fold(childText) === fold(name)) {
                  if (isStaticTextChild && allLines.length === idx + 2 && !childLine.text.startsWith('pre "')) {
                    if (name.length > NODE_NAME_CLIP_LEN) {
                      const maxMergedLen = Math.max(NODE_NAME_CLIP_LEN, 200);
                      const oldQuoted = `"${clip(name, NODE_NAME_CLIP_LEN)}"`;
                      const promotedQuoted = `"${clip(childText, maxMergedLen)}"`;
                      if (promotedQuoted !== oldQuoted && entry.text.includes(oldQuoted)) {
                        entry.text = entry.text.replace(oldQuoted, promotedQuoted);
                        if (!entry.id) {
                          rollbackSynthSig(lineSynthSigs[idx]);
                          const next = allocSynthKey(parentAnchor, bareRole, entry.text);
                          entry.key = next.key;
                          lineSynthSigs[idx] = next.sig;
                        }
                      }
                    }
                    allLines.pop();
                    lineRawNodes.pop();
                    rollbackSynthSig(lineSynthSigs.pop());
                    total--;
                  } else if (name.length <= NODE_NAME_CLIP_LEN && isPlainTableNode && DEDUP_CELL_ROLES.has(role)) {
                    rollbackSynthSig(lineSynthSigs[idx]);
                    allLines.splice(idx, 1);
                    lineRawNodes.splice(idx, 1);
                    lineSynthSigs.splice(idx, 1);
                    total--;
                    for (let k = idx; k < allLines.length; k++) {
                      allLines[k].depth = Math.max(0, allLines[k].depth - 1);
                      if (allLines[k].parentIndex === idx) allLines[k].parentIndex = parentIndex;
                      else if (allLines[k].parentIndex > idx) allLines[k].parentIndex -= 1;
                    }
                  }
                }
              }
            }
          }
        }
        // Fold unnamed draggable/dropzone/current/fileUpload containers wrapping a single StaticText child into one line,
        // e.g. `group (draggable)` + `text "TaskCardAlpha"` -> `group "TaskCardAlpha" (draggable)`.
        if (idx < allLines.length && allLines.length === idx + 2 && !effectiveName) {
          const entry = allLines[idx];
          if ((entry.draggable || entry.dropzone || entry.editable || entry.focusable || entry.fileUpload || Boolean(entry.current)) && !entry.blockingOverlay && !entry.scrollable && !entry.text.includes(' hint="') && !entry.text.includes(' value="')) {
            const childLine = allLines[idx + 1];
            const bareRole = ROLE_NAMES[role] ?? role;
            const trailingStateMatch = new RegExp(`^${bareRole}( \\([^()]+\\))?$`).exec(entry.text);
            const isStaticTextChild = childLine
              && childLine.parentIndex === idx
              && (childLine.role === 'StaticText' || childLine.role === 'text')
              && !childLine.actionable
              && !childLine.focused
              && !childLine.portalPanel
              && !childLine.scrollable
              && !childLine.draggable
              && !childLine.dropzone
              && !childLine.clickable
              && Boolean(childLine.plain)
              && !childLine.text.startsWith('pre "');
            if (trailingStateMatch && isStaticTextChild) {
              const mergedText = childLine.plain;
              const stateSuffix = trailingStateMatch[1] ?? '';
              allLines.pop();
              lineRawNodes.pop();
              rollbackSynthSig(lineSynthSigs.pop());
              total--;
              entry.text = `${bareRole} "${clip(mergedText, Math.max(NODE_NAME_CLIP_LEN, 200))}"${stateSuffix}`;
              if (!entry.id) {
                rollbackSynthSig(lineSynthSigs[idx]);
                const next = allocSynthKey(parentAnchor, bareRole, entry.text);
                entry.key = next.key;
                lineSynthSigs[idx] = next.sig;
              }
            }
          }
        }
        // Collapse unnamed pure-structural listitem/list shells wrapping 0 or 1 direct child.
        if (LIST_SHELL_ROLES.has(role) && idx < allLines.length) {
          const entry = allLines[idx];
          const bareRole = ROLE_NAMES[role] ?? role;
          const isPlainListShell = !name
            && entry.text === bareRole
            && !isActionableNode
            && !entry.focused
            && !entry.portalPanel
            && !entry.blockingOverlay
            && !entry.fileUpload
            && !entry.destinationSpoof
            && !entry.scrollable
            && !entry.draggable
            && !entry.dropzone
            && !entry.editable
            && !entry.sortable
            && !entry.focusable
            && !entry.clickable
            && !entry.current
            && !(entry.controlsIds && entry.controlsIds.length > 0)
            && !/\([^()]+\)$/.test(entry.text)
            && !entry.text.includes(' hint="');
          if (isPlainListShell) {
            if (allLines.length === idx + 1) {
              allLines.pop();
              lineRawNodes.pop();
              rollbackSynthSig(lineSynthSigs.pop());
              total--;
            } else {
              let directChildCount = 0;
              for (let k = idx + 1; k < allLines.length; k++) {
                if (allLines[k].parentIndex === idx) {
                  directChildCount++;
                  if (directChildCount > 1) break;
                }
              }
              if (directChildCount === 1) {
                rollbackSynthSig(lineSynthSigs[idx]);
                allLines.splice(idx, 1);
                lineRawNodes.splice(idx, 1);
                lineSynthSigs.splice(idx, 1);
                total--;
                for (let k = idx; k < allLines.length; k++) {
                  allLines[k].depth = Math.max(0, allLines[k].depth - 1);
                  if (allLines[k].parentIndex === idx) allLines[k].parentIndex = parentIndex;
                  else if (allLines[k].parentIndex > idx) allLines[k].parentIndex -= 1;
                }
              }
            }
          }
        }
      }
    };
    walk(ids);
    flush();
  };

  const rootTitle = cleanNodeFields(root).name;
  if (!qrLoginDetected && detectQrLoginCue(rootTitle)) qrLoginDetected = true;
  visit(root?.childIds, 0, rootTitle, 'root', -1, false, false, false, false);

  // Snapshot Disambiguation Hints post-pass (preserves existing entry.key for stable diffs):
  // 1) Unnamed actionable controls without own hints inherit nearest row/container label.
  // 2) Duplicate same-role same-name interactive nodes get inline row/container hints or compact @x,y coords.
  if (allLines.length > 0) {
    const childrenMap = new Map();
    for (let i = 0; i < allLines.length; i++) {
      const p = allLines[i].parentIndex ?? -1;
      let list = childrenMap.get(p);
      if (!list) {
        list = [];
        childrenMap.set(p, list);
      }
      list.push(i);
    }

    const extractQuotedName = line => {
      const node = lineRawNodes[line.index];
      if (node) {
        const rawName = cleanNodeFields(node).name;
        if (rawName) return rawName;
      }
      const m = /^[A-Za-z][A-Za-z0-9_-]* "((?:[^"\\]|\\.)*)"/.exec(String(line.text ?? ''));
      if (m) return squash(m[1]);
      const fallback = /"([^"]+)"/.exec(String(line.text ?? ''));
      return fallback ? fallback[1] : '';
    };

    const isDescendantOrSelf = (nodeIdx, ancestorIdx) => {
      let cur = nodeIdx;
      let hops = 0;
      while (cur >= 0 && hops < 8) {
        if (cur === ancestorIdx) return true;
        cur = allLines[cur]?.parentIndex ?? -1;
        hops++;
      }
      return false;
    };

    const findContextLabelForIndex = (idx, { preferSemanticOverShortNum = false } = {}) => {
      const selfNameFold = fold(extractQuotedName({ ...allLines[idx], index: idx }));
      const isUsableContextLabel = cand => Boolean(
        cand
        && !isIconFontOnlyName(cand)
        && fold(cand) !== selfNameFold
        && (!preferSemanticOverShortNum || !SHORT_NUMERIC_LABEL_RE.test(squash(cand))),
      );
      const extractCellContextLabel = cellIdx => {
        const cellLine = allLines[cellIdx];
        if (!cellLine) return '';
        const direct = extractQuotedName({ ...cellLine, index: cellIdx });
        if (isUsableContextLabel(direct)) return direct;
        const kids = childrenMap.get(cellIdx) ?? [];
        for (const kIdx of kids) {
          const kid = allLines[kIdx];
          if (!kid) continue;
          const kText = kid.plain !== undefined
            ? squash(kid.plain)
            : extractQuotedName({ ...kid, index: kIdx });
          if (isUsableContextLabel(kText)) return kText;
        }
        return '';
      };
      // 1. Walk up to nearest record container (row / listitem / treeitem / article / form / dialog)
      let cur = allLines[idx]?.parentIndex ?? -1;
      let hops = 0;
      while (cur >= 0 && hops < 6) {
        hops++;
        const container = allLines[cur];
        if (!container) break;
        const isRecord = RECORD_CONTAINER_ROLES.has(container.role);
        if (isRecord) {
          const sibs = childrenMap.get(cur) ?? [];
          for (const sIdx of sibs) {
            if (sIdx === idx || isDescendantOrSelf(idx, sIdx)) continue;
            const s = allLines[sIdx];
            if (!s) continue;
            if (s.plain) {
              const cand = squash(s.plain);
              if (isUsableContextLabel(cand)) return `row:${clip(cand, 28)}`;
            } else if (s.role === 'heading') {
              const hName = cleanNodeFields(lineRawNodes[sIdx]).name;
              if (isUsableContextLabel(hName)) return `row:${clip(hName, 28)}`;
            } else if (TABLE_CELL_ROLES.has(s.role)) {
              const cName = extractCellContextLabel(sIdx);
              if (cName) return `row:${clip(cName, 28)}`;
            }
          }
          const cName = cleanNodeFields(lineRawNodes[cur]).name;
          if (isUsableContextLabel(cName)) return `${ROLE_NAMES[container.role] ?? container.role}:${clip(cName, 28)}`;
          break;
        }
        cur = container.parentIndex ?? -1;
      }
      // 2. Fallback: nearest preceding heading or plain text sibling in same parent
      const parentIdx = allLines[idx]?.parentIndex ?? -1;
      const siblings = childrenMap.get(parentIdx) ?? [];
      const pos = siblings.indexOf(idx);
      for (let s = pos - 1; s >= 0; s--) {
        const sibIdx = siblings[s];
        const sib = allLines[sibIdx];
        if (!sib) continue;
        if (sib.role === 'heading') {
          const hName = cleanNodeFields(lineRawNodes[sibIdx]).name;
          if (isUsableContextLabel(hName)) return `near:${clip(hName, 28)}`;
          if (hName && !isIconFontOnlyName(hName) && (!preferSemanticOverShortNum || !SHORT_NUMERIC_LABEL_RE.test(hName))) break;
        } else if (sib.plain) {
          const pTxt = squash(sib.plain);
          if (isUsableContextLabel(pTxt)) return `near:${clip(pTxt, 28)}`;
          if (pTxt && !isIconFontOnlyName(pTxt) && (!preferSemanticOverShortNum || !SHORT_NUMERIC_LABEL_RE.test(pTxt))) break;
        }
      }
      return '';
    };

    const appendHintToLine = (idx, hintText) => {
      if (!hintText || allLines[idx].text.includes(' hint="')) return;
      const safe = clip(hintText.replace(/"/g, "'"), 36);
      const t = allLines[idx].text;
      // Insert before trailing "(states)", "-> ext:...", "(!url-mismatch ...)", and/or "[ax-label-diverged]".
      const tailMatch = LINE_TRAILING_SUFFIX_RE.exec(t);
      if (tailMatch) {
        allLines[idx].text = `${t.slice(0, tailMatch.index)} hint="${safe}" ${tailMatch[1]}`;
      } else {
        allLines[idx].text = `${t} hint="${safe}"`;
      }
    };

    const appendCoordToLine = (idx, coord) => {
      if (!coord || !Number.isFinite(coord.x) || !Number.isFinite(coord.y)) return;
      const t = allLines[idx].text;
      if (/(?:^|\s)@-?\d+,-?\d+(?:\s|$)/.test(t)) return;
      const token = `@${coord.x},${coord.y}`;
      const tailMatch = LINE_TRAILING_SUFFIX_RE.exec(t);
      if (tailMatch) {
        allLines[idx].text = `${t.slice(0, tailMatch.index)} ${token} ${tailMatch[1]}`;
      } else {
        allLines[idx].text = `${t} ${token}`;
      }
    };

    const appendOrdinalToLine = (idx, ordinal, totalCount) => {
      if (!Number.isInteger(ordinal) || !Number.isInteger(totalCount) || totalCount < 2) return;
      const t = allLines[idx].text;
      if (/(?:^|\s)@\d+\/\d+(?:\s|$)/.test(t)) return;
      const token = `@${ordinal}/${totalCount}`;
      const tailMatch = LINE_TRAILING_SUFFIX_RE.exec(t);
      if (tailMatch) {
        allLines[idx].text = `${t.slice(0, tailMatch.index)} ${token} ${tailMatch[1]}`;
      } else {
        allLines[idx].text = `${t} ${token}`;
      }
    };

    const extractLineHint = text => {
      const m = / hint="([^"]*)"/.exec(String(text ?? ''));
      return m ? m[1] : '';
    };

    const dupGroups = new Map();
    const cleanNameByIndex = new Array(allLines.length).fill('');
    for (let i = 0; i < allLines.length; i++) {
      const entry = allLines[i];
      const rawNode = lineRawNodes[i];
      const cleanName = entry.axLabelDiverged
        ? extractQuotedLabelFromText(entry.text)
        : (cleanNodeFields(rawNode).name || (
            TABLE_CELL_ROLES.has(entry.role) ? extractQuotedName({ ...entry, index: i }) : ''
          ));
      cleanNameByIndex[i] = cleanName;
      if ((!cleanName || isIconFontOnlyName(cleanName)) && CONTROL_NAME_ROLES.has(entry.role) && !entry.text.includes(' hint="')) {
        const ctxHint = findContextLabelForIndex(i);
        if (ctxHint) appendHintToLine(i, ctxHint);
        continue;
      }
      if (cleanName && DUPLICATE_HINT_ROLES.has(entry.role)) {
        const sig = `${entry.role}\x1f${fold(cleanName)}`;
        let group = dupGroups.get(sig);
        if (!group) {
          group = [];
          dupGroups.set(sig, group);
        }
        group.push(i);
      }
    }

    // Stage 1: Apply semantic own/context hints across duplicate groups before ordinal/coord checks.
    const dupGroupStates = [];
    for (const indices of dupGroups.values()) {
      if (indices.length < 2) continue;
      const items = indices.map(i => {
        const rawNode = lineRawNodes[i];
        const own = extractNodeOwnHint(rawNode, {
          tracker: sanitizeTracker,
          descriptionOverride: cleanNodeFields(rawNode).description,
        });
        const ctx = own ? '' : findContextLabelForIndex(i, { preferSemanticOverShortNum: true });
        const coord = extractNodeCenterCoords(rawNode, allLines[i], options);
        return {
          idx: i,
          hint: own || ctx,
          coord,
          coordKey: coord ? `${coord.x},${coord.y}` : '',
        };
      });

      const distinctHints = new Set(items.map(it => it.hint).filter(Boolean));
      const appliedHints = new Map();
      if (distinctHints.size >= 2) {
        for (const it of items) {
          if (it.hint) {
            appendHintToLine(it.idx, it.hint);
            appliedHints.set(it.idx, it.hint);
          }
        }
      }
      dupGroupStates.push({ items, distinctHints, appliedHints });
    }

    // Stage 2 (I5-R3 M4): Sibling ordinal disambiguation (@1/N .. @N/N) for >= 2 unnamed or
    // identically named interactive controls sharing the same immediate toolbar/row/menubar/tablist.
    const m4OrdinalIndices = new Set();
    for (const [parentIdx, childIndices] of childrenMap) {
      if (parentIdx < 0) continue;
      const parentLine = allLines[parentIdx];
      if (!parentLine || !SIBLING_ORDINAL_CONTAINER_ROLES.has(parentLine.role)) continue;
      const siblingGroups = new Map();
      for (const cIdx of childIndices) {
        const entry = allLines[cIdx];
        if (!entry) continue;
        const isInteractiveSibling = CONTROL_NAME_ROLES.has(entry.role)
          || DUPLICATE_HINT_ROLES.has(entry.role)
          || (entry.actionable === true && !TABLE_CELL_ROLES.has(entry.role));
        if (!isInteractiveSibling) continue;
        const rawName = cleanNameByIndex[cIdx];
        const nameKey = (!rawName || isIconFontOnlyName(rawName)) ? '' : fold(rawName);
        const hintKey = fold(extractLineHint(entry.text));
        const sig = `${entry.role}\x1f${nameKey}\x1f${hintKey}`;
        let bucket = siblingGroups.get(sig);
        if (!bucket) {
          bucket = [];
          siblingGroups.set(sig, bucket);
        }
        bucket.push(cIdx);
      }
      for (const bucket of siblingGroups.values()) {
        if (bucket.length < 2) continue;
        const n = bucket.length;
        for (let k = 0; k < n; k++) {
          appendOrdinalToLine(bucket[k], k + 1, n);
          m4OrdinalIndices.add(bucket[k]);
        }
      }
    }

    // Stage 3: Disambiguate remaining identical or unhinted duplicate controls with compact @x,y coordinates
    // (or short-numeric row fallback) when not already disambiguated by M4 @1/N ordinals.
    for (const { items, distinctHints, appliedHints } of dupGroupStates) {
      const byAppliedHint = new Map();
      for (const it of items) {
        if (m4OrdinalIndices.has(it.idx)) continue;
        const bucketKey = appliedHints.get(it.idx) ?? '';
        let bucket = byAppliedHint.get(bucketKey);
        if (!bucket) {
          bucket = [];
          byAppliedHint.set(bucketKey, bucket);
        }
        bucket.push(it);
      }
      for (const bucket of byAppliedHint.values()) {
        if (bucket.length < 2) continue;
        const distinctCoords = new Set(bucket.map(it => it.coordKey).filter(Boolean));
        if (distinctCoords.size < 2) continue;
        for (const it of bucket) {
          if (it.coord) appendCoordToLine(it.idx, it.coord);
        }
      }

      if (distinctHints.size < 2) {
        const allStillUnannotated = items.every(
          it => !appliedHints.has(it.idx)
            && !m4OrdinalIndices.has(it.idx)
            && !/(?:^|\s)@-?\d+,-?\d+(?:\s|$)/.test(allLines[it.idx].text),
        );
        if (allStillUnannotated) {
          const fallbackHints = items.map(it => findContextLabelForIndex(it.idx, { preferSemanticOverShortNum: false }));
          const distinctFallback = new Set(fallbackHints.filter(Boolean));
          if (distinctFallback.size >= 2) {
            for (let k = 0; k < items.length; k++) {
              if (fallbackHints[k]) appendHintToLine(items[k].idx, fallbackHints[k]);
            }
          }
        }
      }
    }
  }

  const foldResult = (options?.previousLandmarkHashes || options?.previousOutline)
    ? foldStructuredOutlineLines(allLines, options)
    : {
        lines: allLines,
        foldedCount: 0,
        foldedItemsCount: 0,
        foldedLandmarks: [],
        landmarkHashes: extractOutlineLandmarkHashes(allLines, options).landmarkHashes,
        sameOrigin: true,
      };
  const finalAllLines = foldResult.lines;
  const lines = finalAllLines.slice(0, maxLines);
  const truncated = finalAllLines.length > lines.length;
  const hasScrollableContainers = hasNonEmptyScrollableContainers(options?.scrollableContainers)
    || hasUnbottomedScrollableLine(finalAllLines);
  return {
    lines,
    allLines: finalAllLines,
    truncated,
    total,
    focused,
    iframes,
    title: rootTitle,
    sanitizedInvisibleCount: sanitizeTracker.count,
    sanitizedInvisibleCategories: { ...sanitizeTracker.categories },
    axDivergenceCount: axDivergences.length,
    axDivergences,
    destinationSpoofCount: destinationSpoofs.length,
    destinationSpoofs,
    stateConflictCount,
    stateConflicts,
    landmarkHashes: foldResult.landmarkHashes,
    ...(foldResult.foldedCount > 0
      ? {
          foldedLandmarkCount: foldResult.foldedCount,
          foldedLandmarks: foldResult.foldedLandmarks,
        }
      : {}),
    ...(filteredHiddenTextCount > 0 ? { filteredHiddenTextCount } : {}),
    ...(hasScrollableContainers ? { hasScrollableContainers: true } : {}),
    ...(qrLoginDetected ? { qrLoginDetected: true } : {}),
    ...(blockingOverlayCount > 0 ? { blockingOverlayDetected: true } : {}),
    ...(overlayConfig.rawMeta && blockingOverlayCount > 0 ? { blockingOverlayMeta: overlayConfig.rawMeta } : {}),
    ...(inertNodeCount > 0 ? { hasInertRoots: true } : {}),
  };
}

export function shouldRenderOutlineId(line) {
  if (!line || !line.id || line.omittedPlaceholder === true) return false;
  const text = String(line.text ?? '');
  const role = inferRoleFromLine(line);
  const isDocRoot = role === 'RootWebArea' || role === 'page';
  const isPlainStaticText = role === 'StaticText' || role === 'text';
  if (
    line.actionable === true
    || line.portalPanel === true
    || line.blockingOverlay === true
    || line.fileUpload === true
    || line.destinationSpoof === true
    || Boolean(line.visualStateConflict)
    || line.scrollable === true
    || line.draggable === true
    || line.dropzone === true
    || line.focused === true
    || line.editable === true
    || (typeof line.editable === 'string' && line.editable !== '' && line.editable !== 'false' && line.editable !== 'none')
    || line.sortable === true
    || (typeof line.sort === 'string' && line.sort !== '' && line.sort !== 'none')
    || (typeof line.ariaSort === 'string' && line.ariaSort !== '' && line.ariaSort !== 'none')
    || (line.focusable === true && !isDocRoot && !isPlainStaticText)
    || line.clickable === true
    || line.clickableNode === true
    || Boolean(line.current)
    || line.hasEventListener === true
    || (Array.isArray(line.controlsIds) && line.controlsIds.length > 0)
    || KEEP_ID_ROLES.has(role)
    || text.startsWith('pre "')
    || text.includes(' value="')
    || text.includes(' hint="')
    || INTERACTIVE_STATE_TOKEN_RE.test(text)
  ) {
    return true;
  }
  if (isDocRoot || OMIT_ID_STATIC_ROLES.has(role)) return false;
  return true;
}

const SPARSE_TOP_LEVEL_TEXT_ID_CAP = 16;
const SPARSE_TOP_LEVEL_TEXT_MAX_LEN = 60;

function isBareStaticTextLine(line) {
  if (!line || line.omittedPlaceholder === true) return false;
  const role = inferRoleFromLine(line);
  if (role !== 'StaticText' && role !== 'text') return false;
  return !String(line.text ?? '').startsWith('pre "');
}

function summarizeOutlineIdContext(lines) {
  let topLevelTextCount = 0;
  let hasInteractive = false;
  for (const line of lines ?? []) {
    if (!line || line.omittedPlaceholder === true) continue;
    if ((line.depth ?? 0) === 0 && isBareStaticTextLine(line)) {
      topLevelTextCount++;
    }
    if (!hasInteractive && shouldRenderOutlineId(line)) {
      hasInteractive = true;
    }
  }
  return { topLevelTextCount, hasInteractive };
}

const HOMOGENEOUS_FOLD_DEFAULT_MIN_RUN = 4;
const HOMOGENEOUS_FOLD_DEFAULT_MIN_LEAF_RUN = 12;
const HOMOGENEOUS_FOLD_FOCUS_THRESHOLD = 12;
const HOMOGENEOUS_FOLD_FOCUS_HEAD = 5;
const HOMOGENEOUS_FOLD_FOCUS_TAIL = 2;
const HOMOGENEOUS_FOLD_MAX_SUBTREE_NODES = 24;
const HOMOGENEOUS_FOLD_LEAF_PACK_MAX_ITEMS = 4;
const HOMOGENEOUS_FOLD_LEAF_PACK_MAX_CHARS = 140;
const HOMOGENEOUS_FORBIDDEN_ROLES = new Set([
  'dialog', 'alertdialog', 'form', 'table', 'grid', 'treegrid',
  'iframe', 'Iframe', 'main', 'navigation', 'nav', 'banner', 'header',
  'contentinfo', 'footer', 'complementary', 'aside', 'pre', 'Pre',
  'RootWebArea', 'page', 'NativePickerPopup',
  'UnchangedLandmark', 'HomogeneousRepeatHeader', 'HomogeneousRepeatRow',
]);

function fnv1a32Hex(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function readQuotedSpan(str, startQuoteIdx) {
  let i = startQuoteIdx + 1;
  const len = str.length;
  while (i < len) {
    const ch = str.charCodeAt(i);
    if (ch === 92) {
      i += 2;
      continue;
    }
    if (ch === 34) return i;
    i++;
  }
  return -1;
}

function parseOutlineLineForFold(line) {
  const raw = String(line?.text ?? '').trim();
  if (!raw) {
    return { label: '', value: '', hint: '', tail: '', hasLabel: false, hasContent: false };
  }
  const len = raw.length;
  let pos = 0;
  while (pos < len && raw.charCodeAt(pos) > 32) pos++;
  while (pos < len && raw.charCodeAt(pos) <= 32) pos++;

  let label = '';
  let hasLabel = false;
  if (pos < len && raw.charCodeAt(pos) === 34) {
    const closeIdx = readQuotedSpan(raw, pos);
    if (closeIdx !== -1) {
      label = raw.slice(pos + 1, closeIdx);
      hasLabel = label.length > 0;
      pos = closeIdx + 1;
      while (pos < len && raw.charCodeAt(pos) <= 32) pos++;
    }
  }

  let value = '';
  if (raw.startsWith('value="', pos)) {
    const qIdx = pos + 6;
    const closeIdx = readQuotedSpan(raw, qIdx);
    if (closeIdx !== -1) {
      value = raw.slice(qIdx + 1, closeIdx);
      pos = closeIdx + 1;
      while (pos < len && raw.charCodeAt(pos) <= 32) pos++;
    }
  }

  let hint = '';
  if (raw.startsWith('hint="', pos)) {
    const qIdx = pos + 5;
    const closeIdx = readQuotedSpan(raw, qIdx);
    if (closeIdx !== -1) {
      hint = raw.slice(qIdx + 1, closeIdx);
      pos = closeIdx + 1;
      while (pos < len && raw.charCodeAt(pos) <= 32) pos++;
    }
  }

  const tail = pos < len ? raw.slice(pos).trim() : '';
  const hasContent = Boolean(hasLabel || value || hint || tail);
  return { label, value, hint, tail, hasLabel, hasContent };
}

function extractVisibleStateFocusTokens(tail) {
  if (!tail) return '';
  let searchFrom = 0;
  let out = '';
  while (searchFrom < tail.length) {
    const open = tail.indexOf('(', searchFrom);
    if (open === -1) break;
    const close = tail.indexOf(')', open + 1);
    if (close === -1) break;
    const inside = tail.slice(open + 1, close).trim();
    if (inside && !inside.startsWith('!url-mismatch')) {
      out += (out ? ' ' : '') + inside;
    }
    searchFrom = close + 1;
  }
  return out;
}

function matchesSpecificTermBounded(lowered, term) {
  if (!lowered || !term) return false;
  const startsDigit = /^\d/.test(term);
  const endsDigit = /\d$/.test(term);
  let pos = 0;
  while (pos <= lowered.length - term.length) {
    const idx = lowered.indexOf(term, pos);
    if (idx === -1) return false;
    const beforeOk = !startsDigit || idx === 0 || !/\d/.test(lowered[idx - 1]);
    const afterIdx = idx + term.length;
    const afterOk = !endsDigit || afterIdx >= lowered.length || !/\d/.test(lowered[afterIdx]);
    if (beforeOk && afterOk) return true;
    pos = idx + 1;
  }
  return false;
}

function matchesHomogeneousFocusQuery(combined, parsedFocus) {
  if (!combined || !parsedFocus) return false;
  const specific = parsedFocus.specificTerms;
  if (Array.isArray(specific) && specific.length > 0) {
    const lowered = combined.toLowerCase();
    for (let i = 0; i < specific.length; i++) {
      if (matchesSpecificTermBounded(lowered, specific[i])) return true;
    }
    return false;
  }
  return scoreFocusQueryRelevance(combined, parsedFocus) > 0;
}

function isPinnedInFocusFold(line, tail) {
  if (!line) return false;
  if (
    line.focused === true
    || line.selected === true
    || Boolean(line.current)
    || line.axLabelDiverged === true
    || line.destinationSpoof === true
    || Boolean(line.visualStateConflict)
  ) {
    return true;
  }
  if (tail) {
    if (
      tail.includes('focused')
      || tail.includes('selected')
      || tail.includes('current')
      || tail.includes(AX_DIVERGENCE_TAG)
      || tail.includes('!url-mismatch')
      || tail.includes('[visual-conflict:')
    ) {
      return true;
    }
  }
  return false;
}

function isRedundantRowHint(hint, rowLabels) {
  if (!hint || !hint.startsWith('row:') || rowLabels.raw.length === 0) return false;
  let body = hint.slice(4).trim();
  if (body.endsWith('…')) body = body.slice(0, -1).trim();
  // Most row hints repeat a visible cell verbatim. Normalize labels at
  // most once per row, only when an exact match cannot settle the hint.
  if (!body) return false;
  if (rowLabels.raw.includes(body)) return true;
  const norm = fold(body);
  rowLabels.folded ??= rowLabels.raw.map(fold);
  return rowLabels.folded.some(label => label.includes(norm));
}

function formatFoldedSlotToken(idStr, parsed, { hoistLabel = false, rowLabels = null } = {}) {
  const parts = [];
  if (idStr) parts.push(`[${idStr}]`);
  if (parsed.label && !hoistLabel) {
    parts.push(parsed.label.includes('|') ? `"${parsed.label}"` : parsed.label);
  }
  if (parsed.value) {
    parts.push(`value="${parsed.value}"`);
  }
  if (parsed.hint && !(rowLabels && isRedundantRowHint(parsed.hint, rowLabels))) {
    parts.push(`hint="${parsed.hint}"`);
  }
  if (parsed.tail) {
    parts.push(parsed.tail);
  }
  return parts.join(' ');
}

export function foldHomogeneousSiblingRuns(lines, options = {}) {
  const list = Array.isArray(lines)
    ? lines
    : (Array.isArray(lines?.allLines) ? lines.allLines : (Array.isArray(lines?.lines) ? lines.lines : []));
  const minRunLength = Math.max(2, Math.trunc(Number(options.minRunLength) || HOMOGENEOUS_FOLD_DEFAULT_MIN_RUN));
  const minLeafRunLength = Math.max(minRunLength, Math.trunc(Number(options.minLeafRunLength) || HOMOGENEOUS_FOLD_DEFAULT_MIN_LEAF_RUN));
  if (options.foldHomogeneousSiblings === false || list.length < minRunLength) {
    return {
      lines: list,
      foldedRuns: [],
      foldedRunCount: 0,
      foldedItemCount: 0,
      omittedRowCount: 0,
      omittedSourceLineCount: 0,
      changed: false,
    };
  }

  const n = list.length;
  const compact = options.compact !== false;
  const parsedFocus = typeof options.focusQuery === 'string'
    ? parseFocusQuery(options.focusQuery)
    : (options.focusQuery && typeof options.focusQuery === 'object' && Array.isArray(options.focusQuery.primaryTerms)
        ? options.focusQuery
        : null);
  const focusFoldThreshold = Math.max(2, Math.trunc(Number(options.focusFoldThreshold) || HOMOGENEOUS_FOLD_FOCUS_THRESHOLD));
  const headCount = Math.max(1, Math.trunc(Number(options.headCount) || HOMOGENEOUS_FOLD_FOCUS_HEAD));
  const tailCount = Math.max(1, Math.trunc(Number(options.tailCount) || HOMOGENEOUS_FOLD_FOCUS_TAIL));

  // Precompute depths, sparse-top-level-text ID preservation, roles, render-ID flags, and forbidden prefix sum in O(N).
  const depths = new Int32Array(n);
  const roles = new Array(n);
  const showIds = new Uint8Array(n);
  const forbiddenPrefix = new Int32Array(n + 1);

  let topLevelTextCount = 0;
  let hasInteractive = false;
  if (compact) {
    for (let i = 0; i < n; i++) {
      const line = list[i];
      if (!line || line.omittedPlaceholder === true) continue;
      const d = Math.max(0, Number.isInteger(line.depth) ? line.depth : 0);
      if (d === 0 && isBareStaticTextLine(line)) topLevelTextCount++;
      if (!hasInteractive && shouldRenderOutlineId(line)) hasInteractive = true;
    }
  }
  const preserveSparseTopText = compact && hasInteractive && topLevelTextCount > 0 && topLevelTextCount <= SPARSE_TOP_LEVEL_TEXT_ID_CAP;

  for (let i = 0; i < n; i++) {
    const line = list[i];
    const d = Math.max(0, Number.isInteger(line?.depth) ? line.depth : 0);
    depths[i] = d;
    const rawRole = inferRoleFromLine(line ?? {});
    const canonRole = ROLE_NAMES[rawRole] ?? rawRole;
    roles[i] = canonRole;

    let keepId = false;
    if (!compact) {
      keepId = Boolean(line?.id);
    } else if (shouldRenderOutlineId(line)) {
      keepId = true;
    } else if (preserveSparseTopText && Boolean(line?.id) && d === 0 && isBareStaticTextLine(line)) {
      const contentLen = typeof line.plain === 'string'
        ? squash(line.plain).length
        : String(line.text ?? '').replace(/^text\s+"(.*)"$/, '$1').length;
      keepId = contentLen > 0 && contentLen <= SPARSE_TOP_LEVEL_TEXT_MAX_LEN;
    }
    showIds[i] = keepId ? 1 : 0;

    const rawText = String(line?.text ?? '');
    const isForbidden = !line
      || line.omittedPlaceholder === true
      || line.unchangedLandmarkFolded === true
      || line.homogeneousHeader === true
      || line.homogeneousRow === true
      || line.inPaginationNav === true
      || line.paginationNav === true
      || line.modal === true
      || line.blockingOverlay === true
      || HOMOGENEOUS_FORBIDDEN_ROLES.has(rawRole)
      || HOMOGENEOUS_FORBIDDEN_ROLES.has(canonRole)
      || rawText.startsWith('pre "');
    forbiddenPrefix[i + 1] = forbiddenPrefix[i] + (isForbidden ? 1 : 0);
  }

  // Compute subtreeEnd[i] in strictly O(N) using a monotonic stack.
  const subtreeEnd = new Int32Array(n);
  const stack = [];
  for (let i = 0; i < n; i++) {
    const d = depths[i];
    while (stack.length > 0 && depths[stack[stack.length - 1]] >= d) {
      subtreeEnd[stack.pop()] = i - 1;
    }
    stack.push(i);
  }
  while (stack.length > 0) {
    subtreeEnd[stack.pop()] = n - 1;
  }

  // Lazy parse cache so non-candidate nodes don't pay parse cost unless needed.
  const parsedCache = new Array(n);
  const getParsed = idx => {
    let p = parsedCache[idx];
    if (p === undefined) {
      p = parseOutlineLineForFold(list[idx]);
      parsedCache[idx] = p;
    }
    return p;
  };

  const computeSubtreeSkeleton = (rootIdx, endIdx, previous) => {
    const size = endIdx - rootIdx + 1;
    if (size <= 0 || size > HOMOGENEOUS_FOLD_MAX_SUBTREE_NODES) return '';
    if (forbiddenPrefix[endIdx + 1] - forbiddenPrefix[rootIdx] > 0) return '';
    if (size === 1) {
      const ln = list[rootIdx];
      const txt = String(ln?.text ?? '');
      if (
        ln?.axLabelDiverged === true
        || ln?.destinationSpoof === true
        || txt.includes(AX_DIVERGENCE_TAG)
        || txt.includes('(!url-mismatch')
      ) {
        return '';
      }
    }
    const baseDepth = depths[rootIdx];
    // Compare the same four fields as the serialized key. Adjacent repeating
    // rows need only one skeleton, including when they have different labels.
    if (previous?.skel && previous.end - previous.start + 1 === size) {
      const first = previous.start;
      let k = 0;
      for (; k < size; k++) {
        const a = first + k, b = rootIdx + k;
        if (depths[a] - depths[first] !== depths[b] - baseDepth || roles[a] !== roles[b]
          || showIds[a] !== showIds[b] || getParsed(a).hasLabel !== getParsed(b).hasLabel) break;
      }
      if (k === size) return previous.skel;
    }
    let skel = '';
    for (let k = rootIdx; k <= endIdx; k++) {
      const p = getParsed(k);
      if (k > rootIdx) skel += '|';
      skel += `${depths[k] - baseDepth}:${roles[k]}:${showIds[k]}:${p.hasLabel ? 1 : 0}`;
    }
    return skel;
  };

  const outLines = [];
  const foldedRuns = [];
  const headerKeyOcc = new Map();
  let foldedItemCount = 0;
  let omittedRowCount = 0;
  let omittedSourceLineCount = 0;

  const emitFoldedRun = (itemStarts, subtreeSize, skelStr, parentKey) => {
    const runCount = itemStarts.length;
    const baseDepth = depths[itemStarts[0]];
    const skelHash = fnv1a32Hex(skelStr);
    const headerBase = `${parentKey}:${skelHash}`;
    const hOcc = headerKeyOcc.get(headerBase) ?? 0;
    headerKeyOcc.set(headerBase, hOcc + 1);
    const headerKey = `~repeat:${headerBase}${hOcc > 0 ? `#${hOcc}` : ''}`;

    // Determine active slots (offsets 0..subtreeSize-1) & hoistable constant interactive labels.
    const activeOffsets = [];
    const hoistedLabels = new Map(); // offset -> constant label string
    for (let off = 0; off < subtreeSize; off++) {
      let anyId = false;
      let anyContent = false;
      let firstLabel = null;
      let allSameNonEmptyLabel = true;
      for (let m = 0; m < runCount; m++) {
        const idx = itemStarts[m] + off;
        if (showIds[idx]) anyId = true;
        const p = getParsed(idx);
        if (p.hasContent) anyContent = true;
        if (allSameNonEmptyLabel) {
          if (!p.label) {
            allSameNonEmptyLabel = false;
          } else if (firstLabel === null) {
            firstLabel = p.label;
          } else if (p.label !== firstLabel) {
            allSameNonEmptyLabel = false;
          }
        }
      }
      if (!anyId && !anyContent) continue;
      activeOffsets.push(off);
      // Hoist invariant constant label on ID-bearing interactive slots (e.g. button "Details", checkbox "Select").
      if (anyId && allSameNonEmptyLabel && firstLabel && firstLabel.length <= 40 && !firstLabel.includes('"')) {
        hoistedLabels.set(off, firstLabel);
      }
    }

    // Build compact template header `@repeat(N): ...`
    const rootRole = roles[itemStarts[0]];
    const rootIsActiveSlot = activeOffsets.length > 0 && activeOffsets[0] === 0;
    const headerSlots = [];
    for (let s = 0; s < activeOffsets.length; s++) {
      const off = activeOffsets[s];
      const sampleIdx = itemStarts[0] + off;
      const r = roles[sampleIdx];
      const hasId = showIds[sampleIdx] === 1;
      const hoisted = hoistedLabels.get(off);
      if (hasId) {
        headerSlots.push(hoisted ? `[${r} "${hoisted}"]` : `[${r}]`);
      } else {
        headerSlots.push(r);
      }
    }
    const templateSpec = !rootIsActiveSlot && headerSlots.length > 0
      ? `${rootRole} -> ${headerSlots.join('|')}`
      : (headerSlots.length > 0 ? headerSlots.join('|') : rootRole);
    const headerText = `@repeat(${runCount}): ${templateSpec}`;

    outLines.push({
      key: headerKey,
      id: '',
      depth: baseDepth,
      role: 'HomogeneousRepeatHeader',
      text: headerText,
      homogeneousHeader: true,
      homogeneousCount: runCount,
      skeletonHash: skelHash,
    });

    // Optional focusQuery middle-row folding when run > focusFoldThreshold (default 12):
    // preserve Head (5) + Tail (2) + focused/selected + all focusQuery-matching items.
    let keepMask = null;
    let runOmittedRows = 0;
    if (parsedFocus && runCount > focusFoldThreshold) {
      keepMask = new Uint8Array(runCount);
      for (let m = 0; m < runCount; m++) {
        if (m < headCount || m >= runCount - tailCount) {
          keepMask[m] = 1;
          continue;
        }
        const rootIdx = itemStarts[m];
        let pinned = false;
        let combined = '';
        for (let off = 0; off < subtreeSize; off++) {
          const idx = rootIdx + off;
          const p = getParsed(idx);
          if (isPinnedInFocusFold(list[idx], p.tail)) {
            pinned = true;
            break;
          }
          if (p.label) combined += (combined ? ' ' : '') + p.label;
          if (p.value) combined += (combined ? ' ' : '') + p.value;
          if (p.hint) combined += (combined ? ' ' : '') + p.hint;
          const stateTokens = extractVisibleStateFocusTokens(p.tail);
          if (stateTokens) combined += (combined ? ' ' : '') + stateTokens;
          const ln = list[idx];
          if (ln?.checked === true && !stateTokens.includes('checked')) combined += (combined ? ' ' : '') + 'checked';
          if (ln?.disabled === true && !stateTokens.includes('disabled')) combined += (combined ? ' ' : '') + 'disabled';
          if (ln?.expanded === true && !stateTokens.includes('expanded')) combined += (combined ? ' ' : '') + 'expanded';
        }
        if (pinned || matchesHomogeneousFocusQuery(combined, parsedFocus)) {
          keepMask[m] = 1;
        }
      }
    }

    const rowDepth = baseDepth + 1;
    const isLeafRun = subtreeSize === 1;

    const formatItemRow = m => {
      const rootIdx = itemStarts[m];
      if (isLeafRun) {
        const p = getParsed(rootIdx);
        const idStr = showIds[rootIdx] ? String(list[rootIdx].id ?? '') : '';
        return formatFoldedSlotToken(idStr, p, { hoistLabel: hoistedLabels.has(0) });
      }
      const rowLabels = { raw: [], folded: null };
      for (let s = 0; s < activeOffsets.length; s++) {
        const off = activeOffsets[s];
        const p = getParsed(rootIdx + off);
        if (p.label && !hoistedLabels.has(off)) rowLabels.raw.push(p.label);
      }
      const cols = [];
      for (let s = 0; s < activeOffsets.length; s++) {
        const off = activeOffsets[s];
        const idx = rootIdx + off;
        const p = getParsed(idx);
        const idStr = showIds[idx] ? String(list[idx].id ?? '') : '';
        cols.push(formatFoldedSlotToken(idStr, p, {
          hoistLabel: hoistedLabels.has(off),
          rowLabels,
        }));
      }
      return cols.join('|');
    };

    const emitLeafChunk = chunkIndices => {
      if (chunkIndices.length === 0) return;
      let curTokens = [];
      let curLen = 0;
      let firstKey = '';
      const flushChunk = () => {
        if (curTokens.length === 0) return;
        outLines.push({
          key: firstKey,
          id: '',
          depth: rowDepth,
          role: 'HomogeneousRepeatRow',
          text: curTokens.join('|'),
          homogeneousRow: true,
        });
        curTokens = [];
        curLen = 0;
        firstKey = '';
      };
      for (let c = 0; c < chunkIndices.length; c++) {
        const m = chunkIndices[c];
        const rootIdx = itemStarts[m];
        const p = getParsed(rootIdx);
        const pinned = isPinnedInFocusFold(list[rootIdx], p.tail);
        const tok = formatItemRow(m);
        if (pinned) {
          flushChunk();
          outLines.push({
            key: list[rootIdx]?.key || `${headerKey}:row:${m}`,
            id: '',
            depth: rowDepth,
            role: 'HomogeneousRepeatRow',
            text: tok,
            homogeneousRow: true,
            ...(list[rootIdx]?.focused ? { focused: true } : {}),
            ...(list[rootIdx]?.selected ? { selected: true } : {}),
          });
          continue;
        }
        const addedLen = curTokens.length === 0 ? tok.length : curLen + 1 + tok.length;
        if (curTokens.length > 0 && (curTokens.length >= HOMOGENEOUS_FOLD_LEAF_PACK_MAX_ITEMS || addedLen > HOMOGENEOUS_FOLD_LEAF_PACK_MAX_CHARS)) {
          flushChunk();
        }
        if (curTokens.length === 0) {
          firstKey = list[rootIdx]?.key || `${headerKey}:row:${m}`;
        }
        curTokens.push(tok);
        curLen = curTokens.length === 1 ? tok.length : curLen + 1 + tok.length;
      }
      flushChunk();
    };

    let m = 0;
    while (m < runCount) {
      if (keepMask && !keepMask[m]) {
        const gapStart = m;
        while (m < runCount && !keepMask[m]) m++;
        const gapCount = m - gapStart;
        runOmittedRows += gapCount;
        omittedRowCount += gapCount;
        omittedSourceLineCount += gapCount * subtreeSize;
        const firstOmitKey = list[itemStarts[gapStart]]?.key || String(gapStart);
        const lastOmitKey = list[itemStarts[m - 1]]?.key || String(m - 1);
        outLines.push({
          key: `~repeat-omitted:${skelHash}:${firstOmitKey}:${lastOmitKey}:${gapCount}`,
          id: '',
          depth: rowDepth,
          role: 'OmittedPlaceholder',
          text: `... (${gapCount} ${gapCount === 1 ? 'row' : 'rows'} omitted)`,
          omittedPlaceholder: true,
          homogeneousOmitted: true,
          omittedCount: gapCount,
        });
        continue;
      }

      if (isLeafRun) {
        const keptChunk = [];
        while (m < runCount && (!keepMask || keepMask[m])) {
          keptChunk.push(m);
          m++;
        }
        emitLeafChunk(keptChunk);
      } else {
        const rootIdx = itemStarts[m];
        const rowText = formatItemRow(m);
        outLines.push({
          key: list[rootIdx]?.key || `${headerKey}:row:${m}`,
          id: '',
          depth: rowDepth,
          role: 'HomogeneousRepeatRow',
          text: rowText,
          homogeneousRow: true,
        });
        m++;
      }
    }

    foldedItemCount += runCount;
    foldedRuns.push({
      count: runCount,
      depth: baseDepth,
      skeletonHash: skelHash,
      template: templateSpec,
      omittedRows: runOmittedRows,
    });
  };

  const processSpan = (spanStart, spanEnd, parentKey, parentRole = '') => {
    // Collect direct sibling entries within [spanStart .. spanEnd].
    const siblings = [];
    let cur = spanStart;
    while (cur <= spanEnd) {
      const end = Math.min(subtreeEnd[cur], spanEnd);
      siblings.push({ start: cur, end, depth: depths[cur], skel: computeSubtreeSkeleton(cur, end, siblings[siblings.length - 1]) });
      cur = end + 1;
    }

    let i = 0;
    while (i < siblings.length) {
      const first = siblings[i];
      const isRowCellCols = parentRole === 'row' && TABLE_CELL_ROLES.has(roles[first.start]);
      if (first.skel && !isRowCellCols) {
        let j = i + 1;
        while (
          j < siblings.length
          && siblings[j].depth === first.depth
          && siblings[j].skel === first.skel
          && (siblings[j].end - siblings[j].start) === (first.end - first.start)
        ) {
          j++;
        }
        const runLen = j - i;
        const subtreeSize = first.end - first.start + 1;
        const requiredRunLen = subtreeSize === 1 ? minLeafRunLength : minRunLength;
        if (runLen >= requiredRunLen) {
          const itemStarts = new Array(runLen);
          for (let k = 0; k < runLen; k++) itemStarts[k] = siblings[i + k].start;
          emitFoldedRun(itemStarts, subtreeSize, first.skel, parentKey);
          i = j;
          continue;
        }
      }
      // Not part of a folded run: emit node itself and recurse into its children if any.
      const nodeLineObj = list[first.start];
      outLines.push(nodeLineObj);
      if (first.end > first.start) {
        processSpan(first.start + 1, first.end, nodeLineObj?.key || String(first.start), roles[first.start]);
      }
      i++;
    }
  };

  processSpan(0, n - 1, 'root', '');

  return {
    lines: foldedRuns.length > 0 ? outLines : list,
    foldedRuns,
    foldedRunCount: foldedRuns.length,
    foldedItemCount,
    omittedRowCount,
    omittedSourceLineCount,
    changed: foldedRuns.length > 0,
  };
}

export function renderOutline(lines, { compact = true, totalTopLevelTextCount = undefined, hasInteractive = undefined, foldHomogeneousSiblings = false, focusQuery = '' } = {}) {
  const indentUnit = compact ? ' ' : '  ';
  const rawList = lines ?? [];
  const list = foldHomogeneousSiblings === true
    ? foldHomogeneousSiblingRuns(rawList, { compact, focusQuery }).lines
    : rawList;
  let preserveSparseTopLevelShortText = false;
  if (compact) {
    const ctx = (totalTopLevelTextCount === undefined || hasInteractive === undefined)
      ? summarizeOutlineIdContext(list)
      : null;
    const effTopTextCount = totalTopLevelTextCount !== undefined ? totalTopLevelTextCount : ctx.topLevelTextCount;
    const effHasInteractive = hasInteractive !== undefined ? hasInteractive : ctx.hasInteractive;
    preserveSparseTopLevelShortText = effHasInteractive && effTopTextCount > 0 && effTopTextCount <= SPARSE_TOP_LEVEL_TEXT_ID_CAP;
  }
  return list
    .map(line => {
      const indent = indentUnit.repeat(Math.max(0, line.depth ?? 0));
      let showId;
      if (!compact) {
        showId = Boolean(line?.id);
      } else if (shouldRenderOutlineId(line)) {
        showId = true;
      } else if (
        preserveSparseTopLevelShortText
        && Boolean(line?.id)
        && (line?.depth ?? 0) === 0
        && isBareStaticTextLine(line)
      ) {
        const contentLen = typeof line.plain === 'string'
          ? squash(line.plain).length
          : String(line.text ?? '').replace(/^text\s+"(.*)"$/, '$1').length;
        showId = contentLen > 0 && contentLen <= SPARSE_TOP_LEVEL_TEXT_MAX_LEN;
      } else {
        showId = false;
      }
      return `${indent}${showId ? `[${line.id}] ` : ''}${line.text}`;
    })
    .join('\n');
}

export function diffOutlineLines(prevLines, nextLines) {
  const prevMap = new Map((prevLines ?? []).map(line => [line.key, line]));
  const seen = new Set();
  const added = [];
  const changed = [];
  const removed = [];
  for (const line of nextLines ?? []) {
    seen.add(line.key);
    const before = prevMap.get(line.key);
    if (!before) added.push(line);
    else if (before.text !== line.text) changed.push(line);
  }
  for (const [key, line] of prevMap) {
    if (!seen.has(key)) removed.push(line);
  }
  return { added, changed, removed };
}

function inferRoleFromLine(line) {
  if (typeof line.role === 'string' && line.role) return line.role;
  const firstToken = String(line.text ?? '').trim().split(/\s+/, 1)[0];
  return firstToken || 'StaticText';
}

function hasNonEmptyLineContent(item) {
  if (!item) return false;
  if (typeof item.plain === 'string') {
    const plainText = squash(item.plain);
    if (plainText && !isIconFontOnlyName(plainText)) return true;
  }
  const raw = String(item.text ?? '').trim();
  if (!raw) return false;
  const spaceIdx = raw.indexOf(' ');
  if (spaceIdx === -1) return false;
  const rest = raw
    .slice(spaceIdx + 1)
    .replace(/(?:^|\s+)\([^()]+\)$/, '')
    .replace(/\b(?:value|hint)="[^"]*"/g, '')
    .replace(/^""$/, '')
    .trim();
  if (!rest) return false;
  const unquoted = rest.replace(/^"(.*)"$/, '$1').trim();
  return Boolean(unquoted && !isIconFontOnlyName(unquoted));
}

function enrichOutlineLines(rawLines) {
  const enriched = [];
  const depthStack = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const depth = Math.max(0, Number.isInteger(line.depth) ? line.depth : 0);
    while (depthStack.length && depthStack.at(-1).depth >= depth) depthStack.pop();
    const inferredParent = depthStack.length ? depthStack.at(-1).index : -1;
    const parentIndex = Number.isInteger(line.parentIndex) ? line.parentIndex : inferredParent;
    const role = inferRoleFromLine(line);
    const parentInChrome = parentIndex >= 0 && enriched[parentIndex]?.inChromeLandmark === true;
    const parentInPaginationNav = parentIndex >= 0 && enriched[parentIndex]?.inPaginationNav === true;
    const parentInComplementary = parentIndex >= 0 && enriched[parentIndex]?.inComplementary === true;
    const parentInMain = parentIndex >= 0 && enriched[parentIndex]?.inMain === true;
    const parentInDialog = parentIndex >= 0 && enriched[parentIndex]?.inDialog === true;
    const isPaginationNav = (role === 'navigation' || role === 'nav') && (
      line.paginationNav === true
      || isPaginationNavLabel(extractQuotedLabelFromText(line.text))
    );
    const inPaginationNav = isPaginationNav || (parentInPaginationNav && !CHROME_LANDMARK_ROLES.has(role));
    const inChromeLandmark = isPaginationNav
      ? false
      : (typeof line.inChromeLandmark === 'boolean'
          ? line.inChromeLandmark
          : (parentInPaginationNav && !CHROME_LANDMARK_ROLES.has(role)
              ? false
              : (parentInChrome || CHROME_LANDMARK_ROLES.has(role))));
    const inComplementary = typeof line.inComplementary === 'boolean'
      ? line.inComplementary
      : (parentInComplementary || role === 'complementary');
    const inMain = typeof line.inMain === 'boolean'
      ? line.inMain
      : (parentInMain || role === 'main');
    const isNonStatusPriorityRole = PRIORITY_DIALOG_ROLES.has(role) && role !== 'status';
    const inDialog = role === 'status'
      ? (line.portalPanel === true || parentInDialog)
      : (line.inDialog === true || line.portalPanel === true || parentInDialog || isNonStatusPriorityRole);
    const focused = line.focused === true || /\bfocused\b/.test(String(line.text ?? ''));
    const expanded = line.expanded === true || /\bexpanded\b/.test(String(line.text ?? ''));
    const clickable = line.clickable === true || line.clickableNode === true || line.hasEventListener === true;
    const current = typeof line.current === 'string' && line.current
      ? line.current
      : extractCurrentFromLineText(line.text);
    const actionable = typeof line.actionable === 'boolean'
      ? line.actionable
      : BROWSER_ACTIONABLE_ROLES.has(role);
    const landmark = typeof line.landmark === 'boolean'
      ? line.landmark
      : (BROWSER_ANCHOR_ROLES.has(role) || line.portalPanel === true || line.scrollable === true);
    const rawLevel = Number(line.level ?? line.ariaLevel ?? line.headingLevel);
    const level = Number.isInteger(rawLevel) && rawLevel > 0 ? rawLevel : undefined;

    const item = {
      ...line,
      index: i,
      depth,
      role,
      parentIndex,
      actionable,
      landmark,
      inChromeLandmark,
      inComplementary,
      inMain,
      inDialog,
      focused,
      expanded,
      ...(clickable ? { clickable: true } : {}),
      ...(current ? { current } : {}),
      ...(isPaginationNav ? { paginationNav: true } : {}),
      ...(inPaginationNav ? { inPaginationNav: true } : {}),
      ...(level !== undefined ? { level } : {}),
    };
    enriched.push(item);
    depthStack.push({ depth, index: i });
  }

  // Propagate aria-controls / controlsIds from expanded popup triggers so Portal panels
  // mounted at the end of <body> inherit P0 dialog/portal priority across their entire subtree.
  const portalTargetRefs = new Set();
  for (const item of enriched) {
    if (!item.expanded && !item.focused) continue;
    const refs = Array.isArray(item.controlsIds)
      ? item.controlsIds
      : (Array.isArray(item.ariaControls)
          ? item.ariaControls
          : (typeof item.ariaControls === 'string' ? item.ariaControls.trim().split(/\s+/) : []));
    for (const r of refs) {
      if (r) portalTargetRefs.add(String(r));
    }
  }
  if (portalTargetRefs.size > 0) {
    const promoted = new Set();
    for (const item of enriched) {
      if (
        (item.id && portalTargetRefs.has(String(item.id))) ||
        (item.domId && portalTargetRefs.has(String(item.domId))) ||
        (item.key && portalTargetRefs.has(String(item.key)))
      ) {
        promoted.add(item.index);
        item.inDialog = true;
        item.portalPanel = true;
        item.landmark = true;
      } else if (item.parentIndex >= 0 && promoted.has(item.parentIndex)) {
        promoted.add(item.index);
        item.inDialog = true;
        item.portalPanel = true;
      }
    }
  }

  // Only promote status live-region nodes into P0 dialog priority when they carry actual text/content;
  // empty status stubs stay demoted so they never steal tight P0 budget.
  const kidsMap = new Map();
  for (const item of enriched) {
    if (item.parentIndex >= 0) {
      let list = kidsMap.get(item.parentIndex);
      if (!list) {
        list = [];
        kidsMap.set(item.parentIndex, list);
      }
      list.push(item.index);
    }
  }
  const subtreeHasContent = rootIdx => {
    const stack = [...(kidsMap.get(rootIdx) ?? [])];
    while (stack.length > 0) {
      const idx = stack.pop();
      const node = enriched[idx];
      if (!node) continue;
      if (hasNonEmptyLineContent(node) || node.actionable) return true;
      const kids = kidsMap.get(idx);
      if (kids) {
        for (let k = 0; k < kids.length; k++) stack.push(kids[k]);
      }
    }
    return false;
  };
  for (const item of enriched) {
    if (item.role !== 'status' || item.inDialog) continue;
    if (hasNonEmptyLineContent(item) || subtreeHasContent(item.index)) {
      const stack = [item.index];
      while (stack.length > 0) {
        const idx = stack.pop();
        const node = enriched[idx];
        if (!node || node.inDialog) continue;
        node.inDialog = true;
        const kids = kidsMap.get(idx);
        if (kids) {
          for (let k = 0; k < kids.length; k++) stack.push(kids[k]);
        }
      }
    } else {
      item.emptyStatus = true;
    }
  }

  // Exempt structural pagination <nav> subtrees (page numbers + Next/Prev) even when raw lines
  // were passed directly without buildOutline metadata.
  const structEntries = enriched.some(it => (it.role === 'navigation' || it.role === 'nav') && !it.paginationNav)
    ? entriesFromStructuredLines(enriched)
    : null;
  if (structEntries) {
    for (let i = 0; i < enriched.length; i++) {
      const item = enriched[i];
      if ((item.role !== 'navigation' && item.role !== 'nav') || item.paginationNav) continue;
      let endIdx = i;
      for (let j = i + 1; j < enriched.length; j++) {
        if (enriched[j].depth > item.depth) endIdx = j;
        else break;
      }
      if (endIdx > i && isPaginationBlockEntries(structEntries, i, endIdx)) {
        item.paginationNav = true;
        item.inPaginationNav = true;
        item.inChromeLandmark = false;
        for (let j = i + 1; j <= endIdx; j++) {
          enriched[j].inPaginationNav = true;
          enriched[j].inChromeLandmark = false;
        }
      }
    }
  }

  return enriched;
}

function matchesLineBackendOrNode(item, idSet) {
  if (!item || !(idSet instanceof Set) || idSet.size === 0) return false;
  const bId = item.backendDOMNodeId !== undefined ? item.backendDOMNodeId : item[BACKEND_NODE_ID_SYM];
  if (bId !== undefined && bId !== null && matchesHiddenBackend(bId, idSet)) return true;
  if (item.nodeId !== undefined && item.nodeId !== null) {
    if (idSet.has(item.nodeId) || idSet.has(String(item.nodeId))) return true;
  }
  if (item.id) {
    if (idSet.has(item.id) || idSet.has(String(item.id))) return true;
    if (bId === undefined || bId === null) {
      const idStr = String(item.id);
      const colon = idStr.lastIndexOf(':');
      if (colon >= 0) {
        const tail = idStr.slice(colon + 1);
        if (/^\d+$/.test(tail) && (idSet.has(Number(tail)) || idSet.has(tail))) return true;
      }
    }
  }
  return false;
}

function lookupLineOverlayMeta(item, overlayConfig) {
  if (!item || !overlayConfig) return null;
  const map = overlayConfig.overlayMetaById;
  if (map instanceof Map && map.size > 0) {
    const bId = item.backendDOMNodeId !== undefined ? item.backendDOMNodeId : item[BACKEND_NODE_ID_SYM];
    if (bId !== undefined && bId !== null) {
      for (const k of backendRefKeys(bId)) {
        if (map.has(k)) return map.get(k);
      }
    }
    if (item.nodeId !== undefined && item.nodeId !== null) {
      if (map.has(item.nodeId)) return map.get(item.nodeId);
      if (map.has(String(item.nodeId))) return map.get(String(item.nodeId));
    }
    if (item.id) {
      if (map.has(item.id)) return map.get(item.id);
      if (bId === undefined || bId === null) {
        const idStr = String(item.id);
        const colon = idStr.lastIndexOf(':');
        if (colon >= 0) {
          const tail = idStr.slice(colon + 1);
          if (/^\d+$/.test(tail)) {
            if (map.has(Number(tail))) return map.get(Number(tail));
            if (map.has(tail)) return map.get(tail);
          }
        }
      }
    }
  }
  return overlayConfig.defaultMeta ?? null;
}

function detectActiveModalState(enriched, childrenByParent, overlayConfig = null) {
  if (!Array.isArray(enriched) || enriched.length === 0) return null;

  const ariaModalRoots = [];
  const blockingOverlayRoots = [];
  const subtreeHasInteractiveOrFocus = rootIdx => {
    const stack = [...(childrenByParent.get(rootIdx) ?? [])];
    while (stack.length > 0) {
      const idx = stack.pop();
      const item = enriched[idx];
      if (!item) continue;
      if (item.actionable || item.clickable === true || item.focused || item.focusable === true) return true;
      const kids = childrenByParent.get(idx);
      if (kids) {
        for (let i = 0; i < kids.length; i++) stack.push(kids[i]);
      }
    }
    return false;
  };

  // Collect all [inert] background indices (from buildOutline item.inert or inertRootBackendNodeIds).
  const inertSet = new Set();
  const markInertSubtree = rootIdx => {
    const stack = [rootIdx];
    while (stack.length > 0) {
      const idx = stack.pop();
      if (inertSet.has(idx)) continue;
      inertSet.add(idx);
      const kids = childrenByParent.get(idx);
      if (kids) {
        for (let i = 0; i < kids.length; i++) stack.push(kids[i]);
      }
    }
  };
  for (const item of enriched) {
    if (item.inert === true || (overlayConfig?.inertIdSet && matchesLineBackendOrNode(item, overlayConfig.inertIdSet))) {
      markInertSubtree(item.index);
    }
  }

  for (const item of enriched) {
    const isAriaDialog = MODAL_DIALOG_ROLES.has(item.role) && item.modal !== false;
    if (isAriaDialog) {
      const explicitModal = item.modal === true
        || item.role === 'alertdialog'
        || /(?:^|[\s,(])modal(?:[\s,)]|$)/i.test(String(item.text ?? ''));
      if (explicitModal || subtreeHasInteractiveOrFocus(item.index)) {
        ariaModalRoots.push(item.index);
      }
    }

    const matchedOverlaySet = Boolean(overlayConfig?.overlayIdSet && matchesLineBackendOrNode(item, overlayConfig.overlayIdSet));
    const isMarkedBlockingOverlay = item.blockingOverlay === true
      || matchedOverlaySet
      || /\bblocking overlay\b/i.test(String(item.text ?? ''));
    if (isMarkedBlockingOverlay) {
      const meta = matchedOverlaySet || item.blockingOverlay === true
        ? lookupLineOverlayMeta(item, overlayConfig)
        : null;
      const kind = String(item.blockingOverlayKind || meta?.kind || meta?.type || '').trim().toLowerCase();
      const isExplicitDialogModal = kind === 'dialog:modal' || kind === 'dialog_modal' || kind === 'modal_dialog';
      const explicitlyNonInteractive = meta?.hasInteractive === false || meta?.interactiveCount === 0;
      const explicitlyInteractive = meta?.hasInteractive === true
        || (Number.isFinite(Number(meta?.interactiveCount)) && Number(meta.interactiveCount) > 0);
      const hasInteractive = item.actionable
        || item.clickable === true
        || item.focused
        || item.focusable === true
        || subtreeHasInteractiveOrFocus(item.index);
      if (isExplicitDialogModal || (!explicitlyNonInteractive && (explicitlyInteractive || hasInteractive))) {
        blockingOverlayRoots.push(item.index);
      }
    }
  }

  const modalRoots = [...new Set([...ariaModalRoots, ...blockingOverlayRoots])];

  // Pure [inert] background folding (e.g. <div id="app" inert> behind a non-ARIA foreground overlay
  // when blockingOverlayBackendNodeIds was not explicitly supplied).
  if (modalRoots.length === 0) {
    if (inertSet.size < 3) return null;
    // CRITICAL SAFETY GUARD (matching browser-outline.mjs:3238-3242):
    // NEVER fold when keyboard focus lies inside the inert background (outside the active overlay).
    for (const idx of inertSet) {
      if (enriched[idx]?.focused) return null;
    }
    const activeSet = new Set();
    let hasNonInertInteractive = false;
    for (const item of enriched) {
      if (inertSet.has(item.index)) continue;
      activeSet.add(item.index);
      if (item.actionable || item.clickable === true || item.focused || item.focusable === true) {
        hasNonInertInteractive = true;
      }
    }
    if (!hasNonInertInteractive) return null;

    // Identify top-level non-inert container root(s) so they get tagged `(blocking overlay)`.
    const inferredOverlayRoots = [];
    for (const item of enriched) {
      if (inertSet.has(item.index)) continue;
      const isTopLevelNonInert = item.parentIndex < 0 || inertSet.has(item.parentIndex);
      if (
        isTopLevelNonInert
        && NON_INERT_OVERLAY_CONTAINER_ROLES.has(item.role)
        && (item.actionable || item.clickable === true || item.focused || subtreeHasInteractiveOrFocus(item.index))
      ) {
        inferredOverlayRoots.push(item.index);
      }
    }
    for (const idx of [...activeSet]) {
      let cur = enriched[idx];
      while (cur && cur.parentIndex >= 0) {
        activeSet.add(cur.parentIndex);
        cur = enriched[cur.parentIndex];
      }
    }
    const omittedBackgroundLines = enriched.length - activeSet.size;
    if (omittedBackgroundLines < 3) return null;
    return {
      modalRoots: inferredOverlayRoots,
      blockingOverlayRoots: inferredOverlayRoots,
      activeSet,
      omittedBackgroundLines,
      blockingOverlayDetected: true,
      inertRootFolded: true,
    };
  }

  const activeSet = new Set();
  const addSubtree = rootIdx => {
    const stack = [rootIdx];
    while (stack.length > 0) {
      const idx = stack.pop();
      if (activeSet.has(idx)) continue;
      activeSet.add(idx);
      const kids = childrenByParent.get(idx);
      if (kids) {
        for (let i = 0; i < kids.length; i++) stack.push(kids[i]);
      }
    }
  };
  for (const rootIdx of modalRoots) addSubtree(rootIdx);

  // If keyboard focus sits outside all active modal dialogs/overlays (and outside any portal/dialog),
  // treat the dialog/overlay as non-blocking rather than folding the focused background.
  for (const item of enriched) {
    if (item.focused && !activeSet.has(item.index) && (!item.inDialog || inertSet.has(item.index))) {
      return null;
    }
  }

  // Also keep active Portal / alert / status overlays (e.g. dropdown opened inside modal)
  // and preserve ancestor chains for valid indentation structure.
  for (const item of enriched) {
    if ((item.inDialog && !inertSet.has(item.index)) || item.focused) activeSet.add(item.index);
  }
  for (const idx of [...activeSet]) {
    let cur = enriched[idx];
    while (cur && cur.parentIndex >= 0) {
      activeSet.add(cur.parentIndex);
      cur = enriched[cur.parentIndex];
    }
  }

  const omittedBackgroundLines = enriched.length - activeSet.size;
  if (omittedBackgroundLines < 3) return null;
  return {
    modalRoots,
    blockingOverlayRoots,
    activeSet,
    omittedBackgroundLines,
    blockingOverlayDetected: blockingOverlayRoots.length > 0,
    inertRootFolded: inertSet.size > 0,
  };
}

function collapseOmittedRuns(allLines, keptIndexSet, { backgroundBehindModal = false } = {}) {
  const sorted = [...keptIndexSet].sort((a, b) => a - b);
  const out = [];
  let prev = -1;
  const makePlaceholder = (start, end, depth) => {
    const gap = end - start + 1;
    return {
      key: backgroundBehindModal ? `~modal-bg:${start}:${end}` : `~omitted:${start}:${end}`,
      id: '',
      depth,
      text: backgroundBehindModal
        ? `... (${gap} background lines behind modal dialog omitted)`
        : `... (${gap} lines omitted)`,
      omittedPlaceholder: true,
      ...(backgroundBehindModal ? { modalBackgroundOmitted: true } : {}),
    };
  };
  const minGap = backgroundBehindModal ? 1 : 3;
  for (const idx of sorted) {
    const gap = idx - prev - 1;
    if (gap >= minGap) {
      const refDepth = Math.max(0, Math.min(allLines[idx]?.depth ?? 0, prev >= 0 ? (allLines[prev]?.depth ?? 0) : 0));
      out.push(makePlaceholder(prev + 1, idx - 1, refDepth));
    }
    out.push(allLines[idx]);
    prev = idx;
  }
  const tailGap = allLines.length - 1 - prev;
  if (tailGap >= minGap) {
    out.push(makePlaceholder(prev + 1, allLines.length - 1, 0));
  }
  return out;
}

function extractLineFocusText(item) {
  if (!item) return '';
  if (typeof item.plain === 'string' && item.plain) return item.plain;
  const raw = String(item.text ?? '').trim();
  if (!raw) return '';
  const spaceIdx = raw.indexOf(' ');
  if (spaceIdx === -1) return '';
  return raw
    .slice(spaceIdx + 1)
    .replace(/\s+\([^()]+\)$/, '')
    .replace(/\b(?:value|hint)=/g, ' ')
    .trim();
}

function getHeadingDedupKey(item) {
  if (!item || item.role !== 'heading') return '';
  const rawLine = String(item.text ?? '').trim();
  const quoted = /^heading\s+"((?:[^"\\]|\\.)*)"/i.exec(rawLine);
  const label = squash(quoted ? quoted[1] : extractLineFocusText(item).replace(/^"(.*)"$/, '$1'));
  if (!label) return '';
  if (VERSION_HEADING_RE.test(label)) return '__version_heading__';
  return fold(label);
}

export async function budgetBrowserOutline(linesOrOutline, {
  header = '',
  url = '',
  title = '',
  maxLines = 500,
  maxBytes = undefined,
  metaBase = {},
  save = spillText,
  viewportIds = null,
  collapseModalBackground = true,
  includeOffscreen = false,
  focusQuery = '',
  coverage = null,
  scrollableContainers = null,
  blockingOverlayBackendNodeIds = null,
  inertRootBackendNodeIds = null,
  blockingOverlayMeta = null,
  previousLandmarkHashes = null,
  previousOutline = null,
  previousUrl = '',
  previousOrigin = '',
  sameOrigin = undefined,
  sameDocument = undefined,
  foldHomogeneousSiblings = true,
} = {}) {
  const isArray = Array.isArray(linesOrOutline);
  const rawAllLines = isArray
    ? linesOrOutline
    : (linesOrOutline?.allLines ?? linesOrOutline?.lines ?? []);
  const effectiveUrl = url || (!isArray ? (linesOrOutline?.url ?? '') : '') || extractUrlFromHeader(header);
  const effectiveTitle = title || (!isArray ? (linesOrOutline?.title ?? '') : '');
  const effectiveCoverage = coverage ?? (!isArray ? (linesOrOutline?.coverage ?? null) : null);
  const effectiveBlockingOverlayMeta = blockingOverlayMeta ?? (!isArray ? (linesOrOutline?.blockingOverlayMeta ?? null) : null);
  const overlayConfig = extractBlockingOverlayConfig({
    blockingOverlayBackendNodeIds,
    inertRootBackendNodeIds,
    blockingOverlayMeta: effectiveBlockingOverlayMeta,
  });
  const parsedFocus = parseFocusQuery(focusQuery);
  const sanitizedInvisibleCount = !isArray && Number.isInteger(linesOrOutline?.sanitizedInvisibleCount)
    ? linesOrOutline.sanitizedInvisibleCount
    : 0;
  const sanitizedInvisibleCategories = !isArray && linesOrOutline?.sanitizedInvisibleCategories && typeof linesOrOutline.sanitizedInvisibleCategories === 'object'
    ? { ...linesOrOutline.sanitizedInvisibleCategories }
    : null;
  const axDivergenceCount = !isArray && Number.isInteger(linesOrOutline?.axDivergenceCount)
    ? linesOrOutline.axDivergenceCount
    : 0;
  const axDivergences = !isArray && Array.isArray(linesOrOutline?.axDivergences)
    ? linesOrOutline.axDivergences
    : [];
  const destinationSpoofs = !isArray && Array.isArray(linesOrOutline?.destinationSpoofs)
    ? linesOrOutline.destinationSpoofs
    : [];
  const destinationSpoofCount = !isArray && Number.isInteger(linesOrOutline?.destinationSpoofCount)
    ? linesOrOutline.destinationSpoofCount
    : destinationSpoofs.length;
  let stateConflicts = !isArray && Array.isArray(linesOrOutline?.stateConflicts)
    ? linesOrOutline.stateConflicts.slice(0, MAX_VISUAL_STATE_CONFLICTS)
    : [];
  let stateConflictCount = !isArray && Number.isInteger(linesOrOutline?.stateConflictCount)
    ? linesOrOutline.stateConflictCount
    : stateConflicts.length;
  if (stateConflicts.length === 0 && rawAllLines.length > 0) {
    for (const line of rawAllLines) {
      if (!line) continue;
      let kind = typeof line.visualStateConflict === 'string' && line.visualStateConflict ? line.visualStateConflict : '';
      if (!kind && typeof line.text === 'string') {
        const m = VISUAL_CONFLICT_TAG_RE.exec(line.text);
        if (m) kind = m[1];
      }
      if (!kind) continue;
      stateConflictCount++;
      if (stateConflicts.length < MAX_VISUAL_STATE_CONFLICTS) {
        stateConflicts.push({
          id: line.id || '',
          key: line.key || '',
          role: inferRoleFromLine(line),
          kind,
        });
      }
    }
  }
  const wantHomogeneousFold = foldHomogeneousSiblings !== false;
  const wantLandmarkFold = Boolean(previousLandmarkHashes || previousOutline);
  const landmarkFoldResult = wantLandmarkFold
    ? foldStructuredOutlineLines(rawAllLines, {
        previousLandmarkHashes,
        previousOutline,
        url: effectiveUrl,
        previousUrl,
        previousOrigin,
        sameOrigin,
        sameDocument,
      })
    : null;
  const allLines = landmarkFoldResult && landmarkFoldResult.foldedCount > 0
    ? landmarkFoldResult.lines
    : rawAllLines;
  const qrLoginDetected = (!isArray && linesOrOutline?.qrLoginDetected === true)
    || effectiveCoverage?.frames?.ssoQrIframeDetected === true
    || detectQrLoginCue(effectiveTitle)
    || allLines.some(line => line && !line.omittedPlaceholder && detectQrLoginCue(line.plain ?? line.text));
  const foldedLandmarkCount = landmarkFoldResult
    ? landmarkFoldResult.foldedCount
    : (!isArray && Number.isInteger(linesOrOutline?.foldedLandmarkCount) ? linesOrOutline.foldedLandmarkCount : 0);
  const foldedLandmarks = landmarkFoldResult
    ? landmarkFoldResult.foldedLandmarks
    : (!isArray && Array.isArray(linesOrOutline?.foldedLandmarks) ? linesOrOutline.foldedLandmarks : []);
  const landmarkHashes = landmarkFoldResult
    ? landmarkFoldResult.landmarkHashes
    : (!isArray && linesOrOutline?.landmarkHashes && typeof linesOrOutline.landmarkHashes === 'object'
        ? linesOrOutline.landmarkHashes
        : null);
  const invisibleMeta = {
    ...(sanitizedInvisibleCount > 0
      ? {
          sanitizedInvisibleCount,
          ...(sanitizedInvisibleCategories ? { sanitizedInvisibleCategories } : {}),
        }
      : {}),
    ...(axDivergenceCount > 0 ? { axDivergenceCount, axDivergences } : {}),
    ...(destinationSpoofCount > 0 ? { destinationSpoofCount, destinationSpoofs } : {}),
    ...(stateConflicts.length > 0 ? { stateConflictCount, stateConflicts } : {}),
    ...(qrLoginDetected ? { qrLoginDetected: true } : {}),
    ...(foldedLandmarkCount > 0 ? { foldedLandmarkCount, foldedLandmarks } : {}),
    ...(landmarkHashes ? { landmarkHashes } : {}),
  };
  const effectiveMetaBase = {
    ...metaBase,
    ...(axDivergenceCount > 0 ? { axDivergenceCount } : {}),
    ...(destinationSpoofCount > 0 ? { destinationSpoofCount, destinationSpoofs } : {}),
    ...(stateConflicts.length > 0 ? { stateConflictCount, stateConflicts } : {}),
    ...(qrLoginDetected ? { qrLoginDetected: true } : {}),
    ...(foldedLandmarkCount > 0 ? { foldedLandmarkCount } : {}),
  };

  const outlineIdContext = summarizeOutlineIdContext(allLines);
  const formatText = (list, headerOverride = header) => {
    const body = renderOutline(list, {
      totalTopLevelTextCount: outlineIdContext.topLevelTextCount,
      hasInteractive: outlineIdContext.hasInteractive,
    });
    return headerOverride ? (body ? `${headerOverride}\n${body}` : headerOverride) : body;
  };

  const fullText = formatText(allLines);
  const wantModalCollapse = collapseModalBackground !== false && includeOffscreen !== true;
  const hasPotentialModal = wantModalCollapse && (
    overlayConfig.hasAnyConfig
    || allLines.some(
      line => MODAL_DIALOG_ROLES.has(inferRoleFromLine(line))
        || line?.modal === true
        || line?.blockingOverlay === true
        || line?.inert === true,
    )
  );

  let enriched = null;
  let childrenByParent = null;
  const ensureEnriched = () => {
    if (enriched) return;
    enriched = enrichOutlineLines(allLines);
    childrenByParent = new Map();
    for (const item of enriched) {
      const list = childrenByParent.get(item.parentIndex) ?? [];
      list.push(item.index);
      childrenByParent.set(item.parentIndex, list);
    }
  };

  let modalState = null;
  if (hasPotentialModal) {
    ensureEnriched();
    modalState = detectActiveModalState(enriched, childrenByParent, overlayConfig);
  }

  const renderSourceLines = (modalState && Array.isArray(modalState.blockingOverlayRoots) && modalState.blockingOverlayRoots.length > 0)
    ? (() => {
        const rootSet = new Set(modalState.blockingOverlayRoots);
        let changed = false;
        const cloned = allLines.map((line, idx) => {
          if (!rootSet.has(idx) || !line) return line;
          const taggedText = appendStateTokenToLineText(line.text, 'blocking overlay');
          if (taggedText === line.text && line.blockingOverlay === true) return line;
          changed = true;
          return { ...line, text: taggedText, blockingOverlay: true };
        });
        return changed ? cloned : allLines;
      })()
    : allLines;

  const modalMetaBase = modalState
    ? {
        modalBackgroundCollapsed: true,
        omittedBackgroundLines: modalState.omittedBackgroundLines,
        ...(modalState.blockingOverlayDetected ? { blockingOverlayDetected: true } : {}),
        ...(modalState.inertRootFolded ? { inertBackgroundFolded: true } : {}),
        ...(effectiveBlockingOverlayMeta && modalState.blockingOverlayDetected ? { blockingOverlayMeta: effectiveBlockingOverlayMeta } : {}),
      }
    : {};

  // Pass 0 (with active modal background folding even when allLines.length <= maxLines):
  const applyDisplayFold = inputLines => {
    if (!wantHomogeneousFold) {
      return {
        lines: inputLines,
        foldedRuns: [],
        foldedRunCount: 0,
        foldedItemCount: 0,
        omittedRowCount: 0,
        omittedSourceLineCount: 0,
        changed: false,
      };
    }
    return foldHomogeneousSiblingRuns(inputLines, { focusQuery: parsedFocus, compact: true });
  };

  if (modalState) {
    const rawModalLines = collapseOmittedRuns(renderSourceLines, modalState.activeSet, { backgroundBehindModal: true });
    const modalFold = applyDisplayFold(rawModalLines);
    const modalLines = modalFold.changed ? modalFold.lines : rawModalLines;
    const modalText = formatText(modalLines);
    const modalMeta = {
      ...effectiveMetaBase,
      ...modalMetaBase,
      ...(modalFold.foldedRunCount > 0 ? { foldedHomogeneousRuns: modalFold.foldedRunCount } : {}),
    };
    if (modalLines.length <= maxLines && (!maxBytes || bytesOf({ meta: modalMeta, text: modalText }) <= maxBytes)) {
      return {
        lines: modalLines,
        allLines,
        text: modalText,
        truncated: modalFold.omittedRowCount > 0,
        meta: modalMeta,
        budget: null,
        ...invisibleMeta,
        ...(modalFold.foldedRunCount > 0
          ? { foldedHomogeneousRuns: modalFold.foldedRunCount, foldedHomogeneousItems: modalFold.foldedItemCount }
          : {}),
      };
    }
  } else {
    const hasScrollableContainers = hasNonEmptyScrollableContainers(scrollableContainers)
      || (!isArray && (
        linesOrOutline?.hasScrollableContainers === true
        || hasNonEmptyScrollableContainers(linesOrOutline?.scrollableContainers)
      ))
      || hasUnbottomedScrollableLine(allLines);
    const isEmptyNonBlank = allLines.length === 0 && !isBlankPageUrl(effectiveUrl);
    const allowCompleteNote = Boolean(header)
      && !isEmptyNonBlank
      && (!effectiveCoverage || (effectiveCoverage.scope === 'full' && effectiveCoverage.complete === true));
    const completeHeader = !allowCompleteNote
      ? header
      : hasScrollableContainers
        ? (header.includes('scrollable container(s) present')
            ? header
            : `${header} · ${SCROLLABLE_CONTAINERS_NOTE}`)
        : (header.includes('full-DOM complete')
            ? header
            : `${header} · full-DOM complete (includes below-fold text)`);
    const pass0Fold = applyDisplayFold(allLines);
    const pass0Lines = pass0Fold.changed ? pass0Fold.lines : allLines;
    const pass0MetaBase = {
      ...effectiveMetaBase,
      ...(pass0Fold.foldedRunCount > 0 ? { foldedHomogeneousRuns: pass0Fold.foldedRunCount } : {}),
    };
    const pass0FoldExtra = pass0Fold.foldedRunCount > 0
      ? {
          foldedHomogeneousRuns: pass0Fold.foldedRunCount,
          foldedHomogeneousItems: pass0Fold.foldedItemCount,
          ...(pass0Fold.omittedRowCount > 0 ? { omittedHomogeneousRows: pass0Fold.omittedRowCount } : {}),
        }
      : {};
    if (pass0Lines.length <= maxLines) {
      if (pass0Fold.omittedRowCount === 0) {
        const losslessBudget = pass0Fold.changed && pass0Lines.length < allLines.length
          ? {
              maxLines,
              ...(maxBytes ? { maxBytes } : {}),
              steps: ['homogeneousSiblingFold'],
              keptLines: allLines.length,
              totalLines: allLines.length,
              omittedLines: 0,
            }
          : null;
        if (completeHeader !== header) {
          const notedText = formatText(pass0Lines, completeHeader);
          const notedPayload = { meta: { ...pass0MetaBase }, text: notedText };
          if (!maxBytes || bytesOf(notedPayload) <= maxBytes) {
            return {
              lines: pass0Lines,
              allLines,
              text: notedText,
              truncated: false,
              meta: { ...pass0MetaBase },
              budget: losslessBudget,
              ...invisibleMeta,
              ...pass0FoldExtra,
            };
          }
        }
        const pass0Text = pass0Fold.changed ? formatText(pass0Lines) : fullText;
        const fullPayload = { meta: { ...pass0MetaBase }, text: pass0Text };
        if (!maxBytes || bytesOf(fullPayload) <= maxBytes) {
          return {
            lines: pass0Lines,
            allLines,
            text: pass0Text,
            truncated: false,
            meta: { ...pass0MetaBase },
            budget: losslessBudget,
            ...invisibleMeta,
            ...pass0FoldExtra,
          };
        }
      } else {
        const pass0Text = formatText(pass0Lines);
        const keptLinesCount = Math.max(0, allLines.length - pass0Fold.omittedSourceLineCount);
        const focusSteps = ['homogeneousSiblingFold', 'focusQuery'];
        let fullResultPath = null;
        if (typeof save === 'function') {
          if (save === spillText) {
            fullResultPath = await spillText(fullText, {
              title: effectiveTitle,
              url: effectiveUrl,
              totalLines: allLines.length,
            });
          } else {
            fullResultPath = await save({
              header,
              url: effectiveUrl,
              title: effectiveTitle,
              totalLines: allLines.length,
              text: fullText,
            });
          }
          focusSteps.push('spill');
        }
        const focusBudget = {
          maxLines,
          ...(maxBytes ? { maxBytes } : {}),
          steps: focusSteps,
          keptLines: keptLinesCount,
          totalLines: allLines.length,
          omittedLines: Math.max(0, allLines.length - keptLinesCount),
          ...(parsedFocus ? { focusQuery: parsedFocus.raw } : {}),
          ...(fullResultPath ? { fullResultPath } : {}),
        };
        const focusMeta = {
          ...pass0MetaBase,
          budget: focusBudget,
        };
        if (!maxBytes || bytesOf({ meta: focusMeta, text: pass0Text }) <= maxBytes) {
          return {
            lines: pass0Lines,
            allLines,
            text: pass0Text,
            truncated: true,
            meta: focusMeta,
            budget: focusBudget,
            ...invisibleMeta,
            ...pass0FoldExtra,
          };
        }
      }
    }
  }

  ensureEnriched();

  const findEnclosingRow = idx => {
    const self = enriched[idx];
    if (!self) return -1;
    if (self.role === 'row') return idx;
    let cur = self.parentIndex;
    let hops = 0;
    while (cur >= 0 && hops < 3) {
      const node = enriched[cur];
      if (!node) break;
      if (node.role === 'row') return cur;
      if (RECORD_CONTAINER_ROLES.has(node.role) || (node.landmark && !TABLE_CELL_ROLES.has(node.role))) break;
      cur = node.parentIndex;
      hops++;
    }
    return -1;
  };

  const focusHitSet = new Set();
  const demotedRepeatHeadingSet = new Set();

  const isInsideNavContainer = idx => {
    let cur = enriched[idx]?.parentIndex ?? -1;
    let hops = 0;
    while (cur >= 0 && hops < 8) {
      const node = enriched[cur];
      if (!node) break;
      if (NAV_ANCESTOR_ROLES.has(node.role)) return true;
      cur = node.parentIndex;
      hops++;
    }
    return false;
  };

  const isPreBlockItem = item => Boolean(
    item && (
      PRE_BLOCK_ROLES.has(item.role)
      || String(item.text ?? '').startsWith('pre "')
      || (item.parentIndex >= 0 && PRE_BLOCK_ROLES.has(enriched[item.parentIndex]?.role))
    ),
  );
  const isHeadingInViewport = item => {
    if (!(viewportIds instanceof Set) || viewportIds.size === 0 || !item) return false;
    if (item.id && viewportIds.has(item.id)) return true;
    const kids = childrenByParent.get(item.index);
    if (kids) {
      for (let k = 0; k < kids.length; k++) {
        const kid = enriched[kids[k]];
        if (kid?.id && viewportIds.has(kid.id)) return true;
      }
    }
    return false;
  };
  const isPreInViewport = item => {
    if (!(viewportIds instanceof Set) || viewportIds.size === 0 || !item) return false;
    if (item.id && viewportIds.has(item.id)) return true;
    if (item.parentIndex >= 0) {
      const parent = enriched[item.parentIndex];
      if (parent && PRE_BLOCK_ROLES.has(parent.role) && parent.id && viewportIds.has(parent.id)) {
        return true;
      }
    }
    return false;
  };
  const ancestorBundleFor = idx => {
    const indices = [];
    let cur = enriched[idx];
    while (cur) {
      indices.push(cur.index);
      cur = cur.parentIndex >= 0 ? enriched[cur.parentIndex] : null;
    }
    return indices;
  };

  // Gather ancestor chain + distinguishing sibling/row columns for a target index.
  const bundleFor = idx => {
    const indices = new Set([idx]);
    let cur = enriched[idx];
    while (cur && cur.parentIndex >= 0) {
      indices.add(cur.parentIndex);
      cur = enriched[cur.parentIndex];
    }
    // Preserve nearest preceding heading or first non-actionable identifying text
    // inside the same parent / record container so duplicate button labels stay distinct.
    const self = enriched[idx];
    const parentIdx = self?.parentIndex ?? -1;
    const siblings = childrenByParent.get(parentIdx) ?? [];
    const selfPos = siblings.indexOf(idx);
    for (let s = selfPos - 1; s >= 0; s--) {
      const sib = enriched[siblings[s]];
      if (sib.role === 'heading') {
        indices.add(sib.index);
        break;
      }
      if (!sib.actionable && !sib.landmark && (sib.plain || sib.text)) {
        indices.add(sib.index);
        break;
      }
    }
    // When selecting a heading or definition term (<dt>/term), attach 1-2 immediately following
    // non-navigation sibling value nodes (e.g. `heading "Requires"` -> `text "Python >=3.10"`,
    // or `term "Requires"` -> `definition` -> `text "Python >=3.10"`).
    const attachDirectValueChildren = (containerIdx, inNav, limit = 2) => {
      const kids = childrenByParent.get(containerIdx) ?? [];
      let added = 0;
      for (let k = 0; k < kids.length && added < limit; k++) {
        const kid = enriched[kids[k]];
        if (!kid) continue;
        if (modalState && !modalState.activeSet.has(kid.index)) continue;
        if (TRAILING_VALUE_STOP_ROLES.has(kid.role)) break;
        if (!kid.actionable && !kid.landmark && (kid.plain || kid.text)) {
          indices.add(kid.index);
          added++;
        } else if (!inNav && kid.role === 'link') {
          indices.add(kid.index);
          added++;
        }
      }
      return added;
    };
    const attachTrailingValues = (sibList, startPos, selfInChrome, inNav, isFocusHit, inViewportSelf, cap = 2) => {
      let attached = 0;
      for (let s = startPos; s < sibList.length && attached < cap; s++) {
        const sib = enriched[sibList[s]];
        if (!sib) continue;
        if (modalState && !modalState.activeSet.has(sib.index)) continue;
        if (TRAILING_VALUE_STOP_ROLES.has(sib.role)) break;
        if (!selfInChrome && sib.inChromeLandmark) break;
        if (sib.actionable) {
          if (!inNav && sib.role === 'link') {
            indices.add(sib.index);
            attached++;
            continue;
          }
          break;
        }
        if (DEFINITION_VALUE_ROLES.has(sib.role) || sib.role === 'listitem') {
          indices.add(sib.index);
          attachDirectValueChildren(sib.index, inNav, 2);
          attached++;
          continue;
        }
        if (sib.role === 'list' && !inNav) {
          indices.add(sib.index);
          const listKids = childrenByParent.get(sib.index) ?? [];
          for (let k = 0; k < listKids.length && attached < cap; k++) {
            const lk = enriched[listKids[k]];
            if (!lk) continue;
            if (modalState && !modalState.activeSet.has(lk.index)) continue;
            if (TRAILING_VALUE_STOP_ROLES.has(lk.role)) break;
            if (lk.role === 'listitem') {
              indices.add(lk.index);
              attachDirectValueChildren(lk.index, inNav, 2);
              attached++;
            } else if (!inNav && lk.role === 'link') {
              indices.add(lk.index);
              attached++;
            } else if (!lk.actionable && !lk.landmark && (lk.plain || lk.text)) {
              indices.add(lk.index);
              attached++;
            }
          }
          break;
        }
        if (sib.landmark) break;
        if (sib.plain || sib.text) {
          const sibInViewport = isPreInViewport(sib);
          if (!isFocusHit && !sibInViewport && isPreBlockItem(sib) && String(sib.text ?? '').length > 240) {
            break;
          }
          indices.add(sib.index);
          if (!sib.plain && (childrenByParent.get(sib.index)?.length ?? 0) > 0) {
            attachDirectValueChildren(sib.index, inNav, 2);
          }
          attached++;
        }
      }
    };
    if (self) {
      const isFocusHit = focusHitSet.has(idx);
      const inViewportSelf = viewportIds instanceof Set && self.id ? viewportIds.has(self.id) : false;
      if (HEADING_OR_TERM_ROLES.has(self.role) && selfPos >= 0 && !demotedRepeatHeadingSet.has(idx)) {
        attachTrailingValues(siblings, selfPos + 1, self.inChromeLandmark, isInsideNavContainer(idx), isFocusHit, inViewportSelf, 2);
      } else if (parentIdx >= 0 && TERM_LABEL_ROLES.has(enriched[parentIdx]?.role)) {
        const grandParentIdx = enriched[parentIdx].parentIndex ?? -1;
        const parentSibs = childrenByParent.get(grandParentIdx) ?? [];
        const pPos = parentSibs.indexOf(parentIdx);
        if (pPos >= 0) {
          attachTrailingValues(parentSibs, pPos + 1, enriched[parentIdx].inChromeLandmark, isInsideNavContainer(parentIdx), isFocusHit, inViewportSelf, 2);
        }
      } else if (!self.actionable && !self.landmark && parentIdx >= 0 && DESCRIPTION_LIST_ROLES.has(enriched[parentIdx]?.role) && selfPos >= 0) {
        attachTrailingValues(siblings, selfPos + 1, self.inChromeLandmark, isInsideNavContainer(idx), isFocusHit, inViewportSelf, 1);
      }
    }
    // When selecting a table row or any node inside a table row, keep up to 16 non-actionable
    // cell/text columns (plus direct non-actionable text inside cells and a leading entity link)
    // so numeric table columns are preserved instead of cut into "... (N lines omitted)".
    const rowIdx = findEnclosingRow(idx);
    if (rowIdx >= 0) {
      indices.add(rowIdx);
      const rowChildren = childrenByParent.get(rowIdx) ?? [];
      let keptCols = 0;
      let keptLeadLink = false;
      for (let k = 0; k < rowChildren.length; k++) {
        const sibIdx = rowChildren[k];
        const sib = enriched[sibIdx];
        if (!sib) continue;
        const isCell = TABLE_CELL_ROLES.has(sib.role);
        const isPlain = !sib.actionable && !sib.landmark && (sib.plain || sib.text);
        if (isCell || isPlain) {
          if (keptCols >= MAX_ROW_DATA_CELLS) continue;
          indices.add(sib.index);
          keptCols++;
          if (isCell) {
            const grandKids = childrenByParent.get(sib.index) ?? [];
            let keptSub = 0;
            for (const gkIdx of grandKids) {
              const gk = enriched[gkIdx];
              if (!gk) continue;
              if (keptSub < 2 && !gk.actionable && !gk.landmark && (gk.plain || gk.text)) {
                indices.add(gk.index);
                keptSub++;
              } else if (!keptLeadLink && k <= 1 && gk.role === 'link') {
                indices.add(gk.index);
                keptLeadLink = true;
              }
            }
          }
        } else if (!keptLeadLink && k <= 1 && sib.role === 'link') {
          indices.add(sib.index);
          keptLeadLink = true;
        }
      }
    } else if (parentIdx >= 0 && RECORD_CONTAINER_ROLES.has(enriched[parentIdx].role)) {
      // Non-row semantic item/form/dialog: keep its first non-actionable identifying child.
      for (const sibIdx of siblings) {
        const sib = enriched[sibIdx];
        if (!sib.actionable && !sib.landmark && (sib.plain || sib.text)) {
          indices.add(sib.index);
          break;
        }
      }
    }
    return [...indices];
  };

  // Optional focusQuery relevance scoring (line-level + cross-column row composite).
  const lineFocusScores = parsedFocus ? new Float64Array(enriched.length) : null;
  const rowFocusScores = parsedFocus ? new Map() : null;
  if (parsedFocus) {
    for (const item of enriched) {
      if (modalState && !modalState.activeSet.has(item.index)) continue;
      const focusText = extractLineFocusText(item);
      if (!focusText) continue;
      let score = scoreFocusQueryRelevance(focusText, parsedFocus);
      if (score > 0 && (item.actionable || item.clickable === true || item.role === 'heading')) {
        score *= 1.15;
      }
      if (score > 0) lineFocusScores[item.index] = score;
    }
    // Compute composite row score across up to 16 columns so multi-term queries spanning
    // separate cells (e.g. "United States 2024") rank the exact matching row highest.
    for (const item of enriched) {
      if (item.role !== 'row') continue;
      if (modalState && !modalState.activeSet.has(item.index)) continue;
      const rowKids = childrenByParent.get(item.index) ?? [];
      if (rowKids.length === 0) continue;
      const parts = [];
      let totalLen = 0;
      const ownText = extractLineFocusText(item);
      if (ownText) {
        parts.push(ownText);
        totalLen += ownText.length;
      }
      for (let k = 0; k < rowKids.length && k < MAX_ROW_DATA_CELLS && totalLen < 512; k++) {
        const kid = enriched[rowKids[k]];
        if (!kid) continue;
        const kt = extractLineFocusText(kid);
        if (kt) {
          parts.push(kt);
          totalLen += kt.length + 1;
        }
        if (TABLE_CELL_ROLES.has(kid.role)) {
          const gks = childrenByParent.get(kid.index) ?? [];
          for (let g = 0; g < gks.length && g < 2 && totalLen < 512; g++) {
            const gt = extractLineFocusText(enriched[gks[g]]);
            if (gt) {
              parts.push(gt);
              totalLen += gt.length + 1;
            }
          }
        }
      }
      if (parts.length > 0) {
        const composite = scoreFocusQueryRelevance(parts.join(' '), parsedFocus);
        if (composite > 0) rowFocusScores.set(item.index, composite);
      }
    }
  }

  // Group offscreen repeated links/text by nearest structural container + heading epoch so a single
  // long Changelog/References list cannot consume the entire budget and starve headings or sidebars.
  const findGroupContainer = idx => {
    let cur = enriched[idx]?.parentIndex ?? -1;
    let hops = 0;
    while (cur >= 0 && hops < 3) {
      const node = enriched[cur];
      if (!node) break;
      if (!LIST_ITEM_WRAPPER_ROLES.has(node.role)) return cur;
      cur = node.parentIndex;
      hops++;
    }
    return cur;
  };

  // Priority buckets:
  // P0 (focused/dialog/portal/non-empty status) -> PMainPrimaryHeading (in-viewport <main> h1) ->
  // PFocusCore (non-offscreen-pre focusQuery hits + table headers) ->
  // PFocusOffscreenPre (offscreen <pre> focusQuery hits) ->
  // P1Viewport (in-viewport actionable/headings) -> P2Viewport (in-viewport text/cells) ->
  // PSkeleton (page headings + major structural landmarks) -> P1MainControls (non-link controls) ->
  // PComplementary (sidebar metadata/controls, capped) -> P1MainLeadLinks (representative links) ->
  // P2MainLead (representative main text) -> P1MainOverflowLinks (long-list tail links) ->
  // P2 (remaining main text) -> P3 (chrome nav/banner/footer controls, capped) -> P4 (backfill).
  const p0 = [];
  const pFocusScored = [];
  const p1Viewport = [];
  const p2Viewport = [];
  const pSkeleton = [];
  const pSkeletonOverflow = [];
  const p1MainControls = [];
  const pComplementary = [];
  const p1MainLeadLinks = [];
  const p2MainLead = [];
  const p1MainOverflowLinks = [];
  const p2 = [];
  const p3 = [];
  const p4 = [];

  const hasViewportInfo = viewportIds instanceof Set && viewportIds.size > 0;
  const pMainPrimaryHeading = [];
  if (hasViewportInfo) {
    const mainHeadingCandidates = [];
    let hasMain = false;
    for (const item of enriched) {
      if (modalState && !modalState.activeSet.has(item.index)) continue;
      if (item.role === 'main') hasMain = true;
      if (item.role !== 'heading') continue;
      if (item.inChromeLandmark || item.inComplementary) continue;
      if (item.focused || item.inDialog) continue;
      if (!hasNonEmptyLineContent(item)) continue;
      if (!isHeadingInViewport(item)) continue;
      mainHeadingCandidates.push(item);
    }
    const scoped = hasMain
      ? mainHeadingCandidates.filter(item => item.inMain)
      : mainHeadingCandidates.filter(item => item.level === 1);
    if (scoped.length > 0) {
      const explicitH1 = scoped.filter(item => item.level === 1);
      if (explicitH1.length > 0) {
        for (const h of explicitH1.slice(0, 2)) pMainPrimaryHeading.push(h.index);
      } else {
        const leveled = scoped.filter(item => Number.isInteger(item.level) && item.level > 0);
        if (leveled.length > 0) {
          const minLevel = Math.min(...leveled.map(item => item.level));
          const best = leveled.find(item => item.level === minLevel);
          if (best) pMainPrimaryHeading.push(best.index);
        } else {
          pMainPrimaryHeading.push(scoped[0].index);
        }
      }
    }
  }

  const groupHeadingEpoch = new Map();
  const groupLinkCounts = new Map();
  const groupTextCounts = new Map();
  const seenHeadingKeyCounts = new Map();
  let paginationP1LinkCount = 0;

  for (const item of enriched) {
    if (modalState && !modalState.activeSet.has(item.index)) continue;
    const inViewport = viewportIds instanceof Set && item.id ? viewportIds.has(item.id) : false;
    const isInteractiveControl = item.actionable || item.clickable === true;
    const isCurrentItem = Boolean(item.current);
    const groupBase = findGroupContainer(item.index);
    let prevHeadingCount = 0;
    if (item.role === 'heading') {
      if (!item.inChromeLandmark || item.inComplementary) {
        const headingKey = getHeadingDedupKey(item);
        if (headingKey) {
          prevHeadingCount = seenHeadingKeyCounts.get(headingKey) ?? 0;
          seenHeadingKeyCounts.set(headingKey, prevHeadingCount + 1);
        }
      }
      if (prevHeadingCount === 0) {
        groupHeadingEpoch.set(groupBase, (groupHeadingEpoch.get(groupBase) ?? 0) + 1);
      }
    }
    const groupKey = `${groupBase}:${groupHeadingEpoch.get(groupBase) ?? 0}`;

    let effectiveFocusScore = 0;
    if (parsedFocus) {
      const ownScore = lineFocusScores[item.index];
      if (ownScore > 0) {
        const enclosingRow = findEnclosingRow(item.index);
        const rowScore = enclosingRow >= 0 ? (rowFocusScores.get(enclosingRow) ?? 0) : 0;
        effectiveFocusScore = Math.max(ownScore, rowScore);
      } else if (item.role === 'row') {
        const rowScore = rowFocusScores.get(item.index) ?? 0;
        if (rowScore > 0) effectiveFocusScore = rowScore;
      }
    }

    if (item.focused || item.inDialog) {
      p0.push(item.index);
    } else if (item.emptyStatus && !isInteractiveControl) {
      p4.push(item.index);
    } else if (effectiveFocusScore > 0) {
      pFocusScored.push({ index: item.index, score: effectiveFocusScore });
      focusHitSet.add(item.index);
    } else if (inViewport && (isInteractiveControl || isCurrentItem || item.role === 'heading')) {
      p1Viewport.push(item.index);
    } else if (inViewport) {
      p2Viewport.push(item.index);
    } else if (
      (!item.inChromeLandmark && item.role === 'heading')
      || (item.inComplementary && item.role === 'heading')
      || SKELETON_LANDMARK_ROLES.has(item.role)
    ) {
      if (item.role === 'heading' && prevHeadingCount >= 1) {
        demotedRepeatHeadingSet.add(item.index);
        pSkeletonOverflow.push(item.index);
      } else {
        pSkeleton.push(item.index);
      }
    } else if (item.inComplementary) {
      pComplementary.push(item.index);
    } else if (!item.inChromeLandmark && (isInteractiveControl || isCurrentItem)) {
      if (item.inPaginationNav) {
        const isHighSignalPagerItem = isCurrentItem
          || item.role !== 'link'
          || isPaginationDirLabel(extractQuotedLabelFromText(item.text));
        if (isHighSignalPagerItem || paginationP1LinkCount < PAGINATION_P1_LINK_CAP) {
          if (item.role === 'link') paginationP1LinkCount++;
          p1MainControls.push(item.index);
        } else {
          p1MainLeadLinks.push(item.index);
        }
      } else if (item.role !== 'link' || isCurrentItem) {
        p1MainControls.push(item.index);
      } else {
        const seen = groupLinkCounts.get(groupKey) ?? 0;
        groupLinkCounts.set(groupKey, seen + 1);
        if (seen < LINK_BURST_CAP) p1MainLeadLinks.push(item.index);
        else p1MainOverflowLinks.push(item.index);
      }
    } else if (!item.inChromeLandmark) {
      const hasContent = Boolean(item.plain || extractLineFocusText(item));
      if (hasContent) {
        const seen = groupTextCounts.get(groupKey) ?? 0;
        groupTextCounts.set(groupKey, seen + 1);
        if (seen < TEXT_LEAD_CAP) p2MainLead.push(item.index);
        else p2.push(item.index);
      } else {
        p2.push(item.index);
      }
    } else if (isInteractiveControl || isCurrentItem || item.unchangedLandmarkFolded === true) {
      p3.push(item.index);
    } else {
      p4.push(item.index);
    }
  }

  pFocusScored.sort((a, b) => (b.score - a.score) || (a.index - b.index));
  const pFocus = pFocusScored.map(entry => entry.index);

  // Interleave each matched table's columnheader row immediately after the table's highest-ranked
  // focusQuery hit (at most 1 header row per table) so weak partial matches cannot crowd out headers.
  const pFocusWithHeaders = [];
  if (pFocus.length > 0) {
    const addedTables = new Set();
    const findTableHeaderRow = tableIdx => {
      const candidates = [];
      for (const kidIdx of childrenByParent.get(tableIdx) ?? []) {
        const kid = enriched[kidIdx];
        if (!kid) continue;
        if (kid.role === 'row') candidates.push(kidIdx);
        else if (kid.role === 'rowgroup') {
          for (const gkIdx of childrenByParent.get(kidIdx) ?? []) {
            if (enriched[gkIdx]?.role === 'row') candidates.push(gkIdx);
            if (candidates.length >= 3) break;
          }
        }
        if (candidates.length >= 3) break;
      }
      for (const rowIdx of candidates) {
        const rowKids = childrenByParent.get(rowIdx) ?? [];
        if (rowKids.some(k => enriched[k]?.role === 'columnheader')) return rowIdx;
      }
      return -1;
    };
    for (const hitIdx of pFocus) {
      pFocusWithHeaders.push(hitIdx);
      const rowIdx = findEnclosingRow(hitIdx);
      if (rowIdx < 0) continue;
      let cur = enriched[rowIdx]?.parentIndex ?? -1;
      let hops = 0;
      while (cur >= 0 && hops < 3) {
        if (TABLE_CONTAINER_ROLES.has(enriched[cur]?.role)) {
          if (!addedTables.has(cur)) {
            addedTables.add(cur);
            const hdrIdx = findTableHeaderRow(cur);
            if (hdrIdx >= 0 && !focusHitSet.has(hdrIdx)) pFocusWithHeaders.push(hdrIdx);
          }
          break;
        }
        cur = enriched[cur]?.parentIndex ?? -1;
        hops++;
      }
    }
  }

  const skeletonCap = Math.min(80, Math.max(0, Math.floor(maxLines * 0.2)));
  const complementaryCap = Math.min(40, Math.max(0, Math.floor(maxLines * 0.15)));
  const chromeCap = Math.min(40, Math.max(4, Math.floor(maxLines * 0.25)));

  // Head + tail unique heading retention: preserve leading outline headings AND the last
  // up to 15 unique headings (e.g. PyPI Meta / License / Requires placed at the tail of <main>)
  // so long changelogs or deep documentation never crowd out trailing metadata.
  let pSkeletonPriority = pSkeleton;
  let pSkeletonMiddle = [];
  if (skeletonCap === 0) {
    pSkeletonPriority = [];
    pSkeletonMiddle = pSkeleton;
  } else if (pSkeleton.length > skeletonCap || pSkeleton.length > 35) {
    const effectiveCap = Math.min(pSkeleton.length, skeletonCap);
    const tailTarget = Math.min(15, Math.floor(effectiveCap / 3));
    const headTarget = Math.max(0, effectiveCap - tailTarget);
    const headSlice = pSkeleton.slice(0, headTarget);
    const tailCandidates = pSkeleton.slice(headTarget);
    const tailPickedSet = new Set();
    const tailPicked = [];
    for (let i = tailCandidates.length - 1; i >= 0 && tailPicked.length < tailTarget; i--) {
      const idx = tailCandidates[i];
      if (enriched[idx]?.role === 'heading') {
        tailPicked.push(idx);
        tailPickedSet.add(idx);
      }
    }
    for (let i = tailCandidates.length - 1; i >= 0 && tailPicked.length < tailTarget; i--) {
      const idx = tailCandidates[i];
      if (!tailPickedSet.has(idx)) {
        tailPicked.push(idx);
        tailPickedSet.add(idx);
      }
    }
    tailPicked.reverse();
    const headLeadCount = Math.min(20, headSlice.length);
    pSkeletonPriority = [
      ...headSlice.slice(0, headLeadCount),
      ...tailPicked,
      ...headSlice.slice(headLeadCount),
    ];
    pSkeletonMiddle = tailCandidates.filter(idx => !tailPickedSet.has(idx));
  }

  const pFocusCoreWithHeaders = [];
  const pFocusOffscreenPre = [];
  for (const idx of pFocusWithHeaders) {
    const item = enriched[idx];
    if (hasViewportInfo && isPreBlockItem(item) && !isPreInViewport(item)) {
      pFocusOffscreenPre.push(idx);
    } else {
      pFocusCoreWithHeaders.push(idx);
    }
  }

  const orderedSeedsAfterPrimary = [
    ...pFocusCoreWithHeaders,
    ...pFocusOffscreenPre,
    ...p1Viewport,
    ...p2Viewport,
    ...pSkeletonPriority,
    ...p1MainControls,
    ...pComplementary.slice(0, complementaryCap),
    ...p1MainLeadLinks,
    ...p2MainLead,
    ...p1MainOverflowLinks,
    ...pSkeletonMiddle,
    ...p2,
    ...p3.slice(0, chromeCap),
    ...pComplementary.slice(complementaryCap),
    ...pSkeletonOverflow,
    ...p4,
  ];

  // Build ordered inclusion list respecting maxLines while keeping full anchor bundles.
  const steps = [
    ...(modalState ? ['modalBackgroundCollapse'] : []),
    ...(pFocus.length > 0 ? ['focusQuery'] : []),
    'actionableWithAnchors',
  ];
  const keptPass1 = new Set();
  const seedBundles = [];
  const addSeed = (seed, bundle, allowPartial = false) => {
    seedBundles.push(bundle);
    const additions = bundle.filter(i => !keptPass1.has(i));
    if (keptPass1.size + additions.length <= maxLines) {
      for (const i of additions) keptPass1.add(i);
    } else if (allowPartial && keptPass1.size < maxLines) {
      for (const i of additions) {
        if (keptPass1.size >= maxLines) break;
        keptPass1.add(i);
      }
    }
  };
  for (const seed of p0) addSeed(seed, bundleFor(seed), false);
  for (const seed of pMainPrimaryHeading) addSeed(seed, ancestorBundleFor(seed), true);
  for (const seed of orderedSeedsAfterPrimary) addSeed(seed, bundleFor(seed), focusHitSet.has(seed));

  const collapseOpts = modalState ? { backgroundBehindModal: true } : undefined;
  const rawDisplayLines = collapseOmittedRuns(renderSourceLines, keptPass1, collapseOpts);
  const pass1Fold = applyDisplayFold(rawDisplayLines);
  let displayLines = pass1Fold.changed ? pass1Fold.lines : rawDisplayLines;
  if (pass1Fold.changed && !steps.includes('homogeneousSiblingFold')) steps.push('homogeneousSiblingFold');
  let renderedText = formatText(displayLines);
  const keptCountPass1 = Math.max(0, keptPass1.size - pass1Fold.omittedSourceLineCount);

  const makeMeta = (keptLinesCount, fullResultPath, currentSteps) => {
    const isTextSpill = typeof fullResultPath === 'string' && fullResultPath.endsWith('.txt');
    return {
      ...effectiveMetaBase,
      ...modalMetaBase,
      budget: {
        maxLines,
        ...(maxBytes ? { maxBytes } : {}),
        steps: currentSteps,
        keptLines: keptLinesCount,
        totalLines: allLines.length,
        omittedLines: Math.max(0, allLines.length - keptLinesCount),
        ...(parsedFocus ? { focusQuery: parsedFocus.raw, focusMatches: pFocus.length } : {}),
        ...(fullResultPath ? { fullResultPath } : {}),
        hint: fullResultPath
          ? (isTextSpill
              ? 'Outline was compressed to fit budget. fullResultPath is a line-oriented plain text (.txt) file; read by line range or grep it directly, or use find/focusQuery.'
              : 'Outline was compressed to fit budget. Read fullResultPath for all lines, or use find for a specific control.')
          : 'Outline was prioritized to keep actionable controls and parent semantic anchors.',
      },
    };
  };

  // Check if Pass 1 fits maxBytes and maxLines.
  let cachedSpillPath = null;
  const ensureSpilled = async () => {
    if (cachedSpillPath !== null || typeof save !== 'function') return cachedSpillPath;
    if (save === spillText) {
      cachedSpillPath = await spillText(fullText, {
        title: effectiveTitle,
        url: effectiveUrl,
        totalLines: allLines.length,
      });
    } else {
      cachedSpillPath = await save({
        header,
        url: effectiveUrl,
        title: effectiveTitle,
        totalLines: allLines.length,
        text: fullText,
      });
    }
    return cachedSpillPath;
  };
  const pass1Meta = makeMeta(keptCountPass1, null, steps);
  if (displayLines.length <= maxLines && (!maxBytes || bytesOf({ meta: pass1Meta, text: renderedText }) <= maxBytes)) {
    let fullResultPath = null;
    if (allLines.length > keptCountPass1 && typeof save === 'function') {
      fullResultPath = await ensureSpilled();
      steps.push('spill');
    }
    const finalMeta = makeMeta(keptCountPass1, fullResultPath, steps);
    if (!maxBytes || bytesOf({ meta: finalMeta, text: renderedText }) <= maxBytes) {
      return {
        lines: displayLines,
        allLines,
        text: renderedText,
        truncated: keptCountPass1 < allLines.length,
        meta: finalMeta,
        budget: finalMeta.budget,
        ...invisibleMeta,
      };
    }
  }

  // Pass 2: Hard byte/line cut with single spill() of full allLines (no duplicate disk write).
  const fullResultPath = await ensureSpilled();
  if (!steps.includes('cut')) steps.push('cut');

  // Build O(N) flat index list + bundle boundary offsets so binary search
  // never tears an actionable element away from its parent semantic container
  // and avoids O(N^2) prefix Set cloning.
  const orderedUnique = [];
  const bundleEndOffsets = [];
  const running = new Set();
  for (const bundle of seedBundles) {
    let addedAny = false;
    for (const idx of bundle) {
      if (!running.has(idx)) {
        running.add(idx);
        orderedUnique.push(idx);
        addedAny = true;
      }
    }
    if (addedAny) bundleEndOffsets.push(orderedUnique.length);
    if (running.size >= maxLines) break;
  }

  const evalCandidate = endOffset => {
    const set = new Set(orderedUnique.slice(0, endOffset));
    const rawCollapsed = collapseOmittedRuns(renderSourceLines, set, collapseOpts);
    const candFold = applyDisplayFold(rawCollapsed);
    const collapsed = candFold.changed ? candFold.lines : rawCollapsed;
    const candSteps = candFold.changed && !steps.includes('homogeneousSiblingFold')
      ? [...steps, 'homogeneousSiblingFold']
      : steps;
    const text = formatText(collapsed);
    const meta = makeMeta(Math.max(0, set.size - candFold.omittedSourceLineCount), fullResultPath, candSteps);
    return { collapsed, text, meta, bytes: bytesOf({ meta, text }) };
  };

  let best = null;
  let low = 0;
  let high = bundleEndOffsets.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const cand = evalCandidate(bundleEndOffsets[mid]);
    const fitsLines = cand.collapsed.length <= maxLines;
    const fitsBytes = !maxBytes || cand.bytes <= maxBytes;
    if (fitsLines && fitsBytes) {
      best = cand;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  if (best) {
    return {
      lines: best.collapsed,
      allLines,
      text: best.text,
      truncated: true,
      meta: best.meta,
      budget: best.meta.budget,
      ...invisibleMeta,
    };
  }

  // Extreme small maxBytes fallback: fileOnly pointer.
  const fileOnlySteps = [...steps, 'fileOnly'];
  const isFileOnlyTextSpill = typeof fullResultPath === 'string' && fullResultPath.endsWith('.txt');
  const fileOnlyMeta = {
    ...effectiveMetaBase,
    truncated: true,
    truncationReason: 'maxBytes',
    budget: {
      maxLines,
      ...(maxBytes ? { maxBytes } : {}),
      steps: fileOnlySteps,
      keptLines: 0,
      totalLines: allLines.length,
      omittedLines: allLines.length,
      fullResultPath,
      hint: isFileOnlyTextSpill
        ? 'Read fullResultPath (line-oriented plain text .txt) by line range or grep for the complete browser outline.'
        : 'Read fullResultPath for the complete browser outline.',
    },
  };
  return {
    lines: [],
    allLines,
    text: '',
    truncated: true,
    meta: fileOnlyMeta,
    budget: fileOnlyMeta.budget,
    ...invisibleMeta,
  };
}

export function computeScrollMetrics(layoutViewport = {}, contentSize = {}) {
  const pageX = Number(layoutViewport.pageX ?? layoutViewport.scrollX ?? 0) || 0;
  const pageY = Number(layoutViewport.pageY ?? layoutViewport.scrollY ?? 0) || 0;
  const clientWidth = Math.max(0, Number(layoutViewport.clientWidth ?? layoutViewport.width ?? 0) || 0);
  const clientHeight = Math.max(0, Number(layoutViewport.clientHeight ?? layoutViewport.height ?? 0) || 0);
  const contentWidth = Math.max(clientWidth, Number(contentSize.width ?? contentSize.scrollWidth ?? clientWidth) || 0);
  const contentHeight = Math.max(clientHeight, Number(contentSize.height ?? contentSize.scrollHeight ?? clientHeight) || 0);
  const maxScrollY = Math.max(0, contentHeight - clientHeight);
  const percentY = maxScrollY <= 0
    ? 100
    : Math.min(100, Math.max(0, Math.round((pageY / maxScrollY) * 100)));

  return {
    x: Math.round(pageX),
    y: Math.round(pageY),
    scrollWidth: Math.round(contentWidth),
    scrollHeight: Math.round(contentHeight),
    clientWidth: Math.round(clientWidth),
    clientHeight: Math.round(clientHeight),
    percentY,
    atTop: pageY <= 2,
    atBottom: maxScrollY <= 2 || pageY + clientHeight >= contentHeight - 2,
  };
}

export function buildCoverageMeta({
  scope = 'full',
  totalLines = 0,
  keptLines = 0,
  truncated = false,
  omitted = [],
  scroll = undefined,
  viewportCounts = undefined,
  frames = undefined,
  hasScrollableContainers = false,
  scrollableContainers = null,
  url = undefined,
  pageUrl = undefined,
  isBlank = undefined,
} = {}) {
  const validScopes = new Set(['full', 'viewport', 'subtree', 'content']);
  const normalizedScope = validScopes.has(scope) ? scope : 'full';
  const total = Math.max(0, Math.trunc(Number(totalLines) || 0));
  const kept = Math.max(0, Math.trunc(Number(keptLines) || 0));
  const isTruncated = Boolean(truncated) || kept < total;

  const omittedList = Array.isArray(omitted)
    ? omitted.map(item => String(item ?? '').trim()).filter(Boolean)
    : [];
  if (isTruncated && !omittedList.includes('budget')) {
    omittedList.push('budget');
  }
  const rawUrl = url !== undefined ? url : pageUrl;
  const hasExplicitBlank = isBlank === true || (rawUrl !== undefined && isBlankPageUrl(rawUrl));
  const isEmptyNonBlank = total === 0 && !hasExplicitBlank;
  if (isEmptyNonBlank && !omittedList.includes('empty_outline_non_blank')) {
    omittedList.push('empty_outline_non_blank');
  }
  if (frames && Array.isArray(frames.unreadReasons)) {
    for (const reason of frames.unreadReasons) {
      const clean = String(reason ?? '').trim();
      if (clean && !omittedList.includes(clean)) omittedList.push(clean);
    }
  }
  const dedupOmitted = [...new Set(omittedList)];
  const unreadFrames = frames && Number.isFinite(Number(frames.unread)) ? Math.max(0, Number(frames.unread)) : 0;
  const complete = !isTruncated && dedupOmitted.length === 0 && unreadFrames === 0;
  const hasScrollable = Boolean(hasScrollableContainers) || hasNonEmptyScrollableContainers(scrollableContainers);
  const omittedLines = Math.max(0, total - kept);

  let compactFrames;
  if (frames && typeof frames === 'object') {
    const unreadReasons = Array.isArray(frames.unreadReasons)
      ? [...new Set(frames.unreadReasons.map(r => String(r ?? '').trim()).filter(Boolean))]
      : [];
    const detachedFallback = Number(frames.detachedFrameOwnerFallback);
    const ssoQrIframeDetected = frames.ssoQrIframeDetected === true;
    const ssoQrHost = ssoQrIframeDetected && typeof frames.ssoQrHost === 'string' && frames.ssoQrHost.trim()
      ? frames.ssoQrHost.trim()
      : '';
    compactFrames = {
      total: Math.max(0, Math.trunc(Number(frames.total) || 0)),
      read: Math.max(0, Math.trunc(Number(frames.read) || 0)),
      unread: unreadFrames,
      ...(unreadReasons.length > 0 ? { unreadReasons } : {}),
      ...(Number.isFinite(detachedFallback) && detachedFallback > 0
        ? { detachedFrameOwnerFallback: Math.trunc(detachedFallback) }
        : {}),
      ...(ssoQrIframeDetected ? { ssoQrIframeDetected: true } : {}),
      ...(ssoQrHost ? { ssoQrHost } : {}),
    };
  }

  return {
    scope: normalizedScope,
    complete,
    ...(normalizedScope === 'full' && complete
      ? { note: hasScrollable ? SCROLLABLE_CONTAINERS_NOTE : 'full-DOM complete (includes below-fold text)' }
      : {}),
    omitted: dedupOmitted,
    totalLines: total,
    ...(kept !== total || isTruncated ? { keptLines: kept } : {}),
    ...(omittedLines > 0 ? { omittedLines } : {}),
    ...(isTruncated ? { truncated: true } : {}),
    ...(scroll ? { scroll } : {}),
    ...(viewportCounts ? { viewportCounts } : {}),
    ...(compactFrames ? { frames: compactFrames } : {}),
  };
}
