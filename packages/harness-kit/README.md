# dsh-computer-use-win-harnesses (`wcu-install`)

Optional multi-client MCP setup kit for [dsh-computer-use-win](https://github.com/Yu-tao-Li/dsh-computer-use-win) (Windows Computer Use).

- **Opt-in & separate from DSH**: Installing `dsh-computer-use-win` inside DeepSeek Harness (DSH) never installs this kit or modifies any other AI client on your machine.
- **Same global npm prefix**: Install both packages globally in the same prefix so `wcu-install` resolves the sibling `dsh-computer-use-win` runtime (`mcp/server.mjs`) cleanly.
- **22 curated config targets**: 7 single-schema standard JSON safe-merge targets (`cursor`, `gemini-cli`, `vscode`, `windsurf`, `cline`, `claude-code`, `claude-desktop`) and 15 honest `snippet_only` targets (`antigravity`, `openclaw`, `workbuddy`, `opencode`, `hermes`, `trae`, `qoder`, `zcode`, `kimi-code`, `autoclaw`, `lobsterai`, `kilocode`, `goose`, `copilot`, `codex`).
- **Removable after setup**: Uninstalling `dsh-computer-use-win-harnesses` never breaks already configured MCP entries (`wcu-mcp`) or standalone settings/recovery (`wcu-settings`).

## Quick Start

```powershell
# 1. Install the runtime and optional setup kit in the same global npm prefix (Node 22+)
npm install -g dsh-computer-use-win dsh-computer-use-win-harnesses

# 2. List and detect local clients
wcu-install list
wcu-install detect

# 3. Preview before writing (or generate an exact snippet for snippet_only targets)
wcu-install install antigravity --dry-run --json
wcu-install install cursor --dry-run --json
wcu-install install cursor

# 4. Optional Antigravity native plugin (external browser priority + settings launcher) & Web Settings UI
wcu-install plugin antigravity --dry-run
wcu-install plugin antigravity --prefer-external-browser on
wcu-install settings antigravity

# 5. Optional Antigravity operating skill template (read-only output)
wcu-install skill antigravity

# 6. Run diagnostics
wcu-install doctor
```

Full bilingual setup guide & AI prompts:
- [docs/multi-harness.md](https://github.com/Yu-tao-Li/dsh-computer-use-win/blob/v0.7.0/docs/multi-harness.md)
