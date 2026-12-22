# 多 Harness 接入教程与一键配置提示词 / Multi-Harness Setup Guide & AI Prompts

**语言 / Language:** [简体中文](#简体中文) · [English](#english) · [返回 README](../README.md)

---

## 简体中文

除原生支持 **DeepSeek Harness（DSH）** 外，单一 npm 包 `dsh-computer-use-win`（`v0.7.0+`）同时提供标准本地 `stdio` MCP 服务端（`wcu-mcp`）、独立设置恢复工具（`wcu-settings`）以及按需执行的 22 端精选配置命令（`wcu-install`）。你可以在 **Antigravity、OpenClaw、Cursor、WorkBuddy、OpenCode、Hermes Agent、Gemini CLI、VS Code、TRAE、Qoder、ZCode、Kimi Code、AutoClaw、LobsterAI** 等任意支持本地 `stdio` MCP 的桌面/CLI 客户端中获得完整的 Windows 桌面 + 浏览器操控能力。

> **设计原则（单包随行、默认不运行、数据隔离、原地升级）**
> - **默认不加载、不改动其他软件**：`wcu-install` 与 Antigravity 模板随 `dsh-computer-use-win` 一并分发，但在安装、启动 DSH、启动 `wcu-mcp`、打开设置页或展开多端引导卡时**不自动加载、不联网、不扫描也不修改任何外部客户端配置**；仅当你显式执行 `wcu-install`（或独立模式下显式 `wcu-settings web --harness antigravity`）时才按需运行。
> - **单一 npm 包**：在独立 Node 22+ 终端执行一次 `npm install -g dsh-computer-use-win` 即可同时获得 `wcu-mcp`、`wcu-settings` 与 `wcu-install`，无跨包版本错配。
> - **按客户端严格隔离数据**：每个客户端通过 `WCU_HARNESS_ID=<id>` 拥有独立目录 `%LOCALAPPDATA%\win-computer-use\harnesses\<id>`，经验、工作流、独立设置与 DSH（`~/.dsh/dsh-computer-use-win`）互不串扰；同时共享由 DSH 插件在当前 Windows 账户下注册的浏览器扩展原生消息宿主（纯独立 MCP 与 `wcu-install` 不自动注册原生消息宿主），配对不互相覆盖。
> - **全局安装、原地升级**：推荐全局执行 `npm install -g dsh-computer-use-win`，`wcu-install` 默认拦截临时 `_npx` 缓存路径与 DSH 内部 pnpm profile；升级时只需 `npm install -g dsh-computer-use-win@latest` 并重启客户端，已接入客户端**无需重新改配置**。

---

### 一、DSH 设置页按需引导与一键复制提示词

在 DSH Desktop 打开 **设置 → 电脑操控 → 配置其他 AI 客户端**（标注 `内置 22 款 · MCP 通用`，加载与展开均不联网、不扫描、不写盘；底层基于标准 `wcu-mcp` 服务，除内置 22 款外任意支持 MCP 的客户端均可按需接入）：
1. 在高频快捷选项（Antigravity、OpenClaw、Cursor、WorkBuddy、TRAE、Qoder）中选择，或点击 **更多** 打开按 A–Z 排序的可搜索客户端选择器选择全部 22 款内置配置（`#230`），查看单包安装命令与 `--dry-run` 预览命令。
2. 复制命令在独立 Node 22+ 终端按需执行，或点击 **「复制给 DSH 的配置提示词」** 发给 DSH 对话协助完成。

#### 1.1 发给 DeepSeek Harness（DSH）的引导提示词（让 DSH 帮你给其他客户端配好）

```text
请先确认我要配置的客户端是 <填写客户端名称，如 Antigravity / Cursor / OpenClaw / WorkBuddy / OpenCode / Hermes Agent / Gemini CLI>，核对本机 Node 22+ 与全局安装的 dsh-computer-use-win 版本（单包已自带 wcu-mcp、wcu-settings、wcu-install）。如尚未全局安装，先列出安装命令（npm install -g dsh-computer-use-win）等我确认。只为 <客户端ID> 做 dry-run（wcu-install install <客户端ID> --dry-run --json），仅展示脱敏后的目标文件路径和将改动的键，不展示密钥。仅片段模式请给导入步骤，安全合并模式等我确认后再写入。如需全面体检，须先说明 wcu-install doctor 会只读检查本机全部 22 款客户端目录是否存在，经我确认后再运行，并分别说明配置与真实连接的验证结果。不要自动批准权限、恢复已停止实例或改动其他客户端。
```

#### 1.2 直接发给目标客户端本身（如 Antigravity / Cursor / OpenClaw / OpenCode / Gemini CLI / Hermes Agent）的引导提示词

```text
请帮我在当前 Windows 电脑上为本客户端接入 `dsh-computer-use-win`（Windows 桌面与浏览器自动化 MCP）：
1. 检查 `node -v`（需 >= 22），确认已全局安装 `dsh-computer-use-win`（单一 npm 包已自带 `wcu-mcp`、`wcu-settings`、`wcu-install`；缺少时先列出 `npm install -g dsh-computer-use-win` 等我确认，避免写入临时 `_npx` 路径）。
2. 运行 `wcu-install install <本客户端ID> --dry-run --json` 预览脱敏后的目标文件路径和将改动的键（不展示密钥）；若为 `safe_auto_write` 请等我确认后再执行 `wcu-install install <本客户端ID>`；若为 `snippet_only`，请输出精确配置片段并指导我粘贴/导入。
3. 可选：如我确认需要全面体检，再运行 `wcu-install doctor`（会只读检查本机全部 22 款客户端目录是否存在）核对节点、包版本与 4 个原生 helper DLL，并分别说明配置状态与重启后的真实连接验证结果。不要自动批准权限、恢复已停止实例或改动其他客户端。
```

---

### 二、快速命令行接入（4 步）

环境要求：Windows 10/11 + Node.js 22+。

```powershell
# 1. 全局安装单一 npm 包（同时提供 wcu-mcp、wcu-settings、wcu-install）
npm install -g dsh-computer-use-win

# 2. 查看 22 个精选客户端配置项与本机已装探测结果
wcu-install list
wcu-install detect

# 3. 预览（零写盘，含目标路径与变更键）并写入或生成精确片段
wcu-install install antigravity --dry-run --json # 15 端只读片段 snippet_only 示例
wcu-install install cursor --dry-run --json      # 7 端安全 JSON 合并预览示例
wcu-install install cursor
wcu-install install workbuddy

# 4. 体检核验（脱敏输出，不泄露任何 API Key）
wcu-install doctor
```

---

### 三、22 款精选 Harness 完整适配矩阵

> 能力标注完全诚实：`safe_auto_write` 仅对 **7 款**单结构稳定纯 JSON 配置启用（受 `#167` OS 内核独占锁、严格 UTF-8、无损数字、BOM/CRLF/缩进保留、同步目录外私有备份与清单哈希认领保护，遇注释/超大整数/次正规浮点/非法 UTF-8 自动退回 `snippet_only`）；其余 **15 款**（TOML / YAML / JSONC / 多版本多形态产品）只输出精确配置片段，绝不做有损改写。

| 客户端 ID | 名称 | 接入模式 | 默认路径 / 导入位置说明 | 实机验证状态 |
|---|---|---|---|---|
| `antigravity` | **Antigravity** | `snippet_only`（JSON） | `~/.gemini/config/mcp_config.json`（`mcpServers`，旧版为 `~/.gemini/antigravity/mcp_config.json`） | 结构与文档核对已验 |
| `openclaw` | OpenClaw | `snippet_only`（JSON） | `~/.openclaw/openclaw.json`（`mcp.servers`） | 结构与文档核对已验 |
| `cursor` | Cursor | **安全 JSON 合并** | `~/.cursor/mcp.json`（`mcpServers`） | 合并/并发/Hyper-V 单测已验 |
| `workbuddy` | WorkBuddy / CodeBuddy | `snippet_only`（JSON） | 客户端「设置 → MCP / 连接器」或 `~/.workbuddy/mcp.json` / `~/.codebuddy/.mcp.json`（带显式 `type: "stdio"`） | 结构与文档核对已验 |
| `opencode` | OpenCode | `snippet_only`（JSONC） | `~/.config/opencode/opencode.json`（`mcp` 命令数组） | **已实机二进制实连通过** |
| `hermes` | Hermes Agent | `snippet_only`（YAML） | `~/.hermes/config.yaml`（`mcp_servers:`） | **已实机二进制实连通过（26 tools）** |
| `gemini-cli` | Gemini CLI | **安全 JSON 合并** | `~/.gemini/settings.json`（`mcpServers`） | **已实机二进制实连通过** |
| `vscode` | VS Code | **安全 JSON 合并** | `%APPDATA%\Code\User\mcp.json`（原生 `servers` + `type: "stdio"`） | 片段与合并单测已验 |
| `trae` | TRAE（国际版 / CN） | `snippet_only`（JSON） | IDE「设置 → MCP → 手动创建 / Raw Config」或 `%APPDATA%\Trae( CN)\User\mcp.json` | 结构与文档核对已验 |
| `qoder` | Qoder | `snippet_only`（JSON） | Qoder CLI 用户级 `~/.qoder/settings.json`（IDE 按产品设置页粘贴） | 结构与文档核对已验 |
| `zcode` | ZCode | `snippet_only`（JSON） | 客户端「设置 → MCP 服务器 → JSON 导入」；原生 `~/.zcode/cli/config.json` 使用 `mcp.servers`，勿直接覆盖原生文件 | 结构与文档核对已验 |
| `kimi-code` | Kimi Code CLI | `snippet_only`（JSON） | `~/.kimi/mcp.json` / `~/.kimi-code/mcp.json` / `kimi --mcp-config-file` / `/mcp-config` | 结构与文档核对已验 |
| `autoclaw` | AutoClaw | `snippet_only`（JSON） | `~/.openclaw/openclaw.json`（沿用 OpenClaw `mcp.servers`） | 结构与文档核对已验 |
| `lobsterai` | LobsterAI（有道龙虾） | `snippet_only`（JSON） | 客户端「设置 → MCP」粘贴标准 `mcpServers` JSON | 结构与文档核对已验 |
| `windsurf` | Windsurf | **安全 JSON 合并** | `~/.codeium/windsurf/mcp_config.json` | 片段与合并单测已验 |
| `cline` | Cline | **安全 JSON 合并** | `%APPDATA%\Code\User\globalStorage\saoudrizwan.claude-dev\settings\cline_mcp_settings.json` | 片段与合并单测已验 |
| `kilocode` | Kilo Code | `snippet_only`（JSONC） | `~/.config/kilo/kilo.jsonc`（`mcp` 命令数组） | 结构与文档核对已验 |
| `goose` | Goose | `snippet_only`（YAML） | `%APPDATA%\Block\goose\config\config.yaml`（`extensions:`） | 结构与文档核对已验 |
| `copilot` | GitHub Copilot | `snippet_only`（JSON） | Copilot CLI `~/.copilot/mcp-config.json`（VS Code 内请用 `vscode`） | 结构与文档核对已验 |
| `codex` | OpenAI Codex | `snippet_only`（TOML）+ `--use-cli` | `~/.codex/config.toml`（`mcp_servers`）或 `wcu-install install codex --use-cli` | **已实机二进制解析与 `--use-cli` 通过** |
| `claude-code` | Claude Code | **安全 JSON 合并** + `--use-cli` | `~/.claude.json`（`mcpServers`） | 片段与合并单测已验 |
| `claude-desktop` | Claude Desktop | **安全 JSON 合并** | `%APPDATA%\Claude\claude_desktop_config.json` | 片段与合并单测已验 |

#### 其他国产办公客户端与通用本地 `stdio` MCP 接入边界
- **千问办公（QwenWork）/ 豆包工作（Doubao Work）及任意未列出的 `stdio` 客户端**：无公开稳定磁盘配置文件路径，因此不编造文件。只要客户端界面开放「自定义本地命令 / `stdio` MCP」，填写：
  - **Command**：你的 `node.exe` 绝对路径（例如 `C:\Program Files\nodejs\node.exe`）
  - **Args**：全局安装后的 `.../node_modules/dsh-computer-use-win/mcp/server.mjs`（可先运行 `npm root -g` 查看前缀）
  - **Env**：`WCU_HARNESS_ID=qwen-work` 或 `WCU_HARNESS_ID=doubao-work`（或任意匹配 `^[a-z][a-z0-9-]{0,31}$` 的名称，自动完成目录隔离与浮窗品牌识别）
- **百度搭子（DuMate）等仅开放远程 SSE URL 连接器的客户端**：当前无法直接拉起本地 `stdio` 子进程。出于安全底线，本插件不默认暴露未鉴权的本机 HTTP/SSE 远控端点，暂不支持直连。

---

### 四、独立模式可视化浮窗、按实例停止与设置面板（`wcu-settings`）

非 DSH 客户端运行时，插件自动复用内置 Windows 原生浮窗与按实例急停机制（[#179](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/179)）：
- **安全展示**：浮窗仅展示白名单动作文案与活跃调用计数，绝不显示原始工具参数、窗口标题、URL 或模型思考。
- **按实例隔离急停**：点浮窗**「停止本实例」**或按 `Pause` 键，仅停止当前这一路 MCP 实例并取消其在途调用，不影响同机其他客户端（物理 `Esc` 仍保持全局急停；末次前台操作结束立即解除 `Esc` 拦截，浮窗独立停留 6 秒）。
- **人工恢复（绝不静默恢复）**：被停止的独立实例报错中会给出精确命令（带 `--harness` 与 `--pid`），由用户本人在终端或设置页确认后恢复：

```powershell
# 查看 / 修改指定客户端的独立设置（热更新项即时生效，重启项提示重启 MCP）
wcu-settings get --harness cursor
wcu-settings set progressOverlayOpacity 85 --harness cursor
wcu-settings set toolPreset lite --harness cursor
wcu-settings reset --harness cursor

# 仅恢复指定 PID 的已停止实例（或显式 --all 恢复当前命名空间全部已停止实例）
wcu-settings resume --harness cursor --pid <PID>
wcu-settings resume --harness cursor --all

# 按需启动短时本机加固 Web 设置页（127.0.0.1 一次性配对码，仅提交修改项，空闲自动退出）
wcu-settings web --harness cursor
```

---

### 五、检查更新、原地升级与安全卸载

```powershell
# 按需只读检查 npm 最新版本（官方源不可达时自动切换国内镜像，绝不后台静默联网）
wcu-install check-update
wcu-settings check-update

# 全局原地升级单一 npm 包：重启各 MCP 客户端即可用新版，22 端已配配置全部零重配
npm install -g dsh-computer-use-win@latest

# 若用国内镜像升级（check-update 会自动给出对应镜像命令）：
# npm install -g dsh-computer-use-win@latest --registry=https://mirrors.cloud.tencent.com/npm

# 安全卸载某个客户端条目（仅移除清单登记且未被手改的条目，自动备份，不影响其他 MCP 服务）
wcu-install uninstall cursor --dry-run
wcu-install uninstall cursor
```

---

## English

In addition to first-class **DeepSeek Harness (DSH)** integration, the single `dsh-computer-use-win` (`v0.7.0+`) npm package provides the local `stdio` MCP server (`wcu-mcp`), standalone settings/resume utility (`wcu-settings`), and the opt-in 22-client setup CLI (`wcu-install`). Together they bring full Windows desktop + browser automation to **Antigravity, OpenClaw, Cursor, WorkBuddy, OpenCode, Hermes Agent, Gemini CLI, VS Code, TRAE, Qoder, ZCode, Kimi Code, AutoClaw, LobsterAI**, and any local `stdio` MCP client.

> **Core Guarantees (Single Package, Strictly Dormant by Default, Isolated State, In-Place Upgrades)**
> - **Never runs automatically**: `wcu-install` and its Antigravity templates ship in `dsh-computer-use-win`, but installing the package, starting DSH, starting `wcu-mcp`, opening Settings, or expanding the multi-client guide card **never imports `harness/install-harness.mjs`, never makes network calls, never probes other apps, and never modifies external client configs**. It runs only when you explicitly invoke `wcu-install` (or standalone `wcu-settings web --harness antigravity`).
> - **Single npm package**: Run `npm install -g dsh-computer-use-win` once in a Node 22+ terminal to get `wcu-mcp`, `wcu-settings`, and `wcu-install` together with zero cross-package version drift.
> - **Strict per-harness isolation**: Each client stores experience, recipes, and standalone settings under `%LOCALAPPDATA%\win-computer-use\harnesses\<WCU_HARNESS_ID>`, completely isolated from DSH (`~/.dsh/dsh-computer-use-win`), while sharing the per-user browser extension Native Messaging Host registered by the DSH plugin (pure standalone MCP and `wcu-install` do not auto-register the Native Messaging Host).
> - **Upgrade once, apply everywhere**: Install globally (`npm install -g dsh-computer-use-win`)—volatile `_npx` cache paths and DSH internal pnpm profiles are refused by default. Future `npm install -g dsh-computer-use-win@latest` upgrades all configured clients in place after restart.

---

### 1. Read-Only Guide in DSH Settings & Copy-Paste Setup Prompts

In DSH Desktop, open **Settings → Computer Use → Configure other AI clients** (`22 presets · Any MCP`, zero network or disk activity on mount or expand; built on standard `wcu-mcp` so any MCP-compatible client can connect):
- Pick from the quick picks (Antigravity, OpenClaw, Cursor, WorkBuddy, TRAE, Qoder) or click **More** to open the searchable A–Z client picker across all 22 presets (`#230`) to view the single-package install and `--dry-run` commands, or click **Copy setup prompt for DSH** to let DSH walk you through setup step by step.

#### 1.1 Ask DSH to Configure Another Harness for You

```text
First confirm the client I want to configure is <Client Name, e.g. Antigravity / Cursor / OpenClaw / WorkBuddy / OpenCode / Hermes Agent / Gemini CLI>, and check local Node 22+ and the globally installed dsh-computer-use-win version (single package providing wcu-mcp, wcu-settings, and wcu-install). If not installed globally yet, list the command (npm install -g dsh-computer-use-win) and wait for my confirmation. Run a dry-run for <client-id> only (wcu-install install <client-id> --dry-run --json), showing only the redacted target file path and changed keys without printing secrets. For snippet-only clients give import steps; for safe-merge clients wait for my confirmation before writing. Running wcu-install doctor is optional—note first that it checks directory existence across all 22 supported clients, run it only if I confirm, and report configuration status separately from live connection verification. Do not auto-approve permissions, resume stopped instances, or modify any other client.
```

#### 1.2 Ask Your Target Harness Directly (Antigravity / Cursor / OpenClaw / OpenCode / Gemini CLI / Hermes Agent)

```text
Please connect `dsh-computer-use-win` (Windows desktop & browser automation MCP) to this client on Windows:
1. Verify Node.js >= 22 and check whether `dsh-computer-use-win` is installed globally (single package providing `wcu-mcp`, `wcu-settings`, and `wcu-install`; if missing, show `npm install -g dsh-computer-use-win` and wait for my confirmation; avoid volatile `_npx` cache paths).
2. Preview with `wcu-install install <this-client-id> --dry-run --json` (showing only the redacted target file path and changed keys, no secrets). If `safe_auto_write`, wait for my confirmation before writing; if `snippet_only`, print the exact snippet and guide me to paste/import it.
3. Optional: only after explaining that `wcu-install doctor` checks directory existence across all 22 supported clients and getting my confirmation, run `wcu-install doctor`, and report configuration status separately from live connection verification after restarting. Do not auto-approve permissions, resume stopped instances, or modify any other client.
```

---

### 2. Quick CLI Setup (4 Steps)

Requires Windows 10/11 + Node.js 22+:

```powershell
# 1. Install the single npm package globally (provides wcu-mcp, wcu-settings, and wcu-install)
npm install -g dsh-computer-use-win

# 2. List all 22 curated config targets and detect installed clients
wcu-install list
wcu-install detect

# 3. Preview (zero disk writes, showing target path & changed keys) and install or generate snippet
wcu-install install antigravity --dry-run --json # One of 15 snippet_only targets
wcu-install install cursor --dry-run --json      # One of 7 safe JSON merge targets
wcu-install install cursor
wcu-install install hermes                       # YAML snippet_only target

# 4. Redacted health check
wcu-install doctor
```

---

### 3. Honest 22-Harness Capability Breakdown

- **15 honest `snippet_only` targets** (starting with **Antigravity**):
  - **Featured & schema-verified (12)**: `antigravity` (`~/.gemini/config/mcp_config.json`, legacy `~/.gemini/antigravity/mcp_config.json`), `openclaw` (`mcp.servers`), `workbuddy` (incl. CodeBuddy with explicit `type: "stdio"`), `trae` (International & CN), `qoder` (CLI `~/.qoder/settings.json` vs IDE), `zcode` (import `mcpServers` via Settings > MCP Servers > JSON; native `~/.zcode/cli/config.json` uses `mcp.servers`), `kimi-code`, `autoclaw` (`mcp.servers`), `lobsterai`, `kilocode` (`kilo.jsonc`), `goose` (YAML), `copilot` (CLI vs VS Code).
  - **Live binary verified (3)**: `opencode` (JSONC `mcp` array), `hermes` (YAML `mcp_servers:`, 26 tools discovered via `hermes mcp test`), `codex` (TOML + optional `--use-cli`).
- **7 `safe_auto_write` stable single-schema JSON targets**: `cursor`, `gemini-cli` *(live binary verified)*, `vscode` (native `servers` with `type: "stdio"`), `windsurf`, `cline`, `claude-code`, `claude-desktop`.
  - Serialized by the `#167` OS-kernel exclusive IPC mutex; enforces strict UTF-8 and lossless number checks (rejects unsafe integers and subnormal floats `< 2^-1022`), preserves BOM/CRLF/indentation, stores private backups outside synced directories, refuses duplicate keys/comments/symlinks/multi-hardlinks/untracked same-name entries and user-edited entries unless `--force`, tracks installs via manifest for safe uninstall, and never writes `autoApprove`, hooks, or `SKILL.md`.
- **GUI-configured & SSE-only agents**:
  - Clients with UI-configured local `stdio` commands (e.g., QwenWork / Doubao Work when local `stdio` connectors are available) can invoke `node.exe` + `<global-npm-root>/dsh-computer-use-win/mcp/server.mjs` with `WCU_HARNESS_ID=qwen-work` or `doubao-work`.
  - Clients that only accept remote SSE URLs (e.g., Baidu DuMate) cannot launch local `stdio` servers directly—by design, this package does not expose an unauthenticated local HTTP/SSE control plane.

---

### 4. Standalone Visual Overlay, Per-Instance Stop & Settings (`wcu-settings`)

```powershell
# Inspect / update standalone runtime settings (hot vs restart clearly separated)
wcu-settings get --harness cursor
wcu-settings set toolPreset lite --harness cursor
wcu-settings reset --harness cursor

# Explicitly resume a stopped standalone PID (or explicit --all for that namespace)
wcu-settings resume --harness cursor --pid <PID>
wcu-settings resume --harness cursor --all

# Check for updates (official npm with mirror failover; strictly opt-in)
wcu-install check-update
wcu-settings check-update

# Optional short-lived hardened localhost Web UI (127.0.0.1 one-time pairing, diff-only saves, idle exit)
wcu-settings web --harness cursor

# Upgrade the global package in place (all configured clients pick up the new version after restart)
npm install -g dsh-computer-use-win@latest
```
