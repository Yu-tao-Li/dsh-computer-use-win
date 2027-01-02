// Pluggable VM backend registry, WinRM address parsing, and setup route (#101).
// Read-only probe only; never touches or starts any virtual machine.
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createInterface } from 'node:readline';
import { PassThrough, Readable } from 'node:stream';
import { createHypervSetupHandler, relay } from '../mcp/hyperv-relay.mjs';
import { hypervBackend, wsbBackend, winrmBackend, parseRemoteHost, vmBackend, VM_BACKENDS, makeConfigure } from '../mcp/vm-backends.mjs';

assert.equal(vmBackend('hyperv'), hypervBackend);
assert.equal(vmBackend('wsb'), wsbBackend);
assert.equal(vmBackend('winrm'), winrmBackend);
assert.equal(vmBackend(), hypervBackend);
assert.equal(VM_BACKENDS.hyperv, hypervBackend);
assert.equal(VM_BACKENDS.wsb, wsbBackend);
assert.equal(VM_BACKENDS.winrm, winrmBackend);

for (const [backend, id] of [[hypervBackend, 'hyperv'], [wsbBackend, 'wsb'], [winrmBackend, 'winrm']]) {
  assert.equal(backend.id, id);
  assert.equal(typeof backend.start, 'function');
  assert.equal(typeof backend.configure, 'function');
  assert.equal(typeof backend.probe, 'function');
  assert.equal(backend.capabilities.isolatedDesktop, true);
  assert.equal(backend.capabilities.guestNodeMajor, 22);
}
assert.equal(hypervBackend.capabilities.needsSignedInDesktop, true);
assert.equal(winrmBackend.capabilities.needsSignedInDesktop, true);
assert.equal(winrmBackend.capabilities.network, true);
assert.deepEqual(wsbBackend.capabilities, {
  isolatedDesktop: true,
  needsSignedInDesktop: false,
  ephemeral: true,
  requiresHostNode: true,
  guestNodeMajor: 22,
});
assert.throws(() => vmBackend('vmware'), /WCU_VM_BACKEND_UNKNOWN/);
for (const badBackend of ['toString', 'constructor', '__proto__', 'valueOf', '', null]) {
  assert.throws(() => vmBackend(badBackend), /WCU_VM_BACKEND_UNKNOWN/, `Expected reject for ${String(badBackend)}`);
}

assert.deepEqual(parseRemoteHost('192.168.56.10'), { host: '192.168.56.10', port: 5985 });
assert.deepEqual(parseRemoteHost('vm-01:5986'), { host: 'vm-01', port: 5986 });
assert.deepEqual(parseRemoteHost('[fe80::1]:5985'), { host: 'fe80::1', port: 5985 });
assert.deepEqual(parseRemoteHost('win11.local'), { host: 'win11.local', port: 5985 });
for (const bad of ['', '-x', 'a b', 'host:0', 'host:70000', 'a\nb', '[:::]', '[1:2:3:4:5:6:7:8:9]']) {
  assert.throws(() => parseRemoteHost(bad), /WCU_REMOTE_HOST_REQUIRED/, `Expected reject for ${JSON.stringify(bad)}`);
}

const virtualbox = vmBackend('virtualbox');
assert.equal(virtualbox.capabilities.isolatedDesktop, true);
if (process.platform === 'win32') {
  for (const id of ['', 'Windows 11', '--help', 'a'.repeat(36)]) {
    assert.throws(() => virtualbox.start('Relay', id), /WCU_VBOX_VM_REQUIRED/);
  }
}

const trustedHeaders = {
  host: '127.0.0.1:43120',
  origin: 'http://127.0.0.1:43120',
  'x-wcu-request': '1',
  'sec-fetch-site': 'same-origin',
};
const makeResponse = () => {
  const res = { status: 0, headers: {}, body: '' };
  res.writeHead = (status, headers) => { res.status = status; res.headers = headers ?? {}; };
  res.end = body => { res.body = body ?? ''; };
  return res;
};

let probeCalls = 0;
const probeBackends = [];
const probeResult = { ok: true, backend: 'hyperv', available: false, reason: 'home-edition', edition: 'CoreCountrySpecific' };
let currentSettings = { hypervVm: '', vmBackend: 'hyperv', remoteHost: '' };
const setupCalls = [];
const reconnects = [];
let setupResult = { ok: true, missing: null };
let onSetup = () => {};
const handler = createHypervSetupHandler({
  settings: () => currentSettings,
  probe: async backendId => {
    probeCalls++;
    probeBackends.push(backendId);
    return backendId === 'hyperv' ? probeResult : { ok: true, backend: backendId, available: true, reason: null, capabilities: vmBackend(backendId).capabilities };
  },
  setup: async (target, backendId) => { setupCalls.push([target, backendId]); onSetup(); return setupResult; },
  reconnect: async (...args) => { reconnects.push(args); },
});

let res = makeResponse();
await handler({ method: 'GET', headers: trustedHeaders }, res);
assert.equal(res.status, 200);
assert.deepEqual(JSON.parse(res.body), probeResult);
assert.equal(probeCalls, 1);
assert.equal(probeBackends.at(-1), 'hyperv');

res = makeResponse();
await handler({ method: 'GET', url: '/dsh-computer-use-win/api/hyperv?backend=wsb', headers: trustedHeaders }, res);
assert.equal(res.status, 200);
assert.equal(JSON.parse(res.body).backend, 'wsb');
assert.deepEqual(JSON.parse(res.body).capabilities, wsbBackend.capabilities);
assert.equal(probeBackends.at(-1), 'wsb');

res = makeResponse();
await handler({ method: 'GET', url: '/dsh-computer-use-win/api/hyperv?backend=winrm', headers: trustedHeaders }, res);
assert.equal(res.status, 200);
assert.equal(JSON.parse(res.body).backend, 'winrm');
assert.equal(probeBackends.at(-1), 'winrm');

const defaultSetupHandler = createHypervSetupHandler({ settings: () => currentSettings });
for (const badBackend of ['vmware', 'toString', 'constructor', '__proto__']) {
  res = makeResponse();
  await handler({ method: 'GET', url: `/dsh-computer-use-win/api/hyperv?backend=${badBackend}`, headers: trustedHeaders }, res);
  assert.equal(res.status, 400);
  assert.match(JSON.parse(res.body).error, /WCU_VM_BACKEND_UNKNOWN/);
  res = makeResponse();
  await defaultSetupHandler({ method: 'GET', url: `/dsh-computer-use-win/api/hyperv?backend=${badBackend}`, headers: trustedHeaders }, res);
  assert.equal(res.status, 400);
  assert.match(JSON.parse(res.body).error, /WCU_VM_BACKEND_UNKNOWN/);
}
assert.equal(probeCalls, 3);

res = makeResponse();
await handler({ method: 'GET', headers: { ...trustedHeaders, 'x-wcu-request': undefined } }, res);
assert.equal(res.status, 403);
assert.equal(probeCalls, 3);

res = makeResponse();
await handler({ method: 'PUT', headers: trustedHeaders }, res);
assert.equal(res.status, 405);

currentSettings = { vmBackend: 'wsb', remoteHost: 'ignored', hypervVm: 'ignored' };
res = makeResponse();
await handler({ method: 'POST', headers: trustedHeaders }, res);
assert.equal(res.status, 200);
assert.deepEqual(setupCalls.at(-1), ['', 'wsb']);
assert.deepEqual(reconnects.at(-1), ['', 'wsb']);

currentSettings = { vmBackend: 'winrm', remoteHost: '', hypervVm: '' };
res = makeResponse();
await handler({ method: 'POST', headers: trustedHeaders }, res);
assert.equal(res.status, 400);
assert.equal(JSON.parse(res.body).error, 'WCU_REMOTE_HOST_REQUIRED');

currentSettings = { vmBackend: 'winrm', remoteHost: '10.0.0.5', hypervVm: '' };
res = makeResponse();
await handler({ method: 'POST', headers: trustedHeaders }, res);
assert.equal(res.status, 200);
assert.deepEqual(setupCalls.at(-1), ['10.0.0.5', 'winrm']);
assert.deepEqual(reconnects.at(-1), ['10.0.0.5', 'winrm']);
const reconnectsAfterWinrm = reconnects.length;

setupResult = { ok: true, missing: 'WCU_HYPERV_DESKTOP_REQUIRED' };
res = makeResponse();
await handler({ method: 'POST', headers: trustedHeaders }, res);
assert.equal(res.status, 200);
assert.deepEqual(JSON.parse(res.body), setupResult, 'A saved credential can still require a signed-in desktop');
assert.equal(reconnects.length, reconnectsAfterWinrm, 'A known missing prerequisite must not start the relay');

setupResult = { ok: true, missing: null };
onSetup = () => { currentSettings = { vmBackend: 'hyperv', hypervVm: '10.0.0.5' }; };
res = makeResponse();
await handler({ method: 'POST', headers: trustedHeaders }, res);
assert.equal(res.status, 200);
assert.equal(reconnects.length, reconnectsAfterWinrm, 'An equal target name for another backend must not reconnect');

onSetup = () => {};
currentSettings = { vmBackend: 'hyperv', hypervVm: 'Win11VM', remoteHost: '' };
res = makeResponse();
await handler({ method: 'POST', headers: trustedHeaders }, res);
assert.equal(res.status, 200);
assert.deepEqual(setupCalls.at(-1), ['Win11VM', 'hyperv']);
assert.deepEqual(reconnects.at(-1), ['Win11VM', 'hyperv']);

if (process.platform === 'win32') {
  const liveProbe = await hypervBackend.probe();
  assert.equal(liveProbe.ok, true);
  assert.equal(liveProbe.backend, 'hyperv');
  assert.equal(typeof liveProbe.available, 'boolean');
  const winrmProbe = await winrmBackend.probe();
  assert.equal(winrmProbe.ok, true);
  assert.equal(winrmProbe.backend, 'winrm');
  assert.equal(typeof winrmProbe.available, 'boolean');
  assert.equal(typeof winrmProbe.details?.serviceStatus, 'string');
  assert.equal(typeof winrmProbe.details?.serviceRunning, 'boolean');
  assert.equal(typeof winrmProbe.details?.trustedHostsConfigured, 'boolean');
  const wsbProbe = await wsbBackend.probe();
  assert.equal(wsbProbe.ok, true);
  assert.equal(wsbProbe.backend, 'wsb');
  assert.equal(typeof wsbProbe.available, 'boolean');
  const defaultHandler = createHypervSetupHandler({ settings: () => currentSettings });
  const defaultRes = makeResponse();
  await defaultHandler({ method: 'GET', url: '/dsh-computer-use-win/api/hyperv?backend=wsb', headers: trustedHeaders }, defaultRes);
  assert.equal(defaultRes.status, 200);
  assert.deepEqual(JSON.parse(defaultRes.body).capabilities, wsbBackend.capabilities);
  const child = winrmBackend.start('Probe', 'localhost', { ...process.env, PSExecutionPolicyPreference: 'Restricted' });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const [code] = await once(child, 'close', { signal: AbortSignal.timeout(20000) });
  assert.equal(code, 0, stderr);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, true, 'The packaged entry point runs under a restricted user policy');
  assert.equal(parsed.backend, 'winrm');
}

currentSettings = { vmBackend: 'virtualbox', virtualboxVm: '', hypervVm: 'wrong', remoteHost: 'wrong' };
res = makeResponse();
await handler({ method: 'POST', headers: trustedHeaders }, res);
assert.equal(res.status, 400);
assert.match(res.body, /WCU_VBOX_VM_REQUIRED/);
const id = 'a08107d8-eab8-4c14-901a-925d9f95eeb2';
currentSettings.virtualboxVm = id;
res = makeResponse();
await handler({ method: 'POST', headers: trustedHeaders }, res);
assert.deepEqual(setupCalls.at(-1), [id, 'virtualbox']);
assert.deepEqual(reconnects.at(-1), [id, 'virtualbox']);
const reconnectCount = reconnects.length;
onSetup = () => { currentSettings.virtualboxVm = '6a50eb46-ffc4-4fa6-a6f4-f13b29310947'; };
await handler({ method: 'POST', headers: trustedHeaders }, makeResponse());
assert.equal(reconnects.length, reconnectCount);

// The DSH discover probe, ordinary connection and lazy management must all
// work before any guest starts. A lost guest does not close the MCP session.
const input = new PassThrough(), output = new PassThrough();
let launches = 0, exitGuest;
const workerCalls = [];
const relayFinished = relay({ input, output, start() {
  launches++;
  const worker = new EventEmitter();
  worker.stdin = new PassThrough();
  worker.stdout = new PassThrough();
  worker.stderr = new PassThrough();
  exitGuest = () => {
    worker.stdout.end();
    worker.stderr.end();
    worker.emit('close', 0);
  };
  worker.stdin.once('end', exitGuest);
  createInterface({ input: worker.stdin }).on('line', line => {
    const message = JSON.parse(line);
    workerCalls.push(message.method);
    if (message.method === 'tools/call' && message.params.arguments.disconnect) return exitGuest();
    if (Object.hasOwn(message, 'id')) worker.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { guest: launches } }) + '\n');
  });
  return worker;
} });
const replies = createInterface({ input: output });
let requestId = 0;
async function request(method, params) {
  const id = ++requestId;
  const response = once(replies, 'line', { signal: AbortSignal.timeout(10000) });
  input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  const [line] = await response;
  const message = JSON.parse(line);
  assert.equal(message.id, id);
  return message;
}
try {
  assert.equal((await request('server/discover')).error.code, -32601);
  assert.equal((await request('initialize')).result.serverInfo.name, 'windows-computer-use');
  assert.ok((await request('tools/list')).result.tools.some(tool => tool.name === 'windows_computer_use_tools'));
  assert.ok(!(await request('tools/call', { name: 'windows_computer_use_tools', arguments: { operation: 'list' } })).result.isError);
  assert.equal((await request('tools/call', { name: 'windows_computer_use_unknown' })).result.isError, true);
  assert.equal(launches, 0);
  const health = { name: 'windows_computer_use_health', arguments: {} };
  assert.equal((await request('tools/call', health)).result.guest, 1);
  assert.deepEqual(workerCalls.slice(0, 3), ['initialize', 'notifications/initialized', 'tools/call']);
  assert.equal((await request('tools/call', { ...health, arguments: { disconnect: true } })).error.code, -32000);
  assert.deepEqual((await request('ping')).result, {});
  assert.ok((await request('tools/list')).result.tools.length > 0);
  assert.equal(launches, 1);
  assert.equal((await request('tools/call', health)).result.guest, 2);
} finally {
  input.end();
  await relayFinished;
  replies.close();
  output.end();
}

// Issue #312: conditional POST preconditions, bounded JSON body validation, atomic concurrency,
// fail-closed settings reads, setup/reconnect error & drift handling, redaction, WSB credentialsSaved,
// and makeConfigure timeout + env forwarding.
{
  const makeStreamPost = (payload, headers = trustedHeaders) => {
    const req = Readable.from(payload === undefined ? [] : [payload]);
    req.method = 'POST';
    req.url = '/dsh-computer-use-win/api/hyperv';
    req.headers = headers;
    return req;
  };
  let cfg = { computerUseEnabled: true, desktopTarget: 'hyperv', vmBackend: 'winrm', remoteHost: '192.168.56.10', hypervVm: '', virtualboxVm: '' };
  let settingsShouldThrow = false;
  let nextSetup = async () => ({ ok: true, missing: null });
  let nextReconnect = async () => {};
  const recorded = [];
  const calls = { setup: [], reconnect: [] };
  const strictHandler = createHypervSetupHandler({
    settings: () => {
      if (settingsShouldThrow) throw new Error('settings store offline at C:\\Users\\Secret\\dsh');
      return cfg;
    },
    setup: async (target, backendId) => { calls.setup.push([target, backendId]); return await nextSetup(target, backendId); },
    reconnect: async (target, backendId) => { calls.reconnect.push([target, backendId]); return await nextReconnect(target, backendId); },
    onConfigureOutcome: outcome => recorded.push(outcome),
  });

  // Malformed JSON, non-object, unknown key, partial or non-string precondition must never run unconditionally.
  for (const badBody of [
    '{bad json',
    '[]',
    '"winrm"',
    JSON.stringify({ expectedBackend: 'winrm', expectedTarget: '192.168.56.10', extra: 1 }),
    JSON.stringify({ expectedBackend: 'winrm' }),
    JSON.stringify({ expectedTarget: '192.168.56.10' }),
    JSON.stringify({ expectedBackend: 'winrm', expectedTarget: 12345 }),
    JSON.stringify({ expectedBackend: 123, expectedTarget: '192.168.56.10' }),
    JSON.stringify({ expectedBackend: 'wsb', expectedTarget: 'unexpected' }),
  ]) {
    const r = makeResponse();
    await strictHandler(makeStreamPost(badBody), r);
    assert.equal(r.status, 400, `Expected 400 for ${badBody}`);
    assert.equal(JSON.parse(r.body).errorCode, 'WCU_INVALID_REQUEST');
  }
  assert.equal(calls.setup.length, 0);

  // Oversized body (> 4096 bytes) rejected with 413.
  {
    const r = makeResponse();
    await strictHandler(makeStreamPost(JSON.stringify({ expectedBackend: 'winrm', expectedTarget: 'a'.repeat(5000) })), r);
    assert.equal(r.status, 413);
    assert.equal(JSON.parse(r.body).errorCode, 'WCU_REQUEST_TOO_LARGE');
    assert.equal(calls.setup.length, 0);
  }

  // Conditional precondition mismatch: target, backend, desktopTarget, computerUseEnabled all rejected before setup.
  for (const [overrideCfg, body] of [
    [{ ...cfg }, { expectedBackend: 'winrm', expectedTarget: '192.168.56.99' }],
    [{ ...cfg }, { expectedBackend: 'hyperv', expectedTarget: '192.168.56.10' }],
    [{ ...cfg, desktopTarget: 'quiet' }, { expectedBackend: 'winrm', expectedTarget: '192.168.56.10' }],
    [{ ...cfg, computerUseEnabled: false }, { expectedBackend: 'winrm', expectedTarget: '192.168.56.10' }],
  ]) {
    cfg = overrideCfg;
    const r = makeResponse();
    await strictHandler(makeStreamPost(JSON.stringify(body)), r);
    assert.equal(r.status, 409);
    assert.deepEqual(JSON.parse(r.body), { ok: false, stage: 'precheck', errorCode: 'WCU_VM_TARGET_CHANGED', error: 'WCU_VM_TARGET_CHANGED' });
  }
  // Legacy empty {} also stops before setup when explicitly switched off VM or disabled.
  for (const legacyOff of [{ ...cfg, desktopTarget: 'quiet' }, { ...cfg, computerUseEnabled: false }]) {
    cfg = legacyOff;
    const r = makeResponse();
    await strictHandler(makeStreamPost('{}'), r);
    assert.equal(r.status, 409);
    assert.equal(JSON.parse(r.body).errorCode, 'WCU_VM_TARGET_CHANGED');
  }
  assert.equal(calls.setup.length, 0);

  // Settings read failure fails closed with WCU_SETTINGS_UNAVAILABLE and zero raw leak.
  cfg = { computerUseEnabled: true, desktopTarget: 'hyperv', vmBackend: 'winrm', remoteHost: '192.168.56.10', hypervVm: '', virtualboxVm: '' };
  settingsShouldThrow = true;
  {
    const r = makeResponse();
    await strictHandler(makeStreamPost(JSON.stringify({ expectedBackend: 'winrm', expectedTarget: '192.168.56.10' })), r);
    assert.equal(r.status, 500);
    assert.equal(JSON.parse(r.body).errorCode, 'WCU_SETTINGS_UNAVAILABLE');
    assert.doesNotMatch(r.body, /Secret|dsh/);
    assert.equal(calls.setup.length, 0);
  }
  settingsShouldThrow = false;

  // Concurrent POST requests after async body read: second gets 409 WCU_VM_CONFIGURE_BUSY, zero double setup.
  {
    let releaseSetup;
    nextSetup = () => new Promise(resolve => { releaseSetup = () => resolve({ ok: true, missing: null }); });
    const r1 = makeResponse(), r2 = makeResponse();
    const p1 = strictHandler(makeStreamPost(JSON.stringify({ expectedBackend: 'winrm', expectedTarget: '192.168.56.10' })), r1);
    const p2 = strictHandler(makeStreamPost(JSON.stringify({ expectedBackend: 'winrm', expectedTarget: '192.168.56.10' })), r2);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(calls.setup.length, 1, 'Concurrent POST must not start setup twice');
    releaseSetup();
    await Promise.all([p1, p2]);
    assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [200, 409]);
    const busyBody = JSON.parse(r1.status === 409 ? r1.body : r2.body);
    assert.equal(busyBody.errorCode, 'WCU_VM_CONFIGURE_BUSY');
  }

  // Redacted setup failure: safe code only, zero IP/path/sentinel leakage in HTTP response.
  nextSetup = async () => { throw new Error('WCU_REMOTE_TRUST: 10.99.88.77 C:\\Users\\Secret\\cred.xml'); };
  {
    const r = makeResponse();
    await strictHandler(makeStreamPost(JSON.stringify({ expectedBackend: 'winrm', expectedTarget: '192.168.56.10' })), r);
    assert.equal(r.status, 500);
    const body = JSON.parse(r.body);
    assert.deepEqual(body, { ok: false, stage: 'setup', errorCode: 'WCU_REMOTE_TRUST', error: 'WCU_REMOTE_TRUST' });
    assert.doesNotMatch(r.body, /10\.99\.88\.77|Secret/);
  }
  nextSetup = async () => { throw new Error('WCU_PRIVATE_SENTINEL: 10.99.88.77'); };
  {
    const r = makeResponse();
    await strictHandler(makeStreamPost(JSON.stringify({ expectedBackend: 'winrm', expectedTarget: '192.168.56.10' })), r);
    assert.equal(r.status, 500);
    const body = JSON.parse(r.body);
    assert.deepEqual(body, { ok: false, stage: 'setup', errorCode: 'WCU_VM_CONFIGURE_FAILED', error: 'WCU_VM_CONFIGURE_FAILED' });
    assert.doesNotMatch(r.body, /WCU_PRIVATE_SENTINEL|10\.99\.88\.77/);
  }

  // Drift during setup (success, error, cancel) must return 409 WCU_VM_TARGET_CHANGED, skip reconnect, and NOT record under new target.
  for (const [label, fn, expectCredsSaved] of [
    ['success', async () => { cfg = { ...cfg, remoteHost: '192.168.56.20' }; return { ok: true, missing: null }; }, true],
    ['error', async () => { cfg = { ...cfg, remoteHost: '192.168.56.20' }; throw new Error('WCU_REMOTE_UNREACHABLE: 10.99.88.77'); }, false],
    ['cancel', async () => { cfg = { ...cfg, remoteHost: '192.168.56.20' }; return { cancelled: true }; }, false],
  ]) {
    cfg = { computerUseEnabled: true, desktopTarget: 'hyperv', vmBackend: 'winrm', remoteHost: '192.168.56.10', hypervVm: '', virtualboxVm: '' };
    const recBefore = recorded.length, reconBefore = calls.reconnect.length;
    nextSetup = fn;
    const r = makeResponse();
    await strictHandler(makeStreamPost(JSON.stringify({ expectedBackend: 'winrm', expectedTarget: '192.168.56.10' })), r);
    assert.equal(r.status, 409, `Expected 409 on target drift during setup (${label})`);
    const body = JSON.parse(r.body);
    assert.equal(body.errorCode, 'WCU_VM_TARGET_CHANGED');
    assert.equal(Boolean(body.credentialsSaved), expectCredsSaved);
    assert.equal(calls.reconnect.length, reconBefore);
    assert.equal(recorded.length, recBefore, `Drifted ${label} must not record outcome onto changed target`);
  }

  // Settings read failure AFTER setup succeeded preserves credentialsSaved=true and does NOT masquerade as target changed.
  cfg = { computerUseEnabled: true, desktopTarget: 'hyperv', vmBackend: 'winrm', remoteHost: '192.168.56.10', hypervVm: '', virtualboxVm: '' };
  nextSetup = async () => { settingsShouldThrow = true; return { ok: true, missing: null }; };
  {
    const r = makeResponse();
    await strictHandler(makeStreamPost(JSON.stringify({ expectedBackend: 'winrm', expectedTarget: '192.168.56.10' })), r);
    settingsShouldThrow = false;
    assert.equal(r.status, 500);
    assert.deepEqual(JSON.parse(r.body), {
      ok: false, stage: 'post-setup', errorCode: 'WCU_SETTINGS_UNAVAILABLE', error: 'WCU_SETTINGS_UNAVAILABLE', credentialsSaved: true,
    });
  }

  // Reconnect failure after WinRM setup: stage='reconnect', credentialsSaved=true, zero raw leak.
  nextSetup = async () => ({ ok: true, missing: null });
  nextReconnect = async () => { throw new Error('bridge crash C:\\Users\\Secret\\host'); };
  {
    const r = makeResponse();
    await strictHandler(makeStreamPost(JSON.stringify({ expectedBackend: 'winrm', expectedTarget: '192.168.56.10' })), r);
    assert.equal(r.status, 500);
    assert.deepEqual(JSON.parse(r.body), {
      ok: false, stage: 'reconnect', errorCode: 'WCU_VM_RECONNECT_FAILED', credentialsSaved: true, error: 'WCU_VM_RECONNECT_FAILED',
    });
    assert.doesNotMatch(r.body, /Secret|bridge crash/);
  }

  // WCU_VM_CONFIGURE_TIMEOUT must omit credentialsSaved in onConfigureOutcome because total budget cannot prove write state.
  cfg = { computerUseEnabled: true, desktopTarget: 'hyperv', vmBackend: 'winrm', remoteHost: '192.168.56.10', hypervVm: '', virtualboxVm: '' };
  nextSetup = async () => { throw new Error('WCU_VM_CONFIGURE_TIMEOUT: timed out'); };
  {
    const recBefore = recorded.length;
    const r = makeResponse();
    await strictHandler(makeStreamPost(JSON.stringify({ expectedBackend: 'winrm', expectedTarget: '192.168.56.10' })), r);
    assert.equal(r.status, 500);
    assert.equal(JSON.parse(r.body).errorCode, 'WCU_VM_CONFIGURE_TIMEOUT');
    assert.equal(recorded.length, recBefore + 1);
    assert.equal(recorded.at(-1).errorCode, 'WCU_VM_CONFIGURE_TIMEOUT');
    assert.equal(Object.hasOwn(recorded.at(-1), 'credentialsSaved'), false, 'Timeout outcome must omit credentialsSaved');
  }

  // WSB outcomes (ok, cancel, setup error, reconnect failure, post-reconnect drift) MUST NEVER report credentialsSaved.
  cfg = { computerUseEnabled: true, desktopTarget: 'hyperv', vmBackend: 'wsb', remoteHost: '', hypervVm: '', virtualboxVm: '' };
  nextSetup = async () => ({ ok: true, missing: null });
  nextReconnect = async () => {};
  {
    const recBefore = recorded.length;
    const r = makeResponse();
    await strictHandler(makeStreamPost(JSON.stringify({ expectedBackend: 'wsb' })), r);
    assert.equal(r.status, 200);
    assert.equal(recorded.length, recBefore + 1);
    assert.equal(Object.hasOwn(recorded.at(-1), 'credentialsSaved'), false, 'WSB ok outcome must omit credentialsSaved');
  }
  nextReconnect = async () => { throw new Error('bridge crash C:\\Users\\Secret\\host'); };
  {
    const recBefore = recorded.length;
    const r = makeResponse();
    await strictHandler(makeStreamPost(JSON.stringify({ expectedBackend: 'wsb' })), r);
    assert.equal(r.status, 500);
    const body = JSON.parse(r.body);
    assert.equal(body.stage, 'reconnect');
    assert.equal(body.credentialsSaved, undefined, 'WSB has no credentials and must never report credentialsSaved');
    assert.equal(recorded.length, recBefore + 1);
    assert.equal(Object.hasOwn(recorded.at(-1), 'credentialsSaved'), false, 'WSB reconnect outcome must omit credentialsSaved');
  }
  nextReconnect = async () => { cfg = { ...cfg, desktopTarget: 'quiet' }; };
  {
    const r = makeResponse();
    await strictHandler(makeStreamPost(JSON.stringify({ expectedBackend: 'wsb' })), r);
    assert.equal(r.status, 409);
    const body = JSON.parse(r.body);
    assert.equal(body.stage, 'post-reconnect');
    assert.equal(body.errorCode, 'WCU_VM_TARGET_CHANGED');
    assert.equal(body.credentialsSaved, undefined, 'WSB post-reconnect drift must never report credentialsSaved');
  }

  // makeConfigure timeout + env forwarding.
  let seenEnv = null;
  const fakeTimeoutConfigure = makeConfigure((_mode, _target, env) => {
    seenEnv = env;
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      child.stdout.end();
      child.stderr.end();
      queueMicrotask(() => child.emit('close', null));
    };
    return child;
  }, 'fallback error', 40);
  await assert.rejects(
    fakeTimeoutConfigure('192.168.56.10', { WCU_DSH_HOST: '1' }),
    /WCU_VM_CONFIGURE_TIMEOUT/,
  );
  assert.equal(seenEnv?.WCU_DSH_HOST, '1');
}

console.log(JSON.stringify({ passed: true, interface: true, parseRemoteHost: true, routeProbe: true, routeSetup: true, conditionalPrecheckAndTimeout: true, platformProbe: process.platform === 'win32', relayLazyStart: true, relaySurvivedGuestExit: true }));
