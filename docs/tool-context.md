# 工具加载 / Tool loading

外层提供“精简 / 全部 / 懒启动 / 自定义”四种加载方案。DSH 组合包默认全部（0.6.4 曾默认懒启动，0.6.5 实测后改回）。选择“自定义”后可按项或按组勾选。切换方案保留自定义清单，保存后在当前动作结束时生效。精简固定加载 12 项，全部加载 26 项，自定义可逐项选择或全部关闭。

Choose Lite / All / Lazy / Custom in the preset selector. The DSH bundle defaults to All (0.6.4 defaulted to Lazy; 0.6.5 moved back after measuring it). Custom reveals the per-tool checklist. Switching presets preserves your custom selection. Saved changes take effect after the current action finishes. Lite loads 12 tools, All loads 26, and Custom allows any selection, including an empty set.

## 懒启动 / Lazy startup

选择 `toolPreset: "lazy"` 时，用户允许全部 26 项，但启动只注册管理入口。先用 `enable` 加载任务所需工具；已有 `names: ["screenshot","click"]` 支持一次加载多项。新增 `names: ["*"]` 可一次启用全部已允许的桌面工具，或配合 `disable` 卸载它们，始终保留管理入口。通配符必须单独使用，不能用于 `list`、`describe` 或 `reset`。精简和自定义方案的限制同样适用于通配符。`reset` 在懒启动中回到 1 项；重新连接也回到保存的启动方案。

`toolPreset: "lazy"` permits all 26 tools but starts with management only. Enable the tools needed for a task using a name array, or use `names: ["*"]` with enable/disable for all allowed desktop tools. Management stays loaded. The wildcard must stand alone and is rejected for list/describe/reset. Lite and Custom restrictions still apply. Reset and reconnect return Lazy to its single management entry.

收益来自尚未加载的工具定义；加载后的定义仍占上下文，已有对话记录不会删除。桌面任务需要额外的加载调用。当前候选版同口径列表为：全部 29,708、精简 15,004、懒启动 703 字符（较全部减少 97.6%；初始化说明 3,353 字符），并非 token 数。自我学习选“关闭”时，全部和精简各少 380 字符。精简方案的启动清单不含树、快照和控件详情工具。

0.6.5 在 DSH Desktop 2.0.18 上用默认模型（deepseek-flash）实测懒启动与全部：两类只读任务各 5 次，交替运行。列出窗口的中位数是 14.6 秒对 11.4 秒、4 步对 2 步；浏览器读网页是 32.6 秒对 24.8 秒、16 步对 9 步。懒启动每个任务先调 2–5 次管理入口；工具列表一变，之前缓存的提示就用不上，所以未命中缓存的输入和输出 token 都比全部多（读网页时未命中缓存的输入平均约 20.7k 对 6.3k）；它只在第一次请求时小得多（约 1.7k 对 9.5k token）。启动本身没有差别：从启动到发出第一次请求，两种都约 2.5 秒。所以 DSH 组合包默认改回全部。很少用电脑操控的对话，可以用“对话里单独开关”关掉，或在工具加载里选懒启动。

此外，组件级解耦进一步缩小工具与指令上下文：仅启用浏览器操控（`computerUseEnabled=false, browserEnabled=true`）隐藏桌面专属工具（`launch_app`、`ocr`、`move_window`）并裁剪桌面参数，全量 `tools/list` 为 11,679 字符（减少 60.7%）、初始化说明 1,792 字符（减少 37.8%）；配合懒启动仅 701 字符（初始化说明 2,178 字符）。仅启用桌面操控（`computerUseEnabled=true, browserEnabled=false`）裁剪 `browserTab` 与浏览器引导语，全量 `tools/list` 为 28,238 字符、初始化说明 622 字符（减少 78.4%）。两项均关闭时仅保留管理入口（515 字符，无初始化说明）。

启动集合只剩管理入口、且至少允许一项桌面工具时（懒启动即属此类），服务器在 MCP `initialize` 返回 `instructions`，说明这台电脑能读取与操作真实 Windows 应用，并提示先 `enable` 再用。原因是这一状态下没有任何桌面工具名可供模型推断能力；`instructions` 会被支持它的客户端作为该服务的说明注入模型上下文，DSH 即把它发布成 `mcp:<serverName>` 系统提示词段落。其他启动集合不返回该字段：能力仍由工具名与其说明表达；若自定义清单不允许任何桌面工具，启用会被拒绝，此时不声明该能力。

Savings apply to definitions not yet loaded. Loaded definitions and conversation history still use context, and desktop tasks need a loading call. Current candidate definitions are measured by `node test/measure-tool-context.mjs --write` (All: 29,708, Lite: 15,004, Lazy: 703 chars — 97.6% smaller; Lazy initialization `instructions`: 3,353 chars); see [tool-context-sizes.json](tool-context-sizes.json) for versioned sizes. With self-learning set to Off, All and Lite are 380 characters smaller. These are serialized character counts, not token counts. The Lite startup list leaves out the tree, snapshot and element details tools.

0.6.5 measured Lazy against All on DSH Desktop 2.0.18 with the default model (deepseek-flash): two read-only tasks, five alternating runs each. Listing windows took a median 14.6 s against 11.4 s (4 steps against 2); reading a web page took 32.6 s against 24.8 s (16 steps against 9). Lazy calls the management entry 2–5 times per task, and each change to the tool list leaves the cached prompt unusable, so a task sends more uncached input and output tokens than All (reading a web page: about 20.7k against 6.3k uncached input tokens on average); only the first request is much smaller (about 1.7k against 9.5k tokens). Startup itself is the same: about 2.5 s from launch to the first request in both modes. The DSH bundle therefore defaults to All again. For chats that rarely need computer use, turn it off with the per-chat switch, or choose Lazy under Tool loading.

Component-level decoupling reduces tool and instruction context further: Browser-only (`computerUseEnabled=false, browserEnabled=true`) hides desktop-only tools (`launch_app`, `ocr`, `move_window`) and strips desktop parameters (`tools/list`: 11,679 chars, 60.7% smaller; `instructions`: 1,792 chars, 37.8% smaller; or 701 chars / 2,178 `instructions` chars with Lazy). Desktop-only (`computerUseEnabled=true, browserEnabled=false`) strips `browserTab` and browser routing instructions (`tools/list`: 28,238 chars; `instructions`: 622 chars, 78.4% smaller). Disabling both components leaves only the management entry (515 chars, 0 `instructions`).

When the startup set is the management entry alone and at least one desktop tool is allowed — which is what Lazy startup does — the server returns MCP `initialize` `instructions` stating that this machine's Windows applications can be read and operated, and that tools must be enabled first. In that state no desktop tool name remains for a model to infer capability from. Clients that surface server instructions add them as text attributed to this server; DSH publishes them as the `mcp:<serverName>` system-prompt section. Other startup sets omit the field: the tool names and their descriptions already carry the capability, and a Custom checklist that allows no desktop tool is excluded because enabling one is refused.

## 简体中文

已保存的 `toolPreset` 优先。旧配置中的非完整工具清单仍按“自定义”加载。组合包的默认方案用于没有这些设置的配置。

DSH 0.2 使用插件条目 ID `mcp-dsh-computer-use-win` 的实时 Config 表单，旧宿主保留可配置插件卡片与 `windows-computer-use` 命名空间。适配器继续使用官方 `@deepseek-ai/dsh-mcp-client`，不需要手动新增第二个 `wincu` MCP 服务。

清单分为“屏幕与内容”“鼠标与键盘”“窗口与控件”“等待与工具管理”四组，共 25 项桌面工具及管理工具 `windows_computer_use_tools`。取消勾选的工具不再出现在 MCP 列表中，直接调用也返回 `TOOL_DISABLED_IN_SETTINGS`。agent 无法通过管理工具重新开启用户关闭的工具；管理工具本身也可关闭。原工具名称、调用参数和后台实现保留。

发现工具操作示例（在 DSH 中名称为 `mcp__wincu__windows_computer_use_tools`）：

```json
{"operation":"list"}
{"operation":"describe","names":["drag"]}
{"operation":"enable","names":["drag"]}
{"operation":"disable","names":["drag"]}
{"operation":"reset"}
```

如果保留管理工具，`list` 返回目录及 `enabled`、`available` 状态。`describe` 只读取一个工具的完整说明和原始参数定义，不启动 PowerShell 或读取桌面。`enable` 只能加载用户已允许的工具；`disable` 临时卸载定义；`reset` 恢复用户保存的启动集合。名称可写短名或完整原名。运行时加载状态仅属于当前 MCP worker，不改写用户设置。

这是按需注入工具定义，不是删除后端功能或模型自动判断语义。标准 MCP `notifications/tools/list_changed` 通知客户端刷新；已验证官方 DSH 桥的注册、调用、移除流程。其他客户端若不处理该通知，需要显式刷新工具列表、重连，或使用全能模式。已有对话中的说明、调用结果和历史消息不会因卸载而消失。

独立 MCP 可设置 `WCU_TOOL_MODE=lazy` 启用懒启动；若同时指定 `WCU_ENABLED_TOOLS`，它仍限制允许范围且必须包含 `tools`。

直接使用独立 MCP / `wcu-mcp` 时默认全部加载。未设置 `WCU_ENABLED_TOOLS` 时，`WCU_TOOL_MODE=lite` 保留 11 项常用工具及管理工具，`full` 加载全部工具。可用 `WCU_ENABLED_TOOLS` 的 JSON 数组指定集合，例如 `["screenshot","wait"]`；显式选择优先于旧 mode，允许 `[]`，非法名称会报错。独立服务无第三方运行时依赖；DSH 适配器使用宿主已有的 Schemastery 与官方 MCP 桥。

0.4.0 同样序列化的 `tools/list`：0.3.1 是 43,495 字符；精简模式 9,046 字符（减少 79.2%），全能模式 20,259 字符（减少 53.4%）。字符数可复核；token 数必须由目标模型的分词器和真实宿主请求测量。参数 schema 的约束与执行校验没有删减，只缩短注入模型的说明。

## English

Choose Lite / All / Lazy / Custom in Settings → Computer Use. Saved presets take precedence. A legacy list with fewer than all tools keeps its Custom selection. The bundle default applies when neither choice is saved.

Unchecked tools are omitted from discovery, and direct calls return `TOOL_DISABLED_IN_SETTINGS`. The agent cannot re-enable user-disabled tools through management. Management itself can also be disabled. Its `list` response includes `enabled` and `available`; `describe` reads one full contract without starting PowerShell; `disable` temporarily unloads an allowed tool; `enable` reloads allowed tools only; `reset` restores the user's startup selection. Runtime management never overwrites the saved configuration.

The examples above accept short or complete original names. Standard MCP tool-list change notifications update the official DSH registry. Other clients must support notifications, explicitly refresh/reconnect, or use Full. Unloading cannot remove instructions or results already recorded in conversation history.

Set `WCU_TOOL_MODE=lazy` for standalone Lazy startup. An explicit `WCU_ENABLED_TOOLS` still restricts permissions and must include `tools`.

Standalone MCP defaults to all tools. Without `WCU_ENABLED_TOOLS`, `WCU_TOOL_MODE=lite` retains eleven common tools plus management, while `full` loads all tools. An explicit JSON array in `WCU_ENABLED_TOOLS`, such as `["screenshot","wait"]`, takes precedence and permits an empty selection. Unknown names fail validation. The standalone server has no third-party runtime dependencies. The DSH adapter consumes the host's existing Schemastery and MCP bridge as optional peers.

Measured `tools/list` for 0.4.0: 43,495 characters in 0.3.1, 9,046 in Lite and 20,259 in Full. Token counts depend on the target tokenizer and host request. Type, enum, bounds, required-property and default validation remains intact; only model-facing prose is shortened.
