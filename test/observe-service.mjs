import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {runFourLayerDoctor} from '../mcp/doctor.mjs';
import {createHostDoctorProbes} from '../mcp/dsh-plugin.mjs';
import {normalizeSettings} from '../mcp/settings.mjs';
const root=await mkdtemp(path.join(os.tmpdir(),'doctor-view-'));
const configFile=path.join(root,'options.json');
await writeFile(configFile,'{}');
const base={computerUseEnabled:true,browserEnabled:true,toolPreset:'full'};
for(const [name,overrides,n] of [
  ['both-off',{computerUseEnabled:false,browserEnabled:false},0],
  ['both-off-with-management',{computerUseEnabled:false,browserEnabled:false},1],
  ['browser-only',{computerUseEnabled:false},23],
  ['custom-none',{toolPreset:'custom',enabledTools:[]},0],
  ['management',{toolPreset:'custom',enabledTools:['tools']},1],
  ['lazy',{toolPreset:'lazy'},1],
  ['true-failure',{},0],
  ['standard',{},26],
]){
  const desired=normalizeSettings({...base,...overrides});
  const probes=createHostDoctorProbes({root,runtime:{configFile},getDesired:()=>desired,getBridgeDiag:()=>({registeredToolCount:n}),getConnection:()=>n>0?{}:null,getSelectionPending:()=>0});
  const raw=await probes.desktopBackend();
  for(const locale of ['en','zh']){
    const report=await runFourLayerDoctor({desktopBackend:raw,extensionPipe:{enabled:false},extensionConnection:{enabled:false},targetProbe:{activeTabs:0}}, {locale, fixHandlers:{restart_bridge(){}}});
    const x=report.layers[0];
    console.log('GLOBAL',name,locale,JSON.stringify([x.status,x.code,x.facts.configuredTools,x.facts.registeredTools,x.summary,x.detail,x.fix?.action]));
  }
}
for(const [name,overrides] of [
  ['denied',{stage:'connect',reason:'access_denied',win32Error:5}],
  ['retryable',{stage:'connect',reason:'waiting_for_dsh',errorCode:'ETIMEDOUT'}],
  ['config',{stage:'config',reason:'config_unreadable',errorCode:'EACCES'}],
  ['secret',{stage:'secret',reason:'secret_unreadable',errorCode:'EACCES'}]
]){
  const report=await runFourLayerDoctor({desktopBackend:{bridgeState:'connected',registeredTools:26},extensionPipe:{enabled:true,listener:{state:'listening'},hostStatus:{state:'waiting',browser:'chrome',at:new Date().toISOString(),...overrides},secretReadable:name!=='secret',configReadable:name!=='config'},extensionConnection:{enabled:true,connected:[],extensionInstalled:true},targetProbe:{activeTabs:0}},{locale:'zh',fixHandlers:{repair_native_host:async()=>({ok:true})}});
  const x=report.layers[1];
  console.log('LOCAL',name,x.code,x.detail,x.fix?.action,report.fixActions?.repair_native_host?.available);
}
