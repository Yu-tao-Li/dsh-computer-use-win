// Real Chromium, a local page and an isolated profile. No desktop input.
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {BrowserLane} from '../mcp/browser.mjs';
const site=http.createServer((_req,res)=>{res.setHeader('content-type','text/html; charset=utf-8');res.end('<title>Observation fixture</title><button onclick="this.textContent=\'Changed once\'">Change once</button>'+Array.from({length:650},(_,i)=>`<p>Stable row ${i}</p>`).join(''));});
await new Promise(resolve=>site.listen(0,'127.0.0.1',resolve));
const root=await mkdtemp(path.join(os.tmpdir(),'wcu-browser-observation-'));
const lane=new BrowserLane({env:{...process.env,WCU_BROWSER_PROFILE:root,WCU_BROWSER_HEADLESS:'1',WCU_BROWSER_SIGNIN:'0',WCU_BROWSER_APP:'edge'}});
try{
  const opened=await lane.run('set_value',{elementId:'new-tab',value:`http://127.0.0.1:${site.address().port}/`},{});
  const tab=lane.tabs.get(opened.meta.opened.id);
  await lane.run('tree',{browserTab:tab.key,maxNodes:250},{});
  assert.equal(tab.last.lines.size>600,true,'Baseline must retain content beyond the displayed 250 lines');
  const button=(await lane.find(tab,{query:'Change once',maxResults:1})).meta.results[0];
  const changed=await lane.run('click',{elementId:button.id,button:'left'},{});
  assert.equal(changed.meta.pageChange,'diff');
  assert.match(changed.text,/0 added, 1 changed, 0 removed/);
  let axCalls=0;
  const originalSend=lane.send.bind(lane);
  lane.send=async(...args)=>{if(args[1]==='Accessibility.getFullAXTree')axCalls++;return originalSend(...args);};
  const notFound=await lane.waitFor(tab,{condition:'text',query:'absent text',appear:true,timeoutMs:220,intervalMs:50},{});
  assert.equal(notFound.meta.verification,'timeout');assert.equal(axCalls,0,'Text polling must not repeatedly download the AX tree');
  const textPollAxCalls=axCalls;
  // A same-document inbox: the rows are hidden while viewing a detail pane.
  const table = '<table><thead><tr><th>Items</th></tr></thead><tbody>' +
    Array.from({length:10}, (_,i)=>'<tr onclick="document.querySelector(\'table\').hidden=true"><td>Test item '+(i+1)+'</td></tr>').join('') +
    '</tbody></table><button onclick="document.querySelector(\'table\').hidden=false">List</button>';
  await lane.send(tab,'Runtime.evaluate',{expression:'document.body.innerHTML='+JSON.stringify(table)});
  const req = { traceScope:{sessionId:'fixture-a',turn:1} };
  await lane.run('tree',{browserTab:tab.key},req);
  const ids = [...tab.last.lines.values()].filter(line=>line.role==='row').slice(-10).map(line=>line.id);
  assert.equal(ids.length,10);
  const click = (elementId,observeAfter,trace=req)=>lane.run('click',{browserTab:tab.key,elementId,observeAfter},trace);
  let last;
  for(const pos of [1,2,3,4,8,9,7,10]){
    last = await click(ids[pos-1],'outline');
    const back = [...tab.last.lines.values()].find(line=>line.role==='button');
    assert.ok(back?.id);
    await click(back.id,'outline');
  }
  assert.deepEqual(last.meta.rowClicks?.positions,[1,2,3,4,7,8,9,10]);
  assert.deepEqual(last.meta.rowClicks?.gaps,[5,6]);
  assert.match(last.meta.rowClicks.note,/not proof/i);
  assert.doesNotMatch(JSON.stringify(last.meta.rowClicks),/Test item|fixture-a/);
  const revisit = async (id, scope=req) => {
    const hit = await click(id,'outline',scope);
    const back = [...tab.last.lines.values()].find(line=>line.role==='button');
    await click(back.id,'outline',scope);
    return hit.meta.rowClicks;
  };
  assert.deepEqual((await revisit(ids[4])).gaps,[6]);
  assert.deepEqual((await revisit(ids[5])).gaps,[]);
  assert.equal((await revisit(ids[5])).positions.length,10, 'a repeated click is not another item');
  const other = {traceScope:{sessionId:'fixture-b',turn:1}};
  assert.deepEqual((await revisit(ids[1],other)).positions,[2]);
  await lane.send(tab,'Runtime.evaluate',{expression:"const t=document.querySelector('tbody'); t.prepend(t.lastElementChild)"});
  await lane.run('tree',{browserTab:tab.key},other);
  assert.deepEqual((await revisit(ids[9],other)).positions,[1],'reordering resets positions');
  const next = await click(ids[1],'outline',{traceScope:{sessionId:'fixture-b',turn:2}});
  assert.deepEqual(next.meta.rowClicks?.positions,[3]);
  assert.deepEqual(next.meta.rowClicks.gaps,[], 'first click mid-list says nothing about preceding rows');
  // A grid with its header inside tbody; paging reuses the very same DOM ids.
  const grid = '<table role="grid"><tbody><tr><th>Title</th></tr>' +
    [1,2,3].map(i=>'<tr onclick="this.dataset.hit=1"><td>Item '+i+'</td></tr>').join('') + '</tbody></table>';
  const evaluate = expression => lane.send(tab,'Runtime.evaluate',{expression});
  const rows = async options => {
    await lane.run('tree',{browserTab:tab.key,...options},req);
    return [...tab.last.lines.values()].filter(line=>line.role==='row').slice(-3).map(line=>line.id);
  };
  await evaluate('document.body.innerHTML='+JSON.stringify(grid));
  const stable = await rows();
  assert.deepEqual((await click(stable[0],'outline')).meta.rowClicks?.positions,[1]);
  assert.deepEqual((await click(stable[2],'outline')).meta.rowClicks?.gaps,[2]);
  await evaluate("document.querySelectorAll('td').forEach((cell,i)=>cell.textContent='Next '+i)");
  assert.deepEqual(await rows(),stable);
  const reused = (await click(stable[2],'none')).meta.rowClicks;
  assert.deepEqual(reused?.positions,[3]);
  assert.deepEqual(reused.gaps,[]);
  await evaluate("document.querySelector('td').textContent='Changed between clicks'");
  const again = (await click(stable[0],'none')).meta.rowClicks;
  assert.deepEqual(again?.positions,[1],'refresh a consumed snapshot even without a post-click outline');
  assert.deepEqual(again.gaps,[]);
  await rows({focusQuery:'Next 2'});
  assert.equal((await click(stable[2],'outline')).meta.rowClicks,undefined,'no inference from filtered output');
  await lane.send(tab,'Runtime.evaluate',{expression:"setTimeout(()=>alert('Untrusted dialog fixture'),200)"});
  const started=Date.now();
  const blocked=await lane.waitFor(tab,{condition:'element',query:'never appears',appear:true,timeoutMs:10000,intervalMs:50},{});
  assert.equal(blocked.meta.verification,'blocked');assert(Date.now()-started<3000,'Dialog must interrupt a pending observation');
  await lane.key(tab,['escape']);
  const browser=tab.browser;
  const stale=Date.now()-11*60*1000;
  lane.lastUsed=stale;browser.lastActivity=stale;browser.headless=false;
  await lane.closeIdleAgent();assert.equal(browser.cdp.closed,false,'A visible sign-in window survives 10 minutes without tool calls');
  browser.headless=true;
  lane.onEvent(browser,{method:'Target.targetInfoChanged',params:{targetInfo:{targetId:tab.targetId,title:'User login progress',url:tab.url}}});
  await lane.closeIdleAgent();assert.equal(browser.cdp.closed,false,'Page activity extends idle lifetime');
  lane.lastUsed=stale;browser.lastActivity=stale;
  await lane.closeIdleAgent();await delay(300);assert.equal(browser.cdp.closed,true,'An actually idle headless browser still closes');
  console.log(JSON.stringify({passed:true,completeDiffBaseline:true,textPollAxCalls,visibleIdleGrace:true,pageActivityExtendsIdle:true,root}));
}finally{await lane.shutdown();await new Promise(resolve=>site.close(resolve));}
