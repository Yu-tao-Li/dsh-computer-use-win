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
export const shouldPreventSleep = settings => Boolean(settings && settings.preventSleepDuringTasks === true);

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
    // Legacy browserFirst is ignored by policy; toggling it never reconnects.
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
  const { computerUseEnabled, browserEnabled, browserVisible, browserSignIn, browserSignInMode, browserSignInMatch, browserSignInIsolation, browserSignInSites, browserApp, browserAttachUser, browserExtension, desktopTarget } = normalizeSettings(settings);
  if (!browserEnabled) return '';
  // The user's own browser comes first when one can be connected (the
  // extension, or remote debugging); a VM work mode has none.
  const local = (browserExtension || browserAttachUser) && desktopTarget !== 'hyperv';
  const dshTab = local ? '"dsh:new-tab" forces DSH browser. ' : '';
  if (browserApp === 'firefox') {
    const firefoxFallback = computerUseEnabled
      ? 'Headless pages have no desktop window; never act on unrelated windows.'
      : 'Desktop Computer Use is disabled; browser page ops only.';
    return `Experimental Firefox browser lane: starts headless (WCU_BROWSER_BIDI_URL attaches one session). Open URLs via set_value(elementId:"new-tab",value:"<url>"); list_windows lists tabs.${local ? ' While the user\'s own browser is connected, "new-tab" opens there with sign-ins; "dsh:new-tab" opens Firefox.' : ''} No Ctrl+C/V/X in browserTab (read: element_info full/tree; write: set_value/type_text). Skip extra scrolls/screenshots on "full-DOM complete". Page IDs use WebDriver BiDi; verify by reading. Never enter passwords/codes; honor disabled tools/stops; observe before retry. ${firefoxFallback} Ask before sending, posting, buying, deleting, or changing account settings unless explicitly requested.`;
  }
  const policyIntro = !computerUseEnabled
    ? 'Browser-only policy: Desktop Computer Use is disabled; browser lane only. '
    : 'Browser-first policy: web uses browser lane; Computer Use is fallback. ';
  const windowDiscovery = allowed.includes('list_windows')
    ? (computerUseEnabled
      ? 'list_windows lists targets/tabs (empty start ok). '
      : 'list_windows lists tabs (empty start ok). ')
    : 'Window discovery disabled; do not invent IDs. ';
  const newTabLead = 'Open URLs: set_value(elementId:"new-tab",value:"<url>") (skip list_windows); browserTab=opened.id. ';
  const localLead = local
    ? "While the user's own browser is connected, opens there with sign-ins; else "
    : 'Opens ';
  const signInNotice =
    'When sign-in is needed, never type passwords or codes: ask the user to sign in once in the DSH browser window (blue frame), then re-read. ' +
    (browserVisible ? '' : 'The DSH browser window is hidden now; ask the user to enable "Show dedicated browser window" (显示专用浏览器窗口) in DSH Settings → Computer Use. ') +
    'Signed in, ask the user unless they asked for that exact send/post/buy/delete/account step. ';
  const browserOpsGuidance =
    'Use authorized browserTab+page IDs (no auth swap; screenshot only for visuals). ' +
    'No Ctrl+C/V/X (read: element_info full/tree; write: set_value/type_text). ' +
    'Skip extra scrolls/screenshots on "full-DOM complete". ' +
    (allowed.includes('batch') ? 'To read multiple same-origin items/emails in 1 turn, use batch collectObservations:"content". ' : '');
  const tailGuidance = computerUseEnabled
    ? browserOpsGuidance +
      'Native apps/dialogs: omit browserTab; use fresh UIA/screenshots/OCR (no page IDs). Observe before retry; re-read stale IDs; honor refusals/disabled; avoid unrelated windows or unasked DSH browser activation.'
    : browserOpsGuidance +
      'Never use desktop UIA/OCR/coords/native dialogs. Observe before retry; re-read stale IDs; handle dialogs; honor refusals/disabled; avoid unasked DSH browser activation.';
  // A browser the DSH extension connected is explained in list_windows, where
  // it appears, so the prompt costs nothing more while none is connected.
  return (browserAttachUser ? 'User-browser attachment enabled. list_windows lists remote-debugging browsers without connecting. A "connected" browser is ready: use it without connecting or asking again; else ask the user to click Allow before set_value "<browser id>:connect" "connect" (no retry on refusal/timeout). Only operate tabs the user mentioned or DSH opened. Ask before sending, posting, buying, deleting, or changing account settings unless explicitly requested. ' : '') +
    policyIntro +
    windowDiscovery +
    (!allowed.includes('set_value') ? 'Opening a new browser tab is unavailable because set_value is disabled; explain instead of calling it. '
      : browserSignIn && browserSignInMode === 'allowlist'
        ? (browserSignInSites.length
          ? newTabLead + localLead +
            (browserSignInIsolation === 'shared'
              ? `a background DSH tab: selected sites (${browserSignInMatch === 'exact' ? 'exact domain' : 'domain & subdomains'}) share one persistent profile for cross-domain OAuth/SSO; others use a temporary profile. Outside navigation is blocked; open other URLs via "dsh:new-tab". `
              : `a background DSH tab: selected sites (${browserSignInMatch === 'exact' ? 'exact domain' : 'domain & subdomains'}) use isolated persistent profiles; others use a temporary profile. Outside navigation is blocked; open external URLs via "dsh:new-tab". `) +
            dshTab + signInNotice
          : newTabLead + localLead + 'a temporary isolated DSH browser without sign-ins (allowlist empty). ' + dshTab)
      : browserSignIn ? newTabLead + localLead + 'a background tab in the DSH browser, whose profile is kept (signed-in sites stay signed in). ' + dshTab + signInNotice
      : newTabLead + localLead + 'an isolated DSH browser without the user\'s sign-ins. ' + dshTab) +
    tailGuidance;
}

export function buildServerInstructions(settings = {}, allowed = enabledToolsForSettings(settings), { managementOnly, officialCuaAvailable = false } = {}) {
  const normalized = normalizeSettings(settings);
  const { computerUseEnabled, browserEnabled, toolPreset, learningMode } = normalized;
  const allowedList = Array.isArray(allowed) ? allowed : [...allowed];
  const allowedSet = new Set(allowedList);
  const hasActionTools = allowedList.some(name => name !== 'tools');
  if (!hasActionTools) return undefined;
  const isManagementOnly = managementOnly !== undefined ? Boolean(managementOnly) : (toolPreset === 'lazy');
  const capabilityInstructions = !computerUseEnabled && browserEnabled
    ? 'Browser-only mode (desktop disabled). Pages run in background via browserTab and set_value "new-tab". Tools start unloaded: call windows_computer_use_tools enable (names or ["*"]) or describe.'
    : computerUseEnabled && !browserEnabled
      ? 'Operates Windows apps (UIA, screenshots, OCR, input). Browser Use disabled. Tools start unloaded: call windows_computer_use_tools enable (names or ["*"]) or describe. Prefer UIA over coords.'
      : 'Operates Windows apps (UIA, screenshots, OCR, input) & Chromium browserTab pages. Tools start unloaded: call windows_computer_use_tools enable (names or ["*"]) or describe. Prefer UIA over coords.';
  const routingInstructions = browserEnabled
    ? browserRoutingInstructions(normalized, allowedList)
    : computerUseEnabled
      ? 'Desktop only. Use desktop controls for browser windows when needed. Respect refusals and stops.'
      : '';
  const sharedCoordHint = computerUseEnabled && browserEnabled
    ? 'Coords: desktop=physical SCREEN px (unscaled); browserTab=CSS viewport px. Prefer detailLevel:"outline" (+focusQuery); skip health.'
    : computerUseEnabled
      ? 'Coords: physical SCREEN px (unscaled). Prefer detailLevel:"outline" (+focusQuery); skip health.'
      : 'Coords: browserTab x/y=CSS viewport px. Skip health.';
  const officeParts = [];
  if (computerUseEnabled && allowedSet.has('keypress')) {
    officeParts.push('F12 Save As (Ctrl+S=Backstage), Enable Editing, Ctrl+G ranges, thenKeys Ribbon, wait dialogs');
  }
  if (computerUseEnabled && normalized.desktopTarget !== 'hyperv' && allowedSet.has('launch_app')) {
    officeParts.push('for Office edits needing real keys open a copy via launch_app desktop:"current" and verify the saved file');
  }
  const officeInstructions = officeParts.length ? `Office/Excel: ${officeParts.join('; ')}.` : '';
  const desktopEfficiencyInstructions = computerUseEnabled && allowedSet.has('batch')
    ? 'Desktop batch: step.target (within), expect{state' + (allowedSet.has('element_info') ? ',value,read}, readBackIds:["$step:1"]' : '}') + '; bridge_wait_dialog for Save As/Open; finalObservation:"delta"|"auto"|"none"; observeAfter:"delta"|"outline". Explorer: Ctrl+L; rename one item.'
    : '';
  const argGuardParts = [];
  if (allowedSet.has('batch')) {
    argGuardParts.push('elementId goes in batch steps[i].arguments');
  }
  if (allowedSet.has('accessibility_tree') || allowedSet.has('snapshot')) {
    argGuardParts.push('use snapshot for screenshots (accessibility_tree lacks includeScreenshot)');
  }
  if (computerUseEnabled && (allowedSet.has('launch_app') || allowedSet.has('keypress'))) {
    argGuardParts.push('open Settings via desktop UI (Start menu, not explorer.exe ms-settings:...)');
  }
  const argGuardInstructions = argGuardParts.length ? `Arg rules: ${argGuardParts.join('; ')}.` : '';
  // The user's chat shows a task list built from these two display-only
  // arguments, unless the task list groups the calls by itself.
  const taskInstructions = normalized.taskListMode === 'auto' ? '' : 'Task list: send plan (3-6 short tasks, user\'s language) ONCE on 1st call, then 1-based task.';
  const artifactInstructions = (allowedSet.has('set_value') || allowedSet.has('type_text') || allowedSet.has('launch_app'))
    ? 'Artifacts: pass "$artifact:<id>" (recentArtifacts) to set_value/type_text/drag.files/launch_app.'
    : '';
  const learningInstructions = allowedSet.has('batch') && learningMode !== 'off'
    ? 'Learning: only when asked ("学一下": batch experience.recent; "看我做一遍": testCase.start_record, confirm before save).'
    : '';
  const coexistenceInstructions = officialCuaAvailable && (computerUseEnabled || browserEnabled)
    ? 'CUWin plugin active: call windows_computer_use_* directly without loading the built-in computer-use skill or calling cua_run_code; find maxDepth<=12.'
    : '';
  const parts = [isManagementOnly ? capabilityInstructions : '', coexistenceInstructions, sharedCoordHint, routingInstructions, officeInstructions, desktopEfficiencyInstructions, argGuardInstructions, artifactInstructions, learningInstructions, taskInstructions].filter(Boolean);
  return parts.length ? parts.join('\n\n') : undefined;
}
