import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { McpTestClient } from './mcp-test-client.mjs';
import { backgroundDesktopArgs, startBackgroundDesktop } from '../mcp/background-desktop.mjs';

const repo = path.resolve(import.meta.dirname, '..');
const ps = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-background-desktop-'));
const executable = path.join(root, 'fixture.exe');
const expected = 'Local workspace file 中文';
await writeFile(path.join(root, 'project.txt'), expected, 'utf8');
const source = String.raw`
using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;
static class Fixture {
  [STAThread] public static void Main() {
    var window = new Form { Text="Wincu background desktop fixture", Width=550, Height=320, BackColor=Color.Magenta };
    var field = new TextBox { AccessibleName="Background text field", Left=20, Top=22, Width=380 };
    var button = new Button { Text="Background action", Left=20, Top=64, Width=180 };
    var status = new Label { Text="Ready", Name="saveStatus", Top=95, Left=20, Width=250 };
    window.Controls.Add(status);
    // Like most apps: editing clears an old "saved" message.
    field.TextChanged += (sender, args) => { status.Text="Ready"; };
    var font = new Font(FontFamily.GenericSansSerif,20,FontStyle.Bold);
    bool stored=false;
    window.Paint += (sender,args) => {
      args.Graphics.FillRectangle(Brushes.White,0,135,500,130);
      args.Graphics.DrawString("APPLY",font,Brushes.Black,50,148);
      args.Graphics.DrawString(stored?"STORED":"PENDING",font,Brushes.Black,50,211);
    };
    window.MouseClick += (sender,args) => {
      if(args.X>=45 && args.X<180 && args.Y>=140 && args.Y<199) {
        stored=true; File.AppendAllText("visual-clicks.txt","1"); window.Invalidate(); window.Update();
      }
    };
    button.Click += (sender, args) => {
      status.Text="Settings saved"; stored=field.Text!="from replay"; window.Invalidate(); window.Update();
      File.WriteAllText("result.txt", File.ReadAllText("project.txt") + "|" + field.Text + "|" +
        Environment.GetEnvironmentVariable("WCU_FIXTURE_WORKSPACE") + "|" +
        (Environment.GetEnvironmentVariable("ELECTRON_RUN_AS_NODE") ?? "app"));
    };
    window.Controls.Add(field);
    window.Controls.Add(button);
    window.ActiveControl = field;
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

const owner = startBackgroundDesktop();
const connect = () => new McpTestClient(ps, [...backgroundDesktopArgs(owner.name),
  '-Executable', process.execPath, '-EntryPath', path.join(repo, 'mcp/server.mjs')], {
  // DSH starts the server with ELECTRON_RUN_AS_NODE; apps launched here must
  // not inherit it, or Electron apps would start as Node with no window.
  env: {...process.env, WCU_TEST_CASE_DIR:path.join(root,'cases'), WCU_FIXTURE_WORKSPACE: 'inherited', WCU_BROWSER_LANE: 'off', WCU_IMAGE_MODE: 'inline', ELECTRON_RUN_AS_NODE: '1'},
});
let client;
async function closeWorker() {
  if (!client || client.child.exitCode !== null) return;
  const closed = once(client.child,'close');
  client.child.stdin.end();
  if (!await Promise.race([closed,delay(5000,undefined,{ref:false})])) {
    client.close();
    throw new Error('The background worker did not shut down: '+client.stderr);
  }
}
async function call(name,args,expectError) {
  const outcome = await client.call('windows_computer_use_' + name,args);
  if (expectError) {
    assert.equal(outcome.isError,true);
    assert.match(outcome.content[0].text,expectError);
    return;
  }
  assert.ok(!outcome.isError, outcome.content[0].text);
  return {meta:JSON.parse(outcome.content[0].text),parts:outcome.content};
}
let fixturePid;
try {
  await owner.ready;
  client = connect();
  await client.init();
  const {meta:health} = await call('health');
  assert.equal(health.desktopTarget,'background');
  assert.equal(health.sendInput,false);
  const {meta:launch} = await call('launch_app',{target:executable,workingDirectory:root});
  assert.equal(launch.launchMethod,'background-desktop');
  fixturePid=launch.processId;
  let fixture;
  for(let i=0; i<16 && !fixture; i++) {
    const {meta} = await call('list_windows');
    fixture=meta.windows.find(window=>window.processId===fixturePid && window.name==='Wincu background desktop fixture');
    if(!fixture) await delay(125);
  }
  assert.ok(fixture,'The launched app belongs to the background desktop');
  const target={nativeWindowHandle:fixture.nativeWindowHandle};
  await call('type_text',{...target,text:'background edit',method:'background'});
  const {meta:button}=await call('find',{...target,query:'Background action',ocrFallback:false});
  await call('invoke',{...target,elementId:button.results[0].id,fallbackClick:false});
  assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),expected+'|background edit|inherited|app');
  const steps=[{action:'set_value',name:'Background text field',controlType:'Edit',parameter:'message'},
    {action:'invoke',name:'Background action',controlType:'Button'},
    {action:'expect',name:'Settings saved',controlType:'Text',automationId:'saveStatus'}];
  const save=(name,steps)=>call('batch',{...target,testCase:{operation:'save',name,steps}});
  const recorded=await save('Native save',steps);
  assert.equal(recorded.meta.actionsReplayed,0);
  const visual=[{action:'clickText',name:'APPLY',region:[0,0.47,0.7,0.76]},
    {action:'expectText',name:'STORED',region:[0,0.72,0.75,0.98]}];
  const visualSaved=await save('Drawn control',visual);
  assert.equal(visualSaved.meta.actionsReplayed,0);
  const {meta:shot,parts}=await call('screenshot',target);
  assert.equal(shot.screenshot.method,'printwindow');
  assert.ok(parts.find(part=>part.type==='image' && part.mimeType==='image/png'));
  await call('screenshot',{scope:'desktop'},/WCU_BACKGROUND_DESKTOP_LIMIT/);
  await call('keypress',{...target,keys:['Ctrl','A']},/WCU_BACKGROUND_DESKTOP_LIMIT/);
  await call('screenshot',{nativeWindowHandle:2},/WCU_BACKGROUND_DESKTOP_WINDOW_UNAVAILABLE/);
  // DSH restarts MCP for tool and browser settings. Native application state
  // belongs to the desktop, so a fresh MCP worker must find the same draft.
  await closeWorker();
  assert.doesNotThrow(()=>process.kill(fixturePid,0));
  client = connect();
  await client.init();
  const {meta:afterReconnect} = await call('list_windows');
  assert.ok(afterReconnect.windows.some(window=>window.processId===fixturePid && window.nativeWindowHandle===target.nativeWindowHandle));
  await writeFile(path.join(root,'result.txt'),'waiting for reconnected worker');
  const {meta:reconnectedButton}=await call('find',{...target,query:'Background action',ocrFallback:false});
  await call('invoke',{...target,elementId:reconnectedButton.results[0].id,fallbackClick:false});
  // InvokePattern acknowledges dispatch. WinForms can write the result after
  // the UIA provider returns, particularly just after a worker reconnects.
  const resultFile = path.join(root,'result.txt');
  const expectedReconnect = expected+'|background edit|inherited|app';
  const resultDeadline = Date.now()+3000;
  let reconnectedResult;
  do {
    reconnectedResult = await readFile(resultFile,'utf8');
    if (reconnectedResult === expectedReconnect) break;
    await delay(40);
  } while (Date.now()<resultDeadline);
  assert.equal(reconnectedResult,expectedReconnect);
  const replay=await call('batch',{...target,testCase:{operation:'run',name:'Native save',values:{message:'from replay'}}});
  assert.equal(replay.meta.completed,3);
  assert.equal(replay.meta.observations.ocr,0);
  assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),expected+'|from replay|inherited|app');
  const drawn=await call('batch',{...target,testCase:{operation:'run',name:'Drawn control'}});
  assert.equal(drawn.meta.completed,2);
  assert.ok(drawn.meta.observations.ocr>=3);
  const already=await client.call('windows_computer_use_batch',{...target,testCase:{operation:'run',name:'Drawn control'}});
  assert.equal(JSON.parse(already.content[0].text).reason,'checkpointAlreadyPresent');
  assert.equal(await readFile(path.join(root,'visual-clicks.txt'),'utf8'),'1');
  // An unrelated executable can present the very same title, class and controls.
  const otherApp=path.join(root,'other.exe');
  await copyFile(executable,otherApp);
  const other=await call('launch_app',{target:otherApp,workingDirectory:root});
  let twin;
  for (let attempt=0;attempt<20 && !twin;attempt++) {
    const {meta}=await call('list_windows');
    twin=meta.windows.find(window=>window.processId===other.meta.processId && window.name===fixture.name);
    if (!twin) await delay(100);
  }
  assert.ok(twin);
  const wrong=await client.call('windows_computer_use_batch',{nativeWindowHandle:twin.nativeWindowHandle,testCase:{operation:'run',name:'Native save',values:{message:'wrong app'}}});
  assert.equal(JSON.parse(wrong.content[0].text).reason,'targetChanged');
  assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),expected+'|from replay|inherited|app');
  // The replay's "Settings saved" is still showing, and nothing before the
  // button clears it: the run stops instead of passing on the old message.
  await save('Native button only',steps.slice(1));
  await writeFile(path.join(root,'result.txt'),'not pressed');
  const stale=await client.call('windows_computer_use_batch',{...target,testCase:{operation:'run',name:'Native button only'}});
  assert.equal(JSON.parse(stale.content[0].text).reason,'checkpointAlreadyPresent');
  assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'not pressed');
  await call('close_window',target);
  const reopened=await call('launch_app',{target:executable,workingDirectory:root});
  assert.notEqual(reopened.meta.processId,fixturePid);
  let newWindow;
  for (let attempt=0;attempt<20 && !newWindow;attempt++) {
    const {meta}=await call('list_windows');
    newWindow=meta.windows.find(window=>window.processId===reopened.meta.processId && window.name===fixture.name);
    if (!newWindow) await delay(100);
  }
  assert.ok(newWindow);
  const fresh=await call('batch',{nativeWindowHandle:newWindow.nativeWindowHandle,testCase:{operation:'run',name:'Native save',values:{message:'after restarting app'}}});
  assert.equal(fresh.meta.completed,3);
  assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),expected+'|after restarting app|inherited|app');
  console.log(JSON.stringify({nativeReads:replay.meta.observations,visualReads:drawn.meta.observations,restartedAppReads:fresh.meta.observations,preexistingCheckpointStopped:true,staleStatusStopped:true,wrongApplicationStopped:true}));
} finally {
  try { await closeWorker(); }
  finally { await owner.dispose(); }
}
assert.throws(()=>process.kill(fixturePid,0),/ESRCH/,'Closing the desktop releases its application processes');
console.log(JSON.stringify({passed:true,launchOnPrivateDesktop:true,workspaceAndEnvironment:true,electronAppEnvironment:true,windowScreenshot:true,noPhysicalInput:true,reconnectPreservesDraft:true,processCleanup:true}));
