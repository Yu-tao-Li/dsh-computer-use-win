# Browser Workflow Recording, External Browser Extension 0.1.2, Unified Learning & Timely Recall (`#125`, v0.6.9)

## 1. Overview & Goals

`dsh-computer-use-win` v0.6.9 adds structured browser workflow recording (across both the visible DSH dedicated browser and connected Chrome/Edge browsers via **Browser Connector extension `0.1.2`**), Chrome DevTools Recorder JSON import, local draft curation, guarded parameterized replay under `windows_computer_use_batch` (`testCase` discriminator), unified before/after learning (`experience.recent` session-isolated RAM traces + unified Settings **Learned** panel), and a timely recall loop (`mcp/learned-index.mjs` + `agent/pre-step`).

Core principles:
1. **Demonstrate once, save as local draft, confirm before saving, replay explicitly**: Recorded sessions and DevTools imports never auto-save or auto-run. They produce an unconfirmed local draft (`drafts/*.json`) that the user or caller reviews and explicitly promotes via `save_draft`.
2. **Preserve existing contracts**: All 26 `TOOL_NAMES` and 12 `LITE_TOOL_NAMES` in `mcp/catalog.mjs` remain unchanged. Existing `version: 1` desktop and browser test cases (`maxItems: 20`, `list`, `show`, `save`, `run`) remain 100% backward compatible.
3. **Zero raw secret or PII persistence**: Typed input values, passwords, one-time codes, raw `step.value` fields in DevTools exports, URL query strings, URL fragments, embedded URL credentials, screenshots, `innerHTML` dumps, and explicit-mode disk action traces are never stored in drafts, saved workflows, `learned-index.json`, LLM tool responses, or diagnostics logs.
4. **Same policy boundary as live actions (plus independent personal-browser gates)**: Replayed workflows never bypass `mcp/policy.mjs` URL guards, file upload approval, or high-risk confirmation gates; recording and replaying on a connected Chrome/Edge extension tab enforce separate browser-side consent and an independent non-skippable personal-browser confirmation gate.

---

## 2. Architecture

The workflow, learning, and recall subsystem spans eight coordinated modules:

- **`mcp/workflow-recorder.mjs`**: Single-tab recording engine attached explicitly to either a visible DSH dedicated browser (`tab.browser.source === 'agent' && tab.browser.headless !== true`) or an authenticated Chrome/Edge **Browser Connector extension `0.1.2`** tab (`tab.browser.source === 'extension'`, returning `WORKFLOW_EXTENSION_UPDATE_REQUIRED` on `0.1.1`), guarded by a synchronous `starting` lock. On DSH dedicated browser tabs it generates a per-recording random `recordToken` nonce and isolated world `wcu_recorder_<prefix>`, resolves `mainFrameId` via `Page.getFrameTree`, fails closed (`WORKFLOW_ISOLATION_UNAVAILABLE`) if `Page.createIsolatedWorld` or `Runtime.addBinding({ executionContextName })` is unavailable, enforces top-frame `executionContextCreated` (`frameId === mainFrameId && isDefault === false`) and `e.isTrusted === true`, verifies `payload.token === recordToken` and registered `executionContextId`, and guards popup tabs (`Target.targetCreated` -> `manual_barrier`). On extension `0.1.2` tabs it delegates to the extension's static MV3 `DSH.recordStart`/`DSH.recordStop` commands and consumes strictly whitelisted `DSH.recordingEvent`, `DSH.recordingNavigated`, and `DSH.recordingStopped` notifications without sending arbitrary JS over the native messaging pipe. Across both paths it suppresses click-triggered duplicate navigations as `wait_for`, never falls back to raw `tab.title` or returns `title` from `start_record`, normalizes and decodes percent-encoded URL path segments before redaction (converting unsafe/malformed/double-encoded navigation URLs into `UNSAFE_NAVIGATION_URL` `manual_barrier` steps), attaches per-step `expectedRoute`, assigns strictly neutral parameter keys (`field_1`, `field_2`, ...) keeping `labelHint` local-only, marks recorded clicks and `Enter` submissions as `risky: true`, emits strictly field-whitelisted draft summaries (`summarizeDraft` / `listDrafts`), and persists local unconfirmed drafts.
- **`extension/` (`manifest.json` `0.1.2`, `sw.js`, `tab-access.js`, `debug-policy.js`, `page-operations.js`, `popup.html`, `popup.js`, `popup-update.js`)**: Zero new browser permissions and zero generic `Runtime.evaluate`/`Runtime.callFunctionOn` over native messaging. Advertises `workflowRecording: 1` and `workflowReplay: 1` on `hello`. Uses a completely separate per-tab recording consent table (`recordPending` / `recordGranted`, `requireRecordTab` / `record-access-allow`) that never grants or reads normal tab control consent; enforces a positive-allowlist write fence (`assertNotRecording`) rejecting all automated tab/frame/target commands (`RECORDING_INPUT_BLOCKED`) while waiting for pre-existing in-flight commands; exempts actively recorded tabs from the 60s `IDLE_DETACH_MS` timer while enforcing a hard 15-minute maximum duration and stop-first teardown on cross-origin navigation, tab close, debugger cancel, native disconnect, or popup **Stop recording** (`REC` red badge). Provides static replay helpers (`DSH.workflowResolveSelector`, `DSH.workflowInspectInput`, `DSH.workflowInspectClick`) with `exactKeys` and `documentVersion` TOCTOU checks, and supports staged `0.1.1 -> 0.1.2` unpacked extension updates via `popup-update.js`.
- **`mcp/devtools-importer.mjs`**: Strict validator and converter for Chrome DevTools Recorder JSON exports (`title`, `steps <= 100`, nesting depth `<= 32`, rejecting UNC/`file://`/non-regular files). Invoked locally through the trusted CLI (`scripts/workflow-local.mjs`)—never accepting raw JSON or file paths directly from the model. Discards raw `step.value` text immediately before storing the sanitized draft, maps inputs to neutral parameter keys (`field_1`, `field_2`, ...), attaches per-step `expectedRoute`, marks all imported clicks and `Enter` keystrokes as `risky: true`, rejects non-Enter or modifier keystrokes (`WORKFLOW_IMPORT_UNSUPPORTED_STEP`), rejects multi-segment selector chains lacking a single-element selector, rejects `waitForExpression`, iframe `frame`, and non-main `target` steps, handles same-target `assertedEvents` navigation waits safely, and outputs a local unconfirmed draft.
- **`mcp/workflow-refs.mjs` & `scripts/workflow-local.mjs`**: Trusted local reference store (`0600` files under `<testCaseDir>/refs/`, single-use, TTL-bound, profile-bound) and user-invoked local CLI (`scripts/workflow-local.mjs`; no unverified HTTP minting route is exposed in 0.6.9). Issues opaque short-lived references (`importRef` for DevTools imports, `valuesRef` bound to `workflowName + digest + profile` and rejecting sensitive keys, and `intentRef` for standalone `start_record`/`save_draft` authorization) so raw Recorder JSON, arbitrary local file paths, and runtime input values never cross the model boundary.
- **`mcp/test-cases.mjs`**: Unified workflow store and executor supporting both `version: 1` (`caseStepSchema`, 1–20 steps, retaining inline `values` compatibility) and `version: 2` (`kind: 'browser_workflow'`, 1–100 steps, canonical `computeWorkflowDigest` SHA-256 `digest` integrity), optional workflow metadata (`aliases`, `disabled`, `needsRecheck`, `lastRunAt`, `lastSuccessAt`, `lastFailureReason`, `updatedAt`) kept outside `computeWorkflowDigest`, single-read `saveDraftAsWorkflow` reusing the verified draft snapshot, strict whitelisted `summarizeWorkflowForModel` for v2 `show`, structured origin + path-segment route drift verification after `navigate` and before interactive steps (preventing `/intended` vs `/different` and `/intended` vs `/intended-evil` collisions), multi-candidate selector conflict rejection (halting without returning raw `selector` strings to the model), live DOM sensitivity inspection (via CDP on DSH tabs or static `DSH.workflowInspectInput` on extension `0.1.2` tabs), unconditional live DOM click risk checks on any non-risky click (halting cleanly with `WORKFLOW_MANUAL_BARRIER`), `recordWorkflowOutcome` with digest identity guard (auto-flagging `needsRecheck` on drift/missing target/barrier failures while forbidding model tools from clearing `needsRecheck` or toggling `disabled`), and `executeBrowserWorkflow` (hard-rejecting model-supplied inline `values`/`valuesPath` on v2 and disabled workflows with `WORKFLOW_DISABLED`).
- **`mcp/learned-index.mjs` & `mcp/dsh-plugin.mjs`**: Rebuildable local metadata index (`learned-index.json`, version 2) containing only safe matching metadata and keywords (zero raw note prose, zero raw workflow selectors, zero unescaped `{{`/`}}`). Validates `sourceStamp` on read and re-verifies every candidate against authoritative disk files before injection so deleted/disabled items never revive. On turn 1 (before the first LLM call), `agent/pre-step` extracts only claimed human `role: 'user'` messages (`source.kind === 'user'`) and appends a low-trust plugin user message (`source: { kind: 'plugin', plugin: 'windows-computer-use', form: 'recall' }`) only when 1–3 candidates match, while `system-prompt/assemble` injects only a fixed static recall hint (`interpolate: false`, zero free text).
- **`mcp/server.mjs` & `mcp/experience-learner.mjs`**: Routes `batch.testCase` operations (`list`, `show`, `list_drafts`, `discard_draft`, `import_devtools`, `save_draft`, `stop_record`, `start_record`, `save`, `run`) and `batch.experience` operations (`list`, `save`, `forget`, `recent`). Maintains host-signed `_wcuTraceScope` (`sessionId`, `turn`, HMAC `sig`) session-partitioned RAM-only redacted action traces (zero disk traces in `explicit` mode, TTL 15m, max 40 entries/session, max 16 sessions) so after-the-fact 「学一下」 can summarize the current session without cross-session leakage. Attaches matching enabled `savedWorkflows` during first-observation `attachExperience` (deduped per turn, even when `learningMode === 'off'`). Hardens local Settings HTTP `/dsh-computer-use-win/api/experience` (strict loopback `remoteAddress` + loopback `Host` + cross-site/proxy header rejection + `revision`/`digest` conflict checks) to manage both learning notes and saved workflows (aliases, enable/disable, human `已复验` clear, two-step inline delete).
- **`mcp/diagnostics.mjs` & `mcp/policy.mjs`**: Redacts `importRef`, `valuesRef`, `intentRef`, `values`, `valuesPath`, `devtoolsJson`, `devtoolsPath`, `draftId`, `_wcuTraceScope`, and URLs in diagnostics exports; signs `_wcuTraceScope` on the host and rejects caller-supplied `_wcuTraceScope`; uses single-pass `prepareApprovalCheck` to produce both approval prompts and `gated` snapshots from one read; enforces non-skippable `WCU_APPROVAL_REQUIRED` before executing risky v2 workflows, `start_record` (dedicated or extension), `save_draft`, and **all** extension personal-browser workflow replays (binding `personalReplay: true`, `browserSource: 'extension'`, `tabKey`, `browserKey`, `connectionId`, `tabOrigin`, `digest`, and `riskySteps`, even when the workflow has zero risky steps).

---

## 3. Lifecycle State Machine

```text
idle ──(start_record on visible DSH agent tab OR extension 0.1.2 tab + recording consent)──▶ recording
recording ──(stop_record / popup Stop / cross-origin / 15m timeout / tab or browser closed)──▶ draft (unconfirmed JSON in drafts/)
idle ──(import_devtools)────────────────────────────────────────────────────────────────────▶ draft (raw values stripped)
draft ──(discard_draft)─────────────────────────────────────────────────────────────────────▶ idle (draft deleted)
draft ──(save_draft + name + schema)────────────────────────────────────────────────────────▶ saved (case-<name>-<hash>.md)
saved ──(run + name + runtime values + approval [+ personalReplay gate on extension])───────▶ running ──▶ saved (run summary + needsRecheck tracking)
```

### State Invariants
- **`idle -> recording`**: Permitted when `browserTab` resolves to either: (1) an open tab of the DSH dedicated browser (`source === 'agent'`) running with a visible window (`headless !== true`), or (2) an open tab of a connected Chrome/Edge browser running **Browser Connector extension `0.1.2`** (`source === 'extension' && workflowRecording >= 1`), after both DSH host confirmation (`start_record`) and the extension's separate per-tab recording consent (`record-access-allow`). Raw remote-debugging user tabs (`source === 'user'`) are rejected (`WCU_POLICY_DENIED`); headless agent tabs are rejected (`WORKFLOW_RECORDING_REQUIRES_VISIBLE_BROWSER`); extension `0.1.1` tabs return `WORKFLOW_EXTENSION_UPDATE_REQUIRED`.
- **`recording`**: Single active recording session at a time. `BrowserLane.setRecordingActive(tabKey, true)` prevents `closeIdleAgent()` and `releaseExtensionTab()` from tearing down or releasing the tab while the user demonstrates the workflow. On extension `0.1.2`, a positive-allowlist write fence blocks all AI tab/frame/target commands (`RECORDING_INPUT_BLOCKED`), exempts the active tab from the 60s idle-detach timer, enforces a hard 15-minute maximum duration, and displays a visible red `REC` badge with a popup **Stop recording** control. `BrowserLane.registerRecordingCleanup(tabKey, fn)` ensures bindings, scripts, and extension recording state are torn down if the tab or browser closes mid-recording.
- **`recording -> draft`**: `stop_record` (or extension auto-stop on cross-origin/tab close/debugger cancel/popup stop) revokes recording state & consent first, removes bindings/new-document scripts (or issues `DSH.recordStop`), unsubscribes listeners, clears `setRecordingActive`, and writes an unconfirmed draft file under `<testCaseDir>/drafts/<draftId>.json`.
- **`draft -> saved`**: Only `save_draft` promotes a draft into a runnable workflow file (`case-<slug>-<sha256>.md`) in `<testCaseDir>` and refreshes `learned-index.json`. Callers can supply a confirmed `name`, optional `description`, `replace: true`, and optional `stepIndices` / `parameters` overrides. Once promoted, the draft file is removed.

---

## 4. `batch.testCase` Schema & v1 / v2 Compatibility

The existing `testCase.operation` discriminator is extended without altering top-level MCP tool names:

| Operation | Requires `browserTab` / Target | Purpose |
|---|---|---|
| `list` | No | List saved `version: 1` and `version: 2` workflows |
| `show` | No | Inspect saved workflow metadata and steps (redacted) |
| `save` | Yes (target window or tab) | Save `version: 1` workflow (1–20 steps, ending in `expect`/`expectText`) |
| `run` | `v1`: Yes; `v2`: Explicit `browserTab` required | Replay saved workflow (`v1`: inline `values`; `v2`: single-use trusted `valuesRef`) |
| `start_record` | Yes (`browserTab` on visible DSH browser or extension `0.1.2`) | Begin single-tab recording (requires host confirmation or trusted `intentRef`, plus separate per-tab recording consent on extension tabs) |
| `stop_record` | Optional (defaults to active recording tab) | Stop recording and create local draft |
| `list_drafts` | No | List unconfirmed local drafts (whitelisted metadata only) |
| `discard_draft` | No | Delete a draft by `draftId` |
| `save_draft` | No | Promote `draftId` into a named `version: 2` saved workflow (requires host confirmation or trusted `intentRef`) |
| `import_devtools` | No | Import DevTools Recorder recording via single-use trusted `importRef` |

### `version: 1` vs `version: 2` Definitions
- **`version: 1`**: Existing desktop/browser assertion-driven workflows (`caseStepSchema`, 1–20 steps, actions `click | invoke | set_value | expect | expectText | clickText`, SHA-256 target identity). Unchanged.
- **`version: 2`** (`kind: 'browser_workflow'`): Parameterized browser workflows (1–100 steps) with `target: { kind: 'browser', origin, titleHint? }`, `source: 'recorded' | 'devtools'`, `parameters[]`, `hasRiskySteps`, optional `viewport`, and typed step primitives:
  - `navigate`: `{ type: 'navigate', urlTemplate, origin }`
  - `click`: `{ type: 'click', selector, fallbackSelectors?, clickCount?, textHint?, risky?, riskReason? }`
  - `set_value`: `{ type: 'set_value', selector, fallbackSelectors?, inputKey, inputType, sensitive?, required?, risky?, riskReason? }`
  - `wait_for`: `{ type: 'wait_for', selector?, fallbackSelectors?, urlPrefix?, timeoutMs? }`
  - `keypress`: `{ type: 'keypress', key: 'Enter', risky?, riskReason? }`
  - `manual_barrier`: `{ type: 'manual_barrier', reason: 'CAPTCHA', selector? }`

---

## 5. Semantic Selector Priority & Drift Strategy

### Selector Extraction Ranking
During recording, the page observer ranks candidate selectors deterministically and emits primary `selector` plus up to 3 `fallbackSelectors` (each bounded to 300 characters):
1. **Explicit test attributes**: `[data-testid="..."]`, `[data-test="..."]`, `[data-cy="..."]` when matching a single unique element in the document.
2. **Stable non-dynamic `id`**: `#<escaped-id>` when unique and free of autogenerated/UUID/framework-ephemeral patterns (long hex runs, UUIDs, `ember*`, `react-*`, `:r*:`, `mui-*`, `radix-*`, pure digits).
3. **Accessible semantic locator**: `[aria-label="..."]` (optionally scoped by tag or `[role="..."]`) or `[name="..."]` on form controls when unique.
4. **Bounded relative CSS path**: Up to 4 ancestor segments using tag names, stable non-hashed classes, and `:nth-of-type(...)`.

### Replay Drift & Uniqueness Guards
During `run`:
1. **Origin check**: Before executing interactive steps (`click`, `set_value`, `wait_for`, `keypress`), the runner checks the tab's current origin against `step.expectedOrigin || data.target.origin`. On mismatch, replay halts immediately with `WORKFLOW_PAGE_DRIFT`.
2. **Unique element resolution**: Primary `selector` and `fallbackSelectors` are resolved in order via `BrowserLane.getBackendNodeForSelector` (or CDP `Runtime.evaluate` + `DOM.describeNode`). Only a unique match (`count === 1`) is accepted. Missing or ambiguous targets across all candidates halt replay with `WORKFLOW_TARGET_NOT_FOUND` rather than clicking blindly.
3. **Manual barriers**: Any `manual_barrier` step (such as a recorded CAPTCHA) halts replay with `WORKFLOW_MANUAL_BARRIER` so the user completes verification manually.

---

## 6. DevTools Recorder JSON Import Rules

`mcp/devtools-importer.mjs` enforces strict schema and safety rules:
- **Structure**: Requires an object (or valid JSON string, or local file via `devtoolsPath`) with non-empty string `title`, `steps` array (`1 <= steps.length <= 100`), and JSON nesting depth `<= 32`. Structural violations fail with `WORKFLOW_IMPORT_INVALID`.
- **Iframe & non-main target rejection**: Any step or `assertedEvent` carrying a `frame` selector fails immediately with `WORKFLOW_IMPORT_UNSUPPORTED_FRAME`; any step or `assertedEvent` with `target !== 'main'` fails with `WORKFLOW_IMPORT_UNSUPPORTED_STEP`.
- **Expression rejection**: `waitForExpression` fails immediately with `WORKFLOW_IMPORT_UNSUPPORTED_STEP` so arbitrary JavaScript is never stored or evaluated.
- **Step mapping**:
  - `navigate`: Query string, hash fragment, embedded credentials, and token-like path segments are stripped (`origin + pathname`, tokens replaced with `/:token`).
  - `click` / `doubleClick`: Extracts CSS, `aria/`, and bounded `text/` selectors (`pierce/`, `xpath/`, and multi-segment chains lacking a single-element selector are rejected); sets `risky: true` on submit/payment/order/send/delete/confirm controls; same-target `assertedEvents` navigation assertions map to safe `wait_for` checkpoints without duplicate navigation.
  - `change`: **Always discards `step.value`** and synthesizes a unique parameterized `inputKey` (flagging `sensitive: true` for password/OTP/token/payment-card fields).
  - `waitForElement`: Maps to `wait_for` with selector and clamped `timeoutMs`.
  - `setViewport`: Recorded as non-interactive `viewport` draft metadata.
  - `keyDown` / `keyUp`: Coalesces `keyDown(Enter)` + `keyUp(Enter)` into `{ type: 'keypress', key: 'Enter', risky: true, riskReason: 'enter_keypress_submit' }` without double-submitting; rejects non-`Enter` or modifier-chord keystrokes with `WORKFLOW_IMPORT_UNSUPPORTED_STEP` so secrets or unintended shortcuts are never silently dropped or replayed.
- Output is always an unconfirmed local draft requiring `save_draft` before replay.

---

## 7. Confirmation Gate Semantics (`risky: true` + `policy.mjs`)

High-impact actions are flagged `risky: true` during both live recording and DevTools import when targeting form submissions (`form submit`, `button[type="submit"]`, `input[type="submit"]`, `Enter` `keypress`) or controls matching confirmation/transactional keywords (`submit`, `pay`, `order`, `buy`, `purchase`, `checkout`, `send`, `delete`, `remove`, `transfer`, `confirm`, `publish`, `提交`, `下单`, `支付`, `付款`, `发送`, `删除`, `确认`, `购买`, `转账`, `发布`).

During `run`:
1. `mcp/policy.mjs` (`classifyOperation`) inspects saved workflow risk metadata and canonical `computeWorkflowDigest` synchronously via saved `.md` definition without reading or exposing `args.testCase.values` or `valuesPath`, and checks the target tab's authoritative source/connection state.
2. If any step is flagged `risky: true`, OR if the target tab is a connected personal browser (`browserSource === 'extension'`), `classifyOperation` returns `{ kind: 'ask', reason: 'WCU_APPROVAL_REQUIRED: ...' }`, prompting the user via DSH's non-skippable host approval gate (`isWorkflowGate = true`) and minting a single-use `_wcuApproval` token binding the exact call arguments, canonical `digest`, 0-based `riskySteps` indices, and (for extension tabs) `personalReplay: true`, `browserSource: 'extension'`, `tabKey`, `browserKey`, `connectionId`, and `tabOrigin`.
3. `mcp/server.mjs` verifies and consumes `_wcuApproval` via `consumeGrantSnapshot` (propagating signed `workflowDigests`, `workflowSteps`, and `personalReplay` bindings without re-reading disk) and enforces `tab.browser.source === 'agent'` or authenticated `extension` `0.1.2` (`workflowReplay >= 1`, returning `WORKFLOW_EXTENSION_UPDATE_REQUIRED` on `0.1.1`) with live `connectionId`/`browserKey`/`tabOrigin` matching the signed grant; `executeBrowserWorkflow` verifies the saved workflow `digest`, freezes a snapshot of `steps`, and enforces per-step authorization against the signed `workflowDigests` and `workflowSteps` before executing any `risky: true` `click` or `keypress`.
4. For `sensitive: true` `set_value` steps (or live DOM elements whose `type` is `password`/`hidden` or `autocomplete` indicates password/OTP/payment card — inspected in-extension via `DSH.workflowInspectInput` on extension tabs), replay **unconditionally** halts with `WORKFLOW_MANUAL_BARRIER` in `0.6.9` (even if `values` or `valuesPath` was supplied) so credentials are always entered manually.
5. Every replayed `navigate` and file upload continues through `assertBrowserUrl` and `assertUpload` without any bypass. On extension tabs, static `DSH.workflowResolveSelector`/`DSH.workflowInspectInput`/`DSH.workflowInspectClick` enforce `documentVersion` TOCTOU verification and `recordWorkflowOutcome` marks `needsRecheck: true` (guarded by `expectedDigest`) on drift/missing-target/manual-barrier failures.

---

## 8. Privacy & Redaction Threat Model

| Surface | Threat | Mitigation in v0.6.9 |
|---|---|---|
| Page listener | Main-world spoofing, subframe events, or synthetic DOM events | Fails closed (`WORKFLOW_ISOLATION_UNAVAILABLE`) without main-world fallback; runs in top-frame isolated world `wcu_recorder_<prefix>`, verifies `e.isTrusted === true`, attaches per-recording `recordToken` nonce, checks `executionContextId` against top-frame non-default contexts, rate-limits and size-bounds payloads; never accesses `.value`, `innerHTML`, or `tab.title`. |
| URLs | Session tokens or PII in `?query`, `#fragment`, `user:pass@`, or token paths | `sanitizeUrlForWorkflow` strips credentials, search, and hash and replaces JWT/hex/high-entropy/email path tokens and `/token\|reset\|auth\|code\|session\|verify\|invite\|key/` descendants with `/:token`. |
| Pre-model files | Secrets or UNC network leakage via `devtoolsPath` / `valuesPath` | Rejects UNC (`\\...`), `file://`, and non-regular files via `lstatSync` with bounded `<= 512 KiB` reads on the host without echoing file contents to the LLM or logs. |
| DevTools JSON | Plaintext `step.value` or non-Enter keystrokes in exported recordings | `devtools-importer.mjs` discards `step.value` before creating the draft and rejects non-Enter / modifier keystrokes rather than silently dropping them. |
| Replay outputs | Echoing runtime `values`, `verifyValue`, or sensitive inputs back to LLM | `executeBrowserWorkflow` and `server.mjs` strip `verifyValue` and project thrown errors strictly to safe error codes; `sensitive: true` or live password/hidden fields always halt with `WORKFLOW_MANUAL_BARRIER`. |
| Diagnostics & logs | `diagnostics.mjs` / `recordCall` retaining secrets | `describeArgs` redacts `values`, `valuesPath`, `devtoolsJson`, `devtoolsPath`, and `draftId`; `makeRedactor` scrubs URLs and tokens; `recordCall` logs only operation name and error code. |
| CAPTCHA / Popups | Automating anti-bot challenges or cross-tab popups | Detected CAPTCHA controls and `Target.targetCreated` popups emit `manual_barrier` and halt replay with `WORKFLOW_MANUAL_BARRIER`. |

---

Navigation waits accept the recorded destination if it has already loaded. They stop on an unexpected origin. Exact route checks preserve trailing and repeated slashes, reject unexpected live query/hash parameters, and re-check the route again before sending a click or writing a value. If a recorded address relies on a redacted path segment or stripped query/hash parameters, opening the address or acting on that route halts with `WORKFLOW_MANUAL_BARRIER` (keeping raw query/hash off disk). Recording also tracks SPA `Page.navigatedWithinDocument` transitions, serializes concurrent `stop()` calls into one draft, and rejects remote `file://` host authorities. Live sensitive input inspection reuses `isSensitiveFieldMeta` across `type`, `autocomplete`, `name`, `id`, `aria-label`, `placeholder`, and associated labels; DevTools import rejects non-primary click buttons and unimplemented `waitForElement` predicates instead of silently downgrading them.

## 9. Non-Goals & WSL2 Verification Boundary in v0.6.9

The following capabilities are intentionally outside v0.6.9 scope:
- Cross-tab popup recording and multi-tab workflow orchestration (recording attaches strictly to one explicit tab).
- Nested `<iframe>` / cross-origin frame recording or DevTools `frame` / non-main `target` step replay.
- Arbitrary JavaScript step evaluation (`waitForExpression`).
- Silent background recording on user personal browsers (`source: 'user'` raw remote-debugging tabs) or headless agent browsers; extension `0.1.2` recording always requires explicit host approval, separate per-tab popup consent, a visible `REC` badge, and a positive-allowlist write fence blocking AI input.
- Automatic replay scheduling without an explicit `windows_computer_use_batch` `testCase.operation: 'run'` call + explicit `browserTab`.
- Visual/screenshot-based recording or storing DOM snapshots/screenshots inside drafts.

In WSL2 verification, real Linux Chromium (`--remote-debugging-pipe`) and live `nat` networking (`natUnreachable`) are exercised directly inside WSL2 `Ubuntu-22.04`, whereas WSL2 `mirrored` loopback attach (`available` -> `connected`) and `notAllowed`/`timedOut`/`stale` transitions are verified via deterministic Windows-host test doubles without mutating host `.wslconfig`.
