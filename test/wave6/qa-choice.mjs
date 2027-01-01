import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {existsSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {McpTestClient} from '../mcp-test-client.mjs';
const edge=['ProgramFiles(x86)','ProgramFiles'].map(k=>join(process.env[k]||'','Microsoft/Edge/Application/msedge.exe')).find(existsSync);
assert.ok(edge);
const readings=[];
const base=process.env.BASELINE==='1';
const rollback=process.env.SITE_MODE==='revert';
const page='<!doctype html><title>CUChoiceReceipt</title><main><h1>Test menu</h1><select id="subject" aria-label="Practice topic"><option>First entry</option><option>Second entry</option><option>Third entry</option></select><button type="button" id="after">Next field</button></main><script>const s=document.getElementById("subject");let i=0; function send(kind){navigator.sendBeacon("/receipt/"+(++i)+"/"+kind+"/"+s.selectedIndex+"/"+Number(s.matches(":open")),"")} ["change","focus","blur","input"].forEach(kind=>s.addEventListener(kind,()=>send(kind)));'+(rollback?'s.addEventListener("blur",()=>{ if(s.selectedIndex===1) {s.selectedIndex=0;send("restored");}});':'')+'document.getElementById("after").addEventListener("click",()=>send("next"));setInterval(()=>send("sample"),100);send("ready");</script>';
const server=createServer((req,res)=>{if(req.url.startsWith('/receipt/')){readings.push(req.url.split('/').slice(2).join(':'));res.writeHead(204).end();return}res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(page)});
await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
const run=process.env.UIA_CASE;
const sandbox=mkdtempSync(join(process.env.RUNNER_TEMP,'select-'));
const proc=spawn(edge,['--user-data-dir='+sandbox,'--no-first-run','--no-default-browser-check','--disable-sync','--force-renderer-accessibility','--app=http://127.0.0.1:'+server.address().port+'/'],{stdio:'ignore'});
const client=new McpTestClient(process.execPath,['mcp/server.mjs'],{env:{...process.env,WCU_BROWSER_LANE:'off', WCU_WORK_MODE:'current',WCU_INDICATOR:'0'}});
let target, win;
try {
 await client.init();
 async function call(op,args={}) {
  const res=await client.call('windows_computer_use_'+op,target?{...target,...args}:args);
  const str=res.content.find(c=>c.type==='text')?.text||'';
  let r;try {r=JSON.parse(str)} catch {throw Error(op+' '+str.slice(0,170))}
  if(op!=='list_windows')console.log('UIA',op,JSON.stringify({name:args.query,method:r.method,action:args.action,ok:r.ok,result:r.verification,outcome:r.v7?.outcome,changes:r.changesSummary,after:r.stateAfter,inspection:r.choiceInspect,detail:r.verificationNote,err:r.error||r.code,items:r.results?.slice(0,4).map(e=>[e.name,e.value,e.controlType,e.selected,e.expandCollapseState])}).slice(0,580),readings.at(-1));
  if(res.isError||r.error||r.ok===false)throw Error(op+' '+str.slice(0,320));
  if(['click','invoke','keypress'].includes(op)) assert.notEqual(r.verification,'verified','UIA action may not certify site state');
  return r
 }
 for(let n=0;n<40&&!win;n++){
  if(readings.length)win=(await call('list_windows')).windows?.find(w=>String(w.name||w.title).includes('CUChoiceReceipt')&&String(w.processName).toLowerCase().includes('msedge'));
  if(!win)await delay(250)
 }
 assert(win,'No Edge app fixture window');
 target={nativeWindowHandle:win.nativeWindowHandle};assert(target.nativeWindowHandle);
 async function find(query) {
   const r=await call('find',{query,maxDepth:12,ocrFallback:false});
   return r.results?.find(e=>e.name===query)??r.results?.[0]
 }
 const select=await find('Practice topic');assert(select,'Missing combobox');
 if(run==='keys'){
  await call('focus',{elementId:select.id});await call('keypress',{keys:['down'],thenKeys:[['tab']]})
 }else{
  await call('invoke',{elementId:select.id,action:'expand',fallbackClick:false});
  const item=await find('Second entry'); assert(item,'No selectable item in the document tree');
  const step={action:run==='click'?'click':'invoke',requiresTerminal:true,arguments:{elementId:item.id,...(run==='click'?{}:{action:'default',fallbackClick:false})}};
  // No effect hints, identical requests in both packages.
  const following={action:'invoke',target:{name:'Next field',controlType:'Button',exact:true},arguments:{action:'default',fallbackClick:false}};
  let r;
  if(process.env.OBSERVE==='batch'){
    const result=await client.call('windows_computer_use_batch',{...target,steps:[step,following],finalObservation:'none'});
    r=JSON.parse(result.content[0].text);
    if(!base){assert.equal(result.isError,true);assert.equal(r.ok,false);}
    console.log('BATCH',run,JSON.stringify({ok:r?.ok,completed:r?.completed,stop:r?.stopReason,steps:r?.steps,error:r?.error,site:readings.at(-1)}).slice(0,1200));
  }else{
    const result=await call(step.action,step.arguments);
    console.log('DETAIL',run,JSON.stringify(result).slice(0,1300));
    assert.equal(result.verification,'unconfirmed');
    assert.match(result.verificationNote,/do not repeat/i);
    assert.equal(result.v7.outcome,'pending');
    assert.equal(result.v7.recovery.retryable,false);
  }
  if (r&&!base) {
    assert.equal(r.stopReason,'unconfirmed');
    assert.equal(r.steps.length,1);
    assert.equal(r.steps[0].v7.reason,'combo_box_open');
    assert.equal(r.steps[0].v7.dispatch,'sent');
    assert.equal(r.steps[0].v7.outcome,'pending');
    assert.match(r.steps[0].note,/do not repeat/i);
    assert.notEqual(r.steps[0].v7.transitionVerified,true);
    assert.deepEqual(r.batchContinuation.doNotReplayIndices,[1]);
  }
  await delay(300);
  if(!base)assert(!readings.some(s=>s.includes(':next:')));
  console.log('NEXT',run,JSON.stringify(readings.filter(r=>r.includes(':next:'))));
  if(!readings.some(s=>s.includes(':change:1:'))) throw Error('No change event');
  const open=readings.at(-1)?.endsWith(':1');
  console.log('EXPANDED',open,readings.at(-1));
  if(open) {
    const ctl=await find('Practice topic');
    assert(ctl);await call('invoke',{elementId:ctl.id,action:'collapse',fallbackClick:false});
  }
  if(!readings.some(s=>s.includes(':blur:')))await call('keypress',{keys:['tab']})
 }
 const deadline=performance.now()+5000;
 const suffix=rollback?':0:0':':1:0';
 while(performance.now()<deadline && (!readings.some(s=>s.includes(rollback?':restored:0:0':':blur:1:0')) || !readings.at(-1)?.endsWith(suffix))) await delay(40);
 if (base) {
   const writes = readings.filter(s=>s.includes(':next:'));
   const receipt=await find('Practice topic');
   console.log('CONTROL_OBSERVED',run,process.env.SITE_MODE,writes,receipt.value,receipt.expandCollapseState);
   assert.equal(writes.length,1);
   assert.ok(writes[0].endsWith(':next'+suffix));
   assert.equal(readings.filter(s=>s.includes(':change:1:')).length,1);
   assert.equal(receipt.value,rollback?'First entry':'Second entry');assert.equal(receipt.expandCollapseState,'Collapsed');
 } else {
 const gate={action:'expect',target:{name:'Practice topic',controlType:'ComboBox',exact:true},arguments:{state:'collapsed',value:'Second entry',read:true}};
 const next={action:'invoke',target:{name:'Next field',controlType:'Button',exact:true},arguments:{action:'default',fallbackClick:false}};
 const outcome=await client.call('windows_computer_use_batch',{...target,steps:[gate,next],finalObservation:'none'});
 const after=JSON.parse(outcome.content[0].text);
 console.log('GATE',run,after.stopReason,after.completed,JSON.stringify(after.steps).slice(0,510));
 assert.equal(after.stopReason,rollback?'expectation':'completed');
 if(!rollback) for(let i=0;i<20&&!readings.some(s=>s.includes(':next:'));i++)await delay(50);
 const receipt=await find('Practice topic');
 console.log('FINAL',run,process.env.SITE_MODE,readings.at(-1),receipt?.value,receipt?.expandCollapseState);
 assert.equal(readings.filter(s=>s.includes(':change:1:')).length,1);
 const nextEvents=readings.filter(s=>s.includes(':next:'));
 console.log('WRITE',run,process.env.SITE_MODE,nextEvents);
 assert.equal(nextEvents.length,rollback?0:1);if(!rollback)assert(nextEvents[0].endsWith(':next:1:0'));
 assert(readings.some(s=>s.includes(':blur:1:0')));
 if(rollback)assert(readings.some(s=>s.includes(':restored:0:0')));
 assert(readings.at(-1)?.endsWith(suffix));assert.equal(receipt.value,rollback?'First entry':'Second entry');assert.equal(receipt.expandCollapseState,'Collapsed');
 }
} finally {
 console.log('EVENTS',JSON.stringify(readings.filter(r=>!r.includes(':sample:')).slice(-16)),readings.at(-1));
 client.close();proc.kill();server.closeAllConnections();server.close();
}