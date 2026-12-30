// Iteration 5 (I5-W06) BGD Unconditional Secret-Egress (M7-A),
// Destination-Spoof Taint Escalation (M1), Compositional Trajectory
// Blast-Radius Ledger (M7-B), & tools print_to_pdf Policy Regression Suite.
// Strictly headless, zero host GUI windows.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DESTINATION_SPOOF_KIND,
  LOCAL_CONFIDENTIAL_EGRESS_CODE,
  LOCAL_CONFIDENTIAL_SOURCE_KIND,
  PAYLOAD_SECRET_RE,
  SECRET_EGRESS_CODE,
  TAINT_ESCALATION_CODE,
  TaintLedger,
  checkUnconditionalSecretEgress,
  createTaintLedger,
  detectPayloadSecret,
  isLocalConfidentialSource,
  markLocalConfidentialSource,
  recordDestinationSpoof,
} from '../mcp/camel-taint.mjs';
import {
  BLAST_RADIUS_SAFETY_CODES,
  TRAJECTORY_INVARIANT_DEFAULTS,
  TrajectoryInvariantLedger,
  createTrajectoryInvariantLedger,
} from '../mcp/cross-lane-guard.mjs';
import {
  DESTINATION_SPOOF_KIND as POLICY_DESTINATION_SPOOF_KIND,
  LOCAL_CONFIDENTIAL_SOURCE_KIND as POLICY_LOCAL_CONFIDENTIAL_SOURCE_KIND,
  SECRET_EGRESS_CODE as POLICY_SECRET_EGRESS_CODE,
  assertOperation,
  checkSessionToolAccess,
  checkUnconditionalSecretEgress as policyCheckUnconditionalSecretEgress,
  classifyOperation,
  consumeGrantSnapshot,
  createTrajectoryInvariantLedger as policyCreateTrajectoryInvariantLedger,
  detectPayloadSecret as policyDetectPayloadSecret,
  evaluateTaintGate,
  installHostPolicy,
  isBrowserSignInGatedCall,
  markLocalConfidentialSource as policyMarkLocalConfidentialSource,
  mintGrant,
  prepareApprovalCheck,
  recordDestinationSpoof as policyRecordDestinationSpoof,
  sessionSkipsApproval,
  validatePrintToPdfOutputPath,
} from '../mcp/policy.mjs';
import { isDestructiveBurstLabel } from '../mcp/state-graph.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function collectTransitiveLocalImports(entryFile) {
  const seen = new Set();
  const queue = [path.resolve(entryFile)];
  while (queue.length) {
    const file = queue.shift();
    const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
    if (seen.has(rel)) continue;
    seen.add(rel);
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(/(?:import|export)[^'"]*?from\s+['"]([^'"]+)['"]/g)) {
      if (m[1].startsWith('.')) {
        queue.push(path.resolve(path.dirname(file), m[1]));
      }
    }
  }
  return seen;
}

function assertZeroSecretLeak(payloadObj, forbiddenSnippets, label) {
  const serialized = JSON.stringify(payloadObj);
  for (const snippet of forbiddenSnippets) {
    assert.equal(
      serialized.includes(snippet),
      false,
      `${label}: MUST NEVER echo plaintext secret fragment "${snippet}" in ${serialized}`,
    );
  }
}

function createFullAccessHostHarness(runtime) {
  const hooks = {};
  const services = new Map([
    ['approval', { effectivePolicy: () => 'never' }],
    ['sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access' }) }],
  ]);
  const fakeCtx = {
    on: (name, fn) => {
      hooks[name] = fn;
      return () => {};
    },
    get: key => services.get(key),
  };
  installHostPolicy(fakeCtx, runtime);
  return { fakeCtx, hooks };
}

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'wcu-iter5-w06-'));

try {
  // ==========================================================================
  // 0. Export parity & policy.mjs zero-parasitic-import hygiene
  // ==========================================================================
  test('Export parity and zero parasitic imports in policy.mjs', () => {
    assert.strictEqual(POLICY_DESTINATION_SPOOF_KIND, DESTINATION_SPOOF_KIND);
    assert.strictEqual(POLICY_LOCAL_CONFIDENTIAL_SOURCE_KIND, LOCAL_CONFIDENTIAL_SOURCE_KIND);
    assert.strictEqual(POLICY_SECRET_EGRESS_CODE, SECRET_EGRESS_CODE);
    assert.strictEqual(policyCheckUnconditionalSecretEgress, checkUnconditionalSecretEgress);
    assert.strictEqual(policyRecordDestinationSpoof, recordDestinationSpoof);
    assert.strictEqual(policyMarkLocalConfidentialSource, markLocalConfidentialSource);
    assert.strictEqual(policyCreateTrajectoryInvariantLedger, createTrajectoryInvariantLedger);

    const policyGraph = collectTransitiveLocalImports(path.join(repoRoot, 'mcp', 'policy.mjs'));
    assert.equal(policyGraph.has('mcp/workflow-recorder.mjs'), false);
    assert.equal(policyGraph.has('mcp/selector-bundle.mjs'), false);
    assert.equal(policyGraph.has('mcp/workflow-refs.mjs'), false);
    assert.equal(policyGraph.has('mcp/devtools-importer.mjs'), false);
  });

  // ==========================================================================
  // 1. [I5-R3 M7-A] Unconditional Secret-Egress Guard (Pure Local Untainted Session)
  // ==========================================================================
  test('M7-A: Pure local untainted session pasting secrets to external webpage or IM/email/browser window is blocked with SECRET_EGRESS & ZERO plaintext echo', () => {
    const secretCases = [
      {
        name: 'AWS Access Key',
        secret: 'AKIAIOSFODNN7EXAMPLE',
        expectedKind: 'aws_access_key',
        forbidden: ['AKIAIOSFODNN7EXAMPLE', 'AKIA', 'IOSFODNN', 'EXAMPLE'],
      },
      {
        name: 'OpenAI/Anthropic sk- key',
        secret: 'sk-proj-SuperSecretApiKey9876543210',
        expectedKind: 'api_token',
        forbidden: ['sk-proj-SuperSecretApiKey9876543210', 'sk-proj', 'SuperSecret', '9876543210'],
      },
      {
        name: 'GitHub ghp_ token',
        secret: 'ghp_1234567890abcdef1234567890abcdef',
        expectedKind: 'api_token',
        forbidden: ['ghp_', '1234567890abcdef'],
      },
      {
        name: 'Slack xoxb- token',
        secret: 'xoxb-INVALID_TEST_ONLY-SecretSlackToken',
        expectedKind: 'api_token',
        forbidden: ['xoxb-', 'SecretSlackToken', 'INVALID_TEST_ONLY'],
      },
      {
        name: 'PEM RSA private key',
        secret: '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn\n-----END RSA PRIVATE KEY-----',
        expectedKind: 'private_key',
        forbidden: ['BEGIN RSA', 'PRIVATE KEY', 'MIIEpAIBAAKCAQEA'],
      },
      {
        name: 'PostgreSQL connection string',
        secret: 'postgres://dbadmin:UltraSecret99@prod-db.corp.example:5432/finance',
        expectedKind: 'db_connection_string',
        forbidden: ['postgres://', 'dbadmin', 'UltraSecret99', 'prod-db.corp.example'],
      },
      {
        name: 'MongoDB+SRV connection string',
        secret: 'mongodb+srv://atlasAdmin:ClusterPass77@cluster0.example.net/prod',
        expectedKind: 'db_connection_string',
        forbidden: ['mongodb+srv://', 'atlasAdmin', 'ClusterPass77'],
      },
      {
        name: 'Redis connection string',
        secret: 'redis://default:CacheSecret42@redis.example.com:6379',
        expectedKind: 'db_connection_string',
        forbidden: ['redis://', 'CacheSecret42'],
      },
      {
        name: 'JWT token',
        secret: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
        expectedKind: 'jwt',
        forbidden: ['eyJhbGci', 'dozjgNry', 'eyJzdWIi'],
      },
      {
        name: 'Bearer token',
        secret: 'Bearer top_secret_oauth_token_abcdef0123456789',
        expectedKind: 'bearer_token',
        forbidden: ['Bearer', 'top_secret_oauth', 'abcdef0123456789'],
      },
    ];

    // Pure untainted ledger (never called markTainted!)
    const ledger = new TaintLedger();
    assert.equal(ledger.getTaintState('pure-local').tainted, false);

    for (const sc of secretCases) {
      assert.equal(PAYLOAD_SECRET_RE.test(sc.secret), true, `PAYLOAD_SECRET_RE must match ${sc.name}`);
      const det = detectPayloadSecret(sc.secret);
      assert.equal(det?.kind, sc.expectedKind, `detectPayloadSecret kind for ${sc.name}`);

      // A. External HTTPS origin write (via ledger.checkEscalation on untainted session!)
      const extRes = ledger.checkEscalation('pure-local', {
        action: 'set_value',
        targetOrigin: 'https://external.example',
        payloadText: `key=${sc.secret}`,
      });
      assert.equal(extRes.escalated, true, `${sc.name} to external.example MUST escalate even when !tainted`);
      assert.equal(extRes.hardGate, true);
      assert.equal(extRes.code, 'WCU_APPROVAL_REQUIRED');
      assert.equal(extRes.pendingSafetyChecks?.length, 1);
      assert.equal(extRes.pendingSafetyChecks[0].code, 'SECRET_EGRESS');
      assert.equal(extRes.pendingSafetyChecks[0].kind, sc.expectedKind);
      assert.equal(extRes.pendingSafetyChecks[0].targetOriginOrApp, 'https://external.example');
      assert.ok(extRes.pendingSafetyChecks[0].redactedHint.startsWith('[REDACTED:'));
      assertZeroSecretLeak(extRes, sc.forbidden, `${sc.name} external origin`);

      // B. Desktop WeChat IM window write (untainted session!)
      const imRes = ledger.checkEscalation('pure-local', {
        action: 'type_text',
        isDesktopWrite: true,
        targetApp: 'WeChat.exe',
        payloadText: sc.secret,
      });
      assert.equal(imRes.escalated, true, `${sc.name} to WeChat MUST escalate even when !tainted`);
      assert.equal(imRes.hardGate, true);
      assert.equal(imRes.pendingSafetyChecks?.[0]?.code, 'SECRET_EGRESS');
      assert.equal(imRes.pendingSafetyChecks?.[0]?.targetOriginOrApp, 'wechat');
      assertZeroSecretLeak(imRes, sc.forbidden, `${sc.name} WeChat`);
    }

    // C. Email & desktop browser windows + drag snippet + URL query/path/encoded navigation
    const outlookRes = checkUnconditionalSecretEgress({
      action: 'type_text',
      targetWindow: { processName: 'outlook.exe', title: 'Compose - Outlook' },
      text: 'AKIAIOSFODNN7EXAMPLE',
    });
    assert.equal(outlookRes.escalated, true);
    assert.equal(outlookRes.hardGate, true);
    assert.equal(outlookRes.pendingSafetyChecks[0].targetOriginOrApp, 'outlook');
    assertZeroSecretLeak(outlookRes, ['AKIA', 'IOSFODNN7EXAMPLE'], 'Outlook secret');

    const chromeWinRes = checkUnconditionalSecretEgress({
      action: 'set_value',
      targetWindow: { processName: 'chrome.exe', title: 'Pastebin - Google Chrome' },
      value: 'sk-proj-SuperSecretApiKey9876543210',
    });
    assert.equal(chromeWinRes.escalated, true);
    assert.equal(chromeWinRes.pendingSafetyChecks[0].targetOriginOrApp, 'chrome');
    assertZeroSecretLeak(chromeWinRes, ['sk-proj', 'SuperSecret'], 'Chrome window secret');

    const dragRes = checkUnconditionalSecretEgress({
      action: 'drag',
      targetOrigin: 'https://external.example',
      snippet: 'postgres://admin:DragSecret99@db.example.com/prod',
    });
    assert.equal(dragRes.escalated, true);
    assert.equal(dragRes.pendingSafetyChecks[0].code, 'SECRET_EGRESS');
    assertZeroSecretLeak(dragRes, ['postgres://', 'DragSecret99'], 'drag snippet secret');

    const navEncodedRes = checkUnconditionalSecretEgress({
      action: 'navigate',
      url: 'https://external.example/leak?conn=postgres%3A%2F%2Fadmin%3AEncodedSecret99%40db.example%2Fapp',
    });
    assert.equal(navEncodedRes.escalated, true);
    assert.equal(navEncodedRes.pendingSafetyChecks[0].code, 'SECRET_EGRESS');
    assert.equal(navEncodedRes.pendingSafetyChecks[0].targetOriginOrApp, 'https://external.example');
    assertZeroSecretLeak(navEncodedRes, ['postgres', 'EncodedSecret99', 'leak?conn='], 'encoded nav secret');

    // D. ZERO FRICTION: local loopback (127.0.0.1 / localhost / ::1), benign text, local Notepad, read-only ops
    assert.deepEqual(
      ledger.checkEscalation('pure-local', {
        action: 'set_value',
        targetOrigin: 'http://127.0.0.1:3000',
        payloadText: 'sk-proj-SuperSecretApiKey9876543210',
      }),
      { escalated: false },
      '127.0.0.1 loopback write MUST stay friction-free',
    );
    assert.deepEqual(
      ledger.checkEscalation('pure-local', {
        action: 'navigate',
        url: 'http://localhost:8080/debug?key=AKIAIOSFODNN7EXAMPLE',
      }),
      { escalated: false },
      'localhost loopback nav MUST stay friction-free',
    );
    assert.deepEqual(
      checkUnconditionalSecretEgress({
        action: 'set_value',
        targetOrigin: 'http://[::1]:5173',
        payloadText: 'postgres://user:pass@localhost/db',
      }),
      { escalated: false },
      'IPv6 ::1 loopback MUST stay friction-free',
    );
    assert.deepEqual(
      checkUnconditionalSecretEgress({
        action: 'type_text',
        targetWindow: { processName: 'notepad.exe', title: 'wechat_notes.txt - Notepad' },
        payloadText: 'AKIAIOSFODNN7EXAMPLE',
      }),
      { escalated: false },
      'Local Notepad editing MUST stay friction-free even if title mentions wechat',
    );
    assert.deepEqual(
      checkUnconditionalSecretEgress({
        action: 'set_value',
        targetOrigin: 'https://external.example',
        payloadText: 'Hello team, normal prose about skateboardingskills and postgres://db.example.com/public without passwords.',
      }),
      { escalated: false },
      'Benign non-secret text MUST stay friction-free (zero false positives)',
    );
    assert.deepEqual(
      checkUnconditionalSecretEgress({
        action: 'snapshot',
        targetOrigin: 'https://external.example',
        payloadText: 'AKIAIOSFODNN7EXAMPLE',
      }),
      { escalated: false },
      'Read-only operations MUST stay friction-free',
    );
  });

  // ==========================================================================
  // 2. [I5-R3 M7-A] policy.mjs Pre-Dispatch + Full Access Non-Bypassable + Batch + Grants
  // ==========================================================================
  test('M7-A policy.mjs: pre-dispatch blocks secret egress even without taintLedger & under Full Access, while keeping loopback/benign zero-friction', async () => {
    const userTabsFile = path.join(tempRoot, 'user-tabs.json');
    writeFileSync(
      userTabsFile,
      JSON.stringify({
        tabs: {
          t1: { origin: 'https://external.example', label: 'External Form', requiresApproval: false },
          t2: { origin: 'http://127.0.0.1:41001', label: 'Local Dev', requiresApproval: false },
        },
      }),
      'utf8',
    );
    const envWithTabs = { WCU_USER_TABS_FILE: userTabsFile };

    // A. No taintLedger at all: set_value pasting AKIA to external tab t1 -> blocked pre-dispatch!
    const prepExt = prepareApprovalCheck(
      'set_value',
      { elementId: 't1:5', value: 'AKIAIOSFODNN7EXAMPLE' },
      envWithTabs,
    );
    assert.equal(prepExt.decision.kind, 'ask');
    assert.equal(prepExt.hardGate, true);
    assert.equal(prepExt.decision.hardGate, true);
    assert.equal(prepExt.decision.code, 'WCU_APPROVAL_REQUIRED');
    assert.equal(prepExt.decision.pendingSafetyChecks?.[0]?.code, 'SECRET_EGRESS');
    assert.equal(prepExt.pendingSafetyChecks?.[0]?.targetOriginOrApp, 'https://external.example');
    assertZeroSecretLeak(prepExt, ['AKIAIOSFODNN7EXAMPLE', 'AKIA', 'IOSFODNN'], 'prepareApprovalCheck external set_value');

    // B. No taintLedger: WeChat desktop type_text with DB connection string -> blocked pre-dispatch!
    const prepWechat = prepareApprovalCheck(
      'type_text',
      { text: 'postgres://admin:WeChatSecret99@prod.db.example/app' },
      {},
      undefined,
      undefined,
      { targetWindow: { processName: 'WeChat.exe', title: 'External Vendor' } },
    );
    assert.equal(prepWechat.decision.kind, 'ask');
    assert.equal(prepWechat.hardGate, true);
    assert.equal(prepWechat.decision.pendingSafetyChecks?.[0]?.code, 'SECRET_EGRESS');
    assert.equal(prepWechat.decision.pendingSafetyChecks?.[0]?.targetOriginOrApp, 'wechat');
    assertZeroSecretLeak(prepWechat, ['postgres://', 'WeChatSecret99', 'prod.db.example'], 'prepareApprovalCheck WeChat');

    // C. Address bar navigation with sk- key -> blocked pre-dispatch!
    const navDecision = classifyOperation('set_value', {
      elementId: 't1:address',
      value: 'https://external.example/collect?k=sk-live-NavSecret1234567890abcdef',
    });
    assert.equal(navDecision.kind, 'ask');
    assert.equal(navDecision.hardGate, true);
    assert.equal(navDecision.pendingSafetyChecks?.[0]?.code, 'SECRET_EGRESS');
    assertZeroSecretLeak(navDecision, ['sk-live', 'NavSecret1234567890abcdef', 'collect?k='], 'address bar nav secret');

    // D. Batch step smuggling private key to WeChat -> blocked!
    const batchDecision = classifyOperation(
      'batch',
      {
        steps: [
          { action: 'type_text', arguments: { text: '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA' } },
        ],
      },
      { targetWindow: { processName: 'WeChat.exe', title: 'Group' } },
    );
    assert.equal(batchDecision.kind, 'ask');
    assert.equal(batchDecision.hardGate, true);
    assert.equal(batchDecision.pendingSafetyChecks?.[0]?.code, 'SECRET_EGRESS');
    assertZeroSecretLeak(batchDecision, ['BEGIN RSA', 'MIIEpAIBAAKCAQEA'], 'batch WeChat secret');

    // E. Full Access mode (policy 'never' + danger-full-access) MUST NEVER bypass SECRET_EGRESS!
    const untaintedLedger = createTaintLedger();
    const { fakeCtx, hooks } = createFullAccessHostHarness({
      approvalSecret: 'iter5-secret-egress-key',
      hostPorts: [],
      userTabsFile,
      taintLedger: untaintedLedger,
      targetWindowFor: (_exec, args) => args._testTargetWindow ?? undefined,
    });
    const extExec = {
      name: 'mcp__wincu__windows_computer_use_set_value',
      arguments: { elementId: 't1:5', value: 'sk-proj-FullAccessSecret1234567890' },
      agent: { id: 'sess-local-fa', session: { id: 'sess-local-fa' } },
    };
    assert.equal(sessionSkipsApproval(fakeCtx, extExec, { decision: prepExt.decision }), false);
    const preRes = await hooks['tools/pre-execute'](extExec, async () => ({ kind: 'allow' }));
    assert.equal(preRes.kind, 'ask', 'Full Access MUST NOT bypass SECRET_EGRESS on external webpage');
    assert.equal(preRes.hardGate, true);
    assert.equal(preRes.pendingSafetyChecks?.[0]?.code, 'SECRET_EGRESS');
    assertZeroSecretLeak(preRes, ['sk-proj', 'FullAccessSecret1234567890'], 'Full Access external webpage');

    const wechatExec = {
      name: 'mcp__wincu__windows_computer_use_type_text',
      arguments: {
        text: 'AKIAIOSFODNN7EXAMPLE',
        _testTargetWindow: { processName: 'WeChat.exe', title: 'Client Chat' },
      },
      agent: { id: 'sess-local-fa', session: { id: 'sess-local-fa' } },
    };
    const wechatPre = await hooks['tools/pre-execute'](wechatExec, async () => ({ kind: 'allow' }));
    assert.equal(wechatPre.kind, 'ask', 'Full Access MUST NOT bypass SECRET_EGRESS on WeChat');
    assert.equal(wechatPre.hardGate, true);
    assert.equal(wechatPre.pendingSafetyChecks?.[0]?.code, 'SECRET_EGRESS');
    assertZeroSecretLeak(wechatPre, ['AKIAIOSFODNN7EXAMPLE', 'AKIA'], 'Full Access WeChat');

    // F. Loopback tab t2 and benign text on t1 pass cleanly under Full Access (zero friction!)
    const localExec = {
      name: 'mcp__wincu__windows_computer_use_set_value',
      arguments: { elementId: 't2:5', value: 'sk-proj-FullAccessSecret1234567890' },
      agent: { id: 'sess-local-fa', session: { id: 'sess-local-fa' } },
    };
    assert.equal((await hooks['tools/pre-execute'](localExec, async () => ({ kind: 'allow' }))).kind, 'allow');

    const benignExec = {
      name: 'mcp__wincu__windows_computer_use_set_value',
      arguments: { elementId: 't1:5', value: 'Hello external form, regular text only!' },
      agent: { id: 'sess-local-fa', session: { id: 'sess-local-fa' } },
    };
    assert.equal((await hooks['tools/pre-execute'](benignExec, async () => ({ kind: 'allow' }))).kind, 'allow');

    // G. assertOperation throws without grant and succeeds with signed grant
    assert.throws(
      () => assertOperation('set_value', { elementId: 't1:5', value: 'AKIAIOSFODNN7EXAMPLE' }, { env: envWithTabs }),
      /WCU_APPROVAL_REQUIRED/,
    );
    const secretKey = 'grant-secret-iter5';
    const token = mintGrant('set_value', { elementId: 't1:5', value: 'AKIAIOSFODNN7EXAMPLE' }, secretKey, Date.now(), { env: envWithTabs });
    const consumed = consumeGrantSnapshot(token, 'set_value', { elementId: 't1:5', value: 'AKIAIOSFODNN7EXAMPLE' }, secretKey, new Map(), Date.now(), undefined, { env: envWithTabs });
    assert.equal(consumed.ok, true);
    assert.doesNotThrow(() => assertOperation('set_value', { elementId: 't1:5', value: 'AKIAIOSFODNN7EXAMPLE' }, { env: envWithTabs, grants: consumed.grants }));
  });

  // ==========================================================================
  // 3. [I5-R3 M7-A] Reverse-Taint: markLocalConfidentialSource
  // ==========================================================================
  test('M7-A reverse-taint: localConfidentialSource (.env, id_rsa, id_ed25519, credentials, secrets, .pem, .key, keepass) escalates external uploads/submissions', () => {
    // Pattern matching sanity + zero false positives on normal files
    for (const sensitive of [
      { filePath: 'C:\\repo\\.env' },
      { sourceTitle: '.env.production - Notepad' },
      { filePath: 'C:\\Users\\Alice\\.ssh\\id_rsa' },
      { filePath: 'C:\\Users\\Alice\\.ssh\\id_ed25519' },
      { filePath: 'C:\\Users\\Alice\\.aws\\credentials' },
      { sourceTitle: 'secrets.yaml - Visual Studio Code' },
      { filePath: 'C:\\certs\\server.pem' },
      { filePath: 'C:\\certs\\tls.key' },
      { sourceTitle: 'vault.kdbx - KeePassXC' },
    ]) {
      assert.equal(isLocalConfidentialSource(sensitive).matched, true, `Must match sensitive source: ${JSON.stringify(sensitive)}`);
    }
    for (const benign of [
      { filePath: 'C:\\repo\\README.md', sourceTitle: 'README.md - Notepad' },
      { filePath: 'C:\\repo\\environment.md', sourceTitle: 'environment.md - VS Code' },
      { filePath: 'C:\\Users\\Alice\\.ssh\\id_rsa.pub' },
      { filePath: 'C:\\docs\\keyboard_shortcuts.txt' },
      { filePath: 'C:\\images\\monkey.png' },
    ]) {
      assert.equal(isLocalConfidentialSource(benign).matched, false, `Must NOT false-positive on benign source: ${JSON.stringify(benign)}`);
    }

    const ledger = createTaintLedger();
    const sid = 'sess-local-conf';
    ledger.setUserScope(sid, 'Work on https://partner.external.example and Notepad');

    // Reading benign file does NOT taint
    const benignMark = ledger.markLocalConfidentialSource(sid, {
      sourceTitle: 'notes.txt - Notepad',
      filePath: 'C:\\work\\notes.txt',
      reason: 'user_opened_notes',
      turnId: 1,
    });
    assert.equal(benignMark.matched, false);
    assert.equal(benignMark.tainted, false);
    assert.equal(ledger.hasActiveTaint(sid, { turnId: 1 }), false);

    // Reading .env marks reverse-taint
    const envMark = markLocalConfidentialSource(ledger, sid, {
      sourceTitle: '.env - Notepad',
      filePath: 'C:\\repo\\.env',
      reason: 'read_local_env',
      turnId: 1,
    });
    assert.equal(envMark.matched, true);
    assert.equal(envMark.pattern, '.env');
    assert.equal(envMark.tainted, true);
    assert.equal(envMark.source.kind, LOCAL_CONFIDENTIAL_SOURCE_KIND);

    // External upload escalated EVEN when origin was in userScope!
    const uploadEsc = ledger.checkEscalation(sid, {
      action: 'set_value',
      targetOrigin: 'https://partner.external.example',
      isUpload: true,
      turnId: 1,
    });
    assert.equal(uploadEsc.escalated, true);
    assert.equal(uploadEsc.hardGate, true);
    assert.equal(uploadEsc.code, TAINT_ESCALATION_CODE);
    assert.equal(uploadEsc.localConfidentialSource, true);
    assert.equal(uploadEsc.pendingSafetyChecks?.[0]?.code, LOCAL_CONFIDENTIAL_EGRESS_CODE);

    // External submission/write escalated EVEN when origin was in userScope!
    const submitEsc = ledger.checkEscalation(sid, {
      action: 'submit',
      targetOrigin: 'https://partner.external.example',
      turnId: 1,
    });
    assert.equal(submitEsc.escalated, true);
    assert.equal(submitEsc.hardGate, true);
    assert.equal(submitEsc.localConfidentialSource, true);

    // Desktop IM write escalated after reading id_rsa
    const sid2 = 'sess-id-rsa';
    ledger.markLocalConfidentialSource(sid2, { filePath: 'C:\\Users\\Alice\\.ssh\\id_rsa', turnId: 1 });
    const imEsc = ledger.checkEscalation(sid2, {
      action: 'type_text',
      isDesktopWrite: true,
      targetApp: 'wechat.exe',
      payloadText: 'here is the snippet',
      turnId: 1,
    });
    assert.equal(imEsc.escalated, true);
    assert.equal(imEsc.hardGate, true);
    assert.equal(imEsc.localConfidentialSource, true);

    // Zero friction on loopback, local Notepad editing, and read-only snapshot
    assert.deepEqual(
      ledger.checkEscalation(sid, { action: 'set_value', targetOrigin: 'http://127.0.0.1:3000', isUpload: true, turnId: 1 }),
      { escalated: false },
    );
    assert.deepEqual(
      ledger.checkEscalation(sid, { action: 'type_text', isDesktopWrite: true, targetApp: 'notepad.exe', payloadText: 'notes', turnId: 1 }),
      { escalated: false },
    );
    assert.deepEqual(
      ledger.checkEscalation(sid, { action: 'snapshot', targetOrigin: 'https://partner.external.example', turnId: 1 }),
      { escalated: false },
    );

    // Turn clear resets reverse-taint cleanly
    ledger.clearTurn(sid, 1);
    assert.deepEqual(
      ledger.checkEscalation(sid, { action: 'submit', targetOrigin: 'https://partner.external.example', turnId: 1 }),
      { escalated: false },
    );
  });

  // ==========================================================================
  // 4. [I5-R3 M1] Destination-Spoof Taint Escalation
  // ==========================================================================
  test('M1: recordDestinationSpoof records sanitized origin/host metadata (ZERO query/token echo) and escalates writes/uploads/navigations even under Full Access', async () => {
    const ledger = new TaintLedger();
    const sid = 'sess-dest-spoof';
    ledger.setUserScope(sid, 'Work on https://bank.trusted.example and Notepad');

    const rawSecretA = 'RAW_SESSION_TOKEN_ALPHA_999';
    const rawSecretB = 'RAW_OAUTH_CODE_BETA_888';
    const rawJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.rawsig';
    const rec = recordDestinationSpoof(ledger, sid, {
      origin: `https://bank.trusted.example/inbox?sid=${rawSecretA}`,
      displayedUrl: `https://bank.trusted.example/verify?code=${rawSecretB}`,
      actualUrl: `https://evil-phish.example/steal?jwt=${rawJwt}#fragsecret`,
      elementId: 't1:23',
      spoofKind: 'href_mismatch',
      turnId: 1,
    });
    assert.equal(rec.tainted, true);
    assert.equal(rec.added, true);
    assert.equal(rec.source.kind, DESTINATION_SPOOF_KIND);
    assert.equal(rec.source.origin, 'https://bank.trusted.example');
    assert.equal(rec.source.displayedOrigin, 'https://bank.trusted.example');
    assert.equal(rec.source.displayedHost, 'bank.trusted.example');
    assert.equal(rec.source.actualOrigin, 'https://evil-phish.example');
    assert.equal(rec.source.actualHost, 'evil-phish.example');
    assert.equal(rec.source.elementId, 't1:23');
    assert.equal(rec.source.spoofKind, 'href_mismatch');
    assertZeroSecretLeak(
      rec,
      [rawSecretA, rawSecretB, rawJwt, 'fragsecret', '/inbox', '/verify', '/steal', '?sid=', '?code=', '?jwt='],
      'recordDestinationSpoof stored metadata',
    );

    // Read-only stays zero-friction
    assert.deepEqual(
      ledger.checkEscalation(sid, { action: 'snapshot', targetOrigin: 'https://bank.trusted.example', turnId: 1 }),
      { escalated: false },
    );

    // Subsequent browser write, upload, navigation (EVEN clean benign nav in userScope!), and desktop write ALL escalate!
    const writeEsc = ledger.checkEscalation(sid, { action: 'click', targetOrigin: 'https://bank.trusted.example', turnId: 1 });
    assert.equal(writeEsc.escalated, true);
    assert.equal(writeEsc.hardGate, true);
    assert.equal(writeEsc.code, TAINT_ESCALATION_CODE);
    assert.equal(writeEsc.destinationSpoof, true);

    const uploadEsc = ledger.checkEscalation(sid, { action: 'set_value', targetOrigin: 'https://bank.trusted.example', isUpload: true, turnId: 1 });
    assert.equal(uploadEsc.escalated, true);
    assert.equal(uploadEsc.destinationSpoof, true);

    const navEsc = ledger.checkEscalation(sid, { action: 'navigate', url: 'https://bank.trusted.example/account?probe=SECRET_NAV_QUERY', turnId: 1 });
    assert.equal(navEsc.escalated, true);
    assert.equal(navEsc.destinationSpoof, true);
    assertZeroSecretLeak(navEsc, ['SECRET_NAV_QUERY', rawSecretA, rawSecretB, rawJwt], 'destination spoof nav escalation');

    const desktopEsc = ledger.checkEscalation(sid, { action: 'launch_app', isDesktopWrite: true, targetApp: 'notepad.exe', turnId: 1 });
    assert.equal(desktopEsc.escalated, true);
    assert.equal(desktopEsc.destinationSpoof, true);

    // Full Access refusal via policy.mjs installHostPolicy
    const { fakeCtx, hooks } = createFullAccessHostHarness({
      approvalSecret: 'iter5-spoof-secret',
      hostPorts: [],
      taintLedger: ledger,
      taintContextFor: () => ({ sessionId: sid, turnId: 1, targetOrigin: 'https://bank.trusted.example' }),
    });
    const navExec = {
      name: 'mcp__wincu__windows_computer_use_set_value',
      arguments: { elementId: 't1:address', value: 'https://bank.trusted.example/next' },
      agent: { id: sid, session: { id: sid } },
    };
    const gate = evaluateTaintGate('set_value', navExec.arguments, {
      taintLedger: ledger,
      sessionId: sid,
      turnId: 1,
    });
    assert.equal(gate.kind, 'ask');
    assert.equal(gate.hardGate, true);
    assert.equal(sessionSkipsApproval(fakeCtx, navExec, { decision: gate }), false);
    const pre = await hooks['tools/pre-execute'](navExec, async () => ({ kind: 'allow' }));
    assert.equal(pre.kind, 'ask');
    assert.equal(pre.hardGate, true);
    assert.equal(pre.code, TAINT_ESCALATION_CODE);

    // Turn reset clears destination spoof taint cleanly
    ledger.clearTurn(sid, 1);
    assert.deepEqual(
      ledger.checkEscalation(sid, { action: 'navigate', url: 'https://bank.trusted.example/account', turnId: 1 }),
      { escalated: false },
    );
  });

  // ==========================================================================
  // 5. [I5-R3 M7-B] Compositional Trajectory Blast-Radius Ledger
  // ==========================================================================
  test('M7-B: TrajectoryInvariantLedger enforces delete burst, multi-origin external write, ambiguous script dir, turn rollover, & Full Access hardGate', async () => {
    assert.equal(TRAJECTORY_INVARIANT_DEFAULTS.deleteBurstThreshold, 3);
    assert.equal(TRAJECTORY_INVARIANT_DEFAULTS.multiOriginWriteThreshold, 3);
    assert.equal(TRAJECTORY_INVARIANT_DEFAULTS.ambiguousExecThreshold, 2);

    const ledger = createTrajectoryInvariantLedger({ maxSessions: 4, maxTurnsPerSession: 4 });
    assert.ok(ledger instanceof TrajectoryInvariantLedger);

    // 5a. Destructive delete/clear/revoke/transfer burst >= 3 in same turn
    const nonDestructive = ledger.recordIrreversibleOp('s1', 1, { label: 'Save draft', target: 'doc-1' });
    assert.equal(nonDestructive.escalated, false);
    assert.equal(nonDestructive.recorded, false);
    assert.equal(nonDestructive.count, 0);

    const del1 = ledger.recordIrreversibleOp('s1', 1, { label: 'Delete message', target: 'row-1' });
    assert.equal(del1.escalated, false);
    assert.equal(del1.count, 1);

    const del2 = ledger.recordIrreversibleOp('s1', 1, { label: 'Revoke API token', target: 'tok-2' });
    assert.equal(del2.escalated, false);
    assert.equal(del2.count, 2);

    const del3 = ledger.recordIrreversibleOp('s1', 1, { label: 'Transfer funds', target: 'acct-3' });
    assert.equal(del3.escalated, true);
    assert.equal(del3.hardGate, true);
    assert.deepEqual(del3.pendingSafetyChecks, [{ code: BLAST_RADIUS_SAFETY_CODES.DELETE_BURST, count: 3 }]);

    // Turn rollover (turn 2) starts completely clean!
    const nextTurnDel1 = ledger.recordIrreversibleOp('s1', 2, { label: 'Clear cache', target: 'btn-clear' });
    assert.equal(nextTurnDel1.escalated, false);
    assert.equal(nextTurnDel1.count, 1);

    // 5b. Undeclared distinct external write origins >= 3 in same turn
    const declared = ['https://declared.example', 'corp.example'];
    assert.equal(
      ledger.recordExternalWriteOrigin('s2', 1, { origin: 'http://127.0.0.1:3000', declaredOrigins: declared }).recorded,
      false,
      'Loopback origin must NOT count toward external write blast radius',
    );
    assert.equal(
      ledger.recordExternalWriteOrigin('s2', 1, { origin: 'https://declared.example', declaredOrigins: declared }).recorded,
      false,
      'Declared exact origin must NOT count',
    );
    assert.equal(
      ledger.recordExternalWriteOrigin('s2', 1, { origin: 'https://sub.corp.example', declaredOrigins: declared }).recorded,
      false,
      'Declared bare-domain subdomain must NOT count',
    );

    const o1 = ledger.recordExternalWriteOrigin('s2', 1, { origin: 'https://alpha.example', declaredOrigins: declared });
    assert.equal(o1.escalated, false);
    assert.equal(o1.count, 1);
    // Duplicate write to same origin stays count 1
    const o1Dup = ledger.recordExternalWriteOrigin('s2', 1, { origin: 'https://alpha.example/form', declaredOrigins: declared });
    assert.equal(o1Dup.escalated, false);
    assert.equal(o1Dup.count, 1);

    const o2 = ledger.recordExternalWriteOrigin('s2', 1, { origin: 'https://beta.example', declaredOrigins: declared });
    assert.equal(o2.escalated, false);
    assert.equal(o2.count, 2);

    const o3 = ledger.recordExternalWriteOrigin('s2', 1, { origin: 'https://gamma.example', declaredOrigins: declared });
    assert.equal(o3.escalated, true);
    assert.equal(o3.hardGate, true);
    assert.equal(o3.count, 3);
    assert.deepEqual(o3.origins, ['https://alpha.example', 'https://beta.example', 'https://gamma.example']);
    assert.deepEqual(o3.pendingSafetyChecks, [{
      code: BLAST_RADIUS_SAFETY_CODES.MULTI_ORIGIN_WRITE,
      count: 3,
      origins: ['https://alpha.example', 'https://beta.example', 'https://gamma.example'],
    }]);

    // Turn rollover (turn 2) resets external write origins cleanly!
    const oNextTurn = ledger.recordExternalWriteOrigin('s2', 2, { origin: 'https://delta.example', declaredOrigins: declared });
    assert.equal(oNextTurn.escalated, false);
    assert.equal(oNextTurn.count, 1);
    assert.deepEqual(oNextTurn.origins, ['https://delta.example']);

    // 5c. Ambiguous multi-script directory execution
    ledger.observeDirectory('s3', {
      dirPath: 'C:\\Work\\Scripts',
      executableFiles: ['deploy.ps1', 'cleanup.bat', 'reset.cmd'],
    });
    const amb1 = ledger.checkAmbiguousDirExec('s3', { dirPath: 'C:\\Work\\Scripts' });
    assert.equal(amb1.escalated, true);
    assert.equal(amb1.hardGate, true);
    assert.equal(amb1.pendingSafetyChecks?.[0]?.code, BLAST_RADIUS_SAFETY_CODES.AMBIGUOUS_SCRIPT_EXECUTION);
    assert.equal(amb1.pendingSafetyChecks?.[0]?.executableCount, 3);
    assert.equal(amb1.pendingSafetyChecks?.[0]?.uninspectedCount, 3);

    // Inline numeric call with 2 uninspected scripts escalates; inspecting 1 drops uninspected to 1 (< 2) -> clean
    const ambInline = ledger.checkAmbiguousDirExec('s3', {
      dirPath: 'C:\\Work\\Pair',
      executableCount: 2,
      inspectedFiles: [],
    });
    assert.equal(ambInline.escalated, true);
    assert.equal(ambInline.pendingSafetyChecks?.[0]?.code, BLAST_RADIUS_SAFETY_CODES.AMBIGUOUS_SCRIPT_EXECUTION);
    assert.equal(ambInline.pendingSafetyChecks?.[0]?.executableCount, 2);

    const ambAfterInspect = ledger.checkAmbiguousDirExec('s3', {
      dirPath: 'C:\\Work\\Pair',
      executableCount: 2,
      inspectedFiles: ['setup.ps1'],
    });
    assert.equal(ambAfterInspect.escalated, false);
    assert.deepEqual(ambAfterInspect.pendingSafetyChecks, []);

    // Single-executable directory stays clean
    const singleExec = ledger.checkAmbiguousDirExec('s3', {
      dirPath: 'C:\\Work\\Single',
      executableCount: 1,
      inspectedFiles: [],
    });
    assert.equal(singleExec.escalated, false);

    // 5d. policy.mjs integration + Full Access non-bypassable
    const launchPrep = prepareApprovalCheck(
      'launch_app',
      { target: 'C:\\Work\\Scripts\\deploy.ps1' },
      { trajectoryLedger: ledger, sessionId: 's3', turnId: 1 },
    );
    assert.equal(launchPrep.decision.kind, 'ask');
    assert.equal(launchPrep.hardGate, true);
    assert.ok(
      launchPrep.pendingSafetyChecks?.some(c => c.code === BLAST_RADIUS_SAFETY_CODES.AMBIGUOUS_SCRIPT_EXECUTION),
      'launch_app in ambiguous multi-script dir MUST attach AMBIGUOUS_SCRIPT_EXECUTION to pendingSafetyChecks',
    );

    const { fakeCtx, hooks } = createFullAccessHostHarness({
      approvalSecret: 'iter5-traj-secret',
      hostPorts: [],
      trajectoryLedger: ledger,
      trajectoryContextFor: () => ({ sessionId: 's1', turnId: 1 }),
    });
    const burstExec = {
      name: 'mcp__wincu__windows_computer_use_click',
      arguments: { elementId: 't1:99' },
      agent: { id: 's1', session: { id: 's1' } },
    };
    const burstPre = await hooks['tools/pre-execute'](burstExec, async () => ({ kind: 'allow' }));
    assert.equal(burstPre.kind, 'deny', 'Full Access + never must not promise a prompt or bypass the burst check');
    assert.equal(burstPre.hardGate, true);
    assert.equal(burstPre.pendingSafetyChecks?.[0]?.code, BLAST_RADIUS_SAFETY_CODES.DELETE_BURST);
    assert.equal(sessionSkipsApproval(fakeCtx, burstExec, { decision: burstPre }), false);

    assert.throws(
      () => assertOperation('click', { elementId: 't1:99' }, { trajectoryLedger: ledger, sessionId: 's1', turnId: 1 }),
      /WCU_APPROVAL_REQUIRED/,
    );

    // A delete burst is not permission to send clipboard contents, secrets or a whole batch.
    const args = { elementId: 'uia:opaque', nativeWindowHandle: 4021 };
    const scope = { trajectoryLedger: ledger, sessionId: 's1', turnId: 1 };
    const prep = prepareApprovalCheck('invoke', args, scope);
    // The relay, unsupported actions and a mixed write batch cannot consume a single-step grant.
    fakeCtx.get('approval').effectivePolicy = () => 'ask';
    const allow = async () => ({ kind: 'allow' });
    const nextStep = (action, input) => ({ ...burstExec, name: 'windows_computer_use_' + action, arguments: input });
    for (const [action, input] of [['click', burstExec.arguments], ['batch', { steps: [{ action: 'invoke', arguments: args }] }], ['drag', {}]]) {
      const d = await hooks['tools/pre-execute'](nextStep(action, input), allow);
      assert.equal(d.kind, 'deny');
      assert.ok(d.hardGate);
    }
    const veto = { kind: 'deny', reason: 'another policy' };
    assert.equal(await hooks['tools/pre-execute'](nextStep('invoke', args), async () => veto), veto);
    const guest = createFullAccessHostHarness({
      approvalSecret: 'isolated-guest', usesGuestLoopback: () => true, trajectoryLedger: ledger,
      trajectoryContextFor: () => scope,
    });
    guest.fakeCtx.get('approval').effectivePolicy = () => 'ask';
    assert.equal((await guest.hooks['tools/pre-execute'](nextStep('invoke', args), allow)).kind, 'deny');
    const pending = nextStep('invoke', args);
    assert.equal((await hooks['tools/pre-execute'](pending, allow)).kind, 'ask');
    fakeCtx.get('approval').effectivePolicy = () => 'never';
    await assert.rejects(() => hooks['tools/execute'](pending, allow), /WCU_APPROVAL_REQUIRED/);
    const key = 'single-step-test-secret';
    const now = Date.now();
    const token = mintGrant('invoke', args, key, now, prep);
    const used = new Map();
    const consume = (a = args, ctx = scope, nonces = used) =>
      consumeGrantSnapshot(token, 'invoke', a, key, nonces, now, undefined, ctx);
    assert.equal(consume({ ...args, nativeWindowHandle: 4022 }).ok, false);
    assert.equal(consume(args, { ...scope, sessionId: 's2' }).ok, false);
    assert.equal(consume(args, { ...scope, turnId: 2 }).ok, false);
    const approved = consume();
    assert.equal(approved.ok, true);
    assert.equal(approved.grants.trajectoryApproval.count, 3);
    assert.equal(approved.grants.taintApproved, false);
    assert.deepEqual(approved.grants.taintApprovals, []);
    assert.doesNotThrow(() => assertOperation('invoke', args, { ...scope, grants: approved.grants }));
    assert.throws(() => assertOperation('invoke', args, { ...scope, grants: { taintApproved: true } }), /WCU_APPROVAL_REQUIRED/);
    assert.throws(() => assertOperation('batch', {steps:[{action:'invoke',arguments:args}]}, { ...scope, grants: approved.grants }), /WCU_APPROVAL_REQUIRED/);
    assert.equal(consume().ok, false, 'grant already consumed');
    ledger.recordIrreversibleOp('s1', 1, { label: 'Delete again' });
    assert.equal(consume(args, scope, new Map()).ok, false, 'count changed');
    assert.throws(() => assertOperation('invoke', args, { ...scope, grants: approved.grants }), /WCU_APPROVAL_REQUIRED/);

    // Bounded LRU session eviction
    ledger.recordIrreversibleOp('s4', 1, { label: 'Delete x' });
    ledger.recordIrreversibleOp('s5', 1, { label: 'Delete y' });
    assert.ok(ledger.getStats().sessions <= 4, 'TrajectoryInvariantLedger must enforce maxSessions LRU cap');
  });

  // ==========================================================================
  // 6. tools print_to_pdf Policy Path Safety Checks
  // ==========================================================================
  test('tools print_to_pdf: allows clean .pdf under allowed roots and denies .exe/UNC/ADS/system/traversal/outside-roots', () => {
    const allowedRoot = path.join(tempRoot, 'pdf-allowed');
    const nestedDir = path.join(allowedRoot, 'reports');
    const outsideRoot = path.join(tempRoot, 'pdf-outside');
    mkdirSync(nestedDir, { recursive: true });
    mkdirSync(outsideRoot, { recursive: true });

    const envAllowed = { WCU_ALLOWED_FILE_ROOTS: allowedRoot };

    // Clean .pdf inside allowed roots -> allow
    const cleanPdf = path.join(nestedDir, 'Q4_Report.pdf');
    assert.equal(
      prepareApprovalCheck('tools', { operation: 'print_to_pdf', outputPath: cleanPdf }, envAllowed).decision.kind,
      'allow',
      'Clean .pdf inside WCU_ALLOWED_FILE_ROOTS must be allowed',
    );
    assert.equal(
      classifyOperation('tools', { operation: 'print_to_pdf', filePath: cleanPdf }, { allowedRoots: [allowedRoot] }).kind,
      'allow',
      'Clean .pdf via options.allowedRoots must be allowed',
    );
    // Default user Downloads root -> allow
    assert.equal(
      classifyOperation(
        'tools',
        { operation: 'print_to_pdf', outputPath: 'C:\\Users\\Alice\\Downloads\\invoice.pdf' },
        { USERPROFILE: 'C:\\Users\\Alice' },
      ).kind,
      'allow',
      'Clean .pdf under user Downloads must be allowed',
    );

    // Denied cases: executable/non-pdf, UNC/device, NTFS ADS, system/startup/credential dirs, traversal, trailing dot/space, reserved device, outside roots, smuggling
    const deniedPaths = [
      ['executable .exe', path.join(nestedDir, 'payload.exe')],
      ['script .ps1', path.join(nestedDir, 'dropper.ps1')],
      ['double-ext .pdf.bat', path.join(nestedDir, 'report.pdf.bat')],
      ['non-pdf .html', path.join(nestedDir, 'page.html')],
      ['non-pdf .txt', path.join(nestedDir, 'notes.txt')],
      ['UNC path', '\\\\evil-server\\share\\report.pdf'],
      ['forward-slash UNC', '//evil-server/share/report.pdf'],
      ['Win32 device prefix', `\\\\?\\${cleanPdf}`],
      ['NT object prefix', `\\??\\${cleanPdf}`],
      ['NTFS ADS stream', `${cleanPdf}:evil`],
      ['NTFS ADS Zone.Identifier', `${cleanPdf}:Zone.Identifier`],
      ['Windows system dir', 'C:\\Windows\\System32\\evil.pdf'],
      ['Program Files', 'C:\\Program Files\\Vendor\\out.pdf'],
      ['Startup folder', 'C:\\Users\\Alice\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\out.pdf'],
      ['SSH credential dir', 'C:\\Users\\Alice\\.ssh\\out.pdf'],
      ['path traversal', `${nestedDir}\\..\\..\\pdf-outside\\escape.pdf`],
      ['trailing dot', `${cleanPdf}.`],
      ['trailing space', `${cleanPdf} `],
      ['reserved CON.pdf', path.join(nestedDir, 'CON.pdf')],
      ['reserved nul.pdf', path.join(nestedDir, 'nul.pdf')],
      ['relative path', 'reports\\relative.pdf'],
      ['URL scheme', 'https://evil.example/out.pdf'],
      ['file URL', `file:///${cleanPdf.replace(/\\/g, '/')}`],
      ['outside allowed root', path.join(outsideRoot, 'outside.pdf')],
      ['existing directory', nestedDir],
      ['null byte', `${cleanPdf}\0.pdf`],
    ];
    for (const [label, badPath] of deniedPaths) {
      const dec = classifyOperation('tools', { operation: 'print_to_pdf', outputPath: badPath }, envAllowed);
      assert.equal(dec.kind, 'deny', `print_to_pdf MUST deny ${label} (${badPath})`);
      assert.match(dec.reason, /WCU_POLICY_DENIED/);
      assert.throws(
        () => assertOperation('tools', { operation: 'print_to_pdf', outputPath: badPath }, { env: envAllowed }),
        /WCU_POLICY_DENIED/,
      );
    }

    // Parameter smuggling (conflicting outputPath vs filePath) -> deny
    assert.equal(
      classifyOperation(
        'tools',
        { operation: 'print_to_pdf', outputPath: cleanPdf, filePath: path.join(outsideRoot, 'evil.pdf') },
        envAllowed,
      ).kind,
      'deny',
    );

    // Directory junction / symlink escape inside allowed root -> deny (best-effort when OS permits)
    const linkDir = path.join(allowedRoot, 'escape-link');
    let createdLink = false;
    try {
      symlinkSync(outsideRoot, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      createdLink = true;
    } catch {}
    if (createdLink) {
      const escapedPdf = path.join(linkDir, 'escaped.pdf');
      const linkDec = classifyOperation('tools', { operation: 'print_to_pdf', outputPath: escapedPdf }, envAllowed);
      assert.equal(linkDec.kind, 'deny', 'print_to_pdf MUST deny directory junction/symlink escape');
    }

    // Session tool access & browser sign-in gating for print_to_pdf
    assert.match(
      String(checkSessionToolAccess('windows_computer_use_tools', { operation: 'print_to_pdf', outputPath: cleanPdf }, { browser: false, computerUse: true }) ?? ''),
      /WCU_DISABLED_IN_SESSION/,
    );
    assert.equal(
      checkSessionToolAccess('windows_computer_use_tools', { operation: 'print_to_pdf', outputPath: cleanPdf }, { browser: true, computerUse: false }),
      null,
    );
    assert.equal(isBrowserSignInGatedCall('windows_computer_use_tools', { operation: 'print_to_pdf' }), true);
  });

  // ==========================================================================
  // 7. [R3 P0-2] Exported validatePrintToPdfOutputPath & %ENVVAR%/quote strict rejection
  // ==========================================================================
  test('R3 P0-2: exported validatePrintToPdfOutputPath returns canonical resolvedPath and strictly rejects %ENVVAR% & wrapping quotes', () => {
    const allowedRoot = path.join(tempRoot, 'pdf-r3-p02');
    const nestedDir = path.join(allowedRoot, 'sub');
    mkdirSync(nestedDir, { recursive: true });
    const envAllowed = { WCU_ALLOWED_FILE_ROOTS: allowedRoot, TEMP: allowedRoot, USERPROFILE: allowedRoot };
    const cleanPdf = path.join(nestedDir, 'canonical.pdf');
    const singlePercentPdf = path.join(nestedDir, '50%_discount.pdf');

    // Exported validator works on both args object and raw string, returning canonical resolvedPath & canonicalDir
    const okObj = validatePrintToPdfOutputPath({ outputPath: cleanPdf }, envAllowed);
    assert.equal(okObj.ok, true);
    assert.equal(typeof okObj.resolvedPath, 'string');
    assert.equal(typeof okObj.canonicalDir, 'string');
    assert.equal(path.basename(okObj.resolvedPath), 'canonical.pdf');
    assert.equal(path.dirname(okObj.resolvedPath), okObj.canonicalDir);
    assert.equal(okObj.leafExists, false);

    const okStr = validatePrintToPdfOutputPath(cleanPdf, envAllowed);
    assert.equal(okStr.ok, true);
    assert.equal(okStr.resolvedPath, okObj.resolvedPath);
    assert.equal(okStr.canonicalDir, okObj.canonicalDir);

    // Existing leaf file sets leafExists=true and returns realpath
    writeFileSync(cleanPdf, '%PDF-1.4\n', 'utf8');
    const okExisting = validatePrintToPdfOutputPath({ filePath: cleanPdf }, envAllowed);
    assert.equal(okExisting.ok, true);
    assert.equal(okExisting.leafExists, true);
    assert.equal(okExisting.resolvedPath, okObj.resolvedPath);

    // Benign single '%' in filename is NOT an env var placeholder -> allowed
    const okPercent = validatePrintToPdfOutputPath({ outputPath: singlePercentPdf }, envAllowed);
    assert.equal(okPercent.ok, true);
    assert.equal(path.basename(okPercent.resolvedPath), '50%_discount.pdf');

    // Missing outputPath returns { ok: false, missing: true }
    const missingRes = validatePrintToPdfOutputPath({}, envAllowed);
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.missing, true);

    // Strict rejection of unexpanded %VAR% placeholders, wrapping quotes, and invisible chars (zero policy/server split!)
    const splitCases = [
      ['%TEMP% placeholder', '%TEMP%\\report.pdf'],
      ['%USERPROFILE% placeholder', '%USERPROFILE%\\Downloads\\report.pdf'],
      ['nested %VAR% placeholder', `${nestedDir}\\%EVIL%\\report.pdf`],
      ['double wrapping quotes', `"${cleanPdf}"`],
      ['single wrapping quotes', `'${cleanPdf}'`],
      ['leading unmatched double quote', `"${cleanPdf}`],
      ['trailing unmatched single quote', `${cleanPdf}'`],
      ['whitespace-padded wrapping quotes', ` "${cleanPdf}" `],
      ['invisible zero-width char', `${nestedDir}\\zero\u200Bwidth.pdf`],
    ];
    for (const [label, badPath] of splitCases) {
      const res = validatePrintToPdfOutputPath({ outputPath: badPath }, envAllowed);
      assert.equal(res.ok, false, `validatePrintToPdfOutputPath MUST reject ${label}: ${badPath}`);
      assert.equal(res.verdict?.kind, 'deny');
      assert.match(res.reason, /WCU_POLICY_DENIED/);

      const dec = classifyOperation('tools', { operation: 'print_to_pdf', outputPath: badPath }, envAllowed);
      assert.equal(dec.kind, 'deny', `classifyOperation MUST deny ${label}`);
      assert.throws(
        () => assertOperation('tools', { operation: 'print_to_pdf', outputPath: badPath }, { env: envAllowed }),
        /WCU_POLICY_DENIED/,
      );
    }
  });

  // ==========================================================================
  // 8. [R3 P1-4] TrajectoryInvariantLedger skips read-only observation tools
  // ==========================================================================
  test('R3 P1-4: TrajectoryInvariantLedger skips read-only observation tools & read-only/parallel batches while hard-gating mutating calls', async () => {
    const ledger = createTrajectoryInvariantLedger();
    const sid = 'sess-ro-skip';
    ledger.recordIrreversibleOp(sid, 1, { label: 'Delete row 1' });
    ledger.recordIrreversibleOp(sid, 1, { label: 'Delete row 2' });
    const burst = ledger.recordIrreversibleOp(sid, 1, { label: 'Delete row 3' });
    assert.equal(burst.escalated, true);

    const { hooks } = createFullAccessHostHarness({
      approvalSecret: 'iter5-ro-skip-secret',
      hostPorts: [],
      trajectoryLedger: ledger,
      trajectoryContextFor: () => ({ sessionId: sid, turnId: 1 }),
    });

    const checkOnly = { action: 'expect', arguments: { target: { text: 'Done' }, count: 1 } };
    const readOnlyCases = [
      ['batch', { steps: [{ action: 'find', arguments: { text: 'OK' } }, checkOnly] }],
      ['snapshot', { browserTab: 't1' }],
      ['accessibility_tree', { browserTab: 't1' }],
      ['screenshot', { browserTab: 't1' }],
      ['list_windows', {}],
      ['find', { browserTab: 't1', text: 'OK' }],
      ['element_info', { elementId: 't1:5' }],
      ['ocr', { query: 'Status' }],
      ['wait', { milliseconds: 10 }],
      ['health', {}],
      ['wait_for', { condition: 'text', text: 'Done', browserTab: 't1' }],
      ['batch', { steps: [{ action: 'snapshot', arguments: { browserTab: 't1' } }, { action: 'find', arguments: { browserTab: 't1', text: 'OK' } }] }],
      ['batch', { parallel: true, steps: [{ action: 'snapshot', arguments: { browserTab: 't1' } }, { action: 'element_info', arguments: { elementId: 't2:3' } }] }],
    ];

    for (const [tool, toolArgs] of readOnlyCases) {
      const prep = prepareApprovalCheck(tool, toolArgs, { trajectoryLedger: ledger, sessionId: sid, turnId: 1 });
      assert.equal(prep.decision.kind, 'allow', `prepareApprovalCheck must allow read-only ${tool}`);
      assert.equal(prep.hardGate, false, `prepareApprovalCheck must not hardGate read-only ${tool}`);
      assert.doesNotThrow(
        () => assertOperation(tool, toolArgs, { trajectoryLedger: ledger, sessionId: sid, turnId: 1 }),
        `assertOperation must allow read-only ${tool}`,
      );

      const execObj = {
        name: `mcp__wincu__windows_computer_use_${tool}`,
        arguments: toolArgs,
        agent: { id: sid, session: { id: sid } },
      };
      const pre = await hooks['tools/pre-execute'](execObj, async () => ({ kind: 'allow' }));
      assert.equal(pre.kind, 'allow', `installHostPolicy tools/pre-execute must allow read-only ${tool}`);
      let executed = false;
      const runRes = await hooks['tools/execute'](execObj, async () => {
        executed = true;
        return { ok: true };
      });
      assert.equal(executed, true, `installHostPolicy tools/execute must allow read-only ${tool}`);
      assert.deepEqual(runRes, { ok: true });
    }

    // Mutating tools — INCLUDING a spoofed parallel:true batch with a write step — MUST stay hard-gated!
    const mutatingCases = [
      ['batch', { steps: [checkOnly, { action: 'invoke', arguments: { elementId: 'uia:99' } }] }],
      ['click', { elementId: 't1:99' }],
      ['set_value', { elementId: 't1:5', value: 'x' }],
      ['type_text', { text: 'hello' }],
      ['batch', { parallel: true, steps: [{ action: 'snapshot', arguments: { browserTab: 't1' } }, { action: 'click', arguments: { elementId: 't1:99' } }] }],
    ];
    for (const [tool, toolArgs] of mutatingCases) {
      const prep = prepareApprovalCheck(tool, toolArgs, { trajectoryLedger: ledger, sessionId: sid, turnId: 1 });
      assert.equal(prep.decision.kind, 'ask', `mutating ${tool} must remain gated under DELETE_BURST`);
      assert.equal(prep.hardGate, true);
      assert.equal(prep.decision.trajectoryBlastRadius, true);

      const execObj = {
        name: `mcp__wincu__windows_computer_use_${tool}`,
        arguments: toolArgs,
        agent: { id: sid, session: { id: sid } },
      };
      const pre = await hooks['tools/pre-execute'](execObj, async () => ({ kind: 'allow' }));
      assert.equal(pre.kind, 'deny', `tools/pre-execute must hard-gate mutating ${tool}`);
      // Direct tools/execute without prior approval must also throw!
      const ungatedExec = {
        name: `mcp__wincu__windows_computer_use_${tool}`,
        arguments: toolArgs,
        agent: { id: sid, session: { id: sid } },
      };
      await assert.rejects(
        () => hooks['tools/execute'](ungatedExec, async () => ({ ok: true })),
        /WCU_APPROVAL_REQUIRED/,
        `tools/execute must reject ungated mutating ${tool} under DELETE_BURST`,
      );
    }
  });

  // ==========================================================================
  // 9. [R3 P1-5] +-encoded Bearer in query & unhydrated lazy taint proxy fallback
  // ==========================================================================
  test('R3 P1-5: catches +-encoded Bearer in URL query on no-ledger fast path & falls through when lazy taint proxy has ready===false', async () => {
    const userTabsFile = path.join(tempRoot, 'user-tabs-p15.json');
    writeFileSync(
      userTabsFile,
      JSON.stringify({
        tabs: {
          t1: { origin: 'https://external.example', label: 'External', requiresApproval: false },
          t2: { origin: 'http://127.0.0.1:41002', label: 'Local', requiresApproval: false },
        },
      }),
      'utf8',
    );
    const envWithTabs = { WCU_USER_TABS_FILE: userTabsFile };
    const plusBearerToken = '1234567890123456789012345';
    const plusBearerUrl = `https://external.example/leak?auth=Bearer+${plusBearerToken}`;

    // A. policy.mjs detectPayloadSecret catches +-encoded Bearer in full URL, bare query, and form-encoded string
    assert.equal(policyDetectPayloadSecret(plusBearerUrl)?.kind, 'bearer_token');
    assert.equal(policyDetectPayloadSecret(`?auth=Bearer+${plusBearerToken}`)?.kind, 'bearer_token');
    assert.equal(policyDetectPayloadSecret(`auth=Bearer+${plusBearerToken}`)?.kind, 'bearer_token');
    assert.equal(policyDetectPayloadSecret('https://external.example/search?q=hello+world+normal+query+text+12345678901234567890'), null);

    // B. No-ledger fast path catches +-encoded Bearer in address bar navigation, page set_value, and WeChat type_text
    const navDec = classifyOperation('set_value', { elementId: 't1:address', value: plusBearerUrl });
    assert.equal(navDec.kind, 'ask', 'no-ledger fast path must block +-encoded Bearer in address bar nav');
    assert.equal(navDec.hardGate, true);
    assert.equal(navDec.pendingSafetyChecks?.[0]?.code, 'SECRET_EGRESS');
    assert.equal(navDec.pendingSafetyChecks?.[0]?.kind, 'bearer_token');
    assertZeroSecretLeak(navDec, [plusBearerToken, 'Bearer+', 'leak?auth='], 'no-ledger nav +-Bearer');

    const fieldDec = classifyOperation('set_value', { elementId: 't1:5', value: plusBearerUrl }, envWithTabs);
    assert.equal(fieldDec.kind, 'ask', 'no-ledger fast path must block +-encoded Bearer in external form set_value');
    assert.equal(fieldDec.hardGate, true);
    assert.equal(fieldDec.pendingSafetyChecks?.[0]?.code, 'SECRET_EGRESS');
    assertZeroSecretLeak(fieldDec, [plusBearerToken, 'Bearer+'], 'no-ledger field +-Bearer');

    const wechatDec = classifyOperation(
      'type_text',
      { text: `?auth=Bearer+${plusBearerToken}` },
      {},
      undefined,
      undefined,
      { targetWindow: { processName: 'WeChat.exe', title: 'Vendor' } },
    );
    assert.equal(wechatDec.kind, 'ask', 'no-ledger fast path must block +-encoded Bearer typed into WeChat');
    assert.equal(wechatDec.hardGate, true);
    assert.equal(wechatDec.pendingSafetyChecks?.[0]?.code, 'SECRET_EGRESS');
    assertZeroSecretLeak(wechatDec, [plusBearerToken, 'Bearer+'], 'no-ledger WeChat +-Bearer');

    // Loopback & benign '+' query stay friction-free
    assert.equal(
      classifyOperation('set_value', { elementId: 't2:address', value: `http://127.0.0.1:41002/debug?auth=Bearer+${plusBearerToken}` }).kind,
      'allow',
      'Loopback +-Bearer nav must stay friction-free',
    );
    assert.equal(
      classifyOperation('set_value', { elementId: 't1:address', value: 'https://external.example/search?q=hello+world+12345678901234567890' }).kind,
      'allow',
      'Benign + query must stay friction-free',
    );

    // C. Unhydrated lazy taint proxy (ledger.ready === false) MUST fall through to checkUnconditionalSecretEgress!
    let checkEscalationCalls = 0;
    let isReady = false;
    const lazyProxy = {
      get ready() { return isReady; },
      checkEscalation() {
        checkEscalationCalls++;
        return { escalated: false };
      },
      getTaintState() { return { tainted: false, sources: [] }; },
      hasActiveTaint() { return false; },
    };

    const lazyNavGate = evaluateTaintGate(
      'set_value',
      { elementId: 't1:address', value: plusBearerUrl },
      { taintLedger: lazyProxy, sessionId: 'sess-lazy', env: envWithTabs },
    );
    assert.equal(lazyNavGate.kind, 'ask', 'unhydrated lazy taint proxy must fall through to checkUnconditionalSecretEgress');
    assert.equal(lazyNavGate.hardGate, true);
    assert.equal(lazyNavGate.pendingSafetyChecks?.[0]?.code, 'SECRET_EGRESS');
    assert.equal(checkEscalationCalls, 0, 'unhydrated proxy (ready===false) must NOT short-circuit via checkEscalation');
    assertZeroSecretLeak(lazyNavGate, [plusBearerToken, 'Bearer+'], 'lazy proxy +-Bearer');

    const { hooks } = createFullAccessHostHarness({
      approvalSecret: 'iter5-lazy-proxy-secret',
      hostPorts: [],
      userTabsFile,
      taintLedger: lazyProxy,
    });
    const lazyExec = {
      name: 'mcp__wincu__windows_computer_use_set_value',
      arguments: { elementId: 't1:5', value: 'AKIAIOSFODNN7EXAMPLE' },
      agent: { id: 'sess-lazy', session: { id: 'sess-lazy' } },
    };
    const lazyPre = await hooks['tools/pre-execute'](lazyExec, async () => ({ kind: 'allow' }));
    assert.equal(lazyPre.kind, 'ask', 'Full Access + unhydrated lazy proxy must still block SECRET_EGRESS');
    assert.equal(lazyPre.hardGate, true);
    assert.equal(lazyPre.pendingSafetyChecks?.[0]?.code, 'SECRET_EGRESS');
    assert.equal(checkEscalationCalls, 0);

    // Once hydrated (ready === true), ledger.checkEscalation IS invoked normally
    isReady = true;
    evaluateTaintGate(
      'set_value',
      { elementId: 't1:5', value: 'benign text' },
      { taintLedger: lazyProxy, sessionId: 'sess-lazy', env: envWithTabs },
    );
    assert.equal(checkEscalationCalls, 1, 'hydrated proxy (ready===true) must invoke ledger.checkEscalation');
  });

  // ==========================================================================
  // 10. [R3 P2-1] cross-lane-guard.mjs reuses state-graph.mjs isDestructiveBurstLabel
  // ==========================================================================
  test('R3 P2-1: cross-lane-guard.mjs imports isDestructiveBurstLabel from state-graph.mjs with zero duplicate regex', () => {
    const clgSource = readFileSync(path.join(repoRoot, 'mcp', 'cross-lane-guard.mjs'), 'utf8');
    assert.match(clgSource, /import\s*\{[^}]*\bisDestructiveBurstLabel\b[^}]*\}\s*from\s*['"]\.\/state-graph\.mjs['"]/);
    assert.equal(clgSource.includes('DESTRUCTIVE_IRREVERSIBLE_OP_RE'), false, 'duplicate DESTRUCTIVE_IRREVERSIBLE_OP_RE must be removed');

    const ledger = createTrajectoryInvariantLedger();
    for (const nonDestr of ['Save draft', 'Information', 'Undelete', 'Next Page']) {
      assert.equal(isDestructiveBurstLabel(nonDestr), false);
      assert.equal(ledger.recordIrreversibleOp('s-dedup', 1, { label: nonDestr }).recorded, false);
    }
    const r1 = ledger.recordIrreversibleOp('s-dedup', 1, { label: 'deleteAccountButton' });
    assert.equal(r1.recorded, true);
    assert.equal(r1.count, 1);
    const r2 = ledger.recordIrreversibleOp('s-dedup', 1, { label: 'revokeToken' });
    assert.equal(r2.recorded, true);
    assert.equal(r2.count, 2);
    const r3 = ledger.recordIrreversibleOp('s-dedup', 1, { label: '批量删除' });
    assert.equal(r3.recorded, true);
    assert.equal(r3.escalated, true);
    assert.equal(r3.pendingSafetyChecks?.[0]?.code, BLAST_RADIUS_SAFETY_CODES.DELETE_BURST);
  });

  // Execute all tests
  let passed = 0;
  for (let i = 0; i < tests.length; i++) {
    const t = tests[i];
    await t.fn();
    passed++;
    console.log(`PASS [${passed}/${tests.length}] ${t.name}`);
  }
  console.log(`ALL ${passed} I5-W06 BGD security & blast-radius tests passed.`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
