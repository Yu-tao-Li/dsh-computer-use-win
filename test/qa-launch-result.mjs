import {readFileSync, writeFileSync, mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';
assert.equal(process.env.RUNNER_OS,'Windows');
const modulePath='mcp/browser-pipe.mjs';
const src=readFileSync(modulePath,'utf8');
const a=src.indexOf("  const child = spawn(shell,");
const b=src.indexOf("  const ready = await waitForEdgeLauncher");
assert.ok(a>0 && b>a);
const kept=process.env.SUITE==='keep';
const root=mkdtempSync(join(tmpdir(),'edge-readiness-'));
const fake="  const child=spawn(process.execPath,['-e','setTimeout(()=>{}, 45000)'],{windowsHide:true,stdio:'pipe'});\n";
writeFileSync(modulePath,src.slice(0,a)+fake+src.slice(b));
const {BrowserLane}=await import('../mcp/browser.mjs');
const lane=new BrowserLane({env:{...process.env,WCU_BROWSER_APP:'edge',WCU_BROWSER_PROFILE:root,WCU_BROWSER_SIGNIN:kept?'1':'0'}});
try{
 const at=performance.now();
 await assert.rejects(lane.run('set_value',{elementId:'new-tab',value:'data:text/html,<title>no navigation</title>'},{}),err=>{
   const elapsed=Math.round(performance.now()-at);
   const state=lane.agentStartup();
   assert.equal(state.state,'failed');
   const details=state.error;
   assert.ok(details.detail.length<320);
   console.log('CLASSIFIED',JSON.stringify({kept,elapsed,reason:details.reason,phase:details.phase,stage:details.stage,hasAdminHint:/administrator/i.test(err.message)}));
   assert.ok(elapsed>=9950);
   assert.equal(details.phase,'launch');
   assert.equal(details.reason,'timeout');
   assert.equal(details.stage,'devtools');
   assert.equal(details.processError,undefined);
   assert.match(err.message,/Microsoft Edge startup helper did not respond within 10 s/);
   assert.doesNotMatch(err.message,/administrator|STANDARD_USER|ws[%+]|[a-z]:\\/i);
   return true;
 });
 assert.equal(lane.tabs.size,0);assert.equal(lane.browsers.size,0);
}finally{await lane.shutdown()}
