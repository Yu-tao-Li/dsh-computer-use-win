import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHostDoctorProbes } from '../mcp/dsh-plugin.mjs';
import { buildQuickTroubleshootSummary, runFourLayerDoctor } from '../mcp/doctor.mjs';
const root=await mkdtemp(join(tmpdir(),'global-layer-'));
const configFile=join(root,'control.json'),bridge=join(root,'host');
await writeFile(configFile,'{}');
await mkdir(bridge);
for (const [desktopTarget,browserEnabled] of [['hyperv',false],['hyperv',true],['quiet',false]]) {
  let askedForVm=0;
  const h=createHostDoctorProbes({root,runtime:{configFile},
    getDesired:()=>({computerUseEnabled:false,desktopTarget,browserEnabled,toolPreset:'full'}),
    getBridgeDiag:()=>({registeredToolCount:browserEnabled?23:0}),getConnection:()=>browserEnabled?{}:null,getSelectionPending:()=>0,
    probeVm:async()=>{askedForVm++;return {configured:false,available:false}}});
  const r=await runFourLayerDoctor({desktopBackend:await h.desktopBackend(),extensionPipe:{enabled:false},extensionConnection:{enabled:false},targetProbe:{activeTabs:0}});
  console.log('SAVED_TARGET',desktopTarget,browserEnabled,askedForVm,r.layers[0].code,r.layers[0].fix?.action);
}
const denied={state:'waiting',stage:'connect',reason:'access_denied',win32Error:5,browser:'chrome',at:new Date().toISOString()};
for (const kind of ['absent','secret-only','complete','refused-secret','refused-config']){
  const secretFile=join(bridge,'secret');
  if(kind==='secret-only')await writeFile(secretFile,Buffer.alloc(32));
  if(kind==='complete')await writeFile(join(bridge,'host-config.json'),'{}');
  const h=createHostDoctorProbes({root,runtime:{configFile,browserExtension:{secretFile,stateFile:join(bridge,'state.json')}},
    getDesired:()=>({browserEnabled:true,browserExtension:true}),
    getExtensionDiagnostics:()=>({listener:{state:'listening'},hostStatus:{...denied,...(kind.startsWith('refused-')?{reason:kind.slice(8)+'_unreadable',stage:kind.slice(8)}:{})}})});
  const r=await runFourLayerDoctor({desktopBackend:{registeredTools:26},extensionPipe:await h.extensionPipe(),extensionConnection:{enabled:true,extensionInstalled:true,connected:false},targetProbe:{activeTabs:0}},{locale:'en'});
  const x=r.layers[1],summary=buildQuickTroubleshootSummary(r,{locale:'en'});
  console.log('FILE_STATE',kind,x.code,x.fix?.action,x.askDshPromptKey,/All layers healthy/i.test(summary),/standard Windows account/i.test(summary));
}
