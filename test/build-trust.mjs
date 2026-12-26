// Only a generated, windowless marker executable is launched. No host configuration.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {copyFileSync,existsSync,linkSync,mkdirSync,mkdtempSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {createBuildTrust} from '../mcp/build-trust.mjs';
import {installHostPolicy,consumeGrantSnapshot} from '../mcp/policy.mjs';
import {randomUUID} from 'node:crypto';
import {McpTestClient} from './mcp-test-client.mjs';
import {setTimeout as wait} from 'node:timers/promises';
if (process.platform !== 'win32') process.exit(0);
const base = mkdtempSync(path.join(realpathSync.native(process.env.USERPROFILE),'wcu-build-test-'));
try {
  const root = path.join(base,'build');
  const sibling = root+'-other';
  const target = path.join(root,'run-1','Demo.exe');
  const second = path.join(root,'run-2','Demo.exe');
  const adjacent = path.join(sibling,'Demo.exe');
  for (const p of [target,second,adjacent]) mkdirSync(path.dirname(p),{recursive:true});
  const source = path.join(base,'Demo.cs');
  writeFileSync(source,'class Demo { static void Main() { if (System.Environment.GetEnvironmentVariable("BT_EXE")==null) System.IO.File.WriteAllText("marker.txt","ok"); } }');
  execFileSync(path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe'),
    ['/nologo','/target:winexe','/out:'+target,source],{windowsHide:true});
  copyFileSync(target,second);
  copyFileSync(target,adjacent);
  let available=true, selected=root, busy=false, onPick;
  const trust = createBuildTrust({available:()=>available,busy:()=>busy,english:()=>false,pick:async()=>{
    await onPick?.();
    return selected;
  }});
  async function invoke(op,expected=200,headers={}) {
    let data;
    await trust.handle({method:op?'POST':'GET',headers:{'x-wcu-request':'1','x-wcu-build':op,...headers}},
      {writeHead(status){assert.equal(status,expected)},end(body){data=JSON.parse(body)}});
    return headers['x-wcu-build']==='status'?data:data.rules;
  }
  const status=()=>invoke(undefined,200,{'x-wcu-build':'status'});
  assert.deepEqual(await invoke(),[]);
  assert.deepEqual(await status(),{active:false});
  await invoke(root,400);
  await invoke('tree',403,{'sec-fetch-site':'cross-site'});
  busy=true;
  await invoke('tree',409);
  busy=false;
  selected='ELEVATED';
  await invoke('tree',403);
  selected=process.env.TEMP;
  await invoke('tree',400);
  for (selected of [path.dirname(process.env.LOCALAPPDATA),process.env.APPDATA,process.env.LOCALAPPDATA]) await invoke('tree',400);
  for (selected of [process.env.USERPROFILE,path.dirname(process.env.USERPROFILE),process.env.PUBLIC].filter(p=>p&&existsSync(p))) await invoke('pick',400);
  for (const leaf of ['desktop','public']) {
    selected=path.join(root,leaf);
    mkdirSync(selected);
    const [granted]=await invoke('tree');
    assert.equal(granted.root,selected);
    assert.deepEqual(await status(),{active:true});
    await invoke(granted.id);
    assert.deepEqual(await status(),{active:false});
  }
  const oldHome=process.env.DSH_HOME;
  try {
    process.env.DSH_HOME=path.dirname(target);
    selected=root;
    await invoke('tree',400);
    selected=path.dirname(target);
    await invoke('pick',400);
    const profileAlias=path.join(base,'profile-alias');
    symlinkSync(path.dirname(target),profileAlias,'junction');
    process.env.DSH_HOME=profileAlias;
    selected=root;
    await invoke('tree',400);
    selected=path.dirname(target);
    await invoke('pick',400);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME=oldHome;
  }
  selected=root;
  assert.deepEqual(await invoke(),[]);
  await invoke('pick');
  assert.equal(trust.match({target}),null);
  const direct = path.join(root,'Direct.exe');
  copyFileSync(target,direct);
  assert.ok(trust.match({target:direct}));
  const [rule]=await invoke('tree');
  assert.equal(rule.recursive,true);
  assert.equal((await invoke()).length,1);
  const granted=trust.match({target});
  assert.ok(granted);
  try {
    process.env.DSH_HOME=path.join(base,'profile-alias','pending');
    assert.equal(trust.match({target}),null,'a grant must not cover a redirected profile');
  } finally {
    if(oldHome===undefined)delete process.env.DSH_HOME;
    else process.env.DSH_HOME=oldHome;
  }
  assert.ok(trust.match({target:second}));
  symlinkSync(sibling,path.join(root,'junction'),'junction');
  const hard=path.join(root,'hard.exe');
  linkSync(adjacent,hard);
  const marked=path.join(root,'marked.exe');
  copyFileSync(target,marked);
  writeFileSync(marked+':Zone.Identifier','[ZoneTransfer]\r\nZoneId=3');
  for (const file of [adjacent,hard,marked,path.join(root,'junction','Demo.exe'),root+'\\..\\build-other\\Demo.exe',target+'.lnk',target+':data.exe']) {
    assert.equal(trust.match({target:file}),null,file);
  }
  for (const extra of [{arguments:'abc'},{workingDirectory:root}]) assert.equal(trust.match({target,...extra}),null);
  const handlers={},approvalSecret=randomUUID();
  let mode='danger-full-access', policy='never';
  const ctx={on(name,fn){handlers[name]=fn},get(name){return name==='approval'?{effectivePolicy:()=>policy}:{resolve:()=>({mode})}}};
  const runtime={buildTrust:trust,approvalSecret,locale:'en'};
  installHostPolicy(ctx,runtime);
  const name='mcp__wincu__windows_computer_use_launch_app';
  const make=(file=target)=>({name,arguments:{target:file},agent:{session:{id:'test-build'}}});
  const pre=exec=>handlers['tools/pre-execute'](exec,async()=>({kind:'allow'}));
  const issue=exec=>handlers['tools/execute'](exec,async()=>exec.arguments._wcuApproval);
  const during=make();
  await pre(during);
  onPick=async()=>{
    assert.equal((await pre(make())).kind,'deny');
    await assert.rejects(issue(during),/WCU_BUSY/);
    busy=true;
  };
  await invoke('tree',409);
  busy=false;onPick=null;
  assert.equal((await invoke())[0].id,rule.id);
  const forged=make();
  forged.arguments._wcuBuildGrant=granted;
  assert.equal((await pre(forged)).kind,'deny');
  runtime.usesGuestLoopback=()=>true;
  assert.notEqual((await pre(make())).kind,'allow');
  runtime.usesGuestLoopback=()=>false;
  for(const extra of [{arguments:'test'},{workingDirectory:root}]){
    const request=make();Object.assign(request.arguments,extra);
    const denied=await pre(request);
    assert.equal(denied.kind,'deny');
    assert.match(denied.reason,/automatically denied.*"never".*arguments.*workingDirectory/);
    assert.ok(!denied.reason.includes(root));
  }
  for (const file of [target,second]) {
    const exec=make(file);
    const decision=await pre(exec);
    assert.equal(decision.kind,'allow',JSON.stringify(decision));
    const token=await issue(exec);
    assert.equal(consumeGrantSnapshot(token,name,{target:file},approvalSecret,new Map(),Date.now(),undefined,
      {env:{...process.env,WCU_DOWNLOADS_DIR:root}}).ok,false);
    const used=new Map();
    const consume=(p,now)=>consumeGrantSnapshot(token,name,{target:p},approvalSecret,used,now);
    assert.equal(consume(adjacent).ok,false);
    assert.equal(consume(file,Date.now()+16000).ok,false);
    const verified=consume(file);
    assert.equal(verified.ok,true);
    assert.equal(consume(file).ok,false);
  }
  for(const file of [adjacent,hard,marked]) assert.notEqual((await pre(make(file))).kind,'allow');
  assert.equal(trust.missReason(adjacent),'outside');
  assert.equal(trust.missReason(hard),'check');
  assert.equal(trust.missReason(marked),'check');
  runtime.locale='zh-CN';
  const refused=await pre(make(adjacent));
  assert.match(refused.reason,/never.*自动拒绝.*不在授权范围.*电脑操控 → 高级 → 可信构建目录/);
  assert.ok(!refused.reason.includes(root));
  runtime.locale='en';
  const cmd=path.join(root,'cmd.exe');
  copyFileSync(target,cmd);
  assert.notEqual((await pre(make(cmd))).kind,'allow');
  policy='ask';
  assert.equal((await pre(make())).kind,'ask');
  policy='never';mode='workspace-write';
  assert.equal((await pre(make())).kind,'ask');
  mode='danger-full-access';
  available=false;
  assert.equal((await pre(make())).kind,'deny');
  available=true;
  const pending=make();
  await pre(pending);
  await invoke(rule.id);
  await assert.rejects(issue(pending),/WCU_APPROVAL_REQUIRED/);
  assert.match((await pre(make())).reason,/never.*(No trusted|尚未授权)/);
  assert.equal(trust.match({target}),null);
  await invoke('tree');
  const changed=make();
  await pre(changed);
  renameSync(target,target+'.old');
  copyFileSync(second,target);
  await assert.rejects(issue(changed),/WCU_APPROVAL_REQUIRED/);
  const run=(file,g,expiry=Date.now()+15000)=>{
    const fn='$ErrorActionPreference="Stop"; [void][Reflection.Assembly]::LoadFrom((Resolve-Path scripts/native/wcu-native-netfx.dll).Path); try { [WindowsComputerUseNative]::StartTrustedBuild($env:BT_EXE,$env:BT_DIR,$env:BT_ROOT,$env:BT_FILE,$true,[long]$env:BT_EXP,$false) } catch { $_.Exception.GetBaseException().Message }';
    return execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',fn],{encoding:'utf8',windowsHide:true,
      env:{...process.env,BT_EXE:file,BT_DIR:g.root,BT_ROOT:g.rootId,BT_FILE:g.fileId,BT_EXP:String(expiry)}}).trim();
  };
  assert.match(run(target,granted),/WCU_APPROVAL_REQUIRED/);
  assert.match(run(target,trust.match({target}),0),/WCU_APPROVAL_REQUIRED/);
  const result=run(target,trust.match({target}));
  if(result.includes('non-elevated DSH')) console.log('Elevated runner: denial verified, no positive native launch.');
  else {
    assert.match(result,/^\d+$/);
    for(let i=0;i<60 && !existsSync(path.join(path.dirname(target),'marker.txt'));i++)await wait(50);
    assert.ok(existsSync(path.join(path.dirname(target),'marker.txt')));
    // End-to-end, second run directory: approval, ledger, worker and real process.
    const client=new McpTestClient(process.execPath,['mcp/server.mjs'],{env:{
      ...process.env,NODE_ENV:'test',WCU_TEST_NO_TAKEOVER:'1',WCU_INDICATOR:'0',
      DSH_HOME:base,WCU_STATE_FILE:path.join(base,'state.json'),WCU_APPROVAL_SECRET:approvalSecret,
      WCU_APPROVAL_LEDGER:path.join(base,'approvals.json'),BT_EXE:'must-not-propagate'
    }});
    try {
      await client.init();
      const exec=make(second);
      Object.assign(exec.arguments,{desktop:'current',waitMs:0});
      assert.equal((await pre(exec)).kind,'allow');
      const token=await issue(exec);
      const launch=await client.call('windows_computer_use_launch_app',{...exec.arguments,_wcuApproval:token});
      assert.notEqual(launch.isError,true,JSON.stringify(launch));
      assert.equal(JSON.parse(launch.content[0].text).launchMethod,'trusted-build');
      const marker=path.join(path.dirname(second),'marker.txt');
      for(let i=0;i<60 && !existsSync(marker);i++)await wait(50);
      assert.ok(existsSync(marker));
      assert.equal((await client.call('windows_computer_use_launch_app',{...exec.arguments,_wcuApproval:token})).isError,true);
    } finally {
      // A marker proves the write, not that the worker released the fixture.
      if (client.child.exitCode === null && client.child.signalCode === null) {
        const closed = once(client.child, 'close', {signal:AbortSignal.timeout(10000)});
        client.child.stdin.end();
        await closed;
      }
    }
    console.log('Native and MCP build launches verified.');
  }
  // On Windows a just-launched image can still hold its working directory.
  for (let attempt=0;;attempt++) {
    try { renameSync(root,root+'.old'); break; }
    catch (err) {
      if (attempt >= 40 || !['EPERM','EBUSY','EACCES'].includes(err.code)) throw err;
      await wait(50);
    }
  }
  mkdirSync(root);
  copyFileSync(second.replace(root,root+'.old'),direct);
  assert.equal(trust.match({target:direct}),null);
  onPick=()=>invoke('clear');
  await invoke('tree',409);
  assert.deepEqual(await invoke(),[]);
  console.log('build-trust passed');
} finally {
  rmSync(base,{recursive:true,force:true,maxRetries:8,retryDelay:100});
}
