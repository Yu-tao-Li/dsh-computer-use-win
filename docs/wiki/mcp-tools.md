# MCP tools (`dsh-computer-use-win` `v0.7.4`)

The Node server enforces the same schemas returned by `tools/list` for both DeepSeek Harness (DSH) and standalone Windows AI Harnesses (see [computeruse.win](https://computeruse.win/)). Unknown properties, wrong types, and out-of-range values fail before backend execution. Tool names are prefixed `windows_computer_use_`; the DSH bridge adds `mcp__wincu__`. On DSH `0.3.0-rc.3+` (tested through `0.4.0-rc.2`), each chat selects either **CUWin Plugin** or **DSH Official** (mutually exclusive; if a call from the previous engine is still running in the same chat session, an overlapping call from the other engine returns `WCU_ENGINE_BUSY` until the in-flight call finishes, without locking the UI toggle or the whole turn).

Every tool except health and tools accepts two display-only arguments: `plan`, up to eight short strings of at most 40 characters each, and `task`, its 1-based task number from 1 to 8. In DSH, Plan mode requires a plan on the first call of each local turn. A call missing that plan is refused before it runs. Send it again only when the plan changes. Auto mode groups similar calls without a plan. The server validates these arguments and removes them before dispatch to the action backend. MCP initialization explains both parameters.

## Observation and task verification

Gecko desktop trees now apply the same depth accounting to unnamed Gecko layout panes as Chromium panes: window-scoped reads reach page content at default depths, while desktop overviews remain bounded. This is independent of the experimental browser lane; it does not claim that every Firefox/ESR provider needs Chromium-style warm-up.

## Launch an application

For repeated local builds, see [Trusted build folders](../computer-use-settings.md#trusted-build-folders). In non-elevated DSH with Full Access, use `{"target":"D:\\Dev\\Demo\\build\\windows\\run-1\\Demo.exe"}` after choosing the output folder. This exception starts the verified executable directly on the selected desktop with the Windows profile environment. It uses the EXE's folder as its working directory and can share the worker's job lifetime. Other launches retain the routing described below.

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

The user's work mode adjusts this on the user's desktop. Low disruption (the default) never keeps a window in front: `activate` is ignored except by activate_window, and minimized targets stay minimized (`WCU_TARGET_MINIMIZED`) until explicitly restored with activate_window and re-read. Before borrowing the foreground, it waits while the user holds a key or mouse button (`WCU_USER_INPUT_HELD` after 10 seconds, nothing sent), has input-method text not yet committed (`WCU_USER_COMPOSING` after 5 seconds, nothing sent), is actively typing between keystrokes (`WCU_USER_BUSY` after 8 seconds, timing only with no key content, nothing sent), or has a full-screen app or presentation in front (`WCU_USER_FULLSCREEN` after 20 seconds, nothing sent); a wait longer than half a second is reported as `waitedForUserMs`. Pure background element actions, hidden desktops and the browser lane do not wait. While a borrowed step runs, sudden user keys and mouse actions are held and replayed to their window (the result says so in `userInput`), while a window DSH worked in stays in front the user's next key gives the foreground back first (`userInputNotice` on the next result says so), switching windows between batch steps stops without reclaiming focus (`WCU_USER_SWITCHED_WINDOW`), and untargeted input refuses (`INPUT_TARGET_LOST`) instead of falling back to the foreground window if the recorded work window closed or hid. Foreground keeps the window at the front for every input action (`activate:true`), with no wait. A server started without DSH settings keeps the behaviour described above. health reports the mode as `workMode` (`quiet`, `fast` or `direct`).

Without a window target, the active window is the window the operation series last gave input to, while it is open, else the foreground window. Background element actions count too: after set_value, invoke, a pattern click or an element scroll, that element's window is the one a following targetless keypress or type_text goes to. Input and observations without a target use it, so after the foreground went back to the user they keep to DSH's window; snapshot captures that window when it is behind another one. health.activeWindow still reports the real foreground window.

keypress and type_text report `deliveredTo`: the window that got the input (`nativeWindowHandle`, `processId`, `title`), `via` (how it was chosen: `window target`, `last DSH window` or `front window`) and, when that window was in front and answered messages, `focus`, the control with the keyboard focus, such as `Edit 'Address and search bar'`. With `via: front window` (no window target, and DSH had not worked in a window this turn) the result's verification is `unconfirmed`.

Reads, list_windows, wait, background dispatch and element actions that start in the background take a quiet lease: they honour a stopped series but show no indicator and arm no global Esc. An element action (invoke, set_value, scroll on an element) or type_text in auto mode that turns out to need real input fails in the background attempt with WCU_NEEDS_INPUT before anything is sent, and the server runs it again with the indicator and Esc. Text DSH pastes carries the clipboard formats that keep it out of clipboard history and the cloud clipboard, and the previous clipboard is restored.

Foreground physical input (SendInput mouse/keyboard, SetCursorPos, drag, foreground scroll/type_text/keypress, including quiet-upgraded foreground borrows) is also protected by the physical corner failsafe (enabled by default; disable with `WCU_FAILSAFE=0`, tune with `WCU_FAILSAFE_CORNER="x,y"`, `WCU_FAILSAFE_RADIUS` 1–100 default 12, `WCU_FAILSAFE_HOLD_MS` 0–10000 default 500). Parking the physical mouse in the reachable top-left corner for `holdMs` refuses further foreground physical input (`EMERGENCY STOP`) before moving the pointer or stealing focus; moving the mouse away resumes. Pure background UIA patterns, `PostMessage`, hidden desktops (`desktop:"background"`), and the browser lane are exempt from the host cursor corner check and use DSH stop/cancellation instead. `health` reports both boolean `failsafe` and structured `failsafeDetails`.

## Published tool contracts

### tools — discovery, on-demand loading, tab borrowing, artifacts & PDF printing

The DSH bundle defaults to **All**: the 25 tools plus management; a saved preset or custom list is kept. **On demand** (`lazy`) starts with management alone, with all 25 desktop/action tools allowed on demand. **Essentials** (`lite`) includes eleven common tools plus management; **Custom** loads the user's selection. Standalone MCP defaults to All. `windows_computer_use_tools` accepts `operation: list | describe | enable | disable | reset | browser_borrow | browser_return | reverify_artifact | list_artifacts | register_artifact | rename_artifact | print_to_pdf`:

- **Tool management (`list`, `describe`, `enable`, `disable`, `reset`)**: optional `names`, an array of short or complete tool names (or standalone `["*"]` with `enable`/`disable`). `describe` requires exactly one name and returns its original full description and schema. `enable`/`disable` require `names` and send a tool-list change notification on changes. `reset` takes no names and restores the user's startup set. Invalid names never partially change the list. Discovery does not start PowerShell.
- **Task-scoped extension tab borrowing (`browser_borrow`, `browser_return`, requires Browser Connector `0.2.0`)**: requires `taskId` (1–128 chars) and optional `browserId` (1–64 chars). `browser_borrow` additionally requires `tabs` (1–20 entries, each `{ browserTab | tabId, access?: "read_only" | "read_write" }`, default `read_only`) to request user-approved borrowing of already-open non-incognito tabs. `browser_return` returns all tabs borrowed by `taskId` (user-owned tabs are never closed). Older `0.1.2` extensions return `BROWSER_EXTENSION_UPGRADE_REQUIRED`. Stripped when Browser control is disabled.
- **Artifact management (`list_artifacts`, `register_artifact`, `rename_artifact`, `reverify_artifact`)**: lists session-scoped `$artifact:<id>` tokens, registers or renames verified local files under full policy/privacy-curtain/component gates (preserving MOTW and CaMeL taint monotonically), and re-verifies in-place edited artifacts (`child_revision` lineage).
- **Local PDF printing (`print_to_pdf`)**: separates physical printers (Class A high-risk) from local `Microsoft Print to PDF` / `WPS PDF`, and handles two-stage `splwow64.exe` / `PrintDialog.exe` Save Print Output As `#32770` dialogs.

When the startup set is the management entry alone and at least one desktop tool is allowed (On-demand / `lazy` startup), `initialize` returns `instructions` describing the desktop capability and the requirement to enable tools first; that entry's own description states the capability too. A management-only start otherwise leaves no desktop tool name from which a model can infer what this server does. Other startup sets omit `instructions`, including a Custom checklist that allows no desktop tool: enabling one there is refused, so the capability must not be claimed.

See [on-demand tools](../tool-context.md) for bilingual configuration and client compatibility notes. The contracts below describe all desktop capabilities; they are not all injected in Essentials (`lite`) mode. Compact advertised prose does not remove their parameter validation.

### health

Check that the Windows UI Automation backend, screenshot capture, and input stack are available.

| Argument | Type | Default / bounds |
|---|---|---|

### snapshot

Capture a screenshot and a UI Automation tree for the active window or desktop (or browser document pane via `scope: "web_content"`). In a Chromium-based window (Electron, Chrome/Edge, CEF, WebView2) the first observation enables the page's accessibility tree; `webContent` reports whether it is ready. With `browserTab`, returns the tab's accessibility outline and viewport image in the background. For `#32770` and WPS Qt file/overwrite dialogs, key controls are pinned to top-level `nativeDialog`.

| Argument | Type | Default / bounds |
|---|---|---|
| scope | string | `active_window` / `desktop` / `web_content`; default: `"active_window"` (`web_content` targets browser panes directly with `webContentFallback: true` fallback) |
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| browserTab | string | Browser tab handle from `list_windows` or `new-tab` |
| activate | boolean | default: false |
| viewMode | string | control/content/raw; default: "control" |
| includeOffscreen | boolean | default: false |
| detailLevel | string | `outline` / `summary` / `compact` / `full`; default: `"compact"` (`outline` returns a compact semantically pruned indented text tree saving 85%+ tokens) |
| focusQuery | string | 1–120 chars; bilingual intent query to expand matching subtrees and fold unrelated branches |
| includeDiagnostics | boolean | default: false; `browserTab` only: include redacted recent console and network error diagnostics |
| monitor | integer | 0–31; desktop scope only: capture a specific monitor index from `health.monitors[]` |
| annotate | string | `none` / `som` / `history` / `som+history`; default: `"none"` (Set-of-Mark `[1]..[60]` and/or failed-click history crosshairs) |
| grid | string | `none` / `3x3` / `4x3` / `coords`; default: `"none"` (`3x3`/`4x3` labeled cells, or `coords` translucent pixel-coordinate ruler lines for bitmap windows such as VM/RDP) |
| gridCell | string | pattern `^[A-Da-d][1-3]$`; crop-zoom a labeled grid cell (for `3x3`/`4x3` only; mutually exclusive with `clip` and `grid: "coords"`) |
| gridStep | integer | 4–1000; default `50`; requires `grid: "coords"`: minor line spacing in screen physical pixels (or CSS pixels for `browserTab`) |
| gridMajorStep | integer | 4–4000; default `200` (`>= gridStep`); requires `grid: "coords"`: major line and coordinate label spacing |
| gridLabels | boolean | default `true`; requires `grid: "coords"`: draw coordinate numbers on major lines (`false` = translucent lines only on dense UIs) |
| includeStructuredExcerpt | boolean | default: false; bounded (`<= 500 ms`) read-only UIA table/grid (up to 40 rows) or File Explorer excerpt |
| treeTimeoutMs | integer | default: 5000; min: 100; max: 30000 |
| maxBytes | integer | min: 2000; max: 2000000; byte budget for the result, see below |
| includeScreenshot | boolean | default: true |
| captureWindow | boolean | default: false |
| maxWidth | integer | default: 1600; min: 0; max: 7680 |
| maxDepth | integer | default: 5; min: 0; max: 12 |
| maxNodes | integer | default: 250; min: 1; max: 2000 |

### accessibility_tree

Read the UI Automation tree without taking a screenshot (or a browser outline with `browserTab`). In a Chromium-based window (Electron, Chrome/Edge, CEF, WebView2) the first observation enables the page's accessibility tree; `webContent` reports whether it is ready.

| Argument | Type | Default / bounds |
|---|---|---|
| scope | string | `active_window` / `desktop` / `web_content`; default: `"active_window"` |
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| browserTab | string | Browser tab handle from `list_windows` or `new-tab` |
| activate | boolean | default: false |
| viewMode | string | control/content/raw; default: "control" |
| includeOffscreen | boolean | default: false |
| detailLevel | string | `outline` / `summary` / `compact` / `full`; default: `"compact"` |
| focusQuery | string | 1–120 chars; bilingual intent query to prioritize matching subtrees |
| includeDiagnostics | boolean | default: false; `browserTab` only: include redacted recent console/network error diagnostics |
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
| scope | string | `active_window` / `desktop` / `web_content`; default: `"active_window"` |
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| browserTab | string | Browser tab handle to search page outline |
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

Return UI Automation or browser element information for an `elementId` or a coordinate (`x`, `y`). When inspecting a browser coordinate, returns Top-4 `nearbyInteractive`, pointer `cursorKind`, a 3-level `containmentChain`, and flags ambiguous micro-targets (`COORDINATE_AMBIGUOUS_MICROTARGET`).

| Argument | Type | Default / bounds |
|---|---|---|
| elementId | string |  |
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| browserTab | string | Browser tab handle |
| activate | boolean | default: false |
| viewMode | string | control/content/raw; default: "control" |
| includeOffscreen | boolean | default: false |
| detailLevel | string | compact/full; default: "compact" |
| x | integer | Desktop physical pixel X or browser CSS viewport X |
| y | integer | Desktop physical pixel Y or browser CSS viewport Y |
| includeStructuredExcerpt | boolean | default: false; bounded (`<= 500 ms`) read-only UIA table/grid, Office/WPS COM (`<= 350 ms`), File Explorer, or browser table excerpt |

### click

Click a screen coordinate or the center of a UI Automation element (or a browser page element/CSS viewport point). `dispatch: 'auto'` (default) = a left click on a desktop element runs in the background (`BM_CLICK` on a Win32 button, else its UIA Invoke/Toggle pattern); a coordinate click is real `SendInput`: the target comes forward for it, a point that shows another window is refused (`POINT_COVERED`), then the pointer and foreground go back; `dispatch: 'background'` = `PostMessage` into the target window's queue; `dispatch: 'foreground'` = always foreground `SendInput`. Supports `expectEffect` inline post-action verification and browser `expectDialog`, `expectRow`, `viewportFingerprint`, and `modifiers`.

| Argument | Type | Default / bounds |
|---|---|---|
| elementId | string |  |
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| browserTab | string | Browser tab handle |
| activate | boolean | default: false |
| viewMode | string | control/content/raw; default: "control" |
| includeOffscreen | boolean | default: false |
| expectRow | string | 1–200 chars; browser virtual-list row identity guard |
| viewportFingerprint | string | pattern `^vf_[0-9a-f]{12}$`; browser viewport staleness guard |
| x | integer | Desktop: signed physical pixel X; `browserTab`: CSS viewport pixel X |
| y | integer | Desktop: signed physical pixel Y; `browserTab`: CSS viewport pixel Y |
| button | string | left/right/middle; default: "left" |
| modifiers | array | Chromium browser clicks: up to 3 of `Control` / `Shift` / `Alt` |
| dispatch | string | auto/background/foreground; default: "auto" |
| expectEffect | object | `{ kind, match?, timeoutMs? }` — inline post-action transition expectation (13 kinds, see below) |
| expectDialog | object | `{ action: "accept"|"dismiss", promptText? }` — `browserTab` only, non-high-risk JS dialogs (refuses `beforeunload` & Class A) |
| observeAfter | string | `none` / `delta` / `outline`; attach post-action delta or outline observation inline (also supported on `double_click`, `move`, `drag`, `scroll`, `type_text`, `keypress`, `invoke`, `set_value`, and `launch_app`) |
| focusQuery | string | 1–120 chars; bilingual intent filter used with `observeAfter` |

### double_click

Double click a screen coordinate or the center of a UI Automation element (or browser page element/CSS viewport point). Supports the same dispatch modes as click (background posts a real `WM_LBUTTONDBLCLK`).

| Argument | Type | Default / bounds |
|---|---|---|
| elementId | string |  |
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| browserTab | string | Browser tab handle |
| activate | boolean | default: false |
| viewMode | string | control/content/raw; default: "control" |
| includeOffscreen | boolean | default: false |
| expectRow | string | 1–200 chars; browser virtual-list row identity guard |
| viewportFingerprint | string | pattern `^vf_[0-9a-f]{12}$` |
| x | integer |  |
| y | integer |  |
| button | string | left/right/middle; default: "left" |
| dispatch | string | auto/background/foreground; default: "auto" |

### move

Move the mouse pointer to a screen coordinate or the center of an element (or hover inside a `browserTab`).

| Argument | Type | Default / bounds |
|---|---|---|
| elementId | string |  |
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| browserTab | string | Browser tab handle |
| activate | boolean | default: false |
| viewMode | string | control/content/raw; default: "control" |
| includeOffscreen | boolean | default: false |
| viewportFingerprint | string | pattern `^vf_[0-9a-f]{12}$` |
| x | integer |  |
| y | integer |  |

### drag

Drag through a path of coordinates, or semantically from `fromElementId` to `toElementId` with optional `modifiers` (without manual coordinate math).

| Argument | Type | Default / bounds |
|---|---|---|
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| browserTab | string | Browser tab handle |
| activate | boolean | default: false |
| viewportFingerprint | string | pattern `^vf_[0-9a-f]{12}$` |
| fromElementId | string | 1–200 chars; semantic drag source element ID (pair with `toElementId`) |
| toElementId | string | 1–200 chars; semantic drag destination element ID (pair with `fromElementId`) |
| modifiers | array | up to 3 of `Shift` / `Control` / `Alt` held during drag |
| path | array | min items: 2 (`[{x, y}, ...]`); required when `fromElementId`/`toElementId` are omitted |
| button | string | left/right/middle; default: "left" |

### scroll

Scroll at a screen coordinate or an element. An element scrolls in the background first (`WM_VSCROLL`/`WM_HSCROLL` on a Win32 control with its own scroll bar, else the UIA ScrollPattern of the element or of its nearest scrolling ancestor) and reports `scrollPercent` before/after; otherwise the wheel is real input at the point, with the foreground and pointer given back. Positive `deltaY` scrolls down; 120 is one wheel notch, which scrolls the lines set for the wheel in Windows.

| Argument | Type | Default / bounds |
|---|---|---|
| elementId | string |  |
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| browserTab | string | Browser tab handle |
| activate | boolean | default: false |
| viewMode | string | control/content/raw; default: "control" |
| includeOffscreen | boolean | default: false |
| expectRow | string | 1–200 chars; browser virtual-list row identity guard |
| viewportFingerprint | string | pattern `^vf_[0-9a-f]{12}$` |
| x | integer |  |
| y | integer |  |
| deltaY | integer | default: 480 |
| deltaX | integer | default: 0 |

### type_text

Type text into the focused control of the target (or active) window. `method: 'auto'` (default) types into a focused Win32 edit in the background using `EM_REPLACESEL`; other controls and multiline text use lossless clipboard paste (`Win+V` excluded). Supports verified `$artifact:<id>` tokens for `#32770` dialogs. Password and sensitive controls are blocked pre-dispatch (`DESKTOP_PASSWORD_FIELD_BLOCKED` / `HIGH_RISK_CLASS_A`) before typing or readback. For non-sensitive desktop controls with `expectEffect: { kind: "value_equals" }`, full unclipped values are compared via exact ordinal equality before truncating the 200-character public preview (`verifyValue`).

| Argument | Type | Default / bounds |
|---|---|---|
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| browserTab | string | Browser tab handle |
| activate | boolean | default: false |
| text | string | required |
| method | string | auto/clipboard/sendinput/background; default: "auto" |
| focusMode | string | preserve/main; default: "preserve" |
| restoreClipboard | boolean | default: true |
| expectEffect | object | `{ kind, match?, timeoutMs? }` — inline post-action transition expectation |

### keypress

Press a key or key chord, such as Ctrl+L, Enter, Alt+F4, or Shift+Tab. The Windows key is blocked by design. The keys go to the target window, else the window DSH last worked in this turn, else the window in front; it comes forward for them and then gives the foreground back, unless a menu or dialog they opened is showing. The result's `deliveredTo` names the window and its focused control that received the keys (see "Foreground, pointer and the takeover indicator"). dispatch:'background' supports only a single printable character (posted as WM_CHAR to the focused control of the target window, no foreground steal); chords and functional keys must use dispatch:'foreground' (SendInput).

| Argument | Type | Default / bounds |
|---|---|---|
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |
| keys | array | min items: 1; required |
| thenKeys | array of chords | 1–40 following chords (desktop foreground or Chromium `browserTab`; Firefox BiDi returns `BROWSER_BIDI_UNSUPPORTED`); total interval budget `<= 10000 ms` (`thenKeys.length * intervalMs`); Win/Meta chords disallowed; cannot combine with `holdMs` |
| intervalMs | integer | 0–500 ms between chords; default: 60 (total `thenKeys.length * intervalMs <= 10000 ms`) |
| holdMs | integer | 0–10000 ms; default: 0; Chromium `browserTab` only (holds the key chord across animation frames before releasing; guaranteed `keyUp` cleanup on cancel/dialog/deadline) |
| dispatch | string | foreground/background; default: "foreground" |
| browserTab | string | Browser tab handle |
| expectEffect | object | `{ kind, match?, timeoutMs? }` — inline post-action transition expectation |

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
| expectRow | string | 1–200 chars; browser virtual-list row identity guard |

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
| expectRow | string | 1–200 chars; browser virtual-list row identity guard |
| action | string | default/expand/collapse/scroll_into_view; default: "default" |
| fallbackClick | boolean | default: true |
| expectEffect | object | `{ kind, match?, timeoutMs? }` — inline post-action transition expectation |

### set_value

Set a value in the background (`EM_REPLACESEL` on a Win32 edit, else UIA `ValuePattern` or numeric `RangeValuePattern`), or focus and type as fallback. Accepts verified `$artifact:<id>` tokens for file inputs and `#32770` dialogs. Password and sensitive fields are blocked pre-dispatch (`DESKTOP_PASSWORD_FIELD_BLOCKED` / `HIGH_RISK_CLASS_A`). Non-password desktop writes and browser writes perform live readback verification (under Firefox BiDi, verifying the original node remains `isConnected` on the bound document instance). Whether keyboard focus moves to the element depends on the app; when a key must follow in that field (such as Enter in a search box), call `focus` on the element first.

| Argument | Type | Default / bounds |
|---|---|---|
| elementId | string | required |
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| browserTab | string | Browser tab handle |
| activate | boolean | default: false |
| viewMode | string | control/content/raw; default: "control" |
| includeOffscreen | boolean | default: false |
| expectRow | string | 1–200 chars; browser virtual-list row identity guard |
| value | string | required |
| matchBy | string | `auto` / `label` / `value`; browser `<select>` only |
| fallbackType | boolean | default: true |
| restoreClipboard | boolean | default: true |
| expectEffect | object | `{ kind, match?, timeoutMs? }` — inline post-action transition expectation |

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

Capture a window, monitor, desktop, or browser tab without querying UIA. Returns an image plus `origin`/`bounds` and `imageScale` for mapping image pixels to physical SCREEN coordinates (`screen = origin + image / imageScale`; `browserTab` returns CSS viewport pixels). Supports lossless `clip` + `zoom` (1–4×, across desktop, Chromium, and Firefox BiDi), `fullPage` browser captures, visual Set-of-Mark (`annotate`), labeled cell grids (`grid: "3x3"|"4x3"` + `gridCell`) and translucent pixel-coordinate ruler grids (`grid: "coords"` with `gridStep`, `gridMajorStep`, `gridLabels` — ideal for pure-bitmap VMware/Hyper-V/VirtualBox/RDP/VNC windows; enforces a combined major+minor union cap of 400 lines per axis prioritizing major lines, is drawn only on the output PNG returned to the model, never fed into local OCR/`vision`, and live-masks visible password/OTP fields even on a first direct screenshot), plus exact frame-hash deduplication (`skipIfUnchanged`). A minimized window shows only its title strip; the result then says `minimized: true` with a warning (`activate_window` restores it).

| Argument | Type | Default / bounds |
|---|---|---|
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| browserTab | string | Browser tab handle |
| activate | boolean | default: false |
| scope | string | active_window/desktop; default: "active_window" |
| elementId | string | Crop screenshot around a specific desktop or browser element (`padding` optional, mutually exclusive with `fullPage`/`gridCell`) |
| padding | integer | Padding pixels around `elementId` crop |
| clip | object | `{ x, y, width >= 4, height >= 4 }` — lossless ROI crop (mutually exclusive with `fullPage` and `gridCell`) |
| clipSpace | string | `window` / `screen`; desktop only (window-relative or signed virtual-screen physical pixels) |
| zoom | number | 1–4; lossless crop-zoom scale (`imageScale` reflects `zoom` so `screen = origin + img / imageScale` holds) |
| fullPage | boolean | default: false; `browserTab` only: capture full scrollable page (mutually exclusive with `clip`/`zoom`) |
| monitor | integer | 0–31; desktop scope only: capture a specific monitor index from `health.monitors[]` |
| annotate | string | `none` / `som` / `history` / `som+history`; default: `"none"` |
| grid | string | `none` / `3x3` / `4x3` / `coords`; default: `"none"` (`coords` draws translucent pixel-coordinate ruler lines mapped to physical screen coordinates on desktop, including negative multi-monitor coordinates, or CSS pixels on `browserTab`) |
| gridCell | string | pattern `^[A-Da-d][1-3]$`; crop-zoom a labeled cell (mutually exclusive with `clip` and `grid: "coords"`) |
| gridStep | integer | 4–1000; default `50`; requires `grid: "coords"`: minor grid line spacing in target coordinate pixels |
| gridMajorStep | integer | 4–4000; default `200` (`>= gridStep`); requires `grid: "coords"`: major grid line and label spacing |
| gridLabels | boolean | default `true`; requires `grid: "coords"`: draw coordinate numbers on major lines (`false` for lines-only overlay on dense toolbars) |
| skipIfUnchanged | boolean | default: false; skip returning image bytes when exact frame hash matches previous capture (also attaches 64-bit `dHash` similarity metadata) |
| maxWidth | integer | default: 1600 (raised automatically up to 3840 when zoomed/cropped); min: 0; max: 7680 |

### wait_for

Wait for a window, UIA/DOM element, visible text, URL change, or browser network state. `condition: "window"` uses native window enumeration; `"element"` uses a bounded UIA or DOM query; `"text"` uses OCR on desktop or text search on `browserTab`; `"url"`, `"network_idle"`, and `"network_status"` apply to `browserTab` (`url` never echoes query tokens in results or diagnostics; `network_idle` / `network_status` return `BROWSER_NETWORK_UNAVAILABLE` if network monitoring is refused). Returns `verification: "observed"` only when the condition was verified; truncated UIA absence is inconclusive.

| Argument | Type | Default / bounds |
|---|---|---|
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| browserTab | string | Browser tab handle |
| activate | boolean | default: false |
| condition | string | `window` / `element` / `text` / `url` / `network_idle` / `network_status`; default: `"window"` |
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

Move, resize (`width`/`height >= 100`), snap to a monitor work area (`snap`), or change window state (`state`) at signed screen physical pixel coordinates without activating the window, clamped to active monitor work areas. Refreshes the homing cache for coordinate-based actions.

| Argument | Type | Default / bounds |
|---|---|---|
| windowTitle | string |  |
| processId | integer | min: 1 |
| nativeWindowHandle | integer | min: 1 |
| activate | boolean | default: false |
| x | integer | Signed physical screen pixel X (required unless `state` or `snap` is provided) |
| y | integer | Signed physical screen pixel Y (required unless `state` or `snap` is provided) |
| width | integer | optional; min: 100 physical pixels |
| height | integer | optional; min: 100 physical pixels |
| state | string | optional; `normal` / `maximize` / `minimize` / `restore` |
| snap | string | optional; `left` / `right` / `top_left` / `top_right` / `bottom_left` / `bottom_right` / `center` |
| monitor | integer | optional; 0–31 monitor index from `health.monitors[]` |

## Dual-track `v7` outcomes, `expectEffect`, `$artifact:` / `$snippet:` bridges & concurrency (`0.7.0`)

- **Dual-track `v7` outcomes & universal `observeAfter`**: both browser and desktop actions return a structured `v7` outcome block (`confirmed`, `unconfirmed`, `pending`, `rejected`) alongside legacy `verification` fields. Interactive tools (`click`, `double_click`, `move`, `drag`, `scroll`, `type_text`, `keypress`, `invoke`, `set_value`, `launch_app`) accept optional `observeAfter` (`none` / `delta` / `outline`) and `focusQuery` to return post-action state inline; post-navigation browser `observeAfter` waits for bounded `load` + blocking-XHR completion (up to 1.4 s + 0.6 s). When `requiresTerminal: true` is set on a batch step, subsequent writes stop unless independent evidence is observed. Failed or intercepted calls can attach error-only diagnostic hints (`v7.recovery.learnedHint`, 0 tokens on success).
- **Inline `expectEffect` (13 declarative kinds)**: accepted on `click`, `invoke`, `set_value`, `type_text`, `keypress`, `scroll`, and `batch` steps (`{ kind, match?, timeoutMs? }`, `timeoutMs` 50–15000): `same_page_update`, `url_prefix`, `url_contains`, `url_change`, `text_appear`, `text_disappear`, `dialog_open`, `dialog_close`, `download_start`, `tab_open`, `value_equals`, `window_change`, and `network_response`. Unexpected redirects, modals, or missed transitions report `TRANSITION_MISMATCH`. `download_start` requires synchronous click initiation proof and unique non-empty `frameId`/context/origin matching in `Browser.downloadWillBegin` (`download_attribution_ambiguous` on competition); `tab_open` on `new-tab` verifies the newly created tab without parent false positives.
- **`$artifact:<id>` & `$snippet:` cross-lane bridges**: disk-verified browser downloads and verified desktop Save As outputs receive session-scoped `$artifact:art_<8-hex>` tokens usable in `launch_app.arguments`, `set_value.value`, `type_text.text`, and `drag.files`. Every cross-lane resolution runs second-pass TOCTOU identity and streaming full-file SHA-256 verification (up to **256 MiB**), blocking tampering (`WCU_ARTIFACT_TOCTOU_CHANGED`), OneDrive cloud placeholders (`WCU_ARTIFACT_CLOUD_PLACEHOLDER`), and **45** executable/macro extensions (`WCU_ARTIFACT_EXECUTABLE_FORBIDDEN`). Bidirectional `$snippet:snp_<8hex>` passes up to `256 KiB` of structured data between browser and desktop (inheriting CaMeL taint, warning on CSV/DDE formulas for spreadsheet targets, never issued on password fields).
- **Native `#32770` & WPS Qt OS dialog relay**: browser-triggered open/save/overwrite/print/external-protocol dialogs acquire a 120 s TTL focus mutex (`BROWSER_OS_DIALOG_OPEN`), pin key controls in `snapshot.nativeDialog`, support `<15 ms` `inspect_native_dialog` and single-IPC `bridge_fill_and_confirm` (`BRIDGE_DIALOG_STILL_OPEN` if unclosed), and enforce `validateNativeDialogPath` (**45** blocked executable/macro extensions, `WCU_NATIVE_DIALOG_PATH_DENIED`).
- **Locator cache & multi-conversation concurrency**: bounded `LiveLocatorCache` (500 entries / 7 days) caches unique `count === 1` non-Class-A anchors and re-verifies live before reuse. In DSH, multiple conversations can interleave browser work on different tabs (with a 15 s same-tab wait queue and hardware `Esc` cancellation); when another conversation holds the desktop lock (`COMPUTER_USE_BUSY`), passive `wait` wakes immediately upon lock release without disturbing the active turn.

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
| `new-tab`, `dsh:new-tab`, `agent:new-tab`, `b1c2d:new-tab` | `set_value` with a web address opens a background tab: `new-tab` uses the preferred connected browser or agent browser; `dsh:new-tab` / `agent:new-tab` target the isolated agent browser; `b1c2d:new-tab` targets that specific connected browser. |

Chromium starts on demand. In `list_windows` and `health`, `browserLane.agent.state` distinguishes `notStarted`, `starting`, `ready` and `failed`. No browser entries are expected before the first request. Use `set_value` with only `{"elementId":"new-tab","value":"https://example.com/"}`, then pass `opened.id` as `browserTab` to read the page. A startup failure includes an error code and the process exit reason when available. To read the same visible Windows window after such a failure, take its `nativeWindowHandle` from `list_windows` and call `snapshot` with `browserTab` omitted or set to `"desktop"`. The explicit desktop marker requires a Windows target. Get a fresh desktop observation before using element IDs or coordinates. Desktop foreground keypresses may then use `thenKeys`.

### Tools

| Tool | With `browserTab` or a page element id |
|---|---|
| `snapshot`, `accessibility_tree` | The page as an accessibility outline: one line per element, `[id] role "name" value="…" (states)` with static-shell and `@repeat(N)` sibling folding, `treeDeltaBase` diffing, and `viewMode: "content"` direct DOM text extraction (merging same-origin `<iframe>` body text). `snapshot` adds the viewport image unless `includeScreenshot` is false. |
| `find` | Elements whose name or value contains the query (case and whitespace ignored); `controlType` maps UIA names such as `Button`, `Edit` or `Hyperlink` to page roles. A match deep inside a long text shows the words around it. No OCR. |
| `element_info` | Tag, type, link, placeholder, value, checked, text (up to 4,000 characters), and page pixel bounds; supports coordinate inspection `(x, y)` with Top-4 `nearbyInteractive`, `cursorKind`, and 3-level `containmentChain`. |
| `click`, `double_click`, `invoke` | Mouse events at the element's center inside the page after scrolling it into view (with 7-point occlusion recovery); `invoke` also supports `action: "expand" | "collapse" | "scroll_into_view"`. Covered elements fail with `BROWSER_ELEMENT_COVERED`; disabled elements fail with `BROWSER_ELEMENT_DISABLED`; `<select>` options resolve by `index`/`value`/`label`. |
| `move` | Hover inside the page. |
| `focus` | DOM focus; an element that cannot take focus fails with `BROWSER_NOT_FOCUSABLE`. |
| `set_value` | Text fields and editable content (native `Ctrl+A` + `Backspace` clear for rich editors, optional `commit: "enter"|"blur"`). Date, time, month, week, color and range inputs take ISO values; `<select>` resolves by `index`/`value`/`label`; checkbox/radio take `true`/`false`; file inputs accept absolute paths. |
| `type_text` | Insert text at the focused field (locking original node identity across auto-advancing inputs) through open/closed shadow roots and same-origin frames. Fails with `BROWSER_NO_FOCUSED_FIELD` or `BROWSER_NOT_EDITABLE`. |
| `keypress` | Key events inside the page (`thenKeys` supports up to 40 keys within a 10 s total interval budget). `Alt+ArrowLeft` / `Alt+ArrowRight` / `Alt+Left` / `Alt+Right` / `F5` / `Ctrl+R` navigate history and reload. `Enter` accepts and `Escape` dismisses JS dialogs. Browser UI shortcuts fail with `BROWSER_UI_SHORTCUT`. |
| `scroll` | With an element: wheel event at it (reporting nearest inner scroll container offset); with `browserTab` alone: scrolls document. Supports `expectEffect`. |
| `screenshot` | Visual viewport, `fullPage`, `clip` + `zoom` (1–4×), `elementId` + `padding`, or `grid: "coords"` ruler overlay inside the browser (CSS viewport pixels), with `skipIfUnchanged` exact frame-hash deduplication. |
| `wait_for` | Polls `element`, `text`, `url`, `network_idle`, or `network_status` on `browserTab`. |
| `activate_window` | Bring the tab to the front of its window. |
| `close_window` | Close the tab. If the page asks before it closes, the result reports the dialog; `keypress` Enter closes the tab, Escape keeps it. |

`browserTab` cannot be combined with `windowTitle`, `processId`, `nativeWindowHandle` or `x`/`y`.

After an action the server waits only for what the action started. A load it started gets up to 15 s for its document and up to 3 s more for the load event, so a page whose last resources never arrive still answers. Requests the action set off get up to 3 s, then the DOM has to stay quiet for 250 ms (up to 1.5 s). A navigation whose server has not answered within 15 s keeps running, and the result says `stillLoading` with `navigatingTo`. The result then returns what changed: `pageChange` is `diff` (added, changed and removed lines), `full` (after a navigation or a mostly new page) or `unchanged`. Results carry `verification: "sent"`: the page state after the action is evidence to check, not a judgement that the goal was met. They also report what the action set off beyond the page:

- `openedTabs`: a link or a script opened a tab; its id works as `browserTab`.
- `downloads`: file and state. The agent browser saves to `%USERPROFILE%\.dsh\dsh-computer-use-win\downloads`.
- `fileChooser`: an upload control was clicked. `set_value` on `fileChooser.input` with file paths uploads them; the agent browser never opens a file dialog.
- `stillLoading`, `tabClosed`.

An alert, confirm, prompt or leave-page dialog blocks the page. It is reported as soon as it opens, whichever call raised it: a click, a page load, a change handler run by `set_value`, a navigation away. Until it is answered, every call except `keypress` Enter/Escape, and `type_text` for a prompt, fails fast with `BROWSER_DIALOG_OPEN`. Actions in one tab run one at a time, in order; reads do not wait, and a call cancelled while it waits for its turn never runs. A crashed page fails with `BROWSER_TAB_CRASHED` until its address is loaded again. Only headless agent tabs are activated internally before actions/capture so they paint. Visible agent windows and user tabs are never automatically activated.

The visible agent browser shows what DSH does without covering the page, as Codex's Browser Use does. Its window frame is DSH blue. While DSH works in a tab — from the call's first command until the call ends and 2.5 s more, and in DSH for as long as the host holds the turn — the page shows a subtle blue edge glow, a top-right session pill, and a small glowing arrow that moves to where DSH clicks, scrolls or types, with a ring on clicks. The page's own favicon `<link>` elements and `document.title` are never modified (avoiding persistent browser favicon/history pollution on broken icons or interrupted turns). The entire indicator lives in an isolated world inside a closed shadow root on a `pointer-events: none`, `aria-hidden` element, updates inside the shadow root never reach the page's mutation observers, and screenshots hide it. A stopped call clears the indicator at once. A modal dialog holds page scripts, so the indicator catches up when the dialog closes.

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

## batch — guarded action sequences, workflows & site recipes

`windows_computer_use_batch` accepts one explicit native window (`nativeWindowHandle`, or an unambiguous `windowTitle`/`processId`) or a connected Chromium `browserTab`, and `steps` containing 1–20 `{action, arguments, ...}` objects. Supported actions: `click`, `double_click`, `move`, `drag`, `scroll`, `type_text`, `keypress`, `focus`, `invoke`, `set_value`, `wait`, `expect`, `scroll_until`, `backtrack`, and `bridge_wait_dialog`. Top-level `batch` also accepts `expectDialog`, `precondition`, `scopeEnvelope`, `parallel`, `collectObservations`, `finalObservation` (`auto | delta | outline | tree | screenshot | ocr | none`), `readBackIds` (up to 8 controls), `testCase` (saved workflows), `recipe` (declarative local site recipes), and `experience` (unless Learning is Off). Each step uses its usual argument schema and semantic validation; the entire plan is checked before the first action. Per-action settings restrictions, `hardGate` accumulation, and CaMeL cross-origin taint checks apply before dispatch.

Key `0.7.0` batch capabilities:

- **`collectObservations`** (`"none"` default | `"content"` | `"outline"`, browser): read-only multi-step browser collection traversing multiple same-origin list/email items in a single call under a whole-response `<10 KiB` UTF-8 budget (preserving short items verbatim, applying 7:3 head+tail truncation with `truncated: true` on long items, folding repeated headers/footers, skipping returns to the starting list URL, citing the baseline step number on identical repeats, supporting `Alt+ArrowLeft`/`Alt+ArrowRight` history navigation, and strictly forbidding writes, downloads, and cross-origin transitions).
- **`parallel: true`** (browser, read-only): executes independent read-only steps concurrently and returns step-ordered inline MCP `image` blocks bounded by decoded-byte and count limits (`BATCH_PARALLEL_IMAGE_BUDGET_EXCEEDED`).
- **`precondition`** & **`scopeEnvelope`**: declarative pre-dispatch checks (`urlPrefix` with origin-only redacted diagnostics, `windowTitleContains`, `targetState`, `noActiveModal`, `onViolation: "reject_self_examine" | "skip_if_satisfied"`) and explicit allowed-scope envelopes (`WCU_SCOPE_ENVELOPE_VIOLATION`, re-checked on delayed redirects after trailing `wait`).
- **Post-navigation trailing `wait` / `wait` + `expect`**: allows a trailing `wait` or `wait` + `expect` after a browser navigation step (`afterLastStep: "navigation"`) while continuing to block post-`wait` non-`expect` actions, and surfaces sanitized `downloads[]` (`$artifact:<id>`) on step summaries.
- **`scroll_until`** (browser & desktop): declaratively scrolls a page or container (`containerElementId` or `elementId` alias, `deltaY`, `maxScrolls` `1..15` default `8`, `stopAtBottom` default `true`) until `find` (`{ name?, text?, rowText?, rowKey?, automationId?, controlType?, role?, exact? }`) matches, with zero dynamic JS; when `stopAtBottom: true`, `find` may be omitted to scroll to the bottom/end of the page or container; immediately aborts on cross-document or `pushState` navigation.
- **`saveTabAs` & `$alias:<name>`** (browser): binds a newly opened tab in one step to a single-batch alias (`$alias:<name>` / `$alias:<name>:<id|address>`) for later steps in the same batch (forbids stale reuse on duplicate aliases).
- **`onMismatch`** (`"stop"` default | `"skip"`): `"skip"` is strictly restricted to read-only/idempotent steps; write and destructive steps always fail closed (`"stop"`).
- **`expectEffect` / `expectDialog` / `requiresTerminal`**: per-step inline transition expectations (13 kinds), safe non-high-risk dialog pre-authorization, and strict terminal-evidence gating before subsequent writes.
- **`bridge_wait_dialog`** (desktop/cross-lane): waits for a browser-triggered `#32770` / WPS Qt native OS dialog, resolves live `uia:rt:...` control handles from `nativeDialog.controls`, and clears the modal relay lock cleanly on close/submit/cancel.
- **`backtrack`** (`{ toStateId?, steps? }`): bounded rollback through the single authoritative BEAP `StateGraph` with a **hard maximum of 5 steps** (`BACKTRACK_LIMIT_EXCEEDED`), stepping strictly along verified plan steps while advancing the live cursor, refusing to cross any recorded irreversible action (`BACKTRACK_IRREVERSIBLE_BARRIER`), and reporting unsupported Firefox BiDi rollback explicitly at plan time.

### Declarative local site recipes (`batch.recipe`, `0.7.0`)

`batch.recipe` executes pure declarative JSON site recipes stored under `recipes/builtin/` (ships with `github-repo-meta`, `arxiv-paper-meta`, and 5 additional read-only public-site recipes), `installed/`, and `overrides/` (zero scripts or symlinks/junctions allowed):

| Property | Meaning |
| --- | --- |
| `op` | required: `"list"` / `"show"` / `"run"` / `"dry_run"` |
| `site`, `command` | recipe site ID and command name (required for `show` / `run` / `dry_run`) |
| `params` | command parameters validated against the recipe manifest |
| `valuesRef` | optional trusted single-use parameter reference |
| `browserTab` | optional explicit tab; when omitted, prefers reusing a same-origin, path-matched warm read-only tab |
| `minIntervalMs` | optional per-site throttle interval (0–5000 ms) |

Pre-dispatch gates enforce exact origins, path-segment boundaries (so `/catalog` never matches `/catalogue`), and subtool enablement, and cold-start recall surfaces built-in recipes even before any workflows or notes are saved.

Actions execute sequentially with their existing cancellation, stale-element, foreground, stop-key and input checks. A batch holds the server lease so other MCP calls cannot interleave. It stops after an error, cancellation or uncertain dispatch. Detected navigation, a dialog/chooser, a closed target or a new window stops it before the next action, retaining the completed prefix (`ok: false`, `isError`, `stopReason` names the change). The same change caused by the last action completes the plan: `ok` is true, `stopReason` is `completed` and `afterLastStep` names the change, so a fill-and-submit plan whose submit navigates is not reported as a failure. `timeoutMs` is checked between actions; the current action keeps its own bounded deadline. UI changes scheduled for later are not predictable: do not batch an unseen decision. Native guards compare window identity/title, ignoring an unsaved-changes mark (`*`, `●` or `•`) at either end of the title, and top-level windows; another `#32770` dialog of the target's process blocks the plan, while the target itself may be a dialog. Use Chromium routing for reliable page navigation detection.

Intermediate Chromium outlines are suppressed. At the end the server returns compact per-step status plus one observation using an allowed tree or screenshot tool. If no observer is allowed it does not bypass the restriction. An unavailable final observation is reported without discarding completed steps. Results marked `sent` require the caller to inspect the final observation; they do not declare the task successful.

```json
{"browserTab":"t<current-tab>","steps":[{"action":"set_value","arguments":{"elementId":"t<current-tab>:<observed-input>","value":"text"}},{"action":"click","arguments":{"elementId":"t<current-tab>:<observed-button>"}}]}
```

### Desktop batch examples

Choose one open window with `list_windows` and inspect it with `find` or `snapshot`. Substitute its handle and the actual UI Automation names or IDs below. Launch programs separately. Use a batch when the next action is already known. If the choice depends on what you read, finish the batch at that point.

**Wait for a calculation, then view the result.** The two checks wait for the progress bar to reach 100 and for the button to become enabled. Waiting repeats the check only. It never runs the calculation again.

```json
{
  "nativeWindowHandle": 101,
  "steps": [
    {"action":"invoke","target":{"controlType":"Button","name":"Analyze","exact":true},"arguments":{"fallbackClick":false}},
    {"action":"expect","target":{"controlType":"ProgressBar","name":"Analysis progress"},"arguments":{"value":100,"read":true,"timeoutMs":10000}},
    {"action":"expect","target":{"controlType":"Button","name":"Show trace"},"arguments":{"state":"enabled","timeoutMs":3000}},
    {"action":"invoke","target":{"controlType":"Button","name":"Show trace"},"arguments":{"fallbackClick":false}}
  ],
  "finalObservation": "none"
}
```

**Compare two reports.** Capture the label now with `read:true`, advance the report and ask for the same control again with `$step:1`. Compare `steps[0].items[0].name` with `readBack[0].name`. If the app replaces the control, use another `expect` step with its locator instead of reusing the old ID.

```json
{
  "nativeWindowHandle": 101,
  "steps": [
    {"action":"expect","target":{"controlType":"Text","automationId":"Report"},"arguments":{"count":1,"read":true}},
    {"action":"invoke","target":{"controlType":"Button","name":"Next run","exact":true},"arguments":{"fallbackClick":false}}
  ],
  "readBackIds": ["$step:1"],
  "finalObservation": "none"
}
```

**Find a row in a long list.** `within` limits the search to one named container. Here only the Documents pane may scroll. The second step locates the button again in that pane. The same pattern distinguishes two sections that each have a “Refresh” button.

```json
{
  "nativeWindowHandle": 101,
  "steps": [
    {"action":"scroll_until","target":{"controlType":"Button","name":"Report 19","exact":true,"within":{"controlType":"Pane","name":"Documents"}},"arguments":{"maxScrolls":6}},
    {"action":"invoke","target":{"controlType":"Button","name":"Report 19","exact":true,"within":{"controlType":"Pane","name":"Documents"}},"arguments":{"fallbackClick":false}}
  ],
  "timeoutMs": 45000,
  "finalObservation": "none"
}
```

| Desktop `expect` argument | Behavior |
| --- | --- |
| `count` | Integer 0–50 or `{"min":1,"max":5}`. The default requires at least one match. A partial scan cannot prove an exact count or an upper bound. |
| `state` | `enabled`/`disabled`, `checked`/`unchecked`, `selected`/`unselected`, `expanded`/`collapsed`, `visible`/`offscreen`, `focused`/`unfocused`. These are UI Automation states. Visibility does not establish that a window is unobstructed. |
| `value` | Exact text (up to 200 characters) in an Edit or ComboBox, or a numeric range value such as progress. Use the actual scale of the control. |
| `read` | `true` includes `items` in the step result. Check `itemsTruncated`, `truncated` and `sensitive` before using the result. Up to 8 items per step and 20 per batch. |
| `timeoutMs` | 0–15000 ms to wait for that condition, within the batch budget. Defaults to one check. |

A selected item in an open desktop combo box can still change when the field loses focus. If UI Automation reports `combo_box_open`, the selection was sent and the batch stops before the next action. Do not repeat it. After the list closes and focus moves, check the original control with `{"action":"expect","target":{"controlType":"ComboBox","name":"Department"},"arguments":{"state":"collapsed","value":"Research"}}` before using that value. A matching field alone cannot confirm a server-side save.

Enable `find` for locators and `expect`, plus `element_info` for `read`, `value` or `readBackIds`. A state or value check requires one unambiguous result. With a timeout it can wait for a filtered list to settle to one match. Unknown states never satisfy a check. A mismatch stops later steps. If a job changes its title, use a fresh locator for the next action. Scoped actions and state, value or item checks need UI Automation. Use a fresh observation for custom-drawn controls or menus that close on their own.

**Read one table row.** For a grid that exposes rows as `DataItem` and cells as `Text`, use `{"action":"expect","target":{"controlType":"Text","within":{"controlType":"DataItem","name":"B-202","exact":true}},"arguments":{"count":4,"read":true}}`. Inspect the four labels in `items`. Use the column headers to interpret those labels. `within` takes one container locator and cannot be nested. If a label appears twice, specify the control type. A button and its child text can share a name.

### File Explorer example

**Check a file without opening it.** Run `list_windows` and inspect the folder's UI Automation tree first. In Details view, take the list name, file name and column ID from that tree. Replace `101` and the labels below with what Windows actually shows. Names depend on the display language and file extension settings. Check the size within the matching row. When a folder opens in the same window, find the next row by name again. If the app switches to another window, list windows and start a new batch there.

```json
{
  "nativeWindowHandle": 101,
  "steps": [
    {"action":"scroll_until","target":{"controlType":"ListItem","name":"weekly-48.txt","exact":true,"within":{"controlType":"List","name":"Items View","exact":true}},"arguments":{"maxScrolls":8}},
    {"action":"expect","target":{"controlType":"ListItem","name":"weekly-48.txt","exact":true},"arguments":{"state":"visible","timeoutMs":1500}},
    {"action":"expect","target":{"controlType":"Edit","automationId":"System.Size","within":{"controlType":"ListItem","name":"weekly-48.txt","exact":true}},"arguments":{"read":true,"count":1}}
  ],
  "finalObservation": "none"
}
```

Read `steps[2].items[0].value` for the displayed size. Explorer may round sizes. If a column is hidden or the provider does not expose it, inspect the view again. Do not infer a size from the next row. Use a unique `within` or a fresh `containerElementId` to keep scrolling in one list.

**Navigate by keyboard.** On the current desktop, check the focused control before a navigation key and verify the selection or value afterwards. When targeting a named Edit, use `fallbackType:false` to avoid typing if direct editing fails. A fresh window listing can identify the app for the next Edit navigation batch in the same turn. Check the results list separately. Reading the search text back confirms only what was entered. If the handle now points to a different process or window class, get a new listing. On a hidden desktop, use named controls. A plan requiring foreground focus, a foreground click, Tab or a dialog on the current desktop stops before editing.

### Desktop form example

Use `windows_computer_use_batch` once the window is known. Replace `101` and the two automation IDs with the observed values. Enable `find`, `set_value` and `element_info` alongside `batch`. Launch a new app separately and verify its window first.

```json
{
  "nativeWindowHandle": 101,
  "steps": [
    {"action":"set_value","target":{"automationId":"subject","controlType":"Edit"},"arguments":{"value":"heading"}},
    {"action":"set_value","target":{"automationId":"body","controlType":"Edit"},"arguments":{"value":"body text"}}
  ],
  "readBackIds": ["$step:1", "$step:2"],
  "finalObservation": "none"
}
```

`$step:N` refers to the control resolved at desktop step N, counting all steps from 1. It works with a targeted action or a unique, complete `expect` or `scroll_until` match. Readback runs at the end, so two writes to one field both refer to its final state. Inspect each `readBack` entry for `ok`, `value`, `truncated` or `error`. Password values are redacted. A stopped plan or window transition can make the reference unavailable. A failed readback does not undo a write. Never replay a completed prefix blindly.

Keep submission, payment, deletion and sending separate. A recognized button such as **Send** blocks an ad hoc desktop plan during preflight if its name is already known. A label discovered during lookup or on the live control stops the plan at that step. Custom labels, coordinates and shortcuts can have effects that are impossible to infer in advance.

If the second action stops, check `steps`, `stopReason` and `batchContinuation.doNotReplayIndices`. The first edit may already be in the application. Inspect the field with `element_info` if the step reference is unavailable. In a series of verified field writes the final step carries the cumulative unsaved-changes warning. Reading back the field verifies the text in the control, not a save to disk.

### Page targets and expect (browser)

Some flows must read the page before they act, such as "tick only the rows whose name matches, then confirm" (#136). For these, a browser batch step can name its element by `target` instead of `elementId`, and an `expect` step can check the page. No page script runs. Right before each action, the server matches the target against the page's accessibility tree, the same way `find` reads it. The action then runs with the element id it found and keeps its usual validation, approval and stop checks. Both `target` and `expect` read the page like `find`, so the `find` setting governs both.

`target` takes:

| Property | Meaning |
| --- | --- |
| `text` | Text in the element's own name or value. Case, whitespace, invisible formatting characters, and Private Use Area iconfont glyphs are normalized away (with a fallback for icon-only controls). With `exact: true` the normalized name or value must match whole. May be combined with `rowText` to pick a specific cell within a matched row. |
| `rowText` | Text in the element's row: prefers a same-frame semantic row (`row`, `listitem`, `treeitem`, `option`, `article`). When a grid/table renders each column cell as a sibling `listitem` or plain `text` node so the cell only holds its own text, upgrades safely to the enclosing single-row container without ever crossing multi-row lists/tables/iframes—and for containers without explicit row semantics (`row`/`LayoutTableRow`), verifies same-frame horizontal row alignment read-only so vertically stacked items are never merged into one row. Requires `controlType`. |
| `controlType` | The same names as `find`: `button`, `checkbox`, `link`, `edit`, `listitem`, `text`, and so on. Tip: when a site renders a zero-area custom checkbox (`BROWSER_ELEMENT_NOT_VISIBLE`), prefer `set_value` on the checkbox or target a visible sibling text cell in the same row using `text` + `rowText` + `controlType: "text"`. |
| `checked`, `selected`, `expanded`, `disabled` | Only elements in that state. |
| `match` | `one` (default): stop the plan when none or several match (`notFound`, or `ambiguous` with up to five candidates). `first` / `last`: pick the first or last match in page order (without 50-item truncation on `last`). `all`: act on every match, reading the page again after each action (see below). When duplicate list layers cover one copy with another matching copy, interactive targets skip only proven duplicate-mirror copies read-only without scrolling—never bypassing modals, non-modal blocking overlays (e.g. loading masks), or full overlays (`BROWSER_ELEMENT_COVERED`), and failing closed with `BROWSER_LOCATE_PROBE_INCOMPLETE` if the bounded read-only probe budget/timeout expires before resolving order. Desktop `batch` targets also support `one`, `first`, `last`, and `nth`, failing closed with `BATCH_TARGET_TRUNCATED` if UIA search hits its result or traversal limit before confirming `last` or an out-of-range `nth`. |
| `nth` | 1-based ordinal index (`1..50`) to pick a specific match (e.g. `nth: 2` for the second matching button). Mutually exclusive with `match` and `max`; fails with `BATCH_TARGET_NOT_FOUND` when out of range (or `BROWSER_LOCATE_PROBE_INCOMPLETE` / `BATCH_TARGET_TRUNCATED` if candidates cannot be exhausted within budget). |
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

**Browser, desktop, and hybrid v2 workflows, recording, drafts, and DevTools import (`0.6.9`–`0.7.0`, `version: 2`).** `batch.testCase.operation` also supports:

- `start_record`: starts single-tab demonstration recording (`navigate`, `click`, `set_value` with neutral `field_1`/`field_2` slots and zero raw plaintext/passwords/OTPs, `keypress`, and `wait_for`). On a visible DSH dedicated browser it requires non-skippable host confirmation or a trusted single-use local `intentRef` (refusing headless browsers with `WORKFLOW_RECORDING_REQUIRES_VISIBLE_BROWSER`); on connected user Chrome/Edge tabs, **Browser Connector `0.1.2`/`0.2.0`** supports controlled single-tab recording initiated directly from the extension side panel **Recording** tab (untrusted MCP calls targeting user/extension tabs remain blocked with `WCU_POLICY_DENIED`).
- `stop_record` (optional `browserTab`, defaults to the active recording session): detaches listeners once (concurrent calls return the same draft) and saves an unconfirmed local draft (`draftId`) under `test-cases/drafts/`.
- `list_drafts` / `discard_draft`: lists strictly field-whitelisted draft metadata or deletes one by `draftId` (no target required).
- `import_devtools`: accepts only a trusted, single-use, TTL- and profile-bound `importRef` prepared locally via `scripts/workflow-local.mjs import <file>` (or the Settings workbench `/dsh-computer-use-win/api/workflows`). Strictly validates Chrome DevTools Recorder JSON exports into an unconfirmed local draft while discarding raw `step.value`.
- `save_draft`: requires non-skippable host confirmation or a trusted single-use `intentRef`, reuses the verified draft snapshot, and promotes `draftId` with confirmed `name` into a persistent `version: 2` Markdown/JSON workflow (`browser_workflow`, `desktop_workflow`, or `mixed_workflow`).
- `run` (`testCase: { operation: "run", ... }`): executes saved `browser_workflow`, `desktop_workflow`, or `mixed_workflow` pipelines with priority-scored `SelectorBundle` / `UiaSelectorBundle` locators (**7 strategy tiers, up to 6 scored candidates per step**) and controlled self-healing (**read-only navigation steps only**, 6-gate same-origin unique match capped at 3 heals/run; **write and risky steps strictly forbid self-healing** and halt as `needsRecheck`). Supports runtime `$artifact:download_N` dynamic slot mapping (bound by producer step and originating tab, failing closed with `WORKFLOW_ARTIFACT_AMBIGUOUS` on multi-tab ambiguity), halts dependent steps if any write stays unconfirmed (`WORKFLOW_STEP_UNCONFIRMED`), enforces `WORKFLOW_MANUAL_BARRIER` on CAPTCHAs or live sensitive fields, and applies CaMeL cross-origin taint checks and single-use `policy.mjs` approvals for `risky: true` actions. One-click **Save as Workflow** (turn summary button or `/wincu save-workflow`) backfills verified downloads into `turn-trace.jsonl` automatically so hybrid flows link `$artifact:download_1` with zero manual edits. See [workflow recording design](../workflow-recording-design.md).

### Task notes (操作经验)

`batch.experience` saves, lists and forgets short notes about one program or site (tainted sessions require explicit approval `WCU_MEMORY_WRITE_APPROVAL` before calling `experience.save` or `testCase.save`). The tool definition carries it unless Task notes are **Off** (`learningMode`, default `explicit` / On request; `WCU_LEARNING_MODE` for a standalone server). Use it only when the user asks to learn or remember how a task was done. A note belongs to the target's program (executable file name, such as `WeChat`) or site (host without `www.`, with a non-default port). `save` needs that window or `browserTab`; nothing is clicked or typed.

Saving a note no longer evicts an older one at 12 entries. Each note is limited to 200 characters. The library can hold 300 apps and sites in total. A normal turn recalls up to 3 relevant notes per app or site. The settings list initially shows the most recent 12. [Migration guidance](../computer-use-settings.md#plugin-data-folder) explains which files are declared in `dsh.dataDirs` v2.

```json
{"browserTab":"<current-tab>","experience":{"operation":"save","note":"Fill City with set_value; Save is a plain button.","kind":"do"}}
{"nativeWindowHandle":123456,"experience":{"operation":"save","note":"type_text into the Save As path box fails; use set_value.","kind":"avoid"}}
{"experience":{"operation":"list"}}
{"experience":{"operation":"forget","id":"1a2b3c4d"}}
```

The first window or page observation (`snapshot`, `accessibility_tree`, `find`) of that program or site in a DSH turn carries `experience: {app, notes, hint}` with up to three active notes: notes the user asked for first, then by how often the turns they were shown in went well. A turn whose last computer-use call failed counts against each note it showed; three such turns in a row switch a note off, and a stop by the user counts against it without switching it off. With `auto`, the server also appends one line per action call to `calls.jsonl`: program or site, tool, control type and short search term for `find`, `wait_for` and `ocr`, dispatch method and error code, never typed values, page text or screenshots. At each turn end the adapter keeps one record per turn and, at `learningFrequency` (`daily`, `weekly`, `tasks20`), asks the session's model once to turn new records into notes. Everything stays in `%USERPROFILE%\.dsh\dsh-computer-use-win\experience` (`WCU_EXPERIENCE_DIR` overrides it). The settings page uses `/dsh-computer-use-win/api/experience`: GET lists the notes and the review state, POST switches, deletes or reviews.

## Opt-in attachment to the selected user browser

`WCU_BROWSER_ATTACH_USER=1` is set by the off-by-default DSH `browserAttachUser` setting. Discovery only reads the selected browser's `DevToolsActivePort`. The available entry exposes a stable `<browser id>:connect` handle; use `set_value` with that handle and value `connect` after asking the user to click Allow. Only that explicit request starts a handshake. Listings show available/waitingForPermission/connected/disconnected/timedOut/notAllowed/cancelled, and never retry a user connection. While connected, `attachUser.connected` is true and its instruction tells the agent to use the browser without connecting or asking again; `disconnected` means the browser closed the connection. A connected browser is kept until disconnect or server shutdown; shutdown leaves the user's browser alive. URLs of user-opened tabs omit query/fragment in listings, `tab` and `openedTabs` metadata, page headers and the `BROWSER_INTERNAL_PAGE` error, also after the agent navigates such a tab, while tabs created through `new-tab` retain their complete URLs. Not covered: page content such as a link's `href`, page titles, download URLs, and an address the agent passed to `:address`, which `navigatingTo` and `BROWSER_NAVIGATION_FAILED` repeat. Explicit `WCU_BROWSER_CDP_URL` remains the operator-configured standalone route and takes precedence.

## The DSH browser extension (`0.2.1`)

The DSH setting `browserExtension` (on by default, #112) passes these to the server for the local browser lane (not VM work modes, not the Firefox family), where the plugin sets up the local native-messaging host for the current Windows user:

| Variable | Meaning |
|---|---|
| `WCU_BROWSER_EXTENSION_PIPE` | Named pipe the extension's native-messaging host connects to, one per Windows user (brokered across multiple DSH sessions via `mcp/extension-broker.mjs`). Each host that passes the HMAC handshake is one browser profile. |
| `WCU_BROWSER_EXTENSION_SECRET_FILE` | 32-byte key. Host and server each sign both fresh nonces with an HMAC (role-prefixed); the host checks the server's proof before forwarding anything. |
| `WCU_BROWSER_EXTENSION_STATE_FILE` | The server writes the browsers connected now, for the settings page and Doctor. |
| `WCU_BROWSER_EXTENSION_SEEN_FILE` | The server records each browser the extension has connected from. |
| `WCU_BROWSER_EXTENSION_SETUP` | `0` or `1` forces the adapter's per-user setup off or on; by default a plugin under TEMP or in a git checkout is not set up. |

A connected extension browser is listed with `source: "extension"` and `status: "connected"`, with no connect handle, and `browserLane.extension` explains it only while one is connected. **Browser Connector `0.2.1`** (no new browser permissions; adds boolean cross-session `leasedElsewhere` tab status for `v0.7.3+` with sanitized `TAB_LEASED_BY_OTHER_SESSION` lease errors) is **live on [Firefox Add-ons (Mozilla AMO)](https://addons.mozilla.org/firefox/addon/computer-use-win/)** (Firefox 142+ MV3, `computer-use-win@computeruse.win`, also installable offline via the Mozilla-signed [`.xpi`](https://addons.mozilla.org/firefox/downloads/file/5472261/computer_use_win-0.2.1.xpi); unsigned ZIP / `about:debugging` is for temporary debugging only; official non-default drive Firefox installs are detected automatically from `v0.7.3`, `#246`/`#247`) and **distributed via Microsoft Edge Add-ons and the [Chrome Web Store](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=en)** at `0.2.1`. Extension `0.2.0` remains compatible. The DSH plugin registers the Native Messaging Host per Windows account. Standalone MCP does not register it automatically. Existing `0.1.2` installations remain compatible for basic single-client control; multi-client Broker reuse returns `EXTENSION_UPGRADE_REQUIRED`, and `browser_borrow` / `browser_return` return `BROWSER_EXTENSION_UPGRADE_REQUIRED` until upgraded to `0.2.0+`. **Browser Connector `0.2.0+`** executes no dynamic JS, falls back automatically to the Node host under Win11 Smart App Control (and `0.7.1` grants minimal current-user read/write ACE `0x0012019B` on elevated primary pipes, `#187`/`#188`), and supports:

- **Three access modes & same-origin session grants (`#178`)**: **Strict** (per-tab prompt), **Balanced** (task-scoped origin reuse), and **Trusted sites** (exact HTTPS origins only), plus an explicit **Allow this site (session)** popup option (in-memory, up to 30 min, covering open and newly opened same-origin tabs while never escalating `read_only` borrows or granting close rights on user tabs) and `chrome.storage.session` MV3 restart reconciliation.
- **Task-scoped tab borrowing (`windows_computer_use_tools` `browser_borrow` / `browser_return`)**: borrows up to 20 open user tabs with `read_only`/`read_write` leases, returns them automatically, never closes user-owned tabs, and blocks downloads on `read_only` leases. DSH-owned tabs that navigate onto restricted pages (`chrome://`, etc.) can still be closed or navigated away without reading restricted content or touching user tabs.
- **4-tab side panel, Level-4 PageOps & `Ctrl+K` palette**: **Live Tasks** (handoffs with 6-factor Class B `ticketFactors`, tab borrowing, Context Inbox), **Recording** (trusted-UI `start-recording`), **Library** (bookmarks/history/sessions/topSites/downloads local preview & share), and **Access & Diagnostics** (3-tier policy, trusted HTTPS sites, persisted `circuitBreaker` sync, 10-class diagnostics, and read-only `webMcpTools` discovery). Bundled **Level-4 PageOps** supports async rich-editor paste (ProseMirror/Slate/Lexical/Feishu), allowlisted `pasteHtml`, Cascader/virtual-select widgets, and inner-scroller sticky-header rescue.
- **Class A/B gating, Privacy Curtain & persistent cancel lock**: Class A actions (passwords, OTP, payment, file uploads, native dialogs, `beforeunload`, QR/SSO iframes, SMS "Get Code") enforce human takeover; Privacy Curtain clears deterministically on stop/disconnect/toggle-off/tab-close; Class B writes show 6-factor confirmations and warn on up to 5 pre-checked checkboxes in the same `<form>`. Clicking **Cancel** on the browser's debugging bar immediately stops the turn (`DSH.userStopped` / `COMPUTER_USE_STOPPED_BY_USER`) and activates a **persistent safety lock** until explicitly unlocked in the extension menu.
- **Library search & 12 s disk-verified downloads**: `set_value` with `<browser>:library-<source>` (`bookmarks`, `history`, `sessions`, `topSites`, `downloads`) and `<browser>:library-result` works as in `0.6.7+`. Downloads track tab-scoped triggers for 12 s (`<button>`/Blob/CDN/302) with `.crdownload`/Defender backoff retries and reach `file_verified` only after local host disk verification (root bounds, non-`.crdownload`, non-executable). See [browser-extension-privacy.md](../browser-extension-privacy.md).
