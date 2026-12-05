// The conversation shows each computer-use step, and one summary row per turn,
// from DSH's own tool results. DSH 0.1.7 and later send a result as
// {role:'tool', toolCallId, source:{callId}, content, isError}; DSH 0.1.5 wraps
// it in a {type:'tool-result'} block of a user message. Neither has a top-level
// callId, which the summary matched on, so every step of every turn stayed
// "working" and every summary read "Incomplete". The messages below are built
// the way each line's createToolResultMessage builds them
// (@deepseek-ai/dsh-llm lib/types/message.js). React from devDependencies; no
// desktop access.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import vm from 'node:vm';

const require=createRequire(import.meta.url);
const React=require('react'),{renderToStaticMarkup}=require('react-dom/server');
const modules={react:React,'react/jsx-runtime':require('react/jsx-runtime')};
const stub=new Proxy(function(){},{get:(_target,key)=>key==='__esModule'?true:stub,apply:()=>stub,construct:()=>({})});
let plugin;
vm.runInNewContext(readFileSync(new URL('../mcp/client.js',import.meta.url),'utf8'),{window:{__ModuleLoader__:{load:entry=>{plugin=entry.factory(name=>modules[name]??stub);}}},console});
const definitions=[],views=new Map();
const slots={
  inject:(_name,factory)=>{const out=factory();if(out&&typeof out.next==='function')for(const _ of out);},
  register:(entry,component)=>{views.set(entry.name+':'+entry.key,component);return ()=>{};}
};
plugin.apply({effect:fn=>fn(),slots,locale:{register:()=>()=>{},bind:()=>key=>key},
  inject:(names,fn)=>{if(names.includes('uiConversation'))fn({slots,uiConversation:{events:{register:definition=>{definitions.push(definition);return ()=>{};}}}});}});
const series=definitions.find(definition=>definition.kind==='wincu-series');
assert.ok(series,'client.js registers the wincu-series Definition');
const tool=name=>'mcp__wincu__windows_computer_use_'+name;
const StepRow=views.get('tool.call.toolview:'+tool('wait')),SeriesRow=views.get('conversation.chat.node:wincu-series');
assert.ok(StepRow&&SeriesRow,'client.js registers the step and series rows');
const t=key=>key,state=html=>/class="wcu-(?:activity|steps)-state">([^<]*)</.exec(html)?.[1];

const hosts={
  // DSH 0.1.7 – 0.2.2
  '0.2':(callId,content,isError=false)=>({role:'tool',source:{kind:'tool',callId},toolCallId:callId,content,isError,id:'m-'+callId}),
  // DSH 0.1.5 and older
  '0.1.5':(callId,content,isError=false)=>({role:'user',source:{kind:'tool',callId},content:[{type:'tool-result',toolCallId:callId,content,isError}],id:'m-'+callId})
};
const text=value=>[{type:'text',text:JSON.stringify(value)}];
const ok=text({ok:true,milliseconds:2500,verification:'observed'});
const failed=[{type:'text',text:'Error: ELEMENT_NOT_FOUND: no such element'}];
const stopped=[{type:'text',text:'Error: COMPUTER_USE_STOPPED_BY_USER: The user stopped this operation series.'}];
const replay=events=>{
  let context;
  for(const event of events){
    const match=series.match(event);if(!match)continue;
    const full={...match,event};
    context=match.role==='start'?series.start({},full):series.update({state:context},full);
  }
  // States come from the vm realm; compare them as plain JSON.
  return JSON.parse(JSON.stringify(context));
};
const turn=(make,results)=>replay([
  {seq:1,type:'turn/start',data:{turn:1}},
  ...results.flatMap(([callId,name,args,content,isError],index)=>[
    {seq:10+index*2,type:'tool/call',data:{turn:1,step:index+1,callId,name:tool(name),arguments:args}},
    {seq:11+index*2,type:'tool/result',data:{turn:1,step:index+1,message:make(callId,content,isError)}}]),
  {seq:99,type:'turn/end',data:{turn:1,reason:{kind:'completed'}}}
]);
const status=html=>/data-wincu-status="([^"]*)"/.exec(html)?.[1];
const summary=calls=>status(renderToStaticMarkup(React.createElement(SeriesRow,{node:{data:calls},t})));

for(const [host,make] of Object.entries(hosts)){
  const done=turn(make,[['c1','wait','{"milliseconds":2500}',ok],['c2','wait',{milliseconds:2500},ok]]);
  assert.deepEqual(done.calls.map(call=>[call.id,call.status]),[['c1','completed'],['c2','completed']],host+': both results match their calls');
  assert.equal(summary(done),'completed',host+': a turn whose steps all completed reads Completed');
  const mixed=turn(make,[['c1','wait',{},ok],['c2','click',{x:1,y:2},failed,true],['c3','type_text',{text:'x'},stopped,true]]);
  assert.deepEqual(mixed.calls.map(call=>[call.id,call.status]),[['c1','completed'],['c2','failed'],['c3','stopped']],host+': failed and stopped results');
  assert.equal(summary(mixed),'stopped',host+': a stopped step makes the turn Stopped');
  const unanswered=turn(make,[['c1','wait',{},ok]]);unanswered.calls.push({id:'lost',name:tool('click'),args:{},seq:50,status:'working'});
  assert.equal(summary(unanswered),'failed',host+': a step with no result leaves the turn Incomplete');
}

// Step rows. DSH 0.2 passes phase and a node holding the result message; DSH
// 0.1.5 passes the node alone (kind, call.argsRaw, content, isError).
const step=props=>state(renderToStaticMarkup(React.createElement(StepRow,{toolName:tool('wait'),t,...props})));
assert.equal(step({phase:'result',block:{kind:'result',call:{name:tool('wait'),arguments:{milliseconds:2500}},message:hosts['0.2']('c1',ok)}}),'completed');
assert.equal(step({phase:'result',block:{kind:'result',call:{name:tool('wait'),arguments:{}},message:hosts['0.2']('c1',failed,true)}}),'failedAction');
assert.equal(step({phase:'start',block:{callId:'c1',name:tool('wait'),arguments:{}}}),'working');
assert.equal(step({block:{kind:'result',callId:'c1',call:{name:tool('wait'),argsRaw:'{"milliseconds":2500}'},content:ok,isError:false}}),'completed','0.1.5 finished step');
assert.equal(step({block:{kind:'result',callId:'c1',call:{name:tool('wait'),argsRaw:'{}'},content:stopped,isError:true}}),'stoppedAction','0.1.5 stopped step');
assert.equal(step({block:{callId:'c1',name:tool('wait'),argsRaw:'{"milliseconds":2500}'}}),'working','0.1.5 running step');
// The chat's step list shows from the first step, live, at the Turn level, so
// a finished Turn's folded process never hides it (DSH group tree).
{
  const start={seq:1,type:'turn/start',data:{turn:1}};
  assert.equal(series.buildViewNode({key:'k',id:'1',state:replay([start])}),null,'No list before the first step');
  const live=replay([start,{seq:10,type:'tool/call',data:{turn:1,step:1,callId:'c1',name:tool('activate_window'),arguments:{windowTitle:'无标题 - 记事本'}}}]);
  const node=series.buildViewNode({key:'k',id:'1',state:live});
  assert.equal(node.groupTree,'turn','The list stands outside the folded process');
  const html=renderToStaticMarkup(React.createElement(SeriesRow,{node,t}));
  assert.match(html,/data-step="working"/);assert.match(html,/step_window「无标题 - 记事本」/);
  assert.equal(status(html),'working','A running list');
  // Grey icons drawn as SVG, so DSH's styles cannot reshape them; no title row.
  assert.match(html,/<li data-step="working"><svg /);assert.doesNotMatch(html,/<summary|wcu-steps-title/);
  const done=turn(hosts['0.2'],[['c1','keypress',{keys:['Ctrl','S']},ok]]);
  const finished=renderToStaticMarkup(React.createElement(SeriesRow,{node:{data:done},t}));
  assert.match(finished,/data-step="completed"/);assert.match(finished,/step_key Ctrl\+S/);
  // Finished waits are left out and a repeated step shares its line; a stopped
  // step says so.
  const moves=turn(hosts['0.2'],[['c1','move',{x:1,y:2},ok],['c2','wait',{milliseconds:500},ok],['c3','move',{x:3,y:4},ok],['c4','drag',{},ok],['c5','ocr',{},stopped,true]]);
  const merged=renderToStaticMarkup(React.createElement(SeriesRow,{node:{data:moves},t}));
  assert.deepEqual([...merged.matchAll(/<li data-step="(\w+)">.*?<span>([^<]*)<\/span>(?:<span class="wcu-step-note">([^<]*)<\/span>)?/g)].map(m=>m.slice(1).filter(Boolean).join(' ')),['completed step_move ×2','completed step_drag','stopped step_ocr stoppedAction']);
  // DeepSeek's own name for a step (the step argument) comes first; calls in a
  // row with the same name share one line, in the latest call's state.
  const rows=html=>[...html.matchAll(/<li data-step="(\w+)">.*?<span>([^<]*)<\/span>(?:<span class="wcu-step-note">([^<]*)<\/span>)?/g)].map(m=>m.slice(1).filter(Boolean).join(' '));
  const named=turn(hosts['0.2'],[['c1','move',{x:1,y:2,step:'找到要拖动的图标'},ok],['c2','move',{x:3,y:4,step:' 找到要拖动的图标 '},ok],['c3','drag',{step:'把图标拖到「素材」文件夹'},ok],['c4','screenshot',{},ok]]);
  assert.deepEqual(rows(renderToStaticMarkup(React.createElement(SeriesRow,{node:{data:named},t}))),['completed 找到要拖动的图标','completed 把图标拖到「素材」文件夹','completed step_see']);
  const going=replay([start,{seq:10,type:'tool/call',data:{turn:1,callId:'n1',name:tool('move'),arguments:{step:'找到图标'}}},{seq:11,type:'tool/result',data:{turn:1,message:hosts['0.2']('n1',ok)}},{seq:12,type:'tool/call',data:{turn:1,callId:'n2',name:tool('move'),arguments:{step:'找到图标'}}}]);
  assert.deepEqual(rows(renderToStaticMarkup(React.createElement(SeriesRow,{node:{data:going},t}))),['working 找到图标']);
  // After the turn, a long list keeps its last five steps.
  const long=turn(hosts['0.2'],Array.from({length:11},(_,i)=>['c'+i,'keypress',{keys:['F'+(i+1)]},ok]));
  const folded=renderToStaticMarkup(React.createElement(SeriesRow,{node:{data:long},t}));
  assert.match(folded,/stepsEarlier/);assert.equal(folded.match(/<li data-step=/g).length,5);assert.match(folded,/step_key F11/);assert.doesNotMatch(folded,/step_key F6</);
}
console.log('PASS series and step rows read DSH 0.2 and DSH 0.1.5 tool results: completed, failed, stopped and unanswered steps');
