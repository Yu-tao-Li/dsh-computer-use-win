import { bindRecordingSettings } from './recording-settings.js';

const messages = {
  en: {
    companionTitle: 'Browser Connector',
    title: 'Find pages and downloads', sources: 'Sources', bookmarks: 'Bookmarks', history: 'History', downloads: 'Downloads',
    sessions: 'Recently closed', topSites: 'Most visited', search: 'Search', show: 'Show',
    bookmarkLabel: 'Search bookmarks, or leave this blank for recent bookmarks.',
    historyLabel: 'Search history by page title or web address.',
    privacy: 'Results stay here. A page you open is a new tab. The client needs your approval to operate it.',
    privateWindow: 'Open this in a regular browser window to use your browsing data.',
    typeSearch: 'Enter a title or web address to search your history.',
    working: 'Finding pages…', empty: 'No matching web pages.', denied: 'Access was not granted. You can try again.',
    failed: 'Could not read this source. Please try again.', openFailed: 'Could not open this page in your browser window.',
    found: count => count === 1 ? '1 page. Select it to open a new tab.' : count + ' pages. Select one to open a new tab.',
    downloadLabel: 'Search downloads by filename or web address.', typeDownload: 'Enter a filename or web address to search downloads.',
    noFiles: 'No matching downloads.', fileCount: n => n === 1 ? '1 download.' : n + ' downloads.',
    reveal: 'Show in folder', notAvailable: 'The file is no longer available at that location. Search again to refresh the list.',
    complete: 'Completed', in_progress: 'In progress', interrupted: 'Interrupted', removed: 'File missing', unknown: 'Status unavailable',
    changed: 'The download records changed. Search again for the current filenames and status.',
    request: 'Search request from the client', preview: 'Search and preview', decline: 'Decline', share: 'Share selected',
    disclosure: 'Review the matches and select up to 10. Only the items you share go to the client and may be sent to its model.',
    localNotice: 'Find pages for yourself below. These searches stay here.',
    choose: 'Select the items you want the client to receive.', shared: 'Selected items shared with the client.', declined: 'Request declined.',
    expired: 'This request is no longer available.', noMatches: 'No matching items to share.',
    revoke: label => 'Revoke access to ' + label, revoked: label => 'Access to ' + label + ' was revoked.',

    // Tabs & status
    tabListLabel: 'Side panel tabs',
    tabLive: 'Live Tasks', tabWorkflows: 'Demo recording', tabLibrary: 'Library', tabSettings: 'Access & Diagnostics',
    stateConnected: 'Connected', stateWorking: 'Working', stateWaiting: 'Waiting for connection', stateOff: 'Not connected',
    statePaused: 'Paused', stateRecording: 'Demo recording (REC)', stateLocked: 'Locked',
    sidePanelOnlyNotice: 'Opened in a regular tab. Live task controls and policy settings require the browser Side Panel; Library search works here.',

    // Tab 1: Live tasks, handoff, borrow & context inbox
    cancelLockTitle: 'Connection locked',
    cancelLockBody: 'You clicked Cancel on the browser debugging bar. All task permissions were revoked and the client will not reconnect silently.',
    resumeCancelBtn: 'Unlock connection',
    curtainBanner: 'Privacy curtain is on. Page reading and screenshots are paused.',
    divergedBannerText: title => `The client is running in the background on “${title}” and will not touch your current tab.`,
    divergedBannerTextHost: (host, title) => `${host} is running in the background on “${title}” and will not touch your current tab.`,
    divergedBtnFocus: 'Switch back',
    divergedBtnPause: 'Pause',
    divergedFocusedToast: 'Switched back to the tab the client is operating.',
    divergedPausedToast: 'Paused browser control.',
    handoffCheckedWarning: items => `Pre-checked in this form: ${items}`,
    handoffRiskTags: {
      auto_renew: 'Auto-renew',
      subscription: 'Subscription',
      marketing: 'Marketing',
      agreement: 'Agreement',
    },
    liveTaskHeading: 'Connection & Active Task',
    recordingHeading: 'Activity History',
    recordingLabel: 'Activity history',
    contentRedactionLabel: 'Content Redaction',
    contentRedactionNote: 'On by default. Turning it off saves unmasked screenshots. Recording pauses during takeover and while the privacy curtain is on.',
    metadataRedactionLabel: 'Behavior Redaction',
    metadataRedactionNote: 'On by default. When on, URL path/query, page titles and key names are hidden; when off, full URLs, titles and key names are saved.',
    recordingStatusOn: 'On',
    recordingStatusOff: 'Off',
    recordingNote: 'Off by default. When on, live view is shown and steps/screenshots are saved on this device only (up to 1,024 records, 30 days, or about 512 MB; oldest records are evicted first).',
    recordingOpenDashboard: 'Open activity history',
    liveTaskIdle: 'Connected and idle. No tab is currently controlled.',
    liveTaskIdleHosts: names => `Connected to ${names} and idle. No tab is currently controlled.`,
    liveTaskWorking: n => `The client is actively operating ${n} tab(s).`,
    liveTaskWorkingHost: (host, n) => `${host} is actively operating ${n} tab(s).`,
    liveTaskWorkingClient: n => `A connected client is actively operating ${n} tab(s).`,
    liveConnectedHostsPrefix: 'Connected clients: ',
    liveTaskWaiting: 'Waiting for a client to connect.',
    liveTaskPaused: 'Browser control switch is off.',
    liveTaskOff: 'Not connected to the local Computer Use service.',
    liveAttachedCount: n => `Tabs in use: ${n}`,
    liveBorrowedCount: n => `Borrowed tabs: ${n}`,
    liveStopTask: 'Stop all actions in this browser',
    liveRefresh: 'Refresh',
    liveEnableBtn: 'Enable & connect',

    handoffHeading: 'Trusted Human Handoff',
    handoffIdle: 'No manual takeover or confirmation is waiting right now.',
    handoffWhere: 'Where it paused',
    handoffAction: 'What you need to do',
    handoffResult: 'Status',
    handoffActionPending: 'Sending confirmation to the client…',
    handoffOriginUnknown: 'Current task tab',
    handoffRiskClassA: 'High-risk Class A · Manual only',
    handoffRiskClassB: 'High-risk Class B · Confirm once',
    handoffRiskManual: 'Manual takeover',
    handoffBtnFocus: 'Take me there',
    handoffBtnComplete: 'I\'m done, continue',
    handoffBtnConfirm: 'Confirm and run once',
    handoffBtnTakeover: 'I will do it myself',
    handoffBtnStop: 'Stop all actions',
    handoffSent: op => ({
      focus: 'Switched to the target tab.',
      complete: 'Sent completion signal to the client.',
      confirm_once: 'Sent single-use confirmation to the client.',
      takeover: 'Notified the client that you are taking over.',
      stop: 'Stopped all actions in this browser.',
    }[op] || 'Action sent.'),
    handoffFailed: 'Could not send handoff action. Check connection and try again.',
    handoffReasonMap: {
      HIGH_RISK_CREDENTIAL_FIELD: 'Password, OTP, or payment credential field — the client never fills or reads secrets.',
      HIGH_RISK_SMS_VERIFICATION_CODE: 'SMS verification code trigger — request verification codes yourself to avoid burning rate limits.',
      HIGH_RISK_CAPTCHA: 'CAPTCHA or human verification challenge — complete it directly in the page.',
      HIGH_RISK_FILE_UPLOAD: 'Local file upload chooser — select and confirm files yourself.',
      HIGH_RISK_NATIVE_DIALOG: 'Browser alert/confirm/prompt dialog — handle it directly.',
      HIGH_RISK_BEFOREUNLOAD_DIALOG: 'Unsaved-changes leave confirmation — verify before leaving.',
      HIGH_RISK_FINANCIAL_OR_ACCOUNT: 'Payment, transfer, or account deletion — mandatory manual control.',
      HIGH_RISK_FORM_SUBMIT: 'Form submission — confirm target and consequence before running once.',
      HIGH_RISK_DESTRUCTIVE_ACTION: 'Destructive delete/overwrite action — verify irreversible impact.',
      HIGH_RISK_EXTERNAL_SEND: 'External send, publish, or approval action — confirm before sending.',
      HIGH_RISK_CROSS_ORIGIN_EXPORT: 'Cross-origin export or redirect — review destination carefully.',
      HIGH_RISK_DIRTY_FORM_LEAVE: 'Leaving a page with unsaved form changes.',
      HIGH_RISK_EXECUTABLE_HANDOFF: 'Executable file download handoff — high security risk.',
      HIGH_RISK_UNKNOWN_JS_ACTION: 'Unverified scripted button action — confirm before execution.',
      captcha: 'CAPTCHA / human check detected — complete it directly on the page.',
    },

    singleTabHeading: 'Single-tab authorization request',
    singleTabAllow: 'Allow this tab',
    singleTabApproved: 'Tab approved.',
    singleTabError: 'Could not approve tab. Focus the target tab and retry.',

    borrowPendingHeading: 'Pending Task Tab Borrow',
    borrowPendingNote: 'Select the tabs this task may borrow. Revoking access never closes your pages.',
    borrowTaskLabel: id => `Task: ${id}`,
    borrowApproveBtn: 'Approve selected tabs',
    borrowDenyBtn: 'Deny request',
    borrowApprovedMsg: n => `Approved ${n} tab(s) for this task.`,
    borrowDeniedMsg: 'Request denied.',
    borrowCircuitTripped: 'After three declined requests in a row, the extension switched to Strict single-tab.',
    borrowNeedSelection: 'Select at least one tab to approve.',

    borrowedHeading: 'Borrowed Tabs',
    borrowedNote: 'Revoking access ends task control and leaves your tabs open.',
    borrowedEmpty: 'No tabs are currently borrowed by any task.',
    borrowedReturnOne: 'Revoke access',
    borrowedReturnAll: 'Revoke all access',
    borrowedReturnedMsg: n => `Revoked access to ${n} borrowed tab(s) (0 tabs closed).`,
    accessReadOnly: 'Read-only',
    accessReadWrite: 'Read and write',
    leaseMinutesLeft: m => `${m} min left`,

    contextHeading: 'Pending Right-Click Context Preview',
    contextUntrustedNote: 'Items are sent strictly as page data (not instructions), never as commands.',
    contextEmpty: 'Right-click a page or text selection and choose “Send page or selection to the client” to preview it here first.',
    contextPermNeeded: 'Right-click sending requires the right-click menu permission. Enable it to preview and send page text here.',
    contextPermEnableBtn: 'Enable right-click menu',
    contextKindSelection: 'Selected text',
    contextKindPage: 'Current page',
    contextChars: (n, trunc) => trunc ? `${n} chars (truncated at 4000)` : `${n} chars`,
    contextSendBtn: 'Confirm send to the client',
    contextDiscardBtn: 'Cancel',
    contextSentMsg: 'Sent previewed content as page data (not instructions).',
    contextDiscardedMsg: 'Discarded preview item.',

    downloadsHeading: 'Task Downloads',
    dlProj: { started: 'Downloading', completed: 'Completed', tracking_interrupted: 'Status updates interrupted', file_verified: 'File verified' },
    dlExecWarn: 'Executable file risk',

    // Tab 2: Demonstration recording & workflows
    workflowHeading: 'Demo Recording',
    workflowIdlePill: 'Idle',
    workflowRecPill: 'REC Active',
    workflowPendingPill: 'Awaiting consent',
    workflowPrivacyNote: 'Independent recording consent: captures element structure and same-origin route templates only. Never records passwords, OTPs, or typed values, and stops automatically off-origin.',
    workflowConsentTitle: 'Approve one-time demo recording',
    workflowConsentAllow: 'Allow demo recording on this tab',
    workflowStartBtn: 'Start demo recording on active tab',
    workflowStopBtn: 'Stop recording',
    workflowLiveTitle: 'Recording in progress (automated actions blocked)',
    workflowLabelOrigin: 'Recording site',
    workflowLabelId: 'Recording ID',
    workflowLabelRemaining: 'Time left',
    workflowLabelBlocked: 'Blocked auto-actions',
    workflowSanitizedNote: 'Sanitized summary: only trusted user clicks, structural selectors, and redacted same-origin paths are emitted. Query strings, hash fragments, tokens, and typed input values never leave the browser.',
    workflowReadyMsg: origin => `Active tab (${origin}) is eligible. Start recording from your AI client or a chat prompt — this panel will display the one-time recording consent immediately.`,
    workflowStartedMsg: origin => `Demo recording started on ${origin}.`,
    workflowStartFailed: reason => `Could not start demo recording (${reason}).`,
    workflowConsentApproved: 'One-time demo recording consent approved for this tab.',
    workflowIneligibleTab: 'Switch to a regular http(s) web page to start demo recording.',
    workflowDisconnectedHint: 'Client is not connected. Reconnect before starting demo recording so no steps are lost.',
    workflowStoppedMsg: 'Demo recording stopped.',
    workflowDraftSaved: count => `Draft saved (${count} steps) — review in the client`,
    workflowWorkbenchHeading: 'Manage Workflows & Recipes',
    workflowWorkbenchNote: 'Saved drafts, parameter editors, and replay controls live in DSH Desktop → Settings → Computer Use → Advanced → View notes and workflows.',
    workflowStep1: 'Record steps on a single http(s) origin (values and secrets are never captured).',
    workflowStep2: 'Open DSH Desktop → Settings → Computer Use → Advanced → View notes and workflows to review the draft and bind parameters.',
    workflowStep3: 'Replay verifies live origin and document version; high-risk actions always require confirmation.',
    workflowCopyGuideBtn: 'Copy opening steps',
    workflowCopyDone: 'Copied opening steps.',

    // Tab 4: Access policy, trusted origins, optional permissions & diagnostics
    settingsPolicyHeading: 'Access Policy Tier',
    settingsPolicyGuardNote: 'Passwords, CAPTCHAs, payments, uploads, native dialogs, submits, and deletes remain protected in every tier.',
    policyTiers: {
      strict: ['Strict single-tab', 'Allow one tab at a time. Multi-tab borrow requests are blocked.'],
      balanced: ['Balanced borrow (default)', 'Approve selected tabs per task. Revoking access leaves your tabs open.'],
      trusted_sites: ['Trusted sites', 'Fewer confirmation prompts for low-risk reads on listed exact HTTPS sites.'],
    },
    policySaved: mode => `Access policy switched to ${mode}.`,
    circuitNormal: 'Declining three requests in a row switches access to Strict single-tab.',
    circuitTripped: count => `You declined ${count} requests. Only one tab can be used at a time.`,
    circuitResetBtn: 'Restore access settings',
    circuitResetDone: 'Your access settings have been restored.',

    settingsTrustedHeading: 'Trusted Exact HTTPS Sites',
    settingsTrustedNote: 'Reduces low-risk read prompts only. Passwords, submits, deletes, and off-origin navigations still require strong confirmation. Exact https://host[:port] only (no wildcards).',
    trustedOriginLabel: 'Trusted exact HTTPS site URL',
    trustedOriginTtlLabel: 'Trust expiration duration',
    ttl24h: '24 hours', ttl7d: '7 days', ttl30d: '30 days',
    trustedAddBtn: 'Add site',
    trustedRevokeBtn: 'Revoke',
    trustedRevokeAllBtn: 'Clear list',
    trustedEmpty: 'No trusted HTTPS sites added.',
    trustedAdded: origin => `Added trusted origin: ${origin}`,
    trustedRevoked: origin => `Revoked trusted origin: ${origin}`,
    trustedRevokedAll: n => `Cleared ${n} trusted site(s).`,
    trustedExpires: date => `Expires ${date}`,
    trustedErrEmpty: 'Enter an exact HTTPS site such as https://example.com.',
    trustedErrWildcard: 'Wildcards, spaces, and control characters are not allowed.',
    trustedErrMalformed: 'Invalid URL. Use an exact origin like https://docs.example.com.',
    trustedErrHttpsOnly: 'Only exact https:// origins are allowed (http:// is rejected).',
    trustedErrCredentials: 'Credentials in URL are forbidden.',
    trustedErrPath: 'Enter only the origin without path, query, or hash.',
    trustedErrForbiddenHost: 'Browser extension store domains cannot be trusted.',

    settingsPermsHeading: 'Optional Permissions (On-Demand)',
    permLabels: {
      downloads: 'Task downloads and history search',
      contextMenus: 'Right-click send and search menu',
      notifications: 'Handoff, confirmation, and connection lock alerts',
    },
    permNotes: {
      downloads: 'Allow tasks to download files, check progress, and search download history.',
    },
    permShortNames: {
      downloads: 'Task downloads',
      contextMenus: 'Right-click menu',
      notifications: 'Notifications',
    },
    permUpdated: (name, granted) => `${name}: ${granted ? 'enabled' : 'disabled'}.`,
    permDenied: name => `Permission "${name}" was not granted.`,

    settingsDiagHeading: 'Connection diagnostics and features',
    diagReconnectBtn: 'Reconnect now',
    diagReconnectingBtn: 'Reconnecting…',
    diagRefreshBtn: 'Refresh diagnostics',
    diagCopyBtn: 'Copy sanitized diagnostics',
    diagCopyDone: 'Copied sanitized diagnostic snapshot (no URLs, paths, or secrets).',
    diagCopyFailed: 'Clipboard unavailable in this context.',
    diagBufferTitle: 'Errors in the last 30 seconds',
    diagBufferClean: 'No recent 4xx/5xx network or console error aggregates.',
    diagBufferStats: (net, con, trunc) => `Network failures: ${net} bucket(s) · Console issues: ${con} bucket(s)${trunc ? ' (window truncated)' : ''}. Zero URLs, headers, or stacks stored.`,
    diagLayerState: 'Connection',
    diagLayerPipe: 'Local connection',
    diagLayerExt: 'Extension',
    diagLayerBrowser: 'Browser profile',
    diagLayerPerms: 'Optional permissions',
    diagSwitchOn: 'Switch on',
    diagSwitchOff: 'Switch off',
    diagLocked: 'Locked',
    diagUnlocked: 'Unlocked',
    diagPermOn: 'On',
    diagPermOff: 'Off',
    diagPipeNormal: 'Normal',
    diagStageLabel: 'Stage: ',
    diagReasonLabel: 'Reason: ',
    diagCodeLabel: 'Code: ',
    diagElevatedYes: 'Administrator',
    diagElevatedNo: 'Standard user',
    diagProfilePrefix: 'Profile: ',
    diagCapLabels: [
      'Session persistence', '3-tier access', 'Task borrow', 'Error counts',
      'Content redaction', 'Context inbox', 'Handoff sync', 'Multi-client sharing',
    ],

    webmcpHeading: 'Page tool info (read-only)',
    webmcpBadgeReady: 'Read-only · No auto-invoke',
    webmcpBadgeDetected: n => `${n} tool(s) · Read-only · No auto-invoke`,
    webmcpReadOnlyTag: 'Read-only',
    webmcpNote: 'Views tool info offered by web pages only; never invokes tools automatically.',

    // Command Palette (Ctrl+K / Cmd+K / '/')
    cmdTriggerLabel: 'Commands',
    cmdTriggerTitle: 'Open quick command palette (Ctrl+K or /)',
    cmdPaletteTitle: 'Quick Command Palette',
    cmdInputHint: 'Type a command, or prefix > commands · # tabs · @ workflows…',
    cmdModesLabel: 'Command palette filter modes',
    cmdModeCommands: '> Commands',
    cmdModeTabs: '# Tabs',
    cmdModeWorkflows: '@ Workflows',
    cmdSectionCommands: 'Commands & Navigation',
    cmdSectionTabs: 'Borrowed & Open Tabs',
    cmdSectionWorkflows: 'Workflows & Site Recipes',
    cmdEmptyCommands: 'No matching commands.',
    cmdEmptyTabs: 'No matching browser tabs.',
    cmdEmptyWorkflows: 'No matching workflows or recipes.',
    cmdFooterNav: 'Navigate',
    cmdFooterRun: 'Run',
    cmdFooterClose: 'Close',
    cmdCloseLabel: 'Close command palette',
    cmdKbdEnter: 'Enter',
    cmdKbdEsc: 'Esc',
    cmdBadgeCurrent: 'Active',
    cmdBadgeCopy: 'Copy',
    cmdBadgeOpen: 'Open',
    cmdBadgeSwitch: 'Focus',
    cmdBadgeAttached: 'In use',
    cmdBadgeBorrowed: 'Borrowed',
    cmdBadgeRecording: 'REC',
    cmdOpStopTitle: 'Stop all actions in this browser',
    cmdOpStopDesc: 'Stop all active actions in this browser and revoke tab access',
    cmdOpPauseTitle: 'Pause browser control',
    cmdOpPauseDesc: 'Turn off browser control switch and disconnect',
    cmdOpResumeTitle: 'Resume browser control',
    cmdOpResumeDesc: 'Turn browser control back on and reconnect',
    cmdOpUnlockTitle: 'Unlock connection',
    cmdOpUnlockDesc: 'Unlock the connection and allow reconnecting',
    cmdOpRecStartTitle: 'Start demo recording',
    cmdOpRecStartDesc: 'Check active tab or approve one-time demo recording',
    cmdOpRecStopTitle: 'Stop demo recording',
    cmdOpRecStopDesc: 'Stop active demo recording immediately',
    cmdOpPolicyStrictTitle: 'Access policy: Strict single-tab',
    cmdOpPolicyStrictDesc: 'Allow one active tab at a time; block multi-tab borrows',
    cmdOpPolicyBalancedTitle: 'Access policy: Balanced borrow',
    cmdOpPolicyBalancedDesc: 'Allow selected multi-tab borrows per task; revoking access never closes tabs',
    cmdOpPolicyTrustedTitle: 'Access policy: Trusted sites',
    cmdOpPolicyTrustedDesc: 'Fewer low-risk read prompts on listed exact HTTPS sites',
    cmdOpDiagRefreshTitle: 'Refresh diagnostics',
    cmdOpDiagRefreshDesc: 'Reload connection state, optional permissions, and diagnostics',
    cmdOpReconnectTitle: 'Reconnect now',
    cmdOpReconnectDesc: 'Reconnect to the client and show the result',
    cmdOpDiagCopyTitle: 'Copy sanitized diagnostics',
    cmdOpDiagCopyDesc: 'Copy JSON diagnostics without URLs, paths, or secrets',
    cmdOpReturnAllTitle: 'Revoke access to all borrowed tabs',
    cmdOpReturnAllDesc: 'Revoke access to borrowed tabs without closing them or clearing site grants',
    cmdOpTabLiveTitle: 'Switch tab: Live Tasks',
    cmdOpTabLiveDesc: 'View active tasks, handoff, borrowed tabs, and context inbox',
    cmdOpTabWorkflowsTitle: 'Switch tab: Demo recording',
    cmdOpTabWorkflowsDesc: 'Manage demo recording consent and workflow steps',
    cmdOpTabLibraryTitle: 'Switch tab: Library',
    cmdOpTabLibraryDesc: 'Search bookmarks, history, and downloads locally',
    cmdOpTabSettingsTitle: 'Switch tab: Access & Diagnostics',
    cmdOpTabSettingsDesc: 'Manage policy tiers, trusted sites, permissions, and diagnostics',
    cmdWfWorkbenchTitle: 'Open workflows & recipes guide',
    cmdWfWorkbenchDesc: 'Jump to Demo recording tab to view recording, parameter, and replay steps',
    cmdWfRecActiveTitle: 'Inspect active demo recording',
    cmdWfRecipeDemoTitle: 'Recipe · Record current-site workflow',
    cmdWfRecipeDemoDesc: 'Copy prompt: start same-origin demo recording without typed values',
    cmdWfRecipeDemoPrompt: 'Start a demo recording on this page, then summarize my clicks into a parameterized site workflow recipe.',
    cmdWfRecipeExtractTitle: 'Recipe · Extract structured table or list',
    cmdWfRecipeExtractDesc: 'Copy prompt: read-only extraction of page tables and lists into structured output',
    cmdWfRecipeExtractPrompt: 'Read the main table or list on the current page in read-only mode and summarize its key columns for me.',
    cmdWfRecipeFormTitle: 'Recipe · Prefill form with submit guard',
    cmdWfRecipeFormDesc: 'Copy prompt: fill non-sensitive fields and pause for manual confirmation before submit',
    cmdWfRecipeFormPrompt: 'Fill the non-sensitive form fields on this page, and pause for my confirmation before any credential, CAPTCHA, or final submit.',
    cmdWfRecipeCompareTitle: 'Recipe · Multi-tab borrow & compare',
    cmdWfRecipeCompareDesc: 'Copy prompt: borrow selected tabs read-only to compare items, then revoke access',
    cmdWfRecipeComparePrompt: 'Request read-only tab borrow for my selected tabs, compare their key details, and revoke tab access when done without closing them.',
    cmdWfTrustedSiteDesc: 'Copy prompt: run a read-only check or saved workflow on this trusted HTTPS site',
    cmdWfTrustedSitePrompt: origin => `On trusted site ${origin}, run a read-only check or replay my saved workflow and pause before any high-risk action.`,
    cmdToastTabSwitched: title => `Switched to tab: ${title}`,
    cmdToastRecipeCopied: title => `Copied prompt: ${title}`,
    cmdToastDiagRefreshed: 'Connection diagnostics refreshed.',
    cmdToastReconnected: 'Reconnected.',
    cmdToastReconnectWaiting: 'Reconnecting. Waiting for the client to respond.',
    cmdToastReconnectFailed: reason => `Reconnect failed: ${reason}`,
    cmdToastStopped: 'Stopped all actions in this browser.',
    cmdToastPaused: 'Browser control paused.',
    cmdToastResumed: 'Browser control resumed.',
    cmdToastUnlocked: 'Connection unlocked; reconnecting.',
  },
  zh: {
    companionTitle: '浏览器连接扩展',
    title: '查找网页和下载', sources: '数据来源', bookmarks: '书签', history: '历史记录', downloads: '下载的文件',
    sessions: '最近关闭', topSites: '常用网站', search: '搜索', show: '查看',
    bookmarkLabel: '输入标题或网址搜索书签，留空可查看最近添加的书签。',
    historyLabel: '输入网页标题或网址搜索历史记录。',
    privacy: '查找结果只在这里显示。选中的网页会在新标签页打开，客户端需要你同意才能操控它。',
    privateWindow: '请在普通浏览器窗口打开此页，以使用你的浏览数据。',
    typeSearch: '请输入标题或网址，再搜索历史记录。',
    working: '正在查找…', empty: '没有找到符合条件的网页。', denied: '尚未获得访问许可。需要时可以重试。',
    failed: '暂时无法读取，请重试。', openFailed: '无法在当前浏览器窗口打开此页。',
    found: count => '找到 ' + count + ' 个网页。点选一项即可在新标签页打开。',
    downloadLabel: '输入文件名或网址搜索下载记录。', typeDownload: '请输入文件名或网址，再搜索下载记录。',
    noFiles: '没有找到符合条件的下载记录。', fileCount: n => '找到 ' + n + ' 条下载记录。',
    reveal: '在文件夹中显示', notAvailable: '原位置已无法显示这个文件。请重新搜索，查看最新记录。',
    complete: '已完成', in_progress: '下载中', interrupted: '已中断', removed: '文件已不存在', unknown: '状态未知',
    changed: '下载记录已变化，请重新搜索以查看当前文件名和状态。',
    request: '客户端的搜索请求', preview: '搜索并预览', decline: '拒绝', share: '分享所选结果',
    disclosure: '先查看结果，再勾选最多 10 项。只有你分享的项目才会交给客户端，并可能发送给它使用的模型。',
    localNotice: '下方可自行查找网页和下载，这些搜索的结果只在这里显示。',
    choose: '勾选你愿意交给客户端的项目。', shared: '所选项目已分享给客户端。', declined: '已拒绝这次请求。',
    expired: '这个请求已失效。', noMatches: '没有可分享的匹配结果。',
    revoke: label => '撤销「' + label + '」权限', revoked: label => '已撤销「' + label + '」权限。',

    // Tabs & status
    tabListLabel: '侧栏页签',
    tabLive: '实时任务', tabWorkflows: '示范录制', tabLibrary: '资料库', tabSettings: '权限与诊断',
    stateConnected: '已连接', stateWorking: '正在操作', stateWaiting: '等待连接', stateOff: '未连接',
    statePaused: '已暂停', stateRecording: '示范录制中 (REC)', stateLocked: '已锁定',
    sidePanelOnlyNotice: '当前以普通标签页打开。实时任务控制与策略设置需在浏览器侧边栏使用；资料库查找可在此直接使用。',

    // Tab 1: Live tasks, handoff, borrow & context inbox
    cancelLockTitle: '连接已锁定',
    cancelLockBody: '你点击了浏览器顶部调试栏的“取消”。扩展已撤回全部任务权限，绝不会在后台静默恢复连接。',
    resumeCancelBtn: '解除连接锁定',
    curtainBanner: '隐私幕布已开启。网页读取和截图已暂停。',
    divergedBannerText: title => `客户端正在原标签页「${title}」后台运行，不会操作你当前页面`,
    divergedBannerTextHost: (host, title) => `${host} 正在原标签页「${title}」后台运行，不会操作你当前页面`,
    divergedBtnFocus: '切回查看',
    divergedBtnPause: '暂停',
    divergedFocusedToast: '已切回客户端正在操作的原标签页。',
    divergedPausedToast: '已暂停浏览器操控。',
    handoffCheckedWarning: items => `表单内当前默认勾选：${items}`,
    handoffRiskTags: {
      auto_renew: '自动续费',
      subscription: '订阅增值',
      marketing: '营销推广',
      agreement: '协议授权',
    },
    liveTaskHeading: '连接状态与当前任务',
    recordingHeading: '操作记录',
    recordingLabel: '操作记录',
    contentRedactionLabel: '内容脱敏',
    contentRedactionNote: '默认开启。关闭后将保存未遮挡的截图。人工接管或开启隐私幕布时始终暂停记录。',
    metadataRedactionLabel: '行为脱敏',
    metadataRedactionNote: '默认开启；开启时隐藏 URL 路径/参数、页面标题和按键名；关闭后会保存完整 URL、标题和按键名。',
    recordingStatusOn: '已开启',
    recordingStatusOff: '未开启',
    recordingNote: '默认关闭。开启后可查看实时画面并在本机保存步骤和截图（最多 1024 条、30 天或约 512 MB，超出自动清理最早记录）。',
    recordingOpenDashboard: '打开操作记录',
    liveTaskIdle: '已连接到客户端，当前没有运行中的浏览器操作任务。',
    liveTaskIdleHosts: names => `已连接到 ${names}，当前没有运行中的浏览器操作任务。`,
    liveTaskWorking: n => `客户端正在操作 ${n} 个标签页。`,
    liveTaskWorkingHost: (host, n) => `${host} 正在操作 ${n} 个标签页。`,
    liveTaskWorkingClient: n => `已连接客户端正在操作 ${n} 个标签页。`,
    liveConnectedHostsPrefix: '已连接客户端：',
    liveTaskWaiting: '正在等待客户端连接。',
    liveTaskPaused: '浏览器操控总开关当前处于关闭状态。',
    liveTaskOff: '尚未连接到本机的电脑操控服务。',
    liveAttachedCount: n => `当前使用：${n} 页`,
    liveBorrowedCount: n => `已借用：${n} 页`,
    liveStopTask: '停止此浏览器的全部操作',
    liveRefresh: '刷新状态',
    liveEnableBtn: '开启操控并连接',

    handoffHeading: '可信人机交接',
    handoffIdle: '当前没有需要你人工介入或高危确认的操作。',
    handoffWhere: '卡在哪里',
    handoffAction: '需要你做什么',
    handoffResult: '当前状态',
    handoffActionPending: '正在向客户端发送指令…',
    handoffOriginUnknown: '当前任务标签页',
    handoffRiskClassA: '高危 A 类 · 必须人工操作',
    handoffRiskClassB: '高危 B 类 · 单次确认',
    handoffRiskManual: '人工接管',
    handoffBtnFocus: '带我去',
    handoffBtnComplete: '我已完成，继续',
    handoffBtnConfirm: '确认并执行这一次',
    handoffBtnTakeover: '我自己来',
    handoffBtnStop: '停止全部操作',
    handoffSent: op => ({
      focus: '已为你切换到目标标签页。',
      complete: '已通知客户端你已完成，可以继续。',
      confirm_once: '已发送单次操作确认。',
      takeover: '已通知客户端改由你手动操作。',
      stop: '已停止此浏览器的全部操作。',
    }[op] || '操作指令已发送。'),
    handoffFailed: '发送交接指令失败，请检查连接后重试。',
    handoffReasonMap: {
      HIGH_RISK_CREDENTIAL_FIELD: '涉及密码、验证码或支付凭证输入框，客户端绝不自动填写或读取。',
      HIGH_RISK_SMS_VERIFICATION_CODE: '涉及触发短信验证码按钮，为避免消耗发送次数，请由你亲自点击获取。',
      HIGH_RISK_CAPTCHA: '遇到人机验证或滑块验证码，请直接在网页中手动完成。',
      HIGH_RISK_FILE_UPLOAD: '涉及本地文件上传，请亲自选择并确认文件。',
      HIGH_RISK_NATIVE_DIALOG: '遇到浏览器原生弹窗，请亲自核对后处理。',
      HIGH_RISK_BEFOREUNLOAD_DIALOG: '离开页面可能丢失未保存内容，请亲自确认。',
      HIGH_RISK_FINANCIAL_OR_ACCOUNT: '涉及支付、转账或账号注销等高危操作，必须由你亲自完成。',
      HIGH_RISK_FORM_SUBMIT: '即将提交表单，请核对目标站点与影响后再决定是否执行这一次。',
      HIGH_RISK_DESTRUCTIVE_ACTION: '即将执行删除、清空或覆盖操作，请确认不可逆后果。',
      HIGH_RISK_EXTERNAL_SEND: '即将对外发送、公开发布或同意审批，请核对内容后确认。',
      HIGH_RISK_CROSS_ORIGIN_EXPORT: '涉及跨站导出或跳转，请确认目标站点安全。',
      HIGH_RISK_DIRTY_FORM_LEAVE: '页面存在未保存表单修改，离开将丢失内容。',
      HIGH_RISK_EXECUTABLE_HANDOFF: '涉及可执行文件下载交接，存在较高安全风险。',
      HIGH_RISK_UNKNOWN_JS_ACTION: '触发未知脚本敏感动作，请核对页面上下文后确认。',
      captcha: '遇到人机验证，请直接在目标网页完成后点击继续。',
    },

    singleTabHeading: '单标签授权请求',
    singleTabAllow: '允许操作此标签页',
    singleTabApproved: '已授权当前标签页。',
    singleTabError: '未能授权，请切回目标网页后重试。',

    borrowPendingHeading: '待审批任务借用',
    borrowPendingNote: '请勾选允许本次任务借用的标签页。收回权限不会关闭你的网页。',
    borrowTaskLabel: id => `任务编号：${id}`,
    borrowApproveBtn: '批准所选标签',
    borrowDenyBtn: '拒绝本次请求',
    borrowApprovedMsg: n => `已批准借用 ${n} 个标签页。`,
    borrowDeniedMsg: '已拒绝本次借用请求。',
    borrowCircuitTripped: '你已连续拒绝 3 次请求，现已切换到“严格单标签”。',
    borrowNeedSelection: '请至少勾选一个标签页再批准。',

    borrowedHeading: '已借用标签页',
    borrowedNote: '收回权限后，网页仍会保留，不影响站点授权。',
    borrowedEmpty: '当前没有借用中的标签页。',
    borrowedReturnOne: '收回权限',
    borrowedReturnAll: '收回全部权限',
    borrowedReturnedMsg: n => `已收回 ${n} 个借用标签页的权限（未关闭网页）。`,
    accessReadOnly: '只读',
    accessReadWrite: '读写',
    leaseMinutesLeft: m => `剩余约 ${m} 分钟`,

    contextHeading: '待发送的右键选区预览',
    contextUntrustedNote: '将以“网页数据（非指令）”形式发送，绝不作为指令执行。',
    contextEmpty: '在网页右键或选中文字后点击“将当前页或选中内容发给客户端”，会先在此预览长度与来源，由你确认后再发送。',
    contextPermNeeded: '右键发送功能需先开启右键菜单权限。开启后即可在网页右键预览并发送文本。',
    contextPermEnableBtn: '开启右键菜单',
    contextKindSelection: '选中文本',
    contextKindPage: '当前网页',
    contextChars: (n, trunc) => trunc ? `共 ${n} 字（已按 4000 字上限截断）` : `共 ${n} 字`,
    contextSendBtn: '确认发送给客户端',
    contextDiscardBtn: '取消',
    contextSentMsg: '已作为网页数据（非指令）发送给客户端。',
    contextDiscardedMsg: '已取消发送并清除预览。',

    downloadsHeading: '当前任务下载',
    dlProj: { started: '下载中', completed: '已完成', tracking_interrupted: '进度更新中断', file_verified: '文件已核验' },
    dlExecWarn: '可执行文件风险',

    // Tab 2: Demonstration recording & workflows
    workflowHeading: '示范录制与工作流',
    workflowIdlePill: '未录制',
    workflowRecPill: '正在录制 REC',
    workflowPendingPill: '等待单次授权',
    workflowPrivacyNote: '独立录制授权：仅记录点击与元素结构及同源路由模板，绝不记录密码、验证码与表单输入值，跨站自动停止。',
    workflowConsentTitle: '批准本次单标签示范录制',
    workflowConsentAllow: '允许示范录制此标签页',
    workflowStartBtn: '开始示范录制当前页',
    workflowStopBtn: '停止录制',
    workflowLiveTitle: '正在示范录制（已暂停自动操作）',
    workflowLabelOrigin: '录制站点',
    workflowLabelId: '录制编号',
    workflowLabelRemaining: '剩余时长',
    workflowLabelBlocked: '已拦截自动操作',
    workflowSanitizedNote: '脱敏摘要：仅上传可信点击事件、结构选择器与已脱敏同源路径；查询参数、Hash、Token 路径段及所有输入值绝不离开浏览器。',
    workflowReadyMsg: origin => `当前页（${origin}）已满足录制条件。请在 AI 客户端对话或设置中发起示范录制，此处将立即弹出独立单次授权按钮。`,
    workflowStartedMsg: origin => `已开始示范录制：${origin}。`,
    workflowStartFailed: reason => `未能启动示范录制（${reason}）。`,
    workflowConsentApproved: '已批准当前标签页的一次性示范录制授权。',
    workflowIneligibleTab: '请先切换到普通 http(s) 网页标签页再开始示范录制。',
    workflowDisconnectedHint: '尚未连接到客户端，请先重连后再开始示范录制，避免录制的步骤丢失。',
    workflowStoppedMsg: '已停止示范录制。',
    workflowDraftSaved: count => `录制草稿已保存（共 ${count} 步）— 请在客户端中审阅`,
    workflowWorkbenchHeading: '管理工作流与配方',
    workflowWorkbenchNote: '已录制的草稿、变量参数编辑与回放均位于 DSH Desktop → 设置 → 电脑操控 → 高级 → 查看经验与工作流 → 工作流与配方。',
    workflowStep1: '在单个普通 http(s) 站点完成示范录制（不记输入值与密码）。',
    workflowStep2: '打开 DSH Desktop → 设置 → 电脑操控 → 高级 → 查看经验与工作流，审阅草稿并保存为工作流。',
    workflowStep3: '回放时逐帧校验同源与文档版本，涉及高危提交或删除仍需人工确认。',
    workflowCopyGuideBtn: '复制打开步骤',
    workflowCopyDone: '已复制打开步骤。',

    // Tab 4: Access policy, trusted origins, optional permissions & diagnostics
    settingsPolicyHeading: '三档授权策略',
    settingsPolicyGuardNote: '密码、验证码、付款、上传、原生弹窗、提交与删除在任何档位下均受强保护，绝不自动放行。',
    policyTiers: {
      strict: ['严格单标签', '每次只授权当前一个标签页，不允许任务借用多个标签页。'],
      balanced: ['平衡任务借用（默认）', '按任务勾选允许借用的标签页，收回权限不会关闭你的网页。'],
      trusted_sites: ['受信常用站点', '仅对下方列出的精确 HTTPS 站点减少低风险只读确认提示。'],
    },
    policySaved: mode => `授权策略已切换为「${mode}」。`,
    circuitNormal: '授权设置正常。连续拒绝 3 次请求后，将自动切换到“严格单标签”。',
    circuitTripped: count => `你已拒绝 ${count} 次请求，目前只允许操作单个标签页。`,
    circuitResetBtn: '恢复原授权设置',
    circuitResetDone: '已恢复原授权设置。',

    settingsTrustedHeading: '受信 HTTPS 精确站点管理',
    settingsTrustedNote: '仅减免低风险读操作；密码、提交、删除及跨站跳转仍须强确认。仅支持精确 https://host[:port]，禁用通配符。',
    trustedOriginLabel: '受信精确 HTTPS 站点地址',
    trustedOriginTtlLabel: '受信站点有效时长',
    ttl24h: '24 小时', ttl7d: '7 天', ttl30d: '30 天',
    trustedAddBtn: '添加站点',
    trustedRevokeBtn: '撤销',
    trustedRevokeAllBtn: '清空名单',
    trustedEmpty: '尚未添加受信 HTTPS 站点。',
    trustedAdded: origin => `已添加受信站点：${origin}`,
    trustedRevoked: origin => `已撤销受信站点：${origin}`,
    trustedRevokedAll: n => `已清空 ${n} 个受信站点。`,
    trustedExpires: date => `过期时间：${date}`,
    trustedErrEmpty: '请输入精确的 HTTPS 站点，例如 https://example.com。',
    trustedErrWildcard: '禁止使用通配符 *、空格或控制字符。',
    trustedErrMalformed: '网址格式无效，请输入如 https://docs.example.com 的精确站点。',
    trustedErrHttpsOnly: '仅允许 https:// 加密站点，不支持 http://。',
    trustedErrCredentials: '禁止在站点中包含用户名或密码。',
    trustedErrPath: '请只填写协议与域名端口，不要附带路径、查询参数或 # 锚点。',
    trustedErrForbiddenHost: '浏览器扩展商店域名禁止加入受信站点。',

    settingsPermsHeading: '可选权限按需开关',
    permLabels: {
      downloads: '任务下载与记录查询',
      contextMenus: '右键发送选区与查找入口',
      notifications: '人工交接、操作确认与锁定提醒',
    },
    permNotes: {
      downloads: '允许任务下载文件、查看进度和查找下载记录。',
    },
    permShortNames: {
      downloads: '任务下载',
      contextMenus: '右键菜单',
      notifications: '系统通知',
    },
    permUpdated: (name, granted) => `已${granted ? '开启' : '关闭'}「${name}」权限。`,
    permDenied: name => `未授予「${name}」权限。`,

    settingsDiagHeading: '连接诊断与可用功能',
    diagReconnectBtn: '立即重连',
    diagReconnectingBtn: '重连中…',
    diagRefreshBtn: '刷新诊断',
    diagCopyBtn: '复制脱敏诊断',
    diagCopyDone: '已复制脱敏诊断摘要（不含任何 URL、路径或密钥）。',
    diagCopyFailed: '当前环境无法访问剪贴板。',
    diagBufferTitle: '最近 30 秒的错误',
    diagBufferClean: '近 30 秒无网络 4xx/5xx 失败或控制台异常。',
    diagBufferStats: (net, con, trunc) => `网络失败聚合：${net} 类 · 控制台异常聚合：${con} 类${trunc ? '（窗口已截断）' : ''}。绝不记录 URL、请求头或堆栈。`,
    diagLayerState: '连接状态',
    diagLayerPipe: '本地连接',
    diagLayerExt: '扩展与标签',
    diagLayerBrowser: '浏览器与配置',
    diagLayerPerms: '可选权限实态',
    diagSwitchOn: '开关已开启',
    diagSwitchOff: '开关已关闭',
    diagLocked: '连接已锁定',
    diagUnlocked: '未锁定',
    diagPermOn: '已开启',
    diagPermOff: '未开启',
    diagPipeNormal: '正常',
    diagStageLabel: '阶段：',
    diagReasonLabel: '原因：',
    diagCodeLabel: '错误码：',
    diagElevatedYes: '管理员权限',
    diagElevatedNo: '普通权限',
    diagProfilePrefix: '配置文件：',
    diagCapLabels: [
      '重启后恢复会话', '三档授权', '任务借用', '错误统计',
      '内容脱敏', '右键预审发送', '人机交接同步', '多客户端共享',
    ],

    webmcpHeading: '网页工具信息（只读）',
    webmcpBadgeReady: '只读 · 不自动调用',
    webmcpBadgeDetected: n => `发现 ${n} 个工具 · 只读 · 不自动调用`,
    webmcpReadOnlyTag: '只读',
    webmcpNote: '只查看网页提供的工具信息，不自动调用。',

    // Command Palette (Ctrl+K / Cmd+K / '/')
    cmdTriggerLabel: '命令',
    cmdTriggerTitle: '打开快速命令面板（Ctrl+K 或 /）',
    cmdPaletteTitle: '快速命令面板',
    cmdInputHint: '输入命令，或用 > 命令 · # 标签 · @ 工作流筛选…',
    cmdModesLabel: '命令面板筛选模式',
    cmdModeCommands: '> 命令',
    cmdModeTabs: '# 切标签',
    cmdModeWorkflows: '@ 工作流',
    cmdSectionCommands: '常用命令',
    cmdSectionTabs: '已借用与活跃标签页',
    cmdSectionWorkflows: '工作流与站点配方',
    cmdEmptyCommands: '没有匹配的命令。',
    cmdEmptyTabs: '没有匹配的普通网页标签页。',
    cmdEmptyWorkflows: '没有匹配的工作流或配方。',
    cmdFooterNav: '选择',
    cmdFooterRun: '执行',
    cmdFooterClose: '关闭',
    cmdCloseLabel: '关闭命令面板',
    cmdKbdEnter: 'Enter',
    cmdKbdEsc: 'Esc',
    cmdBadgeCurrent: '当前',
    cmdBadgeCopy: '复制',
    cmdBadgeOpen: '跳转',
    cmdBadgeSwitch: '切换',
    cmdBadgeAttached: '使用中',
    cmdBadgeBorrowed: '已借用',
    cmdBadgeRecording: '录制中',
    cmdOpStopTitle: '停止此浏览器的全部操作',
    cmdOpStopDesc: '立即停止此浏览器中正在进行的全部操作并收回标签页权限',
    cmdOpPauseTitle: '暂停浏览器操控',
    cmdOpPauseDesc: '关闭浏览器操控开关并断开与客户端的连接',
    cmdOpResumeTitle: '恢复浏览器操控',
    cmdOpResumeDesc: '重新开启浏览器操控开关并连接客户端',
    cmdOpUnlockTitle: '解除连接锁定',
    cmdOpUnlockDesc: '解除连接锁定并允许重新连接',
    cmdOpRecStartTitle: '开始示范录制',
    cmdOpRecStartDesc: '对当前标签页检查录制条件或批准单次录制授权',
    cmdOpRecStopTitle: '停止示范录制',
    cmdOpRecStopDesc: '立即结束当前示范录制并撤销录制授权',
    cmdOpPolicyStrictTitle: '切换授权档位：严格单标签',
    cmdOpPolicyStrictDesc: '每次只授权单个活跃标签页，不允许借用多个标签页',
    cmdOpPolicyBalancedTitle: '切换授权档位：平衡任务借用',
    cmdOpPolicyBalancedDesc: '按任务勾选借用多个标签页，收回权限不关网页',
    cmdOpPolicyTrustedTitle: '切换授权档位：受信常用站点',
    cmdOpPolicyTrustedDesc: '仅对已列出的精确 HTTPS 站点减少低风险只读确认提示',
    cmdOpDiagRefreshTitle: '刷新连接诊断',
    cmdOpDiagRefreshDesc: '更新连接状态、可选权限和诊断结果',
    cmdOpReconnectTitle: '立即重连',
    cmdOpReconnectDesc: '重新连接客户端并显示结果',
    cmdOpDiagCopyTitle: '复制脱敏诊断快照',
    cmdOpDiagCopyDesc: '复制不含 URL、路径或密钥的 JSON 诊断快照',
    cmdOpReturnAllTitle: '收回所有借用标签页的权限',
    cmdOpReturnAllDesc: '收回已借用标签页的权限，不关闭网页，也不撤销站点授权',
    cmdOpTabLiveTitle: '切换页签：实时任务',
    cmdOpTabLiveDesc: '查看运行状态、人机交接、标签借用与右键预览',
    cmdOpTabWorkflowsTitle: '切换页签：示范录制',
    cmdOpTabWorkflowsDesc: '管理示范录制授权与工作流使用说明',
    cmdOpTabLibraryTitle: '切换页签：资料库',
    cmdOpTabLibraryDesc: '在本机搜索书签、历史记录和下载记录',
    cmdOpTabSettingsTitle: '切换页签：权限与诊断',
    cmdOpTabSettingsDesc: '管理三档授权、受信 HTTPS 站点、可选权限与诊断',
    cmdWfWorkbenchTitle: '查看工作流与配方说明',
    cmdWfWorkbenchDesc: '跳转到示范录制页签查看 3 步录制、参数化与回放说明',
    cmdWfRecActiveTitle: '查看正在录制的示范会话',
    cmdWfRecipeDemoTitle: '配方 · 示范录制当前站点工作流',
    cmdWfRecipeDemoDesc: '复制提示词：发起单站同源示范录制（不记输入值与密码）',
    cmdWfRecipeDemoPrompt: '请在当前网页启动示范录制，我演示完关键点击步骤后请帮我整理为可参数化的站点工作流配方。',
    cmdWfRecipeExtractTitle: '配方 · 结构化表格与列表采集',
    cmdWfRecipeExtractDesc: '复制提示词：只读采集当前页核心列表字段并整理成结构化表格',
    cmdWfRecipeExtractPrompt: '请只读读取当前网页中的主要表格或列表项，提取标题、关键字段和状态并整理为清晰表格汇总给我。',
    cmdWfRecipeFormTitle: '配方 · 表单预填与人工提交确认',
    cmdWfRecipeFormDesc: '复制提示词：填写非敏感字段并在提交前暂停等待你亲自确认',
    cmdWfRecipeFormPrompt: '请帮我填写当前页面的非敏感表单项，遇到密码、验证码或最终提交按钮时请先暂停并交给我确认。',
    cmdWfRecipeCompareTitle: '配方 · 多标签借用跨页比对',
    cmdWfRecipeCompareDesc: '复制提示词：申请只读借用多个标签页并对比差异，结束后收回权限不关网页',
    cmdWfRecipeComparePrompt: '请申请只读借用我勾选的多个标签页，对比页面核心信息并列出差异，完成后收回标签页权限且不要关闭网页。',
    cmdWfTrustedSiteDesc: '复制提示词：针对该受信 HTTPS 站点执行只读巡检或已保存配方',
    cmdWfTrustedSitePrompt: origin => `请在受信站点 ${origin} 上执行只读巡检或运行已保存工作流，涉及任何高危提交或修改前请暂停待我确认。`,
    cmdToastTabSwitched: title => `已切换到标签页：${title}`,
    cmdToastRecipeCopied: title => `已复制提示词：${title}`,
    cmdToastDiagRefreshed: '已刷新连接诊断。',
    cmdToastReconnected: '已恢复连接。',
    cmdToastReconnectWaiting: '正在重连，等待客户端响应。',
    cmdToastReconnectFailed: reason => `重连未成功：${reason}`,
    cmdToastStopped: '已停止此浏览器的全部操作。',
    cmdToastPaused: '已暂停浏览器操控。',
    cmdToastResumed: '已恢复浏览器操控。',
    cmdToastUnlocked: '已解除连接锁定，正在尝试重新连接。',
  },
};

const FORBIDDEN_TRUST_HOSTS = new Set([
  'chromewebstore.google.com',
  'chrome.google.com',
  'microsoftedge.microsoft.com',
  'addons.mozilla.org',
  'addons.opera.com',
]);

const CLASS_B_REASON_RE = /HIGH_RISK_(?:FORM_SUBMIT|DESTRUCTIVE_ACTION|EXTERNAL_SEND|CROSS_ORIGIN_EXPORT|DIRTY_FORM_LEAVE|EXECUTABLE_HANDOFF|UNKNOWN_JS_ACTION)|class_b|confirm/i;
const CLASS_A_REASON_RE = /HIGH_RISK_(?:CREDENTIAL_FIELD|SMS_VERIFICATION_CODE|CAPTCHA|FILE_UPLOAD|NATIVE_DIALOG|BEFOREUNLOAD_DIALOG|FINANCIAL_OR_ACCOUNT)|captcha|password|otp|payment|sms_verification/i;

const DOWNLOAD_TEMP_EXTENSIONS = Object.freeze(['.crdownload', '.tmp', '.part']);
export const EXECUTABLE_OR_MACRO_EXTENSIONS = Object.freeze([
  '.exe', '.msi', '.msp', '.bat', '.cmd', '.ps1', '.psm1', '.psd1',
  '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.scr', '.com',
  '.pif', '.lnk', '.reg', '.hta', '.cpl', '.msc', '.jar', '.dll',
  '.ocx', '.docm', '.xlsm', '.pptm', '.dotm', '.xltm',
]);
const EXECUTABLE_OR_MACRO_EXT_SET = new Set(EXECUTABLE_OR_MACRO_EXTENSIONS);

function extractNormalizedFileExt(segment) {
  const cleaned = String(segment ?? '').trim().replace(/[\s.]+$/, '').toLowerCase();
  if (!cleaned) return '';
  const dot = cleaned.lastIndexOf('.');
  return dot >= 0 ? cleaned.slice(dot) : '';
}

export function hasExecutableRiskExtension(filePath) {
  if (typeof filePath !== 'string') return false;
  const trimmed = filePath.trim();
  if (!trimmed) return false;
  for (const nulPart of trimmed.split('\0')) {
    const part = nulPart.trim();
    if (!part) continue;
    const lastSep = Math.max(part.lastIndexOf('/'), part.lastIndexOf('\\'));
    const base = lastSep >= 0 ? part.slice(lastSep + 1) : part;
    for (const seg of base.split(':')) {
      if (!seg || seg.toUpperCase() === '$DATA') continue;
      let candidate = seg.trim().replace(/[\s.]+$/, '').toLowerCase();
      for (let i = 0; i < 2; i++) {
        const ext = extractNormalizedFileExt(candidate);
        if (ext && EXECUTABLE_OR_MACRO_EXT_SET.has(ext)) return true;
        const tempExt = DOWNLOAD_TEMP_EXTENSIONS.find(t => candidate.endsWith(t));
        if (!tempExt) break;
        candidate = candidate.slice(0, -tempExt.length).replace(/[\s.]+$/, '');
      }
    }
  }
  return false;
}

export function isExecutableDownloadRecord(record) {
  if (!record || typeof record !== 'object') return false;
  return Boolean(
    record.executableRisk === true ||
    hasExecutableRiskExtension(record.filename) ||
    hasExecutableRiskExtension(record.suggestedFilename) ||
    hasExecutableRiskExtension(record.candidatePath) ||
    hasExecutableRiskExtension(record.targetPath)
  );
}

export function ordinaryAddress(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\u0000-\u0020\u007f\\]/.test(value)) return null;
  try {
    const url = new URL(value);
    const hostname = url.hostname.replace(/\.$/, '');
    if (url.username || url.password || hostname === 'chromewebstore.google.com') return null;
    if (hostname === 'chrome.google.com' && decodeURIComponent(url.pathname).toLowerCase().startsWith('/webstore')) return null;
    if (hostname === 'microsoftedge.microsoft.com' && decodeURIComponent(url.pathname).toLowerCase().startsWith('/addons')) return null;
    return url.href;
  } catch { return null; }
}

export async function normalWindow(api) {
  if (api.extension.inIncognitoContext) return null;
  const [tab, win] = await Promise.all([api.tabs.getCurrent(), api.windows.getCurrent()]);
  if (!win || !Number.isInteger(win.id) || win.id < 0 || win.incognito !== false || win.type !== 'normal') return null;
  if (tab && (tab.incognito !== false || tab.windowId !== win.id)) return null;
  return win.id;
}

function fileResult(row) {
  if (!Number.isSafeInteger(row.id) || row.id < 0 || row.incognito !== false || typeof row.filename !== 'string' || !row.filename) return null;
  const filename = row.filename;
  const state = row.state === 'complete' && row.exists === false ? 'removed' : row.state;
  return { id: row.id, filename, title: filename.split(/[\\/]/).pop() || filename, state,
    canReveal: row.state === 'complete' && row.exists === true,
    executableRisk: hasExecutableRiskExtension(filename) };
}

const sources = ['bookmarks', 'history', 'sessions', 'topSites', 'downloads'];
export async function findPages(api, source, query, windowId) {
  const text = query.trim();
  if (!sources.includes(source) || !Number.isInteger(windowId) || windowId < 0 || api.extension.inIncognitoContext) return { state: 'privateWindow' };
  if (source === 'history' && !text) return { state: 'typeSearch' };
  if (source === 'downloads' && !text) return { state: 'typeDownload' };
  // Chrome requires the permission request to start in the user's button event.
  if (!await api.permissions.request({ permissions: [source] })) return { state: 'denied' };
  if (await normalWindow(api) !== windowId) return { state: 'privateWindow' };
  let rows;
  switch (source) {
    case 'downloads': {
      const records = await api.downloads.search({ query: text.split(/\s+/), orderBy: ['-startTime'], limit: 50 });
      const items = records.slice(0, 50).map(fileResult).filter(Boolean);
      return { state: items.length ? 'fileCount' : 'noFiles', items };
    }
    case 'bookmarks':
      rows = text ? await api.bookmarks.search(text) : await api.bookmarks.getRecent(50);
      break;
    case 'history':
      rows = await api.history.search({ text, startTime: 0, maxResults: 50 });
      break;
    case 'sessions': {
      const sessions = await api.sessions.getRecentlyClosed({ maxResults: 25 });
      // A closed window may include unrelated tabs and form state. Only use single-tab URLs.
      rows = sessions.filter(entry => entry.tab && !entry.window).map(entry => entry.tab);
      break;
    }
    case 'topSites':
      rows = await api.topSites.get();
      break;
  }
  const items = [], seen = new Set();
  for (const row of rows) {
    const url = ordinaryAddress(row.url);
    if (!url || row.incognito || seen.has(url)) continue;
    seen.add(url);
    items.push({ title: row.title || new URL(url).hostname, url });
    if (items.length >= 50) break;
  }
  return { state: items.length ? 'found' : 'empty', items };
}

export async function openPage(api, value, windowId) {
  const url = ordinaryAddress(value);
  if (!url || !Number.isInteger(windowId) || windowId < 0 || await normalWindow(api) !== windowId) return false;
  await api.tabs.create({ url, windowId, active: true });
  return true;
}

export async function showDownload(api, item, windowId) {
  if (!Number.isInteger(windowId) || windowId < 0 || !Number.isSafeInteger(item.id) || item.id < 0 || await normalWindow(api) !== windowId) return false;
  const [record] = await api.downloads.search({ id: item.id });
  const current = record && fileResult(record);
  if (!current?.canReveal || current.id !== item.id || current.filename !== item.filename) return false;
  api.downloads.show(current.id);
  return true;
}

export function forReview(source, items, query) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter(item => {
    const text = (source === 'downloads' ? item.title : item.title + ' ' + item.url).toLowerCase();
    return terms.every(term => text.includes(term));
  }).map(item => source === 'downloads' ? { filename: item.title, state: item.state } : { title: item.title, url: item.url });
}

// Strict exact-HTTPS origin validator matching access-policy.js rules.
export function validateTrustedHttpsOrigin(rawOrigin) {
  if (typeof rawOrigin !== 'string' || !rawOrigin.trim()) {
    return { ok: false, errorKey: 'trustedErrEmpty' };
  }
  const trimmed = rawOrigin.trim();
  if (/[\s*\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, errorKey: 'trustedErrWildcard' };
  }
  let parsed;
  try { parsed = new URL(trimmed); } catch {
    return { ok: false, errorKey: 'trustedErrMalformed' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, errorKey: 'trustedErrHttpsOnly' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, errorKey: 'trustedErrCredentials' };
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    return { ok: false, errorKey: 'trustedErrPath' };
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || host.includes('*') || host.endsWith('.') || FORBIDDEN_TRUST_HOSTS.has(host)) {
    return { ok: false, errorKey: 'trustedErrForbiddenHost' };
  }
  return { ok: true, origin: parsed.origin };
}

export function classifyHandoffCard(handoff) {
  const state = String(handoff?.state || '');
  if (!handoff || (!handoff.active && !handoff.privacyCurtain) || (state === 'idle' && !handoff.privacyCurtain)) {
    return { kind: 'idle', showConfirmOnce: false, showTakeover: false, showComplete: false };
  }
  const reason = String(handoff.reason || '');
  if (handoff.privacyCurtain || CLASS_A_REASON_RE.test(reason)) {
    return { kind: 'class_a', showConfirmOnce: false, showTakeover: false, showComplete: true };
  }
  if (CLASS_B_REASON_RE.test(reason) || state === 'awaiting_confirmation' || state === 'confirm_class_b') {
    return { kind: 'class_b', showConfirmOnce: true, showTakeover: true, showComplete: false };
  }
  return { kind: 'manual', showConfirmOnce: false, showTakeover: false, showComplete: true };
}

export function buildHandoffActionMessage(op, handoff, pendingConfirmation = null) {
  const message = { type: 'handoff-action', op };
  const handoffId = (typeof handoff?.handoffId === 'string' && handoff.handoffId)
    ? handoff.handoffId
    : (typeof pendingConfirmation?.handoffId === 'string' && pendingConfirmation.handoffId ? pendingConfirmation.handoffId : '');
  if (handoffId) message.handoffId = handoffId;
  const revision = Number.isInteger(handoff?.revision)
    ? handoff.revision
    : (Number.isInteger(pendingConfirmation?.revision) ? pendingConfirmation.revision : null);
  if (Number.isInteger(revision)) message.revision = revision;
  const factors = (handoff?.ticketFactors && typeof handoff.ticketFactors === 'object')
    ? handoff.ticketFactors
    : (pendingConfirmation?.ticketFactors && typeof pendingConfirmation.ticketFactors === 'object'
      ? pendingConfirmation.ticketFactors
      : null);
  if (op === 'confirm_once' && factors) {
    message.ticketFactors = { ...factors };
  }
  return message;
}

// Human-readable connection diagnostics classifier.
const DIAG_CATALOG = {
  zh: {
    connected: {
      severity: 'ok', badge: '已连接',
      title: '扩展与客户端连接正常',
      detail: '本地连接与身份校验均正常，可正常使用。',
      advice: '无需处理；可在实时任务页签查看当前使用或已借用的标签页。',
    },
    user_canceled_lock: {
      severity: 'danger', badge: '连接已锁定',
      title: '已因调试栏“取消”锁定连接',
      detail: '你主动取消了浏览器调试横幅，扩展已撤销全部任务权限并停止后台自动重连。',
      advice: '确认需要继续时，请回到「实时任务」页签或扩展弹窗点击“解除连接锁定”。',
    },
    paused_by_user: {
      severity: 'warn', badge: '已暂停',
      title: '浏览器操控开关已关闭',
      detail: '你已关闭“允许 AI 客户端操控此浏览器”，扩展已断开连接。',
      advice: '需要恢复时，点击浏览器工具栏的扩展图标并打开开关。',
    },
    native_host_missing: {
      severity: 'danger', badge: '未找到本地连接',
      title: '未找到扩展本地连接配置',
      detail: '浏览器未能找到本地连接配置，客户端尚未为当前浏览器完成配置。',
      advice: '请先启动已配置的 AI 客户端；如使用 DSH Desktop，请在“电脑操控”设置中开启“浏览器扩展”。',
    },
    waiting_for_dsh: {
      severity: 'info', badge: '等待连接',
      title: '本地连接就绪，等待客户端连接',
      detail: '扩展已启动本地连接，正在等待 AI 客户端上线。',
      advice: '请确认 AI 客户端正在运行（DSH Desktop 用户请确认“电脑操控”设置中已开启“浏览器扩展”）。',
    },
    config_or_secret_unreadable: {
      severity: 'danger', badge: '配置不可读',
      title: '本地连接配置或密钥无法读取',
      detail: '本地连接配置文件或握手密钥缺失、损坏或无权访问。',
      advice: '请重启 AI 客户端以重建配置；DSH Desktop 用户可在“电脑操控”设置中关闭再开启“浏览器扩展”。',
    },
    access_denied_elevation: {
      severity: 'danger', badge: '连接被拒绝',
      title: '本地连接被拒绝',
      detail: '本地连接被拒绝。浏览器与客户端可能不在同一普通用户账号或权限下运行。',
      advice: '本地连接被拒绝。请确认浏览器和客户端使用同一普通用户账号。若已一致，请检查系统是否限制了本地连接。',
    },
    host_forbidden: {
      severity: 'danger', badge: '连接配置不匹配',
      title: '扩展本地连接配置不匹配或被浏览器拒绝',
      detail: '浏览器校验扩展本地连接配置中的扩展 ID 或允许来源未通过，因此拒绝建立本地连接。',
      advice: '请重启 AI 客户端以刷新本地连接配置；DSH Desktop 用户可在“电脑操控”设置中重新开启“浏览器扩展”或运行 /wincu doctor。',
    },
    handshake_auth_failed: {
      severity: 'danger', badge: '校验未通过',
      title: '本地连接校验未通过或超时',
      detail: '扩展与客户端的本地连接身份校验未通过或响应超时，连接已被拒绝。',
      advice: '请重启 AI 客户端刷新连接密钥；若持续出现，请重新加载扩展。',
    },
    pipe_conflict_or_failover: {
      severity: 'warn', badge: '连接切换中',
      title: '另一个会话正在使用连接，或正在切换主连接',
      detail: '当前有多个客户端实例共用此连接，或主连接退出后正在自动切换。',
      advice: '请稍候几秒等待自动恢复；若长时间未恢复，请关闭多余的客户端窗口。',
    },
    runtime_io_disconnected: {
      severity: 'warn', badge: '连接已断开',
      title: '本地连接已断开',
      detail: '与客户端的本地连接意外断开，扩展会自动重试连接。',
      advice: '请检查 AI 客户端是否仍在运行，必要时重启客户端或重新打开浏览器操控开关。',
    },
  },
  en: {
    connected: {
      severity: 'ok', badge: 'Connected',
      title: 'Extension connection is healthy',
      detail: 'The local connection and verification are active.',
      advice: 'No action needed. Inspect active or borrowed tabs in Live Tasks.',
    },
    user_canceled_lock: {
      severity: 'danger', badge: 'Connection locked',
      title: 'Connection locked after debugging Cancel',
      detail: 'You clicked Cancel on the browser debugging bar. Task permissions were revoked and silent reconnect is paused.',
      advice: 'Click “Unlock connection” in Live Tasks or the toolbar popup when ready.',
    },
    paused_by_user: {
      severity: 'warn', badge: 'Paused',
      title: 'Browser control switch is off',
      detail: 'You turned off “Let AI clients control this browser” in this browser profile.',
      advice: 'Open the toolbar popup and turn on “Let AI clients control this browser”.',
    },
    native_host_missing: {
      severity: 'danger', badge: 'Connection missing',
      title: 'Local extension connection not configured',
      detail: 'The browser could not find the local extension connection configuration for this profile.',
      advice: 'Start your configured AI client, or in DSH Desktop turn on “Browser extension” in Computer Use settings.',
    },
    waiting_for_dsh: {
      severity: 'info', badge: 'Waiting for connection',
      title: 'Local connection ready, waiting for client',
      detail: 'The extension started the local connection and is waiting for an AI client.',
      advice: 'Make sure your AI client is running (in DSH Desktop, confirm “Browser extension” is on in Computer Use settings).',
    },
    config_or_secret_unreadable: {
      severity: 'danger', badge: 'Config unreadable',
      title: 'Local connection config or secret unreadable',
      detail: 'The local connection config or handshake secret file is missing or unreadable.',
      advice: 'Restart your AI client to regenerate files, or in DSH Desktop toggle “Browser extension” off and on in Computer Use settings.',
    },
    access_denied_elevation: {
      severity: 'danger', badge: 'Connection denied',
      title: 'Local connection denied',
      detail: 'Local connection denied. The browser and client may be running under different user accounts or permission levels.',
      advice: 'Local connection denied. Check that the browser and client use the same standard user account. If they do, check whether system policy blocks local connections.',
    },
    host_forbidden: {
      severity: 'danger', badge: 'Config mismatch',
      title: 'Local extension connection config mismatch or blocked',
      detail: 'The browser blocked the local extension connection because the extension ID or allowed origins in the connection config did not match.',
      advice: 'Restart your AI client to refresh the local connection config, or in DSH Desktop re-enable “Browser extension” in Computer Use settings or run /wincu doctor.',
    },
    handshake_auth_failed: {
      severity: 'danger', badge: 'Verification failed',
      title: 'Local connection verification failed or timed out',
      detail: 'Local connection verification failed or timed out, so the connection was closed.',
      advice: 'Restart your AI client to refresh credentials, then reload the extension if needed.',
    },
    pipe_conflict_or_failover: {
      severity: 'warn', badge: 'Switching connection',
      title: 'Connection held by another session or switching',
      detail: 'Another client session is using this connection, or the main connection is switching automatically.',
      advice: 'Wait a few seconds for automatic recovery, or close extra client windows.',
    },
    runtime_io_disconnected: {
      severity: 'warn', badge: 'Disconnected',
      title: 'Local connection dropped',
      detail: 'The local connection to the client dropped unexpectedly. The extension will retry automatically.',
      advice: 'Check that your AI client is still running, or toggle the browser control switch.',
    },
  },
};

export function classifyHostDiagnostics(status, lang = 'zh') {
  const locale = lang === 'en' ? 'en' : 'zh';
  const cat = DIAG_CATALOG[locale];
  const diag = status?.hostDiag && typeof status.hostDiag === 'object' ? status.hostDiag : null;
  const reason = diag?.reason || '';
  const errorText = String(status?.error || '');

  let category = 'runtime_io_disconnected';
  if (status?.userCanceledLock === true) {
    category = 'user_canceled_lock';
  } else if (status?.allowed === false || status?.state === 'paused') {
    category = 'paused_by_user';
  } else if (status?.state === 'connected' || status?.state === 'working') {
    category = 'connected';
  } else if (reason === 'native_host_missing' || /not found/i.test(errorText)) {
    category = 'native_host_missing';
  } else if (['host_forbidden', 'wrong_manifest', 'manifest_mismatch', 'invalid_manifest'].includes(reason) || /forbidden/i.test(errorText)) {
    category = 'host_forbidden';
  } else if (reason === 'config_unreadable' || reason === 'secret_unreadable') {
    category = 'config_or_secret_unreadable';
  } else if (['challenge_invalid', 'auth_denied', 'server_auth_failed', 'extension_hello_timeout', 'hello_timeout'].includes(reason)) {
    category = 'handshake_auth_failed';
  } else if (reason === 'EXTENSION_PIPE_HELD_BY_OTHER_SESSION' || reason === 'EXTENSION_BROKER_FAILOVER') {
    category = 'pipe_conflict_or_failover';
  } else if (reason === 'access_denied' || diag?.errorCode === 'EACCES' || diag?.errorCode === 'EPERM' || diag?.win32Error === 5) {
    category = 'access_denied_elevation';
  } else if (reason === 'waiting_for_dsh' || status?.state === 'waiting') {
    category = 'waiting_for_dsh';
  } else {
    category = 'runtime_io_disconnected';
  }

  return {
    category,
    ...cat[category],
    connectionDenied: category === 'access_denied_elevation' && diag?.stage === 'connect'
      && !status?.recording && (status?.state === 'off' || status?.state === 'waiting'),
    fields: {
      state: status?.state || 'off',
      stage: diag?.stage || '-',
      reason: reason || '-',
      errorCode: diag?.errorCode || '-',
      win32Error: Number.isInteger(diag?.win32Error) ? diag.win32Error : null,
      elevated: typeof diag?.elevated === 'boolean' ? diag.elevated : null,
    },
  };
}

function formatExpiry(ts, lang) {
  if (!Number.isFinite(ts)) return '';
  try {
    return new Date(ts).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US', {
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    });
  } catch { return ''; }
}

function formatRemaining(deadline, lang) {
  const sec = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return lang === 'zh' ? `${min} 分 ${String(rem).padStart(2, '0')} 秒` : `${min}m ${String(rem).padStart(2, '0')}s`;
}

// Parse Raycast-style command palette prefixes:
// '>' (or default no prefix) = operations, '#' = tabs, '@' = workflows & recipes.
export function parseCommandQuery(rawValue) {
  const trimmed = String(rawValue ?? '').trimStart();
  if (!trimmed) return { mode: 'commands', prefix: '', query: '' };
  const lead = trimmed[0];
  if (lead === '>' || lead === '＞') {
    return { mode: 'commands', prefix: '>', query: trimmed.slice(1).trim() };
  }
  if (lead === '#' || lead === '＃') {
    return { mode: 'tabs', prefix: '#', query: trimmed.slice(1).trim() };
  }
  if (lead === '@' || lead === '＠') {
    return { mode: 'workflows', prefix: '@', query: trimmed.slice(1).trim() };
  }
  return { mode: 'commands', prefix: '', query: trimmed.trim() };
}

function wordSubsequenceScore(token, word) {
  if (!token || !word || token.length < 2 || token.length > word.length) return 0;
  let ti = 0;
  let firstMatch = -1;
  let lastMatch = -1;
  let consecutive = 0;
  let prevIdx = -2;
  for (let hi = 0; hi < word.length && ti < token.length; hi++) {
    if (word[hi] === token[ti]) {
      if (firstMatch < 0) firstMatch = hi;
      if (hi === prevIdx + 1) consecutive++;
      prevIdx = hi;
      lastMatch = hi;
      ti++;
    }
  }
  if (ti < token.length) return 0;
  const span = Math.max(1, lastMatch - firstMatch + 1);
  // Reject overly sparse cross-word noise while keeping CJK & acronym fuzzy hits crisp.
  const maxSpan = /^[a-z0-9_-]+$/.test(token) ? Math.max(token.length * 2 + 2, 6) : Math.max(token.length * 4, 12);
  if (span > maxSpan) return 0;
  const density = token.length / span;
  return Math.round(18 + density * 12 + consecutive * 3);
}

function subsequenceScore(token, haystack) {
  if (!token || !haystack || token.length < 2) return 0;
  let best = 0;
  for (const seg of haystack.split(/\s+/)) {
    const score = wordSubsequenceScore(token, seg);
    if (score > best) best = score;
  }
  return best;
}

// Bilingual fuzzy scorer supporting multi-token AND matching across primary, secondary, and keyword fields.
export function scoreFuzzyMatch(rawQuery, fields) {
  const normalized = String(rawQuery ?? '').trim().toLowerCase();
  if (!normalized) return { matched: true, score: 1 };
  const tokens = normalized.split(/\s+/).filter(Boolean);
  if (!tokens.length) return { matched: true, score: 1 };

  const weightedFields = Array.isArray(fields)
    ? fields.map((text, idx) => ({ text: String(text ?? '').toLowerCase(), weight: idx === 0 ? 3 : idx === 1 ? 2 : 1 }))
    : [
        { text: String(fields?.primary ?? '').toLowerCase(), weight: 3 },
        { text: String(fields?.secondary ?? '').toLowerCase(), weight: 2 },
        { text: String(fields?.keywords ?? '').toLowerCase(), weight: 1 },
      ];

  let total = 0;
  for (const token of tokens) {
    let best = 0;
    for (const f of weightedFields) {
      if (!f.text) continue;
      let fieldScore = 0;
      if (f.text === token) {
        fieldScore = 130 * f.weight;
      } else if (f.text.startsWith(token)) {
        fieldScore = 100 * f.weight;
      } else {
        const idx = f.text.indexOf(token);
        if (idx >= 0) {
          fieldScore = Math.max(40, 75 - Math.min(35, idx)) * f.weight;
        } else {
          const sub = subsequenceScore(token, f.text);
          if (sub > 0) fieldScore = sub * f.weight;
        }
      }
      if (fieldScore > best) best = fieldScore;
    }
    if (best === 0) return { matched: false, score: 0 };
    total += best;
  }
  return { matched: true, score: total };
}

function sanitizeTabDisplayUrl(rawUrl, fallbackOrigin = '') {
  if (typeof rawUrl === 'string' && rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
        return (parsed.origin + path).slice(0, 120);
      }
      return (parsed.protocol + '//' + (parsed.host || parsed.pathname || '')).slice(0, 80);
    } catch { }
  }
  return fallbackOrigin || '';
}

function isEditableElement(el) {
  if (!el) return false;
  const tag = String(el.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable === true || el.getAttribute?.('contenteditable') === 'true') return true;
  return false;
}

function installReview(copy, windowId, onPendingChange) {
  const get = id => document.getElementById(id);
  const box = get('review'), choices = get('choices'), share = get('share'), preview = get('preview'), status = get('review-state');
  const send = (type, extra = {}) => chrome.runtime.sendMessage({ type: 'library-review-' + type, ...extra });
  let pending, token, timer, refreshSequence = 0, actionSequence = 0;
  get('request-heading').textContent = copy.request;
  get('request-disclosure').textContent = copy.disclosure;
  get('decline').textContent = copy.decline;
  preview.textContent = copy.preview;
  share.textContent = copy.share;
  function clearPreview() {
    actionSequence++; token = undefined; choices.replaceChildren(); status.textContent = '';
    share.hidden = share.disabled = true; preview.disabled = false;
  }
  async function refresh() {
    const run = ++refreshSequence;
    const next = await send('status').catch(() => null);
    if (run !== refreshSequence) return;
    if (next?.status === 'pending' && next.requestId === pending?.requestId && next.expiresAt > Date.now()) return;
    const wasPending = Boolean(pending);
    clearTimeout(timer); clearPreview();
    pending = next?.status === 'pending' && next.expiresAt > Date.now() ? next : null;
    box.hidden = !pending;
    get('privacy').textContent = pending ? copy.localNotice : copy.privacy;
    onPendingChange?.(Boolean(pending));
    if (!pending) {
      if (wasPending && !get('review-result').textContent) get('review-result').textContent = copy.expired;
      return;
    }
    get('review-result').textContent = '';
    get('request-details').textContent = copy[pending.source] + ' · ' + pending.query;
    timer = setTimeout(() => void refresh(), Math.max(1, pending.expiresAt - Date.now() + 5));
  }
  function selected() { return [...choices.querySelectorAll('input:checked')].map(input => Number(input.value)); }
  function choice(item, index) {
    const row = document.createElement('li'), label = document.createElement('label'), input = document.createElement('input');
    const text = document.createElement('span'), detail = document.createElement('small');
    input.type = 'checkbox'; input.value = String(index);
    text.dir = 'auto'; text.textContent = item.title || item.filename;
    detail.textContent = item.url || copy[item.state] || copy.unknown;
    text.append(detail); label.append(input, text); row.append(label); return row;
  }
  choices.addEventListener('change', () => {
    const count = selected().length;
    share.disabled = count === 0;
    for (const entry of choices.querySelectorAll('input')) entry.disabled = !entry.checked && count >= 10;
  });
  preview.addEventListener('click', async event => {
    if (!event.isTrusted || !pending || preview.disabled) return;
    const { source, query, requestId } = pending;
    clearPreview(); const count = actionSequence; preview.disabled = true; status.textContent = copy.working;
    try {
      const result = await findPages(chrome, source, query, windowId);
      if (count !== actionSequence) return;
      if (!result.items) { status.textContent = copy[result.state] || copy.failed; return; }
      const shown = await send('preview', { requestId, items: forReview(source, result.items, query) });
      if (count !== actionSequence) return;
      if (shown?.status !== 'preview') { await refresh(); return; }
      token = shown.token;
      choices.replaceChildren(...shown.items.map(choice));
      status.textContent = shown.items.length ? copy.choose : copy.noMatches;
      share.hidden = shown.items.length === 0;
    } catch { if (count === actionSequence) status.textContent = copy.failed; }
    finally { if (count === actionSequence) preview.disabled = false; }
  });
  async function finish(mode) {
    if (!pending) return;
    const requestId = pending.requestId;
    const indices = selected();
    if (mode === 'share' && (!token || !indices.length || indices.length > 10)) return;
    try {
      if (await normalWindow(chrome) !== windowId || pending?.requestId !== requestId) return;
      const answer = await send(mode, { requestId, ...(mode === 'share' ? { token, indices } : {}) });
      get('review-result').textContent = answer?.status === 'ready' ? copy.shared : answer?.status === 'declined' ? copy.declined : copy.expired;
    } catch { get('review-result').textContent = copy.failed; }
    await refresh();
  }
  share.addEventListener('click', event => { if (event.isTrusted && !share.disabled) void finish('share'); });
  get('decline').addEventListener('click', event => { if (event.isTrusted) void finish('decline'); });
  chrome.runtime.onMessage.addListener(message => { if (message?.type === 'library-state-changed') void refresh(); });
  chrome.permissions.onRemoved.addListener(change => { if (pending && change.permissions?.includes(pending.source)) clearPreview(); });
  void refresh();
}

export function createCompanionController({ api, doc, win, lang = 'zh', windowId = null }) {
  const copy = messages[lang === 'en' ? 'en' : 'zh'];
  const byId = id => doc.getElementById(id);
  const send = msg => api.runtime.sendMessage(msg);
  // Firefox omits recording and replay. Keep keyboard navigation, direct
  // selection, command search and permission diagnostics aligned with its UI.
  const tabOrder = ['live', 'workflows', 'library', 'settings']
    .filter(key => !byId('tab-btn-' + key)?.hidden);
  const workflowsEnabled = tabOrder.includes('workflows');
  const panelPermissions = ['downloads', 'contextMenus', 'notifications']
    .filter(key => !doc.querySelector(`input[data-opt-perm="${key}"]`)?.disabled);
  const tMsg = (i18nKey, fallback, args) => {
    if (typeof api?.i18n?.getMessage === 'function') {
      try {
        const res = args === undefined ? api.i18n.getMessage(i18nKey) : api.i18n.getMessage(i18nKey, args);
        if (typeof res === 'string' && res.length > 0) return res;
      } catch { }
    }
    if (typeof fallback === 'function') {
      return Array.isArray(args) ? fallback(...args) : fallback(args);
    }
    return fallback;
  };

  let activeTab = 'live';
  let userSelectedTab = false;
  let latestStatus = null;
  let latestSingleTab = null;
  let latestRecordAccess = null;
  let circuitState = { tripped: false, consecutiveDenials: 0, sessionKey: 'default' };
  let optPermState = { downloads: false, contextMenus: false, notifications: false };
  let refreshTimer = null;
  let toastTimer = null;
  let changedDebounceTimer = null;
  let refreshSeq = 0;
  let handoffRenderSeq = 0;
  let handoffPending = null; // { op, handoffId, revision, inFlight, timer }
  let latestRecordingDraft = null; // { draftId, stepCount, savedAt }
  let reconnectBusy = false;
  let workflowAutoHintActive = false;
  let expiredRefreshTriggered = false;
  const HANDOFF_ACTION_BTN_IDS = ['handoff-btn-complete', 'handoff-btn-confirm', 'handoff-btn-takeover', 'handoff-btn-stop'];
  const HANDOFF_PENDING_TIMEOUT_MS = 5000;
  const pendingBorrowSelections = new Map(); // requestId -> Map<tabId, boolean>
  let lastPendingBorrowsSig = '';
  let lastBorrowedTabsSig = '';
  let lastContextInboxSig = '';
  let lastDownloadsSig = '';
  let lastTrustedOriginsSig = '';
  let lastDiagnosticsLayersSig = '';
  let lastWebMcpSig = '';

  // Command Palette state
  let paletteOpen = false;
  let paletteMode = 'commands';
  let paletteItems = [];
  let paletteSelectedIndex = 0;
  let cachedQueriedTabs = [];
  let previousFocusEl = null;
  let tabQuerySeq = 0;
  let paletteImeComposing = false;
  let paletteLastCompositionEndAt = 0;
  const isMacPlatform = /Mac|iPhone|iPad/i.test(String(win?.navigator?.platform || win?.navigator?.userAgent || ''));

  const HANDOFF_STATE_LABELS = {
    zh: {
      awaiting_confirmation: '等待二次确认',
      confirm_class_b: '等待二次确认',
      paused: '已暂停等待接管',
      takeover: '人工接管中',
      completed: '已完成交接',
      stopped: '已停止任务',
      idle: '空闲',
    },
    en: {
      awaiting_confirmation: 'Awaiting confirmation',
      confirm_class_b: 'Awaiting confirmation',
      paused: 'Paused for takeover',
      takeover: 'Human takeover active',
      completed: 'Handoff completed',
      stopped: 'Task stopped',
      idle: 'Idle',
    },
  };

  const UI_ERROR_LABELS = {
    zh: {
      UNTRUSTED_SENDER: '请在浏览器侧边栏中执行此操作。',
      INVALID_SCHEMA: '请求参数无效，请刷新面板后重试。',
      POLICY_UNAVAILABLE: '权限策略模块暂不可用，请稍后重试。',
      STALE_REVISION: '状态已更新，面板已自动同步最新内容。',
      USER_CANCELED_LOCKED: '连接已锁定，请先解除连接锁定。',
      PRIVACY_CURTAIN_ACTIVE: '隐私幕布已开启，自动操作已暂停。',
      TAB_DEBUGGER_OCCUPIED: '该标签页已开启开发者工具，请关闭 DevTools 后重试。',
      BROWSER_CONTROL_PAUSED: '浏览器操控开关已关闭，请先开启后再开始录制。',
      INELIGIBLE_TAB: '请先切换到普通 http(s) 网页标签页再开始示范录制。',
      WORKFLOW_RECORDING_ALREADY_ACTIVE: '已有标签页正在录制中，请先停止当前录制。',
      NO_TARGET_FOUND: '未能定位当前标签页目标，请刷新页面后重试。',
      DSH_DISCONNECTED: '尚未连接到客户端，请先重连后再重试。',
      host_disconnected: '与客户端的连接已断开，未能送达操作指令，请先重连。',
      TAB_WINDOW_MISMATCH: '目标标签页不属于当前侧边栏所在窗口，请切回对应窗口重试。',
    },
    en: {
      UNTRUSTED_SENDER: 'Open this panel in the browser side panel to perform this action.',
      INVALID_SCHEMA: 'Invalid request payload — refresh the panel and try again.',
      POLICY_UNAVAILABLE: 'Access policy service is unavailable right now.',
      STALE_REVISION: 'State changed — synced with the latest update.',
      USER_CANCELED_LOCKED: 'Connection is locked — unlock it first.',
      PRIVACY_CURTAIN_ACTIVE: 'Privacy curtain is on while you take over.',
      TAB_DEBUGGER_OCCUPIED: 'DevTools is already open on this tab — close it and retry.',
      BROWSER_CONTROL_PAUSED: 'Browser control is off — turn it on first.',
      INELIGIBLE_TAB: 'Switch to a regular http(s) web page to start demo recording.',
      WORKFLOW_RECORDING_ALREADY_ACTIVE: 'Another tab is already recording — stop it first.',
      NO_TARGET_FOUND: 'Could not connect to the active tab — reload the page and retry.',
      DSH_DISCONNECTED: 'Client is not connected — reconnect first and try again.',
      host_disconnected: 'Disconnected from the client — action was not sent. Reconnect first.',
      TAB_WINDOW_MISMATCH: 'Target tab belongs to another browser window.',
    },
  };

  function humanizeHandoffReason(rawReason) {
    const raw = String(rawReason || '').trim();
    if (!raw) return '';
    if (copy.handoffReasonMap[raw]) return copy.handoffReasonMap[raw];
    const upper = raw.toUpperCase();
    if (copy.handoffReasonMap[upper]) return copy.handoffReasonMap[upper];
    if (upper.startsWith('HIGH_RISK_')) {
      return lang === 'zh'
        ? '涉及高风险操作，请核对页面上下文后决定是否放行。'
        : 'High-risk action — review page context before deciding.';
    }
    return raw;
  }

  function formatHandoffStateLabel(rawState) {
    const key = String(rawState || 'paused').trim();
    const map = HANDOFF_STATE_LABELS[lang === 'en' ? 'en' : 'zh'];
    return map[key] || key;
  }

  function formatUiError(rawError, fallback = copy.failed) {
    const key = String(rawError || '').trim();
    if (!key) return fallback;
    const map = UI_ERROR_LABELS[lang === 'en' ? 'en' : 'zh'];
    if (map[key]) return map[key];
    if (/^[A-Z][A-Z0-9_]{3,}$/.test(key)) return fallback;
    return key;
  }

  function showActionToast(text, durationMs = 3600) {
    const toast = byId('cmd-action-toast');
    if (!toast || !text) return;
    toast.textContent = text;
    toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    if (typeof setTimeout === 'function') {
      toastTimer = setTimeout(() => {
        toast.hidden = true;
        toastTimer = null;
      }, Math.max(1500, Number(durationMs) || 3600));
    }
  }

  function setStaticCopy() {
    doc.title = copy.companionTitle;
    if (byId('heading')) byId('heading').textContent = copy.companionTitle;
    byId('companion-tabs')?.setAttribute('aria-label', copy.tabListLabel);
    byId('tab-label-live').textContent = copy.tabLive;
    byId('tab-label-workflows').textContent = copy.tabWorkflows;
    byId('tab-label-library').textContent = copy.tabLibrary;
    byId('tab-label-settings').textContent = copy.tabSettings;

    // Tab 1 copy
    byId('live-cancel-lock-title').textContent = copy.cancelLockTitle;
    byId('live-cancel-lock-body').textContent = copy.cancelLockBody;
    byId('live-resume-cancel').textContent = copy.resumeCancelBtn;
    byId('live-curtain-banner').textContent = copy.curtainBanner;
    if (byId('diverged-btn-focus')) byId('diverged-btn-focus').textContent = tMsg('live_diverged_btn_focus', copy.divergedBtnFocus);
    if (byId('diverged-btn-pause')) byId('diverged-btn-pause').textContent = tMsg('live_diverged_btn_pause', copy.divergedBtnPause);
    byId('live-task-heading').textContent = copy.liveTaskHeading;
    if (byId('live-reconnect-btn')) byId('live-reconnect-btn').textContent = tMsg('diag_reconnect_now', copy.diagReconnectBtn);
    byId('live-stop-task').textContent = copy.liveStopTask;
    byId('live-refresh-btn').textContent = copy.liveRefresh;
    byId('live-handoff-heading').textContent = copy.handoffHeading;
    byId('live-handoff-idle').textContent = copy.handoffIdle;
    byId('handoff-label-where').textContent = copy.handoffWhere;
    byId('handoff-label-action').textContent = copy.handoffAction;
    byId('handoff-label-result').textContent = copy.handoffResult;
    byId('handoff-btn-focus').textContent = copy.handoffBtnFocus;
    byId('handoff-btn-complete').textContent = copy.handoffBtnComplete;
    byId('handoff-btn-confirm').textContent = copy.handoffBtnConfirm;
    byId('handoff-btn-takeover').textContent = copy.handoffBtnTakeover;
    byId('handoff-btn-stop').textContent = copy.handoffBtnStop;
    byId('live-single-tab-heading').textContent = copy.singleTabHeading;
    byId('live-single-tab-allow').textContent = copy.singleTabAllow;
    byId('live-borrow-pending-heading').textContent = copy.borrowPendingHeading;
    byId('live-borrow-pending-note').textContent = copy.borrowPendingNote;
    byId('live-borrowed-heading').textContent = copy.borrowedHeading;
    byId('live-borrowed-note').textContent = copy.borrowedNote;
    byId('live-borrowed-empty').textContent = copy.borrowedEmpty;
    byId('live-return-all').textContent = copy.borrowedReturnAll;
    byId('live-context-heading').textContent = copy.contextHeading;
    if (byId('live-context-enable-perm')) byId('live-context-enable-perm').textContent = tMsg('context_perm_enable_btn', copy.contextPermEnableBtn);
    byId('live-context-untrusted-note').textContent = copy.contextUntrustedNote;
    byId('live-context-empty').textContent = copy.contextEmpty;
    byId('live-downloads-heading').textContent = copy.downloadsHeading;

    // Tab 2 copy
    byId('workflow-heading').textContent = copy.workflowHeading;
    byId('workflow-privacy-note').textContent = copy.workflowPrivacyNote;
    byId('workflow-consent-title').textContent = copy.workflowConsentTitle;
    byId('workflow-consent-allow').textContent = copy.workflowConsentAllow;
    byId('workflow-start-btn').textContent = copy.workflowStartBtn;
    byId('workflow-stop-btn').textContent = copy.workflowStopBtn;
    byId('workflow-live-title').textContent = copy.workflowLiveTitle;
    byId('workflow-label-origin').textContent = copy.workflowLabelOrigin;
    byId('workflow-label-id').textContent = copy.workflowLabelId;
    byId('workflow-label-remaining').textContent = copy.workflowLabelRemaining;
    byId('workflow-label-blocked').textContent = copy.workflowLabelBlocked;
    byId('workflow-sanitized-note').textContent = copy.workflowSanitizedNote;
    byId('workflow-workbench-heading').textContent = copy.workflowWorkbenchHeading;
    byId('workflow-workbench-note').textContent = copy.workflowWorkbenchNote;
    byId('workflow-copy-guide').textContent = copy.workflowCopyGuideBtn;
    const stepsEl = byId('workflow-workbench-steps');
    stepsEl.replaceChildren();
    for (const s of [copy.workflowStep1, copy.workflowStep2, copy.workflowStep3]) {
      const li = doc.createElement('li');
      li.textContent = s;
      stepsEl.append(li);
    }

    // Tab 4 copy
    byId('settings-policy-heading').textContent = copy.settingsPolicyHeading;
    byId('settings-policy-guard-note').textContent = copy.settingsPolicyGuardNote;
    for (const mode of ['strict', 'balanced', 'trusted_sites']) {
      byId('policy-title-' + mode).textContent = copy.policyTiers[mode][0];
      byId('policy-desc-' + mode).textContent = copy.policyTiers[mode][1];
    }
    byId('settings-circuit-reset').textContent = copy.circuitResetBtn;
    byId('settings-trusted-heading').textContent = copy.settingsTrustedHeading;
    byId('settings-trusted-note').textContent = copy.settingsTrustedNote;
    if (byId('trusted-origin-label')) byId('trusted-origin-label').textContent = tMsg('trusted_origin_label', copy.trustedOriginLabel);
    byId('trusted-origin-ttl')?.setAttribute('aria-label', tMsg('trusted_origin_ttl_label', copy.trustedOriginTtlLabel));
    byId('ttl-opt-24h').textContent = copy.ttl24h;
    byId('ttl-opt-7d').textContent = copy.ttl7d;
    byId('ttl-opt-30d').textContent = copy.ttl30d;
    byId('trusted-origin-add').textContent = copy.trustedAddBtn;
    byId('trusted-revoke-all').textContent = copy.trustedRevokeAllBtn;
    byId('trusted-origin-empty').textContent = copy.trustedEmpty;
    byId('settings-perms-heading').textContent = copy.settingsPermsHeading;
    for (const perm of panelPermissions) {
      const labelEl = byId('perm-label-' + perm);
      if (!labelEl) continue;
      const titleText = tMsg('settings_perm_' + perm, copy.permLabels[perm]);
      const noteText = copy.permNotes?.[perm] ? tMsg('settings_perm_' + perm + '_note', copy.permNotes[perm]) : '';
      if (noteText && typeof doc.createElement === 'function' && typeof labelEl.replaceChildren === 'function') {
        labelEl.className = 'list-row-main';
        const titleEl = doc.createElement('strong');
        titleEl.textContent = titleText;
        const noteEl = doc.createElement('small');
        noteEl.textContent = noteText;
        labelEl.replaceChildren(titleEl, noteEl);
      } else {
        labelEl.textContent = titleText;
      }
    }
    byId('settings-diag-heading').textContent = copy.settingsDiagHeading;
    if (byId('diag-reconnect-btn')) byId('diag-reconnect-btn').textContent = tMsg('diag_reconnect_now', copy.diagReconnectBtn);
    byId('diag-refresh-btn').textContent = copy.diagRefreshBtn;
    byId('diag-copy-btn').textContent = copy.diagCopyBtn;
    byId('diag-buffer-title').textContent = copy.diagBufferTitle;
    byId('settings-webmcp-heading').textContent = copy.webmcpHeading;
    byId('webmcp-status-pill').textContent = copy.webmcpBadgeReady;
    byId('settings-webmcp-note').textContent = copy.webmcpNote;

    // Command Palette copy
    const cmdTrigger = byId('cmd-palette-trigger');
    if (cmdTrigger) {
      cmdTrigger.setAttribute('title', tMsg('cmd_trigger_title', copy.cmdTriggerTitle));
      cmdTrigger.setAttribute('aria-label', tMsg('cmd_trigger_title', copy.cmdTriggerTitle));
    }
    if (byId('cmd-trigger-text')) byId('cmd-trigger-text').textContent = tMsg('cmd_trigger_label', copy.cmdTriggerLabel);
    if (byId('cmd-trigger-kbd')) byId('cmd-trigger-kbd').textContent = isMacPlatform ? '⌘K' : 'Ctrl+K';
    if (byId('cmd-palette-title')) byId('cmd-palette-title').textContent = tMsg('cmd_palette_title', copy.cmdPaletteTitle);
    const cmdInput = byId('cmd-palette-input');
    if (cmdInput) cmdInput.setAttribute('placeholder', workflowsEnabled
      ? tMsg('cmd_input_hint', copy.cmdInputHint)
      : (lang === 'zh' ? '搜索命令，输入 # 查找标签页' : 'Search commands or type # to find a tab'));
    const cmdClose = byId('cmd-palette-close');
    if (cmdClose) cmdClose.setAttribute('aria-label', tMsg('cmd_close_label', copy.cmdCloseLabel));
    if (byId('cmd-close-kbd')) byId('cmd-close-kbd').textContent = tMsg('cmd_kbd_esc', copy.cmdKbdEsc);
    byId('cmd-mode-chips')?.setAttribute('aria-label', tMsg('cmd_modes_label', copy.cmdModesLabel));
    if (byId('cmd-chip-commands')) byId('cmd-chip-commands').textContent = tMsg('cmd_mode_commands', copy.cmdModeCommands);
    if (byId('cmd-chip-tabs')) byId('cmd-chip-tabs').textContent = tMsg('cmd_mode_tabs', copy.cmdModeTabs);
    if (byId('cmd-chip-workflows')) byId('cmd-chip-workflows').textContent = tMsg('cmd_mode_workflows', copy.cmdModeWorkflows);
    if (byId('cmd-footer-nav')) byId('cmd-footer-nav').textContent = tMsg('cmd_footer_nav', copy.cmdFooterNav);
    if (byId('cmd-footer-run')) byId('cmd-footer-run').textContent = tMsg('cmd_footer_run', copy.cmdFooterRun);
    if (byId('cmd-footer-close')) byId('cmd-footer-close').textContent = tMsg('cmd_footer_close', copy.cmdFooterClose);
  }

  function selectTab(name, { focusButton = false, manual = false } = {}) {
    if (!tabOrder.includes(name)) return;
    activeTab = name;
    if (manual) userSelectedTab = true;
    for (const key of tabOrder) {
      const btn = byId('tab-btn-' + key);
      const panel = byId('panel-' + key);
      const selected = key === name;
      btn?.setAttribute('aria-selected', String(selected));
      if (btn) btn.tabIndex = selected ? 0 : -1;
      if (panel) panel.hidden = !selected;
      if (selected && focusButton) btn?.focus?.();
    }
  }

  function setLibraryBadge(hasPending) {
    const badge = byId('tab-badge-library');
    if (!badge) return;
    badge.textContent = hasPending ? '1' : '';
    badge.hidden = !hasPending;
    if (hasPending && !userSelectedTab && !latestStatus?.handoff?.active && !(latestStatus?.pendingBorrows?.length)) {
      selectTab('library');
    }
  }

  function connectedHostNamesOf(status) {
    if (!Array.isArray(status?.connectedHosts)) return [];
    const seen = new Set();
    const names = [];
    for (const h of status.connectedHosts) {
      const name = typeof h?.name === 'string' ? h.name.trim() : '';
      if (!name || seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      names.push(name);
    }
    return names;
  }

  function renderHeaderStatus(status, diag = classifyHostDiagnostics(status, lang)) {
    const pill = byId('live-status-pill');
    const label = byId('live-status-text');
    const hostNames = connectedHostNamesOf(status);
    let cls = 'state-wait';
    let text = copy.stateWaiting;
    if (status?.userCanceledLock) {
      cls = 'state-danger';
      text = copy.stateLocked;
    } else if (status?.recording) {
      cls = 'state-rec';
      text = copy.stateRecording;
    } else if (status?.state === 'working') {
      cls = 'state-work';
      text = hostNames.length === 1 ? `${copy.stateWorking} · ${hostNames[0]}` : copy.stateWorking;
    } else if (status?.state === 'connected') {
      cls = 'state-ok';
      text = hostNames.length === 1
        ? `${copy.stateConnected} · ${hostNames[0]}`
        : (hostNames.length > 1 ? `${copy.stateConnected} · ${hostNames.join(' + ')}` : copy.stateConnected);
    } else if (status?.state === 'paused') {
      cls = 'state-wait';
      text = copy.statePaused;
    } else if (diag.connectionDenied) {
      cls = 'state-danger';
      text = diag.badge;
    } else if (status?.state === 'off') {
      cls = 'state-warn';
      text = copy.stateOff;
    }
    pill.className = 'status-pill ' + cls;
    label.textContent = text;
    if (hostNames.length) pill.setAttribute('title', hostNames.join(', '));
    else if (typeof pill.removeAttribute === 'function') pill.removeAttribute('title');
  }

  async function resolveOriginForTab(tabId) {
    if (!Number.isInteger(tabId) || typeof api.tabs?.get !== 'function') return '';
    try {
      const tab = await api.tabs.get(tabId);
      const url = tab?.url || tab?.pendingUrl || '';
      const parsed = new URL(url);
      return (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? parsed.origin : '';
    } catch { return ''; }
  }

  function renderDivergedBanner(status) {
    const banner = byId('diverged-banner');
    const textEl = byId('diverged-banner-text');
    if (!banner || !textEl) return;
    const diverged = status?.activeTabDiverged;
    if (diverged && Number.isInteger(diverged.workingTabId) && diverged.workingTabId !== diverged.activeTabId) {
      const title = String(diverged.workingTitle || `Tab #${diverged.workingTabId}`);
      const activeSid = typeof status?.sessionIdentity?.hostSessionId === 'string'
        ? status.sessionIdentity.hostSessionId.trim()
        : '';
      const activeHost = activeSid && Array.isArray(status?.connectedHosts)
        ? status.connectedHosts.find(h => h?.hostSessionId === activeSid && typeof h.name === 'string')
        : null;
      const divergedHostName = activeHost && activeHost.id !== 'dsh'
        ? activeHost.name.trim()
        : '';
      textEl.textContent = divergedHostName
        ? tMsg('live_diverged_banner_text_host', copy.divergedBannerTextHost, [divergedHostName, title])
        : tMsg('live_diverged_banner_text', copy.divergedBannerText, [title]);
      banner.setAttribute('data-working-tab-id', String(diverged.workingTabId));
      banner.hidden = false;
      return;
    }
    banner.hidden = true;
    textEl.textContent = '';
    if (typeof banner.removeAttribute === 'function') banner.removeAttribute('data-working-tab-id');
  }

  function renderHandoffCheckedCheckboxes(cardInfo, handoff, pendingConfirmation) {
    const alertBox = byId('handoff-checked-alert');
    const summaryEl = byId('handoff-checked-summary');
    const listEl = byId('handoff-checked-list');
    if (!alertBox || !summaryEl || !listEl) return;
    listEl.replaceChildren();
    summaryEl.textContent = '';
    if (cardInfo.kind !== 'class_b') {
      alertBox.hidden = true;
      return;
    }
    const rawItems = Array.isArray(handoff?.checkedCheckboxes) && handoff.checkedCheckboxes.length
      ? handoff.checkedCheckboxes
      : (Array.isArray(pendingConfirmation?.checkedCheckboxes) ? pendingConfirmation.checkedCheckboxes : []);
    const items = rawItems.filter(item => item && typeof item.label === 'string' && item.label.trim()).slice(0, 5);
    if (!items.length) {
      alertBox.hidden = true;
      return;
    }
    const formatted = items.map(item => `[${item.label.trim()}]`).join(' ');
    summaryEl.textContent = tMsg('handoff_checked_warning_summary', copy.handoffCheckedWarning, [formatted]);
    for (const item of items) {
      const chip = doc.createElement('span');
      const tags = Array.isArray(item.riskTags) ? item.riskTags.filter(Boolean) : [];
      const isRisk = item.isDarkPattern === true || tags.length > 0;
      chip.className = isRisk ? 'checked-chip checked-chip-risk' : 'checked-chip';
      if (tags.length) chip.setAttribute('data-risk-tags', tags.join(','));
      const localizedTags = tags
        .map(tag => tMsg('handoff_risk_tag_' + tag, copy.handoffRiskTags?.[tag] || tag))
        .filter(Boolean);
      const labelText = `[${item.label.trim()}]`;
      chip.textContent = localizedTags.length ? `${labelText} · ${localizedTags.join('/')}` : labelText;
      listEl.append(chip);
    }
    alertBox.hidden = false;
  }

  function resolveHandoffFocusTabId(handoff, status = latestStatus) {
    if (Number.isInteger(handoff?.tabId) && handoff.tabId > 0) return handoff.tabId;
    if (Number.isInteger(status?.activeTabDiverged?.workingTabId) && status.activeTabDiverged.workingTabId > 0) {
      return status.activeTabDiverged.workingTabId;
    }
    if (Array.isArray(status?.tabs) && Number.isInteger(status.tabs[0]) && status.tabs[0] > 0) {
      return status.tabs[0];
    }
    return null;
  }

  function isStaleRevisionResult(res) {
    if (!res || typeof res !== 'object' || res.ok === true) return false;
    const code = String(res.error || res.code || '');
    return code === 'STALE_REVISION' || /STALE_REVISION/i.test(code);
  }

  function isStaleRevisionError(err) {
    const code = String(err?.code || err?.message || err || '');
    return /STALE_REVISION/i.test(code);
  }

  function applyHandoffPendingDom() {
    const bodyEl = byId('live-handoff-body');
    const resultEl = byId('handoff-result');
    const isPending = Boolean(handoffPending);
    for (const btnId of HANDOFF_ACTION_BTN_IDS) {
      const el = byId(btnId);
      if (el) el.disabled = isPending;
    }
    if (bodyEl) {
      if (isPending) {
        bodyEl.setAttribute('data-handoff-pending', String(handoffPending.op || 'pending'));
        bodyEl.setAttribute('aria-busy', 'true');
      } else {
        bodyEl.removeAttribute?.('data-handoff-pending');
        bodyEl.removeAttribute?.('aria-busy');
      }
    }
    if (isPending && resultEl) {
      resultEl.textContent = tMsg('handoff_action_pending', copy.handoffActionPending);
    }
  }

  function clearHandoffPending() {
    if (handoffPending?.timer) {
      clearTimeout(handoffPending.timer);
    }
    handoffPending = null;
    applyHandoffPendingDom();
    const resultEl = byId('handoff-result');
    const pendingCopy = tMsg('handoff_action_pending', copy.handoffActionPending);
    if (resultEl && resultEl.textContent === pendingCopy) {
      resultEl.textContent = '';
    }
  }

  function setHandoffPending(op, handoff) {
    if (handoffPending?.timer) clearTimeout(handoffPending.timer);
    let timer = null;
    if (typeof setTimeout === 'function') {
      timer = setTimeout(() => {
        if (!handoffPending) return;
        clearHandoffPending();
        void refresh();
      }, HANDOFF_PENDING_TIMEOUT_MS);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }
    handoffPending = {
      op: String(op || ''),
      handoffId: typeof handoff?.handoffId === 'string' ? handoff.handoffId : '',
      revision: Number.isInteger(handoff?.revision) ? handoff.revision : null,
      inFlight: true,
      timer,
    };
    applyHandoffPendingDom();
  }

  async function renderHandoff(handoff, pendingConfirmation = null) {
    const seq = ++handoffRenderSeq;
    const cardInfo = classifyHandoffCard(handoff);
    const idleEl = byId('live-handoff-idle');
    const bodyEl = byId('live-handoff-body');
    const riskBadge = byId('handoff-risk-badge');
    const curtainBanner = byId('live-curtain-banner');

    curtainBanner.hidden = !handoff?.privacyCurtain;
    if (cardInfo.kind === 'idle') {
      if (handoffPending) clearHandoffPending();
      idleEl.hidden = false;
      bodyEl.hidden = true;
      riskBadge.hidden = true;
      if (byId('handoff-result')) byId('handoff-result').textContent = '';
      renderHandoffCheckedCheckboxes(cardInfo, handoff, pendingConfirmation);
      return;
    }

    if (handoffPending) {
      const nextId = typeof handoff?.handoffId === 'string' ? handoff.handoffId : '';
      const nextRev = Number.isInteger(handoff?.revision) ? handoff.revision : null;
      if (nextId !== handoffPending.handoffId || nextRev !== handoffPending.revision) {
        clearHandoffPending();
      }
    }

    idleEl.hidden = true;
    bodyEl.hidden = false;
    riskBadge.hidden = false;
    riskBadge.className = cardInfo.kind === 'class_a' || cardInfo.kind === 'class_b'
      ? 'pill pill-danger' : 'pill pill-warn';
    riskBadge.textContent = cardInfo.kind === 'class_a'
      ? copy.handoffRiskClassA
      : cardInfo.kind === 'class_b' ? copy.handoffRiskClassB : copy.handoffRiskManual;

    const focusTabId = resolveHandoffFocusTabId(handoff, latestStatus);
    const liveOrigin = handoff.origin || await resolveOriginForTab(focusTabId ?? handoff.tabId);
    if (seq !== handoffRenderSeq) return;
    byId('handoff-where').textContent = liveOrigin || copy.handoffOriginUnknown;

    const reasonText = humanizeHandoffReason(handoff.reason);
    const whatParts = [reasonText, handoff.summary || ''].filter(Boolean);
    byId('handoff-what').textContent = whatParts.join(' — ') || copy.handoffRiskManual;
    if (handoffPending) {
      applyHandoffPendingDom();
    } else {
      byId('handoff-result').textContent = formatHandoffStateLabel(handoff.state || 'paused');
      applyHandoffPendingDom();
    }
    renderHandoffCheckedCheckboxes(cardInfo, handoff, pendingConfirmation);

    byId('handoff-btn-focus').hidden = !Number.isInteger(focusTabId) && !(typeof handoff?.targetId === 'string' && handoff.targetId);
    byId('handoff-btn-complete').hidden = !cardInfo.showComplete;
    byId('handoff-btn-confirm').hidden = !cardInfo.showConfirmOnce;
    byId('handoff-btn-takeover').hidden = !cardInfo.showTakeover;
  }

  function renderPendingBorrows(pendingBorrows) {
    const card = byId('live-borrow-pending-card');
    const container = byId('live-borrow-pending-list');
    if (!Array.isArray(pendingBorrows) || !pendingBorrows.length) {
      pendingBorrowSelections.clear();
      lastPendingBorrowsSig = '';
      container.replaceChildren();
      card.hidden = true;
      return;
    }
    const sig = JSON.stringify(pendingBorrows.map(req => [
      req.requestId,
      req.taskId || 'default',
      (req.items ?? []).map(item => [item.tabId, item.title || '', item.origin || '', item.access || '']),
    ]));
    if (sig === lastPendingBorrowsSig && container.children.length > 0) {
      card.hidden = false;
      return;
    }
    lastPendingBorrowsSig = sig;
    const activeRequestIds = new Set(pendingBorrows.map(req => req.requestId));
    for (const reqId of [...pendingBorrowSelections.keys()]) {
      if (!activeRequestIds.has(reqId)) pendingBorrowSelections.delete(reqId);
    }

    container.replaceChildren();
    card.hidden = false;
    for (const req of pendingBorrows) {
      let selMap = pendingBorrowSelections.get(req.requestId);
      if (!selMap) {
        selMap = new Map();
        pendingBorrowSelections.set(req.requestId, selMap);
      }
      const box = doc.createElement('div');
      box.className = 'sub-box';
      const head = doc.createElement('strong');
      head.textContent = copy.borrowTaskLabel(req.taskId || 'default');
      box.append(head);

      const list = doc.createElement('div');
      const checkboxes = [];
      for (const item of req.items ?? []) {
        const label = doc.createElement('label');
        label.className = 'borrow-item-label';
        const cb = doc.createElement('input');
        cb.type = 'checkbox';
        const prevChecked = selMap.has(item.tabId) ? selMap.get(item.tabId) : true;
        cb.checked = prevChecked;
        selMap.set(item.tabId, prevChecked);
        cb.value = String(item.tabId);
        checkboxes.push(cb);

        const info = doc.createElement('div');
        info.className = 'list-row-main';
        const titleEl = doc.createElement('strong');
        titleEl.textContent = item.title || item.origin;
        const originEl = doc.createElement('small');
        const bdi = doc.createElement('bdi');
        bdi.dir = 'ltr';
        bdi.textContent = item.origin;
        originEl.append(bdi);
        info.append(titleEl, originEl);

        const badge = doc.createElement('span');
        const isRw = item.access === 'read_write';
        badge.className = isRw ? 'pill pill-warn' : 'pill pill-accent';
        badge.textContent = isRw ? copy.accessReadWrite : copy.accessReadOnly;

        label.append(cb, info, badge);
        list.append(label);
      }
      box.append(list);

      const actions = doc.createElement('div');
      actions.className = 'btn-row';
      const approveBtn = doc.createElement('button');
      approveBtn.type = 'button';
      approveBtn.className = 'btn-primary';
      approveBtn.textContent = copy.borrowApproveBtn;
      const denyBtn = doc.createElement('button');
      denyBtn.type = 'button';
      denyBtn.className = 'btn-subtle';
      denyBtn.textContent = copy.borrowDenyBtn;

      const syncApproveDisabled = () => {
        for (const c of checkboxes) selMap.set(Number(c.value), Boolean(c.checked));
        approveBtn.disabled = !checkboxes.some(c => c.checked);
      };
      syncApproveDisabled();
      for (const cb of checkboxes) cb.addEventListener('change', syncApproveDisabled);

      approveBtn.addEventListener('click', async event => {
        if (event && event.isTrusted === false) return;
        const tabIds = checkboxes.filter(c => c.checked).map(c => Number(c.value));
        if (!tabIds.length) {
          byId('live-borrow-feedback').textContent = copy.borrowNeedSelection;
          return;
        }
        approveBtn.disabled = denyBtn.disabled = true;
        try {
          const res = await send({ type: 'tab-borrow-approve', requestId: req.requestId, tabIds });
          if (res?.ok) {
            pendingBorrowSelections.delete(req.requestId);
            lastPendingBorrowsSig = '';
          }
          const feedbackMsg = res?.ok
            ? copy.borrowApprovedMsg(res.approvedTabIds?.length ?? tabIds.length)
            : formatUiError(res?.error);
          byId('live-borrow-feedback').textContent = feedbackMsg;
          showActionToast(feedbackMsg);
        } finally {
          await refresh();
        }
      });

      denyBtn.addEventListener('click', async event => {
        if (event && event.isTrusted === false) return;
        approveBtn.disabled = denyBtn.disabled = true;
        try {
          const res = await send({ type: 'tab-borrow-deny', requestId: req.requestId });
          pendingBorrowSelections.delete(req.requestId);
          lastPendingBorrowsSig = '';
          if (res?.circuitBreaker) {
            circuitState = { ...res.circuitBreaker };
          }
          const tripped = Boolean(res?.circuitBreaker?.tripped);
          const feedbackMsg = tripped ? copy.borrowCircuitTripped : copy.borrowDeniedMsg;
          byId('live-borrow-feedback').textContent = feedbackMsg;
          showActionToast(feedbackMsg, tripped ? 6000 : 3600);
        } finally {
          await refresh();
        }
      });

      actions.append(approveBtn, denyBtn);
      box.append(actions);
      container.append(box);
    }
  }

  function renderBorrowedTabs(borrowedTabs) {
    const list = byId('live-borrowed-list');
    const empty = byId('live-borrowed-empty');
    const returnAll = byId('live-return-all');
    const items = Array.isArray(borrowedTabs) ? borrowedTabs : [];
    const now = Date.now();
    const sig = JSON.stringify(items.map(item => [
      item.tabId,
      item.origin || '',
      item.taskId || 'default',
      item.access || 'read_only',
      Math.max(1, Math.ceil(((item.expiresAt ?? now) - now) / 60000)),
    ]));
    empty.hidden = items.length > 0;
    returnAll.hidden = items.length === 0;
    if (sig === lastBorrowedTabsSig && (items.length === 0 || list.children.length > 0)) {
      return;
    }
    lastBorrowedTabsSig = sig;
    list.replaceChildren();

    for (const item of items) {
      const li = doc.createElement('li');
      li.className = 'list-row';
      const top = doc.createElement('div');
      top.className = 'list-row-top';

      const main = doc.createElement('div');
      main.className = 'list-row-main';
      const originWrap = doc.createElement('strong');
      const bdi = doc.createElement('bdi');
      bdi.dir = 'ltr';
      bdi.textContent = item.origin;
      originWrap.append(bdi);
      const meta = doc.createElement('small');
      const mins = Math.max(1, Math.ceil(((item.expiresAt ?? Date.now()) - Date.now()) / 60000));
      meta.textContent = `${copy.borrowTaskLabel(item.taskId || 'default')} · ${copy.leaseMinutesLeft(mins)}`;
      main.append(originWrap, meta);

      const badge = doc.createElement('span');
      const isRw = item.access === 'read_write';
      badge.className = isRw ? 'pill pill-warn' : 'pill pill-accent';
      badge.textContent = isRw ? copy.accessReadWrite : copy.accessReadOnly;

      const revokeBtn = doc.createElement('button');
      revokeBtn.type = 'button';
      revokeBtn.className = 'btn-subtle';
      revokeBtn.textContent = copy.borrowedReturnOne;
      revokeBtn.addEventListener('click', async event => {
        if (event && event.isTrusted === false) return;
        revokeBtn.disabled = true;
        try {
          const res = await send({
            type: 'tab-borrow-return',
            hostSessionId: item.hostSessionId || 'default',
            taskId: item.taskId,
            tabIds: [item.tabId],
          });
          const feedbackMsg = copy.borrowedReturnedMsg(res?.returnedTabIds?.length ?? 1);
          byId('live-borrow-feedback').textContent = feedbackMsg;
          showActionToast(feedbackMsg);
        } finally {
          await refresh();
        }
      });

      top.append(main, badge, revokeBtn);
      li.append(top);
      list.append(li);
    }
  }

  function renderContextInbox(items) {
    const list = byId('live-context-list');
    const empty = byId('live-context-empty');
    const enablePermBtn = byId('live-context-enable-perm');
    const listItems = Array.isArray(items) ? items : [];
    const needsContextPerm = !optPermState.contextMenus && listItems.length === 0;
    if (enablePermBtn) enablePermBtn.hidden = !needsContextPerm;
    empty.textContent = needsContextPerm ? tMsg('context_perm_needed', copy.contextPermNeeded) : copy.contextEmpty;
    const sig = JSON.stringify(listItems.map(item => [
      item.id,
      item.title || '',
      item.origin || '',
      item.url || '',
      item.hasSelection ? 1 : 0,
      item.truncated ? 1 : 0,
      (item.text || '').length,
    ]));
    if (sig === lastContextInboxSig && (listItems.length === 0 || list.children.length > 0)) {
      empty.hidden = listItems.length > 0;
      return;
    }
    lastContextInboxSig = sig;
    list.replaceChildren();
    empty.hidden = listItems.length > 0;

    const removeLocally = itemId => {
      if (latestStatus && Array.isArray(latestStatus.contextInbox)) {
        latestStatus = {
          ...latestStatus,
          contextInbox: latestStatus.contextInbox.filter(entry => entry.id !== itemId),
        };
        lastContextInboxSig = '';
        renderContextInbox(latestStatus.contextInbox);
        renderLiveOverview(latestStatus);
      }
    };

    for (const item of listItems) {
      const li = doc.createElement('li');
      li.className = 'list-row';
      li.setAttribute('data-context-item-id', String(item.id || ''));
      const top = doc.createElement('div');
      top.className = 'list-row-top';
      const main = doc.createElement('div');
      main.className = 'list-row-main';
      const titleEl = doc.createElement('strong');
      titleEl.textContent = item.title || item.origin;
      const originLine = doc.createElement('small');
      const bdi = doc.createElement('bdi');
      bdi.dir = 'ltr';
      bdi.textContent = item.url || item.origin;
      originLine.append(bdi);
      main.append(titleEl, originLine);

      const pill = doc.createElement('span');
      pill.className = 'pill pill-accent';
      pill.textContent = item.hasSelection ? copy.contextKindSelection : copy.contextKindPage;
      top.append(main, pill);
      li.append(top);

      const meta = doc.createElement('p');
      meta.className = 'small-note muted';
      meta.textContent = copy.contextChars((item.text || '').length, Boolean(item.truncated));
      li.append(meta);

      if (item.text) {
        const pre = doc.createElement('pre');
        pre.className = 'context-preview';
        pre.textContent = item.text;
        li.append(pre);
      }

      const actions = doc.createElement('div');
      actions.className = 'btn-row';
      const sendBtn = doc.createElement('button');
      sendBtn.type = 'button';
      sendBtn.className = 'btn-primary';
      sendBtn.textContent = copy.contextSendBtn;
      const discardBtn = doc.createElement('button');
      discardBtn.type = 'button';
      discardBtn.className = 'btn-subtle';
      discardBtn.textContent = copy.contextDiscardBtn;

      sendBtn.addEventListener('click', async event => {
        if (event && event.isTrusted === false) return;
        sendBtn.disabled = discardBtn.disabled = true;
        let sentOk = false;
        try {
          let res = null;
          try {
            res = await send({ type: 'context-inbox-send', id: item.id });
          } catch (err) {
            res = { ok: false, error: err?.code || err?.message || 'DSH_DISCONNECTED' };
          }
          if (res?.ok === true) {
            sentOk = true;
            byId('live-context-feedback').textContent = copy.contextSentMsg;
            showActionToast(copy.contextSentMsg);
            removeLocally(item.id);
          } else {
            const errText = formatUiError(res?.error || 'DSH_DISCONNECTED');
            byId('live-context-feedback').textContent = errText;
            showActionToast(errText);
          }
        } finally {
          if (!sentOk) {
            sendBtn.disabled = discardBtn.disabled = false;
          }
          await refresh();
        }
      });
      discardBtn.addEventListener('click', async event => {
        if (event && event.isTrusted === false) return;
        sendBtn.disabled = discardBtn.disabled = true;
        try {
          const res = await send({ type: 'context-inbox-discard', id: item.id });
          byId('live-context-feedback').textContent = res?.ok === false ? copy.failed : copy.contextDiscardedMsg;
          if (res?.ok !== false) removeLocally(item.id);
        } finally {
          await refresh();
        }
      });

      actions.append(sendBtn, discardBtn);
      li.append(actions);
      list.append(li);
    }
  }

  function renderDownloads(downloads) {
    const card = byId('live-downloads-card');
    const list = byId('live-downloads-list');
    const items = Array.isArray(downloads) ? downloads : [];
    const sig = JSON.stringify(items.map(rec => [
      rec.recordId || rec.chromeDownloadId || '',
      rec.suggestedFilename || rec.filename || '',
      rec.uiProjection || rec.transfer || '',
      isExecutableDownloadRecord(rec) ? 1 : 0,
    ]));
    card.hidden = items.length === 0;
    if (sig === lastDownloadsSig && (items.length === 0 || list.children.length > 0)) {
      return;
    }
    lastDownloadsSig = sig;
    list.replaceChildren();
    for (const rec of items) {
      const execRisk = isExecutableDownloadRecord(rec);
      const li = doc.createElement('li');
      li.className = 'list-row';
      li.setAttribute('data-executable-risk', String(execRisk));
      const top = doc.createElement('div');
      top.className = 'list-row-top';
      const main = doc.createElement('div');
      main.className = 'list-row-main';
      const name = doc.createElement('strong');
      name.textContent = rec.suggestedFilename || (rec.filename ? rec.filename.split(/[\\/]/).pop() : rec.recordId);
      const sub = doc.createElement('small');
      sub.textContent = copy.dlProj[rec.uiProjection] || rec.transfer || 'started';
      main.append(name, sub);
      top.append(main);
      if (execRisk) {
        const warn = doc.createElement('span');
        warn.className = 'pill pill-danger';
        warn.setAttribute('data-dl-risk-badge', 'executable');
        warn.textContent = copy.dlExecWarn;
        top.append(warn);
      }
      li.append(top);
      list.append(li);
    }
  }

  function renderRecordingDraftBanner(draft, isRecording) {
    const banner = byId('workflow-draft-banner');
    if (!banner) return;
    if (isRecording || !draft || !draft.draftId) {
      banner.hidden = true;
      banner.textContent = '';
      banner.removeAttribute?.('data-draft-id');
      banner.removeAttribute?.('data-step-count');
      return;
    }
    const stepCount = Number.isInteger(draft.stepCount) && draft.stepCount >= 0 ? draft.stepCount : 0;
    const msg = tMsg('workflow_draft_saved', copy.workflowDraftSaved, [String(stepCount)]);
    banner.textContent = msg;
    banner.setAttribute('data-draft-id', String(draft.draftId));
    banner.setAttribute('data-step-count', String(stepCount));
    banner.hidden = false;
  }

  function renderWorkflows(status) {
    const rec = status?.recording ?? null;
    const pill = byId('workflow-state-pill');
    const startBtn = byId('workflow-start-btn');
    const stopBtn = byId('workflow-stop-btn');
    const summaryBox = byId('workflow-live-summary');
    const consentBox = byId('workflow-consent-box');
    const badge = byId('tab-badge-workflows');
    const feedback = byId('workflow-feedback');

    if (rec) {
      latestRecordingDraft = null;
    } else if (status?.lastRecordingDraft && typeof status.lastRecordingDraft === 'object' && status.lastRecordingDraft.draftId) {
      latestRecordingDraft = { ...status.lastRecordingDraft };
    }
    renderRecordingDraftBanner(latestRecordingDraft, Boolean(rec));

    const pendingRec = latestRecordAccess?.pending === true && latestRecordAccess?.requestId && latestRecordAccess?.origin;
    consentBox.hidden = !pendingRec || Boolean(rec);
    if (pendingRec) {
      byId('workflow-consent-origin').textContent = latestRecordAccess.origin;
    }

    const hostConnected = status?.state === 'connected' || status?.state === 'working';
    const canStartRec = !rec && hostConnected && status?.allowed !== false && status?.userCanceledLock !== true && !status?.handoff?.privacyCurtain;

    if (rec) {
      expiredRefreshTriggered = false;
      pill.className = 'pill pill-danger';
      pill.textContent = copy.workflowRecPill;
      startBtn.hidden = true;
      startBtn.disabled = false;
      stopBtn.hidden = false;
      summaryBox.hidden = false;
      byId('workflow-rec-origin').textContent = rec.origin || '';
      byId('workflow-rec-id').textContent = rec.recordingId || '';
      byId('workflow-rec-remaining').textContent = formatRemaining(rec.deadline, lang);
      byId('workflow-rec-blocked').textContent = String(rec.blockedCount ?? 0);
      badge.textContent = 'REC';
      badge.hidden = false;
      workflowAutoHintActive = false;
    } else if (pendingRec) {
      pill.className = 'pill pill-warn';
      pill.textContent = copy.workflowPendingPill;
      startBtn.hidden = false;
      startBtn.disabled = false;
      stopBtn.hidden = true;
      summaryBox.hidden = true;
      badge.textContent = '1';
      badge.hidden = false;
      workflowAutoHintActive = false;
    } else {
      pill.className = 'pill';
      pill.textContent = copy.workflowIdlePill;
      startBtn.hidden = false;
      startBtn.disabled = !canStartRec;
      stopBtn.hidden = true;
      summaryBox.hidden = true;
      badge.textContent = '';
      badge.hidden = true;
      if (feedback) {
        if (!canStartRec) {
          const reasonMsg = status?.userCanceledLock
            ? formatUiError('USER_CANCELED_LOCKED')
            : (status?.allowed === false
              ? formatUiError('BROWSER_CONTROL_PAUSED')
              : (status?.handoff?.privacyCurtain
                ? formatUiError('PRIVACY_CURTAIN_ACTIVE')
                : tMsg('workflow_disconnected_hint', copy.workflowDisconnectedHint)));
          if (!feedback.textContent || workflowAutoHintActive) {
            feedback.textContent = reasonMsg;
            workflowAutoHintActive = true;
          }
        } else if (workflowAutoHintActive) {
          feedback.textContent = '';
          workflowAutoHintActive = false;
        }
      }
    }
  }

  function renderPolicyAndTrusted(policy) {
    const mode = policy?.mode || 'balanced';
    const modeLabel = copy.policyTiers[mode]?.[0] || mode;
    byId('live-policy-pill').textContent = modeLabel;

    for (const opt of doc.querySelectorAll('[data-policy-option]')) {
      const val = opt.dataset.policyOption;
      const input = opt.querySelector('input[type="radio"]');
      const checked = val === mode;
      if (input) input.checked = checked;
      opt.classList.toggle('selected', checked);
    }

    const circuitBox = byId('settings-circuit-box');
    const circuitText = byId('settings-circuit-text');
    const circuitResetBtn = byId('settings-circuit-reset');
    const isTripped = Boolean(circuitState.tripped);
    circuitBox.setAttribute('data-circuit-tripped', String(isTripped));
    if (circuitResetBtn) circuitResetBtn.disabled = !isTripped;
    if (isTripped) {
      circuitBox.className = 'sub-box sub-box-warn';
      circuitText.textContent = copy.circuitTripped(circuitState.consecutiveDenials || 3);
    } else {
      circuitBox.className = 'sub-box';
      circuitText.textContent = copy.circuitNormal;
    }

    const trustedObj = policy?.trustedOrigins && typeof policy.trustedOrigins === 'object' ? policy.trustedOrigins : {};
    const entries = Object.values(trustedObj);
    const list = byId('trusted-origin-list');
    byId('trusted-origin-empty').hidden = entries.length > 0;
    byId('trusted-revoke-all').hidden = entries.length === 0;
    const trustedSig = JSON.stringify(entries.map(e => [e.origin, e.expiresAt]));
    if (trustedSig === lastTrustedOriginsSig && (entries.length === 0 || list.children.length > 0)) {
      return;
    }
    lastTrustedOriginsSig = trustedSig;
    list.replaceChildren();

    for (const entry of entries) {
      const li = doc.createElement('li');
      li.className = 'list-row';
      const top = doc.createElement('div');
      top.className = 'list-row-top';
      const main = doc.createElement('div');
      main.className = 'list-row-main';
      const originWrap = doc.createElement('strong');
      const bdi = doc.createElement('bdi');
      bdi.dir = 'ltr';
      bdi.textContent = entry.origin;
      originWrap.append(bdi);
      const exp = doc.createElement('small');
      exp.textContent = copy.trustedExpires(formatExpiry(entry.expiresAt, lang));
      main.append(originWrap, exp);

      const revokeBtn = doc.createElement('button');
      revokeBtn.type = 'button';
      revokeBtn.className = 'btn-subtle';
      revokeBtn.textContent = copy.trustedRevokeBtn;
      revokeBtn.addEventListener('click', async event => {
        if (event && event.isTrusted === false) return;
        revokeBtn.disabled = true;
        try {
          const res = await send({ type: 'policy-revoke-trusted-origin', origin: entry.origin });
          byId('trusted-origin-feedback').textContent = res?.ok ? copy.trustedRevoked(entry.origin) : copy.failed;
        } finally {
          await refresh();
        }
      });
      top.append(main, revokeBtn);
      li.append(top);
      list.append(li);
    }
  }

  async function refreshOptionalPermissions() {
    for (const perm of panelPermissions) {
      let granted = false;
      try {
        granted = await api.permissions.contains({ permissions: [perm] });
      } catch { granted = false; }
      optPermState[perm] = Boolean(granted);
      const input = doc.querySelector(`input[data-opt-perm="${perm}"]`);
      if (input) input.checked = optPermState[perm];
    }
  }

  function renderDiagnostics(status, diag = classifyHostDiagnostics(status, lang)) {
    const badge = byId('diag-category-badge');
    const summaryBox = byId('diag-summary-box');
    const tabWarnBadge = byId('tab-badge-settings');

    badge.textContent = diag.badge;
    badge.className = 'pill ' + ({ ok: 'pill-ok', info: 'pill-accent', warn: 'pill-warn', danger: 'pill-danger' }[diag.severity] || '');
    summaryBox.className = 'sub-box ' + ({ ok: 'sub-box-ok', info: '', warn: 'sub-box-warn', danger: 'sub-box-danger' }[diag.severity] || '');
    byId('diag-summary-title').textContent = diag.title;
    byId('diag-summary-detail').textContent = diag.detail;
    byId('diag-summary-advice').textContent = diag.advice;

    const showDiagAlert = diag.severity === 'danger' || circuitState.tripped;
    tabWarnBadge.textContent = showDiagAlert ? '!' : '';
    tabWarnBadge.hidden = !showDiagAlert;

    const diagReconnectBtn = byId('diag-reconnect-btn');
    if (diagReconnectBtn) {
      const canDiagReconnect = !status?.recording && !diag.connectionDenied
        && (status?.state === 'off' || status?.state === 'waiting')
        && status?.allowed !== false
        && status?.userCanceledLock !== true;
      diagReconnectBtn.hidden = !canDiagReconnect;
    }

    const layers = byId('diag-layers-list');
    const stateLabelMap = {
      connected: copy.stateConnected,
      working: copy.stateWorking,
      waiting: copy.stateWaiting,
      paused: copy.statePaused,
      off: copy.stateOff,
    };
    const stateLabel = diag.connectionDenied ? diag.badge : stateLabelMap[diag.fields.state] || diag.fields.state;
    const allowLabel = status?.allowed !== false ? copy.diagSwitchOn : copy.diagSwitchOff;
    const lockLabel = status?.userCanceledLock ? copy.diagLocked : copy.diagUnlocked;
    const pipeParts = [
      ...(diag.fields.stage !== '-' ? [`${copy.diagStageLabel}${diag.fields.stage}`] : []),
      ...(diag.fields.reason !== '-' ? [`${copy.diagReasonLabel}${diag.fields.reason}`] : []),
      ...(diag.fields.errorCode !== '-' ? [`${copy.diagCodeLabel}${diag.fields.errorCode}`] : []),
      ...(diag.fields.win32Error !== null ? [`Win32 ${diag.fields.win32Error}`] : []),
      ...(diag.fields.elevated !== null ? [diag.fields.elevated ? copy.diagElevatedYes : copy.diagElevatedNo] : []),
    ];
    const permSep = lang === 'zh' ? '：' : ': ';
    const permParts = panelPermissions.map(p => `${copy.permShortNames?.[p] || p}${permSep}${optPermState[p] ? copy.diagPermOn : copy.diagPermOff}`);
    const browserIdParts = [
      ...(status?.browserProduct ? [String(status.browserProduct)] : []),
      ...(status?.profileTag ? [`${copy.diagProfilePrefix}${status.profileTag}`] : []),
    ];
    const rows = [
      [copy.diagLayerState, `${stateLabel} · ${allowLabel} · ${lockLabel}`],
      [copy.diagLayerPipe, pipeParts.length ? pipeParts.join(' · ') : copy.diagPipeNormal],
      [copy.diagLayerExt, `v${status?.version || '0.2.0'} · ${copy.liveAttachedCount(status?.tabs?.length ?? 0)} · ${copy.liveBorrowedCount(status?.borrowedTabs?.length ?? 0)}`],
      ...(browserIdParts.length ? [[copy.diagLayerBrowser, browserIdParts.join(' · ')]] : []),
      [copy.diagLayerPerms, permParts.join(' · ')],
    ];
    const layersSig = JSON.stringify(rows);
    if (layersSig !== lastDiagnosticsLayersSig || layers.children.length === 0) {
      lastDiagnosticsLayersSig = layersSig;
      layers.replaceChildren();
      for (const [k, v] of rows) {
        const dt = doc.createElement('dt');
        dt.textContent = k;
        const dd = doc.createElement('dd');
        dd.textContent = v;
        layers.append(dt, dd);
      }
      const capsEl = byId('diag-caps-list');
      capsEl.replaceChildren();
      for (const capName of copy.diagCapLabels) {
        const chip = doc.createElement('span');
        chip.className = 'meta-chip';
        chip.textContent = capName;
        capsEl.append(chip);
      }
    }

    const buf = status?.diagnostics;
    const netCount = Array.isArray(buf?.network) ? buf.network.length : 0;
    const conCount = Array.isArray(buf?.console) ? buf.console.length : 0;
    byId('diag-buffer-summary').textContent = (netCount || conCount)
      ? copy.diagBufferStats(netCount, conCount, Boolean(buf?.truncated))
      : copy.diagBufferClean;

    // WebMCP read-only discovery card (strictly autoInvokeAllowed: false)
    const webMcpCard = byId('settings-webmcp-card');
    const webMcpPill = byId('webmcp-status-pill');
    const toolsList = byId('webmcp-tools-list');
    const rawToolsSource = status?.webMcpTools;
    let probedTools = [];
    if (Array.isArray(rawToolsSource)) {
      probedTools = rawToolsSource
        .map(entry => (typeof entry === 'string' ? entry : (entry?.name || '')))
        .filter(Boolean);
    } else if (rawToolsSource && typeof rawToolsSource === 'object') {
      if (Array.isArray(rawToolsSource.tools) && rawToolsSource.tools.length) {
        probedTools = rawToolsSource.tools
          .map(entry => (typeof entry === 'string' ? entry : (entry?.name || '')))
          .filter(Boolean);
      } else if (Array.isArray(rawToolsSource.toolNames)) {
        probedTools = rawToolsSource.toolNames.map(name => String(name)).filter(Boolean);
      }
    } else if (Array.isArray(status?.webMcp?.toolNames)) {
      probedTools = status.webMcp.toolNames.map(name => String(name)).filter(Boolean);
    }
    if (webMcpCard) {
      webMcpCard.setAttribute('data-auto-invoke-allowed', 'false');
      webMcpCard.setAttribute('data-webmcp-tool-count', String(probedTools.length));
    }
    if (webMcpPill) {
      webMcpPill.textContent = probedTools.length > 0
        ? copy.webmcpBadgeDetected(probedTools.length)
        : copy.webmcpBadgeReady;
      webMcpPill.className = probedTools.length > 0 ? 'pill pill-accent' : 'pill';
    }
    toolsList.hidden = probedTools.length === 0;
    const webMcpSig = JSON.stringify(probedTools);
    if (webMcpSig !== lastWebMcpSig || (probedTools.length > 0 && toolsList.children.length === 0)) {
      lastWebMcpSig = webMcpSig;
      toolsList.replaceChildren();
      for (const name of probedTools) {
        const li = doc.createElement('li');
        li.className = 'list-row';
        li.setAttribute('data-webmcp-tool', String(name));
        li.setAttribute('data-auto-invoke-allowed', 'false');
        const top = doc.createElement('div');
        top.className = 'list-row-top';
        const titleEl = doc.createElement('strong');
        titleEl.className = 'webmcp-tool-name';
        titleEl.textContent = String(name);
        const roBadge = doc.createElement('span');
        roBadge.className = 'pill';
        roBadge.setAttribute('data-webmcp-readonly', 'true');
        roBadge.textContent = copy.webmcpReadOnlyTag;
        top.append(titleEl, roBadge);
        li.append(top);
        toolsList.append(li);
      }
    }
  }

  function renderLiveOverview(status, diag = classifyHostDiagnostics(status, lang)) {
    byId('live-cancel-lock').hidden = status?.userCanceledLock !== true;
    const attached = Array.isArray(status?.tabs) ? status.tabs.length : 0;
    const borrowed = Array.isArray(status?.borrowedTabs) ? status.borrowedTabs.length : 0;
    const hostNames = (status?.state === 'connected' || status?.state === 'working')
      ? connectedHostNamesOf(status)
      : [];
    const hostOverflow = (status?.state === 'connected' || status?.state === 'working')
      && Number.isInteger(status?.connectedHostsOverflow) && status.connectedHostsOverflow > 0
      ? status.connectedHostsOverflow
      : 0;
    const sep = lang === 'zh' ? '、' : ', ';
    const hostListText = hostOverflow > 0 ? `${hostNames.join(sep)} (+${hostOverflow})` : hostNames.join(sep);
    const hostsChip = byId('live-connected-hosts');
    if (hostsChip) {
      if (hostNames.length) {
        hostsChip.textContent = `${tMsg('live_connected_hosts_prefix', copy.liveConnectedHostsPrefix)}${hostListText}`;
        hostsChip.hidden = false;
      } else {
        hostsChip.textContent = '';
        hostsChip.hidden = true;
      }
    }
    byId('live-attached-count').textContent = copy.liveAttachedCount(attached);
    byId('live-borrowed-count').textContent = copy.liveBorrowedCount(borrowed);
    byId('live-stop-task').hidden = status?.state !== 'working' && attached === 0;

    const liveReconnectBtn = byId('live-reconnect-btn');
    if (liveReconnectBtn) {
      const isPaused = status?.allowed === false || status?.state === 'paused';
      const showLiveReconnect = !status?.recording && !diag.connectionDenied
        && status?.userCanceledLock !== true
        && (status?.state === 'off' || status?.state === 'waiting' || isPaused);
      liveReconnectBtn.hidden = !showLiveReconnect;
      if (showLiveReconnect && !reconnectBusy) {
        liveReconnectBtn.textContent = isPaused
          ? tMsg('live_enable_btn', copy.liveEnableBtn)
          : tMsg('diag_reconnect_now', copy.diagReconnectBtn);
      }
    }

    let summary = hostNames.length ? copy.liveTaskIdleHosts(hostListText) : copy.liveTaskIdle;
    if (status?.state === 'working') {
      const activeSid = typeof status?.sessionIdentity?.hostSessionId === 'string'
        ? status.sessionIdentity.hostSessionId.trim()
        : '';
      const activeEntry = activeSid && Array.isArray(status?.connectedHosts)
        ? status.connectedHosts.find(h => h?.hostSessionId === activeSid && typeof h.name === 'string')
        : null;
      const workingHost = activeEntry?.name?.trim() || (hostNames.length === 1 && hostOverflow === 0 ? hostNames[0] : '');
      const hasDsh = Array.isArray(status?.connectedHosts) && status.connectedHosts.some(h => h?.id === 'dsh');
      summary = workingHost
        ? copy.liveTaskWorkingHost(workingHost, attached)
        : (hostNames.length && !hasDsh ? copy.liveTaskWorkingClient(attached) : copy.liveTaskWorking(attached));
    }
    else if (diag.connectionDenied) summary = diag.advice;
    else if (status?.state === 'waiting') summary = copy.liveTaskWaiting;
    else if (status?.state === 'paused') summary = copy.liveTaskPaused;
    else if (status?.state === 'off') summary = copy.liveTaskOff;
    byId('live-task-summary').textContent = summary;

    const singlePending = latestSingleTab?.pending === true && latestSingleTab?.allowed !== true && latestSingleTab?.requestId && latestSingleTab?.origin;
    byId('live-single-tab-card').hidden = !singlePending;
    if (singlePending) {
      const reqSid = typeof latestSingleTab.hostSessionId === 'string' ? latestSingleTab.hostSessionId.trim() : '';
      const connectedHosts = Array.isArray(status?.connectedHosts) ? status.connectedHosts : [];
      const reqHost = reqSid ? connectedHosts.find(h => h?.hostSessionId === reqSid && typeof h.name === 'string') : null;
      const reqName = reqHost?.name?.trim() || (connectedHosts.length === 1 ? connectedHosts[0]?.name?.trim() || '' : '');
      byId('live-single-tab-origin').textContent = reqName
        ? `${reqName} · ${latestSingleTab.origin}`
        : latestSingleTab.origin;
    }

    const liveAttention =
      (status?.userCanceledLock ? 1 : 0) +
      ((status?.handoff?.active || status?.handoff?.privacyCurtain) ? 1 : 0) +
      (Array.isArray(status?.pendingBorrows) ? status.pendingBorrows.length : 0) +
      (Array.isArray(status?.contextInbox) ? status.contextInbox.length : 0) +
      (singlePending ? 1 : 0);
    const liveBadge = byId('tab-badge-live');
    liveBadge.textContent = liveAttention > 0 ? String(liveAttention) : '';
    liveBadge.hidden = liveAttention === 0;
  }

  async function refresh() {
    const seq = ++refreshSeq;
    await refreshOptionalPermissions();
    let payload = null;
    try {
      payload = await send({ type: 'companion-status' });
    } catch { payload = null; }
    if (seq !== refreshSeq) return payload;

    const notice = byId('panel-context-notice');
    if (!payload || payload.ok === false || typeof payload.state !== 'string') {
      if (payload?.error === 'UNTRUSTED_SENDER') {
        notice.textContent = copy.sidePanelOnlyNotice;
        notice.hidden = false;
        if (!userSelectedTab) selectTab('library', { manual: false });
      }
      return payload;
    }
    notice.hidden = true;
    latestStatus = payload;
    if (payload.circuitBreaker && typeof payload.circuitBreaker === 'object') {
      circuitState = {
        tripped: Boolean(payload.circuitBreaker.tripped),
        consecutiveDenials: Number.isInteger(payload.circuitBreaker.consecutiveDenials)
          ? payload.circuitBreaker.consecutiveDenials
          : 0,
        sessionKey: String(payload.circuitBreaker.sessionKey || circuitState.sessionKey || 'default'),
        effectiveMode: payload.circuitBreaker.effectiveMode,
      };
    }

    try {
      const payload = Number.isInteger(windowId) ? { type: 'tab-access-status', windowId } : { type: 'tab-access-status' };
      latestSingleTab = await send(payload);
    } catch { latestSingleTab = null; }
    if (seq !== refreshSeq) return payload;
    try {
      const payload = Number.isInteger(windowId) ? { type: 'record-access-status', windowId } : { type: 'record-access-status' };
      latestRecordAccess = await send(payload);
    } catch { latestRecordAccess = null; }
    if (seq !== refreshSeq) return payload;

    const diag = classifyHostDiagnostics(payload, lang);
    renderHeaderStatus(payload, diag);
    renderDivergedBanner(payload);
    renderLiveOverview(payload, diag);
    await renderHandoff(payload.handoff, payload.pendingConfirmation);
    if (seq !== refreshSeq) return payload;
    renderPendingBorrows(payload.pendingBorrows);
    renderBorrowedTabs(payload.borrowedTabs);
    renderContextInbox(payload.contextInbox);
    renderDownloads(payload.downloads);
    renderWorkflows(payload);
    renderPolicyAndTrusted(payload.policy);
    renderDiagnostics(payload, diag);
    if (paletteOpen) renderPalette({ resetIndex: false });
    return payload;
  }

  function buildDiagnosticsSnapshotText() {
    const diag = classifyHostDiagnostics(latestStatus, lang);
    const buf = latestStatus?.diagnostics ?? { network: [], console: [] };
    return JSON.stringify({
      extensionVersion: latestStatus?.version || '0.2.0',
      ...(latestStatus?.browserProduct ? { browserProduct: latestStatus.browserProduct } : {}),
      ...(latestStatus?.profileTag ? { profileTag: latestStatus.profileTag } : {}),
      category: diag.category,
      state: diag.fields.state,
      stage: diag.fields.stage,
      reason: diag.fields.reason,
      errorCode: diag.fields.errorCode,
      win32Error: diag.fields.win32Error,
      elevated: diag.fields.elevated,
      policyMode: latestStatus?.policy?.mode || 'balanced',
      circuitTripped: circuitState.tripped,
      attachedTabs: latestStatus?.tabs?.length ?? 0,
      borrowedTabs: latestStatus?.borrowedTabs?.length ?? 0,
      optionalPermissions: { ...optPermState },
      bufferBuckets: { network: buf.network?.length ?? 0, console: buf.console?.length ?? 0, truncated: Boolean(buf.truncated) },
      webMcpReadOnly: true,
    }, null, 2);
  }

  async function reconnectOrEnableAction({ triggerBtn = null } = {}) {
    if (reconnectBusy) return { ok: false, busy: true };
    reconnectBusy = true;
    const liveBtn = byId('live-reconnect-btn');
    const diagBtn = byId('diag-reconnect-btn');
    const busyButtons = [triggerBtn, liveBtn, diagBtn].filter((el, idx, arr) => el && arr.indexOf(el) === idx);
    for (const b of busyButtons) {
      b.disabled = true;
      b.setAttribute?.('aria-busy', 'true');
      b.textContent = tMsg('popup_reconnecting', copy.diagReconnectingBtn);
    }
    try {
      const wasPaused = latestStatus?.allowed === false || latestStatus?.state === 'paused';
      let res = null;
      if (wasPaused) {
        res = await send({ type: 'allow', value: true }).catch(err => ({ ok: false, error: err?.message || 'host_disconnected' }));
        if (res?.state !== 'connected' && res?.state !== 'working') {
          const recon = await send({ type: 'reconnect-now' }).catch(err => ({ ok: false, error: err?.message || 'host_disconnected' }));
          if (recon && typeof recon === 'object') res = recon;
        }
      } else {
        res = await send({ type: 'reconnect-now' }).catch(err => ({ ok: false, error: err?.message || 'host_disconnected' }));
      }
      await refresh();
      const effectiveStatus = (res && typeof res.state === 'string') ? res : latestStatus;
      const connected = Boolean(
        res?.connected === true
        || effectiveStatus?.state === 'connected'
        || effectiveStatus?.state === 'working'
        || latestStatus?.state === 'connected'
        || latestStatus?.state === 'working'
      );
      if (connected) {
        const msg = tMsg('cmd_toast_reconnected', copy.cmdToastReconnected);
        showActionToast(msg);
        return { ok: true, connected: true, message: msg };
      }
      const diag = classifyHostDiagnostics(effectiveStatus || { state: 'off', error: res?.error || '' }, lang);
      const isBenignWaiting = diag.category === 'waiting_for_dsh' && !res?.error;
      const msg = isBenignWaiting
        ? tMsg('cmd_toast_reconnect_waiting', copy.cmdToastReconnectWaiting)
        : tMsg('cmd_toast_reconnect_failed', copy.cmdToastReconnectFailed, [diag.title]);
      showActionToast(msg, 4800);
      return { ok: false, connected: false, category: diag.category, message: msg };
    } finally {
      reconnectBusy = false;
      const isPausedNow = latestStatus?.allowed === false || latestStatus?.state === 'paused';
      for (const b of busyButtons) {
        b.disabled = false;
        b.removeAttribute?.('aria-busy');
        if (b === liveBtn && isPausedNow) {
          b.textContent = tMsg('live_enable_btn', copy.liveEnableBtn);
        } else {
          b.textContent = tMsg('diag_reconnect_now', copy.diagReconnectBtn);
        }
      }
    }
  }

  // Shared companion actions reused by cards and Command Palette
  async function approveRecordConsentAction() {
    if (!latestRecordAccess?.requestId) return false;
    const msg = Number.isInteger(windowId)
      ? { type: 'record-access-allow', requestId: latestRecordAccess.requestId, windowId }
      : { type: 'record-access-allow', requestId: latestRecordAccess.requestId };
    const res = await send(msg).catch(() => null);
    workflowAutoHintActive = false;
    byId('workflow-feedback').textContent = res?.allowed ? copy.workflowConsentApproved : copy.singleTabError;
    await refresh();
    return Boolean(res?.allowed);
  }

  async function startDemoRecordingAction() {
    const recStatusMsg = Number.isInteger(windowId) ? { type: 'record-access-status', windowId } : { type: 'record-access-status' };
    latestRecordAccess = await send(recStatusMsg).catch(() => null);
    if (latestRecordAccess?.pending && latestRecordAccess?.requestId) {
      await approveRecordConsentAction();
      return;
    }
    if (latestStatus && latestStatus.state !== 'connected' && latestStatus.state !== 'working') {
      workflowAutoHintActive = false;
      byId('workflow-feedback').textContent = tMsg('workflow_disconnected_hint', copy.workflowDisconnectedHint);
      return;
    }
    let activeTab = null;
    try {
      const queryOpts = Number.isInteger(windowId) ? { active: true, windowId } : { active: true, lastFocusedWindow: true };
      const [tab] = await api.tabs.query(queryOpts);
      activeTab = tab || null;
    } catch { }
    const activeUrl = activeTab?.url || activeTab?.pendingUrl || '';
    const safe = !activeTab?.incognito ? ordinaryAddress(activeUrl) : null;
    if (!safe) {
      workflowAutoHintActive = false;
      byId('workflow-feedback').textContent = copy.workflowIneligibleTab;
      return;
    }
    const startBtn = byId('workflow-start-btn');
    if (startBtn) startBtn.disabled = true;
    try {
      const res = await send({
        type: 'start-recording',
        ...(Number.isInteger(activeTab?.id) ? { tabId: activeTab.id } : {}),
      }).catch(() => null);
      workflowAutoHintActive = false;
      if (res?.ok && res?.recording) {
        latestStatus = { ...(latestStatus || {}), recording: res.recording };
        renderHeaderStatus(latestStatus);
        renderWorkflows(latestStatus);
        byId('workflow-feedback').textContent = copy.workflowStartedMsg(res.recording.origin || new URL(safe).origin);
      } else if (res?.error) {
        byId('workflow-feedback').textContent = formatUiError(res.error);
      } else {
        byId('workflow-feedback').textContent = copy.workflowStartFailed(copy.failed);
      }
    } finally {
      await refresh();
    }
  }

  async function stopDemoRecordingAction() {
    await send({ type: 'stop-recording' });
    byId('workflow-feedback').textContent = copy.workflowStoppedMsg;
    await refresh();
  }

  async function setPolicyModeAction(mode) {
    const res = await send({ type: 'policy-set-mode', mode }).catch(() => null);
    const msg = res?.ok
      ? copy.policySaved(copy.policyTiers[mode]?.[0] || mode)
      : formatUiError(res?.error);
    byId('settings-policy-feedback').textContent = msg;
    await refresh();
    return { ok: Boolean(res?.ok), message: msg };
  }

  async function returnAllBorrowedTabsAction() {
    const sessions = new Set((latestStatus?.borrowedTabs ?? []).map(t => t.hostSessionId || 'default'));
    if (!sessions.size) sessions.add('default');
    let total = 0;
    for (const sid of sessions) {
      const res = await send({ type: 'tab-borrow-return', hostSessionId: sid }).catch(() => null);
      total += res?.returnedTabIds?.length ?? 0;
    }
    const msg = copy.borrowedReturnedMsg(total);
    byId('live-borrow-feedback').textContent = msg;
    showActionToast(msg);
    await refresh();
    return { total, message: msg };
  }

  async function copyTextAction(text) {
    try {
      const writer = win?.navigator?.clipboard?.writeText;
      if (typeof writer !== 'function') return false;
      await writer.call(win.navigator.clipboard, text);
      return true;
    } catch {
      return false;
    }
  }

  async function refreshPaletteTabs() {
    if (typeof api.tabs?.query !== 'function') return cachedQueriedTabs;
    const seq = ++tabQuerySeq;
    let queried = [];
    try {
      const opts = Number.isInteger(windowId) ? { windowId } : { currentWindow: true };
      queried = await api.tabs.query(opts);
      if (!Array.isArray(queried) || !queried.length) {
        queried = await api.tabs.query({});
      }
    } catch {
      queried = [];
    }
    if (seq !== tabQuerySeq) return cachedQueriedTabs;
    const ownUrl = typeof api.runtime?.getURL === 'function' ? api.runtime.getURL('library.html') : '';
    cachedQueriedTabs = (Array.isArray(queried) ? queried : []).filter(t => {
      if (!t || !Number.isInteger(t.id) || t.incognito === true) return false;
      const u = t.url || t.pendingUrl || '';
      if (ownUrl && u.startsWith(ownUrl)) return false;
      return true;
    });
    if (paletteOpen && paletteMode === 'tabs') {
      renderPalette({ resetIndex: false });
    }
    return cachedQueriedTabs;
  }

  function buildCommandItems() {
    const status = latestStatus || {};
    const isRecording = Boolean(status.recording);
    const isPaused = status.allowed === false || status.state === 'paused';
    const currentPolicy = status.policy?.mode || 'balanced';
    const borrowedCount = Array.isArray(status.borrowedTabs) ? status.borrowedTabs.length : 0;
    const currentLabel = tMsg('cmd_badge_current', copy.cmdBadgeCurrent);
    const recLabel = tMsg('cmd_badge_recording', copy.cmdBadgeRecording);
    const enterKbd = tMsg('cmd_kbd_enter', copy.cmdKbdEnter);

    const items = [];
    if (status.userCanceledLock) {
      items.push({
        id: 'cmd-unlock-cancel',
        mode: 'commands',
        badge: '!',
        title: tMsg('cmd_op_unlock_title', copy.cmdOpUnlockTitle),
        desc: tMsg('cmd_op_unlock_desc', copy.cmdOpUnlockDesc),
        meta: '',
        metaTone: 'danger',
        kbd: enterKbd,
        keywords: 'unlock cancel lock resume reconnect 解除 锁定 取消 调试 恢复 连接',
        run: async () => {
          await send({ type: 'resume-after-cancel' });
          await refresh();
          showActionToast(tMsg('cmd_toast_unlocked', copy.cmdToastUnlocked));
        },
      });
    }

    items.push(
      {
        id: 'cmd-stop-task',
        mode: 'commands',
        badge: '■',
        title: tMsg('cmd_op_stop_title', copy.cmdOpStopTitle),
        desc: tMsg('cmd_op_stop_desc', copy.cmdOpStopDesc),
        meta: status.state === 'working' ? copy.stateWorking : '',
        metaTone: 'danger',
        kbd: enterKbd,
        keywords: 'stop all actions browser task abort halt cancel 停止 停止全部操作 此浏览器 全部 操作 浏览器 当前 任务 中止 取消',
        run: async () => {
          await send({ type: 'stop' });
          await refresh();
          showActionToast(tMsg('cmd_toast_stopped', copy.cmdToastStopped));
        },
      },
      {
        id: 'cmd-toggle-pause',
        mode: 'commands',
        badge: isPaused ? '▶' : '⏸',
        title: isPaused
          ? tMsg('cmd_op_resume_title', copy.cmdOpResumeTitle)
          : tMsg('cmd_op_pause_title', copy.cmdOpPauseTitle),
        desc: isPaused
          ? tMsg('cmd_op_resume_desc', copy.cmdOpResumeDesc)
          : tMsg('cmd_op_pause_desc', copy.cmdOpPauseDesc),
        meta: isPaused ? copy.statePaused : '',
        metaTone: '',
        kbd: enterKbd,
        keywords: 'pause resume toggle allow browser control switch 暂停 恢复 开关 浏览器 控制',
        run: async () => {
          const nextAllowed = isPaused;
          await send({ type: 'allow', value: nextAllowed });
          await refresh();
          showActionToast(nextAllowed
            ? tMsg('cmd_toast_resumed', copy.cmdToastResumed)
            : tMsg('cmd_toast_paused', copy.cmdToastPaused));
        },
      },
      {
        id: 'cmd-toggle-recording',
        mode: 'commands',
        badge: '●',
        title: isRecording
          ? tMsg('cmd_op_rec_stop_title', copy.cmdOpRecStopTitle)
          : tMsg('cmd_op_rec_start_title', copy.cmdOpRecStartTitle),
        desc: isRecording
          ? tMsg('cmd_op_rec_stop_desc', copy.cmdOpRecStopDesc)
          : tMsg('cmd_op_rec_start_desc', copy.cmdOpRecStartDesc),
        meta: isRecording ? recLabel : '',
        metaTone: isRecording ? 'danger' : '',
        kbd: enterKbd,
        keywords: 'record recording demo demonstration start stop rec workflow 示教 录制 示范 开始 停止 工作流',
        run: async () => {
          selectTab('workflows', { manual: true });
          if (isRecording) {
            await stopDemoRecordingAction();
            showActionToast(copy.workflowStoppedMsg);
          } else {
            await startDemoRecordingAction();
            showActionToast(byId('workflow-feedback')?.textContent || copy.workflowHeading);
          }
        },
      },
      {
        id: 'cmd-policy-strict',
        mode: 'commands',
        badge: '1',
        title: tMsg('cmd_op_policy_strict_title', copy.cmdOpPolicyStrictTitle),
        desc: tMsg('cmd_op_policy_strict_desc', copy.cmdOpPolicyStrictDesc),
        meta: currentPolicy === 'strict' ? currentLabel : '',
        metaTone: currentPolicy === 'strict' ? 'accent' : '',
        kbd: enterKbd,
        keywords: 'policy tier mode strict single tab access 授权 策略 档位 严格 单标签',
        run: async () => {
          const { message } = await setPolicyModeAction('strict');
          showActionToast(message);
        },
      },
      {
        id: 'cmd-policy-balanced',
        mode: 'commands',
        badge: '2',
        title: tMsg('cmd_op_policy_balanced_title', copy.cmdOpPolicyBalancedTitle),
        desc: tMsg('cmd_op_policy_balanced_desc', copy.cmdOpPolicyBalancedDesc),
        meta: currentPolicy === 'balanced' ? currentLabel : '',
        metaTone: currentPolicy === 'balanced' ? 'accent' : '',
        kbd: enterKbd,
        keywords: 'policy tier mode balanced borrow default access 授权 策略 档位 平衡 任务 借用 默认',
        run: async () => {
          const { message } = await setPolicyModeAction('balanced');
          showActionToast(message);
        },
      },
      {
        id: 'cmd-policy-trusted',
        mode: 'commands',
        badge: '3',
        title: tMsg('cmd_op_policy_trusted_title', copy.cmdOpPolicyTrustedTitle),
        desc: tMsg('cmd_op_policy_trusted_desc', copy.cmdOpPolicyTrustedDesc),
        meta: currentPolicy === 'trusted_sites' ? currentLabel : '',
        metaTone: currentPolicy === 'trusted_sites' ? 'accent' : '',
        kbd: enterKbd,
        keywords: 'policy tier mode trusted sites https allowlist access 授权 策略 档位 受信 常用 站点',
        run: async () => {
          const { message } = await setPolicyModeAction('trusted_sites');
          showActionToast(message);
        },
      },
      {
        id: 'cmd-reconnect',
        mode: 'commands',
        badge: '⚡',
        title: tMsg('cmd_op_reconnect_title', copy.cmdOpReconnectTitle),
        desc: tMsg('cmd_op_reconnect_desc', copy.cmdOpReconnectDesc),
        meta: (status.state === 'off' || status.state === 'waiting' || isPaused) ? copy.stateOff : '',
        metaTone: (status.state === 'off' || status.state === 'waiting' || isPaused) ? 'warn' : '',
        kbd: enterKbd,
        keywords: 'reconnect connect retry host pipe native bridge 重连 重新连接 立即重连 宿主 通道',
        run: async () => {
          await reconnectOrEnableAction();
        },
      },
      {
        id: 'cmd-refresh-diag',
        mode: 'commands',
        badge: '↻',
        title: tMsg('cmd_op_diag_refresh_title', copy.cmdOpDiagRefreshTitle),
        desc: tMsg('cmd_op_diag_refresh_desc', copy.cmdOpDiagRefreshDesc),
        meta: '',
        metaTone: '',
        kbd: enterKbd,
        keywords: 'refresh diagnostics diag doctor health status check 刷新 诊断 连接 状态 排查',
        run: async () => {
          selectTab('settings', { manual: true });
          await refresh();
          showActionToast(tMsg('cmd_toast_diag_refreshed', copy.cmdToastDiagRefreshed));
        },
      },
      {
        id: 'cmd-copy-diag',
        mode: 'commands',
        badge: '⎘',
        title: tMsg('cmd_op_diag_copy_title', copy.cmdOpDiagCopyTitle),
        desc: tMsg('cmd_op_diag_copy_desc', copy.cmdOpDiagCopyDesc),
        meta: tMsg('cmd_badge_copy', copy.cmdBadgeCopy),
        metaTone: '',
        kbd: enterKbd,
        keywords: 'copy diagnostics sanitized snapshot json 复制 脱敏 诊断 快照',
        run: async () => {
          const copied = await copyTextAction(buildDiagnosticsSnapshotText());
          const msg = copied ? copy.diagCopyDone : copy.diagCopyFailed;
          if (byId('diag-copy-feedback')) byId('diag-copy-feedback').textContent = msg;
          showActionToast(msg);
        },
      },
      {
        id: 'cmd-return-borrowed',
        mode: 'commands',
        badge: '↩',
        title: tMsg('cmd_op_return_all_title', copy.cmdOpReturnAllTitle),
        desc: tMsg('cmd_op_return_all_desc', copy.cmdOpReturnAllDesc),
        meta: borrowedCount > 0 ? String(borrowedCount) : '',
        metaTone: borrowedCount > 0 ? 'accent' : '',
        kbd: enterKbd,
        keywords: 'return revoke all borrowed tabs lease release 一键 收回 归还 全部 已借用 标签页 撤销',
        run: async () => {
          const { message } = await returnAllBorrowedTabsAction();
          showActionToast(message);
        },
      },
      {
        id: 'cmd-tab-live',
        mode: 'commands',
        badge: '1',
        title: tMsg('cmd_op_tab_live_title', copy.cmdOpTabLiveTitle),
        desc: tMsg('cmd_op_tab_live_desc', copy.cmdOpTabLiveDesc),
        meta: activeTab === 'live' ? currentLabel : '',
        metaTone: activeTab === 'live' ? 'accent' : '',
        kbd: enterKbd,
        keywords: 'tab switch live tasks handoff borrow context 切换 页签 实时 任务 交接 借用',
        run: async () => { selectTab('live', { focusButton: true, manual: true }); },
      },
      {
        id: 'cmd-tab-workflows',
        mode: 'commands',
        badge: '2',
        title: tMsg('cmd_op_tab_workflows_title', copy.cmdOpTabWorkflowsTitle),
        desc: tMsg('cmd_op_tab_workflows_desc', copy.cmdOpTabWorkflowsDesc),
        meta: activeTab === 'workflows' ? currentLabel : '',
        metaTone: activeTab === 'workflows' ? 'accent' : '',
        kbd: enterKbd,
        keywords: 'tab switch workflows recording demo recipe 切换 页签 示教 录制 工作流 配方',
        run: async () => { selectTab('workflows', { focusButton: true, manual: true }); },
      },
      {
        id: 'cmd-tab-library',
        mode: 'commands',
        badge: '3',
        title: tMsg('cmd_op_tab_library_title', copy.cmdOpTabLibraryTitle),
        desc: tMsg('cmd_op_tab_library_desc', copy.cmdOpTabLibraryDesc),
        meta: activeTab === 'library' ? currentLabel : '',
        metaTone: activeTab === 'library' ? 'accent' : '',
        kbd: enterKbd,
        keywords: 'tab switch library bookmarks history downloads sessions search 切换 页签 资料库 书签 历史 下载 搜索',
        run: async () => { selectTab('library', { focusButton: true, manual: true }); },
      },
      {
        id: 'cmd-tab-settings',
        mode: 'commands',
        badge: '4',
        title: tMsg('cmd_op_tab_settings_title', copy.cmdOpTabSettingsTitle),
        desc: tMsg('cmd_op_tab_settings_desc', copy.cmdOpTabSettingsDesc),
        meta: activeTab === 'settings' ? currentLabel : '',
        metaTone: activeTab === 'settings' ? 'accent' : '',
        kbd: enterKbd,
        keywords: 'tab switch settings access policy trusted permissions diagnostics 切换 页签 权限 诊断 设置 策略 受信',
        run: async () => { selectTab('settings', { focusButton: true, manual: true }); },
      },
    );
    return workflowsEnabled ? items : items.filter(item =>
      item.id !== 'cmd-toggle-recording' && item.id !== 'cmd-tab-workflows');
  }

  function buildTabItems() {
    const enterKbd = tMsg('cmd_kbd_enter', copy.cmdKbdEnter);
    const attachedSet = new Set(Array.isArray(latestStatus?.tabs) ? latestStatus.tabs : []);
    const merged = new Map();

    for (const item of latestStatus?.borrowedTabs ?? []) {
      if (!Number.isInteger(item?.tabId)) continue;
      merged.set(item.tabId, {
        tabId: item.tabId,
        title: item.title || '',
        url: item.url || '',
        origin: item.origin || '',
        windowId: Number.isInteger(item.windowId) ? item.windowId : null,
        active: false,
        isBorrowed: true,
        isAttached: attachedSet.has(item.tabId),
        access: item.access || 'read_only',
        taskId: item.taskId || '',
      });
    }

    for (const tab of cachedQueriedTabs) {
      if (!Number.isInteger(tab?.id)) continue;
      const existing = merged.get(tab.id);
      const displayOrigin = sanitizeTabDisplayUrl(tab.url || tab.pendingUrl, existing?.origin || '');
      if (existing) {
        existing.title = tab.title || existing.title;
        existing.url = tab.url || tab.pendingUrl || existing.url;
        if (!existing.origin && displayOrigin) existing.origin = displayOrigin;
        if (Number.isInteger(tab.windowId)) existing.windowId = tab.windowId;
        existing.active = Boolean(tab.active);
        if (attachedSet.has(tab.id)) existing.isAttached = true;
      } else {
        merged.set(tab.id, {
          tabId: tab.id,
          title: tab.title || '',
          url: tab.url || tab.pendingUrl || '',
          origin: displayOrigin,
          windowId: Number.isInteger(tab.windowId) ? tab.windowId : null,
          active: Boolean(tab.active),
          isBorrowed: false,
          isAttached: attachedSet.has(tab.id),
          access: '',
          taskId: '',
        });
      }
    }

    for (const tabId of attachedSet) {
      if (!Number.isInteger(tabId) || merged.has(tabId)) continue;
      merged.set(tabId, {
        tabId,
        title: '',
        url: '',
        origin: '',
        windowId: null,
        active: false,
        isBorrowed: false,
        isAttached: true,
        access: '',
        taskId: '',
      });
    }

    const sorted = [...merged.values()].sort((a, b) => {
      const rank = item => (item.isBorrowed ? 4 : 0) + (item.isAttached ? 2 : 0) + (item.active ? 1 : 0);
      return rank(b) - rank(a) || a.tabId - b.tabId;
    });

    const borrowedLbl = tMsg('cmd_badge_borrowed', copy.cmdBadgeBorrowed);
    const attachedLbl = tMsg('cmd_badge_attached', copy.cmdBadgeAttached);
    const activeLbl = tMsg('cmd_badge_current', copy.cmdBadgeCurrent);
    const switchLbl = tMsg('cmd_badge_switch', copy.cmdBadgeSwitch);

    return sorted.map(tab => {
      const displayUrl = sanitizeTabDisplayUrl(tab.url, tab.origin);
      const title = tab.title || tab.origin || displayUrl || `Tab #${tab.tabId}`;
      const tags = [];
      if (tab.isBorrowed) {
        const acc = tab.access === 'read_write' ? copy.accessReadWrite : copy.accessReadOnly;
        tags.push(`${borrowedLbl} · ${acc}`);
      }
      if (tab.isAttached) tags.push(attachedLbl);
      if (tab.active) tags.push(activeLbl);
      const desc = [displayUrl || tab.origin, ...tags].filter(Boolean).join(' · ') || `Tab #${tab.tabId}`;
      const meta = tab.isBorrowed ? borrowedLbl : tab.isAttached ? attachedLbl : tab.active ? activeLbl : switchLbl;
      const metaTone = tab.isBorrowed || tab.isAttached ? 'accent' : '';
      return {
        id: `cmd-tab-item-${tab.tabId}`,
        mode: 'tabs',
        badge: '#',
        tabId: tab.tabId,
        title,
        desc,
        meta,
        metaTone,
        kbd: enterKbd,
        keywords: [
          `#${tab.tabId}`, String(tab.tabId), tab.origin, displayUrl, tab.taskId,
          tab.isBorrowed ? 'borrowed 已借用' : '',
          tab.isAttached ? 'in use 使用中 操控中' : '',
          tab.active ? 'active current 当前 活跃' : '',
          tab.access === 'read_write' ? 'read_write 读写' : tab.isBorrowed ? 'read_only 只读' : '',
        ].filter(Boolean).join(' '),
        run: async () => {
          await api.tabs?.update?.(tab.tabId, { active: true });
          if (Number.isInteger(tab.windowId) && typeof api.windows?.update === 'function') {
            await api.windows.update(tab.windowId, { focused: true }).catch(() => {});
          }
          showActionToast(tMsg('cmd_toast_tab_switched', copy.cmdToastTabSwitched, [title]));
        },
      };
    });
  }

  function buildWorkflowItems() {
    const enterKbd = tMsg('cmd_kbd_enter', copy.cmdKbdEnter);
    const copyLbl = tMsg('cmd_badge_copy', copy.cmdBadgeCopy);
    const openLbl = tMsg('cmd_badge_open', copy.cmdBadgeOpen);
    const recLbl = tMsg('cmd_badge_recording', copy.cmdBadgeRecording);
    const items = [];

    const rec = latestStatus?.recording;
    if (rec) {
      items.push({
        id: 'cmd-wf-active-rec',
        mode: 'workflows',
        badge: '●',
        title: tMsg('cmd_wf_rec_active_title', copy.cmdWfRecActiveTitle),
        desc: [rec.origin, rec.recordingId].filter(Boolean).join(' · '),
        meta: recLbl,
        metaTone: 'danger',
        kbd: enterKbd,
        keywords: `recording active demo session rec 录制 示范 会话 ${rec.origin || ''} ${rec.recordingId || ''}`,
        run: async () => {
          selectTab('workflows', { manual: true });
          byId('workflow-live-summary')?.scrollIntoView?.({ block: 'nearest' });
        },
      });
    }

    // Dynamic workflows/recipes if surfaced by status payload
    const dynamicList = [
      ...(Array.isArray(latestStatus?.workflows) ? latestStatus.workflows : []),
      ...(Array.isArray(latestStatus?.recipes) ? latestStatus.recipes : []),
    ];
    for (let i = 0; i < dynamicList.length; i++) {
      const wf = dynamicList[i];
      if (!wf || typeof wf !== 'object') continue;
      const wfTitle = String(wf.title || wf.name || wf.id || `Workflow ${i + 1}`);
      const wfDesc = [wf.origin, wf.summary || wf.description].filter(Boolean).join(' · ');
      const wfPrompt = typeof wf.prompt === 'string' && wf.prompt.trim()
        ? wf.prompt.trim()
        : (typeof wf.trigger === 'string' && wf.trigger.trim() ? wf.trigger.trim() : '');
      items.push({
        id: `cmd-wf-dyn-${wf.id || i}`,
        mode: 'workflows',
        badge: '@',
        title: wfTitle,
        desc: wfDesc || tMsg('cmd_wf_workbench_desc', copy.cmdWfWorkbenchDesc),
        meta: wfPrompt ? copyLbl : openLbl,
        metaTone: 'accent',
        kbd: enterKbd,
        keywords: `workflow recipe 工作流 配方 ${wfTitle} ${wfDesc} ${wfPrompt}`,
        run: async () => {
          if (wfPrompt) {
            const ok = await copyTextAction(wfPrompt);
            showActionToast(ok
              ? tMsg('cmd_toast_recipe_copied', copy.cmdToastRecipeCopied, [wfTitle])
              : copy.diagCopyFailed);
          } else {
            selectTab('workflows', { manual: true });
            byId('workflow-workbench-card')?.scrollIntoView?.({ block: 'nearest' });
          }
        },
      });
    }

    // Workbench section jump entry matching Tab 2 workflow-workbench-card
    items.push({
      id: 'cmd-wf-workbench',
      mode: 'workflows',
      badge: '@',
      title: tMsg('cmd_wf_workbench_title', copy.cmdWfWorkbenchTitle),
      desc: tMsg('cmd_wf_workbench_desc', copy.cmdWfWorkbenchDesc),
      meta: openLbl,
      metaTone: '',
      kbd: enterKbd,
      keywords: 'workflow recipe replay guide steps recording 工作流 配方 说明 回放 参数',
      run: async () => {
        selectTab('workflows', { manual: true });
        byId('workflow-workbench-card')?.scrollIntoView?.({ block: 'nearest' });
        byId('workflow-copy-guide')?.focus?.();
      },
    });

    // Trusted HTTPS site workflow trigger entries
    const trustedObj = latestStatus?.policy?.trustedOrigins && typeof latestStatus.policy.trustedOrigins === 'object'
      ? latestStatus.policy.trustedOrigins
      : {};
    for (const entry of Object.values(trustedObj)) {
      if (!entry?.origin) continue;
      const siteOrigin = entry.origin;
      const promptText = copy.cmdWfTrustedSitePrompt(siteOrigin);
      items.push({
        id: `cmd-wf-site-${siteOrigin}`,
        mode: 'workflows',
        badge: '@',
        title: siteOrigin,
        desc: tMsg('cmd_wf_trusted_site_desc', copy.cmdWfTrustedSiteDesc),
        meta: copyLbl,
        metaTone: 'accent',
        kbd: enterKbd,
        keywords: `trusted site origin recipe workflow https 受信 站点 配方 工作流 ${siteOrigin}`,
        run: async () => {
          const ok = await copyTextAction(promptText);
          const msg = ok
            ? tMsg('cmd_toast_recipe_copied', copy.cmdToastRecipeCopied, [siteOrigin])
            : copy.diagCopyFailed;
          if (byId('workflow-copy-feedback')) byId('workflow-copy-feedback').textContent = msg;
          showActionToast(msg);
        },
      });
    }

    // Built-in demonstration & workflow recipes (copy trigger prompt)
    const builtInRecipes = [
      {
        id: 'cmd-wf-recipe-demo',
        titleKey: 'cmd_wf_recipe_demo_title', titleFb: copy.cmdWfRecipeDemoTitle,
        descKey: 'cmd_wf_recipe_demo_desc', descFb: copy.cmdWfRecipeDemoDesc,
        promptKey: 'cmd_wf_recipe_demo_prompt', promptFb: copy.cmdWfRecipeDemoPrompt,
        keywords: 'recipe demo record workflow capture clicks same origin 配方 示范 录制 工作流 同源',
      },
      {
        id: 'cmd-wf-recipe-extract',
        titleKey: 'cmd_wf_recipe_extract_title', titleFb: copy.cmdWfRecipeExtractTitle,
        descKey: 'cmd_wf_recipe_extract_desc', descFb: copy.cmdWfRecipeExtractDesc,
        promptKey: 'cmd_wf_recipe_extract_prompt', promptFb: copy.cmdWfRecipeExtractPrompt,
        keywords: 'recipe extract table list scrape read only summary 配方 采集 提取 表格 列表 只读 汇总',
      },
      {
        id: 'cmd-wf-recipe-form',
        titleKey: 'cmd_wf_recipe_form_title', titleFb: copy.cmdWfRecipeFormTitle,
        descKey: 'cmd_wf_recipe_form_desc', descFb: copy.cmdWfRecipeFormDesc,
        promptKey: 'cmd_wf_recipe_form_prompt', promptFb: copy.cmdWfRecipeFormPrompt,
        keywords: 'recipe form fill prefill submit confirm guard class b 配方 表单 预填 填写 提交 确认 护栏',
      },
      {
        id: 'cmd-wf-recipe-compare',
        titleKey: 'cmd_wf_recipe_compare_title', titleFb: copy.cmdWfRecipeCompareTitle,
        descKey: 'cmd_wf_recipe_compare_desc', descFb: copy.cmdWfRecipeCompareDesc,
        promptKey: 'cmd_wf_recipe_compare_prompt', promptFb: copy.cmdWfRecipeComparePrompt,
        keywords: 'recipe multi tab borrow compare diff return 配方 多标签 借用 跨页 比对 对比 汇总',
      },
    ];
    for (const r of builtInRecipes) {
      const title = tMsg(r.titleKey, r.titleFb);
      const desc = tMsg(r.descKey, r.descFb);
      const promptText = tMsg(r.promptKey, r.promptFb);
      items.push({
        id: r.id,
        mode: 'workflows',
        badge: '@',
        title,
        desc,
        meta: copyLbl,
        metaTone: '',
        kbd: enterKbd,
        keywords: r.keywords,
        run: async () => {
          const ok = await copyTextAction(promptText);
          const msg = ok
            ? tMsg('cmd_toast_recipe_copied', copy.cmdToastRecipeCopied, [title])
            : copy.diagCopyFailed;
          if (byId('workflow-copy-feedback')) byId('workflow-copy-feedback').textContent = msg;
          showActionToast(msg);
        },
      });
    }
    return items;
  }

  function syncPaletteActiveOption() {
    const list = byId('cmd-palette-list');
    const input = byId('cmd-palette-input');
    if (!list) return;
    let activeId = '';
    for (let i = 0; i < list.children.length; i++) {
      const li = list.children[i];
      const selected = i === paletteSelectedIndex;
      li.setAttribute('aria-selected', String(selected));
      li.classList.toggle('is-active', selected);
      if (selected) {
        activeId = li.id;
        li.scrollIntoView?.({ block: 'nearest' });
      }
    }
    if (input) {
      if (activeId) input.setAttribute('aria-activedescendant', activeId);
      else if (typeof input.removeAttribute === 'function') input.removeAttribute('aria-activedescendant');
      else input.setAttribute('aria-activedescendant', '');
    }
  }

  function renderPalette({ resetIndex = false } = {}) {
    const input = byId('cmd-palette-input');
    const list = byId('cmd-palette-list');
    const emptyEl = byId('cmd-palette-empty');
    const prefixEl = byId('cmd-mode-prefix');
    const sectionEl = byId('cmd-palette-section');
    if (!input || !list) return;

    const parsed = parseCommandQuery(input.value);
    if (!workflowsEnabled && parsed.mode === 'workflows') {
      parsed.mode = 'commands';
      parsed.query = input.value.trim();
    }
    paletteMode = parsed.mode;
    const displayPrefix = parsed.mode === 'tabs' ? '#' : parsed.mode === 'workflows' ? '@' : '>';
    if (prefixEl) prefixEl.textContent = displayPrefix;

    for (const chip of doc.querySelectorAll('[data-cmd-mode]')) {
      chip.setAttribute('aria-pressed', String(chip.dataset.cmdMode === parsed.mode));
    }

    const candidates = parsed.mode === 'tabs'
      ? buildTabItems()
      : parsed.mode === 'workflows'
        ? buildWorkflowItems()
        : buildCommandItems();

    const scored = [];
    for (let idx = 0; idx < candidates.length; idx++) {
      const item = candidates[idx];
      const match = scoreFuzzyMatch(parsed.query, {
        primary: item.title,
        secondary: item.desc,
        keywords: item.keywords,
      });
      if (match.matched) scored.push({ item, score: match.score, idx });
    }
    scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
    paletteItems = scored.map(entry => entry.item);

    if (resetIndex) paletteSelectedIndex = 0;
    else if (paletteSelectedIndex >= paletteItems.length) paletteSelectedIndex = Math.max(0, paletteItems.length - 1);

    const sectionTitle = parsed.mode === 'tabs'
      ? tMsg('cmd_section_tabs', copy.cmdSectionTabs)
      : parsed.mode === 'workflows'
        ? tMsg('cmd_section_workflows', copy.cmdSectionWorkflows)
        : tMsg('cmd_section_commands', copy.cmdSectionCommands);
    if (sectionEl) sectionEl.textContent = `${sectionTitle} · ${paletteItems.length}`;

    list.replaceChildren();
    if (!paletteItems.length) {
      if (emptyEl) {
        emptyEl.textContent = parsed.mode === 'tabs'
          ? tMsg('cmd_empty_tabs', copy.cmdEmptyTabs)
          : parsed.mode === 'workflows'
            ? tMsg('cmd_empty_workflows', copy.cmdEmptyWorkflows)
            : tMsg('cmd_empty_commands', copy.cmdEmptyCommands);
        emptyEl.hidden = false;
      }
      if (typeof input.removeAttribute === 'function') input.removeAttribute('aria-activedescendant');
      else input.setAttribute('aria-activedescendant', '');
      return;
    }

    if (emptyEl) emptyEl.hidden = true;
    for (let i = 0; i < paletteItems.length; i++) {
      const item = paletteItems[i];
      const li = doc.createElement('li');
      li.id = `cmd-opt-${i}`;
      li.className = i === paletteSelectedIndex ? 'cmd-item is-active' : 'cmd-item';
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', String(i === paletteSelectedIndex));
      li.setAttribute('data-cmd-id', item.id);
      li.setAttribute('data-cmd-mode', item.mode);

      const badge = doc.createElement('span');
      badge.className = 'cmd-item-badge';
      badge.setAttribute('aria-hidden', 'true');
      badge.textContent = item.badge || displayPrefix;

      const main = doc.createElement('span');
      main.className = 'cmd-item-main';
      const titleEl = doc.createElement('strong');
      titleEl.className = 'cmd-item-title';
      titleEl.textContent = item.title;
      const descEl = doc.createElement('small');
      descEl.className = 'cmd-item-desc';
      descEl.textContent = item.desc;
      main.append(titleEl, descEl);

      const right = doc.createElement('span');
      right.className = 'cmd-item-right';
      if (item.meta) {
        const metaEl = doc.createElement('span');
        metaEl.className = item.metaTone === 'danger'
          ? 'cmd-item-meta meta-danger'
          : item.metaTone === 'accent'
            ? 'cmd-item-meta meta-accent'
            : 'cmd-item-meta';
        metaEl.textContent = item.meta;
        right.append(metaEl);
      }
      const kbd = doc.createElement('kbd');
      kbd.className = 'cmd-kbd';
      kbd.textContent = item.kbd || tMsg('cmd_kbd_enter', copy.cmdKbdEnter);
      right.append(kbd);

      li.append(badge, main, right);
      const indexCopy = i;
      li.addEventListener('mouseenter', () => {
        if (paletteSelectedIndex !== indexCopy) {
          paletteSelectedIndex = indexCopy;
          syncPaletteActiveOption();
        }
      });
      li.addEventListener('click', event => {
        if (event && event.isTrusted === false) return;
        paletteSelectedIndex = indexCopy;
        return executeSelectedPaletteItem();
      });
      list.append(li);
    }
    syncPaletteActiveOption();
  }

  function getPaletteFocusableElements() {
    const dialog = byId('cmd-palette-dialog');
    if (!dialog) return [];
    const out = [];
    const focusableTags = new Set(['INPUT', 'BUTTON', 'SELECT', 'TEXTAREA', 'A']);
    const walk = node => {
      if (!node || node.hidden === true) return;
      const tag = String(node.tagName || '').toUpperCase();
      if (focusableTags.has(tag) && node.disabled !== true && node.tabIndex !== -1) {
        out.push(node);
      }
      const kids = node.children || [];
      for (let i = 0; i < kids.length; i++) walk(kids[i]);
    };
    walk(dialog);
    return out;
  }

  function setMainInert(inertValue) {
    const mainEl = doc.querySelector?.('main');
    if (!mainEl) return;
    try { mainEl.inert = Boolean(inertValue); } catch { }
    if (inertValue) mainEl.setAttribute?.('aria-hidden', 'true');
    else mainEl.removeAttribute?.('aria-hidden');
  }

  function openCommandPalette(initialValue = '') {
    const backdrop = byId('cmd-palette-backdrop');
    const input = byId('cmd-palette-input');
    if (!backdrop || !input) return;
    if (!paletteOpen) {
      previousFocusEl = doc.activeElement || byId('cmd-palette-trigger');
    }
    paletteOpen = true;
    setMainInert(true);
    backdrop.hidden = false;
    input.value = typeof initialValue === 'string' ? initialValue : '';
    input.setAttribute('aria-expanded', 'true');
    renderPalette({ resetIndex: true });
    input.focus?.();
    if (typeof input.setSelectionRange === 'function') {
      const len = input.value.length;
      try { input.setSelectionRange(len, len); } catch { }
    }
    void refreshPaletteTabs();
  }

  function closeCommandPalette({ restoreFocus = true } = {}) {
    if (!paletteOpen) return;
    paletteOpen = false;
    setMainInert(false);
    const backdrop = byId('cmd-palette-backdrop');
    const input = byId('cmd-palette-input');
    if (backdrop) backdrop.hidden = true;
    if (input) {
      input.setAttribute('aria-expanded', 'false');
      if (typeof input.removeAttribute === 'function') input.removeAttribute('aria-activedescendant');
      else input.setAttribute('aria-activedescendant', '');
    }
    if (restoreFocus && previousFocusEl && typeof previousFocusEl.focus === 'function') {
      previousFocusEl.focus();
    }
    previousFocusEl = null;
  }

  function movePaletteSelection(delta) {
    if (!paletteItems.length) return;
    paletteSelectedIndex = (paletteSelectedIndex + delta + paletteItems.length) % paletteItems.length;
    syncPaletteActiveOption();
  }

  async function executeSelectedPaletteItem() {
    const item = paletteItems[paletteSelectedIndex];
    if (!item || typeof item.run !== 'function') return false;
    const savedPrev = previousFocusEl;
    closeCommandPalette({ restoreFocus: false });
    await item.run();
    const curActive = doc.activeElement;
    if ((!curActive || curActive === doc.body) && savedPrev && typeof savedPrev.focus === 'function') {
      savedPrev.focus();
    }
    return true;
  }

  function onGlobalKeydown(event) {
    if (event?.isComposing === true || event?.keyCode === 229 || event?.key === 'Process') return;
    const key = String(event?.key || '');
    const lower = key.toLowerCase();
    if ((event?.ctrlKey || event?.metaKey) && !event?.altKey && lower === 'k') {
      event.preventDefault?.();
      if (paletteOpen) closeCommandPalette();
      else openCommandPalette('');
      return;
    }
    if (paletteOpen && key === 'Escape') {
      event.preventDefault?.();
      closeCommandPalette();
      return;
    }
    if (paletteOpen && key === 'Tab') {
      const focusables = getPaletteFocusableElements();
      if (focusables.length) {
        const cur = doc.activeElement;
        const idx = focusables.indexOf(cur);
        const nextIdx = event?.shiftKey
          ? (idx <= 0 ? focusables.length - 1 : idx - 1)
          : (idx < 0 || idx >= focusables.length - 1 ? 0 : idx + 1);
        event.preventDefault?.();
        focusables[nextIdx]?.focus?.();
      }
      return;
    }
    if (paletteOpen && (key === 'ArrowDown' || key === 'ArrowUp')) {
      const cmdInput = byId('cmd-palette-input');
      if (event?.target !== cmdInput) {
        event.preventDefault?.();
        movePaletteSelection(key === 'ArrowDown' ? 1 : -1);
      }
      return;
    }
    if (!paletteOpen && !event?.ctrlKey && !event?.metaKey && !event?.altKey && key === '/') {
      const targetEl = event?.target && event.target !== doc ? event.target : doc.activeElement;
      if (isEditableElement(targetEl) || isEditableElement(doc.activeElement)) return;
      event.preventDefault?.();
      openCommandPalette('');
    }
  }

  function bindEvents() {
    // Command Palette trigger, input, chips, backdrop & global hotkeys
    byId('cmd-palette-trigger')?.addEventListener('click', event => {
      if (event && event.isTrusted === false) return;
      if (paletteOpen) closeCommandPalette();
      else openCommandPalette('');
    });
    byId('cmd-palette-close')?.addEventListener('click', () => closeCommandPalette());
    byId('cmd-palette-backdrop')?.addEventListener('click', event => {
      if (event?.target === byId('cmd-palette-backdrop')) closeCommandPalette();
    });
    const cmdInput = byId('cmd-palette-input');
    cmdInput?.addEventListener('compositionstart', () => {
      paletteImeComposing = true;
    });
    cmdInput?.addEventListener('compositionend', () => {
      paletteImeComposing = false;
      paletteLastCompositionEndAt = Date.now();
    });
    cmdInput?.addEventListener('input', () => {
      const parsed = parseCommandQuery(cmdInput.value);
      renderPalette({ resetIndex: true });
      if (parsed.mode === 'tabs') void refreshPaletteTabs();
    });
    cmdInput?.addEventListener('keydown', event => {
      if (paletteImeComposing || event?.isComposing === true || event?.keyCode === 229 || event?.key === 'Process') {
        return;
      }
      const key = String(event?.key || '');
      if (key === 'Enter' && paletteLastCompositionEndAt && (Date.now() - paletteLastCompositionEndAt) <= 40) {
        return;
      }
      if (key === 'ArrowDown') {
        event.preventDefault?.();
        movePaletteSelection(1);
      } else if (key === 'ArrowUp') {
        event.preventDefault?.();
        movePaletteSelection(-1);
      } else if (key === 'Enter') {
        event.preventDefault?.();
        return executeSelectedPaletteItem();
      } else if (key === 'Escape') {
        event.preventDefault?.();
        closeCommandPalette();
      }
    });
    const modePrefixMap = { commands: '>', tabs: '#', workflows: '@' };
    for (const chip of doc.querySelectorAll('[data-cmd-mode]')) {
      chip.addEventListener('click', () => {
        const mode = chip.dataset.cmdMode;
        const prefix = modePrefixMap[mode] || '>';
        const parsed = parseCommandQuery(cmdInput?.value || '');
        if (cmdInput) {
          cmdInput.value = parsed.query ? `${prefix} ${parsed.query}` : prefix;
          cmdInput.focus?.();
        }
        renderPalette({ resetIndex: true });
        if (mode === 'tabs') void refreshPaletteTabs();
      });
    }
    doc.addEventListener?.('keydown', onGlobalKeydown);

    // 4-Tab click & keyboard navigation
    const tabList = byId('companion-tabs');
    for (const key of tabOrder) {
      byId('tab-btn-' + key)?.addEventListener('click', () => selectTab(key, { manual: true }));
    }
    tabList?.addEventListener('keydown', event => {
      const idx = tabOrder.indexOf(activeTab);
      if (idx < 0) return;
      let nextIdx = -1;
      if (event.key === 'ArrowRight') nextIdx = (idx + 1) % tabOrder.length;
      else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + tabOrder.length) % tabOrder.length;
      else if (event.key === 'Home') nextIdx = 0;
      else if (event.key === 'End') nextIdx = tabOrder.length - 1;
      if (nextIdx >= 0) {
        event.preventDefault?.();
        selectTab(tabOrder[nextIdx], { focusButton: true, manual: true });
      }
    });

    // Tab 1 buttons
    byId('diverged-btn-focus')?.addEventListener('click', async event => {
      if (event && event.isTrusted === false) return;
      const workingTabId = latestStatus?.activeTabDiverged?.workingTabId;
      const res = await send({
        type: 'focusWorkingTab',
        ...(Number.isInteger(workingTabId) ? { tabId: workingTabId } : {}),
      }).catch(() => null);
      if (res?.ok) {
        showActionToast(tMsg('live_diverged_focused_toast', copy.divergedFocusedToast));
      } else if (latestStatus?.handoff?.active || latestStatus?.handoff?.privacyCurtain) {
        const msg = buildHandoffActionMessage('focus', latestStatus.handoff);
        const fbRes = await send(msg).catch(() => null);
        if (fbRes?.ok) {
          showActionToast(tMsg('live_diverged_focused_toast', copy.divergedFocusedToast));
        } else if (isStaleRevisionResult(fbRes) && fbRes?.handoff && typeof fbRes.handoff === 'object') {
          latestStatus = { ...(latestStatus || {}), handoff: fbRes.handoff };
        }
      }
      await refresh();
    });
    byId('diverged-btn-pause')?.addEventListener('click', async event => {
      if (event && event.isTrusted === false) return;
      await send({ type: 'allow', value: false }).catch(() => null);
      showActionToast(tMsg('live_diverged_paused_toast', copy.divergedPausedToast));
      await refresh();
    });
    byId('live-resume-cancel')?.addEventListener('click', async event => {
      if (event && event.isTrusted === false) return;
      await send({ type: 'resume-after-cancel' });
      await refresh();
    });
    byId('live-reconnect-btn')?.addEventListener('click', async event => {
      if (event && event.isTrusted === false) return;
      await reconnectOrEnableAction({ triggerBtn: byId('live-reconnect-btn') });
    });
    byId('live-stop-task')?.addEventListener('click', async event => {
      if (event && event.isTrusted === false) return;
      await send({ type: 'stop' });
      await refresh();
    });
    byId('live-refresh-btn')?.addEventListener('click', () => { void refresh(); });

    async function focusHandoffTargetAction() {
      const btn = byId('handoff-btn-focus');
      if (btn) btn.disabled = true;
      let staleRefreshed = false;
      let focused = false;
      let actionFailed = false;
      try {
        const initialHandoff = latestStatus?.handoff;
        const initialTabId = resolveHandoffFocusTabId(initialHandoff, latestStatus);
        const msg = buildHandoffActionMessage('focus', initialHandoff);
        let handoffRes = null;
        try {
          handoffRes = await send(msg);
        } catch (err) {
          if (isStaleRevisionError(err)) {
            staleRefreshed = true;
            clearHandoffPending();
          } else {
            handoffRes = { ok: false, error: err?.code || err?.message || 'HANDOFF_FAILED' };
          }
        }
        if (isStaleRevisionResult(handoffRes)) {
          staleRefreshed = true;
          clearHandoffPending();
          if (handoffRes?.handoff && typeof handoffRes.handoff === 'object') {
            latestStatus = { ...(latestStatus || {}), handoff: handoffRes.handoff };
            await renderHandoff(handoffRes.handoff, latestStatus?.pendingConfirmation);
          }
          await refresh();
        } else if (handoffRes?.ok && handoffRes.focused === true) {
          focused = true;
        }

        const targetTabId = resolveHandoffFocusTabId(latestStatus?.handoff, latestStatus) ?? initialTabId;
        if (!focused && Number.isInteger(targetTabId)) {
          const focusRes = await send({ type: 'focusWorkingTab', tabId: targetTabId }).catch(() => null);
          if (focusRes?.ok) focused = true;
        }

        if (focused || handoffRes?.ok) {
          showActionToast(copy.handoffSent('focus'));
        } else if (!staleRefreshed) {
          actionFailed = true;
        }
      } finally {
        if (btn) btn.disabled = false;
        await refresh();
        if (staleRefreshed) {
          if (handoffPending) clearHandoffPending();
          if (classifyHandoffCard(latestStatus?.handoff).kind === 'idle' && byId('handoff-result')) {
            byId('handoff-result').textContent = '';
          }
        } else if (actionFailed && byId('handoff-result')) {
          byId('handoff-result').textContent = copy.handoffFailed;
        }
      }
    }

    const bindHandoffBtn = (id, op) => {
      byId(id)?.addEventListener('click', async event => {
        if (event && event.isTrusted === false) return;
        if (op === 'focus') {
          await focusHandoffTargetAction();
          return;
        }
        if (handoffPending?.inFlight) return;
        const currentHandoff = latestStatus?.handoff;
        setHandoffPending(op, currentHandoff);
        let staleRefreshed = false;
        let staleHandoff = null;
        let actionFailed = false;
        let failureError = '';
        let accepted = false;
        try {
          const msg = buildHandoffActionMessage(op, currentHandoff, latestStatus?.pendingConfirmation);
          const res = await send(msg);
          if (isStaleRevisionResult(res)) {
            staleRefreshed = true;
            if (res?.handoff && typeof res.handoff === 'object') {
              staleHandoff = res.handoff;
              latestStatus = { ...(latestStatus || {}), handoff: res.handoff };
            }
          } else if (res?.ok === true) {
            accepted = true;
            showActionToast(copy.handoffSent(op));
          } else {
            actionFailed = true;
            failureError = res?.error || '';
          }
        } catch (err) {
          if (isStaleRevisionError(err)) {
            staleRefreshed = true;
          } else {
            actionFailed = true;
            failureError = err?.code || err?.message || '';
          }
        }
        if (accepted) {
          if (handoffPending) handoffPending.inFlight = false;
          // Keep optimistic pending state (buttons disabled, handoff_action_pending shown)
          // until the next DSH.handoffState update or the 5s timeout — no immediate refresh() snap-back.
          return;
        }
        clearHandoffPending();
        if (staleRefreshed && staleHandoff) {
          await renderHandoff(staleHandoff, latestStatus?.pendingConfirmation);
        }
        await refresh();
        if (staleRefreshed) {
          if (handoffPending) clearHandoffPending();
          if (classifyHandoffCard(latestStatus?.handoff).kind === 'idle' && byId('handoff-result')) {
            byId('handoff-result').textContent = '';
          }
        } else if (actionFailed) {
          const errMsg = failureError ? formatUiError(failureError, copy.handoffFailed) : copy.handoffFailed;
          if (byId('handoff-result')) byId('handoff-result').textContent = errMsg;
          showActionToast(errMsg);
        }
      });
    };
    bindHandoffBtn('handoff-btn-focus', 'focus');
    bindHandoffBtn('handoff-btn-complete', 'complete');
    bindHandoffBtn('handoff-btn-confirm', 'confirm_once');
    bindHandoffBtn('handoff-btn-takeover', 'takeover');
    bindHandoffBtn('handoff-btn-stop', 'stop');

    byId('live-single-tab-allow')?.addEventListener('click', async event => {
      if (event && event.isTrusted === false) return;
      if (!latestSingleTab?.requestId) return;
      const msg = Number.isInteger(windowId)
        ? { type: 'tab-access-allow', requestId: latestSingleTab.requestId, windowId }
        : { type: 'tab-access-allow', requestId: latestSingleTab.requestId };
      const res = await send(msg).catch(() => null);
      byId('live-single-tab-feedback').textContent = res?.allowed ? copy.singleTabApproved : copy.singleTabError;
      await refresh();
    });

    byId('live-return-all')?.addEventListener('click', async event => {
      if (event && event.isTrusted === false) return;
      await returnAllBorrowedTabsAction();
    });

    byId('live-context-enable-perm')?.addEventListener('click', async event => {
      if (event && event.isTrusted === false) return;
      const btn = byId('live-context-enable-perm');
      if (btn) btn.disabled = true;
      try {
        const granted = await api.permissions?.request?.({ permissions: ['contextMenus'] });
        const permLabel = copy.permShortNames?.contextMenus || copy.permLabels.contextMenus;
        byId('live-context-feedback').textContent = granted
          ? copy.permUpdated(permLabel, true)
          : copy.permDenied(permLabel);
      } catch {
        byId('live-context-feedback').textContent = copy.failed;
      } finally {
        if (btn) btn.disabled = false;
        await refresh();
      }
    });

    // Tab 2 buttons
    byId('workflow-consent-allow')?.addEventListener('click', async event => {
      if (event && event.isTrusted === false) return;
      await approveRecordConsentAction();
    });
    byId('workflow-start-btn')?.addEventListener('click', async event => {
      if (event && event.isTrusted === false) return;
      await startDemoRecordingAction();
    });
    byId('workflow-stop-btn')?.addEventListener('click', async event => {
      if (event && event.isTrusted === false) return;
      await stopDemoRecordingAction();
    });
    byId('workflow-copy-guide')?.addEventListener('click', async event => {
      if (event && event.isTrusted === false) return;
      const guide = [copy.workflowWorkbenchHeading, copy.workflowStep1, copy.workflowStep2, copy.workflowStep3].join('\n');
      const ok = await copyTextAction(guide);
      byId('workflow-copy-feedback').textContent = ok ? copy.workflowCopyDone : copy.diagCopyFailed;
    });

    // Tab 4: Policy mode switcher
    for (const radio of doc.querySelectorAll('input[name="policy-mode"]')) {
      radio.addEventListener('change', async event => {
        if (event && event.isTrusted === false) return;
        await setPolicyModeAction(radio.value);
      });
    }

    byId('settings-circuit-reset')?.addEventListener('click', async event => {
      if (event && event.isTrusted === false) return;
      if (!circuitState.tripped) return;
      const resetBtn = byId('settings-circuit-reset');
      if (resetBtn) resetBtn.disabled = true;
      try {
        const res = await send({ type: 'policy-reset-circuit-breaker', hostSessionId: circuitState.sessionKey || 'default' }).catch(() => null);
        if (res?.ok) {
          circuitState = res.circuitBreaker && typeof res.circuitBreaker === 'object'
            ? {
                tripped: Boolean(res.circuitBreaker.tripped),
                consecutiveDenials: Number.isInteger(res.circuitBreaker.consecutiveDenials) ? res.circuitBreaker.consecutiveDenials : 0,
                sessionKey: String(res.circuitBreaker.sessionKey || circuitState.sessionKey || 'default'),
                effectiveMode: res.circuitBreaker.effectiveMode,
              }
            : { tripped: false, consecutiveDenials: 0, sessionKey: circuitState.sessionKey || 'default' };
          byId('settings-policy-feedback').textContent = copy.circuitResetDone;
          renderPolicyAndTrusted(latestStatus?.policy);
        } else {
          byId('settings-policy-feedback').textContent = copy.failed;
        }
      } finally {
        await refresh();
      }
    });

    // Tab 4: Trusted HTTPS origin form
    byId('trusted-origin-form')?.addEventListener('submit', async event => {
      event?.preventDefault?.();
      if (event && event.isTrusted === false) return;
      const input = byId('trusted-origin-input');
      const ttlSelect = byId('trusted-origin-ttl');
      const feedback = byId('trusted-origin-feedback');
      const check = validateTrustedHttpsOrigin(input.value);
      if (!check.ok) {
        feedback.textContent = copy[check.errorKey] || copy.trustedErrMalformed;
        return;
      }
      const ttlMs = Number(ttlSelect?.value) || 86400000;
      const res = await send({ type: 'policy-add-trusted-origin', origin: check.origin, ttlMs }).catch(() => null);
      if (res?.ok) {
        input.value = '';
        feedback.textContent = copy.trustedAdded(res.entry?.origin || check.origin);
      } else {
        feedback.textContent = formatUiError(res?.error);
      }
      await refresh();
    });

    byId('trusted-revoke-all')?.addEventListener('click', async event => {
      if (event && event.isTrusted === false) return;
      const res = await send({ type: 'policy-revoke-all-trusted-origins' }).catch(() => null);
      byId('trusted-origin-feedback').textContent = res?.ok
        ? copy.trustedRevokedAll(res.revokedCount ?? 0)
        : copy.failed;
      await refresh();
    });

    // Tab 4: Optional permission switches (directly inside user gesture)
    for (const toggle of doc.querySelectorAll('input[data-opt-perm]')) {
      if (toggle.disabled) continue;
      const perm = toggle.dataset.optPerm;
      toggle.addEventListener('change', async event => {
        if (event && event.isTrusted === false) return;
        const want = toggle.checked;
        toggle.disabled = true;
        try {
          const permLabel = copy.permShortNames?.[perm] || copy.permLabels?.[perm] || perm;
          if (want) {
            const granted = await api.permissions.request({ permissions: [perm] });
            byId('settings-perms-feedback').textContent = granted
              ? copy.permUpdated(permLabel, true)
              : copy.permDenied(permLabel);
          } else {
            if (perm === 'contextMenus' && api.contextMenus?.remove) {
              await api.contextMenus.remove('dsh-find-pages').catch(() => {});
              await api.contextMenus.remove('dsh-send-context').catch(() => {});
            }
            await api.permissions.remove({ permissions: [perm] });
            byId('settings-perms-feedback').textContent = copy.permUpdated(permLabel, false);
          }
        } catch {
          byId('settings-perms-feedback').textContent = copy.failed;
        } finally {
          await refreshOptionalPermissions();
          toggle.disabled = false;
          if (latestStatus) renderDiagnostics(latestStatus);
        }
      });
    }

    // Tab 4: Diagnostics reconnect, refresh & sanitized copy
    byId('diag-reconnect-btn')?.addEventListener('click', async event => {
      if (event && event.isTrusted === false) return;
      await reconnectOrEnableAction({ triggerBtn: byId('diag-reconnect-btn') });
    });
    byId('diag-refresh-btn')?.addEventListener('click', () => { void refresh(); });
    byId('diag-copy-btn')?.addEventListener('click', async event => {
      if (event && event.isTrusted === false) return;
      try {
        await win?.navigator?.clipboard?.writeText(buildDiagnosticsSnapshotText());
        byId('diag-copy-feedback').textContent = copy.diagCopyDone;
      } catch {
        byId('diag-copy-feedback').textContent = copy.diagCopyFailed;
      }
    });

    // Live updates from service worker (debounce bursty `changed` notifications to preserve focus)
    const scheduleDebouncedRefresh = () => {
      if (typeof setTimeout !== 'function') {
        void refresh();
        return;
      }
      if (changedDebounceTimer) clearTimeout(changedDebounceTimer);
      changedDebounceTimer = setTimeout(() => {
        changedDebounceTimer = null;
        void refresh();
      }, 120);
    };
    api.runtime.onMessage?.addListener?.(message => {
      if (message?.type === 'changed' && Object.hasOwn(message, 'activeTabDiverged')) {
        renderDivergedBanner({ activeTabDiverged: message.activeTabDiverged });
      }
      if (message?.type === 'changed') {
        scheduleDebouncedRefresh();
      } else if (message?.type === 'handoff-state-changed') {
        clearHandoffPending();
        if (changedDebounceTimer) { clearTimeout(changedDebounceTimer); changedDebounceTimer = null; }
        void refresh();
      } else if (message?.type === 'recording-draft-saved' && message?.draft && typeof message.draft === 'object') {
        const stepCount = Number.isInteger(message.draft.stepCount) && message.draft.stepCount >= 0 ? message.draft.stepCount : 0;
        latestRecordingDraft = {
          draftId: String(message.draft.draftId || ''),
          stepCount,
          savedAt: Number.isFinite(message.draft.savedAt) ? message.draft.savedAt : Date.now(),
        };
        const msg = tMsg('workflow_draft_saved', copy.workflowDraftSaved, [String(stepCount)]);
        renderRecordingDraftBanner(latestRecordingDraft, false);
        workflowAutoHintActive = false;
        if (byId('workflow-feedback')) byId('workflow-feedback').textContent = msg;
        showActionToast(msg, 5000);
        if (changedDebounceTimer) { clearTimeout(changedDebounceTimer); changedDebounceTimer = null; }
        void refresh();
      } else if (['context-inbox-changed', 'downloads-changed'].includes(message?.type)) {
        if (changedDebounceTimer) { clearTimeout(changedDebounceTimer); changedDebounceTimer = null; }
        void refresh();
      }
    });
    api.permissions?.onAdded?.addListener?.(() => { void refreshOptionalPermissions().then(() => { if (latestStatus) { renderContextInbox(latestStatus.contextInbox); renderDiagnostics(latestStatus); } }); });
    api.permissions?.onRemoved?.addListener?.(() => { void refreshOptionalPermissions().then(() => { if (latestStatus) { renderContextInbox(latestStatus.contextInbox); renderDiagnostics(latestStatus); } }); });
  }

  setStaticCopy();
  bindEvents();
  selectTab('live');
  if (typeof setInterval === 'function') {
    refreshTimer = setInterval(() => {
      if (latestStatus?.recording) {
        renderWorkflows(latestStatus);
        if (latestStatus.recording.deadline && Date.now() >= latestStatus.recording.deadline && !expiredRefreshTriggered) {
          expiredRefreshTriggered = true;
          void refresh();
        }
      }
    }, 1000);
  }

  return Object.freeze({
    refresh,
    selectTab,
    setLibraryBadge,
    buildDiagnosticsSnapshotText,
    openCommandPalette,
    closeCommandPalette,
    isCommandPaletteOpen: () => paletteOpen,
    destroy: () => {
      if (refreshTimer) clearInterval(refreshTimer);
      if (toastTimer) clearTimeout(toastTimer);
      if (changedDebounceTimer) clearTimeout(changedDebounceTimer);
      clearHandoffPending();
      setMainInert(false);
      doc.removeEventListener?.('keydown', onGlobalKeydown);
    },
    getActiveTab: () => activeTab,
  });
}

async function start() {
  const lang = /^zh\b/i.test(chrome.i18n.getUILanguage()) ? 'zh' : 'en';
  const copy = messages[lang];
  const byId = id => document.getElementById(id);
  const nav = byId('sources'), form = byId('search'), input = byId('query'), submit = byId('submit');
  const buttons = [...nav.querySelectorAll('button')], status = byId('status'), list = byId('results');
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  document.title = copy.companionTitle;
  byId('heading').textContent = copy.companionTitle;
  byId('privacy').textContent = copy.privacy;
  nav.setAttribute('aria-label', copy.sources);
  for (const button of buttons) button.textContent = copy[button.dataset.source];

  const windowId = await normalWindow(chrome).catch(() => null);
  if (windowId === null) {
    if (byId('tab-label-live')) byId('tab-label-live').textContent = copy.tabLive;
    if (byId('tab-label-workflows')) byId('tab-label-workflows').textContent = copy.tabWorkflows;
    if (byId('tab-label-library')) byId('tab-label-library').textContent = copy.tabLibrary;
    if (byId('tab-label-settings')) byId('tab-label-settings').textContent = copy.tabSettings;
    if (byId('live-status-text')) byId('live-status-text').textContent = copy.statePaused;
    status.textContent = copy.privateWindow;
    byId('panel-context-notice').textContent = copy.privateWindow;
    byId('panel-context-notice').hidden = false;
    return;
  }

  const companion = createCompanionController({ api: chrome, doc: document, win: window, lang, windowId });
  void companion.refresh();
  installReview(copy, windowId, hasPending => companion.setLibraryBadge(hasPending));

  void bindRecordingSettings(chrome, byId, copy);

  let source = 'bookmarks', sequence = 0, downloadListener, grantCheck = 0;
  const revoke = byId('revoke');
  async function showGrant() {
    const check = ++grantCheck, key = source;
    revoke.hidden = true;
    const granted = await chrome.permissions.contains({ permissions: [key] }).catch(() => false);
    if (grantCheck === check) {
      revoke.textContent = copy.revoke(copy[key]);
      revoke.hidden = !granted;
    }
  }
  function clear() {
    sequence++;
    if (downloadListener) chrome.downloads?.onChanged?.removeListener(downloadListener);
    downloadListener = undefined;
    list.replaceChildren();
    status.textContent = '';
  }
  function showForm() {
    form.hidden = !['history', 'bookmarks', 'downloads'].includes(source);
    byId('label').textContent = ({ history: copy.historyLabel, downloads: copy.downloadLabel })[source] || copy.bookmarkLabel;
    submit.textContent = source === 'bookmarks' && !input.value.trim() ? copy.show : copy.search;
  }
  function renderItem(item) {
    const row = document.createElement('li'), button = document.createElement('button');
    const title = document.createElement('strong'), address = document.createElement('small');
    button.type = 'button';
    button.className = 'result';
    title.dir = 'auto';
    title.textContent = item.title;
    address.textContent = item.url;
    button.append(title, address);
    button.addEventListener('click', async event => {
      if (!event.isTrusted || button.disabled) return;
      button.disabled = true;
      try {
        if (!await openPage(chrome, item.url, windowId)) status.textContent = copy.openFailed;
      } catch { status.textContent = copy.openFailed; }
      finally { button.disabled = false; }
    });
    row.append(button);
    return row;
  }
  function renderFile(item) {
    const execRisk = isExecutableDownloadRecord(item);
    const row = document.createElement('li'), title = document.createElement('strong');
    const path = document.createElement('small'), state = document.createElement('small');
    row.className = 'file';
    row.setAttribute('data-executable-risk', String(execRisk));
    title.dir = 'auto';
    title.textContent = item.title;
    path.dir = 'ltr';
    path.textContent = item.filename;
    state.textContent = ['complete', 'in_progress', 'interrupted', 'removed'].includes(item.state) ? copy[item.state] : copy.unknown;
    row.append(title, path, state);
    if (execRisk) {
      const warn = document.createElement('span');
      warn.className = 'pill pill-danger';
      warn.setAttribute('data-dl-risk-badge', 'executable');
      warn.textContent = copy.dlExecWarn;
      row.append(warn);
    }
    if (item.canReveal) {
      const reveal = document.createElement('button');
      reveal.type = 'button';
      reveal.textContent = copy.reveal;
      reveal.addEventListener('click', async event => {
        if (!event.isTrusted || reveal.disabled) return;
        reveal.disabled = true;
        try {
          if (!await showDownload(chrome, item, windowId)) status.textContent = copy.notAvailable;
        } catch { status.textContent = copy.notAvailable; }
        finally { reveal.disabled = false; }
      });
      row.append(reveal);
    }
    return row;
  }
  async function load() {
    clear();
    const request = sequence;
    status.textContent = copy.working;
    try {
      const { state, items = [] } = await findPages(chrome, source, input.value, windowId);
      if (request !== sequence) return;
      list.replaceChildren(...items.map(source === 'downloads' ? renderFile : renderItem));
      status.textContent = typeof copy[state] === 'function' ? copy[state](items.length) : copy[state];
      if (source === 'downloads' && items.length) {
        const listed = new Set(items.map(item => item.id));
        downloadListener = delta => {
          if (listed.has(delta.id) && (delta.state || delta.exists || delta.filename)) {
            clear();
            status.textContent = copy.changed;
          }
        };
        chrome.downloads.onChanged.addListener(downloadListener);
      }
    } catch { if (request === sequence) status.textContent = copy.failed; }
  }
  for (const button of buttons) button.addEventListener('click', event => {
    if (!event.isTrusted) return;
    clear();
    source = button.dataset.source;
    for (const other of buttons) other.setAttribute('aria-pressed', String(other === button));
    input.value = '';
    showForm(); void showGrant();
    if (form.hidden) void load();
    else input.focus();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (event.isTrusted) void load();
  });
  input.addEventListener('input', () => { clear(); showForm(); });
  revoke.addEventListener('click', async event => {
    if (!event.isTrusted || revoke.disabled) return;
    const key = source;
    revoke.disabled = true;
    try {
      if (await normalWindow(chrome) === windowId && await chrome.permissions.remove({ permissions: [key] }) && source === key) {
        clear(); status.textContent = copy.revoked(copy[key]);
      }
    } catch { if (source === key) status.textContent = copy.failed; }
    finally { revoke.disabled = false; void showGrant(); }
  });
  chrome.permissions.onAdded.addListener(change => { if (change.permissions?.includes(source)) void showGrant(); });
  chrome.permissions.onRemoved.addListener(change => { if (change.permissions?.includes(source)) { clear(); void showGrant(); } });
  document.addEventListener('visibilitychange', () => { if (document.hidden && source === 'downloads') clear(); });
  showForm(); void showGrant();
  nav.hidden = false;
}

if (typeof document !== 'undefined') void start();
