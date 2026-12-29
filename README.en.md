### <a name="en-top"></a>[简体中文](#zh-top) · English

<div align="center">
  <img src="assets/market/icon-180.png" alt="Computer Use Win logo" width="84" height="84">

  <h1>Computer Use Win</h1>

  <h3>AI gets to work. You keep going.</h3>

  <p>
    Smooth Windows desktop &amp; browser control — for <b>DeepSeek Harness</b>, Antigravity, OpenClaw, and more AI clients
  </p>

  <p>
    <a href="https://www.npmjs.com/package/dsh-computer-use-win"><img alt="npm" src="https://img.shields.io/npm/v/dsh-computer-use-win?label=npm&color=blue"></a>
    <a href="https://github.com/Yu-tao-Li/dsh-computer-use-win/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Yu-tao-Li/dsh-computer-use-win/actions/workflows/ci.yml/badge.svg?branch=main"></a>
    <img alt="Windows" src="https://img.shields.io/badge/platform-Windows-0078D6">
    <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-green"></a>
  </p>

  <p>
    <a href="#1-quick-start"><b>Quick Start</b></a> ·
    🌐 <a href="https://computeruse.win/"><b>computeruse.win</b></a> ·
    <a href="https://computeruse.win/integrations/">Integrations</a> ·
    <a href="https://github.com/Yu-tao-Li/dsh-computer-use-win/wiki#english">Wiki</a> ·
    <a href="https://github.com/Yu-tao-Li/dsh-computer-use-win/releases">Releases</a>
  </p>

  <p>
    🧩 <b>Browser Connector <code>0.2.1</code> (Recommended)</b>
  </p>

  <p>
    <a href="https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=en"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/store-edge-en-dark.png"><source media="(prefers-color-scheme: light)" srcset="assets/diagrams/store-edge-en-light.png"><img alt="Microsoft Edge Add-ons — Computer Use Win Browser Connector" src="assets/diagrams/store-edge-en-light.png" width="168" height="44"></picture></a>&nbsp;&nbsp;<a href="https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=en"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/store-chrome-en-dark.png"><source media="(prefers-color-scheme: light)" srcset="assets/diagrams/store-chrome-en-light.png"><img alt="Chrome Web Store — Computer Use Win Browser Connector" src="assets/diagrams/store-chrome-en-light.png" width="197" height="44"></picture></a>&nbsp;&nbsp;<a href="https://addons.mozilla.org/en-US/firefox/addon/computer-use-win/"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/store-firefox-en-dark.png"><source media="(prefers-color-scheme: light)" srcset="assets/diagrams/store-firefox-en-light.png"><img alt="Firefox Add-ons — Computer Use Win Browser Connector" src="assets/diagrams/store-firefox-en-light.png" width="179" height="44"></picture></a>
  </p>

  <table>
    <tr>
      <td align="center">A <a href="https://github.com/Yu-tao-Li/dsh-computer-use-win"><b>Star ⭐</b></a> keeps the updates coming — it means a lot! <a href="https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/new"><b>Open an issue</b></a>: <b>you make the wish, I’ll make it happen!</b></td>
    </tr>
  </table>
</div>

<details>
<summary><b>What’s new in <code>v0.7.3</code></b>: Desktop batch &amp; trusted build folders · HDR tone-mapped capture · tray/QQ/non-default Firefox fixes · extension <code>0.2.1</code> tab status (<a href="CHANGELOG.md">Changelog</a>)</summary>

- **Desktop batch & trusted build folders** ([#238](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/238), [#240](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/240), [#245](https://github.com/Yu-tao-Li/dsh-computer-use-win/pull/245)): `batch` now chains 1–20 steps inside one desktop window with scoped lookups and `expect` readbacks; non-elevated DSH users can authorize up to 8 dedicated output folders under **Settings → Computer Use → Advanced → Trusted build folders** for verified argument-free EXE launches in Full Access (revocable anytime, cleared on exit)
- **Per-monitor HDR tone-mapped screenshots** ([#235](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/235), [#237](https://github.com/Yu-tao-Li/dsh-computer-use-win/pull/237)): Separates true Windows HDR displays from Win11 ACM SDR and tone-maps FP16 DXGI captures to standard sRGB on confirmed HDR monitors (replacing only HDR regions on multi-monitor setups), with hardened privacy-curtain and topology checks
- **Tray icons, desktop QQ & non-default Firefox fixes** ([#241](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/241)–[#244](https://github.com/Yu-tao-Li/dsh-computer-use-win/pull/244), [#246](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/246), [#247](https://github.com/Yu-tao-Li/dsh-computer-use-win/pull/247)): Fixes false executable approvals on colon-titled Windows system tray icons, adds desktop QQ/QQNT alias recognition with per-turn taint isolation, detects official Firefox installed in non-default folders such as `D:\Firefox`, and adds DSH `0.3.0-rc.5` compatibility without interrupting in-flight MCP calls on cold-start browser switches ([#239](https://github.com/Yu-tao-Li/dsh-computer-use-win/pull/239))
- **Browser Connector `0.2.1` tab status & safer row-click tracking** ([#249](https://github.com/Yu-tao-Li/dsh-computer-use-win/pull/249)): Adds boolean cross-session tab status (`leasedElsewhere`, zero new permissions, no foreign session IDs), sanitizes lease errors to `TAB_LEASED_BY_OTHER_SESSION`, and supports legacy `0.2.0` extensions bidirectionally; Firefox Add-ons `0.2.1` is live, and Chrome and Edge users can continue using `0.2.0` while store updates roll out

</details>

---

## English

An open-source Windows desktop and browser MCP server for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) and **multiple Windows AI clients** (website: [computeruse.win](https://computeruse.win/)). **Web tasks run in your signed-in Edge, Chrome, or Firefox first, desktop tasks default to Low disruption in the background, and Computer Use Win supports cross-lane Desktop ↔ Browser workflows, human handoffs, and workflow replay.**

**Multiple AI clients · Browser Connector `0.2.1` · Desktop ↔ Browser synergy · Human handoffs · Tiered safety approvals**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/how-it-works-en-dark.png">
  <img alt="How it works. Step 1: right-click the tray icon, open DSH Terminal, run the install command, then quit and reopen DSH Desktop; installing the companion Edge or Chrome browser extension is recommended, falling back to the dedicated DSH browser when no local browser is connected. Step 2: ask in a conversation, watch the live task list, and expand Steps and screenshots in the turn summary afterwards. Step 3: web pages run in your connected browser first or fall back to the blue-framed DSH browser without hijacking your mouse; desktop apps run in the background where possible and show glowing edges, a theme-aware banner and the DSH pointer when input is needed, with Esc stopping the turn immediately; the progress overlay shows live progress while letting clicks pass through. Below is the Look, Locate, Act, Confirm loop." src="assets/diagrams/how-it-works-en-light.png">
</picture>

**Contents:** [1 Quick start](#1-quick-start) ([Other AI Harnesses](#13-using-with-other-ai-harnesses)) · [2 Interface tour](#2-interface-tour) · [3 Capabilities](#3-capabilities-at-a-glance) · [4 How it works](#4-how-it-works) · [5 Key settings](#5-key-settings) · [6 Common workflows](#6-common-workflows) · [7 Tools & browser](#7-tools-and-browser-lane) · [8 FAQ & privacy](#8-faq-and-privacy) · [9 Docs & development](#9-docs-and-development) · [简体中文](#zh-top)

### 1. Quick start

> Illustrated guides and the interactive config generator are also on the website: [Quick Start](https://computeruse.win/start/) · [Integrations](https://computeruse.win/integrations/).

#### 1.1 DSH Desktop first-time install

Requires a Windows PC with DSH Desktop installed (uses built-in Windows PowerShell 5.1; no extra desktop runtime needed).

1. Right-click the tray DSH icon → **Open DSH Terminal**, and run:

   ```powershell
   dsh plugin --profile desktop add dsh-computer-use-win
   ```

2. Right-click the tray icon → **Quit**, then reopen DSH Desktop (closing the window alone does not load the plugin).
3. **Install Browser Connector `0.2.1` (recommended):** Add **Computer Use Win Browser Connector** from [Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=en), the [Chrome Web Store](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=en), or [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/computer-use-win/) (Firefox 142+, `0.2.1` live). When no local browser is connected, it falls back automatically to the **Dedicated DSH browser**.
4. **Check Service status:** Open **Settings → Computer Use** and check the top **Service status** bar (click **Show details** for the 4-layer Connection diagnostics, or run `/wincu doctor` in chat).

> **DSH `0.3.0-rc.3+` (tested through `0.3.0-rc.5`) engine choice (choose one per chat):** DSH `0.3.0-rc.3` enables its built-in Computer Use by default. In each chat, **CUWin Plugin** and **DSH Official** are **mutually exclusive (choose one)** and do not run simultaneously. The composer button beside the message box switches between **CUWin Plugin** (with separate Desktop / Browser toggles) and **DSH Official**, can be hidden via **Hide composer button…** (restorable under **Settings → Computer Use → Main switches → Show control button in chat**), and **New chat** defaults to **Last used**. The inactive engine's tools and prompts are hidden automatically without modifying official settings.

#### 1.2 Upgrade

- **Update in Settings:** Go to **Settings → Computer Use** and click **Update** in the title bar. When installation finishes, choose **Restart now** or **Later**. You can enable **Auto-update** during installation or at any time in the **Updates** card.
- **Terminal upgrade:** Rerun the `add` command from 1.1 and restart DSH from the tray. See [Plugin data folder](docs/computer-use-settings.md#plugin-data-folder) to relocate data.

#### 1.3 Using with Other AI Harnesses

Outside DSH, this package runs as a standard local `stdio` MCP server (`wcu-mcp`) for any MCP-compatible Windows AI client (Node.js 22+). Use the web config picker at [**computeruse.win/integrations ↗**](https://computeruse.win/integrations/), or run the bundled opt-in `wcu-install` CLI (shipped inside the same package but **never loaded, run, or probing other clients by default**; a copyable DSH setup prompt and manual commands are also available under DSH **Settings → Computer Use → Configure other AI clients**):

- **Standalone features:** To use your local Edge, Chrome, or Firefox, install Browser Connector `0.2.0+` (`0.2.1` recommended) and let the DSH plugin register its native host for your Windows account. `wcu-install` configures the client only. Once connected, the extension shows the client name. Standalone mode includes a local Web Settings UI (`wcu-settings web`, with built-in **Environment check**), overlays labeled with the active client name, and per-instance stopping (`#179`).
- **Antigravity plugin:** Run `wcu-install plugin antigravity --prefer-external-browser on` to install the native plugin and prioritize your signed-in external browser.

```powershell
# 1. Install the single npm package globally (provides wcu-mcp, wcu-settings, and wcu-install)
npm install -g dsh-computer-use-win

# 2. Detect local clients, preview changes, and configure (isolated per WCU_HARNESS_ID)
wcu-install detect
wcu-install install cursor --dry-run --json
wcu-install install cursor
wcu-install doctor

# 3. Open Web Settings / enable Antigravity external-browser priority / upgrade in place
wcu-settings web --harness cursor
wcu-install plugin antigravity --prefer-external-browser on
npm install -g dsh-computer-use-win@latest
```

<details>
<summary>Expand: supported clients, DSH Web / GitHub install & DSH 0.3.0 mutual exclusion</summary>

Full guide & setup prompts in [docs/multi-harness.md](docs/multi-harness.md#english).

| Mode | Supported clients | Notes |
|---|---|---|
| **Auto-merge JSON (7)** | `cursor` · `gemini-cli` · `vscode` · `windsurf` · `cline` · `claude-code` · `claude-desktop` | Cross-process lock, UTF-8 & lossless number checks, private backups, and manifest-tracked uninstall; falls back to a snippet on comments or edge cases |
| **Snippet-only `snippet_only` (15)** | `antigravity` · `openclaw` · `workbuddy` · `opencode` · `hermes` · `trae` · `qoder` · `zcode` · `kimi-code` · `autoclaw` · `lobsterai` · `kilocode` · `goose` · `copilot` · `codex` (also `--use-cli`) | Emits copy-paste snippets for TOML / YAML / JSONC or multi-variant clients instead of rewriting config files |
| **Other local `stdio` clients** | **QwenWork** · **Doubao Work** & any client supporting custom local `stdio` MCP | Point to `node.exe` + global `mcp/server.mjs` with `WCU_HARNESS_ID`; remote SSE-only clients (e.g. Baidu DuMate) are not directly supported since no unauthenticated local HTTP/SSE port is exposed |

```powershell
# DSH Web (Node.js 22+) & direct GitHub install
dsh plugin --profile web add dsh-computer-use-win
dsh plugin --profile desktop add github:Yu-tao-Li/dsh-computer-use-win

# Standalone CLI settings, resume a stopped instance (#179) & check updates
wcu-settings get --harness cursor
wcu-settings resume --harness cursor --pid <PID>
wcu-settings check-update
```

- **Standalone stop & resume ([#179](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/179)):** The overlay displays only allowlisted action names and active call counts. **Stop this instance** / `Pause` stops only that instance (physical `Esc` remains global). Resume via `wcu-settings resume --harness <id> --pid <PID>` or restart the instance.
- **Mutually exclusive with DSH `0.3.0-rc.3+` / `0.3.0-rc.5` built-in Computer Use ([#168](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/168), [#190](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/190), [#229](https://github.com/Yu-tao-Li/dsh-computer-use-win/pull/229), [#233](https://github.com/Yu-tao-Li/dsh-computer-use-win/pull/233), [#239](https://github.com/Yu-tao-Li/dsh-computer-use-win/pull/239)):** Each chat uses **one engine only**—either **CUWin Plugin** or **DSH Official** (never both active together). The neutral composer menu button can be hidden across chats (**Hide composer button…**, restorable under **Settings → Computer Use → Main switches → Show control button in chat**), and **New chat** defaults to **Last used**. Selecting **CUWin Plugin** hides official `cua_run_code`/`cua` tools and the ~16.5 KB official prompt; switching to **DSH Official** pauses and hides all CUWin tools, prompts, and recall while remembering your CUWin desktop/browser combination across reloads (never escalating disabled controls or silently falling back to CUWin when Official is off). `tools.guard` and an in-flight engine lock (`WCU_ENGINE_BUSY`) prevent cross-engine races without modifying official config.

</details>

### 2. Interface tour

Click any image for full size (base captures from `0.6.8`; recent updates streamline the top of Settings with a borderless collapsible Star / Issue promo line, clean title row with one-click **Update** and completion restart dialog, and persistent **Service status** bar with 4-layer **Connection diagnostics**, provide the hideable per-chat **CUWin Plugin / DSH Official** mutually exclusive composer button, compact the takeover capsule and edge glow, add **Create workflow draft** and **Export Replay Report** in the turn summary, and include the standalone Web Settings UI `wcu-settings web`).

#### 2.1 Web and browser

With [Edge](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=en) / [Chrome](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=en) / [Firefox 142+](https://addons.mozilla.org/en-US/firefox/addon/computer-use-win/) Browser Connector `0.2.1` connected, web tasks use your signed-in local browser first and fall back to the blue-framed **Dedicated DSH browser** when disconnected:

![Web and browser settings with Local browser recommended on top and Dedicated DSH browser below](assets/desktop-settings-browser-hd-en.png)

![Blue-framed dedicated DSH browser completing a travel expense form](assets/desktop-browser-use-hd-en.png)

#### 2.2 Task list, turn summary & offline HTML turn report

Shows a live task list and inline handoff card while running; collapses afterwards with **Steps and screenshots**, **Create workflow draft**, and **Export Replay Report** (single-file offline HTML):

![Live task list in an English DSH conversation](assets/desktop-task-list-en.png)

![Real English DSH conversation showing browser steps and Steps and screenshots](assets/desktop-search-steps-hd-en.png)

#### 2.3 Progress overlay

Streams live steps with a concise header summary (`DSH · Step N · <brief> · Thinking`), lets you click through the overlay when locked, scales on high-DPI screens, yields to Chinese IME candidate windows, and supports non-activating soft pause (`Pause` key or 300 ms pause-zone hover):

![English progress overlay frames during and after a browser task](assets/desktop-progress-overlay-hd-en.png)

#### 2.4 Settings overview

Open **Computer Use** on the left for the borderless collapsible Star / Issue promo line, clean title row with one-click **Update**, persistent **Service status** bar (**Show details** for 4-layer **Connection diagnostics**), six settings cards, and the **`Ctrl+Shift+K`** command palette:

![Computer Use settings overview in English](assets/desktop-settings-overview-hd-en.png)

<details>
<summary>More screenshots: Custom tool list, takeover cues and stopping</summary>

![English custom tool list](assets/desktop-settings-tools-custom-hd-en.png)

![English takeover cues and stopping controls](assets/desktop-settings-controls-hd-en.png)

</details>

#### 2.5 Activity dashboard

Chromium Browser Connector builds that include this feature (Chrome / Edge) provide a local activity dashboard: once Chrome Web Store and Edge Add-ons approve `0.2.1` it rolls out automatically, and in the meantime you can load the bundled `extension/` directory in developer mode (plugin package upgrades and store updates roll out separately). Open it from **Activity history** at the bottom of the extension popup or **Live Tasks → Activity History → Open activity history** in the side panel. Unpacked installs from this repository use the fixed development `key` in `manifest.json` with ID `pjibdllmlcihclpkkdagglpoghdnhdoi`—so `chrome-extension://pjibdllmlcihclpkkdagglpoghdnhdoi/dashboard.html` and `...?view=history` work for unpacked builds—while store-installed builds use their respective store IDs.

The home page shows the latest 9 records and the live view; the full history page supports search by domain and replay without a live channel. Up to 1,024 records, kept for at most 30 days and about 512 MB total; whichever limit comes first evicts the oldest records. Records and screenshots stay in this browser's local IndexedDB (readable only by this extension; settings remain in `chrome.storage.local`), and the dashboard supports deleting one record or clearing everything. **Content redaction is on by default**: text fields and embedded content are blacked out locally, and frames are skipped during the privacy curtain or when safety cannot be confirmed; the switch can be turned off in the side panel to save raw screenshots. Handoff, the privacy curtain, and workflow demonstrations always pause recording. **Behavior redaction is on by default**: typed text, key names and full page titles are never stored and URLs keep only the site origin (no path, query or fragment). The switch can be turned off in the side panel's Activity History card, which then saves full URLs, titles and key names (the content redaction switch controls screenshots separately).

Activity history is off by default and must be enabled explicitly from the side panel's Activity history card or the dashboard banner; when off it records nothing, captures no screenshots and streams no live frames. The dashboard card's Stop this page button disconnects that page for 10 seconds without stopping other pages; the side panel and popup stop buttons halt all actions in this browser.

### 3. Capabilities at a Glance

| Area | How `v0.7.3` handles it |
|---|---|
| Multi-harness & DSH `0.3.0` | Native DSH plugin (tested on DSH `0.3.0-rc.5`, **mutually exclusive CUWin Plugin vs. DSH Official choice per chat**, segmented default engine, non-interrupting cold-start browser switches, hideable composer button, **Last used** default, `#168`/`#190`/`#229`/`#233`/`#239`) + bundled opt-in `wcu-install` (`22 presets · Any MCP`, searchable A–Z picker, idle by default, `#230`), local `wcu-settings web` (`#228`), and extension auto-connect |
| Cross-lane synergy | `$artifact:` verified file bridge (SHA-256 / TOCTOU, blocking 45 executable/macro extensions), bidirectional `$snippet:` data handoffs, `print_to_pdf`, OS dialog focus mutex, and ping-pong breaker |
| Browser & Connector `0.2.1` | Edge / Chrome / Firefox 142+ Browser Connector `0.2.1` (Firefox `0.2.1` live; Edge/Chrome support both `0.2.1` and `0.2.0`): 3-tier access + same-origin session grants, cross-session tab status & sanitized lease errors, non-default official Firefox detection (`#246`/`#247`), sidebar controls, rich-text/SaaS interactions, `batch.collectObservations` multi-step collection, up to 20 borrowed tabs; automatic fallback to **Dedicated DSH browser** (incl. experimental Firefox WebDriver BiDi) |
| Desktop, vision & efficiency | Same-window desktop `batch` (1–20 steps, `#238`/`#245`), per-monitor HDR DXGI FP16 tone-mapped capture (`#235`/`#237`), compact UIA outlines + static-chrome/`@repeat(N)` folding, Raw BGRA WinRT OCR, Set-of-Mark `[1]..[60]`, **pixel coordinate grid `grid: "coords"` (`#165`)**, WPS / Office / Explorer excerpts, and optional local OmniParser |
| Background & VMs | Background UIA and hidden desktop by default, UIPI and cloaked-window filtering, multi-format clipboard restore, and 6 Chinese IME guards; supports Hyper-V, WSB, VirtualBox 7.2+, and Remote WinRM |
| Handoffs, safety & workflows | Timeout-free login/CAPTCHA handoffs, Privacy Curtain, Full-Access-active safety approvals, session-scoped **Trusted build folders** (`#240`/`#245`), verified tray invoke & desktop QQ per-turn taint isolation (`#241`–`#244`); workflow capture & replay, 7 built-in JSON site recipes, Connection diagnostics, and offline HTML turn reports |

### 4. How it works

#### 4.1 Look → Locate → Act → Confirm

Each step loops through **Look → Locate → Act → Confirm**. Web and desktop return consistent action outcomes (`confirmed`, `unconfirmed`, `pending`, `rejected`), support `observeAfter` inline delta checks on interactive tools, and verify real changes via **13-kind** `expectEffect` or `wait_for` (`url` / `network_idle` / `network_status`).

#### 4.2 Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/architecture-en-dark.png">
  <img alt="Architecture diagram. You ask for tasks, adjust settings in DSH Desktop or Web, and press Esc to stop during mouse or keyboard takeover. Inside DSH are Chat and model, plugin adapter mcp/dsh-plugin.mjs, Settings and UI mcp/client.js, and the official MCP bridge. The bridge connects over stdio to MCP server mcp/server.mjs (All 26, Essentials 12, On demand 1, Custom modes; manages workflows and task notes in the plugin data folder). Web calls route to mcp/browser.mjs (Chromium handles cross-origin and nested iframes) across Your Chrome/Edge (Extension + Native Messaging, Remote debugging fallback), Dedicated DSH Chrome/Edge (CDP named pipe), and experimental Firefox family (WebDriver BiDi). Desktop calls route to the on-demand, idle-reclaimed backend scripts/windows-uia.ps1 (UIA, mouse/keys, windows, capture, OCR, optional OmniParser) across Low disruption, Foreground, and Virtual machine modes. Independent helper scripts/windows-takeover.ps1 renders the banner, DSH pointer, and progress overlay, and watches Esc directly." src="assets/diagrams/architecture-en-light.png">
</picture>

- **Plugin adapter** (`mcp/dsh-plugin.mjs`): settings sync, Connection diagnostics, `HandoffStore`, KV-friendly observation compaction, taint ledger, `/wincu` commands, and idle soft-hibernation.
- **Settings & UI** (`mcp/client.js` / standalone `wcu-settings web`): Service status, settings cards, `Ctrl+Shift+K` palette, live task list, handoff cards, and workflow manager (standalone Web UI includes local **Environment check**).
- **MCP server** (`mcp/server.mjs`): 26 / 12 / 1 / Custom tool loading presets coordinating policy, taint, artifact/snippet bridges, OS dialog lock, and workflows.
- **Browser & desktop backends** (`mcp/browser*.mjs`, `scripts/windows-uia.ps1`, `scripts/windows-takeover.cs`): multi-session/multi-client Extension Broker / CDP / WebDriver BiDi + UIA / WinRT OCR / clipboard backend + independent high-DPI overlay and `Esc` monitor.

See [architecture notes](docs/wiki/architecture.md) and online [Architecture docs](https://computeruse.win/docs/#architecture).

### 5. Key settings

Changes in **Settings → Computer Use** (or `wcu-settings web --harness <id>`) apply immediately. Full reference in [settings and stopping](docs/computer-use-settings.md).

#### 5.1 Settings at a glance

| Area / Card | Key options (default) | What it does |
|---|---|---|
| **Top bar** | Borderless collapsible Star / Issue promo line · Clean title row · Service status (Show details / Refresh) · `Ctrl+Shift+K` · one-click Update | Persistent Service status dots + expandable 4-layer Connection diagnostics (Desktop service & permissions / Local extension connection / Browser extension connection / Tab status) + WSL2 diagnostics + Copy troubleshooting summary |
| **Main switches** | Desktop control (On) · Browser control (On) · Show control button in chat (On) · New chat (Last used) | 2×2 illustrated layout; Browser control prefers the browser lane by default (falling back to desktop when needed) and off uses enabled Desktop control only; hideable composer button with mutually exclusive **CUWin Plugin** vs. **DSH Official** per chat (segmented **Default control engine** shown when coexisting, `#233`); local `/wincu` commands |
| **Work mode and tools** | Desktop mode (Low disruption) · Tool loading (All) | Desktop mode: Low disruption / Foreground / Virtual machine (Hyper-V, WSB, VirtualBox 7.2+, WinRM); Tool loading: All / Essentials / On demand / Custom |
| **Web and browser** | Browser Connector `0.2.1` (On, recommended) · Remote debugging (Off) · Show dedicated browser window (On) · Keep sign-ins (Off) | Separate setup guides for Edge / Chrome / Firefox extensions (including non-default official Firefox detection `#246`/`#247`); **Dedicated DSH browser** supports Chrome / Edge / Firefox (experimental) / Chrome++ custom paths and allowlist sign-ins |
| **Takeover & stopping** | Edges & banner / Highlight pointer / Shrink DSH / Progress overlay (All on) · Keep PC awake during tasks (Off) | Preview, Adjust overlay, Lock overlay, custom stop shortcut, Source vs. AI summary, and display-friendly Keep PC awake during tasks (`ES_SYSTEM_REQUIRED`) |
| **Updates & Advanced** | Auto-check for updates (On) · Auto-update (Off) · Trusted build folders · Local icon detection (Off) · Task notes · View notes and workflows · Configure other AI clients | Check npm for updates, install from the title bar, and choose when to restart; session-scoped **Trusted build folders** (`#240`/`#245`), optional local OmniParser, workflow/recipe/task-note management, and searchable A–Z multi-client MCP guidance across multiple clients (`#230`) |

#### 5.2 Stopping, handoffs, and safety restrictions

- **Stop anytime:** Press `Esc` during takeover to halt immediately; **physical corner failsafe** is also enabled by default (parking the cursor in the top-left corner for 500 ms blocks foreground physical input until moved away).
- **Ignore injected Esc** (`physicalEscOnly`, off by default): When enabled under **More options** in the takeover settings, Esc events marked as injected by Windows no longer trigger a stop. Some remote keyboards send these events, so set and test another stop shortcut before remote use.
- **Human handoff & Privacy Curtain:** Login, QR, and CAPTCHA waits detach from 90 s timeouts and pause reads/captures; resume via **Done, continue** or `/wincu resume` with read-only re-verification before writing again.
- **Restrictions active by default even under Full Access** (see [computeruse.win/security](https://computeruse.win/security/) and [Safety](docs/wiki/safety.md)):
  - **Password/OTP human takeover & Privacy Curtain:** password and OTP fields across browser and desktop are blocked pre-dispatch by default; users can persistently turn this off for desktop and direct CDP/BiDi browser lanes under **Settings → Computer Use → Advanced → Password guard & privacy curtain** (or via **Disable privacy curtain** on a password-curtain card) and re-enable anytime (browser-extension local password guards, read-side redaction, and Windows UAC remain active);
  - **DSH host self-protection:** DSH local Web ports and host windows are blocked by default even under Full Access or approvals; in DSH host mode, if you need to automate or verify the DSH UI itself, manually enable **Allow controlling DSH host UI** under **Settings → Computer Use → Advanced** (persisted);
  - **Desktop `hardGate`:** denies `Ctrl+Alt+Delete` and NTFS ADS; requires explicit approval for Downloads/Temp executables, admin shells, `Shift+Delete`, unsaved `Alt+F4`, and destructive terminal commands;
  - **Taint isolation, memory write approval & secret-egress blocking:** CaMeL cross-origin/multi-hop taint, same-origin confidential sinks, `batch.scopeEnvelope`, tainted saves (`WCU_MEMORY_WRITE_APPROVAL`), secret-egress checks, and desktop OCR / terminal pastejacking guards;
  - **Browser-side confirmations:** Extension `0.2.0+` access prompts, Class B 6-factor cards (with pre-checked checkbox warnings), and persistent debugging-bar Cancel lock.

### 6. Common workflows

#### 6.1 Example prompts

> Open a browser, search for “Windows UI Automation”, confirm that results appeared, and summarize the key points.

> Download the latest monthly CSV report from this web page, open it in local Excel to check the summary row, save it, and upload the updated file back to the portal.

> Type “Meeting notes” into Notepad, then read the text back to confirm it was entered.

#### 6.2 Workflows, site recipes, and task notes

- **Create workflow draft & save:** Click **Create workflow draft** (or `/wincu save-workflow`) after a run to generate a v2 draft without plaintext inputs (auto-linking `$artifact:` and parameter slots), then review and save it as a workflow. Replay limits self-healing to read-only navigation steps; write steps stop immediately on drift.
- **Site recipes & task notes:** Includes 7 read-only JSON site recipes (including GitHub and arXiv, with local setup validation); Task notes default to **On request** (ask the AI before or after a task, e.g., say "learn this", to save local sanitized notes; isolated per `WCU_HARNESS_ID` in standalone mode).

### 7. Tools and browser lane

#### 7.1 Tools and loading presets

**25 action tools + 1 management entry (`tools`)** (full names `windows_computer_use_<name>`):

| Group | Tools |
|---|---|
| Connection & windows | `health` · `list_windows` · `launch_app` · `activate_window` · `move_window` · `close_window` |
| Controls & vision | `snapshot` · `accessibility_tree` · `find` · `element_info` · `screenshot` · `ocr` |
| Mouse & input | `click` · `double_click` · `move` · `drag` · `scroll` · `type_text` · `keypress` · `focus` · `invoke` · `set_value` |
| Wait, batch & manage | `wait_for` · `wait` · `batch` · `tools` |

**Run several steps in one window.** Use `batch` for 1–20 steps. Filter a list and select a result, compare two tabs, or wait for an analysis to finish before opening its results. Use `expect` to wait for a control and read its value, and `target.within` to distinguish identically named buttons in different panes. Check completed steps before retrying. Submit, send, delete and pay separately. [Examples](docs/wiki/mcp-tools.md#desktop-batch-examples) · [Check a file size](docs/wiki/mcp-tools.md#file-explorer-example) · [Fill and verify a form](docs/wiki/mcp-tools.md#desktop-form-example)

Supports **All / Essentials / On demand / Custom** (defaults to All 26 tools; Essentials loads 12; On demand starts with 1 management tool). Full schemas in [Tool parameters](docs/wiki/mcp-tools.md), [Tool loading](docs/tool-context.md), and [How apps differ](docs/wiki/app-technology-matrix.md).

#### 7.2 Browser lane

Pass `browserTab` to use the same tools on web pages. **Routing order:** your connected local browser (extension before remote debugging) → automatic fallback to the **Dedicated DSH browser**.

- **Browser Connector `0.2.1` (recommended):** Install from [Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=en), the [Chrome Web Store](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=en), or [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/computer-use-win/) (Firefox 142+, `0.2.1` live). If the store is unavailable, go to **Local browser → Can’t install the extension? See alternatives → Install in**. Load the extension folder in Edge or Chrome. In Firefox, load `manifest.json` temporarily and repeat after restarting Firefox. Offline packages are also available on [GitHub Releases](https://github.com/Yu-tao-Li/dsh-computer-use-win/releases). Remote debugging has its own settings. Supports 3-tier access (Strict single-tab / Balanced borrow / Trusted sites) + `#178` same-origin session grants, cross-session tab status (`0.2.1`), rich-text and modern UI widget interactions, sidebar controls (Demo recording on Chrome/Edge; Live Tasks / Library / Access & Diagnostics on Firefox), up to 20 borrowed tabs without closing user tabs, and multi-session/multi-client auto-connect.
- **Dedicated DSH browser:** Starts with a temporary isolated Chromium profile by default (blue frame, cleared on exit), with optional **Keep sign-ins** (All sites / per-site allowlist / shared OAuth allowlist), plus experimental [Firefox WebDriver BiDi](docs/browser-bidi.md) and custom portable paths such as Chrome++ (see [browser setup (zh)](docs/browser-setup.md)).

### 8. FAQ and privacy

#### 8.1 Troubleshooting

- **Plugin or update not taking effect?** Right-click the tray icon → **Quit**, then reopen DSH Desktop. For standalone clients, run `npm install -g dsh-computer-use-win@latest` and restart your client(s).
- **How does this work with DSH `0.3.0-rc.3+` / `0.3.0-rc.5` built-in Computer Use? Why are tools missing in Chat mode?** Each chat uses **either** **CUWin Plugin** or **DSH Official** (mutually exclusive—choose one). Click the composer switch beside the message box to switch at any time; the inactive engine's tools and prompts are hidden automatically without editing official settings. Also note that DSH `0.3.0`'s (`0.3.0-rc.3`–`0.3.0-rc.5`) built-in **Chat** preset allows web search only—switch to a standard/agent mode to use Computer Use.
- **Extension not connecting?** Click **Service status → Show details** in Settings, run `/wincu doctor` (Connection diagnostics) in chat, or run `wcu-settings doctor` (local Environment check) / `wcu-install doctor` (client config check) in a terminal: `v0.7.1` fixes same-user `EACCES` pipe denials when an elevated primary server meets a standard-privilege browser extension host (`#187`); if `PIPE_ACCESS_DENIED` persists, follow Layer 2 guidance and restart the browser and client under the same standard user account. Unlock a locked connection from the extension popup; click **Reconnect now** if disconnected; register custom/portable browser paths in Settings.
- **Data folder not a "private NTFS folder" (`[WCU-ACL]`, [#180](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/180) / [#208](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/208) / [#219](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/219)) or WSL2 setup?** Expand for commands:

  <details>
  <summary>Expand: [WCU-ACL] private folder ACL audit (#180 / #208 / #219) & WSL2 config</summary>

  **`[WCU-ACL]` private NTFS check & safety boundaries:** Host logs and Connection diagnostics Layer 2 report the offending rule source (`inherited` / `explicit`), rights, and principal/SID marker (such as `S-1-5-11 (Authenticated Users)`, `S-1-1-0 (Everyone)`, `S-1-5-32-545 (BUILTIN\Users)`, `[local group: CodexSandboxUsers]`, `[local group SID]`, `[account SID]`, or `[unresolved SID]`). Besides custom `DSH_HOME` folders inheriting `Authenticated Users` / `Users` from a drive root, local sandbox tools (such as OpenAI Codex Windows Sandbox) can add an inherited read (`RX`) grant for `CodexSandboxUsers` on `%USERPROFILE%\AppData`, which flows down to the CUWin data folder. **Allowlisting `CodexSandboxUsers` or any other untrusted principal is strictly forbidden (even read-only `RX` grants cannot be exempted)**, because this folder stores the 32-byte named-pipe HMAC key (`browser-host\secret`)—extra read access lets sandboxed or other local accounts read that secret and spoof/hijack local bridge auth. When registration of `com.dsh.computer_use` is blocked, the browser extension itself cannot read host errors and reports `native_host_missing`—check **Service status → Show details → Local extension connection** (Layer 2), `wcu-settings web` (Environment check), `wcu-settings doctor`, or host logs for the `[WCU-ACL]` cause.

  **Safety boundaries & remediation options:**
  1. **First-time folder creation:** When the plugin **creates** the CUWin data folder for the first time, it atomically applies a protected private DACL granting access only to the current user, `SYSTEM`, and `Administrators` with inheritance disabled—never modifying parent `AppData` or profile folders.
  2. **Never silently modify existing folders:** For **already-existing** folders, the plugin **never silently auto-modifies** NTFS ACLs. If blocked by inherited permissions (such as `CodexSandboxUsers`), you can use the explicitly confirmed **Reset folder permissions** button in Connection diagnostics Layer 2 or standalone `wcu-settings web` (Environment check) to tighten the CUWin data folder itself so only your account, `SYSTEM`, and `Administrators` can access it (removing inherited access means groups such as the Codex sandbox will no longer be able to read that folder; runs only after strictly verifying the exact expected path, zero reparse points/symlinks/hard links, and trusted ownership, without ever modifying parent `AppData`, profile folders, or drive roots). If an `[unresolved SID]` is shown, verify it is not an offline domain account before confirming. DSH retries bridge registration. The standalone Web UI only repairs permissions. Restart the MCP server and check the connection again.
  3. **Manual audit & migration:** You can also inspect the real path, owner, and inheritance source read-only in **PowerShell or cmd** (avoid Git Bash / MSYS, which can rewrite paths and `/` flags):

  ```powershell
  icacls "<your-plugin-data-folder>"
  ```

  You may move `DSH_HOME` or plugin data to a user-private NTFS folder without extra inherited group grants, or manually remove an inherited grant (such as `CodexSandboxUsers` inherited from `AppData`). When adjusting manually, **restrict the change strictly to the CUWin data folder—never modify parent `AppData`, `%USERPROFILE%`, or drive roots** so sandboxes and other apps stay intact. Back up the ACL first and confirm the principal and blast radius (an `[unresolved SID]` can be an unreachable domain account rather than a deleted account; `icacls /inheritance:d` copies inherited entries into explicit ACEs before removing only the extra grant; `icacls /remove:g` removes every grant for that SID; avoid blind `/inheritance:r`, `/T`, or `/reset`). If removing a confirmed deleted-account explicit `Allow` ACE, use `.NET` `AccessControlSections::Access` + `FileSystemSecurity.RemoveAccessRuleSpecific` only when a single explicit `Allow` rule matches the exact SID, rights mask, and inheritance/propagation flags (stop on ambiguity), verify all other `Allow`/`Deny` rules remain unchanged, then click **Repair local connection config** in Connection diagnostics or restart.

  **WSL2 browser setup:** Windows Named Pipes cannot cross the WSL2 boundary. Install Linux Chrome/Edge inside WSL2, or add to `%USERPROFILE%\.wslconfig`, run `wsl --shutdown`, and enable Remote debugging (check **Connection diagnostics → WSL2 Diagnostics**):

  ```ini
  [wsl2]
  networkingMode=mirrored
  ```

  </details>
- **Common error codes:** `WCU_ENGINE_BUSY` (an active turn is still running—wait for it to finish before switching engines); `ELEVATED_TARGET_DENIED` / `WCU_SECURE_DESKTOP_BLOCKED` (elevated window or lock screen — handle manually); `DESKTOP_PASSWORD_FIELD_BLOCKED` / `HIGH_RISK_CLASS_A` (password/OTP guard — enter manually & resume); `WCU_TAINT_ESCALATION_APPROVAL` / `WCU_MEMORY_WRITE_APPROVAL` / `WCU_SCOPE_ENVELOPE_VIOLATION` (taint/memory/scope guard — review & decide); `*_LOOP_CIRCUIT_BREAKER` (no-effect loop halted); `WCU_TARGET_MODAL_BLOCKED` / `BROWSER_OS_DIALOG_OPEN` (modal/file dialog blocking).
- **Reporting issues:** Click **Copy troubleshooting summary** in Connection diagnostics for a redacted summary, or **Report a problem** to export a redacted TXT for GitHub Issues.

#### 8.2 Data and privacy

- **Local execution:** UI reading, OCR, screenshots, and input run on your chosen Windows desktop; whether results are sent to a remote model depends on your client and model setup.
- **No telemetry, no plaintext storage:** Extension `0.2.0–0.2.1` loads no remote/dynamic JS, excludes incognito windows, and collects no telemetry or ads ([privacy notice](docs/browser-extension-privacy.md)). Workflows and notes store no plaintext inputs (isolated per `WCU_HARNESS_ID`); update checks query npm `latest` by package name only.

### 9. Docs and development

- **Website:** [computeruse.win](https://computeruse.win/) · [Quick Start](https://computeruse.win/start/) · [Integrations](https://computeruse.win/integrations/) · [Online Docs](https://computeruse.win/docs/) · [Security](https://computeruse.win/security/) · [Changelog](https://computeruse.win/changelog/)
- **Repository docs:** [Multi-Harness Guide](docs/multi-harness.md#english) · [Wiki](https://github.com/Yu-tao-Li/dsh-computer-use-win/wiki#english) · [Settings & stopping](docs/computer-use-settings.md) · [Extension privacy](docs/browser-extension-privacy.md) · [Tool parameters](docs/wiki/mcp-tools.md) · [Architecture](docs/wiki/architecture.md) · [Safety](docs/wiki/safety.md) · [CHANGELOG](CHANGELOG.md) · [Contributing](CONTRIBUTING.md#english)
- **Local development & tests:** No third-party runtime dependencies for standalone MCP; run `npm ci && npm test` for **280+ isolated regression suites** (no real input, never touches your profile).

MIT License. Derived from [cgissing/windows-computer-use](https://github.com/cgissing/windows-computer-use). Acknowledgments for open-source projects, community plugins, and academic research live in [THIRD_PARTY.md](THIRD_PARTY.md).

[Website (computeruse.win)](https://computeruse.win/) · [Plugin Market](https://awesome-dsh-plugin.com) · [Releases](https://github.com/Yu-tao-Li/dsh-computer-use-win/releases) · [Issues](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues) · [Back to top ↑](#en-top)

---

### <a name="zh-top"></a>简体中文 · [English](#en-top)

<div align="center">
  <img src="assets/market/icon-180.png" alt="Computer Use Win logo" width="84" height="84">

  <h1>Computer Use Win</h1>

  <h3>AI 在动手，你不必停手。</h3>

  <p>
    优雅地接管 Windows 桌面与浏览器 —— 支持 <b>DeepSeek Harness</b> 及 Antigravity、OpenClaw 等多个 AI 客户端
  </p>

  <p>
    <a href="https://www.npmjs.com/package/dsh-computer-use-win"><img alt="npm" src="https://img.shields.io/npm/v/dsh-computer-use-win?label=npm&color=blue"></a>
    <a href="https://github.com/Yu-tao-Li/dsh-computer-use-win/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Yu-tao-Li/dsh-computer-use-win/actions/workflows/ci.yml/badge.svg?branch=main"></a>
    <img alt="Windows" src="https://img.shields.io/badge/platform-Windows-0078D6">
    <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-green"></a>
  </p>

  <p>
    <a href="#1-快速开始"><b>快速开始</b></a> ·
    🌐 <a href="https://computeruse.win"><b>官网 computeruse.win</b></a> ·
    <a href="https://computeruse.win/zh/integrations/">多端接入</a> ·
    <a href="https://github.com/Yu-tao-Li/dsh-computer-use-win/wiki">Wiki</a> ·
    <a href="https://github.com/Yu-tao-Li/dsh-computer-use-win/releases">Releases</a>
  </p>

  <p>
    🧩 <b>配套浏览器扩展 <code>0.2.1</code>（推荐）</b>
  </p>

  <p>
    <a href="https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=zh-CN"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/store-edge-zh-dark.png"><source media="(prefers-color-scheme: light)" srcset="assets/diagrams/store-edge-zh-light.png"><img alt="Edge 扩展商店 — 安装 Computer Use Win 浏览器连接扩展" src="assets/diagrams/store-edge-zh-light.png" width="170" height="44"></picture></a>&nbsp;&nbsp;<a href="https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=zh-CN"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/store-chrome-zh-dark.png"><source media="(prefers-color-scheme: light)" srcset="assets/diagrams/store-chrome-zh-light.png"><img alt="Chrome 扩展商店 — 安装 Computer Use Win 浏览器连接扩展" src="assets/diagrams/store-chrome-zh-light.png" width="188" height="44"></picture></a>&nbsp;&nbsp;<a href="https://addons.mozilla.org/zh-CN/firefox/addon/computer-use-win/"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/store-firefox-zh-dark.png"><source media="(prefers-color-scheme: light)" srcset="assets/diagrams/store-firefox-zh-light.png"><img alt="Firefox 扩展商店 — 安装 Computer Use Win 浏览器连接扩展" src="assets/diagrams/store-firefox-zh-light.png" width="181" height="44"></picture></a>
  </p>

  <table>
    <tr>
      <td align="center">您的 <a href="https://github.com/Yu-tao-Li/dsh-computer-use-win"><b>Star ⭐</b></a> 就是我更新的动力，球球了，这对我很重要！欢迎 <a href="https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/new"><b>提 Issue</b></a>，<b>您来许愿，我来实现！</b></td>
    </tr>
  </table>
</div>

<details>
<summary><b><code>v0.7.3</code> 更新</b>：桌面同窗口批处理与可信构建目录 · HDR 色调映射截图 · 托盘/QQ/非默认 Firefox 修复 · 扩展 <code>0.2.1</code> 占用提示（<a href="CHANGELOG.md">完整更新日志</a>）</summary>

- **桌面批处理与可信构建目录**（[#238](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/238)、[#240](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/240)、[#245](https://github.com/Yu-tao-Li/dsh-computer-use-win/pull/245)）：`batch` 支持在同一桌面窗口内一次串联 1–20 步查找、输入、等待与回读核对；非提权 DSH 可在 **设置 → 电脑操控 → 高级 → 可信构建目录** 授权最多 8 个专用构建输出目录，本次运行内的完全权限对话可直接启动无参数 EXE（可随时撤销、退出自动清空）
- **按显示器 HDR 色调映射截图**（[#235](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/235)、[#237](https://github.com/Yu-tao-Li/dsh-computer-use-win/pull/237)）：按显示器区分真正的 Windows HDR 与 ACM 广色域 SDR，命中已确证 HDR 屏时按需走 DXGI FP16 色调映射到 sRGB（多屏仅替换 HDR 区域），同步加固隐私幕布与拓扑校验
- **托盘图标、桌面 QQ 与非默认 Firefox 修复**（[#241](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/241)–[#244](https://github.com/Yu-tao-Li/dsh-computer-use-win/pull/244)、[#246](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/246)、[#247](https://github.com/Yu-tao-Li/dsh-computer-use-win/pull/247)）：修复系统托盘冒号图标误判可执行文件、补齐桌面 QQ/QQNT 别名与跨轮污点隔离、支持只读注册表识别安装到 `D:\Firefox` 等非默认目录的官方 Firefox；适配 DSH `0.3.0-rc.5` 且冷启动切浏览器不再中断在途 MCP 调用（[#239](https://github.com/Yu-tao-Li/dsh-computer-use-win/pull/239)）
- **浏览器扩展 `0.2.1` 跨会话占用提示与列表进度**（[#249](https://github.com/Yu-tao-Li/dsh-computer-use-win/pull/249)）：列出标签页时返回布尔型占用标记（不泄露另一会话 ID，零新增权限），报错统一脱敏为 `TAB_LEASED_BY_OTHER_SESSION` 并双向兼容旧版 `0.2.0` 扩展；Firefox 附加组件商店已上线 `0.2.1`，Chrome / Edge 商店分批更新，已安装的 `0.2.0` 可继续使用

</details>

---

## 简体中文

面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 与 **多款 Windows AI 客户端**的开源桌面与浏览器 MCP 服务（官网：[computeruse.win](https://computeruse.win)）。**网页任务优先在已登录的本地 Edge / Chrome / Firefox 中执行，桌面任务默认在后台少打扰运行；支持桌面与浏览器协同、人工交接和工作流录制回放。**

**多款客户端支持 · 浏览器连接扩展 `0.2.1` · 桌面与浏览器协同 · 人工交接 · 分级安全审批**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/how-it-works-zh-dark.png">
  <img alt="使用流程图。第 1 步：右键托盘图标打开 DSH 终端运行安装命令，退出并重开 DSH Desktop。推荐安装 Edge 或 Chrome 配套浏览器扩展，没有已连上的本地浏览器时自动改用 DSH 专用浏览器。第 2 步：在对话里布置任务，实时查看任务清单，结束后查看步骤汇总和截图。第 3 步：网页优先在已连上的本地浏览器操作，未连上时改用蓝框 DSH 专用浏览器，不动鼠标不抢前台。桌面程序优先后台执行，需借用键鼠时边缘发亮并显示提示条与 DSH 光标，按 Esc 立即停止。思考与操作浮窗实时展示进度且鼠标穿透。下方展示了观察、定位、执行、确认四步循环。" src="assets/diagrams/how-it-works-zh-light.png">
</picture>

**目录**：[1 快速开始](#1-快速开始)（[其他 AI 客户端](#13-在其他-ai-客户端多-harness中使用)）· [2 界面预览](#2-界面预览) · [3 核心能力](#3-核心能力一览) · [4 工作原理](#4-工作原理) · [5 常用设置](#5-常用设置) · [6 典型用法](#6-典型用法) · [7 工具与浏览器](#7-工具与浏览器) · [8 常见问题与隐私](#8-常见问题与隐私) · [9 文档与开发](#9-文档与开发) · [English](#en-top)

### 1. 快速开始

> 官网也提供图文安装引导与客户端配置生成器：[快速开始](https://computeruse.win/zh/start/) · [多端接入向导](https://computeruse.win/zh/integrations/)。

#### 1.1 DSH Desktop 首次安装

需要已安装 DSH Desktop 的 Windows 电脑（直接调用系统自带的 PowerShell 5.1，无需额外桌面运行环境）。

1. 右键任务栏托盘 DSH 图标 → **打开 DSH 终端**，运行：

   ```powershell
   dsh plugin --profile desktop add dsh-computer-use-win
   ```

2. 右键托盘选 **退出** 并重开 DSH Desktop（仅关闭窗口不会加载新插件）。
3. **安装浏览器连接扩展 `0.2.1`（推荐）**：从 [Edge 加载项商店](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=zh-CN)、[Chrome 应用商店](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=zh-CN)或 [Firefox 附加组件商店](https://addons.mozilla.org/zh-CN/firefox/addon/computer-use-win/)（Firefox 142+，`0.2.1` 已上线）安装 **Computer Use Win 浏览器连接扩展**。未连接本地浏览器时自动使用 **DSH 专用浏览器**。
4. **确认服务状态**：打开 **设置 → 电脑操控**，查看顶部 **服务状态**（可点 **展开详情** 查看 4 项连接诊断，或在对话输入 `/wincu doctor` 运行连接诊断）。

> **DSH `0.3.0-rc.3+`（已适配 `0.3.0-rc.5`）引擎二选一说明**：DSH `0.3.0-rc.3` 起默认启用官方内置电脑操控。单次对话中 **CUWin 插件** 与 **DSH 官方** **二选一互斥**，不同时运行。输入框旁按钮支持一键切换 **CUWin 插件**（含桌面/浏览器独立开关）与 **DSH 官方**，并支持隐藏按钮（**隐藏输入框按钮…**，可在 **设置 → 电脑操控 → 总开关 → 在对话中显示操控按钮** 恢复）；**新对话默认** 为 **记住上次**（自动延续上次的操控状态和引擎），切至任一引擎时自动隐藏另一引擎的工具与提示词，不修改官方配置。

#### 1.2 升级

- **设置页更新**：在 **设置 → 电脑操控** 的标题栏点击 **更新**。安装完成后，选择 **立即重启** 或 **稍后再说**。如需自动更新，可在安装过程中点击 **开启自动更新**，也可以随时在 **更新** 卡片中设置。
- **终端升级**：重新运行 1.1 的 `add` 命令后从托盘退出重开。跨盘迁移数据见[插件数据目录](docs/computer-use-settings.md#插件数据目录)。

#### 1.3 在其他 AI 客户端（多 Harness）中使用

除 DSH 外，本包也可作为标准本地 `stdio` MCP 服务（`wcu-mcp`）接入任意支持 MCP 的 Windows AI 客户端（需 Node.js 22+）。可在官网 [**多端接入向导 ↗**](https://computeruse.win/zh/integrations/) 获取配置，或使用单包内置的按需配置命令 `wcu-install`（随本包分发但**默认不加载、不扫描也不改动其他客户端**，仅在你显式运行命令时生效；也可在 DSH **设置 → 电脑操控 → 配置其他 AI 客户端** 复制给 DSH 的配置提示词或展开命令）：

- **独立模式功能**：使用本地 Edge、Chrome 或 Firefox 前，需安装浏览器连接扩展 `0.2.0+`（推荐 `0.2.1`），并由 DSH 插件在当前 Windows 账户下注册浏览器连接程序。`wcu-install` 只配置客户端，不注册连接程序。连接后，扩展会显示当前客户端名称。独立模式支持本机 Web 设置页（`wcu-settings web`，内置 **环境检查**）、按客户端显示名称的进度浮窗以及按实例停止（`#179`）。
- **Antigravity 插件**：可通过 `wcu-install plugin antigravity --prefer-external-browser on` 安装原生插件，并设置优先操作外部已登录浏览器。

```powershell
# 1. 全局安装单一 npm 包（同时提供 wcu-mcp、wcu-settings、wcu-install）
npm install -g dsh-computer-use-win

# 2. 探测本机客户端、预览变更并写入配置（按 WCU_HARNESS_ID 隔离数据目录）
wcu-install detect
wcu-install install cursor --dry-run --json
wcu-install install cursor
wcu-install doctor

# 3. 打开本机 Web 设置页 / 启用 Antigravity 外部浏览器优先 / 原地升级主包
wcu-settings web --harness cursor
wcu-install plugin antigravity --prefer-external-browser on
npm install -g dsh-computer-use-win@latest
```

<details>
<summary>展开：多款客户端支持方式、DSH Web / GitHub 安装及 DSH 0.3.0 二选一互斥说明</summary>

完整配置说明与引导提示词见 [docs/multi-harness.md](docs/multi-harness.md#%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87)。

| 接入方式 | 支持客户端 | 说明 |
|---|---|---|
| **自动合并 JSON（7 款）** | `cursor` · `gemini-cli` · `vscode` · `windsurf` · `cline` · `claude-code` · `claude-desktop` | 跨进程锁串行写入、UTF-8 与无损数值校验、独立备份与清单卸载；遇注释或异常格式自动退回配置片段 |
| **输出配置片段 `snippet_only`（15 款）** | `antigravity` · `openclaw` · `workbuddy` · `opencode` · `hermes` · `trae` · `qoder` · `zcode` · `kimi-code` · `autoclaw` · `lobsterai` · `kilocode` · `goose` · `copilot` · `codex`（支持 `--use-cli`） | 针对 TOML / YAML / JSONC 或多形态客户端仅输出对应片段，不直接改写原配置文件 |
| **其他本地 `stdio` 客户端** | **千问办公** · **豆包工作** 及任意支持自定义本地 `stdio` 的客户端 | 填入 `node.exe` 与全局 `mcp/server.mjs` 路径，并设置 `WCU_HARNESS_ID`；仅支持远程 SSE 连接器的客户端（如百度搭子 DuMate）因不开放未鉴权本地 HTTP/SSE 端口暂不支持直连 |

```powershell
# DSH Web（需 Node.js 22+）与 GitHub 源安装
dsh plugin --profile web add dsh-computer-use-win
dsh plugin --profile desktop add github:Yu-tao-Li/dsh-computer-use-win

# 独立模式命令行设置、恢复已停止实例（#179）与检查更新
wcu-settings get --harness cursor
wcu-settings resume --harness cursor --pid <PID>
wcu-settings check-update
```

- **独立模式停止与恢复（[#179](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/179)）**：浮窗仅显示白名单动作名与活跃调用数；点击「停止本实例」或按 `Pause` 仅停止当前实例（物理 `Esc` 仍作用于全局），停止后需执行 `wcu-settings resume --harness <id> --pid <PID>` 或重启该实例。
- **与 DSH `0.3.0-rc.3+` / `0.3.0-rc.5` 官方内置 Computer Use 二选一互斥（[#168](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/168)、[#190](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/190)、[#229](https://github.com/Yu-tao-Li/dsh-computer-use-win/pull/229)、[#233](https://github.com/Yu-tao-Li/dsh-computer-use-win/pull/233)、[#239](https://github.com/Yu-tao-Li/dsh-computer-use-win/pull/239)）**：单次对话中 **CUWin 插件** 与 **DSH 官方** **二选一互斥**，不同时生效。输入框旁为单按钮操控菜单（可在菜单内点击「隐藏输入框按钮…」隐藏，在 **设置 → 电脑操控 → 总开关 → 在对话中显示操控按钮** 恢复），**新对话默认** 沿用 **记住上次** 的操控状态和引擎：选 **CUWin 插件** 时自动隐藏官方 `cua_run_code`/`cua` 与约 16.5 KB 提示词并支持独立开关桌面/浏览器；切至 **DSH 官方** 时暂停并隐藏全部 CUWin 工具、提示词与经验召回，记住原 CUWin 组合并在切回时恢复（不静默提权，官方服务未开时明确提示「未生效」而不回落至 CUWin）。底层通过 `tools.guard` 与在途任务锁（`WCU_ENGINE_BUSY`）防跨引擎并发冲突，不修改官方配置。

</details>

### 2. 界面预览

点击任意图片可看原图（基础界面截屏沿自 `0.6.8`；近期版本调整了设置页顶部无边框可折叠 Star / Issue 引导行与简洁标题栏、顶部 **服务状态** 状态条与 4 项 **连接诊断**、标题栏一键 **更新** 与完成重启弹窗，在输入框旁提供可隐藏的 **CUWin 插件 / DSH 官方** 二选一操控按钮，收紧接管胶囊与边缘光晕，在回合汇总行增加 **生成工作流草稿** 与 **导出回合报告**，并为独立模式提供本机 Web 设置页 `wcu-settings web`）。

#### 2.1 网页与浏览器

连接 [Edge](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=zh-CN) / [Chrome](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=zh-CN) / [Firefox 142+](https://addons.mozilla.org/zh-CN/firefox/addon/computer-use-win/) 浏览器连接扩展 `0.2.1` 后，网页任务优先使用你的本地浏览器并沿用登录；未连接时自动切换至下方的蓝框 **DSH 专用浏览器**。

![网页与浏览器设置，本地浏览器推荐位在上，DSH 专用浏览器在下](assets/desktop-settings-browser-hd.png)

![蓝框 DSH 专用浏览器正在填写报销单](assets/desktop-browser-use-hd.png)

#### 2.2 任务清单、操作汇总与离线回合报告

执行中在对话底部展示任务清单与内嵌人工交接卡；结束后收起为步骤汇总，可展开核对截图、点击 **生成工作流草稿** 或 **导出回合报告**（单文件离线 HTML）：

![中文 DSH 对话中的实时任务清单](assets/desktop-task-list.png)

![中文 DSH 对话中的电脑操控汇总、查看截图与最终回答](assets/desktop-search-steps-hd.png)

#### 2.3 进度浮窗

角落半透明浮窗实时显示步骤与当前动作简述（`DSH · 第 N 步 · <动作简述> · 思考中`），锁定后可点击浮窗下方内容，支持高 DPI 缩放、中文输入法候选窗避让与不抢焦点软暂停（按 `Pause` 键或悬停暂停区 300 ms）：

![中文进度浮窗的执行中与已完成双帧](assets/desktop-progress-overlay-hd.png)

#### 2.4 设置页总览

左侧打开 **电脑操控**，顶部包含无边框可折叠 Star / Issue 引导行、简洁标题行、常驻 **服务状态** 状态条（可 **展开详情** 查看 4 项 **连接诊断**）与标题栏一键 **更新** 入口，设置页内支持 `Ctrl+Shift+K` 快捷命令面板：

![中文电脑操控设置总览](assets/desktop-settings-overview-hd.png)

<details>
<summary>更多截图：自定义工具清单、接管提示与停止设置</summary>

![中文自定义工具清单](assets/desktop-settings-tools-custom-hd.png)

![中文接管提示与停止设置](assets/desktop-settings-controls-hd.png)

</details>

#### 2.5 操作记录仪表盘

包含此功能的 Chromium 浏览器连接扩展（Chrome / Edge）内置本地操作记录页：Chrome / Edge 商店 `0.2.1` 由商店自动更新，也可在开发者模式加载主包内 `extension/` 目录使用（插件包升级与商店扩展更新各自独立）。加载后可直接点击扩展弹窗底部的 **操作记录** 或侧栏「实时任务 → 操作记录」中的按钮打开；从仓库离线加载解包版时因 `manifest.json` 固定了开发 `key`，扩展 ID 为 `pjibdllmlcihclpkkdagglpoghdnhdoi`，可直接访问 `chrome-extension://pjibdllmlcihclpkkdagglpoghdnhdoi/dashboard.html` 与 `...?view=history`，商店安装版 ID 以各商店分发为准。

首页“最近操作”显示最新 9 条；首页“正在进行”支持直播；完整历史页支持按域名搜索与回放（不连接实时通道）。最多保留 1024 条记录且最长 30 天，总大小约 512 MB，任一超限自动清理最旧记录。记录与截图保存在本机 IndexedDB（仅本扩展可读，设置仍在 `chrome.storage.local`）；仪表盘可单条删除或全部清空。**内容脱敏默认开启**：截图前在本机把输入框与嵌入内容涂黑，隐私遮挡或无法确认安全时跳过该帧；可在侧栏关闭该开关，关闭后直接保存原始截图，人工接管、隐私幕布或示范录制期间仍暂停记录。**行为脱敏默认开启**：不保存输入的文字、按键名或完整标题，URL 只保留站点来源（不保存路径、查询参数与片段）；可在侧栏「操作记录」卡片关闭该开关，关闭后会保存完整 URL、标题和按键名（截图由内容脱敏开关单独控制）。

操作记录默认关闭，需在扩展侧栏「实时任务」的「操作记录」卡片或仪表盘顶部明确开启；关闭时不记录、不截图、不直播。仪表盘卡片上的「停止此页」断开该页并暂停连接 10 秒，不影响其他页面；侧栏与弹窗的全局停止按钮会停止当前浏览器内的全部操控操作。

### 3. 核心能力一览

| 类别 | 说明（`v0.7.3`） |
|---|---|
| 多客户端与 DSH `0.3.0` | 原生 DSH 插件（已适配 DSH `0.3.0-rc.5`，支持与官方内置操控按对话**二选一互斥切换**、分段式默认操控引擎、冷启动切换不中断调用，按钮可隐藏，默认记住上次，`#168`/`#190`/`#229`/`#233`/`#239`）+ 单包内置按需 `wcu-install`（内置 22 款可搜索 A–Z 配置，支持任意 MCP 客户端，`#230`）、本机 Web 设置页（`#228`）与扩展自动连接 |
| 桌面与浏览器协同 | `$artifact:` 文件桥（SHA-256 / TOCTOU 校验，拒绝 45 类可执行/宏后缀）、双向 `$snippet:` 数据传递、`print_to_pdf`、原生系统弹窗焦点互斥锁与跨端乒乓熔断 |
| 浏览器与扩展 `0.2.1` | 支持 Edge / Chrome / Firefox 142+ 扩展 `0.2.1`（Firefox 已上线 `0.2.1`，Edge/Chrome 兼容 `0.2.1` 和 `0.2.0`）：三档权限与同源会话授权、跨会话标签页占用提示与报错脱敏、官方非默认目录 Firefox 检测（`#246`/`#247`）、侧栏管控、富文本与现代组件操作、`batch.collectObservations` 只读多步采集与任务级借用最多 20 个标签；未连扩展时回退 **DSH 专用浏览器**（含实验性 Firefox WebDriver BiDi） |
| 桌面、视觉与压缩 | 同窗口桌面批处理（1–20 步，`#238`/`#245`）、按显示器 HDR DXGI FP16 色调映射截屏（`#235`/`#237`）、UIA 紧凑大纲 + 静态外框/`@repeat(N)` 折叠、Raw BGRA WinRT OCR、Set-of-Mark `[1]..[60]`、**像素坐标标尺网格 `grid: "coords"`（`#165`）**、WPS / Office / 资源管理器结构化摘录与可选本机 OmniParser |
| 后台与虚拟机 | 默认后台与隐藏桌面执行，UIPI 高权窗与隐身窗过滤，多格式剪贴板还原与 6 类中文输入法避让；支持 Hyper-V、WSB、VirtualBox 7.2+ 与远程 WinRM |
| 交接、安全与工作流 | 登录/验证码不超时、隐私幕布、完全权限下仍生效的审批门禁、会话级**可信构建目录**（`#240`/`#245`）、核验托盘图标与桌面 QQ 跨轮污点隔离（`#241`–`#244`）；工作流录制与受控回放、7 个内置 JSON 站点配方、连接诊断与离线 HTML 回合报告 |

### 4. 工作原理

#### 4.1 观察 → 定位 → 执行 → 确认

每步按 **观察 → 定位 → 执行 → 确认** 推进。网页与桌面统一返回四态结果（`confirmed` / `unconfirmed` / `pending` / `rejected`），交互工具支持 `observeAfter` 附带增量观察，配合 **13 类**内联 `expectEffect` 或 `wait_for`（含 `url` / `network_idle` / `network_status`）确认状态变化后再执行下一步。

#### 4.2 整体架构

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/architecture-zh-dark.png">
  <img alt="整体架构图。你在 DSH Desktop 或 Web 中布置任务、调整设置，键鼠接管时可按 Esc 停止。DSH 内部包含对话与模型、插件适配器 mcp/dsh-plugin.mjs、设置页与界面 mcp/client.js 以及官方 MCP 桥。MCP 桥通过 stdio 连接 MCP 服务 mcp/server.mjs（提供 26/12/1/自定义工具方案，管理插件数据目录中的工作流与经验）。网页调用进入服务内的浏览器通道 mcp/browser.mjs（Chromium 支持跨源与嵌套 iframe），连接本地 Chrome/Edge（扩展加 Native Messaging，远程调试备用）、DSH 专用 Chrome/Edge（CDP 命名管道）和实验性 Firefox 系（WebDriver BiDi）。桌面调用进入按需启动、空闲自动回收的桌面执行后端 scripts/windows-uia.ps1（UIA、键鼠、窗口、截图、OCR 与可选 OmniParser），支持少打扰、前台与虚拟机隔离。独立进程接管助手 scripts/windows-takeover.ps1 负责提示条、DSH 光标、思考浮窗并直接监听键盘 Esc。" src="assets/diagrams/architecture-zh-light.png">
</picture>

- **插件适配器**（`mcp/dsh-plugin.mjs`）：同步设置，承载连接诊断、`HandoffStore`、KV 缓存友好观测压缩、污点账本、`/wincu` 命令与空闲软休眠。
- **设置页与界面**（`mcp/client.js` / 独立 `wcu-settings web`）：服务状态、设置卡片、`Ctrl+Shift+K` 面板、任务清单、人工交接卡与工作流管理（独立 Web 页含本机 **环境检查**）。
- **MCP 服务**（`mcp/server.mjs`）：提供 26 / 12 / 1 / 自定义工具加载方案，协调安全策略、文件/数据桥、原生弹窗锁与工作流引擎。
- **浏览器与桌面执行层**（`mcp/browser*.mjs`、`scripts/windows-uia.ps1`、`scripts/windows-takeover.cs`）：扩展多会话 Broker / CDP / WebDriver BiDi 网页通道 + UIA / WinRT OCR / 剪贴板桌面后端 + 独立进程高 DPI 浮窗与 `Esc` 监听。

详见[架构说明](docs/wiki/architecture.md)与官网[在线架构文档](https://computeruse.win/zh/docs/#architecture)。

### 5. 常用设置

在 **设置 → 电脑操控**（独立客户端运行 `wcu-settings web --harness <id>`）修改后即时生效，完整项见[设置与停止文档](docs/computer-use-settings.md)。

#### 5.1 核心设置一览

| 区域 / 卡片 | 核心选项（默认值） | 作用 |
|---|---|---|
| **顶部栏** | 无边框可折叠 Star / Issue 引导行 · 简洁标题行 · 服务状态（展开详情 / 刷新）· `Ctrl+Shift+K` · 一键更新 | 常驻服务状态语义圆点 + 展开 4 项连接诊断（桌面服务与权限 / 扩展本地连接 / 浏览器扩展连接 / 标签页状态）+ WSL2 诊断 + 复制排障摘要 |
| **总开关** | 桌面操控（开）· 浏览器操控（开）· 在对话中显示操控按钮（开）· 新对话默认（记住上次） | 2×2 对称排布；开启浏览器操控默认优先走浏览器通道（必要时回退桌面），关闭后仅用已开启的桌面操控；支持隐藏输入框按钮与按对话 **CUWin 插件 / DSH 官方** 二选一互斥切换（共存时显示分段式 **默认操控引擎** 切换，`#233`）；常驻 `/wincu` 本地命令 |
| **工作方式与工具** | 桌面模式（少打扰）· 工具加载（全部） | 桌面模式支持少打扰 / 前台操作 / 虚拟机（Hyper-V、WSB、VirtualBox 7.2+、WinRM）；工具加载支持全部 / 常用 / 按需加载 / 自定义 |
| **网页与浏览器** | 浏览器连接扩展 `0.2.1`（开，推荐）· 远程调试连接（关）· 显示专用浏览器窗口（开）· 保留登录（关） | 分别为 Edge / Chrome / Firefox 提供扩展连接引导（含非默认目录官方 Firefox 检测 `#246`/`#247`）；**DSH 专用浏览器**支持 Chrome / Edge / Firefox（实验）/ Chrome++ 等自定义路径及指定网站登录隔离 |
| **接管提示与停止** | 边缘与提示条 / 鼠标高亮 / 缩小窗口 / 进度浮窗（均开）· 任务期间防止睡眠（关） | 支持预览、调整浮窗、锁定浮窗、自定义停止快捷键、原文 / AI 摘要与任务期间防止睡眠（仅阻止系统睡眠，允许息屏） |
| **更新与高级** | 自动检查更新（开）· 自动更新（关）· 可信构建目录 · 本机识别图标（关）· 操作经验 · 查看经验与工作流 · 配置其他 AI 客户端 | 检查 npm 更新、在标题栏一键安装并选择重启时间；管理会话级**可信构建目录**（`#240`/`#245`）、按需配置 OmniParser、管理工作流/配方/操作经验，以及按需通过可搜索 A–Z 选择器接入 多款 MCP 客户端（`#230`） |

#### 5.2 急停、人工交接与安全限制

- **随时急停**：键鼠接管期间按 `Esc` 立即中止；默认启用**物理角落急停**（光标停靠屏幕左上角 500 ms 阻断前台物理键鼠输入，移出自动恢复）。
- **忽略模拟 Esc**（`physicalEscOnly`，默认关闭）：在接管设置的“更多选项”中开启后，Windows 标记为模拟输入的 Esc 不再触发急停。部分远程桌面也会使用这类输入，请先设置并测试其他停止快捷键。
- **人工交接与隐私幕布**：登录、扫码或验证码等待不触发 90 秒工具超时，期间暂停截屏与页面读取；手动完成后点击 **我已完成，继续** 或运行 `/wincu resume`，经只读核对后恢复写入。
- **完全权限（Full Access）下仍默认生效的安全限制**（详见官网[安全模型](https://computeruse.win/zh/security/)与[安全说明](docs/wiki/safety.md)）：
  - **密码/OTP 人工盲接管与隐私幕布**：网页与桌面密码框、验证码框默认在派发前直接拦截并转交人工；若需在可控环境关闭或遇冷门软件误判，可在 **设置 → 电脑操控 → 高级 → 密码框保护与隐私幕布**（或密码类隐私幕布弹窗上的 **关闭隐私幕布**）为桌面与直连浏览器（CDP/BiDi）持久关闭，随时可重新开启（已登录日常浏览器的扩展端本地密码保护、读取脱敏与 UAC 仍生效）；
  - **DSH 宿主自身保护**：DSH 本地 Web 地址与宿主窗口默认硬拒绝（Full Access 与普通审批均不豁免）；在 DSH 宿主模式下若需调试验收 DSH 自身界面，可在 **设置 → 电脑操控 → 高级 → 允许操作 DSH 自身界面** 手动持久开启；
  - **桌面高危 `hardGate`**：拒绝 `Ctrl+Alt+Delete` 与 NTFS ADS 启动；对下载/临时目录可执行程序、管理宿主、`Shift+Delete`、未保存窗口 `Alt+F4` 与破坏性终端命令强制确认；
  - **污点隔离、记忆审批与密钥外流拦截**：CaMeL 跨源/多跳污点、同源机密流向公开页、`batch.scopeEnvelope`、受污染会话写入经验或工作流（`WCU_MEMORY_WRITE_APPROVAL`）、密钥外流及桌面 OCR / 终端粘贴劫持均触发拦截；
  - **浏览器侧确认**：扩展 `0.2.0+` 权限审批、B 类 6 因子确认（含预选复选框提示）与调试栏点击取消后的持久锁不受完全权限豁免。

### 6. 典型用法

#### 6.1 示例提示词

> 打开浏览器，搜索「Windows UI Automation」，确认出现搜索结果，并总结核心要点。

> 从当前网页下载最新的月度报表 CSV，用本地 Excel 打开检查汇总行，保存后把修改后的文件回传到上传页面。

> 在记事本中输入「会议纪要」，再读取文本确认写入成功。

#### 6.2 工作流、站点配方与操作经验

- **生成工作流草稿与保存**：任务完成后点击回合汇总行 **生成工作流草稿**（或 `/wincu save-workflow`），生成不含输入明文的 v2 工作流草稿（自动关联 `$artifact:` 与参数槽位），核对后保存为工作流；回放时仅对只读导航步启用受控自愈，写操作遇页面变化立即停步。
- **站点配方与操作经验**：内置 7 个纯 JSON 免登录只读站点配方（含 GitHub、arXiv，支持本地检查配置）；操作经验默认 **说了才学**（可说「学一下」保存脱敏经验，写入受记忆防火墙校验，独立多客户端按 `WCU_HARNESS_ID` 隔离）。

### 7. 工具与浏览器

#### 7.1 工具与加载方案

共 **25 个操作工具 + 1 个管理入口 `tools`**（完整名 `windows_computer_use_<短名>`）：

| 类别 | 工具 |
|---|---|
| 连接与窗口 | `health` · `list_windows` · `launch_app` · `activate_window` · `move_window` · `close_window` |
| 控件与识别 | `snapshot` · `accessibility_tree` · `find` · `element_info` · `screenshot` · `ocr` |
| 鼠标与输入 | `click` · `double_click` · `move` · `drag` · `scroll` · `type_text` · `keypress` · `focus` · `invoke` · `set_value` |
| 等待、批处理与管理 | `wait_for` · `wait` · `batch` · `tools` |

**在一个窗口里连续操作**。用 `batch` 一次执行 1–20 步，例如筛选任务再选中一项、切换页签对比数据、等分析完成再查看结果。`expect` 可以等控件就绪并读取当前值，`target.within` 用来区分不同区域的同名按钮。中断后先看哪些步骤已完成。提交、发送、删除和支付请单独执行。[操作示例](docs/wiki/mcp-tools.md#desktop-batch-examples) · [查文件大小](docs/wiki/mcp-tools.md#file-explorer-example) · [填写并核对表单](docs/wiki/mcp-tools.md#desktop-form-example)

支持 **全部 / 常用 / 按需加载 / 自定义**（默认全部 26 项；常用 12 项；按需加载先载 1 项管理入口）。完整参数见 [MCP 工具参数](docs/wiki/mcp-tools.md)、[工具加载](docs/tool-context.md) 和 [应用差异矩阵](docs/wiki/app-technology-matrix.md)。

#### 7.2 浏览器通道

传入 `browserTab` 即可用同一套工具操作网页。**路由顺序**：已连接的本地浏览器（扩展优先于远程调试）→ 未连接时自动切换至 **DSH 专用浏览器**。

- **浏览器连接扩展 `0.2.1`（推荐）**：从 [Edge 加载项商店](https://microsoftedge.microsoft.com/addons/detail/jjoeekfcdjepbhjbkfaepdjoaihdnkga?hl=zh-CN)、[Chrome 应用商店](https://chromewebstore.google.com/detail/gkkafiaamdmjfffnegnineckhabkbmgp?hl=zh-CN)或 [Firefox 附加组件商店](https://addons.mozilla.org/zh-CN/firefox/addon/computer-use-win/)（Firefox 142+，`0.2.1` 已上线）安装。商店不可用时，在「本地浏览器 → 装不了扩展？查看备用办法 → 安装到」选择浏览器。Edge 和 Chrome 加载扩展文件夹，Firefox 临时载入 `manifest.json`，重启后需重新载入。另可使用 [GitHub Releases](https://github.com/Yu-tao-Li/dsh-computer-use-win/releases) 离线包。远程调试连接单独设置。支持三档权限（严格单标签 / 平衡任务借用 / 受信常用站点）与 `#178` 同源会话授权、跨会话标签页占用提示（`0.2.1`）、富文本与现代前端组件操作、侧栏管控（Chrome / Edge 含示范录制，Firefox 含实时任务 / 资料库 / 权限与诊断）、借用最多 20 个标签页且不关闭用户自有标签页，以及多会话/多客户端自动连接。
- **DSH 专用浏览器**：默认使用临时空白配置（蓝框窗口，退出清空），可按需开启「保留网站登录」（全站 / 单站白名单隔离 / 白名单共用 OAuth），也支持实验性 [Firefox WebDriver BiDi](docs/browser-bidi.md) 与 Chrome++ 等自定义路径（见[浏览器排错](docs/browser-setup.md)）。

### 8. 常见问题与隐私

#### 8.1 常见排查

- **安装或升级后未生效？** 右键托盘选 **退出** 后重开 DSH Desktop；独立客户端运行 `npm install -g dsh-computer-use-win@latest` 后重启对应客户端。
- **DSH `0.3.0-rc.3+` / `0.3.0-rc.5` 下和官方内置电脑操控如何选择？聊天模式（Chat）为什么看不到操控工具？** 单次对话中 **CUWin 插件** 与 **DSH 官方** 需**二选一**，不可同时启用；点击输入框旁的对话操控开关即可一键切换（自动隐藏未选引擎的工具与提示词，不修改官方配置）。另请注意，DSH `0.3.0`（含 `0.3.0-rc.3`–`0.3.0-rc.5`）内置的「聊天（Chat）」预设仅开放联网搜索工具，使用电脑操控请切换到标准 / 创造等 Agent 模式。
- **扩展无法连接？** 点设置页顶部 **服务状态 → 展开详情**、在对话运行 `/wincu doctor`（连接诊断），或在终端运行 `wcu-settings doctor`（本机环境检查）/ `wcu-install doctor`（客户端配置检查）：`v0.7.1` 已修复管理员权限主服务与普通权限浏览器扩展宿主的同用户命名管道 `EACCES` 拒连（`#187`），若仍报 `PIPE_ACCESS_DENIED` 可按连接诊断第 2 层提示用同一普通用户账号重开浏览器和客户端；连接已锁定时在扩展弹窗解除锁定；断连点「立即重连」；便携版浏览器需在设置页注册自定义路径。
- **提示数据目录不是「私有 NTFS 目录」（`[WCU-ACL]`，[#180](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/180) / [#208](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/208) / [#219](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/219)）或 WSL2 配置？** 展开查看命令：

  <details>
  <summary>展开：[WCU-ACL] 私有目录权限排查（#180 / #208 / #219）与 WSL2 配置</summary>

  **`[WCU-ACL]` 私有 NTFS 目录检查与权限边界**：日志与连接诊断第 2 层会标出违规规则来源（`inherited` / `explicit`）、权限及主体/SID 标记（如 `S-1-5-11 (Authenticated Users)`、`S-1-1-0 (Everyone)`、`S-1-5-32-545 (BUILTIN\Users)`、`[local group: CodexSandboxUsers]`、`[local group SID]`、`[account SID]` 或 `[unresolved SID]`）。除自定义 `DSH_HOME`（尤其是新建的非系统盘 NTFS 卷）会从卷根默认继承 `Authenticated Users` / `Users` 外，本机沙盒工具（如 OpenAI Codex Windows Sandbox）也可能在 `%USERPROFILE%\AppData` 上挂入 `CodexSandboxUsers` 组的继承读取权限（`RX`），导致其下的 CUWin 数据目录一并继承该规则。**严禁白名单 `CodexSandboxUsers` 或其他非受信任主体（即使仅为只读 `RX` 也不能豁免）**：该目录存放浏览器桥接命名管道的 32 字节 HMAC 密钥（`browser-host\secret`），任何额外读取授权都可能让沙盒/同机其他账户读取密钥并伪造或劫持本地桥接认证。若宿主因此未能注册 `com.dsh.computer_use`，浏览器扩展本身无法读取宿主进程内报错而仅显示 `native_host_missing`，请在 DSH **服务状态 → 展开详情 → 扩展本地连接**（连接诊断第 2 层）、`wcu-settings web`（环境检查）、`wcu-settings doctor` 或宿主日志核对具体 `[WCU-ACL]` 原因。

  **安全红线边界与处理方式**：
  1. **首次自建**：插件**首次自建** CUWin 数据目录时，直接原子设置私有受保护 DACL（仅授予当前用户、`SYSTEM`、`Administrators` 并断开继承，绝不修改父目录 `AppData` 或用户目录权限）。
  2. **已有目录绝不静默修改**：对**已存在**的目录，插件**绝不静默自动修改** ACL。若因继承权限（如 `CodexSandboxUsers`）被阻止，你可以在 DSH **连接诊断**第 2 层或独立 Web 设置页（`wcu-settings web`）的 **环境检查**中，点击需显式二次确认的 **「重设数据目录权限」** 按钮，仅将 CUWin 数据目录自身权限收紧为仅当前用户、`SYSTEM` 与管理员（`Administrators`）可访问（移除 `CodexSandboxUsers` 等其他用户组的继承授权后，Codex 沙箱等被移除授权的工具将无法再读取该目录；执行前严格校验精确预期路径、零重解析点/符号链接/硬链接与所有者归属，绝不修改父目录 `AppData`、用户目录或卷根）；如检测到 `[unresolved SID]`，请先确认它不是离线域账户再确认重设。DSH 会重试桥接注册。独立 Web 设置页只修复目录权限，之后请重启 MCP 服务再检查连接。
  3. **手工核对与迁移**：你也可以继续在 **PowerShell 或 cmd**（勿用 Git Bash / MSYS，以免路径与参数被自动改写）先做只读核对，确认真实路径、所有者及继承源（切勿单凭盘符推断 ACL）：

  ```powershell
  icacls "<你的插件数据目录>"
  ```

  如需迁至未挂额外组授权的用户私有 NTFS 目录，可迁移 `DSH_HOME` 或插件数据；若需留在原目录手工移除某条继承授权（例如从 `AppData` 继承的 `CodexSandboxUsers`），**只针对 CUWin 插件数据目录本身操作，切勿修改父目录 `AppData`、`%USERPROFILE%` 或卷根以免破坏沙盒或其他软件**：先备份 ACL 并确认主体身份与影响范围（注意：`[unresolved SID]` 也可能是离线域账户而非已删除账户；`icacls /inheritance:d` 会将继承项复制为显式项后再仅移除目标额外授权，`icacls /remove:g` 会移除该 SID 的全部授权，勿盲用 `/inheritance:r`、`/T`、`/reset`）。若仅清理已确认删除账户的某条显式 `Allow` 规则，按精确显式 `Allow`、SID、权限掩码与继承/传播标志唯一匹配后经 `.NET` `FileSystemSecurity.RemoveAccessRuleSpecific`（配合 `AccessControlSections::Access`）移除，遇歧义立即停步，改后复核其他 `Allow`/`Deny` 规则未变，再点击连接诊断「修复本地连接配置」或重启客户端触发重新注册。

  **WSL2 浏览器配置**：Windows 命名管道无法跨 WSL2 边界。建议在 WSL2 内安装 Linux 版 Chrome / Edge，或在 Windows `%USERPROFILE%\.wslconfig` 写入后运行 `wsl --shutdown` 并启用远程调试连接（可在连接诊断的 **WSL2 专项诊断** 中检查）：

  ```ini
  [wsl2]
  networkingMode=mirrored
  ```

  </details>
- **常见错误码**：`WCU_ENGINE_BUSY`（当前回合正在执行，待本轮结束后再切换引擎）；`ELEVATED_TARGET_DENIED` / `WCU_SECURE_DESKTOP_BLOCKED`（目标为管理员窗口或锁屏，需手动处理）；`DESKTOP_PASSWORD_FIELD_BLOCKED` / `HIGH_RISK_CLASS_A`（密码/验证码保护，手动输入后继续）；`WCU_TAINT_ESCALATION_APPROVAL` / `WCU_MEMORY_WRITE_APPROVAL` / `WCU_SCOPE_ENVELOPE_VIOLATION`（污点/记忆/作用域拦截，核对后决定）；`*_LOOP_CIRCUIT_BREAKER`（无变化循环熔断）；`WCU_TARGET_MODAL_BLOCKED` / `BROWSER_OS_DIALOG_OPEN`（模态弹窗或文件框阻塞）。
- **反馈问题**：点击连接诊断的 **复制排障摘要** 获取脱敏摘要，或点设置页右上角 **反馈问题** 导出脱敏 TXT 附入 GitHub Issue。

#### 8.2 数据与隐私

- **本地执行**：UI 读取、OCR、截图与输入均在你选定的 Windows 桌面完成，是否发送至远程模型取决于你的客户端与模型设置。
- **无统计、不存明文**：扩展 `0.2.0–0.2.1` 不加载远程或动态 JS、不接入无痕窗口、无统计与广告（见[扩展隐私说明](docs/browser-extension-privacy.md)）；工作流与经验不含输入明文且按 `WCU_HARNESS_ID` 本地隔离；更新检查仅按包名查询 npm `latest`。

### 9. 文档与开发

- **官网**：[computeruse.win](https://computeruse.win) · [快速开始](https://computeruse.win/zh/start/) · [多端接入向导](https://computeruse.win/zh/integrations/) · [在线文档](https://computeruse.win/zh/docs/) · [安全模型](https://computeruse.win/zh/security/) · [更新日志](https://computeruse.win/zh/changelog/)
- **仓库文档**：[多端配置文档](docs/multi-harness.md#%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87) · [Wiki](https://github.com/Yu-tao-Li/dsh-computer-use-win/wiki) · [设置与停止](docs/computer-use-settings.md) · [扩展隐私](docs/browser-extension-privacy.md) · [工具参数](docs/wiki/mcp-tools.md) · [架构说明](docs/wiki/architecture.md) · [安全说明](docs/wiki/safety.md) · [CHANGELOG](CHANGELOG.md) · [参与贡献](CONTRIBUTING.md)
- **本地开发与测试**：独立 MCP 服务无第三方运行时依赖；运行 `npm ci && npm test` 可执行 **280+ 套隔离回归测试**（不发送真实键鼠输入，不修改本机配置）。

MIT 许可，基于 [cgissing/windows-computer-use](https://github.com/cgissing/windows-computer-use) 衍生；开源项目、社区插件与学术研究致谢见 [THIRD_PARTY.md](THIRD_PARTY.md)。

[官网 computeruse.win](https://computeruse.win) · [插件市场](https://awesome-dsh-plugin.com) · [发布记录](https://github.com/Yu-tao-Li/dsh-computer-use-win/releases) · [反馈问题](https://github.com/Yu-tao-Li/dsh-computer-use-win/issues) · [返回中文顶部 ↑](#zh-top)

---

## Star 趋势 / Star History

<a href="https://www.star-history.com/#Yu-tao-Li/dsh-computer-use-win&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Yu-tao-Li/dsh-computer-use-win&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Yu-tao-Li/dsh-computer-use-win&type=Date" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=Yu-tao-Li/dsh-computer-use-win&type=Date" />
  </picture>
</a>
