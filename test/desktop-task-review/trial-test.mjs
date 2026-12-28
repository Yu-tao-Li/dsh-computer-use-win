import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {installHostPolicy,consumeGrantSnapshot} from '../../mcp/policy.mjs';
import {trialPlan,checkTrialWindow} from '../../mcp/task-trial.mjs';
import {resolve} from 'node:path';
const hooks={},key=randomBytes(32).toString('hex'),sid=randomUUID();let mode='ask';
installHostPolicy({on(k,f){hooks[k]=f},get(k){if(k==='approval')return {effectivePolicy:()=>mode};if(k==='sandboxPolicy')return {resolve:()=>({mode:'danger-full-access'})}}},{approvalSecret:key,getLocale:()=> 'zh-CN'});
const expect=name=>({action:'expect',target:{name,controlType:'Text',exact:true},arguments:{count:1}}), press=()=>({action:'invoke',target:{name:'Verify',controlType:'Button',exact:true},precondition:{windowTitleContains:'CUWin QA A3',noActiveModal:true},arguments:{fallbackClick:false}});
const a={unattended:true,nativeWindowHandle:123,processId:456,scopeEnvelope:{maxWrites:2},timeoutMs:60000,steps:[expect('Count 0 / verified 0'),press(),expect('Count 0 / verified 1'),press(),expect('Count 0 / verified 2')]};
const name='windows_computer_use_batch',exec=()=>({name:'mcp__wincu__'+name,arguments:structuredClone(a),agent:{session:{id:sid},phase:{kind:'running',turn:1}}});
const pre=e=>hooks['tools/pre-execute'](e,async()=>({kind:'allow'})),run=(e,next)=>hooks['tools/execute'](e,next);
const e=exec(),d=await pre(e);console.log(d);assert.equal(d.kind,'ask');assert.equal(d.hardGate,true);assert.match(d.displayReason,/Verify/);
const used=new Map(),registry=resolve('trial-'+randomUUID()+'.json');await run(e,async()=>{const {_wcuTraceScope,_wcuApproval,...args}=e.arguments;assert.equal(_wcuTraceScope.sessionId,sid);const consume=()=>consumeGrantSnapshot(_wcuApproval,name,args,key,used,Date.now(),registry);assert.equal(consume().ok,true);assert.equal(consume().ok,false)});
for(const mutate of [x=>x.arguments.processId++,x=>x.agent.phase.turn++,x=>x.agent.session.id='another',x=>x.arguments.steps[1].target.name='Other']){const c=exec();await pre(c);mutate(c);await assert.rejects(run(c,()=>assert.fail('changed task dispatched')),/changed|EXPIRED/)}
const c=exec();await pre(c);const clock=Date.now;try{Date.now=()=>clock()+901000;await assert.rejects(run(c,()=>assert.fail('expired task dispatched')),/EXPIRED/)}finally{Date.now=clock}
for(const mutate of [x=>x.scopeEnvelope.maxWrites++,x=>x.steps[1].arguments.fallbackClick=true,x=>x.steps[1].action='keypress',x=>x.steps[1].arguments.processId=3,x=>x.steps[1].target.match='first',x=>x.steps.pop(),x=>x.steps[1].target.exact=false,x=>x.activate=true,x=>x.browserTab='x',x=>x.steps[1].precondition.noActiveModal=false]){let b=structuredClone(a);mutate(b);assert.throws(()=>trialPlan(b))}
const plan=trialPlan(a);checkTrialWindow(plan,{processId:456,hwnd:123,title:'CUWin QA A3 | 0'});assert.throws(()=>checkTrialWindow(plan,{processId:457,hwnd:123,title:'CUWin QA A3'}));mode='never';assert.equal((await pre(exec())).kind,'deny');console.log('PASS signed single batch, no replay, scope, expiry, budget, target, invalid plan and never');