import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import semver from 'semver';
import { createNpmUpdateHandler, NPM_UPDATE_ROUTE } from '../mcp/npm-update.mjs';

const name = 'dsh-computer-use-win', old = '1.0.0', target = '1.0.1';
const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'wcu-npm-update-')));
const root = path.join(dir, 'node_modules', name);
const profileManifest = path.join(dir, 'package.json');
const manifest = { name, version:target, main:'index.js', dsh:{ bundle:{ patch:'./cordis.patch.yml' } } };
const put = (file, value) => writeFileSync(file, JSON.stringify(value));
mkdirSync(root, { recursive:true });
put(profileManifest, { name:'local-update-test', private:true, dependencies:{ [name]:old }, dsh:{ profile:{ bundles:[name] } } });
put(path.join(root,'package.json'), { ...manifest, version:old });
writeFileSync(path.join(dir,'pnpm-workspace.yaml'), 'nodeLinker: hoisted\n');
const profile = { name:'desktop', dir, installAnchor:process.env.WCU_TEST_DSH_ANCHOR ?? profileManifest,
  packageManager:{ command:process.execPath, args:[], env:{} } };
const pnpm = process.env.WCU_TEST_PNPM_ENTRY;
if (pnpm) {
  assert.ok(process.env.WCU_TEST_DSH_ANCHOR, 'Set WCU_TEST_DSH_ANCHOR to the DSH host anchor when testing its pnpm.');
  profile.packageManager.args = [pnpm, '--config.minimumReleaseAge=0', '--store-dir='+path.join(dir,'store')];
}
let address, handler;
const releases = new Map();
const registryReads = [];
const server = createServer((req, res) => {
  if (req.url.startsWith(NPM_UPDATE_ROUTE)) return void handler(req, res);
  if (req.url.endsWith('/latest')) registryReads.push(req.url);
  if (req.url.startsWith('/rate-limited/')) { res.writeHead(429); return res.end(); }
  if (req.url.startsWith('/html-200/')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html><body>Proxy Error</body></html>'); }
  if (req.url.startsWith('/bad-json-200/')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('null'); }
  const archive = [...releases.values()].find(release=>req.url===new URL(release.metadata.dist.tarball).pathname);
  if (archive) return res.end(archive.bytes);
  const published = releases.get(manifest.version)?.metadata ?? manifest;
  res.setHeader('content-type','application/json');
  if (req.url === '/' + name + '/latest') return res.end(JSON.stringify(published));
  if (req.url === '/' + name) return res.end(JSON.stringify({name, 'dist-tags':{latest:published.version},
    versions:Object.fromEntries([...releases].map(([version,release])=>[version,release.metadata])),
    time:Object.fromEntries([...releases].map(([version,release])=>[version,release.at]))}));
  res.writeHead(404); res.end('{}');
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
address = 'http://127.0.0.1:'+server.address().port;
const url=address+NPM_UPDATE_ROUTE;
const headers={'x-wcu-request':'1'};
const start=(version=target)=>fetch(url+'?version='+version,{method:'POST',headers});
async function done(id) {
  const deadline=Date.now()+90000;
  while(Date.now()<deadline) {
    const {operation}=await (await fetch(url+'?operationId='+id,{headers})).json();
    if(operation.state!=='running')return operation;
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  throw new Error('Update timed out');
}
const calls=[];
const fakeRun=async (_profile,args) => {
  calls.push(args);
  if(args[0]==='add'){
    put(path.join(root,'package.json'),manifest);
    const current=JSON.parse(readFileSync(profileManifest));current.dependencies[name]=target;put(profileManifest,current);
  }
};
const make=(overrides={})=>createNpmUpdateHandler({ getProfile:()=>profile,root,registry:address,
  loadHost:async()=>({semver,compatible:()=>true,withFileLock:(_file,fn)=>fn()}),run:fakeRun,...overrides });
function publishFixture(version) {
  manifest.version=version;
  const source=path.join(dir,'build','package');
  mkdirSync(source,{recursive:true});
  put(path.join(source,'package.json'),manifest);
  writeFileSync(path.join(source,'index.js'),'module.exports = 1;');
  writeFileSync(path.join(source,'cordis.patch.yml'),'[]\n');
  const file=path.join(dir, version+'.tgz');
  assert.equal(spawnSync('tar.exe',['-czf',file,'-C',path.dirname(source),'package'],{windowsHide:true}).status,0);
  const bytes=readFileSync(file);
  const dist={tarball:address+'/'+name+'/-/'+version+'.tgz',integrity:'sha512-'+createHash('sha512').update(bytes).digest('base64')};
  releases.set(version,{bytes,metadata:{...manifest,dist},at:new Date().toISOString()});
}
try {
  handler=make();
  assert.equal((await fetch(url)).status,403);
  assert.equal((await fetch(url+'?version=0.9.0',{method:'POST',headers})).status,400);
  // A working copy stays the developer's; a package file (a test build) updates from npm.
  const linked=JSON.parse(readFileSync(profileManifest));linked.dependencies[name]='file:../checkout';put(profileManifest,linked);
  assert.equal((await start()).status,404);
  linked.dependencies[name]='file:D:/Downloads/'+name+'-'+old+'-local.1.tgz';put(profileManifest,linked);
  // Local scope is optional. An absent UI, oversized file or unreadable host
  // cannot turn a successful package check into an error.
  const describe=async()=>(await (await fetch(url,{headers})).json()).package;
  const {dshVersion,...basic}=await describe();
  assert.deepEqual(basic,{source:'npm',installedVersion:old,runningVersion:old,profile:'desktop'});
  if(dshVersion!==undefined)assert.match(dshVersion,/^\d+\.\d+\.\d+/);
  const anchor=path.join(dir,'host','package.json');
  const hostDir=path.join(dir,'host','node_modules','@deepseek-ai','dsh');
  mkdirSync(hostDir,{recursive:true});
  put(path.join(hostDir,'package.json'),{name:'@deepseek-ai/dsh',version:'0.4.0-rc.2'});
  handler=make({getProfile:()=>({...profile,installAnchor:anchor})});
  const client=path.join(root,'mcp','client.js');
  mkdirSync(path.dirname(client),{recursive:true});
  for(const text of ['first','changed copy']){
    writeFileSync(client,text);
    assert.deepEqual(await describe(),{...basic,dshVersion:'0.4.0-rc.2',clientSha256:createHash('sha256').update(text).digest('hex')});
  }
  writeFileSync(client,Buffer.alloc(4*1024*1024+1));
  assert.deepEqual(await describe(),{...basic,dshVersion:'0.4.0-rc.2'});
  unlinkSync(client);
  linked.dependencies[name]=old;put(profileManifest,linked);
  handler=make({loadHost:async()=>({semver,compatible:()=>false})});
  const incompatible=await (await start()).json();
  assert.equal((await done(incompatible.operation.operationId)).failure.code,'INCOMPATIBLE_HOST');
  assert.equal(calls.length,0);
  let began;
  const downloading=new Promise(resolve=>{began=resolve;});
  handler=make({run:async (_profile,_args,{signal})=>{began(); await once(signal,'abort');}});
  assert.equal(handler.busy(),false,'No update runs before one is started');
  const stopped=await (await start()).json();
  await downloading;
  // The folder check (update-guard) asks this while an update runs.
  assert.equal(handler.busy(),true,'A running update says so');
  assert.equal((await start()).status,409);
  assert.equal((await fetch(url+'?cancel=1&operationId='+stopped.operation.operationId,{method:'POST',headers})).status,200);
  assert.equal((await done(stopped.operation.operationId)).state,'cancelled');
  assert.equal(handler.busy(),false,'A finished update no longer counts as running');
  assert.equal(JSON.parse(readFileSync(path.join(root,'package.json'))).version,old);
  for (const [overrides, code] of [
    [{agentsRunning:()=>true}, 'AGENTS_RUNNING'],
    [{probe:async()=>({ready:false})}, 'UPDATE_LOCKED'],
  ]) {
    handler=make({...overrides,run:async (_profile,args)=>assert.equal(args[0],'store')});
    const attempt=await (await start()).json();
    assert.equal((await done(attempt.operation.operationId)).failure.code,code);
  }
  const marker=path.join(root,'old.txt');
  const policy=path.join(dir,'pnpm-workspace.yaml');
  const lock=path.join(dir,'pnpm-lock.yaml');
  writeFileSync(marker,'original package contents');
  const files=[marker,path.join(root,'package.json'),profileManifest,policy];
  const dependency=path.join(dir,'node_modules','rollback-dependency');
  const internalLock=path.join(dir,'node_modules','.pnpm','lock.yaml');
  mkdirSync(dependency,{recursive:true});
  mkdirSync(path.dirname(internalLock),{recursive:true});
  const entry=path.join(dependency,'index.js');
  writeFileSync(entry,'module.exports = 42;');
  writeFileSync(internalLock,'old installed state');
  const added=path.join(dependency,'new-only.js');
  const asset=path.join(dependency,'large.bin'), originalAsset=Buffer.alloc(150000,42);
  writeFileSync(asset,originalAsset);
  const original=files.map(file=>readFileSync(file));
  handler=make({run:async (_profile,args)=>{
    if(args[0]!=='add')return;
    unlinkSync(marker);
    for(const file of files.slice(1))writeFileSync(file,'partially replaced');
    writeFileSync(lock,'incomplete transaction');
    writeFileSync(internalLock,'new installed state');
    writeFileSync(entry,'throw Error("new dependency");');
    writeFileSync(added,'new file');
    writeFileSync(asset,Buffer.alloc(originalAsset.length,23));
    throw new Error('simulated linking failure');
  }});
  const broken=await (await start()).json();
  assert.equal((await done(broken.operation.operationId)).state,'failed');
  for(const [i,file] of files.entries())assert.deepEqual(readFileSync(file),original[i]);
  assert.equal(existsSync(lock),false);
  assert.equal(existsSync(added),false);
  assert.deepEqual(readFileSync(asset),originalAsset);
  assert.equal(readFileSync(internalLock,'utf8'),'old installed state');
  assert.equal(spawnSync(process.execPath,['-p','require("./node_modules/rollback-dependency")'],{cwd:dir,windowsHide:true,encoding:'utf8'}).stdout.trim(),'42');
  // The mock lock is deliberately not a pnpm file. Let the real-pnpm case below create its own.
  unlinkSync(internalLock);
  assert.ok(!readdirSync(dir).some(item=>item.startsWith('.wcu-update-')));
  handler=make({registries:[address+'/not-found',address]});
  registryReads.length=0;
  const absent=await (await start()).json();
  assert.equal((await done(absent.operation.operationId)).failure.code,'NPM_CHECK_FAILED');
  assert.deepEqual(registryReads,['/not-found/'+name+'/latest']);
  // HTTP 200 non-JSON / non-object responses (e.g. corporate proxy HTML error page) must fall through to subsequent mirrors.
  handler=make({registries:[address+'/html-200',address+'/bad-json-200']});
  registryReads.length=0;
  const nonJsonAll=await (await start()).json();
  assert.equal((await done(nonJsonAll.operation.operationId)).failure.code,'NPM_CHECK_FAILED');
  assert.deepEqual(registryReads,['/html-200/'+name+'/latest','/bad-json-200/'+name+'/latest']);
  const mirrors=[address+'/rate-limited',address+'/html-200',address];
  if(pnpm){
    publishFixture(target);
    handler=make({registries:mirrors,run:undefined,loadHost:undefined});
  }else handler=make({registries:mirrors});
  registryReads.length=0;
  const started=await start();
  assert.equal(started.status,202);
  const result=await done((await started.json()).operation.operationId);
  assert.equal(result.state,'succeeded',JSON.stringify(result));
  assert.deepEqual(registryReads.slice(0,3),['/rate-limited/'+name+'/latest','/html-200/'+name+'/latest','/'+name+'/latest']);
  if(!pnpm)assert.ok(calls.slice(-2).every(args=>args.includes('--registry='+address)));
  assert.equal(handler.busy(),false,'A succeeded update no longer counts as running');
  assert.equal(result.installedVersion,target);
  assert.equal(result.outcome.restartRequired,true);
  const descriptor=(await (await fetch(url,{headers})).json()).package;
  assert.deepEqual(descriptor,{source:'npm',installedVersion:target,runningVersion:old,profile:'desktop'});
  const landed=JSON.parse(readFileSync(profileManifest));
  assert.equal(landed.dependencies[name],target);
  assert.deepEqual(landed.dsh.profile.bundles,[name]);
  if(pnpm) {
    const lock=readFileSync(path.join(dir,'pnpm-lock.yaml'),'utf8');
    assert.ok(lock.includes(name+'@'+target) && lock.includes('  .:'));
    const workspace=readFileSync(path.join(dir,'pnpm-workspace.yaml'),'utf8');
    assert.equal(workspace,original[3].toString(),'DSH supplies the policy for this operation without editing profile policy');
    publishFixture('1.0.2');
    const next=await (await start('1.0.2')).json();
    const second=await done(next.operation.operationId);
    assert.equal(second.state,'succeeded',JSON.stringify(second));
    // A subsequent host operation must accept the lockfile even on release day.
    await promisify(execFile)(profile.packageManager.command,[...profile.packageManager.args,'install','--registry='+address,'--offline','--frozen-lockfile','--ignore-scripts'],{cwd:dir,windowsHide:true,timeout:30000});
    assert.deepEqual(readFileSync(policy),original[3]);
  }
  console.log(JSON.stringify({passed:true, realPnpm:Boolean(pnpm), releases:pnpm?[target,'1.0.2']:[target], frozenLockfile:Boolean(pnpm), rollbackVerified:true, profile:dir}));
}finally{
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
}
