# 电脑操控设置 / Computer Use settings

> 当前插件版本 `0.7.0`（Chrome/Edge 浏览器连接扩展 `0.2.0` 随本次发版提审上线，商店当前仍为 `0.1.2`；官网 [computeruse.win](https://computeruse.win)）：顶部集成 3 档场景预设、精简 / 完整视图密度与连接体检（Doctor），全局支持 `Ctrl+Shift+K` 快捷命令面板；支持独立开关「桌面操控」与「浏览器操控」，默认开启输入框旁对话操控开关（DSH `0.3.0-rc.3+` 下在 **CUWin 插件 / DSH 官方** 间二选一互斥切换），改动即时生效。独立 AI 客户端（Antigravity、Cursor、OpenClaw 等）请使用 `wcu-settings web --harness <id>` 打开同风格本机 Web 设置页。

## 简体中文

升级插件并完整退出、重新启动 DSH Desktop，打开 **设置 → 电脑操控**（鼠标图标；英文界面叫 Computer Use）。新版插件页面也有入口；旧宿主保留可配置插件卡片。DSH 0.2 使用插件条目 ID `mcp-dsh-computer-use-win` 的 Config 表单；旧接口使用 `windows-computer-use`。

若曾为 #29 手动添加独立的 `windows-computer-use` 或 `wincu` 覆盖条目，请先备份 profile 配置，再移除该临时重复条目，使用插件 bundle 提供的入口。避免同时启动两个桌面操作服务。

插件列表显示功能简介和“点击进行具体设置”，点击打开完整设置页；Star 和 Issue 链接位于完整设置页顶部；说明框右端的 **折叠** 可将这段说明折叠，标题行只留一个带 GitHub 标志的链接和展开箭头，点箭头恢复；中文说明在设置对话框里放在一行。该选择立即保存，重启和升级后保持不变，也不会保存或放弃其他未保存的更改。无法读取宿主配置时会暂停编辑并明确提示，不再将内置默认值当作已经读取的设置。0.4.3 补齐混合版本验证器的实时字段与共享引用协议，使用宿主确认的值回读保存结果。

页面右下角的 **恢复默认设置** 把你改过的设置都恢复成默认值。点一下会先问一次；确认后清掉保存的值，而不是把默认值再写一遍，所以以后版本改了默认值也会跟着变。没有改过的设置时，按钮不可点。已保存的虚拟机凭据、网站登录和各对话里的单独选择不受影响。

### 场景预设、视图密度、快捷命令面板与连接体检（`0.7.0`）

- **3 档场景预设**：设置页顶部提供 **日常办公（默认）**（少打扰 + 本地浏览器扩展 + 全部 26 工具）、**隐私隔离**（少打扰 + 关闭扩展与自我学习 + 关闭录屏可见，不强制切换未配置的虚拟机）与 **极速前台**（前台操作 + 自动缩小 DSH 窗口 + 精简 12 工具）三档预设。点击任一预设先弹出差异预览并标明是否触发桥接重连，确认后才应用；手动微调任意设置后顶部自动显示只读标签 **「自定义」**。场景预设**不会改动浏览器扩展侧的授权档位（严格 / 平衡 / 受信常用站点）**。
- **精简 / 完整视图密度**：顶部提供「精简 / 完整」切换（仅保存在前端 `localStorage`，不写入宿主配置），日常用「精简」省屏，需要细调时切到「完整」。
- **快捷命令面板（`Ctrl+Shift+K`）**：全局支持按 `Ctrl+Shift+K` 唤出快捷命令面板（自动避让中文输入法 IME 合成期），可快速执行连接体检、暂停/恢复操控、导出最近回合 HTML 报告、切换视图密度、跳转工作流工作台或启动已保存工作流。
- **连接体检（Doctor）与复制排障摘要**：顶部实时检测 4 项健康状态——**1. 桌面服务与权限隔离**、**2. 扩展本地连接**、**3. 浏览器扩展连接**、**4. 目标网页连通检查**，提供 8 类修复动作（重连桥接服务、重建控制目录、修复管道配置、注册自定义浏览器、查看扩展引导、打开扩展商店、清理残留浏览器、重新检测目标页）。遇到私有目录 NTFS 权限异常（`storage_untrusted`，`#180`）时，只读展示脱敏后的 `[unresolved SID]` 规则与手工核验指引（不自动修改 ACL），并在导出摘要中将账号 SID 自动脱敏为 `<sid>`。点击 **复制排障摘要** 可直接复制脱敏诊断摘要。
- **WSL2 专项诊断卡与配置指引**：在 WSL2 环境下，Doctor 自动展示 **WSL2 专项诊断卡**（实时显示 NAT / Mirrored 网络模式、WSLg 图形通道状态、扩展命名管道跨系统边界说明，并提供推荐配置复制按钮）：
  - **跨系统边界**：Windows 浏览器扩展依赖 Windows 命名管道，无法跨 WSL2 虚拟机边界连通；
  - **推荐路线 A（原生 Linux 浏览器）**：在 WSL2 内安装 Linux 版 Chrome / Chromium / Edge，走同系统 `--remote-debugging-pipe`；需要可见窗口时确认 WSLg（`DISPLAY`/`WAYLAND_DISPLAY`）就绪，否则关闭「显示浏览器窗口」走无头模式；
  - **推荐路线 B（连宿主机 Windows 浏览器）**：在 Windows `%USERPROFILE%\.wslconfig` 写入 `[wsl2]` 与 `networkingMode=mirrored`，在 Windows PowerShell 运行 `wsl --shutdown` 重启 WSL2，再在设置页展开「装不了扩展？查看备用办法」开启「远程调试连接」。

### 插件数据目录

插件数据默认保存在 `%USERPROFILE%\.dsh\dsh-computer-use-win`。设置过 `DSH_HOME` 时，插件使用该目录下的同名子目录。把整个 `.dsh` 通过目录联接移到另一块盘，新数据也会写到那块盘。

**从旧版迁移已有数据（#117）**。如果只有 `%LOCALAPPDATA%\dsh-computer-use-win`，升级会继续使用它，保留浏览器登录、下载、固定工作流、经验和已保存的虚拟机连接。要把它们一起迁走：

1. 从托盘退出 DSH，关闭使用插件的浏览器。在同一 Windows 账户下，把整个旧文件夹复制到 `.dsh\dsh-computer-use-win`。如果 `.dsh` 已经是联接，直接把文件夹复制到目标盘的对应位置。跨盘复制时保留 NTFS 权限，目标文件夹只给自己、管理员和系统访问。如果两个位置已经各有数据，先核对再操作。
2. 核对复制完整后，把旧文件夹改名留作备份。若装过开发者模式的扩展，或还要用旧版桌面插件，在原位置建立指向新文件夹的目录联接，让浏览器记住的安装路径继续有效。默认位置的 PowerShell 命令是 `New-Item -ItemType Junction -Path "$env:LOCALAPPDATA\dsh-computer-use-win" -Target "$env:USERPROFILE\.dsh\dsh-computer-use-win"`；自定义了 `DSH_HOME` 时请替换目标路径。
3. 打开 DSH，检查原有工作流或浏览器登录。两个位置都有数据时，插件优先读取 DSH 目录，不会合并。要还原，请退出 DSH 和浏览器，把新目录改名留存，移除第 2 步创建的联接（仅联接本身），然后恢复旧目录名。虚拟机内的临时 worker 和浏览器厂商自己的用户配置仍由各自环境管理。

### 更新

打开设置页时，距离上次检查超过 6 小时或上次检查失败，会重新检查。DSH 启动时按 npm 的 `latest` 自动检查。**设置 → 电脑操控** 的更新入口在标题右侧。项目说明折叠时，入口位于 GitHub 链接左边。点 **检查更新** 会立即再查，有新版时按钮变成 **更新**。点 **更新** 后，插件用 DSH 自带的 pnpm 直接从 npm 安装这个确切版本：先连 npm 官方源，连不上时改用腾讯云或 npmmirror 镜像。整个过程不经过插件市场，发布当天就能更新。标题下方显示进度，开始替换文件前可以点 **停止更新**。 更新前会核对宿主兼容性和文件占用。正在执行任务时，请等任务结束后再点更新。安装完成后，点 **立即重启** 应用新版，或点 **稍后**，再用标题旁的 **重启以完成更新** 打开确认框。

**从 0.6.6 起**，设置页的 **更新** 卡片（在 **高级** 上面）有两个开关。**自动检查** 默认打开：DSH 启动时查一次 npm，打开设置页时如果上次检查失败或已超过 6 小时也会再查；关掉后只在点 **检查更新** 时查。**自动更新** 默认关闭：打开后，DSH 启动时查到新版就直接安装，步骤和点 **更新** 一样，只是不弹确认框；装好后标题旁显示 **已更新** 和 **重启以完成更新**，重启 DSH 后新版生效。DSH 正在执行任务、插件文件夹被占用或安装失败时，这一次不安装：标题旁显示 **更新失败** 和 **重试**，下方写明原因。**自动更新** 要靠 DSH 交给插件的包管理器：DSH Desktop 有；命令行启动的 `dsh web` 没有，那里 **自动更新** 开关是灰的，点 **更新** 打开升级说明。

0.6.4 及更早版本的设置页要等插件市场收录新版本，插件市场要等新版本发布满 24 小时才收录，所以发布当天点 **更新** 会一直等插件市场。不想等，就在 DSH 终端运行上面的安装命令，再从托盘退出并重新打开 DSH Desktop：DSH 终端装插件不受这 24 小时限制。装好 0.6.5 或更新的版本后，以后的版本在设置页里发布当天就能更新。

重新加载设置页时，页面会查询同一次更新并恢复确认弹窗。点 **稍后** 或按 Esc 可关掉弹窗。只要还需要重启，就能用标题旁的 **重启以完成更新** 再打开。

### 反馈问题

标题右侧的“反馈问题”每次导出一份 TXT。下载文件夹写入失败时，Windows 会弹出“另存诊断文件”，可选择其他位置。保存后，插件在资源管理器中选中文件，并请求默认浏览器打开 GitHub 新建问题页。对话框显示文件名、完整路径，以及反馈页是否已打开。TXT 包含运行环境、相关设置、自检、最近 30 次工具调用、最多 200 行插件日志，以及 DSH 最近 3 份崩溃报告的摘要：来源、阶段、版本，错误和宿主诊断的开头几行，以及这两节中提到本插件的行。渲染进程控制台输出完全不写入（即使其中出现插件名）。工具输入文字只保留长度，无法可靠脱敏的日志条目会被省略，截图可由用户另行附上。

### 工作方式

在最上面的 **总开关** 卡片里可独立切换 **桌面操控**（`computerUseEnabled`，默认开启）：关闭后隐藏桌面专属工具（`launch_app`、`ocr`、`move_window`）并裁剪桌面参数与提示语，不再启动 PowerShell 桌面后端或接管提示辅助进程，也不会启动虚拟机/沙盒桌面，只保留网页浏览器通道；下方的工作方式、接管提示和停止快捷键设置随之禁用并保留原值。

“对话开关”和“默认操控引擎”（`desktopEngine`，默认 `wincu`）位于 **总开关** 卡片里。“对话开关”是三选一下拉框，默认“默认开”（`showChatControls: true`）。DSH `0.3.0-rc.3` 默认开启官方内置电脑操控，单次对话中 **CUWin 插件** 与 **DSH 官方** 需**严格二选一**，不同时启用：点击输入框旁开关展开顶层总开关（`电脑操控`，支持 `已开启` / `未选择操控项` / `已关闭` / `未生效` 状态）与 **CUWin 插件 / DSH 官方** 分段切换。在 **CUWin 插件** 下可分别开关桌面和浏览器操控（关闭两个子开关时顶层显示「未选择操控项」且菜单保持展开，方便直接重新开启；仅检测到可验证本地历史记录时展示「延续您此前使用的操控方式」）；切至 **DSH 官方** 时暂停并隐藏全部 CUWin 工具、提示词、学习召回及 CUWin 专属快捷项，并跨刷新记住原 CUWin 组合（不因全局禁用某通道而静默提权，官方未开时显式显示「未生效」而不回落至 CUWin）。选 **CUWin 插件** 时自动隐藏官方 `cua_run_code`/`cua` 与约 16.5 KB `computer-use:dsh-cua` 提示词且不修改官方配置；同会话内若上一引擎仍有工具调用尚未完成，另一引擎的重叠调用会返回 `WCU_ENGINE_BUSY`（不锁死整轮对话，也不禁止点击切换按钮）。也可在对话中使用 `/wincu desktop off`、`/wincu browser on` 或 `/wincu engine official`。更改立即生效并在对话中留一行记录，其他对话沿用各自选择。全局关闭的能力无法在对话中开启。另请注意，DSH `0.3.0-rc.3` 内置「聊天（Chat）」预设仅保留联网搜索工具，电脑操控需在标准/创造等 Agent 模式下使用。

选“默认关”（`chatDefault: off`）时，之后新建、还没在对话里选过的对话先不让 DSH 操控，没有电脑操控工具和说明，点一下开关才打开。设置页同时记下选它的时刻（`chatDefaultSince`）；这之前已有的对话不变，里面的定时提醒照常能操控。只在配置文件里写 `chatDefault: off`、没有这个时刻时，所有没选过的对话都先关。能找到父对话、且没有单独选择的子智能体跟随父对话。分叉对话会复制分叉点之前的明确选择，之后可单独切换。

选「不显示」时，所有对话都按全局设置执行，单对话开关切换命令（`on`/`off`/`toggle`/`desktop`/`browser`）停用，各对话之前的选择会保留并在重新显示后恢复。**注意：从 `0.7.0` 起，`/wincu` 命令永久常驻注册**，无论「对话开关」是否显示，都可以在聊天输入框随时运行 6 个不消耗模型上下文的本地子命令：`/wincu status`（查看状态与休眠态）、`/wincu doctor`（执行连接体检）、`/wincu pause`（发起人工交接暂停）、`/wincu resume`（通知继续执行）、`/wincu workflows`（别名 `wf`，列出本地工作流）与 `/wincu save-workflow`（别名 `save-wf`，将本会话存为工作流草稿）。

按你这时还用不用电脑来选，随时可以切换，切换立即生效，不用重启：

- **少打扰**（默认）：你可以照常用电脑。读窗口、按按钮、填输入框都用 UI 自动化在后台完成，网页在后台标签页里操作。DSH 自己用 `launch_app` 打开的程序放在当前 Windows 会话里一个看不见的后台桌面上，沿用你的账号、文件权限、已安装软件和 DSH 启动环境，不会弹到你面前；`list_windows` 把这些窗口标成 `desktop:"background"`。后台做不了的步骤（快捷键、拖拽、画图、只认真实鼠标键盘的程序）马上借用你的鼠标键盘，不等你停手：DSH 操作的窗口闪到前面，做完把窗口和鼠标放回原处。这一下里你按的键、点的鼠标先存起来，窗口还给你之后原样补上，不会丢，也不会打进 DSH 的窗口；Esc 照常停止 DSH。只在打断会坏事时等一下：你正按着键或鼠标（比如在拖东西）、拼音还没上屏，或在用全屏程序（全屏游戏、放幻灯片）。DSH 打开的菜单或对话框留在前面时，你接着打字，窗口先还给你，字打进你的窗口。少打扰从不把窗口一直顶在最前面。设置页上只在少打扰的 ⓘ 里写要点：在后台桌面操作，必须用键鼠时只借一下，退出 DSH 时后台程序会关闭。
- **前台操作**：适合你暂时不用电脑时。DSH 把工作窗口一直留在最前面，直接用鼠标键盘，不等你，也不在每步之后还原，所以最快、最稳，菜单也不会被打断。屏幕顶部提示“DSH 正在前台操作，请别动鼠标键盘”，按 Esc 随时停止。
- **虚拟机**可选择本机 Hyper-V、Windows 沙盒（WSB）、本机 VirtualBox 或通过 WinRM 连接的 Windows。DSH 使用所选系统的桌面、文件和软件。首次使用时，按下方对应方式配置连接或检查环境。

后台桌面上的程序只接受 UI 自动化和窗口消息，按坐标点击、拖拽、系统组合键和整屏截图到不了那里；如果 Word、Excel 等应用必须用真实输入才能编辑或保存，先保留后台窗口的未保存内容。允许短暂借用前台时，可通过 `desktop:"current"` 在你的桌面打开单独的副本，再核对实际保存的文件。快捷方式、商店应用和已安装应用的名称只能在你的桌面上打开。已在你的桌面上运行的单实例程序会把窗口开在你的桌面上。普通设置保存和 MCP 重连会保留后台桌面上的程序；选 **虚拟机** 或退出 DSH 会关闭它们，没保存的内容会丢失。

### 虚拟机（Hyper-V）

选 **虚拟机** 时，设置页先按所选后端只读检查本机环境，并展示各后端的能力说明：Windows 家庭版或还没打开 Hyper-V 时会直接说明，并可一键改用 **Windows 沙盒（WSB）**（非家庭版且已开启时）、**远程 Windows（WinRM）** 或 **少打扰**。每个后端的配置步骤最前面是“推荐给 DSH 做”：一句可以直接发给 DSH 的话（带复制按钮）：在新对话里发出去，这句话会请 DSH 逐项检查、补上缺的步骤，并在需要管理员权限或重启前先问你。

在 **工作方式** 选 **虚拟机**，设置页会列出下面的配置步骤，只需做一次：

1. 打开 Hyper-V：在“启用或关闭 Windows 功能”里勾选 Hyper-V 并重启。Windows 家庭版没有 Hyper-V，可切换到同一设置下的 **远程 Windows（WinRM）** 后端（见下一节），或改用 **少打扰**。
2. 允许你的账户管理 Hyper-V：以管理员身份打开 PowerShell，运行 `Add-LocalGroupMember -SID S-1-5-32-578 -Member (whoami)`，再注销后重新登录。DSH 没有以管理员身份运行时，Windows 只让“Hyper-V Administrators”组的成员查询和连接虚拟机；这个组用 SID 指定，任何语言的 Windows 都一样。
3. 在 Hyper-V 管理器里新建一台 Windows 10 或 11 虚拟机，并在里面安装 Node.js 22 或更新版本。
4. 在虚拟机里用你的 Windows 账户登录桌面，保持登录。Hyper-V 的预览窗口可以关掉。
5. 在设置页填写虚拟机名称（与 Hyper-V 管理器里显示的一致），按回车保存。填好之前，DSH 仍按原来的工作方式运行。
6. 点 **配置连接**，在弹出的窗口里输入第 4 步那个账户的用户名和密码（不是 PIN）。Windows 会将凭据加密保存给当前主机账户使用。

**配置连接** 先用这组凭据登录虚拟机，再检查虚拟机里是否已有这个账户登录的桌面、是否装了 Node.js 22 或更新版本。结果会指出该做哪一步：Hyper-V 没打开指向第 1 步，账户没有权限指向第 2 步，找不到虚拟机指向第 5 步，登录失败指向第 4、6 步；凭据可用但虚拟机里还差桌面登录或 Node.js 时，凭据已保存，补上那一步后再点一次 **配置连接** 检查。Windows 的原始提示放在结果的提示框里。

之后浏览器、截图、鼠标和键盘操作都在选定的虚拟机内执行。截图会复制回主机。应用读写虚拟机里的文件，并使用虚拟机安装的软件和运行环境。需要处理主机文件时，先把文件复制或共享到虚拟机。Hyper-V 管理器里的预览窗口可以关闭。要取消操作，用主机 DSH 的停止按钮。连接、登录或启动失败时，本轮操作会暂停。要回到本机操作，选回 **少打扰** 或 **前台操作**。

### Windows 沙盒（WSB）

适合不想自己建 Hyper-V 虚拟机、只需要临时干净 Windows 桌面的场景（要求 **Windows 专业版 / 企业版 / 教育版**，Windows 家庭版不包含此功能）。与 Hyper-V、WinRM 不同，Windows 沙盒**不需要输入账号密码或保留目标机登录会话**。在 **工作方式** 选 **虚拟机** 并切到 **Windows 沙盒（WSB）** 后，按设置页的 3 步准备：

1. 在“启用或关闭 Windows 功能”里勾选 **Windows 沙盒**（`Containers-DisposableClientVM`），然后在电源菜单点 **重启**。首次从开始菜单打开沙盒时，Windows 可能需要从 Microsoft Store 下载客户端。等沙盒桌面出现后关闭窗口，插件就可以启动自己的实例。
2. **本机安装 Node.js 22+**：沙盒启动时会以只读方式映射本机 Node.js 目录和插件运行文件，无需在沙盒内部重复安装 Node.js。
3. **检查环境**：选好 Windows 沙盒后点 **检查环境**（无需填写名称或地址）。

DSH 在第一次调用沙盒里的桌面工具时启动沙盒。关闭沙盒会清空其中的修改，下一次调用桌面工具才会启动新沙盒。如果另一个沙盒还在运行，DSH 会提示你稍后重试。请先把需要保留的文件存到宿主机，再关闭沙盒。

### 本机 VirtualBox

在“工作方式 → 虚拟机 → VirtualBox（本机）”选择当前 Windows 用户注册的虚拟机。启动客机，安装 Oracle Guest Additions 和 Node.js 22 或更高版本，登录要操控的 Windows 桌面。回到设置页刷新列表，选择虚拟机（选中即保存），点“配置连接”，输入刚才登录客机的账户和密码。DSH 按虚拟机 ID 连接，改名后选择仍然有效。

连接使用 VirtualBox 7.2 的 Guest Control，无需客机 IP、端口转发或 WinRM。关闭客机或退出该桌面会中断操控。重新登录同一账户后可再次连接。

### 远程 Windows（WinRM）

适合没有 Hyper-V 的 **Windows 家庭版**、**VMware** / **VirtualBox** 里的 Windows 虚拟机，或同一网络里的 **另一台 Windows 电脑**。这是实验功能：设置、连接和接力已有离线与契约测试，还没在真实的 VMware 或 VirtualBox 虚拟机上走完整个流程，用到问题请在 [#101](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/101) 反馈。在 **工作方式** 选 **虚拟机** 并切到 **远程 Windows（WinRM）** 后，设置页会列出下面 5 步配置：

1. **在目标 Windows 上开启 WinRM**：在目标虚拟机或电脑里用管理员权限打开 PowerShell，运行：

   ```powershell
   Enable-PSRemoting -Force -SkipNetworkProfileCheck
   ```

2. **确认目标机桌面与 Node.js**：目标 Windows 需要保持已登录且未锁屏的桌面会话，并已安装 **Node.js 22 或更高版本**。
3. **填写目标地址**：填入目标主机名、IP，或 `IP:端口`：
   - **VMware（NAT 或桥接）**：通常直接填写虚拟机内的 IP 地址。
   - **VirtualBox**：使用 Host-Only（仅主机）或桥接网络时直接填虚拟机 IP；若使用 NAT 网络，请在虚拟机网络设置里添加端口转发（例如将宿主机 `127.0.0.1` 的 `55985` 端口转发到虚拟机的 `5985` 端口），然后在地址栏填 `127.0.0.1:55985`。
4. **在本机启用 WinRM 客户端并添加受信任主机**：如果本机与目标机不在同一域内，在本机用管理员权限打开 PowerShell 运行（把 `<address>` 换成目标地址或主机名）：

   ```powershell
   Start-Service WinRM; Set-Item WSMan:\localhost\Client\TrustedHosts -Value '<address>' -Concatenate -Force
   ```

   如果之后连接时提示本机 WinRM 服务未运行，说明电脑重启后该服务回到了停止状态，在本机再次启动 WinRM 服务（或将“Windows Remote Management”服务启动类型设为“自动”）即可。
5. **连接并保存凭据**：按设置页引导连接并在 Windows 凭据弹窗中输入目标机用户名和密码。凭据会用 Windows DPAPI 加密，仅保存给当前本机 Windows 账户使用。

   如果确认凭据正确但仍收到“拒绝访问”，请在目标机用管理员 PowerShell 查看 `(Get-PSSessionConfiguration -Name Microsoft.PowerShell).Permission`。若端点允许 Remote Management Users，可把已经登录目标机桌面的专用账号加入这个组后重试。Windows 可能会筛除本地管理员账户远程登录时的管理员权限，所以即使该账号是本地管理员，也需要核对端点权限。

连接成功后，后续复用与 Hyper-V 相同的桌面接力通道，所有界面查看、键鼠和文件操作均在目标 Windows 桌面会话内运行。要回到本机操作，选回 **少打扰** 或 **前台操作**。

### Agent 看不到电脑操控工具

先在诊断 TXT 中找“宿主 MCP 注册”。`configuredToolCount` 是设置允许的工具数，`registeredToolCount` 是宿主全局注册表里的工具数，`liveAdapterCount` 是同一宿主进程中运行的 Wincu 实例数。`firstBridgeStartupMs` 记录首次等待 MCP 桥接启动和工具注册的总耗时。桥接版本提供状态接口时，还会显示连接状态、桥接注册数和连接错误。懒启动最初只注册管理工具。这些信息来自正在运行的 DSH，独立自检只检查插件后端。

宿主注册了工具、当前 Agent 仍看不到时，查看该 Agent 的工具列表。该会话如果有 Cordis 检查工具，先通过 `cordis_inspect_list` 确认 `Tool` provider，再用 `cordis_inspect_query` 查询 `{"platform":"host","provider":"Tool","method":"listTools","input":{}}`。DSH 按 Agent 作用域决定全局工具是否可见，自定义 preset 的筛选也可能影响结果。0.2.2-rc.3 自带 preset 使用 `@deepseek-ai/dsh-agent-preset` 的 `config.plugins` 条目列表，例如 `@deepseek-ai/dsh-web-app/presets/minimal.patch.yml`。插件的 `mcp-dsh-computer-use-win` 是宿主 Loader 条目的 ID，标准安装已挂载该条目。

如果报告里的 `peerMismatches` 列出了不同版本，用该 DSH 安装随附的桥接包复测。工具注册已在 0.2.2-rc.3 和 rc.5 同版本组合，以及 rc.3 宿主搭配 rc.5 桥接的组合中验证。

### 浏览器操控（Browser Use）

在最上面的 **总开关** 卡片里可独立切换 **浏览器操控**（`browserEnabled`，默认开启）：关闭后工具定义不再暴露 `browserTab` 参数与网页引导语，不启动任何浏览器进程，`health` / `list_windows` 中的 `browserLane` 处于禁用状态，且网页调用会被显式拒绝（`WCU_BROWSER_DISABLED`）；下方浏览器子选项随之禁用并保留原值。

DSH 浏览器按需启动。首次用 `set_value` 时只传 `elementId: "new-tab"` 和网址 `value`，之后用返回的 `opened.id` 读取网页。启动失败时，`list_windows` 和 `health` 的 `browserLane.agent` 会显示 Chromium 启动状态和可用的退出原因。要读取原本已打开的可见窗口，使用 `list_windows` 返回的 `nativeWindowHandle`，再调用 `snapshot`。此时省略 `browserTab` 或传 `"desktop"`，后续操作使用新快照里的桌面控件和坐标。

“优先用网页控件”在 **总开关** 卡片里，紧挨着浏览器操控；“显示浏览器窗口”在 **网页与浏览器** 卡片的“DSH 专用浏览器”框里。两项默认打开。DSH 专用浏览器单独启动，用哪个浏览器由“浏览器”这一项决定：默认跟随 Windows 的默认浏览器，默认浏览器不是 Edge 或 Chrome 时用已安装的 Chrome 或 Edge。默认使用临时的空白配置，不加载扩展，不带你的登录、Cookie 和浏览记录（打开“保留网站登录”后改用保留的配置，见下段）；退出 DSH 后关闭；无头模式空闲 10 分钟、可见窗口空闲 2 小时后自动关闭，页面活动也延长计时。窗口请求在后台创建，普通网页操作不移动系统鼠标；Chrome 的 JavaScript 模态弹窗实测可能短暂来到前台，不能保证可见浏览器始终不影响焦点；你可以自己切换标签页观看。提示参照 Codex 的浏览器操控，不遮挡网页内容：专用浏览器的窗口框是 DSH 蓝，和你自己的浏览器一眼能分开；DSH 正在操作的标签页，图标换成蓝色箭头，这一轮结束后换回网页自己的图标；网页上一个带光晕的小箭头停在 DSH 点的位置，鼠标点击会穿过它，截图里也没有它。关掉“显示浏览器窗口”后，浏览器在后台运行，没有窗口。JavaScript 模态弹窗会暂停页面脚本，标签页图标在弹窗关闭后同步。

多个 DSH 会话使用同一个保留配置时，通过 Windows 私有命名管道共用浏览器。各任务应使用自己打开的标签页 ID。插件按配置目录协调启动、退出和崩溃恢复。结束最早启动它的会话不会关闭其他会话正在用的标签页；最后一个会话退出后正常关闭并保存 Cookie。所有服务意外结束时，独立清理进程会在确认没有活跃会话后关闭浏览器。不同会话的“显示浏览器窗口”设置不一致时会明确报冲突，先结束旧会话或统一设置再重试。

“保留网站登录”默认关闭。打开后可选择 **保留范围**（`browserSignInMode`）：

- **全部网站（默认，`all`）**：沿用原有按浏览器共享的保留配置（`%USERPROFILE%\.dsh\dsh-computer-use-win\agent-browser` 下的 `kept-edge`、`kept-chrome`），在 DSH 浏览器窗口里登录过的网站都会保持登录（包含会话 Cookie），对升级旧用户完全兼容且不删除已有数据。
- **仅指定网站（`allowlist`，#133）**：缩小攻击面。仅你明确添加到列表中的 HTTPS 网站域名（`browserSignInSites`，最多 64 个，按官方 Mozilla Public Suffix List 含 ICANN 与 PRIVATE 分区校验，拒绝裸 IP、明文 `http://`、公网自定义端口与 `com.cn`/`github.io`/`duckdns.org` 等公共后缀；规则按域名生效而非按端口隔离，运行时对同一已允许域名下的 HTTPS 端口按域名匹配，与浏览器按域名共享 Cookie 的机制一致）才会保留登录，且默认**每个网站独享各自独立的持久配置目录**（`kept-site-<browser>-<hash>`），互不共享 Cookie、本地存储或 Service Worker；**所有未列出的网站全部运行在完全独立的临时一次性配置中**。列表为空时默认不保留任何网站（fail-closed），且不会把你的完整白名单域名列表发进模型提示词。每个独立站点配置内启用 Host + 客户端双层围栏，拦截越界的主页面导航（地址栏、页内链接、HTTP 302 跳转、表单提交、弹窗新标签页首请求前拦截与历史前进/后退）、越界嵌入页（`iframe`/OOPIF，同时从控件树与 `find` 中排除）以及可能携带同注册域父 Cookie 或指向另一白名单站点的越界子资源请求（报错仅显示目标 origin，不暴露路径）；对于既不在当前站点注册域（不共享该站点 Cookie）也不在白名单中的其他外域，非 Document 子资源（如 CDN、第三方接口等）按域放行以保证页面正常渲染。外部网址需用 `dsh:new-tab` 在独立临时配置中打开，避免误路由至已连接的个人浏览器。若站点依赖第三方单点登录（OAuth/SSO）跨域跳转，可将身份提供方域名加入「仅指定网站」并把 **登录数据隔离**（`browserSignInIsolation`）从默认的 **按网站隔离（`isolated`）** 切为 **白名单共用（`shared`，#142）**：列表内站点共用一个独立持久配置目录（`kept-allowlist-<browser>`），未列入站点仍保持拦截并走独立临时配置（切回按网站隔离时原有单站目录自动复用）；也可改用「本地浏览器（扩展连接）」或「全部网站」模式。
- **高级选项、策略收紧门禁与已保留数据查看/清理**：在保留网站登录卡片内展开 **高级选项**，可切换 **域名匹配**（`browserSignInMatch`）：默认 **包含子域名**（`subdomains`，如 `github.com` 含 `gist.github.com` 共用该站点的独立配置；若同时添加了更具体的子域名规则，按最长后缀优先隔离），也可收紧为 **仅精确域名**（`exact`，仅匹配该域名本身，其他子域走临时配置且连同子帧与同域子资源一并拦截），并可在 **按网站隔离（`isolated`）** 与 **白名单共用（`shared`）** 间切换 `browserSignInIsolation`。收紧策略（关闭开关、`all → allowlist`、`subdomains → exact`、`shared → isolated` 或移除站点）会立即跳过防抖触发桥接重建，并在新配置就绪前同步拒绝后续浏览器工具调用（`WCU_BROWSER_SIGNIN_APPLYING`，设置页同步提示应用中状态），确保旧会话与已撤销标签页不会在切换窗口内被继续操作。同一面板内可直接查看本地磁盘上已保存的所有保留登录配置（含已停用但仍留有数据的站点、旧版全站共享配置及运行状态），支持一键“重新允许”或带两步服务端一次性确认令牌（`prepare-clear` → `clear`，并校验本机回环连接与反跨站请求头）的单项/全部清除（绝不因取消勾选或关闭开关而静默删除磁盘数据；有任务占用或跨进程锁占用时拒绝删除，Chromium 与 Firefox BiDi 均走统一跨进程锁保护）。Firefox BiDi 通道暂不支持按站点白名单多配置隔离（开启白名单时明确返回 `BROWSER_SIGNIN_ALLOWLIST_UNSUPPORTED_IN_FIREFOX`）。

第一次用到要登录的网站时，agent 会请你在这个蓝框窗口里登录一次，密码和验证码由你自己输入；“显示浏览器窗口”关着时要先打开它。使用 DSH 专用浏览器时不用设置你自己的浏览器，也不弹允许提示。要使用已经登录的个人浏览器，请看下方「浏览器扩展」（设置页的「本地浏览器」框）。用 Edge 时，Edge 会自动用 Windows 上的微软账户登录这个配置，微软自家的网站直接是登录状态（实测 Edge 156 没有开关能关掉）；不想这样就选 Chrome。关掉开关或从列表移除网站后，已保存的本地配置仍保留在磁盘上，可通过设置页的显式清除按钮或退出 DSH 后手动删除文件夹来清空。打开这个开关时，设置页会说明这些，并列出风险：DSH 会以你的身份操作你在这里登录过的网站；网页上的文字可能诱导 agent；不使用本地调试端口，但登录保存在本地配置文件夹中，同账户下的本机其他程序也能读取使用。更改保留登录相关设置会在当前动作结束后重连插件服务，并关闭已打开的 DSH 浏览器。

浏览器操控、读取界面（截图、控件树、文字识别、等待）和在后台完成的控件操作，都不显示屏幕边缘、提示条和鼠标标签，也不挂全局 Esc：这样的一轮操作里，你在其他程序按 Esc 不会被拦下；要停止，用 DSH 里的停止按钮。同一轮里一旦用到真实的鼠标或键盘，接管提示和 Esc 从这一步开始照常生效；按 Esc 停下的一轮，后续的浏览器操控也不再执行。

网页能完成的步骤优先使用浏览器通道；原生应用、浏览器工具栏、无可用 CDP 连接、浏览器通道无法处理的内容，转为同一目标窗口的 UIA，再用截图/OCR/坐标兜底。必须重新读取桌面状态，不把网页坐标当屏幕坐标。不确定是否成功的动作先观察再决定，不能盲目重放。停止、取消、权限拒绝、禁用或只读控件，不允许通过桌面输入绕过。临时浏览器没有用户登录状态，不能代替已登录工作流。精简/自定义禁用 set_value 时不能新开标签页。设置修改在当前动作完成后重连，会关闭临时浏览器。

Firefox 系网页通道为实验功能：选择“Firefox 系（实验性）”后，自动启动需关闭“显示浏览器窗口”；也可以通过显式 BiDi 端点连接单独启动的浏览器。默认浏览器选项仍按上述 Chrome/Edge 规则回退。Firefox 不具备上述蓝色状态提示、可见登录和多会话共享流程；具体范围见 [BiDi 说明](browser-bidi.md)。桌面通道读取现有 Gecko 窗口无需启用实验选项。便携版等没在 Windows 里登记的浏览器，选“自定义”填程序的完整路径（`browserPath`），Firefox 系和 Chromium 系都可以；旁边的“检查”按插件的方式在后台试启动一次，起不来时说明原因（企业策略关掉了开发者工具、缺 VC++ 运行库、Windows 拒绝启动没有签名的程序）。见 [浏览器怎么找、起不来怎么办](browser-setup.md)。

**WSL 专用 Linux 浏览器（0.6.9）**：在 WSL 中运行时，DSH 专用浏览器查找已安装的 Linux Chrome、Chromium 或 Microsoft Edge，并通过同系统 `--remote-debugging-pipe` 通信（不开 CDP TCP 端口、不启用 `--no-sandbox`、不自动安装浏览器）。开启“显示窗口”时需具备 WSLg（`DISPLAY` 或 `WAYLAND_DISPLAY`），否则明确提示 `BROWSER_DISPLAY_UNAVAILABLE` 并引导关闭窗口改为无头模式。临时配置保存在 Linux POSIX 目录（避开 `/mnt/<drive>` 等 DrvFs 挂载），并与 Windows PID 命名空间隔离；首批 WSL 模式暂不支持“保留网站登录”（显式返回 `BROWSER_KEPT_PROFILE_UNSUPPORTED_IN_WSL`）。

### 工具加载

工具加载在 **工作方式** 卡片里，和桌面操控并排。在下拉框里选 **全部 / 懒启动 / 精简 / 自定义**，默认全部（一次加载 26 项；以前选定的方案照旧），ⓘ 里说明当前方案和加载几项。每项设置左边是一张随设置变化的小示意图，右边是名称和开关或下拉框，两项一行，名称下面不再另写一行小字。详细说明收在 ⓘ 图标里，鼠标停上去、点一下或用键盘聚焦时在图标上方弹出，不会被鼠标指针挡住；鼠标可以移到说明上，点一下后移开也不消失，按 Esc 或点别处关闭。精简固定加载 12 项；自定义才展开内部缩进清单，支持逐项、分组、全选和全部关闭。切换方案会保留自定义勾选，改动在当前动作结束时生效，重启保留选择。agent 不能重新启用用户关闭的工具。

懒启动仅注册管理入口，允许全部工具按需加载；任务里要先加载工具，会多走几步（0.6.5 实测完成同样的任务比全部慢约 30%，所以默认改回全部）；启动显示“1 项，允许全部 26 项”。从别的方案切到自定义时，清单默认全部勾选；连续勾选几项时稍等片刻一起生效，工具只重启一次。已经选定的自定义清单照常显示。使用桌面工具前需要加载，`reset` 恢复为管理入口。

### 接管提示

屏幕边缘光晕与提示条、DSH 光标独立开关。「任务清单」选择「先列计划」或「自动分组」。默认先列计划，由 DSH 在首次操作前列出本轮的主要任务。自动分组按连续的同类操作归类，无需模型额外输出。「更多选项」可修改提示文字、位置、结束后的隐藏延时和录屏可见性，也可隐藏提示条的停止键。默认提示条随 Windows 的应用深浅色模式变化，沿用 DSH 的界面语言，停止键以键帽显示。按键提示关闭后，Esc 和自定义停止键仍有效。点击「预览」查看屏幕上的效果。提示层不抢焦点，鼠标可以穿过。

DSH 光标是一个深色软三角，带白色描边和蓝色光晕，倾斜角度和 Windows 箭头一致。后端每次移动或点击都把目标点告诉提示层。少打扰方式下，提示层的光标从上一个位置平滑滑到新落点（约 260 毫秒），点击时在到达处放出一圈波纹。系统鼠标回到你的位置，提示层的光标仍标出 DSH 操作的位置。DSH 还没移动或点击时不显示光标。前台方式下 DSH 直接移动真实鼠标，所以 Windows 鼠标本身在这一轮里换成 DSH 的三角（各种形状都换，包括文本光标和手形），光晕和点击波纹跟着它。鼠标从当前位置滑到操作落点，用时约 0.2–0.45 秒。拖动时只滑到起点，再按给定路径逐点移动。动作结束后，鼠标停在最后的落点，下次从当时的位置开始移动。这一轮结束、按 Esc 停止、关闭“鼠标提示”或插件退出时，Windows 重新载入你自己的鼠标方案；插件进程被强行结束时，下次启动会先恢复。

“缩小 DSH 窗口”默认开启，只在前台方式下生效：一轮操作第一次用到鼠标或键盘时，DSH 主窗口用 240 毫秒动画缩到当前显示器工作区的右上角（约占工作区宽的 30%、高的 66%，1920×1080、100% 缩放时约 560×680 像素），显示在其他窗口上面、不抢焦点。DSH 要在被这个窗口挡住的位置点击、拖动或滚动时，它先退到所有窗口后面，等 DSH 操作别处时再回到最上面；这一轮结束、按 Esc 停止或关闭此设置时，窗口回到原来的位置和大小，原来最大化的恢复最大化，期间被最小化的保持最小化。只在插件运行于 DSH 桌面版、且以前台方式操作本机桌面时生效；少打扰方式下你还在照常用电脑，窗口保持原样；选虚拟机时也不缩。

“远程与录屏可见”默认开启，让 UU、屏幕共享及录屏可以捕获提示和思考与操作浮窗，包括浮窗里模型的思考和回复。关闭后请求 Windows 在支持的捕获路径中排除这些内容。组件通过原生活动显示器枚举、显示／会话事件及接管期间 500 毫秒复核刷新，处理虚拟屏幕新增、移除、重连和布局／DPI 变化（多屏拔插时自动钳制在当前工作区，高分屏按实际 DPI 缩放排版）。

**长任务防休眠（`preventSleepDuringTasks`，`0.7.0`，默认关闭）**：位于「接管提示与停止」卡片中。开启后在自动化任务执行期间仅调用 `ES_SYSTEM_REQUIRED` 防止 Windows 进入系统睡眠（不强迫亮屏，允许正常息屏省电），任务结束或停止后立即还原系统电源策略。

**人工交接（Handoff）与隐私幕布（`0.7.0`）**：遇到网页/桌面密码框、验证码、支付、扫码或用户主动暂停时，统一交接状态机 `HandoffStore` 将等待过程与 90 秒工具超时解耦，同时升起 **隐私幕布** 暂停截屏与页面读取。你可以在对话内嵌接管卡、全局底栏 `HandoffDock`（当当前对话已显示内嵌卡片时自动互斥隐藏，避免重复叠卡）、扩展侧栏、全局 `Ctrl+Shift+K` 面板、原生悬浮条软暂停（`Pause` 键或悬停暂停区 300 ms）或 `/wincu pause` / `/wincu resume` 控制交接。点击「我已完成，继续」后进入 `resuming_verify` 强制只读屏障，模型必须先对原目标完成一次可核实的只读观察，才允许继续写入（SSO/登录弹窗关闭后自动启用回退目标校验避免死锁）。

**空闲软休眠（`0.7.0`）**：在确认无在途工具调用、无等待人工交接、无示教录制且无活跃下载后，四门禁空闲软休眠控制器回收空闲的 UIA 工作进程与瞬时缓存以降低长期闲置内存占用（不关闭浏览器标签页、不注销 MCP 工具），下一次调用自动唤醒。

DSH 从一轮操作第一次用到鼠标或键盘开始持续显示紧凑接管胶囊与柔和边缘光晕，包括之后的截图、读取和短暂思考。轮次完成、取消或异常退出后按延时收起；最后一次工具活动或模型输出后空闲 30 秒，也会收起提示并释放占用，下一次调用重新显示。仍在执行的动作不会被当作空闲。普通文件读写或 shell 命令不单独触发提示。多对话操作不同浏览器标签页时支持交错并发；其他对话正在接管桌面时返回 `COMPUTER_USE_BUSY`，此时调用被动 `wait` 会在原会话释放锁时提前唤醒，避免两个任务交错操作鼠标。独立 `stdio` 客户端（非 DSH）提供与键盘接管解耦的独立进度浮窗与按实例停止（`#179`，点击「停止本实例」或按 `Pause` 仅停止当前实例，需 `wcu-settings resume --harness <id> --pid <PID>` 或重启恢复）。

### 对话中的操作记录

DSH 操作时，这一轮最下面显示任务清单，不再一次一行地列出工具调用；轮次结束后由汇总行收起每一步，点开可看相关截图与检查入口，并可直接点 **存为工作流**（将刚跑通的浏览器、桌面或跨端混合回合编译为不含输入明文的 v2 草稿，自动关联下载产物 `$artifact:download_1`）或 **导出回合报告**（生成零外链、严格 CSP 的单文件离线 HTML 回合报告，含双端 `v7` 四态、隐私幕布占位与跨端文件交接带）。重开对话时从已有会话事件恢复。输入已发送与效果已验证分开表达，未完成和已停止会明确显示。浏览器搜索摘要以实际输入、提交和后续观察为依据。

控件操作优先在后台完成：Win32 按钮用 BM_CLICK，输入框用 EM_REPLACESEL，带滚动条的控件用 WM_VSCROLL，其他控件用 UIA，不动鼠标、不抢前台；有的程序在 UIA 调用里会自己切到前台或移动鼠标，插件随即还回去。坐标点击、粘贴和按键仍用当前 Windows 桌面的真实鼠标键盘：目标窗口只在这一步来到前面，点击前检查落点没有被别的窗口挡住；做完后，前台还给你原来的窗口。少打扰方式下，鼠标若还停在 DSH 放的位置就移回你原来的位置。动作打开了菜单、下拉列表或对话框，或者你中途换了窗口、移了鼠标，就保持现状。前台还给你之后，不指定窗口的后续操作仍对准 DSH 刚操作的窗口。粘贴的文字不进剪贴板历史（Win+V），粘贴后恢复原来的剪贴板。

### 停止与恢复

按 **Esc** 可以停止电脑操控和本轮对话，排队的消息保留。DSH 在两次操作之间思考时也能停止。也可以在“按 Esc 停止”旁点“添加按键”，按 F8 或 Ctrl + Alt + K 等按键／组合键，录好即生效；“去掉”清除额外的键，只留 Esc。录制时 Esc 用于取消；失焦或 15 秒未录入会退出录制。

Esc 只停止当前这一轮及其排队操作，同一轮不会自动重试。下次发起任务或发送“继续”时自动可用，无需进入设置恢复。普通鼠标移动与其他按键不会停止；仅忽略携带插件标记的自身按键，未带该标记的远程 Esc 也可停止。关闭装饰提示仍保留停止监听。同一 Windows 用户会话内，一处停止会通知其他正在控制桌面的插件后端。浏览器操控、读取界面和后台控件操作不占用 Esc；一轮操作用到鼠标键盘之前，要停止请用 DSH 里的停止按钮。

取消会在可分段输入与 UIA 解析后的执行边界检查，并在收尾时释放按住的输入。已送达应用的操作无法撤回，阻塞的应用 Provider 调用需要先返回。按 Esc 不会请求重启或退出 DSH，也不能据此判断应用崩溃。

### 自我学习

**高级** 里有两个下拉框：

- **自我学习**：**说了才学**（默认）、**自动学习**、**关闭**。说了才学：事前（先说明准备让 DSH 记住或录制接下来的操作）或事后（任务做完后说“学一下”或“记住这次的做法”，基于当前会话隔离的纯内存脱敏轨迹回溯，不落盘轨迹）都可以把管用的做法记成经验或工作流。自动学习：另外在每次任务结束时在本机记下用了哪些控件和操作（不记输入的文字、密码、网页内容和截图），到时候用当前对话的模型整理成经验。关闭：不记新经验，也不把已有经验交给模型（已保存且启用的工作流仍可按需召回和运行）。
- **整理频率**：每天、每周（默认）、每 20 次。只在自动学习时能改；每天和每周还要攒够 5 次任务，第一次整理不等满一个周期。每次整理是一次模型请求，失败后一小时内不再试。

下面一行汇总当前已保存的经验、工作流与站点配方数量。点 **查看（已学到的内容）** 打开双标签页工作台：
- **工作流与配方**：集中管理已保存工作流、待审草稿（支持直接预览/编辑步骤、审阅风险标红后转正）、可视化导入（Chrome DevTools Recorder JSON 或 DSH 便携包）、导出、页面/UIA 漂移重锚（`workflow-repin`）、填参弹窗 **「一键发送并立即运行」**（不支持直发时自动降级复制提示），以及纯声明式本地 **站点配方**（内置 GitHub / arXiv 等多个免登录只读站点配方，支持预览、试跑、本地覆写 `eject` 与还原默认 `reset`）。
- **经验笔记**：管理按应用/网站归因的自学习经验，支持重新启用与删除，并在软件升级版本漂移或连续失败后标记「待复核」；自动学习时点 **立即整理** 马上整理一次（这次 DSH 启动后还没做过任务时，等下一次任务结束）。改「自我学习」会重启插件的工具服务，因为工具说明随之改变；改「整理频率」不会。

## English

Upgrade and fully restart DSH Desktop, then open **Settings → Computer Use** (mouse icon; 电脑操控 in the Chinese interface). A plugin-page entry and the legacy configurable card are also available. Modern DSH uses the `mcp-dsh-computer-use-win` Config namespace; the older API uses `windows-computer-use`. Back up and remove any temporary duplicate adapter/MCP override added for #29 before using the bundled entry.

The plugin list shows a short introduction that opens the complete settings page. Star and Issue links stay at the top of that page; **Collapse** at the right end of that note hides it, leaving a GitHub link and an expand arrow in the title row; the arrow restores it. The Chinese note fits one line in the settings dialog. The choice saves at once, persists across restarts and upgrades, and neither saves nor discards other pending changes. An unavailable host form shows an explicit state and cannot be edited. Version 0.4.3 supplies live-field metadata and the shared reference protocol for mixed-version validators, and confirms saved values against the host response.

**Restore defaults** at the bottom right returns every setting you changed to its default. It asks once, then clears the saved values instead of writing the defaults back, so later default changes reach you too. With nothing changed the button is disabled. Saved VM credentials, website sign-ins and per-chat choices are kept.

### Scene presets, view density, quick command palette & Connection Doctor (`0.7.0`)

- **3 scene presets:** The top bar offers **Everyday office (Default)** (Low disruption + local browser extension + All 26 tools), **Privacy isolated** (Low disruption + extension/remote debugging/learning/recording visibility off; never forces an unconfigured VM switch), and **Fast foreground** (Foreground + Shrink DSH + Lite 12 tools). Selecting a preset shows a diff preview (and notes whether a bridge reconnect is needed) before applying; manual edits show a read-only **Custom** tag. Presets **never modify extension-side access tiers (Strict / Balanced / Trusted sites)**.
- **Compact / Full view density:** Persisted in frontend `localStorage` so everyday settings stay concise and full details can be expanded when needed.
- **Quick command palette (`Ctrl+Shift+K`):** Available globally in DSH (IME-composition safe) to run Connection Doctor checks, pause/resume control, export recent HTML turn reports, toggle view density, jump to the workflow workbench, or run saved workflows.
- **Connection Doctor & Copy summary:** Live 4-check diagnostics across **1. Desktop service & permissions**, **2. Local extension bridge**, **3. Browser extension**, and **4. Target page connectivity**, paired with 8 fix actions (`restart_bridge`, `restore_control_dir`, `repair_native_host`, `register_custom_browser`, `open_extension_guide`, `open_store`, `evict_dead_browser`, `probe_target_page`) and **Copy summary**. On private-folder ACL failures (`storage_untrusted`, `#180`), Doctor surfaces read-only sanitized `[unresolved SID]` hints and manual verification guidance without modifying NTFS ACLs, and redacts account SIDs to `<sid>` in copied summaries. For standalone AI clients (Antigravity, Cursor, OpenClaw, etc.), run `wcu-settings web --harness <id>` for the matching local Web Settings UI, or expand **Advanced → Use in other AI clients** in DSH Settings.
- **WSL2 diagnostic card & setup guide:** Under WSL2, Doctor renders a dedicated **WSL2 Diagnostics** card showing NAT/Mirrored networking, WSLg status, the Windows Named Pipe boundary (Windows extensions cannot cross the WSL2 VM boundary), and a copyable `.wslconfig` snippet (`[wsl2]` / `networkingMode=mirrored`, followed by `wsl --shutdown` on Windows PowerShell) for Path B (host Windows browser via Remote debugging), alongside Path A (native Linux Chrome/Chromium/Edge over `--remote-debugging-pipe`).

DSH checks npm’s `latest` at startup. In **Settings → Computer Use**, the update button is at the top right, to the left of the GitHub link when the project note is folded. Click **Check for updates** to check again immediately. When a release is available, click **Update**. **Update** then has the plugin install that exact version straight from npm with DSH’s own pnpm: from the official npm registry, or from the Tencent Cloud or npmmirror mirror when the registry cannot be reached. The plugin market is not involved, so you can update on release day. Progress appears below the title, and **Stop update** is available until file replacement starts. Opening settings repeats a failed check or one older than six hours. The updater checks host compatibility and whether the files can be replaced. If a DSH task is running, wait for it to finish before updating. Once installation finishes, choose **Restart now** to apply the update, or **Later** and use **Restart to finish** beside the title.

**From 0.6.6**, the **Updates** card, just above **Advanced** on the settings page, has two switches. **Auto-check** is on by default: DSH asks npm once at startup, and opening the settings page asks again after a failed check or one older than six hours; turned off, the plugin asks only when you click **Check for updates**. **Auto-update** is off by default: when on, a new version found at startup is installed right away, through the same steps as **Update** but without the dialog. The title then shows **Updated** and **Restart to finish**, and the new version runs after DSH restarts. If a DSH task is running, the plugin folder is in use, or the install fails, nothing is installed that time: the title shows **Update failed** and **Retry**, with the reason below. **Auto-update** needs the package manager DSH hands the plugin: DSH Desktop provides it; a `dsh web` started from the command line does not: there the **Auto-update** switch is locked, and **Update** opens the upgrade steps.

The settings page of 0.6.4 and earlier waits for the plugin market to list the new version, and the market lists a release only 24 hours after it is published, so on release day **Update** keeps waiting for the market. To skip the wait, run the install command above in the DSH terminal, then quit from the tray and reopen DSH Desktop: plugins installed from the DSH terminal are not held for 24 hours. Once 0.6.5 or later is installed, later releases update from the settings page on the day they are published.

Reloading settings in the same window recovers the confirmation for an update started there. **Later** or Escape dismisses the dialog. **Restart to finish** stays by the title while a restart is required and can reopen the dialog.

Report a problem exports one TXT at a time. If writing to Windows Downloads fails, Save As lets you choose another location. After saving, the plugin selects the file in File Explorer and asks the default browser to open GitHub’s new-issue page. The dialog shows the file name, full path and whether the issue page opened. The TXT contains environment details, relevant settings, a self-test, the last 30 tool calls, up to 200 plugin log lines and a summary of DSH's 3 newest crash reports: their source, phase and version, the opening lines of the error and of the Host's diagnostic, and any later lines in those two sections that name the plugin. Renderer console output is excluded completely, even when a line mentions the plugin. Tool input text is kept as its length. Log entries that cannot be reliably redacted are omitted. You can attach screenshots separately.

### Plugin data folder

Plugin data defaults to `%USERPROFILE%\.dsh\dsh-computer-use-win`, or the same subfolder of a configured `DSH_HOME`. A directory junction for the whole DSH home also relocates new plugin data.

**Migrating an existing installation (#117).** If only `%LOCALAPPDATA%\dsh-computer-use-win` exists, an upgrade keeps using it, including browser sign-ins, downloads, workflows, learning notes and saved VM connections.

1. Quit DSH from the tray and close browsers using the plugin. Under the same Windows account, copy the entire old folder to `.dsh\dsh-computer-use-win`. If the DSH home is already a junction, copy directly to its destination drive. Preserve NTFS permissions and limit access to your account, administrators and SYSTEM. Compare both copies first if the destination already contains data.
2. Verify the copy, then rename the old folder as a backup. For unpacked extensions or older plugin versions, put a directory junction at the original path so the browser's saved installation path still works. With the default DSH home, run `New-Item -ItemType Junction -Path "$env:LOCALAPPDATA\dsh-computer-use-win" -Target "$env:USERPROFILE\.dsh\dsh-computer-use-win"` in PowerShell. Substitute your own destination when using `DSH_HOME`.
3. Open DSH and check a saved workflow or browser sign-in. When both folders exist, the plugin reads the DSH copy and keeps them separate. To roll back, quit DSH and the browsers, rename the new folder to preserve it, remove only the junction created in step 2, then restore the old folder name. Temporary workers inside guests and browser vendors' profiles stay in their respective environments.

### Work mode

The **Desktop Computer Use** switch (`computerUseEnabled`, on by default) in the **Main switches** card at the top can turn desktop control off independently: doing so hides desktop-only tools (`launch_app`, `ocr`, `move_window`), strips desktop parameters and desktop routing fallback guidance, spawns zero PowerShell desktop/takeover helpers or VMs, and disables the work-mode, indicator, and stop-shortcut controls while preserving their saved values. Similarly, the **Browser Use** switch (`browserEnabled`, on by default) beside it strips `browserTab` and browser routing instructions, disables browser sub-controls, keeps `browserLane` disabled in `health`/`list_windows`, spawns zero browser processes, and rejects browser calls with `WCU_BROWSER_DISABLED`.

The **Chat switch** and **Default control engine** (`desktopEngine`, default `wincu`) sit in the **Main switches** card. **Chat switch** is a choice of three, Default on (`showChatControls: true`). Because DSH `0.3.0-rc.3` enables its built-in Computer Use by default, each chat chooses **one engine only**—either **CUWin Plugin** or **DSH Official** (mutually exclusive). Clicking the composer switch opens the top-level master toggle (**Computer Use**: `On` / `No lane selected` / `Off` / `Inactive`) and segmented **CUWin Plugin / DSH Official** switcher. Under **CUWin Plugin**, Desktop and Browser can be toggled independently (turning off both sub-switches shows `No lane selected` and keeps the menu open so either lane can be turned back on directly; a prior-setup note is shown only when verifiable local usage records exist); switching to **DSH Official** pauses and hides all CUWin tools, prompts, learned recall, and CUWin-only quick actions while persisting your remembered CUWin combination across reloads (never escalating globally disabled lanes, and showing an explicit `Inactive` warning instead of falling back to CUWin when Official is off). Selecting **CUWin Plugin** hides official `cua_run_code`/`cua` tools and the ~16.5 KB `computer-use:dsh-cua` prompt without modifying official config; if a call from the previous engine is still running in the same chat, an overlapping call from the other engine returns `WCU_ENGINE_BUSY` until it finishes (without locking the UI toggle or the whole turn). Commands such as `/wincu desktop off`, `/wincu browser on`, and `/wincu engine official` work too. Changes apply immediately in the current chat; globally disabled controls stay off in every chat. Note: DSH `0.3.0-rc.3`'s built-in **Chat** preset allows web search only—use a standard/agent mode for Computer Use.

With Default off (`chatDefault: off`), a chat created from then on that has no choice of its own starts without control: no Computer Use tools or instructions until you click the switch. The settings page records the moment of that choice (`chatDefaultSince`); chats that existed before keep their control, including scheduled reminders in them. `chatDefault: off` written in the config without that moment applies to every chat without a choice. A subagent without an explicit choice follows its parent while the parent session is available. A fork copies explicit choices made before the fork point and can be switched independently afterward.

While **Chat switch** is Hidden, every chat follows the global settings and per-chat toggle arguments (`on`/`off`/`toggle`/`desktop`/`browser`) are disabled while preserving earlier chat choices. **From `0.7.0`, `/wincu` stays permanently registered** so 6 local operations subcommands (consuming zero model tokens) remain available in every chat regardless of the chat-switch setting: `/wincu status`, `/wincu doctor`, `/wincu pause`, `/wincu resume`, `/wincu workflows` (alias `wf`), and `/wincu save-workflow` (alias `save-wf`).

Choose by whether you are using the PC right now. You can switch at any time; the change applies at once, without a restart:

- **Low disruption** (the default): keep using your PC. Reading windows, pressing buttons and filling in fields go through UI Automation in the background, and web pages are worked in background tabs. Apps DSH opens with `launch_app` run on a hidden desktop in your current Windows session that keeps your account, file permissions, installed apps and the environment DSH started with, and never pop up in front of you; `list_windows` marks their windows `desktop:"background"`. Steps the background cannot do (shortcuts, drags, drawing, apps that accept only real input) borrow your mouse and keyboard at once, without waiting for you to stop: the window DSH works in comes forward, and the window and pointer go back afterwards. What you type or click in that moment is held and replayed once your window is back, so nothing is lost or typed into DSH's window; Esc still stops DSH. DSH waits only where interrupting would break what you are doing: while you hold a key or button (dragging something), have input-method text not yet committed, or use a full-screen app (a game, a slideshow). If a menu or dialog DSH opened stays in front, your next keystroke first gives the foreground back to your window and goes there. Low disruption never keeps a window in front. On the settings page, the ⓘ of Low disruption gives only the key points: a hidden background desktop, the mouse and keyboard borrowed only when needed, and programs there closing when DSH quits.
- **Foreground**: for when you step away. DSH keeps its window in front and uses the mouse and keyboard directly, does not wait for you and does not restore anything between steps, which is fastest and keeps menus open. The banner at the top says DSH is working in the foreground; press Esc to stop at any time.
- **Virtual machine** supports local Hyper-V, Windows Sandbox (WSB), local VirtualBox, and Windows over WinRM. DSH uses the selected system’s desktop, files and apps. Follow the setup steps below for your connection.

Apps on the hidden desktop take UI Automation and window messages only: clicks at screen positions, drags, system key combinations and full-screen screenshots cannot reach them. If an app such as Word or Excel needs real input to edit or save, leave any unsaved work open. When borrowing the foreground is allowed, open a separate copy with `desktop:"current"` and verify the saved file. Shortcuts, Store apps and installed-app names open on your desktop only. A single-instance app already running on your desktop opens its window there. Ordinary settings changes and MCP reconnects keep the apps on the hidden desktop; choosing **Virtual machine** or quitting DSH closes them, and anything unsaved there is lost.

### Virtual machine (Hyper-V)

When **Virtual machine** is selected, the settings page runs a read-only check for the active backend and shows its capabilities: on Windows Home, or with Hyper-V turned off, it says so at once and offers a one-click switch to **Windows Sandbox (WSB)** (when Hyper-V is off on supported editions), **Remote Windows (WinRM)**, or **Low disruption**. Each backend's steps start with Recommended: let DSH do it, a sentence to send to DSH, with a copy button: sent in a new chat, it asks DSH to check each step, do what is missing, and ask you before anything that needs administrator rights or a restart.

Select **Virtual machine** under **Work mode**. The settings page lists these setup steps; they are needed once:

1. Turn on Hyper-V: in “Turn Windows features on or off”, select Hyper-V and restart. Windows Home does not have Hyper-V; switch the backend under **Virtual machine** to **Remote Windows (WinRM)** (next section), or use **Low disruption**.
2. Let your account manage Hyper-V: open PowerShell as administrator, run `Add-LocalGroupMember -SID S-1-5-32-578 -Member (whoami)`, then sign out and back in. When DSH does not run as administrator, Windows lets only members of the Hyper-V Administrators group query and connect to virtual machines; the SID names that group in every Windows language.
3. In Hyper-V Manager, create a Windows 10 or 11 virtual machine and install Node.js 22 or later in it.
4. Sign in to the VM’s desktop with your Windows account and stay signed in. You can close the Hyper-V preview window.
5. Enter the VM’s name on the settings page, exactly as Hyper-V Manager shows it, and press Enter. Until then DSH keeps working in its previous mode.
6. Choose **Configure connection** and enter that account’s user name and password (not a PIN) in the window that opens. Windows encrypts the saved credential for your current host account.

**Configure connection** signs in to the VM with that credential, then checks that the account has a signed-in desktop there and that Node.js 22 or later is installed. The result names the step to look at: step 1 when Hyper-V is off, step 2 when your account lacks permission, step 5 when no VM has that name, steps 4 and 6 when signing in fails. When the credential works but the VM still lacks the signed-in desktop or Node.js, the credential is saved; finish that step and choose **Configure connection** again to check. Windows’ own message is in the result’s tooltip.

Browser work, screenshots, mouse and keyboard actions run in the selected VM. Wincu copies screenshots back to the host, and other application files stay in the VM. You can close the Hyper-V preview window. Use DSH’s Stop button on the host to cancel a task. If the VM is unavailable, the task stops. Select **Low disruption** or **Foreground** to work on the host again.

### Windows Sandbox (WSB)

Use this backend when you want a fresh disposable Windows desktop without creating a Hyper-V VM (requires **Windows Pro, Enterprise, or Education**; Windows Home does not include Windows Sandbox). Unlike Hyper-V and WinRM, Windows Sandbox requires **no guest credentials or pre-signed-in desktop**. Select **Virtual machine** under **Work mode** and switch to **Windows Sandbox (WSB)** for the 3-step setup:

1. Turn on **Windows Sandbox** (`Containers-DisposableClientVM`) in Windows Features, then choose **Restart** in the power menu. On first launch from Start, Windows may download the client from Microsoft Store. Once the sandbox desktop appears, close its window so the plugin can start its own instance.
2. **Install Node.js 22+ on this PC**: the sandbox maps your host Node.js directory and worker files read-only at startup, so no Node.js installation is needed inside the sandbox.
3. **Check readiness**: with Windows Sandbox selected, click **Check readiness** (no VM name or address is needed).

DSH starts the sandbox on the first desktop tool call. Closing the sandbox discards changes inside. The next desktop tool call starts a fresh sandbox. If another sandbox is running, DSH asks you to retry later. Save any files you want to keep to the host PC before closing the sandbox.

### Local VirtualBox

Choose **Work mode → Virtual machine → VirtualBox (local)**. Start a Windows VM registered to your current host account, install Oracle Guest Additions and Node.js 22 or later in the guest, and sign in to its desktop. Refresh the list and select the VM (the choice is saved right away), then choose **Configure connection** and enter the signed-in guest account's user name and password. DSH saves the VM ID, so renaming the VM preserves the selection.

The connection uses VirtualBox 7.2 Guest Control without a guest IP address, port forwarding or WinRM. Shutting down the VM or signing out interrupts desktop control. Sign in to the same account to reconnect.

### Remote Windows (WinRM)

Use this backend on **Windows Home** (where Hyper-V is not available), with a **VMware** or **VirtualBox** Windows VM, or to control **another Windows PC** on the network. It is experimental: setup, connection and relay have offline and contract tests, but the whole flow has not yet been run on a real VMware or VirtualBox VM; please report problems in [#101](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/101). Select **Virtual machine** under **Work mode** and switch to **Remote Windows (WinRM)**; the settings page lists these 5 one-time steps:

1. **Enable WinRM on the target Windows**: open an administrator PowerShell window on the VM or remote PC and run:

   ```powershell
   Enable-PSRemoting -Force -SkipNetworkProfileCheck
   ```

2. **Check the target desktop and Node.js**: keep the target Windows signed in to an unlocked desktop session, with **Node.js 22 or newer** installed.
3. **Enter the target address**: enter the target hostname, IP, or `IP:port`:
   - **VMware (NAT or Bridged)**: use the guest VM’s IP address directly.
   - **VirtualBox**: use the guest IP in Host-Only or Bridged mode; with NAT networking, first add a port-forwarding rule on the host in VirtualBox (for example host `127.0.0.1` port `55985` to guest port `5985`) and enter `127.0.0.1:55985`.
4. **Enable the WinRM client on this PC and trust the target**: if both PCs are not in the same Active Directory domain, open an administrator PowerShell window on this PC and run (replace `<address>` with the target host or IP):

   ```powershell
   Start-Service WinRM; Set-Item WSMan:\localhost\Client\TrustedHosts -Value '<address>' -Concatenate -Force
   ```

   If a later connection reports that the WinRM service is not running on this PC, Windows may have stopped the Manual-startup service after a restart—start the WinRM service again on this PC (or set **Windows Remote Management** to Automatic startup).
5. **Connect and sign in**: follow the settings page prompt to connect and enter the target Windows username and password in the Windows credential prompt. Credentials are encrypted with Windows DPAPI for your current Windows account on this PC only.

   If the credentials are correct and the target still reports access denied, check `(Get-PSSessionConfiguration -Name Microsoft.PowerShell).Permission` in an administrator PowerShell window on the target. If the endpoint allows Remote Management Users, add the dedicated desktop account to that group and try again. Windows can filter administrative rights for remote logons by local administrators, so local administrator membership alone may be insufficient.

Once connected, browser actions, screenshots, mouse and keyboard input, and desktop relay work the same way inside the target Windows session. Select **Low disruption** or **Foreground** to return to your own desktop.

### Computer Use tools are missing from an Agent

Find “Host MCP registration” in the diagnostics TXT. `configuredToolCount` is the number of tools the settings allow. `registeredToolCount` counts Computer Use tools in the Host's global registry. The report also shows connection state, bridge tool count and connection errors when the bridge exposes them. Lazy startup begins with one management tool. The separate self-test checks the plugin backend.

If the global registry has tools but the current Agent cannot see them, check the Agent's own tool list. If Cordis inspection is available in that session, confirm the `Tool` provider with `cordis_inspect_list`, then pass `{"platform":"host","provider":"Tool","method":"listTools","input":{}}` to `cordis_inspect_query`. DSH applies the Agent's scope when exposing global tools, so a custom preset can affect visibility. The shipped 0.2.2-rc.3 presets use the `@deepseek-ai/dsh-agent-preset` declaration's `config.plugins` entry list. See `@deepseek-ai/dsh-web-app/presets/minimal.patch.yml` for an example. A standard install mounts the plugin's Host Loader entry, `mcp-dsh-computer-use-win`.

If `peerMismatches` lists different DSH package versions, retest with the bridge shipped with that DSH installation. Tool registration was verified with matched 0.2.2-rc.3 and rc.5 packages and with a rc.3 host paired with a rc.5 bridge.

The DSH browser starts on demand. To open its first tab, call `set_value` with only `elementId: "new-tab"` and the URL as `value`. Use `opened.id` to read the tab. The `browserLane.agent` field in `list_windows` and `health` reports Chromium's startup state and any available exit reason. To read the intended visible Windows window after a failed launch, call `snapshot` with its `nativeWindowHandle` from `list_windows`. Omit `browserTab` or set it to `"desktop"`. Use desktop IDs and coordinates from the new observation.

Prefer web controls sits in the **Main switches** card, right beside Browser Use; Show window is in the DSH browser box of the **Web and browser** card. Both are on by default. The DSH browser starts separately, in the browser chosen under Browser (by default the Windows default browser, and an installed Chrome or Edge when that is neither), with no extensions and, by default, a temporary empty profile: none of your sign-ins, cookies or history (with Keep sign-ins on it keeps one profile instead; see below). It closes when DSH exits, after 10 idle minutes when headless, or after two idle hours with a visible window. Its window is requested in the background and page actions never move the desktop pointer. Chrome JavaScript modal dialogs may briefly activate the window, so visible operation is not an unconditional focus guarantee. As in Codex's Browser Use, nothing covers the page: the window frame is DSH blue, so it is never taken for your own browser; the tab DSH works in shows a blue arrow as its icon until the turn ends, then its own icon again; and a small glowing arrow rests where DSH clicks. Clicks pass through the arrow, and screenshots leave it out. With Show window off, the browser runs in the background with no window. Browser Use, reads (screenshots, control trees, OCR, waits) and control actions done in the background show no screen edges, banner or pointer highlight and arm no global Esc, so Esc keeps working in your other apps; stop such a turn with the stop button in DSH. Once a turn uses the real mouse or keyboard, the indicator and Esc apply from that call on, and a series stopped with Esc refuses its later Browser Use calls too.

DSH sessions using the same kept profile share one browser through a private Windows named pipe. The plugin coordinates startup, shutdown and crash recovery per profile directory. Ending its first client preserves other clients’ tabs. The last client closes it gracefully to save cookies. A detached cleanup watcher closes it after all clients unexpectedly exit. Conflicting Show window settings produce an explicit error. End the older session or align the settings before retrying.

Keep sign-ins is off by default. When on, choose **Keep scope** (`browserSignInMode`):

- **All sites (default, `all`)**: keeps the existing per-browser shared profile (`kept-edge`, `kept-chrome` under `%USERPROFILE%\.dsh\dsh-computer-use-win\agent-browser`), preserving existing users' sign-ins without migrating or deleting data.
- **Selected sites (`allowlist`, #133)**: reduces the attack surface. Only HTTPS site domains you explicitly add to `browserSignInSites` (up to 64 entries; validated against the official Mozilla Public Suffix List including both ICANN and PRIVATE sections—rejecting raw IPs, public `http://` URLs, non-default public ports on input because rules are domain-scoped rather than port-isolated, and public suffixes such as `com.cn`, `github.io`, or `duckdns.org`; at runtime domain matching likewise covers HTTPS ports on an allowed host, matching browser RFC 6265 cookie scope) keep sign-ins, and **each selected site gets its own isolated persistent profile directory** (`kept-site-<browser>-<hash>`), while **all other sites run in a completely separate temporary profile**. An empty list fails closed (0 persistent sites), and the full allowlist is never dumped into the model prompt. Inside each site-isolated profile, host-side and client-side confinement blocks out-of-scope top-level navigations (address bar, links, HTTP 302 redirects, forms, pre-request popups via `Target.setAutoAttach`, history back/forward), out-of-scope subframes (`iframe`/OOPIF, also excluded from AX/find), and out-of-scope subresources sharing the same registrable cookie domain or targeting another allowlisted site (errors report origin only, never paths). Non-Document subresources on unrelated other registrable domains (such as CDNs or third-party endpoints that share neither cookie scope nor allowlist membership with the site) are classified by domain and remain allowed so real pages render normally. Open external URLs in an isolated DSH browser via `dsh:new-tab` (so they do not route to a connected personal browser). For sites requiring third-party OAuth/SSO sign-in redirects across domains, add the identity provider domain to Selected sites and switch **Sign-in data** (`browserSignInIsolation`) from **Isolated per site** (default, `isolated`) to **Shared** (`shared`, #142): listed sites then share one dedicated persistent profile (`kept-allowlist-<browser>`) while non-listed sites still stay blocked and route to a separate temporary profile (earlier per-site profiles stay intact on disk and are reused if you switch back to Isolated per site). Alternatively, use your local browser via the extension or switch scope to All sites.
- **Advanced: domain matching, sign-in data isolation, tightening gate & saved-profile inspection/clearing**: inside the Keep sign-ins panel, switch **Domain match** (`browserSignInMatch`) between **Include subdomains** (default, `subdomains`, e.g. `github.com` covers `gist.github.com`, with most-specific-rule precedence when a narrower subdomain is also listed) and **Exact domain only** (`exact`, matching only the listed hostname while subdomains stay temporary and are blocked even in iframes and same-domain subresources), and switch **Sign-in data** (`browserSignInIsolation`) between **Isolated per site** (default) and **Shared**. Tightening sign-in settings (turning the switch off, `all → allowlist`, `subdomains → exact`, `shared → isolated`, or removing a site) bypasses the debounce delay and synchronously gates browser tool calls (`WCU_BROWSER_SIGNIN_APPLYING`) until the restarted bridge enforces the tightened policy, with an in-progress indicator in Settings. The same panel lists all kept profiles on disk (active, allowed, inactive, and legacy all-sites profiles), lets you re-allow inactive sites, and offers explicit deletion protected by loopback socket verification, anti-CSRF checks, a two-step server-issued single-use confirmation token (`prepare-clear` → `clear`), and unified cross-process locks across both Chromium and Firefox BiDi (removing a site or turning the switch off never silently deletes disk data). Firefox BiDi does not support site-allowlist persistent isolation (either isolated or shared) and fails closed with `BROWSER_SIGNIN_ALLOWLIST_UNSUPPORTED_IN_FIREFOX`.

The first time a task needs a site that asks you to sign in, the agent asks you to sign in once in that blue-framed window; you type passwords and codes yourself, and Show window must be on. Your own browser is never touched: no remote debugging to turn on and no prompts to allow. With Edge, Edge signs this profile in with the Microsoft account of your Windows, so Microsoft’s own sites are signed in already (Edge 156 has no switch for this); choose Chrome to avoid it. Sign-ins stay on disk when you remove a site or turn the switch off; clear them explicitly from Settings or delete the folder after exiting DSH. With the switch on, the settings page explains this and lists the risks: DSH acts as you on the sites you signed in to there; page text can try to steer the agent; no local debugging port is opened, though other programs under your Windows account can still read sign-ins stored in that profile folder. Changing Browser type or Keep sign-ins settings reconnects the plugin’s server after the current action and closes open DSH browsers.

Firefox-family Browser Use is experimental: select Firefox family, or configure a separately started BiDi endpoint. The Firefox that the plugin starts runs headless, so choosing Firefox family turns Show window off and locks it until another browser is chosen, which restores its earlier state. Discovery starts with the Windows default browser when it is a Firefox-family one. The default selection retains its Chrome/Edge fallback. The blue status UI, automatic visible sign-in and cross-client sharing described above do not apply to BiDi; see [its scope](browser-bidi.md). Gecko desktop accessibility does not require this option. For a portable browser that is not registered with Windows, choose Custom and enter the program's full path (`browserPath`), Firefox- or Chromium-family; Check beside it starts the browser once in the background, the way the plugin does, and names the reason when it does not start (an enterprise policy that turns off developer tools, a missing Visual C++ runtime, Windows refusing an unsigned program). See [finding the browser and fixing startup](browser-setup.md) (in Chinese).

**WSL dedicated Linux browser (0.6.9).** Inside WSL, the DSH dedicated browser locates installed Linux Chrome, Chromium, or Microsoft Edge binaries and launches them over same-OS `--remote-debugging-pipe` (zero CDP TCP ports, zero `--no-sandbox`, zero automatic downloads). Visible launches verify WSLg (`DISPLAY` or `WAYLAND_DISPLAY`), failing explicitly with `BROWSER_DISPLAY_UNAVAILABLE` when absent and pointing to headless mode. Ephemeral profiles reside on POSIX filesystems away from `/mnt/<drive>` DrvFs mounts with isolated Windows/WSL PID namespaces; persistent `kept-profile` sign-ins are explicitly unsupported in WSL Batch 1 (`BROWSER_KEPT_PROFILE_UNSUPPORTED_IN_WSL`).

Tool loading sits in the **Work mode** card, beside Desktop. Choose **All / Lazy / Lite / Custom** from its list; the ⓘ describes the selected preset and how many tools it loads, and each setting shows a small picture of its effect beside its name and switch or list, two to a row, with no line of small print under the name. Details open above the ⓘ icon on hover, click or keyboard focus, so the pointer never covers them; the pointer can move onto the text, a click keeps it open, and Esc or a click elsewhere closes it. All is the default (26 tools at once; a saved preset is kept); Lazy starts with only the management entry, all 26 entries allowed on demand; Lite loads 12. Custom reveals the indented checklist with individual/group selection, select-all and disable-all. Preset changes preserve your custom selection. A change applies after the current action finishes and survives restart. Management cannot re-enable user-disabled tools.

Lazy starts with one management entry while allowing all tools to be loaded on demand; a task loads its tools first, which takes extra steps (measured in 0.6.5 at about 30% slower than All for the same task, so All is the default again). Choosing Custom from another preset starts with every tool checked; quick clicks in the list are saved together, so the tools restart once; a stored Custom selection is shown as stored; reset returns Lazy to management only.

The screen edge glow and status pill share a switch. The DSH pointer has its own switch. Choose **Plan** under **Task list** to show the tasks DSH lists before its first action, or **Auto** to group consecutive actions by kind without extra model output. **More options** contains the banner text, placement, hide delay, recording visibility and the stop-key hint. By default the pill follows the Windows app theme and shows the shortcut as a keycap. Hiding the hint leaves Esc and your custom stop key active. Use **Preview** to see the cues on screen. They let clicks pass through and keep focus. **Visible in remote sessions and recordings** is on by default and also covers the progress overlay. Turning it off requests capture exclusion along supported Windows capture paths. **Keep PC awake** (`preventSleepDuringTasks`, **off by default** in `0.7.0`) enables `ES_SYSTEM_REQUIRED` only while tasks run (allowing the display to sleep) and restores power policy on completion.

**Human handoff, Privacy Curtain & idle soft-hibernation (`0.7.0`):** Password fields, OTPs, payments, QR logins, or manual pauses detach from 90-second tool timeouts via `HandoffStore` and raise the **Privacy Curtain** (pausing screenshots and page reads). Manage handoffs from inline chat cards, global `HandoffDock` (hidden whenever an inline card is visible), the extension side panel, the global `Ctrl+Shift+K` palette, non-activating overlay soft pause (`Pause` key or 300 ms hover), or `/wincu pause` / `/wincu resume`. Resuming enforces a read-only `resuming_verify` check before new writes (handling closed SSO/login popups cleanly via fallback target verification). A 4-gate idle soft-hibernation controller recycles idle UIA workers and transient caches without closing browser tabs or unregistering MCP tools.

**Esc** or a recorded key/combination stops the current operation series and queued input, and stops the DeepSeek turn as DSH's Stop button does (queued messages stay; this works between actions too, while DeepSeek is still thinking). It cannot retry in the same turn. A new user task or request to continue can use the desktop automatically, without visiting settings. Add key records a shortcut, which applies once recorded (the screen banner shows it alongside `Esc`); Remove clears the additional key and keeps Esc. Esc cancels recording, and blur or 15 seconds of inactivity exits it. Ordinary mouse movement and other keys do not trigger a stop. Only the plugin's own tagged keys are ignored; unmarked remote Esc can stop. Hiding decorative indicators keeps the listener available. Stopping also signals other armed helpers in the same Windows user session. Browser Use, reads and background control actions do not take Esc; until a turn first uses the mouse or keyboard, stop it with the stop button in DSH.

In DSH, the shared compact takeover capsule and softer screen edge glow appear with the first call that uses the real mouse or keyboard and stay visible through later observations and short reasoning gaps. They release on turn completion/cancellation, or after 30 idle seconds following the last completed desktop call; the next call shows them again. Running tools do not count as idle. Multi-conversation browser work interleaves across separate tabs; if another conversation owns the desktop (`COMPUTER_USE_BUSY`), passive `wait` wakes early as soon as the lock releases. Standalone `stdio` clients get an independent progress overlay with per-instance stop (`#179`, **Stop this instance** / `Pause`, resumed via `wcu-settings resume --harness <id> --pid <PID>` or restart). Regular mouse movement does not stop a series.

While DSH works, the conversation shows a task list at the bottom of the turn instead of a row per tool call; afterwards an end-of-turn summary row, reconstructed from session events, keeps each step with its screenshots and provides one-click **Save as Workflow** (compiling browser, desktop, or hybrid turns into zero-plaintext v2 drafts with automatic `$artifact:download_1` links) and **Export Replay Report** (single-file offline HTML with strict CSP, `v7` outcomes, Privacy Curtain placeholders, and Cross-Lane Artifact Handoff strip). Sent input is distinguished from verified effects. Element operations run in the background where they can: BM_CLICK for Win32 buttons, EM_REPLACESEL for edits, WM_VSCROLL for controls with their own scroll bars, else UIA, with no pointer or foreground change; when an app brings itself forward or moves the pointer during a UIA call, the plugin gives both back. Coordinate clicks, pastes and key presses still use the shared Windows pointer and keyboard: the target comes forward for that step only, a click point covered by another window is refused, and afterwards the foreground returns to the window you had in front. Low disruption returns the pointer to its starting position if it is still where DSH put it. In Foreground mode it glides from its current position to the action point (about 0.2–0.45 seconds). A drag glides to the start and follows the supplied path point by point. The pointer stays where the action ends. A menu, drop-down or dialog the action opened, or a window or pointer you changed meanwhile, is left as it is. After the foreground goes back, later actions without a window target still aim at DSH's window. Pasted text stays out of clipboard history (Win+V), and the previous clipboard is restored.

Cancellation is cooperative at segmented-input and post-resolution execution boundaries, with held-input cleanup. Delivered actions cannot be undone, and a blocking application Provider call must return first. Esc does not request an application exit or restart and is not evidence of an application crash.

### Learning

**Advanced** has two dropdowns:

- **Learning**: **If asked** (default), **Auto** or **Off**. If asked: after a task, say “learn this” or “remember how you did this”, and DSH saves one or two sentences on what worked in that program or site. Auto: also records, when each task ends and on this computer only, which controls and actions it used (no typed text, passwords, page content or screenshots), and later has the conversation’s model turn the records into notes. Off: saves nothing new and gives the model no saved notes.
- **Review**: daily, weekly (default) or every 20 tasks. It can be changed only with Auto; daily and weekly also wait for 5 tasks, and the first review does not wait for a full period. Each review is one model request; after a failure it waits an hour.

The line below summarizes saved notes, workflows, and site recipes. **View (Learned)** opens a two-tab workbench:
- **Workflows & recipes:** inspect and edit pending drafts, promote to saved v2 workflows, import Chrome DevTools Recorder JSON or portable DSH bundles, export, repin drifted selectors/UIA anchors (`workflow-repin`), launch parameterized runs via **Send & Run Now** (with copy fallback), and browse/preview/dry-run/customize (`eject` / `reset`) declarative local site recipes (built-in GitHub, arXiv, and 5 additional read-only public sites).
- **Notes:** inspect, re-enable, or delete per-app/per-site notes (flagged for review after consecutive failures or app version drift). With Auto, **Review now** runs a review immediately (or after the next task when DSH has run none since startup). Changing Learning restarts the plugin’s tool service because the tool description changes; changing Review does not.

## 思考与操作浮窗

浮窗默认开启，可在 **设置 → 电脑操控 → 思考与操作浮窗** 随时打开或关闭，选择会保存。开始一轮电脑操控后，按步骤显示 DSH 在做什么：每一步一个小标题，例如“第 3 步 · 连续执行 7 个操作：滚动页面”，下面是这一步模型已输出的思考和回复。动作名只来自工具名和调用结构（新开标签页、批量里有几个操作等），不显示输入的文字、网址或坐标。较早的步骤只保留末尾几行，最近 24 步可以往回滚。模型没有提供思考文本时只显示状态，不生成额外的思考内容。只显示当前占用电脑操控的会话。

任务结束后，标题改为“已完成 · N 步 · 用时”（停止时为“已停止”，出错时为“出错”），浮窗再保留 20 秒；回复比窗口长时从回复开头显示（超过 1200 字的回复显示前 1200 字，以“…”结尾），之后收起。租约过期时直接收起。

显示开关在“接管提示与停止”卡片上方的主区域，和“缩小 DSH 窗口”并排，卡片右上角有 **调整浮窗** 按钮；详细设置收在卡片的 **更多选项** 中，展开后可选浮窗内容，调整不透明度、所在的角、锁定开关和锁定快捷键。和页面上其他设置一样，改了就生效。

**浮窗内容** 提供两种模式，默认选择 **原文**：按步骤转发现有输出，不额外调用模型、不增加模型 token。选择 **AI 总结** 后，使用当前对话所选的模型（不开推理），把已完成的步骤和正在做的操作写成一两句易懂的话，会额外消耗输入和输出 token：开始约 1.5 秒后请求第一条，之后最多每 10 秒一次，内容不变时不重复请求；任务结束时再请求一次结果总结。新的一步不会打断正在生成的总结，上一条总结一直显示到下一条出来，标题注明是第几步时的总结。输入只有动作名和已经显示的文字，限 2400 字符；输出最多 192 token，8 秒超时。总结不会加入对话上下文，也不会执行工具；暂不可用时显示操作步骤，结束后显示回复原文。关闭浮窗、切回原文或换到下一轮会取消在途总结，已消耗的 token 不能撤回。约 40 秒的任务大约请求 4–5 次。

不透明度可设 20–100%；位置可选四个角，拖动浮窗后变为自定义位置（支持负坐标），拖边缘调整大小（宽 240–1600 像素，高 160–1600 像素）。锁定时不抢焦点、鼠标穿透，不会挡住你或 DSH 的点击。右上角的锁形图标就是锁定按钮：把光标移上去停约 0.4 秒（按钮上转一圈进度环），浮窗临时解锁，可以拖标题移动、拖边缘缩放、滚动正文；光标离开浮窗约 1.5 秒后自动锁回，点开锁图标则立即锁回。临时解锁不改锁定设置，期间的移动和缩放照常保存；锁回后光标要先离开按钮，再停上去才会再次解锁。悬停解锁只认物理鼠标（低级鼠标钩子里没有注入标记的移动），DSH 用 SendInput 发出的输入和用 SetCursorPos 移过去的光标都不会触发；远程控制软件注入的鼠标同样不会触发，这时请用锁定开关或快捷键。解锁时（设置里关闭锁定、预览或悬停解锁）右上角是开锁图标和 ×：点开锁图标锁定（设置里本来是解锁的，会把锁定写回设置），点 × 仅关闭当前预览或收起本轮浮窗，不会关掉设置里的浮窗开关（下轮任务仍照常显示）。正在悬停解锁或拖动时，任务结束、保留期满或预览到时都会等调整完再收起。锁定快捷键可自定义，例如 `Ctrl+Alt+P`，再次按下切换锁定；不能使用 Esc 或与停止键重复。留空时仍可从设置页切换锁定。

正文使用连续的只读滚动区，段落之间不空行，Markdown 记号去掉、只留文字；只显示整行，上下边缘不会切掉半行。文字带细微阴影，背后是亮色网页时也能看清。解锁后可用滚轮和右侧半透明滚动条阅读（没有更多内容时不显示滚动条），拖动标题栏移动窗口，边缘仍可缩放。向上滚动时保留阅读位置；回到底部后再跟随新增输出。锁定时鼠标穿透，右上角显示锁形按钮，不显示底部提示行，正文多出一行；需要滚动回看时把光标停在锁形按钮上解锁。仅切换锁定不会把四角定位改成自定义坐标。宽高还受 Windows 当前显示器的窗口跟踪上限约束。

点 **调整浮窗** 会显示 60 秒的调整预览；预览期间临时解锁，方便拖动和缩放，调好后点 × 关闭预览（不会关闭浮窗开关），或等到期后恢复原来的锁定状态（预览中按锁定快捷键或改锁定开关才会保存）；内容是两步示例，普通浮窗开关关闭时也能预览。此页与浮窗共用宿主配置：菜单修改实时应用，拖动、缩放和锁定通过 DSH 官方设置服务写回，重启后保留。过时的浮窗位置事件不会覆盖更新的菜单设置；连续两次快速拖动或缩放时，第一次写回设置后的回传也不会把浮窗拉回原处。浮窗只展示进度，不会单独启用桌面 Esc 接管；浏览器后台任务仍使用 DSH 的停止按钮。

## 远程调试连接

在「网页与浏览器 → 本地浏览器」展开「装不了扩展？查看备用办法」。此处可以使用本地扩展文件，也可以为 Chrome 或 Edge 设置远程调试。先选择对应浏览器，再按步骤启用远程调试。开关默认关闭，每次新连接由浏览器请求确认。所选浏览器与 DSH 专用浏览器的下拉框互相独立。

`list_windows` 只显示可连接项和 `"<browser id>:connect"`，不握手。agent 先告知用户去浏览器点“允许”，再调用 `set_value`，`elementId` 为该连接入口，`value` 为 `"connect"`。`set_value` 与 `list_windows` 必须在用户允许的工具中。等待、拒绝、超时、取消都有状态；只有下一次显式连接才重试，重试前关闭旧提示。每次从 `DevToolsActivePort` 重读端点，应对重启后的端口或路径变化。

一条连接归整个 MCP 服务，所以 DSH 运行期间所有对话共用：已连上的浏览器在 `list_windows` 里是 `status: "connected"`，提示 agent 直接使用，不再请你允许。浏览器那头断开、调试端口还在时变成 `disconnected`，并重新给出连接入口。DSH 重启、改了工具、浏览器或运行位置的设置（DSH 会重启这个服务）、更新插件后需要重新连接。浏览器的“允许”按连接询问，插件无法记住。

**WSL 远程调试只读发现（0.6.9）**：在 WSL 中开启备用连接并选定 Chrome 或 Edge 后，插件仅通过 `wslpath` 只读定位 Windows 侧的 `DevToolsActivePort`（不扫描端口、不修改注册表或防火墙、保留浏览器“允许”弹窗且拒绝/超时后不自动重试），并通过 `wslinfo --networking-mode` 区分状态：`nat` 模式下明确报告 `natUnreachable`，仅在 `mirrored` 模式下连接 Windows `127.0.0.1` 回环并把 Windows 浏览器下载路径映射回 Linux 路径。

授权后可访问该浏览器已登录的网站和页面，连接期间浏览器显示自动测试软件控制提示。agent 只操作用户提到或 DSH 打开的标签页；发送、购买、删除或账户修改前按已有规则询问。网页文字可能诱导 agent，本机其他程序也能请求控制，浏览器同样会询问。结束插件只断开，不关闭自己的浏览器。

## 浏览器扩展（推荐，#112）

点「安装扩展」，选择浏览器，再点「打开扩展商店」（也可先复制顶部默认展开的「让 DSH 协助商店安装」提示词交给 DSH 引导）。Edge 优先使用 [Microsoft Edge 加载项商店](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=zh-CN)（仅适用于 Edge），Chrome 使用 [Chrome 应用商店](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=zh-CN)（同时适用于 Chrome 和 Edge；Edge 从 Chrome 商店安装时可能要先允许来自其他应用商店的扩展）。安装完成后，设置页会自动显示「已连接」。已安装但尚未连接时，点「连接帮助」检查浏览器配置和扩展开关。商店打不开或下载失败时，展开「装不了扩展？查看备用办法」，再按步骤加载插件自带的文件夹。商店安装和本地安装各有独立的提示词，可以复制给 DSH。安装确认和已有标签页授权由用户在浏览器里完成。

`browserExtension` 默认打开，在 Chrome 或 Edge 里装了“dsh-computer-use-win 浏览器连接扩展”扩展后才起作用。插件运行时自动做好本机这一侧，用户不用动手：把扩展复制到 `%USERPROFILE%\.dsh\dsh-computer-use-win\browser-extension`（文件变了才覆盖，按内容哈希判断，忘了改版本号也会更新；覆盖时文件夹保留、`manifest.json` 最后写），在 `browser-host` 里写 native messaging host 和只有当前 Windows 用户能读的 32 字节密钥，并在 HKCU 下给已安装的 Chrome、Edge、Brave、Chromium 登记 host（只接受扩展的 ID）。host 是插件用 Windows 自带的 .NET Framework 编译器（csc）在本机把 `extension-host/browser-host.cs` 编成的小程序（约 10 KB，实测工作集约 25 MB；文件名带源码哈希，浏览器还开着旧的也能换新），所以包里不带二进制；编不出来时改用 DSH 自带的运行时跑 `host.mjs`（`ELECTRON_RUN_AS_NODE`，工作集约 108 MB）。测试运行的插件（目录在 TEMP 下或是 git 检出）不登记；`WCU_BROWSER_EXTENSION_SETUP=0/1` 可以强制关、开。

连接：扩展在浏览器启动时 `connectNative`，host 连插件服务的命名管道，两边各出一个随机数，用密钥做 HMAC 互相证明，host 先验服务端再转发，所以抢先占了管道名的程序冒充不了 DSH。服务把每个浏览器配置当成一个已连接的浏览器（`source: "extension"`），说明只在它连着时出现在 `list_windows` 的 `browserLane.extension` 里，系统提示不变。服务、DSH 或浏览器重启后 host 自动重连，约 2 秒。虚拟机工作方式不连接宿主浏览器的扩展。DSH 专用浏览器选择 Firefox 时，仍能连接本机 Chrome 或 Edge。

使用：列标签页不 attach；DSH 操作某个标签页时才 `chrome.debugger.attach`，浏览器顶部显示“dsh-computer-use-win 浏览器连接扩展”已开始调试此浏览器；这一轮结束（标签页角标变空闲）后插件放开，提示几秒后消失；开着对话框时不放。跨站 iframe 通过 `Target.setAutoAttach` 的子会话读写（Chrome 125+）。网页里的蓝色指针标出操作位置。点击浏览器原生调试提示栏里的“取消”或工具栏扩展菜单里的“停止”，扩展发 `DSH.userStopped`，插件按停止键处理：本轮剩下的调用都返回 `COMPUTER_USE_STOPPED_BY_USER`，下一轮自动恢复；扩展自己 10 秒内拒绝重新 attach（`USER_STOPPED`）。扩展弹窗的“允许 DSH 控制这个浏览器”关掉后断开、不再重连。列出你的标签页时会隐藏网址的查询参数和片段。首次使用已有标签页，在该页点扩展图标，核对网站后点“允许操作此标签页”。同一连接内重复使用该标签页的同一来源无需再点。关闭标签页、跨来源导航、停止、暂停或断开后，需要重新授权。

设置页“网页与浏览器”卡片：开关旁边显示扩展装在哪、是否连着（`GET /dsh-computer-use-win/api/browser-extension`；服务把现在连着的浏览器写进控制目录的 `browser-extension.json`，连过的写进 `browser-host\seen.json`）。打开扩展商店前，插件会为所选浏览器登记本机连接程序。选择开发者模式安装时，按设置页指引复制扩展页地址，并在浏览器中加载本机扩展文件夹。在 WSL 中运行时（0.6.9），浏览器扩展原生宿主仅可注册到 Windows 版 DSH Desktop，设置页会显示边界说明并直接引导至下方的 DSH 专用 Linux 浏览器或远程调试连接，不会抢占 Windows 原生宿主注册。

装没装、开没开，按 Codex 检查自家扩展的办法读浏览器自己的记录：每个配置（`Default`、`Profile N`）先读 `Secure Preferences`，再读 `Preferences` 里的 `extensions.settings.<扩展 ID>`；`state` 为 0 或有 `disable_reasons` 算停用；解压安装看记录里的文件夹还在不在，商店安装看 `Extensions\<扩展 ID>\<版本>`。只读这几项，文件改了才重读。于是卡片能分清“已装到 Edge”（扩展开着，Edge 开着时自动连上）和“Edge 已停用”（点“去启用”：打开扩展页，打开“dsh-computer-use-win 浏览器连接扩展”的开关）。

商店的扩展 ID 记在 `mcp/browser-extension-install.mjs` 的 `EXTENSION_STORES`。填入草稿 ID 后，本机通信程序即可识别这个扩展。条目公开后将对应商店的 `listed` 改为 `true`，设置页才显示商店网址。Edge 优先使用自己的商店，也可使用已公开的 Chrome 条目，此时设置页会说明如何允许来自其他应用商店的扩展。没有公开条目时，设置页继续显示开发者模式的安装步骤。

更新：插件更新带来新版扩展时，host 在状态消息里带上文件夹里的版本，开发者模式装的扩展在没有标签页被 attach 时自己 `chrome.runtime.reload()`，同一版本一小时内只试一次（也可在弹窗手动点「应用扩展更新」）。

**扩展 `0.2.0` 新增能力与高频排障速查**（仅限 Chrome/Edge；Chrome Web Store 与 Edge Add-ons 当前线上仍为 `0.1.2`，`0.2.0` 随本次发版提审上线，商店审核通过后可直接更新，或暂以本地解压版体验；旧版 `0.1.2` 遇多客户端 Broker 复用会提示 `EXTENSION_UPGRADE_REQUIRED`，任务借用标签会提示 `BROWSER_EXTENSION_UPGRADE_REQUIRED`；Firefox 无同款扩展）：
- **三档权限、同源会话授权（`#178`）、4 页签侧栏与 Level-4 PageOps（需浏览器连接扩展 `0.2.0`）**：可选权限新增 `notifications` 双语桌面提醒；提供 **严格 / 平衡 / 受信常用站点** 三档权限、**本次会话允许此网站**（仅存内存最长 30 分钟，覆盖同源已开与新开标签，弹窗可直接点「撤销此网站」）与 `chrome.storage.session` 重启对账；4 页签侧栏包含 **实时任务 / 示教录制 / 资料库 / 权限与诊断**（只读 `webMcpTools` 发现位于「权限与诊断」），支持 `Ctrl+K`（`/`）面板；内置 Level-4 PageOps 支持富文本异步粘贴与国产 SaaS 组件；单任务可经批准借用最多 20 个已开标签（区分 `read_only` / `read_write`，不关闭用户标签）；B 类写操作弹出 6 因子确认卡并扫描同表单最多 5 项预选复选框；多会话/多客户端通过 Windows 命名管道 Primary/Secondary Broker 隔离标签；Win11 智能应用控制拦阻未签名原生宿主时自动回退 Node 宿主；点击调试栏 **「取消」** 立即触发持久安全锁定（在扩展菜单点「解除锁定并恢复连接」恢复），弹窗内置 **立即重连**（`#reconnect-now`）。完整说明见[扩展隐私说明](browser-extension-privacy.md)。
- **高频连接排障速查**：
  - **`Win32 错误 5` / `ERROR_ACCESS_DENIED`**：DSH 与浏览器运行权限不一致（如一方以管理员身份运行）→ 两者均以普通用户权限重开，勿放宽命名管道 ACL；
  - **提示持久锁定 / `canceledLock`**：曾在调试提示栏点过「取消」→ 打开扩展菜单点 **解除锁定并恢复连接**；
  - **等待 DSH / 断连**：点扩展弹窗 **立即重连**，或点击设置页连接体检第 2 项 **修复管道配置**；
  - **`[WCU-ACL]` / `storage_untrusted`（`#180`）**：查看连接体检只读 `[unresolved SID]` 提示并在 PowerShell/cmd 用 `icacls` 只读核对（详见 README 常见排查）；
  - **`EADDRINUSE` / 管道被占用**：检查并退出残留的旧 DSH 或宿主进程后重试；
  - **便携/自定义路径浏览器（含 Chrome++ `#159`）**：在「自定义浏览器路径」填写 `.exe` 路径或点连接体检第 3 项 **注册自定义浏览器**。
- **高频拦截码速查**：`WCU_ENGINE_BUSY`（同会话内上一引擎的调用尚未结束，阻止另一引擎重叠执行；不锁死整轮对话或切换按钮，待在途调用结束后重试）；`EXTENSION_UPGRADE_REQUIRED` / `BROWSER_EXTENSION_UPGRADE_REQUIRED`（已连接扩展为 `0.1.2`，多客户端 Broker 复用或任务标签借用需升级至 `0.2.0`）；`ELEVATED_TARGET_DENIED` / `WCU_SECURE_DESKTOP_BLOCKED`（管理员窗口/UAC/锁屏，须人工操作或普通权限重开）；`DESKTOP_PASSWORD_FIELD_BLOCKED` / `HIGH_RISK_CLASS_A` / `WCU_PRIVACY_CURTAIN_ACTIVE`（密码/验证码/支付保护，手动输完后继续）；`WCU_TAINT_ESCALATION_APPROVAL` / `WCU_MEMORY_WRITE_APPROVAL` / `WCU_SCOPE_ENVELOPE_VIOLATION`（污点/持久记忆/作用域拦截，完全权限下仍生效）；`BROWSER_LOOP_CIRCUIT_BREAKER` / `DESKTOP_LOOP_CIRCUIT_BREAKER` / `CROSS_LANE_LOOP_CIRCUIT_BREAKER`（死循环或跨端乒乓熔断）；`WCU_TARGET_MODAL_BLOCKED` / `BROWSER_OS_DIALOG_OPEN`（系统模态弹窗或文件框阻塞）；`WCU_HYPERV_DESKTOP_LOCKED`（虚拟机锁屏）。

## Progress overlay and user-browser attachment

The progress overlay is **on by default** and can be turned off under Settings → Computer Use, with the switch at the top of the *Takeover cues and stopping* card beside **Shrink DSH**. It shows the work step by step: one heading per model step with plain-language action names taken from tool names and the shape of the call only (never typed text, URLs or coordinates), followed by the reasoning and reply DSH already emitted for that step; older steps keep their last lines and the last 24 steps can be scrolled back. When the turn ends the header reads done, stopped or error with the step count and time taken, and the overlay stays 20 seconds, showing a long reply from its start (the first 1,200 characters, ending in “…”, for a longer one). Summary mode asks the conversation's model (reasoning off) for a sentence or two about 1.5 s after work starts, then at most every 10 s, and once more for the result when the turn ends; a new step does not cancel a running summary. Configure opacity (20–100%), the corner (dragging the overlay makes the position custom; resize it at the edges, 240–1600 × 160–1600 px), the locked state and a lock shortcut. Locked passes mouse input through, and the padlock in the top-right corner is the lock button: resting the user's own pointer on it for about 0.4 s (a ring fills) unlocks the overlay until the pointer has been away for about 1.5 s, so it can be dragged by the title, resized at the edges and scrolled; clicking the open padlock locks it at once. This temporary unlock never changes the saved lock setting, while moves and resizes are saved as usual. Only physical mouse movement counts (low-level hook events without the injected flag), so neither DSH's SendInput input nor a cursor it placed with SetCursorPos can unlock it; mouse input injected by remote-control software cannot either, so use the switch or the shortcut there. Unlocked, the overlay shows the open padlock (click to lock; this saves the lock when the setting was unlocked) and × to close (closing the adjustment preview or dismissing only the current turn without turning off the overlay setting), without activation. An overlay being adjusted stays until the user is done, and a quick second move or resize is not pulled back by the settings echo of the first. **Adjust overlay** shows a 60-second preview that is unlocked only while it lasts (like every setting on the page, overlay settings apply as they are changed); clicking × finishes the preview cleanly without turning off the overlay feature, and otherwise the saved lock state is restored afterwards unless the user toggles it during the preview. Menu edits and native move/resize/lock events use the same DSH settings service and persist together. Stale native events cannot overwrite newer menu values. Only the current computer-use session's emitted reasoning/reply text is displayed; models with no reasoning output show status only. The overlay alone never arms the desktop Esc stop key.

Remote debugging is under **Your browser → Can’t install the extension? See alternatives**, collapsed by default. Its switch, at the top right of the setup steps, is off by default. Enable remote debugging in the selected browser's inspect page. Listing reads its port file without a handshake. Ask the user to allow the connection, then `set_value` the offered `<browser id>:connect` handle to `connect`. Choose Chrome or Edge in the fallback panel. The DSH browser selector is independent. There is no automatic retry after refusal/timeout/cancellation. Close any old prompt before explicitly retrying. Connection grants access to signed-in pages; only use requested or DSH-opened tabs and keep the existing confirmation rules for consequential actions. Disconnecting never closes this browser. One connection serves every conversation while the MCP server runs: `list_windows` shows it as `status: "connected"` and tells the agent to use it without asking again; if the browser drops it while its debugging port is still there, it shows `disconnected` and offers the connect handle again. A DSH restart, a change of tool, browser or run-location settings (DSH restarts the server) or a plugin update needs a new connection. The browser asks to allow each connection, and the plugin cannot remember that answer. In WSL (`0.6.9`), discovery reads Windows Chrome/Edge `DevToolsActivePort` via `wslpath` without port scanning or firewall/registry edits, distinguishes `natUnreachable` (WSL2 `nat` mode) from `mirrored` loopback `available`/`connected`, preserves the browser's Allow prompt with zero auto-retries, and maps Windows downloads back to Linux paths.

**Extension (recommended, #112)**, in the **Your browser** box, is on by default and takes effect once the “dsh-computer-use-win Browser Connector” extension is installed in Chrome or Edge. The plugin sets up this computer's side with no step for the user: it copies the extension to `%USERPROFILE%\.dsh\dsh-computer-use-win\browser-extension` (only when its files change, judged by a content hash so a forgotten version bump still updates it; the folder stays and `manifest.json` is written last), writes the native-messaging host and a 32-byte key only the current Windows user can read under `browser-host`, and registers the host under HKCU for the installed Chrome, Edge, Brave and Chromium (for the extension's id only). The host is a small program the plugin compiles on this computer from `extension-host/browser-host.cs` with the .NET Framework compiler (csc) that Windows carries (about 10 KB, a measured working set of about 25 MB; its name carries the source hash, so an update never waits for a browser to let go of the old one), so the package ships no binary; where it cannot be compiled, DSH's own runtime runs `host.mjs` instead (`ELECTRON_RUN_AS_NODE`, about 108 MB). A plugin that tests run (under TEMP, or a git checkout) registers nothing; `WCU_BROWSER_EXTENSION_SETUP=0/1` forces it off or on. The extension connects at browser start; the host reaches the server's named pipe, and both ends prove the key with HMACs over two fresh nonces, the host checking the server first, so a program that took the pipe name cannot pose as DSH. Each browser profile is one connected browser (`source: "extension"`), explained in `list_windows` (`browserLane.extension`) only while one is connected; the system prompt does not change. Restarts of the server, DSH or the browser reconnect in about 2 s. VM work modes do not connect the host browser. The dedicated Firefox browser is independent of the local Chrome or Edge extension. Listing tabs attaches nothing; a tab is attached through `chrome.debugger` while DSH works in it (the browser shows that “dsh-computer-use-win Browser Connector” started debugging) and released when the turn ends and its badge goes idle (not while a dialog is open). Cross-site frames are reached through `Target.setAutoAttach` child sessions (Chrome 125+). A blue pointer marks the action on the page. Clicking **Cancel** in the browser’s native debugging notice or **Stop** in the extension toolbar menu sends `DSH.userStopped`, and the plugin stops the turn like the stop key: the rest of the turn gets `COMPUTER_USE_STOPPED_BY_USER` and the next turn resumes; the extension also refuses to attach again for 10 s (`USER_STOPPED`). Turning off “Let DSH control this browser” in the popup disconnects it for good. When listing your tabs, the extension omits URL queries and fragments. To use an existing tab, open the extension in that tab, check the site and choose **Allow this tab**. The same tab and origin need one approval per connection. Closing the tab, navigating to another origin, stopping, pausing or disconnecting clears the grant. The Web pages and browser card shows where the extension is and whether it is connected (`GET /dsh-computer-use-win/api/browser-extension`; the server writes the browsers connected now to `browser-extension.json` in the control folder and those ever connected to `browser-host\seen.json`). In WSL (`0.6.9`), the extension native host only attaches to Windows DSH Desktop, so Settings explains this boundary and points to the dedicated Linux browser or remote debugging instead of registering over Windows hosts. Choose **Install extension**, select your browser and copy the default-open **Get DSH help with store installation** prompt or open the store directly. Edge uses [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=en) (Edge only), while Chrome uses the [Chrome Web Store](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=en) (which serves Chrome and Edge; Edge may ask you to allow extensions from other stores). Settings shows **Connected** after installation and provides connection help for an installed extension. If the store won’t open or download the extension, expand **Can’t install from the store? Use the local extension**. Both paths offer a separate prompt to copy to DSH. Confirm installation and grant access to existing tabs in the browser yourself. When a plugin update brings a new extension, the host reports the folder's version and an unpacked extension reloads itself once no tab is attached, at most once an hour per version.

Whether the extension is installed and switched on is read from the browser's own records, the way Codex checks its extension: in each profile (`Default`, `Profile N`), `Secure Preferences` and then `Preferences` under `extensions.settings.<extension id>`; `state` 0 or any `disable_reasons` means switched off; an unpacked install counts while its folder exists, a store install by `Extensions\<extension id>\<version>`. Only these fields are read, and a file is read again only after it changes. So the card tells **Installed in Edge** (switched on; it connects whenever Edge runs) from **Off in Edge** (**Turn on**: open the extensions page and switch “dsh-computer-use-win Browser Connector” on). `EXTENSION_STORES` in `mcp/browser-extension-install.mjs` holds the store IDs. The native host accepts a draft ID as soon as it is configured. Once the listing is public, set its `listed` flag to `true` to show the store link. Edge uses its own listing first. When only the Chrome listing is public, the guide also explains Edge’s permission for extensions from other stores. Without a public listing the guide shows the unpacked installation steps.

**Browser Connector `0.2.0` upgrades & troubleshooting quick reference** (Chrome/Edge only; Chrome Web Store and Edge Add-ons currently serve `0.1.2`, with `0.2.0` submitted for review with this release—available via store update once approved or local unpacked install; older `0.1.2` connections return `EXTENSION_UPGRADE_REQUIRED` on multi-client Broker reuse and `BROWSER_EXTENSION_UPGRADE_REQUIRED` on task tab borrowing; Firefox has no browser extension):
- **0.2.0 highlights (requires extension `0.2.0`):** Adds opt-in `notifications`; **Strict / Balanced / Trusted sites** access modes plus `#178` **Allow this site (session)** in-memory same-origin grants (up to 30 min, popup **Revoke site**) and `chrome.storage.session` MV3 restart reconciliation; 4-tab side panel (**Live Tasks / Recording / Library / Access & Diagnostics**, with read-only `webMcpTools` discovery under **Access & Diagnostics**) and `Ctrl+K` palette; bundled **Level-4 PageOps** for rich editors and modern SaaS widgets; task-scoped borrowing of up to 20 open tabs (`read_only`/`read_write`, never closing user tabs); Class B 6-factor confirmations with pre-checked checkbox warnings; multi-session/multi-client Named Pipe Primary/Secondary brokering; automatic Node-host fallback under Win11 Smart App Control; popup **Reconnect now** (`#reconnect-now`); and a **persistent cancellation safety lock** when clicking **Cancel** on Chrome/Edge's debugging bar (clear via **Unlock and reconnect** in the extension menu). Full disclosure: [browser-extension-privacy.md](browser-extension-privacy.md).
- **Common connection errors:** `Win32 Error 5` / `ERROR_ACCESS_DENIED` (restart both DSH and browser without Administrator elevation; never relax pipe ACLs); `canceledLock` (click **Unlock and reconnect** in the extension menu); stuck on Waiting for DSH (click **Reconnect now** or Connection Doctor **Repair pipe config**); `[WCU-ACL]` / `storage_untrusted` (`#180`: inspect read-only `[unresolved SID]` hints in Connection Doctor and check with `icacls` in PowerShell/cmd); `EADDRINUSE` (close stale DSH/host processes); portable/custom browser path including Chrome++ `#159` (enter `.exe` path or click Connection Doctor **Register custom browser**).
- **Common block codes:** `WCU_ENGINE_BUSY` (blocks overlapping cross-engine tool calls in the same chat while a call from the previous engine is still finishing; does not lock the UI toggle or whole turn—retry once the in-flight call finishes); `EXTENSION_UPGRADE_REQUIRED` / `BROWSER_EXTENSION_UPGRADE_REQUIRED` (connected extension is `0.1.2`; multi-client Broker reuse and task tab borrowing require `0.2.0`); `ELEVATED_TARGET_DENIED` / `WCU_SECURE_DESKTOP_BLOCKED` (elevated/UAC/locked target); `DESKTOP_PASSWORD_FIELD_BLOCKED` / `HIGH_RISK_CLASS_A` / `WCU_PRIVACY_CURTAIN_ACTIVE` (password/OTP/payment guard — complete manually then click Done, continue or `/wincu resume`); `WCU_TAINT_ESCALATION_APPROVAL` / `WCU_MEMORY_WRITE_APPROVAL` / `WCU_SCOPE_ENVELOPE_VIOLATION` (taint/memory/scope gates, active even under Full Access); `BROWSER_LOOP_CIRCUIT_BREAKER` / `DESKTOP_LOOP_CIRCUIT_BREAKER` / `CROSS_LANE_LOOP_CIRCUIT_BREAKER` (loop/ping-pong halted); `WCU_TARGET_MODAL_BLOCKED` / `BROWSER_OS_DIALOG_OPEN` (modal or OS dialog blocking target); `WCU_HYPERV_DESKTOP_LOCKED` (unlock guest VM desktop).
