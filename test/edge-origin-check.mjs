import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readdirSync, appendFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {BrowserLane} from '../marked/mcp/browser.mjs';
const record = item=>appendFileSync('checks-'+process.env.FIXTURE_ROLE+'.jsonl',JSON.stringify({mode:'blocked',...item})+'\n');
const countEdge = () => Number(execFileSync(process.env.FIXTURE_PS,['-NoProfile','-NonInteractive','-Command',"@(Get-Process -Name msedge -ErrorAction SilentlyContinue).Count"],{encoding:'utf8',windowsHide:true}).trim());
const startCount = countEdge();
const create = (keep, extra={}) => {
 const root=mkdtempSync(path.join(os.tmpdir(),'edge-launch-negative-'));
 const env={...process.env,WCU_BROWSER_APP:'edge',WCU_BROWSER_SIGNIN:keep,WCU_BROWSER_PROFILE:root,WCU_BROWSER_ATTACH_USER:'0',WCU_BROWSER_HEADLESS:'1',WCU_INDICATOR:'0',...extra};
 return [new BrowserLane({env}),root];
};
for (const keep of ['0','1']) {
 const [lane,dir]=create(keep);
 try {
   await assert.rejects(lane.ensureAgent({}),e=>e.message.includes('BROWSER_LANE_UNAVAILABLE:') && e.message.includes('without running as administrator') && !e.message.includes(dir));
   const observed=lane.agentStartup();
   assert.equal(observed.error.processError,'EDGE_STANDARD_USER_REQUIRED');
   assert.equal(observed.error.phase,'launch');
   assert.equal(lane.browsers.size,0);
   const files=readdirSync(dir,{recursive:true});
   assert.ok(!files.some(s=>s.includes('DevToolsActivePort')||s.includes('dsh-host-meta')||s.includes('dsh-client-')||s.includes('profile-')));
   record({keep,marked:true, reason:observed.error.processError, noLease:true});
 } finally {await lane.shutdown();}
}
const finalCount = countEdge();
record({noExtraBrowsers:finalCount<=startCount});
assert.ok(finalCount<=startCount);
