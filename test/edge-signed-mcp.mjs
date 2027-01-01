import {McpTestClient} from './mcp-test-client.mjs';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {appendFileSync,mkdtempSync,existsSync,readFileSync,readdirSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import path from 'node:path';
import http from 'node:http';
const mode=process.env.FIXTURE;
const limited=mode==='limited' && process.env.FIXTURE_ROLE==='elevated';
const record=x=>appendFileSync('checks-'+process.env.FIXTURE_ROLE+'.jsonl',JSON.stringify(x)+'\n');
let stage='start';
record({started:true,mode,electron:process.versions.electron,arch:process.arch});
const root=mkdtempSync(path.join(process.env.LOCALAPPDATA,'Edge private 中文 & test '));
const web=http.createServer((req,res)=>{
 res.setHeader('Content-Type','text/html; charset=utf-8');
 res.end('<title>Local form</title><input aria-label="FixtureInput"><button onclick="document.querySelector(\'h1\').textContent=document.querySelector(\'input\').value">ConfirmFixture</button><h1>Pending</h1><p id="signal"></p><script>document.getElementById("signal").innerText=navigator.webdriver?"AutomationFlagYes":"AutomationFlagNo"</script>');
});
const alive=pid=>{try{process.kill(pid,0);return true;}catch{return false;}};
function id(text,label) {
 const line=text.split('\n').find(l=>l.includes(label)&&/\[t\w+:\d+\]/.test(l));
 assert.ok(line,'missing fixture element '+label+' in '+text.slice(-360));
 return /\[(t\w+:\d+)\]/.exec(line)[1];
}
async function trial(keep,headless){
 const dir=path.join(root,'test-'+keep+'-'+headless);
 const env={...process.env,ELECTRON_RUN_AS_NODE:'1',WCU_DSH_HOST:'1',WCU_IMAGE_MODE:'file',WCU_COMPUTER_USE_ENABLED:'1',WCU_BROWSER_ENABLED:'1',WCU_BROWSER_APP:'edge',WCU_BROWSER_PROFILE:dir,WCU_BROWSER_HEADLESS:headless,WCU_BROWSER_SIGNIN:keep,WCU_BROWSER_ATTACH_USER:'0',WCU_TEST_NO_TAKEOVER:'1',WCU_INDICATOR:'0'};
 const repo=mode==='published'?path.join(process.env.RUNNER_TEMP,'official-edge-baseline','package'):path.join(process.cwd(),mode);
 const client=new McpTestClient(process.env.FIXTURE_DESKTOP,['--expose-internals',path.join(repo,'mcp/server.mjs')],{env,cwd:repo});
 const call=async(name,args)=>{
  stage=name;
  const r=await client.call('windows_computer_use_'+name,args);
  assert.ok(!r.isError,name+' '+(r.content?.[0]?.text||'').slice(0,320));
  if(name==='screenshot'){
   const meta=JSON.parse(r.content[0].text);
   const image=meta.screenshot??meta;
   assert.ok(image.delivery==='file'&&image.path,'screenshot expected, got '+Object.keys(meta).join(','));
   assert.equal(path.dirname(image.path),path.join(process.env.TEMP,'dsh-wcu-browser-screenshots'));
   const shot=readFileSync(image.path);
   assert.equal(shot.length,image.bytes);
   assert.match(shot.subarray(0,4).toString('hex'),/^(89504e47|ffd8ff)/);
   return shot.length>200;
  }
  return {meta:JSON.parse(r.content[0].text),text:r.content[1]?.text||''};
 };
 let pid;
 try {
  client.child.stdin.on('error',e=>record({mode,stdin:e.code==='EPIPE'?'EPIPE':'error'}));
  stage='init'; await client.init();
  const start=Date.now();
  record({initialized:true,mode,headless,keep});
  const created=await call('set_value',{elementId:'new-tab',value:'http://127.0.0.1:'+web.address().port+'/'});
  const ms=Date.now()-start, browserTab=created.meta.opened.id;
  record({opened:true,mode,ms,headless,keep});
  const listed=await call('list_windows',{});
  const b=listed.meta.browserLane.browsers.find(e=>e.source==='agent'&&e.tabs.some(tab=>tab.id===browserTab));
  pid=b?.processId;
  assert.ok(Number.isInteger(pid)&&pid>0&&alive(pid));
  stage='ownership'; const child=JSON.parse(execFileSync(process.env.FIXTURE_PS,['-NoProfile','-NonInteractive','-File','test/edge-child-info.ps1','-BrowserPid',String(pid),'-TestRoot',dir],{encoding:'utf8'}));
  record({mode,keep,headless,actual:child});
  assert.equal(child.uiAccess,0);
  assert.ok(child.low>0);assert.equal(child.renderers,child.low);
  if(process.env.FIXTURE_ROLE==='elevated'&&mode==='current')throw Error('unexpected baseline success');
  assert.equal(child.elevated,0);
  assert.equal(child.il,8192);
  assert.equal(child.admin,false);
  assert.equal(child.primary,true);
  assert.equal(child.restricted,true);
  assert.equal(child.sameUserSession,true);
  assert.equal(child.ownerMatches,true);
  assert.equal(child.headless,headless==='1');
  assert.equal(child.declared,limited);
  assert.equal(child.twoHandles,limited);
  // Type labels are a separate observation; the parent-derived restricted account retains label 2.
  assert.equal(child.type,limited?2:3);
  stage='transport'; const table=execFileSync('netstat.exe',['-ano','-p','TCP'],{encoding:'utf8'});
  const tcp=table.split(/\r?\n/).filter(s=>s.includes('LISTENING')&&s.trim().split(/\s+/).at(-1)===String(pid)).length;
  assert.equal(tcp,0);
  const markers=readdirSync(dir,{recursive:true}).filter(name=>path.basename(name)==='DevToolsActivePort');
  if(keep==='1'){
    assert.equal(markers.length,1);
    assert.match(readFileSync(path.join(dir,markers[0]),'utf8'),/^0\n\/devtools\/pipe\//);
  }else assert.equal(markers.length,0);
  const first=await call('accessibility_tree',{browserTab});
  assert.ok(first.text.includes('AutomationFlag'));
  record({mode,headless,keep,flag:first.text.includes('AutomationFlagYes'),bar:child.bar,visible:child.window,low:child.low,renderers:child.renderers,denied:child.queryErrors});
  const input=await call('set_value',{elementId:id(first.text,'FixtureInput'),value:'OwnedInputOK'});
  assert.equal(input.meta.verifyValue,'OwnedInputOK');
  const second=await call('accessibility_tree',{browserTab});
  await call('click',{elementId:id(second.text,'ConfirmFixture')});
  const after=await call('accessibility_tree',{browserTab});
  assert.ok(after.text.split('\n').some(l=>l.includes('heading')&&l.includes('OwnedInputOK')));
  assert.ok(await call('screenshot',{browserTab}));
  record({mode,headless,keep,ms,child,tcp,markers:markers.length,form:true,screenshot:true});
 }finally{
  client.child.stdin.end();
  for(let i=0;i<180&&client.child.exitCode===null&&client.child.signalCode===null;i++)await delay(100);
  if(client.child.exitCode===null&&client.child.signalCode===null){client.close();throw Error('server did not exit normally');}
 }
 for(let i=0;i<80&&alive(pid);i++)await delay(100);
 assert.equal(alive(pid),false);
 record({released:true,mode,headless,keep});
}
await new Promise(resolve=>web.listen(0,'127.0.0.1',resolve));
try {
 for(const [keep,headless] of (mode==='current'?[['1','0'],['0','0']]:[['1','0'],['0','0'],['1','1'],['0','1']])){
  try{await trial(keep,headless)}
  catch(e){
   const msg=String(e?.message??'');
   const code=msg.match(/exited during startup \((?:code )?(\d+)\)/)?.[1];
   const lane=msg.includes('BROWSER_LANE_UNAVAILABLE');
   const signature=lane&&stage==='set_value'&&code==='0'&&msg.includes('Microsoft Edge');
   const reason=/[Tt]ime(?:out|d out)/.test(msg)?'timeout':msg.includes('MCP exited')?'mcp-exit':msg.includes('missing fixture')?'missing-control':e.code==='ERR_ASSERTION'?'assert':'error';
   const details = {limitedFailed:msg.includes('EDGE_STANDARD_USER_REQUIRED'),line:e.stack.match(/edge-account-mcp\.mjs:(\d+)/)?.[1],errorType:e.constructor?.name?.slice(0,24),version:msg.includes('getVersion'),timeout:msg.includes('did not answer'),pipe:msg.includes('pipe'),disconnected:msg.includes('DISCONNECTED'),process:msg.includes('exited')};
   record({mode,headless,keep,stage,code:code??null,lane,signature,reason,details});
   if(!signature||process.env.FIXTURE_ROLE!=='elevated'||mode==='limited')process.exitCode=1;
  }
 }
}
finally {web.closeAllConnections();web.close();}
