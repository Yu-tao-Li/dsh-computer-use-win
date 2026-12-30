import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  settingsMode, profileFiber, findOwnEntry, bridgeSupport, bridgeDiagnostics,
  testedBridges, isTestedBridgeVersion, resolveHostBridge, classifyBridgeStartupError,
} from '../mcp/host-compat.mjs';

const fiber={},legacy={fiber},modern={fiber:{ctx:{fiber}}},other={fiber:{}};
assert.equal(settingsMode({register(){}}),'namespace');assert.equal(settingsMode({configure(){}}),'entry');
assert.equal(profileFiber(legacy),fiber);assert.equal(profileFiber(modern),fiber);
assert.equal(findOwnEntry([other,legacy],fiber),legacy);assert.equal(findOwnEntry([other,modern],fiber),modern);
fiber.entry=other;assert.equal(findOwnEntry([legacy,other],fiber),other);
const support=bridgeSupport();assert.equal(typeof support.version,'string');assert.equal(typeof support.tested,'boolean');
assert.ok(Array.isArray(support.peerMismatches));
for(const ver of ['0.3.0-rc.2','0.3.0-rc.3','0.3.0-rc.4','0.3.0-rc.5','0.4.0-rc.1','0.4.0-rc.2']){
  assert.equal(testedBridges.has(ver),true,`testedBridges must include ${ver}`);
  assert.equal(isTestedBridgeVersion(ver),true,`isTestedBridgeVersion(${ver}) must be true`);
  assert.deepEqual(bridgeSupport(ver),{version:ver,tested:true,legacyApprovalUiUnverified:false,peerMismatches:[]});
}
assert.deepEqual(bridgeSupport('0.3.0-rc.99'),{version:'0.3.0-rc.99',tested:false,legacyApprovalUiUnverified:false,peerMismatches:[]});
assert.equal(isTestedBridgeVersion('0.4.0'),false);
const connection={};
const schemas={schemas:()=>[{name:'mcp__wincu__windows_computer_use_health'},{name:'mcp__other__health'}]};
const connected={connectionStatusOf:handle=>{assert.equal(handle,connection);return {current:()=>({state:'connected',toolCount:1})}}};
assert.deepEqual(bridgeDiagnostics(connected,connection,schemas,26,[]),{state:'connected',configuredToolCount:26,registeredToolCount:1,bridgeToolCount:1});
const registry={getAll:schemas.schemas};
assert.equal(bridgeDiagnostics(connected,connection,registry,26,[]).registeredToolCount,1);
const unloaded={getAll(){throw Error('Tool registry unavailable');}};
assert.equal(bridgeDiagnostics(connected,connection,unloaded,26,[]).registeredToolCount,undefined);
const retry={connectionStatusOf:()=>({current:()=>({state:'reconnecting',lastError:'Tool registration failed'})})};
const peers=[{name:'dsh-tools',expected:'0.2.2-rc.5',actual:'0.2.2-rc.3'}];
assert.deepEqual(bridgeDiagnostics(retry,connection,{schemas:()=>[]},26,peers),{state:'reconnecting',configuredToolCount:26,registeredToolCount:0,bridgeToolCount:undefined,lastError:'Tool registration failed',peerMismatches:peers});
assert.deepEqual(bridgeDiagnostics({},connection,undefined,26,[]),{state:'unavailable',configuredToolCount:26,registeredToolCount:undefined,bridgeToolCount:undefined});

// DSH 0.3 PTC root returns only run_code from getAll(); bridgeDiagnostics must count global registrations via names().known.
const ptcTools={
  getAll:()=>[{name:'run_code'}],
  names:()=>({known:new Set(['run_code','cua','mcp__wincu__windows_computer_use_tools','mcp__wincu__windows_computer_use_health']),restrictable:new Set(['mcp__wincu__windows_computer_use_tools','mcp__wincu__windows_computer_use_health'])}),
};
assert.deepEqual(
  bridgeDiagnostics({},connection,ptcTools,26,[],'BRIDGE_HOST_ABI_MISMATCH'),
  {state:'unavailable',configuredToolCount:26,registeredToolCount:2,bridgeToolCount:undefined,startupErrorCode:'BRIDGE_HOST_ABI_MISMATCH'},
);
assert.equal(bridgeDiagnostics({},connection,ptcTools,26,[],undefined).startupErrorCode,undefined);

// Controlled error classification never leaks local paths or stack traces.
assert.equal(classifyBridgeStartupError(new Error('cannot get property "root" without inject')),'BRIDGE_HOST_ABI_MISMATCH');
assert.equal(classifyBridgeStartupError(Object.assign(new Error('missing C:\\secret\\path'),{code:'ERR_MODULE_NOT_FOUND'})),'BRIDGE_IMPORT_FAILED');
assert.equal(classifyBridgeStartupError(new Error('C:\\Users\\secret\\boom')),'BRIDGE_STARTUP_FAILED');

// Issue #254: trusted host-runtime bridge resolution with strict directory/manifest/version verification and 8.3 short-path normalization.
const tmpRoot=await mkdtemp(path.join(os.tmpdir(),'wcu-host-bridge-compat-longname-'));
try {
  const makePkg=async(dir,manifest,entryRel='lib/index.js',entryCode='export const ok=true;\n')=>{
    await mkdir(path.join(dir,path.dirname(entryRel)),{recursive:true});
    await writeFile(path.join(dir,'package.json'),JSON.stringify(manifest,null,2));
    if(entryCode!==null)await writeFile(path.join(dir,entryRel),entryCode);
  };
  const hostRoot=path.join(tmpRoot,'runtime-installation-dir');
  const hostBridgeDir=path.join(hostRoot,'node_modules','@deepseek-ai','dsh-mcp-client');
  const hostToolsDir=path.join(hostRoot,'node_modules','@deepseek-ai','dsh-tools');
  const hostDeclarerDir=path.join(hostRoot,'node_modules','@deepseek-ai','dsh');
  const hostDeclarer=path.join(hostDeclarerDir,'package.json');
  await makePkg(hostBridgeDir,{
    name:'@deepseek-ai/dsh-mcp-client',version:'0.3.0-rc.5',type:'module',main:'lib/index.js',
    exports:{'.':'./lib/index.js','./package.json':'./package.json'},
    peerDependencies:{'@deepseek-ai/dsh-tools':'0.3.0-rc.5'},
  });
  await makePkg(hostToolsDir,{name:'@deepseek-ai/dsh-tools',version:'0.3.0-rc.5',type:'module',main:'index.js'},'index.js');
  await makePkg(hostDeclarerDir,{
    name:'@deepseek-ai/dsh',version:'0.3.0-rc.5',type:'module',
    dependencies:{'@deepseek-ai/dsh-mcp-client':'0.3.0-rc.5'},
  },'index.js');

  const fakeCtx=services=>({get:key=>services[key]});
  const okResolved=resolveHostBridge(fakeCtx({
    pluginPackages:{resolution:{entries:[{
      name:'@deepseek-ai/dsh-mcp-client',scope:'installation',version:'0.3.0-rc.5',
      declarer:hostDeclarer,packageDir:hostBridgeDir,
    }]}},
  }));
  assert.equal(okResolved.source,'host-installation');
  assert.equal(okResolved.version,'0.3.0-rc.5');
  assert.ok(okResolved.entryUrl.startsWith('file://'));
  assert.equal(bridgeSupport(undefined,okResolved.manifestPath).version,'0.3.0-rc.5');
  assert.deepEqual(bridgeSupport(undefined,okResolved.manifestPath).peerMismatches,[]);

  // Windows 8.3 short path vs long path must canonicalize identically via realpathSync.native.
  if(process.platform==='win32'){
    const longDeclarer=realpathSync.native(hostDeclarer);
    const longBridgeDir=realpathSync.native(hostBridgeDir);
    const shortDeclarer=execFileSync('cmd.exe',['/d','/c',`for %I in ("${longDeclarer}") do @echo %~sI`],{encoding:'utf8',windowsHide:true,windowsVerbatimArguments:true}).trim();
    const shortBridgeDir=execFileSync('cmd.exe',['/d','/c',`for %I in ("${longBridgeDir}") do @echo %~sI`],{encoding:'utf8',windowsHide:true,windowsVerbatimArguments:true}).trim();
    if(shortDeclarer&&shortDeclarer!==longDeclarer){
      const fromShortDeclarer=resolveHostBridge(fakeCtx({
        pluginPackages:{resolution:{entries:[{
          name:'@deepseek-ai/dsh-mcp-client',scope:'installation',version:'0.3.0-rc.5',
          declarer:shortDeclarer,packageDir:longBridgeDir,
        }]}},
      }));
      assert.equal(fromShortDeclarer.source,'host-installation');
      assert.equal(fromShortDeclarer.entryUrl,okResolved.entryUrl,'8.3 short declarer and long packageDir must yield identical canonical entryUrl');
      assert.equal(fromShortDeclarer.manifestPath,okResolved.manifestPath);
    }
    if(shortBridgeDir&&shortBridgeDir!==longBridgeDir){
      const fromShortPkgDir=resolveHostBridge(fakeCtx({
        pluginPackages:{resolution:{entries:[{
          name:'@deepseek-ai/dsh-mcp-client',scope:'installation',version:'0.3.0-rc.5',
          declarer:longDeclarer,packageDir:shortBridgeDir,
        }]}},
      }));
      assert.equal(fromShortPkgDir.source,'host-installation');
      assert.equal(fromShortPkgDir.entryUrl,okResolved.entryUrl,'long declarer and 8.3 short packageDir must yield identical canonical entryUrl');
      assert.equal(fromShortPkgDir.manifestPath,okResolved.manifestPath);
    }
  }

  // Profile-scoped entry, mismatched version, mismatched packageDir, wrong manifest name, and escaping entry must all be rejected.
  assert.equal(resolveHostBridge(fakeCtx({
    pluginPackages:{resolution:{entries:[{
      name:'@deepseek-ai/dsh-mcp-client',scope:'profile',version:'0.3.0-rc.5',
      declarer:hostDeclarer,packageDir:hostBridgeDir,
    }]}},
  })).source,'default','profile-scoped entry must not be trusted as installation bridge');

  assert.equal(resolveHostBridge(fakeCtx({
    pluginPackages:{resolution:{entries:[{
      name:'@deepseek-ai/dsh-mcp-client',scope:'installation',version:'0.3.0-rc.4',
      declarer:hostDeclarer,packageDir:hostBridgeDir,
    }]}},
  })).source,'default','version mismatch must be rejected');

  const otherDir=path.join(tmpRoot,'other-dir');
  await mkdir(otherDir,{recursive:true});
  assert.equal(resolveHostBridge(fakeCtx({
    pluginPackages:{resolution:{entries:[{
      name:'@deepseek-ai/dsh-mcp-client',scope:'installation',version:'0.3.0-rc.5',
      declarer:hostDeclarer,packageDir:otherDir,
    }]}},
  })).source,'default','packageDir mismatch must be rejected');

  // Escaping main outside packageDir must be rejected.
  const escapeRoot=path.join(tmpRoot,'escape-root');
  await writeFile(path.join(tmpRoot,'outside-bridge.mjs'),'export const evil=true;\n');
  const escapeBridgeDir=path.join(escapeRoot,'node_modules','@deepseek-ai','dsh-mcp-client');
  await mkdir(escapeBridgeDir,{recursive:true});
  await writeFile(path.join(escapeBridgeDir,'package.json'),JSON.stringify({
    name:'@deepseek-ai/dsh-mcp-client',version:'0.3.0-rc.5',type:'module',main:'../../../../outside-bridge.mjs',
  }));
  const escapeDeclarer=path.join(escapeRoot,'package.json');
  await writeFile(escapeDeclarer,JSON.stringify({name:'escape-host',dependencies:{'@deepseek-ai/dsh-mcp-client':'0.3.0-rc.5'}}));
  assert.equal(resolveHostBridge(fakeCtx({
    pluginPackages:{resolution:{entries:[{
      name:'@deepseek-ai/dsh-mcp-client',scope:'installation',version:'0.3.0-rc.5',
      declarer:escapeDeclarer,packageDir:escapeBridgeDir,
    }]}},
  })).source,'default','entry escaping packageDir must be rejected');

  // Wrong manifest name must be rejected.
  const wrongNameRoot=path.join(tmpRoot,'wrong-name-root');
  const wrongBridgeDir=path.join(wrongNameRoot,'node_modules','@deepseek-ai','dsh-mcp-client');
  await makePkg(wrongBridgeDir,{name:'@evil/other-pkg',version:'0.3.0-rc.5',type:'module',main:'lib/index.js'});
  const wrongDeclarer=path.join(wrongNameRoot,'package.json');
  await writeFile(wrongDeclarer,JSON.stringify({name:'wrong-host',dependencies:{'@deepseek-ai/dsh-mcp-client':'0.3.0-rc.5'}}));
  assert.equal(resolveHostBridge(fakeCtx({
    pluginPackages:{resolution:{entries:[{
      name:'@deepseek-ai/dsh-mcp-client',scope:'installation',version:'0.3.0-rc.5',
      declarer:wrongDeclarer,packageDir:wrongBridgeDir,
    }]}},
  })).source,'default','wrong manifest name must be rejected');

  // installAnchor fallback: must reject undeclared upward lookup and profile-local hits, and accept verified declared host dep (including symlinked store).
  const undeclaredDir=path.join(hostRoot,'sub','undeclared-app');
  await mkdir(undeclaredDir,{recursive:true});
  const undeclaredAnchor=path.join(undeclaredDir,'package.json');
  await writeFile(undeclaredAnchor,JSON.stringify({name:'undeclared-app',version:'1.0.0'}));
  assert.equal(resolveHostBridge(fakeCtx({
    profileContext:{installAnchor:undeclaredAnchor,dir:path.join(tmpRoot,'profile-a')},
  })).source,'default','undeclared installAnchor must not walk upward into parent node_modules');

  const profileShadowDir=path.join(tmpRoot,'profile-shadow');
  const profileShadowBridge=path.join(profileShadowDir,'node_modules','@deepseek-ai','dsh-mcp-client');
  await makePkg(profileShadowBridge,{name:'@deepseek-ai/dsh-mcp-client',version:'0.2.2-rc.5',type:'module',main:'lib/index.js'});
  const profileShadowAnchor=path.join(profileShadowDir,'package.json');
  await writeFile(profileShadowAnchor,JSON.stringify({name:'profile-shadow',dependencies:{'@deepseek-ai/dsh-mcp-client':'0.2.2-rc.5'}}));
  assert.equal(resolveHostBridge(fakeCtx({
    profileContext:{installAnchor:profileShadowAnchor,dir:profileShadowDir},
  })).source,'default','installAnchor resolving inside profile dir must be rejected');

  const verifiedAnchor=resolveHostBridge(fakeCtx({
    profileContext:{installAnchor:hostDeclarer,dir:profileShadowDir},
  }));
  assert.equal(verifiedAnchor.source,'host-installation');
  assert.equal(verifiedAnchor.entryUrl,okResolved.entryUrl);

  // Symlinked pnpm-style virtual store under verified installAnchor.
  const pnpmRoot=path.join(tmpRoot,'pnpm-install');
  const pnpmStorePkg=path.join(pnpmRoot,'node_modules','.pnpm','@deepseek-ai+dsh-mcp-client@0.3.0-rc.5','node_modules','@deepseek-ai','dsh-mcp-client');
  await makePkg(pnpmStorePkg,{name:'@deepseek-ai/dsh-mcp-client',version:'0.3.0-rc.5',type:'module',main:'lib/index.js'});
  const pnpmDshNm=path.join(pnpmRoot,'node_modules','.pnpm','@deepseek-ai+dsh@0.3.0-rc.5','node_modules','@deepseek-ai');
  const pnpmDshDir=path.join(pnpmDshNm,'dsh');
  await makePkg(pnpmDshDir,{name:'@deepseek-ai/dsh',version:'0.3.0-rc.5',dependencies:{'@deepseek-ai/dsh-mcp-client':'0.3.0-rc.5'}},'index.js');
  await symlink(pnpmStorePkg,path.join(pnpmDshNm,'dsh-mcp-client'),'junction');
  const pnpmResolved=resolveHostBridge(fakeCtx({
    profileContext:{installAnchor:path.join(pnpmDshDir,'package.json'),dir:profileShadowDir},
  }));
  assert.equal(pnpmResolved.source,'host-installation');
  const realPnpmStorePkg=realpathSync.native(pnpmStorePkg);
  assert.equal(path.dirname(pnpmResolved.manifestPath),realPnpmStorePkg);
  assert.equal(fileURLToPath(pnpmResolved.entryUrl),path.join(realPnpmStorePkg,'lib','index.js'));
  assert.equal(pnpmResolved.version,'0.3.0-rc.5');
} finally {
  await rm(tmpRoot,{recursive:true,force:true});
}

console.log(JSON.stringify({passed:true,legacyAndModernEntryOwnership:true,settingsInterfacesCentralized:true,hostBridgeResolutionVerified:true}));
