import {readFileSync, writeFileSync} from 'node:fs';
const f='mcp/server.mjs',raw=readFileSync(f,'utf8');
const start='          scopedDownloadStarts = dlAttr.scopedDownloadStarts;';
if(raw.split(start).length!==2) throw Error('scope not unique');
writeFileSync(f,raw.replace(start,`          if((expectEffectSpec.match??'').startsWith('r10-form-') && !downloadStarts?.r10Seen) {
            const d=downloadStarts?.[0], forms=effMeta?._syncFormSubmissions??effMeta?.syncFormSubmissions;
            if(d && downloadStarts) downloadStarts.r10Seen=true;
            if (d || !downloadStarts?.r10Noted) {
              if(downloadStarts) downloadStarts.r10Noted=true;
              console.error('R10META',JSON.stringify({now:Date.now(),form:forms?.map(m=>m.method),actionStartedAt,actionFinishedAt, n:downloadStarts?.length, confirmed:dlAttr.downloadAttributionAmbiguous===false && !!dlAttr.scopedDownloadStarts?.length,seen:sameDownloadTab,armed:effMeta?.clickDispatchStartedAt,end:effMeta?.clickDispatchFinishedAt,req:d?.requestInitiatedObserved,init:d?.initiatedAt,method:d?.initialMethod,dup:d?.duplicateIndependentRequest,scoped:dlAttr.scopedDownloadStarts?.length,prior:dlAttr.priorCandidateCount,proof:d?metaMatchesDownloadTarget(effMeta,d,{actionStartedAt,actionFinishedAt,requireClickDefault:true}):false}));
            }
          }
`+start));
