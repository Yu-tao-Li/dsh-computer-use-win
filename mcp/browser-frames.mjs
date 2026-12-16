// Frame-aware CDP routing. Public element ids remain tab:number; their private
// references bind renderer, frame, document and backend node independently.
import {assertBrowserUrl} from './policy.mjs';
import {readSafeValue} from './page-values.mjs';
import {QUIET_SCRIPT_V2} from './browser-settle.mjs';
import {quadArea} from './browser-hit.mjs';
import {BrowserActionError} from './browser-errors.mjs';
import {redactSensitiveUrlSecrets} from './browser-diagnostics.mjs';
import {AsyncLocalStorage} from 'node:async_hooks';
const MAX_TRACKED_FRAMES = 64;
const MAX_CACHED_OBJECTS = 4096;
const SUBFRAME_AX_CONCURRENCY = 4;
const DEFAULT_SUBFRAME_AX_TIMEOUT_MS = 2500;
const keyOf=node=>node?.frameId?`${node.frameId}@${node.document}:${node.backendNodeId}`:node;
const safeFrameUrl=url=>redactSensitiveUrlSecrets(String(url??''));
export const SSO_QR_IFRAME_HOSTS=Object.freeze([
  'open.weixin.qq.com',
  'login.dingtalk.com',
  'passport.feishu.cn',
  'login.wx.qq.com',
  'open.work.weixin.qq.com',
]);
export function detectSsoQrFrameHost(url){
  const text=String(url??'').trim();
  if(!text)return null;
  let host='';
  let pathname='';
  try{
    const parsed=new URL(text);
    if(parsed.protocol!=='http:'&&parsed.protocol!=='https:')return null;
    host=parsed.hostname.toLowerCase();
    pathname=parsed.pathname.toLowerCase();
  }catch{
    return null;
  }
  if(!host)return null;
  for(const known of SSO_QR_IFRAME_HOSTS){
    if(host===known||host.endsWith(`.${known}`))return host;
  }
  if(host.includes('qrconnect')||pathname.includes('qrconnect'))return host;
  return null;
}
const isEmptyBlankFrameUrl=url=>{
  const trimmed=String(url??'').trim();
  return trimmed===''||/^about:blank(?:[?#].*)?$/i.test(trimmed);
};
const validateFrameAxResponse=(frame,res,fallbackUrl='')=>{
  if(!res||typeof res!=='object'||!Array.isArray(res.nodes)){
    return [frame,null,'frame_read_failed'];
  }
  if(res.nodes.length===0){
    const effectiveUrl=String(frame?.url||(!frame?.parentId?fallbackUrl:'')||'').trim();
    if(!isEmptyBlankFrameUrl(effectiveUrl)){
      return [frame,null,'frame_empty_ax'];
    }
  }
  return [frame,res.nodes,null];
};
const isTimeoutError=error=>Boolean(error&&(error.code==='BROWSER_TIMEOUT'||/^BROWSER_TIMEOUT\b/i.test(String(error.message??''))));
const makeCancelError=(kind,signal)=>{
  if(kind==='abort'){
    if(signal?.reason instanceof Error)return signal.reason;
    const msg=typeof signal?.reason==='string'&&signal.reason?signal.reason:'BROWSER_ABORTED: Operation cancelled';
    const err=new Error(msg);
    err.name='AbortError';
    err.code='ABORT_ERR';
    return err;
  }
  const err=new Error('BROWSER_TIMEOUT: Bounded operation exceeded deadline');
  err.code='BROWSER_TIMEOUT';
  return err;
};
export async function runBounded(items,concurrency,worker,opts={}){
  if(!items?.length)return [];
  const options=opts&&typeof opts==='object'&&typeof opts.aborted==='boolean'&&typeof opts.addEventListener==='function'
    ? {signal:opts}
    : (opts&&typeof opts==='object'?opts:{});
  const signal=options.signal??null;
  const deadlineAt=Number.isFinite(options.deadlineAt)?options.deadlineAt:null;
  const onSkip=typeof options.onSkip==='function'?options.onSkip:null;
  const throwOnAbort=options.throwOnAbort!==undefined?Boolean(options.throwOnAbort):!onSkip;
  const results=new Array(items.length);
  const settled=new Array(items.length).fill(false);
  let next=0;
  let cancelled=false;
  let cancelKind=null;
  let cancelTimer=null;
  let onAbort=null;
  let resolveCancel=null;
  const hasCancel=Boolean(signal||deadlineAt!==null);
  const cancelPromise=hasCancel?new Promise(resolve=>{resolveCancel=resolve;}):null;
  const triggerCancel=kind=>{
    if(cancelled)return;
    cancelled=true;
    cancelKind=kind;
    resolveCancel?.({__wcuCancelled:true,kind});
  };
  if(signal?.aborted){
    triggerCancel('abort');
  }else if(deadlineAt!==null&&Date.now()>=deadlineAt){
    triggerCancel('deadline');
  }else if(hasCancel){
    if(signal){
      onAbort=()=>triggerCancel('abort');
      signal.addEventListener('abort',onAbort,{once:true});
    }
    if(deadlineAt!==null){
      const waitMs=Math.max(1,deadlineAt-Date.now());
      // Never .unref() this timer (unsettled mock promises + unref'd timer can trigger Node exit code 13);
      // always clearTimeout in finally below.
      cancelTimer=setTimeout(()=>triggerCancel('deadline'),waitMs);
    }
  }
  try{
    if(cancelled){
      if(throwOnAbort)throw makeCancelError(cancelKind,signal);
      for(let i=0;i<items.length;i++){
        results[i]=onSkip?onSkip(items[i],i,cancelKind):undefined;
      }
      return results;
    }
    const count=Math.max(1,Math.min(concurrency,items.length));
    await Promise.all(Array.from({length:count},async()=>{
      while(next<items.length){
        if(cancelled||signal?.aborted||(deadlineAt!==null&&Date.now()>=deadlineAt)){
          if(!cancelled)triggerCancel(signal?.aborted?'abort':'deadline');
          break;
        }
        const idx=next++;
        const item=items[idx];
        const ctx={
          signal,
          get aborted(){return cancelled||Boolean(signal?.aborted)||(deadlineAt!==null&&Date.now()>=deadlineAt);},
          remainingMs:()=>(deadlineAt!==null?Math.max(0,deadlineAt-Date.now()):Infinity),
        };
        const workPromise=Promise.resolve().then(()=>worker(item,idx,ctx));
        if(cancelPromise){
          const wrapped=workPromise.then(value=>({__wcuCancelled:false,value}));
          // Absorb late rejections if cancellation wins the race first; Promise.race still rejects if wrapped fails first.
          wrapped.catch(()=>{});
          const outcome=await Promise.race([wrapped,cancelPromise]);
          if(outcome.__wcuCancelled){
            if(!settled[idx]){
              settled[idx]=true;
              results[idx]=onSkip?onSkip(item,idx,outcome.kind):undefined;
            }
            break;
          }
          settled[idx]=true;
          results[idx]=outcome.value;
        }else{
          results[idx]=await workPromise;
          settled[idx]=true;
        }
      }
    }));
    if(cancelled){
      if(throwOnAbort)throw makeCancelError(cancelKind,signal);
      for(let i=0;i<items.length;i++){
        if(!settled[i]){
          settled[i]=true;
          results[i]=onSkip?onSkip(items[i],i,cancelKind):undefined;
        }
      }
    }
    return results;
  }finally{
    if(cancelTimer!==null)clearTimeout(cancelTimer);
    if(signal&&onAbort)signal.removeEventListener('abort',onAbort);
  }
}
async function runWithTimeout(start,ms,message,signal=null){
  if(signal?.aborted)throw makeCancelError('abort',signal);
  const limit=Math.max(1,Math.floor(ms));
  const promise=Promise.resolve().then(start);
  promise.catch(()=>{});
  let timer=null;
  let onAbort=null;
  try{
    const racers=[
      promise,
      new Promise((_,reject)=>{
        timer=setTimeout(()=>{
          const err=new Error(message);
          err.code='BROWSER_TIMEOUT';
          reject(err);
        },limit);
      }),
    ];
    if(signal){
      racers.push(new Promise((_,reject)=>{
        onAbort=()=>reject(makeCancelError('abort',signal));
        signal.addEventListener('abort',onAbort,{once:true});
      }));
    }
    return await Promise.race(racers);
  }finally{
    if(timer!==null)clearTimeout(timer);
    if(signal&&onAbort)signal.removeEventListener('abort',onAbort);
  }
}
const getQuietScript=()=>globalThis.dshPageOperations?.QUIET_SCRIPT??QUIET_SCRIPT_V2;
export const sameFrameNode=(left,right)=>keyOf(left)===keyOf(right);

export class BrowserFrames {
  constructor(lane){this.lane=lane;this.objects=new Map();this.objectCounter=0;this.sessions=new Map();this.callContext=new AsyncLocalStorage();this.groupCounter=0;}
  async scope(run){
    const group={name:'wcu-call-'+(++this.groupCounter),objects:new Set(),refreshedTabs:new Map()};
    return this.callContext.run(group,async()=>{
      try{return await run();}
      finally{
        const sessions=new Map();
        for(const id of group.objects){const record=this.objects.get(id);if(record){sessions.set(record.sessionId,record);this.objects.delete(id);}}
        // Result cleanup cannot replace a successfully completed action; release asynchronously without blocking caller.
        if(sessions.size){
          void Promise.allSettled([...sessions.values()].map(record=>this.raw(record.tab,record.sessionId,'Runtime.releaseObjectGroup',{objectGroup:group.name},500)));
        }
      }
    });
  }
  state(tab){return tab.frames??=new Map();}
  markDirty(tab){
    if(!tab)return;
    tab.framesDirty=true;
    tab.frameTreeEpoch=(tab.frameTreeEpoch??0)+1;
  }
  raw(tab,session,method,params={},timeout=5000){return tab.browser.cdp.send(method,params,session,timeout);}
  node(frame,backendNodeId){return {frameId:frame.id,document:frame.document,sessionId:frame.sessionId,backendNodeId};}
  key(node){return keyOf(node);}
  tabSummary(tab){
    if(!tab)return undefined;
    if(typeof this.lane?.describeTab==='function'){
      const d=this.lane.describeTab(tab);
      return {id:d.id,title:d.title??'',url:d.url??''};
    }
    if(!tab.key&&!tab.url&&!tab.title)return undefined;
    return {id:tab.key??'',title:tab.title??'',url:tab.url??''};
  }
  failStale(message,tab=null){
    const currentTab=this.tabSummary(tab);
    const suffix=currentTab?` (currentTab: ${currentTab.id} "${String(currentTab.title||'').slice(0,80)}" ${currentTab.url})`:'';
    throw new BrowserActionError('BROWSER_ELEMENT_STALE',`${message}${suffix}`,{
      ...(typeof this.lane?.backendOf==='function'&&tab?{backend:this.lane.backendOf(tab)}:{}),
      ...(currentTab?{details:{currentTab}}:{}),
    });
  }
  frame(tab,node){
    if(!node?.frameId)return null;
    const frame=this.state(tab).get(node.frameId);
    if(!frame||frame.document!==node.document||frame.sessionId!==node.sessionId)this.failStale('The frame navigated or was removed; read it again.',tab);
    return frame;
  }
  async refresh(tab,request,{force=false,maxAgeMs=1500,deadlineAt=null,subframeTimeoutMs=DEFAULT_SUBFRAME_AX_TIMEOUT_MS}={}){
    if(!force&&tab.framesDirty===false&&tab.frames?.size>0){
      const epoch=tab.frameTreeEpoch??0;
      const group=this.callContext.getStore();
      const inStepFresh=Boolean(group&&group.refreshedTabs?.get(tab.key)===epoch);
      const ttlFresh=tab.framesRefreshedEpoch===epoch&&(Date.now()-(tab.framesRefreshedAt??0))<maxAgeMs;
      if(inStepFresh||ttlFresh)return [...tab.frames.values()];
    }
    if(tab.refreshFrames)return tab.refreshFrames;
    const pending=this.refreshOnce(tab,request,{deadlineAt,subframeTimeoutMs});tab.refreshFrames=pending;
    try{return await pending;}finally{if(tab.refreshFrames===pending)tab.refreshFrames=null;}
  }
  async refreshOnce(tab,request,{deadlineAt=null,subframeTimeoutMs=DEFAULT_SUBFRAME_AX_TIMEOUT_MS}={}){
    const startEpoch=tab.frameTreeEpoch??0;
    const effectiveDeadline=Number.isFinite(deadlineAt)
      ? deadlineAt
      : (Number.isFinite(request?.deadlineMs) ? request.deadlineMs : null);
    const subframeCap=Number.isFinite(subframeTimeoutMs)&&subframeTimeoutMs>0?Math.floor(subframeTimeoutMs):DEFAULT_SUBFRAME_AX_TIMEOUT_MS;
    const remMs=(fallback=5000)=>{
      if(effectiveDeadline===null)return fallback;
      const ms=effectiveDeadline-Date.now();
      if(ms<=0){
        const err=new Error('BROWSER_TIMEOUT: Frame refresh exceeded deadline');
        err.code='BROWSER_TIMEOUT';
        throw err;
      }
      return Math.max(1,Math.min(fallback,ms));
    };
    const rootSession=await this.lane.session(tab),previous=this.state(tab),current=new Map();
    const [{targetInfos},rootTreeRes]=await Promise.all([
      tab.browser.cdp.send('Target.getTargets',{},undefined,remMs(5000)),
      this.raw(tab,rootSession,'Page.getFrameTree',{},remMs(5000)),
    ]);
    const remotes=new Set(targetInfos.filter(info=>info.type==='iframe').map(info=>info.targetId));
    const autoAttached=tab.autoAttachedIframes instanceof Map?tab.autoAttachedIframes:null;
    if(autoAttached){
      for(const targetId of autoAttached.keys())remotes.add(targetId);
    }
    let skippedFrames=0;
    let claimedFrames=0;
    let ssoQrHost=null;
    const unreadReasons=new Set();
    const unreadFrames=[];
    const skippedFrameIds=new Set();
    const noteCrossOriginFrame=rawUrl=>{
      if(!ssoQrHost){
        const matched=detectSsoQrFrameHost(rawUrl);
        if(matched)ssoQrHost=matched;
      }
    };
    const isFrameAllowed = (url, parentId) => {
      if (parentId == null || (!tab.browser?.allowedSite && !tab.browser?.allowlistShared)) return true;
      const text = String(url ?? '').trim();
      if (!text || /^about:(?:blank|srcdoc)$/i.test(text)) return true;
      if (/^chrome-error:/i.test(text)) return false;
      return this.lane.isAllowedInTabBrowser(text, tab.browser).allowed;
    };
    const detachFrameSession = async sid => {
      if (!sid || sid === rootSession) return;
      const rec = this.sessions.get(sid);
      this.sessions.delete(sid);
      if (rec?.frameId && autoAttached) autoAttached.delete(rec.frameId);
      await tab.browser.cdp.send('Target.detachFromTarget', { sessionId: sid }).catch(() => {});
    };
    const initSubframeSession = async (sid, childTimeout = subframeCap) => {
      const t = Math.max(1, Math.min(subframeCap, childTimeout));
      const initOps = [
        this.raw(tab, sid, 'Page.enable', {}, t),
        this.raw(tab, sid, 'DOM.enable', {}, t),
      ];
      if (tab.browser.source !== 'extension') {
        initOps.push(this.raw(tab, sid, 'Runtime.enable', {}, t).catch(() => {}));
        initOps.push(this.raw(tab, sid, 'Log.enable', {}, t).catch(() => {}));
        initOps.push(this.raw(tab, sid, 'Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
          filter: [{ type: 'iframe' }],
        }, Math.min(2000, t)).catch(() => {}));
      }
      if (this.lane.enableFetch) initOps.push(this.lane.enableFetch(tab, sid));
      if (tab.browser.source === 'agent' || tab.intercepting) {
        initOps.push(this.raw(tab, sid, 'Page.setInterceptFileChooserDialog', { enabled: true }, t));
      }
      if (tab.network) {
        initOps.push(this.raw(tab, sid, 'Network.enable', { maxPostDataSize: 0 }, Math.min(3000, t)).catch(() => {}));
      }
      await Promise.all(initOps);
    };
    const walk=async(tree,sessionId,rendererRoot,parentId)=>{
      if(claimedFrames>=MAX_TRACKED_FRAMES){
        skippedFrames++;
        unreadReasons.add('frame_limit_reached');
        if(tree?.frame?.id)unreadFrames.push({frameId:tree.frame.id,url:safeFrameUrl(tree.frame.url),reason:'frame_limit_reached'});
        const old=previous.get(tree?.frame?.id);
        if(old?.sessionId)await detachFrameSession(old.sessionId);
        return;
      }
      const info=tree.frame;
      if(!isFrameAllowed(info.url,parentId)){
        skippedFrames++;
        unreadReasons.add('cross_origin_frame');
        noteCrossOriginFrame(info.url);
        unreadFrames.push({frameId:info.id,url:safeFrameUrl(info.url),reason:'cross_origin_frame'});
        const old=previous.get(info.id);
        if(old?.sessionId)await detachFrameSession(old.sessionId);
        const autoRec=autoAttached?.get(info.id);
        if(autoRec?.sessionId)await detachFrameSession(autoRec.sessionId);
        return;
      }
      claimedFrames++;
      let session=sessionId,renderer=rendererRoot,frameTree=tree;
      if(info.id!==rendererRoot&&remotes.has(info.id)){
        const old=previous.get(info.id);
        const autoRec=autoAttached?.get(info.id);
        session=old?.sessionId!==rootSession?old?.sessionId:(autoRec?.sessionId!==rootSession?autoRec?.sessionId:undefined);
        const existingRec=session?this.sessions.get(session):null;
        let attachTimedOut=false;
        try{
          const childTimeout=effectiveDeadline===null?subframeCap:Math.min(subframeCap,effectiveDeadline-Date.now());
          if(childTimeout<=0){
            const err=new Error('BROWSER_TIMEOUT: subframe attach exceeded deadline');
            err.code='BROWSER_TIMEOUT';
            throw err;
          }
          await runWithTimeout(async()=>{
            if(!session||!existingRec){
              const attached=await tab.browser.cdp.send('Target.attachToTarget',{targetId:info.id,flatten:true},undefined,childTimeout);
              const lateSid=attached?.sessionId;
              if(attachTimedOut){
                if(lateSid&&lateSid!==rootSession)await detachFrameSession(lateSid);
                return;
              }
              session=lateSid;
              if(!session)throw new Error('Target.attachToTarget returned no sessionId');
              this.sessions.set(session,{tab,frameId:info.id,initialized:false});
              try{
                await initSubframeSession(session,childTimeout);
                if(attachTimedOut){
                  await detachFrameSession(session);
                  return;
                }
                const sRec=this.sessions.get(session);
                if(sRec)sRec.initialized=true;
              }catch(error){
                await detachFrameSession(session);
                throw error;
              }
            }else if(existingRec.initialized===false){
              try{
                await initSubframeSession(session,childTimeout);
                if(attachTimedOut){
                  await detachFrameSession(session);
                  return;
                }
                existingRec.initialized=true;
              }catch(error){
                if(autoAttached)autoAttached.delete(info.id);
                await detachFrameSession(session);
                throw error;
              }
            }
            if(attachTimedOut){
              if(session&&session!==rootSession)await detachFrameSession(session);
              return;
            }
            renderer=info.id;
            frameTree=(await this.raw(tab,session,'Page.getFrameTree',{},childTimeout)).frameTree;
            if(attachTimedOut&&session&&session!==rootSession){
              await detachFrameSession(session);
            }
          },childTimeout,`BROWSER_TIMEOUT: subframe ${info.id} attach timed out after ${childTimeout} ms`);
        }catch(error){
          attachTimedOut=true;
          claimedFrames=Math.max(0,claimedFrames-1);
          if(parentId!=null&&!/^WCU_/.test(String(error?.message??''))){
            const reason=isTimeoutError(error)?'frame_timeout':'frame_attach_failed';
            skippedFrames++;
            unreadReasons.add(reason);
            unreadFrames.push({frameId:info.id,url:safeFrameUrl(info.url),reason});
            if(session&&session!==rootSession)await detachFrameSession(session);
            return;
          }
          throw error;
        }
      }
      const value=frameTree.frame;
      if(!isFrameAllowed(value.url,parentId)){
        claimedFrames=Math.max(0,claimedFrames-1);
        skippedFrames++;
        unreadReasons.add('cross_origin_frame');
        noteCrossOriginFrame(value.url??info.url);
        unreadFrames.push({frameId:info.id,url:safeFrameUrl(value.url??info.url),reason:'cross_origin_frame'});
        await detachFrameSession(session);
        return;
      }
      if(!/^about:(?:blank|srcdoc)$/i.test(value.url??''))assertBrowserUrl(value.url||'about:blank',parentId==null?{env:this.lane.env,approvedFileUrl:tab.approvedFileUrl,grants:request?.approvalGrants,approved:request?.policyApproved===true}:{env:this.lane.env,approvedFileUrl:tab.approvedFileUrl});
      const walkSignal=request?.signal??null;
      if(parentId!=null&&(walkSignal?.aborted||request?.cancelled||(effectiveDeadline!==null&&Date.now()>=effectiveDeadline))){
        claimedFrames=Math.max(0,claimedFrames-1);
        const reason=(walkSignal?.aborted||request?.cancelled)?'frame_aborted':'frame_timeout';
        if(!skippedFrameIds.has(info.id)){
          skippedFrameIds.add(info.id);
          skippedFrames++;
          unreadReasons.add(reason);
          unreadFrames.push({frameId:info.id,url:safeFrameUrl(value.url??info.url),reason});
        }
        if(session&&session!==rootSession)await detachFrameSession(session);
        return;
      }
      const old=previous.get(info.id);
      const frame={id:info.id,parentId:parentId??value.parentId??null,sessionId:session,rendererRoot:renderer,document:value.loaderId??info.loaderId??'',url:value.url};
      if(old?.document===frame.document&&old.sessionId===session)frame.world=old.world;
      current.set(frame.id,frame);
      const children=frameTree.childFrames??[];
      if(children.length){
        await runBounded(children,SUBFRAME_AX_CONCURRENCY,child=>walk(child,session,renderer,frame.id),{
          signal:walkSignal,
          deadlineAt:effectiveDeadline,
          onSkip:(child,_idx,kind)=>{
            const cid=child?.frame?.id;
            if(cid&&(current.has(cid)||skippedFrameIds.has(cid)))return;
            const reason=kind==='abort'?'frame_aborted':'frame_timeout';
            if(cid)skippedFrameIds.add(cid);
            skippedFrames++;
            unreadReasons.add(reason);
            if(cid)unreadFrames.push({frameId:cid,url:safeFrameUrl(child.frame.url),reason});
          },
        });
      }
      // Chromium omits OOPIFs from Page.getFrameTree. Match explicit parentFrameId from
      // Target.getTargets plus nested OOPIFs discovered via recursive Target.setAutoAttach.
      const childTargets=new Map();
      for(const target of targetInfos){
        if(target.type==='iframe'&&target.parentFrameId===frame.id&&!current.has(target.targetId)){
          childTargets.set(target.targetId,{targetId:target.targetId,url:target.url});
        }
      }
      if(autoAttached){
        for(const [tid,rec] of autoAttached){
          if(current.has(tid)||childTargets.has(tid))continue;
          if(rec.parentFrameId===frame.id||(rec.parentSessionId===session&&frame.id===renderer)){
            childTargets.set(tid,{targetId:tid,url:rec.url});
          }
        }
      }
      const allowedTargets=[];
      for(const target of childTargets.values()){
        if(!current.has(target.targetId)){
          if(isFrameAllowed(target.url,frame.id))allowedTargets.push(target);
          else{
            skippedFrames++;
            unreadReasons.add('cross_origin_frame');
            noteCrossOriginFrame(target.url);
            unreadFrames.push({frameId:target.targetId,url:safeFrameUrl(target.url),reason:'cross_origin_frame'});
          }
        }
      }
      if(allowedTargets.length){
        await runBounded(allowedTargets,SUBFRAME_AX_CONCURRENCY,async target=>{
          if(!current.has(target.targetId)){
            await walk({frame:{id:target.targetId,url:target.url}},session,renderer,frame.id);
          }
        },{
          signal:walkSignal,
          deadlineAt:effectiveDeadline,
          onSkip:(target,_idx,kind)=>{
            const tid=target?.targetId;
            if(tid&&(current.has(tid)||skippedFrameIds.has(tid)))return;
            const reason=kind==='abort'?'frame_aborted':'frame_timeout';
            if(tid)skippedFrameIds.add(tid);
            skippedFrames++;
            unreadReasons.add(reason);
            if(tid)unreadFrames.push({frameId:tid,url:safeFrameUrl(target.url),reason});
          },
        });
      }
    };
    const tree=rootTreeRes.frameTree;
    await walk(tree,rootSession,tree.frame.id,null);
    tab.frames=current;
    const refreshCov={
      total:current.size+skippedFrames,
      read:current.size,
      unread:skippedFrames,
      unreadReasons:[...unreadReasons],
      unreadFrames:unreadFrames.map(item=>({...item})),
      ...(ssoQrHost?{ssoQrIframeDetected:true,ssoQrHost}:{}),
    };
    tab._refreshFrameCoverage=refreshCov;
    tab.frameCoverage={
      total:refreshCov.total,
      read:refreshCov.read,
      unread:refreshCov.unread,
      unreadReasons:[...refreshCov.unreadReasons],
      ...(refreshCov.unreadFrames.length?{unreadFrames:refreshCov.unreadFrames.map(item=>({...item}))}:{}),
      ...(ssoQrHost?{ssoQrIframeDetected:true,ssoQrHost}:{}),
    };
    for(const [sid,record]of this.sessions)if(record.tab===tab&&!current.has(record.frameId))this.sessions.delete(sid);
    for(const [objectId,record]of this.objects)if(record.tab===tab&&(!current.has(record.frameId)||current.get(record.frameId).document!==record.document||current.get(record.frameId).sessionId!==record.sessionId))this.objects.delete(objectId);
    if((tab.frameTreeEpoch??0)===startEpoch){
      tab.framesDirty=false;
      tab.framesRefreshedAt=Date.now();
      tab.framesRefreshedEpoch=startEpoch;
      this.callContext.getStore()?.refreshedTabs?.set(tab.key,startEpoch);
    }
    return [...current.values()];
  }
  onEvent(browser,message){
    const record=this.sessions.get(message.sessionId);
    if(message.method==='Target.attachedToTarget'&&message.params?.targetInfo?.type==='iframe'&&message.params?.sessionId){
      const parentRec=this.sessions.get(message.sessionId);
      const parentTab=parentRec?.tab??this.lane.bySession?.get(message.sessionId);
      if(parentTab&&parentTab.browser===browser){
        const tid=message.params.targetInfo.targetId;
        const childSid=message.params.sessionId;
        parentTab.autoAttachedIframes??=new Map();
        if(parentTab.autoAttachedIframes.size>=MAX_TRACKED_FRAMES&&!parentTab.autoAttachedIframes.has(tid)){
          const oldest=parentTab.autoAttachedIframes.keys().next().value;
          if(oldest!==undefined)parentTab.autoAttachedIframes.delete(oldest);
        }
        parentTab.autoAttachedIframes.set(tid,{
          targetId:tid,
          sessionId:childSid,
          url:message.params.targetInfo.url??'',
          parentSessionId:message.sessionId,
          parentFrameId:message.params.targetInfo.parentFrameId||parentRec?.frameId||parentTab.mainFrameId||null,
        });
        this.sessions.set(childSid,{tab:parentTab,frameId:tid,initialized:false});
        this.markDirty(parentTab);
        return true;
      }
    }
    if(message.method==='Target.detachedFromTarget'&&this.sessions.has(message.params?.sessionId)){
      const detached=message.params.sessionId;
      const item=this.sessions.get(detached);this.sessions.delete(detached);item.tab.frames?.delete(item.frameId);
      item.tab.autoAttachedIframes?.delete(item.frameId);
      this.markDirty(item.tab);
      if(item.tab.dialog?.frameSession===detached){
        const closedDialogId=item.tab.activeDialogId??null;
        item.tab.activeDialogId=null;
        item.tab.dialog=null;
        if(item.tab.pendingKeyUps)this.lane.schedulePendingKeyUpFlush?.(item.tab,closedDialogId);
      }
      this.lane.release?.(item.tab);
      return true;
    }
    if(!record||record.tab.browser!==browser)return false;
    const {tab}=record,{method,params={}}=message;
    if(method==='Fetch.requestPaused'){this.lane.onFetchPaused?.(tab,message.sessionId,params);return true;}
    if(method==='Page.frameNavigated'){
      const frame=tab.frames?.get(params.frame.id);if(frame){frame.document=params.frame.loaderId;frame.url=params.frame.url??frame.url;frame.world=undefined;}
      this.markDirty(tab);
      browser.lastActivity=Date.now();
    }
    if(method==='Page.frameAttached'||method==='Page.frameStartedLoading'){
      this.markDirty(tab);
    }
    if(method==='Page.frameDetached'){tab.frames?.delete(params.frameId);this.markDirty(tab);}
    if(method==='Page.javascriptDialogOpening'){
      tab.dialogSeq=(tab.dialogSeq??0)+1;
      tab.activeDialogId=tab.dialogSeq;
      tab.dialog={type:params.type,message:String(params.message??'').slice(0,300),frameSession:message.sessionId,...(params.type==='prompt'?{defaultPrompt:params.defaultPrompt??''}:{})};
      for(const resolve of tab.dialogWaiters.splice(0))resolve();
    }
    if(method==='Page.javascriptDialogClosed'){
      if(!tab.dialog?.frameSession||tab.dialog.frameSession===message.sessionId){
        const closedDialogId=tab.activeDialogId??null;
        tab.activeDialogId=null;
        tab.dialog=null;
        if(tab.pendingKeyUps)this.lane.schedulePendingKeyUpFlush?.(tab,closedDialogId);
        this.lane.release?.(tab);
      }
    }
    if(method==='Page.fileChooserOpened'){
      const frame=tab.frames?.get(record.frameId);
      const node=frame&&params.backendNodeId?this.node(frame,params.backendNodeId):null;
      if(node)tab.lastFileChooserNode=node;
      tab.chooser=node
        ? {multiple:params.mode==='selectMultiple',input:this.lane.idFor(tab,node)}
        : {multiple:params.mode==='selectMultiple',requiresManualPicker:true,reason:'file_system_access_api_no_input'};
    }
    if(method==='Network.requestWillBeSent'||method==='Network.responseReceived'||method==='Network.loadingFinished'||method==='Network.loadingFailed'||method==='Runtime.exceptionThrown'||method==='Runtime.consoleAPICalled'||method==='Log.entryAdded'){
      this.lane.onSubframeEvent?.(tab,message);
    }
    return true;
  }
  invalidate(tab,info){
    const frame=tab.frames?.get(info.id);
    if(frame&&frame.document!==info.loaderId){frame.document=info.loaderId;frame.world=undefined;this.markDirty(tab);}
  }
  async validate(tab,node){
    if(tab.framesDirty===false&&node?.frameId){
      const cached=this.state(tab).get(node.frameId);
      if(cached&&cached.document===node.document&&cached.sessionId===node.sessionId)return;
    }
    await this.refresh(tab);
    this.frame(tab,node);
  }
  async setNetworkEnabled(tab,enabled){
    const sessions=new Set();
    if(tab.sessionId)sessions.add(tab.sessionId);
    for(const frame of this.state(tab).values())if(frame?.sessionId)sessions.add(frame.sessionId);
    for(const [sid,rec] of this.sessions)if(rec.tab===tab&&rec.initialized!==false)sessions.add(sid);
    if(!sessions.size)return false;
    const method=enabled?'Network.enable':'Network.disable';
    const params=enabled?{maxPostDataSize:0}:{};
    if(enabled){
      const key=[...sessions].sort().join('|');
      if(tab._networkEnablePromise&&(!tab._networkEnableKey||tab._networkEnableKey===key)){
        return tab._networkEnablePromise;
      }
      const run=(async()=>{
        const settled=await Promise.allSettled([...sessions].map(sid=>this.raw(tab,sid,method,params,3000)));
        return settled.every(item=>item.status==='fulfilled');
      })();
      tab._networkEnablePromise=run;
      tab._networkEnableKey=key;
      try{
        return await run;
      }finally{
        if(tab._networkEnablePromise===run){
          tab._networkEnablePromise=null;
          tab._networkEnableKey=null;
        }
      }
    }
    tab._networkEnablePromise=null;
    tab._networkEnableKey=null;
    const settled=await Promise.allSettled([...sessions].map(sid=>this.raw(tab,sid,method,params,3000)));
    return settled.every(item=>item.status==='fulfilled');
  }
  prepare(tab,method,params){
    const clean={...params};let frame=null;
    const group=this.callContext.getStore();
    if(group&&!clean.objectGroup){
      if(method==='DOM.resolveNode'){
        clean.objectGroup=group.name;
      }else if(tab?.browser?.source!=='extension'&&(method==='Runtime.evaluate'||method==='Runtime.callFunctionOn')&&clean.returnByValue===false){
        clean.objectGroup=group.name;
      }
    }
    if(params.backendNodeId?.frameId){frame=this.frame(tab,params.backendNodeId);clean.backendNodeId=params.backendNodeId.backendNodeId;}
    const object=this.objects.get(params.objectId);
    if(object){
      frame=this.frame(tab,object);
      clean.objectId=object.raw;
      if(method==='Runtime.releaseObject'){
        this.objects.delete(params.objectId);
        group?.objects?.delete(params.objectId);
      }
    }
    if(params.arguments)clean.arguments=params.arguments.map(arg=>{
      const ref=this.objects.get(arg.objectId);
      if(!ref)return arg;
      this.frame(tab,ref);
      if(frame&&ref.sessionId!==frame.sessionId)this.failStale('Elements belong to different renderer sessions.',tab);
      return {...arg,objectId:ref.raw};
    });
    if(method==='Page.handleJavaScriptDialog'&&tab.dialog?.frameSession)return {sessionId:tab.dialog.frameSession,params:clean,frame};
    return {sessionId:frame?.sessionId??tab.sessionId,params:clean,frame};
  }
  wrap(tab,method,result,frame){
    const context=frame??tab.frames?.get(tab.mainFrameId);
    if(!context)return result;
    const object=value=>{
      if(!value?.objectId)return;
      if(this.objects.size>=MAX_CACHED_OBJECTS){
        const oldest=this.objects.keys().next().value;
        if(oldest!==undefined)this.objects.delete(oldest);
      }
      const virtual=`wcu-object-${++this.objectCounter}`;
      this.objects.set(virtual,{...this.node(context,0),tab,raw:value.objectId});value.objectId=virtual;
      this.callContext.getStore()?.objects.add(virtual);
    };
    object(result.object);object(result.result);
    if(result.node?.backendNodeId)result.node.backendNodeId=this.node(context,result.node.backendNodeId);
    if(method==='DOM.getNodeForLocation'&&result.backendNodeId){
      const hit=tab.frames.get(result.frameId)??context;result.backendNodeId=this.node(hit,result.backendNodeId);
    }
    if(method==='Accessibility.getPartialAXTree')for(const node of result.nodes??[])if(node.backendDOMNodeId)node.backendDOMNodeId=this.node(context,node.backendDOMNodeId);
    return result;
  }
  async readAX(tab,request,timeoutOrOpts=15000){
    const opts=timeoutOrOpts&&typeof timeoutOrOpts==='object'?timeoutOrOpts:{timeoutMs:timeoutOrOpts};
    const rawTimeout=opts.timeoutMs;
    const budget=Math.max(1,Math.min(15000,Number.isFinite(rawTimeout)?Math.floor(rawTimeout):15000));
    const reqDeadline=Number.isFinite(request?.deadlineMs)?request.deadlineMs:Infinity;
    const optDeadline=Number.isFinite(opts.deadlineAt)?opts.deadlineAt:Infinity;
    const deadlineAt=Math.min(Date.now()+budget,reqDeadline,optDeadline);
    const subframeCap=Number.isFinite(opts.subframeTimeoutMs)&&opts.subframeTimeoutMs>0
      ? Math.floor(opts.subframeTimeoutMs)
      : DEFAULT_SUBFRAME_AX_TIMEOUT_MS;
    const rem=()=>{
      const ms=deadlineAt-Date.now();
      if(ms<=0){
        const err=new Error(`BROWSER_TIMEOUT: AX read exceeded ${budget} ms`);
        err.code='BROWSER_TIMEOUT';
        throw err;
      }
      return Math.min(15000,ms);
    };
    const signal=opts.signal??request?.signal??null;
    const timed=start=>runWithTimeout(start,rem(),`BROWSER_TIMEOUT: AX read exceeded ${budget} ms`,signal);
    const frames=await timed(()=>this.refresh(tab,request,{deadlineAt,subframeTimeoutMs:subframeCap})),merged=[],byFrame=new Map();
    const rootFrames=frames.filter(frame=>!frame.parentId);
    const childFrames=frames.filter(frame=>frame.parentId);
    const unreadFrames=[];
    const failedReasons=new Set();
    const [rootTreesRaw,childTreesRaw,ownerResults]=await Promise.all([
      Promise.all(rootFrames.map(async frame=>{
        const ms=rem();
        const res=await runWithTimeout(
          ()=>this.raw(tab,frame.sessionId,'Accessibility.getFullAXTree',{frameId:frame.id},ms),
          ms,
          `BROWSER_TIMEOUT: AX read exceeded ${budget} ms`,
          signal,
        );
        return validateFrameAxResponse(frame,res,tab?.url??'');
      })),
      childFrames.length
        ? runBounded(childFrames,SUBFRAME_AX_CONCURRENCY,async frame=>{
            const left=deadlineAt-Date.now();
            if(left<=0){
              return [frame,null,'frame_timeout'];
            }
            const childTimeout=Math.max(1,Math.min(subframeCap,left));
            try{
              const res=await runWithTimeout(
                ()=>this.raw(tab,frame.sessionId,'Accessibility.getFullAXTree',{frameId:frame.id},childTimeout),
                childTimeout,
                `BROWSER_TIMEOUT: subframe ${frame.id} AX read exceeded ${childTimeout} ms`,
                signal,
              );
              return validateFrameAxResponse(frame,res,'');
            }catch(error){
              const reason=error?.name==='AbortError'||error?.code==='ABORT_ERR'
                ? 'frame_aborted'
                : (isTimeoutError(error)?'frame_timeout':'frame_read_failed');
              return [frame,null,reason];
            }
          },{
            signal,
            deadlineAt,
            onSkip:(frame,_idx,kind)=>[frame,null,kind==='abort'?'frame_aborted':'frame_timeout'],
          })
        : Promise.resolve([]),
      childFrames.length
        ? runBounded(childFrames,SUBFRAME_AX_CONCURRENCY,async frame=>{
            const parent=tab.frames?.get(frame.parentId);
            if(!parent)return [frame,null,null];
            const left=deadlineAt-Date.now();
            if(left<=0)return [frame,parent,null];
            const ownerTimeout=Math.max(1,Math.min(subframeCap,left));
            try{
              const {backendNodeId}=await runWithTimeout(
                ()=>this.raw(tab,parent.sessionId,'DOM.getFrameOwner',{frameId:frame.id},ownerTimeout),
                ownerTimeout,
                `BROWSER_TIMEOUT: subframe ${frame.id} owner lookup exceeded ${ownerTimeout} ms`,
                signal,
              );
              return [frame,parent,backendNodeId];
            }catch{
              return [frame,parent,null];
            }
          },{
            signal,
            deadlineAt,
            onSkip:frame=>[frame,tab.frames?.get(frame.parentId)??null,null],
          })
        : Promise.resolve([]),
    ]);
    const frameTrees=[];
    for(const entry of [...rootTreesRaw,...childTreesRaw]){
      if(!entry)continue;
      const [frame,nodes,failReason]=entry;
      frameTrees.push([frame,nodes]);
      if(failReason){
        unreadFrames.push({frameId:frame.id,url:safeFrameUrl(frame.url||(!frame.parentId?tab?.url:'')),reason:failReason});
        failedReasons.add(failReason);
      }
    }
    const liveFrameCount=tab.frames instanceof Map&&tab.frames.size>0?tab.frames.size:frames.length;
    const refreshBase=tab._refreshFrameCoverage;
    const baseUnreadFrames=Array.isArray(refreshBase?.unreadFrames)
      ? refreshBase.unreadFrames.map(item=>({...item,url:safeFrameUrl(item.url)}))
      : [];
    const baseUnreadCount=Number.isInteger(refreshBase?.unread)?refreshBase.unread:baseUnreadFrames.length;
    const baseReasons=Array.isArray(refreshBase?.unreadReasons)?refreshBase.unreadReasons:[];
    const combinedUnreadFrames=[...baseUnreadFrames,...unreadFrames];
    const ssoQrIframeDetected=refreshBase?.ssoQrIframeDetected===true;
    const ssoQrHost=ssoQrIframeDetected&&typeof refreshBase?.ssoQrHost==='string'&&refreshBase.ssoQrHost
      ? refreshBase.ssoQrHost
      : null;
    tab.frameCoverage={
      total:liveFrameCount+baseUnreadCount,
      read:Math.max(0,liveFrameCount-unreadFrames.length),
      unread:baseUnreadCount+unreadFrames.length,
      unreadReasons:[...new Set([...baseReasons,...failedReasons])],
      ...(combinedUnreadFrames.length?{unreadFrames:combinedUnreadFrames}:{}),
      ...(ssoQrIframeDetected?{ssoQrIframeDetected:true,...(ssoQrHost?{ssoQrHost}:{})}:{}),
    };
    for(const [frame,nodes] of frameTrees){
      if(!nodes)continue;
      const decorated=nodes.map(node=>({...node,nodeId:`${frame.id}|${node.nodeId}`,childIds:node.childIds?.map(id=>`${frame.id}|${id}`),...(node.backendDOMNodeId?{backendDOMNodeId:this.node(frame,node.backendDOMNodeId)}:{})}));
      byFrame.set(frame.id,decorated);merged.push(...decorated);
    }
    if(ownerResults.length){
      let detachedFrameOwnerFallback=0;
      for(const [frame,parent,backendNodeId] of ownerResults){
        if(!parent||!byFrame.has(frame.id))continue;
        const parentNodes=byFrame.get(parent.id);
        const child=byFrame.get(frame.id)?.find(node=>node.role?.value==='RootWebArea');
        if(!parentNodes||!child)continue;
        let owner=backendNodeId!=null?parentNodes.find(node=>node.backendDOMNodeId?.backendNodeId===backendNodeId):null;
        if(!owner){
          // Shadow DOM embedded iframe or ignored owner AX node: attach to parent RootWebArea
          // rather than silently discarding the entire child iframe subtree.
          owner=parentNodes.find(node=>node.role?.value==='RootWebArea')??parentNodes[0];
          if(owner)detachedFrameOwnerFallback++;
        }
        if(owner){
          const existing=Array.isArray(owner.childIds)?owner.childIds:[];
          if(!existing.includes(child.nodeId))owner.childIds=[...existing,child.nodeId];
        }
      }
      if(detachedFrameOwnerFallback>0&&tab.frameCoverage){
        tab.frameCoverage={...tab.frameCoverage,detachedFrameOwnerFallback};
      }
    }
    const allUnread=tab.frameCoverage?.unreadFrames;
    return {
      nodes:merged,
      frames:frames.length,
      coverage:tab.frameCoverage,
      ...(Array.isArray(allUnread)&&allUnread.length?{unreadFrames:allUnread}:{}),
    };
  }
  async world(tab,frame,timeout=5000){
    if(!frame.world)frame.world=(await this.raw(tab,frame.sessionId,'Page.createIsolatedWorld',{frameId:frame.id,worldName:'wcu-frame-read'},timeout)).executionContextId;
    return frame.world;
  }
  async evaluate(tab,frame,expression,timeout=2000){
    const contextId=await this.world(tab,frame,timeout);
    return this.raw(tab,frame.sessionId,'Runtime.evaluate',{expression,contextId,returnByValue:true},timeout);
  }
  async focusedFrame(tab){
    const frames=await this.refresh(tab);
    let focused=frames[0];
    if(frames.length>1){
      const focusProbe=tab.browser?.source==='extension'
        ? (globalThis.dshPageOperations?.expressions?.focusedFrame||"document.hasFocus()&&!['IFRAME','FRAME'].includes(document.activeElement?.tagName)")
        : "(()=>{if(!document.hasFocus())return false;let e=document.activeElement;for(let i=0;i<16&&e&&e.shadowRoot&&e.shadowRoot.activeElement;i++)e=e.shadowRoot.activeElement;return !['IFRAME','FRAME'].includes(e?.tagName);})()";
      const checks=await Promise.allSettled(frames.map(frame=>this.evaluate(tab,frame,focusProbe)));
      for(let i=0;i<frames.length;i++)if(checks[i].status==='fulfilled'&&checks[i].value?.result?.value)focused=frames[i];
    }
    return focused;
  }
  async focusedValue(tab,expression){
    const focused=await this.focusedFrame(tab);
    return this.evaluate(tab,focused,expression);
  }
  async focusedElementObject(tab){
    if(tab.browser?.source==='extension')return null;
    const focused=await this.focusedFrame(tab);
    if(!focused)return null;
    const contextId=await this.world(tab,focused);
    const expr="(()=>{let e=document.activeElement;for(let i=0;i<16&&e&&e.shadowRoot&&e.shadowRoot.activeElement;i++)e=e.shadowRoot.activeElement;if(!e||e===document.body||e===document.documentElement){if(document.body&&(document.body.isContentEditable||document.designMode==='on'))return document.body;return null;}return e;})()";
    const group=this.callContext.getStore();
    const res=await this.raw(tab,focused.sessionId,'Runtime.evaluate',{
      expression:expr,
      contextId,
      returnByValue:false,
      ...(group?{objectGroup:group.name}:{}),
    },2000);
    const rawObjectId=res?.result?.objectId;
    if(!rawObjectId)return null;
    let node=null;
    try{
      const described=await this.raw(tab,focused.sessionId,'DOM.describeNode',{objectId:rawObjectId},1500);
      if(described?.node?.backendNodeId){
        node=this.node(focused,described.node.backendNodeId);
      }
    }catch{}
    this.wrap(tab,'Runtime.evaluate',res,focused);
    return {objectId:res.result.objectId,node,frame:focused};
  }
  async textContains(tab,query,opts={}){
    const hasBudget=Number.isFinite(opts?.timeoutMs)||Number.isFinite(opts?.deadlineAt);
    const deadlineAt=hasBudget
      ? Math.min(
          Number.isFinite(opts?.deadlineAt)?opts.deadlineAt:Infinity,
          Number.isFinite(opts?.timeoutMs)?Date.now()+Math.max(1,Math.floor(opts.timeoutMs)):Infinity,
        )
      : null;
    const rem=(fallback=2000)=>{
      if(deadlineAt===null)return fallback;
      const ms=deadlineAt-Date.now();
      if(ms<=0){
        const err=new Error('BROWSER_TIMEOUT: text check exceeded deadline');
        err.code='BROWSER_TIMEOUT';
        throw err;
      }
      return Math.max(1,Math.min(fallback,ms));
    };
    const frames=deadlineAt!==null
      ? await runWithTimeout(()=>this.refresh(tab,null,{deadlineAt}),rem(15000),'BROWSER_TIMEOUT: text check exceeded deadline')
      : await this.refresh(tab);
    for(const frame of frames){
      try{
        if(tab.browser.source==='extension'){
          const ms=rem(5000);
          const contextId=await this.world(tab,frame,ms);
          const result=await this.raw(tab,frame.sessionId,'DSH.containsText',{contextId,query},rem(5000));
          if(result.result?.value)return {result:{value:true}};
          continue;
        }
        const expression=`(()=>{const safe=${readSafeValue.toString()};const values=[document.body?.innerText||''];const seenRoots=new Set();let budget=8000;const walk=root=>{if(!root||seenRoots.has(root)||budget<=0)return;seenRoots.add(root);if(root!==document&&root.host){try{const txt=String(root.textContent||'');if(txt)values.push(txt);}catch{}}const all=typeof root.querySelectorAll==='function'?root.querySelectorAll('*'):[];for(let i=0;i<all.length&&budget>0;i++){budget--;const el=all[i];if(!el)continue;const t=el.tagName;if(t==='INPUT'||t==='TEXTAREA'||t==='SELECT'){try{if(el.getClientRects().length&&getComputedStyle(el).visibility!=='hidden')values.push(safe(el));}catch{}}if(el.shadowRoot)walk(el.shadowRoot);}};walk(document);return values.join(' ').replace(/\\s+/g,'').toLowerCase().includes(${JSON.stringify(query)})})()`;
        const ms=rem(2000);
        const evalRes=deadlineAt!==null
          ? await runWithTimeout(()=>this.evaluate(tab,frame,expression,ms),ms,'BROWSER_TIMEOUT: text check exceeded deadline')
          : await this.evaluate(tab,frame,expression);
        if(evalRes.result?.value)return {result:{value:true}};
      }catch(error){
        if(frame.parentId!=null)continue;
        throw error;
      }
    }
    return {result:{value:false}};
  }
  async rootPoint(tab,node,point,{check=true}={}){
    let frame=this.frame(tab,node);
    if(!frame||!frame.parentId)return point;
    // Quads in a renderer are relative to that renderer's root viewport.
    // Cross-process boundaries map through the iframe's content quad, which
    // also handles CSS scale/rotation. Same-process coordinates already share
    // the root viewport, but every ancestor still needs an occlusion check.
    let result={...point};const visited=new Set();
    for(;frame?.parentId;){
      if(visited.has(frame.id))this.failStale('Invalid frame ancestry.',tab);visited.add(frame.id);
      const parent=tab.frames.get(frame.parentId);if(!parent)this.failStale('The parent frame was removed.',tab);
      const {backendNodeId}=await this.raw(tab,parent.sessionId,'DOM.getFrameOwner',{frameId:frame.id});
      if(frame.sessionId!==parent.sessionId){
        if(check){
          await this.raw(tab,parent.sessionId,'DOM.scrollIntoViewIfNeeded',{backendNodeId}).catch(()=>{});
          // The parent DOM can hit the iframe before Chromium has moved its
          // compositor input region. Give that update a turn before mapping.
          await this.raw(tab,parent.sessionId,'Runtime.evaluate',{
            expression:tab.browser.source==='extension'?getQuietScript():QUIET_SCRIPT_V2,awaitPromise:true,returnByValue:true
          },1500).catch(()=>{});
          this.frame(tab,node);
        }
        let q=null;
        try{
          const {quads}=await this.raw(tab,parent.sessionId,'DOM.getContentQuads',{backendNodeId});
          q=(quads??[]).find(item=>quadArea(item)>1)??null;
        }catch{}
        if(!q){
          const [{model},parentVp]=await Promise.all([
            this.raw(tab,parent.sessionId,'DOM.getBoxModel',{backendNodeId}),
            this.layoutViewport(tab,parent.sessionId).catch(()=>null),
          ]);
          const rawQuad=model?.content;
          if(!Array.isArray(rawQuad)||rawQuad.length<8)throw new Error('BROWSER_ELEMENT_NOT_VISIBLE: Could not read iframe content box.');
          const ox=Number(parentVp?.pageX??0)||0;
          const oy=Number(parentVp?.pageY??0)||0;
          const vpW=Number(parentVp?.clientWidth??parentVp?.width??0)||0;
          const vpH=Number(parentVp?.clientHeight??parentVp?.height??0)||0;
          if((ox!==0||oy!==0)&&vpW>0&&vpH>0){
            // Normalize document-relative DOM.getBoxModel coordinates to parent viewport coordinates
            // when the raw quad carries scroll offset rather than viewport coordinates.
            const cx=(rawQuad[0]+rawQuad[2]+rawQuad[4]+rawQuad[6])/4;
            const cy=(rawQuad[1]+rawQuad[3]+rawQuad[5]+rawQuad[7])/4;
            const rawInside=cx>=0&&cx<=vpW&&cy>=0&&cy<=vpH;
            const shiftedInside=(cx-ox)>=0&&(cx-ox)<=vpW&&(cy-oy)>=0&&(cy-oy)<=vpH;
            q=!rawInside&&shiftedInside
              ? rawQuad.map((val,idx)=>(idx%2===0?val-ox:val-oy))
              : rawQuad;
          }else{
            q=rawQuad;
          }
        }
        const viewport=(await this.evaluate(tab,frame,'({width:innerWidth,height:innerHeight})')).result.value;
        if(!viewport||!(viewport.width>0)||!(viewport.height>0))throw new Error('BROWSER_ELEMENT_NOT_VISIBLE: The frame viewport has zero size.');
        const u=result.x/viewport.width,v=result.y/viewport.height;
        if(!(u>=0&&u<=1&&v>=0&&v<=1))throw new Error('BROWSER_ELEMENT_NOT_VISIBLE: The point is outside its frame viewport.');
        result={x:q[0]+u*(q[2]-q[0])+v*(q[6]-q[0]),y:q[1]+u*(q[3]-q[1])+v*(q[7]-q[1])};
      }
      if(check){
        const hit=await this.hitAt(tab,parent.sessionId,result);
        let hitFrame=tab.frames.get(hit.frameId),inside=false;
        for(;hitFrame;hitFrame=tab.frames.get(hitFrame.parentId))if(hitFrame.id===frame.id){inside=true;break;}
        if(hit.backendNodeId!==backendNodeId&&!inside)throw new Error('BROWSER_ELEMENT_COVERED: A parent page covers the iframe; inspect the page before retrying.');
      }
      frame=parent;
    }
    return result;
  }
  async layoutViewport(tab,session){
    const metrics=await this.raw(tab,session,'Page.getLayoutMetrics');
    return metrics.cssLayoutViewport??metrics.layoutViewport;
  }
  async hitAt(tab,session,point,viewport){
    // The DOM hit test takes document coordinates. Quads and input dispatch
    // use coordinates relative to the viewport of their renderer.
    const {pageX,pageY}=viewport??await this.layoutViewport(tab,session);
    return this.raw(tab,session,'DOM.getNodeForLocation',{
      x:Math.round(point.x+pageX),y:Math.round(point.y+pageY),
      includeUserAgentShadowDOM:false,ignorePointerEventsNone:false
    });
  }
  async hit(tab,node,point,viewport){
    const frame=this.frame(tab,node);
    const result=await this.hitAt(tab,frame?.sessionId??tab.sessionId,point,viewport);
    return this.wrap(tab,'DOM.getNodeForLocation',result,frame);
  }
  async intercept(tab,enabled){
    const sessions=new Set([tab.sessionId,...[...this.state(tab).values()].map(frame=>frame.sessionId)]);
    const results=await Promise.allSettled([...sessions].map(session=>this.raw(tab,session,'Page.setInterceptFileChooserDialog',{enabled},3000)));
    if(enabled&&results.some(result=>result.status==='rejected'))throw new Error('BROWSER_FILE_CHOOSER_GUARD: Could not suppress the native file chooser; input was not sent.');
  }
  forget(tab){
    if(!tab)return;
    for(const [id,record]of this.objects)if(record.tab===tab)this.objects.delete(id);
    for(const [sid,record]of this.sessions)if(record.tab===tab)this.sessions.delete(sid);
    tab.frames?.clear?.();
    tab.autoAttachedIframes?.clear?.();
    this.markDirty(tab);
  }
}
