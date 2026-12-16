# Windows Computer Use (`wincu`) — Standard Mode

Managed by `dsh-computer-use-win-harnesses` (`wcu-settings web --harness antigravity` / `wcu-install settings antigravity`).

## 1. Browser & Desktop Routing

- External local browser priority is currently **OFF**; follow Antigravity's default browser selection unless the user explicitly asks to use their external Edge/Chrome browser or `wincu`.
- For Windows desktop applications or when the user asks to use `wincu` / external Edge / Chrome, follow the `wincu-windows-control` skill: open known URLs directly via `windows_computer_use_set_value({ elementId: "new-tab", value: "<url>", observeAfter: "outline" })`, call `windows_computer_use_list_windows` when locating existing tabs or desktop `nativeWindowHandle`s, prefer `source: "extension"` `browserTab` IDs over desktop pixel clicks, and batch multi-step flows via `windows_computer_use_batch`.

## 2. Quick Settings Access

- Whenever the user asks to open or adjust Windows Computer Use settings (e.g. "打开电脑操控设置", "开启优先外部浏览器"), run `wcu-install settings antigravity` (or `wcu-settings web --harness antigravity`) to open the local settings UI in their browser.
