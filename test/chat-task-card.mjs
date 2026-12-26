// While DSH works, the chat shows a task card at the bottom of the turn, like
// Claude's task list: DeepSeek's plan (the tools' display-only plan and task
// arguments), or calls of one kind grouped when there is no plan. It stays
// under the newest streamed text and is gone once the turn ends. The per-call
// rows are hidden markers. React from devDependencies; no desktop access.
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
const tasks=definitions.find(definition=>definition.kind==='wincu-tasks');
const TaskCard=views.get('conversation.chat.node:wincu-tasks');
assert.ok(tasks&&TaskCard,'client.js registers the wincu-tasks Definition and its card');

const tool=name=>'mcp__wincu__windows_computer_use_'+name;
const ok=[{type:'text',text:JSON.stringify({ok:true,verification:'observed'})}];
const failed=[{type:'text',text:'Error: ELEMENT_NOT_FOUND: no such element'}];
const result=(callId,content,isError=false)=>({role:'tool',source:{kind:'tool',callId},toolCallId:callId,content,isError,id:'m-'+callId});
const t=key=>({listSep:'、'})[key]??key;
// Replays events through the Definition the way DSH's ConversationNodeAssembler
// does, enforcing its materialized-target invariant: once a Definition returns a
// chat node, later updates may hide it with visibility:'hidden' but must never
// withdraw it back to null.
function session(){
  let context,seq=1;
  const current=new Map();
  const build=()=>{
    const previous=current.get('chat')??null;
    const node=tasks.buildViewNode(context);
    if(node===null&&previous!==null)throw new Error('conversation Definition "wincu-tasks" withdrew materialized target "chat"; return the same key with hidden visibility instead');
    if(node!==null){
      assert.equal(node.key,context.key,'Node key stays stable across updates');
      assert.equal(node.target,'chat','Node target stays chat');
    }
    current.set('chat',node);
    return node;
  };
  const feed=(type,data)=>{
    const event={seq:seq++,type,data:{turn:1,...data}},match=tasks.match(event);
    if(!match)return;
    const full={...match,event},next=match.role==='start'?tasks.start({},full):tasks.update({state:context.state},full);
    context={key:'wincu-tasks:1',id:'1',start:{location:{kind:'turn'}},state:next,current};
    build();
  };
  return {
    feed,
    call:(id,name,args,content=ok,isError=false)=>{feed('tool/call',{callId:id,name:tool(name),arguments:args});if(content)feed('tool/result',{message:result(id,content,isError)});},
    node:()=>current.get('chat')??null,
    get state(){return context.state;}
  };
}
const rows=node=>{
  const html=renderToStaticMarkup(React.createElement(TaskCard,{node,t}));
  return [...html.matchAll(/<li data-task="([a-z]+)">.*?<\/svg><span>([^<]*)<\/span>(?:<div class="wcu-task-step">([^<]*)(?:<span class="wcu-task-failed">([^<]*)<\/span>)?<\/div>)?<\/li>/g)].map(match=>[match[1],match[2],match[3]??null,match[4]??null].filter(value=>value!==null));
};

{
  const s=session();
  s.feed('turn/start',{});
  assert.equal(s.node(),null,'No card before the first desktop call');
  const before=s.state;s.feed('assistant/live-chunk',{step:1});
  assert.equal(s.state,before,'Streamed text before any call leaves the state alone');
  s.call('c1','snapshot',{plan:['打开 Edge 新窗口','用必应搜索“晴天”','滚动到页面最底部'],task:1},null);
  let node=s.node();
  assert.equal(node.kind,'wincu-tasks');assert.equal(node.groupTree,'turn','The card stands outside the turn\'s folded process');
  assert.deepEqual(rows(node),[['working','打开 Edge 新窗口','step_see'],['todo','用必应搜索“晴天”'],['todo','滚动到页面最底部']]);
  s.feed('tool/result',{message:result('c1',ok)});
  s.feed('assistant/live-chunk',{step:2});
  node=s.node();
  assert.equal(node.anchorSeq,s.state.tail+0.5,'The card sits just after the newest streamed text');
  assert.ok(node.anchorSeq>4,'The anchor follows the streamed text');
  s.call('c2','click',{x:1,y:2,task:2},failed,true);
  assert.deepEqual(rows(s.node()),[['completed','打开 Edge 新窗口'],['working','用必应搜索“晴天”','step_click','stepFailed'],['todo','滚动到页面最底部']],'A failed call is marked under the running task');
  for(const id of ['c3','c4','c5'])s.call(id,'scroll',{x:1,y:2,deltaY:-600,task:3});
  assert.deepEqual(rows(s.node()),[['completed','打开 Edge 新窗口'],['failed','用必应搜索“晴天”'],['working','滚动到页面最底部','step_scroll ×3']],'Failed tasks remain failed after advancing and repeats are counted');
  s.call('c6','wait_for',{query:'相关搜索',task:2,plan:['打开 Edge 新窗口','用必应搜索“晴天”','滚动到页面最底部','确认结果']});
  assert.deepEqual(rows(s.node()).map(row=>row[0]),['completed','working','completed','todo'],'Appending a task keeps the earlier tasks and their status');
  s.call('c7','snapshot',{task:4});
  assert.deepEqual(rows(s.node()).map(row=>row[0]),['completed','completed','completed','working'],'A successful retry completes a formerly failed task');
  s.feed('turn/end',{reason:{kind:'completed'}});
  const ended=s.node();
  assert.equal(ended?.key,'wincu-tasks:1','Completed turn keeps the materialized key instead of withdrawing it');
  assert.equal(ended?.visibility,'hidden','Completed turn hides the task card');
  assert.equal(renderToStaticMarkup(React.createElement(TaskCard,{node:ended,t})),'','Hidden task card renders nothing');
}
{
  // A model can send a rolling checklist on every call, even task 4 of 2.
  const s=session();
  s.feed('turn/start',{});
  const plan=['Check status','Read items','Summarize'];
  s.call('a','snapshot',{plan,task:1});
  s.call('b','click',JSON.stringify({plan:['Open item','Read','Next'],task:2}));
  s.call('c','find',{plan:['Read','Next'],task:3});
  s.call('d','click',{plan:['A','B','C','D'],task:4},failed,true);
  assert.deepEqual(rows(s.node()),[['completed',plan[0]],['completed',plan[1]],['working',plan[2],'step_click','stepFailed']]);
  s.call('e','snapshot',{plan:['Check  status','Read items','Summarize','Check totals']});
  assert.deepEqual(rows(s.node()).map(row=>row[0]),['completed','completed','working','todo'],'An earlier invalid index cannot pre-complete a newly appended task');
  s.call('f','snapshot',{task:4});
  assert.deepEqual(rows(s.node()).at(-1),['working','Check totals','step_see']);
}
{
  // No plan: calls of one kind share a row; finished waits are left out.
  const s=session();
  s.feed('turn/start',{});
  s.call('c1','screenshot',{});
  s.call('c2','activate_window',{windowTitle:'新标签页 - Microsoft Edge'});
  s.call('c3','wait',{milliseconds:300});
  s.call('c4','click',{x:1,y:2});
  s.call('c5','type_text',{text:'晴天'});
  s.call('c6','keypress',{keys:['enter']},null);
  assert.deepEqual(rows(s.node()),[['completed','step_see'],['completed','step_window「新标签页 - Microsoft Edge」'],['working','step_click、step_type、step_keys','step_key enter']],'Groups are named by their actions, and the running one shows its step');
  const html=renderToStaticMarkup(React.createElement(TaskCard,{node:s.node(),t}));
  assert.doesNotMatch(html,/晴天/,'Typed text is never shown');
  s.feed('turn/end',{reason:{kind:'aborted'}});
  assert.equal(s.node()?.visibility,'hidden','A stopped turn hides the card without withdrawing the materialized target');
}
{
  const s=session();
  s.feed('turn/start',{});
  s.call('c1','snapshot',{plan:['Open a report','Check its date','Read its totals'],task:1});
  s.call('c3','snapshot',{task:3});
  assert.deepEqual(rows(s.node()).map(row=>row[0]),['completed','todo','working'],'A skipped task is still pending');

  s.call('c2','click',{task:2},[{type:'text',text:'Error: COMPUTER_USE_STOPPED_BY_USER: stopped'}],true);
  s.call('c4','snapshot',{task:3});
  assert.deepEqual(rows(s.node()).map(row=>row[0]),['completed','failed','working'],'A stopped call never earns a check');
}
{
  const s=session();
  s.feed('turn/start',{});
  s.call('c1','click',{},failed,true);
  s.call('c2','list_windows',{});
  assert.deepEqual(rows(s.node()),[['failed','step_click'],['working','step_windows']],'Automatic grouping preserves a failed earlier group');
  s.call('c3','activate_window',{},failed,true);
  assert.deepEqual(rows(s.node()).at(-1),['working','step_window','step_window','stepFailed'],'A failed call is visible even if the current group has the same label');
}
{
  const s=session();
  s.feed('turn/start',{});
  const plan=Array.from({length:8},(_,i)=>'Task '+(i+1));
  for(let i=1;i<=3;i++)s.call('p'+i,'snapshot',{plan,task:i});
  s.call('p4','snapshot',{task:4},null);
  assert.match(renderToStaticMarkup(React.createElement(TaskCard,{node:s.node(),t:key=>key==='stepsEarlier'?'{count} earlier done':key})),/3 earlier done/);
  s.call('bad','type_text',{task:2},[{type:'text',text:JSON.stringify({ok:true,verification:'unconfirmed'})}]);
  s.call('next','snapshot',{task:4},null);
  assert.deepEqual(rows(s.node()).map(row=>row[0]).slice(0,4),['completed','unconfirmed','completed','working'],'Unconfirmed early input stays visible and has no completed mark');
}
{
  // A first call refused for want of a plan hides the materialized card instead
  // of withdrawing it to null; the repeat with the plan shows it again.
  const s=session();
  s.feed('turn/start',{});
  s.call('c1','screenshot',{},[{type:'text',text:'Error: PLAN_REQUIRED: Nothing was done.'}],true);
  assert.equal(s.node()?.visibility,'hidden','A refused call hides the materialized card cleanly');
  assert.equal(renderToStaticMarkup(React.createElement(TaskCard,{node:s.node(),t})),'','Refused hidden card renders nothing');
  s.call('c2','screenshot',{plan:['看屏幕','点按钮'],task:1},null);
  assert.equal(s.node()?.visibility,'visible','The repeat call with a plan shows the card again');
  assert.deepEqual(rows(s.node()),[['working','看屏幕','step_see'],['todo','点按钮']]);
}
{
  // A turn with no desktop call never materializes a node, and its text does not churn the state.
  const s=session();
  s.feed('turn/start',{});
  const before=s.state;
  for(let i=0;i<5;i++)s.feed('assistant/live-chunk',{step:1});
  assert.equal(s.state,before);assert.equal(s.node(),null);
  s.feed('turn/end',{reason:{kind:'completed'}});
  assert.equal(s.node(),null,'A completed turn with no desktop call still stays null');
}
console.log('PASS chat task card: plan and task arguments, grouping without a plan, anchor after streamed text, hidden visibility on turn end and plan refusal');
