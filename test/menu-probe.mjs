import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {McpTestClient} from './mcp-test-client.mjs';
const fixture=spawn('powershell.exe',['-NoProfile','-Sta','-File','test/menu-probe.ps1'],{stdio:['ignore','pipe','inherit']});
let out='';fixture.stdout.on('data',b=>out+=b);
import { createHostTaintBridge } from '../mcp/dsh-plugin.mjs';
import { installHostPolicy } from '../mcp/policy.mjs';
import { createTaintLedger } from '../mcp/camel-taint.mjs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
const secret=randomBytes(32).toString('hex');
const hooks={}, agent={session:{id:'menu-approval'},phase:{kind:'running',turn:1}};
const bridge=createHostTaintBridge({taintLedger:createTaintLedger()});
const decisions=[];
bridge.syncPreStep({sessionId:agent.session.id,turn:1,humanPrompt:'Use the test menu'});
const ctx={on(key,fn){hooks[key]=fn},get(key){if(key==='approval')return {effectivePolicy:()=> 'ask'}}};
installHostPolicy(ctx,{trajectoryLedger:bridge.trajectoryLedger,taintLedger:bridge.ledger,taintContextFor:bridge.taintContextFor,approvalSecret:secret,locale:'zh'});
let usedArgs=null;
const client=new McpTestClient(process.execPath,['mcp/server.mjs'],{env:{...process.env,WCU_DSH_HOST:'1',WCU_APPROVAL_SECRET:secret,WCU_APPROVAL_LEDGER:join(process.env.RUNNER_TEMP,'test-ticket.json'),WCU_WORK_MODE:'current',WCU_INDICATOR:'0'}});
try{
 await client.init();
 for(let n=0;n<200&&!out.includes('READY ');n++){assert.equal(fixture.exitCode,null);await delay(50)}
 const hwnd=Number(out.match(/READY (\d+)/)?.[1]);assert(hwnd,out);
 async function send(action,args) {
   const exec={name:'windows_computer_use_'+action,arguments:{nativeWindowHandle:hwnd,...args},agent};
   const d=await hooks['tools/pre-execute'](exec,async()=>({kind:'allow'}));
   console.log('PRE',action,d.kind,d.displayReason?.slice(0,160));
   assert.notEqual(d.kind,'deny');
   if(d.kind==='ask'){
     assert.equal(action,'invoke');
     assert.equal(d.trajectoryApproval?.count,3);
     decisions.push(action);
   }
   const r=await hooks['tools/execute'](exec,async()=>{
     if(exec.arguments._wcuApproval)usedArgs=exec.arguments;
     return client.call(exec.name,exec.arguments)
   });
   bridge.recordToolResult(exec,exec.arguments,r);
   if(r.isError){console.log('DENIED',r.content[0]?.text?.slice(0,250));return {denied:r.content.map(x=>x.text).join(' ')}}
   return JSON.parse(r.content[0].text)
 }
 async function invoke(query,action='default'){
  const f=await send('find',{query});
  const node=f.results?.find(n=>n.name===query)??f.results?.[0];
  assert(node,JSON.stringify(f).slice(0,340));
  const a=await send('invoke',{elementId:node.id,action,fallbackClick:false});
  console.log('RECEIPT',query,action,JSON.stringify({el:node.controlType,method:a.method,state:a.stateAfter,focus:a.focusChanged,verification:a.verification,checks:a.v7?.pendingSafetyChecks}));
  return a
 }
 let denied;
 for(const act of ['expand','collapse','expand','collapse']) {
   const p=await invoke('Delete menu',act);
   if(p.denied){denied=p.denied;break}
 }
 if(process.env.OLD==='1'){assert.match(denied||'',/BLAST_RADIUS_DELETE_BURST/)}
 else {
   assert.equal(denied,undefined);
   for(const name of ['Delete test one','Remove test two','Uninstall test three'])assert(!(await invoke(name)).denied);
   const r=await invoke('Safe receipt');assert(!r.denied);
   assert.deepEqual(decisions,['invoke']);
   assert(usedArgs);
   const retry=await client.call('windows_computer_use_invoke',usedArgs);
   assert(retry.isError);
   assert.match(retry.content[0].text,/already used|WCU_POLICY_DENIED/);
   console.log('REPLAY refused');
   assert.equal((out.match(/EVENT expanded/g)||[]).length,2,out);
   assert.equal((out.match(/EVENT collapsed/g)||[]).length,2,out);
   for(const name of ['Delete test one','Remove test two','Uninstall test three'])assert(out.includes('EVENT '+name),out);
 }
 assert(!/EVENT unintended/.test(out));assert.equal((out.match(/EVENT Safe receipt/g)||[]).length,1);
 console.log('MENU PASSED');
}finally{console.log('WPF EVENTS',JSON.stringify(out));client.close();fixture.kill()}
