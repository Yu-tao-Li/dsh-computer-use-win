import { copyExtensionFixture } from './copy-extension-fixture.mjs';
import assert from 'node:assert/strict';import {cp,mkdir,mkdtemp,symlink,writeFile} from 'node:fs/promises';import os from 'node:os';import path from 'node:path';import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {McpTestClient} from './mcp-test-client.mjs';
const root=await mkdtemp(path.join(os.tmpdir(),'wcu-protocol-')),link=path.join(root,'linked-package');
await symlink(path.resolve(import.meta.dirname,'..'),link,'junction');
const env={...process.env,NODE_ENV:'test',WCU_TEST_NO_TAKEOVER:'1',WCU_ALLOW_LAUNCH_ARGUMENTS:'1'};
const client=new McpTestClient(process.execPath,[path.join(link,'mcp/server.mjs')],{env});
const text=r=>r.content.map(x=>x.text??'').join('\n');
try{
 await client.init();await client.request('ping');
 const schemas=(await client.request('tools/list')).tools;
 const supported=new Set(['type','properties','additionalProperties','required','items','minItems','maxItems','enum','minLength','maxLength','pattern','minimum','maximum','description','default','title']);
 const visit=schema=>{for(const key of Object.keys(schema))assert(supported.has(key),'Unsupported schema keyword '+key);for(const child of Object.values(schema.properties??{}))visit(child);if(schema.items)visit(schema.items);};
 for(const tool of schemas)visit(tool.inputSchema);
 for(const region of [{x:0,y:0,width:1,height:1},[0,0,1],[0,0,600,400],[0,0,1,'1']]){
  const result=await client.call('windows_computer_use_ocr',{region});
  assert.equal(result.isError,true);
  assert.match(text(result),/INVALID_ARGUMENTS: arguments\.region.*normalized \[left,top,right,bottom\].*0 to 1/);
 }
 const keySchema=schemas.find(tool=>tool.name==='windows_computer_use_keypress').inputSchema;
 assert.equal(keySchema.properties.thenKeys.maxItems,40);
 assert.equal(keySchema.properties.intervalMs.default,60);
 for(const args of [
  {keys:['alt','h'],thenKeys:[]},
  {keys:['alt','h'],thenKeys:[['ctrl','a','b']]},
  {keys:['alt','h'],thenKeys:[['o']],dispatch:'background'},
  {keys:['alt','h'],thenKeys:[['o']],holdMs:100,browserTab:'t1a'},
  {keys:['alt','h'],thenKeys:[['o']],intervalMs:'60'},
  {keys:['a'],thenKeys:Array.from({length:21},()=>['b']),intervalMs:500},
  {keys:['a'],thenKeys:[['win','r']]},
  {keys:['a'],thenKeys:[['meta','k']]},
 ]){
  const result=await client.call('windows_computer_use_keypress',args);assert.equal(result.isError,true);assert.match(text(result),/INVALID_ARGUMENTS/);
 }
 // plan and task: display-only arguments for the chat's task list. Every tool
 // but health and tools takes them; they are checked, then dropped before the action.
 for(const tool of schemas){const props=tool.inputSchema.properties??{},expected=!['windows_computer_use_health','windows_computer_use_tools'].includes(tool.name);assert.equal(Object.hasOwn(props,'plan'),expected,tool.name);assert.equal(Object.hasOwn(props,'task'),expected,tool.name);}
 for(const [args,pattern] of [[{milliseconds:1,task:0},/task must be >= 1/],[{milliseconds:1,plan:'x'},/plan must be an array/],[{milliseconds:1,plan:['x'.repeat(81)]},/at most 80/],[{milliseconds:1,plan:Array(9).fill('x')},/too many items/]]){
  const bad=await client.call('windows_computer_use_wait',args);assert.equal(bad.isError,true);assert.match(text(bad),pattern);
 }
 {const planned=await client.call('windows_computer_use_wait',{milliseconds:1,plan:['打开 Edge','搜索'],task:2});assert.notEqual(planned.isError,true,text(planned));}
 for(const [args,pattern]of [[{target:''},/at least/],[{target:'x'.repeat(40000)},/at most/],[{target:'fixture.exe',arguments:'x'.repeat(40000)},/at most/]]){
  const result=await client.call('windows_computer_use_launch_app',args);assert.equal(result.isError,true);assert.match(text(result),pattern);
 }
}finally{client.close();}
// With the task list grouping calls by itself, the tools take neither argument.
const grouped=new McpTestClient(process.execPath,[path.join(link,'mcp/server.mjs')],{env:{...env,WCU_SETTINGS_JSON:JSON.stringify({taskListMode:'auto'})}});
try{
 const init=await grouped.init();
 for(const tool of (await grouped.request('tools/list')).tools)assert.ok(!Object.hasOwn(tool.inputSchema.properties??{},'plan')&&!Object.hasOwn(tool.inputSchema.properties??{},'task'),tool.name);
 assert.doesNotMatch(JSON.stringify(init??{}),/display-only arguments/);
}finally{grouped.close();}
const broken=path.join(root,'broken');await cp(new URL('../mcp',import.meta.url),path.join(broken,'mcp'),{recursive:true});await mkdir(path.join(broken,'scripts'));
await copyExtensionFixture(broken);
await writeFile(path.join(broken,'scripts/windows-uia.ps1'),`param([switch]$Persistent)\n[Console]::WriteLine((@{type='ready';protocol=1;pid=$PID}|ConvertTo-Json -Compress));while($null -ne [Console]::ReadLine()){[Console]::WriteLine('not a JSON response')}`);
const bad=new McpTestClient(process.execPath,[path.join(broken,'mcp/server.mjs')],{env});
try{await bad.init();const start=Date.now(),result=await bad.call('windows_computer_use_wait',{milliseconds:1});assert.match(text(result),/WCU_BACKEND_PROTOCOL_ERROR/);assert(Date.now()-start<5000,'Bad response must fail promptly');}finally{bad.close();}
const ps=spawn(process.env.WINDOWS_CU_POWERSHELL??'powershell.exe',['-NoProfile','-STA','-File',path.resolve(import.meta.dirname,'../scripts/windows-uia.ps1'),'-Persistent'],{env,windowsHide:true,stdio:['pipe','pipe','pipe']});
try{
 // The ready record or the error reply can span multiple stdout chunks.
 const reply=await new Promise((resolve,reject)=>{
   const lines=createInterface({input:ps.stdout,crlfDelay:Infinity});
   const timer=setTimeout(()=>finish(Error('Bad request was silently dropped')),10000);
   function finish(error,packet) {
     clearTimeout(timer);
     lines.close();
     if(error)reject(error);else resolve(packet);
   }
   ps.once('error',finish);
   lines.on('line',line=>{
     if(!line.startsWith('{'))return;
     try {
       const packet=JSON.parse(line);
       if(packet.type!=='ready')finish(null,packet);
     } catch(error) {finish(error);}
   });
   ps.stdin.write('not JSON\n');
 });
 assert.equal(reply.ok,false);assert.match(reply.error,/INVALID_JSON|PROTOCOL|JSON/);
}finally{ps.stdin.end();if(ps.exitCode===null)ps.kill();}
console.log(JSON.stringify({passed:true,junctionStartup:true,schemaKeywordsCovered:true,stringBoundsEnforced:true,badResponseFailsFast:true,badRequestReplies:true}));
