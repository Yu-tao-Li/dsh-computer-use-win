import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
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
// Track this fixture's lifetime, not a PID that Windows may reuse after close_window.
const lifetime = `using (var marker = new FileStream(System.Diagnostics.Process.GetCurrentProcess().Id + ".alive",
      FileMode.CreateNew, FileAccess.Write, FileShare.Read | FileShare.Delete, 1, FileOptions.DeleteOnClose))`;
const liveFixtures = async () => (await readdir(root)).filter(f => f.endsWith('.alive')).sort();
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
    var changed = new Button { Text="Review draft", Left=215, Top=64, Width=185 };
    changed.Click += (sender, args) => File.AppendAllText("unexpected.txt","1");
    field.TextChanged += (sender, args) => { changed.Text="Send message"; };
    window.Controls.Add(changed);
    var inspect = new Button { Text="Preferences", Left=410, Top=64, Width=100 };
    inspect.Click += (sender, args) => window.BeginInvoke((Action)(() => {
      MessageBox.Show(window, "Keep personal settings?", "Setup options", MessageBoxButtons.YesNo, MessageBoxIcon.Question);
      File.WriteAllText("decision.txt", "answered");
    }));
    window.Controls.Add(inspect);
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
  const review=(await call('find',{...target,query:'Review draft',ocrFallback:false})).meta.results[0];
  assert.ok(review?.id);
  // A later foreground-only dialog step must reject the whole hidden plan.
  // A write would change this very same button's label to "Send message".
  const draft = {action:'set_value',target:{name:'Background text field',controlType:'Edit'},arguments:{value:'not sent'}};
  for (const [last,why] of [
    [{action:'bridge_wait_dialog',arguments:{expectedKind:'file_open',timeoutMs:250}},/WCU_BACKGROUND_DESKTOP_LIMIT.*bridge_wait_dialog/],
    [{action:'keypress',arguments:{keys:['Home'],dispatch:'background'}},/background_unavailable.*step 2/],
    [{action:'keypress',arguments:{keys:['a'],thenKeys:[['Home']],dispatch:'background'}},/thenKeys.*foreground/],
    [{...draft,arguments:{value:'<b>draft</b>',format:'html'}},/WCU_BACKGROUND_DESKTOP_LIMIT.*step 2.*set_value/],
    [{action:'click',target:draft.target,arguments:{clickCount:2}},/WCU_BACKGROUND_DESKTOP_LIMIT.*step 2.*click/],
    [{action:'keypress',arguments:{keys:['Tab'],dispatch:'foreground'}},/WCU_BACKGROUND_DESKTOP_LIMIT/],
    [{action:'focus',target:draft.target,arguments:{}},/WCU_BACKGROUND_DESKTOP_LIMIT.*step 2.*focus/],
    [{action:'scroll_until',target:draft.target,arguments:{}},/WCU_BACKGROUND_DESKTOP_LIMIT.*step 2.*within/],
    [{action:'click',target:draft.target,arguments:{dispatch:'foreground'}},/WCU_BACKGROUND_DESKTOP_LIMIT.*step 2.*click/],
    [{...draft,arguments:{value:'unchanged',commit:'blur'}},/WCU_BACKGROUND_DESKTOP_LIMIT.*foreground commit/]
  ]) await call('batch',{...target,steps:[draft,last],finalObservation:'none'},why);
  assert.equal((await call('find',{...target,query:'Review draft',ocrFallback:false})).meta.results[0]?.id,review.id);
  const {meta:filled}=await call('batch',{...target,steps:[
    {action:'set_value',target:{name:'Background text field',controlType:'Edit'},arguments:{value:'UIA 回读'}}
  ],readBackIds:['$step:1'],finalObservation:'none'});
  assert.equal(filled.readBack[0].value,'UIA 回读',JSON.stringify(filled.readBack));
  // The same UIA element changed from a preview to a commit action after the edit.
  await call('batch',{...target,steps:[{action:'invoke',arguments:{elementId:review.id,fallbackClick:false}}],finalObservation:'none'},/BATCH_SEPARATE_ACTION_REQUIRED/);
  await assert.rejects(readFile(path.join(root,'unexpected.txt')),{code:'ENOENT'});
  await call('set_value',{...target,elementId:filled.readBack[0].elementId,value:''});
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
  // WPF Edit peers have no child HWND. Accept exact ValuePattern readback only,
  // and prove an application-side rewrite stops the plan before the next field.
  const wpf = path.join(root,'fields.exe');
  const framework = path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319');
  await writeFile(wpf+'.cs', `
using System;
using System.IO;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
static class Fields {
  [STAThread] static void Main() {
    var panel = new StackPanel();
    foreach (var label in new[]{"Heading", "Details"}) {
      var box = new TextBox();
      AutomationProperties.SetName(box,label);
      box.TextChanged += (s,e) => {
        if (box.Text == "duplicate") {
          var extra = new TextBox();
          AutomationProperties.SetName(extra,"Det\\u200Eails");
          extra.TextChanged += (sender,args) => File.AppendAllText("fields.txt",extra.Text + Environment.NewLine);
          panel.Children.Add(extra);
        }
        if (box.Text == "rewrite") box.Text = "different";
        File.AppendAllText("fields.txt",box.Text + Environment.NewLine);
      };
      panel.Children.Add(box);
    }
    Action<string> log = line => File.AppendAllText("flow.log",line+Environment.NewLine);
    var compact = new CheckBox {Content="Compact labels"};
    compact.Checked += (s,e) => log("on");
    compact.Unchecked += (s,e) => log("off");
    panel.Children.Add(compact);
    var summary = new TextBlock {Text="Run A: 48 samples"};
    AutomationProperties.SetAutomationId(summary,"Summary");
    panel.Children.Add(summary);
    var progress = new ProgressBar {Minimum=0,Maximum=100,Height=15};
    AutomationProperties.SetName(progress,"Analysis progress");
    var trace = new Button {Content="View trace",IsEnabled=false};
    trace.Click += (s,e) => log("trace");
    var timer = new System.Windows.Threading.DispatcherTimer {Interval=TimeSpan.FromMilliseconds(1600)};
    timer.Tick += (s,e) => {timer.Stop();progress.Value=100;trace.IsEnabled=true;log("ready");};
    foreach (var area in new[]{"North","South"}) {
      var run = new Button {Content="Analyze"};
      run.Click += (s,e) => {log(area);summary.Text="Run B: 72 samples";progress.Value=25;timer.Start();};
      panel.Children.Add(new GroupBox {Header=area, Content=run});
    }
    panel.Children.Add(progress);
    panel.Children.Add(trace);
    var rows = new StackPanel();
    for (int i=1; i<=30; i++) {
      var row = new Button {Content="Report "+i};
      row.Click += (s,e) => log(((Button)s).Content.ToString());
      rows.Children.Add(row);
    }
    var viewer = new ScrollViewer {Height=112,Content=rows};
    AutomationProperties.SetName(viewer,"Documents");
    panel.Children.Add(viewer);
    ${lifetime}
      new Application().Run(new Window {Title="WPF form",Content=panel,Width=380,Height=510});
  }
}`);
  const refs = ['PresentationCore','WindowsBase','PresentationFramework','UIAutomationTypes']
    .map(n=>'/reference:'+path.join(framework,'WPF',n+'.dll'));
  execFileSync(path.join(framework,'csc.exe'),['/nologo','/target:winexe','/out:'+wpf,...refs,'/reference:System.Xaml.dll',wpf+'.cs'],{windowsHide:true});
  const launched = await call('launch_app',{target:wpf,workingDirectory:root,waitMs:2000});
  let form;
  for (let i=0; i<20 && !form; i++) {
    form=(await call('list_windows')).meta.windows.find(w=>w.processId===launched.meta.processId && w.name==='WPF form');
    if (!form) await delay(100);
  }
  assert.ok(form);
  const fill = (heading,details)=>({nativeWindowHandle:form.nativeWindowHandle,finalObservation:'none',
    steps:['Heading','Details'].map((name,i)=>({action:'set_value',target:{controlType:'Edit',name,exact:true},
      arguments:{value:i ? details : heading, fallbackType:false}})),readBackIds:['$step:1','$step:2']});
  const pair = (await call('batch',fill('Title','正文'))).meta;
  assert.deepEqual(pair.readBack.map(f=>[f.step,f.value]),[[1,'Title'],[2,'正文']]);
  assert.equal(pair.steps[0].v7,undefined);
  assert.ok(pair.steps[1].v7.pendingCommit.uncommittedCount>=2);
  const failed=await client.call('windows_computer_use_batch',fill('rewrite','MUST_NOT_RUN'));
  const err=JSON.parse(failed.content[0].text);
  assert.equal(failed.isError,true);
  assert.equal(err.stopReason,'unconfirmed');
  assert.equal(err.completed,0);
  assert.equal(err.steps[0].ok,false);
  // A field added by the first edit has a visually identical name. A literal
  // hit alone cannot prove uniqueness, even after earlier successful lookups.
  const duplicate=await client.call('windows_computer_use_batch',fill('duplicate','MUST_NOT_RUN'));
  const ambiguous=JSON.parse(duplicate.content[0].text);
  assert.equal(duplicate.isError,true);
  assert.equal(ambiguous.stopReason,'ambiguous');
  assert.equal(ambiguous.completed,1);
  assert.equal(ambiguous.steps[1].candidateCount,2);
  const events=await readFile(path.join(root,'fields.txt'),'utf8');
  assert.match(events,/different/);
  assert.doesNotMatch(events,/MUST_NOT_RUN/);
  // Do not use the tool's own status as the sole oracle. The app writes each
  // toggle, panel invocation, asynchronous completion and opened row to disk.
  const run = async (steps,readBackIds=[]) => (await call('batch',{
    nativeWindowHandle:form.nativeWindowHandle,steps,finalObservation:'none',timeoutMs:45000,
    ...(readBackIds.length ? {readBackIds} : {}),
  })).meta;
  const by = (controlType,name,within) => ({controlType,name,exact:true,...(within?{within}:{})});
  const invoke = target => ({action:'invoke',target,arguments:{fallbackClick:false}});
  const check = (target,options={}) => ({action:'expect',target,arguments:{read:true,...options}});
  const box=by('CheckBox','Compact labels');
  const onceOnly=[{...invoke(box),precondition:{targetState:'unchecked',onViolation:'skip_if_satisfied'}},check(box,{state:'checked'})];
  assert.equal((await run(onceOnly)).steps[1].items[0].toggleState,'On');
  assert.equal((await run(onceOnly)).steps[0].skipped,true);
  const trace=by('Button','View trace');
  const summary={controlType:'Text',automationId:'Summary'};
  const report=await run([
    check(summary,{count:1}),check(trace,{state:'disabled'}),
    invoke(by('Button','Analyze',by('Group','South'))),
    check(by('ProgressBar','Analysis progress'),{value:100,timeoutMs:8000}),
    check(trace,{state:'enabled',timeoutMs:3000}),invoke(trace),
  ],['$step:1']);
  assert.equal(report.steps[0].items[0].name,'Run A: 48 samples');
  assert.equal(report.steps[3].items[0].range.value,100);
  assert.equal(report.readBack[0].name,'Run B: 72 samples');
  // More than 25 matches outside the group must not consume its find budget.
  const south=by('Group','South');
  const absent=await run([
    check({name:'Report',controlType:'Button',within:south},{count:0}),
    check({name:'Report',within:south},{count:0}),
    check({name:'Analyze',within:south}),
    check(by('Pane','Documents'),{count:1}),
  ]);
  // WPF can expose both the button and a child Text with the same label.
  assert.equal(absent.steps[2].items.filter(x=>x.name==='Analyze' && x.controlType==='Button').length,1);
  const containerElementId=absent.steps[3].items[0].elementId;
  // UIA can enumerate clipped rows. A pinned pane must scroll before reporting a hit.
  const explicit=await run([{action:'scroll_until',target:by('Button','Report 8'),arguments:{containerElementId,maxScrolls:4}}]);
  assert.ok(explicit.steps[0].scrollsPerformed>0,JSON.stringify(explicit));
  const row=by('Button','Report 19',by('Pane','Documents'));
  const paged=await run([{action:'scroll_until',target:row,arguments:{maxScrolls:6}},invoke(row)]);
  assert.ok(paged.steps[0].scrollsPerformed>0 && paged.steps[0].scrollsPerformed<=6);
  assert.deepEqual((await readFile(path.join(root,'flow.log'),'utf8')).trim().split(/\r?\n/),['on','South','ready','trace','Report 19']);
  assert.deepEqual(await liveFixtures(), [other, reopened, launched].map(r => r.meta.processId+'.alive').sort());
  // A normal server routes between the user's desktop and the still-running hidden apps.
  // A dialog may open less than a second after its owner was located.
  await closeWorker();
  const stateFile = path.join(root, 'desktop.json');
  await writeFile(stateFile, JSON.stringify({name:owner.name}));
  client = new McpTestClient(process.execPath, [path.join(repo, 'mcp/server.mjs')], {
    env: {...process.env, WCU_BACKGROUND_FILE:stateFile, WCU_TEST_NO_TAKEOVER:'1', WCU_DSH_HOST:'1', WCU_WORK_MODE:'quiet', WCU_BROWSER_LANE:'off'},
  });
  await client.init();
  const setup = {nativeWindowHandle:newWindow.nativeWindowHandle};
  const inspect = (await call('find',{...setup,query:'Preferences',ocrFallback:false})).meta.results[0];
  await call('invoke',{...setup,elementId:inspect.id,fallbackClick:false});
  let dialog;
  for (let i=0; i<20 && !dialog; i++) {
    const {meta} = await call('list_windows');
    dialog = meta.windows.find(w=>w.processId===reopened.meta.processId && w.name==='Setup options');
    if (!dialog) await delay(100);
  }
  assert.equal(dialog?.desktop,'background');
  const dlg = {nativeWindowHandle:dialog.nativeWindowHandle};
  const view = (await call('accessibility_tree',dlg)).meta;
  assert.equal(view.nativeDialog?.kind,'confirm_choice');
  // Neither the last target nor the one-second window cache still identifies the dialog.
  await call('accessibility_tree',{nativeWindowHandle:twin.nativeWindowHandle});
  await delay(1100);
  const reply = await client.call('windows_computer_use_close_window',dlg);
  const blocked = JSON.parse(reply.content[0].text);
  assert.equal(blocked.code,'WCU_BACKGROUND_DESKTOP_LIMIT');
  assert.equal(reply.isError,true);
  assert.equal(blocked.outcomeState,'not_dispatched');
  assert.ok(!blocked.handoffSuspend && !blocked.handoff);
  await assert.rejects(readFile(path.join(root,'decision.txt')),{code:'ENOENT'});
  console.log(JSON.stringify({hiddenChoicePreserved:true,desktopBatchScenarios:true,nativeReads:replay.meta.observations,visualReads:drawn.meta.observations,restartedAppReads:fresh.meta.observations,preexistingCheckpointStopped:true,staleStatusStopped:true,wrongApplicationStopped:true}));
} finally {
  try { await closeWorker(); }
  finally { await owner.dispose(); }
}
for (let i=0; i<40 && (await liveFixtures()).length; i++) await delay(50);
assert.deepEqual(await liveFixtures(), [], 'Closing the desktop releases all three live application processes');
console.log(JSON.stringify({passed:true,launchOnPrivateDesktop:true,workspaceAndEnvironment:true,electronAppEnvironment:true,windowScreenshot:true,noPhysicalInput:true,reconnectPreservesDraft:true,processCleanup:true}));
