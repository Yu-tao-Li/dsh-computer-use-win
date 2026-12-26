# Privacy notice for Computer Use Win Browser Connector

This notice covers **Computer Use Win Browser Connector** 0.2.0–0.2.1 (**Computer Use Win 浏览器连接扩展**, package `dsh-computer-use-win`). Updated December 26, 2026.

## 0.2.1 · 标签页占用提示 / Tab status

扩展 0.2.1 搭配 Computer Use Win 0.7.3 或更高版本使用时，客户端可以在 Chrome、Edge 和 Firefox 的标签页列表中看到某个页面是否正由其他会话使用。这个标记只表示是否占用，不包含另一会话的标识或任务内容，也不会授予读取或操作页面的权限。0.2.1 没有新增浏览器权限。

With Computer Use Win 0.7.3 or later, clients listing tabs in Chrome, Edge or Firefox can see whether another session is using a tab. This indicator does not identify the other session, reveal its task or grant access to the page. Version 0.2.1 adds no browser permissions.

## Firefox · 简体中文

Firefox 版通过原生消息将获准的标签页接入本机的 Computer Use Win。使用前请先安装支持 Firefox 扩展的 Windows 端，确认你信任连接的 AI 客户端和所选模型服务商。不同客户端分别申请标签页权限，但共用同一份 Firefox 配置及网站登录状态。扩展不在隐私窗口中运行。

- Firefox 安装时会提示浏览活动（`browsingActivity`）和网站内容（`websiteContent`）。查找标签页和执行任务时，扩展会把所需的标签页信息、网址、标题、网页文字、控件信息或截图交给本机服务。例如，你让 AI 整理网页邮箱时，网页文字和截图可能包含姓名、邮箱地址和邮件正文。客户端可能转发给你选择的模型服务商，保存期限取决于该客户端和服务商。
- 网站访问权限用于在获准页面上读取内容和操作控件。你可以只允许读取，也可以允许读写。处理密码或验证码时请亲自操作。开启隐私幕布会暂停网页读取和截图。可随时停止任务、收回标签页或关闭连接。
- 资料库按需申请书签、历史记录、最近关闭的页面、常用网站或下载权限。分享书签还需允许书签数据（`bookmarksInfo`）。搜索结果先在本机预览，确认分享后才把选中项目发给客户端。开启下载权限后，服务还可收到与任务匹配的下载状态。
- 浏览器在本机保存连接开关、配置标识、权限模式及受信网站。临时网站授权仅在内存中有效，最长 30 分钟。可在 Firefox 的附加组件管理器里撤销权限或移除扩展。已经发给客户端的内容需在相应客户端或服务中管理。

## Firefox · English

The Firefox add-on connects approved tabs to Computer Use Win through native messaging on Windows. Use a companion build that supports the Firefox add-on. Check which AI clients and model providers you trust before connecting. Clients get separate tab approvals but share the Firefox profile and its signed-in accounts. The add-on is disabled in private windows.

- Firefox asks about browsing activity (`browsingActivity`) and website content (`websiteContent`) at installation. To find tabs and carry out tasks, the add-on sends relevant tab details, URLs, titles, page text, control information or screenshots to the local service. For example, if you ask your AI to summarize webmail, the page text and screenshots may include names, email addresses and messages. Your client may forward this data to your selected model provider. Their retention settings and policies apply.
- Website access lets the add-on read and interact with approved pages. Choose read-only or read-write access. Enter passwords and verification codes yourself. Privacy Curtain pauses page reading and screenshots. You can stop tasks, return tabs or turn off the connection at any time.
- Library requests optional access to bookmarks, history, recently closed pages, top sites or downloads as needed. Sharing bookmarks also requires bookmark data consent (`bookmarksInfo`). Preview results locally and confirm which items to share. With download access, the service can also receive status updates for downloads associated with a task.
- The browser stores the connection switch, profile identifier, permission mode and trusted sites locally. Temporary site grants stay in memory for up to 30 minutes. Revoke permissions or remove the add-on in Firefox Add-ons Manager. Manage data already sent to a client or provider with that service.

[Questions or feedback · 联系项目](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues)

## English

**Chrome and Edge**

### What the extension does

Computer Use Win Browser Connector connects Chrome or Edge to local Windows Computer Use services powered by Computer Use Win (`dsh-computer-use-win`), including **DeepSeek Harness** Desktop and standalone MCP AI clients (such as Antigravity, OpenClaw, Cursor, WorkBuddy, TRAE, and Qoder), and supports connecting multiple local AI clients to the same browser concurrently with per-client session and tab isolation. Chrome Web Store and developer-mode installations remain compatible with plugin `0.6.6+` (and Microsoft Edge Add-ons with `0.6.7+`) for core connectivity; the full `0.2.0` feature set (concurrent multi-client brokering, 3-tier access modes, same-origin session grants, task-scoped tab borrowing, 4-tab side panel, Class A/B risk gating, Privacy Curtain, and trusted-UI workflow recording) requires **`dsh-computer-use-win` `0.7.0` or later**. Install the plugin in DeepSeek Harness Desktop or configure your standalone MCP client, turn on **Browser extension** in Computer Use settings, and open the extension toolbar menu to verify the active local connection(s). [Windows desktop download](https://github.com/anywhere-labs/dsh-desktop/releases) · [Plugin installation and versions](https://github.com/Yu-tao-Li/dsh-computer-use-win)

The extension connects exclusively to the local Windows native messaging companion (`extension-host`) over a current-user authenticated Windows named pipe (HMAC challenge-response). It runs no remote code, performs zero dynamic JavaScript execution (`eval` / `new Function`), and keeps `incognito: "not_allowed"` (private/incognito windows are never accessed). For a store installation, the store-assigned extension ID must be listed in the companion's allowed origins.

### Permissions disclosure

- **Required permissions (7):**
  - `debugger`: attaches to explicitly authorized or DSH-opened tabs to inspect page structure, capture visible viewports, and execute packaged actions while DSH works on a task; detaches when idle or stopped.
  - `nativeMessaging`: communicates locally with the Windows `dsh-computer-use-win` companion host on the same computer (which brokers local DSH Desktop and standalone MCP clients over a current-user named pipe).
  - `tabs`: discovers eligible non-incognito tabs (stripping query strings, fragments, and embedded credentials) and coordinates tab focus, navigation checks, and task-scoped borrowing.
  - `storage`: stores the extension control switch, random profile ID, access-tier preferences, trusted HTTPS site list, and short-lived session leases in browser-local storage.
  - `tabGroups`: groups task-opened tabs into visual per-client tab groups (such as a blue **DSH** group or distinct colored groups for connected standalone clients) so they stay distinct from personal tabs.
  - `sidePanel`: renders the 4-tab companion side panel (**Live Tasks**, **Recording**, **Library**, **Access & Diagnostics**).
  - `alarms`: runs lightweight MV3 lease expiry, housekeeping, and reconnect timers when the service worker wakes.
- **Optional permissions (7 — requested only on demand with your explicit browser prompt):**
  - `bookmarks`, `history`, `sessions`, `topSites`, `downloads`: power local optional searches in the **Library** tab; results stay inside the browser unless you preview and explicitly click **Share selected**.
  - `contextMenus`: adds an optional right-click page selection preview entry to send reviewed snippets into the **Live Tasks** Context Inbox (tagged as untrusted page text).
  - `notifications` (**new in `0.2.0`, optional**): displays local desktop notifications only when you enable notification alerts, such as when a connected client pauses for human handoff/Privacy Curtain, requests high-risk confirmation, or when a debugging cancellation lock activates.

### Access tiers, tab borrowing, and risk gates

- **Three access modes & same-origin session continuity:** Choose **Strict** (confirm each existing tab individually; site-wide session grants are disabled in Strict mode or while a session is downgraded by the denial circuit breaker), **Balanced** (reuse authorization within the current task/origin), or **Trusted Sites** (skip low-risk read prompts only for exact HTTPS origins you explicitly add). Single-tab **Allow this tab** write approvals remain bound to document reloads (`docEpoch`) and stay independent even if a site session grant is later added or revoked. In **Balanced** or **Trusted Sites** mode, when prompted on an existing tab, you may also explicitly click **Allow this site (session)** to grant `read_write` access (including same-origin downloads under the existing download verification rules) across **already-open and newly opened tabs** (including same-origin links, reloads, and same-origin `target="_blank"` child tabs) on that exact origin for the active session. This site session grant is **in-memory only**, expires after up to **30 minutes**, is never persisted or restored across passive disconnect, Stop, toggle-off, switching to Strict mode / tripping the denial circuit breaker, full session tab return, or Service Worker restart (while returning a single `taskId`'s borrowed tabs keeps the session grant intact), never escalates `read_only` borrowed tabs, rejects cross-origin/subframe targets, never makes user tabs closable, and leaves Class A/B blind takeover and confirmation gates unchanged. Navigating an attached tab off-origin immediately detaches that tab while leaving the original site grant until revoked or expired; clicking **Revoke site** in the popup revokes active session grants for the displayed exact origin (across sessions on that origin) and detaches attached tabs that have no independent authorization. Only tabs created directly by DSH (`Target.createTarget`) are owned task tabs; page-opened child tabs never implicitly inherit ownership or close rights.
- **Task-scoped tab borrowing:** With your explicit approval in the companion panel or popup, a task may borrow up to **20** open non-incognito tabs with per-tab `read_only` or `read_write` leases. Borrowed tabs return automatically when the task ends, **DSH never closes your own tabs**, and `read_only` leases block downloads.
- **Class A / Class B risk gates & Privacy Curtain:**
  - **Class A high-risk actions** (password fields, one-time verification codes/OTP, payment inputs, local file uploads, native OS dialogs, and `beforeunload` prompts) always require human blind takeover across all three access modes. When the **Privacy Curtain** activates, page reading, screenshots, recording, and right-click forwarding pause until you complete the step and click **Done, continue** (or automatically clear on stop, disconnect, toggle-off, or tab close).
  - **Class B sensitive writes** (non-read-only form submits, deletes, exports) present a single-use 6-factor confirmation card bound to origin, target, action, and expiry, and run a local sanitized check for up to 5 pre-checked non-sensitive checkboxes in the same `<form>` (such as auto-renew or marketing opt-ins) so you can spot them before approving. No password or sensitive field values are read during this check.

### What data is used

- **Connection and open tabs:** The extension sends browser type/version, extension version, and a randomly generated profile ID to the local companion. During tab discovery, it sends titles, origins, tab status, and URL paths of eligible non-incognito tabs after stripping query strings, fragments, and embedded usernames/passwords.
- **Page tasks:** When authorized on a tab, the local companion sends a packaged action name and parameters. The extension executes only bundled static actions through `chrome.debugger` and returns results (which may include URLs, page accessibility outlines/text, visible screenshots, and interaction outcomes). Forwarded network metadata includes request IDs and resource types only — never cookies, authorization headers, or request/response bodies. For uploads, you choose the file yourself in the browser file picker; the store extension refuses path-based local file upload requests.
- **Companion side panel, right-click preview, and demonstration recording (`0.2.0`):**
  - The 4-tab side panel (**Live Tasks**, **Recording**, **Library**, **Access & Diagnostics**) stays local to your browser and local DSH companion. The read-only **WebMCP Tools** discovery card in **Access & Diagnostics** inspects site-declared tool metadata without executing arbitrary page code.
  - Right-click selection preview holds your chosen snippet locally until you explicitly share it with DSH (marked as `untrustedPageText`).
  - **Demonstration recording** (started only from the trusted **Recording** tab for a single authorized tab) captures structural locators and step types only. It **never reads, records, or saves typed plaintext, passwords, OTPs, or payment values**, stops automatically on cross-origin navigation, and blocks all AI-automated input while recording is active.
- **Local storage (`chrome.storage.local` and `chrome.storage.session`):**
  - `chrome.storage.local` stores your control switch, random profile ID, access-tier choice, exact-HTTPS trusted sites, optional-feature toggles, and software reload bookkeeping.
  - `chrome.storage.session` (browser memory only, cleared when the browser closes) holds short-lived tab/task leases, revocation epochs, tab-group anchors, and active handoff/Privacy Curtain state so MV3 service worker restarts reconcile permissions safely (downgrading unverified `read_write` leases).
- **Activity recording (Chrome and Edge, off by default)** saves steps and screenshots locally in IndexedDB. Masking and action redaction default to on. Disabling them may store unmasked screenshots, full URLs, titles and key names. Even masked screenshots may show private page text. Recording and live previews pause during handoff, privacy mode or a workflow demonstration. The dashboard lets you delete individual records or clear history. The oldest records expire first at 1,024 entries, 30 days or about 512 MB.

### Where the data goes

When you ask your AI to summarize webmail or a chat in an approved tab, page text and screenshots sent to the local client may include names, email addresses and personal messages. The client may forward this information to the model provider you selected. Check which account is signed in before you authorize a tab.

- **Optional browser searches:** Local searches across bookmarks, history, recently closed sessions, top sites, or downloads stay inside your browser unless you preview and select up to 10 entries and click **Share selected**. Web entries share only the reviewed title and stripped origin/path (no query string or fragment); download entries share only the displayed filename and state. Pending share requests expire after 3 minutes and clear on collection, stop, pause, or disconnect.
- **Download status correlation:** For supported downloads started by DSH in an authorized `read_write` tab, the extension reports suggested filename, byte count, transfer state, and originating tab metadata (`targetId`/`tabId`) to the local companion so DSH can verify the final file on disk. Download destinations remain under your browser's control.
- **Local companion, connected MCP clients, and model providers:** Commands and observations exchange locally on the same Windows machine over Native Messaging and a current-user authenticated named pipe (including Primary/Secondary brokering when DSH Desktop and standalone MCP clients connect concurrently; each client receives only observations from tabs authorized for its own session). The connected AI client (DSH Desktop or your standalone MCP client) may include task observations in your conversation and send them to the model provider you configured; retention depends on that client's settings and provider. Websites receive actions and form submissions you authorize. The extension contains **zero developer analytics, telemetry, advertising, or data-sale services**.

### Your controls

- Open the extension toolbar popup or 4-tab side panel (`Ctrl+K` / `/` quick command palette) to check connection status, switch access tiers, inspect/return borrowed tabs, or click **Reconnect now**.
- While DSH attaches to a tab, the browser displays its native debugging bar below the address bar and a non-clickable, pointer-pass-through blue indicator inside the page.
- Clicking **Stop** in the extension popup/side panel immediately halts the turn. Clicking **Cancel** on the browser's native debugging bar immediately detaches tabs, stops the turn, and activates a **persistent cancellation safety lock** that prevents automatic re-attachment until you explicitly click **Unlock and reconnect** in the extension menu.
- Turn off **Let DSH control this browser** to disconnect and stay paused across restarts, disable **Browser extension** in DSH settings, or remove the extension in your browser (which clears all extension-local storage).
- Access to the local companion relies on your Windows user account. Use a separate browser profile if you want to isolate personal tabs and signed-in sessions from DSH tasks.

For questions about this notice, use the project's public issue tracker. Share no private page content, credentials, or screenshots in a public issue. [Contact the project](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues)

---

## 简体中文

**Chrome 和 Edge**

### 扩展用途

「Computer Use Win 浏览器连接扩展」将 Chrome 或 Edge 连接到本机 Windows 上的 Computer Use Win（`dsh-computer-use-win`）电脑操控服务，既支持 **DeepSeek Harness** Desktop，也支持 **Antigravity、OpenClaw、Cursor、WorkBuddy、TRAE、Qoder** 等独立 MCP AI 客户端，并允许多个本机客户端同时连接同一个浏览器（按客户端与会话隔离标签页）。基础连接继续兼容桌面插件 `0.6.6+`（Chrome 应用商店 / 开发者模式）与 `0.6.7+`（Edge 加载项商店）；完整的 `0.2.0` 能力（多客户端同时连接与管道复用、三档权限模式、同源会话授权、任务级多标签借还、4 页签侧栏、A/B 类高危分级与隐私幕布、受信 UI 示教录制）需要搭配 **`dsh-computer-use-win` `0.7.0` 及以上版本**。在 DeepSeek Harness Desktop 安装插件或配置你的独立 MCP 客户端后，开启「浏览器扩展」并在浏览器工具栏点击扩展图标即可查看已连接的客户端状态。[Windows 桌面版下载](https://github.com/anywhere-labs/dsh-desktop/releases) · [插件安装和版本说明](https://github.com/Yu-tao-Li/dsh-computer-use-win)

浏览器扩展仅通过当前 Windows 用户的原生消息宿主（`extension-host`）与本机命名管道建立双向 HMAC 鉴权连接。扩展不含任何远程代码，**零动态 JS 执行**（不使用 `eval` 或 `new Function`），且保持 `incognito: "not_allowed"`（绝不访问无痕 / InPrivate 窗口）。商店版本安装时，对应商店分配的扩展 ID 须列在本机通信组件的允许来源白名单中。

### 权限清单披露

- **7 项必填权限：**
  - `debugger`：仅在 DSH 执行任务时附着到你已授权或 DSH 新开的标签页，用于读取页面结构、可见区域截图与执行包内预置动作；空闲或停止后自动释放。
  - `nativeMessaging`：与同一台 Windows 电脑上的本地 `dsh-computer-use-win` 通信宿主交换消息（由其通过当前用户命名管道向本机 DSH Desktop 及独立 MCP 客户端提供多路复用桥接）。
  - `tabs`：发现符合条件的普通非无痕标签页（发往本机前自动去除查询参数、片段与内嵌凭据），并配合导航核验与任务级标签借还。
  - `storage`：在浏览器本地保存控制开关、随机配置标识、三档权限设置、受信 HTTPS 站点列表及短周期会话租约。
  - `tabGroups`：将任务新开的标签页按客户端归入可视化标签组（如蓝色「DSH」标签组或其他客户端的专属彩色标签组），方便与个人标签页区分。
  - `sidePanel`：呈现 4 页签侧栏（**实时任务 / 示教录制 / 资料库 / 权限与诊断**）。
  - `alarms`：用于 MV3 Service Worker 唤醒后的轻量租约过期清理、巡检与重连定时。
- **7 项可选权限（默认未授予，仅在你主动开启对应功能并经浏览器弹窗确认后生效）：**
  - `bookmarks`、`history`、`sessions`、`topSites`、`downloads`：用于「资料库」页签内的本地按需查找；结果仅在浏览器内展示，除非你本地预览并手动点击「分享所选结果」。
  - `contextMenus`：用于在网页右键菜单添加可选的「发送选区预览」入口，将你审核后的片段送入「实时任务」上下文收件箱（标记为非受信网页文本）。
  - `notifications`（**`0.2.0` 新增，纯可选**）：仅在你主动开启通知提醒后使用，用于在已连接客户端触发人工交接 / 隐私幕布、请求高危操作确认或调试栏取消锁定时弹出本地系统提醒。

### 三档权限、任务级标签借还与高危拦截

- **三档权限模式与同源会话连续授权**：可在「权限与诊断」页签自由切换 **严格（逐页确认，严格模式及连续拒绝熔断降级期间仅提供单标签确认、禁用并清空整站会话授权）**、**平衡（任务内同源复用）** 与 **受信站点（仅对你主动添加的精确 HTTPS 域名免低风险读弹窗）**。单标签「允许操作此标签页」的写授权继续受页面重载（`docEpoch`）约束且与整站授权相互独立；在平衡或受信站点模式下需要连续站内操作时，也可在弹窗显式点击「本次会话允许此网站」，为该精确来源下**已打开及新开的同源标签页**（含同源链接、刷新与同源 `target="_blank"` 子标签页，遵循既有同源下载核验规则）提供会话内 `read_write` 授权。同源会话授权**仅存内存**、最长 **30 分钟**自动过期并卸载调试器，被动断连、停止、关闭总开关、切入严格模式/触发拒绝熔断、整会话归还或 Service Worker 重启后自动清空且不恢复（按单任务 `taskId` 归还借用标签保留该会话授权）；它绝不提权只读借用标签、拒绝跨源与子帧目标、绝不赋予用户标签关闭权，A/B 类人工盲接管与确认门禁照常生效。已附着标签跨站跳转会立即断开该标签（原站授权保留至过期或撤销）；点击弹窗「撤销此网站」按展示来源精确核对并撤销该站所有活跃会话授权、断开无独立授权的已附着标签。仅 DSH 通过 `Target.createTarget` 直接新建的标签属于任务自有标签，页面打开的子标签页绝不隐式继承所有权或关闭权。
- **任务级多标签借还**：经你在侧栏或弹窗显式批准后，单个任务最多可借用 **20 个**已打开的非无痕标签页，并按页区分「只读（`read_only`）」与「可读写（`read_write`）」租约。任务结束后自动归还，**DSH 永不关闭你自己的标签页**，且只读借用标签页严禁发起下载。
- **A / B 类高危分级与隐私幕布**：
  - **A 类高危操作**（密码框、短信/邮箱验证码 OTP、支付输入、本地文件上传、原生系统文件框及 `beforeunload` 离开确认）在全部三档权限下均强制转交人工盲接管。进入 **隐私幕布** 后，页面读取、截图、录制与右键选区转发立即暂停，直到你手动完成并点击「我已完成，继续」（若触发停止、断连、关闭总开关或关闭该标签页，幕布会自动清除不会锁死）。
  - **B 类敏感写操作**（非只读表单提交、删除、导出）支持绑定来源、目标、动作与单次时效的六因子确认卡，并在本地对同 `<form>` 内最多 5 项已默认勾选的非敏感复选框（如“自动续费”“订阅营销邮件”）做脱敏预警，不读取任何密码或敏感输入值。

### 使用的数据

- **连接与标签页列表**：扩展向本机通信组件提供浏览器类型、扩展版本及随机生成的配置标识。列出符合条件的普通标签页时，会提供标题、网站来源、网址路径和标签页状态，并提前剔除查询参数、URL 片段和内嵌用户名/密码。
- **网页任务执行**：获准操作某标签页后，本机组件发送动作名与参数，扩展通过 `chrome.debugger` 仅执行包内预置的静态动作并返回结果（可能含网址、页面结构文字、可见区域截图与交互回执）。转发的网络事件仅含请求 ID 与资源类型，不含 Cookie、认证头或请求/响应正文。需要上传文件时须由你在浏览器文件选择器中亲选，商店版扩展拒绝按本地路径直接上传。
- **侧栏、右键预览与示教录制（`0.2.0`）**：
  - 4 页签侧栏（**实时任务 / 示教录制 / 资料库 / 权限与诊断**）全部在本地浏览器与本地服务间运行；「权限与诊断」页签中的只读 `webMcpTools` 发现卡片仅展示站点声明的工具元数据，不执行页面任意脚本。
  - 右键选区预览先在本地暂存，经你核对点击发送后才以 `untrustedPageText` 标记进入 DSH。
  - **示教录制**（仅可在受信的「示教录制」页签内对单个已授权标签页受控启停）仅采集结构化控件定位与步骤类型，**严禁读取、记录或保存输入明文、密码、验证码或支付信息**；页面发生跨源跳转时自动停止录制，录制期间拦截所有 AI 自动输入。
- **本地存储（`chrome.storage.local` 与 `chrome.storage.session`）**：
  - `chrome.storage.local` 仅保存控制总开关、随机配置标识、三档权限设置、受信 HTTPS 站点、可选功能开关及软件更新重载记录。
  - `chrome.storage.session`（仅存浏览器内存，关闭浏览器即清空）仅保存短周期标签/任务租约、撤销代次、标签组锚点以及当前交接/隐私幕布状态，用于在 MV3 Service Worker 休眠重启后安全对账（无法证实文档未变的写租约自动降级待确认）。
- **操作记录（Chrome 和 Edge，默认关闭）** 将步骤和截图保存在本机 IndexedDB。内容和行为脱敏默认开启，关闭后可能保存未遮挡截图、完整网址、页面标题和按键名。脱敏后的截图仍可能包含私人网页正文。人工接管、隐私幕布或示教期间，操作记录和实时预览均暂停。可在仪表盘单条删除或清空历史。达 1024 条、30 天或约 512 MB 时优先清理最早的记录。

### 数据去向

例如，你授权 AI 在网页中整理邮件或聊天记录时，传给本机客户端的网页文字和截图可能包含姓名、邮箱地址、邮件正文或聊天内容。客户端可能将这些信息发送给你选择的模型服务商。授权前请确认标签页中登录的是你要使用的账号。

- **可选本地查找**：在「资料库」中对书签、历史、最近关闭、常用站点和下载记录的检索默认只在浏览器本地完成。仅当你预览并主动勾选最多 10 项点击「分享所选结果」时，才会把已去除查询参数与片段的标题/来源路径（或下载的显示文件名与状态）发往 DSH 对话；待分享请求 3 分钟后过期，领取、停止、暂停或断连后立即清除。
- **下载状态关联**：DSH 在已授权的可写标签页发起受支持下载时，扩展仅将建议文件名、字节数、传输状态与所属标签页标识（`targetId`/`tabId`）同步给本机组件，用于本地磁盘二次验真；文件保存目录始终由你的浏览器设置控制。
- **本机组件、已连接 MCP 客户端与模型服务**：扩展仅通过 Windows Native Messaging 与当前用户鉴权的本机命名管道，与同一台电脑上的 DSH Desktop 或独立 MCP 客户端交换指令与结果（多客户端同时连接时经由主从 Broker 严格按会话隔离，每个客户端仅接收其获准操作标签页的观察结果）。已连接的 AI 客户端（DSH Desktop 或独立 MCP 客户端）可能将任务观察结果加入对话并发送给你自行配置的模型服务，留存策略取决于对应客户端设置与所选模型服务商。目标网站仅收到你在任务中授权的页面交互或提交内容。扩展内**不含任何开发者统计、遥测、广告或数据出售服务**。

### 如何控制

- 打开扩展工具栏弹窗或 4 页签侧栏（支持 `Ctrl+K` / `/` 快捷面板）即可随时查看连接状态、切换权限档位、查看/收回已借用标签页或点击「立即重连」。
- DSH 接入标签页期间，浏览器地址栏下方会显示原生调试提示条，页面内以不可点击、鼠标穿透的蓝色指示器标出当前操作位置。
- 在弹窗或侧栏点「停止」会立即中止本轮操作；点浏览器原生调试提示栏里的「取消」不仅会立即释放标签页并中止任务，还会触发**持久安全锁定**，阻止后续自动重新附着，直到你在扩展菜单里主动点击「解除锁定并恢复连接」。
- 关闭「允许 DSH 控制这个浏览器」可断开连接并在重启后保持暂停；你也可以在 DSH 插件设置中关闭「浏览器扩展」，或在浏览器扩展管理页中直接移除扩展（移除时清除所有扩展本地存储）。
- 本机通信依赖当前 Windows 账号权限。如需将个人标签页与登录态同 DSH 任务隔离，建议使用独立的浏览器配置文件。

如对本说明有疑问，请通过项目的公开问题页联系维护者。请勿在公开反馈中附上凭据、私人网页内容或截图。[联系项目](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues)
