import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import semver from 'semver';

const pkg=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'));
const lock=JSON.parse(await readFile(new URL('../package-lock.json',import.meta.url),'utf8'));
for(const key of ['version','engines','peerDependencies','peerDependenciesMeta']){
  assert.deepEqual(lock.packages[''][key],pkg[key],'Lockfile drift: '+key);
}
assert.equal(lock.version,pkg.version);

// DSH controls runtime admission. npm must accept the host's own prerelease
// packages without installing a second copy of the bridge or schema runtime.
for(const peer of ['@deepseek-ai/dsh-mcp-client','@deepseek-ai/schemastery']){
  assert.equal(pkg.peerDependencies[peer],'*',peer);
  assert.equal(pkg.peerDependenciesMeta[peer].optional,true,peer);
  assert.equal(pkg.dependencies?.[peer],undefined,peer);
}
const supported=['0.1.0-rc.2','0.1.0-rc.6','0.1.0-rc.7','0.1.5','0.1.7','0.2.0-rc.2','0.2.1-rc.2',
  '0.2.2-rc.1','0.2.2-rc.3','0.2.2-rc.5','0.2.2','0.3.0-alpha.1','0.3.0-rc.2','0.3.0-rc.3','0.3.0-rc.4','0.3.0-rc.5','0.3.0','0.4.0-alpha.1','0.4.0-rc.1','0.4.0-rc.2','1.0.0-rc.1','1.0.0'];
const rejected=['0.0.9','0.0.99-rc.1'];
const modules=process.argv[2];
let evaluate,host;
if(modules){
  const require=createRequire(path.resolve(modules,'../package.json'));
  host=require('@deepseek-ai/dsh-app-boot/package.json').version;
  ({evaluatePluginCompatibility:evaluate}=await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot'))));
  // Legacy 0.1 fixtures predate the plugin manager.
  if(!host.startsWith('0.1.'))assert.equal(typeof evaluate,'function',host);
}
for(const version of [...supported,...rejected]){
  const allowed=supported.includes(version);
  assert.equal(semver.satisfies(version,pkg.engines.dsh,{includePrerelease:true}),allowed,version);
  if(evaluate){
    const issue=evaluate(pkg,{},version);
    if(allowed)assert.equal(issue,undefined,version);
    else assert.deepEqual(issue?.requirements,{'engines.dsh':pkg.engines.dsh},version);
  }
}
console.log(JSON.stringify({passed:true,host,realEvaluator:Boolean(evaluate),dsh:pkg.engines.dsh,lockAligned:true}));
