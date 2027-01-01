import {execFile, spawn} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const system = path.win32.join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32');
export const EDGE_LAUNCH_MS = 10000;

// Only skip the native check for a known ordinary context. whoami is a
// prefilter, never authority to launch a restricted child or add any flags.
let checkRequired;
export function needsEdgeLauncher(key, file, env) {
  if (process.platform !== 'win32' || key !== 'edge' || !/\\Microsoft\\Edge\\Application\\msedge\.exe$/i.test(file)) return false;
  return checkRequired ??= new Promise(resolve => {
    execFile(path.join(system, 'whoami.exe'), ['/groups', '/fo', 'csv', '/nh'],
      {env, windowsHide: true, timeout: 2000}, (error, result) => {
        if (error) checkRequired = undefined;
        const labels = result?.match(/"S-1-16-\d+"/g);
        resolve(Boolean(error) || labels?.length !== 1 || !/^"S-1-16-(?:4096|8192|8448)"$/.test(labels[0]));
      });
  });
}

// No raw diagnostics reach MCP or logs. The helper can opt out only before
// attempting a launch, after verifying that it does not have a full UAC token.
export function waitForEdgeLauncher(child, signal, timeoutMs = EDGE_LAUNCH_MS) {
  return new Promise((resolve, reject) => {
    let pending = '';
    const timer = setTimeout(() => fail('timeout'), timeoutMs);
    function exited(code, exitSignal) {
      // A normal exit can precede the last stderr data event. Only an
      // explicit DIRECT line can authorize this path, never the exit code.
      if (code !== 0 || exitSignal || !child.stderr?.readable) fail();
    }
    function finish() {
      clearTimeout(timer);
      child.removeListener('exit', exited);
      child.removeListener('close', fail);
      child.removeListener('error', fail);
      signal?.removeEventListener('abort', fail);
      child.stderr?.removeListener('data', receive);
      for (const event of ['end', 'close', 'error']) child.stderr?.removeListener(event, fail);
      child.stderr?.resume();
    }
    function fail(cause) {
      finish();
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy();
      const error = new Error('Edge launcher unavailable');
      if (cause === 'timeout') error.code = 'EDGE_LAUNCH_TIMEOUT';
      reject(error);
    }
    function receive(chunk) {
      pending += chunk.toString();
      const lines = pending.split(/\r?\n/);
      pending = lines.pop();
      if (pending.length > 512) return fail();
      for (const line of lines) {
        if (line === 'WCU_EDGE_DIRECT') {
          finish();
          child.stdin.destroy();
          child.stdout.destroy();
          return resolve(null);
        }
        const match = /^WCU_EDGE_PID=([1-9]\d{0,9})$/.exec(line);
        if (match) {
          if (child.exitCode !== null || child.signalCode !== null) return fail();
          finish();
          child.edgePid = Number(match[1]);
          // Only these two inherited handles carry CDP. stderr is for startup.
          child.stdio[3] = child.stdin;
          child.stdio[4] = child.stdout;
          return resolve(child);
        }
      }
    }
    child.once('error', fail);
    child.once('exit', exited);
    child.once('close', fail);
    // A failed spawn can return a child with no pid or streams before emitting 'error'.
    if (!child.pid) return;
    for (const event of ['end', 'close', 'error']) child.stderr.once(event, fail);
    child.stderr.on('data', receive);
    if (signal?.aborted || child.exitCode !== null || child.signalCode !== null) return fail();
    signal?.addEventListener('abort', fail, { once: true });
  });
}

export async function launchLimitedEdge(file, args, env, signal) {
  signal?.throwIfAborted();
  const shell = path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = fileURLToPath(new URL('../scripts/windows-uia.ps1', import.meta.url));
  const child = spawn(shell, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'RemoteSigned', '-File', script, '-EdgePipe'], {
    env: {...env, WCU_EDGE_LAUNCH: JSON.stringify({file, args})}, windowsHide: true, stdio: 'pipe',
  });
  const ready = await waitForEdgeLauncher(child, signal);
  if (ready && (child.exitCode !== null || child.signalCode !== null)) throw new Error('Edge launcher exited');
  if (!ready) checkRequired = false;
  return ready;
}

// Chromium's inherited DevTools pipe uses NUL-terminated UTF-8 JSON. No TCP
// listener is created, so other local processes cannot discover a debug port.
export class BrowserPipe {
  constructor(child,{maxBytes=64*1024*1024}={}){
    this.writer=child.stdio[3];this.reader=child.stdio[4];
    this.parts=[];this.bytes=0;this.closed=false;this.maxBytes=maxBytes;
    this.reader.on('data',chunk=>this.receive(chunk));
    this.reader.on('end',()=>this.close());this.reader.on('error',()=>this.close());
    this.writer.on('error',()=>this.close());child.once('exit',()=>this.close());child.once('error',()=>this.close());
  }
  receive(chunk){
    if(this.closed)return;
    let start=0;
    for(;;){
      const end=chunk.indexOf(0,start),part=chunk.subarray(start,end<0?chunk.length:end);
      this.bytes+=part.length;
      if(this.bytes>this.maxBytes){this.close();return;}
      if(part.length)this.parts.push(part);
      if(end<0)return;
      const text=Buffer.concat(this.parts,this.bytes).toString('utf8');this.parts=[];this.bytes=0;
      if(text)this.onmessage?.(text);
      if(this.closed)return;
      start=end+1;if(start===chunk.length)return;
    }
  }
  send(text){if(this.closed)throw new Error('BROWSER_DISCONNECTED: DevTools pipe closed');this.writer.write(text+'\0','utf8');}
  close(){if(this.closed)return;this.closed=true;this.writer.destroy();this.reader.destroy();this.parts=[];this.bytes=0;this.onclose?.();}
}
