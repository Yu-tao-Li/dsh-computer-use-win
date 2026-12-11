import {readFileSync,unwatchFile,watchFile} from 'node:fs';
import {atomicJson} from './takeover.mjs';
import {isQuietCall} from './catalog.mjs';
import {createProgressSummarizer} from './progress-summary.mjs';
import {formatText,overlayLocale,overlayStrings,systemLocale} from './overlay-strings.mjs';

export function isDesktopTool(name=''){
  return /^(?:mcp__wincu__)?windows_computer_use_(?!health$|tools$)[a-z_]+$/.test(name);
}

export const ACTIVITY_IDLE_MS=30000;
// After a turn ends the overlay keeps its last state this long, so the user
// can read the result without raising the DSH window.
export const PROGRESS_LINGER_MS=20000;
// Bounded history: the most recent steps, older steps keep only the tail of
// their text, the current step keeps more.
const MAX_STEPS=24,MAX_ACTIONS=6,OLD_STEP_TEXT=400,CURRENT_TEXT=1200,INTENT_TEXT=300;

const callArguments=value=>{
  if(typeof value==='string')try{return JSON.parse(value);}catch{return {};}
  return value&&typeof value==='object'?value:{};
};
const shortName=name=>String(name??'').replace(/^(?:mcp__wincu__)?windows_computer_use_/,'');
const cleanText=text=>text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,'');
// Keep UTF-16 limits while moving a cut away from a surrogate pair boundary.
const high=code=>code>=0xD800&&code<=0xDBFF;
const low=code=>code>=0xDC00&&code<=0xDFFF;
const headText=(text,limit)=>{
  let end=Math.min(text.length,limit);
  if(end<text.length&&high(text.charCodeAt(end-1))&&low(text.charCodeAt(end)))end--;
  return text.slice(0,end);
};
const lastText=(text,limit)=>{
  let start=Math.max(0,text.length-limit);
  if(start>0&&low(text.charCodeAt(start))&&high(text.charCodeAt(start-1)))start++;
  return text.slice(start);
};
const tail=(text,limit)=>text.length>limit?'…'+lastText(text,limit-1):text;

// Plain-language names for what a call does, in the overlay's language. They
// come from the tool name and the shape of the call (page or window, which
// special element, how many batch steps) and never from values: no typed text,
// URLs, selectors or coordinates.
export function actionLabel(name,args={},locale='zh'){
  const tool=shortName(name),words=overlayStrings(locale);
  if(tool==='batch'){
    const steps=Array.isArray(args.steps)?args.steps:[];
    const kinds=[...new Set(steps.map(step=>actionLabel(step?.action,{...callArguments(step?.arguments),browserTab:args.browserTab},locale)).filter(Boolean))];
    const n=steps.length,few=n%10>=2&&n%10<=4&&(n%100<12||n%100>14);
    const count=formatText(n===1?words.batchOne:few?words.batchFew:words.batch,n);
    if(!kinds.length)return count;
    const listed=kinds.slice(0,2).join(words.listSeparator);
    return formatText(words.batchKinds,count,kinds.length>2?formatText(words.batchMore,listed):listed);
  }
  if(tool==='set_value'){
    const id=String(args.elementId??'');
    if(/(?:^|:)new-tab$/.test(id))return words.newTab;
    if(/:address$/.test(id))return words.openAddress;
    if(/:connect$/.test(id))return words.connectBrowser;
    return words.fillIn;
  }
  const label=words.labels[tool];
  if(!label)return '';
  return label.length>1&&!args.browserTab?label[1]:label[0];
}

// DSH's stop button aborts a call with a plain object ({kind:'user'}), and its
// MCP client passes that object on as the error, so the agent would read
// "Error: [object Object]". Say what happened instead.
export function readableAbort(exec,result){
  if(!result?.isError||!exec.signal?.aborted||result.error?.message!=='[object Object]')return result;
  const message=exec.signal.reason?.kind==='user'
    ?'COMPUTER_USE_STOPPED_IN_DSH: Stopped with the DSH stop button. Do not retry in this turn; a new user turn or continue request can use the desktop again.'
    :'COMPUTER_USE_CANCELLED: DSH cancelled this call before completion.';
  return {...result,content:[{type:'text',text:'Error: '+message}],error:{...result.error,message}};
}

const newProgress=(startedAt=Date.now())=>({status:'waiting',step:0,tool:'',action:'',reasoning:'',reply:'',steps:[],startedAt});
// One entry per model step: the actions it took and the text DSH showed for it.
function stepEntry(progress,step){
  let entry=progress.steps.at(-1);
  if(entry?.step===step)return entry;
  for(const old of progress.steps){old.reasoning=tail(old.reasoning,OLD_STEP_TEXT);old.reply=tail(old.reply,OLD_STEP_TEXT);}
  entry={step,actions:[],reasoning:'',reply:''};progress.steps.push(entry);
  if(progress.steps.length>MAX_STEPS)progress.steps.splice(0,progress.steps.length-MAX_STEPS);
  return entry;
}
function addAction(progress,label){
  const entry=stepEntry(progress,progress.step||1),action={label,state:'running'};
  entry.actions.push(action);if(entry.actions.length>MAX_ACTIONS)entry.actions.splice(0,entry.actions.length-MAX_ACTIONS);
  progress.action=label;return action;
}

// The host knows turn boundaries; the stdio worker only knows individual calls.
// Keep this lease outside the worker so tool-list reloads preserve the series.
// getLocale gives the DSH interface language; the overlay, its step names and
// its AI summary use it (#74). An idle publisher writes nothing, so the caller
// asks for a write with refresh() when the language changes or before a
// preview opens; otherwise the preview kept the language of the last series.
// The chat's task list shows DeepSeek's own plan, so with requirePlan the
// first computer-use call of a turn must carry one (the display-only plan
// argument). A call without it is answered at once and nothing runs; the
// model repeats it with a plan. The chat drops that refused call. requirePlan
// is read on every call, so the setting applies at once.
export const PLAN_REQUIRED="PLAN_REQUIRED: Nothing was done. The first Windows Computer Use call of each turn must include plan, the turn's 3–6 main tasks, short, in the user's language, and task, the 1-based plan task it serves. Repeat this call with plan and task.";
const hasPlan=args=>Array.isArray(args.plan)&&args.plan.some(item=>typeof item==='string'&&item.trim());
// Stopping DSH's control of the desktop (Esc or the user's stop key)
// stops the DeepSeek turn as well, as DSH's own stop button does: the turn's
// agent is cancelled and its queued messages stay. The server records each
// such stop in stateFile (stoppedAt), so a stop between two calls, while the
// model is still thinking, ends the turn too.
const STOPPED_BY_USER=/COMPUTER_USE_STOPPED_BY_USER/;
const stoppedByUser=result=>STOPPED_BY_USER.test(result?.error?.message??'')||Array.isArray(result?.content)&&result.content.some(part=>typeof part?.text==='string'&&STOPPED_BY_USER.test(part.text));
export function installActivity(ctx,file,{idleMs=ACTIVITY_IDLE_MS,lingerMs=PROGRESS_LINGER_MS,getSettings=()=>({}),getLocale=systemLocale,summaryOptions={},requirePlan=false,stateFile,stateIntervalMs=150}={}){
  let owner,lingering,closed=false,needsPublish=true;
  const stopTurn=(target,agent)=>{
    const phase=agent?.phase;
    if(closed||!target||owner!==target||target.stopped||agent?.session?.id!==target.id||
      phase?.kind!=='running'||phase.turn!==target.turn||typeof agent.cancel!=='function')return;
    target.stopped=true;
    const warn=error=>{
      try{ctx.logger?.warn?.('dsh-computer-use-win: could not stop the turn: %s',error?.message??error);}catch{}
    };
    try{Promise.resolve(agent.cancel({kind:'user'},{keepInbox:true})).catch(warn);}catch(error){warn(error);}
  };
  const readStop=()=>{
    if(!stateFile)return null;
    try{
      const {stoppedAt,stopEventSeriesKey}=JSON.parse(readFileSync(stateFile,'utf8'));
      return Number.isFinite(stoppedAt)?{at:stoppedAt,key:stopEventSeriesKey}:null;
    }catch{return null;}
  };
  let seenStoppedAt=readStop()?.at??0;
  const consumeStop=target=>{
    const stop=readStop();
    if(!stop||stop.at<=seenStoppedAt)return;
    seenStoppedAt=stop.at;
    if(target&&target.key===stop.key&&stop.at>=target.startedAt)stopTurn(target,target.agent);
  };
  if(stateFile){
    const onState=()=>consumeStop(owner);
    watchFile(stateFile,{interval:stateIntervalMs,persistent:false},onState);
    ctx.effect(()=>()=>unwatchFile(stateFile,onState));
  }
  // The turn of each session whose plan has been given.
  const planned=new Map();
  let timer,wakeAt;
  const locale=()=>overlayLocale(getLocale());
  // A turn's text that arrived before its first computer-use call (usually the
  // model deciding to use the browser). Kept in memory only, per running turn,
  // and shown only if that turn starts using the computer.
  const early=new Map();
  // The start of each step's reply, in memory only. While a reply streams the
  // file keeps its last characters so the overlay follows the end; when the
  // turn finishes, a final reply longer than that is shown from its start.
  const replyStarts=new WeakMap();
  const summaries=createProgressSummarizer(ctx,{...summaryOptions,getSettings,getLocale:locale,onChange:()=>{if(!closed)publish();}});
  const expireIdle=()=>{if(owner&&owner.pending===0&&!owner.otherPending&&Date.now()-owner.lastActive>=idleMs)owner=undefined;};
  let lastPublishWarning=0;
  const schedule=()=>{
    const next=closed?Infinity:owner||needsPublish?Date.now()+1000:lingering?.until??Infinity;
    if(timer&&Number.isFinite(next)&&wakeAt<=next)return;
    clearTimeout(timer);timer=undefined;
    if(!Number.isFinite(next))return;
    wakeAt=next;
    timer=setTimeout(()=>{timer=undefined;publish();},Math.max(0,next-Date.now()));
    timer.unref();
  };
  const markDirty=()=>{needsPublish=true;schedule();};
  const publish=()=>{try{
    needsPublish=true;expireIdle();
    if(lingering&&(owner||Date.now()>=lingering.until))lingering=undefined;
    const shown=owner??lingering?.owner;
    summaries.update(shown);
    // Only the overlay reads this text. While it is off the text stays in
    // memory, so turning it on mid-turn still shows the whole turn.
    atomicJson(file,{active:!!owner,sessionId:owner?.id??null,turn:owner?.turn??null,indicator:!!owner?.desktop,expiresAt:owner?Date.now()+5000:0,locale:locale(),
      ...(shown&&getSettings().progressOverlayEnabled!==false?{progress:shown.progress}:{}),...(!owner&&lingering?{lingerUntil:lingering.until}:{})});
    needsPublish=false;
  }catch(error){
    needsPublish=true;
    // Display diagnostics must never turn an already completed action into a
    // failed tool result or prevent pending counters from being released.
    if (!closed && Date.now()-lastPublishWarning>10000) {lastPublishWarning=Date.now();try{ctx.logger.warn?.('Progress display unavailable: %s', error.message);}catch{}}
  }finally{schedule();}
  };
  publish();
  const startOwner=(session,turn)=>{
    const seed=early.get(session.id);early.delete(session.id);
    const progress=newProgress(seed?.turn===turn?seed.startedAt:Date.now());
    if(seed?.turn===turn&&seed.step){
      progress.step=seed.step;const entry=stepEntry(progress,seed.step);
      entry.reasoning=progress.reasoning=seed.reasoning;entry.reply=progress.reply=seed.reply;
      if(seed.reasoning){progress.intent=headText(seed.reasoning,INTENT_TEXT);progress.intentStep=seed.step;}
    }
    return progress;
  };
  ctx.on('tools/execute',async(exec,next)=>{
    const session=exec.agent?.session;
    const turn=exec.agent?.phase?.kind==='running'?exec.agent.phase.turn:undefined;
    if(!isDesktopTool(exec.name)){
      // Another DSH tool inside a computer-use turn gets a line in the step
      // history when it has a plain-language name; nothing else changes.
      const label=owner&&session?.id===owner.id&&turn===owner.turn?actionLabel(exec.name,callArguments(exec.arguments),locale()):'';
      if(!label)return next();
      const current=owner,progress=current.progress,action=addAction(progress,label);
      current.otherPending=(current.otherPending??0)+1;
      progress.status='acting';markDirty();if(getSettings().progressOverlayEnabled!==false)publish();
      try{const result=await next();action.state=result?.isError?'error':'done';return result;}
      catch(error){action.state='error';throw error;}
      finally{current.otherPending=Math.max(0,(current.otherPending??1)-1);current.lastActive=Date.now();if(owner===current&&current.pending===0&&current.otherPending===0&&progress.action===label){progress.status='waiting';progress.action='';}if(owner===current&&getSettings().progressOverlayEnabled!==false)publish();markDirty();}
    }
    if(exec.signal?.aborted)return readableAbort(exec,await next());
    if(session&&turn!==undefined){
      if(typeof requirePlan==='function'?requirePlan():requirePlan){
        if(hasPlan(callArguments(exec.arguments)))planned.set(session.id,turn);
        else if(planned.get(session.id)!==turn)return {isError:true,content:[{type:'text',text:'Error: '+PLAN_REQUIRED}],error:{message:PLAN_REQUIRED}};
      }
      expireIdle();
      if(owner&&owner.id!==session.id)throw Error('COMPUTER_USE_BUSY: Another conversation is using the desktop. Wait for that operation series to finish or stop it before retrying.');
      if(!owner||owner.turn!==turn){
        // Consume any older event before publishing a new desktop owner.
        seenStoppedAt=Math.max(seenStoppedAt,readStop()?.at??0);
        owner={id:session.id,session,turn,key:JSON.stringify([session.id,turn]),agent:exec.agent,
          startedAt:Date.now(),pending:0,lastActive:Date.now(),desktop:false,progress:startOwner(session,turn)};
        lingering=undefined;
      }
      const current=owner;
      current.agent=exec.agent;
      // Browser-lane calls run in the background, and listing windows or waiting
      // touches nothing: they keep the series and its turn, but only a desktop
      // call turns on the screen indicator.
      const args=callArguments(exec.arguments),tool=shortName(exec.name);
      if(!isQuietCall(tool,args))current.desktop=true;
      const action=addAction(current.progress,actionLabel(tool,args,locale())||tool);
      current.pending++;current.progress.status='acting';current.progress.tool=tool;publish();
      try{
        const result=readableAbort(exec,await next());
        if(result?.isError&&stoppedByUser(result)&&owner===current){
          stopTurn(current,exec.agent);
          const stop=readStop();
          if(stop?.key===current.key)seenStoppedAt=Math.max(seenStoppedAt,stop.at);
        }
        action.state=result?.isError?'error':'done';current.progress.lastAction={tool,status:result?.isError?'error':'returned'};return result;}
      catch(error){action.state='error';current.progress.lastAction={tool,status:'error'};throw error;}
      finally{current.pending--;current.lastActive=Date.now();if(owner===current&&current.pending===0&&!current.otherPending){current.progress.status='waiting';current.progress.tool='';current.progress.action='';}if(owner===current)publish();}
    }
    return readableAbort(exec,await next());
  },{global:true});
  ctx.on('session/event',(session,event)=>{
    const turn=event.data?.turn;
    if(event.type==='turn/end'){
      early.delete(session.id);
      if(planned.get(session.id)===turn)planned.delete(session.id);
      if(owner?.id===session.id&&owner.turn===turn){
        const kind=event.data.reason?.kind,progress=owner.progress;
        progress.status=kind==='aborted'?'stopped':kind==='error'?'failed':'done';
        progress.endedAt=Date.now();progress.tool='';progress.action='';
        const last=progress.steps.at(-1),start=last&&replyStarts.get(last);
        if(start&&start.length>CURRENT_TEXT){last.reply=headText(start.text,CURRENT_TEXT-1)+'…';if(progress.step===last.step)progress.reply=last.reply;}
        lingering=lingerMs>0?{owner,until:Date.now()+lingerMs}:undefined;owner=undefined;publish();
      }
      return;
    }
    const step=Number.isSafeInteger(event.data?.step)?event.data.step:undefined;
    if(event.type==='step/start')stepStarted(session.id,turn,step);
    // Older hosts recorded streamed text as assistant/chunk session events.
    const chunk=event.type==='assistant/chunk'?event.data.chunk:undefined;
    if(chunk)acceptText(session.id,turn,step,chunk);
  },{global:true});
  // DSH streams the model's output as agent/assistant-stream frames: a start
  // frame names the turn and step of one model attempt, its chunk frames carry
  // the text, and an abandoned attempt is retried from the start.
  const attempts=new Map(),retried=new Set();
  ctx.on('agent/assistant-stream',({agent,frame}={})=>{
    const sessionId=agent?.session?.id;
    if(!sessionId||!frame)return;
    if(frame.type==='start'){
      if(!Number.isSafeInteger(frame.turn))return;
      const key=JSON.stringify([sessionId,frame.turn,frame.step]);
      attempts.set(frame.attemptId,{sessionId,turn:frame.turn,step:Number.isSafeInteger(frame.step)?frame.step:undefined,key});
      while(attempts.size>32)attempts.delete(attempts.keys().next().value);
      if(retried.delete(key))clearStepText(sessionId,frame.turn,frame.step);
      stepStarted(sessionId,frame.turn,frame.step);
      return;
    }
    const attempt=attempts.get(frame.attemptId);
    if(!attempt)return;
    if(frame.type==='end'){
      attempts.delete(frame.attemptId);
      if(frame.outcome?.kind==='abandoned'){retried.add(attempt.key);while(retried.size>32)retried.delete(retried.values().next().value);}
      return;
    }
    if(frame.type==='chunk')acceptText(sessionId,attempt.turn,attempt.step,frame.chunk);
  },{global:true});
  function stepStarted(sessionId,turn,step){
    if(turn===undefined)return;
    if(owner?.id===sessionId&&owner.turn===turn){
      const progress=owner.progress;
      if(step===undefined||step===progress.step&&progress.steps.at(-1)?.step===step)return;
      progress.step=step;stepEntry(progress,step);
      progress.reasoning='';progress.reply='';progress.status='waiting';markDirty();
      return;
    }
    const seed=early.get(sessionId);
    if(seed?.turn===turn&&seed.step===step)return;
    early.set(sessionId,{turn,step:step??0,reasoning:'',reply:'',startedAt:seed?.turn===turn?seed.startedAt:Date.now()});
    while(early.size>8)early.delete(early.keys().next().value);
  }
  function clearStepText(sessionId,turn,step){
    if(owner?.id===sessionId&&owner.turn===turn){
      const entry=owner.progress.steps.find(item=>item.step===step);
      if(entry){entry.reasoning='';entry.reply='';replyStarts.delete(entry);}
      if(owner.progress.step===step){owner.progress.reasoning='';owner.progress.reply='';}
      markDirty();
    } else {const seed=early.get(sessionId);if(seed?.turn===turn&&seed.step===step){seed.reasoning='';seed.reply='';}}
  }
  // Only text already emitted by the host is displayed; never synthesize
  // reasoning or copy tool arguments, user prompts or another session.
  function acceptText(sessionId,turn,step,chunk){
    const field=chunk?.type==='reasoning-delta'?'reasoning':chunk?.type==='text-delta'?'reply':null;
    const text=field&&typeof chunk.text==='string'?cleanText(chunk.text):'';
    if(!text||turn===undefined)return;
    if(!owner||owner.id!==sessionId||owner.turn!==turn){
      const seed=early.get(sessionId);
      if(seed?.turn===turn&&(step===undefined||seed.step===step))seed[field]=lastText(seed[field]+text,CURRENT_TEXT);
      return;
    }
    const progress=owner.progress;
    owner.lastActive=Date.now();
    // The turn's first reasoning usually restates the task; the summary needs it.
    if(field==='reasoning'){
      const at=step??progress.step;
      if(progress.intentStep===undefined)progress.intentStep=at;
      if(progress.intentStep===at&&(progress.intent??'').length<INTENT_TEXT)progress.intent=headText((progress.intent??'')+text,INTENT_TEXT);
    }
    if(step!==undefined&&step!==progress.step){progress.step=step;progress.reasoning='';progress.reply='';}
    const entry=stepEntry(progress,progress.step||1);
    const prev = progress[field];
    const next = lastText(prev + text, CURRENT_TEXT);
    progress[field] = next;
    entry[field] = entry[field] === prev ? next : lastText(entry[field] + text, CURRENT_TEXT);
    if(field==='reply'){
      const start=replyStarts.get(entry)??{text:'',length:0};
      if(start.text.length<CURRENT_TEXT)start.text=headText(start.text+text,CURRENT_TEXT);
      start.length+=text.length;replyStarts.set(entry,start);
    }
    progress.status=field==='reasoning'?'thinking':'replying';
    markDirty();
  }
  ctx.effect(()=>()=>{closed=true;summaries.close();owner=undefined;lingering=undefined;early.clear();publish();});
  return {refresh(){if(!closed)try{publish();}catch(error){ctx.logger.error(error);}}};
}
