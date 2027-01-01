import {mountNativeTools,executeNative} from './host-native-tools.mjs';
import {hostTools} from '../mcp/host-compat.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { cp, mkdtemp, mkdir, rm, symlink, writeFile, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
const modules = process.argv[2];
if (!modules) throw new Error('Pass the installed DSH node_modules directory');
const require = createRequire(path.join(modules, '../package.json'));
const load = name => import(pathToFileURL(require.resolve(name)).href);
const [{Context,resolveConfig},{ToolRuntime},{SettingsForms},{updateVolatile}] = await Promise.all([
  load('@deepseek-ai/cordis'),load('@deepseek-ai/dsh-tools'),load('@deepseek-ai/dsh-settings'),load('@deepseek-ai/cosmokit')
]);
const root=await mkdtemp(path.join(os.tmpdir(),'wcu-host-settings-'));
process.env.WCU_TEST_CASE_DIR=path.join(root,'cases');
const packageRoot=path.join(root,'plugin'), peerRoot=path.join(packageRoot,'node_modules/@deepseek-ai');
await mkdir(peerRoot,{recursive:true});
for(const entry of ['mcp','scripts','extension','extension-host','package.json'])await cp(new URL('../'+entry,import.meta.url),path.join(packageRoot,entry),{recursive:true});
for(const name of ['schemastery','cosmokit','dsh-mcp-client'])await symlink(path.dirname(require.resolve('@deepseek-ai/'+name+'/package.json')),path.join(peerRoot,name),'junction');
process.env.DSH_HOME=root;
process.env.WCU_DATA_DIR=path.join(root,'data');
const adapter=await import(pathToFileURL(path.join(packageRoot,'mcp/dsh-plugin.mjs')).href);
const previousTemp=process.env.TEMP, previousTmp=process.env.TMP;process.env.TEMP=root;process.env.TMP=root;
let raw={mode:'lite',indicatorEnabled:false,chatDefault:'on',chatDefaultSince:0,showChatControls:false,chatDefaultMigrated:true,browserExtension:false},entry,localeEntry;
// DSH's own locale plugin is listed beside this one for the #74 language check.
const listedLocale=()=>localeEntry?[{entry:localeEntry,inherited:{},override:localeEntry.options.config}]:[];
const editor={documentPath:path.join(root,'profile-patch.json'),entries:()=>entry?[entry]:[],configuration:()=>[...(entry?[{entry,inherited:{},override:raw}]:[]),...listedLocale()],edit:async(target,change)=>{
  const next=change(raw,{});resolveConfig({Config:adapter.Config},next);const parsed=adapter.Config(next);
  // Validate before persisting, as ConfigEditor does before profile reconciliation.
  for(const key of Object.keys(parsed))if(typeof parsed[key]?.get==='function')updateVolatile((target.fiber.effectiveConfig??target.fiber.config)[key],parsed[key]);
  raw=next;target.options.config=raw;
  await writeFile(editor.documentPath,JSON.stringify(raw,null,2));
}};
const ctx=new Context();
const routes=new Map();
ctx.provide('webServer',{register(route){routes.set(route.path,route.handler);return ()=>routes.delete(route.path);}});
ctx.provide('systemPrompt',{tools(){return ()=>{}},section(){return ()=>{}},getSectionOrder(){return 0}});
ctx.provide('profileContext',{home:root,dir:root,name:'isolated-wcu-test'});
ctx.provide('configEditor',editor);ctx.provide('loader',{await:async()=>{}});
const tools=new ToolRuntime(ctx),settings=new SettingsForms(ctx);
await mountNativeTools(ctx,tools,load);
// The Loader keeps what ctx.plugin() returns on its entry: cordis-plugin-loader
// 1.1 (DSH 0.2.2) keeps that wrapper of the plugin's fiber, 1.0 kept the fiber (#72).
let loaderVersion='1.0.0';try{loaderVersion=require('@deepseek-ai/cordis-plugin-loader/package.json').version;}catch{}
const [loaderMajor,loaderMinor]=loaderVersion.split('.').map(Number),keepsWrapper=loaderMajor>1||loaderMajor===1&&loaderMinor>=1;
const logged=[];try{ctx.logger.exporter({colors:0,export:message=>logged.push(String(message.content??(message.args??[]).map(String).join(' ')))});}catch{}
import {execFileSync} from 'node:child_process';
import {setTimeout as pause} from 'node:timers/promises';
assert.equal(process.env.RUNNER_OS,'Windows');
const off=process.env.BUILD==='disabled';
const now=Date.now();
const scopes=[];
const ordered=[];
const seen=new Set();
const healthName='mcp__wincu__windows_computer_use_health';
let retired=0;
const info=()=>{
  const ps=`$ErrorActionPreference='Stop'
$roots=@(Get-CimInstance Win32_Process -Filter "ParentProcessId = ${process.pid}" | Where-Object { $_.ProcessId -ne $PID -and $_.Name -eq 'node.exe' -and $_.CommandLine -like '*server.mjs*' })
$ids=@($roots | ForEach-Object { $_.ProcessId })
$kids=@($roots | ForEach-Object {Get-CimInstance Win32_Process -Filter "ParentProcessId = $($_.ProcessId)"})
$mem=@($roots | ForEach-Object {Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue})
$childMem=@($kids | ForEach-Object {Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue})
@{ids=$ids;helperPrivateMiB=[math]::Round(($childMem | Measure-Object PrivateMemorySize64 -Sum).Sum/1MB,2);count=$ids.Count; children=$kids.Count;assistants=@($kids | Where-Object {$_.CommandLine -like '*windows-takeover.ps1*'}).Count; desktop=@($kids | Where-Object {$_.CommandLine -like '*windows-uia.ps1*'}).Count; privateMiB=[math]::Round(($mem | Measure-Object PrivateMemorySize64 -Sum).Sum/1MB,2); workingMiB=[math]::Round(($mem | Measure-Object WorkingSet64 -Sum).Sum/1MB,2)} | ConvertTo-Json -Compress`;
  return JSON.parse(execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',ps],{encoding:'utf8',windowsHide:true,timeout:30000}));
};
function measure(event) {
 const {ids,...stats}=info();
 for(const n of ids)seen.add(n);
 console.log('SAMPLE',JSON.stringify({event,ms:Date.now()-now,scopes:scopes.length,retired,unique:seen.size,...stats,hostRssMiB:Math.round(process.memoryUsage().rss/1048576)}));
 assert.ok(stats.count<= (off?0:1),'unexpected extra server');
 return stats;
}
try {
 if (!off){
const fiber=ctx.plugin(adapter,raw);entry={id:1,options:{id:'mcp-dsh-computer-use-win',name:'dsh-computer-use-win/mcp/dsh-plugin.mjs',config:raw},fiber:keepsWrapper?fiber:fiber.ctx.fiber};
const until=async test=>{const deadline=Date.now()+30000;while(!await test()){if(Date.now()>deadline)throw Error('Host integration condition timed out; fixture='+root);await new Promise(r=>setTimeout(r,40))}};
  await fiber;
  await until(()=>hostTools(tools).length===26);
  const fn=routes.get('/dsh-computer-use-win/api/npm-update');
  assert.equal(typeof fn,'function');
  const response={};
  await fn({method:'GET',url:'http://[',headers:{'x-wcu-request':'1'}},{writeHead(code){response.code=code},end(body){response.body=JSON.parse(body)}});
  assert.equal(response.code,500);assert.equal(response.body.error,'WCU_HOST_REQUEST_FAILED');
  console.log('RECOVERABLE_ROUTE',response.code,response.body.error);
 }
 const {createScope}=await load('@deepseek-ai/dsh-scope');
 measure('start');
 for(let n=1;n<=20;n++){
   const agent={id:'isolated-'+n,session:{id:'fixture-session-'+n}};
   const scope=createScope(ctx,agent);scopes.push({agent,scope});
   assert.equal(hostTools(tools,agent).filter(x=>x.name.startsWith('mcp__wincu__')).length,off?0:26);
   if([1,5,20].includes(n))measure('open');
 }
 const invoke=async({agent},stage)=>{
   const at=performance.now();
   const resp=await executeNative(tools,stage+agent.id,healthName,{},agent);
   assert.ok(resp&&!resp.isError,'registered health must succeed');
   return Math.round(performance.now()-at);
 };
 if(!off){
   let i=0;
   for(const scope of scopes){
     ordered.push(await invoke(scope,'first-'));i++;
     if([1,5,20].includes(i)) { const stats=measure('tools-'+i);assert.equal(stats.count,1); }
   }
   console.log('TOOL_TIMES',JSON.stringify(ordered));
   assert.equal(seen.size,1,'all sessions share a live server');
 }
 while(scopes.length>1){await scopes.pop().scope.dispose();retired++;}
 measure('close19');
 const atIdle=Date.now();
 const dirs=(await readdir(root)).filter(s=>s.startsWith('dsh-wcu-control-'+process.pid+'-'));
 assert.equal(dirs.length,1);
 const statusFile=path.join(root,dirs[0],'state.json');
 let ack=false,tidy=false;
 for(const t of [65,195,575,620,900,950]){
   await pause(Math.max(0,t*1000-(Date.now()-atIdle)));const stats=measure('idle'+t);
   let state={};
   try{state=JSON.parse(await readFile(statusFile,'utf8'))}catch{}
   ack=ack || (!!state.hibernateAckAt && !!state.lastHibernatedAt);
   if(t===620)tidy=stats.desktop===0;
   console.log('IDLE_CHECK',JSON.stringify({t,ack,desktop:stats.desktop,registered:hostTools(tools,scopes[0].agent).filter(x=>x.name.startsWith('mcp__wincu__')).length}));
   console.log('IDLE_STATE',JSON.stringify({hasAck:!!state.hibernateAckAt,hasLast:!!state.lastHibernatedAt,active:!!state.active,recording:!!state.recordingActive,downloads:!!state.downloadsActive}));
   assert.equal(hostTools(tools,scopes[0].agent).filter(x=>x.name.startsWith('mcp__wincu__')).length,off?0:26);
 }
 if(!off){
   console.log('WAKE_MS',await invoke(scopes[0],'wake-'));assert.equal(measure('wake').count,1);
   assert.equal(seen.size,1,'The same native bridge remained available');
   assert.equal(tidy,true,'Idle UIA worker did not retire on its 10 minute budget');
   assert.equal(ack,true,'No soft hibernation acknowledgement after 15 minutes');
 }
}finally{
 while(scopes.length){await scopes.pop().scope.dispose();retired++;}
 await ctx.fiber.dispose();
}
for(let i=0;i<8&&info().count;i++)await pause(300);
assert.equal(measure('closed').count,0,'MCP process must leave after disposal');
assert.equal(ordered.length,off?0:20);
assert.equal(retired,20);
console.log('DONE',JSON.stringify({sessions:20,health:ordered.length,activeSeconds:Math.round((Date.now()-now)/1000)}));
