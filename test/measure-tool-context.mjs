import {readFile,writeFile} from 'node:fs/promises';import {McpTestClient} from './mcp-test-client.mjs';import path from 'node:path';
const version=JSON.parse(await readFile(new URL('../package.json',import.meta.url))).version,modes=[],componentModes=[];
const measure=async(label,extraEnv)=>{
 const env={...process.env,WCU_SETTINGS_JSON:'{}',...extraEnv};delete env.WCU_ENABLED_TOOLS;
 const client=new McpTestClient(process.execPath,[path.resolve(import.meta.dirname,'../mcp/server.mjs')],{env});
 try{const init=await client.init(),{tools}=await client.request('tools/list'),serialized=JSON.stringify({tools});return {mode:label,tools:tools.length,utf16CodeUnits:serialized.length,utf8Bytes:Buffer.byteLength(serialized),instructionsUtf16CodeUnits:(init.instructions??'').length};}finally{client.close();}
};
for(const mode of ['full','lite','lazy'])modes.push(await measure(mode,{WCU_TOOL_MODE:mode,WCU_COMPUTER_USE_ENABLED:'1',WCU_BROWSER_ENABLED:'1'}));
for(const [label,extraEnv] of [
 ['browserOnly',{WCU_TOOL_MODE:'full',WCU_COMPUTER_USE_ENABLED:'0',WCU_BROWSER_ENABLED:'1',WCU_SETTINGS_JSON:JSON.stringify({computerUseEnabled:false,browserEnabled:true})}],
 ['browserOnlyLazy',{WCU_TOOL_MODE:'lazy',WCU_COMPUTER_USE_ENABLED:'0',WCU_BROWSER_ENABLED:'1',WCU_SETTINGS_JSON:JSON.stringify({computerUseEnabled:false,browserEnabled:true})}],
 ['desktopOnly',{WCU_TOOL_MODE:'full',WCU_COMPUTER_USE_ENABLED:'1',WCU_BROWSER_ENABLED:'0',WCU_SETTINGS_JSON:JSON.stringify({computerUseEnabled:true,browserEnabled:false})}],
 ['disabled',{WCU_TOOL_MODE:'full',WCU_COMPUTER_USE_ENABLED:'0',WCU_BROWSER_ENABLED:'0',WCU_SETTINGS_JSON:JSON.stringify({computerUseEnabled:false,browserEnabled:false})}]
])componentModes.push(await measure(label,extraEnv));
const report={version,measurement:'JSON.stringify({tools: tools/list.tools}); instructions measured separately; no token estimate',modes,componentModes};
if(process.argv.includes('--write'))await writeFile(new URL('../docs/tool-context-sizes.json',import.meta.url),JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report,null,2));
