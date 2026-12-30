import {readFileSync,writeFileSync} from 'node:fs';
const section=process.argv[2], k='test/v7-w7-codex-r4-regressions.mjs';
let s=readFileSync(k,'utf8');
function span(a,b,v=''){let i=s.indexOf(a),j=s.indexOf(b,i+1);if(i<0||j<0)throw Error('range');s=s.slice(0,i)+v+s.slice(j)}
if(section==='spoof'){
 span('      const tabPos = await openTab(mcp, `${origin}/form`);','      // 8B-3 (R6-02');
 span('      for (const [priorLabel, spoofLabel] of [','        const tabSpoof =', "      for (const [priorLabel, spoofLabel] of [['Delayed500','SpoofSameUrl'],['DelayedTwo','Nothing']]) {\n        dlEvents.length=0;\n");
 span('      // 3) No prior click','      r5EngineResults[eng.name]');
 s=s.replace('        const spoofBatch = parsePrimary(', "        await delay(2800); console.log('PROBE events before click',dlEvents.map(v=>v.includes('report-slow')));\n        const spoofBatch = parsePrimary(");
}else if(section==='forms'){
 span('      // 8B-1: Positive','      // R10-01 & R10-02: GET/POST form');
 span('      // R12-01: Authoritative filename','      r5EngineResults[eng.name]');
 for(const name of ['R10','R11'])s=s.replace('          const raw'+name+' = await mcp.call(', "          await delay(2800); console.log('PROBE before submit',formTimedEvents.map(v=>v[0].includes('.txt')));\n          const raw"+name+" = await mcp.call(");
}
writeFileSync(k,s);