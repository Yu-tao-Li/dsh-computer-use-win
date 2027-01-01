import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {execFileSync} from 'node:child_process';
import {mkdtemp,stat} from 'node:fs/promises';
import path from 'node:path';import os from 'node:os';
import {BrowserPipe, needsEdgeLauncher, waitForEdgeLauncher} from '../mcp/browser-pipe.mjs';
import {BrowserLane, agentChromiumArgs, formatChromiumStartupFailure} from '../mcp/browser.mjs';
import {setTimeout as delay} from 'node:timers/promises';
// Readiness is a private control message, never a browser command or a
// fallback on failure. Real split-token cases run in a disposable Windows VM.
{
  const makeChild = () => Object.assign(new EventEmitter(), {
    pid: 123, exitCode: null, signalCode: null, stdio: [],
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill() { this.killed = true; },
  });
  assert.equal(needsEdgeLauncher('custom', String.raw`C:\Microsoft\Edge\Application\msedge.exe`, {}), false);
  assert.equal(needsEdgeLauncher('edge', process.execPath, {}), false);
  const live = makeChild(), started = waitForEdgeLauncher(live);
  live.stderr.write('precompiled=native\r\nWCU_EDGE_PI');
  live.stderr.write('D=9876\r\n');
  assert.equal(await started, live);
  assert.equal(live.edgePid, 9876);
  assert.equal(live.stdio[3], live.stdin);
  assert.equal(live.stdio[4], live.stdout);
  const direct = makeChild(), normal = waitForEdgeLauncher(direct);
  direct.stderr.write('WCU_EDGE_DIRECT\n');
  assert.equal(await normal, null);
  assert.ok(direct.stdin.destroyed && direct.stdout.destroyed);
  for (const tail of ['IRECT\r\n', '', 'IRECT', 'IRECT extra\n', '\nWCU_EDGE_PID=9876\n']) {
    const child = makeChild(), waiting = waitForEdgeLauncher(child);
    child.stderr.write('WCU_EDGE_D');
    child.exitCode = 0;
    child.emit('exit', 0, null);
    child.stderr.write(tail);
    child.emit('close', 0, null);
    if (tail === 'IRECT\r\n') assert.equal(await waiting, null);
    else await assert.rejects(waiting, {message:'Edge launcher unavailable'});
    assert.equal(child.killed, undefined);
    assert.equal(child.edgePid, undefined);
    assert.equal(child.listenerCount('close'), 0);
    assert.equal(child.stderr.listenerCount('data'), 0);
  }
  for (const event of ['end', 'error', 'cancel', 'nonzero', 'signal']) {
    const child = makeChild(), cancel = new AbortController();
    const reply = waitForEdgeLauncher(child, cancel.signal);
    child.exitCode = event === 'signal' ? null : event === 'nonzero' ? 1 : 0;
    child.signalCode = event === 'signal' ? 'SIGTERM' : null;
    child.emit('exit', child.exitCode, child.signalCode);
    if (event === 'end') child.stderr.end('WCU_EDGE_DIRECT'); // No terminating newline.
    if (event === 'error') child.stderr.emit('error', new Error('fixture-private-text'));
    if (event === 'cancel') cancel.abort();
    await assert.rejects(reply, {message:'Edge launcher unavailable'});
    assert.ok(child.stdin.destroyed && child.stdout.destroyed && child.stderr.destroyed);
    assert.equal(child.listenerCount('close'), 0);
    assert.equal(child.stderr.listenerCount('data'), 0);
  }
  const missing = Object.assign(makeChild(), {pid: undefined, stderr: null});
  const failed = waitForEdgeLauncher(missing);
  missing.emit('error', new Error('fixture-private-text'));
  await assert.rejects(failed, { message: 'Edge launcher unavailable' });
  for (const event of ['error','exit','cancel','timeout']) {
    const child = makeChild(), controller = new AbortController();
    const response = waitForEdgeLauncher(child, controller.signal, event === 'timeout' ? 10 : 5000);
    child.stderr.write('fixture-private-text WCU_EDGE_DIRECT\nWCU_EDGE_PID=0\n');
    if (event === 'cancel') controller.abort();
    else if (event === 'exit') { child.exitCode = 1; child.emit('exit', 1); }
    else if (event === 'error') child.emit('error', new Error('fixture-private-text'));
    await assert.rejects(response, error => {
      assert.equal(error.message, 'Edge launcher unavailable');
      assert.equal(error.code, event === 'timeout' ? 'EDGE_LAUNCH_TIMEOUT' : undefined);
      return true;
    });
    assert.equal(Boolean(child.killed), event !== 'exit');
    assert.equal(child.listenerCount('exit'), 0);
  }
}
{
  const startup = { stage:'devtools', phase:'launch', reason:'timeout', timeoutSec:10 };
  const result = formatChromiumStartupFailure({appKey:'edge', serverElevated:true, startup});
  assert.match(result.message, /^BROWSER_LANE_UNAVAILABLE: Microsoft Edge startup helper did not respond within 10 s$/);
  assert.equal(result.browserStartup.reason, 'timeout');
  assert.equal(result.browserStartup.processError, undefined);
}
const fake=new EventEmitter();fake.stdio=[null,null,null,new PassThrough(),new PassThrough()];
const wire=new BrowserPipe(fake,{maxBytes:100}),messages=[];wire.onmessage=text=>messages.push(text);
const unicode=Buffer.from('{"text":"中文😀"}\0{"next":true}\0');
for(const byte of unicode)wire.receive(Buffer.from([byte]));
assert.deepEqual(messages,['{"text":"中文😀"}','{"next":true}']);
wire.receive(Buffer.alloc(101,65));assert.equal(wire.closed,true,'Oversized unterminated frames must close');
// A timeout wins the race, then closing the pipe rejects work that was already
// waiting on a response. The late rejection must not terminate the MCP server.
{
  const lane = new BrowserLane({ env: {} });
  const socket = {
    listeners: new Set(),
    send: () => delay(60).then(() => { throw new Error('pipe closed after timeout'); }),
  };
  await assert.rejects(lane.connect({ url: 'pipe://slow-fixture', source: 'agent', isolated: true, cdp: socket }, 10), /BROWSER_TIMEOUT/);
  await delay(70);
  assert.equal(lane.browsers.size, 0);
  await lane.shutdown();
}
// Direct DevTools pipes absorb cold browser startup into the first RPC, so a
// 20 s connect deadline must also extend Target.setDiscoverTargets beyond 15 s.
{
  const lane = new BrowserLane({ env: {} });
  const seen = [];
  const fakeCdp = {
    listeners: new Set(),
    closed: false,
    close() { this.closed = true; },
    async send(method, _params, _sessionId, timeoutMs) {
      seen.push({ method, timeoutMs });
      if (method === 'Browser.getVersion') return { product: 'Chrome/152.0', userAgent: 'HeadlessChrome' };
      if (method === 'SystemInfo.getProcessInfo') return { processInfo: [] };
      if (method === 'Target.createBrowserContext') return { browserContextId: 'ctx-1' };
      return {};
    },
  };
  await lane.connect({ url: 'pipe://budget-fixture', source: 'agent', isolated: true, cdp: fakeCdp }, 20000);
  assert.deepEqual(seen[0], { method: 'Target.setDiscoverTargets', timeoutMs: 20000 });
  await lane.shutdown();
}
// Hosted Windows often runs without a split token. Exercise the packaged
// argument check even there, without launching a second browser.
function checkLauncherArguments(exe, profile) {
  const valid = [];
  for (const keepProfile of [false, true]) for (const headless of [false, true]) {
    valid.push({args: agentChromiumArgs({profile, keepProfile, headless, windowX: keepProfile ? '-120' : ''})});
  }
  const invalid = ['--remote-debugging-port=0', '--no-sandbox', '--unknown', '--window-position=0,0',
    '--user-data-dir=duplicate', '--remote-debugging-pipe'].map(extra => ({args:[...valid[0].args, extra]}));
  const dll = path.resolve(import.meta.dirname, '../scripts/native/wcu-native-netfx.dll');
  const payload = JSON.stringify({exe, dll, valid, invalid});
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = execFileSync(ps, ['-NoProfile','-NonInteractive','-Command', String.raw`
    $ErrorActionPreference = 'Stop'
    $data = $env:WCU_EDGE_TEST | ConvertFrom-Json
    $assembly = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($data.dll))
    $command = $assembly.GetType('Wcu.EdgeLauncher').GetMethod('Command', [Reflection.BindingFlags]'NonPublic,Static')
    function Get-EdgeCommand($item) {
      $values = [object[]]::new(4)
      $values[0] = $data.exe
      $values[1] = [string[]]$item.args
      $values[2] = [IntPtr]10
      $values[3] = [IntPtr]11
      $command.Invoke($null, $values).ToString()
    }
    foreach ($item in $data.valid) {
      if (!(Get-EdgeCommand $item).EndsWith(' --enable-automation --remote-debugging-io-pipes=10,11')) { throw 'Lost private pipe' }
    }
    foreach ($item in $data.invalid) {
      try { $null = Get-EdgeCommand $item } catch { continue }
      throw 'Unexpected Edge argument accepted'
    }
    'validated'
  `], {env:{...process.env, WCU_EDGE_TEST:payload}, encoding:'utf8', windowsHide:true});
  assert.equal(result.trim(), 'validated');
}
const root=await mkdtemp(path.join(os.tmpdir(),'wcu-browser-private-')),results=[];
for(const app of ['edge','chrome']){
  const lane=new BrowserLane({env:{...process.env,WCU_BROWSER_APP:app,WCU_BROWSER_PROFILE:path.join(root,app),WCU_BROWSER_HEADLESS:'1',WCU_BROWSER_SIGNIN:'0'}});
  try{
    const result=await lane.run('set_value',{elementId:'new-tab',value:'data:text/html,<title>Private transport fixture</title><button>Pipe button</button>'},{});
    assert.match(result.text,/Pipe button/);
    const browser=[...lane.browsers.values()].find(item=>item.source==='agent');
    assert.match(browser.url,/^pipe:\/\//);
    const profile = browser.tempProfileDir;
    if (app === 'edge') checkLauncherArguments(lane.agentExecutable('edge').path, profile);
    if (browser.child.edgePid) {
      assert.equal(app, 'edge');
      assert.equal(browser.pid, browser.child.edgePid);
      assert.equal(browser.launcherPid, browser.pid);
      assert.notEqual(browser.child.pid, browser.pid);
      assert.ok(browser.child.spawnargs.includes('-EdgePipe'));
      const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const cmd = execFileSync(ps, ['-NoProfile','-NonInteractive','-Command',
        "(Get-CimInstance Win32_Process -Filter 'ProcessId="+browser.pid+"').CommandLine"], {encoding:'utf8', windowsHide:true});
      assert.match(cmd,/--remote-debugging-pipe\b/);
      assert.match(cmd,/--remote-debugging-io-pipes=\d+,\d+\b/);
      assert.doesNotMatch(cmd,/--(?:remote-debugging-port|no-sandbox|do-not-de-elevate)\b/i);
    } else {
      assert.ok(browser.child.spawnargs.includes('--remote-debugging-pipe'));
      assert.ok(browser.child.spawnargs.includes('--user-data-dir='+profile));
      assert.ok(!browser.child.spawnargs.includes('--enable-automation'));
    }
    const portFiles=await stat(path.join(profile,'DevToolsActivePort')).then(()=>1,()=>0);assert.equal(portFiles,0);
    const table=execFileSync(path.join(process.env.SystemRoot,'System32','netstat.exe'),['-ano','-p','tcp'],{encoding:'utf8',windowsHide:true});
    const listeners=table.split(/\r?\n/).filter(line=>{const fields=line.trim().split(/\s+/);return fields.at(-1)===String(browser.pid)&&fields.some(field=>field==='LISTENING')});
    assert.equal(listeners.length,0,'The private browser process must not expose a TCP listener');
    results.push({app,pipe:true,tcpListeners:0,readVerified:true});
  }finally{await lane.shutdown();}
}
console.log(JSON.stringify({passed:true,splitUtf8Messages:true,sizeLimit:true,results,root}));
