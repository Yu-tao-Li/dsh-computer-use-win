// Run against the supplied installed DSH modules, in an isolated profile fixture.
// The settings and MCP services are real; the config editor writes this fixture
// only, and commits volatile references with DSH's own cosmokit implementation.
import {mountNativeTools,executeNative} from './host-native-tools.mjs';
import {hostTools} from '../mcp/host-compat.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { cp, mkdtemp, mkdir, rm, symlink, writeFile, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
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
for(const entry of ['mcp','scripts','extension','extension-host','package.json','docs'])await cp(new URL('../'+entry,import.meta.url),path.join(packageRoot,entry),{recursive:true});
for(const name of ['schemastery','cosmokit','dsh-mcp-client'])await symlink(path.dirname(require.resolve('@deepseek-ai/'+name+'/package.json')),path.join(peerRoot,name),'junction');
const adapter=await import(pathToFileURL(path.join(packageRoot,'mcp/dsh-plugin.mjs')).href);
// Simulate a future release in this isolated copy, keeping the real bridge.
const compat=await import(pathToFileURL(path.join(packageRoot,'mcp/host-compat.mjs')).href);
const bridgeVersion=require('@deepseek-ai/dsh-mcp-client/package.json').version;
compat.testedBridges.delete(bridgeVersion);
assert.equal(compat.bridgeSupport().tested,false);
const previousTemp=process.env.TEMP, previousTmp=process.env.TMP;process.env.TEMP=root;process.env.TMP=root;
let raw={mode:'lite',indicatorEnabled:false,chatDefault:'off',chatDefaultSince:1234,showChatControls:false},entry,localeEntry;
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
const fiber=ctx.plugin(adapter,raw);entry={id:1,options:{id:'mcp-dsh-computer-use-win',name:'dsh-computer-use-win/mcp/dsh-plugin.mjs',config:raw},fiber:keepsWrapper?fiber:fiber.ctx.fiber};
const until=async test=>{const deadline=Date.now()+30000;while(!await test()){if(Date.now()>deadline)throw Error('Host integration condition timed out; fixture='+root);await new Promise(r=>setTimeout(r,40))}};
try {
  await fiber;
  assert.ok(!logged.some(text=>text.includes('unverified for this release')));
  await until(()=>hostTools(tools).length===26);
  const idleSoakMs = Number(process.env.WCU_HOST_IDLE_SOAK_MS ?? 0);
  if (idleSoakMs > 0) {
    console.log(JSON.stringify({ idleSoakStarted: true, durationMs: idleSoakMs, fixture: root }));
    await new Promise(resolve => setTimeout(resolve, idleSoakMs));
    assert.equal(hostTools(tools).length, 26, 'Idle DSH host must still have all expected tools');
    console.log(JSON.stringify({ idleSoakPassed: true, durationMs: idleSoakMs }));
  }
  const computerUseNames = scope => hostTools(tools,scope).map(tool=>tool.name).filter(name=>name.startsWith('mcp__wincu__')).sort();
  const registered = computerUseNames();
  assert.equal(registered.length,26);
  assert.deepEqual(computerUseNames({}),registered,'An unrestricted Agent inherits the global computer-use tools');
  // An exception at the HTTP boundary must remain a request failure even
  // on a host that treats an unhandled rejection as fatal.
  const updateHandler = routes.get('/dsh-computer-use-win/api/npm-update');
  const recoverableResponse = {};
  await updateHandler({method:'GET',url:'http://[',headers:{'x-wcu-request':'1'}},{
    writeHead(status){recoverableResponse.status=status;},
    end(body){recoverableResponse.body=JSON.parse(body);}
  });
  assert.deepEqual(recoverableResponse,{status:500,body:{ok:false,error:'WCU_HOST_REQUEST_FAILED'}});
  assert.deepEqual(computerUseNames(),registered);
  if(typeof tools.restrict==='function'){
    const {createScope}=await load('@deepseek-ai/dsh-scope');
    const agent={};
    const restricted=createScope(ctx,agent);
    try{
      restricted.ctx.tools.restrict({deny:registered});
      assert.deepEqual(computerUseNames(agent),[],'Agent restrictions can hide the global computer-use tools');
      assert.deepEqual(computerUseNames(),registered,'The global registry is intact when an Agent cannot see its tools');
    }finally{await restricted.dispose();}
  }
  await until(()=>settings.describe().some(x=>x.ns===entry.options.id&&x.autoGenerate===false));
  await until(()=>raw.chatDefaultMigrated===true);
  assert.deepEqual([raw.chatDefault,raw.chatDefaultSince,raw.showChatControls,raw.indicatorEnabled],['on',0,true,false]);
  assert.equal(adapter.chatDefaultUpgrade({}),null,'Clean profiles need no write');
  assert.equal(adapter.chatDefaultUpgrade(raw),null,'Upgrade is idempotent');
  assert.deepEqual(adapter.chatDefaultUpgrade({showChatControls:false}),adapter.chatDefaultUpgrade({chatDefault:'off'}));
  await settings.update(entry.options.id,{chatDefault:'off',chatDefaultSince:9876});
  assert.equal(adapter.chatDefaultUpgrade(raw),null,'A later explicit opt-out survives restart');
  await settings.update(entry.options.id,{chatDefault:'on',chatDefaultSince:0});
  const row=settings.describe().find(x=>x.ns===entry.options.id);
  assert.ok(row,'Modern DSH must expose the plugin Config form');
  assert.equal(row.autoGenerate,false,'Use the purpose-built settings page');
  assert.equal(row.value.enabledTools.length,26,'Even legacy profiles default to all tools until a selection is saved');
  // Check immediately after saving, before the desktop worker's next settings poll.
  const missingBrowser=path.join(root,'not-installed.exe');
  await settings.update(entry.options.id,{browserPath:missingBrowser});
  let browserResult;
  await routes.get('/dsh-computer-use-win/api/browser-check')({method:'POST',headers:{'x-wcu-request':'1'}},{
    writeHead(status){assert.equal(status,200);},end(body){browserResult=JSON.parse(body);}
  });
  assert.equal(browserResult.path,missingBrowser);
  assert.equal(browserResult.failure.reason,'notFound');
  await settings.update(entry.options.id,{browserPath:''});
  // #74: the overlay follows the DSH interface language, which the real settings
  // service exposes as the `locale` entry's preference; a change is announced
  // with settings/document-updated. No choice means the system locale.
  const localePlugin=await load('@deepseek-ai/dsh-client-locale');
  const localeFiber=ctx.plugin(localePlugin,{preference:'en'});await localeFiber;
  localeEntry={id:2,options:{id:'locale',name:'@deepseek-ai/dsh-client-locale',config:{preference:'en'}},fiber:keepsWrapper?localeFiber:localeFiber.ctx.fiber};
  await until(()=>settings.describe().some(x=>x.ns==='locale'));
  assert.equal(adapter.readDshLocale(settings),'en','The chosen DSH language is read from its settings entry');
  const notices=[];ctx.on('settings/document-updated',ns=>notices.push(String(ns)));
  const nextLocale=localePlugin.Config({preference:'zh'});
  updateVolatile((localeEntry.fiber.effectiveConfig??localeEntry.fiber.config).preference,nextLocale.preference);localeEntry.options.config={preference:'zh'};
  await until(()=>adapter.readDshLocale(settings)==='zh');
  assert.ok(notices.includes('locale'),'DSH announces a language change');
  updateVolatile((localeEntry.fiber.effectiveConfig??localeEntry.fiber.config).preference,localePlugin.Config({}).preference);localeEntry.options.config={};
  await until(()=>adapter.readDshLocale(settings)===Intl.DateTimeFormat().resolvedOptions().locale);
  localeEntry=undefined;localeFiber.dispose?.();
  const originalFiber=fiber.uid;
  const revision=settings.describe().find(item=>item.ns===entry.options.id).revision;
  await settings.mutate(entry.options.id,[{op:'set',path:['indicatorPosition'],value:'bottom'},{op:'set',path:['indicatorIdleMs'],value:1200}],revision);
  assert.equal(fiber.uid,originalFiber,'Volatile settings must keep the owner instance alive');
  const controlRoot=(await readdir(root)).find(x=>x.startsWith('dsh-wcu-control-'));
  assert.ok(controlRoot);
  const liveFile=path.join(root,controlRoot,'settings.json');
  await until(async()=>JSON.parse(await readFile(liveFile,'utf8')).indicatorPosition==='bottom');
  // During cold start a desktop call may already belong to the host, before the
  // worker has published state.active. Hold it there past the settings debounce.
  const setValueHasBrowserTab=()=>{
    const properties=hostTools(tools).find(t=>t.name.endsWith('set_value'))?.parameters?.properties;
    return properties && Object.hasOwn(properties,'browserTab');
  };
  const healthName='mcp__wincu__windows_computer_use_health';
  let release,entered=false;
  const blocked=new Promise(resolve=>{release=resolve;});
  const stopBlocking=ctx.on('tools/execute',async(exec,next)=>{
    if(exec.name===healthName){entered=true;await blocked;}
    return next();
  },{global:true});
  const inflight=executeNative(tools,'cold-start',healthName,{});
  try {
    await until(()=>entered);
    await settings.update(entry.options.id,{browserEnabled:false});
    await until(async()=>JSON.parse(await readFile(liveFile,'utf8')).browserEnabled===false);
    await new Promise(resolve=>setTimeout(resolve,1200));
    assert.equal(setValueHasBrowserTab(),true,'Do not dispose the bridge under an admitted tool call');
  } finally { release(); stopBlocking(); }
  const coldResult=await inflight;
  assert.ok(!coldResult.isError,JSON.stringify(coldResult.error));
  assert.doesNotMatch(JSON.stringify(coldResult),/hostBridgeUnverified/);
  const followUp=await executeNative(tools,'cold-follow-up',healthName,{});
  assert.ok(!followUp.isError,JSON.stringify(followUp.error));
  await until(()=>hostTools(tools).length===26&&setValueHasBrowserTab()===false);
  const desktopResult=await executeNative(tools,'after-toggle',healthName,{});
  assert.ok(!desktopResult.isError,JSON.stringify(desktopResult.error));
  await settings.update(entry.options.id,{browserEnabled:true});
  await until(()=>setValueHasBrowserTab()===true);
  await settings.update(entry.options.id,{cursorIndicatorEnabled:false});
  await until(async()=>JSON.parse(await readFile(liveFile,'utf8')).cursorIndicatorEnabled===false);
  assert.equal(JSON.parse(await readFile(editor.documentPath,'utf8')).cursorIndicatorEnabled,false);
  // #115: a temp-file cleanup deletes the control folder while DSH runs. The
  // adapter writes its files again within about 2 s, with the live settings,
  // and a settings change made meanwhile reaches the server's file.
  const controlDir=path.join(root,controlRoot),liveSettings=await readFile(liveFile,'utf8');
  const hostFiles=['settings.json','host-ports.json','activity.json','.pipe-owner'];
  for(const name of hostFiles)assert.ok((await readdir(controlDir)).includes(name),name+' exists before the cleanup');
  // Recursive rm() on a live control folder can race with DSH's 2 s
  // restoreControlFiles() or the MCP server's restoreState() recreating a
  // file before rmdir(), failing with ENOTEMPTY. Retry boundedly so the
  // next attempt completes cleanly inside the quiet window.
  const removeControlDirForCleanup=async()=>{
    for(let attempt=0;;attempt++){
      try{
        await rm(controlDir,{recursive:true,force:true,maxRetries:5,retryDelay:50});
        return Date.now();
      }catch(error){
        if(!['ENOTEMPTY','EBUSY','EPERM','EACCES'].includes(error?.code)||attempt>=6)throw error;
        await new Promise(resolve=>setTimeout(resolve,40));
      }
    }
  };
  const deletedAt=await removeControlDirForCleanup();
  await until(async()=>{try{const present=await readdir(controlDir);return hostFiles.every(name=>present.includes(name));}catch{return false;}});
  const restoredMs=Date.now()-deletedAt;
  assert.ok(restoredMs<5000,'control files are back within 5 s, took '+restoredMs+' ms');
  assert.equal(await readFile(liveFile,'utf8'),liveSettings,'the live settings are written again unchanged');
  assert.ok(Array.isArray(JSON.parse(await readFile(path.join(controlDir,'host-ports.json'),'utf8')).ports));
  await removeControlDirForCleanup();
  await settings.update(entry.options.id,{cursorIndicatorEnabled:true});
  await until(async()=>{try{return JSON.parse(await readFile(liveFile,'utf8')).cursorIndicatorEnabled===true;}catch{return false;}});
  await settings.update(entry.options.id,{cursorIndicatorEnabled:false});
  await until(async()=>JSON.parse(await readFile(liveFile,'utf8')).cursorIndicatorEnabled===false);
  // Native movement/lock/close events use the same real DSH settings service
  // as its menu. The runtime file is only a transport, never a second source.
  const layoutFile=path.join(root,controlRoot,'overlay-layout.json');
  const {atomicJson}=await import(pathToFileURL(path.join(packageRoot,'mcp/takeover.mjs')).href);
  // The overlay is off by default since 0.6.8; these checks turn it on first.
  await settings.update(entry.options.id,{progressOverlayEnabled:true});
  await until(async()=>JSON.parse(await readFile(liveFile,'utf8')).progressOverlayEnabled===true);
  const current=JSON.parse(await readFile(liveFile,'utf8'));
  assert.equal(current.progressOverlayEnabled,true);
  assert.equal(current.progressOverlayMode,'source');
  await settings.update(entry.options.id,{progressOverlayMode:'summary'});
  await until(async()=>JSON.parse(await readFile(liveFile,'utf8')).progressOverlayMode==='summary');
  assert.equal(JSON.parse(await readFile(editor.documentPath,'utf8')).progressOverlayMode,'summary');
  await settings.update(entry.options.id,{progressOverlayMode:'source'});
  await until(async()=>JSON.parse(await readFile(liveFile,'utf8')).progressOverlayMode==='source');
  atomicJson(layoutFile,{id:'move-fixture',base:{progressOverlayWidth:current.progressOverlayWidth},patch:{progressOverlayWidth:520,progressOverlayHeight:400,progressOverlayPosition:'custom',progressOverlayX:120,progressOverlayY:130,progressOverlayLocked:false}});
  await until(()=>settings.describe().find(item=>item.ns===entry.options.id).value.progressOverlayWidth===520);
  await until(async()=>JSON.parse(await readFile(liveFile,'utf8')).progressOverlayX===120);
  assert.equal(JSON.parse(await readFile(editor.documentPath,'utf8')).progressOverlayHeight,400);
  atomicJson(layoutFile,{id:'lock-fixture',patch:{progressOverlayLocked:false}});
  await until(()=>settings.describe().find(item=>item.ns===entry.options.id).value.progressOverlayLocked===false);
  atomicJson(layoutFile,{id:'disallowed-enable-fixture',patch:{progressOverlayEnabled:false}});
  await new Promise(resolve=>setTimeout(resolve,700));
  assert.equal(settings.describe().find(item=>item.ns===entry.options.id).value.progressOverlayEnabled,true,'Native layout patches cannot disable progressOverlayEnabled');
  await settings.update(entry.options.id,{progressOverlayEnabled:true,progressOverlayOpacity:72,progressOverlayLocked:true,progressLockShortcut:'Ctrl+Alt+P'});
  await until(async()=>JSON.parse(await readFile(liveFile,'utf8')).progressOverlayOpacity===72);
  atomicJson(layoutFile,{id:'stale-fixture',base:{progressOverlayWidth:440},patch:{progressOverlayWidth:900}});
  await new Promise(resolve=>setTimeout(resolve,700));
  assert.equal(settings.describe().find(item=>item.ns===entry.options.id).value.progressOverlayWidth,520,'Stale native events cannot overwrite newer menu settings');
  // #72: while DSH lists no editable entry for the plugin, a layout save is
  // retried with backoff and logged once; it lands when the entry is back. A
  // patch that cannot apply is dropped instead of retried.
  const listed=entry;entry=undefined;
  atomicJson(layoutFile,{id:'retry-fixture',patch:{progressOverlayWidth:610}});
  await new Promise(resolve=>setTimeout(resolve,2600));
  const failures=logged.filter(text=>/no editable profile entry/.test(text)).length;
  assert.equal(failures,1,'A failing overlay save is logged once, not on every poll ('+failures+')');
  entry=listed;
  await until(()=>settings.describe().find(item=>item.ns===entry.options.id).value.progressOverlayWidth===610);
  atomicJson(layoutFile,{id:'invalid-fixture',patch:{progressOverlayWidth:'wide'}});
  await new Promise(resolve=>setTimeout(resolve,1200));
  assert.equal(settings.describe().find(item=>item.ns===entry.options.id).value.progressOverlayWidth,610);
  assert.ok(logged.filter(text=>/progressOverlayWidth/.test(text)).length<=1,'An invalid patch is reported once and dropped');
  await assert.rejects(settings.update(entry.options.id,{progressOverlayOpacity:0}));
  await assert.rejects(settings.update(entry.options.id,{progressLockShortcut:'Esc'}));
  await settings.update(entry.options.id,{progressPreviewToken:Date.now()});
  await until(async()=>JSON.parse(await readFile(liveFile,'utf8')).progressPreviewToken>0);

  await settings.update(entry.options.id,{cursorIndicatorEnabled:true});
  await until(async()=>JSON.parse(await readFile(liveFile,'utf8')).cursorIndicatorEnabled===true);
  await settings.update(entry.options.id,{remoteIndicatorVisible:false});
  await until(async()=>JSON.parse(await readFile(liveFile,'utf8')).remoteIndicatorVisible===false);
  assert.equal(JSON.parse(await readFile(editor.documentPath,'utf8')).remoteIndicatorVisible,false);
  await settings.update(entry.options.id,{remoteIndicatorVisible:true});
  await until(async()=>JSON.parse(await readFile(liveFile,'utf8')).remoteIndicatorVisible===true);
  await settings.update(entry.options.id,{stopShortcut:'Ctrl+Alt+K'});
  assert.equal((entry.fiber.effectiveConfig??entry.fiber.config).stopShortcut.get(),'Ctrl+Alt+K','Host must commit the shortcut volatile reference');
  await until(async()=>JSON.parse(await readFile(liveFile,'utf8')).stopShortcut==='Ctrl+Alt+K');
  assert.equal(JSON.parse(await readFile(editor.documentPath,'utf8')).stopShortcut,'Ctrl+Alt+K');
  for(const stopShortcut of ['Esc','Ctrl','F25','Ctrl+Ctrl+K'])await assert.rejects(settings.update(entry.options.id,{stopShortcut}));
  await settings.update(entry.options.id,{stopShortcut:''});
  await until(async()=>JSON.parse(await readFile(liveFile,'utf8')).stopShortcut==='');
  const releasePath=path.join(root,'release-lock');
  const locker=spawn('powershell.exe',['-NoProfile','-File',fileURLToPath(new URL('./host-settings-lock.ps1',import.meta.url)),'-ConfigPath',liveFile,'-ReleasePath',releasePath],{windowsHide:true,stdio:['ignore','pipe','pipe']});
  const lockReleased=new Promise((resolve,reject)=>{locker.once('error',reject);locker.once('exit',code=>code===0?resolve():reject(Error('Fixture lock failed: '+code)));});
  await new Promise((resolve,reject)=>{locker.stdout.once('data',chunk=>String(chunk).includes('locked')?resolve():reject(Error('Lock marker missing')));locker.once('error',reject);});
  try {
    await settings.update(entry.options.id,{stopShortcut:'F9'});
    await new Promise(resolve=>setTimeout(resolve,450));
    assert.equal(JSON.parse(await readFile(liveFile,'utf8')).stopShortcut,'','Locked file must retain the previous complete config');
  } finally { await writeFile(releasePath,'release'); }
  await lockReleased;
  await until(async()=>JSON.parse(await readFile(liveFile,'utf8')).stopShortcut==='F9');
  assert.ok(!(await readdir(path.dirname(liveFile))).some(name=>name.endsWith('.tmp')),'Failed writes must not leave temporary files');
  await settings.update(entry.options.id,{stopShortcut:''});
  await until(async()=>JSON.parse(await readFile(liveFile,'utf8')).stopShortcut==='');
  await settings.update(entry.options.id,{toolPreset:'custom',enabledTools:['screenshot','wait']});
  await until(()=>hostTools(tools).length===2);
  assert.equal(JSON.parse(await readFile(editor.documentPath,'utf8')).enabledTools.length,2);
  await settings.update(entry.options.id,{enabledTools:[]});
  await until(()=>hostTools(tools).length===0);
  await assert.rejects(settings.update(entry.options.id,{enabledTools:['unknown']}));
  assert.deepEqual(settings.describe().find(x=>x.ns===entry.options.id).value.enabledTools,[]);
  await settings.update(entry.options.id,{enabledTools:row.value.enabledTools});
  await until(()=>hostTools(tools).length===26);
  await settings.update(entry.options.id,{toolPreset:'custom',enabledTools:['wait']});
  await until(()=>hostTools(tools).length===1);
  await settings.update(entry.options.id,{toolPreset:'lite'});
  await until(()=>hostTools(tools).length===12);
  await settings.update(entry.options.id,{toolPreset:'full'});
  await until(()=>hostTools(tools).length===26);
  assert.deepEqual(settings.describe().find(x=>x.ns===entry.options.id).value.enabledTools,['wait'],'Changing a preset must preserve the custom list');
  await settings.update(entry.options.id,{toolPreset:'custom'});
  await until(()=>hostTools(tools).length===1);
  await settings.update(entry.options.id,{toolPreset:'full',enabledTools:row.value.enabledTools});
  await until(()=>hostTools(tools).length===26);
  for (const key of ['browserFirst','browserVisible']) {
    assert.equal(settings.describe().find(x=>x.ns===entry.options.id).value[key],true);
    await settings.update(entry.options.id,{[key]:false});
    await until(async()=>JSON.parse(await readFile(liveFile,'utf8'))[key]===false);
    assert.equal(JSON.parse(await readFile(editor.documentPath,'utf8'))[key],false);
    await settings.update(entry.options.id,{[key]:true});
    await until(async()=>JSON.parse(await readFile(liveFile,'utf8'))[key]===true);
  }
  // The browser follows the Windows default and sign-ins stay off until chosen.
  assert.deepEqual((({browserApp,browserSignIn})=>[browserApp,browserSignIn])(settings.describe().find(x=>x.ns===entry.options.id).value),['default',false]);
  await settings.update(entry.options.id,{browserApp:'edge',browserSignIn:true});
  await until(async()=>{const live=JSON.parse(await readFile(liveFile,'utf8'));return live.browserApp==='edge'&&live.browserSignIn===true;});
  await settings.update(entry.options.id,{browserApp:'default',browserSignIn:false});
  await until(async()=>{const live=JSON.parse(await readFile(liveFile,'utf8'));return live.browserApp==='default'&&live.browserSignIn===false;});
  await settings.update(entry.options.id,{toolPreset:'lazy'});
  await until(()=>hostTools(tools).length===1&&hostTools(tools)[0].name.endsWith('windows_computer_use_tools'));
  assert.equal(JSON.parse(await readFile(editor.documentPath,'utf8')).toolPreset,'lazy');
  const runTool=(name,args)=>executeNative(tools,'lazy-'+Date.now(),name,args);
  const manage=async args=>{
    const result=await runTool('mcp__wincu__windows_computer_use_tools',args);
    assert.ok(!result.isError,JSON.stringify(result));return result;
  };
  await manage({operation:'enable',names:['wait','health']});
  await until(()=>hostTools(tools).length===3);
  await manage({operation:'enable',names:['*']});
  await until(()=>hostTools(tools).length===26);
  // Restart a fresh official bridge from the persisted settings, not runtime state.
  const caseTool=hostTools(tools).find(tool=>tool.name.endsWith('windows_computer_use_batch'));
  assert.ok(caseTool.parameters.properties.testCase);
  const library=await runTool(caseTool.name,{testCase:{operation:'list'}});
  assert.ok(!library.isError,JSON.stringify(library));
  assert.match(JSON.stringify(library),/testCase/);
  const restarted=new Context();
  restarted.provide('systemPrompt',{tools(){return ()=>{}},section(){return ()=>{}},getSectionOrder(){return 0}});
  const restartedTools=new ToolRuntime(restarted);
  await mountNativeTools(restarted,restartedTools,load);
  try{
    await restarted.plugin(adapter,JSON.parse(await readFile(editor.documentPath,'utf8')));
    await until(()=>hostTools(restartedTools).length===1);
    assert.ok(hostTools(restartedTools)[0].name.endsWith('windows_computer_use_tools'));
  }finally{await restarted.fiber.dispose();}
  await manage({operation:'disable',names:['*']});
  await until(()=>hostTools(tools).length===1);
  await manage({operation:'enable',names:['wait']});
  await until(()=>hostTools(tools).length===2);
  await manage({operation:'reset'});
  await until(()=>hostTools(tools).length===1);
  await settings.update(entry.options.id,{toolPreset:'full'});
  await until(()=>hostTools(tools).length===26);
  await settings.update(entry.options.id,{toolPreset:'lazy'});
  await until(()=>hostTools(tools).length===1);
  await settings.update(entry.options.id,{toolPreset:'custom',enabledTools:['wait']});
  await until(()=>hostTools(tools).length===1&&hostTools(tools)[0].name.endsWith('windows_computer_use_wait'));
  await settings.update(entry.options.id,{toolPreset:'full'});
  await until(()=>hostTools(tools).length===26);
  // M2 component decoupling: computerUseEnabled & browserEnabled update hostTools(tools) and liveFile cleanly.
  await settings.update(entry.options.id,{computerUseEnabled:false,browserEnabled:true});
  await until(()=>hostTools(tools).length===23);
  assert.equal(hostTools(tools).some(t=>t.name.endsWith('launch_app')),false);
  assert.equal(JSON.parse(await readFile(liveFile,'utf8')).computerUseEnabled,false);
  await settings.update(entry.options.id,{computerUseEnabled:true,browserEnabled:false});
  await until(()=>hostTools(tools).length===26&&setValueHasBrowserTab()===false);
  assert.equal(JSON.parse(await readFile(liveFile,'utf8')).browserEnabled,false);
  await settings.update(entry.options.id,{computerUseEnabled:true,browserEnabled:true});
  await until(()=>hostTools(tools).length===26&&setValueHasBrowserTab()===true);
  await assert.rejects(settings.update(entry.options.id,{toolPreset:'unknown'}));
  assert.equal(fiber.uid,originalFiber,'Tool changes keep the adapter owner while refreshing its bridge');
  await settings.update(entry.options.id,{resumeToken:1,previewToken:1});
  await until(async()=>JSON.parse(await readFile(liveFile,'utf8')).resumeToken===1);
  // Switching to an unavailable VM still mounts its MCP catalog. The first
  // desktop call reports the guest failure and keeps the bridge registered.
  const rejected=[],onRejection=error=>rejected.push(String(error?.message??error));
  process.on('unhandledRejection',onRejection);
  // Low disruption: the server asks for the hidden desktop with a request file;
  // the adapter opens it once and writes its name, and closes it for the VM.
  const backgroundFile=path.join(root,controlRoot,'background-desktop.json');
  const backgroundName=async()=>{try{return JSON.parse(await readFile(backgroundFile,'utf8')).name;}catch{return undefined;}};
  await writeFile(path.join(root,controlRoot,'background-desktop-request.json'),'{}');
  await until(async()=>/^Wincu-[0-9a-f]{32}$/.test(await backgroundName()??''));
  const openedDesktop=await backgroundName();
  await writeFile(path.join(root,controlRoot,'background-desktop-request.json'),'{}');
  await new Promise(resolve=>setTimeout(resolve,600));
  assert.equal(await backgroundName(),openedDesktop,'A second request keeps the open desktop');
  try{
    const before=logged.length;
    await settings.update(entry.options.id,{desktopTarget:'hyperv',hypervVm:'wcu-unreachable-vm'});
    await until(async()=>await backgroundName()===undefined);
    await until(()=>hostTools(tools).length===26);
    assert.ok(!logged.slice(before).some(text=>/WCU_HYPERV_/.test(text)), 'Listing tools must not attempt a guest connection');
    await until(async()=>{
      if (hostTools(tools).length!==26) return false;
      try {
        const result = await runTool('mcp__wincu__windows_computer_use_health',{});
        return result.isError && /WCU_HYPERV_/.test(JSON.stringify(result));
      } catch { return false; }
    });
    assert.equal(hostTools(tools).length,26,'Guest failure must not unregister the MCP tools');
    await settings.update(entry.options.id,{desktopTarget:'quiet',hypervVm:''});
    await until(()=>hostTools(tools).length===26);
  }finally{process.off('unhandledRejection',onRejection);}
  assert.deepEqual(rejected,[],'A desktop that cannot start rejects nothing outside the adapter');
  // Issue #312: /api/hyperv reads newly persisted settings immediately across the 250 ms poll boundary.
  // Settle desired/liveFile on 192.168.56.10 first so a stale cached reader would observably return .10.
  {
    const hypervHandler = routes.get('/dsh-computer-use-win/api/hyperv');
    assert.equal(typeof hypervHandler, 'function', 'Host must register /api/hyperv');
    const callHypervPost = async body => {
      const req = Readable.from([JSON.stringify(body)]);
      req.method = 'POST';
      req.url = '/dsh-computer-use-win/api/hyperv';
      req.headers = { 'x-wcu-request': '1' };
      let res;
      await hypervHandler(req, {
        writeHead(status) { res = { status }; },
        end(text) { res.body = JSON.parse(text); },
      });
      return res;
    };
    const callHypervGet = async () => {
      let res;
      await hypervHandler({ method: 'GET', url: '/dsh-computer-use-win/api/hyperv?backend=winrm', headers: { 'x-wcu-request': '1' } }, {
        writeHead(status) { res = { status }; },
        end(text) { res.body = JSON.parse(text); },
      });
      return res;
    };
    await settings.update(entry.options.id, { desktopTarget: 'hyperv', vmBackend: 'winrm', remoteHost: '192.168.56.10' });
    await until(async () => {
      const live = JSON.parse(await readFile(liveFile, 'utf8'));
      return live.desktopTarget === 'hyperv' && live.vmBackend === 'winrm' && live.remoteHost === '192.168.56.10';
    });
    const probeFirst = await callHypervGet();
    assert.equal(probeFirst.status, 200);
    assert.equal(probeFirst.body.backend, 'winrm');
    assert.equal(probeFirst.body.details?.targetHost, '192.168.56.10', 'Settled GET probe sees initial WinRM host');
    await settings.update(entry.options.id, { remoteHost: '192.168.56.20' });
    const staleHostRes = await callHypervPost({ expectedBackend: 'winrm', expectedTarget: '192.168.56.10' });
    assert.equal(staleHostRes.status, 409, 'Immediate POST before 250 ms poll must see newly saved remoteHost');
    assert.equal(staleHostRes.body.errorCode, 'WCU_VM_TARGET_CHANGED');
    const staleBackendRes = await callHypervPost({ expectedBackend: 'hyperv', expectedTarget: 'OldVM' });
    assert.equal(staleBackendRes.status, 409, 'Immediate POST before 250 ms poll must see winrm backend');
    assert.equal(staleBackendRes.body.errorCode, 'WCU_VM_TARGET_CHANGED');
    const probeImmediate = await callHypervGet();
    assert.equal(probeImmediate.status, 200);
    assert.equal(probeImmediate.body.backend, 'winrm');
    assert.equal(probeImmediate.body.details?.targetHost, '192.168.56.20', 'Immediate GET probe before 250 ms poll must return freshly saved 192.168.56.20 instead of cached .10');
    await until(async () => JSON.parse(await readFile(liveFile, 'utf8')).remoteHost === '192.168.56.20');
    const probeAfterPoll = await callHypervGet();
    assert.equal(probeAfterPoll.status, 200);
    assert.equal(probeAfterPoll.body.details?.targetHost, '192.168.56.20', 'GET probe after 250 ms poll remains consistent');
    await settings.update(entry.options.id, { desktopTarget: 'quiet', vmBackend: 'hyperv', remoteHost: '' });
    await until(async () => JSON.parse(await readFile(liveFile, 'utf8')).desktopTarget === 'quiet' && hostTools(tools).length === 26);
  }
  const settingsMatrix=process.env.WCU_TEST_ALL_SETTINGS==='1'
    ?await (await import('./settings-matrix.mjs')).runSettingsMatrix({settings:new (await load('@deepseek-ai/dsh-api-settings-controller')).SettingsController(ctx),namespace:entry.options.id,liveFile,documentPath:editor.documentPath,until,root}):undefined;
  const report={passed:true,hostVersion:require('@deepseek-ai/dsh/package.json').version,bridgeVersion:require('@deepseek-ai/dsh-mcp-client/package.json').version,
    namespace:entry.options.id,settingsMatrix,volatileSettings:true,liveDisplayConfig:true,toolSelectionReload:[26,2,0,26],presetReload:[1,12,26,1,26,1,26,1,1,26],lazyPresetPersistence:true,lazyWorkerRestart:true,lazyDynamicRegistry:[1,3,26,1,2,1],customSelectionPreserved:true,allToolsDefault:true,toolSelectionPersistence:true,invalidToolRejected:true,
    remoteVisibilityPersistence:true,remoteVisibilityLiveConfig:true,previewAndResumeSignals:true,cursorIndicatorPersistence:true,cursorIndicatorLiveConfig:true,shortcutPersistence:true,shortcutValidation:true,shortcutClear:true,lockedConfigWriteRetried:true,unreachableDesktopContained:true,existingUserProfilesModified:false,physicalInputSent:false,profileFixture:root};
  await writeFile(path.join(root,'results.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
} finally {await ctx.fiber.dispose();process.env.TEMP=previousTemp;process.env.TMP=previousTmp;}
// #71: each adapter removes its control directory once its server has exited.
await until(async()=>!(await readdir(root)).some(name=>name.startsWith('dsh-wcu-control-')));
console.log(JSON.stringify({passed:true,loaderKeepsWrapper:keepsWrapper,overlaySaveRetried:true,controlDirsRemoved:true,controlFilesRestored:true,hiddenDesktopOnRequest:true,hiddenDesktopClosedForVm:true}));
