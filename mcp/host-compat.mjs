// Host-version differences used by the Node adapter belong here. The browser
// client's save transports are centralized in client.js/savePatch.
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const bridgePackage='@deepseek-ai/dsh-mcp-client/package.json';
export const testedBridges=new Set(['0.1.0-rc.6','0.1.0-rc.7','0.2.1-rc.2','0.2.2-rc.1','0.2.2-rc.3','0.2.2-rc.5','0.2.2','0.3.0-alpha.1','0.3.0-rc.2','0.3.0-rc.3','0.3.0-rc.4','0.3.0-rc.5','0.3.0']);
export const isTestedBridgeVersion=version=>typeof version==='string'&&testedBridges.has(version);
export const settingsMode=service=>typeof service?.register==='function'?'namespace':'entry';
export const profileFiber=entry=>entry?.fiber?.ctx?.fiber??entry?.fiber;
export const findOwnEntry=(entries,fiber)=>entries.find(entry=>entry===fiber.entry)??entries.find(entry=>profileFiber(entry)===fiber);
export function bridgeSupport(versionOverride){
  let version=typeof versionOverride==='string'?versionOverride:'unknown';
  const peerMismatches=[];
  if(typeof versionOverride!=='string'){
    try {
      const manifest=require(bridgePackage);
      version=manifest.version;
      const bridgeRequire=createRequire(require.resolve(bridgePackage));
      for(const [name,expected] of Object.entries(manifest.peerDependencies??{})){
        // Report only declared exact DSH versions and observed mismatches.
        if(!name.startsWith('@deepseek-ai/dsh-')||!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(expected))continue;
        try {
          const actual=bridgeRequire(name+'/package.json').version;
          if(typeof actual==='string'&&actual!==expected)peerMismatches.push({name:name.slice('@deepseek-ai/'.length),expected,actual});
        } catch {}
      }
    } catch {}
  }
  return {version,tested:isTestedBridgeVersion(version),legacyApprovalUiUnverified:/^0\.1\./.test(version),peerMismatches};
}

// Native tool registries replaced schemas() in DSH 0.3.
export function hostTools(tools,scope){
  return typeof tools?.schemas==='function'?tools.schemas(scope):tools?.getAll?.(scope);
}

export function bridgeDiagnostics(bridge, connection, tools, configuredToolCount, peerMismatches){
  let status, registeredToolCount;
  try { if(connection)status=bridge.connectionStatusOf?.(connection)?.current(); } catch {}
  try {
    const schemas=hostTools(tools);
    if(Array.isArray(schemas))registeredToolCount=schemas.filter(tool=>tool?.name?.startsWith('mcp__wincu__')).length;
  } catch {}
  return {
    configuredToolCount, registeredToolCount,
    state:status?.state??'unavailable', bridgeToolCount:status?.toolCount,
    ...(typeof status?.reason==='string'?{reason:status.reason}:{}),
    ...(typeof status?.lastError==='string'?{lastError:status.lastError}:{}),
    ...(peerMismatches.length?{peerMismatches}:{}),
  };
}
