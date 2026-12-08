# dsh-computer-use-win

**Let DSH read and operate your Windows desktop and web pages.**

[![npm](https://img.shields.io/npm/v/dsh-computer-use-win?label=npm&color=blue)](https://www.npmjs.com/package/dsh-computer-use-win) [![CI](https://github.com/Yu-tao-Li/dsh-computer-use-win/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Yu-tao-Li/dsh-computer-use-win/actions/workflows/ci.yml) ![Windows](https://img.shields.io/badge/platform-Windows-0078D6) [![MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

Your [**Star ⭐ ↗**](https://github.com/Yu-tao-Li/dsh-computer-use-win) keeps me motivated to update this project. Please, it means a lot to me! Found a problem or have a wish? [**Open an Issue ↗**](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/new) — **you make the wish, I’ll work on it!**

**Companion Browser Extension (Recommended):** Install **dsh-computer-use-win Browser Connector** to work directly in your signed-in Edge or Chrome

[![Microsoft Edge Add-ons — dsh-computer-use-win Browser Connector](https://img.shields.io/badge/Edge_Add--ons-Browser_Connector-0078D7?style=for-the-badge&logo=data:image/svg%2Bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0id2hpdGUiPjxwYXRoIGQ9Ik0yMS44NiAxNy44NmMuMDkgMCAuMTguMDQuMjUuMTIuMDcuMDkuMS4xNy4xLjI1IDAgLjExLS4wNC4yMi0uMTEuMzNsLS4zMi40Ni0uNDMuNTMtLjQ0LjUtLjM4LjQyLS4yMi4yM2MtLjM5LjM1LS44My43LTEuMzQgMS4wNC0uNTEuMzQtMS4wNC42NC0xLjYuOTEtLjU3LjI3LTEuMTUuNDgtMS43NC42NC0uNTkuMTYtMS4xNS4yNC0xLjY3LjI0LS42IDAtMS4xNi0uMDktMS42OS0uMjgtLjUzLS4xOS0xLjAzLS40NS0xLjQ4LS43OC0uNDUtLjMzLS44Ni0uNzItMS4yMi0xLjE3LS4zNS0uNDQtLjY2LS45Mi0uOTItMS40NC0uMjUtLjUxLS40NS0xLjA1LS41OC0xLjYtLjEzLS41NS0uMi0xLjExLS4yLTEuNjcgMC0uNjcuMTEtMS4zMS4zMy0xLjkyLjIyLS42Mi41My0xLjE5LjkyLTEuNzIuNC0uNTMuODgtMSAxLjQzLTEuNDMuNTYtLjQzIDEuMTgtLjc5IDEuODUtMS4wOC4yMy0uMTEuNS0uMi44LS4yOS4zLS4wOS41OS0uMTUuODgtLjIuMjktLjA1LjU2LS4wNy44Mi0uMDcuMzEgMCAuNTkuMDQuODQuMTIuMjUuMDguNDcuMTkuNjYuMzMuMi4xNC4zNi4zLjQ4LjQ5LjEzLjE5LjIxLjM5LjI1LjYxLjA1LjIyLjA2LjQ1LjAzLjY5LS4wMy4yNS0uMS40OS0uMjEuNzQtLjEyLjI1LS4yOC40OS0uNDguNzItLjIxLjIzLS40Ni40NS0uNzYuNjQtLjMxLjE5LS42Ni4zNS0xLjA2LjQ4LS40LjEzLS44NS4yMi0xLjM2LjI1LS4yOS4wMi0uNjEuMDMtLjk0LjAyLS4zMy0uMDEtLjY1LS4wMy0uOTYtLjA2LjEuNDMuMjguODMuNTQgMS4xOC4yNi4zNS41OC42NS45NS45LjM3LjI1Ljc5LjQ0IDEuMjQuNTcuNDUuMTMuOTMuMiAxLjQyLjIuNTUgMCAxLjExLS4wOSAxLjY2LS4yNy41NS0uMTcgMS4wNy0uNDEgMS41Ni0uNzIuNDktLjMxLjkzLS42NyAxLjMxLTEuMDguMzktLjQxLjctLjg2Ljk0LTEuMzQuMDgtLjE2LjE4LS4yOC4zLS4zNi4xMi0uMDguMjUtLjEyLjM5LS4xMnpNMTIgMkM2LjQ4IDIgMiA2LjQ4IDIgMTJjMCAzLjcgMi4wMSA2LjkyIDUgOC42NS0uNDUtMS4yMS0uNjctMi41NS0uNTgtMy45NS4xOC0yLjg1IDEuNy01LjQxIDQuMTMtNi45MiAxLjY0LTEuMDIgMy41Ny0xLjQ5IDUuNTEtMS4yOSAxLjI4LjEzIDIuNTIuNjYgMy40MyAxLjU4Ljc4Ljc5IDEuMjUgMS44NSAxLjI4IDIuOTYuMDIuOTgtLjMyIDEuOTQtLjk0IDIuNy41Ni0uOS44OC0xLjk1Ljg4LTMuMDggMC0zLjMxLTIuNjktNi02LTYtMi40NiAwLTQuNTcgMS40OC01LjUgMy42Ljc1LTIuNjQgMy4xOC00LjU3IDYuMDYtNC41NyAzLjQ4IDAgNi4zIDIuODIgNi4zIDYuMyAwIC41NC0uMDcgMS4wNy0uMiAxLjU3LjQyLS45NC42My0xLjk2LjYzLTMuMDJDMjIgNi40OCAxNy41MiAyIDEyIDJ6Ii8%2BPC9zdmc%2B)](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=en) [![Chrome Web Store — dsh-computer-use-win Browser Connector](https://img.shields.io/badge/Chrome_Web_Store-Browser_Connector-1A73E8?style=for-the-badge&logo=googlechrome&logoColor=white)](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=en)

**Language / 语言:** [English](#english) · [简体中文](#简体中文) · [Releases](https://github.com/Yu-tao-Li/dsh-computer-use-win/releases) · [npm](https://www.npmjs.com/package/dsh-computer-use-win) · [Issues](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues)

---

## English

This plugin lets [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) read and operate real Windows apps and web pages. **Web tasks run in your connected Edge or Chrome browser first (keeping your sign-ins) and fall back automatically to a separate DSH browser when disconnected — without moving your pointer or stealing focus during normal in-page actions. Desktop tasks default to Low disruption in the background.**

**Your browser first · Low-disruption background & VM isolation · Live task list & progress overlay · Saved workflows & learning · Press Esc to stop during input takeover**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/how-it-works-en-dark.png">
  <img alt="How it works. Step 1: right-click the tray icon, open DSH Terminal, run the install command, then quit and reopen DSH Desktop; installing the companion Edge or Chrome browser extension is recommended, falling back to the dedicated DSH browser when no local browser is connected. Step 2: ask in a conversation, watch the live task list, and expand Steps and screenshots in the turn summary afterwards. Step 3: web pages run in your connected browser first or fall back to the blue-framed DSH browser without hijacking your mouse; desktop apps run in the background where possible and show glowing edges, a theme-aware banner and the DSH pointer when input is needed, with Esc stopping the turn immediately; the progress overlay shows live progress while letting clicks pass through. Below is the Look, Locate, Act, Confirm loop." src="assets/diagrams/how-it-works-en-light.png">
</picture>

**Contents:** [1 Quick start](#1-quick-start) · [2 Interface tour](#2-interface-tour) · [3 Capabilities](#3-capabilities) · [4 How it works](#4-how-it-works) · [5 Key settings](#5-key-settings) · [6 Common workflows](#6-common-workflows) · [7 Tools & browser](#7-tools-and-browser-lane) · [8 FAQ & privacy](#8-faq-and-privacy) · [9 Docs & development](#9-docs-and-development) · [简体中文](#简体中文)

### 1. Quick start

#### 1.1 Install

Requires a Windows PC with DSH Desktop installed (uses built-in Windows PowerShell 5.1, no extra desktop runtime needed).

1. Right-click the DSH icon in the system tray → **Open DSH Terminal**, and run:

   ```powershell
   dsh plugin --profile desktop add dsh-computer-use-win
   ```

2. Right-click the tray icon again, choose **Quit**, and reopen DSH Desktop (closing the window alone does not load the plugin).
3. **Install the companion browser extension (recommended):** Add **dsh-computer-use-win Browser Connector** from [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=en) or the [Chrome Web Store](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=en), and keep **Let DSH control this browser** on so web tasks use your signed-in browser first. When no local browser is connected, DSH automatically uses its separate browser out of the box.

#### 1.2 Upgrade

- **One-click updates in Settings:** Open **Settings → Computer Use** and click **Check for updates / Update** to install straight from npm (auto-falling back to mirrors, skipping the plugin market for release-day updates), then click **Restart now**.
- **Auto-update:** Enable **Auto-update** in the **Updates** card to install new releases quietly at startup for the next restart (command-line `dsh web` has no package manager and updates via terminal).
- **Terminal upgrade:** Rerun the `add` command from 1.1 and restart DSH Desktop from the tray. See [Plugin data folder](docs/computer-use-settings.md#plugin-data-folder) to move data across drives.

#### 1.3 Other ways to install

<details>
<summary>DSH Web, GitHub, standalone MCP clients</summary>

```powershell
# DSH Web (requires local Node.js 22+; restart dsh web afterwards)
dsh plugin --profile web add dsh-computer-use-win

# Install directly from GitHub
dsh plugin --profile desktop add github:Yu-tao-Li/dsh-computer-use-win
```

Standalone MCP client config (requires Node.js 22+; set `WCU_TOOL_MODE=lite|lazy` or `WCU_ENABLED_TOOLS` to narrow tools — see [tool loading](docs/tool-context.md)):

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

</details>

### 2. Interface tour

`0.6.8` settings captures and real task examples. Click any image for full size.

#### 2.1 Web and browser

Under **Web and browser**, **Your browser** (recommended) sits on top. Once connected via the [Edge](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=en) or [Chrome](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=en) extension, web tasks use your browser and sign-ins first; when disconnected, DSH falls back to the separate **DSH browser** below.

![Web and browser settings with Your browser recommended on top and DSH browser below](assets/desktop-settings-browser-hd-en.png)

The dedicated Chromium DSH browser (Chrome / Edge) uses an isolated profile with a blue frame when visible:

![Blue-framed dedicated DSH browser completing a travel expense form](assets/desktop-browser-use-hd-en.png)

#### 2.2 Task list and turn summary

While running, DSH shows a live task list at the bottom of the chat (**Plan** by default, or switch to **Auto**):

![Live task list in an English DSH conversation](assets/desktop-task-list-en.png)

When the turn ends, it collapses into a step summary with **Steps and screenshots** to inspect details and open local captures:

![Real English DSH conversation showing browser steps and Steps and screenshots](assets/desktop-search-steps-hd-en.png)

#### 2.3 Reasoning and progress overlay

A translucent corner overlay streams live steps and reasoning and lingers 20 seconds when finished. It stays locked and click-through by default; rest your pointer on the top-right padlock to move or resize it (shows source output at zero extra token cost, or switch to AI summary).

![English progress overlay frames during and after a browser task](assets/desktop-progress-overlay-hd-en.png)

#### 2.4 Settings overview

Open **Computer Use** (mouse icon on the left). Settings follow six clean cards — **Main switches → Work mode → Web and browser → Takeover cues and stopping → Updates → Advanced** — applying changes immediately with concise `ⓘ` help:

![Computer Use 0.6.8 settings overview in English](assets/desktop-settings-overview-hd-en.png)

#### 2.5 More screenshots

<details>
<summary>Custom tool list, takeover cues and stopping</summary>

**Custom tools:** Choose **Custom** under **Work mode → Tool loading** to toggle tools individually or by group.

![English custom tool list](assets/desktop-settings-tools-custom-hd-en.png)

**Takeover cues and stopping:** Theme-aware status banner with **Preview**, **Adjust overlay**, custom extra stop shortcuts, and Foreground DSH auto-shrinking.

![English takeover cues and stopping controls](assets/desktop-settings-controls-hd-en.png)

</details>

### 3. Capabilities

| Goal | How the plugin handles it |
|---|---|
| Read UI controls & text | Inspects Windows UI Automation (UIA) trees, falls back to built-in Windows OCR when a tree is sparse, unmatched, and fallback is allowed, plus optional local **OmniParser icon detection** |
| Low-disruption desktop control | Operates UIA controls in the background and runs supported launched apps on a hidden desktop, borrowing mouse/keyboard only briefly and restoring focus and clipboard |
| Batched actions | `batch` runs 1–20 planned steps with full hit-test and safety guards, halting early on errors, navigations, or dialogs |
| Signed-in & isolated web control | Uses your signed-in Edge / Chrome first via **Browser Connector**, or falls back to the separate DSH browser; Chromium supports cross-origin & nested iframes and background tabs |
| Virtual machine isolation | Connects on demand on the first desktop call: Hyper-V and disposable Windows Sandbox (WSB) start on demand, while VirtualBox 7.2+ and Remote WinRM connect to an already-running Windows target |
| Saved workflows & learning | **Workflows** saves verified steps to local Markdown for named replay; **Learning** retains short per-app/site notes across future turns |
| Full visibility & instant stop | Live task list, step summary with local screenshots, click-through progress overlay, and Esc stop during mouse/keyboard takeover (use DSH’s stop button for web or background steps) |

### 4. How it works

#### 4.1 Look → Locate → Act → Confirm

Each step runs a four-stage loop (shown at the bottom of the opening diagram): **Look** (windows, tabs, UIA tree, page outline, or OCR) → **Locate** (button, input, or web element) → **Act** (background control or browser lane first, borrowing input only when needed) → **Confirm** (wait for expected state and verify).

Input calls typically return `verification: "sent"`; pairing with `wait_for` returns `verification: "observed"` once the expected state appears. Telling DSH what to verify ensures it checks the real outcome.

#### 4.2 Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/architecture-en-dark.png">
  <img alt="Architecture diagram. You ask for tasks, adjust settings in DSH Desktop or Web, and press Esc to stop during mouse or keyboard takeover. Inside DSH are Chat and model, plugin adapter mcp/dsh-plugin.mjs, Settings and UI mcp/client.js, and the official MCP bridge. The bridge connects over stdio to MCP server mcp/server.mjs (All 26, Lite 12, Lazy 1, Custom presets; manages workflows and learning notes in the plugin data folder). Web calls route to mcp/browser.mjs (Chromium handles cross-origin and nested iframes) across Your Chrome/Edge (Extension + Native Messaging, Remote debugging fallback), Dedicated DSH Chrome/Edge (CDP named pipe), and experimental Firefox family (WebDriver BiDi). Desktop calls route to the on-demand, idle-reclaimed backend scripts/windows-uia.ps1 (UIA, mouse/keys, windows, capture, OCR, optional OmniParser) across Low disruption, Foreground, and Virtual machine modes. Independent helper scripts/windows-takeover.ps1 renders the banner, DSH pointer, and progress overlay, and watches Esc directly." src="assets/diagrams/architecture-en-light.png">
</picture>

- **Plugin adapter** (`mcp/dsh-plugin.mjs`): syncs global and per-chat switches, ensures one chat drives the desktop at a time, and streams progress to the overlay.
- **Settings & UI** (`mcp/client.js`): renders Settings, the live task list, turn summaries, and screenshot links.
- **MCP server** (`mcp/server.mjs`): serves your tool preset, checks arguments and approvals, loads browser/vision on demand, and manages local workflows and learning notes.
- **Browser lane** (`mcp/browser.mjs`): drives pages via Extension Native Messaging, CDP named pipes, or WebDriver BiDi with no mouse hijack or focus steal during normal in-page actions.
- **Desktop backend** (`scripts/windows-uia.ps1` and helpers): runs UIA, input, windows, capture, OCR, and optional icon detection sequentially; idle PowerShell workers exit after 10 minutes.
- **Takeover helper** (`scripts/windows-takeover.ps1`): independent process drawing cues and the progress overlay while watching Esc directly, even when the backend is busy.

See [architecture notes](docs/wiki/architecture.md) for details.

### 5. Key settings

Changes in **Settings → Computer Use** apply immediately, with **Restore defaults** at the bottom right. Full reference in [settings and stopping](docs/computer-use-settings.md).

#### 5.1 Settings at a glance

| Card | Key options (default) | What it does |
|---|---|---|
| **Main switches** | Desktop control (On) · Browser Use (On) · Chat switch (Hidden) · Prefer web controls (On) | Toggle desktop or web independently; enabling **Chat switch** adds a per-chat switch and `/wincu` command |
| **Work mode** | Desktop (Low disruption) · Tool loading (All 26) | **Low disruption** (background + hidden desktop for supported apps), **Foreground**, or **Virtual machine** (Hyper-V / WSB start on demand; VirtualBox 7.2+ / WinRM connect to running targets, with **Recommended: let DSH do it** setup prompts). Tool presets: All / Lite 12 / Lazy 1 / Custom |
| **Web and browser** | Browser extension (On, recommended) · Remote debugging (Off) · Show window (On) · Keep sign-ins (Off) | Connect [Edge](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=en) / [Chrome](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=en) extension to use your browser first; fallback local files and remote debugging live under **Can’t install the extension? See alternatives**. Dedicated browser supports Chrome / Edge / Firefox family (experimental, headless) or Custom portable paths, plus optional persistent logins |
| **Takeover cues and stopping** | Edges & banner / Highlight pointer / Shrink DSH / Progress overlay (All on) · Task list (Plan) | Includes **Preview**, 60-second **Adjust overlay**, extra stop keys, Source vs. AI summary, and **Visible in remote sessions and recordings** (On) |
| **Updates** | Auto-check (On) · Auto-update (Off) | Checks npm at startup; Auto-update installs quietly on startup for the next restart |
| **Advanced** | Local icon detection (Off, experimental) · Workflows · Learning (If asked, weekly review) | Set up local OmniParser (Python 3.11, ~1.4 GB weights, SHA-256 verified), copy workflow prompts, and view or delete local learning notes |

#### 5.2 Stopping and two-layer confirmations

- **Stop anytime:** Press `Esc` (or your extra stop key) during mouse/keyboard takeover to halt the active desktop turn immediately without retrying while preserving queued chat messages (works even with cues off). Use DSH’s stop button for web, read-only, or background steps.
- **Foreground & single-chat safety:** Only one chat operates the desktop at a time. Coordinate clicks verify the point is uncovered first, and Low disruption mode typically restores your pointer and foreground window after borrowing input; pasted text skips Windows Clipboard History (Win+V), and screenshots return local PNG paths to keep context lean.
- **Two confirmation layers:**
  1. **DSH host approvals** (single-use per call/args; DSH cannot click Allow in its own window): launching apps with arguments or shortcuts, opening local files in pages, non-extension file uploads, remote-debugging connections, and first-time remote-debugging access to existing tabs. DSH’s **Full access** preset skips this host layer; standalone MCP servers refuse these gated calls by default (see [Safety](docs/wiki/safety.md)).
  2. **Browser-side confirmations** (always enforced, even under Full access): per-tab, same-origin consent in the extension popup, user-selected browser file pickers for extension uploads, and the browser’s own remote-debugging Allow prompt.

### 6. Common workflows

#### 6.1 Example prompts

> Open a browser, search for “Windows UI Automation”, confirm that results appeared, and summarize the key points.

> Type “Meeting notes” into Notepad, then read the text back to confirm it was entered.

> Calculate 25 × 4 in the open Calculator window and read the result.

#### 6.2 Saved workflows and learning

- **Saved workflows:** After a successful flow in one window, tell DSH: “Save the steps I just used to fill in City, press Save and check for ‘Settings saved’ as a workflow named ‘Save settings’.” Later, say “Run the ‘Save settings’ workflow with Harbin as the city” to replay by semantic controls — stopping safely if selectors turn ambiguous, the UI changes, or the expected success text was already present beforehand.
- **Learning:** Defaults to **If asked** — say “learn this” after a good run to save short per-app or per-domain notes (up to 3 retrieved on future first inspections; 3 consecutive failures disable a note). **Auto** mode logs sanitized control trajectories locally (never typed text, passwords, page bodies, or screenshots) and reviews them periodically. Notes live under `experience/` in your plugin data folder (see [Plugin data folder](docs/computer-use-settings.md#plugin-data-folder)).

### 7. Tools and browser lane

#### 7.1 Tools and loading presets

**25 action tools + 1 management entry (`tools`)** — full names `windows_computer_use_<name>` (prefixed `mcp__wincu__` in DSH):

| Group | Tools |
|---|---|
| Connection & windows | `health` · `list_windows` · `launch_app` · `activate_window` · `move_window` · `close_window` |
| Controls & vision | `snapshot` · `accessibility_tree` · `find` · `element_info` · `screenshot` · `ocr` |
| Mouse & input | `click` · `double_click` · `move` · `drag` · `scroll` · `type_text` · `keypress` · `focus` · `invoke` · `set_value` |
| Wait, batch & manage | `wait_for` · `wait` · `batch` · `tools` |

Loads **All (26)** by default, with **Lite (12 common tools)**, **Lazy (starts with `tools` only and applies a 64 KiB observation budget)**, and **Custom**. For full schemas, delta reads, and app differences, see [Tool parameters](docs/wiki/mcp-tools.md), [Tool loading](docs/tool-context.md), and [How apps differ](docs/wiki/app-technology-matrix.md).

#### 7.2 Browser lane

Browser Use adds no extra tool names — pass a tab ID from `list_windows` (`browserLane`) as `browserTab`, then read the page (such as with `snapshot`) to get element IDs for the same tools (`new-tab` follows the default order below; `dsh:new-tab` explicitly targets the dedicated DSH browser). **Default routing order:** your connected browser comes first (extension before remote debugging), falling back to the dedicated DSH browser when disconnected.

- **Your browser (recommended):** Install **dsh-computer-use-win Browser Connector** from [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=en) or the [Chrome Web Store](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=en) for automatic reconnects without repeated Allow prompts. Task tabs group into a blue **DSH** tab group, existing tabs ask per-origin consent in the popup, and the menu supports preview-and-share search across bookmarks, history, and downloads plus download status updates. If stores are blocked, expand **Can’t install the extension? See alternatives** in Settings for local extension files or **Remote debugging**.
- **Dedicated DSH browser (isolated):** Starts with a fresh temporary Chromium profile by default (blue frame when visible, idle auto-close, wiped on exit). Enable **Keep sign-ins** to persist profiles under `agent-browser/` in your plugin data folder (you enter passwords yourself). Also supports **Firefox family (experimental, WebDriver BiDi)** and custom portable paths — see [Firefox guide](docs/browser-bidi.md) and [browser setup (zh)](docs/browser-setup.md).

### 8. FAQ and privacy

#### 8.1 Quick troubleshooting

- **Plugin or update not showing up?** Closing the DSH window leaves it running in the tray — right-click the tray icon, choose **Quit**, and reopen DSH Desktop. Confirm installation targeted the active profile (`desktop` for DSH Desktop).
- **Clicks or typing had no effect?** Covered click points are rejected for safety, and elevated targets (such as UAC dialogs) are blocked by Windows integrity isolation. Some Chromium, Electron, and WinUI windows ignore background messages — prefer UIA actions or foreground mode.
- **PowerShell 7 or WSL support?** Windows only; DSH inside WSL (`dsh web`) drives the Windows desktop via WSL interop (`powershell.exe`). Defaults to PowerShell 5.1 (live-tested WinRT OCR); PowerShell 7 OCR is protocol-tested only.
- **Reporting a problem:** Click **Report a problem** at the top right of Settings to save a sanitized diagnostic TXT (input lengths only) to Downloads and open GitHub’s new-issue page, then drag the TXT into the issue after review.

#### 8.2 Data and privacy

- **Runs in your chosen Windows environment:** UI reading, OCR, icon detection, screenshots, and input execute on your selected Windows desktop (this PC or your configured VM / remote Windows) and return results to host DSH; whether they reach a remote model depends on your DSH setup.
- **Browser access boundaries:** Existing personal tabs require per-tab, same-origin consent in the extension and can pause anytime. The default DSH browser has zero logins; signed-in sites are accessed only via the extension, Remote debugging, or dedicated **Keep sign-ins**. Page outlines include prompt-injection reminders.
- **Local storage & update checks:** Learning data lives in `experience/` inside your plugin data folder (no typed text, passwords, page bodies, or screenshots), and Auto review sends sanitized records and existing notes to the current chat’s model. Update checks send only the package name to npm, and diagnostic TXT files stay local unless you upload them.

### 9. Docs and development

- **Documentation:** [Settings & stopping](docs/computer-use-settings.md) · [Tool parameters](docs/wiki/mcp-tools.md) · [Tool loading](docs/tool-context.md) · [Architecture](docs/wiki/architecture.md) · [Safety](docs/wiki/safety.md) · [Browser setup (zh)](docs/browser-setup.md) · [Changelog](CHANGELOG.md)
- **Local checks:** Zero third-party runtime dependencies for standalone MCP. Run `npm ci` and `npm test` for **122 isolated regression suites** (no real mouse/keyboard input, never touches your DSH profile). After editing `assets/diagrams/*.html`, run `node assets/diagrams/render.mjs` to regenerate all 8 light/dark Chinese and English PNGs with built-in layout checks.

MIT License. Derived from [cgissing/windows-computer-use](https://github.com/cgissing/windows-computer-use); see [THIRD_PARTY.md](THIRD_PARTY.md).

[Plugin Market](https://awesome-dsh-plugin.com) · [Releases](https://github.com/Yu-tao-Li/dsh-computer-use-win/releases) · [Issues](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues) · [Back to top ↑](#english)

---

## 简体中文

**配套浏览器扩展（推荐）**：安装 **dsh-computer-use-win 浏览器连接扩展**，直接操作已登录的 Edge / Chrome，无需重复登录

[![Microsoft Edge 加载项商店 — 安装 dsh-computer-use-win 浏览器连接扩展](https://img.shields.io/badge/Edge_%E5%8A%A0%E8%BD%BD%E9%A1%B9%E5%95%86%E5%BA%97-%E5%AE%89%E8%A3%85%E6%B5%8F%E8%A7%88%E5%99%A8%E8%BF%9E%E6%8E%A5%E6%89%A9%E5%B1%95-0078D7?style=for-the-badge&logo=data:image/svg%2Bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0id2hpdGUiPjxwYXRoIGQ9Ik0yMS44NiAxNy44NmMuMDkgMCAuMTguMDQuMjUuMTIuMDcuMDkuMS4xNy4xLjI1IDAgLjExLS4wNC4yMi0uMTEuMzNsLS4zMi40Ni0uNDMuNTMtLjQ0LjUtLjM4LjQyLS4yMi4yM2MtLjM5LjM1LS44My43LTEuMzQgMS4wNC0uNTEuMzQtMS4wNC42NC0xLjYuOTEtLjU3LjI3LTEuMTUuNDgtMS43NC42NC0uNTkuMTYtMS4xNS4yNC0xLjY3LjI0LS42IDAtMS4xNi0uMDktMS42OS0uMjgtLjUzLS4xOS0xLjAzLS40NS0xLjQ4LS43OC0uNDUtLjMzLS44Ni0uNzItMS4yMi0xLjE3LS4zNS0uNDQtLjY2LS45Mi0uOTItMS40NC0uMjUtLjUxLS40NS0xLjA1LS41OC0xLjYtLjEzLS41NS0uMi0xLjExLS4yLTEuNjcgMC0uNjcuMTEtMS4zMS4zMy0xLjkyLjIyLS42Mi41My0xLjE5LjkyLTEuNzIuNC0uNTMuODgtMSAxLjQzLTEuNDMuNTYtLjQzIDEuMTgtLjc5IDEuODUtMS4wOC4yMy0uMTEuNS0uMi44LS4yOS4zLS4wOS41OS0uMTUuODgtLjIuMjktLjA1LjU2LS4wNy44Mi0uMDcuMzEgMCAuNTkuMDQuODQuMTIuMjUuMDguNDcuMTkuNjYuMzMuMi4xNC4zNi4zLjQ4LjQ5LjEzLjE5LjIxLjM5LjI1LjYxLjA1LjIyLjA2LjQ1LjAzLjY5LS4wMy4yNS0uMS40OS0uMjEuNzQtLjEyLjI1LS4yOC40OS0uNDguNzItLjIxLjIzLS40Ni40NS0uNzYuNjQtLjMxLjE5LS42Ni4zNS0xLjA2LjQ4LS40LjEzLS44NS4yMi0xLjM2LjI1LS4yOS4wMi0uNjEuMDMtLjk0LjAyLS4zMy0uMDEtLjY1LS4wMy0uOTYtLjA2LjEuNDMuMjguODMuNTQgMS4xOC4yNi4zNS41OC42NS45NS45LjM3LjI1Ljc5LjQ0IDEuMjQuNTcuNDUuMTMuOTMuMiAxLjQyLjIuNTUgMCAxLjExLS4wOSAxLjY2LS4yNy41NS0uMTcgMS4wNy0uNDEgMS41Ni0uNzIuNDktLjMxLjkzLS42NyAxLjMxLTEuMDguMzktLjQxLjctLjg2Ljk0LTEuMzQuMDgtLjE2LjE4LS4yOC4zLS4zNi4xMi0uMDguMjUtLjEyLjM5LS4xMnpNMTIgMkM2LjQ4IDIgMiA2LjQ4IDIgMTJjMCAzLjcgMi4wMSA2LjkyIDUgOC42NS0uNDUtMS4yMS0uNjctMi41NS0uNTgtMy45NS4xOC0yLjg1IDEuNy01LjQxIDQuMTMtNi45MiAxLjY0LTEuMDIgMy41Ny0xLjQ5IDUuNTEtMS4yOSAxLjI4LjEzIDIuNTIuNjYgMy40MyAxLjU4Ljc4Ljc5IDEuMjUgMS44NSAxLjI4IDIuOTYuMDIuOTgtLjMyIDEuOTQtLjk0IDIuNy41Ni0uOS44OC0xLjk1Ljg4LTMuMDggMC0zLjMxLTIuNjktNi02LTYtMi40NiAwLTQuNTcgMS40OC01LjUgMy42Ljc1LTIuNjQgMy4xOC00LjU3IDYuMDYtNC41NyAzLjQ4IDAgNi4zIDIuODIgNi4zIDYuMyAwIC41NC0uMDcgMS4wNy0uMiAxLjU3LjQyLS45NC42My0xLjk2LjYzLTMuMDJDMjIgNi40OCAxNy41MiAyIDEyIDJ6Ii8%2BPC9zdmc%2B)](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=zh-CN) [![Chrome 应用商店 — 安装 dsh-computer-use-win 浏览器连接扩展](https://img.shields.io/badge/Chrome_%E5%BA%94%E7%94%A8%E5%95%86%E5%BA%97-%E5%AE%89%E8%A3%85%E6%B5%8F%E8%A7%88%E5%99%A8%E8%BF%9E%E6%8E%A5%E6%89%A9%E5%B1%95-1A73E8?style=for-the-badge&logo=googlechrome&logoColor=white)](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=zh-CN)

这个插件让 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）看懂并操作真实的 Windows 程序与网页。**网页任务优先在你已连上的本地 Edge / Chrome 中完成并沿用登录，未连上时自动改用独立的 DSH 专用浏览器，普通页内操作不动鼠标、不抢前台。桌面任务默认少打扰、优先后台执行。**

**本地浏览器优先 · 少打扰后台与多款虚拟机隔离 · 实时任务清单与思考浮窗 · 固定工作流与自我学习 · 键鼠接管时按 Esc 急停**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/how-it-works-zh-dark.png">
  <img alt="使用流程图。第 1 步：右键托盘图标打开 DSH 终端运行安装命令，退出并重开 DSH Desktop。推荐安装 Edge 或 Chrome 配套浏览器扩展，没有已连上的本地浏览器时自动改用 DSH 专用浏览器。第 2 步：在对话里布置任务，实时查看任务清单，结束后查看步骤汇总和截图。第 3 步：网页优先在已连上的本地浏览器操作，未连上时改用蓝框 DSH 专用浏览器，不动鼠标不抢前台。桌面程序优先后台执行，需借用键鼠时边缘发亮并显示提示条与 DSH 光标，按 Esc 立即停止。思考与操作浮窗实时展示进度且鼠标穿透。下方展示了观察、定位、执行、确认四步循环。" src="assets/diagrams/how-it-works-zh-light.png">
</picture>

**目录**：[1 快速开始](#1-快速开始) · [2 界面预览](#2-界面预览) · [3 核心能力](#3-核心能力) · [4 工作原理](#4-工作原理) · [5 常用设置](#5-常用设置) · [6 典型用法](#6-典型用法) · [7 工具与浏览器](#7-工具与浏览器) · [8 常见问题与隐私](#8-常见问题与隐私) · [9 文档与开发](#9-文档与开发) · [English](#english)

### 1. 快速开始

#### 1.1 安装

需要已安装 DSH Desktop 的 Windows 电脑（直接使用系统自带的 PowerShell 5.1，无需另装运行环境）。

1. 右键任务栏托盘里的 DSH 图标 → **打开 DSH 终端**，运行：

   ```powershell
   dsh plugin --profile desktop add dsh-computer-use-win
   ```

2. 再次右键托盘图标选 **退出** 并重开 DSH Desktop（仅关窗口不会加载新插件）。
3. **安装配套浏览器扩展（推荐）**：从 [Edge 加载项商店](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=zh-CN) 或 [Chrome 应用商店](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=zh-CN) 安装 **dsh-computer-use-win 浏览器连接扩展**，开启扩展菜单的「允许 DSH 控制这个浏览器」即可让网页任务优先走你的本地浏览器。没有已连上的本地浏览器时，DSH 会自动使用独立专用浏览器，开箱即用。

#### 1.2 升级

- **设置页一键更新**：打开 **设置 → 电脑操控**，点右上角 **检查更新 / 更新** 即可直连 npm 安装（连不上官方源时自动切镜像，不经过插件市场，发布当天可更），装完可一键重启 DSH。
- **自动更新**：在设置页 **更新** 卡片可开启 **自动更新**，启动时发现新版静默装好，下次重启生效（命令行 `dsh web` 无包管理器，需用终端命令升级）。
- **终端升级**：也可在 DSH 终端重新运行 1.1 的 `add` 命令后从托盘退出重开。跨盘迁移插件数据见[插件数据目录](docs/computer-use-settings.md#插件数据目录)。

#### 1.3 其他安装方式

<details>
<summary>DSH Web、GitHub 源、独立 MCP 客户端</summary>

```powershell
# DSH Web（需本机 Node.js 22+，装完重启 dsh web）
dsh plugin --profile web add dsh-computer-use-win

# 直接从 GitHub 安装
dsh plugin --profile desktop add github:Yu-tao-Li/dsh-computer-use-win
```

独立 MCP 客户端配置（同样需 Node.js 22+，可用 `WCU_TOOL_MODE=lite|lazy` 或 `WCU_ENABLED_TOOLS` 控制工具集，详见[工具加载说明](docs/tool-context.md)）：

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

</details>

### 2. 界面预览

以下为 `0.6.8` 设置页和真实任务示例，点击可看原图。

#### 2.1 网页与浏览器

在 **网页与浏览器** 中，推荐的 **本地浏览器** 排在首位。装好 [Edge](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=zh-CN) / [Chrome](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=zh-CN) 扩展后默认优先使用你的浏览器并沿用登录，未连上时自动改用下方的 **DSH 专用浏览器**。

![网页与浏览器设置，本地浏览器推荐位在上，DSH 专用浏览器在下](assets/desktop-settings-browser-hd.png)

DSH 专用 Chromium 浏览器（Chrome / Edge）采用独立配置，显示窗口时以蓝色边框区分：

![蓝框 DSH 专用浏览器正在填写报销单](assets/desktop-browser-use-hd.png)

#### 2.2 任务清单与操作汇总

任务执行中，对话底部实时展示任务清单与当前步骤（默认「先列计划」，可切「自动分组」）：

![中文 DSH 对话中的实时任务清单](assets/desktop-task-list.png)

一轮结束后收起为操作汇总，展开即可核对每一步操作、点 **查看截图** 打开本地截屏，并查看最终结论：

![0.6.8 中文 DSH 对话中的电脑操控汇总、查看截图与最终回答](assets/desktop-search-steps-hd.png)

#### 2.3 思考与操作浮窗

角落里的半透明浮窗按步骤实时同步 DSH 的思考与进展，结束后保留 20 秒。浮窗默认锁定穿透鼠标，不会挡住点击，把光标停在右上角锁图标上即可临时解锁拖动或缩放（默认显示原文，不额外耗 token，也可切换为 AI 总结）。

![中文思考与操作浮窗的执行中与已完成双帧](assets/desktop-progress-overlay-hd.png)

#### 2.4 设置页总览

左侧打开带鼠标图标的 **电脑操控**，按 **总开关 → 工作方式 → 网页与浏览器 → 接管提示与停止 → 更新 → 高级** 六张卡片排布，改动即时生效，每项细节收在 `ⓘ` 里：

![0.6.8 中文电脑操控设置总览](assets/desktop-settings-overview-hd.png)

#### 2.5 更多截图

<details>
<summary>自定义工具清单、接管提示与停止设置</summary>

**自定义工具**：在「工作方式 → 工具加载」选「自定义」，支持按组或逐项勾选。

![中文自定义工具清单](assets/desktop-settings-tools-custom-hd.png)

**接管提示与停止**：提示条跟随 Windows 深浅色主题，支持预览、调整浮窗、自定义额外停止键及前台缩小 DSH 窗口。

![中文接管提示与停止设置](assets/desktop-settings-controls-hd.png)

</details>

### 3. 核心能力

| 场景 | 插件如何实现 |
|---|---|
| 识别桌面控件与文字 | 读取 Windows UI Automation（UIA）控件树，稀疏界面在无匹配且允许回退时自动改用内置 Windows OCR，还可按需开启本机 **OmniParser 图标识别** |
| 少打扰后台执行 | 优先在后台直接操作控件，适用程序放进隐藏桌面，仅在必需时短暂借用键鼠并自动归还前台与剪贴板 |
| 批量连贯操作 | `batch` 顺序执行 1–20 个规划动作，每步照常做安全与落点校验，遇错误、页面跳转或弹窗等即停 |
| 本地与隔离双路网页 | 通过 **浏览器扩展** 优先用你已登录的 Edge / Chrome，或回退独立 DSH 专用浏览器，Chromium 支持跨源与嵌套 iframe 及后台标签页 |
| 虚拟机环境隔离 | 首次桌面调用按需连接：Hyper-V 与一次性 Windows 沙盒（WSB）按需启动，VirtualBox 7.2+ 与远程 WinRM 连接已运行的 Windows 目标 |
| 固定工作流与自我学习 | **固定工作流**把跑通的步骤存成 Markdown 按名精准复跑，**自我学习**按程序/域名沉淀有效操作经验 |
| 全程可见与随时急停 | 实时任务清单、步骤汇总与截图回看、穿透鼠标的思考浮窗，键鼠接管时按 Esc 立即停止（网页与后台步骤用 DSH 停止按钮） |

### 4. 工作原理

#### 4.1 观察 → 定位 → 执行 → 确认

每一步按四阶段闭环推进（见开头流程图底部）：**观察**（窗口、标签页、控件树、网页大纲或 OCR）→ **定位**（按钮、输入框或网页元素）→ **执行**（后台控件/网页直操优先，必要时短借键鼠）→ **确认**（等预期变化并核对）。

输入类操作通常只返回「已发送」（`verification: "sent"`），搭配 `wait_for` 观测到预期变化时会返回「已确认」（`verification: "observed"`）。布置任务时写清要确认的结果，DSH 就会主动核验。

#### 4.2 整体架构

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/architecture-zh-dark.png">
  <img alt="整体架构图。你在 DSH Desktop 或 Web 中布置任务、调整设置，键鼠接管时可按 Esc 停止。DSH 内部包含对话与模型、插件适配器 mcp/dsh-plugin.mjs、设置页与界面 mcp/client.js 以及官方 MCP 桥。MCP 桥通过 stdio 连接 MCP 服务 mcp/server.mjs（提供 26/12/1/自定义工具方案，管理插件数据目录中的工作流与经验）。网页调用进入服务内的浏览器通道 mcp/browser.mjs（Chromium 支持跨源与嵌套 iframe），连接本地 Chrome/Edge（扩展加 Native Messaging，远程调试备用）、DSH 专用 Chrome/Edge（CDP 命名管道）和实验性 Firefox 系（WebDriver BiDi）。桌面调用进入按需启动、空闲自动回收的桌面执行后端 scripts/windows-uia.ps1（UIA、键鼠、窗口、截图、OCR 与可选 OmniParser），支持少打扰、前台与虚拟机隔离。独立进程接管助手 scripts/windows-takeover.ps1 负责提示条、DSH 光标、思考浮窗并直接监听键盘 Esc。" src="assets/diagrams/architecture-zh-light.png">
</picture>

- **插件适配器**（`mcp/dsh-plugin.mjs`）：同步全局与单对话设置，协调同一时间仅一段对话操作桌面，并向浮窗推送进度。
- **设置页与界面**（`mcp/client.js`）：提供设置页、对话任务清单、步骤汇总和本地截图打开入口。
- **MCP 服务**（`mcp/server.mjs`）：暴露所选工具方案，做参数与审批校验，按需加载浏览器和视觉模块，管理本地工作流与经验。
- **浏览器通道**（`mcp/browser.mjs`）：在服务内通过扩展 Native Messaging、CDP 命名管道或 WebDriver BiDi 读写网页，普通页内操作不动鼠标不抢前台。
- **桌面执行后端**（`scripts/windows-uia.ps1` 等）：单队列执行 UIA、键鼠、窗口、截图、OCR 与可选图标识别，PowerShell 工作进程空闲 10 分钟自动回收。
- **接管助手**（`scripts/windows-takeover.ps1`）：独立进程，绘制提示条与思考浮窗并直接监听 Esc，桌面后端正忙也能立刻中止。

更多细节见[架构说明](docs/wiki/architecture.md)。

### 5. 常用设置

在 **设置 → 电脑操控** 中修改即刻生效，右下角 **恢复默认设置** 在确认后可还原全部更改。完整项说明见[设置与停止文档](docs/computer-use-settings.md)。

#### 5.1 核心设置一览

| 卡片 | 核心选项（默认值） | 作用 |
|---|---|---|
| **总开关** | 桌面操控（开）· 浏览器操控（开）· 对话开关（不显示）· 优先用网页控件（开） | 可单独关闭桌面或浏览器能力，开启「对话开关」后可用输入框旁开关或 `/wincu` 按对话独立控制 |
| **工作方式** | 桌面操控（少打扰）· 工具加载（全部 26） | 桌面支持 **少打扰**（后台与适用程序隐藏桌面）、**前台操作**、**虚拟机**（Hyper-V / WSB 按需启动，VirtualBox 7.2+ / WinRM 连已运行目标，向导附「推荐给 DSH 做」）。工具加载支持全部 / 精简 12 / 懒启动 1 / 自定义 |
| **网页与浏览器** | 本地浏览器扩展（开，推荐）· 远程调试（关）· 专用浏览器窗口（开）· 保留网站登录（关） | 连上 [Edge](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=zh-CN) / [Chrome](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=zh-CN) 扩展优先走你的浏览器，远程调试藏在「装不了扩展？查看备用办法」。专用浏览器支持选 Chrome / Edge / Firefox 系（实验，默认无头）或自定义便携路径，并可按需保留登录 |
| **接管提示与停止** | 边缘与提示条 / 突出显示鼠标 / 缩小 DSH 窗口 / 思考浮窗（均开）· 任务清单（先列计划） | 支持 **预览** 与 60 秒 **调整浮窗**，可绑额外停止键、切原文 / AI 总结，默认开启「远程与录屏可见」 |
| **更新** | 自动检查（开）· 自动更新（关） | 启动直连 npm 检查，开启自动更新后启动查到新版静默安装、重启生效 |
| **高级** | 本机识别图标（关，实验）· 固定工作流 · 自我学习（说了才学，每周整理） | 按需配置本机 OmniParser（Python 3.11，约 1.4 GB 权重，SHA-256 校验），复制工作流示例，查看或删除本机学习经验 |

#### 5.2 急停与两层安全确认

- **随时急停**：键鼠接管期间按 `Esc`（或自定义停止键）立刻中止本轮桌面操作且不自动重试，排队消息保留，关掉提示条同样有效。纯网页、读取和后台控件操作用 DSH 停止按钮中止。
- **前台与单对话保护**：同一时间仅一段对话可操作桌面。按坐标点击前先检落点未被遮挡，少打扰模式下借用键鼠后通常会归还前台与光标，粘贴文本不进剪贴板历史（Win+V）。截图以本地 PNG 路径返回，不撑爆上下文。
- **两层权限确认**：
  1. **DSH 宿主审批**（单次绑定本次调用与参数，DSH 无法替你点同意）：带参或快捷方式启动程序、网页读本机文件、非扩展上传本机文件、远程调试连接与首次通过远程调试操作已打开的标签页。DSH「完全权限」方案免去此层，独立 MCP 服务默认拒绝此类敏感调用（见[安全说明](docs/wiki/safety.md)）。
  2. **浏览器侧确认**（不受「完全权限」豁免）：扩展操作已有标签页须在扩展弹窗按「标签页 + 同源」授权，扩展上传由你在浏览器文件选择器亲选文件，远程调试新连接须在浏览器点「允许」。

### 6. 典型用法

#### 6.1 示例提示词

> 打开浏览器，搜索「Windows UI Automation」，确认出现搜索结果，并总结核心要点。

> 在记事本中输入「会议纪要」，再读取文本确认写入成功。

> 在已打开的计算器中计算 25 × 4，并读取结果。

#### 6.2 固定工作流与自我学习

- **固定工作流**：在同一窗口跑通流程并看到成功提示后，对 DSH 说「把刚才填写城市、点击保存并检查‘设置已保存’的流程存成固定工作流‘保存设置’」。以后新对话直接说「运行固定工作流‘保存设置’，这次城市填哈尔滨」即可按控件语义重跑，遇页面变更、控件歧义或操作前已有成功提示时自动安全停步。
- **自我学习**：默认「说了才学」——任务做顺后说一句「学一下」，DSH 会按程序名或网站域名记下简短经验，下次新对话首查该程序/网站时自动带出最多 3 条，连续失败 3 次自动停用。切为「自动学习」后仅在本机记脱敏控件轨迹（无输入文字、密码、网页正文或截图）并定期整理。经验存于插件数据目录的 `experience/`（见[插件数据目录](docs/computer-use-settings.md#插件数据目录)）。

### 7. 工具与浏览器

#### 7.1 工具与加载方案

共 **25 个操作工具 + 1 个管理入口 `tools`**（完整名 `windows_computer_use_<短名>`，DSH 内通常加 `mcp__wincu__` 前缀）：

| 类别 | 工具 |
|---|---|
| 连接与窗口 | `health` · `list_windows` · `launch_app` · `activate_window` · `move_window` · `close_window` |
| 控件与识别 | `snapshot` · `accessibility_tree` · `find` · `element_info` · `screenshot` · `ocr` |
| 鼠标与输入 | `click` · `double_click` · `move` · `drag` · `scroll` · `type_text` · `keypress` · `focus` · `invoke` · `set_value` |
| 等待、批处理与管理 | `wait_for` · `wait` · `batch` · `tools` |

默认加载 **全部（26 个）**，也可切换 **精简（12 个常用工具）**、**懒启动（初始仅 `tools` 入口，按需加载并默认启用 64 KiB 观察预算）** 或 **自定义**。完整参数、增量树读取与不同应用差异见 [MCP 工具参数](docs/wiki/mcp-tools.md)、[工具加载说明](docs/tool-context.md) 和 [应用差异矩阵](docs/wiki/app-technology-matrix.md)。

#### 7.2 浏览器通道

浏览器操控不新增工具名：从 `list_windows` 的 `browserLane` 取得标签页 ID 并作为 `browserTab` 传入，用 `snapshot` 等读取该页后再按返回的元素 ID 操作（`new-tab` 按默认路由开页，`dsh:new-tab` 显式打开专用浏览器）。**默认路由顺序**：已连上的本地浏览器优先（扩展优先于远程调试），未连上时自动回退 DSH 专用浏览器。

- **本地浏览器（推荐）**：从 [Edge 加载项商店](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=zh-CN) 或 [Chrome 应用商店](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=zh-CN) 安装 **dsh-computer-use-win 浏览器连接扩展**（重启自动重连，无需反复点「允许」）。任务新开标签页自动归入蓝色「DSH」标签组，已有标签页在扩展弹窗核对来源后一键授权，还支持在扩展菜单预览并勾选分享书签、历史、下载与回报下载进度。无法访问商店时，可在设置页「装不了扩展？查看备用办法」加载本地扩展文件或开启 **远程调试连接** 兜底。
- **DSH 专用浏览器（独立隔离）**：默认每次临时空白配置（蓝框 Chromium 窗口，可关窗口纯后台运行），空闲自动关闭，退出清空。开启 **保留网站登录** 后把独立配置存在插件数据目录的 `agent-browser/` 下，由你自己输密码登录一次即可跨任务保持。也支持 **Firefox 系（实验，WebDriver BiDi）** 及自定义便携版路径，详见 [Firefox 说明](docs/browser-bidi.md) 与 [浏览器排错](docs/browser-setup.md)。

### 8. 常见问题与隐私

#### 8.1 常见排查

- **装好或升级后看不到新版？** 最常见原因是只关了窗口、DSH 仍在托盘运行旧版，请右键托盘选 **退出** 后重开，并确认安装到了当前 profile（桌面端为 `desktop`）。
- **点击或输入没反应？** 目标被遮挡会拒绝点击，管理员权限高于插件的窗口（如 UAC）会被系统隔离拒绝。部分 Chromium / Electron / WinUI 窗口不响应后台消息，优先用 UIA 控件或切前台操作。
- **支持 WSL 或 PowerShell 7 吗？** 仅支持 Windows，但在 WSL 里跑 `dsh web` 时可通过 WSL 互操作调用 Windows `powershell.exe` 操控桌面。默认使用 PowerShell 5.1（WinRT OCR 实测可用），PowerShell 7 的 OCR 暂仅覆盖协议测试。
- **遇到问题怎么反馈？** 点设置页右上角 **反馈问题**，自动把脱敏诊断 TXT 存进下载目录并打开 GitHub 新建 Issue 页面（输入文字只留长度），检查无敏感信息后拖入 Issue 即可。

#### 8.2 数据与隐私

- **在选定环境本地执行**：界面读取、OCR、图标识别、截图和输入均在你选定的 Windows 桌面（本机或你配置的虚拟机 / 远程 Windows）完成再返回主机 DSH，是否发往远程模型取决于你的 DSH 与模型设置。
- **浏览器授权边界**：扩展对已有标签页按「标签页 + 同一来源」授权并可随时暂停。DSH 专用浏览器默认无登录数据，仅使用本地扩展、开启远程调试或专用浏览器「保留网站登录」时才可访问已登录网站。页面大纲开头附带防提示词注入提醒。
- **本机存储与更新查询**：学习记录与经验存于插件数据目录 `experience/`（无输入正文、密码、网页正文或截图），自动整理时会把脱敏记录和已有经验交给当前对话模型。更新检查仅按插件包名向 npm 查询 `latest`，诊断 TXT 不会自动上传。

### 9. 文档与开发

- **详细文档**：[设置与停止](docs/computer-use-settings.md) · [工具参数](docs/wiki/mcp-tools.md) · [工具加载](docs/tool-context.md) · [架构说明](docs/wiki/architecture.md) · [安全说明](docs/wiki/safety.md) · [浏览器排错](docs/browser-setup.md) · [更新日志](CHANGELOG.md)
- **本地验证**：独立 MCP 服务零第三方运行依赖。运行 `npm ci` 与 `npm test` 执行 **122 套隔离回归测试**（不发真实键鼠输入，不改已装 DSH 配置）。修改 `assets/diagrams/*.html` 后运行 `node assets/diagrams/render.mjs` 即可用本机 Chrome / Edge 重导出 8 张中英浅深 PNG 并做防溢出自检。

MIT 许可，基于 [cgissing/windows-computer-use](https://github.com/cgissing/windows-computer-use) 衍生，版权与来源见 [THIRD_PARTY.md](THIRD_PARTY.md)。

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
