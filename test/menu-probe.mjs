import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {McpTestClient} from './mcp-test-client.mjs';
const fixture=spawn('powershell.exe',['-NoProfile','-Sta','-File','test/menu-probe.ps1'],{stdio:['ignore','pipe','inherit']});
let out='';fixture.stdout.on('data',b=>out+=b);
const client=new McpTestClient(process.execPath,['mcp/server.mjs'],{env:{...process.env,WCU_WORK_MODE:'current',WCU_INDICATOR:'0'}});
try{
 await client.init();
 for(let n=0;n<200&&!out.includes('READY ');n++){assert.equal(fixture.exitCode,null);await delay(50)}
 const hwnd=Number(out.match(/READY (\d+)/)?.[1]);assert(hwnd,out);
 async function send(action,args) {
   const r=await client.call('windows_computer_use_'+action,{nativeWindowHandle:hwnd,...args});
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
   const r=await invoke('Safe receipt');assert.match(r.denied||'',/BLAST_RADIUS_DELETE_BURST/);
   assert.equal((out.match(/EVENT expanded/g)||[]).length,2,out);
   assert.equal((out.match(/EVENT collapsed/g)||[]).length,2,out);
   for(const name of ['Delete test one','Remove test two','Uninstall test three'])assert(out.includes('EVENT '+name),out);
 }
 assert(!/EVENT unintended|EVENT Safe receipt/.test(out));
 console.log('MENU PASSED');
}finally{console.log('WPF EVENTS',JSON.stringify(out));client.close();fixture.kill()}
