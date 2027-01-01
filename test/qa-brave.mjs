import {BrowserLane} from '../mcp/browser.mjs';
import {REGISTRY_ROOTS, HOST_NAME, extensionPaths, installExtensionHost, extensionHostState} from '../mcp/browser-extension-install.mjs';
import {spawn,spawnSync} from 'node:child_process';
import {mkdtemp,readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import path from 'node:path';
import http from 'node:http';
assert.equal(process.env.GITHUB_ACTIONS,'true');
assert.equal(process.env.RUNNER_OS,'Windows');
assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');
const old=process.env.BUILD==='previous';
const dir=await mkdtemp(path.join(process.env.RUNNER_TEMP,'brave-work-'));
const paths=extensionPaths(dir);
const keys=[...new Set([REGISTRY_ROOTS.brave,REGISTRY_ROOTS.chrome])].map(root=>root+'\\'+HOST_NAME);
const reg=(...args)=>spawnSync('reg.exe',args,{encoding:'utf8',windowsHide:true});
for(const key of keys) assert.equal(reg('query',key).status,1,'Only a fresh VM can run this test');
const pipe='\\\\.\\pipe\\wcu-brave-test-'+randomBytes(8).toString('hex');
const install=browsers=>installExtensionHost({browsers,pipe,localAppData:dir,pluginRoot:path.resolve(import.meta.dirname,'..')});
const srv=http.createServer((req,res)=>{res.writeHead(200,{'content-type':'text/html','cache-control':'no-store'});res.end('<!doctype html><title>Brave test page</title><h1>Statement April 4108</h1>')});
await new Promise(r=>srv.listen(0,'127.0.0.1',r));
const url='http://127.0.0.1:'+srv.address().port+'/statement';
let lane,browser;
try{
  const first=await install(['brave']);
  assert.match(first.program,/^browser-host.*\.exe$/);
  const fresh=await extensionHostState({localAppData:dir,fresh:true});
  const ext=JSON.parse(await readFile(path.join(paths.extension,'manifest.json'),'utf8'));
  assert.equal(first.extensionVersion,ext.version);
  console.log('BRAVE_REGISTERED',JSON.stringify({build:process.env.BUILD,shared:keys.length===1,chrome:reg('query',keys.at(-1)).status===0,registered:fresh.registrations?.brave,compiled:true,extension:ext.version}));
  assert.equal(reg('query',keys[0]).status,0);
  assert.equal(reg('query',keys.at(-1)).status,old?1:0);
  const env={...process.env,WCU_BROWSER_APP:'brave',WCU_BROWSER_ATTACH_USER:'0',WCU_BROWSER_EXTENSION_PIPE:pipe,WCU_BROWSER_EXTENSION_SECRET_FILE:paths.secretFile,
    WCU_BROWSER_EXTENSION_STATE_FILE:path.join(dir,'control','state.json'),WCU_BROWSER_EXTENSION_SEEN_FILE:paths.seenFile,
    WCU_USER_TABS_FILE:path.join(dir,'user-tabs.json')};
  delete env.WCU_BROWSER_CDP_URL;
  lane=new BrowserLane({env});
  const listed=async()=> (await lane.annotateWindows({windows:[]})).browserLane.browsers.find(b=>b.source==='extension'&&b.status==='connected'&&b.tabs.some(t=>t.title==='Brave test page'));
  await listed();
  const start=Date.now();
  browser=spawn(process.env.WCU_TEST_BROWSER_PATH,['--headless=new','--user-data-dir='+path.join(dir,'profile'),'--load-extension='+paths.extension,'--no-first-run','--no-default-browser-check','--disable-sync',url],{windowsHide:true,stdio:'ignore'});
  const ready=async ms=>{
    const until=Date.now()+ms;
    do {
      assert.equal(browser.exitCode,null,'The test browser exited');
      const item=await listed();if(item)return item;
      await pause(200);
    }while(Date.now()<until);
  };
  let entry=await ready(old?13000:30000);
  if(old) {
    console.log('PREVIOUS_FIRST_CONNECTION',JSON.stringify({connected:Boolean(entry),alive:browser.exitCode===null,elapsedMs:Date.now()-start}));
    assert.equal(entry,undefined,'The previous package unexpectedly found the host');
    await install(['brave','chrome']);
    assert.equal(reg('query',keys.at(-1)).status,0);
    entry=await ready(50000);
  }
  assert.ok(entry,'Brave must connect to the installed native host');
  const elapsed=Date.now()-start;
  await assert.rejects(lane.run('snapshot',{browserTab:entry.tabs.find(t=>t.title==='Brave test page').id},{}),/TAB_APPROVAL_REQUIRED/);
  const dest=await lane.run('set_value',{elementId:entry.id+':new-tab',value:url+'?next'}, {});
  const tab=dest.meta.opened;
  assert.equal(tab.browser,entry.id);
  const snap=await lane.run('snapshot',{browserTab:tab.id},{});
  assert.match(snap.text??snap.page??JSON.stringify(snap),/Statement April 4108/);
  const seen=JSON.parse(await readFile(paths.seenFile,'utf8'));
  console.log('BRAVE_OK',JSON.stringify({awaitedConnectionMs:elapsed,extraRegistration:old,apps:Object.keys(seen),existingTabGuard:true,extensionOnly:true,verified:true}));
}finally{
  lane?.close();
  if(browser&&browser.exitCode===null&&browser.signalCode===null)browser.kill();
  srv.close();
  for(const key of keys){
    if(reg('query',key).status===0){
      const r=reg('query',key,'/ve');
      assert.ok(r.stdout.includes(dir),'Only remove a registration created in this job');
      assert.equal(reg('delete',key,'/f').status,0);
    }
    assert.equal(reg('query',key).status,1);
  }
  console.log('EPHEMERAL_KEYS_GONE');
}
