# 多 Harness 接入教程与一键配置提示词 / Multi-Harness Setup Guide & AI Prompts

**语言 / Language:** [简体中文](#简体中文) · [English](#english) · [返回 README](../README.md)

---

## 简体中文

除原生支持 **DeepSeek Harness（DSH）** 外，`dsh-computer-use-win`（`v0.7.0+`）主包提供标准本地 `stdio` MCP 服务端（`wcu-mcp`）与独立设置恢复工具（`wcu-settings`），并将 22 端精选配置工具（`wcu-install`）物理拆分为**独立可选包 `dsh-computer-use-win-harnesses`**（默认不随 DSH 插件安装）。你可以在 **Antigravity、OpenClaw、Cursor、WorkBuddy、OpenCode、Hermes Agent、Gemini CLI、VS Code、TRAE、Qoder、ZCode、Kimi Code、AutoClaw、LobsterAI** 等任意支持本地 `stdio` MCP 的桌面/CLI 客户端中获得完整的 Windows 桌面 + 浏览器操控能力。

> **设计原则（默认零耦合、不越权、不串数据、原地可升级）**
> - **默认安装零附带、零改动其他软件**：在 DSH 中安装 `dsh-computer-use-win` 时**不包含** `wcu-install` 及任何其他客户端适配脚本，也**绝不**自动读写或探测任何外部客户端。如需配置其他客户端，可在 DSH **设置 → 电脑操控 → 高级 → 在其他 AI 客户端中使用**（默认折叠）按需下载 SHA-256 校验后的离线 `.tgz` 工具包或复制提示词，也可以在独立 Node 22+ 终端手动安装可选包 `dsh-computer-use-win-harnesses`。
> - **同 prefix 双包清晰分工**：`dsh-computer-use-win`（主运行时，`wcu-mcp` + `wcu-settings`）与可选 `dsh-computer-use-win-harnesses`（配置工具，`wcu-install`）安装在同一全局 npm prefix 下；配好后即使卸载 `dsh-computer-use-win-harnesses`，已有客户端配置、`wcu-mcp` 与 `wcu-settings` 仍完全正常工作。
> - **按客户端严格隔离数据**：每个客户端通过 `WCU_HARNESS_ID=<id>` 拥有独立目录 `%LOCALAPPDATA%\win-computer-use\harnesses\<id>`，经验、工作流、独立设置与 DSH（`~/.dsh/dsh-computer-use-win`）零串扰；同时共享每用户浏览器扩展注册根，配对不互相覆盖。
> - **全局安装、原地升级**：推荐在同一全局 prefix 执行 `npm install -g dsh-computer-use-win dsh-computer-use-win-harnesses`，`wcu-install` 默认拦截临时 `_npx` 缓存路径与 DSH 内部 pnpm profile；未来只需 `npm install -g dsh-computer-use-win@latest` 并重启客户端，所有已接入客户端**无需重新改配置**。

---

### 一、DSH 设置页按需下载与一键复制提示词

在 DSH Desktop 打开 **设置 → 电脑操控 → 高级 → 在其他 AI 客户端中使用**（默认折叠，展开前零联网、零落盘）：
1. 选择目标客户端（22 项精选列表），点击 **「下载适配工具包」** 会按固定版本下载并校验 `dsh-computer-use-win-harnesses` 的 `.tgz` 到 `%LOCALAPPDATA%\win-computer-use\harness-kit\<version>\`（仅缓存与 SHA-256 校验，绝不自动解压、执行或修改外部客户端；无网络/非本机环境自动降级为 GitHub Release 同摘要 `.tgz` 手动指引）。
2. 复制页面给出的 PowerShell 命令在独立 Node 22+ 终端完成全局安装与 `--dry-run` 预览，或者直接点击 **「复制给 DSH 的配置提示词」** 发给 DSH 对话协助完成。

#### 1.1 发给 DeepSeek Harness（DSH）的引导提示词（让 DSH 帮你给其他客户端配好）

```text
请先确认我要配置的客户端是 <填写客户端名称，如 Antigravity / Cursor / OpenClaw / WorkBuddy / OpenCode / Hermes Agent / Gemini CLI>，核对本机 Node 22+、全局运行时（dsh-computer-use-win）和适配工具（dsh-computer-use-win-harnesses）版本。缺少时先列出来源和安装命令，等我确认。只为 <客户端ID> 做 dry-run（wcu-install install <客户端ID> --dry-run --json），仅展示脱敏后的目标文件路径和将改动的键，不展示密钥。仅片段模式请给导入步骤，其他模式等我确认后再写。最后运行 wcu-install doctor，并分别说明配置和真实连接的验证结果。不要自动批准权限、恢复已停止实例或改动其他客户端。
```

#### 1.2 直接发给目标客户端本身（如 Antigravity / Cursor / OpenClaw / OpenCode / Gemini CLI / Hermes Agent）的引导提示词

```text
请帮我在当前 Windows 电脑上为本客户端接入 `dsh-computer-use-win`（Windows 桌面与浏览器自动化 MCP）：
1. 检查 `node -v`（需 >= 22），确认同一全局 npm prefix 下已安装 `dsh-computer-use-win` 和可选配置工具 `dsh-computer-use-win-harnesses`（缺少时先列出 `npm install -g dsh-computer-use-win dsh-computer-use-win-harnesses` 等我确认，避免写入临时 `_npx` 路径）。
2. 运行 `wcu-install install <本客户端ID> --dry-run --json` 预览脱敏后的目标文件路径和将改动的键（不展示密钥）；若为 `safe_auto_write` 请等我确认后再执行 `wcu-install install <本客户端ID>`；若为 `snippet_only`，请输出精确配置片段并指导我粘贴/导入。
3. 运行 `wcu-install doctor` 核对节点、主运行时版本与 4 个原生 helper DLL，并分别说明配置状态与重启后的真实连接验证结果。不要自动批准权限、恢复已停止实例或改动其他客户端。
```

---

### 二、快速命令行接入（4 步）

环境要求：Windows 10/11 + Node.js 22+。

```powershell
# 1. 在同一全局 npm prefix 下安装主运行时与可选配置工具（或从 DSH 设置页已校验缓存离线安装 kit.tgz）
npm install -g dsh-computer-use-win dsh-computer-use-win-harnesses
# 若已在 DSH 设置页点过「下载适配工具包」，也可用已校验的本地缓存离线安装 kit：
# npm install -g --ignore-scripts "$env:LOCALAPPDATA\win-computer-use\harness-kit\0.7.0\dsh-computer-use-win-harnesses-0.7.0.tgz"

# 2. 查看 22 个精选客户端配置项与本机已装探测结果
wcu-install list
wcu-install detect

# 3. 预览（零写盘，含目标路径与变更键）并写入或生成精确片段
wcu-install install antigravity --dry-run --json # 15 端只读片段 snippet_only 示例
wcu-install install cursor --dry-run --json      # 7 端安全 JSON 合并预览示例
wcu-install install cursor
wcu-install install workbuddy

# 4. 体检核验（脱敏输出，分别报告 runtimeVersion / kitVersion，不泄露任何 API Key）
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
# 按需只读检查主运行时 npm 最新版本（分别显示 runtimeVersion 与 kitVersion，官方源不可达时自动切换国内镜像，绝不后台静默联网）
wcu-install check-update
wcu-settings check-update

# 全局原地升级主运行时：重启各 MCP 客户端即可用新版，22 端已配配置全部零重配
npm install -g dsh-computer-use-win@latest

# 若用国内镜像升级（check-update 会自动给出对应镜像命令）：
# npm install -g dsh-computer-use-win@latest --registry=https://mirrors.cloud.tencent.com/npm

# 配好后可随时卸载可选配置工具包（不会影响已配置好的客户端、wcu-mcp 或 wcu-settings）：
# npm uninstall -g dsh-computer-use-win-harnesses

# 安全卸载某个客户端条目（仅移除清单登记且未被手改的条目，自动备份，不影响其他 MCP 服务）
wcu-install uninstall cursor --dry-run
wcu-install uninstall cursor
```

---

## English

In addition to first-class **DeepSeek Harness (DSH)** integration, the core `dsh-computer-use-win` (`v0.7.0+`) package ships the local `stdio` MCP runtime (`wcu-mcp`) and standalone settings/resume utility (`wcu-settings`), while the 22-client setup CLI (`wcu-install`) is split into a separate opt-in package **`dsh-computer-use-win-harnesses`** (never installed with DSH by default). Together they bring full Windows desktop + browser automation to **Antigravity, OpenClaw, Cursor, WorkBuddy, OpenCode, Hermes Agent, Gemini CLI, VS Code, TRAE, Qoder, ZCode, Kimi Code, AutoClaw, LobsterAI**, and any local `stdio` MCP client.

> **Core Guarantees (Opt-in Split, Zero Side Effects, Isolated State, In-Place Upgrades)**
> - **Not installed with DSH by default**: Installing `dsh-computer-use-win` in DSH ships zero multi-harness installers and never touches or probes external clients. Open DSH **Settings → Computer Use → Advanced → Use in other AI clients** (collapsed by default) to download & SHA-256-verify the kit tarball on demand or copy a vetted DSH setup prompt, or install `dsh-computer-use-win-harnesses` directly in a standalone Node 22+ terminal.
> - **Clean dual-package layout in the same global prefix**: Install `dsh-computer-use-win` and optional `dsh-computer-use-win-harnesses` in the same global npm prefix. Uninstalling `dsh-computer-use-win-harnesses` afterwards never breaks configured MCP entries, `wcu-mcp`, or `wcu-settings`.
> - **Strict per-harness isolation**: Each client stores experience, recipes, and standalone settings under `%LOCALAPPDATA%\win-computer-use\harnesses\<WCU_HARNESS_ID>`, completely isolated from DSH (`~/.dsh/dsh-computer-use-win`), while keeping browser extension Native Messaging registration cleanly shared per user.
> - **Upgrade once, apply everywhere**: Install globally (`npm install -g dsh-computer-use-win dsh-computer-use-win-harnesses`)—volatile `_npx` cache paths and DSH internal pnpm profiles are refused by default. Future `npm install -g dsh-computer-use-win@latest` upgrades all configured clients in place after restart.

---

### 1. On-Demand Download in DSH Settings & Copy-Paste Setup Prompts

In DSH Desktop, open **Settings → Computer Use → Advanced → Use in other AI clients** (collapsed by default, zero network/disk activity until opened/clicked):
- Click **Download setup kit** to cache & SHA-256-verify `dsh-computer-use-win-harnesses-<ver>.tgz` under `%LOCALAPPDATA%\win-computer-use\harness-kit\<ver>\` (never extracts, executes, runs `npm`, or touches other clients; falls back cleanly to the same-SHA-256 GitHub Release `.tgz` when offline or remote).
- Copy the safe PowerShell install & `--dry-run` commands, or click **Copy setup prompt for DSH** to let DSH walk you through setup step by step.

#### 1.1 Ask DSH to Configure Another Harness for You

```text
First confirm the client I want to configure is <Client Name, e.g. Antigravity / Cursor / OpenClaw / WorkBuddy / OpenCode / Hermes Agent / Gemini CLI>, and check local Node 22+, the global runtime (dsh-computer-use-win), and the setup kit (dsh-computer-use-win-harnesses) versions. If anything is missing, list the source and install commands and wait for my confirmation. Run a dry-run for <client-id> only (wcu-install install <client-id> --dry-run --json), showing only the redacted target file path and changed keys without printing secrets. For snippet-only clients give import steps; for safe-merge clients wait for my confirmation before writing. Finally run wcu-install doctor and report configuration status separately from live connection verification. Do not auto-approve permissions, resume stopped instances, or modify any other client.
```

#### 1.2 Ask Your Target Harness Directly (Antigravity / Cursor / OpenClaw / OpenCode / Gemini CLI / Hermes Agent)

```text
Please connect `dsh-computer-use-win` (Windows desktop & browser automation MCP) to this client on Windows:
1. Verify Node.js >= 22 and check whether `dsh-computer-use-win` and optional `dsh-computer-use-win-harnesses` are installed in the same global npm prefix (if missing, show `npm install -g dsh-computer-use-win dsh-computer-use-win-harnesses` and wait for my confirmation; avoid volatile `_npx` cache paths).
2. Preview with `wcu-install install <this-client-id> --dry-run --json` (showing only the redacted target file path and changed keys, no secrets). If `safe_auto_write`, wait for my confirmation before writing; if `snippet_only`, print the exact snippet and guide me to paste/import it.
3. Run `wcu-install doctor` and report configuration status separately from live connection verification after restarting. Do not auto-approve permissions, resume stopped instances, or modify any other client.
```

---

### 2. Quick CLI Setup (4 Steps)

Requires Windows 10/11 + Node.js 22+:

```powershell
# 1. Install runtime + optional setup kit in the same global npm prefix
npm install -g dsh-computer-use-win dsh-computer-use-win-harnesses
# Or install the setup kit offline from the SHA-256-verified DSH Settings cache:
# npm install -g --ignore-scripts "$env:LOCALAPPDATA\win-computer-use\harness-kit\0.7.0\dsh-computer-use-win-harnesses-0.7.0.tgz"

# 2. List all 22 curated config targets and detect installed clients
wcu-install list
wcu-install detect

# 3. Preview (zero disk writes, showing target path & changed keys) and install or generate snippet
wcu-install install antigravity --dry-run --json # One of 15 snippet_only targets
wcu-install install cursor --dry-run --json      # One of 7 safe JSON merge targets
wcu-install install cursor
wcu-install install hermes                       # YAML snippet_only target

# 4. Redacted health check (reports runtimeVersion and kitVersion separately)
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

# Check for updates (reports runtimeVersion and kitVersion separately; official npm with mirror failover; strictly opt-in)
wcu-install check-update
wcu-settings check-update

# Optional short-lived hardened localhost Web UI (127.0.0.1 one-time pairing, diff-only saves, idle exit)
wcu-settings web --harness cursor

# Upgrade the global runtime in place (all configured clients pick up the new version after restart)
npm install -g dsh-computer-use-win@latest

# Optional: remove the setup kit after setup (configured clients, wcu-mcp, and wcu-settings keep working)
# npm uninstall -g dsh-computer-use-win-harnesses
```
