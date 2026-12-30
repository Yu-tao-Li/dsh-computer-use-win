// CI-only isolated host installation. Never edits an existing profile.
import {mkdir,readdir,writeFile,readFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import path from 'node:path';
const [version,directory]=process.argv.slice(2);
// Keep the allowlist separate so adding a host preserves other versions' lock keys.
const versions=JSON.parse(await readFile(new URL('./host-fixture-versions.json',import.meta.url),'utf8'));
if(!Array.isArray(versions)||!versions.includes(version)||!directory||!path.isAbsolute(directory))throw new Error('Pass a supported exact host version and an absolute empty fixture directory');
const existing=await readdir(directory).catch(error=>{if(error.code!=='ENOENT')throw error;return [];});
if(existing.length)throw new Error('Refusing to overwrite an existing host fixture');
const response=await fetch(`https://registry.npmjs.org/@deepseek-ai%2Fdsh/${version}`);
if(!response.ok)throw new Error('Cannot read the exact host manifest: '+response.status);
const meta=await response.json();
// Pin same-version DSH packages and keep 0.1.x caret @deepseek-ai/* ranges on
// their original minor line so newer cordis/schemastery releases cannot drift
// into historical 0.1.0-rc fixtures.
const overrides=Object.fromEntries(Object.entries(meta.dependencies??{})
  .filter(([name,range])=>name.startsWith('@deepseek-ai/')&&(range.includes(version)||/^\^\d+\.\d+\.\d+/.test(range)))
  .map(([name,range])=>[name,range.includes(version)?version:'~'+range.slice(1)]));
if(version.startsWith('0.1.')&&!overrides['@deepseek-ai/schemastery'])overrides['@deepseek-ai/schemastery']='~3.18.1';
for(const name of ['dsh-tools','dsh-settings','dsh-mcp-client'])overrides['@deepseek-ai/'+name]=version;
await mkdir(directory,{recursive:true});
const dependencies={'@deepseek-ai/dsh':version};
// DSH 0.4 moved registration of synthetic agents out of the runtime.
if(version.startsWith('0.4.'))dependencies['@deepseek-ai/dsh-agent-loop-testkit']=version;
await writeFile(path.join(directory,'package.json'),JSON.stringify({private:true,description:'Isolated fixed-version host test fixture',dependencies,overrides},null,2)+'\n');
const npm=process.env.npm_execpath||path.join(path.dirname(process.execPath),'node_modules/npm/bin/npm-cli.js');
// Cache package-lock only, never node_modules or a user's profile. An invalid
// cached graph must fail npm ci rather than silently re-resolving dependencies.
const cache=process.env.WCU_FIXTURE_LOCK;
const lock=path.join(directory,'package-lock.json');
const cached=cache && await readFile(cache).catch(error=>{if(error.code!=='ENOENT')throw error;});
if(cached)await writeFile(lock,cached,{flag:'wx'});
const result=spawnSync(process.execPath,[npm,cached?'ci':'install','--prefix',directory,'--ignore-scripts','--no-audit','--no-fund'],{windowsHide:true,stdio:'inherit'});
if(result.error||result.status!==0)throw result.error??new Error('Host fixture install failed');
const require=createRequire(path.join(directory,'package.json'));
for(const name of ['dsh-tools','dsh-settings','dsh-mcp-client']){
  const installed=JSON.parse(await readFile(require.resolve('@deepseek-ai/'+name+'/package.json'),'utf8'));
  if(installed.version!==version)throw new Error('Host fixture drift: '+name+' '+installed.version);
}
const cordisVersion=JSON.parse(await readFile(require.resolve('@deepseek-ai/cordis/package.json'),'utf8')).version;
if(version.startsWith('0.1.')&&!cordisVersion.startsWith('4.0.'))throw new Error('Host fixture drift: cordis '+cordisVersion);
if(cache&&!cached)await writeFile(cache,await readFile(lock),{flag:'wx'});
console.log(JSON.stringify({passed:true,version,cordisVersion,modules:path.join(directory,'node_modules'),exactHostPackages:true}));
