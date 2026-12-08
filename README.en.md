# dsh-computer-use-win

**Let DSH read and operate your Windows desktop and web pages.**

[![npm](https://img.shields.io/npm/v/dsh-computer-use-win?label=npm&color=blue)](https://www.npmjs.com/package/dsh-computer-use-win) [![CI](https://github.com/Yu-tao-Li/dsh-computer-use-win/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Yu-tao-Li/dsh-computer-use-win/actions/workflows/ci.yml) ![Windows](https://img.shields.io/badge/platform-Windows-0078D6) [![MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

Your [**Star ⭐ ↗**](https://github.com/Yu-tao-Li/dsh-computer-use-win) keeps me motivated to update this project. Please, it means a lot to me! Found a problem or have a wish? [**Open an Issue ↗**](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/new) — **you make the wish, I’ll work on it!**

> **Companion Browser Extension (Recommended) — dsh-computer-use-win Browser Connector**
>
> Install the extension so web tasks run in your signed-in Edge or Chrome first, with no repeated logins (desktop plugin `0.6.7` or later recommended; Edge Add-ons edition requires `0.6.7+`):
> [**Microsoft Edge Add-ons ↗**](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=en) · [**Chrome Web Store ↗**](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=en)

**语言 / Language:** [简体中文](#简体中文) · [English](#english)

[Releases](https://github.com/Yu-tao-Li/dsh-computer-use-win/releases) · [npm](https://www.npmjs.com/package/dsh-computer-use-win) · [Issues](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues)

---

## English

This plugin lets [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) see and operate real Windows apps and web pages on your computer: locate buttons and fields, read on-screen text, click, type, and manage windows. **Web tasks run in your connected Edge or Chrome browser first (keeping your sign-ins), and fall back automatically to a separate DSH browser when disconnected — without moving your pointer or stealing focus during normal in-page actions.**

**Your browser first · Low-disruption background desktop & VM isolation · Live task list & progress overlay · 25 action tools + 1 management entry · Saved workflows & learning · Press Esc to stop during input takeover**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/how-it-works-en-dark.png">
  <img alt="How it works. Step 1: right-click the tray icon, open DSH Terminal, run the install command, then quit and reopen DSH Desktop; installing the companion Edge or Chrome browser extension is recommended so web tasks run in your browser first, with Browser extension, Prefer web controls and Show window on by default, falling back to the dedicated DSH browser when no local browser is connected. Step 2: ask in a conversation, follow the live task list, and expand Steps and screenshots in the turn summary afterwards. Step 3: web pages run in your connected browser first or fall back to the blue-framed DSH browser without hijacking the mouse; desktop apps run in the background where possible and show glowing edges, a theme-aware banner and the DSH pointer when input is needed, with Esc stopping the turn immediately; the progress overlay shows live reasoning and steps while letting clicks pass through, unlocking on its padlock to move or resize. Below is the Look, Locate, Act, Confirm loop." src="assets/diagrams/how-it-works-en-light.png">
</picture>

**Contents:** [1 Quick start](#1-quick-start) · [2 Interface tour](#2-interface-tour) · [3 What it can do](#3-what-it-can-do) · [4 How it works](#4-how-it-works) · [5 Make it yours](#5-make-it-yours) · [6 Try a task](#6-try-a-task) · [7 Tools and options](#7-tools-and-options) · [8 FAQ](#8-faq) · [9 Data and privacy](#9-data-and-privacy) · [10 Development](#10-documentation-and-development) · [简体中文](#简体中文)

### 1. Quick start

#### 1.1 Install the plugin and companion extension

You need a Windows PC with DSH Desktop installed. The plugin uses built-in Windows PowerShell 5.1, so no extra desktop runtime is required.

1. **Install the desktop plugin:** Right-click the DSH icon in the Windows system tray, choose **Open DSH Terminal**, and run:

   ```powershell
   dsh plugin --profile desktop add dsh-computer-use-win
   ```

2. **Fully restart DSH Desktop:** Right-click the tray icon again, choose **Quit**, then reopen DSH Desktop. Closing the window alone leaves DSH running in the tray without loading the new plugin.
3. **Install the companion browser extension (recommended):** Add **dsh-computer-use-win Browser Connector** from [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=en) or the [Chrome Web Store](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=en) (desktop plugin `0.6.7` or later recommended; the Edge Add-ons edition and newer extension features require `0.6.7+`, while basic Chrome Web Store page control works from `0.6.6+`). Once installed with **Let DSH control this browser** on in the extension menu, web tasks run in your signed-in browser first with no repeated connection prompts. When no local browser is connected, DSH works right away using its separate DSH browser.
4. **Run your first task:** Open **Settings → Computer Use** (the mouse icon) to review options. All tools load by default, so you can try an example from [section 6](#6-try-a-task) right away.

#### 1.2 Upgrade

DSH checks npm’s `latest` at startup. In **Settings → Computer Use**, **Check for updates** (or **Update** when a newer version is available) sits at the top right, left of the GitHub link when the top note is collapsed.

- **Direct release-day updates:** Clicking **Update** installs that exact version straight from npm via DSH’s bundled pnpm (falling back to Tencent Cloud or npmmirror when needed). It skips the plugin market, so updates are available on release day. You can click **Stop update** until file replacement begins. When done, choose **Restart now** to relaunch DSH Desktop or **Later** to keep **Restart to finish** beside the title.
- **Auto-check and auto-update:** In the **Updates** card, **Auto-check** is on by default (checks at startup, and again when opening Settings after a failed check or 6 hours). **Auto-update** is off by default; when enabled, a new release found at startup installs quietly and takes effect after restarting DSH. Command-line `dsh web` provides no package manager to plugins, so **Auto-update** is locked there and **Update** opens upgrade instructions.
- **Manual terminal upgrade:** You can also rerun the `add` command from 1.1 in DSH Terminal, then quit from the tray and reopen DSH Desktop.

<details>
<summary>Upgrading from 0.6.6 or earlier &amp; plugin data folder</summary>

- **From `0.6.4` or earlier:** Old settings pages wait 24 hours for the plugin market to index a release. To skip the wait, run `dsh plugin --profile desktop add dsh-computer-use-win` in DSH Terminal, then quit from the tray and reopen DSH Desktop. Once on `0.6.5` or later, future releases update directly from Settings on release day.
- **From `0.6.1` / `0.6.2` to `0.6.3+`:** Quit from the tray and reopen DSH Desktop first, then go straight to **Settings → Computer Use → Update** before using computer use (click **Update anyway** if offered). That jump has no restart dialog — quit from the tray and reopen once more without editing settings in between.
- **Plugin data folder:** Fresh installs keep data inside `.dsh` or `DSH_HOME` so it moves with `.dsh`; existing installs keep using their current folder. See [Plugin data folder](docs/computer-use-settings.md#plugin-data-folder) for moving across drives.

</details>

#### 1.3 Other ways to install

<details>
<summary>DSH Web, GitHub, standalone MCP clients</summary>

For DSH Web:

```powershell
dsh plugin --profile web add dsh-computer-use-win
```

Restart `dsh web` afterwards (replace `web` with your profile name if different). You can also search the plugin marketplace for **dsh-computer-use-win**, or install directly from GitHub:

```powershell
dsh plugin --profile desktop add github:Yu-tao-Li/dsh-computer-use-win
```

Outside DSH, any stdio MCP client can run the server directly:

```json
{
  "mcpServers": {
    "wincu": {
      "command": "npx",
      "args": ["-y", "dsh-computer-use-win"]
    }
  }
}
```

DSH Web and standalone MCP clients require Node.js 22 or later on your machine; DSH Desktop bundles its own runtime. Standalone mode loads all tools by default; use `WCU_TOOL_MODE=lite`, `WCU_TOOL_MODE=lazy`, or a JSON array in `WCU_ENABLED_TOOLS` to narrow them. The settings page, conversation step cards, and turn-wide indicators exist only inside DSH (see [tool loading](docs/tool-context.md)).

</details>

### 2. Interface tour

The settings screenshots below come from Computer Use `0.6.8`; the remaining captures are real task examples. Click any image to view it at full size.

#### 2.1 Web and browser

Under **Web and browser**, **Your browser** (recommended) comes first. Once you install the extension from [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=en) or the [Chrome Web Store](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=en) and connect it, DSH opens new pages in your browser with your existing sign-ins. When disconnected, it falls back to the separate **DSH browser** below, which you can also request whenever a task needs an isolated profile.

![Web and browser settings showing Your browser as the recommended choice and the separate DSH browser below](assets/desktop-settings-browser-hd-en.png)

The dedicated Chromium DSH browser (Chrome / Edge) uses its own profile and carries a blue window frame when **Show window** is on (the Firefox family runs headless in the background):

![The blue-framed DSH browser showing a completed sample travel expense form and the pointer on Submit](assets/desktop-browser-use-hd-en.png)

#### 2.2 Task list and turn summary

While working, DSH shows a live task list at the bottom of the conversation with completed, active, failed, and pending items. DSH plans steps first by default; switch **Task list** to **Auto** in Settings to group actions automatically.

![The task list in an English DSH conversation that looks up PowerShell documentation](assets/desktop-task-list-en.png)

When the turn finishes, the task list collapses into a summary card. Open **Steps and screenshots** to inspect each step and open locally saved screenshots:

![A real English DSH conversation showing browser actions and the Steps and screenshots button](assets/desktop-search-steps-hd-en.png)

Below is the reply from the same browser search task:

![English conversation reply summarizing Windows UI Automation and linking to the sources](assets/desktop-search-result-hd-en.png)

#### 2.3 Reasoning and progress overlay

While DSH operates your computer, a translucent corner overlay streams its reasoning and actions step by step, matching the conversation. When done, the header switches to **Done · steps · time** and shows the start of the reply for 20 seconds so you never have to pull DSH to the front and interrupt the task.

The overlay, status banner, and AI summary follow DSH’s interface language (Chinese, English, and Russian are supported; other locales use English, and Settings uses English under Russian).

![English progress overlay frames during and after the recorded browser task](assets/desktop-progress-overlay-hd-en.png)

The overlay stays locked and click-through by default. Rest your pointer on the top-right padlock to unlock it for moving or resizing; it locks again once your pointer leaves (only your mouse unlocks it, including remote tools such as UU Remote — never DSH’s pointer). By default it displays DSH’s source text at zero extra token cost, or you can switch it to **AI summary** in Settings.

#### 2.4 Settings overview

Open **Computer Use** (the mouse icon on the left). The header shows the current version, **Check for updates / Update**, **Report a problem**, and a collapsible Star/Issue banner whose state survives upgrades. Settings are organized into six cards — **Main switches → Work mode → Web and browser → Takeover cues and stopping → Updates → Advanced** — each tile with a live mini-illustration and concise `ⓘ` help (the overview capture below shows **Learning** set to **Auto**; the default is **If asked**).

![Computer Use settings in English, with main switches, work mode, browser settings and controls](assets/desktop-settings-overview-hd-en.png)

#### 2.5 More screenshots

<details>
<summary>Custom tools, takeover cues and stopping</summary>

**Custom tools:** Under **Work mode → Tool loading**, choose **Custom** to select tools individually or by group. Changes apply immediately.

![English custom tool list with individual, group and select-all controls](assets/desktop-settings-tools-custom-hd-en.png)

**Takeover cues and stopping:** The status banner follows the Windows app theme and shows the stop shortcut as a keycap. Toggle edges and banner, pointer highlight, shrinking DSH in Foreground mode, and the progress overlay independently. Esc stops computer use and the active turn while keeping queued messages.

![English controls for edges and banner, pointer highlight, progress overlay and stop shortcut](assets/desktop-settings-controls-hd-en.png)

</details>

### 3. What it can do

| What you want DSH to do | How the plugin does it |
|---|---|
| Find windows, buttons, and text fields | Lists open windows and reads control trees, names, and states through Windows UI Automation (UIA) |
| Read text in images and custom-drawn UIs | Captures screenshots and runs built-in Windows OCR (upscaling small text, with selectable language); falls back to OCR automatically when a control tree is sparse, a search finds no match, and OCR fallback is allowed |
| Click unlabeled toolbar icons | Optional **Local icon detection (Experimental)** under Advanced runs local OmniParser to assign clickable visual IDs |
| Click and type with minimal disruption | Operates UIA controls in the background first with no mouse, foreground, or clipboard hijack; borrows foreground briefly only when real input is required |
| Run planned steps in one batch | `batch` executes 1–20 planned actions with full safety and hit-test checks, stopping early on errors or navigations to cut round trips |
| Work in signed-in or isolated browsers | Uses your connected Edge/Chrome first via **Browser Connector**, or falls back to the separate DSH browser; Chromium supports cross-origin & nested iframes and background tabs (see [7.4](#74-browser-lane)) |
| Run inside an isolated environment | Virtual machine mode connects on demand on the first desktop call: Hyper-V and disposable Windows Sandbox (WSB) start on demand, while local VirtualBox 7.2+ and Remote Windows (WinRM) connect to an already-running Windows target |
| Replay flows and learn over time | **Workflows** saves verified steps to local Markdown for named replay; **Learning** keeps short per-app/site notes for future turns |
| Stay visible and stoppable | Provides a live task list, turn summary with screenshots, click-through progress overlay, status banner, and Esc stop during mouse/keyboard takeover (use DSH’s stop button for web or background actions) |

In DSH chats, every action reads as plain prose with an explicit status — **Completed**, **Input sent; effect unconfirmed**, **Incomplete**, or **Stopped** — and remains visible when reopening past conversations.

### 4. How it works

#### 4.1 How a task runs

Every step follows the **Look → Locate → Act → Confirm** loop shown at the bottom of the opening diagram:

1. **Look:** List windows and tabs, read the UIA tree or web outline, or capture and run OCR.
2. **Locate:** Identify the target button, input field, web element, or text.
3. **Act:** Operate page elements or UIA controls in the background first; borrow the mouse and keyboard only when needed and hand them back afterwards.
4. **Confirm:** Wait for the expected window, control, or text to appear and verify; repeat from step 1 if the goal is not met yet.

The plugin distinguishes two verification states: input calls typically return `verification: "sent"` (the action was dispatched, not yet confirmed as a completed goal), while pairing with `wait_for` returns `verification: "observed"` once the expected state actually appears. Telling DSH what to check ensures it verifies the real outcome.

#### 4.2 Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/architecture-en-dark.png">
  <img alt="Architecture diagram. You ask for tasks, adjust settings in DSH Desktop or Web, and can press Esc to stop during mouse or keyboard takeover. Inside DSH are Chat and model, the plugin adapter mcp/dsh-plugin.mjs, Settings and UI mcp/client.js, and the official MCP bridge. The bridge launches the MCP server mcp/server.mjs over stdio, offering All 26, Lite 12, Lazy 1, and Custom presets, validating arguments and approvals, loading browser and vision modules on demand, and storing saved workflows and learning notes in the plugin data folder. Browser Use routes to mcp/browser.mjs inside the server, where Chromium supports cross-origin and nested iframes, across three connections: recommended Your Chrome or Edge via Extension plus Native Messaging with Remote debugging as fallback, Dedicated DSH Chrome or Edge over a CDP named pipe with temporary or kept profiles, and experimental Firefox family over WebDriver BiDi. Computer Use routes to the on-demand, idle-reclaimed desktop backend scripts/windows-uia.ps1 covering UI Automation, mouse and keys, windows, capture, Windows OCR, and optional local OmniParser icon detection across Low disruption, Foreground, and Virtual machine modes (connecting on the first desktop call; Hyper-V and Windows Sandbox start on demand, while VirtualBox and Remote WinRM connect to an already-running Windows target). The independent takeover helper scripts/windows-takeover.ps1 renders the theme-aware banner, DSH pointer, and progress overlay, and listens for Esc directly so it can interrupt desktop input even while the backend is busy." src="assets/diagrams/architecture-en-light.png">
</picture>

Blue boxes are this plugin’s code; grey boxes come from DSH, Windows, or the browser:

- **Plugin adapter** (`mcp/dsh-plugin.mjs`): runs inside DSH, syncs global and per-chat settings, ensures only one chat drives the desktop at a time, and streams reasoning and steps to the overlay.
- **Settings & UI** (`mcp/client.js`): renders **Settings → Computer Use** and turns tool calls into the task list, turn summary, and screenshot links.
- **MCP server** (`mcp/server.mjs`): launched by the official MCP bridge, exposes your chosen tool preset, enforces argument validation and approval checks, loads browser and vision modules on demand, and manages saved workflows and learning notes.
- **Browser lane** (`mcp/browser.mjs`): runs inside the MCP server and talks directly to pages via Extension Native Messaging, a CDP named pipe, or WebDriver BiDi with no pointer hijack or focus steal during normal in-page actions.
- **Desktop backend** (`scripts/windows-uia.ps1` and helpers): handles UIA, input, windows, capture, OCR, and optional icon detection one request at a time; idle PowerShell workers exit after 10 minutes and restart automatically on the next call.
- **Takeover helper** (`scripts/windows-takeover.ps1`): separate process that draws the banner, DSH pointer, and progress overlay and watches Esc directly, interrupting busy desktop calls immediately.

See [architecture notes](docs/wiki/architecture.md) for deeper details.

### 5. Make it yours

Changes in **Settings → Computer Use** apply right away (toggles and dropdowns immediately; text fields on Enter or blur) with a status note at the bottom. **Restore defaults** at the bottom right resets all changed options after one confirmation. Below are the six settings cards:

#### 5.1 Main switches and work mode

| Setting | Default | What it does |
|---|---|---|
| Desktop control (Main switch) | On | Turning it off keeps browser tools only, hides desktop-only tools (`launch_app`, `ocr`, `move_window`) and desktop args, and spawns zero desktop or takeover processes |
| Browser Use (Main switch) | On | Turning it off removes `browserTab` and browser routing guidance, launches no browser, and rejects browser calls with `WCU_BROWSER_DISABLED` |
| Chat switch | Hidden | Pick **Default on** or **Default off** to show a per-chat switch beside the message box and enable `/wincu [on\|off\|toggle\|desktop on\|off\|browser on\|off]`. **Default off** starts new chats with control off while leaving existing chats unchanged; subagents inherit their parent chat |
| Prefer web controls | On | Handles readable web pages in the background browser lane without moving your mouse or stealing focus; desktop apps and browser chrome still go to Computer Use |
| Desktop (Work mode) | Low disruption | **Low disruption:** uses background controls and a hidden desktop for supported apps that DSH launches, borrowing real input briefly while holding and replaying your input; **Foreground:** drives the visible desktop directly when you step away; **Virtual machine:** connects on demand on the first desktop call — Hyper-V and disposable Windows Sandbox (WSB, Pro/Enterprise/Education) start on demand, while local VirtualBox 7.2+ and Remote Windows (WinRM, experimental, works on Windows Home) connect to an already-running Windows target, with **Recommended: let DSH do it** setup prompts |
| Tool loading | All | **All** (26 tools); **Lite** (12 common tools); **Lazy** (starts with 1 management tool and loads others as needed); **Custom** (toggle individual tools or groups and save) |

#### 5.2 Web and browser

| Section &amp; setting | Default | What it does |
|---|---|---|
| Your browser · Browser extension (Recommended) | On | Install **dsh-computer-use-win Browser Connector** from [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=en) or the [Chrome Web Store](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=en) so connected web tasks use your signed-in browser first. You can also click **Install extension** in Settings for guided steps, or expand **Can’t install the extension? See alternatives** for local extension files |
| Your browser · Remote debugging | Off | Located under **Can’t install the extension? See alternatives** with its own browser selector; asks for manual confirmation in the browser on each new connection |
| DSH browser · Browser | Default | Follows your Windows default browser (or installed Chrome/Edge if neither), or pick Edge, Chrome, Firefox family (experimental, background only — see [Firefox guide](docs/browser-bidi.md)), or **Custom** for a portable path with **Check** validation (see [browser setup](docs/browser-setup.md), in Chinese) |
| DSH browser · Show window | On | Controls visibility of the blue-framed dedicated Chromium DSH browser; turn off for headless runs (the Firefox family runs headless by default) |
| DSH browser · Keep sign-ins | Off | Keeps one persistent profile per browser so sites you sign in to stay signed in across tasks; expanded setup and risk notes include a **Collapse** control (see [7.4](#74-browser-lane)) |

#### 5.3 Takeover cues, updates, and advanced

| Card &amp; setting | Default | What it does |
|---|---|---|
| Takeover cues · Edges and banner / Highlight pointer / Shrink DSH | All on | Controls the glowing edges and theme-aware banner, DSH pointer with click ripples, and auto-shrinking DSH in Foreground mode (restored afterwards). Click **Preview** at the top right to test |
| Takeover cues · Progress overlay | On | Streams live steps and reasoning while staying click-through; **Adjust overlay** shows a 60-second draggable preview. **More options** sets Source vs. AI summary, opacity, corner, lock shortcut, and **Visible in remote sessions and recordings** (on by default) |
| Takeover cues · Esc to stop / Task list | Esc always on / Plan | **Add key** binds an extra stop shortcut; **Task list** switches between **Plan** and **Auto** |
| Updates · Auto-check / Auto-update | On / Off | Controls automatic startup checks and quiet install-on-startup updates (taking effect after restart; see [1.2](#12-upgrade)) |
| Advanced · Local icon detection (Experimental) | Off | Runs local OmniParser (Python 3.11, ~1.4 GB weights, SHA-256 verified before load) to detect unlabeled icons on sparse UIs; includes **Check environment** and a **Recommended: let DSH do it** prompt (see [local visual controls](docs/wiki/mcp-tools.md#local-visual-controls)) |
| Advanced · Workflows | — | Click **Copy example** for a ready-to-paste prompt to save and replay workflows (see [6.2](#62-saved-workflows-run-a-flow-again-by-name)) |
| Advanced · Learning / Review | If asked / Weekly | Choose **Off**, **If asked**, or **Auto**; click **View** to inspect, re-enable, or delete local notes (see [6.3](#63-learning-better-with-use)) |

#### 5.4 Press Esc to stop and indicator timing

- **Stopping anytime:** Pressing `Esc` (or your custom stop shortcut) halts the active desktop turn and queued actions right away without retrying in the same turn, while preserving queued chat messages. Send a new prompt or say “continue” to resume. `Esc` still works when screen cues are off; browser actions, reads, and background UIA calls never take over `Esc` (use DSH’s stop button before real mouse/keyboard input starts).
- **When cues appear and hide:** Cues appear on the first mouse or keyboard action of a turn and stay up through that turn’s reads and short pauses; background-only work shows no cues. They fade out after your chosen delay (0.2–3 s) when the turn ends, cancels, or fails, or after 30 s with no desktop actions.

#### 5.5 Good to know and approvals

- **Foreground and clipboard care:** Coordinate clicks check that no other window covers the point first, then restore your pointer and foreground window afterwards (unless a menu/dialog opened or you switched windows yourself). Text pasted by DSH stays out of Windows Clipboard History (Win+V): native edit controls restore your clipboard immediately, while slower apps keep the pasted text until read (reported in the result if unread).
- **One desktop turn at a time:** Only one conversation can operate the desktop at once; others receive a “busy” result.
- **Host approvals and browser confirmations:** Confirmation works in two layers. **DSH host approvals** (single-use per call and arguments; DSH cannot click Allow in its own window) cover launching an app with arguments or via a shortcut, opening a local file in a page, uploading a local file outside the extension flow, initiating a remote-debugging connection, and first-time remote-debugging access to a personal tab. DSH’s **Full access** preset skips this host layer (other presets always ask), while standalone MCP servers refuse these approval-gated calls unless enabled via environment variables (see [Safety](docs/wiki/safety.md)). **Browser-side confirmations** remain active even under Full access: the extension’s per-tab consent popup, user-driven browser file pickers for extension uploads, and the browser’s own remote-debugging Allow prompt.
- **Screenshots stay out of context:** Inside DSH, screenshots return local PNG paths rather than base64 blobs, keeping context lean.

See [settings and stopping](docs/computer-use-settings.md) for the full reference.

### 6. Try a task

#### 6.1 Example tasks

> Type “Meeting notes” into Notepad, then read the text back to confirm it was entered.

> Calculate 25 × 4 in the open Calculator window and read the result.

> Open a browser, search for “Windows UI Automation”, confirm that results appeared, and summarize what you did.

> Open NetEase Cloud Music, search for “晴天”, and confirm that “周杰伦” appears in the results. If UIA cannot find the search box, use OCR to locate visible text.

Saying what to verify prompts DSH to confirm the result rather than stopping once input is sent (see [4.1](#41-how-a-task-runs)).

#### 6.2 Saved workflows: run a flow again by name

After completing a flow in one window and seeing the confirmation message, tell DSH: “Save the steps I just used to fill in City, press Save and check for ‘Settings saved’ as a workflow named ‘Save settings’.” The plugin verifies the final state and writes the steps, control selectors, and expected outcome to a local Markdown file without clicking Save again.

Next time, open the app or page in a new chat and say: “Run the ‘Save settings’ workflow with Harbin as the city.” Each replay resolves controls afresh by name and type, stopping safely with a clear reason if a control is ambiguous, the UI changed, a check fails, or the expected success message was already on screen before the action ran. Use **Copy example** under **Advanced → Workflows** or ask DSH to list your saved workflows.

#### 6.3 Learning: better with use

Default mode is **If asked**. When a task succeeds with a technique worth keeping, say “learn this” or “remember how you did this” in the same chat. DSH saves one or two short sentences keyed by executable name (e.g. `WeChat`) or site domain (e.g. `github.com`). On future turns, the first inspection of that app or site retrieves up to three top notes (once per turn); failed runs demote a note and three consecutive failures disable it.

In **Auto** mode, the plugin logs only controls, actions, error codes, and outcomes locally when a task ends — never typed text, passwords, page content, or screenshots. Once enough runs accumulate for your **Review** cadence (at least 5 runs for daily/weekly, or every 20 runs), the current chat’s model distills new notes and retires contradicted automatic ones. Use **Review now** or **View** in Settings to manage them. Data is stored under `experience/` in your plugin data folder (defaulting to `%USERPROFILE%\.dsh\dsh-computer-use-win` on fresh installs, respecting `DSH_HOME` and legacy installs; see [Plugin data folder](docs/computer-use-settings.md#plugin-data-folder)).

### 7. Tools and options

#### 7.1 Tool list

There are **25 action tools and 1 management entry**. Full names follow `windows_computer_use_<short_name>` (usually prefixed with `mcp__wincu__` in DSH):

| Purpose | Tools |
|---|---|
| Check connection, list windows &amp; tabs | `health` · `list_windows` |
| Read UI controls (UIA) | `snapshot` · `accessibility_tree` · `find` · `element_info` |
| Screenshots &amp; OCR | `screenshot` · `ocr` |
| Mouse | `click` · `double_click` · `move` · `drag` · `scroll` |
| Type &amp; operate controls | `type_text` · `keypress` · `focus` · `invoke` · `set_value` |
| Launch apps &amp; manage windows | `launch_app` · `activate_window` · `move_window` · `close_window` |
| Wait &amp; confirm | `wait_for` · `wait` |
| Run planned actions in a batch | `batch` |
| Manage tools | `tools` |

- `launch_app` launches apps via Windows Explorer so they outlive the tool call; shells such as `cmd` and PowerShell launch only without arguments — use DSH’s own shell tool to run commands.
- `batch` runs 1–20 planned actions on one window or tab under the same tool switches, Esc stop, and hit-test guards. It halts early on errors, unconfirmed input, navigations, dialogs, or new windows (reporting changes triggered by the final step in `afterLastStep`).

#### 7.2 Lite preset and the management entry

- **Lite preset (12 tools):** `list_windows`, `find`, `click`, `scroll`, `type_text`, `keypress`, `ocr`, `screenshot`, `wait_for`, `launch_app`, `batch`, and `tools`.
- **Management entry (`tools`):** inspects any allowed tool’s schema, loads or unloads allowed tools on demand, and restores your saved startup preset with `reset` without erasing earlier chat history.

#### 7.3 Tips

- Prefer UIA `invoke` (also supports expand, collapse, and scroll-into-view via `action`) and `set_value` in the background; `scroll` with an element ID scrolls in the background first.
- Send multi-key Ribbon sequences (such as Excel `Alt, H, O, W`) in one `keypress` call using `thenKeys` so focus is not yielded mid-sequence.
- When pressing Enter after `set_value`, call `focus` first on Win32 edits that do not auto-focus; check `deliveredTo` for the actual recipient (`unconfirmed` appears when neither an explicit target window nor a remembered window for this turn is set).
- Chromium and Electron apps build accessibility trees on first read — if `webContent` reports `starting`, wait briefly and read again.
- Minimized windows are flagged `minimized: true` (`activate_window` restores them first); `ocr` with `query` returns only matching lines to keep output compact.

[Parameters and results](docs/wiki/mcp-tools.md) · [On-demand loading and client compatibility](docs/tool-context.md) · [How apps differ](docs/wiki/app-technology-matrix.md)

#### 7.4 Browser lane

Browser Use adds no extra tool names — it reuses the same tools through `browserTab` and page element IDs:

1. `list_windows` returns `browserLane` with connected tab IDs such as `t1a2b`.
2. Pass a tab ID as `browserTab` to `snapshot`, `accessibility_tree`, `find`, `type_text`, `keypress`, `scroll`, `screenshot`, or `wait_for`, and pass page element IDs (e.g. `t1a2b:57`) directly to `click`, `set_value`, `focus`, `invoke`, `scroll`, and `element_info`. Re-read after navigations, and call `list_windows` again after a server restart.
3. `set_value` on `t1a2b:address` navigates that tab; `new-tab` opens a tab using the default routing order below, while `dsh:new-tab` explicitly opens a tab in the dedicated DSH browser.

**Default routing order:** Your connected browser comes first (Browser Connector extension before remote debugging). When disconnected, DSH falls back to its dedicated browser and notes the fallback if the extension had connected earlier. Ask for the DSH browser directly — or target `dsh:new-tab` — whenever you want an isolated profile.

**1. Your browser (recommended)**

- **Browser extension (recommended):** Desktop plugin `0.6.7` or later is recommended (the Edge Add-ons edition and newer extension features require `0.6.7+`; basic Chrome Web Store page control works from `0.6.6+`). Install **dsh-computer-use-win Browser Connector** from [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=en) or the [Chrome Web Store](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=en) (Edge can also install from the Chrome Web Store). Once installed, it reconnects automatically across browser and DSH restarts without repeated Allow prompts.
  - Task tabs DSH opens can be grouped in a blue **DSH** tab group and used right away. Existing personal tabs require a one-click **Allow this tab** in the extension popup after checking the origin (valid for that tab and origin until closed, navigated off-origin, stopped, or disconnected).
  - While acting, the browser shows its debugging banner below the address bar and a blue pointer on the page; click **Cancel** on the banner or **Stop** in the extension menu to halt, or toggle **Let DSH control this browser** to pause.
  - **Search and share:** Open **Search pages and downloads** in the extension menu to query bookmarks, history, recently closed tabs, top sites, or downloads (each source asks browser permission on first use). When DSH requests a search, preview and share up to 10 items (query strings and fragments are stripped; downloads share filename and state only).
  - **Downloads &amp; unpacked upgrades:** Same-origin clicks report download filename, progress, and outcome. When upgrading an unpacked extension from `0.6.6`, open the toolbar popup while idle, review new permissions, and click **Apply extension update**.
  - If the web stores are unreachable, expand **Your browser → Can’t install the extension? See alternatives** in Settings to load local extension files; the guide provides copyable prompts for both store and local setup.
- **Remote debugging (fallback):** Off by default under **Your browser → Can’t install the extension? See alternatives**. When enabled, `list_windows` only inspects `DevToolsActivePort` and never connects until you prepare to click **Allow** and write `connect` to `<browser id>:connect`. Refusals and timeouts never auto-retry. One connection is shared across all chats until DSH or the browser restarts or settings change.

**2. Dedicated DSH browser (isolated)**

- **Fresh temporary profile (default):** Opens a visible blue-framed Chromium window in the background on first use (or headless when **Show window** is off) with none of your cookies, logins, or history, deleted on exit. Closes after 10 idle minutes headless or 2 hours visible. Even if Edge signs the profile into your Windows Microsoft account, DSH tabs stay in an isolated context without access to it.
- **Keep sign-ins (optional):** Keeps persistent profiles under `agent-browser/` in your plugin data folder (such as `kept-edge` and `kept-chrome`; see [Plugin data folder](docs/computer-use-settings.md#plugin-data-folder)) so sites you sign in to stay logged in across tasks; you enter passwords and codes yourself. Turning the switch off preserves stored data; quit DSH and remove that folder to wipe it. Traffic uses a named pipe with no local TCP port, though other local programs under your Windows account can still read the profile folder and page content can attempt prompt injection.
- **Firefox family (experimental):** Pick **Firefox family** or a **Custom** portable path under **DSH browser → Browser** to run headless over WebDriver BiDi (see [Firefox-family browsers](docs/browser-bidi.md) and [browser setup](docs/browser-setup.md), in Chinese).

The Chromium browser lane supports same-origin, cross-origin, and nested iframes, binding element IDs to each document and frame. Coordinates passed with `browserTab` use CSS viewport pixels (works on `<canvas>` without moving the desktop pointer). Browser-chrome shortcuts like `Ctrl+L` or `Ctrl+T` do not reach the page — use `address`, `new-tab`, and `close_window` instead. See [Browser lane](docs/wiki/mcp-tools.md#browser-lane) for environment variables and schemas.

#### 7.5 Reading less to save context

Lazy mode applies a default 64 KiB byte budget to Windows UIA trees, snapshot text, and OCR (tunable via `maxBytes` down to 2,000; pass `detailLevel:"full"` to bypass the default cap on trees and snapshots):

- **Summary trees &amp; byte budgets:** `accessibility_tree` and `snapshot` support `detailLevel:"summary"` (ID, control type, name, and state only). Over-budget responses step down to summary, then actionable controls plus ancestors, then depth truncation, writing the full payload to `budget.fullResultPath`.
- **Delta reads:** Pass `treeDeltaBase:"start"` to get a `treeId`, then pass that ID on later reads of the same target to receive only added, removed, and changed nodes. Changes above 40%, view changes, or truncation fall back cleanly with `delta.fallback`.
- **OCR budgets &amp; depth metrics:** `ocr` trims word boxes, merged text, and trailing lines when over `maxBytes`; UIA trees report `countedDepth` and `structuralDepth`. Use `find` or `wait_for` when checking a single control or state change. See [accessibility_tree](docs/wiki/mcp-tools.md#accessibility_tree).

### 8. FAQ

#### 8.1 Installed or updated, yet tools, settings, or the new version do not appear?

- **Most common cause:** Closing the DSH Desktop window leaves the old plugin running in the tray. Right-click the tray icon, choose **Quit**, and reopen DSH Desktop.
- **Check profile and version:** Confirm you installed into the active profile (`desktop` for DSH Desktop). Verify the active version via MCP `initialize.serverInfo.version` or `health`, and ensure only one `serverName: wincu` entry exists in that profile.
- **`cordis.patch.yml` and Lite/Lazy presets:** The `id: mcp-dsh-computer-use-win` entry written to `cordis.patch.yml` holds your saved settings — do not delete it. Tools excluded from Lite or Lazy report `unknown tool`; call `windows_computer_use_tools` (`{"operation":"list"}`) to view loaded and loadable tools.

#### 8.2 Why did a click or keystroke have no effect?

Check whether another window covered the target or the app stopped responding. Coordinate clicks stop with `POINT_COVERED` when another window sits at the point; elevated windows above the plugin’s integrity level return `ELEVATED_TARGET_DENIED` (UAC prompts remain user-only); unverified target access returns `INPUT_TARGET_ACCESS_UNCONFIRMED`. Some Chromium, Electron, and WinUI apps ignore background input — prefer UIA controls or bring the window forward and confirm the result.

#### 8.3 Does it support PowerShell 7, WSL, or local vision models?

- **OS &amp; WSL:** Windows only. DSH running inside WSL (such as `dsh web`) can still drive your Windows desktop via WSL interop as long as `powershell.exe` is runnable from WSL.
- **PowerShell versions:** Defaults to built-in PowerShell 5.1 with live-tested WinRT OCR. Automated suites cover both PowerShell 5.1 and 7, though OCR on PowerShell 7 is protocol-tested only.
- **Local icon detection:** Enable **Local icon detection** under Advanced to supplement sparse UIs automatically, or call `snapshot(vision: true, includeScreenshot: false)` to locate unlabeled buttons. Runs on local CPU or GPU (~1.4 GB weights); see [local visual controls](docs/wiki/mcp-tools.md#local-visual-controls).

#### 8.4 How do I report a problem?

Click **Report a problem** at the top right of **Settings → Computer Use**. The plugin saves `wincu-diagnostics-date-time.txt` to Downloads (or opens a Save dialog if unwritable), selects it in Explorer, and opens GitHub’s new-issue page.

The TXT includes plugin version and source, DSH/OS/PowerShell/display/browser details, relevant settings, self-check results, the last 30 tool calls (input lengths only), and up to 200 plugin log lines. Review it for sensitive info, then drag it into the issue with reproduction steps.

### 9. Data and privacy

- **Execution in your chosen Windows environment:** UI reading, OCR, icon detection, screenshots, and input run on the selected Windows desktop (this PC, or your configured VM / remote Windows) and return results to host DSH; whether they reach a remote model depends on your DSH and model settings. Redact accounts, paths, passwords, and private chats before sharing logs or screenshots.
- **Browser boundaries:** Existing personal tabs require explicit per-tab, same-origin consent in the extension and can be paused anytime. The default DSH browser carries no sign-ins; DSH accesses signed-in websites only when you use the browser extension, enable **Remote debugging**, or enable **Keep sign-ins** on the dedicated browser. To guard against prompt injection, page outlines remind the model to follow only your instructions.
- **Local storage &amp; update checks:** Learning records and notes live under `experience/` in your plugin data folder (see [Plugin data folder](docs/computer-use-settings.md#plugin-data-folder)) with no typed text, passwords, page bodies, or screenshots (Auto review sends sanitized action summaries to the current chat’s model). Update checks query `registry.npmjs.org` with only the package name. Diagnostic TXT files stay local unless you upload them.

### 10. Documentation and development

#### 10.1 Docs

[Settings and stopping](docs/computer-use-settings.md) · [Tool loading](docs/tool-context.md) · [Tool parameters](docs/wiki/mcp-tools.md) · [Architecture](docs/wiki/architecture.md) · [Browser setup (zh)](docs/browser-setup.md) · [Test notes](docs/dev-notes.md) · [Changelog](CHANGELOG.md)

#### 10.2 Development and tests

```powershell
npm ci
npm test
```

The standalone MCP server has zero third-party runtime dependencies; inside DSH it uses DSH’s bundled Schemastery and official MCP bridge. `npm test` runs **122 isolated regression suites** covering settings compatibility, component decoupling, takeover and stopping, the progress overlay, UI reading, capture, OCR protocol, input guards, batches, and the browser lane without sending real mouse/keyboard input or touching your installed DSH profile (CI runs additional live and multi-host checks). `node test/notepad-e2e.mjs` sends real input to Notepad — run it only on a dedicated test desktop.

The two README diagrams are rendered from HTML pages under `assets/diagrams/`. After editing them, run `node assets/diagrams/render.mjs` to export all 8 light/dark Chinese and English PNGs with built-in layout overflow checks using local Chrome or Edge.

MIT License. Derived from [cgissing/windows-computer-use](https://github.com/cgissing/windows-computer-use); see [THIRD_PARTY.md](THIRD_PARTY.md) for provenance and copyright.

[Plugin Market](https://awesome-dsh-plugin.com) · [Releases](https://github.com/Yu-tao-Li/dsh-computer-use-win/releases) · [Issues](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues) · [Back to top ↑](#english)

---

## 简体中文

> **配套浏览器扩展（推荐安装）—— dsh-computer-use-win 浏览器连接扩展**
>
> 装好扩展后，网页任务默认优先在你已登录的本地 Edge / Chrome 中完成，无需重复登录（推荐搭配桌面插件 `0.6.7` 及以上版本，Edge 商店版需 `0.6.7+`）：
> [**Microsoft Edge 加载项商店 ↗**](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=zh-CN) · [**Chrome 应用商店 ↗**](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=zh-CN)

这个插件让 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）看懂并操作你电脑上的真实 Windows 程序和网页：定位按钮和输入框、读取屏幕文字、点击、输入，以及切换和管理窗口。**网页任务默认优先在你已连上的本地 Edge / Chrome 浏览器中完成并沿用登录状态，未连接时自动改用独立的 DSH 专用浏览器，普通页内操作不动鼠标、不抢前台。**

**本地浏览器优先 · 少打扰后台桌面与多款虚拟机隔离 · 实时任务清单与思考浮窗 · 25 个操作工具 + 1 个管理入口 · 固定工作流与自我学习 · 键鼠接管时按 Esc 随时停止**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/how-it-works-zh-dark.png">
  <img alt="使用流程图。第 1 步：右键托盘图标打开 DSH 终端运行安装命令，退出并重开 DSH Desktop。推荐安装 Edge 或 Chrome 配套浏览器扩展，默认已开启浏览器扩展、优先用网页控件和显示浏览器窗口，没有已连上的本地浏览器时自动改用 DSH 专用浏览器。第 2 步：在对话里布置任务，界面显示实时任务清单，结束后收起为操作汇总并可查看步骤和截图。第 3 步：网页优先在已连上的本地浏览器操作，未连上时自动改用蓝框 DSH 专用浏览器，不动鼠标不抢前台。桌面程序优先后台操作，需借用键鼠时边缘发亮并出现随主题变化的提示条与 DSH 光标，按 Esc 立即停止当前轮次。思考与操作浮窗在角落实时展示进度且鼠标直接穿透，停在右上角锁上即可拖动或缩放。下方展示了观察、定位、执行、确认四步循环。" src="assets/diagrams/how-it-works-zh-light.png">
</picture>

**目录**：[1 快速开始](#1-快速开始) · [2 界面预览](#2-界面预览) · [3 能做什么](#3-能做什么) · [4 工作原理](#4-工作原理) · [5 按你的习惯设置](#5-按你的习惯设置) · [6 使用示例](#6-使用示例) · [7 工具与进阶](#7-工具与进阶) · [8 常见问题](#8-常见问题) · [9 数据与隐私](#9-数据与隐私) · [10 文档与开发](#10-文档与开发) · [English](#english)

### 1. 快速开始

#### 1.1 安装插件与配套扩展

需要一台已安装 DSH Desktop 的 Windows 电脑。插件直接使用系统自带的 Windows PowerShell 5.1，无需额外安装运行环境。

1. **安装桌面插件**：右键点击任务栏托盘里的 DSH 图标，选择「打开 DSH 终端」，运行：

   ```powershell
   dsh plugin --profile desktop add dsh-computer-use-win
   ```

2. **完全重启 DSH Desktop**：再次右键托盘图标选「退出」，然后重新打开。只关窗口不够，因为 DSH 仍在托盘运行，不会加载新装插件。
3. **安装配套浏览器扩展（推荐）**：在 [Microsoft Edge 加载项商店](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=zh-CN) 或 [Chrome 应用商店](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=zh-CN) 安装 **dsh-computer-use-win 浏览器连接扩展**（推荐搭配桌面插件 `0.6.7` 及以上版本，Edge 商店版及新版扩展功能需 `0.6.7+`，Chrome 基础网页操控支持 `0.6.6+`）。装好并开启扩展菜单中的「允许 DSH 控制这个浏览器」后，网页任务会优先使用你已登录的浏览器，不再反复弹窗确认。没有已连接的本地浏览器时，DSH 会自动使用独立的专用浏览器。
4. **开始第一个任务**：打开 **设置 → 电脑操控**（鼠标图标）即可查看各项开关，默认一次加载全部工具，不改设置也能直接下发[第 6 节](#6-使用示例)里的示例任务。

#### 1.2 升级

DSH 启动时会自动检查 npm 上的 `latest` 版本，打开 **设置 → 电脑操控** 在标题右侧即可看到 **检查更新** 或 **更新**（折叠顶部项目说明时位于 GitHub 链接左侧）。

- **一键直连升级（发布当天可用）**：点击 **更新** 后，插件通过 DSH 自带的 pnpm 直接从 npm 安装对应版本（官方源连不上时自动切换腾讯云或 npmmirror 镜像），不经过插件市场，发布当天就能装上。开始替换文件前随时可点 **停止更新**。安装完成后会弹出重启确认，点 **立即重启** 自动重开 DSH Desktop，点 **稍后** 则在标题旁保留 **重启以完成更新**。
- **自动检查与自动更新**：在设置页的 **更新** 卡片里，**自动检查**默认开启（DSH 启动时查一次，打开设置页若上次失败或超过 6 小时再查）。**自动更新**默认关闭，打开后启动查到新版会静默装好，重启 DSH 后生效。命令行启动的 `dsh web` 不向插件提供包管理器，因此那里的 **自动更新** 开关为灰显，点击 **更新** 会打开升级说明。
- **终端手动升级**：也可以在 DSH 终端重新运行 1.1 里的 `add` 命令，再从托盘退出并重开 DSH Desktop。

<details>
<summary>旧版本（0.6.6 及更早）升级与数据目录说明</summary>

- **从 `0.6.4` 及更早版本升级**：旧版设置页走插件市场（新版本发布满 24 小时后才收录）。不想等，可直接在 DSH 终端运行 `dsh plugin --profile desktop add dsh-computer-use-win`，退出并重开 DSH Desktop 即可跳过等待。升级到 `0.6.5` 及以上后，后续版本均可在设置页当天直连更新。
- **从 `0.6.1` / `0.6.2` 升级到 `0.6.3+`**：先从托盘彻底退出并重开 DSH Desktop，不要先触发电脑操控，直接进 **设置 → 电脑操控** 点 **更新**（若提示 **仍要更新** 则继续）。该次更新完成后无重启确认框，请再从托盘退出并重开一次，重启前不要改动设置。
- **数据目录位置**：新安装的插件数据存放在 `.dsh` 或 `DSH_HOME` 下，随 `.dsh` 一并迁移，已有旧安装继续沿用原目录。跨盘迁移步骤见[插件数据目录](docs/computer-use-settings.md#插件数据目录)。

</details>

#### 1.3 其他安装方式

<details>
<summary>DSH Web、GitHub 源、单独的 MCP 客户端</summary>

DSH Web：

```powershell
dsh plugin --profile web add dsh-computer-use-win
```

装好后重启 `dsh web`。若使用其他 profile，把 `web` 换成对应名称。也可以在插件市场搜索 **dsh-computer-use-win**，或直接从 GitHub 安装：

```powershell
dsh plugin --profile desktop add github:Yu-tao-Li/dsh-computer-use-win
```

在 DSH 之外，任何支持 stdio 的 MCP 客户端都可直接启动：

```json
{
  "mcpServers": {
    "wincu": {
      "command": "npx",
      "args": ["-y", "dsh-computer-use-win"]
    }
  }
}
```

DSH Web 和独立 MCP 客户端依赖本机 Node.js 22 及以上版本，DSH Desktop 已自带运行环境，无需另装。独立运行时默认加载全部工具，可用环境变量 `WCU_TOOL_MODE=lite`（常用工具）、`WCU_TOOL_MODE=lazy`（仅加载管理入口）或 `WCU_ENABLED_TOOLS`（JSON 数组）控制可见工具。设置页、对话步骤卡片和整轮接管提示仅在 DSH 内提供，详见[工具加载说明](docs/tool-context.md)。

</details>

### 2. 界面预览

以下设置页截图来自 `0.6.8` 版本，其余为真实任务示例，点击任意图片可查看原尺寸。

#### 2.1 网页与浏览器

在 **网页与浏览器** 中，推荐的 **本地浏览器** 排在上方。通过 [Edge 加载项商店](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=zh-CN) 或 [Chrome 应用商店](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=zh-CN) 装好扩展并连接后，DSH 新开网页会优先使用你的浏览器并沿用登录状态。尚未连接时，自动改用下方独立的 **DSH 专用浏览器**。需要与个人账号隔离的任务，也可直接要求使用专用浏览器。

![网页与浏览器设置，带推荐标记的本地浏览器在上，使用独立配置的 DSH 专用浏览器在下](assets/desktop-settings-browser-hd.png)

DSH 专用 Chromium 浏览器（Chrome / Edge）使用独立配置，开启窗口显示时带有蓝色窗口框以作区分（Firefox 系默认后台运行）。下图是它在示例中填写报销单时的画面：

![DSH 浏览器的蓝色窗口框、示例报销单和提交按钮上的光标](assets/desktop-browser-use-hd.png)

#### 2.2 任务清单与操作汇总

执行任务期间，DSH 会在对话底部显示实时任务清单，标明已完成、进行中、失败和待处理的事项。默认由 DSH 先列计划，也可在设置页将「任务清单」切换为「自动分组」。

![中文 DSH 对话中查询 PowerShell 文档时的任务清单](assets/desktop-task-list.png)

一轮结束后，任务清单收起为对话中的操作汇总。点击 **查看步骤和截图** 可展开每一步详情并直接打开仍保存在本机的截图：

![中文 DSH 对话中的真实浏览器步骤，展开后显示查看步骤和截图入口](assets/desktop-search-steps-hd.png)

下面是一次浏览器搜索任务完成后的对话总结示例：

![浏览器搜索晴天后的实际对话总结](assets/desktop-search-result-hd.png)

#### 2.3 思考与操作浮窗

DSH 操作电脑时，屏幕角落的半透明浮窗会按步骤实时展示它在想什么、正在做什么，与对话内容同步。任务结束后标题变为「已完成 · 步数 · 用时」，展示回复开头并停留 20 秒。这样你不用把 DSH 切回前台看进度，也不会打断任务。

浮窗、提示条和 AI 总结自动跟随 DSH 界面语言（目前支持中文、英文、俄文，其余语言显示英文，俄文下设置页仍为英文）。

![中文进度浮窗的执行中和已完成两帧，取自真实浏览器任务记录](assets/desktop-progress-overlay-hd.png)

浮窗默认锁定并穿透鼠标，不会挡住你或 DSH 的点击。需要移动或缩放时，把光标停在右上角的锁图标上即可临时解锁，光标移开后自动锁回（仅响应你的鼠标，包括 UU 远程等远控软件，不会被 DSH 的光标触发）。浮窗默认直接显示 DSH 原文，不额外消耗 token，也可在设置里切换为「AI 总结」。

#### 2.4 设置页总览

打开左侧带鼠标图标的 **电脑操控**。顶部显示版本、**检查更新 / 更新** 与 **反馈问题**，以及可折叠的 Star / Issue 提示条（折叠状态跨版本保留）。界面按 **总开关 → 工作方式 → 网页与浏览器 → 接管提示与停止 → 更新 → 高级** 六张卡片排布，每项左侧小图随当前选项变化，简明说明收在 `ⓘ` 图标内（下图中「自我学习」展示的是「自动学习」状态，默认值为「说了才学」）。

![0.6.8 中文电脑操控设置，包括总开关、工作方式、网页与浏览器及接管提示](assets/desktop-settings-overview-hd.png)

#### 2.5 更多截图

<details>
<summary>自定义工具、接管提示与停止设置</summary>

**自定义工具**：在「工作方式 → 工具加载」选择「自定义」，可逐项或按组勾选工具，改动即时生效。

![中文工具清单，提供全选、关闭全部和按组选择](assets/desktop-settings-tools-custom-hd.png)

**接管提示与停止**：提示条随 Windows 应用深浅色主题变化，停止快捷键以键帽显示。可独立控制边缘提示条、突出显示鼠标、前台缩小 DSH 窗口与思考浮窗。按 Esc 会同时停止电脑操控和当前对话轮次，排队消息保留。

![中文接管提示与停止设置，显示边缘与提示条、突出显示鼠标、浮窗开关和停止快捷键](assets/desktop-settings-controls-hd.png)

</details>

### 3. 能做什么

| 你想让 DSH 做的事 | 插件怎么做到 |
|---|---|
| 找窗口、按钮和输入框 | 列出打开的窗口，通过 Windows UI Automation（UIA）读取界面控件层级、名称与状态 |
| 读图片与自绘界面里的文字 | 截图并调用 Windows 内置 OCR 定位文字（小字自动放大，可指定识别语言）。控件稀疏、查找无匹配且允许 OCR 回退时自动改用 OCR |
| 识别没有文字的工具栏图标 | 可在「高级」按需开启 **本机识别图标（实验）**，用本机 OmniParser 为无文字图标生成可点击的视觉 ID |
| 在少打扰下点击与输入 | 优先在后台直接操作控件，不动鼠标、不抢前台、不占剪贴板。需真实键鼠时只短暂借用前台并自动归还 |
| 一次连续执行多步确定操作 | `batch` 顺序执行 1–20 个规划好的动作，每步照常做安全与落点校验，出错或页面跳转即停，省去多轮来回 |
| 操作已登录或隔离的网页 | 通过 **浏览器扩展** 优先操作你已登录的本地 Edge / Chrome，或自动使用独立的 DSH 专用浏览器，Chromium 支持跨源与嵌套 iframe，后台标签页同样可操作（见 [7.4](#74-浏览器通道)） |
| 在独立环境里隔离执行 | 虚拟机模式在首次桌面调用时按需连接：Hyper-V 与一次性 Windows 沙盒（WSB）可按需启动，本机 VirtualBox 7.2+ 与远程 Windows（WinRM）连接已运行的 Windows 目标 |
| 复跑固定流程与积累经验 | **固定工作流**把跑通的步骤存成 Markdown 随时按名复跑。**自我学习**记录某应用或网站的有效经验供下次参考 |
| 实时掌控进度并随时叫停 | 提供对话任务清单、结束后步骤汇总与截图回看、穿透鼠标的思考浮窗、屏幕提示条，键鼠接管时按 Esc 急停（纯网页和后台步骤用 DSH 停止按钮） |

在 DSH 对话中，每次操作都会写成自然语言记录，并标明「已完成」「操作已发送，效果待确认」「未完成」或「已停止」，重新打开历史对话依然可查。

### 4. 工作原理

#### 4.1 一次任务怎么进行

DSH 每一步遵循「观察 → 定位 → 执行 → 确认」循环（见开头流程图的下半部分）：

1. **观察**：列出窗口与标签页，读取控件树、网页大纲，或截图与 OCR。
2. **定位**：找到目标按钮、输入框、网页元素或屏幕文字。
3. **执行**：优先通过网页通道或后台 UIA 控件直接操作。必须用真实鼠标键盘时，只在该步短暂借用前台并迅速归还。
4. **确认**：等待预期窗口、控件或文字出现并再次核对。未达目标则返回第 1 步。

插件区分两种确认状态：输入类动作通常返回「已发送」（`verification: "sent"`），表示操作已派发但不等同于任务完成。配合 `wait_for` 观测预期变化后，会返回「已确认」（`verification: "observed"`）。因此布置任务时写明要确认什么，DSH 就会去核对实际结果。

#### 4.2 整体架构

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/architecture-zh-dark.png">
  <img alt="整体架构图。你在 DSH Desktop 或 Web 中布置任务、调整设置，键鼠接管时可按 Esc 停止。DSH 内部包含对话与模型、插件适配器 mcp/dsh-plugin.mjs、设置页与界面 mcp/client.js 以及官方 MCP 桥。MCP 桥通过 stdio 连接 MCP 服务 mcp/server.mjs，服务提供全部 26、精简 12、懒启动 1 与自定义四种工具方案，校验参数与敏感审批并按需加载模块，管理插件数据目录中的固定工作流与自我学习经验。浏览器操控进入服务内的浏览器通道 mcp/browser.mjs，Chromium 支持跨源与嵌套 iframe，涵盖三条连接：推荐优先的本地 Chrome 或 Edge（配套扩展加 Native Messaging，远程调试作备用）、DSH 专用 Chrome 或 Edge（CDP 命名管道，支持临时配置或保留网站登录）以及实验性 Firefox 系（WebDriver BiDi）。电脑操控进入按需启动、空闲自动回收的桌面执行后端 scripts/windows-uia.ps1，提供 UI Automation、鼠标键盘、窗口管理、屏幕截图、Windows OCR 与可选的本机 OmniParser 图标识别，对应少打扰、前台操作与虚拟机隔离（首次桌面调用按需连接，Hyper-V 与 Windows 沙盒按需启动，VirtualBox 与远程 WinRM 连接已运行的 Windows 目标）三种工作方式。接管助手 scripts/windows-takeover.ps1 为独立进程，负责随主题提示条、DSH 光标、思考与操作浮窗，并直接监听键盘 Esc 以在桌面后端正忙时立即中止输入。" src="assets/diagrams/architecture-zh-light.png">
</picture>

图中蓝色为本插件代码，灰色由 DSH、Windows 或浏览器提供：

- **插件适配器**（`mcp/dsh-plugin.mjs`）：运行在 DSH 内，同步全局与单对话设置，协调同一时间仅一段对话操作桌面，并将思考与步骤实时送到浮窗。
- **设置页与界面**（`mcp/client.js`）：承载「设置 → 电脑操控」页面，以及对话中的任务清单、步骤汇总和截图回看入口。
- **MCP 服务**（`mcp/server.mjs`）：由官方 MCP 桥启动，按所选方案暴露工具，校验参数与权限审批，按需加载浏览器与视觉模块，并管理本地固定工作流与自我学习经验。
- **浏览器通道**（`mcp/browser.mjs`）：运行在 MCP 服务内，通过扩展 Native Messaging、CDP 命名管道或 WebDriver BiDi 直接读写网页，普通页内操作不占用键鼠、不抢前台。
- **桌面执行后端**（`scripts/windows-uia.ps1` 等）：负责 UIA、键鼠输入、窗口管理、截图、OCR 与可选图标识别，单队列顺序执行。PowerShell 工作进程空闲 10 分钟后自动回收，下次调用自动重启。
- **接管助手**（`scripts/windows-takeover.ps1`）：独立进程，绘制屏幕提示与思考浮窗并直接监听键盘 Esc，即使桌面后端正忙也能立刻中止任务。

更多技术细节见[架构说明](docs/wiki/architecture.md)。

### 5. 按你的习惯设置

在 **设置 → 电脑操控** 中修改即刻生效（开关和下拉框点击生效，输入框回车或失焦生效），底部提示保存结果。右下角 **恢复默认设置** 在二次确认后还原全部更改。下面按设置页六张卡片分组说明：

#### 5.1 总开关与工作方式

| 设置项 | 默认值 | 说明 |
|---|---|---|
| 桌面操控（总开关） | 开 | 关闭后仅保留浏览器能力，隐藏桌面专属工具（`launch_app`、`ocr`、`move_window`）并裁剪桌面参数，不启动 PowerShell 桌面或接管进程 |
| 浏览器操控（总开关） | 开 | 关闭后移除 `browserTab` 参数与网页引导，不启动浏览器进程，网页调用返回 `WCU_BROWSER_DISABLED` |
| 对话开关 | 不显示 | 选「默认开」或「默认关」后，在输入框旁显示单对话开关，也可输入 `/wincu [on\|off\|toggle\|desktop on\|off\|browser on\|off]`。选「默认关」后新建对话默认禁用操控，已有对话保持不变，子智能体跟随父对话 |
| 优先用网页控件 | 开 | 网页能直接读写时走后台浏览器通道，不动鼠标不抢前台。工具栏及读不到的界面再交给桌面操控 |
| 桌面操控（工作方式） | 少打扰 | **少打扰**：优先后台控件，DSH 启动的适用程序放在隐藏桌面，需键鼠时短暂借用并暂存补发你的输入。**前台操作**：直接操作当前桌面，适合人不在电脑前时。**虚拟机**：首次桌面调用时按需连接——Hyper-V 与一次性 Windows 沙盒（WSB，需专业/企业/教育版）可按需启动，本机 VirtualBox 7.2+ 与远程 Windows（WinRM，实验，家庭版可用）连接已运行的 Windows 目标，向导顶部提供「推荐给 DSH 做」一键提示词 |
| 工具加载 | 全部 | **全部**（26 个）、**精简**（12 个常用工具）、**懒启动**（初始仅 1 个管理入口，按需加载）或 **自定义**（按组或逐项勾选，保存后生效） |

#### 5.2 网页与浏览器

| 分区与设置项 | 默认值 | 说明 |
|---|---|---|
| 本地浏览器 · 浏览器扩展（推荐） | 开 | 安装配套扩展 **dsh-computer-use-win 浏览器连接扩展**（[Edge 加载项商店](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=zh-CN) / [Chrome 应用商店](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=zh-CN)），连上后网页任务默认优先在你的浏览器运行并沿用登录状态。也可在设置页点 **安装扩展** 查看向导，或展开「装不了扩展？查看备用办法」加载本地扩展文件 |
| 本地浏览器 · 远程调试连接 | 关 | 位于「装不了扩展？查看备用办法」内，供无法装扩展时兜底，可独立选择要连接的浏览器。每次新连接需在浏览器里手动点「允许」 |
| DSH 专用浏览器 · 浏览器 | 默认 | 跟随 Windows 默认浏览器（非 Edge/Chrome 时改用已装的 Chrome 或 Edge），也可选 Edge、Chrome、Firefox 系（实验，后台运行，见[Firefox 说明](docs/browser-bidi.md)）或「自定义」填写便携版路径并点 **检查** 验证（见[浏览器排错](docs/browser-setup.md)） |
| DSH 专用浏览器 · 显示浏览器窗口 | 开 | 控制蓝框 DSH 专用 Chromium 浏览器的窗口可见性，关闭后无窗口后台运行（Firefox 系默认后台无头运行） |
| DSH 专用浏览器 · 保留网站登录 | 关 | 开启后为专用浏览器保留持久化配置，你在蓝框窗口登录过的网站下次依然有效。展开的说明和风险提示支持一键折叠，详见 [7.4](#74-浏览器通道) |

#### 5.3 接管提示、更新与高级

| 卡片与设置项 | 默认值 | 说明 |
|---|---|---|
| 接管提示与停止 · 边缘与提示条 / 突出显示鼠标 / 缩小 DSH 窗口 | 均开 | 分别控制边缘光晕和随系统主题变化的提示条、DSH 光标与点击波纹、以及前台模式下自动缩小 DSH 窗口并在结束后还原。右上角可点 **预览** 试看 |
| 接管提示与停止 · 思考与操作浮窗 | 开 | 实时展示步骤与思考，默认锁定穿透鼠标。右上角 **调整浮窗** 提供 60 秒拖动定尺寸预览。「更多选项」内可切原文/AI 总结、不透明度、角落位置、锁定快捷键和「远程与录屏可见」（默认开） |
| 接管提示与停止 · 按 Esc 停止 / 任务清单 | Esc 始终有效 / 先列计划 | 可点 **添加按键** 绑定额外停止快捷键。任务清单可选「先列计划」或「自动分组」 |
| 更新 · 自动检查 / 自动更新 | 开 / 关 | 控制启动自动查新版，以及是否在 DSH 启动时直接静默安装更新（重启后生效，详见 [1.2](#12-升级)） |
| 高级 · 本机识别图标（实验） | 关 | 窗口控件稀疏或按钮无文字时，用本机 OmniParser（Python 3.11，约 1.4 GB 权重，加载前逐文件校验 SHA-256）识别图标。内置「检测环境」与「推荐给 DSH 做」引导，见[视觉识别说明](docs/wiki/mcp-tools.md#local-visual-controls) |
| 高级 · 固定工作流 | — | 点 **复制示例** 获取保存和复跑固定流程的示例指令，详见 [6.2](#62-固定工作流跑通一次以后照着再跑) |
| 高级 · 自我学习 / 整理频率 | 说了才学 / 每周 | 支持「关闭 / 说了才学 / 自动学习」，可随时点 **查看** 管理或删除本机经验，详见 [6.3](#63-自我学习越用越熟) |

#### 5.4 随时按 Esc 停止与提示时机

- **急停机制**：按下 `Esc` 或你添加的停止键，本轮桌面操作和排队步骤会立即中止，且不会在同一轮自动重试，排队的后续对话消息会保留。想继续只需发新指令或说「继续」。即使关闭了屏幕提示，`Esc` 依然生效。网页通道、界面读取与后台控件操作不占用 `Esc`，首次使用键鼠前可用 DSH 自身的停止按钮中止。
- **提示何时出现与收起**：一轮任务首次用到鼠标或键盘时出现，在随后的读取、截图和短暂停顿中保持显示，仅后台操作或纯读取时不显示。本轮结束、取消或出错后按设定时长（0.2–3 秒）收起，若超过 30 秒无新桌面动作也会自动收起。

#### 5.5 使用须知与权限审批

- **前台与剪贴板保护**：必须借用真实键鼠的步骤会在点击前检查落点未被遮挡，完成后还原光标与前台窗口（若打开了菜单/弹窗，或你中途主动切换窗口，则保持现状）。DSH 粘贴的文字不进剪贴板历史（Win+V），原生编辑框粘完即恢复原剪贴板，其余程序待读取后恢复（超时未读则保留并注明）。
- **单对话独占**：同一时间仅允许一段对话操作桌面，其余对话会收到「忙碌」提示。
- **敏感操作审批与浏览器确认**：权限确认分两层。第一层为 **DSH 宿主审批**（单次绑定本次调用与参数，且 DSH 无法操作自身窗口替你点同意），覆盖带参数启动程序、通过快捷方式启动程序、在网页打开本机文件、通过非扩展路径向网页上传本机文件、发起远程调试连接，以及首次通过远程调试操作你已有标签页。DSH「完全权限」方案会免去这一层弹窗，其余方案均照常询问，独立 MCP 服务默认拒绝这些需审批的敏感调用（可用环境变量显式放行，见[安全说明](docs/wiki/safety.md)）。第二层为 **浏览器侧确认**，不受 DSH「完全权限」豁免：扩展操作已有标签页须在扩展弹窗逐页授权、扩展上传须由你在浏览器文件选择器亲手选文件、远程调试新连接须在浏览器弹窗点「允许」。
- **截图不撑爆上下文**：DSH 内截图以本地 PNG 路径返回，不直接塞进对话文本，需要发图时交给对应文件工具读取即可。

完整细节见[设置与停止文档](docs/computer-use-settings.md)。

### 6. 使用示例

#### 6.1 可以这样布置任务

> 在记事本中输入「会议纪要」，再读取文本确认写入成功。

> 在已打开的计算器中计算 25 × 4，并读取结果。

> 打开浏览器，搜索「Windows UI Automation」，确认出现搜索结果，并总结你做了什么。

> 打开网易云音乐，搜索「晴天」，确认结果页出现「周杰伦」。如果无障碍树看不到搜索框，用 OCR 定位可见文字。

任务里写明「要确认什么」，DSH 就会调用验证步骤确认实际生效，而不是发完输入就结束（见 [4.1](#41-一次任务怎么进行)）。

#### 6.2 固定工作流：跑通一次，以后照着再跑

在同一个窗口里跑通一套流程并看到成功提示后，对 DSH 说：「把刚才填写城市、点击保存并检查‘设置已保存’的流程存成固定工作流‘保存设置’」。插件会核对结果，把步骤、控件特征和预期状态保存为本地 Markdown 文件并返回路径（保存时不会重复点击提交）。

以后打开同一应用或网页，在新对话说：「运行固定工作流‘保存设置’，这次城市填哈尔滨」。每次运行都会重新按名称和类型定位控件。遇到控件歧义、页面结构变化、结果不符，或预期提示在操作前就已存在时，工作流都会安全停下并说明原因。可在设置页「高级 → 固定工作流」点 **复制示例**，或直接问 DSH「列出本机的固定工作流」。

#### 6.3 自我学习：越用越熟

默认为 **说了才学**。任务顺利完成且做法值得复用时，在同一对话里说「学一下」或「记住这次的做法」，DSH 会按程序文件名（如 `WeChat`）或网站域名（如 `github.com`）记下一两句简短经验。下次在新对话首次查看同一程序或网站时，自动带出最有用的几条（每轮一次、最多 3 条）。若按某条经验执行失败则自动降权，连续失败 3 次停用。

切换为 **自动学习** 后，插件在每次任务结束时仅在本机记录用过的控件、操作、错误码与结果（绝不记输入文字、密码、网页内容或截图），攒够次数后按 **整理频率**（每天/每周至少 5 次，或每 20 次任务）由当前对话模型整理成经验。你也可以在设置页点 **立即整理** 或 **查看** 逐条管理。数据存于插件数据目录下的 `experience/`（新安装默认位于 `%USERPROFILE%\.dsh\dsh-computer-use-win`，支持 `DSH_HOME` 与旧安装目录，详见[插件数据目录](docs/computer-use-settings.md#插件数据目录)）。

### 7. 工具与进阶

#### 7.1 工具清单

共 **25 个操作工具 + 1 个管理入口**。下表为短名，完整名为 `windows_computer_use_<短名>`（在 DSH 内通常带 `mcp__wincu__` 前缀）：

| 用途 | 工具 |
|---|---|
| 检查连接、找窗口与标签页 | `health` · `list_windows` |
| 读取界面控件（UIA） | `snapshot` · `accessibility_tree` · `find` · `element_info` |
| 截图与文字识别 | `screenshot` · `ocr` |
| 鼠标 | `click` · `double_click` · `move` · `drag` · `scroll` |
| 输入文字与操作控件 | `type_text` · `keypress` · `focus` · `invoke` · `set_value` |
| 启动程序与管理窗口 | `launch_app` · `activate_window` · `move_window` · `close_window` |
| 等待与确认 | `wait_for` · `wait` |
| 批量执行已规划动作 | `batch` |
| 工具管理入口 | `tools` |

- `launch_app` 通过 Windows 资源管理器启动程序，调用结束后程序继续运行。`cmd`、PowerShell 等命令解释器仅允许无参启动，跑命令请交给 DSH 自己的终端工具。
- `batch` 一次顺序执行 1–20 个针对同一窗口或标签页的规划动作，每步均受工具开关、Esc 急停和落点检查约束。遇到错误、未确认输入、页面跳转、弹窗或新窗口会提前停步，若由最后一步触发则在 `afterLastStep` 中说明并完成本批。

#### 7.2 精简方案与管理入口

- **精简方案（12 个工具）**：`list_windows`、`find`、`click`、`scroll`、`type_text`、`keypress`、`ocr`、`screenshot`、`wait_for`、`launch_app`、`batch`、`tools`。
- **管理入口 `tools`**：支持查看任意允许工具的完整说明，以及按需临时加载、卸载或通过 `reset` 恢复启动方案，卸载不会抹除对话里已有的记录。

#### 7.3 使用建议

- 优先用 UIA 的 `invoke`（支持展开/折叠/滚到可见）和 `set_value` 后台操作控件。`scroll` 传入元素 ID 时也会先后台滚动。
- Excel 功能区等连续快捷键（如依次按 Alt、H、O、W）可用单次 `keypress` 配合 `thenKeys` 发完，中间不归还前台。
- `set_value` 后按 Enter 时，Win32 编辑框未必自动获焦，先 `focus` 最稳妥。输入结果的 `deliveredTo` 会标明实际收件窗口与控件，无目标且本轮未操作过窗口时会落到前台并标为 `unconfirmed`。
- Chromium / Electron 程序首次读取时会自动唤醒网页控件树，若 `webContent` 返回 `starting`，稍候重读即可。
- 最小化窗口会标 `minimized: true`，`activate_window` 可先恢复再操作。`ocr` 传 `query` 时仅返回命中行以节省上下文。

[完整参数与返回值](docs/wiki/mcp-tools.md) · [按需加载与客户端兼容性](docs/tool-context.md) · [不同应用的技术差异](docs/wiki/app-technology-matrix.md)

#### 7.4 浏览器通道

浏览器操控不新增工具名，只通过 `browserTab` 参数和网页元素 ID 复用同一套工具：

1. `list_windows` 的 `browserLane` 会列出已连接浏览器的标签页 ID（如 `t1a2b`）。
2. 把标签页 ID 传给 `snapshot`、`accessibility_tree`、`find`、`type_text`、`keypress`、`scroll`、`screenshot` 或 `wait_for` 即可直接读写该页。网页元素 ID（如 `t1a2b:57`）可直接交给 `click`、`set_value`、`focus`、`invoke`、`scroll` 和 `element_info`。页面跳转后需重读，服务重启后需重新调用 `list_windows`。
3. 用 `set_value` 向 `t1a2b:address` 写网址可跳转当前页。向 `new-tab` 写网址会按当前默认路由新开标签页，向 `dsh:new-tab` 写网址则会显式在 DSH 专用浏览器中打开。

**默认路由顺序**：已连上的本地浏览器优先（扩展连接优先于远程调试）。本地浏览器未连接时，自动回退到 DSH 专用浏览器（如果扩展以前连过，结果会说明本次改用了独立配置）。需要独立隔离环境时，直接对 DSH 说「用 DSH 专用浏览器」或使用 `dsh:new-tab`。

**1. 本地浏览器（推荐）**

- **浏览器扩展（推荐）**：推荐搭配桌面插件 `0.6.7` 及以上版本（Edge 商店版及新版扩展功能需 `0.6.7+`，Chrome 基础网页操控支持 `0.6.6+`），从 [Microsoft Edge 加载项商店](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=zh-CN) 或 [Chrome 应用商店](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=zh-CN) 安装 **dsh-computer-use-win 浏览器连接扩展**（Edge 也可从 Chrome 应用商店安装）。装好后，重启浏览器或 DSH 都会自动重连，无需反复点「允许」。
  - DSH 为任务新开的标签页可归入蓝色「DSH」标签组并直接操作。操作你已打开的标签页时，先在该页的扩展弹窗核对域名并点「允许操作此标签页」（同连接同源仅需同意一次，关页、换源、停止或断开即失效）。
  - 操作期间地址栏下方显示浏览器调试条，页内蓝色光标标出点击落点。点调试条「取消」或扩展菜单「停止」即可中止，关掉「允许 DSH 控制这个浏览器」可随时暂停。
  - **查找与分享**：在扩展菜单点「查找网页和下载文件」可按需查询书签、历史、最近关闭、常用站点或下载（首次使用某来源由浏览器询权）。收到 DSH 查找请求时可先预览并勾选最多 10 条分享（网址去掉查询参数与锚点，下载仅分享文件名与状态）。
  - **下载反馈与升级**：同源下载可回报文件名、进度与状态。若从 `0.6.6` 开发版扩展升级，请在空闲时打开扩展菜单核对新增权限并点「应用扩展更新」。
  - 若应用商店打不开，可在设置页「本地浏览器 → 装不了扩展？查看备用办法」加载本地扩展文件，向导提供商店和本地两条提示词可复制给 DSH 协助。
- **远程调试连接（备用）**：在设置页「本地浏览器 → 装不了扩展？查看备用办法」中开启，默认关闭。开启后 `list_windows` 只读 `DevToolsActivePort` 列出可连接浏览器，直到你准备在浏览器点「允许」并写入 `<浏览器 ID>:connect` 才建立连接，拒绝或超时不自动重试。连上后在 DSH 本次运行期间由所有对话共享，重启或更改设置后需再次在浏览器中确认。

**2. DSH 专用浏览器（独立隔离）**

- **默认临时空白配置**：首次调用在后台创建不抢前台的蓝框 Chromium 窗口（关掉「显示浏览器窗口」则纯后台运行），不带你的 Cookie、登录与历史，退出后删除。无头模式空闲 10 分钟、可见窗口空闲 2 小时自动关闭。Edge 虽会自动登录系统微软账户，但任务标签页位于隔离上下文中，无法使用该登录状态。
- **保留网站登录（可选）**：在设置里打开后，在插件数据目录的 `agent-browser/` 下为各浏览器维护独立持久配置（如 `kept-edge`、`kept-chrome`，详见[插件数据目录](docs/computer-use-settings.md#插件数据目录)），由你自己输入密码和验证码登录一次即可跨任务保持。关闭开关不清空已有数据，需彻底清除请退出 DSH 后删除该目录。通道经命名管道通信、不开放本地调试端口，但需注意本机同账户其他程序仍可读配置目录，且网页文本可能尝试诱导模型。
- **Firefox 系（实验）**：在「浏览器」下拉框选择「Firefox 系」或通过「自定义」指定便携版路径，经 WebDriver BiDi 在后台运行，详见 [Firefox 说明](docs/browser-bidi.md) 与 [浏览器排错](docs/browser-setup.md)。

Chromium 浏览器通道支持同源、跨源和嵌套 iframe，元素 ID 绑定文档与 frame。传入 `browserTab` 的坐标采用当前视口 CSS 像素（可操作 canvas 且不动桌面鼠标）。`Ctrl+L`、`Ctrl+T` 等浏览器外框快捷键网页内部收不到，请改用 `address`、`new-tab` 与 `close_window`。更多细节见[浏览器通道文档](docs/wiki/mcp-tools.md#browser-lane)。

#### 7.5 少读一点，省上下文

懒启动模式下，Windows 控件树、快照文本与 OCR 默认采用 64 KiB 字节预算（可用 `maxBytes` 调整，最小 2,000，树与快照传 `detailLevel:"full"` 可取消默认预算）：

- **精简树与字节预算**：`accessibility_tree` 和 `snapshot` 支持 `detailLevel:"summary"`（仅保留 ID、类型、名称与状态）。超出 `maxBytes` 时依次转为精简树、仅留可操作控件及其祖先、按层截断，并通过 `budget.fullResultPath` 提供完整结果文件路径。
- **增量重读**：传 `treeDeltaBase:"start"` 获取树与 `treeId`，重读同一窗口时传回该 `treeId` 仅返回增删改控件。目标变化超过 40%、参数改变或发生截断时自动回退完整树并在 `delta.fallback` 说明原因。
- **OCR 预算与深度指标**：`ocr` 超出 `maxBytes` 时依次省略逐词坐标、合并文本并截行，UIA 树顶层返回 `countedDepth` 与 `structuralDepth`。只需查单个控件或等状态变化时，优先用 `find` 或 `wait_for`。详见[工具参数说明](docs/wiki/mcp-tools.md#accessibility_tree)。

### 8. 常见问题

#### 8.1 装好了，却看不到工具、设置页或仍是旧版本？

- **最常见原因**：DSH Desktop 只是关了窗口，仍在托盘运行旧版。请右键托盘图标选「退出」后重新打开。
- **核对 profile 与版本**：确认插件安装到了当前使用的 profile（桌面端为 `desktop`）。版本号可在 MCP `initialize.serverInfo.version` 或 `health` 中查看，同一 profile 下只应有一个 `serverName: wincu` 配置。
- **关于 `cordis.patch.yml` 与精简/懒启动**：保存设置后写入的 `id: mcp-dsh-computer-use-win` 记录是正常的，请勿删除。精简或懒启动模式下未加载的工具会提示 unknown tool，可调用 `windows_computer_use_tools`（`{"operation":"list"}`）查看完整允许清单。

#### 8.2 为什么点击或输入没有反应？

先确认目标窗口未被遮挡、未卡死。按坐标点击若落点被其他窗口盖住会拒绝点击并返回 `POINT_COVERED`。目标程序权限（完整性级别）高于插件进程会返回 `ELEVATED_TARGET_DENIED`（UAC 仍需用户手动确认）。无法核验目标访问权限时返回 `INPUT_TARGET_ACCESS_UNCONFIRMED`。部分 Chromium、Electron 和 WinUI 窗口会忽略后台消息，优先改用 UIA 操作或切到前台再输入并核对结果。

#### 8.3 支持 PowerShell 7、WSL 或本机图标识别吗？

- **系统与 WSL**：仅支持 Windows。在 WSL 中运行 DSH（如 `dsh web`）时，插件通过 WSL 互操作调用 Windows 侧 `powershell.exe` 操控 Windows 桌面（前提是 WSL 允许启动 Windows 程序）。
- **PowerShell 版本**：默认使用 Windows 自带 PowerShell 5.1（含实测可用的 WinRT OCR）。自动测试同时覆盖 PowerShell 5.1 与 7，但 PowerShell 7 上 OCR 仅做协议级测试，暂不保证原生可用。
- **本机图标识别**：在「高级」开启 **本机识别图标** 后，控件稀疏窗口会自动补充 OCR 文字和图标，也可用 `snapshot(vision: true, includeScreenshot: false)` 定位无文字按钮。支持本机 CPU 或 GPU，权重约 1.4 GB，详见[视觉识别说明](docs/wiki/mcp-tools.md#local-visual-controls)。

#### 8.4 遇到问题怎么反馈？

在 **设置 → 电脑操控** 右上角点击 **反馈问题**。插件会在下载文件夹生成 `wincu-diagnostics-日期-时间.txt`、在资源管理器中选中它，并打开 GitHub 新建 Issue 页面（下载目录不可写时会弹出另存对话框）。

诊断文件包含版本与安装来源、DSH 与系统环境、屏幕与浏览器信息、相关设置、自检状态、最近 30 次调用摘要（输入文本仅留长度）和最多 200 行插件日志。检查并遮盖隐私后，把 TXT 拖入 Issue 描述框并写清复现步骤即可。

### 9. 数据与隐私

- **在选定环境本地执行**：界面读取、OCR、图标识别、截图和输入都在你选定的 Windows 桌面（本机或你配置的虚拟机 / 远程 Windows）执行，结果返回主机 DSH。是否再发给远程模型取决于你的 DSH 与模型配置。分享日志或截图前请遮盖账号、密码、路径与私人信息。
- **浏览器授权边界**：本地浏览器扩展对已有标签页按「标签页 + 同一来源」单独授权，可随时在设置页或扩展菜单暂停。DSH 专用浏览器默认无任何登录数据，仅当你使用本地扩展、开启远程调试连接或开启专用浏览器「保留网站登录」时，DSH 才能访问对应已登录网站。为防范网页提示词注入，页面大纲开头会提醒模型只听从用户指示。
- **本地存储与检查更新**：自我学习记录与经验存在插件数据目录的 `experience/`（详见[插件数据目录](docs/computer-use-settings.md#插件数据目录)），不含输入文字、密码、网页正文或截图（自动整理时会把脱敏记录交给当前对话模型）。版本检查仅向 npm（`registry.npmjs.org`）查询本插件名对应的 `latest`。诊断 TXT 只写在本机，不会自动上传。

### 10. 文档与开发

#### 10.1 文档导航

[设置与停止](docs/computer-use-settings.md) · [工具加载](docs/tool-context.md) · [工具参数](docs/wiki/mcp-tools.md) · [架构](docs/wiki/architecture.md) · [浏览器排错](docs/browser-setup.md) · [测试记录](docs/dev-notes.md) · [更新日志](CHANGELOG.md)

#### 10.2 开发与测试

```powershell
npm ci
npm test
```

独立运行的 MCP 服务零第三方运行依赖，接入 DSH 时使用 DSH 自带的 Schemastery 与官方 MCP 桥。`npm test` 运行 **122 套互相隔离的回归测试**，覆盖设置兼容、组件解耦、接管与停止、思考浮窗、界面读取、截图、OCR 协议、输入边界、批量动作与浏览器通道，不发出真实键鼠输入，也不修改你已安装的 DSH 配置（CI 另外运行实时与多宿主兼容检查）。`node test/notepad-e2e.mjs` 会向记事本发送真实输入，请仅在专用测试桌面运行。

README 的两张架构与流程图由 `assets/diagrams/` 中的 HTML 页面渲染生成。修改源码后运行 `node assets/diagrams/render.mjs`，会通过本机 Chrome 或 Edge 自动导出中英文、浅深色共 8 张 PNG 并做版面防溢出自检。

MIT 许可。本项目基于 [cgissing/windows-computer-use](https://github.com/cgissing/windows-computer-use) 衍生，来源与版权见 [THIRD_PARTY.md](THIRD_PARTY.md)。

[插件市场](https://awesome-dsh-plugin.com) · [发布记录](https://github.com/Yu-tao-Li/dsh-computer-use-win/releases) · [反馈问题](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues) · [返回中文顶部 ↑](#简体中文)

---

## Star 趋势 / Star History

<a href="https://www.star-history.com/#Yu-tao-Li/dsh-computer-use-win&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Yu-tao-Li/dsh-computer-use-win&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Yu-tao-Li/dsh-computer-use-win&type=Date" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=Yu-tao-Li/dsh-computer-use-win&type=Date" />
  </picture>
</a>
