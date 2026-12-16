import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';

export const IN_WSL=process.platform==='linux'&&(!!process.env.WSL_DISTRO_NAME||!!process.env.WSL_INTEROP||(()=>{try{return /microsoft/i.test(readFileSync('/proc/sys/kernel/osrelease','utf8'));}catch{return false;}})());
const wslpath=(fl,f)=>execFileSync('wslpath',[fl,f],{encoding:'utf8',timeout:5000,stdio:['ignore','pipe','ignore'],windowsHide:true}).trim();
export function linuxPath(file,{wsl=IN_WSL,convert=wslpath}={}){
  if(!wsl||typeof file!=='string'||!/^[A-Za-z]:[\\/]/.test(file))return file;
  try{const c=convert('-u',file);if(c)return c;}catch{}
  return `/mnt/${file[0].toLowerCase()}${file.slice(2).replaceAll('\\','/')}`;
}
const BUSY=new Set(['EPERM','EACCES','EBUSY']),dirs=new Set();
const pause=ms=>{try{Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);}catch{for(const e=Date.now()+ms;Date.now()<e;){}}};
const retry=(fn,mk)=>{
  for(let d=15,w=0;;d=Math.min(d*2,200)){
    try{return fn();}catch(e){
      if(mk&&e?.code==='ENOENT'){mk();return fn();}
      if(!BUSY.has(e?.code)||w>=1500)throw e;
      pause(d);w+=d;
    }
  }
};
export function writeFileAtomic(file,text){
  if(!file)return;
  const dir=path.dirname(file),tmp=`${file}.${process.pid}.${randomUUID()}.tmp`;
  const mk=()=>{mkdirSync(dir,{recursive:true});dirs.add(dir);};
  if(!dirs.has(dir))mk();
  try{retry(()=>writeFileSync(tmp,String(text??''),'utf8'),mk);retry(()=>renameSync(tmp,file));}
  catch(e){dirs.delete(dir);for(let i=0;i<4;i++){try{unlinkSync(tmp);break;}catch(u){if(!BUSY.has(u?.code))break;pause(15*(i+1));}}throw e;}
}
export const atomicJson=(f,v)=>{if(f)writeFileAtomic(f,JSON.stringify(v,(_k,x)=>typeof x==='string'?x.toWellFormed():x)+'\n');};
