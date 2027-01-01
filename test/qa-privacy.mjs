import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_SETTINGS, SETTINGS_SCHEMA, validateSetting } from '../mcp/settings-schema.mjs';
import { STANDALONE_FIELD_META, STANDALONE_HOT_FIELDS } from '../mcp/standalone-settings.mjs';
import {
  assertBrowserUrl,
  classifyOperation,
  DSH_HOST_DENIED_MESSAGE,
  installHostPolicy,
  isBlockedRuntimeRequestUrl,
  isDshHostControlAllowed,
  isPrivacyCurtainEnabled,
} from '../mcp/policy.mjs';
import { assembleSafeQueryUrl } from '../mcp/workflow-healing.mjs';
import { installCallLog } from '../mcp/diagnostics.mjs';
import {
  createHandoffHttpHandler,
  createHandoffStore,
  HANDOFF_OPS,
  HANDOFF_ROUTE,
  isPasswordCurtainHandoff,
} from '../mcp/handoff-store.mjs';
import { TakeoverControl } from '../mcp/takeover.mjs';
import { domElement, domFocused } from '../mcp/browser-bidi-dom.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wcu-priv-host-test-'));

function makeMockReq({ method = 'POST', url = HANDOFF_ROUTE, body = undefined, headers = {} } = {}) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:43210', origin: 'http://127.0.0.1:43210', 'x-wcu-request': '1', ...headers },
    async *[Symbol.asyncIterator]() {
      if (raw) yield Buffer.from(raw, 'utf8');
    },
  };
  return req;
}

function makeMockRes() {
  let statusCode = 200;
  let headers = {};
  let text = '';
  return {
    destroyed: false,
    writableEnded: false,
    writeHead(code, hdrs = {}) {
      statusCode = code;
      headers = { ...hdrs };
    },
    end(chunk = '') {
      text += String(chunk ?? '');
      this.writableEnded = true;
    },
    json() {
      return { statusCode, headers, body: text ? JSON.parse(text) : null };
    },
  };
}

try {
  // 1. Settings schema & standalone settings contracts
  assert.equal(DEFAULT_SETTINGS.privacyCurtainEnabled, true, 'privacyCurtainEnabled must default to true');
  assert.equal(DEFAULT_SETTINGS.allowDshHostControl, false, 'allowDshHostControl must default to false');
  assert.equal(SETTINGS_SCHEMA.privacyCurtainEnabled.draft, true);
  assert.equal(SETTINGS_SCHEMA.allowDshHostControl.draft, true);
  validateSetting('privacyCurtainEnabled', false);
  validateSetting('privacyCurtainEnabled', true);
  validateSetting('allowDshHostControl', true);
  validateSetting('allowDshHostControl', false);
  assert.throws(() => validateSetting('privacyCurtainEnabled', 'false'), /boolean/);
  assert.throws(() => validateSetting('allowDshHostControl', 1), /boolean/);
  assert.ok(STANDALONE_HOT_FIELDS.includes('privacyCurtainEnabled'), 'standalone hot fields must include privacyCurtainEnabled');
  assert.equal(STANDALONE_FIELD_META.privacyCurtainEnabled.default, true);
  assert.equal(STANDALONE_FIELD_META.privacyCurtainEnabled.apply, 'hot');

  // 2. README.md and README.en.md byte-for-byte mirror parity
  const readmeZh = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8').split('\n');
  const readmeEn = fs.readFileSync(path.join(REPO_ROOT, 'README.en.md'), 'utf8').split('\n');
  assert.equal(readmeZh.length, readmeEn.length, 'README.md and README.en.md must have identical line count');
  const sepZh = readmeZh.indexOf('---', 300);
  const sepEn = readmeEn.indexOf('---', 300);
  assert.equal(sepZh, sepEn, 'README mirror separator index must match');
  assert.equal(
    readmeZh.slice(0, sepZh - 1).join('\n'),
    readmeEn.slice(sepEn + 2, readmeEn.length - 13).join('\n'),
    'README.md top ZH must match README.en.md bottom ZH byte-for-byte',
  );
  assert.equal(
    readmeEn.slice(0, sepEn - 1).join('\n'),
    readmeZh.slice(sepZh + 2, readmeZh.length - 13).join('\n'),
    'README.en.md top EN must match README.md bottom EN byte-for-byte',
  );

  // 3. #271 DSH host control policy & live hot-toggle via WCU_CONFIG_FILE
  const cfgFile = path.join(tmpRoot, 'settings.json');
  const hostPortFile = path.join(tmpRoot, 'host-ports.json');
  fs.writeFileSync(hostPortFile, JSON.stringify({ ports: ['43210'] }), 'utf8');
  fs.writeFileSync(cfgFile, JSON.stringify({ privacyCurtainEnabled: true, allowDshHostControl: false }), 'utf8');

  const envWithCfg = {
    WCU_CONFIG_FILE: cfgFile,
    WCU_HOST_PORT_FILE: hostPortFile,
    WCU_HOST_PORTS: '43210',
    WCU_PRIVACY_CURTAIN_ENABLED: '1',
    WCU_ALLOW_DSH_HOST_CONTROL: '0',
  };

  assert.equal(isPrivacyCurtainEnabled(envWithCfg), true);
  assert.equal(isDshHostControlAllowed(envWithCfg), false);
  const denyBlock = isBlockedRuntimeRequestUrl('http://127.0.0.1:43210/settings', envWithCfg, { isNavigation: true });
  assert.equal(denyBlock.blocked, true);
  assert.equal(denyBlock.reason, DSH_HOST_DENIED_MESSAGE);
  assert.match(denyBlock.reason, /Full Access/i);
  assert.match(denyBlock.reason, /Allow controlling the DSH host UI/i);
  assert.throws(() => assertBrowserUrl('http://127.0.0.1:43210/', { env: envWithCfg, approved: true }), /belongs to the DSH host.*Full Access/i);
  assert.throws(() => assembleSafeQueryUrl({ urlTemplate: 'http://127.0.0.1:43210/' }, {}, { env: envWithCfg }), /belongs to the DSH host.*Full Access/i);
  const navDeny = classifyOperation('windows_computer_use_set_value', { elementId: 'new-tab', value: 'http://127.0.0.1:43210/' }, envWithCfg);
  assert.equal(navDeny.kind, 'deny');
  assert.match(navDeny.reason, /Allow controlling the DSH host UI/i);

  // Live hot-toggle allowDshHostControl -> true in settings.json (no process restart!)
  fs.writeFileSync(cfgFile, JSON.stringify({ privacyCurtainEnabled: true, allowDshHostControl: true }), 'utf8');
  assert.equal(isDshHostControlAllowed(envWithCfg), true);
  assert.equal(isBlockedRuntimeRequestUrl('http://127.0.0.1:43210/settings', envWithCfg, { isNavigation: true }).blocked, false);
  assert.equal(assertBrowserUrl('http://127.0.0.1:43210/', { env: envWithCfg }), 'http://127.0.0.1:43210/');
  assert.doesNotThrow(() => assembleSafeQueryUrl({ urlTemplate: 'http://127.0.0.1:43210/' }, {}, { env: envWithCfg }));
  const navAllow = classifyOperation('windows_computer_use_set_value', { elementId: 'new-tab', value: 'http://127.0.0.1:43210/' }, envWithCfg);
  assert.equal(navAllow.kind, 'allow');
  // Cloud metadata and javascript: MUST STILL be blocked even when allowDshHostControl is true!
  assert.equal(isBlockedRuntimeRequestUrl('http://169.254.169.254/latest/meta-data/', envWithCfg, { isNavigation: true }).blocked, true);
  assert.equal(isBlockedRuntimeRequestUrl('javascript:alert(1)', envWithCfg, { isNavigation: true }).blocked, true);

  // Live hot-toggle allowDshHostControl back to false -> blocks immediately again
  fs.writeFileSync(cfgFile, JSON.stringify({ privacyCurtainEnabled: true, allowDshHostControl: false }), 'utf8');
  assert.equal(isDshHostControlAllowed(envWithCfg), false);
  assert.equal(isBlockedRuntimeRequestUrl('http://127.0.0.1:43210/settings', envWithCfg, { isNavigation: true }).blocked, true);

  // Host policy pre-execute reads live getSettings().allowDshHostControl
  let liveSettings = { privacyCurtainEnabled: true, allowDshHostControl: false };
  let preExecHook;
  installHostPolicy(
    { on: (ev, fn) => { if (ev === 'tools/pre-execute') preExecHook = fn; return () => {}; } },
    {
      approvalSecret: 'test-secret',
      hostPorts: ['43210'],
      hostPortFile,
      configFile: cfgFile,
      getSettings: () => liveSettings,
    },
  );
  const hostDenyRes = await preExecHook(
    { name: 'windows_computer_use_set_value', arguments: JSON.stringify({ elementId: 'new-tab', value: 'http://127.0.0.1:43210/' }) },
    async () => ({ kind: 'next' }),
  );
  assert.equal(hostDenyRes.kind, 'deny');
  assert.match(hostDenyRes.reason, /Allow controlling the DSH host UI/i);

  liveSettings = { privacyCurtainEnabled: true, allowDshHostControl: true };
  fs.writeFileSync(cfgFile, JSON.stringify(liveSettings), 'utf8');
  const hostAllowRes = await preExecHook(
    { name: 'windows_computer_use_set_value', arguments: JSON.stringify({ elementId: 'new-tab', value: 'http://127.0.0.1:43210/' }) },
    async () => ({ kind: 'next' }),
  );
  assert.equal(hostAllowRes.kind, 'next');

  // TakeoverControl suppresses compactWindowWanted when allowDshHostControl is true
  const prevUiPid = process.env.WCU_HOST_UI_PID;
  process.env.WCU_HOST_UI_PID = '12345';
  try {
    const tkBlocked = new TakeoverControl({ config: { compactWindowEnabled: true, allowDshHostControl: false, desktopTarget: 'fast' } });
    assert.equal(tkBlocked.compactWindowWanted, true);
    const tkAllowed = new TakeoverControl({ config: { compactWindowEnabled: true, allowDshHostControl: true, desktopTarget: 'fast' } });
    assert.equal(tkAllowed.compactWindowWanted, false);
  } finally {
    if (prevUiPid === undefined) delete process.env.WCU_HOST_UI_PID;
    else process.env.WCU_HOST_UI_PID = prevUiPid;
  }

  // 4. Live hot-toggle privacyCurtainEnabled via WCU_CONFIG_FILE and standalone file
  fs.writeFileSync(cfgFile, JSON.stringify({ privacyCurtainEnabled: false, allowDshHostControl: false }), 'utf8');
  assert.equal(isPrivacyCurtainEnabled(envWithCfg), false);
  fs.writeFileSync(cfgFile, JSON.stringify({ privacyCurtainEnabled: true, allowDshHostControl: false }), 'utf8');
  assert.equal(isPrivacyCurtainEnabled(envWithCfg), true);

  const standaloneFile = path.join(tmpRoot, 'standalone-settings.json');
  fs.writeFileSync(standaloneFile, JSON.stringify({ privacyCurtainEnabled: false }), 'utf8');
  assert.equal(isPrivacyCurtainEnabled({ WCU_STANDALONE_SETTINGS_FILE: standaloneFile }), false);

  // BiDi domElement honors allowSensitive option when privacy curtain is disabled, and stays fail-closed by default
  const fakePasswordEl = {
    nodeType: 1,
    tagName: 'INPUT',
    type: 'password',
    value: '',
    isConnected: true,
    readOnly: false,
    disabled: false,
    ownerDocument: null,
    parentElement: null,
    labels: [],
    style: {},
    matches() { return false; },
    closest() { return null; },
    hasAttribute(k) { return k === 'type'; },
    getAttribute(k) { return k === 'type' ? 'password' : null; },
    focus() {},
    setSelectionRange() {},
    dispatchEvent() { return true; },
    getBoundingClientRect() { return { width: 120, height: 28, left: 0, top: 0, right: 120, bottom: 28 }; },
  };
  assert.throws(
    () => domElement.call(fakePasswordEl, 'set', 'demo', null, { detailed: true }),
    /HIGH_RISK_CLASS_A/,
    'BiDi domElement must stay fail-closed on password inputs by default',
  );
  const prevDoc = globalThis.document;
  const prevEvent = globalThis.Event;
  const prevInputEvent = globalThis.InputEvent;
  const prevHTMLInputElement = globalThis.HTMLInputElement;
  globalThis.document = {
    activeElement: fakePasswordEl,
    createElement() { return { value: '' }; },
  };
  globalThis.Event = class FakeEvent { constructor(t) { this.type = t; } };
  globalThis.InputEvent = class FakeInputEvent { constructor(t) { this.type = t; } };
  globalThis.HTMLInputElement = class FakeHTMLInputElement {
    get value() { return this._val ?? ''; }
    set value(v) { this._val = String(v); }
  };
  Object.defineProperty(fakePasswordEl, 'value', {
    configurable: true,
    enumerable: true,
    get() { return this._val ?? ''; },
    set(v) { this._val = String(v); },
  });
  try {
    const allowedSet = domElement.call(fakePasswordEl, 'set', 'demo', null, { detailed: true, allowSensitive: true });
    assert.equal(allowedSet.dispatched, true, 'BiDi domElement must dispatch write when allowSensitive is true');
    assert.equal(fakePasswordEl.value, 'demo', 'BiDi domElement must write password value when allowSensitive is true');
    assert.equal(allowedSet.sensitive, true, 'BiDi domElement should still mark password field sensitive');
    assert.equal(allowedSet.value, null, 'BiDi domElement should still avoid echoing raw password value in logs');

    // P1-1 regression: unverified / broken elements MUST still fail-closed even when allowSensitive: true
    const brokenEl = {
      tagName: 'INPUT',
      type: 'text',
      isConnected: true,
      matches() { return false; },
      closest() { return null; },
      hasAttribute() { return false; },
      getAttribute() { throw new Error('DOM_PROBE_ERROR'); },
    };
    assert.throws(
      () => domElement.call(brokenEl, 'set', 'demo', null, { detailed: true, allowSensitive: true }),
      /HIGH_RISK_CLASS_A: sensitive_target_unverified/,
      'BiDi domElement must stay fail-closed on unverified targets even with allowSensitive: true',
    );
    // P1-1 regression: domFocused must still fail-closed on opaque cross-origin iframe even with allowSensitive: true
    globalThis.document.activeElement = { tagName: 'IFRAME', nodeType: 1, isConnected: true, get contentDocument() { throw new Error('SecurityError'); } };
    assert.throws(
      () => domFocused({ allowSensitive: true }),
      /HIGH_RISK_CLASS_A/,
      'BiDi domFocused must stay fail-closed on opaque cross-origin iframes even with allowSensitive: true',
    );
    // P1-1 regression: domFocused allows verified password field when allowSensitive: true
    globalThis.document.activeElement = fakePasswordEl;
    assert.equal(domFocused({ allowSensitive: true }), fakePasswordEl);
    assert.throws(() => domFocused(), /HIGH_RISK_CLASS_A/, 'BiDi domFocused must block password field by default');

    // P3-1 + P2-6 regression: UTF-8 BOM in config/standalone file must still hot-read cleanly in policy & workflow-healing
    const bomCfgFile = path.join(tmpRoot, 'bom-settings.json');
    fs.writeFileSync(bomCfgFile, '\uFEFF' + JSON.stringify({ privacyCurtainEnabled: false, allowDshHostControl: true }), 'utf8');
    const bomEnv = { ...process.env, WCU_CONFIG_FILE: '', WCU_STANDALONE_SETTINGS_FILE: bomCfgFile, WCU_HOST_PORT_FILE: hostPortFile };
    assert.equal(isPrivacyCurtainEnabled(bomEnv), false, 'BOM-prefixed config must hot-read privacyCurtainEnabled=false');
    assert.equal(isDshHostControlAllowed(bomEnv), true, 'BOM-prefixed config must hot-read allowDshHostControl=true');
    const bomHealed = assembleSafeQueryUrl({ urlTemplate: 'http://127.0.0.1:43210/api' }, {}, { env: bomEnv });
    assert.equal(bomHealed, 'http://127.0.0.1:43210/api');
  } finally {
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevEvent === undefined) delete globalThis.Event; else globalThis.Event = prevEvent;
    if (prevInputEvent === undefined) delete globalThis.InputEvent; else globalThis.InputEvent = prevInputEvent;
    if (prevHTMLInputElement === undefined) delete globalThis.HTMLInputElement; else globalThis.HTMLInputElement = prevHTMLInputElement;
  }

  // 5. #272 Diagnostics installCallLog records handoffSuspend blocks (instead of logging ok)
  let execHook;
  const callLog = installCallLog({
    on: (ev, fn) => { if (ev === 'tools/execute') execHook = fn; },
  });
  await execHook(
    { name: 'windows_computer_use_type_text', arguments: JSON.stringify({ nativeWindowHandle: 394694, text: 'super-secret-value-123' }) },
    async () => ({
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok: false,
          handoffSuspend: true,
          privacyCurtain: true,
          code: 'WORKFLOW_HANDOFF_REQUIRED',
          sourceCode: 'DESKTOP_PASSWORD_FIELD_BLOCKED',
          handoff: { reason: 'desktop_password_field' },
          v7: { reason: 'desktop_password_field', details: { trigger: 'trigger=label_heuristic, ct=Edit, cls=Edit' } },
        }),
      }],
    }),
  );
  const logged = callLog.list();
  assert.equal(logged.length, 1);
  assert.equal(logged[0].ok, false, 'handoffSuspend tool result must be logged with ok: false');
  assert.match(logged[0].error, /DESKTOP_PASSWORD_FIELD_BLOCKED/);
  assert.match(logged[0].error, /reason=desktop_password_field/);
  assert.match(logged[0].error, /trigger=label_heuristic/);
  assert.equal(JSON.stringify(logged[0]).includes('super-secret-value-123'), false, 'call log must never leak typed text');

  // 6. #272 HandoffCard convenient quick-disable (op: 'disable_privacy_curtain')
  assert.ok(HANDOFF_OPS.includes('disable_privacy_curtain'));
  assert.equal(isPasswordCurtainHandoff({ reason: 'desktop_password_field', privacyCurtain: true }), true);
  assert.equal(isPasswordCurtainHandoff({ reason: 'high_risk_credential_field', privacyCurtain: true }), true);
  assert.equal(isPasswordCurtainHandoff({ reason: 'secure_desktop', privacyCurtain: true }), false);
  assert.equal(isPasswordCurtainHandoff({ reason: 'uac_prompt', privacyCurtain: true }), false);
  assert.equal(isPasswordCurtainHandoff({ reason: 'high_risk_payment_field', sourceCode: 'HIGH_RISK_CLASS_A', privacyCurtain: true }), false, 'Non-password Class A reasons must NOT match isPasswordCurtainHandoff');
  assert.equal(isPasswordCurtainHandoff({ reason: 'beforeunload_dialog', sourceCode: 'HIGH_RISK_CLASS_A', privacyCurtain: true }), false);

  const store = createHandoffStore({ controlDir: tmpRoot });
  let disabledCalls = 0;
  let rollbackCalls = 0;
  let lastRollbackToken = null;
  let shouldFailSave = false;
  let raceHook = null;
  const handler = createHandoffHttpHandler(store, {
    trustedRequest: () => true,
    allowUnboundSession: true,
    onDisablePrivacyCurtain: async () => {
      disabledCalls += 1;
      if (typeof raceHook === 'function') {
        const fn = raceHook;
        raceHook = null;
        fn();
      }
      if (shouldFailSave) throw new Error('disk read-only');
      return { previousEnabled: true, callSeq: disabledCalls };
    },
    onRollbackPrivacyCurtain: async (_handoff, token) => {
      rollbackCalls += 1;
      lastRollbackToken = token;
    },
  });

  // 6a. Reject on secure_desktop (UAC/lock screen) without calling onDisablePrivacyCurtain
  const secRec = store.requestHandoff({
    sessionId: 'sess-1',
    reason: 'secure_desktop',
    privacyCurtain: true,
    sourceCode: 'WCU_SECURE_DESKTOP_BLOCKED',
  });
  const secRes = makeMockRes();
  await handler(
    makeMockReq({ body: { op: 'disable_privacy_curtain', handoffId: secRec.handoffId, revision: secRec.revision, source: 'global_dock', sessionId: 'sess-1' } }),
    secRes,
  );
  assert.equal(secRes.json().statusCode, 409);
  assert.equal(secRes.json().body.error, 'DISABLE_PRIVACY_CURTAIN_NOT_ALLOWED');
  assert.equal(disabledCalls, 0, 'Must NOT call onDisablePrivacyCurtain for secure_desktop');

  // Clear secure_desktop handoff, then test desktop_password_field failure + success
  store.handleAction({ op: 'stop', handoffId: secRec.handoffId, source: 'global_dock', sessionId: 'sess-1' }, { channel: 'internal', trustedSessionId: 'sess-1', requireTrustedSession: true });

  const pwdRec = store.requestHandoff({
    sessionId: 'sess-1',
    reason: 'desktop_password_field',
    privacyCurtain: true,
    sourceCode: 'DESKTOP_PASSWORD_FIELD_BLOCKED',
  });

  // 6b. Stale revision must NOT call onDisablePrivacyCurtain
  const staleRes = makeMockRes();
  await handler(
    makeMockReq({ body: { op: 'disable_privacy_curtain', handoffId: pwdRec.handoffId, revision: pwdRec.revision + 99, source: 'global_dock', sessionId: 'sess-1' } }),
    staleRes,
  );
  assert.equal(staleRes.json().statusCode, 409);
  assert.equal(staleRes.json().body.error, 'STALE_REVISION');
  assert.equal(disabledCalls, 0, 'Stale revision must NOT persist settings');

  // 6c. Settings save error must return 500 and keep handoff active
  shouldFailSave = true;
  const failRes = makeMockRes();
  await handler(
    makeMockReq({ body: { op: 'disable_privacy_curtain', handoffId: pwdRec.handoffId, revision: pwdRec.revision, source: 'global_dock', sessionId: 'sess-1' } }),
    failRes,
  );
  assert.equal(failRes.json().statusCode, 500);
  assert.equal(failRes.json().body.error, 'SETTINGS_SAVE_FAILED');
  assert.equal(store.getSnapshot().privacyCurtain, true, 'Failed settings save must keep privacy curtain active');

  // 6c-race. P2-1 regression: if another request mutates the handoff during await onDisablePrivacyCurtain,
  // authoritative handleAction fails with 409 STALE_REVISION and MUST invoke onRollbackPrivacyCurtain.
  shouldFailSave = false;
  raceHook = () => {
    store.requestHandoff({
      sessionId: 'sess-1',
      reason: 'desktop_password_field',
      privacyCurtain: true,
      sourceCode: 'DESKTOP_PASSWORD_FIELD_BLOCKED',
    });
  };
  const raceRes = makeMockRes();
  await handler(
    makeMockReq({ body: { op: 'disable_privacy_curtain', handoffId: pwdRec.handoffId, revision: pwdRec.revision, source: 'global_dock', sessionId: 'sess-1' } }),
    raceRes,
  );
  assert.equal(raceRes.json().statusCode, 404, 'Concurrent handoff replacement during await must reject with 404');
  assert.equal(raceRes.json().body.error, 'HANDOFF_NOT_FOUND');
  assert.equal(rollbackCalls, 1, 'Concurrent handoff conflict after save MUST invoke onRollbackPrivacyCurtain');
  assert.equal(lastRollbackToken?.previousEnabled, true, 'Rollback must receive per-request token');

  // 6c-throw. P2-A regression: if authoritative store.handleAction throws (e.g. Windows EPERM persist failure),
  // HTTP handler MUST still invoke onRollbackPrivacyCurtain before rethrowing.
  const latestBeforeThrow = store.getSnapshot();
  const origHandleAction = store.handleAction.bind(store);
  store.handleAction = (actionBody, ctx) => {
    if (!ctx?.dryRun && actionBody?.op === 'disable_privacy_curtain') {
      throw new Error('EPERM: rename failed');
    }
    return origHandleAction(actionBody, ctx);
  };
  try {
    await assert.rejects(
      () => handler(
        makeMockReq({ body: { op: 'disable_privacy_curtain', handoffId: latestBeforeThrow.current.handoffId, revision: latestBeforeThrow.revision, source: 'global_dock', sessionId: 'sess-1' } }),
        makeMockRes(),
      ),
      /EPERM: rename failed/,
    );
  } finally {
    store.handleAction = origHandleAction;
  }
  assert.equal(rollbackCalls, 2, 'Throwing store.handleAction MUST invoke onRollbackPrivacyCurtain');
  assert.equal(lastRollbackToken?.previousEnabled, true);

  // 6d. Happy path: persists setting, clears curtain, marks privacyCurtainDisabled: true
  const latestSnap = store.getSnapshot();
  const okRes = makeMockRes();
  await handler(
    makeMockReq({ body: { op: 'disable_privacy_curtain', handoffId: latestSnap.current.handoffId, revision: latestSnap.revision, source: 'global_dock', sessionId: 'sess-1' } }),
    okRes,
  );
  assert.equal(okRes.json().statusCode, 200);
  assert.equal(okRes.json().body.ok, true);
  assert.equal(okRes.json().body.applied, true);
  assert.equal(okRes.json().body.privacyCurtainDisabled, true);
  assert.equal(rollbackCalls, 2, 'Happy path must not trigger rollback');
  assert.equal(store.getSnapshot().privacyCurtain, false, 'Privacy curtain must be lifted after disable_privacy_curtain');

  // 7. Real cross-process Windows UIA regression for #272 (eNSP-style multiline RichTextBox/TextBox) & #271 (Assert-InputProcess)
  if (process.platform === 'win32') {
    const psScript = path.join(tmpRoot, 'verify-desktop-uia.ps1');
    const targetScript = path.join(tmpRoot, 'target-winforms.ps1');
    const psCfg = path.join(tmpRoot, 'ps-settings.json');
    fs.writeFileSync(psCfg, JSON.stringify({ privacyCurtainEnabled: true, allowDshHostControl: false }), 'utf8');

    fs.writeFileSync(targetScript, `
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.Text = 'PE1'
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point(-32000, -32000)
$form.Size = New-Object System.Drawing.Size(420, 340)
$form.ShowInTaskbar = $false

$rtb = New-Object System.Windows.Forms.RichTextBox
$rtb.Multiline = $true
$rtb.Text = "<PE1>display current-configuration\`r\`nuser-interface vty 0 4\`r\`n authentication-mode password\`r\`n"
$form.Controls.Add($rtb)

$tbMulti = New-Object System.Windows.Forms.TextBox
$tbMulti.Multiline = $true
$tbMulti.Text = "<PE1>display bgp peer\`r\`npassword cipher xyz\`r\`n"
$form.Controls.Add($tbMulti)

$tbSingleCmd = New-Object System.Windows.Forms.TextBox
$tbSingleCmd.Text = 'display bgp password cipher'
$form.Controls.Add($tbSingleCmd)

$tbSysPwd = New-Object System.Windows.Forms.TextBox
$tbSysPwd.UseSystemPasswordChar = $true
$form.Controls.Add($tbSysPwd)

$tbCharPwd = New-Object System.Windows.Forms.TextBox
$tbCharPwd.PasswordChar = '*'
$form.Controls.Add($tbCharPwd)

$tbUnmaskedLabeled = New-Object System.Windows.Forms.TextBox
$tbUnmaskedLabeled.Text = 'Password'
$form.Controls.Add($tbUnmaskedLabeled)

$form.Add_Shown({
  $info = @{
    pid = $PID
    formHwnd = $form.Handle.ToInt64()
    rtb = $rtb.Handle.ToInt64()
    tbMulti = $tbMulti.Handle.ToInt64()
    tbSingleCmd = $tbSingleCmd.Handle.ToInt64()
    tbSysPwd = $tbSysPwd.Handle.ToInt64()
    tbCharPwd = $tbCharPwd.Handle.ToInt64()
    tbUnmaskedLabeled = $tbUnmaskedLabeled.Handle.ToInt64()
  }
  [Console]::Out.WriteLine(($info | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
})
$t = New-Object System.Windows.Forms.Timer
$t.Interval = 20000
$t.Add_Tick({ $form.Close() })
$t.Start()
[System.Windows.Forms.Application]::Run($form)
`, 'utf8');

    fs.writeFileSync(psScript, `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$repoRoot = '${REPO_ROOT.replace(/\\/g, '\\\\')}'
$uiaPath = Join-Path $repoRoot 'scripts\\windows-uia.ps1'
$nativeDll = Join-Path $repoRoot 'scripts\\native\\wcu-native-netfx.dll'
if (Test-Path $nativeDll) { Add-Type -Path $nativeDll }

$tokens = $null; $parseErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($uiaPath, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count -gt 0) { throw "Parse errors in windows-uia.ps1: $($parseErrors[0].Message)" }

$needed = @(
  'Invoke-Safe','Get-ControlTypeName','Get-WindowProcessId','Get-ProcessImageBaseName',
  'Get-LiveConfigBooleanFlag','Test-PrivacyCurtainEnabled','Test-AllowDshHostControl',
  'Test-IsCredentialProcess','Test-Win32PasswordHwnd','Test-IsPasswordElement',
  'Test-IsEscapeOnlyKeys','Assert-NotPasswordOrCredentialTarget','Assert-InputProcess'
)
$set = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
foreach ($n in $needed) { [void]$set.Add($n) }
$script:CredentialProcessNames = @('keepass.exe','bitwarden.exe','1password.exe')
$script:LastKnownLiveConfig = @{ file = ''; data = $null }
$script:TakeoverProcessId = 0

$fnAsts = $ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $set.Contains($node.Name) }, $true)
foreach ($fa in $fnAsts) { Invoke-Expression $fa.Extent.Text }

$env:WCU_CONFIG_FILE = '${psCfg.replace(/\\/g, '\\\\')}'

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = 'powershell.exe'
$psi.Arguments = '-NoProfile -WindowStyle Hidden -File "${targetScript.replace(/\\/g, '\\\\')}"'
$psi.RedirectStandardOutput = $true
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$proc = [System.Diagnostics.Process]::Start($psi)
try {
  $handles = ($proc.StandardOutput.ReadLine()) | ConvertFrom-Json

  # A. eNSP-style multiline RichTextBox, multiline TextBox, and single-line plain command TextBox MUST NOT false-positive!
  foreach ($okName in @('rtb', 'tbMulti', 'tbSingleCmd')) {
    $h = [int64]$handles.$okName
    $el = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$h)
    if (Test-IsPasswordElement -Element $el -Hwnd $h) {
      throw "FALSE_POSITIVE: $okName was misclassified as password field"
    }
    Assert-NotPasswordOrCredentialTarget -Element $el -Hwnd $h
  }

  # B. Real password controls (UseSystemPasswordChar, PasswordChar='*', AccessibleName='Password') MUST STILL block with trigger tag!
  foreach ($pwdName in @('tbSysPwd', 'tbCharPwd', 'tbUnmaskedLabeled')) {
    $h = [int64]$handles.$pwdName
    $el = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$h)
    if (-not (Test-IsPasswordElement -Element $el -Hwnd $h)) {
      throw "SECURITY_REGRESSION: $pwdName was NOT detected by Test-IsPasswordElement"
    }
    $caught = ''
    try {
      Assert-NotPasswordOrCredentialTarget -Element $el -Hwnd $h
    } catch {
      $caught = $_.Exception.Message
    }
    if ($caught -notmatch 'DESKTOP_PASSWORD_FIELD_BLOCKED \\[HIGH_RISK_CLASS_A\\].*\\[trigger=') {
      throw "SECURITY_REGRESSION: $pwdName did not throw structured trigger tag, got: $caught"
    }
  }

  # C. Non-Edit Pane named "Pin window" must NOT false-positive, while Edit named "PIN" / AutomationId "passwordInput" MUST block!
  $pinPane = [PSCustomObject]@{ Current = [PSCustomObject]@{ IsPassword = $false; NativeWindowHandle = 0; ControlType = [System.Windows.Automation.ControlType]::Pane; Name = 'Pin window'; AutomationId = ''; HelpText = ''; LabeledBy = $null } }
  if (Test-IsPasswordElement -Element $pinPane) { throw 'FALSE_POSITIVE: Pane "Pin window" misclassified as password field' }
  $pinEdit = [PSCustomObject]@{ Current = [PSCustomObject]@{ IsPassword = $false; NativeWindowHandle = 0; ControlType = [System.Windows.Automation.ControlType]::Edit; Name = 'PIN'; AutomationId = ''; HelpText = ''; LabeledBy = $null } }
  if (-not (Test-IsPasswordElement -Element $pinEdit)) { throw 'SECURITY_REGRESSION: Edit "PIN" not detected' }
  $wpfPwdEdit = [PSCustomObject]@{ Current = [PSCustomObject]@{ IsPassword = $false; NativeWindowHandle = 0; ControlType = [System.Windows.Automation.ControlType]::Edit; Name = 'Enter password'; AutomationId = 'passwordInput'; HelpText = ''; LabeledBy = $null } }
  if (-not (Test-IsPasswordElement -Element $wpfPwdEdit)) { throw 'SECURITY_REGRESSION: WPF/Electron Edit "Enter password" not detected' }

  # D. Hot-toggling privacyCurtainEnabled=false in WCU_CONFIG_FILE immediately allows Assert-NotPasswordOrCredentialTarget
  [IO.File]::WriteAllText($env:WCU_CONFIG_FILE, '{"privacyCurtainEnabled":false,"allowDshHostControl":false}', [Text.Encoding]::UTF8)
  $pwdEl = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]([int64]$handles.tbSysPwd))
  Assert-NotPasswordOrCredentialTarget -Element $pwdEl -Hwnd ([int64]$handles.tbSysPwd)

  # Hot-toggling back to true resumes blocking immediately
  [IO.File]::WriteAllText($env:WCU_CONFIG_FILE, '{"privacyCurtainEnabled":true,"allowDshHostControl":false}', [Text.Encoding]::UTF8)
  $reblocked = $false
  try { Assert-NotPasswordOrCredentialTarget -Element $pwdEl -Hwnd ([int64]$handles.tbSysPwd) } catch { $reblocked = $_.Exception.Message -match 'DESKTOP_PASSWORD_FIELD_BLOCKED' }
  if (-not $reblocked) { throw 'SECURITY_REGRESSION: re-enabling privacyCurtainEnabled did not resume blocking' }

  # E. #271 Assert-InputProcess: default blocks WCU_HOST_PID & WCU_HOST_EXECUTABLE; allowDshHostControl=true allows them while STILL blocking $PID
  $env:WCU_HOST_PID = [string]$handles.pid
  $env:WCU_HOST_EXECUTABLE = (Get-Process -Id $handles.pid).Path
  $hostBlockedMsg = ''
  try { Assert-InputProcess -ProcessId ([int]$handles.pid) } catch { $hostBlockedMsg = $_.Exception.Message }
  if ($hostBlockedMsg -notmatch 'HOST_INPUT_DENIED.*Allow controlling the DSH host UI') {
    throw "Expected clear HOST_INPUT_DENIED guidance, got: $hostBlockedMsg"
  }

  [IO.File]::WriteAllText($env:WCU_CONFIG_FILE, '{"privacyCurtainEnabled":true,"allowDshHostControl":true}', [Text.Encoding]::UTF8)
  Assert-InputProcess -ProcessId ([int]$handles.pid)

  $selfBlocked = $false
  try { Assert-InputProcess -ProcessId $PID } catch { $selfBlocked = $_.Exception.Message -match 'HOST_INPUT_DENIED' }
  if (-not $selfBlocked) { throw 'SECURITY_REGRESSION: worker self PID must stay blocked even when allowDshHostControl=true' }

  Write-Output 'PASS_DESKTOP_UIA_LIVE'
} finally {
  try { if (-not $proc.HasExited) { $proc.Kill() } } catch {}
}
`, 'utf8');

    const psOut = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', psScript],
      { encoding: 'utf8', timeout: 30000 },
    );
    assert.match(psOut, /PASS_DESKTOP_UIA_LIVE/, `Expected PASS_DESKTOP_UIA_LIVE, got:\n${psOut}`);
  }

  // 8. Client UI bundle & source contract + P2-B symmetric Win32 Edit regex guard
  const uiaSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'windows-uia.ps1'), 'utf8');
  const win32EditRegexMatches = uiaSrc.match(/\^\(Edit\|RichEdit\\w\*\|TEdit\|TMemo\|ThunderRT6TextBox\|WindowsForms10\\\.EDIT\\\.\.\*\|WindowsForms10\\\.RichEdit\\w\*\\\.\.\*\)\$/g) || [];
  assert.equal(win32EditRegexMatches.length, 3, 'Test-Win32PasswordHwnd (2 checks) and Test-IsPasswordElement must share the exact symmetric Win32 edit class regex');
  assert.equal(uiaSrc.includes('wxWindowNR'), true, 'Comment documents exclusion of generic wxWindowNR');
  assert.doesNotMatch(uiaSrc, /Edit\|[^\n]*wxWindowNR/, 'Generic wxWindowNR must NOT be inside any Win32 edit class regex');

  const clientSrc = fs.readFileSync(path.join(process.env.REFERENCE_SOURCE, 'client', 'src', 'main.js'), 'utf8');
  const clientBundle = fs.readFileSync(path.join(REPO_ROOT, 'mcp', 'client.js'), 'utf8');
  for (const [label, src] of [['client/src/main.js', clientSrc], ['mcp/client.js', clientBundle]]) {
    assert.ok(src.includes('disable_privacy_curtain'), `${label} must wire disable_privacy_curtain handoff op`);
    assert.ok(src.includes('privacyCurtainEnabled'), `${label} must expose privacyCurtainEnabled toggle`);
    assert.ok(src.includes('allowDshHostControl'), `${label} must expose allowDshHostControl toggle`);
    assert.ok(src.includes('desktop_password_field') && src.includes('high_risk_credential_field'), `${label} must scope quick-disable button to password/credential curtain reasons only`);
  }

  console.log(JSON.stringify({ ok: true, suite: 'privacy-curtain-and-host-control' }));
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
