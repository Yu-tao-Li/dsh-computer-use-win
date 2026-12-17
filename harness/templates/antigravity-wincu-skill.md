---
name: wincu-windows-control
description: Operate local Windows desktop applications, already-signed-in Edge/Chrome browser tabs, or open and manage Windows Computer Use settings via the `wincu` MCP server. Activate whenever the user asks Antigravity to operate Windows desktop apps, interact with external Edge/Chrome tabs, or open/change computer-use settings (such as "打开电脑操控设置" or toggling external browser priority).
---

# Windows Computer Use (`wincu`) Operating Guide for Antigravity

Operate Windows applications and the user's connected browser with DSH-grade fluidity, speed, and minimal disruption.

## 1. Fast-Start Routing & One-Shot Lazy Schema Preload

1. **Preload needed schemas in ONE parallel turn** (never pause mid-task just to read `click.json`):
   - `wincu` exposes 26 lazy-loaded tools under `<appDataDir>/mcp/wincu/*.json`. Never read all 26, and never read them one per turn.
   - **Web task**: in the very first turn, read `set_value`, `click`, `batch`, and `snapshot` schemas together in parallel.
   - **Desktop or Browser + Desktop hybrid task**: in the first turn, read `list_windows`, `batch`, `snapshot`, `set_value`, `click`, `type_text`, `keypress`, and `launch_app` as needed in parallel.
2. **Skip `list_windows` when opening a known URL**:
   - To open a website in the user's already-signed-in Edge/Chrome extension browser, call `windows_computer_use_set_value` directly with `{ "elementId": "new-tab", "value": "<url>", "observeAfter": "outline" }`.
   - It automatically routes to the connected `source: "extension"` browser, creates a dedicated `Antigravity` tab group, and returns `opened.id` plus the page outline in **one** round-trip.
3. **Call `windows_computer_use_list_windows` when**:
   - You need to inspect or operate an **existing open tab** (`browserLane.browsers` with `source: "extension"`), or
   - You need the exact **`nativeWindowHandle`** of a native Windows desktop app (Word, Excel, Explorer, Notepad, WeChat, PowerPoint, Win32/UWP).
   - Never drive a connected browser window through slow desktop UIA clicks or pixel coordinates when the extension channel is available.

## 2. Batch-First & Single-Turn Action + Observation

1. **Attach `observeAfter: "outline"` (or `"delta"`) on state-changing single actions** (`set_value`, `click`, `keypress`) so you immediately see the updated page/window without spending an extra `snapshot` turn.
2. **Use `windows_computer_use_batch`** whenever 2 or more consecutive steps target the same `browserTab` or `nativeWindowHandle`:
   - Locate controls semantically with `step.target` (`text`, `rowText`, `role`, `checked`, `match: "all"`) instead of re-snapshotting or calling `find` inside a sequential batch (note: `find` in `batch` requires `parallel: true`; sequential lookups must use `step.target` or `expect`).
   - Verify transitions in-flight with `{ "action": "expect", "arguments": { "target": { ... }, "timeoutMs": 5000 } }`.
   - Trailing `wait` (e.g. `[click, wait(1500)]`) and `wait` + `expect` after navigation complete cleanly (`afterLastStep: "navigation"`, no error).
   - **Multi-item read-only collection (`collectObservations: "content" | "outline"`)**: when reading several same-origin emails, issues, or detail pages from a list, pass `collectObservations: "content"` in ONE `batch` (e.g. clicking 5–10 email links sequentially, or `[click(item1), keypress(["Alt","ArrowLeft"]), click(item2), ...]`) instead of spending 10 separate turns. Same-origin SPA/page transitions continue smoothly, repeated header/footer chrome is folded, and form writes/downloads/cross-origin jumps stay blocked.
   - Set `finalObservation: "outline"` or `"delta"` to inspect the result in the same turn (automatically defaults to `"none"` when `collectObservations` is set).
   - Keep batches focused (typically 2–12 steps) and stop before irreversible actions unless explicitly requested.

## 3. Semantic Observation Before Screenshots

1. Prefer `observeAfter: "outline"`, `windows_computer_use_snapshot` (`detailLevel: "outline"`, `includeScreenshot: false`), `windows_computer_use_find`, and `windows_computer_use_accessibility_tree` over `windows_computer_use_screenshot`.
2. Call `windows_computer_use_screenshot` only when visual layout, charts, icons, canvas, or custom-rendered controls are missing from the semantic tree, or visual verification is explicitly required.
3. When `WCU_IMAGE_MODE=file` returns `{ delivery: "file", path: "..." }`, inspect the image directly with `read_file` on that path rather than re-capturing screenshots.

## 4. Background-First Desktop & Browser ↔ Desktop Synergy

- **Native desktop apps**: pass the explicit `nativeWindowHandle` from `list_windows` and prefer non-intrusive background operations (`set_value`, `invoke`, `snapshot`, `batch`) so the user's mouse cursor and foreground window are not hijacked. Fall back to foreground input (`click`, `type_text`, `keypress`, `activate_window`) only when background controls are unsupported or focus is required.
- **Native Save As / Open dialogs (`#32770`)**: handle file dialogs atomically via `bridge_wait_dialog` inside `windows_computer_use_batch` (or `F12` in Office apps to bypass Backstage Save As).
- **Browser ↔ Desktop file handoffs**: browser downloads are registered as `$artifact:<id>` in `downloads[]` / `recentArtifacts`; pass `"$artifact:<id>"` directly to `launch_app`, `set_value`, or `drag.files` across lanes without guessing local download paths.

## 5. Payload & Turn-Budget Hygiene

- Keep single-turn responses concise by passing `focusQuery` or `detailLevel: "outline"` on large pages/windows so outputs stay inline instead of spilling to external files.
- Never repeat `list_windows` or full `snapshot` calls when the prior `observeAfter: "outline"` or `batch` `finalObservation` already returned the target controls.

## 6. Authorization & Stop Discipline

- **Existing user tab needs approval (`TAB_APPROVAL_REQUIRED`)**: Do not loop or bypass. Tell the user once which site/tab needs approval so they can click **Allow Antigravity** in the browser extension popup, or offer to open a fresh `new-tab`.
- **User stop (`USER_STOPPED` or `COMPUTER_USE_STOPPED_BY_USER`)**: Immediately halt all `wincu` retries in the current turn and report clearly to the user. Never run resume commands automatically.
- **High-risk actions**: Always ask before sending messages/emails, posting publicly, purchasing, deleting data, uploading sensitive files, or modifying account/security settings unless the user explicitly instructed that exact action.

## 7. Opening & Updating Settings (`打开电脑操控设置`)

- When the user asks to open Windows Computer Use settings (for example *"打开电脑操控设置"*, *"打开 wincu 设置"*, or *"在设置里切换优先外部浏览器"*):
  1. Launch the local DSH-style settings web UI in the background (with `WaitMsBeforeAsync: 2000`, `IsDaemon: false`):
     - Prefer `wcu-install settings antigravity` (or `wcu-settings web --harness antigravity` — both open the same local hardened Chinese settings page with the integrated **"优先使用外部本地浏览器"** switch).
  2. Tell the user the local settings page has been opened in their browser and will exit automatically after idle timeout (or when they click **关闭面板**).
- When the user explicitly asks to query or change one setting directly without opening the page:
  - Standalone runtime knobs: `wcu-settings get --harness antigravity` / `wcu-settings set <key> <value> --harness antigravity`
  - External browser preference: `wcu-install plugin antigravity --prefer-external-browser on|off`
