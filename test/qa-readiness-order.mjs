import {spawn} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {waitForEdgeLauncher} from '../mcp/browser-pipe.mjs';
assert.equal(process.env.RUNNER_OS,'Windows');
const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
const delay = new Int32Array(new SharedArrayBuffer(4));
for (const [mode,count] of [['control',4],['busy',4],['holdStream',3]]) {
  let ok=0, late=0;
  for (let i=0;i<count;i++) {
    const at=performance.now();
    const child=spawn(shell,['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-ExecutionPolicy','RemoteSigned','-File',join(process.cwd(),'scripts','windows-uia.ps1'),'-EdgePipe'],{
      windowsHide:true,stdio:'pipe',env:{...process.env,WCU_EDGE_LAUNCH:JSON.stringify({file:'',args:[]})}
    });
    const done=once(child,'close');
    const log=[];let data='';
    const record=event=>log.push([event,Math.round(performance.now()-at)]);
    child.stderr.on('data',chunk=>{data+=chunk.toString();record('data')});
    child.on('exit',()=>record('exit'));
    child.on('close',()=>record('close'));
    const answer=waitForEdgeLauncher(child).then(r=>r===null?'normal':'launched',()=> 'rejected');
    // Deliberately vary only reader scheduling. No browser path is supplied.
    if(mode==='holdStream'){child.stderr.pause();child.once('exit',()=>setImmediate(()=>child.stderr.resume()))}
    if(mode==='busy'){Atomics.wait(delay,0,0,3000)}
    const result=await answer;
    const [exit,signal]=await done;
    const direct=data.split(/\r?\n/).includes('WCU_EDGE_DIRECT');
    const first=log.map(v=>v[0]);
    if(result==='normal')ok++;
    if(direct&&first.indexOf('data')>first.indexOf('exit'))late++;
    console.log('OBSERVATION',mode,JSON.stringify({result,direct,exit,signal:!!signal,log}));
    assert.equal(exit,0);assert.equal(direct,true);assert.notEqual(result,'launched');
  }
  console.log('ORDER',mode,JSON.stringify({ok,count,late}));
  assert.equal(ok,count);
  if(mode==='holdStream')assert.equal(late,count);
}
for(const readout of ['direct', 'pid', 'empty']){
  const marker=readout==='direct'?'WCU_EDGE_DIRECT':readout==='pid'?'WCU_EDGE_PID=123':'';
  const status=readout==='direct'?1:0;
  const child=spawn(process.execPath,['-e','console.error(process.argv[1]);process.exitCode=Number(process.argv[2])',marker,String(status)],{windowsHide:true,stdio:'pipe'});
  const done=once(child,'close');
  const outcome=waitForEdgeLauncher(child);
  child.stderr.pause();
  child.once('exit',()=>setImmediate(()=>child.stderr.resume()));
  await assert.rejects(outcome,{message:'Edge launcher unavailable'});
  assert.equal((await done)[0],status);
  assert.ok(!child.edgePid && child.stdin.destroyed && child.stdout.destroyed);
  console.log('REFUSED',readout,status);
}
