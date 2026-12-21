import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import electron from 'electron';
const root=await mkdtemp(path.join(os.tmpdir(),'wcu-settings-card-'));
try {
  const env={...process.env,ELECTRON_NO_ATTACH_CONSOLE:'1',WCU_SETTINGS_TEST_ROOT:root,WCU_REACT_ENTRY:fileURLToPath(import.meta.resolve('react')),WCU_REACT_DOM_ENTRY:fileURLToPath(import.meta.resolve('react-dom/client'))};
  delete env.ELECTRON_RUN_AS_NODE;
  const result=spawnSync(electron,[fileURLToPath(new URL('./client-settings-electron.cjs',import.meta.url))],{env,encoding:'utf8',windowsHide:true,timeout:150000,maxBuffer:1024*1024});
  assert.ifError(result.error);assert.equal(result.status,0,result.stderr);
  const settingsOut=result.stdout.trim();
  const settingsReport=JSON.parse(settingsOut.split(/\r?\n/).at(-1));
  assert.equal(settingsReport.passed,true);
  assert.equal(settingsReport.wincuStatusDualRead,true);
  assert.equal(settingsReport.doctorAriaSplit,true);
  assert.equal(settingsReport.extensionFourStates,true);
  assert.equal(settingsReport.firefoxAmoGuide,true);
  console.log(settingsOut);

  const advEnv={
    ...env,
    WCU_E2E_UI_ROOT:path.join(root,'composer-adv'),
    WCU_E2E_SCENARIO:'composer-slot-adversarial',
    WCU_E2E_PAYLOAD:'{}',
    WCU_REPO_ROOT:fileURLToPath(new URL('..',import.meta.url)),
  };
  const advResult=spawnSync(electron,[fileURLToPath(new URL('./e2e/electron-ui-harness.cjs',import.meta.url))],{env:advEnv,encoding:'utf8',windowsHide:true,timeout:60000,maxBuffer:1024*1024});
  assert.ifError(advResult.error);assert.equal(advResult.status,0,advResult.stderr);
  const advParsed=JSON.parse(advResult.stdout.trim().split(/\r?\n/).at(-1));
  assert.equal(advParsed.ok,true);
  assert.equal(advParsed.openStateGuardVerified,true);
  console.log(JSON.stringify({composerAdversarial:advParsed}));
} finally {
  await rm(root,{recursive:true,force:true}).catch(()=>{});
}
