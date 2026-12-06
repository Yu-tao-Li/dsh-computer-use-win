// Optional Windows acceptance test. Uses an isolated Windows desktop and real local model weights.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,readFile,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {McpTestClient} from './mcp-test-client.mjs';
import {backgroundDesktopArgs,startBackgroundDesktop} from '../mcp/background-desktop.mjs';

const repo=path.resolve(import.meta.dirname,'..');
const ps=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
const root=await mkdtemp(path.join(os.tmpdir(),'wcu-vision-live-'));
const source=path.join(root,'toolbar.cs'), exe=path.join(root,'toolbar.exe');
await writeFile(source,String.raw`
using System;
using System.IO;
using System.Drawing;
using System.Windows.Forms;
class Toolbar : Form {
  readonly string[] Names={"search","settings","delete","play","undo","redo"};
  readonly string[] Icons={"\ue721","\ue713","\ue74d","\ue768","\ue7a7","\ue7a6"};
  string chosen="", lastCommand="";
  bool drawn=true;
  bool animate=false;
  int animationFrame;
  readonly Timer timer=new Timer();
  Toolbar() {
    Text="Wincu visual fixture"; FormBorderStyle=FormBorderStyle.None; ClientSize=new Size(700,380);
    StartPosition=FormStartPosition.Manual; Location=new Point(80,90); DoubleBuffered=true;
    Controls.Add(new Button {Text="Export",Location=new Point(550,23),Size=new Size(95,32)});
    timer.Interval=60; timer.Tick+=(s,e)=>{
      if(animate) { animationFrame++; Invalidate(new Rectangle(66,265,72,30)); }
      if(!File.Exists("command.txt")) return;
      string cmd; try { cmd=File.ReadAllText("command.txt"); } catch(IOException) { return; }
      if(cmd==lastCommand || cmd=="") return;
      lastCommand=cmd;
      if(cmd=="move") Left+=40;
      if(cmd=="swap") { Array.Reverse(Names,4,2); Array.Reverse(Icons,4,2); drawn=true; }
      if(cmd=="animate") animate=true;
      Refresh(); File.WriteAllText("ack.txt",cmd);
    }; timer.Start();
  }
  protected override void OnPaint(PaintEventArgs e) {
    var g=e.Graphics; g.Clear(Color.FromArgb(246,248,251));
    using(var title=new Font("Segoe UI",22,FontStyle.Bold,GraphicsUnit.Pixel))
    using(var text=new Font("Segoe UI",17,GraphicsUnit.Pixel))
    using(var icons=new Font("Segoe MDL2 Assets",28,GraphicsUnit.Pixel))
    using(var center=new StringFormat { Alignment=StringAlignment.Center,LineAlignment=StringAlignment.Center }) {
      g.DrawString("Files", title, Brushes.Black, 24,18);
      g.FillRectangle(Brushes.White,22,65,656,62);g.DrawRectangle(Pens.Silver,22,65,656,62);
      for(int i=0;i<Icons.Length;i++) g.DrawString(Icons[i],icons,Brushes.Black,new RectangleF(42+70*i,70,52,52),center);
      g.FillRectangle(Brushes.White,22,145,656,204);g.DrawRectangle(Pens.Silver,22,145,656,204);
      g.DrawString("Recent files",text,Brushes.Black,44,170);
      g.DrawString(chosen=="" || chosen=="undo" || chosen=="redo" ? "Meeting schedule" : chosen,text,Brushes.Black,56,220);
      if(drawn) g.FillRectangle(Brushes.OrangeRed,504,222,56,42);
      if(animate) {
        using(var color=new SolidBrush(Color.FromArgb(animationFrame%256,120,220)))
          g.FillRectangle(color,66,265,72,30);
      }
    }
  }
  protected override void OnMouseUp(MouseEventArgs e) {
    base.OnMouseUp(e);
    File.WriteAllText("point.txt",e.X+","+e.Y);
    for(int i=0;i<Names.Length;i++) if(new Rectangle(42+70*i,70,52,52).Contains(e.Location)) {
      chosen=Names[i]; if(chosen=="undo") drawn=false; if(chosen=="redo") drawn=true;
      Refresh(); File.WriteAllText("clicked.txt",chosen);
    }
  }
  [STAThread] static void Main(){Application.Run(new Toolbar());}
}`);
execFileSync(ps,['-NoProfile','-NonInteractive','-Command',
  'Add-Type -Path $env:WCU_SOURCE -OutputAssembly $env:WCU_EXE -OutputType WindowsApplication -ReferencedAssemblies System.Windows.Forms,System.Drawing'],
  {windowsHide:true,env:{...process.env,WCU_SOURCE:source,WCU_EXE:exe}});
const owner=startBackgroundDesktop();
let client;
const call=async(name,args={})=>{
  const raw=await client.call('windows_computer_use_'+name,args);
  if (raw.isError) throw new Error(raw.content[0].text);
  return JSON.parse(raw.content[0].text);
};
try {
  await owner.ready;
  client=new McpTestClient(ps,[...backgroundDesktopArgs(owner.name),'-Executable',process.execPath,'-EntryPath',process.env.WCU_TEST_MCP_SERVER || path.join(repo,'mcp/server.mjs')],{
    env:{...process.env,WCU_IMAGE_MODE:'file',WCU_BROWSER_LANE:'off',WCU_SETTINGS_JSON:JSON.stringify({visualControlsEnabled:true,visualPython:process.env.WCU_VISION_PYTHON,progressOverlayEnabled:false,indicatorEnabled:false})}});
  await client.init();
  const health=await call('health');
  assert.equal(health.sendInput,false);
  const launch=await call('launch_app',{target:exe,workingDirectory:root});
  let win;
  for (let i=0;i<40&&!win;i++) {
    win=(await call('list_windows')).windows.find(w=>w.name==='Wincu visual fixture');
    if (!win) await delay(150);
  }
  assert.ok(win,'Fixture appears on isolated desktop');
  const target={nativeWindowHandle:win.nativeWindowHandle};
  const shot=await call('screenshot',target);
  assert.ok(shot.screenshot?.path);
  const start=Date.now();
  const visualRegion=[0,0,1,0.75];
  const observe=async(action='accessibility_tree',crop={visualRegion})=>{
    const deadline=Date.now()+180000;
    do {
      const seen=await call(action,{...target,detailLevel:'full',...crop});
      if(seen.vision?.status==='ready') return seen;
      assert.ok(['loading','busy'].includes(seen.vision?.status),JSON.stringify(seen.vision ?? seen).slice(0,1200));
      await delay(700);
    } while(Date.now()<deadline);
    assert.fail('Local model did not finish in time');
  };
  const expected=[['settings',/settings|gear|preferences/i],['search',/search|magnif|\bfind\b/i],['delete',/trash|delete|recycle|remove/i],['play',/\bplay\b|\bstart\b/i]];
  const clicks=[];
  const automatic=await observe('snapshot',{includeScreenshot:false});
  assert.ok(automatic.tree.children.some(n=>n.source==='vision'),'A sparse UIA window automatically receives visual controls');
  const baseline=await call('snapshot',{...target,vision:false,includeScreenshot:false});
  assert.equal(baseline.vision,undefined);
  assert.ok(!JSON.stringify(baseline.tree).toLowerCase().includes('undo'),'UIA alone cannot name Undo');
  const initial=await observe();
  for (const [name,pattern] of expected) {
    const observation=clicks.length ? await observe() : initial;
    const added=observation.tree.children.filter(n=>n.source==='vision');
    const icon=added.find(n=>pattern.test(n.name));
    assert.ok(icon,'Missing '+name+' among '+JSON.stringify(added.map(n=>n.name)));
    const details=await call('element_info',{...target,elementId:icon.id});
    assert.equal(details.element.name,icon.name);
    if (!clicks.length) {
      const found=await call('find',{...target,visualRegion,query:icon.name});
      assert.ok(found.results.some(row=>row.id===icon.id && row.source==='vision'),'find can resolve the caption to the cached control ID');
    }
    const delivery=await call('click',{...target,elementId:icon.id});
    let clicked;
    for(let i=0;i<20;i++){
      clicked=await readFile(path.join(root,'clicked.txt'),'utf8').catch(()=>null);
      if(clicked===name) break;
      await delay(100);
    }
    const point=await readFile(path.join(root,'point.txt'),'utf8').catch(()=>null);
    assert.equal(clicked,name,'Custom button delivery: '+JSON.stringify({point,icon,delivery,bounds:shot.screenshot.bounds}));
    clicks.push({name,caption:icon.name,point});
  }
  const command=async value=>{
    await writeFile(path.join(root,'command.txt'),value);
    for(let i=0;i<40;i++){
      if(await readFile(path.join(root,'ack.txt'),'utf8').catch(()=>null)===value) return;
      await delay(80);
    }
    assert.fail('Fixture did not acknowledge '+value);
  };
  const inspect=()=>observe('snapshot',{vision:true,includeScreenshot:false});
  const selectUndo=async seen=>{
    assert.equal(seen.screenshot,undefined);
    assert.ok(!seen.vision.candidates.some(c=>c.name==='Export'),'Native Export button takes precedence over vision and OCR');
    const targets=seen.vision.candidates.filter(c=>c.source==='vision' && /^undo$/i.test(c.name));
    if(targets.length!==1) assert.fail(JSON.stringify({fixtureScreenshot:(await call('screenshot',target)).screenshot.path,candidates:seen.vision.candidates}));
    assert.ok(['windowsGlyph','caption'].includes(targets[0].labelSource));
    return targets[0];
  };
  const canvasPixel=async()=>{
    const image=(await call('screenshot',target)).screenshot;
    return execFileSync(ps,['-NoProfile','-NonInteractive','-Command',
      'Add-Type -AssemblyName System.Drawing; $b=[Drawing.Bitmap]::new($env:WCU_FIXTURE_PNG); try {$p=$b.GetPixel([int]($b.Width*530/700),[int]($b.Height*242/380)); "$($p.R),$($p.G),$($p.B)"} finally {$b.Dispose()}'],
      {encoding:'utf8',windowsHide:true,env:{...process.env,WCU_FIXTURE_PNG:image.path}}).trim();
  };
  const before=await canvasPixel();
  assert.equal(before,'255,69,0');
  const obsolete=await selectUndo(await inspect());
  const undo=await selectUndo(await inspect());
  await assert.rejects(call('click',{...target,elementId:obsolete.id}),/WCU_VISUAL_STALE/);
  await assert.rejects(call('click',{...target,elementId:undo.id,dispatch:'foreground'}),/WCU_BACKGROUND_DESKTOP_LIMIT/);
  await command('move');
  await call('click',{...target,elementId:undo.id});
  assert.equal(await canvasPixel(),'255,255,255','Undo removed the rectangle after the window moved');
  const beforeSwap=await selectUndo(await inspect());
  await command('swap');
  await assert.rejects(call('click',{...target,elementId:beforeSwap.id}),/WCU_VISUAL_STALE/);
  assert.equal(await canvasPixel(),before,'Reordered toolbar refused the old ID without changing the drawing');
  const newUndo=await selectUndo(await inspect());
  await command('animate');
  await delay(120);
  await call('click',{...target,elementId:newUndo.id});
  assert.equal(await canvasPixel(),'255,255,255','Undo at the new position still removes the drawing while the other side animates');
  console.log(JSON.stringify({passed:true,device:initial.vision.device,elapsedMs:Date.now()-start,nativeNodes:initial.nodeCount,
    visualCount:initial.tree.children.filter(n=>n.source==='vision').length,ocrCount:initial.tree.children.filter(n=>n.source==='ocr').length,
    clicks,automaticSnapshot:true,croppedTree:true,findByCaption:true,undoAfterMove:true,undoAfterSwap:true,undoLabelSource:undo.labelSource,canvasPixels:[before,'255,255,255'],
    oldIdRejected:true,animatedWindowClick:true,noPhysicalInput:true,fixture:root,actualScreenshot:shot.screenshot.path,processId:launch.processId}));
} finally {
  try {
    if(client && client.child.exitCode===null){const closed=once(client.child,'close');client.child.stdin.end();await Promise.race([closed,delay(6000,undefined,{ref:false})]);if(client.child.exitCode===null)client.close();}
  } finally {await owner.dispose();}
}
