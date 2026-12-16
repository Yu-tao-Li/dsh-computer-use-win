# 工具加载与上下文体积 / Tool loading & context budget

外层提供 **全部（All）/ 精简（Lite）/ 懒启动（Lazy）/ 自定义（Custom）** 四种加载方案。DSH 组合包默认 **全部（26 项）**（`0.6.4` 曾默认懒启动，`0.6.5` 实测后改回；`0.7.0` 坚持**零新增常驻 MCP 工具名**，仍保持 **26 / 12 / 1** 精确工具数）。选择「自定义」后可按项或按组勾选。切换方案保留自定义清单，保存后在当前动作结束时生效。精简固定加载 12 项，全部加载 26 项，自定义可逐项选择或全部关闭。

Choose **All / Lite / Lazy / Custom** in the preset selector. The DSH bundle defaults to **All (26 tools)** (`0.6.4` defaulted to Lazy; `0.6.5` moved back after benchmarking; `0.7.0` adds **zero new persistent MCP tool names**, keeping the exact **26 / 12 / 1** counts). Custom reveals the per-tool checklist. Switching presets preserves your custom selection, and saved changes take effect after the current action finishes.

## 权威测量基线 / Authoritative measurements

工具定义与初始化说明的字符/字节数随每个发版周期的参数演进精确测量，权威基准以仓库中的 [tool-context-sizes.json](tool-context-sizes.json) 为准，由脚本按同一口径直接生成（非 token 估算，token 数取决于目标模型分词器与真实宿主请求）：

```bash
node test/measure-tool-context.mjs --write
```

发版前 `node scripts/check-build.mjs --pack` 会强制校验 `docs/tool-context-sizes.json` 中的 `version` 与 `package.json` 版本一致，确保不残留过期版本的静态数字。其中：

- **四种加载模式（`modes`）**：`full`（全部 26 项）、`lite`（精简 12 项，不含树、快照与控件详情工具）、`lazy`（懒启动 1 项管理入口，初始工具定义体量通常较 `full` 缩小约 98%，但首次操作桌面/网页需先调用 `tools` 加载）。自我学习选「关闭」时，`full` 与 `lite` 均会额外省去 `experience` 段落说明。
- **组件级解耦（`componentModes`）**：
  - **仅启用浏览器操控**（`computerUseEnabled=false, browserEnabled=true`）：隐藏桌面专属工具（`launch_app`、`ocr`、`move_window`）并裁剪桌面参数（23 项，约可省去一半以上工具定义体积），配合懒启动仅保留 1 项管理入口；
  - **仅启用桌面操控**（`computerUseEnabled=true, browserEnabled=false`）：裁剪 `browserTab`、网页参数与浏览器引导语（26 项，大幅精简初始化 `instructions`）；
  - **两项均关闭**：仅保留 1 项管理入口，无初始化 `instructions`。

Exact serialized character and UTF-8 byte counts for `tools/list` and `initialize.instructions` are measured directly from the server and recorded in [tool-context-sizes.json](tool-context-sizes.json) via `node test/measure-tool-context.mjs --write`. Release gating (`node scripts/check-build.mjs --pack`) asserts that `docs/tool-context-sizes.json` matches `package.json` `version` so documentation never drifts behind the current release schemas. These figures are serialized character/byte counts rather than tokenizer-specific token counts.

- **Loading presets (`modes`):** `full` (26 tools), `lite` (12 common tools, omitting tree, snapshot, and element details), and `lazy` (1 management entry, ~98% smaller initial `tools/list` before loading tools on demand). Turning Self-learning **Off** further trims the `experience` contract from `full` and `lite`.
- **Component decoupling (`componentModes`):** Browser-only (`computerUseEnabled=false, browserEnabled=true`) omits desktop-only tools (`launch_app`, `ocr`, `move_window`) and strips desktop parameters (23 tools; or 1 with Lazy). Desktop-only (`computerUseEnabled=true, browserEnabled=false`) strips `browserTab`, browser-only parameters, and browser routing instructions. Disabling both leaves only the management entry with empty `instructions`.

## 懒启动与运行时上下文瘦身（`0.7.0`） / Lazy startup & runtime observation diet (`0.7.0`)

工具定义体量只影响工具列表固定开销；**长任务真正决定上下文消耗的是每轮返回的界面观察体量**。除懒启动外，`v0.7.0` 提供一整套运行时上下文压缩机制：

- **桌面 UIA `detailLevel: "outline"` 与线性裁剪**：`snapshot` / `accessibility_tree` 支持紧凑缩进大纲视图（`[id] Role "Name" (states)`），配合线性 $O(N)$ `budgetPrunedDesktopTree` 与 `maxBytes` 预算，大幅压缩大型 IDE / 办公软件 UIA 树体积。
- **中英双语 `focusQuery` 焦点折叠**：传入当前意图关键词后，自动展开相关控件子树、折叠无关分支。
- **OCR 空间裁剪与感知哈希截屏去重**：`budgetOcr` 按需裁剪大面积 OCR 词框；`screenshot(skipIfUnchanged: true)` 通过 64 位 PNG 感知哈希（`dHash`）在画面未变化时跳过重复图像返回。
- **宿主侧无损滚动历史压缩（`compactHistoricalObservations`）**：自动保留最近 3 轮完整观察，压缩更早轮次的冗长旧树，不删减结论与关键错误。
- **按需注入诊断经验与短工作记忆锚点**：`v7.recovery.learnedHint` 仅在报错或拦截时按需附加（成功路径零额外 Token）；长程任务超过 5 步后附加不超过 350 字符的脱敏工作记忆锚点，减少长任务跑偏与重复重读。

Tool definitions are only the fixed schema footprint; **runtime observation payloads dominate context usage in multi-step tasks**. Alongside Lazy startup, `v0.7.0` adds runtime context-reduction mechanisms:

- **Desktop `detailLevel: "outline"` & O(N) pruning:** `snapshot` and `accessibility_tree` support compact indented outlines (`[id] Role "Name" (states)`) backed by linear `budgetPrunedDesktopTree` and `maxBytes` budgets.
- **Bilingual `focusQuery` folding:** prioritizes matching control subtrees and folds unrelated branches.
- **Spatial OCR budgets & perceptual screenshot deduplication:** `budgetOcr` trims oversized OCR word lists, and `screenshot(skipIfUnchanged: true)` skips identical frames using a 64-bit PNG perceptual `dHash`.
- **Non-destructive host rolling compaction (`compactHistoricalObservations`):** keeps the last 3 turns verbatim while compacting older oversized trees.
- **Error-only diagnostic hints & compact working-memory anchors:** `v7.recovery.learnedHint` adds zero tokens on successful steps, and tasks past 5 steps receive a deterministic redacted working-memory anchor (`<= 350` chars) to prevent drift and redundant re-reads.

### 懒启动使用方式 / Using Lazy startup

选择 `toolPreset: "lazy"` 时，用户允许全部 26 项，但启动只注册管理入口 `windows_computer_use_tools`。先用 `enable` 加载任务所需工具（支持数组如 `names: ["screenshot","click"]`，也支持单独使用 `names: ["*"]` 一次启用或用 `disable` 卸载全部已允许工具，管理入口始终保留）。通配符不可用于 `list`、`describe` 或 `reset`；精简和自定义方案的限制同样生效。`reset` 与重连均恢复保存的启动方案。

`0.6.5` 在 DSH Desktop 2.0.18 上用默认模型（deepseek-flash）实测懒启动与全部：两类只读任务各 5 次交替运行。列出窗口中位数 14.6 秒对 11.4 秒（4 步对 2 步）；浏览器读网页 32.6 秒对 24.8 秒（16 步对 9 步）。因为懒启动每次动态改工具列表都会令前缀提示缓存失效，未命中缓存的输入与输出 token 反而高于全量加载（读网页时平均约 20.7k 对 6.3k），仅首轮请求显著更小（约 1.7k 对 9.5k token），两者冷启动耗时均约 2.5 秒。因此 DSH 默认采用 **全部（26 项）**；很少使用电脑操控的对话，推荐通过「对话开关」关闭，或按需切为 **精简 / 懒启动**。

With `toolPreset: "lazy"`, all 26 tools remain allowed while startup registers only the management entry (`windows_computer_use_tools`). Call `enable` with an explicit name array or standalone `names: ["*"]` (and `disable` to unload; management always stays loaded). Wildcards are rejected for `list`, `describe`, and `reset`, and Lite/Custom restrictions still apply. Both `reset` and reconnect restore the saved startup preset.

In `0.6.5` benchmarks on DSH Desktop 2.0.18 (`deepseek-flash`, two read-only tasks × 5 alternating runs), Lazy took a median 14.6 s vs. 11.4 s (4 steps vs. 2) to list windows and 32.6 s vs. 24.8 s (16 steps vs. 9) to read a page because changing the tool list invalidates prompt caching (averaging ~20.7k vs. ~6.3k uncached input tokens on web reads, even though turn 1 is ~1.7k vs. ~9.5k). Startup latency was identical (~2.5 s). DSH therefore defaults to **All (26)**; for chats that rarely need automation, disable Computer Use per chat via the chat switch or pick **Lite / Lazy**.

## 简体中文：配置与接口细节

已保存的 `toolPreset` 优先。旧配置中的非完整工具清单仍按「自定义」加载。组合包的默认方案用于没有这些设置的配置。

DSH 0.2+ 使用插件条目 ID `mcp-dsh-computer-use-win` 的实时 Config 表单，旧宿主保留可配置插件卡片与 `windows-computer-use` 命名空间。适配器继续使用官方 `@deepseek-ai/dsh-mcp-client`，不需要手动新增第二个 `wincu` MCP 服务。

清单分为「屏幕与内容」「鼠标与键盘」「窗口与控件」「等待与工具管理」四组，共 25 项操作工具及管理工具 `windows_computer_use_tools`。取消勾选的工具不再出现在 MCP 列表中，直接调用也返回 `TOOL_DISABLED_IN_SETTINGS`。Agent 无法通过管理工具重新开启用户关闭的工具；管理工具本身也可关闭。原工具名称、调用参数和后台实现保持向后兼容。

发现与管理工具操作示例（在 DSH 中名称为 `mcp__wincu__windows_computer_use_tools`；`0.7.0` 同步支持 `browser_borrow` / `browser_return` 任务级借还扩展标签页）：

```json
{"operation":"list"}
{"operation":"describe","names":["drag"]}
{"operation":"enable","names":["drag"]}
{"operation":"disable","names":["drag"]}
{"operation":"reset"}
```

如果保留管理工具，`list` 返回目录及 `enabled`、`available` 状态；`describe` 只读取一个工具的完整说明和原始参数定义，不启动 PowerShell 或读取桌面；`enable` 只能加载用户已允许的工具；`disable` 临时卸载定义；`reset` 恢复用户保存的启动集合。名称可写短名或完整原名。运行时加载状态仅属于当前 MCP worker，不改写用户设置。

该机制按需注入工具定义，不删除后端能力。标准 MCP `notifications/tools/list_changed` 通知客户端刷新；已验证官方 DSH 桥的注册、调用与移除流程。其他客户端若不处理该通知，需显式刷新工具列表、重连，或使用全量模式。已有对话中的历史调用记录不会因卸载而消失。

独立 MCP 可设置 `WCU_TOOL_MODE=lazy` 启用懒启动；若同时指定 `WCU_ENABLED_TOOLS`，它仍限制允许范围且必须包含 `tools`。直接使用独立 MCP / `wcu-mcp` 时默认全部加载。未设置 `WCU_ENABLED_TOOLS` 时，`WCU_TOOL_MODE=lite` 保留 11 项常用工具及管理工具，`full` 加载全部 26 项。可用 `WCU_ENABLED_TOOLS` 的 JSON 数组指定集合（如 `["screenshot","wait"]`）；显式选择优先于旧 mode，允许 `[]`，非法名称会报错。独立服务保持零第三方运行时依赖；DSH 适配器仅使用宿主已有的可选同级依赖。

## English: Configuration & contract details

Choose **All / Lite / Lazy / Custom** in **Settings → Computer Use**. Saved presets take precedence; legacy partial tool lists load as Custom.

Unchecked tools are omitted from discovery, and direct calls return `TOOL_DISABLED_IN_SETTINGS`. The agent cannot re-enable user-disabled tools through management, and management itself can also be disabled. Its `list` response includes `enabled` and `available`; `describe` reads one full contract without starting PowerShell; `disable` temporarily unloads an allowed tool; `enable` reloads allowed tools only; `reset` restores the user's startup selection. In `0.7.0`, `windows_computer_use_tools` also serves `browser_borrow` and `browser_return` for task-scoped extension tab leases (`1..20` tabs, `read_only`/`read_write`) without adding any new MCP tool name. Runtime management never overwrites saved settings.

The examples above accept short or complete original names. Standard MCP `notifications/tools/list_changed` updates the official DSH registry; other clients must handle notifications, explicitly refresh/reconnect, or use Full. Unloading never removes history already recorded in the conversation.

Set `WCU_TOOL_MODE=lazy` for standalone Lazy startup (when combined with `WCU_ENABLED_TOOLS`, the allowlist still applies and must include `tools`). Standalone MCP defaults to All (26); without `WCU_ENABLED_TOOLS`, `WCU_TOOL_MODE=lite` retains 11 common tools plus management. An explicit JSON array in `WCU_ENABLED_TOOLS` (such as `["screenshot","wait"]`) takes precedence, permits an empty selection, and rejects unknown names. The standalone server has zero third-party runtime dependencies; the DSH adapter consumes the host's existing optional peer packages. Parameter schema type, enum, bounds, required-property, and default validation always remains intact even when advertised model-facing prose is shortened.
