# Windows Computer Use (`dsh-computer-use-win` `v0.7.0`)

This wiki documents `dsh-computer-use-win`, an open-source Windows desktop and browser MCP server for DeepSeek Harness (DSH) and 22+ Windows AI Harnesses (official website: [computeruse.win](https://computeruse.win/)). The runtime uses built-in Windows PowerShell 5.1 with no npm runtime dependencies.

- [Architecture](architecture.md): desktop UIA/MSAA, Raw BGRA OCR, Chrome/Edge Browser Connector (`0.1.2` live in stores; `0.2.0` submitted with this release), cross-lane synergy, multi-harness isolation, and DSH `0.3.0-rc.3` engine mutual exclusion.
- [MCP tools](mcp-tools.md): published tool contracts, parameters, `expectEffect`, `batch` (`collectObservations`, `parallel`, `precondition`, `scopeEnvelope`), workflows, and site recipes (`tools/list` is authoritative).
- [App technology matrix](app-technology-matrix.md): UIA/MSAA/COM/Qt provider differences across Win11 apps, Office/WPS, Electron, and pure-bitmap VM/RDP windows (`grid: "coords"`).
- [Safety](safety.md): non-bypassable `hardGate`, password/OTP takeover, CaMeL taint, memory firewall, artifact/path fences, and standalone / DSH `0.3.0` boundaries.
- [Historical macOS notes](mac-codex-computer-use.md): upstream design background, not a description of DSH internals.

Related guides in `docs/`:

- [Settings and stopping](../computer-use-settings.md): scene presets, Connection Doctor, DSH `0.3.0-rc.3` per-chat **CUWin Plugin / DSH Official** choice (mutually exclusive—choose one per chat), progress overlay, and VMs.
- [Multi-harness setup](../multi-harness.md): configuring Antigravity, Cursor, OpenClaw, Claude Code, Codex, and other Windows AI Harnesses with `wcu-install` and `wcu-settings web`.
- [Tool loading & context budget](../tool-context.md): All / Lite / Lazy / Custom presets and runtime observation compaction.
- [Browser Connector privacy](../browser-extension-privacy.md) and [Changelog](../../CHANGELOG.md).

Prefer scoped `outline` / UIA queries or browser controls before taking screenshots. Confirm state changes with `observeAfter`, `expectEffect`, or `wait_for`. DSH MCP bridges that register resources can expose this wiki; check the active host profile rather than assuming every client reads resource content automatically.
