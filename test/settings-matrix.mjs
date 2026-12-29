// Every persisted setting through the real host settings and config editor.
// Invoked by host-settings-integration with WCU_TEST_ALL_SETTINGS=1.
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {DEFAULT_SETTINGS,TOOL_NAMES,normalizeSettings} from '../mcp/settings.mjs';

export async function runSettingsMatrix({settings,namespace,liveFile,documentPath,until,root}){
  const view=()=>settings.describe().namespaces.find(row=>row.ns===namespace);
  const mutate=(patch,revision=view().revision)=>settings.mutate(namespace,Object.entries(patch).map(([key,value])=>({op:'set',path:[key],value})),revision);
  const first=view();
  const changed=await mutate({showChatControls:!first.value.showChatControls,browserFirst:!first.value.browserFirst});
  assert.equal(changed.value.showChatControls,!first.value.showChatControls);
  assert.equal(changed.value.browserFirst,!first.value.browserFirst);
  const persisted=await readFile(documentPath,'utf8');
  await assert.rejects(mutate({showChatControls:first.value.showChatControls},first.revision),/revision|conflict/i);
  await assert.rejects(mutate({showChatControls:first.value.showChatControls,unknownField:true}),/is not volatile/);
  assert.equal(await readFile(documentPath,'utf8'),persisted,'Refused batches must leave every preference alone');
  await mutate({showChatControls:first.value.showChatControls,browserFirst:first.value.browserFirst});
  const cases={
    chatDefault:['off','on'],chatDefaultSince:[1800000000000,0],chatDefaultMigrated:[false,true],
    desktopEngine:['official','wincu'],
    learningMode:['auto','off','explicit'],learningFrequency:['daily','tasks20','weekly'],
    browserExtension:[false,true],
    showChatControls:[false,true],visualControlsEnabled:[true,false],visualFallbackMode:['explicit','auto'],visualPython:['vision-python.exe',''],
    computerUseEnabled:[false,true],desktopTarget:['fast','hyperv','quiet'],hypervVm:['Wincu test VM',''],virtualboxVm:['11111111-2222-4333-8444-555555555555',''],vmBackend:['winrm','wsb','virtualbox','hyperv'],remoteHost:['192.168.56.10:5985',''],
    browserEnabled:[false,true],browserFirst:[false,true],browserVisible:[false,true],browserApp:['chrome','edge','firefox','custom','default'],browserPath:['C:\\Browsers\\portable\\firefox.exe',''],browserSignIn:[true,false],browserSignInMode:['allowlist','all'],browserSignInMatch:['exact','subdomains'],browserSignInIsolation:['shared','isolated'],browserSignInSites:[['github.com','docs.notion.so'],[]],browserAttachUser:[true,false],browserAttachApp:['chrome','edge','default'],
    progressOverlayEnabled:[true,false],preventSleepDuringTasks:[true,false],compactWindowEnabled:[false,true],taskListMode:['auto','plan'],progressOverlayMode:['summary','source'],progressOverlayOpacity:[20,100,60],progressOverlayWidth:[240,1600,360],progressOverlayHeight:[160,1600,240],
    progressOverlayPosition:['top-left','bottom-left','bottom-right','custom','top-right'],progressOverlayX:[-500,500,80],progressOverlayY:[-500,500,80],progressOverlayLocked:[false,true],progressLockShortcut:['Ctrl+Alt+P',''],progressPreviewToken:[1,0],
    mode:['lite','full'],toolPreset:['lite','lazy','custom','full'],enabledTools:[['health','tools'],[],[...TOOL_NAMES]],indicatorEnabled:[false,true],physicalEscOnly:[false,true],indicatorStopHint:[false,true],cursorIndicatorEnabled:[false,true],remoteIndicatorVisible:[false,true],indicatorText:['Audit banner','DSH 正在控制电脑'],indicatorPosition:['bottom','top'],indicatorIdleMs:[200,3000,800],stopShortcut:['Ctrl+Alt+K',''],privacyCurtainEnabled:[false,true],allowDshHostControl:[true,false],updateCheck:[false,true],autoUpdate:[true,false],communityNote:['link','full'],resumeToken:[1,0],previewToken:[1,0]
  };
  assert.deepEqual(Object.keys(cases).sort(),Object.keys(DEFAULT_SETTINGS).sort(),'Every persisted setting must have cases');
  const results=[];
  for(const [key,values]of Object.entries(cases))for(const value of values){
    const before=view().value;
    const expected=normalizeSettings({...before,[key]:value})[key];
    await mutate({[key]:value});
    await until(async()=>JSON.stringify(JSON.parse(await readFile(liveFile,'utf8'))[key])===JSON.stringify(expected));
    assert.deepEqual(JSON.parse(await readFile(documentPath,'utf8'))[key],value,'Persisted '+key);
    results.push({key,value,status:'pass'});
  }
  const invalid={chatDefaultMigrated:['on'],visualFallbackMode:['never'],browserSignInMode:['custom'],browserSignInMatch:['prefix'],browserSignInIsolation:['none'],browserSignInSites:[['duckdns.org'],['http://example.com']],browserAttachApp:['firefox'],taskListMode:['manual'],physicalEscOnly:['on'],indicatorStopHint:['on'],compactWindowEnabled:['on'],preventSleepDuringTasks:['on'],privacyCurtainEnabled:['on'],allowDshHostControl:['on'],hypervVm:['a\nb','x'.repeat(121)],virtualboxVm:['a\nb','x'.repeat(37)],browserPath:['a\nb','x'.repeat(1025)],remoteHost:['a\nb','x'.repeat(256)],indicatorText:['','a\nb','x'.repeat(121)],indicatorIdleMs:[199,3001,1.5],progressOverlayOpacity:[19,101],progressOverlayWidth:[239,1601],progressOverlayHeight:[159,1601],progressOverlayX:[-32769,32768],progressOverlayY:[-32769,32768],stopShortcut:['Esc','Ctrl+Ctrl+K','F25'],progressLockShortcut:['Esc'],resumeToken:[-1,0.5],previewToken:[-1,0.5],progressPreviewToken:[-1,0.5]};
  for(const [key,values]of Object.entries(invalid))for(const value of values){
    const previous=await readFile(documentPath,'utf8');
    await assert.rejects(mutate({[key]:value}));
    assert.equal(await readFile(documentPath,'utf8'),previous,'An invalid setting must not be persisted');
    results.push({key,value,invalid:true,status:'pass'});
  }
  const report={passed:true,keys:Object.keys(cases).length,cases:results.length,results,scope:'Host persistence, validation and live config; application effects are covered separately'};
  await writeFile(path.join(root,'settings-matrix.json'),JSON.stringify(report,null,2));
  return {passed:true,keys:report.keys,cases:report.cases};
}
