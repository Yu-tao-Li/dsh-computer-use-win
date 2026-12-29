// Shared setting metadata. No host dependency: Node validation, the host schema
// and the client build all consume these definitions.
import {TOOL_NAMES,BROWSER_SIGNIN_MODES,BROWSER_SIGNIN_MATCH_MODES,BROWSER_SIGNIN_ISOLATIONS,MAX_SIGNIN_SITES,MAX_SIGNIN_SITE_LENGTH} from './catalog.mjs';
import {OVERLAY_STRINGS} from './overlay-strings.mjs';

// custom: the program in browserPath (#109), a Firefox- or Chromium-family one.
export const BROWSER_APPS = Object.freeze(['default', 'edge', 'chrome', 'firefox', 'custom']);
export const STOP_SHORTCUT_PATTERN = /^(?:(?:Ctrl\+)?(?:Alt\+)?(?:Shift\+)?(?:Win\+)?(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space|Enter|Tab|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Up|Down|Left|Right|Pause|CapsLock|NumLock|ScrollLock))?$/;
const toggle = (value, description) => ({type:'boolean', default:value, description});
const choice = (values, value, description, extra={}) => ({type:'enum', values:Object.freeze(values), default:value, description, ...extra});
const integer = (min, max, value, description, extra={}) => ({type:'integer', min, max, default:value, description, ...extra});
const shortcut = description => ({type:'shortcut', default:'', description});
const command = () => integer(0, Number.MAX_SAFE_INTEGER, 0, undefined, {draft:false, command:true});

export const SETTINGS_SCHEMA = Object.freeze(Object.fromEntries(Object.entries({
  computerUseEnabled: toggle(true, '桌面操控 / Desktop control'),
  desktopEngine: choice(['wincu', 'official'], 'wincu', '桌面操控引擎 / Desktop control engine'),
  showChatControls: toggle(true, '在对话中显示操控按钮 / Show control button in chat'),
  // #116: with the chat switch shown, whether a new chat starts with control
  // on. 'off' applies to chats created from chatDefaultSince on, which the
  // settings page sets when Default off is chosen; earlier chats keep control.
  // 0 means every chat without its own choice.
  chatDefault: choice(['on','off'], 'on', '新对话默认 / New chats start'),
  chatDefaultSince: integer(0, Number.MAX_SAFE_INTEGER, 0, undefined),
  // Profile-local upgrade marker, independent of the user's new-chat choice.
  chatDefaultMigrated: {...toggle(false), draft:false},
  visualControlsEnabled: toggle(false, '本地视觉控件识别 / Local visual controls'),
  visualFallbackMode: choice(['auto','explicit'], 'auto', '视觉识别触发方式 / Visual recognition trigger'),
  visualPython: {type:'text',default:'',maxLength:1024,allowEmpty:true,description:'视觉模型 Python 路径 / Visual model Python executable'},
  desktopTarget: choice(['quiet','fast','hyperv'], 'quiet', '桌面模式 / Desktop mode'),
  hypervVm: {type:'text',default:'',maxLength:120,allowEmpty:true,description:'Hyper-V 虚拟机名称 / Hyper-V virtual machine name'},
  virtualboxVm: {type:'text',default:'',maxLength:36,allowEmpty:true,description:'VirtualBox 虚拟机 ID / VirtualBox VM ID'},
  vmBackend: choice(['hyperv','wsb','virtualbox','winrm'],'hyperv','虚拟机连接方式 / VM connection'),
  remoteHost: {type:'text',default:'',maxLength:255,allowEmpty:true,description:'远程 Windows 地址 / Remote Windows address'},
  browserEnabled: toggle(true, '浏览器操控 / Browser control'),
  browserFirst: toggle(true, '网页优先使用浏览器操控 / Prefer browser control for web pages'),
  browserVisible: toggle(true, '显示专用浏览器窗口 / Show dedicated browser window'),
  browserApp: choice(BROWSER_APPS, 'default', '使用的浏览器 / Browser'),
  browserPath: {type:'text',default:'',maxLength:1024,allowEmpty:true,description:'自定义浏览器路径 / Custom browser executable'},
  browserSignIn: toggle(false, '记住登录 / Keep sign-ins'),
  browserSignInMode: choice(BROWSER_SIGNIN_MODES, 'all', '保留登录范围 / Keep sign-ins scope'),
  browserSignInMatch: choice(BROWSER_SIGNIN_MATCH_MODES, 'subdomains', '网站域名匹配方式 / Site domain matching'),
  browserSignInIsolation: choice(BROWSER_SIGNIN_ISOLATIONS, 'isolated', '白名单登录数据隔离方式 / Selected-sites sign-in isolation'),
  browserSignInSites: {type:'domains',default:Object.freeze([]),maxItems:MAX_SIGNIN_SITES,maxLength:MAX_SIGNIN_SITE_LENGTH,description:'允许保留登录的网站 / Sites allowed to keep sign-ins'},
  browserAttachUser: toggle(false, '远程调试连接 / Remote debugging'),
  browserAttachApp: choice(['default','chrome','edge'], 'default', '远程调试的浏览器 / Remote debugging browser'),
  // #112: the DSH browser extension connects the user's Chrome or Edge with no prompt.
  browserExtension: toggle(true, '浏览器扩展 / Browser extension'),
  // 0.6.8: DSH's own window, made small in a corner, shows the progress; the
  // separate overlay is off unless chosen.
  compactWindowEnabled: toggle(true, '缩小 DSH 窗口（前台操作） / Shrink the DSH window (Foreground mode)'),
  preventSleepDuringTasks: toggle(false, '任务期间防止睡眠 / Keep PC awake during tasks'),
  // The chat's task list: DeepSeek's own plan (the tools' plan and task
  // arguments, a few hundred bytes more per turn) or the plugin's grouping.
  taskListMode: choice(['plan','auto'], 'plan', '对话任务清单：DeepSeek 先列计划或插件自动分组 / Chat task list: DeepSeek plan or automatic grouping'),
  progressOverlayEnabled: toggle(true, '进度浮窗 / Progress overlay'),
  progressOverlayMode: choice(['source','summary'], 'source', '浮窗内容：原文或 AI 摘要 / Overlay content: source or AI summary'),
  progressOverlayOpacity: integer(20,100,60,'浮窗不透明度（%） / Overlay opacity (%)'),
  progressOverlayWidth: integer(240,1600,360,'浮窗宽度 / Overlay width'),
  progressOverlayHeight: integer(160,1600,240,'浮窗高度 / Overlay height'),
  progressOverlayPosition: choice(['top-right','top-left','bottom-right','bottom-left','custom'],'top-right','浮窗位置 / Overlay position'),
  progressOverlayX: integer(-32768,32767,80,'浮窗 X / Overlay X'),
  progressOverlayY: integer(-32768,32767,80,'浮窗 Y / Overlay Y'),
  progressOverlayLocked: toggle(true,'锁定浮窗 / Lock overlay'),
  progressLockShortcut: shortcut('浮窗锁定快捷键 / Overlay lock shortcut'),
  progressPreviewToken: command(),
  mode: choice(['lite','full','lazy'],'full','启动工具模式 / Startup tool mode',{draft:false}),
  toolPreset: choice(['auto','full','lite','lazy','custom'],'auto','工具加载 / Tool loading',{clientDefault:'full'}),
  enabledTools: {type:'tools',default:TOOL_NAMES,description:'启用的工具 / Enabled tools'},
  indicatorEnabled: toggle(true,'接管提示 / Takeover indicator'),
  cursorIndicatorEnabled: toggle(true,'鼠标指示 / Pointer indicator'),
  remoteIndicatorVisible: toggle(true,'远程与录屏可见 / Visible in remote sessions and recordings'),
  indicatorStopHint: toggle(true,'在提示条上显示停止键 / Show the stop key on the banner'),
  indicatorText: {type:'text',default:OVERLAY_STRINGS.zh.indicatorDefault,maxLength:120,description:'提示文字 / Banner text'},
  indicatorPosition: choice(['top','bottom'],'top','提示位置 / Banner position'),
  indicatorIdleMs: integer(200,3000,800,'结束后隐藏延时（毫秒） / Hide delay (ms)'),
  physicalEscOnly: toggle(false,'忽略模拟 Esc / Ignore injected Esc'),
  stopShortcut: shortcut('停止快捷键 / Stop shortcut'),
  privacyCurtainEnabled: toggle(true, '密码框保护与隐私幕布 / Password field guard & privacy curtain'),
  allowDshHostControl: toggle(false, '允许操作 DSH 自身界面 / Allow controlling the DSH host UI'),
  // Read by the page (client/src/main.js) when DSH starts: the check for a
  // newer npm release, and with autoUpdate its install through mcp/npm-update.mjs.
  updateCheck: toggle(true, '自动检查更新 / Auto-check for updates'),
  autoUpdate: toggle(false, '启动时自动更新 / Auto-update at startup'),
  // Self-learning (mcp/experience.mjs): explicit learns only when the user
  // asks; auto also records each turn and reviews the records at the frequency.
  learningMode: choice(['off','explicit','auto'], 'explicit', '操作经验 / Task notes'),
  learningFrequency: choice(['daily','weekly','tasks20'], 'weekly', '整理频率 / Review frequency'),
  communityNote: choice(['full','link'],'full','项目支持说明 / Project support note',{draft:false}),
  // Legacy command compatibility only; it cannot grant input permission.
  resumeToken: command(),
  previewToken: command()
}).map(([key,field])=>[key,Object.freeze({draft:true,...field})])));

export const DEFAULT_SETTINGS = Object.freeze(Object.fromEntries(Object.entries(SETTINGS_SCHEMA).map(([key,field])=>[key,field.default])));
export const CLIENT_DEFAULT_SETTINGS = Object.freeze(Object.fromEntries(Object.entries(SETTINGS_SCHEMA).filter(([,field])=>field.draft).map(([key,field])=>[key,field.clientDefault??field.default])));
export const SETTING_CHOICES = Object.freeze(Object.fromEntries(Object.entries(SETTINGS_SCHEMA).filter(([,field])=>field.type==='enum').map(([key,field])=>[key,field.values])));
export const SETTING_SWITCHES = Object.freeze(Object.keys(SETTINGS_SCHEMA).filter(key=>SETTINGS_SCHEMA[key].type==='boolean'));

export function createSettingsFields(z) {
  return Object.fromEntries(Object.entries(SETTINGS_SCHEMA).map(([key,field])=>{
    let schema;
    switch(field.type) {
      case 'boolean': schema=z.boolean();break;
      case 'enum': schema=z.union(field.values.map(value=>z.const(value)));break;
      case 'integer': schema=z.number().min(field.min).max(field.max);break;
      case 'shortcut': schema=z.string().pattern(STOP_SHORTCUT_PATTERN);break;
      case 'text': schema=z.string();break;
      case 'tools': schema=z.array(z.union(TOOL_NAMES.map(name=>z.const(name)))).max(TOOL_NAMES.length);break;
      case 'domains': schema=z.array(z.string()).max(field.maxItems);break;
      default: throw new Error('Unknown setting type: '+field.type);
    }
    schema=schema.default(Array.isArray(field.default)?[...field.default]:field.default);
    if(field.description)schema=schema.description(field.description);
    return [key,schema];
  }));
}

export function validateSetting(key, value) {
  const field=SETTINGS_SCHEMA[key];
  if(!field)throw new Error('Unknown setting: '+key);
  if(field.type==='boolean'&&typeof value!=='boolean')throw new Error(`${key} must be boolean`);
  if(field.type==='enum'&&!field.values.includes(value))throw new Error(`${key} must be ${field.values.join(', ')}`);
  if(field.type==='integer'&&(!Number.isSafeInteger(value)||value<field.min||value>field.max))throw new Error(`${key} must be an integer between ${field.min} and ${field.max}`);
  if(field.type==='text'&&(typeof value!=='string'||(!field.allowEmpty&&!value.trim())||value.length>field.maxLength||/[\r\n\x00-\x1f]/.test(value)))throw new Error(`${key} must be one line of ${field.allowEmpty?0:1}–${field.maxLength} characters`);
  if(field.type==='domains'){
    if(!Array.isArray(value))throw new Error(`${key} must be an array of website domains`);
    if(value.length>field.maxItems)throw new Error(`${key} allows at most ${field.maxItems} sites`);
    for(const item of value){
      if(typeof item!=='string'||!item.trim()||item.length>2048||/[\r\n\x00-\x1f\s]/.test(item)){
        throw new Error(`${key}: invalid website domain`);
      }
    }
  }
}
