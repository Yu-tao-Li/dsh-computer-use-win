# 第三方来源与衍生说明（THIRD_PARTY / Provenance）

本项目是 [cgissing/windows-computer-use](https://github.com/cgissing/windows-computer-use)
（MIT License，Copyright (c) 2026 cgissing）的**衍生作品（derivative work）**，
在其基础上做了 DSH 适配与大幅扩展。

## 来自上游的部分（保留其 MIT 版权）

| 部分 | 说明 |
|---|---|
| `mcp/server.mjs` 的骨架与工具 schema 基础 | MCP stdio 服务器结构、窗口目标参数约定 |
| `scripts/windows-uia.ps1` 的引擎核心 | UIA 树遍历、PrintWindow 截图 + 黑帧检测、SendInput 鼠标路径、窗口管理动作 |
| `docs/wiki/`（全部 6 个文件）的基础内容 | 源自上游的架构/安全/工具文档，部分已按 DSH 能力更新 |
| 部分设计决策 | DPI 感知顺序、SendInput ABSOLUTE 多显示器问题的规避思路 |

上游版权与许可：

> Copyright (c) 2026 cgissing
>
> Permission is hereby granted, free of charge, to any person obtaining a copy of
> this software and associated documentation files (the "Software"), to deal in the
> Software without restriction, subject to the conditions of the MIT License.

## 本项目新增的部分（Copyright (c) 2026 Yu-tao-Li）

- **DSH 集成**：`dsh.bundle` 打包、当前 profile 的包路径解析、精简/全能配置适配器、
  in-box `dsh-mcp-client` 桥接、`github:` 安装路径
- **持久化后端管理**：MCP server 侧的 JSON 行协议、懒重建、超时 kill
- **WGC 窗口捕获**：Windows.Graphics.Capture 回退（C# WinRT 助手 + 编译缓存 + 优雅降级）
- **OCR 回退**：Windows.Media.Ocr（C# 助手）+ 词框屏幕坐标换算 + query→控件回查
- **安全机制**：坐标 homing、角落物理急停（foreground 键鼠派发默认开启，`WCU_FAILSAFE=0` 可关闭；纯后台 UIA/PostMessage/隐藏桌面/网页通道沿用 DSH 停止键与取消信号）、identity guard、前台校验
- **输入增强**：`type_text` 三条路径（clipboard / sendinput-unicode / background WM_CHAR）
- **测试套件**：self-test / MCP 协议 / Notepad E2E / 功能综合 / 延迟基准
- CI（windows-latest）、发布材料（assets/、publish/、PUBLISH.md）

## 借鉴与致谢（仅设计思想与技术路线，未复制代码）

以下开源项目、DSH 生态插件与学术研究在设计阶段为我们提供了宝贵的架构思路、交互范式与实证依据，在此诚挚致谢。**所有对应功能均基于本项目零第三方运行依赖架构独立设计与实现，未直接复制任何外部源码。**

### 开源项目与工程实践

- 坐标 homing 与 failsafe 急停：参考 `desktop-touch-mcp` 的思路
- OCR 盲区回退策略：参考 `PeekabooWin` / `iris-mcp` 的思路
- 真实浏览器扩展通道、虚拟列表行身份校验与宿主解耦边界：参考 [Tencent/BrowserSkill](https://github.com/Tencent/BrowserSkill)（MIT）与 [alibaba/qz-browser-agent](https://github.com/alibaba/qz-browser-agent)（Apache-2.0）
- Windows 桌面混合控制层与 UIA 推测多步批处理：参考 [microsoft/UFO](https://github.com/microsoft/UFO)（MIT，含 UFO² 架构）
- 紧凑语义大纲、按需报错诊断与确定性动作后校验：参考 [ChromeDevTools/chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp)（Apache-2.0）、[vercel-labs/agent-browser](https://github.com/vercel-labs/agent-browser)（Apache-2.0）与 [remorses/playwriter](https://github.com/remorses/playwriter)（MIT）
- 零依赖网页纯净正文抽取启发式思路：参考 [kepano/defuddle](https://github.com/kepano/defuddle)（MIT）
- 单文件离线 HTML 回合战报呈现方式：参考 [web-infra-dev/midscene](https://github.com/web-infra-dev/midscene)（MIT）
- 声明式本地站点配方与只读站点工具探测：参考 [jackwener/OpenCLI](https://github.com/jackwener/OpenCLI) / [jackwener/BrowserMCP](https://github.com/jackwener/BrowserMCP)（Apache-2.0）与 [WebMCP-org](https://github.com/WebMCP-org/npm-packages)
- 多策略选择器稳定度评分与工作流脱敏录制：参考 [hamad501/pagewalk](https://github.com/hamad501/pagewalk)（MIT）与 Chrome DevTools Recorder
- Windows 桌面控件树裁剪、混合视觉/结构化定位与跨端协同参考：[CursorTouch/Windows-MCP](https://github.com/CursorTouch/Windows-MCP)、[trycua/cua](https://github.com/trycua/cua)、[browserbase/stagehand](https://github.com/browserbase/stagehand)
- DSH 社区插件工作台、零 Token 命令与防休眠交互参考：[omdsh-dev/DSH-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar)、[zhu1090093659/dsh-web-ui](https://github.com/zhu1090093659/dsh-web-ui)、[wuhobin/dsh-mcp-manage](https://github.com/wuhobin/dsh-mcp-manage)
- MCP 协议本身为开放协议（非本项目或上游的版权内容）

### 学术研究与安全/人机协同参考

- **数据流污点隔离与跨源能力升级门禁**：Debenedetti et al., *Defeating Prompt Injections by Design (CaMeL)*, SaTML 2026（[arXiv:2503.18813](https://arxiv.org/abs/2503.18813)）
- **桌面混合控制与推测多步执行**：Zhang et al., *UFO²: The Desktop AgentOS*, Microsoft Research（[arXiv:2504.14603](https://arxiv.org/abs/2504.14603)）
- **状态图检查点与有界安全回溯**：*BEAP-Agent: Backtrackable Execution and Adaptive Planning for GUI Agents*（[arXiv:2601.21352](https://arxiv.org/abs/2601.21352)）
- **局部裁剪放大与视觉 Set-of-Mark 定位**：Luo et al., *Visual Test-time Scaling for GUI Agent Grounding (RegionFocus)*, ICCV 2025（[arXiv:2505.00684](https://arxiv.org/abs/2505.00684)）；Lu et al., *OmniParser for Pure Vision Based GUI Agent*（[arXiv:2408.00203](https://arxiv.org/abs/2408.00203)）
- **人机协同交接（HITL）交互原语**：Huq et al., *CowPilot: A Framework for Autonomous and Human-Agent Collaborative Web Navigation*, NAACL 2025（[arXiv:2501.16609](https://arxiv.org/abs/2501.16609)）；Mozannar et al., *Magentic-UI: Towards Human-in-the-loop Agentic Systems*, Microsoft Research（[arXiv:2507.22358](https://arxiv.org/abs/2507.22358)）
- **确定性前后置校验、循环熔断、终态验收与写操作自愈红线**：Lee et al., *VeriSafe Agent*（[arXiv:2503.18492](https://arxiv.org/abs/2503.18492)）；Yu et al., *Vigil*（[arXiv:2612.08860](https://arxiv.org/abs/2612.08860)）；Bu et al., *GUI-RobustEval*, ICML 2026（[arXiv:2605.29447](https://arxiv.org/abs/2605.29447)）；Yuan et al., *OSWorld 2.0*（[arXiv:2606.29537](https://arxiv.org/abs/2606.29537)）；Wang et al., *Recovery Gone Too Far*（[arXiv:2611.19886](https://arxiv.org/abs/2611.19886)）

按 MIT 许可，以上衍生与再分发均被允许；本项目保留双方版权声明
（见 LICENSE）。

可选的本地视觉识别使用微软 OmniParser V2 的 V3 图标检测器、Florence 描述模型及处理代码。显式准备离线模型目录时会保存各自的许可证。标准符号模板在本机用已安装的 Segoe MDL2 Assets 字体渲染。[模型与许可](https://huggingface.co/microsoft/OmniParser-v2.0/tree/f55d0750e5b94db2125ef0b45b0fa4a85ddc59b4) · [Florence 配套代码](https://huggingface.co/microsoft/Florence-2-base-ft/tree/f6c1a25888ffc1d945ee8a1a77ac833c7303d46e)

按网站保留浏览器登录态（`mcp/public-suffix-list.mjs`）内置了 [Mozilla Public Suffix List](https://publicsuffix.org/list/public_suffix_list.dat)（含 ICANN 与 PRIVATE 分区），按 [Mozilla Public License 2.0 (MPL-2.0)](https://www.mozilla.org/en-US/MPL/2.0/) 许可使用与再分发。

设置页的客户端标志取自 [Lobe Icons](https://github.com/lobehub/lobe-icons)（`@lobehub/icons-static-png` 2.13.0），缩小后随客户端打包。Copyright (c) 2023 LobeHub，适用 [MIT 许可](LICENSE)。各品牌标志归相应权利人所有。
