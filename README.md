<div align="center">
  <img src="assets/market/icon-180.png" alt="Computer Use Win (CUWin) logo" width="84" height="84">

  <h1>Computer Use Win</h1>

  <h3>AI 在动手，你不必停手。</h3>

  <p>
    不止 DSH —— 优雅地接管 Windows 桌面与浏览器，与你协同工作<br>
    <sub>AI gets to work. You keep going. — Let AI agents control your Windows apps and browser with finesse, right alongside you.</sub>
  </p>

  <p>
    <a href="https://www.npmjs.com/package/dsh-computer-use-win"><img alt="npm" src="https://img.shields.io/npm/v/dsh-computer-use-win?label=npm&color=blue"></a>
    <a href="https://github.com/Yu-tao-Li/dsh-computer-use-win/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Yu-tao-Li/dsh-computer-use-win/actions/workflows/ci.yml/badge.svg?branch=main"></a>
    <img alt="Windows" src="https://img.shields.io/badge/platform-Windows-0078D6">
    <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-green"></a><br>
    <sub>npm / DSH 包名：<code>dsh-computer-use-win</code></sub>
  </p>

  <p>
    <a href="#1-快速开始"><b>快速开始</b></a> ·
    <a href="https://computeruse.win/zh/integrations/">多端接入</a> ·
    🌐 <a href="https://computeruse.win"><b>官网 computeruse.win</b></a> ·
    <a href="https://github.com/Yu-tao-Li/dsh-computer-use-win/wiki">Wiki</a> ·
    <a href="https://github.com/Yu-tao-Li/dsh-computer-use-win/releases">Releases</a> ·
    <a href="#english">English</a>
  </p>
</div>

---

您的 [**Star ⭐ ↗**](https://github.com/Yu-tao-Li/dsh-computer-use-win) 就是我更新的动力，球球了，这对我很重要！如有问题，欢迎去 [**提 Issue ↗**](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/new)，**您来许愿，我来实现！**

<p align="center">
  🧩 <b>浏览器连接扩展 <code>0.2.0</code>（推荐）</b>：直接操作已登录的 Edge / Chrome
</p>

<p align="center">
  <a href="https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=zh-CN"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/store-edge-zh-dark.png"><source media="(prefers-color-scheme: light)" srcset="assets/diagrams/store-edge-zh-light.png"><img alt="Edge 加载项商店 — 安装 dsh-computer-use-win 浏览器连接扩展" src="assets/diagrams/store-edge-zh-light.png" width="229" height="54"></picture></a>&nbsp;&nbsp;<a href="https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=zh-CN"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/store-chrome-zh-dark.png"><source media="(prefers-color-scheme: light)" srcset="assets/diagrams/store-chrome-zh-light.png"><img alt="Chrome 应用商店 — 安装 dsh-computer-use-win 浏览器连接扩展" src="assets/diagrams/store-chrome-zh-light.png" width="234" height="54"></picture></a>
</p>

**`v0.7.0` 更新**（[完整更新日志](CHANGELOG.md)）：
- **22+ 款 AI 客户端**：除 DSH 外支持 Antigravity、Cursor、OpenClaw、WorkBuddy、TRAE 等，单包内置按需 `wcu-install` 与本机 Web 设置页（[接入向导](https://computeruse.win/zh/integrations/) · [配置文档](https://github.com/Yu-tao-Li/dsh-computer-use-win/blob/v0.7.0/docs/multi-harness.md#%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87)）
- **DSH `0.3.0-rc.3` 二选一**：输入框旁默认开启开关，按对话在 **CUWin 插件** 与 **DSH 官方** 间互斥切换
- **网页、桌面与效率**：扩展 `0.2.0`、多步网页读取与多对话并发、桌面与浏览器协同、工作流回放，工具上下文缩减约 30%+

---

## 简体中文

面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）与 **22+ 款 Windows AI 客户端**的开源桌面与浏览器 MCP 服务（官网：[computeruse.win](https://computeruse.win)）。**网页任务优先在已登录的本地 Edge / Chrome 中执行，桌面任务默认在后台少打扰运行；支持桌面与浏览器协同、人工交接和工作流录制回放。**

**22+ 款客户端支持 · 浏览器连接扩展 `0.2.0` · 桌面与浏览器协同 · 人工交接 · 分级安全审批**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/how-it-works-zh-dark.png">
  <img alt="使用流程图。第 1 步：右键托盘图标打开 DSH 终端运行安装命令，退出并重开 DSH Desktop。推荐安装 Edge 或 Chrome 配套浏览器扩展，没有已连上的本地浏览器时自动改用 DSH 专用浏览器。第 2 步：在对话里布置任务，实时查看任务清单，结束后查看步骤汇总和截图。第 3 步：网页优先在已连上的本地浏览器操作，未连上时改用蓝框 DSH 专用浏览器，不动鼠标不抢前台。桌面程序优先后台执行，需借用键鼠时边缘发亮并显示提示条与 DSH 光标，按 Esc 立即停止。思考与操作浮窗实时展示进度且鼠标穿透。下方展示了观察、定位、执行、确认四步循环。" src="assets/diagrams/how-it-works-zh-light.png">
</picture>

**目录**：[1 快速开始](#1-快速开始)（[其他 AI 客户端](#13-在其他-ai-客户端多-harness中使用)）· [2 界面预览](#2-界面预览) · [3 核心能力](#3-核心能力一览) · [4 工作原理](#4-工作原理) · [5 常用设置](#5-常用设置) · [6 典型用法](#6-典型用法) · [7 工具与浏览器](#7-工具与浏览器) · [8 常见问题与隐私](#8-常见问题与隐私) · [9 文档与开发](#9-文档与开发) · [English](#english)

### 1. 快速开始

> 官网也提供图文安装引导与客户端配置生成器：[快速开始](https://computeruse.win/zh/start/) · [多端接入向导](https://computeruse.win/zh/integrations/)。

#### 1.1 DSH Desktop 首次安装

需要已安装 DSH Desktop 的 Windows 电脑（直接调用系统自带的 PowerShell 5.1，无需额外桌面运行环境）。

1. 右键任务栏托盘 DSH 图标 → **打开 DSH 终端**，运行：

   ```powershell
   dsh plugin --profile desktop add dsh-computer-use-win
   ```

2. 右键托盘选 **退出** 并重开 DSH Desktop（仅关闭窗口不会加载新插件）。
3. **安装浏览器连接扩展 `0.2.0`（推荐）**：从 [Edge 加载项商店](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=zh-CN) 或 [Chrome 应用商店](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=zh-CN) 安装 **dsh-computer-use-win 浏览器连接扩展**。未连接本地浏览器时会自动使用 **DSH 专用浏览器**。
4. **连接体检与预设**：打开 **设置 → 电脑操控**，确认顶部 **连接体检（Doctor）** 全部通过（或在对话输入 `/wincu doctor`），按需选择顶部 **场景预设**（日常办公 / 隐私隔离 / 极速前台）。

> **DSH `0.3.0-rc.3+` 引擎二选一说明**：DSH `0.3.0-rc.3` 起默认启用官方内置电脑操控。单次对话中 **CUWin 插件** 与 **DSH 官方** 需**二选一**（严格互斥，不可同时运行）：对话输入框旁默认开启操控菜单，可随时一键在 **CUWin 插件**（含桌面/浏览器独立开关）与 **DSH 官方** 之间切换，自动隐藏未选引擎的工具与提示词（不改动官方设置，卸载插件即恢复官方功能）。

#### 1.2 升级

- **设置页更新**：在 **设置 → 电脑操控** 点右上角 **检查更新 / 更新**（官方源不可达时自动切换国内镜像），安装后点 **立即重启**；也可在 **更新** 卡片开启 **自动更新**。
- **终端升级**：重新运行 1.1 的 `add` 命令后从托盘退出重开。跨盘迁移数据见[插件数据目录](docs/computer-use-settings.md#插件数据目录)。

#### 1.3 在其他 AI 客户端（多 Harness）中使用

除 DSH 外，本包也可作为标准本地 `stdio` MCP 服务接入其他 Windows AI 客户端（需 Node.js 22+）。可在官网 [**多端接入向导 ↗**](https://computeruse.win/zh/integrations/) 选择客户端获取配置，或使用单包内置的按需配置命令 `wcu-install`（随本包一同分发但**默认完全不加载、不探测也不修改其他客户端**，仅在你显式运行命令时生效；也可在 DSH **设置 → 电脑操控 → 高级 → 在其他 AI 客户端中使用** 查看命令并复制提示词）：

- **独立模式功能**：启动后自动连接本地 Chrome / Edge 浏览器连接扩展 `0.2.0` 并在扩展界面显示当前客户端名称；支持本机 Web 设置页（`wcu-settings web`）、按客户端显示名称的思考与操作浮窗以及按实例停止（`#179`）。
- **Antigravity 插件**：可通过 `wcu-install plugin antigravity --prefer-external-browser on` 安装原生插件，并设置优先操作外部已登录浏览器。

```powershell
# 1. 全局安装单一 npm 包（同时提供 wcu-mcp、wcu-settings、wcu-install）
npm install -g dsh-computer-use-win

# 2. 探测本机客户端、预览变更并写入配置（按 WCU_HARNESS_ID 隔离数据目录）
wcu-install detect
wcu-install install cursor --dry-run --json
wcu-install install cursor
wcu-install doctor

# 3. 打开本机 Web 设置页 / 启用 Antigravity 外部浏览器优先 / 原地升级主包
wcu-settings web --harness cursor
wcu-install plugin antigravity --prefer-external-browser on
npm install -g dsh-computer-use-win@latest
```

<details>
<summary>展开：22+ 款客户端支持方式、DSH Web / GitHub 安装及 DSH 0.3.0 二选一互斥说明</summary>

完整配置说明与引导提示词见 [docs/multi-harness.md](https://github.com/Yu-tao-Li/dsh-computer-use-win/blob/v0.7.0/docs/multi-harness.md#%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87)。

| 接入方式 | 支持客户端 | 说明 |
|---|---|---|
| **自动合并 JSON（7 款）** | `cursor` · `gemini-cli` · `vscode` · `windsurf` · `cline` · `claude-code` · `claude-desktop` | 跨进程锁串行写入、UTF-8 与无损数值校验、独立备份与清单卸载；遇注释或异常格式自动退回配置片段 |
| **输出配置片段 `snippet_only`（15 款）** | `antigravity` · `openclaw` · `workbuddy` · `opencode` · `hermes` · `trae` · `qoder` · `zcode` · `kimi-code` · `autoclaw` · `lobsterai` · `kilocode` · `goose` · `copilot` · `codex`（支持 `--use-cli`） | 针对 TOML / YAML / JSONC 或多形态客户端仅输出对应片段，不直接改写原配置文件 |
| **其他本地 `stdio` 客户端** | **千问办公** · **豆包工作** 及任意支持自定义本地 `stdio` 的客户端 | 填入 `node.exe` 与全局 `mcp/server.mjs` 路径，并设置 `WCU_HARNESS_ID`；仅支持远程 SSE 连接器的客户端（如百度搭子 DuMate）因不开放未鉴权本地 HTTP/SSE 端口暂不支持直连 |

```powershell
# DSH Web（需 Node.js 22+）与 GitHub 源安装
dsh plugin --profile web add dsh-computer-use-win
dsh plugin --profile desktop add github:Yu-tao-Li/dsh-computer-use-win

# 独立模式命令行设置、恢复已停止实例（#179）与检查更新
wcu-settings get --harness cursor
wcu-settings resume --harness cursor --pid <PID>
wcu-settings check-update
```

- **独立模式停止与恢复（[#179](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/179)）**：浮窗仅显示白名单动作名与活跃调用数；点击「停止本实例」或按 `Pause` 仅停止当前实例（物理 `Esc` 仍作用于全局），停止后需执行 `wcu-settings resume --harness <id> --pid <PID>` 或重启该实例。
- **与 DSH `0.3.0-rc.3` 官方内置 Computer Use 二选一互斥（[#168](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/168)）**：单次对话中 **CUWin 插件** 与 **DSH 官方** 需**二选一**，不同时生效。输入框旁的对话操控开关默认开启（顶层总开关 + **CUWin 插件** / **DSH 官方** 分段切换）：选 **CUWin 插件** 时自动隐藏官方 `cua_run_code`/`cua` 与约 16.5 KB 提示词并支持独立开关桌面/浏览器；切至 **DSH 官方** 时暂停并隐藏全部 CUWin 工具、提示词与经验召回，记住原 CUWin 组合并在切回时恢复（不静默提权，官方服务未开时明确提示「未生效」而不回落至 CUWin）。底层通过 `tools.guard` 与在途任务锁（`WCU_ENGINE_BUSY`）防跨引擎并发冲突，不修改官方配置。

</details>

### 2. 界面预览

点击任意图片可看原图（基础界面截屏沿自 `0.6.8`；`v0.7.0` 在设置页顶部新增 **场景预设** 与 **连接体检（Doctor）**，默认开启输入框旁 **CUWin 插件 / DSH 官方** 二选一操控开关，收紧接管胶囊与边缘光晕，在回合汇总行新增 **存为工作流** 与 **导出回合报告**，并为独立模式新增本机 Web 设置页 `wcu-settings web`）。

#### 2.1 网页与浏览器

连接 [Edge](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=zh-CN) / [Chrome](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=zh-CN) 浏览器连接扩展 `0.2.0` 后，网页任务优先使用你的本地浏览器并沿用登录；未连接时自动切换至下方的蓝框 **DSH 专用浏览器**。

![网页与浏览器设置，本地浏览器推荐位在上，DSH 专用浏览器在下](assets/desktop-settings-browser-hd.png)

![蓝框 DSH 专用浏览器正在填写报销单](assets/desktop-browser-use-hd.png)

#### 2.2 任务清单、操作汇总与离线回合报告

执行中在对话底部展示任务清单与内嵌人工交接卡；结束后收起为步骤汇总，可展开核对截图、点击 **存为工作流** 或 **导出回合报告**（单文件离线 HTML）：

![中文 DSH 对话中的实时任务清单](assets/desktop-task-list.png)

![中文 DSH 对话中的电脑操控汇总、查看截图与最终回答](assets/desktop-search-steps-hd.png)

#### 2.3 思考与操作浮窗

角落半透明浮窗实时显示步骤与当前动作简述（`DSH · 第 N 步 · <动作简述> · 思考中`），默认鼠标穿透不挡点击，支持高 DPI 缩放、中文输入法候选窗避让与不抢焦点软暂停（按 `Pause` 键或悬停暂停区 300 ms）：

![中文思考与操作浮窗的执行中与已完成双帧](assets/desktop-progress-overlay-hd.png)

#### 2.4 设置页总览

左侧打开 **电脑操控**，顶部包含 **场景预设 / 视图密度 / 连接体检（Doctor）**，设置页内支持 `Ctrl+Shift+K` 快捷命令面板：

![中文电脑操控设置总览](assets/desktop-settings-overview-hd.png)

<details>
<summary>更多截图：自定义工具清单、接管提示与停止设置</summary>

![中文自定义工具清单](assets/desktop-settings-tools-custom-hd.png)

![中文接管提示与停止设置](assets/desktop-settings-controls-hd.png)

</details>

#### 2.5 操作记录仪表盘

浏览器连接扩展内置操作记录页：点扩展弹窗底部的 **操作记录（缩略图）** 即可打开，也可以直接在地址栏打开：

- 首页：`chrome-extension://pjibdllmlcihclpkkdagglpoghdnhdoi/dashboard.html`
- 全部历史：`chrome-extension://pjibdllmlcihclpkkdagglpoghdnhdoi/dashboard.html?view=history`

首页“最近操作”显示最新 9 条；首页“正在进行”支持直播；完整历史页支持按域名搜索与回放（不连接实时通道）。最多保留 1024 条记录且最长 30 天，总大小约 512MB，任一超限自动清理最旧记录。记录与截图保存在本机 IndexedDB（仅本扩展可读，设置仍在 `chrome.storage.local`）；仪表盘可单条删除或全部清空。**内容脱敏默认开启**：截图前在本机把输入框与嵌入内容涂黑，隐私遮挡或无法确认安全时跳过该帧；可在侧栏关闭该开关，关闭后直接保存原始截图（包括隐私遮挡期间）。**行为脱敏默认开启**：不保存输入的文字、按键名或完整标题，URL 只保留站点来源（不保存路径、查询参数与片段）；可在侧栏「操作记录」卡片关闭该开关，关闭后会保存完整 URL、标题和按键名（截图涂黑始终生效）。扩展 `manifest.json` 固定了 `key`，因此各安装中的扩展 ID 一致，上述地址可直接使用。

操作记录默认关闭，需在扩展侧栏「实时任务」的「操作记录」卡片或仪表盘顶部明确开启；关闭时不记录、不截图、不直播。开启后，截图编码前会由扩展在本机把文字输入框、嵌入内容（iframe/canvas/video 等）涂黑；隐私遮挡、人工接管或无法确认安全时跳过该帧，原始截图不会上传。仪表盘卡片上的「停止此页」临时停止该页并结束 DSH 当前一轮（其他页权限保留，下一轮自动恢复）；侧栏与弹窗的「停止全部操作」是全局急停。

### 3. 核心能力一览

| 类别 | 说明（`v0.7.0`） |
|---|---|
| 多客户端与 DSH `0.3.0` | 原生 DSH 插件（支持与 DSH `0.3.0-rc.3` 官方内置操控按对话**二选一互斥切换**，`#168`）+ 单包内置按需 `wcu-install`（22+ 款客户端，默认不运行）、本机 Web 设置页与扩展自动连接 |
| 桌面与浏览器协同 | `$artifact:` 文件桥（SHA-256 / TOCTOU 校验，拒绝 45 类可执行/宏后缀）、双向 `$snippet:` 数据传递、`print_to_pdf`、原生系统弹窗焦点互斥锁与跨端乒乓熔断 |
| 浏览器与扩展 `0.2.0` | 三档权限与同源会话授权、4 页签侧栏、富文本与现代组件操作、`batch.collectObservations` 只读多步采集、多对话标签页并发与任务级借用最多 20 个标签；未连扩展时回退 **DSH 专用浏览器**（含实验性 Firefox WebDriver BiDi） |
| 桌面、视觉与压缩 | UIA 紧凑大纲 + 静态外框/`@repeat(N)` 折叠、Raw BGRA WinRT OCR、Set-of-Mark `[1]..[60]`、**像素坐标标尺网格 `grid: "coords"`（`#165`）**、WPS / Office / 资源管理器结构化摘录与可选本机 OmniParser |
| 后台与虚拟机 | 默认后台与隐藏桌面执行，UIPI 高权窗与隐身窗过滤，多格式剪贴板还原与 6 类中文输入法避让；支持 Hyper-V、WSB、VirtualBox 7.2+ 与远程 WinRM |
| 交接、安全与工作流 | 登录/验证码不超时、隐私幕布、完全权限下仍生效的审批门禁；工作流录制与受控回放、7 个内置 JSON 站点配方、连接体检（Doctor）与离线 HTML 回合报告 |

### 4. 工作原理

#### 4.1 观察 → 定位 → 执行 → 确认

每步按 **观察 → 定位 → 执行 → 确认** 推进。`v0.7.0` 在网页与桌面统一返回动作状态（`confirmed` / `unconfirmed` / `pending` / `rejected`），交互工具支持 `observeAfter` 附带增量观察，配合 **13 类**内联 `expectEffect` 或 `wait_for`（含 `url` / `network_idle` / `network_status`）确认状态变化后再执行下一步。

#### 4.2 整体架构

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/architecture-zh-dark.png">
  <img alt="整体架构图。你在 DSH Desktop 或 Web 中布置任务、调整设置，键鼠接管时可按 Esc 停止。DSH 内部包含对话与模型、插件适配器 mcp/dsh-plugin.mjs、设置页与界面 mcp/client.js 以及官方 MCP 桥。MCP 桥通过 stdio 连接 MCP 服务 mcp/server.mjs（提供 26/12/1/自定义工具方案，管理插件数据目录中的工作流与经验）。网页调用进入服务内的浏览器通道 mcp/browser.mjs（Chromium 支持跨源与嵌套 iframe），连接本地 Chrome/Edge（扩展加 Native Messaging，远程调试备用）、DSH 专用 Chrome/Edge（CDP 命名管道）和实验性 Firefox 系（WebDriver BiDi）。桌面调用进入按需启动、空闲自动回收的桌面执行后端 scripts/windows-uia.ps1（UIA、键鼠、窗口、截图、OCR 与可选 OmniParser），支持少打扰、前台与虚拟机隔离。独立进程接管助手 scripts/windows-takeover.ps1 负责提示条、DSH 光标、思考浮窗并直接监听键盘 Esc。" src="assets/diagrams/architecture-zh-light.png">
</picture>

- **插件适配器**（`mcp/dsh-plugin.mjs`）：同步设置，承载连接体检（Doctor）、`HandoffStore`、KV 缓存友好观测压缩、污点账本、`/wincu` 命令与空闲软休眠。
- **设置页与界面**（`mcp/client.js` / 独立 `wcu-settings web`）：场景预设、设置卡片、`Ctrl+Shift+K` 面板、任务清单、人工交接卡与工作流工作台。
- **MCP 服务**（`mcp/server.mjs`）：提供 26 / 12 / 1 / 自定义工具加载方案，协调安全策略、文件/数据桥、原生弹窗锁与工作流引擎。
- **浏览器与桌面执行层**（`mcp/browser*.mjs`、`scripts/windows-uia.ps1`、`scripts/windows-takeover.cs`）：扩展多会话 Broker / CDP / WebDriver BiDi 网页通道 + UIA / WinRT OCR / 剪贴板桌面后端 + 独立进程高 DPI 浮窗与 `Esc` 监听。

详见[架构说明](docs/wiki/architecture.md)与官网[在线架构文档](https://computeruse.win/zh/docs/#architecture)。

### 5. 常用设置

在 **设置 → 电脑操控**（独立客户端运行 `wcu-settings web --harness <id>`）修改后即时生效，完整项见[设置与停止文档](docs/computer-use-settings.md)。

#### 5.1 核心设置一览

| 区域 / 卡片 | 核心选项（默认值） | 作用 |
|---|---|---|
| **顶部栏** | 场景预设（日常办公 / 隐私隔离 / 极速前台）· 视图密度 · 连接体检（Doctor）· `Ctrl+Shift+K` | 预览差异后切换预设（不改动扩展权限）；4 项连接体检 + WSL2 诊断 + 脱敏排障摘要 |
| **总开关** | 桌面操控（开）· 浏览器操控（开）· 对话开关（默认开）· 默认操控引擎（CUWin 插件）· 优先网页控件（开） | 独立开关双端能力，按对话在 **CUWin 插件** 与 **DSH 官方** 间二选一互斥切换；注册 `/wincu` 本地命令（`status` / `doctor` / `pause` / `resume` / `workflows` / `save-workflow`） |
| **工作方式** | 桌面操控（少打扰）· 工具加载（全部 26） | 少打扰 / 前台操作 / 虚拟机（Hyper-V、WSB、VirtualBox 7.2+、WinRM）；工具加载支持全部 26 / 精简 12 / 懒启动 1 / 自定义 |
| **网页与浏览器** | 浏览器连接扩展 `0.2.0`（开，推荐）· 远程调试（关）· 专用窗口（开）· 保留登录（关） | 优先连接本地 Edge / Chrome 扩展；**DSH 专用浏览器**支持 Chrome / Edge / Firefox（实验）/ Chrome++ 等自定义路径及白名单登录隔离 |
| **接管提示与停止** | 边缘与提示条 / 鼠标高亮 / 缩小窗口 / 思考浮窗（均开）· 防休眠（关） | 支持预览、调整浮窗、自定义停止键、原文 / AI 总结与长任务防休眠（仅阻止系统睡眠，不强迫亮屏） |
| **更新与高级** | 自动检查（开）· 自动更新（关）· 本机识别图标（关）· 已学到的内容 / 其他 AI 客户端 | 直连 npm 检查更新；按需配置 OmniParser、管理工作流/配方/经验，以及查看多端按需接入引导与提示词 |

#### 5.2 急停、人工交接与安全限制

- **随时急停**：键鼠接管期间按 `Esc` 立即中止；默认启用**物理角落急停**（光标停靠屏幕左上角 500 ms 阻断前台物理键鼠输入，移出自动恢复）。
- **人工交接与隐私幕布**：登录、扫码或验证码等待不触发 90 秒工具超时，期间暂停截屏与页面读取；手动完成后点击 **我已完成，继续** 或运行 `/wincu resume`，经只读核对后恢复写入。
- **完全权限（Full Access）下仍生效的安全限制**（详见官网[安全模型](https://computeruse.win/zh/security/)与[安全说明](docs/wiki/safety.md)）：
  - **密码/OTP 人工盲接管**：网页与桌面密码框、验证码框在派发前直接拦截并转交人工；
  - **桌面高危 `hardGate`**：拒绝 `Ctrl+Alt+Delete` 与 NTFS ADS 启动；对下载/临时目录可执行程序、管理宿主、`Shift+Delete`、未保存窗口 `Alt+F4` 与破坏性终端命令强制确认；
  - **污点隔离、记忆审批与密钥外流拦截**：CaMeL 跨源/多跳污点、同源机密流向公开页、`batch.scopeEnvelope`、受污染会话写入经验或工作流（`WCU_MEMORY_WRITE_APPROVAL`）、密钥外流及桌面 OCR / 终端粘贴劫持均触发拦截；
  - **浏览器侧确认**：扩展 `0.2.0` 权限审批、B 类 6 因子确认（含预选复选框提示）与调试栏点击取消后的持久锁不受完全权限豁免。

### 6. 典型用法

#### 6.1 示例提示词

> 打开浏览器，搜索「Windows UI Automation」，确认出现搜索结果，并总结核心要点。

> 从当前网页下载最新的月度报表 CSV，用本地 Excel 打开检查汇总行，保存后把修改后的文件回传到上传页面。

> 在记事本中输入「会议纪要」，再读取文本确认写入成功。

#### 6.2 工作流、站点配方与自我学习

- **存为工作流**：任务完成后点击回合汇总行 **存为工作流**（或 `/wincu save-workflow`），生成不含输入明文的 v2 草稿（自动关联 `$artifact:` 与参数槽位）；回放时仅对只读导航步启用受控自愈，写操作遇页面变化立即停步。
- **站点配方与自我学习**：内置 7 个纯 JSON 免登录只读站点配方（含 GitHub、arXiv）；默认「说了才学」，按应用或域名保存脱敏经验（写入受记忆防火墙校验，独立多客户端按 `WCU_HARNESS_ID` 隔离）。

### 7. 工具与浏览器

#### 7.1 工具与加载方案

共 **25 个操作工具 + 1 个管理入口 `tools`**（完整名 `windows_computer_use_<短名>`）：

| 类别 | 工具 |
|---|---|
| 连接与窗口 | `health` · `list_windows` · `launch_app` · `activate_window` · `move_window` · `close_window` |
| 控件与识别 | `snapshot` · `accessibility_tree` · `find` · `element_info` · `screenshot` · `ocr` |
| 鼠标与输入 | `click` · `double_click` · `move` · `drag` · `scroll` · `type_text` · `keypress` · `focus` · `invoke` · `set_value` |
| 等待、批处理与管理 | `wait_for` · `wait` · `batch` · `tools` |

支持 **全部 26 / 精简 12 / 懒启动 1 / 自定义**。完整参数见 [MCP 工具参数](docs/wiki/mcp-tools.md)、[工具加载](docs/tool-context.md) 和 [应用差异矩阵](docs/wiki/app-technology-matrix.md)。

#### 7.2 浏览器通道

传入 `browserTab` 即可用同一套工具操作网页。**路由顺序**：已连接的本地浏览器（扩展优先于远程调试）→ 未连接时自动切换至 **DSH 专用浏览器**。

- **浏览器连接扩展 `0.2.0`（推荐）**：从 [Edge 加载项商店](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=zh-CN) 或 [Chrome 应用商店](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=zh-CN) 安装。支持三档权限与 `#178` 同源会话授权、富文本与现代前端组件操作、4 页签侧栏与 `Ctrl+K` 面板、借用最多 20 个标签且不关闭用户自有标签，以及多会话/多客户端自动连接；无法访问商店时可在设置页加载本地扩展或启用远程调试。
- **DSH 专用浏览器**：默认使用临时空白配置（蓝框窗口，退出清空），可按需开启「保留网站登录」（全站 / 单站白名单隔离 / 白名单共用 OAuth），也支持实验性 [Firefox WebDriver BiDi](docs/browser-bidi.md) 与 Chrome++ 等自定义路径（见[浏览器排错](docs/browser-setup.md)）。

### 8. 常见问题与隐私

#### 8.1 常见排查

- **安装或升级后未生效？** 右键托盘选 **退出** 后重开 DSH Desktop；独立客户端运行 `npm install -g dsh-computer-use-win@latest` 后重启对应客户端。
- **DSH `0.3.0-rc.3+` 下和官方内置电脑操控如何选择？聊天模式（Chat）为什么看不到操控工具？** 单次对话中 **CUWin 插件** 与 **DSH 官方** 需**二选一**，不可同时启用；点击输入框旁的对话操控开关即可一键切换（自动隐藏未选引擎的工具与提示词，不修改官方配置）。另请注意，DSH `0.3.0-rc.3` 内置的「聊天（Chat）」预设仅开放联网搜索工具，使用电脑操控请切换到标准 / 创造等 Agent 模式。
- **扩展无法连接？** 运行 **连接体检（Doctor）**、`/wincu doctor` 或 `wcu-install doctor`：`ERROR_ACCESS_DENIED` 通常为一方以管理员运行导致权限不一致；`canceledLock` 可在扩展弹窗解除锁定；断连可点击「立即重连」；便携版浏览器需在设置页注册自定义路径。
- **提示数据目录不是「私有 NTFS 目录」（`[WCU-ACL]`，[#180](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/180)）或 WSL2 配置？** 展开查看命令：

  <details>
  <summary>展开：[WCU-ACL] 私有目录权限排查（#180）与 WSL2 配置</summary>

  **`[WCU-ACL]` 私有 NTFS 目录检查**：日志会标出违规规则来源（`inherited` / `explicit`）、权限及 SID 标记（如 `S-1-1-0 (Everyone)`、`S-1-5-32-545 (BUILTIN\Users)` 或 `[unresolved SID]`）。先在 **PowerShell 或 cmd**（勿用 Git Bash / MSYS，以免路径与参数被自动改写）做只读核对，确认实际报错目录及其继承源：

  ```powershell
  icacls "<你的插件数据目录>"
  ```

  确认主体身份与影响范围（注意：`[unresolved SID]` 也可能是离线域账户，而非已删除账户；修改父目录会影响同级子目录；`icacls /remove:g` 会移除该 SID 的全部授权，勿盲用 `/inheritance:r`、`/T`、`/reset`）。若确需手工清理已确认删除账户的某条显式 `Allow` 规则，先备份 ACL，再按精确显式 `Allow`、SID、权限掩码与继承/传播标志唯一匹配后经 `.NET` `FileSystemSecurity.RemoveAccessRuleSpecific`（配合 `AccessControlSections::Access`）移除，遇歧义立即停步，改后复核其他 `Allow`/`Deny` 规则未变并重启客户端。

  **WSL2 浏览器配置**：Windows 命名管道无法跨 WSL2 边界。建议在 WSL2 内安装 Linux 版 Chrome / Edge，或在 Windows `%USERPROFILE%\.wslconfig` 写入后运行 `wsl --shutdown` 并启用远程调试（可在 Doctor 的 **WSL2 专项诊断** 中检查）：

  ```ini
  [wsl2]
  networkingMode=mirrored
  ```

  </details>
- **常见错误码**：`WCU_ENGINE_BUSY`（当前回合正在执行，待本轮结束后再切换引擎）；`ELEVATED_TARGET_DENIED` / `WCU_SECURE_DESKTOP_BLOCKED`（目标为管理员窗口或锁屏，需手动处理）；`DESKTOP_PASSWORD_FIELD_BLOCKED` / `HIGH_RISK_CLASS_A`（密码/验证码保护，手动输入后继续）；`WCU_TAINT_ESCALATION_APPROVAL` / `WCU_MEMORY_WRITE_APPROVAL` / `WCU_SCOPE_ENVELOPE_VIOLATION`（污点/记忆/作用域拦截，核对后决定）；`*_LOOP_CIRCUIT_BREAKER`（无变化循环熔断）；`WCU_TARGET_MODAL_BLOCKED` / `BROWSER_OS_DIALOG_OPEN`（模态弹窗或文件框阻塞）。
- **反馈问题**：点击 Doctor 的 **复制排障摘要** 获取脱敏摘要，或点设置页右上角 **反馈问题** 导出脱敏 TXT 附入 GitHub Issue。

#### 8.2 数据与隐私

- **本地执行**：UI 读取、OCR、截图与输入均在你选定的 Windows 桌面完成，是否发送至远程模型取决于你的客户端与模型设置。
- **无统计、不存明文**：扩展 `0.2.0` 不加载远程或动态 JS、不接入无痕窗口、无统计与广告（见[扩展隐私说明](docs/browser-extension-privacy.md)）；工作流与经验不含输入明文且按 `WCU_HARNESS_ID` 本地隔离；更新检查仅按包名查询 npm `latest`。

### 9. 文档与开发

- **官网**：[computeruse.win](https://computeruse.win) · [快速开始](https://computeruse.win/zh/start/) · [多端接入向导](https://computeruse.win/zh/integrations/) · [在线文档](https://computeruse.win/zh/docs/) · [安全模型](https://computeruse.win/zh/security/) · [更新日志](https://computeruse.win/zh/changelog/)
- **仓库文档**：[多端配置文档](https://github.com/Yu-tao-Li/dsh-computer-use-win/blob/v0.7.0/docs/multi-harness.md#%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87) · [Wiki](https://github.com/Yu-tao-Li/dsh-computer-use-win/wiki) · [设置与停止](docs/computer-use-settings.md) · [扩展隐私](docs/browser-extension-privacy.md) · [工具参数](docs/wiki/mcp-tools.md) · [架构说明](docs/wiki/architecture.md) · [安全说明](docs/wiki/safety.md) · [CHANGELOG](CHANGELOG.md)
- **本地开发与测试**：独立 MCP 服务无第三方运行时依赖；运行 `npm ci && npm test` 可执行 **280+ 套隔离回归测试**（不发送真实键鼠输入，不修改本机配置）。

MIT 许可，基于 [cgissing/windows-computer-use](https://github.com/cgissing/windows-computer-use) 衍生；开源项目、社区插件与学术研究致谢见 [THIRD_PARTY.md](THIRD_PARTY.md)。

[官网 computeruse.win](https://computeruse.win) · [插件市场](https://awesome-dsh-plugin.com) · [发布记录](https://github.com/Yu-tao-Li/dsh-computer-use-win/releases) · [反馈问题](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues) · [返回中文顶部 ↑](#简体中文)

---

## English

### AI gets to work. You keep going.

Let AI agents control your Windows apps and browser with finesse, right alongside you.

If you like this project, please give it a [**Star ⭐ ↗**](https://github.com/Yu-tao-Li/dsh-computer-use-win)! It means a lot to me and motivates me to keep the updates coming. Found a bug or have a feature in mind? [**Open an issue ↗**](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/new). **You make the wish. I’ll make it happen!**

🌐 **Official Website: [computeruse.win](https://computeruse.win/)** — [Quick Start](https://computeruse.win/start/) · [Integrations](https://computeruse.win/integrations/) · [Online Docs](https://computeruse.win/docs/)

🧩 **Browser Connector `0.2.0` (Recommended):** Control your signed-in Edge or Chrome tabs directly

<p>
  <a href="https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=en"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/store-edge-en-dark.png"><source media="(prefers-color-scheme: light)" srcset="assets/diagrams/store-edge-en-light.png"><img alt="Microsoft Edge Add-ons — dsh-computer-use-win Browser Connector" src="assets/diagrams/store-edge-en-light.png" width="210" height="54"></picture></a>&nbsp;&nbsp;<a href="https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=en"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/store-chrome-en-dark.png"><source media="(prefers-color-scheme: light)" srcset="assets/diagrams/store-chrome-en-light.png"><img alt="Chrome Web Store — dsh-computer-use-win Browser Connector" src="assets/diagrams/store-chrome-en-light.png" width="245" height="54"></picture></a>
</p>

**What’s new in `v0.7.0`** ([Changelog](CHANGELOG.md)):
- **22+ AI Harnesses:** Beyond DSH, supports Antigravity, Cursor, OpenClaw, WorkBuddy, TRAE, and more with opt-in `wcu-install` and a local Web Settings UI ([Integrations](https://computeruse.win/integrations/) · [Guide](https://github.com/Yu-tao-Li/dsh-computer-use-win/blob/v0.7.0/docs/multi-harness.md#english))
- **DSH `0.3.0-rc.3` engine switch:** Per-chat switch enabled by default to choose **CUWin Plugin** or **DSH Official** (mutually exclusive)
- **Web, desktop & efficiency:** Extension `0.2.0`, multi-step web reading and multi-chat tab concurrency, Desktop ↔ Browser synergy, workflow replay, and ~30%+ smaller tool context

An open-source Windows desktop and browser MCP server for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) and **22+ Windows AI Harnesses** (website: [computeruse.win](https://computeruse.win/)). **Web tasks run in your signed-in Edge or Chrome first, desktop tasks default to Low disruption in the background, and `v0.7.0` supports cross-lane Desktop ↔ Browser workflows, human handoffs, and workflow replay.**

**22+ AI Harnesses · Browser Connector `0.2.0` · Desktop ↔ Browser synergy · Human handoffs · Tiered safety approvals**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/how-it-works-en-dark.png">
  <img alt="How it works. Step 1: right-click the tray icon, open DSH Terminal, run the install command, then quit and reopen DSH Desktop; installing the companion Edge or Chrome browser extension is recommended, falling back to the dedicated DSH browser when no local browser is connected. Step 2: ask in a conversation, watch the live task list, and expand Steps and screenshots in the turn summary afterwards. Step 3: web pages run in your connected browser first or fall back to the blue-framed DSH browser without hijacking your mouse; desktop apps run in the background where possible and show glowing edges, a theme-aware banner and the DSH pointer when input is needed, with Esc stopping the turn immediately; the progress overlay shows live progress while letting clicks pass through. Below is the Look, Locate, Act, Confirm loop." src="assets/diagrams/how-it-works-en-light.png">
</picture>

**Contents:** [1 Quick start](#1-quick-start) ([Other AI Harnesses](#13-using-with-other-ai-harnesses-22-clients)) · [2 Interface tour](#2-interface-tour) · [3 Capabilities](#3-capabilities-at-a-glance) · [4 How it works](#4-how-it-works) · [5 Key settings](#5-key-settings) · [6 Common workflows](#6-common-workflows) · [7 Tools & browser](#7-tools-and-browser-lane) · [8 FAQ & privacy](#8-faq-and-privacy) · [9 Docs & development](#9-docs-and-development) · [简体中文](#简体中文)

### 1. Quick start

> Illustrated guides and the interactive config generator are also on the website: [Quick Start](https://computeruse.win/start/) · [Integrations](https://computeruse.win/integrations/).

#### 1.1 DSH Desktop first-time install

Requires a Windows PC with DSH Desktop installed (uses built-in Windows PowerShell 5.1; no extra desktop runtime needed).

1. Right-click the tray DSH icon → **Open DSH Terminal**, and run:

   ```powershell
   dsh plugin --profile desktop add dsh-computer-use-win
   ```

2. Right-click the tray icon → **Quit**, then reopen DSH Desktop (closing the window alone does not load the plugin).
3. **Install Browser Connector `0.2.0` (recommended):** Add **dsh-computer-use-win Browser Connector** from [Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=en) or the [Chrome Web Store](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=en). When no local browser is connected, it falls back automatically to the **DSH browser**.
4. **Verify & choose a preset:** Open **Settings → Computer Use**, confirm **Connection Doctor** passes (or run `/wincu doctor` in chat), and optionally pick a **scene preset** (Everyday office / Privacy isolated / Fast foreground).

> **DSH `0.3.0-rc.3+` engine choice (choose one per chat):** DSH `0.3.0-rc.3` enables its built-in Computer Use by default. In each chat, **CUWin Plugin** and **DSH Official** are **mutually exclusive (choose one)** and do not run simultaneously. The composer switch beside the message box is enabled by default so you can switch between **CUWin Plugin** (with separate Desktop / Browser toggles) and **DSH Official** at any time; the inactive engine's tools and prompts are hidden automatically without changing official settings.

#### 1.2 Upgrade

- **Update in Settings:** Click **Check for updates / Update** in **Settings → Computer Use** (falls back to mirrors when the default registry is unreachable) and restart; or enable **Auto-update** in the **Updates** card.
- **Terminal upgrade:** Rerun the `add` command from 1.1 and restart DSH from the tray. See [Plugin data folder](docs/computer-use-settings.md#plugin-data-folder) to relocate data.

#### 1.3 Using with Other AI Harnesses (22+ Clients)

Outside DSH, this package runs as a standard local `stdio` MCP server for other Windows AI clients (Node.js 22+). Use the web config picker at [**computeruse.win/integrations ↗**](https://computeruse.win/integrations/), or run the bundled opt-in `wcu-install` CLI (shipped inside the same package but **never loaded, run, or probing other clients by default**; commands and a copyable DSH setup prompt are also shown under DSH **Settings → Computer Use → Advanced → Use in other AI clients**):

- **Standalone features:** Automatically connects to local Chrome / Edge Browser Connector `0.2.0` and displays the connected client name in the extension UI; includes a local Web Settings UI (`wcu-settings web`), overlays labeled with the active client name, and per-instance stopping (`#179`).
- **Antigravity plugin:** Run `wcu-install plugin antigravity --prefer-external-browser on` to install the native plugin and prioritize your signed-in external browser.

```powershell
# 1. Install the single npm package globally (provides wcu-mcp, wcu-settings, and wcu-install)
npm install -g dsh-computer-use-win

# 2. Detect local clients, preview changes, and configure (isolated per WCU_HARNESS_ID)
wcu-install detect
wcu-install install cursor --dry-run --json
wcu-install install cursor
wcu-install doctor

# 3. Open Web Settings / enable Antigravity external-browser priority / upgrade in place
wcu-settings web --harness cursor
wcu-install plugin antigravity --prefer-external-browser on
npm install -g dsh-computer-use-win@latest
```

<details>
<summary>Expand: 22+ client support modes, DSH Web / GitHub install & DSH 0.3.0 mutual exclusion</summary>

Full guide & setup prompts in [docs/multi-harness.md](https://github.com/Yu-tao-Li/dsh-computer-use-win/blob/v0.7.0/docs/multi-harness.md#english).

| Mode | Supported clients | Notes |
|---|---|---|
| **Auto-merge JSON (7)** | `cursor` · `gemini-cli` · `vscode` · `windsurf` · `cline` · `claude-code` · `claude-desktop` | Cross-process lock, UTF-8 & lossless number checks, private backups, and manifest-tracked uninstall; falls back to a snippet on comments or edge cases |
| **Snippet-only `snippet_only` (15)** | `antigravity` · `openclaw` · `workbuddy` · `opencode` · `hermes` · `trae` · `qoder` · `zcode` · `kimi-code` · `autoclaw` · `lobsterai` · `kilocode` · `goose` · `copilot` · `codex` (also `--use-cli`) | Emits copy-paste snippets for TOML / YAML / JSONC or multi-variant clients instead of rewriting config files |
| **Other local `stdio` clients** | **QwenWork** · **Doubao Work** & any client supporting custom local `stdio` MCP | Point to `node.exe` + global `mcp/server.mjs` with `WCU_HARNESS_ID`; remote SSE-only clients (e.g. Baidu DuMate) are not directly supported since no unauthenticated local HTTP/SSE port is exposed |

```powershell
# DSH Web (Node.js 22+) & direct GitHub install
dsh plugin --profile web add dsh-computer-use-win
dsh plugin --profile desktop add github:Yu-tao-Li/dsh-computer-use-win

# Standalone CLI settings, resume a stopped instance (#179) & check updates
wcu-settings get --harness cursor
wcu-settings resume --harness cursor --pid <PID>
wcu-settings check-update
```

- **Standalone stop & resume ([#179](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/179)):** The overlay displays only allowlisted action names and active call counts. **Stop this instance** / `Pause` stops only that instance (physical `Esc` remains global). Resume via `wcu-settings resume --harness <id> --pid <PID>` or restart the instance.
- **Mutually exclusive with DSH `0.3.0-rc.3` built-in Computer Use ([#168](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/168)):** Each chat uses **one engine only**—either **CUWin Plugin** or **DSH Official** (never both active together). The composer switch is enabled by default with a master toggle and segmented **CUWin Plugin** (separate Desktop / Browser toggles) vs. **DSH Official** selector. Selecting **CUWin Plugin** hides official `cua_run_code`/`cua` tools and the ~16.5 KB official prompt; switching to **DSH Official** pauses and hides all CUWin tools, prompts, and recall while remembering your CUWin lane combination across reloads (never escalating disabled lanes or silently falling back to CUWin when Official is off). `tools.guard` and an in-flight engine lock (`WCU_ENGINE_BUSY`) prevent cross-engine races without modifying official config.

</details>

### 2. Interface tour

Click any image for full size (base captures from `0.6.8`; `v0.7.0` adds **scene presets** and **Connection Doctor** at the top of Settings, enables the per-chat **CUWin Plugin / DSH Official** mutually exclusive switch by default, compacts the takeover capsule and edge glow, adds **Save as Workflow** and **Export Replay Report** in the turn summary, and adds the standalone Web Settings UI `wcu-settings web`).

#### 2.1 Web and browser

With [Edge](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=en) / [Chrome](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=en) Browser Connector `0.2.0` connected, web tasks use your signed-in browser first and fall back to the blue-framed **DSH browser** when disconnected:

![Web and browser settings with Your browser recommended on top and DSH browser below](assets/desktop-settings-browser-hd-en.png)

![Blue-framed dedicated DSH browser completing a travel expense form](assets/desktop-browser-use-hd-en.png)

#### 2.2 Task list, turn summary & offline HTML turn report

Shows a live task list and inline handoff card while running; collapses afterwards with **Steps and screenshots**, **Save as Workflow**, and **Export Replay Report** (single-file offline HTML):

![Live task list in an English DSH conversation](assets/desktop-task-list-en.png)

![Real English DSH conversation showing browser steps and Steps and screenshots](assets/desktop-search-steps-hd-en.png)

#### 2.3 Progress overlay

Streams live steps with a concise header summary (`DSH · Step N · <brief> · Thinking`), stays click-through by default, scales on high-DPI screens, yields to Chinese IME candidate windows, and supports non-activating soft pause (`Pause` key or 300 ms pause-zone hover):

![English progress overlay frames during and after a browser task](assets/desktop-progress-overlay-hd-en.png)

#### 2.4 Settings overview

Open **Computer Use** on the left for **scene presets**, view density, **Connection Doctor**, six settings cards, and the **`Ctrl+Shift+K`** command palette:

![Computer Use settings overview in English](assets/desktop-settings-overview-hd-en.png)

<details>
<summary>More screenshots: Custom tool list, takeover cues and stopping</summary>

![English custom tool list](assets/desktop-settings-tools-custom-hd-en.png)

![English takeover cues and stopping controls](assets/desktop-settings-controls-hd-en.png)

</details>

#### 2.5 Activity dashboard

Browser Connector includes an activity dashboard: open it from the bottom of the extension popup (**Activity dashboard**), or directly from the address bar:

- Home: `chrome-extension://pjibdllmlcihclpkkdagglpoghdnhdoi/dashboard.html`
- Full history: `chrome-extension://pjibdllmlcihclpkkdagglpoghdnhdoi/dashboard.html?view=history`

The home page shows the latest 9 records and the live view; the full history page supports search by domain and replay without a live channel. Up to 1024 records, kept for at most 30 days and about 512MB total; whichever limit comes first evicts the oldest records. Records and screenshots stay in this browser's local IndexedDB (readable only by this extension; settings remain in `chrome.storage.local`), and the dashboard supports deleting one record or clearing everything. **Content redaction is on by default**: text fields and embedded content are blacked out locally, and frames are skipped during the privacy curtain or when safety cannot be confirmed; the switch can be turned off in the side panel to save raw screenshots (including during the privacy curtain). **Behavior redaction is on by default**: typed text, key names and full page titles are never stored and URLs keep only the site origin (no path, query or fragment). The switch can be turned off in the side panel's Activity Recording card, which then saves full URLs, titles and key names (screenshot masking always stays on). The extension `key` in `manifest.json` fixes the extension ID across installs, so the addresses above work everywhere.

Activity recording is off by default and must be enabled explicitly from the side panel's Activity Recording card or the dashboard banner; when off it records nothing, captures no screenshots and streams no live frames. When enabled, the extension locally blacks out text controls and embedded content (iframe/canvas/video, etc.) before encoding, and skips frames during the privacy curtain, human handoff, or whenever safety cannot be confirmed; raw screenshots are never uploaded. The dashboard card's Stop page temporarily stops that page and ends the current DSH turn (other pages keep their permissions and it can continue next turn); the side panel and popup Stop all actions buttons are global emergency stops.

### 3. Capabilities at a Glance

| Area | How `v0.7.0` handles it |
|---|---|
| Multi-harness & DSH `0.3.0` | Native DSH plugin (**mutually exclusive CUWin Plugin vs. DSH Official choice per chat** on DSH `0.3.0-rc.3`, `#168`) + bundled opt-in `wcu-install` (22+ clients, idle by default), local `wcu-settings web`, and extension auto-connect |
| Cross-lane synergy | `$artifact:` verified file bridge (SHA-256 / TOCTOU, blocking 45 executable/macro extensions), bidirectional `$snippet:` data handoffs, `print_to_pdf`, OS dialog focus mutex, and ping-pong breaker |
| Browser & Connector `0.2.0` | 3-tier access + same-origin session grants, 4-tab side panel, rich-text/SaaS interactions, `batch.collectObservations` multi-step collection, multi-conversation tab concurrency, up to 20 borrowed tabs; automatic fallback to **DSH browser** (incl. experimental Firefox WebDriver BiDi) |
| Desktop, vision & efficiency | Compact UIA outlines + static-chrome/`@repeat(N)` folding, Raw BGRA WinRT OCR, Set-of-Mark `[1]..[60]`, **pixel coordinate grid `grid: "coords"` (`#165`)**, WPS / Office / Explorer excerpts, and optional local OmniParser |
| Background & VMs | Background UIA and hidden desktop by default, UIPI and cloaked-window filtering, multi-format clipboard restore, and 6 Chinese IME guards; supports Hyper-V, WSB, VirtualBox 7.2+, and Remote WinRM |
| Handoffs, safety & workflows | Timeout-free login/CAPTCHA handoffs, Privacy Curtain, and Full-Access-active safety approvals; workflow capture & replay, 7 built-in JSON site recipes, Connection Doctor, and offline HTML turn reports |

### 4. How it works

#### 4.1 Look → Locate → Act → Confirm

Each step loops through **Look → Locate → Act → Confirm**. `v0.7.0` reports consistent action outcomes (`confirmed`, `unconfirmed`, `pending`, `rejected`) across web and desktop, supports `observeAfter` inline delta checks on interactive tools, and verifies real changes via **13-kind** `expectEffect` or `wait_for` (`url` / `network_idle` / `network_status`).

#### 4.2 Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/architecture-en-dark.png">
  <img alt="Architecture diagram. You ask for tasks, adjust settings in DSH Desktop or Web, and press Esc to stop during mouse or keyboard takeover. Inside DSH are Chat and model, plugin adapter mcp/dsh-plugin.mjs, Settings and UI mcp/client.js, and the official MCP bridge. The bridge connects over stdio to MCP server mcp/server.mjs (All 26, Lite 12, Lazy 1, Custom presets; manages workflows and learning notes in the plugin data folder). Web calls route to mcp/browser.mjs (Chromium handles cross-origin and nested iframes) across Your Chrome/Edge (Extension + Native Messaging, Remote debugging fallback), Dedicated DSH Chrome/Edge (CDP named pipe), and experimental Firefox family (WebDriver BiDi). Desktop calls route to the on-demand, idle-reclaimed backend scripts/windows-uia.ps1 (UIA, mouse/keys, windows, capture, OCR, optional OmniParser) across Low disruption, Foreground, and Virtual machine modes. Independent helper scripts/windows-takeover.ps1 renders the banner, DSH pointer, and progress overlay, and watches Esc directly." src="assets/diagrams/architecture-en-light.png">
</picture>

- **Plugin adapter** (`mcp/dsh-plugin.mjs`): settings sync, Connection Doctor, `HandoffStore`, KV-friendly observation compaction, taint ledger, `/wincu` commands, and idle soft-hibernation.
- **Settings & UI** (`mcp/client.js` / standalone `wcu-settings web`): scene presets, settings cards, `Ctrl+Shift+K` palette, live task list, handoff cards, and workflow workbench.
- **MCP server** (`mcp/server.mjs`): 26 / 12 / 1 / Custom tool loading presets coordinating policy, taint, artifact/snippet bridges, OS dialog lock, and workflows.
- **Browser & desktop backends** (`mcp/browser*.mjs`, `scripts/windows-uia.ps1`, `scripts/windows-takeover.cs`): multi-session/multi-client Extension Broker / CDP / WebDriver BiDi + UIA / WinRT OCR / clipboard backend + independent high-DPI overlay and `Esc` monitor.

See [architecture notes](docs/wiki/architecture.md) and online [Architecture docs](https://computeruse.win/docs/#architecture).

### 5. Key settings

Changes in **Settings → Computer Use** (or `wcu-settings web --harness <id>`) apply immediately. Full reference in [settings and stopping](docs/computer-use-settings.md).

#### 5.1 Settings at a glance

| Area / Card | Key options (default) | What it does |
|---|---|---|
| **Top bar** | Scene presets (Everyday office / Privacy isolated / Fast foreground) · View density · Connection Doctor · `Ctrl+Shift+K` | Preview diffs before applying presets (never changes extension tiers); 4-check health + WSL2 diagnostics + redacted summary |
| **Main switches** | Desktop (On) · Browser Use (On) · Chat switch (Default on) · Default engine (CUWin Plugin) · Prefer web controls (On) | Toggle lanes independently and choose **CUWin Plugin** vs. **DSH Official** (mutually exclusive) per chat; local `/wincu` commands (`status`, `doctor`, `pause`, `resume`, `workflows`, `save-workflow`) |
| **Work mode** | Desktop (Low disruption) · Tool loading (All 26) | Low disruption / Foreground / Virtual machine (Hyper-V, WSB, VirtualBox 7.2+, WinRM); All 26 / Lite 12 / Lazy 1 / Custom |
| **Web and browser** | Browser Connector `0.2.0` (On, recommended) · Remote debugging (Off) · Show window (On) · Keep sign-ins (Off) | Local Edge / Chrome extension first; **DSH browser** supports Chrome / Edge / Firefox (experimental) / Chrome++ custom paths and allowlist sign-ins |
| **Takeover & stopping** | Edges & banner / Highlight pointer / Shrink DSH / Progress overlay (All on) · Prevent sleep (Off) | Preview, Adjust overlay, extra stop keys, Source vs. AI summary, and display-friendly Prevent sleep (`ES_SYSTEM_REQUIRED`) |
| **Updates & Advanced** | Auto-check (On) · Auto-update (Off) · Local icon detection (Off) · Learned / Other AI clients | Direct npm update checks; optional local OmniParser, workflow/recipe/note management, and on-demand multi-harness kit download |

#### 5.2 Stopping, handoffs, and safety restrictions

- **Stop anytime:** Press `Esc` during takeover to halt immediately; **physical corner failsafe** is also enabled by default (parking the cursor in the top-left corner for 500 ms blocks foreground physical input until moved away).
- **Human handoff & Privacy Curtain:** Login, QR, and CAPTCHA waits detach from 90 s timeouts and pause reads/captures; resume via **Done, continue** or `/wincu resume` with read-only re-verification before writing again.
- **Restrictions active even under Full Access** (see [computeruse.win/security](https://computeruse.win/security/) and [Safety](docs/wiki/safety.md)):
  - **Password/OTP human takeover** across both browser and desktop;
  - **Desktop `hardGate`:** denies `Ctrl+Alt+Delete` and NTFS ADS; requires explicit approval for Downloads/Temp executables, admin shells, `Shift+Delete`, unsaved `Alt+F4`, and destructive terminal commands;
  - **Taint isolation, memory write approval & secret-egress blocking:** CaMeL cross-origin/multi-hop taint, same-origin confidential sinks, `batch.scopeEnvelope`, tainted saves (`WCU_MEMORY_WRITE_APPROVAL`), secret-egress checks, and desktop OCR / terminal pastejacking guards;
  - **Browser-side confirmations:** Extension `0.2.0` access prompts, Class B 6-factor cards (with pre-checked checkbox warnings), and persistent debugging-bar Cancel lock.

### 6. Common workflows

#### 6.1 Example prompts

> Open a browser, search for “Windows UI Automation”, confirm that results appeared, and summarize the key points.

> Download the latest monthly CSV report from this web page, open it in local Excel to check the summary row, save it, and upload the updated file back to the portal.

> Type “Meeting notes” into Notepad, then read the text back to confirm it was entered.

#### 6.2 Workflows, site recipes, and learning

- **Save as Workflow:** Click **Save as Workflow** (or `/wincu save-workflow`) after a run to compile a v2 draft without plaintext inputs (auto-linking `$artifact:` and parameter slots). Replay limits self-healing to read-only navigation steps; write steps stop immediately on drift.
- **Site recipes & learning:** Includes 7 read-only JSON site recipes (including GitHub and arXiv); defaults to **If asked** learning with local sanitized notes (isolated per `WCU_HARNESS_ID` in standalone mode).

### 7. Tools and browser lane

#### 7.1 Tools and loading presets

**25 action tools + 1 management entry (`tools`)** (full names `windows_computer_use_<name>`):

| Group | Tools |
|---|---|
| Connection & windows | `health` · `list_windows` · `launch_app` · `activate_window` · `move_window` · `close_window` |
| Controls & vision | `snapshot` · `accessibility_tree` · `find` · `element_info` · `screenshot` · `ocr` |
| Mouse & input | `click` · `double_click` · `move` · `drag` · `scroll` · `type_text` · `keypress` · `focus` · `invoke` · `set_value` |
| Wait, batch & manage | `wait_for` · `wait` · `batch` · `tools` |

Supports **All 26 / Lite 12 / Lazy 1 / Custom**. Full schemas in [Tool parameters](docs/wiki/mcp-tools.md), [Tool loading](docs/tool-context.md), and [How apps differ](docs/wiki/app-technology-matrix.md).

#### 7.2 Browser lane

Pass `browserTab` to use the same tools on web pages. **Routing order:** your connected local browser (extension before remote debugging) → automatic fallback to the **DSH browser**.

- **Browser Connector `0.2.0` (recommended):** Install from [Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=en) or the [Chrome Web Store](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=en). Supports 3-tier access + `#178` same-origin session grants, rich-text and modern UI widget interactions, 4-tab side panel & `Ctrl+K` palette, up to 20 borrowed tabs without closing user tabs, and multi-session/multi-client auto-connect; unpacked files and remote debugging are available as fallbacks in Settings.
- **DSH browser:** Starts with a temporary isolated Chromium profile by default (blue frame, cleared on exit), with optional **Keep sign-ins** (All sites / per-site allowlist / shared OAuth allowlist), plus experimental [Firefox WebDriver BiDi](docs/browser-bidi.md) and custom portable paths such as Chrome++ (see [browser setup (zh)](docs/browser-setup.md)).

### 8. FAQ and privacy

#### 8.1 Troubleshooting

- **Plugin or update not taking effect?** Right-click the tray icon → **Quit**, then reopen DSH Desktop. For standalone clients, run `npm install -g dsh-computer-use-win@latest` and restart your client(s).
- **How does this work with DSH `0.3.0-rc.3+` built-in Computer Use? Why are tools missing in Chat mode?** Each chat uses **either** **CUWin Plugin** or **DSH Official** (mutually exclusive—choose one). Click the composer switch beside the message box to switch at any time; the inactive engine's tools and prompts are hidden automatically without editing official settings. Also note that DSH `0.3.0-rc.3`'s built-in **Chat** preset allows web search only—switch to a standard/agent mode to use Computer Use.
- **Extension not connecting?** Run **Connection Doctor**, `/wincu doctor`, or `wcu-install doctor`: `ERROR_ACCESS_DENIED` usually means mismatched Administrator privileges; `canceledLock` unlocks from the extension popup; click **Reconnect now** if disconnected; register custom/portable browser paths in Settings.
- **Data folder not a "private NTFS folder" (`[WCU-ACL]`, [#180](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/180)) or WSL2 setup?** Expand for commands:

  <details>
  <summary>Expand: [WCU-ACL] private folder ACL audit (#180) & WSL2 config</summary>

  **`[WCU-ACL]` private NTFS check:** Host logs report the offending rule source (`inherited` / `explicit`), rights, and SID marker (such as `S-1-1-0 (Everyone)`, `S-1-5-32-545 (BUILTIN\Users)`, or `[unresolved SID]`). Inspect the target folder and its inheritance source read-only in **PowerShell or cmd** (avoid Git Bash / MSYS, which can rewrite paths and `/` flags):

  ```powershell
  icacls "<your-plugin-data-folder>"
  ```

  Confirm the principal and blast radius before any manual change (an `[unresolved SID]` can be an unreachable domain account rather than a deleted account; changing a parent folder affects sibling folders; `icacls /remove:g` removes every grant for that SID, and avoid blind `/inheritance:r`, `/T`, or `/reset`). If you manually remove a confirmed deleted-account explicit `Allow` ACE, back up the ACL first, use `.NET` `AccessControlSections::Access` + `FileSystemSecurity.RemoveAccessRuleSpecific` only when a single explicit `Allow` rule matches the exact SID, rights mask, and inheritance/propagation flags (stop on ambiguity), verify all other `Allow`/`Deny` rules remain unchanged, and restart.

  **WSL2 browser setup:** Windows Named Pipes cannot cross the WSL2 boundary. Install Linux Chrome/Edge inside WSL2, or add to `%USERPROFILE%\.wslconfig`, run `wsl --shutdown`, and enable Remote debugging (check **Doctor → WSL2 Diagnostics**):

  ```ini
  [wsl2]
  networkingMode=mirrored
  ```

  </details>
- **Common error codes:** `WCU_ENGINE_BUSY` (an active turn is still running—wait for it to finish before switching engines); `ELEVATED_TARGET_DENIED` / `WCU_SECURE_DESKTOP_BLOCKED` (elevated window or lock screen — handle manually); `DESKTOP_PASSWORD_FIELD_BLOCKED` / `HIGH_RISK_CLASS_A` (password/OTP guard — enter manually & resume); `WCU_TAINT_ESCALATION_APPROVAL` / `WCU_MEMORY_WRITE_APPROVAL` / `WCU_SCOPE_ENVELOPE_VIOLATION` (taint/memory/scope guard — review & decide); `*_LOOP_CIRCUIT_BREAKER` (no-effect loop halted); `WCU_TARGET_MODAL_BLOCKED` / `BROWSER_OS_DIALOG_OPEN` (modal/file dialog blocking).
- **Reporting issues:** Click **Copy summary** in Connection Doctor for a redacted summary, or **Report a problem** to export a redacted TXT for GitHub Issues.

#### 8.2 Data and privacy

- **Local execution:** UI reading, OCR, screenshots, and input run on your chosen Windows desktop; whether results are sent to a remote model depends on your client and model setup.
- **No telemetry, no plaintext storage:** Extension `0.2.0` loads no remote/dynamic JS, excludes incognito windows, and collects no telemetry or ads ([privacy notice](docs/browser-extension-privacy.md)). Workflows and notes store no plaintext inputs (isolated per `WCU_HARNESS_ID`); update checks query npm `latest` by package name only.

### 9. Docs and development

- **Website:** [computeruse.win](https://computeruse.win/) · [Quick Start](https://computeruse.win/start/) · [Integrations](https://computeruse.win/integrations/) · [Online Docs](https://computeruse.win/docs/) · [Security](https://computeruse.win/security/) · [Changelog](https://computeruse.win/changelog/)
- **Repository docs:** [Multi-Harness Guide](https://github.com/Yu-tao-Li/dsh-computer-use-win/blob/v0.7.0/docs/multi-harness.md#english) · [Wiki](https://github.com/Yu-tao-Li/dsh-computer-use-win/wiki#english) · [Settings & stopping](docs/computer-use-settings.md) · [Extension privacy](docs/browser-extension-privacy.md) · [Tool parameters](docs/wiki/mcp-tools.md) · [Architecture](docs/wiki/architecture.md) · [Safety](docs/wiki/safety.md) · [CHANGELOG](CHANGELOG.md)
- **Local development & tests:** No third-party runtime dependencies for standalone MCP; run `npm ci && npm test` for **280+ isolated regression suites** (no real input, never touches your profile).

MIT License. Derived from [cgissing/windows-computer-use](https://github.com/cgissing/windows-computer-use). Acknowledgments for open-source projects, community plugins, and academic research live in [THIRD_PARTY.md](THIRD_PARTY.md).

[Website (computeruse.win)](https://computeruse.win/) · [Plugin Market](https://awesome-dsh-plugin.com) · [Releases](https://github.com/Yu-tao-Li/dsh-computer-use-win/releases) · [Issues](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues) · [Back to top ↑](#english)
