// Iteration 5 Wave-11 (I5-W11) comprehensive regression suite:
// 1. [I5-R3 M3] RoleKV 3-tier observation classification (`TIER_EVIDENCE` / `TIER_EPHEMERAL_NAV` /
//    `TIER_ACTION_TRACE`), `formatEvidenceCompactedDigest(parsed, 560)` parity & redaction,
//    30-step & 50-step RoleKV workflows (`keepEvidence = 6`, single-slot 4000, pool 12000),
//    `<= ceil(steps/6)` KV-cache prefix stability, monotonic per-session `compactionEpoch`
//    (+ `compaction-epoch.json` persistence), and deterministically sorted Working Anchor keys
//    appended strictly at the tail of `messages`.
// 2. [I5-R5 P1-4] Live bug fix at `dsh-plugin.mjs:1581` (await async `getExtensionHostResult`),
//    unified Win11 Smart App Control `policy-blocked -> native: false` Node host auto-fallback
//    in `createSerializedExtensionHostController` (never abandoning browsers in `attemptedBrowsers`),
//    and `repair_native_host` refreshing `extensionHost.getResult()` + Doctor cache immediately.
// 3. [I5-R5 P0-2 & P2-8 + I5-R2 #5] `weixin` -> `win:wechat` normalization, `readActiveRecordingFile`,
//    and `getActiveRecording` + `getLocale: statusLocale` wired into `createHostWorkflowRoute`.
// 4. [I5-R4 Rank 4 & 6] Cold-start lazy `camel-taint.mjs` dynamic `import()` (proven not loaded
//    at module import time while keeping synchronous `createHostTaintBridge()` working),
//    `sessionOverrides` 512 LRU cap, and dead `WeakRef` sweep on `trackedSessions` & `trackedAgents`
//    whenever `size > 64`.
// Strictly headless; zero host GUI windows.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as dshPlugin from '../mcp/dsh-plugin.mjs';
import * as obsBudget from '../mcp/observation-budget.mjs';

const {
  EVIDENCE_DIGEST_MAX_CHARS,
  OBSERVATION_ROLE_TIERS,
  SESSION_OVERRIDES_MAX_ENTRIES,
  TIER_ACTION_TRACE,
  TIER_EPHEMERAL_NAV,
  TIER_EVIDENCE,
  WEAKREF_SWEEP_THRESHOLD,
  attachWorkingAnchorToDecision,
  bridgeConfig,
  buildCompactionWorkingAnchor,
  classifyObservationRole,
  compactHistoricalObservations,
  compactHistoricalObservationsWithAnchor,
  createBoundedSessionStore,
  createCompactionEpochStore,
  createHostDoctorProbes,
  createHostTaintBridge,
  createHostWorkflowRoute,
  createLazyTaintLedgerProxy,
  createRepairNativeHostHandler,
  createSerializedExtensionHostController,
  extractActiveAppHint,
  formatEvidenceCompactedDigest,
  readActiveRecordingFile,
  serializeWorkingAnchorDeterministic,
} = dshPlugin;

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const root = mkdtempSync(path.join(os.tmpdir(), 'wcu-iter5-w11-'));
const results = {};

function makeMockRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers ?? {};
      this.headersSent = true;
    },
    end(chunk) {
      if (chunk !== undefined) this.body += String(chunk);
      this.writableEnded = true;
    },
  };
}

function makeMockReq({ method = 'GET', url, headers = {}, body = '' } = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    method,
    url,
    headers: {
      host: '127.0.0.1:43120',
      origin: 'http://127.0.0.1:43120',
      'x-wcu-request': '1',
      'sec-fetch-site': 'same-origin',
      ...headers,
    },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      if (payload) yield Buffer.from(payload, 'utf8');
    },
  };
}

function makeToolPair(callId, toolShort, args, payload, { isError = false } = {}) {
  const fullName = `mcp__wincu__windows_computer_use_${toolShort}`;
  return [
    {
      role: 'assistant',
      tool_calls: [
        {
          id: callId,
          type: 'function',
          function: { name: fullName, arguments: JSON.stringify(args ?? {}) },
        },
      ],
    },
    {
      role: 'tool',
      tool_call_id: callId,
      name: fullName,
      ...(isError ? { isError: true } : {}),
      content: [{ type: 'text', text: JSON.stringify(payload) }],
    },
  ];
}

function makeNavSnapshot(step, { tool = 'snapshot', url, title } = {}) {
  return {
    role: 'tool',
    toolName: `mcp__wincu__windows_computer_use_${tool}`,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: true,
          action: tool,
          tab: { url: url ?? `https://portal.example.test/nav/${step}?session=nav_secret_${step}#frag_${step}`, title: title ?? `Nav Step ${step}` },
          v7: { v: 1, backend: 'cdp', dispatch: 'not_sent', outcome: 'confirmed' },
          outline: `NAV_STEP_${step}_` + 'N'.repeat(650),
        }),
      },
    ],
  };
}

function isObjectKeysSortedDeep(val) {
  if (val === null || typeof val !== 'object') return true;
  if (Array.isArray(val)) return val.every(isObjectKeysSortedDeep);
  const keys = Object.keys(val);
  const sorted = [...keys].sort();
  if (JSON.stringify(keys) !== JSON.stringify(sorted)) return false;
  return keys.every((k) => isObjectKeysSortedDeep(val[k]));
}

try {
  // =========================================================================
  // 1. RoleKV Classifier, Evidence Digest Parity & Redaction, Sorted Anchor Keys
  // =========================================================================
  {
    assert.equal(TIER_EVIDENCE, 'TIER_EVIDENCE');
    assert.equal(TIER_EPHEMERAL_NAV, 'TIER_EPHEMERAL_NAV');
    assert.equal(TIER_ACTION_TRACE, 'TIER_ACTION_TRACE');
    assert.equal(EVIDENCE_DIGEST_MAX_CHARS, 560);
    assert.deepEqual(OBSERVATION_ROLE_TIERS, obsBudget.OBSERVATION_ROLE_TIERS);

    // R3 P2-1 RoleKV dedup: observation-budget.mjs is the single source of truth
    // (100% reference equality on all 8 re-exported RoleKV symbols & zero duplicate copy in dsh-plugin.mjs).
    assert.strictEqual(dshPlugin.TIER_EVIDENCE, obsBudget.TIER_EVIDENCE);
    assert.strictEqual(dshPlugin.TIER_EPHEMERAL_NAV, obsBudget.TIER_EPHEMERAL_NAV);
    assert.strictEqual(dshPlugin.TIER_ACTION_TRACE, obsBudget.TIER_ACTION_TRACE);
    assert.strictEqual(dshPlugin.OBSERVATION_ROLE_TIERS, obsBudget.OBSERVATION_ROLE_TIERS);
    assert.strictEqual(dshPlugin.EVIDENCE_DIGEST_MAX_CHARS, obsBudget.EVIDENCE_DIGEST_MAX_CHARS);
    assert.strictEqual(dshPlugin.classifyObservationRole, obsBudget.classifyObservationRole);
    assert.strictEqual(dshPlugin.formatEvidenceCompactedDigest, obsBudget.formatEvidenceCompactedDigest);
    assert.strictEqual(dshPlugin.serializeWorkingAnchorDeterministic, obsBudget.serializeWorkingAnchorDeterministic);

    const dedupSrc = readFileSync(path.join(REPO_ROOT, 'mcp', 'dsh-plugin.mjs'), 'utf8');
    assert.ok(dedupSrc.includes("from './observation-budget.mjs'"), 'dsh-plugin.mjs must import RoleKV symbols from ./observation-budget.mjs');
    for (const duplicateMarker of [
      'export function classifyObservationRole(',
      'export function formatEvidenceCompactedDigest(',
      'export function serializeWorkingAnchorDeterministic(',
      'function flattenStructuredExcerptLinesLocal(',
      'const ROLEKV_EVIDENCE_REF_RE',
    ]) {
      assert.equal(
        dedupSrc.includes(duplicateMarker),
        false,
        `dsh-plugin.mjs must NOT retain duplicate RoleKV implementation (${duplicateMarker})`,
      );
    }

    // TIER_EVIDENCE triggers
    const evidenceCases = [
      { label: 'callArgs.viewMode=content', slot: { tool: 'snapshot', callArgs: { viewMode: 'content' }, parsed: { ok: true } } },
      { label: 'parsed.contentMarkdown', slot: { tool: 'snapshot', parsed: { ok: true, contentMarkdown: '# Heading\nTotal: $99.00' } } },
      { label: 'parsed.structuredExcerpt', slot: { tool: 'element_info', parsed: { ok: true, structuredExcerpt: { headers: ['A'], rows: [['1']] } } } },
      { label: 'non-empty ocr.lines', slot: { tool: 'ocr', parsed: { ok: true, ocr: { lines: [{ text: 'Total 42' }] } } } },
      { label: 'non-empty ocr top lines', slot: { tool: 'ocr', parsed: { ok: true, action: 'ocr', lines: ['[0,0,10,10] Amount 500'] } } },
      { label: 'find with matches', slot: { tool: 'find', parsed: { ok: true, matches: [{ id: 't1:4', name: 'Pay' }] } } },
      { label: 'downloads', slot: { tool: 'snapshot', parsed: { ok: true, downloads: [{ filename: 'report.pdf', state: 'complete' }] } } },
      { label: '$artifact: ref', slot: { tool: 'snapshot', parsed: { ok: true, outline: 'Saved $artifact:inv-42' } } },
      { label: '$snippet: ref', slot: { tool: 'snapshot', parsed: { ok: true, note: 'Extracted $snippet:tbl-7' } } },
      { label: 'validationErrors', slot: { tool: 'snapshot', parsed: { ok: true, validationErrors: [{ field: 'zip', message: 'Invalid' }] } } },
      { label: 'isError=true', slot: { tool: 'snapshot', isError: true, parsed: { ok: false, error: 'TIMEOUT' } } },
    ];
    for (const c of evidenceCases) {
      assert.equal(classifyObservationRole(c.slot), TIER_EVIDENCE, `dsh-plugin must classify ${c.label} as TIER_EVIDENCE`);
      assert.equal(obsBudget.classifyObservationRole(c.slot), TIER_EVIDENCE, `observation-budget must classify ${c.label} as TIER_EVIDENCE`);
    }

    // TIER_EPHEMERAL_NAV triggers
    const navCases = [
      { label: 'control snapshot', slot: { tool: 'snapshot', callArgs: { viewMode: 'control' }, parsed: { ok: true, outline: '[t1:1] button "Next"' } } },
      { label: 'accessibility_tree', slot: { tool: 'accessibility_tree', parsed: { ok: true, tree: { id: 'uia:1' } } } },
      { label: 'list_windows', slot: { tool: 'list_windows', parsed: { ok: true, windows: [] } } },
      { label: 'screenshot', slot: { tool: 'screenshot', parsed: { ok: true, windowObservation: { title: 'App' } } } },
      { label: 'ocr with empty lines', slot: { tool: 'ocr', parsed: { ok: true, lines: [] } } },
      { label: 'find with 0 matches', slot: { tool: 'find', parsed: { ok: true, matches: [] } } },
      { label: 'hostReadImage', slot: { tool: 'read_image', hostReadImage: true, parsed: null } },
    ];
    for (const c of navCases) {
      assert.equal(classifyObservationRole(c.slot), TIER_EPHEMERAL_NAV, `dsh-plugin must classify ${c.label} as TIER_EPHEMERAL_NAV`);
      assert.equal(obsBudget.classifyObservationRole(c.slot), TIER_EPHEMERAL_NAV, `observation-budget must classify ${c.label} as TIER_EPHEMERAL_NAV`);
    }

    // TIER_ACTION_TRACE triggers
    for (const actionTool of ['click', 'set_value', 'type_text', 'keypress', 'scroll', 'invoke', 'batch']) {
      const slot = { tool: actionTool, parsed: { ok: true, action: actionTool } };
      assert.equal(classifyObservationRole(slot), TIER_ACTION_TRACE, `${actionTool} must classify as TIER_ACTION_TRACE`);
      assert.equal(obsBudget.classifyObservationRole(slot), TIER_ACTION_TRACE);
    }

    // formatEvidenceCompactedDigest parity, numeric preservation & strict URL/sensitive redaction
    const richEvidence = {
      ok: true,
      action: 'snapshot',
      viewMode: 'content',
      tab: {
        url: 'https://alice:hunter2@finance.example.test/q4/report?token=SECRET_Q_99#section-priv',
        title: 'Q4 Financial Report',
      },
      contentMarkdown: [
        '# Q4 2026 Financial Summary',
        'Introductory boilerplate narrative without numeric values that can be trimmed if tight.',
        '| Metric | Amount |',
        '| Revenue | $1,245,890.50 |',
        '| Gross Margin | 68.4% |',
        '| Active Seats | 14,320 |',
        '| Invoice Ref | INV-2026-8841 |',
        'See https://bob:pw99@cdn.example.test/raw?sig=LEAK_SIG#top and data:text/plain,OPAQUE_SECRET_1',
      ].join('\n'),
      structuredExcerpt: {
        headers: ['Region', 'ARR'],
        rows: [['APAC', '$412,000']],
      },
      downloads: [{ filename: 'C:\\Users\\Me\\Downloads\\q4_export.csv', state: 'complete', bytes: 2048 }],
      validationErrors: [{ field: 'taxId', message: 'Checksum mismatch (code 402)' }],
      v7: { outcome: 'confirmed' },
    };
    const digestHost = formatEvidenceCompactedDigest(richEvidence, 560);
    const digestBudget = obsBudget.formatEvidenceCompactedDigest(richEvidence, 560);
    assert.equal(digestHost, digestBudget, 'dsh-plugin and observation-budget formatEvidenceCompactedDigest must match identically');
    assert.ok(digestHost.length <= 560, `evidence digest must be <= 560 chars, got ${digestHost.length}`);
    assert.equal(/[\r\n]/.test(digestHost), false, 'evidence digest must be strictly single-line');
    for (const fact of ['$1,245,890.50', '68.4%', '14,320', 'INV-2026-8841', '$412,000', 'q4_export.csv', 'taxId']) {
      assert.ok(digestHost.includes(fact), `evidence digest must preserve key fact "${fact}": ${digestHost}`);
    }
    for (const secret of ['alice', 'hunter2', 'SECRET_Q_99', 'section-priv', 'bob', 'pw99', 'LEAK_SIG', 'OPAQUE_SECRET_1']) {
      assert.equal(digestHost.includes(secret), false, `evidence digest must strip secret "${secret}": ${digestHost}`);
    }
    assert.ok(digestHost.includes('https://finance.example.test/q4/report'), 'sanitized origin+pathname should survive');

    // Sensitive & password steps MUST NEVER leak into evidence digest!
    const SENSITIVE_MARKER = 'ULTRA_SECRET_TOKEN_7741';
    for (const [label, payload, callArgs] of [
      ['sensitive:true', { ok: true, action: 'snapshot', sensitive: true, viewMode: 'content', contentMarkdown: `Secret: ${SENSITIVE_MARKER}`, tab: { url: `https://u:${SENSITIVE_MARKER}@vault.test/x?k=${SENSITIVE_MARKER}`, title: SENSITIVE_MARKER } }, null],
      ['isPassword:true', { ok: true, action: 'ocr', isPassword: true, lines: [{ text: `PIN ${SENSITIVE_MARKER}` }] }, null],
      ['privacyCurtain:true', { ok: true, action: 'snapshot', privacyCurtain: true, structuredExcerpt: { pin: SENSITIVE_MARKER } }, null],
      ['callArgs.isPassword', { ok: true, action: 'snapshot', contentMarkdown: `Token ${SENSITIVE_MARKER}` }, { isPassword: true, viewMode: 'content' }],
      ['inputType=password', { ok: true, action: 'element_info', inputType: 'password', structuredExcerpt: { val: SENSITIVE_MARKER } }, null],
    ]) {
      const d1 = formatEvidenceCompactedDigest(payload, 560, { callArgs });
      const d2 = obsBudget.formatEvidenceCompactedDigest(payload, 560, { callArgs });
      assert.equal(d1.includes(SENSITIVE_MARKER), false, `[${label}] host digest leaked secret: ${d1}`);
      assert.equal(d2.includes(SENSITIVE_MARKER), false, `[${label}] budget digest leaked secret: ${d2}`);
      assert.ok(d1.includes('[redacted]'), `[${label}] must emit [redacted]`);
      assert.ok(d2.includes('[redacted]'), `[${label}] must emit [redacted]`);
    }

    // Sorted Working Anchor object keys + strict tail placement
    const anchorBudget = obsBudget.updateWorkingAnchor(null, {
      action: 'set_value',
      target: 'Budget',
      value: '5000',
      confirmed: true,
    });
    assert.equal(isObjectKeysSortedDeep(anchorBudget), true, 'updateWorkingAnchor must return lexicographically key-sorted objects');
    assert.equal(
      obsBudget.serializeWorkingAnchorDeterministic({ z: 1, a: { d: 2, b: 3 } }),
      '{"a":{"b":3,"d":2},"z":1}',
    );
    assert.equal(
      serializeWorkingAnchorDeterministic({ z: 1, a: { d: 2, b: 3 } }),
      '{"a":{"b":3,"d":2},"z":1}',
    );
    const compAnchor = buildCompactionWorkingAnchor(
      [{ msgIndex: 1, blockIndex: -1, tool: 'snapshot', isError: false, parsed: { ok: true, tab: { title: 'Home', url: 'https://a.test/home' }, v7: { outcome: 'confirmed' } } }],
      { compactionEpoch: 2 },
    );
    assert.equal(isObjectKeysSortedDeep(compAnchor), true, 'buildCompactionWorkingAnchor must return lexicographically key-sorted objects');
    assert.equal(compAnchor.compactionEpoch, 2);

    const baseMsgs = [{ role: 'user', content: [{ type: 'text', text: 'Prefix msg 0' }] }, makeNavSnapshot(1)];
    const decWithAnchor = attachWorkingAnchorToDecision({ kind: 'enter', messages: baseMsgs }, null, { compactionAnchor: compAnchor });
    assert.equal(decWithAnchor.messages.length, 3);
    assert.deepEqual(decWithAnchor.messages.slice(0, 2), baseMsgs, 'prefix messages must remain strictly untouched');
    const tailMsg = decWithAnchor.messages.at(-1);
    assert.equal(tailMsg.source?.form, 'working-anchor', 'anchorMessage must be appended strictly at the tail');
    assert.equal(isObjectKeysSortedDeep(tailMsg), true, 'anchorMessage keys must be deterministically sorted');

    results.roleKvClassificationAndDigest = { passed: true, sampleDigestLen: digestHost.length };
  }

  // =========================================================================
  // 2. 30-Step RoleKV Workflow: Step-2 Content Facts Survive at Step 24–30,
  //    Prefix Mutations <= 5 (<= ceil(30/6)), Sensitive Never Leaks, compactionEpoch
  // =========================================================================
  {
    // 2a. 30-step mixed workflow (step-2 viewMode:"content" + step-5 sensitive + nav steps)
    const epochFile = path.join(root, 'compaction-epoch.json');
    const epochStore = createCompactionEpochStore({ maxSessions: 16, epochFile });
    const anchorStore = new Map();
    const sid = 'sess-rolekv-30a';
    const history = [{ role: 'user', content: [{ type: 'text', text: 'Extract Q4 numbers from step 2 and navigate 30 steps' }] }];
    const snapshots = [];
    const epochsByStep = [];
    let prefixMutations = 0;

    for (let step = 1; step <= 30; step++) {
      if (step === 2) {
        history.push(
          ...makeToolPair(
            'call_step2_content',
            'snapshot',
            { viewMode: 'content' },
            {
              ok: true,
              action: 'snapshot',
              viewMode: 'content',
              tab: { url: 'https://erp.example.test/q4?token=STEP2_SECRET#top', title: 'Q4 Ledger' },
              contentMarkdown: '# Q4 Ledger\nRevenue: $8,942,110.25\nNet Margin: 31.8%\nOrders: 4,912\nRef: LEDGER-2026-Q4\n',
              v7: { outcome: 'confirmed' },
            },
          ),
        );
      } else if (step === 5) {
        history.push(
          ...makeToolPair(
            'call_step5_secret',
            'snapshot',
            { viewMode: 'content', sensitive: true },
            {
              ok: true,
              action: 'snapshot',
              sensitive: true,
              viewMode: 'content',
              tab: { url: 'https://u:pw@vault.example.test/keys?k=VAULT_LEAK_555', title: 'Secret Vault' },
              contentMarkdown: 'Master Secret Key: VAULT_LEAK_555\nOTP: 994821',
              v7: { outcome: 'confirmed' },
            },
          ),
        );
      } else {
        history.push(makeNavSnapshot(step));
      }

      const out = compactHistoricalObservationsWithAnchor(history, {
        keepRecent: 3,
        keepEvidence: 6,
        stride: 6,
        sessionId: sid,
        workingAnchorStore: anchorStore,
        compactionEpochStore: epochStore,
      });
      if (snapshots.length > 0) {
        const prev = snapshots[snapshots.length - 1];
        if (JSON.stringify(out.messages.slice(0, prev.length)) !== JSON.stringify(prev)) {
          prefixMutations++;
        }
      }
      snapshots.push(out.messages);
      epochsByStep.push(out.compactionEpoch);
    }

    await epochStore.flush();
    assert.ok(prefixMutations <= 5, `30-step RoleKV workflow must have <= 5 prefix mutations (<= ceil(30/6)), got ${prefixMutations}`);
    // Verify exact mid-window byte-identical KV-cache prefixes across every stride-6 window!
    for (const boundary of [6, 12, 18, 24]) {
      const baseSnap = snapshots[boundary - 1];
      for (let s = boundary + 1; s <= boundary + 5; s++) {
        assert.deepEqual(
          snapshots[s - 1].slice(0, baseSnap.length),
          baseSnap,
          `step ${s} must stay 100% byte-identical with stride-6 boundary step ${boundary}`,
        );
        assert.equal(
          epochsByStep[s - 1],
          epochsByStep[boundary - 1],
          `compactionEpoch must NOT increment mid-window at step ${s}`,
        );
      }
    }
    // compactionEpoch advances cleanly across the 5 stride-6 boundaries (steps 6, 12, 18, 24, 30)
    assert.equal(epochsByStep[4], 0, 'step 5 (before first stride-6 fold) has epoch 0');
    assert.equal(epochsByStep[5], 1, 'step 6 advances epoch to 1');
    assert.equal(epochsByStep[11], 2, 'step 12 advances epoch to 2');
    assert.equal(epochsByStep[17], 3, 'step 18 advances epoch to 3');
    assert.equal(epochsByStep[23], 4, 'step 24 advances epoch to 4');
    assert.equal(epochsByStep[29], 5, 'step 30 advances epoch to 5');
    assert.equal(epochStore.getEpoch(sid), 5);
    assert.equal(existsSync(epochFile), true, 'compactionEpochStore must persist compaction-epoch.json');
    const persistedEpoch = JSON.parse(readFileSync(epochFile, 'utf8'));
    assert.equal(persistedEpoch.sessions[sid].epoch, 5);

    // Deterministic coalescing + flush() guarantee under slow/overlapping async writes:
    // while fold-1 write is in flight, fold-2 & fold-3 coalesce into a single latest follow-up write
    // and flush() MUST NOT resolve until the latest epoch (3) has finished persisting.
    {
      const slowWrites = [];
      let releaseFirstWrite;
      let notifyFirstWriteStarted;
      const firstWriteStarted = new Promise((resolve) => { notifyFirstWriteStarted = resolve; });
      let firstCall = true;
      const slowStore = createCompactionEpochStore({
        maxSessions: 8,
        epochFile: path.join(root, 'compaction-epoch-slow.json'),
        writeEpochAsync: async (_file, body) => {
          if (firstCall) {
            firstCall = false;
            notifyFirstWriteStarted();
            await new Promise((r) => { releaseFirstWrite = r; });
          }
          slowWrites.push(body.sessions['sess-slow']?.epoch);
        },
      });
      slowStore.recordFold('sess-slow', 'sig-1');
      await firstWriteStarted;
      slowStore.recordFold('sess-slow', 'sig-2');
      slowStore.recordFold('sess-slow', 'sig-3');
      let flushed = false;
      const flushPromise = slowStore.flush().then(() => { flushed = true; });
      await Promise.resolve();
      assert.equal(flushed, false, 'flush() must wait while in-flight + coalesced epoch writes are pending');
      releaseFirstWrite();
      await flushPromise;
      assert.equal(flushed, true);
      assert.deepEqual(slowWrites, [1, 3], 'in-flight write completes [1] and overlapping updates coalesce to latest [3]');
    }

    // Step-2 numeric facts survive 100% intact at steps 24 and 30; step-5 sensitive secret NEVER leaks!
    for (const checkStep of [24, 30]) {
      const serialized = JSON.stringify(snapshots[checkStep - 1]);
      for (const fact of ['$8,942,110.25', '31.8%', '4,912', 'LEDGER-2026-Q4']) {
        assert.ok(serialized.includes(fact), `step-2 numeric fact "${fact}" must survive at step ${checkStep}`);
      }
      assert.equal(serialized.includes('VAULT_LEAK_555'), false, `step-5 sensitive secret must NEVER survive past boundary at step ${checkStep}`);
      assert.equal(serialized.includes('994821'), false, `step-5 OTP must NEVER survive past boundary at step ${checkStep}`);
      assert.equal(serialized.includes('nav_secret_1'), false, 'ephemeral nav query secrets must be stripped');
    }

    // 2b. 30-step (and 50-step) heavy evidence workflow (> keepEvidence=6 AND > 4000 single-slot AND > 12000 pool):
    //     step-2 viewMode:"content" folds into formatEvidenceCompactedDigest(parsed, 560)
    //     and its numeric facts STILL survive intact at step 24, 30, and 50 with <= ceil(steps/6) mutations!
    const denseHistory = [{ role: 'user', content: [{ type: 'text', text: 'Dense evidence workflow across 50 steps' }] }];
    const denseSnaps = [];
    let denseMutations30 = 0;
    let denseMutations50 = 0;
    const denseEpochStore = new Map();

    for (let step = 1; step <= 50; step++) {
      if (step === 2) {
        denseHistory.push(
          ...makeToolPair(
            'dense_step2',
            'snapshot',
            { viewMode: 'content' },
            {
              ok: true,
              action: 'snapshot',
              viewMode: 'content',
              tab: { url: 'https://analytics.example.test/metrics?key=SECRET_DENSE_2#h', title: 'Step2 Metrics' },
              contentMarkdown: '# Step 2 Key Metrics\nTotal Revenue: $9,876,543.00\nConversion Rate: 41.7%\nBatch Code: SKU-7721\n' + 'Background prose line.\n'.repeat(18),
              v7: { outcome: 'confirmed' },
            },
          ),
        );
      } else if (step === 4) {
        // Oversized single evidence slot (> 4000 chars) -> must fold at step 6 boundary to <= 560 digest
        denseHistory.push(
          ...makeToolPair(
            'dense_step4_oversized',
            'snapshot',
            { viewMode: 'content' },
            {
              ok: true,
              action: 'snapshot',
              viewMode: 'content',
              tab: { url: 'https://analytics.example.test/huge', title: 'Huge Doc' },
              contentMarkdown: '# Huge Doc\nCapex Total: $555,123\n' + 'Filler sentence without digits.\n'.repeat(180),
              v7: { outcome: 'confirmed' },
            },
          ),
        );
      } else if (step % 3 === 0) {
        // Additional evidence steps (ocr.lines, structuredExcerpt, viewMode:"content") -> forces > keepEvidence=6 & > 12000 pool!
        denseHistory.push(
          ...makeToolPair(
            `dense_ev_${step}`,
            step % 6 === 0 ? 'ocr' : 'snapshot',
            step % 6 === 0 ? {} : { viewMode: 'content' },
            step % 6 === 0
              ? {
                  ok: true,
                  action: 'ocr',
                  windowObservation: { title: `OCR Sheet ${step}` },
                  ocr: { lines: [{ text: `Sheet ${step} Balance: $${step * 1000}` }, { text: 'Padding text '.repeat(160) }] },
                  v7: { outcome: 'confirmed' },
                }
              : {
                  ok: true,
                  action: 'snapshot',
                  viewMode: 'content',
                  tab: { url: `https://analytics.example.test/ev/${step}`, title: `Evidence ${step}` },
                  contentMarkdown: `# Evidence ${step}\nMetric-${step}: ${step * 11}.5%\n` + 'Detail paragraph text. '.repeat(95),
                  v7: { outcome: 'confirmed' },
                },
          ),
        );
      } else {
        denseHistory.push(makeNavSnapshot(step));
      }

      const res = compactHistoricalObservationsWithAnchor(denseHistory, {
        keepRecent: 3,
        keepEvidence: 6,
        maxEvidenceSlotChars: 4000,
        maxEvidencePoolChars: 12000,
        maxEvidenceDigestChars: 560,
        stride: 6,
        sessionId: 'sess-dense',
        compactionEpochStore: denseEpochStore,
      });
      if (denseSnaps.length > 0) {
        const prev = denseSnaps[denseSnaps.length - 1];
        if (JSON.stringify(res.messages.slice(0, prev.length)) !== JSON.stringify(prev)) {
          if (step <= 30) denseMutations30++;
          denseMutations50++;
        }
      }
      denseSnaps.push(res.messages);
    }

    assert.ok(denseMutations30 <= 5, `30-step dense RoleKV must have <= 5 prefix mutations, got ${denseMutations30}`);
    assert.ok(denseMutations50 <= Math.ceil(50 / 6), `50-step dense RoleKV must have <= ${Math.ceil(50 / 6)} prefix mutations, got ${denseMutations50}`);

    // Step 4 oversized (> 4000 chars) stays verbatim inside keepRecent=3 at step 6, then
    // folds at step 12 boundary (even though evidence count <= keepEvidence=6!) into <= 560 digest preserving $555,123
    const step4MsgAt6 = denseSnaps[5].find((m) => m.tool_call_id === 'dense_step4_oversized');
    assert.equal(step4MsgAt6.content[0].text.startsWith('[compacted '), false, 'step 4 is still inside keepRecent=3 at step 6');
    const step4MsgAt12 = denseSnaps[11].find((m) => m.tool_call_id === 'dense_step4_oversized');
    const step4TextAt12 = step4MsgAt12.content[0].text;
    assert.ok(step4TextAt12.startsWith('[compacted snapshot]'), `oversized evidence slot (>4000 chars) must fold at step 12 boundary: ${step4TextAt12}`);
    assert.ok(step4TextAt12.length <= 560, `oversized evidence digest must be <= 560 chars, got ${step4TextAt12.length}`);
    assert.ok(step4TextAt12.includes('$555,123'), 'oversized evidence digest must preserve $555,123');

    // Step 2 folded beyond keepEvidence=6 at steps 24, 30, AND 50 via formatEvidenceCompactedDigest(parsed, 560)
    // while preserving ALL numeric facts and stripping SECRET_DENSE_2!
    for (const checkStep of [24, 30, 50]) {
      const step2Msg = denseSnaps[checkStep - 1].find((m) => m.tool_call_id === 'dense_step2');
      const step2Text = step2Msg.content[0].text;
      assert.ok(step2Text.startsWith('[compacted snapshot]'), `at step ${checkStep} (beyond keepEvidence=6), step 2 must be folded to evidence digest`);
      assert.ok(step2Text.length <= 560, `at step ${checkStep}, step 2 evidence digest must be <= 560 chars, got ${step2Text.length}`);
      for (const fact of ['$9,876,543.00', '41.7%', 'SKU-7721']) {
        assert.ok(step2Text.includes(fact), `at step ${checkStep}, step 2 evidence digest must retain numeric fact "${fact}": ${step2Text}`);
      }
      assert.equal(step2Text.includes('SECRET_DENSE_2'), false, 'step 2 digest must never leak URL query secret');
    }

    // Verify retained verbatim evidence in the compaction zone stays strictly <= 12000 chars at step 30
    const snap30 = denseSnaps[29];
    const verbatimEvInCompactedZone = snap30
      .slice(0, snap30.length - 6)
      .filter((m) => m.role === 'tool' && typeof m.content?.[0]?.text === 'string' && !m.content[0].text.startsWith('[compacted ') && (m.content[0].text.includes('"viewMode":"content"') || m.content[0].text.includes('"ocr":')));
    const verbatimPoolChars = verbatimEvInCompactedZone.reduce((sum, m) => sum + m.content[0].text.length, 0);
    assert.ok(verbatimPoolChars <= 12000, `retained evidence pool must stay <= 12000 chars, got ${verbatimPoolChars}`);

    results.roleKv30And50StepWorkflow = {
      passed: true,
      sparseMutations30: prefixMutations,
      denseMutations30,
      denseMutations50,
      finalEpoch: epochStore.getEpoch(sid),
      verbatimPoolCharsAt30: verbatimPoolChars,
    };
  }

  // =========================================================================
  // 3. [I5-R5 P1-4] Async `getExtensionHostResult` Await (dsh-plugin.mjs:1581),
  //    Win11 Smart App Control `policy-blocked` Auto-Fallback & `repair_native_host`
  // =========================================================================
  {
    const extDir = path.join(root, 'p1-4-ext');
    mkdirSync(extDir, { recursive: true });
    const secretFile = path.join(extDir, 'secret');
    const stateFile = path.join(extDir, 'browser-extension.json');
    writeFileSync(secretFile, Buffer.alloc(32, 9));
    writeFileSync(stateFile, JSON.stringify({ browsers: [], listener: { state: 'listening' } }));

    // 3a. Live bug fix at dsh-plugin.mjs:1581: async Promise from getExtensionHostResult() MUST be awaited!
    const asyncProbes = createHostDoctorProbes({
      getDesired: () => ({ desktopTarget: 'quiet', browserEnabled: true, browserExtension: true }),
      runtime: { browserExtension: { secretFile, stateFile } },
      getExtensionHostResult: async () => {
        await new Promise((r) => setTimeout(r, 5));
        return { nativeHostIssue: 'policy-blocked', registrations: {} };
      },
      getExtensionDiagnostics: async ({ nativeHostIssue }) => ({
        connected: [],
        listener: { state: 'listening' },
        nativeHostIssue: nativeHostIssue ?? null,
      }),
    });
    const pipeAsyncRes = await asyncProbes.extensionPipe();
    assert.equal(
      pipeAsyncRes.nativeHostIssue,
      'policy-blocked',
      'createHostDoctorProbes MUST await Promise returned by getExtensionHostResult() (never read null off Promise)',
    );

    // Rejecting getExtensionHostResult() must never crash Doctor
    const rejectProbes = createHostDoctorProbes({
      getDesired: () => ({ desktopTarget: 'quiet', browserEnabled: true, browserExtension: true }),
      runtime: { browserExtension: { secretFile, stateFile } },
      getExtensionHostResult: () => Promise.reject(new Error('transient setup error')),
      getExtensionDiagnostics: async ({ nativeHostIssue }) => ({
        connected: [],
        listener: { state: 'listening' },
        nativeHostIssue: nativeHostIssue ?? null,
      }),
    });
    const pipeRejRes = await rejectProbes.extensionPipe();
    assert.equal(pipeRejRes.nativeHostIssue, null);

    // 3b. Unified Smart App Control `policy-blocked -> native: false` auto-fallback on first-run ensure()
    const installCalls = [];
    const autoFallbackCtrl = createSerializedExtensionHostController({
      browsersFor: (s) => s.browsers,
      install: async (browsers, { force, native }) => {
        installCalls.push({ browsers: [...browsers], force: Boolean(force), native });
        if (native !== false) {
          return { nativeHostIssue: 'policy-blocked', program: null, registrations: {} };
        }
        return {
          program: 'host.cmd',
          registrations: Object.fromEntries(browsers.map((b) => [b, 'added'])),
        };
      },
    });
    const firstRunRes = await autoFallbackCtrl.ensure({ browsers: ['chrome', 'edge'] });
    assert.equal(firstRunRes.nativeHostIssue, undefined, 'first-run ensure() must auto-fallback to Node host cleanly');
    assert.equal(firstRunRes.fallbackToNodeHost, true, 'auto-fallback must mark fallbackToNodeHost=true');
    assert.equal(firstRunRes.program, 'host.cmd');
    assert.deepEqual(firstRunRes.registrations, { chrome: 'added', edge: 'added' });
    assert.equal(installCalls.length, 2, 'must try native:true then auto-fallback native:false in same serialized job');
    assert.equal(installCalls[0].native, true);
    assert.equal(installCalls[1].native, false);
    assert.equal(installCalls[1].force, true);
    // Cached getResult() immediately resolves to healthy Node host result
    const cachedAfterAuto = await autoFallbackCtrl.getResult();
    assert.equal(cachedAfterAuto.fallbackToNodeHost, true);
    assert.equal(cachedAfterAuto.nativeHostIssue, undefined);
    // Adding another browser reuses preferNodeHost=true (native:false) cleanly
    await autoFallbackCtrl.ensure({ browsers: ['chrome', 'edge', 'brave'] });
    assert.equal(installCalls.at(-1).native, false, 'subsequent ensure() after Smart App Control remembers Node fallback');

    // 3c. When policy-blocked without fallback, browsers are NEVER permanently abandoned in attemptedBrowsers;
    //     forceSetup(..., { allowNodeFallback: true }) refreshes `latest` and turns BOTH Settings & Doctor green!
    let blockNative = true;
    const repairCalls = [];
    const repairCtrl = createSerializedExtensionHostController({
      allowNodeFallback: false,
      browsersFor: (s) => s.browsers,
      install: async (browsers, { force, native }) => {
        repairCalls.push({ browsers: [...browsers], force: Boolean(force), native });
        if (native !== false && blockNative) {
          return { nativeHostIssue: 'policy-blocked', program: null, registrations: {} };
        }
        return {
          program: native === false ? 'host.cmd' : 'browser-host-abc.exe',
          registrations: Object.fromEntries(browsers.map((b) => [b, 'added'])),
        };
      },
    });
    const repairDoctorProbes = createHostDoctorProbes({
      getDesired: () => ({ desktopTarget: 'quiet', browserEnabled: true, browserExtension: true }),
      runtime: { browserExtension: { secretFile, stateFile } },
      getExtensionHostResult: () => repairCtrl.getResult(),
      getExtensionDiagnostics: async ({ nativeHostIssue }) => ({
        connected: nativeHostIssue ? [] : [{ app: 'edge' }],
        listener: { state: 'listening' },
        nativeHostIssue: nativeHostIssue ?? null,
      }),
    });

    // Step 1: initial policy-blocked state -> Doctor sees policy-blocked (red!)
    await repairCtrl.ensure({ browsers: ['edge'] });
    const doctorBefore = await repairDoctorProbes.extensionPipe();
    assert.equal(doctorBefore.nativeHostIssue, 'policy-blocked', 'Doctor must see initial policy-blocked issue');
    // Verify ensure() was NOT permanently locked out by attemptedBrowsers
    await repairCtrl.ensure({ browsers: ['edge'] });
    assert.equal(repairCalls.length, 2, 'policy-blocked must NOT permanently abandon browsers in attemptedBrowsers');

    // Step 2: real production createRepairNativeHostHandler calls forceSetup(..., { allowNodeFallback: true })
    // and invalidates Doctor cache in finally on both success and failure (#208).
    const repairHandler = createRepairNativeHostHandler({
      getLatestSettings: () => ({ browsers: ['edge'] }),
      isExtensionSetupEnabled: () => true,
      setupExtensionHost: (latest, opts) => repairCtrl.forceSetup(latest, opts),
      invalidateDoctorCache: (opts) => repairDoctorProbes.invalidateCache(opts),
    });
    const repairAction = await repairHandler();
    assert.equal(repairAction.ok, true);
    assert.equal(repairAction.fallbackToNodeHost, true);
    assert.equal(repairAction.result?.nativeHostIssue, undefined);
    // Settings (getResult()) AND Doctor (extensionPipe()) BOTH turn green immediately!
    const settingsRes = await repairCtrl.getResult();
    assert.equal(settingsRes.nativeHostIssue, undefined, 'extensionHost.getResult() cache must update immediately');
    assert.equal(settingsRes.fallbackToNodeHost, true);
    const doctorAfter = await repairDoctorProbes.extensionPipe();
    assert.equal(doctorAfter.nativeHostIssue, null, 'Doctor must immediately turn green after repair_native_host');
    assert.equal(doctorAfter.connected, true);

    // Compact wiring check: apply() must wire repair_native_host through createRepairNativeHostHandler
    // delegating to forceExtensionHostSetup and doctorProbes.invalidateCache (#208).
    const pluginSrc = readFileSync(path.join(REPO_ROOT, 'mcp', 'dsh-plugin.mjs'), 'utf8');
    const wiringMatch = pluginSrc.match(/repair_native_host:\s*createRepairNativeHostHandler\(\{[\s\S]{0,400}?\}\)/);
    assert.ok(wiringMatch, 'apply() must wire repair_native_host via createRepairNativeHostHandler');
    assert.ok(
      wiringMatch[0].includes('forceExtensionHostSetup(latest, opts)'),
      'repair_native_host wiring must delegate through forceExtensionHostSetup',
    );
    assert.ok(
      wiringMatch[0].includes('doctorProbes.invalidateCache?.(opts)'),
      'repair_native_host wiring must forward invalidateDoctorCache to doctorProbes.invalidateCache',
    );
    assert.equal(
      wiringMatch[0].includes('installExtensionHostWithStampCache'),
      false,
      'repair_native_host wiring must NOT bypass extensionHost cache with a standalone installExtensionHostWithStampCache call',
    );

    results.p14SmartAppControlAndAwait = {
      passed: true,
      autoFallbackCalls: installCalls.length,
      repairCalls: repairCalls.length,
    };
  }

  // =========================================================================
  // 4. [I5-R5 P0-2 & P2-8 + I5-R2 #5] `weixin -> win:wechat`, `getActiveRecording`
  //    & `getLocale` Wired into `createHostWorkflowRoute` + `bridgeConfig` Epoch Env
  // =========================================================================
  {
    // 4a. weixin -> win:wechat normalization
    assert.deepEqual(
      extractActiveAppHint({ steps: [{ lane: 'desktop', processName: 'Weixin.exe', windowTitle: '微信' }] }),
      { key: 'win:wechat', queryHint: 'win:wechat' },
    );
    assert.deepEqual(
      extractActiveAppHint({ steps: [{ lane: 'desktop', appKey: 'win:weixin' }] }),
      { key: 'win:wechat', queryHint: 'win:wechat' },
    );
    assert.deepEqual(
      extractActiveAppHint({ steps: [{ lane: 'desktop', processName: 'WeixinAppEx.exe' }] }),
      { key: 'win:wechat', queryHint: 'win:wechat' },
    );
    assert.deepEqual(
      extractActiveAppHint({ steps: [{ lane: 'desktop', processName: 'WeChatAppEx.exe' }] }),
      { key: 'win:wechat', queryHint: 'win:wechat' },
    );

    // 4b. readActiveRecordingFile & createHostWorkflowRoute(getActiveRecording, getLocale)
    const wfCtrlDir = path.join(root, 'wf-ctrl');
    const wfDataDir = path.join(root, 'wf-data');
    mkdirSync(wfCtrlDir, { recursive: true });
    mkdirSync(wfDataDir, { recursive: true });
    assert.equal(readActiveRecordingFile(wfCtrlDir), null, 'missing active-recording.json returns null');

    const activeRecPayload = {
      active: true,
      recordingId: 'rec-iter5-001',
      tabKey: 't1',
      origin: 'https://shop.example.test',
      stepCount: 4,
      startedAt: Date.now(),
    };
    writeFileSync(path.join(wfCtrlDir, 'active-recording.json'), JSON.stringify(activeRecPayload), 'utf8');
    assert.deepEqual(readActiveRecordingFile(wfCtrlDir), activeRecPayload);

    const wfEnv = {
      ...process.env,
      WCU_TEST_CASE_DIR: path.join(wfDataDir, 'cases'),
      WCU_EXPERIENCE_DIR: path.join(wfDataDir, 'exp'),
    };
    const wfRoute = createHostWorkflowRoute({
      env: wfEnv,
      controlDir: wfCtrlDir,
      getActiveRecording: () => readActiveRecordingFile(wfCtrlDir),
      getLocale: () => 'zh-CN',
    });
    const listRes1 = makeMockRes();
    await wfRoute(makeMockReq({ method: 'GET', url: '/dsh-computer-use-win/api/workflows?op=list' }), listRes1);
    assert.equal(listRes1.status, 200);
    const listJson1 = JSON.parse(listRes1.body);
    assert.equal(listJson1.ok, true);
    assert.deepEqual(listJson1.activeRecording, activeRecPayload, 'GET /api/workflows?op=list must surface activeRecording');

    // Stopped recording returns null
    writeFileSync(path.join(wfCtrlDir, 'active-recording.json'), JSON.stringify({ active: false, state: 'stopped' }), 'utf8');
    assert.equal(readActiveRecordingFile(wfCtrlDir), null);
    const listRes2 = makeMockRes();
    await wfRoute(makeMockReq({ method: 'GET', url: '/dsh-computer-use-win/api/workflows?op=list' }), listRes2);
    assert.equal(JSON.parse(listRes2.body).activeRecording, null);

    // Source audit: apply() passes BOTH getActiveRecording and getLocale: statusLocale to createHostWorkflowRoute
    const pluginSrc = readFileSync(path.join(REPO_ROOT, 'mcp', 'dsh-plugin.mjs'), 'utf8');
    const wfRegIdx = pluginSrc.indexOf('registerRoute(WORKFLOWS_ROUTE, createHostWorkflowRoute(');
    assert.ok(wfRegIdx > 0, 'WORKFLOWS_ROUTE registration must exist');
    const wfRegSlice = pluginSrc.slice(wfRegIdx, wfRegIdx + 420);
    assert.ok(wfRegSlice.includes('getActiveRecording:'), 'apply() must pass getActiveRecording to createHostWorkflowRoute');
    assert.ok(wfRegSlice.includes('getLocale: statusLocale'), 'apply() must pass getLocale: statusLocale to createHostWorkflowRoute');

    // bridgeConfig passes WCU_COMPACTION_EPOCH_FILE when provided on runtime
    const bc = bridgeConfig({}, { controlDir: wfCtrlDir, compactionEpochFile: path.join(wfCtrlDir, 'compaction-epoch.json') });
    assert.equal(bc.env.WCU_COMPACTION_EPOCH_FILE, path.join(wfCtrlDir, 'compaction-epoch.json'));

    results.weixinAndWorkflowRouteWiring = { passed: true };
  }

  // =========================================================================
  // 5. [I5-R4 Rank 4 & 6] Lazy `camel-taint.mjs` (NOT Loaded at Module Import)
  //    & Bounded Session Maps (`sessionOverrides` 512 LRU + WeakRef Sweep > 64)
  // =========================================================================
  {
    // 5a. Static & runtime proof that camel-taint.mjs is NOT loaded at module import
    const pluginSrc = readFileSync(path.join(REPO_ROOT, 'mcp', 'dsh-plugin.mjs'), 'utf8');
    assert.equal(
      /^import\s+[\s\S]*?from\s+['"]\.\/camel-taint\.mjs['"]/m.test(pluginSrc),
      false,
      'camel-taint.mjs must NOT be statically imported at top level of dsh-plugin.mjs',
    );
    assert.ok(pluginSrc.includes("import('./camel-taint.mjs')"), 'camel-taint.mjs must use cached lazy dynamic import()');

    // Runtime proof in fresh child Node process: register an ESM resolve hook that throws if camel-taint.mjs loads!
    const pluginUrl = pathToFileURL(path.join(REPO_ROOT, 'mcp', 'dsh-plugin.mjs')).href;
    const hookScript = `
      import module from 'node:module';
      let camelLoaded = false;
      if (typeof module.registerHooks === 'function') {
        module.registerHooks({
          resolve(specifier, context, nextResolve) {
            if (specifier.includes('camel-taint.mjs')) camelLoaded = true;
            return nextResolve(specifier, context);
          },
        });
      }
      const t0 = performance.now();
      const mod = await import(${JSON.stringify(pluginUrl)});
      const coldMs = Number((performance.now() - t0).toFixed(2));
      console.log(JSON.stringify({ camelLoaded, coldMs, hasBridgeExport: typeof mod.createHostTaintBridge === 'function' }));
    `;
    const probeOut = JSON.parse(
      execFileSync(process.execPath, ['--input-type=module', '-e', hookScript], {
        encoding: 'utf8',
        env: {
          ...process.env,
          NODE_ENV: 'test',
          WCU_BROWSER_HEADLESS: '1',
          WCU_TEST_NO_TAKEOVER: '1',
          WCU_INDICATOR: '0',
          WCU_BIDI_OFFLINE: '1',
        },
      }).trim(),
    );
    assert.equal(probeOut.camelLoaded, false, 'camel-taint.mjs MUST NOT be resolved or loaded during dsh-plugin.mjs cold import');
    assert.equal(probeOut.hasBridgeExport, true);
    assert.ok(Number.isFinite(probeOut.coldMs) && probeOut.coldMs > 0);

    // Synchronous createHostTaintBridge() still works cleanly without passing taintLedger
    // R3 P1-5: proxy.ready starts false before hydration, queues markLocalConfidentialSource &
    // recordDestinationSpoof, replays both on hydration, and flips proxy.ready -> true!
    const syncBridge = createHostTaintBridge();
    assert.equal(syncBridge.ledger.ready, false, 'unhydrated lazy taint proxy MUST report ready === false');
    assert.equal(typeof syncBridge.ledger.setUserScope, 'function');
    assert.equal(typeof syncBridge.ledger.markTainted, 'function');
    assert.equal(typeof syncBridge.ledger.markLocalConfidentialSource, 'function');
    assert.equal(typeof syncBridge.ledger.recordDestinationSpoof, 'function');
    assert.equal(typeof syncBridge.ledger.checkEscalation, 'function');
    syncBridge.syncPreStep({ sessionId: 'sync-s1', turn: 1, humanPrompt: 'Check https://safe.example.test' });
    const preConfRes = syncBridge.ledger.markLocalConfidentialSource(
      'sync-s1',
      { filePath: 'C:\\Users\\Alice\\.env', title: '.env' },
      { turnId: 1 },
    );
    assert.equal(preConfRes.tainted, true);
    assert.equal(preConfRes.matched, true);
    const preSpoofRes = syncBridge.ledger.recordDestinationSpoof(
      'sync-s2',
      {
        origin: 'https://docs.example.test',
        displayedOrigin: 'https://bank.example.test',
        actualOrigin: 'https://evil.example.test',
        spoofKind: 'href_mismatch',
      },
      { turnId: 1 },
    );
    assert.equal(preSpoofRes.tainted, true);
    assert.equal(preSpoofRes.added, true);
    const waitDeadline = Date.now() + 1000;
    while (!syncBridge.ledger.ready && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(syncBridge.ledger.ready, true, 'lazy taint proxy MUST flip ready -> true after camel-taint hydrates');
    assert.equal(syncBridge.ledger.hasActiveTaint('sync-s1', { turnId: 1 }), true, 'queued markLocalConfidentialSource must replay after hydration');
    assert.equal(
      syncBridge.ledger.getTaintState('sync-s1', { turnId: 1 }).sources.some((s) => s.kind === 'local_confidential_source'),
      true,
      'replayed local_confidential_source taint must be present in hydrated ledger',
    );
    assert.equal(syncBridge.ledger.hasActiveTaint('sync-s2', { turnId: 1 }), true, 'queued recordDestinationSpoof must replay after hydration');
    assert.equal(
      syncBridge.ledger.getTaintState('sync-s2', { turnId: 1 }).sources.some((s) => s.kind === 'suspicious_destination_spoof'),
      true,
      'replayed suspicious_destination_spoof taint must be present in hydrated ledger',
    );
    // Post-hydration direct forwarding returns exact real ledger semantics (non-confidential file -> matched:false)
    const postNonConf = syncBridge.ledger.markLocalConfidentialSource(
      'sync-s3',
      { filePath: 'C:\\Users\\Alice\\notes.txt', title: 'notes.txt' },
      { turnId: 1 },
    );
    assert.equal(postNonConf.matched, false, 'hydrated proxy must delegate markLocalConfidentialSource directly to real ledger');

    // Deterministic deferred loader check on createLazyTaintLedgerProxy({ loader }): ready stays false until resolved
    let releaseDeferredCamel;
    const deferredCamelPromise = new Promise((resolve) => { releaseDeferredCamel = resolve; });
    const deferredProxy = createLazyTaintLedgerProxy({ loader: () => deferredCamelPromise });
    assert.equal(deferredProxy.ready, false, 'deferred proxy must start with ready === false');
    deferredProxy.markLocalConfidentialSource('def-s1', { filePath: 'C:\\Users\\Alice\\.ssh\\id_rsa', title: 'id_rsa' }, { turnId: 2 });
    deferredProxy.recordDestinationSpoof('def-s2', { displayedOrigin: 'https://good.test', actualOrigin: 'https://bad.test', spoofKind: 'href_mismatch' }, { turnId: 2 });
    assert.equal(deferredProxy.ready, false, 'deferred proxy must remain ready === false while loader is pending');
    const camelModForDeferred = await import('../mcp/camel-taint.mjs');
    releaseDeferredCamel(camelModForDeferred);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(deferredProxy.ready, true, 'deferred proxy must flip ready === true once loader resolves');
    assert.equal(deferredProxy.hasActiveTaint('def-s1', { turnId: 2 }), true);
    assert.equal(deferredProxy.hasActiveTaint('def-s2', { turnId: 2 }), true);

    // 5b. sessionOverrides 512 LRU cap + dead WeakRef sweep when size > 64
    assert.equal(SESSION_OVERRIDES_MAX_ENTRIES, 512);
    assert.equal(WEAKREF_SWEEP_THRESHOLD, 64);

    // Controllable WeakRef factory to deterministically verify dead WeakRef sweeping without --expose-gc
    const deadFlags = new WeakMap();
    const makeControlledWeakRef = (obj) => ({
      deref: () => (deadFlags.get(obj) ? undefined : obj),
    });

    const store = createBoundedSessionStore({
      maxOverrides: 512,
      weakRefSweepThreshold: 64,
      createWeakRef: makeControlledWeakRef,
    });

    // LRU cap test: insert 512 entries, touch sess-0, insert 88 more -> size === 512, sess-0 survives while sess-1..88 evict!
    for (let i = 0; i < 512; i++) {
      store.setOverride(`sess-${i}`, { computerUse: i % 2 === 0, browser: true });
    }
    assert.equal(store.sessionOverrides.size, 512);
    // Touch sess-0 so it moves to MRU tail
    assert.deepEqual(store.getOverride('sess-0'), { computerUse: true, browser: true });
    for (let i = 512; i < 600; i++) {
      store.setOverride(`sess-${i}`, { computerUse: false, browser: true });
    }
    assert.equal(store.sessionOverrides.size, 512, 'sessionOverrides must stay strictly capped at 512');
    assert.notEqual(store.getOverride('sess-0'), undefined, 'recently accessed sess-0 must survive LRU eviction');
    assert.equal(store.sessionOverrides.has('sess-1'), false, 'oldest unaccessed sess-1 must be evicted');
    assert.equal(store.sessionOverrides.has('sess-88'), false, 'oldest unaccessed sess-88 must be evicted');
    assert.equal(store.sessionOverrides.has('sess-599'), true, 'newest sess-599 must be retained');

    // Dead WeakRef sweep test on trackedSessions (size > 64)
    const sessionObjs = [];
    for (let i = 0; i < 64; i++) {
      const s = { id: `ts-${i}` };
      sessionObjs.push(s);
      store.trackSession(s);
    }
    assert.equal(store.trackedSessions.size, 64);
    // Kill first 50 sessions
    for (let i = 0; i < 50; i++) deadFlags.set(sessionObjs[i], true);
    // Adding 65th session crosses > 64 and automatically sweeps all 50 dead WeakRefs!
    const liveSession65 = { id: 'ts-64' };
    store.trackSession(liveSession65);
    assert.equal(store.trackedSessions.size, 15, `expected 14 surviving + 1 new = 15 trackedSessions after >64 sweep, got ${store.trackedSessions.size}`);
    assert.equal(store.trackedSessions.has('ts-0'), false);
    assert.equal(store.trackedSessions.has('ts-63'), true);
    assert.equal(store.trackedSessions.has('ts-64'), true);

    // Dead WeakRef sweep test on trackedAgents (size > 64)
    const agentObjs = [];
    for (let i = 0; i < 64; i++) {
      const a = { id: `ag-${i}` };
      agentObjs.push(a);
      store.trackAgent(a);
    }
    assert.equal(store.trackedAgents.size, 64);
    for (let i = 0; i < 50; i++) deadFlags.set(agentObjs[i], true);
    const liveAgent65 = { id: 'ag-64' };
    store.trackAgent(liveAgent65);
    assert.equal(store.trackedAgents.size, 15, `expected 15 live trackedAgents after >64 sweep, got ${store.trackedAgents.size}`);

    // 5c. Live apply() sanity check: lazy camel-taint hydrates inside apply(), workflow route receives
    //     getActiveRecording & getLocale, and live agent/pre-step increments compactionEpoch cleanly!
    const livePluginRoot = path.join(root, 'live-iter5-plugin');
    const livePeers = path.join(livePluginRoot, 'node_modules', '@deepseek-ai');
    mkdirSync(path.join(livePeers, 'dsh-mcp-client'), { recursive: true });
    cpSync(path.join(REPO_ROOT, 'mcp'), path.join(livePluginRoot, 'mcp'), {
      recursive: true,
      filter: (src) => !/^FILE_(LOG|INDEX|HISTORY)\./.test(path.basename(String(src))) && !String(src).endsWith('.file-log.lock'),
    });
    cpSync(path.join(REPO_ROOT, 'package.json'), path.join(livePluginRoot, 'package.json'));
    for (const pkg of ['schemastery', 'cosmokit']) {
      symlinkSync(path.join(REPO_ROOT, 'node_modules', '@deepseek-ai', pkg), path.join(livePeers, pkg), 'junction');
    }
    writeFileSync(
      path.join(livePeers, 'dsh-mcp-client', 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh-mcp-client', version: '0.2.2', type: 'module', main: './index.mjs' }),
    );
    writeFileSync(
      path.join(livePeers, 'dsh-mcp-client', 'index.mjs'),
      'export const name = "dsh-mcp-client-stub"; export function apply() {}\n',
    );
    const liveAdapter = await import(pathToFileURL(path.join(livePluginRoot, 'mcp', 'dsh-plugin.mjs')).href);

    const hooks = new Map();
    const routes = new Map();
    const disposers = [];
    let capturedBridgeEnv = null;
    const liveCtx = {
      logger: { info() {}, warn() {}, error() {} },
      tools: { schemas: () => [] },
      get: () => undefined,
      emit() {},
      effect(fn) {
        const cleanup = fn();
        if (typeof cleanup === 'function') disposers.push(cleanup);
        return () => {};
      },
      on(event, handler) {
        const list = hooks.get(event) ?? [];
        list.push(handler);
        hooks.set(event, list);
        return () => {};
      },
      inject(names, fn) {
        if (names.length === 1 && names[0] === 'webServer') {
          fn({
            ...liveCtx,
            webServer: {
              port: 43120,
              register(spec) {
                routes.set(spec.path, spec.handler);
                return () => { routes.delete(spec.path); };
              },
            },
          });
        }
        return () => {};
      },
      plugin(_bridge, options) {
        capturedBridgeEnv = options?.env ?? null;
        return { dispose: async () => {}, await: async () => {}, then: (r) => Promise.resolve().then(r) };
      },
    };

    try {
      await liveAdapter.apply(liveCtx, {
        computerUseEnabled: true,
        browserEnabled: true,
        browserExtension: false,
        indicatorEnabled: false,
        progressOverlayEnabled: false,
        taskListMode: 'auto',
      });
      assert.ok(capturedBridgeEnv?.WCU_CONTROL_DIR, 'apply() must pass WCU_CONTROL_DIR to bridge');
      assert.ok(capturedBridgeEnv?.WCU_COMPACTION_EPOCH_FILE, 'apply() must pass WCU_COMPACTION_EPOCH_FILE to bridge');

      // Write active-recording.json in live controlDir -> GET /api/workflows?op=list returns it!
      const liveCtrl = capturedBridgeEnv.WCU_CONTROL_DIR;
      const liveRec = { active: true, recordingId: 'rec-live-55', stepCount: 2 };
      writeFileSync(path.join(liveCtrl, 'active-recording.json'), JSON.stringify(liveRec), 'utf8');
      const liveWfHandler = routes.get('/dsh-computer-use-win/api/workflows');
      assert.equal(typeof liveWfHandler, 'function', 'WORKFLOWS_ROUTE must be registered');
      const liveWfRes = makeMockRes();
      await liveWfHandler(makeMockReq({ method: 'GET', url: '/dsh-computer-use-win/api/workflows?op=list' }), liveWfRes);
      assert.equal(liveWfRes.status, 200);
      assert.deepEqual(JSON.parse(liveWfRes.body).activeRecording, liveRec);

      // Run 6-step pre-step hook with step-2 viewMode:"content" -> epoch file written & step-2 content retained!
      const runChain = async (eventName, args, finalFn) => {
        const list = hooks.get(eventName) ?? [];
        let idx = 0;
        const invoke = async () => (idx >= list.length ? await finalFn() : await list[idx++](...args, invoke));
        return await invoke();
      };
      const fakeAgent = { id: 'sess-live-ep', session: { id: 'sess-live-ep' }, phase: { kind: 'running', turn: 1 } };
      const liveActivityFile = path.join(liveCtrl, 'activity.json');
      // Establish active session owner in activity.mjs via tools/execute so activity.json tracks sess-live-ep
      await runChain(
        'tools/execute',
        [{
          name: 'mcp__wincu__windows_computer_use_snapshot',
          arguments: { browserTab: 't1' },
          agent: fakeAgent,
          signal: new AbortController().signal,
        }],
        async () => ({
          isError: false,
          content: [{ type: 'text', text: JSON.stringify({ ok: true, channel: 'browser', tab: { url: 'https://portal.example.test/nav/1', title: 'Nav Step 1' } }) }],
        }),
      );
      const actBeforeFold = JSON.parse(readFileSync(liveActivityFile, 'utf8'));
      assert.equal(actBeforeFold.active, true, 'live activity.json must reflect active session owner');
      assert.equal(actBeforeFold.sessionId, 'sess-live-ep');
      assert.equal(actBeforeFold.compactionEpoch, 0, 'activity.json starts at compactionEpoch 0 before first fold');

      const liveMsgs = [
        { role: 'user', content: [{ type: 'text', text: 'Live RoleKV test' }] },
        makeNavSnapshot(1),
        ...makeToolPair(
          'live_step2',
          'snapshot',
          { viewMode: 'content' },
          { ok: true, action: 'snapshot', viewMode: 'content', contentMarkdown: '# Live\nKPI: $77,123', v7: { outcome: 'confirmed' } },
        ),
        makeNavSnapshot(3),
        makeNavSnapshot(4),
        makeNavSnapshot(5),
        makeNavSnapshot(6),
      ];
      const dec = await runChain(
        'agent/pre-step',
        [{ agent: fakeAgent, turn: 1, messages: [] }],
        async () => ({ kind: 'enter', messages: liveMsgs }),
      );
      assert.ok(JSON.stringify(dec.messages).includes('$77,123'), 'live agent/pre-step RoleKV must retain step-2 content fact');
      assert.match(dec.messages.at(-1).content[0].text, /\[Working Anchor\].*epoch=1/);
      // R3 P2-1: Live activity.json & compaction-epoch.json must immediately reflect compactionEpoch === 1 (> 0)
      // right after agent/pre-step completes the stride-6 fold (deterministic flush, zero sleep race).
      const actAfterFold1 = JSON.parse(readFileSync(liveActivityFile, 'utf8'));
      assert.equal(actAfterFold1.compactionEpoch, 1, 'live activity.json must emit compactionEpoch === 1 right after stride-6 fold');
      assert.equal(existsSync(capturedBridgeEnv.WCU_COMPACTION_EPOCH_FILE), true, 'live compaction-epoch.json must be persisted by fold 1');
      assert.equal(
        JSON.parse(readFileSync(capturedBridgeEnv.WCU_COMPACTION_EPOCH_FILE, 'utf8')).sessions['sess-live-ep'].epoch,
        1,
        'live compaction-epoch.json must immediately reflect epoch 1 after fold 1',
      );

      // Mid-window step 7 must NOT spuriously increment activity.json compactionEpoch
      liveMsgs.push(makeNavSnapshot(7));
      await runChain(
        'agent/pre-step',
        [{ agent: fakeAgent, turn: 1, messages: [] }],
        async () => ({ kind: 'enter', messages: liveMsgs }),
      );
      const actMidWindow = JSON.parse(readFileSync(liveActivityFile, 'utf8'));
      assert.equal(actMidWindow.compactionEpoch, 1, 'mid-window step 7 must NOT bump activity.json compactionEpoch');

      // Reaching step 12 advances stride-6 fold to epoch=2 -> BOTH compaction-epoch.json AND activity.json emit 2!
      for (let s = 8; s <= 12; s++) liveMsgs.push(makeNavSnapshot(s));
      const dec2 = await runChain(
        'agent/pre-step',
        [{ agent: fakeAgent, turn: 1, messages: [] }],
        async () => ({ kind: 'enter', messages: liveMsgs }),
      );
      assert.match(dec2.messages.at(-1).content[0].text, /\[Working Anchor\].*epoch=2/);
      const actAfterFold2 = JSON.parse(readFileSync(liveActivityFile, 'utf8'));
      assert.equal(actAfterFold2.compactionEpoch, 2, 'live activity.json must monotonically advance to compactionEpoch === 2 on second fold');

      // agent/pre-step awaits compactionEpochStore.flush() when epoch advances -> deterministic persistence with zero sleep!
      assert.equal(existsSync(capturedBridgeEnv.WCU_COMPACTION_EPOCH_FILE), true, 'live compaction-epoch.json must be written');
      const liveEpochJson = JSON.parse(readFileSync(capturedBridgeEnv.WCU_COMPACTION_EPOCH_FILE, 'utf8'));
      assert.equal(liveEpochJson.sessions['sess-live-ep'].epoch, 2);
    } finally {
      for (const dispose of disposers) {
        try { dispose?.(); } catch {}
      }
    }

    results.coldStartAndBoundedMaps = {
      passed: true,
      camelLoadedAtImport: probeOut.camelLoaded,
      coldImportMs: probeOut.coldMs,
      sessionOverridesCap: store.sessionOverrides.size,
      sweptTrackedSessions: store.trackedSessions.size,
      sweptTrackedAgents: store.trackedAgents.size,
    };
  }

  console.log(JSON.stringify({ passed: true, suite: 'v7-iter5-w11-dsh-rolekv', results }));
} finally {
  rmSync(root, { recursive: true, force: true });
}
