import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {writeFileSync,readFileSync,existsSync,mkdtempSync,readdirSync} from 'node:fs';
import {open,readFile} from 'node:fs/promises';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';

process.env.NODE_ENV='test';
process.env.WCU_TEST_NO_TAKEOVER='1';
const {consumeHandoffFocusRequest:consume}=await import('../mcp/server.mjs?relay-catalog');
const root=mkdtempSync(path.join(os.tmpdir(),'ack-single-'));
async function pair(mode,n=0) {
 const controlDir=mkdtempSync(path.join(root,'focus-'));
 const ack=path.join(controlDir,'handoff-focus-result.json'), req=path.join(controlDir,'handoff-focus.json');
 let dispatched=0;
 const send=async id=>{
   writeFileSync(req,JSON.stringify({id,target:{browserTab:id==='old'?'tmissing':'tactive'}}));
   const res=await consume({controlDir,focusBrowserTab:async tab=>{dispatched++;return {ok:tab==='tactive',focused:tab==='tactive',method:'test'}}});
   assert.equal(res.focused,id!=='old');
 };
 const current=()=>JSON.parse(readFileSync(ack,'utf8')).id;
 await send('old');assert.equal(current(),'old');
 let release=Promise.resolve();
 if (mode==='node') {
    const fh=await open(ack,'r');await fh.readFile('utf8');release=delay(100).then(()=>fh.close());
 } else if(mode==='windows') {
    const proc=spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command',
       "$s=[IO.File]::Open($env:ACK_TEST_FILE,'Open','Read','ReadWrite'); try {[Console]::WriteLine('locked');[Threading.Thread]::Sleep(100)} finally {$s.Dispose()}"],{env:{...process.env,ACK_TEST_FILE:ack},stdio:['ignore','pipe','inherit']});
    release=once(proc,'exit').then(([code])=>assert.equal(code,0));
    const [buf]=await once(proc.stdout,'data',{signal:AbortSignal.timeout(5000)});assert.ok(buf.toString().includes('locked'));
 }else if(mode==='read') release=readFile(ack,'utf8');
 const start=performance.now();await send('new');
 const ms=Math.round(performance.now()-start);await release;
 assert.equal(dispatched,2);
 const value=current(), leftovers=readdirSync(controlDir).filter(f=>f.endsWith('.tmp')).length;
 if(mode!=='read')console.log('ACK',mode,'after',ms,'ms',value,'leftovers',leftovers);
 if(mode==='control')assert.equal(value,'new');
 return value;
}
await pair('control');await pair('node');await pair('windows');
let failures=0;
for(let i=0;i<100;i++)if(await pair('read',i)==='old')failures++;
console.log('ACK readFile overlap',failures,'stale out of 100');
