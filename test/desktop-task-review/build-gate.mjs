import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const {installHostPolicy}=await import(pathToFileURL(resolve(process.argv[2])).href);
const target=resolve(process.argv[3]);
for (const [mode,policy,trust,expected] of [['danger-full-access','ask',false,'ask'],['danger-full-access','ask',true,'ask'],['danger-full-access','never',false,'deny'],['workspace-write','ask',false,'ask'],['danger-full-access',undefined,false,'ask']]) {
 const hooks={};let hits=0;
 const ctx={get:k=>k==='approval'?{effectivePolicy:()=>policy}:k==='sandboxPolicy'?{resolve:()=>({mode})}:undefined,on(k,f){hooks[k]=f;return ()=>{}}};
 installHostPolicy(ctx,{approvalSecret:randomBytes(32).toString('hex'),buildTrust:{match:()=>{hits++;return trust?{mock:true}:null}},getLocale:()=> 'zh-CN'});
 const e={name:'mcp__wincu__windows_computer_use_launch_app',arguments:{target,desktop:'current'},agent:{session:{id:'fixture'},phase:{kind:'running',turn:1}}};
 const d=await hooks['tools/pre-execute'](e,async()=>({kind:'allow'}));console.log(mode,policy,trust,d.kind,d.desktopDanger?.locationKind,hits);assert.equal(d.kind,expected);if(policy!=='never'){assert.equal(hits,0);assert.equal(d.hardGate,true);assert.doesNotMatch(d.displayReason,/never/)}
}
