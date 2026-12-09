import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, rm, readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import {LocalVisualParser, VisualControls} from '../mcp/visual-controls.mjs';
import {DEFAULT_SETTINGS, normalizeSettings, toolSelectionKey} from '../mcp/settings.mjs';
import {McpTestClient} from './mcp-test-client.mjs';

if (process.platform === 'win32') {
  const originalLocal = process.env.LOCALAPPDATA;
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'wcu-vision-python-'));
  try {
    process.env.LOCALAPPDATA = scratch;
    assert.equal(new LocalVisualParser().python, 'python');
    const prepared = path.join(scratch, 'dsh-vision', 'Scripts', 'python.exe');
    await mkdir(path.dirname(prepared), {recursive:true});
    await writeFile(prepared, '');
    assert.equal(new LocalVisualParser().python, prepared);
    assert.equal(new LocalVisualParser('custom-python.exe').python, 'custom-python.exe');
  } finally {
    if (originalLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocal;
    await rm(scratch, {recursive:true, force:true});
  }
}

const bytes=Buffer.from('89504e470d0a1a0a0000','hex');
const original={nativeWindowHandle:123,processId:45};
const bounds={x:-1600,y:130,width:800,height:400};
let hwnd=123, count=0;
const raw=()=>({windowObservation:{hwnd,processId:45,token:'current'},screenshot:{
  base64:bytes.toString('base64'),method:'printwindow',bounds:{...bounds},imageScale:0.5}});
const parser={parse:async()=>{count++; return {device:'cpu',controls:[
  {bbox:[0.2,0.2,0.3,0.4],name:'Search'},
  {bbox:[0.45,0.2,0.55,0.4],name:'Save'},
  {bbox:[0.7,0.2,0.8,0.4],name:'Print'},
  {bbox:[0.23,0.26,0.27,0.34],name:'Search glyph'},
  {bbox:[0.05,0.15,0.95,0.45],name:'Toolbar'},
  {bbox:[1.1,0,1.5,1],name:'Invalid'}
]};}};
const native={tree:{controlType:'Window',boundingBox:bounds,children:[{controlType:'Button',name:'Save',boundingBox:{x:-1240,y:210,width:80,height:80}}]}};
const readOcr=async()=>({lines:[{text:'Print',boundingBox:{x:-1040,y:210,width:80,height:80}}]});
const visual=new VisualControls(parser,raw,{readOcr});
const view=await visual.observe(native,original);
assert.deepEqual(view.controls.map(c=>[c.name,c.source]),[['Print','ocr'],['Search','vision']]);
assert.deepEqual((await visual.observe(native,original)).controls,view.controls);
assert.equal(count,1);
const region=[0,0,0.5,0.5];
const cropped=await visual.observe(native,original,undefined,region,false);
assert.equal(count,2);
assert.deepEqual(cropped.controls[0].boundingBox,{x:-1520,y:170,width:40,height:40});
assert.ok(cropped.controls.every(c=>c.source==='vision'));
const id=view.controls[1].id;
const resolved=await visual.resolve('click',{elementId:id});
const {_visualGuard,...coordinates}=resolved.args;
assert.deepEqual(coordinates,{...original,x:-1400,y:250,observationToken:'current',dispatch:'background'});
assert.match(_visualGuard.digest,/^[0-9a-f]{64}$/);
assert.equal(_visualGuard.dx,200);
assert.equal((await visual.resolve('click',{elementId:id,dispatch:'foreground'})).args.dispatch,'foreground');
await assert.rejects(visual.resolve('click',{elementId:id,processId:99}),/STALE/);
await assert.rejects(visual.resolve('set_value',{elementId:id}),/VISUAL_ACTION/);
bounds.x+=100;
assert.equal((await visual.resolve('click',{elementId:id})).args.x,-1300);
assert.equal((await visual.resolve('element_info',{elementId:id})).control.boundingBox.x,-1340);
bounds.width++;
await assert.rejects(visual.resolve('click',{elementId:id}),/STALE/);
bounds.width--;
bounds.x-=100;
bytes[9]++;
await assert.rejects(visual.resolve('click',{elementId:id}),/STALE/);
hwnd++;
assert.equal((await visual.observe(native,original)).status,'unavailable');
let finish;
const delayed=new VisualControls({parse:()=>new Promise(resolve=>{finish=resolve;})},raw,{waitMs:2});
const target={...original,nativeWindowHandle:hwnd};
assert.equal((await delayed.observe(native,target)).status,'loading');
finish({device:'cuda',controls:[]});
assert.equal((await delayed.observe(native,target)).status,'ready');
const bad=new VisualControls({parse:async()=>{throw Error('missing local weights');}},raw);
assert.match((await bad.observe(native,target)).reason,/missing local weights/);
const occluded=new VisualControls(parser,()=>{const shot=raw();shot.screenshot.occludedPossible=true;return shot;});
assert.equal((await occluded.observe(native,target)).status,'unavailable');
function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}
function renderPng(left, right, filter = 0) {
  const width = 80, height = 60, stride = width * 4 + 1;
  const header = Buffer.alloc(13), rows = Buffer.alloc(height * stride);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 6;
  for (let y = 0; y < height; y++) {
    rows[y * stride] = filter;
    let prior = [0, 0, 0, 0];
    for (let x = 0; x < width; x++) {
      const color = x < width / 2 ? left : right;
      const px = [color, y, color, 255];
      for (let c = 0; c < 4; c++) rows[y * stride + 1 + x * 4 + c] = px[c] - (filter === 1 ? prior[c] : 0);
      prior = px;
    }
  }
  return Buffer.concat([bytes.subarray(0, 8), pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(rows)), pngChunk('IEND', Buffer.alloc(0))]).toString('base64');
}
const liveRaw = {
  windowObservation: { hwnd: 123, processId: 45 },
  screenshot: { method: 'printwindow', bounds: { x: 100, y: 80, width: 160, height: 120 }, imageScale: 0.5, base64: renderPng(20, 50) },
};
const dynamic = new VisualControls({ parse:async()=>({controls:[{ bbox:[0.72,0.25,0.98,0.65], name:'Stable button' }]}) }, () => liveRaw);
const liveId = (await dynamic.observe({}, original, undefined, undefined, false, true)).controls[0].id;
const initial = (await dynamic.resolve('click', { elementId: liveId })).args;
liveRaw.screenshot.base64 = renderPng(230, 50, 1);
const animated = (await dynamic.resolve('double_click', { elementId: liveId })).args;
assert.notEqual(animated._visualGuard.digest, initial._visualGuard.digest);
assert.deepEqual(animated._visualGuard.region, initial._visualGuard.region, 'Outside animation and PNG filters do not affect control pixels');
assert.ok(animated._visualGuard.region.width < 80);
assert.equal(animated._visualGuard.region.left + animated._visualGuard.region.width, 80, 'Outward margin is clipped to the captured window edge');
liveRaw.screenshot.base64 = renderPng(230, 205);
await assert.rejects(dynamic.resolve('click', { elementId: liveId }), /WCU_VISUAL_STALE/, 'Same box with altered pixels is stale');
liveRaw.screenshot.base64 = renderPng(230, 50);
for (const flag of ['occludedPossible', 'minimized', 'windowCaptureFailed']) {
  liveRaw.screenshot[flag] = true;
  await assert.rejects(dynamic.resolve('click', { elementId: liveId }), /WCU_VISUAL_STALE/);
  delete liveRaw.screenshot[flag];
}
liveRaw.screenshot.imageScale = 1;
await assert.rejects(dynamic.resolve('click', { elementId: liveId }), /WCU_VISUAL_STALE/);
liveRaw.screenshot.imageScale = 0.5;
liveRaw.windowObservation.processId++;
await assert.rejects(dynamic.resolve('click', { elementId: liveId }), /WCU_VISUAL_STALE/);
liveRaw.windowObservation.processId--;
for (const frame of dynamic.frames.values()) frame.expires = Date.now() - 1;
await assert.rejects(dynamic.resolve('click', { elementId: liveId }), /WCU_VISUAL_STALE/);

// Issue #132: visualFallbackMode ("auto" | "explicit") schema, restart key, and MCP server behavior.
assert.equal(DEFAULT_SETTINGS.visualFallbackMode, 'auto');
assert.equal(normalizeSettings({ visualControlsEnabled: true, visualFallbackMode: 'explicit' }).visualFallbackMode, 'explicit');
assert.throws(() => normalizeSettings({ visualFallbackMode: 'invalid' }), /visualFallbackMode must be auto, explicit/);
assert.notEqual(
  toolSelectionKey({ computerUseEnabled: true, visualControlsEnabled: true, visualFallbackMode: 'auto' }),
  toolSelectionKey({ computerUseEnabled: true, visualControlsEnabled: true, visualFallbackMode: 'explicit' }),
  'Changing visualFallbackMode while vision is enabled must trigger MCP restart'
);
assert.equal(
  toolSelectionKey({ computerUseEnabled: true, visualControlsEnabled: false, visualFallbackMode: 'auto' }),
  toolSelectionKey({ computerUseEnabled: true, visualControlsEnabled: false, visualFallbackMode: 'explicit' }),
  'Changing visualFallbackMode while vision is disabled must not restart MCP'
);

// Verify MCP tool schema & explicit-only mode over real stdio JSON-RPC (no GPU or OmniParser weights needed):
{
  const serverPath = path.resolve(import.meta.dirname, '../mcp/server.mjs');
  const explicitClient = new McpTestClient(process.execPath, [serverPath], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      WCU_TEST_NO_TAKEOVER: '1',
      WCU_BROWSER_LANE: 'off',
      WCU_SETTINGS_JSON: JSON.stringify({
        computerUseEnabled: true,
        browserEnabled: false,
        visualControlsEnabled: true,
        visualFallbackMode: 'explicit',
        progressOverlayEnabled: false,
        indicatorEnabled: false
      })
    }
  });
  const disabledClient = new McpTestClient(process.execPath, [serverPath], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      WCU_TEST_NO_TAKEOVER: '1',
      WCU_BROWSER_LANE: 'off',
      WCU_SETTINGS_JSON: JSON.stringify({
        computerUseEnabled: true,
        browserEnabled: false,
        visualControlsEnabled: false,
        progressOverlayEnabled: false,
        indicatorEnabled: false
      })
    }
  });
  try {
    await explicitClient.init();
    const explicitTools = (await explicitClient.request('tools/list')).tools;
    const snapSchema = explicitTools.find((t) => t.name === 'windows_computer_use_snapshot')?.inputSchema?.properties;
    assert.ok(snapSchema && Object.hasOwn(snapSchema, 'vision'), 'explicit mode must keep vision in tool schema');
    assert.ok(snapSchema && Object.hasOwn(snapSchema, 'visualRegion'), 'explicit mode must keep visualRegion in tool schema');

    await disabledClient.init();
    const disabledTools = (await disabledClient.request('tools/list')).tools;
    const disabledSnapSchema = disabledTools.find((t) => t.name === 'windows_computer_use_snapshot')?.inputSchema?.properties;
    assert.equal(Object.hasOwn(disabledSnapSchema, 'vision'), false, 'disabled visual controls omits vision from tool schema');
    const disabledErr = await disabledClient.call('windows_computer_use_snapshot', { vision: true });
    assert.equal(disabledErr.isError, true);
    assert.match(disabledErr.content[0].text, /INVALID_ARGUMENTS/);
  } finally {
    explicitClient.close();
    disabledClient.close();
  }
}

// Issue #124: foreground visual clicks (_visualGuard) must run capture_begin so takeover overlay & compact DSH window do not taint Confirm-VisualPoint.
{
  const serverSrc = await readFile(path.resolve(import.meta.dirname, '../mcp/server.mjs'), 'utf8');
  assert.match(serverSrc, /Boolean\(args\._visualGuard\)/, 'runBackendOnce must issue capture_begin for _visualGuard actions');
  assert.match(serverSrc, /visualFallbackMode\s*===\s*'auto'/, 'automaticVision must gate on visualFallbackMode === auto');
}

console.log(JSON.stringify({passed:true,screenMapping:true,mergedSources:true,staleRefusal:true,cache:true,animatedWindow:true,controlPixelsChanged:true,visualFallbackMode:true,foregroundVisualCaptureGuard:true}));
