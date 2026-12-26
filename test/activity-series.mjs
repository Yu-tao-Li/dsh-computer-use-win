import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {installActivity,readableAbort,ACTIVITY_IDLE_MS,PLAN_REQUIRED} from '../mcp/activity.mjs';
import {TakeoverControl,atomicJson} from '../mcp/takeover.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {DEFAULT_SETTINGS} from '../mcp/settings.mjs';
const root=await mkdtemp(path.join(os.tmpdir(),'wcu-activity-series-'));
const activityFile=path.join(root,'activity.json'),configFile=path.join(root,'settings.json');
const handlers={},disposers=[];
const ctx={on:(name,fn)=>{handlers[name]=fn;},effect:fn=>disposers.push(fn()),logger:{error:error=>{throw error;}}};
installActivity(ctx,activityFile);
const session={id:'a'},agent={session,phase:{kind:'running',turn:4}};
// A coordinate click uses the real pointer, so its series shows the indicator.
const call=who=>handlers['tools/execute']({name:'mcp__wincu__windows_computer_use_click',arguments:{x:10,y:10},agent:who,signal:new AbortController().signal},async()=>true);
await call(agent);
assert.equal(JSON.parse(await readFile(activityFile,'utf8')).active,true);
// DSH's stop button aborts with {kind:'user'}; its MCP client turns that into "[object Object]".
const stopButton=new AbortController();stopButton.abort({kind:'user'});
const objectError={isError:true,content:[{type:'text',text:'Error: [object Object]'}],error:{message:'[object Object]'}};
const stoppedCall=await handlers['tools/execute']({name:'mcp__wincu__windows_computer_use_wait_for',agent,signal:stopButton.signal},async()=>objectError);
assert.match(stoppedCall.content[0].text,/^Error: COMPUTER_USE_STOPPED_IN_DSH/);assert.match(stoppedCall.error.message,/DSH stop button/);
assert.equal(readableAbort({signal:new AbortController().signal},objectError),objectError,'A call that was not aborted keeps its result');
const realError={...objectError,error:{message:'BROWSER_TIMEOUT'}};
assert.equal(readableAbort({signal:stopButton.signal},realError),realError,'A readable error stays as it is');
await assert.rejects(call({session:{id:'b'},phase:{kind:'running',turn:4}}),/COMPUTER_USE_BUSY/);
handlers['session/event'](session,{type:'turn/end',data:{turn:3}});
assert.equal(JSON.parse(await readFile(activityFile,'utf8')).active,true,'An older turn must not release the current owner');
await writeFile(configFile,JSON.stringify({...DEFAULT_SETTINGS,progressOverlayEnabled:true,indicatorIdleMs:200}));
const control=new TakeoverControl({activityFile,configFile,stateFile:path.join(root,'state.json'),testMode:true});
control.disabledForTest=false;
try{
 await control.command('test_pointer_source',{x:200,y:200});
 await control.begin();await control.end();
 await new Promise(r=>setTimeout(r,900));
 assert.equal((await control.command('status')).armed,true,'Indicator must remain armed through a reasoning gap longer than the per-action hide delay');
 assert.equal(control.active,0);assert.equal(control.seriesHeld,true);
 const stopped=await control.command('test_key',{vk:0x1b,down:true});assert.equal(stopped.paused,true);
 await control.sync();assert.equal(control.paused,true,'An active host lease cannot silently resume after Esc');
 await assert.rejects(control.begin(),/COMPUTER_USE_STOPPED_BY_USER/);
 const replacement=new TakeoverControl({activityFile,configFile,stateFile:path.join(root,'state.json')});
 await assert.rejects(replacement.begin(),/COMPUTER_USE_STOPPED_BY_USER/);await replacement.close();
 await control.command('test_key',{vk:0x1b,down:false});
 handlers['session/event'](session,{type:'turn/end',data:{turn:4}});
 await control.sync();assert.equal(control.seriesHeld,false);assert.equal(control.paused,true);
 const other={session:{id:'b'},phase:{kind:'running',turn:1}};
 await call(other);await control.sync();assert.equal(control.paused,false);
 handlers['session/event'](other.session,{type:'turn/end',data:{turn:1}});await control.sync();
 await call(agent);await assert.rejects(control.begin(),/COMPUTER_USE_STOPPED_BY_USER/);
 handlers['session/event'](session,{type:'turn/end',data:{turn:4}});await control.sync();
 await call({...agent,phase:{kind:'running',turn:5}});await control.sync();
 assert.equal(control.paused,false,'The next user turn must automatically resume without settings');
 assert.equal((await control.command('status')).armed,true);
 // Model a host that stopped heartbeating before its final lease expires.
 // A live owner would correctly renew the lease while this assertion runs.
 for(const dispose of disposers.splice(0))dispose?.();
 await writeFile(activityFile,JSON.stringify({active:true,expiresAt:Date.now()-1}));await control.sync();
 const deadline=Date.now()+3000;
 let status;
 do{await new Promise(r=>setTimeout(r,50));status=await control.command('status');}while(status.armed&&Date.now()<deadline);
 assert.equal(status.armed,false,'A stale host lease must not leave a stuck indicator');
 console.log(JSON.stringify({passed:true,reasoningGapKeptVisible:true,physicalEscDuringGap:true,sameTurnCannotResume:true,nextUserTurnAutoResumes:true,stoppedScopeSurvivesWorkerReload:true,otherConversationDoesNotUnblockStoppedTurn:true,turnOwnership:true,concurrentSessionsRejected:true,expiredLeaseReleases:true,physicalInputSent:false,root}));
}finally{await control.close();for(const dispose of disposers)dispose?.();}

// A long tool stays visible; an idle completed call releases ownership even
// when its conversation continues doing unrelated work without turn/end.
assert.equal(ACTIVITY_IDLE_MS,30000);
const idleHandlers={},idleDisposers=[],idleFile=path.join(root,'idle-activity.json');
installActivity({on:(name,fn)=>{idleHandlers[name]=fn;},effect:fn=>idleDisposers.push(fn()),logger:{error:error=>{throw error;}}},idleFile,{idleMs:100});
try{
 let finish;
 const pending=idleHandlers['tools/execute']({name:'windows_computer_use_wait',agent,signal:new AbortController().signal},()=>new Promise(resolve=>{finish=resolve;}));
 await new Promise(r=>setTimeout(r,1200));
 assert.equal(JSON.parse(await readFile(idleFile,'utf8')).active,true,'An executing tool must not time out as idle');
 finish(true);await pending;
 assert.equal(JSON.parse(await readFile(idleFile,'utf8')).active,true,'Completion must start a fresh idle interval');
 const deadline=Date.now()+2500;
 while(JSON.parse(readFileSync(idleFile,'utf8')).active&&Date.now()<deadline)await new Promise(r=>setTimeout(r,50));
 assert.equal(JSON.parse(readFileSync(idleFile,'utf8')).active,false,'No further desktop calls must release the indicator and ownership');
 await idleHandlers['tools/execute']({name:'windows_computer_use_screenshot',agent:{session:{id:'after-idle'},phase:{kind:'running',turn:1}}},async()=>true);
 assert.equal(JSON.parse(await readFile(idleFile,'utf8')).sessionId,'after-idle','A new desktop series may start after idle release');
 console.log(JSON.stringify({idleTimeout:true,defaultIdleMs:ACTIVITY_IDLE_MS,longActionStaysActive:true,nextSeriesReacquires:true}));
}finally{for(const dispose of idleDisposers)dispose?.();}

// Browser-lane calls run in the background. They hold the series, so turns and
// a stopped series still apply, but only a desktop call turns on the indicator.
const browserHandlers={},browserDisposers=[],browserFile=path.join(root,'browser-activity.json');
installActivity({on:(name,fn)=>{browserHandlers[name]=fn;},effect:fn=>browserDisposers.push(fn()),logger:{error:error=>{throw error;}}},browserFile);
const pageCall=(turn,args,name='snapshot')=>browserHandlers['tools/execute']({name:'mcp__wincu__windows_computer_use_'+name,arguments:args,agent:{session:{id:'web'},phase:{kind:'running',turn}},signal:new AbortController().signal},async()=>true);
const browserState=async()=>JSON.parse(await readFile(browserFile,'utf8'));
const quiet=new TakeoverControl({activityFile:browserFile,configFile,stateFile:path.join(root,'browser-state.json'),testMode:true});
quiet.disabledForTest=false;
try{
 await pageCall(1,{browserTab:'t0123456789abcdef'});
 assert.deepEqual([(await browserState()).active,(await browserState()).indicator],[true,false],'A browser-lane call holds the series without the indicator');
 // A browser task usually starts by listing windows (the routing instructions
 // say so) and may wait between page steps; neither touches the desktop.
 await pageCall(1,{},'list_windows');
 await pageCall(1,JSON.stringify({milliseconds:200}),'wait');
 assert.equal((await browserState()).indicator,false,'Listing windows and waiting keep a browser series quiet');
 // Reads of the screen or UI Automation, and element actions that start in the
 // background, use neither the pointer nor the keyboard either.
 for(const [name,args] of [['screenshot',{}],['snapshot',{windowTitle:'Notepad'}],['find',{query:'OK'}],['click',{elementId:'uia:rt:42-1'}],['invoke',{elementId:'uia:rt:42-1'}],['set_value',{elementId:'uia:rt:42-1',value:'x'}]])await pageCall(1,args,name);
 assert.equal((await browserState()).indicator,false,'Reads and background element actions keep a series quiet');
 await pageCall(1,{windowTitle:'Notepad',activate:true},'snapshot');
 assert.equal((await browserState()).indicator,true,'A read that brings a window forward shows the indicator');
 browserHandlers['session/event']({id:'web'},{type:'turn/end',data:{turn:1}});
 await pageCall(1,{browserTab:'t0123456789abcdef'});
 await quiet.begin({quiet:true});
 assert.equal(quiet.seriesHeld,true);assert.equal(quiet.active,1);
 if(quiet.config.progressOverlayEnabled){
   const status=await quiet.command('status');assert.equal(status.armed,false,'The default progress overlay cannot arm Esc for browser-only work');
   assert.equal(status.progressVisible,true,'The independently enabled progress overlay can show browser progress');
   const escape=await quiet.command('test_key',{vk:0x1b,down:true});assert.equal(escape.consumed,false);assert.equal(escape.paused,false);
   await quiet.command('test_key',{vk:0x1b,down:false});
 }else assert.ok(!quiet.child,'With progress disabled, browser-only work must not start the helper');
 await quiet.end({quiet:true});
 await pageCall(1,{elementId:'t0123456789abcdef:12',text:'x'},'type_text');
 assert.equal((await browserState()).indicator,false,'A page element id is a browser-lane call too');
 await pageCall(1,JSON.stringify({x:10,y:10}),'click');
 assert.equal((await browserState()).indicator,true,'The first desktop call of the series turns the indicator on');
 await quiet.sync();
 assert.equal((await quiet.command('status')).armed,true);
 browserHandlers['session/event']({id:'web'},{type:'turn/end',data:{turn:1}});
 await pageCall(2,{browserTab:'t0123456789abcdef'});
 assert.equal((await browserState()).indicator,false,'A new turn starts without the indicator');
 await quiet.sync();
 const deadline=Date.now()+3000;
 let status;
 do{await new Promise(r=>setTimeout(r,50));status=await quiet.command('status');}while(status.armed&&Date.now()<deadline);
 assert.equal(status.armed,false,'A browser-only turn must hide the indicator left by the previous turn');
 console.log(JSON.stringify({browserSeriesQuiet:true,discoveryQuiet:true,readsAndBackgroundElementActionsQuiet:true,activateShowsIndicator:true,browserElementIdsQuiet:true,desktopCallShowsIndicator:true,nextTurnQuietAgain:true}));
}finally{await quiet.close();for(const dispose of browserDisposers)dispose?.();}

// Only the overlay reads the model's text. With the overlay off the text stays
// in memory, and after the finished state's linger time it leaves the file.
let textSettings={progressOverlayEnabled:false,progressOverlayMode:'source'};
const textHandlers={},textDisposers=[],textFile=path.join(root,'text-activity.json');
installActivity({on:(name,fn)=>{textHandlers[name]=fn;},effect:fn=>textDisposers.push(fn()),logger:{error:error=>{throw error;}}},textFile,{lingerMs:100,getSettings:()=>textSettings});
const textSession={id:'text'},textAgent=turn=>({session:textSession,phase:{kind:'running',turn}});
const modelText=(turn,reasoning,reply)=>{
 const stream=frame=>textHandlers['agent/assistant-stream']({agent:textAgent(turn),frame}),attemptId='attempt-'+turn;
 stream({type:'start',attemptId,turn,step:1});
 stream({type:'chunk',attemptId,chunk:{type:'reasoning-delta',text:reasoning}});
 stream({type:'chunk',attemptId,chunk:{type:'text-delta',text:reply}});
};
const textCall=turn=>textHandlers['tools/execute']({name:'mcp__wincu__windows_computer_use_wait',arguments:{},agent:textAgent(turn),signal:new AbortController().signal},async()=>true);
const textEnd=turn=>textHandlers['session/event'](textSession,{type:'turn/end',data:{turn,reason:{kind:'completed'}}});
const textRaw=()=>readFileSync(textFile,'utf8'),textState=()=>JSON.parse(textRaw());
try{
 modelText(1,'REASONING_BEFORE_CALL','REPLY_BEFORE_CALL');
 await textCall(1);
 assert.equal(textState().active,true);
 assert.equal(textState().progress,undefined,'With the overlay off the file holds no progress');
 modelText(1,'REASONING_DURING_TURN','REPLY_DURING_TURN');
 await textCall(1);
 assert.doesNotMatch(textRaw(),/REASONING_|REPLY_/,'With the overlay off no model text reaches the file');
 textSettings={...textSettings,progressOverlayEnabled:true};
 await textCall(1);
 assert.match(textRaw(),/REASONING_BEFORE_CALL/,'Turned on mid-turn, the overlay gets the text kept in memory');
 assert.match(textState().progress.reply,/REPLY_DURING_TURN/);
 textSettings={...textSettings,progressOverlayEnabled:false};
 await textCall(1);
 assert.doesNotMatch(textRaw(),/REASONING_|REPLY_/,'Turned off mid-turn, the next write drops the text');
 textEnd(1);
 assert.equal(textState().active,false);
 assert.doesNotMatch(textRaw(),/REASONING_|REPLY_/,'With the overlay off the finished state holds no text either');
 textSettings={...textSettings,progressOverlayEnabled:true};
 modelText(2,'REASONING_TURN_TWO','REPLY_TURN_TWO');
 await textCall(2);
 textEnd(2);
 assert.equal(textState().progress.status,'done');assert.ok(Number.isFinite(textState().lingerUntil));
 assert.match(textRaw(),/REPLY_TURN_TWO/,'The finished state stays readable while it lingers');
 const deadline=Date.now()+3000;
 while(textRaw().includes('_TURN_TWO')&&Date.now()<deadline)await new Promise(r=>setTimeout(r,50));
 assert.equal(textState().progress,undefined,'After the linger time the file holds no progress');
 assert.equal(textState().lingerUntil,undefined);
 console.log(JSON.stringify({overlayOffKeepsTextOutOfFile:true,turnedOnShowsKeptText:true,turnedOffDropsText:true,lingerShowsFinishedState:true,lingerEndClearsText:true}));
}finally{for(const dispose of textDisposers)dispose?.();}

// An idle publisher writes nothing, so a language change reached the overlay
// preview only with the next tool call. refresh() writes it at once, and the
// takeover control (which draws the preview) takes the new language.
let idleLocale='en-US';
const localeDisposers=[],localeFile=path.join(root,'locale-activity.json');
const localeActivity=installActivity({on:()=>{},effect:fn=>localeDisposers.push(fn()),logger:{error:error=>{throw error;}}},localeFile,{getLocale:()=>idleLocale});
const localeControl=new TakeoverControl({activityFile:localeFile,stateFile:path.join(root,'locale-state.json'),testMode:true});
try{
 assert.equal(JSON.parse(readFileSync(localeFile,'utf8')).locale,'en');
 idleLocale='zh-CN';
 await new Promise(r=>setTimeout(r,1300));
 assert.equal(JSON.parse(readFileSync(localeFile,'utf8')).locale,'en','Idle, the publisher does not rewrite the file by itself');
 localeActivity.refresh();
 assert.equal(JSON.parse(readFileSync(localeFile,'utf8')).locale,'zh','refresh() writes the new language with no tool call');
 await localeControl.sync();
 assert.equal(localeControl.locale,'zh','The preview is drawn in the new language');
 console.log(JSON.stringify({idleLanguageChangeReachesPreview:true}));
}finally{await localeControl.close();for(const dispose of localeDisposers)dispose?.();}
// DeepSeek's plan: a turn's first desktop call without one is refused before
// it runs; once given, the turn's later calls go through. Turned off (the
// plugin's own grouping), nothing is asked for, and the switch applies at once.
{
 const handlers={},disposers=[];let ask=true,ran=0;
 const planFile=path.join(root,'plan-activity.json');
 const activity=installActivity({on:(name,fn)=>{handlers[name]=fn;},effect:fn=>disposers.push(fn()),logger:{error:error=>{throw error;}}},planFile,{requirePlan:()=>ask});
 const call=(turn,args)=>handlers['tools/execute']({name:'mcp__wincu__windows_computer_use_wait',arguments:args,agent:{session:{id:'plan'},phase:{kind:'running',turn}},signal:new AbortController().signal},async()=>{ran++;return {content:[]};});
 const health=await handlers['tools/execute']({name:'mcp__wincu__windows_computer_use_tools',arguments:{},agent:{session:{id:'plan'},phase:{kind:'running',turn:1}},signal:new AbortController().signal},async()=>'next');
 assert.equal(health,'next','The tool loader takes no plan and is never refused');
 const refused=await call(1,{milliseconds:1});
 assert.equal(refused.isError,true);assert.match(refused.content[0].text,/PLAN_REQUIRED:/);assert.equal(ran,0,'A refused call does nothing');
 await call(1,{milliseconds:1,plan:['等一下'],task:1});await call(1,{milliseconds:1,task:1});
 assert.equal(ran,2,'After the plan, the turn goes on without repeating it');
 assert.equal((await call(2,{milliseconds:1})).isError,true,'Each turn asks again');
 ask=false;await call(2,{milliseconds:1});assert.equal(ran,3,'Grouping by the plugin asks for nothing');
 const brief=async()=>JSON.parse(await readFile(planFile,'utf8')).progress.brief;
 await call(2,{milliseconds:1,plan:['Read items','Summarize'],task:1});
 await call(2,{milliseconds:1,plan:['Next','Finish'],task:2});
 assert.equal(await brief(),'Summarize');
 assert.equal(activity.consumePlanStepContext('plan',2).redundantPlanSeen,true);
 await call(2,{milliseconds:1,plan:['Another item'],task:4});
 assert.equal(await brief(),'Summarize');
 await call(2,{milliseconds:1,plan:['Read items','Summarize','Review'],task:3});
 assert.equal(await brief(),'Review');
 assert.equal(activity.getPlanState('plan',2).redundantPlanSeen,false);
 const other=(name,args)=>handlers['tools/execute']({name,arguments:args,agent:{session:{id:'plan'},phase:{kind:'running',turn:3}},signal:new AbortController().signal},async()=>({content:[]}));
 await other('todo_write',{todos:[{content:'Host list'}]});
 await call(3,{milliseconds:1,plan:['Check status','Open item'],task:2});
 assert.equal(await brief(),'Open item','The first CUWin plan supersedes a host todo seed');
 await other('mcp__wincu__windows_computer_use_health',{plan:['Health'],task:1});
 assert.equal(activity.getPlanState('plan',3).redundantPlanSeen,false);
 await call(3,{milliseconds:1});
 assert.equal(await brief(),'Open item','A health probe cannot change the card or its current task');
 assert.ok(PLAN_REQUIRED.startsWith('PLAN_REQUIRED:'));
 for(const dispose of disposers)dispose?.();
 console.log(JSON.stringify({planRequiredOnFirstCall:true}));
}
// Stopping the desktop (Esc, the user's stop key) stops the DeepSeek
// turn too, as DSH's stop button does: the agent is cancelled with its queue
// kept. A stopped call's result does it at once; a stop between calls is read
// from the server's state file. An ended turn is left alone.
{
 const handlers={},disposers=[],stateFile=path.join(root,'stop-state.json');
 await writeFile(stateFile,JSON.stringify({stoppedAt:0}));
 installActivity({on:(name,fn)=>{handlers[name]=fn;},effect:fn=>disposers.push(fn()),logger:{error:error=>{throw error;}}},path.join(root,'stop-activity.json'),{stateFile,stateIntervalMs:20});
 const cancels=[];
 const agent={session:{id:'stop-a'},phase:{kind:'running',turn:1},cancel:(...args)=>cancels.push([agent.phase.turn,...args])};
 const call=(next=async()=>({content:[]}))=>handlers['tools/execute']({name:'mcp__wincu__windows_computer_use_click',arguments:{x:1,y:2},agent,signal:new AbortController().signal},next);
 const stop={isError:true,content:[{type:'text',text:'Error: COMPUTER_USE_STOPPED_BY_USER: Stopped by user'}]};
 const end=(turn,kind='aborted')=>handlers['session/event'](agent.session,{type:'turn/end',data:{turn,reason:{kind}}});
 const nextTurn=turn=>{agent.phase={kind:'running',turn};};
 const writeStop=(turn,at=Date.now())=>atomicJson(stateFile,{
   stoppedAt:at,stopEventSeriesKey:JSON.stringify([agent.session.id,turn]),
 });
 const cancellation=turn=>[turn,{kind:'user'},{keepInbox:true}];

 // A stop returned by the tool is applied immediately. The same event may
 // reach the host through the worker's file after another turn starts.
 const firstStop=Date.now();
 await call(async()=>stop);
 assert.deepEqual(cancels,[cancellation(1)]);
 end(1);
 nextTurn(2);await call();
 writeStop(1,firstStop);
 await delay(140);
 assert.deepEqual(cancels,[cancellation(1)],'A late stop event cannot stop the next turn');

 // A stop error from an aborted tool may arrive after the agent object
 // has already moved on to another turn.
 let finishOld;
 const old=call(()=>new Promise(resolve=>{finishOld=resolve;}));
 end(2);nextTurn(3);await call();
 finishOld(stop);
 assert.equal(await old,stop);
 assert.deepEqual(cancels,[cancellation(1)],'A late tool result cannot stop the next turn');

 // No tool is running while the model thinks. A keyed stop from the
 // matching worker still cancels the running turn, and only once.
 await delay(25);
 writeStop(3);
 for(let i=0;i<50&&cancels.length<2;i++)await delay(20);
 assert.deepEqual(cancels,[cancellation(1),cancellation(3)],'A stop between calls cancels the current turn');
 await call(async()=>stop);
 assert.deepEqual(cancels,[cancellation(1),cancellation(3)],'The watcher and tool result cancel only once');

 end(3);nextTurn(4);await call();end(4,'completed');
 await delay(25);
 writeStop(4);
 await delay(140);
 assert.equal(cancels.length,2,'A finished turn is not cancelled');
 for(const dispose of disposers)dispose?.();
 console.log(JSON.stringify({stopEndsTheTurn:true,lateStopDoesNotCancelNewTurn:true}));
}
// Session B hitting COMPUTER_USE_BUSY while Session A owns the desktop receives
// actionable recovery guidance (without leaking Session A details) and may call
// passive wait (without plan or busy rejection), waking early when Session A ends.
{
 const handlers={},disposers=[];let nextCalled=0;
 installActivity({on:(name,fn)=>{handlers[name]=fn;},effect:fn=>disposers.push(fn()),logger:{error:error=>{throw error;}}},path.join(root,'busy-wait-activity.json'),{requirePlan:()=>true});
 const sA={id:'sess-a'},sB={id:'sess-b'};
 await handlers['tools/execute']({name:'mcp__wincu__windows_computer_use_click',arguments:{x:5,y:5,plan:['任务一'],task:1},agent:{session:sA,phase:{kind:'running',turn:1}},signal:new AbortController().signal},async()=>({content:[]}));
 let busyErr=null;
 try{
  await handlers['tools/execute']({name:'mcp__wincu__windows_computer_use_list_windows',arguments:{},agent:{session:sB,phase:{kind:'running',turn:1}},signal:new AbortController().signal},async()=>({content:[]}));
 }catch(e){busyErr=e;}
 assert.ok(busyErr,'Session B must be rejected with COMPUTER_USE_BUSY while Session A owns desktop');
 assert.match(busyErr.message,/COMPUTER_USE_BUSY:/);
 assert.match(busyErr.message,/wait\(\{\s*milliseconds:/);
 assert.match(busyErr.message,/Do not inspect processes/);
 assert.equal(busyErr.message.includes('sess-a'),false,'Must never leak owner sessionId');
 // Passive wait without plan succeeds while busy, does NOT call backend, and wakes early when Session A finishes.
 const t0=Date.now();
 setTimeout(()=>{handlers['session/event'](sA,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});},180);
 const waitRes=await handlers['tools/execute']({name:'mcp__wincu__windows_computer_use_wait',arguments:{milliseconds:4000},agent:{session:sB,phase:{kind:'running',turn:1}},signal:new AbortController().signal},async()=>{nextCalled++;return {content:[]};});
 const elapsed=Date.now()-t0;
 assert.equal(nextCalled,0,'Passive busy-wait must not invoke desktop backend');
 assert.notEqual(waitRes.isError,true);
 assert.deepEqual(waitRes.value,{content:waitRes.content},'DSH 0.3 validates middleware result.value');
 const waitMeta=JSON.parse(waitRes.content[0].text);
 assert.equal(waitMeta.ok,true);
 assert.equal(waitMeta.desktopBusy,false);
 assert.ok(elapsed<2000,`Passive busy-wait must wake early once owner finishes, took ${elapsed}ms`);
 // Abort during the final sleep tick (e.g. 90ms wait aborted at 20ms) MUST return cancelled rather than ok.
 await handlers['tools/execute']({name:'mcp__wincu__windows_computer_use_click',arguments:{x:5,y:5,plan:['任务二'],task:1},agent:{session:sA,phase:{kind:'running',turn:2}},signal:new AbortController().signal},async()=>({content:[]}));
 const abortCtrl=new AbortController();
 setTimeout(()=>abortCtrl.abort({kind:'user'}),20);
 const abortedWait=await handlers['tools/execute']({name:'mcp__wincu__windows_computer_use_wait',arguments:{milliseconds:90},agent:{session:sB,phase:{kind:'running',turn:1}},signal:abortCtrl.signal},async()=>{nextCalled++;return {content:[]};});
 assert.equal(nextCalled,0,'Aborted passive busy-wait must not invoke desktop backend');
 assert.equal(abortedWait.isError,true,'Passive busy-wait aborted during final tick must report error');
 assert.match(abortedWait.content[0].text,/COMPUTER_USE_STOPPED_IN_DSH|COMPUTER_USE_CANCELLED/);
 // Wait with activate:true MUST stay guarded when busy.
 await assert.rejects(
  handlers['tools/execute']({name:'mcp__wincu__windows_computer_use_wait',arguments:{milliseconds:50,activate:true,plan:['激活'],task:1},agent:{session:sB,phase:{kind:'running',turn:1}},signal:new AbortController().signal},async()=>({content:[]})),
  /COMPUTER_USE_BUSY/,
  'wait with activate:true must remain blocked while another conversation owns the desktop'
 );
 for(const dispose of disposers)dispose?.();
 console.log(JSON.stringify({busyWaitEarlyWake:true,elapsed}));
}

// Two DSH conversations may interleave independent browser turns. One MCP
// dispatch at a time, with the active overlay and stop key following it.
{
 const handlers={},disposers=[],file=path.join(root,'dual-activity.json');
 const activity=installActivity({on:(n,f)=>{handlers[n]=f;},effect:f=>disposers.push(f()),logger:{error:e=>{throw e;}}},file);
 const first='t0000000000000001',second='t0000000000000002',popup='t0000000000000003',batchPopup='t0000000000000004';
 const invoke=(id,tool,args,run=async()=>({content:[]}),signal=new AbortController().signal)=>
  handlers['tools/execute']({agent:{session:{id},phase:{kind:'running',turn:1}},signal,name:'mcp__wincu__windows_computer_use_'+tool,arguments:JSON.stringify(args)},run);
 const end=id=>handlers['session/event']({id},{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
 const state=async()=>JSON.parse(await readFile(file,'utf8'));
 let writes=0;
 const forbidden=async()=>{writes++;throw Error('unexpected dispatch');};
 try{
  await invoke('a','list_windows',{});
  await invoke('a','batch',{recipe:{op:'list'}});
  let finish;
  const opening=invoke('a','set_value',{elementId:'new-tab'},()=>new Promise(resolve=>{finish=resolve;}));
  const queued=invoke('b','list_windows',{},async()=>{assert.equal((await state()).sessionId,'b');return {content:[]};});
  const late=assert.rejects(invoke('c','click',{browserTab:first},forbidden),/COMPUTER_USE_BUSY/);
  const cancelled=assert.rejects(invoke('d','find',{browserTab:second},forbidden),/COMPUTER_USE_CANCELLED/);
  end('d');
  assert.equal((await state()).sessionId,'a');
  // Verify value.content fallback (DSH 0.3 canonical result shape without top-level content).
  finish({value:{content:[{type:'text',text:JSON.stringify({ok:true,opened:{id:first}})}]}});
  await Promise.all([opening,queued,late,cancelled]);
  await invoke('b','batch',{experience:{operation:'list'}});
  await invoke('b','find',{browserTab:second});
  // Single-tab invoke/focus/move/drag & scroll_until batch on tab A must share safely with tab B.
  await invoke('a','invoke',{elementId:first+':4'});
  await invoke('a','focus',{elementId:first+':4'});
  await invoke('a','move',{elementId:first+':4'});
  await invoke('a','drag',{fromElementId:first+':4',toElementId:first+':5'});
  await invoke('a','batch',{browserTab:first,steps:[
    {action:'scroll_until',arguments:{containerElementId:first+':9',find:{text:'More'}}},
    {action:'click',arguments:{elementId:first+':4'}},
  ]},async()=>({content:[{type:'text',text:JSON.stringify({ok:true,steps:[{action:'click',openedTabs:[{id:batchPopup}]}]})}]}));
  assert.equal((await state()).sessionId,'a');
  // Click returning trusted openedTabs reserves the spawned popup tab for session A.
  await invoke('a','click',{browserTab:first,elementId:first+':7'},async()=>({
    content:[{type:'text',text:JSON.stringify({ok:true,openedTabs:[{id:popup,url:'https://example.com/pop'}]})}]
  }));
  for(const [tool,args] of [
   ['click',{browserTab:popup,elementId:popup+':1'}],
   ['click',{browserTab:batchPopup,elementId:batchPopup+':1'}],
   ['click',{elementId:'web:'+first+':5'}],['click',{x:1,y:5}],['snapshot',{browserTab:second,activate:true}],
   ['drag',{fromElementId:second+':1',toElementId:first+':2'}],
   ['drag',{fromElementId:second+':1',toElementId:'2'}],
   ['batch',{browserTab:second,steps:[{action:'scroll_until',arguments:{containerElementId:first+':9',find:{text:'More'}}}]}],
   ['batch',{browserTab:second,steps:[{action:'scroll_until',arguments:{target:{browserTab:first},find:{text:'More'}}}]}],
   ['batch',{browserTab:second,steps:[{action:'click',arguments:{elementId:first+':4'}}]}],
   ['batch',{browserTab:second,steps:[{action:'launch_app',arguments:{target:'example'}}]}],
   ['batch',{recipe:{op:'run'}}],
  ])await assert.rejects(invoke('b',tool,args,forbidden),/COMPUTER_USE_BUSY/);
  assert.equal(writes,0);
  end('a');
  assert.equal((await state()).sessionId,'b');
  assert.equal(activity.getTurnTimeline('a',1).status,'done');
  await invoke('b','click',{browserTab:first});
  end('b');
  assert.equal((await state()).active,false);
 }finally{for(const dispose of disposers)dispose?.();}
 console.log(JSON.stringify({dualBrowserTurns:true,conflictDispatches:writes}));
}

// A keyed hardware stop must also cancel the other live browser turn and any queued call,
// and stopped-turn short-circuit must include error.message (DSH 0.3 lossless JSON contract).
{
 const handlers={},disposers=[],stateFile=path.join(root,'dual-stop.json'),stops=[];
 installActivity({on:(n,f)=>{handlers[n]=f;},effect:f=>disposers.push(f()),logger:{error:e=>{throw e;}}},path.join(root,'dual-stop-activity.json'),{stateFile,stateIntervalMs:15});
 const run=(id,next)=>handlers['tools/execute']({name:'windows_computer_use_find',arguments:{browserTab:'t'+id},agent:{session:{id},phase:{kind:'running',turn:1},cancel:()=>stops.push(id)}},next);
 try{
  await run('a',async()=>({content:[]}));
  let finish;
  const pending=run('b',()=>new Promise(resolve=>{finish=resolve;}));
  const blocked=assert.rejects(run('c',()=>assert.fail('queued after stop')),/COMPUTER_USE_CANCELLED/);
  atomicJson(stateFile,{stoppedAt:Date.now(),stopEventSeriesKey:JSON.stringify(['b',1])});
  await blocked;
  assert.deepEqual(stops.sort(),['a','b']);
  finish({content:[]});await pending;
  const stoppedShort=await run('a',()=>assert.fail('stopped turn must short-circuit'));
  assert.equal(stoppedShort.isError,true);
  assert.equal(typeof stoppedShort.error?.message,'string','DSH 0.3 requires error.message on isError short-circuit');
  assert.match(stoppedShort.error.message,/COMPUTER_USE_CANCELLED/);
 }finally{for(const dispose of disposers)dispose?.();}
}
{
 const handlers={},disposers=[],file=path.join(root,'failed-switch.json');
 installActivity({on:(n,f)=>{handlers[n]=f;},effect:f=>disposers.push(f()),logger:{error:e=>{throw e;}}},file);
 const run=(id,next)=>handlers['tools/execute']({name:'windows_computer_use_find',arguments:{browserTab:'t'+id},agent:{session:{id},phase:{kind:'running',turn:1}}},next);
 try{
  await run('a',async()=>({content:[]}));
  await run('b',async()=>({content:[]}));
  const fs=await import('node:fs/promises');
  await fs.rename(file,file+'.saved');
  await fs.mkdir(file);
  await assert.rejects(run('a',()=>assert.fail('unpublished switch')),/COMPUTER_USE_BUSY/);
  await fs.rmdir(file);
  await run('a',async()=>({content:[]}));
 }finally{for(const dispose of disposers)dispose?.();}
}
