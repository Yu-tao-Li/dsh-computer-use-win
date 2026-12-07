// Pluggable VM backend registry, WinRM address parsing, and setup route (#101).
// Read-only probe only; never touches or starts any virtual machine.
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { createHypervSetupHandler, relay } from '../mcp/hyperv-relay.mjs';
import { hypervBackend, wsbBackend, winrmBackend, parseRemoteHost, vmBackend, VM_BACKENDS } from '../mcp/vm-backends.mjs';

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

console.log(JSON.stringify({ passed: true, interface: true, parseRemoteHost: true, routeProbe: true, routeSetup: true, platformProbe: process.platform === 'win32', relayLazyStart: true, relaySurvivedGuestExit: true }));
