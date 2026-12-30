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
const page='<!doctype html><title>CUChoiceReceipt</title><main><h1>Test menu</h1><select id="subject" aria-label="Practice topic"><option>First entry</option><option>Second entry</option><option>Third entry</option></select><button type="button" id="after">Next field</button></main><script>const s=document.getElementById("subject");let i=0; function send(kind){navigator.sendBeacon("/receipt/"+(++i)+"/"+kind+"/"+s.selectedIndex+"/"+Number(s.matches(":open")),"")} ["change","focus","blur","input"].forEach(kind=>s.addEventListener(kind,()=>send(kind)));setInterval(()=>send("sample"),100);send("ready");</script>';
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
  if(op!=='list_windows')console.log('UIA',op,JSON.stringify({name:args.query,method:r.method,action:args.action,ok:r.ok,result:r.verification,proof:r.v7?.verification,detail:r.verificationNote,err:r.error||r.code,items:r.results?.slice(0,4).map(e=>[e.name,e.value,e.controlType,e.selected,e.expandCollapseState])}).slice(0,580),readings.at(-1));
  if(res.isError||r.error||r.ok===false)throw Error(op+' '+str.slice(0,320));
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
  await call(run==='click'?'click':'invoke',{elementId:item.id,...(run==='click'?{}:{action:'default',fallbackClick:false})});
  await delay(300);
  const open=readings.at(-1)?.endsWith(':1');
  console.log('EXPANDED',open,readings.at(-1));
  if(open) {
    const ctl=await find('Practice topic');
    assert(ctl);await call('invoke',{elementId:ctl.id,action:'collapse',fallbackClick:false});
  }
  await call('keypress',{keys:['tab']})
 }
 await delay(400);
 await find('Practice topic');
 console.log('FINAL',run,readings.at(-1));
 assert(readings.at(-1)?.endsWith(':1:0') && readings.some(s=>s.includes(':change:1:')),'Selection did not commit')
} finally {
 console.log('EVENTS',JSON.stringify(readings.filter(r=>!r.includes(':sample:')).slice(-16)),readings.at(-1));
 client.close();proc.kill();server.closeAllConnections();server.close();
}