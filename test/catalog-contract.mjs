import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {TOOL_CATALOG,TOOL_NAMES,LITE_TOOL_NAMES,DESKTOP_ONLY_TOOLS,BROWSER_CAPABLE_TOOLS,INPUT_ACTIONS,isBrowserCall,isQuietCall,isToolAvailableForComponents,toolAnnotations} from '../mcp/catalog.mjs';
import {McpTestClient} from './mcp-test-client.mjs';
assert.equal(TOOL_NAMES.length,26);assert.equal(new Set(TOOL_NAMES).size,26);assert.equal(LITE_TOOL_NAMES.length,12);
assert.equal(DESKTOP_ONLY_TOOLS.size,3);assert.equal(BROWSER_CAPABLE_TOOLS.size,22);
assert.equal(isToolAvailableForComponents('launch_app',{computerUseEnabled:false,browserEnabled:true}),false);
assert.equal(isToolAvailableForComponents('set_value',{computerUseEnabled:false,browserEnabled:true}),true);
assert.equal(isToolAvailableForComponents('set_value',{computerUseEnabled:false,browserEnabled:false}),false);
assert.equal(isToolAvailableForComponents('tools',{computerUseEnabled:false,browserEnabled:false}),true);
assert(LITE_TOOL_NAMES.includes('screenshot'));
const backend=await readFile(new URL('../scripts/windows-uia.ps1',import.meta.url),'utf8');
const guard=backend.match(/if \(\$Action -in @\(([^)]+)\) -or \(Get-Prop \$inputObject 'activate' \$false\)\) \{\s+\$inputLease = Enter-DesktopInput/);
assert(guard,'Find the native input guard action list');
assert.deepEqual(guard[1].split(',').map(x=>x.trim().replaceAll("'",'')).sort(),[...INPUT_ACTIONS,'launch_app'].sort());
const cases=[
 ['click',{elementId:'uia:rt:1-2'},true],['click',{x:1,y:2},false],
 ['click',{elementId:'uia:rt:1-2',dispatch:'foreground'},false],
 ['click',{elementId:'t123:1'},true],['snapshot',{},true],['snapshot',{activate:true},false],
 ['launch_app',{target:'app.exe'},true],['launch_app',{target:'app.lnk'},false],
 ['launch_app',{target:'app.exe',arguments:'arg'},false],['type_text',{method:'clipboard'},false],
 ['batch',{experience:{operation:'list'}},true],
 ['batch',{recipe:{op:'list'}},true],
 ['batch',{experience:{operation:'list'},recipe:{op:'list'}},true],
 ['batch',{testCase:{operation:'list'}},true],
 ['batch',{steps:[{action:'set_value',arguments:{elementId:'new-tab',value:'https://example.test'}}]},true],
 ['batch',{nativeWindowHandle:42,steps:[{action:'click',arguments:{elementId:'uia:rt:1'}}]},true],
 ['batch',{nativeWindowHandle:42,steps:[{action:'click',target:{name:'Start Date',controlType:'Button'}},{action:'wait',arguments:{ms:200}}]},true],
 ['batch',{nativeWindowHandle:42,steps:[{action:'click',arguments:{target:{name:'Start Date',controlType:'Button'}}},{action:'wait',arguments:{ms:200}}]},true],
 ['batch',{nativeWindowHandle:42,steps:[{action:'click',arguments:{target:{name:'Start Date',controlType:'Button'},dispatch:'foreground'}}]},false],
 ['batch',{nativeWindowHandle:42,steps:[{action:'set_value',arguments:{target:{name:'Search'},value:'hello'}}]},true],
 ['batch',{nativeWindowHandle:42,steps:[{action:'set_value',arguments:{target:{name:'Search'},value:'hello',commit:'enter'}}]},false],
 ['batch',{nativeWindowHandle:42,steps:[{action:'scroll_until',containerElementId:'uia:rt:1-2',find:{name:'Row 42'}}]},true],
 ['batch',{nativeWindowHandle:42,steps:[{action:'scroll_until',arguments:{containerElementId:'uia:rt:1-2',find:{name:'Row 42'}}}]},true],
 ['batch',{nativeWindowHandle:42,steps:[{action:'scroll_until',arguments:{containerElementId:'uia:rt:1-2',activate:true,find:{name:'Row 42'}}}]},false],
 ['batch',{nativeWindowHandle:42,steps:[{action:'scroll_until',find:{name:'Row 42'}}]},false],
 ['batch',{nativeWindowHandle:42,steps:[{action:'scroll_until',target:{name:'Row 42'}}]},false],
 ['batch',{browserTab:'t1',steps:[{action:'scroll_until',find:{text:'ROW-095'}}]},true],
 ['batch',{steps:[{action:'scroll_until',containerElementId:'t1:42',find:{text:'ROW-095'}}]},true],
 ['batch',{steps:[{action:'scroll_until',arguments:{containerElementId:'t1:42',find:{text:'ROW-095'}}}]},true],
 ['batch',{steps:[{action:'scroll_until',arguments:{containerElementId:'$alias:pop:42',find:{text:'ROW-095'}}}]},true],
 ['scroll_until',{containerElementId:'uia:rt:1-2'},true],
 ['scroll_until',{containerElementId:'t1:42'},true],
 ['scroll_until',{find:{name:'Row 42'}},false],
 ['batch',{nativeWindowHandle:42,steps:[{action:'click',arguments:{x:100,y:200}}]},false],
 ['batch',{nativeWindowHandle:42,steps:[{action:'backtrack',backtrack:{steps:1}}]},false]
];
for(const [name,args,want]of cases)assert.equal(isQuietCall(name,args),want,`${name} ${JSON.stringify(args)}`);
assert.equal(isBrowserCall({containerElementId:'t1:42'}),true);
assert.equal(isBrowserCall({containerElementId:'$alias:pop:42'}),true);
assert.equal(isBrowserCall({containerElementId:'uia:rt:1-2'}),false);
for(const mode of ['full','lite']){
 const env={...process.env,NODE_ENV:'test',WCU_TEST_NO_TAKEOVER:'1',WCU_TOOL_MODE:mode};delete env.WCU_ENABLED_TOOLS;
 const client=new McpTestClient(process.execPath,[path.resolve(import.meta.dirname,'../mcp/server.mjs')],{env});
 try{
  await client.init();const {tools}=await client.request('tools/list');
  assert.deepEqual(tools.map(x=>x.name.slice('windows_computer_use_'.length)).sort(),[...(mode==='full'?TOOL_NAMES:LITE_TOOL_NAMES)].sort());
  for(const tool of tools){
   assert.deepEqual(tool.annotations,toolAnnotations(tool.name));
   assert.equal(tool.annotations.readOnlyHint,TOOL_CATALOG.find(x=>tool.name.endsWith('_'+x.name)).readOnly===true);
  }
 }finally{client.close()}
}
console.log(JSON.stringify({passed:true,tools:26,lite:12,oneActionCatalog:true,nativeActionParity:true,annotations:true,classificationCases:cases.length}));
