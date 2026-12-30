// Diagnostic only, on a disposable CI desktop with synthetic input.
import { BidiBrowserLane, discoverGecko, launchGecko } from '../mcp/browser-bidi.mjs';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
assert.equal(process.env.GITHUB_ACTIONS,'true');
const exe=await discoverGecko(process.env);
assert.ok(exe?.path);
const mod=readFileSync('test/input-hold-live.mjs','utf8')
.replace('$target[0].Show();',`$global:hist = New-Object System.Collections.ArrayList
$sw=[Diagnostics.Stopwatch]::StartNew()
$target[1].add_TextChanged({
  $f = [HoldFixture]::GetForegroundWindow()
  $who = if ($f -eq $user[0].Handle) { 'u' } elseif ($f -eq $target[0].Handle) { 't' } else { 'o' }
  if ($global:hist.Count -lt 32) { [void]$global:hist.Add(('{0},{1},{2},{3},{4}' -f [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(),$sw.ElapsedMilliseconds,$target[1].TextLength,$user[1].TextLength,$who)) }
})
$target[0].Show();`)
.replace('user = $user[1].Text;', 'hist = $global:hist.ToArray(); user = $user[1].Text;')
.replace("const read = await ask('read');",`const read = await ask('read');
console.log('INPUT '+JSON.stringify({n:process.env.TRIAL,typingAtMs,doneAtMs,first:stepLogs[0].durMs,steps:stepLogs.map(x=>[x.startMs,x.durMs]),target:read.hist.map(x=>{let a=x.split(','); a[0]=Number(a[0])-t0;return a}),exact:read.user===text,own:read.target==='DDDD',delta:read.user.length+read.target.length-text.length-4}));`);
writeFileSync('test/fixture-parallel.mjs',mod);
let failures=0;
function keys(i) {
  return new Promise((resolve,reject)=>{
   const c=spawn(process.execPath,['test/fixture-parallel.mjs'],{env:{...process.env,TRIAL:String(i)},stdio:['ignore','pipe','pipe']});
   let out='',err='';c.stdout.on('data',d=>out+=d);c.stderr.on('data',d=>err+=d);
   c.on('error',reject);c.on('exit',code=>{
    const x=out.split('\n').find(t=>t.startsWith('INPUT '));
    console.log(x||'no input readback');
    if(code||!x||!out.includes('"passed":true'))reject(Error('input '+code+' '+(/AssertionError/.test(err)?'assertion':'incomplete')));else resolve()
   });
  });
}
async function fire(i) {
  const root=mkdtempSync(path.join(os.tmpdir(),'isolated-'));
  const started=Date.now();
  const track=(phase)=>{
    const items=new Map();return (type,data)=>{
      if(type==='send'&& /^(session[.]|network.addIntercept|browser.setDownloadBehavior|browsingContext.getTree)/.test(data.method)){
        items.set(data.id,[data.method,data.params.events?.[0],Date.now()]);
      }else if(type==='receive'&&items.has(data.id)){
        const [method,what,t]=items.get(data.id);items.delete(data.id);
        if(!what||what==='browsingContext.contextCreated'||Date.now()-t>500)console.log('GECKO',i,phase,method,what||'-',Date.now()-t,data.type);
      }
    }
  };
  const owned=await launchGecko({executable:exe.path,root,headless:true});
  console.log('FIREFOX',i,'listen',Date.now()-started);
  try {
    for(const k of ['fresh','reconnect']){
      const lane=new BidiBrowserLane({env:{WCU_BROWSER_BIDI_URL:owned.endpoint},trace:track(k)});
      try {
       await lane.ensure();
       const tab=await lane.run('set_value',{elementId:'new-tab',value:'data:text/html,<h1>MixedTask</h1>'});
       assert.match(tab.text,/MixedTask/);
      } finally {await lane.shutdown()}
    }
  }finally{await owned.stop()}
}
for(let i=1;i<=6;i++){
 const paired=(i+Number(process.env.SHIFT))%3!==0;
 console.log('MODE',i,paired?'parallel':'sequential');
 const x=keys(i);
 const y=paired?fire(i):x.then(()=>fire(i),()=>fire(i));
 const runs=await Promise.allSettled([x,y]);
 for(const r of runs)if(r.status==='rejected'){failures++;console.error('FAILED',i,String(r.reason).split('\n')[0].slice(0,160))}
}
assert.equal(failures,0);
