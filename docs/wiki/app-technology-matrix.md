# App Technology Matrix (`v0.7.4`)

Windows desktop apps expose accessibility through different provider stacks. The plugin uses Microsoft UI Automation (UIA) as its shared desktop observation layer, with targeted fallbacks for MSAA, Office/WPS COM, Qt, browsers, and pure-bitmap surfaces.

For setup wizards, distinguish a choice about personal settings from an overwrite prompt. Wait for the user to choose. If the dialog is on a hidden desktop, check the existing installer before trying again. In a Save As dialog, verify the destination file and its document window. Closing a prompt alone does not confirm a save.

## UIA Views and Detail Levels

Microsoft UI Automation defines three tree views:

- `control`: UI elements that matter as controls. This is the default because it maps best to buttons, lists, tabs, menus, text boxes, and windows an agent can operate.
- `content`: end-user content. Smaller for reading tasks, though it can hide structural controls needed for actions.
- `raw`: provider internals. Useful for debugging sparse apps, but includes hidden menus, inactive tabs, and layout panels.

Default desktop calls use `viewMode="control"`, `includeOffscreen=false`, and `detailLevel="compact"`. For large windows, prefer `detailLevel="outline"` (compact indented tree with unchanged static-chrome folding and `@repeat(N)` sibling folding) and `focusQuery` to expand only matching subtrees.

## Technology Notes

| App technology | Typical UIA shape | Best default | Notes |
| --- | --- | --- | --- |
| Win32 common controls & `#32770` dialogs | Stable, shallow controls | `control` / `outline` | Works well with `find`, `invoke`, `set_value`, and background `BM_CLICK`/`EM_REPLACESEL`. Open/Save As `#32770` dialogs pin key controls to `snapshot.nativeDialog` and support `<15 ms` `inspect_native_dialog` and `bridge_fill_and_confirm`. |
| WinForms | Named controls and values | `control` | Control IDs and classes are stable while the form is unchanged. |
| WPF | Rich UIA roles and patterns | `control` or `content` | `content` works well for reading; `control` is better before actions. |
| UWP / WinUI 3 (Win11 Notepad, Calculator, Paint, Settings) | Rich tree, often hosted under `ApplicationFrameWindow` / child `CoreWindow` | `control` / `outline` | Process PID can differ from top-level window PID; child `CoreWindow` handles canonicalize to `ApplicationFrameWindow` and pin child PIDs across batch steps (`BATCH_TARGET_CHANGED`). Win11 multi-tab Notepad exposes `ContentDialog` and largest-visible `Document` fallback; Paint color-swatch sibling cycles are broken automatically; Settings transitions retry `IsResponsive`. |
| File Explorer (`CabinetWClass`) | Multi-tab XAML + virtualized `ListItem` view | `outline` + `includeStructuredExcerpt` | Queries route through the active tab (`tabs[]`, XAML breadcrumb `folderPath`), support `ScrollPattern` virtualized searches while keeping `ListItem` IDs, and retain focus during `F2` / `Ctrl+Shift+N` inline rename. |
| Microsoft Office & WPS Office | Mixed UIA, Protected View banners, custom Qt dialogs (`KFileDialog`) | `outline` + `includeStructuredExcerpt` | Bounded (`<= 350 ms`) read-only COM structural outlines support Excel, Word, PowerPoint, and WPS (`KET`/`KWPS`/`KWPP`), alongside Office Backstage `F12` Save As and Protected View `actionButtonId`. |
| Qt desktop apps (WeChat 4.0 `Weixin.exe`, WPS) | Sparse tree until accessibility is woken | `control` / `outline` | Plugin sends `WM_GETOBJECT` Qt accessibility wake before tree reads; password-gated `LegacyIAccessible` (MSAA) fallback covers older Win32/custom providers when UIA is empty. |
| Electron / Chromium / WebView2 / CEF / Tauri | Browser accessibility tree inside a native host | Scoped `control` (`scope: "web_content"`) or Browser Lane | Prefer Chrome/Edge Browser Connector (`0.2.0` / `0.2.1`) or DSH browser for Chrome/Edge/Chrome++ (`#159`/`#195`). For native Electron/WebView2 apps, first observation enables the renderer tree (`webContent`); unnamed layout panes do not count toward `maxDepth`. Bounded 4 s UIA pattern timeouts prevent hung providers from blocking the backend. |
| Mozilla / XUL apps (Thunderbird, Firefox) | Browser-like tree with hidden menus/panels | `control`, `includeOffscreen=false` | Prefer **Firefox 142+ Browser Connector `0.2.1`** (`#186`, live on AMO; official non-default drive installs detected automatically from `v0.7.3`, `#246`/`#247`) for signed-in Firefox tabs; experimental headless WebDriver BiDi remains available for dedicated Firefox runs. Desktop UIA reading of Gecko windows works without enabling either browser lane. |
| Pure-bitmap windows (VMware / Hyper-V / VirtualBox / RDP / VNC / Canvas / games / PDF views) | Empty or visual-only UIA tree | `screenshot` (`grid: "coords"`, `#165`) + OCR / coordinates | Use UIA only for window targeting (`nativeWindowHandle`), then use `screenshot` with opt-in pixel-coordinate ruler grid `grid: "coords"` (supporting multi-monitor negative coordinates, lossless `clip` + `zoom`, and `gridLabels`) or `ocr` (`Raw BGRA` WinRT OCR). |

## Reference Implementations in Other Tools

Other Windows automation stacks follow the same accessibility-first, scoped-search pattern:

- Microsoft UI Automation tree views (`raw`, `control`, `content`): https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-treeoverview
- OpenAI Codex Computer Use (macOS Screen Recording + Accessibility model): https://developers.openai.com/codex/app/computer-use
- pywinauto UIA backend: https://pywinauto.readthedocs.io/en/latest/getting_started.html
- FlaUI (.NET UIA2/UIA3 wrapper): https://github.com/FlaUI/FlaUI
- Appium Windows Driver: https://github.com/appium/appium-windows-driver
- Playwright ARIA snapshots: https://playwright.dev/docs/aria-snapshots
- Electron accessibility integration: https://www.electronjs.org/docs/latest/api/app

## Automated Test Coverage

CI runs disposable WinForms, WPF, and Electron/Chromium fixtures verifying cached value/pattern/RuntimeId reads, all three UIA views, node/time caps, renderer responsiveness, hung-window fast failure (`WCU_TARGET_UNRESPONSIVE`), and default-argument Electron accessibility wake (`#50`) with no physical input. End-to-end validation also covers Win11 Calculator, multi-tab Notepad, Paint, File Explorer, Office/WPS dialogs, and Chromium/BiDi browser tasks inside isolated Hyper-V VMs.

Live smoke checks intentionally avoid media/network tools (such as VPN, proxy, or P2P clients) that could alter the host machine's network path.
