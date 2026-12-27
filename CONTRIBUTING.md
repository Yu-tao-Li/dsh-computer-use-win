# 参与贡献指南 / Contributing Guide

**语言 / Language:** [简体中文](#简体中文) · [English](#english) · [返回 README](README.md)

---

## 简体中文

欢迎参与 **Computer Use Win**（npm 包名 `dsh-computer-use-win`）的开发与改进。提交代码之外，报告可复现问题、验证实验特性、补充文档和参与讨论同样有帮助。

**目录**：[1 本地开发环境搭建](#1-本地开发环境搭建) · [2 如何运行测试](#2-如何运行测试) · [3 如何提交-pr](#3-如何提交-pr) · [4 如何报告-bug](#4-如何报告-bug) · [5 代码规范与合并标准](#5-代码规范与合并标准) · [6 如何寻求技术支持](#6-如何寻求技术支持)

### 1. 本地开发环境搭建

#### 环境要求

- **操作系统**：Windows 10 或 Windows 11（桌面后端基于 Windows UIA 与本地桌面会话，大部分回归测试需在 Windows 上运行）
- **Node.js**：22 及以上（GitHub Actions CI 使用 Node.js 24）
- **PowerShell**：系统自带的 Windows PowerShell 5.1（CI 同时覆盖 `powershell.exe` 与 PowerShell 7 `pwsh.exe`）
- **Git**：用于拉取代码与管理分支

#### 克隆与安装开发依赖

```powershell
git clone https://github.com/Yu-tao-Li/dsh-computer-use-win.git
cd dsh-computer-use-win
npm ci
```

本包运行时保持**零第三方 npm 依赖**。`npm ci` 仅安装开发与测试所需依赖（如 `@modelcontextprotocol/client`、Electron 测试运行时与宿主契约解析依赖）。如需在本地运行 Electron 客户端设置页测试，可再执行一次：

```powershell
node test/install-electron.mjs
```

#### 目录结构速览

| 目录 / 文件 | 职责 |
|---|---|
| `mcp/` | Node 端核心：MCP 服务端（`server.mjs` / `wcu-mcp`）、DeepSeek Harness 适配器（`dsh-plugin.mjs`）、工具目录（`catalog.mjs`）、安全策略（`policy.mjs`、`camel-taint.mjs`）、浏览器扩展 Broker（`extension-broker.mjs`）、Firefox 扩展通道（`browser-firefox-extension.mjs`）、连接体检（`doctor.mjs`）、本机 Web 设置页（`settings-web.mjs` / `wcu-settings`）及引擎互斥（`session-tools.mjs`） |
| `client/` | DeepSeek Harness 设置页与对话界面源码（`src/`）及严格对称的中英文词条（`strings/zh.json`、`strings/en.json`）；构建产物输出至 `mcp/client.js` |
| `extension/`、`extension-firefox/`、`extension-host/` | Chrome / Edge（`extension/`）与 Firefox 142+（`extension-firefox/`，Gecko ID `computer-use-win@computeruse.win`）的 **Computer Use Win 浏览器连接扩展**（MV3），以及 C# / Node 本机消息宿主 |
| `bin/`、`harness/` | 按需执行的多客户端配置命令（`wcu-install`）及 22 款 Windows AI 客户端接入定义 |
| `scripts/` | Windows PowerShell UIA 桌面后端、原生 C# 辅助组件源码（`*.cs`）及预编译 DLL（`scripts/native/`）、提权命名管道最小权限脚本（`harden-named-pipe.ps1`）、虚拟机脚本与构建/打包校验脚本 |
| `recipes/` | 内置纯声明式只读站点配方清单 |
| `docs/`、`assets/` | 功能文档、`docs/tool-context-sizes.json` 工具体积基准、`docs/wiki/` 技术文档及 README 图示资源 |
| `test/` | 隔离回归测试套件、宿主集成夹具与 CI 分片规划器（`test/ci-shards.mjs`） |

#### 常用构建与校验命令

| 命令 | 说明 |
|---|---|
| `npm run build:client` | 将 `client/src/` 构建为 `mcp/client.js` |
| `npm run check:client` | 校验 `mcp/client.js` 与 `client/src/` 是否一致 |
| `npm run check:firefox-extension` | 校验 Firefox 扩展共享文件、清单与静态约束 |
| `npm run build:native` | 编译 C# 原生组件并更新 `scripts/native/` 产物与清单 |
| `npm run check:build` | 校验客户端产物、目录配置与预编译原生组件 |
| `npm run check:pack` | 完整打包校验：版本同步、`package.json` 的 `files` 白名单、工具体积版本、Firefox 扩展与 `npm pack --dry-run` |
| `node test/measure-tool-context.mjs --write` | 重新测量工具定义体积并写回 `docs/tool-context-sizes.json` |
| `node assets/diagrams/render.mjs` | 使用本地 Chrome / Edge 重新渲染 `assets/diagrams/` 图示与按钮 |

### 2. 如何运行测试

#### 快速验证与定向回归

日常开发建议先运行自检和与改动相关的回归套件：

```powershell
# 基础自检（检查 health 与快照能力）
npm run selftest

# MCP 协议测试与记事本端到端测试
npm run mcp-test
npm run e2e

# 查看全部隔离回归套件名称
node test/run-tests.mjs --list

# 按逗号分隔只运行指定套件（最快）
$env:WCU_TEST_SUITES = 'data-paths,observation-budget,ui-copy'
try { npm test } finally { Remove-Item Env:WCU_TEST_SUITES -ErrorAction SilentlyContinue }
```

#### 按分片或全量运行

```powershell
# 与 CI 一致的 8 分片运行方式（1/8 到 8/8）
$env:WCU_TEST_SHARD = '1/8'
try { npm test } finally { Remove-Item Env:WCU_TEST_SHARD -ErrorAction SilentlyContinue }

# 运行全部隔离回归测试（不发送真实键鼠输入，不修改个人配置）
npm test
```

测试说明：

- `npm test` 为每个回归套件分配独立进程与临时目录（可用 `WCU_TEST_OUTPUT` 自定义输出根目录），不会改动你的个人配置目录。
- 涉及真实桌面窗口的测试只打开并关闭自身夹具窗口；运行期间请勿操作鼠标键盘，避免干扰焦点判断。
- 以下专项检查在 CI 中按分片单独执行，本地修改相关模块时建议一并运行：
  - `npm run check:pack`（打包白名单、构建产物与版本一致性）
  - `node test/browser-bidi.mjs --live`（Firefox WebDriver BiDi 实机验证）
  - `node test/input-hold-live.mjs`（唯一发送真实输入的少打扰保持检查，单独运行）
  - `$env:WCU_SETTINGS_TEST_API = 'legacy'; node test/client-settings-contract.mjs`（旧版设置页协议兼容）

#### CI 检查矩阵

推送到 `main` 或发起 Pull Request 时，GitHub Actions 在 `windows-latest` 上运行两组检查，任务数以当前矩阵为准（见 [.github/workflows/ci.yml](.github/workflows/ci.yml)）：

- **16 个桌面回归分片**：分别在 `powershell.exe`（Windows PowerShell 5.1）与 `pwsh.exe`（PowerShell 7）上运行 `1/8`–`8/8` 分片，并附带 `check:pack`、Firefox BiDi 实机、真实输入保持与旧版设置协议检查；
- **宿主集成测试**：按 `host-integration` 矩阵，在各版 DeepSeek Harness 宿主夹具上验证兼容性元数据、MCP 桥接审批、设置页矩阵、会话回放与引擎互斥切换。

新增测试或调整矩阵时，按近期多次成功运行的中位耗时分配任务，尽量让各组同时完成。排队、首次安装和缓存命中要分开看。按需调整 [桌面分片权重](test/ci-shards.mjs) 或宿主版本分组，保留每个版本的[独立检查](.github/actions/test-host/action.yml)。在 PR 中核对覆盖范围、最慢任务和整轮用时。

### 3. 如何提交 PR

1. **大改动先沟通**：涉及架构调整、新增 MCP 工具、更改权限边界或扩展协议时，请先在 [Issues](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/new) 或 [Ideas 讨论区](https://github.com/Yu-tao-Li/dsh-computer-use-win/discussions/categories/ideas) 说明方案，避免重复开发。
2. **基于最新 `main` 建分支**：Fork 仓库并从最新的 `main` 创建语义化分支（如 `fix/pipe-acl`、`feat/firefox-diagnostics`、`docs/contributing`）。
3. **保持单一主题与最小改动**：每个 PR 尽量聚焦一个问题或一项功能；不混入无关的格式重排或非必要重构。
4. **提交前逐项自检**：
   - 改动 `client/src/` 后已运行 `npm run build:client` 并提交更新后的 `mcp/client.js`；
   - 改动 `client/strings/` 时已同步维护 `zh.json` 与 `en.json` 的键名对称（通过 `ui-copy` 套件）；
   - 改动工具描述或参数 Schema 后已运行 `node test/measure-tool-context.mjs --write` 更新 `docs/tool-context-sizes.json`；
   - 新增运行时文件（`mcp/*.mjs`、`extension/`、`extension-firefox/`、`bin/`、`harness/`）后已加入 `package.json` 的 `files` 白名单；
   - 改动浏览器扩展共享代码后已通过 `npm run check:firefox-extension`；
   - 改动 `scripts/*.cs` 后已运行 `npm run build:native` 并验证 `scripts/native/manifest.json`；
   - 运行受影响测试套件与 `npm run check:pack` 确认通过；
   - 确认未带入本机绝对路径、个人账号/配置或本地工作区日志（`FILE_LOG.md`、`FILE_INDEX.json`、`FILE_HISTORY.jsonl`）。
5. **填写清晰的 PR 说明**：写明改动原因、核心修改点、关联 Issue（用 `Refs #编号`，由维护者核实后关闭），以及你本地实际运行过的测试命令与结果；涉及界面或文档视觉变化时可附对比截图。

### 4. 如何报告 Bug

提交前请先在 [Issues](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues) 搜索是否已有相同问题。确认属于新问题时，按以下步骤提供信息可大幅加快定位：

1. **优先导出脱敏诊断信息**：
   - **DeepSeek Harness Desktop**：在 **设置 → 电脑操控** 运行 **连接体检（Connection Doctor）** 并点击 **复制排障摘要**（或在对话中输入 `/wincu doctor`）；如需完整日志，点击设置页标题右侧 **反馈问题** 导出脱敏诊断 TXT（仅包含环境、最近 30 次调用与最多 200 行插件日志，不含渲染进程控制台输出和输入明文）。
   - **其他 MCP 客户端（独立模式）**：运行 `wcu-install doctor` 或在 `wcu-settings web` 中执行连接体检并复制脱敏摘要。
2. **在 Issue 中写清基本环境与复现路径**：
   - Windows 版本（如 Windows 11 24H2）、Node.js 版本与 `dsh-computer-use-win` 版本号；
   - 使用的客户端（DeepSeek Harness Desktop 版本，或 Antigravity、OpenClaw、Cursor 等客户端名称）；
   - 涉及网页任务时注明浏览器类型、版本与 **Computer Use Win 浏览器连接扩展** 版本（Edge / Chrome / Firefox 142+）；
   - 最小复现步骤、触发的错误码（如 `PIPE_ACCESS_DENIED`、`WCU_ENGINE_BUSY`、`STORAGE_UNTRUSTED`）以及预期行为。
3. **保护隐私与安全漏洞披露**：
   - 公开 Issue 中**不要附带密码、Cookie、API 密钥、私密网页正文或未脱敏截图**。
   - 如发现安全漏洞或权限/沙箱绕过问题，请勿直接公开详细利用方法，请通过 GitHub 仓库的 **Security → Advisories** 私下报告。

详细排查流程与脱敏说明见 [Wiki 反馈问题指南](https://github.com/Yu-tao-Li/dsh-computer-use-win/wiki/%E5%8F%8D%E9%A6%88%E9%97%AE%E9%A2%98%E6%8C%87%E5%8D%97)。

### 5. 代码规范与合并标准

#### 代码与架构规范

- **运行时零依赖**：不向运行时引入第三方 npm 包；开发/测试依赖仅放进 `devDependencies`。
- **多客户端模块懒加载隔离**：`mcp/*.mjs` 禁止静态导入 `harness/install-harness.mjs`（仅 `mcp/settings-web.mjs` 在独立模式下按需动态加载，由 `scripts/check-build.mjs` 强制检查）；安装、启动与展开设置页不得自动扫描或改写其他客户端配置。
- **编码与 Windows 进程约定**：
  - 源码与文档默认 UTF-8；
  - Windows PowerShell 5.1 脚本（`scripts/windows-uia.ps1`、`scripts/windows-takeover.ps1`、`scripts/wsb-desktop.ps1`）须保留 **UTF-8 with BOM**（由 `test/source-encoding.mjs` 强制验证）；
  - 通过 Node 或 PowerShell 派生的后台子进程必须带 `windowsHide: true` / `CREATE_NO_WINDOW`，避免前台闪烁命令行窗口。
- **安全边界与诚实回执**：
  - 所有新操作与跨端数据/文件传递必须经过 `mcp/policy.mjs`（含完全权限下仍生效的 `hardGate`）与 `mcp/camel-taint.mjs`；
  - 不得绕过 `Esc` / 停止信号、只读/禁用状态、隐私幕布、A/B 类门禁或命名管道最小用户权限约束；
  - 发送输入不代表业务动作成功，工具返回状态须依据实际观察与断言如实报告。
- **命名、术语与双语一致**：
  - 产品品牌统一写 **Computer Use Win**（官网 `computeruse.win`），浏览器扩展全称写 **Computer Use Win 浏览器连接扩展** / **Computer Use Win Browser Connector**（Firefox Gecko ID 为 `computer-use-win@computeruse.win`）；
  - 正文写全称 **DeepSeek Harness**，仅在引用 DeepSeek Harness 桌面端字面开关按钮时使用 **CUWin 插件** / **CUWin Plugin**，避免无必要缩写与旧混合大小写拼写；
  - 命令、协议与配置键（`/wincu`、`mcp__wincu__`、`desktopEngine: "wincu"`、`WCU_*`）保持向后兼容；
  - 双语文档保持中文在前、英文在后（除 `README.en.md`），语言平实严谨，不堆砌宣传性套话。

#### PR 合并标准

一个 PR 合并到 `main` 前须满足以下全部条件：

1. **CI 全绿**：当前提交的桌面回归与宿主集成矩阵全部通过，不跳过失败项。
2. **打包与产物校验通过**：`npm run check:pack` 通过，客户端构建产物、原生组件校验值、Firefox 扩展与 `package.json` 白名单均无漂移。
3. **测试覆盖**：新功能与缺陷修复需附带对应的隔离回归测试，并证明修复在无人工干预下稳定通过。
4. **向后兼容**：不破坏既有 26 个 MCP 工具名称、CLI 入口（`wcu-mcp`、`wcu-settings`、`wcu-install`）及已支持宿主版本。
5. **安全与合规**：通过安全边界审查，无本机路径/凭据泄露；新增代码符合 [MIT 协议](LICENSE)，引用外部成果须在 [THIRD_PARTY.md](THIRD_PARTY.md) 规范注明。

维护者准备发版时，按[发布流程](PUBLISH.md)填写[发版核对单](publish/release-checklist.md)，合并后继续记录发布和 Issue 处理结果。

### 6. 如何寻求技术支持

提问前建议先查阅官网文档并执行一次 **连接体检（Connection Doctor）**，常见连接与权限问题大多可直接定位：

| 场景 | 入口 |
|---|---|
| 安装、快速开始与多客户端配置 | [computeruse.win](https://computeruse.win) · [快速开始](https://computeruse.win/zh/start/) · [多端接入向导](https://computeruse.win/zh/integrations/) · [多端配置文档](docs/multi-harness.md#%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87) |
| 常见问题与排障自助 | [Wiki 常见问题](https://github.com/Yu-tao-Li/dsh-computer-use-win/wiki/%E5%B8%B8%E8%A7%81%E9%97%AE%E9%A2%98) · [Wiki 故障排查](https://github.com/Yu-tao-Li/dsh-computer-use-win/wiki/%E6%95%85%E9%9A%9C%E6%8E%92%E6%9F%A5) · [错误码速查](https://github.com/Yu-tao-Li/dsh-computer-use-win/wiki/%E9%94%99%E8%AF%AF%E7%A0%81%E9%80%9F%E6%9F%A5) |
| 使用咨询与环境提问 | [GitHub Discussions — Q&A](https://github.com/Yu-tao-Li/dsh-computer-use-win/discussions/categories/q-a) |
| 功能建议与设计讨论 | [GitHub Discussions — Ideas](https://github.com/Yu-tao-Li/dsh-computer-use-win/discussions/categories/ideas) |
| 用法分享与对比交流 | [GitHub Discussions — Show and tell](https://github.com/Yu-tao-Li/dsh-computer-use-win/discussions/categories/show-and-tell) · [与官方 Computer Use 对比讨论](https://github.com/Yu-tao-Li/dsh-computer-use-win/discussions/175) |
| 确认的 Bug 与回归反馈 | [新建 GitHub Issue](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/new)（附脱敏体检摘要） |

---

## English

Contributions to **Computer Use Win** (npm package: `dsh-computer-use-win`) are welcome. Alongside code changes, reproducible bug reports, testing experimental features, documentation improvements, and answering community questions are equally helpful.

**Contents:** [1 Local development setup](#1-local-development-setup) · [2 Running tests](#2-running-tests) · [3 Submitting a pull request](#3-submitting-a-pull-request) · [4 Reporting bugs](#4-reporting-bugs) · [5 Coding standards and merge criteria](#5-coding-standards-and-merge-criteria) · [6 Getting support](#6-getting-support)

### 1. Local development setup

#### Prerequisites

- **OS:** Windows 10 or Windows 11 (the desktop backend relies on Windows UI Automation and a local desktop session, so most regression tests require Windows)
- **Node.js:** 22 or newer (GitHub Actions CI runs Node.js 24)
- **PowerShell:** Built-in Windows PowerShell 5.1 (CI tests both `powershell.exe` and PowerShell 7 `pwsh.exe`)
- **Git:** For cloning and branch management

#### Clone and install dev dependencies

```powershell
git clone https://github.com/Yu-tao-Li/dsh-computer-use-win.git
cd dsh-computer-use-win
npm ci
```

The package runtime has **zero third-party npm dependencies**. `npm ci` installs development and test dependencies only (such as `@modelcontextprotocol/client`, Electron test runtime helpers, and host contract fixtures). To run Electron settings-UI tests locally, also run:

```powershell
node test/install-electron.mjs
```

#### Repository layout

| Directory / File | Responsibility |
|---|---|
| `mcp/` | Core Node implementation: MCP server (`server.mjs` / `wcu-mcp`), DeepSeek Harness adapter (`dsh-plugin.mjs`), tool catalog (`catalog.mjs`), safety policy (`policy.mjs`, `camel-taint.mjs`), multi-client extension broker (`extension-broker.mjs`), Firefox WebExtension transport (`browser-firefox-extension.mjs`), Connection Doctor (`doctor.mjs`), local Web Settings UI (`settings-web.mjs` / `wcu-settings`), and per-chat engine mutual exclusion (`session-tools.mjs`) |
| `client/` | DeepSeek Harness Settings and conversation UI source (`src/`) plus symmetric Chinese/English locale files (`strings/zh.json`, `strings/en.json`); builds into `mcp/client.js` |
| `extension/`, `extension-firefox/`, `extension-host/` | **Computer Use Win Browser Connector** (Manifest V3) for Chrome / Edge (`extension/`) and Firefox 142+ (`extension-firefox/`, Gecko ID `computer-use-win@computeruse.win`), plus the C# and Node native messaging hosts |
| `bin/`, `harness/` | Opt-in multi-client installer CLI (`wcu-install`) and 22 Windows AI client presets |
| `scripts/` | Windows PowerShell UIA desktop backend, native C# helper sources (`*.cs`) and precompiled DLLs (`scripts/native/`), elevated named-pipe minimal ACE script (`harden-named-pipe.ps1`), VM scripts, and build/package verification scripts |
| `recipes/` | Built-in declarative read-only site recipe manifests |
| `docs/`, `assets/` | Feature guides, `docs/tool-context-sizes.json` tool size baseline, `docs/wiki/` technical docs, and README diagram/button assets |
| `test/` | Isolated regression suites, host integration fixtures, and the CI shard planner (`test/ci-shards.mjs`) |

#### Common build and check commands

| Command | Purpose |
|---|---|
| `npm run build:client` | Build `client/src/` into `mcp/client.js` |
| `npm run check:client` | Verify `mcp/client.js` matches `client/src/` |
| `npm run check:firefox-extension` | Verify Firefox extension shared files, manifest, and static rules |
| `npm run build:native` | Compile C# native helpers and update `scripts/native/` artifacts and manifest |
| `npm run check:build` | Verify generated client bundle, harness catalog parity, and native artifacts |
| `npm run check:pack` | Full package audit: version parity, `package.json` `files` whitelist, tool-context version, Firefox extension audit, and `npm pack --dry-run` |
| `node test/measure-tool-context.mjs --write` | Re-measure tool schema sizes and update `docs/tool-context-sizes.json` |
| `node assets/diagrams/render.mjs` | Re-render `assets/diagrams/` diagrams and store buttons with local Chrome / Edge |

### 2. Running tests

#### Quick checks and targeted suites

During day-to-day development, start with the self-test and the regression suites covering your change:

```powershell
# Basic self-test (health and snapshot check)
npm run selftest

# MCP protocol test and Notepad E2E test
npm run mcp-test
npm run e2e

# List all isolated regression suite names
node test/run-tests.mjs --list

# Run specific suites (comma-separated, fastest feedback)
$env:WCU_TEST_SUITES = 'data-paths,observation-budget,ui-copy'
try { npm test } finally { Remove-Item Env:WCU_TEST_SUITES -ErrorAction SilentlyContinue }
```

#### Sharded or full regression run

```powershell
# Run one CI shard (1/8 through 8/8)
$env:WCU_TEST_SHARD = '1/8'
try { npm test } finally { Remove-Item Env:WCU_TEST_SHARD -ErrorAction SilentlyContinue }

# Run all isolated regression suites (no real input, never touches your profile)
npm test
```

Testing notes:

- `npm test` runs each suite in an isolated process and temporary directory (override the root via `WCU_TEST_OUTPUT`) without modifying your personal profile.
- Suites requiring a live window open and close only their own fixture windows. Avoid touching the mouse or keyboard while tests run so focus assertions stay clean.
- Extra checks executed on specific CI shards (run locally when modifying related areas):
  - `npm run check:pack` (package whitelist, generated client/native artifacts, and version alignment)
  - `node test/browser-bidi.mjs --live` (live headless Firefox WebDriver BiDi verification)
  - `node test/input-hold-live.mjs` (the only check that sends real input; run standalone)
  - `$env:WCU_SETTINGS_TEST_API = 'legacy'; node test/client-settings-contract.mjs` (legacy settings transport compatibility)

#### CI matrix

Every push to `main` and every pull request runs two groups of checks on `windows-latest`. The matrix determines the job count (see [.github/workflows/ci.yml](.github/workflows/ci.yml)):

- **16 desktop regression shards:** Shards `1/8`–`8/8` on both `powershell.exe` (Windows PowerShell 5.1) and `pwsh.exe` (PowerShell 7), plus `check:pack`, live Firefox BiDi, live input hold, and legacy settings transport checks;
- **Host integration:** Real DeepSeek Harness fixtures for each version in the `host-integration` matrix testing compatibility metadata, MCP bridge approvals, settings matrices, conversation replay, and per-chat engine switching.

When adding tests or changing the matrix, use median durations from recent successful runs to balance job finish times. Separate queue time, cold installs and cache hits. Adjust [desktop shard weights](test/ci-shards.mjs) or host groups as needed, preserving [each version’s checks](.github/actions/test-host/action.yml). Compare coverage, the slowest job and total elapsed time in the PR.

### 3. Submitting a pull request

1. **Discuss large changes first:** Before changing architecture, adding MCP tools, or altering permission boundaries or extension protocols, open an [issue](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/new) or [Ideas discussion](https://github.com/Yu-tao-Li/dsh-computer-use-win/discussions/categories/ideas) to align on design.
2. **Branch from latest `main`:** Fork the repository and create a focused branch from `main` (for example `fix/pipe-acl`, `feat/firefox-diagnostics`, or `docs/contributing`).
3. **Keep PRs scoped:** Address one bug or feature per PR; avoid mixing unrelated formatting or refactoring.
4. **Pre-submission checklist:**
   - If you edited `client/src/`, run `npm run build:client` and commit the updated `mcp/client.js`;
   - If you edited `client/strings/`, keep `zh.json` and `en.json` strictly symmetric (verified by `ui-copy`);
   - If you changed tool descriptions or schemas, run `node test/measure-tool-context.mjs --write` to update `docs/tool-context-sizes.json`;
   - If you added runtime files (`mcp/*.mjs`, `extension/`, `extension-firefox/`, `bin/`, `harness/`), register them in `package.json` `"files"`;
   - If you edited shared browser extension files, run `npm run check:firefox-extension`;
   - If you edited `scripts/*.cs`, run `npm run build:native` and verify `scripts/native/manifest.json`;
   - Run the affected test suites and `npm run check:pack`;
   - Confirm no local absolute paths, personal profiles, credentials, or workspace log files (`FILE_LOG.md`, `FILE_INDEX.json`, `FILE_HISTORY.jsonl`) are staged.
5. **Write a clear PR description:** State what changed, why, related issue numbers (use `Refs #123` so maintainers can verify the fix before closing), and the exact commands and outcomes you verified locally. Include before/after screenshots for UI or visual doc changes.

### 4. Reporting bugs

Search existing [Issues](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues) first to avoid duplicates. When filing a new report:

1. **Collect redacted diagnostics first:**
   - **DeepSeek Harness Desktop:** Open **Settings → Computer Use**, run **Connection Doctor**, and click **Copy summary** (or run `/wincu doctor` in chat). For full logs, click **Report a problem** in the settings header to export a redacted TXT file (environment, last 30 tool calls, and up to 200 plugin log lines—no renderer console output or typed plaintext).
   - **Standalone MCP clients:** Run `wcu-install doctor` or run Connection Doctor inside `wcu-settings web` and copy the redacted summary.
2. **Include reproduction details:**
   - Windows version (for example Windows 11 24H2), Node.js version, and `dsh-computer-use-win` version;
   - AI client name and version (DeepSeek Harness Desktop or standalone client such as Antigravity, OpenClaw, or Cursor);
   - For browser issues: browser name/version and **Computer Use Win Browser Connector** version (Edge, Chrome, or Firefox 142+);
   - Minimal reproduction steps, exact error code (such as `PIPE_ACCESS_DENIED`, `WCU_ENGINE_BUSY`, or `STORAGE_UNTRUSTED`), and expected behavior.
3. **Privacy and security disclosures:**
   - **Never post passwords, cookies, tokens, private page contents, or unredacted screenshots** in public issues.
   - For security vulnerabilities or permission/sandbox bypasses, do not publish exploit details in a public issue—report them privately via GitHub **Security → Advisories**.

See the [Wiki Reporting Issues guide](https://github.com/Yu-tao-Li/dsh-computer-use-win/wiki/Reporting-Issues) for the full checklist.

### 5. Coding standards and merge criteria

#### Coding and architecture standards

- **Zero runtime dependencies:** Do not add third-party packages to runtime code; keep test tooling in `devDependencies` only.
- **Lazy-load isolation for multi-client tooling:** No `mcp/*.mjs` module may statically import `harness/install-harness.mjs` (only `mcp/settings-web.mjs` loads it dynamically in standalone mode, enforced by `scripts/check-build.mjs`). Installing, starting, or opening Settings must never auto-scan or modify other clients' configs.
- **File encoding and Windows process rules:**
  - Source files and docs default to UTF-8;
  - Windows PowerShell 5.1 scripts (`scripts/windows-uia.ps1`, `scripts/windows-takeover.ps1`, `scripts/wsb-desktop.ps1`) must keep a **UTF-8 BOM** (enforced by `test/source-encoding.mjs`);
  - Background child processes spawned via Node or PowerShell must set `windowsHide: true` / `CREATE_NO_WINDOW` to avoid flashing console windows.
- **Safety boundaries and honest reporting:**
  - All new actions and cross-lane file/snippet transfers must pass through `mcp/policy.mjs` (including `hardGate` rules active under Full Access) and `mcp/camel-taint.mjs`;
  - Never bypass `Esc` / stop signals, read-only or disabled states, Privacy Curtain, Class A/B risk gates, or least-privilege user-only named-pipe ACLs;
  - Sending input is not completion—tool results must reflect verified observations and assertions.
- **Naming, terminology, and bilingual parity:**
  - Use **Computer Use Win** (`computeruse.win`) as the product brand and **Computer Use Win Browser Connector** / **Computer Use Win 浏览器连接扩展** for the browser extension (Firefox Gecko ID: `computer-use-win@computeruse.win`);
  - Write **DeepSeek Harness** in full in prose; reserve **CUWin Plugin** / **CUWin 插件** strictly for the literal DeepSeek Harness Desktop UI toggle, and avoid unnecessary abbreviations or legacy mixed-case spellings;
  - Keep CLI commands, protocol names, and config keys (`/wincu`, `mcp__wincu__`, `desktopEngine: "wincu"`, `WCU_*`) backward-compatible;
  - Maintain bilingual documentation with Chinese first and English second (except `README.en.md`) in concise, factual engineering prose.

#### Merge criteria

Before a PR is merged into `main`, it must satisfy all of the following:

1. **All CI checks green:** Every desktop regression shard and host integration job must pass on the latest revision.
2. **Clean package verification:** `npm run check:pack` passes with zero drift across client builds, native helper checksums, Firefox extension checks, and the `package.json` whitelist.
3. **Test coverage:** New behavior and bug fixes include isolated regression tests verifying the fix reliably.
4. **Backward compatibility:** Existing 26 MCP tool names, CLI entry points (`wcu-mcp`, `wcu-settings`, `wcu-install`), and supported host versions remain compatible.
5. **Security and licensing:** Safety boundaries are preserved with zero local-path or credential leaks; contributions conform to the [MIT License](LICENSE) and credit third-party material in [THIRD_PARTY.md](THIRD_PARTY.md).

Maintainers follow the [release procedure](PUBLISH.md) and use the [release checklist](publish/release-checklist.md) to track publication and issue follow-up after merging.

### 6. Getting support

Before opening a thread, check the documentation and run **Connection Doctor** (`/wincu doctor`)—most connection and permission issues are diagnosed immediately:

| Need | Where to go |
|---|---|
| Installation, quick start, and multi-client setup | [computeruse.win](https://computeruse.win/) · [Quick Start](https://computeruse.win/start/) · [Integrations](https://computeruse.win/integrations/) · [Multi-Harness Guide](docs/multi-harness.md#english) |
| Self-service troubleshooting | [Wiki FAQ](https://github.com/Yu-tao-Li/dsh-computer-use-win/wiki/FAQ) · [Wiki Troubleshooting](https://github.com/Yu-tao-Li/dsh-computer-use-win/wiki/Troubleshooting) · [Error Codes](https://github.com/Yu-tao-Li/dsh-computer-use-win/wiki/Error-Codes) |
| Usage questions and setup help | [GitHub Discussions — Q&A](https://github.com/Yu-tao-Li/dsh-computer-use-win/discussions/categories/q-a) |
| Feature requests and design ideas | [GitHub Discussions — Ideas](https://github.com/Yu-tao-Li/dsh-computer-use-win/discussions/categories/ideas) |
| Workflows and comparisons | [GitHub Discussions — Show and tell](https://github.com/Yu-tao-Li/dsh-computer-use-win/discussions/categories/show-and-tell) · [Comparison with built-in Computer Use](https://github.com/Yu-tao-Li/dsh-computer-use-win/discussions/175) |
| Confirmed bugs and regressions | [Open a GitHub Issue](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/new) (with redacted diagnostics) |
