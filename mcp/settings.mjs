import {TOOL_NAMES,LITE_TOOL_NAMES,isToolAvailableForComponents} from './catalog.mjs';
export {TOOL_NAMES,LITE_TOOL_NAMES} from './catalog.mjs';
export function normalizeEnabledTools(value) {
  if (!Array.isArray(value) || value.length > TOOL_NAMES.length || value.some(name => typeof name !== 'string' || !TOOL_NAMES.includes(name))) throw new Error('enabledTools must be an array of known tool names');
  const selected=new Set(value);
  return TOOL_NAMES.filter(name=>selected.has(name));
}

import {DEFAULT_SETTINGS,SETTINGS_SCHEMA,BROWSER_APPS,SETTING_CHOICES,SETTING_SWITCHES,validateSetting} from './settings-schema.mjs';
import {effectiveSignInPolicy,effectiveSignInPolicyKey,isSignInPolicyTightening,normalizeSignInSites,repairSignInSites} from './browser-signin-policy.mjs';
export {DEFAULT_SETTINGS,BROWSER_APPS,STOP_SHORTCUT_PATTERN} from './settings-schema.mjs';
export {BROWSER_SIGNIN_MODES,BROWSER_SIGNIN_MATCH_MODES,BROWSER_SIGNIN_ISOLATIONS,MAX_SIGNIN_SITES,effectiveSignInPolicy,effectiveSignInPolicyKey,isSignInPolicyTightening,normalizeSignInSite,normalizeSignInSites,parseSignInSitesInput,matchSignInSite,isUrlAllowedInSiteScope,isUrlAllowedInSharedAllowlist,shouldBlockSubresourceInSharedAllowlist,allowlistSharedProfileDirName,safeDisplayHost} from './browser-signin-policy.mjs';

export function normalizeStopShortcut(value) {
  if (typeof value !== 'string') throw new Error('stopShortcut must be a string');
  if (!value) return '';
  const parts = value.split('+'), key = parts.pop();
  const modifiers = ['Ctrl', 'Alt', 'Shift', 'Win'];
  if (parts.some(part => !modifiers.includes(part)) || new Set(parts).size !== parts.length ||
      !/^(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space|Enter|Tab|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Up|Down|Left|Right|Pause|CapsLock|NumLock|ScrollLock)$/.test(key)) {
    throw new Error('stopShortcut must be a supported key with optional Ctrl, Alt, Shift, Win modifiers; Esc is always reserved');
  }
  return [...modifiers.filter(part => parts.includes(part)), key].join('+');
}

// A saved value this version does not offer (a tool, preset, browser or
// position chosen in another version, or edited by hand) must not keep the
// plugin from loading: DSH refuses the whole entry when one value fails, and
// every tool then disappears with no visible error (#39). Such choices fall
// back to their defaults and unknown tool names are dropped; each change is
// returned so it can be reported. Values typed on the settings page (shortcut,
// text, numbers) stay strict, so a mistyped one is still refused when saved.
// 0.6.3 turned "where DSH works" into work modes. Both former local choices,
// the current desktop and the background desktop, are now parts of Low
// disruption (quiet), so a saved one carries over without a reset notice.
export const LEGACY_DESKTOP_TARGETS = Object.freeze({ current: 'quiet', background: 'quiet' });
export function repairStaleSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { value: input, repaired: [], migrated: false };
  const value = { ...input }, repaired = [];
  const read = key => typeof value[key]?.get === 'function' ? value[key].get() : value[key];
  const migrated = Object.hasOwn(LEGACY_DESKTOP_TARGETS, String(read('desktopTarget')));
  if (migrated) value.desktopTarget = LEGACY_DESKTOP_TARGETS[read('desktopTarget')];
  const reset = key => { repaired.push(`${key}: ${JSON.stringify(read(key))}`); delete value[key]; };
  for (const [key, allowed] of Object.entries(SETTING_CHOICES)) if (Object.hasOwn(value, key) && read(key) !== undefined && !allowed.includes(read(key))) reset(key);
  for (const key of SETTING_SWITCHES) if (Object.hasOwn(value, key) && read(key) !== undefined && typeof read(key) !== 'boolean') reset(key);
  const tools = read('enabledTools');
  if (Object.hasOwn(value, 'enabledTools') && tools !== undefined && !Array.isArray(tools)) reset('enabledTools');
  else if (tools?.some(name => !TOOL_NAMES.includes(name))) {
    const known = [...new Set(tools.filter(name => TOOL_NAMES.includes(name)))];
    repaired.push(`enabledTools: ${tools.filter(name => !TOOL_NAMES.includes(name)).map(name => JSON.stringify(name)).join(', ')}`);
    // A list made only of unknown names would leave no tool at all.
    if (known.length) value.enabledTools = known; else delete value.enabledTools;
  }
  const signInSites = read('browserSignInSites');
  if (Object.hasOwn(value, 'browserSignInSites') && signInSites !== undefined) {
    const fixed = repairSignInSites(signInSites);
    if (fixed.invalidType) {
      reset('browserSignInSites');
    } else if (fixed.dropped.length) {
      repaired.push(`browserSignInSites: ${fixed.dropped.map(item => JSON.stringify(item)).join(', ')}`);
      value.browserSignInSites = fixed.value;
    }
  }
  return { value, repaired, migrated };
}

export function normalizeSettings(input = {}) {
  const value = { ...DEFAULT_SETTINGS, ...Object.fromEntries(Object.entries(input).map(([key,value])=>[key,typeof value?.get === 'function' ? value.get() : value]).filter(([,v])=>v!==undefined)) };
  value.desktopTarget = LEGACY_DESKTOP_TARGETS[value.desktopTarget] ?? value.desktopTarget;
  for(const key of Object.keys(SETTINGS_SCHEMA))validateSetting(key,value[key]);
  value.enabledTools=normalizeEnabledTools(value.enabledTools);
  value.browserSignInSites=normalizeSignInSites(value.browserSignInSites);
  if(value.toolPreset==='auto')value.toolPreset=value.enabledTools.length===TOOL_NAMES.length
    ? (value.mode==='lazy'?'lazy':'full') : 'custom';
  if(value.desktopTarget==='hyperv')value.browserAttachUser=false;
  value.hypervVm=value.hypervVm.trim();
  value.remoteHost=value.remoteHost.trim();
  value.browserPath=value.browserPath.trim();
  value.stopShortcut=normalizeStopShortcut(value.stopShortcut);
  value.progressLockShortcut=normalizeStopShortcut(value.progressLockShortcut);
  if(value.progressLockShortcut&&value.progressLockShortcut===value.stopShortcut)throw new Error('progressLockShortcut must differ from the stop shortcut');
  return Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map(key => [key, value[key]]));
}

export function enabledToolsForSettings(input = {}) {
  const settings=normalizeSettings(input);
  const selected=['full','lazy'].includes(settings.toolPreset)?TOOL_NAMES:settings.toolPreset==='lite'?LITE_TOOL_NAMES:settings.enabledTools;
  return selected.filter(name=>isToolAvailableForComponents(name,settings));
}

export const vmTargetOf = s => s.vmBackend === 'winrm' ? s.remoteHost : s.vmBackend === 'virtualbox' ? s.virtualboxVm : s.vmBackend === 'hyperv' ? s.hypervVm : '';

// Both permission and startup state matter when deciding whether to reconnect.
// Low disruption and Foreground share one server, which reads the mode live.
export function toolSelectionKey(input = {}) {
  const settings=normalizeSettings(input);
  return JSON.stringify({
    allowed:enabledToolsForSettings(settings),
    lazy:settings.toolPreset==='lazy',
    // batch describes experience unless off, and auto records each call.
    learningMode:settings.learningMode,
    // The tools take the plan and task arguments only for DeepSeek's plan.
    taskListMode:settings.taskListMode,
    computerUseEnabled:settings.computerUseEnabled,
    visualControlsEnabled:settings.computerUseEnabled && settings.visualControlsEnabled,
    visualFallbackMode:settings.computerUseEnabled && settings.visualControlsEnabled ? settings.visualFallbackMode : null,
    visualPython:settings.computerUseEnabled && settings.visualControlsEnabled ? settings.visualPython : '',
    browserEnabled:settings.browserEnabled,
    browserFirst:settings.browserEnabled?settings.browserFirst:null,
    browserVisible:settings.browserEnabled?settings.browserVisible:null,
    browserApp:settings.browserEnabled?settings.browserApp:null,
    browserPath:settings.browserEnabled&&settings.browserApp==='custom'?settings.browserPath:null,
    browserSignInPolicy:effectiveSignInPolicyKey(settings),
    browserAttachUser:settings.browserEnabled?settings.browserAttachUser:null,
    browserAttachApp:settings.browserEnabled&&settings.browserAttachUser?settings.browserAttachApp:null,
    browserExtension:settings.browserEnabled?settings.browserExtension:null,
    desktopTarget:settings.computerUseEnabled&&settings.desktopTarget==='hyperv'?'hyperv':'local',
    vmBackend:settings.computerUseEnabled&&settings.desktopTarget==='hyperv'?settings.vmBackend:'',
    vmTarget:settings.computerUseEnabled&&settings.desktopTarget==='hyperv'?vmTargetOf(settings):''
  });
}

export function browserRoutingInstructions(settings = {}, allowed = enabledToolsForSettings(settings)) {
  const { computerUseEnabled, browserEnabled, browserFirst, browserVisible, browserSignIn, browserSignInMode, browserSignInMatch, browserSignInIsolation, browserSignInSites, browserApp, browserAttachUser, browserExtension, desktopTarget } = normalizeSettings(settings);
  if (!browserEnabled) return '';
  // The user's own browser comes first when one can be connected (the
  // extension, or remote debugging); a VM work mode has none.
  const local = (browserExtension || browserAttachUser) && desktopTarget !== 'hyperv';
  const dshTab = local ? '"dsh:new-tab" always opens the DSH browser; use it only when the user asks for a separate browser. ' : '';
  if (browserApp === 'firefox') {
    const firefoxFallback = computerUseEnabled
      ? 'Headless pages have no desktop window, so do not fall back to an unrelated user window.'
      : 'Desktop Computer Use is disabled, so only browser page operations are available.';
    return `Experimental Firefox-family browser lane: the Firefox it starts runs headless, with no window; a configured WCU_BROWSER_BIDI_URL may connect a separately started browser. There is one controlling session per endpoint and no cross-MCP sharing. Use list_windows for current tab IDs and set_value elementId "new-tab" to open a URL when those tools are enabled.${local ? ' While the user\'s own Chrome or Edge is connected (list_windows lists it first), a plain "new-tab" opens there with their sign-ins; "dsh:new-tab" opens Firefox.' : ''} The outline uses DOM heuristics, not an accessibility tree. Page IDs route through WebDriver BiDi. Read the resulting page to verify each action. Automatic visible sign-in and the blue-frame status indicator are unavailable; never ask the user to turn on automatic visible launch for this backend, and never enter passwords or codes. Use an authenticated endpoint only when authorized. Honor enabled-tool restrictions and user stop/cancellation. Do not replay uncertain actions; observe first. ${firefoxFallback} Before sending, posting, buying, deleting or changing account settings, ask the user unless they asked for exactly that step.`;
  }
  const policyIntro = !computerUseEnabled
    ? 'Browser-only policy: Desktop Computer Use is disabled; use the browser lane exclusively for web-page tasks. '
    : browserFirst
      ? 'Browser-first policy: for web-page tasks, use the browser lane whenever it can handle the requested step; Computer Use is the fallback. '
      : 'Choose the browser lane or desktop tools according to the user\'s request. ';
  const windowDiscovery = allowed.includes('list_windows')
    ? (computerUseEnabled
      ? 'Use list_windows for existing Windows targets and browser tab IDs. An empty browser list before the first new-tab is normal. '
      : 'Use list_windows for connected browser tab IDs. An empty browser list before the first new-tab is normal. ')
    : 'Window discovery is disabled in this selection; do not invent browser/tab IDs. ';
  const tailGuidance = computerUseEnabled
    ? 'Use a connected user tab only when the task needs that existing session and the user authorized it; never substitute an unsigned-in agent tab for an authenticated workflow. Read the page with browserTab and use its element IDs for clicks, values and navigation. Screenshot when visual evidence is needed. Tool names still begin windows_computer_use_ but browserTab/page IDs route internally through CDP without moving the desktop pointer. ' +
      'Fall back to desktop UIA, then screenshots/OCR and coordinates, for native applications, browser chrome/native dialogs, missing CDP connections or content the page lane cannot handle. Before falling back, identify the same intended visible window and read fresh desktop state; never reuse page IDs or page pixels as desktop coordinates. Do not silently replay an action whose outcome is unknown: observe its result first. Stale IDs require re-reading the page; dialogs require handling the dialog; cancellation, user stop, permission refusal, disabled/read-only controls and invalid values are not reasons to bypass a refusal with desktop input. If the browser page is headless and desktop fallback is needed, explain that there is no visible window; do not operate an unrelated user window. Respect explicit user requests for a particular method, enabled-tool restrictions and approvals. Visible DSH browsers must not be activated or brought to the foreground unless the user asks; background page operations leave the user\'s mouse and foreground window alone during ordinary page actions. A browser-native JavaScript dialog may temporarily activate its window; report this limitation instead of promising that visible browser work can never affect focus.'
    : 'Use a connected user tab only when the task needs that existing session and the user authorized it; never substitute an unsigned-in agent tab for an authenticated workflow. Read the page with browserTab and use its element IDs for clicks, values and navigation. Screenshot when visual evidence is needed. Tool names still begin windows_computer_use_ but browserTab/page IDs route internally through CDP without moving the desktop pointer. ' +
      'Desktop Computer Use is disabled, so do not attempt desktop UIA, screenshots/OCR, coordinates, or native dialog fallback; if the page lane cannot handle a step, explain the limitation instead. Do not silently replay an action whose outcome is unknown: observe its result first. Stale IDs require re-reading the page; dialogs require handling the dialog; cancellation, user stop, permission refusal, disabled/read-only controls and invalid values are reasons to stop rather than bypass. Respect explicit user requests, enabled-tool restrictions and approvals. Visible DSH browsers must not be activated or brought to the foreground unless the user asks; background page operations leave the user\'s mouse and foreground window alone during ordinary page actions. A browser-native JavaScript dialog may temporarily activate its window; report this limitation instead of promising that visible browser work can never affect focus.';
  // A browser the DSH extension connected is explained in list_windows, where
  // it appears, so the prompt costs nothing more while none is connected.
  return (browserAttachUser ? 'User-browser attachment is enabled. list_windows only lists the user\'s browser in which remote debugging is on, never connects. A browser listed with status "connected" is ready, also when an earlier conversation connected it: use it without connecting or asking again. Otherwise, before explicitly connecting through set_value elementId "<browser id>:connect" value "connect", ask the user to click Allow in their browser. Do not automatically retry a refusal or timeout. Only operate tabs the user mentioned or DSH opened. Before sending, posting, buying, deleting or changing account settings, ask the user unless they asked for exactly that step. ' : '') +
    policyIntro +
    windowDiscovery +
    (!allowed.includes('set_value') ? 'Opening a new browser tab is unavailable because set_value is disabled; explain this limitation instead of calling a disabled tool. '
      : browserSignIn && browserSignInMode === 'allowlist'
        ? (browserSignInSites.length
          ? 'For a new web task use set_value elementId "new-tab" with the URL. ' + (local ? 'While the user\'s own browser is connected (list_windows lists it first, source "extension" or "user"), it opens there with their sign-ins; otherwise it opens ' : 'It opens ') +
            (browserSignInIsolation === 'shared'
              ? `a background tab in the DSH browser: user-selected sites (matching ${browserSignInMatch === 'exact' ? 'exact domain only' : 'domain and subdomains'}) share one persistent profile so cross-domain sign-in redirects (OAuth/SSO) between listed sites work, while all other sites open in a separate temporary profile without sign-ins. Inside the shared selected-sites browser, navigating outside your selected sites is blocked; open non-listed URLs in an isolated DSH tab with set_value elementId "dsh:new-tab" instead. `
              : `a background tab in the DSH browser: only user-selected sites (matching ${browserSignInMatch === 'exact' ? 'exact domain only' : 'domain and subdomains'}) use their own isolated persistent profiles, while all other sites open in a separate temporary profile without sign-ins. Inside a persistent site tab, navigating outside that site is blocked; open external URLs in an isolated DSH tab with set_value elementId "dsh:new-tab" instead. `) +
            dshTab + 'When a page asks to sign in, never type passwords or codes yourself: ask the user to sign in once in the DSH browser window (the window with the blue frame), wait until they say they are done, then read the page again. ' +
            (browserVisible ? '' : 'The DSH browser window is hidden now, so first ask the user to turn on "Show window" (显示浏览器窗口) under Web and browser (网页与浏览器) in DSH Settings → Computer Use. ') +
            'Signed in, you act as the user: before sending, posting, buying, deleting or changing account settings, ask the user unless they asked for exactly that step. '
          : 'For a new web task use set_value elementId "new-tab" with the URL. ' + (local ? 'While the user\'s own browser is connected (list_windows lists it first, source "extension" or "user"), it opens there with their sign-ins; otherwise it opens ' : 'It opens ') + 'a temporary isolated DSH browser without sign-ins (Keep sign-ins is restricted to selected sites and none are selected yet). ' + dshTab)
      : browserSignIn ? 'For a new web task use set_value elementId "new-tab" with the URL. ' + (local ? 'While the user\'s own browser is connected (list_windows lists it first, source "extension" or "user"), it opens there with their sign-ins; otherwise it opens ' : 'It opens ') + 'a background tab in the DSH browser, whose profile is kept: sites the user signed in to there are still signed in. ' + dshTab + 'When a page asks to sign in, never type passwords or codes yourself: ask the user to sign in once in the DSH browser window (the window with the blue frame), wait until they say they are done, then read the page again. ' +
        (browserVisible ? '' : 'The DSH browser window is hidden now, so first ask the user to turn on "Show window" (显示浏览器窗口) under Web and browser (网页与浏览器) in DSH Settings → Computer Use. ') +
        'Signed in, you act as the user: before sending, posting, buying, deleting or changing account settings, ask the user unless they asked for exactly that step. '
      : 'For a new web task use set_value elementId "new-tab" with the URL. ' + (local ? 'While the user\'s own browser is connected (list_windows lists it first, source "extension" or "user"), it opens there with their sign-ins; otherwise it opens ' : 'It opens ') + 'an isolated DSH browser without the user\'s sign-ins. ' + dshTab) +
    'Send only elementId and value for new-tab, then use opened.id as browserTab. ' +
    (computerUseEnabled ? 'For desktop fallback, omit browserTab or use "desktop" with an explicit Windows target. ' : '') +
    tailGuidance;
}

export function buildServerInstructions(settings = {}, allowed = enabledToolsForSettings(settings), { managementOnly } = {}) {
  const normalized = normalizeSettings(settings);
  const { computerUseEnabled, browserEnabled, toolPreset } = normalized;
  const allowedList = Array.isArray(allowed) ? allowed : [...allowed];
  const allowedSet = new Set(allowedList);
  const hasActionTools = allowedList.some(name => name !== 'tools');
  if (!hasActionTools) return undefined;
  const isManagementOnly = managementOnly !== undefined ? Boolean(managementOnly) : (toolPreset === 'lazy');
  const capabilityInstructions = !computerUseEnabled && browserEnabled
    ? 'Windows Computer Use is running in browser-only mode (desktop Computer Use is disabled). Browser pages run in background via browserTab (listed under browserLane in list_windows) and set_value elementId "new-tab". Tools start unloaded: call windows_computer_use_tools with operation "enable" and needed names (or ["*"] for all allowed browser tools), or "describe" for full arguments.'
    : computerUseEnabled && !browserEnabled
      ? 'Windows Computer Use reads and operates Windows apps (window lists, UI Automation, screenshots, OCR, input, window management). Browser Use is disabled. Tools start unloaded: call windows_computer_use_tools with operation "enable" and needed names (or ["*"] for all allowed desktop tools), or "describe" for full arguments. Prefer UIA elements over screen coordinates, then observe again to verify.'
      : 'Windows Computer Use reads and operates Windows apps (window lists, UI Automation, screenshots, OCR, input, window management). Tools start unloaded: call windows_computer_use_tools with operation "enable" and needed names (or ["*"] for all allowed tools), or "describe" for full arguments. Prefer UIA elements over screen coordinates, then observe again to verify. Chromium browser pages also run in background via browserTab (listed under browserLane in list_windows).';
  const routingInstructions = browserEnabled
    ? browserRoutingInstructions(normalized, allowedList)
    : '';
  const desktopInstructions = computerUseEnabled && allowedSet.has('keypress')
    ? 'Excel: select an exact range with Ctrl+G and enter its address in the observed Go To dialog, not a worksheet cell or formula bar. For Ribbon key tips use one keypress with keys and thenKeys, e.g. keys:["alt","h"], thenKeys:[["o"],["w"]] opens Column Width without returning focus between chords; type a value such as the width only after the dialog is observed, since keys sent while a key tip did not engage land in the cell. Prefer numeric column widths or AutoFit to dragging boundaries. For long text, set bounded widths, enable Wrap Text in Format Cells > Alignment, then AutoFit Row Height; inspect the saved result.'
    : '';
  // The user's chat shows a task list built from these two display-only
  // arguments, unless the task list groups the calls by itself.
  const taskInstructions = normalized.taskListMode === 'auto' ? '' : "Windows Computer Use calls take two display-only arguments for the user's task list in the chat. plan: required on the first call of a turn (a first call without it is refused and does nothing), the turn's 3–6 main tasks, short, in the user's language (e.g. [\"Open a new Edge window\",\"Search Bing for 晴天\",\"Scroll to the bottom\"]); send it again only when the plan changes. task: on every call, the 1-based number of the plan task it serves. They do not change the action.";
  const officeInstructions = computerUseEnabled && normalized.desktopTarget !== 'hyperv' && allowedSet.has('launch_app')
    ? 'Office edits that need real keys: if foreground input is allowed, open a separate copy with launch_app desktop:"current", preserve unsaved work on the hidden desktop, and verify the saved file.'
    : '';
  const learningInstructions = allowedSet.has('batch')
    ? 'Learning & workflows: when asked after a task to learn/remember ("学一下"), inspect recent redacted actions from the plugin\'s in-memory ring buffer via batch experience.recent (only when the user explicitly asked in this turn; tool output still enters conversation history, and private manual actions are never reconstructed) and save concise notes or a verified workflow with helpful aliases. When asked to watch the user demonstrate ("看我做一遍"), start single-tab recording via batch testCase.start_record (DSH browser or updated Chrome/Edge extension 0.1.2) and save only after explicit confirmation.'
    : '';
  const parts = [isManagementOnly ? capabilityInstructions : '', routingInstructions, desktopInstructions, officeInstructions, learningInstructions, taskInstructions].filter(Boolean);
  return parts.length ? parts.join('\n\n') : undefined;
}
