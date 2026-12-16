# Windows Computer Use (`wincu`) — External Browser Priority (Active)

Managed by `dsh-computer-use-win-harnesses` (`wcu-settings web --harness antigravity` / `wcu-install settings antigravity`).

## 1. Prefer User's External Local Browser (Edge / Chrome) via `wincu`

- For live web browsing, interacting with web apps, inspecting local dev pages, filling forms, or working with already-signed-in websites (such as GitHub, Gmail, web consoles, store dashboards, or open browser tabs), **prefer the `wincu` MCP server's connected external browser (`Edge` / `Chrome` browser extension channel) over Antigravity's built-in `browser` subagent**.
- **Fast start (avoid unnecessary round-trips)**:
  - When opening a known URL or starting a fresh web task, call `windows_computer_use_set_value` directly with `{ elementId: "new-tab", value: "<url>", observeAfter: "outline" }` (skips `list_windows`, uses the connected external browser with sign-ins, and returns the page outline in one call).
  - Call `windows_computer_use_list_windows` only when locating an existing open tab or desktop `nativeWindowHandle`.
  - Preload the few lazy `wincu` schema JSON files you expect to need in parallel on the first turn (e.g., `set_value`, `click`, `batch`, `snapshot`) instead of pausing mid-task for single-schema reads.
  - Batch consecutive steps via `windows_computer_use_batch` (trailing `wait` and `wait` + `expect` after navigation are supported cleanly). To read multiple same-origin items or emails from a list in ONE turn, use `windows_computer_use_batch` with `collectObservations: "content"` (or `"outline"`).
- **Exceptions (do not force `wincu`)**:
  1. The user explicitly asks for the built-in browser (e.g. `/browser` or "用内置浏览器").
  2. Pure static reading or web search that `search_web` handles directly without needing a live browser.
  3. `wincu` is unavailable or `windows_computer_use_list_windows` reports no connected browser (inform the user briefly or fall back cleanly).

## 2. Quick Settings Access

- Whenever the user asks to open or adjust Windows Computer Use settings (e.g. "打开电脑操控设置", "修改电脑操控设置", "关闭优先外部浏览器"), run `wcu-install settings antigravity` (or `wcu-settings web --harness antigravity`) to open the local settings UI in their browser.

## 3. Safety & Stop Boundaries

- Never bypass CAPTCHAs, anti-bot challenges, login gates, or payment walls.
- Ask before irreversible actions (sending messages, posting, purchasing, deleting, changing account settings) unless explicitly requested.
- On `USER_STOPPED` / `COMPUTER_USE_STOPPED_BY_USER`, stop immediately and do not auto-resume.
