import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp } from 'node:fs/promises';
import { BrowserLane } from '../../mcp/browser.mjs';
import { createProcessTreeSampler, findOrphanProcesses } from './telemetry.mjs';
assert.equal(process.env.GITHUB_ACTIONS,'true');
assert.equal(process.env.RUNNER_OS,'Windows');
const httpServer=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html');res.end('<!doctype html><p>Profile lifetime fixture</p>')});
await new Promise(r=>httpServer.listen(0,'127.0.0.1',r));
const url='http://127.0.0.1:'+httpServer.address().port+'/';
const dir=await mkdtemp(path.join(os.tmpdir(),'qa-edge-idle-'));
const sampler=createProcessTreeSampler();
const children=async(root,started)=>findOrphanProcesses([root],{sampler,minStartUnixMs:started});
let leaks=0, total=0;
try {
 await sampler.ping();
 const delays=process.env.SUITE==='steady'?[1800,0,1800,0,1800,0]:[0,1800,0,1800,0,1800];
 for(const [idx,delay] of delays.entries()){
   const start=Date.now();
   const lane=new BrowserLane({env:{...process.env,WCU_BROWSER_APP:'edge',WCU_BROWSER_HEADLESS:'1',WCU_BROWSER_ATTACH_USER:'0',WCU_BROWSER_EXTENSION_PIPE:'',WCU_BROWSER_SIGNIN:'0',WCU_BROWSER_PROFILE:path.join(dir,'run'+idx)}});
   let child,pid,closeAt,exitAt,exitCode,exitSignal,identityAtClose;
   try{
     const open=await lane.run('set_value',{elementId:'new-tab',value:url},{});
     const b=lane.tabs.get(open.meta.opened.id).browser;
     assert.ok(!b.kept && b.tempProfileDir && b.child && b.pid>0,'must be owned temporary profile');
     pid=b.pid;child=b.child;
     child.once('exit',(code,signal)=>{exitAt=Date.now();exitCode=code;exitSignal=signal});
     if(delay)await pause(delay);
     const current=await children(pid,start);
     assert.ok(current.some(p=>p.pid===pid && /msedge/i.test(p.name)),'must be real Edge');
     identityAtClose=current.filter(p=>p.name==='identity_helper.exe').length;
   }finally{
     closeAt=Date.now();
     await lane.shutdown();
     lane.close();
   }
   const complete=Date.now();
   let until=complete;
   const marks=[];
   for(const ms of [0,150,500,1000,2000,3000,5000,8000,12000,16000,24000,32000,45000,60000]){
     await pause(Math.max(0,complete+ms-Date.now()));
     const left=await children(pid,start);until=Date.now();
     marks.push([until-complete,left.map(p=>p.name)]);
     if(!left.length) break;
   }
   if(marks.at(-1)[1].length)leaks++;
   console.log('EXIT_SAMPLE',JSON.stringify({idx,delay,identityAtClose,requestedAt:closeAt-start,shutdown:complete-closeAt,exit:exitAt-closeAt,exitCode,exitSignal,killed:child.killed,wrapper:pid!==child.pid,marks}));
   total++;
   if(leaks)break;
 }
 console.log('EXIT_TOTAL',total,leaks);
 assert.equal(leaks,0,'A tracked descendant is still alive after 60s');
}finally{httpServer.close();await sampler.close()}
