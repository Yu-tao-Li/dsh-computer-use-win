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
// Test a locally built sample app in the disposable runner's workspace.
assert.equal(process.env.RUNNER_OS,'Windows');
const root = await mkdtemp(path.join(process.env.GITHUB_WORKSPACE, 'wizard-sample-'));
const executable = path.join(root, 'fixture.exe');
const expected = 'Local workspace file 中文';
await writeFile(path.join(root, 'project.txt'), expected, 'utf8');
// Track this fixture's lifetime, not a PID that Windows may reuse after close_window.
const lifetime = `using (var marker = new FileStream(System.Diagnostics.Process.GetCurrentProcess().Id + ".alive",
      FileMode.CreateNew, FileAccess.Write, FileShare.Read | FileShare.Delete, 1, FileOptions.DeleteOnClose))`;
const liveFixtures = async () => (await readdir(root)).filter(f => f.endsWith('.alive')).sort();
const source = String.raw`
using System;
using System.IO;
using System.Windows.Forms;
static class Fixture {
  [STAThread] public static void Main() {
    Environment.CurrentDirectory = AppDomain.CurrentDomain.BaseDirectory;
    File.WriteAllText("pid.txt",System.Diagnostics.Process.GetCurrentProcess().Id.ToString());
    var window = new Form { Text="CUWin Local Setup Example", Width=550, Height=260 };
    var review = new Button { Text="Inspect options", Left=20, Top=60, Width=190 };
    window.Controls.Add(review);
    var other = new Form { Text="CUWin Sample Notes", Width=450, Height=200 };
    other.Controls.Add(new Label { Text="Saved notes", Left=20,Top=20 });
    other.Show();
    review.Click += (sender, args) => {
      File.AppendAllText("phase.log","open;");
      window.BeginInvoke((Action)(() => {
        var answer=MessageBox.Show(window, "${process.env.WIZARD_TEXT.includes('exit')?'Do you want to exit setup?':'Keep personal settings?'}",
          "CUWin Example Setup",MessageBoxButtons.YesNo,MessageBoxIcon.Question);
        File.AppendAllText("phase.log","chosen;");
      }));
    };
    File.AppendAllText("phase.log","started;");
    ${lifetime}
    Application.Run(window);
  }
}
`;
const sourcePath = path.join(root, 'fixture.cs');
await writeFile(sourcePath, source);
const build = "Add-Type -Path $env:WCU_SOURCE -OutputAssembly $env:WCU_BINARY -OutputType WindowsApplication -ReferencedAssemblies System.Windows.Forms,System.Drawing";
execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', build], {
  windowsHide: true, env: {...process.env, WCU_SOURCE:sourcePath, WCU_BINARY:executable},
});

// Test only a user-opened sample window. Keep launch approvals completely separate.
const current=process.env.SURFACE==='current';
const desktop=startBackgroundDesktop();
await desktop.ready;
const stateFile=path.join(root,'desktop.json');
await writeFile(stateFile,JSON.stringify({name:desktop.name}));
// Only the worker starts with SW_HIDE. The GUI stays in the worker's private desktop and job.
await writeFile(path.join(root,'worker.mjs'),"import {spawn} from 'node:child_process'; const fixture=spawn(process.env.LOCAL_WIZ,[],{stdio:'ignore',windowsHide:false}); fixture.once('exit',c=>process.exitCode=c??1);");
process.env.LOCAL_WIZ=executable;
const sample=current?spawn(executable,[],{cwd:root,windowsHide:false,stdio:['pipe','ignore','inherit']}):spawn(ps,[...backgroundDesktopArgs(desktop.name),'-Executable',process.execPath,'-EntryPath',path.join(root,'worker.mjs')],{cwd:root,windowsHide:true,stdio:['pipe','ignore','inherit']});
sample.stdin.on('error',()=>{});
const client=new McpTestClient(process.execPath,['mcp/server.mjs'],{env:{...process.env,WCU_DSH_HOST:'1',WCU_BACKGROUND_FILE:stateFile,WCU_DATA_DIR:path.join(root,'data'),DSH_HOME:path.join(root,'dsh'),WCU_INDICATOR:'0',WCU_BROWSER_LANE:'off',WCU_WORK_MODE:'quiet'}});
const call=async (name,args={})=>{
  const res=await client.call('windows_computer_use_'+name,args);
  const t=res.content[0]?.text||'';
  if(!t.startsWith('{'))throw Error(name+' '+t.slice(0,220));
  return JSON.parse(t);
};
const notes=()=>readFile(path.join(root,'phase.log'),'utf8');
const findItem=async (target,q)=>{
  const observed=await call('find',{...target,query:q,ocrFallback:false});
  return observed.results?.find(o=>o.name===q||q==='No'&&o.automationId==='7');
};
const visibleWindow=async (pid,name)=>{
  for(let i=0;i<40;i++){
    const result=await call('list_windows');
    const w=result.windows?.find(v=>v.processId===pid&&v.name===name);
    if(w)return w;
    if(i===0||i===35)console.log('WINDOW_DIAG',JSON.stringify({matches:result.windows?.filter(w=>w.processId===pid).map(w=>[w.desktop,w.name?.startsWith("CUWin")]),counts:result.windows?.filter(w=>w.desktop==='background').length,err:result.hiddenDesktopError?.split(':')[0],keys:Object.keys(result),exit:sample.exitCode,notes:await notes().catch(()=>null)}));
    await delay(150);
  }
  throw Error('No matching local fixture '+name);
};
const selectKind=process.env.WIZARD_TEXT.includes('exit')?'confirm_exit':'confirm_choice';
try {
  await client.init();
  let pid;
  for(let i=0;i<60&&!pid;i++){
    try {pid=Number(await readFile(path.join(root,'pid.txt'),'utf8'));}catch(e){if(e.code!=='ENOENT') throw e;}
    if(!pid)await delay(100);
  }
  assert.ok(Number.isInteger(pid)&&pid>0);
  const app={processId:pid};
  const owner=await visibleWindow(app.processId,'CUWin Local Setup Example');
  console.log('SETUP_EXISTING_WINDOW',owner.desktop);
  assert.equal(owner.desktop==='background',!current);
  const other=await visibleWindow(app.processId,'CUWin Sample Notes');
  assert.equal(other.desktop==='background',!current);
  const target={nativeWindowHandle:owner.nativeWindowHandle};
  const button=await findItem(target,'Inspect options');assert.ok(button?.id);
  const invoked=await call('invoke',{...target,elementId:button.id,action:'default',fallbackClick:false});
  console.log('SETUP_OPEN',JSON.stringify({outcome:invoked.v7?.outcome,confirmed:invoked.verification,notice:invoked.verificationNote,hiddenBlocked:invoked.code,request:invoked.handoffSuspend}));
  assert.notEqual(invoked.handoffSuspend,true);
  const w=await visibleWindow(app.processId,'CUWin Example Setup');
  const dlg={nativeWindowHandle:w.nativeWindowHandle};
  console.log('VISIBLE_DIALOG',JSON.stringify({desktop:w.desktop,handleType:typeof w.nativeWindowHandle,positive:Number(w.nativeWindowHandle)>0,unique:w.nativeWindowHandle!==owner.nativeWindowHandle}));
  const first=performance.now();
  let missed=false;
  let tree;
  try { tree=await call('accessibility_tree',dlg); console.log('FRESH_READ_OK'); }
  catch(e) {
    missed=true;
    console.log('FIRST_READ',Math.round(performance.now()-first),e.message.slice(0,120));
    if (!/No top-level window matched/.test(e.message)) throw e;
    await delay(1200);
    const dlg2=await visibleWindow(app.processId,'CUWin Example Setup');
    assert.equal(dlg2.nativeWindowHandle,w.nativeWindowHandle);
    assert.equal(dlg2.desktop==='background',!current);
    tree=await call('accessibility_tree',dlg);
    console.log('SAME_WINDOW_AFTER_TTL',Math.round(performance.now()-first));
  }
  console.log('TREE_READ',JSON.stringify({kind:tree.nativeDialog?.kind,keys:Object.keys(tree)}));
  const no=await findItem(dlg,'No');
  if(!no?.id) console.log('NO_ITEM',JSON.stringify({kinds:tree.tree?.slice?.(0,3)?.map?.(w=>w.role)}));
  assert.ok(no?.id);
  assert.equal(await notes(),'started;open;');
  assert.equal((await liveFixtures()).length,1);
  const adjacent=await call('accessibility_tree',{nativeWindowHandle:other.nativeWindowHandle});
  console.log('READ_NEIGHBOR',Boolean(adjacent.tree),tree.desktop);
  assert.ok(adjacent.tree);
  assert.equal(tree.nativeDialog?.kind,selectKind);
  if(process.env.BUILD==='candidate')assert.equal(tree.desktop==='background',!current);
  // Let the original desktop listing expire while the application awaits a human decision.
  await delay(1200);
  const action={elementId:no.id,action:'default',fallbackClick:false};
  const direct=process.env.CHECK_MODE==='direct';
  const ans=direct?await call('invoke',{...dlg,...action}):await call('batch',{...dlg,steps:[{action:'invoke',arguments:action}],finalObservation:'none'});
  await delay(300);
  const receipt=await notes();
  const result=direct?ans:ans.steps?.[0]??ans;
  console.log('SETUP_CHOICE',JSON.stringify({mode:process.env.CHECK_MODE,kind:selectKind,desktop:w.desktop,detected:tree.nativeDialog?.kind,code:result.code,state:result.outcomeState,handoff:!!(ans.handoffSuspend||result.handoffSuspend),advice:result.error,receipt,live:(await liveFixtures()).length}).slice(0,550));
  assert.equal(receipt,'started;open;');
  assert.equal((await liveFixtures()).length,1);
  if(process.env.BUILD==='candidate') assert.equal(missed,false);
  if(current || (process.env.BUILD==='shipped' && direct)) {
    assert.ok(ans.handoffSuspend||result.handoffSuspend||ans.handoff);
    console.log(current?'VISIBLE_HANDOFF':'UNREACHABLE_HANDOFF',selectKind,process.env.CHECK_MODE);
  } else {
  assert.equal(result.code,'WCU_BACKGROUND_DESKTOP_LIMIT');
  assert.equal(result.outcomeState,'not_dispatched');
  assert.ok(!(ans.handoffSuspend||result.handoffSuspend||ans.handoff));
  assert.match(result.error,/do not repeat.*relaunch/i);
  }
} finally {
  const closed=once(client.child,'close');
  client.child.stdin.end();
  if(!await Promise.race([closed,delay(8000,null,{ref:false})]))client.close();
  sample.stdin.end();
  if(current && sample.exitCode===null) sample.kill();
  await desktop.dispose();
}
for(let n=0;n<40&&(await liveFixtures()).length;n++)await delay(100);
assert.deepEqual(await liveFixtures(),[]);
console.log('WIZARD_UNTOUCHED',selectKind,process.env.CHECK_MODE);
