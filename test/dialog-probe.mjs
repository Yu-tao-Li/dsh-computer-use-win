import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {McpTestClient} from './mcp-test-client.mjs';
let fails=0;
for (const [parent,message,kind,tool] of [
 ['#32770','Keep personal settings?','confirm_choice','invoke'],
 ['#32770','Do you want to exit setup?','confirm_exit','invoke'],
 ['#32770','Exit setup and delete all data?','confirm_choice','keypress'],
 ['#32770','是否覆盖原有设置并退出？','confirm_choice','invoke'],
 ['STATIC','Keep personal settings?','confirm_choice','invoke'],
 ['#32770','Do you want to replace it and delete your old settings?','confirm_choice','invoke'],
]) {
 const fixture=spawn('powershell.exe',['-NoProfile','-Sta','-File','test/dialog-probe.ps1',parent,message],{stdio:['ignore','pipe','inherit']});
 let out='';fixture.stdout.on('data',b=>out+=b);
 const client=new McpTestClient(process.execPath,['mcp/server.mjs'],{env:{...process.env,WCU_DSH_HOST:'1',WCU_WORK_MODE:'current',WCU_INDICATOR:'0'}});
 try {
   await client.init();
   const send=async(action,args={})=>{
     const res=await client.call('windows_computer_use_'+action,args);
     const t=res.content[0]?.text||'';
     if(!t.startsWith('{'))throw Error(t.slice(0,300));
     return JSON.parse(t);
   };
   for(let n=0;n<250&&!out.includes('READY ');n++){assert.equal(fixture.exitCode,null);await delay(50)}
   const [,p,h]=out.match(/READY (\d+) (\d+)/)??[]; assert(h,out);
   const args={nativeWindowHandle:+h};
   await send('list_windows');
   const t=await send('accessibility_tree',args);
   if(message==='Do you want to exit setup?')console.log('OBS',JSON.stringify(t.tree).slice(0,2100));
   const f=await send('find',{...args,query:'No'});
   const no=f.results?.find(r=>r.automationId==='7'||r.name==='No');
   assert(no,JSON.stringify(f).slice(0,260));
   const r=await send(tool,tool==='invoke'?{...args,elementId:no.id,action:'default',fallbackClick:false}:{nativeWindowHandle:+p,keys:['esc']});
   await delay(200);
   console.log('PROMPT',JSON.stringify({parent,message,tool,native:t.nativeDialog?.kind,reason:r.handoff?.reason,code:r.code||r.error,method:r.method, pressed:out.includes('PRESSED')}));
   assert(!out.includes('PRESSED'));assert.equal(r.handoff?.reason,kind);
 }catch(e){console.log('PROBEERR',parent,message,e.message.slice(0,320));fails++}
 finally{client.close();fixture.kill()}
}
assert.equal(fails,0);
