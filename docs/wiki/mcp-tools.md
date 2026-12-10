# MCP tools for DeepSeek Harness

The Node server enforces the same schemas returned by tools/list. Unknown properties, wrong types and out-of-range values fail before backend execution. Tool names are prefixed windows_computer_use_; the DSH bridge typically adds mcp__wincu__.

Every tool except health and tools accepts two display-only arguments: `plan`, up to eight short strings of at most 40 characters each, and `task`, its 1-based task number from 1 to 8. In DSH, Plan mode requires a plan on the first call of each local turn. A call missing that plan is refused before it runs. Send it again only when the plan changes. Auto mode groups similar calls without a plan. The server validates these arguments and removes them before dispatch to the action backend. MCP initialization explains both parameters.

## Observation and task verification

Gecko desktop trees now apply the same depth accounting to unnamed Gecko layout panes as Chromium panes: window-scoped reads reach page content at default depths, while desktop overviews remain bounded. This is independent of the experimental browser lane; it does not claim that every Firefox/ESR provider needs Chromium-style warm-up.

## Launch an application

`windows_computer_use_launch_app` accepts `target` (absolute `.exe`/`.com`/`.lnk`, executable name from PATH/App Paths, exact installed application name or AppUserModelID), optional `arguments`, `workingDirectory`, `activate`, `desktop` and `waitMs` (0–10000, default 1500). Arguments are a Windows command-line string passed directly to the target, not interpreted by a command shell. Command interpreters and script hosts (cmd, PowerShell, pwsh, Windows Terminal, WSL, bash, conhost, wscript, cscript, mshta, rundll32, regsvr32, msiexec, forfiles, schtasks), and shortcuts that start one, take no arguments: such a call fails with `LAUNCH_COMMAND_REFUSED` before anything starts, so launch_app is never a command channel the user cannot see. Installed-app identifiers do not accept arguments or a working directory. URLs and scripts are not launch targets.

`desktop` chooses where the app opens. `background` is DSH's hidden desktop in the same Windows session (CreateDesktop): the app keeps the user's account, files, installed apps and DSH's environment but never shows on the user's screen, and its windows take UI Automation and window-message actions only; the result says `desktop:"background"`, and `list_windows` marks those windows the same way. It starts executables only, inside the desktop's job, so the apps end when DSH quits or the virtual machine work mode is chosen. `current` is the user's desktop. Without `desktop`, the Low disruption work mode opens an executable on the hidden desktop and anything else (a shortcut, an installed or Store app) on the user's desktop, where an app that comes forward by itself does not get the user's typing; Foreground, and a server started without DSH settings, open everything on the user's desktop. Calls that name a hidden window (by `nativeWindowHandle`, `processId` or title) go to a second backend on the hidden desktop; real pointer or keyboard input to such a window fails with `WCU_BACKGROUND_DESKTOP_LIMIT`, which says to open the app again with `desktop:"current"`. Without a window target, a call follows the hidden window the series last worked in.

On the user's desktop, the interactive Explorer desktop starts the application with its environment and lifetime. This keeps it alive when the calling tool's kill-on-close Job or MCP server ends; it does not request elevation or change Job limits. An absent Explorer desktop returns an explicit error. `activate:false` requests a nonactivating show and takes a quiet lease, but an application can activate itself. `activate:true` brings the app forward, so it shows the takeover indicator and arms Esc, as activate_window does.

Success is `verification:"dispatched"`, not proof that a window appeared. `observedNewWindows` lists newly observed windows, which may include unrelated applications; identify the intended window with `list_windows` or `wait_for`. Single-instance applications can reuse an existing window. Cancellation after dispatch does not undo launch; observe before retrying.

## Experimental Gecko browser lane

Firefox-family browsers can opt into a separate WebDriver BiDi backend, using headless automatic launch or `WCU_BROWSER_BIDI_URL` for an explicitly supplied loopback endpoint. See [setup, supported actions and limitations](../browser-bidi.md). The detailed Browser Use behavior below describes the Chromium CDP backend; BiDi does not yet provide all of its lifecycle, indicator or upload/download features.

## Desktop observation details

### Coordinate spaces (physical screen pixels vs browser CSS pixels)

- **Desktop tools** (`click`, `double_click`, `move`, `drag`, `scroll`, `element_info`, `move_window`, UIA `boundingBox`, and OCR word boxes) all use **signed physical screen pixels of the target Windows desktop (not DPI-scaled)**. Coordinates on monitors left of or above the primary monitor can be negative.
- **Screenshots** report `bounds` (physical screen origin and size) and `imageScale`. Map screenshot image pixels back to physical screen coordinates with `screen = bounds origin + image / imageScale` (do not assume every screenshot is 1:1 when `maxWidth` downscales it).
- **`health` discovery** reports `coordinateSpace: "physical-pixels"`, physical `virtualScreen`, `dpiAwareness`, primary `dpiScale` (when known), and `monitors[]` (`primary`, `physical`, `dpi`, `dpiScale`, and per-monitor `logical` width/height). When all monitors share one confirmed uniform scale, `health` also includes `virtualScreenLogical`; on mixed-DPI multi-monitor setups `virtualScreenLogical` is omitted so external callers convert per monitor using `monitors[]` rather than scaling global coordinates by the primary monitor's factor. Inside VM/Sandbox modes, these values reflect the guest desktop.
- **Sampled pointer point (`at`)**: physical pointer `move`, `click`, and `double_click` (`SendInput`) include `at: { x, y }` in physical pixels sampled right after dispatch (before restoring the user's pointer), when cursor sampling succeeds. `at` reports the sampled cursor position and does not prove the target application handled the click. Background UIA/PostMessage actions omit `at`.
- **Browser tools (`browserTab`)** use **CSS viewport pixels** of the current page screenshot, independent of Windows display scaling.

Prefer scoped UIA observations. find supplements an empty sparse (at most 20 nodes, a heuristic) or incomplete search with OCR, unless ocrFallback:false or controlType is specified. OCR candidates are recognized text and physical screen coordinates, not UIA ids. Inspect ocr.lines if a literal query misses a placeholder.

Chromium-based windows (Electron, Chrome/Edge, CEF, WebView2) build a page's accessibility tree only after a UIA client reads a property of the page root, the first child of each Chrome_RenderWidgetHostHWND window. The control view skips that empty root, so a tree walk alone can leave such a window at its frame and layout panes. Before a window-scoped snapshot, accessibility_tree, find or element wait_for, the backend reads that root for each visible renderer window and waits for the page tree: at most 1.5 seconds and half of treeTimeoutMs per call. The result then carries webContent with renderers, ready, waitedMs and state: ready, partial, starting (observe again shortly) or unavailable (no page tree after 30 seconds of observations, or an unresponsive renderer). element_info by point and OCR resolveControl warm the window the same way before hit-testing. In window-scoped trees, unnamed Chromium layout panes do not count toward maxDepth, so the default depths reach the page; reported depth values stay structural. Desktop-scoped trees neither warm pages nor change depth counting, so they remain an overview of every window.

screenshot and default OCR do not resolve UIA. An unobstructed foreground window uses a screen crop checked before and after capture; background/covered windows use window-capture fallbacks. OCR resolveControl:true opts into hit-testing; its control may represent the whole page. includeScreenshot:true returns MCP image content for standalone clients. The DSH adapter sets `WCU_IMAGE_MODE=file`: screenshot metadata contains an absolute PNG `path`, `delivery:"file"` and a `readHint`, with no base64 or image block in the tool result. This also covers browser screenshots and supplemental screenshots after a UIA timeout. Use an image-viewing tool to inspect the PNG, or attach that path with an IM tool when sending it; do not read the file as text or base64. Browser PNGs are removed after 30 minutes on a subsequent browser capture; desktop PNGs retain their existing cleanup. Standalone servers keep inline MCP images by default, and can opt into file mode with the same environment variable. Map image pixels to screen = imageBounds origin + image / imageScale. Screen-region captures report occludedPossible:false only when the foreground, Z-order and geometry checks passed; the last-resort screen fallback reports true.

After a coordinate click, type_text preserves focus. Explicit focusMode:main requests heuristic main-control focus. Input actions only report verification:sent; use wait_for for an expected window, UIA element or literal visible text. A confirmed condition reports verification:observed; truncated UIA absence and occluded OCR are inconclusive. Confirm text that exists only after the desired effect, rather than the same text just typed.

Tree watchdogs allow treeTimeoutMs + 10 seconds. A timeout retires the worker; an independently captured image remains supplemental to the explicit UIA error. Input is never replayed. Queue deadlines begin at actual dispatch. Observed RuntimeIds are cached for five minutes, at most 6000 references, with native owner checks; unknown/stale ids require a scoped re-observation.

### Local visual controls

The detector and icon captioner are published by Microsoft. This integration uses the V3 detector. [OmniParser](https://github.com/microsoft/OmniParser) · [Model weights and licenses](https://huggingface.co/microsoft/OmniParser-v2.0)

在电脑操控设置底部的「高级」里开启「本机识别图标（实验）」，开关立即生效。默认关闭。设置页的“如何设置和验证图标识别”最前面是“推荐给 DSH 做”：一句可以直接发给 DSH 的话，请它替你准备 Python 环境和依赖。按需下载时，检测模型约 281 MB，遇到需要生成描述的图标时再加载约 1.08 GB 的模型。支持 CUDA 的 PyTorch 会自动使用 NVIDIA GPU，其他情况使用 CPU。虚拟机内的后端使用客机自己的 Python、模型和依赖。截图由本地 Python 进程读取。

首次设置可展开「如何设置和验证图标识别」。按引导创建的专用环境会自动识别，路径可以留空。使用其他环境时，填写该环境的 python.exe 路径（回车即保存）。点「检测环境」会列出所选 Python 的版本、还缺的依赖和模型从哪里来，并指出对应的步骤。识别完成时，工具结果里的 `vision.status` 为 `ready`，同时显示所用设备。出现 `loading` 时稍等后再观察同一个窗口；出现 `unavailable` 时可查看 `reason`，核实所选环境及模型文件。

Expand **Set up and check icon recognition** in settings for copyable PowerShell steps and a read-only test request. **Check environment** lists the selected Python's version, the packages still missing and where the models will come from, and names the step to fix. Use Python 3.11 in the Windows environment running the desktop backend. In a new environment the first command installs a matched CPU pair. If compatible PyTorch and torchvision are already installed, keep that pair and run the second command in the same environment.

```powershell
python -m pip install torch==2.7.0 torchvision==0.22.0 --index-url https://download.pytorch.org/whl/cpu
python -m pip install "transformers==4.46.3" "huggingface-hub>=0.26,<1" pillow numpy timm einops safetensors
```

Turn on **Local icon recognition (experimental)** under **Advanced** in settings; the switch applies at once. The setup guide on the settings page starts with Recommended: let DSH do it, a sentence you can send to DSH so that it prepares the Python environment and packages for you. A blank path uses `WCU_VISION_PYTHON` if set, then looks for the guide’s environment at `%LOCALAPPDATA%\dsh-vision\Scripts\python.exe`, then uses `python` on PATH. An explicit executable in settings takes precedence. On first use the worker loads the pinned OmniParser V3 icon detector. Windows supplies the font outlines for 21 standard symbols, including Undo and Redo. For unresolved icons it loads the Florence captioner on demand. Python exits after two idle minutes. CUDA-capable PyTorch uses an NVIDIA GPU automatically. Set `WCU_VISION_DEVICE=cpu` or `cuda` to select a device.

离线使用时，在联网机器的插件目录运行 `python scripts/visual-controls.py --prepare <模型目录>`，将整个目录复制到运行桌面后端的机器，再把环境变量 `WCU_VISION_MODELS` 指向该目录。模型准备好后可以断网识别。

连不上 Hugging Face 时，设置页的「连不上 Hugging Face 时」给出两行命令：经 hf-mirror.com 把模型准备到 `%LOCALAPPDATA%\dsh-vision\models`（约 1.4 GB）。这个目录里有检测模型后，插件自动使用它，不必再设 `WCU_VISION_MODELS`。加载前逐个核对固定的 SHA-256，镜像换不了模型。不建议把 `HF_ENDPOINT` 设成全局镜像：在线下载那条路径会执行下载源提供的代码。

For offline use, run `python scripts/visual-controls.py --prepare <directory>` while connected and copy the prepared directory to the machine running the desktop backend. Set `WCU_VISION_MODELS` to that directory before starting the worker. Standalone MCP users can set both `WCU_VISION_PYTHON` and `WCU_VISION_MODELS` for explicit visual snapshots.

When Hugging Face cannot be reached, **If Hugging Face cannot be reached** in the settings guide gives two commands that prepare the models through hf-mirror.com into `%LOCALAPPDATA%\dsh-vision\models` (about 1.4 GB). Once that folder holds the detector, the plugin uses it without `WCU_VISION_MODELS`. Every file is checked against its pinned SHA-256 before loading, so a mirror cannot swap the models. Setting `HF_ENDPOINT` to a mirror globally is not recommended: the online download path runs code supplied by the download source.

* Target a native window with `snapshot`, `accessibility_tree` or `find`. With `visualFallbackMode: "auto"` (the default), sparse or truncated UIA results automatically trigger local recognition. Set `visualFallbackMode: "explicit"` in Settings (or `WCU_VISION_FALLBACK_MODE=explicit`) to keep `vision: true` and `visualRegion` available without automatically loading OmniParser during ordinary UIA observations—useful on GPUs with limited VRAM. A `visualRegion` such as `[0,0,1,0.25]` explicitly inspects the top quarter of the window. Coordinates are fractions from the top left.
* When **Local icon detection** (`visualControlsEnabled`) is turned off (and no standalone `WCU_VISION_PYTHON` + `WCU_VISION_MODELS` pair is configured), the `vision` and `visualRegion` properties are omitted from the MCP tool schema, so passing `vision: true` returns `INVALID_ARGUMENTS` until local icon detection is enabled.
* During model startup or inference, native results remain available with a `vision.status`. Repeat the observation for the same window. Added tree nodes use `source: "ocr"` or `"vision"`. Native controls take priority when boxes overlap.
* Use `snapshot` with `vision: true, includeScreenshot: false` for a text-only list in `vision.candidates`, including on a dense native window. Each candidate has an ID, bounding box and label source (`ocr`, `windowsGlyph` or `caption`). A fresh explicit snapshot replaces the IDs for that cached observation. With `vision: false` that snapshot skips visual recognition.
* Pass a returned ID to `element_info`, `click` or `double_click`. Background dispatch is the default. On the current desktop `dispatch: "foreground"` explicitly requests guarded pointer input. The backend checks the window again immediately before sending input. A window can move with its contents intact. Resizing, rearranged icons and changed pixels require a fresh observation. Verify the effect in the application.

## Foreground, pointer and the takeover indicator

Each action uses the least intrusive way that works. Reads (snapshot, accessibility_tree, find, element_info, screenshot, ocr, wait_for), list_windows and wait touch nothing. Element actions run in the background: a Win32 or WinForms button, check box or radio button takes BM_CLICK, a Win32 edit takes EM_REPLACESEL, and other elements use their UI Automation pattern. Some UIA providers bring their window forward or move the pointer to carry out a pattern call (managed Win32 proxies call SetForegroundWindow; a list view item's Invoke double-clicks with the real pointer; Chromium activates its window); the backend gives the foreground and the pointer back at once, unless a menu, list or dialog the call opened is showing. Results then report `foreground` and `pointer`.

Real input (coordinate clicks, pastes, key presses, drags, wheel scrolls) borrows the foreground: the target comes forward for the action, a coordinate click is refused with POINT_COVERED when its point shows a window of another process, and afterwards the pointer goes back where the user left it and the foreground goes back to the window that was in front. The target stays in front while a menu, list or dialog the action opened is showing, with activate:true, and when the user switched windows meanwhile; a pointer the user moved is left where they put it. Keys are sent only after a last check that the target (or a window of its process) is still in front. Bringing a window forward first joins the input of the thread in front, which needs no key press, and falls back to the Alt-key method.

The user's work mode adjusts this on the user's desktop. Low disruption (the default) never keeps a window in front: `activate` is ignored except by activate_window. Real input does not wait for the user to stop: while it runs, the user's own keys and mouse actions are held and then replayed to their window (the result says so in `userInput`), and while a window DSH worked in stays in front, the user's next key gives the foreground back to their window first (`userInputNotice` on the next result says so). It waits only while the user holds a key or mouse button (`WCU_USER_INPUT_HELD` after 10 seconds, nothing sent), has input-method text not yet committed (up to 5 seconds), or has a full-screen app or presentation in front (`WCU_USER_FULLSCREEN` after 20 seconds, nothing sent); a wait longer than half a second is reported as `waitedForUserMs`. Foreground keeps the window at the front for every input action (`activate:true`), with no wait. A server started without DSH settings keeps the behaviour described above. health reports the mode as `workMode` (`quiet`, `fast` or `direct`).

Without a window target, the active window is the window the operation series last gave input to, while it is open, else the foreground window. Background element actions count too: after set_value, invoke, a pattern click or an element scroll, that element's window is the one a following targetless keypress or type_text goes to. Input and observations without a target use it, so after the foreground went back to the user they keep to DSH's window; snapshot captures that window when it is behind another one. health.activeWindow still reports the real foreground window.

keypress and type_text report `deliveredTo`: the window that got the input (`nativeWindowHandle`, `processId`, `title`), `via` (how it was chosen: `window target`, `last DSH window` or `front window`) and, when that window was in front and answered messages, `focus`, the control with the keyboard focus, such as `Edit 'Address and search bar'`. With `via: front window` (no window target, and DSH had not worked in a window this turn) the result's verification is `unconfirmed`.

Reads, list_windows, wait, background dispatch and element actions that start in the background take a quiet lease: they honour a stopped series but show no indicator and arm no global Esc. An element action (invoke, set_value, scroll on an element) or type_text in auto mode that turns out to need real input fails in the background attempt with WCU_NEEDS_INPUT before anything is sent, and the server runs it again with the indicator and Esc. Text DSH pastes carries the clipboard formats that keep it out of clipboard history and the cloud clipboard, and the previous clipboard is restored.

Foreground physical input (SendInput mouse/keyboard, SetCursorPos, drag, foreground scroll/type_text/keypress, including quiet-upgraded foreground borrows) is also protected by the physical corner failsafe (enabled by default; disable with `WCU_FAILSAFE=0`, tune with `WCU_FAILSAFE_CORNER="x,y"`, `WCU_FAILSAFE_RADIUS` 1–100 default 12, `WCU_FAILSAFE_HOLD_MS` 0–10000 default 500). Parking the physical mouse in the reachable top-left corner for `holdMs` refuses further foreground physical input (`EMERGENCY STOP`) before moving the pointer or stealing focus; moving the mouse away resumes. Pure background UIA patterns, `PostMessage`, hidden desktops (`desktop:"background"`), and the browser lane are exempt from the host cursor corner check and use DSH stop/cancellation instead. `health` reports both boolean `failsafe` and structured `failsafeDetails`.

## Published tool contracts

### tools — discovery and on-demand loading

The DSH bundle defaults to All: the 25 tools plus management; a saved preset or custom list is kept. Lazy starts with management alone, with all 25 desktop/action tools allowed on demand. Lite includes eleven common tools plus management; Custom loads the user's selection. Standalone MCP defaults to All. `windows_computer_use_tools` accepts `operation: list | describe | enable | disable | reset` and optional `names`, an array of short or complete tool names. `describe` requires exactly one name and returns its original full description and schema. `enable`/`disable` require names and send a tool-list change notification on changes. `reset` takes no names and restores the user's startup set. Invalid names never partially change the list. Discovery does not start PowerShell.

When the startup set is the management entry alone and at least one desktop tool is allowed (Lazy startup), `initialize` returns `instructions` describing the desktop capability and the requirement to enable tools first; that entry's own description states the capability too. A management-only start otherwise leaves no desktop tool name from which a model can infer what this server does. Other startup sets omit `instructions`, including a Custom checklist that allows no desktop tool: enabling one there is refused, so the capability must not be claimed.

See [on-demand tools](../tool-context.md) for bilingual configuration and client compatibility notes. The contracts below describe all desktop capabilities; they are not all injected in Lite mode. Compact advertised prose does not remove their parameter validation.

### health

Check that the Windows UI Automation backend, screenshot capture, and input stack are available.

| Argument | Type | Default / bounds |
|---|---|---|

### snapshot

Capture a screenshot and a UI Automation tree for the active window or desktop. In a Chromium-based window (Electron, Chrome/Edge, CEF, WebView2) the first observation enables the page's accessibility tree; webContent reports whether it is ready.

| Argument | Type | Default / bounds |
|---|---|---|
| scope | string | active_window/desktop; default: "active_window" |
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |
| viewMode | string | control/content/raw; default: "control" |
| includeOffscreen | boolean | default: false |
| detailLevel | string | summary/compact/full; default: "compact"; summary keeps id, control type, name and states (disabled, focused, offscreen) |
| treeTimeoutMs | integer | default: 5000; min: 100; max: 30000 |
| maxBytes | integer | min: 2000; max: 2000000; byte budget for the result, see below |
| includeScreenshot | boolean | default: true |
| captureWindow | boolean | default: false |
| maxWidth | integer | default: 1600; min: 0; max: 7680 |
| maxDepth | integer | default: 5; min: 0; max: 12 |
| maxNodes | integer | default: 250; min: 1; max: 2000 |

### accessibility_tree

Read the UI Automation tree without taking a screenshot. In a Chromium-based window (Electron, Chrome/Edge, CEF, WebView2) the first observation enables the page's accessibility tree; webContent reports whether it is ready.

| Argument | Type | Default / bounds |
|---|---|---|
| scope | string | active_window/desktop; default: "active_window" |
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |
| viewMode | string | control/content/raw; default: "control" |
| includeOffscreen | boolean | default: false |
| detailLevel | string | summary/compact/full; default: "compact"; summary keeps id, control type, name and states (disabled, focused, offscreen) |
| treeTimeoutMs | integer | default: 5000; min: 100; max: 30000 |
| maxBytes | integer | min: 2000; max: 2000000; byte budget for the result, see below |
| treeDeltaBase | string | `start` or a treeId; see below |
| maxDepth | integer | default: 6; min: 0; max: 12 |
| maxNodes | integer | default: 500; min: 1; max: 3000 |

Cheaper reads ([#97](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/97), all opt-in): `detailLevel: "summary"` drops boxes, classes and process details. `maxBytes` is a budget for the result's UTF-8 JSON, unlike `maxNodes`, which counts nodes: over it the tree becomes a summary, then keeps only actionable controls (buttons, menu items, links, edits, check boxes, list and tree items and the like) with their ancestors, and only then is cut breadth-first, with the whole result saved to the file named by `budget.fullResultPath` (kept 30 minutes); `budget.steps` lists what was done. `treeDeltaBase` re-reads one window cheaply: `start` returns the tree and a `treeId`; that id on a later read of the same window, with the same view, detail level and depth, returns `delta` (`added` nodes, `removed` ids, `changed` fields, `unchanged` count) and a new `treeId` instead of the tree. A forgotten base, another window or view, a truncated tree, or changes to more than 40 % of the nodes return the whole tree with `delta.fallback` (`baseUnknown`, `targetChanged`, `truncated`, `mostlyChanged`). Element ids are runtime ids, so a re-created control shows as removed and added. To check one control, find or wait_for is cheaper still.

If a delta exceeds `maxBytes`, `delta.fallback: "maxBytes"` accompanies a tree reduced to fit the budget. A tree reduced by the budget is an incomplete baseline. A later delta based on it falls back with `truncated`. If a single node or the remaining OCR metadata still cannot fit, `budget.steps` includes `fileOnly` and `budget.fullResultPath` points to the complete result.

Windows UI Automation results from `accessibility_tree` and `snapshot` include two top-level depths. `countedDepth` is the greatest depth charged against `maxDepth`. `structuralDepth` is the greatest actual level, as in each node's `depth` field, with the root at 0. The two values match in desktop scope. Both are 0 when the backend returns only the root or no tree. They describe the tree returned by the backend before `summary`, `maxBytes` or delta shaping and remain available even when the response carries only the complete result's file path. Browser outlines do not carry these fields.

### list_windows

List top-level windows visible to Windows UI Automation, in Z order. Minimized windows are listed too, with `minimized: true` and `isOffscreen: true` and without a bounding box (Windows parks them at -32000,-32000); activate_window, or any input with that window as target, restores them. When more windows exist than `maxWindows`, the result has `truncated: true`. Windows on DSH's hidden desktop (see Launch an application) follow the user's, marked `desktop: "background"`, with a one-line `hiddenDesktop` note.

| Argument | Type | Default / bounds |
|---|---|---|
| includeInvisible | boolean | default: false; also lists hidden windows (tray, helper windows) |
| maxWindows | integer | default: 50; min: 1; max: 200 |

### find

Find UIA elements by name, automation id, class, value or type. When UIA is sparse or incomplete and no match is found, the default OCR fallback reads visible text. If a controlType was requested, ocrSkipped:'controlType' explains why the search kept the UIA type filter. OCR candidates have SCREEN coordinates and source:'ocr', not UIA element ids. If the literal query misses, inspect ocr.lines and reformulate using the visible text (a search box may say '大家都在搜').

| Argument | Type | Default / bounds |
|---|---|---|
| query | string | required |
| scope | string | active_window/desktop; default: "active_window" |
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |
| viewMode | string | control/content/raw; default: "control" |
| includeOffscreen | boolean | default: false |
| treeTimeoutMs | integer | default: 5000; min: 100; max: 30000 |
| controlType | string |  |
| ocrFallback | boolean | default: true; only runs without controlType |
| maxDepth | integer | default: 8; min: 0; max: 12 |
| maxNodes | integer | default: 1200; min: 1; max: 5000 |
| maxResults | integer | default: 25; min: 1; max: 200 |

### element_info

Return UI Automation information for an element id or a screen point.

| Argument | Type | Default / bounds |
|---|---|---|
| elementId | string |  |
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |
| viewMode | string | control/content/raw; default: "control" |
| includeOffscreen | boolean | default: false |
| detailLevel | string | compact/full; default: "compact" |
| x | integer |  |
| y | integer |  |

### click

Click a screen coordinate or the center of a UI Automation element. dispatch:'auto' (default) = a left click on an element runs in the background (BM_CLICK on a Win32 button, else its UIA Invoke/Toggle pattern); a coordinate click is real SendInput input: the target comes forward for it, a point that shows another window is refused (POINT_COVERED), then the pointer and the foreground go back; dispatch:'background' = PostMessage into the target window's queue (no foreground steal, delivery unverified — Chromium/Electron/UWP may drop it, then retry with foreground); dispatch:'foreground' = always foreground SendInput. Raw-coordinate clicks home-correct if the target window moved since it was observed (reported as 'homed').

| Argument | Type | Default / bounds |
|---|---|---|
| elementId | string |  |
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |
| viewMode | string | control/content/raw; default: "control" |
| includeOffscreen | boolean | default: false |
| x | integer |  |
| y | integer |  |
| button | string | left/right/middle; default: "left" |
| dispatch | string | auto/background/foreground; default: "auto" |

### double_click

Double click a screen coordinate or the center of a UI Automation element. Supports the same dispatch modes as click (background posts a real WM_LBUTTONDBLCLK).

| Argument | Type | Default / bounds |
|---|---|---|
| elementId | string |  |
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |
| viewMode | string | control/content/raw; default: "control" |
| includeOffscreen | boolean | default: false |
| x | integer |  |
| y | integer |  |
| button | string | left/right/middle; default: "left" |
| dispatch | string | auto/background/foreground; default: "auto" |

### move

Move the mouse pointer to a screen coordinate or the center of an element.

| Argument | Type | Default / bounds |
|---|---|---|
| elementId | string |  |
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |
| viewMode | string | control/content/raw; default: "control" |
| includeOffscreen | boolean | default: false |
| x | integer |  |
| y | integer |  |

### drag

Drag through a path of screen coordinates.

| Argument | Type | Default / bounds |
|---|---|---|
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |
| path | array | min items: 2; required |
| button | string | left/right/middle; default: "left" |

### scroll

Scroll at a screen coordinate or an element. An element scrolls in the background first (WM_VSCROLL/WM_HSCROLL on a Win32 control with its own scroll bar, else the UIA ScrollPattern of the element or of its nearest scrolling ancestor) and reports scrollPercent before/after; otherwise the wheel is real input at the point, with the foreground and pointer given back. Positive deltaY scrolls down; 120 is one wheel notch, which scrolls the lines set for the wheel in Windows.

| Argument | Type | Default / bounds |
|---|---|---|
| elementId | string |  |
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |
| viewMode | string | control/content/raw; default: "control" |
| includeOffscreen | boolean | default: false |
| x | integer |  |
| y | integer |  |
| deltaY | integer | default: 480 |
| deltaX | integer | default: 0 |

### type_text

Type text into the focused control of the target (or active) window. method:'auto' (default) types into a focused Win32 edit in the background using EM_REPLACESEL. Other controls and text with line breaks use clipboard paste. method:'clipboard' always pastes. method:'background' posts WM_CHAR to the focused control of the specified window. Background typing does not borrow the foreground. Some methods can include verifyValue, truncated to 200 characters.

method:'sendinput' queues Unicode keystrokes without using the clipboard. The target stays in front until its window has taken the keys, so a slow app gets the time it needs. For a plain Win32 edit it also checks the value before returning the foreground. A confirmed edit reports verification:'observed'; if the application added text or changed letter case (autocomplete, for example), a note says so. Password fields and other controls without safe readback report verification:'unconfirmed'. If a readable edit stops changing without the complete text, the call reports INPUT_TEXT_INCOMPLETE. Inspect the field before retrying because a prefix may already have been entered.

| Argument | Type | Default / bounds |
|---|---|---|
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |
| text | string | required |
| method | string | auto/clipboard/sendinput/background; default: "auto" |
| focusMode | string | preserve/main; default: "preserve" |
| restoreClipboard | boolean | default: true |

### keypress

Press a key or key chord, such as Ctrl+L, Enter, Alt+F4, or Shift+Tab. The Windows key is blocked by design. The keys go to the target window, else the window DSH last worked in this turn, else the window in front; it comes forward for them and then gives the foreground back, unless a menu or dialog they opened is showing. The result's `deliveredTo` names the window and its focused control that received the keys (see "Foreground, pointer and the takeover indicator"). dispatch:'background' supports only a single printable character (posted as WM_CHAR to the focused control of the target window, no foreground steal); chords and functional keys must use dispatch:'foreground' (SendInput).

| Argument | Type | Default / bounds |
|---|---|---|
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |
| keys | array | min items: 1; required |
| thenKeys | array of chords | 1–19 following chords; desktop foreground only |
| intervalMs | integer | 0–500 ms between chords; default: 60 |
| holdMs | integer | 0–10000 ms; default: 0; Chromium `browserTab` only (holds the key chord across animation frames before releasing; guaranteed `keyUp` cleanup on cancel/dialog/deadline) |
| dispatch | string | foreground/background; default: "foreground" |

For Excel Ribbon commands, keep the chord sequence in one foreground lease:
`{"keys":["alt","h"],"thenKeys":[["o"],["w"]]}` opens Column Width.
Send a value such as the width in a separate call after the dialog is observed: if a key tip does not engage, later keys land in the active cell.
Each chord still checks cancellation and the target foreground. A failed chord stops the sequence and restores the borrowed foreground; sent chords are not replayed.

For spreadsheet layout, select the range with Ctrl+G and the observed Go To dialog.
Use numeric column widths or AutoFit, set long-text columns to a bounded width,
enable Wrap Text in Format Cells > Alignment, then AutoFit Row Height.
Inspect the saved workbook rather than relying on a drag being dispatched.

### focus

Set keyboard focus to a UI Automation element.

| Argument | Type | Default / bounds |
|---|---|---|
| elementId | string | required |
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |
| viewMode | string | control/content/raw; default: "control" |
| includeOffscreen | boolean | default: false |

### invoke

Invoke a UI Automation element in the background: BM_CLICK on a Win32 button, else its Invoke, Toggle, SelectionItem, or ExpandCollapse pattern, with click fallback. action expands, collapses or scrolls the element into view instead: expand/collapse use ExpandCollapse only and leave an element already in that state as it is; scroll_into_view uses ScrollItem, so its container scrolls with no pointer. These actions are for UI Automation elements; a browser-lane page element id refuses them.

| Argument | Type | Default / bounds |
|---|---|---|
| elementId | string | required |
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |
| viewMode | string | control/content/raw; default: "control" |
| includeOffscreen | boolean | default: false |
| action | string | default/expand/collapse/scroll_into_view; default: "default" |
| fallbackClick | boolean | default: true |

### set_value

Set a value in the background (EM_REPLACESEL on a Win32 edit, else the UI Automation ValuePattern), or focus and type as fallback. Whether the keyboard focus moves to the element depends on the app: Chromium moves it (measured on the Chrome address bar and a page field), a Win32 edit keeps it where it was. When a key must follow in that field, such as Enter in a search box, call focus on the element first; a targetless keypress afterwards goes to this element's window.

| Argument | Type | Default / bounds |
|---|---|---|
| elementId | string | required |
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |
| viewMode | string | control/content/raw; default: "control" |
| includeOffscreen | boolean | default: false |
| value | string | required |
| fallbackType | boolean | default: true |
| restoreClipboard | boolean | default: true |

### activate_window

Bring a top-level window to the foreground by title substring, process id, or native HWND. A minimized window is restored first; the result then says `restored: true`, and `window` describes the window after the call, not the -32000,-32000 position it had while minimized. If Windows leaves it minimized, `activated` is false and a warning says so. This tool always activates its target; the shared activate flag cannot suppress it.

| Argument | Type | Default / bounds |
|---|---|---|
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |

### wait

Wait for a short period before observing the UI again.

| Argument | Type | Default / bounds |
|---|---|---|
| milliseconds | integer | default: 500; min: 1; max: 30000 |

### ocr

With an explicit native window target, `region` accepts normalized `[left, top, right, bottom]` edges from 0 to 1. OCR processes that crop of the captured window. Returned word centers still use screen coordinates.

Read visible text with Windows.Media.Ocr, independent of UIA by default. Returns text, lines and word boxes in SCREEN coordinates. With query, only the lines with a match come back (lineCount counts all lines); without a match, every line's text and box but no word boxes. Best effort: small or faint text can still be misread and there is no confidence score, so prefer UIA names and values when the app exposes them. query is literal text matching, not semantic recognition; inspect lines if 'search' misses a placeholder. Click matched.word.x/y using foreground dispatch, then type_text with focusMode:'preserve'. Optional resolveControl performs a potentially blocking UIA hit-test; its control may be the whole page rather than the text input.

| Argument | Type | Default / bounds |
|---|---|---|
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |
| scope | string | active_window/desktop; default: "active_window" |
| maxWidth | integer | default: 0; min: 0; max: 7680 |
| language | string | pattern: BCP 47 tag |
| resolveControl | boolean | default: false |
| includeScreenshot | boolean | default: false |
| maxBytes | integer | min: 2000; max: 2000000; byte budget: over it the word boxes go first, then the joined `text` (the lines carry it), then lines from the end, with the whole result saved to `budget.fullResultPath` |
| query | string |  |

The capture is read at full size unless maxWidth shrinks it. Windows OCR misreads small text, so when the median word is under 30 px tall the image is read a second time enlarged toward 36 px, at most 3x (`ocrScale` in the result; word boxes stay in SCREEN coordinates). `language` picks an installed recognizer by tag or prefix (`zh-Hans` reads with zh-Hans-CN); without it the Windows user languages decide, and the result names the recognizer in `language`. Chinese and Japanese lines come back without spaces between characters; Latin words and digits keep theirs. Windows OCR gives no confidence score, so a misread cannot be detected here: when the app exposes the text through UIA (find or accessibility_tree names and values), that text is exact.

Word boxes are most of a full result: a 1500 × 900 window of text reads as about 50,000 characters. A query asks for one piece of text, so its result keeps the matching lines with their word boxes and leaves out `text`; when nothing matches, `lines` holds every line's text and box to reformulate from. A minimized window has nothing to read (Windows draws only its title strip), so OCR of one fails and says to restore it with activate_window.

### screenshot

Capture a window or desktop without querying UIA. Returns an image plus bounds and imageScale for mapping image pixels to SCREEN coordinates: screen = bounds origin + image / imageScale. Use when the accessibility provider is unavailable, or to locate icons visually. Capture does not prove an action succeeded; inspect the resulting state. A minimized window shows only its title strip; the result then says `minimized: true` with a warning (activate_window restores it).

| Argument | Type | Default / bounds |
|---|---|---|
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |
| scope | string | active_window/desktop; default: "active_window" |
| maxWidth | integer | default: 1600; min: 0; max: 7680 |

### wait_for

Wait for a window, a UIA element, or literal visible OCR text to appear/disappear. condition:'window' uses native window enumeration; 'element' uses a bounded UIA query; 'text' uses OCR without UIA. Returns verification:'observed' only when the condition was observed; truncated UIA absence is inconclusive. Text is literal, so use the actual expected text, not an inferred semantic label.

| Argument | Type | Default / bounds |
|---|---|---|
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |
| condition | string | window/element/text; default: "window" |
| query | string |  |
| controlType | string |  |
| scope | string | active_window/desktop; default: "active_window" |
| viewMode | string | control/content/raw; default: "control" |
| includeOffscreen | boolean | default: false |
| treeTimeoutMs | integer | default: 1000; min: 100; max: 30000 |
| maxDepth | integer | default: 8; min: 0; max: 12 |
| maxNodes | integer | default: 1200; min: 1; max: 5000 |
| appear | boolean | default: true |
| timeoutMs | integer | default: 5000; min: 100; max: 60000 |
| intervalMs | integer | default: 250; min: 50; max: 5000 |

### close_window

Close a window gracefully by posting WM_CLOSE (the app can veto with a save dialog). Safer than killing the process; use close_window instead of alt+f4 when the app may have unsaved state you want to handle. The shared activate flag is ignored: WM_CLOSE is posted in the background and needs no foreground switch.

| Argument | Type | Default / bounds |
|---|---|---|
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |

### move_window

Move (not resize) a window to screen coordinates without activating it. Useful for arranging windows, and it also refreshes the homing cache for coordinate-based actions.

| Argument | Type | Default / bounds |
|---|---|---|
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |
| x | integer | required |
| y | integer | required |

## Browser lane

Chromium pages (Chrome, Edge, Brave) can be read and operated over the Chrome DevTools Protocol (CDP) instead of UI Automation. Everything happens inside the browser: no desktop pointer, keyboard focus, clipboard or window activation, so background tabs work. The lane adds no tool; it adds the `browserTab` argument and page element ids. `mcp/browser.mjs` implements it inside the Node server; the PowerShell backend is not involved.

### Where pages come from

| Source | How it connects | What its tabs can see |
|---|---|---|
| agent | The first `set_value` on `new-tab` starts the browser chosen in settings (`browserApp`: by default the Windows default browser, and Chrome, then Edge, when that is neither) in a visible background-created window under `%USERPROFILE%\.dsh\dsh-computer-use-win\agent-browser`, with `--disable-sync`, `--disable-extensions` and `--mute-audio`, its frame tinted DSH blue (`--install-autogenerated-theme=65,118,230`); calls that arrive while it starts share that launch. The browser never inherits `__COMPAT_LAYER` and gets `--edge-skip-compat-layer-relaunch`: under a Windows compatibility layer Edge relaunches itself, and the new process has no DevTools pipe (issue #84). The browser is a child of the server process and closes after 10 idle minutes. By default every launch gets a fresh profile `profile-<server pid>-*`; profiles of servers that are gone are removed at the next launch, while the profile of a live server, or one whose lockfile a browser still holds, is left alone. With `browserSignIn` on, the browser runs on one kept profile per browser, `kept-edge` or `kept-chrome`, with `--restore-last-session` (session cookies stay; with no startup window no tabs reopen, and the session files are removed before each launch so a headless browser reopens none either) and `--hide-crash-restore-bubble`. A browser still running on the kept profile, found through its `DevToolsActivePort`, is used instead of a second launch, which would only hand its window to that browser; `dsh-server-pid` names the server that closes it, and another live server only shares it. A port file whose browser is gone is removed. When the server ends because its input closed, it closes a kept-profile browser with `Browser.close` and waits up to 3 s, so cookies set in the last half minute are written; a browser whose DevTools connection drops gets the same 3 s to exit before it is killed. | Throwaway profile: tabs run in an isolated browser context (`Target.createBrowserContext`): none of the profile's cookies, sign-ins or history. Edge signs a new profile in to the Windows Microsoft account on its own; that sign-in stays outside the isolated context. Kept profile: tabs run in the profile's own context, with the sign-ins the user made in that window and, on Edge, the Windows Microsoft account's sign-in. |
| configured | `WCU_BROWSER_CDP_URL` (a `ws://` DevTools URL, or `http://host:port`). | That browser's own state. |
| extension | The DSH browser extension in the user's Chrome or Edge, through its native-messaging host and the server's named pipe (`WCU_BROWSER_EXTENSION_PIPE`); no prompt. See [the browser extension](#the-dsh-browser-extension). | The user's own signed-in browser, with the address redaction and first-access approval of attachment. |

### Ids

| Id | Meaning |
|---|---|
| `t1a2b` | A tab, from `list_windows` → `browserLane.browsers[].tabs[].id`. Derived from the browser's target id and a salt of the server run: a tab keeps its id while the server runs, and after a server restart every tab gets a new one, so an id kept from before fails with `BROWSER_TAB_NOT_FOUND`. |
| `t1a2b:57` | An element in that tab. The number is handed out by the server run, never reused, and tied to the document it was read from. After the tab navigates, an id from the previous page fails with `BROWSER_ELEMENT_STALE`, even once the new page has been read: a new renderer numbers its DOM nodes from 1 again, so DOM node ids could name an element of the next page. An element removed from the page fails the same way. `web:t1a2b:57` is accepted too. |
| `t1a2b:address` | The tab's address. `set_value` with a web address navigates; text without a scheme that looks like a host gets `https://`. A search needs the site's own search URL. |
| `new-tab`, `b1c2d:new-tab` | `set_value` with a web address opens a background tab: `new-tab` in the agent browser, `b1c2d:new-tab` in that connected browser. |

Chromium starts on demand. In `list_windows` and `health`, `browserLane.agent.state` distinguishes `notStarted`, `starting`, `ready` and `failed`. No browser entries are expected before the first request. Use `set_value` with only `{"elementId":"new-tab","value":"https://example.com/"}`, then pass `opened.id` as `browserTab` to read the page. A startup failure includes an error code and the process exit reason when available. To read the same visible Windows window after such a failure, take its `nativeWindowHandle` from `list_windows` and call `snapshot` with `browserTab` omitted or set to `"desktop"`. The explicit desktop marker requires a Windows target. Get a fresh desktop observation before using element IDs or coordinates. Desktop foreground keypresses may then use `thenKeys`.

### Tools

| Tool | With `browserTab` or a page element id |
|---|---|
| `snapshot`, `accessibility_tree` | The page as an accessibility outline: one line per element, `[id] role "name" value="…" (states)`. Unnamed wrappers are dropped, text merges within a line but never across paragraphs or boxes, and a label's text right before its control is dropped; `maxNodes` caps the lines. `snapshot` adds the viewport image unless `includeScreenshot` is false. |
| `find` | Elements whose name or value contains the query (case and whitespace ignored); `controlType` maps UIA names such as `Button`, `Edit` or `Hyperlink` to page roles. A match deep inside a long text shows the words around it. No OCR. |
| `element_info` | Tag, type, link, placeholder, value, checked, text (up to 4,000 characters) and the element's box in page pixels; for a text line, the element around the text. |
| `click`, `double_click`, `invoke` | Mouse events at the element's center inside the page, after scrolling it into view; a text line passes its click to the element around it. If another element would receive the click, the call fails with `BROWSER_ELEMENT_COVERED` and names it; layers with `pointer-events: none` do not count, as for a real pointer. A disabled element fails with `BROWSER_ELEMENT_DISABLED`. An option of a native drop-down (a `<select>` without `multiple` or `size`) has no box in the page, since the browser draws the list in a popup: a left click chooses it, the select fires input and change, and an open list closes; the result reports `chose`. A disabled option fails with `BROWSER_OPTION_DISABLED`. |
| `move` | Hover inside the page. |
| `focus` | DOM focus; an element that cannot take focus fails with `BROWSER_NOT_FOCUSABLE`. |
| `set_value` | Text fields and editable content: select all, then insert the text. Date, time, month, week, color and range inputs take the value whole; a number, date or time value the browser would drop fails with `BROWSER_VALUE_REJECTED`, and the field keeps its value. `<select>`: the option whose value or text matches; a multiple select takes one option per line, and an empty value clears it; a disabled option fails with `BROWSER_OPTION_DISABLED`. Checkbox and radio: `true` / `false`, and other words fail; a selected radio is cleared by selecting another option of its group. File input: absolute paths of existing files, one per line. A disabled or read-only control fails with `BROWSER_NOT_EDITABLE`. A label's text line stands for its control. |
| `type_text` | Insert the text at the page's focused field, found through open shadow roots and same-origin frames. Fails with `BROWSER_NO_FOCUSED_FIELD` when nothing editable has focus and with `BROWSER_NOT_EDITABLE` when the field is disabled or read-only. While a prompt is open, it sets the prompt's answer. |
| `keypress` | Key events inside the page, US layout (Shift+1 gives `!`). Alt+Left / Alt+Right / F5 / Ctrl+R go back, forward and reload. Enter accepts and Escape dismisses an open JavaScript dialog or leave-page prompt. Shortcuts of the browser window (Ctrl+L, Ctrl+T, Ctrl+W, …) fail with `BROWSER_UI_SHORTCUT`. |
| `scroll` | With an element: a wheel event at it; the result also reports the offset of the nearest box that scrolls by itself. With `browserTab` alone: the document scrolls, and a wheel at the viewport center is used only when the document cannot move. The result reports the page offset before and after. |
| `screenshot` | The tab's visual viewport without scroll bars, captured inside the browser. The stated width and height are the image's own; pixels are page pixels, not screen coordinates. A tab that is not painting (a background tab of a visible window, or a minimized window) answers a capture only while another one is pending, so the lane asks again every 0.5 s; it returned in 0.4–6 s on Chrome 155 and Edge 156, without activating or restoring the window. DSH's pointer is hidden for the capture. |
| `wait_for` | `element` and `text` conditions poll the page. |
| `activate_window` | Bring the tab to the front of its window. |
| `close_window` | Close the tab. If the page asks before it closes, the result reports the dialog; `keypress` Enter closes the tab, Escape keeps it. |

`browserTab` cannot be combined with `windowTitle`, `processId`, `nativeWindowHandle` or `x`/`y`.

After an action the server waits only for what the action started. A load it started gets up to 15 s for its document and up to 3 s more for the load event, so a page whose last resources never arrive still answers. Requests the action set off get up to 3 s, then the DOM has to stay quiet for 250 ms (up to 1.5 s). A navigation whose server has not answered within 15 s keeps running, and the result says `stillLoading` with `navigatingTo`. The result then returns what changed: `pageChange` is `diff` (added, changed and removed lines), `full` (after a navigation or a mostly new page) or `unchanged`. Results carry `verification: "sent"`: the page state after the action is evidence to check, not a judgement that the goal was met. They also report what the action set off beyond the page:

- `openedTabs`: a link or a script opened a tab; its id works as `browserTab`.
- `downloads`: file and state. The agent browser saves to `%USERPROFILE%\.dsh\dsh-computer-use-win\downloads`.
- `fileChooser`: an upload control was clicked. `set_value` on `fileChooser.input` with file paths uploads them; the agent browser never opens a file dialog.
- `stillLoading`, `tabClosed`.

An alert, confirm, prompt or leave-page dialog blocks the page. It is reported as soon as it opens, whichever call raised it: a click, a page load, a change handler run by `set_value`, a navigation away. Until it is answered, every call except `keypress` Enter/Escape, and `type_text` for a prompt, fails fast with `BROWSER_DIALOG_OPEN`. Actions in one tab run one at a time, in order; reads do not wait, and a call cancelled while it waits for its turn never runs. A crashed page fails with `BROWSER_TAB_CRASHED` until its address is loaded again. Only headless agent tabs are activated internally before actions/capture so they paint. Visible agent windows and user tabs are never automatically activated.

The visible agent browser shows what DSH does without covering the page, as Codex's Browser Use does. Its window frame is DSH blue. The tab DSH works in shows a blue arrow badge as its icon from the call's first command until the call ends and 2.5 s more, and in DSH for as long as the host holds the turn; then the page's own icon returns (a link the badge added is turned into a touch icon and removed, so Chrome drops it). A small glowing arrow moves to where DSH clicks, scrolls or types, with a ring on clicks. Both live in an isolated world: the arrow sits in a closed shadow root inside a `pointer-events: none`, `aria-hidden` element, its changes never reach the page's mutation observers, and screenshots hide it. A stopped call takes the badge off at once. A modal dialog holds page scripts, so the icon catches up when the dialog closes.

The outline header reminds the model that page content is untrusted. The Chromium outline includes same-origin, cross-origin and nested iframe content. Element ids bind frame, renderer and document; frame navigation/removal invalidates them. With browserTab, click/double_click/move/scroll use CSS viewport x/y and drag uses a viewport path. Parent-page occlusion is checked before element clicks; all frame text remains untrusted and sensitive fields are redacted.

### WSL browser and upload behavior (0.6.9)

When the server runs inside WSL (`IN_WSL`), the agent browser discovers installed Linux Chrome, Chromium, or Microsoft Edge binaries (or `WCU_BROWSER_EXE`) and launches them over same-OS FD 3/4 `--remote-debugging-pipe` without CDP TCP ports, `--no-sandbox`, or automatic browser downloads. Visible launches check `DISPLAY` / `WAYLAND_DISPLAY` (failing with `BROWSER_DISPLAY_UNAVAILABLE` when WSLg is unavailable unless `headless` / `WCU_BROWSER_HEADLESS=1` is set). Ephemeral profiles stay on POSIX filesystems outside `/mnt/<drive>` DrvFs mounts, Windows and WSL PID namespaces are isolated during liveness checks and cleanup, and persistent `kept-profile` (`browserSignIn`) is explicitly rejected in WSL (`BROWSER_KEPT_PROFILE_UNSUPPORTED_IN_WSL`). With `WCU_BROWSER_ATTACH_USER=1`, WSL locates Windows Chrome/Edge `DevToolsActivePort` read-only via `wslpath` without port scanning or auto-retries, reporting `natUnreachable` in WSL2 `nat` mode and allowing loopback `127.0.0.1` connection in `mirrored` mode; downloads from a Windows browser map back to Linux paths. File uploads (`normalizeUploadPath` in `mcp/policy.mjs`) resolve POSIX symlinks against the target browser's filesystem (`win32` vs `linux`) and reject WSL-only paths targeting a Windows browser with `WCU_POLICY_DENIED` while keeping single-use approval grant paths consistent.

### Environment

| Variable | Effect |
|---|---|
| `WCU_BROWSER_LANE=off` | Turn the lane off; `browserTab` and page ids fail with `BROWSER_LANE_UNAVAILABLE`. |
| `WCU_BROWSER_APP` | `default`, `edge`, `chrome`, `firefox` (the experimental Firefox-family lane) or `custom`: the browser the lane runs. DSH setting `browserApp` sets it; with `custom`, the setting `browserPath` becomes `WCU_BROWSER_EXE`, and an empty path means `default`. |
| `WCU_BROWSER_SIGNIN=1` | The agent browser keeps one profile per browser (`kept-edge`, `kept-chrome` under `WCU_BROWSER_PROFILE`), so sites signed in to there stay signed in. DSH setting `browserSignIn` sets it; off by default. |
| `WCU_BROWSER_EXE` | The browser executable the agent browser runs, overriding `WCU_BROWSER_APP`. A Firefox-family program (its `application.ini` carries the Firefox App.ID) runs in the headless Firefox-family lane, and the agent's instructions describe that lane; another program runs as a Chromium browser. Set by the DSH setting `browserPath` when `browserApp` is `custom`. |
| `WCU_BROWSER_HEADLESS=1` | Opt in to headless agent browsing. Default is visible (`0`). DSH setting `browserVisible` controls this value. |
| `WCU_BROWSER_PROFILE` | Where agent profiles are created, kept ones included. |
| `WCU_BROWSER_DOWNLOADS` | Where the agent browser saves downloads. |
| `WCU_BROWSER_CDP_URL` | Connect to this DevTools endpoint as well. |

`health` reports the lane: whether it is enabled, the chosen and resolved browser, whether sign-ins are on, the agent browser executable, the endpoints found and the browsers connected.

## batch — guarded action sequences

`windows_computer_use_batch` accepts one explicit native window (`nativeWindowHandle`, or an unambiguous `windowTitle`/`processId`) or a connected Chromium `browserTab`, and `steps` containing 1–20 `{action, arguments}` objects. Actions: click, double_click, move, drag, scroll, type_text, keypress, focus, invoke, set_value and wait, plus expect in a `browserTab` (see [Page targets and expect](#page-targets-and-expect-browser)). Each step uses its usual argument schema and semantic validation; the entire plan is checked before the first action. Per-action settings restrictions still apply even when batch itself is allowed. New-tab/connect operations and target changes are refused inside a batch. Chromium coordinate actions cannot fall through to desktop input; unsupported BiDi batch requests fail explicitly.

Actions execute sequentially with their existing cancellation, stale-element, foreground, stop-key and input checks. A batch holds the server lease so other MCP calls cannot interleave. It stops after an error, cancellation or uncertain dispatch. Detected navigation, a dialog/chooser, a closed target or a new window stops it before the next action, retaining the completed prefix (`ok: false`, `isError`, `stopReason` names the change). The same change caused by the last action completes the plan: `ok` is true, `stopReason` is `completed` and `afterLastStep` names the change, so a fill-and-submit plan whose submit navigates is not reported as a failure. `timeoutMs` is checked between actions; the current action keeps its own bounded deadline. UI changes scheduled for later are not predictable: do not batch an unseen decision. Native guards compare window identity/title, ignoring an unsaved-changes mark (`*`, `●` or `•`) at either end of the title, and top-level windows; another `#32770` dialog of the target's process blocks the plan, while the target itself may be a dialog. Use Chromium routing for reliable page navigation detection.

Intermediate Chromium outlines are suppressed. At the end the server returns compact per-step status plus one observation using an allowed tree or screenshot tool. If no observer is allowed it does not bypass the restriction. An unavailable final observation is reported without discarding completed steps. Results marked `sent` require the caller to inspect the final observation; they do not declare the task successful.

```json
{"browserTab":"t<current-tab>","steps":[{"action":"set_value","arguments":{"elementId":"t<current-tab>:<observed-input>","value":"text"}},{"action":"click","arguments":{"elementId":"t<current-tab>:<observed-button>"}}]}
```

### Page targets and expect (browser)

Some flows must read the page before they act, such as "tick only the rows whose name matches, then confirm" (#136). For these, a browser batch step can name its element by `target` instead of `elementId`, and an `expect` step can check the page. No page script runs. Right before each action, the server matches the target against the page's accessibility tree, the same way `find` reads it. The action then runs with the element id it found and keeps its usual validation, approval and stop checks. Both `target` and `expect` read the page like `find`, so the `find` setting governs both.

`target` takes:

| Property | Meaning |
| --- | --- |
| `text` | Text in the element's own name or value. Case and spaces are ignored, as in `find`. With `exact: true` the whole name or value must match. |
| `rowText` | Text in the element's row: prefers a same-frame semantic row (`row`, `listitem`, `treeitem`, `option`, `article`). Without row roles, uses the highest local container holding only this peer control inside a repeating container of at least two peer controls; never crosses landmarks/lists/iframes or treats a single-control page as one row. Requires `controlType`. |
| `controlType` | The same names as `find`: `button`, `checkbox`, `link`, `edit`, `listitem`, `text`, and so on. |
| `checked`, `selected`, `expanded`, `disabled` | Only elements in that state. |
| `match` | `one` (default): stop the plan when none or several match (`notFound`, or `ambiguous` with up to five candidates). `first`: the first match in page order. `all`: act on every match, reading the page again after each action (see below). |
| `max` | With `match: "all"`, the most elements to act on: 10 by default, at most 20. |

With `match: "all"`:

- When nothing matches, the step does nothing (`matched: 0, acted: 0`) and the plan goes on.
- Initial candidates are bounded before acting (`tooMany` if over `max`). Stable elements in the same document are deduplicated by their element id (so two same-name buttons are each acted on once, and a button whose label changes on click is never clicked twice). When a virtual list redraws rows into new DOM nodes, unique row text identifies remaining rows; if redrawn elements lack unique identities or new unplanned matches appear, the step stops (`ambiguous`) instead of guessing.
- An interrupted `match: "all"` step is not counted in `completed`.

Targets work with click, double_click, move, focus, invoke, set_value and scroll. Browser `click` also accepts optional `modifiers` (`["Control"]`, `["Shift"]`, `["Alt"]`) on Chromium tabs for multi-select (such as Ctrl-clicking list rows); desktop clicks and Firefox BiDi tabs refuse `modifiers` explicitly. When an element's name repeats its container's, such as the text inside a button, the match counts once, as the outer element.

`expect {target, count, timeoutMs}` waits until the page shows `count` matches of `target`:

- `count` is a number from 0 to 50, or `{min, max}`. By default it is at least one.
- `timeoutMs` is from 0 to 15000; by default the page is read once. Transient navigation/frame errors retry within `timeoutMs`; dialogs stop immediately with `stopReason: "dialog"`.
- When the count does not hold, the plan stops with `stopReason: "expectation"` and the step reports the count it saw.
- Once satisfied, `expect` refreshes the batch's page baseline on the same document so later steps on a newly navigated page continue cleanly.

A navigation still stops the plan before an action, as with element ids, but not before an `expect`, which reads the new page.

Readable page labels (`name` and `row`) from matched targets, ambiguous candidates, `expect` hits, browser dialog messages, and opened-tab titles/URLs are placed in a separate `Batch page details` block wrapped with the per-call `pageContentBoundary` (not inside the trusted JSON summary).

A `set_value` through a target is classified as a page element of the batch tab. A local file sent through it therefore asks for approval before the batch starts, like any upload; local file uploads refuse `match: "all"` so an upload approval always binds to a single target.

```json
{"browserTab":"t<current-tab>","steps":[
 {"action":"expect","arguments":{"target":{"text":"共 0 项"},"count":0,"timeoutMs":5000}},
 {"action":"click","arguments":{"target":{"rowText":"Movie","controlType":"checkbox","checked":false,"match":"all"}}},
 {"action":"expect","arguments":{"target":{"rowText":"Movie","controlType":"checkbox","checked":false},"count":0}},
 {"action":"click","arguments":{"target":{"text":"确定","controlType":"button"}}},
 {"action":"expect","arguments":{"target":{"text":"下载任务添加成功"},"timeoutMs":5000}}]}
```

Firefox (BiDi) tabs do not support targets, `expect`, or `click.modifiers` yet. There, read element ids with `find` and batch them.

### Save and run saved workflows

Saved workflows (固定工作流 in the Chinese interface) use `batch.testCase`. Use it after a verified workflow in a single native window or connected Chromium page. The Windows user's library is in `%USERPROFILE%\.dsh\dsh-computer-use-win\test-cases`. A standalone server can override it with `WCU_TEST_CASE_DIR`. Each UTF-8 Markdown file shows the numbered steps and contains the executable versioned JSON definition. Save returns the file path. Omit the target to list cases or show one by name.

```json
{"browserTab":"<current-tab>","testCase":{"operation":"save","name":"Save settings","steps":[{"action":"set_value","controlType":"Edit","name":"City","parameter":"city"},{"action":"invoke","controlType":"Button","name":"Save"},{"action":"expect","controlType":"heading","name":"Settings saved"}]}}
```

Saving checks the final expectation against the current screen and executes no earlier step. An existing name requires `replace:true`. Keep input values in run parameters. A run uses a fresh explicit target and stops on the first failed step. Right before the action that should produce an expected result, the run checks that the result is not showing yet. If it is, the run stops with `checkpointAlreadyPresent` instead of passing on an old message: reset the window or page first, or record an expected result that appears only after the steps. Use `show` to inspect the saved definition before running it.

```json
{"testCase":{"operation":"list"}}
{"testCase":{"operation":"show","name":"Save settings"}}
{"browserTab":"<current-tab>","testCase":{"operation":"run","name":"Save settings","values":{"city":"Harbin"}}}
```

Use `click`, `invoke`, `set_value` and `expect` for uniquely named controls. On Windows, `automationId` can refine the name and control type. Every step resolves its selector again. Browser cases match the saved origin and page path. Native cases check the application executable, window title and class. Keep workflows that navigate or open another window in separate cases. The result includes the number of completed steps and observation calls. A failing step reports its index and expected label.

For text-only checks, `expectText` reads the connected page or uses Windows OCR. For a custom-drawn Windows button, record `clickText` with its label and a window-relative `region`. Follow it immediately with `expectText` and a region containing the **new** visible result. Before clicking, the runner checks that the result is absent, recognizes the button in its own region, and posts one background click. It then waits for the result to appear. A missing label, duplicate match or unconfirmed outcome stops the run.

**Browser workflow recording, drafts, and DevTools import (`0.6.9`, `version: 2`).** `batch.testCase.operation` also supports:

- `start_record` (requires explicit `browserTab` on a visible DSH dedicated browser and non-skippable host confirmation or a trusted single-use local `intentRef`; refuses user/extension tabs with `WCU_POLICY_DENIED` and headless browsers with `WORKFLOW_RECORDING_REQUIRES_VISIBLE_BROWSER`): records single-tab `navigate`, `click`, `set_value` (neutral keys `field_1`/`field_2`, never raw typed values or passwords/OTPs), `keypress` (`Enter`), and `wait_for` steps, including SPA `Page.navigatedWithinDocument` transitions.
- `stop_record` (optional `browserTab`, defaults to the active recording session): detaches listeners once (concurrent calls return the same draft) and saves an unconfirmed local draft (`draftId`) under `test-cases/drafts/`.
- `list_drafts` / `discard_draft`: lists strictly field-whitelisted draft metadata (no titles, selectors, or URL templates) or deletes one by `draftId` (no target required).
- `import_devtools`: accepts only a trusted, single-use, TTL- and profile-bound `importRef` prepared locally via `scripts/workflow-local.mjs import <file>` (never raw `devtoolsJson` or `devtoolsPath` from the model). Strictly validates Chrome DevTools Recorder JSON exports (up to 100 steps; discards `step.value`; rejects non-`primary` click buttons, unimplemented `waitForElement` predicates, `waitForExpression`, iframe `frame` steps, non-main targets, and remote `file://` host authorities) into an unconfirmed local draft.
- `save_draft`: requires non-skippable host confirmation or a trusted single-use `intentRef`, reuses the verified draft snapshot, and promotes `draftId` with confirmed `name` (optional `description`, `replace`, `stepIndices`, `parameters`) into a persistent `version: 2` Markdown/JSON workflow (no `browserTab` required).
- `run` on a `version: 2` browser workflow requires explicit DSH agent `browserTab`, accepts runtime inputs only through a trusted, single-use, digest- and profile-bound `valuesRef` prepared via `scripts/workflow-local.mjs values <name>` (rejecting model-supplied inline `values` and `valuesPath`), verifies exact origin + path-segment routes (including trailing/repeated slashes and dispatch-time re-checks), refuses conflicting multi-candidate selectors without returning raw selectors, halts with `WORKFLOW_MANUAL_BARRIER` on CAPTCHAs, redacted path or query/hash routes, or live DOM sensitive inputs (`type`, `autocomplete`, `name`, `id`, `aria-label`, `placeholder`, and associated `<label>` / `aria-labelledby`), and requires single-use `policy.mjs` approval (`WCU_APPROVAL_REQUIRED`) for `risky: true` actions (all saved v2 clicks and `Enter` submissions). Stored drafts, workflows, model responses, and `diagnostics.mjs` / `recordCall` logs omit raw input values, URL queries/fragments/credentials, and screenshots. See [workflow recording design](../workflow-recording-design.md).

### Learning notes (自我学习)

`batch.experience` saves, lists and forgets short notes about one program or site. The tool definition carries it unless Learning is **Off** (`learningMode`, default `explicit`; `WCU_LEARNING_MODE` for a standalone server). Use it only when the user asks to learn or remember how a task was done. A note belongs to the target's program (executable file name, such as `WeChat`) or site (host without `www.`, with a non-default port). `save` needs that window or `browserTab`; nothing is clicked or typed.

```json
{"browserTab":"<current-tab>","experience":{"operation":"save","note":"Fill City with set_value; Save is a plain button.","kind":"do"}}
{"nativeWindowHandle":123456,"experience":{"operation":"save","note":"type_text into the Save As path box fails; use set_value.","kind":"avoid"}}
{"experience":{"operation":"list"}}
{"experience":{"operation":"forget","id":"1a2b3c4d"}}
```

The first window or page observation (`snapshot`, `accessibility_tree`, `find`) of that program or site in a DSH turn carries `experience: {app, notes, hint}` with up to three active notes: notes the user asked for first, then by how often the turns they were shown in went well. A turn whose last computer-use call failed counts against each note it showed; three such turns in a row switch a note off, and a stop by the user counts against it without switching it off. With `auto`, the server also appends one line per action call to `calls.jsonl`: program or site, tool, control type and short search term for `find`, `wait_for` and `ocr`, dispatch method and error code, never typed values, page text or screenshots. At each turn end the adapter keeps one record per turn and, at `learningFrequency` (`daily`, `weekly`, `tasks20`), asks the session's model once to turn new records into notes. Everything stays in `%USERPROFILE%\.dsh\dsh-computer-use-win\experience` (`WCU_EXPERIENCE_DIR` overrides it). The settings page uses `/dsh-computer-use-win/api/experience`: GET lists the notes and the review state, POST switches, deletes or reviews.

## Opt-in attachment to the selected user browser

`WCU_BROWSER_ATTACH_USER=1` is set by the off-by-default DSH `browserAttachUser` setting. Discovery only reads the selected browser's `DevToolsActivePort`. The available entry exposes a stable `<browser id>:connect` handle; use `set_value` with that handle and value `connect` after asking the user to click Allow. Only that explicit request starts a handshake. Listings show available/waitingForPermission/connected/disconnected/timedOut/notAllowed/cancelled, and never retry a user connection. While connected, `attachUser.connected` is true and its instruction tells the agent to use the browser without connecting or asking again; `disconnected` means the browser closed the connection. A connected browser is kept until disconnect or server shutdown; shutdown leaves the user's browser alive. URLs of user-opened tabs omit query/fragment in listings, `tab` and `openedTabs` metadata, page headers and the `BROWSER_INTERNAL_PAGE` error, also after the agent navigates such a tab, while tabs created through `new-tab` retain their complete URLs. Not covered: page content such as a link's `href`, page titles, download URLs, and an address the agent passed to `:address`, which `navigatingTo` and `BROWSER_NAVIGATION_FAILED` repeat. Explicit `WCU_BROWSER_CDP_URL` remains the operator-configured standalone route and takes precedence.

## The DSH browser extension

The DSH setting `browserExtension` (on by default, experimental, #112) passes these to the server for the local browser lane (not VM work modes, not the Firefox family), where the plugin set the extension up for the current Windows user:

| Variable | Meaning |
|---|---|
| `WCU_BROWSER_EXTENSION_PIPE` | Named pipe the extension's native-messaging host connects to, one per Windows user. Each host that passes the handshake is one browser profile. |
| `WCU_BROWSER_EXTENSION_SECRET_FILE` | 32-byte key. Host and server each sign both fresh nonces with an HMAC (role-prefixed); the host checks the server's proof before it forwards anything. |
| `WCU_BROWSER_EXTENSION_STATE_FILE` | The server writes the browsers connected now, for the settings page. |
| `WCU_BROWSER_EXTENSION_SEEN_FILE` | The server records each browser the extension has connected from. |
| `WCU_BROWSER_EXTENSION_SETUP` | `0` or `1` forces the adapter's per-user setup off or on; by default a plugin under TEMP or in a git checkout is not set up. |

A connected extension browser is listed with `source: "extension"` and `status: "connected"`, with no connect handle, and `browserLane.extension` explains it only while one is connected. The extension answers browser-level commands with `chrome.tabs` and sends tab-level ones through `chrome.debugger`; cross-site frames are child sessions from `Target.setAutoAttach` (Chrome 125+). A tab is attached while DSH works in it and released when its badge goes idle after the turn (`Target.detachFromTarget`; not while a dialog is open), so the browser's debugging bar shows only during the work. Cancel on that bar, or Stop in the extension's popup, sends the browser-level event `DSH.userStopped`: the server stops the turn like the stop key (`COMPUTER_USE_STOPPED_BY_USER`), and the extension refuses to attach again for 10 s (`USER_STOPPED`). Not available through the extension: `Browser.close`, browser contexts, and `SystemInfo.getProcessInfo`. With Connect browser also on, a browser the extension already serves is not offered for remote debugging: its candidate is not listed, `attachUser.instruction` points to the extension browser, and `<browser id>:connect` fails with `BROWSER_ATTACH_UNAVAILABLE`, so no Allow prompt appears.

With companion 0.6.7, compatible connectors advertise `library` on their browser entry in `list_windows`. Use `set_value` with `<browser>:library-<source>` and a search phrase for `bookmarks`, `history`, `sessions`, `topSites` or `downloads`. A pending response contains a `requestId`. Ask the user to preview and share in the extension. Collect once using `<browser>:library-result` with that ID as the value. Shared titles, URLs and filenames are untrusted data. An expired or declined request shares nothing. Older connectors omit these handles.

For supported same-origin links clicked in the main frame and direct same-origin attachment navigations, the connector reports `downloads` on page actions. A later snapshot can report progress for ongoing transfers. `completed` and `canceled` are browser-reported terminal states. `trackingEnded` means observation stopped before a terminal state arrived. `suggestedFilename` may differ from the final saved name. Use the extension’s local download search to find the actual path. Companion 0.6.6 does not receive these events.
