// Same-origin, cross-origin/OOPIF and nested frame actions in a real browser.
// The fixture owns every page and all input stays inside CDP.
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,writeFile} from 'node:fs/promises';
import os from 'node:os';import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {BrowserLane} from '../mcp/browser.mjs';
import {McpTestClient} from './mcp-test-client.mjs';
let origin,cross;
const canvasFixture=`<canvas id="canvas" width="200" height="120" style="position:absolute;left:700px;top:80px;background:#dce9f4"></canvas><p id="canvasState" style="position:absolute;left:700px;top:210px">Canvas ready</p><script>let down=false,dragged=false;canvas.onpointerdown=()=>{down=true;dragged=false};canvas.onpointermove=()=>{if(down)dragged=true};canvas.onpointerup=e=>{canvasState.textContent=dragged?'Canvas dragged':'Canvas clicked';down=false;window.lastPointerUp={x:e.clientX,y:e.clientY}};</script>`;
const server=http.createServer((req,res)=>{
  res.setHeader('content-type','text/html; charset=utf-8');
  if(req.url==='/viewport')return res.end(`<title>Clipped targets</title><style>
body{width:3100px;height:3200px}
button{position:fixed}
#tall{top:0;left:220px;width:240px;height:3200px}
#thin{top:100px;left:-40px;width:48px;height:48px}
#rotated{top:220px;left:-200px;width:380px;height:40px;transform:rotate(-25deg)}
#outside{top:0;left:-300px;width:50px;height:80px}
#scrolled{position:absolute;left:1650px;top:2200px;width:130px;height:40px}
#cover{position:fixed;inset:0 0 0 210px;background:white;z-index:2}
</style><button id="tall">Tall target</button><button id="thin">Thin target</button>
<button id="rotated">Rotated target</button><button id="outside">Outside target</button>
<button id="scrolled">Scrolled target</button>
<div id="cover" hidden>Blocking layer</div><script>
for(const button of document.querySelectorAll('button'))button.onclick=event=>{
  button.dataset.clicked=String(event.isTrusted);
};
</script>`);
  if(req.url.startsWith('/scrolled-frame-'))return res.end(`<title>Scrolled frame parent</title>
<div style="height:3200px"></div><iframe src="${req.url.endsWith('-remote')?cross:origin}/scrolled-child" style="position:absolute;left:110px;top:1900px;width:480px;height:260px"></iframe>
<div id="cover" style="display:none;position:fixed;inset:0;background:white;z-index:4">Parent obstruction</div>`);
  if(req.url==='/scrolled-child')return res.end(`<title>Scrolled child</title>
<button onclick="if(event.isTrusted) this.dataset.count=+(this.dataset.count||0)+1">Scrolled frame target</button><div style="height:2000px"></div>`);
  if(req.url==='/')return res.end(`<title>Frame parent</title><style>iframe{position:absolute;width:480px;height:260px;border:8px solid #284;left:100px;top:150px}#same{top:530px}#cover{display:none;position:fixed;left:90px;top:140px;width:560px;height:300px;background:white;z-index:99}</style><button id="show" onclick="cover.style.display='block'">Cover frame</button><button onclick="cover.style.display='none'">Uncover frame</button><div id="cover">Parent obstruction</div><iframe id="remote" src="${cross}/child"></iframe><iframe id="same" src="${origin}/same"></iframe>${canvasFixture}`);
  if(req.url==='/child'||req.url==='/changed')return res.end(`<title>Cross frame</title><label>Frame input <input></label><label>Frame password <input type="password" value="frame-secret"></label><input aria-label="Frame code" autocomplete="one-time-code" value="123456"><button onclick="this.textContent='Frame clicked'">Frame click</button><iframe style="width:240px;height:120px" src="${origin}/nested"></iframe>`);
  if(req.url==='/same')return res.end('<title>Same frame</title><label>Same input <input></label><button onclick="this.textContent=\'Same clicked\'">Same click</button>');
  res.end('<title>Nested frame</title><button onclick="this.textContent=\'Nested clicked\'">Nested click</button>');
});
await new Promise(resolve=>server.listen({host:'::',port:0,ipv6Only:false},resolve));
origin=`http://127.0.0.1:${server.address().port}`;cross=`http://localhost:${server.address().port}`;
const root=await mkdtemp(path.join(os.tmpdir(),'wcu-browser-frames-'));
const lane=new BrowserLane({env:{...process.env,WCU_BROWSER_PROFILE:root,WCU_BROWSER_HEADLESS:'1',WCU_BROWSER_SIGNIN:'0',WCU_BROWSER_APP:'edge'}});
const mode=process.env.SCENARIO;
const origRaw=lane.frames.raw.bind(lane.frames);
const origRefresh=lane.frames.refreshOnce.bind(lane.frames);
let injected=0,subscribes=0,refreshes=0,requests=0;
const snapshots=[];
const which=url=>url?.endsWith('/nested')?'nested':url?.endsWith('/child')?'child':'other';
lane.frames.raw=async(tab,sid,method,params,timeout)=>{
  if(method==='Target.setAutoAttach' && sid!==tab.sessionId){
    subscribes++;
    if(mode==='subscribe' && !injected){injected++;
      console.log('INJECT subscribe',timeout);
      throw Object.assign(new Error('BROWSER_TIMEOUT: simulated subscription timeout'),{code:'BROWSER_TIMEOUT'});
    }
  }
  const answer=await origRaw(tab,sid,method,params,timeout);
  if(method==='Page.getFrameTree' && sid!==tab.sessionId){
    const kind=which(answer.frameTree.frame.url);
    if(!injected && ((mode==='nested'&&kind==='nested') || (mode==='parent'&&kind==='child') || (mode==='late'&&kind==='nested'))){
      injected++;
      console.log('INJECT tree',kind,timeout);
      if(mode==='late')await delay(timeout+100);
      else throw Object.assign(new Error('BROWSER_TIMEOUT: simulated subframe read timeout'),{code:'BROWSER_TIMEOUT'});
    }
  }
  return answer;
};
lane.frames.refreshOnce=async(...args)=>{
  refreshes++;
  const list=await origRefresh(...args);
  const tab=args[0];
  snapshots.push({size:list.length, unread:tab.frameCoverage?.unread,auto:[...(tab.autoAttachedIframes?.values()??[])].map(f=>which(f.url)),nested:!!list.find(f=>which(f.url)==='nested')});
  return list;
};
server.on('request',r=>{if(r.url==='/nested')requests++});

let checks=[];
try{
  const result=await lane.run('set_value',{elementId:'new-tab',value:origin+'/'},{});
  const tab=lane.tabs.get(result.meta.opened.id);
  await writeFile(path.join(root,'initial-outline.txt'),result.text);
  const FRAME_READY_MS=8000;
  const waitForFrameItem=async(read,match,label,timeoutMs=FRAME_READY_MS)=>{
    const deadline=Date.now()+timeoutMs;
    for(;;){
      const results=await read();
      const item=results.find(match);
      if(item)return item;
      if(Date.now()>=deadline)assert.fail(`Timed out waiting for ${label} (last results: ${JSON.stringify(results)})`);
      await delay(100);
    }
  };
  const find=async query=>{
    const response=await lane.find(tab,{query,maxResults:20});
    const item=response.meta.results.find(item=>item.role!=='text')??response.meta.results[0];
    assert(item,'Missing frame element: '+query);return item.id;
  };
  // Navigation can return the parent before the isolated frame renderer is ready.
  // Check redaction on every observation, including the initial response.
  let outline=result.text;
  const outlineDeadline=Date.now()+FRAME_READY_MS;
  for(let attempt=0;;attempt++){
    assert.equal(outline.includes('frame-secret'),false);
    assert.equal(outline.replaceAll(tab.key,' ').includes('123456'),false,'OTP must be absent from the outline text');
    // Exercise the refresh path even when the first observation already has all frames.
    if(attempt>0 && (Date.now()>=outlineDeadline || ['Frame input','Same input','Nested click'].every(label=>outline.includes(label))))break;
    await delay(100);
    outline=(await lane.run('tree',{browserTab:tab.key},{})).text;
  }
  const {targetInfos}=await tab.browser.cdp.send('Target.getTargets');
  const frames=targetInfos.filter(x=>x.type==='iframe').map(x=>[which(x.url),!!x.parentFrameId]);
  console.log("FRAME",JSON.stringify({mode,injected,requests,frames,refreshes,subscribes,seen:outline.includes("Nested click"),snapshots:snapshots.slice(0,4),last:snapshots.at(-1)}));
  assert.equal(injected,mode==='control'?0:1);
  assert.match(outline,/Frame input/);assert.match(outline,/Same input/);assert.match(outline,/Nested click/);
  assert.equal([...tab.frames.values()].some(frame=>frame.sessionId!==tab.sessionId),true,'The cross-site frame must use a separate CDP renderer session');checks.push('oopif-and-nested-outline');
  assert.equal(requests,1);
  await lane.run('click',{elementId:await find('Nested click'),button:'left'},{});
  const checked=await lane.outline(tab);
  assert.ok(checked.lines.some(x=>x.text.includes("Nested clicked")));
  console.log('VERIFIED',mode,'single request, nested button, updated label');
} finally {await lane.shutdown();await new Promise(resolve=>server.close(resolve));}
