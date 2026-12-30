// Browser <-> Desktop OS native dialog classification, modal focus relay lock,
// and strict #32770 file path validation fence.
// Zero third-party runtime dependencies; Node.js >= 22 ESM.
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { EXECUTABLE_OR_MACRO_EXTENSIONS } from './artifact-bridge.mjs';
import { normalizeTabKey } from './shared-utils.mjs';

export const OS_DIALOG_KINDS = Object.freeze([
  'file_open',
  'file_save',
  'confirm_overwrite',
  'confirm_exit',
  'confirm_choice',
  'external_protocol',
  'print_dialog',
]);

export const BROWSER_OS_DIALOG_OPEN_CODE = 'BROWSER_OS_DIALOG_OPEN';
export const NATIVE_DIALOG_PATH_DENIED_CODE = 'WCU_NATIVE_DIALOG_PATH_DENIED';
export const DEFAULT_MODAL_RELAY_TTL_MS = 120000;
export const WPS_CLOUD_TO_LOCAL_GUIDANCE =
  'WPS Save As defaults to WPS Cloud; click localSwitchControl (本地文件/此电脑/浏览) to switch to local storage before setting a local file path.';
export const OFFICE_BACKSTAGE_F12_GUIDANCE =
  'Microsoft Office Backstage Save As view detected (no Win32 #32770 dialog); press F12 to open the classic local #32770 Save As dialog directly in 1 step.';

export const NATIVE_DIALOG_EXECUTABLE_EXTENSIONS = EXECUTABLE_OR_MACRO_EXTENSIONS;

const EXECUTABLE_EXT_SET = new Set(NATIVE_DIALOG_EXECUTABLE_EXTENSIONS);
const SHORT_NAME_HIGH_RISK_EXTS = new Set([
  '.doc', '.xls', '.ppt', '.dot', '.xlt', '.psm', '.psd', '.app', '.lib', '.sea',
]);
const SHORT_NAME_SEGMENT_RE = /^([A-Za-z0-9_!#$%&'()\-\^{}]{1,6})~([1-9]\d*)(?:\.([^\\/.]{1,3}))?$/;

export const SAVE_DIALOG_BUTTON_ROLES = Object.freeze([
  'save_confirm',
  'cancel',
  'overwrite_confirm',
  'other',
]);

export const DEFAULT_BLOCKED_SYSTEM_DIRS = Object.freeze([
  'C:\\Windows',
  'C:\\Windows\\System32',
  'C:\\Windows\\SysWOW64',
  'C:\\Program Files',
  'C:\\Program Files (x86)',
  'C:\\ProgramData',
  'C:\\Recovery',
  'C:\\$Recycle.Bin',
  'C:\\System Volume Information',
]);

const DEFAULT_SENSITIVE_DIR_PATTERNS = Object.freeze([
  /^[a-z]:\\windows(?:\\|$)/i,
  /^[a-z]:\\window~[1-9]\d*(?:\\|$)/i,
  /^[a-z]:\\program files(?: \(x86\))?(?:\\|$)/i,
  /^[a-z]:\\progra~[1-9]\d*(?:\\|$)/i,
  /^[a-z]:\\programdata(?:\\|$)/i,
  /^[a-z]:\\recovery(?:\\|$)/i,
  /^[a-z]:\\\$recycle\.bin(?:\\|$)/i,
  /^[a-z]:\\system volume information(?:\\|$)/i,
  /^[a-z]:\\users\\[^\\]+\\appdata\\roaming\\microsoft\\windows\\start menu\\programs\\startup(?:\\|$)/i,
  /^[a-z]:\\users\\[^\\]+\\appdata\\(?:local|roaming)\\microsoft\\(?:credentials|protect|vault|crypto)(?:\\|$)/i,
  /^[a-z]:\\users\\[^\\]+\\\.(?:ssh|aws|gnupg|kube)(?:\\|$)/i,
]);

const WINDOWS_RESERVED_DEVICE_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const DEVICE_NAMESPACE_RE = /^(?:[\\/]{2}[?.][\\/]|[\\/]\?\?[\\/])/;
const UNC_PREFIX_RE = /^(?:[\\/]{2})/;
const NETWORK_FILE_URL_RE = /^file:\/\/(?!\/|localhost(?:\/|$))/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WILDCARD_CHAR_RE = /[*?]/;

const MAIN_BROWSER_TITLE_SUFFIX_RE = /\s[-–—]\s(?:Google Chrome|Microsoft\u200b?\s*Edge|Mozilla Firefox|Brave|Chromium|Opera|Vivaldi)(?:\s*\([^)]*\))?\s*$/i;
const BROWSER_WINDOW_CLASS_RE = /^(?:Chrome_WidgetWin_\d+|MozillaDialogClass|MozillaWindowClass)$/i;
const BROWSER_PROCESS_RE = /(?:^|[\\/])(?:chrome|msedge|edge|firefox|brave|chromium|opera|vivaldi)(?:\.exe)?$/i;

const OVERWRITE_TITLE_RE = /(?:confirm\s+save\s+as|confirm\s+(?:file\s+)?replace|replace\s+or\s+skip\s+files|replace\s+(?:existing\s+)?file|overwrite\s+(?:existing\s+)?file|file\s+already\s+exists|确认另存为|确认替换|确认覆盖|替换或跳过文件|覆盖确认|覆盖提示|是否覆盖|文件已存在)/i;
const OVERWRITE_BODY_RE = /(?:already\s+exists[\s\S]{0,80}(?:replace|overwrite)|do\s+you\s+want\s+to\s+replace\s+it|已存在[\s\S]{0,40}(?:替换|覆盖)|要替换它吗|是否要替换|是否覆盖|确定要覆盖|文件已存在)/i;
const OVERWRITE_EXISTS_ONLY_RE = /(?:already\s+exists|已存在)/i;

const OFFICE_PROCESS_RE = /(?:^|[\\/])(?:winword|excel|powerpnt|msaccess|mspub|visio)(?:\.exe)?$/i;
const OFFICE_FRAME_CLASS_RE = /^(?:opusapp|xlmain|pptframeclass|nuidialog)$/i;
const OFFICE_BACKSTAGE_CLASS_RE = /^(?:netuihwnd|netuihwndelement|backstageview|netuifullpageuiwindow)$/i;
const OFFICE_MAIN_DOC_TITLE_SUFFIX_RE = /\s[-–—]\s*(?:Microsoft\s+)?(?:Word|Excel|PowerPoint|Office)(?:\s*\([^)]*\))?\s*$/i;
const OFFICE_BACKSTAGE_SAVE_AS_RE = /(?:\bsave\s+as\b|\bsave\s+a\s+copy\b|\bplacetabsaveas\b|\bsaveas\b|另存为|保存副本)/i;
const OFFICE_BACKSTAGE_AUX_SAVE_HINT_RE = /^(?:browse|this\s+pc|onedrive(?:\s*[-–—]\s*.*)?|add\s+a\s+place|more\s+options\.\.\.|浏览|这台电脑|此电脑|添加位置|更多选项\.\.\.)$/i;
const FILE_TYPE_COMBO_LABEL_RE = /^(?:save\s+as\s+type|file\s+type|保存类型|文件类型|保存格式|格式)\s*[:：]?$/i;
const ALL_FILES_FILTER_RE = /(?:all\s+files|所有文件|全部文件|\*\.\*)/i;

const PRINT_TITLE_RE = /^(?:print|print\s+preview|page\s+setup|print\s+setup|打印|打印预览|页面设置|打印设置|打印机设置|打印文档|打印页面)(?:\s*[-–—:：].*)?$/i;
const PRINT_PROCESS_RE = /(?:^|[\\/])(?:printdialog|printdialoghost|splwow64)(?:\.exe)?$/i;
const PRINT_STAGE2_PROCESS_RE = /(?:^|[\\/])(?:splwow64|printdialog|printdialoghost)(?:\.exe)?$/i;
const PRINT_OUTPUT_SAVE_TITLE_RE = /(?:save\s+print\s+output\s+as|将打印输出另存为|将打印输出保存为|保存打印输出为)/i;
const PRINT_BODY_RE = /(?:print\s+preview|destination\s*printer|select\s+printer|copies\s*:|microsoft\s+print\s+to\s+pdf|wps\s*pdf|save\s+as\s+pdf|打印预览|目标打印机|选择打印机|打印份数|页面范围|打印范围|页码范围|双面打印|纸张大小|导出为\s*pdf|打印为\s*pdf)/i;
const PRINT_BUTTON_RE = /^(?:print|打印)$/i;
const VIRTUAL_PDF_PRINTER_RE = /(?:microsoft\s+print\s+to\s+pdf|wps\s*pdf(?:\s*(?:printer|虚拟打印机))?|save\s+(?:as|to)\s+pdf|print\s+to\s+pdf|export\s+(?:as|to)\s+pdf|导出为\s*pdf|打印为\s*pdf|打印到\s*pdf|另存为\s*pdf|保存为\s*pdf)/i;
const VIRTUAL_PDF_EXACT_DEST_RE = /^(?:(?:printer|destination|目标打印机|打印机)\s*[:：]\s*)?(?:microsoft\s+print\s+to\s+pdf|wps\s*pdf(?:\s*(?:printer|虚拟打印机))?|save\s+(?:as|to)\s+pdf|print\s+to\s+pdf|export\s+(?:as|to)\s+pdf|导出为\s*pdf|打印为\s*pdf|打印到\s*pdf|另存为\s*pdf|保存为\s*pdf)$/i;
const PHYSICAL_PRINTER_HINT_RE = /(?:\b(?:hp\b|hewlett[- ]packard|laserjet|officejet|deskjet|envy\s+\d|canon\b|imagerunner|pixma|epson\b|brother\b|xerox\b|ricoh\b|kyocera\b|konica\b|minolta\b|lexmark\b|samsung\b|sharp\b|toshiba\b|oki\b|pantum\b|zebra\b|dymo\b|fax\b|copier|plotter|physical\s+printer|network\s+printer|usb\s+printer|thermal\s+printer)|\\\\[a-z0-9_.-]+\\|实体打印机|物理打印机|网络打印机)/i;
const PRINTER_DEST_PREFIX_RE = /^(?:printer|destination|printer\s+name|目标打印机|打印机|打印机名称)\s*[:：]\s*(.+)$/i;
const PRINTER_LIST_ITEM_CONTROL_TYPES = new Set(['listitem', 'dataitem', 'combobox']);
const PRINTER_DROPDOWN_OR_LIST_TYPES = new Set(['listitem', 'dataitem', 'menuitem', 'option']);
const PRINTER_HEADER_CONTROL_TYPES = new Set(['text', 'header', 'titlebar']);
const PRINTER_SELECTOR_LABEL_RE = /(?:printer|destination|name|打印机|目标打印机|选择打印机|名称)/i;

const WPS_PROCESS_RE = /(?:^|[\\/])(?:wps|et|wpp|wpsoffice|wpspdf)(?:\.exe)?$/i;
const QT_FILE_DIALOG_CLASS_RE = /^(?:kfiledialog|qdialog|qt\d+qwindow\w*)$/i;
const WPS_MAIN_TITLE_SUFFIX_RE = /\s[-–—]\s*(?:WPS\s*(?:Office|文字|表格|演示|PDF|Writer|Spreadsheets|Presentation)|Kingsoft)(?:\s*\([^)]*\))?\s*$/i;
const WPS_CLOUD_DEFAULT_RE = /(?:wps\s*云文档|云空间|我的云空间|我的云文档|保存到云端|wps\s*cloud|wps\s*云盘|云盘|团队文档|轻文档)/i;
const WPS_LOCAL_SWITCH_CONTROL_TYPES = new Set([
  'button', 'tabitem', 'listitem', 'hyperlink', 'menuitem', 'treeitem', 'radiobutton', 'checkbox',
]);
const WPS_LOCAL_SWITCH_RE = /^(?:本地|本地文件|此电脑|这台电脑|本地保存|存到本地|保存到本地|保存到电脑|浏览本地|浏览本地文件|切换本地|切换本地保存|浏览|我的电脑|电脑|local\s+files?|save\s+locally|this\s+pc|my\s+computer|browse(?:\s+local)?|computer)(?:\.{3}|…)?$/i;
const WPS_LOCAL_SWITCH_SUBSTR_RE = /(?:本地文件|本地保存|存到本地|保存到本地|浏览本地|切换本地|我的电脑|此电脑|这台电脑|save\s*locally|local\s*files?|this\s*pc|my\s*computer)/i;
const WPS_LOCAL_SWITCH_ID_RE = /(?:^|[_-])(?:localswitch|btnlocal|tablocal|btn_local|tab_local|local_switch)(?:$|[_-])/i;
const WPS_LOCAL_DRIVE_PATH_RE = /(?:^|[\s:：/\\(（"'])[A-Za-z]:[\\/]/;
const WPS_PATH_LABEL_RE = /^(?:address|path|location|save\s+in|地址|路径|位置|当前路径|保存到|保存位置)\s*[:：]/i;
const WPS_PATH_CONTROL_TYPES = new Set(['edit', 'combobox', 'toolbar', 'text', 'statusbar', 'header']);

const EXTERNAL_PROTOCOL_SCHEME_RE = /\b(weixin|wxwork|feishu|lark|dingtalk|zoommtg|zoomus|vscode|vscode-insiders|cursor|msteams|slack|tg|telegram|discord|mailto|tel|tencent|obsidian|notion|figma|steam|spotify|itms-apps|wps|thunder|baiduyun|zotero|ms-[a-z0-9-]+):(?:\/\/)?/i;
const EXTERNAL_PROTOCOL_ZH_TITLE_RE = /要打开\s*([^\r\n？?]{1,60}?)\s*吗[？?]?/;
const EXTERNAL_PROTOCOL_EN_APP_RE = /\bopen\s+([^\r\n]{1,60}?)\s+application\b/i;
const EXTERNAL_PROTOCOL_KNOWN_APP_RE = /\bopen\s+(wechat|feishu|lark|dingtalk|zoom(?:\s+meetings)?|visual\s+studio\s+code|vs\s*code|cursor|microsoft\s+(?:excel|word|powerpoint|outlook|teams)|excel|word|powerpoint|outlook|obsidian|notion|figma|slack|teams|telegram|discord|spotify|steam|external\s+app(?:lication)?)\b/i;
const EXTERNAL_PROTOCOL_ZH_KNOWN_APP_RE = /打开\s*(微信|企业微信|飞书|钉钉|腾讯会议|Zoom(?:\s*Meetings)?|VS\s*Code|Visual\s*Studio\s*Code|Cursor|Microsoft\s*(?:Excel|Word|PowerPoint|Outlook)|Excel|Word|PowerPoint|Outlook|邮件|Obsidian|Notion|Figma|Slack|Teams|Telegram|Discord|迅雷|百度网盘|WPS)/i;
const EXTERNAL_PROTOCOL_PROMPT_BODY_RE = /(?:wants\s+to\s+open\s+this\s+application|is\s+trying\s+to\s+open\s+|always\s+allow\s+.+\s+to\s+open\s+links\s+of\s+this\s+type|\blaunch\s+application\b|\bexternal\s+protocol\b|此站点正尝试打开|该网站正尝试打开|本网站正尝试打开|此网站正尝试打开|想打开此应用|始终允许.+打开此类链接|打开外部应用|启动应用程序)/i;
const EXTERNAL_PROTOCOL_GENERIC_OPEN_Q_RE = /^\s*open\s+([^\r\n?]{1,60})\?\s*$/i;

const SAVE_TITLE_RE = /(?:save\s+as|save\s+file|save\s+.*output|save\s+to|export\s+as|export\s+file|print\s+to\s+pdf|另存为|保存文件|保存为|保存副本|将文件保存为|将.*另存为|导出文件|导出为(?:\s*pdf)?|导出数据|保存为\s*pdf|打印到\s*pdf|^save$|^保存$)/i;
const OPEN_TITLE_RE = /(?:^open\b|open\s+file|choose\s+file|select\s+file|select\s+folder|file\s+upload|upload\s+file|attach\s+file|browse|打开|选择文件|选择要打开的文件|选择文件夹|选取文件夹|选择要上传的文件|选择导入文件|导入文件|上传文件|选取文件|浏览文件)/i;

const SAVE_BUTTON_RE = /^(?:(?:save|save\s+as|export)\b|保存|另存为|导出)/i;
const SAVE_CONFIRM_EXACT_RE = /^(?:save(?:\s+as)?|export|保存|另存为|导出|确定|确认保存|ok)$/i;
const OPEN_BUTTON_RE = /^(?:(?:open|select|choose|select\s+folder|upload|attach|insert|add)\b|打开|选择|选择文件夹|上传|插入|添加)/i;
const CANCEL_BUTTON_RE = /^(?:cancel|close|don'?t\s+(?:open|save|replace|overwrite)|no|abort|dismiss|取消|关闭|不打开|不保存|不替换|不覆盖|拒绝|放弃|否)$/i;
const OVERWRITE_CONFIRM_BUTTON_RE = /^(?:yes|replace(?:\s+(?:it|(?:the\s+|existing\s+)?file))?|overwrite(?:\s+(?:it|(?:the\s+|existing\s+)?file))?|是|替换(?:文件)?|覆盖(?:文件)?|确认覆盖|确认替换)$/i;
const FILENAME_LABEL_RE = /^(?:file\s*name|文件名)\s*[:：]?$/i;
const NON_BUTTON_CONTROL_TYPES = new Set([
  'edit', 'combobox', 'listitem', 'treeitem', 'menuitem', 'toolbar',
  'checkbox', 'radiobutton', 'tabitem', 'pane', 'group', 'document', 'text',
]);
const ADDRESS_LABEL_RE = /^(?:address|地址)\s*[:：]/i;
const SEARCH_LABEL_RE = /^(?:search|搜索)/i;

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function stripMnemonic(value) {
  return cleanText(value)
    .replace(/&/g, '')
    .replace(/[:：]\s*$/g, '')
    .replace(/[（(]\s*[A-Za-z]\s*[）)]\s*$/g, '')
    .replace(/[:：]\s*$/g, '')
    .trim();
}

function normalizeControlType(raw) {
  return cleanText(raw).replace(/^ControlType\./i, '').toLowerCase();
}

function isShortControlId(value) {
  const text = cleanText(value);
  if (!text) return false;
  if (/^uia:/i.test(text)) return false;
  return /^(?:\d+|CommandButton_\d+|FileNameControlHost|FileTypeControlHost|SearchEditBox|[A-Za-z][A-Za-z0-9_.-]{0,63})$/.test(text);
}

function extractControlCanonicalId(ctrl) {
  if (!ctrl || typeof ctrl !== 'object') return '';
  for (const field of ['automationId', 'controlId', 'dlgCtrlId', 'ctrlId']) {
    const val = ctrl[field];
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      return String(val).trim();
    }
  }
  if (ctrl.id !== undefined && ctrl.id !== null && isShortControlId(ctrl.id)) {
    return String(ctrl.id).trim();
  }
  return '';
}

function extractElementId(ctrl) {
  if (!ctrl || typeof ctrl !== 'object') return null;
  if (typeof ctrl.elementId === 'string' && ctrl.elementId.trim()) return ctrl.elementId.trim();
  if (typeof ctrl.id === 'string' && ctrl.id.trim() && /^uia:/i.test(ctrl.id.trim())) return ctrl.id.trim();
  return null;
}

function normalizeControlEntry(ctrl, ancestorList = []) {
  const className = cleanText(ctrl.className ?? ctrl.windowClass ?? '');
  const controlType = normalizeControlType(ctrl.controlType ?? '');
  const canonicalId = extractControlCanonicalId(ctrl);
  const automationId = ctrl.automationId !== undefined && ctrl.automationId !== null
    ? cleanText(ctrl.automationId)
    : canonicalId;
  const controlId = ctrl.controlId ?? ctrl.dlgCtrlId ?? ctrl.ctrlId ?? null;
  const controlIdStr = controlId !== undefined && controlId !== null && String(controlId).trim() !== ''
    ? String(controlId).trim()
    : '';
  const elementId = extractElementId(ctrl);
  const name = cleanText(ctrl.name ?? ctrl.text ?? ctrl.label ?? ctrl.title ?? '');
  const value = cleanText(ctrl.value ?? '');
  const parentAutomationId = cleanText(ctrl.parentAutomationId ?? ctrl.parentId ?? '');
  const parentClassName = cleanText(ctrl.parentClassName ?? '');
  const parentControlId = ctrl.parentControlId !== undefined && ctrl.parentControlId !== null
    ? cleanText(ctrl.parentControlId)
    : '';
  const pathStr = cleanText(ctrl.path ?? ctrl.ancestorPath ?? '');
  const rawAncestors = Array.isArray(ctrl.ancestors) ? ctrl.ancestors : [];
  const rawAncestorIds = Array.isArray(ctrl.ancestorIds) ? ctrl.ancestorIds : [];
  const rawAncestorClasses = Array.isArray(ctrl.ancestorClasses) ? ctrl.ancestorClasses : [];

  const allAncestorIds = new Set();
  const allAncestorClasses = new Set();

  if (parentAutomationId) allAncestorIds.add(parentAutomationId.toLowerCase());
  if (parentControlId) allAncestorIds.add(parentControlId.toLowerCase());
  if (parentClassName) allAncestorClasses.add(parentClassName.toLowerCase());

  for (const anc of ancestorList) {
    if (anc.canonicalId) allAncestorIds.add(anc.canonicalId.toLowerCase());
    if (anc.automationId) allAncestorIds.add(anc.automationId.toLowerCase());
    if (anc.controlIdStr) allAncestorIds.add(anc.controlIdStr.toLowerCase());
    if (anc.className) allAncestorClasses.add(anc.className.toLowerCase());
  }
  for (const anc of rawAncestors) {
    if (typeof anc === 'string' && anc.trim()) {
      allAncestorIds.add(anc.trim().toLowerCase());
      allAncestorClasses.add(anc.trim().toLowerCase());
    } else if (anc && typeof anc === 'object') {
      const aid = extractControlCanonicalId(anc);
      if (aid) allAncestorIds.add(aid.toLowerCase());
      if (anc.className) allAncestorClasses.add(cleanText(anc.className).toLowerCase());
    }
  }
  for (const id of rawAncestorIds) {
    if (id !== undefined && id !== null && String(id).trim()) allAncestorIds.add(String(id).trim().toLowerCase());
  }
  for (const cls of rawAncestorClasses) {
    if (cls !== undefined && cls !== null && String(cls).trim()) allAncestorClasses.add(String(cls).trim().toLowerCase());
  }
  if (pathStr) {
    for (const seg of pathStr.split(/[\\/|>]+/)) {
      const trimmed = seg.trim().toLowerCase();
      if (trimmed) {
        allAncestorIds.add(trimmed);
        allAncestorClasses.add(trimmed);
      }
    }
  }

  return {
    raw: ctrl,
    id: canonicalId || elementId || (ctrl.id !== undefined && ctrl.id !== null ? cleanText(ctrl.id) : ''),
    canonicalId,
    automationId,
    controlId: controlIdStr || null,
    controlIdStr,
    elementId,
    nativeWindowHandle: ctrl.nativeWindowHandle ?? ctrl.hwnd ?? ctrl.handle ?? null,
    className,
    classLower: className.toLowerCase(),
    controlType,
    name,
    strippedName: stripMnemonic(name),
    value,
    parentAutomationId: parentAutomationId || (ancestorList.length ? ancestorList[ancestorList.length - 1].automationId : ''),
    parentClassName: parentClassName || (ancestorList.length ? ancestorList[ancestorList.length - 1].className : ''),
    ancestorIds: allAncestorIds,
    ancestorClasses: allAncestorClasses,
  };
}

function flattenControls(controls) {
  const result = [];
  const visited = new WeakSet();

  const walk = (list, ancestors) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      if (visited.has(item)) continue;
      visited.add(item);
      const normalized = normalizeControlEntry(item, ancestors);
      result.push(normalized);
      const nextAncestors = [...ancestors, normalized];
      if (Array.isArray(item.children) && item.children.length) walk(item.children, nextAncestors);
      if (Array.isArray(item.controls) && item.controls.length) walk(item.controls, nextAncestors);
      if (Array.isArray(item.descendants) && item.descendants.length) walk(item.descendants, nextAncestors);
    }
  };

  walk(controls, []);
  return result;
}

function summarizeMatchedControl(ctrl) {
  if (!ctrl) return null;
  return {
    id: ctrl.canonicalId || ctrl.id || null,
    automationId: ctrl.automationId || null,
    controlId: ctrl.controlId,
    elementId: ctrl.elementId,
    className: ctrl.className || null,
    controlType: ctrl.controlType || null,
    name: ctrl.name || null,
    nativeWindowHandle: ctrl.nativeWindowHandle,
    parentAutomationId: ctrl.parentAutomationId || null,
  };
}

function isEditControl(ctrl) {
  return ctrl.classLower === 'edit' || ctrl.controlType === 'edit';
}

function isButtonControl(ctrl) {
  return ctrl.classLower === 'button' || ctrl.controlType === 'button';
}

function isToolbarOrAddressBar(ctrl) {
  if (ctrl.classLower === 'toolbarwindow32' || ctrl.controlType === 'toolbar') return true;
  if (ADDRESS_LABEL_RE.test(ctrl.name)) return true;
  if (ctrl.ancestorClasses.has('rebarwindow32') || ctrl.ancestorClasses.has('travelband') || ctrl.ancestorClasses.has('breadcrumb parent') || ctrl.ancestorClasses.has('address band root')) {
    if (!ctrl.ancestorIds.has('filenamecontrolhost') && !ctrl.ancestorClasses.has('floatnotifysink')) {
      return true;
    }
  }
  return false;
}

function isSearchControl(ctrl) {
  if (ctrl.canonicalId.toLowerCase() === 'searcheditbox') return true;
  if (ctrl.ancestorClasses.has('directsearchbox') || ctrl.ancestorClasses.has('universalSearchBand'.toLowerCase())) return true;
  if (SEARCH_LABEL_RE.test(ctrl.strippedName) && !FILENAME_LABEL_RE.test(ctrl.strippedName)) return true;
  return false;
}

function hasVistaFileNameHostAncestor(ctrl) {
  return (
    ctrl.ancestorIds.has('filenamecontrolhost') ||
    ctrl.ancestorClasses.has('floatnotifysink') ||
    ctrl.parentAutomationId.toLowerCase() === 'filenamecontrolhost' ||
    ctrl.parentClassName.toLowerCase() === 'floatnotifysink'
  );
}

function hasOpen1148Ancestor(ctrl) {
  return (
    ctrl.ancestorIds.has('1148') ||
    ctrl.ancestorClasses.has('comboboxex32') ||
    ctrl.parentAutomationId === '1148' ||
    ctrl.parentClassName.toLowerCase() === 'comboboxex32'
  );
}

function controlHasId(ctrl, targetId) {
  const wanted = String(targetId).toLowerCase();
  return (
    ctrl.canonicalId.toLowerCase() === wanted ||
    ctrl.automationId.toLowerCase() === wanted ||
    ctrl.controlIdStr.toLowerCase() === wanted
  );
}

function emptyClassification(reason = 'not_os_dialog') {
  return {
    kind: 'none',
    isModal: false,
    requiresHumanHandoff: false,
    recommendedControls: {
      filenameInputId: null,
      confirmButtonId: null,
      cancelButtonId: null,
    },
    reason,
  };
}

function findFileTypeCombo(controls) {
  const isCombo = c =>
    c.classLower === 'combobox' ||
    c.classLower === 'comboboxex32' ||
    c.controlType === 'combobox';
  return (
    controls.find(c => isCombo(c) && (controlHasId(c, 'FileTypeControlHost') || c.ancestorIds.has('filetypecontrolhost') || c.parentAutomationId.toLowerCase() === 'filetypecontrolhost')) ??
    controls.find(c => isCombo(c) && controlHasId(c, '1136')) ??
    controls.find(c => isCombo(c) && FILE_TYPE_COMBO_LABEL_RE.test(c.strippedName)) ??
    controls.find(c => controlHasId(c, 'FileTypeControlHost') && !isToolbarOrAddressBar(c)) ??
    null
  );
}

function extractFileTypeComboText(comboCtrl) {
  if (!comboCtrl) return '';
  if (comboCtrl.value) return comboCtrl.value;
  if (comboCtrl.name && /\*\.[A-Za-z0-9]/.test(comboCtrl.name)) return comboCtrl.name;
  return '';
}

function detectOfficeAppName(processName, className, title) {
  const proc = cleanText(processName).toLowerCase();
  const cls = cleanText(className).toLowerCase();
  if (/(?:^|[\\/])winword(?:\.exe)?$/.test(proc) || cls === 'opusapp') return 'word';
  if (/(?:^|[\\/])excel(?:\.exe)?$/.test(proc) || cls === 'xlmain') return 'excel';
  if (/(?:^|[\\/])powerpnt(?:\.exe)?$/.test(proc) || cls === 'pptframeclass') return 'powerpoint';
  if (OFFICE_PROCESS_RE.test(proc) || OFFICE_FRAME_CLASS_RE.test(cls) || OFFICE_BACKSTAGE_CLASS_RE.test(cls)) {
    const t = cleanText(title).toLowerCase();
    if (/\bword\b/.test(t)) return 'word';
    if (/\bexcel\b/.test(t)) return 'excel';
    if (/\bpowerpoint\b/.test(t)) return 'powerpoint';
    return 'office';
  }
  return null;
}

/**
 * Detect Microsoft Office (Word / Excel / PowerPoint) Backstage Save As views
 * (`NetUIHWND` / `BackstageView` / `Save As` / `另存为` without a `#32770` dialog)
 * so callers can press `F12` directly to open the classic local `#32770` Save As
 * dialog in 1 step.
 */
export function detectOfficeBackstageSaveAs(win, childControls = []) {
  const noMatch = (reason = 'not_office_backstage') => ({
    officeBackstageDetected: false,
    officeApp: null,
    recommendedShortcut: null,
    recommendedFlow: null,
    matchedBackstageControl: null,
    reason,
  });
  if (!win || typeof win !== 'object') return noMatch('invalid_window');

  const className = cleanText(win.className ?? win.windowClass ?? '');
  const classLower = className.toLowerCase();
  if (className === '#32770') return noMatch('classic_32770_dialog');

  const title = cleanText(win.title ?? win.name ?? win.windowTitle ?? '');
  const processName = cleanText(win.processName ?? win.appName ?? '');
  const rawControls = Array.isArray(childControls) && childControls.length
    ? childControls
    : (Array.isArray(win.children) ? win.children : []);
  const controls = flattenControls(rawControls);

  const officeApp = detectOfficeAppName(processName, className, title);
  const isBackstageWindowClass = OFFICE_BACKSTAGE_CLASS_RE.test(className);
  const hasOfficeBackstageChild = controls.some(c =>
    OFFICE_BACKSTAGE_CLASS_RE.test(c.className) ||
    /\bbackstage(?:view)?\b|\bplacetabsaveas\b/i.test(c.automationId) ||
    c.ancestorClasses.has('netuihwnd') ||
    c.ancestorClasses.has('backstageview') ||
    c.ancestorIds.has('backstageview')
  );
  if (!officeApp && !isBackstageWindowClass && !hasOfficeBackstageChild) {
    return noMatch('not_office_window');
  }

  // Exclude editable document/edit bodies so writing "Save As" inside a Word doc never triggers.
  const nonDocControls = controls.filter(c => c.controlType !== 'document' && c.controlType !== 'edit');
  const backstageSurfaceCtrl =
    nonDocControls.find(c =>
      c.classLower === 'backstageview' ||
      c.classLower === 'netuifullpageuiwindow' ||
      /\bbackstage(?:view)?\b|\bplacetabsaveas\b/i.test(c.automationId) ||
      /\bbackstage(?:view)?\b/i.test(c.name)
    ) ??
    nonDocControls.find(c => OFFICE_BACKSTAGE_CLASS_RE.test(c.className)) ??
    null;

  const hasStrongBackstageMarker =
    classLower === 'backstageview' ||
    classLower === 'netuifullpageuiwindow' ||
    controls.some(c =>
      c.classLower === 'backstageview' ||
      c.classLower === 'netuifullpageuiwindow' ||
      /\bbackstage(?:view)?\b|\bplacetabsaveas\b/i.test(c.automationId) ||
      /\bbackstage(?:view)?\b/i.test(c.name) ||
      c.ancestorClasses.has('backstageview') ||
      c.ancestorClasses.has('netuifullpageuiwindow') ||
      c.ancestorIds.has('backstageview') ||
      c.ancestorIds.has('placetabsaveas')
    );

  const hasNetUiSurface =
    isBackstageWindowClass ||
    controls.some(c =>
      c.classLower === 'netuihwnd' ||
      c.classLower === 'netuihwndelement' ||
      c.ancestorClasses.has('netuihwnd') ||
      c.ancestorClasses.has('netuihwndelement')
    );

  const saveAsUiControls = nonDocControls.filter(c =>
    OFFICE_BACKSTAGE_SAVE_AS_RE.test(c.name) ||
    OFFICE_BACKSTAGE_SAVE_AS_RE.test(c.value) ||
    OFFICE_BACKSTAGE_SAVE_AS_RE.test(c.automationId)
  );
  const netUiSelfSaveAs = nonDocControls.some(c =>
    OFFICE_BACKSTAGE_CLASS_RE.test(c.className) &&
    (OFFICE_BACKSTAGE_SAVE_AS_RE.test(c.name) || OFFICE_BACKSTAGE_SAVE_AS_RE.test(c.automationId))
  );
  const saveAsContainerOrTabControl = saveAsUiControls.some(c =>
    c.controlType === 'tabitem' ||
    c.controlType === 'pane' ||
    c.controlType === 'group' ||
    c.controlType === 'text' ||
    c.controlType === 'header' ||
    c.controlType === 'window' ||
    c.controlType === 'custom' ||
    OFFICE_BACKSTAGE_CLASS_RE.test(c.className)
  );
  const hasBackstageAuxControl = nonDocControls.some(c =>
    OFFICE_BACKSTAGE_AUX_SAVE_HINT_RE.test(c.strippedName) ||
    OFFICE_BACKSTAGE_AUX_SAVE_HINT_RE.test(c.name)
  );
  const titleLooksLikeSaveAs =
    OFFICE_BACKSTAGE_SAVE_AS_RE.test(title) && !OFFICE_MAIN_DOC_TITLE_SUFFIX_RE.test(title);

  const detected =
    (isBackstageWindowClass && (OFFICE_BACKSTAGE_SAVE_AS_RE.test(title) || saveAsUiControls.length > 0)) ||
    (hasStrongBackstageMarker && (saveAsUiControls.length > 0 || titleLooksLikeSaveAs)) ||
    (hasNetUiSurface && (
      netUiSelfSaveAs ||
      saveAsContainerOrTabControl ||
      (saveAsUiControls.length > 0 && hasBackstageAuxControl)
    ));

  if (!detected) {
    return noMatch(hasStrongBackstageMarker ? 'office_backstage_not_save_as' : 'not_office_backstage');
  }

  return {
    officeBackstageDetected: true,
    officeApp: officeApp ?? 'office',
    recommendedShortcut: 'F12',
    recommendedFlow: OFFICE_BACKSTAGE_F12_GUIDANCE,
    matchedBackstageControl: summarizeMatchedControl(backstageSurfaceCtrl ?? saveAsUiControls[0] ?? null),
    reason: 'office_backstage_save_as_use_f12',
  };
}

/**
 * Parse candidate file extensions from a Windows Save As `fileTypeCombo` label
 * (English or Chinese, ASCII or fullwidth parentheses, single or semicolon-delimited
 * patterns such as `Excel Workbook (*.xlsx)`, `文本文档（*.txt）`, `Word Document (*.docx)`,
 * `PDF (*.pdf)`). Ignores catch-all wildcards like `*.*` and filters executable/macro
 * extensions unless `allowExecutable: true`.
 */
export function parseFileTypeExtensions(fileTypeComboText, { allowExecutable = false } = {}) {
  const text = cleanText(fileTypeComboText);
  if (!text) return [];

  const found = [];
  const seen = new Set();
  const pushExt = (rawExt) => {
    const clean = String(rawExt ?? '').trim().replace(/^\.+/, '').toLowerCase();
    if (!clean || !/^[a-z0-9][a-z0-9_-]{0,15}$/.test(clean)) return;
    const dotted = `.${clean}`;
    if (!allowExecutable && EXECUTABLE_EXT_SET.has(dotted)) return;
    if (seen.has(dotted)) return;
    seen.add(dotted);
    found.push(dotted);
  };

  // 1. Primary: wildcard patterns like (*.xlsx), （*.docx; *.doc）, *.txt, *.pdf
  const starPatternRe = /\*\.([A-Za-z0-9][A-Za-z0-9_-]{0,15})(?![A-Za-z0-9_-])/g;
  let m;
  while ((m = starPatternRe.exec(text)) !== null) {
    pushExt(m[1]);
  }
  if (found.length > 0) return found;

  // Catch-all filter like "All Files (*.*)" / "所有文件 (*.*)" never appends an extension.
  if (ALL_FILES_FILTER_RE.test(text)) return [];

  // 2. Secondary: parenthesized extensions like "PDF (.pdf)" or "Word 文档（.docx）"
  const parenDotRe = /[（(]\s*\.([A-Za-z0-9][A-Za-z0-9_-]{0,15})\s*[）)]/g;
  while ((m = parenDotRe.exec(text)) !== null) {
    pushExt(m[1]);
  }
  if (found.length > 0) return found;

  // 3. Bare extension string like ".xlsx" or "*.xlsx"
  const bareMatch = /^\*?\.([A-Za-z0-9][A-Za-z0-9_-]{0,15})$/.exec(text);
  if (bareMatch) {
    pushExt(bareMatch[1]);
    return found;
  }

  // 4. Unambiguous label-only fallbacks when no (*.ext) filter suffix is present
  if (/^excel(?:\s+(?:workbook|工作簿))$/i.test(text)) pushExt('xlsx');
  else if (/^word(?:\s+(?:document|文档))$/i.test(text)) pushExt('docx');
  else if (/^powerpoint(?:\s+(?:presentation|演示文稿))$/i.test(text)) pushExt('pptx');
  else if (/^pdf(?:\s+(?:document|file|文档|文件))?$/i.test(text)) pushExt('pdf');
  else if (/^(?:text\s+documents?|plain\s+text|文本文档|纯文本文档)$/i.test(text)) pushExt('txt');
  else if (/^(?:csv(?:\s+utf-8)?|逗号分隔值)$/i.test(text)) pushExt('csv');

  return found;
}

function hasExplicitSaveExtension(filePath) {
  const base = path.win32.basename(String(filePath ?? '').trim());
  if (!base) return false;
  const lastDot = base.lastIndexOf('.');
  if (lastDot <= 0) return false;
  const suffix = base.slice(lastDot);
  // Require an alphabetic start so numeric version suffixes like "report.2026" still get auto-extended.
  return /^\.[A-Za-z][A-Za-z0-9_-]{0,11}$/.test(suffix);
}

/**
 * Build ordered Save As candidate paths for a user/agent-typed path and the active
 * `fileTypeCombo` text. When `rawPath` lacks an explicit extension (e.g. `report` with
 * `Excel Workbook (*.xlsx)`), returns BOTH `report` and `report.xlsx` so post-save
 * verification never suffers false "file not found" errors. Preserves existing explicit
 * extensions (e.g. `report.pdf` stays `['...\\report.pdf']`).
 */
export function buildSaveAsCandidatePaths(
  rawPath,
  fileTypeComboText = '',
  { baseDirectory, allowExecutable = false } = {},
) {
  if (typeof rawPath !== 'string') return [];
  const trimmed = rawPath.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return [];

  // Windows Save As double-quoted literal filenames ("report") suppress shell auto-extension.
  const isQuotedLiteral = trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"');
  let effectiveRaw = isQuotedLiteral ? trimmed.slice(1, -1).trim() : trimmed;
  if (!effectiveRaw || CONTROL_CHAR_RE.test(effectiveRaw)) return [];

  if (baseDirectory !== undefined && baseDirectory !== null && isPlainSingleSegmentFilename(effectiveRaw)) {
    const baseDirInfo = resolveBaseDirectory(baseDirectory);
    if (baseDirInfo) {
      effectiveRaw = path.win32.join(baseDirInfo.normalized, effectiveRaw);
    }
  }

  let baseCandidate = effectiveRaw;
  if (/^[A-Za-z]:[\\/]/.test(effectiveRaw)) {
    const parsed = parseWin32AbsolutePath(effectiveRaw, { allowUnc: false });
    if (!parsed.error) {
      baseCandidate = parsed.normalized;
    }
  }

  const out = [];
  const seen = new Set();
  const addCandidate = (cand) => {
    if (!cand) return;
    const key = cand.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(cand);
  };

  addCandidate(baseCandidate);
  if (isQuotedLiteral || hasExplicitSaveExtension(baseCandidate)) {
    return out;
  }

  const exts = parseFileTypeExtensions(fileTypeComboText, { allowExecutable });
  for (const ext of exts) {
    addCandidate(`${baseCandidate}${ext}`);
  }
  return out;
}

/**
 * Probe and validate Save As candidate paths (both bare `rawPath` and auto-extended
 * paths derived from `fileTypeComboText`) against `validateNativeDialogPath` and disk
 * `lstatSync` (without following symlinks) to resolve the verified saved file path.
 */
export function resolveSaveAsCandidateSnapshot(
  rawPath,
  fileTypeComboText = '',
  {
    baseDirectory,
    allowedRoots,
    allowExecutable = false,
    allowUnc = false,
    blockedSystemDirs,
    env = process.env,
    fsOps,
  } = {},
) {
  const autoExtensions = parseFileTypeExtensions(fileTypeComboText, { allowExecutable });
  const candidatePaths = buildSaveAsCandidatePaths(rawPath, fileTypeComboText, {
    baseDirectory,
    allowExecutable,
  });
  const doLstat = fsOps?.lstatSync ?? lstatSync;
  const candidates = candidatePaths.map(candidatePath => {
    const validation = validateNativeDialogPath(candidatePath, {
      mode: 'save',
      allowedRoots,
      allowExecutable,
      allowUnc,
      blockedSystemDirs,
      baseDirectory,
      env,
      fsOps,
    });
    let exists = false;
    let isRegularFile = false;
    let size = null;
    let mtimeMs = null;
    if (validation.ok) {
      const probePath = validation.realPath || validation.normalizedPath || candidatePath;
      try {
        const st = doLstat(probePath);
        if (st && !isReparseOrSymlink(st)) {
          exists = true;
          isRegularFile = st.isFile?.() === true;
          if (isRegularFile) {
            size = Number(st.size);
            mtimeMs = Number(st.mtimeMs);
          }
        }
      } catch {
        // Candidate not on disk yet.
      }
    }
    return {
      path: validation.realPath || validation.normalizedPath || candidatePath,
      rawCandidate: candidatePath,
      validation,
      exists,
      isRegularFile,
      size,
      mtimeMs,
    };
  });

  const validCandidates = candidates.filter(c => c.validation.ok);
  const existingCandidates = validCandidates.filter(c => c.exists && c.isRegularFile);
  return {
    ok: validCandidates.length > 0,
    rawPath: typeof rawPath === 'string' ? rawPath.trim() : '',
    fileTypeComboText: cleanText(fileTypeComboText) || null,
    autoExtensions,
    candidatePaths,
    candidates,
    validCandidates,
    existingCandidates,
    resolvedSavedPath: existingCandidates[0]?.path ?? null,
  };
}

function detectVirtualPdfPrinter(win, controls) {
  const explicitPrinter = cleanText(
    win?.activePrinter ?? win?.selectedPrinter ?? win?.printerName ?? win?.dialogMeta?.printerName ?? '',
  );
  if (explicitPrinter) {
    return {
      virtualPdfPrinterDetected: VIRTUAL_PDF_PRINTER_RE.test(explicitPrinter),
      detectedPrinterName: explicitPrinter,
      printerControl: null,
    };
  }

  const isCombo = c =>
    c.classLower === 'combobox' ||
    c.classLower === 'comboboxex32' ||
    c.controlType === 'combobox';

  const getComboActiveText = c => cleanText(
    c.value ||
    c.raw?.selectedText ||
    c.raw?.selectedValue ||
    c.raw?.selectedItem ||
    '',
  );

  const printerCombo =
    controls.find(c => controlHasId(c, '1139')) ??
    controls.find(c => isCombo(c) && (
      PRINTER_SELECTOR_LABEL_RE.test(c.strippedName) ||
      PRINTER_SELECTOR_LABEL_RE.test(c.name) ||
      PRINTER_SELECTOR_LABEL_RE.test(c.automationId) ||
      VIRTUAL_PDF_PRINTER_RE.test(getComboActiveText(c))
    )) ??
    null;

  if (printerCombo) {
    const activeVal = getComboActiveText(printerCombo);
    if (activeVal) {
      return {
        virtualPdfPrinterDetected: VIRTUAL_PDF_PRINTER_RE.test(activeVal),
        detectedPrinterName: activeVal,
        printerControl: printerCombo,
      };
    }
    // Fail closed when printerCombo is present and its active text is empty/unreadable:
    // NEVER scan dropdown children (which may contain unselected "Microsoft Print to PDF").
    return {
      virtualPdfPrinterDetected: false,
      detectedPrinterName: null,
      printerControl: printerCombo,
    };
  }

  // Strictly scope explicitly selected items to printer-list controls
  // (listitem / dataitem / combobox), explicitly excluding tabitem / radiobutton
  // so a selected "General" tab or radio button can never hijack detectedPrinterName.
  const isPrinterListItem = c =>
    (PRINTER_LIST_ITEM_CONTROL_TYPES.has(c.controlType) || isCombo(c)) &&
    c.controlType !== 'tabitem' &&
    c.controlType !== 'radiobutton';

  const selectedCtrls = controls.filter(c =>
    isPrinterListItem(c) &&
    (c.raw?.selected === true || c.raw?.isSelected === true) &&
    Boolean(cleanText(c.value || c.raw?.selectedText || c.raw?.selectedValue || c.raw?.selectedItem || c.name)),
  );
  if (selectedCtrls.length > 0) {
    const getSelectedLabel = c => cleanText(
      c.value ||
      c.raw?.selectedText ||
      c.raw?.selectedValue ||
      c.raw?.selectedItem ||
      c.name,
    );
    // If multiple list items are simultaneously marked selected, fail closed on any non-PDF item.
    const chosenCtrl = selectedCtrls.find(c => !VIRTUAL_PDF_PRINTER_RE.test(getSelectedLabel(c))) ?? selectedCtrls[0];
    const selectedLabel = getSelectedLabel(chosenCtrl);
    return {
      virtualPdfPrinterDetected: VIRTUAL_PDF_PRINTER_RE.test(selectedLabel),
      detectedPrinterName: selectedLabel,
      printerControl: chosenCtrl,
    };
  }

  // Never match unselected ListItem/MenuItem/DataItem/Option entries (even when selected === undefined).
  const hasListOrOptionControls = controls.some(c => PRINTER_DROPDOWN_OR_LIST_TYPES.has(c.controlType));
  const titleText = cleanText(win?.title ?? win?.name ?? win?.windowTitle ?? '');

  // Check if any control or title signals a physical / non-PDF printer destination.
  const hasPhysicalPrinterSignal =
    PHYSICAL_PRINTER_HINT_RE.test(titleText) ||
    controls.some(c => {
      if (c.controlType === 'document' || c.controlType === 'edit') return false;
      const combined = cleanText([c.name, c.value].filter(Boolean).join(' '));
      if (!combined) return false;
      if (PHYSICAL_PRINTER_HINT_RE.test(combined)) return true;
      const destMatch = PRINTER_DEST_PREFIX_RE.exec(combined);
      if (destMatch && destMatch[1] && !VIRTUAL_PDF_PRINTER_RE.test(destMatch[1])) {
        return true;
      }
      return false;
    });

  if (!hasListOrOptionControls && !hasPhysicalPrinterSignal) {
    // Allow ONLY a single non-list print-destination header/text control that explicitly
    // names a virtual PDF destination (e.g. Chrome/Edge print preview "Save as PDF" / "导出为 PDF").
    const headerMatches = controls.filter(c => {
      if (!PRINTER_HEADER_CONTROL_TYPES.has(c.controlType)) return false;
      const candidate = cleanText(c.value || c.name);
      return Boolean(candidate) && VIRTUAL_PDF_EXACT_DEST_RE.test(candidate);
    });
    if (headerMatches.length === 1) {
      const headerCtrl = headerMatches[0];
      const matchedName = cleanText(headerCtrl.value || headerCtrl.name);
      return {
        virtualPdfPrinterDetected: true,
        detectedPrinterName: matchedName || null,
        printerControl: headerCtrl,
      };
    }

    if (titleText && VIRTUAL_PDF_PRINTER_RE.test(titleText)) {
      return {
        virtualPdfPrinterDetected: true,
        detectedPrinterName: titleText,
        printerControl: null,
      };
    }
  }

  return {
    virtualPdfPrinterDetected: false,
    detectedPrinterName: null,
    printerControl: null,
  };
}

function findButtons(controls) {
  const buttons = controls.filter(isButtonControl);
  const okButton = buttons.find(c => controlHasId(c, '1')) ?? null;
  const cancelButton =
    buttons.find(c => controlHasId(c, '2')) ??
    buttons.find(c => controlHasId(c, 'CommandButton_7')) ??
    buttons.find(c => controlHasId(c, '7')) ??
    buttons.find(c => CANCEL_BUTTON_RE.test(c.strippedName)) ??
    null;
  const cmdYes =
    buttons.find(c => controlHasId(c, 'CommandButton_6')) ??
    controls.find(c => controlHasId(c, 'CommandButton_6')) ??
    null;
  const cmdNo =
    buttons.find(c => controlHasId(c, 'CommandButton_7')) ??
    controls.find(c => controlHasId(c, 'CommandButton_7')) ??
    null;
  const legacyYes = buttons.find(c => controlHasId(c, '6')) ?? null;
  const legacyNo = buttons.find(c => controlHasId(c, '7')) ?? null;
  const saveButton =
    (okButton && SAVE_BUTTON_RE.test(okButton.strippedName) ? okButton : null) ??
    buttons.find(c => SAVE_BUTTON_RE.test(c.strippedName)) ??
    null;
  const openButton =
    (okButton && OPEN_BUTTON_RE.test(okButton.strippedName) ? okButton : null) ??
    buttons.find(c => OPEN_BUTTON_RE.test(c.strippedName)) ??
    null;
  const printButton =
    (okButton && PRINT_BUTTON_RE.test(okButton.strippedName) ? okButton : null) ??
    buttons.find(c => PRINT_BUTTON_RE.test(c.strippedName)) ??
    null;

  return {
    buttons,
    okButton,
    cancelButton,
    cmdYes,
    cmdNo,
    legacyYes,
    legacyNo,
    saveButton,
    openButton,
    printButton,
  };
}

export function classifyOsDialogWindow(win, childControls = []) {
  if (!win || typeof win !== 'object') {
    return emptyClassification('invalid_window');
  }

  const className = cleanText(win.className ?? win.windowClass ?? '');
  const classLower = className.toLowerCase();
  const title = cleanText(win.title ?? win.name ?? win.windowTitle ?? '');
  const controlType = normalizeControlType(win.controlType ?? '');
  const processName = cleanText(win.processName ?? win.appName ?? '');
  const ownerClassLower = cleanText(win.ownerClassName ?? '').toLowerCase();
  const ownerKind = cleanText(win.ownerKind ?? '').toLowerCase();
  const dialogMetaKind = cleanText(win.dialogMeta?.kind ?? '').toLowerCase();

  const rawControls = Array.isArray(childControls) && childControls.length
    ? childControls
    : (Array.isArray(win.children) ? win.children : []);
  const controls = flattenControls(rawControls);

  const is32770 = className === '#32770';
  const isBrowserClass = BROWSER_WINDOW_CLASS_RE.test(className);
  const isBrowserProcess = BROWSER_PROCESS_RE.test(processName);
  const isMainBrowserWindow = win.isMainWindow === true || MAIN_BROWSER_TITLE_SUFFIX_RE.test(title);
  const isWpsProcess = WPS_PROCESS_RE.test(processName);
  const isQtDialogClass = QT_FILE_DIALOG_CLASS_RE.test(className);
  const isKFileDialog = classLower === 'kfiledialog';
  const isWpsMainWindow = win.isMainWindow === true || WPS_MAIN_TITLE_SUFFIX_RE.test(title);

  const {
    buttons,
    okButton,
    cancelButton,
    cmdYes,
    cmdNo,
    legacyYes,
    legacyNo,
    saveButton,
    openButton,
    printButton,
  } = findButtons(controls);

  const allChildTexts = controls
    .map(c => [c.name, c.value].filter(Boolean).join(' '))
    .filter(Boolean)
    .join('\n');
  const combinedText = [title, allChildTexts].filter(Boolean).join('\n');

  const hasShellDefView = controls.some(c => c.classLower === 'shelldll_defview');
  const hasDuiView = controls.some(c => c.classLower === 'duiviewwndclassname');
  const hasFileNameHostControl = controls.some(c => controlHasId(c, 'FileNameControlHost'));
  const hasFloatNotifySink = controls.some(c => c.classLower === 'floatnotifysink');

  // Strict Vista+ Save As filename Edit(1001): MUST be Edit, MUST NOT be ToolbarWindow32(1001)
  // or address bar, and MUST NOT be a child of ComboBoxEx32(1148).
  const vistaSaveEdit1001 =
    controls.find(c =>
      isEditControl(c) &&
      controlHasId(c, '1001') &&
      !isToolbarOrAddressBar(c) &&
      !isSearchControl(c) &&
      !hasOpen1148Ancestor(c) &&
      hasVistaFileNameHostAncestor(c)
    ) ??
    ((hasFileNameHostControl || hasFloatNotifySink)
      ? controls.find(c =>
          isEditControl(c) &&
          controlHasId(c, '1001') &&
          !isToolbarOrAddressBar(c) &&
          !isSearchControl(c) &&
          !hasOpen1148Ancestor(c)
        ) ?? null
      : null);

  const fileNameHostFallback = hasFileNameHostControl
    ? controls.find(c => controlHasId(c, 'FileNameControlHost') && !isToolbarOrAddressBar(c)) ?? null
    : null;

  // Open dialog 1148 input: prefer Edit(1148), then Edit inside ComboBoxEx32(1148),
  // then ComboBox(1148) / ComboBoxEx32(1148).
  const openInput1148 =
    controls.find(c => isEditControl(c) && controlHasId(c, '1148') && !isToolbarOrAddressBar(c)) ??
    controls.find(c => isEditControl(c) && hasOpen1148Ancestor(c) && !isToolbarOrAddressBar(c)) ??
    controls.find(c => (c.classLower === 'combobox' || c.classLower === 'comboboxex32' || c.controlType === 'combobox') && controlHasId(c, '1148')) ??
    controls.find(c => controlHasId(c, '1148') && !isToolbarOrAddressBar(c)) ??
    null;

  // Legacy GetOpenFileName / GetSaveFileName edt1 = 1152
  const legacyInput1152 =
    controls.find(c => isEditControl(c) && controlHasId(c, '1152') && !isToolbarOrAddressBar(c)) ??
    controls.find(c => controlHasId(c, '1152') && !isToolbarOrAddressBar(c)) ??
    null;

  // Fallback generic filename Edit (explicitly excluding address bar & search box)
  const namedFilenameEdit =
    controls.find(c =>
      isEditControl(c) &&
      !isToolbarOrAddressBar(c) &&
      !isSearchControl(c) &&
      (FILENAME_LABEL_RE.test(c.strippedName) || FILENAME_LABEL_RE.test(c.name))
    ) ?? null;

  const hasFileDialogInput = Boolean(vistaSaveEdit1001 || openInput1148 || legacyInput1152 || fileNameHostFallback);
  const fileTypeCombo = findFileTypeCombo(controls);
  const fileTypeComboText = extractFileTypeComboText(fileTypeCombo);
  const buildSaveTypeMeta = (inputCtrl, { printToPdfStageTwo = false } = {}) => {
    const rawParsedExts = fileTypeComboText ? parseFileTypeExtensions(fileTypeComboText) : [];
    const effectiveComboText = (printToPdfStageTwo && rawParsedExts.length === 0)
      ? 'PDF Document (*.pdf)'
      : (fileTypeComboText || (printToPdfStageTwo ? 'PDF Document (*.pdf)' : ''));
    const rawVal = cleanText(inputCtrl?.value ?? win.defaultFileName ?? win.fileName ?? '');
    const candidatePaths = rawVal && effectiveComboText
      ? buildSaveAsCandidatePaths(rawVal, effectiveComboText)
      : [];
    const parsedExts = effectiveComboText ? parseFileTypeExtensions(effectiveComboText) : [];
    const defaultExtension = printToPdfStageTwo ? '.pdf' : (parsedExts[0] ?? null);
    if (!printToPdfStageTwo && !fileTypeCombo && !fileTypeComboText && candidatePaths.length === 0) {
      return {};
    }
    return {
      ...(printToPdfStageTwo ? { printToPdfStageTwo: true, defaultExtension: '.pdf' } : (defaultExtension ? { defaultExtension } : {})),
      ...(fileTypeComboText ? { fileTypeComboText } : {}),
      ...(candidatePaths.length ? { saveAsCandidatePaths: candidatePaths } : {}),
    };
  };

  // ---------------------------------------------------------------------------
  // 1. confirm_overwrite (highest safety priority among #32770, WinUI3, and WPS Qt modal dialogs)
  //    Must run BEFORE file_save because "Confirm Save As" / "确认另存为"
  //    contains "Save As" / "另存为".
  //    Also covers WPS Qt overwrite modals (Qt5QWindowIcon / QDialog with controlType:'Window')
  //    and WinUI3 overwrite modals (WinUIDesktopWin32WindowClass / controlType:'Window')
  //    so modern overwrite prompts can NEVER bypass the Class-A human handoff guard.
  // ---------------------------------------------------------------------------
  const hasTaskDialogYesNo = Boolean(cmdYes && cmdNo);
  const hasLegacyYesNo = Boolean(legacyYes && legacyNo);
  const qtOverwriteConfirmButton =
    buttons.find(c => OVERWRITE_CONFIRM_BUTTON_RE.test(c.strippedName)) ?? null;
  const hasOverwriteButtons = Boolean(qtOverwriteConfirmButton && cancelButton);
  const isWinUiDialogClass = classLower === 'winuidesktopwin32windowclass';
  const isDirectUiModalClass = classLower === 'directuihwnd' || classLower === 'taskdialog';
  const ownerIsFileDialog =
    ownerClassLower === '#32770' ||
    QT_FILE_DIALOG_CLASS_RE.test(ownerClassLower) ||
    ownerKind === 'file_save' ||
    ownerKind === 'file_open' ||
    ownerKind === 'wps_file_save' ||
    ownerKind === 'wps_file_open' ||
    dialogMetaKind === 'confirm_overwrite' ||
    dialogMetaKind === 'overwrite_confirm' ||
    dialogMetaKind === 'wps_confirm_overwrite';
  const overwriteTitleMatch = OVERWRITE_TITLE_RE.test(title);
  const dialogBodyTexts = controls
    .filter(c => c.controlType !== 'document' && c.controlType !== 'edit')
    .map(c => [c.name, c.value].filter(Boolean).join(' '))
    .filter(Boolean)
    .join('\n');
  const overwriteBodyMatch = OVERWRITE_BODY_RE.test(dialogBodyTexts);
  const overwriteExistsWithYesNo =
    OVERWRITE_EXISTS_ONLY_RE.test(dialogBodyTexts) &&
    (hasTaskDialogYesNo || hasLegacyYesNo || hasOverwriteButtons);
  const isConfirmOverwriteSurface =
    is32770 ||
    controlType === 'dialog' ||
    dialogMetaKind === 'confirm_overwrite' ||
    dialogMetaKind === 'overwrite_confirm' ||
    dialogMetaKind === 'wps_confirm_overwrite' ||
    ((isQtDialogClass || isWinUiDialogClass || isDirectUiModalClass || controlType === 'window') && !isWpsMainWindow && !isMainBrowserWindow);
  // Button 7 ("No") can discard settings. Only a recognizable file question
  // permits overwrite semantics. Exit requires one complete, unambiguous prompt.
  const isChoice = isUserChoiceDialog(dialogMetaKind) || (isConfirmOverwriteSurface &&
    !hasShellDefView && !hasFileDialogInput && (hasTaskDialogYesNo || hasLegacyYesNo || hasOverwriteButtons) &&
    (ownerIsFileDialog || is32770));
  if (isChoice) {
    const prompts = controls.filter(c => !isButtonControl(c) && (c.name || c.value) &&
      !['titlebar', 'menubar', 'menuitem'].includes(c.controlType));
    const prompt = prompts.map(c => c.name || c.value).join(' ').trim();
    const filePrompt = /^[^?？\r\n]+\.[\w-]{1,16}\s*(?:already exists\.?(?:\s*Do you want to replace it\?)?|已存在[。.]?(?:\s*要替换它吗[?？])?)$/i.test(prompt);
    const emptyFilePrompt = !prompt && /^(?:confirm save as|确认另存为)$/i.test(title);
    if (!filePrompt && !emptyFilePrompt &&
        !/^(?:replace|overwrite|替换|覆盖)/i.test(qtOverwriteConfirmButton?.strippedName ?? '')) {
      const exit = prompts.length === 1 && /^(?:(?:are you sure you want to |do you want to )?(?:exit|quit)(?: (?:the )?(?:setup|installer|installation|uninstaller|uninstall wizard))?|(?:是否|确定要|确认|真的要)?退出(?:安装程序|安装向导|卸载程序|卸载向导|安装|卸载)?(?:吗)?)[?？]$/i.test(prompts[0].name);
      const kind = exit ? 'confirm_exit' : 'confirm_choice';
      return {
        ...emptyClassification(kind), kind, dialogKind: kind, isModal: true, isChildModal: true,
        riskLevel: 'high', requiresHumanHandoff: true, requiresHumanConfirmation: true,
        immediateHandoff: true, handoffReason: kind,
      };
    }
  }
  const isConfirmOverwrite =
    !hasShellDefView &&
    !hasFileDialogInput &&
    isConfirmOverwriteSurface &&
    (
      overwriteTitleMatch ||
      overwriteBodyMatch ||
      overwriteExistsWithYesNo ||
      dialogMetaKind === 'confirm_overwrite' ||
      dialogMetaKind === 'overwrite_confirm' ||
      dialogMetaKind === 'wps_confirm_overwrite' ||
      ((hasTaskDialogYesNo || hasLegacyYesNo || hasOverwriteButtons) && ownerIsFileDialog) ||
      (isQtDialogClass && !isWpsMainWindow && hasOverwriteButtons && (isWpsProcess || ownerIsFileDialog || Boolean(win.ownerWindowHandle || win.ownerHwnd)))
    );

  if (isConfirmOverwrite) {
    const cancelCtrl = cmdNo ?? legacyNo ?? cancelButton;
    const overwriteConfirmCtrl = cmdYes ?? legacyYes ?? qtOverwriteConfirmButton;
    const isQtOverwrite = !is32770 && (isQtDialogClass || dialogMetaKind === 'wps_confirm_overwrite' || isWpsProcess);
    const isWinUiOverwrite = !is32770 && !isQtOverwrite && isWinUiDialogClass;
    const ownerHandle = win.ownerWindowHandle ?? win.ownerHwnd ?? win.dialogMeta?.ownerHwnd ?? null;
    const isChildModal = Boolean(ownerIsFileDialog || ownerHandle);
    return {
      kind: 'confirm_overwrite',
      dialogKind: 'overwrite_confirm',
      ...(isQtOverwrite
        ? { dialogFlavor: 'wps_qt_confirm_overwrite', standardWin32: false }
        : (isWinUiOverwrite ? { dialogFlavor: 'winui3_confirm_overwrite', standardWin32: false } : {})),
      isModal: true,
      isChildModal,
      requiresHumanHandoff: true,
      requiresHumanConfirmation: true,
      immediateHandoff: true,
      riskLevel: 'high',
      handoffReason: 'confirm_overwrite',
      handoffMetadata: {
        immediate: true,
        dialogKind: 'overwrite_confirm',
        canonicalKind: 'confirm_overwrite',
        requiresHumanConfirmation: true,
        requiresHumanHandoff: true,
        isChildModal,
        ownerWindowHandle: ownerHandle,
        suggestedAction: 'human_handoff_required',
      },
      recommendedControls: {
        filenameInputId: null,
        confirmButtonId: null,
        cancelButtonId: cancelCtrl
          ? (cancelCtrl.canonicalId || cancelCtrl.id || null)
          : (is32770 ? 'CommandButton_7' : null),
      },
      matchedControls: {
        filenameInput: null,
        confirmButton: null,
        cancelButton: summarizeMatchedControl(cancelCtrl),
        overwriteConfirmButton: summarizeMatchedControl(overwriteConfirmCtrl),
      },
      reason: isQtOverwrite
        ? 'wps_qt_confirm_overwrite_requires_human_or_policy_confirmation'
        : 'confirm_overwrite_requires_human_or_policy_confirmation',
    };
  }

  // ---------------------------------------------------------------------------
  // 2. external_protocol (Browser Class A high-risk handoff; NEVER auto-click)
  // ---------------------------------------------------------------------------
  const protocolSchemeMatch = EXTERNAL_PROTOCOL_SCHEME_RE.exec(combinedText);
  const zhTitleMatch = EXTERNAL_PROTOCOL_ZH_TITLE_RE.exec(title);
  const zhBodyMatch = EXTERNAL_PROTOCOL_ZH_TITLE_RE.exec(allChildTexts);
  const enAppMatch = EXTERNAL_PROTOCOL_EN_APP_RE.exec(combinedText);
  const knownEnAppMatch = EXTERNAL_PROTOCOL_KNOWN_APP_RE.exec(combinedText);
  const knownZhAppMatch = EXTERNAL_PROTOCOL_ZH_KNOWN_APP_RE.exec(combinedText);
  const promptBodyMatch = EXTERNAL_PROTOCOL_PROMPT_BODY_RE.test(combinedText);
  const genericOpenQMatch = EXTERNAL_PROTOCOL_GENERIC_OPEN_Q_RE.exec(title);

  const isDialogLikeForProtocol =
    isBrowserClass ||
    isBrowserProcess ||
    controlType === 'dialog' ||
    (is32770 && !hasFileDialogInput && !hasShellDefView) ||
    Boolean(win.ownerWindowHandle || win.ownerHwnd);

  const strongProtocolSignal =
    Boolean(zhTitleMatch || zhBodyMatch) ||
    Boolean(enAppMatch && (!isMainBrowserWindow || promptBodyMatch)) ||
    promptBodyMatch ||
    Boolean(protocolSchemeMatch && (!isMainBrowserWindow || controlType === 'dialog' || Boolean(cancelButton))) ||
    Boolean(knownEnAppMatch && !isMainBrowserWindow && (isBrowserClass || controlType === 'dialog' || Boolean(cancelButton))) ||
    Boolean(knownZhAppMatch && !isMainBrowserWindow && (isBrowserClass || controlType === 'dialog' || Boolean(cancelButton))) ||
    Boolean(genericOpenQMatch && !isMainBrowserWindow && (isBrowserClass || controlType === 'dialog') && (Boolean(cancelButton) || Boolean(protocolSchemeMatch) || promptBodyMatch));

  if (
    isDialogLikeForProtocol &&
    !hasFileDialogInput &&
    !hasShellDefView &&
    strongProtocolSignal &&
    !(isMainBrowserWindow && !promptBodyMatch && !zhBodyMatch)
  ) {
    const detectedApp = cleanText(
      zhTitleMatch?.[1] ??
      zhBodyMatch?.[1] ??
      enAppMatch?.[1] ??
      knownEnAppMatch?.[1] ??
      knownZhAppMatch?.[1] ??
      genericOpenQMatch?.[1] ??
      ''
    ) || null;
    const detectedProtocol = protocolSchemeMatch ? `${protocolSchemeMatch[1].toLowerCase()}:` : null;
    return {
      kind: 'external_protocol',
      isModal: true,
      requiresHumanHandoff: true,
      riskLevel: 'high',
      handoffReason: 'external_protocol_dialog',
      recommendedControls: {
        filenameInputId: null,
        confirmButtonId: null,
        cancelButtonId: cancelButton ? (cancelButton.canonicalId || cancelButton.id || null) : null,
      },
      matchedControls: {
        filenameInput: null,
        confirmButton: null,
        cancelButton: summarizeMatchedControl(cancelButton),
      },
      ...(detectedProtocol ? { detectedProtocol } : {}),
      ...(detectedApp ? { detectedApp } : {}),
      reason: 'external_protocol_class_a_handoff_required',
    };
  }

  // ---------------------------------------------------------------------------
  // 3. print_dialog (early-exit to prevent CDP hang / accidental physical printing)
  //    - Physical printers stay Class A (classA: true, requiresHumanConfirmation: true).
  //    - Virtual PDF output printers (Microsoft Print to PDF, WPS PDF, Save as PDF,
  //      导出为 PDF / 打印为 PDF) are tagged virtualPdfPrinterDetected: true,
  //      localPdfOutputSafe: true so local PDF output proceeds under path-fence confirmation.
  //    - Must NOT capture two-stage "Save Print Output As" / "将打印输出另存为"
  //      (#32770 file_save dialog spawned by splwow64.exe / PrintDialog.exe).
  // ---------------------------------------------------------------------------
  const hasPrinterCombo1139 = controls.some(c => controlHasId(c, '1139'));
  const isSaveTitle = SAVE_TITLE_RE.test(title);
  const isPrintOutputSaveTitle = PRINT_OUTPUT_SAVE_TITLE_RE.test(title);
  const isPrintStageTwoProcess = PRINT_STAGE2_PROCESS_RE.test(processName);
  const isPrintToPdfStageTwo =
    is32770 &&
    (
      isPrintOutputSaveTitle ||
      (isPrintStageTwoProcess && (isSaveTitle || Boolean(saveButton) || Boolean(vistaSaveEdit1001) || Boolean(fileNameHostFallback)))
    );
  const isPrintProcess = PRINT_PROCESS_RE.test(processName) || classLower === 'printdialog';
  const isPrintTitle = PRINT_TITLE_RE.test(title);
  const hasPrintBody = PRINT_BODY_RE.test(allChildTexts);
  const isDedicatedPrintProcessDialog = isPrintProcess && !is32770 && !hasFileDialogInput && !hasShellDefView;
  const isPrintDialog =
    !isPrintToPdfStageTwo &&
    !hasFileDialogInput &&
    !hasShellDefView &&
    !isMainBrowserWindow &&
    !isWpsMainWindow &&
    (
      isDedicatedPrintProcessDialog ||
      (
        !isSaveTitle &&
        !saveButton &&
        (
          dialogMetaKind === 'print_dialog' ||
          isPrintProcess ||
          (is32770 && (isPrintTitle || hasPrinterCombo1139 || (Boolean(printButton) && hasPrintBody))) ||
          ((isBrowserClass || isBrowserProcess || controlType === 'dialog' || isQtDialogClass || classLower === 'applicationframewindow' || classLower === 'windows.ui.core.corewindow' || classLower === 'winuidesktopwin32windowclass') &&
            (isPrintTitle || hasPrintBody || (Boolean(printButton) && Boolean(cancelButton)))) ||
          (controlType === 'window' && isPrintTitle && (Boolean(printButton) || hasPrintBody || Boolean(cancelButton)))
        )
      )
    );

  if (isPrintDialog) {
    const pdfPrinterInfo = detectVirtualPdfPrinter(win, controls);
    const virtualPdf = pdfPrinterInfo.virtualPdfPrinterDetected === true;
    const cancelId = cancelButton ? (cancelButton.canonicalId || cancelButton.id || null) : (is32770 ? '2' : null);
    if (virtualPdf) {
      return {
        kind: 'print_dialog',
        isModal: true,
        classA: false,
        requiresHumanHandoff: false,
        requiresHumanConfirmation: false,
        virtualPdfPrinterDetected: true,
        localPdfOutputSafe: true,
        defaultExtension: '.pdf',
        ...(pdfPrinterInfo.detectedPrinterName ? { detectedPrinterName: pdfPrinterInfo.detectedPrinterName } : {}),
        recommendedControls: {
          filenameInputId: null,
          confirmButtonId: printButton ? (printButton.canonicalId || printButton.id || null) : null,
          cancelButtonId: cancelId,
        },
        matchedControls: {
          filenameInput: null,
          confirmButton: summarizeMatchedControl(printButton),
          cancelButton: summarizeMatchedControl(cancelButton),
          ...(pdfPrinterInfo.printerControl ? { printerControl: summarizeMatchedControl(pdfPrinterInfo.printerControl) } : {}),
        },
        reason: 'os_print_dialog_virtual_pdf_local_output',
      };
    }
    return {
      kind: 'print_dialog',
      isModal: true,
      classA: true,
      requiresHumanHandoff: true,
      requiresHumanConfirmation: true,
      virtualPdfPrinterDetected: false,
      localPdfOutputSafe: false,
      handoffReason: 'os_print_dialog',
      ...(pdfPrinterInfo.detectedPrinterName ? { detectedPrinterName: pdfPrinterInfo.detectedPrinterName } : {}),
      recommendedControls: {
        filenameInputId: null,
        confirmButtonId: null,
        cancelButtonId: cancelId,
      },
      matchedControls: {
        filenameInput: null,
        confirmButton: null,
        cancelButton: summarizeMatchedControl(cancelButton),
        ...(pdfPrinterInfo.printerControl ? { printerControl: summarizeMatchedControl(pdfPrinterInfo.printerControl) } : {}),
      },
      reason: 'os_print_dialog_early_exit_prevent_cdp_hang',
    };
  }

  // ---------------------------------------------------------------------------
  // 4 & 5. #32770 file_save vs file_open (including legacy GetOpenFileName / GetSaveFileName file_legacy
  //        and two-stage splwow64.exe / PrintDialog.exe "Save Print Output As" / "将打印输出另存为")
  // ---------------------------------------------------------------------------
  if (is32770) {
    const isOpenTitle = OPEN_TITLE_RE.test(title);
    const isLegacyMeta = dialogMetaKind === 'file_legacy';
    const hasSavePolarity = Boolean(saveButton) || (isSaveTitle && !openButton) || dialogMetaKind === 'file_save' || isPrintToPdfStageTwo;
    const hasOpenPolarity = !isPrintToPdfStageTwo && (Boolean(openButton) || (isOpenTitle && !saveButton) || dialogMetaKind === 'file_open');

    const effectiveConfirm = saveButton ?? openButton ?? okButton;
    const confirmId = effectiveConfirm ? (effectiveConfirm.canonicalId || effectiveConfirm.id || '1') : '1';
    const cancelId = cancelButton ? (cancelButton.canonicalId || cancelButton.id || '2') : '2';

    // 4a. Vista+ Save As: FileNameControlHost / FloatNotifySink -> Edit(1001)
    if (vistaSaveEdit1001 && !openButton) {
      return {
        kind: 'file_save',
        isModal: true,
        requiresHumanHandoff: false,
        ...buildSaveTypeMeta(vistaSaveEdit1001, { printToPdfStageTwo: isPrintToPdfStageTwo }),
        recommendedControls: {
          filenameInputId: vistaSaveEdit1001.canonicalId || vistaSaveEdit1001.id || '1001',
          confirmButtonId: confirmId,
          cancelButtonId: cancelId,
        },
        matchedControls: {
          filenameInput: summarizeMatchedControl(vistaSaveEdit1001),
          confirmButton: summarizeMatchedControl(effectiveConfirm),
          cancelButton: summarizeMatchedControl(cancelButton),
          ...(fileTypeCombo ? { fileTypeCombo: summarizeMatchedControl(fileTypeCombo) } : {}),
        },
        reason: isPrintToPdfStageTwo
          ? 'win32_32770_print_to_pdf_stage_two_save_as'
          : 'win32_32770_vista_file_save_filename_host_1001',
      };
    }

    // 4b. Legacy Save As (1152 / 1148 / named filename Edit / shallow FileNameControlHost / file_legacy / print_to_pdf stage 2)
    const saveFallbackInput = vistaSaveEdit1001 ?? legacyInput1152 ?? openInput1148 ?? namedFilenameEdit ?? fileNameHostFallback;
    if (hasSavePolarity && (saveFallbackInput || hasShellDefView || hasDuiView || isLegacyMeta || dialogMetaKind === 'file_save' || isPrintToPdfStageTwo)) {
      const resolvedInputId = saveFallbackInput
        ? (saveFallbackInput.canonicalId || saveFallbackInput.id || null)
        : (isLegacyMeta ? '1152' : null);
      const reason = isPrintToPdfStageTwo
        ? 'win32_32770_print_to_pdf_stage_two_save_as'
        : ((legacyInput1152 || isLegacyMeta)
            ? 'win32_32770_legacy_file_save_1152'
            : (fileNameHostFallback ? 'win32_32770_vista_file_save_host' : 'win32_32770_file_save'));
      return {
        kind: 'file_save',
        ...(legacyInput1152 || isLegacyMeta ? { dialogFlavor: 'win32_32770_legacy' } : {}),
        isModal: true,
        requiresHumanHandoff: false,
        ...buildSaveTypeMeta(saveFallbackInput, { printToPdfStageTwo: isPrintToPdfStageTwo }),
        recommendedControls: {
          filenameInputId: resolvedInputId,
          confirmButtonId: confirmId,
          cancelButtonId: cancelId,
        },
        matchedControls: {
          filenameInput: summarizeMatchedControl(saveFallbackInput),
          confirmButton: summarizeMatchedControl(effectiveConfirm),
          cancelButton: summarizeMatchedControl(cancelButton),
          ...(fileTypeCombo ? { fileTypeCombo: summarizeMatchedControl(fileTypeCombo) } : {}),
        },
        reason,
      };
    }

    // 5a. File Open: ID=1148 (cross-locale canonical IFileOpenDialog / legacy ComboBoxEx32)
    if (openInput1148 && !hasSavePolarity) {
      const inputId = controlHasId(openInput1148, '1148')
        ? '1148'
        : (openInput1148.canonicalId || openInput1148.id || '1148');
      return {
        kind: 'file_open',
        isModal: true,
        requiresHumanHandoff: false,
        recommendedControls: {
          filenameInputId: inputId,
          confirmButtonId: confirmId,
          cancelButtonId: cancelId,
        },
        matchedControls: {
          filenameInput: summarizeMatchedControl(openInput1148),
          confirmButton: summarizeMatchedControl(effectiveConfirm),
          cancelButton: summarizeMatchedControl(cancelButton),
        },
        reason: 'win32_32770_file_open_1148',
      };
    }

    // 5b. File Open via Open/打开 button or Open title + filename Edit (or legacy 1152 / file_legacy)
    const openFallbackInput = openInput1148 ?? namedFilenameEdit ?? legacyInput1152;
    if ((hasOpenPolarity && (openFallbackInput || hasShellDefView || hasDuiView || isLegacyMeta || dialogMetaKind === 'file_open')) || isLegacyMeta) {
      return {
        kind: 'file_open',
        ...(legacyInput1152 || isLegacyMeta ? { dialogFlavor: 'win32_32770_legacy' } : {}),
        isModal: true,
        requiresHumanHandoff: false,
        recommendedControls: {
          filenameInputId: openFallbackInput
            ? (openFallbackInput.canonicalId || openFallbackInput.id || null)
            : (isLegacyMeta ? '1152' : null),
          confirmButtonId: confirmId,
          cancelButtonId: cancelId,
        },
        matchedControls: {
          filenameInput: summarizeMatchedControl(openFallbackInput),
          confirmButton: summarizeMatchedControl(effectiveConfirm),
          cancelButton: summarizeMatchedControl(cancelButton),
        },
        reason: (legacyInput1152 || isLegacyMeta) ? 'win32_32770_legacy_file_open_1152' : 'win32_32770_file_open',
      };
    }

    // 5c. Shallow Vista+ FileNameControlHost without explicit Open/Save button text
    if (fileNameHostFallback) {
      return {
        kind: 'file_save',
        isModal: true,
        requiresHumanHandoff: false,
        ...buildSaveTypeMeta(fileNameHostFallback, { printToPdfStageTwo: isPrintToPdfStageTwo }),
        recommendedControls: {
          filenameInputId: fileNameHostFallback.canonicalId || fileNameHostFallback.id || 'FileNameControlHost',
          confirmButtonId: confirmId,
          cancelButtonId: cancelId,
        },
        matchedControls: {
          filenameInput: summarizeMatchedControl(fileNameHostFallback),
          confirmButton: summarizeMatchedControl(effectiveConfirm),
          cancelButton: summarizeMatchedControl(cancelButton),
          ...(fileTypeCombo ? { fileTypeCombo: summarizeMatchedControl(fileTypeCombo) } : {}),
        },
        reason: isPrintToPdfStageTwo
          ? 'win32_32770_print_to_pdf_stage_two_save_as'
          : 'win32_32770_vista_file_save_host',
      };
    }
  }

  // ---------------------------------------------------------------------------
  // 6. WPS Qt custom file_save / file_open dialogs (KFileDialog / Qt5QWindowIcon / QDialog)
  //    Classified into standard file_save / file_open so OS_DIALOG_KINDS stays stable
  //    and validateNativeDialogPath fences WPS paths identically to #32770.
  //    Supports controlType:'Window' and emits WPS Cloud -> Local switch guidance.
  // ---------------------------------------------------------------------------
  const isWpsDialogMeta = dialogMetaKind === 'wps_file_save' || dialogMetaKind === 'wps_file_open';
  const isOpenTitleQt = OPEN_TITLE_RE.test(title);
  const isWpsQtCandidate =
    !is32770 &&
    !isMainBrowserWindow &&
    !isWpsMainWindow &&
    (
      isWpsDialogMeta ||
      isKFileDialog ||
      (isQtDialogClass &&
        (isSaveTitle || isOpenTitleQt || Boolean(saveButton || openButton)) &&
        (isWpsProcess ||
          controlType === 'window' ||
          controlType === 'dialog' ||
          Boolean(saveButton || openButton || namedFilenameEdit || cancelButton) ||
          Boolean(win.ownerWindowHandle || win.ownerHwnd) ||
          !processName))
    );

  if (isWpsQtCandidate) {
    const hasSaveSignal =
      dialogMetaKind === 'wps_file_save' ||
      Boolean(saveButton) ||
      (isSaveTitle && !openButton);
    const hasOpenSignal =
      dialogMetaKind === 'wps_file_open' ||
      Boolean(openButton) ||
      (isOpenTitleQt && !saveButton);

    if (hasSaveSignal || hasOpenSignal) {
      const resolvedKind = hasSaveSignal ? 'file_save' : 'file_open';
      const qtFilenameEdit =
        namedFilenameEdit ??
        controls.find(c => isEditControl(c) && !isToolbarOrAddressBar(c) && !isSearchControl(c)) ??
        null;
      const effectiveConfirm = hasSaveSignal ? (saveButton ?? okButton) : (openButton ?? okButton);
      const isInteractiveLocalSwitchControl = c => {
        if (!WPS_LOCAL_SWITCH_CONTROL_TYPES.has(c.controlType) && c.classLower !== 'button') {
          return false;
        }
        if (WPS_CLOUD_DEFAULT_RE.test(c.strippedName) || WPS_CLOUD_DEFAULT_RE.test(c.name)) {
          return false;
        }
        return (
          WPS_LOCAL_SWITCH_RE.test(c.strippedName) ||
          WPS_LOCAL_SWITCH_RE.test(c.name) ||
          WPS_LOCAL_SWITCH_SUBSTR_RE.test(c.strippedName) ||
          WPS_LOCAL_SWITCH_ID_RE.test(c.automationId) ||
          WPS_LOCAL_SWITCH_ID_RE.test(c.canonicalId)
        );
      };
      const localSwitchControl =
        controls.find(isInteractiveLocalSwitchControl) ?? null;

      const isExplicitlySelected = c => c.raw?.selected === true || c.raw?.isSelected === true;
      const isExplicitlyUnselected = c => c.raw?.selected === false || c.raw?.isSelected === false;
      const hasActiveCloudSelection = controls.some(c =>
        isExplicitlySelected(c) && (WPS_CLOUD_DEFAULT_RE.test(c.name) || WPS_CLOUD_DEFAULT_RE.test(c.value)),
      );
      const hasActiveLocalSelection = controls.some(c =>
        isExplicitlySelected(c) && (
          isInteractiveLocalSwitchControl(c) ||
          WPS_LOCAL_DRIVE_PATH_RE.test(c.name) ||
          WPS_LOCAL_DRIVE_PATH_RE.test(c.value)
        ),
      );
      const hasActiveCloudPath =
        WPS_CLOUD_DEFAULT_RE.test(title) ||
        Boolean(qtFilenameEdit?.value && WPS_CLOUD_DEFAULT_RE.test(qtFilenameEdit.value)) ||
        controls.some(c =>
          WPS_PATH_CONTROL_TYPES.has(c.controlType) && (
            (c.value && WPS_CLOUD_DEFAULT_RE.test(c.value)) ||
            (WPS_PATH_LABEL_RE.test(c.name) && WPS_CLOUD_DEFAULT_RE.test(c.name))
          ),
        );
      const hasActiveLocalDrivePath =
        WPS_LOCAL_DRIVE_PATH_RE.test(title) ||
        Boolean(qtFilenameEdit?.value && WPS_LOCAL_DRIVE_PATH_RE.test(qtFilenameEdit.value)) ||
        controls.some(c =>
          WPS_PATH_CONTROL_TYPES.has(c.controlType) && (
            WPS_LOCAL_DRIVE_PATH_RE.test(c.value) ||
            WPS_LOCAL_DRIVE_PATH_RE.test(c.name)
          ),
        );
      const hasDefaultCloudTab = controls.some(c =>
        c.controlType === 'tabitem' &&
        !isExplicitlyUnselected(c) &&
        (WPS_CLOUD_DEFAULT_RE.test(c.name) || WPS_CLOUD_DEFAULT_RE.test(c.value)),
      );
      const cloudDefaultDetected =
        win.cloudDefaultDetected === true ||
        hasActiveCloudSelection ||
        (!hasActiveLocalSelection && (
          hasActiveCloudPath ||
          (!hasActiveLocalDrivePath && hasDefaultCloudTab)
        ));
      const filenameInputId = qtFilenameEdit ? (qtFilenameEdit.canonicalId || qtFilenameEdit.elementId || qtFilenameEdit.id || null) : null;
      const confirmButtonId = effectiveConfirm ? (effectiveConfirm.canonicalId || effectiveConfirm.elementId || effectiveConfirm.id || null) : null;
      const cancelButtonId = cancelButton ? (cancelButton.canonicalId || cancelButton.elementId || cancelButton.id || null) : null;
      const localSwitchControlId = localSwitchControl
        ? (localSwitchControl.canonicalId || localSwitchControl.elementId || localSwitchControl.id || null)
        : null;

      return {
        kind: resolvedKind,
        dialogFlavor: 'wps_qt_kfiledialog',
        standardWin32: false,
        cloudDefaultDetected,
        localSwitchRequired: cloudDefaultDetected,
        localSwitchControlId,
        ...(resolvedKind === 'file_save' ? buildSaveTypeMeta(qtFilenameEdit) : {}),
        ...(cloudDefaultDetected
          ? {
              recommendedFlow: WPS_CLOUD_TO_LOCAL_GUIDANCE,
            }
          : {}),
        isModal: true,
        requiresHumanHandoff: false,
        recommendedControls: {
          filenameInputId,
          confirmButtonId,
          cancelButtonId,
          ...(localSwitchControlId ? { localSwitchControlId } : {}),
        },
        matchedControls: {
          filenameInput: summarizeMatchedControl(qtFilenameEdit),
          confirmButton: summarizeMatchedControl(effectiveConfirm),
          cancelButton: summarizeMatchedControl(cancelButton),
          ...(localSwitchControl ? { localSwitchControl: summarizeMatchedControl(localSwitchControl) } : {}),
          ...(resolvedKind === 'file_save' && fileTypeCombo ? { fileTypeCombo: summarizeMatchedControl(fileTypeCombo) } : {}),
        },
        reason: resolvedKind === 'file_save' ? 'wps_qt_file_save' : 'wps_qt_file_open',
      };
    }
  }

  // ---------------------------------------------------------------------------
  // 7. Microsoft Office Backstage Save As view (Word/Excel/PowerPoint NetUIHWND /
  //    BackstageView without a #32770 dialog). Surface F12 shortcut hint so agent
  //    opens the classic local #32770 Save As dialog in 1 step.
  // ---------------------------------------------------------------------------
  const officeBackstage = detectOfficeBackstageSaveAs(win, rawControls);
  if (officeBackstage.officeBackstageDetected) {
    return {
      kind: 'none',
      isModal: false,
      requiresHumanHandoff: false,
      dialogFlavor: 'office_backstage_save_as',
      standardWin32: false,
      officeBackstageDetected: true,
      officeApp: officeBackstage.officeApp,
      recommendedShortcut: 'F12',
      recommendedFlow: officeBackstage.recommendedFlow,
      recommendedControls: {
        filenameInputId: null,
        confirmButtonId: null,
        cancelButtonId: null,
      },
      ...(officeBackstage.matchedBackstageControl
        ? { matchedControls: { backstageView: officeBackstage.matchedBackstageControl } }
        : {}),
      reason: officeBackstage.reason,
    };
  }

  return emptyClassification('not_os_dialog');
}

// =============================================================================
// Save dialog button / action semantic classifier (for R3-02 artifact safety)
// =============================================================================

function matchesKnownControlRef(ctrl, ref, recommendedId) {
  if (!ctrl) return false;
  const ids = new Set(
    [ctrl.canonicalId, ctrl.automationId, ctrl.controlIdStr, ctrl.elementId, ctrl.id]
      .filter(Boolean)
      .map(v => String(v).trim().toLowerCase())
  );
  if (recommendedId && ids.has(String(recommendedId).trim().toLowerCase())) return true;
  if (ref && typeof ref === 'object') {
    for (const key of ['id', 'automationId', 'controlId', 'elementId']) {
      const val = ref[key];
      if (val && ids.has(String(val).trim().toLowerCase())) return true;
    }
    if (ref.nativeWindowHandle && ctrl.nativeWindowHandle && String(ref.nativeWindowHandle) === String(ctrl.nativeWindowHandle)) {
      return true;
    }
  }
  return false;
}

export function classifySaveDialogButton(control, dialogClassification = null) {
  if (control === null || control === undefined) {
    return {
      role: 'other',
      shouldRegisterArtifact: false,
      requiresHumanHandoff: false,
      reason: 'missing_control',
    };
  }
  const normalized = typeof control === 'string'
    ? normalizeControlEntry({ name: control, id: isShortControlId(control) ? control : undefined, elementId: /^uia:/i.test(control.trim()) ? control.trim() : undefined })
    : (typeof control === 'object' ? normalizeControlEntry(control) : null);
  if (!normalized) {
    return {
      role: 'other',
      shouldRegisterArtifact: false,
      requiresHumanHandoff: false,
      reason: 'invalid_control',
    };
  }

  const label = normalized.strippedName;
  const rawName = normalized.name;
  const cType = normalized.controlType;
  const dialogKind = cleanText(dialogClassification?.kind ?? dialogClassification?.dialogKind ?? '').toLowerCase();
  if (isUserChoiceDialog(dialogKind)) {
    return { role: 'other', requiresHumanHandoff: true, shouldRegisterArtifact: false, reason: dialogKind };
  }
  const rec = dialogClassification?.recommendedControls ?? null;
  const matched = dialogClassification?.matchedControls ?? null;

  // 1. Cancel / No / Close ALWAYS wins first so cancelling save NEVER registers an artifact.
  const isCancelByRef =
    matchesKnownControlRef(normalized, matched?.cancelButton, rec?.cancelButtonId) ||
    controlHasId(normalized, '2') ||
    controlHasId(normalized, '7') ||
    controlHasId(normalized, 'CommandButton_7');
  const isCancelByLabel = Boolean(label && CANCEL_BUTTON_RE.test(label)) || Boolean(rawName && CANCEL_BUTTON_RE.test(rawName));
  if (isCancelByRef || isCancelByLabel) {
    return {
      role: 'cancel',
      shouldRegisterArtifact: false,
      requiresHumanHandoff: false,
      reason: isCancelByRef ? 'cancel_control_id_match' : 'cancel_button_label_match',
    };
  }

  // 2. Overwrite confirmation ("Yes" / "是(Y)" / CommandButton_6 / IDYES=6)
  const isOverwriteByRef =
    matchesKnownControlRef(normalized, matched?.overwriteConfirmButton, null) ||
    controlHasId(normalized, '6') ||
    controlHasId(normalized, 'CommandButton_6');
  const isOverwriteByLabel = Boolean(label && OVERWRITE_CONFIRM_BUTTON_RE.test(label));
  if (
    isOverwriteByRef ||
    isOverwriteByLabel ||
    ((dialogKind === 'confirm_overwrite' || dialogKind === 'overwrite_confirm') && isButtonControl(normalized))
  ) {
    return {
      role: 'overwrite_confirm',
      shouldRegisterArtifact: false,
      requiresHumanHandoff: true,
      reason: isOverwriteByRef ? 'overwrite_confirm_id_match' : 'overwrite_confirm_label_match',
    };
  }

  // 3. Reject non-button controls (Edit, ComboBox, TreeItem, ListItem, ToolBar, etc.) from save_confirm.
  if (cType && NON_BUTTON_CONTROL_TYPES.has(cType)) {
    return {
      role: 'other',
      shouldRegisterArtifact: false,
      requiresHumanHandoff: false,
      reason: `non_button_control_${cType}`,
    };
  }

  // 4. Explicit Save / Export confirmation button (never on external_protocol / print_dialog)
  if (dialogKind !== 'external_protocol' && dialogKind !== 'print_dialog') {
    const isSaveByRef =
      matchesKnownControlRef(normalized, matched?.confirmButton, rec?.confirmButtonId) ||
      (controlHasId(normalized, '1') && (!label || SAVE_CONFIRM_EXACT_RE.test(label)));
    const isSaveByLabel = Boolean(label && SAVE_CONFIRM_EXACT_RE.test(label));
    if (isSaveByRef || isSaveByLabel) {
      return {
        role: 'save_confirm',
        shouldRegisterArtifact: true,
        requiresHumanHandoff: false,
        reason: isSaveByRef ? 'save_confirm_id_match' : 'save_confirm_label_match',
      };
    }
  }

  return {
    role: 'other',
    shouldRegisterArtifact: false,
    requiresHumanHandoff: false,
    reason: 'other_dialog_control',
  };
}

export function classifySaveDialogAction({ action, args = {}, control = null, dialogClassification = null } = {}) {
  const act = cleanText(action).replace(/^(?:mcp__[^_]+__|web:)?windows_computer_use_/, '').toLowerCase();
  const safeArgs = args && typeof args === 'object' ? args : {};
  const dialogKind = cleanText(dialogClassification?.kind ?? dialogClassification?.dialogKind ?? '').toLowerCase();
  if (isUserChoiceDialog(dialogKind)) {
    return { role: 'other', requiresHumanHandoff: true, shouldRegisterArtifact: false, reason: dialogKind };
  }

  if (act === 'keypress') {
    const rawKeys = Array.isArray(safeArgs.keys)
      ? safeArgs.keys
      : (typeof safeArgs.keys === 'string' ? [safeArgs.keys] : (typeof safeArgs.key === 'string' ? [safeArgs.key] : []));
    const tokens = new Set(
      rawKeys
        .flatMap(k => String(k ?? '').split('+'))
        .map(k => k.trim().toLowerCase())
        .filter(Boolean)
    );
    if (tokens.has('esc') || tokens.has('escape') || (tokens.has('alt') && tokens.has('f4'))) {
      return {
        role: 'cancel',
        shouldRegisterArtifact: false,
        requiresHumanHandoff: false,
        reason: 'cancel_key_chord',
      };
    }
    if ((tokens.has('enter') || tokens.has('return')) && !tokens.has('ctrl') && !tokens.has('control') && !tokens.has('alt')) {
      if (dialogKind === 'confirm_overwrite' || dialogKind === 'overwrite_confirm') {
        return {
          role: 'overwrite_confirm',
          shouldRegisterArtifact: false,
          requiresHumanHandoff: true,
          reason: 'overwrite_confirm_enter',
        };
      }
      if (control) {
        const focusedCls = classifySaveDialogButton(control, dialogClassification);
        if (focusedCls.role === 'cancel' || focusedCls.role === 'overwrite_confirm') {
          return focusedCls;
        }
      }
      return {
        role: 'save_confirm',
        shouldRegisterArtifact: true,
        requiresHumanHandoff: false,
        reason: 'save_confirm_enter',
      };
    }
    return {
      role: 'other',
      shouldRegisterArtifact: false,
      requiresHumanHandoff: false,
      reason: 'non_confirm_key',
    };
  }

  if (act === 'click' || act === 'invoke') {
    const targetCtrl = control ?? {
      elementId: safeArgs.elementId,
      automationId: safeArgs.automationId,
      controlId: safeArgs.controlId,
      name: safeArgs.name ?? safeArgs.elementName ?? safeArgs.target?.name ?? safeArgs.target?.text,
      controlType: safeArgs.controlType ?? safeArgs.target?.controlType,
      className: safeArgs.className,
    };
    return classifySaveDialogButton(targetCtrl, dialogClassification);
  }

  return {
    role: 'other',
    shouldRegisterArtifact: false,
    requiresHumanHandoff: false,
    reason: 'non_confirm_action',
  };
}

// =============================================================================
// ActiveModalRelay: Focus mutex & browser tab write gate while OS modal is live
// =============================================================================

function normalizeHandleKey(handle) {
  if (handle === null || handle === undefined) return '';
  if (typeof handle === 'bigint') return handle > 0n ? handle.toString(10) : '';
  if (typeof handle === 'number') {
    if (!Number.isFinite(handle) || handle === 0) return '';
    return String(Math.trunc(handle));
  }
  const text = String(handle).trim();
  if (!text) return '';
  if (/^0x[0-9a-f]+$/i.test(text)) {
    try {
      const parsed = BigInt(text);
      return parsed > 0n ? parsed.toString(10) : '';
    } catch {
      return text.toLowerCase();
    }
  }
  if (/^\d+$/.test(text)) {
    try {
      const parsed = BigInt(text);
      return parsed > 0n ? parsed.toString(10) : '';
    } catch {
      return text;
    }
  }
  return text.toLowerCase();
}

function collectNormalizedTabKeys({ browserTab, tabId, targetId } = {}) {
  const keys = new Set();
  for (const candidate of [browserTab, tabId, targetId]) {
    if (candidate === null || candidate === undefined) continue;
    const norm = normalizeTabKey(candidate);
    if (norm) keys.add(norm);
  }
  return keys;
}

function hasTabKeyIntersection(setA, setB) {
  if (!setA || !setB || setA.size === 0 || setB.size === 0) return false;
  for (const key of setA) {
    if (setB.has(key)) return true;
  }
  return false;
}

function normalizePid(pid) {
  if (pid === null || pid === undefined || pid === '') return null;
  const num = Number(pid);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.trunc(num);
}

function isOverwriteConfirmKind(dialogKind) {
  return dialogKind === 'confirm_overwrite' || dialogKind === 'overwrite_confirm';
}

export function isUserChoiceDialog(kind) {
  return kind === 'confirm_choice' || kind === 'confirm_exit';
}

function requiresConfirmation(kind) {
  return isOverwriteConfirmKind(kind) || isUserChoiceDialog(kind);
}

function suggestedActionForDialogKind(dialogKind) {
  if (dialogKind === 'external_protocol' || requiresConfirmation(dialogKind)) {
    return 'human_handoff_required';
  }
  if (dialogKind === 'print_dialog') {
    return 'handle_or_cancel_os_print_dialog';
  }
  return 'handle_os_dialog_on_desktop';
}

function requiresHandoffForDialogKind(dialogKind) {
  return dialogKind === 'external_protocol' || requiresConfirmation(dialogKind) || dialogKind === 'print_dialog';
}

function snapshotModalEntry(entry) {
  const needsConfirmation = requiresConfirmation(entry.dialogKind);
  const immediateHandoff = needsConfirmation || entry.dialogKind === 'external_protocol';
  const localPdfSafe = entry.dialogKind === 'print_dialog' && entry.localPdfOutputSafe === true;
  return {
    active: true,
    dialogHandle: entry.dialogHandle,
    dialogKind: entry.dialogKind,
    dialogTitle: entry.dialogTitle,
    browserTab: entry.browserTab,
    ...(entry.tabId !== null ? { tabId: entry.tabId } : {}),
    ...(entry.targetId !== null ? { targetId: entry.targetId } : {}),
    browserPid: entry.browserPid,
    ownerWindowHandle: entry.ownerWindowHandle,
    sessionId: entry.sessionId,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    expiresAt: entry.expiresAt,
    requiresHumanHandoff: localPdfSafe ? false : requiresHandoffForDialogKind(entry.dialogKind),
    ...(needsConfirmation ? { requiresHumanConfirmation: true } : {}),
    ...(immediateHandoff ? { immediateHandoff: true } : {}),
    ...(entry.virtualPdfPrinterDetected ? { virtualPdfPrinterDetected: true, localPdfOutputSafe: true } : {}),
    ...(entry.printToPdfStageTwo ? { printToPdfStageTwo: true } : {}),
    ...(entry.defaultExtension ? { defaultExtension: entry.defaultExtension } : {}),
    ...(entry.fileTypeComboText ? { fileTypeComboText: entry.fileTypeComboText } : {}),
    ...(entry.saveCandidatePaths && entry.saveCandidatePaths.length
      ? { saveCandidatePaths: [...entry.saveCandidatePaths] }
      : {}),
    // Working Anchor v2 compatible summary fields
    kind: entry.dialogKind,
    handle: entry.dialogHandle,
  };
}

export function createActiveModalRelay({ ttlMs = DEFAULT_MODAL_RELAY_TTL_MS, now = Date.now } = {}) {
  const defaultTtlMs = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0
    ? Math.trunc(Number(ttlMs))
    : DEFAULT_MODAL_RELAY_TTL_MS;
  const clock = typeof now === 'function' ? now : Date.now;
  const modals = new Map(); // handleKey -> internal entry
  let seqCounter = 0;

  function pruneExpired() {
    const ts = clock();
    for (const [key, entry] of modals.entries()) {
      if (ts >= entry.expiresAt) {
        modals.delete(key);
      }
    }
  }

  function sortedEntries(filterFn = null) {
    const out = [];
    for (const entry of modals.values()) {
      if (!filterFn || filterFn(entry)) out.push(entry);
    }
    out.sort((a, b) => (b.updatedAt - a.updatedAt) || (b.seq - a.seq));
    return out;
  }

  function registerModal({
    browserTab,
    tabId,
    targetId,
    browserPid,
    dialogHandle,
    hwnd,
    handle,
    dialogKind,
    dialogTitle,
    ownerWindowHandle,
    ownerHwnd,
    sessionId,
    ttlMs: entryTtlOverride,
    rawSavePath,
    savePath,
    fileTypeComboText,
    baseDirectory,
    saveCandidatePaths,
    allowExecutable = false,
    virtualPdfPrinterDetected,
    localPdfOutputSafe,
    printToPdfStageTwo,
    defaultExtension,
  } = {}) {
    pruneExpired();
    const resolvedHandle = [dialogHandle, hwnd, handle].find(v => normalizeHandleKey(v)) ?? null;
    const handleKey = normalizeHandleKey(resolvedHandle);
    if (!handleKey) {
      throw new Error('INVALID_MODAL_RELAY: dialogHandle is required.');
    }
    const ts = clock();
    const existing = modals.get(handleKey);
    const effectiveTtl = Number.isFinite(Number(entryTtlOverride)) && Number(entryTtlOverride) > 0
      ? Math.trunc(Number(entryTtlOverride))
      : defaultTtlMs;
    const incomingTab = typeof browserTab === 'string' && browserTab.trim()
      ? browserTab.trim()
      : (tabId !== undefined && tabId !== null && String(tabId).trim()
          ? String(tabId).trim()
          : (typeof targetId === 'string' && targetId.trim() ? targetId.trim() : null));
    const incomingTabId = tabId !== undefined && tabId !== null && String(tabId).trim() ? String(tabId).trim() : null;
    const incomingTargetId = typeof targetId === 'string' && targetId.trim() ? targetId.trim() : null;
    const incomingTabKeys = collectNormalizedTabKeys({
      browserTab: incomingTab,
      tabId: incomingTabId,
      targetId: incomingTargetId,
    });
    const sameExistingTab = Boolean(
      existing &&
      incomingTabKeys.size > 0 &&
      hasTabKeyIntersection(incomingTabKeys, existing.tabKeys)
    );
    const normalizedTab = incomingTab ?? existing?.browserTab ?? null;
    const normalizedTabId = incomingTabId ?? ((incomingTabKeys.size === 0 || sameExistingTab) ? (existing?.tabId ?? null) : null);
    const normalizedTargetId = incomingTargetId ?? ((incomingTabKeys.size === 0 || sameExistingTab) ? (existing?.targetId ?? null) : null);
    const tabKeys = collectNormalizedTabKeys({
      browserTab: normalizedTab,
      tabId: normalizedTabId,
      targetId: normalizedTargetId,
    });
    const incomingSession = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null;
    const normalizedSession = incomingSession ?? existing?.sessionId ?? null;
    const incomingOwner = [ownerWindowHandle, ownerHwnd].find(v => normalizeHandleKey(v)) ?? null;
    const incomingOwnerKey = normalizeHandleKey(incomingOwner);
    const resolvedOwner = incomingOwnerKey
      ? incomingOwner
      : (existing?.ownerWindowHandle ?? null);
    const resolvedOwnerKey = incomingOwnerKey || existing?.ownerHandleKey || null;
    const resolvedPid = normalizePid(browserPid) ?? existing?.browserPid ?? null;
    const resolvedKind = cleanText(dialogKind) || existing?.dialogKind || 'unknown';
    const resolvedTitle = typeof dialogTitle === 'string' && dialogTitle.trim()
      ? dialogTitle
      : (existing?.dialogTitle || (typeof dialogTitle === 'string' ? dialogTitle : ''));
    const resolvedVirtualPdf = virtualPdfPrinterDetected !== undefined
      ? Boolean(virtualPdfPrinterDetected)
      : Boolean(existing?.virtualPdfPrinterDetected);
    const resolvedLocalPdfSafe = localPdfOutputSafe !== undefined
      ? Boolean(localPdfOutputSafe)
      : (resolvedVirtualPdf || Boolean(existing?.localPdfOutputSafe));
    const resolvedPrintStageTwo = printToPdfStageTwo !== undefined
      ? Boolean(printToPdfStageTwo)
      : (Boolean(existing?.printToPdfStageTwo) || (resolvedKind === 'file_save' && PRINT_OUTPUT_SAVE_TITLE_RE.test(resolvedTitle)));
    const resolvedDefaultExt = cleanText(defaultExtension) || existing?.defaultExtension || (resolvedPrintStageTwo ? '.pdf' : '');
    const resolvedComboText = cleanText(fileTypeComboText) || existing?.fileTypeComboText || '';
    const resolvedComboExts = resolvedComboText ? parseFileTypeExtensions(resolvedComboText, { allowExecutable }) : [];
    const effectiveComboForCandidates = (resolvedPrintStageTwo && resolvedComboExts.length === 0)
      ? 'PDF Document (*.pdf)'
      : (resolvedComboText || (resolvedPrintStageTwo ? 'PDF Document (*.pdf)' : resolvedDefaultExt));
    const incomingSavePath = typeof (rawSavePath ?? savePath) === 'string' && (rawSavePath ?? savePath).trim()
      ? (rawSavePath ?? savePath).trim()
      : '';
    let resolvedSaveCandidates = existing?.saveCandidatePaths ? [...existing.saveCandidatePaths] : [];
    if (Array.isArray(saveCandidatePaths) && saveCandidatePaths.length > 0) {
      resolvedSaveCandidates = saveCandidatePaths.filter(p => typeof p === 'string' && p.trim()).map(p => p.trim());
    } else if (incomingSavePath) {
      resolvedSaveCandidates = buildSaveAsCandidatePaths(incomingSavePath, effectiveComboForCandidates, {
        baseDirectory,
        allowExecutable,
      });
    }

    const entry = {
      handleKey,
      dialogHandle: resolvedHandle,
      browserTab: normalizedTab,
      tabId: normalizedTabId,
      targetId: normalizedTargetId,
      tabKey: normalizeTabKey(normalizedTab) || null,
      tabKeys,
      browserPid: resolvedPid,
      dialogKind: resolvedKind,
      dialogTitle: resolvedTitle,
      ownerWindowHandle: resolvedOwner,
      ownerHandleKey: resolvedOwnerKey,
      sessionId: normalizedSession,
      virtualPdfPrinterDetected: resolvedVirtualPdf,
      localPdfOutputSafe: resolvedLocalPdfSafe,
      printToPdfStageTwo: resolvedPrintStageTwo,
      defaultExtension: resolvedDefaultExt,
      fileTypeComboText: resolvedComboText,
      saveCandidatePaths: resolvedSaveCandidates,
      createdAt: existing ? existing.createdAt : ts,
      updatedAt: ts,
      expiresAt: ts + effectiveTtl,
      seq: ++seqCounter,
    };
    modals.set(handleKey, entry);
    return snapshotModalEntry(entry);
  }

  function shouldSuppressBrowserBringToFront({
    browserTab,
    tabId,
    targetId,
    browserPid,
    ownerWindowHandle,
    ownerHwnd,
  } = {}) {
    pruneExpired();
    if (modals.size === 0) return false;
    const callerTabKeys = collectNormalizedTabKeys({ browserTab, tabId, targetId });
    const callerOwnerKey = normalizeHandleKey(ownerWindowHandle ?? ownerHwnd);
    const pid = normalizePid(browserPid);
    if (callerTabKeys.size === 0 && !callerOwnerKey && pid === null) return false;

    for (const entry of modals.values()) {
      if (hasTabKeyIntersection(callerTabKeys, entry.tabKeys)) return true;
      if (callerOwnerKey && entry.ownerHandleKey) {
        if (callerOwnerKey === entry.ownerHandleKey) return true;
        continue;
      }
      if (pid !== null && entry.browserPid !== null && entry.browserPid === pid) return true;
    }
    return false;
  }

  function checkTabWriteBlocked({
    browserTab,
    tabId,
    targetId,
    browserPid,
    ownerWindowHandle,
    ownerHwnd,
  } = {}) {
    pruneExpired();
    if (modals.size === 0) return { blocked: false };
    const callerTabKeys = collectNormalizedTabKeys({ browserTab, tabId, targetId });
    const callerOwnerKey = normalizeHandleKey(ownerWindowHandle ?? ownerHwnd);
    const pid = normalizePid(browserPid);
    if (callerTabKeys.size === 0 && !callerOwnerKey && pid === null) return { blocked: false };

    const ordered = sortedEntries();
    let matched = null;
    let matchScope = null;

    if (callerTabKeys.size > 0) {
      // 1. Exact tab/target match ALWAYS takes priority and prevents false-locking sibling tabs.
      matched = ordered.find(entry => hasTabKeyIntersection(callerTabKeys, entry.tabKeys)) ?? null;
      if (matched) {
        matchScope = 'tab';
      } else if (callerOwnerKey) {
        // 2. Explicit same top-level owner window (Win32 modal disables its owner window).
        matched = ordered.find(entry => entry.ownerHandleKey && entry.ownerHandleKey === callerOwnerKey) ?? null;
        if (matched) matchScope = 'owner_window';
      }
      if (!matched && pid !== null) {
        // 3. Conservative process fallback ONLY for modals whose originating tab is unknown (tabKeys empty).
        //    Never lock an unrelated known tab purely because it shares the same browserPid (W7R-05 P0-02).
        matched = ordered.find(entry => {
          if (entry.tabKeys.size > 0) return false;
          if (callerOwnerKey && entry.ownerHandleKey && entry.ownerHandleKey !== callerOwnerKey) return false;
          return entry.browserPid !== null && entry.browserPid === pid;
        }) ?? null;
        if (matched) matchScope = 'process_unknown_tab';
      }
    } else {
      // Caller tab is unknown: match conservatively by owner window first, then browserPid.
      if (callerOwnerKey) {
        matched = ordered.find(entry => entry.ownerHandleKey && entry.ownerHandleKey === callerOwnerKey) ?? null;
        if (matched) matchScope = 'owner_window';
      }
      if (!matched && pid !== null) {
        matched = ordered.find(entry => {
          if (callerOwnerKey && entry.ownerHandleKey && entry.ownerHandleKey !== callerOwnerKey) return false;
          return entry.browserPid !== null && entry.browserPid === pid;
        }) ?? null;
        if (matched) matchScope = 'process';
      }
    }

    if (!matched) return { blocked: false };
    const needsConfirmation = requiresConfirmation(matched.dialogKind);
    const localPdfSafe = matched.dialogKind === 'print_dialog' && matched.localPdfOutputSafe === true;
    return {
      blocked: true,
      code: BROWSER_OS_DIALOG_OPEN_CODE,
      matchScope,
      dialogHandle: matched.dialogHandle,
      dialogKind: matched.dialogKind,
      dialogTitle: matched.dialogTitle,
      ownerWindowHandle: matched.ownerWindowHandle,
      requiresHumanHandoff: localPdfSafe ? false : requiresHandoffForDialogKind(matched.dialogKind),
      ...(needsConfirmation ? { requiresHumanConfirmation: true, immediateHandoff: true } : {}),
      ...(matched.virtualPdfPrinterDetected ? { virtualPdfPrinterDetected: true, localPdfOutputSafe: true } : {}),
      ...(matched.printToPdfStageTwo ? { printToPdfStageTwo: true, defaultExtension: matched.defaultExtension || '.pdf' } : {}),
      suggestedAction: localPdfSafe ? 'handle_os_dialog_on_desktop' : suggestedActionForDialogKind(matched.dialogKind),
    };
  }

  function clearModal({
    dialogHandle,
    hwnd,
    handle,
    browserTab,
    tabId,
    targetId,
    browserPid,
    ownerWindowHandle,
    ownerHwnd,
    sessionId,
  } = {}) {
    pruneExpired();
    const handleKey = normalizeHandleKey(dialogHandle) || normalizeHandleKey(hwnd) || normalizeHandleKey(handle);
    const filterTabKeys = collectNormalizedTabKeys({ browserTab, tabId, targetId });
    const ownerKey = normalizeHandleKey(ownerWindowHandle) || normalizeHandleKey(ownerHwnd);
    const pid = normalizePid(browserPid);
    const sid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : '';

    if (!handleKey && filterTabKeys.size === 0 && !ownerKey && pid === null && !sid) {
      return { cleared: false, clearedCount: 0, clearedHandles: [] };
    }

    const clearedHandles = [];
    if (handleKey) {
      // B15 P2-4: Even when dialogHandle is provided, strictly enforce any explicitly supplied
      // sessionId / browserTab / browserPid / ownerWindowHandle filters to prevent cross-session clearing.
      const entry = modals.get(handleKey);
      if (entry) {
        const sidOk = !sid || entry.sessionId === sid;
        const tabOk = filterTabKeys.size === 0 || hasTabKeyIntersection(filterTabKeys, entry.tabKeys);
        const ownerOk = !ownerKey || entry.ownerHandleKey === ownerKey;
        const pidOk = pid === null || entry.browserPid === pid;
        if (sidOk && tabOk && ownerOk && pidOk) {
          modals.delete(handleKey);
          clearedHandles.push(entry.dialogHandle);
        }
      }
    } else {
      for (const [key, entry] of modals.entries()) {
        if (filterTabKeys.size > 0 && !hasTabKeyIntersection(filterTabKeys, entry.tabKeys)) continue;
        if (ownerKey && entry.ownerHandleKey !== ownerKey) continue;
        if (pid !== null && entry.browserPid !== pid) continue;
        if (sid && entry.sessionId !== sid) continue;
        modals.delete(key);
        clearedHandles.push(entry.dialogHandle);
      }
    }

    return {
      cleared: clearedHandles.length > 0,
      clearedCount: clearedHandles.length,
      clearedHandles,
    };
  }

  function reconcileLiveWindows(liveHandles) {
    pruneExpired();
    if (liveHandles === null || liveHandles === undefined || typeof liveHandles[Symbol.iterator] !== 'function') {
      return { releasedCount: 0, releasedHandles: [], remainingCount: modals.size };
    }
    const liveKeys = new Set();
    for (const item of liveHandles) {
      const candidate = item && typeof item === 'object'
        ? (item.nativeWindowHandle ?? item.hwnd ?? item.handle ?? item.dialogHandle)
        : item;
      const key = normalizeHandleKey(candidate);
      if (key) liveKeys.add(key);
    }

    const releasedHandles = [];
    for (const [key, entry] of modals.entries()) {
      if (!liveKeys.has(key)) {
        modals.delete(key);
        releasedHandles.push(entry.dialogHandle);
      }
    }

    return {
      releasedCount: releasedHandles.length,
      releasedHandles,
      remainingCount: modals.size,
    };
  }

  function getActiveForSession(sessionId) {
    pruneExpired();
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return [];
    return sortedEntries(entry => entry.sessionId === sid).map(snapshotModalEntry);
  }

  function updateSaveCandidates({
    dialogHandle,
    hwnd,
    handle,
    rawPath,
    fileTypeComboText,
    baseDirectory,
    allowExecutable = false,
  } = {}) {
    pruneExpired();
    const handleKey = normalizeHandleKey(dialogHandle) || normalizeHandleKey(hwnd) || normalizeHandleKey(handle);
    if (!handleKey) return null;
    const entry = modals.get(handleKey);
    if (!entry) return null;
    const comboText = cleanText(fileTypeComboText) || entry.fileTypeComboText || '';
    const comboExts = comboText ? parseFileTypeExtensions(comboText, { allowExecutable }) : [];
    const effectiveCombo = (entry.printToPdfStageTwo && comboExts.length === 0)
      ? 'PDF Document (*.pdf)'
      : (comboText || (entry.printToPdfStageTwo ? 'PDF Document (*.pdf)' : (entry.defaultExtension || '')));
    const candidates = buildSaveAsCandidatePaths(rawPath, effectiveCombo, {
      baseDirectory,
      allowExecutable,
    });
    entry.fileTypeComboText = comboText;
    entry.saveCandidatePaths = candidates;
    entry.updatedAt = clock();
    return {
      dialogHandle: entry.dialogHandle,
      fileTypeComboText: comboText || null,
      saveCandidatePaths: [...candidates],
    };
  }

  function getSaveCandidatePaths(handleOrFilter) {
    pruneExpired();
    if (handleOrFilter === null || handleOrFilter === undefined) return [];
    const directKey = (typeof handleOrFilter !== 'object')
      ? normalizeHandleKey(handleOrFilter)
      : (normalizeHandleKey(handleOrFilter.dialogHandle) || normalizeHandleKey(handleOrFilter.hwnd) || normalizeHandleKey(handleOrFilter.handle));
    if (directKey) {
      const entry = modals.get(directKey);
      return entry?.saveCandidatePaths ? [...entry.saveCandidatePaths] : [];
    }
    const sid = typeof handleOrFilter.sessionId === 'string' ? handleOrFilter.sessionId.trim() : '';
    const ordered = sortedEntries(entry => (!sid || entry.sessionId === sid) && entry.saveCandidatePaths?.length > 0);
    return ordered.length ? [...ordered[0].saveCandidatePaths] : [];
  }

  function getImmediateHandoffModal({
    browserTab,
    tabId,
    targetId,
    browserPid,
    ownerWindowHandle,
    parentDialogHandle,
    sessionId,
  } = {}) {
    pruneExpired();
    const filterTabKeys = collectNormalizedTabKeys({ browserTab, tabId, targetId });
    const ownerKey = normalizeHandleKey(parentDialogHandle ?? ownerWindowHandle);
    const pid = normalizePid(browserPid);
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';

    const candidates = sortedEntries(entry => {
      if (!requiresConfirmation(entry.dialogKind) && entry.dialogKind !== 'external_protocol') {
        return false;
      }
      if (sid && entry.sessionId !== sid) return false;
      if (ownerKey && entry.ownerHandleKey === ownerKey) return true;
      if (filterTabKeys.size > 0 && hasTabKeyIntersection(filterTabKeys, entry.tabKeys)) return true;
      if (pid !== null && entry.browserPid === pid) return true;
      return !ownerKey && filterTabKeys.size === 0 && pid === null;
    });
    if (!candidates.length) return null;
    const hit = candidates[0];
    const isOverwrite = isOverwriteConfirmKind(hit.dialogKind);
    return {
      handoffRequired: true,
      immediateHandoff: true,
      dialogHandle: hit.dialogHandle,
      dialogKind: isOverwrite ? 'overwrite_confirm' : hit.dialogKind,
      canonicalKind: isOverwrite ? 'confirm_overwrite' : hit.dialogKind,
      dialogTitle: hit.dialogTitle,
      ownerWindowHandle: hit.ownerWindowHandle,
      requiresHumanConfirmation: isOverwrite || isUserChoiceDialog(hit.dialogKind),
      requiresHumanHandoff: true,
      suggestedAction: 'human_handoff_required',
      modal: snapshotModalEntry(hit),
    };
  }

  function listActive() {
    pruneExpired();
    return sortedEntries().map(snapshotModalEntry);
  }

  return Object.freeze({
    registerModal,
    shouldSuppressBrowserBringToFront,
    checkTabWriteBlocked,
    clearModal,
    reconcileLiveWindows,
    getActiveForSession,
    listActive,
    updateSaveCandidates,
    getSaveCandidatePaths,
    getImmediateHandoffModal,
  });
}

// =============================================================================
// validateNativeDialogPath: Hardened #32770 path validation fence
// =============================================================================

function parseWin32AbsolutePath(rawText, { allowUnc = false } = {}) {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) {
    return { error: 'empty_path', message: 'Native dialog path must not be empty.' };
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return { error: 'control_characters_blocked', message: 'Control characters are forbidden in native dialog paths.' };
  }
  if (DEVICE_NAMESPACE_RE.test(trimmed)) {
    return { error: 'device_namespace_blocked', message: 'Windows device namespace paths (\\\\?\\, \\\\.\\, \\??\\) are blocked.' };
  }
  if (WILDCARD_CHAR_RE.test(trimmed)) {
    return { error: 'wildcard_not_allowed', message: 'Wildcard characters (* and ?) are forbidden in native dialog paths.' };
  }
  if (NETWORK_FILE_URL_RE.test(trimmed)) {
    return { error: 'unc_path_blocked', isUnc: true, message: 'Network file URLs are blocked.' };
  }

  // UNC network share path: \\server\share\... or //server/share/...
  if (UNC_PREFIX_RE.test(trimmed)) {
    if (!allowUnc) {
      return { error: 'unc_path_blocked', isUnc: true, message: 'UNC network share paths are blocked unless explicitly allowed.' };
    }
    const withoutPrefix = trimmed.replace(/^[\\/]+/, '');
    if (withoutPrefix.includes(':')) {
      return { error: 'ntfs_ads_blocked', isUnc: true, message: 'NTFS Alternate Data Streams (:) are forbidden.' };
    }
    const rawSegments = withoutPrefix.split(/[\\/]+/);
    const server = rawSegments[0] ?? '';
    const share = rawSegments[1] ?? '';
    if (!server || !share || server === '.' || server === '..' || share === '.' || share === '..') {
      return { error: 'invalid_file_path', isUnc: true, message: 'UNC path must include valid server and share segments.' };
    }
    const restSegments = rawSegments.slice(2);
    for (const seg of restSegments) {
      if (seg === '..' || (seg.length >= 2 && seg.replace(/[. ]+$/, '') === '')) {
        return { error: 'path_traversal', isUnc: true, message: 'Directory traversal (..) is forbidden in native dialog paths.' };
      }
      if (seg && WINDOWS_RESERVED_DEVICE_NAME_RE.test(seg.replace(/[. ]+$/, ''))) {
        return { error: 'reserved_device_name', isUnc: true, message: `Windows reserved device name "${seg}" is forbidden.` };
      }
    }
    if (/[\\/]$/.test(trimmed)) {
      return { error: 'directory_not_allowed', isUnc: true, message: 'Native dialog path must point to a file, not a directory.' };
    }
    const cleanRest = restSegments.filter(seg => seg !== '' && seg !== '.');
    if (cleanRest.length === 0) {
      return { error: 'invalid_file_path', isUnc: true, message: 'Native dialog path must point to a file, not a bare share root.' };
    }
    const root = `\\\\${server}\\${share}`;
    const normalized = `${root}\\${cleanRest.join('\\')}`;
    return {
      isUnc: true,
      root,
      segments: cleanRest,
      normalized,
      compareKey: normalized.toLowerCase(),
    };
  }

  // Windows drive absolute path: C:\... or C:/...
  const driveMatch = /^([A-Za-z]):([\\/])(.*)$/.exec(trimmed);
  if (!driveMatch) {
    // Catch drive-relative paths with ADS like "C:foo:stream" or bare relative paths
    if (/^[A-Za-z]:/.test(trimmed) && trimmed.slice(2).includes(':')) {
      return { error: 'ntfs_ads_blocked', isUnc: false, message: 'NTFS Alternate Data Streams (:) are forbidden.' };
    }
    return { error: 'relative_path_not_allowed', isUnc: false, message: 'Native dialog path must be an absolute Windows drive path.' };
  }

  const drive = driveMatch[1].toUpperCase();
  const rest = driveMatch[3];

  // Any colon after the drive letter (X:) indicates an NTFS Alternate Data Stream
  if (rest.includes(':')) {
    return { error: 'ntfs_ads_blocked', isUnc: false, message: 'NTFS Alternate Data Streams (:) are forbidden in native dialog paths.' };
  }

  const rawSegments = rest.split(/[\\/]+/);
  for (const seg of rawSegments) {
    if (seg === '..' || (seg.length >= 2 && seg.replace(/[. ]+$/, '') === '')) {
      return { error: 'path_traversal', isUnc: false, message: 'Directory traversal (..) is forbidden in native dialog paths.' };
    }
    if (seg && WINDOWS_RESERVED_DEVICE_NAME_RE.test(seg.replace(/[. ]+$/, ''))) {
      return { error: 'reserved_device_name', isUnc: false, message: `Windows reserved device name "${seg}" is forbidden.` };
    }
  }

  const cleanSegments = rawSegments.filter(seg => seg !== '' && seg !== '.');
  if (cleanSegments.length === 0) {
    return { error: 'invalid_file_path', isUnc: false, message: 'Native dialog path must point to a file, not a bare drive root.' };
  }
  if (/[\\/]$/.test(trimmed)) {
    return { error: 'directory_not_allowed', isUnc: false, message: 'Native dialog path must point to a file, not a directory.' };
  }

  const root = `${drive}:\\`;
  const normalized = `${root}${cleanSegments.join('\\')}`;
  return {
    isUnc: false,
    root,
    segments: cleanSegments,
    normalized,
    compareKey: normalized.toLowerCase(),
  };
}

function normalizeDirectoryPath(rawDir, { allowUnc = false } = {}) {
  const trimmed = String(rawDir ?? '').trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || DEVICE_NAMESPACE_RE.test(trimmed)) return null;

  if (UNC_PREFIX_RE.test(trimmed)) {
    if (!allowUnc) return null;
    const withoutPrefix = trimmed.replace(/^[\\/]+/, '');
    if (withoutPrefix.includes(':')) return null;
    const parts = withoutPrefix.split(/[\\/]+/);
    if (parts.length < 2 || !parts[0] || !parts[1]) return null;
    const rest = parts.slice(2);
    if (rest.some(s => s === '..')) return null;
    const clean = rest.filter(s => s !== '' && s !== '.');
    const normalized = clean.length ? `\\\\${parts[0]}\\${parts[1]}\\${clean.join('\\')}` : `\\\\${parts[0]}\\${parts[1]}`;
    return { isUnc: true, normalized, compareKey: normalized.toLowerCase(), segmentCount: clean.length };
  }

  const driveMatch = /^([A-Za-z]):([\\/])(.*)$/.exec(trimmed);
  if (!driveMatch) return null;
  const drive = driveMatch[1].toUpperCase();
  const rest = driveMatch[3];
  if (rest.includes(':')) return null;
  const parts = rest.split(/[\\/]+/);
  if (parts.some(s => s === '..')) return null;
  const clean = parts.filter(s => s !== '' && s !== '.');
  const normalized = clean.length ? `${drive}:\\${clean.join('\\')}` : `${drive}:\\`;
  return { isUnc: false, normalized, compareKey: normalized.toLowerCase(), segmentCount: clean.length };
}

function isInsideDirKey(candidateKey, dirKey) {
  if (!candidateKey || !dirKey) return false;
  if (candidateKey === dirKey) return true;
  const prefix = dirKey.endsWith('\\') ? dirKey : `${dirKey}\\`;
  return candidateKey.startsWith(prefix);
}

function extractNormalizedExtension(filePath) {
  const base = path.win32.basename(String(filePath ?? ''));
  const cleaned = base.replace(/[\s.]+$/, '').toLowerCase();
  const dot = cleaned.lastIndexOf('.');
  if (dot <= 0) return '';
  return cleaned.slice(dot);
}

function collectBlockedSystemDirs(customDirs, env = process.env) {
  const dirs = [];
  const seen = new Set();
  const add = (raw) => {
    const parsed = normalizeDirectoryPath(raw, { allowUnc: false });
    if (!parsed || seen.has(parsed.compareKey)) return;
    seen.add(parsed.compareKey);
    dirs.push(parsed);
  };
  for (const d of DEFAULT_BLOCKED_SYSTEM_DIRS) add(d);
  for (const envKey of ['SystemRoot', 'WINDIR', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData']) {
    if (typeof env?.[envKey] === 'string' && env[envKey].trim()) add(env[envKey]);
  }
  if (Array.isArray(customDirs) || customDirs instanceof Set) {
    for (const d of customDirs) add(d);
  }
  return dirs;
}

function isBlockedSystemPath(normalizedPath, blockedDirs) {
  const key = normalizedPath.toLowerCase();
  for (const pattern of DEFAULT_SENSITIVE_DIR_PATTERNS) {
    if (pattern.test(normalizedPath)) return true;
  }
  for (const dir of blockedDirs) {
    if (isInsideDirKey(key, dir.compareKey)) return true;
  }
  return false;
}

function normalizeAllowedRootsInput(allowedRoots, { allowUnc = false } = {}) {
  if (allowedRoots === undefined || allowedRoots === null) return null;
  const rawList = typeof allowedRoots === 'string'
    ? allowedRoots.split('|').map(x => x.trim()).filter(Boolean)
    : (Array.isArray(allowedRoots) || allowedRoots instanceof Set ? [...allowedRoots] : []);
  const parsed = [];
  for (const item of rawList) {
    const norm = normalizeDirectoryPath(item, { allowUnc });
    if (norm) parsed.push(norm);
  }
  return parsed;
}

function findMatchingRoot(candidateKey, roots) {
  let best = null;
  for (const root of roots) {
    if (isInsideDirKey(candidateKey, root.compareKey)) {
      if (!best || root.compareKey.length > best.compareKey.length) {
        best = root;
      }
    }
  }
  return best;
}

function isReparseOrSymlink(stat) {
  if (!stat || typeof stat !== 'object') return false;
  return stat.isSymbolicLink?.() === true || stat.isReparsePoint === true;
}

function prefixPathForSegment(parsed, segmentIndexExclusive) {
  const slice = parsed.segments.slice(0, segmentIndexExclusive);
  if (parsed.isUnc) {
    return slice.length ? `${parsed.root}\\${slice.join('\\')}` : parsed.root;
  }
  return slice.length ? `${parsed.root}${slice.join('\\')}` : parsed.root;
}

function isShortNameHighRiskLeaf(filePath) {
  const base = path.win32.basename(String(filePath ?? '')).replace(/[\s.]+$/, '');
  const m = SHORT_NAME_SEGMENT_RE.exec(base);
  if (!m || !m[3]) return false;
  return SHORT_NAME_HIGH_RISK_EXTS.has(`.${m[3].toLowerCase()}`);
}

function is83ShortNameExpansion(lexicalSeg, realSeg) {
  const m = SHORT_NAME_SEGMENT_RE.exec(lexicalSeg);
  if (!m) return false;
  const shortPrefix = m[1].toUpperCase();
  const shortExt = m[3] ? m[3].toUpperCase() : '';
  const realClean = String(realSeg ?? '').trim();
  if (!realClean) return false;
  const lastDot = realClean.lastIndexOf('.');
  const realStemRaw = lastDot > 0 ? realClean.slice(0, lastDot) : realClean;
  const realExtRaw = lastDot > 0 ? realClean.slice(lastDot + 1) : '';
  // NTFS strips spaces and dots from long stems before taking the 1..6 char 8.3 prefix.
  const realStemCompact = realStemRaw.replace(/[\s.]+/g, '').toUpperCase();
  if (!realStemCompact.startsWith(shortPrefix)) return false;
  if (shortExt) {
    const realExtCompact = realExtRaw.replace(/\s+/g, '').toUpperCase();
    if (!realExtCompact.startsWith(shortExt)) return false;
  }
  return true;
}

function isConsistentRealpathForLexical(lexicalParsed, realParsed) {
  if (!lexicalParsed || !realParsed) return false;
  if (lexicalParsed.isUnc !== realParsed.isUnc) return false;
  if (lexicalParsed.root.toLowerCase() !== realParsed.root.toLowerCase()) return false;
  if (lexicalParsed.segments.length !== realParsed.segments.length) return false;
  for (let i = 0; i < lexicalParsed.segments.length; i++) {
    const lexSeg = lexicalParsed.segments[i];
    const realSeg = realParsed.segments[i];
    if (lexSeg.toLowerCase() === realSeg.toLowerCase()) continue;
    if (!is83ShortNameExpansion(lexSeg, realSeg)) return false;
  }
  return true;
}

function hasTrailingDotOrSpace(rawPath, segments) {
  const rawStr = String(rawPath ?? '');
  if (/[. ]+$/.test(rawStr)) return true;
  if (Array.isArray(segments) && segments.some(seg => /[. ]+$/.test(seg))) return true;
  return false;
}

function isPlainSingleSegmentFilename(rawInput) {
  if (typeof rawInput !== 'string') return false;
  if (CONTROL_CHAR_RE.test(rawInput)) return false;
  const trimmed = rawInput.trim();
  if (!trimmed) return false;
  if (/[\\/:]/.test(trimmed)) return false;
  if (trimmed === '.' || trimmed.includes('..')) return false;
  if (trimmed.replace(/[. ]+$/, '') === '') return false;
  return true;
}

function resolveBaseDirectory(baseDirectory, { allowUnc = false } = {}) {
  if (typeof baseDirectory !== 'string') return null;
  const trimmed = baseDirectory.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(baseDirectory) || WILDCARD_CHAR_RE.test(trimmed) || NETWORK_FILE_URL_RE.test(trimmed)) {
    return null;
  }
  const normalizedDir = normalizeDirectoryPath(trimmed, { allowUnc });
  if (!normalizedDir) return null;
  // Reject dot-only traversal variants (e.g. "...") or Windows reserved device segments in baseDirectory.
  const rawParts = normalizedDir.isUnc
    ? trimmed.replace(/^[\\/]+/, '').split(/[\\/]+/).slice(2)
    : trimmed.slice(3).split(/[\\/]+/);
  for (const seg of rawParts) {
    if (seg === '..' || (seg.length >= 2 && seg.replace(/[. ]+$/, '') === '')) return null;
    if (seg && WINDOWS_RESERVED_DEVICE_NAME_RE.test(seg.replace(/[. ]+$/, ''))) return null;
  }
  return normalizedDir;
}

export function validateNativeDialogPath(
  rawPath,
  {
    mode = 'open',
    allowedRoots,
    allowExecutable = false,
    allowUnc = false,
    blockedSystemDirs,
    requireExisting = false,
    baseDirectory,
    fileTypeComboText,
    fileTypeFilter,
    env = process.env,
    fsOps,
  } = {}
) {
  const fail = (reason, message, extra = {}) => ({
    ok: false,
    mode,
    normalizedPath: extra.normalizedPath ?? null,
    realPath: extra.realPath ?? null,
    resolvedPath: extra.resolvedPath ?? extra.realPath ?? extra.normalizedPath ?? null,
    withinAllowedRoots: false,
    matchedRoot: null,
    isUnc: Boolean(extra.isUnc),
    extension: extra.extension ?? '',
    code: NATIVE_DIALOG_PATH_DENIED_CODE,
    reason,
    message,
  });

  if (mode !== 'open' && mode !== 'save') {
    return fail('invalid_mode', `Invalid native dialog validation mode "${String(mode)}"; expected "open" or "save".`);
  }

  let effectiveRawPath = rawPath;
  if (baseDirectory !== undefined && baseDirectory !== null && isPlainSingleSegmentFilename(rawPath)) {
    const baseDirInfo = resolveBaseDirectory(baseDirectory, { allowUnc });
    if (baseDirInfo) {
      effectiveRawPath = path.win32.join(baseDirInfo.normalized, rawPath.trim());
    }
  }

  const parsed = parseWin32AbsolutePath(effectiveRawPath, { allowUnc });
  if (parsed.error) {
    return fail(parsed.error, parsed.message, { isUnc: parsed.isUnc });
  }

  const normalizedPath = parsed.normalized;
  const extension = extractNormalizedExtension(normalizedPath);
  const blockedDirs = collectBlockedSystemDirs(blockedSystemDirs, env);

  // 1. Block Windows sensitive system & startup persistence directories (lexical)
  if (!parsed.isUnc && isBlockedSystemPath(normalizedPath, blockedDirs)) {
    return fail(
      'blocked_system_directory',
      `Path "${normalizedPath}" targets a protected Windows system or startup directory.`,
      { normalizedPath, isUnc: parsed.isUnc, extension }
    );
  }

  // 2. Block executable / script extensions when !allowExecutable
  //    (runs before trailing-dot rejection so "tricky.exe..." reports executable_extension_blocked)
  if (!allowExecutable && extension && EXECUTABLE_EXT_SET.has(extension)) {
    return fail(
      'executable_extension_blocked',
      `Executable or script file extension "${extension}" is blocked in native dialog (${mode}) mode.`,
      { normalizedPath, isUnc: parsed.isUnc, extension }
    );
  }

  // 2b. Block trailing dots or trailing spaces on path segments (Win32 silent-strip evasion)
  if (hasTrailingDotOrSpace(rawPath, parsed.segments)) {
    return fail(
      'trailing_dot_or_space_blocked',
      `Path "${normalizedPath}" contains a trailing dot or space that Windows silently strips.`,
      { normalizedPath, isUnc: parsed.isUnc, extension }
    );
  }

  // 3. Enforce lexical allowedRoots containment when provided
  const normalizedRoots = normalizeAllowedRootsInput(allowedRoots, { allowUnc });
  let matchedRoot = null;
  if (normalizedRoots !== null) {
    matchedRoot = findMatchingRoot(parsed.compareKey, normalizedRoots);
    if (!matchedRoot) {
      return fail(
        'outside_allowed_roots',
        `Path "${normalizedPath}" is outside the configured allowedRoots.`,
        { normalizedPath, isUnc: parsed.isUnc, extension }
      );
    }
  }

  // 4. Filesystem inspection: symlink / Windows directory junction / realpath escape guard
  const doLstat = fsOps?.lstatSync ?? lstatSync;
  const doRealpath = fsOps?.realpathSync ?? (realpathSync.native ?? realpathSync);

  // Determine the starting segment depth for symlink/junction traversal checks.
  // When allowedRoots is set, check every component below the matched root up to the leaf
  // (plus the leaf itself) so outer OS mount junctions do not cause false positives while
  // any symlink/junction inside the allowed root is always caught.
  const startSegIdx = matchedRoot ? Math.max(1, matchedRoot.segmentCount + 1) : 1;

  let leafStat = null;
  let leafExists = false;
  try {
    leafStat = doLstat(normalizedPath);
    leafExists = Boolean(leafStat);
  } catch (err) {
    if (err?.code && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
      if (err.code === 'ELOOP') {
        return fail('symlink_or_junction_blocked', 'Symbolic link loop detected in native dialog path.', {
          normalizedPath,
          isUnc: parsed.isUnc,
          extension,
        });
      }
      // Fail closed on unexpected stat/permission errors instead of skipping security checks.
      return fail(
        'realpath_unavailable',
        `Cannot safely inspect native dialog path "${normalizedPath}" (${err.code}).`,
        { normalizedPath, isUnc: parsed.isUnc, extension }
      );
    }
  }

  if (leafExists) {
    if (isReparseOrSymlink(leafStat)) {
      return fail(
        'symlink_or_junction_blocked',
        `Path "${normalizedPath}" is a symbolic link or reparse point and is blocked.`,
        { normalizedPath, isUnc: parsed.isUnc, extension }
      );
    }
    if (leafStat.isDirectory?.() === true) {
      return fail(
        'directory_not_allowed',
        `Path "${normalizedPath}" points to a directory rather than a regular file.`,
        { normalizedPath, isUnc: parsed.isUnc, extension }
      );
    }
  } else if (mode === 'open' && requireExisting) {
    return fail(
      'file_not_found',
      `Target file "${normalizedPath}" does not exist on disk.`,
      { normalizedPath, isUnc: parsed.isUnc, extension }
    );
  }

  // Walk every intermediate ancestor component to catch Windows directory junctions (mklink /J)
  // and directory symlinks, even when the leaf itself is a regular file or does not exist yet.
  let deepestExistingAncestor = null;
  let deepestExistingDepth = 0;
  for (let i = startSegIdx; i < parsed.segments.length; i++) {
    const ancestorPath = prefixPathForSegment(parsed, i);
    try {
      const st = doLstat(ancestorPath);
      if (isReparseOrSymlink(st)) {
        return fail(
          'symlink_or_junction_blocked',
          `Ancestor directory "${ancestorPath}" is a symbolic link or Windows directory junction.`,
          { normalizedPath, isUnc: parsed.isUnc, extension }
        );
      }
      deepestExistingAncestor = ancestorPath;
      deepestExistingDepth = i;
    } catch (err) {
      if (err?.code === 'ELOOP') {
        return fail('symlink_or_junction_blocked', 'Symbolic link loop detected in ancestor directory.', {
          normalizedPath,
          isUnc: parsed.isUnc,
          extension,
        });
      }
      if (err?.code && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
        return fail(
          'realpath_unavailable',
          `Cannot safely inspect ancestor directory "${ancestorPath}" (${err.code}).`,
          { normalizedPath, isUnc: parsed.isUnc, extension }
        );
      }
      // Missing ancestor (e.g. non-existent path in pure lexical check): stop deeper ancestor probes
      break;
    }
  }

  // Resolve realPath for existing leaf or nearest existing ancestor and re-verify all security fences.
  // Fail-closed whenever an existing leaf or existing ancestor cannot be resolved by realpath (RED-02).
  let resolvedRealPath = normalizedPath;
  let resolvedRealParsed = parsed;
  let hasRealPath = false;
  if (leafExists) {
    try {
      const rp = doRealpath(normalizedPath);
      if (typeof rp !== 'string' || !rp.trim()) {
        return fail('realpath_unavailable', `Unable to resolve real path for "${normalizedPath}".`, {
          normalizedPath,
          isUnc: parsed.isUnc,
          extension,
        });
      }
      const rpParsed = parseWin32AbsolutePath(rp, { allowUnc });
      if (rpParsed.error) {
        return fail(rpParsed.error, rpParsed.message, { normalizedPath, isUnc: parsed.isUnc, extension });
      }
      resolvedRealPath = rpParsed.normalized;
      resolvedRealParsed = rpParsed;
      hasRealPath = true;
    } catch {
      return fail('realpath_unavailable', `Unable to resolve real path for existing file "${normalizedPath}".`, {
        normalizedPath,
        isUnc: parsed.isUnc,
        extension,
      });
    }
  } else if (deepestExistingAncestor) {
    try {
      const rpAnc = doRealpath(deepestExistingAncestor);
      if (typeof rpAnc !== 'string' || !rpAnc.trim()) {
        return fail('realpath_unavailable', `Unable to resolve real path for ancestor "${deepestExistingAncestor}".`, {
          normalizedPath,
          isUnc: parsed.isUnc,
          extension,
        });
      }
      const tail = parsed.segments.slice(deepestExistingDepth);
      const combined = tail.length ? path.win32.join(rpAnc, ...tail) : rpAnc;
      const rpParsed = parseWin32AbsolutePath(combined, { allowUnc });
      if (rpParsed.error) {
        return fail(rpParsed.error, rpParsed.message, { normalizedPath, isUnc: parsed.isUnc, extension });
      }
      resolvedRealPath = rpParsed.normalized;
      resolvedRealParsed = rpParsed;
      hasRealPath = true;
    } catch {
      return fail('realpath_unavailable', `Unable to resolve real path for ancestor directory "${deepestExistingAncestor}".`, {
        normalizedPath,
        isUnc: parsed.isUnc,
        extension,
      });
    }
  }

  // Block unresolved 8.3 short-name truncated macro/script extensions (e.g. REPORT~1.XLS -> .xlsm)
  // when !allowExecutable. If leaf existed and resolved to a real long name, the realExt check below
  // evaluates the exact long extension instead (avoiding false positives on e.g. report.xlsx).
  if (!allowExecutable && !leafExists && isShortNameHighRiskLeaf(normalizedPath)) {
    return fail(
      'executable_extension_blocked',
      `8.3 short-name extension "${extension}" on "${normalizedPath}" may mask a blocked executable/macro file.`,
      { normalizedPath, realPath: hasRealPath ? resolvedRealPath : null, isUnc: parsed.isUnc, extension }
    );
  }

  if (hasRealPath) {
    if (!parsed.isUnc && isBlockedSystemPath(resolvedRealPath, blockedDirs)) {
      return fail(
        'blocked_system_directory',
        `Resolved real path "${resolvedRealPath}" targets a protected Windows system or startup directory.`,
        { normalizedPath, realPath: resolvedRealPath, isUnc: parsed.isUnc, extension }
      );
    }

    const realExt = extractNormalizedExtension(resolvedRealPath);
    if (!allowExecutable && realExt && (EXECUTABLE_EXT_SET.has(realExt) || isShortNameHighRiskLeaf(resolvedRealPath))) {
      return fail(
        'executable_extension_blocked',
        `Resolved real path extension "${realExt}" is blocked in native dialog (${mode}) mode.`,
        { normalizedPath, realPath: resolvedRealPath, isUnc: parsed.isUnc, extension: realExt }
      );
    }

    // Re-verify realPath remains within allowedRoots (comparing against each root's realpath when available)
    if (normalizedRoots !== null) {
      const realRoots = normalizedRoots.map(root => {
        try {
          const rpRoot = doRealpath(root.normalized);
          const parsedRoot = normalizeDirectoryPath(rpRoot, { allowUnc });
          return parsedRoot ?? root;
        } catch {
          return root;
        }
      });
      const realMatched = findMatchingRoot(resolvedRealPath.toLowerCase(), realRoots);
      if (!realMatched) {
        return fail(
          'outside_allowed_roots',
          `Resolved real path "${resolvedRealPath}" escapes allowedRoots.`,
          { normalizedPath, realPath: resolvedRealPath, isUnc: parsed.isUnc, extension }
        );
      }
    }

    // Catch indirect realpath redirection in BOTH open and save modes (for existing leaf or
    // existing parent directory chain). Replaces the overly broad !/~[0-9]/ exemption (RED-02)
    // with strict per-segment 8.3 short-name expansion verification.
    if (leafExists || deepestExistingAncestor) {
      if (matchedRoot) {
        let rootReal = null;
        try {
          rootReal = doRealpath(matchedRoot.normalized);
        } catch {
          // Root itself may be virtual when injected fsOps only mocks leaf/ancestors
        }
        const normRootReal = rootReal ? normalizeDirectoryPath(rootReal, { allowUnc }) : null;
        if (normRootReal) {
          const relFromNormRoot = normalizedPath.slice(matchedRoot.normalized.length).replace(/^\\+/, '');
          const expectedRealStr = normRootReal.normalized.endsWith('\\')
            ? `${normRootReal.normalized}${relFromNormRoot}`
            : `${normRootReal.normalized}\\${relFromNormRoot}`;
          const expectedRealParsed = parseWin32AbsolutePath(expectedRealStr, { allowUnc });
          if (expectedRealParsed.error || !isConsistentRealpathForLexical(expectedRealParsed, resolvedRealParsed)) {
            return fail(
              'symlink_or_junction_blocked',
              `Real path "${resolvedRealPath}" diverges from lexical path "${normalizedPath}" (symlink or junction redirect).`,
              { normalizedPath, realPath: resolvedRealPath, isUnc: parsed.isUnc, extension }
            );
          }
        }
      } else if (!isConsistentRealpathForLexical(parsed, resolvedRealParsed)) {
        return fail(
          'symlink_or_junction_blocked',
          `Real path "${resolvedRealPath}" diverges from lexical path "${normalizedPath}" (symlink or junction redirect).`,
          { normalizedPath, realPath: resolvedRealPath, isUnc: parsed.isUnc, extension }
        );
      }
    }
  }

  const effectiveFileTypeText = cleanText(fileTypeComboText ?? fileTypeFilter ?? '');
  let saveAutoExtensions = null;
  let saveCandidatePaths = null;
  if (mode === 'save' && effectiveFileTypeText) {
    if (!allowExecutable && !hasExplicitSaveExtension(resolvedRealPath)) {
      const unfilteredExts = parseFileTypeExtensions(effectiveFileTypeText, { allowExecutable: true });
      const blockedAutoExt = unfilteredExts.find(ext => EXECUTABLE_EXT_SET.has(ext));
      if (blockedAutoExt && unfilteredExts.every(ext => EXECUTABLE_EXT_SET.has(ext))) {
        return fail(
          'executable_extension_blocked',
          `Save As file type "${effectiveFileTypeText}" would auto-append blocked executable/macro extension "${blockedAutoExt}".`,
          { normalizedPath, realPath: resolvedRealPath, isUnc: parsed.isUnc, extension: blockedAutoExt }
        );
      }
    }
    saveAutoExtensions = parseFileTypeExtensions(effectiveFileTypeText, { allowExecutable });
    saveCandidatePaths = buildSaveAsCandidatePaths(resolvedRealPath, effectiveFileTypeText, {
      allowExecutable,
    });
  }

  return {
    ok: true,
    mode,
    normalizedPath,
    realPath: resolvedRealPath,
    resolvedPath: resolvedRealPath,
    withinAllowedRoots: normalizedRoots !== null ? true : null,
    matchedRoot: matchedRoot ? matchedRoot.normalized : null,
    isUnc: parsed.isUnc,
    extension,
    ...(saveCandidatePaths ? { candidatePaths: saveCandidatePaths, autoExtensions: saveAutoExtensions } : {}),
    code: null,
    reason: 'ok',
  };
}
