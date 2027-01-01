import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
const runner = 'test/run-tests.mjs';
const prefix = process.argv[2] === 'prefix';
let plan = execFileSync('git', ['show','HEAD:'+runner], {encoding:'utf8'});
const pos="const pos=bin.tasks.findIndex(t=>t.name===process.env.FOCUS_SUITE); if(pos<0) throw Error('missing focus suite');";
plan = plan.replace("tasks = bin.tasks;", pos+(prefix?"tasks=bin.tasks.slice(0,pos);":"tasks=[bin.tasks[pos]];"));
if(!prefix) plan=plan.replace('const attempts = process.env.CI ? 2 : 1;', 'const attempts = 1;').replace('const passed = result.status', "console.log((result.stdout||'').split(/\\r?\\n/).filter(s=>s.startsWith('DL@')).join('\\n'));const passed = result.status");
fs.writeFileSync(runner,plan);
if(prefix) process.exit(0);
const log="function traceReceipt(...a){process.stderr.write('DL@'+JSON.stringify([Date.now(),...a])+'\\n')}";
function inject(file, edits, extra=''){
  const lines=fs.readFileSync(file,'utf8').split(/\r?\n/);
  for(const [n,expect,entry] of edits){
    if(!lines[n-1]?.includes(expect)) throw Error(file+' line '+n+' changed');
    lines[n-1]+='\n'+entry;
  }
  fs.writeFileSync(file,lines.join('\n')+'\n'+extra+'\n');
}
inject('mcp/browser.mjs',[
  [12297,'browser.guidDownloads',"traceReceipt('setup',browser.name);"],
  [12698,'const beginNow',"traceReceipt('begin',params.suggestedFilename?.split('-')[1]?.split('.')[0]);"],
  [12901,'const watchers',"traceReceipt('watchers',watchers?.size);"],
  [12938,"method === 'Browser.downloadProgress'","if(params.state!=='inProgress')traceReceipt('progress',params.state,params.receivedBytes,Boolean(params.filePath));"],
  [14086,'nameAgentDownload',"traceReceipt('named');"],
  [14121,'taskDownloads.set',"traceReceipt('checked',updated.file,updated.failureReason);"],
  [14126,'const failed =',"traceReceipt('check error');"]
],log);
inject('mcp/server.mjs',[
  [10318,'add(downloadStarts)',"traceReceipt('watch');"],
  [11024,'const pollDeadline',"if(downloadStarts)traceReceipt('poll',pollTimeout);"],
  [11401,'}',"if(downloadStarts)traceReceipt('verdict',verdict.verified,downloadStarts.length,effectiveAfterTab===downloadWatchTab,pollDeadline-Date.now());"]
],log);
function snapshot(folder) {
  return "readdirSync("+folder+").map(f=>f.endsWith('.crdownload')?'partial':f.endsWith('.txt')?'text':/^[0-9a-f-]{36}$/i.test(f)?'guid':'other')";
}
const response = "if(u.pathname.startsWith('/report-')){mark('request',u.pathname.split('-')[1].split('.')[0]);res.once('finish',()=>mark('finish',u.pathname.split('-')[1].split('.')[0]))}";
const fail = folder => "}catch(error){mark('failed',error.code,"+snapshot(folder)+");await delay(10000);mark('tail',"+snapshot(folder)+");throw error;";
const dump = "for(const line of (mcp?.stderr||'').split(/\\r?\\n/))if(line.startsWith('DL@'))console.log(line);";
inject('test/v7-w7-codex-r4-regressions.mjs',[
  [1565,'new URL',response],
  [1640,'findBrowserId',"mark('click',tc.query);"],
  [1647,'parsePrimary',"mark('result',tc.query,payload.v7?.transitionVerified,payload.v7?.reason,payload.v7?.transitionDiff?.observed?.count);"],
  [1703,'sample /report-instant',fail('dirs.downloadsDir')],
  [1704,'finally',dump],
  [2612,'new URL',response],
  [2925,'findBrowserId',"mark('click','Positive');"],
  [2932,');',"mark('result','Positive',posRes.v7?.transitionVerified,posRes.v7?.reason,posRes.downloads?.map(d=>[d.state,d.file]));"],
  [2940,'await readFile',"mark('read',waitDisk);"],
  [3353,"'passed'",fail('customDlDir')],
  [3354,'finally',dump]
],"function mark(...a){console.log('DL@'+JSON.stringify([Date.now(),...a]));}");
