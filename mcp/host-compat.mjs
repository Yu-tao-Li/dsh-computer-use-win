// Host-version differences used by the Node adapter belong here. The browser
// client's save transports are centralized in client.js/savePatch.
import {readFileSync,realpathSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const require=createRequire(import.meta.url);
const BRIDGE_PACKAGE_NAME='@deepseek-ai/dsh-mcp-client';
const bridgePackage=`${BRIDGE_PACKAGE_NAME}/package.json`;
export const testedBridges=new Set(['0.1.0-rc.6','0.1.0-rc.7','0.2.1-rc.2','0.2.2-rc.1','0.2.2-rc.3','0.2.2-rc.5','0.2.2','0.3.0-alpha.1','0.3.0-rc.2','0.3.0-rc.3','0.3.0-rc.4','0.3.0-rc.5','0.3.0','0.4.0-rc.1','0.4.0-rc.2']);
export const isTestedBridgeVersion=version=>typeof version==='string'&&testedBridges.has(version);
export const settingsMode=service=>typeof service?.register==='function'?'namespace':'entry';
export const profileFiber=entry=>entry?.fiber?.ctx?.fiber??entry?.fiber;
export const findOwnEntry=(entries,fiber)=>entries.find(entry=>entry===fiber.entry)??entries.find(entry=>profileFiber(entry)===fiber);

function canonicalPath(target){
  if(typeof target!=='string'||!target)return '';
  try { return typeof realpathSync.native==='function'?realpathSync.native(target):realpathSync(target); }
  catch {
    try { return realpathSync(target); }
    catch { return path.resolve(target); }
  }
}

function samePath(a,b){
  if(!a||!b)return false;
  return process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
}

function pathInsideDir(filePath,dirPath){
  if(!filePath||!dirPath)return false;
  const normFile=process.platform==='win32'?filePath.toLowerCase():filePath;
  const normDir=process.platform==='win32'?dirPath.toLowerCase():dirPath;
  const rel=path.relative(normDir,normFile);
  return Boolean(rel)&&!rel.startsWith('..')&&!path.isAbsolute(rel);
}

function installationRoots(anchorDir){
  const roots=[path.join(anchorDir,'node_modules')];
  const parent=path.dirname(anchorDir);
  const grandParent=path.dirname(parent);
  const hoisted=path.basename(parent)==='node_modules'
    ? parent
    : (path.basename(parent).startsWith('@')&&path.basename(grandParent)==='node_modules'?grandParent:'');
  if(hoisted){
    roots.push(hoisted);
    const pnpmStore=path.dirname(path.dirname(hoisted));
    if(path.basename(pnpmStore)==='.pnpm')roots.push(pnpmStore);
  }
  return roots;
}

function verifyResolvedBridge(anchor,{expectedDir,expectedVersion,allowedRoots,disallowedDir}={}){
  try {
    const hostRequire=createRequire(anchor);
    const rawManifest=hostRequire.resolve(bridgePackage);
    const manifestPath=canonicalPath(rawManifest);
    const entryPath=canonicalPath(hostRequire.resolve(BRIDGE_PACKAGE_NAME));
    const pkgDir=path.dirname(manifestPath);
    const lexicalScopeDir=canonicalPath(path.dirname(path.dirname(rawManifest)));
    if(expectedDir&&!samePath(pkgDir,canonicalPath(expectedDir)))return null;
    if(disallowedDir){
      const realDisallowed=canonicalPath(disallowedDir);
      if(pathInsideDir(lexicalScopeDir,realDisallowed)||pathInsideDir(manifestPath,realDisallowed))return null;
    }
    if(Array.isArray(allowedRoots)&&allowedRoots.length){
      const matchesRoot=root=>{
        const realRoot=canonicalPath(root);
        return pathInsideDir(lexicalScopeDir,realRoot)||pathInsideDir(manifestPath,realRoot);
      };
      if(!allowedRoots.some(matchesRoot))return null;
    }
    if(!pathInsideDir(entryPath,pkgDir))return null;
    const manifest=JSON.parse(readFileSync(manifestPath,'utf8'));
    if(manifest?.name!==BRIDGE_PACKAGE_NAME)return null;
    if(typeof expectedVersion==='string'&&expectedVersion&&manifest.version!==expectedVersion)return null;
    return {
      entryUrl:pathToFileURL(entryPath).href,
      manifestPath,
      version:typeof manifest.version==='string'?manifest.version:'unknown',
      source:'host-installation',
    };
  } catch {
    return null;
  }
}

// Prefer the running DSH installation's verified bridge so a stale profile-local
// copy (e.g. 0.2.2-rc.5 left after upgrading to 0.3.0-rc.5) cannot shadow it.
export function resolveHostBridge(ctx){
  const entries=ctx?.get?.('pluginPackages')?.resolution?.entries;
  if(Array.isArray(entries)){
    const entry=entries.find(item=>item?.name===BRIDGE_PACKAGE_NAME&&item?.scope==='installation');
    if(typeof entry?.declarer==='string'&&entry.declarer&&typeof entry?.packageDir==='string'&&entry.packageDir){
      const resolved=verifyResolvedBridge(entry.declarer,{
        expectedDir:entry.packageDir,
        expectedVersion:entry.version,
      });
      if(resolved)return resolved;
    }
  }
  const profileContext=ctx?.get?.('profileContext');
  const installAnchor=profileContext?.installAnchor;
  if(typeof installAnchor==='string'&&installAnchor){
    try {
      const realAnchor=canonicalPath(installAnchor);
      const anchorManifest=JSON.parse(readFileSync(realAnchor,'utf8'));
      const declaredSpec=anchorManifest?.dependencies?.[BRIDGE_PACKAGE_NAME]??anchorManifest?.optionalDependencies?.[BRIDGE_PACKAGE_NAME];
      if(typeof declaredSpec==='string'&&declaredSpec){
        const anchorDir=path.dirname(realAnchor);
        const allowedRoots=installationRoots(anchorDir);
        const exactVersion=/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(declaredSpec)?declaredSpec:undefined;
        const resolved=verifyResolvedBridge(realAnchor,{
          expectedVersion:exactVersion,
          allowedRoots,
          disallowedDir:typeof profileContext?.dir==='string'&&profileContext.dir?profileContext.dir:undefined,
        });
        if(resolved)return resolved;
      }
    } catch {}
  }
  return {entryUrl:BRIDGE_PACKAGE_NAME,manifestPath:undefined,version:undefined,source:'default'};
}

export function classifyBridgeStartupError(error,peerMismatches=[]){
  const msg=String(error?.message??error??'');
  if(/cannot get property ["']root["'] without inject/i.test(msg)
    ||(Array.isArray(peerMismatches)&&peerMismatches.length>0&&/inject|cordis|weak\s*map|tools/i.test(msg))){
    return 'BRIDGE_HOST_ABI_MISMATCH';
  }
  if(error?.code==='ERR_MODULE_NOT_FOUND'||error?.code==='MODULE_NOT_FOUND')return 'BRIDGE_IMPORT_FAILED';
  return 'BRIDGE_STARTUP_FAILED';
}

export function bridgeSupport(versionOverride,manifestPathOverride){
  let version=typeof versionOverride==='string'?versionOverride:'unknown';
  const peerMismatches=[];
  if(typeof versionOverride!=='string'){
    try {
      const resolvedManifest=typeof manifestPathOverride==='string'&&manifestPathOverride
        ? canonicalPath(manifestPathOverride)
        : require.resolve(bridgePackage);
      const manifest=JSON.parse(readFileSync(resolvedManifest,'utf8'));
      version=manifest.version;
      const bridgeRequire=createRequire(resolvedManifest);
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

export function bridgeDiagnostics(bridge, connection, tools, configuredToolCount, peerMismatches, startupErrorCode){
  let status, registeredToolCount;
  try { if(connection)status=bridge.connectionStatusOf?.(connection)?.current(); } catch {}
  try {
    // DSH 0.3 PTC roots return only run_code from getAll(); count global registrations via names().known.
    if(typeof tools?.names==='function'){
      const known=tools.names()?.known;
      if(known&&typeof known[Symbol.iterator]==='function'){
        registeredToolCount=[...known].filter(name=>typeof name==='string'&&name.startsWith('mcp__wincu__')).length;
      }
    }
    if(registeredToolCount===undefined){
      const schemas=hostTools(tools);
      if(Array.isArray(schemas))registeredToolCount=schemas.filter(tool=>tool?.name?.startsWith('mcp__wincu__')).length;
    }
  } catch {}
  return {
    configuredToolCount, registeredToolCount,
    state:status?.state??'unavailable', bridgeToolCount:status?.toolCount,
    ...(typeof status?.reason==='string'?{reason:status.reason}:{}),
    ...(typeof status?.lastError==='string'?{lastError:status.lastError}:{}),
    ...(typeof startupErrorCode==='string'&&startupErrorCode?{startupErrorCode}:{}),
    ...(peerMismatches.length?{peerMismatches}:{}),
  };
}
