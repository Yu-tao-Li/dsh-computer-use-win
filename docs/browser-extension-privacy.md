# Privacy notice for dsh-computer-use-win Browser Connector

This notice covers the Chrome and Edge extension **dsh-computer-use-win Browser Connector**, listed in Simplified Chinese as **dsh-computer-use-win 浏览器连接扩展**. Updated December 1, 2026.

## English

### What the extension does

dsh-computer-use-win Browser Connector connects Chrome or Edge to the **Computer Use** plugin for DSH Desktop on Windows (npm package `dsh-computer-use-win`). Chrome Web Store and developer-mode installations support desktop plugin 0.6.6 or later. The Microsoft Edge Add-ons edition requires desktop plugin 0.6.7 or later. Install the plugin in the DSH Desktop plugin market or from DSH Terminal. Turn on **Browser extension** in the Computer Use settings, then open the browser extension's toolbar menu. **Connected to DSH** confirms the connection. [Windows desktop download](https://github.com/anywhere-labs/dsh-desktop/releases) · [Plugin installation and versions](https://github.com/Yu-tao-Li/dsh-computer-use-win)

Browser extension version 0.1.1 connects through the native messaging component provided by the Windows plugin. For a store installation, the store-assigned extension ID must be listed in the companion’s allowed origins.

When both components are enabled, they can reconnect after either app restarts. On the first request to access a tab you already had open, switch to it, check the site address shown in the extension menu, then select **Allow this tab**. Permission covers that tab and the displayed site origin. DSH can read that tab again at the same origin without another tab-access prompt. Navigation to a different origin, closing the tab, stopping, pausing or disconnecting clears the grant. Sensitive actions can have their own approval requirements in DSH. Tabs DSH opens for a task skip the extension’s existing-tab approval. A task on a signed-in site uses your permissions on that site.

### What data is used

- **Connection and open tabs.** The extension identifies the browser, extension version and browser profile to the local companion. It uses a randomly generated profile ID. When DSH requests discovery, the extension sends the titles, site addresses and paths of eligible non-incognito tabs, plus updates while discovery is active. Before forwarding an address, it removes the URL query string, fragment and embedded username or password. Tab discovery can happen before DSH receives access to the contents of a particular tab.
- **Page tasks.** When DSH works in a tab, the companion sends an action name and data to the extension. The extension performs a packaged action using the browser debugging interface and returns the result. Once page access is granted, results can include the full page URL, page text and structure, visible screenshots, form inputs, navigation and requested interactions such as clicks or typing. Forwarded network events contain only request IDs and resource types. They omit cookies, authentication headers and request or response bodies. Personal information, private messages, account details or other sensitive material on the page can appear in these results. For uploads, choose the file yourself in the browser’s file picker. The browser sends the selected file to the destination site. The store extension rejects requests to select a local file by path.
- **Local storage.** Browser extension storage holds the control switch, the random profile ID and software reload bookkeeping when used. The local companion stores connection credentials and browser connection metadata. It can check this extension's installation and enablement status in local browser preferences. The extension does not maintain its own archive of page text or screenshots.

### Where the data goes

**Optional browser searches.** You can search bookmarks, browsing history, recently closed pages, frequently visited sites or downloads from the extension. Each source has its own browser permission. A search you start here stays in your browser. A download result can show its actual path and reveal it in your file manager. Opening a page from the results uses the usual tab approval for DSH.

With companion 0.6.7, DSH can send a source and search terms to the extension. You can decline or preview the matches locally. Choose up to ten entries and select **Share selected** to send them to the DSH conversation and potentially its configured model provider. Web results contain the displayed title and the reviewed site or path, with query strings and fragments removed. Download results share only the displayed filename and state. The selection expires after three minutes and clears when collected, stopped, paused or disconnected. Searches are unavailable in private windows.

For a supported download started by DSH in an authorized tab, companion 0.6.7 can receive the suggested filename, byte count and browser-reported transfer state. You can check the final on-disk name in the extension's local download search. The browser's download destination stays under your control. You can enable the side panel and right-click search entry separately in the toolbar menu.

The extension exchanges browser commands and results with the companion on your Windows computer using native messaging. DSH can include task observations, such as page text or screenshots, in your conversation and send them to the model provider you configured. Retention of chats, saved outputs and provider requests depends on your DSH settings and the provider. Websites receive actions and data submitted to them in the ordinary course of your task. The extension contains no developer analytics, advertising or data-sale service.

### Your controls

Open the extension menu to see its connection status. The browser shows its debugging notice below the address bar while DSH is attached to a tab. A blue pointer marks the action on the page. Click **Cancel** in the browser notice or **Stop** in the extension menu to release the attached tabs and request a stop for this turn’s browser actions. Turn off **Let DSH control this browser** to disconnect and keep this browser profile paused across restarts. You can also disable the companion's **Browser extension** setting or remove the extension in the browser. Removing the extension clears its browser-local settings. Manage copies already saved in a DSH conversation or sent to a model provider through DSH and that provider.

Access to the companion relies on your Windows account. Other software running with your account's permissions may be able to use the connection. Use a separate browser profile when you want to keep personal tabs and signed-in sessions separate from DSH tasks.

For questions about this notice, use the project's public issue tracker. Share no private page content, credentials or screenshots in a public issue. [Contact the project](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues)

## 简体中文

### 扩展用途

「dsh-computer-use-win 浏览器连接扩展」把 Chrome 或 Edge 连接到 Windows 版 DSH Desktop 的「电脑操控」插件（npm 包名 `dsh-computer-use-win`）。Chrome 网上应用店版和开发者模式版支持桌面插件 0.6.6 及以上版本。从 Microsoft Edge 加载项商店安装的扩展需要桌面插件 0.6.7 及以上版本。可在 DSH Desktop 的插件市场搜索安装，或从 DSH 终端安装。打开「电脑操控」设置中的「浏览器扩展」，再点浏览器工具栏中的扩展图标。菜单显示「已连上 DSH」即表示连接成功。[Windows 桌面版下载](https://github.com/anywhere-labs/dsh-desktop/releases) · [插件安装和版本说明](https://github.com/Yu-tao-Li/dsh-computer-use-win)

浏览器扩展 0.1.1 通过 Windows 插件提供的本机通信组件连接。通过商店安装时，对应商店分配的扩展 ID 须列入本机组件允许连接的来源。

两端启用后，重启浏览器或 DSH 可以重新连接。第一次请求访问你自己已打开的标签页时，请切到该标签页，核对扩展菜单显示的网站地址，再点「允许操作此标签页」。授权只对该标签页和显示的网站来源生效。在同一标签页再次读取同一来源，无需重复批准访问。转到其他来源、关闭标签页、停止操作、暂停或断开连接都会清除此授权。敏感操作仍可能需要在 DSH 中单独批准。DSH 为任务新开的标签页省去扩展的这一步。在已登录的网站执行任务时，使用的是你在该网站的权限。

### 使用的数据

- **连接和标签页。** 扩展向本机组件提供浏览器信息、扩展版本和随机生成的浏览器配置标识。DSH 获取标签列表时，扩展向本机组件发送符合条件的普通非无痕标签的标题、站点和网址路径，并在发现期间发送变化。发送前会去除网址的查询参数、片段和内嵌的用户名或密码。在 DSH 获准读取某个标签页的正文前，就可能进行标签发现。
- **网页任务。** DSH 操作标签页时，本机组件向扩展发来动作名称和参数，扩展通过浏览器调试接口执行包内对应的功能，并返回结果。授权访问页面后，任务结果可能包含完整网址、网页文字和结构、可见区域截图、表单输入、导航及点击、输入等任务操作。转发的网络事件只包含请求标识和资源类型，不含 Cookie、认证头、请求正文或响应正文。结果可能包含网页上的个人信息、私人消息、账号资料或其他敏感内容。需要上传文件时，请亲自在浏览器的文件选择器中选取，浏览器会把所选文件交给目标网站。商店扩展会拒绝按本机组件提供的路径自动选择文件。
- **本地存储。** 浏览器的扩展存储中保存控制开关、随机配置标识，以及需要时用于软件重新加载的记录。本机组件会保存连接凭据和浏览器连接信息，也会从本地浏览器配置中检查本扩展的安装、启用状态。扩展本身没有网页文字或截图归档功能。

### 数据去向

**按需查找。** 你可以在扩展里查找书签、浏览历史、最近关闭的网页、常用站点和下载文件。每个来源分别向浏览器请求权限。自己发起的查找只在浏览器里显示。下载结果可以显示实际路径，并在资源管理器中定位文件。打开找到的网页后，DSH 仍按已有标签页的规则请求访问。

搭配桌面插件 0.6.7，DSH 可以把来源和关键词发到扩展。你可以拒绝，也可以先在本地预览，勾选最多十项，再点「分享所选结果」。选中的内容会进入 DSH 对话，并可能发给你配置的模型服务。网页分享的是预览中显示的标题、网站或路径，已去掉网址查询参数和片段。下载记录分享的是显示的文件名和状态。请求三分钟后过期，领取结果、停止、暂停或断开连接都会清除相应记录。无痕窗口无法使用查找功能。

DSH 在已授权的标签页内触发支持的下载时，桌面插件 0.6.7 可以收到建议文件名、字节数和浏览器报告的传输状态。实际落盘名称可在扩展的本地下载查找中核对，保存位置沿用浏览器设置。侧栏和网页右键查找入口可在扩展菜单里分别打开。

扩展通过浏览器的本机通信功能与这台 Windows 电脑上的组件交换指令和结果。DSH 可以把网页文字、截图等任务结果加入对话，并发送给你在 DSH 里配置的模型服务。聊天、已保存的结果和模型请求保留多久，取决于 DSH 设置和服务提供方。你在网页上执行操作或提交资料时，目标网站会收到相应数据。扩展中没有向开发者报告使用情况、投放广告或出售数据的服务。

### 如何控制

打开扩展菜单即可查看连接状态。DSH 接入某个标签页时，浏览器会在地址栏下方显示调试提示。网页里的蓝色指针标出操作位置。点浏览器提示栏的「取消」，或在扩展菜单里点「停止」，就会释放正在调试的标签页，并通知 DSH 停止本轮浏览器操作。关闭「允许 DSH 控制这个浏览器」会断开连接，重启后这个浏览器配置仍保持暂停。也可以在 DSH 插件设置中关闭「浏览器扩展」，或在浏览器中移除扩展。移除扩展会清除扩展在浏览器内保存的设置。已经保存到 DSH 对话或发给模型服务的内容，需要通过 DSH 或对应服务管理。

本机连接依赖你的 Windows 账号权限。在相同账号权限下运行的其他软件也可能使用这个连接。需要隔离私人标签页或登录状态时，可以给 DSH 使用单独的浏览器配置。

如对本说明有疑问，可通过项目的公开问题页联系维护者。请勿在公开反馈中附上凭据、私人网页内容或截图。[联系项目](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues)
