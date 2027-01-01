// Public MCP batch contract against a deterministic desktop worker. No input.
import { copyExtensionFixture } from './copy-extension-fixture.mjs';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { McpTestClient } from './mcp-test-client.mjs';
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-batch-contract-'));
await copyExtensionFixture(root);
await cp(new URL('../mcp', import.meta.url), path.join(root, 'mcp'), { recursive: true, filter: source => !/^FILE_(LOG|INDEX|HISTORY)\./.test(path.basename(String(source))) && !String(source).endsWith('.file-log.lock') });
await mkdir(path.join(root, 'scripts'));
await writeFile(path.join(root, 'scripts/windows-uia.ps1'), `param([switch]$Persistent)
Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop
$title='Fixture';$extra=@();$dialog=$false;$closed=$false
$targetClass=if($env:WCU_FIXTURE_CLASS){$env:WCU_FIXTURE_CLASS}else{'Fixture'}
[Console]::WriteLine((@{type='ready';protocol=1;pid=$PID;capabilities=@{batch_window_probe=[bool]$env:WCU_FIXTURE_PROBE}}|ConvertTo-Json -Compress));while($null -ne ($line=[Console]::In.ReadLine())){
 $r=$line|ConvertFrom-Json
 $result=@{id=$r.id;ok=$true;action=$r.action}
 if($r.action -eq 'list_windows'){$result.windows=@($(if(-not $closed){@{nativeWindowHandle=101;processId=77;name=$title;className=$targetClass}}))+$extra;if($r.args.includeMinimized -ne $false){$result.windows+=@{nativeWindowHandle=303;processId=77;name=$title;className=$targetClass;minimized=$true}}
   if($env:WCU_FIXTURE_REUSE){
     $result.windows[0].processName='Demo.exe'
     if($env:WCU_BACKGROUND_DESKTOP -eq '1'){$result.windows=@()}
     elseif([IO.File]::Exists($env:WCU_BATCH_MARKER+'.switch')){
       if($env:WCU_FIXTURE_REUSE -eq 'pid'){$result.windows[0].processId=99}else{$result.windows[0].className='Replaced'}
     }
   }
 }
 elseif($r.action -eq 'batch_window_probe'){
   if(-not $env:WCU_FIXTURE_PROBE){$result.ok=$false;$result.error='unsupported'}
   else{
     $result.windows=@(@{nativeWindowHandle=101;processId=77;name=$title;className=$targetClass})
     if($r.args.knownHwnds -contains 405){$result.windows+=@{nativeWindowHandle=405;knownUnchanged=$true}}
     else{$result.windows+=@{nativeWindowHandle=405;className='Progman';name='Program Manager'}}
     $result.windows+=$extra
   }
 }
 elseif($r.action -eq 'tree'){$result.nodeCount=30;$result.tree=@{name=$title}}
 elseif($r.action -eq 'find'){
   $hit=switch($r.args.query){
     'Off grid' {if($r.args.includeOffscreen){@{id='uia:rt:off';name='Off grid';controlType='ListItem';isOffscreen=$true}}}
     'Draft' {@{id='uia:rt:draft';name='Draft';controlType='Edit';isEnabled=$true}}
     'Compact' {@{id='uia:rt:box';name='Compact';controlType='CheckBox';toggleState='Indeterminate'}}
     'Known' {@{id='uia:rt:ok';name='Known';controlType='CheckBox';toggleState='On';isEnabled=$true}}
     'FilterRow' {
       $filterProbes++
       if($filterProbes -eq 1){@{id='uia:rt:old';name='FilterRow';controlType='ListItem';isEnabled=$true}}
       @{id='uia:rt:new';name='FilterRow';controlType='ListItem';isEnabled=$true}
     }
     'Finishing' {$title='Fixture - Done';@{id='uia:rt:finished';name='Finishing';controlType='ProgressBar';range=@{value=100}}}
     'Changing' {@{id='uia:rt:changing';name='Changing';controlType='Edit'}}
     'Show' {@{id='uia:rt:show';name='Show';controlType='Button'}}
     'Busy' {@{id='uia:rt:busy';name='Busy';controlType='ProgressBar';range=@{value=37;min=0;max=100}}}
     'Secret' {@{id='uia:rt:pin';automationId='Secret';name='Hidden fixture name';controlType='Edit';isPassword=$true;value='private fixture text'}}
     'Row' {1..12 | ForEach-Object {@{id="uia:rt:row-$_";name=if($_ -eq 1){'Row'}else{"Row $_"};controlType='ListItem';isSelected=($_ -eq 2)}}}
     'One' {$result.truncated=$true;@{id='uia:rt:p';name='One';controlType='Text';isEnabled=$true}}
     'New during read' {$extra=@(@{nativeWindowHandle=777;processId=77;name='Other';className='Fixture'});@{id='uia:rt:d';name='New during read';controlType='Text'}}
     'Pane' {@{id='uia:rt:pane';name='Pane';controlType='Pane';isOffscreen=$false}}
     'Later' {if($bottom){@{id='uia:rt:end';name='Later';controlType='ListItem'}}}
     'body' {@{id='uia:rt:body';name='Body';controlType='Edit';automationId='body'}}
     'commit' {@{id='uia:rt:commit';name='Send';controlType='Button';automationId='commit'}}
     'protected' {@{id='uia:rt:private';name='Hidden fixture name';controlType='Edit';automationId='protected';sensitive=$true}}
     default {@{id='uia:rt:fixture';name='Subject';controlType='Edit';automationId='subject'}}
   }
   $result.results=@($hit)
 }
 elseif($r.action -eq 'element_info'){
   if($draft -eq 'gone'){$result.ok=$false;$result.error='STALE_REF'}
   $eid=if($draft -eq 'stale'){'uia:rt:replacement'}else{$r.args.elementId}
   $v=if($eid -eq 'uia:rt:body'){$bodyDraft}else{$draft}
   $result.element=@{id=$eid;controlType='Edit';value=$v;nativeWindowHandle=101;isPassword=($v -eq 'private')}
   if($eid -eq 'uia:rt:changing'){
     $reads++
     $result.element.name=if($reads -eq 1){'Changed'}else{'Changing'}
     $result.element.value='Active'
   }
   if($eid -eq 'uia:rt:draft'){$result.element.name='Draft';$result.element.value='Ready';$result.element.isEnabled=$false}
   if($v -in @('child','foreign','conflict')){
     $result.element.nativeWindowHandle=912
     $result.elementRootHwnd=if($v -eq 'foreign'){202}else{101}
     if($v -eq 'conflict'){$result.windowObservation=@{hwnd=202}}
   }
 }
 else {
  [IO.File]::AppendAllText($env:WCU_BATCH_MARKER,$r.action+':'+$r.args.value+[Environment]::NewLine)
  if($r.args.elementId -eq 'uia:rt:choice'){$result.stateChanged=$true;$result.note='Dispatched';$result.stateAfter=@{isSelected=$true;comboBoxExpanded=$true}}
  if($r.action -eq 'scroll'){$bottom=$true;$result.pctBefore=20;$result.pctAfter=100}
  if($r.action -eq 'set_value'){
   if($r.args.elementId -eq 'uia:rt:body'){$bodyDraft=$r.args.value}else{$draft=$r.args.value}
   if($r.args.value -eq 'navigation'){$title='Navigated'}
   if($r.args.value -eq 'unsaved'){$title='*Fixture'}
   if($r.args.value -eq 'close'){$closed=$true}
   if($r.args.value -eq 'newWindow'){$extra=@(@{nativeWindowHandle=202;processId=77;name='New';className='Fixture'})}
   if($r.args.value -eq 'dialog'){$extra=@(@{nativeWindowHandle=202;processId=77;name='Dialog';className='#32770'})}
   if($r.args.value -eq 'error'){$result.ok=$false;$result.error='fixture error'}
   if($r.args.value -eq 'unconfirmed'){$result.activated=$false}
  }
  if($r.action -eq 'wait'){[IO.File]::AppendAllText($env:WCU_BATCH_MARKER,'waiting'+[Environment]::NewLine);Start-Sleep -Milliseconds $r.args.milliseconds}
 }
 [Console]::WriteLine(($result|ConvertTo-Json -Depth 20 -Compress))
}
`);
const reports = [];
const step = value => ({ action: 'set_value', arguments: { elementId: 'fixture', value } });
const data = result => JSON.parse(result.content[0].text);
async function clientCase(label, test, extra = {}) {
  const marker = path.join(root, label + '.txt');
  const client = new McpTestClient(process.execPath, [path.join(root, 'mcp/server.mjs')], { env: { ...process.env, ...extra, NODE_ENV: 'test', WCU_TEST_NO_TAKEOVER: '1', WCU_BATCH_MARKER: marker, WCU_STATE_FILE:path.join(root,label+'.state.json') } });
  try { await client.init(); await test(client, marker); reports.push(label); }
  finally { client.child.stdin.end(); const timer = setTimeout(() => client.child.kill(), 5000); if (client.child.exitCode === null) await new Promise(resolve => client.child.once('exit', resolve)); clearTimeout(timer); }
}
const batch = (client, steps, extra = {}) => client.call('windows_computer_use_batch', { nativeWindowHandle: 101, steps, ...extra });
for (const change of ['pid','class']) await clientCase('target-reuse-'+change, async (client, marker) => {
  const listed = data(await client.call('windows_computer_use_list_windows',{}));
  assert.equal(listed.windows.find(w=>w.nativeWindowHandle===101)?.processId,77);
  await writeFile(marker+'.switch','changed');
  const result = await batch(client, [
    {action:'set_value',target:{controlType:'Edit',name:'Subject'},arguments:{value:'not sent'}},
    {action:'keypress',arguments:{keys:['Tab'],dispatch:'foreground'}},
  ], {readBackIds:['uia:rt:status'],finalObservation:'none'});
  assert.match(result.content[0].text,/BATCH_TARGET_CHANGED/);
  assert.equal(data(result).readBack,undefined);
  await assert.rejects(readFile(marker),{code:'ENOENT'});
}, {WCU_FIXTURE_REUSE:change});
await clientCase('unchanged-window-probe', async (client, marker) => {
  const result = data(await batch(client,[step('first'),step('second'),step('third')],{finalObservation:'none'}));
  assert.equal(result.completed,3,JSON.stringify(result));
  const changed = data(await batch(client,[step('newWindow'),step('not sent')],{finalObservation:'none'}));
  assert.equal(changed.stopReason,'newWindow');
  assert.deepEqual(changed.newWindows.map(w=>w.hwnd),[202]);
  assert.doesNotMatch(await readFile(marker,'utf8'),/not sent/);
}, {WCU_FIXTURE_PROBE:'1'});
await clientCase('complete', async (client, marker) => {
  const result = await batch(client, [step('one'), step('two'), step('three')]);
  assert.equal(result.isError, undefined); assert.equal(data(result).completed, 3);
  assert.equal(result.content.filter(block => block.text === 'Final observation:').length, 1);
  assert.equal((await readFile(marker, 'utf8')).trim().split('\n').length, 3);
});
const reason = scenario => scenario === 'close' ? 'targetClosed' : scenario;
await clientCase('desktop-step-readback', async (client, marker) => {
  const {tools}=await client.request('tools/list');
  const {description}=tools.find(t=>t.name==='windows_computer_use_batch');
  assert.ok(description.includes('readBackIds:["$step:1"]'));
  assert.match(description,/within.*expect.*state.*value.*read/i);
  const field = {action:'set_value', target:{automationId:'subject', controlType:'Edit'}, arguments:{value:'sample'}};
  const read = (steps, ref) => batch(client, steps, {readBackIds:[ref], finalObservation:'none'});
  for (const bad of ['$step:0','$step:2','$step:01','$step:1x']) {
    assert.equal((await read([field], bad)).isError, true, bad);
  }
  assert.equal(await readFile(marker, 'utf8').catch(() => ''), '', 'preflight before writing');
  const send={action:'invoke',target:{name:'Send',controlType:'Button'},arguments:{}};
  assert.match(JSON.stringify(await batch(client,[field,send])),/BATCH_SEPARATE_ACTION_REQUIRED/);
  assert.match(JSON.stringify(await batch(client,[field,{...send,target:{name:'Send'}}])),/BATCH_SEPARATE_ACTION_REQUIRED/);
  assert.equal(await readFile(marker, 'utf8').catch(() => ''), '', 'known commit blocked before writing');
  const hidden={...send,target:{automationId:'commit',controlType:'Button'}};
  const blocked=await batch(client,[{...field,arguments:{value:'draft'}},hidden,field]);
  assert.equal(blocked.isError,true,JSON.stringify(blocked));
  assert.equal(data(blocked).completed,1);
  assert.deepEqual(data(blocked).batchContinuation.committedWriteIndices,[1], 'blocked invoke never ran');
  assert.deepEqual(data(blocked).batchContinuation.doNotReplayIndices,[1]);
  assert.equal(data(blocked).batchContinuation.failedStepIndex,2);
  assert.match(JSON.stringify(blocked),/BATCH_SEPARATE_ACTION_REQUIRED/);
  for (const name of ['Send message','&Submit','Delete selected items','支付订单','发送(&S)','Place order…']) {
    const denied=await batch(client,[field,{...send,target:{name,controlType:'Button'}}]);
    assert.match(JSON.stringify(denied),/BATCH_SEPARATE_ACTION_REQUIRED/,name);
  }
  const byId=await batch(client,[field,{action:'invoke',arguments:{elementId:'uia:rt:commit'}}]);
  assert.match(JSON.stringify(byId),/BATCH_SEPARATE_ACTION_REQUIRED/);
  assert.equal((await readFile(marker,'utf8')).trim(),'set_value:draft');
  const body={...field,target:{...field.target,automationId:'body'},arguments:{value:'body text'}};
  const form=await batch(client,[{...field,arguments:{value:'heading'}},body],{readBackIds:['$step:1','$step:2'],finalObservation:'none'});
  assert.equal(form.isError,undefined,JSON.stringify(form));
  assert.deepEqual(data(form).readBack.map(x=>[x.step,x.value]),[[1,'heading'],[2,'body text']]);
  assert.equal(form.content.length,1);
  const replies=[];
  const single=async (action,input)=>{
    const result=await client.call('windows_computer_use_'+action,{nativeWindowHandle:101,...input});
    assert.equal(result.isError,undefined,JSON.stringify(result));
    replies.push(result);
    return data(result);
  };
  const refs=[];
  for(const [query,value] of [['subject','heading'],['body','body text']]){
    const {results}=await single('find',{query,controlType:'Edit'});
    refs.push(results[0].id);
    await single('set_value',{elementId:results[0].id,value});
  }
  for(const [i,elementId] of refs.entries()){
    const {element}=await single('element_info',{elementId,detailLevel:'compact'});
    assert.equal(element.value,data(form).readBack[i].value);
  }
  const bytes=r=>Buffer.byteLength(JSON.stringify(r.content));
  reports.push({form:{singleCalls:replies.length,singleBytes:replies.reduce((n,r)=>n+bytes(r),0),batchCalls:1,batchBytes:bytes(form)}});
  const ok = await read([field], '$step:1');
  assert.equal(ok.isError, undefined, JSON.stringify(ok));
  assert.equal(ok.content.length, 1);
  const [rb] = data(ok).readBack;
  assert.equal(rb.elementId, 'uia:rt:fixture');
  assert.equal(rb.step, 1);
  assert.equal(rb.ok, true, JSON.stringify(rb));
  assert.equal(rb.value,'sample');
  const protectedField = await read([{...field, target:{automationId:'protected',controlType:'Edit'}, arguments:{value:'private fixture text'}}], '$step:1');
  assert.doesNotMatch(JSON.stringify(protectedField), /Hidden fixture name|private fixture text/);
  assert.equal(data(protectedField).readBack[0].value,'[redacted]');
  for(const value of ['child','foreign','conflict']) {
    const [item]=data(await read([{...field,arguments:{value}}],'$step:1')).readBack;
    if(value==='child') assert.equal(item.value,value);
    else {
      assert.equal(item.error,'READBACK_WINDOW_MISMATCH');
      assert.equal(item.step,1);
      assert.equal(item.value,undefined);
    }
  }
  for (const value of ['private','stale']) {
    const [check] = data(await read([{...field,arguments:{value}}], '$step:1')).readBack;
    if(value === 'private') assert.equal(check.value,'[redacted]');
    else assert.equal(check.error,'READBACK_TARGET_CHANGED');
  }
  const [gone] = data(await read([{...field,arguments:{value:'gone'}}], '$step:1')).readBack;
  assert.equal(gone.ok,false);
  assert.equal(gone.step,1);
  const stopped = await read([step('error'),field], '$step:2');
  assert.equal(stopped.isError, true);
  assert.equal(data(stopped).readBack[0].error, 'READBACK_STEP_UNAVAILABLE');
  assert.equal(data(stopped).batchContinuation.failedStepIndex, 1);
  assert.equal((await readFile(marker,'utf8')).match(/sample/g).length, 1);
});
await clientCase('open-combo', async (client,marker)=>{
  for(const [action,kind] of [['click'],['invoke','same_page_update'],['click','dialog_open']]){
    const choice={action,arguments:{elementId:'uia:rt:choice'},requiresTerminal:action==='invoke'};
    if(kind) choice.expectEffect={kind,timeoutMs:50};
    const r=data(await batch(client,[choice,step('MUST_NOT_RUN')],{finalObservation:'none'}));
    assert.equal(r.stopReason,'unconfirmed',JSON.stringify(r));
    assert.equal(r.steps.length,1);
    const [sent]=r.steps;
    assert.equal(sent.v7.dispatch,'sent');
    assert.equal(sent.v7.outcome,'pending');
    assert.equal(sent.v7.reason,'combo_box_open');
    assert.equal(sent.v7.transitionVerified,kind==='dialog_open'?false:undefined);
    if(kind==='dialog_open') assert.ok(sent.v7.transitionDiff);
    assert.equal(sent.v7.recovery.retryable,false);
    assert.match(sent.note,/do not repeat/i);
    assert.deepEqual(r.batchContinuation.doNotReplayIndices,[1]);
  }
  assert.deepEqual((await readFile(marker,'utf8')).trim().split(/\r?\n/),['click:','invoke:','click:']);
});
// A read checkpoint observes this step, before the next action changes the same UI.
const checkpoint=(name,args={},extra={})=>({action:'expect',target:{name},arguments:args,...extra});
const onlySteps={finalObservation:'none'};
await clientCase('desktop-checkpoints', async (client,marker)=>{
  const stop=step('MUST_NOT_RUN');
  const badChecks=[
    checkpoint('Known',{state:'unchecked',count:{min:1}}),
    checkpoint('Known',{state:'enabld'}),
    checkpoint('Known',{read:'true'}),
    checkpoint('Known',{state:'checked'},{onMismatch:'skip'}),
    checkpoint('Known',{value:null}),
    checkpoint('Busy',{value:'x'.repeat(201)}),
    checkpoint('Busy',{read:true},{target:{name:'Busy',ocrFallback:true}}),
    checkpoint('Known',{read:true},{target:{name:'Known',within:{name:'Pane',within:{name:'Pane'}}}}),
    {action:'scroll_until',target:{name:'Row',within:{name:'Pane'}},arguments:{containerElementId:'uia:rt:pane'}},
  ];
  for(const check of badChecks){
    const bad=await batch(client,[stop,check],onlySteps);
    assert.match(bad.content[0].text,/INVALID_ARGUMENTS/,JSON.stringify(check));
  }
  const inspected=data(await batch(client,[checkpoint('Off grid',{state:'offscreen',read:true}),checkpoint('Draft',{value:'Ready',read:true})],onlySteps));
  assert.equal(inspected.ok,true,JSON.stringify(inspected));
  assert.equal(inspected.steps[0].items[0].isOffscreen,true);
  assert.equal(inspected.steps[1].items[0].value,'Ready');
  const one=checkpoint('Known',{state:'checked',read:true});
  const ready=checkpoint('Busy',{value:37,read:true});
  const list=checkpoint('Row',{count:12,read:true});
  const ok=data(await batch(client,[one,ready,list,list,list],{...onlySteps,readBackIds:['$step:3']}));
  assert.equal(ok.ok,true,JSON.stringify(ok));
  assert.equal(ok.steps[0].items[0].toggleState,'On');
  assert.equal(ok.steps[1].items[0].range.value,37);
  assert.equal(ok.steps[2].items[1].selected,true);
  assert.deepEqual(ok.steps.slice(2).map(s=>[s.count,s.items.length,s.itemsTruncated]),[[12,8,true],[12,8,true],[12,2,true]]);
  assert.equal(ok.readBack[0].error,'READBACK_STEP_UNAVAILABLE','no arbitrary first match in a final read');
  for (const failed of [
    checkpoint('Compact',{state:'unchecked'}),checkpoint('Compact',{state:'checked'}),
    checkpoint('Known',{state:'unselected'}),checkpoint('One',{state:'enabled'}),
    checkpoint('Draft',{state:'enabled',value:'Ready'}),
    checkpoint('Row',{state:'selected'}),checkpoint('Busy',{value:38,timeoutMs:110}),
    checkpoint('Busy',{value:'37'}),checkpoint('Known',{state:'unchecked'}),
  ]) {
    const r=data(await batch(client,[failed,stop],onlySteps));
    assert.equal(r.stopReason,'expectation',JSON.stringify(r));
    assert.equal(r.completed,0);
    assert.equal(r.batchContinuation.failedStepIndex,1);
  }
  const secure=args=>({action:'expect',target:{controlType:'Edit',automationId:'Secret'},arguments:args});
  const masked=await batch(client,[secure({read:true})],onlySteps);
  assert.doesNotMatch(JSON.stringify(masked),/Hidden fixture name|private fixture text/);
  assert.equal(data(masked).steps[0].items[0].sensitive,true);
  const denied=await batch(client,[secure({value:'private fixture text'}),stop],onlySteps);
  assert.equal(data(denied).stopReason,'policyDenied');
  assert.doesNotMatch(JSON.stringify(denied),/Hidden fixture name|private fixture text/);
  const unsupported=await batch(client,[{...one,target:{name:'Known',within:{name:'Pane'}}},stop],onlySteps);
  assert.match(data(unsupported).steps[0].error,/BATCH_CONTAINER_UNCONFIRMED/);
  assert.equal(data(unsupported).batchContinuation.failedStepIndex,1);
  const pop=data(await batch(client,[checkpoint('New during read',{read:true}),stop],onlySteps));
  assert.equal(pop.stopReason,'newWindow');
  assert.equal(pop.steps[0].items,undefined);
  assert.equal(await readFile(marker,'utf8').catch(()=>''),'');
});
await clientCase('desktop-wait-and-refresh',async(client,marker)=>{
  const ready = checkpoint('Finishing',{value:100,timeoutMs:1600});
  const show = {action:'invoke',target:{name:'Show',exact:true},arguments:{fallbackClick:false}};
  const summary = checkpoint('Known',{count:1,read:true});
  const done = data(await batch(client,[summary,ready,show],{...onlySteps,readBackIds:['$step:1']}));
  assert.equal(done.ok,true,JSON.stringify(done));
  assert.equal(done.afterLastStep,undefined,'a title change already observed by expect does not belong to the next click');
  assert.equal(done.readBack[0].ok,true,JSON.stringify(done));
  const settled=data(await batch(client,[
    checkpoint('FilterRow',{state:'enabled',read:true,timeoutMs:1600}),
    checkpoint('Changing',{value:'Active',timeoutMs:1600,read:true}),
  ],onlySteps));
  assert.equal(settled.ok,true,JSON.stringify(settled));
  assert.equal(settled.steps[0].items[0].elementId,'uia:rt:new');
  assert.equal(settled.steps[1].items[0].value,'Active');
  assert.equal((await readFile(marker,'utf8')).trim(),'invoke:');
});
await clientCase('desktop-stale-after-refresh',async(client,marker)=>{
  const stale=data(await batch(client,[
    checkpoint('Finishing',{value:100,timeoutMs:1600}),
    {action:'invoke',arguments:{elementId:'uia:rt:show'}},
  ],onlySteps));
  assert.equal(stale.stopReason,'navigation');
  assert.equal(await readFile(marker,'utf8').catch(()=>''),'');
});
await clientCase('desktop-last-page',async(client,marker)=>{
  const r=data(await batch(client,[{action:'scroll_until',find:{name:'Later'},maxScrolls:1}],onlySteps));
  assert.equal(r.ok,true,JSON.stringify(r));
  assert.equal(r.steps[0].atBottom,true);
  assert.equal(r.steps[0].scrollsPerformed,1);
  assert.equal(r.steps[0].elementId,'uia:rt:end');
  assert.equal((await readFile(marker,'utf8')).trim(),'scroll:');
});
await clientCase('checkpoint-needs-element-info',async(client,marker)=>{
  for (const args of [{read:true},{value:37}]) {
    const r=await batch(client,[step('MUST_NOT_RUN'),checkpoint('Busy',args)],onlySteps);
    assert.match(r.content[0].text,/TOOL_DISABLED_IN_SETTINGS/);
  }
  assert.equal(await readFile(marker,'utf8').catch(()=>''),'');
},{WCU_ENABLED_TOOLS:JSON.stringify(['batch','set_value','find','accessibility_tree'])});
for (const scenario of ['navigation','newWindow','dialog','close','error','unconfirmed']) await clientCase(scenario, async (client, marker) => {
  const result = await batch(client, [step('one'), step(scenario), step('MUST_NOT_RUN')]);
  assert.equal(result.isError, true); assert.equal(data(result).stopReason, reason(scenario));
  assert.ok(!(await readFile(marker, 'utf8')).includes('MUST_NOT_RUN'));
  assert.equal(data(result).steps.length, 2);
  assert.equal(data(result).afterLastStep, undefined);
});
// #69: a change caused by the last action (a submit that navigates, a confirm
// dialog, a new or closed window) completes the plan; it is reported, not an error.
for (const scenario of ['navigation','newWindow','dialog','close']) await clientCase('last-' + scenario, async (client, marker) => {
  const result = await batch(client, [step('one'), step(scenario)]);
  assert.equal(result.isError, undefined, JSON.stringify(data(result)));
  assert.equal(data(result).ok, true); assert.equal(data(result).completed, 2);
  assert.equal(data(result).stopReason, 'completed'); assert.equal(data(result).afterLastStep, reason(scenario));
  assert.equal(result.content.filter(block => block.text === 'Final observation:').length, scenario === 'close' ? 0 : 1);
  if (scenario === 'close') assert.ok(result.content.some(block => /Final observation skipped: the target closed/.test(block.text ?? '')));
});
for (const scenario of ['error','unconfirmed']) await clientCase('last-' + scenario, async (client, marker) => {
  const result = await batch(client, [step('one'), step(scenario)]);
  assert.equal(result.isError, true); assert.equal(data(result).stopReason, scenario); assert.equal(data(result).afterLastStep, undefined);
});
await clientCase('unsaved-mark', async (client, marker) => {
  const result = await batch(client, [step('unsaved'), step('two')]);
  assert.equal(result.isError, undefined, 'An unsaved-changes mark in the title is not navigation');
  assert.equal(data(result).completed, 2); assert.equal(data(result).afterLastStep, undefined);
});
await clientCase('target-dialog', async (client, marker) => {
  const result = await batch(client, [step('one'), step('two')]);
  assert.equal(result.isError, undefined, 'A dialog that is the target itself does not block the plan');
  assert.equal(data(result).completed, 2);
  const blocked = await batch(client, [step('dialog'), step('MUST_NOT_RUN')]);
  assert.equal(blocked.isError, true); assert.equal(data(blocked).stopReason, 'dialog', 'Another dialog of the process still stops the plan');
  assert.ok(!(await readFile(marker, 'utf8')).includes('MUST_NOT_RUN'));
}, { WCU_FIXTURE_CLASS: '#32770' });
await clientCase('validate-first', async (client, marker) => {
  for (const plan of [[step('one'), { action: 'click', arguments: { x: 1.5, y: 2 } }], Array(21).fill(step('one')), [step('one'), { action: 'launch_app', arguments: { target: 'x' } }], [step('one'), { action: 'set_value', arguments: { elementId: 'x', value: 'two', nativeWindowHandle: 202 } }]]) {
    assert.equal((await batch(client, plan)).isError, true);
  }
  for(const late of [{action:'click',arguments:{x:10}},{action:'keypress',arguments:{keys:['ctrl']}}])assert.equal((await batch(client,[step('one'),late])).isError,true);
  assert.equal(await readFile(marker).then(() => true, () => false), false, 'Invalid plans cannot start actions');
});
await clientCase('disabled-action', async (client, marker) => {
  const result = await batch(client, [step('one'), { action: 'type_text', arguments: { text: 'disabled' } }]);
  assert.equal(result.isError, true); assert.match(result.content[0].text, /TOOL_DISABLED/);
  assert.equal(await readFile(marker).then(() => true, () => false), false);
}, { WCU_ENABLED_TOOLS: JSON.stringify(['batch','set_value','accessibility_tree']) });
await clientCase('cancel-partial-and-concurrency', async (client, marker) => {
  const id = client.next;
  const pending = batch(client, [step('one'), { action: 'wait', arguments: { milliseconds: 5000 } }, step('MUST_NOT_RUN')]);
  const deadline = Date.now() + 5000;
  while (!(await readFile(marker, 'utf8').catch(() => '')).includes('waiting')) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 30)); }
  assert.ok(JSON.parse(await readFile(path.join(root,'cancel-partial-and-concurrency.state.json'),'utf8')).active>=2,'A batch holds an outer lease, including gaps between actions, so settings cannot reconnect midway');
  const other = await client.call('windows_computer_use_wait', { milliseconds: 1 });
  assert.equal(other.isError, true); assert.match(other.content[0].text, /COMPUTER_USE_BUSY/);
  client.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } }) + '\n');
  const result = await pending;
  assert.equal(result.isError, true); assert.equal(data(result).stopReason, 'cancelled');
  assert.equal(data(result).completed, 1); assert.ok(!(await readFile(marker, 'utf8')).includes('MUST_NOT_RUN'));
  assert.equal(JSON.parse(await readFile(path.join(root,'cancel-partial-and-concurrency.state.json'),'utf8')).active,0);
  assert.equal((await client.call('windows_computer_use_wait', { milliseconds: 1 })).isError, undefined, 'The batch must release its lease after cancellation');
});
console.log(JSON.stringify({ passed: true, cases: reports, root }));
