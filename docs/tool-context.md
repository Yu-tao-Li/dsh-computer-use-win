# 工具加载与上下文体积 / Tool loading & context budget

外层提供 **全部（All）/ 常用（Essentials）/ 按需加载（On demand）/ 自定义（Custom）** 四种加载方案（对应底层配置值 `full` / `lite` / `lazy` / 自定义）。DSH 组合包默认 **全部（26 项）**（`0.6.4` 曾默认按需加载，`0.6.5` 实测后改回；`0.7.0` 保持原有 26 / 12 / 1 工具数与工具名向后兼容）。选择「自定义」后可按项或按组勾选。切换方案保留自定义清单，保存后在当前动作结束时生效。常用方案固定加载 12 项，全部加载 26 项，自定义可逐项选择或全部关闭。

Choose **All / Essentials / On demand / Custom** in the tool-loading selector (stored under config values `full` / `lite` / `lazy` / custom). The DSH bundle defaults to **All (26 tools)** (`0.6.4` defaulted to `lazy`; `0.6.5` moved back after benchmarking; `0.7.0` keeps the existing 26 / 12 / 1 tool counts and tool names backward-compatible). Custom reveals the per-tool checklist. Switching presets preserves your custom selection, and saved changes take effect after the current action finishes.

## 权威测量基线 / Authoritative measurements

工具定义与初始化说明的字符/字节数随发版实测生成，权威基线以仓库中的 [tool-context-sizes.json](tool-context-sizes.json) 为准（非 token 估算，token 数取决于目标模型分词器与真实宿主请求）：

```bash
node test/measure-tool-context.mjs --write
```

发版前 `node scripts/check-build.mjs --pack` 会强制校验 `docs/tool-context-sizes.json` 中的 `version` 与 `package.json` 一致。当前实测结果（以下为 `v0.7.2` 实测值；工具数与 `tools/list` 大小与 `v0.7.0`–`v0.7.1` 一致，`desktopOnly` 初始化说明较 `v0.7.1` 增加 97 个 UTF-16 单元，较早期基线累计缩减约 **30%+**）如下：

| 模式 / Mode | 工具数 / Tools | `tools/list` 字符 / UTF-16 | `instructions` 字符 / UTF-16 | 说明 / Notes |
| --- | ---: | ---: | ---: | --- |
| `full`（全部） | 26 | 43,281 | 1,968 | 完整桌面 + 浏览器工具集；关闭操作经验可进一步省去 `experience` 说明 |
| `lite`（常用） | 12 | 24,247 | 1,968 | 常用 11 项工具 + 管理入口（不含树、快照与控件详情） |
| `lazy`（按需加载） | 1 | 1,785 | 2,166 | 仅注册管理入口，首次操作前需调用 `tools` 加载 |
| `browserOnly` | 23 | 31,944 | 1,339 | 关闭桌面操控时隐藏 `launch_app`/`ocr`/`move_window` 并裁剪桌面参数 |
| `browserOnlyLazy` | 1 | 1,493 | 1,533 | 仅浏览器 + 按需加载 |
| `desktopOnly` | 26 | 38,585 | 1,135 | 关闭浏览器操控时裁剪 `browserTab` 与网页参数 |
| `disabled` | 1 | 666 | 0 | 两项均关闭时仅留管理入口，无初始化说明 |

Exact serialized character and UTF-8 byte counts for `tools/list` and `initialize.instructions` are recorded in [tool-context-sizes.json](tool-context-sizes.json) via `node test/measure-tool-context.mjs --write`. Release gating (`node scripts/check-build.mjs --pack`) verifies that `docs/tool-context-sizes.json` matches `package.json` `version`.

- **DSH `0.3.0-rc.3+` / `0.3.0-rc.4` 引擎二选一节省提示词**：在单次对话选择 **CUWin 插件** 时，适配器自动隐藏官方 `cua_run_code`/`cua` 工具并剥离约 `16.5 KB` 的官方 `computer-use:dsh-cua` 系统提示词；切至 **DSH 官方** 时则暂停并隐藏全部 CUWin 工具、提示词与经验召回，避免两套上下文叠加。
- **DSH `0.3.0-rc.3+` / `0.3.0-rc.4` mutual-exclusion context savings:** Selecting **CUWin Plugin** in a chat hides official `cua_run_code`/`cua` tools and strips the ~16.5 KB `computer-use:dsh-cua` system prompt section; switching to **DSH Official** hides all CUWin tools, prompts, and recall so the two context footprints never stack.

## 运行时上下文压缩（`0.7.0`） / Runtime observation compaction (`0.7.0`)

工具定义体量只影响固定前缀；**长任务真正决定上下文消耗的是每轮返回的界面观察与截图体量**。除按需加载外，`v0.7.0` 提供以下运行时压缩机制：

- **桌面与浏览器大纲折叠**：桌面 `snapshot` / `accessibility_tree` 支持 `detailLevel: "outline"`、线性 O(N) `budgetPrunedDesktopTree`、双语 `focusQuery` 子树展开与同窗口未变更静态外框折叠（资源管理器与记事本二次观察缩减 69%–71%）；浏览器大纲修复 `cell -> StaticText` 折叠、省略纯静态角色 `[id]`、改用 1 空格缩进并折叠同文档静态外框（复杂页约 -61.0%）；双端均支持同类重复兄弟节点无损折叠 `@repeat(N)`，`list_windows` 省略常量与噪声窗（约 -70.7%+）。
- **只读多步采集整包预算**：`batch.collectObservations` 在单次调用中遍历多条同源列表或邮件详情，按整包 `<10 KiB` UTF-8 预算自适应保留短正文、对长正文按 7:3 保留头尾并折叠重复页眉页脚。
- **OCR 空间预算、无损 PNG 压缩与精确帧去重**：`budgetOcr` 裁剪超大 OCR 词框；PNG 升级 Filter Type 1（Sub）+ `level: 4`（渐变 UI 帧无损缩减约 56.8%）；`screenshot(skipIfUnchanged: true)` 按精确帧哈希跳过未变化画面（附 64 位 `dHash` 相似度元数据）。
- **KV 缓存友好三层历史压缩（`RoleKV`）**：DSH 宿主保留证据层（`keepEvidence = 6`，超额折为最长 560 字符非敏感摘要），并将 wincu 临时截图（含 `read_image` 块，不触碰用户自有图片）按 `stride = 6` 量化边界折叠至最新 1 张全分辨率截图，将 20 步序列前缀变动由 17 次压至 3 次。
- **按需诊断与工作记忆锚点**：`v7.recovery.learnedHint` 仅在报错或拦截时附加（成功路径零额外开销）；超过 5 步的任务自动附加不超过 350 字符的脱敏工作记忆锚点，减少长任务跑偏与重复重读。

Tool definitions are only the fixed prefix; **runtime observations and screenshots dominate context usage in multi-step tasks**. Alongside On-demand loading (`lazy`), `v0.7.0` adds:

- **Desktop and browser outline folding:** desktop `detailLevel: "outline"`, linear O(N) pruning, bilingual `focusQuery`, and unchanged static-chrome folding (-69% to -71% on repeat Explorer/Notepad reads); browser outline compaction (-61.0% on complex pages) with same-document shell folding; lossless `@repeat(N)` homogeneous-sibling folding on both lanes; and `list_windows` noise trimming (-70.7%+).
- **Whole-response collection budget:** `batch.collectObservations` traverses multiple same-origin list/email items in one call under a `<10 KiB` UTF-8 budget, keeping short bodies intact and applying 7:3 head+tail truncation on long items.
- **OCR budgets, PNG Sub filter, and exact frame dedup:** `budgetOcr` trims oversized OCR word lists; PNG Filter Type 1 (Sub) cuts lossless UI frame size by ~56.8%; `screenshot(skipIfUnchanged: true)` skips unchanged frames by exact frame hash (attaching 64-bit `dHash` metadata).
- **KV-cache-friendly `RoleKV` host compaction:** preserves 3-tier evidence (`keepEvidence = 6`, up to 560-char non-sensitive digests) and folds wincu screenshots (including `read_image` blocks, leaving user images untouched) at quantized `stride = 6` boundaries to the latest 1 full-resolution image, cutting 20-step prefix mutations from 17 to 3.
- **Error-only hints and working-memory anchors:** `v7.recovery.learnedHint` adds zero overhead on success, and tasks past 5 steps receive a redacted working-memory anchor (`<= 350` chars).

### 按需加载使用方式 / Using On-demand loading (`lazy`)

选择 `toolPreset: "lazy"`（按需加载）时，用户允许全部 26 项，但启动只注册管理入口 `windows_computer_use_tools`。先用 `enable` 加载任务所需工具（支持数组如 `names: ["screenshot","click"]`，也支持单独使用 `names: ["*"]` 一次启用或用 `disable` 卸载全部已允许工具，管理入口始终保留）。通配符不可用于 `list`、`describe` 或 `reset`；常用和自定义方案的限制同样生效。`reset` 与重连均恢复保存的启动方案。

`0.6.5` 在 DSH Desktop 2.0.18 上用默认模型（deepseek-flash）实测按需加载与全部：两类只读任务各 5 次交替运行。列出窗口中位数 14.6 秒对 11.4 秒（4 步对 2 步）；浏览器读网页 32.6 秒对 24.8 秒（16 步对 9 步）。因为按需加载每次动态改工具列表都会令前缀提示缓存失效，未命中缓存的输入与输出 token 反而高于全量加载（读网页时平均约 20.7k 对 6.3k），仅首轮请求显著更小（约 1.7k 对 9.5k token），两者冷启动耗时均约 2.5 秒。因此 DSH 默认采用 **全部（26 项）**；很少使用电脑操控的对话，推荐通过输入框旁的操控按钮关闭，或按需切为 **常用 / 按需加载**。

With `toolPreset: "lazy"` (On demand), all 26 tools remain allowed while startup registers only `windows_computer_use_tools`. Call `enable` with an explicit name array or standalone `names: ["*"]` (and `disable` to unload; management stays loaded). Wildcards are rejected for `list`, `describe`, and `reset`, and Essentials (`lite`) / Custom restrictions still apply. Both `reset` and reconnect restore the saved startup preset.

In `0.6.5` benchmarks on DSH Desktop 2.0.18 (`deepseek-flash`, two read-only tasks × 5 alternating runs), On-demand (`lazy`) took a median 14.6 s vs. 11.4 s (4 steps vs. 2) to list windows and 32.6 s vs. 24.8 s (16 steps vs. 9) to read a page because changing the tool list invalidates prompt caching (averaging ~20.7k vs. ~6.3k uncached input tokens on web reads, even though turn 1 is ~1.7k vs. ~9.5k). Startup latency was identical (~2.5 s). DSH therefore defaults to **All (26)**; for chats that rarely need automation, turn control off per chat via the composer button or pick **Essentials / On demand**.

## 简体中文：配置与接口细节

已保存的 `toolPreset` 优先。旧配置中的非完整工具清单仍按「自定义」加载。组合包的默认方案用于没有这些设置的配置。

DSH 0.2+ 使用插件条目 ID `mcp-dsh-computer-use-win` 的实时 Config 表单，旧宿主保留可配置插件卡片与 `windows-computer-use` 命名空间。适配器继续使用官方 `@deepseek-ai/dsh-mcp-client`，不需要手动新增第二个 `wincu` MCP 服务。

清单分为「屏幕与内容」「鼠标与键盘」「窗口与控件」「等待与工具管理」四组，共 25 项操作工具及管理工具 `windows_computer_use_tools`。取消勾选的工具不再出现在 MCP 列表中，直接调用也返回 `TOOL_DISABLED_IN_SETTINGS`。Agent 无法通过管理工具重新开启用户关闭的工具；管理工具本身也可关闭。原工具名称、调用参数和后台实现保持向后兼容。

发现与管理工具操作示例（在 DSH 中名称为 `mcp__wincu__windows_computer_use_tools`；`0.7.0` 同步提供 `browser_borrow` / `browser_return` 标签页借还、`list_artifacts` / `register_artifact` / `rename_artifact` / `reverify_artifact` 产物管理与 `print_to_pdf` 本地 PDF 打印）：

```json
{"operation":"list"}
{"operation":"describe","names":["drag"]}
{"operation":"enable","names":["drag"]}
{"operation":"disable","names":["drag"]}
{"operation":"reset"}
```

如果保留管理工具，`list` 返回目录及 `enabled`、`available` 状态；`describe` 只读取一个工具的完整说明和原始参数定义，不启动 PowerShell 或读取桌面；`enable` 只能加载用户已允许的工具；`disable` 临时卸载定义；`reset` 恢复用户保存的启动集合。名称可写短名或完整原名。运行时加载状态仅属于当前 MCP worker，不改写用户设置。

该机制按需注入工具定义，不删除后端能力。标准 MCP `notifications/tools/list_changed` 通知客户端刷新；已验证官方 DSH 桥的注册、调用与移除流程。其他客户端若不处理该通知，需显式刷新工具列表、重连，或使用全量模式。已有对话中的历史调用记录不会因卸载而消失。

独立 MCP 可设置 `WCU_TOOL_MODE=lazy` 启用按需加载；若同时指定 `WCU_ENABLED_TOOLS`，它仍限制允许范围且必须包含 `tools`。直接使用独立 MCP / `wcu-mcp` 时默认全部加载。未设置 `WCU_ENABLED_TOOLS` 时，`WCU_TOOL_MODE=lite`（常用）保留 11 项常用工具及管理工具，`full` 加载全部 26 项。可用 `WCU_ENABLED_TOOLS` 的 JSON 数组指定集合（如 `["screenshot","wait"]`）；显式选择优先于旧 mode，允许 `[]`，非法名称会报错。

## English: Configuration & contract details

Choose **All / Essentials / On demand / Custom** in **Settings → Computer Use** (or `wcu-settings web` for standalone clients). Saved presets take precedence; legacy partial tool lists load as Custom.

Unchecked tools are omitted from discovery, and direct calls return `TOOL_DISABLED_IN_SETTINGS`. The agent cannot re-enable user-disabled tools through management, and management itself can also be disabled. Its `list` response includes `enabled` and `available`; `describe` reads one full contract without starting PowerShell; `disable` temporarily unloads an allowed tool; `enable` reloads allowed tools only; `reset` restores the user's startup selection. In `0.7.0`, `windows_computer_use_tools` also serves `browser_borrow` / `browser_return` (`1..20` tabs, `read_only`/`read_write`), `list_artifacts` / `register_artifact` / `rename_artifact` / `reverify_artifact`, and `print_to_pdf`. Runtime management never overwrites saved settings.

The examples above accept short or complete original names. Standard MCP `notifications/tools/list_changed` updates the official DSH registry; other clients must handle notifications, explicitly refresh/reconnect, or use All (`full`). Unloading never removes history already recorded in the conversation.

Set `WCU_TOOL_MODE=lazy` for standalone On-demand loading (when combined with `WCU_ENABLED_TOOLS`, the allowlist still applies and must include `tools`). Standalone MCP defaults to All (26); without `WCU_ENABLED_TOOLS`, `WCU_TOOL_MODE=lite` (Essentials) retains 11 common tools plus management. An explicit JSON array in `WCU_ENABLED_TOOLS` (such as `["screenshot","wait"]`) takes precedence, permits an empty selection, and rejects unknown names. Parameter schema type, enum, bounds, required-property, and default validation always remains intact even when advertised model-facing prose is shortened.
