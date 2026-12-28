import assert from 'node:assert/strict';
import { randomUUID, randomBytes, randomInt } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { installHostPolicy, createTrajectoryInvariantLedger, reportDeleteBurst, desktopBurstReader, consumeGrantSnapshot, assertOperation } from '../../mcp/policy.mjs';
const parent=realpathSync(import.meta.dirname), root=mkdtempSync(path.join(parent,'test-burst-'));
const sid=randomUUID(), turn=randomInt(1,500), key=randomBytes(32).toString('base64url'), hwnd=randomInt(1000,50000);
const ledger=createTrajectoryInvariantLedger(), reader=desktopBurstReader(root,key), hooks={}, used=new Map();
const name='windows_computer_use_close_window', args={processId:1234,nativeWindowHandle:hwnd};
const exec=(t=turn,id=sid,n=name,a=args)=>({name:'mcp__wincu__'+n,arguments:{...a},agent:{session:{id},phase:{kind:'running',turn:t}}});
const backend=(grants,t=turn,n=name,a=args)=>assertOperation(n,a,{sessionId:sid,turnId:t,trajectoryLedger:ledger,env:{},grants});
const allow=async()=>({kind:'allow'}), pre=(e,next=allow)=>hooks['tools/pre-execute'](e,next), run=(e,next)=>hooks['tools/execute'](e,next);
function record(action){const entry=ledger.recordIrreversibleOp(sid,turn,{action,label:'卸载',target:String(hwnd)}); reportDeleteBurst(root,key,sid,turn,entry.pendingSafetyChecks[0]); return entry.count;}
try {
 installHostPolicy({on(k,f){hooks[k]=f;return ()=>{};}},{controlDir:root,approvalSecret:key,trajectoryLedger:reader,getLocale:()=> 'zh-CN'});
 assert.equal(record('click'),1); assert.equal(record('invoke'),2); assert.equal((await pre(exec())).kind,'allow'); backend();
 assert.equal(record('invoke'),3); assert.deepEqual(reader.getPendingSafetyChecks(sid,turn),ledger.getPendingSafetyChecks(sid,turn));
 const e=exec(), decision=await pre(e); assert.equal(decision.kind,'ask'); assert.equal(decision.hardGate,true); assert.match(decision.displayReason,/3.*卸载/);console.log('ASK',decision.displayReason);
 assert.throws(()=>backend(),/BLAST_RADIUS_DELETE_BURST/);
 const denied=exec(); assert.equal((await pre(denied,async()=>({kind:'deny'}))).kind,'deny');
 await assert.rejects(run(denied,()=>assert.fail('denied dispatched')),/BLAST_RADIUS_DELETE_BURST/);
 await assert.rejects(run(exec(),()=>assert.fail('no preflight dispatched')),/BLAST_RADIUS_DELETE_BURST/); console.log('PASS denied, missing grant and no preflight');
 const rn='windows_computer_use_snapshot', ra={nativeWindowHandle:hwnd}, read=exec(turn,sid,rn,ra);
 assert.equal((await pre(read)).kind,'allow'); assert.equal(await run(read,async()=>{assert.equal(read.arguments._wcuApproval,undefined);backend(undefined,turn,rn,ra);return 'read';}),'read');
 assert.equal((await pre(exec(turn+1))).kind,'allow');backend(undefined,turn+1); assert.equal((await pre(exec(turn,randomUUID()))).kind,'allow');console.log('PASS read and session/turn isolation');
 // DSH invokes execute for the same context only after user approval; simulate that lifecycle here.
 let approvalError;
 const grants=await run(e,async()=>{
   const {_wcuApproval:token,_wcuTraceScope:scope,...a}=e.arguments;
   assert.deepEqual(a,args);assert.equal(scope.sessionId,sid);assert.equal(scope.turn,turn);
   const snap=consumeGrantSnapshot(token,name,a,key,used,Date.now(),path.join(root,'test-grants.json'));
   assert.equal(snap.ok,true);assert.equal(snap.grants.taintApprovals[0].deleteCount,3);
   try {backend(snap.grants);} catch(error){approvalError=error;}
   assert.equal(consumeGrantSnapshot(token,name,a,key,used,Date.now(),path.join(root,'test-grants.json')).ok,false);
   return snap.grants;
 });
 assert.deepEqual(e.arguments,args);console.log('PASS approved host execution, single use');
 const mixed=createTrajectoryInvariantLedger();
 for(let i=0;i<3;i++){
   mixed.recordIrreversibleOp(sid,turn,{label:'卸载',action:'invoke',target:String(hwnd)});
   mixed.recordExternalWriteOrigin(sid,turn,{origin:`https://${randomUUID()}.invalid`});
 }
 assert.deepEqual(mixed.getPendingSafetyChecks(sid,turn).map(c=>c.code),['BLAST_RADIUS_DELETE_BURST','BLAST_RADIUS_MULTI_ORIGIN_WRITE']);
 assert.throws(()=>assertOperation(name,args,{sessionId:sid,turnId:turn,trajectoryLedger:mixed,env:{},grants}),/BLAST_RADIUS_MULTI_ORIGIN_WRITE/);
 assert.throws(()=>backend({taintApproved:true}),/BLAST_RADIUS_DELETE_BURST/);
 assert.throws(()=>backend(grants,turn,'windows_computer_use_click',{nativeWindowHandle:hwnd,x:1,y:2}),/BLAST_RADIUS_DELETE_BURST/);
 console.log('PASS mixed trajectory, generic approval and different action rejected');
 const changedTurn=exec();assert.equal((await pre(changedTurn)).kind,'ask');changedTurn.agent.phase.turn++;
 await assert.rejects(run(changedTurn,()=>assert.fail('turn changed dispatched')),/scope changed/);
 const changedArgs=exec();assert.equal((await pre(changedArgs)).kind,'ask');changedArgs.arguments.nativeWindowHandle++;
 await assert.rejects(run(changedArgs,()=>assert.fail('changed target dispatched')),/arguments changed/);
 console.log('PASS changed turn and target rejected');
 const stale=exec(); assert.equal((await pre(stale)).kind,'ask');assert.equal(record('click'),4);await assert.rejects(run(stale,()=>assert.fail('stale dispatched')),/scope changed/);assert.throws(()=>backend(grants),/BLAST_RADIUS_DELETE_BURST/);console.log('PASS changed count rejected by host and backend');
 if (approvalError) throw approvalError;
 console.log('PASS backend accepted approved operation');
} finally {
 if (path.dirname(root)===parent && /^test-burst-[a-z0-9]{6}$/i.test(path.basename(root)) && realpathSync(root)===root) rmSync(root,{recursive:true});
}
