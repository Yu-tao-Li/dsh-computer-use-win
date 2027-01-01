const {app,BrowserWindow}=require('electron');
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
app.commandLine.appendSwitch('disable-gpu');
app.setPath('userData',path.join(process.env.WCU_SETTINGS_TEST_ROOT,'user-data'));
app.whenReady().then(async()=>{
  const win=new BrowserWindow({show:false,width:940,height:1280,webPreferences:{nodeIntegration:true,contextIsolation:false,sandbox:false,offscreen:true,backgroundThrottling:false}});
  let paintedImage,paintCount=0;win.webContents.on('paint',(_e,_d,image)=>{paintedImage=image;paintCount++});
  const evaluate=async code=>{
    try{return await win.webContents.executeJavaScript(code);}
    catch(error){throw new Error('Settings renderer evaluation failed: '+code.slice(0,180)+'\n'+error.message,{cause:error});}
  };
  // The saved pictures are for people, not assertions: an offscreen capture can
  // fail with UnknownVizError now and then, which must not fail the suite.
  const savePicture=async name=>{await new Promise(r=>setTimeout(r,200));const before=paintCount;win.webContents.invalidate();const deadline=Date.now()+3000;while(paintCount<=before&&Date.now()<deadline)await new Promise(r=>setTimeout(r,20));for(let attempt=1;;attempt++){try{const png=(await win.webContents.capturePage()).toPNG();fs.writeFileSync(path.join(process.env.WCU_SETTINGS_TEST_ROOT,name),png);if(process.env.WCU_CAPTURE_DOCTOR_PREVIEW_DIR&&name.startsWith('doctor-')){fs.mkdirSync(process.env.WCU_CAPTURE_DOCTOR_PREVIEW_DIR,{recursive:true});fs.writeFileSync(path.join(process.env.WCU_CAPTURE_DOCTOR_PREVIEW_DIR,name),png);}return;}catch(error){if(attempt===3){console.error('capturePage failed for '+name+': '+error.message);return;}await new Promise(r=>setTimeout(r,200));}}};
  // A save waits for the host's reconnect; 7 s timed out once while other suites ran.
  const until=async code=>{const end=Date.now()+15000;const settled='!!(('+code+') && (!window.snapshot?.writable || document.querySelector("[data-recording=true]") || !document.getElementById("wincu-page-remoteIndicatorVisible")?.disabled))';while(!await evaluate(settled)){if(Date.now()>end)throw Error('Settings condition timed out: '+code);await new Promise(r=>setTimeout(r,20))}};
  await win.loadURL('data:text/html,<html><meta charset="utf-8"><body style="font-family:Arial;padding:24px;background:white;color:%23203040"><div id="app"></div></body></html>');
  await evaluate(
    'const nativeRequire=window.require;'+
    'const React=nativeRequire('+JSON.stringify(process.env.WCU_REACT_ENTRY)+');'+
    'const ReactDOM=nativeRequire('+JSON.stringify(process.env.WCU_REACT_DOM_ENTRY)+');'+
    "window.require=undefined;"+
    "window.__ModuleLoader__={load:entry=>{window.clientModule=entry.factory(name=>name==='react'?React:nativeRequire(name))}};void 0;"
  );
  await evaluate(fs.readFileSync(path.join(__dirname,'../mcp/client.js'),'utf8'));
  // Plugin updates: a fake fetch stands for the plugin's own npm update route
  // and for npm. The startup check runs at once here and finds this version
  // current.
  await evaluate(
    "{const store=new Map();Object.defineProperty(window,'sessionStorage',{value:{getItem:key=>store.get(key)??null,setItem:(key,value)=>store.set(key,value),removeItem:key=>store.delete(key)}});}"+
    "window.__wcuUpdateDelayMs=0;window.fetchCalls=[];window.fakeFetch=null;"+
    "window.fetch=async(url,init={})=>{const call={url:String(url),method:init.method||'GET',headers:init.headers||{},body:init.body?JSON.parse(init.body):undefined,done:false};window.fetchCalls.push(call);if(!window.fakeFetch)throw new TypeError('offline');const r=await window.fakeFetch(call);return {status:r.status,url:r.url??call.url,redirected:!!r.redirected,ok:r.status>=200&&r.status<300,json:async()=>{const out=r.body;call.done=true;return out;}};};"+
    "window.bump=v=>v.includes('-rc.')?v.split('-')[0]:v.replace(/(\\d+)$/,n=>String(+n+1));"+
    // The plugin's own npm update route (mcp/npm-update.mjs); `latest` is npm's.
    "window.fakeUpdate=o=>{let n=0;const route='/dsh-computer-use-win/api/npm-update';const fake=call=>{const u=call.url;"+
      "if(u==='/dsh-computer-use-win/api/update-ready'&&call.method==='POST'){o.readyCalls=(o.readyCalls||0)+1;o.readyHeader=call.headers['x-wcu-request'];return o.ready===undefined?{status:404,body:null}:{status:200,body:o.ready==='locked'?{ok:true,checked:true,ready:false,code:'EPERM'}:o.ready==='busy'?{ok:true,checked:false,ready:false,code:'OPERATION_BUSY'}:{ok:true,checked:true,ready:true}};}"+
      "if(u.startsWith('/dsh-market/')){window.marketAsked=true;throw new TypeError('the plugin market must not be asked');}"+
      "if(u===route||u.startsWith(route+'?')){"+
        "if(call.headers['x-wcu-request']!=='1')return {status:403,body:{}};"+
        "const q=new URLSearchParams(u.split('?')[1]||''),id=q.get('operationId');"+
        "if(id&&q.get('cancel')==='1'&&call.method==='POST'){o.cancels=(o.cancels||0)+1;const s=(o.cancelStatus||[]).shift()??200;if(s===200)o.cancelled=true;return {status:s,body:s===200?{operation:{operationId:id,state:'running'}}:{}};}"+
        "if(id){if(o.lost||!o.operations)return {status:404,body:{}};const next=o.cancelled?{state:'cancelled'}:o.operations.shift()||{state:'running'};if(next.state==='failed'&&o.removeOnFailure)o.removed=true;return {status:200,body:{operation:{operationId:id,beforeVersion:o.installed,installedVersion:o.installed,progress:{phase:null},outcome:{restartRequired:true},failure:null,...next}}};}"+
        // As the plugin does: a running update first, then nothing newer than what is installed.
        "if(call.method==='POST'){if(o.busy)return {status:409,body:{failure:{code:'OPERATION_BUSY'}}};if(q.get('version')===o.installed)return {status:400,body:{failure:{code:'RESOLVED_VERSION_MISMATCH'}}};n++;return {status:202,body:{operation:{operationId:'boot-update-'+n,state:'running',progress:{phase:'resolving'}}}};}"+
        "return o.absent||o.removed||!o.installed?{status:404,body:{}}:{status:200,body:{package:{source:'npm',installedVersion:o.installed,runningVersion:window.V,profile:o.profile||'desktop',dshVersion:o.host,clientSha256:o.clientSha256}}};"+
      "}"+
      "if(u.startsWith('/dsh-computer-use-win/api/browser-extension?openStore='))return {status:window.storeOpenStatus,body:{ok:window.storeOpenStatus===200}};"+
      "if(u==='/dsh-computer-use-win/api/browser-extension')return call.headers['x-wcu-request']==='1'?{status:200,body:JSON.parse(JSON.stringify(window.extensionState))}:{status:403,body:{}};"+
      "if(u==='/dsh-computer-use-win/api/restart')return call.method==='GET'?{status:200,body:{supported:!!o.pluginRestart}}:o.pluginRestart?{status:200,body:{ok:true}}:{status:409,body:{ok:false,error:'WCU_RESTART_UNSUPPORTED'}};"+
      "if(u==='https://registry.npmjs.org/dsh-computer-use-win/latest'&&o.npmDown)throw new TypeError('npm unreachable');"+
      "if(u==='https://registry.npmjs.org/dsh-computer-use-win/latest'&&o.npmStatus)return {status:o.npmStatus,body:{}};"+
      "if(u==='https://mirrors.cloud.tencent.com/npm/dsh-computer-use-win/latest'&&o.mirror)return {status:200,body:{name:'dsh-computer-use-win',version:o.mirror,wcuNotice:o.notice,wcuAdvisory:o.advisory}};"+
      "if(u==='https://registry.npmjs.org/dsh-computer-use-win/latest'){const npm=o.npm===undefined?o.latest:o.npm;return npm?{status:200,redirected:o.redirected,url:o.url,body:{name:'dsh-computer-use-win',version:npm,wcuNotice:o.notice,wcuAdvisory:o.advisory}}:{status:404,body:{error:'Not found'}};}"+
      "return {status:404,body:null};};fake.o=o;return fake;};"+
    // #112: the plugin's browser extension route; nothing installed yet.
    "window.storeOpenStatus=200;window.extensionFolder='C:\\\\Users\\\\me\\\\AppData\\\\Local\\\\dsh-computer-use-win\\\\browser-extension';"+
    "window.extensionState={ok:true,available:true,profileFolder:'D:/DSH data/dsh-computer-use-win/agent-browser',folder:window.extensionFolder,extensionVersion:'0.1.0',browsers:[{id:'edge',installed:true,registered:true,connected:false,product:null,seenAt:null,page:'edge://extensions'},{id:'chrome',installed:true,registered:true,connected:false,product:null,seenAt:null,page:'chrome://extensions'}]};"+
    "window.V="+JSON.stringify(require('../package.json').version)+";window.fakeFetch=window.fakeUpdate({installed:window.V,latest:window.V});"+
    // A settings nav button like DSH's, so the update dot can be checked.
    "document.body.insertAdjacentHTML('beforeend','<div id=\"fake-nav\"><button class=\"x_navCell_1\"><svg></svg><span>电脑操控</span></button></div>');void 0;"
  );
  await evaluate("window.nativeRecording=false;window.failNativeRecording=false;window.recordingCalls=[];window.hostEsc=0;window.dshDesktop={shortcuts:{recording:async active=>{window.recordingCalls.push(active);if(active&&window.failNativeRecording)throw Error('fixture native recording failure');window.nativeRecording=active}}};void 0");
  await evaluate(
    "window.writes=[];window.listeners=new Set();window.snapshot={value:{mode:'lite',indicatorEnabled:true,indicatorText:'DSH 正在控制电脑',indicatorPosition:'top',indicatorIdleMs:800,stopShortcut:''},revision:1,writable:true};window.failSave=0;window.entries=[];"+
    "window.scope={getSnapshot:()=>window.snapshot,subscribe:fn=>{window.listeners.add(fn);return ()=>window.listeners.delete(fn)},load:async()=>{},set:async(field,value)=>{window.writes.push({field,value});window.snapshot={...window.snapshot,value:{...window.snapshot.value,[field]:value}};for(const fn of window.listeners)fn()}};"+
    "window.definitions=[];window.ctx={effect:fn=>fn(),uiConversation:{events:{register:def=>window.definitions.push(def)}},locale:{register:(_ns,dict)=>{window.dictionary=dict;return ()=>{}},bind:()=>key=>window.dictionary.zh[key]},settingsScope:{bind:options=>{window.namespace=options.namespace;return window.scope}},slots:{inject:(_name,fn)=>{const result=fn();if(result&&typeof result.next==='function')for(const item of result){};return result},register:(entry,card)=>{window.entries.push({entry,card});return ()=>{}}},"+
    "connection:{api:{settings:{mutate:async request=>{if(window.saveGates?.length)await window.saveGates.shift();if(window.saveGate)await window.saveGate;if(window.failSave>0){window.failSave--;return {result:{ok:false,message:'fixture rejected save'}}}if(request.expectedRevision!==window.snapshot.revision)throw Error('revision conflict');window.writes.push(request.ops);const value={...window.snapshot.value};for(const op of request.ops){if(op.op==='unset')delete value[op.path[0]];else value[op.path[0]]=JSON.parse(JSON.stringify(op.value));}window.snapshot={...window.snapshot,value,revision:window.snapshot.revision+1};for(const fn of window.listeners)fn();return {result:{ok:true}}}}}}};"+
    "window.apiMode="+JSON.stringify(process.env.WCU_SETTINGS_TEST_API||'modern')+";window.remoteMutations=0;window.acceptedViews=0;window.ctx.configForms={get:ns=>{window.namespace=ns;return window.scope},describe:()=>({acceptView:view=>{window.acceptedViews++;if(view.ns!==window.namespace)throw Error('wrong namespace');window.snapshot=view.snapshot;for(const fn of window.listeners)fn()},load:async()=>{}})};window.ctx.remote={settings:{mutate:async(ns,ops,revision)=>{window.remoteMutations++;if(ns!==window.namespace)throw Error('wrong remote namespace');const r=await window.ctx.connection.api.settings.mutate({ops,expectedRevision:revision});return r.result.ok?{ok:true,value:{ns,snapshot:window.snapshot}}:{ok:false,error:{message:r.result.message}}}}};if(window.apiMode==='modern')window.scope.mutate=async(ops,revision)=>{const r=await window.ctx.connection.api.settings.mutate({ops,expectedRevision:revision});return r.result.ok};window.ctx.inject=(names,fn)=>{if(names.includes('uiConversation')||(window.apiMode==='modern'&&names.includes('remote.settings'))||(window.apiMode==='modern'&&names.includes('configForms'))||(window.apiMode==='legacy'&&names.includes('settingsScope')))fn(window.ctx)};window.clientModule.apply(window.ctx);window.page=window.entries.find(x=>x.entry.name==='settings.section');"+
    "window.root=ReactDOM.createRoot(document.getElementById('app'));"+
    "window.renderPage=lang=>window.root.render(React.createElement(window.page.card,{...window.page.entry.inject(),t:key=>window.dictionary[lang][key]}));"+
    "const originalQuery=window.fakeFetch;window.familyRequests=[];window.fakeFetch=c=>{if(c.url==='/dsh-computer-use-win/api/browser-check'){window.familyRequests.push(c.method);return {status:200,body:"+process.env.FAMILY_META+"};}return originalQuery(c)};"+
    "Object.assign(window.snapshot.value,{browserApp:'custom',browserPath:"+JSON.stringify(JSON.parse(process.env.FAMILY_META).path)+",browserEnabled:true,browserExtension:true,browserVisible:true,browserSignIn:true});"+
    "window.renderPage('zh');"+
    "window.chooseTool=name=>document.getElementById('wincu-page-tool-'+name).click();window.choosePosition=value=>document.getElementById('wincu-page-indicatorPosition-'+value).click();"+
    "window.clickButton=text=>Array.from(document.querySelectorAll('button')).find(b=>b.textContent===text).click();void 0;"
  );
  await until("!!document.getElementById('wincu-page-tool-screenshot')");
  const old=process.env.BASELINE==='1';
  const visible="document.getElementById('wincu-page-browserVisible')";
  await until(visible+" && document.getElementById('wincu-page-browserApp').value==='custom' && "+visible+".disabled==="+String(!old));
  const result=await evaluate("(()=>{const s="+visible+";return {disabled:s.disabled,checked:s.checked,saved:window.snapshot.value.browserVisible,requests:window.familyRequests,notice:!!document.querySelector('[data-wincu-firefox-notice]'),claimable:!document.getElementById('wincu-page-browserExtension').disabled}})()");
  console.log('CUSTOM_SETTINGS',JSON.stringify(result));
  assert.equal(result.disabled,!old);
  assert.equal(result.checked,old);
  assert.equal(result.saved,true);
  if(!old){assert.equal(result.notice,true);assert.deepEqual(result.requests,['GET']);assert.equal(result.claimable,true);}
  await evaluate("(()=>{const s=document.getElementById('wincu-page-browserApp');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(s,'chrome');s.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await until("window.snapshot.value.browserApp==='chrome' && !"+visible+".disabled && "+visible+".checked && !document.querySelector('[data-wincu-firefox-notice]')");
  assert.ok(await evaluate("window.snapshot.value.browserVisible"));
  console.log('RESTORED_CHROME true');
  win.destroy();app.exit(0);
}).catch(e=>{console.error(e.stack);app.exit(1)});
