// Real host tools, approval gate, MCP bridge and SDK; only the native worker is
// a no-input fixture. Never launches a user program or edits a user profile.
import {mountNativeTools,executeNative} from './host-native-tools.mjs';
import {hostTools} from '../mcp/host-compat.mjs';
import assert from 'node:assert/strict';import {createRequire} from 'node:module';
import {cp,mkdir,mkdtemp,symlink,writeFile,readFile,realpath,rm} from 'node:fs/promises';
import {createBuildTrust} from '../mcp/build-trust.mjs';
import os from 'node:os';import path from 'node:path';import {pathToFileURL} from 'node:url';
const modules=process.argv[2];if(!modules)throw Error('Pass host node_modules');
const require=createRequire(path.resolve(modules,'../package.json'));
const load=name=>import(pathToFileURL(require.resolve(name)));
const [{Context},{ToolRuntime}]=await Promise.all([load('@deepseek-ai/cordis'),load('@deepseek-ai/dsh-tools')]);
const root=await mkdtemp(path.join(os.tmpdir(),'wcu-host-policy-')),pluginRoot=path.join(root,'plugin');
for(const entry of ['mcp','scripts','extension','extension-host','package.json'])await cp(new URL('../'+entry,import.meta.url),path.join(pluginRoot,entry),{recursive:true});
const peers=path.join(pluginRoot,'node_modules/@deepseek-ai');await mkdir(peers,{recursive:true});
for(const name of ['schemastery','cosmokit','dsh-mcp-client'])await symlink(path.dirname(require.resolve('@deepseek-ai/'+name+'/package.json')),path.join(peers,name),'junction');
const adapterFile=path.join(pluginRoot,'mcp/dsh-plugin.mjs');
await writeFile(adapterFile,(await readFile(adapterFile,'utf8')).replace('installHostPolicy(ctx, runtime);','globalThis.wcuRuntime=runtime;globalThis.wcuPolicyFixture=installHostPolicy(ctx, runtime);'));
const uploadFixture=path.join(root,'upload.txt');await writeFile(uploadFixture,'fixture');
const marker=path.join(root,'dispatch.json');
await writeFile(path.join(pluginRoot,'scripts/windows-uia.ps1'),`param([switch]$Persistent)
[Console]::WriteLine((@{type='ready';protocol=1;pid=$PID}|ConvertTo-Json -Compress));while($null -ne ($line=[Console]::ReadLine())){
 $r=$line|ConvertFrom-Json
 if($r.action -ne 'list_windows'){[IO.File]::WriteAllText('${marker.replaceAll("'","''")}',$line)}
 $reply=@{id=$r.id;ok=$true;action=$r.action;approved=$r.args._wcuLaunchApproved}
 if($r.action -eq 'list_windows'){
   $reply.windows=@()
   if($env:WCU_BACKGROUND_DESKTOP -ne '1'){$reply.windows=@(
     @{nativeWindowHandle=101;processId=201;processName='Demo.exe';className='Form';name='Filter'}
     @{nativeWindowHandle=102;processId=202;processName='pwsh.exe';className='ConsoleWindowClass';name='Terminal'}
     @{nativeWindowHandle=103;processId=203;processName='Demo.exe';className='Form';name='Admin';elevated=$true}
     @{nativeWindowHandle=104;processId=204;processName='Demo.exe';className='Form';name='First'}
     @{nativeWindowHandle=104;processId=205;processName='pwsh.exe';className='Other';name='Other'}
   )}
 }
 if($r.action -eq 'find'){$reply.results=@(@{id='uia:rt:edit';name='Field 1';controlType='Edit'})}
 [Console]::WriteLine(($reply|ConvertTo-Json -Compress -Depth 6))
}`);
const oldEnv={NODE_ENV:process.env.NODE_ENV,WCU_TEST_NO_TAKEOVER:process.env.WCU_TEST_NO_TAKEOVER};process.env.NODE_ENV='test';process.env.WCU_TEST_NO_TAKEOVER='1';
const ctx=new Context();
ctx.provide('systemPrompt',{tools(){return ()=>{}},section(){return ()=>{}},getSectionOrder(){return 0}});
ctx.provide('profileContext',{home:root,dir:root,name:'isolated-policy'});
const tools=new ToolRuntime(ctx);
const webServer={port:undefined};ctx.provide('webServer',webServer);
let choice='rejected';const asks=[];
// DSH's permission state: dsh-user-approval's effectivePolicy and
// dsh-sandbox-policy's resolve, with the same signatures in all four hosts.
let approvalPolicy='ask',sandboxMode='workspace-write';
ctx.provide('approval',{request:async req=>{asks.push({name:req.toolName,reason:req.displayReason});return choice},effectivePolicy:()=>approvalPolicy});
ctx.provide('sandboxPolicy',{resolve:()=>({mode:sandboxMode,workspaceRoot:root})});
await mountNativeTools(ctx,tools,load);
const agent={ctx};
const execute=async(args,action='launch_app')=>{
 const name='mcp__wincu__windows_computer_use_'+action,id='policy-'+Date.now();
 return executeNative(tools,id,name,args,agent);
};
const text=result=>JSON.stringify(result);
try{
 const adapter=await import(pathToFileURL(path.join(pluginRoot,'mcp/dsh-plugin.mjs')));await ctx.plugin(adapter,{toolPreset:'full',indicatorEnabled:false,progressOverlayEnabled:false});
 const deadline=Date.now()+30000;while(hostTools(tools).length!==26){if(Date.now()>deadline)throw Error('Bridge did not register');await new Promise(r=>setTimeout(r,50));}
 const pendingPort=await execute({elementId:'new-tab',value:'http://127.0.0.1:9876/'},'set_value');assert.match(text(pendingPort),/POLICY_UNAVAILABLE/);
 webServer.port=9876;await new Promise(r=>setTimeout(r,350));
 const hostAddress=await execute({elementId:'new-tab',value:'http://127.0.0.1:9876/'},'set_value');assert.match(text(hostAddress),/POLICY_DENIED/);await assert.rejects(readFile(marker),{code:'ENOENT'});
 const args={target:'fixture.exe',arguments:'approved argument'};
 const rejected=await execute(args);assert.match(text(rejected),/user rejected/);assert.equal(asks.length,1);
 await assert.rejects(readFile(marker),{code:'ENOENT'});
 choice='cancelled';const cancelled=await execute(args);assert.match(text(cancelled),/cancelled/);await assert.rejects(readFile(marker),{code:'ENOENT'});
 choice='allowed-once';const allowed=await execute(args);assert.notEqual(allowed.isError,true,text(allowed));
 const sent=JSON.parse(await readFile(marker,'utf8'));assert.equal(sent.args._wcuLaunchApproved,true);assert.equal(sent.args._wcuApproval,undefined,'No grant passed to native worker');
 const forged=await execute({...args,_wcuApproval:'caller supplied'});assert.match(text(forged),/credentials cannot be supplied/);assert.equal(asks.length,3);
 let denyLater=true;const undoLater=ctx.on('tools/pre-execute',(exec,next)=>denyLater?{kind:'deny',reason:'later host rule denied'}:next(),{global:true});
 const deniedLater=await execute(args);assert.match(text(deniedLater),/later host rule denied/);assert.equal(asks.length,3);denyLater=false;
 // Full access (policy never + danger-full-access): DSH would reject any ask,
 // so none is made; the grant still reaches MCP bound to these arguments.
 agent.session={id:'policy-fixture-session'};approvalPolicy='never';sandboxMode='danger-full-access';
 const fullArgs={target:'fixture.exe',arguments:'full access argument'};
 const full=await execute(fullArgs);assert.notEqual(full.isError,true,text(full));assert.equal(asks.length,3,'No approval request under full access');
 const fullSent=JSON.parse(await readFile(marker,'utf8'));assert.equal(fullSent.args._wcuLaunchApproved,true);assert.equal(fullSent.args.arguments,'full access argument');
 // A native picker stub supplies the directory. Real DSH + MCP, no executable worker.
 if(process.platform==='win32'){
   const build=await mkdtemp(path.join(await realpath(process.env.USERPROFILE),'wcu-host-build-'));
   const target=path.join(build,'Fixture.exe');
   try{
     await writeFile(target,Buffer.alloc(128));
     const denied=await execute({target});
     assert.match(text(denied),/WCU_APPROVAL_REQUIRED.*never.*(Trusted build folders|可信构建目录)/);
     assert.equal(await readFile(marker,'utf8'),JSON.stringify(fullSent));
     const trust=createBuildTrust({available:()=>true,english:()=>true,pick:async()=>build});
     globalThis.wcuRuntime.buildTrust=trust;
     await trust.handle({method:'POST',headers:{'x-wcu-request':'1','x-wcu-build':'pick'}},{writeHead:n=>assert.equal(n,200),end(){}});
     for(const extra of [{workingDirectory:build},{arguments:'--test'}]){
       const invalid=await execute({target,...extra});
       assert.match(text(invalid),/WCU_APPROVAL_REQUIRED.*never.*arguments.*workingDirectory/);
       assert.doesNotMatch(text(invalid),/the user rejected tool/);
       assert.equal(await readFile(marker,'utf8'),JSON.stringify(fullSent));
     }
     const permitted=await execute({target});
     assert.notEqual(permitted.isError,true,text(permitted));
     const sent=JSON.parse(await readFile(marker,'utf8'));
     assert.equal(sent.args._wcuLaunchApproved,true);
     assert.equal(sent.args._wcuBuildGrant?.root,build);
     assert.equal(sent.args.target,target);
     assert.equal(asks.length,3);
     denyLater=true;
     assert.match(text(await execute({target})),/later host rule denied/);
     denyLater=false;
   }finally{delete globalThis.wcuRuntime.buildTrust;delete globalThis.wcuRuntime;await rm(build,{recursive:true,force:true});}
 }
 // Policy never with a restricted sandbox still asks; DSH then rejects it.
 sandboxMode='workspace-write';choice='rejected';
 const restricted=await execute(fullArgs);assert.match(text(restricted),/user rejected/);assert.equal(asks.length,4);
 // A cold list_windows -> batch must distinguish form navigation from terminal editing.
 // The unmet expectation and inert worker independently prevent any real input.
 agent.phase={kind:'running',turn:1};
 const edit={controlType:'Edit',name:'Field 1',exact:true};
 const navigate=(hwnd,key='Tab',withFocus=false,options={fallbackType:false})=>execute({nativeWindowHandle:hwnd,plan:['List windows','Check field','Test navigation'],task:2,steps:[
   {action:'expect',target:edit,arguments:{count:0}},
   ...(withFocus ? [{action:'focus',target:edit,arguments:{}}] : []),
   {action:'set_value',target:edit,arguments:{value:'filter',...options}},
   {action:'keypress',arguments:{keys:[key],dispatch:'foreground'}},
 ],finalObservation:'none'},'batch');
 const list=async()=>{
   const listed=JSON.parse((await execute({maxWindows:20},'list_windows')).content[0].text);
   assert.deepEqual(listed.windows.map(w=>w.nativeWindowHandle),[101,102,103,104,104]);
 };
 for(const [key,withFocus] of [['Tab',false],['Home',false],['Tab',true]]){
   await list();
   const stopped=await navigate(101,key,withFocus);
   assert.doesNotMatch(text(stopped),/user rejected/);
   const status=JSON.parse(stopped.error?.message ?? stopped.content[0].text.replace(/^Error: /,''));
   assert.equal(status.stopReason,'expectation');
   assert.equal(status.completed,0);
   assert.equal(asks.length,4);
 }
 for (const options of [{},{fallbackType:true},{fallbackType:false,format:'html'}]){
   await list();
   const n=asks.length;
   assert.match(text(await navigate(101,'Tab',false,options)),/user rejected/);
   assert.equal(asks.length,n+1);
 }
 const mustAsk=async hwnd=>{
   const n=asks.length;
   assert.match(text(await navigate(hwnd)),/user rejected/);
   assert.equal(asks.length,n+1);
 };
 for(const hwnd of [102,103,104,999]){await list();await mustAsk(hwnd);}
 await list();agent.phase.turn++;await mustAsk(101);
 const previousAsks=asks.length;
 delete agent.phase;
 approvalPolicy='ask';delete agent.session;
 globalThis.wcuPolicyFixture.disposePreExecute();const dispatchedBefore=await readFile(marker,'utf8');
 for(const [action,input]of [['launch_app',args],['set_value',{elementId:'new-tab',value:pathToFileURL(uploadFixture).href}],['set_value',{elementId:'tfixture:1',value:uploadFixture}],['set_value',{elementId:'bfixture:connect',value:'connect'}]]){
  const result=await execute(input,action);assert.match(text(result),/APPROVAL_REQUIRED/);assert.equal(await readFile(marker,'utf8'),dispatchedBefore);
 }undoLater();assert.equal(asks.length,previousAsks);
 // Bug #3 regression: in (F, T) lazy mode, host policy allows tools({ operation: 'enable', names: ['*'] })
 // while still denying explicit desktop-only tools and denying ['*'] in (F, F).
 const lazyCtx=new Context();
 lazyCtx.provide('systemPrompt',{tools(){return ()=>{}},section(){return ()=>{}},getSectionOrder(){return 0}});
 lazyCtx.provide('profileContext',{home:root,dir:root,name:'isolated-lazy-policy'});
 const lazyTools=new ToolRuntime(lazyCtx);
 lazyCtx.provide('webServer',{port:9876});
 lazyCtx.provide('approval',{request:async ()=>'rejected',effectivePolicy:()=>'ask'});
 lazyCtx.provide('sandboxPolicy',{resolve:()=>({mode:'workspace-write',workspaceRoot:root})});
 await mountNativeTools(lazyCtx,lazyTools,load);
 try{
  // Per-conversation choices apply only with the chat switch on in settings.
  await lazyCtx.plugin(adapter,{toolPreset:'lazy',showChatControls:true,indicatorEnabled:false,progressOverlayEnabled:false});
  const lazyDeadline=Date.now()+30000;while(hostTools(lazyTools).length!==1){if(Date.now()>lazyDeadline)throw Error('Lazy bridge did not register');await new Promise(r=>setTimeout(r,50));}
  const execLazy=async(sessionAgent,action,input)=>{
   const name='mcp__wincu__windows_computer_use_'+action,id='lazy-pol-'+Math.random().toString(36).slice(2,8);
   return executeNative(lazyTools,id,name,input,sessionAgent);
  };
  const ffAgent={id:'hp-ff',ctx:lazyCtx,session:{id:'hp-ff',events:[{type:'command/run',data:{commandId:'hp-ff-1',name:'wincu',args:' off'}}]}};
  const ffWildcard=await execLazy(ffAgent,'tools',{operation:'enable',names:['*']});
  assert.equal(ffWildcard.isError,true);assert.match(text(ffWildcard),/WCU_DISABLED_IN_SESSION/);
  const ftAgent={id:'hp-ft',ctx:lazyCtx,session:{id:'hp-ft',events:[{type:'command/run',data:{commandId:'hp-ft-1',name:'wincu',args:' desktop off'}}]}};
  const ftDesktop=await execLazy(ftAgent,'tools',{operation:'enable',names:['launch_app']});
  assert.equal(ftDesktop.isError,true);assert.match(text(ftDesktop),/WCU_DISABLED_IN_SESSION/);
  const ftWildcard=await execLazy(ftAgent,'tools',{operation:'enable',names:['*']});
  assert.notEqual(ftWildcard.isError,true,text(ftWildcard));
  const ftEnabled=JSON.parse(ftWildcard.content[0].text).enabled;
  assert.equal(ftEnabled.length,23);
  assert.equal(ftEnabled.some(n=>n.endsWith('_launch_app')||n.endsWith('_ocr')||n.endsWith('_move_window')),false);
 }finally{await lazyCtx.fiber.dispose();}
 // DSH 0.3 code mode exposes only run_code at the root. Restrictions must
 // still mask program bindings, including tools that register after the agent.
 if(typeof tools.setRoot==='function'){
  const {PtcToolRegistry}=await load('@deepseek-ai/dsh-tool-registry-ptc');
  const {createScope}=await load('@deepseek-ai/dsh-scope');
  const codeCtx=new Context();
  codeCtx.provide('systemPrompt',{tools(){return ()=>{}},section(){return ()=>{}},getSectionOrder(){return 0}});
  codeCtx.provide('profileContext',{home:root,dir:root,name:'isolated-code-policy'});
  const codeTools=new ToolRuntime(codeCtx),registry=new PtcToolRegistry(codeCtx,{name:'run_code'});
  codeTools.setRoot(registry);
  const sessions=[' off',' desktop off',' on'].map((args,i)=>{
   const id='code-'+i,agent={id,session:{id,events:[{type:'command/run',data:{commandId:id,name:'wincu',args}}]}};
   const scope=createScope(codeCtx,agent);
   agent.ctx=scope.ctx;
   return {scope,agent};
  });
  codeCtx.provide('agents',{list:()=>sessions.map(s=>s.agent)});
  try{
   await codeCtx.plugin(adapter,{toolPreset:'full',showChatControls:true,indicatorEnabled:false,progressOverlayEnabled:false});
   const names=agent=>registry.bindings(agent).map(t=>t.name).filter(n=>n.startsWith('mcp__wincu__')).sort();
   const end=Date.now()+30000;
   while(names().length!==26&&Date.now()<end)await new Promise(r=>setTimeout(r,50));
   assert.deepEqual(codeTools.getAll().map(t=>t.name),['run_code']);
   assert.equal(names().length,26);
   const [off,browser,full]=sessions.map(s=>names(s.agent));
   assert.deepEqual(off,[]);
   assert.deepEqual(full,names());
   assert.deepEqual(full.filter(n=>!browser.includes(n)),['launch_app','move_window','ocr'].map(n=>'mcp__wincu__windows_computer_use_'+n));
  }finally{
   for(const {scope} of sessions)await scope.dispose();
   await codeCtx.fiber.dispose();
  }
 }
 const report={fullAccessSkipsPrompt:true,restrictedNeverStillAsks:true,missingPreExecuteFailsClosed:true,laterHostDenialPreserved:true,lazyFtWildcardAllowed:true,passed:true,hostVersion:require('@deepseek-ai/dsh/package.json').version,bridgeVersion:require('@deepseek-ai/dsh-mcp-client/package.json').version,rejectedNoDispatch:true,cancelledNoDispatch:true,allowedThroughRealMcpSdk:true,forgedCredentialDenied:true,lateHostPortProtected:true,physicalInputSent:false,root};
 await writeFile(path.join(root,'results.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
}finally{delete globalThis.wcuPolicyFixture;await ctx.fiber.dispose();for(const [key,value]of Object.entries(oldEnv))if(value===undefined)delete process.env[key];else process.env[key]=value;}
