import {randomUUID} from 'node:crypto';
import {formatText,overlayStrings} from './overlay-strings.mjs';

export const SUMMARY_INTERVAL_MS=10000;
export const SUMMARY_FIRST_DELAY_MS=1500;
export const SUMMARY_TIMEOUT_MS=8000;
export const SUMMARY_MAX_TOKENS=192;
export const SUMMARY_INPUT_CHARS=2400;
const SUMMARY_HISTORY=8;
const clean=text=>String(text??'').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,'');
const tail=(text,limit)=>{text=clean(text).trim();return text.length>limit?'…'+text.slice(-(limit-1)):text;};
const ENDED={done:'summaryDone',stopped:'summaryStopped',failed:'summaryFailed'};
export const isEnded=progress=>Object.hasOwn(ENDED,progress?.status??'');

// The model sees the step history (plain-language action names and the text
// DSH already showed), never tool arguments, screenshots, user prompts or the
// conversation. Oldest material is dropped first to stay within the bound.
// Its labels are in the overlay's language, like the summary it asks for.
export function summaryInput(progress,limit=SUMMARY_INPUT_CHARS,locale='zh'){
  const words=overlayStrings(locale);
  const steps=Array.isArray(progress.steps)?progress.steps:[];
  const state=words[ENDED[progress.status]??'summaryRunning'];
  const intent=tail(progress.intent??'',300);
  const head=formatText(words.summaryHead,state,progress.step||1)+(intent?'\n'+formatText(words.summaryIntent,intent):'');
  const stepLine=(step,actions,said)=>(actions?formatText(words.summaryStepActions,step,actions):formatText(words.summaryStepLine,step))+(said?'\n  '+formatText(words.summarySaid,said):'');
  const lines=steps.map((entry,index)=>{
    const last=index===steps.length-1;
    const actions=(entry.actions??[]).map(action=>action.state==='error'?formatText(words.actionError,action.label):action.state==='running'?formatText(words.actionRunning,action.label):action.label).join(words.listSeparator);
    return stepLine(entry.step,actions,tail(entry.reasoning,last?500:160));
  });
  if(!steps.length&&(progress.reasoning||progress.action||progress.tool))lines.push(stepLine(progress.step||1,progress.action||progress.tool||'',progress.reasoning?tail(progress.reasoning,500):''));
  const reply=tail(progress.reply||steps.at(-1)?.reply||'',600);
  const foot=reply?'\n'+formatText(words.summaryReply,reply):'';
  let body=lines.join('\n');
  while(body.length+head.length+foot.length+2>limit&&lines.length>1){lines.shift();body='…\n'+lines.join('\n');}
  return `${head}\n${body}${foot}`.slice(-limit);
}
const hasMaterial=progress=>Boolean(progress.steps?.some(entry=>entry.actions?.length||entry.reasoning||entry.reply)||progress.action||progress.tool||progress.reasoning||progress.reply);

// Use the exact route of this session, without tools, screenshots, user prompts
// or full conversation history. This is an optional auxiliary model request.
export async function summarizeProgress(ctx,session,input,signal,locale='zh'){
  signal.throwIfAborted();
  const llm=typeof ctx.get==='function'?ctx.get('llm'):ctx.llm;
  const route=session.requestHeader?.()?.config;
  if(!llm?.prepareCall||!route?.provider||!route?.model)throw Error('Progress summary model is unavailable');
  const call=await llm.prepareCall({provider:route.provider,model:route.model,maxTokens:SUMMARY_MAX_TOKENS},signal,(controls,model)=>{
    const effort=model.reasoning?.efforts?.[0]?.id;
    return {...controls,...(effort===undefined?{}:{reasoningEffort:effort})};
  });
  signal.throwIfAborted();
  const options={...call.config,sessionId:session.id,purpose:'computer-use-progress',signal,
    system:overlayStrings(locale).summarySystem,
    messages:[{id:randomUUID(),role:'user',source:{kind:'computer-use-progress'},content:[{type:'text',text:input}]}]};
  let text='',finish;
  for await(const chunk of call.stream(options)){
    signal.throwIfAborted();
    if(chunk.type==='text-delta')text=(text+clean(chunk.text)).slice(0,240);
    if(chunk.type==='finish')finish=chunk.reason?.kind;
  }
  signal.throwIfAborted();
  if(!text.trim()||!['stop','max-tokens'].includes(finish))throw Error('Progress summary did not produce a usable answer');
  return text.trim();
}

// Driven by the activity heartbeat, never another agent turn. One request per
// turn is in flight at a time; a new step does not cancel it, so a fast
// sequence of short steps still gets summaries. The interval bounds the paid
// calls; when the turn ends one final summary describes the result.
export function createProgressSummarizer(ctx,{getSettings=()=>({}),getLocale=()=>'zh',onChange=()=>{},
  intervalMs=SUMMARY_INTERVAL_MS,timeoutMs=SUMMARY_TIMEOUT_MS,initialDelayMs=SUMMARY_FIRST_DELAY_MS,
  now=Date.now,request=summarizeProgress}={}){
  let current,key='',firstSeen=0,lastStarted=-Infinity,lastInput='',lastTimedOutInput='',inFlight,finalDone=false;
  const abort=()=>{if(inFlight){inFlight.controller.abort();inFlight=undefined;}};
  const clear=()=>{abort();current=undefined;key='';lastInput='';lastTimedOutInput='';finalDone=false;lastStarted=-Infinity;};
  const update=owner=>{
    const settings=getSettings();
    if(!owner||settings.progressOverlayEnabled===false||settings.progressOverlayMode!=='summary'){
      clear();if(owner){owner.progress.displayMode='source';owner.progress.summary='';owner.progress.summaryStatus='';owner.progress.summaries=[];}return;
    }
    const nextKey=JSON.stringify([owner.id,owner.turn]);
    if(current!==owner||key!==nextKey){clear();current=owner;key=nextKey;firstSeen=now();
      Object.assign(owner.progress,{summary:'',summaryStatus:'waiting',summaries:[]});}
    const progress=owner.progress,ended=isEnded(progress);
    progress.displayMode='summary';
    if(inFlight){
      // The result of a running request would be superseded by the final one.
      if(!ended||inFlight.final)return;
      abort();
    }
    if(ended?finalDone:!hasMaterial(progress)||now()-firstSeen<initialDelayMs||now()-lastStarted<intervalMs)return;
    const locale=getLocale(),input=summaryInput(progress,SUMMARY_INPUT_CHARS,locale);
    if(!ended&&input===lastInput)return;
    const prevLastInput=lastInput;
    const controller=new AbortController(),ticket={controller,key,owner,final:ended,step:progress.step||1,timedOut:false};
    inFlight=ticket;lastStarted=now();lastInput=input;if(ended)finalDone=true;
    progress.summaryStatus='working';
    const expired=setTimeout(()=>{ticket.timedOut=true;controller.abort();},timeoutMs);expired.unref?.();
    let onAbort;
    const cancelled=new Promise((_,reject)=>{
      onAbort=()=>reject(Error('Progress summary cancelled'));
      controller.signal.addEventListener('abort',onAbort,{once:true});
    });
    Promise.race([Promise.resolve().then(()=>{controller.signal.throwIfAborted();return request(ctx,owner.session,input,controller.signal,locale);}),cancelled]).then(text=>{
      if(inFlight!==ticket||controller.signal.aborted)return;
      const value=clean(text).trim().slice(0,240);
      if(!value){progress.summaryStatus='unavailable';return;}
      lastTimedOutInput='';
      progress.summary=value;progress.summaryStatus='ready';progress.summaryStep=ticket.step;progress.summaryFinal=ticket.final;
      const history=progress.summaries??=[];
      if(history.at(-1)?.text!==value)history.push({step:ticket.step,text:value,final:ticket.final});
      if(history.length>SUMMARY_HISTORY)history.splice(0,history.length-SUMMARY_HISTORY);
    },()=>{
      if(inFlight===ticket){
        progress.summaryStatus='unavailable';
        // Non-timeout errors keep lastInput=input so identical inputs do not spin
        // in a retry loop. On a transient timeout, advance the cooldown clock and
        // allow at most one bounded recovery retry after intervalMs without leaking
        // a permanently poisoned lastInput or causing an infinite retry loop.
        if(ticket.timedOut&&!ticket.final){
          lastStarted=now();
          if(lastTimedOutInput!==input){
            lastTimedOutInput=input;
            lastInput=prevLastInput;
          }
        }
      }
    }).finally(()=>{
      clearTimeout(expired);
      if(onAbort)controller.signal.removeEventListener('abort',onAbort);
      if(inFlight===ticket){inFlight=undefined;try{onChange();}catch(error){ctx.logger?.warn?.('Progress summary display update failed: %s',error.message);}}
    });
  };
  return {update,close:clear};
}

// ============================================================================
// M8 Macro-Milestone & Hidden-Op Working Anchor (strictly zero-secret / zero-PII)
// ============================================================================

export const MACRO_MILESTONE_DEFAULTS = Object.freeze({
  maxMilestones: 6,
  maxChars: 420,
});

const SAFE_CLIPBOARD_KINDS = new Set(['text', 'image', 'files', 'html', 'binary']);
const OBSERVATION_NOISE_ACTIONS = new Set([
  'snapshot', 'accessibility_tree', 'screenshot', 'ocr', 'element_info',
  'find', 'list_windows', 'health', 'wait', 'wait_for', 'hover', 'move',
  'mouse_move', 'mousemove', 'focus', 'blur', 'inspect', 'read',
  '\u8bfb\u53d6\u9875\u9762\u5185\u5bb9', '\u67e5\u770b\u5c4f\u5e55', '\u7b49\u5f85',
]);

const SECRET_BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const SECRET_JWT_RE = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?/g;
const SECRET_API_KEY_RE = /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|glpat|xox[baprs]|AIza|AKIA)[-_A-Za-z0-9]{8,}\b/g;
const SECRET_KV_RE = /\b(?:token|access_token|refresh_token|id_token|api[_-]?key|apikey|secret|password|passwd|pwd|auth|authorization|session|sid|cookie|jwt|sig|signature|credential|otp|pin|cvv|ssn)\s*[=:]\s*[^\s|),;]+/gi;
const PII_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PII_SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const PII_CN_MOBILE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const PII_PHONE_RE = /(?<!\d)(?:\+?\d{1,3}[-.\s])?(?:\(\d{3}\)|\d{3})[-.\s]\d{3}[-.\s]\d{4}(?!\d)/g;
const PII_CARD_RE = /(?<!\d)(?:\d[ -]?){13,19}(?!\d)/g;
const SECRET_LONG_HEX_RE = /\b[a-fA-F0-9]{24,}\b/g;
const QUERY_OR_HASH_RE = /[?#][^\s|)]*/g;

function containsSecretOrPii(raw) {
  const s = String(raw ?? '');
  if (!s) return false;
  for (const re of [
    SECRET_BEARER_RE,
    SECRET_JWT_RE,
    SECRET_API_KEY_RE,
    SECRET_KV_RE,
    PII_EMAIL_RE,
    PII_SSN_RE,
    PII_CN_MOBILE_RE,
    PII_PHONE_RE,
    PII_CARD_RE,
    SECRET_LONG_HEX_RE,
  ]) {
    re.lastIndex = 0;
    if (re.test(s)) return true;
  }
  return false;
}

function scrubAnchorString(raw) {
  let s = clean(raw).replace(/\s+/g, ' ').trim();
  if (!s) return '';
  s = s.replace(SECRET_BEARER_RE, '[redacted]');
  s = s.replace(SECRET_JWT_RE, '[redacted]');
  s = s.replace(SECRET_API_KEY_RE, '[redacted]');
  s = s.replace(SECRET_KV_RE, '[redacted]');
  s = s.replace(QUERY_OR_HASH_RE, '');
  s = s.replace(PII_EMAIL_RE, '[redacted]');
  s = s.replace(PII_SSN_RE, '[redacted]');
  s = s.replace(PII_CN_MOBILE_RE, '[redacted]');
  s = s.replace(PII_PHONE_RE, '[redacted]');
  s = s.replace(PII_CARD_RE, '[redacted]');
  s = s.replace(SECRET_LONG_HEX_RE, '[redacted]');
  return s.replace(/\s+/g, ' ').trim();
}

function extractSafeOrigin(raw) {
  const s = clean(raw).trim();
  if (!s) return '';
  try {
    const withProto = /^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`;
    const u = new URL(withProto);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      const host = u.host.toLowerCase().replace(/\.+$/, '');
      if (host && !containsSecretOrPii(host)) return host.slice(0, 48);
      return 'origin';
    }
    if (u.protocol === 'file:') return 'file';
    if (u.protocol === 'about:' || u.protocol === 'chrome:' || u.protocol === 'edge:') {
      const page = `${u.protocol}${u.hostname || u.pathname.replace(/^\/+/, '').split('/')[0] || ''}`.toLowerCase();
      return !containsSecretOrPii(page) ? page.slice(0, 32) : 'page';
    }
    return '';
  } catch {
    const stripped = s
      .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
      .replace(/^[^/@\s]+@/, '')
      .split(/[/?#\s]/, 1)[0]
      .toLowerCase()
      .replace(/[^a-z0-9.:-]/g, '');
    if (stripped && stripped.includes('.') && !containsSecretOrPii(stripped)) {
      return stripped.slice(0, 48);
    }
    return '';
  }
}

function extractSafeBasename(raw, fallback = 'file') {
  const s = clean(raw).trim();
  if (!s) return fallback;
  const noQuery = s.split(/[?#]/, 1)[0];
  const segments = noQuery.split(/[\\/]+/).filter(Boolean);
  const rawBase = segments.length > 0 ? segments[segments.length - 1] : '';
  const strippedRaw = rawBase.replace(/^\$+/, '');
  const base = strippedRaw.replace(/[^\w.-]+/g, '_').replace(/^\.+/, '');
  if (!base || containsSecretOrPii(strippedRaw) || containsSecretOrPii(base)) {
    const extMatch = /\.([a-z0-9]{1,8})$/i.exec(base);
    return extMatch ? `${fallback}.${extMatch[1].toLowerCase()}` : fallback;
  }
  let out = base;
  if (out.length > 32) {
    const extMatch = /\.([a-z0-9]{1,8})$/i.exec(out);
    if (extMatch) {
      const ext = `.${extMatch[1].toLowerCase()}`;
      out = `${out.slice(0, Math.max(4, 32 - ext.length))}${ext}`;
    } else {
      out = out.slice(0, 32);
    }
  }
  return out;
}

function extractSafeAppToken(raw) {
  const s = clean(raw).trim();
  if (!s || containsSecretOrPii(s)) return '';
  const cleaned = s.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff ]/g, '').trim();
  if (!cleaned) return '';
  return cleaned.slice(0, 24);
}

function flattenRawSteps(steps) {
  if (!steps) return [];
  const rawList = Array.isArray(steps)
    ? steps
    : (Array.isArray(steps.steps) ? steps.steps : [steps]);
  const out = [];
  for (const entry of rawList) {
    if (!entry) continue;
    if (typeof entry === 'string') {
      out.push({ rawText: entry });
      continue;
    }
    if (typeof entry !== 'object') continue;
    if (Array.isArray(entry.actions) && entry.actions.length > 0) {
      for (const act of entry.actions) {
        if (!act) continue;
        out.push(typeof act === 'string' ? { rawText: act } : { ...act, step: entry.step });
      }
    } else {
      out.push(entry);
    }
  }
  return out;
}

function classifyRawStep(step) {
  if (!step || typeof step !== 'object') return null;
  let rawAction = String(step.action ?? step.type ?? step.kind ?? step.tool ?? '').trim();
  const rawLabel = String(step.label ?? '').trim();
  const rawText = String(step.rawText ?? '').trim();
  if (!rawAction && rawText) {
    const firstSpace = rawText.indexOf(' ');
    rawAction = firstSpace === -1 ? rawText : rawText.slice(0, firstSpace);
  }
  if (!rawAction && rawLabel) {
    rawAction = rawLabel;
  }
  const norm = rawAction
    .replace(/^mcp__[^_]+__/, '')
    .replace(/^windows_computer_use_/, '')
    .trim()
    .toLowerCase();

  const isFailed = step.ok === false || step.state === 'error' || step.status === 'error' || step.failed === true;
  if (isFailed) {
    const safeFailAct = (norm || 'step').replace(/[^a-z0-9_-]/g, '').slice(0, 18) || 'step';
    return { type: 'fail', priority: 2, key: safeFailAct, text: `fail(${safeFailAct})`, count: 1 };
  }

  if (!norm) return null;
  if (OBSERVATION_NOISE_ACTIONS.has(norm) || OBSERVATION_NOISE_ACTIONS.has(rawLabel)) {
    return null;
  }

  const textArg = rawText && rawText.includes(' ') ? rawText.slice(rawText.indexOf(' ') + 1).trim() : '';

  if (/^(?:open|navigate|goto|new_tab|open_url|launch_app|visit)$/.test(norm) || /^(?:\u6253\u5f00\u9875\u9762|\u6253\u5f00\u7f51\u9875|\u542f\u52a8\u5e94\u7528)/.test(rawLabel)) {
    const origin = extractSafeOrigin(step.origin ?? step.url ?? step.href ?? textArg);
    const app = !origin ? extractSafeAppToken(step.app ?? step.application ?? '') : '';
    const target = origin || app || 'origin';
    return { type: 'open', priority: 2, key: target, text: `open(${target})`, count: 1 };
  }

  if (/^(?:fill|set_value|type_text|type|input|select|select_option|check|uncheck|checkbox|radio|toggle|edit)$/.test(norm) || /^(?:\u8f93\u5165|\u586b\u5199|\u9009\u62e9)/.test(rawLabel)) {
    const fieldId = String(step.field ?? step.fieldId ?? step.elementId ?? step.target ?? step.name ?? '').trim();
    const fieldCount = Number.isInteger(step.fieldCount) && step.fieldCount > 0 ? step.fieldCount : 1;
    return {
      type: 'fill',
      priority: 2,
      fieldId: fieldId && !containsSecretOrPii(fieldId) ? fieldId : '',
      count: fieldCount,
      text: fieldCount === 1 ? 'fill(1 field)' : `fill(${fieldCount} fields)`,
    };
  }

  if (/^(?:download|export|fetch_artifact)$/.test(norm) || /^(?:\u4e0b\u8f7d|\u5bfc\u51fa)/.test(rawLabel)) {
    const rawArt = step.artifact ?? step.artifactId ?? step.artifactRef ?? step.file ?? step.filename ?? step.path ?? textArg;
    const base = rawArt ? extractSafeBasename(rawArt, 'artifact') : 'artifact';
    const token = `$${base}`;
    return { type: 'download', priority: 2, key: token, text: `download(${token})`, count: 1 };
  }

  if (/^(?:upload|attach|set_files)$/.test(norm) || /^(?:\u4e0a\u4f20)/.test(rawLabel)) {
    const rawFile = step.file ?? step.filename ?? step.path ?? textArg;
    const base = rawFile ? extractSafeBasename(rawFile, 'file') : 'file';
    return { type: 'upload', priority: 2, key: base, text: `upload(${base})`, count: 1 };
  }

  if (/^(?:save|write_file|save_as|save_file)$/.test(norm) || /^(?:\u4fdd\u5b58)/.test(rawLabel)) {
    const rawFile = step.file ?? step.filename ?? step.path ?? textArg;
    const base = rawFile ? extractSafeBasename(rawFile, 'file') : 'file';
    return { type: 'save', priority: 2, key: base, text: `save(${base})`, count: 1 };
  }

  if (/^(?:submit|confirm|checkout|send|publish|apply)$/.test(norm) || /^(?:\u63d0\u4ea4|\u786e\u8ba4|\u53d1\u9001)/.test(rawLabel)) {
    return { type: 'submit', priority: 2, key: 'submit', text: 'submit', count: 1 };
  }

  if (/^(?:verify|expect|assert|check_result)$/.test(norm) || /^(?:\u6821\u9a8c|\u9a8c\u8bc1)/.test(rawLabel)) {
    return { type: 'verify', priority: 2, key: 'ok', text: 'verify(ok)', count: 1 };
  }

  if (/^(?:search|query|filter)$/.test(norm) || /^(?:\u641c\u7d22|\u67e5\u627e|\u7b5b\u9009)/.test(rawLabel)) {
    return { type: 'search', priority: 1, key: 'search', text: 'search', count: 1 };
  }

  if (/^(?:switch_tab|close_tab|activate_window|switch_window|tab)$/.test(norm) || /^(?:\u5207\u6362\u6807\u7b7e|\u5207\u6362\u7a97\u53e3)/.test(rawLabel)) {
    const what = norm.includes('window') || rawLabel.includes('\u7a97\u53e3') ? 'window' : 'tab';
    return { type: 'switch', priority: 1, key: what, text: `switch(${what})`, count: 1 };
  }

  if (/^(?:copy|paste|clipboard)$/.test(norm) || /^(?:\u590d\u5236|\u7c98\u8d34)/.test(rawLabel)) {
    const op = norm === 'paste' || rawLabel.includes('\u7c98\u8d34') ? 'paste' : 'copy';
    return { type: 'clipboard', priority: 1, key: op, text: `clipboard(${op})`, count: 1 };
  }

  if (/^(?:scroll|scroll_until|page_down|page_up)$/.test(norm) || /^(?:\u6eda\u52a8)/.test(rawLabel)) {
    return { type: 'scroll', priority: 0, key: 'scroll', text: 'scroll', count: 1 };
  }

  if (/^(?:click|double_click|invoke|keypress|press|drag)$/.test(norm) || /^(?:\u70b9\u51fb|\u6309\u952e)/.test(rawLabel)) {
    const actType = norm === 'click' || norm === 'double_click' || rawLabel.startsWith('\u70b9\u51fb') ? 'click' : 'act';
    return { type: actType, priority: 0, key: actType, text: actType, count: 1 };
  }

  const safeFallback = norm.replace(/[^a-z0-9_-]/g, '').slice(0, 16);
  return safeFallback ? { type: 'act', priority: 0, key: safeFallback, text: safeFallback, count: 1 } : null;
}

function coalesceTypedMilestones(rawClassified) {
  const coalesced = [];
  for (const item of rawClassified) {
    if (!item) continue;
    const prev = coalesced.length > 0 ? coalesced[coalesced.length - 1] : null;
    if (prev && prev.type === item.type) {
      if (item.type === 'open' && prev.key === item.key) {
        prev.count += item.count;
        continue;
      }
      if (item.type === 'fill') {
        if (!prev._fields) prev._fields = new Set(prev.fieldId ? [prev.fieldId] : []);
        if (item.fieldId) {
          prev._fields.add(item.fieldId);
          prev._unnamed = prev._unnamed ?? (prev.fieldId ? 0 : prev.count);
          prev.count = prev._fields.size + prev._unnamed;
        } else {
          prev._unnamed = (prev._unnamed ?? (prev.fieldId ? 0 : prev.count)) + item.count;
          prev.count = prev._fields.size + prev._unnamed;
        }
        prev.text = prev.count === 1 ? 'fill(1 field)' : `fill(${prev.count} fields)`;
        continue;
      }
      if (item.type === 'download') {
        prev.count += item.count;
        prev.text = prev.count === 1 ? prev.text : `download(${prev.count} artifacts)`;
        continue;
      }
      if (item.type === 'upload') {
        prev.count += item.count;
        prev.text = prev.count === 1 ? prev.text : `upload(${prev.count} files)`;
        continue;
      }
      if (item.type === 'save' && prev.key === item.key) {
        prev.count += item.count;
        continue;
      }
      if (item.type === 'scroll' || item.type === 'click' || item.type === 'act' || item.type === 'search' || item.type === 'submit' || item.type === 'switch') {
        prev.count += item.count;
        prev.text = item.type === 'switch'
          ? `switch(${prev.key}x${prev.count})`
          : `${item.type}(${prev.count})`;
        continue;
      }
    }
    coalesced.push({ ...item });
  }
  return coalesced.map(({ type, priority, count, text }) => ({
    type,
    priority,
    count,
    text: scrubAnchorString(text),
  }));
}

export function formatHiddenOpsStrip(state, { maxChars = MACRO_MILESTONE_DEFAULTS.maxChars } = {}) {
  if (!state || typeof state !== 'object') return '';
  const cap = Math.max(16, Math.min(MACRO_MILESTONE_DEFAULTS.maxChars, Math.trunc(Number(maxChars) || MACRO_MILESTONE_DEFAULTS.maxChars)));
  const parts = [];

  // 1. clipboard (NEVER emit raw clipboard text/content!)
  const clipState = state.clipboard;
  if (clipState !== undefined && clipState !== null && clipState !== false) {
    if (typeof clipState === 'boolean') {
      if (clipState) parts.push('clipboard:active');
    } else if (typeof clipState === 'string') {
      if (clipState.length > 0) parts.push(`clipboard:text(${clipState.length}c)`);
    } else if (typeof clipState === 'object') {
      const rawKind = String(clipState.kind ?? clipState.type ?? 'text').trim().toLowerCase();
      const kind = SAFE_CLIPBOARD_KINDS.has(rawKind) ? rawKind : 'text';
      const rawLen = Number(
        clipState.length ?? clipState.chars ?? clipState.bytes
        ?? (typeof clipState.text === 'string' ? clipState.text.length : undefined)
        ?? (typeof clipState.value === 'string' ? clipState.value.length : undefined),
      );
      const occupied = clipState.occupied === true
        || clipState.hasContent === true
        || clipState.active === true
        || clipState.leased === true
        || (Number.isFinite(rawLen) && rawLen > 0);
      if (occupied) {
        if (Number.isFinite(rawLen) && rawLen > 0) {
          parts.push(`clipboard:${kind}(${Math.trunc(rawLen)}c)`);
        } else if (clipState.leased === true) {
          parts.push('clipboard:leased');
        } else {
          parts.push(`clipboard:${kind}`);
        }
      }
    }
  }

  // 2. scroll
  const sc = state.scroll;
  if (sc !== undefined && sc !== null && sc !== false) {
    if (typeof sc === 'number' && Number.isFinite(sc)) {
      const pct = Math.min(100, Math.max(0, Math.round(sc)));
      parts.push(`scroll:${pct}%`);
    } else if (typeof sc === 'object') {
      let pctY = Number(sc.percentY);
      if (!Number.isFinite(pctY)) {
        const sh = Number(sc.scrollHeight);
        const ch = Number(sc.clientHeight);
        const sy = Number(sc.scrollY ?? sc.y ?? sc.scrollTop);
        if (Number.isFinite(sh) && Number.isFinite(ch) && ch > 0 && sh > ch) {
          pctY = Math.round((Math.max(0, Number.isFinite(sy) ? sy : 0) / (sh - ch)) * 100);
        }
      }
      const containers = Number(sc.containers ?? sc.scrollableCount);
      const containerSuffix = Number.isFinite(containers) && containers > 0 ? `(${Math.trunc(containers)}c)` : '';
      if (Number.isFinite(pctY)) {
        const clamped = Math.min(100, Math.max(0, Math.round(pctY)));
        const edge = sc.atBottom === true ? '(end)' : (sc.atTop === true && clamped === 0 ? '(top)' : '');
        parts.push(`scroll:${clamped}%${edge}${containerSuffix}`);
      } else if (sc.atBottom === true) {
        parts.push(`scroll:end${containerSuffix}`);
      } else if (Number.isFinite(Number(sc.y ?? sc.scrollY)) && Number(sc.y ?? sc.scrollY) > 0) {
        parts.push(`scroll:y=${Math.round(Number(sc.y ?? sc.scrollY))}${containerSuffix}`);
      } else if (containerSuffix) {
        parts.push(`scroll:${Math.trunc(containers)}c`);
      }
    }
  }

  // 3. tabs (count + sanitized active origin only; NEVER paths/queries/titles!)
  const tabsState = state.tabs;
  if (tabsState !== undefined && tabsState !== null) {
    if (typeof tabsState === 'number' && Number.isFinite(tabsState) && tabsState > 0) {
      parts.push(`tabs:${Math.trunc(tabsState)}`);
    } else if (Array.isArray(tabsState) && tabsState.length > 0) {
      const active = tabsState.find(t => t && t.active === true) ?? tabsState[0];
      const activeOrigin = active ? extractSafeOrigin(active.origin ?? active.url ?? '') : '';
      parts.push(activeOrigin ? `tabs:${tabsState.length}(active:${activeOrigin})` : `tabs:${tabsState.length}`);
    } else if (typeof tabsState === 'object') {
      const count = Number(tabsState.count ?? tabsState.total ?? (Array.isArray(tabsState.list) ? tabsState.list.length : NaN));
      const activeOrigin = extractSafeOrigin(tabsState.activeOrigin ?? tabsState.activeUrl ?? tabsState.origin ?? tabsState.url ?? '');
      if (Number.isFinite(count) && count > 0) {
        parts.push(activeOrigin ? `tabs:${Math.trunc(count)}(active:${activeOrigin})` : `tabs:${Math.trunc(count)}`);
      } else if (activeOrigin) {
        parts.push(`tabs:1(active:${activeOrigin})`);
      }
    }
  }

  // 4. dirty (counts/flags only; NEVER field values or PII!)
  const dirtyState = state.dirty;
  if (dirtyState !== undefined && dirtyState !== null && dirtyState !== false) {
    if (dirtyState === true) {
      parts.push('dirty:yes');
    } else if (typeof dirtyState === 'number' && Number.isFinite(dirtyState) && dirtyState > 0) {
      const n = Math.trunc(dirtyState);
      parts.push(`dirty:${n}`);
    } else if (Array.isArray(dirtyState) && dirtyState.length > 0) {
      parts.push(`dirty:${dirtyState.length} ${dirtyState.length === 1 ? 'field' : 'fields'}`);
    } else if (typeof dirtyState === 'object') {
      const fieldArr = Array.isArray(dirtyState.fields) ? dirtyState.fields : null;
      const count = fieldArr
        ? fieldArr.length
        : Number(dirtyState.count ?? dirtyState.fieldCount ?? dirtyState.unsavedCount ?? dirtyState.windows);
      if (Number.isFinite(count) && count > 0) {
        const n = Math.trunc(count);
        const unit = fieldArr || dirtyState.fieldCount !== undefined ? (n === 1 ? 'field' : 'fields') : (dirtyState.unsavedCount !== undefined ? 'unsaved' : '');
        parts.push(unit ? `dirty:${n} ${unit}` : `dirty:${n}`);
      } else if (dirtyState.unsaved === true || dirtyState.dirty === true || dirtyState.hasDirty === true) {
        parts.push('dirty:yes');
      }
    }
  }

  if (parts.length === 0) return '';
  let strip = scrubAnchorString(parts.join(' | '));
  if (strip.length > cap) {
    strip = `${strip.slice(0, cap - 1)}…`;
  }
  return strip;
}

export function collapseMacroMilestones(steps, {
  maxMilestones = MACRO_MILESTONE_DEFAULTS.maxMilestones,
  maxChars = MACRO_MILESTONE_DEFAULTS.maxChars,
  state = null,
} = {}) {
  const capMilestones = Math.max(1, Math.min(MACRO_MILESTONE_DEFAULTS.maxMilestones, Math.trunc(Number(maxMilestones) || MACRO_MILESTONE_DEFAULTS.maxMilestones)));
  const capChars = Math.max(16, Math.min(MACRO_MILESTONE_DEFAULTS.maxChars, Math.trunc(Number(maxChars) || MACRO_MILESTONE_DEFAULTS.maxChars)));

  const flattened = flattenRawSteps(steps);
  const classified = [];
  for (const s of flattened) {
    const item = classifyRawStep(s);
    if (item) classified.push(item);
  }
  let milestones = coalesceTypedMilestones(classified);
  const beforeCapCount = milestones.length;

  // Deterministic bounded compression to <= capMilestones:
  // 1) Drop lowest-priority middle items first (preserving entry anchor [0] and terminal item [last]).
  while (milestones.length > capMilestones) {
    let dropIdx = -1;
    let lowestPrio = Infinity;
    for (let i = 1; i < milestones.length - 1; i++) {
      if (milestones[i].priority < lowestPrio) {
        lowestPrio = milestones[i].priority;
        dropIdx = i;
      }
    }
    if (dropIdx === -1) {
      // capMilestones === 1 or 2: keep the most recent milestone(s)
      milestones.shift();
    } else {
      milestones.splice(dropIdx, 1);
    }
  }

  let omittedCount = Math.max(0, beforeCapCount - milestones.length);
  const hiddenOps = state ? formatHiddenOpsStrip(state, { maxChars: Math.min(180, Math.floor(capChars * 0.45)) }) : '';
  const milestoneBudgetChars = hiddenOps
    ? Math.max(16, capChars - hiddenOps.length - 3)
    : capChars;

  let text = scrubAnchorString(milestones.map(m => m.text).join(' -> '));
  while (text.length > milestoneBudgetChars && milestones.length > 2) {
    milestones.splice(1, 1);
    omittedCount++;
    text = scrubAnchorString(milestones.map(m => m.text).join(' -> '));
  }
  if (text.length > milestoneBudgetChars) {
    text = `${text.slice(0, milestoneBudgetChars - 1)}…`;
  }

  const publicMilestones = milestones.map(({ type, count, text: mText }) => ({
    type,
    count,
    text: mText,
  }));

  const combined = hiddenOps ? (text ? `${text} | ${hiddenOps}` : hiddenOps) : text;
  const finalAnchor = combined.length > capChars ? `${combined.slice(0, capChars - 1)}…` : combined;

  return {
    milestones: publicMilestones,
    text,
    collapsedCount: flattened.length,
    omittedCount,
    ...(hiddenOps ? { hiddenOps, anchor: finalAnchor } : {}),
  };
}
