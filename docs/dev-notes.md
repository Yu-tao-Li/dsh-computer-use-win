# 开发笔记（Development Notes）

本文件保留项目的开发过程记录：设计原理、踩坑、社区调研对比、性能数据与测试记录。
产品说明见 [README.md](../README.md)（中文）/ [README.en.md](../README.en.md)（English）。

## 原理（为什么这样做）

### 1. 为什么走 MCP 桥接，而不是原生 DSH 插件
- DSH 一切皆插件，但"注册新工具"需要写 Cordis 插件（注册进 `ctx.tools`、
  处理审批与权限钩子、打包成 `dsh.bundle`）。MCP 是更薄的边界：
  官方 `dsh-mcp-client` 会把任意 MCP server 的工具**原样注册**成
  `mcp__<serverName>__<工具名>`（serverName 我们在 patch 里取 `wincu`）。
- 好处：后端独立进程、独立语言、可单独测试（`--self-test`），坏了不影响 DSH 启动
  （`failOnStartupError: false`）。
- 代价：MCP 工具没有 DSH 原生的审批/风险分级钩子，所以安全机制做在 server 内部
  （scope 限定、窗口定位、动作前观察）。

### 2. 感知：UIA 无障碍树（text-first）
Windows 上比"截图像素"更可靠的是 **UI Automation** 树：每个控件带
`controlType`（Button/Edit/Window…）、`name`、`automationId`、`boundingBox`、
`value`、`patterns`（支持哪些语义操作）。agent 可以**按语义找控件**而不是猜坐标：

- 三种视图：`control`（默认，应用控件级，最常用）/ `content`（最终用户内容）/ `raw`（含内部节点）
- 元素 id 是 **UIA RuntimeId**：`uia:rt:42-251076304`（进程存活期内稳定，
  抗 UI 重排；过期报 `stale` 而非点错地方）。
- `find` 工具在树里按 name/automationId/class/值 做大小写不敏感子串搜索，
  返回完整节点信息，适合"找到保存按钮"这类任务。
- 截图（`snapshot`）给出 PNG **文件路径**（+ `imageScale`/`origin` 坐标映射）——
  DSH 桥接的文字预览曾显示 image 内容已丢弃，但部分版本仍保留原始图片块。
  #64 修复后，DSH 适配器使用文件模式，不把 base64 或图片块放进工具结果；
  用图片查看工具读取该 PNG，或由 IM 工具按路径发送。独立 MCP 客户端仍默认收到图片块。

### 3. 动作：三条路径
| 路径 | 用什么 | 何时用 |
|---|---|---|
| 后台消息 | `BM_CLICK`（Win32/WinForms 按钮、复选框）、`EM_REPLACESEL`（输入框）、`WM_VSCROLL`（自带滚动条的控件），发进控件自己的消息队列 | 最优先：不动鼠标、不切前台、不用剪贴板 |
| 语义 | UIA patterns：`Invoke`/`Toggle`/`SelectionItem`/`ExpandCollapse`/`Value`/`Scroll` | 其次。托管 Win32 代理和 Chromium 在调用里会自己切前台，调用后立刻还回去 |
| 前台 | `SetCursorPos` + SendInput 状态事件；剪贴板写入 + `Ctrl+V`；`SendKeys` 键组合 | 只借用前台：先检查落点，用完还鼠标和前台 |
| 后台 | PostMessage（鼠标消息 / WM_CHAR）直进目标窗口消息队列 | 不抢前台；投递未验证（诚实 `verified:false`） |

`type_text` 四种 `method`：`auto`（默认；焦点在 Win32 输入框时用 EM_REPLACESEL 在后台写入，否则借用前台粘贴）/
`clipboard`（CJK 最可靠，自动还原剪贴板，粘贴内容不进剪贴板历史）/
`sendinput`（KEYEVENTF_UNICODE 逐字符，不碰剪贴板）/ `background`（WM_CHAR，不碰前台）。
`keypress` 支持 `["ctrl","shift","s"]` 这类键组合（Win 键黑名单拦截，SendKeys 限制）。

### 4. 窗口定位
所有工具都接受可选 `windowTitle`（子串）/ `processId` / `nativeWindowHandle`
指定目标顶层窗口，`activate: true` 可先置前台。不指定 = 当前前台窗口
（`scope: active_window`；`scope: desktop` = 整个桌面树）。

### 5. 踩过的坑（安全加固的来源）
computer use 在 Windows 上最阴险的失败都是**静默的**——返回 ok 但实际打错了地方：

1. **前台锁（foreground lock）**：后台进程调 `SetForegroundWindow` 会被 Windows
   前台锁**静默拒绝**——函数不报错，但窗口根本没切过去，后续按键就全打进了
   用户当前的前台窗口（可能是微信、浏览器）。
   修复：`AttachThreadInput` 把前台窗口输入线程挂到自己线程 + 模拟按下/抬起
   Alt 键解锁（AutoHotkey 经典技巧）+ `ShowWindow`/`SetForegroundWindow`。
   切完**校验前台是否真的变成目标窗口**，结果以 `activated: true/false` 返回。
2. **fail-closed 输入守卫**：`type_text`/`keypress` 一旦指定了目标窗口，
   发送前校验"前台 == 目标"，不匹配直接抛错，**绝不**把按键打进别的窗口。
3. **激活 ≠ 聚焦**：窗口置前台后，内部编辑框往往**没有键盘焦点**，
   `Ctrl+V` 会被无声吞掉。修复：`type_text` 在目标窗口内用 UIA 找**最大的启用状态
   Edit/Document 控件**并 `SetFocus()`，结果里回报 `focusedControl`。
4. **DPI 感知顺序**：Per-Monitor V2 必须在 GDI+/WinForms 程序集加载前设置，
   否则进程锁死在虚拟化坐标空间（本机 3414x960 vs 物理 5120x1440）。
5. **SendInput ABSOLUTE 多显示器陷阱**：ABSOLUTE 归一化在本机多显示器下会把
   X 恰好减半（ratio 0.495-0.500）。修复：移动改用 `SetCursorPos`（原始屏幕
   坐标），按钮/滚轮用 SendInput 状态事件，校准到落点 ratio 1.000。
6. **WinUI 应用丢弃 PostMessage 合成消息**：新记事本（WinUI 3）会静默丢
   WM_CHAR（消息入队成功但应用不处理）；`close_window` 对 WinUI 记事本实测是
   **直接干净关闭、不弹"是否保存"对话框**（经典 Win32 应用才会弹）。
   这类目标用 `foreground`/`clipboard` 路径。
7. **PrintWindow 对 DirectComposition 表面渲染纯黑**（UWP/WinUI/游戏）：
   当前候选版检测到无效 PrintWindow 帧后，降级为屏幕区域裁剪，带 `occludedPossible` 标记；未实现 WGC。
8. **PS 5.1 编码**：无 BOM 的 UTF-8 .ps1 在非 UTF-8 系统代码页（如 CI runner）
   上按 ANSI 解析 → 行尾 CJK 字节吞 LF、脚本崩。后端与所有 .ps1 均带 UTF-8 BOM。

## 社区项目对比与借鉴（2026-07 调研）

| 项目 | 语言 | 值得借鉴的设计 | 本项目吸收情况 |
|---|---|---|---|
| [trycua/cua](https://github.com/trycua/cua)（Cua Driver，ex-MS 团队） | Rust | 分层输入分发（UIA pattern→PostMessage 后台→SendInput 前台，显式报 `background_unavailable`）；PrintWindow→屏幕区域回退截图链 + 黑帧检测；DWM extended frame bounds 去阴影边 | ✅ 截图链、extended frame bounds、诚实报错、后台 dispatch |
| [Harusame64/desktop-touch-mcp](https://github.com/Harusame64/desktop-touch-mcp) | TS+Rust | **常驻 COM 线程**消除 PowerShell 进程启动（366ms→2.2ms）；坐标 homing（窗口移动补偿）；鼠标贴左上角 500ms 急停；Win+R/X/L 组合键黑名单；窗口身份校验 | ✅ **persistent 后端**、homing、急停 failsafe、Win 键黑名单（全部实测通过） |
| [SSCanine/iris-mcp](https://github.com/SSCanine/iris-mcp) | Python | 三后端路由（Win32/UIA/OCR）覆盖 UIA 盲区应用（Tk/自绘 Qt/游戏）；**SendInput 替代废弃的 mouse_event**；Per-Monitor V2 DPI；像素级 miss distance 实测 bench | ✅ SendInput、显式 Per-Monitor V2 DPI、bench 方法论、OCR 回退 |
| [wangneal/PeekabooWin](https://github.com/wangneal/PeekabooWin) | Python | UIA 稀疏时 `find_element` **自动降级 OCR**（结果带 `source: ocr_fallback` 标记）；`wait_for_window`/`wait_for_element` 服务端轮询；`move_window`/`close_window`（WM_CLOSE）；环境变量配置体系 | ✅ find 稀疏提示、OCR 回退、wait_for、move_window/close_window、WCU_* 环境变量 |
| [doucej/uia-x](https://github.com/doucej/uia-x) | Python | 跨平台统一工具面（Win UIA/Linux AT-SPI/macOS AX）；语义动作优先（`uia_invoke`/`uia_set_value` 先于 `mouse_click`） | ✅ 语义优先的 dispatch:auto（元素点击先走 UIA pattern）；跨平台未做 |
| [cgissing/windows-computer-use](https://github.com/cgissing/windows-computer-use) | PS+MJS | 本项目**直接上游**（MIT）：引擎核心、MCP server 骨架、docs/wiki | ✅ 衍生基础，详见 [THIRD_PARTY.md](../THIRD_PARTY.md) |

## 性能数据（本机实测，persistent 后端）

| 动作 | 优化前（每次新起 powershell） | 优化后 hot | 提升 |
|---|---|---|---|
| health | ~540ms | **6ms** | ~90× |
| list_windows | ~600ms | **44ms** | ~14× |
| tree (depth 2) | ~585ms | **103ms** | ~6× |

手段：
1. **persistent 后端**：MCP server 保活一个 `powershell -Persistent` 进程，
   JSON 行协议；超时/崩溃 → kill + 下次调用懒重建（隔离性不丢）。
   首个调用 cold ~500ms（进程+程序集+首次编译），之后稳定 6~100ms。
2. **C# P/Invoke 预编译 DLL 缓存**：按源码 hash 命名存 `%TEMP%`，
   重启进程免现场编译（~300-500ms/次 → 0）。OCR 助手同机制。
3. **截图减重**：`captureWindow`（PrintWindow 窗口裁剪，非前台窗口也能抓）+
   `maxWidth` 降采样（默认 1600px）+ `imageScale/origin` 供模型换算坐标 +
   30 分钟自动 GC。全屏 3.8MB → 窗口裁剪 91KB。

## 测试记录（2026-07~08，Windows 11 25H2 26100）

- `--self-test` ✅（persistent 模式、UIA 树、截图，22 工具）
- MCP 协议三件套 ✅（initialize → tools/list → tools/call）
- **端到端输入 ✅**：记事本激活 `activated:true`、聚焦 `focusedControl:Document`、
  文本写入（clipboard/sendinput）并 `find` 读回命中
- **窗口裁剪截图 ✅**：`captureWindow:true` 走 `method:printwindow`，
  1962×1265 → 降采样 **91KB**，带坐标映射
- **坐标校准 ✅**：`move` 到 (200,200)/(1000,500)/(3000,800) 实际落点 ratio=1.000
- **后台 dispatch ✅**：PostMessage 点击真实打开记事本菜单（UIA 验证）；
  WinUI 丢 WM_CHAR 的场景如实 `verified:false`
- **homing ✅**：窗口移动 (+186,+86) 后旧坐标点击补偿 `homed:{dx:186,dy:86}`
- **failsafe ✅**：鼠标贴角 500ms 后输入被拒（EMERGENCY STOP），物理移开恢复
- **identity guard ✅**：同名窗口被替换后拒绝动作
  （`identity_changed: HWND ... -> ..., PID ... -> ...`）
- **OCR ✅**：中文界面识别 + 屏幕坐标词框 + query→控件回查
- **set_value ✅**：UIA ValuePattern 直接替换 30 行文档
- **wait_for/close_window ✅**（close 对 WinUI 应用不弹保存框，见上）
- **环境干扰记录**：本机网易 UU 远程/GameViewer 会把窗口拖到屏幕外
  （-31991,-31888）甚至静默关闭——UIA 对屏外窗口仍可操作，工具链不受影响

## 环境/平台事实

- 开发/测试机：Windows 11 build 26100（25H2），PowerShell 5.1.26100.8655
  （ANSI 代码页 936，无 BOM 的 UTF-8 脚本会被按 GBK 解析——所有 .ps1 带 BOM）
- 虚拟屏 5120×1440 @ (0,0)，主屏 2560×1440，中文 UI
- WinMetadata：`C:\Windows\System32\WinMetadata`（每命名空间一个 .winmd，
  无统一 Windows.winmd；24H2+ 的 Graphics 系合并进 Windows.Graphics.winmd）
- 当前候选版已移除不可编译的 WGC 实现；不再承诺 WGC 回退。


## 2026-10-13：Issue #18 缓存观察与响应诊断

逐节点缓存配合惰性 TreeWalker 保留节点/深度上限；RuntimeId 用 GetCachedPropertyValue(RuntimeIdProperty)，full 的 value/patterns 同样缓存。新增时间预算、部分树诊断、WM_NULL 响应探测、激活失败 warning 和 element_info 详细度参数。回归覆盖确定性 Provider、实际 WinForms/Chromium 及人为阻塞后的恢复。新评论脚本的异步 stdout/stderr 读取修复有效，但 A/B 每节点耗时分母不同，不能直接引用 7.7 倍加速；API 调用计数也不等同于直接测得的 COM 往返次数。原报告的网易云特定版本尚待复测。

可运行 npm test；独立实机夹具命令为 node test/uia-chromium-smoke.mjs <结果目录> 与 node test/uia-native-smoke.mjs <结果目录>。Chromium 基线比较可指定 WCU_BASELINE_ROOT 为旧版本 checkout，使用相同 raw/full 或 raw/compact、节点与深度参数，并交换运行顺序。

## 2026-10-14：0.3.0 观察与动作验证

新增原生 screenshot，默认 OCR、坐标输入、窗口管理和激活使用 Win32 元数据。空的稀疏/截断 find 自动补 OCR，候选明确带来源；文字缺失时保留识别行。type_text 默认保留前一步点击建立的焦点。wait_for 可等待窗口、UIA 控件或实际 OCR 文字；发送动作与观察到条件分别报告 sent/observed，拒绝激活为 unconfirmed。输入参数由 tools/list 的同一份 schema 校验及应用默认值。树结果使用紧凑 JSON，排队请求从发送时开始计时，树 watchdog 为遍历预算加 10 秒；超时错误可附新 worker 获取的独立截图。

RuntimeId 使用最多 6000 条、5 分钟的观察注册表，校验 HWND/PID 和显式目标。剪贴板格式在覆盖前读取、finally 恢复；drag 保证 release，drag/scroll 检查输入返回值，SendKeys 字面特殊字符转义。

本机 PowerShell 5.1 与 7 各通过 17 项隔离回归，包括真实 WinForms、强制无障碍 Chromium 和不暴露文字控件的 canvas。WinRT OCR 的真实验证在 5.1 路径；7 路径覆盖截图、UIA 与确定性 OCR 协议，不宣称其 WinRT OCR 支持。

专属 Windows 11 Home China 22621.4112 虚拟机，PS 5.1.22621.4111、2560×1600、DPI 144，默认启动网易云 3.1.41.205529。最终候选通过官方 Cordis/ToolRuntime/MCP bridge 完成 OCR 定位搜索框、点击、输入“晴天”、回车，并在同一次结果截图的 OCR 中读到“单曲”和“周杰伦”；点查询返回的 RuntimeId 可再次解析。文本、16×16 Bitmap 和 FileDrop 在真实剪贴板输入后均恢复。每次工具调用前后原生响应探测通过。

占位文字会轮换，页面和建议项异步加载；验收使用同一观察中的坐标及结果页文字，不能仅把建议项出现视为搜索完成。此测试无模型参与、未验证播放，原帖所述应用卡死仍未复现。新版本保留零运行时 npm 依赖和 PS 5.1；未捆绑视觉解析模型。

## 0.3.1 完整截图复测（2026-10-14）

同一专属 VM 和官方 Cordis/ToolRuntime/MCP bridge 中，0.3.0 的网易云搜索结果截图复现了 PrintWindow 成功返回但下半部分纯白，延后的第二次 OCR 截图甚至只保留顶部。独立屏幕采集显示歌曲列表、左侧菜单和歌单均已完整绘制；独立 PowerShell 进程的 PrintWindow 也能取得完整图。因此只确认长驻调用链中的 PrintWindow 结果与真实桌面不一致，不把该现象归因于未加载完成，也不宣称已定位 CEF/GDI 内部原因。

0.3.1 在窗口完全位于虚拟桌面范围内、确为前台且上方无相交可见窗口时，优先采集真实屏幕像素；采集后再次检查前台、层级和窗口位置。发生竞态则舍弃该图并走原窗口采集链。后台、遮挡、最小化或离屏目标不进入此优先路径。已检查的屏幕裁剪返回 method:screen-region、occludedPossible:false；最终屏幕回退仍标记 true。此策略无需安装额外 SDK 或模型。

两次 0.3.1 冷启动搜索均通过，包括真实文本/Bitmap/FileDrop 剪贴板恢复、所有工具调用前后的原生响应探测。每次最终和延后 OCR 图片均完整显示下半部分，真实 OCR 可读到“本地音乐”“歌单”和歌曲条目。原环境的 WGC 编译不可用也已记录；PrintWindow 失败和 WGC 不可用后的屏幕回退、焦点/位置竞态、缩放和图片下半部分保留由合成像素契约覆盖。该契约没有操作用户桌面。


## 0.4.0 工具上下文与按需加载（2026-10-14）

Issue #24 原版 tools/list 序列化为 43,495 字符。保留全部执行定义与约束，只压缩公开说明；精简模式 9 个常用工具加发现入口为 9,046 字符，全能模式 23 项桌面工具加发现入口为 20,259 字符。分别减少 79.2% 和 53.4%，不等同于模型无关的 token 比例。

发现入口可列出能力、单独读取原始完整契约、加载/卸载及恢复默认列表，标准 MCP list_changed 通知同步客户端。DSH 配置适配器提供 lite/full 选择，并保留官方桥的连接生命周期和取消机制。MCP server 仍无第三方运行时依赖；适配器消费宿主现有的 optional peer 包。

本机 PowerShell 5.1 与 7 各通过 19 项隔离回归，包含发现不启动后端、未知名称原子拒绝、完整 schema 约束一致、幂等加载、通知、调用及 reset。Node/Electron 配置解析与子进程启动通过。在 DSH Desktop 自带的 Cordis 4.0.4、ToolRuntime 0.2.0-rc.2、MCP bridge 0.2.0-rc.2 中验证了发现、加载注册、真实 wait 调用及卸载移除。配置 schema 的双语模式选项和默认值经过真实 Schemastery 校验；未把配置 schema 检查当作设置页面截图验证，也没有模型参与。

加载状态仅属于 MCP worker，不覆盖用户保存的 mode；卸载不会清除对话历史。其他客户端若不刷新工具列表需手动刷新、重连或使用 full。参数错误依然在执行前拒绝。


## 0.4.2 Desktop 设置与接管提示（2026-10-18）

修复 #29 的包入口发现、客户端依赖和现代 Config/volatile 表单路径，使用官方 bridge；真实 Desktop 已验证独立入口、保存和重启持久化。实现 #28 的可见接管反馈，停止采用物理 Esc／录制快捷键和显式恢复，普通输入不自动退出。原生透明层保留系统光标，默认允许远程捕获，并按活动显示器变化重建。实际三块 2560×1440 屏幕的窗口边界和采集通过，用户在 UU 虚拟屏幕中确认提示条与鼠标标识均可见。

Windows 回归由专用输入夹具和测试事件验证停止、取消与收尾，不向用户桌面发送测试点击或按键。动态显示器新增、分辨率变化、移除和重连通过测试入口驱动真实重建逻辑；实际远程验证覆盖现有三屏布局。完整发布验证与 CI 结果见 v0.4.2 Release。

## 2026-10-25：Issue #50 Chromium 网页的无障碍树

结论：Electron 窗口读不到网页控件，有两个原因，修好一个还不够。第一，Chromium 要等 UIA 客户端读取页面根节点的属性，才会构建网页的无障碍树。第二，网页放在六层以上没有名字的 views 布局 Pane 下面，默认深度根本走不到。

测量环境是 Electron 44.0.0（Chromium 152）、Windows 11 26200 和 PowerShell 5.1，夹具不强制打开无障碍。

- 冷窗口在 control 视图里只有窗口外框和 views 布局层，共 14–15 个节点。raw 视图里，`Chrome_RenderWidgetHostHWND`（名字是 Chrome Legacy Window）下面挂着一个空的 Document，也就是页面根节点；control 视图把这个空节点过滤掉了，所以普通遍历一般碰不到它。
- 真正起作用的是读取页面根节点的属性，比如 ControlType。只导航（RawViewWalker.GetFirstChild）不会触发，只读 renderer 自身那个 Pane 的属性也不会。issue 里的 `WM_GETOBJECT(UiaRootObjectId)` 就是 `FromHandle` 本来会发的消息，并不是关键。`FindAll` 能触发，是因为托管 `FindAll` 默认按 control 视图过滤，要读每个节点的 IsControlElement；但它没有上限，大页面上一次调用可能很长，而且第一次总返回 0。
- 读取之后，页面树 50–450 ms 到达：普通页面约 50–150 ms，约 6000 个节点的页面约 300–430 ms。旧的根节点随即被替换，从之前拿到的元素继续导航会一直是空的，所以每次探测都要重新 `FromHandle`。
- 页面加载之前没有 renderer 子窗口；加载后第一次探测约 0.1 秒就绪。刷新页面会换一个新的 renderer HWND，但无障碍模式保留，新窗口一探测就有内容。用 `sendInputEvent` 连续 51 秒只发输入、不调用无障碍 API，页面树没有被关掉。真实系统输入没有测，所以每次观察仍会重新探测。
- 不预热、只做深遍历时，结果不确定：4 次里 2 次在 0.3 秒内出现内容，1 次 4 秒内都没有，还有 1 次遍历卡住约 73 秒之后才出现。这正是改成显式预热的原因。
- 深度：control 视图里页面根节点在第 8 层（Window → RootView → NonClientView → WinFrameView → ClientView → View → View → View → Document），按钮在第 10 层以下。所以 main 即使用 `--force-renderer-accessibility` 强制打开无障碍，默认的 tree 也只有 9 个节点，find 找不到按钮，snapshot 只有 7 个节点；只有手动传 `maxDepth: 12` 才有 78 个节点。CI 原来的 Chromium 冒烟测试全部显式传 12，所以一直没测出来。

实现方式：做窗口范围的观察之前，对每个可见的 renderer 子窗口（最多 8 个）读一次页面根节点的属性，再等网页树出来。每次调用最多等 1.5 秒，并且不超过 `treeTimeoutMs` 的一半；状态按 renderer HWND 记录，一直空着的 renderer 在 30 秒内的后续观察里继续尝试，之后不再等待。renderer 无响应（WebView2、CEF 的 renderer 可能属于别的进程）时不进入 UIA；读取被拒绝（比如提权窗口被 UIPI 拦截）时也不等待。在窗口范围的树里，没有名字的 Chrome Pane 不计入 `maxDepth`，最多额外 16 层；返回的 `depth` 仍是实际层级。桌面范围既不预热，也不改深度计法，避免某个网页占满整个桌面概览的节点预算。

修复后的实测：
- 同一个夹具，第一次按默认参数调用 `accessibility_tree` 就返回 78 个节点，预热等了 71 ms；find 返回 UIA 结果，snapshot 52 个节点。
- ChatGPT/Codex 桌面版（Chromium 156，页面树事先已经打开）：默认 tree 从 13 个节点（只有标题栏按钮）变成 67 个，find 按钮从 3 个变成 31 个。
- 用独立配置目录启动的 Edge 155 和 Google Chrome 155：第一次观察分别预热 90 ms 和 100 ms，读到网页按钮。Chrome 的顶层窗口下有 3 个 renderer 子窗口，其中 2 个隐藏，所以只取可见的这一点是必要的。issue 说 Chrome 预热后仍然没有内容，在这里没有复现。
- WebView2：用 Office 自带的 WebView2 SDK 搭了一个 WinForms 宿主（运行时 155）。renderer 属于另一个进程 msedgewebview2，页面根节点在第 11 层。main 两次读取都只有 16 个节点；修复后第一次观察预热 81 ms，读到网页控件。
- CEF 走同一条代码路径，但本机没有可见的 CEF 窗口，没有实测。issue 提到的透明点击穿透窗口，renderer 的树不会挂进父窗口，这次也没有处理。

## 2026-10-25：少接管（#45 第 2 项）

目标是同一个桌面里少打扰用户：能在后台完成的步骤不动鼠标、不切前台、不用剪贴板；必须用真实鼠标键盘时只借用前台，用完还回去。设计和更早的探针记录在 #45 的进度笔记里，下面是这一轮在本机（Windows 11 26200、PowerShell 5.1、WinForms 与 Electron 44 夹具）核实过的事实。

- .NET 托管 Win32 代理（PS 5.1 里 Win32/WinForms 控件靠它们出现在 UIA 树里）的 Invoke、Toggle、SetValue、Expand、Collapse、Select、Scroll、SetFocus 都会把窗口切到前台；ListView 项的 Invoke 是一次真实的鼠标双击。Chromium 的 UIA 实现也一样，只有 ScrollIntoView 不切前台。所以 UIA 模式调用包了一层守卫：调用后前台或鼠标被改了就还回去。
- BM_CLICK、EM_REPLACESEL、WM_VSCROLL 发给 WinForms 控件，前台不变，鼠标不动；跨进程的 EM_REPLACESEL 能写入，TextChanged 照常触发。
- 还原前台：本线程用 AttachThreadInput 加入前台线程的输入，再 SetForegroundWindow，每次都成功，不需要按 Alt。下拉框展开后立刻还原前台，下拉列表会被关掉，所以目标线程处于菜单模式（GetGUIThreadInfo 的 GUI_INMENUMODE 等标志），或者出现了动作之前没有的弹出窗口时，不还原。
- 每个线程有自己的焦点：窗口在后台时，GetGUIThreadInfo 仍能读到它线程里的焦点窗口；从没激活过的窗口，焦点是 0。WinForms 在自己的线程里调用 Focus() 会设好线程焦点，窗口不会到前台。后台打字就靠这一点找到要写入的输入框。
- 跨进程发 EM_GETSEL（wParam、lParam 都是 0）给 WinForms 输入框，只返回了选区起点：光标在第 13 个字符后时返回 13，不是打包的起点和终点。后台打字的核对因此不读选区，改为比较文本长度，或者读回的值里包含刚写入的文字。
- WindowFromPoint 会跳过分层且鼠标穿透的窗口（DSH 自己的提示层），所以落点检查不受提示层影响。
- 读屏、读控件树和后台元素操作走安静租约，不启动接管助手。需要真实输入的一步，后端在发出任何输入之前报 WCU_NEEDS_INPUT，服务再带提示重跑这一步。宿主按同一个 isQuietCall 判断这一轮要不要亮提示，所以一轮里只有读屏和后台操作时不亮。

测试：less-takeover-contract 用假 API 覆盖借用、归还和各种保留前台的情况；uia-native-smoke 在第三块屏的 WinForms 夹具上验证 BM_CLICK、EM_REPLACESEL、后台 type_text、WM_VSCROLL 和跟随观察，夹具全程不到前台。带上宿主轮次标识的直接探针确认：同一轮里不指定窗口的 wait_for 和控件树读取跟着 DSH 刚操作的窗口，下一轮回到前台窗口。

上一个会话里 uia-native-smoke 报过几次“找不到目标窗口”，后来复现不了。查得到原因的几次，都是重跑时复用了同一个测试目录：上一轮在 finally 里写下的 quit 命令还在，夹具一显示就自己关了。现在测试开始前先删掉这个文件。最早那次失败的输出没有留下，原因没有确认；之后的多次运行（包括重新编译原生 DLL 后的第一次）都通过。

## 2026-10-25：浏览器选择与使用登录状态

用户定下：浏览器操控用哪个浏览器由用户选，默认跟随 Windows 的默认浏览器；可以打开“使用我的登录状态（cookies）”，默认关闭；打开时设置页要说清楚去浏览器里开什么、有什么风险。下面是做这一项时实测到的事实，都用无头的临时配置测，没碰用户自己的浏览器。

- 默认浏览器：Windows 11（26200）把当前选择放在 `HKCU\…\UrlAssociations\https\UserChoiceLatest\ProgId` 的 `ProgId` 值里，`UserChoiceLatest` 本身只有 `Hash`；旧的 `UserChoice\ProgId` 也还在。这台机器两处都是 `MSEdgeHTM`。插件先读前者，再读后者，`reg.exe query … /s` 一次读完，约 60 毫秒。
- Chrome 155 和 Edge 156 的 `chrome://inspect/#remote-debugging`、`edge://inspect/#remote-debugging` 都有 “Allow remote debugging for this browser instance”（复选框 `#remote-debugging-enabled`），说明文字是：打开后外部程序可以申请完全控制浏览器，包括读取保存的数据、Cookie 和网站数据。
- Edge 156 上勾选后写入 `Local State` 的 `devtools.remote_debugging.user-enabled: true`。不带任何调试参数重启，Edge 自己在 127.0.0.1:9222 开调试端口并写 `DevToolsActivePort`，所以只需勾一次。
- 客户端连这个端口时，WebSocket 握手 8 秒没有回应。无头模式没人能点允许，和 Google 文档说的“每次连接都要用户确认”一致；允许提示本身没测。
- Edge 做专用浏览器时，标签页在 `Target.createBrowserContext` 建的隔离上下文里，窗口工具栏不显示账户头像，蓝色窗口框和标签图标正常，窗口不抢前台。临时配置在磁盘上仍被 Edge 自动登录了微软账户，浏览器关闭后随配置一起删除。

做法：
- `browserApp` 决定专用浏览器用哪个程序；默认浏览器不是 Edge 或 Chrome 时，按 Chrome、Edge 的顺序找。选 `custom` 时用 `browserPath` 填的程序（经 `WCU_BROWSER_EXE` 传给服务端）：带 Firefox 应用 ID 的按 Firefox 系启动，其余按 Chromium 系启动；路径为空时按 `default`。设置页的“检查”走 `mcp/browser-check.mjs`。
- `browserSignIn` 打开后，`new-tab` 才去连用户正在用的那个浏览器（只看稳定版的用户数据目录），在它的默认上下文里后台开标签页。只有这些标签页加 DSH 图标和小箭头，用户原来的标签页不注入任何脚本。连接最多等 30 秒，等不到或被拒绝时，标签页改在专用浏览器里打开，结果带 `signedIn: false` 和 `signInNote`，说明原因和开启方法；之后一分钟内不再重试，直接退回。
- 连上后不主动断开，免得每个任务都要用户再允许一次；代价是连接期间浏览器一直显示受自动测试软件控制的提示。
- 关闭时插件完全不连用户的浏览器，即使它开着远程调试。原来“发现所有浏览器的 DevToolsActivePort 就连”的实验路径（Chrome、Edge、Brave、Chromium 各渠道）去掉了。

测试：新增 `browser-signin`。用一个临时无头浏览器扮演用户的浏览器：先让它带上夹具网站的 Cookie，再把它的 `DevToolsActivePort` 放进假的 LOCALAPPDATA 下 Edge 的用户数据目录。覆盖打开时标签页开在它里面并带 Cookie、关闭时不连也不列出、选了 Chrome 但 Chrome 没开远程调试时退回、浏览器一直不回应握手时等待有上限并在一分钟内不再等待。

## 2026-10-25：记住登录（取代连接用户自己的浏览器）

用户试了上一节的做法后说：开了 cookies 以后每次都还要在浏览器里点允许，太麻烦，要一次配置到位。查证：Chrome 的说明里，`chrome://inspect/#remote-debugging` 这条路每次连接都要用户确认，用来防恶意程序，没有记住选择的选项，也没有能跳过它的策略。Playwright 的浏览器扩展靠令牌免去确认，但扩展上架前只能用开发人员模式加载，Edge 会一直提醒，调试期间每个标签页顶部还有提示条。用户在“DSH 浏览器自己记住登录”和“装 DSH 扩展、用现有登录”之间选了前者；Playwright MCP 和 Chrome DevTools MCP 默认也是这样做的。

实测（Edge 156，临时目录，没碰用户自己的浏览器）：
- 带 `--remote-debugging-port=0` 的非默认配置：普通 Cookie 在 `Browser.close` 正常退出后保留，会话 Cookie 不保留。
- 加 `--restore-last-session` 后会话 Cookie 也保留。有窗口模式配合 `--no-startup-window` 不恢复旧标签页；无头模式会恢复，启动前删掉配置里的 `Default\Sessions` 就不恢复，会话 Cookie 照样在。
- Cookie 写入 1 秒后强杀浏览器，这个 Cookie 就丢了：浏览器每 30 秒才写一次盘，正常退出时才立刻写。强杀后 `DevToolsActivePort` 留在配置里，`profile.exit_type` 是 `Crashed`。
- Edge 会把新配置自动登录到 Windows 的微软账户，带上约 19 个微软网站的 Cookie。在配置里预先写 `signin.allowed: false` 没有用（Edge 启动后改回 true），换成非默认的配置目录（`--profile-directory`）也一样。

做法：
- `browserSignIn` 打开后，专用浏览器用 `agent-browser\kept-<edge|chrome>` 这个保留的配置，标签页放在配置自己的上下文里，不再建隔离上下文。插件不再连用户自己的浏览器，`WCU_BROWSER_CONSENT_MS`、`signedIn`、`signInNote` 都去掉了。
- 服务因输入关闭而结束时，先 `Browser.close`，最多等 3 秒再收尾。查出一个旧问题：浏览器正常关闭时会先断开调试连接，lane 一收到断开就立刻结束浏览器进程，所以空闲关闭和服务结束都来不及写 Cookie。现在断开后先等 3 秒，浏览器还在才结束它。
- 保留的配置里还有 DSH 浏览器在跑时（另一个服务的，或服务结束时没关掉的），接上它，不再启动第二个：第二次启动只会把窗口交给已有的浏览器然后退出。`dsh-server-pid` 记下负责关闭它的服务；那个服务还活着时，后来的服务只共用、不关闭。连不上的端口文件先删掉。
- 路由说明：遇到登录页时，请用户在 DSH 浏览器窗口（蓝框）里自己登录一次，不代填密码和验证码；“显示浏览器窗口”关着时先请用户打开。带登录时发送、发帖、购买、删除、改账户设置前先问用户。

测试：`browser-signin` 改写，全程无头。第一个服务登录后退出，第二个服务启动的浏览器里仍是登录状态（含会话 Cookie），也没有恢复旧标签页；服务被强杀后留下的端口文件不影响下一次启动；第二个服务共用正在跑的浏览器，它结束时不关浏览器；开关关闭时每次都是空白配置；用户浏览器的 `DevToolsActivePort` 在两种设置下都不列出、不连接。


## 2026-11-04：#58 / #62 的代码调研与本地批量动作对照

实际读取了 OpenGCUA 的 README、`packages/harness/examples/osworld/maiui_agent.py` 与 `maiui_code_agent.py`。代码动作示例只负责生成、解析 `code_exec`，宿主承担执行；提示要求只合并不需要中间观察的动作，遇到依赖未知结果的决定先停下，截图按需请求。示例的“关闭批量”检查主要看顶层语句数，不是通用脚本沙箱。因此本插件采用明确的动作数组，继续调用原来的动作入口和检查；DSH 已有的代码运行能力可以循环调用这些受保护的接口，不额外开放任意脚本操控鼠标。

来源：
- https://github.com/Tongyi-MAI/OpenGCUA/blob/main/packages/harness/examples/osworld/maiui_code_agent.py （读取时 blob `1203bce55f60fe70594cf625c591435ea6ddbb38`）
- https://github.com/Tongyi-MAI/OpenGCUA/blob/main/packages/harness/examples/osworld/maiui_agent.py （blob `9ae7c99f482c7ea1338653a973a66d479c153365`）
- https://github.com/Tongyi-MAI/OpenGCUA （README blob `266d2fc89c5212a30db72eabee9fbaecd2bc65f9`）

README 的 45.3→64.9、步骤减少 53% 是八模型、相对 GUI+batch 的完整系统结果；同 GUI+CLI 条件下代码动作的 +6.1、步骤减少 14.8% 是三模型均值。这里没有复现 OSWorld，也不把这些数当作本插件收益。

`test/batch-browser.mjs` 用真实无头 Chromium 和本地确定性页面，对相同填表与“晴天”搜索计划分别执行单步和批量，核对最终字段、勾选和结果文字一致。初次专项结果：填表 5→1 次 MCP 调用，响应体 3096→1651 bytes；搜索 2→1 次调用，响应体 1243→1370 bytes。后者因最后返回完整观察，数据略增，说明不能把少往返等同于更少 token。本地动作执行时间约 2 秒和 0.8 秒，差别在测量波动内；没有调用模型，未测用户网络/推理延迟，也不是对真实网易云音乐流程的测试。每次完整回归保留当次原始 JSON。

新增测试还验证：错误、导航、对话框、新窗口、未确认输入后不继续；用户禁用动作不能借 batch 执行；后续步骤参数非法时整批不开始；取消保留完成前缀；并发调用不能插入批量动作。

## 2026-11-04：#61 / #63 的实现边界

用户本地安装后报告浮窗连续缩放留下边框和关闭按钮残影。真实窗口测试通过临时关闭 `ControlStyles.ResizeRedraw` 重现：连续增大后标题区出现 1524 个多余蓝色像素；启用完整重绘后为 0。测试还执行 40 次往复缩放、最小/最大尺寸、滚轮和原生关闭按钮，截图仅包含测试窗口与合成背景。`progress-reading.mjs` 检查阅读位置保持和回到底部后的跟随。正文采用原生只读 RichTextBox 及强制竖向滚动条，设置紧凑的 12 pt 行距、0 段前/段后间隔；标题和底部提示保持固定，拖动只作用于标题栏。修正非激活窗口的滚轮路由，锁定仍鼠标穿透。去除所有“最近”界面标签。切换锁定只回写锁定字段，不再把角落预设变成自定义几何。

浮窗默认 `progressOverlayMode: source`，直接转发输出，不进入 LLM 服务。用户选择 `summary` 后，`progress-summary.mjs` 从当前会话 `requestHeader().config` 取得精确 provider/model，通过宿主 `llm.prepareCall` 发起独立辅助请求；选择支持的最低思考等级（旧版服务不支持选择回调时沿用其默认）。仅输入当前步骤、工具名、结果状态及最近的限长文字，不发送截图、工具参数或完整对话。无模型路由时回退原文，不猜测全局默认模型。每 10 秒最多一次，输出上限 192 token，8 秒超时，切步、换轮、关闭、改回原文与卸载时丢弃旧结果并取消请求。辅助结果不写入对话事件，宿主对话面板的 token 统计可能不包含这项辅助用量，以模型服务的实际用量为准。`test/progress-summary.mjs` 验证零调用默认值、限频、取消与失败回退，另在真实 DSH LLM 服务上注册本地假适配器验证请求契约；没有产生付费 API 调用。

用户浏览器连接采用独立的默认关闭开关，列举只读文件，连接入口显式握手。测试使用无响应 TCP 端点验证超时/取消不重连，再以计数 TCP 代理连接任务自建的真实无头 Chromium，验证成功连接与断开后浏览器仍存活；没有连接用户的日常配置。浏览器真实的“允许”界面仍需要用户手动确认。

进度浮窗按用户要求默认打开，可关闭。设置项进入同一 Config 与设置页，原生拖动、缩放、锁定、关闭写回 DSH 设置服务；用本机 DSH Desktop 0.2.1-rc.2 的真实 SettingsForms、ConfigEditor 接口和隔离配置验证菜单及运行时配置双向同步，没有修改用户实际 profile。文本来自宿主 `assistant/chunk` 事件的已输出内容，按会话、轮次过滤并截断缓存；不伪造模型未提供的思考。浮窗不会单独启用桌面 Esc，但用户配置的锁定快捷键可切换调整模式。位置变化只在拖动/缩放结束时写回，带原配置条件，拒绝覆盖较新的菜单设置。

## 2026-11-04：用真实会话回放检查浮窗

做法：取一次真实 DSH 会话（“打开浏览器搜索晴天并下滑到底”，10 步、38 秒，模型 deepseek-flash）的事件日志，按原时间把步骤开始、思考文字、工具调用和轮次结束依次交给真实的 `installActivity`、`TakeoverControl` 和原生浮窗，窗口放在屏幕外，每 0.5 秒用 `test_render_progress` 存一帧。不发送输入，不调用模型；总结模式用标明“假总结”的替身，延迟 2.2 秒，另跑一遍替身失败的情况。

改前看到的问题：
- 每进入新的一步就清空，正文在“等待 DSH 输出…”和上一步几行英文思考之间来回跳；两个只看截图的步骤整步都是“等待 DSH 输出…”。
- 第一次调用工具前的思考（模型说明要做什么）没有显示，因为那时还没有占用记录。
- 副标题直接显示 `set_value` 这类工具 id；`type_text`、`keypress`、`set_value` 等没有中文名。
- 轮次一结束浮窗立即消失，最终回复只在流式输出的几秒里出现过半截。
- 360×240、150% 缩放下正文只有 4 行，跟随底部时顶行常被切掉半行；锁定时底部提示行再占一行。
- 总结模式按步骤清空并取消在途请求，最少 10 秒才发一次；这次会话的步骤只有 1–4 秒，总结基本出不来，期间显示英文原文。

改动：
- `activity.mjs` 为每轮记录步骤历史（最近 24 步，旧步骤留末尾 400 字，当前步 1200 字）和动作名；动作名只看工具名和调用结构（`new-tab`、`:address`、batch 的步数和动作种类），不读输入值。第一次调用工具前的文字按会话、按轮暂存在内存里，这一轮开始用电脑时并入第一步。轮次结束后保留 20 秒（`lingerUntil`），不占用系列、不显示接管提示、不挂 Esc。
- `progress-summary.mjs` 以轮为单位：一次只发一个请求，新的一步不取消也不清空；首条约 1.5 秒后，之后最多每 10 秒，结束时再发一次结果总结（会替换在途的普通请求）；输入为步骤历史，限 2400 字符。
- 原生窗口：步骤小标题；“已完成 · N 步 · 用时”/“已停止”/“出错”；只显示整行；锁定时用锁形图标代替不能点的关闭按钮，并去掉底部提示行；去掉 Markdown 记号和段间空行；文字加阴影；结束时回复比窗口长就从回复开头显示；没有可滚动内容时不画滚动条。

改后同一段回放：步骤之间不再出现“等待 DSH 输出…”，结束后 20 秒内看得到“已完成：我打开了一个新的浏览器标签页，在必应上搜索「晴天」，并一直下滑到页面最底部。”。总结模式在 41 秒里发出 5 次请求（4 次过程、1 次结果），每条一直显示到下一条出来；替身失败时显示操作步骤，结束后显示回复开头。替身只验证时序和显示，总结文字的质量要在真实 DSH 里看。

真机核对（同日，本机 DSH Desktop 2.0.18 / 宿主 0.2.1-rc.2，AI 总结模式）：浮窗出现在主屏右上角（360×240 物理像素，150%，鼠标穿透），7 步 17.7 秒；3.2 秒出第一条总结，结束后 0.8 秒出结果总结，保留 20 秒后收起，时序都对。但记录到的进度数据里每一步都没有思考文字，结束时也没有回复，总结只能复述动作名（“已找到浏览器或窗口，正在继续处理第 2 步。”）。原因：DSH 0.2 的流式输出走 `agent/assistant-stream` 帧（`{agent, frame}`，frame 为 start/chunk/end，轮次和步号只在 start 帧里），会话事件里没有 `assistant/chunk`；此前的实现和测试都按 `assistant/chunk` 写，测试用的是自造事件。这也解释了用户上午实测时觉得浮窗“体验不好”：原文模式下几乎只看得到状态行。改为监听 `agent/assistant-stream`（按 attemptId 对应轮次和步号；outcome 为 abandoned 的尝试在同一步重试时清掉文字），旧事件保留兼容；回放脚本改发真实帧格式。总结输入增加本轮第一段思考（最多 300 字），提示词改为说清在做什么事、已完成什么、正在做什么，不写工具名、坐标、元素编号和步骤编号。

## 2026-11-06：DSH 0.2.2 的条目形状、batch 的最后一步、控制目录（0.5.5）

- #72：DSH 0.2.2-rc.1（cordis 4.1.0、cordis-plugin-loader 1.1.0）的 Loader 把 `ctx.registry.plugin()` 的返回值存进 `entry.fiber`，那是 `Object.create(fiber)` 包出来的对象；0.2.1-rc.2（loader 1.0.6）存的是 `.ctx.fiber`，也就是插件自己的 fiber。宿主的 dsh-settings 0.2.2 也改成了 `entry.fiber.ctx.fiber`。插件原来用 `entry.fiber === ctx.fiber` 找自己的条目，在 0.2.2 上必定找不到，所以每次拖动浮窗后都每 250 毫秒报一次错。用隔离 profile 和真实宿主模块实测：0.5.4 在 0.2.2 上 10 秒记 39 条错误，布局没有存下；修复后两个宿主都在 140–170 毫秒内写进 `cordis.patch.yml`。现在先用 `ctx.fiber.entry`，再按 fiber 或 `entry.fiber.ctx.fiber` 比较；保存失败从 0.5 秒起翻倍退避到 60 秒，同一错误一分钟一条（`limitedErrorLog`）。
- 0.2.2 的 `tools.execute` 改成批量接口（`{calls:[{id,name,arguments}]}`，返回 `results[].result`），而且要先加载执行器插件 `@deepseek-ai/dsh-tool-executor-native`；fiber 的实时配置在 `effectiveConfig`。`test/host-settings-integration.mjs` 两种都兼容，用 `node test/host-settings-integration.mjs <DSH 的 node_modules>` 分别对两个版本跑；0.2.1 的模块需要用 DSH Desktop 自带的 Electron（`ELECTRON_RUN_AS_NODE=1`）运行。
- #69：batch 在最后一步之后照样检查变化，以前会把“填表后点提交”的跳转记成失败，而 DSH 的 MCP 桥遇到 `isError` 直接抛错，工具调用记为失败。现在最后一步引起的变化写进 `afterLastStep`，中途的变化仍然停下。
- #71：cordis 4 停止插件时并行执行所有 dispose（`_unload` 里的 `Promise.all`），适配器的清理和 MCP 连接的关闭同时进行；服务进程每 250 毫秒读一次控制目录，读不到会调用 `fail()`，写 `state.json` 时又会把目录建回来。所以在 dispose 之后 1.5 秒和 6 秒各删一次，下次启动再清理遗留目录。

## 2026-12-01：运行中被删掉的控制目录（#115）、新对话默认关（#116）

- #115：`%TEMP%\dsh-wcu-control-*` 在 DSH 运行时被清理工具删掉后，服务进程 `syncInner` 每次轮询都读 `settings.json`，读不到就抛错，后面的活动、浮窗和进度同步整段跳过，`presentationError` 每 10 秒记一条。DSH 侧只在设置变化时写 `settings.json`，空闲时不写活动文件，所以目录不会自己回来。现在：缺文件时服务沿用上次读到的内容，只在 stderr 记一次缺失、一次恢复；`atomicJson` 写临时文件遇到 ENOENT 当场建目录再写；适配器每 2 秒 `readdirSync` 一次控制目录，把自己写的 `settings.json`、`host-ports.json`、`activity.json`、`background-desktop.json` 和 `.pipe-owner` 补回（`host-ports.json` 写回最后一次的内容）；服务自己写的 `state.json` 由服务补回，`user-tabs.json` 在下次同步标签页时补回，Hyper-V / 沙盒中继在主机侧副本缺失时重写。批准账本（`approval-grants.json`）不自己建目录：目录缺失时照旧 `WCU_APPROVAL_STATE_UNAVAILABLE`，等适配器写回 `settings.json` 时目录一起回来。`test/control-dir-recovery.mjs` 在改前代码上两处都失败；`host-settings-integration` 在真实宿主（0.2.1-rc.2）运行中删目录，约 2 秒恢复。
- #116：DSH 会话头里有 `createdAt`；子智能体的头里有 `parentSession` 和 `origin: "subagent"`，分叉出来的会话有 `parentSession`（`dsh-session` 的 `create` / `fork`）。适配器据此算“没在本对话选过时用什么”：有父会话就跟父会话当前的状态，否则看设置，`chatDefault: off` 且会话在 `chatDefaultSince` 之后建的才默认关。0.6.5 里子智能体的会话没有自己的选择，一律算开，父对话关掉操控管不到它，这次一并改了。会话投影的 `view(state)` 只拿得到状态本身（`dsh-session-projection` 里 `wire.view(state)`），算不出按会话而定的默认值，所以“默认关”时输入框旁的开关另外请求 `GET /session-tools`，用返回的 `defaultComputerUse` / `defaultBrowser`。按 `dsh-client-ui-conversation` 0.2.1-rc.2 的代码，新对话页（hero）在能输入时已经有 `sessionId`（没有会话时输入框是禁用的），`conversation.input.left` 照常渲染，所以发第一句话之前就能点开。定时提醒（`dsh-schedule`）绑定在建它的会话上，不会新建会话，所以“默认关”只影响之后新建的对话，旧对话里的提醒不受影响。
