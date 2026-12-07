// Replay one conversation through DSH's own Conversation assembler
// (ConversationNodeAssembler of @deepseek-ai/dsh-client-ui-conversation) with
// this plugin's conversation Definitions, once per host bundle given on the
// command line. A window that starts in the middle of a turn, an older page
// loaded with "load earlier", and a live tail must give one series per turn and
// no error (#76). The 0.5.5 Definition, which started a Context on every event,
// runs alongside as a control: DSH 0.1.5 rejects it with "more than one start Match".
//
// Usage: node test/host-conversation-replay.mjs <dsh-client-ui-conversation>/lib/client.js ...
// Each bundle runs in a vm context whose only real module is React from this
// repository's devDependencies; every other import is an inert stub.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';

const require=createRequire(import.meta.url);
const modules={react:require('react'),'react/jsx-runtime':require('react/jsx-runtime')};
const bundles=process.argv.slice(2);
if(!bundles.length&&process.env.WCU_HOST_MODULES){
  bundles.push(path.join(process.env.WCU_HOST_MODULES,'@deepseek-ai','dsh-client-ui-conversation','lib','client.js'));
}
if(!bundles.length)throw Error('Pass an assembler bundle path or set WCU_HOST_MODULES');

const stub=new Proxy(function(){},{get:(_target,key)=>key==='__esModule'?true:stub,apply:()=>stub,construct:()=>({})});
function load(file){
  let exported;
  const sandbox={window:{__ModuleLoader__:{load:entry=>{exported=entry.factory(name=>modules[name]??stub);}}},
    console,setTimeout,clearTimeout,queueMicrotask,structuredClone,TextEncoder,TextDecoder,URL,AbortController,Intl};
  sandbox.globalThis=sandbox;
  vm.runInNewContext(readFileSync(file,'utf8'),sandbox,{filename:file});
  return exported;
}

// The plugin's own Definition, taken from client.js the way DSH receives it.
const definitions=[];
const plugin=load(fileURLToPath(new URL('../mcp/client.js',import.meta.url)));
const slots={inject:()=>{},register:()=>()=>{}};
plugin.apply({effect:fn=>fn(),slots,locale:{register:()=>()=>{},bind:()=>key=>key},
  inject:(names,fn)=>{if(names.includes('uiConversation'))fn({slots,uiConversation:{events:{register:definition=>{definitions.push(definition);return ()=>{};}}}});}});
const series=definitions.find(definition=>definition.kind==='wincu-series');
assert.ok(series,'client.js must register the wincu-series Definition');
const tasks=definitions.find(definition=>definition.kind==='wincu-tasks');
assert.ok(tasks,'client.js must register the wincu-tasks Definition');
const previous={...series,match:event=>['turn/start','turn/end','tool/call','tool/result'].includes(event.type)&&Number.isInteger(event.data?.turn)?{id:String(event.data.turn),role:'start'}:null};

const tool=name=>'mcp__wincu__windows_computer_use_'+name;
// Results are built the way each host line's createToolResultMessage builds
// them (@deepseek-ai/dsh-llm lib/types/message.js): DSH 0.1.7 and later send a
// tool message with toolCallId, DSH 0.1.5 a user message holding one
// tool-result block. Neither has a top-level callId.
const toolMessages=version=>{const [major,minor,patch]=version.split(/[.-]/).map(Number);return major>0||minor>1||minor===1&&patch>=7;};
const resultMessage=(version,callId,error)=>{
  const content=[{type:'text',text:error??JSON.stringify({ok:true,verification:'observed'})}];
  const isError=Boolean(error);
  return toolMessages(version)?{role:'tool',source:{kind:'tool',callId},toolCallId:callId,content,isError}
    :{role:'user',source:{kind:'tool',callId},content:[{type:'tool-result',toolCallId:callId,content,isError}]};
};
const call=(seq,turn,callId,name,args={})=>({seq,time:1000+seq,type:'tool/call',data:{turn,callId,name,arguments:args}});
const result=(version,seq,turn,callId,error)=>({seq,time:1000+seq,type:'tool/result',data:{turn,message:resultMessage(version,callId,error)}});
const start=(seq,turn)=>({seq,time:1000+seq,type:'turn/start',data:{turn}});
const end=(seq,turn,kind='completed')=>({seq,time:1000+seq,type:'turn/end',data:{turn,reason:{kind}}});
// Turn 1 also calls a tool of another plugin, which the series ignores.
const conversation=version=>[
  start(0,1),call(1,1,'a',tool('click')),result(version,2,1,'a'),call(3,1,'b','read_file'),result(version,4,1,'b'),end(5,1),
  start(6,2),call(7,2,'c',tool('screenshot')),result(version,8,2,'c'),end(9,2),
  start(10,3),call(11,3,'d',tool('type_text')),result(version,12,3,'d'),end(13,3)
];
const record=event=>({type:'event',event});
const scenarios={
  // The loaded window starts inside turn 1; "load earlier" brings its start.
  'window starts mid-turn, then load earlier, then live tail':(assembler,between)=>{assembler.replaceWindow(between(3,9),true);assembler.prepend(between(0,2),false);for(const entry of between(10,13))assembler.append(entry);},
  'window starts at a turn, then load earlier':(assembler,between)=>{assembler.replaceWindow(between(6,13),true);assembler.prepend(between(0,5),false);},
  'whole history, then live tail':(assembler,between)=>{assembler.replaceWindow(between(0,9),false);for(const entry of between(10,13))assembler.append(entry);}
};
const chatView={target:'chat',create:()=>({replace:()=>null,apply:()=>null})};
const createAssembler=(host,entries)=>new host.ConversationNodeAssembler(
  {entries:()=>entries,fallbackEntry:()=>undefined},
  {entries:()=>[chatView]},
);
const run=(host,definition,scenario,events)=>{
  const assembler=createAssembler(host,[definition]);
  scenario(assembler,(from,to)=>events.filter(event=>event.seq>=from&&event.seq<=to).map(record));
  // States come from the vm realm; compare them as plain JSON.
  return JSON.parse(JSON.stringify(Object.fromEntries([...assembler.contexts.values()].filter(context=>context.kind==='wincu-series').map(context=>[context.id,context.state??null]))));
};

function taskLifecycle(host,version){
  const assembler=createAssembler(host,[tasks,series]);
  assembler.activateTarget('chat');
  const add=event=>{
    assembler.append(record(event));
    assembler.flush();
  };
  const get=(kind,id)=>[...assembler.contexts.values()].find(context=>context.kind===kind&&context.id===id)?.current.get('chat');
  const task=id=>get(tasks.kind,id);
  const summary=id=>get(series.kind,id);

  add(start(0,1));
  add(call(1,1,'missing-plan',tool('screenshot')));
  assert.equal(task('1')?.visibility,'visible','The first call materializes the chat target');
  const key=task('1').key;
  add(result(version,2,1,'missing-plan','Error: PLAN_REQUIRED: Nothing was done.'));
  assert.equal(task('1')?.visibility,'hidden','Refused first call hides its materialized target');
  assert.equal(task('1')?.key,key);

  add(call(3,1,'retry',tool('screenshot'),{plan:['Find the document','Check its contents'],task:1}));
  assert.equal(task('1')?.visibility,'visible','A valid retry shows the target again');
  assert.equal(task('1')?.key,key);
  add(result(version,4,1,'retry'));
  add(call(5,1,'own-tool','read_image'));
  add(result(version,6,1,'own-tool'));
  add(end(7,1));
  assert.equal(task('1')?.visibility,'hidden','Completed turn hides its materialized target');
  assert.equal(task('1')?.key,key);
  assert.equal(summary('1')?.groupTree,'turn','The computer-use summary is visible outside the collapsed tool process');
  assert.ok(summary('1')?.data.calls.some(item=>item.id==='retry'&&item.status==='completed'));
  assert.ok(!summary('1')?.data.calls.some(item=>item.id==='own-tool'),'The series contains only computer-use calls');

  add(start(8,2));
  add(call(9,2,'interrupted',tool('click')));
  const stoppedKey=task('2')?.key;
  assert.ok(stoppedKey);
  add(result(version,10,2,'interrupted','Error: COMPUTER_USE_STOPPED_BY_USER: stopped'));
  add(end(11,2,'aborted'));
  assert.equal(task('2')?.visibility,'hidden','Stopped turn hides its materialized target');
  assert.equal(task('2')?.key,stoppedKey);
  assert.equal(summary('2')?.data.calls[0].status,'stopped');
}

const report=[];
for(const bundle of bundles){
  const version=JSON.parse(readFileSync(path.join(path.dirname(bundle),'..','package.json'),'utf8')).version;
  const host=load(bundle);
  assert.equal(typeof host?.ConversationNodeAssembler,'function',`${bundle} exports no ConversationNodeAssembler`);
  const entry={host:version,results:toolMessages(version)?'tool message':'tool-result block',fixed:{},previous:{}},events=conversation(version);
  taskLifecycle(host,version);
  entry.taskLifecycle='ok';
  for(const [name,scenario] of Object.entries(scenarios)){
    const states=run(host,series,scenario,events);
    for(const [turn,callId] of [['1','a'],['2','c'],['3','d']]){
      const state=states[turn];
      assert.ok(state,`${version} ${name}: turn ${turn} has no series state`);
      assert.equal(state.ended,true,`${version} ${name}: turn ${turn} did not end`);
      assert.deepEqual(state.calls.map(item=>[item.id,item.status]),[[callId,'completed']],`${version} ${name}: turn ${turn} calls`);
    }
    entry.fixed[name]='ok';
    try{run(host,previous,scenario,events);entry.previous[name]='ok';}
    catch(error){entry.previous[name]='throws: '+error.message;}
  }
  report.push(entry);
}
console.log(JSON.stringify(report,null,1));
