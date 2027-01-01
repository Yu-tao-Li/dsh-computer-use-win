import {readFileSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
assert.equal(process.env.RUNNER_OS,'Windows');
function patch(name, pairs, prefix=''){
 let src=readFileSync(name,'utf8').replaceAll('\r\n','\n');
 for(const [a,b] of pairs){
   assert.equal(src.split(a).length,2,a);
   src=src.replace(a,()=>b);
 }
 writeFileSync(name,prefix+src);
}
patch('mcp/browser-pipe.mjs',[
 ["let pending = '';", "let pending = '';const at=performance.now();const mark=state=>{try {logTrace(process.env.ACTIVITY_LOG, 'LAUNCH '+state+' '+Math.round(performance.now()-at)+' ms exit='+child.exitCode+' pending='+pending.length+'\\n');}catch{}};"],
 ["function fail() {","function fail() {mark(signal?.aborted?'aborted':child.exitCode!==null?'exit':child.signalCode?'signal':!child.pid?'spawn':performance.now()-at>=timeoutMs-10?'timeout':'other');"],
 ["if (line === 'WCU_EDGE_DIRECT') {","if (line === 'WCU_EDGE_DIRECT') {mark('direct');"],
 ["child.edgePid = Number(match[1]);","mark('ordinary');child.edgePid = Number(match[1]);"]
],"import {appendFileSync as logTrace} from 'node:fs';\n");
patch('test/browser-frames.mjs',[
 ["const outlineDeadline=Date.now()+FRAME_READY_MS;", "const outlineAt=performance.now();const outlineDeadline=Date.now()+FRAME_READY_MS;"],
 ["assert.match(outline,/Frame input/);", "console.log('NESTED_READY',Math.round(performance.now()-outlineAt),outline.includes('Nested click'));assert.match(outline,/Frame input/);"]
]);
patch('test/v7-w5-continuous-e2e-experience.mjs',[
 ["const snapRes = await callMcp('snapshot', { browserTab: tabKey, includeScreenshot: false });","const shot=performance.now();const snapRes = await callMcp('snapshot', { browserTab: tabKey, includeScreenshot: false });console.log('SNAP_MS',Math.round(performance.now()-shot));"]
]);
patch('test/less-takeover-contract.ps1',[
 ["$result=[ordered]@{};Complete-Input $state $result\nAssert-Equal ($N::PaintPolls -ge 5)", "$millis=[Diagnostics.Stopwatch]::StartNew();$result=[ordered]@{};Complete-Input $state $result\nWrite-Output ('PAINT_POLLS '+$N::PaintPolls+' ms='+$millis.ElapsedMilliseconds+' pending='+$result.inputQueue)\nAssert-Equal ($N::PaintPolls -ge 5)"]
]);
