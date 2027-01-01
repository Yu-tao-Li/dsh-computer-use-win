import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {writeFileSync,readFileSync} from 'node:fs';
const sh = process.env.WINDOWS_CU_POWERSHELL;
function run(name,file,expect) {
  const ps = file.endsWith('.ps1');
  const {status,signal,error,stdout,stderr}=spawnSync(ps?sh:process.execPath,ps?['-NoProfile','-File',file]:[file],{
    encoding:'utf8', windowsHide:true, timeout:75000
  });
  if (error || signal || (expect ? status !== 1 || !expect.test(stdout+'\n'+stderr) : status !== 0)) {
    console.error(name,status,signal,error,(stdout+'\n'+stderr).slice(-1800));
    throw Error('Unexpected outcome '+name);
  }
  console.log('VERIFIED',name,status,expect?'rejected':'passed');
}
for (const candidate of [false,true]) {
  const name=candidate?'candidate':'previous';
  const file = 'test/qa-output.mjs', script='test/qa-poll.ps1';
  const src=readFileSync('test/'+(candidate?'':'previous-')+'protocol-validation.mjs','utf8');
  assert.ok(src.includes('ps.stdout'));
  const split=src.replaceAll('ps.stdout','splitStdout').replace('const ps=spawn(',`import {Transform} from 'node:stream';\nconst ps=spawn(`)
  ;
  const instrument = parts => {
    const at=split.indexOf('\n',split.indexOf('const ps=spawn('));
    assert.ok(at>0);
    return split.slice(0,at)+`
const splitStdout=ps.stdout.pipe(new Transform({transform(chunk,_,done){
 ${parts}
 done();
}}));
`+split.slice(at);
  };
  writeFileSync(file,instrument('for(const byte of chunk)this.push(Buffer.from([byte]));'));
  run(name+' split real stdout',file,candidate?null:/SyntaxError: .*JSON/);
  if(candidate){
    writeFileSync(file,instrument("this.push('{malformed}\\n')"));
    run(name+' malformed JSON',file,/SyntaxError: .*JSON/);
    writeFileSync(file,instrument("this.push(JSON.stringify({ok:true})+'\\n')"));
    run(name+' incorrect acknowledgment',file,/AssertionError/);
  }
  const paint=readFileSync('test/'+(candidate?'':'previous-')+'less-takeover-contract.ps1','utf8');
  writeFileSync(script,paint.replace('# 1. A Low disruption', `function Start-Sleep { param([int]$Milliseconds) [System.Threading.Thread]::Sleep(45) }
# 1. A Low disruption`));
  run(name+' long waits',script,candidate?null:/foreground release waits/);
  if (candidate) {
    writeFileSync(script,paint.replace('return AlwaysPending || PaintPolls++ < 4;', 'return false;'));
    run(name+' never requests a wait',script,/four waits/);
    writeFileSync(script,paint.replace('return AlwaysPending || PaintPolls++ < 4;', 'return !AlwaysPending && PaintPolls++ < 4;'));
    run(name+' missing pending result',script,/repaint pending at deadline/);
  }
}