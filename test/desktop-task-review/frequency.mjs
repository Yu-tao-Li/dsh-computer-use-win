import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const dir=resolve(process.argv[2]||'snapshot','mcp');
const {createTrajectoryInvariantLedger,prepareApprovalCheck}=await import(pathToFileURL(resolve(dir,'policy.mjs')));
const text=readFileSync(resolve(dir,'server.mjs'),'utf8');
const body=text.match(/function isVerifiedSettingsNavigation\(action, result\) \{[\s\S]*?\n\}/)[0];
const nav=Function(`return (${body})`)();
const menu={ok:true,focusChanged:true,v7:{outcome:'confirmed',dispatch:'sent'},traceMeta:{settingsNavigation:'menu-opened',processName:'SystemSettings.exe',controlType:'MenuItem',automationId:'SystemSettings_StorageSense_AppSizesList_UninstallButton_UninstallButton',name:'卸载'},inProcessDialogOpened:{isModal:true}};
const popup={...menu,traceMeta:{...menu.traceMeta,settingsNavigation:'confirmation-opened'},inProcessDialogOpened:null,inProcessOverlayOpened:{controlType:'Pane'}};
const commit={...popup,traceMeta:{...popup.traceMeta,controlType:'Button',automationId:'SystemSettings_StorageSense_AppSizesList_UninstallButton_ConfirmButton'}};
assert(nav('click',menu));assert(nav('invoke',popup));
for(const change of [commit,{...menu,ok:false},{...menu,focusChanged:false},{...menu,v7:{outcome:'unconfirmed',dispatch:'sent'}},{...menu,inProcessDialogOpened:null},{...menu,traceMeta:{...menu.traceMeta,processName:'Other.exe'}},{...popup,traceMeta:{...popup.traceMeta,settingsNavigation:''}}])assert(!nav('invoke',change));
assert(!nav('keypress',menu));
function run(sequence,patched){const ledger=createTrajectoryInvariantLedger();let questions=0;let count=0;for(const result of sequence){const decision=prepareApprovalCheck('windows_computer_use_invoke',{nativeWindowHandle:111,elementId:'uia:rt:42-123'}, {},'zh',undefined,{trajectoryLedger:ledger,sessionId:'qa',turnId:17}).decision;if(decision.trajectoryBlastRadius)questions++;if(result&&(!patched||!nav('invoke',result)))count=ledger.recordIrreversibleOp('qa',17,{label:'卸载',action:'invoke'}).count;}return {count,questions};}
for(const list of [[menu,popup,commit,null,null],[commit,commit,commit,null,null]])console.log('simulated',run(list,false),run(list,true));
assert.deepEqual(run([menu,popup,commit,null,null],true),{count:1,questions:0});assert.deepEqual(run([commit,commit,commit,null,null],true),{count:3,questions:2});
