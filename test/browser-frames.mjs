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
  assert.match(outline,/Frame input/);assert.match(outline,/Same input/);assert.match(outline,/Nested click/);
  assert.equal([...tab.frames.values()].some(frame=>frame.sessionId!==tab.sessionId),true,'The cross-site frame must use a separate CDP renderer session');checks.push('oopif-and-nested-outline');
  const input=await find('Frame input');
  const written=await lane.run('set_value',{elementId:input,value:'frame value'},{});assert.equal(written.meta.verifyValue,'frame value');
  await lane.run('focus',{elementId:input},{});
  const typed=await lane.run('type_text',{browserTab:tab.key,text:' suffix'},{});assert.equal(typed.meta.verifyValue,'frame value suffix');checks.push('cross-frame-edit-focus-type');
  const objectsBefore=lane.frames.objects.size;
  for(let i=0;i<3;i++)await lane.run('element_info',{elementId:input},{});
  assert.equal(lane.frames.objects.size,objectsBefore,'Private CDP object references must be released after each public call');
  const info=await lane.run('element_info',{elementId:await find('Frame password')},{});assert.equal(JSON.stringify(info).includes('frame-secret'),false);assert.match(info.meta.value,/redacted/);
  assert.equal((await lane.frames.textContains(tab,'frame-secret')).result.value,false);checks.push('frame-secret-redaction');
  await lane.run('click',{elementId:await find('Frame click'),button:'left'},{});
  assert.match((await lane.outline(tab)).lines.map(x=>x.text).join('\n'),/Frame clicked/);checks.push('oopif-coordinate-click');
  await lane.run('click',{elementId:await find('Nested click'),button:'left'},{});assert.match((await lane.outline(tab)).lines.map(x=>x.text).join('\n'),/Nested clicked/);checks.push('nested-coordinate-click');
  await lane.run('set_value',{elementId:await find('Same input'),value:'same value'},{});
  await lane.run('click',{elementId:await find('Same click'),button:'left'},{});assert.match((await lane.outline(tab)).lines.map(x=>x.text).join('\n'),/Same clicked/);checks.push('same-origin-edit-and-click');
  const rotated=await find('Same clicked'),rotatedNode=lane.nodeFor(tab,Number(rotated.split(':')[1]));
  await lane.call(tab,await lane.resolveElement(tab,rotatedNode),"function(){this.style.transform='rotate(90deg)';this.textContent='Rotated button';}");
  await lane.run('click',{elementId:rotated,button:'left'},{});checks.push('rotated-element-click');
  // Read a fresh target after the previous scroll; scroll the root back too.
  await lane.send(tab,'Runtime.evaluate',{expression:'scrollTo(0,0)'});
  const clicked=await find('Frame clicked');
  await lane.run('click',{elementId:await find('Cover frame'),button:'left'},{});
  await assert.rejects(lane.run('click',{elementId:clicked,button:'left'},{}),/COVERED/);checks.push('parent-overlay-rejected');
  await lane.run('click',{elementId:await find('Uncover frame'),button:'left'},{});
  // CSS scaling crosses the process boundary; the event must reach the child.
  await lane.send(tab,'Runtime.evaluate',{expression:"document.getElementById('remote').style.transform='scale(.8)';document.getElementById('remote').style.transformOrigin='top left'"});
  await lane.run('click',{elementId:clicked,button:'left'},{});checks.push('scaled-frame-coordinate-click');
  const oldInput=input,oldNode=lane.nodeFor(tab,Number(oldInput.split(':')[1]));
  await lane.send(tab,'Runtime.evaluate',{expression:`document.getElementById('remote').src=${JSON.stringify(cross+'/changed')}`});
  for(const deadline=Date.now()+FRAME_READY_MS;Date.now()<deadline;){
    const current=tab.frames.get(oldNode.frameId);
    if(!current||current.document!==oldNode.document)break;
    await delay(50);
  }
  const navigatedFrame=tab.frames.get(oldNode.frameId);
  assert.ok(!navigatedFrame||navigatedFrame.document!==oldNode.document,'Timed out waiting for child frame navigation to invalidate old document');
  await assert.rejects(lane.run('set_value',{elementId:oldInput,value:'must not write'},{}),/STALE/);checks.push('child-navigation-invalidates-id');
  const fresh=(await waitForFrameItem(
    async()=>(await lane.find(tab,{query:'Frame input',maxResults:20})).meta.results,
    item=>item.role==='textbox',
    'reloaded Frame input',
  )).id;
  const freshNode=lane.nodeFor(tab,Number(fresh.split(':')[1]));
  assert.match(lane.frames.frame(tab,freshNode)?.url??'',/\/changed$/,'Reloaded Frame input must belong to /changed');
  await lane.send(tab,'Runtime.evaluate',{expression:"document.getElementById('remote').remove()"});
  for(const deadline=Date.now()+FRAME_READY_MS;Date.now()<deadline&&tab.frames.has(freshNode.frameId);)await delay(50);
  assert.equal(tab.frames.has(freshNode.frameId),false,'Timed out waiting for removed child frame to detach');
  await assert.rejects(lane.run('set_value',{elementId:fresh,value:'must not write'},{}),/STALE/);checks.push('frame-removal-invalidates-id');
  // The public MCP path must keep frame output untrusted and use page pixels.
  const client=new McpTestClient(process.execPath,[path.resolve(import.meta.dirname,'../mcp/server.mjs')],{env:{...process.env,NODE_ENV:'test',WCU_TEST_NO_TAKEOVER:'1',WCU_BROWSER_PROFILE:path.join(root,'mcp'),WCU_BROWSER_HEADLESS:'1',WCU_BROWSER_SIGNIN:'0',WCU_BROWSER_APP:'edge'}});
  try{
    await client.init();
    const call=async(name,args)=>{const reply=await client.call('windows_computer_use_'+name,args);assert(!reply.isError,JSON.stringify(reply));return {reply,meta:JSON.parse(reply.content[0].text)};};
    const opened=await call('set_value',{elementId:'new-tab',value:origin+'/'}),browserTab=opened.meta.opened.id;
    assert.match(JSON.stringify(opened.reply),/untrusted/i);assert.equal(JSON.stringify(opened.reply).includes('frame-secret'),false);
    // Navigation can return the parent before the isolated OOPIF renderer finishes loading.
    const publicInput=await waitForFrameItem(
      async()=>{
        const found=await call('find',{browserTab,query:'Frame input'});
        assert.equal(JSON.stringify(found.reply).includes('frame-secret'),false);
        return found.meta.results;
      },
      item=>item.role==='textbox',
      'public MCP Frame input',
    );
    const edited=await call('set_value',{elementId:publicInput.id,value:'public frame value'});assert.equal(edited.meta.verifyValue,'public frame value');
    await call('move',{browserTab,x:800,y:100});
    assert.match(JSON.stringify((await call('click',{browserTab,x:800,y:100})).reply),/Canvas clicked/);
    assert.match(JSON.stringify((await call('drag',{browserTab,path:[{x:750,y:150},{x:850,y:150}]})).reply),/Canvas dragged/);
    const outside=await client.call('windows_computer_use_click',{browserTab,x:-1,y:10});assert.equal(outside.isError,true);checks.push('public-mcp-frame-and-viewport-input');
  }finally{client.child.stdin.end();for(let i=0;i<100&&client.child.exitCode===null;i++)await delay(50);if(client.child.exitCode===null)client.close();}
  await lane.send(tab,'Runtime.evaluate',{expression:'scrollTo(0,0)'});
  const originalInput=lane.input.bind(lane),request={};
  lane.input=async(...args)=>{const result=await originalInput(...args);if(args[1]==='Input.dispatchMouseEvent'&&args[2].type==='mouseMoved'&&args[2].buttons===1)request.cancelled=true;return result;};
  try{await assert.rejects(lane.run('drag',{browserTab:tab.key,path:[{x:750,y:150},{x:800,y:150},{x:850,y:150}]},request),/CANCELLED/);}
  finally{lane.input=originalInput;}
  assert.deepEqual((await lane.send(tab,'Runtime.evaluate',{expression:'window.lastPointerUp',returnByValue:true})).result.value,{x:800,y:150});checks.push('cancelled-page-drag-releases-at-current-point');
  const viewportPage=await lane.run('set_value',{elementId:'new-tab',value:origin+'/viewport'},{});
  const viewportTab=lane.tabs.get(viewportPage.meta.opened.id);
  const viewportTargets=Object.fromEntries(viewportPage.text.split('\n').flatMap(line=>{
    const match=/\[(.+?)\] button "(Tall|Thin|Rotated|Outside|Scrolled) target"/.exec(line);
    return match?[[match[2],match[1]]]:[];
  }));
  assert.deepEqual(Object.keys(viewportTargets).sort(),['Outside','Rotated','Scrolled','Tall','Thin']);
  await assert.rejects(lane.run('click',{elementId:viewportTargets.Outside},{}),/BROWSER_ELEMENT_NOT_VISIBLE/);
  await lane.send(viewportTab,'Runtime.evaluate',{expression:"document.getElementById('cover').hidden=false"});
  await assert.rejects(lane.run('click',{elementId:viewportTargets.Tall},{}),/BROWSER_ELEMENT_COVERED/);
  await lane.send(viewportTab,'Runtime.evaluate',{expression:"document.getElementById('cover').hidden=true"});
  const clickedTargets=async()=>(await lane.send(viewportTab,'Runtime.evaluate',{
    expression:'[...document.querySelectorAll("button")].map(button=>button.dataset.clicked??null)',returnByValue:true
  })).result.value;
  assert.deepEqual(await clickedTargets(),[null,null,null,null,null],'Rejected input must reach no button');
  for(const kind of ['Tall','Thin','Rotated'])await lane.run('click',{elementId:viewportTargets[kind]},{});
  assert.deepEqual(await clickedTargets(),['true','true','true',null,null]);checks.push('partially-visible-and-transformed-targets');
  await lane.send(viewportTab,'Runtime.evaluate',{expression:"delete document.getElementById('thin').dataset.clicked"});
  await lane.run('invoke',{elementId:viewportTargets.Thin},{});
  assert.equal((await clickedTargets())[1],'true','Invoke uses the thin visible part at the viewport edge');
  const wheelAtEdge=(await lane.run('scroll',{elementId:viewportTargets.Tall,deltaY:100},{})).meta.pageScroll;
  assert.ok(wheelAtEdge.after[1]>wheelAtEdge.before[1],'Scrolling can use the visible part of a tall control');
  await lane.run('click',{elementId:viewportTargets.Scrolled},{});
  const scrolled=await lane.frames.layoutViewport(viewportTab,viewportTab.sessionId);
  assert.ok(scrolled.pageX>0&&scrolled.pageY>scrolled.clientHeight,'The target needs both document scroll offsets');
  assert.deepEqual(await clickedTargets(),['true','true','true',null,'true']);
  await lane.send(viewportTab,'Runtime.evaluate',{expression:"delete document.getElementById('scrolled').dataset.clicked"});
  await lane.run('invoke',{elementId:viewportTargets.Scrolled},{});
  assert.equal((await clickedTargets()).at(-1),'true','Invoke delivers a trusted click after scrolling');
  const wheel=(await lane.run('scroll',{elementId:viewportTargets.Scrolled,deltaY:160},{})).meta.pageScroll;
  assert.ok(wheel.after[1]>wheel.before[1],'Scrolling by element moves the document');
  checks.push('scrolled-root-click-invoke-wheel');
  for(const kind of ['same','remote']){
    const scrolledPage=await lane.run('set_value',{elementId:'new-tab',value:origin+'/scrolled-frame-'+kind},{});
    const parentTab=lane.tabs.get(scrolledPage.meta.opened.id);
    const frameTarget=(await waitForFrameItem(
      async()=>(await lane.find(parentTab,{query:'Scrolled frame target'})).meta.results,
      item=>item.role==='button',
      `Scrolled frame target (${kind})`,
    )).id;
    const node=lane.nodeFor(parentTab,Number(frameTarget.split(':')[1]));
    const frame=lane.frames.frame(parentTab,node);
    assert.equal(frame.sessionId!==parentTab.sessionId,kind==='remote');
    const childValue=async expression=>(await lane.frames.evaluate(parentTab,frame,expression)).result.value;
    const waitForValue=async(expression,predicate)=>{
      const deadline=Date.now()+2000;
      for(;;){
        const value=await childValue(expression);
        if(predicate(value)||Date.now()>=deadline)return value;
        await delay(50);
      }
    };
    const trustedCount='document.querySelector("button").dataset.count';
    await lane.run('click',{elementId:frameTarget},{});
    assert.equal(await waitForValue(trustedCount,value=>value==='1'),'1');
    await lane.run('invoke',{elementId:frameTarget},{});
    assert.ok((await lane.frames.layoutViewport(parentTab,parentTab.sessionId)).pageY>=1200);
    assert.equal(await waitForValue(trustedCount,value=>value==='2'),'2');
    await lane.run('scroll',{elementId:frameTarget,deltaY:140},{});
    assert.ok(await waitForValue('scrollY',value=>value>0)>0);
    await lane.send(parentTab,'Runtime.evaluate',{expression:"document.getElementById('cover').style.display='block'"});
    await assert.rejects(lane.run('click',{elementId:frameTarget},{}),/BROWSER_ELEMENT_COVERED/);
    checks.push('scrolled-parent-'+kind+'-click-invoke-wheel-and-cover');
  }
  await writeFile(path.join(root,'results.json'),JSON.stringify({passed:true,checks},null,2));
  console.log(JSON.stringify({passed:true,checks,physicalInputSent:false,root}));
}catch(error){
  const tab=[...lane.tabs.values()][0];
  const tree=tab?await lane.send(tab,'Page.getFrameTree').catch(()=>null):null;
  const targets=tab?await tab.browser.cdp.send('Target.getTargets').catch(()=>null):null;
  await writeFile(path.join(root,'failure.json'),JSON.stringify({error:error.stack,checks,frames:tab?[...tab.frames.values()]:[],tree,targets},null,2));
  console.error('Frame diagnostics: '+root);throw error;
}
finally{await lane.shutdown();await new Promise(resolve=>server.close(resolve));}
