// Real Win32 overlay/hook and event objects; key events are simulated inside
// the test-only helper seam. No keyboard/mouse input is sent to the desktop.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rename } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn,spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TakeoverControl, STOPPED } from '../mcp/takeover.mjs';
import { DEFAULT_SETTINGS, normalizeSettings } from '../mcp/settings.mjs';

assert.equal(normalizeSettings({stopShortcut:'Alt+Ctrl+K'}).stopShortcut,'Ctrl+Alt+K');
for(const stopShortcut of ['Esc','Ctrl','Ctrl+Ctrl+K','F25','Ctrl+😀',null])assert.throws(()=>normalizeSettings({stopShortcut}));

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-takeover-native-'));
const configFile = path.join(root, 'settings.json'), stateFile = path.join(root, 'state.json');
async function saveConfig(value) {
  const temporary = configFile + '.test-pending';
  await writeFile(temporary, JSON.stringify(value));
  // Unlike production's separate writer process, this fixture shares the event
  // loop with the watcher. Yield so its pending read can close the Windows handle.
  for (let attempt = 0; ; attempt++) {
    try { await rename(temporary, configFile); return; }
    catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 100) throw error;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
}
await saveConfig({ ...DEFAULT_SETTINGS, indicatorEnabled: false, indicatorIdleMs: 200 });
const powershell = process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
// Where helpers keep DSH's window as it was while they shrink it.
const hostMarker=path.join(root,'host-window.txt');process.env.WCU_HOST_WINDOW_MARKER=hostMarker;
// Settings are watched concurrently; publish complete JSON with an atomic rename.
const control = new TakeoverControl({ powershell, configFile, stateFile, testMode: true });
control.disabledForTest = false;
try {
  const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const initial = await control.command('status');
  // DSH's corner window (here a test window that never takes focus) stays on
  // top while DSH works. After the backend sends it back for a point it
  // covers, it stays back for points inside it and comes forward again at a
  // point outside; at the end it is back in place and no longer on top.
  {
    const flag=path.join(root,'host-step-back');
    const host=spawn(powershell,['-NoProfile','-ExecutionPolicy','Bypass','-File',fileURLToPath(new URL('./takeover-host-window.ps1',import.meta.url)),'-Flag',flag],{windowsHide:true,stdio:['ignore','pipe','pipe']});
    let out='',err='';host.stdout.on('data',data=>{out+=data});host.stderr.on('data',data=>{err+=data});
    const saved={pid:process.env.WCU_HOST_UI_PID,exe:process.env.WCU_HOST_UI_EXE};let onTopShown=false;
    const until=async(test,what,ms=3000,detail=()=>'')=>{const end=Date.now()+ms;for(;;){const value=await test();if(value)return value;if(Date.now()>end)throw Error(what+' '+detail());await pause(30);}};
    try{
      const line=()=>/WCU_TEST_HOST (\{.*\})/.exec(out);
      await until(()=>line()||host.exitCode!==null,'The test host window did not start',20000);
      if(!line())throw Error('The test host window did not start: '+out+err);
      const {hwnd,exe}=JSON.parse(line()[1]);
      const window=()=>control.command('test_window',{hwnd});
      const before=await window();
      assert.equal(before.topmost,false);
      process.env.WCU_HOST_UI_PID=String(host.pid);process.env.WCU_HOST_UI_EXE=exe;
      await saveConfig({...DEFAULT_SETTINGS,desktopTarget:'quiet',indicatorEnabled:false,cursorIndicatorEnabled:false,indicatorIdleMs:200,compactWindowEnabled:true});await control.sync();
      // Less disruption: the user keeps working on the screen, so the window stays as it is.
      await control.begin();await pause(400);
      assert.equal((await control.command('status')).hostCompact,false,'Less disruption leaves the DSH window alone');
      assert.equal((await window()).width,before.width,'Less disruption leaves the DSH window alone');
      await control.end();await pause(300);
      await saveConfig({...DEFAULT_SETTINGS,desktopTarget:'fast',indicatorEnabled:false,cursorIndicatorEnabled:false,indicatorIdleMs:200,compactWindowEnabled:true});await control.sync();
      await control.begin();
      // The helper asks for the window on top. Windows may ignore that while
      // the user works in another program, so its effect is checked only
      // when it shows.
      const raises=async()=>(await control.command('status')).hostCompactRaises;
      const shrunk=await until(async()=>{const status=await control.command('status');return status.hostCompactWindow===hwnd&&status.hostCompactRaises>=1&&status;},'The DSH window must shrink and be asked on top');
      assert.equal(shrunk.foreground===hwnd,false,'Shrinking must not activate the DSH window');
      // Settled: the shrink animation (240 ms) has ended.
      let corner=await window();
      await until(async()=>{await pause(80);const next=await window();const same=['x','y','width','height'].every(side=>next[side]===corner[side]);corner=next;return same;},'The DSH window must settle in its corner');
      assert.ok(corner.x>before.x&&corner.width<=before.width,'In the corner: '+JSON.stringify({before,corner}));
      onTopShown=corner.topmost;
      const settings={...DEFAULT_SETTINGS,progressOverlayPosition:'top-right'};
      await control.command('progress',{enabled:true,settings,progress:{status:'working',startedAt:Date.now()}});
      const nextBox=async()=>(await control.command('status')).progressBounds;
      const float=await until(async()=>{
        const box=await nextBox();
        return box&&(box.x+box.width<=corner.x||box.x>=corner.x+corner.width||box.y+box.height<=corner.y||box.y>=corner.y+corner.height)&&box;
      },'The preset progress window must not cover the compact host');
      const custom={...settings,progressOverlayPosition:'custom',progressOverlayX:corner.x+25,progressOverlayY:corner.y+25};
      await control.command('progress',{enabled:true,settings:custom,progress:{status:'working'}});
      assert.deepEqual(await nextBox(),{...float,x:custom.progressOverlayX,y:custom.progressOverlayY},'Keep an explicitly positioned progress window where the user put it');
      await control.command('progress',{enabled:false,settings});
      // As the backend does: the point first, then the window goes back. It
      // is not asked on top again while DSH works inside it.
      await control.command('test_point_to',{x:corner.x+(corner.width>>1),y:corner.y+(corner.height>>1)});
      await writeFile(flag,'');
      await until(async()=>!(await window()).topmost,'The test host did not step back');
      const back=await raises();await pause(400);
      assert.equal(await raises(),back,'A point the DSH window covers keeps it back');
      assert.equal((await window()).topmost,false,'A point the DSH window covers keeps it back');
      await control.command('test_point_to',{x:corner.x-40,y:corner.y+10});
      await until(async()=>await raises()>back,'A point elsewhere must ask for the DSH window on top again');
      if(onTopShown)await until(async()=>(await window()).topmost,'A point elsewhere must bring the DSH window forward again');
      await control.end();
      await until(async()=>!(await control.command('status')).hostCompact,'The DSH window must return after the turn');
      const after=await until(async()=>{const v=await window();return !v.topmost&&['x','y','width','height'].every(side=>Math.abs(v[side]-before[side])<=2)&&v;},'Back in place after the turn');
      assert.equal(after.topmost,false,'No longer on top after the turn');
      for(const side of ['x','y','width','height'])assert.ok(Math.abs(after[side]-before[side])<=2,`Back in place (${side}): `+JSON.stringify({before,after}));
    }finally{
      for(const [name,value] of [['WCU_HOST_UI_PID',saved.pid],['WCU_HOST_UI_EXE',saved.exe]])if(value===undefined)delete process.env[name];else process.env[name]=value;
      if(host.exitCode===null)host.kill();
    }
    await saveConfig({ ...DEFAULT_SETTINGS, indicatorEnabled: false, indicatorIdleMs: 200 });await control.sync();
  }
  // A DSH window that was maximized: screenshots see what lies under it,
  // it comes back maximized and not over the window in front, and a helper
  // killed meanwhile leaves the next one what it needs to put it back.
  {
    const flag=path.join(root,'host-step-back-max');
    const host=spawn(powershell,['-NoProfile','-ExecutionPolicy','Bypass','-File',fileURLToPath(new URL('./takeover-host-window.ps1',import.meta.url)),'-Flag',flag,'-Maximized'],{windowsHide:true,stdio:['ignore','pipe','pipe']});
    let out='',err='';host.stdout.on('data',data=>{out+=data});host.stderr.on('data',data=>{err+=data});
    const saved={pid:process.env.WCU_HOST_UI_PID,exe:process.env.WCU_HOST_UI_EXE};
    const until=async(test,what,ms=3000)=>{const end=Date.now()+ms;for(;;){const value=await test();if(value)return value;if(Date.now()>end)throw Error(what);await pause(30);}};
    const others=[];
    try{
      const line=()=>/WCU_TEST_HOST (\{.*\})/.exec(out);
      await until(()=>line()||host.exitCode!==null,'The test host window did not start',20000);
      if(!line())throw Error('The test host window did not start: '+out+err);
      const {hwnd,exe}=JSON.parse(line()[1]);
      const window=()=>control.command('test_window',{hwnd});
      await until(async()=>(await window()).zoomed,'The test host window must start maximized');
      const before=await window();
      process.env.WCU_HOST_UI_PID=String(host.pid);process.env.WCU_HOST_UI_EXE=exe;
      await saveConfig({...DEFAULT_SETTINGS,desktopTarget:'fast',indicatorEnabled:false,cursorIndicatorEnabled:false,indicatorIdleMs:200,compactWindowEnabled:true});await control.sync();
      await control.begin();
      await until(async()=>{const status=await control.command('status');return status.hostCompactWindow===hwnd&&!(await window()).zoomed;},'The maximized DSH window must shrink');
      await until(async()=>(await readFile(hostMarker,'utf8').catch(()=>'')).startsWith(String(hwnd)+' '),'The helper must note how the DSH window was');
      // Screenshots: the window goes to the back and is not on top, then is
      // asked on top again.
      const raised=(await control.command('status')).hostCompactRaises;
      const held=await control.command('capture_begin');
      assert.equal(held.hostCompactHeld,true,'A screenshot holds the DSH window back');
      await until(async()=>!(await window()).topmost,'The DSH window is not on top during a screenshot',1500);
      assert.equal((await window()).topmost,false,'The DSH window is not on top during a screenshot');
      await control.command('capture_end');
      assert.equal((await control.command('status')).hostCompactHeld,false);
      await until(async()=>(await control.command('status')).hostCompactRaises>raised,'After a screenshot the DSH window is asked on top again');
      await control.end();
      await until(async()=>!(await control.command('status')).hostCompact,'The DSH window must return after the turn');
      const after=await window();
      assert.equal(after.zoomed,true,'Maximized again after the turn');
      assert.equal(after.topmost,false,'No longer on top after the turn');
      if(after.foreground&&after.foreground!==hwnd&&!after.foregroundTopmost)assert.equal(after.aboveForeground,false,'Maximizing again must not bring the DSH window over the window in front');
      assert.equal(await readFile(hostMarker,'utf8').catch(()=>null),null,'The note goes once the window is back');
      // A helper killed while the window is small: the next helper puts it back.
      const killed=new TakeoverControl({ powershell, configFile, stateFile, testMode: true });killed.disabledForTest=false;others.push(killed);
      await killed.begin();
      await until(async()=>{const status=await killed.command('status');return status.hostCompactWindow===hwnd&&!(await window()).zoomed;},'The DSH window must shrink again');
      await until(async()=>(await readFile(hostMarker,'utf8').catch(()=>'')).startsWith(String(hwnd)+' '),'The helper must note how the DSH window was');
      await pause(400);
      const child=killed.child;const gone=new Promise(resolve=>child.once('exit',resolve));child.kill();await gone;
      assert.equal((await window()).zoomed,false,'A killed helper leaves the window small');
      const next=new TakeoverControl({ powershell, configFile, stateFile, testMode: true });next.disabledForTest=false;others.push(next);
      await next.command('status');
      const recovered=await until(async()=>{const value=await window();return value.zoomed&&value;},'The next helper must maximize the DSH window again');
      assert.equal(recovered.topmost,false,'The next helper takes the DSH window off the top');
      assert.equal(await readFile(hostMarker,'utf8').catch(()=>null),null,'The next helper removes the note');
      for(const side of ['x','y','width','height'])assert.ok(Math.abs(recovered[side]-before[side])<=2,`Back in place (${side}): `+JSON.stringify({before,recovered}));
    }finally{
      for(const other of others)await other.close().catch(()=>{});
      for(const [name,value] of [['WCU_HOST_UI_PID',saved.pid],['WCU_HOST_UI_EXE',saved.exe]])if(value===undefined)delete process.env[name];else process.env[name]=value;
      if(host.exitCode===null)host.kill();
    }
    await saveConfig({ ...DEFAULT_SETTINGS, indicatorEnabled: false, indicatorIdleMs: 200 });await control.sync();
  }
  await control.command('test_pointer_source',{x:200,y:200});
  await control.begin();
  const pointerOnly=await control.command('status');assert.equal(pointerOnly.armed, true);
  assert.equal(pointerOnly.windows,0,'Screen indicator can be off independently');
  assert.equal(pointerOnly.pointerVisible,true,'Pointer marker must work with screen indicator off: '+JSON.stringify(pointerOnly));
  assert.equal(pointerOnly.pointerClickThrough,true,'Pointer layer must be click-through and non-activating');
  assert.equal(pointerOnly.pointerCaptureExcluded,false,'Pointer marker must be visible to remote capture by default');
  // While the pointer glides, frames follow the screen's compositions; they
  // stop once nothing moves.
  await control.command('test_frames');
  await control.command('test_point_to',{x:900,y:500});
  await pause(200);
  const gliding=(await control.command('test_frames')).frames;
  assert.ok(gliding>=4,`The pointer glide must be drawn frame by frame: ${gliding} frames in 200 ms`);
  await pause(500);await control.command('test_frames');await pause(150);
  assert.equal((await control.command('test_frames')).frames,0,'No frames are drawn while nothing moves');
  // Under Foreground the Windows pointer itself wears DSH's shape: it is not
  // redrawn at the screen's rate while it stays still, only while it moves.
  // The turn is still running, so a changed setting reaches the helper at once.
  await saveConfig({...DEFAULT_SETTINGS,desktopTarget:'fast',indicatorEnabled:false,indicatorIdleMs:200});await control.sync();
  assert.equal((await control.command('status')).replaceCursor,true,'Foreground replaces the pointer');
  await pause(400);await control.command('test_frames');await pause(150);
  assert.equal((await control.command('test_frames')).frames,0,'Foreground: no frames while the pointer stays still');
  await control.command('test_pointer_source',{x:640,y:420});await pause(150);
  assert.ok((await control.command('test_frames')).frames>=2,'Foreground: frames follow the pointer while it moves');
  await saveConfig({...DEFAULT_SETTINGS,indicatorEnabled:false,indicatorIdleMs:200});await control.sync();
  assert.equal((await control.command('status')).replaceCursor,false);
  await control.command('test_pointer_source',{x:200,y:200});
  assert.equal((await control.command('test_key', { vk: 0x1b, injected: true })).paused, false, 'Agent Esc must not stop takeover');
  assert.equal((await control.command('test_key', { vk: 0x41, injected: false })).paused, false, 'Other physical keys must not stop takeover');
  const stopped = await control.command('test_key', { vk: 0x1b, injected: false });
  assert.equal(stopped.paused, true); assert.equal(stopped.cancelled, true); assert.equal(stopped.windows, 0);
  assert.equal(stopped.pointerVisible,false,'Stop must immediately remove the pointer marker');
  assert.equal((await control.command('test_key',{vk:0x1b,down:false})).consumed,true,'Stopped Esc release must be consumed');
  const eventProbe = spawnSync(process.env.WINDOWS_CU_POWERSHELL || 'powershell.exe', ['-NoProfile','-File',fileURLToPath(new URL('./takeover-event.ps1',import.meta.url)),'-CancelEvent',control.eventName,'-ExpectCancelled'],{encoding:'utf8',windowsHide:true,timeout:10000});
  assert.equal(eventProbe.status,0,eventProbe.stderr);
  await control.end();
  const replacement = new TakeoverControl({ powershell, configFile, stateFile });
  await assert.rejects(replacement.begin(),error=>error.message===STOPPED);
  assert.equal(replacement.active,0,'A refused begin must not leak a lease');
  await assert.rejects(replacement.begin(),error=>error.message===STOPPED);
  replacement.stoppedAt=Date.now()-31000;
  await replacement.begin();
  assert.equal(replacement.paused,false,'Standalone input resumes only after reporting stop and cooldown');
  await replacement.end();
  await replacement.close();
  await saveConfig({ ...DEFAULT_SETTINGS, indicatorEnabled: false, indicatorIdleMs: 200, resumeToken: 1 });
  await control.sync();
  assert.equal(control.paused, true,'Legacy resumeToken must not authorize input');
  await saveConfig({...DEFAULT_SETTINGS,indicatorEnabled:false,previewToken:1,resumeToken:1});await control.sync();
  assert.equal(control.paused,true,'Preview must not resume a stopped operation');
  await control.resumeOperation();assert.equal((await control.command('status')).cancelled, false);
  let resumeToken=1;
  const configure=async stopShortcut=>{await saveConfig({...DEFAULT_SETTINGS,indicatorEnabled:false,indicatorIdleMs:200,resumeToken,stopShortcut});await control.sync();};
  const resume=async stopShortcut=>{await control.end();resumeToken++;await configure(stopShortcut);await control.resumeOperation();assert.equal(control.paused,false);};
  const key=async(vk,extra={})=>control.command('test_key',{vk,...extra});
  await configure('F8');await control.begin();
  assert.equal((await key(0x77,{injected:true})).paused,false,'Injected custom key must not stop');
  assert.equal((await key(0x78)).paused,false,'Unconfigured function key must not stop');await key(0x78,{down:false});
  assert.equal((await key(0x77)).paused,true,'Physical custom key must stop');
  assert.equal((await key(0x77)).consumed,true,'Stopped key repeat must be consumed');
  assert.equal((await key(0x77,{injected:true,down:false})).consumed,false,'Injected release must not reset physical state');
  assert.equal((await key(0x77,{down:false})).consumed,true,'Stopped custom key release must be consumed');
  await assert.rejects(control.begin(),error=>error.message===STOPPED);
  await resume('Ctrl+Alt+K');await control.begin();
  await key(0xA2,{injected:true});await key(0xA4,{injected:true});
  assert.equal((await key(0x4B)).paused,false,'Injected modifiers must not satisfy a physical combination');await key(0x4B,{down:false});
  await key(0xA3);await key(0xA4);await key(0xA0);
  assert.equal((await key(0x4B)).paused,false,'Additional modifiers must not match');await key(0x4B,{down:false});await key(0xA0,{down:false});
  assert.equal((await key(0x4B)).paused,true,'Physical combination must stop');
  assert.equal((await key(0xA3,{down:false})).consumed,false,'Modifier release must pass through');
  assert.equal((await key(0xA4,{down:false})).consumed,false);assert.equal((await key(0x4B,{down:false})).consumed,true);
  await resume('F9');await control.begin();const helperPid=control.child.pid;
  const cursorConfig=JSON.parse(await readFile(configFile,'utf8'));
  await saveConfig({...cursorConfig,cursorIndicatorEnabled:false});await control.sync();
  assert.equal((await control.command('status')).pointerVisible,false,'Pointer marker must turn off live');
  await saveConfig({...cursorConfig,cursorIndicatorEnabled:true});await control.sync();
  assert.equal((await control.command('status')).pointerVisible,true,'Pointer marker must turn on live');
  assert.equal(control.child.pid,helperPid,'Changing the marker must keep the worker alive');
  await configure('F10');assert.equal(control.child.pid,helperPid,'Shortcut changes must not restart active worker');
  assert.equal((await key(0x78)).paused,false,'Old shortcut must stop matching after update');await key(0x78,{down:false});
  assert.equal((await key(0x79)).paused,true,'Updated shortcut must stop');await key(0x79,{down:false});
  await resume('');await control.begin();assert.equal((await key(0x79)).paused,false,'Cleared shortcut must not stop');await key(0x79,{down:false});
  assert.equal((await key(0x1b)).paused,true,'Esc must remain available after clearing');await key(0x1b,{down:false});
  await resume('');
  const shown = await control.command('begin', { indicatorEnabled: true, indicatorIdleMs: 200 });
  assert.ok(shown.windows >= 1); assert.equal(shown.foreground, initial.foreground, 'Overlay must not activate');
  assert.equal(shown.overlayCaptureExcluded,false);assert.equal(shown.overlayClickThrough,true);
  const visibleConfig=JSON.parse(await readFile(configFile,'utf8'));
  await saveConfig({...visibleConfig,remoteIndicatorVisible:false});await control.sync();
  const excluded=await control.command('status');assert(excluded.overlayCaptureExcluded&&excluded.pointerCaptureExcluded,'Opt-out must exclude both layers live: '+JSON.stringify({o:excluded.overlayCaptureExcluded,p:excluded.pointerCaptureExcluded,pv:excluded.pointerVisible,rc:excluded.replaceCursor,skin:excluded.cursorSkin,frames:excluded.windows,remote:excluded.remoteIndicatorVisible}));
  await saveConfig({...visibleConfig,remoteIndicatorVisible:true});await control.sync();
  const visible=await control.command('status');assert(!visible.overlayCaptureExcluded&&!visible.pointerCaptureExcluded);
  const captured=await control.command('capture_begin');assert(captured.overlayCaptureExcluded&&captured.pointerCaptureExcluded);
  await control.command('capture_begin');await control.command('capture_end');assert((await control.command('status')).overlayCaptureExcluded,'Nested capture must keep overlays excluded');
  await control.command('capture_end');assert.equal((await control.command('status')).overlayCaptureExcluded,false,'Capture must restore the user visibility setting');
  await control.command('preview',{indicatorEnabled:true,indicatorIdleMs:200});await new Promise(r=>setTimeout(r,2050));
  assert.equal((await control.command('status')).armed,true,'Preview during a lease must not disarm Esc');
  const waitDisplays=async expected=>{const deadline=Date.now()+2500;for(;;){const state=await control.command('status');if(JSON.stringify(state.overlayBounds)===JSON.stringify(expected))return state;if(Date.now()>deadline)throw Error('Display topology did not refresh: '+JSON.stringify(state));await new Promise(r=>setTimeout(r,50));}};
  const virtualScreens=[{left:-1280,top:0,width:1280,height:720},{left:0,top:0,width:1920,height:1080}];
  await control.command('test_displays',{displays:virtualScreens});const attached=await waitDisplays(virtualScreens);
  assert(attached.displayRevision>shown.displayRevision);assert.equal(attached.foreground,initial.foreground);
  const resizedScreens=[{left:0,top:-900,width:1600,height:900}];
  await control.command('test_displays',{displays:resizedScreens});await waitDisplays(resizedScreens);
  await control.command('test_displays',{displays:[]});await waitDisplays([]);
  await control.command('test_displays',{displays:virtualScreens});await waitDisplays(virtualScreens);
  await control.command('test_restore_displays');await waitDisplays(shown.displays);
  const preview = path.join(root, 'takeover-preview.png');
  await control.command('test_render', { path: preview });
  const cursorPreview=path.join(root,'cursor-preview.png');
  await control.command('test_render_pointer',{path:cursorPreview});
  const negative=await control.command('test_pointer_layout',{x:-1000,y:100,left:-1920,top:0,width:1920,height:1080,scale:1.5});
  assert.equal(negative.left+69,-1000);assert.equal(negative.top+66,100);assert.equal(negative.width,144);
  // All hosts share one DPI-based banner, including on wide and mixed-DPI displays.
  for(const [width,scale,want] of [[2560,1.5,1.5],[1920,1,1],[1280,1,1],[1366,1.25,1.25],[3840,1.5,1.5],[1920,1.5,1.5],[3840,2,2],[1024,0,1]])
    assert.ok(Math.abs((await control.command('test_pill_scale',{width,scale})).scale-want)<1e-4,`pill scale for ${width}px at ${scale}`);
  const edge=await control.command('test_pointer_layout',{x:1919,y:1079,scale:2});
  assert.equal(edge.left+92,1919);assert.equal(edge.top+88,1079);
  await control.command('end');
  await new Promise(resolve => setTimeout(resolve, 650));
  assert.equal((await control.command('status')).windows, 0, 'Idle overlay must fade and close');
  assert.equal((await control.command('status')).pointerVisible,false,'Idle marker must also disappear');
  const previewOnly=await control.command('preview',{indicatorEnabled:false,cursorIndicatorEnabled:true});
  assert.equal(previewOnly.windows,0);assert.equal(previewOnly.pointerVisible,true,'Preview must respect independent screen and pointer settings');
  await new Promise(resolve=>setTimeout(resolve,2150));
  assert.equal((await control.command('status')).pointerVisible,false,'Preview marker must clean itself up');
  await control.command('begin',{indicatorEnabled:false});
  // Compile/start the observer before blocking the UI, so the deadline tests
  // cancellation rather than cold PowerShell/.NET startup.
  const probe=spawn(powershell,['-NoProfile','-File',fileURLToPath(new URL('./takeover-event.ps1',import.meta.url)),'-CancelEvent',control.eventName,'-ExpectCancelled','-WaitForCheck'],{windowsHide:true,stdio:['pipe','pipe','pipe']});
  let probeOutput='',probeError='';probe.stdout.on('data',data=>{probeOutput+=data});probe.stderr.on('data',data=>{probeError+=data});
  const probeExit=new Promise((resolve,reject)=>{probe.once('error',reject);probe.once('close',code=>resolve(code));});
  try{
    const readyUntil=Date.now()+15000;
    while(!probeOutput.includes('WCU_PROBE_READY')){if(probe.exitCode!==null||Date.now()>readyUntil)throw Error('Cancellation probe did not become ready: '+probeError);await new Promise(r=>setTimeout(r,20));}
    const blockStarted=Date.now(),blocked=control.command('test_block_ui_stop',{milliseconds:1500});
    await new Promise(r=>setTimeout(r,180));probe.stdin.end('check\n');
    const status=await Promise.race([probeExit,new Promise(resolve=>setTimeout(()=>resolve('timeout'),800))]);
    assert.equal(status,0,'Dedicated keyboard pump must cancel while UI is blocked: '+probeError);
    assert(Date.now()-blockStarted<1400,'The cancellation must be observed before the UI thread resumes');
    await blocked;
  }finally{if(probe.exitCode===null)probe.kill();}
  const report = { passed: true, physicalInputSent: false, nativeHook: true, uiBlockedStop:true,captureLeaseRestoresVisibility:true,previewKeepsStopArmed:true,injectedEscIgnored: true,
    normalKeyIgnored: true, physicalEscStops: true, cancellationEvent: true, standaloneStopReportedAndCooldown: true,
    legacyResumeIgnored: true, customKeyStops:true,customCombinationStops:true,injectedShortcutIgnored:true,injectedModifiersIgnored:true,exactModifiers:true,keyupAndRepeatConsumed:true,shortcutChangesLive:true,shortcutClearKeepsEsc:true,nativeOverlay: true, overlayWindows: shown.windows, noFocusSteal: true, idleCleanup: true,pointerMarker:true,pointerClickThrough:true,remoteCaptureVisibleByDefault:true,captureOptOutLive:true,virtualDisplayAttachResizeDetachReconnect:true,topologySource:'EnumDisplayMonitors',pointerIndependentSwitch:true,pointerLiveUpdates:true,pointerStopAndIdleCleanup:true,pointerNegativeMonitorAndDpiLayout:true,pointerPositionSource:'test-seam',liveCursorAvailable:initial.liveCursorAvailable,preview, cursorPreview, state: JSON.parse(await readFile(stateFile, 'utf8')) };
  await writeFile(path.join(root, 'results.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ root, ...report }, null, 2));
} finally { await control.close(); }
