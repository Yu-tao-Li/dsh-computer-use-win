import{execFileSync as ex}from'node:child_process';import{homedir as hd}from'node:os';import P from'node:path';
export const EXECUTABLE_OR_MACRO_EXTENSIONS=Object.freeze('exe msi msp mst bat cmd ps1 ps2 psm1 psd1 vbs vbe js jse wsf wsh scr com pif lnk reg hta cpl msc jar dll sys ocx docm xlsm pptm dotm xltm url scf chm py pyw sh appref-ms iso vhd vhdx library-ms searchconnector-ms'.split(' ').map(e=>'.'+e));
const W=P.win32,PE=process.env,PP=process.platform,A=/^[A-Z]:[\\/]/i,D='Downloads Documents Desktop Pictures'.split(' '),L=x=>x.toLowerCase(),B=D.map(L);
const S=/^(?:[a-z]:\\(?:window(?:s|~[1-9]\d*)|progra(?:m ?(?:files(?: \(x86\))?|data)|~[1-9]\d*)|recovery|\$recycle\.bin|system volume information|users\\[^\\]+\\appdata\\(?:local|roaming)\\microsoft\\(?:windows\\start menu\\programs\\startup|credentials|protect|vault|crypto))(?:\\|$)|\/(?:etc|proc|sys|boot|root|(?:usr\/)?sbin)(?:\/|$))|(?:^|[\\/])\.(?:ssh|aws|gnupg|kube)(?:[\\/]|$)/i;
const PS="[Console]::OutputEncoding=[Text.UTF8Encoding]::new();gp 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders'|ConvertTo-Json -Compress";
const M=[/374de290|7d83ee9b|^downloads$/i,/personal|documents|f42ee2d3/i,/^desktop$/i,/pictures|0ddd015d/i];
const pi=(p,l)=>A.test(p)||l==='win32'?W:P.posix,ck=(p,l)=>{const i=pi(p,l),r=i.resolve(p);return i===W?L(r):r;};
let C;
const F=(p,o={})=>{const t=typeof p==='string'?p.trim():'',l=typeof o==='string'?o:(o.platform??PP);if(!t)return!1;const k=ck(t,l),s=pi(t,l).sep;return S.test(k)||S.test(t)||!!o.blockedDirs?.some(d=>d&&(b=>k===b||k.startsWith(b+s))(ck(d.trim(),l)));};
export{F as isSensitiveDirectoryPath};
export function resolveWindowsKnownFolders(o={}){
const E=o.env??PE,l=o.platform??PP,t=o.now?.()??Date.now(),O=Object.fromEntries(B.map(k=>[k,[]])),U=new Set(),ev=n=>{for(const k in E)if(E[k]&&L(k)===L(n))return E[k];};
const add=(b,v,z=l)=>{if(typeof v!=='string')return 0;const s=v.replace(/%([^%]+)%/g,(w,n)=>ev(n)??w).trim(),w=A.test(s);if(!s||/[\0\uFFFD]|^(?:[\\/]{2}|[\\/]\?)|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(s)||(w?s.slice(2):s).includes(':')||(!w&&(z==='win32'||s[0]!=='/'))||F(s,z))return 0;const u=b+ck(s,z);return U.has(u)?0:(U.add(u),O[b].push(s),1);};
if(l==='win32')try{const qf=o.psQuery,ef=o._execFileSync,u=!o.bypassCache&&!qf&&!ef&&E===PE;let d=u&&C&&t>=C.t&&t-C.t<6e5?C.v:null,f=!d,h=0;if(f){const q=qf?qf(PS):(ef||ex)((ev('SystemRoot')||'C:\\Windows')+'\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',['-NoP','-NonI','-C',PS],{encoding:'utf8',timeout:4e3,stdio:'pipe',windowsHide:!0});d=typeof q==='string'?JSON.parse(q):q;}for(const a in d){const x=M.findIndex(m=>m.test(a));if(x>=0)for(const y of[].concat(d[a]))h|=add(B[x],y,'win32');}if(u&&f&&h)C={t,v:d};}catch{}
for(const b of[ev('USERPROFILE'),ev('HOME'),E===PE&&hd()])if(b)D.map((d,i)=>add(B[i],pi(b,l).join(b.trim(),d)));
for(const k of['BROWSER_DOWNLOADS','DOWNLOADS_DIR','DOWNLOAD_DIR'])(ev('WCU_'+k)||'').split('|').map(p=>add('downloads',p));
return O;
}
