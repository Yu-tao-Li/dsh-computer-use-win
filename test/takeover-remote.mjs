import assert from 'node:assert/strict';
import { TakeoverControl } from '../mcp/takeover.mjs';
const control=new TakeoverControl({testMode:true,locale:'zh',config:{indicatorEnabled:false,cursorIndicatorEnabled:false}});
control.disabledForTest=false;
try {
  const initial=await control.command('status');await control.begin();
  const status=await control.command('status');
  assert.equal(status.uiWindowCount,0,'Arming with decorative indicators disabled must not create an extra screen control');
  assert.equal(status.foreground,initial.foreground,'Arming must never activate a window');
  const own=await control.command('test_key',{vk:0x1b,injected:true});
  assert.ok(!own.paused&&!own.consumed&&!own.cancelled,'Marked agent Esc must pass');
  const esc=(flags,down=true,systemDown=false)=>control.command('test_key',{vk:0x1b,flags,extra:0,down,systemDown});
  const setMode=(command,physicalEscOnly)=>control.command(command,{physicalEscOnly,indicatorEnabled:false,cursorIndicatorEnabled:false});
  const resume=()=>control.command('resume');
  for(const command of ['configure','begin']){
    await setMode('begin',false);
    assert.equal((await esc(0x10)).paused,true);
    // begin requires a resumed controller. Configure can run before release.
    if(command==='begin')await resume();
    await setMode(command,true);
    const heldSwallowed=await esc(0x10);
    assert.equal(heldSwallowed.consumed,true,'Repeat keeps the swallowed press');
    assert.equal(heldSwallowed.paused,command==='configure','Repeat keeps prior pause state without re-stopping');
    assert.equal((await esc(0,false)).consumed,false,'Physical up cannot release injected Esc');
    assert.equal((await esc(0x10,false)).consumed,true);
    if(command==='configure')await resume();
    await setMode('begin',true);
    const first=await esc(0);
    assert.ok(first.paused&&first.cancelled,'First physical Esc must still stop');
    assert.equal((await esc(0x10,false)).consumed,false,'Injected up cannot release physical Esc');
    assert.equal((await esc(0,false)).consumed,true);
    await resume();
    await setMode('begin',true);
    assert.equal((await esc(0x10)).consumed,false,'Ignored injected Esc passes through');
    await setMode(command,false);
    const nextPress=await esc(0x10,true,true);
    assert.ok(nextPress.consumed&&nextPress.cancelled&&nextPress.paused,'Switching back to default mode fails safe on next injected Esc');
    assert.equal((await esc(0x10,false,true)).consumed,false,'Windows saw the press (#99)');
    await resume();
    await setMode('begin',false);
  }
  // Default mode: unpaired injected Esc down while disarmed or paused must never suppress the next remote Esc stop.
  await control.command('end',{immediateDisarm:true});
  assert.equal((await esc(0x10)).consumed,false,'Disarmed injected Esc passes through');
  await setMode('begin',false);
  const afterDisarm=await esc(0x10);
  assert.ok(afterDisarm.paused&&afterDisarm.cancelled&&afterDisarm.consumed,'Unpaired disarmed injected Esc must not block remote stop');
  assert.equal((await esc(0x10,false)).consumed,true);
  await resume();
  await control.command('stop');
  assert.equal((await esc(0x10)).consumed,false,'Paused injected Esc passes through');
  await resume();
  await setMode('begin',false);
  const afterPaused=await esc(0x10);
  assert.ok(afterPaused.paused&&afterPaused.cancelled&&afterPaused.consumed,'Unpaired paused injected Esc must not block remote stop');
  // Unpaired swallowed injected Esc (missed UP) must still stop again after resume + begin in default mode.
  await resume();
  await setMode('begin',false);
  const afterLostUp=await esc(0x10);
  assert.ok(afterLostUp.paused&&afterLostUp.cancelled&&afterLostUp.consumed,'Lost injected UP must not disable stop in a new armed series');
  assert.equal((await esc(0x10,false)).consumed,true);
  await resume();
  await setMode('begin',false);
  await control.command('configure',{physicalEscOnly:true});
  for(const flags of [0x10,0x12,0x02]) for(const down of [true,false]){
    const event=await control.command('test_key',{vk:0x1b,flags,extra:0,down});
    assert.equal(event.consumed,false);
    assert.equal(event.cancelled,false);
    assert.equal(event.paused,false);
  }
  assert.equal((await control.command('test_key',{vk:0x1b,flags:0})).paused,true);
  await control.command('test_key',{vk:0x1b,flags:0,down:false});
  await control.end();await control.resumeOperation();await control.begin();
  await control.command('configure',{physicalEscOnly:false});
  // Physical Esc carrying input marker (flags=0) and lower-IL injected Esc carrying marker (flags=0x12) must still stop in default mode.
  const physMarked=await control.command('test_key',{vk:0x1b,flags:0,extra:0x44534857});
  assert.equal(physMarked.paused,true,'Physical Esc with marker must still stop');
  await control.command('test_key',{vk:0x1b,flags:0,extra:0x44534857,down:false});
  await control.end();await control.resumeOperation();await control.begin();
  const remote=await control.command('test_key',{vk:0x1b,injected:true,extra:0});
  assert.equal(remote.paused,true,'Unmarked remote Esc must stop');assert.equal(remote.cancelled,true);
  assert.equal(remote.uiWindowCount,0);
  await control.command('test_key',{vk:0x1b,injected:true,extra:0,down:false});
  await control.end();await control.resumeOperation();await control.begin();
  await control.command('configure',{stopShortcut:'Ctrl+Alt+K'});
  // Partial configure toggling physicalEscOnly must preserve an already-configured stopShortcut.
  await control.command('configure',{physicalEscOnly:true});
  await control.command('test_key',{vk:0x11,injected:true,extra:0});
  await control.command('test_key',{vk:0x12,injected:true,extra:0});
  const shortcut=await control.command('test_key',{vk:0x4b,injected:true,extra:0});
  assert.equal(shortcut.cancelled,true);assert.equal(shortcut.paused,true);assert.equal(shortcut.uiWindowCount,0);
  console.log('PASS marked agent Esc, unmarked remote Esc/custom shortcut parser, no extra screen UI and no activation');
} finally {await control.close();}
