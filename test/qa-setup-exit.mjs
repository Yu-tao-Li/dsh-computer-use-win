import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { McpTestClient } from './mcp-test-client.mjs';
import { backgroundDesktopArgs, startBackgroundDesktop } from '../mcp/background-desktop.mjs';

const repo = path.resolve(import.meta.dirname, '..');
const ps = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
assert.equal(process.env.RUNNER_OS,'Windows');
assert.equal(process.env.GITHUB_ACTIONS,'true');
const root=await mkdtemp(path.join(process.env.RUNNER_TEMP,'nsis-exit-'));
const executable=process.env.NOTEPAD_WIZARD;
assert.equal(path.basename(executable),'npp.8.9.9.1.Installer.x64.exe');
const current=process.env.SURFACE==='current';
const desktop=startBackgroundDesktop();
await desktop.ready;
const stateFile=path.join(root,'desktop.json');
await writeFile(stateFile,JSON.stringify({name:desktop.name}));
// Only the worker starts with SW_HIDE. The GUI stays in the worker's private desktop and job.
await writeFile(path.join(root,'worker.mjs'),"import {spawn} from 'node:child_process'; import{writeFileSync}from'node:fs';const fixture=spawn(process.env.LOCAL_WIZ,[],{stdio:'ignore',windowsHide:false}); writeFileSync(process.env.LOG_PID,String(fixture.pid));fixture.once('exit',c=>process.exitCode=c??1);");
process.env.LOCAL_WIZ=executable;
process.env.LOG_PID=path.join(root,'pid.txt');
const sample=current?spawn(executable,[],{cwd:root,windowsHide:false,stdio:['pipe','ignore','inherit']}):spawn(ps,[...backgroundDesktopArgs(desktop.name),'-Executable',process.execPath,'-EntryPath',path.join(root,'worker.mjs')],{cwd:root,windowsHide:true,stdio:['pipe','ignore','inherit']});
sample.stdin.on('error',()=>{});
const client=new McpTestClient(process.execPath,['mcp/server.mjs'],{env:{...process.env,WCU_DSH_HOST:'1',WCU_BACKGROUND_FILE:stateFile,WCU_DATA_DIR:path.join(root,'data'),DSH_HOME:path.join(root,'dsh'),WCU_INDICATOR:'0',WCU_BROWSER_LANE:'off',WCU_WORK_MODE:'quiet'}});
const call=async (name,args={})=>{
  const res=await client.call('windows_computer_use_'+name,args);
  const t=res.content[0]?.text||'';
  if(!t.startsWith('{'))throw Error(name+' '+t.slice(0,220));
  return JSON.parse(t);
};
let pid;
const same = (x,y) => String(x.nativeWindowHandle)===String(y.nativeWindowHandle);
const target = x=>({nativeWindowHandle:x.nativeWindowHandle});
const windows = async ()=>(await call('list_windows')).windows.filter(w=>w.processId===pid);
const describe=w=>({n:w.name?.slice(0,68),desktop:w.desktop,disabled:w.disabled});
async function waitWindow(predicate,label) {
  let seen=[];
  for(let i=0;i<30;i++){
    seen=await windows();
    const w=seen.find(predicate);
    if(w){
      assert.equal(w.desktop==='background',!current);
      console.log(label,JSON.stringify(describe(w)));
      return w;
    }
    await delay(180);
  }
  throw Error('Missing '+label+' '+JSON.stringify(seen.map(describe)));
}
const treeFor=w=>call('accessibility_tree',target(w));
const lookup=async(w,q,id)=>{
  const found=await call('find',{...target(w),query:q,ocrFallback:false});
  const m=found.results?.find(r=>r.name?.replaceAll('&','').trim()===q && (r.automationId==null||String(r.automationId)===String(id)));
  if(!m?.id)console.log('ITEM',q,JSON.stringify(found.results?.slice(0,5).map(r=>[r.name?.slice(0,32),r.role,r.automationId])));
  assert.ok(m?.id,'Expected exact button '+q);
  return {elementId:m.id,action:'default',fallbackClick:false};
};
const push=async(w,a)=>call('invoke',{...target(w),...a});
const isSetup=w=>/Notepad\+\+/i.test(w.name);
try {
  await client.init();
  if(current)pid=sample.pid;
  else for(let i=0;i<80&&!pid;i++){
    try {pid=Number(await readFile(process.env.LOG_PID,'utf8'));} catch(e){if(e.code!=='ENOENT')throw e;}
    if(!pid)await delay(150);
  }
  assert.ok(Number.isInteger(pid)&&pid>0);
  const first=await waitWindow(w=>/Installer Language/i.test(w.name)||isSetup(w),'FIRST');
  if(/Installer Language/i.test(first.name)){
    const language=await push(first,await lookup(first,'OK',1));
    console.log('LANGUAGE',language.code,language.verification);
    assert.ok(!language.handoffSuspend);
  }
  const setup=await waitWindow(w=>isSetup(w)&&/Setup/i.test(w.name),'SETUP');
  let initial;
  try { initial=await treeFor(setup); }
  catch(e) {
    if(process.env.BUILD!=='shipped'|| !/No top-level window matched/.test(e.message))throw e;
    console.log('FIRST_READ_MISSED_SETUP');
    await delay(1200);
    const after=await waitWindow(w=>same(w,setup),'SAME');
    initial=await treeFor(after);
  }
  const onWelcome=JSON.stringify(initial.tree).includes('Welcome');
  console.log('WELCOME',onWelcome);
  assert.ok(onWelcome, 'Stop unless on the initial Welcome page');
  const cancel=await push(setup,await lookup(setup,'Cancel',2));
  console.log('CANCEL',cancel.code,cancel.verification,!!cancel.handoffSuspend);
  const dialog=await waitWindow(w=>!same(w,setup)&&isSetup(w),'QUESTION');
  let tree,stale=false;
  try{tree=await treeFor(dialog);}
  catch(e){
    if(!/No top-level window matched/.test(e.message)) throw e;
    stale=true;
    console.log('FIRST_READ_MISSED');
    if(process.env.BUILD==='candidate')throw e;
    await delay(1200);
    const again=await waitWindow(w=>same(w,dialog),'SAME');
    tree=await treeFor(again);
  }
  const kind=tree.nativeDialog?.kind;
  console.log('PROMPT',kind,tree.desktop);
  assert.ok(['confirm_choice','confirm_exit'].includes(kind));
  const no=await lookup(dialog,'No',7);
  const interleaved=process.env.SEQUENCE==='owner';
  if(interleaved) {
    const neighbor=await treeFor(setup);
    assert.ok(neighbor.tree);
    console.log('OWNER_READ',JSON.stringify({containsId:JSON.stringify(neighbor).includes(no.elementId),sameRequest:same(setup,dialog),owner:setup.nativeWindowHandle,prompt:dialog.nativeWindowHandle,ownerRoot:neighbor.windowObservation?.hwnd,childRoot:tree.windowObservation?.hwnd}));
  }
  await delay(1250);
  let result;
  try { result=await push(dialog,no); }
  catch (e) {
    if(!/ELEMENT_STALE: Element belongs to a different target/.test(e.message))throw e;
    console.log('REFUSAL',interleaved,'ELEMENT_STALE');
    if(!interleaved)throw e;
    const stillThere=await windows();
    assert.ok(stillThere.some(w=>same(w,dialog)) && stillThere.some(w=>same(w,setup)));
    const observed=await treeFor(dialog);
    assert.equal(observed.nativeDialog?.kind,kind);
    const fresh=await lookup(dialog,'No',7);
    console.log('REFRESH',JSON.stringify({sameNoId:fresh.elementId===no.elementId,kind,desktop:observed.desktop}));
    await delay(1250);
    result=await push(dialog,fresh);
  }
  const handoff=!!(result.handoffSuspend||result.handoff);
  console.log('EXIT_RESULT',JSON.stringify({stale,current,kind,code:result.code,outcome:result.outcomeState,handoff}));
  await delay(300);
  const after=await windows();
  assert.ok(after.some(w=>same(w,setup)), 'Owner must remain open');
  assert.ok(after.some(w=>same(w,dialog)), 'Exit prompt must still be unanswered');
  const alive=execFileSync(ps,['-NoProfile','-NonInteractive','-Command','@(Get-Process -Name npp.8.9.9.1.Installer.x64 -ErrorAction Stop).Count'],{encoding:'utf8'}).trim();
  assert.equal(alive,'1');
  if(current)assert.ok(handoff);
  if(!current && process.env.BUILD==='candidate'){
    assert.equal(result.code,'WCU_BACKGROUND_DESKTOP_LIMIT');
    assert.equal(result.outcomeState,'not_dispatched');
    assert.equal(handoff,false);
  }
  console.log('EXIT_UNANSWERED',JSON.stringify({sameOwner:true,sameDialog:true,instances:1,desktop:dialog.desktop,exit:true}));
} finally {
  const closed=once(client.child,'close');
  client.child.stdin.end();
  if(!await Promise.race([closed,delay(8000,null,{ref:false})]))client.close();
  if(current && sample.exitCode===null) sample.kill();
  sample.stdin.end();
  await desktop.dispose();
}
