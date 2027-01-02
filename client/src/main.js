// Browser module: DSH React, settings transport, and real navigation slots.
window.__ModuleLoader__.load({
  id: 'dsh-computer-use-win',
  factory: (require) => {
    const React = require('react'), h = React.createElement;
    let ReactDOM = null, ReactDOMClient = null;
    try { const rd = require('react-dom'); if (rd && typeof rd.createPortal === 'function' && typeof rd.__wcuStubProbe === 'undefined') ReactDOM = rd; } catch {}
    try { const rdc = require('react-dom/client'); if (rdc && typeof rdc.createRoot === 'function' && typeof rdc.__wcuStubProbe === 'undefined') ReactDOMClient = rdc; } catch {}
    // DSH 0.3 exposes its own controls. Older hosts and the standalone renderer
    // can still use the same settings and handlers without this optional module.
    let ui = {};
    try {
      const primitives = require('@deepseek-ai/dsh-client-ui-primitives/client');
      if (primitives && typeof primitives.__wcuStubProbe === 'undefined') ui = primitives;
    } catch {}
    function composerTrigger({title, ...props}, status, ...children) {
      // Keep the trigger mounted when the status changes, including during keyboard navigation.
      if (status) {
        props['aria-label'] += ' · ' + status;
        title += ' · ' + status;
      }
      if (typeof ui.Tooltip !== 'function') return h('button', {...props, title}, ...children);
      // Disabled buttons cannot reliably trigger the host tooltip. Keep their native hint.
      return h(ui.Tooltip, {label:title, side:'bottom', delayMs:500, portal:true, disabled:Boolean(props['aria-expanded'] || props.disabled)},
        h('button', props.disabled ? {...props, title} : props, ...children));
    }
    const NS = 'windowsComputerUse.settings';
    const PLUGIN_VERSION = __WCU_BUILD_PLUGIN_VERSION__;
    const allToolNames = __WCU_BUILD_allToolNames__;
    const toolGroups = __WCU_BUILD_toolGroups__;
    const liteToolNames = __WCU_BUILD_liteToolNames__;
    const desktopOnlyToolNames = __WCU_BUILD_desktopOnlyToolNames__;
    const defaults = __WCU_BUILD_defaults__;
    const settingRules = __WCU_BUILD_settingRules__;
    const equal=(left,right)=>JSON.stringify(left)===JSON.stringify(right);
    const dictionaries = __WCU_BUILD_dictionaries__;
    const harnessCatalog = __WCU_BUILD_harnessCatalog__;
    const defaultIndicatorTexts = __WCU_BUILD_defaultIndicatorTexts__;
    const isDefaultIndicatorText=text=>!String(text??'').trim()||defaultIndicatorTexts.includes(String(text).trim());
    const HANDOFF_ROUTE='/dsh-computer-use-win/api/handoff';
    const HANDOFF_STREAM_ROUTE='/dsh-computer-use-win/api/handoff/stream';
    const DOCTOR_ROUTE='/dsh-computer-use-win/api/doctor';
    const TURN_REPORT_ROUTE='/dsh-computer-use-win/api/turn-report';
    const WORKFLOWS_ROUTE='/dsh-computer-use-win/api/workflows';
    const RECIPES_ROUTE='/dsh-computer-use-win/api/recipes';
    const DOCTOR_RUN_EVENT='wcu:run-doctor';
    const OPEN_WORKFLOWS_EVENT='wcu:open-learned-workflows';
    const CONTEXT_INBOX_EVENT='wcu:context-inbox';
    const CONTEXT_INBOX_ROUTE='/dsh-computer-use-win/api/context-inbox';
    const CONTEXT_INBOX_ACK_ROUTE_RE=/^\/dsh-computer-use-win\/api\/context-inbox(?:\?[A-Za-z0-9_=&%-]+)?$/;
    function sanitizeContextAckRoute(rawRoute){
      if(typeof rawRoute!=='string')return null;
      const candidate=rawRoute.trim();
      if(!candidate)return null;
      if(candidate.includes('..')||candidate.includes('//'))return CONTEXT_INBOX_ROUTE;
      return CONTEXT_INBOX_ACK_ROUTE_RE.test(candidate)?candidate:CONTEXT_INBOX_ROUTE;
    }
    const HIDE_COMPOSER_KEY='wcu.hideComposerButton.v1';
    let hostComposerBridge=null;
    let hostComposerFillBridge=null;
    function isImeKeyEvent(event){
      return Boolean(event&&(event.isComposing===true||event.nativeEvent?.isComposing===true||event.keyCode===229||event.which===229||event.key==='Process'));
    }
    function isQuickPaletteShortcut(event){
      if(!event||event.defaultPrevented||isImeKeyEvent(event))return false;
      if(!(event.ctrlKey||event.metaKey)||!event.shiftKey||event.altKey)return false;
      return String(event.key||'').toLowerCase()==='k'||event.code==='KeyK';
    }
    function filterQuickCommands(commands,rawQuery){
      const list=Array.isArray(commands)?commands:[];
      const tokens=String(rawQuery||'').trim().toLowerCase().split(/\s+/).filter(Boolean);
      if(!tokens.length)return list;
      return list.filter(item=>{
        const haystack=[item?.title,item?.desc,item?.keywords,item?.badge,item?.id].filter(Boolean).join(' ').toLowerCase();
        return tokens.every(tok=>haystack.includes(tok));
      });
    }
    async function sendPromptToHostChat(promptText,{onRunPrompt,issued,copyFallback=true}={}){
      const text=String(promptText||'').trim();
      if(!text)return {ok:false,mode:'empty',copied:false};
      const invokeBridge=async fn=>{
        if(typeof fn!=='function')return false;
        const res=await fn(text,issued);
        if(res===false||(res&&typeof res==='object'&&res.ok===false))return false;
        return true;
      };
      if(typeof onRunPrompt==='function'){
        try{
          if(await invokeBridge(onRunPrompt))return {ok:true,mode:'callback',copied:false};
        }catch{}
      }
      const candidates=[
        globalThis.__wcuHostSendPrompt,
        hostComposerBridge,
        typeof window!=='undefined'?window.dshDesktop?.chat?.sendPrompt:null,
        typeof window!=='undefined'?window.dshDesktop?.chat?.sendMessage:null,
        typeof window!=='undefined'?window.dshDesktop?.composer?.sendPrompt:null,
        typeof window!=='undefined'?window.dshDesktop?.composer?.send:null,
        typeof window!=='undefined'?window.dshDesktop?.composer?.submit:null
      ];
      for(const fn of candidates){
        if(typeof fn!=='function')continue;
        try{
          if(await invokeBridge(fn))return {ok:true,mode:'host',copied:false};
        }catch{}
      }
      if(copyFallback){
        const copied=await copyPlainText(text);
        return {ok:false,mode:'fallback',copied};
      }
      return {ok:false,mode:'unavailable',copied:false};
    }
    async function insertPromptIntoHostComposer(promptText,{onFillPrompt,issued,copyFallback=true}={}){
      const text=String(promptText||'').trim();
      if(!text)return {ok:false,mode:'empty',copied:false};
      const composerHost=typeof window!=='undefined'?window.dshDesktop?.composer:undefined;
      const chatHost=typeof window!=='undefined'?window.dshDesktop?.chat:undefined;
      const fillCandidates=[
        [undefined,onFillPrompt],
        [undefined,globalThis.__wcuHostFillPrompt],
        [undefined,hostComposerFillBridge],
        [composerHost,composerHost?.insertText],
        [composerHost,composerHost?.setText],
        [chatHost,chatHost?.insertPrompt],
        [chatHost,chatHost?.setDraft]
      ];
      for(const [owner,fn] of fillCandidates){
        if(typeof fn!=='function')continue;
        try{
          const res=await fn.call(owner,text,issued);
          if(res!==false&&!(res&&typeof res==='object'&&res.ok===false)){
            return {ok:true,mode:'composer-fill',copied:false};
          }
        }catch{}
      }
      if(copyFallback){
        const copied=await copyPlainText(text);
        return {ok:false,mode:'fallback',copied};
      }
      return {ok:false,mode:'unavailable',copied:false};
    }
    function sanitizeContextField(raw,maxLen=4000){
      return String(raw??'').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g,' ').trim().slice(0,maxLen);
    }
    function normalizeContextInboxItem(raw,fallbackIdx=0){
      if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
      const isUntrusted=raw.untrustedPageData===true||raw.untrustedPageText===true;
      if(!isUntrusted)return null;
      const title=sanitizeContextField(raw.title,200);
      const url=sanitizeContextField(raw.url,1000);
      const origin=sanitizeContextField(raw.origin,256);
      const text=sanitizeContextField(raw.text??raw.selectionText??raw.snippet,4000);
      if(!title&&!url&&!origin&&!text)return null;
      const id=sanitizeContextField(raw.id,128)||('ctx-'+String(raw.sharedAt??raw.createdAt??fallbackIdx)+'-'+String(origin||url||title).slice(0,32));
      const ackRoute=sanitizeContextAckRoute(raw.ackRoute);
      return {
        id,
        title,
        url,
        origin,
        text,
        hasSelection:Boolean(raw.hasSelection??text),
        truncated:Boolean(raw.truncated),
        untrustedPageData:true,
        source:sanitizeContextField(raw.source||'context_menu',64),
        sharedAt:Number(raw.sharedAt??raw.createdAt??0)||0,
        ...(ackRoute?{ackRoute}:{})
      };
    }
    function extractContextInboxRaw(source){
      if(!source||typeof source!=='object')return undefined;
      for(const key of ['contextInbox','pendingContextInbox','sharedContext','pendingSharedContext']){
        if(Object.hasOwn(source,key)&&source[key]!==undefined)return source[key];
      }
      return undefined;
    }
    function normalizeContextInboxList(raw){
      if(!raw)return [];
      const arr=Array.isArray(raw)?raw:(Array.isArray(raw.items)?raw.items:[raw]);
      const seen=new Set();
      const out=[];
      for(let i=0;i<arr.length;i++){
        const item=normalizeContextInboxItem(arr[i],i);
        if(!item||seen.has(item.id))continue;
        seen.add(item.id);
        out.push(item);
      }
      return out;
    }
    function formatSharedContextForPrompt(item,t){
      if(!item)return '';
      const tr=typeof t==='function'?t:k=>k;
      const sep=tr('kvSep');
      const lines=[tr('ctxInboxPromptHeader')];
      if(item.title)lines.push(tr('ctxInboxPromptTitle')+sep+item.title);
      const refUrl=item.url||item.origin;
      if(refUrl)lines.push(tr('ctxInboxPromptUrl')+sep+refUrl);
      if(item.text)lines.push(tr('ctxInboxPromptText')+sep+'\n'+item.text);
      return lines.join('\n');
    }
    function inlineConfirmContainerProps(onCancel){
      return {
        tabIndex:-1,
        onBlur:e=>{
          const next=e?.relatedTarget??null;
          if(!next||!e?.currentTarget?.contains?.(next))onCancel();
        },
        onKeyDown:e=>{
          if(e?.key==='Escape'){
            e.preventDefault?.();
            e.stopPropagation?.();
            onCancel();
          }
        }
      };
    }
    // Presentation only. Turning off showChatControls would also suspend per-chat choices.
    let hideComposerFallback=null;
    function readComposerHidden(){
      if(hideComposerFallback!==null)return hideComposerFallback;
      try{return globalThis.localStorage?.getItem(HIDE_COMPOSER_KEY)==='1';}catch{return false;}
    }
    function setComposerHidden(hidden){
      hideComposerFallback=hidden;
      try{
        if(hidden)globalThis.localStorage.setItem(HIDE_COMPOSER_KEY,'1');
        else globalThis.localStorage.removeItem(HIDE_COMPOSER_KEY);
        hideComposerFallback=null;
      }catch{} // Sandboxed clients retain the choice for this window.
      globalThis.dispatchEvent(new Event(HIDE_COMPOSER_KEY));
    }
    function subscribeComposerHidden(notify){
      globalThis.addEventListener?.(HIDE_COMPOSER_KEY,notify);
      globalThis.addEventListener?.('storage',notify);
      return ()=>{
        globalThis.removeEventListener?.(HIDE_COMPOSER_KEY,notify);
        globalThis.removeEventListener?.('storage',notify);
      };
    }
    const useComposerHidden=()=>React.useSyncExternalStore(subscribeComposerHidden,readComposerHidden,readComposerHidden);
    async function copyPlainText(text,opts){
      const isCurrent=typeof opts?.isCurrent==='function'?opts.isCurrent:null;
      try{
        if(navigator?.clipboard?.writeText){
          if(isCurrent&&!isCurrent())return false;
          await navigator.clipboard.writeText(text);
          return true;
        }
      }catch{}
      if(isCurrent&&!isCurrent())return false;
      try{if(typeof document!=='undefined'&&document.body){const area=document.createElement('textarea');area.value=text;area.setAttribute('readonly','');area.style.position='fixed';area.style.opacity='0';document.body.appendChild(area);area.select();const ok=document.execCommand('copy');area.remove();return Boolean(ok);}}catch{}
      return false;
    }
    function downloadTextFile(filename,text,mime='application/json;charset=utf-8'){
      try{
        if(typeof document==='undefined'||typeof Blob!=='function'||typeof URL?.createObjectURL!=='function')return false;
        const blob=new Blob([text],{type:mime});
        const href=URL.createObjectURL(blob);
        const link=document.createElement('a');
        link.href=href;link.download=filename;link.style.display='none';
        document.body.appendChild(link);link.click();link.remove();
        setTimeout(()=>{try{URL.revokeObjectURL(href);}catch{}},1000);
        return true;
      }catch{return false;}
    }
    function redactSummaryText(value){
      let text=String(value??'').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g,' ').trim();
      if(!text)return '';
      text=text.replace(/\bhttps?:\/\/(?:[^/\s:@"'<>]+(?::[^/\s@"'<>]*)?@)?([A-Za-z0-9.-]+(?::\d{1,5})?)[^\s"'<>]*/gi,'https://$1/<redacted>');
      text=text.replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g,'<redacted>');
      text=text.replace(/\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi,'<redacted>');
      text=text.replace(/\b(password|passwd|pwd|secret|token|api[_-]?key|cookie|authorization)\s*[:=]\s*[^\s,;]+/gi,'$1=<redacted>');
      text=text.replace(/[A-Za-z]:\\Users\\[^\\\s"'<>]+/gi,'<USER_DIR>');
      text=text.replace(/\/(?:Users|home)\/[^/\s"'<>]+/g,'<USER_DIR>');
      text=text.replace(/\bS-1-(?:5-21|12-1)-[0-9-]+\b/gi,'<sid>');
      return text;
    }
    const ERROR_HELP_MAP={
      // Privilege / OS security boundaries
      WCU_ELEVATED_WINDOW_UIPI:['errReason_uipi','errNext_uipi'],
      WCU_UIPI_ELEVATED_WINDOW:['errReason_uipi','errNext_uipi'],
      ELEVATED_TARGET_DENIED:['errReason_uipi','errNext_uipi'],
      WCU_SECURE_DESKTOP_BLOCKED:['errReason_secureDesktop','errNext_secureDesktop'],
      WCU_HYPERV_DESKTOP_LOCKED:['errReason_vmLocked','errNext_vmLocked'],
      WCU_WINDOW_ON_OTHER_VIRTUAL_DESKTOP:['errReason_virtualDesktop','errNext_virtualDesktop'],
      // High-risk / CaMeL taint / approval / privacy curtain
      WCU_TAINT_ESCALATION_APPROVAL:['errReason_taintEscalation','errNext_taintEscalation'],
      WCU_MEMORY_WRITE_APPROVAL:['errReason_memoryWriteApproval','errNext_memoryWriteApproval'],
      WCU_CONFIDENTIAL_PUBLIC_SINK_APPROVAL:['errReason_confidentialPublicSink','errNext_confidentialPublicSink'],
      WCU_SCOPE_ENVELOPE_VIOLATION:['errReason_scopeEnvelopeViolation','errNext_scopeEnvelopeViolation'],
      WCU_APPROVAL_REQUIRED:['errReason_approvalRequired','errNext_approvalRequired'],
      WCU_POLICY_DENIED:['errReason_policyDenied','errNext_policyDenied'],
      WCU_BROWSER_DISABLED:['errReason_policyDenied','errNext_policyDenied'],
      POLICY_STRICT_SINGLE_TAB:['errReason_policyDenied','errNext_policyDenied'],
      USER_TAB_CLOSE_FORBIDDEN:['errReason_policyDenied','errNext_policyDenied'],
      TAB_APPROVAL_REQUIRED:['errReason_approvalRequired','errNext_approvalRequired'],
      TAB_READ_ONLY_BORROW:['errReason_policyDenied','errNext_policyDenied'],
      DESKTOP_PASSWORD_FIELD_BLOCKED:['errReason_password','errNext_password'],
      HIGH_RISK_CLASS_A:['errReason_password','errNext_password'],
      WCU_PRIVACY_CURTAIN_ACTIVE:['errReason_privacyCurtain','errNext_privacyCurtain'],
      PRIVACY_CURTAIN_ACTIVE:['errReason_privacyCurtain','errNext_privacyCurtain'],
      USER_CANCELED_LOCKED:['errReason_canceledLock','errNext_canceledLock'],
      // BEAP backtrack / state transition / commit guards
      BACKTRACK_IRREVERSIBLE_BARRIER:['errReason_backtrackBarrier','errNext_backtrackBarrier'],
      BACKTRACK_LIMIT_EXCEEDED:['errReason_backtrackLimit','errNext_backtrackLimit'],
      TRANSITION_MISMATCH:['errReason_transitionMismatch','errNext_transitionMismatch'],
      WCU_TARGET_DRIFTED_BEFORE_COMMIT:['errReason_targetDrifted','errNext_targetDrifted'],
      SET_VALUE_UNSAFE_SELECT_ALL:['errReason_unsafeSelectAll','errNext_unsafeSelectAll'],
      // Loop circuit breakers & dead-end guards
      BROWSER_LOOP_CIRCUIT_BREAKER:['errReason_browserLoop','errNext_browserLoop'],
      DESKTOP_LOOP_CIRCUIT_BREAKER:['errReason_desktopLoop','errNext_desktopLoop'],
      CROSS_LANE_LOOP_CIRCUIT_BREAKER:['errReason_crossLaneLoop','errNext_crossLaneLoop'],
      DEAD_END_ACTION_BLOCKED:['errReason_deadEndBlocked','errNext_deadEndBlocked'],
      WCU_TARGET_UNRESPONSIVE:['errReason_targetUnresponsive','errNext_targetUnresponsive'],
      WCU_BACKEND_TIMEOUT:['errReason_backendTimeout','errNext_backendTimeout'],
      // Obstruction / focus / dialogs / safety targets
      WCU_TARGET_MODAL_BLOCKED:['errReason_modalBlocked','errNext_modalBlocked'],
      POINT_COVERED:['errReason_covered','errNext_covered'],
      BROWSER_ELEMENT_COVERED:['errReason_covered','errNext_covered'],
      BROWSER_DECEPTIVE_DESTINATION:['errReason_deceptiveDest','errNext_deceptiveDest'],
      BROWSER_CLICKJACKING_SUSPECTED:['errReason_clickjacking','errNext_clickjacking'],
      COORDINATE_AMBIGUOUS_MICROTARGET:['errReason_ambiguousMicrotarget','errNext_ambiguousMicrotarget'],
      BROWSER_OS_DIALOG_OPEN:['errReason_osDialog','errNext_osDialog'],
      BROWSER_DIALOG_OPEN:['errReason_osDialog','errNext_osDialog'],
      BRIDGE_DIALOG_STILL_OPEN:['errReason_bridgeDialogStillOpen','errNext_bridgeDialogStillOpen'],
      BROWSER_FOCUS_MISMATCH:['errReason_focusMismatch','errNext_focusMismatch'],
      INPUT_TARGET_ACCESS_UNCONFIRMED:['errReason_focusMismatch','errNext_focusMismatch'],
      // Browser connection / timeout / element / tab errors
      BROWSER_TIMEOUT:['errReason_browserTimeout','errNext_browserTimeout'],
      BROWSER_NETWORK_UNAVAILABLE:['errReason_browserNetworkUnavailable','errNext_browserNetworkUnavailable'],
      BATCH_PARALLEL_IMAGE_BUDGET_EXCEEDED:['errReason_batchParallelImageBudget','errNext_batchParallelImageBudget'],
      BROWSER_DISCONNECTED:['errReason_browserDisconnected','errNext_browserDisconnected'],
      BROWSER_LANE_UNAVAILABLE:['errReason_browserDisconnected','errNext_browserDisconnected'],
      BROWSER_EXTENSION_UPGRADE_REQUIRED:['errReason_extensionUpgrade','errNext_extensionUpgrade'],
      BROWSER_TAB_CLOSED:['errReason_tabUnavailable','errNext_tabUnavailable'],
      BROWSER_TAB_NOT_FOUND:['errReason_tabUnavailable','errNext_tabUnavailable'],
      TAB_LEASED_BY_OTHER_SESSION:['errReason_tabUnavailable','errNext_tabUnavailable'],
      BROWSER_ELEMENT_NOT_VISIBLE:['errReason_elementState','errNext_elementState'],
      BROWSER_ELEMENT_STALE:['errReason_elementState','errNext_elementState'],
      BROWSER_ELEMENT_DISABLED:['errReason_elementState','errNext_elementState'],
      BROWSER_NOT_EDITABLE:['errReason_elementState','errNext_elementState'],
      BROWSER_NO_FOCUSED_FIELD:['errReason_elementState','errNext_elementState'],
      BROWSER_NOT_FOCUSABLE:['errReason_elementState','errNext_elementState'],
      BROWSER_VIRTUAL_ROW_RECYCLED:['errReason_elementState','errNext_elementState'],
      BROWSER_VIEWPORT_CHANGED:['errReason_targetDrifted','errNext_targetDrifted'],
      BROWSER_HIT_TEST_FAILED:['errReason_covered','errNext_covered'],
      BROWSER_ACTION_BLOCKED:['errReason_policyDenied','errNext_policyDenied'],
      BROWSER_SCRIPT_FAILED:['errReason_elementState','errNext_elementState'],
      BROWSER_BIDI_UNSUPPORTED:['errReason_unsupportedBackend','errNext_unsupportedBackend'],
      BROWSER_RECIPE_UNSUPPORTED_BACKEND:['errReason_unsupportedBackend','errNext_unsupportedBackend'],
      BROWSER_FILE_NOT_FOUND:['errReason_artifactPolicy','errNext_artifactPolicy'],
      BROWSER_CLIPBOARD_SHORTCUT:['errReason_policyDenied','errNext_policyDenied'],
      BROWSER_UI_SHORTCUT:['errReason_policyDenied','errNext_policyDenied'],
      BROWSER_OPTION_AMBIGUOUS:['errReason_optionError','errNext_optionError'],
      BROWSER_OPTION_NOT_FOUND:['errReason_optionError','errNext_optionError'],
      BROWSER_OPTION_DISABLED:['errReason_optionError','errNext_optionError'],
      BROWSER_OPTION_UNSUPPORTED:['errReason_optionError','errNext_optionError'],
      BROWSER_VALUE_REJECTED:['errReason_valueRejected','errNext_valueRejected'],
      ELEMENT_OFFSCREEN:['errReason_elementState','errNext_elementState'],
      ELEMENT_DISABLED:['errReason_elementState','errNext_elementState'],
      // Cross-lane artifacts
      WCU_ARTIFACT_TOCTOU_CHANGED:['errReason_artifactToctou','errNext_artifactToctou'],
      WCU_ARTIFACT_AMBIGUOUS:['errReason_artifactAmbiguous','errNext_artifactAmbiguous'],
      WCU_ARTIFACT_CLOUD_PLACEHOLDER:['errReason_artifactCloudPlaceholder','errNext_artifactCloudPlaceholder'],
      WCU_ARTIFACT_HARDLINK_FORBIDDEN:['errReason_artifactHardlink','errNext_artifactHardlink'],
      WCU_ARTIFACT_FILE_TOO_LARGE:['errReason_artifactTooLarge','errNext_artifactTooLarge'],
      WCU_ARTIFACT_EXECUTABLE_FORBIDDEN:['errReason_artifactPolicy','errNext_artifactPolicy'],
      WCU_ARTIFACT_NOT_FOUND:['errReason_artifactPolicy','errNext_artifactPolicy'],
      WCU_ARTIFACT_NTFS_ADS_FORBIDDEN:['errReason_artifactPolicy','errNext_artifactPolicy'],
      WCU_ARTIFACT_SESSION_MISMATCH:['errReason_artifactPolicy','errNext_artifactPolicy'],
      WCU_ARTIFACT_OUTSIDE_ALLOWED_ROOTS:['errReason_artifactPolicy','errNext_artifactPolicy'],
      WCU_ARTIFACT_SYMLINK_FORBIDDEN:['errReason_artifactPolicy','errNext_artifactPolicy'],
      WCU_ARTIFACT_INVALID_REF:['errReason_artifactPolicy','errNext_artifactPolicy'],
      WCU_NATIVE_DIALOG_PATH_DENIED:['errReason_artifactPolicy','errNext_artifactPolicy'],
      // Workflows / recipes / turn report / handoff
      WORKFLOW_STEP_UNCONFIRMED:['errReason_workflowUnconfirmed','errNext_workflowUnconfirmed'],
      WORKFLOW_ARTIFACT_AMBIGUOUS:['errReason_workflowArtifactAmbiguous','errNext_workflowArtifactAmbiguous'],
      WORKFLOW_CONFLICT:['errReason_workflowConflict','errNext_workflowConflict'],
      WORKFLOW_DRIFT_STALE:['errReason_workflowConflict','errNext_workflowConflict'],
      TEST_CASE_EXISTS:['errReason_workflowConflict','errNext_workflowConflict'],
      WORKFLOW_IMPORT_INVALID_SCHEMA:['errReason_workflowImport','errNext_workflowImport'],
      WORKFLOW_IMPORT_TOO_LARGE:['errReason_workflowImport','errNext_workflowImport'],
      WORKFLOW_IMPORT_UNSUPPORTED_STEP:['errReason_workflowImport','errNext_workflowImport'],
      WORKFLOW_REF_INVALID:['errReason_workflowImport','errNext_workflowImport'],
      RECIPE_INVALID:['errReason_recipeFailed','errNext_recipeFailed'],
      RECIPE_ORIGIN_MISMATCH:['errReason_recipeFailed','errNext_recipeFailed'],
      RECIPE_RISK_MISMATCH:['errReason_recipeFailed','errNext_recipeFailed'],
      RECIPE_UNSAFE_CONTENT:['errReason_recipeFailed','errNext_recipeFailed'],
      RECIPE_NOT_FOUND:['errReason_recipeFailed','errNext_recipeFailed'],
      RECIPE_COMMAND_NOT_FOUND:['errReason_recipeFailed','errNext_recipeFailed'],
      RECIPE_EXISTS:['errReason_workflowConflict','errNext_workflowConflict'],
      RECIPE_PRECONDITION_FAILED:['errReason_recipeFailed','errNext_recipeFailed'],
      RECIPE_RATE_LIMITED:['errReason_recipeFailed','errNext_recipeFailed'],
      EMPTY_TURN_TIMELINE:['errReason_emptyTurnTimeline','errNext_emptyTurnTimeline'],
      HANDOFF_SESSION_MISMATCH:['errReason_handoffSessionMismatch','errNext_handoffSessionMismatch'],
      APPROVE_ONCE_NOT_ALLOWED:['errReason_approveOnceDenied','errNext_approveOnceDenied'],
      HANDOFF_NOT_FOUND:['errReason_handoffNotFound','errNext_handoffNotFound'],
      UNTRUSTED_SOURCE:['errReason_untrustedSource','errNext_untrustedSource'],
      NETWORK_ERROR:['errReason_network','errNext_network']
    };
    const KNOWN_ERROR_CODE_RE=new RegExp('\\b('+Object.keys(ERROR_HELP_MAP).concat(['STALE_REVISION']).join('|')+')\\b');
    function inferSessionIdFromLocation(){
      try{
        const href=typeof window!=='undefined'&&window.location?String(window.location.pathname||'')+' '+String(window.location.hash||''):'';
        const m=/\/sessions\/([A-Za-z0-9._-]{2,128})/.exec(href);
        return m?decodeURIComponent(m[1]):'';
      }catch{return '';}
    }
    function extractEventSessionId(event,context){
      const candidates=[
        event?.sessionId,
        event?.data?.sessionId,
        event?.data?.session?.id,
        event?.data?.message?.sessionId,
        context?.sessionId,
        context?.conversationId,
        context?.session?.id,
        context?.start?.sessionId,
        context?.start?.data?.sessionId
      ];
      for(const cand of candidates){
        if(typeof cand==='string'&&cand.trim()&&cand.trim()!=='default')return cand.trim();
      }
      return '';
    }
    function extractErrorCodeFromText(raw){
      const text=String(raw??'').trim();
      if(!text)return '';
      const firstLine=text.split(/\r?\n\s*\[Browser page text\b/i)[0].split(/\r?\n/)[0].trim();
      const known=KNOWN_ERROR_CODE_RE.exec(firstLine);
      if(known)return known[1];
      const lead=/^(?:Error:\s*)?(?:[A-Za-z0-9._-]+:\s+)?([A-Z][A-Z0-9_]{2,60})\b/.exec(firstLine);
      return lead?lead[1]:'';
    }
    function extractCallErrorCode(source){
      if(!source)return '';
      if(typeof source==='string')return extractErrorCodeFromText(source);
      if(typeof source==='object'){
        const direct=source.errorCode||source.blockedCode||source.code||source.error;
        if(typeof direct==='string'){
          const found=extractErrorCodeFromText(direct);
          if(found)return found;
        }
        const msg=source.message??source;
        const parsed=receipt(msg);
        for(const cand of [parsed?.errorCode,parsed?.code,parsed?.blockedCode,parsed?.v7?.errorCode,parsed?.v7?.code,parsed?.error]){
          if(typeof cand==='string'){
            const found=extractErrorCodeFromText(cand);
            if(found)return found;
          }
        }
        const parts=toolResult(msg).content;
        for(const part of parts){
          if(part?.type==='text'&&typeof part.text==='string'){
            const found=extractErrorCodeFromText(part.text);
            if(found)return found;
          }
        }
      }
      return '';
    }
    function humanizeError(source,t){
      const code=extractCallErrorCode(source);
      if(!code||!Object.hasOwn(ERROR_HELP_MAP,code))return null;
      const [reasonKey,nextKey]=ERROR_HELP_MAP[code];
      const reason=typeof t==='function'?t(reasonKey):reasonKey;
      const next=typeof t==='function'?t(nextKey):nextKey;
      return {code,reason,next,summary:reason+' '+next};
    }
    const WORKFLOW_INTERACTIVE_TOOLS=new Set(['click','double_click','set_value','type_text','keypress','invoke','focus','drag','scroll','activate_window','launch_app','move_window','close_window','batch']);
    function classifyTurnWorkflowLane(calls){
      let browserInteractive=0,desktopInteractive=0;
      for(const c of Array.isArray(calls)?calls:[]){
        const action=String(c?.name||'').replace(/^(?:mcp__wincu__)?windows_computer_use_/,'');
        if(!WORKFLOW_INTERACTIVE_TOOLS.has(action))continue;
        let args={};
        if(typeof c?.args==='string'){try{args=JSON.parse(c.args);}catch{args={};}}
        else if(c?.args&&typeof c.args==='object')args=c.args;
        const rec=receipt(c?.message);
        const isBrowser=Boolean(args.browserTab)||/^t\d+:/i.test(String(args.elementId||''))||Boolean(rec?.tab?.url||rec?.origin);
        if(isBrowser)browserInteractive++;
        else desktopInteractive++;
      }
      const lane=browserInteractive>0&&desktopInteractive>0?'hybrid':browserInteractive>0?'browser':desktopInteractive>0?'desktop':'readonly';
      return {lane,browserInteractive,desktopInteractive,hasInteractive:browserInteractive>0||desktopInteractive>0};
    }
    function enrichCallsForReport(calls){
      return (Array.isArray(calls)?calls:[]).map(c=>{
        const rec=receipt(c?.message);
        const errCode=extractCallErrorCode(c);
        const shot=typeof rec?.screenshot?.path==='string'?rec.screenshot.path:(typeof rec?.screenshotPath==='string'?rec.screenshotPath:undefined);
        const rawUrl=rec?.tab?.url||rec?.opened?.url||rec?.url;
        let origin;
        if(typeof rawUrl==='string'&&rawUrl){try{origin=new URL(rawUrl).origin;}catch{}}
        const pageTitle=typeof rec?.tab?.title==='string'&&rec.tab.title?rec.tab.title.slice(0,120):undefined;
        const elName=rec?.element?.name||(typeof rec?.target==='string'?rec.target:rec?.target?.name);
        return {
          id:c.id,
          name:c.name,
          args:c.args,
          seq:c.seq,
          status:c.status,
          ...(rec?.verification?{verification:rec.verification}:{}),
          ...(shot?{screenshotPath:shot}:{}),
          ...(origin?{origin}:{}),
          ...(pageTitle?{pageTitle}:{}),
          ...(rec?.element?{element:rec.element}:{}),
          ...(typeof elName==='string'&&elName?{elementName:elName.slice(0,80)}:{}),
          ...(errCode?{error:errCode,errorCode:errCode}:{}),
          ...(rec?.v7?{v7:rec.v7}:{}),
          ...(rec?.privacyCurtain===true?{privacyCurtain:true}:{}),
          message:c.message
        };
      });
    }
    function buildTroubleshootSummary({doctorReport=null,calls=null,status=''}={}){
      const lines=[];
      const ua=typeof navigator!=='undefined'?String(navigator.userAgent||''):'';
      const osTag=/Windows/i.test(ua)?'Windows':/Linux/i.test(ua)?'Linux':/Mac/i.test(ua)?'macOS':'UnknownOS';
      const dpr=typeof window!=='undefined'&&Number.isFinite(window.devicePixelRatio)?window.devicePixelRatio:1;
      lines.push(`DSH Computer Use v${PLUGIN_VERSION} | ${osTag} | dpr=${dpr}`);
      if(doctorReport&&Array.isArray(doctorReport.layers)){
        lines.push(`Doctor overall: ${doctorReport.overall||'unknown'}`);
        for(const layer of doctorReport.layers.slice(0,4)){
          const code=layer.code?` (${redactSummaryText(layer.code)})`:'';
          let aclNote='';
          const hint=layer.facts?.storageAcl?.ruleHint;
          if(hint&&typeof hint==='object'){
            const safeTarget=typeof hint.target==='string'&&/^(?:root|ancestor|browser-host|browser-extension|browser-extension-firefox)(?:\\[A-Za-z0-9._-]{1,64}){0,4}$/i.test(hint.target)?hint.target:'root';
            const safePrincipal=typeof hint.principal==='string'&&/^(?:Everyone|Network|Interactive|Service|Anonymous|Authenticated Users|BUILTIN\\Users|BUILTIN\\Guests|local group: CodexSandboxUsers|local group SID|account SID|unresolved SID|unverified SID)$/.test(hint.principal)
              ?hint.principal
              :(hint.unresolvedSid?'unresolved SID':'account SID');
            const safeRights=typeof hint.rights==='string'&&/^[A-Za-z0-9,\s]{1,96}$/.test(hint.rights)?` (${hint.rights})`:'';
            if(hint.kind==='allow_rule'&&(hint.ruleSource==='inherited'||hint.ruleSource==='explicit')){
              aclNote=` [${redactSummaryText(`${hint.ruleSource} ${safeTarget} ${safePrincipal}${safeRights}`)}]`;
            }else if(hint.kind==='owner'){
              aclNote=` [${redactSummaryText(`owner ${safeTarget} ${safePrincipal}`)}]`;
            }else if(hint.kind==='reparse_point'){
              aclNote=` [${redactSummaryText(`reparse ${safeTarget}`)}]`;
            }
          }
          lines.push(`- L${layer.index??''} ${layer.id||'layer'}: ${layer.status||'ok'}${code}${aclNote}`);
        }
        if(doctorReport.wsl2?.applicable){
          const wf=doctorReport.wsl2.facts||{};
          lines.push(`- WSL2: status=${doctorReport.wsl2.status||'ok'} net=${wf.networkingMode||'unknown'} wslg=${wf.wslg?.ok?(wf.wslg.kind||'ok'):'off'}`);
        }
        if(doctorReport.hibernation){
          lines.push(`- Hibernation: ${doctorReport.hibernation.hibernated?'active':'awake'} (count=${doctorReport.hibernation.hibernationCount??0})`);
        }
      }
      if(Array.isArray(calls)&&calls.length){
        const failed=calls.filter(c=>c?.status==='failed'||c?.status==='stopped');
        lines.push(`Turn: ${calls.length} steps | status=${status||'done'} | issues=${failed.length}`);
        for(const item of failed.slice(0,3)){
          const act=String(item.name||'').replace(/^(?:mcp__wincu__)?windows_computer_use_/,'');
          const code=extractCallErrorCode(item)||item.status||'failed';
          lines.push(`- #${item.seq??'?'} ${act}: ${redactSummaryText(code)}`);
        }
      }
      return lines.slice(0,10).join('\n');
    }




    function shortcutFromEvent(event) {
      const code=event.code||'',special={Space:'Space',Enter:'Enter',NumpadEnter:'Enter',Tab:'Tab',Backspace:'Backspace',Delete:'Delete',Insert:'Insert',Home:'Home',End:'End',PageUp:'PageUp',PageDown:'PageDown',ArrowUp:'Up',ArrowDown:'Down',ArrowLeft:'Left',ArrowRight:'Right',Pause:'Pause',CapsLock:'CapsLock',NumLock:'NumLock',ScrollLock:'ScrollLock'};
      let key=/^Key[A-Z]$/.test(code)?code.slice(3):/^Digit[0-9]$/.test(code)?code.slice(5):/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(code)?code:special[code];
      if(!key&&event.keyCode>=65&&event.keyCode<=90)key=String.fromCharCode(event.keyCode);
      if(!key&&event.keyCode>=48&&event.keyCode<=57)key=String.fromCharCode(event.keyCode);
      if(!key&&event.keyCode>=112&&event.keyCode<=135)key='F'+(event.keyCode-111);
      return key?[event.ctrlKey&&'Ctrl',event.altKey&&'Alt',event.shiftKey&&'Shift',event.metaKey&&'Win',key].filter(Boolean).join('+'):null;
    }
    const SHORTCUT_MODS=['Ctrl','Alt','Shift','Win'];
    const SHORTCUT_MOD_MAP={ctrl:'Ctrl',control:'Ctrl',alt:'Alt',option:'Alt',shift:'Shift',win:'Win',meta:'Win',super:'Win'};
    const SHORTCUT_SPECIAL_MAP={space:'Space',enter:'Enter',return:'Enter',tab:'Tab',backspace:'Backspace',delete:'Delete',del:'Delete',insert:'Insert',ins:'Insert',home:'Home',end:'End',pageup:'PageUp',pgup:'PageUp',pagedown:'PageDown',pgdn:'PageDown',up:'Up',arrowup:'Up',down:'Down',arrowdown:'Down',left:'Left',arrowleft:'Left',right:'Right',arrowright:'Right',pause:'Pause',capslock:'CapsLock',numlock:'NumLock',scrolllock:'ScrollLock'};
    const SHORTCUT_KEY_RE=/^(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space|Enter|Tab|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Up|Down|Left|Right|Pause|CapsLock|NumLock|ScrollLock)$/;
    function formatShortcutInput(raw){
      const text=String(raw??'').trim();if(!text)return '';
      const parts=text.split('+').map(part=>part.trim());
      if(parts.some(part=>!part))return text;
      const lowerKey=parts.pop().toLowerCase(),mods=[];
      for(const part of parts){const mapped=SHORTCUT_MOD_MAP[part.toLowerCase()];if(!mapped||mods.includes(mapped))return text;mods.push(mapped);}
      let key='';
      if(/^[a-z0-9]$/.test(lowerKey))key=lowerKey.toUpperCase();
      else if(/^f([1-9]|1[0-9]|2[0-4])$/.test(lowerKey))key='F'+lowerKey.slice(1);
      else if(Object.hasOwn(SHORTCUT_SPECIAL_MAP,lowerKey))key=SHORTCUT_SPECIAL_MAP[lowerKey];
      else return text;
      return [...SHORTCUT_MODS.filter(m=>mods.includes(m)),key].join('+');
    }
    function isValidShortcut(value){
      if(!value)return true;
      const parts=String(value).split('+'),key=parts.pop();
      return parts.every(p=>SHORTCUT_MODS.includes(p))&&new Set(parts).size===parts.length&&SHORTCUT_KEY_RE.test(key);
    }
    const css=`
      [data-wincu-settings]{--wcu-card:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,Canvas));--wcu-card-stroke:var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l4,rgba(128,128,128,.34)));--wcu-card-edge:color-mix(in srgb,var(--wcu-card-stroke) 64%,transparent);--wcu-card-shadow:0 1px 2px rgba(15,23,42,.04);--wcu-sunken:var(--dsw-alias-bg-module-platform,color-mix(in srgb,var(--wcu-fg) 4%,var(--wcu-card)));--wcu-control:var(--dsw-alias-bg-layer-1,Canvas);--wcu-fg:var(--dsw-alias-label-primary,CanvasText);--wcu-muted:var(--dsw-alias-label-secondary,#61666b);--wcu-subtle:var(--dsw-alias-label-tertiary,#81858c);--wcu-line:var(--dsw-alias-border-l2,rgba(128,128,128,.2));--wcu-soft-line:color-mix(in srgb,var(--wcu-line) 74%,transparent);--wcu-line-strong:var(--dsw-alias-border-l3,rgba(128,128,128,.3));--wcu-art-edge:color-mix(in srgb,var(--wcu-line) 72%,transparent);--wcu-art-hi:rgba(255,255,255,.72);--wcu-hover:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1));--wcu-accent:var(--dsw-alias-state-business-primary,#4176e6);--wcu-link:var(--dsw-alias-label-link,#2563eb);--wcu-ok:var(--dsw-alias-state-success-primary,#156f40);--wcu-warn:var(--dsw-alias-state-warning-primary,#8a4b00);--wcu-err:var(--dsw-alias-state-error-primary,#b92b2b);--wcu-primary:var(--dsw-alias-button-primary-fill,#0f1115);--wcu-primary-fg:var(--dsw-alias-label-primary-foreground,#fff);--wcu-selected:var(--dsw-static-neutral-bluish-400,#adb2b8);--wcu-tip-bg:var(--dsw-alias-tooltip-bg,#2b2f36);--wcu-tip-fg:#fff;--wcu-upd-btn-bg:#edf4ff;--wcu-upd-btn-hover:#e0ecff;--wcu-upd-btn-fg:#315e9e;--wcu-upd-btn-border:#ccdcf4;--wcu-upd-now-bg:#f6f7f9;--wcu-upd-now-hover:#eceef2;--wcu-upd-now-fg:#18181b;--wcu-upd-now-border:#b8c0cc;color:var(--wcu-fg);font:14px/1.55 var(--dsw-font-family,-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei',sans-serif);max-width:560px;list-style:none;box-sizing:border-box;margin:0;padding:0 0 12px}
      body[data-ds-dark-theme] [data-wincu-settings]{--wcu-muted:var(--dsw-alias-label-secondary,#c0c1c6);--wcu-subtle:var(--dsw-alias-label-tertiary,#b2b3b9);--wcu-card-edge:rgba(255,255,255,.09);--wcu-card-shadow:0 1px 3px rgba(0,0,0,.26),inset 0 .5px 0 rgba(255,255,255,.045);--wcu-soft-line:rgba(255,255,255,.075);--wcu-art-edge:rgba(255,255,255,.14);--wcu-art-hi:rgba(255,255,255,.06);--wcu-link:var(--dsw-alias-label-link,#71a7ff);--wcu-ok:var(--dsw-alias-state-success-primary,#4ade80);--wcu-warn:var(--dsw-alias-state-warning-primary,#fbbf24);--wcu-err:var(--dsw-alias-state-error-primary,#f87171);--wcu-primary:var(--dsw-alias-button-primary-fill,#eceff4);--wcu-primary-fg:var(--dsw-alias-button-primary-text,#111318);--wcu-upd-btn-bg:#303c50;--wcu-upd-btn-hover:#394b66;--wcu-upd-btn-fg:#b2cef7;--wcu-upd-btn-border:#485e7c;--wcu-upd-now-bg:#32343a;--wcu-upd-now-hover:#3c3f47;--wcu-upd-now-fg:#f3f4f6;--wcu-upd-now-border:#5a606d;}
      [data-wincu-settings] *{box-sizing:border-box}
      [data-wincu-settings] h2{font-size:17px;line-height:1.4;font-weight:600;letter-spacing:-.015em;margin:0}
      [data-wincu-settings] h3{font-size:14.5px;line-height:22px;font-weight:600;letter-spacing:-.01em;margin:0}
      [data-wincu-settings] p{margin:4px 0 0;color:var(--wcu-muted);font-size:13px;line-height:1.55}
      [data-wincu-settings] .wcu-header{padding:0 0 10px}
      [data-wincu-settings] .wcu-title-row h2{white-space:nowrap}
      [data-wincu-settings] .wcu-title-row h2,[data-wincu-settings] .wcu-title-row h2+.wcu-version{align-self:baseline}
      [data-wincu-settings] .wcu-title-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
      [data-wincu-settings] .wcu-version{font-size:12px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--wcu-muted);padding:1px 7px;border-radius:999px;background:var(--wcu-sunken);white-space:nowrap}
      [data-wincu-settings] .wcu-title-end{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-left:auto}
      [data-wincu-settings] .wcu-update{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:18px;color:var(--wcu-muted);white-space:nowrap}
      [data-wincu-settings] .wcu-update a.wcu-update-link{display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 10px;border:1px solid var(--wcu-upd-now-border);border-radius:var(--dsw-radius-sm,8px);background:var(--wcu-upd-now-bg);color:var(--wcu-upd-now-fg);font-size:12px;font-weight:500;text-decoration:none}
      [data-wincu-settings] .wcu-update a.wcu-update-link:hover{background:var(--wcu-upd-now-hover);text-decoration:none}
      [data-wincu-settings] .wcu-update button.wcu-update-highlight svg,[data-wincu-settings] .wcu-update a.wcu-update-link svg{width:13px;height:13px;flex:none;fill:none;stroke:var(--wcu-accent);stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}
      [data-wincu-settings] .wcu-update-auto-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;margin-top:10px;padding-top:10px;border-top:.5px solid var(--wcu-line);font-size:12px;line-height:1.5;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-update-auto-row>span{flex:1 1 140px;overflow-wrap:anywhere}
      [data-wincu-settings] .wcu-update-auto-row>span{min-width:0}
      [data-wincu-settings] .wcu-update-auto-row [data-tone=error]{color:var(--wcu-err)}
      [data-wincu-settings] dialog.wcu-dialog .wcu-update-auto-row{margin-top:14px;padding-top:12px}
      [data-wincu-settings] .wcu-update a:not(.wcu-update-link){color:var(--wcu-link);text-decoration:none;white-space:nowrap}
      [data-wincu-settings] .wcu-update a:not(.wcu-update-link):hover{text-decoration:underline}
      [data-wincu-settings] dialog.wcu-dialog{box-sizing:border-box;width:min(380px,calc(100vw - 32px));margin:auto;padding:24px;border:0;border-radius:var(--dsw-radius-panel,16px);background:var(--dsw-alias-bg-layer-2,Canvas);color:var(--wcu-fg);box-shadow:var(--dsw-elevation-prominent,0 16px 48px rgba(0,0,0,.22))}
      [data-wincu-settings] dialog.wcu-dialog::backdrop{background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.32));backdrop-filter:var(--dsw-mask-blur,none)}
      [data-wincu-settings] dialog.wcu-dialog p{margin:0;color:var(--wcu-fg);font-size:14px;line-height:1.6}
      [data-wincu-settings] dialog.wcu-dialog p.wcu-dialog-detail{margin-top:6px;color:var(--wcu-muted);font-size:12px;overflow-wrap:anywhere}
      [data-wincu-settings] dialog.wcu-dialog .wcu-dialog-file{margin-top:8px;font-weight:600;overflow-wrap:anywhere}
      [data-wincu-settings] dialog.wcu-dialog .wcu-dialog-path{display:block;margin-top:4px;font-size:12px;overflow-wrap:anywhere;user-select:text}
      [data-wincu-settings] dialog.wcu-dialog p.wcu-dialog-title{font-size:16px;line-height:24px;font-weight:500}
      [data-wincu-settings] dialog.wcu-dialog p.wcu-dialog-body{margin-top:8px;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-dialog-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;margin-top:20px}
      [data-wincu-settings] .wcu-spinner{width:12px;height:12px;border-radius:50%;border:2px solid color-mix(in srgb,var(--wcu-muted) 35%,transparent);border-top-color:var(--wcu-muted);animation:wcu-spin .8s linear infinite}
      @keyframes wcu-spin{to{transform:rotate(360deg)}}
      @media (prefers-reduced-motion:reduce){[data-wincu-settings] .wcu-spinner{animation:none}}
      [data-wincu-settings] .wcu-update-note{margin:6px 0 0;font-size:12px;line-height:1.5}
      [data-wincu-settings] .wcu-update-note p{margin:0}
      [data-wincu-settings] .wcu-update-note p+p{margin-top:4px}
      [data-wincu-settings] [data-wincu-advisory]{display:flex;gap:6px 12px;align-items:center;flex-wrap:wrap;padding:9px 12px;border-radius:var(--dsw-radius-md,12px);background:var(--wcu-sunken);color:var(--wcu-fg)}
      [data-wincu-settings] [data-wincu-advisory] [role=status]{flex:1 1 240px;overflow-wrap:anywhere}
      [data-wincu-settings] [data-wincu-advisory] a{color:inherit;color:color-mix(in srgb,var(--wcu-link) 40%,currentColor);text-decoration:underline;text-underline-offset:2px;white-space:nowrap}
      [data-wincu-settings] .wcu-update-progress{margin:8px 0 0;padding:10px 12px 12px;border-radius:var(--dsw-radius-md,12px);background:var(--wcu-sunken);border:.5px solid var(--wcu-line);color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-update-progress-row{display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:12.5px;line-height:1.5}
      [data-wincu-settings] .wcu-update-progress-row>span{min-width:0}
      [data-wincu-settings] .wcu-update-bytes{font-variant-numeric:tabular-nums;white-space:nowrap}
      [data-wincu-settings] .wcu-progress{position:relative;height:4px;margin-top:8px;border-radius:999px;background:color-mix(in srgb,var(--wcu-muted) 22%,transparent);overflow:hidden}
      [data-wincu-settings] .wcu-progress>span{position:absolute;top:0;bottom:0;left:0;width:34%;border-radius:inherit;background:var(--wcu-accent);animation:wcu-indeterminate 1.3s ease-in-out infinite}
      [data-wincu-settings] .wcu-progress[data-determinate]>span{animation:none;transition:width .3s}
      @keyframes wcu-indeterminate{from{left:-34%}to{left:100%}}
      @media (prefers-reduced-motion:reduce){[data-wincu-settings] .wcu-progress:not([data-determinate])>span{animation:none;width:100%;opacity:.45}}
      [data-wincu-settings] .wcu-update-progress-note{margin:8px 0 0;font-size:12px;line-height:1.5}
      [data-wincu-settings] .wcu-header-actions{display:flex;gap:0;align-items:center;margin-left:auto;padding:1px;border:.5px solid var(--wcu-soft-line);border-radius:8px;background:transparent;transition:border-color .15s}
      [data-wincu-settings] .wcu-header-actions:hover{border-color:var(--wcu-line-strong)}
      [data-wincu-settings] .wcu-project-icon{display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:0 8px;height:28px;color:var(--wcu-muted);border-radius:6px;font-size:12px;text-decoration:none;white-space:nowrap;transition:color .15s,background .15s}
      [data-wincu-settings] .wcu-project-icon:hover{color:var(--wcu-fg);background:var(--wcu-hover)}
      [data-wincu-settings] .wcu-project-icon svg{width:16px;height:16px}
      [data-wincu-settings] .wcu-header-actions .wcu-fold{min-width:32px;height:30px;padding:4px 8px;display:inline-flex;align-items:center;justify-content:center;border:0;background:transparent;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-community{display:flex;align-items:center;gap:4px;padding:4px 5px 4px 9px;margin:0 0 10px;border:.5px solid var(--wcu-soft-line);border-radius:10px;background:color-mix(in srgb,var(--wcu-sunken) 84%,var(--wcu-card))}
      [data-wincu-settings] .wcu-community p{display:flow-root;flex:1 1 auto;min-width:0;margin:0;font-size:11.5px;line-height:1.75;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-community>.wcu-fold{display:inline-flex;align-items:center;height:22px;margin:0;padding:0 4px;font-size:11.5px;white-space:nowrap}
      [data-wincu-settings] .wcu-community .wcu-sentence{display:inline-block;max-width:100%}
      [data-wincu-settings] .wcu-community a{display:inline-flex;align-items:center;gap:3px;vertical-align:baseline;white-space:nowrap;margin:0 2px;padding:0 6.5px;border:.5px solid var(--wcu-line);border-radius:999px;background:transparent;color:var(--wcu-fg);font-size:11.5px;line-height:19px;font-weight:500;text-decoration:none;cursor:pointer;transition:background .15s,border-color .15s}
      [data-wincu-settings] .wcu-community a:hover{background:var(--wcu-hover);border-color:var(--wcu-line-strong)}
      [data-wincu-settings] .wcu-community a:focus-visible{outline:2px solid var(--wcu-accent);outline-offset:2px}
      [data-wincu-settings] .wcu-community svg{width:12px;height:12px;flex:none;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
      [data-wincu-settings] .wcu-community[data-compact]{align-items:center;gap:4px;padding:0;border:0;background:none;margin-bottom:14px}
      [data-wincu-settings] .wcu-community[data-compact] p{flex:none}
      [data-wincu-settings] .wcu-community[data-compact] a{margin-left:0}
      [data-wincu-settings] .wcu-fold{flex:none;gap:2px;height:26px;padding:0 8px 0 4px;border:0;border-radius:var(--dsw-radius-sm,8px);background:none;color:var(--wcu-subtle);font-size:12px}
      [data-wincu-settings] .wcu-fold:hover:enabled{background:var(--wcu-hover);color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-fold svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
      [data-wincu-settings] .wcu-tool-count[data-wincu-tool-count]{flex:none;font-size:12px;line-height:20px;color:var(--wcu-muted);padding:2px 10px;border-radius:999px;background:var(--wcu-sunken)}
      [data-wincu-settings] input[type=radio],[data-wincu-settings] input[type=checkbox]{accent-color:var(--wcu-accent);width:16px;height:16px;flex:none;margin:2px 0 0}
      [data-wincu-settings] summary{cursor:pointer;color:var(--wcu-fg);font-size:13px;font-weight:500;list-style:none;display:flex;align-items:center;gap:7px;padding:11px 0;width:fit-content}
      [data-wincu-settings] summary::-webkit-details-marker{display:none}
      [data-wincu-settings] summary:before{content:'';width:0;height:0;border-style:solid;border-width:4.5px 0 4.5px 6px;border-color:transparent transparent transparent currentColor;opacity:.55;transition:transform .15s}
      [data-wincu-settings] details[open]>summary:before{transform:rotate(90deg)}
      [data-wincu-settings] .wcu-tool-detail[hidden]{display:none}
      [data-wincu-settings] .wcu-tool-detail>summary{padding:10px 0;min-height:40px;width:100%}
      [data-wincu-settings] .wcu-tool-detail[open]>summary{padding-right:168px}
      [data-wincu-settings] .wcu-tool-body{padding:0 0 10px}
      [data-wincu-settings] .wcu-tool-toolbar{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:4px}
      [data-wincu-settings] .wcu-tool-detail[open]>.wcu-tool-body>.wcu-tool-toolbar{position:absolute;top:6px;right:12px;margin:0;padding:0;align-items:center;z-index:1}
      [data-wincu-settings] .wcu-tool-detail .wcu-tool-group:first-of-type{margin-top:2px}
      [data-wincu-settings] .wcu-tool-group{border:0;border-top:.5px solid var(--wcu-line);padding:10px 0 2px;margin:8px 0 0;min-width:0}
      [data-wincu-settings] .wcu-tool-group legend{float:left;width:100%;padding:0;margin:0 0 6px}
      [data-wincu-settings] .wcu-tool-group-label{display:flex;gap:8px;align-items:center;font-size:13px;font-weight:600;cursor:pointer}
      [data-wincu-settings] .wcu-tool-group-label input{margin:0}
      [data-wincu-settings] .wcu-tool-group-label .wcu-tool-count{margin-left:auto;font-weight:400}
      [data-wincu-settings] .wcu-tool-grid{clear:both;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:2px 12px}
      [data-wincu-settings] .wcu-tool-item{display:flex;align-items:flex-start;gap:8px;padding:7px 8px;border-radius:var(--dsw-radius-sm,8px);cursor:pointer;min-width:0}
      [data-wincu-settings] .wcu-tool-item:hover{background:var(--wcu-hover)}
      [data-wincu-settings] .wcu-tool-item strong{display:block;font-size:13px;font-weight:500;line-height:20px}
      [data-wincu-settings] .wcu-tool-item small{display:block;font-size:12px;color:var(--wcu-subtle);line-height:1.45}
      [data-wincu-settings] .wcu-tool-count{font-size:12px;color:var(--wcu-subtle);white-space:nowrap}
      [data-wincu-settings] .wcu-segment{display:inline-flex;width:fit-content;gap:2px;padding:2px;border-radius:10px;background:var(--wcu-sunken);border:.5px solid var(--wcu-line-strong)}
      [data-wincu-settings] .wcu-segment label{position:relative;display:inline-flex;align-items:center;padding:4px 14px;border-radius:8px;font-size:13px;color:var(--wcu-muted);white-space:nowrap;cursor:pointer;transition:background .15s,color .15s,box-shadow .15s}
      [data-wincu-settings] .wcu-segment label:has(input:checked){background:var(--wcu-control);color:var(--wcu-fg);font-weight:500;box-shadow:0 1px 2px rgba(15,23,42,.08),inset 0 0 0 .5px var(--wcu-line-strong)}
      body[data-ds-dark-theme] [data-wincu-settings] .wcu-segment{background:#18191d;border-color:rgba(255,255,255,.16)}
      body[data-ds-dark-theme] [data-wincu-settings] .wcu-segment label{color:#9ca3af}
      body[data-ds-dark-theme] [data-wincu-settings] .wcu-segment label:hover:not(:has(input:checked)):not(:has(input:disabled)){color:#d4d8e0;background:rgba(255,255,255,.04)}
      body[data-ds-dark-theme] [data-wincu-settings] .wcu-segment label:has(input:checked){background:#3d424d;color:#ffffff;font-weight:600;box-shadow:inset 0 0 0 1px rgba(255,255,255,.24),0 1px 2px rgba(0,0,0,.36)}
      [data-wincu-settings] .wcu-segment label:has(input:focus-visible){outline:2px solid var(--wcu-accent);outline-offset:1px}
      [data-wincu-settings] .wcu-segment label:has(input:disabled){opacity:.45;cursor:not-allowed}
      [data-wincu-settings] .wcu-segment input{position:absolute;opacity:0;width:1px;height:1px;margin:0;pointer-events:none}
      [data-wincu-settings] .wcu-control{font:inherit;font-size:13px;color:var(--wcu-fg);background:var(--wcu-control);border:.5px solid var(--wcu-line);border-radius:var(--dsw-radius-sm,8px);padding:7px 10px;min-height:34px;max-width:100%;width:100%;transition:border-color .15s,background .15s}
      [data-wincu-settings] .wcu-control:hover:not(:disabled){border-color:var(--wcu-line-strong)}
      [data-wincu-settings] .wcu-number{display:flex;gap:8px;align-items:center;color:var(--wcu-subtle);font-size:12px}
      [data-wincu-settings] .wcu-number input{width:100px}
      [data-wincu-settings] .wcu-key{flex:none;display:inline-flex;align-items:center;justify-content:center;min-width:38px;height:26px;padding:0 8px;font:600 12px/1 'Segoe UI',sans-serif;color:var(--wcu-fg);border:.5px solid var(--wcu-line-strong);border-bottom-width:2px;border-radius:6px;background:var(--wcu-control)}
      [data-wincu-settings] .wcu-shortcut-value[data-recording=true]{padding:2px;font-size:9px;line-height:11px;white-space:pre-line;word-break:keep-all;border-color:var(--wcu-accent);box-shadow:0 0 0 2px color-mix(in srgb,var(--wcu-accent) 14%,transparent)}
      [data-wincu-settings] button:where(:not(.wcu-native)){font:inherit;font-size:13px;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:34px;padding:0 14px;border:.5px solid var(--wcu-line-strong);border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--wcu-fg);cursor:pointer;white-space:nowrap;transition:background .15s,opacity .15s}
      [data-wincu-settings] button:where(:not(.wcu-native)):hover:enabled{background:var(--wcu-hover)}
      [data-wincu-settings] button.wcu-primary{background:var(--wcu-primary);border-color:transparent;color:var(--wcu-primary-fg)}
      [data-wincu-settings] button.wcu-primary:hover:enabled{background:var(--dsw-alias-button-primary-hover,var(--wcu-primary));color:var(--wcu-primary-fg)}
      [data-wincu-settings] button.wcu-small{height:28px;padding:0 10px;font-size:12px;border-radius:var(--dsw-radius-sm,8px)}
      [data-wincu-settings] .wcu-update button.wcu-update-highlight{gap:4px;background:var(--wcu-upd-now-bg);border:1px solid var(--wcu-upd-now-border);color:var(--wcu-upd-now-fg);font-weight:500;transition:none}
      [data-wincu-settings] .wcu-update button.wcu-update-highlight:hover:enabled{background:var(--wcu-upd-now-hover);color:var(--wcu-upd-now-fg);border-color:var(--wcu-upd-now-border)}
      [data-wincu-settings] .wcu-update button.wcu-update-highlight:focus-visible{outline:2px solid var(--wcu-accent);outline-offset:1px}
      [data-wincu-settings] .wcu-update-auto-row button.wcu-update-auto-btn{gap:4px;flex:none;background:var(--wcu-upd-btn-bg);border:1px solid var(--wcu-upd-btn-border);color:var(--wcu-upd-btn-fg);font-weight:400;transition:none}
      [data-wincu-settings] .wcu-update-auto-row button.wcu-update-auto-btn:hover:enabled{background:var(--wcu-upd-btn-hover);color:var(--wcu-upd-btn-fg);border-color:var(--wcu-upd-btn-border)}
      [data-wincu-settings] .wcu-update-auto-row button.wcu-update-auto-btn[data-wincu-auto-update-enabled]{opacity:1;cursor:default}
      [data-wincu-settings] .wcu-update-auto-row button.wcu-update-auto-btn:focus-visible{outline:2px solid var(--wcu-upd-btn-fg);outline-offset:1px}
      [data-wincu-settings] button:where(:not(.wcu-native)):disabled,[data-wincu-settings] input:disabled,[data-wincu-settings] fieldset:disabled{opacity:.4;cursor:not-allowed}
      [data-wincu-settings] .wcu-control:focus-visible,[data-wincu-settings] button:focus-visible,[data-wincu-settings] input:focus-visible,[data-wincu-settings] summary:focus-visible{outline:2px solid var(--wcu-accent);outline-offset:2px}
      [data-wincu-settings] .wcu-reset-row{display:flex;justify-content:flex-end;align-items:center;flex-wrap:wrap;gap:6px;margin:10px 0 0;font-size:12px;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-reset-row button{height:26px;padding:0 8px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--wcu-muted);font-size:12px;cursor:pointer}
      [data-wincu-settings] .wcu-reset-row button:hover:enabled{background:var(--wcu-hover);color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-reset-row button:disabled{cursor:default;opacity:.55}
      [data-wincu-settings] .wcu-reset-row button[data-wincu-reset-confirm]{border:.5px solid var(--wcu-line-strong);color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-toast{position:fixed;right:16px;bottom:16px;left:auto;z-index:2147482000;display:flex;align-items:center;gap:8px;width:fit-content;max-width:min(420px,calc(100vw - 32px));margin:0;padding:8px 14px;border:.5px solid var(--wcu-card-stroke);border-radius:var(--dsw-radius-md,10px);background:var(--wcu-card);box-shadow:0 8px 24px rgba(0,0,0,.16),0 1px 3px rgba(0,0,0,.08);font-size:12.5px;line-height:1.45;color:var(--wcu-fg);cursor:pointer;animation:wcu-toast-in .16s ease-out}
      body[data-ds-dark-theme] [data-wincu-settings] .wcu-toast{box-shadow:0 10px 28px rgba(0,0,0,.45),0 1px 3px rgba(0,0,0,.25)}
      [data-wincu-settings] .wcu-toast[data-tone=success]{border-color:color-mix(in srgb,var(--wcu-ok) 38%,var(--wcu-card-stroke));color:var(--wcu-ok)}
      [data-wincu-settings] .wcu-toast[data-tone=error]{border-color:color-mix(in srgb,var(--wcu-err) 42%,var(--wcu-card-stroke));color:var(--wcu-err)}
      [data-wincu-settings] .wcu-toast[data-leaving=true],[data-wincu-settings] .wcu-signin-alert[data-leaving=true],[data-wincu-settings] [data-wincu-hyperv-result][data-leaving=true]{opacity:0;transition:opacity .26s ease;pointer-events:none}
      @keyframes wcu-toast-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
      [data-wincu-settings] .wcu-stop-actions{display:flex;flex-wrap:wrap;gap:0 14px;font-size:12px;line-height:18px}
      [data-wincu-settings] .wcu-stop-actions button{height:18px;padding:0;border:0;border-radius:0;background:none;color:var(--wcu-link);font-size:12px;line-height:18px}
      [data-wincu-settings] .wcu-stop-actions button:hover:enabled{background:none;text-decoration:underline}
      [data-wincu-settings] .wcu-ask{margin:0 0 10px;padding:0 0 10px;border-bottom:.5px solid var(--wcu-line)}
      [data-wincu-settings] .wcu-ask .wcu-address{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center}
      [data-wincu-settings] .wcu-ask .wcu-address p{grid-area:1/1;margin:0}
      [data-wincu-settings] .wcu-ask .wcu-address button{grid-area:1/2}
      [data-wincu-settings] .wcu-ask .wcu-address code{grid-area:2/1/auto/-1;white-space:pre-wrap;font:12.5px/1.6 var(--dsw-font-family,-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei',sans-serif);padding:4px 8px}
      [data-wincu-settings] .wcu-vision-tools{margin:10px 0 0 76px;padding-top:10px;border-top:.5px solid var(--wcu-soft-line)}
      [data-wincu-settings] .wcu-vision-tools .wcu-field{min-height:30px}
      [data-wincu-settings] .wcu-vision-tools>.wcu-field:not(.wcu-path-field){justify-content:space-between}
      [data-wincu-settings] .wcu-vision-tools>.wcu-field:not(.wcu-path-field)>select.wcu-control{min-height:28px;height:28px;padding:2px 8px;font-size:12.5px}
      [data-wincu-settings] .wcu-vision-tools .wcu-path-field .wcu-path{min-height:30px;height:30px;padding:4px 10px;font-size:12.5px}
      [data-wincu-settings] .wcu-vision-tools .wcu-path-field button.wcu-small{height:30px;padding:0 11px}
      [data-wincu-settings] .wcu-vision-tools .wcu-field+.wcu-field{margin-top:8px}
      [data-wincu-settings] [id$="-learningFrequency"]:disabled{opacity:.4;cursor:not-allowed}
      [data-wincu-settings] .wcu-item:has([id$="-learningFrequency"]:disabled) .wcu-art{opacity:.55}
      [data-wincu-settings] .wcu-learned{margin:6px 0 0 76px;font-size:12px;line-height:18px;color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-learned-line{display:flex;flex-wrap:wrap;align-items:baseline;gap:0 14px}
      [data-wincu-settings] :is(.wcu-learned-line,.wcu-notes li,.wcu-wf-actions,.wcu-wf-alias-edit) button:where(:not(.wcu-primary,.wcu-native)){height:18px;padding:0;border:0;border-radius:0;background:none;color:var(--wcu-link);font-size:12px;line-height:18px;white-space:nowrap}
      [data-wincu-settings] :is(.wcu-learned-line,.wcu-notes li,.wcu-wf-actions,.wcu-wf-alias-edit) button:where(:not(.wcu-primary,.wcu-native)):hover:enabled{background:none;text-decoration:underline}
      [data-wincu-settings] .wcu-learned .wcu-hint{margin:2px 0 0}
      [data-wincu-settings] .wcu-notes{margin:6px 0 0;padding:4px 10px 8px;border:.5px solid var(--wcu-line-strong);border-radius:var(--dsw-radius-sm,8px)}
      [data-wincu-settings] .wcu-notes-head{display:flex;align-items:center;justify-content:space-between;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-notes h4{margin:6px 0 2px;font-size:12px;font-weight:600;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-notes ul{list-style:none;margin:0;padding:0}
      [data-wincu-settings] .wcu-notes li{display:flex;align-items:baseline;gap:10px;padding:2px 0;font-size:12.5px;line-height:18px;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-notes li>span{flex:1;min-width:0}
      [data-wincu-settings] .wcu-notes li small{display:block;font-size:11.5px;color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-notes li[data-off]>span{opacity:.6}
      [data-wincu-settings] .wcu-workflows{margin-top:6px}
      [data-wincu-settings] .wcu-workflows[data-divided]{margin-top:8px;padding-top:4px;border-top:.5px solid var(--wcu-line)}
      [data-wincu-settings] .wcu-wf-item{padding:5px 0;font-size:12.5px;line-height:18px;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-wf-item+.wcu-wf-item{border-top:.5px solid var(--wcu-line)}
      [data-wincu-settings] .wcu-wf-item[data-off]:not([data-confirming]) .wcu-wf-body{opacity:.6}
      [data-wincu-settings] .wcu-wf-head{display:flex;flex-wrap:wrap;align-items:center;gap:2px 6px}
      [data-wincu-settings] .wcu-wf-name{color:var(--wcu-fg);font-weight:500;overflow-wrap:anywhere}
      [data-wincu-settings] .wcu-wf-head .wcu-tag{margin-right:0}
      [data-wincu-settings] .wcu-tag[data-tone=warn]{color:var(--dsw-alias-state-warning-primary,#b26a00);border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b26a00) 45%,transparent)}
      [data-wincu-settings] .wcu-wf-meta{display:block;margin-top:1px;font-size:11.5px;line-height:16px;color:var(--wcu-subtle);overflow-wrap:anywhere}
      [data-wincu-settings] .wcu-wf-actions{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:flex-end;gap:2px 12px;margin-top:3px}
      [data-wincu-settings] .wcu-wf-confirm-label{margin-right:auto;font-size:11.5px;color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-wf-actions button[data-tone=error],[data-wincu-settings] .wcu-inline-confirm button[data-tone=error],[data-wincu-settings] .wcu-wf-err[data-tone=error]{color:var(--dsw-alias-state-error-primary,#d13838)}
      [data-wincu-settings] .wcu-inline-confirm{display:inline-flex;align-items:baseline;flex-wrap:wrap;gap:6px 10px}
      [data-wincu-settings] .wcu-empty-state{margin:8px 0 4px;padding:10px 12px;border-radius:8px;border:.5px dashed var(--wcu-line-strong);font-size:12px;line-height:1.55;color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-wf-alias-edit{display:flex;align-items:center;gap:8px;margin-top:4px}
      [data-wincu-settings] .wcu-wf-alias-edit input{flex:1;min-width:0;height:26px;padding:0 8px;border:.5px solid var(--wcu-line-strong);border-radius:var(--dsw-radius-sm,6px);background:var(--wcu-control);color:var(--wcu-fg);font:12px/24px inherit}
      [data-wincu-settings] .wcu-wf-err{margin:2px 0 0;font-size:11.5px;line-height:16px}
      [data-wincu-settings] .wcu-field .wcu-path{flex:1;width:auto;min-width:200px}
      [data-wincu-settings] .wcu-field.wcu-path-field{flex-wrap:nowrap}
      [data-wincu-settings] .wcu-path-field>:is(label,button){white-space:nowrap;flex:none}
      [data-wincu-settings] .wcu-path-field .wcu-path{min-width:0}
      [data-wincu-settings] .wcu-check{list-style:none;margin:6px 0 0;padding:0;font-size:12.5px;line-height:1.7;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-check li{display:flex;align-items:baseline;gap:7px}
      [data-wincu-settings] .wcu-check li:before{content:'';flex:none;width:7px;height:7px;border-radius:50%;background:var(--wcu-subtle);transform:translateY(-1px)}
      [data-wincu-settings] .wcu-check li[data-check=success]:before{background:var(--dsw-alias-state-success-primary,#2f9e5b)}
      [data-wincu-settings] .wcu-check li[data-check=warning]:before{background:var(--dsw-alias-state-warning-primary,#b26a00)}
      [data-wincu-settings] .wcu-check li[data-check=error]{color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-check li[data-check=error]:before{background:var(--dsw-alias-state-error-primary,#d93f3f)}
      [data-wincu-settings] .wcu-notice a,[data-wincu-settings] .wcu-detail a{color:var(--wcu-link)}
      [data-wincu-settings] [data-tone=error]{color:var(--dsw-alias-state-error-primary,#d93f3f)}
      [data-wincu-settings] [data-tone=success]{color:var(--dsw-alias-state-success-primary,#2f9e5b)}
      [data-wincu-settings] .wcu-section{border:.5px solid var(--wcu-card-edge);border-radius:14px;background:var(--wcu-card);box-shadow:var(--wcu-card-shadow);padding:10px 15px 12px;margin-bottom:8px}
      [data-wincu-settings] .wcu-section-head{display:flex;align-items:center;gap:4px;min-height:26px;margin-bottom:8px}
      [data-wincu-settings] .wcu-end{margin-left:auto}
      [data-wincu-settings] .wcu-section-head>.wcu-end{display:flex;align-items:center;gap:8px}
      [data-wincu-settings] .wcu-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(max(220px,calc(50% - 10px)),1fr));gap:10px 20px}.wcu-grid>.wcu-wide{grid-column:1/-1}
      [data-wincu-settings] .wcu-item{display:flex;align-items:center;gap:12px;min-width:0}
      [data-wincu-settings] .wcu-item-main{flex:1;min-width:0;display:flex;flex-direction:column;align-items:flex-start;gap:2px}
      [data-wincu-settings] .wcu-item-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;min-width:0;align-self:stretch}
      [data-wincu-settings] .wcu-item-head>.wcu-item-title{min-width:0}
      [data-wincu-settings] .wcu-item-head>input[role=switch]{margin-top:1px}
      [data-wincu-settings] .wcu-grid>.wcu-item:has(>.wcu-item-main>:nth-child(2)),[data-wincu-settings] .wcu-grid>.wcu-item:nth-child(odd):has(+.wcu-item>.wcu-item-main>:nth-child(2)),[data-wincu-settings] .wcu-grid>.wcu-item:nth-child(odd):has(>.wcu-item-main>:nth-child(2))+.wcu-item{align-items:flex-start}
      [data-wincu-settings] .wcu-item-head:has(select,.wcu-choice){align-items:center;flex-wrap:wrap;row-gap:4px}
      [data-wincu-settings] .wcu-grid{--wcu-tile-height:40px}
      [data-wincu-settings] .wcu-item-head:is(.wcu-action-head,.wcu-task-mode){min-height:var(--wcu-tile-height);align-items:center}
      [data-wincu-settings] .wcu-action-head{gap:4px}
      [data-wincu-settings] button.wcu-compact-action{flex:none;height:24px;padding:0 8px;border-radius:var(--dsw-radius-sm,8px);font-size:12px;white-space:nowrap}
      [data-wincu-settings] .wcu-vision-head{min-height:var(--wcu-tile-height);align-items:flex-start;gap:4px}
      [data-wincu-settings] .wcu-item:has(.wcu-vision-head),[data-wincu-settings] [data-wincu-test-cases]{align-self:start}
      [data-wincu-settings] .wcu-item:has(.wcu-vision-head){align-items:flex-start}
      [data-wincu-settings] .wcu-vision-head>input[role=switch]{margin-top:calc((var(--wcu-tile-height) - 20px)/2)}
      [data-wincu-settings] .wcu-vision-name{display:flex;flex-wrap:wrap;align-items:center;gap:1px 3px;padding-top:calc((var(--wcu-tile-height) - 22px)/2)}
      [data-wincu-settings] .wcu-vision-name :is(.wcu-item-title,.wcu-tag){white-space:nowrap}
      [data-wincu-settings] .wcu-vision-name .wcu-tag{margin-right:0;padding:0 4px;font-size:10px;line-height:15px}
      [data-wincu-settings] .wcu-stop-actions{align-items:center;gap:0 7px}
      [data-wincu-settings] .wcu-stop-actions>kbd{padding:1px 5px;border-radius:5px;background:var(--wcu-control);font:11px/15px 'Segoe UI',sans-serif;color:var(--wcu-muted);white-space:nowrap}
      [data-wincu-settings] .wcu-item-head.wcu-task-mode>select.wcu-control{min-width:64px}
      [data-wincu-settings] .wcu-item-head>select.wcu-control{flex:none;min-width:76px;min-height:26px;height:26px;padding:0 6px;font-size:12px}
      [data-wincu-settings] .wcu-item-head>select.wcu-control[id$="-desktopTarget"],[data-wincu-settings] .wcu-item-head>select.wcu-control[id$="-chatControls"]{field-sizing:content}
      [data-wincu-settings] .wcu-item-main>.wcu-segment+.wcu-hint{margin-top:4px}
      [data-wincu-settings] .wcu-item-main>details{align-self:stretch}
      [data-wincu-settings] .wcu-tag{display:inline-block;margin-right:6px;padding:0 5px;border:1px solid var(--wcu-line-strong);border-radius:5px;background:transparent;font-size:11px;line-height:16px;color:var(--wcu-muted);vertical-align:1px}
      [data-wincu-settings] .wcu-item-title{display:block;font-size:14px;line-height:22px;color:var(--wcu-fg)}
      [data-wincu-settings] label.wcu-item-title{cursor:pointer}
      [data-wincu-settings] .wcu-nowrap{white-space:nowrap}
      [data-wincu-settings] .wcu-item-title .wcu-info{vertical-align:top;margin-left:2px}
      [data-wincu-settings] .wcu-hint{margin:6px 0 10px;font-size:12px;color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-group-card>.wcu-hint:last-child{margin-bottom:0}
      [data-wincu-settings] .wcu-item-main .wcu-hint{margin:0}
      [data-wincu-settings] .wcu-art{flex:none;display:flex;align-items:center;justify-content:center;width:64px;height:40px;border-radius:var(--dsw-radius-sm,8px);background:color-mix(in srgb,var(--wcu-sunken) 88%,var(--wcu-control));border:.5px solid var(--wcu-art-edge);box-shadow:inset 0 1px 0 var(--wcu-art-hi);overflow:hidden;transition:border-color .18s,background .18s,opacity .15s;--wcu-desk:color-mix(in srgb,var(--wcu-accent) 13%,var(--wcu-control));--wcu-bar:color-mix(in srgb,var(--wcu-fg) 7%,var(--wcu-control));--wcu-ink:color-mix(in srgb,var(--wcu-fg) 16%,transparent);--wcu-ink-strong:color-mix(in srgb,var(--wcu-fg) 34%,transparent)}
      [data-wincu-settings] .wcu-art>svg{display:block;width:100%;height:100%}
      [data-wincu-settings] label.wcu-art{cursor:pointer}
      [data-wincu-settings] .wcu-item:has(input[role=switch]:checked:not(:disabled)) .wcu-art{border-color:color-mix(in srgb,var(--wcu-accent) 28%,var(--wcu-art-edge));background:color-mix(in srgb,var(--wcu-accent) 5%,var(--wcu-sunken))}
      [data-wincu-settings] .wcu-item:hover label.wcu-art,[data-wincu-settings] label.wcu-art:hover{border-color:var(--wcu-line-strong)}
      [data-wincu-settings] .wcu-item:has(:is(input,[role=switch]):disabled) .wcu-art{cursor:not-allowed;opacity:.55}
      body[data-ds-dark-theme] [data-wincu-settings] .wcu-art{background:#26282e;border-color:rgba(255,255,255,.16);--wcu-desk:color-mix(in srgb,var(--wcu-accent) 18%,#30333b);--wcu-bar:rgba(255,255,255,.11);--wcu-ink:rgba(255,255,255,.26);--wcu-ink-strong:rgba(255,255,255,.58)}
      body[data-ds-dark-theme] [data-wincu-settings] .wcu-art .a-win{fill:#31343d}
      body[data-ds-dark-theme] [data-wincu-settings] .wcu-art .a-frame,body[data-ds-dark-theme] [data-wincu-settings] .wcu-art .a-sep{stroke:rgba(255,255,255,.32)}
      body[data-ds-dark-theme] [data-wincu-settings] .wcu-art .a-ghost{stroke:rgba(255,255,255,.56);stroke-width:1.05}
      body[data-ds-dark-theme] [data-wincu-settings] .wcu-item:has(:is(input,select,button,[role=switch]):disabled) .wcu-art{opacity:.78}
      [data-wincu-settings] .wcu-art .a-win{fill:var(--wcu-control)}
      [data-wincu-settings] .wcu-art .a-frame{fill:none;stroke:var(--wcu-line-strong);stroke-width:.75}
      [data-wincu-settings] .wcu-art .a-desk{fill:var(--wcu-desk);stroke:var(--wcu-line-strong);stroke-width:.75}
      [data-wincu-settings] .wcu-art .a-bar{fill:var(--wcu-bar)}
      [data-wincu-settings] .wcu-art .a-sep{fill:none;stroke:var(--wcu-line-strong);stroke-width:.5}
      [data-wincu-settings] .wcu-art .a-ink{fill:var(--wcu-ink)}
      [data-wincu-settings] .wcu-art .a-ink2{fill:var(--wcu-ink-strong)}
      [data-wincu-settings] .wcu-art .a-acc{fill:var(--wcu-accent)}
      [data-wincu-settings] .wcu-art .a-edge{stroke:var(--wcu-accent);stroke-width:1.2}
      [data-wincu-settings] .wcu-art .a-caret{fill:none;stroke:var(--wcu-accent);stroke-width:1}
      [data-wincu-settings] .wcu-art .a-glow{fill:none;stroke:var(--wcu-accent);stroke-width:1.3}
      [data-wincu-settings] .wcu-art .a-soft{stroke-width:4;stroke-opacity:.22}
      [data-wincu-settings] .wcu-art .a-pill{fill:#23262d;stroke:rgba(255,255,255,.24);stroke-width:.6}
      [data-wincu-settings] .wcu-art .a-dot{fill:#7aaaff}
      [data-wincu-settings] .wcu-art .a-text{fill:#fff;fill-opacity:.85}
      [data-wincu-settings] .wcu-art .a-key{fill:none;stroke:#fff;stroke-opacity:.55;stroke-width:.7}
      [data-wincu-settings] .wcu-art .a-ptr{fill:#fff;stroke:#1d2025;stroke-width:1;stroke-linejoin:round}
      [data-wincu-settings] .wcu-art .a-dsh{fill:var(--wcu-accent);stroke:#fff;stroke-width:1;stroke-linejoin:round;filter:drop-shadow(0 0 1.6px var(--wcu-accent))}
      [data-wincu-settings] .wcu-art .a-ghost{fill:none;stroke:var(--wcu-ink-strong);stroke-width:.9;stroke-dasharray:3 2}
      [data-wincu-settings] .wcu-art .a-open{fill:none;stroke:var(--wcu-accent);stroke-width:.9;stroke-dasharray:2 1.6}
      [data-wincu-settings] .wcu-art .a-tool-loaded{fill:color-mix(in srgb,var(--wcu-accent) 42%,var(--wcu-control));stroke:color-mix(in srgb,var(--wcu-accent) 65%,var(--wcu-control));stroke-width:.75}
      [data-wincu-settings] .wcu-art .a-tool-lazy{fill:none;stroke:color-mix(in srgb,var(--wcu-accent) 65%,var(--wcu-control));stroke-width:1;stroke-dasharray:2 1.6}
      [data-wincu-settings] .wcu-art .a-eye{fill:none;stroke:var(--wcu-ink-strong);stroke-width:1.1;stroke-linecap:round;stroke-linejoin:round}
      [data-wincu-settings] .wcu-art .a-lock{fill:none;stroke:#fff;stroke-width:1.35;stroke-linecap:round;stroke-linejoin:round}
      [data-wincu-settings] .wcu-art .a-lock-open{fill:none;stroke:var(--wcu-ink-strong);stroke-width:1.35;stroke-linecap:round;stroke-linejoin:round}
      [data-wincu-settings] .wcu-art .a-spot0{stop-color:var(--wcu-accent);stop-opacity:.42}
      [data-wincu-settings] .wcu-art .a-spot1{stop-color:var(--wcu-accent);stop-opacity:0}
      [data-wincu-settings] .wcu-art .a-tag{fill:#fff;font:700 7px/1 'Segoe UI',sans-serif}
      [data-wincu-settings] .wcu-art .a-cap{fill:var(--wcu-fg);font:600 12px/1 'Segoe UI',sans-serif}
      [data-wincu-settings] .wcu-vm-backends{display:flex;flex-wrap:nowrap;width:fit-content;max-width:100%;gap:2px}
      [data-wincu-settings] .wcu-vm-backends label{flex:0 1 auto;min-width:0;padding:4px 10px;font-size:12px;justify-content:center}
      [data-wincu-settings] .wcu-vm-backends label>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      [data-wincu-settings][data-narrow] .wcu-vm-backends{width:100%}
      [data-wincu-settings][data-narrow] .wcu-vm-backends label{padding:4px 7px;font-size:11.5px}
      [data-wincu-settings] .wcu-vm-caps{font-size:12px;color:var(--wcu-subtle);margin:0 0 8px}
      [data-wincu-settings] .wcu-vm-notice{margin:0 0 8px;color:var(--wcu-fg);line-height:1.6}
      [data-wincu-settings] .wcu-vm-notice-text{margin:0}
      [data-wincu-settings] .wcu-vm-notice-actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;margin-top:7px}
      [data-wincu-settings] [data-tone=warning]{color:var(--dsw-alias-state-warning-primary,#b26a00)}
      [data-wincu-settings] .wcu-warn-icon{display:inline-flex;align-items:center;vertical-align:-2px;margin-right:5px;color:var(--wcu-warn)}
      [data-wincu-settings] .wcu-warn-icon svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
      [data-wincu-settings] .wcu-notice li[data-tone]{font-weight:600}
      [data-wincu-settings] .wcu-notice li>.wcu-control{display:block;max-width:320px;margin:4px 0 2px}
      [data-wincu-settings] .wcu-hyperv-action{display:flex;align-items:center;flex-wrap:wrap;gap:4px 10px;margin:4px 0 2px}
      [data-wincu-settings] .wcu-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px 20px;padding:6px 0 8px}
      [data-wincu-settings][data-narrow] .wcu-fields{grid-template-columns:minmax(0,1fr)}
      [data-wincu-settings] .wcu-fields>.wcu-field{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:12px;min-height:34px}
      [data-wincu-settings] .wcu-fields>.wcu-field:where(:has(>:is(.wcu-text,select.wcu-control,.wcu-choice))){grid-template-columns:minmax(min-content,1fr) minmax(0,268px)}
      [data-wincu-settings] .wcu-fields>.wcu-field>:last-child{justify-self:end;max-width:100%}
      [data-wincu-settings] .wcu-fields :is(.wcu-text,select.wcu-control,.wcu-choice){min-width:0;width:268px;max-width:100%;box-sizing:border-box}
      [data-wincu-settings][data-wincu-native]:not([data-narrow]) .wcu-fields{column-gap:44px}
      [data-wincu-settings][data-wincu-native][data-wide] .wcu-fields{column-gap:48px}
      [data-wincu-settings][data-wincu-native][data-wide] .wcu-fields>.wcu-field:where(:has(>:is(.wcu-text,select.wcu-control,.wcu-choice))){grid-template-columns:minmax(min-content,1fr) minmax(0,240px)}
      [data-wincu-settings][data-wincu-native][data-wide] .wcu-fields :is(.wcu-text,select.wcu-control,.wcu-choice){width:240px}
      [data-wincu-settings][data-wincu-native][data-wide] .wcu-fields>.wcu-banner-text{grid-template-columns:minmax(max-content,1fr) minmax(0,240px)}
      [data-wincu-settings][data-wincu-native]:not([data-narrow]):not([data-wide]) .wcu-fields>.wcu-field:where(:has(>:is(.wcu-text,select.wcu-control,.wcu-choice))){grid-template-columns:minmax(min-content,1fr) minmax(0,210px)}
      [data-wincu-settings][data-wincu-native]:not([data-narrow]):not([data-wide]) .wcu-fields :is(.wcu-text,select.wcu-control,.wcu-choice){width:210px}
      [data-wincu-settings] .wcu-fields>.wcu-banner-text{grid-template-columns:minmax(max-content,1fr) minmax(0,268px)}
      [data-wincu-settings][data-wincu-native]:not([data-narrow]):not([data-wide]) .wcu-fields>.wcu-banner-text{grid-template-columns:minmax(max-content,1fr) minmax(0,210px)}
      [data-wincu-settings] .wcu-fields .wcu-number{display:inline-flex;align-items:center;justify-content:flex-end;gap:4px;width:96px;height:34px;min-height:34px;padding:0 10px 0 8px;border:.5px solid var(--wcu-line);border-radius:var(--dsw-radius-sm,8px);background:var(--wcu-control);box-sizing:border-box;justify-self:end;transition:border-color .15s,background .15s}
      [data-wincu-settings] .wcu-fields .wcu-number:hover:not(:has(input:disabled)){border-color:var(--wcu-line-strong)}
      [data-wincu-settings] .wcu-fields .wcu-number:focus-within{outline:2px solid var(--wcu-accent);outline-offset:2px}
      [data-wincu-settings] .wcu-fields .wcu-number:has(input:disabled){opacity:.4;cursor:not-allowed}
      [data-wincu-settings] .wcu-fields .wcu-number input{flex:1 1 auto;width:0;min-width:0;height:100%;min-height:0;padding:0;border:0;border-radius:0;background:var(--wcu-control);text-align:right;font-variant-numeric:tabular-nums;box-sizing:border-box;box-shadow:none}
      [data-wincu-settings] .wcu-fields .wcu-number input:focus-visible{outline:none}
      [data-wincu-settings] .wcu-fields .wcu-number input:disabled{opacity:1}
      [data-wincu-settings] .wcu-fields .wcu-number input::-webkit-inner-spin-button,[data-wincu-settings] .wcu-fields .wcu-number input::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}
      [data-wincu-settings] .wcu-fields .wcu-number>span{position:static;flex:none;transform:none;pointer-events:none;color:var(--wcu-subtle);font-size:12px;line-height:1;white-space:nowrap}
      [data-wincu-settings] .wcu-field{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-height:36px;font-size:13px;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-field>.wcu-item-title{font-size:13px;line-height:22px;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-info{display:inline-flex;align-items:center;justify-content:center;flex:none;width:22px;height:22px;border-radius:50%;color:var(--wcu-subtle);opacity:.54;cursor:help;outline:none;transition:opacity .15s,color .15s,background .15s}
      [data-wincu-settings] .wcu-info>svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.25;stroke-linecap:round}
      [data-wincu-settings] .wcu-info:hover,[data-wincu-settings] .wcu-info[data-open],[data-wincu-settings] .wcu-info:focus-visible{opacity:1;color:var(--wcu-fg);background:var(--wcu-hover)}
      [data-wincu-settings] .wcu-info:focus-visible{box-shadow:0 0 0 2px var(--wcu-accent)}
      [data-wincu-settings] .wcu-tip{display:none;position:fixed;inset:auto;margin:0;z-index:2147483000;width:max-content;max-width:min(300px,calc(100vw - 16px));padding:8px 11px;overflow:visible;border-radius:var(--dsw-radius-sm,8px);background:var(--wcu-tip-bg);color:var(--wcu-tip-fg);border:.5px solid rgba(255,255,255,.1);font-size:12px;font-weight:400;line-height:1.6;text-align:left;white-space:normal;box-shadow:0 6px 20px rgba(0,0,0,.2);cursor:default}
      [data-wincu-settings] .wcu-tip[data-open]{display:block;animation:wcu-tip-in .12s ease-out}
      [data-wincu-settings] .wcu-tip:after{content:'';position:absolute;width:7px;height:7px;background:inherit;border:inherit;transform:rotate(45deg)}
      [data-wincu-settings] .wcu-tip[data-side=top]:after{left:calc(var(--wcu-caret,50%) - 4px);bottom:-4px;border-top:0;border-left:0}
      [data-wincu-settings] .wcu-tip[data-side=bottom]:after{left:calc(var(--wcu-caret,50%) - 4px);top:-4px;border-bottom:0;border-right:0}
      [data-wincu-settings] .wcu-tip[data-side=left]:after{right:-4px;top:calc(50% - 4px);border-bottom:0;border-left:0}
      @keyframes wcu-tip-in{from{opacity:0}}
      [data-wincu-settings] input[role=switch]{appearance:none;flex:none;width:36px;height:20px;margin:0;border-radius:999px;background:var(--dsw-alias-border-l4,rgba(128,128,128,.34));position:relative;cursor:pointer;transition:background .18s,box-shadow .18s}
      [data-wincu-settings] input[role=switch]:hover:not(:disabled){box-shadow:0 0 0 2px color-mix(in srgb,var(--wcu-fg) 8%,transparent)}
      [data-wincu-settings] input[role=switch]:after{content:'';position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 2.5px rgba(0,0,0,.26);transition:transform .18s cubic-bezier(.22,1,.36,1)}
      [data-wincu-settings] input[role=switch]:checked{background:var(--wcu-accent)}
      [data-wincu-settings] input[role=switch]:checked:hover:not(:disabled){box-shadow:0 0 0 2px color-mix(in srgb,var(--wcu-accent) 22%,transparent)}
      [data-wincu-settings] input[role=switch]:checked:after{transform:translateX(16px)}
      [data-wincu-settings] input[role=switch]:disabled{opacity:1;cursor:not-allowed;background:color-mix(in srgb,var(--wcu-fg) 14%,var(--wcu-card));box-shadow:inset 0 0 0 1px var(--wcu-line)}
      [data-wincu-settings] input[role=switch]:disabled:after{opacity:.72}
      [data-wincu-settings] input[role=switch]:checked:disabled{background:color-mix(in srgb,var(--wcu-accent) 52%,var(--wcu-card));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--wcu-accent) 68%,transparent)}
      [data-wincu-settings] input[role=switch]:checked:disabled:after{opacity:.94}
      body[data-ds-dark-theme] [data-wincu-settings] input[role=switch]:disabled{background:rgba(255,255,255,.12);box-shadow:inset 0 0 0 1px rgba(255,255,255,.22)}
      body[data-ds-dark-theme] [data-wincu-settings] input[role=switch]:disabled:after{background:#b8bcc6;opacity:.85}
      body[data-ds-dark-theme] [data-wincu-settings] input[role=switch]:checked:disabled{background:#34569e;box-shadow:inset 0 0 0 1px #5f87e6}
      body[data-ds-dark-theme] [data-wincu-settings] input[role=switch]:checked:disabled:after{background:#e5ecff;opacity:1}
      [data-wincu-settings] .wcu-field .wcu-text{width:min(190px,100%)}
      [data-wincu-settings] .wcu-detail>summary[data-wincu-collapse]{width:100%;box-sizing:border-box}
      [data-wincu-settings] .wcu-detail[open]>summary[data-wincu-collapse]::after{content:attr(data-wincu-collapse);margin-inline-start:auto;color:var(--wcu-muted);font-size:12px;white-space:nowrap}
      [data-wincu-settings] .wcu-detail>.wcu-notice{margin-top:2px}
      [data-wincu-settings] .wcu-tool-detail{position:relative;margin:12px 0 0;border:.5px solid var(--wcu-line-strong);border-radius:var(--dsw-radius-md,12px);padding:0 14px}
      [data-wincu-settings] .wcu-shortcut-value{gap:1px;padding:2px;color:var(--wcu-muted);text-align:center}
      [data-wincu-settings] .wcu-shortcut-value .wcu-key{min-width:21px;height:18px;padding:0 4px;font-size:10px;border-radius:4px;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-shortcut-value[data-keys='2']:not([data-recording=true]) .wcu-key{min-width:0;max-width:50%;height:15px;padding:0 1px;font-size:8px;white-space:nowrap}
      [data-wincu-settings] .wcu-shortcut-value:is([data-keys='3'],[data-keys='4']):not([data-recording=true]){display:grid;grid-template-columns:repeat(2,minmax(0,1fr));grid-template-rows:repeat(2,minmax(0,1fr))}
      [data-wincu-settings] .wcu-shortcut-value:is([data-keys='3'],[data-keys='4']):not([data-recording=true]) .wcu-key{height:auto;min-width:0;min-height:0;max-width:100%;padding:0 1px;font-size:8px;line-height:10px;white-space:nowrap}
      [data-wincu-settings] .wcu-shortcut-value .wcu-plus{display:none}
      [data-wincu-settings] select.wcu-control{width:auto;min-width:132px;min-height:30px;padding:4px 8px;cursor:pointer}
      [data-wincu-settings] .wcu-notice{margin:12px 0 2px;padding:10px 14px 4px;border-radius:var(--dsw-radius-md,12px);background:var(--wcu-sunken);border:.5px solid var(--wcu-line);font-size:12.5px;line-height:1.6;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-notice strong{display:block;margin:0 0 2px;font-size:13px;font-weight:600;color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-notice ol,[data-wincu-settings] .wcu-notice ul{margin:0 0 8px;padding-left:20px}
      [data-wincu-settings] .wcu-notice li{margin:2px 0}
      [data-wincu-settings] .wcu-notice p{margin:0 0 8px}
      [data-wincu-settings] .wcu-lane{padding-block:8px}
      [data-wincu-settings][data-wide]{max-width:960px;margin-inline:auto}
      [data-wincu-settings][data-narrow] .wcu-item{gap:6px}
      [data-wincu-settings][data-narrow] .wcu-art{width:46px;height:32px}
      [data-wincu-settings][data-narrow] .wcu-grid{--wcu-tile-height:32px}
      [data-wincu-settings][data-narrow] .wcu-item-head{gap:4px}
      [data-wincu-settings][data-narrow] .wcu-item-head .wcu-item-title{font-size:13px}
      [data-wincu-settings][data-narrow] .wcu-action-head .wcu-item-title{font-size:12px}
      [data-wincu-settings][data-narrow] .wcu-action-head button.wcu-compact-action{font-size:11.5px;padding:0 5px}
      [data-wincu-settings][data-narrow] :is(.wcu-vision-tools,.wcu-learned){margin-inline-start:52px}
      [data-wincu-settings] .wcu-lane+.wcu-lane{margin-top:4px;border-top:.5px solid var(--wcu-soft-line)}
      [data-wincu-settings] .wcu-lane-head{display:flex;align-items:center;gap:8px;min-height:32px;margin:0 0 8px}
      [data-wincu-settings] .wcu-lane-head>h4{flex:none;margin:0;font-size:13.5px;font-weight:600;line-height:22px;color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-lane-note{min-width:0;font-size:12px;line-height:18px;color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-lane-head>.wcu-end{display:flex;align-items:center;flex:none}
      [data-wincu-settings] .wcu-lane-head>.wcu-end>label{font-size:13px;line-height:22px;color:var(--wcu-muted);cursor:pointer}
      [data-wincu-settings] .wcu-lane-head select.wcu-control{min-width:76px;min-height:26px;height:26px;margin-left:6px;padding:0 6px;font-size:12px}
      [data-wincu-settings] .wcu-lane-hint{margin:8px 0 0;font-size:12px;line-height:18px;color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-tag[data-tone=accent]{color:var(--wcu-accent);border-color:color-mix(in srgb,var(--wcu-accent) 55%,transparent);background:transparent}
      [data-wincu-settings] .wcu-guide-head>strong .wcu-info{vertical-align:middle;margin-left:2px}
      [data-wincu-settings] .wcu-browser-fallback{margin-top:10px}
      [data-wincu-settings] .wcu-browser-fallback:not([open])>:not(summary),
      [data-wincu-settings] [data-wincu-signin-panel]:not([open])>:not(summary),
      [data-wincu-settings] [data-wincu-signin-notice]:not([open])>:not(summary),
      [data-wincu-settings] [data-wincu-signin-leftover]:not([open])>:not(summary),
      [data-wincu-settings] [data-wincu-signin-stored-details]:not([open])>:not(summary),
      [data-wincu-settings] [data-wincu-extension-guide] details:not([open])>:not(summary){display:none}
      [data-wincu-settings] .wcu-signin-alert{margin:8px 0 0;font-size:12px;line-height:1.5}
      [data-wincu-settings] .wcu-signin-fold,[data-wincu-settings] .wcu-signin-notice-fold,[data-wincu-settings] .wcu-signin-leftover-fold{margin-top:8px}
      [data-wincu-settings] .wcu-signin-fold>summary,[data-wincu-settings] .wcu-signin-notice-fold>summary,[data-wincu-settings] .wcu-signin-leftover-fold>summary{padding:5px 0 2px;font-size:13px;font-weight:500;color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-signin-head-meta{font-weight:400;font-size:12px;color:var(--wcu-subtle);margin-inline-start:6px}
      [data-wincu-settings] .wcu-signin-fold[open]>summary .wcu-signin-head-meta,[data-wincu-settings] .wcu-signin-leftover-fold[open]>summary .wcu-signin-head-meta,[data-wincu-settings] .wcu-signin-subfold[open]>summary .wcu-signin-head-meta{display:none}
      [data-wincu-settings] .wcu-signin-box{margin:4px 0 2px;padding:10px 14px 12px}
      [data-wincu-settings] .wcu-signin-box p{margin:0}
      [data-wincu-settings] .wcu-signin-mode-row{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px}
      [data-wincu-settings] .wcu-signin-row{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px 10px}
      [data-wincu-settings] .wcu-signin-label{display:inline-flex;align-items:center;gap:2px;font-size:12.5px;font-weight:600;color:var(--wcu-fg)}
      [data-wincu-settings] :is(.wcu-signin-mode-row,.wcu-signin-row) .wcu-segment label{padding:2px 10px;font-size:12px;white-space:nowrap}
      [data-wincu-settings] .wcu-signin-summary{margin:6px 0 0;font-size:12px;line-height:1.55;color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-signin-add{display:flex;align-items:center;gap:6px;margin:8px 0 4px}
      [data-wincu-settings] .wcu-signin-add input.wcu-control{flex:1;min-width:0;min-height:30px;height:30px;padding:4px 9px;font-size:12.5px}
      [data-wincu-settings] .wcu-signin-add button.wcu-signin-add-btn{flex:none;height:30px;padding:0 12px;font-size:12.5px;border-radius:var(--dsw-radius-sm,8px);background:var(--wcu-control);border:.5px solid var(--wcu-line-strong);color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-signin-add button.wcu-signin-add-btn:hover:enabled{background:var(--wcu-hover);border-color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-signin-box ul.wcu-signin-list{list-style:none;margin:6px 0 0;padding:0;border-top:.5px solid var(--wcu-line)}
      [data-wincu-settings] .wcu-signin-box li.wcu-signin-item{margin:0;padding:6px 4px;border-bottom:.5px solid var(--wcu-line);transition:background .12s}
      [data-wincu-settings] .wcu-signin-box li.wcu-signin-item:hover{background:var(--wcu-hover)}
      [data-wincu-settings] .wcu-signin-item-row{display:flex;align-items:center;gap:6px 8px;flex-wrap:wrap;min-height:22px}
      [data-wincu-settings] .wcu-signin-item-main{flex:1;min-width:120px;display:flex;align-items:center;flex-wrap:wrap;gap:4px 6px}
      [data-wincu-settings] .wcu-signin-item-main .wcu-tag{margin-right:0}
      [data-wincu-settings] .wcu-signin-domain{font:12px/1.4 Consolas,'Cascadia Mono',monospace;color:var(--wcu-fg);overflow-wrap:anywhere}
      [data-wincu-settings] .wcu-signin-entry-name{font-size:12.5px;line-height:1.4;color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-signin-actions{display:inline-flex;align-items:center;flex-wrap:wrap;gap:4px 10px;margin-left:auto}
      [data-wincu-settings] .wcu-signin-link{height:20px;padding:0;border:0;border-radius:0;background:none;color:var(--wcu-link);font-size:12px;line-height:20px}
      [data-wincu-settings] .wcu-signin-link:hover:enabled{background:none;text-decoration:underline}
      [data-wincu-settings] .wcu-signin-link[data-danger]{color:var(--dsw-alias-state-error-primary,#d93f3f)}
      [data-wincu-settings] .wcu-signin-box ul.wcu-signin-sublist{list-style:none;margin:5px 0 2px 10px;padding:0 0 0 10px;border-left:1.5px solid var(--wcu-line-strong)}
      [data-wincu-settings] .wcu-signin-box li.wcu-signin-subitem{margin:0;padding:3px 2px;font-size:12px}
      [data-wincu-settings] .wcu-signin-confirm{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px 10px;margin:6px 0 2px;padding:6px 10px;border-radius:var(--dsw-radius-sm,8px);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d93f3f) 9%,var(--wcu-control));border:.5px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#d93f3f) 34%,transparent);font-size:12px;line-height:1.5;color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-signin-confirm>span{flex:1;min-width:160px;overflow-wrap:anywhere}
      [data-wincu-settings] .wcu-signin-note{margin:6px 0 0;font-size:11.5px;line-height:1.5;color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-signin-divider{margin:10px 0 0;padding-top:8px;border-top:.5px solid var(--wcu-line)}
      [data-wincu-settings] .wcu-signin-subfold>summary{padding:2px 0;font-size:12.5px;font-weight:500;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-signin-subfold-body{margin-top:6px}
      [data-wincu-settings] .wcu-signin-stored-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-signin-stored-tools{display:inline-flex;align-items:center;gap:10px;margin-left:auto}
      [data-wincu-settings] .wcu-signin-risk-brief{margin:1px 0 0 13px;font-size:12px;line-height:1.5;color:var(--wcu-subtle)}
      [data-wincu-settings] [data-wincu-extension-online-prompt]:not([open]){margin-bottom:6px}
      [data-wincu-settings] .wcu-guide-head{display:flex;align-items:center;gap:8px;margin:0 0 6px}
      [data-wincu-settings] .wcu-guide-head>strong{flex:1;margin:0}
      [data-wincu-settings] .wcu-guide-head>.wcu-segment label{padding:2px 10px;font-size:12px}
      [data-wincu-settings] .wcu-address{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin:4px 0}
      [data-wincu-settings] .wcu-address code{font:12px/1.5 Consolas,'Cascadia Mono',monospace;color:var(--wcu-fg);background:var(--wcu-control);border:.5px solid var(--wcu-line-strong);border-radius:6px;padding:1px 6px;user-select:all;overflow-wrap:anywhere}
      [data-wincu-settings] .wcu-address button.wcu-small{height:24px;padding:0 8px;border-radius:var(--dsw-radius-sm,8px)}
      [data-wincu-settings] .wcu-region{border:.5px solid var(--wcu-card-edge);border-radius:14px;background:var(--wcu-card);box-shadow:var(--wcu-card-shadow);padding:9px 15px;margin-bottom:8px}
      [data-wincu-settings] .wcu-region-title{font-size:13.5px;font-weight:600;letter-spacing:-.01em;color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-work-extra{margin-top:10px;padding-top:9px;border-top:.5px solid var(--wcu-soft-line);display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 12px}
      [data-wincu-settings] .wcu-work-extra>.wcu-item-title,[data-wincu-settings] .wcu-work-extra-lead>.wcu-item-title{font-size:13.5px;color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-work-extra-lead{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 180px}
      [data-wincu-settings] .wcu-work-extra-sub{margin:0;font-size:12px;line-height:1.45;color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-work-extra>.wcu-segment{flex:none;margin-left:auto}
      [data-wincu-settings] .wcu-work-extra>.wcu-segment label{padding:3px 11px;font-size:12.5px;line-height:19px}
      [data-wincu-settings] .wcu-work-extra>:is(select.wcu-control,.wcu-choice){width:auto;min-width:112px;min-height:28px;height:28px;padding:2px 8px;font-size:12.5px}
      [data-wincu-settings] .wcu-work-extra:has(:is(input,select,.wcu-choice):disabled)>:is(.wcu-item-title,.wcu-work-extra-lead){opacity:.6}
      [data-wincu-settings] .wcu-check-bar{padding:7px 15px;border-radius:14px}
      [data-wincu-settings] .wcu-doctor-head .wcu-doctor-summary{display:inline-flex;align-items:center;gap:6px}
      [data-wincu-settings] .wcu-state-dot{display:inline-grid;flex:none;place-items:center;width:10px;height:10px;color:var(--dsw-alias-state-idle-primary,var(--wcu-subtle))}
      [data-wincu-settings] .wcu-state-dot::after{content:'';width:6px;height:6px;border-radius:50%;corner-shape:round;background:currentColor}
      [data-wincu-settings] .wcu-state-dot[data-state=done]{color:var(--wcu-ok)}
      [data-wincu-settings] .wcu-state-dot[data-state=error]{color:var(--wcu-err)}
      [data-wincu-settings] .wcu-state-dot[data-state=warning]{color:var(--wcu-warn)}
      [data-wincu-settings] .wcu-doctor-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
      [data-wincu-settings] .wcu-doctor-summary{font-size:12px;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-doctor-tools{display:inline-flex;flex-wrap:wrap;align-items:center;gap:6px;margin-left:auto}
      [data-wincu-settings] .wcu-doctor-tools button{white-space:nowrap;flex:none}
      [data-wincu-settings] .wcu-doctor-head>.wcu-doctor-summary{flex:1 1 130px;min-width:0;overflow-wrap:anywhere}
      [data-wincu-settings] .wcu-check-bar .wcu-doctor-summary[data-tone=error]{color:var(--wcu-err)}
      [data-wincu-settings] .wcu-browser-links{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;margin-top:8px}
      [data-wincu-settings] :is(.wcu-browser-link,button.wcu-browser-link){display:inline-flex;align-items:center;gap:5px;font-size:12px;line-height:1;color:var(--wcu-muted);padding:0 10px;height:28px;min-height:28px;border:.5px solid var(--wcu-soft-line);border-radius:8px;background:var(--wcu-control);transition:border-color .15s,background .15s}
      [data-wincu-settings] .wcu-browser-link[data-state=connected]{background:color-mix(in srgb,var(--wcu-ok) 6%,var(--wcu-control));border-color:color-mix(in srgb,var(--wcu-ok) 28%,var(--wcu-soft-line))}
      [data-wincu-settings] .wcu-browser-link strong{font-weight:500;color:var(--wcu-fg)}
      [data-wincu-settings] button.wcu-browser-link:not(:disabled){cursor:pointer}
      [data-wincu-settings] button.wcu-browser-link:not(:disabled):hover{border-color:var(--wcu-line-strong);background:var(--wcu-hover)}
      [data-wincu-settings] .wcu-browser-link[data-state=connected]::before{content:'';width:6px;height:6px;background:var(--wcu-ok);border-radius:50%}
      [data-wincu-settings] .wcu-browser-link[data-state=not-installed]{opacity:.62;color:var(--wcu-subtle);cursor:default}
      [data-wincu-settings] .wcu-browser-link[data-state=not-installed] img{filter:grayscale(1);opacity:.65}
      [data-wincu-settings] .wcu-browser-link[data-state=not-installed] strong{color:var(--wcu-muted);font-weight:400}
      [data-wincu-settings] .wcu-browser-link[data-state=not-installed]>span{color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-other-clients{padding:11px 15px 12px}
      [data-wincu-settings] .wcu-other-head{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin-bottom:6px}
      [data-wincu-settings] .wcu-other-head h3{margin:0}
      [data-wincu-settings] .wcu-other-head .wcu-tag{border-radius:5px;padding:0 6px;border:1px solid var(--wcu-line-strong);background:transparent;color:var(--wcu-muted);margin-right:0}
      [data-wincu-settings] .wcu-other-desc{margin:0 0 10px;font-size:12px;line-height:1.5;color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-client-chips{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-bottom:10px}
      [data-wincu-settings] .wcu-client-chips button.wcu-client-chip,[data-wincu-settings] .wcu-client-chips button.wcu-client-more{line-height:1;background:transparent;color:var(--wcu-fg);border:1px solid var(--wcu-line);box-shadow:none;height:29px;padding:0 7px;font-size:12px;font-weight:500;border-radius:8px}
      [data-wincu-settings] button.wcu-client-chip{display:inline-flex;align-items:center;white-space:nowrap}
      [data-wincu-settings] .wcu-client-chip img{margin-right:4px;flex:none}
      body[data-ds-dark-theme] [data-wincu-settings] .wcu-client-chip img{content:var(--wcu-dark-logo,normal)}
      [data-wincu-settings] .wcu-client-chips button.wcu-client-chip[aria-pressed=true]{color:var(--wcu-fg);background:color-mix(in srgb,var(--wcu-fg) 6%,transparent);border-color:color-mix(in srgb,var(--wcu-fg) 26%,transparent)}
      [data-wincu-settings] .wcu-client-chips button[aria-pressed=true]::before{display:inline-block;content:'';width:8px;height:4px;border-left:1.6px solid currentColor;border-bottom:1.6px solid currentColor;transform:translateY(-1px) rotate(-45deg);margin-right:6px}
      [data-wincu-settings] .wcu-client-chips button.wcu-client-more{display:inline-flex;position:relative;align-items:center;gap:7px;line-height:1}
      [data-wincu-settings] .wcu-client-chips button.wcu-client-more:after{content:'';width:5px;height:5px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:translateY(-1px) rotate(45deg);transition:transform .15s}
      [data-wincu-settings] .wcu-client-chips button.wcu-client-more[aria-expanded=true]{border-color:var(--wcu-line-strong);background:var(--wcu-hover)}
      [data-wincu-settings] .wcu-client-chips button.wcu-client-more[aria-expanded=true]:after{transform:translateY(2px) rotate(225deg)}
      [data-wincu-settings] .wcu-client-chips button.wcu-client-more:hover:enabled{border-color:var(--wcu-line-strong);background:var(--wcu-hover)}
      [data-wincu-settings] .wcu-client-popover{display:none;position:fixed;inset:auto;margin:0;padding:0;z-index:2147483000;width:min(312px,calc(100vw - 16px));flex-direction:column;overflow:hidden;border-radius:10px;border:1px solid var(--wcu-line-strong);background:var(--wcu-control);color:var(--wcu-fg);box-shadow:0 10px 28px rgba(15,23,42,.16),0 2px 6px rgba(15,23,42,.08);text-align:left}
      [data-wincu-settings] .wcu-client-popover::backdrop{background:transparent}
      body[data-ds-dark-theme] [data-wincu-settings] .wcu-client-popover{background:#25262b;border-color:rgba(255,255,255,.15);box-shadow:0 12px 32px rgba(0,0,0,.52),0 2px 8px rgba(0,0,0,.32)}
      [data-wincu-settings] .wcu-client-popover:popover-open,[data-wincu-settings] .wcu-client-popover[data-open]{display:flex;animation:wcu-tip-in .12s ease-out}
      [data-wincu-settings] .wcu-client-popover[data-fallback=true]{display:flex;position:static;inset:auto;z-index:auto;width:100%;max-width:340px;max-height:304px;margin:0 0 10px;box-shadow:none;animation:none}
      [data-wincu-settings] .wcu-client-search-wrap{flex:none;padding:8px;border-bottom:.5px solid var(--wcu-line);background:inherit}
      [data-wincu-settings] .wcu-client-search-box{display:flex;align-items:center;gap:6px;height:30px;padding:0 8px;border-radius:7px;border:1px solid var(--wcu-line);background:var(--wcu-sunken);transition:border-color .15s,box-shadow .15s}
      body[data-ds-dark-theme] [data-wincu-settings] .wcu-client-search-box{background:#1b1c20;border-color:rgba(255,255,255,.14)}
      [data-wincu-settings] .wcu-client-search-box:focus-within{border-color:var(--wcu-accent);box-shadow:0 0 0 2px color-mix(in srgb,var(--wcu-accent) 18%,transparent)}
      [data-wincu-settings] .wcu-client-search-icon{width:13px;height:13px;flex:none;fill:none;stroke:var(--wcu-subtle);stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
      [data-wincu-settings] .wcu-client-search-input{flex:1 1 auto;min-width:0;width:100%;height:100%;margin:0;padding:0;border:0;background:transparent;color:var(--wcu-fg);font:12.5px/1.2 inherit;box-shadow:none;outline:none}
      [data-wincu-settings] .wcu-client-search-input::placeholder{color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-client-search-input:focus-visible{outline:none}
      [data-wincu-settings] .wcu-client-popover button.wcu-client-search-clear{flex:none;width:18px;height:18px;min-width:18px;padding:0;border:0;border-radius:50%;background:transparent;color:var(--wcu-subtle);font-size:13px;line-height:1}
      [data-wincu-settings] .wcu-client-popover button.wcu-client-search-clear:hover:enabled{background:var(--wcu-hover);color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-client-listbox{flex:1 1 auto;min-height:0;max-height:248px;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;scrollbar-width:thin;padding:4px;margin:0}
      [data-wincu-settings] .wcu-client-listbox[hidden]{display:none}
      [data-wincu-settings] .wcu-client-option{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:32px;padding:5px 8px;border-radius:6px;cursor:pointer;font-size:12.5px;line-height:1.35;color:var(--wcu-fg);user-select:none;transition:background .1s}
      [data-wincu-settings] .wcu-client-option[data-active=true]{background:var(--wcu-hover)}
      body[data-ds-dark-theme] [data-wincu-settings] .wcu-client-option[data-active=true]{background:rgba(255,255,255,.08)}
      [data-wincu-settings] .wcu-client-option[aria-selected=true]{font-weight:500;background:color-mix(in srgb,var(--wcu-accent) 10%,transparent)}
      body[data-ds-dark-theme] [data-wincu-settings] .wcu-client-option[aria-selected=true]{background:color-mix(in srgb,var(--wcu-accent) 18%,transparent)}
      [data-wincu-settings] .wcu-client-option[aria-selected=true][data-active=true]{background:color-mix(in srgb,var(--wcu-accent) 16%,transparent)}
      body[data-ds-dark-theme] [data-wincu-settings] .wcu-client-option[aria-selected=true][data-active=true]{background:color-mix(in srgb,var(--wcu-accent) 26%,transparent)}
      [data-wincu-settings] .wcu-client-option-name{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}
      [data-wincu-settings] .wcu-client-option-meta{display:inline-flex;align-items:center;gap:6px;flex:none;max-width:56%}
      [data-wincu-settings] .wcu-client-option-mode{font-size:11px;font-weight:400;color:var(--wcu-muted);white-space:nowrap}
      [data-wincu-settings] .wcu-client-option-check{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;flex:none;color:var(--wcu-accent)}
      body[data-ds-dark-theme] [data-wincu-settings] .wcu-client-option-check{color:var(--wcu-link)}
      [data-wincu-settings] .wcu-client-option-check svg{width:12px;height:12px;fill:none;stroke:currentColor;stroke-width:2.1;stroke-linecap:round;stroke-linejoin:round}
      [data-wincu-settings] .wcu-client-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:18px 12px;text-align:center;font-size:12px;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-client-empty button.wcu-small{height:26px;padding:0 10px;font-size:12px}
      [data-wincu-settings] button.wcu-client-chip:hover:enabled{border-color:var(--wcu-line-strong);background:var(--wcu-hover)}
      [data-wincu-settings][data-narrow] .wcu-client-chips{gap:5px}
      [data-wincu-settings] .wcu-other-actions button.wcu-small svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.6}
      [data-wincu-settings] .wcu-other-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px}
      [data-wincu-settings] .wcu-other-actions button.wcu-small{display:inline-flex;align-items:center;gap:7px;height:32px;padding:0 12px;border-color:color-mix(in srgb,var(--wcu-link) 42%,var(--wcu-line));background:color-mix(in srgb,var(--wcu-link) 5%,var(--wcu-card));color:var(--wcu-link);font-weight:500}
      [data-wincu-settings] .wcu-other-actions button.wcu-small:hover:enabled{border-color:color-mix(in srgb,var(--wcu-accent) 70%,transparent);background:color-mix(in srgb,var(--wcu-accent) 14%,var(--wcu-control))}
      [data-wincu-settings] .wcu-other-actions a.wcu-other-link{font-size:12px;color:var(--wcu-link);text-decoration:none;white-space:nowrap}
      [data-wincu-settings] .wcu-other-actions a.wcu-other-link:hover{text-decoration:underline}
      [data-wincu-settings] .wcu-other-clients .wcu-detail{margin-top:8px}
      [data-wincu-settings] .wcu-other-principle{margin:10px 0 0;padding-top:9px;border-top:.5px solid var(--wcu-soft-line);font-size:11.5px;line-height:1.55;color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-doctor-pills{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
      [data-wincu-settings] .wcu-doctor-pill{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11.5px;border:.5px solid var(--wcu-line-strong);background:var(--wcu-control);color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-doctor-list{display:flex;flex-direction:column;gap:6px;margin-top:8px}
      [data-wincu-settings] .wcu-doctor-layer{display:grid;grid-template-columns:auto auto minmax(0,1fr) auto;column-gap:8px;row-gap:3px;align-items:center;padding:8px 10px;border-radius:var(--dsw-radius-sm,8px);border:.5px solid var(--wcu-line);background:var(--wcu-sunken)}
      [data-wincu-settings] .wcu-doctor-layer>.wcu-doctor-layer-row{display:contents}
      [data-wincu-settings] .wcu-doctor-layer-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
      [data-wincu-settings] .wcu-doctor-badge{display:inline-flex;align-items:center;gap:3px;padding:1px 6px;border-radius:999px;font-size:11px;font-weight:600;border:.5px solid currentColor;white-space:nowrap}
      [data-wincu-settings] .wcu-doctor-layer .wcu-doctor-badge{grid-column:1;grid-row:1}
      [data-wincu-settings] .wcu-doctor-badge[data-status=ok],[data-wincu-settings] .wcu-doctor-pill[data-status=ok]{color:var(--wcu-ok)}
      [data-wincu-settings] .wcu-doctor-badge[data-status=warn],[data-wincu-settings] .wcu-doctor-pill[data-status=warn]{color:var(--wcu-warn)}
      [data-wincu-settings] .wcu-doctor-badge[data-status=error],[data-wincu-settings] .wcu-doctor-pill[data-status=error]{color:var(--wcu-err)}
      [data-wincu-settings] .wcu-doctor-name{font-size:12.5px;font-weight:600;color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-doctor-layer .wcu-doctor-name{grid-column:2;grid-row:1;white-space:nowrap}
      [data-wincu-settings] .wcu-doctor-detail{margin:3px 0 0;font-size:11.5px;color:var(--wcu-subtle);overflow-wrap:anywhere}
      [data-wincu-settings] .wcu-doctor-layer-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:6px;margin-left:auto;max-width:100%}
      [data-wincu-settings] .wcu-doctor-layer-actions button{white-space:nowrap;flex:none}
      [data-wincu-settings] .wcu-doctor-layer .wcu-doctor-layer-actions{grid-column:4;grid-row:1 / span 2;align-self:center;justify-self:end;margin:0}
      [data-wincu-settings] .wcu-doctor-layer .wcu-doctor-layer-actions:empty{display:none}
      [data-wincu-settings] .wcu-doctor-layer[data-status="ok"]{padding-block:7px}
      [data-wincu-settings] .wcu-doctor-layer[data-status="ok"] .wcu-doctor-layer-actions{grid-row:1}
      [data-wincu-settings] .wcu-doctor-layer[data-status="ok"] .wcu-doctor-detail{grid-column:3;grid-row:1;margin:0;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      [data-wincu-settings] .wcu-doctor-layer[data-status="ok"]:not(:has(.wcu-doctor-layer-actions>*)) .wcu-doctor-detail{grid-column:3 / 5}
      [data-wincu-settings] .wcu-doctor-layer:not([data-status="ok"]) .wcu-doctor-name{grid-column:2 / 4;white-space:normal}
      [data-wincu-settings] .wcu-doctor-layer:not([data-status="ok"]) .wcu-doctor-detail{grid-column:1 / 4;grid-row:2;margin:0;white-space:normal}
      [data-wincu-settings] .wcu-doctor-layer:not([data-status="ok"]):not(:has(.wcu-doctor-layer-actions>*)) .wcu-doctor-name{grid-column:2 / 5}
      [data-wincu-settings] .wcu-doctor-layer:not([data-status="ok"]):not(:has(.wcu-doctor-layer-actions>*)) .wcu-doctor-detail{grid-column:1 / 5}
      [data-wincu-settings][data-narrow] .wcu-doctor-layer:not([data-status="ok"]) .wcu-doctor-layer-actions:has(button+button){flex-direction:column;align-items:stretch}
      [data-wincu-settings][data-narrow] .wcu-doctor-layer:not([data-status="ok"]) .wcu-doctor-layer-actions:has(button+button)>button{width:100%}
      [data-wincu-settings] .wcu-doctor-confirm-box{grid-column:1 / -1;margin-top:8px;padding:8px 10px;border-radius:var(--dsw-radius-sm,8px);border:1px solid var(--wcu-line-strong);background:var(--wcu-control);display:flex;flex-direction:column;gap:7px}
      [data-wincu-settings] .wcu-doctor-confirm-text{margin:0;font-size:12px;line-height:1.5;color:var(--wcu-fg);overflow-wrap:anywhere}
      [data-wincu-settings] .wcu-doctor-confirm-actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
      [data-wincu-settings] .wcu-doctor-confirm-actions button{white-space:nowrap;flex:none}
      [data-wincu-settings] .wcu-doctor-confirm-actions button.wcu-doctor-confirm-btn{background:var(--wcu-primary);border-color:transparent;color:var(--wcu-primary-fg);font-weight:500}
      [data-wincu-settings] .wcu-doctor-confirm-actions button.wcu-doctor-confirm-btn:hover:enabled{opacity:.88}
      [data-wincu-settings] .wcu-tabs{display:flex;align-items:center;gap:4px;margin:6px 0;padding-bottom:6px;border-bottom:.5px solid var(--wcu-line)}
      [data-wincu-settings] .wcu-tab-btn{height:26px;padding:0 10px;border:.5px solid transparent;border-radius:7px;background:transparent;color:var(--wcu-muted);font-size:12px}
      [data-wincu-settings] .wcu-tab-btn[aria-selected=true]{border-color:var(--wcu-line-strong);background:var(--wcu-control);color:var(--wcu-fg);font-weight:600}
      [data-wincu-settings] .wcu-wb-toolbar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:6px 0}
      [data-wincu-settings] .wcu-wb-search{flex:1;min-width:140px;height:28px;min-height:28px;padding:2px 8px;font-size:12px}
      [data-wincu-settings] .wcu-wf-steps{margin:6px 0 2px;padding:6px 8px;border-radius:6px;background:var(--wcu-sunken);border:.5px solid var(--wcu-line);display:flex;flex-direction:column;gap:4px}
      [data-wincu-settings] .wcu-wf-step-row{display:flex;align-items:baseline;gap:6px;flex-wrap:wrap;font-size:11.5px;line-height:1.45;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-wf-drift-box{margin:6px 0 2px;padding:6px 8px;border-radius:6px;background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b26a00) 8%,var(--wcu-control));border:.5px solid color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b26a00) 35%,transparent);font-size:11.5px}
      [data-wincu-settings] .wcu-wf-drift-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
      [data-wincu-settings] .wcu-wf-drift-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:4px}
      [data-wincu-settings] .wcu-note-editor{display:flex;flex-direction:column;gap:6px;margin:6px 0;padding:8px;border-radius:8px;background:var(--wcu-sunken);border:.5px solid var(--wcu-line-strong)}
      [data-wincu-settings] .wcu-note-editor-row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
      [data-wincu-settings] .wcu-draft-step-removed{opacity:.5;text-decoration:line-through}
      [data-wincu-settings] .wcu-recipe-rejected{margin:6px 0;padding:6px 8px;border-radius:6px;border:.5px solid color-mix(in srgb,var(--wcu-warn) 45%,transparent);background:color-mix(in srgb,var(--wcu-warn) 8%,var(--wcu-control));font-size:11.5px;color:var(--wcu-warn)}
      [data-wincu-settings] .wcu-app-attr{margin-left:6px;font-weight:400;font-size:11px;color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-recipe-block{margin-top:8px;padding-top:6px;border-top:.5px solid var(--wcu-line)}
      [data-wincu-settings] dialog.wcu-wf-dialog{width:min(480px,calc(100vw - 32px))}
      [data-wincu-settings] .wcu-wf-form-field{display:flex;flex-direction:column;gap:4px;margin-top:8px;font-size:12.5px}
      [data-wincu-settings] .wcu-wf-form-field label{font-weight:500;color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-wf-prompt-box{margin-top:10px;padding:8px 10px;border-radius:8px;background:var(--wcu-sunken);border:.5px solid var(--wcu-line-strong);font-size:12px}
      [data-wincu-settings] .wcu-wf-prompt-box code{display:block;margin:4px 0;white-space:pre-wrap;overflow-wrap:anywhere;font-family:Consolas,'Cascadia Mono',monospace}
      [data-wincu-settings] .wcu-wf-send-status{margin:6px 0 0;font-size:12px;line-height:1.45;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-wf-send-status[data-tone="success"]{color:var(--wcu-ok)}
      [data-wincu-settings] .wcu-wf-send-status[data-tone="warning"]{color:var(--wcu-warn)}
      [data-wincu-settings] .wcu-wf-send-status[data-tone="error"]{color:var(--wcu-err)}
      [data-wincu-settings] .wcu-wf-target-summary{margin:6px 0 2px;padding:8px 10px;border-radius:8px;border:.5px solid var(--wcu-line-strong);background:var(--wcu-sunken);font-size:12.5px;line-height:1.5}
      [data-wincu-settings] .wcu-wf-target-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:12px;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-wf-defaults-list{margin:4px 0 0;font-size:11.5px;color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-wf-toggle-params{margin-top:6px}
      [data-wincu-settings] dialog.wcu-palette-dialog{width:min(520px,calc(100vw - 32px));padding:0;overflow:hidden}
      [data-wincu-settings] .wcu-palette-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:12px 14px 8px;border-bottom:.5px solid var(--wcu-line)}
      [data-wincu-settings] .wcu-palette-title{margin:0;font-size:13.5px;font-weight:600;color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-palette-search-wrap{padding:10px 14px 8px}
      [data-wincu-settings] .wcu-palette-search{width:100%;height:34px;min-height:34px;padding:4px 10px;font-size:13px;border:.5px solid var(--wcu-line-strong);border-radius:var(--dsw-radius-sm,8px);background:var(--wcu-control);color:var(--wcu-fg);box-sizing:border-box}
      [data-wincu-settings] .wcu-palette-search:focus-visible{outline:2px solid var(--wcu-accent);outline-offset:1px}
      [data-wincu-settings] .wcu-palette-list{list-style:none;margin:0;padding:4px 8px 8px;max-height:300px;overflow-y:auto;display:flex;flex-direction:column;gap:3px}
      [data-wincu-settings] .wcu-palette-item{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;padding:8px 10px;border:.5px solid transparent;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--wcu-fg);text-align:left;cursor:pointer}
      [data-wincu-settings] .wcu-palette-item:hover,[data-wincu-settings] .wcu-palette-item[aria-selected="true"]{background:color-mix(in srgb,var(--wcu-accent) 12%,var(--wcu-control));border-color:color-mix(in srgb,var(--wcu-accent) 42%,transparent)}
      [data-wincu-settings] .wcu-palette-item-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
      [data-wincu-settings] .wcu-palette-item-title{font-size:13px;font-weight:600;color:var(--wcu-fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      [data-wincu-settings] .wcu-palette-item-desc{font-size:11.5px;color:var(--wcu-subtle);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      [data-wincu-settings] .wcu-palette-empty{margin:0;padding:18px 14px;text-align:center;font-size:12.5px;color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-palette-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 14px;border-top:.5px solid var(--wcu-line);background:var(--wcu-sunken);font-size:11.5px;color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-doctor-wsl2{margin-top:8px;padding:8px 10px;border-radius:var(--dsw-radius-sm,8px);border:.5px solid var(--wcu-line-strong);background:var(--wcu-sunken)}
      [data-wincu-settings] .wcu-doctor-wsl2[data-status=warn]{border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b26a00) 45%,transparent)}
      [data-wincu-settings] .wcu-doctor-wsl2[data-status=error]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d93f3f) 45%,transparent)}
      [data-wincu-settings] .wcu-wsl2-meta{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;font-size:11.5px;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-wsl2-chip{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:999px;border:.5px solid var(--wcu-line-strong);background:var(--wcu-control);color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-wsl2-chip[data-tone=warn]{color:var(--dsw-alias-state-warning-primary,#b26a00);border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b26a00) 45%,transparent)}
      [data-wincu-settings] .wcu-wsl2-chip[data-tone=ok]{color:var(--dsw-alias-state-success-primary,#2f9e5b);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#2f9e5b) 45%,transparent)}
      [data-wincu-settings] .wcu-wsl2-snippet{margin-top:6px;padding:6px 8px;border-radius:6px;border:.5px solid var(--wcu-line);background:var(--wcu-control)}
      [data-wincu-settings] .wcu-wsl2-snippet-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-wsl2-snippet pre{margin:4px 0 0;padding:4px 6px;border-radius:4px;background:var(--wcu-sunken);font:11.5px/1.45 Consolas,'Cascadia Mono',monospace;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-wsl2-note{margin:5px 0 0;font-size:11.5px;line-height:1.5;color:var(--wcu-subtle)}
      [data-wincu-settings] [data-wincu-highlight="true"]{box-shadow:0 0 0 2px var(--wcu-accent);border-radius:var(--dsw-radius-md,10px);transition:box-shadow .25s ease}
      [data-wincu-settings] .wcu-lane-note{display:none}
      [data-wincu-settings] .wcu-doctor-layer[data-status="ok"] .wcu-doctor-detail{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      [data-wincu-settings] .wcu-doctor-layer:not([data-status="ok"]) .wcu-doctor-detail{white-space:normal}
      [data-wincu-settings] .wcu-detail>summary{padding:4px 0 2px;font-size:12.5px;color:var(--wcu-muted)}
      @media(max-width:640px){[data-wincu-settings] .wcu-tool-grid{grid-template-columns:1fr}[data-wincu-settings] .wcu-section{padding:8px 14px 12px}}

      /* Match DSH's general settings. No host CSS module names are needed. */
      body[data-ds-dark-theme] [data-wincu-settings] dialog.wcu-update-dialog{color-scheme:dark}
      [data-wincu-settings] dialog.wcu-update-dialog[data-wincu-update-dialog=restart] .wcu-dialog-actions button{color:var(--wcu-fg);background:var(--wcu-card)}
      [data-wincu-settings] dialog.wcu-update-dialog[data-wincu-update-dialog=restart] .wcu-dialog-actions button:enabled:hover{background:var(--wcu-hover)}
      [data-wincu-settings] dialog.wcu-update-dialog{width:min(420px,calc(100vw - 32px));padding:19px 20px 16px;background:var(--wcu-card);border:1px solid var(--wcu-line)}
      [data-wincu-settings] dialog.wcu-update-dialog .wcu-update-dialog-head{display:flex;align-items:center;gap:8px}
      [data-wincu-settings] dialog.wcu-update-dialog .wcu-update-dialog-badge{flex:none;width:20px;height:20px;border-radius:999px;display:inline-flex;align-items:center;justify-content:center;background:color-mix(in srgb,var(--wcu-ok) 15%,transparent);color:var(--wcu-ok)}
      [data-wincu-settings] dialog.wcu-update-dialog .wcu-update-dialog-badge svg{width:12px;height:12px;display:block;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}
      [data-wincu-settings] dialog.wcu-update-dialog p.wcu-dialog-title{margin:0;font-size:15px;font-weight:600;line-height:1.4;color:var(--wcu-fg)}
      [data-wincu-settings] dialog.wcu-update-dialog p.wcu-dialog-body{margin-top:8px;font-size:13px;line-height:1.6;color:var(--wcu-muted)}
      [data-wincu-settings] dialog.wcu-update-dialog .wcu-update-dialog-footer{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-top:16px;padding-top:12px;border-top:1px solid var(--wcu-soft-line)}
      [data-wincu-settings] dialog.wcu-update-dialog .wcu-dialog-actions{margin-top:0;margin-left:auto;align-items:center}
      [data-wincu-settings] dialog.wcu-update-dialog .wcu-dialog-actions button{height:32px;min-width:80px;padding:0 13px;font-size:13px;line-height:1;font-weight:500;border-radius:var(--dsw-radius-sm,8px);border:1px solid var(--wcu-line-strong)}
      [data-wincu-settings] dialog.wcu-update-dialog p.wcu-update-dialog-error{margin-top:8px;font-size:12px;line-height:1.45;color:var(--wcu-err)}
      [data-wincu-native]{max-width:760px;margin-inline:auto;padding:0;--wcu-card-edge:var(--wcu-card-stroke);--wcu-card-shadow:none;--wcu-soft-line:var(--wcu-line)}
      [data-wincu-native] button.wcu-native{font-family:var(--dsw-font-family,inherit)}
      [data-wincu-native] .wcu-header{display:flex;flex-direction:column;gap:10px;padding-bottom:12px}
      [data-wincu-native] h2{font-size:18px;line-height:28px;font-weight:600;letter-spacing:normal}
      [data-wincu-native] h3,[data-wincu-native] .wcu-region-title,[data-wincu-native] .wcu-lane-head>h4{font-size:14px;line-height:22px;font-weight:600;letter-spacing:normal}
      [data-wincu-native] .wcu-version{padding:0;background:none}
      [data-wincu-native] .wcu-community{margin:0;padding:0;background:none;border:none}
      [data-wincu-native] .wcu-choice{max-width:100%;background:var(--wcu-sunken);white-space:nowrap}
      [data-wincu-native] .wcu-choice>span{overflow:hidden;text-overflow:ellipsis}
      [data-wincu-native] .wcu-choice:hover:enabled{background:var(--wcu-hover)}
      [data-wincu-native] .wcu-lane-head{flex-wrap:wrap}
      [data-wincu-native] .wcu-lane-head .wcu-choice{margin-left:6px}
      [data-wincu-native] .wcu-section{padding:0;margin:17px 0 0;background:none;border:0;box-shadow:none}
      [data-wincu-native] .wcu-section-head{min-height:22px;margin:0 0 7px}
      [data-wincu-native] .wcu-group-card,[data-wincu-native] .wcu-region{padding:14px 16px;border:.5px solid var(--wcu-card-stroke);border-radius:var(--dsw-radius-xl,16px);background:var(--wcu-card);box-shadow:none}
      [data-wincu-native] .wcu-check-bar{padding-block:10px;margin-bottom:10px}
      [data-wincu-native] .wcu-grid{grid-template-columns:repeat(2,minmax(0,1fr));column-gap:38px;row-gap:10px;--wcu-tile-height:34px}
      [data-wincu-native] .wcu-item>.wcu-art{display:flex;width:52px;height:34px;flex:none;align-items:center;justify-content:center}
      [data-wincu-native] .wcu-work-extra{margin-top:10px;padding-top:10px}
      [data-wincu-native] .wcu-choice{height:30px;padding:0 10px;gap:7px;min-width:92px;background:var(--wcu-sunken);border:1px solid var(--wcu-line);border-radius:8px;font:13px var(--dsw-font-family);color:var(--wcu-fg);display:inline-flex;align-items:center;justify-content:space-between}
      [data-wincu-native] .wcu-info{opacity:.78}
      [data-wincu-native] .wcu-region.wcu-other-clients{margin-top:17px}
      [data-wincu-native] .wcu-community p{display:flex;align-items:center;flex-wrap:wrap;gap:3px 6px;line-height:20px;font-size:12px}
      [data-wincu-native] .wcu-community .wcu-sentence{display:inline-flex;align-items:center;line-height:20px}
      [data-wincu-native] .wcu-community a{height:21px;line-height:20px;margin-inline:5px;gap:4px;padding:0 7px;font-size:inherit;font-weight:500;flex:none}
      [data-wincu-native] .wcu-community .wcu-sentence:last-of-type a{margin-right:1px}
      [data-wincu-native] .wcu-community .wcu-fold{font-size:12px;line-height:20px;padding:0 0 0 4px}
      [data-wincu-native] .wcu-item-head{align-items:center}
      [data-wincu-native] .wcu-lane-head>h4{font-size:13.5px;font-weight:600}
      [data-wincu-native] .wcu-lane-head .wcu-tag[data-wincu-recommended]{border:1px solid var(--wcu-line-strong);border-radius:5px;margin:0;padding:0 5px;line-height:16px;color:var(--wcu-muted);background:transparent}
      [data-wincu-native] [data-wincu-personal-browser]:has(.wcu-browser-links)>.wcu-lane-head{margin:0;min-height:30px;gap:7px}
      [data-wincu-native] [data-wincu-personal-browser]:has(.wcu-browser-links)>.wcu-grid{display:flex;align-items:center;min-height:30px;justify-content:flex-end}
      [data-wincu-native] [data-wincu-personal-browser]:has(.wcu-browser-links)>.wcu-grid :is(.wcu-art,[data-wincu-extension-state]){display:none}
      [data-wincu-native] [data-wincu-personal-browser]:has(.wcu-browser-links)>.wcu-grid .wcu-item-head{gap:10px}
      [data-wincu-native] [data-wincu-personal-browser]:has(.wcu-browser-links)>.wcu-grid .wcu-item-title{font-size:13px;color:var(--wcu-muted)}
      [data-wincu-native] .wcu-browser-links .wcu-browser-link{min-height:28px;height:auto;display:flex;align-items:center;gap:5px;border:0;border-radius:0;background:transparent;color:var(--wcu-muted);padding:0 16px;font-size:13px;line-height:normal;white-space:normal}
      [data-wincu-native] .wcu-browser-links .wcu-browser-link+.wcu-browser-link{border-left:1px solid var(--wcu-line-strong)}
      body[data-ds-dark-theme] [data-wincu-native] .wcu-browser-links .wcu-browser-link+.wcu-browser-link{border-left-color:rgba(255,255,255,.18)}
      [data-wincu-native] .wcu-browser-link[data-state=connected]::before{content:none}
      [data-wincu-native] .wcu-browser-link>span{margin-left:auto;font-size:12px;line-height:23px;display:inline-flex;gap:5px;align-items:center;white-space:nowrap}
      [data-wincu-native] .wcu-browser-link[data-state=connected]>span{color:var(--wcu-ok)}
      [data-wincu-native] .wcu-browser-link[data-state=connected]>span::before{content:'';display:block;border-radius:50%;width:6px;height:6px;background:currentColor}
      [data-wincu-native] button.wcu-browser-link>span{border:1px solid var(--wcu-line);color:var(--wcu-fg);border-radius:7px;padding-inline:10px}
      [data-wincu-native][data-narrow] .wcu-grid{column-gap:16px}
      [data-wincu-native][data-narrow] .wcu-choice{min-width:72px;padding-inline:7px;gap:4px}
      [data-wincu-native][data-narrow] .wcu-item>.wcu-art{width:42px}
      [data-wincu-native][data-narrow] .wcu-item-head{gap:4px}
      [data-wincu-native][data-narrow] .wcu-item-head .wcu-item-title{font-size:13px}
      [data-wincu-native][data-narrow] .wcu-action-head .wcu-item-title{font-size:12px}
      [data-wincu-native][data-narrow] .wcu-learned{margin-inline-start:48px}
      [data-wincu-native][data-slim] .wcu-grid{grid-template-columns:1fr}
      [data-wincu-native][data-narrow] .wcu-community p{font-size:11.5px;gap:3px}
      [data-wincu-native][data-narrow] .wcu-community a{margin-inline:3px;padding-inline:5px}
      [data-wincu-native][data-slim] .wcu-community .wcu-sentence{display:inline}
      [data-wincu-native][data-slim] .wcu-community a{vertical-align:middle}
      [data-wincu-native] [data-wincu-personal-browser]:has(.wcu-browser-links){display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center}
      [data-wincu-native] [data-wincu-personal-browser]:has(.wcu-browser-links)>:not(.wcu-lane-head,.wcu-grid){grid-column:1/-1}
      [data-wincu-native] .wcu-browser-links{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,142px),1fr));row-gap:10px;column-gap:0;margin:14px 0}
      [data-wincu-native][data-narrow]:not([data-slim]) .wcu-browser-links:has(>:nth-child(4)){grid-template-columns:repeat(2,minmax(0,1fr))}
      [data-wincu-native][data-narrow]:not([data-slim]) .wcu-browser-links:has(>:nth-child(4)) .wcu-browser-link:nth-child(odd){border-left:0;padding-left:0;padding-right:18px}
      [data-wincu-native][data-narrow]:not([data-slim]) .wcu-browser-links:has(>:nth-child(4)) .wcu-browser-link:nth-child(even){padding-left:18px;padding-right:0}
      [data-wincu-native] button.wcu-browser-link:enabled:hover>span{background:var(--wcu-hover);border-color:var(--wcu-line-strong)}
      [data-wincu-native] .wcu-choice svg{display:none}
      [data-wincu-native] .wcu-choice::after{content:"";width:6px;height:6px;border:solid var(--wcu-muted);border-width:0 1.4px 1.4px 0;transform:rotate(45deg) translateY(-2px);margin:0 3px 0 2px}
      [data-wincu-native] dialog.wcu-update-dialog::backdrop{background:rgba(17,21,31,.33);backdrop-filter:blur(1.6px)}
      body[data-ds-dark-theme] [data-wincu-native] dialog.wcu-update-dialog::backdrop{background:rgba(5,6,10,.54)}
      [data-wincu-native] dialog.wcu-update-dialog .wcu-dialog-actions button:focus-visible{outline:2px solid var(--wcu-accent);outline-offset:2px}
      [data-wincu-native] .wcu-item-title{align-items:center}
      [data-wincu-settings][data-wincu-native] .wcu-vision-tools{margin-inline-start:0}
      [data-wincu-native] .wcu-update-dialog-badge{color:#178458}
      body[data-ds-dark-theme] [data-wincu-native] .wcu-update-dialog-badge{color:#62db9a}
      [data-wincu-native] dialog.wcu-update-dialog p.wcu-dialog-body{letter-spacing:0}
      [data-wincu-native] .wcu-choice:disabled{opacity:.55}
      [data-wincu-native] .wcu-vision-name{padding-top:0}
      [data-wincu-native] .wcu-item-head>input[role=switch]{margin:0}
      [data-wincu-native] .wcu-browser-links .wcu-browser-link img{display:block;width:19px;height:19px}
      [data-wincu-native] .wcu-lane-hint{color:var(--wcu-muted);margin-top:8px}
      [data-wincu-native] .wcu-browser-fallback{margin-top:6px}
      [data-wincu-native] .wcu-other-principle{margin-top:11px;line-height:19px}
      [data-wincu-native] .wcu-other-actions{gap:14px;align-items:center}
      [data-wincu-native] .wcu-other-actions button.wcu-small svg{width:15px;height:15px;display:block;fill:none;stroke:currentColor;stroke-width:1.6}
      [data-wincu-native] .wcu-other-actions a.wcu-other-link{color:var(--wcu-muted);font-size:12px}
      [data-wincu-native] .wcu-other-link:after{content:' ↗';font-family:'Segoe UI Symbol';font-size:13px}
      [data-wincu-native] .wcu-other-clients .wcu-detail{margin-top:10px}
      [data-wincu-native] .wcu-lane-head .wcu-tag{vertical-align:middle}
      [data-wincu-native] [data-wincu-browser-policy] .wcu-section-head{margin-right:15px}
      [data-wincu-native][data-narrow] [data-wincu-browser-policy] .wcu-section-head{margin-right:12px}
      [data-wincu-native] :is(.wcu-title-end,.wcu-title-end>.wcu-update,.wcu-check-bar .wcu-doctor-tools,.wcu-doctor-card .wcu-doctor-tools)>button.wcu-native,[data-wincu-native] .wcu-title-end>button.wcu-small,[data-wincu-native] .wcu-section-head .wcu-end button.wcu-small{border:1px solid var(--wcu-line);background:var(--wcu-card);height:28px;border-radius:8px;padding:0 10px;display:inline-flex;align-items:center;color:var(--wcu-fg);font-size:12px}
      [data-wincu-native] .wcu-title-end button:not(:focus-visible),[data-wincu-native] .wcu-check-bar button:not(:focus-visible),[data-wincu-native] .wcu-doctor-card .wcu-doctor-tools button:not(:focus-visible){box-shadow:none}
      [data-wincu-native] .wcu-browser-links .wcu-browser-link[data-state="connected"]>span{color:#117446}
      body[data-ds-dark-theme] [data-wincu-native] .wcu-browser-links .wcu-browser-link[data-state="connected"]>span{color:#51d398}
      [data-wincu-native] .wcu-section-head .wcu-end button{box-shadow:none}
      [data-wincu-native] .wcu-browser-links .wcu-browser-link:first-child{padding-left:0}
      [data-wincu-native] .wcu-browser-links .wcu-browser-link:last-child{padding-right:0}
      [data-wincu-native] .wcu-other-clients .wcu-other-actions button.wcu-small{color:#265da8;background:#f6f9ff;border:1px solid #abc5e8;box-shadow:none;font-weight:500;height:32px;min-width:0;padding:0 12px}
      body[data-ds-dark-theme] [data-wincu-native] .wcu-other-clients .wcu-other-actions button.wcu-small{color:#accbfa;background:#293442;border-color:#485f7e}
      [data-wincu-native] .wcu-other-clients .wcu-other-actions button.wcu-small:enabled:hover{background:color-mix(in srgb,currentColor 12%,var(--wcu-card))}
      [data-wincu-native] .wcu-other-clients .wcu-other-head{margin-bottom:14px}
      [data-wincu-native] .wcu-other-clients .wcu-client-chips{margin-bottom:10px}
      [data-wincu-native] .wcu-other-desc{margin:0 0 12px}
      [data-wincu-native] :is(h3,.wcu-region-title){font-size:14px;font-weight:600;color:var(--wcu-fg)}
      [data-wincu-native] [data-wincu-personal-browser]:first-child{padding-top:0}
      [data-wincu-native] .wcu-item-title{align-items:center}
      [data-wincu-native] .wcu-choice:disabled{opacity:.55}
      [data-wincu-native] .wcu-other-desc{color:var(--wcu-muted)}
      [data-wincu-native] .wcu-client-chips{gap:7px}
      [data-wincu-native] .wcu-other-actions button.wcu-small{border-radius:8px;font-size:13px;line-height:18px}
      [data-wincu-native] .wcu-browser-links .wcu-browser-link{padding:0 16px;gap:3px 8px;flex-wrap:wrap}
      [data-wincu-native]:not([data-narrow]) .wcu-browser-links:has(>:nth-child(5)){grid-template-columns:repeat(3,minmax(0,1fr))}
      [data-wincu-native]:not([data-narrow]) .wcu-browser-links:has(>:nth-child(5)) .wcu-browser-link:nth-child(4){border-left:0;padding-left:0}
      [data-wincu-native]:not([data-narrow]) .wcu-browser-links:has(>:nth-child(5)) .wcu-browser-link:nth-child(3){padding-right:0}
      [data-wincu-native][data-wide] .wcu-browser-links .wcu-browser-link{padding:0 22px;gap:8px}
      [data-wincu-native]:not([data-narrow]) .wcu-browser-links:where(:has(>:nth-child(4):last-child)) .wcu-browser-link{padding-inline:6px;gap:4px}
      [data-wincu-native][data-wide] .wcu-browser-links .wcu-browser-link:first-child{padding-left:0}
      [data-wincu-native][data-wide] .wcu-browser-links .wcu-browser-link:last-child{padding-right:0}
      [data-wincu-native] button.wcu-browser-link>span{padding-inline:10px}
      [data-wincu-native][data-narrow] .wcu-browser-links .wcu-browser-link{padding-inline:8px;gap:4px}
      [data-wincu-native][data-narrow] .wcu-browser-links .wcu-browser-link>span{padding-inline:7px}
      [data-wincu-native][data-narrow] .wcu-browser-links .wcu-browser-link img{width:16px;height:16px}
      [data-wincu-native][data-narrow] .wcu-item>.wcu-art{height:32px}
      [data-wincu-native][data-narrow] :is(.wcu-group-card,.wcu-region){padding-inline:12px}
      [data-wincu-native][data-narrow] .wcu-vision-name{gap:2px}
      [data-wincu-native][data-narrow] .wcu-community .wcu-sentence{font-size:11.5px}
      [data-wincu-native][data-narrow] .wcu-browser-links .wcu-browser-link:first-child{padding-left:0}
      [data-wincu-native][data-narrow] .wcu-browser-links .wcu-browser-link:last-child{padding-right:0}
      [data-wincu-native][data-slim] .wcu-browser-links{grid-template-columns:1fr}
      [data-wincu-native][data-slim] .wcu-browser-links .wcu-browser-link{padding:0;border:0}
      [data-wincu-settings] .wcu-recommended,[data-wincu-native] [data-wincu-updates] .wcu-item:has(input[id$="-autoUpdate"]:not(:disabled)) .wcu-item-title::after{display:inline-flex;align-items:center;color:var(--wcu-muted);background:transparent;border:1px solid var(--wcu-line-strong);border-radius:5px;padding:0 5px;font-size:11px;line-height:16px;font-weight:400;white-space:nowrap}
      [data-wincu-native] [data-wincu-updates] .wcu-item:has(input[id$="-autoUpdate"]:not(:disabled)) .wcu-item-title::after{content:attr(data-recommended);margin-left:-2px}
    `;










    // Chinese first: a feature's English name appears once, in brackets, where
    // the page first names it. Each hint sits behind an info icon.




    // A hint opens on hover, focus or click, above its icon: a pointer hangs
    // down and to the right of its tip, so even a large pointer leaves the text
    // readable. The pointer can rest on the hint, and a click keeps it open.
    // It shows in the top layer, where no scroller or dialog clips it.
    function Info({id,label,text}){
      const anchor=React.useRef(null),tip=React.useRef(null),timer=React.useRef(0);
      const [open,setOpen]=React.useState(false),[pinned,setPinned]=React.useState(false);
      const show=(next,delay)=>{clearTimeout(timer.current);timer.current=setTimeout(()=>{setOpen(next);if(!next)setPinned(false);},delay);};
      const toggle=()=>{if(pinned)show(false,0);else{clearTimeout(timer.current);setOpen(true);setPinned(true);}};
      React.useEffect(()=>()=>clearTimeout(timer.current),[]);
      React.useLayoutEffect(()=>{
        const icon=anchor.current,el=tip.current;
        if(!open||!icon||!el)return;
        try{el.showPopover();}catch{}
        const r=icon.getBoundingClientRect(),width=el.offsetWidth,height=el.offsetHeight,view=document.documentElement,gap=8,edge=8;
        let side='top',left=r.left+r.width/2-width/2,top=r.top-gap-height;
        if(top<edge){if(r.left-gap-width>=edge){side='left';left=r.left-gap-width;top=r.top+r.height/2-height/2;}else{side='bottom';top=r.bottom+gap;}}
        left=Math.max(edge,Math.min(left,view.clientWidth-edge-width));top=Math.max(edge,Math.min(top,view.clientHeight-edge-height));
        Object.assign(el.style,{left:left+'px',top:top+'px'});el.dataset.side=side;el.style.setProperty('--wcu-caret',Math.round(r.left+r.width/2-left)+'px');
        const close=()=>{clearTimeout(timer.current);setOpen(false);setPinned(false);};
        const key=event=>{if(event.key==='Escape'){event.stopPropagation();close();}};
        const press=event=>{if(!icon.contains(event.target))close();};
        window.addEventListener('scroll',close,true);window.addEventListener('resize',close);window.addEventListener('keydown',key,true);window.addEventListener('pointerdown',press,true);
        return ()=>{window.removeEventListener('scroll',close,true);window.removeEventListener('resize',close);window.removeEventListener('keydown',key,true);window.removeEventListener('pointerdown',press,true);try{el.hidePopover();}catch{}};
      },[open]);
      return h('span',{className:'wcu-info',ref:anchor,tabIndex:0,role:'button','aria-label':label,'aria-describedby':id,'data-open':open||undefined,
        onPointerEnter:()=>show(true,120),onPointerLeave:()=>{if(!pinned)show(false,250);},onFocus:()=>show(true,0),onBlur:()=>{if(!pinned)show(false,0);},
        onClick:event=>{event.preventDefault();if(!tip.current?.contains(event.target))toggle();},onKeyDown:event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();toggle();}}},
        h('svg',{viewBox:'0 0 16 16','aria-hidden':true,focusable:false},h('circle',{cx:8,cy:8,r:6.4}),h('path',{d:'M8 7.3v3.9M8 4.9v.2'})),
        h('span',{className:'wcu-tip',id,role:'tooltip',ref:tip,popover:'manual','data-open':open||undefined},text));
    }
    // Where the DSH browser keeps its profiles (kept-edge, kept-chrome), in the
    // form File Explorer's address bar accepts.
    // Hyper-V Administrators by its SID, so the line works in every Windows language.
    const HYPERV_GROUP_COMMAND='Add-LocalGroupMember -SID S-1-5-32-578 -Member (whoami)';
    const WINRM_GUEST_COMMAND='Enable-PSRemoting -Force -SkipNetworkProfileCheck';
    // A connection result names the setup step that fixes it: [message, step].
    const HYPERV_ISSUES={WCU_HYPERV_UNAVAILABLE:['hypervErrUnavailable',1],WCU_HYPERV_PERMISSION:['hypervErrPermission',2],WCU_HYPERV_VM_UNAVAILABLE:['hypervErrVmState',3],WCU_HYPERV_NODE_REQUIRED:['hypervMissingNode',3],
      WCU_HYPERV_DESKTOP_REQUIRED:['hypervMissingDesktop',4],WCU_HYPERV_DESKTOP_LOCKED:['hypervDesktopLocked',4],WCU_HYPERV_VM_UNKNOWN:['hypervErrVmUnknown',5],WCU_HYPERV_VM_REQUIRED:['hypervVmRequired',5],WCU_HYPERV_SIGNIN_FAILED:['hypervErrSignIn',6]};
    const WINRM_ISSUES={WCU_REMOTE_UNREACHABLE:['winrmErrUnreachable',1],WCU_REMOTE_UNAVAILABLE:['winrmErrUnreachable',1],WCU_HYPERV_NODE_REQUIRED:['hypervMissingNodeRemote',2],WCU_HYPERV_DESKTOP_REQUIRED:['hypervMissingDesktopRemote',2],WCU_HYPERV_DESKTOP_LOCKED:['winrmDesktopLocked',2],WCU_HYPERV_READINESS_FAILED:['winrmErrReadiness',2],
      WCU_REMOTE_HOST_REQUIRED:['winrmHostRequired',3],WCU_REMOTE_TRUST:['winrmErrTrust',4],WCU_REMOTE_CLIENT:['winrmErrClient',4],
      WCU_REMOTE_SIGNIN_FAILED:['winrmErrSignIn',5],WCU_REMOTE_ACCESS_DENIED:['winrmErrAccessDenied',5]};
    const VBOX_ISSUES={WCU_VBOX_SERVICE_BUSY:['vboxServiceBusy'],WCU_VBOX_VM_REQUIRED:['vboxChoose'],WCU_VBOX_ADDITIONS:['vboxAdditions'],WCU_VBOX_NOT_RUNNING:['vboxNotRunning'],WCU_VBOX_SIGNIN:['vboxSignIn'],WCU_HYPERV_DESKTOP_REQUIRED:['vboxDesktop'],WCU_HYPERV_DESKTOP_LOCKED:['vboxDesktopLocked'],WCU_HYPERV_NODE_REQUIRED:['vboxNode'],WCU_VBOX_VERSION:['vboxMissing'],WCU_VBOX_UNAVAILABLE:['vboxMissing']};
    const WSB_ISSUES={WCU_WSB_HOME_EDITION:['wsbErrHomeEdition',1],WCU_WSB_UNAVAILABLE:['wsbErrUnavailable',1],WCU_WSB_PLATFORM:['wsbErrUnavailable',1],WCU_WSB_NODE_REQUIRED:['wsbErrNodeRequired',2],WCU_WSB_ALREADY_RUNNING:['wsbErrAlreadyRunning',3]};
    const VM_CAPABILITIES={
      virtualbox:['vmCapIsolated','vmCapNeedsSignIn','vmCapGuestNode'],
      hyperv:['vmCapIsolated','vmCapNeedsSignIn','vmCapGuestNode'],
      wsb:['vmCapIsolated','vmCapNoCredentials','vmCapEphemeral','vmCapSingleInstance','vmCapHostNode'],
      winrm:['vmCapIsolated','vmCapNeedsSignIn','vmCapGuestNode','vmCapNetwork']
    };
    const capabilityKeysFor=(backend,caps)=>{
      if(!caps)return VM_CAPABILITIES[backend]||[];
      const keys=[];
      if(caps.isolatedDesktop)keys.push('vmCapIsolated');
      if(caps.needsSignedInDesktop)keys.push('vmCapNeedsSignIn');
      else if(backend==='wsb')keys.push('vmCapNoCredentials');
      if(caps.ephemeral)keys.push('vmCapEphemeral');
      if(backend==='wsb')keys.push('vmCapSingleInstance');
      if(caps.requiresHostNode)keys.push('vmCapHostNode');
      else if(caps.guestNodeMajor)keys.push('vmCapGuestNode');
      if(caps.network)keys.push('vmCapNetwork');
      return keys.length?keys:(VM_CAPABILITIES[backend]||[]);
    };
    function isValidRemoteHost(text){
      const s=String(text||'').trim();
      if(!s||s.startsWith('-')||/[\u0000-\u001f\s]/.test(s))return false;
      let h,p;const b=s.match(/^\[([0-9A-Fa-f:]+)\](?::(\d+))?$/);
      if(b){h=b[1];p=b[2];try{const u=new URL('http://['+h+']');if(!u.hostname.startsWith('[')||!u.hostname.endsWith(']'))return false;}catch{return false;}}
      else{const m=s.match(/^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(?::(\d+))?$/);if(!m)return false;h=m[1];p=m[2];}
      if(p!==undefined){const n=Number(p);if(!Number.isInteger(n)||n<1||n>65535)return false;}
      return true;
    }
    // Work modes: [value, label, one-line hint]. Saved choices from before 0.6.3
    // (the current or the background desktop) read as Low disruption.
    const DESKTOP_OPTIONS=[['quiet','modeQuiet','modeQuietHint'],['fast','modeFast','modeFastHint'],['hyperv','modeVm','modeVmHint']];
    const LEGACY_DESKTOP_TARGETS={current:'quiet',background:'quiet'};
    // Copies a folder path to paste into File Explorer. Without clipboard
    // access the path is left selected.
    function CopyButton({text,t}){
      const [done,setDone]=React.useState(false);
      React.useEffect(()=>{if(!done)return;const timer=setTimeout(()=>setDone(false),1500);return ()=>clearTimeout(timer);},[done]);
      const copy=async event=>{
        const code=event.currentTarget.previousElementSibling;
        let ok=true;
        try{await navigator.clipboard.writeText(text);}
        catch{const range=document.createRange(),selection=getSelection();range.selectNodeContents(code);selection.removeAllRanges();selection.addRange(range);ok=document.execCommand('copy');}
        setDone(ok);
      };
      return h('button',{type:'button',className:'wcu-small',onClick:copy},t(done?'copied':'copy'));
    }
    // A link that copies a sentence to send to DSH (the test-case example);
    // hovering shows the sentence. Without clipboard access it copies through
    // a hidden text box.
    function CopyLink({text,label,t,resetKey,...props}){
      const [done,setDone]=React.useState(false);
      const copyGenRef=React.useRef(0);
      React.useEffect(()=>{copyGenRef.current++;setDone(false);},[text,resetKey]);
      React.useEffect(()=>{if(!done)return;const timer=setTimeout(()=>setDone(false),1500);return ()=>clearTimeout(timer);},[done]);
      const copy=async()=>{
        const gen=copyGenRef.current;
        let ok=true;
        try{await navigator.clipboard.writeText(text);}
        catch{const area=document.createElement('textarea');area.value=text;area.setAttribute('readonly','');area.style.position='fixed';area.style.opacity='0';document.body.appendChild(area);area.select();ok=document.execCommand('copy');area.remove();}
        if(copyGenRef.current===gen)setDone(ok);
      };
      return h('button',{type:'button',title:text,onClick:copy,...props},t(done?'copied':label));
    }
    // A long setup can be handed to DSH: one sentence to send in a new chat,
    // shown above the manual steps with a copy button.
    function AskDsh({t,prompt,kind,showTitle=true}){
      return h('div',{className:'wcu-ask','data-wincu-ask-dsh':kind},
        showTitle&&h('strong',null,t('askDshTitle')),
        h('div',{className:'wcu-address'},h('p',null,t('askDshIntro')),h('code',null,prompt),h(CopyButton,{text:prompt,t})));
    }
    // Check environment for local icon recognition (mcp/vision-check.mjs).
    const VISION_CHECK_ROUTE='/dsh-computer-use-win/api/vision-check';
    // Check beside a custom browser path (mcp/browser-check.mjs), and the page
    // on finding the browser and fixing its startup (#109).
    const BROWSER_CHECK_ROUTE='/dsh-computer-use-win/api/browser-check';
    const BROWSER_SETUP_URL='https://github.com/Yu-tao-Li/dsh-computer-use-win/blob/main/docs/browser-setup.md';
    // #112: the browser extension's state and its per-user setup
    // (mcp/browser-extension-install.mjs). Browsers have no link or command
    // line that opens their extensions page, so the guide shows the address.
    const BROWSER_EXTENSION_ROUTE='/dsh-computer-use-win/api/browser-extension';
    const BROWSER_SIGNIN_ROUTE='/dsh-computer-use-win/api/browser-signin';
    // Local 32 px application icons for browser identification. Never fetch remote favicons.
    const browserIcons={
      edge:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAjHSURBVFhHpdZ5UJNnHgfw4IFIbhS27T87O51xdeUmBpRUrdiyRc5wCZYCBe16TVVcBEREMSLIaQEVo+12qu6uq3aL4FFJn1wkEI4ASQgE8UTU2k3dTuOq3Xx33gRcDODa7nfmnfyV9/t5fs/zJi+N9orxJw8T/aQjxFc6bPaR3oCP7Bq8ZSb4KIzwUergp9LCT9Vl4bWpB3ltanFwV/OvHe/xi8Ij34t5xGzxlz6Er3QYvtLboABeskF4yQbgLe+Dt0IHn5Zu+Kk6wGtVI6hdCoH2qnVZz8XBFboGgeM9Xyl88ljAJz+aeeQRAqTfwV/6AL7SO/CR3oS39Dq8pBSgD54yA7wUPfBWdsNX1Q5/tQaLOyjAFSzvacBK/TmEDZzsihoSv/pEAsnjYj6xWG3l5B/wJw/gJ70HX+ld++qlg/C0ldsBnvIeeCm64KvSIKBVBX67DIs7m22A0L7TeM94EtFDRy3Jw8WJjl0TEkieiPnkRywiP4AC8IjZtno/6V3bBGyrlw1gIVVsu/RYKKMA3fBWdsBP3Qa+hprA5VHAKUQN1lMAJA8XW9cMi6ZGBJGnxYHkCfjEAgrBI98jgDyEv/S+DeAts++9p8xoWz1VvFDWi9/JurFQTgE64dOiAa9VBkHXJazoPYdQwxeIGjyKhJvlWDMsQurILmvGg+yJ5yKIPBMEkifWQPIvG2AR+ScWkUfws+39XfhJh+FtO3z9WCjTPS92vLwUHfBpaUVQ+9dYqm1AiO4MwgeOIvZ6BZJvFyH9fh7WfptlceynBZKn5kDyFHzyeBTwA/wlZiz46hYWNAxhQcM1zL8wAC+ZyTZ+x+Kxy1PRCV+VGks6LmGp9u8I6aUA9YgdKkXSLRHSR7Kw9sFmbDJnip+XB5FnYqp8bPXzTt+A+54rYGedByenEdy8S3DLa4Jb3gXM2XEerxU34c2/dUwotwOoR5GA3yZBcGcjVupOIsxYj4TrRUi6mY+04a3IvLcBGx+mWMcDLEHkKTy//A6cvCtg7rgCVj4Be7cSnCIVuKJWuInUmCNqwdwiGebukWBuwUW8VtSEeY1ahy3QwLdFgSDNBSzt/CtCuj/Dqr5qRPaXYvWNXKTe2YyMu+vwh/sp2PwwTkwLIj8lBpFnmHdyGK5Zl8HYKQezsA2sfVqwD/SCU6oHt0wPtzI95pTr4V7eA/eDnXA/oIJ7kQTu+Q1486x9Gp7yTngrlPBtUWKRqgnBHeewQnsc4X2VEJoKkTi0A8nXt+DD4XX46F4KNjxIGKEFNz/WLjjzLWZvl8A1Xw36ni4wRXqwSoxgl/aDUz4AboUJblUmzKkyYW61CXOrjPCo1MPjYDs8RDK472rEb5vU8JYr4KuQwF95EUGtZ/BW++dY0XUY4XoRYow7kWDaig9uZCL9dhoyh5Pw0V0haAENj/7NLGiDS74Grnt6QBf1gVHcD2aJCayDJrDLBsGpGAS38hrcqq5hTvU1zK3uxxuH+gZ/dchY4lHRle2xX6l+veQqPAkFuAp/ZSMWq7/AW5rjeLujFhH6IgiNeUgwbcOaoXVIu5mGjFvxdsD8Pz/ArJ0dcNndg9lFBriK+kHf3w/6gYEXEeV2BCe/Bb/Z+mX18wM0Gg+RPG3e+WYEKM6CrzyNoJY/YammHiHtpQjvyUGkLgdxxk14/1oaUm+ssQHW3okBzb1yAM753ZhVaIBLkRGz9xltCNdRBKNkAMxSO4KdTUAPK1U7lo9l/meXnwbIToGvPIUlqmNYqi7DCk0pwrQ7ENm7HULDRiQZk5EyGI/060Jk3owEjVtmwswCPZx3GzBrjxEue+2I2Y6IHCXoYSVgRB3KdiweC+8vl3sDZJ8jUF6LYGU5lrWW4t22HQjVbEeEdj1iejMQr0/B+6Y4fGCKQOaNUCttRr4OMwr0mLm7D86FfZi1p8+GcBmP2GcAPbICjKhqMIVHshyLxxJAxMU82XEEymsQrDyIZS17EaLajlDNRkR0pkHYm4pEQwKSjEKk9P8eaaaQQdr0nTrM2GXAjALDRAS1JRRiYxPoERVgCA+DGXesxLF4LLxvqkcWSWuxRH4AS+T78bYyCyvVWQhtW49VbamI6kqBUBuPJEMEkvTvIcUYIqBN26nH9Hz9pIhZowjX2DowomuocjATTgw6FlPxl3wiCJBUIpCUIogUQSAvwHLFNoQoNyBUlWoHtAsh7IxEnDYMyYZQYvvitDy9eSqEMzWJvA64RpSDITwCZvxxCmBlxp+Y8HIR0Fx6PkBSDr5kL5aQAgjINiyXb0KIIgPvtqQirHU1IjUxEHZFUAB7ORWnXD2ZlqfHGGK64ySy1aBHVoERW0+Vg5nwKZjxJ0ZeaB8Nv7mwK1BSaF0syYaAZGG5fD1CFB/iHUUywlQxCG+NMUdpIre88CWnXF2iU64eExC7KIQBLusbQY86NDr+T8cA1DTOv3CjcRFINm8RkI/Fy0gGCZGtIe/IV4tDFbET3wHG4pSrs1AIp/GIfDvCebsK9OhPJgOAFXds0vPw85OjK3bK1cF2OSBmZmtAj6oGY3IAWLH1Fpbw6ItjfUm4q8oTuWFlE84QhTDTHBB2iAH0mBowYo+OPwPjAWAJj4IlPGJhxxw+z46um/DOx4moSuSEV4o54RVm7qpycMPKJplcjk5Ay9FZJ0PMyvwKjJg6MOPFdsTkALBjDoMdXQd2dC3YUTXgRB4CJ7IanIgqcMIrwQmvAHdVuZUbVjbFecjRFdNydHBETN/RCXrsYTDi6u2P4v8HKHasfTE5OvEERJ4ezuuvgBFTaz+McRTiFwH++x740tgnYaUg4xEu6WftW0H9JsSJwYqrf1WAlRNe+T9W7hj7mTA7ImyTiK6l/pTAiqWK7eUs4eGpAGZORNUUe/4qsU/DYn9M7Yjp2Z2YnX4OzOgasGLqwIqus33ai2vBjq6hABZO5KGfueqXJYf6xdQRp1y9eexXc0ZeD5z/2ArXjV+D/vE34GaRn17f3vzojcwzU/5lO+Y/gA44W+vTBHEAAAAASUVORK5CYII=',
      firefox:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAlESURBVFhHrZR7VJRlHsffs2f/iBWVkvKyXkbNKNJEgQFmRhiYOzAMF7krEt7A5JJYbTfX22ZruWhraaVhXtKUIhWttFJcPZieAi1QlPtNEBFQyRvMZ88zg4hRbu3unPN53nmfd848n+f7+z2vJP0fP1wJyaDd3EpbsBNtwdJvoc/E/0A2V0Kg3QytwVm0Bku/hT4T/xUtgRlcDrIv3mbG9r0lMJSWQPHsvvSZ+N1c0MtoMsAlE7QFi92LxaHZ1EqTQTyT7kefid9NTUA2dVpoNMDlQPvuhcxFIzTqC6nXOVGvk36NPhM2tg1OJGfEIXJGSD0cUTpxRCmudzmjkHF+ClSqoVZjX7TZBM1GbKk06KBOW0idVvo1+kzw1sOJbHSma+uQ9q6tQyQB25UZXfuU1V37lFJvKPJM5EdvOKuEcl/7ghf0Yuf2a73OLlatyabeIqPB4kaDRerNPTcsHxbKykdgrTNk25BYqcrmPRU3tiiP3diilHpDwcQsTk6GQk9sIiKJmgD7oqIsdRr7fZWG62e0mZ21lmrqzW7Um6U79HzhhdFOLBrRyt+GwpsPwzsPwZoxhax0h7fksE5VyDqVlCuvcNrtXZWx16cm98Ts3a1FmVsoWf4Wrfvi6TrlC2W+UO4HFWqo8oeqAKjUQpmO9pKgL6kNqqTO5ESdSRLYBhuZj2bzogwWD4cVQ+AfzrD+IdjkDDuGwsePcmLW24tzvSpb83xq+UJRzwFlA18qG9ivqGO3VxWHEvfTccwMZxRwVgXnhEwAlGvhvJ6uUmO7tdoENcYsaoySwDYw90knUl1g4Vh4eRQs+TO8PhiyBt0jcWuHK19FHGaPXxOf+17koKqJr5SNNpF9ilpy5eXsNeXT/mUI/OADxVPgjD+UauGcHs4YsZYZoUrfSrXWiWrRhNVaiaQJGSS7Qtpj8NwYeGUkLL0j4QzruiW2D+XWdldOLVzLZ9rL7A1oYb/6El8IGUM57ceSaM1PoD5nDnyvgO9VUKSG0xr4UQ/FJig1Yq3Qir5IpEojSWJg+qRcZk6AlCdgwTh4YwRsGg4fjYQcmZ3NQ+EDZ/hoCHwygo5tSk4+u5VP9G02mc8CmvlUVUdl9sv2Pjg3BU6o4LgfnNDAd3ooMsE5kYIOynXZlIv3QLlOItqjlelu2CQyXGDrI7BzGOSOgn1j4aALHHaF/CfhkCt8/Th878HNIgNbgjvYHniVHfpWtqsb2RnwA1ePhECJAn5UQL4f5GvgqAEKTFBiwFpqgFJDIaXiTVhqkAjzghgPSHCDWRNg0RjYOsy2U/aOhi/G2Rc9Mh6+dbMdu7r989iZdpb3wm/xgeU6mwKvsEnTxAeKCvJT10GRp51/KeFzLRwwwDeBUKzBWqyHEiFjkqSGP2W6EayAcCHhbpcQScx/ApaPhR0yWwqXd6n49IUNvB5fxbLYa6yIv8mbcZ2sie5kbcQN1pmvsF7XxHpFGZs1B+2igmPukKODXCPsDYYSFVZRjsIggU1AjWEKPRLRHtjKkTQB5rrCRhktmz14WX+YzKAzLIys4bn4i7yY0MaihKssj+vgjakdZAW3sUbbwBqfUrImnLCXK388HHKDTQbYGgT7dXBaQddRA9ZjwQJJ2uWU8sgtbxM9EqIcQmLaJHj6KVg9hrz0FFKUh0g2niQ5ooSUuApSE+pYkNDIX+Ka+WtEM68FNrLSv4qV8h/4u+tR+Pwx2Dce9kyGfwZifT8Y8hVwwoeuvGCsB0IEkuQgM//hmks0+PuD3heClBDqDZGeEDcZMlw5+moEiV55zNB8Q0LIcWZEniIp7gxz486TFlXBc5YKXtGfZ6myhOVuJ9lsWA87HodtE2GLnK7XLFg/9oOv5XBIQecOC9dzQouv54RKkhiqnOcWoNKC2h90vhCoAosPRMjtaawdRbp+I7GqPcToDhJjPkJc+HFmhH/HbEsRqaYiFvp9x0ue3/Kqaz6Fz8yAd56CtR5Y31RjXe8LuR6Q50XXp2o6s0O5sSVs740tYZIkhrOOaSs6Hp8KSi34BYDWD4zdJRFpxHpQtUrOTPVHxCp2E6PeT4zuALHGb5ihO8wcv3xS5YfInHCQ96a8DcuegqUesEQBq70g2x22ecJOL26/a6Tz7XAurA5PubA6XJLEsPPB5PEXHkoGuRF8dOCrgQC1vSQijRAFRHlS9YqKNMMGYn1yiVV8RqxyN/GKPSR55pHslscG3zf4KdkHUj0h0wuWu8OqybYkeFeOdYOCm8vCuL0ykg+Tw4Z9mBwmSWJwkJn/WOaYVnB55DSsnibw1t9NQ9NLxKygI0VOfkgiq7SvsyxgNcv8V/O+ZimllgibJPGeMMcDMifBS+6wxBNWyGGVN7cWGbn5fBQXX4jaJXrPQWa2NaGNAwPnWWr7z6d9XDRdHkF301BpQN1LxKSyl0b0iDgx4uiKXpna3S+x7jDdHWZ7wHy5PYmXfOh83p+Op6O4OS+OXTGRE3fFREoC2yBwkJkfONU/dWPNgBTaxkXT6R6C1SMQvAx3RUQiojSiR8SxFTLi1JgVEOIDFm97zwixKG+Y7gOzFHTOUnPVEsVPkdOojI7PEonf2XhPAoIXH04cVeGYVlw9YC4tY2K5PSmMTnczVs9AkAuR7tJM6ZbxV4PGz35yRDpCyqiyiwlCVNwOCaDVO4arfjNoMSQWOMjMTr3XvEdA1CVp8DSXiv6pxdUDkqkbksBP4yO7RUJspbH1yJ1UFCIZrb1phZA4xuJ9IghQc21SMJdGT6fVZSaX3GYXp42PHpc2PlrqzT03gh4Jx/TimgHzqHCaScPweK66RnLLLZzbky22VHpkRK8IIdG4IiGFjo6JwTSPjKXReRbNg+bROGR+8dzRcS53Gu9+CfQkMXPwNJfT/VM31vVPRaRR4ZREpfN06ofH0jQ6iitPTOWKazhXXcO49mQol8ZO5cLwGGqcn6b2wTk0DHyGpgHpnHZKFTUf+kuL30/AJuEgMz+4yyk5uswxvaDOMQ2RSNXAuVQOnE3FwJm2dCoGzrLdC8ma/s8gftfQbwFnHZ/dtcQ5Sfnzmv+cPhO/wAMOMvPgxc5JyuP9U5eUOWYU1PfLoN4xnTrHdNtV3Nf2W9Be3m9BwXHH9CWLB80UCw/q3e2/Rp+J+yD+bICQcZCZR/0CI7qfid/8x4Xv8G9w9v8BGWNyKgAAAABJRU5ErkJggg==',
      chrome:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAc7SURBVFhHnZZ7bJPXGcb9TwesBQKFlhVInBs4cRx/cZI2kOBbaBKgEMp/07oRaZom7fLXpk6l3P6ZNG0aDoEQCBAHkq6jqLu10tQtsZ17WLuhoRFStM2UJM6lYKfQrpDv+H2m95zPjhNCSznST8/zntjvc94Tf7JNpkdcYbeWNuV11E15S/1T3tLLH1eWxKYqSzHpLcGUl31JcMpb7J+sLN7Lr53//sde4zWaeaKytJ5DjDCa8BRj0lOCSU8xMVw/gLvYP+7WzPP7PfJSE5f4OFQGuVVYMtBdTBNuB4272TtowlCux90OhcuBcafj0PzeX7r45BOe4rARZDR2SD8nwCDCQQzXziKKuIrUHntFeLzsEW9j0lNkH3c7wvND1ERFxKhAFWSEIOLUkjrmLMLYFk3BXtVffgienMMTEyg1MILGnKppZIsRlBq2RcNoggo7xirsNCpR9Ui5PTxeZln4EPw/j7iKwioopXkyTDWWB2Ct0EjWHGAEqiDpaUTWSkfKCxlSag8v+JSMOjVfMkRBqRMZ0xhBynNDWXNzNSFulhdKjFDc3DwfG93cZPPNCdfe3G1u+qFrNoRDywuTgXIaI2TqR9/F3bfaoUfGkFj02YegqXcgLu+EuFTMEGucddABySUHMXH++6ADGEj5PBS/uce/xV+L4coiNZVxXVI325SvLsfdC+3J0EiMEBqeQWhYx/Xx+Oxhxn8D8YEL+mARhEQjMaghfkkjMaCpekDW6hY0/+40xxsvgzn0M2/yqjiY9aNNNoxUbcb968My4O9hHd/3f4rSw9MoPWRweBq7fHcQvDZj3MgwxPsVEIN2DlQ6wJ61EGKwkMRAYQyXtTST9sbuOq19N4rad4M1tKtEhjI3N9mI9c5v22TjU8F7KDk0PcvBFG/QHLynDhFpU2EDNoOCFGWsNNObX2fS2mr9Wlst7G27SGuvpVd+UYUbZQX4qMxKzOjL1bIhT1d8MCZxGDrL9Jz9D8K6fE/86l4S/Vbo/fkQCxAfyPeb7G21Qfv5WtjP7zKoxTt7SnCjzIrwC1bcfff3stmOI5+g6EBsloMpmvBG/b2Wu8bn4Tzp/XkQc7CQ6Lcg3m+heF/eZVPhuV2xwnM7kcDWuhNbj23Dv5w2hJ/Pp/vXr2E4IqAdiC1A9CHEMBaLA/dGIfo3UJI+CRi9bwPi/blRk83/EmytEpLeqH/+g3KES/OIJwkMzcC+P7owB2Lz6igK90cRMD6Qoi8Xem8OBNOXC9FnqKyzyVTQsgMF/pdQ4N9BUluVvtC0DVcqrLJJ59B92PZHH4CDUjV1v3PIOEBvNkRfFoneLBJ92dB7syBS4APErC3bSbED1pbtMJR+/KqT9MgoxqJxFLx++ytxLSJAn16F6M2E3pMJ0Wsm0WuWtfIZXEdN+We3/yP/zDYotiP/7Hbpraxnt1FP6IKcpO7MHVhfvw3rvttKv4CqX02rp2DyIlRQOuk96RCSDIie9cRe71kfNFnO1PjzTm/DLDXyAJbTNcT+O+++Kpv97b8zyN93G3n7bht6S/rZena/Y+i+uv73N0HvXg+9ex1EzzpiNTwEa/dav8nSXFNnaa5JBjKybq4mS3M1K85dUY/i8c7PYHntFiz7bimdz75bON7xP/na6ZEW0rvXQvSsJdHzHOndzyGBSGjX2r0ms9+dlneqOrbxVDVSsbA2VxFT0rqHrn38b9n4r1fvw/vLGDa+dmsO3z79CS79R33wRqMfItqTD73rGwZrILrXUEJF97PSI5imvpY3nqyu33iyChsMpD9VRYl6w8kqKvHvodYrv5MBvIbGhDwMMxqd/TLi17T8aRNE1xroXc8mEayhZ6SKrtUkQqv9yW9DS1ONeUPTi2ByDU34FCinaSu521/B29few5BxI7xG7kzA/8+38a0//BSuM07oodWKLkNDq6QXXatI+tAqnn7uL6Pcxsr63BNbkSCnkfVFcGjOCQmUVhL/LanzuPjHXNJDT6tQqStJKIUIrSTWeNfKB38pm33utOwTleHsRtU4+3glco5XSuU9qbzXOLdO5Zutz5MIrSA9uAJ6aAWkBldAGF6E0kgE08Lzs5PL7HObsxu94UTDrGNeZB/zIuu4lyTsjXqh/Rt/eQYiuJz04DLSg8shQstJsAaXkUH4gaufv/gQWQ2esGza4EHmMQ8x7BNksh7zSpW+wYuftBVCDyyFHlymNLAUIvgUMexnAkvDCC7+4vDE4kNkHvWEM496YG5wU+ZRt1TpGzwwH1U+QUXTZtx472nogac4FHrgyTmIwJPhzx81PHWZfe7D5no3Ho4L5qMuOvNWFvTOJRCBr0v0wGLiWg8s4X1f8nl/nMW3ke5z+TN8LmTUuyj9iJPYp/ucsi5vLIPeudhgEfSORdADi2J6x5L6z//8GFM/bPFTsv7XW+rSjzhbM3yuYPoRZyz9iBMXLq6DCDwRjXd87XK8Y7F/pvOJuq8y8f8BmWZYCb9aOw0AAAAASUVORK5CYII=',
      brave:'data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><defs><linearGradient id="bg" x1="16" y1="2" x2="16" y2="30" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#ff6b1a"/><stop offset="52%" stop-color="#fb542b"/><stop offset="100%" stop-color="#d9261c"/></linearGradient></defs><path d="M16 2.8 20.8 4 24.2 2.4 26.5 5.4 29 9.4 27 19.2c-1.1 4.8-5.2 8.7-11 11-5.8-2.3-9.9-6.2-11-11L3 9.4 5.5 5.4 7.8 2.4 11.2 4Z" fill="url(#bg)"/><path d="M16 2.8 20.8 4 24.2 2.4 26.5 5.4 29 9.4 27 19.2c-1.1 4.8-5.2 8.7-11 11Z" fill="#a81414" fill-opacity=".18"/><path d="M16 8.2 19.4 7l4 2 1.1 4-2.7 4.6.8 3-3 3.6L16 26.2l-3.6-2-3-3.6.8-3L7.5 13l1.1-4 4-2Z" fill="#fff"/><path d="M16 8.2 19.4 7l4 2 1.1 4-2.7 4.6.8 3-3 3.6L16 26.2Z" fill="#dbe2ec" fill-opacity=".32"/><path d="M10 12.2 14.5 13.6l-.6 1.6-3.1-1ZM22 12.2 17.5 13.6l.6 1.6 3.1-1ZM13.2 17.6h5.6L16 20.8Z" fill="#e6351c"/><path d="M16 20.5v2.3m-2.7-.5 2.7 1.5 2.7-1.5" fill="none" stroke="#e6351c" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>'),
      chromium:'data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><defs><clipPath id="c"><circle cx="16" cy="16" r="14"/></clipPath></defs><g clip-path="url(#c)"><circle cx="16" cy="16" r="14" fill="#95b9f6"/><path d="M16 9.2H31V0H2v7.3l8.11 12.1Z" fill="#356fd4"/><path d="M10.11 19.4 3.11 7.28 0 12v20h15.2l6.69-12.6Z" fill="#6495ea"/></g><circle cx="16" cy="16" r="6.8" fill="#fff"/><circle cx="16" cy="16" r="5.1" fill="#4681e6"/></svg>'),
    };
    const EXTENSION_BROWSERS={edge:'Edge',chrome:'Chrome',firefox:'Firefox',brave:'Brave',chromium:'Chromium'};
    const FIREFOX_AMO_URLS={'zh-CN':'https://addons.mozilla.org/zh-CN/firefox/addon/computer-use-win/',en:'https://addons.mozilla.org/en-US/firefox/addon/computer-use-win/'};
    const localizeStoreUrlFor=(url,storeHl)=>{
      if(!url||!storeHl)return url;
      try{
        const u=new URL(url);
        if(u.protocol==='https:'&&u.hostname==='addons.mozilla.org'){
          const amoLocale=storeHl==='zh-CN'?'zh-CN':'en-US';
          u.searchParams.delete('hl');
          if(/^\/[a-z]{2}(?:-[A-Za-z]{2,4})?\/firefox\//.test(u.pathname))u.pathname=u.pathname.replace(/^\/[a-z]{2}(?:-[A-Za-z]{2,4})?\//,'/'+amoLocale+'/');
          else if(u.pathname.startsWith('/firefox/'))u.pathname='/'+amoLocale+u.pathname;
          return u.toString();
        }
        u.searchParams.set('hl',storeHl);
        return u.toString();
      }catch{return url;}
    };
    const normalizeExtensionBrowserId=value=>{
      if(typeof value!=='string')return '';
      const norm=value.trim().toLowerCase();
      return Object.hasOwn(EXTENSION_BROWSERS,norm)?norm:'';
    };
    const browserIdFromExecutablePath=filePath=>{
      if(typeof filePath!=='string')return '';
      const base=filePath.trim().replace(/^"+|"+$/g,'').split(/[\\/]/).pop()?.toLowerCase()||'';
      if(base==='firefox.exe')return 'firefox';
      if(base==='msedge.exe')return 'edge';
      if(base==='brave.exe')return 'brave';
      if(base==='chrome.exe'||base==='vivaldi.exe')return 'chrome';
      if(base==='chromium.exe')return 'chromium';
      return '';
    };
    const browserIdFromFacts=facts=>{
      if(!facts||typeof facts!=='object')return '';
      for(const candidate of [facts.preferredBrowser,facts.targetBrowser,facts.browserApp,facts.browser,facts.customBrowserApp]){
        const id=normalizeExtensionBrowserId(candidate);
        if(id)return id;
      }
      const fromPath=browserIdFromExecutablePath(facts.customBrowserPath);
      if(fromPath)return fromPath;
      if(Array.isArray(facts.connectedBrowsers)&&facts.connectedBrowsers.length>0){
        const ids=[...new Set(facts.connectedBrowsers.map(item=>normalizeExtensionBrowserId(item?.app??item?.browser??item?.id)).filter(Boolean))];
        if(ids.length===1)return ids[0];
      }
      return '';
    };
    const uniqueBrowserMention=text=>{
      if(typeof text!=='string'||!text.trim())return '';
      const matches=[];
      for(const id of Object.keys(EXTENSION_BROWSERS)){
        if(new RegExp(`\\b${id}\\b`,'i').test(text))matches.push(id);
      }
      return matches.length===1?matches[0]:'';
    };
    const resolveDoctorTargetBrowser=({layer,report,preferredBrowser,browserApp,savedSettings}={})=>{
      const directPref=normalizeExtensionBrowserId(preferredBrowser);
      if(directPref)return directPref;
      for(const candidate of [layer?.fix?.browser,layer?.fix?.browserApp,layer?.browser,layer?.browserApp]){
        const id=normalizeExtensionBrowserId(candidate);
        if(id)return id;
      }
      const fromLayerFacts=browserIdFromFacts(layer?.facts);
      if(fromLayerFacts)return fromLayerFacts;
      const directApp=normalizeExtensionBrowserId(browserApp);
      if(directApp)return directApp;
      for(const candidate of [report?.preferredBrowser,report?.browserApp,report?.settings?.browserApp]){
        const id=normalizeExtensionBrowserId(candidate);
        if(id)return id;
      }
      const fromReportFacts=browserIdFromFacts(report?.facts);
      if(fromReportFacts)return fromReportFacts;
      if(Array.isArray(report?.layers)){
        for(const item of report.layers){
          if(item===layer)continue;
          const id=browserIdFromFacts(item?.facts);
          if(id)return id;
        }
      }
      const savedApp=normalizeExtensionBrowserId(savedSettings?.browserApp);
      if(savedApp)return savedApp;
      if(savedSettings?.browserApp==='custom'){
        const fromSavedPath=browserIdFromExecutablePath(savedSettings.browserPath);
        if(fromSavedPath)return fromSavedPath;
      }
      return uniqueBrowserMention(layer?.summary)||uniqueBrowserMention(layer?.detail)||'';
    };
    // Decoupled foreground vs background poll controller (R3-06):
    // - Foreground requests and background polls have separate monotonic sequence counters.
    // - Polls never overlap and pause whenever any foreground GET/POST is active.
    // - Any foreground failure/timeout always clears in-flight loading state and marks failed
    //   so the user can always actively retry.
    function createExtensionSyncController({
      request,
      getCurrentKey,
      onApply,
      onForegroundStart,
      onForegroundError,
      onForegroundStale,
      foregroundSeqRef={current:0},
      pollSeqRef={current:0},
      foregroundInFlightRef={current:0},
      postInFlightRef={current:0},
      pollInFlightRef={current:false}
    }){
      const invokeRequest=m=>{try{return Promise.resolve(request(m));}catch(err){return Promise.reject(err);}};
      const run=(method='GET',{poll=false,key=getCurrentKey()}={})=>{
        if(poll){
          if(foregroundInFlightRef.current>0||postInFlightRef.current>0||pollInFlightRef.current||getCurrentKey()!==key){
            return Promise.resolve(null);
          }
          const myPollSeq=++pollSeqRef.current;
          const fgSnapshot=foregroundSeqRef.current;
          pollInFlightRef.current=true;
          return invokeRequest(method)
            .then(({status,data}={})=>{
              if(pollSeqRef.current!==myPollSeq||foregroundSeqRef.current!==fgSnapshot||foregroundInFlightRef.current>0||postInFlightRef.current>0||getCurrentKey()!==key){
                return null;
              }
              if(status===200&&data?.ok){
                onApply(data,key,{poll:true});
                return data;
              }
              return null;
            })
            .catch(()=>null)
            .finally(()=>{
              if(pollSeqRef.current===myPollSeq)pollInFlightRef.current=false;
            });
        }
        const myFgSeq=++foregroundSeqRef.current;
        foregroundInFlightRef.current++;
        if(method==='POST')postInFlightRef.current++;
        onForegroundStart(key);
        let settled=false;
        return invokeRequest(method)
          .then(({status,data}={})=>{
            if(foregroundSeqRef.current!==myFgSeq){
              settled=true;
              return null;
            }
            if(getCurrentKey()!==key){
              settled=true;
              onForegroundStale?.(key);
              return null;
            }
            if(status===200&&data?.ok){
              settled=true;
              onApply(data,key,{poll:false});
              return data;
            }
            settled=true;
            onForegroundError(key);
            return null;
          })
          .catch(()=>{
            if(foregroundSeqRef.current===myFgSeq){
              settled=true;
              if(getCurrentKey()!==key)onForegroundStale?.(key);
              else onForegroundError(key);
            }
            return null;
          })
          .finally(()=>{
            foregroundInFlightRef.current=Math.max(0,foregroundInFlightRef.current-1);
            if(method==='POST')postInFlightRef.current=Math.max(0,postInFlightRef.current-1);
            if(!settled&&foregroundSeqRef.current===myFgSeq){
              if(getCurrentKey()!==key)onForegroundStale?.(key);
              else onForegroundError(key);
            }
          });
      };
      return {
        run,
        getState:()=>({
          foregroundSeq:foregroundSeqRef.current,
          pollSeq:pollSeqRef.current,
          foregroundInFlight:foregroundInFlightRef.current,
          postInFlight:postInFlightRef.current,
          pollInFlight:pollInFlightRef.current
        })
      };
    }
    const SIGNIN_PSL_DATA=__WCU_BUILD_pslData__;
    let signinPslSets=null;
    function isSignInPublicSuffix(host){
      const labels=host.split('.');
      if(labels.length===1)return true;
      if(labels[labels.length-1]==='localhost')return false;
      if(!signinPslSets){
        const exact=new Set(),wildcards=new Set(),exceptions=new Set();
        let prev='';
        const entries=SIGNIN_PSL_DATA?SIGNIN_PSL_DATA.split('|'):[];
        for(let idx=0;idx<entries.length;idx++){
          const item=entries[idx];
          if(!item)continue;
          const shared=parseInt(item[0],36);
          const full=prev.slice(0,shared)+item.slice(1);
          prev=full;
          const tail=full.charCodeAt(full.length-1);
          if(tail===33)exceptions.add(full.slice(0,-1).split('.').reverse().join('.'));
          else if(tail===42)wildcards.add(full.slice(0,-1).split('.').reverse().join('.'));
          else exact.add(full.split('.').reverse().join('.'));
        }
        signinPslSets={exact,wildcards,exceptions};
      }
      const {exact,wildcards,exceptions}=signinPslSets;
      let suffix=labels[labels.length-1];
      let matchedException=false;
      for(let i=0;i<labels.length;i++){
        const candidate=labels.slice(i).join('.');
        if(exceptions.has(candidate)){suffix=labels.slice(i+1).join('.');matchedException=true;break;}
      }
      if(!matchedException){
        for(let i=0;i<labels.length;i++){
          const candidate=labels.slice(i).join('.');
          if(exact.has(candidate)){suffix=candidate;break;}
          if(i+1<labels.length&&wildcards.has(labels.slice(i+1).join('.'))){suffix=candidate;break;}
        }
      }
      return host===suffix;
    }
    const SIGNIN_LABEL_RE=/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
    const SIGNIN_IPV4_RE=/^\d+(?:\.\d+){1,3}$/;
    const SIGNIN_NUM_IP_RE=/^(?:0x[0-9a-f]+|0[0-7]+|\d+)(?:\.(?:0x[0-9a-f]+|0[0-7]+|\d+))*$/i;
    function normalizeSignInSiteClient(raw){
      const trimmed=String(raw??'').trim();
      if(!trimmed)return {ok:false,reason:'empty',value:''};
      if(trimmed.length>2048||/[\r\n\x00-\x1f\s]/.test(trimmed))return {ok:false,reason:'invalid',value:trimmed};
      let candidate=trimmed,scheme=null;
      if(/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)){
        scheme=/^([a-z][a-z0-9+.-]*):\/\//i.exec(candidate)[1].toLowerCase();
        if(scheme!=='https'&&scheme!=='http')return {ok:false,reason:'scheme',value:trimmed};
      }else{
        if(candidate.includes('@'))return {ok:false,reason:'invalid',value:trimmed};
        if(/^[a-z][a-z0-9+.-]*:/i.test(candidate))return {ok:false,reason:'scheme',value:trimmed};
        if(candidate.startsWith('*.')){
          candidate=candidate.slice(2);
          if(!candidate||candidate.includes('*'))return {ok:false,reason:'invalid',value:trimmed};
        }else if(candidate.includes('*'))return {ok:false,reason:'invalid',value:trimmed};
        candidate='https://'+candidate;
      }
      let parsed;
      try{parsed=new URL(candidate);}catch{return {ok:false,reason:'invalid',value:trimmed};}
      if(parsed.username||parsed.password)return {ok:false,reason:'invalid',value:trimmed};
      const host=parsed.hostname.toLowerCase().replace(/\.$/,'');
      if(!host||host.length>253)return {ok:false,reason:'invalid',value:trimmed};
      const isLocalTest=host.endsWith('.localhost')&&host.split('.').length>=2&&host.split('.').every(l=>SIGNIN_LABEL_RE.test(l));
      if(scheme==='http'&&!isLocalTest)return {ok:false,reason:'scheme',value:trimmed};
      if(parsed.port&&!isLocalTest)return {ok:false,reason:'port',value:trimmed};
      if(host.includes(':')||host.startsWith('[')||SIGNIN_IPV4_RE.test(host)||SIGNIN_NUM_IP_RE.test(host))return {ok:false,reason:'ip',value:trimmed};
      const labels=host.split('.');
      if(labels.length<2||labels.some(l=>!SIGNIN_LABEL_RE.test(l)))return {ok:false,reason:'invalid',value:trimmed};
      const tld=labels[labels.length-1];
      if(!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(tld))return {ok:false,reason:'invalid',value:trimmed};
      if(isSignInPublicSuffix(host))return {ok:false,reason:'publicSuffix',value:host};
      return {ok:true,site:host};
    }
    function parseSignInSitesClient(text){
      const parts=String(text??'').split(/[\s,;，；、]+/).map(p=>p.trim()).filter(Boolean);
      const sites=[],invalid=[],seen=new Set();
      for(const part of parts){
        const r=normalizeSignInSiteClient(part);
        if(r.ok){if(!seen.has(r.site)){seen.add(r.site);sites.push(r.site);}}
        else invalid.push(r);
      }
      return {sites,invalid};
    }
    function BuildFolders({t,disabled,local,onRules}){
      const [rules,setRules]=React.useState(null);
      const [recursive,setRecursive]=React.useState(false);
      const [busy,setBusy]=React.useState('');
      const [error,setError]=React.useState(false);
      const mounted=React.useRef(true);
      React.useEffect(()=>{mounted.current=true;return ()=>{mounted.current=false;};},[]);
      // Reset also covers grants from a previous visit. Keep paths out of the
      // initial view, and let an explicit list or revoke supersede this probe.
      React.useEffect(()=>{
        if(!local){onRules(false);return;}
        if(rules!==null){onRules(rules.length>0);return;}
        let current=true;
        requestJson('/dsh-computer-use-win/api/build-trust',{
          timeoutMs:5000,headers:{'x-wcu-request':'1','x-wcu-build':'status'}
        }).then(({ok,data})=>{
          if(current&&ok&&typeof data?.active==='boolean')onRules(data.active);
        }).catch(()=>{});
        return ()=>{current=false;};
      },[local,rules,onRules]);
      const list=rules??[];
      const run=async op=>{
        if(busy)return;
        const pick=op==='pick'||op==='tree';
        setBusy(pick?'pick':op?'revoke':'load');setError(false);
        try{
          const {ok,data}=await requestJson('/dsh-computer-use-win/api/build-trust',{
            method:op?'POST':'GET',timeoutMs:pick?125000:5000,
            headers:{'x-wcu-request':'1',...(op?{'x-wcu-build':op}:{})}
          });
          if(!mounted.current)return;
          if(ok&&Array.isArray(data?.rules))setRules(data.rules);
          else setError(data?.error==='BUSY'?'buildBusy':data?.error==='ELEVATED'?'buildElevated':pick?'buildFailed':'buildRefreshFailed');
        }catch{setError('buildRefreshFailed');}
        finally{setBusy('');}
      };
      return h('details',{className:'wcu-detail','data-wincu-build-folders':true,onToggle:e=>{if(e.currentTarget.open)void run();}},
        h('summary',null,t('buildFolders')),
        h('div',{className:'wcu-notice'},
          h('p',null,t(local?'buildFoldersHint':'buildLocalOnly')),
          local&&h('p',null,t('buildRisk')),
          ...list.map(rule=>h('div',{className:'wcu-address',key:rule.id},
            h('span',{style:{overflowWrap:'anywhere',minWidth:0,flex:'1 1 12em'}},
              h('bdi',{dir:'ltr',style:{color:'var(--wcu-fg)'}},rule.root),' ',
              h('span',{style:{whiteSpace:'nowrap'}},'(',t(rule.recursive?'buildRecursive':'buildOnly'),')')),
            h('button',{type:'button',className:'wcu-small',disabled:!!busy,'aria-label':t('buildRevoke')+' '+rule.root,onClick:()=>run(rule.id)},t('buildRevoke')))),
          h('div',{className:'wcu-address'},
            h('label',{style:{display:'inline-flex',alignItems:'center',gap:4}},h('input',{type:'checkbox',disabled:!!busy||disabled,checked:recursive,onChange:e=>setRecursive(e.target.checked)}),t('buildRecursive')),
            h('button',{type:'button',className:'wcu-small',disabled:!!busy||disabled||list.length>=8,onClick:()=>run(recursive?'tree':'pick')},t('buildChoose'))),
          h('span',{role:'status'},error?t(error):busy==='pick'?t('buildWaiting'):list.length>=8?t('buildLimit'):'')));
    }
    // Copyable PowerShell steps. When Hugging Face cannot be reached, the last
    // part prepares the models through a mirror into the folder the plugin
    // uses by itself; the worker checks each file's SHA-256 before loading it.
    // Opening the guide asks the plugin where its worker script is.
    function VisionSetup({t}){
      const [worker,setWorker]=React.useState(null);
      const command=text=>h('div',{className:'wcu-address'},h('code',{style:{whiteSpace:'pre-wrap'}},text),h(CopyButton,{text,t}));
      const opened=event=>{
        if(!event.currentTarget.open||worker!==null)return;
        setWorker('');
        requestJson(VISION_CHECK_ROUTE,{headers:{'x-wcu-request':'1'},timeoutMs:10000}).then(({ok,data})=>{if(ok&&typeof data?.worker==='string')setWorker(data.worker);}).catch(()=>{});
      };
      const script=worker||t('visionWorkerPlaceholder');
      return h('details',{className:'wcu-detail','data-wincu-vision-guide':true,onToggle:opened},
        h('summary',null,t('visionSetup')),
        h('div',{className:'wcu-notice'},h(AskDsh,{t,kind:'vision',prompt:fill(t('askDshVision'),{worker:script})}),h('strong',null,t('visionManual')),h('ol',null,
          h('li',null,t('visionEnvironment'),' ',h('a',{href:'https://www.python.org/downloads/windows/',target:'_blank',rel:'noopener noreferrer'},t('visionGetPython')),command('python --version')),
          h('li',null,t('visionCreateEnv'),command('python -m venv "$env:LOCALAPPDATA\\dsh-vision"\n$visionPython = "$env:LOCALAPPDATA\\dsh-vision\\Scripts\\python.exe"'),t('visionExistingEnv'),command('$visionPython = python -c "import sys; print(sys.executable)"')),
          h('li',null,t('visionInstall'),command('& $visionPython -m pip install torch==2.7.0 torchvision==0.22.0 --index-url https://download.pytorch.org/whl/cpu'),command('& $visionPython -m pip install "transformers==4.46.3" "huggingface-hub>=0.26,<1" pillow numpy timm einops safetensors')),
          h('li',null,t('visionPath'),command('& $visionPython -c "import sys; print(sys.executable)"')),
          h('li',null,t('visionTry'),command(t('visionTryPrompt')),t('visionStatus'))),
          h('strong',null,t('visionMirrorTitle')),
          h('p',{'data-wincu-vision-mirror':true},t('visionMirror')),
          command('$env:HF_ENDPOINT = "https://hf-mirror.com"\n& $visionPython "'+script+'" --prepare "$env:LOCALAPPDATA\\dsh-vision\\models"'),
          h('a',{href:'https://github.com/Yu-tao-Li/dsh-computer-use-win/blob/main/docs/wiki/mcp-tools.md#local-visual-controls',target:'_blank',rel:'noopener noreferrer'},t('visionOffline'))));
    }
    // Multi-client setup card (single npm package, strictly opt-in): quick chips for
    // top clients (Antigravity first), full 22-client selector, one-click DSH prompt copy,
    // and default-collapsed manual commands/details; zero network or disk probing.
    // Local 32px brand marks from @lobehub/icons-static-png (MIT), see THIRD_PARTY.md.
    const clientLogos={
      antigravity:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAHBklEQVR4nLRXW4xdVRn+/7XWvp49Z85MM9NLlEy12gbQ4IV7xFaaRjCijZkRExKb2AfffLKh1uCRhzag4gMxXohJQQ3JDCWGBC8PMLGJqRCqUk15QLHB1KECncs5Z5+91+3n3+dMoaUz0zMJrGTlnLP3Wv/l+7//cgSsczWbIFZ7R7D6u9WWWs/hSjlvf+zYZzYPeXvXUJu2JotUhgvi33IRnsEfnzjLRiD2bBls4aAHLyh/4vef/Vpg/Q+T3DXSFi3F89hJFkCnS7CABf5k4pE//6ZCggX7QeQOBNkF5Uef3T1VCvUrYwNVFvFZ3Y3fdEXY8kWYU6FqQSF/9Nrdt32jUk4DOocDnqFH/rRnKzn5F1kCBG3spG3ytUUy2QL5bMlDrUWY5i6INAxR6e4Yf+r43wYJxxU5QMtSulRreg8NNPhaQCicBe+JBAqPUjgI0EopFCrwsRTifr76RRhgrY0A8XsE+sHs3ms9RiesVh3IpVMF2qiNNmuRq7c8DbctNlpWZF2jaoXFRNsNaMs7x5969viV+LA2At/vw6/F0H7jgqw0QZtIsdMKI0BhkMgJR15aoIC3LYmMZpVGhErt57vH4QohuCIHmrOTmYHRU6WJx7WOctcNHXQDFxbSJjm6LHfU6BoayTU2uoWodwtZL8owNrkN/OINE0/+cW4t+asjUBUcZn7Hje9kUCdym8xrHUtrI0IfeeGUKBiLUniwjIBTJVpVgIu65Klb1iDamLh4D0t6dBpATgG49RmwvLouu6ukGuZlCtqkYG2C3sVC+cB3mX+cFN6h846/WZWj9QWYsAOGElva9h2VAVNrcGDNEOyb3RdD5yMvFjadKHSWa516V9a8t4kTOnLKok+08KkxVNclNHiP6A4Omy7vTpiZVjswnRt3P3bkzdV0rFyIlut9OX/NJ3JT39rSw92OGcauGcGuHYHCjIjCNWTuR2ULhlUbR9WiGJPngzH5RrhRnI/Gqm0WovHNi/Hmm/oimyvqWjkEV08zMlOQ++xzDoeCQqfO6kwam4E3qQAbErgQOSEroZysnA3Sccko+UfK1SFhXtQcJ6WIbGcXn3kaVlkrGzA11SNMaeq7jK05bYbQ2oysSZFcgugqIirilOwVql6AhSWgiDyWnJaRd3zOiaSMZXrL9OS0nJqZWh8Jb/3l41tKnX2Mvc6dzdiAGpMvAXIxkA9IOImChCCOVlVodGWGdEL4kARorpCx9zIpUxtuP70t2s4iTzNYfBQvqQuXx6XZjxXh6C2lHRqzZkgbk6E3zH7OArIRGxCPgKiNeAgzRiGzIhnRIh7VEMpcxLIjanJJpHJRZn4paNQXow23VTInJ2fEwAh4V7udPfaVUv5EsglDHkkueRmQfJrb3TTj/zKL8GTdh1DKvez3VwB9yXHicqgkkZUklZNW72aRP5uZmbwsHVdMw4nmbDwy3ngObbwVfGpZuSAKJfkw4Nh/8+8Hw6Mr3bv5MH1ZCf9ogC4IyesYLMVkMSKzpLX55OPNLW+8+45YCf50fPR6y8q9S7s9733AMYkysLi/p5xJBZMkocnhrnb1nfeJ7+BvLfmvWlCBJikLCESOge2IaLMN0519HSRWNwC+14dFJ18gn0jvYw8ucIDpMFn/8xcPJb9mAQoqRs+ggyb63q6+936TOnEw+INx7rALVGaYcyVWJTv0WkX99ty8tDldFoItzRfSxvDYLLN5oqr56MI6onx9sRtfd6YJi8tXVu9w7OHVTIBG5E8GAnZw3NqS6wTvBWPMzc8cys6tjMAyNMPDm3Yx5FdxzLmrKFYkU7Jw35kmLrD1CAMMnKebqAn8tx2iMnzFcn+2JDaCCL90sa53IdDP0R0PzR0VTuwSEGt0ajNPJM+fuje5vX8WBxo0+9xAf9MR+yQXhL3M4DkpKOCicWrpFfn5k79gm5brgbhY+UcfmLsBvPw4QjjPJa16rr2lA8uHBx61L8RZgz3AuTvPJVBZBy3mxHZ1lbuzL6+PwjshYGYLDO8GUjkR5qy+zsPUQ//8bu2F/mEc3IBlBX89GP+LG3XF7LoHLNmQJXb1659q/i+94JB42/sbd+7h8e8DDPn/+VXMz2f/kacPQq+LDQj9pUb4KhTPHwofZhSeYC11HmLPs7Ixpcbv6RvZFD0OfPjIf7eFKtrHT4YEBB8UJK0z8lsvHapV49RAxFtrXdekRhi4x1jbJhb0Cu/CWf/Tk/eFz+G2w3NjMiT2XowKEFt44FQ8fj98+t7RV1dqHutffRnXN9ubRBjfz92zxiX8DJfyBZ7jjuE1D5691Qs1xg83oMei7aPfvXqwMf/eKL/UiO0P0FBdm3v438Q4Z9o5L8rXcceR/0wIGTQIws5LB8ZfvvgCvKfrHZmfbpbXohAbCtU9N/Cf0/drvQUAAP//WAYx9QAAAAZJREFUAwADnbahQlJ1YwAAAABJRU5ErkJggg==',
      openclaw:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAHBElEQVR4nJRXXYgcVRY+99at7p7JdIf5IQkxs7tJyLKrk924mrhs2Nk24CZqBFFj8EV9UBAUX1QQX2xBQRAfBEXUJyWICQiCgoo6RjH4M6IRNWpi/B3HZCb2pKd7urt+7r1+p6q6p6btGdsLRVfdunW+c77znXNvS1phWCIZXfv2OfQHB3/T+n6ldYL+iNHF9csZNYlRSz0OsRwQG7F7995Lrvsf0vodmp9/SBw+3KQexrfFYu4vhcJdpNRO8v13xUsv3dey2blWLeNVtDDQ+lXX2glynP2Uz79s9+y5ZapS0TnX3eFZu1kTDXHI1piyK8TJn2q1yYvWrZNw+gm4/zl53gOBMUHaZhes3sbC7t3P92Uye07Nz8t+KXNszVpLmqIbCo2hBWOaGwcHzVy9/srIxMTVvdhd1gEWD16an4vFYlbKR8HG360QUgPMMyZkUL5vO4JLCaHYoBeGFowcq2t92/kffni4ZasbTlcxHSJy+INTxeJN/Y7zOu7PCwDQgGFPayutdQDKaxzRusfVxLtaEFg4g9V0XkbKN96/4IKb2Bbb7ImBduTj49evzmafnvd9hEsGQ+VcZQNjqR4E0XcMY5gFTgGujBBWKodqni8wH2KR7JNSzgfBDRd9/PEzJTyXOpgQHeCRUmeKxW0Zx/nAN0ZCRBRFKKX9aPo0jUhJo2uGaSGEfbyANcH5R5ro+4UGnTlTtmPrRsiXUoAJ7cQgpqH1jp1Hjx7trAbZjQEI6ym8cAFuEZmTdRx7/7GvxRUbN4i9F24Vn8z8IrKO5KiFTsA/rVRp/2yZrtt/uXjYC0ROGwsWHLbBtmD6yW5NSaaAWUD21Pj4NauVurAaIuEwgHzbqjXi+ZnTRNv/Qb/s2GonZss2B1AAsIOUgzNvlStUzgDnqv/TixoV4ftCMkfIfU3rcEDK7W+PjV3DGG+myr/dKvEijByR8vaQmY2VLbiI+3F/4+ZNpO5/jP50x4O058/rCWKLcwhCa0FIl6wdpg0zZVL/3U/XVWuU68tSCEfYBucZvwZpvJ2/uTjBKsV6i1W/b9euDTNar4fFtxCZCpPSwr3ghDGHJxpNAjs0hIgXtF5SghlYOhNqmoMzG7MuNQDOAhUJS6wTKUQ4pNT/tgwOTr84MTF1LfwS1V27xqVSj9XDcAurG8LLIK8WeY/CM4nSTaxyYlGiD0TRtyrAJFXAguParIcgMNEZa0RBwOfk8+QibZgNuKSaYfh1tdm8VflCHMgZM1rzfetrLfDCLsCRgUyGCtlsG4SvOldEkrs0uIlTGDnhG9sG5/fs8NqBAbFm1Sqa9zyLXpJpoFegeYx5RAcUAEfPaq19lBXuCU5EnYwdiOhvdbsExKRqn+dMApS+0g7yaAIQouT+Qdys2D66pMH8qMTklAFonbtcHH1kuN912602HW3aIdMBbJL59DOLtNxsUsXz4vQBAz3B6jjQKVn3/cdBh4MHBwxIZmGkv1+IJP+2g2obc7vIRMuZNHBrLTPAaUBqp6pVAfpRGVqCZUcZwz3icef86en3+oeHzwELoxBXZbRQGFgF+nXcAZekoJszNu1M2qnUHGiwSWqZ1VPQoHfW95/7+cSJe9qt+NCmTat3rFmzWbruJC/WSfnxbyeASehvMaFb9x0aSViwyXc8SdDa9j5jTl7yzTeVpP8s7gF8f3znzk/6hNiKOjcw7HSKTnemJaWTNHCHbjRKWDaN+fSyL7/8Zxqz1QXb7RGnm6ewl/NG0kbqVXSpqBc/jTcsi7OCgO0nkw6oWgH/Zjv+7NxzB1Sh8AU+WI+6ZxsOxd1MLCm/LmlJsxKFDfsA1QyOBjetzp792+7TpxfSeEt2J94Xxo4dq0G1d+IwIW28J1gdi3EJEyuKDo8MnrBnmH4ThncyeKkDc8kD79vsxNbJyYNl3z8wqJQL8CCWWFtRK/cDSmBjx4O8lG4lDA9ccfLkwVKXA8lv9md2gheunp29uRIERwpKZQw7YW2rM1qRONQJHElosWoYPFPV+kje92/uBp7gdR08b19DaY4MDb2Avbw4FwTR0QxgKhJWfKUPpiICJ974jCw4jsSZ4nA1CK68Ni65yGYn0LJ/ubhMNs/NNf81Pf3s8Nq1eWyl/8bJx4GYIk2AOhw4uNFGhkWYsIODSmQTh9dHfvjqq+tvmJurLwe+EgNLmOCbI9u2bUd53o3oruRdDzmZBV7AZ0JE7gJ9JPbcvoB2++Clx49PdtroNuTK+EnrR93iQDlZaTRKUDdHyQV6SNRqWxrl8l/hyMG+eM4ueF6JwUuLx64V/ycq6m1EwlRKDTPFWRBfsTZ/8XffRf8VXy4U8jnHURrzOA0Pl+LATC+Ge3XAlnC90Wz+WBfiiTA+kL7d9o7oNbRuD3s8H/Z+LFH7jPK741cAAAD//xgtby4AAAAGSURBVAMAC+4D7q6AjXkAAAAASUVORK5CYII=',
      cursor:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAADtklEQVR4nLSXSWgVQRCGa+Yl0bggogGJC4G4gLiBG4LeVPAgehMFjSAoKogrHhRJFEQhGk8qKJKAuNwi8aB4VxQEQQRFPInmEPcN1Pfe+JddlanpN28yD03Dx7zpV11VXdVd3RNS/haAgnlvA2+Eraa/ILK5WqEGuTKIwBJwGRwEY4X1YBl4CV6bMVEexVktFCXMZNAJLoAZ4pC2SPq2gWbwBHz2dNTkQGgUN4C94CpYIf1lbyzLl8iFfhHYImMfg6L0pzriO6B51tmtA9fBZjBKlIVVlKnT7MgYsFrG94PnIl8x4cBToIbngxNgrbwXKV5cUcpY8vojcaRO+vrAMXKpSdjylUwEh8EumfFPqgzfUCvcyunCHQF+gPPgFHhPRkg95m11Bkyg4W3fwW7Qw7Z1NuPAJ/AQXAKjQSO5MP6vxrZ+k9vGG8F4tqk54hB9BTPBbNABvtDwtKPkIl6nXnFrAq/IFRVu38jt+S5xpJ7inBLlKDCm2TS3gmfk1lYLGAg9QRbiMPE2agePwAbp+yUOlGqkaJ68AAui66/t0DNOEppIBswCN8BdcrnTVZ23hKsNHreSXMmOjA0Kq4RKHdEZc1G5T24bNVO8OEPK19jhs5SyldMU6J8RxTWgJM+d5IrJPnIlukzZTWe/A8yluCyr7qoz0GjYGZAoaJLZ8PpYY+TTdLAhrisd4khojWc54Dvip4UXEZfrm+R2TpThQDu5CqsOJJzNm0PrSCCOlMSROiNj5dngHHLh1xRWOJrXAauYKLkTIu9p5ThV9fJfqq1aHVDlQZXfqpNnzyfpKopP0kTu/8WBoZqefp3GaNUT1N580kJZq2HN8x5y54rNfeDZSBQi/bNsftfqiBqaBI4Y435dKVNKHeBa3yjvRc+pvI6o/Elyx7udtTqhV7qRYnPQw49gO3hL8cln7wJZjmg/y/OFtI3i2ZP5LxDd/WLrA/fZvdkNFpA7gnl/22+BwDNWrXVRnAp96g2adZ4jV8C6VZ/1kn8PgP3kTr4+GZiVlsGLBblbznKKw6zPguhaSu4MGSATHX972MOHG1+rj4N58m73NMtx6lpkdi/AFJFpEPmn5G7DvfJuozo4a9v0Oq179xZYTO4z7J2ZbYniasg3pgNgmvQ3iOwhGdvrTSyRxjyfZjyjB+AauZvSQjOOw3kPXCFXfNgQX2o3gTuUrAOp62coByIjx996t0XxVDBdnOO8t0o/f0FdJBeVAuXYxrk/o6lyffB2O00u5Ly4eoyziTxntT8AAAD//1MY63IAAAAGSURBVAMALUYSXIoEgPMAAAAASUVORK5CYII=',
      cursorDark:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAD2UlEQVR4nLRXS2gUQRCtmU2iBkMQDYiKBAQFUeNBzcWjf/BzE0/xoqKiED8oiDExIBE/EYRc9GBuelNyMXcR9BQQDx68+TnET/AHMbs7vjdTvdPTO5mdzZqGR/fMdFe9ruqqrvElZwuCwAMK1nMP8FFx1Hpf4Ny8cnNNpFDP80o63oZuANjjTBsHrmHeK3fNnAlAiA8hZR2vRNcHHNN1ZWt9APjaPwAGse6DKyM3AS5ih4UYBi0YnwEuA8tUCQUWdGzklJQEx1+Am8B9yJhWl3hpRDxHMZ99y9wH0V0HNumUoir2LOW2rECJNOm7N0Af5D1VeVxb5saqCDjm7kI3COzPUOxaL8ggMqZEJlxdrgVo4kvAKaAVmNY5foZiySBS1ucFwB9gBBiC8q9mMp3sqa978HwHWCrz234Dp6FzNNQdUg6CdnRTAEOIp7hVUTOM6mjUNQMwjI8AS0BiyviIJvoJrAXWAwP4+EPmoWGzVyVyS5NhxZcd6N4DbTrvF3AbGCYRfG+W2Kci1RGQ1TyJD+Ya4K1EZ6sTsid9ZyIn0UyLgX7gNZQfxsQZ4K8SKDFM60BR17AfkiiaKCvU7TvKRU3DMResAx6DxDhTMENHD2xBcjYTcuh34PGQxOYPbAKuqQyRcMfALuAlhIwAK6xE5eckQcJ3JSWU0wTY+d3kAJNmTwITENjLFJ2V40USCecEsFEiq3qWbJltB8YaphmTU0CH7obnY68q8lKUe1EXMK/w9ixLnNAyLZBGxHULDxHT9RMoaLNzu71W3/dLdIkZAgmyuXzoEPGUSEmJhPFsW0GzKw/eBonMb1xYRTQvAZtIqENit4RCHSuYeXRVs8T1gjRKwAj33LGxgBV2B/C4U+KbNOH7RgjUajx4TO23LKWz3qCGQCCxf+pJs5WmCcpXV5yV6F6xfe85OhKJyHwsW+O6iJgyDm05+iuSLNHEIlGWlDzA/L9In4sOqbxETNjdANoluWtDoqg6FqpO8TVkvmN8HPgk0ak1RWZlgzI7ERMFJcjagmGPrrXvi5LKpOzP1IX536jb+IwCHqHbDAxLFN9hAensoJY1hqXa56aCpsx7QJfqCs9NJQr0AE0C5ySqWsZ0YZZbKoUF1rPK2S6xmU1fUFndkN1LHfYlNtey3CQWuq5Td/cOWKVzWnR+zbI8kQf4QX1pitVneL0VuCDRz4Yp4UpKoqCl23lgtb5v0bkXuZbKVZ6vBUrCjY38mlEQf7/2AS8kOvmc+1Aa/TVLIWL/nHZLdL3uBljfs5bkmXkO9P/Xn1OHhHs+GG78/6PJebhGjWJx/JzV/gEAAP//xvlP/gAAAAZJREFUAwCdSwNBr3ES8wAAAABJRU5ErkJggg==',
      workbuddy:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAI9UlEQVR4nKRXa2wcVxU+985jd73r9aO2E9ux64Q0oTRNfpCCDQkNr1SAkAggBEUVDQ8hgVKVV0VpQVGBRkVVQK2oCqpC1YgmPFTEn6hFtAI1JU4oSSpoFbckKPUjJrEdezf7mpl7D9+5s2v4EaQ0nfV4d2fu3O88vu+csz7JsXu3xmkzh/evD3LhHZrNLWTtIDEHxLivWNHVHKxYK0Vaq9goNWM87+m4Ej3U2HLbRAtTEeOD2m3bjuz/opfN/Uh53EX1OrFlQOMUaKarOgS8Zg1F1qh8kFF+NksmUYu2WvtWdcttjwm28yw//uRO3Vncx6UykYliUkqL+fQmDg9blE1Mo+29tK3Yr342O2HLpmGzfi7gYjvZxdLnK6O3/kJlXnz8Lb7NvARzcxQnrJTV9CYPhVfEhgbCNjq47mZanWmnF8rn6Uun/0LlJLFhmFHWmlqio03ai/1vqmyQ5zixeM5DzNWVnnS56xI8vEeW6RsDG6gfRkxGVUSij366ZhR3lDZxZFU2zAs2cmA/zFEDz1r5LCnnKz35Mtc0CFMxEY0We+hDXYPwOFbtXkCLSYO2dwzQ7qGNVLUNreOYBVsz8QAZ4yKXsu7KX3S5q7hs8f/23rWU1b5wgTWzymiPFkyDvrxyPX3smhFVqldxTw1AAeyztSrdzKqrOpUAW0famonU2/Kd9D54W4X3ITLlaRgBB32kJwLWnuG308owRw2b+Np5rVrgb+yFfKValf+IfQATDBne0TVM3X4o+WaAkw8jAkQihAEx9H1droPuGtwAA+rsS96pWW2uWHrYGPsoqRKu0OBS3VquJpHKBRn+aPcwvhsVuPBjDSxN1ynyEY0yOHJ77zr6/cJZ8nkZ9DLgzq7//azSkgRwILOHmxUbo2gaGoLU3tuzhnd0j+BzAXGwLCEHsIQ/NUA5N/FJcQaReWr9B8WA/3NwS9MpsdKKCGBlkVOPIxOrKid8Q1sP7exbD8YP02CYF2BX/XxJQPqYi6znNN6MN/ZJsC4PYmId8+W9TU/rHMfZ9Bo+0SVIqi9s46/1b6ZP91xHnch31Sa0GDcUmE3iuWwhn7v8jBIlVEzieFOEMrTYBti6RImRKwHwmoxaTjPR8nd5UMClPVSRv490r6b7ht5Ba7JFknwuJZHzWKSmmmnq9jMuGr9bOENP4Xytvig9gXqCHL27vZ939l1PazJFpbJHf25lYYy67VylJnKLl66y+sI4JZt/b2gzfXXFBhVjUR2dJUzz7Mqv+JDXvip4IT+7NEk/mHqR/lyacltqrd0awSIY0h3k6d5Vm0mF44/adi+kT3SvobXZDreZWLoIz+aSGp2LKvR6o+wq2X1D76RP9ayl+bjumo3fBJYIifedXkZN1C7ynum/0oG5CZKgF7G3GL+sNXkhJXWbqIakIIpralvXtbxneJQuJo1UOljiNWUj+1dBuAjUv8bPCji8Fjql7EFmqMfPweAGf39ynB6ePUlzcVV1IAUCZDhRrVBy01huSjSEG2CE5n/HVVqAhyBSKh1X05uywV8I1mewuAYiZbQol53jnV7oNP6ruVN0/9RR9XJtjhFN1R1k0QtRkOGl6J7SqQIumNQIV0eMsjDC12DXP6rzLOHu9XMgu2soaYGRMqo0UzP/IfJoUXILfsgF+PBCeZp+ODVOzyz+izKejwjheewgQKCsQt4RvboyCJVBDAqSDkctdjOWJaN0CHcX4xIdLs1AIqGrNZJfSYEoo1XD5V3OFUEbXYgq6itn/kDbX/m1AxcZtsFky7EQDCbDc+xTA/hYoZ8OXf9J2juyDd5L07PNRiad15LvJi+AHZifoM/2roeXHmmX27SB6KYyArznoOGHZ4/TA9NH6RyIWUSec76MjSnFVEqZZgmBIzh/svr9tDG/gj7QOYK5YIn2zhyDRPMYWFyFIW3d5oE6Xp5Wf1qaVJ06dIge7nrNOi8dDcSjnf98mu48/Qx0X6euIOuixc6TlF5IkPQkd127O4amGiUSJ2Mo69uDY3RtpoMaiFTqGMu7ZaTKNbWHZk+4pyXkQh7PyYwgryzd8/rzdPD8SerChOOBnQnyLCDoZihCUvX4v+DwTtTh4/ue6ecpcd4SilAbjBilKkfsN7upTu20FHo+jZfOonK9Rr2oVi6kWFP0MnTs0jl6ZPZvVMAGMVZzE0CeXEiqdNFU4GHijGiVT1CRpL4cLU/R4+dPUIDUSn3Z2beJ1mUxeEsUXJMSBqQDifir7p86ouahCAzRLkgBmP+b+VMAiBwxU8q4AUR6PP14ZDsdWPdxGkY3rLeMkLQooZyhDnDkAURhGqkQfk02lpDCmmtOmB5QY5kTxMwTiz3fp1frCzRRW1Bbi6vokuuETMcrs04DKWGFXFCOqdGdfaO0q/8m5/FAUKBbXnlCfHJrWm1FjFxIKrTj1JO0pThCz5XOcsnUIdtQeGGQAjODscW1omZjUllYKsBBOuFKlUv7qjLN1pR2KzFCjhr6yFhxGJ3xRppPqk7GrUNEJ7Phq/V5KOgInanPqYznceK5SWRGVh5SoS9l1WoX4sRNLKpZ5yWUHbCWuAVuXWjbwY2Dc3+nYyhGAiBN5t5VN1MfIoFZb7mrsytC0is0GlAbi5qMtSCdL9sf0iagB7neqEhbQwUzBchwIGxPn00bMd1UWIlvyfKGtqn1Boy6e/KPzlCR2XC2kz7TsxGNq+4MEKPcpKmc+ZwgwqCwYRCL61ElVupBTZvvOk023uW357ShhveFvk3JW7PdrnwG0nSA+rneGymQnHFayVDknQyLkOdzS6fpibmTlMXsL8dsfMlpnNPKJGOj04V1huMxDxQqZLRNzK4GsD35gchD3z2Ru3XrdBTw1q+vfk/+hqBLvJRGIxbTirBA0rDGl8448rQoJtYJT57F9fMA/uWFl+i3Cy+jYobgd/pbhdNWrKTrUC7U0NrFpFS/ozp2zz7Bdr+M5adyaezufXRhbqzN6Eex91nciJUbKNNJ6DuD76K+TKdMu06wqdbJ/Y6Va3tnDtN+GCA5tmlxdi0JtGbrofUTnTHGPNIoN8YA/pj7eQ7s/wAAAP//zA+5iAAAAAZJREFUAwDepC7gBZW7LAAAAABJRU5ErkJggg==',
      trae:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAADn0lEQVR4nMRXSWgUQRT9tcw4k9nELSQnD8E1IokHL968eBD1kly9iOCCoEZFBW0VAyZBBD2IePOWiKAHQVQ8uRzUKCGBQAjiEhUMyWQms3ZV+au6ZzJDZ1GZsT/T0zPVv/979f+v19UUfDYKPhuHFxYHH42Az8bbp/tOg4/GWaLhGvhoXMxkip5RBfWxeQrOESxQxlUKCCH16wxVgVEmUHENLxA8S/ySNSehzIciBDVY7jTLBAgoQaMhLmZz94rKvmwDY0wTqYEJApSDEJzwCzQS2i/TOYGIvIqAYcWMLk0OLT87DnWwtmTvpMZwM2CsrIQ6Jbo+4PQFJsRyz5VHB3PZ6uvUex2PftfH+JV83FgY2/RARZdVSXG5OXQo2FQdGiwCZECs/2w1Oz6W9MBfQp/OAbFuwlrVPGE1GB/HHN9KjPkILGh6JhisdeLKxuiaFYNtqb47Ztyy5u7XFCz0GT/XGF2eeN0Yiz6EtwcDLvCCOEs/B3RgBN/yq3tDoCH8HJRcw2PhA+3JvsL7RNcRN7Umay3fu1cH4+GnhLMWGgq0tK9b/+C96thnMuC4eBSGLg0OqjV1bWMgHHqFSE0yX7TtZKbA4pHDbVO9dx3Vskhr+mpjPLLsDQmyLTKTL4pktshiod1tye1P1gIE3XDk7wjo9OFdLB+YweYZI0GTMEkoZbKIAspgpNRPuXwsi87DhFMHixIjOoqooU/QJBaCWLoHMM7HVSe+Zb7+3CnyxVc8EQmSEGd2OntoMH7quuNjybGVx2YG4117RCp3X/uweChgp3PdHxKnjgM8+8cSlAyzMLqhJ5X58mOXzBVeilTh+McVZ26bZel2d6kXkEQnkntkz2RvfIh3nTcNDB0lF08J/mwz4pZilPSk8N8OM2aZlSGqfFy6g7GTe8uk9FJU1qKrQDi+5oyPAV04fcMUiohVnTI1jOP9mM4BPI8ouGgtksFhnO1m5WSmiWEsgGlVErs5ArQhaJRL2TaKZBC9Z6krIHKhdJRIL20DpR9OrOmeghaiSinmMlN4ZwjgAhfhAlWEZrepW+355CxFJjV5GEmcJwUb1ZA2KyGrpNjTFFuTvUeD8ehNO5nG5xWDmprQ05Tz7wdA9WNHdwqctd4O6ELZypY13zGjhkBlH3gAsGek3hvoA+qxN1KqKqh3hgrCDCJcRSSveQnmsQoCnY5aCfXYFumpYjorKfC6vzf4/2LiGTEl6v9v74y+Z8D3t+PfAAAA//+FiBnuAAAABklEQVQDAGfKkNB7Oe+MAAAAAElFTkSuQmCC',
      qoder:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAFmElEQVR4nKRXXYhVVRRee59z/yZ1HM3SDNNpsByaSZIMKigsCglKH269FASGQWAPBqVPGUQ/RkVkhPQWOpRD9COh/UA9pFFv/allSWWmGY46zt+95+y9+tY+Z8+ce733zjX35ePeu8/e6/v22mvtvY6mxk1nft8FvAH8CIwBMXACeA+4s26OpgtsqsF/Tn+vATYBN7WYbzHjAwrpRYro24wQzthpW4AnLwJvAg+n/eyIkueqhjwhS+ZpGoCQF6jqPCUtSMe0FBLU/Z8F7AHuo8TVnCFu5C2aFMfUT4bWQchCKtBBzB7KcDQV4Y34lXwKrAKqQI5qt6ReQL1RA4SJNTVMObWduouv0oEn/yH6SdEg+u8fNNRAgE5X8TKwMUNOTYibi9AYanlKCNG/wOvANuB0OkPDoq03vhL4hhK3+2hmao9cxghpsp2h4lLfXO5YebnJL56Z08WQ2Nij4fyOV/48ObqdNn49nhXhCfZSkm5efTvkfnvEUKCKQWXOul7dVe4O80s6SXeIGcVKiU9sKCNtxRyMKvHjh5cOfE5bIGILWTGyIl19NtDaJTf4JcZ3LXhu5ba56/s+47G4YCZiqwxrF5oyVilJV6NLYY4hyIxU1v587TsfiQgx5Pc+pqmsUG2Ri7c0bYUPnurl9YvsoXO/q0DjIYOz1oSoYOZIFXTIhofHJmjZH707jster6LW6VZrJ0tOyHuQS//4vhMlCrVVKqFWTkKCRDlDFeV4wsbhrEJnKccbpF8EdGeIeRrXU4Z8N7CZbk9ipjR/lnGrdETnrz79FkZtxyPsBN1Lu8qBCJgxOW761fvT7xTwiOv9MhFWqVTcKlU9e0ZEKk5xZGU5Vy25zlyZvUCmCzzOCHgeOEkSM5ykU1gqBLI+R9J0BZITViEGFKyUglx+js93oukvD6YkSOVweYt8/j+TCOcovkxDg0Q5t7KlNMsgBKQOldbtXp/+sJH2ITBM3mNPl913oIN+VQoZLpDcbuFNVslTxTFLrrbXslmyNyMKbdCmI1Yz0t9lYJM4qF0RUgKfkNo/fPz1eiDts0Ims7p/Ky8C5yo7GiMKlVYtgrG++YvIkzQXnEAqoqHJ8YNlF0N5k3simJEvoScGuWqPXELBKjFwlqaifLpzIE5BVIZHcL12Hyz36ULuUTNSdRdSuyt39wQiRrbgB+DWlKDVLTh1TnB6JuxZXSgWCm+rgAq2wgbUmpMoa0eE5KILwh10fh3XzBNM8y7JuUsG6L1m7k7dkVtuR6MYlLJ6bt8DGIyEkcFSA0pB2UdJMZKn86sgfwBJ+l16Ba/PdR4Z2xnMyK0xZ6sRnoRy8XIbwefHcGLzRjE6ATwInEnJI6q99aa2RFG0ePfqe7qOVfcHlzjy+ELIGzVfC34P3Absp6Qck/5sUerEq46ws7Bw5vsIv+vjMxXsubooci/AB5+IuAXGHwKllNZhvRCu2tCMRBbfBtnuzv2LIfcCpPm6Xw7cHaBbgSeP4d+RSSEKQiJro2MjWLcOkutdqf9PjuqE4pqj2AeenHhVSJKXk+WgloLjOHickJGvjhtUNcyWyXugofm0f3KMHI9JH2fJGt0FJiPkHIRsxXc/UvZZGDl9ZtevYfT3mAo6QiMi/D1fD/GNi3TUg65IcuW6SrYyFRcYCgJq4aOMkFGY+oLm0ACfigMzNNHfufbqAles1HlyAE1tg8sw4cDqSoFW+UCjALFhVyFwdYBB/ARaCkcdxfFLrQRkhSgnZBypyvTJRHloMN8zu1hcOrsXdX/erTO9BZEXCn0ap6O44JAdq242zJvI8Ch6luh8OBvPFVfi135Z9u7AhQZQ8ibF7q2Ye7574IZ8V3EDxfYOVDoLoMGqQB2F4n3Ikt3Dx8Y//uvmwXE/uedweV6+WLqbKubUgZ6d8g5K/wEAAP//KuUzKwAAAAZJREFUAwA6eWBUey/ePgAAAABJRU5ErkJggg==',
      qoderDark:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAF6ElEQVR4nKRXa4hVVRRe+3HuuffOjKUykCFFoj185GPAASUEk8Q/YcTtV1GCaRT6o4j8I/mvVET8UYL+6KVSDTmVZkKBECRFQmSTGr6ZTGuYyXnex9mP1tp3n7lnxrlzj7qHNefcc/Ze37fWXnutdThMMKy1PHH/lLb2Pbx2oYygRCg3UL6IbLQquWZbYl3awcYBMxyW7pVSa4UQW/C2fZL1RoP90oB6N8Myvzgdn1sBBTCxntQEYnAcWfy5F+Wl+BUB+blJwvSM+2fWgDmkkEjIwi6vT9CcRkTGe2AKXo6iPIGi/PtGbh0lYsGWDdgPFEQ7syx7KSaCJHS9xdxP4igSbzs9eAVFeEmSTcoYHUSYAQsF8FckBL+O6NKOM8NXZoyC24KYiAD5nOMkg9dd+Pt1Dx6MA643xrhX40YIi47grEpqWJegovfA4d69bP39V/0KjhrNGOUIvhQvP0PV7dyLTQlOc8hKZ6Gy2naVL9lTpXO6W/UEPC9BlaPuf1TfrpsXru/rWLa7mCQREziOl9WegEwJ7oIP992g60XRlMsf9h/jhwd+kJcrf0PRVtw8dK3JBqGc0tICuqTOVkrR5vMPH/oetiGJbRikCN6GE3+CWkRDWnBvuYSK7dzd/9HunX2d3+VFLgxZYITlZCWqx21Ga43RmmVFwDgzaqj8zJ+Pfvo1kWCJvVdQCzqWFlwZtSMQwVvw2+MzFzQtvorHEQPKeCXIwO8U3hNWxDJcolsGRkrw2NW5B66T1SsTilkD68daDrCdwPEBW9rcnldWUTCzGJAu/kpE0BcQ4EFVckp4Ty6wm8C7fVYC2DZwPSTAj+Dp2XLCnpC40PaZAQ0u61h7K2sWkyJEbooRsXyajiYRaB6d19j6OOn0oqynh+9DTw3Qmc/YxIs9OSIZuS168KGzeqaEWiJJc+SMt/4d1POvz3JOmxCBxEQgJvLAGBIGc6WlnYGcCDLTeEJ5o+JB7ylIe1D2+9qhMZL9UdatPBQu4u1kuhi3NIkSoGScpy2fcbKh8RUCD0DssbcL7ioMX8hyEnM6HoNJvWlZ9S2zlLTSEkiekuMJUjg6jJ+xBg8BnTtWLw7GWoRHAv8kpE8+rryinPHPDIHRqlkXCw8g5kozrGhjODk4DQka3CuNQeoTrsoISp97QEHdUXAxlNHBG6I5k0MNWBEtSwdOoWBc1brpwWOpuwKq2ZIEClRen+vQs84WFvAw2KiHKq4gpbWcYoBhxBCBrgT4ZMmo6oXBQQfQQXt/bE2YDcOPmYAQI4qW8smO4XiDGFQJHIBa+W10JO0fvFd6OnbuI9MP8nywyAxHCu0m6216D1AHVd2CTxDtd6gmmAhqwXgLCbSOz3tzsAyn2vLzL7/YyZuDZ/VAJUJokSw8tzOoGyoh4vNQjYWMJ5HcDqfV1VUNZt3WoytmT5tzkuXFWt1fUeg7iXa7NHsb1tcI+Ix2Gu9XoJyEajtGnlExEQInOiOs0nxBX+vkUixU/WWN6+4KPPaA9X3haZTlFdAvoEIKTJkkQi7G1CkzShjsbDTHvs86v9w5uCNA/3xT6pSETB5AhW2RiV5F5dRaS3zPsclQGSznM2Qrw7rPHSVy3h2DY3eCHeRoKo4/IHyFq2REZm8v9C7CjgcbDnsdDZaU95bl5+syLkWXUSqpmzvi4xh7ybVnUJuf7Gjr8Kt9UAwODrZmm7ObBcjXyqCnLr+0AfrVkMryjDBgJ8wd5BtCJGBGadxgpmB06qzvkDADM9tetxjF4ESkpaWlJ2DB1v+guDA7xPZtvW9dMXNvXlbBx331OE+6ttDyrOA8JwUSMWJqKFmA1RfrNlULIoXV8GbDakhEKD6IyHSW72YtYuPaG4vbV/El+61kRd4kMQtwFwtOBBb5vBQ8i2DGnjND5Ze10fPUQGU7mnON5wLJmwJyz54Lcz67eFsB5AOVx95pu7JhSZEVN6EznwRlZqCL6WO0GyPrR7TyyMC14jd/Lesoxutnny+0Zppyq2FE956ZffBbevY/AAAA//8W1trnAAAABklEQVQDAJa0/+zWhtD7AAAAAElFTkSuQmCC',
    };
    const FEATURED_OTHER_CLIENT_IDS=['antigravity','openclaw','cursor','workbuddy','trae','qoder'];
    const OTHER_CLIENT_COLLATOR=new Intl.Collator('en',{sensitivity:'base',numeric:true});
    let otherClientsInstanceSeq=0;
    function normalizeOtherClientSearch(text){
      return String(text??'').normalize('NFKC').toLowerCase().replace(/[\s._-]+/g,'');
    }
    function matchesOtherClient(item,rawQuery){
      const trimmed=String(rawQuery??'').trim();
      if(!trimmed)return true;
      const lowerQ=trimmed.normalize('NFKC').toLowerCase();
      const compactQ=normalizeOtherClientSearch(trimmed);
      const nameLower=String(item?.name||'').normalize('NFKC').toLowerCase();
      const idLower=String(item?.id||'').normalize('NFKC').toLowerCase();
      if(nameLower.includes(lowerQ)||idLower.includes(lowerQ))return true;
      if(!compactQ)return false;
      return normalizeOtherClientSearch(item?.name).includes(compactQ)||normalizeOtherClientSearch(item?.id).includes(compactQ);
    }
    function getVisiblePickerBounds(anchorEl){
      const docEl=document.documentElement;
      const viewW=(window.innerWidth&&docEl.clientWidth)?Math.min(window.innerWidth,docEl.clientWidth):(window.innerWidth||docEl.clientWidth||800);
      const viewH=(window.innerHeight&&docEl.clientHeight)?Math.min(window.innerHeight,docEl.clientHeight):(window.innerHeight||docEl.clientHeight||600);
      let left=0,top=0,right=viewW,bottom=viewH;
      let node=anchorEl?anchorEl.parentElement:null;
      while(node&&node!==document.body&&node!==docEl){
        const cs=getComputedStyle(node);
        const isDialog=node.tagName==='DIALOG';
        const scrollsX=/(auto|scroll)/.test(cs.overflowX)&&node.scrollWidth>node.clientWidth+1;
        const scrollsY=/(auto|scroll)/.test(cs.overflowY)&&node.scrollHeight>node.clientHeight+1;
        if(isDialog||scrollsX||scrollsY){
          const r=node.getBoundingClientRect();
          if(r.width>0&&r.height>0){
            if(isDialog||scrollsX){left=Math.max(left,r.left);right=Math.min(right,r.right);}
            if(isDialog||scrollsY){top=Math.max(top,r.top);bottom=Math.min(bottom,r.bottom);}
          }
        }
        node=node.parentElement;
      }
      if(right-left<160){left=0;right=viewW;}
      if(bottom-top<160){top=0;bottom=viewH;}
      return {viewW,viewH,left,top,right,bottom};
    }
    function ensureOptionVisibleLocally(listEl,optionEl){
      if(!listEl||!optionEl)return;
      const listRect=listEl.getBoundingClientRect();
      const optRect=optionEl.getBoundingClientRect();
      if(listRect.height<=0||optRect.height<=0)return;
      const pad=4;
      if(optRect.top<listRect.top+pad){
        listEl.scrollTop-=(listRect.top+pad-optRect.top);
      }else if(optRect.bottom>listRect.bottom-pad){
        listEl.scrollTop+=(optRect.bottom-(listRect.bottom-pad));
      }
    }
    function OtherHarnessesSetup({t,narrow,idPrefix='wincu-page'}){
      const list=Array.isArray(harnessCatalog?.harnesses)&&harnessCatalog.harnesses.length?harnessCatalog.harnesses:[];
      const defaultId=list[0]?.id||'antigravity';
      const [selectedId,setSelectedId]=React.useState(defaultId);
      const [copiedKind,setCopiedKind]=React.useState('');
      const [copyFallbackText,setCopyFallbackText]=React.useState('');
      const [open,setOpen]=React.useState(false);
      const [query,setQuery]=React.useState('');
      const [activeIndex,setActiveIndex]=React.useState(0);
      const [fallbackMode,setFallbackMode]=React.useState(false);
      const mountedRef=React.useRef(true);
      const copySeqRef=React.useRef(0);
      const triggerRef=React.useRef(null);
      const popoverRef=React.useRef(null);
      const searchInputRef=React.useRef(null);
      const listboxRef=React.useRef(null);
      const sideRef=React.useRef('bottom');
      const composingRef=React.useRef(false);
      const scrollTargetRef=React.useRef(null);
      const rawInstId=typeof React.useId==='function'?React.useId():'';
      const fallbackInstRef=React.useRef('');
      if(!fallbackInstRef.current)fallbackInstRef.current='i'+(++otherClientsInstanceSeq);
      const instId=(rawInstId?rawInstId.replace(/[^a-zA-Z0-9_-]/g,''):'')||fallbackInstRef.current;
      const pickerBaseId=`${idPrefix}-${instId}-other-client`;
      const listboxId=`${pickerBaseId}-listbox`;
      const searchInputId=`${pickerBaseId}-search`;
      const optionIdFor=id=>`${pickerBaseId}-opt-${id}`;

      React.useEffect(()=>{mountedRef.current=true;return ()=>{mountedRef.current=false;};},[]);
      React.useEffect(()=>{if(!copiedKind)return;const timer=setTimeout(()=>{if(mountedRef.current)setCopiedKind('');},1800);return ()=>clearTimeout(timer);},[copiedKind]);

      const selected=list.find(item=>item.id===selectedId)||list[0]||{id:'antigravity',name:'Antigravity',mode:'snippet_only',verified:false};
      const featured=FEATURED_OTHER_CLIENT_IDS.slice(0,narrow?4:6).map(id=>list.find(item=>item.id===id)).filter(Boolean);
      if(featured.length&&!featured.includes(selected))featured[featured.length-1]=selected;
      const sortedList=React.useMemo(()=>list.slice().sort((a,b)=>{
        const byName=OTHER_CLIENT_COLLATOR.compare(String(a?.name||''),String(b?.name||''));
        return byName!==0?byName:OTHER_CLIENT_COLLATOR.compare(String(a?.id||''),String(b?.id||''));
      }),[list]);
      const filteredList=React.useMemo(()=>sortedList.filter(item=>matchesOtherClient(item,query)),[sortedList,query]);
      const safeActiveIndex=filteredList.length>0?Math.max(0,Math.min(activeIndex,filteredList.length-1)):-1;
      const activeOptionId=safeActiveIndex>=0?optionIdFor(filteredList[safeActiveIndex].id):undefined;

      const pkgVersion=harnessCatalog?.version||PLUGIN_VERSION;
      const releaseUrl=harnessCatalog?.releaseUrl||`https://github.com/Yu-tao-Li/dsh-computer-use-win/releases/tag/v${pkgVersion}`;
      const docsUrl=harnessCatalog?.docsUrl||`https://github.com/Yu-tao-Li/dsh-computer-use-win/blob/v${pkgVersion}/docs/multi-harness.md`;

      const copyWithFallback=async(text,kind)=>{
        const seq=++copySeqRef.current;
        const ok=await copyPlainText(text,{isCurrent:()=>mountedRef.current&&copySeqRef.current===seq});
        if(!mountedRef.current||seq!==copySeqRef.current)return;
        if(ok){setCopyFallbackText('');setCopiedKind(kind);}
        else{setCopiedKind('');setCopyFallbackText(text);}
      };

      const selectClient=id=>{copySeqRef.current++;setSelectedId(id);setCopiedKind('');setCopyFallbackText('');};

      const openPopover=()=>{
        const selIdx=sortedList.findIndex(item=>item.id===selected.id);
        const startIdx=selIdx>=0?selIdx:0;
        composingRef.current=false;
        setQuery('');
        setActiveIndex(startIdx);
        scrollTargetRef.current={mode:'ensure',index:startIdx};
        setFallbackMode(false);
        setOpen(true);
      };

      const closePopover=({restoreFocus=false}={})=>{
        composingRef.current=false;
        const pop=popoverRef.current;
        if(pop&&typeof pop.hidePopover==='function'){
          try{if(pop.matches(':popover-open'))pop.hidePopover();}catch{}
        }
        setOpen(false);
        setQuery('');
        setFallbackMode(false);
        if(restoreFocus)triggerRef.current?.focus({preventScroll:true});
      };

      const clearQuery=()=>{
        const selIdx=sortedList.findIndex(item=>item.id===selected.id);
        const targetIdx=selIdx>=0?selIdx:0;
        setQuery('');
        setActiveIndex(targetIdx);
        scrollTargetRef.current={mode:'ensure',index:targetIdx};
        searchInputRef.current?.focus({preventScroll:true});
      };

      React.useLayoutEffect(()=>{
        if(!open)return;
        const triggerEl=triggerRef.current,popEl=popoverRef.current;
        if(!triggerEl||!popEl)return;
        if(!fallbackMode){
          if(typeof popEl.showPopover==='function'){
            try{
              if(!popEl.matches(':popover-open'))popEl.showPopover();
            }catch{
              setFallbackMode(true);
              return;
            }
          }else{
            setFallbackMode(true);
            return;
          }
        }
        const positionPopover=mode=>{
          const r=triggerEl.getBoundingClientRect();
          const bounds=getVisiblePickerBounds(triggerEl);
          const edge=8,gap=6,minUsableH=96;
          const visibleTop=Math.max(0,bounds.top)+edge;
          const visibleBottom=Math.min(bounds.viewH,bounds.bottom)-edge;
          const maxAllowedW=Math.max(200,Math.floor(bounds.right-bounds.left-edge*2));
          popEl.style.maxWidth=maxAllowedW+'px';
          popEl.style.maxHeight='';
          const popW=popEl.offsetWidth||Math.min(312,maxAllowedW);
          const popH=popEl.offsetHeight||296;
          const availBelow=visibleBottom-(r.bottom+gap);
          const availAbove=(r.top-gap)-visibleTop;
          let side=sideRef.current;
          if(mode==='initial'){
            const needed=Math.min(Math.max(popH,280),304);
            side=(availBelow>=needed||availBelow>=availAbove)?'bottom':'top';
            sideRef.current=side;
          }else if(mode==='reposition'){
            const needed=Math.min(Math.max(popH,280),304);
            if(side==='bottom'&&availBelow<needed&&availAbove>availBelow)side='top';
            else if(side==='top'&&availAbove<needed&&availBelow>availAbove)side='bottom';
            sideRef.current=side;
          }
          let desiredLeft=r.right-popW;
          if(desiredLeft<bounds.left+edge)desiredLeft=r.left;
          const clampedLeft=Math.max(bounds.left+edge,Math.min(desiredLeft,bounds.right-edge-popW));
          popEl.style.left=Math.round(clampedLeft)+'px';
          popEl.dataset.side=side;
          const bestAvail=Math.max(availBelow,availAbove);
          if(side==='bottom'){
            const topPos=Math.round(Math.max(visibleTop,r.bottom+gap));
            const availH=Math.floor(visibleBottom-topPos);
            if(availH>=minUsableH){
              popEl.style.top=topPos+'px';
              popEl.style.bottom='auto';
              popEl.style.maxHeight=availH+'px';
            }else{
              const fallbackMaxH=Math.max(48,Math.floor(visibleBottom-visibleTop));
              popEl.style.top=Math.round(visibleTop)+'px';
              popEl.style.bottom='auto';
              popEl.style.maxHeight=fallbackMaxH+'px';
            }
          }else{
            const bottomEdge=Math.round(Math.min(visibleBottom,r.top-gap));
            const availH=Math.floor(bottomEdge-visibleTop);
            if(availH>=minUsableH){
              popEl.style.top='auto';
              popEl.style.bottom=Math.round(bounds.viewH-bottomEdge)+'px';
              popEl.style.maxHeight=availH+'px';
            }else{
              const fallbackMaxH=Math.max(48,Math.floor(visibleBottom-visibleTop));
              popEl.style.top=Math.round(visibleTop)+'px';
              popEl.style.bottom='auto';
              popEl.style.maxHeight=fallbackMaxH+'px';
            }
          }
          return {r,bounds,bestAvail,minUsableH};
        };
        if(!fallbackMode){
          positionPopover('initial');
        }else{
          popEl.style.left='';
          popEl.style.top='';
          popEl.style.bottom='';
          popEl.style.maxWidth='';
          popEl.style.maxHeight='';
          delete popEl.dataset.side;
        }
        searchInputRef.current?.focus({preventScroll:true});
        const isInsideNode=(container,target)=>Boolean(container&&(target===container||(target instanceof Node&&container.contains(target))));
        const onResize=()=>{if(!fallbackMode)positionPopover('reposition');};
        const onScroll=event=>{
          if(isInsideNode(popEl,event.target))return;
          if(fallbackMode)return;
          const {r,bounds,bestAvail,minUsableH}=positionPopover('reposition');
          if(r.bottom<=bounds.top||r.top>=bounds.bottom||bestAvail<minUsableH)closePopover({restoreFocus:false});
        };
        const onPopoverKeyDown=event=>{
          if((composingRef.current||isImeKeyEvent(event))&&event.key==='Escape'){
            event.stopPropagation();
          }
        };
        const onWindowKeyDown=event=>{
          if(composingRef.current||isImeKeyEvent(event))return;
          if(event.key==='Escape'){
            event.preventDefault();
            event.stopPropagation();
            closePopover({restoreFocus:true});
          }
        };
        const onOutsidePointer=event=>{
          const target=event.target;
          if(isInsideNode(triggerEl,target))return;
          if(isInsideNode(popEl,target))return;
          closePopover({restoreFocus:false});
        };
        popEl.addEventListener('keydown',onPopoverKeyDown);
        window.addEventListener('resize',onResize);
        window.addEventListener('scroll',onScroll,true);
        window.addEventListener('keydown',onWindowKeyDown,true);
        window.addEventListener('pointerdown',onOutsidePointer,true);
        window.addEventListener('mousedown',onOutsidePointer,true);
        return ()=>{
          popEl.removeEventListener('keydown',onPopoverKeyDown);
          window.removeEventListener('resize',onResize);
          window.removeEventListener('scroll',onScroll,true);
          window.removeEventListener('keydown',onWindowKeyDown,true);
          window.removeEventListener('pointerdown',onOutsidePointer,true);
          window.removeEventListener('mousedown',onOutsidePointer,true);
          if(typeof popEl.hidePopover==='function'){
            try{if(popEl.matches(':popover-open'))popEl.hidePopover();}catch{}
          }
        };
      },[open,fallbackMode]);

      React.useLayoutEffect(()=>{
        if(!open)return;
        const target=scrollTargetRef.current;
        const listEl=listboxRef.current;
        if(!target||!listEl||listEl.clientHeight<=0)return;
        scrollTargetRef.current=null;
        if(target.mode==='top'){
          listEl.scrollTop=0;
          return;
        }
        if(target.mode==='ensure'){
          const idx=Math.max(0,Math.min(target.index,filteredList.length-1));
          const item=filteredList[idx];
          if(!item)return;
          const optEl=document.getElementById(optionIdFor(item.id));
          if(optEl&&listEl.contains(optEl))ensureOptionVisibleLocally(listEl,optEl);
        }
      },[open,fallbackMode,safeActiveIndex,query,filteredList]);

      const onSearchChange=e=>{
        const nextVal=e.target.value;
        setQuery(nextVal);
        if(nextVal.trim()){
          setActiveIndex(0);
          scrollTargetRef.current={mode:'top'};
        }else{
          const selIdx=sortedList.findIndex(item=>item.id===selected.id);
          const targetIdx=selIdx>=0?selIdx:0;
          setActiveIndex(targetIdx);
          scrollTargetRef.current={mode:'ensure',index:targetIdx};
        }
      };

      const onSearchKeyDown=e=>{
        if(composingRef.current||isImeKeyEvent(e)){
          if(e.key==='Escape')e.stopPropagation();
          return;
        }
        if(e.key==='ArrowDown'){
          e.preventDefault();
          if(!filteredList.length)return;
          const next=safeActiveIndex<0?0:(safeActiveIndex+1)%filteredList.length;
          scrollTargetRef.current={mode:'ensure',index:next};
          setActiveIndex(next);
          return;
        }
        if(e.key==='ArrowUp'){
          e.preventDefault();
          if(!filteredList.length)return;
          const next=safeActiveIndex<0?filteredList.length-1:(safeActiveIndex-1+filteredList.length)%filteredList.length;
          scrollTargetRef.current={mode:'ensure',index:next};
          setActiveIndex(next);
          return;
        }
        if(e.key==='Home'&&!query&&filteredList.length){
          e.preventDefault();
          scrollTargetRef.current={mode:'ensure',index:0};
          setActiveIndex(0);
          return;
        }
        if(e.key==='End'&&!query&&filteredList.length){
          e.preventDefault();
          const last=filteredList.length-1;
          scrollTargetRef.current={mode:'ensure',index:last};
          setActiveIndex(last);
          return;
        }
        if(e.key==='Enter'){
          e.preventDefault();
          if(filteredList.length>0&&safeActiveIndex>=0&&safeActiveIndex<filteredList.length){
            selectClient(filteredList[safeActiveIndex].id);
            closePopover({restoreFocus:true});
          }
          return;
        }
        if(e.key==='Escape'){
          e.preventDefault();
          e.stopPropagation();
          closePopover({restoreFocus:true});
          return;
        }
        if(e.key==='Tab'){
          closePopover({restoreFocus:false});
        }
      };

      const promptText=fill(t('otherClientsPromptTemplate'),{name:selected.name,id:selected.id});
      const installCmd='npm install -g dsh-computer-use-win';
      const dryRunCmd=`wcu-install install ${selected.id} --dry-run --json`;
      const settingsCmd=`wcu-settings web --harness ${selected.id}`;
      const doctorCmd='wcu-install doctor';

      const cmdBlock=(text,kind)=>h('div',{className:'wcu-address','data-wincu-harness-kit-cmd':kind},
        h('code',{style:{whiteSpace:'pre-wrap',wordBreak:'break-all'}},text),
        h('button',{type:'button',className:'wcu-small',onClick:()=>{void copyWithFallback(text,kind);}},t(copiedKind===kind?'copied':'copy')));

      return h('div',{role:'region',className:'wcu-region wcu-other-clients','data-wincu-other-clients':'true','aria-labelledby':idPrefix+'-other-clients-title'},
        h('div',{className:'wcu-other-head'},
          h('h3',{id:idPrefix+'-other-clients-title'},t('otherClientsTitle')),
          h('span',{className:'wcu-tag'},fill(t('otherClientsBadge'),{count:list.length}))),
        featured.length>0&&h('div',{className:'wcu-client-chips',role:'group','aria-label':t('otherClientsSelect')},
          ...featured.map(item=>h('button',{
            key:item.id,
            type:'button',
            className:'wcu-client-chip',
            'data-wincu-client-chip':item.id,
            'aria-pressed':selected.id===item.id,
            onClick:()=>selectClient(item.id),
          },clientLogos[item.id]&&h('img',{
            alt:'',width:14,height:14,draggable:false,src:clientLogos[item.id],
            style:clientLogos[item.id+'Dark']?{'--wcu-dark-logo':'url('+clientLogos[item.id+'Dark']+')'}:undefined,
          }),item.name)),
          h('button',{
            type:'button',
            ref:triggerRef,
            className:'wcu-client-more',
            'data-wincu-harness-kit-more':'true',
            'aria-haspopup':'listbox',
            'aria-expanded':open,
            'aria-controls':listboxId,
            onClick:()=>{if(open)closePopover({restoreFocus:false});else openPopover();},
            onKeyDown:e=>{
              if(composingRef.current||isImeKeyEvent(e))return;
              if(!open&&(e.key==='ArrowDown'||e.key==='ArrowUp')){e.preventDefault();openPopover();}
            },
          },t('otherClientsMore'))),
        open&&h('div',{
          ref:popoverRef,
          className:'wcu-client-popover',
          popover:fallbackMode?undefined:'manual',
          'data-open':'true',
          'data-fallback':fallbackMode?'true':undefined,
          'data-wincu-harness-kit-popover':'true',
        },
          h('div',{className:'wcu-client-search-wrap'},
            h('div',{className:'wcu-client-search-box'},
              h('svg',{className:'wcu-client-search-icon',viewBox:'0 0 16 16','aria-hidden':true,focusable:false},
                h('circle',{cx:7,cy:7,r:4.5}),
                h('path',{d:'M10.5 10.5L14 14'})),
              h('input',{
                id:searchInputId,
                ref:searchInputRef,
                type:'text',
                role:'combobox',
                className:'wcu-client-search-input',
                'data-wincu-harness-kit-search':'true',
                'aria-autocomplete':'list',
                'aria-expanded':open,
                'aria-controls':listboxId,
                'aria-activedescendant':activeOptionId,
                'aria-label':t('otherClientsSearchPlaceholder'),
                placeholder:t('otherClientsSearchPlaceholder'),
                autoComplete:'off',
                spellCheck:false,
                value:query,
                onChange:onSearchChange,
                onKeyDown:onSearchKeyDown,
                onCompositionStart:()=>{composingRef.current=true;},
                onCompositionEnd:()=>{composingRef.current=false;},
              }),
              query.length>0&&h('button',{
                type:'button',
                tabIndex:-1,
                className:'wcu-client-search-clear',
                'data-wincu-harness-kit-search-clear':'true',
                'aria-label':t('otherClientsSearchClear'),
                title:t('otherClientsSearchClear'),
                onMouseDown:e=>e.preventDefault(),
                onClick:clearQuery,
              },'×'))),
          h('div',{
            id:listboxId,
            ref:listboxRef,
            role:'listbox',
            className:'wcu-client-listbox',
            'data-wincu-harness-kit-listbox':'true',
            'aria-label':t('otherClientsSelect'),
            hidden:filteredList.length===0,
          },
            ...filteredList.map((item,idx)=>{
              const isSelected=item.id===selected.id;
              const isActive=idx===safeActiveIndex;
              return h('div',{
                key:item.id,
                id:optionIdFor(item.id),
                role:'option',
                className:'wcu-client-option',
                'data-wincu-harness-kit-option':item.id,
                'data-active':isActive?'true':undefined,
                'aria-selected':isSelected,
                onMouseDown:e=>e.preventDefault(),
                onMouseMove:()=>{if(activeIndex!==idx)setActiveIndex(idx);},
                onClick:()=>{selectClient(item.id);closePopover({restoreFocus:true});},
              },
                h('span',{className:'wcu-client-option-name'},item.name),
                h('span',{className:'wcu-client-option-meta'},
                  h('span',{className:'wcu-client-option-mode'},t(item.mode==='safe_auto_write'?'otherClientsModeAuto':'otherClientsModeSnippet')),
                  h('span',{className:'wcu-client-option-check','aria-hidden':true},
                    isSelected&&h('svg',{viewBox:'0 0 12 12',focusable:false},h('path',{d:'M2.2 6.4L4.8 9L9.8 3.2'})))));
            })),
          filteredList.length===0&&h('div',{className:'wcu-client-empty','data-wincu-harness-kit-empty':'true',role:'status'},
            h('span',null,t('otherClientsSearchEmpty')),
            h('button',{
              type:'button',
              tabIndex:-1,
              className:'wcu-small',
              'data-wincu-harness-kit-empty-clear':'true',
              onMouseDown:e=>e.preventDefault(),
              onClick:clearQuery,
            },t('otherClientsSearchClear')))),
        h('p',{className:'wcu-other-desc'},fill(t(selected.mode==='safe_auto_write'?'otherClientsAutoDesc':'otherClientsDesc'),{name:selected.name})),
        h('div',{className:'wcu-other-actions'},
          h('button',{
            type:'button',
            className:'wcu-small',
            'data-wincu-harness-kit-copy-prompt':true,
            onClick:()=>{void copyWithFallback(promptText,'prompt');},
          },h('svg',{viewBox:'0 0 18 18','aria-hidden':true},h('rect',{x:6,y:6,width:10,height:10,rx:2}),h('path',{d:'M12 4V3.5A1.5 1.5 0 0 0 10.5 2h-7A1.5 1.5 0 0 0 2 3.5v7A1.5 1.5 0 0 0 3.5 12H4'})),t(copiedKind==='prompt'?'copied':'otherClientsCopyPrompt')),
          h('a',{className:'wcu-other-link',href:docsUrl,target:'_blank',rel:'noopener noreferrer'},t('otherClientsDocsLink'))),
        copyFallbackText&&h('div',{'data-wincu-harness-kit-copy-fallback':true,style:{margin:'8px 0 0'}},
          h('label',{htmlFor:idPrefix+'-other-client-copy-fallback',style:{display:'block',marginBottom:'4px',fontSize:'12px'}},t('otherClientsCopyFallbackLabel')),
          h('textarea',{id:idPrefix+'-other-client-copy-fallback',className:'wcu-control',readOnly:true,rows:3,value:copyFallbackText,style:{width:'100%',boxSizing:'border-box'},onFocus:e=>e.currentTarget.select()})),
        h('details',{className:'wcu-detail','data-wincu-harness-kit-guide':true},
          h('summary',null,t('otherClientsExpand')),
          h('div',{className:'wcu-notice'},
            h('p',{'data-wincu-harness-kit-notice':true,style:{marginTop:0}},t('otherClientsNotice')),
            h('p',{style:{margin:'4px 0 8px',fontSize:'12px',opacity:.88}},t('otherClientsStageNote')),
            h('div',{'data-wincu-harness-kit-manual':true,style:{marginTop:'8px'}},
              h('strong',null,t('otherClientsGuideTitle')),
              h('p',{style:{margin:'4px 0'}},t('otherClientsStepInstall')),
              cmdBlock(installCmd,'install'),
              h('p',{style:{margin:'4px 0'}},t('otherClientsStepDryRun')),
              cmdBlock(dryRunCmd,'dryrun'),
              h('p',{style:{margin:'4px 0'}},t('otherClientsStepSettings')),
              cmdBlock(settingsCmd,'settings'),
              h('p',{style:{margin:'4px 0'}},t('otherClientsStepDoctor')),
              cmdBlock(doctorCmd,'doctor')),
            h('div',{'data-wincu-harness-kit-prompt-preview':true,style:{marginTop:'8px'}},
              h('strong',null,t('otherClientsPromptTitle')),
              h('div',{className:'wcu-address'},h('code',{style:{whiteSpace:'pre-wrap'}},promptText))),
            h('p',{style:{margin:'8px 0 0',display:'flex',flexWrap:'wrap',gap:'12px'}},
              h('a',{href:releaseUrl,target:'_blank',rel:'noopener noreferrer'},t('otherClientsReleaseLink')),
              h('a',{href:docsUrl,target:'_blank',rel:'noopener noreferrer'},t('otherClientsDocsLink'))))),
        h('p',{className:'wcu-other-principle','data-wincu-other-principle':'true'},fill(t('otherClientsPrinciple'),{count:list.length})));
    }
    // Global human-in-the-loop handoff store shared across TaskCard, HandoffDock,
    // ComposerToggle, WincuCommandRow, and optional BetterSidebar adapter.
    // Never stores handoff state inside local React component state.
    const handoffCss=`
      .wcu-handoff-card{--wcu-hf-ok:var(--dsw-alias-state-success-primary,#156f40);--wcu-hf-warn:var(--dsw-alias-state-warning-primary,#8a4b00);--wcu-hf-err:var(--dsw-alias-state-error-primary,#b92b2b);--wcu-hf-accent:var(--dsw-alias-state-business-primary,#2563eb);margin-top:8px;padding:10px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.34));background:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-label-primary,CanvasText);font:12.5px/1.55 var(--dsw-font-family,-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei',sans-serif)}
      body[data-ds-dark-theme] .wcu-handoff-card{--wcu-hf-ok:var(--dsw-alias-state-success-primary,#4ade80);--wcu-hf-warn:var(--dsw-alias-state-warning-primary,#fbbf24);--wcu-hf-err:var(--dsw-alias-state-error-primary,#f87171);--wcu-hf-accent:var(--dsw-alias-state-business-primary,#71a7ff)}
      @media (prefers-color-scheme:dark){body:not([style*="color-scheme: light"]) .wcu-handoff-card{--wcu-hf-ok:var(--dsw-alias-state-success-primary,#4ade80);--wcu-hf-warn:var(--dsw-alias-state-warning-primary,#fbbf24);--wcu-hf-err:var(--dsw-alias-state-error-primary,#f87171);--wcu-hf-accent:var(--dsw-alias-state-business-primary,#71a7ff)}}
      .wcu-handoff-card[data-risk=high]{border-color:color-mix(in srgb,var(--wcu-hf-err) 55%,transparent)}
      .wcu-handoff-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
      .wcu-handoff-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,CanvasText)}
      .wcu-handoff-badge{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:600;border:.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.35));color:var(--dsw-alias-label-secondary,#61666b)}
      .wcu-handoff-badge[data-tone=privacy]{color:var(--wcu-hf-accent);border-color:color-mix(in srgb,var(--wcu-hf-accent) 45%,transparent)}
      .wcu-handoff-badge[data-tone=warn]{color:var(--wcu-hf-warn);border-color:color-mix(in srgb,var(--wcu-hf-warn) 45%,transparent)}
      .wcu-handoff-badge[data-tone=danger]{color:var(--wcu-hf-err);border-color:color-mix(in srgb,var(--wcu-hf-err) 45%,transparent)}
      .wcu-handoff-row{margin-top:6px;font-size:12px;color:var(--dsw-alias-label-secondary,#61666b);overflow-wrap:anywhere}
      .wcu-handoff-row strong{color:var(--dsw-alias-label-primary,CanvasText);margin-right:4px}
      .wcu-handoff-undo-bar{margin-top:7px;padding:6px 9px;border-radius:7px;border:.5px solid color-mix(in srgb,var(--wcu-hf-warn) 45%,transparent);background:color-mix(in srgb,var(--wcu-hf-warn) 9%,transparent);color:var(--dsw-alias-label-primary,CanvasText);font-size:11.5px;line-height:1.45}
      .wcu-handoff-undo-bar[data-tone=info]{border-color:color-mix(in srgb,var(--wcu-hf-accent) 42%,transparent);background:color-mix(in srgb,var(--wcu-hf-accent) 8%,transparent)}
      .wcu-handoff-risk{margin-top:8px;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--wcu-hf-err) 9%,transparent);border:1px solid color-mix(in srgb,var(--wcu-hf-err) 40%,transparent);color:var(--dsw-alias-label-primary,CanvasText);font-size:12px}
      .wcu-handoff-risk-title{font-weight:700;color:var(--wcu-hf-err);margin-bottom:4px}
      .wcu-handoff-risk ul{margin:4px 0 0;padding-left:18px}
      .wcu-handoff-actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:10px}
      .wcu-handoff-actions button{height:28px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.35));background:transparent;color:var(--dsw-alias-label-primary,CanvasText);font:500 12px/1 inherit;cursor:pointer}
      .wcu-handoff-actions button:hover:enabled{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}
      .wcu-handoff-actions button[data-primary]{background:var(--dsw-alias-button-primary-fill,#0f1115);border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff)}
      .wcu-handoff-actions button[data-primary]:hover:enabled{background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-button-primary-fill,#0f1115))}
      .wcu-handoff-actions button[data-danger]{color:var(--wcu-hf-err);border-color:color-mix(in srgb,var(--wcu-hf-err) 45%,transparent)}
      .wcu-handoff-actions button:focus-visible,.wcu-handoff-inline-btn:focus-visible,.wcu-handoff-dock-pill:focus-visible{outline:2px solid var(--wcu-hf-accent);outline-offset:2px}
      .wcu-handoff-inline-btn{height:24px;padding:0 9px;margin-left:6px;border-radius:7px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.35));background:transparent;color:var(--dsw-alias-label-primary,CanvasText);font:500 11.5px/1 inherit;cursor:pointer}
      .wcu-verify-stop{display:inline-flex;align-items:center;flex-wrap:wrap;gap:2px;max-width:100%;font-size:12px;color:var(--dsw-alias-label-primary,CanvasText);--wcu-hf-accent:var(--dsw-alias-state-business-primary,Highlight)}
      .wcu-verify-stop button{white-space:nowrap}
      .wcu-verify-stop button[aria-busy=true]{cursor:progress;opacity:.7}
      .wcu-handoff-inline-btn:hover:enabled{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}
      .wcu-handoff-note{margin-top:6px;font-size:11.5px;color:var(--dsw-alias-label-tertiary,#81858c)}
      .wcu-handoff-status{margin-top:6px;font-size:11.5px;line-height:1.45;color:var(--dsw-alias-label-secondary,#61666b)}
      .wcu-handoff-status[data-tone="success"]{color:var(--wcu-hf-ok)}
      .wcu-handoff-status[data-tone="warning"]{color:var(--wcu-hf-warn)}
      .wcu-handoff-status[data-tone="error"]{color:var(--wcu-hf-err)}
      .wcu-handoff-error-box{margin-top:6px;padding:6px 8px;border-radius:6px;border:.5px solid color-mix(in srgb,var(--wcu-hf-err) 42%,transparent);background:color-mix(in srgb,var(--wcu-hf-err) 7%,transparent);font-size:11.5px;line-height:1.5;color:var(--wcu-hf-err)}
      .wcu-handoff-error-next{display:block;margin-top:2px;color:var(--dsw-alias-label-secondary,#61666b)}
      .wcu-handoff-dock{position:fixed;right:18px;bottom:72px;z-index:2147482000;width:min(420px,calc(100vw - 32px));box-shadow:0 12px 32px rgba(0,0,0,.22);border-radius:12px}
      .wcu-handoff-dock[data-minimized=true]{width:auto;box-shadow:0 8px 20px rgba(0,0,0,.18)}
      .wcu-handoff-dock[data-wincu-handoff-suppressed="inline"],.wcu-handoff-dock[hidden]{display:none!important;pointer-events:none!important}
      .wcu-handoff-dock .wcu-handoff-card{margin-top:0}
      .wcu-handoff-dock-pill{display:inline-flex;align-items:center;gap:6px;height:34px;padding:0 12px;border-radius:999px;border:1px solid var(--dsw-alias-state-business-primary,#4176e6);background:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-label-primary,CanvasText);font:600 12.5px/1 var(--dsw-font-family,-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei',sans-serif);cursor:pointer}
    `;
    const inlineWidgetCss=`
      .wcu-doctor-inline,.wcu-sidebar-pane{--wcu-ok:var(--dsw-alias-state-success-primary,#156f40);--wcu-warn:var(--dsw-alias-state-warning-primary,#8a4b00);--wcu-err:var(--dsw-alias-state-error-primary,#b92b2b)}
      body[data-ds-dark-theme] .wcu-doctor-inline,body[data-ds-dark-theme] .wcu-sidebar-pane{--wcu-ok:var(--dsw-alias-state-success-primary,#4ade80);--wcu-warn:var(--dsw-alias-state-warning-primary,#fbbf24);--wcu-err:var(--dsw-alias-state-error-primary,#f87171)}
      @media (prefers-color-scheme:dark){body:not([style*="color-scheme: light"]) .wcu-doctor-inline,body:not([style*="color-scheme: light"]) .wcu-sidebar-pane{--wcu-ok:var(--dsw-alias-state-success-primary,#4ade80);--wcu-warn:var(--dsw-alias-state-warning-primary,#fbbf24);--wcu-err:var(--dsw-alias-state-error-primary,#f87171)}}
      .wcu-doctor-inline{margin-top:6px;padding:8px 10px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.25));background:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-label-primary,CanvasText);font:12.5px/1.5 var(--dsw-font-family,-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei',sans-serif)}
      .wcu-doctor-inline .wcu-doctor-head,.wcu-sidebar-pane .wcu-doctor-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
      .wcu-doctor-inline .wcu-region-title,.wcu-sidebar-pane .wcu-region-title{font-weight:600;font-size:13px}
      .wcu-doctor-inline .wcu-doctor-summary,.wcu-sidebar-pane .wcu-doctor-summary{font-size:12px;color:var(--dsw-alias-label-secondary,#61666b)}
      .wcu-doctor-inline .wcu-doctor-tools,.wcu-sidebar-pane .wcu-doctor-tools{margin-left:auto;display:flex;gap:6px;flex-wrap:wrap}
      .wcu-doctor-inline .wcu-doctor-list,.wcu-sidebar-pane .wcu-doctor-list{display:flex;flex-direction:column;gap:6px;margin-top:8px}
      .wcu-doctor-inline .wcu-doctor-layer,.wcu-sidebar-pane .wcu-doctor-layer{padding:6px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22))}
      .wcu-doctor-inline .wcu-doctor-layer-row,.wcu-sidebar-pane .wcu-doctor-layer-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
      .wcu-doctor-inline .wcu-doctor-badge,.wcu-sidebar-pane .wcu-doctor-badge{display:inline-flex;align-items:center;gap:3px;padding:1px 6px;border-radius:999px;font-size:11px;font-weight:600;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.32))}
      .wcu-doctor-inline .wcu-doctor-badge[data-status=ok],.wcu-sidebar-pane .wcu-doctor-badge[data-status=ok]{color:var(--wcu-ok);border-color:color-mix(in srgb,var(--wcu-ok) 45%,transparent)}
      .wcu-doctor-inline .wcu-doctor-badge[data-status=warn],.wcu-sidebar-pane .wcu-doctor-badge[data-status=warn]{color:var(--wcu-warn);border-color:color-mix(in srgb,var(--wcu-warn) 45%,transparent)}
      .wcu-doctor-inline .wcu-doctor-badge[data-status=error],.wcu-sidebar-pane .wcu-doctor-badge[data-status=error]{color:var(--wcu-err);border-color:color-mix(in srgb,var(--wcu-err) 45%,transparent)}
      .wcu-doctor-inline .wcu-doctor-layer-actions,.wcu-sidebar-pane .wcu-doctor-layer-actions{margin-left:auto;display:flex;gap:6px;flex-wrap:wrap;max-width:100%}
      .wcu-doctor-inline .wcu-doctor-layer-actions button,.wcu-sidebar-pane .wcu-doctor-layer-actions button{white-space:nowrap;flex:none}
      .wcu-doctor-inline .wcu-doctor-confirm-box,.wcu-sidebar-pane .wcu-doctor-confirm-box{margin-top:8px;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.34));background:var(--dsw-alias-bg-layer-2,color-mix(in srgb,CanvasText 4%,Canvas));display:flex;flex-direction:column;gap:7px}
      .wcu-doctor-inline .wcu-doctor-confirm-text,.wcu-sidebar-pane .wcu-doctor-confirm-text{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-primary,CanvasText);overflow-wrap:anywhere}
      .wcu-doctor-inline .wcu-doctor-confirm-actions,.wcu-sidebar-pane .wcu-doctor-confirm-actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
      .wcu-doctor-inline .wcu-doctor-confirm-actions button,.wcu-sidebar-pane .wcu-doctor-confirm-actions button{white-space:nowrap;flex:none}
      .wcu-doctor-inline button.wcu-doctor-confirm-btn,.wcu-sidebar-pane button.wcu-doctor-confirm-btn{background:var(--dsw-alias-button-primary-fill,#0f1115);border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff);font-weight:500}
      body[data-ds-dark-theme] .wcu-doctor-inline button.wcu-doctor-confirm-btn,body[data-ds-dark-theme] .wcu-sidebar-pane button.wcu-doctor-confirm-btn{background:var(--dsw-alias-button-primary-fill,#eceff4);color:var(--dsw-alias-label-primary-foreground,#111318)}
      .wcu-doctor-inline .wcu-doctor-detail,.wcu-sidebar-pane .wcu-doctor-detail{margin:4px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary,#61666b)}
      .wcu-doctor-inline button:focus-visible,.wcu-sidebar-pane button:focus-visible,dialog.wcu-dialog.wcu-wf-dialog button:focus-visible,dialog.wcu-dialog.wcu-wf-dialog .wcu-control:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:2px}
      .wcu-doctor-inline .wcu-doctor-wsl2,.wcu-sidebar-pane .wcu-doctor-wsl2{margin-top:8px;padding:7px 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28))}
      .wcu-doctor-inline .wcu-wsl2-meta,.wcu-sidebar-pane .wcu-wsl2-meta{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;font-size:11.5px}
      .wcu-doctor-inline .wcu-wsl2-chip,.wcu-sidebar-pane .wcu-wsl2-chip{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.32))}
      .wcu-doctor-inline .wcu-wsl2-snippet,.wcu-sidebar-pane .wcu-wsl2-snippet{margin-top:6px;padding:6px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.24))}
      .wcu-doctor-inline .wcu-wsl2-snippet-head,.wcu-sidebar-pane .wcu-wsl2-snippet-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px}
      .wcu-doctor-inline .wcu-wsl2-snippet pre,.wcu-sidebar-pane .wcu-wsl2-snippet pre{margin:4px 0 0;padding:4px 6px;border-radius:4px;background:rgba(128,128,128,.1);font:11.5px/1.45 Consolas,'Cascadia Mono',monospace;white-space:pre-wrap;overflow-wrap:anywhere}
      .wcu-doctor-inline .wcu-wsl2-note,.wcu-sidebar-pane .wcu-wsl2-note{margin:5px 0 0;font-size:11.5px;color:var(--dsw-alias-label-secondary,#61666b)}
      dialog.wcu-dialog.wcu-wf-dialog{box-sizing:border-box;width:min(480px,calc(100vw - 32px));margin:auto;padding:24px;border:0;border-radius:var(--dsw-radius-panel,16px);background:var(--dsw-alias-bg-layer-2,Canvas);color:var(--dsw-alias-label-primary,CanvasText);box-shadow:var(--dsw-elevation-prominent,0 16px 48px rgba(0,0,0,.22));font:13.5px/1.55 var(--dsw-font-family,-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei',sans-serif)}
      dialog.wcu-dialog.wcu-wf-dialog::backdrop{background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.32));backdrop-filter:var(--dsw-mask-blur,none)}
      dialog.wcu-dialog.wcu-wf-dialog .wcu-dialog-title{margin:0 0 6px;font-size:15px;font-weight:600}
      dialog.wcu-dialog.wcu-wf-dialog .wcu-dialog-detail{margin:4px 0;font-size:12.5px;color:var(--dsw-alias-label-secondary,#61666b)}
      dialog.wcu-dialog.wcu-wf-dialog .wcu-dialog-body{margin:6px 0;font-size:13px}
      dialog.wcu-dialog.wcu-wf-dialog .wcu-wf-form-field{display:flex;flex-direction:column;gap:4px;margin-top:8px}
      dialog.wcu-dialog.wcu-wf-dialog .wcu-wf-form-field label{font-size:12.5px;font-weight:500}
      dialog.wcu-dialog.wcu-wf-dialog .wcu-control{padding:6px 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.35));background:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-label-primary,CanvasText);font:13px/1.4 inherit}
      dialog.wcu-dialog.wcu-wf-dialog .wcu-wf-prompt-box{margin-top:10px;padding:10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.26));font-size:12.5px}
      dialog.wcu-dialog.wcu-wf-dialog .wcu-wf-prompt-box code{display:block;margin-top:6px;padding:6px 8px;border-radius:6px;background:rgba(128,128,128,.1);white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px}
      dialog.wcu-dialog.wcu-wf-dialog .wcu-dialog-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;margin-top:12px}
      dialog.wcu-dialog.wcu-wf-dialog .wcu-wf-target-summary{margin:6px 0 2px;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.24));background:rgba(128,128,128,.06);font-size:12.5px;line-height:1.5}
      dialog.wcu-dialog.wcu-wf-dialog .wcu-wf-target-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary,#61666b)}
      dialog.wcu-dialog.wcu-wf-dialog .wcu-wf-defaults-list{margin:4px 0 0;font-size:11.5px;color:var(--dsw-alias-label-secondary,#61666b)}
      dialog.wcu-dialog.wcu-wf-dialog .wcu-wf-toggle-params{margin-top:6px}
      dialog.wcu-dialog.wcu-wf-dialog .wcu-inline-confirm{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px 8px}
      dialog.wcu-dialog.wcu-wf-dialog button.wcu-small[data-tone="error"]{color:var(--dsw-alias-state-error-primary,#b92b2b);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#b92b2b) 45%,transparent)}
      dialog.wcu-dialog.wcu-wf-dialog button.wcu-small,.wcu-doctor-inline button.wcu-small,.wcu-sidebar-pane button.wcu-small,.wcu-cmd-block button.wcu-small{height:28px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.34));background:transparent;color:var(--dsw-alias-label-primary,CanvasText);font:500 12px/1 inherit;cursor:pointer}
      dialog.wcu-dialog.wcu-wf-dialog button.wcu-primary,.wcu-sidebar-pane button.wcu-primary{background:var(--dsw-alias-button-primary-fill,#0f1115);border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff)}
      dialog.wcu-dialog.wcu-wf-dialog button.wcu-primary:hover:enabled,.wcu-sidebar-pane button.wcu-primary:hover:enabled{background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-button-primary-fill,#0f1115))}
      .wcu-cmd-block{display:flex;flex-direction:column;gap:6px;width:100%;margin:4px 0}
      .wcu-cmd-wf-list{display:flex;flex-direction:column;gap:6px;margin-top:4px;max-height:55vh;overflow-y:auto}
      .wcu-cmd-wf-row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.24));background:var(--dsw-alias-bg-layer-1,Canvas)}
      .wcu-cmd-wf-info{display:flex;flex-direction:column;gap:2px;min-width:0}
      .wcu-cmd-wf-name{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,CanvasText)}
      .wcu-cmd-wf-meta{font-size:11.5px;color:var(--dsw-alias-label-secondary,#61666b)}
      .wcu-sidebar-pane{display:flex;flex-direction:column;gap:10px;padding:10px;color:var(--dsw-alias-label-primary,CanvasText);font:13px/1.5 var(--dsw-font-family,-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei',sans-serif)}
      .wcu-sidebar-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
      .wcu-sidebar-section{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.24))}
      .wcu-sidebar-section-title{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-secondary,#61666b)}
      .wcu-sidebar-wf-row{display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:12.5px}
    `;
    function createHandoffClientStore(){
      const listeners=new Set();
      let state={state:'idle',privacyCurtain:false,active:null,current:null,bySession:{},revision:0,manualResume:null,contextInbox:[],error:'',busy:false,busyOp:'',supported:null,lastSyncAt:0};
      let started=0,pollTimer=0,sseRetryTimer=0,streamAbort=null,refreshInFlight=null,refreshSeq=0,connectionEpoch=0,sseAttempt=0,stopSeq=0;
      const activeOps=new Map();
      let opTokenSeq=0;
      const closedHandoffs=new Map();
      const SSE_BACKOFF_MS=[1000,2000,4000,8000,16000];
      const notify=()=>{for(const fn of [...listeners])try{fn();}catch{}};
      const set=patch=>{state={...state,...patch};notify();};
      const computeBusyOp=()=>{
        const ops=[...activeOps.values()];
        if(!ops.length)return '';
        if(ops.includes('stop'))return 'stop';
        const nonFocus=ops.find(op=>op!=='focus');
        return nonFocus||ops[0];
      };
      const applySnapshot=(data,{force=false}={})=>{
        if(!data||typeof data!=='object')return false;
        const active=data.active&&typeof data.active==='object'?data.active:(data.current&&(data.state==='awaiting_human'||data.state==='paused_by_user')?data.current:null);
        const incomingRev=Number.isSafeInteger(data.revision)?data.revision:(Number.isSafeInteger(active?.revision)?active.revision:null);
        if(!force&&incomingRev!==null&&state.revision>0&&incomingRev<state.revision)return false;
        if(!force&&active?.handoffId&&closedHandoffs.has(active.handoffId)){
          const closedRev=closedHandoffs.get(active.handoffId);
          const activeRev=Number.isSafeInteger(active.revision)?active.revision:incomingRev;
          if(activeRev===null||activeRev<=closedRev)return false;
        }
        const rawInbox=extractContextInboxRaw(data);
        const nextInbox=rawInbox!==undefined?normalizeContextInboxList(rawInbox):state.contextInbox;
        if(rawInbox!==undefined&&typeof contextInboxStore?.syncFromHost==='function'){
          contextInboxStore.syncFromHost(nextInbox);
        }
        set({
          state:typeof data.state==='string'?data.state:(active?.state||'idle'),
          privacyCurtain:Boolean(data.privacyCurtain??active?.privacyCurtain),
          active,
          current:data.current??active??null,
          bySession:data.bySession&&typeof data.bySession==='object'?data.bySession:{},
          revision:incomingRev!==null?(force?incomingRev:Math.max(state.revision,incomingRev)):state.revision,
          contextInbox:nextInbox,
          supported:true,
          error:'',
          lastSyncAt:Date.now(),
          ...(active?{manualResume:null}:{})
        });
        return true;
      };
      const refresh=async({force=false}={})=>{
        if(typeof fetch!=='function')return null;
        if(refreshInFlight&&!force)return refreshInFlight;
        const mySeq=++refreshSeq;
        const job=(async()=>{
          try{
            const {status,ok,data}=await requestJson(HANDOFF_ROUTE,{headers:{'x-wcu-request':'1'},timeoutMs:8000});
            if(mySeq<refreshSeq)return null;
            if(status===404){set({supported:false});return null;}
            if(ok&&data?.ok!==false){applySnapshot(data);return data;}
          }catch{}
          return null;
        })().finally(()=>{if(refreshInFlight===job)refreshInFlight=null;});
        refreshInFlight=job;
        return job;
      };
      const submitAction=async({op,handoffId,revision,source='global_dock',sessionId,reason}={})=>{
        if(typeof fetch!=='function')return {ok:false,error:'UNAVAILABLE'};
        const token=++opTokenSeq;
        const myStopSeq=op==='stop'?++stopSeq:stopSeq;
        activeOps.set(token,String(op||''));
        const finishOp=(extra={})=>{
          activeOps.delete(token);
          const nextOp=computeBusyOp();
          set({...extra,busyOp:nextOp,busy:Boolean(nextOp)});
        };
        set({busy:true,busyOp:computeBusyOp(),error:''});
        const body={op,source};
        if(typeof handoffId==='string'&&handoffId)body.handoffId=handoffId;
        if(Number.isSafeInteger(revision)&&revision>=0)body.revision=revision;
        if(typeof sessionId==='string'&&sessionId)body.sessionId=sessionId;
        if(typeof reason==='string'&&reason)body.reason=reason;
        refreshSeq++;
        try{
          const {status,ok,data}=await requestJson(HANDOFF_ROUTE,{method:'POST',body,headers:{'x-wcu-request':'1'},timeoutMs:12000});
          if(!ok||data?.ok===false){
            const errCode=String(data?.error||'HANDOFF_FAILED');
            if(errCode==='STALE_REVISION'||(status===409&&/STALE_REVISION/i.test(errCode))){
              finishOp({error:''});
              if(data?.snapshot&&typeof data.snapshot==='object')applySnapshot(data.snapshot);
              await refresh({force:true});
              return {ok:true,staleRefreshed:true,status,data};
            }
            finishOp({error:errCode});
            if(errCode==='HANDOFF_NOT_FOUND'||status===404)void refresh({force:true});
            return {ok:false,status,data};
          }
          const manualResume=data.manualResumeRequired
            ?{prompt:String(data.manualResumePrompt||''),handoffId:data.handoff?.handoffId??handoffId??null,sendKind:''}
            :state.manualResume;
          if(op==='pause'&&data.handoff){
            applySnapshot({state:data.handoff.state,privacyCurtain:data.handoff.privacyCurtain!==false,active:data.handoff,current:data.handoff,revision:data.handoff.revision});
            finishOp({error:''});
          }else if(op==='complete'||op==='approve_once'||op==='stop'){
            const closedId=String(handoffId||state.active?.handoffId||'');
            const closedRev=Number.isSafeInteger(revision)?revision:(Number.isSafeInteger(state.active?.revision)?state.active.revision:state.revision);
            if(closedId)closedHandoffs.set(closedId,Math.max(closedHandoffs.get(closedId)??-1,closedRev));
            const nextRev=Number.isSafeInteger(data.revision)?Math.max(state.revision,data.revision):state.revision;
            finishOp({state:data.state||'idle',privacyCurtain:false,active:null,current:data.handoff??null,revision:nextRev,manualResume,error:'',supported:true});
          }else if(data.handoff){
            if(op==='focus'&&stopSeq!==myStopSeq){
              finishOp({error:''});
            }else{
              const nextRev=Number.isSafeInteger(data.handoff.revision)?Math.max(state.revision,data.handoff.revision):state.revision;
              finishOp({active:data.handoff,current:data.handoff,revision:nextRev,error:'',supported:true});
            }
          }else{
            finishOp({error:''});
          }
          void refresh({force:true});
          return {ok:true,status,data};
        }catch{
          finishOp({error:'NETWORK_ERROR'});
          return {ok:false,status:0,data:null};
        }
      };
      const schedulePoll=()=>{
        clearTimeout(pollTimer);pollTimer=0;
        if(started<=0||state.supported===false)return;
        const ms=state.active?1500:4000;
        pollTimer=setTimeout(async()=>{
          if(started<=0||state.supported===false)return;
          await refresh();
          if(started>0&&state.supported!==false)schedulePoll();
        },ms);
      };
      const connectStream=async epoch=>{
        if(started<=0||epoch!==connectionEpoch||typeof fetch!=='function'||typeof AbortController!=='function')return 'aborted';
        const ctrl=new AbortController();
        streamAbort=ctrl;
        let receivedAny=false;
        let firstFrameTimer=setTimeout(()=>{
          firstFrameTimer=0;
          if(!receivedAny&&started>0&&epoch===connectionEpoch&&state.supported!==false){
            void refresh();
          }
        },1500);
        const clearFirstFrameTimer=()=>{if(firstFrameTimer){clearTimeout(firstFrameTimer);firstFrameTimer=0;}};
        try{
          const res=await fetch(HANDOFF_STREAM_ROUTE,{method:'GET',cache:'no-store',credentials:'same-origin',headers:{'x-wcu-request':'1',accept:'text/event-stream'},signal:ctrl.signal});
          if(epoch!==connectionEpoch||started<=0)return 'aborted';
          if(res.status===404)return 'unsupported';
          const contentType=String(res.headers?.get?.('content-type')||'').toLowerCase();
          if(res.ok&&contentType&&!contentType.includes('text/event-stream')){
            clearFirstFrameTimer();
            try{const json=await res.json();if(json&&typeof json==='object'&&json.ok!==false){applySnapshot(json);receivedAny=true;}}catch{}
            return 'unsupported';
          }
          if(!res.ok||!res.body||typeof res.body.getReader!=='function')return 'retry';
          sseAttempt=0;
          clearTimeout(pollTimer);pollTimer=0;
          const reader=res.body.getReader(),decoder=typeof TextDecoder==='function'?new TextDecoder():null;
          let buf='';
          while(started>0&&epoch===connectionEpoch){
            const {done,value}=await reader.read();
            if(done)break;
            receivedAny=true;
            clearFirstFrameTimer();
            buf+=decoder?decoder.decode(value,{stream:true}):String(value??'');
            let idx;
            while((idx=buf.indexOf('\n\n'))>=0){
              const chunk=buf.slice(0,idx);buf=buf.slice(idx+2);
              const dataLines=chunk.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trim());
              if(dataLines.length){try{applySnapshot(JSON.parse(dataLines.join('\n')));}catch{}}
            }
          }
          return receivedAny?'disconnected':'retry';
        }catch{return 'retry';}
        finally{clearFirstFrameTimer();if(streamAbort===ctrl)streamAbort=null;}
      };
      const runStreamLoop=async epoch=>{
        if(started<=0||epoch!==connectionEpoch||state.supported===false)return;
        const outcome=await connectStream(epoch);
        if(started<=0||epoch!==connectionEpoch||state.supported===false)return;
        if((outcome==='unsupported'||outcome==='retry')&&state.lastSyncAt===0){
          await refresh({force:true});
          if(started<=0||epoch!==connectionEpoch||state.supported===false)return;
        }
        schedulePoll();
        if(outcome==='unsupported'||outcome==='aborted')return;
        if(sseAttempt<SSE_BACKOFF_MS.length){
          const delay=SSE_BACKOFF_MS[sseAttempt++];
          clearTimeout(sseRetryTimer);
          sseRetryTimer=setTimeout(()=>{
            sseRetryTimer=0;
            if(started>0&&epoch===connectionEpoch&&state.supported!==false){
              void runStreamLoop(epoch);
            }
          },delay);
        }
      };
      const start=()=>{
        started++;
        if(started>1)return ()=>{stop();};
        const epoch=++connectionEpoch;
        sseAttempt=0;
        // SSE pushes the initial snapshot frame immediately on connect, avoiding a redundant
        // initial GET /api/handoff. If no SSE frame arrives within 1500ms or SSE is unavailable,
        // connectStream/runStreamLoop automatically falls back to refresh().
        void runStreamLoop(epoch);
        return ()=>{stop();};
      };
      const stop=()=>{
        started=Math.max(0,started-1);
        if(started>0)return;
        connectionEpoch++;
        clearTimeout(pollTimer);pollTimer=0;
        clearTimeout(sseRetryTimer);sseRetryTimer=0;
        try{streamAbort?.abort();}catch{}
        streamAbort=null;
      };
      const dismissManualResume=()=>set({manualResume:null});
      const setManualResumeStatus=sendKind=>{
        if(!state.manualResume)return;
        set({manualResume:{...state.manualResume,sendKind:String(sendKind||'')}});
      };
      const resetForTest=next=>{
        closedHandoffs.clear();
        activeOps.clear();
        refreshSeq++;
        stopSeq++;
        state={state:'idle',privacyCurtain:false,active:null,current:null,bySession:{},revision:0,manualResume:null,contextInbox:[],error:'',busy:false,busyOp:'',supported:null,lastSyncAt:0,...(next||{})};
        notify();
      };
      return {subscribe:fn=>{listeners.add(fn);return ()=>listeners.delete(fn);},getSnapshot:()=>state,refresh,submitAction,applySnapshot,dismissManualResume,setManualResumeStatus,start,stop,resetForTest,SSE_BACKOFF_MS};
    }
    function createContextInboxStore(){
      const listeners=new Set();
      let state={items:[],dismissedIds:[]};
      const notify=()=>{for(const fn of [...listeners])try{fn();}catch{}};
      const syncFromHost=raw=>{
        const nextItems=normalizeContextInboxList(raw);
        const dismissedSet=new Set(state.dismissedIds);
        const filtered=nextItems.filter(it=>!dismissedSet.has(it.id));
        if(equal(filtered,state.items))return;
        state={...state,items:filtered};
        notify();
      };
      const pushItem=raw=>{
        const item=normalizeContextInboxItem(raw,state.items.length);
        if(!item)return false;
        const dismissed=state.dismissedIds.filter(id=>id!==item.id);
        const nextItems=[item,...state.items.filter(it=>it.id!==item.id)].slice(0,20);
        state={items:nextItems,dismissedIds:dismissed};
        notify();
        return true;
      };
      const dismissItem=id=>{
        const clean=String(id||'').trim();
        if(!clean)return;
        const nextDismissed=state.dismissedIds.includes(clean)?state.dismissedIds:[...state.dismissedIds.slice(-63),clean];
        const nextItems=state.items.filter(it=>it.id!==clean);
        state={items:nextItems,dismissedIds:nextDismissed};
        notify();
      };
      const resetForTest=(nextItems=[])=>{
        state={items:normalizeContextInboxList(nextItems),dismissedIds:[]};
        notify();
      };
      return {
        subscribe:fn=>{listeners.add(fn);return ()=>listeners.delete(fn);},
        getSnapshot:()=>state,
        syncFromHost,
        pushItem,
        dismissItem,
        resetForTest
      };
    }
    const contextInboxStore=createContextInboxStore();
    function resolvePendingContextInboxItems(sources,dismissedIds=[]){
      const dismissedSet=new Set(Array.isArray(dismissedIds)?dismissedIds:[]);
      const seen=new Set();
      const out=[];
      for(const src of Array.isArray(sources)?sources:[]){
        if(!src)continue;
        for(const item of normalizeContextInboxList(src)){
          if(dismissedSet.has(item.id)||seen.has(item.id))continue;
          seen.add(item.id);
          out.push(item);
        }
      }
      return out;
    }
    const contextInboxCss=`
      .wcu-ctx-inbox-banner{--wcu-ctx-ok:var(--dsw-alias-state-success-primary,#156f40);--wcu-ctx-warn:var(--dsw-alias-state-warning-primary,#8a4b00);--wcu-ctx-err:var(--dsw-alias-state-error-primary,#b92b2b);--wcu-ctx-accent:var(--dsw-alias-state-business-primary,#2563eb);position:absolute;left:0;bottom:calc(100% + 8px);z-index:45;width:min(440px,calc(100vw - 32px));padding:9px 11px;border-radius:10px;border:1px solid color-mix(in srgb,var(--wcu-ctx-accent) 42%,var(--dsw-alias-border-l3,rgba(128,128,128,.32)));background:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-label-primary,CanvasText);box-shadow:0 8px 24px rgba(0,0,0,.16);font:12.5px/1.45 var(--dsw-font-family,-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei',sans-serif)}
      .wcu-ctx-inbox-banner[data-floating="true"]{position:fixed;left:18px;bottom:72px;z-index:2147481950}
      body[data-ds-dark-theme] .wcu-ctx-inbox-banner{--wcu-ctx-ok:var(--dsw-alias-state-success-primary,#4ade80);--wcu-ctx-warn:var(--dsw-alias-state-warning-primary,#fbbf24);--wcu-ctx-err:var(--dsw-alias-state-error-primary,#f87171);--wcu-ctx-accent:var(--dsw-alias-state-business-primary,#71a7ff)}
      @media (prefers-color-scheme:dark){body:not([style*="color-scheme: light"]) .wcu-ctx-inbox-banner{--wcu-ctx-ok:var(--dsw-alias-state-success-primary,#4ade80);--wcu-ctx-warn:var(--dsw-alias-state-warning-primary,#fbbf24);--wcu-ctx-err:var(--dsw-alias-state-error-primary,#f87171);--wcu-ctx-accent:var(--dsw-alias-state-business-primary,#71a7ff)}}
      .wcu-ctx-inbox-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
      .wcu-ctx-inbox-title{font-weight:600;font-size:12.5px;color:var(--dsw-alias-label-primary,CanvasText)}
      .wcu-ctx-inbox-badge{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:600;color:var(--wcu-ctx-warn);border:.5px solid color-mix(in srgb,var(--wcu-ctx-warn) 45%,transparent)}
      .wcu-ctx-inbox-more{margin-left:auto;font-size:11px;color:var(--dsw-alias-label-secondary,#61666b)}
      .wcu-ctx-inbox-meta{margin-top:4px;font-size:12px;color:var(--dsw-alias-label-secondary,#61666b);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .wcu-ctx-inbox-snippet{margin:4px 0 0;padding:5px 7px;border-radius:6px;background:rgba(128,128,128,.08);font-size:12px;color:var(--dsw-alias-label-primary,CanvasText);overflow-wrap:anywhere;max-height:60px;overflow-y:auto}
      .wcu-ctx-inbox-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:8px}
      .wcu-ctx-inbox-actions button{height:26px;padding:0 10px;border-radius:7px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.35));background:transparent;color:var(--dsw-alias-label-primary,CanvasText);font:500 12px/1 inherit;cursor:pointer}
      .wcu-ctx-inbox-actions button[data-primary]{background:var(--dsw-alias-button-primary-fill,#0f1115);border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff)}
      .wcu-ctx-inbox-actions button[data-primary]:hover:enabled{background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-button-primary-fill,#0f1115))}
      .wcu-ctx-inbox-actions button:focus-visible{outline:2px solid var(--wcu-ctx-accent);outline-offset:2px}
      .wcu-ctx-inbox-status{margin:5px 0 0;font-size:11.5px;color:var(--wcu-ctx-warn)}
      .wcu-ctx-inbox-status[data-tone="error"]{color:var(--wcu-ctx-err)}
    `;
    function ContextInboxBanner({t,items,onFillPrompt,onDismissContext,floating=false,store=contextInboxStore}){
      const [inserting,setInserting]=React.useState(false);
      const [statusNotice,setStatusNotice]=React.useState(null);
      const list=Array.isArray(items)?items:[];
      const current=list[0]||null;
      React.useEffect(()=>{setStatusNotice(null);},[current?.id]);
      if(!current)return null;
      const ackDismiss=(item,op)=>{
        store.dismissItem(item.id);
        if(typeof onDismissContext==='function'){
          try{void onDismissContext(item,op);}catch{}
        }else if(item.ackRoute&&typeof fetch==='function'){
          const safeAckRoute=sanitizeContextAckRoute(item.ackRoute);
          if(safeAckRoute){
            void requestJson(safeAckRoute,{method:'POST',headers:{'x-wcu-request':'1'},body:{op,id:item.id},timeoutMs:5000}).catch(()=>{});
          }
        }
      };
      const handleInsert=async()=>{
        if(inserting)return;
        const promptText=formatSharedContextForPrompt(current,t);
        if(!promptText)return;
        setInserting(true);
        setStatusNotice(null);
        try{
          const res=await insertPromptIntoHostComposer(promptText,{
            onFillPrompt,
            issued:{contextInboxId:current.id,untrustedPageData:true,origin:current.origin,url:current.url},
            copyFallback:true
          });
          if(res.ok){
            ackDismiss(current,'consume');
          }else if(res.copied){
            setStatusNotice({tone:'warning',kind:'fallback-copied',text:t('ctxInboxFallbackCopied')});
          }else{
            setStatusNotice({tone:'error',kind:'fallback-failed',text:t('ctxInboxFallbackFailed')});
          }
        }finally{
          setInserting(false);
        }
      };
      const handleDismiss=()=>{
        setStatusNotice(null);
        ackDismiss(current,'dismiss');
      };
      const metaText=[current.title,current.origin||current.url].filter(Boolean).join(' · ')||t('ctxInboxPageOnly');
      const snippet=current.text?(current.text.length>160?current.text.slice(0,160)+'…':current.text):'';
      return h('div',{
        className:'wcu-ctx-inbox-banner',
        role:'region',
        'aria-label':t('ctxInboxBannerTitle'),
        'data-wincu-context-inbox-banner':true,
        'data-wincu-context-inbox-id':current.id,
        'data-untrusted-page-data':'true',
        'data-count':list.length,
        'data-floating':floating?'true':undefined
      },
        h('style',null,contextInboxCss),
        h('div',{className:'wcu-ctx-inbox-head'},
          h('span',{className:'wcu-ctx-inbox-title'},t('ctxInboxBannerTitle')),
          h('span',{className:'wcu-ctx-inbox-badge','data-wincu-context-inbox-untrusted':'true'},t('ctxInboxUntrustedBadge')),
          list.length>1&&h('span',{className:'wcu-ctx-inbox-more'},fill(t('ctxInboxMoreCount'),{count:list.length-1}))),
        h('div',{className:'wcu-ctx-inbox-meta',title:metaText},metaText),
        snippet&&h('p',{className:'wcu-ctx-inbox-snippet','data-wincu-context-inbox-snippet':true},snippet),
        h('div',{className:'wcu-ctx-inbox-actions'},
          h('button',{type:'button','data-primary':true,'data-wincu-context-inbox-insert':current.id,disabled:inserting,onClick:()=>{void handleInsert();}},t(inserting?'ctxInboxInserting':'ctxInboxInsertBtn')),
          h('button',{type:'button','data-wincu-context-inbox-dismiss':current.id,disabled:inserting,onClick:handleDismiss},t('ctxInboxDismissBtn'))),
        statusNotice&&h('p',{role:'status',className:'wcu-ctx-inbox-status','data-tone':statusNotice.tone,'data-wincu-context-inbox-status':statusNotice.kind},statusNotice.text));
    }
    const handoffClientStore=createHandoffClientStore();
    const handoffOverlayListeners=new Set();
    let handoffOverlayMounts=0;
    let handoffDockStandaloneMounted=false;
    const globalPaletteHostListeners=new Set();
    let globalPaletteHostMounts=0;
    const subscribeGlobalPaletteHostMounts=fn=>{globalPaletteHostListeners.add(fn);return ()=>globalPaletteHostListeners.delete(fn);};
    const getGlobalPaletteHostMounts=()=>globalPaletteHostMounts;
    const bumpGlobalPaletteHostMounts=delta=>{globalPaletteHostMounts=Math.max(0,globalPaletteHostMounts+delta);for(const fn of [...globalPaletteHostListeners])try{fn();}catch{}};
    const composerInboxHostListeners=new Set();
    let composerInboxHostMounts=0;
    const subscribeComposerInboxHostMounts=fn=>{composerInboxHostListeners.add(fn);return ()=>composerInboxHostListeners.delete(fn);};
    const getComposerInboxHostMounts=()=>composerInboxHostMounts;
    const bumpComposerInboxHostMounts=delta=>{composerInboxHostMounts=Math.max(0,composerInboxHostMounts+delta);for(const fn of [...composerInboxHostListeners])try{fn();}catch{}};
    const paletteSettingsBridgeListeners=new Set();
    let paletteSettingsBridgeState=null;
    const subscribePaletteSettingsBridge=fn=>{paletteSettingsBridgeListeners.add(fn);return ()=>paletteSettingsBridgeListeners.delete(fn);};
    const getPaletteSettingsBridge=()=>paletteSettingsBridgeState;
    const setPaletteSettingsBridge=next=>{paletteSettingsBridgeState=next;for(const fn of [...paletteSettingsBridgeListeners])try{fn();}catch{}};
    const paletteStandaloneCss=`
      dialog.wcu-dialog.wcu-palette-dialog{box-sizing:border-box;width:min(520px,calc(100vw - 32px));margin:auto;padding:0;overflow:hidden;border:0;border-radius:var(--dsw-radius-panel,16px);background:var(--dsw-alias-bg-layer-2,Canvas);color:var(--dsw-alias-label-primary,CanvasText);box-shadow:var(--dsw-elevation-prominent,0 16px 48px rgba(0,0,0,.22));font:13.5px/1.5 var(--dsw-font-family,-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei',sans-serif)}
      dialog.wcu-dialog.wcu-palette-dialog::backdrop{background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.32));backdrop-filter:var(--dsw-mask-blur,none)}
      dialog.wcu-palette-dialog .wcu-palette-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:12px 14px 8px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22))}
      dialog.wcu-palette-dialog .wcu-palette-title{margin:0;font-size:13.5px;font-weight:600;color:var(--dsw-alias-label-primary,CanvasText)}
      dialog.wcu-palette-dialog .wcu-palette-search-wrap{padding:10px 14px 8px}
      dialog.wcu-palette-dialog .wcu-palette-search{width:100%;height:34px;min-height:34px;padding:4px 10px;font-size:13px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.35));border-radius:8px;background:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-label-primary,CanvasText);box-sizing:border-box}
      dialog.wcu-palette-dialog .wcu-palette-search:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:1px}
      dialog.wcu-palette-dialog .wcu-palette-list{list-style:none;margin:0;padding:4px 8px 8px;max-height:min(300px,calc(100vh - 198px));overflow-y:auto;display:flex;flex-direction:column;gap:3px}
      dialog.wcu-palette-dialog .wcu-palette-item{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;height:auto;padding:8px 10px;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary,CanvasText);text-align:left;cursor:pointer}
      dialog.wcu-palette-dialog .wcu-palette-item:hover,dialog.wcu-palette-dialog .wcu-palette-item[aria-selected="true"]{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}
      dialog.wcu-palette-dialog .wcu-palette-item-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
      dialog.wcu-palette-dialog .wcu-palette-item-title{font-size:14px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary,CanvasText);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      dialog.wcu-palette-dialog .wcu-palette-item-desc{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      dialog.wcu-palette-dialog .wcu-palette-empty{margin:0;padding:18px 14px;text-align:center;font-size:12.5px;color:var(--dsw-alias-label-secondary,#61666b)}
      dialog.wcu-palette-dialog .wcu-palette-foot{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:8px 14px;border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));background:rgba(128,128,128,.06);font-size:11.5px;color:var(--dsw-alias-label-secondary,#61666b)}
      dialog.wcu-palette-dialog button.wcu-small{height:28px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.34));background:transparent;color:var(--dsw-alias-label-primary,CanvasText);font:500 12px/1 inherit;cursor:pointer}
      dialog.wcu-palette-dialog .wcu-tag{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:500;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.32));color:var(--dsw-alias-label-secondary,#61666b);flex:none}
      dialog.wcu-palette-dialog .wcu-tag[data-tone="accent"]{color:var(--dsw-alias-state-business-primary,#2563eb);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 42%,transparent)}
      .wcu-global-toast{position:fixed;right:18px;bottom:20px;z-index:2147482100;max-width:min(380px,calc(100vw - 32px));padding:8px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.34));background:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-label-primary,CanvasText);box-shadow:0 8px 24px rgba(0,0,0,.18);font:12.5px/1.45 var(--dsw-font-family,-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei',sans-serif);cursor:pointer}
      .wcu-global-toast[data-tone="error"]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#b92b2b) 55%,transparent);color:var(--dsw-alias-state-error-primary,#b92b2b)}
      .wcu-global-toast[data-tone="warning"]{border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#8a4b00) 55%,transparent);color:var(--dsw-alias-state-warning-primary,#8a4b00)}
      .wcu-global-toast[data-tone="success"]{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#156f40) 55%,transparent)}
    `;
    function GlobalQuickPaletteHost({t,onRunPrompt}){
      const settingsBridge=React.useSyncExternalStore(subscribePaletteSettingsBridge,getPaletteSettingsBridge,getPaletteSettingsBridge);
      const [paletteRunWf,setPaletteRunWf]=React.useState(null);
      const [doctorOpen,setDoctorOpen]=React.useState(false);
      const [toast,setToast]=React.useState(null);
      const toastTimerRef=React.useRef(0);
      const settingsBridgeRef=React.useRef(settingsBridge);
      settingsBridgeRef.current=settingsBridge;
      React.useEffect(()=>{
        bumpGlobalPaletteHostMounts(1);
        return ()=>{
          clearTimeout(toastTimerRef.current);
          bumpGlobalPaletteHostMounts(-1);
        };
      },[]);
      React.useEffect(()=>{
        if(typeof window==='undefined'||typeof window.addEventListener!=='function')return undefined;
        const onRunDoctor=()=>{
          if(!settingsBridgeRef.current)setDoctorOpen(true);
        };
        window.addEventListener(DOCTOR_RUN_EVENT,onRunDoctor);
        return ()=>window.removeEventListener(DOCTOR_RUN_EVENT,onRunDoctor);
      },[]);
      const effectiveRecording=Boolean(settingsBridge?.recording);
      const handleToast=React.useCallback((next,ms)=>{
        if(typeof settingsBridgeRef.current?.onToast==='function'){
          settingsBridgeRef.current.onToast(next,ms);
          return;
        }
        clearTimeout(toastTimerRef.current);
        setToast(next||null);
        if(next&&ms){
          toastTimerRef.current=setTimeout(()=>setToast(null),ms);
        }
      },[]);
      const handleOpenWorkflows=React.useCallback(()=>{
        if(settingsBridgeRef.current){
          if(dispatchOpenWorkflowsEvent()){
            handleToast({tone:'success',text:t('cmdPaletteWorkflowsOpened')},2500);
            return;
          }
        }else if(tryClickSettingsNavForWorkflows()){
          handleToast({tone:'success',text:t('cmdPaletteWorkflowsOpened')},2500);
          return;
        }
        handleToast({tone:'info',text:t('turnDraftSettingsHint')},4000);
      },[handleToast,t]);
      const effectiveRunPrompt=typeof onRunPrompt==='function'
        ?onRunPrompt
        :(typeof hostComposerBridge==='function'?(text,meta)=>hostComposerBridge(text,meta):undefined);
      return h(React.Fragment,null,
        h(QuickCommandPalette,{
          t,
          onToast:handleToast,
          onLaunchWorkflow:wf=>setPaletteRunWf(wf),
          onOpenWorkflows:handleOpenWorkflows,
          recording:effectiveRecording
        }),
        paletteRunWf&&h(WorkflowRunDialog,{
          t,
          workflow:paletteRunWf,
          onClose:()=>setPaletteRunWf(null),
          onRunPrompt:effectiveRunPrompt
        }),
        doctorOpen&&h(ComposerDialogShell,{
          title:t('composerDoctorTitle'),
          closeLabel:t('wfRunClose'),
          dataAttr:'data-wincu-global-doctor-dialog',
          onClose:()=>setDoctorOpen(false)
        },h(DoctorPanel,{t,compact:true,liveExtensionActions:true})),
        toast&&h(React.Fragment,null,
          h('style',null,paletteStandaloneCss),
          h('div',{className:'wcu-global-toast',role:'status','aria-live':'polite','data-tone':toast.tone||undefined,'data-wincu-global-toast':toast.tone||'info',onClick:()=>setToast(null)},toast.text)));
    }
    let handoffPortalOwnerSeq=0;
    let activeHandoffPortalOwner=0;
    const handoffPortalOwnerListeners=new Set();
    const notifyPortalOwner=()=>{for(const fn of [...handoffPortalOwnerListeners])try{fn();}catch{}};
    const subscribePortalOwner=fn=>{handoffPortalOwnerListeners.add(fn);return ()=>handoffPortalOwnerListeners.delete(fn);};
    const getActivePortalOwner=()=>activeHandoffPortalOwner;
    const subscribeOverlayMounts=fn=>{handoffOverlayListeners.add(fn);return ()=>handoffOverlayListeners.delete(fn);};
    const getOverlayMounts=()=>handoffOverlayMounts;
    const bumpOverlayMounts=delta=>{handoffOverlayMounts=Math.max(0,handoffOverlayMounts+delta);for(const fn of [...handoffOverlayListeners])try{fn();}catch{}};
    const inlineHandoffCounts=new Map();
    const inlineHandoffListeners=new Set();
    let inlineHandoffVersion=0;
    const subscribeInlineHandoffs=fn=>{inlineHandoffListeners.add(fn);return ()=>inlineHandoffListeners.delete(fn);};
    const getInlineHandoffVersion=()=>inlineHandoffVersion;
    const hasInlineHandoff=handoffId=>Boolean(handoffId&&(inlineHandoffCounts.get(handoffId)||0)>0);
    const bumpInlineHandoff=(handoffId,delta)=>{
      if(!handoffId)return;
      const next=Math.max(0,(inlineHandoffCounts.get(handoffId)||0)+delta);
      if(next>0)inlineHandoffCounts.set(handoffId,next);
      else inlineHandoffCounts.delete(handoffId);
      inlineHandoffVersion++;
      for(const fn of [...inlineHandoffListeners])try{fn();}catch{}
    };
    const registerInlineHandoff=handoffId=>{
      if(!handoffId)return ()=>{};
      let active=true;
      bumpInlineHandoff(handoffId,1);
      return ()=>{if(!active)return;active=false;bumpInlineHandoff(handoffId,-1);};
    };

    function OverlayHandoffDock({t,store=handoffClientStore,onRunPrompt,onFillPrompt}){
      const composerInboxCount=React.useSyncExternalStore(subscribeComposerInboxHostMounts,getComposerInboxHostMounts,getComposerInboxHostMounts);
      const handoffSnap=React.useSyncExternalStore(store.subscribe,store.getSnapshot,store.getSnapshot);
      const inboxSnap=React.useSyncExternalStore(contextInboxStore.subscribe,contextInboxStore.getSnapshot,contextInboxStore.getSnapshot);
      React.useEffect(()=>{
        bumpOverlayMounts(1);
        return ()=>bumpOverlayMounts(-1);
      },[]);
      const effectiveRunPrompt=typeof onRunPrompt==='function'?onRunPrompt:(typeof hostComposerBridge==='function'?(text,meta)=>hostComposerBridge(text,meta):undefined);
      const effectiveFillPrompt=typeof onFillPrompt==='function'?onFillPrompt:(typeof hostComposerFillBridge==='function'?(text,meta)=>hostComposerFillBridge(text,meta):undefined);
      const pendingContextItems=composerInboxCount===0?resolvePendingContextInboxItems([handoffSnap?.contextInbox,inboxSnap.items],inboxSnap.dismissedIds):[];
      return h(React.Fragment,null,
        h(HandoffDock,{t,source:'global_dock',store,onRunPrompt:effectiveRunPrompt}),
        h(GlobalQuickPaletteHost,{t,onRunPrompt:effectiveRunPrompt}),
        pendingContextItems.length>0&&h(ContextInboxBanner,{t,items:pendingContextItems,onFillPrompt:effectiveFillPrompt,floating:true}));
    }

    function HandoffCard({record,manualResume,t,source='global_dock',store=handoffClientStore,onDismissManual,onMinimize,onRunPrompt}){
      const [copied,setCopied]=React.useState(false);
      const [sendingResume,setSendingResume]=React.useState(false);
      const [localResumeKind,setLocalResumeKind]=React.useState('');
      const [confirmDisableCurtain,setConfirmDisableCurtain]=React.useState(false);
      const cardRef=React.useRef(null);
      const snap=React.useSyncExternalStore(store.subscribe,store.getSnapshot,store.getSnapshot);
      const active=record??null;
      const manual=manualResume??null;
      const isInlineSource=source==='chat_card'||source==='sidebar';
      const inlineTrackId=isInlineSource
        ?(active?.handoffId?String(active.handoffId):(manual?'__manual_resume__'+String(manual.handoffId||''):''))
        :'';
      React.useEffect(()=>{setLocalResumeKind('');setConfirmDisableCurtain(false);},[active?.handoffId,manual?.handoffId]);
      React.useEffect(()=>{
        if(!inlineTrackId)return undefined;
        const el=cardRef.current;
        const isElementShown=node=>{
          if(!node||node.isConnected===false)return false;
          if(typeof document!=='undefined'&&document.visibilityState==='hidden')return false;
          if(typeof node.getClientRects==='function'){
            try{if(node.getClientRects().length===0)return false;}catch{}
          }
          if(typeof node.offsetParent!=='undefined'&&node.offsetParent===null){
            try{
              const style=typeof getComputedStyle==='function'?getComputedStyle(node):null;
              if(style&&(style.display==='none'||style.visibility==='hidden'))return false;
            }catch{}
          }
          return true;
        };
        let release=(!el||isElementShown(el))?registerInlineHandoff(inlineTrackId):null;
        let observer=null;
        const setTracked=visible=>{
          if(visible&&!release)release=registerInlineHandoff(inlineTrackId);
          else if(!visible&&release){release();release=null;}
        };
        if(el&&typeof IntersectionObserver==='function'){
          try{
            observer=new IntersectionObserver(entries=>{
              const entry=entries[entries.length-1];
              if(!entry)return;
              const visible=Boolean(entry.isIntersecting&&isElementShown(el));
              setTracked(visible);
            },{threshold:0.05});
            observer.observe(el);
          }catch{}
        }
        const onVisibilityChange=()=>{
          if(!el)return;
          if(typeof document!=='undefined'&&document.visibilityState==='hidden')setTracked(false);
          else if(!observer)setTracked(isElementShown(el));
        };
        if(typeof document!=='undefined'&&typeof document.addEventListener==='function'){
          document.addEventListener('visibilitychange',onVisibilityChange);
        }
        return ()=>{
          if(typeof document!=='undefined'&&typeof document.removeEventListener==='function'){
            document.removeEventListener('visibilitychange',onVisibilityChange);
          }
          try{observer?.disconnect();}catch{}
          if(release){release();release=null;}
        };
      },[inlineTrackId]);
      if(!active&&!manual)return null;
      const copyResume=async promptText=>{
        const ok=await copyPlainText(promptText||t('handoffResumePromptText'));
        if(ok){setCopied(true);setTimeout(()=>setCopied(false),1800);}
      };
      const sendResumeToChat=async(promptText,handoffIdForMeta)=>{
        const cleanPrompt=String(promptText||'').trim()||t('handoffResumePromptText');
        if(sendingResume)return null;
        setSendingResume(true);
        try{
          const res=await sendPromptToHostChat(cleanPrompt,{
            onRunPrompt,
            issued:{handoffId:handoffIdForMeta??manual?.handoffId??active?.handoffId??null,manualResume:true},
            copyFallback:true
          });
          const kind=res.ok?'sent':res.copied?'fallback-copied':'fallback-failed';
          setLocalResumeKind(kind);
          store.setManualResumeStatus?.(kind);
          return res;
        }finally{
          setSendingResume(false);
        }
      };
      const effectiveResumeKind=manual?.sendKind||localResumeKind||'';
      const renderResumeStatus=kind=>{
        if(kind==='sent')return h('div',{className:'wcu-handoff-status',role:'status','data-tone':'success','data-wincu-handoff-resume-status':'sent'},t('handoffResumeSent'));
        if(kind==='fallback-copied')return h('div',{className:'wcu-handoff-status',role:'status','data-tone':'warning','data-wincu-handoff-resume-status':'fallback-copied'},t('handoffResumeFallbackCopied'));
        if(kind==='fallback-failed')return h('div',{className:'wcu-handoff-status',role:'status','data-tone':'error','data-wincu-handoff-resume-status':'fallback-failed'},t('handoffResumeFallbackFailed'));
        return null;
      };
      if(!active&&manual){
        const promptText=manual.prompt||t('handoffResumePromptText');
        return h('div',{ref:cardRef,className:'wcu-handoff-card',role:'region','aria-live':'polite','data-wincu-handoff-manual-resume':true},
          h('style',null,handoffCss),
          h('div',{className:'wcu-handoff-head'},
            h('span',{className:'wcu-handoff-title'},t('handoffTitle')),
            typeof onMinimize==='function'&&h('button',{type:'button',className:'wcu-handoff-inline-btn',style:{marginLeft:'auto'},'data-wincu-handoff-minimize':true,onClick:onMinimize},t('handoffMinimizeDock'))),
          h('div',{className:'wcu-handoff-row'},t('handoffManualResumeNote')),
          h('div',{className:'wcu-handoff-actions'},
            h('button',{type:'button','data-primary':true,'data-wincu-handoff-send-resume':true,disabled:sendingResume,onClick:()=>{void sendResumeToChat(promptText,manual.handoffId);}},t(sendingResume?'handoffSendingResume':effectiveResumeKind==='sent'?'handoffResumeSentBtn':'handoffSendResumeBtn')),
            h('button',{type:'button','data-wincu-handoff-copy-resume':true,onClick:()=>{void copyResume(promptText);}},t(copied?'copied':'handoffCopyResumeBtn')),
            h('button',{type:'button','data-wincu-handoff-dismiss':true,onClick:()=>{if(onDismissManual)onDismissManual();else store.dismissManualResume();}},t('handoffDismiss'))),
          renderResumeStatus(effectiveResumeKind));
      }
      const where=active.where||{};
      const whereParts=[];
      for(const part of [where.domain||where.origin,where.title,where.windowTitle,where.browserApp]){
        const text=String(part||'').trim();
        if(text&&!whereParts.includes(text))whereParts.push(text);
      }
      const what=active.whatToDo||{};
      const risk=what.riskHighlights||null;
      const isDispatched=active.outcomeState==='dispatched_unverified';
      const isManualTurnEnded=active.suspendMode==='turn_ended_manual_resume';
      const friendlyError=snap.error&&snap.error!=='STALE_REVISION'?humanizeError(snap.error,t):null;
      const reasonHelp=!what.instruction?humanizeError(active.errorCode||active.code||active.reason,t):null;
      const undoCount=Number(active.undoSnapshotCount??active.undoCount??(Array.isArray(active.undoJournal)?active.undoJournal.length:0));
      const undoBlocked=Boolean(active.backtrackBlocked||active.errorCode==='BACKTRACK_IRREVERSIBLE_BARRIER'||active.code==='BACKTRACK_IRREVERSIBLE_BARRIER'||active.reason==='BACKTRACK_IRREVERSIBLE_BARRIER');
      const dirtyCount=Array.isArray(active.dirtyEdits)?active.dirtyEdits.length:Number(active.dirtyWindowCount??active.dirtyEditCount??0);
      const run=async op=>{
        const res=await store.submitAction({op,handoffId:active.handoffId,revision:active.revision,source,sessionId:active.sessionId||undefined});
        if(res?.ok&&(op==='complete'||op==='approve_once'||op==='disable_privacy_curtain')&&res.data?.manualResumeRequired){
          const resumePrompt=String(res.data.manualResumePrompt||'').trim()||t('handoffResumePromptText');
          await sendResumeToChat(resumePrompt,res.data.handoff?.handoffId??active.handoffId);
        }
      };
      const canDisablePrivacyCurtain=active.privacyCurtain!==false&&['desktop_password_field','high_risk_credential_field','password_manager','credential_ui'].includes(String(active.reason||'').trim().toLowerCase());
      const kvSep=t('kvSep');
      const nonFocusBusy=snap.busy&&snap.busyOp!=='focus';
      const activeManualPrompt=String(active.manualResumePrompt||'').trim()||t('handoffResumePromptText');
      return h('div',{ref:cardRef,className:'wcu-handoff-card',role:'region','aria-live':active.riskLevel==='high'?'assertive':'polite','data-wincu-handoff':active.handoffId,'data-risk':active.riskLevel||'medium','data-state':active.state||'awaiting_human'},
        h('style',null,handoffCss),
        h('div',{className:'wcu-handoff-head'},
          h('span',{className:'wcu-handoff-title'},what.headline||t(active.state==='paused_by_user'?'handoffPausedTitle':'handoffTitle')),
          active.privacyCurtain!==false&&h('span',{className:'wcu-handoff-badge','data-tone':'privacy','data-wincu-handoff-privacy':'on'},t('handoffPrivacyOn')),
          h('span',{className:'wcu-handoff-badge','data-tone':isDispatched?'warn':'danger','data-wincu-handoff-outcome':isDispatched?'dispatched_unverified':'not_dispatched'},t(isDispatched?'handoffOutcomeDispatched':'handoffOutcomeNotDispatched')),
          typeof onMinimize==='function'&&h('button',{type:'button',className:'wcu-handoff-inline-btn',style:{marginLeft:'auto'},'data-wincu-handoff-minimize':true,onClick:onMinimize},t('handoffMinimizeDock'))),
        whereParts.length>0&&h('div',{className:'wcu-handoff-row','data-wincu-handoff-where':true},h('strong',null,t('handoffWhereLabel')+kvSep),whereParts.join(' · ')),
        (what.instruction||reasonHelp)&&h('div',{className:'wcu-handoff-row','data-wincu-handoff-what':true,'data-wincu-error-code':reasonHelp?.code||undefined},h('strong',null,t('handoffWhatLabel')+kvSep),what.instruction||reasonHelp.summary),
        (undoBlocked||undoCount>0||dirtyCount>0)&&h('div',{className:'wcu-handoff-undo-bar','data-tone':undoBlocked||dirtyCount>0?'warn':'info','data-wincu-handoff-undo-status':undoBlocked?'blocked':undoCount>0?'available':'dirty'},
          undoBlocked?t('handoffUndoBlockedBarrier')
            :undoCount>0?fill(t('handoffUndoAvailable'),{count:undoCount})
            :fill(t('handoffDirtyEditsWarning'),{count:dirtyCount})),
        risk&&h('div',{className:'wcu-handoff-risk','data-wincu-handoff-risk':true},
          h('div',{className:'wcu-handoff-risk-title'},t('handoffRiskTitle')),
          risk.targetControl&&h('div',null,h('strong',null,t('handoffRiskTarget')+kvSep),risk.targetControl),
          risk.destination&&h('div',null,h('strong',null,t('handoffRiskDest')+kvSep),risk.destination),
          Array.isArray(risk.outboundSummary)&&risk.outboundSummary.length>0&&h('div',null,
            h('strong',null,t('handoffRiskOutbound')+kvSep),
            h('ul',null,...risk.outboundSummary.map((line,idx)=>h('li',{key:idx},line)))),
          risk.irreversibleConsequence&&h('div',null,h('strong',null,t('handoffRiskConsequence')+kvSep),risk.irreversibleConsequence)),
        isManualTurnEnded&&h('div',{className:'wcu-handoff-row','data-wincu-handoff-manual-resume':true},
          t('handoffManualResumeNote'),' ',
          h('button',{type:'button',className:'wcu-handoff-inline-btn','data-primary':true,'data-wincu-handoff-send-resume':true,disabled:sendingResume,onClick:()=>{void sendResumeToChat(activeManualPrompt,active.handoffId);}},t(sendingResume?'handoffSendingResume':effectiveResumeKind==='sent'?'handoffResumeSentBtn':'handoffSendResumeBtn')),
          h('button',{type:'button',className:'wcu-handoff-inline-btn','data-wincu-handoff-copy-resume':true,onClick:()=>{void copyResume(activeManualPrompt);}},t(copied?'copied':'handoffCopyResumeBtn'))),
        isManualTurnEnded&&renderResumeStatus(effectiveResumeKind),
        h('div',{className:'wcu-handoff-actions'},
          h('button',{type:'button',disabled:snap.busy,'data-wincu-handoff-action':'focus',onClick:()=>{void run('focus');}},t(snap.busyOp==='focus'?'handoffBusyFocusing':'handoffBtnFocus')),
          h('button',{type:'button',disabled:nonFocusBusy||sendingResume,'data-primary':true,'data-wincu-handoff-action':'complete',onClick:()=>{void run('complete');}},t(snap.busyOp==='complete'?'handoffBusyCompleting':'handoffBtnComplete')),
          active.allowApproveOnce===true&&h('button',{type:'button',disabled:nonFocusBusy||sendingResume,'data-wincu-handoff-action':'approve_once',onClick:()=>{void run('approve_once');}},t('handoffBtnApproveOnce')),
          canDisablePrivacyCurtain&&!confirmDisableCurtain&&h('button',{type:'button',disabled:nonFocusBusy||sendingResume,'data-wincu-handoff-action':'disable_privacy_curtain',onClick:()=>{setConfirmDisableCurtain(true);}},t(snap.busyOp==='disable_privacy_curtain'?'handoffBusyDisablingCurtain':'handoffBtnDisablePrivacyCurtain')),
          h('button',{type:'button',disabled:snap.busyOp==='stop','data-danger':true,'data-wincu-handoff-action':'stop',onClick:()=>{void run('stop');}},t(snap.busyOp==='stop'?'handoffBusyStopping':'handoffBtnStop'))),
        canDisablePrivacyCurtain&&confirmDisableCurtain&&h('div',{className:'wcu-handoff-row','data-wincu-handoff-disable-confirm':true,...inlineConfirmContainerProps(()=>setConfirmDisableCurtain(false))},
          h('span',null,t('handoffDisableCurtainConfirm')),' ',
          h('button',{type:'button',className:'wcu-handoff-inline-btn','data-primary':true,'data-wincu-handoff-disable-confirm-yes':true,disabled:nonFocusBusy||sendingResume,onClick:()=>{setConfirmDisableCurtain(false);void run('disable_privacy_curtain');}},t('handoffDisableCurtainYes')),' ',
          h('button',{type:'button',className:'wcu-handoff-inline-btn','data-wincu-handoff-disable-confirm-no':true,autoFocus:true,onClick:()=>setConfirmDisableCurtain(false)},t('handoffDisableCurtainCancel'))),
        h('div',{className:'wcu-handoff-note'},t(active.allowApproveOnce===true?'handoffApproveOnceNote':'handoffNoReplayNote')),
        snap.error&&snap.error!=='STALE_REVISION'&&(friendlyError
          ?h('div',{className:'wcu-handoff-error-box',role:'status','data-wincu-handoff-error':friendlyError.code,title:friendlyError.code},
            h('span',null,friendlyError.reason),
            h('span',{className:'wcu-handoff-error-next'},friendlyError.next))
          :h('div',{className:'wcu-handoff-note',role:'status','data-wincu-handoff-error':snap.error,title:snap.error,style:{color:'var(--wcu-hf-err)'}},t('handoffActionFailed'))));
    }

    function HandoffDock({t,source='global_dock',store=handoffClientStore,onRunPrompt}){
      const snap=React.useSyncExternalStore(store.subscribe,store.getSnapshot,store.getSnapshot);
      React.useSyncExternalStore(subscribeInlineHandoffs,getInlineHandoffVersion,getInlineHandoffVersion);
      const [minimized,setMinimized]=React.useState(false);
      const activeId=snap.active?.handoffId||snap.manualResume?.handoffId||'';
      React.useEffect(()=>{setMinimized(false);},[activeId]);
      if(!snap.active&&!snap.manualResume)return null;
      const suppressedByInline=Boolean(
        (snap.active?.handoffId&&hasInlineHandoff(snap.active.handoffId))||
        (!snap.active&&snap.manualResume&&hasInlineHandoff('__manual_resume__'+String(snap.manualResume.handoffId||'')))
      );
      return h('div',{
        className:'wcu-handoff-dock',
        'data-wincu-handoff-dock':true,
        'data-minimized':minimized?'true':undefined,
        hidden:suppressedByInline||undefined,
        'aria-hidden':suppressedByInline?'true':undefined,
        'data-wincu-handoff-suppressed':suppressedByInline?'inline':undefined
      },minimized
        ?h(React.Fragment,null,
          h('style',null,handoffCss),
          h('button',{type:'button',className:'wcu-handoff-dock-pill','data-wincu-handoff-expand':true,onClick:()=>setMinimized(false)},
            h('span',null,snap.active?.whatToDo?.headline||t('handoffExpandDock'))))
        :h(HandoffCard,{record:snap.active,manualResume:snap.manualResume,t,source,store,onRunPrompt,onMinimize:()=>setMinimized(true)}));
    }

    function ensureHandoffDockContainer(){
      if(typeof document==='undefined'||!document.body)return null;
      let node=document.getElementById('wcu-handoff-dock-root');
      if(!node){
        node=document.createElement('div');
        node.id='wcu-handoff-dock-root';
        document.body.appendChild(node);
      }
      return node;
    }

    function StandaloneHandoffDockHost({t,store=handoffClientStore,onRunPrompt,onFillPrompt}){
      const overlayCount=React.useSyncExternalStore(subscribeOverlayMounts,getOverlayMounts,getOverlayMounts);
      const composerInboxCount=React.useSyncExternalStore(subscribeComposerInboxHostMounts,getComposerInboxHostMounts,getComposerInboxHostMounts);
      const handoffSnap=React.useSyncExternalStore(store.subscribe,store.getSnapshot,store.getSnapshot);
      const inboxSnap=React.useSyncExternalStore(contextInboxStore.subscribe,contextInboxStore.getSnapshot,contextInboxStore.getSnapshot);
      if(overlayCount>0)return null;
      const effectiveRunPrompt=typeof onRunPrompt==='function'?onRunPrompt:(typeof hostComposerBridge==='function'?(text,meta)=>hostComposerBridge(text,meta):undefined);
      const effectiveFillPrompt=typeof onFillPrompt==='function'?onFillPrompt:(typeof hostComposerFillBridge==='function'?(text,meta)=>hostComposerFillBridge(text,meta):undefined);
      const pendingContextItems=composerInboxCount===0?resolvePendingContextInboxItems([handoffSnap?.contextInbox,inboxSnap.items],inboxSnap.dismissedIds):[];
      return h(React.Fragment,null,
        h(HandoffDock,{t,source:'global_dock',store,onRunPrompt:effectiveRunPrompt}),
        h(GlobalQuickPaletteHost,{t,onRunPrompt:effectiveRunPrompt}),
        pendingContextItems.length>0&&h(ContextInboxBanner,{t,items:pendingContextItems,onFillPrompt:effectiveFillPrompt,floating:true}));
    }

    function HandoffDockPortal({t,store=handoffClientStore,onRunPrompt}){
      const snap=React.useSyncExternalStore(store.subscribe,store.getSnapshot,store.getSnapshot);
      const overlayCount=React.useSyncExternalStore(subscribeOverlayMounts,getOverlayMounts,getOverlayMounts);
      const ownerIdRef=React.useRef(0);
      if(!ownerIdRef.current)ownerIdRef.current=++handoffPortalOwnerSeq;
      const myOwnerId=ownerIdRef.current;
      const activeOwner=React.useSyncExternalStore(subscribePortalOwner,getActivePortalOwner,getActivePortalOwner);
      const wantsPortal=overlayCount===0&&!handoffDockStandaloneMounted&&Boolean(snap.active||snap.manualResume);
      React.useEffect(()=>{
        if(!wantsPortal)return undefined;
        if(!activeHandoffPortalOwner){
          activeHandoffPortalOwner=myOwnerId;
          notifyPortalOwner();
        }
        return ()=>{
          if(activeHandoffPortalOwner===myOwnerId){
            activeHandoffPortalOwner=0;
            notifyPortalOwner();
          }
        };
      },[wantsPortal,myOwnerId]);
      if(!wantsPortal)return null;
      if(activeOwner&&activeOwner!==myOwnerId)return null;
      if(!ReactDOM||typeof ReactDOM.createPortal!=='function')return null;
      const container=ensureHandoffDockContainer();
      if(!container)return null;
      return ReactDOM.createPortal(h(HandoffDock,{t,source:'global_dock',store,onRunPrompt}),container);
    }

    // Keep refs on the real button so showModal() can focus the safe action.
    function actionButton({primary=false,compact=false,...props},...children){
      if(ui.Button)return h(ui.Button,{...props,variant:primary?'primary':'outline',size:compact?'sm':'md',className:'wcu-native'},...children);
      return h('button',{type:'button',...props,className:primary?'wcu-small wcu-primary':'wcu-small'},...children);
    }
    function settingSwitch({id,label,checked,disabled,onChange,...attrs}){
      return h('input',{...attrs,id,type:'checkbox',role:'switch','aria-label':label,checked,disabled,onChange:e=>onChange(e.target.checked)});
    }
    function SettingMenu({items,value,onSelect,...props}){
      const [open,setOpen]=React.useState(false);
      const visible=open&&!props.disabled;
      React.useEffect(()=>{if(props.disabled)setOpen(false);},[props.disabled]);
      const current=items.find(item=>item.id===value);
      const anchor=h(ui.Button,{...props,className:'wcu-native wcu-choice',size:'sm','aria-haspopup':'menu','aria-expanded':visible,
        onClick:()=>{if(!props.disabled)setOpen(v=>!v);}},h('span',null,current?.label??value),h(ui.IconChevronDownOutlineRegular,{size:14}));
      return h(ui.Menu,{anchor,items,open:visible,selectedId:value,portal:true,align:'end',minWidthFromAnchor:true,
        onClose:()=>setOpen(false),onSelect:next=>{setOpen(false);if(!props.disabled&&next!==value&&items.some(i=>i.id===next&&!i.disabled))onSelect(next);}});
    }
    function settingChoice({value,onSelect,...props},options){
      if(ui.Menu&&ui.Button&&ui.IconChevronDownOutlineRegular){
        const items=options.map(([id,label,disabled])=>({id,label,disabled}));
        return h(SettingMenu,{...props,items,value,onSelect});
      }
      return h('select',{...props,className:'wcu-control',value,onChange:e=>onSelect(e.target.value)},
        ...options.map(([value,label,disabled])=>h('option',{key:value,value,disabled},label)));
    }
    function checkDot(state){
      const status=state==='ok'?'done':state==='checking'?'ongoing':state;
      if(ui.StateDot)return h(ui.StateDot,{state:status});
      if(status==='ongoing')return h('span',{className:'wcu-spinner','aria-hidden':true});
      return h('span',{className:'wcu-state-dot','data-state':status,'aria-hidden':true});
    }

    // Shared 4-layer Doctor diagnostic dashboard (Settings page & /wincu doctor).
    const DOCTOR_LAYER_LABEL_KEYS={desktop_backend:'doctorLayer1',extension_pipe:'doctorLayer2',extension_connection:'doctorLayer3',target_probe:'doctorLayer4'};
    const DOCTOR_STATUS_META={ok:{icon:'✓',key:'doctorStatusOk'},warn:{icon:'!',key:'doctorStatusWarn'},error:{icon:'×',key:'doctorStatusError'}};
    const DOCTOR_ASK_DSH_PROMPT_KEYS=Object.freeze({
      doctorAskDshUipi:true,
      doctorAskDshPipe:true,
      doctorAskDshAcl:true,
      doctorAskDshDesktopRuntime:true,
      doctorAskDshDesktopBackend:true,
      doctorAskDshVmSetup:true,
      doctorAskDshReparse:true,
      doctorAskDshPipeSecret:true,
      doctorAskDshExt:true,
      doctorAskDshExtBlockedAcl:true,
      doctorAskDshExtBlockedReparse:true,
      doctorAskDshExtBlockedPipe:true,
      doctorAskDshTab:true,
      doctorAskDshTabBlockedAcl:true,
      doctorAskDshTabBlockedReparse:true,
      doctorAskDshTabBlockedPipe:true,
      doctorAskDshTabBlockedExt:true,
      doctorAskDshProbeFailed:true
    });
    function DoctorPanel({t,configKey,connectionKey,desktopEnabled,connectionText,connectionState,preferredBrowser,browserApp,onRecheck,onOpenExtensionGuide,onOpenStore,initialReport=null,compact=false,liveExtensionActions=false}){
      const [report,setReport]=React.useState(initialReport);
      const [loading,setLoading]=React.useState(false);
      const [loadError,setLoadError]=React.useState(false);
      const [fixing,setFixing]=React.useState('');
      const [fixError,setFixError]=React.useState('');
      const [guidanceNote,setGuidanceNote]=React.useState('');
      const [pendingConfirmFix,setPendingConfirmFix]=React.useState(null);
      const [extActionKind,setExtActionKind]=React.useState('');
      const [summaryCopied,setSummaryCopied]=React.useState(false);
      const [wslSnippetCopied,setWslSnippetCopied]=React.useState(false);
      const [refreshSeq,setRefreshSeq]=React.useState(0);
      const [panelOpenPref,setPanelOpenPref]=React.useState(compact||initialReport?'open':null);
      const [showAll,setShowAll]=React.useState(Boolean(compact||initialReport));
      const doctorSeqRef=React.useRef(0);
      const copyFeedbackGenRef=React.useRef(0);
      const summaryCopyTimerRef=React.useRef(null);
      const wslCopyTimerRef=React.useRef(null);
      const compactRef=React.useRef(compact);compactRef.current=compact;
      const panelOpenPrefRef=React.useRef(panelOpenPref);panelOpenPrefRef.current=panelOpenPref;
      const collapsedSeverityRef=React.useRef(null);
      const reportRef=React.useRef(report);reportRef.current=report;
      const latestInputs=React.useRef(null);
      latestInputs.current={configKey,connectionKey};
      const checkedInputs=React.useRef(latestInputs.current);
      const resetCopyFeedback=React.useCallback(()=>{
        copyFeedbackGenRef.current++;
        if(summaryCopyTimerRef.current){clearTimeout(summaryCopyTimerRef.current);summaryCopyTimerRef.current=null;}
        if(wslCopyTimerRef.current){clearTimeout(wslCopyTimerRef.current);wslCopyTimerRef.current=null;}
        setSummaryCopied(false);
        setWslSnippetCopied(false);
        setRefreshSeq(n=>n+1);
      },[]);
      const resetCopyFeedbackRef=React.useRef(resetCopyFeedback);resetCopyFeedbackRef.current=resetCopyFeedback;
      React.useEffect(()=>()=>{
        if(summaryCopyTimerRef.current)clearTimeout(summaryCopyTimerRef.current);
        if(wslCopyTimerRef.current)clearTimeout(wslCopyTimerRef.current);
      },[]);
      const isDoctorLayerIssue=l=>Boolean(l&&(l.status==='error'||(l.status!=='ok'&&l.status!=='info'&&l.healthy!==true)));
      const hasDoctorIssues=data=>Boolean(data&&Array.isArray(data.layers)&&((data.overall&&data.overall!=='ok'&&data.overall!=='info')||data.layers.some(isDoctorLayerIssue)||(data.wsl2?.applicable===true&&isDoctorLayerIssue(data.wsl2))));
      const doctorSeverity=data=>!hasDoctorIssues(data)?'ok':((data.overall==='error'||(Array.isArray(data.layers)&&data.layers.some(l=>l&&l.status==='error'))||data.wsl2?.status==='error')?'error':'warn');
      const load=React.useCallback(async(fresh=false,keepClosed=false)=>{
        if(typeof fetch!=='function'){if(!initialReport)setLoadError('unsupported');return;}
        const seq=++doctorSeqRef.current;
        setLoading(true);setFixError('');setGuidanceNote('');setPendingConfirmFix(null);resetCopyFeedbackRef.current();
        try{
          const url=fresh?DOCTOR_ROUTE+'?fresh=1':DOCTOR_ROUTE;
          const {status,ok,data}=await requestJson(url,{headers:{'x-wcu-request':'1'},timeoutMs:15000});
          if(doctorSeqRef.current!==seq)return;
          if(status===404){if(!initialReport){setReport(null);setLoadError('unsupported');}return;}
          if(ok&&data?.ok&&Array.isArray(data.layers)&&data.layers.length){
            setReport(data);
            setLoadError(false);
            resetCopyFeedbackRef.current();
            if(!compactRef.current&&!initialReport){
              const nextSeverity=doctorSeverity(data);
              if(nextSeverity==='ok'){
                collapsedSeverityRef.current=null;
                if(panelOpenPrefRef.current==='collapsed'){panelOpenPrefRef.current=null;setPanelOpenPref(null);setShowAll(false);}
                else if(fresh&&!keepClosed){panelOpenPrefRef.current='open';setPanelOpenPref('open');}
                else if(panelOpenPrefRef.current!=='open')setShowAll(false);
              }else if(panelOpenPrefRef.current==='collapsed'&&collapsedSeverityRef.current==='warn'&&nextSeverity==='error'){
                collapsedSeverityRef.current=null;
                panelOpenPrefRef.current=null;
                setPanelOpenPref(null);
              }
            }
          }else if(!initialReport){
            setLoadError(true);
          }
        }catch{
          if(doctorSeqRef.current===seq&&!initialReport)setLoadError(true);
        }finally{
          if(doctorSeqRef.current===seq)setLoading(false);
        }
      },[initialReport]);
      React.useEffect(()=>{
        if(initialReport)return;
        // Defer slightly so startup npm-update probe always runs first.
        const timer=setTimeout(()=>{void load(false);},60);
        return ()=>clearTimeout(timer);
      },[initialReport,load]);
      // Changes invalidate the cached diagnosis. Never interrupt a pending repair.
      React.useEffect(()=>{
        if(initialReport||configKey===undefined||fixing||pendingConfirmFix)return;
        const prev=checkedInputs.current;
        if(prev.configKey===configKey){
          // The first extension snapshot establishes a baseline, not a reconnect.
          if(connectionKey===undefined||prev.connectionKey===connectionKey)return;
          if(prev.connectionKey===undefined){checkedInputs.current=latestInputs.current;return;}
        }
        const timer=setTimeout(()=>{
          checkedInputs.current=latestInputs.current;
          void load(true,true);
        },180);
        return ()=>clearTimeout(timer);
      },[configKey,connectionKey,initialReport,load,fixing,pendingConfirmFix]);
      // Allow Quick Command Palette to trigger a fresh Doctor health check on demand.
      React.useEffect(()=>{
        if(compact||initialReport||typeof window==='undefined'||typeof window.addEventListener!=='function')return undefined;
        let scrollTimer=null;
        const onRunDoctor=()=>{
          panelOpenPrefRef.current='open';
          setPanelOpenPref('open');
          setShowAll(true);
          void load(true);
          if(typeof document!=='undefined'){
            if(scrollTimer)clearTimeout(scrollTimer);
            scrollTimer=setTimeout(()=>{
              const node=document.querySelector('[data-wincu-doctor]');
              try{node?.scrollIntoView?.({behavior:'smooth',block:'nearest'});}catch{}
            },30);
          }
        };
        window.addEventListener(DOCTOR_RUN_EVENT,onRunDoctor);
        return ()=>{
          if(scrollTimer)clearTimeout(scrollTimer);
          window.removeEventListener(DOCTOR_RUN_EVENT,onRunDoctor);
        };
      },[compact,initialReport,load]);
      const settings=!compact&&!initialReport;
      const valid=Array.isArray(report?.layers)&&report.layers.length>0;
      const problemLayers=valid?report.layers.filter(isDoctorLayerIssue):[];
      const wsl2=valid&&report.wsl2&&report.wsl2.applicable===true?report.wsl2:null;
      const wsl2HasIssue=Boolean(wsl2&&isDoctorLayerIssue(wsl2));
      const reportHasIssues=valid&&hasDoctorIssues(report);
      const counts=valid?(report.summaryCounts??{
        ok:report.layers.filter(l=>!isDoctorLayerIssue(l)).length,
        warn:report.layers.filter(l=>isDoctorLayerIssue(l)&&l.status==='warn').length,
        error:report.layers.filter(l=>isDoctorLayerIssue(l)&&l.status==='error').length
      }):{ok:0,warn:0,error:0};
      const service=valid&&report.layers.find(layer=>layer.id==='desktop_backend');
      const desktopReady=settings&&desktopEnabled&&service?.status==='ok'&&service.healthy!==false&&!service.idle;
      const readyState=service?.idle?'idle':connectionState??(desktopReady?'ok':'idle');
      const controlText=service?.idle?service.summary:desktopReady?t('checkDesktopReady'):'';
      const checkedSummary=[controlText,settings&&service?.code!=='CONTROLS_DISABLED'?connectionText:''].filter(Boolean).join(' · ')||t('doctorSummaryOk');
      const issueSummaryText=fill(t('doctorSummaryIssues'),{ok:counts.ok,warn:counts.warn+(wsl2&&wsl2HasIssue&&wsl2.status==='warn'?1:0),error:counts.error+(wsl2&&wsl2.status==='error'?1:0)});
      const recheck=()=>{
        if(loading||fixing)return;
        setPendingConfirmFix(null);
        resetCopyFeedback();
        onRecheck?.();
        void load(true,panelOpenPref!=='open'&&!hasDoctorIssues(report));
      };
      // Keep one stable entry even during the initial probe, a failed refresh, or on a legacy host.
      // Only collapse details. A connected extension does not imply an authorized target tab.
      const isCollapsed=settings&&(loadError||!valid||(reportHasIssues?panelOpenPref==='collapsed':panelOpenPref!=='open'));
      if(isCollapsed){
        const unsupported=loadError==='unsupported';
        const realError=Boolean(loadError)&&!unsupported;
        const error=unsupported?'checkUnsupported':realError?'doctorLoadFailed':'';
        const barState=loading?'checking':unsupported?'idle':realError?'error':!valid?'checking':reportHasIssues?(counts.error>0||wsl2?.status==='error'?'error':'warning'):readyState;
        const summary=loading?t('doctorChecking'):error?t(error):!valid?t('doctorChecking'):reportHasIssues?issueSummaryText:checkedSummary;
        return h('div',{className:'wcu-region wcu-doctor-head wcu-check-bar','data-wincu-check-bar':true,'data-state':barState,
          'data-wincu-doctor-load-error':realError?'true':undefined,'data-wincu-doctor-unsupported':unsupported?'true':undefined,role:'region','aria-label':t('autoDetect')},
          h('span',{className:'wcu-region-title'},t('autoDetect')),
          h('span',{className:'wcu-doctor-summary',role:'status','data-tone':realError?'error':undefined},checkDot(barState),summary),
          !unsupported&&h('div',{className:'wcu-doctor-tools'},
            valid&&!realError&&actionButton({compact:true,'data-wincu-check-details':true,'aria-expanded':false,
              onClick:()=>{collapsedSeverityRef.current=null;panelOpenPrefRef.current='open';setPanelOpenPref('open');if(!reportHasIssues)setShowAll(true);}},t('doctorExpand')),
            actionButton({compact:true,'data-wincu-doctor-recheck':true,'data-wincu-doctor-retry':realError?'true':undefined,disabled:loading,onClick:recheck},t('recheckConnection'))));
      }
      if(!valid){
        if(!loadError||loadError==='unsupported')return null;
        return h('div',{role:'region',className:compact?'wcu-doctor-inline':'wcu-region wcu-doctor-card','data-wincu-doctor':'error','data-wincu-doctor-load-error':'true','aria-label':t('doctorTitle')},
          compact&&h('style',null,inlineWidgetCss),
          h('div',{className:'wcu-doctor-head'},
            h('span',{className:'wcu-region-title'},t('doctorTitle')),
            h('span',{className:'wcu-doctor-summary','data-tone':'error'},t('doctorLoadFailed')),
            h('div',{className:'wcu-doctor-tools'},
              h('button',{type:'button',className:'wcu-small','data-wincu-doctor-retry':true,disabled:loading,onClick:()=>{void load(true);}},t(loading?'doctorChecking':'doctorRetry')))));
      }
      const wsl2Facts=wsl2?.facts||{};
      const wsl2NetMode=wsl2Facts.networkingMode==='mirrored'?'mirrored':wsl2Facts.networkingMode==='nat'?'nat':'unknown';
      const wsl2WslgOk=Boolean(wsl2Facts.wslg?.ok);
      const wsl2ConfigRec=Array.isArray(wsl2?.recommendations)?wsl2.recommendations.find(r=>typeof r?.snippet==='string'&&r.snippet.trim()):null;
      const wsl2Snippet=String(wsl2Facts.wslConfigSuggestion?.snippet||wsl2ConfigRec?.snippet||'').trim();
      const wsl2PipeBoundary=String(wsl2Facts.extensionNamedPipeBoundary||'').trim();
      const invokeLiveExtensionAction=async(kind,layer)=>{
        const seq=++doctorSeqRef.current;
        setFixing(kind);setFixError('');setGuidanceNote('');setExtActionKind('');
        const storeHl=(value=>value==='zh-CN'||value==='en'?value:'')(t('extensionStoreHl'));
        const targetBrowser=resolveDoctorTargetBrowser({
          layer,
          report:reportRef.current,
          preferredBrowser,
          browserApp,
          savedSettings:(()=>{try{return readSavedSettings?.()??null;}catch{return null;}})()
        });
        const fallbackMsg=kind==='open_store'
          ?(typeof onOpenStore==='function'?onOpenStore(layer):typeof onOpenExtensionGuide==='function'?onOpenExtensionGuide(layer):t('doctorOpenStoreFallback'))
          :(typeof onOpenExtensionGuide==='function'?onOpenExtensionGuide(layer):t('doctorExtGuideFallback'));
        try{
          if(kind==='open_store'){
            const probeUrl=BROWSER_EXTENSION_ROUTE+(storeHl?'?hl='+encodeURIComponent(storeHl):'');
            const probe=await requestJson(probeUrl,{headers:{'x-wcu-request':'1'},timeoutMs:15000});
            if(doctorSeqRef.current!==seq)return;
            const browsers=Array.isArray(probe?.data?.browsers)?probe.data.browsers:[];
            const targetEntry=targetBrowser?browsers.find(b=>b?.id===targetBrowser):null;
            const preferred=targetEntry
              ||(targetBrowser==='firefox'?null
                :browsers.find(b=>b?.canOpenStore&&b.id==='edge')
                  ||browsers.find(b=>b?.canOpenStore&&b.id==='chrome')
                  ||browsers.find(b=>b?.canOpenStore)
                  ||browsers.find(b=>b?.installed&&b.store)
                  ||browsers.find(b=>b?.installed));
            const isFirefoxTarget=preferred?.id==='firefox'||(!preferred&&targetBrowser==='firefox');
            if(probe?.ok&&probe.data?.ok&&probe.data.available!==false&&preferred?.id&&preferred.canOpenStore!==false){
              const openUrl=BROWSER_EXTENSION_ROUTE+'?openStore='+encodeURIComponent(preferred.id)+(storeHl?'&hl='+encodeURIComponent(storeHl):'');
              const openRes=await requestJson(openUrl,{method:'POST',body:{},headers:{'x-wcu-request':'1'},timeoutMs:30000});
              if(doctorSeqRef.current!==seq)return;
              if(openRes?.status===200&&openRes.data?.ok){
                setExtActionKind('store-opened');
                setGuidanceNote(fill(t('doctorExtStoreOpened'),{browser:EXTENSION_BROWSERS[preferred.id]||preferred.id}));
                return;
              }
            }
            if(isFirefoxTarget){
              const amoRaw=preferred?.store??(targetEntry?null:(storeHl==='zh-CN'?FIREFOX_AMO_URLS['zh-CN']:FIREFOX_AMO_URLS.en));
              const amoUrl=amoRaw?localizeStoreUrlFor(String(amoRaw),storeHl):'';
              if(amoUrl){
                const copied=await copyPlainText(amoUrl);
                if(doctorSeqRef.current!==seq)return;
                setExtActionKind(copied?'store-copied':'store-ready');
                setGuidanceNote(fill(t(copied?'doctorExtStoreCopied':'doctorExtStorePathNote'),{browser:EXTENSION_BROWSERS.firefox,store:amoUrl}));
                return;
              }
              const fxFolder=preferred?.folder||(typeof probe?.data?.firefoxFolder==='string'?probe.data.firefoxFolder:'');
              if(probe?.ok&&probe.data?.ok&&probe.data.available!==false&&fxFolder){
                const copied=await copyPlainText(String(fxFolder));
                if(doctorSeqRef.current!==seq)return;
                setExtActionKind(copied?'folder-copied':'folder-ready');
                setGuidanceNote(fill(t(copied?'doctorExtFirefoxFolderReady':'doctorExtFirefoxFolderPathNote'),{folder:String(fxFolder)}));
                return;
              }
            }else if(probe?.ok&&probe.data?.ok&&probe.data.available!==false&&probe.data.folder){
              const copied=await copyPlainText(String(probe.data.folder));
              if(doctorSeqRef.current!==seq)return;
              const page=preferred?.page||'edge://extensions';
              setExtActionKind(copied?'folder-copied':'folder-ready');
              setGuidanceNote(fill(t(copied?'doctorExtFolderReady':'doctorExtFolderPathNote'),{folder:String(probe.data.folder),page}));
              return;
            }
            setExtActionKind('fallback');
            if(typeof fallbackMsg==='string'&&fallbackMsg)setGuidanceNote(fallbackMsg);
            return;
          }
          const res=await requestJson(BROWSER_EXTENSION_ROUTE,{method:'GET',headers:{'x-wcu-request':'1'},timeoutMs:15000});
          if(doctorSeqRef.current!==seq)return;
          if(res?.ok&&res.data?.ok&&res.data.available!==false){
            const browsers=Array.isArray(res.data.browsers)?res.data.browsers:[];
            const targetEntry=targetBrowser?browsers.find(b=>b?.id===targetBrowser):null;
            const preferred=targetEntry||(targetBrowser==='firefox'?null:(browsers.find(b=>b?.installed)||browsers[0]));
            const isFirefoxTarget=preferred?.id==='firefox'||(!preferred&&targetBrowser==='firefox');
            if(isFirefoxTarget){
              if(layer?.code==='EXT_DISABLED'){
                setExtActionKind('enable-guide');
                setGuidanceNote(t('doctorExtFirefoxEnableNote'));
                return;
              }
              const fxFolder=typeof preferred?.folder==='string'&&preferred.folder
                ?preferred.folder
                :(typeof res.data.firefoxFolder==='string'?res.data.firefoxFolder:'');
              if(fxFolder){
                let openedViaHost=false;
                try{
                  if(typeof window!=='undefined'&&typeof window.dshDesktop?.shell?.openPath==='function'){
                    const r=await window.dshDesktop.shell.openPath(fxFolder);
                    if(r!==false&&!(r&&typeof r==='object'&&r.ok===false))openedViaHost=true;
                  }
                }catch{}
                if(doctorSeqRef.current!==seq)return;
                if(openedViaHost){
                  setExtActionKind('folder-opened');
                  setGuidanceNote(fill(t('doctorExtFirefoxFolderOpened'),{folder:fxFolder}));
                  return;
                }
                const copied=await copyPlainText(fxFolder);
                if(doctorSeqRef.current!==seq)return;
                setExtActionKind(copied?'folder-copied':'folder-ready');
                setGuidanceNote(fill(t(copied?'doctorExtFirefoxFolderReady':'doctorExtFirefoxFolderPathNote'),{folder:fxFolder}));
                return;
              }
              const amoRaw=preferred?.store??(targetEntry?null:(storeHl==='zh-CN'?FIREFOX_AMO_URLS['zh-CN']:FIREFOX_AMO_URLS.en));
              const amoUrl=amoRaw?localizeStoreUrlFor(String(amoRaw),storeHl):'';
              if(amoUrl){
                const copied=await copyPlainText(amoUrl);
                if(doctorSeqRef.current!==seq)return;
                setExtActionKind(copied?'store-copied':'store-ready');
                setGuidanceNote(fill(t(copied?'doctorExtStoreCopied':'doctorExtStorePathNote'),{browser:EXTENSION_BROWSERS.firefox,store:amoUrl}));
                return;
              }
            }
            const folder=typeof res.data.folder==='string'?res.data.folder:'';
            const page=preferred?.page||'edge://extensions';
            if(!isFirefoxTarget&&folder){
              let openedViaHost=false;
              try{
                if(typeof window!=='undefined'&&typeof window.dshDesktop?.shell?.openPath==='function'){
                  const r=await window.dshDesktop.shell.openPath(folder);
                  if(r!==false&&!(r&&typeof r==='object'&&r.ok===false))openedViaHost=true;
                }
              }catch{}
              if(doctorSeqRef.current!==seq)return;
              if(openedViaHost){
                setExtActionKind('folder-opened');
                setGuidanceNote(fill(t('doctorExtFolderOpened'),{folder}));
                return;
              }
              const copied=await copyPlainText(folder);
              if(doctorSeqRef.current!==seq)return;
              setExtActionKind(copied?'folder-copied':'folder-ready');
              setGuidanceNote(fill(t(copied?'doctorExtFolderReady':'doctorExtFolderPathNote'),{folder,page}));
              return;
            }
          }
          setExtActionKind('fallback');
          if(typeof fallbackMsg==='string'&&fallbackMsg)setGuidanceNote(fallbackMsg);
        }catch{
          if(doctorSeqRef.current===seq){
            setExtActionKind('fallback');
            if(typeof fallbackMsg==='string'&&fallbackMsg)setGuidanceNote(fallbackMsg);
          }
        }finally{
          if(doctorSeqRef.current===seq)setFixing('');
        }
      };
      const runFix=async(layer,fix=layer?.fix,{confirmed=false}={})=>{
        const action=fix?.action;
        if(!action)return;
        if(fix?.requiresConfirm&&!confirmed){
          setFixError('');setGuidanceNote('');
          setPendingConfirmFix({layerId:layer.id,layerIndex:layer.index,fix});
          return;
        }
        if(!confirmed)setPendingConfirmFix(null);
        if(action==='open_extension_guide'){
          if(liveExtensionActions&&typeof fetch==='function'){
            await invokeLiveExtensionAction('open_extension_guide',layer);
            return;
          }
          setFixError('');setExtActionKind('');
          if(typeof onOpenExtensionGuide==='function'){
            const msg=onOpenExtensionGuide(layer);
            if(typeof msg==='string'&&msg)setGuidanceNote(msg);
          }else{
            setGuidanceNote(t('doctorExtGuideFallback'));
          }
          return;
        }
        if(action==='open_store'){
          if(liveExtensionActions&&typeof fetch==='function'){
            await invokeLiveExtensionAction('open_store',layer);
            return;
          }
          setFixError('');setExtActionKind('');
          if(typeof onOpenStore==='function'){
            const msg=onOpenStore(layer);
            if(typeof msg==='string'&&msg)setGuidanceNote(msg);
          }else if(typeof onOpenExtensionGuide==='function'){
            const msg=onOpenExtensionGuide(layer);
            if(typeof msg==='string'&&msg)setGuidanceNote(msg);
          }else{
            setGuidanceNote(t('doctorOpenStoreFallback'));
          }
          return;
        }
        const seq=++doctorSeqRef.current;
        setFixing(action);setFixError('');setGuidanceNote('');
        try{
          const body={op:'fix',action,layer:layer.index};
          if(confirmed)body.confirmed=true;
          const {ok,data}=await requestJson(DOCTOR_ROUTE,{method:'POST',body,headers:{'x-wcu-request':'1'},timeoutMs:action==='reset_storage_acl'?55000:30000});
          if(doctorSeqRef.current!==seq)return;
          setPendingConfirmFix(null);
          const isEnUi=t('extensionStoreHl')==='en';
          const pickMsg=obj=>String((isEnUi?(obj?.messageEn||obj?.message):(obj?.message||obj?.messageEn))||obj?.guidance||'').trim();
          if(Array.isArray(data?.layers)&&data.layers.length){
            // The repair response includes its own recheck, including on failure.
            checkedInputs.current=latestInputs.current;
            setReport(data);
            resetCopyFeedback();
            if(ok&&data.ok&&!compact&&!initialReport&&!hasDoctorIssues(data)){panelOpenPrefRef.current='open';setPanelOpenPref('open');setShowAll(false);}
          }
          if(ok&&data?.ok){
            if(data.clientActionRequired||data.degraded){
              setGuidanceNote(pickMsg(data)||t('doctorExtGuideFallback'));
            }else if(data.fixed===false){
              const detailMsg=pickMsg(data);
              setFixError(detailMsg||fill(t('doctorFixFailed'),{code:String(data.error||'ERROR')}));
            }else if(action==='reset_storage_acl'){
              setGuidanceNote(t('doctorResetStorageAclDone'));
            }
          }else{
            const detailMsg=pickMsg(data);
            setFixError(detailMsg||fill(t('doctorFixFailed'),{code:String(data?.error||'ERROR')}));
          }
        }catch{
          if(doctorSeqRef.current===seq){setPendingConfirmFix(null);setFixError(fill(t('doctorFixFailed'),{code:'NETWORK_ERROR'}));}
        }finally{
          if(doctorSeqRef.current===seq)setFixing('');
        }
      };
      const requestFix=(layer,fix)=>{
        if(!fix?.action)return;
        if(fix.requiresConfirm){
          setFixError('');setGuidanceNote('');
          setPendingConfirmFix({layerId:layer.id,layerIndex:layer.index,fix});
          return;
        }
        void runFix(layer,fix);
      };
      const copySummary=async()=>{
        const gen=copyFeedbackGenRef.current;
        const ok=await copyPlainText(buildTroubleshootSummary({doctorReport:report}));
        if(ok&&copyFeedbackGenRef.current===gen){
          if(summaryCopyTimerRef.current)clearTimeout(summaryCopyTimerRef.current);
          setSummaryCopied(true);
          summaryCopyTimerRef.current=setTimeout(()=>{summaryCopyTimerRef.current=null;setSummaryCopied(false);},1800);
        }
      };
      const copyWslConfig=async()=>{
        if(!wsl2Snippet)return;
        const gen=copyFeedbackGenRef.current;
        const ok=await copyPlainText(wsl2Snippet);
        if(ok&&copyFeedbackGenRef.current===gen){
          if(wslCopyTimerRef.current)clearTimeout(wslCopyTimerRef.current);
          setWslSnippetCopied(true);
          wslCopyTimerRef.current=setTimeout(()=>{wslCopyTimerRef.current=null;setWslSnippetCopied(false);},1800);
        }
      };
      const summaryText=!reportHasIssues
        ?checkedSummary
        :issueSummaryText;
      const askPromptFor=key=>(typeof key==='string'&&Object.prototype.hasOwnProperty.call(DOCTOR_ASK_DSH_PROMPT_KEYS,key)?(t(key)||''):'');
      const fixLabelFor=labelKey=>{
        const known={doctorRestoreControlDir:1,doctorRestartBridge:1,doctorFixNativeHost:1,doctorResetStorageAcl:1,doctorRegisterCustom:1,doctorOpenExtGuide:1,doctorOpenStore:1,doctorUpgradeExt:1,doctorEvictDeadBrowser:1,doctorProbeTarget:1};
        return known[labelKey]?t(labelKey):t('doctorFixBtn');
      };
      const confirmTextFor=confirmKey=>{
        const known={doctorResetStorageAclConfirm:1,doctorResetStorageAclConfirmUnresolved:1};
        return known[confirmKey]?t(confirmKey):t('doctorResetStorageAclConfirm');
      };
      const confirmBtnFor=btnKey=>{
        const known={doctorResetStorageAclConfirmBtn:1};
        return known[btnKey]?t(btnKey):t('doctorResetStorageAclConfirmBtn');
      };
      const kvSep=t('kvSep');
      const wsl2Meta=wsl2?(DOCTOR_STATUS_META[wsl2.status]??DOCTOR_STATUS_META.ok):null;
      const wsl2NetText=t(wsl2NetMode==='mirrored'?'doctorWsl2NetMirrored':wsl2NetMode==='nat'?'doctorWsl2NetNat':'doctorWsl2NetUnknown');
      const wsl2WslgText=wsl2WslgOk?(t('doctorWsl2WslgOk')+(wsl2Facts.wslg?.kind?' ('+wsl2Facts.wslg.kind+')':'')):t('doctorWsl2WslgOff');
      const showAllItems=compact||Boolean(initialReport)||showAll||!reportHasIssues;
      const visibleLayers=showAllItems?report.layers:(reportHasIssues?problemLayers:[]);
      const showWsl2Card=Boolean(wsl2&&(showAllItems||wsl2HasIssue));
      const hiddenHealthyCount=(report.layers.length-problemLayers.length)+(wsl2&&!wsl2HasIssue?1:0);
      const hasBody=visibleLayers.length>0||showWsl2Card;
      const summaryState=loading?'checking':reportHasIssues
        ?(counts.error||wsl2?.status==='error'?'error':'warning')
        :readyState;
      return h('div',{role:'region',className:compact?'wcu-doctor-inline':'wcu-region wcu-doctor-card','data-wincu-doctor':report.overall||'ok','data-expanded':hasBody?'true':'false','data-show-all':showAllItems?'true':'false','aria-label':t(settings?'autoDetect':'doctorTitle')},
        compact&&h('style',null,inlineWidgetCss),
        h('div',{className:'wcu-doctor-head'},
          h('span',{className:'wcu-region-title'},t(settings?'autoDetect':'doctorTitle')),
          h('span',{className:'wcu-doctor-summary','data-wincu-doctor-summary':true},settings&&checkDot(summaryState),summaryText),
          h('div',{className:'wcu-doctor-tools'},
            actionButton({compact:true,'data-wincu-doctor-copy-summary':true,'data-copied':summaryCopied?'true':undefined,onClick:()=>{void copySummary();}},t(summaryCopied?'copied':'doctorCopySummary')),
            actionButton({compact:true,'data-wincu-doctor-recheck':true,disabled:loading||Boolean(fixing),onClick:recheck},t(loading?'doctorChecking':settings?'recheckConnection':'doctorRecheck')),
            !compact&&!initialReport&&reportHasIssues&&hiddenHealthyCount>0&&actionButton({compact:true,'data-wincu-doctor-toggle':true,'aria-expanded':showAll,onClick:()=>{setPendingConfirmFix(null);setShowAll(v=>!v);}},t(showAll?'doctorIssuesOnly':'doctorShowAll')),
            !compact&&!initialReport&&actionButton({compact:true,'data-wincu-doctor-close':true,'aria-expanded':true,onClick:()=>{
              setPendingConfirmFix(null);
              if(reportHasIssues){collapsedSeverityRef.current=doctorSeverity(report);panelOpenPrefRef.current='collapsed';setPanelOpenPref('collapsed');}
              else{collapsedSeverityRef.current=null;panelOpenPrefRef.current=null;setPanelOpenPref(null);setShowAll(false);}
            }},t('doctorCollapse')))),
        hasBody&&h('div',{className:'wcu-doctor-list'},
          ...visibleLayers.map(layer=>{
            const displayStatus=!isDoctorLayerIssue(layer)?'ok':layer.status;
            const meta=DOCTOR_STATUS_META[displayStatus]??DOCTOR_STATUS_META.ok;
            const askPrompt=askPromptFor(layer.askDshPromptKey);
            const detailText=String(layer.summary||'')+(layer.detail?' · '+layer.detail:'');
            const activeConfirmFix=pendingConfirmFix&&pendingConfirmFix.layerId===layer.id
              &&[layer.fix,layer.secondaryFix].find(f=>f&&f.action===pendingConfirmFix.fix?.action&&f.requiresConfirm)
              ?pendingConfirmFix.fix:null;
            const orderedFixes=(layer.secondaryFix?.action==='reset_storage_acl'
              ?[layer.secondaryFix,layer.fix]
              :[layer.fix,layer.secondaryFix]).filter(f=>f?.action);
            return h('div',{key:layer.id,className:'wcu-doctor-layer','data-wincu-doctor-layer':layer.id,'data-status':displayStatus},
              h('div',{className:'wcu-doctor-layer-row'},
                h('span',{className:'wcu-doctor-badge','data-status':displayStatus},h('span',{'aria-hidden':true},meta.icon),' ',t(meta.key)),
                h('span',{className:'wcu-doctor-name'},t(DOCTOR_LAYER_LABEL_KEYS[layer.id]||'doctorLayer1')),
                h('div',{className:'wcu-doctor-layer-actions'},
                  ...orderedFixes.map(fixItem=>h('button',{key:fixItem.action,type:'button',className:'wcu-small','data-wincu-doctor-fix':fixItem.action,'aria-expanded':fixItem.requiresConfirm?(activeConfirmFix?.action===fixItem.action?'true':'false'):undefined,disabled:Boolean(fixing)||loading,onClick:()=>{requestFix(layer,fixItem);}},fixing===fixItem.action?t('doctorFixing'):fixLabelFor(fixItem.labelKey))),
                  askPrompt&&h(CopyLink,{text:askPrompt,label:'doctorAskDshBtn',t,resetKey:refreshSeq,className:'wcu-small','data-wincu-doctor-ask-dsh':layer.id}))),
              h('p',{className:'wcu-doctor-detail',title:detailText||undefined},detailText),
              activeConfirmFix&&h('div',{className:'wcu-doctor-confirm-box','data-wincu-doctor-confirm-box':activeConfirmFix.action,role:'group'},
                h('p',{className:'wcu-doctor-confirm-text'},confirmTextFor(activeConfirmFix.confirmKey)),
                h('div',{className:'wcu-doctor-confirm-actions'},
                  h('button',{type:'button',className:'wcu-small wcu-doctor-confirm-btn','data-wincu-doctor-confirm-fix':activeConfirmFix.action,disabled:Boolean(fixing)||loading,onClick:()=>{void runFix(layer,activeConfirmFix,{confirmed:true});}},fixing===activeConfirmFix.action?t('doctorFixing'):confirmBtnFor(activeConfirmFix.confirmBtnKey)),
                  h('button',{type:'button',className:'wcu-small','data-wincu-doctor-cancel-fix':activeConfirmFix.action,disabled:Boolean(fixing)||loading,onClick:()=>{setPendingConfirmFix(null);}},t('doctorResetStorageAclCancel')))));
          }),
          showWsl2Card&&h('div',{className:'wcu-doctor-wsl2','data-wincu-doctor-wsl2':wsl2.status||'ok','data-status':wsl2.status||'ok','data-networking':wsl2NetMode},
            h('div',{className:'wcu-doctor-layer-row'},
              h('span',{className:'wcu-doctor-badge','data-status':wsl2.status||'ok'},h('span',{'aria-hidden':true},wsl2Meta.icon),' ',t(wsl2Meta.key)),
              h('span',{className:'wcu-doctor-name'},t('doctorWsl2Title')),
              wsl2Facts.distro&&h('span',{className:'wcu-tag'},wsl2Facts.distro)),
            wsl2.summary&&h('p',{className:'wcu-doctor-detail',title:wsl2.summary},wsl2.summary),
            h('div',{className:'wcu-wsl2-meta'},
              h('span',{className:'wcu-wsl2-chip','data-wincu-wsl2-networking':wsl2NetMode,'data-tone':wsl2NetMode==='mirrored'?'ok':'warn'},t('doctorWsl2NetLabel'),kvSep,wsl2NetText),
              h('span',{className:'wcu-wsl2-chip','data-wincu-wsl2-wslg':wsl2WslgOk?'ok':'unavailable','data-tone':wsl2WslgOk?'ok':'warn'},t('doctorWsl2WslgLabel'),kvSep,wsl2WslgText)),
            wsl2Snippet&&h('div',{className:'wcu-wsl2-snippet','data-wincu-wsl2-config':true},
              h('div',{className:'wcu-wsl2-snippet-head'},
                h('span',null,t('doctorWsl2ConfigTitle')),
                h('button',{type:'button',className:'wcu-small','data-wincu-wsl2-copy-config':true,'data-copied':wslSnippetCopied?'true':undefined,onClick:()=>{void copyWslConfig();}},t(wslSnippetCopied?'copied':'copy'))),
              h('pre',null,h('code',null,wsl2Snippet)),
              h('p',{className:'wcu-wsl2-note'},t('doctorWsl2ApplyNote'))),
            h('p',{className:'wcu-wsl2-note','data-wincu-wsl2-pipe-boundary':true,title:wsl2PipeBoundary||undefined},t('doctorWsl2PipeBoundary')))),
        guidanceNote&&h('p',{role:'status',className:'wcu-doctor-detail','data-wincu-doctor-guidance':'true','data-wincu-doctor-ext-action':extActionKind||undefined},guidanceNote),
        fixError&&h('p',{role:'status',className:'wcu-wf-err','data-tone':'error','data-wincu-doctor-error':true},fixError));
    }

    // Shared WorkflowRunDialog: mints zero-plaintext valuesRef via POST /api/workflows.
    function WorkflowRunDialog({t,workflow,initialDetail=null,onClose,onRunPrompt}){
      const ref=React.useRef(null),closeRef=React.useRef(onClose),prevFocusRef=React.useRef(null),lastSyncRef=React.useRef({name:workflow?.name??'',initialDetail,reloadSeq:0});closeRef.current=onClose;
      const needsFetch=!initialDetail&&Boolean(workflow?.name)&&typeof fetch==='function';
      const [detail,setDetail]=React.useState(initialDetail);
      const [detailLoading,setDetailLoading]=React.useState(needsFetch);
      const [detailError,setDetailError]=React.useState('');
      const [reloadSeq,setReloadSeq]=React.useState(0);
      const [values,setValues]=React.useState({});
      const [showOptionalParams,setShowOptionalParams]=React.useState(false);
      const [minting,setMinting]=React.useState(false);
      const [issued,setIssued]=React.useState(null);
      const [sending,setSending]=React.useState(false);
      const [sendNotice,setSendNotice]=React.useState(null);
      const [error,setError]=React.useState('');
      React.useEffect(()=>{
        if(typeof document!=='undefined')prevFocusRef.current=document.activeElement||null;
        const node=ref.current;if(!node)return;
        const onClosed=()=>{
          const prev=prevFocusRef.current;prevFocusRef.current=null;
          if(prev&&typeof prev.focus==='function'){try{prev.focus({preventScroll:true});}catch{}}
          closeRef.current?.();
        };
        node.addEventListener('close',onClosed);
        try{if(!node.open&&typeof node.showModal==='function')node.showModal();else node.setAttribute('open','');}catch{node.setAttribute('open','');}
        return ()=>node.removeEventListener('close',onClosed);
      },[]);
      React.useEffect(()=>{
        const wfName=workflow?.name??'';
        const prev=lastSyncRef.current;
        const changed=prev.name!==wfName||!Object.is(prev.initialDetail,initialDetail)||prev.reloadSeq!==reloadSeq;
        if(changed){
          lastSyncRef.current={name:wfName,initialDetail,reloadSeq};
          setValues(cur=>Object.keys(cur).length?{}:cur);
          setShowOptionalParams(cur=>cur?false:cur);
          setIssued(cur=>cur===null?cur:null);
          setError(cur=>cur===''?cur:'');
          setSendNotice(cur=>cur===null?cur:null);
          if(!initialDetail)setDetail(cur=>cur===null?cur:null);
        }
        if(initialDetail){setDetail(cur=>Object.is(cur,initialDetail)?cur:initialDetail);setDetailLoading(cur=>cur?false:cur);setDetailError(cur=>cur?'':cur);return;}
        if(!wfName||typeof fetch!=='function'){setDetailLoading(cur=>cur?false:cur);return;}
        let cancelled=false;
        setDetailLoading(cur=>cur?cur:true);setDetailError(cur=>cur?'':cur);
        requestJson(WORKFLOWS_ROUTE+'?op=detail&name='+encodeURIComponent(wfName),{headers:{'x-wcu-request':'1'},timeoutMs:10000})
          .then(({ok,data})=>{
            if(cancelled)return;
            if(ok&&data?.ok){setDetail(data);setDetailError('');}
            else setDetailError(t('wfRunLoadFailed'));
          })
          .catch(()=>{if(!cancelled)setDetailError(t('wfRunLoadFailed'));})
          .finally(()=>{if(!cancelled)setDetailLoading(false);});
        return ()=>{cancelled=true;};
      },[workflow?.name,initialDetail,reloadSeq]);
      const dismiss=()=>{
        const node=ref.current;
        if(node&&typeof node.close==='function'&&node.open){node.close();return;}
        const prev=prevFocusRef.current;prevFocusRef.current=null;
        if(prev&&typeof prev.focus==='function'){try{prev.focus({preventScroll:true});}catch{}}
        closeRef.current?.();
      };
      const wfDef=detail?.workflow??workflow??{};
      const digest=String(detail?.digest??workflow?.digest??'');
      const params=Array.isArray(wfDef.parameters)?wfDef.parameters:[];
      const nonSensitiveParams=params.filter(p=>p&&p.key&&p.sensitive!==true);
      const sensitiveParams=params.filter(p=>p&&p.key&&p.sensitive===true);
      const hasZeroRequiredParams=nonSensitiveParams.every(p=>p.required===false);
      const hasRequiredDefaults=nonSensitiveParams.some(p=>p.required!==false)&&nonSensitiveParams.every(p=>p.required===false||(p.default!==undefined&&String(p.default).trim()!==''));
      const canOneClickRun=!detailLoading&&!detailError&&(params.length===0||hasZeroRequiredParams||hasRequiredDefaults);
      const kvSep=t('kvSep');
      const targetDisplay=wfDef.target?.origin||workflow?.origin||wfDef.appLabel||workflow?.appLabel||t(wfDef.version===2?'workflowBrowserTarget':'workflowDesktopTarget');
      const stepCount=Array.isArray(wfDef.steps)?wfDef.steps.length:Number(workflow?.stepCount??0);
      const defaultSummaryParts=nonSensitiveParams.map(p=>{
        const raw=values[p.key]??(p.default!==undefined?String(p.default):'');
        const trimmed=String(raw??'').trim();
        return trimmed?(p.displayLabel||p.key)+kvSep+trimmed:'';
      }).filter(Boolean);
      const mintValuesRef=async()=>{
        if(detailLoading||minting)return null;
        const missingRequired=[];
        const safeValues={};
        for(const p of params){
          if(p?.sensitive===true||!p?.key)continue;
          const raw=values[p.key]??(p.default!==undefined?String(p.default):'');
          const trimmed=String(raw??'').trim();
          if(p.required!==false&&!trimmed){missingRequired.push(p.displayLabel||p.key);continue;}
          if(typeof raw==='string'&&raw!=='')safeValues[p.key]=raw;
        }
        if(missingRequired.length>0){
          setError(fill(t('wfRunRequiredMissing'),{fields:missingRequired.join(', ')}));
          return null;
        }
        setMinting(true);setError('');setIssued(null);setSendNotice(null);
        try{
          const {ok,status,data}=await requestJson(WORKFLOWS_ROUTE,{method:'POST',body:{op:'workflow-values-ref',name:wfDef.name||workflow.name,digest,values:safeValues},headers:{'x-wcu-request':'1'},timeoutMs:15000});
          if(!ok||!data?.ok){
            const help=humanizeError(data?.error,t);
            setError(help?help.summary:t(status===409||data?.error==='WORKFLOW_CONFLICT'?'workflowConflictError':'workflowActionError'));
            return null;
          }
          setIssued(data);
          return data;
        }catch{setError(t('workflowActionError'));return null;}
        finally{setMinting(false);}
      };
      const dispatchTriggerPrompt=async targetIssued=>{
        if(!targetIssued?.triggerPrompt||sending)return false;
        setSending(true);setSendNotice(null);
        try{
          const res=await sendPromptToHostChat(targetIssued.triggerPrompt,{onRunPrompt,issued:targetIssued,copyFallback:true});
          if(res.ok){
            setSendNotice({tone:'success',kind:'sent',text:t('wfRunSendDone')});
            dismiss();
            return true;
          }
          if(res.copied){
            setSendNotice({tone:'warning',kind:'fallback-copied',text:t('wfRunSendFallbackCopied')});
          }else{
            setSendNotice({tone:'error',kind:'fallback-failed',text:t('wfRunSendFallbackFailed')});
          }
          return false;
        }finally{
          setSending(false);
        }
      };
      const mint=async()=>{await mintValuesRef();};
      const sendNow=async()=>{await dispatchTriggerPrompt(issued);};
      const runOneClick=async()=>{
        if(minting||sending||detailLoading||detailError)return;
        const data=issued||await mintValuesRef();
        if(data)await dispatchTriggerPrompt(data);
      };
      const onDialogKeyDown=e=>{
        if(e.key==='Tab')e.stopPropagation();
        if(e.key==='Escape'){e.preventDefault();e.stopPropagation();dismiss();}
      };
      const hasRisky=Boolean(wfDef.hasRiskySteps||workflow?.hasRiskySteps);
      const showParamInputs=!canOneClickRun||showOptionalParams;
      const renderParamField=p=>{
        const enumOpts=Array.isArray(p.enum)&&p.enum.length>0?p.enum:null;
        const isRequired=p.required!==false;
        const fieldVal=values[p.key]??(p.default!==undefined?String(p.default):'');
        const selectVal=enumOpts&&isRequired&&!String(fieldVal).trim()?'':fieldVal;
        const hasEmptyEnumOpt=Boolean(enumOpts&&enumOpts.some(opt=>String(opt)===''));
        const showRequiredPlaceholder=Boolean(enumOpts&&isRequired&&selectVal===''&&!hasEmptyEnumOpt);
        const updateVal=nextVal=>{setValues(cur=>({...cur,[p.key]:nextVal}));setIssued(null);if(error)setError('');setSendNotice(null);};
        return h('div',{key:p.key,className:'wcu-wf-form-field'},
          h('label',{htmlFor:'wcu-wf-param-'+p.key},p.displayLabel||p.key,isRequired?' *':''),
          enumOpts
            ?h('select',{id:'wcu-wf-param-'+p.key,className:'wcu-control','data-wincu-wf-param':p.key,value:selectVal,disabled:minting||sending,required:isRequired,'aria-required':isRequired?'true':undefined,onChange:e=>updateVal(e.target.value)},
              !isRequired&&!hasEmptyEnumOpt&&h('option',{key:'__wcu_empty__',value:''},'—'),
              showRequiredPlaceholder&&h('option',{key:'__wcu_placeholder__',value:'',disabled:true},'—'),
              ...enumOpts.map(opt=>h('option',{key:String(opt),value:String(opt)},String(opt))))
            :h('input',{id:'wcu-wf-param-'+p.key,type:'text',className:'wcu-control','data-wincu-wf-param':p.key,value:fieldVal,disabled:minting||sending,required:isRequired,'aria-required':isRequired?'true':undefined,placeholder:p.description||p.key,onChange:e=>updateVal(e.target.value),onKeyDown:e=>{if(e.key==='Enter'&&!isImeKeyEvent(e)){e.preventDefault();void (canOneClickRun?runOneClick():mint());}}}));
      };
      return h('dialog',{ref,className:'wcu-dialog wcu-wf-dialog','aria-labelledby':'wcu-wf-run-title','data-wincu-wf-run-dialog':workflow?.name||'','data-one-click':canOneClickRun?'true':undefined,onKeyDown:onDialogKeyDown,onClick:e=>{if(e.target===ref.current)dismiss();}},
        h('style',null,inlineWidgetCss),
        h('p',{id:'wcu-wf-run-title',className:'wcu-dialog-title'},fill(t('wfRunDialogTitle'),{name:wfDef.name||workflow?.name||''})),
        h('div',{className:'wcu-wf-target-summary','data-wincu-wf-target-summary':'true'},
          h('div',{className:'wcu-wf-target-meta'},
            h('strong',null,t('wfRunTargetLabel')+kvSep),
            h('span',null,targetDisplay),
            stepCount>0&&h('span',null,'· '+fill(t('workflowSteps'),{steps:stepCount}))),
          !detailLoading&&!detailError&&canOneClickRun&&h('div',{style:{marginTop:'4px'}},
            nonSensitiveParams.length===0?t('wfRunZeroParamSummary'):hasRequiredDefaults?t('wfRunDefaultsReadySummary'):t('wfRunOptionalOnlySummary')),
          !detailLoading&&!detailError&&canOneClickRun&&defaultSummaryParts.length>0&&h('div',{className:'wcu-wf-defaults-list','data-wincu-wf-defaults-summary':'true'},defaultSummaryParts.join(' · '))),
        hasRisky&&h('p',{className:'wcu-dialog-detail','data-tone':'warning','data-wincu-wf-irreversible-note':true},t('wfRunIrreversibleNote')),
        detailLoading&&h('p',{className:'wcu-dialog-body',role:'status','data-wincu-wf-loading':'true'},t('wfRunLoading')),
        !detailLoading&&detailError&&h('div',{className:'wcu-dialog-body'},
          h('p',{className:'wcu-wf-err','data-tone':'error',role:'status','data-wincu-wf-load-error':'true'},detailError),
          h('button',{type:'button',className:'wcu-small','data-wincu-wf-retry-load':true,onClick:()=>setReloadSeq(n=>n+1)},t('wfRunRetryLoad'))),
        !detailLoading&&!detailError&&sensitiveParams.map(p=>h('div',{key:p.key,className:'wcu-wf-form-field'},
          h('label',null,p.displayLabel||p.key,p.required!==false?' *':''),
          h('p',{className:'wcu-dialog-detail','data-wincu-wf-param-sensitive':p.key},t('wfRunSensitiveNote')))),
        !detailLoading&&!detailError&&canOneClickRun&&nonSensitiveParams.length>0&&h('div',{className:'wcu-wf-toggle-params'},
          h('button',{type:'button',className:'wcu-small','data-wincu-wf-toggle-params':true,'aria-expanded':showOptionalParams,onClick:()=>setShowOptionalParams(v=>!v)},t(showOptionalParams?'wfRunHideParams':'wfRunShowParams'))),
        !detailLoading&&!detailError&&showParamInputs&&nonSensitiveParams.map(renderParamField),
        error&&h('p',{role:'status',className:'wcu-wf-err','data-tone':'error'},error),
        issued&&h('div',{className:'wcu-wf-prompt-box','data-wincu-wf-issued':issued.valuesRef},
          h('div',null,fill(t('wfRunReadyNote'),{ref:issued.valuesRef})),
          h('code',{'data-wincu-wf-trigger-prompt':true},issued.triggerPrompt),
          h('div',{className:'wcu-dialog-actions',style:{marginTop:'8px'}},
            h(CopyLink,{text:issued.triggerPrompt,label:'wfRunCopyPrompt',t,className:'wcu-small','data-wincu-wf-copy-prompt':true}),
            actionButton({primary:true,'data-wincu-wf-send-now':true,'data-wincu-wf-trigger-now':true,disabled:sending,onClick:()=>{void sendNow();}},t(sending?'wfRunSending':'wfRunSendNow'))),
          sendNotice&&h('p',{role:'status',className:'wcu-wf-send-status','data-tone':sendNotice.tone,'data-wincu-wf-send-status':sendNotice.kind},sendNotice.text)),
        h('div',{className:'wcu-dialog-actions'},
          actionButton({onClick:dismiss},t('wfRunClose')),
          canOneClickRun
            ?h(React.Fragment,null,
              actionButton({'data-wincu-wf-mint':true,disabled:minting||sending||detailLoading||Boolean(detailError),onClick:()=>{void mint();}},t(minting?'wfRunMinting':'wfRunPrepareOnlyBtn')),
              actionButton({primary:true,'data-wincu-wf-quick-run':true,disabled:minting||sending||detailLoading||Boolean(detailError),onClick:()=>{void runOneClick();}},t(minting||sending?'wfRunRunningNow':'wfRunDirectBtn')))
            :actionButton({primary:!issued,'data-wincu-wf-mint':true,disabled:minting||detailLoading||Boolean(detailError),onClick:()=>{void mint();}},t(minting?'wfRunMinting':'wfRunMintBtn'))));
    }

    // Global Quick Command Palette (Ctrl+Shift+K): renders null when closed so
    // the 6-section SettingsCard DOM layout stays 100% unchanged.
    const OPEN_PALETTE_EVENT='wcu:open-quick-palette';
    // A support contact can give one person or a group an expiring opt-in
    // code. It never selects an account and is never attached to a request.
    const AUDIENCE_KEY='dsh-computer-use-win.notice-code.v1';
    function noticeAudience(){
      try{
        const saved=JSON.parse(localStorage.getItem(AUDIENCE_KEY));
        if(saved&&typeof saved.id==='string'&&typeof saved.digest==='string'&&/^[0-9a-f]{64}$/.test(saved.digest)&&Number.isFinite(saved.until)){
          if(saved.until>Date.now())return saved;
          localStorage.removeItem(AUDIENCE_KEY);
        }
      }catch{}
      return null;
    }
    function noticeCommand(input,t,onToast){
      const code=input.trim().toLowerCase();
      const joining=/^cuwin-([a-z0-9][a-z0-9-]{0,47})-[a-f0-9]{32}$/.exec(code);
      if(!joining&&(!['接收码','notice code','停用接收码','remove notice code'].includes(code)||!noticeAudience()))return null;
      return {id:'notice-code',kind:'command',badge:t('cmdPaletteBadgeCommand'),
        title:t(joining?'releaseJoin':'releaseLeave'),desc:t(joining?'releaseJoinHint':'releaseLeaveHint'),
        run:async()=>{
          try{
            if(joining){
              const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(code));
              const digest=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
              localStorage.setItem(AUDIENCE_KEY,JSON.stringify({id:joining[1],digest,until:Date.now()+30*86400000}));
              if(noticeAudience()?.digest!==digest)throw Error();
            }else localStorage.removeItem(AUDIENCE_KEY);
            updateStore.set({});
            onToast?.({tone:'success',text:t(joining?'releaseJoined':'releaseLeft')},3000);
          }catch{onToast?.({tone:'error',text:t('releaseCodeFailed')},4000);}
        }};
    }
    function QuickCommandPalette({t,onToast,onLaunchWorkflow,onOpenWorkflows,recording=false,initialOpen=false}){
      const [open,setOpen]=React.useState(Boolean(initialOpen));
      const [query,setQuery]=React.useState('');
      const [activeIndex,setActiveIndex]=React.useState(0);
      const [workflows,setWorkflows]=React.useState([]);
      const [wfLoading,setWfLoading]=React.useState(false);
      const [wfLoadError,setWfLoadError]=React.useState(false);
      const [runningId,setRunningId]=React.useState('');
      const dialogRef=React.useRef(null);
      const inputRef=React.useRef(null);
      const listRef=React.useRef(null);
      const prevFocusRef=React.useRef(null);
      const openRef=React.useRef(open);openRef.current=open;
      const recordingRef=React.useRef(recording);recordingRef.current=recording;
      const imeComposingRef=React.useRef(false);
      const lastCompEndRef=React.useRef(0);
      const handoffSnap=React.useSyncExternalStore(handoffClientStore.subscribe,handoffClientStore.getSnapshot,handoffClientStore.getSnapshot);
      const activeHandoff=handoffSnap?.active&&handoffSnap.active.handoffId?handoffSnap.active:null;
      const hasPrivacyCurtainOnly=!activeHandoff&&Boolean(handoffSnap?.privacyCurtain);
      const hasResumableHandoff=Boolean(activeHandoff);

      const loadSavedWorkflows=React.useCallback(async()=>{
        if(typeof fetch!=='function')return;
        setWfLoading(true);
        setWfLoadError(false);
        try{
          const res=await requestJson(WORKFLOWS_ROUTE+'?op=list',{headers:{'x-wcu-request':'1'},timeoutMs:10000});
          if(res?.ok&&res.data?.ok&&Array.isArray(res.data.workflows)){
            setWorkflows(res.data.workflows.filter(wf=>wf&&wf.name&&!wf.disabled));
            setWfLoadError(false);
          }else{
            setWfLoadError(true);
          }
        }catch{
          setWfLoadError(true);
        }finally{
          setWfLoading(false);
        }
      },[]);

      const restoreFocus=React.useCallback(()=>{
        const prev=prevFocusRef.current;
        prevFocusRef.current=null;
        if(prev&&typeof prev.focus==='function'){
          try{prev.focus();}catch{}
        }
      },[]);

      const openPalette=React.useCallback(()=>{
        if(typeof document!=='undefined'){
          const openDialog=document.querySelector?.('dialog[open]');
          if(openDialog&&openDialog!==dialogRef.current)return;
          prevFocusRef.current=document.activeElement||null;
        }
        setQuery('');
        setActiveIndex(0);
        setOpen(true);
      },[]);

      const closePalette=React.useCallback(()=>{
        const node=dialogRef.current;
        if(node&&typeof node.close==='function'&&node.open){
          try{node.close();}catch{}
        }
        setOpen(false);
        setQuery('');
        setActiveIndex(0);
        restoreFocus();
      },[restoreFocus]);

      React.useEffect(()=>{
        if(typeof window==='undefined'||typeof window.addEventListener!=='function')return undefined;
        const onGlobalKeydown=event=>{
          if(recordingRef.current)return;
          if(isQuickPaletteShortcut(event)){
            event.preventDefault?.();
            event.stopPropagation?.();
            if(openRef.current)closePalette();
            else openPalette();
          }
        };
        const onOpenEvent=()=>{if(!openRef.current)openPalette();};
        window.addEventListener('keydown',onGlobalKeydown,true);
        window.addEventListener(OPEN_PALETTE_EVENT,onOpenEvent);
        return ()=>{
          window.removeEventListener('keydown',onGlobalKeydown,true);
          window.removeEventListener(OPEN_PALETTE_EVENT,onOpenEvent);
        };
      },[openPalette,closePalette]);

      React.useEffect(()=>{
        if(!open)return undefined;
        void loadSavedWorkflows();
        const node=dialogRef.current;
        const onClosed=()=>{
          setOpen(false);
          setQuery('');
          setActiveIndex(0);
          restoreFocus();
        };
        if(node){
          node.addEventListener('close',onClosed);
          try{if(!node.open&&typeof node.showModal==='function')node.showModal();else node.setAttribute('open','');}catch{node.setAttribute('open','');}
        }
        const focusTimer=setTimeout(()=>{try{inputRef.current?.focus?.();}catch{}},0);
        return ()=>{
          clearTimeout(focusTimer);
          if(node)node.removeEventListener('close',onClosed);
        };
      },[open,loadSavedWorkflows,restoreFocus]);

      const commands=React.useMemo(()=>{
        const list=[
          {
            id:'run-doctor',
            kind:'command',
            badge:t('cmdPaletteBadgeCommand'),
            title:t('cmdPaletteRunDoctor'),
            desc:t('cmdPaletteRunDoctorDesc'),
            keywords:'doctor health check diagnostic 连接 诊断 环境 检查 状态',
            run:async()=>{
              if(typeof window!=='undefined'&&typeof window.dispatchEvent==='function'&&typeof CustomEvent==='function'){
                try{window.dispatchEvent(new CustomEvent(DOCTOR_RUN_EVENT));}catch{}
              }
              onToast?.({tone:'success',text:t('cmdPaletteDoctorTriggered')},2500);
            }
          },
          {
            id:'pause-resume',
            kind:'command',
            badge:t('cmdPaletteBadgeCommand'),
            title:t(hasResumableHandoff?'cmdPaletteResume':'cmdPalettePause'),
            desc:t(hasResumableHandoff?'cmdPaletteResumeDesc':hasPrivacyCurtainOnly?'cmdPalettePrivacyCurtainOnly':'cmdPalettePauseDesc'),
            keywords:'pause resume automation handoff takeover 暂停 恢复 接管 自动化',
            run:async()=>{
              if(hasPrivacyCurtainOnly){
                await handoffClientStore.refresh({force:true});
                onToast?.({tone:'warning',text:t('cmdPalettePrivacyCurtainOnly')},3500);
                return;
              }
              const res=hasResumableHandoff
                ?await handoffClientStore.submitAction({
                  op:'complete',
                  handoffId:activeHandoff.handoffId,
                  revision:activeHandoff.revision,
                  sessionId:activeHandoff.sessionId||undefined,
                  source:'quick_palette'
                })
                :await handoffClientStore.submitAction({op:'pause',source:'quick_palette',reason:'user_palette_pause'});
              if(res?.ok){
                onToast?.({tone:'success',text:t(hasResumableHandoff?'cmdPaletteResumeDone':'cmdPalettePauseDone')},2500);
              }else{
                const help=humanizeError(res?.data?.error||res?.error,t);
                onToast?.({tone:'error',text:help?help.summary:t('cmdPaletteActionFailed')},4000);
              }
            }
          },
          {
            id:'export-turn-report',
            kind:'command',
            badge:t('cmdPaletteBadgeCommand'),
            title:t('cmdPaletteExportReport'),
            desc:t('cmdPaletteExportReportDesc'),
            keywords:'export latest turn report html 导出 回合 报告',
            run:async()=>{
              if(typeof fetch!=='function'){
                onToast?.({tone:'error',text:t('cmdPaletteReportFailed')},3500);
                return;
              }
              try{
                const res=await requestJson(TURN_REPORT_ROUTE,{method:'POST',headers:{'x-wcu-request':'1'},body:{format:'html',saveToDisk:true,openAfterSave:false},timeoutMs:30000});
                const code=String(res.data?.code||res.data?.error||'');
                const stepCount=res.data?.stepCount;
                const isEmptyTurn=code==='EMPTY_TURN_TIMELINE'||code==='NO_RECENT_TURN'||(stepCount!==undefined&&Number(stepCount)<=0);
                if(res.ok&&res.data?.ok&&!isEmptyTurn){
                  const file=String(res.data.fileName||res.data.filePath||'turn-report.html');
                  onToast?.({tone:'success',text:fill(t('cmdPaletteReportSaved'),{file})},3500);
                }else if(isEmptyTurn){
                  onToast?.({tone:'warning',text:t('cmdPaletteReportEmpty')},3500);
                }else{
                  const help=humanizeError(code,t);
                  onToast?.({tone:'error',text:help?help.summary:t('cmdPaletteReportFailed')},3500);
                }
              }catch{
                onToast?.({tone:'error',text:t('cmdPaletteReportFailed')},3500);
              }
            }
          },
          {
            id:'open-workflows',
            kind:'command',
            badge:t('cmdPaletteBadgeCommand'),
            title:t('cmdPaletteOpenWorkflows'),
            desc:t('cmdPaletteOpenWorkflowsDesc'),
            keywords:'open workflows recipes workbench 打开 工作流 配方 工作台',
            run:async()=>{
              if(typeof onOpenWorkflows==='function'){
                await onOpenWorkflows();
                return;
              }
              if(dispatchOpenWorkflowsEvent()||tryClickSettingsNavForWorkflows()){
                onToast?.({tone:'success',text:t('cmdPaletteWorkflowsOpened')},2500);
                return;
              }
              onToast?.({tone:'info',text:t('turnDraftSettingsHint')},4000);
            }
          }
        ];
        for(const wf of workflows){
          const meta=[wf.origin||wf.appLabel,fill(t('workflowSteps'),{steps:wf.stepCount??0})].filter(Boolean).join(' · ');
          list.push({
            id:'workflow:'+wf.name,
            kind:'workflow',
            badge:t('cmdPaletteBadgeWorkflow'),
            title:wf.name,
            desc:fill(t('cmdPaletteLaunchWfDesc'),{meta:meta||wf.name}),
            keywords:['workflow',wf.name,wf.origin,wf.appLabel,...(Array.isArray(wf.aliases)?wf.aliases:[]),'工作流 运行'].filter(Boolean).join(' '),
            run:async()=>{
              onLaunchWorkflow?.(wf);
            }
          });
        }
        return list;
      },[t,hasResumableHandoff,hasPrivacyCurtainOnly,activeHandoff,workflows,onToast,onLaunchWorkflow,onOpenWorkflows]);

      const filtered=React.useMemo(()=>{
        const command=noticeCommand(query,t,onToast);
        return command?[command]:filterQuickCommands(commands,query);
      },[commands,query,t,onToast]);
      const clampedIndex=filtered.length?Math.min(Math.max(0,activeIndex),filtered.length-1):0;

      React.useEffect(()=>{
        if(!open||!listRef.current||typeof listRef.current.querySelector!=='function')return;
        const selected=listRef.current.querySelector('[aria-selected="true"]');
        try{selected?.scrollIntoView?.({block:'nearest'});}catch{}
      },[open,clampedIndex]);

      const executeItem=async item=>{
        if(!item||runningId)return;
        setRunningId(item.id);
        closePalette();
        try{await item.run?.();}
        finally{setRunningId('');}
      };

      const handlePaletteKeyDown=e=>{
        if(imeComposingRef.current||isImeKeyEvent(e))return;
        if(e.key==='Enter'&&lastCompEndRef.current&&(Date.now()-lastCompEndRef.current)<=40)return;
        if(e.key==='Escape'){e.preventDefault();e.stopPropagation?.();closePalette();return;}
        if(e.key==='ArrowDown'){e.preventDefault();if(filtered.length)setActiveIndex(i=>(i+1)%filtered.length);return;}
        if(e.key==='ArrowUp'){e.preventDefault();if(filtered.length)setActiveIndex(i=>(i-1+filtered.length)%filtered.length);return;}
        if(e.key==='Home'&&e.target!==inputRef.current){e.preventDefault();if(filtered.length)setActiveIndex(0);return;}
        if(e.key==='End'&&e.target!==inputRef.current){e.preventDefault();if(filtered.length)setActiveIndex(filtered.length-1);return;}
        if(e.key==='Enter'){e.preventDefault();if(filtered[clampedIndex])void executeItem(filtered[clampedIndex]);}
      };

      if(!open)return null;
      const activeItem=filtered[clampedIndex];
      return h('dialog',{
        ref:dialogRef,
        className:'wcu-dialog wcu-palette-dialog',
        role:'dialog',
        'aria-modal':'true',
        'aria-labelledby':'wcu-cmd-palette-title',
        'data-wincu-cmd-palette':'true',
        onCancel:e=>{e.preventDefault();e.stopPropagation?.();closePalette();},
        onKeyDown:e=>{if(e.target!==inputRef.current)handlePaletteKeyDown(e);},
        onClick:e=>{if(e.target===dialogRef.current)closePalette();}
      },
        h('style',null,paletteStandaloneCss),
        h('div',{className:'wcu-palette-head'},
          h('p',{id:'wcu-cmd-palette-title',className:'wcu-palette-title'},t('cmdPaletteTitle')),
          actionButton({compact:true,'data-wincu-cmd-palette-close':true,onClick:closePalette},t('cmdPaletteClose'))),
        h('div',{className:'wcu-palette-search-wrap'},
          h('input',{
            ref:inputRef,
            type:'search',
            className:'wcu-palette-search',autoComplete:'off',spellCheck:false,
            role:'combobox',
            'aria-expanded':'true',
            'aria-controls':'wcu-cmd-palette-list',
            'aria-activedescendant':activeItem?'wcu-cmd-opt-'+activeItem.id:undefined,
            'aria-label':t('cmdPaletteSearchLabel'),
            'data-wincu-cmd-palette-input':'true',
            placeholder:t('cmdPaletteSearchPlaceholder'),
            value:query,
            onCompositionStart:()=>{imeComposingRef.current=true;},
            onCompositionEnd:()=>{imeComposingRef.current=false;lastCompEndRef.current=Date.now();},
            onChange:e=>{setQuery(e.target.value);setActiveIndex(0);},
            onKeyDown:handlePaletteKeyDown
          })),
        wfLoading&&workflows.length===0&&h('p',{className:'wcu-palette-empty',role:'status','data-wincu-cmd-palette-loading':'true'},t('cmdPaletteWorkflowsLoading')),
        wfLoadError&&h('p',{className:'wcu-palette-empty',role:'status','data-wincu-cmd-palette-error':'true'},t('cmdPaletteWorkflowsError')),
        filtered.length===0
          ?h('p',{className:'wcu-palette-empty',role:'status','data-wincu-cmd-palette-empty':'true'},t('cmdPaletteEmpty'))
          :h('ul',{ref:listRef,id:'wcu-cmd-palette-list',className:'wcu-palette-list',role:'listbox','aria-label':t('cmdPaletteTitle'),'data-wincu-cmd-palette-list':'true'},
            ...filtered.map((item,idx)=>{
              const selected=idx===clampedIndex;
              return h('li',{key:item.id,role:'presentation'},
                h('button',{
                  type:'button',
                  id:'wcu-cmd-opt-'+item.id,
                  role:'option',
                  'aria-selected':selected?'true':'false',
                  className:'wcu-palette-item',
                  'data-wincu-cmd-item':item.id,
                  'data-wincu-cmd-kind':item.kind,
                  onMouseEnter:()=>setActiveIndex(idx),
                  onClick:()=>{void executeItem(item);}
                },
                  h('span',{className:'wcu-palette-item-main'},
                    h('span',{className:'wcu-palette-item-title'},item.title),
                    h('span',{className:'wcu-palette-item-desc'},item.desc)),
                  h('span',{className:'wcu-tag','data-tone':item.kind==='workflow'?'accent':undefined},item.badge)));
            })),
        h('div',{className:'wcu-palette-foot'},
          h('span',null,t('cmdPaletteShortcutFooter')),
          h('kbd',null,'Ctrl+Shift+K')));
    }

    // Shared WorkflowImportDialog: local file / paste -> import-preview -> import-commit.
    function WorkflowImportDialog({t,onClose,onImported}){
      const ref=React.useRef(null),closeRef=React.useRef(onClose),prevFocusRef=React.useRef(null);closeRef.current=onClose;
      const [format,setFormat]=React.useState('devtools');
      const [rawText,setRawText]=React.useState('');
      const [preview,setPreview]=React.useState(null);
      const [name,setName]=React.useState('');
      const [aliasesText,setAliasesText]=React.useState('');
      const [replace,setReplace]=React.useState(false);
      const [busy,setBusy]=React.useState(false);
      const [error,setError]=React.useState('');
      React.useEffect(()=>{
        if(typeof document!=='undefined')prevFocusRef.current=document.activeElement||null;
        const node=ref.current;if(!node)return;
        const onClosed=()=>{
          const prev=prevFocusRef.current;prevFocusRef.current=null;
          if(prev&&typeof prev.focus==='function'){try{prev.focus({preventScroll:true});}catch{}}
          closeRef.current?.();
        };
        node.addEventListener('close',onClosed);
        try{if(!node.open&&typeof node.showModal==='function')node.showModal();else node.setAttribute('open','');}catch{node.setAttribute('open','');}
        return ()=>node.removeEventListener('close',onClosed);
      },[]);
      const dismiss=()=>{
        const node=ref.current;
        if(node&&typeof node.close==='function'&&node.open){node.close();return;}
        const prev=prevFocusRef.current;prevFocusRef.current=null;
        if(prev&&typeof prev.focus==='function'){try{prev.focus({preventScroll:true});}catch{}}
        closeRef.current?.();
      };
      const formatImportErr=(errCode,detail)=>{
        const help=humanizeError(errCode,t);
        if(help)return detail?help.reason+' ('+detail+')':help.summary;
        return detail||t('wfImportInvalidJson');
      };
      const onFile=async event=>{
        const file=event.target?.files?.[0];
        if(!file)return;
        try{
          const text=await file.text();
          setRawText(text);setPreview(null);setError('');
          try{const parsed=JSON.parse(text);if(parsed?.schemaVersion==='dsh-workflow-bundle/v1')setFormat('portable');}catch{}
        }catch{setError(t('wfImportInvalidJson'));}
      };
      const runPreview=async()=>{
        setError('');setPreview(null);
        let payload;
        try{payload=JSON.parse(rawText);}catch{setError(t('wfImportInvalidJson'));return;}
        setBusy(true);
        try{
          const {ok,data}=await requestJson(WORKFLOWS_ROUTE,{method:'POST',body:{op:'import-preview',format,payload},headers:{'x-wcu-request':'1'},timeoutMs:15000});
          if(!ok||!data?.ok){setError(formatImportErr(data?.error,data?.detail));return;}
          setPreview(data);
          setName(String(data.summary?.title||data.summary?.name||''));
          const existingAliases=Array.isArray(data.summary?.aliases)?data.summary.aliases:(Array.isArray(data.aliases)?data.aliases:[]);
          setAliasesText(existingAliases.join(', '));
          setReplace(false);
        }catch{setError(t('workflowActionError'));}
        finally{setBusy(false);}
      };
      const runCommit=async()=>{
        if(!preview?.previewToken)return;
        setBusy(true);setError('');
        const aliases=aliasesText.split(/[,，\n]/).map(s=>s.trim()).filter(Boolean);
        try{
          const body={op:'import-commit',previewToken:preview.previewToken,...(name.trim()?{name:name.trim()}:{}),...(aliases.length?{aliases}:{}),replace};
          const {ok,status,data}=await requestJson(WORKFLOWS_ROUTE,{method:'POST',body,headers:{'x-wcu-request':'1'},timeoutMs:15000});
          if(!ok||!data?.ok){
            if(status===409||data?.error==='TEST_CASE_EXISTS')setPreview(cur=>cur?{...cur,permissions:{...(cur.permissions||{}),nameConflict:true}}:cur);
            setError(formatImportErr(data?.error,data?.detail));
            return;
          }
          onImported?.(data);
          dismiss();
        }catch{setError(t('workflowActionError'));}
        finally{setBusy(false);}
      };
      const perms=preview?.permissions;
      const kvSep=t('kvSep');
      return h('dialog',{ref,className:'wcu-dialog wcu-wf-dialog','aria-labelledby':'wcu-wf-import-title','data-wincu-wf-import-dialog':true,
        onKeyDown:e=>{if(e.key==='Tab')e.stopPropagation();if(e.key==='Escape'){e.preventDefault();e.stopPropagation();dismiss();}},
        onClick:e=>{if(e.target===ref.current)dismiss();}},
        h('style',null,inlineWidgetCss),
        h('p',{id:'wcu-wf-import-title',className:'wcu-dialog-title'},t('wfImportDialogTitle')),
        h('div',{className:'wcu-wf-form-field'},
          h('div',{className:'wcu-segment',role:'radiogroup'},
            h('label',null,h('input',{type:'radio',name:'wcu-import-fmt',value:'devtools',checked:format==='devtools',onChange:()=>{setFormat('devtools');setPreview(null);}}),t('wfImportFormatDevtools')),
            h('label',null,h('input',{type:'radio',name:'wcu-import-fmt',value:'portable',checked:format==='portable',onChange:()=>{setFormat('portable');setPreview(null);}}),t('wfImportFormatPortable')))),
        h('div',{className:'wcu-wf-form-field'},
          h('label',{htmlFor:'wcu-wf-import-file'},t('wfImportFileLabel')),
          h('input',{id:'wcu-wf-import-file',type:'file',accept:'.json,application/json','data-wincu-wf-import-file':true,disabled:busy,onChange:e=>{void onFile(e);}})),
        h('div',{className:'wcu-wf-form-field'},
          h('textarea',{className:'wcu-control',rows:4,'data-wincu-wf-import-json':true,value:rawText,disabled:busy,placeholder:t('wfImportPastePlaceholder'),onChange:e=>{setRawText(e.target.value);setPreview(null);}})),
        perms&&h('div',{className:'wcu-wf-prompt-box','data-wincu-wf-import-summary':true},
          h('div',null,t('wfImportOrigins')+kvSep,(perms.origins||[]).join(', ')||'—'),
          h('div',null,t('wfImportStepsCount')+kvSep,String(perms.stepCount??0),' · ',t('wfImportRiskyCount')+kvSep,String(perms.riskySteps?.length??0),' · ',t('wfImportBarriersCount')+kvSep,String(perms.manualBarriers?.length??0),' · ',t('wfImportFragileCount')+kvSep,String(perms.fragileSteps?.length??0)),
          h('div',{className:'wcu-wf-form-field'},
            h('label',{htmlFor:'wcu-wf-import-name'},t('wfImportNameLabel')),
            h('input',{id:'wcu-wf-import-name',type:'text',className:'wcu-control','data-wincu-wf-import-name':true,value:name,disabled:busy,onChange:e=>setName(e.target.value)})),
          h('div',{className:'wcu-wf-form-field'},
            h('label',{htmlFor:'wcu-wf-import-aliases'},t('wfImportAliasesLabel')),
            h('input',{id:'wcu-wf-import-aliases',type:'text',className:'wcu-control','data-wincu-wf-import-aliases':true,value:aliasesText,disabled:busy,placeholder:t('workflowAliasPlaceholder'),onChange:e=>setAliasesText(e.target.value)})),
          perms.nameConflict&&h('label',{style:{display:'flex',alignItems:'center',gap:'6px',marginTop:'6px'}},
            h('input',{type:'checkbox','data-wincu-wf-import-replace':true,checked:replace,onChange:e=>setReplace(e.target.checked)}),t('wfImportReplace'))),
        error&&h('p',{role:'status',className:'wcu-wf-err','data-tone':'error','data-wincu-wf-import-error':true},error),
        h('div',{className:'wcu-dialog-actions'},
          actionButton({onClick:dismiss},t('workflowAliasCancel')),
          !preview&&actionButton({primary:true,'data-wincu-wf-import-preview':true,disabled:busy||!rawText.trim(),onClick:()=>{void runPreview();}},t('wfImportPreviewBtn')),
          preview&&actionButton({primary:true,'data-wincu-wf-import-commit':true,disabled:busy||!name.trim(),onClick:()=>{void runCommit();}},t('wfImportCommitBtn'))));
    }

    // Self-learning & saved workflows (已学到的内容): unified summary line and
    // dual-tab GUI workbench (Workflows/Drafts/Drift/Recipes + Experience Notes).
    const EXPERIENCE_ROUTE='/dsh-computer-use-win/api/experience';
    const LEARNED_DRAFTS_EVENT='wcu:open-learned-drafts';
    let pendingDraftReveal=null;
    let pendingWorkflowsReveal=0;
    function dispatchOpenWorkflowsEvent(){
      const detail={handled:false};
      if(typeof window!=='undefined'&&typeof window.dispatchEvent==='function'&&typeof CustomEvent==='function'){
        try{window.dispatchEvent(new CustomEvent(OPEN_WORKFLOWS_EVENT,{detail}));}catch{}
      }
      return Boolean(detail.handled);
    }
    function tryClickSettingsNavForWorkflows(){
      if(typeof document==='undefined')return false;
      const navBtn=document.querySelector('[data-wincu-nav]');
      if(!navBtn)return false;
      pendingWorkflowsReveal=Date.now();
      try{
        navBtn.click();
        return true;
      }catch{
        pendingWorkflowsReveal=0;
        return false;
      }
    }
    function openLearnedDraftsTarget(draftId){
      pendingDraftReveal={draftId:draftId||'',at:Date.now()};
      if(typeof window!=='undefined'&&typeof window.dispatchEvent==='function'&&typeof CustomEvent==='function'){
        try{window.dispatchEvent(new CustomEvent(LEARNED_DRAFTS_EVENT,{detail:{draftId:draftId||''}}));}catch{}
      }
      if(typeof document!=='undefined'){
        const existingDrafts=document.querySelector('[data-wincu-drafts]');
        if(existingDrafts){
          try{existingDrafts.scrollIntoView?.({behavior:'smooth',block:'nearest'});}catch{}
          return true;
        }
        if(document.querySelector('[data-wincu-learned]'))return true;
        const navBtn=document.querySelector('[data-wincu-nav]');
        if(navBtn){
          try{navBtn.click();}catch{}
          return true;
        }
      }
      return false;
    }
    function extractRecipeParams(cmdSpec){
      const raw=cmdSpec?.parameters;
      if(Array.isArray(raw))return raw.filter(p=>p&&p.key).map(p=>({key:String(p.key),...p}));
      if(raw&&typeof raw==='object')return Object.entries(raw).map(([key,spec])=>({key,...(spec&&typeof spec==='object'?spec:{})}));
      return [];
    }
    function buildRecipeInitialValues(cmdSpec){
      const out={};
      const params=extractRecipeParams(cmdSpec);
      const samples=cmdSpec?.sampleParams&&typeof cmdSpec.sampleParams==='object'?cmdSpec.sampleParams:{};
      for(const p of params){
        const sampleVal=samples[p.key];
        const defVal=p.default;
        const initVal=sampleVal!==undefined?sampleVal:defVal!==undefined?defVal:'';
        out[p.key]=initVal===null||initVal===undefined?'':String(initVal);
      }
      return out;
    }
    function Learned({t,mode}){
      const [data,setData]=React.useState(null);
      const [open,setOpen]=React.useState(false);
      const [activeTab,setActiveTab]=React.useState(null);
      const [message,setMessage]=React.useState('');
      const [busy,setBusy]=React.useState(false);
      const [editingWf,setEditingWf]=React.useState(null);
      const [deletingWf,setDeletingWf]=React.useState(null);
      const [discardingDraftId,setDiscardingDraftId]=React.useState(null);
      const [deletingNote,setDeletingNote]=React.useState(null);
      const [aliasDraft,setAliasDraft]=React.useState('');
      const [wfError,setWfError]=React.useState(null);
      const [wfSearch,setWfSearch]=React.useState('');
      const [wfExtra,setWfExtra]=React.useState({workflows:[],drafts:[],pendingDriftTotal:0});
      const [wfDetails,setWfDetails]=React.useState({});
      const [expandedSteps,setExpandedSteps]=React.useState({});
      const [runningWf,setRunningWf]=React.useState(null);
      const [importOpen,setImportOpen]=React.useState(false);
      const [recipes,setRecipes]=React.useState([]);
      const [rejectedRecipes,setRejectedRecipes]=React.useState([]);
      const [recipePreview,setRecipePreview]=React.useState({});
      const [recipeNote,setRecipeNote]=React.useState({});
      const [recipeDryRunForm,setRecipeDryRunForm]=React.useState(null);
      const [draftEditor,setDraftEditor]=React.useState(null);
      const [editingNote,setEditingNote]=React.useState(null);
      const [expandedNotes,setExpandedNotes]=React.useState({});
      const [creatingNote,setCreatingNote]=React.useState(false);
      const [noteForm,setNoteForm]=React.useState({key:'',label:'',text:'',kind:'do'});
      const [noteError,setNoteError]=React.useState('');
      const draftActionInFlightRef=React.useRef(false);
      const hasDataRef=React.useRef(false);
      hasDataRef.current=Boolean(data);
      const invalidateWfDetail=name=>{if(!name)return;setWfDetails(cur=>{if(!(name in cur))return cur;const next={...cur};delete next[name];return next;});};
      // An older plugin half without the route answers 404: the line stays away.
      const load=React.useCallback(()=>requestJson(EXPERIENCE_ROUTE,{headers:{'x-wcu-request':'1'},timeoutMs:10000}).then(({ok,data})=>setData(ok&&data?.ok?data:null)).catch(()=>setData(null)),[]);
      const loadWorkbench=React.useCallback(async()=>{
        if(typeof fetch!=='function')return;
        const [wfRes,recRes]=await Promise.all([
          requestJson(WORKFLOWS_ROUTE+'?op=list',{headers:{'x-wcu-request':'1'},timeoutMs:10000}).catch(()=>null),
          requestJson(RECIPES_ROUTE+'?op=list',{headers:{'x-wcu-request':'1'},timeoutMs:10000}).catch(()=>null)
        ]);
        if(wfRes?.ok&&wfRes.data?.ok)setWfExtra({workflows:wfRes.data.workflows??[],drafts:wfRes.data.drafts??[],pendingDriftTotal:wfRes.data.pendingDriftTotal??0});
        if(recRes?.ok&&recRes.data?.ok){
          if(Array.isArray(recRes.data.recipes))setRecipes(recRes.data.recipes);
          setRejectedRecipes(Array.isArray(recRes.data.rejected)?recRes.data.rejected:[]);
        }
      },[]);
      React.useEffect(()=>{void load();},[load,mode]);
      React.useEffect(()=>{if(open)void loadWorkbench();},[open,loadWorkbench]);
      React.useEffect(()=>{
        const reveal=draftId=>{
          pendingDraftReveal=null;
          setOpen(true);
          setActiveTab('workflows');
          void load();
          void loadWorkbench().then(()=>{
            if(typeof document==='undefined')return;
            const safeId=String(draftId||'').replace(/"/g,'\\"');
            const target=(safeId&&document.querySelector('[data-wincu-draft="'+safeId+'"]'))||document.querySelector('[data-wincu-drafts]');
            try{target?.scrollIntoView?.({behavior:'smooth',block:'nearest'});}catch{}
          });
        };
        const openWorkflows=()=>{
          pendingWorkflowsReveal=0;
          setOpen(true);
          setActiveTab('workflows');
          void load();
          void loadWorkbench().then(()=>{
            if(typeof document==='undefined')return;
            const target=document.querySelector('[data-wincu-workflows]')||document.querySelector('[data-wincu-learned]');
            try{target?.scrollIntoView?.({behavior:'smooth',block:'nearest'});}catch{}
          });
        };
        if(pendingDraftReveal&&Date.now()-pendingDraftReveal.at<30000){
          reveal(pendingDraftReveal.draftId);
        }else if(pendingWorkflowsReveal&&Date.now()-pendingWorkflowsReveal<30000){
          openWorkflows();
        }
        if(typeof window==='undefined'||typeof window.addEventListener!=='function')return undefined;
        const onReveal=ev=>{reveal(ev?.detail?.draftId||'');};
        const onOpenWorkflows=ev=>{
          if(ev?.detail&&typeof ev.detail==='object'&&hasDataRef.current)ev.detail.handled=true;
          openWorkflows();
        };
        window.addEventListener(LEARNED_DRAFTS_EVENT,onReveal);
        window.addEventListener(OPEN_WORKFLOWS_EVENT,onOpenWorkflows);
        return ()=>{window.removeEventListener(LEARNED_DRAFTS_EVENT,onReveal);window.removeEventListener(OPEN_WORKFLOWS_EVENT,onOpenWorkflows);};
      },[load,loadWorkbench]);
      React.useEffect(()=>{if(!data?.reviewing)return undefined;const timer=setInterval(()=>{void load();},3000);return ()=>clearInterval(timer);},[data?.reviewing,load]);
      if(!data)return null;
      const apps=data.apps??[],total=data.notes??0;
      const baseWorkflows=Array.isArray(data.workflows)?data.workflows:[];
      const extraByName=new Map((wfExtra.workflows||[]).map(w=>[w.name,w]));
      const workflows=baseWorkflows.map(wf=>({...extraByName.get(wf.name),...wf,pendingDriftCount:extraByName.get(wf.name)?.pendingDriftCount??wf.pendingDriftCount??0}));
      for(const ew of wfExtra.workflows||[]){if(!workflows.some(w=>w.name===ew.name))workflows.push(ew);}
      const drafts=Array.isArray(wfExtra.drafts)?wfExtra.drafts:[];
      const wfTotal=workflows.length;
      const effectiveTab=activeTab??(wfTotal>0||drafts.length>0||recipes.length>0||mode==='off'?'workflows':'notes');
      const post=async body=>{
        setBusy(true);setWfError(null);setNoteError('');
        try{const {ok,status:code,data:result}=await requestJson(EXPERIENCE_ROUTE,{method:'POST',body,headers:{'x-wcu-request':'1'},timeoutMs:15000});await load();return ok&&result?.ok!==false?{ok:true,result}:{ok:false,status:code,error:result?.error,detail:result?.detail};}
        catch{return {ok:false,status:0,error:'NETWORK_ERROR'};}finally{setBusy(false);}
      };
      const postWorkflow=async body=>{
        setBusy(true);setWfError(null);
        try{const {ok,status:code,data:result}=await requestJson(WORKFLOWS_ROUTE,{method:'POST',body,headers:{'x-wcu-request':'1'},timeoutMs:15000});await Promise.all([load(),loadWorkbench()]);return ok&&result?.ok!==false?{ok:true,result}:{ok:false,status:code,error:result?.error,detail:result?.detail};}
        catch{return {ok:false,status:0,error:'NETWORK_ERROR'};}finally{setBusy(false);}
      };
      const postRecipe=async body=>{
        setBusy(true);
        try{const {ok,status:code,data:result}=await requestJson(RECIPES_ROUTE,{method:'POST',body,headers:{'x-wcu-request':'1'},timeoutMs:15000});await loadWorkbench();return ok&&result?.ok!==false?{ok:true,result}:{ok:false,status:code,error:result?.error,detail:result?.detail||result?.message};}
        catch{return {ok:false,status:0,error:'NETWORK_ERROR'};}finally{setBusy(false);}
      };
      const loadWfDetail=async name=>{
        const res=await requestJson(WORKFLOWS_ROUTE+'?op=detail&name='+encodeURIComponent(name),{headers:{'x-wcu-request':'1'},timeoutMs:10000}).catch(()=>null);
        if(res?.ok&&res.data?.ok){setWfDetails(cur=>({...cur,[name]:res.data}));return res.data;}
        return null;
      };
      const toggleSteps=async wf=>{
        const next=!expandedSteps[wf.name];
        setExpandedSteps(cur=>({...cur,[wf.name]:next}));
        if(next&&!wfDetails[wf.name])await loadWfDetail(wf.name);
      };
      const exportWf=async wf=>{
        const res=await requestJson(WORKFLOWS_ROUTE+'?op=export&name='+encodeURIComponent(wf.name),{headers:{'x-wcu-request':'1'},timeoutMs:10000}).catch(()=>null);
        if(!res?.ok||!res.data?.ok){setWfError({name:wf.name,text:t('workflowActionError')});return;}
        downloadTextFile(res.data.filename||`${wf.name}.dsh-workflow.json`,JSON.stringify(res.data.bundle,null,2));
      };
      const applyDrift=async(wf,drift,action)=>{
        const det=wfDetails[wf.name];
        const res=await postWorkflow({op:'workflow-repin',name:wf.name,revision:String(det?.revision??wf.revision??''),digest:String(det?.digest??wf.digest??''),driftId:drift.driftId,stepIndex:drift.stepIndex,action});
        if(!res?.ok){setWfError({name:wf.name,text:t(res?.status===409?'workflowConflictError':'workflowActionError')});return;}
        await loadWfDetail(wf.name);
      };
      const applyAllDrifts=async(wf,drifts)=>{
        if(!Array.isArray(drifts)||drifts.length<2||busy)return;
        const det=wfDetails[wf.name];
        const validCount=drifts.reduce((acc,d)=>acc+(typeof d?.driftId==='string'&&d.driftId?1:0),0);
        if(validCount<2)return;
        const res=await postWorkflow({
          op:'workflow-repin',
          name:wf.name,
          revision:String(det?.revision??wf.revision??''),
          digest:String(det?.digest??wf.digest??''),
          action:'apply',
          applyAll:true
        });
        if(!res?.ok){
          const help=humanizeError(res?.error,t);
          setWfError({name:wf.name,text:res?.status===409||res?.error==='WORKFLOW_CONFLICT'||res?.error==='WORKFLOW_DRIFT_STALE'?t('workflowConflictError'):(help?help.summary:t('workflowActionError'))});
          return;
        }
        await loadWfDetail(wf.name);
      };
      const review=async()=>{
        const res=await post({op:'review'});
        const result=res?.ok?res.result:null;
        setMessage(!result?'learnedReviewFailed':result.started?'':result.reason==='nextTurn'?'learnedReviewNext':'learnedReviewNothing');
      };
      const saveAliases=async target=>{
        const parts=aliasDraft.split(/[,，\n]/).map(s=>s.trim()).filter(Boolean);
        const deduped=[];
        const seen=new Set();
        for(const p of parts){
          if([...p].length>40){setWfError({name:target.name,text:t('workflowAliasError')});return;}
          const k=p.toLowerCase();
          if(!seen.has(k)){seen.add(k);deduped.push(p);}
        }
        if(deduped.length>12){setWfError({name:target.name,text:t('workflowAliasError')});return;}
        const res=await post({op:'workflow-alias',name:target.name,aliases:deduped,revision:target.revision,digest:target.digest});
        if(!res?.ok){
          if(res?.status===409||res?.error==='WORKFLOW_CONFLICT')setEditingWf(null);
          setWfError({name:target.name,text:t(res?.status===409||res?.error==='WORKFLOW_CONFLICT'?'workflowConflictError':'workflowActionError')});
          return;
        }
        setEditingWf(null);setAliasDraft('');setWfError(null);
        invalidateWfDetail(target.name);
      };
      const runWfAction=async body=>{
        const res=await post(body);
        if(!res?.ok){
          if(res?.status===409||res?.error==='WORKFLOW_CONFLICT'){
            if(body.op==='workflow-delete')setDeletingWf(null);
            setWfError({name:body.name,text:t('workflowConflictError')});
          }else{
            setWfError({name:body.name,text:t('workflowActionError')});
          }
          return;
        }
        invalidateWfDetail(body.name);
        if(body.op==='workflow-delete')setDeletingWf(null);
      };
      const openDraftEditor=async draft=>{
        if(draftActionInFlightRef.current||busy)return;
        if(draftEditor?.draftId===draft.draftId){setDraftEditor(null);return;}
        draftActionInFlightRef.current=true;
        setBusy(true);setWfError(null);
        try{
          const detRes=await requestJson(WORKFLOWS_ROUTE+'?op=draft-detail&draftId='+encodeURIComponent(draft.draftId),{headers:{'x-wcu-request':'1'},timeoutMs:10000}).catch(()=>null);
          const full=detRes?.ok&&detRes.data?.ok?(detRes.data.draft||draft):draft;
          const dg=detRes?.data?.draftDigest||draft.draftDigest||'';
          const initialTitle=String(full.title||full.name||draft.title||draft.name||draft.draftId||'').trim();
          const steps=Array.isArray(full.steps)?full.steps:(Array.isArray(draft.steps)?draft.steps:[]);
          setDraftEditor({
            draftId:draft.draftId,
            draftDigest:dg,
            originalTitle:initialTitle,
            title:initialTitle,
            aliasesText:'',
            steps,
            removedIndices:[],
            replace:false,
            conflict:false,
            notice:'',
            error:''
          });
        }finally{
          draftActionInFlightRef.current=false;
          setBusy(false);
        }
      };
      const saveDraftEdits=async()=>{
        if(!draftEditor||draftActionInFlightRef.current||busy)return;
        const cleanTitle=draftEditor.title.trim();
        if(!cleanTitle){setDraftEditor(cur=>cur?{...cur,error:t('wfDraftNameRequired'),notice:''}:cur);return;}
        const patch={};
        if(cleanTitle!==draftEditor.originalTitle)patch.title=cleanTitle;
        if(draftEditor.removedIndices.length>0)patch.removeSteps=[...draftEditor.removedIndices].sort((a,b)=>a-b).map(i=>i+1);
        if(!Object.keys(patch).length){setDraftEditor(cur=>cur?{...cur,notice:t('wfDraftSavedNotice'),error:''}:cur);return;}
        draftActionInFlightRef.current=true;
        setDraftEditor(cur=>cur?{...cur,error:'',notice:''}:cur);
        try{
          const res=await postWorkflow({op:'draft-edit',draftId:draftEditor.draftId,draftDigest:draftEditor.draftDigest,patch});
          if(!res?.ok){
            const help=humanizeError(res?.error,t);
            setDraftEditor(cur=>cur?{...cur,error:help?help.summary:t('wfDraftActionError')}:cur);
            return;
          }
          const updated=res.result?.draft;
          setDraftEditor(cur=>cur?{
            ...cur,
            draftDigest:res.result?.draftDigest||cur.draftDigest,
            originalTitle:updated?.title||cleanTitle,
            title:updated?.title||cleanTitle,
            steps:Array.isArray(updated?.steps)?updated.steps:cur.steps.filter((_,idx)=>!cur.removedIndices.includes(idx)),
            removedIndices:[],
            notice:t('wfDraftSavedNotice'),
            error:''
          }:cur);
        }finally{
          draftActionInFlightRef.current=false;
        }
      };
      const confirmDraftPromote=async()=>{
        if(!draftEditor||draftActionInFlightRef.current||busy)return;
        const cleanName=draftEditor.title.trim();
        if(!cleanName){setDraftEditor(cur=>cur?{...cur,error:t('wfDraftNameRequired'),notice:''}:cur);return;}
        const aliases=draftEditor.aliasesText.split(/[,，\n]/).map(s=>s.trim()).filter(Boolean);
        const keptIndices=draftEditor.removedIndices.length>0
          ?draftEditor.steps.map((_,idx)=>idx+1).filter((_,idx)=>!draftEditor.removedIndices.includes(idx))
          :undefined;
        const body={
          op:'draft-promote',
          draftId:draftEditor.draftId,
          draftDigest:draftEditor.draftDigest,
          name:cleanName,
          ...(aliases.length?{aliases}:{}),
          replace:draftEditor.replace===true,
          ...(keptIndices?{stepIndices:keptIndices}:{})
        };
        draftActionInFlightRef.current=true;
        setDraftEditor(cur=>cur?{...cur,error:'',notice:''}:cur);
        try{
          const res=await postWorkflow(body);
          if(!res?.ok){
            const isConflict=res?.status===409||res?.error==='TEST_CASE_EXISTS'||res?.error==='WORKFLOW_CONFLICT';
            const help=humanizeError(res?.error,t);
            setDraftEditor(cur=>cur?{
              ...cur,
              conflict:isConflict||cur.conflict,
              error:isConflict?t('wfDraftConflictNote'):(help?help.summary:t('wfDraftActionError'))
            }:cur);
            return;
          }
          invalidateWfDetail(cleanName);
          setDraftEditor(null);
        }finally{
          draftActionInFlightRef.current=false;
        }
      };
      const runDraftAction=async(draft,op)=>{
        if(op==='draft-promote'){
          await openDraftEditor(draft);
          return;
        }
        if(draftActionInFlightRef.current||busy)return;
        draftActionInFlightRef.current=true;
        setBusy(true);setWfError(null);
        try{
          const detRes=await requestJson(WORKFLOWS_ROUTE+'?op=draft-detail&draftId='+encodeURIComponent(draft.draftId),{headers:{'x-wcu-request':'1'},timeoutMs:10000}).catch(()=>null);
          const dg=detRes?.data?.draftDigest||draft.draftDigest||'';
          const res=await postWorkflow({op:'draft-discard',draftId:draft.draftId,draftDigest:dg});
          if(!res?.ok)setWfError({name:'draft:'+draft.draftId,text:t('wfDraftActionError')});
          else if(draftEditor?.draftId===draft.draftId)setDraftEditor(null);
        }finally{
          draftActionInFlightRef.current=false;
          setBusy(false);
        }
      };
      const formatRecipeError=(code,detail)=>{
        const help=humanizeError(code,t);
        const rawReason=detail&&String(detail).trim()&&String(detail).trim()!==String(code||'').trim()?String(detail).trim():'';
        const reason=help?help.reason:(rawReason||String(code||t('workflowActionError')));
        return fill(t('recipeDryRunFailed'),{reason});
      };
      const executeRecipeDryRun=async(site,command,params={})=>{
        const r=await postRecipe({op:'dry-run',site,command,params});
        if(r.ok&&r.result){
          setRecipeNote(c=>({...c,[site]:{tone:'ok',text:fill(t('recipeDryRunOk'),{steps:r.result.steps?.length??0,urls:r.result.previewUrls?.length??0})}}));
          setRecipeDryRunForm(cur=>cur?.site===site?null:cur);
        }else{
          setRecipeNote(c=>({...c,[site]:{tone:'error',text:formatRecipeError(r.error,r.detail)}}));
        }
      };
      const startRecipeDryRun=async rec=>{
        const firstCmd=rec.commands?.[0]?.name;
        if(!firstCmd)return;
        let detail=recipePreview[rec.site];
        if(!detail?.manifest){
          const res=await requestJson(RECIPES_ROUTE+'?op=detail&site='+encodeURIComponent(rec.site),{headers:{'x-wcu-request':'1'},timeoutMs:10000}).catch(()=>null);
          if(res?.ok&&res.data?.ok){
            detail=res.data;
            setRecipePreview(c=>({...c,[rec.site]:detail}));
          }
        }
        const manifestCommands=detail?.manifest?.commands&&typeof detail.manifest.commands==='object'?detail.manifest.commands:{};
        const cmdNames=Object.keys(manifestCommands).length?Object.keys(manifestCommands):(rec.commands||[]).map(c=>c.name).filter(Boolean);
        const targetCmd=cmdNames[0]||firstCmd;
        const cmdSpec=manifestCommands[targetCmd]||rec.commands?.find(c=>c.name===targetCmd)||{};
        const params=extractRecipeParams(cmdSpec);
        const hasRequired=params.some(p=>p.required===true);
        if(!hasRequired){
          await executeRecipeDryRun(rec.site,targetCmd,{});
          return;
        }
        setRecipeDryRunForm({
          site:rec.site,
          title:rec.title||rec.site,
          commands:manifestCommands,
          cmdNames,
          command:targetCmd,
          values:buildRecipeInitialValues(cmdSpec),
          error:''
        });
      };
      const submitRecipeDryRunForm=async()=>{
        if(!recipeDryRunForm)return;
        const cmdSpec=recipeDryRunForm.commands?.[recipeDryRunForm.command]||{};
        const params=extractRecipeParams(cmdSpec);
        const missing=[];
        const payload={};
        for(const p of params){
          const raw=String(recipeDryRunForm.values?.[p.key]??'').trim();
          if(p.required===true&&!raw){missing.push(p.displayLabel||p.key);continue;}
          if(raw){
            if(p.type==='integer'||p.type==='number'){
              const n=Number(raw);
              payload[p.key]=Number.isFinite(n)?n:raw;
            }else if(p.type==='boolean'){
              payload[p.key]=raw==='true'||raw==='1';
            }else{
              payload[p.key]=raw;
            }
          }
        }
        if(missing.length){
          setRecipeDryRunForm(cur=>cur?{...cur,error:fill(t('recipeDryRunParamRequired'),{fields:missing.join(', ')})}:cur);
          return;
        }
        setRecipeDryRunForm(cur=>cur?{...cur,error:''}:cur);
        await executeRecipeDryRun(recipeDryRunForm.site,recipeDryRunForm.command,payload);
      };
      const saveEditedNote=async()=>{
        if(!editingNote||!editingNote.text.trim()){setNoteError(t('noteActionError'));return;}
        const res=await post({op:'edit-note',key:editingNote.appKey,id:editingNote.id,text:editingNote.text.trim(),kind:editingNote.kind});
        if(!res?.ok){setNoteError(t('noteActionError'));return;}
        setEditingNote(null);
      };
      const saveNewNote=async()=>{
        const key=noteForm.key.trim(),text=noteForm.text.trim();
        if(!key||!text){setNoteError(t('noteActionError'));return;}
        const body={op:'create-note',key,text,kind:noteForm.kind};
        if(noteForm.label.trim())body.label=noteForm.label.trim();
        const res=await post(body);
        if(!res?.ok){setNoteError(t('noteActionError'));return;}
        setCreatingNote(false);setNoteForm({key:'',label:'',text:'',kind:'do'});
      };
      const canonicalKey=k=>typeof k==='string'&&/^(?:win|web):/.test(k);
      const distinctGroups=new Set([...apps.map(a=>a.key).filter(canonicalKey),...workflows.map(w=>w.appKey).filter(canonicalKey)]);
      const countText=total>0&&wfTotal>0
        ?fill(t('learnedCountBoth'),{notes:total,workflows:wfTotal,apps:distinctGroups.size||apps.length})
        :total>0
          ?fill(t('learnedCount'),{notes:total,apps:apps.length})
          :wfTotal>0
            ?fill(t('learnedCountWorkflows'),{workflows:wfTotal})
            :t(mode==='auto'?'learnedNoneAuto':'learnedNone');
      const last=data.lastResult;
      const status=data.reviewing?t('learnedReviewing'):message?t(message):last?.error&&mode==='auto'?t('learnedReviewFailed'):last?.at&&mode==='auto'?fill(t('learnedReviewDone'),{runs:last.runs,added:last.added}):'';
      const q=wfSearch.trim().toLowerCase();
      const filteredWorkflows=q?workflows.filter(w=>w.name.toLowerCase().includes(q)||(w.origin||'').toLowerCase().includes(q)||(w.appLabel||'').toLowerCase().includes(q)||(w.aliases||[]).some(a=>String(a).toLowerCase().includes(q))):workflows;
      const stabilityLabel=st=>st?.fragile?t('wfStabilityFragile'):st?.stability==='high'?t('wfStabilityHigh'):t('wfStabilityMedium');
      return h('div',{className:'wcu-learned','data-wincu-learned':true},
        h('div',{className:'wcu-learned-line'},
          h('span',{'data-wincu-learned-count':total},countText),
          !open&&h('button',{type:'button','data-wincu-learned-view':true,onClick:()=>setOpen(true)},t('learnedView')),
          mode==='auto'&&h('button',{type:'button','data-wincu-learned-review':true,disabled:busy||data.reviewing||!data.pending,title:data.pending?fill(t('learnedPending'),{count:data.pending}):t('learnedReviewNothing'),onClick:()=>{void review();}},t('learnedReview')),
          status&&h('span',{role:'status','data-wincu-learned-status':true},status)),
        mode==='off'&&total>0&&h('p',{className:'wcu-hint','data-wincu-learned-off':true},t('learnedOffNote')),
        open&&h('div',{className:'wcu-notes','data-wincu-notes':true},
          h('div',{className:'wcu-notes-head'},h('strong',null,wfTotal>0||recipes.length>0||drafts.length>0?t('learnedTitleAll'):t('learnedTitle')),
            h('button',{type:'button',className:'wcu-fold','data-wincu-notes-fold':true,onClick:()=>{setOpen(false);setEditingWf(null);setDeletingWf(null);setDiscardingDraftId(null);setDeletingNote(null);setDraftEditor(null);setRecipeDryRunForm(null);setWfError(null);setEditingNote(null);setCreatingNote(false);}},t('compactNote'))),
          h('div',{className:'wcu-tabs',role:'tablist'},
            h('button',{type:'button',role:'tab',className:'wcu-tab-btn','data-wincu-learned-tab':'workflows','aria-selected':effectiveTab==='workflows',onClick:()=>{setDeletingNote(null);setActiveTab('workflows');}},t('learnedTabWorkflows'),' (',wfTotal+recipes.length,')'),
            h('button',{type:'button',role:'tab',className:'wcu-tab-btn','data-wincu-learned-tab':'notes','aria-selected':effectiveTab==='notes',onClick:()=>{setDeletingWf(null);setDiscardingDraftId(null);setActiveTab('notes');}},t('learnedTabNotes'),' (',total,')')),
          // Tab 2: Experience notes (kept mounted via hidden for compatibility with note list selectors)
          h('div',{role:'tabpanel','data-wincu-learned-panel':'notes',hidden:effectiveTab!=='notes'},
            h('div',{className:'wcu-wb-toolbar'},
              h('button',{type:'button',className:'wcu-small','data-wincu-note-create-open':true,disabled:busy,onClick:()=>{setCreatingNote(v=>!v);setEditingNote(null);setDeletingNote(null);setNoteError('');}},t('noteCreateBtn'))),
            creatingNote&&h('div',{className:'wcu-note-editor','data-wincu-note-creator':true},
              h('div',{className:'wcu-note-editor-row'},
                h('input',{type:'text',className:'wcu-control','data-wincu-note-new-key':true,value:noteForm.key,placeholder:t('noteAppKeyPlaceholder'),onChange:e=>setNoteForm(f=>({...f,key:e.target.value}))}),
                h('input',{type:'text',className:'wcu-control','data-wincu-note-new-label':true,value:noteForm.label,placeholder:t('noteAppLabelPlaceholder'),onChange:e=>setNoteForm(f=>({...f,label:e.target.value}))})),
              h('div',{className:'wcu-note-editor-row'},
                h('select',{className:'wcu-control','data-wincu-note-new-kind':true,value:noteForm.kind,onChange:e=>setNoteForm(f=>({...f,kind:e.target.value}))},
                  h('option',{value:'do'},t('noteKindDo')),h('option',{value:'avoid'},t('noteKindAvoid'))),
                h('input',{type:'text',className:'wcu-control',style:{flex:1},'data-wincu-note-new-text':true,value:noteForm.text,placeholder:t('noteTextPlaceholder'),onChange:e=>setNoteForm(f=>({...f,text:e.target.value}))})),
              h('div',{className:'wcu-note-editor-row'},
                h('button',{type:'button',className:'wcu-small wcu-primary','data-wincu-note-create-save':true,disabled:busy,onClick:()=>{void saveNewNote();}},t('noteSave')),
                h('button',{type:'button',className:'wcu-small',onClick:()=>{setCreatingNote(false);setNoteError('');}},t('workflowAliasCancel')))),
            noteError&&h('p',{role:'status',className:'wcu-wf-err','data-tone':'error','data-wincu-note-error':true},noteError),
            apps.length===0&&!creatingNote&&h('p',{className:'wcu-empty-state','data-wincu-notes-empty':'true'},t('notesTabEmpty')),
            apps.length>0&&apps.map(app=>{
              const expanded=!!expandedNotes[app.key];
              const visibleNotes=expanded?app.notes:app.notes.slice(-12);
              const appShown=(app.notes||[]).reduce((s,n)=>s+(Number(n.shown)||0),0);
              const appWins=(app.notes||[]).reduce((s,n)=>s+(Number(n.wins)||0),0);
              return h('section',{key:app.key},
                h('h4',null,app.label,appShown>0&&h('span',{className:'wcu-app-attr','data-wincu-app-stats':app.key},fill(t('noteAppStats'),{shown:appShown,wins:appWins}))),
                app.notes.length>12&&h('button',{type:'button',className:'wcu-small','data-wincu-note-expand':app.key,'aria-expanded':expanded,
                  disabled:busy||editingNote?.appKey===app.key||deletingNote?.appKey===app.key,
                  onClick:()=>setExpandedNotes(prev=>({...prev,[app.key]:!prev[app.key]}))},
                  expanded?t('compactNote'):fill(t('noteShowAll'),{count:app.notes.length})),
                h('ul',null,...visibleNotes.map(note=>{
                  const isEditing=editingNote?.id===note.id&&editingNote?.appKey===app.key;
                  const isConfirmingDelete=deletingNote?.id===note.id&&deletingNote?.appKey===app.key;
                  return h('li',{key:note.id,'data-off':note.off?true:undefined,'data-confirming':isConfirmingDelete?true:undefined,'data-wincu-note':note.id},
                    isEditing
                      ?h('div',{className:'wcu-note-editor',style:{flex:1},'data-wincu-note-editor':note.id},
                        h('div',{className:'wcu-note-editor-row'},
                          h('select',{className:'wcu-control','data-wincu-note-edit-kind':note.id,value:editingNote.kind,onChange:e=>setEditingNote(cur=>({...cur,kind:e.target.value}))},
                            h('option',{value:'do'},t('noteKindDo')),h('option',{value:'avoid'},t('noteKindAvoid'))),
                          h('input',{type:'text',className:'wcu-control',style:{flex:1},'data-wincu-note-edit-text':note.id,value:editingNote.text,onChange:e=>setEditingNote(cur=>({...cur,text:e.target.value}))})),
                        h('div',{className:'wcu-note-editor-row'},
                          h('button',{type:'button',className:'wcu-small wcu-primary','data-wincu-note-edit-save':note.id,disabled:busy,onClick:()=>{void saveEditedNote();}},t('noteSave')),
                          h('button',{type:'button',className:'wcu-small',onClick:()=>{setEditingNote(null);setNoteError('');}},t('workflowAliasCancel'))))
                      :h(React.Fragment,null,
                        h('span',null,note.kind==='avoid'&&h('span',{className:'wcu-tag'},t('noteAvoid')),note.text,
                          h('small',null,[t(note.source==='auto'?'noteAuto':'noteUser'),note.shown?fill(t('noteStats'),{shown:note.shown,wins:note.wins}):'',note.off?t('noteOff'):''].filter(Boolean).join(' · '))),
                        isConfirmingDelete
                          ?h('span',{className:'wcu-inline-confirm','data-wincu-note-delete-confirm':note.id,...inlineConfirmContainerProps(()=>setDeletingNote(null))},
                            h('span',{className:'wcu-wf-confirm-label'},t('noteDeletePrompt')),
                            h('button',{type:'button',disabled:busy,'data-tone':'error','data-wincu-note-delete-yes':note.id,onClick:()=>{setDeletingNote(null);void post({op:'delete',key:app.key,id:note.id});}},t('noteDeleteConfirm')),
                            h('button',{type:'button',disabled:busy,'data-wincu-note-delete-no':note.id,autoFocus:true,onClick:()=>setDeletingNote(null)},t('workflowAliasCancel')))
                          :h(React.Fragment,null,
                            h('button',{type:'button',disabled:busy,'data-wincu-note-edit':note.id,onClick:()=>{setCreatingNote(false);setDeletingNote(null);setEditingNote({appKey:app.key,id:note.id,text:note.text,kind:note.kind==='avoid'?'avoid':'do'});setNoteError('');}},t('noteEdit')),
                            note.off&&h('button',{type:'button',disabled:busy,'data-wincu-note-on':note.id,onClick:()=>{setDeletingNote(null);void post({op:'switch',key:app.key,id:note.id,off:false});}},t('noteEnable')),
                            h('button',{type:'button',disabled:busy,'data-wincu-note-delete':note.id,onClick:()=>{setCreatingNote(false);setEditingNote(null);setNoteError('');setDeletingNote({appKey:app.key,id:note.id});}},t('noteDelete')))));
                })));
            })),
          // Tab 1: Workflows, pending drafts, selector drift logs, and declarative site recipes (uses <div> only, never <li>)
          h('div',{role:'tabpanel','data-wincu-learned-panel':'workflows',hidden:effectiveTab!=='workflows'},
            h('div',{className:'wcu-wb-toolbar'},
              h('input',{type:'search',className:'wcu-control wcu-wb-search','data-wincu-wf-search':true,value:wfSearch,placeholder:t('wfSearchPlaceholder'),onChange:e=>setWfSearch(e.target.value)}),
              h('button',{type:'button',className:'wcu-small','data-wincu-wf-import':true,disabled:busy,onClick:()=>setImportOpen(true)},t('wfImport'))),
            q&&workflows.length>0&&filteredWorkflows.length===0&&h('p',{className:'wcu-empty-state','data-wincu-wf-search-empty':'true'},fill(t('wfSearchEmpty'),{query:wfSearch.trim()})),
            !q&&workflows.length===0&&drafts.length===0&&recipes.length===0&&rejectedRecipes.length===0&&h('p',{className:'wcu-empty-state','data-wincu-wf-empty':'true'},t('wfWorkbenchEmpty')),
            filteredWorkflows.length>0&&h('div',{className:'wcu-workflows','data-wincu-workflows':true},
              h('h4',null,t('learnedWorkflowsHeading')),
              ...filteredWorkflows.map(wf=>{
                const editing=editingWf?.name===wf.name;
                const confirmingDelete=deletingWf?.name===wf.name;
                const rowError=wfError?.name===wf.name?wfError.text:'';
                const wfGuard={revision:String(wf.revision??''),digest:String(wf.digest??'')};
                const targetText=wf.appLabel||wf.origin||t(wf.version===2?'workflowBrowserTarget':'workflowDesktopTarget');
                const metaParts=[targetText,fill(t('workflowSteps'),{steps:wf.stepCount??0}),wf.aliases?.length?fill(t('workflowAliasesLabel'),{aliases:wf.aliases.join(' / ')}):''].filter(Boolean);
                const stepsOpen=Boolean(expandedSteps[wf.name]);
                const det=wfDetails[wf.name];
                const pendingDrifts=(det?.driftLogs||[]).filter(d=>d.status==='pending');
                return h('div',{key:wf.name,className:'wcu-wf-item','data-wincu-workflow':wf.name,'data-off':wf.disabled?true:undefined,'data-confirming':confirmingDelete?true:undefined},
                  h('div',{className:'wcu-wf-body'},
                    h('div',{className:'wcu-wf-head'},
                      h('span',{className:'wcu-tag'},t('workflowTag')),
                      h('span',{className:'wcu-wf-name'},wf.name),
                      wf.hasRiskySteps&&h('span',{className:'wcu-tag','data-tone':'warn'},t('wfRiskBadge')),
                      (wf.pendingDriftCount>0||pendingDrifts.length>0)&&h('span',{className:'wcu-tag','data-tone':'warn','data-wincu-workflow-drift-badge':wf.name},fill(t('wfDriftBadge'),{count:pendingDrifts.length||wf.pendingDriftCount})),
                      wf.needsRecheck&&h('span',{className:'wcu-tag','data-tone':'warn','data-wincu-workflow-recheck-badge':wf.name},t('workflowRecheckTag')),
                      wf.disabled&&h('span',{className:'wcu-tag'},t('workflowDisabledTag'))),
                    h('span',{className:'wcu-wf-meta'},metaParts.join(' · '))),
                  editing
                    ?h('div',{className:'wcu-wf-alias-edit','data-wincu-workflow-alias-editor':wf.name},
                      h('input',{type:'text',value:aliasDraft,disabled:busy,placeholder:t('workflowAliasPlaceholder'),onChange:e=>setAliasDraft(e.target.value),onKeyDown:e=>{if(e.nativeEvent?.isComposing||e.isComposing)return;if(e.key==='Enter'){e.preventDefault();void saveAliases(editingWf);}else if(e.key==='Escape'){e.preventDefault();e.stopPropagation();setEditingWf(null);setWfError(null);}}}),
                      h('button',{type:'button',disabled:busy,'data-wincu-workflow-alias-save':wf.name,onClick:()=>{void saveAliases(editingWf);}},t('workflowAliasSave')),
                      h('button',{type:'button',disabled:busy,'data-wincu-workflow-alias-cancel':wf.name,onClick:()=>{setEditingWf(null);setWfError(null);}},t('workflowAliasCancel')))
                    :confirmingDelete
                      ?h('div',{className:'wcu-wf-actions','data-wincu-workflow-delete-confirm':wf.name,...inlineConfirmContainerProps(()=>{setDeletingWf(null);setWfError(null);})},
                        h('span',{className:'wcu-wf-confirm-label'},t('workflowDeletePrompt')),
                        h('button',{type:'button',disabled:busy,'data-tone':'error','data-wincu-workflow-delete-yes':wf.name,onClick:()=>{void runWfAction({op:'workflow-delete',name:deletingWf.name,revision:deletingWf.revision,digest:deletingWf.digest});}},t('workflowDeleteConfirm')),
                        h('button',{type:'button',disabled:busy,'data-wincu-workflow-delete-no':wf.name,autoFocus:true,onClick:()=>{setDeletingWf(null);setWfError(null);}},t('workflowAliasCancel')))
                      :h('div',{className:'wcu-wf-actions'},
                        h('button',{type:'button',disabled:busy||wf.disabled,'data-wincu-workflow-run':wf.name,onClick:()=>{setRunningWf({workflow:wf,detail:det||null});}},t('wfRun')),
                        h('button',{type:'button',disabled:busy,'data-wincu-workflow-steps':wf.name,onClick:()=>{void toggleSteps(wf);}},t(stepsOpen?'wfHideSteps':'wfSteps')),
                        wf.version===2&&h('button',{type:'button',disabled:busy,'data-wincu-workflow-export':wf.name,onClick:()=>{void exportWf(wf);}},t('wfExport')),
                        h('button',{type:'button',disabled:busy,'data-wincu-workflow-alias':wf.name,onClick:()=>{setDeletingWf(null);setEditingWf({name:wf.name,...wfGuard});setAliasDraft((wf.aliases??[]).join(', '));setWfError(null);}},t('workflowEditAlias')),
                        wf.needsRecheck&&h('button',{type:'button',disabled:busy,'data-wincu-workflow-recheck':wf.name,onClick:()=>{void runWfAction({op:'workflow-recheck',name:wf.name,...wfGuard});}},t('workflowMarkChecked')),
                        h('button',{type:'button',disabled:busy,'data-wincu-workflow-toggle':wf.name,onClick:()=>{void runWfAction({op:'workflow-switch',name:wf.name,disabled:!wf.disabled,...wfGuard});}},t(wf.disabled?'workflowEnable':'workflowDisable')),
                        h('button',{type:'button',disabled:busy,'data-wincu-workflow-delete':wf.name,onClick:()=>{setEditingWf(null);setDeletingWf({name:wf.name,...wfGuard});setWfError(null);}},t('workflowDelete'))),
                  stepsOpen&&det?.workflow?.steps&&h('div',{className:'wcu-wf-steps','data-wincu-workflow-steps-list':wf.name},
                    ...det.workflow.steps.map((step,idx)=>{
                      const stab=det.stepStability?.[idx];
                      return h('div',{key:idx,className:'wcu-wf-step-row'},
                        h('strong',null,String(idx+1)+'.'),
                        h('span',null,step.type),
                        step.textHint&&h('span',null,quoteActivity(t,step.textHint).trim()),
                        step.inputKey&&h('span',{className:'wcu-tag'},'{{'+step.inputKey+'}}'),
                        stab?.stability&&h('span',{className:'wcu-tag','data-tone':stab.fragile?'warn':'accent','data-wincu-step-stability':stab.stability},stabilityLabel(stab),stab.bestScore!=null?' '+stab.bestScore:''),
                        step.risky&&h('span',{className:'wcu-tag','data-tone':'warn'},t('wfRiskBadge')));
                    }),
                    pendingDrifts.length>0&&h('div',{className:'wcu-wf-drift-box','data-wincu-workflow-drifts':wf.name},
                      h('div',{className:'wcu-wf-drift-head'},
                        h('strong',null,t('wfDriftTitle')),
                        pendingDrifts.length>=2&&h('button',{type:'button',className:'wcu-small wcu-primary','data-wincu-wf-repin-all':wf.name,disabled:busy,onClick:()=>{void applyAllDrifts(wf,pendingDrifts);}},fill(t('wfRepinApplyAll'),{count:pendingDrifts.length}))),
                      ...pendingDrifts.map(drift=>h('div',{key:drift.driftId,className:'wcu-wf-drift-row'},
                        h('span',null,'#'+String((drift.stepIndex??0)+1)+' → ',h('code',null,drift.suggestedSelector||drift.suggestedUiaBundle?.entries?.[0]?.expr||'')),
                        h('button',{type:'button',className:'wcu-small','data-wincu-workflow-repin':drift.driftId,disabled:busy,onClick:()=>{void applyDrift(wf,drift,'apply');}},t('wfRepinApply')),
                        h('button',{type:'button',className:'wcu-small','data-wincu-workflow-drift-dismiss':drift.driftId,disabled:busy,onClick:()=>{void applyDrift(wf,drift,'dismiss');}},t('wfRepinDismiss')))))),
                  rowError&&h('p',{className:'wcu-wf-err','data-tone':'error',role:'status','data-wincu-workflow-error':wf.name},rowError));
              })),
            drafts.length>0&&h('div',{className:'wcu-recipe-block','data-wincu-drafts':true},
              h('h4',null,t('wfDraftsHeading')),
              ...drafts.map(draft=>{
                const isMixedDraft=draft.kind==='mixed_workflow_draft'||draft.kind==='hybrid_workflow_draft'||(Array.isArray(draft.surfaces)&&draft.surfaces.includes('desktop')&&draft.surfaces.includes('browser'));
                const isDesktopDraft=!isMixedDraft&&(draft.kind==='desktop_workflow_draft'||(Array.isArray(draft.surfaces)&&draft.surfaces.includes('desktop')));
                const draftKindTag=isMixedDraft?'workflowHybridTarget':isDesktopDraft?'workflowDesktopTarget':null;
                const displayTitle=String(draft.title||draft.name||draft.draftId||'');
                const isEditingDraft=draftEditor?.draftId===draft.draftId;
                const isConfirmingDiscard=discardingDraftId===draft.draftId;
                return h('div',{key:draft.draftId,className:'wcu-wf-item','data-wincu-draft':draft.draftId,'data-confirming':isConfirmingDiscard?true:undefined},
                  h('div',{className:'wcu-wf-head'},
                    draftKindTag&&h('span',{className:'wcu-tag'},t(draftKindTag)),
                    h('span',{className:'wcu-wf-name'},displayTitle),
                    h('span',{className:'wcu-wf-meta'},[draft.expectedOrigin||draft.appLabel||(Array.isArray(draft.desktopApps)&&draft.desktopApps[0]?.processName)||'',fill(t('workflowSteps'),{steps:draft.stepCount??draft.steps?.length??0})].filter(Boolean).join(' · '))),
                  isConfirmingDiscard
                    ?h('div',{className:'wcu-wf-actions','data-wincu-draft-discard-confirm':draft.draftId,...inlineConfirmContainerProps(()=>setDiscardingDraftId(null))},
                      h('span',{className:'wcu-wf-confirm-label'},t('wfDraftDiscardPrompt')),
                      h('button',{type:'button',disabled:busy,'data-tone':'error','data-wincu-draft-discard-yes':draft.draftId,onClick:()=>{setDiscardingDraftId(null);void runDraftAction(draft,'draft-discard');}},t('wfDraftDiscardConfirm')),
                      h('button',{type:'button',disabled:busy,'data-wincu-draft-discard-no':draft.draftId,autoFocus:true,onClick:()=>setDiscardingDraftId(null)},t('workflowAliasCancel')))
                    :h('div',{className:'wcu-wf-actions'},
                      h('button',{type:'button',disabled:busy,'data-wincu-draft-edit':draft.draftId,onClick:()=>{setDiscardingDraftId(null);void openDraftEditor(draft);}},t('wfDraftEditBtn')),
                      h('button',{type:'button',disabled:busy,'data-wincu-draft-promote':draft.draftId,onClick:()=>{setDiscardingDraftId(null);void runDraftAction(draft,'draft-promote');}},t('wfDraftPromote')),
                      h('button',{type:'button',disabled:busy,'data-wincu-draft-discard':draft.draftId,onClick:()=>{setWfError(null);setDiscardingDraftId(draft.draftId);}},t('wfDraftDiscard'))),
                  isEditingDraft&&h('div',{className:'wcu-note-editor','data-wincu-draft-editor':draft.draftId,onKeyDown:e=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();setDraftEditor(null);}}},
                    h('strong',null,t('wfDraftEditorTitle')),
                    h('div',{className:'wcu-wf-form-field'},
                      h('label',{htmlFor:'wcu-draft-title-'+draft.draftId},t('wfDraftTitleLabel')),
                      h('input',{id:'wcu-draft-title-'+draft.draftId,type:'text',className:'wcu-control','data-wincu-draft-title-input':draft.draftId,value:draftEditor.title,disabled:busy,onChange:e=>setDraftEditor(cur=>cur?{...cur,title:e.target.value,conflict:false,error:''}:cur)})),
                    h('div',{className:'wcu-wf-form-field'},
                      h('label',{htmlFor:'wcu-draft-aliases-'+draft.draftId},t('wfDraftAliasesLabel')),
                      h('input',{id:'wcu-draft-aliases-'+draft.draftId,type:'text',className:'wcu-control','data-wincu-draft-aliases-input':draft.draftId,value:draftEditor.aliasesText,disabled:busy,placeholder:t('workflowAliasPlaceholder'),onChange:e=>setDraftEditor(cur=>cur?{...cur,aliasesText:e.target.value}:cur)})),
                    draftEditor.steps.length>0&&h('div',{className:'wcu-wf-steps','data-wincu-draft-steps':draft.draftId},
                      h('strong',null,t('wfDraftStepsLabel')),
                      ...draftEditor.steps.map((step,idx)=>{
                        const removed=draftEditor.removedIndices.includes(idx);
                        return h('div',{key:idx,className:'wcu-wf-step-row'+(removed?' wcu-draft-step-removed':''),'data-wincu-draft-step':idx},
                          h('strong',null,String(idx+1)+'.'),
                          h('span',null,step.type),
                          step.textHint&&h('span',null,quoteActivity(t,step.textHint).trim()),
                          step.inputKey&&h('span',{className:'wcu-tag'},'{{'+step.inputKey+'}}'),
                          step.risky&&h('span',{className:'wcu-tag','data-tone':'warn'},t('wfRiskBadge')),
                          h('button',{type:'button',className:'wcu-small',style:{marginLeft:'auto'},disabled:busy,'data-wincu-draft-step-toggle':idx,onClick:()=>setDraftEditor(cur=>{
                            if(!cur)return cur;
                            const next=cur.removedIndices.includes(idx)?cur.removedIndices.filter(i=>i!==idx):[...cur.removedIndices,idx];
                            return {...cur,removedIndices:next};
                          })},t(removed?'wfDraftRestoreStep':'wfDraftRemoveStep')));
                      })),
                    draftEditor.conflict&&h('label',{style:{display:'flex',alignItems:'center',gap:'6px',fontSize:'12px'}},
                      h('input',{type:'checkbox','data-wincu-draft-replace':draft.draftId,checked:draftEditor.replace,onChange:e=>setDraftEditor(cur=>cur?{...cur,replace:e.target.checked}:cur)}),
                      t('wfDraftReplaceLabel')),
                    draftEditor.notice&&h('p',{className:'wcu-wf-meta',role:'status','data-wincu-draft-notice':draft.draftId},draftEditor.notice),
                    draftEditor.error&&h('p',{className:'wcu-wf-err','data-tone':'error',role:'status','data-wincu-draft-editor-error':draft.draftId},draftEditor.error),
                    h('div',{className:'wcu-note-editor-row'},
                      h('button',{type:'button',className:'wcu-small wcu-primary','data-wincu-draft-promote-confirm':draft.draftId,disabled:busy,onClick:()=>{void confirmDraftPromote();}},t('wfDraftPromoteConfirm')),
                      h('button',{type:'button',className:'wcu-small','data-wincu-draft-save':draft.draftId,disabled:busy,onClick:()=>{void saveDraftEdits();}},t('wfDraftSaveChanges')),
                      h('button',{type:'button',className:'wcu-small',disabled:busy,onClick:()=>setDraftEditor(null)},t('workflowAliasCancel')))),
                  wfError?.name==='draft:'+draft.draftId&&h('p',{className:'wcu-wf-err','data-tone':'error',role:'status','data-wincu-draft-error':draft.draftId},wfError.text));
              })),
            (recipes.length>0||rejectedRecipes.length>0)&&h('div',{className:'wcu-recipe-block','data-wincu-recipes':true},
              h('h4',null,t('recipesHeading')),
              rejectedRecipes.length>0&&h('div',{className:'wcu-recipe-rejected',role:'status','data-wincu-recipes-rejected':rejectedRecipes.length,title:rejectedRecipes.map(x=>String(x?.file||x?.site||'')+(x?.error?' ('+x.error+')':'')).filter(Boolean).join('; ')},
                fill(t('recipeRejectedTitle'),{count:rejectedRecipes.length})),
              ...recipes.map(rec=>{
                const srcKey=rec.source==='override'?'recipeSourceOverride':rec.source==='installed'?'recipeSourceInstalled':'recipeSourceBuiltin';
                const firstCmd=rec.commands?.[0]?.name;
                const noteObj=recipeNote[rec.site];
                const noteText=typeof noteObj==='string'?noteObj:noteObj?.text||'';
                const noteTone=typeof noteObj==='object'&&noteObj?.tone==='error'?'error':undefined;
                const dryRunOpen=recipeDryRunForm?.site===rec.site;
                const activeCmdSpec=dryRunOpen?(recipeDryRunForm.commands?.[recipeDryRunForm.command]||{}):null;
                const activeCmdParams=dryRunOpen?extractRecipeParams(activeCmdSpec):[];
                return h('div',{key:rec.site,className:'wcu-wf-item','data-wincu-recipe':rec.site,'data-source':rec.source},
                  h('div',{className:'wcu-wf-head'},
                    h('span',{className:'wcu-tag'},t(srcKey)),
                    h('span',{className:'wcu-wf-name'},rec.title||rec.site),
                    rec.commands?.every(c=>c.readOnly)&&h('span',{className:'wcu-tag','data-tone':'accent'},t('recipeReadOnlyTag'))),
                  h('span',{className:'wcu-wf-meta'},[(rec.domains||[]).join(', '),(rec.commands||[]).map(c=>c.name).join(' / ')].filter(Boolean).join(' · ')),
                  h('div',{className:'wcu-wf-actions'},
                    h('button',{type:'button',disabled:busy,'data-wincu-recipe-preview':rec.site,onClick:async()=>{
                      if(recipePreview[rec.site]){setRecipePreview(c=>({...c,[rec.site]:null}));return;}
                      const r=await requestJson(RECIPES_ROUTE+'?op=detail&site='+encodeURIComponent(rec.site),{headers:{'x-wcu-request':'1'},timeoutMs:10000}).catch(()=>null);
                      if(r?.ok&&r.data?.ok)setRecipePreview(c=>({...c,[rec.site]:r.data}));
                    }},t('recipePreview')),
                    firstCmd&&h('button',{type:'button',disabled:busy,'data-wincu-recipe-dryrun':rec.site,onClick:()=>{void startRecipeDryRun(rec);}},t('recipeDryRun')),
                    rec.source!=='override'&&h('button',{type:'button',disabled:busy,'data-wincu-recipe-eject':rec.site,onClick:async()=>{
                      const r=await postRecipe({op:'eject',site:rec.site});
                      if(!r.ok)setRecipeNote(c=>({...c,[rec.site]:{tone:'error',text:formatRecipeError(r.error,r.detail)}}));
                    }},t('recipeEject')),
                    rec.source==='override'&&h('button',{type:'button',disabled:busy,'data-wincu-recipe-reset':rec.site,onClick:async()=>{
                      const r=await postRecipe({op:'reset',site:rec.site});
                      if(!r.ok)setRecipeNote(c=>({...c,[rec.site]:{tone:'error',text:formatRecipeError(r.error,r.detail)}}));
                    }},t('recipeReset'))),
                  dryRunOpen&&h('div',{className:'wcu-note-editor','data-wincu-recipe-dryrun-form':rec.site,onKeyDown:e=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();setRecipeDryRunForm(null);}}},
                    h('strong',null,fill(t('recipeDryRunFormTitle'),{site:recipeDryRunForm.title})),
                    recipeDryRunForm.cmdNames.length>1&&h('div',{className:'wcu-wf-form-field'},
                      h('label',{htmlFor:'wcu-recipe-cmd-'+rec.site},t('recipeDryRunCommandLabel')),
                      h('select',{id:'wcu-recipe-cmd-'+rec.site,className:'wcu-control','data-wincu-recipe-cmd':rec.site,value:recipeDryRunForm.command,disabled:busy,onChange:e=>{
                        const nextCmd=e.target.value;
                        const nextSpec=recipeDryRunForm.commands?.[nextCmd]||{};
                        setRecipeDryRunForm(cur=>cur?{...cur,command:nextCmd,values:buildRecipeInitialValues(nextSpec),error:''}:cur);
                      }},...recipeDryRunForm.cmdNames.map(cn=>h('option',{key:cn,value:cn},cn)))),
                    ...activeCmdParams.map(p=>{
                      const fid='wcu-recipe-p-'+rec.site+'-'+p.key;
                      const labelText=(p.displayLabel||p.key)+(p.required===true?' *':'');
                      const val=recipeDryRunForm.values?.[p.key]??'';
                      const onVal=e=>setRecipeDryRunForm(cur=>cur?{...cur,values:{...cur.values,[p.key]:e.target.value},error:''}:cur);
                      return h('div',{key:p.key,className:'wcu-wf-form-field'},
                        h('label',{htmlFor:fid},labelText),
                        Array.isArray(p.enum)&&p.enum.length>0
                          ?h('select',{id:fid,className:'wcu-control','data-wincu-recipe-param':p.key,value:val,disabled:busy,onChange:onVal},
                            p.required!==true&&h('option',{value:''},'—'),
                            ...p.enum.map(opt=>h('option',{key:String(opt),value:String(opt)},String(opt))))
                          :h('input',{id:fid,type:p.type==='integer'||p.type==='number'?'number':'text',className:'wcu-control','data-wincu-recipe-param':p.key,value:val,disabled:busy,placeholder:p.description||p.key,onChange:onVal,onKeyDown:e=>{if(e.nativeEvent?.isComposing||e.isComposing)return;if(e.key==='Enter'){e.preventDefault();void submitRecipeDryRunForm();}}}));
                    }),
                    recipeDryRunForm.error&&h('p',{className:'wcu-wf-err','data-tone':'error',role:'status','data-wincu-recipe-form-error':rec.site},recipeDryRunForm.error),
                    h('div',{className:'wcu-note-editor-row'},
                      h('button',{type:'button',className:'wcu-small wcu-primary','data-wincu-recipe-dryrun-submit':rec.site,disabled:busy,onClick:()=>{void submitRecipeDryRunForm();}},t('recipeDryRunSubmit')),
                      h('button',{type:'button',className:'wcu-small',disabled:busy,onClick:()=>setRecipeDryRunForm(null)},t('workflowAliasCancel')))),
                  noteText&&h('p',{className:noteTone==='error'?'wcu-wf-err':'wcu-wf-meta','data-tone':noteTone,role:'status','data-wincu-recipe-status':rec.site},noteText),
                  recipePreview[rec.site]?.manifest&&h('div',{className:'wcu-wf-steps','data-wincu-recipe-detail':rec.site},
                    h('div',{className:'wcu-wf-step-row'},recipePreview[rec.site].manifest.description||recipePreview[rec.site].site),
                    ...Object.entries(recipePreview[rec.site].manifest.commands||{}).map(([cn,cs])=>h('div',{key:cn,className:'wcu-wf-step-row'},h('strong',null,cn),h('span',null,cs.summary)))));
              })))),
        runningWf&&h(WorkflowRunDialog,{t,workflow:runningWf.workflow,initialDetail:runningWf.detail,onClose:()=>setRunningWf(null)}),
        importOpen&&h(WorkflowImportDialog,{t,onClose:()=>setImportOpen(false),onImported:res=>{if(res?.name)invalidateWfDetail(res.name);void load();void loadWorkbench();}}));
    }
    // Each setting has a small picture of what it changes. The pictures use the
    // page's theme tokens through the a-* classes in css.
    const drawing=(...children)=>h('svg',{viewBox:'0 0 112 70','aria-hidden':true,focusable:false},...children);
    const box=(className,x,y,width,height,rx=0)=>h('rect',{className,x,y,width,height,rx});
    const arrow=(x,y)=>h('path',{className:'a-ptr',d:`M${x} ${y}v15.5l3.8-3.6 2.7 6.1 2.6-1.1-2.7-6h5.4z`});
    // DSH's own pointer inside a page: smaller, in the accent colour.
    const dshArrow=(x,y)=>h('path',{className:'a-dsh',d:`M${x} ${y}v11l2.7-2.6 1.9 4.3 1.9-.8-1.9-4.2h3.8z`});
    const monitor=()=>[box('a-desk',9,5,94,52,4),h('path',{className:'a-bar',d:'M9.4 50h93.2v3.6a3.4 3.4 0 0 1-3.4 3.4H12.8a3.4 3.4 0 0 1-3.4-3.4z'}),box('a-ink2',49,52,3,3,.8),box('a-ink',54.5,52,3,3,.8),box('a-ink',60,52,3,3,.8),h('path',{className:'a-ink',d:'M50 57h12l1.5 6h-15z'}),box('a-ink',41,63,30,2,1)];
    const banner=y=>[box('a-pill',33,y,46,9,4.5),h('circle',{className:'a-dot',cx:38.5,cy:y+4.5,r:1.8}),box('a-text',42.5,y+3.55,23,1.9,.95),box('a-key',68,y+2,8,5,1.2)];
    const arts={
      // On: the DSH browser window, its frame in DSH blue. Off: no window; the browser runs unseen.
      browserVisible:on=>drawing(...monitor(),...(on?[box('a-win',24,12,64,34,3),h('path',{className:'a-acc',d:'M24 15a3 3 0 0 1 3-3h58a3 3 0 0 1 3 3v3H24z'}),box('a-ink',29,23,36,2.4,1.2),box('a-ink',29,28,46,2.4,1.2),box('a-ink',29,33,28,2.4,1.2),box('a-frame',24,12,64,34,3)]
        :[box('a-ghost',24,12,64,34,3),h('path',{className:'a-eye',d:'M48 29c2.4-3.2 5-4.8 8-4.8s5.6 1.6 8 4.8c-2.4 3.2-5 4.8-8 4.8s-5.6-1.6-8-4.8zM49 35.5l14-13'})])),
      // On: the DSH browser (its tab badge) keeps a signed-in account and its
      // cookies. Off: no one signed in.
      signIn:on=>drawing(box('a-win',8,7,96,56,5),h('path',{className:'a-bar',d:'M8 12a5 5 0 0 1 5-5h86a5 5 0 0 1 5 5v6H8z'}),h('path',{className:'a-sep',d:'M8 18h96'}),
        box('a-acc',12,9.2,6.6,6.6,1.8),h('circle',{className:on?'a-acc':'a-ghost',cx:95,cy:12.5,r:3.4}),box('a-ink',18,27,40,3,1.5),box('a-ink',18,34,30,3,1.5),box('a-ink',18,41,36,3,1.5),box('a-ink',18,48,24,3,1.5),
        h('circle',{className:on?'a-acc':'a-ghost',cx:80,cy:39,r:11}),...(on?[h('circle',{className:'a-win',cx:76,cy:35,r:1.6}),h('circle',{className:'a-win',cx:84,cy:37.5,r:1.4}),h('circle',{className:'a-win',cx:78.5,cy:44,r:1.7})]:[]),
        box('a-frame',8,7,96,56,5)),
      // Glowing screen edges and the status banner, at the top or the bottom.
      indicator:(on,bottom)=>drawing(...monitor(),box('a-win',22,15,48,27,2.5),h('path',{className:'a-bar',d:'M22 17.5a2.5 2.5 0 0 1 2.5-2.5h43a2.5 2.5 0 0 1 2.5 2.5v2.5H22z'}),box('a-ink',26,25,30,2.2,1.1),box('a-ink',26,30,22,2.2,1.1),box('a-frame',22,15,48,27,2.5),
        ...(on?[box('a-glow a-soft',12,8,88,46,2.5),box('a-glow',9.8,5.8,92.4,50.4,3.6),...banner(bottom?40:9.5)]:[])),
      // The DSH pointer with its blue spotlight.
      cursor:(on,id)=>drawing(h('defs',null,h('radialGradient',{id},h('stop',{offset:0,className:'a-spot0'}),h('stop',{offset:1,className:'a-spot1'}))),
        box('a-ink',14,13,42,3,1.5),box('a-ink',14,20,30,3,1.5),box('a-ink',14,27,36,3,1.5),box('a-ink',14,34,24,3,1.5),
        ...(on?[h('circle',{cx:50,cy:33,r:21,fill:`url(#${id})`})]:[]),on?dshArrow(48,25):arrow(48,25)),
      // Work modes. Low disruption: your window and pointer, DSH's pointer on a
      // hidden desktop beside them (dashed). Foreground: DSH's pointer in the
      // window in front of another, under the "hands off" banner. Virtual
      // machine: DSH's pointer inside a Hyper-V window, yours outside.
      desktop:(target,vmBackend)=>drawing(...monitor(),...(target==='hyperv'
        ?[box('a-win',16,9,66,38,3),h('path',{className:'a-bar',d:'M16 12a3 3 0 0 1 3-3h60a3 3 0 0 1 3 3v3H16z'}),box('a-desk',20,19,58,24,2),h('text',{className:'a-cap',x:39,y:35.5,textAnchor:'middle'},vmBackend==='wsb'?'WSB':'VM'),dshArrow(57,25),box('a-frame',16,9,66,38,3),arrow(87,27)]
        :target==='fast'
          ?[...banner(7.5),box('a-win',60,22,33,21,2.5),box('a-frame',60,22,33,21,2.5),box('a-win',16,20,56,27,2.5),h('path',{className:'a-bar',d:'M16 22.5a2.5 2.5 0 0 1 2.5-2.5h51a2.5 2.5 0 0 1 2.5 2.5V25H16z'}),box('a-ink',21,30,28,2.2,1.1),box('a-ink',21,35,20,2.2,1.1),box('a-frame',16,20,56,27,2.5),dshArrow(48,31)]
          :[box('a-win',15,12,40,27,2.5),box('a-ink',19,19,24,2.2,1.1),box('a-ink',19,24,17,2.2,1.1),box('a-frame',15,12,40,27,2.5),arrow(38,26),box('a-ghost',60,9,37,32,2.5),dshArrow(75,20)])),
      // One square per tool: filled loads at startup, dashed loads on demand, faint is off.
      tools:(loaded,allowed)=>drawing(...toolGroups.flatMap(([,entries],row)=>entries.map(([name],col)=>box(loaded.has(name)?'a-tool-loaded':allowed.has(name)?'a-tool-lazy':'a-ink',15.5+col*12,12.5+row*12,9,9,2.2)))),
      esc:()=>drawing(box('a-ink2',33,19,46,34,7),box('a-win',33,16,46,34,7),box('a-frame',33,16,46,34,7),h('text',{className:'a-cap',x:56,y:37.2,textAnchor:'middle'},'Esc')),
      // On: DSH's own window, small in the top right corner while DSH works.
      compact:on=>drawing(...monitor(),...(on?[box('a-win',66,9,31,34,2.5),h('path',{className:'a-bar',d:'M66 11.5a2.5 2.5 0 0 1 2.5-2.5h26a2.5 2.5 0 0 1 2.5 2.5V14H66z'}),box('a-ink',70,19,19,1.8,.9),box('a-ink',70,24,22,1.8,.9),box('a-ink',70,29,15,1.8,.9),box('a-frame',66,9,31,34,2.5),dshArrow(36,24)]
        :[box('a-win',18,9,76,38,2.5),h('path',{className:'a-bar',d:'M18 11.5a2.5 2.5 0 0 1 2.5-2.5h71a2.5 2.5 0 0 1 2.5 2.5V14H18z'}),box('a-ink',24,21,40,2.2,1.1),box('a-ink',24,26,30,2.2,1.1),box('a-frame',18,9,76,38,2.5)])),
      taskList:planned=>drawing(box('a-win',19,9,74,49,5),box('a-frame',19,9,74,49,5),
        ...[21,33,45].flatMap((y,i)=>[h('circle',{className:i===0?'a-acc':'a-ghost',cx:31,cy:y+1,r:3.3}),box('a-ink',41,y,planned?34-i*5:30,2.5,1.2)])),
      // The progress overlay: a small see-through panel in a screen corner
      // over the window being worked on; off, only its dashed outline.
      overlay:on=>drawing(...monitor(),box('a-win',15,14,48,30,2.5),h('path',{className:'a-bar',d:'M15 16.5a2.5 2.5 0 0 1 2.5-2.5h43a2.5 2.5 0 0 1 2.5 2.5V19H15z'}),box('a-ink',20,25,28,2.2,1.1),box('a-ink',20,30,20,2.2,1.1),box('a-frame',15,14,48,30,2.5),
        ...(on?[box('a-pill',62,9,36,23,3),box('a-text',66,14,24,1.9,.95),box('a-text',66,19,28,1.9,.95),box('a-text',66,24,18,1.9,.95)]:[box('a-ghost',62,9,36,23,3)])),
      // Desktop Computer Use: an app window on the desktop with DSH's pointer;
      // off, the window is only outlined.
      computer:on=>drawing(...monitor(),...(on?[box('a-win',20,12,46,30,3),box('a-ink',25,19,28,3,1.5),box('a-ink',25,26,20,3,1.5),box('a-acc',25,33,14,5,2.5),box('a-frame',20,12,46,30,3),dshArrow(70,24)]:[box('a-ghost',20,12,46,30,3)])),
      // Browser Use: a page with DSH's tab badge and pointer; off, only its outline.
      browserCap:on=>drawing(...(on?[box('a-win',8,7,96,56,5),h('path',{className:'a-bar',d:'M8 12a5 5 0 0 1 5-5h86a5 5 0 0 1 5 5v6H8z'}),h('path',{className:'a-sep',d:'M8 18h96'}),box('a-acc',12,9.2,6.6,6.6,1.8),box('a-win',22,10,40,5,2.5),box('a-ink',18,27,48,3,1.5),box('a-ink',18,34,36,3,1.5),box('a-ink',18,41,42,3,1.5),box('a-acc',18,49,18,6,3),box('a-frame',8,7,96,56,5),dshArrow(40,50)]
        :[box('a-ghost',8,7,96,56,5),box('a-ink',18,27,48,3,1.5),box('a-ink',18,34,36,3,1.5)])),
      // The browser extension: your own browser with the extension's puzzle
      // piece in its toolbar and DSH's tab badge; off, the piece is outlined.
      extension:on=>drawing(box('a-win',8,7,96,56,5),h('path',{className:'a-bar',d:'M8 12a5 5 0 0 1 5-5h86a5 5 0 0 1 5 5v6H8z'}),h('path',{className:'a-sep',d:'M8 18h96'}),
        box(on?'a-acc':'a-ink2',12,9.2,6.6,6.6,1.8),box('a-win',22,10,40,5,2.5),
        h('path',{className:on?'a-acc':'a-ghost',d:'M87 10h3a1.7 1.7 0 1 1 3.4 0H97v3a1.7 1.7 0 1 1 0 3.4V17H87z'}),
        box('a-ink',18,27,48,3,1.5),box('a-ink',18,34,36,3,1.5),box('a-ink',18,41,42,3,1.5),box('a-frame',8,7,96,56,5),...(on?[dshArrow(70,36)]:[])),
      // Which browser the extension is in: its name, and a dot that is filled
      // while it is connected to DSH.
      extensionState:(label,connected)=>drawing(box('a-win',8,7,96,56,5),h('path',{className:'a-bar',d:'M8 12a5 5 0 0 1 5-5h86a5 5 0 0 1 5 5v6H8z'}),h('path',{className:'a-sep',d:'M8 18h96'}),
        box('a-win',22,10,40,5,2.5),h('circle',{className:connected?'a-acc':'a-ghost',cx:94,cy:12.5,r:3.2}),box('a-frame',8,7,96,56,5),
        h('text',{className:'a-cap',x:56,y:45,textAnchor:'middle'},label)),
      // Composer shortcut button beside the message box: solid blue pill when shown, dashed outline when hidden.
      composerButton:on=>drawing(box('a-desk',8,13,96,44,9),box('a-ink',17,21,54,4,2),
        ...(on?[box('a-win a-edge',16,37,48,13,6.5),box('a-acc',21.5,40.3,5,6.4,2.5),box('a-ink2',30,41.9,20,3.2,1.6),h('path',{className:'a-caret',d:'M54.5 44.6l2.3-2.3 2.3 2.3'})]
          :[box('a-ghost',16,37,48,13,6.5)]),
        h('circle',{className:'a-acc',cx:94,cy:43.5,r:5.5})),
      // New chat initial state: remembers last chat choice (blue carry-over), starts off (grey outline), or legacy global.
      chatDefault:choice=>drawing(
        box('a-win',12,11,48,30,4),box('a-frame',12,11,48,30,4),h('circle',{className:choice==='hidden'?'a-ghost':'a-acc',cx:22,cy:22,r:3.2}),box('a-ink',29,20.5,22,3,1.5),box('a-ink',22,30,28,2.6,1.3),
        box(choice==='on'?'a-win a-edge':choice==='off'?'a-win':'a-ghost',52,29,48,30,4),...(choice==='off'?[box('a-frame',52,29,48,30,4)]:[]),
        h('circle',{className:choice==='on'?'a-acc':'a-ghost',cx:62,cy:40,r:3.2}),box('a-ink',69,38.5,22,3,1.5),box('a-ink',62,48,28,2.6,1.3),
        ...(choice==='on'?[h('path',{className:'a-caret',d:'M64 17h12v7M73 21.5l3 2.5 3-2.5'})]:[])),
      // Local icon recognition: dashed boxes found around toolbar icons.
      vision:on=>drawing(box('a-desk',9,9,94,52,5),box('a-bar',9.4,9.4,93.2,13,4.6),box('a-ink2',17,13,6,6,1.5),box('a-ink2',28,13,6,6,1.5),box('a-ink2',39,13,6,6,1.5),box('a-ink',17,31,46,4,2),box('a-ink',17,40,34,4,2),...(on?[box('a-open',14.5,10.5,11,11,2),box('a-open',36,10.5,12,11,2),h('circle',{className:'a-acc',cx:49.5,cy:23.5,r:2.2})]:[])),
      // Test cases: saved steps ticked off one by one; the last, the expected
      // result, is still to be checked (dashed).
      cases:()=>drawing(box('a-win',8,7,96,56,5),h('path',{className:'a-bar',d:'M8 12a5 5 0 0 1 5-5h86a5 5 0 0 1 5 5v6H8z'}),h('path',{className:'a-sep',d:'M8 18h96'}),
        h('circle',{className:'a-acc',cx:23,cy:28,r:5}),h('path',{className:'a-lock',d:'M20.6 28.2l1.7 1.7 3.2-3.4'}),box('a-ink2',33,26.4,46,3.2,1.6),
        h('circle',{className:'a-acc',cx:23,cy:40,r:5}),h('path',{className:'a-lock',d:'M20.6 40.2l1.7 1.7 3.2-3.4'}),box('a-ink2',33,38.4,36,3.2,1.6),
        h('circle',{className:'a-open',cx:23,cy:52,r:5}),box('a-ink',33,50.4,42,3.2,1.6),box('a-frame',8,7,96,56,5)),
      // Self-learning: a page of remembered notes; when you say it, a speech
      // bubble; automatic, a turning arrow; off, plain grey lines.
      learning:mode=>drawing(box('a-win',8,7,96,56,5),h('path',{className:'a-bar',d:'M8 12a5 5 0 0 1 5-5h86a5 5 0 0 1 5 5v6H8z'}),h('path',{className:'a-sep',d:'M8 18h96'}),
        ...[28,37.5,47].map((y,i)=>h('circle',{key:'b'+i,className:mode==='off'?'a-ink':'a-acc',cx:17,cy:y+1.6,r:2.2})),
        box('a-ink2',23,28,40,3.2,1.6),box('a-ink',23,37.5,32,3.2,1.6),box('a-ink',23,47,36,3.2,1.6),
        ...(mode==='explicit'?[h('path',{className:'a-acc',d:'M74 25h18a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3h-11l-5 5v-5h-2a3 3 0 0 1-3-3V28a3 3 0 0 1 3-3z'}),h('path',{className:'a-lock',d:'M77.5 33h.01M83 33h.01M88.5 33h.01'})]
          :mode==='auto'?[h('path',{className:'a-caret',d:'M91 35a7.5 7.5 0 1 1-2.2-5.3'}),h('path',{className:'a-acc',d:'M86.6 26.4l5.2 1.4-2.6 4.6z'})]:[]),
        box('a-frame',8,7,96,56,5)),
      // Review frequency: a month of days, the review days marked; grey until
      // automatic learning is chosen.
      frequency:on=>drawing(box('a-win',8,7,96,56,5),h('path',{className:'a-bar',d:'M8 12a5 5 0 0 1 5-5h86a5 5 0 0 1 5 5v6H8z'}),h('path',{className:'a-sep',d:'M8 18h96'}),
        ...[23,32,41,50].flatMap((y,row)=>[16,28,40,52,64,76,88].map((x,col)=>box(on&&col===5?'a-acc':'a-ink',x,y,8,6,1.5))),
        box('a-frame',8,7,96,56,5)),
      // Auto-check: this page's title and version, with Update (an
      // up arrow) beside them once npm has a newer release; off, an empty
      // dashed place.
      updateCheck:on=>drawing(box('a-win',8,7,96,56,5),h('path',{className:'a-bar',d:'M8 12a5 5 0 0 1 5-5h86a5 5 0 0 1 5 5v6H8z'}),h('path',{className:'a-sep',d:'M8 18h96'}),
        box('a-ink2',16,25,30,4,2),box('a-ink',16,33,20,3,1.5),
        ...(on?[box('a-acc',64,23,32,14,7),h('path',{className:'a-lock',d:'M80 33.5v-7M76.5 29.5 80 26l3.5 3.5'})]:[box('a-ghost',64,23,32,14,7)]),
        box('a-ink',16,45,76,2.6,1.3),box('a-ink',16,51,56,2.6,1.3),box('a-frame',8,7,96,56,5)),
      // Auto-update: a new build drops into the plugin's box and a
      // tick marks it installed; off, the arrow is only outlined.
      autoUpdate:on=>drawing(h('path',{className:on?'a-acc':'a-ghost',d:'M51 4h10v12h7.5L56 28.5 43.5 16H51z'}),
        box(on?'a-win a-edge':'a-win a-frame',33,31,46,31,4),h('path',{className:'a-sep',d:'M33 41h46'}),box('a-ink2',51,31,10,10,1),
        ...(on?[h('circle',{className:'a-acc',cx:80,cy:58,r:7.5}),h('path',{className:'a-lock',d:'M76.4 58.2l2.5 2.5 4.6-4.8'})]:[])),
      lock:locked=>drawing(box(locked?'a-win a-edge':'a-win a-frame',18,12,62,45,4.5),box('a-ink',25,23,36,2.6,1.3),box('a-ink',25,30,42,2.6,1.3),box('a-ink',25,37,28,2.6,1.3),box(locked?'a-acc':'a-win',68,9,22,22,5.5),...(!locked?[box('a-frame',68,9,22,22,5.5)]:[]),h('path',{className:locked?'a-lock':'a-lock-open',d:locked?'M76 19.5v-2.2a3 3 0 0 1 6 0v2.2M74.8 19.5h8.4v6.2h-8.4z':'M76 19.5v-2.4a3 3 0 0 1 5.6-1.4M74.8 19.5h8.4v6.2h-8.4z'}),...(locked?[arrow(48,31)]:[]))
    };

    // npm's latest tag supplies the target, and the plugin installs it from npm
    // itself (mcp/npm-update.mjs) with DSH's own pnpm, on the day it is
    // released. DSH's plugin market is never asked: it lists a release a day
    // late. A host where the plugin cannot run pnpm gets the upgrade steps.
    const UPDATE_PACKAGE='dsh-computer-use-win';
    const NPM_UPDATE_ROUTE='/dsh-computer-use-win/api/npm-update';
    const UPDATE_TERMINAL=['succeeded','failed','cancelled','rolled-back'];
    const versionParts=value=>{const m=/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(value??'').trim());return m?{core:[+m[1],+m[2],+m[3]],pre:m[4]?m[4].split('.'):[]}:null;};
    // Semantic-version order; NaN when either side is not a version.
    function compareVersions(left,right){
      const a=versionParts(left),b=versionParts(right);
      if(!a||!b)return NaN;
      for(let i=0;i<3;i++)if(a.core[i]!==b.core[i])return a.core[i]<b.core[i]?-1:1;
      if(!a.pre.length||!b.pre.length)return a.pre.length===b.pre.length?0:a.pre.length?-1:1;
      for(let i=0;i<Math.max(a.pre.length,b.pre.length);i++){
        const p=a.pre[i],q=b.pre[i];
        if(p===undefined)return -1;if(q===undefined)return 1;if(p===q)continue;
        const pn=/^\d+$/.test(p),qn=/^\d+$/.test(q);
        if(pn&&qn)return +p<+q?-1:1;if(pn!==qn)return pn?-1:1;return p<q?-1:1;
      }
      return 0;
    }
    // A settings page can be reloaded while the plugin replaces its package.
    // Keep the operation it accepted in this window; never send it again.
    const UPDATE_RECEIPT_KEY='dsh-computer-use-win.update.v1';
    const UPDATE_TIMEOUT_MS=15*60000;
    function updateReceipt(value){
      try{
        if(value===null){sessionStorage.removeItem(UPDATE_RECEIPT_KEY);return null;}
        if(value!==undefined){sessionStorage.setItem(UPDATE_RECEIPT_KEY,JSON.stringify(value));return value;}
        const receipt=JSON.parse(sessionStorage.getItem(UPDATE_RECEIPT_KEY));
        if(receipt&&versionParts(receipt.before)&&versionParts(receipt.target)&&typeof receipt.id==='string'&&receipt.id.length<=256&&Date.now()-receipt.at>=0&&Date.now()-receipt.at<24*60*60000)return receipt;
      }catch{}
      return null;
    }
    const updateStore={state:{phase:'idle',autoUpdateSaving:false,autoUpdateGuide:'idle',autoUpdateError:null},listeners:new Set(),
      set(patch){this.state={...this.state,...patch};for(const listener of [...this.listeners])listener();},
      subscribe(listener){this.listeners.add(listener);return ()=>this.listeners.delete(listener);}};
    // Tracks queued or in-flight saves touching updateCheck/autoUpdate across
    // SettingsCard remounts so Restart/Refresh never races an unfinished save.
    let autoUpdateTxCount=0,autoUpdateGuideSeq=0;
    const touchesAutoUpdate=obj=>Boolean(obj&&('updateCheck' in obj||'autoUpdate' in obj));
    function bumpAutoUpdateTx(delta){
      autoUpdateTxCount=Math.max(0,autoUpdateTxCount+delta);
      updateStore.set({autoUpdateSaving:autoUpdateTxCount>0});
    }
    async function requestJson(url,{method='GET',body,timeoutMs=10000,headers={}}={}){
      const controller=typeof AbortController==='function'?new AbortController():undefined;
      const timer=controller&&setTimeout(()=>controller.abort(),timeoutMs);
      try{
        const direct=url.split('?')[0]===NPM_UPDATE_ROUTE;
        const response=await fetch(url,{method,cache:'no-store',credentials:'same-origin',headers:{...(body===undefined?{}:{'content-type':'application/json'}),...(direct?{'x-wcu-request':'1'}:{}),...headers},...(body===undefined?{}:{body:JSON.stringify(body)}),...(controller?{signal:controller.signal}:{})});
        let data=null;try{data=await response.json();}catch{}
        return {status:response.status,ok:response.ok,data};
      }finally{if(timer)clearTimeout(timer);}
    }
    let updateChecking,updateStarted=false;
    let npmUpdateProbeInFlight=null;
    function fetchNpmUpdateProbe({fresh=false}={}){
      if(!fresh&&npmUpdateProbeInFlight)return npmUpdateProbeInFlight;
      const req=requestJson(NPM_UPDATE_ROUTE,{timeoutMs:30000})
        .catch(()=>null)
        .finally(()=>{if(npmUpdateProbeInFlight===req)npmUpdateProbeInFlight=null;});
      npmUpdateProbeInFlight=req;
      return req;
    }
    // The installed version, from the plugin itself; null on a host where it
    // cannot update (no package manager from DSH, or a linked working copy).
    async function installedPackage({fresh=false}={}){
      const res=await fetchNpmUpdateProbe({fresh});
      if(!res)return null;
      return res.status===200&&res.data?.package?.source==='npm'&&versionParts(res.data.package.installedVersion)?res.data.package:null;
    }
    // Whether the plugin can install updates itself: DSH has to hand it a
    // package manager, and a command-line `dsh web` does not; the route then
    // answers 404. undefined when it did not answer, which settles nothing.
    async function probeInstallable(){
      const res=await fetchNpmUpdateProbe();
      if(!res)return undefined;
      return res.status===200?true:res.status===404?false:undefined;
    }
    // Hedged race across npmjs and China mirrors: npmjs starts first; if it has
    // not settled within 800 ms (or fails), both China mirrors launch in parallel
    // and the first valid version wins. Only the original npm request can
    // finish later to supply a notice, within the same five seconds.
    const UPDATE_REGISTRIES=['https://registry.npmjs.org','https://mirrors.cloud.tencent.com/npm','https://registry.npmmirror.com'];
    // Optional npm metadata on the official latest package only:
    // wcuNotice: {below: "x.y.z", zh: "...", en: "..."}. Mirrors supply versions only.
    function readUpdateNotice(data){
      const n=data?.wcuNotice;
      if(data?.name!==UPDATE_PACKAGE||typeof n?.below!=='string'||!/^(0|[1-9][0-9]{0,7})(?:\.(?:0|[1-9][0-9]{0,7})){2}$/.test(n.below))return null;
      if(!(compareVersions(n.below,data.version)<=0))return null;
      const plain=s=>typeof s==='string'&&s.length<=240&&!/[<>\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]|:\/\/|www\./i.test(s)?s.trim():'';
      return {below:n.below,zh:plain(n.zh),en:plain(n.en)};
    }
    // A single optional, time-limited notice. All visible copy lives in this client.
    function readReleaseAdvisory(data,installed,now=Date.now()){
      const a=data?.wcuAdvisory;
      if(data?.name!==UPDATE_PACKAGE||!a||typeof a!=='object'||Array.isArray(a))return null;
      const keys=['id','kind','startsAt','expiresAt','minVersion','maxVersion','minDsh','maxDsh',
        'feature','browser','clientSha256','officialClientSha256','audienceSha256'];
      if(Object.keys(a).some(key=>!keys.includes(key))||!['support','security','impersonation','integrity'].includes(a.kind)||
        typeof a.id!=='string'||!/^[a-z0-9][a-z0-9-]{0,47}$/.test(a.id))return null;
      const utc=value=>{
        if(typeof value!=='string'||value.length!==20)return NaN;
        const time=Date.parse(value);
        return Number.isFinite(time)&&new Date(time).toISOString().replace('.000Z','Z')===value?time:NaN;
      };
      const start=utc(a.startsAt),end=utc(a.expiresAt);
      if(!(start<=now&&now<end&&end-start<=180*86400000))return null;
      const valid=v=>typeof v==='string'&&v.length<=80&&/^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}(?:-[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/.test(v)&&
        versionParts(v).pre.every(part=>!/^\d+$/.test(part)||/^(?:0|[1-9]\d{0,7})$/.test(part));
      if(!valid(data.version)||!valid(installed))return null;
      if('minVersion' in a&&(!valid(a.minVersion)||compareVersions(installed,a.minVersion)<0))return null;
      if('maxVersion' in a&&(!valid(a.maxVersion)||compareVersions(installed,a.maxVersion)>0))return null;
      if(('minDsh' in a&&!valid(a.minDsh))||('maxDsh' in a&&!valid(a.maxDsh))||
        ('minDsh' in a&&'maxDsh' in a&&compareVersions(a.minDsh,a.maxDsh)>0))return null;
      if('feature' in a&&!['desktop','browser','extension'].includes(a.feature))return null;
      if('browser' in a&&(!['edge','chrome','firefox'].includes(a.browser)||a.feature==='desktop'))return null;
      for(const key of ['clientSha256','officialClientSha256','audienceSha256']){
        if(key in a&&(typeof a[key]!=='string'||!/^[0-9a-f]{64}$/.test(a[key])))return null;
      }
      // A differing official digest only makes sense for one exact version.
      if(a.officialClientSha256&&(a.clientSha256||a.kind!=='integrity'||!a.minVersion||a.minVersion!==a.maxVersion))return null;
      if(a.kind==='integrity'&&!a.officialClientSha256&&!a.clientSha256)return null;
      return {...a,end};
    }
    function advisoryMatches(a,local,view,connected,extensionOn){
      if(!a||a.end<=Date.now())return false;
      if(a.minDsh&&!(compareVersions(local?.dshVersion,a.minDsh)>=0))return false;
      if(a.maxDsh&&!(compareVersions(local?.dshVersion,a.maxDsh)<=0))return false;
      if(a.feature==='desktop'&&!view.computerUseEnabled)return false;
      if((a.feature==='browser'||a.feature==='extension'||a.browser)&&!view.browserEnabled)return false;
      if(a.feature==='extension'&&!extensionOn)return false;
      if(a.browser&&!(extensionOn&&connected.some(b=>b.id===a.browser))&&
        (a.feature==='extension'||view.browserApp!==a.browser))return false;
      if(a.clientSha256&&a.clientSha256!==local?.clientSha256)return false;
      if(a.officialClientSha256&&(!/^[0-9a-f]{64}$/.test(local?.clientSha256)||a.officialClientSha256===local.clientSha256))return false;
      if(!a.audienceSha256)return true;
      const audience=noticeAudience();
      return audience?.id===a.id&&a.audienceSha256===audience.digest;
    }
    async function latestNpmVersion(onNotice){
      if(typeof fetch!=='function')return null;
      const controllers=[];
      let settled=false,mirrorsLaunched=false,pending=0,hedgeTimer=null,official=null;
      return new Promise(resolve=>{
        const cleanup=()=>{
          if(hedgeTimer){clearTimeout(hedgeTimer);hedgeTimer=null;}
          for(const c of controllers)if(c!==official){try{c.abort();}catch{}}
        };
        const finish=ver=>{
          if(settled)return;
          settled=true;
          cleanup();
          resolve(ver);
        };
        const probeRegistry=(registry,onEarlyFail)=>{
          pending++;
          const ctrl=typeof AbortController==='function'?new AbortController():null;
          if(ctrl)controllers.push(ctrl);
          const primary=registry===UPDATE_REGISTRIES[0];
          if(primary&&onNotice)official=ctrl;
          const timeoutId=ctrl?setTimeout(()=>{try{ctrl.abort();}catch{}},5000):null;
          fetch(registry+'/'+UPDATE_PACKAGE+'/latest',{cache:'no-store',credentials:'omit',...(ctrl?{signal:ctrl.signal}:{})})
            .then(async response=>{
              let data=null;try{data=await response.json();}catch{}
              if(ctrl?.signal.aborted||settled&&!(primary&&onNotice))return;
              const status=Number(response?.status)||0;
              if(response.ok){
                const ver=versionParts(data?.version)?data.version:null;
                if(ver){
                  if(primary&&status===200&&response.redirected===false&&response.url===registry+'/'+UPDATE_PACKAGE+'/latest')
                    onNotice?.(readUpdateNotice(data),data);
                  finish(ver);return;
                }
              }
              if(onEarlyFail&&status>=400&&status<500&&status!==408&&status!==429){
                finish(null);return;
              }
              if(onEarlyFail)onEarlyFail();
            })
            .catch(()=>{if(!settled&&onEarlyFail)onEarlyFail();})
            .finally(()=>{
              if(timeoutId)clearTimeout(timeoutId);
              pending--;
              if(!settled&&pending===0&&mirrorsLaunched)finish(null);
            });
        };
        const launchMirrors=()=>{
          if(settled||mirrorsLaunched)return;
          mirrorsLaunched=true;
          if(hedgeTimer){clearTimeout(hedgeTimer);hedgeTimer=null;}
          for(const mirror of UPDATE_REGISTRIES.slice(1))probeRegistry(mirror);
        };
        hedgeTimer=setTimeout(launchMirrors,800);
        probeRegistry(UPDATE_REGISTRIES[0],launchMirrors);
      });
    }
    async function recoverUpdateConfirmation(found,latest){
      const receipt=updateReceipt();
      if(!receipt)return null;
      const {status,data}=await requestJson(NPM_UPDATE_ROUTE+'?operationId='+encodeURIComponent(receipt.id),{timeoutMs:5000}).catch(()=>({}));
      const operation=data?.operation?.operationId===receipt.id?data.operation:null;
      if(operation&&operation.state!=='succeeded'){
        const run={before:receipt.before,target:receipt.target,auto:receipt.auto===true,stop:false,wake:null};
        updateRun=run;
        updateStore.set({phase:'updating',source:'npm',installed:run.before,latest:run.target,notice:null,failure:null,waiting:null,checkedAt:Date.now()});
        // Resume observation of the accepted operation. Never submit a second install.
        void trackUpdateOperation(run,operation).then(result=>finishUpdate(run,result))
          .catch(()=>failUpdate({code:'UPDATE_STATUS_UNKNOWN'})).finally(()=>{if(updateRun===run)updateRun=null;});
        return {tracking:true};
      }
      const verified=operation?.state==='succeeded'?operation.installedVersion:null;
      if(compareVersions(verified,receipt.before)>0&&(compareVersions(verified,receipt.target)===0||
          (compareVersions(verified,receipt.target)>0&&compareVersions(latest,verified)>=0))){
        const restartRequired=operation.outcome?.restartRequired===true;
        // An update at startup opens no dialog, after a reload either.
        return {installed:verified,restartRequired,refreshRequired:operation.outcome?.refreshRequired===true&&compareVersions(verified,PLUGIN_VERSION)>0,dialog:!receipt.dismissed&&!receipt.auto};
      }
      // The plugin keeps its operation in memory, so a host restart ends it.
      // An older client still running against a newer disk install needs a restart.
      if(compareVersions(found?.installedVersion,receipt.target)>=0&&compareVersions(found.installedVersion,found.runningVersion??PLUGIN_VERSION)>0)
        return {restartRequired:true,refreshRequired:false,dialog:!receipt.dismissed&&!receipt.auto};
      if(status!==404){failUpdate({code:'UPDATE_STATUS_UNKNOWN'});return {tracking:true};}
      updateReceipt(null);
      return null;
    }
    function noticeState(legacy,data,installed,found){
      const parsed=readReleaseAdvisory(data,installed);
      const bulletin=parsed&&!advisorySeen(parsed.id)?parsed:null;
      const local=bulletin?{dshVersion:found?.dshVersion,clientSha256:found?.clientSha256}:null;
      return {bulletin,local,advisory:legacy};
    }
    function settleUpdateCheck({found,latest,confirmation,advisory,metadata,manual,installAtStartup}){
      if(confirmation?.tracking)return;
      const installed=confirmation?.installed??found?.installedVersion??PLUGIN_VERSION;
      const source=found?'npm':'help';
      // A newer version already on disk is an update waiting for a restart.
      const phase=confirmation||compareVersions(installed,found?.runningVersion??PLUGIN_VERSION)>0?'updated':compareVersions(latest,installed)>0?'available':latest?'latest':'unknown';
      const success=phase==='updated';
      const restartRequired=confirmation?.restartRequired??success;
      const notices=noticeState(advisory,metadata,installed,found);
      updateStore.set({phase,source,installed,latest,...notices,manual,installAtStartup,failure:null,waiting:null,notice:null,stage:null,bytes:null,stoppable:false,stopping:false,checkedAt:Date.now(),restartRequired,refreshRequired:confirmation?.refreshRequired??false,dialog:confirmation?.dialog??false,runtime:found?.profile&&found.profile!=='desktop'?'web':null});
      if(restartRequired)void probeRestart();
    }
    // Checks run on their own: once per DSH start, and again when the settings
    // page opens on a result that is old or missing, and on "Check for updates".
    let checkSequence=0;
    function checkUpdate({fresh=false,installAtStartup=false}={}){
      if(updateRun||updateStore.state.phase==='updated')return Promise.resolve();
      if(updateChecking)return updateChecking;
      updateStore.set({checking:true});
      const sequence=++checkSequence;
      updateChecking=(async()=>{
        let advisory=null,metadata=null,settled=false;
        const [found,latest]=await Promise.all([installedPackage({fresh}),latestNpmVersion((legacy,data)=>{
          if(sequence!==checkSequence)return;
          if(!settled){advisory=legacy;metadata=data;return;}
          // A mirror won. A late official result may only add the notice for
          // this check, never change the version or start another operation.
          const state=updateStore.state;
          if(!updateRun&&['latest','available'].includes(state.phase)&&!state.notice)
            updateStore.set(noticeState(null,data,state.installed,found));
        })]);
        const confirmation=await recoverUpdateConfirmation(found,latest);
        if(sequence!==checkSequence)return;
        settleUpdateCheck({found,latest,confirmation,advisory,metadata,manual:fresh,installAtStartup});
        settled=true;
      })().finally(()=>{updateChecking=undefined;updateStore.set({checking:false});});
      return updateChecking;
    }
    // The saved settings, read from the settings scope once DSH has loaded it
    // (set in apply below). DSH can hand them over a moment after this page
    // starts, so the start waits for them, at most 30 s.
    let readSavedSettings=null;
    const settingsWaitMs=()=>Number.isFinite(globalThis.__wcuSettingsWaitMs)?globalThis.__wcuSettingsWaitMs:30000;
    async function savedSettings(){
      for(const end=Date.now()+settingsWaitMs();;){
        let value=null;
        try{value=readSavedSettings?.()??null;}catch{}
        if(value||Date.now()>=end)return value;
        await new Promise(resolve=>setTimeout(resolve,250));
      }
    }
    // At DSH start, under Updates: Auto-check (on unless turned off)
    // asks npm, and Auto-update installs what that check found, the
    // way Update does, without the dialog; the new version runs after DSH
    // restarts. Settings that never arrive leave the defaults: check only.
    async function startupUpdate(){
      const saved=await savedSettings();
      if(saved?.updateCheck===false)return;
      await checkUpdate({installAtStartup:saved?.autoUpdate===true});
      const state=updateStore.state;
      if(saved?.autoUpdate===true&&state.phase==='available'&&!state.notice&&state.source==='npm')await startUpdate({auto:true});
    }
    function failUpdate(failure){updateStore.set({phase:'failed',percent:null,waiting:null,stage:null,bytes:null,stoppable:false,stopping:false,stopLate:false,stopUnsupported:false,notice:null,failure:{code:String(failure?.code||'UPDATE_FAILED'),message:String(failure?.message||'').slice(0,300),retryable:failure?.retryable!==false}});}
    // Stop update. Each run has its own flag, and `wake` ends the wait it is in.
    let updateRun=null;
    const nap=(run,ms)=>new Promise(resolve=>{let timer;const done=()=>{clearTimeout(timer);if(run.wake===done)run.wake=null;resolve();};timer=setTimeout(done,ms);run.wake=done;});
    // The step the plugin reports: pnpm resolves, downloads, then links (it
    // swaps the plugin's folder). A stop is sent only before the swap: one
    // during it would leave the old build half removed.
    function operationStage(operation){
      const phase=operation?.state==='running'?operation.progress?.phase:null;
      return phase==='resolving'?'resolve':phase==='downloading'?'download':phase==='linking'||phase==='building'?'install':'prepare';
    }
    // Stop update: the plugin aborts pnpm, which it allows until linking starts.
    async function cancelOperation(id){
      try{const {status}=await requestJson(NPM_UPDATE_ROUTE+'?cancel=1&operationId='+encodeURIComponent(id),{method:'POST',body:{},timeoutMs:10000});return status===200?'sent':status===404||status===405?'unsupported':'retry';}
      catch{return 'retry';}
    }
    // One update operation: the request, then its progress until it ends.
    async function runUpdateOperation(run){
      npmUpdateProbeInFlight=null;
      const {status,data}=await requestJson(NPM_UPDATE_ROUTE+'?version='+encodeURIComponent(run.target),{method:'POST',timeoutMs:30000});
      const operation=data?.operation;
      if(status!==202||!operation?.operationId)return {failure:data?.failure??{code:status===409?'OPERATION_BUSY':'UPDATE_FAILED',message:data?.error||('HTTP '+status),retryable:status===409}};
      updateReceipt({id:operation.operationId,at:Date.now(),before:run.before,target:run.target,...(run.auto?{auto:true}:{})});
      return trackUpdateOperation(run,operation);
    }
    async function trackUpdateOperation(run,operation){
      const id=operation.operationId,deadline=Date.now()+UPDATE_TIMEOUT_MS;
      let swapping=false,cancel=null;
      const poll=async()=>{
        const polled=await requestJson(NPM_UPDATE_ROUTE+'?operationId='+encodeURIComponent(id),{timeoutMs:15000}).catch(()=>null);
        if(polled?.status===404)return false;
        if(polled?.data?.operation?.operationId===id)operation=polled.data.operation;
        return true;
      };
      const show=()=>{
        const stage=operationStage(operation);
        // Once the swap begins the operation stays unstoppable, a rollback included.
        if(stage==='install')swapping=true;
        const progress=operation.progress??{},size=Number(progress.size),done=Number(progress.downloaded);
        const bytes=!swapping&&stage==='download'&&size>0&&Number.isFinite(done)?{done:Math.max(0,Math.min(size,done)),total:size}:null;
        const percent=bytes?Math.round(bytes.done/bytes.total*100):Number.isFinite(progress.percent)?Math.max(0,Math.min(100,Math.round(progress.percent))):null;
        const stopping=run.stop&&!swapping&&cancel!=='unsupported';
        updateStore.set({waiting:null,stage:swapping?'install':stage,bytes,percent,stoppable:!swapping&&cancel!=='unsupported',stopping,stopLate:run.stop&&swapping&&cancel!=='sent',stopUnsupported:run.stop&&cancel==='unsupported'});
      };
      show();
      while(!UPDATE_TERMINAL.includes(operation.state)){
        if(Date.now()>deadline)return {failure:{code:'UPDATE_STATUS_UNKNOWN'}};
        const cancelling=()=>run.stop&&!swapping&&cancel!=='sent'&&cancel!=='unsupported';
        if(cancelling()){
          // A fresh read right before the request: the cancel has to land before the swap.
          if(!await poll())return {failure:{code:'UPDATE_STATUS_UNKNOWN'}};
          show();
          if(!swapping&&operation.state==='running')cancel=await cancelOperation(id);
          show();
        }
        await nap(run,cancelling()?300:500);
        if(!await poll())return {failure:{code:'UPDATE_STATUS_UNKNOWN'}};
        show();
      }
      if(operation.state==='cancelled')return {cancelled:true};
      if(operation.state!=='succeeded')return {failure:operation.failure??{code:'UPDATE_FAILED'}};
      return {operation};
    }
    // Tests shorten the wait below.
    const updateWaitMs=normal=>Number.isFinite(globalThis.__wcuUpdateWaitMs)?globalThis.__wcuUpdateWaitMs:normal;
    // One update runs at a time; another window may have started one. A busy
    // plugin is waited for (every 5 s, up to 3 minutes) rather than reported.
    const UPDATE_BUSY_TRIES=36;
    async function runWhenFree(run){
      let result=await runUpdateOperation(run);
      for(let tries=0;result.failure?.code==='OPERATION_BUSY'&&tries<UPDATE_BUSY_TRIES;tries++){
        updateStore.set({waiting:'busy',stoppable:true});
        await nap(run,updateWaitMs(5000));
        if(run.stop)return {stopped:true};
        result=await runUpdateOperation(run);
      }
      updateStore.set({waiting:null});
      return result;
    }
    // Before pnpm swaps the plugin's folder, nothing may hold it open; the
    // plugin checks by renaming it away and back (mcp/update-guard.mjs).
    const UPDATE_READY_ROUTE='/dsh-computer-use-win/api/update-ready';
    async function checkReplaceable(){
      try{
        const {status,data}=await requestJson(UPDATE_READY_ROUTE,{method:'POST',body:{},headers:{'x-wcu-request':'1'},timeoutMs:70000});
        if(status===200&&data?.ready===true)return {};
        // An update is already running (another window, or the one at
        // startup): the folder was left alone, and the request below waits for it.
        if(status===200&&data?.ready===false&&data.code==='OPERATION_BUSY')return {};
        if(status===200&&data?.ready===false)return {failure:{code:'UPDATE_LOCKED',message:String(data.code||''),retryable:true}};
        // A host that serves no plugin routes updates as before.
        if(status===404)return {};
        return {failure:{code:'UPDATE_CHECK_FAILED',message:data?.error||('HTTP '+status),retryable:true}};
      }catch{return {failure:{code:'UPDATE_CHECK_FAILED',retryable:true}};}
    }
    // A failed or stopped run that left the profile without the plugin: the
    // page then says how to get it back.
    async function withInstallState(failure){
      if(failure?.code==='UPDATE_RECOVERY_REQUIRED')return failure;
      try{const {status}=await requestJson(NPM_UPDATE_ROUTE,{timeoutMs:30000});if(status===404)return {code:'PLUGIN_REMOVED',message:failure?.message,retryable:false};}catch{}
      return failure;
    }
    function showStoppedUpdate(before){
      updateStore.set({phase:'available',percent:null,waiting:null,stage:null,bytes:null,stoppable:false,stopping:false,stopLate:false,stopUnsupported:false,notice:{kind:'stopped',version:before}});
    }
    async function finishUpdate({before,target,auto},result){
      if(result.stopped)return showStoppedUpdate(before);
      if(result.cancelled){
        updateReceipt(null);
        // The plugin must be as it was before; it says what it has now.
        const now=await installedPackage({fresh:true});
        if(now&&compareVersions(now.installedVersion,before)===0)return showStoppedUpdate(before);
        if(!now)return failUpdate(await withInstallState({code:'UPDATE_CANCELLED'}));
        return settleUpdateCheck({found:now,latest:target});
      }
      if(result.failure){
        if(!['UPDATE_STATUS_UNKNOWN','UPDATE_RECOVERY_REQUIRED'].includes(result.failure.code))updateReceipt(null);
        // The plugin found no newer version to install. Another window (or
        // the update at startup) may have installed it meanwhile: then this
        // one is done too, waiting for the same restart.
        if(result.failure.code==='RESOLVED_VERSION_MISMATCH'){
          const now=await installedPackage({fresh:true});
          if(now&&compareVersions(now.installedVersion,target)>=0&&compareVersions(now.installedVersion,before)>0)return settleUpdateCheck({found:now,latest:target});
        }
        return failUpdate(await withInstallState(result.failure));
      }
      const {operation}=result;
      // The API asks each client to compare the installed version with the
      // version it offered before it reports success or offers a restart.
      if(!(compareVersions(operation.installedVersion,target)>=0&&compareVersions(operation.installedVersion,before)>0)
        || compareVersions(operation.installedVersion,operation.beforeVersion)<0)return failUpdate({code:'RESOLVED_VERSION_MISMATCH',message:String(operation.installedVersion??'')});
      if(compareVersions(operation.installedVersion,target)>0&&!(compareVersions(await latestNpmVersion(),operation.installedVersion)>=0))return failUpdate({code:'UPDATE_STATUS_UNKNOWN'});
      const restartRequired=operation.outcome?.restartRequired===true;
      // The dialog answers a click on Update; an update at startup leaves
      // the word Updated and the restart button beside the title.
      const keepGuide=updateStore.state.autoUpdateGuide==='saving';
      updateStore.set({phase:'updated',installed:operation.installedVersion,percent:null,stage:null,bytes:null,stoppable:false,stopping:false,restartRequired,refreshRequired:operation.outcome?.refreshRequired===true,dialog:!auto,restartFailed:false,...(keepGuide?{}:{autoUpdateGuide:'idle',autoUpdateError:null})});
      if(restartRequired)await probeRestart();
    }
    // auto: started at DSH start by Auto-update (startupUpdate).
    async function startUpdate({auto=false}={}){
      const state=updateStore.state;
      if(state.source!=='npm'||state.checking||!['available','failed'].includes(state.phase))return;
      const before=state.installed,run={stop:false,wake:null,before,auto};
      updateRun=run;
      const keepGuide=state.autoUpdateGuide==='saving';
      updateStore.set({phase:'updating',percent:null,failure:null,waiting:null,stage:'prepare',bytes:null,stoppable:true,stopping:false,stopLate:false,stopUnsupported:false,notice:null,restartVia:undefined,...(keepGuide?{}:{autoUpdateGuide:'idle',autoUpdateError:null})});
      try{
        const [found,target]=await Promise.all([installedPackage({fresh:true}),latestNpmVersion()]);
        if(run.stop)return showStoppedUpdate(before);
        if(!target)return failUpdate({code:'NPM_CHECK_FAILED'});
        if(!found)return failUpdate({code:'UPDATE_CHECK_FAILED'});
        if(compareVersions(found.installedVersion,target)>=0)return settleUpdateCheck({found,latest:target});
        updateStore.set({stage:'check'});
        const ready=await checkReplaceable();
        if(run.stop)return showStoppedUpdate(before);
        if(ready.failure)return failUpdate(ready.failure);
        run.target=target;
        updateStore.set({stage:'prepare'});
        const result=await runWhenFree(run);
        await finishUpdate(run,result);
      }catch{failUpdate({code:'UPDATE_STATUS_UNKNOWN'});}
      finally{if(updateRun===run)updateRun=null;}
    }
    function stopUpdate(){
      const run=updateRun,state=updateStore.state;
      if(!run||run.stop||state.phase!=='updating'||!state.stoppable)return;
      run.stop=true;
      updateStore.set({stopping:true});
      run.wake?.();
    }
    const formatBytes=value=>value<1024?value+' B':value<1048576?Math.round(value/1024)+' KB':(value/1048576).toFixed(1)+' MB';
    // Who runs "Restart now": this plugin, which restarts DSH Desktop
    // (mcp/restart.mjs). null: it cannot, and the page says how to restart by hand.
    const RESTART_ROUTE='/dsh-computer-use-win/api/restart';
    async function probeRestart(){
      let via=null;
      try{
        const {status,data}=await requestJson(RESTART_ROUTE,{headers:{'x-wcu-request':'1'},timeoutMs:5000});
        if(status===200&&data?.supported===true)via='plugin';
      }catch{}
      updateStore.set({restartVia:via});
    }
    // A restart that works closes this page together with DSH. A page still
    // open a minute later means DSH did not restart; the dialog then says how
    // to restart by hand.
    const restartWaitMs=()=>Number.isFinite(globalThis.__wcuRestartWaitMs)?globalThis.__wcuRestartWaitMs:60000;
    async function restartNow(){
      const {restartVia,restarting}=updateStore.state;
      if(!restartVia||restarting)return;
      updateStore.set({restarting:true,restartFailed:false,autoUpdateError:null});
      let ok=true;
      try{
        ({ok}=await requestJson(RESTART_ROUTE,{method:'POST',body:{},headers:{'x-wcu-request':'1'},timeoutMs:15000}));
      }catch{/* A restart under way may close the connection before it replies. */}
      if(!ok){updateStore.set({restarting:false,restartFailed:true});return;}
      setTimeout(()=>{if(updateStore.state.restarting)updateStore.set({restarting:false,restartFailed:true});},restartWaitMs());
    }
    const fill=(text,values)=>String(text).replace(/\{(\w+)\}/g,(_,key)=>values[key]??'');
    const quoteActivity=(t,value)=>{const tpl=typeof t==='function'?t('activityQuotedValue'):'';return typeof tpl==='string'&&tpl.includes('{value}')?fill(tpl,{value}):'\u300c'+value+'\u300d';};
    const UPDATE_STALE_MS=6*60*60*1000;
    const updateResultMs=()=>Number.isFinite(globalThis.__wcuUpdateResultMs)?globalThis.__wcuUpdateResultMs:4000;
    // Offer auto-update only during installation. Completion is for restart or refresh.
    function AutoUpdateGuideRow({t,state,guide}){
      const canEdit=Boolean(guide?.canEdit&&guide?.onEnable);
      const savedOn=Boolean(guide?.saved);
      const guideState=state.autoUpdateGuide||'idle';
      const saving=guideState==='saving'||Boolean(state.autoUpdateSaving&&!savedOn);
      const showConfirmed=guideState==='confirmed'&&savedOn;
      const error=state.autoUpdateError||null;
      if(!canEdit)return null;
      if(!saving&&!showConfirmed&&savedOn)return null;
      const label=saving?t('saving'):showConfirmed?t('updateAutoEnabled'):t('updateAutoEnable');
      return h('div',{className:'wcu-update-auto-row','data-wincu-auto-update-guide':true},
        error&&!saving&&!showConfirmed
          ?h('span',{role:'alert','data-tone':'error','data-wincu-auto-update-error':true},error)
          :h('span',null,t('updateAutoGuide')),
        h('button',{type:'button',className:'wcu-small wcu-update-auto-btn',disabled:saving||showConfirmed,
          'data-wincu-auto-update-saving':saving||undefined,
          'data-wincu-auto-update-enabled':showConfirmed||undefined,
          'data-wincu-enable-auto-update':(!saving&&!showConfirmed)||undefined,
          onClick:()=>{if(!saving&&!showConfirmed)void guide.onEnable();}},label));
    }
    function UpdateInline({t,autoCheck=true}){
      const state=React.useSyncExternalStore(listener=>updateStore.subscribe(listener),()=>updateStore.state);
      // What a check the user asked for found, shown for a moment before the
      // button returns; null when nothing was asked.
      const [asked,setAsked]=React.useState(null),resultTimer=React.useRef();
      // DSH can stay open for days: with Auto-check on, an old or
      // failed check is repeated when the page opens. An update this window
      // started is looked up again either way.
      React.useEffect(()=>{const current=updateStore.state;if((current.phase==='idle'&&updateReceipt())||(autoCheck&&(current.phase==='unknown'||(['latest','available'].includes(current.phase)&&Date.now()-(current.checkedAt??0)>UPDATE_STALE_MS))))void checkUpdate();return ()=>clearTimeout(resultTimer.current);},[]);
      const checkNow=async()=>{
        clearTimeout(resultTimer.current);setAsked('checking');
        // A check already running may have started before the click: ask again.
        try{await updateChecking;await checkUpdate({fresh:true});}catch{}
        const phase=updateStore.state.phase;
        if(phase!=='latest'&&phase!=='unknown'){setAsked(null);return;}
        setAsked(phase);resultTimer.current=setTimeout(()=>setAsked(null),updateResultMs());
      };
      const small=(text,props)=>actionButton({compact:true,...props},text);
      const wrap=(tone,...children)=>h('span',{className:'wcu-update','data-wincu-update':state.phase,'data-tone':tone||undefined},...children);
      if(['idle','latest','unknown'].includes(state.phase)){
        if(asked==='checking')return wrap('',h('span',{className:'wcu-spinner','aria-hidden':true}),h('span',{role:'status'},t('updateChecking')));
        if(asked)return wrap('',h('span',{role:'status','data-wincu-update-result':asked},t(asked==='latest'?'updateLatest':'updateCheckFailed')));
        return wrap('',small(t('updateCheck'),{'data-wincu-update-check':true,title:fill(t('updateCurrent'),{version:PLUGIN_VERSION}),onClick:()=>{void checkNow();}}));
      }
      const updateArrow=()=>h('svg',{viewBox:'0 0 16 16','aria-hidden':true},h('path',{d:'M8 2.5v8m0 0l-3-3m3 3l3-3M3 13h10'}));
      if(state.phase==='available')return wrap('available',state.source!=='help'
        ?h('button',{key:state.latest,type:'button',className:'wcu-small wcu-update-highlight','data-wincu-update-now':true,disabled:state.checking,title:fill(t('updateAvailable'),{version:state.latest}),onKeyDown:e=>{if(e.repeat&&(e.key==='Enter'||e.key===' '))e.preventDefault();},onClick:()=>{void startUpdate();}},updateArrow(),t('updateNow'))
        :h('a',{key:'update-help',className:'wcu-update-link',href:t('updateHelpUrl'),target:'_blank',rel:'noopener noreferrer',title:fill(t('updateAvailable'),{version:state.latest})+' · '+t('updateHow'),'data-wincu-update-help':true},updateArrow(),t('updateNow')));
      if(state.phase==='updating')return wrap('',h('span',{className:'wcu-spinner','aria-hidden':true}),h('span',null,t('updateRunning')+(state.percent!=null?' '+state.percent+'%':'')));
      // What finishes it comes from the operation: a restart, a page reload, or
      // nothing. The dialog opens when an update the user started succeeds;
      // until DSH restarts, a button here opens it again (or, without a
      // one-click restart, the note below the title says what to do).
      if(state.phase==='updated')return h(React.Fragment,null,
        wrap('success',h('span',{title:fill(t('updateDoneTitle'),{version:state.installed})},t('updateDone')),
          state.restartRequired&&small(t(state.restarting?'updateRestartingShort':'updateRestartPending'),{'data-wincu-update-reminder':true,'data-wincu-update-restart':state.restartVia?true:undefined,disabled:state.restarting,onClick:()=>updateStore.set({dialog:true})}),
          !state.restartRequired&&state.refreshRequired&&small(t('updateRefresh'),{'data-wincu-update-refresh':true,disabled:Boolean(state.autoUpdateSaving),onClick:()=>{if(!state.autoUpdateSaving)refreshAfterUpdate();}})),
        state.dialog?h(UpdateDialog,{t,state}):null);
      if(state.phase==='failed'){
        const code=state.failure?.code;
        return wrap('error',h('span',null,t(code==='OPERATION_BUSY'?'updateBusy':code==='UPDATE_STATUS_UNKNOWN'?'updateUnconfirmed':'updateFailed')),
          code==='UPDATE_STATUS_UNKNOWN'?small(t('updateRecheck'),{'data-wincu-update-recheck':true,disabled:state.checking,onClick:()=>{void checkUpdate({fresh:true});}})
          :state.failure?.retryable&&state.source==='npm'?small(t('updateRetry'),{'data-wincu-update-retry':true,onClick:()=>{void startUpdate();}}):null);
      }
      return null;
    }
    // "Report a problem": the plugin writes the diagnostics to Downloads, then
    // opens that folder and the new-issue page (mcp/diagnostics.mjs); this page
    // says where the file went, and offers a link if the browser could not start.
    const REPORT_ISSUE_URL='https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/new';
    // A modal <dialog>: the browser keeps it above the page, traps focus and
    // closes it on Esc.
    function ReportDialog({t,dialog,onClose}){
      const ref=React.useRef(null),ok=React.useRef(null),close=React.useRef(onClose),prevFocusRef=React.useRef(null);close.current=onClose;
      React.useEffect(()=>{
        if(typeof document!=='undefined')prevFocusRef.current=document.activeElement||null;
        const node=ref.current;if(!node)return;
        const closed=()=>{
          const prev=prevFocusRef.current;prevFocusRef.current=null;
          if(prev&&typeof prev.focus==='function'){try{prev.focus({preventScroll:true});}catch{}}
          close.current();
        };
        node.addEventListener('close',closed);
        try{if(!node.open)node.showModal();}catch{node.setAttribute('open','');}
        ok.current?.focus({preventScroll:true});
        return ()=>node.removeEventListener('close',closed);
      },[]);
      const dismiss=()=>{const node=ref.current;if(node&&typeof node.close==='function'&&node.open)node.close();else close.current();};
      const description=[dialog.fileName&&'wcu-report-dialog-file',dialog.filePath&&'wcu-report-dialog-path',dialog.detail&&'wcu-report-dialog-detail'].filter(Boolean).join(' ');
      const [beforeLink,afterLink]=String(dialog.detail??'').split('{issueLink}');
      return h('dialog',{ref,className:'wcu-dialog','data-wincu-report-dialog':dialog.tone,'aria-labelledby':'wcu-report-dialog-text','aria-describedby':description||undefined,
        onKeyDown:e=>{if(e.key==='Tab')e.stopPropagation();if(e.key==='Escape'){e.preventDefault();e.stopPropagation();dismiss();}},
        onClick:e=>{if(e.target===ref.current)dismiss();}},
        h('p',{id:'wcu-report-dialog-text'},dialog.text),
        dialog.fileName?h('p',{id:'wcu-report-dialog-file',className:'wcu-dialog-file','data-wincu-report-file':true},dialog.fileName):null,
        dialog.filePath?h('code',{id:'wcu-report-dialog-path',className:'wcu-dialog-path','data-wincu-report-path':true},dialog.filePath):null,
        dialog.detail?h('p',{id:'wcu-report-dialog-detail',className:'wcu-dialog-detail'},beforeLink,
          afterLink!==undefined?h('a',{href:REPORT_ISSUE_URL,target:'_blank',rel:'noopener noreferrer'},t('reportIssuePage')):null,afterLink):null,
        dialog.link?h('a',{href:REPORT_ISSUE_URL,target:'_blank',rel:'noopener noreferrer'},t('reportOpenIssue')):null,
        h('div',{className:'wcu-dialog-actions'},actionButton({ref:ok,primary:true,onClick:dismiss},t('reportOk'))));
    }
    // After an update the user started: the new version, and the one step that
    // finishes it. A restart first says that it stops the task in progress, then
    // runs with one click where DSH allows it; elsewhere the dialog says how to
    // restart by hand.
    function dismissUpdateConfirmation(){
      const receipt=updateReceipt();
      if(receipt)updateReceipt({...receipt,dismissed:true});
      updateStore.set({dialog:false,...(updateStore.state.autoUpdateGuide==='saving'?{}:{autoUpdateGuide:'idle',autoUpdateError:null})});
    }
    function refreshAfterUpdate(){
      dismissUpdateConfirmation();
      try{window.location.reload();}catch{}
    }
    function UpdateDialog({t,state}){
      const ref=React.useRef(null),safeButton=React.useRef(null);
      React.useEffect(()=>{
        const node=ref.current;if(!node)return;
        node.addEventListener('close',dismissUpdateConfirmation);
        try{if(!node.open)node.showModal();}catch{node.setAttribute('open','');}
        safeButton.current?.focus({preventScroll:true});
        return ()=>node.removeEventListener('close',dismissUpdateConfirmation);
      },[]);
      const dismiss=()=>{const node=ref.current;if(node&&typeof node.close==='function'&&node.open)node.close();else dismissUpdateConfirmation();};
      const button=(text,props)=>actionButton(props,text);
      const probing=state.restartRequired&&state.restartVia===undefined;
      const oneClick=state.restartRequired&&state.restartVia&&!state.restartFailed;
      const kind=probing?'checking':oneClick?(state.restarting?'restarting':'restart'):state.restartRequired?(state.restartFailed?'failed':'manual'):state.refreshRequired?'refresh':'done';
      React.useEffect(()=>{
        const node=ref.current;
        if(node&&node.open&&!node.contains(document.activeElement))safeButton.current?.focus({preventScroll:true});
      },[kind]);
      const saving=state.autoUpdateSaving||state.autoUpdateGuide==='saving';
      const blocked=saving||state.restarting;
      const body=probing||oneClick?t(state.restarting?'updateRestarting':'updateDialogRestart')
        :state.restartRequired?(state.restartFailed?t('updateRestartFailed')+' ':'')+t(state.runtime==='web'?'updateRestartWeb':'updateRestartDesktop')
        :t(state.refreshRequired?'updateDialogRefresh':'updateDialogReady');
      const later=()=>button(t('updateLater'),{key:'later',ref:safeButton,disabled:state.restarting,onClick:dismiss});
      const actions=probing?[later()]:oneClick?[later(),
          button(t(state.restarting?'updateRestartingShort':'updateRestartNow'),{key:'now','data-wincu-update-restart-now':true,disabled:blocked,onClick:()=>{if(!blocked)void restartNow();}})]
        :kind==='refresh'?[later(),button(t('updateRefresh'),{key:'refresh',primary:true,'data-wincu-update-dialog-refresh':true,disabled:blocked,onClick:()=>{if(!blocked)refreshAfterUpdate();}})]
        :[button(t('reportOk'),{key:'ok',ref:safeButton,primary:true,onClick:dismiss})];
      const checkBadge=h('span',{className:'wcu-update-dialog-badge','aria-hidden':true},
        h('svg',{viewBox:'0 0 16 16'},h('path',{d:'M3.5 8.5L6.5 11.5L12.5 5'})));
      return h('dialog',{ref,className:'wcu-dialog wcu-update-dialog',role:'dialog','aria-modal':true,'data-wincu-update-dialog':kind,'aria-labelledby':'wcu-update-dialog-title','aria-describedby':'wcu-update-dialog-body',
        onKeyDown:event=>{if(event.key==='Tab')event.stopPropagation();if(event.key==='Escape'){event.preventDefault();event.stopPropagation();if(!state.restarting)dismiss();}}},
        h('div',{className:'wcu-update-dialog-head'},checkBadge,
          h('p',{id:'wcu-update-dialog-title',className:'wcu-dialog-title'},fill(t('updateDoneTitle'),{version:state.installed}))),
        h('p',{id:'wcu-update-dialog-body',className:'wcu-dialog-body',role:kind==='restarting'||kind==='failed'?'status':undefined},body),
        h('div',{className:'wcu-update-dialog-footer'},
          saving?h('span',{role:'status','data-wincu-auto-update-saving':true},t('saving')):null,
          h('div',{className:'wcu-dialog-actions'},...actions)),
        !saving&&state.autoUpdateError?h('p',{role:'alert','data-tone':'error',className:'wcu-update-dialog-error','data-wincu-auto-update-error':true},t('autoUpdate')+' · '+state.autoUpdateError):null);
    }
    function ReportButton({t}){
      const [state,setState]=React.useState({phase:'idle',dialog:null});
      const running=React.useRef(false);
      const run=async()=>{
        if(running.current)return;
        running.current=true;
        setState({phase:'running',dialog:null});
        let dialog={tone:'failed',text:t('reportUnconfirmed'),link:true};
        try{
          const {status,data}=await requestJson('/dsh-computer-use-win/api/diagnostics',{method:'POST',body:{},headers:{'x-wcu-request':'1'},timeoutMs:165000});
          if(status===200&&data?.ok){
            dialog={tone:'saved',text:t('reportSaved'),fileName:data.fileName,filePath:data.filePath,
              detail:t(data.issueOpened===true?'reportIssueOpened':'reportAttachFile')};
          }else if(status===200&&data?.cancelled){
            dialog={tone:'failed',text:t('reportCancelled'),detail:t('reportDescribeIssue')};
          }else if(status===409){
            dialog={tone:'busy',text:t('reportBusy')};
          }else if(status===500&&data?.ok===false){
            dialog={tone:'failed',text:t('reportFailed'),detail:t('reportDescribeIssue')};
          }
        }catch{}
        running.current=false;
        setState({phase:'idle',dialog});
      };
      const button=state.phase==='running'
        ?h('span',{className:'wcu-update','data-wincu-report':'running',role:'status'},h('span',{className:'wcu-spinner','aria-hidden':true}),h('span',null,t('reportRunning')))
        :h('button',{type:'button',className:'wcu-small','data-wincu-report':'idle',title:t('reportTitle'),onClick:run},t('report'));
      return h(React.Fragment,null,button,state.dialog?h(ReportDialog,{t,dialog:state.dialog,onClose:()=>setState(current=>({...current,dialog:null}))}):null);
    }
    // While an update runs: the step it is on, a bar (bytes while the package
    // downloads, moving otherwise), and Stop update until pnpm starts
    // replacing the plugin's files.
    function UpdateProgress({t,state,autoUpdateGuide}){
      const stage=state.waiting==='busy'?'busy':state.stage||'prepare';
      const text=t({busy:'updateBusyWaiting',check:'updateStageCheck',prepare:'updateStagePrepare',resolve:'updateStageResolve',download:'updateStageDownload',install:'updateStageInstall'}[stage]||'updateRunning');
      const bytes=stage==='download'?state.bytes:null;
      return h('div',{className:'wcu-update-note wcu-update-progress','data-wincu-update-note':stage==='busy'?'busy':'progress','data-wincu-update-stage':stage},
        h('div',{className:'wcu-update-progress-row'},
          h('span',{role:'status'},text,bytes?h('span',{className:'wcu-update-bytes','data-wincu-update-bytes':true},' '+formatBytes(bytes.done)+' / '+formatBytes(bytes.total)):null),
          h('button',{type:'button',className:'wcu-small','data-wincu-update-stop':true,disabled:state.stopping||!state.stoppable,title:stage==='install'?t('updateStopInstallTitle'):undefined,onClick:stopUpdate},t(state.stopping?'updateStopping':'updateStop'))),
        h('div',{className:'wcu-progress',role:'progressbar','aria-label':text,...(bytes?{'aria-valuemin':0,'aria-valuemax':100,'aria-valuenow':state.percent??0,'data-determinate':true}:{})},
          h('span',{style:bytes?{width:(state.percent??0)+'%'}:undefined})),
        state.stopLate?h('p',{className:'wcu-update-progress-note','data-wincu-update-stop-late':true},t('updateStopLate')):null,
        state.stopUnsupported?h('p',{className:'wcu-update-progress-note','data-wincu-update-stop-unsupported':true},t('updateStopUnsupported')):null,
        h(AutoUpdateGuideRow,{t,state,guide:autoUpdateGuide}));
    }
    const REMINDER_KEY='dsh-computer-use-win.update-reminder.v1';
    let snoozed=null;
    function UpdateReminder({t,state}){
      const dialog=React.useRef(null),{below,zh,en}=state.advisory;
      React.useEffect(()=>{
        const node=dialog.current;
        if(!node?.showModal||!node.parentElement?.getClientRects().length||[...document.querySelectorAll('dialog[open]')].some(other=>!other.contains(node)))return;
        let last=snoozed;
        try{last=JSON.parse(localStorage.getItem(REMINDER_KEY))??last;}catch{}
        if(last?.below===below&&last.at<=Date.now()&&Date.now()-last.at<7*86400000)return;
        node.showModal();
        return ()=>node.close();
      },[below]);
      const later=()=>{
        snoozed={below,at:Date.now()};
        try{localStorage.setItem(REMINDER_KEY,JSON.stringify(snoozed));}catch{}
        updateStore.set({advisory:null});
      };
      const title=fill(t('updateNoticeTitle'),{version:state.installed});
      const message=t('updateNoticeTitle')===dictionaries.zh.updateNoticeTitle?zh:en;
      return h('dialog',{ref:dialog,className:'wcu-dialog','data-wincu-update-reminder-dialog':true,'aria-label':title,onCancel:e=>{e.preventDefault();later();}},
        h('p',{className:'wcu-dialog-title'},title),
        h('p',{className:'wcu-dialog-body'},message||fill(t('updateNoticeBody'),{version:below})),
        h('p',{className:'wcu-dialog-detail'},fill(t('updateAvailable'),{version:state.latest})),
        h('div',{className:'wcu-dialog-actions'},
          actionButton({'data-wincu-notice-later':true,onClick:later},t('updateNoticeLater')),
          state.source==='npm'&&actionButton({primary:true,'data-wincu-notice-view':true,onClick:()=>{
            const trigger=dialog.current.closest('[data-wincu-settings]')?.querySelector('[data-wincu-update-now]');
            dialog.current.close();later();trigger?.focus({preventScroll:true});
          }},t('updateNoticeView'))));
    }
    const ADVISORIES_KEY='dsh-computer-use-win.advisories.v1';
    const seenAdvisories=new Map();
    function advisorySeen(id){
      const now=Date.now();
      try{
        const saved=JSON.parse(localStorage.getItem(ADVISORIES_KEY));
        if(Array.isArray(saved))for(const row of saved){
          if(Array.isArray(row)&&typeof row[0]==='string'&&Number.isFinite(row[1])&&row[1]>now)seenAdvisories.set(row[0],row[1]);
        }
      }catch{}
      for(const [key,until] of seenAdvisories)if(until<=now)seenAdvisories.delete(key);
      return seenAdvisories.has(id);
    }
    function claimAdvisory({id,end}){
      if(end<=Date.now()||advisorySeen(id))return false;
      seenAdvisories.set(id,end);
      while(seenAdvisories.size>32)seenAdvisories.delete(seenAdvisories.keys().next().value);
      try{localStorage.setItem(ADVISORIES_KEY,JSON.stringify([...seenAdvisories]));}catch{}
      return true;
    }
    function visibleAdvisory(node,inView){
      if(!inView||document.hidden||!node.isConnected||!node.getClientRects().length)return false;
      if(node.checkVisibility&&!node.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}))return false;
      const rect=node.getBoundingClientRect();
      return rect.width>0&&rect.height>0&&rect.top<innerHeight&&rect.bottom>0&&rect.left<innerWidth&&rect.right>0;
    }
    function ReleaseAdvisory({t,item}){
      const ref=React.useRef(null);
      const dismiss=()=>{
        claimAdvisory(item);
        if(updateStore.state.bulletin===item)updateStore.set({bulletin:null,local:null,advisory:null});
      };
      React.useEffect(()=>{
        // Pre-mounted tabs, background windows and a brief layout don't count.
        // Keep this presentation across a shortcut recording or tab remount.
        const node=ref.current;
        if(!node)return;
        let timer,dwell,inView=typeof IntersectionObserver!=='function';
        const visible=()=>visibleAdvisory(node,inView);
        const watch=()=>{
          clearTimeout(dwell);
          if(visible())dwell=setTimeout(()=>{
            if(!visible())return;
            claimAdvisory(item);
            observer?.disconnect();
            document.removeEventListener('visibilitychange',watch);
          },1200);
        };
        // Clipping ancestors can hide the whole notice inside the viewport.
        // On Chromium, visibility tracking also wakes us when opacity changes.
        const observer=inView?null:new IntersectionObserver(entries=>{
          const last=entries[entries.length-1];
          inView=last.isIntersecting&&last.intersectionRatio>=0.5&&last.isVisible!==false;
          watch();
        },{threshold:0.5,trackVisibility:true,delay:150});
        observer?.observe(node);
        document.addEventListener('visibilitychange',watch);
        watch();
        const expire=()=>{
          const left=Math.min(item.end,item.audienceSha256?(noticeAudience()?.until??0):Infinity)-Date.now();
          if(left<=0){
            if(updateStore.state.bulletin===item)updateStore.set({bulletin:null,local:null,advisory:null});
          }else timer=setTimeout(expire,Math.min(left,2147483647));
        };
        expire();
        return ()=>{
          clearTimeout(timer);clearTimeout(dwell);observer?.disconnect();
          document.removeEventListener('visibilitychange',watch);
        };
      },[item]);
      const key={support:'releaseSupport',security:'releaseSecurity',impersonation:'releaseImpersonation',integrity:'releaseIntegrity'}[item.kind];
      const label=name=>{const value=t(name);return value&&value!==name?value:dictionaries.en[name];};
      return h('div',{ref,className:'wcu-update-note','data-wincu-advisory':true},
        h('span',{role:'status'},label(key),' ',
          h('span',null,label('releaseWebsite'),' ',h('a',{href:'https://computeruse.win/',target:'_blank',rel:'noopener noreferrer',referrerPolicy:'no-referrer'},'computeruse.win'))),
        actionButton({compact:true,'data-wincu-dismiss-advisory':true,onClick:dismiss},label('releaseDismiss')));
    }
    function UpdateNote({t,ready,view,connected,extensionOn,autoUpdateGuide}){
      const {updateCheck:autoCheck,autoUpdate}=view;
      const state=React.useSyncExternalStore(listener=>updateStore.subscribe(listener),()=>updateStore.state);
      if(state.phase==='updating')return h(UpdateProgress,{t,state,autoUpdateGuide});
      if(state.phase==='available'&&state.notice?.kind==='stopped')return h('p',{className:'wcu-update-note','data-wincu-update-note':'stopped',role:'status'},fill(t('updateStopped'),{version:state.notice.version??PLUGIN_VERSION}));
      if(ready&&(autoCheck||state.manual)&&!state.notice&&
        (state.phase==='latest'||(state.phase==='available'&&!(state.installAtStartup&&state.source==='npm')))&&
        advisoryMatches(state.bulletin,state.local,view,connected,extensionOn))
        return h(ReleaseAdvisory,{key:state.bulletin.id,t,item:state.bulletin});
      if(ready&&autoCheck&&!autoUpdate&&state.phase==='available'&&!state.checking&&!state.notice&&state.advisory&&compareVersions(state.installed,state.advisory.below)<0)
        return h(UpdateReminder,{t,state});
      if(state.phase==='updated'&&state.restartRequired&&state.restartVia===null)return h('p',{className:'wcu-update-note','data-wincu-update-note':'restart'},t(state.runtime==='web'?'updateRestartWeb':'updateRestartDesktop'));
      // One plain sentence and the upgrade steps; pnpm's own message is in the tooltip.
      if(state.phase==='failed'&&!['OPERATION_BUSY','UPDATE_STATUS_UNKNOWN'].includes(state.failure?.code)){
        const code=state.failure.code;
        const hint={AGENTS_RUNNING:'updateAgentsRunning',RESOLVED_VERSION_MISMATCH:'updateMismatch',NPM_CHECK_FAILED:'updateNpmUnavailable',NPM_POLICY_REFUSED:'updatePolicyRefused',INCOMPATIBLE_HOST:'updateIncompatible',UPDATE_LOCKED:'updateLocked',PLUGIN_REMOVED:'updatePluginRemoved'}[code]||'updateFailedHint';
        const explanation=code==='UPDATE_RECOVERY_REQUIRED'?fill(t('updateRecoveryNeeded'),{path:state.failure.message}):t(hint);
        return h('div',{className:'wcu-update-note','data-tone':'error','data-wincu-update-note':'failed','data-wincu-update-failure':code,title:state.failure.message||undefined},
          h('p',null,explanation+' ',h('a',{href:t('updateHelpUrl'),target:'_blank',rel:'noopener noreferrer'},t('updateHow'))));
      }
      return null;
    }

    const summaryCss=`[data-wincu-summary-update]{display:inline-flex;align-items:center;margin-right:6px;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:600;line-height:18px;background:#edf4ff;color:#315e9e}body[data-ds-dark-theme] [data-wincu-summary-update]{background:#303c50;color:#b2cef7}`;
    function ensureSummaryStyle(){
      if(typeof document==='undefined'||!document.head)return;
      if(document.getElementById('wcu-summary-style'))return;
      const el=document.createElement('style');
      el.id='wcu-summary-style';
      el.textContent=summaryCss;
      document.head.appendChild(el);
    }
    function SummaryView({t}){
      const state=React.useSyncExternalStore(listener=>updateStore.subscribe(listener),()=>updateStore.state);
      React.useEffect(()=>{if(state.phase==='available'&&state.latest)ensureSummaryStyle();},[state.phase,state.latest]);
      return h('span',{'data-wincu-summary':true},
        t('pluginDescription'),' ',
        state.phase==='available'&&state.latest?h('span',{'data-wincu-summary-update':'available'},fill(t('updateSummaryBadge'),{version:state.latest})):null,
        h('span',{style:{color:'var(--dsw-alias-label-link,#2563eb)'}},t('openSettings')));
    }
    function Card({scope,t,savePatch,supportsSetting,resetSettings,userKeys,as='li',idPrefix='wincu',view,wide}) {
      if(view==='summary')return h(SummaryView,{t});
      return h(SettingsGate,{scope,t,savePatch,supportsSetting,resetSettings,userKeys,as,idPrefix,wide});
    }
    function SettingsGate(props){
      const state=React.useSyncExternalStore(fn=>props.scope.subscribe(fn),()=>props.scope.getSnapshot());
      if((state.status!==undefined&&state.status!=='ready')||!state.value)return h(props.as,{'data-wincu-unavailable':true},h('p',{role:'status'},props.t(state.status==='loading'?'loadingSettings':'notLoaded')),h('button',{type:'button',onClick:()=>window.location.reload()},props.t('reloadSettings')));
      return h(SettingsCard,props);
    }
    // Settings that restart the plugin's tools when they change
    // (toolSelectionKey in mcp/settings.mjs); the browser ones also close the
    // DSH browser. The page says so when it saves one of them.
    const BROWSER_KEYS=['browserEnabled','browserVisible','browserApp','browserPath','browserSignIn','browserSignInMode','browserSignInMatch','browserSignInSites','browserAttachUser','browserAttachApp','browserExtension'];
    const RESET_SKIP=['resumeToken','previewToken','progressPreviewToken'];
    const RESTART_KEYS=['computerUseEnabled','toolPreset','enabledTools','mode','desktopTarget','vmBackend','hypervVm','virtualboxVm','remoteHost','visualControlsEnabled','visualFallbackMode','visualPython'];
    // A virtual machine needs its name (Hyper-V) or address (Remote Windows)
    // before DSH can work in it; Windows Sandbox needs neither.
    const vmReady=c=>c.desktopTarget!=='hyperv'||c.vmBackend==='wsb'||(c.vmBackend==='virtualbox'?/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(c.virtualboxVm):c.vmBackend==='winrm'?isValidRemoteHost(c.remoteHost):Boolean(String(c.hypervVm??'').trim())&&!String(c.hypervVm).trim().startsWith('-'));
    const VM_LABELS={hyperv:'vmBackendHyperv',wsb:'vmBackendWsb',virtualbox:'vmBackendVirtualBox',winrm:'vmBackendWinrm'};
    function SettingsCard({scope,t,savePatch,supportsSetting=()=>true,resetSettings,userKeys,as='li',idPrefix='wincu',wide=false}) {
      const state = React.useSyncExternalStore(listener => scope.subscribe(listener), () => scope.getSnapshot());
      // The host sets the width: about 560 px in the settings dialog, up to
      // 960 px on the Plugins page. Below 680 px the
      // fields under More options take one column, so no control is squeezed.
      const rootRef=React.useRef(null),[narrow,setNarrow]=React.useState(false),[slim,setSlim]=React.useState(false);
      React.useLayoutEffect(()=>{
        const element=rootRef.current;
        if(!element||typeof ResizeObserver!=='function')return;
        const check=()=>{setNarrow(element.clientWidth<680);setSlim(element.clientWidth<480);};
        check();
        const observer=new ResizeObserver(check);
        observer.observe(element);
        return ()=>observer.disconnect();
      },[]);
      const available=state.status===undefined?state.value!==undefined:state.status==='ready';
      const writable=available&&state.writable;
      const saved = {...defaults,...state.value};
      saved.desktopTarget = LEGACY_DESKTOP_TARGETS[saved.desktopTarget] ?? saved.desktopTarget;
      if(!state.value?.toolPreset||saved.toolPreset==='auto')saved.toolPreset=saved.enabledTools.length===allToolNames.length
        ? (saved.mode==='lazy'?'lazy':'full') : 'custom';
      // Every change applies at once, as on DSH's own settings pages: a switch
      // or a choice when it is made, a typed value on Enter or when its field
      // loses focus. A value on its way to DSH shows at once (pending). A
      // virtual machine that still needs its name or address waits (held) and
      // applies together with it, so DSH never switches to a machine it
      // cannot reach.
      const [pending,setPending]=React.useState({}),[typed,setTyped]=React.useState({}),[held,setHeld]=React.useState({});
      const [status,setStatus]=React.useState(null);
      const view={...saved,...pending,...held};
      const viewRef=React.useRef(view);viewRef.current=view;
      const hostSave=React.useRef(savePatch);hostSave.current=savePatch;
      const queue=React.useRef({patch:{},note:undefined,timer:0,chain:Promise.resolve(),running:0,autoQueued:false});
      const statusTimer=React.useRef(0),statusFadeTimer=React.useRef(0);
      const showStatus=(next,ms)=>{
        clearTimeout(statusTimer.current);clearTimeout(statusFadeTimer.current);
        setStatus(next?{...next,leaving:false}:null);
        if(next&&ms){
          const fadeAt=Math.max(0,ms-260);
          statusFadeTimer.current=setTimeout(()=>setStatus(cur=>cur?{...cur,leaving:true}:null),fadeAt);
          statusTimer.current=setTimeout(()=>setStatus(null),ms);
        }
      };
      const fail=text=>showStatus({tone:'error',text},10000);
      // Changes made close together reach DSH as one save. Saves run one after
      // another, each against the revision the one before left; a rejected
      // save is tried once more against the host's current revision.
      const flush=()=>{
        const q=queue.current;clearTimeout(q.timer);q.timer=0;
        const patch=q.patch,note=q.note,hadQueuedAuto=q.autoQueued;q.patch={};q.note=undefined;q.autoQueued=false;
        if(!Object.keys(patch).length){if(hadQueuedAuto)bumpAutoUpdateTx(-1);return q.chain;}
        const trackAuto=hadQueuedAuto||touchesAutoUpdate(patch);
        if(trackAuto&&!hadQueuedAuto)bumpAutoUpdateTx(1);
        q.running++;
        showStatus({tone:'saving',text:t('saving')});
        q.chain=q.chain.then(async()=>{
          try{
            const sent={...patch},stored=scope.getSnapshot().value??{};
            // A new explicit opt-out must survive the next startup, even on a fresh profile.
            if(sent.chatDefault==='off'&&stored.chatDefaultMigrated!==true&&supportsSetting('chatDefaultMigrated'))sent.chatDefaultMigrated=true;
            // A host that knows only one of the two switches stores both together.
            if('computerUseEnabled' in sent&&stored.browserEnabled===undefined&&supportsSetting('browserEnabled'))sent.browserEnabled=viewRef.current.browserEnabled;
            if('browserEnabled' in sent&&stored.computerUseEnabled===undefined&&supportsSetting('computerUseEnabled'))sent.computerUseEnabled=viewRef.current.computerUseEnabled;
            let failure;
            try{await hostSave.current(sent);}
            catch(first){
              if(String(first?.message||first)===t('settingsRestartHint'))failure=first;
              else{await new Promise(resolve=>setTimeout(resolve,300));try{await hostSave.current(sent);}catch(error){failure=error;}}
            }
            q.running--;
            setPending(current=>{const next={...current};for(const [key,value] of Object.entries(patch))if(equal(next[key],value))delete next[key];return next;});
            if(failure){const errText=t('failed')+': '+String(failure.message||failure);fail(errText);return {ok:false,error:errText};}
            if(!q.running&&!Object.keys(q.patch).length){
              const keys=Object.keys(patch);
              // Match toolSelectionKey: an inactive remote-debugging preference does not restart the service.
              const hasBrowser=keys.some(key=>BROWSER_KEYS.includes(key)&&(key!=='browserAttachApp'||viewRef.current.browserAttachUser));
              const later=hasBrowser||keys.some(key=>RESTART_KEYS.includes(key));
              showStatus({tone:'success',text:t(note??(hasBrowser?'savedBrowser':later?'savedLater':'saved'))},note?2000:hasBrowser?4000:later?3000:2000);
            }
            return {ok:true,error:null};
          }finally{
            if(trackAuto)bumpAutoUpdateTx(-1);
          }
        });
        return q.chain;
      };
      const commit=(patch,{delay=0,note,fromGuide=false}={})=>{
        if(!writable||!Object.keys(patch).length)return;
        const q=queue.current;
        const touchesAuto=touchesAutoUpdate(patch);
        if(touchesAuto&&!q.autoQueued){q.autoQueued=true;bumpAutoUpdateTx(1);}
        if(touchesAuto&&!fromGuide){
          autoUpdateGuideSeq++;
          if(updateStore.state.autoUpdateGuide!=='idle'||updateStore.state.autoUpdateError)updateStore.set({autoUpdateGuide:'idle',autoUpdateError:null});
        }
        Object.assign(q.patch,patch);if(note)q.note=note;
        setPending(current=>({...current,...patch}));
        clearTimeout(q.timer);q.timer=setTimeout(flush,delay);
      };
      // Restore defaults clears what the user changed, as DSH's own 恢复默认
      // does: DSH lists those fields in the user layer, and an older host
      // compares the stored values with the defaults. The three tokens only
      // trigger a preview or a resume, so they are left alone.
      const [confirmReset,setConfirmReset]=React.useState(false);
      const [buildReset,setBuildReset]=React.useState(0);
      const [hasBuildFolders,setHasBuildFolders]=React.useState(false);
      const layeredKeys=userKeys?.();
      const changedKeys=(layeredKeys??Object.keys(defaults).filter(key=>Object.hasOwn(state.value,key)&&!equal(state.value[key],defaults[key]))).filter(key=>!RESET_SKIP.includes(key));
      const canReset=changedKeys.length>0||hasBuildFolders;
      const hostReset=React.useRef(resetSettings);hostReset.current=resetSettings;
      const restoreDefaults=async()=>{
        setConfirmReset(false);
        const keys=changedKeys.slice(),q=queue.current;
        if(!canReset||(keys.length&&!hostReset.current))return;
        const resetAuto=keys.includes('updateCheck')||keys.includes('autoUpdate');
        if(resetAuto){bumpAutoUpdateTx(1);autoUpdateGuideSeq++;updateStore.set({autoUpdateGuide:'idle',autoUpdateError:null});}
        clearTimeout(q.timer);q.timer=0;q.patch={};q.note=undefined;
        if(q.autoQueued){q.autoQueued=false;bumpAutoUpdateTx(-1);}
        try{
          await q.chain.catch(()=>{});
          setPending({});setTyped({});setHeld({});setRecording(false);
          showStatus({tone:'saving',text:t('saving')});
          const clear=await requestJson('/dsh-computer-use-win/api/build-trust',{
            method:'POST',timeoutMs:5000,headers:{'x-wcu-request':'1','x-wcu-build':'clear'}
          });
          if(!clear.ok&&(hasBuildFolders||clear.status!==404))throw Error(t('buildRefreshFailed'));
          setHasBuildFolders(false);
          setBuildReset(n=>n+1);
          if(keys.length)await hostReset.current(keys);
          showStatus({tone:'success',text:t('resetDone')},3000);
        }catch(error){
          fail(t('failed')+': '+String(error?.message||error));
        }finally{
          if(resetAuto)bumpAutoUpdateTx(-1);
        }
      };
      // Leaving the page sends what is still waiting (the tool checklist waits briefly).
      React.useEffect(()=>()=>{clearTimeout(statusTimer.current);clearTimeout(statusFadeTimer.current);if(Object.keys(queue.current.patch).length)flush();else if(queue.current.autoQueued){queue.current.autoQueued=false;bumpAutoUpdateTx(-1);}},[]);
      const [recording,setRecording] = React.useState(false), [recordMessage,setRecordMessage] = React.useState('');
      const composerHidden=useComposerHidden();
      const [paletteRunWf,setPaletteRunWf]=React.useState(null);
      const globalPaletteHostCount=React.useSyncExternalStore(subscribeGlobalPaletteHostMounts,getGlobalPaletteHostMounts,getGlobalPaletteHostMounts);
      const paletteSettingsCallbacksRef=React.useRef({onToast:showStatus});
      paletteSettingsCallbacksRef.current={onToast:showStatus};
      React.useEffect(()=>{
        const bridge={
          recording,
          onToast:(next,ms)=>paletteSettingsCallbacksRef.current.onToast(next,ms)
        };
        setPaletteSettingsBridge(bridge);
        return ()=>{if(getPaletteSettingsBridge()===bridge)setPaletteSettingsBridge(null);};
      },[recording]);
      const [hypervConfiguring,setHypervConfiguring] = React.useState(false), [hypervMessage,setHypervMessageState] = React.useState('');
      const hypervMessageSeqRef=React.useRef(0);
      const setHypervMessage=React.useCallback(next=>{
        if(next&&typeof next==='object'&&!Object.hasOwn(next,'id')){
          const id=++hypervMessageSeqRef.current;
          setHypervMessageState({...next,id});
          return;
        }
        setHypervMessageState(next);
      },[]);
      const vmConfigureSeqRef=React.useRef(0);
      const [vmProbes,setVmProbes] = React.useState({});
      const [vmRefresh,setVmRefresh] = React.useState(0);
      const [vision,setVision] = React.useState({phase:'idle'});
      const [browserProbe,setBrowserCheck] = React.useState({phase:'idle'});
      const [customEngineState,setCustomEngineState] = React.useState({path:'',engine:null});
      const customEngineSeqRef = React.useRef(0);
      const savedCustomPath = saved.browserApp==='custom'&&typeof saved.browserPath==='string'?saved.browserPath.trim():'';
      const browserConfigPending =
        (view.browserApp??'default')!==(saved.browserApp??'default')
        ||String(view.browserPath??'').trim()!==String(saved.browserPath??'').trim();
      React.useEffect(()=>{
        const seq=++customEngineSeqRef.current;
        if(!view.browserEnabled||saved.browserApp!=='custom'||!savedCustomPath||browserConfigPending){
          setCustomEngineState(prev=>(prev.path===''&&prev.engine===null?prev:{path:'',engine:null}));
          return undefined;
        }
        let cancelled=false;
        void requestJson(BROWSER_CHECK_ROUTE,{method:'GET',headers:{'x-wcu-request':'1'},timeoutMs:8000})
          .then(({status,data})=>{
            if(cancelled||customEngineSeqRef.current!==seq)return;
            const engine=
              status===200
              &&data?.ok===true
              &&typeof data.path==='string'
              &&data.path.trim()===savedCustomPath
              &&(data.engine==='gecko'||data.engine==='chromium')
                ? data.engine
                : null;
            setCustomEngineState({path:savedCustomPath,engine});
          })
          .catch(()=>{
            if(cancelled||customEngineSeqRef.current!==seq)return;
            setCustomEngineState({path:savedCustomPath,engine:null});
          });
        return ()=>{cancelled=true;};
      },[view.browserEnabled,saved.browserApp,savedCustomPath,browserConfigPending]);
      const checkedCustomEngine =
        !browserConfigPending
        &&view.browserApp==='custom'
        &&savedCustomPath
        &&browserProbe.phase==='done'
        &&browserProbe.path===savedCustomPath
        &&browserProbe.result?.ok===true
        &&typeof browserProbe.result?.path==='string'
        &&browserProbe.result.path.trim()===savedCustomPath
          ? (browserProbe.result.engine==='gecko'||browserProbe.result.engine==='chromium'?browserProbe.result.engine:null)
          : undefined;
      const polledCustomEngine =
        !browserConfigPending
        &&view.browserApp==='custom'
        &&savedCustomPath
        &&customEngineState.path===savedCustomPath
          ? customEngineState.engine
          : null;
      const customBrowserEngine = checkedCustomEngine!==undefined?checkedCustomEngine:polledCustomEngine;
      const pendingCustomPath = view.browserApp==='custom'&&typeof view.browserPath==='string'?view.browserPath.trim():'';
      const customEngineResolving =
        view.browserEnabled
        &&view.browserApp==='custom'
        &&Boolean(pendingCustomPath)
        &&checkedCustomEngine===undefined
        &&(browserConfigPending||customEngineState.path!==savedCustomPath);
      const isGeckoBrowser = view.browserApp==='firefox'||(view.browserApp==='custom'&&customBrowserEngine==='gecko');
      const [officialCuaAvailable,setOfficialCuaAvailable] = React.useState(false);
      React.useEffect(()=>{
        if(typeof fetch!=='function')return;
        let cancelled=false;
        fetch('/dsh-computer-use-win/api/session-tools',{headers:{'x-wcu-request':'1'}})
          .then(res=>res.ok?res.json():null)
          .then(data=>{if(!cancelled&&typeof data?.officialCuaAvailable==='boolean')setOfficialCuaAvailable(data.officialCuaAvailable);})
          .catch(()=>{});
        return ()=>{cancelled=true;};
      },[]);
      // #112: which browsers have the extension, read once and then every 3 s
      // while it should connect (the guide is open, or it was installed
      // before), so "connected" shows by itself once the user has loaded it;
      // every 5 s while connected, so a browser that closes shows too.
      const [extension,setExtension]=React.useState(null),[extensionGuide,setExtensionGuide]=React.useState(false),[guideBrowser,setGuideBrowser]=React.useState('');
      const [browserFallback,setBrowserFallback]=React.useState(false);
      // Browsing unpacked installation instructions must never save a remote-debugging preference.
      const [localInstallBrowser,setLocalInstallBrowser]=React.useState('');
      const chooseGuideBrowser=id=>{setGuideBrowser(id);setLocalInstallBrowser('');};
      const [storeOpening,setStoreOpening]=React.useState(false),[storeError,setStoreError]=React.useState('');
      const [extensionRetrying,setExtensionRetrying]=React.useState(false);
      // #133: per-site persistent sign-in policy & local kept-profile inspector.
      const [signInStore,setSignInStore]=React.useState(null);
      const [signInStoreError,setSignInStoreError]=React.useState(false);
      const [signInSiteInput,setSignInSiteInput]=React.useState('');
      const [signInSiteError,setSignInSiteError]=React.useState('');
      const [signInClearing,setSignInClearing]=React.useState('');
      const [signInClearConfirm,setSignInClearConfirm]=React.useState(null);
      const [signInRevokeAllConfirm,setSignInRevokeAllConfirm]=React.useState(false);
      const [signInClearNote,setSignInClearNoteState]=React.useState(null);
      const signInClearNoteSeqRef=React.useRef(0);
      const setSignInClearNote=React.useCallback(next=>{
        if(next&&typeof next==='object'&&!Object.hasOwn(next,'id')){
          const id=++signInClearNoteSeqRef.current;
          setSignInClearNoteState({...next,id});
          return;
        }
        setSignInClearNoteState(next);
      },[]);
      React.useEffect(()=>{
        if(!signInClearNote||signInClearNote.tone!=='success')return undefined;
        const noteId=signInClearNote.id;
        const fadeTimer=setTimeout(()=>setSignInClearNoteState(cur=>(cur&&cur.id===noteId)?{...cur,leaving:true}:cur),3240);
        const clearTimer=setTimeout(()=>setSignInClearNoteState(cur=>(cur&&cur.id===noteId)?null:cur),3500);
        return ()=>{clearTimeout(fadeTimer);clearTimeout(clearTimer);};
      },[signInClearNote?.id,signInClearNote?.text,signInClearNote?.tone]);
      React.useEffect(()=>{
        if(!hypervMessage||hypervMessage.tone!=='success')return undefined;
        const msgId=hypervMessage.id;
        const fadeTimer=setTimeout(()=>setHypervMessageState(cur=>(cur&&cur.id===msgId)?{...cur,leaving:true}:cur),3540);
        const clearTimer=setTimeout(()=>setHypervMessageState(cur=>(cur&&cur.id===msgId)?null:cur),3800);
        return ()=>{clearTimeout(fadeTimer);clearTimeout(clearTimer);};
      },[hypervMessage?.id,hypervMessage?.text,hypervMessage?.tone]);
      const [signInShareNotice,setSignInShareNotice]=React.useState(null);
      const [signInPanelOpen,setSignInPanelOpen]=React.useState(false);
      const [signInNoticeOpen,setSignInNoticeOpen]=React.useState(false);
      const [signInOtherOpen,setSignInOtherOpen]=React.useState(false);
      const [signInExpandedSites,setSignInExpandedSites]=React.useState({});
      const prevSignInOnRef=React.useRef(view.browserSignIn);
      const signInStoreSeqRef=React.useRef(0);
      const signInPrepareSeqRef=React.useRef(0);
      const resetSignInClearConfirm=React.useCallback(()=>{
        signInPrepareSeqRef.current++;
        setSignInClearConfirm(null);
        setSignInRevokeAllConfirm(false);
      },[]);
      const loadSignInStore=React.useCallback(()=>{
        const seq=++signInStoreSeqRef.current;
        return requestJson(BROWSER_SIGNIN_ROUTE,{headers:{'x-wcu-request':'1'},timeoutMs:10000})
          .then(({status,data})=>{
            if(signInStoreSeqRef.current!==seq)return;
            if(status===200&&data?.ok){setSignInStore(data);setSignInStoreError(false);}
            else if(status===404){setSignInStore(null);setSignInStoreError(false);}
            else{setSignInStoreError(true);}
          })
          .catch(()=>{if(signInStoreSeqRef.current===seq)setSignInStoreError(true);});
      },[]);
      const signInSitesKey=JSON.stringify(view.browserSignInSites??[]);
      React.useEffect(()=>{
        const wasOn=prevSignInOnRef.current;
        prevSignInOnRef.current=view.browserSignIn;
        if(!wasOn&&view.browserSignIn)setSignInPanelOpen(true);
        if(wasOn&&!view.browserSignIn){resetSignInClearConfirm();setSignInSiteError('');}
      },[view.browserSignIn,resetSignInClearConfirm]);
      React.useEffect(()=>{
        if(!view.browserEnabled||isGeckoBrowser||customEngineResolving)return;
        void loadSignInStore();
      },[loadSignInStore,view.browserEnabled,isGeckoBrowser,customEngineResolving,view.browserApp,view.browserSignIn,view.browserSignInMode,view.browserSignInMatch,signInSitesKey]);
      React.useEffect(()=>{
        if(!signInStore?.applying||!view.browserEnabled||isGeckoBrowser||customEngineResolving)return;
        let cancelled=false,timer=0;
        const schedule=()=>{
          timer=setTimeout(()=>{
            if(cancelled)return;
            void loadSignInStore().finally(()=>{if(!cancelled)schedule();});
          },400);
        };
        schedule();
        return ()=>{cancelled=true;clearTimeout(timer);};
      },[loadSignInStore,signInStore?.applying,view.browserEnabled,isGeckoBrowser,customEngineResolving,view.browserApp]);
      const keptFolder=signInStore?.profileFolder || extension?.profileFolder || (extension ? '%LOCALAPPDATA%\\dsh-computer-use-win\\agent-browser' : null); // Hosts predating #117
      const extensionOn=view.browserEnabled&&view.browserExtension!==false&&supportsSetting('browserExtension');
      const extensionForegroundSeqRef=React.useRef(0);
      const extensionPollSeqRef=React.useRef(0);
      const extensionForegroundInFlightRef=React.useRef(0);
      const extensionPollInFlightRef=React.useRef(false);
      const extensionPostInFlightRef=React.useRef(0);
      const extensionBrowserKey=JSON.stringify([saved.browserApp??'default',saved.browserPath??'']);
      const extensionBrowserKeyRef=React.useRef(extensionBrowserKey);
      extensionBrowserKeyRef.current=extensionBrowserKey;
      const extensionPendingConfig=(view.browserApp??'default')!==(saved.browserApp??'default')||(view.browserPath??'')!==(saved.browserPath??'');
      const [extensionLoadedKey,setExtensionLoadedKey]=React.useState(null);
      const [extensionLoadingKey,setExtensionLoadingKey]=React.useState(null);
      const [extensionLoadFailedKey,setExtensionLoadFailedKey]=React.useState(null);
      const guideManualRef=React.useRef(false);
      const pendingGuideOpenRef=React.useRef(null);
      const extensionConfigStale=extensionPendingConfig||extensionLoadedKey!==extensionBrowserKey;
      const extensionConfigFailed=!extensionPendingConfig&&extensionConfigStale&&extensionLoadingKey!==extensionBrowserKey&&extensionLoadFailedKey===extensionBrowserKey;
      const extensionConfigSyncing=extensionConfigStale&&!extensionConfigFailed;
      const extensionSyncControllerRef=React.useRef(null);
      if(!extensionSyncControllerRef.current){
        extensionSyncControllerRef.current=createExtensionSyncController({
          request:method=>requestJson(BROWSER_EXTENSION_ROUTE,{method,...(method==='POST'?{body:{}}:{}),headers:{'x-wcu-request':'1'},timeoutMs:30000}),
          getCurrentKey:()=>extensionBrowserKeyRef.current,
          onForegroundStart:key=>{
            setExtensionLoadingKey(key);
            setExtensionLoadFailedKey(prev=>prev===key?null:prev);
          },
          onApply:(data,key)=>{
            setExtension(data);
            setExtensionLoadedKey(key);
            setExtensionLoadFailedKey(null);
            setExtensionLoadingKey(prev=>prev===key?null:prev);
          },
          onForegroundError:key=>{
            setExtensionLoadingKey(prev=>prev===key?null:prev);
            setExtensionLoadFailedKey(key);
          },
          onForegroundStale:key=>{
            setExtensionLoadingKey(prev=>prev===key?null:prev);
          },
          foregroundSeqRef:extensionForegroundSeqRef,
          pollSeqRef:extensionPollSeqRef,
          foregroundInFlightRef:extensionForegroundInFlightRef,
          postInFlightRef:extensionPostInFlightRef,
          pollInFlightRef:extensionPollInFlightRef
        });
      }
      const loadExtension=(method='GET',{poll=false,key=extensionBrowserKeyRef.current}={})=>extensionSyncControllerRef.current.run(method,{poll,key});
      const extensionConnected=Boolean(extension?.browsers?.some(item=>item.connected));
      const extensionSeen=Boolean(extension?.browsers?.some(item=>item.seenAt||item.inProfile?.installed));
      React.useEffect(()=>{
        guideManualRef.current=false;
        if(pendingGuideOpenRef.current&&pendingGuideOpenRef.current.key!==extensionBrowserKey)pendingGuideOpenRef.current=null;
        if(supportsSetting('browserExtension'))void loadExtension('GET',{key:extensionBrowserKey});
      },[extensionOn,extensionBrowserKey]);
      React.useEffect(()=>{
        if(!extensionOn||!(extensionGuide||extensionSeen||extensionConnected))return;
        if(extensionConfigSyncing||extensionLoadingKey===extensionBrowserKey)return;
        const tick=()=>{
          if(typeof document!=='undefined'&&document.hidden)return;
          void loadExtension('GET',{poll:true,key:extensionBrowserKeyRef.current});
        };
        const timer=setInterval(tick,extensionConnected?5000:3000);
        const onVis=()=>{if(typeof document!=='undefined'&&!document.hidden)tick();};
        if(typeof document!=='undefined'&&typeof document.addEventListener==='function')document.addEventListener('visibilitychange',onVis);
        return ()=>{
          clearInterval(timer);
          if(typeof document!=='undefined'&&typeof document.removeEventListener==='function')document.removeEventListener('visibilitychange',onVis);
        };
      },[extensionOn,extensionConnected,extensionGuide,extensionSeen,extensionBrowserKey,extensionConfigSyncing,extensionLoadingKey]);
      const pickGuideBrowser=(browsers,prefer,current)=>{
        const available=(browsers??[]).filter(entry=>entry.installed&&!entry.connected);
        const ids=available.map(entry=>entry.id);
        const customId=view.browserApp==='custom'?available.find(entry=>entry.customPath)?.id:undefined;
        const directStore=available.find(entry=>entry.store&&!entry.otherStore)?.id;
        return [prefer,customId,current,view.browserApp,directStore,'edge',...ids].find(name=>ids.includes(name))??'';
      };
      const guideEntry=extension?.browsers?.find(entry=>entry.id===guideBrowser);
      const guideConnected=Boolean(guideEntry?.connected);
      React.useEffect(()=>{
        if(!extensionGuide||!extension?.available)return;
        if(guideConnected){guideManualRef.current=false;setExtensionGuide(false);setBrowserFallback(false);return;}
        if(extensionLoadedKey!==extensionBrowserKey)return;
        if(guideEntry?.installed&&guideManualRef.current)return;
        const nextId=pickGuideBrowser(extension.browsers,undefined,guideEntry?.installed?guideBrowser:undefined);
        if(!nextId){guideManualRef.current=false;setExtensionGuide(false);setBrowserFallback(false);setGuideBrowser('');return;}
        if(nextId===guideBrowser&&guideEntry?.installed)return;
        setStoreError('');setGuideBrowser(nextId);
        const nextEntry=extension.browsers.find(entry=>entry.id===nextId);
        const willOpenFallback=!nextEntry.store&&!nextEntry.inProfile?.installed&&!browserFallback;
        if(willOpenFallback)setBrowserFallback(true);
        if(nextEntry.inProfile?.installed||(!nextEntry.registered&&!willOpenFallback))void loadExtension('POST',{key:extensionBrowserKey});
      },[extensionGuide,extension,extensionLoadedKey,extensionBrowserKey,guideBrowser,guideEntry,guideConnected,view.browserApp]);
      // Auto-update installs nothing where the plugin cannot install (a
      // command-line `dsh web`), so the switch locks there. Asked only with
      // Auto-check on: with it off, the switch is locked anyway.
      const [installable,setInstallable] = React.useState(true);
      React.useEffect(()=>{
        if(view.updateCheck===false)return;
        let live=true;
        void probeInstallable().then(answer=>{if(live&&answer!==undefined)setInstallable(answer);});
        return ()=>{live=false;};
      },[view.updateCheck]);
      const savedProbeTarget=view.vmBackend==='winrm'?saved.remoteHost:'';
      React.useEffect(()=>{
        if(!view.computerUseEnabled||view.desktopTarget!=='hyperv'){setVmProbes(cur=>Object.keys(cur).length?{}:cur);return;}
        const backend=view.vmBackend||'hyperv';
        let cancelled=false;
        requestJson('/dsh-computer-use-win/api/hyperv?backend='+encodeURIComponent(backend),{method:'GET',headers:{'x-wcu-request':'1'},timeoutMs:30000})
          .then(({data})=>{if(!cancelled&&data)setVmProbes(prev=>({...prev,[backend]:{...data,backend:data.backend||backend}}));})
          .catch(()=>{if(!cancelled&&backend==='virtualbox')setVmProbes(prev=>({...prev,[backend]:{backend,ok:false}}));});
        return ()=>{cancelled=true;};
      },[view.computerUseEnabled,view.desktopTarget,view.vmBackend,savedProbeTarget,vmRefresh]);
      const VM_SETTING_KEYS=['computerUseEnabled','desktopTarget','vmBackend','remoteHost','hypervVm','virtualboxVm'];
      const activeVmIdentity=JSON.stringify([view.computerUseEnabled,view.desktopTarget,view.vmBackend,view.remoteHost,view.hypervVm,view.virtualboxVm]);
      const lastVmIdentityRef=React.useRef(activeVmIdentity);
      React.useEffect(()=>{
        if(lastVmIdentityRef.current===activeVmIdentity)return;
        lastVmIdentityRef.current=activeVmIdentity;
        vmConfigureSeqRef.current++;
        setHypervConfiguring(false);
        setHypervMessage('');
      },[activeVmIdentity]);
      const activeProbe=view.computerUseEnabled&&view.desktopTarget==='hyperv'&&vmProbes[view.vmBackend]?.backend===view.vmBackend?vmProbes[view.vmBackend]:null;
      // A typed value: the field shows it until it applies (Enter or leaving
      // the field) or Escape puts the stored value back.
      const typedValue=(key,shown=view[key])=>typed[key]??String(shown??'');
      const type=(key,value)=>setTyped(current=>({...current,[key]:value}));
      const untype=key=>setTyped(current=>{if(!(key in current))return current;const next={...current};delete next[key];return next;});
      const typedKeys=(key,apply)=>event=>{if(event.nativeEvent?.isComposing||event.isComposing)return;if(event.key==='Enter'){event.preventDefault();apply();}else if(event.key==='Escape'&&key in typed){event.preventDefault();event.stopPropagation();untype(key);}};
      const typedProps=(key,apply,shown)=>({value:typedValue(key,shown),onChange:e=>type(key,e.target.value),onBlur:apply,onKeyDown:typedKeys(key,apply)});
      // #74: an unchanged banner text shows in the interface language.
      const shownIndicatorText=isDefaultIndicatorText(view.indicatorText)&&view.indicatorText.trim()?t('indicatorDefault'):view.indicatorText;
      const applyIndicatorText=()=>{
        if(!('indicatorText' in typed))return;
        const text=typed.indicatorText;untype('indicatorText');
        if(text===shownIndicatorText)return;
        if(!text.trim()||text.length>settingRules.indicatorText.maxLength||/[\r\n\x00-\x1f]/.test(text))return fail(t('invalidText'));
        commit({indicatorText:text});
      };
      const applyInteger=key=>{
        if(!(key in typed))return;
        const raw=String(typed[key]).trim(),rule=settingRules[key],value=Number(raw);untype(key);
        if(raw===''||!Number.isInteger(value)||value<rule.min||value>rule.max)return fail(fill(t('invalidNumber'),{min:rule.min,max:rule.max}));
        if(value!==view[key])commit({[key]:value});
      };
      const applyLockShortcut=raw=>{
        if(raw===undefined&&!('progressLockShortcut' in typed))return;
        const value=formatShortcutInput(raw??typed.progressLockShortcut);untype('progressLockShortcut');
        if(value===view.progressLockShortcut)return;
        if(!isValidShortcut(value))return fail(t('invalidShortcut'));
        if(value&&value===view.stopShortcut)return fail(t('shortcutConflict'));
        commit({progressLockShortcut:value});
      };
      const applyVisualPython=()=>{
        if(!('visualPython' in typed))return;
        const value=typed.visualPython.trim();untype('visualPython');
        if(value!==view.visualPython)commit({visualPython:value});
      };
      // A path copied with Explorer's "Copy as path" comes in quotes.
      const browserPath=typedValue('browserPath').trim().replace(/^"(.*)"$/,'$1').trim();
      const browserCheck=browserProbe.path===browserPath?browserProbe:{phase:'idle'};
      const applyBrowserPath=()=>{
        if(!('browserPath' in typed))return;
        untype('browserPath');
        if(browserPath!==view.browserPath){setBrowserCheck({phase:'idle'});commit({browserPath});}
      };
      // Work mode and its virtual machine. A machine still missing its name or
      // address is shown with its setup but not saved yet.
      const changeWork=patch=>{
        if('vmBackend' in patch||'desktopTarget' in patch||'remoteHost' in patch||'hypervVm' in patch||'virtualboxVm' in patch){vmConfigureSeqRef.current++;setHypervConfiguring(false);}
        setHypervMessage('');
        const base={...saved,...pending},choice={...held,...patch},next={...base,...choice};
        if(!vmReady(next)){setHeld(choice);return;}
        setHeld({});
        if(next.desktopTarget==='hyperv'&&base.desktopTarget!=='hyperv')choice.browserAttachUser=false;
        commit(Object.fromEntries(Object.entries(choice).filter(([key,value])=>!equal(value,base[key]))));
      };
      // Desktop Computer Use can be turned off whatever the work mode. Turned
      // back on over a virtual machine that still lacks its name or address
      // (saved while it was off), DSH works in Low disruption and the page
      // keeps the machine waiting for that field.
      const setComputerUse=on=>{
        vmConfigureSeqRef.current++;setHypervConfiguring(false);setHypervMessage('');
        const base={...saved,...pending};
        if(on&&!vmReady(base)){setHeld(current=>({...current,desktopTarget:'hyperv'}));commit({computerUseEnabled:true,desktopTarget:'quiet'});return;}
        commit({computerUseEnabled:on});
      };
      const applyVmField=key=>{
        if(!(key in typed))return;
        const value=typed[key].trim();untype(key);
        if(value===view[key])return;
        const valid=key==='remoteHost'?isValidRemoteHost(value):Boolean(value)&&!value.startsWith('-');
        if(!valid)return fail(t(key==='remoteHost'?'winrmHostRequired':'hypervVmRequired'));
        changeWork({[key]:value});
      };
      // The Firefox that DSH starts has no window yet, so choosing Firefox turns
      // the window and attach switches off, and choosing another browser turns them back.
      const beforeFirefox=React.useRef(null);
      const chooseBrowserApp=value=>{
        const patch={browserApp:value};
        if(value!==view.browserApp)setBrowserCheck({phase:'idle'});
        if(value==='firefox'&&view.browserApp!=='firefox'){beforeFirefox.current={browserVisible:view.browserVisible};patch.browserVisible=false;}
        else if(view.browserApp==='firefox'&&value!=='firefox'&&beforeFirefox.current){Object.assign(patch,beforeFirefox.current);beforeFirefox.current=null;}
        commit(patch);
      };
      const selectTools=(names,enabled)=>{const selected=new Set(view.enabledTools);for(const name of names)enabled?selected.add(name):selected.delete(name);commit({enabledTools:allToolNames.filter(name=>selected.has(name))},{delay:800});};
      // A new stop key applies once recorded, unless the overlay's lock key already uses it.
      const captureStop=shortcut=>{
        setRecording(false);setRecordMessage('');
        if(shortcut&&shortcut===viewRef.current.progressLockShortcut)return fail(t('shortcutConflict'));
        commit({stopShortcut:shortcut});
      };
      React.useEffect(()=>{
        if(!recording)return;
        if(!writable){setRecording(false);return;}
        const native=window.dshDesktop?.shortcuts;
        let disposed=false,timer;
        const cancel=()=>{setRecording(false);setRecordMessage('recordCancelled');};
        const keydown=event=>{
          if(event.isComposing)return;
          event.preventDefault();event.stopImmediatePropagation();
          if(event.key==='Escape'||event.code==='Escape'){cancel();return;}
          if(event.repeat||['Control','Alt','Shift','Meta','OS'].includes(event.key))return;
          const shortcut=shortcutFromEvent(event);
          if(!shortcut){setRecordMessage('unsupportedKey');return;}
          captureStop(shortcut);
        };
        const start=()=>{
          if(disposed)return;
          timer=setTimeout(()=>{setRecording(false);setRecordMessage('recordTimedOut');},15000);
          window.addEventListener('keydown',keydown,true);
        };
        window.addEventListener('blur',cancel);
        // Desktop intercepts reserved keys before DOM delivery, including Esc.
        // Use the same native recording lease as the host's shortcut editor.
        if(native?.recording)native.recording(true).then(start,()=>{if(!disposed){setRecording(false);setRecordMessage('recordUnavailable');}});
        else start();
        return ()=>{disposed=true;clearTimeout(timer);window.removeEventListener('keydown',keydown,true);window.removeEventListener('blur',cancel);if(native?.recording)native.recording(false).catch(console.error);};
      },[recording,writable]);
      // The result says which setup step to look at; Windows' own words stay
      // in the tooltip.
      const configureHyperv = async () => {
        const backend=saved.vmBackend||'hyperv';
        const expectedTarget=backend==='winrm'?String(saved.remoteHost??'').trim():backend==='virtualbox'?String(saved.virtualboxVm??'').trim():backend==='hyperv'?String(saved.hypervVm??'').trim():'';
        const stillSameSelection=()=>{
          const latestSaved={...defaults,...scope.getSnapshot().value};
          latestSaved.desktopTarget=LEGACY_DESKTOP_TARGETS[latestSaved.desktopTarget]??latestSaved.desktopTarget;
          const latestView=viewRef.current;
          const targetOf=c=>backend==='winrm'?String(c.remoteHost??'').trim():backend==='virtualbox'?String(c.virtualboxVm??'').trim():backend==='hyperv'?String(c.hypervVm??'').trim():'';
          return latestSaved.computerUseEnabled===true&&latestView.computerUseEnabled===true
            &&latestSaved.desktopTarget==='hyperv'&&latestView.desktopTarget==='hyperv'
            &&(latestSaved.vmBackend||'hyperv')===backend&&(latestView.vmBackend||'hyperv')===backend
            &&targetOf(latestSaved)===expectedTarget&&targetOf(latestView)===expectedTarget;
        };
        if(!stillSameSelection()||VM_SETTING_KEYS.some(key=>key in pending||key in held)||(backend==='winrm'&&'remoteHost' in typed)||(backend==='hyperv'&&'hypervVm' in typed))return;
        const seq=++vmConfigureSeqRef.current;
        setHypervConfiguring(true);setHypervMessage('');
        const issues=backend==='virtualbox'?VBOX_ISSUES:backend==='winrm'?WINRM_ISSUES:backend==='wsb'?WSB_ISSUES:HYPERV_ISSUES;
        const readyKey=backend==='virtualbox'?'vboxReady':backend==='winrm'?'winrmReady':backend==='wsb'?'wsbReady':'hypervReady';
        const failedKey=backend==='virtualbox'?'vboxFailed':backend==='winrm'?'winrmFailed':backend==='wsb'?'wsbFailed':'hypervFailed';
        try {
          const body={expectedBackend:backend,...(backend==='wsb'?{}:{expectedTarget})};
          const {status,data}=await requestJson('/dsh-computer-use-win/api/hyperv',{method:'POST',body,headers:{'x-wcu-request':'1'},timeoutMs:165000});
          if(vmConfigureSeqRef.current!==seq||!stillSameSelection())return;
          const detail=String(data?.error||'');
          const codeFromPayload=typeof data?.errorCode==='string'?data.errorCode:'';
          const missingCode=data?.ok
            ?String(data.missing||(data.guestLocked?'WCU_HYPERV_DESKTOP_LOCKED':''))
            :(codeFromPayload||String(detail.match(/^WCU_(?:HYPERV|REMOTE|WSB|VBOX|VM)_[A-Z_]+/)?.[0]||''));
          const issue=missingCode?issues[missingCode]:undefined;
          const credsConfirmed=backend!=='wsb'&&data?.credentialsSaved===true;
          setHypervMessage(data?.cancelled?{text:t('reportCancelledConnection')}
            :data?.ok?(issue?{text:t(issue[0]),tone:'warning',step:issue[1]}:missingCode?{text:t(failedKey)+' ('+missingCode+')',tone:'warning'}:{text:t(readyKey),tone:'success'})
            :missingCode==='WCU_VM_TARGET_CHANGED'?{text:t('vmConfigureTargetChanged'),tone:'warning'}
            :missingCode==='WCU_SETTINGS_UNAVAILABLE'?{text:t(credsConfirmed?'vmSetupSettingsUnavailableSaved':'vmSetupSettingsUnavailable'),tone:'error',detail}
            :data?.stage==='reconnect'?{text:t(backend==='wsb'?'wsbReconnectFailed':credsConfirmed?'vmReconnectFailed':'vmReconnectFailedUnconfirmed'),tone:'error',detail}
            :missingCode==='WCU_VM_CONFIGURE_TIMEOUT'?{text:t('vmConfigureTimeout'),tone:'error',detail}
            :issue?{text:t(issue[0]),tone:'error',step:issue[1],detail}
            :{text:t(failedKey)+(detail?' '+detail:status===409?' '+t('hypervBusy'):''),tone:'error'});
        } catch {if(vmConfigureSeqRef.current===seq&&stillSameSelection())setHypervMessage({text:t(failedKey),tone:'error'});}
        finally {if(vmConfigureSeqRef.current===seq)setHypervConfiguring(false);}
      };
      // Check environment: the Python the setting selects, its packages and
      // where the models come from. A path still being typed applies first.
      const checkVision=async()=>{
        const waiting='visualPython' in typed||Object.keys(queue.current.patch).length>0;
        applyVisualPython();
        setVision({phase:'running'});
        await new Promise(resolve=>setTimeout(resolve,0));
        if(waiting){await flush();await new Promise(resolve=>setTimeout(resolve,500));}
        try{
          const {status,data}=await requestJson(VISION_CHECK_ROUTE,{method:'POST',body:{},headers:{'x-wcu-request':'1'},timeoutMs:70000});
          setVision(status===200&&data?.ok?{phase:'done',result:data}:{phase:'failed'});
        }catch{setVision({phase:'failed'});}
      };
      // Check the custom browser: what the program is and whether it starts as
      // DSH starts it. A path still being typed applies first.
      const checkCustomBrowser=async()=>{
        applyBrowserPath();
        const probe={phase:'running',path:browserPath};
        setBrowserCheck(probe);
        const finish=result=>setBrowserCheck(current=>current===probe?{...result,path:browserPath}:current);
        try{
          await flush();
          if((scope.getSnapshot().value?.browserPath??'')!==browserPath)return finish({phase:'failed'});
          const {status,data}=await requestJson(BROWSER_CHECK_ROUTE,{method:'POST',body:{},headers:{'x-wcu-request':'1'},timeoutMs:70000});
          finish(status===200&&data?.ok&&data.path===browserPath?{phase:'done',result:data}:{phase:'failed'});
        }catch{finish({phase:'failed'});}
      };
      // One line for what the program is, one for how it started or why not;
      // the plugin's own words stay in the tooltip.
      const browserLines=result=>{
        const lines=[],failure=result.failure;
        if(result.engine==='gecko')lines.push({tone:'success',text:fill(t('browserCheckGecko'),{name:result.name??'Firefox',version:result.version??''}).replace(/\s+([，,])/,'$1')});
        if(result.engine==='chromium')lines.push({tone:'success',text:fill(t('browserCheckChromium'),{name:result.name??''})});
        if(result.started)lines.push({tone:'success',text:fill(t('browserCheckReady'),{seconds:result.seconds??'?'})});
        if(failure){
          // The cause in red, then what to do on a line of its own, so each
          // breaks between sentences.
          const key={empty:'browserCheckEmpty',notExe:'browserCheckNotExe',notFound:'browserCheckNotFound',unknownEngine:'browserCheckUnknown',policy:'browserCheckPolicy',blocked:'browserCheckBlocked',dll:'browserCheckDll',timeout:'browserCheckTimeout',exited:'browserCheckExited'}[failure.reason]||'browserCheckFailed';
          const fix={policy:failure.source?'browserCheckPolicyWhere':null,blocked:'browserCheckBlockedFix',dll:'browserCheckDllFix',timeout:failure.headlessOnly?'browserCheckHeadlessOnly':null}[failure.reason];
          const values={source:failure.source??'',seconds:20,code:failure.exitCode??''};
          lines.push({tone:'error',text:fill(t(key),values),title:failure.message});
          if(fix)lines.push({tone:'hint',text:fill(t(fix),values)});
        }
        return lines;
      };
      const visionLines=result=>{
        const python=result.python??{},lines=[];
        lines.push(!python.found?{tone:'error',text:t('visionPythonMissing')}
          :python.versionState==='old'?{tone:'error',text:fill(t('visionPythonOld'),{version:python.version})}
          :python.versionState==='new'?{tone:'warning',text:fill(t('visionPythonNew'),{version:python.version})}
          :{tone:'success',text:fill(t('visionPythonOk'),{version:python.version}),title:python.executable||python.path});
        if(python.found&&Array.isArray(result.missing))lines.push(result.missing.length?{tone:'error',text:fill(t('visionPackagesMissing'),{names:result.missing.join(', ')})}:{tone:'success',text:t('visionPackagesOk')});
        let endpoint=result.endpoint;try{endpoint=new URL(result.endpoint).host;}catch{}
        lines.push(result.models==='prepared'?{tone:'success',text:t('visionModelsPrepared'),title:result.modelsFolder}
          :result.models==='cached'?{tone:'success',text:t('visionModelsCached')}
          :result.reachable===false?{tone:'error',text:fill(t('visionModelsBlocked'),{endpoint})}
          :{tone:'success',text:t('visionModelsDownload')});
        return lines;
      };
      const noteCompact=view.communityNote==='link';
      const disabled=!writable||recording,desktopDisabled=disabled||!view.computerUseEnabled,browserDisabled=!view.browserEnabled,indicatorSectionDisabled=disabled||!view.computerUseEnabled,indicatorDisabled=indicatorSectionDisabled||!view.indicatorEnabled,stopDisabled=disabled||!view.computerUseEnabled;
      const desktopOnlySet=new Set(desktopOnlyToolNames);
      const toolAvailable=name=>name==='tools'?true:desktopOnlySet.has(name)?view.computerUseEnabled:(view.computerUseEnabled||view.browserEnabled);
      const rawPresetTools=view.toolPreset==='lazy'?['tools']:view.toolPreset==='full'?allToolNames:view.toolPreset==='lite'?liteToolNames:view.enabledTools;
      const activeTools=rawPresetTools.filter(toolAvailable);
      const allowedComponentTools=allToolNames.filter(toolAvailable);
      const customDisabled=disabled||view.toolPreset!=='custom';
      const radio=(field,value,label)=>h('label',{key:value},h('input',{type:'radio',name:idPrefix+'-'+field,id:idPrefix+'-'+field+'-'+value,value,checked:view[field]===value,disabled:indicatorDisabled,onChange:()=>commit({[field]:value})}),label);
      const button=(label,props)=>h('button',{type:'button',...props},t(label));
      const linkIcon=kind=>kind==='github'?h('svg',{viewBox:'0 0 16 16','aria-hidden':true,focusable:false},h('path',{fill:'currentColor',stroke:'none',d:'M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z'})):h('svg',{viewBox:'0 0 24 24','aria-hidden':true,focusable:false},h('path',{d:kind==='star'?'m12 3 2.8 5.7 6.3.9-4.6 4.4 1.1 6.3-5.6-3-5.6 3 1.1-6.3L2.9 9.6l6.3-.9L12 3Z':kind==='issue'?'M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7A8.4 8.4 0 0 1 4 11.5a8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9H13a8.5 8.5 0 0 1 8 8v.5Z':'M14 3h7v7M21 3 10 14M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5'}));
      const communityLink=(href,label,kind,title)=>h('a',{href,target:'_blank',rel:'noopener noreferrer',title:t(title),'aria-label':t(title)},linkIcon(kind),h('span',null,t(label)));
      const info=key=>h(Info,{id:idPrefix+'-tip-'+key,label:t('moreInfo'),text:t(key)});
      const head=(id,title,hint,...end)=>h('div',{className:'wcu-section-head'},h('h3',{id},t(title)),hint&&info(hint),end.length>0&&h('div',{className:'wcu-end'},...end));
      const groupCard=(...contents)=>ui.Switch?h('div',{className:'wcu-group-card'},...contents):h(React.Fragment,null,...contents);
      // A setting reads as a small picture of its effect, then its name with
      // its switch on the same line and one short line below, two to a row.
      // Each switch ends at its column's right edge, so the switches of every
      // card line up in two columns; the tiles stay narrow (the page is at
      // most 560 px wide), so a short name leaves no wide gap before it. A
      // choice or an action takes the second line, where a caption would be.
      const item=(art,...main)=>h('div',{className:'wcu-item'},art,h('div',{className:'wcu-item-main'},...main));
      // The hint icon stays on the line of the title's last word (or last two
      // Chinese characters), so a narrow column never leaves it alone on a
      // line. A title ending in brackets keeps them whole: "（实验）" never splits.
      const title=(text,hint,props)=>{
        const group=/[（(][^（()）]*[）)]$/.exec(text);
        const cut=group?group.index:/[\u2e80-\u9fff\uff00-\uffef]$/.test(text)?text.length-2:text.lastIndexOf(' ')+1;
        return h(props?.htmlFor?'label':'span',{className:'wcu-item-title',...props},text.slice(0,cut),h('span',{className:'wcu-nowrap'},text.slice(cut),hint&&(typeof hint==='string'?info(hint):hint)));
      };
      // A hint that explains the current choice rather than a fixed text.
      const infoText=(id,text)=>h(Info,{id:idPrefix+'-tip-'+id,label:t('moreInfo'),text});
      const picture=art=>h('div',{className:'wcu-art','aria-hidden':true},art);
      const toggle=(field,label,locked,checked=view[field])=>settingSwitch({id:idPrefix+'-'+field,label:t(label),checked,disabled:disabled||locked||!supportsSetting(field),
        onChange:next=>field==='computerUseEnabled'?setComputerUse(next):commit({[field]:next})});
      const switchItem=(field,label,hint,art,locked,checked)=>item(h('label',{className:'wcu-art',htmlFor:idPrefix+'-'+field,'aria-hidden':true},art),
        h('div',{className:'wcu-item-head'},title(t(label),hint,{htmlFor:idPrefix+'-'+field,'data-recommended':field==='autoUpdate'?t('extensionRecommended'):undefined}),toggle(field,label,locked,checked)));
      // #116 / #190: new chat default is separated from composer button visibility.
      // Keep legacy settings readable on older hosts and until the host saves the migration.
      const legacyFollowGlobal=!view.showChatControls;
      const chatChoice=legacyFollowGlobal?'hidden':view.chatDefault==='off'?'off':'on';
      const chatDefaultOptions=[...(legacyFollowGlobal?[['hidden','chatDefaultLegacyGlobal']]:[]),['on','chatDefaultRemember'],['off','chatDefaultAlwaysOff']];
      const changeChat=value=>{
        if(value!=='on'&&value!=='off')return;
        commit(value==='off'
          ?{showChatControls:true,chatDefault:'off',chatDefaultSince:Date.now()}
          :{showChatControls:true,...(supportsSetting('chatDefault')&&(view.chatDefault==='off'||view.chatDefaultSince)?{chatDefault:'on',chatDefaultSince:0}:{})});
      };
      const field=(label,control)=>h('div',{className:'wcu-field'},label,control);
      const pathField=(key,label,placeholder,enabled,apply,check)=>h('div',{className:'wcu-field wcu-path-field'},
        title(t(label),null,{htmlFor:idPrefix+'-'+key}),
        h('input',{className:'wcu-control wcu-path',id:idPrefix+'-'+key,type:'text',maxLength:1024,placeholder:t(placeholder),disabled:!enabled,...typedProps(key,apply)}),check);
      const select=(key,options,props={})=>settingChoice({id:idPrefix+'-'+key,value:view[key],disabled,onSelect:value=>commit({[key]:value}),...props},
        options.map(([value,label])=>[value,t(label)]));
      const allowedTools=(['full','lazy'].includes(view.toolPreset)?allToolNames:activeTools).filter(toolAvailable);
      const desktopChoice=DESKTOP_OPTIONS.find(([value])=>value===view.desktopTarget)??DESKTOP_OPTIONS[0];
      const keyLabel=label=>label.replace(/^PageUp$/,'PgUp').replace(/^PageDown$/,'PgDn').replace(/^Backspace$/,'Bksp').replace(/^Delete$/,'Del').replace(/^Insert$/,'Ins').replace(/^Escape$/,'Esc').replace(/^PrintScreen$/,'PrtSc');
      const keycap=(key,label)=>h('kbd',{className:'wcu-key',key,title:label},keyLabel(label));
      const customKeys=view.stopShortcut?view.stopShortcut.split('+'):[];
      const shortcutKeys=recording?[h('span',{key:'listen'},t('listening'))]
        :customKeys.length?customKeys.flatMap((key,i)=>i?[h('span',{className:'wcu-plus',key:'+'+i},' + '),keycap(i,key)]:[keycap(i,key)])
        :[keycap('esc','Esc')];
      const noteToggle=h('button',{type:'button',className:'wcu-fold','data-wincu-note-toggle':true,'aria-expanded':!noteCompact,title:t(noteCompact?'fullNoteTitle':'compactNoteTitle'),'aria-label':noteCompact?t('fullNote'):undefined,disabled:!writable,onClick:()=>commit({communityNote:noteCompact?'full':'link'})},noteCompact?h('svg',{viewBox:'0 0 16 16','aria-hidden':true,focusable:false},h('path',{d:'M4 6l4 4 4-4'})):t('compactNote'));
      const capabilityNote=!view.computerUseEnabled&&!view.browserEnabled;
      const vmHeld=Boolean(held.desktopTarget||held.vmBackend)&&!vmReady({...saved,...pending,...held});
      const savedMode=saved.desktopTarget==='hyperv'?t(VM_LABELS[saved.vmBackend]||'modeVm'):t((DESKTOP_OPTIONS.find(([value])=>value===saved.desktopTarget)??DESKTOP_OPTIONS[0])[1]);
      const stopTile=h('div',{className:'wcu-item','data-wincu-shortcut':'true'},
        h('output',{className:'wcu-art wcu-shortcut-value','data-recording':recording,'data-keys':customKeys.length||1,'aria-live':'polite','aria-label':recording?t('listening'):customKeys.length?fill(t('extraStopCaption'),{keys:customKeys.join(' + ')}):t('noShortcut')},...shortcutKeys),
        h('div',{className:'wcu-item-main'},h('div',{className:'wcu-item-head wcu-action-head'},title(t('escTitle'),'stopHint'),
          button(recording?'cancelRecord':customKeys.length?'rerecord':'record',{className:'wcu-compact-action','data-wincu-record':true,title:t(recording?'listeningCancel':'shortcutHint'),disabled:!writable||!view.computerUseEnabled,onClick:()=>{setRecordMessage('');setRecording(!recording);}})),
          customKeys.length>0&&!recording&&h('div',{className:'wcu-stop-actions'},
            h('kbd',{'data-wincu-extra-stop':true,title:fill(t('extraStopCaption'),{keys:customKeys.join(' + ')})},customKeys.map(keyLabel).join(' + ')),
            button('clearShortcut',{'data-wincu-clear-stop':true,title:t('clearShortcutTitle'),disabled:stopDisabled,onClick:()=>{setRecordMessage('');commit({stopShortcut:''});}}))));
      const visionResult=vision.phase==='done'?visionLines(vision.result):null;
      const browserResult=browserCheck.phase==='done'?browserLines(browserCheck.result):null;
      const visionInVm=view.desktopTarget==='hyperv';
      const buildLocal=view.computerUseEnabled&&!visionInVm;
      const onPluginPage=idPrefix==='wincu-plugin';
      // #112: the extension serves the local browser lane only (bridgeConfig).
      const extensionBlocked=view.desktopTarget==='hyperv'?'extensionInVm':null;
      // inProfile is what the browser's own profile records say: installed and
      // enabled reads as installed (not connected) while the browser is closed;
      // installed but disabled offers the way back on; seenAt without inProfile
      // reads only as previously connected rather than claiming installed.
      const ALWAYS_SHOWN_BROWSERS=['edge','chrome','firefox'];
      const rawExtensionBrowsers=Array.isArray(extension?.browsers)?extension.browsers:[];
      const extensionBrowserMap=new Map(rawExtensionBrowsers.filter(entry=>entry&&entry.id).map(entry=>[entry.id,entry]));
      const localBrowsers=[
        ...ALWAYS_SHOWN_BROWSERS.map(id=>extensionBrowserMap.get(id)??{id,installed:false,connected:false}),
        ...rawExtensionBrowsers.filter(entry=>entry&&entry.id&&!ALWAYS_SHOWN_BROWSERS.includes(entry.id)&&(entry.installed||entry.connected))
      ];
      const connectedBrowsers=localBrowsers.filter(entry=>entry.connected);
      const showLocalGuide=extensionOn&&extension?.available&&Boolean(extension.folder||extension.firefoxFolder);
      const localTarget=localBrowsers.find(entry=>entry.id===(localInstallBrowser||guideBrowser))??localBrowsers.find(entry=>entry.installed)??localBrowsers[0];
      const connectedBrowser=connectedBrowsers[0];
      const pendingExtensions=(extension?.browsers??[]).filter(entry=>entry.connected&&entry.updatePending);
      const enabledBrowser=extension?.browsers?.find(entry=>entry.inProfile?.enabled);
      const offBrowser=!enabledBrowser?extension?.browsers?.find(entry=>entry.inProfile?.installed):undefined;
      const seenBrowser=!enabledBrowser?extension?.browsers?.find(entry=>entry.seenAt&&!entry.inProfile):undefined;
      const knownBrowser=enabledBrowser??seenBrowser;
      const shownBrowser=connectedBrowser??offBrowser??knownBrowser,extensionName=id=>EXTENSION_BROWSERS[id]??id;
      const hostIssue=!extensionBlocked&&extensionOn&&!connectedBrowser?extension?.nativeHostIssue:null;
      const browserReadFailed=extensionLoadFailedKey===extensionBrowserKey;
      const extensionStatus=!extensionOn&&!extensionBlocked?'extensionPaused':browserReadFailed?'checkBrowserUnknown':extension===null?'extensionChecking':!extension.available?'extensionUnavailable':connectedBrowser?'extensionConnected':hostIssue?'extensionHostUnavailable':offBrowser?'extensionDisabled':enabledBrowser?'extensionInstalled':seenBrowser?'extensionSeen':'extensionMissing';
      const connectionStale=browserReadFailed||extensionConfigStale;
      const [connectionState,connectionText]=extensionBlocked?['idle',t(extensionBlocked)]:!supportsSetting('browserExtension')?[]
        :!view.browserEnabled?['idle',t('checkBrowserOff')]:!extensionOn?['idle',t('extensionPaused')]
        :browserReadFailed?['error',t('checkBrowserUnknown')]
        :connectionStale||extensionLoadingKey===extensionBrowserKey?['checking',t('extensionChecking')]
        :!extension?.available?['idle',t('extensionUnavailable')]
        :connectedBrowser?['ok',fill(t('extensionConnected'),{browser:connectedBrowsers.map(e=>extensionName(e.id)).join(' / ')})]
        :['idle',t('checkNoneConnected')];
      const recheckBrowsers=()=>{
        if(extensionOn&&!extensionBlocked&&!extensionPendingConfig&&!extensionForegroundInFlightRef.current)
          void loadExtension('GET',{key:extensionBrowserKeyRef.current});
      };
      // Install opens the guide for the browser DSH uses, else Edge, and
      // registers the host for browsers installed since DSH started. Turn
      // on opens it for the browser where the extension is switched off.
      const scrollToExtensionGuide=()=>{
        const run=()=>{
          if(typeof document==='undefined')return;
          const scopeNode=rootRef.current||document;
          const target=scopeNode.querySelector('[data-wincu-extension-guide]')||scopeNode.querySelector('[data-wincu-personal-browser]')||document.querySelector('[data-wincu-extension-guide]')||document.querySelector('[data-wincu-personal-browser]');
          if(!target)return;
          try{target.scrollIntoView?.({behavior:'smooth',block:'nearest'});}catch{}
          try{
            target.setAttribute('data-wincu-highlight','true');
            setTimeout(()=>{try{target.removeAttribute('data-wincu-highlight');}catch{}},1500);
          }catch{}
        };
        if(typeof requestAnimationFrame==='function')requestAnimationFrame(()=>setTimeout(run,20));
        else setTimeout(run,20);
      };
      const applyOpenExtensionGuide=(browsers,prefer,{scroll=false}={})=>{
        const id=pickGuideBrowser(browsers,prefer,guideBrowser);
        if(id){
          setStoreError('');chooseGuideBrowser(id);setExtensionGuide(true);
          const entry=browsers.find(item=>item.id===id);
          const willOpenFallback=!entry.store&&!entry.inProfile?.installed&&!browserFallback;
          if(willOpenFallback)setBrowserFallback(true);
          if(entry.inProfile?.installed||(!entry.registered&&!willOpenFallback))void loadExtension('POST',{key:extensionBrowserKey});
        }
        if(scroll)scrollToExtensionGuide();
      };
      const openExtensionGuide=(prefer,{scroll=false}={})=>{
        if(extensionConfigStale){
          pendingGuideOpenRef.current={prefer,scroll,key:extensionBrowserKey};
          if(extensionLoadingKey!==extensionBrowserKey){
            void loadExtension('GET',{key:extensionBrowserKey});
          }
          return;
        }
        applyOpenExtensionGuide(extension?.browsers,prefer,{scroll});
      };
      React.useEffect(()=>{
        const pending=pendingGuideOpenRef.current;
        if(!pending||pending.key!==extensionBrowserKey||extensionLoadedKey!==extensionBrowserKey||!extension?.available)return;
        pendingGuideOpenRef.current=null;
        applyOpenExtensionGuide(extension.browsers,pending.prefer,{scroll:pending.scroll});
      },[extension,extensionLoadedKey,extensionBrowserKey]);
      const storeHl=(value=>value==='zh-CN'||value==='en'?value:'')(t('extensionStoreHl'));
      const localizeStoreUrl=url=>localizeStoreUrlFor(url,storeHl);
      const doctorGuideTarget=layer=>resolveDoctorTargetBrowser({layer,browserApp:view.browserApp})||undefined;
      const launchStore=async id=>{
        setStoreOpening(true);setStoreError('');
        try{
          const {status,data}=await requestJson(BROWSER_EXTENSION_ROUTE+'?openStore='+encodeURIComponent(id)+(storeHl?'&hl='+encodeURIComponent(storeHl):''),{method:'POST',body:{},headers:{'x-wcu-request':'1'},timeoutMs:30000});
          if(status!==200||!data?.ok)setStoreError(id);
          void loadExtension('GET',{key:extensionBrowserKeyRef.current});
        }catch{setStoreError(id);}
        finally{setStoreOpening(false);}
      };
      const canEnableAutoUpdate=Boolean(installable&&!disabled&&supportsSetting('updateCheck')&&supportsSetting('autoUpdate'));
      const autoUpdateSaved=Boolean(installable&&saved.updateCheck&&saved.autoUpdate);
      const autoUpdateGuide={
        canEdit:canEnableAutoUpdate,
        saved:autoUpdateSaved,
        onEnable:async()=>{
          const seq=++autoUpdateGuideSeq;
          updateStore.set({autoUpdateGuide:'saving',autoUpdateError:null});
          commit({updateCheck:true,autoUpdate:true},{fromGuide:true});
          const outcome=await flush();
          if(seq!==autoUpdateGuideSeq)return;
          const now=scope.getSnapshot().value??{};
          const isNowOn=now.updateCheck!==false&&now.autoUpdate===true;
          // A dismissed dialog must not inherit a late error when reopened.
          const visible=updateStore.state.phase==='updating'||updateStore.state.dialog;
          updateStore.set({
            autoUpdateGuide:outcome?.ok&&isNowOn?'confirmed':'idle',
            autoUpdateError:outcome?.ok||isNowOn||!visible?null:outcome?.error||t('failed'),
          });
        },
      };
      return h(as,{'data-wincu-settings':'true','data-wincu-native':ui.Switch?true:undefined,ref:rootRef,'data-slim':slim||undefined,'data-narrow':narrow||undefined,'data-wide':wide||undefined},h('style',null,css),
        h('header',{className:'wcu-header'},
          // One line where it fits (Chinese in the 559 px dialog); a narrower
          // page breaks it between the two sentences, never inside one. The
          // "折叠" control sits inside the note box, at its right end, so it is
          // plain what it folds. Folded, the title row keeps a GitHub link and
          // the expand chevron in one outlined group.
          !noteCompact&&h('aside',{className:'wcu-community','data-wincu-community':'true'},h('p',null,
            h('span',{className:'wcu-sentence'},t('starPrefix'),communityLink('https://github.com/Yu-tao-Li/dsh-computer-use-win','starLink','star','starTitle'),t('starAfter')),' ',
            h('span',{className:'wcu-sentence'},t('issueBefore'),communityLink('https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/new','issueLink','issue','issueTitle'),t('issueAfter'))),noteToggle),
          // On the Plugins page DSH already shows the name and a description
          // right above this card, so the card shows only its version there.
          h('div',{className:'wcu-title-row'},!onPluginPage&&h('h2',null,t('title')),h('span',{className:'wcu-version','data-wincu-version':true},onPluginPage?fill(t('updateCurrent'),{version:PLUGIN_VERSION}):'v'+PLUGIN_VERSION),
            h('div',{className:'wcu-title-end'},actionButton({compact:true,'data-wincu-open-palette':true,title:t('cmdPaletteTitle')+' (Ctrl+Shift+K)',onClick:()=>{if(typeof window!=='undefined'&&typeof window.dispatchEvent==='function'&&typeof CustomEvent==='function'){try{window.dispatchEvent(new CustomEvent(OPEN_PALETTE_EVENT));}catch{}}}},t('cmdPaletteTriggerBtn')),h(UpdateInline,{t,autoCheck:view.updateCheck!==false}),h(ReportButton,{t}),noteCompact&&h('div',{className:'wcu-header-actions','data-compact':true},h('a',{href:'https://github.com/Yu-tao-Li/dsh-computer-use-win',target:'_blank',rel:'noopener noreferrer',className:'wcu-project-icon',title:t('projectTitle'),'aria-label':t('projectTitle')},linkIcon('github'),h('span',null,'GitHub')),noteToggle))),
          h(UpdateNote,{t,ready:available&&!recording,view,connected:extensionLoadedKey===extensionBrowserKey?connectedBrowsers:[],extensionOn,autoUpdateGuide}),
          !writable&&h('p',{className:'wcu-notice',role:'status','data-tone':'error','data-wincu-readonly':true},t(available?'unavailable':'notLoaded')),
          Object.keys(defaults).some(key=>!supportsSetting(key))&&h('p',{className:'wcu-notice',role:'status','data-wincu-settings-restart':true},t('settingsRestartHint'))),
        h(DoctorPanel,{t,desktopEnabled:view.computerUseEnabled,connectionText,connectionState,browserApp:view.browserApp,onRecheck:recheckBrowsers,
          configKey:JSON.stringify([extensionBrowserKey,saved.browserEnabled,saved.browserExtension,saved.desktopTarget,saved.computerUseEnabled,
            saved.toolPreset,saved.enabledTools,saved.vmBackend,saved.hypervVm,saved.virtualboxVm,saved.remoteHost]),
          connectionKey:extensionLoadedKey===extensionBrowserKey?JSON.stringify([hostIssue,connectedBrowsers.map(entry=>entry.id).sort()]):undefined,
          onOpenExtensionGuide:layer=>openExtensionGuide(doctorGuideTarget(layer),{scroll:true}),onOpenStore:layer=>openExtensionGuide(doctorGuideTarget(layer),{scroll:true})}),
        // 1. Main switches: symmetric 2x2 illustrated grid (Desktop, Browser,
        // Chat composer button, New chat default). Default engine row appears
        // seamlessly below only when DSH official CUA coexists or is selected.
        h('section',{className:'wcu-section','data-wincu-capabilities':true,'aria-labelledby':idPrefix+'-caps-title'},
          head(idPrefix+'-caps-title','capabilitiesTitle'),
          groupCard(h('div',{className:'wcu-grid'},
            switchItem('computerUseEnabled','computerUseEnabled','computerUseEnabledHint',arts.computer(view.computerUseEnabled),false),
            switchItem('browserEnabled','browserEnabled',view.computerUseEnabled?'browserEnabledHint':'browserOnlyHint',arts.browserCap(view.browserEnabled),false),
            item(h('label',{className:'wcu-art',htmlFor:idPrefix+'-showComposerButton','aria-hidden':true},arts.composerButton(!legacyFollowGlobal&&!composerHidden)),
              h('div',{className:'wcu-item-head'},
                title(t('showComposerButton'),legacyFollowGlobal?'showComposerButtonLegacyHint':'showComposerButtonHint',{htmlFor:idPrefix+'-showComposerButton'}),
                settingSwitch({id:idPrefix+'-showComposerButton',label:t('showComposerButton'),'data-wincu-show-composer':'true',checked:!legacyFollowGlobal&&!composerHidden,disabled:legacyFollowGlobal,onChange:next=>{if(!legacyFollowGlobal)setComposerHidden(!next);}}))),
            item(h('label',{className:'wcu-art',htmlFor:idPrefix+'-chatControls','aria-hidden':true},arts.chatDefault(chatChoice)),
              h('div',{className:'wcu-item-head'},
                title(t('chatDefaultLabel'),'chatDefaultHelp',{htmlFor:idPrefix+'-chatControls'}),
                settingChoice({id:idPrefix+'-chatControls','data-wincu-chat-default':chatChoice,value:chatChoice,disabled:disabled||!supportsSetting('showChatControls'),onSelect:changeChat},
                  chatDefaultOptions.map(([value,label])=>[value,t(label),value==='hidden'||(value==='off'&&!supportsSetting('chatDefault'))]))))),
          (officialCuaAvailable||view.desktopEngine==='official')&&(()=>{
            const engineValue=view.desktopEngine==='official'?'official':'wincu';
            const engineDisabled=disabled||!supportsSetting('desktopEngine');
            const officialLabel=officialCuaAvailable?t('composerEngineOfficial'):`${t('composerEngineOfficial')} (${t('composerOfficialOffItem')})`;
            return h('div',{className:'wcu-field wcu-work-extra','data-wincu-desktop-engine-row':true},
              h('div',{className:'wcu-work-extra-lead'},
                title(t('desktopEngine'),'desktopEngineHint',{id:idPrefix+'-desktopEngine-label'}),
                officialCuaAvailable&&h('p',{className:'wcu-work-extra-sub',id:idPrefix+'-desktopEngine-note','data-wincu-official-coexistence-note':true},t('desktopEngineCoexistenceNote'))),
              h('div',{className:'wcu-segment',id:idPrefix+'-desktopEngine',role:'radiogroup','aria-labelledby':idPrefix+'-desktopEngine-label','aria-describedby':officialCuaAvailable?idPrefix+'-desktopEngine-note':undefined,'data-wincu-desktop-engine':engineValue},
                ...[['wincu',t('composerEngineWincu')],['official',officialLabel]].map(([value,label])=>h('label',{key:value},
                  h('input',{type:'radio',name:idPrefix+'-desktopEngine',id:idPrefix+'-desktopEngine-'+value,value,checked:engineValue===value,disabled:engineDisabled,onChange:()=>commit({desktopEngine:value})}),
                  label))));
          })(),
          legacyFollowGlobal&&h('p',{className:'wcu-hint','data-wincu-legacy-chat-controls-note':true},t('chatDefaultLegacyNote')),
          capabilityNote&&h('p',{className:'wcu-hint','data-wincu-both-disabled':true},t('bothDisabledNote')))),
        // 2. How DSH works, one row of two tiles: where it uses the desktop
        // (Low disruption, Foreground or a virtual machine) and which tools
        // load at startup. Each choice sits on its name's line at the
        // column's right edge, like a switch, and its hint explains the
        // current choice. Custom opens its tool list below the row, and the
        // virtual machine keeps its setup steps in view.
        h('section',{className:'wcu-section','data-wincu-work':true,'aria-labelledby':idPrefix+'-desktop-title'},
          head(idPrefix+'-desktop-title','workMode'),
          groupCard(!view.computerUseEnabled&&h('p',{className:'wcu-hint','data-wincu-cu-disabled':true},t('computerUseDisabledNote')),
          h('div',{className:'wcu-grid'},
            item(h('label',{className:'wcu-art',htmlFor:idPrefix+'-desktopTarget','aria-hidden':true},arts.desktop(view.desktopTarget,view.vmBackend)),
              h('div',{className:'wcu-item-head'},title(t('workModeDesktop'),infoText('desktopTarget',t(desktopChoice[2])),{htmlFor:idPrefix+'-desktopTarget'}),
                settingChoice({id:idPrefix+'-desktopTarget',value:desktopChoice[0],disabled:desktopDisabled,onSelect:desktopTarget=>changeWork({desktopTarget})},
                  DESKTOP_OPTIONS.map(([value,label])=>[value,t(value==='hyperv'?'modeVmChoice':label)])))),
            item(h('label',{className:'wcu-art',htmlFor:idPrefix+'-toolPreset','aria-hidden':true},arts.tools(new Set(activeTools),new Set(allowedTools))),
              h('div',{className:'wcu-item-head'},title(t('toolsTitle'),infoText('toolPreset',fill(t('toolsInfoCurrent'),{info:t('toolsInfo'),preset:t(view.toolPreset),summary:fill(t(view.toolPreset+'Summary'),{count:view.toolPreset==='full'?allToolNames.length:activeTools.length})})),{htmlFor:idPrefix+'-toolPreset'}),
                settingChoice({id:idPrefix+'-toolPreset',value:view.toolPreset,disabled,onSelect:toolPreset=>commit({toolPreset})},
                  ['full','lazy','lite','custom'].map(preset=>[preset,t(preset)]))))),
          h('div',{className:'wcu-field wcu-work-extra','data-wincu-prevent-sleep':true},
            title(t('preventSleepDuringTasks'),'preventSleepDuringTasksHint',{htmlFor:idPrefix+'-preventSleepDuringTasks'}),
            toggle('preventSleepDuringTasks','preventSleepDuringTasks',!view.computerUseEnabled)),
          h('details',{className:'wcu-tool-detail','data-wincu-tools':true,hidden:view.toolPreset!=='custom',open:view.toolPreset==='custom'},h('summary',null,t('customTools')),
            h('div',{className:'wcu-tool-body'},h('div',{className:'wcu-tool-toolbar'},button('allTools',{className:'wcu-small',disabled:customDisabled||allowedComponentTools.every(name=>view.enabledTools.includes(name)),onClick:()=>selectTools(allowedComponentTools,true)}),button('noTools',{className:'wcu-small',disabled:customDisabled||!allowedComponentTools.some(name=>view.enabledTools.includes(name)),onClick:()=>selectTools(allowedComponentTools,false)})),
              ...toolGroups.map(([group,entries])=>{const names=entries.map(entry=>entry[0]),availableNames=names.filter(toolAvailable),count=availableNames.filter(name=>view.enabledTools.includes(name)).length,groupChecked=availableNames.length>0&&count===availableNames.length,groupIndeterminate=count>0&&count<availableNames.length;return h('fieldset',{className:'wcu-tool-group',disabled:customDisabled,key:group},
                h('legend',null,h('label',{className:'wcu-tool-group-label'},h('input',{type:'checkbox',id:idPrefix+'-tool-group-'+group,checked:groupChecked,disabled:customDisabled||!availableNames.length,'aria-checked':groupIndeterminate?'mixed':groupChecked,ref:input=>{if(input)input.indeterminate=groupIndeterminate;},onChange:e=>selectTools(availableNames,e.target.checked)}),t('toolGroup_'+group),h('span',{className:'wcu-tool-count'},count+' / '+availableNames.length))),
                h('div',{className:'wcu-tool-grid'},...entries.map(([name])=>{const itemLocked=!toolAvailable(name);return h('label',{className:'wcu-tool-item',key:name,title:'windows_computer_use_'+name},h('input',{type:'checkbox',id:idPrefix+'-tool-'+name,'data-wincu-tool':name,checked:view.enabledTools.includes(name)&&!itemLocked,disabled:customDisabled||itemLocked,onChange:e=>selectTools([name],e.target.checked)}),h('span',null,h('strong',null,t('tool_'+name)),h('small',null,t('toolHint_'+name))));})));}))),
          view.desktopTarget==='hyperv'&&(()=>{
            // WSMan expects brackets around a literal IPv6 address, without its port.
            const hostText=typedValue('remoteHost');
            const trustedHost=isValidRemoteHost(hostText)?hostText.trim().replace(/:\d+$/,''):'';
            const winrmHostCommand=trustedHost&&"Start-Service WinRM; Set-Item WSMan:\\localhost\\Client\\TrustedHosts -Value '"+trustedHost+"' -Concatenate -Force";
            const capKeys=capabilityKeysFor(view.vmBackend,activeProbe?.capabilities);
            const winrmWarning=view.vmBackend==='winrm'&&activeProbe&&(activeProbe.available===false||activeProbe.details?.serviceRunning===false||['winrm-service-stopped','client-stopped','service-disabled','winrm-missing'].includes(activeProbe.reason));
            const wsbBanner=view.vmBackend==='wsb'&&activeProbe&&(activeProbe.available===false||Boolean(activeProbe.reason));
            const targetField=view.vmBackend==='winrm'?'remoteHost':view.vmBackend==='hyperv'?'hypervVm':null;
            const targetEditing=Boolean(targetField&&targetField in typed&&typed[targetField]!==String(view[targetField]??''));
            const result=!targetEditing&&hypervMessage&&h('span',{role:'status','data-wincu-hyperv-result':hypervMessage.tone||'info','data-tone':hypervMessage.tone,'data-leaving':hypervMessage.leaving?'true':undefined,title:hypervMessage.detail||undefined},hypervMessage.text);
            const warnIcon=()=>h('span',{className:'wcu-warn-icon','aria-hidden':true},
              h('svg',{viewBox:'0 0 16 16'},h('path',{d:'M8 2.2 14.2 13H1.8L8 2.2ZM8 6.2v3.3M8 11.4h.01'})));
            const stepTone=n=>!targetEditing&&hypervMessage&&hypervMessage.step===n?hypervMessage.tone:undefined;
            const vmKeysPending=VM_SETTING_KEYS.some(key=>key in pending||key in held);
            const vmSelectionPending=vmKeysPending||saved.computerUseEnabled!==view.computerUseEnabled||saved.desktopTarget!==view.desktopTarget||saved.vmBackend!==view.vmBackend;
            return h('div',{className:'wcu-notice','data-wincu-hyperv-steps':true},
              h('div',{className:'wcu-segment wcu-vm-backends',role:'radiogroup','aria-label':t('vmBackend'),style:{marginBottom:'6px'}},
                ...[['hyperv','vmBackendHyperv'],['wsb','vmBackendWsb'],['virtualbox','vmBackendVirtualBox'],['winrm','vmBackendWinrm']].map(([value,label])=>h('label',{key:value,title:t(label)},
                  h('input',{type:'radio',name:idPrefix+'-vmBackend',id:idPrefix+'-vmBackend-'+value,value,checked:view.vmBackend===value,disabled:desktopDisabled||!supportsSetting('vmBackend',value),onChange:()=>changeWork({vmBackend:value})}),h('span',null,t(label))))),
              h('p',{className:'wcu-vm-caps','data-wincu-vm-capabilities':view.vmBackend},capKeys.map(key=>t(key)).join(' · ')),
              vmHeld&&h('p',{'data-wincu-vm-held':true,'data-tone':'warning'},fill(t(view.vmBackend==='virtualbox'?'vboxPending':view.vmBackend==='winrm'?'vmPendingHost':'vmPendingName'),{mode:savedMode})),
              view.vmBackend==='hyperv'&&activeProbe?.available===false&&['home-edition','not-enabled'].includes(activeProbe.reason)&&h('div',{className:'wcu-vm-notice','data-wincu-hyperv-unavailable':activeProbe.reason},
                h('p',{className:'wcu-vm-notice-text'},warnIcon(),t(activeProbe.reason==='home-edition'?'hypervHomeEdition':'hypervErrUnavailable')),
                h('div',{className:'wcu-vm-notice-actions'},
                  activeProbe.reason==='not-enabled'&&button('vmUseWsb',{className:'wcu-small',disabled:desktopDisabled||!supportsSetting('vmBackend','wsb'),onClick:()=>changeWork({vmBackend:'wsb'})}),
                  button('vmUseWinrm',{className:'wcu-small',disabled:desktopDisabled,onClick:()=>changeWork({vmBackend:'winrm'})}),
                  button('hypervUseQuiet',{className:'wcu-small',disabled:desktopDisabled,onClick:()=>changeWork({desktopTarget:'quiet'})}))),
              wsbBanner&&h('div',{className:'wcu-vm-notice','data-wincu-hyperv-unavailable':activeProbe.reason},
                h('p',{className:'wcu-vm-notice-text'},warnIcon(),t(activeProbe.reason==='home-edition'?'wsbHomeEdition':activeProbe.reason==='node-required'?'wsbErrNodeRequired':activeProbe.reason==='already-running'?'wsbErrAlreadyRunning':'wsbErrUnavailable')),
                ['home-edition','not-enabled','platform'].includes(activeProbe.reason)&&h('div',{className:'wcu-vm-notice-actions'},
                  button('vmUseWinrm',{className:'wcu-small',disabled:desktopDisabled,onClick:()=>changeWork({vmBackend:'winrm'})}),
                  button('hypervUseQuiet',{className:'wcu-small',disabled:desktopDisabled,onClick:()=>changeWork({desktopTarget:'quiet'})}))),
              winrmWarning&&h('p',{'data-wincu-hyperv-unavailable':activeProbe.reason||'winrm-service-stopped','data-tone':'warning'},t('winrmClientStopped')),
              h(AskDsh,{t,kind:view.vmBackend,prompt:t(view.vmBackend==='virtualbox'?'askDshVBox':view.vmBackend==='wsb'?'askDshWsb':view.vmBackend==='winrm'?'askDshWinrm':'askDshHyperv')}),
              h('strong',null,t(view.vmBackend==='virtualbox'?'vboxSetup':view.vmBackend==='wsb'?'wsbSetup':'hypervSetup')),
              view.vmBackend==='virtualbox'
                ?h('div',{'data-wincu-vbox':true},
                  h('p',null,t('vboxGuide')),
                  h('label',null,t('vboxMachine'),' ',
                    h('select',{className:'wcu-control',value:view.virtualboxVm||'',disabled:desktopDisabled,
                      onChange:event=>changeWork({virtualboxVm:event.target.value})},
                      h('option',{value:''},t('vboxChoose')),
                      view.virtualboxVm&&!activeProbe?.machines?.some(vm=>vm.id===view.virtualboxVm)&&h('option',{value:view.virtualboxVm},view.virtualboxVm),
                      ...(activeProbe?.machines||[]).map(vm=>h('option',{key:vm.id,value:vm.id},vm.name)))),
                  button('vboxRefresh',{className:'wcu-small',disabled:desktopDisabled,onClick:()=>setVmRefresh(i=>i+1)}),
                  // A failed list reads as the next step in the page language
                  // (VirtualBox older than 7.2, say); the raw text is the tooltip.
                  h('p',{role:'status',title:activeProbe&&!activeProbe.ok&&activeProbe.error||undefined},!activeProbe?t('vboxChecking')
                    :!activeProbe.ok?t(VBOX_ISSUES[String(activeProbe.error||'').match(/^WCU_VBOX_[A-Z_]+/)?.[0]]?.[0]||'vboxProbeFailed')
                    :!activeProbe.available?t('vboxMissing'):!activeProbe.machines?.length?t('vboxEmpty'):''),
                  button(hypervConfiguring?'hypervConfiguring':'hypervConfigure',{className:'wcu-small',
                    disabled:desktopDisabled||hypervConfiguring||vmSelectionPending||saved.desktopTarget!=='hyperv'||saved.vmBackend!=='virtualbox'||saved.virtualboxVm!==view.virtualboxVm||!activeProbe?.machines?.some(vm=>vm.id===saved.virtualboxVm),
                    onClick:configureHyperv}),result)
                :view.vmBackend==='winrm'
                ?h('ol',null,...[1,2,3,4,5].map(n=>h('li',{key:n,'data-tone':stepTone(n)},t('winrmStep'+n),
                  n===1&&h('span',{className:'wcu-address'},h('code',null,WINRM_GUEST_COMMAND),h(CopyButton,{text:WINRM_GUEST_COMMAND,t})),
                  n===3&&h('input',{className:'wcu-control',id:idPrefix+'-remoteHost','aria-label':t('remoteHost'),placeholder:t('remoteHostExample'),type:'text',maxLength:255,disabled:desktopDisabled,...typedProps('remoteHost',()=>applyVmField('remoteHost'))}),
                  n===4&&(winrmHostCommand?h('span',{className:'wcu-address'},h('code',null,winrmHostCommand),h(CopyButton,{text:winrmHostCommand,t})):h('span',{className:'wcu-hint'},t('winrmHostRequired'))),
                  n===5&&h('div',{className:'wcu-hyperv-action'},
                    button(hypervConfiguring?'hypervConfiguring':'hypervConfigure',{className:'wcu-small',disabled:desktopDisabled||hypervConfiguring||vmSelectionPending||saved.desktopTarget!=='hyperv'||saved.vmBackend!=='winrm'||!saved.remoteHost||saved.remoteHost!==view.remoteHost||'remoteHost' in typed,onClick:configureHyperv}),result))))
                :view.vmBackend==='wsb'
                  ?h('ol',null,...[1,2,3].map(n=>h('li',{key:n,'data-tone':stepTone(n)},t('wsbStep'+n),
                    n===3&&h('div',{className:'wcu-hyperv-action'},
                      button(hypervConfiguring?'hypervConfiguring':'wsbConfigure',{className:'wcu-small',disabled:desktopDisabled||hypervConfiguring||vmSelectionPending||saved.desktopTarget!=='hyperv'||saved.vmBackend!=='wsb',onClick:configureHyperv}),result))))
                :h('ol',null,...[1,2,3,4,5,6].map(n=>h('li',{key:n,'data-tone':stepTone(n)},t('hypervStep'+n),
                  n===2&&h('span',{className:'wcu-address'},h('code',null,HYPERV_GROUP_COMMAND),h(CopyButton,{text:HYPERV_GROUP_COMMAND,t})),
                  n===5&&h('input',{className:'wcu-control',id:idPrefix+'-hypervVm','aria-label':t('hypervVm'),placeholder:t('hypervVm'),type:'text',maxLength:120,disabled:desktopDisabled,...typedProps('hypervVm',()=>applyVmField('hypervVm'))}),
                  n===6&&h('div',{className:'wcu-hyperv-action'},
                    button(hypervConfiguring?'hypervConfiguring':'hypervConfigure',{className:'wcu-small',disabled:desktopDisabled||hypervConfiguring||vmSelectionPending||saved.desktopTarget!=='hyperv'||saved.vmBackend!=='hyperv'||!saved.hypervVm||saved.hypervVm!==view.hypervVm||'hypervVm' in typed,onClick:configureHyperv}),result)))));
          })())),
        // 3. Web pages: the two browsers DSH can use, each in its own box.
        // The connected personal browser is preferred. The dedicated browser
        // has its own profile and settings. Both boxes keep the grid aligned.
        h('section',{className:'wcu-section','data-wincu-browser-policy':true,'aria-labelledby':idPrefix+'-browser-title'},
          head(idPrefix+'-browser-title','browserTitle'),
          groupCard(!view.browserEnabled&&h('p',{className:'wcu-hint','data-wincu-browser-disabled':true},t('browserDisabledNote')),
          (supportsSetting('browserExtension')||supportsSetting('browserAttachUser'))&&h('div',{className:'wcu-lane','data-wincu-personal-browser':true,role:'group','aria-labelledby':idPrefix+'-personal-title'},
            h('div',{className:'wcu-lane-head'},h('h4',{id:idPrefix+'-personal-title'},t('localBrowser')),h('span',{className:'wcu-tag','data-wincu-recommended':true},t('extensionRecommended')),h('span',{className:'wcu-lane-note'},t('localBrowserNote'))),
            // The extension switch sits beside its connection state and action.
            supportsSetting('browserExtension')&&h('div',{className:'wcu-grid'},
              switchItem('browserExtension','browserExtension','browserExtensionHint',arts.extension(extensionOn&&!extensionBlocked),browserDisabled||Boolean(extensionBlocked),view.browserExtension!==false),
              h('div',{className:'wcu-item','data-wincu-extension-state':extensionStatus},h('div',{className:'wcu-art','aria-hidden':true},arts.extensionState(!extensionBlocked&&extensionOn&&shownBrowser?extensionName(shownBrowser.id):t('myBrowser'),!extensionBlocked&&extensionOn&&!browserReadFailed&&Boolean(connectedBrowser))),
                h('div',{className:'wcu-item-main'},
                  h('div',{className:'wcu-item-head wcu-action-head'},
                    extensionBlocked?h('span',{className:'wcu-item-title'},t('extensionUnavailable'))
                      :title(connectedBrowsers.length>1&&extensionStatus==='extensionConnected'?fill(t('checkConnectedCount'),{count:connectedBrowsers.length}):fill(t(extensionStatus),{browser:shownBrowser?extensionName(shownBrowser.id):''}),!extensionOn||hostIssue?null:connectedBrowser?(connectedBrowsers.every(entry=>entry.id==='firefox')?'extensionFirefoxConnectedHint':'extensionConnectedHint'):offBrowser?(offBrowser.id==='firefox'?'extensionFirefoxDisabledHint':'extensionDisabledHint')
                        :enabledBrowser?infoText('extension-closed',fill(t('extensionClosedHint'),{browser:extensionName(enabledBrowser.id)}))
                        :seenBrowser?infoText('extension-seen',fill(t('extensionSeenHint'),{browser:extensionName(seenBrowser.id)})):null),
                    hostIssue&&button(extensionRetrying?'extensionChecking':'extensionRetry',{className:'wcu-compact-action','data-wincu-extension-retry':true,
                      disabled:disabled||extensionRetrying,onClick:()=>{setExtensionRetrying(true);void loadExtension('POST',{key:extensionBrowserKeyRef.current}).finally(()=>setExtensionRetrying(false));}}),
                    !hostIssue&&!extensionBlocked&&extensionOn&&extension?.available&&extension.browsers.some(entry=>entry.installed&&!entry.connected)&&!extensionGuide&&
                      button(connectedBrowser?'extensionAddBrowserShort':offBrowser?'extensionEnable':knownBrowser?'extensionReinstall':'extensionInstall',{className:'wcu-compact-action','data-wincu-extension-install':true,
                        'data-wincu-extension-syncing':extensionConfigSyncing?'true':undefined,
                        'data-wincu-extension-stale':extensionConfigFailed?'failed':undefined,
                        title:connectedBrowser?t('extensionAddBrowser'):undefined,'aria-label':connectedBrowser?t('extensionAddBrowser'):undefined,
                        disabled:disabled||extensionConfigSyncing,onClick:()=>openExtensionGuide(connectedBrowser?undefined:(offBrowser?.id??knownBrowser?.id))}))))),
            extensionOn&&!extensionBlocked&&!hostIssue&&extension?.available&&!connectionStale&&localBrowsers.length>0&&
              h('div',{className:'wcu-browser-links',role:'group','aria-label':t('localBrowser')},...localBrowsers.map(entry=>{
                const notInstalled=!entry.installed&&!entry.connected;
                const state=notInstalled?'not-installed':entry.connected?'connected':entry.inProfile?.installed&&!entry.inProfile.enabled?'disabled'
                  :entry.inProfile?.enabled||(!entry.inProfile&&entry.seenAt)?'seen':'available';
                const active=!notInstalled&&extensionGuide&&guideBrowser===entry.id;
                const label=t(notInstalled?'linkNotInstalled':state==='connected'?'linkConnected':active?'linkGuiding':state==='disabled'?'extensionEnable':state==='seen'?'extensionReinstall':'linkConnect');
                const name=extensionName(entry.id);
                const interactive=!entry.connected&&!notInstalled;
                return h(interactive?'button':'span',{key:entry.id,className:'wcu-browser-link','data-wincu-browser-link':entry.id,'data-state':state,
                  ...(interactive?{type:'button',disabled:disabled||active||extensionRetrying||extensionLoadingKey===extensionBrowserKey,
                    'aria-label':name+' · '+label,onClick:()=>openExtensionGuide(entry.id,{scroll:true})}:{})},
                  Object.hasOwn(browserIcons,entry.id)&&h('img',{src:browserIcons[entry.id],width:19,height:19,alt:''}),
                  h('strong',null,name),h('span',null,label));
              })),
            // One line each under the tiles, not squeezed into the state tile.
            extensionBlocked&&h('p',{className:'wcu-lane-hint','data-wincu-extension-blocked':extensionBlocked},t(extensionBlocked)),
            !extensionBlocked&&extension?.reason==='wsl'&&(extensionStatus==='extensionUnavailable'||extensionStatus==='extensionPaused')&&h('p',{role:'status',className:'wcu-lane-hint','data-wincu-extension-wsl':true},t('extensionWslNote')),
            hostIssue&&h('p',{role:'status',className:'wcu-lane-hint','data-wincu-extension-host-issue':hostIssue},
              t(hostIssue==='policy-blocked'?'extensionHostBlockedHint':hostIssue==='acl-failed'?'extensionHostAclHint':
                hostIssue==='acl-check-failed'?'extensionHostCheckFailedHint':hostIssue==='reparse-point'?'extensionHostReparseHint':'extensionHostFailedHint')),
            !extensionBlocked&&extensionOn&&connectedBrowser&&!browserReadFailed&&!extensionGuide&&h('p',{className:'wcu-lane-hint','data-wincu-extension-authorization':true},t('extensionRisk1')),
            ...(!extensionBlocked&&extensionOn?pendingExtensions:[]).map(entry=>h('p',{key:entry.id,className:'wcu-lane-hint','data-wincu-extension-update':entry.id},fill(t('extensionUpdatePending'),{browser:extensionName(entry.id)}))),
            extensionOn&&!extensionBlocked&&!hostIssue&&extensionGuide&&!guideConnected&&extension?.available&&(()=>{
              const ids=extension.browsers.filter(entry=>entry.installed&&!entry.connected).map(entry=>entry.id);
              const id=ids.includes(guideBrowser)?guideBrowser:pickGuideBrowser(extension.browsers);
              if(!id)return null;
              const isFirefox=id==='firefox',chromeLike=!isFirefox&&id!=='edge',entry=extension.browsers.find(item=>item.id===id);
              const enable=Boolean(entry?.inProfile?.installed&&!entry.inProfile.enabled);
              const installed=Boolean(entry?.inProfile?.enabled);
              const store=!enable&&!installed&&typeof entry?.store==='string'?localizeStoreUrl(entry.store):null;
              const canOpenStore=Boolean(store&&entry?.canOpenStore!==false);
              const otherStore=Boolean(store&&entry?.otherStore);
              const altStore=!enable&&!installed&&id==='edge'&&!otherStore&&typeof entry?.altStore==='string'?localizeStoreUrl(entry.altStore):null;
              const folderForBrowser=isFirefox?(entry?.folder||extension.firefoxFolder):extension.folder;
              const values={browser:extensionName(id),page:entry?.page??(isFirefox?'about:addons':chromeLike?'chrome://extensions':'edge://extensions'),
                devmode:isFirefox?'':t(chromeLike?'extDevModeChrome':'extDevModeEdge'),load:isFirefox?'':t(chromeLike?'extLoadChrome':'extLoadEdge'),folder:folderForBrowser,
                store:store??'',add:t(isFirefox?'extStoreAddFirefox':chromeLike||otherStore?'extStoreAddChrome':'extStoreAddEdge'),
                otherStoreStep:otherStore?t('extensionAllowOtherStores')+' ':''};
              const storeNameKey=isFirefox?'extensionFirefoxStore':chromeLike||otherStore?'extensionChromeStore':'extensionEdgeStore';
              const address=text=>h('span',{className:'wcu-address'},h('code',null,text),h(CopyButton,{text,t}));
              const allowTab=h('li',{key:'tab'},t('extensionRisk1'));
              const checkPopup=h('li',{key:'switch'},t('extensionCheckPopup'));
              const steps=enable?[h('li',{key:1},fill(t('extensionStep1'),values),address(values.page)),h('li',{key:2},isFirefox?t('extensionFirefoxEnableStep2'):fill(t('extensionEnableStep2'),values)),checkPopup,allowTab]
                :installed?[h('li',{key:1},fill(t('extensionConnectInstalled'),values)),checkPopup,allowTab]
                :store?[canOpenStore
                  ?h('li',{key:1},button(storeOpening?'extensionOpeningStore':isFirefox?'extensionOpenFirefoxStore':'extensionOpenStore',{className:'wcu-small','data-wincu-open-extension-store':true,disabled:storeOpening||disabled,onClick:()=>{void launchStore(id);}}),
                    storeError===id&&h('p',{role:'status',className:'wcu-hint','data-wincu-store-error':true},fill(t(isFirefox?'extensionFirefoxStoreStep1':'extensionStoreStep1'),values)),
                    otherStore&&h('p',{className:'wcu-hint'},t('extensionAllowOtherStores')))
                  :h('li',{key:1,'data-wincu-store-manual':true},fill(t('extensionStep1'),values),address(store),
                    otherStore&&h('p',{className:'wcu-hint'},t('extensionAllowOtherStores'))),
                  h('li',{key:2},fill(t(isFirefox?'extensionFirefoxStoreStep2':'extensionStoreStep2'),values)),checkPopup,allowTab]
                :isFirefox&&!folderForBrowser?[h('li',{key:1},t('extensionLocalFolderMissing'))]
                :isFirefox?[
                  h('li',{key:1},t('extensionFirefoxStep1'),address('about:debugging#/runtime/this-firefox')),
                  h('li',{key:2},t('extensionFirefoxStep2')),
                  h('li',{key:3},t('extensionFirefoxStep3'),address(values.folder)),
                  checkPopup,allowTab]:null;
              return h('div',{className:'wcu-notice','data-wincu-extension-guide':id,'data-wincu-extension-way':enable?'enable':installed?'connect':store?'store':'unpacked'},
                h('div',{className:'wcu-guide-head'},h('strong',null,t(enable?'extensionRepair':installed?'extensionReinstall':'extensionSetup')),
                  ids.length>1&&h('div',{className:'wcu-segment',role:'radiogroup','aria-label':t('browserApp')},...ids.map(value=>h('label',{key:value},
                    h('input',{type:'radio',name:idPrefix+'-extension-browser',value,checked:id===value,onChange:()=>{
                      guideManualRef.current=true;setStoreError('');chooseGuideBrowser(value);
                      const chosen=extension.browsers.find(item=>item.id===value);
                      if(chosen&&(chosen.inProfile?.installed||!chosen.registered))void loadExtension('POST',{key:extensionBrowserKey});
                    }}),extensionName(value)))),
                  h('button',{type:'button',className:'wcu-fold','data-wincu-extension-fold':true,onClick:()=>{pendingGuideOpenRef.current=null;setExtensionGuide(false);setBrowserFallback(false);}},t('compactNote'))),
                // Keep DSH's sentence ahead of the manual steps, matching the
                // VM and vision guides; the store address stays at the end.
                store&&h('details',{key:id+':prompt',className:'wcu-detail',open:true,'data-wincu-extension-online-prompt':true},
                  h('summary',{'data-wincu-collapse':t('compactNote')},t('extensionOnlinePrompt')),
                  h(AskDsh,{t,kind:'extension-store',showTitle:false,prompt:fill(t(isFirefox?'askDshExtensionStoreFirefox':'askDshExtensionStore'),values)})),
                steps&&h('ol',{'data-wincu-extension-steps':true},...steps),
                !enable&&!installed&&!store&&isFirefox&&h('p',{className:'wcu-hint','data-wincu-firefox-temp-note':true},t('extensionFirefoxNote')),
                h('p',{role:'status','data-wincu-extension-waiting':true},t('extensionWaiting')),
                h('p',{className:'wcu-hint'},t(isFirefox?'extensionFirefoxRisk2':'extensionRisk2')),
                altStore&&h('p',{className:'wcu-hint','data-wincu-alt-store':true},
                  t('extensionEdgeAltStoreBefore'),
                  h('a',{href:altStore,target:'_blank',rel:'noopener noreferrer','data-wincu-extension-alt-store-link':true},t('extensionChromeStore')),
                  t('extensionEdgeAltStoreAfter')),
                store&&h('details',{key:id+':address:'+(storeError===id),open:storeError===id||undefined,className:'wcu-detail','data-wincu-store-address':true},h('summary',{'data-wincu-collapse':t('compactNote')},t('extensionStoreAddress')),h('a',{href:store,target:'_blank',rel:'noopener noreferrer','data-wincu-extension-store-link':true},t(storeNameKey)),address(store),
                  altStore&&h('div',{'data-wincu-alt-store-address':true},h('a',{href:altStore,target:'_blank',rel:'noopener noreferrer','data-wincu-extension-alt-store-address-link':true},t('extensionChromeStore')),address(altStore))));
            })(),
            h('details',{className:'wcu-detail wcu-browser-fallback','data-wincu-browser-fallback':true,open:browserFallback,
              onToggle:event=>{
                const open=event.currentTarget.open;
                setBrowserFallback(open);
                if(open&&extensionOn&&!extensionBlocked&&extension?.available)void loadExtension('POST',{key:extensionBrowserKeyRef.current});
              }},
              h('summary',{'data-wincu-collapse':t('compactNote')},t('browserFallback')),
              view.browserEnabled&&view.desktopTarget!=='hyperv'&&(extension?.reason==='wsl'||showLocalGuide)&&h('div',{className:'wcu-notice'},
                extension?.reason==='wsl'&&h('p',{className:'wcu-hint','data-wincu-extension-wsl-fallback':true},t('extensionWslFallbackNote')),
                showLocalGuide&&field(
                  h('label',{htmlFor:idPrefix+'-localInstallBrowser'},t('extensionLocalBrowser')),
                  settingChoice({id:idPrefix+'-localInstallBrowser',value:localTarget.id,onSelect:setLocalInstallBrowser},
                    localBrowsers.map(entry=>[entry.id,extensionName(entry.id)]))),
                showLocalGuide&&(()=>{
                  const selection=localTarget;
                  if(!selection.installed)return h('p',{className:'wcu-hint'},t('extensionLocalUnavailable'));
                  const isFirefox=selection.id==='firefox';
                  const edge=selection.id==='edge';
                  const folderForSel=isFirefox?(selection.folder||extension.firefoxFolder):extension.folder;
                  if(!folderForSel)return h('p',{className:'wcu-hint'},t('extensionLocalFolderMissing'));
                  const values={browser:extensionName(selection.id),page:selection.page??(isFirefox?'about:debugging#/runtime/this-firefox':edge?'edge://extensions':'chrome://extensions'),
                    devmode:isFirefox?'':t(edge?'extDevModeEdge':'extDevModeChrome'),load:isFirefox?'':t(edge?'extLoadEdge':'extLoadChrome'),folder:folderForSel};
                  const address=text=>h('span',{className:'wcu-address'},h('code',null,text),h(CopyButton,{text,t}));
                  if(isFirefox){
                    return h('div',{key:selection.id,'data-wincu-extension-local':'firefox'},h('strong',null,t('extensionFirefoxLocalTitle')),
                      h(AskDsh,{t,kind:'extension-local',showTitle:false,prompt:fill(t('askDshExtensionLocalFirefox'),values)}),
                      h('ol',null,
                        h('li',null,t('extensionFirefoxStep1'),address('about:debugging#/runtime/this-firefox')),
                        h('li',null,t('extensionFirefoxStep2')),
                        h('li',null,t('extensionFirefoxStep3'),address(values.folder)),
                        h('li',null,t('extensionCheckPopup')),h('li',null,t('extensionRisk1'))),
                      h('p',{className:'wcu-hint'},t('extensionFirefoxNote')));
                  }
                  return h('div',{key:selection.id,'data-wincu-extension-local':true},h('strong',null,t('extensionLocalTitle')),
                    h(AskDsh,{t,kind:'extension-local',showTitle:false,prompt:fill(t('askDshExtensionLocal'),values)}),
                    h('ol',null,
                      h('li',null,fill(t('extensionStep1'),values),address(values.page)),
                      h('li',null,fill(t('extensionStep2'),values)),
                      h('li',null,t('extensionStep3'),address(values.folder)),
                      h('li',null,t('extensionCheckPopup')),h('li',null,t('extensionRisk1'))),
                    edge&&h('p',{className:'wcu-hint'},t('extensionRisk3')));
                })()),
              supportsSetting('browserAttachUser')&&h('div',{className:'wcu-notice','data-wincu-attach-notice':true},
                h('div',{className:'wcu-guide-head'},h('strong',null,h('label',{htmlFor:idPrefix+'-browserAttachUser'},t('browserAttachUser')),info('browserAttachUserHint')),
                  toggle('browserAttachUser','browserAttachUser',browserDisabled||view.desktopTarget==='hyperv',view.browserAttachUser)),
                view.browserEnabled&&view.desktopTarget==='hyperv'&&h('p',{'data-wincu-attach-isolated':true},t('attachIsolatedNote')),
                view.browserEnabled&&view.desktopTarget!=='hyperv'&&h(React.Fragment,null,
                  supportsSetting('browserAttachApp')&&field(h('label',{htmlFor:idPrefix+'-browserAttachApp'},t('browserAttachApp')),
                    select('browserAttachApp',[['default','browserAttachAuto'],['edge','browserApp_edge'],['chrome','browserApp_chrome']],{disabled:disabled||browserDisabled})),
                  h('ol',null,h('li',null,t('attachStep1'),...(view.browserAttachApp==='chrome'||view.browserAttachApp==='edge'?[view.browserAttachApp]:['chrome','edge']).map(app=>{
                    const url=app+'://inspect/#remote-debugging';
                    return h('span',{className:'wcu-address',key:url},h('code',null,url),h(CopyButton,{text:url,t}));
                  })),h('li',null,t('attachStep2'))),
                  h('strong',null,t('attachRisks')),h('ul',null,h('li',null,t('attachRisk1')),h('li',null,t('attachRisk2'))))))),
          h('div',{className:'wcu-lane','data-wincu-dedicated-browser':true,role:'group','aria-labelledby':idPrefix+'-dedicated-title'},
            // Which program is the box's own choice, on its title line, so the
            // box holds one full row of tiles.
            h('div',{className:'wcu-lane-head'},h('h4',{id:idPrefix+'-dedicated-title'},t('dedicatedBrowser')),h('span',{className:'wcu-lane-note'},t('dedicatedBrowserNote')),
              h('div',{className:'wcu-end'},h('label',{htmlFor:idPrefix+'-browserApp'},t('browserApp')),info('browserAppHint'),
                settingChoice({id:idPrefix+'-browserApp',value:view.browserApp,disabled:disabled||browserDisabled,onSelect:chooseBrowserApp},
                  ['default','edge','chrome','firefox','custom'].map(app=>[app,t('browserApp_'+app),app==='custom'&&!supportsSetting('browserPath')])))),
            h('div',{className:'wcu-grid'},
              switchItem('browserVisible','browserVisible','browserVisibleHint',arts.browserVisible(isGeckoBrowser?false:view.browserVisible),browserDisabled||isGeckoBrowser,isGeckoBrowser?false:view.browserVisible),
              switchItem('browserSignIn','browserSignIn','browserSignInHint',arts.signIn(view.browserSignIn),browserDisabled,view.browserSignIn)),
            // Custom: the browser program's path, and a check that starts it the
            // way DSH does and says why it did not start (#109).
            view.browserEnabled&&view.browserApp==='custom'&&h('div',{className:'wcu-notice','data-wincu-browser-custom':true},
              pathField('browserPath','browserPath','browserPathPlaceholder',!disabled&&supportsSetting('browserPath'),applyBrowserPath,
                button(browserCheck.phase==='running'?'browserChecking':'browserCheck',{className:'wcu-small','data-wincu-browser-check':true,disabled:disabled||browserCheck.phase==='running'||!supportsSetting('browserPath'),onClick:()=>{void checkCustomBrowser();}})),
              browserCheck.phase==='failed'&&h('p',{className:'wcu-hint',role:'status','data-tone':'error','data-wincu-browser-result':'failed'},t('browserCheckFailed')),
              browserResult&&h('ul',{className:'wcu-check','data-wincu-browser-lines':true},...browserResult.map((line,i)=>h('li',{key:i,'data-check':line.tone,title:line.title||undefined},line.text))),
              h('p',{className:'wcu-hint'},t('browserPathNote'),' ',h('a',{href:BROWSER_SETUP_URL,target:'_blank',rel:'noopener noreferrer','data-wincu-browser-setup':true},t('browserSetupLink')))),
            // Kept sign-ins need nothing set up, but how to sign in, where the
            // sign-ins stay and the risks remain in view while the switch is on.
            view.browserEnabled&&isGeckoBrowser&&h('p',{className:'wcu-notice','data-wincu-firefox-notice':true},t('firefoxNotice'),' ',h('a',{href:'https://github.com/Yu-tao-Li/dsh-computer-use-win/blob/main/docs/browser-bidi.md',target:'_blank',rel:'noopener noreferrer'},t('learnMore'))),
            view.browserEnabled&&!isGeckoBrowser&&!customEngineResolving&&(()=>{
              const signInMode=view.browserSignInMode==='allowlist'?'allowlist':'all';
              const signInMatch=view.browserSignInMatch==='exact'?'exact':'subdomains';
              const signInIsolation=view.browserSignInIsolation==='shared'?'shared':'isolated';
              const signInSites=Array.isArray(view.browserSignInSites)?view.browserSignInSites:[];
              const maxSites=settingRules.browserSignInSites?.maxItems??64;
              const storedProfiles=Array.isArray(signInStore?.profiles)?signInStore.profiles:[];
              const storedBySite=new Map();
              for(const p of storedProfiles){
                if(p.kind==='site'&&p.site){
                  const list=storedBySite.get(p.site)??[];
                  list.push(p);
                  storedBySite.set(p.site,list);
                }
              }
              const extraProfiles=signInMode==='allowlist'
                ?(signInIsolation==='shared'
                  ?storedProfiles
                  :storedProfiles.filter(p=>!(p.kind==='site'&&p.site&&signInSites.includes(p.site))))
                :storedProfiles;
              const browserLabel=id=>id==='edge'?'Edge':id==='chrome'?'Chrome':id==='firefox'?'Firefox':t('signInBrowserCustom');
              const profileTargetLabel=entry=>(entry.kind==='site'&&entry.site?entry.site:t(entry.kind==='allowlist-shared'?'signInStoredSharedLabel':entry.kind==='all'?'signInStoredAllLabel':'signInStoredUnknownSite'))+' · '+browserLabel(entry.browser);
              const signInScopeSupported=supportsSetting('browserSignInMode')&&supportsSetting('browserSignInSites');
              const signInMatchSupported=supportsSetting('browserSignInMatch');
              const signInIsolationSupported=supportsSetting('browserSignInIsolation');
              const addSignInSites=()=>{
                const raw=signInSiteInput.trim();
                if(!raw){setSignInSiteError(t('signInErrEmpty'));return;}
                const parsed=parseSignInSitesClient(raw);
                if(parsed.invalid.length){
                  const first=parsed.invalid[0];
                  const msg=first.reason==='scheme'?t('signInErrScheme')
                    :first.reason==='port'?t('signInErrPort')
                    :first.reason==='ip'?t('signInErrIp')
                    :first.reason==='publicSuffix'?fill(t('signInErrPublicSuffix'),{value:first.value})
                    :fill(t('signInErrInvalid'),{value:first.value||raw});
                  setSignInSiteError(msg);
                  return;
                }
                const fresh=parsed.sites.filter(site=>!signInSites.includes(site));
                if(!fresh.length){setSignInSiteError(fill(t('signInErrDuplicate'),{value:parsed.sites[0]}));return;}
                if(signInSites.length+fresh.length>maxSites){setSignInSiteError(fill(t('signInErrLimit'),{max:maxSites}));return;}
                setSignInSiteError('');
                setSignInSiteInput('');
                setSignInShareNotice(null);
                commit({browserSignInSites:[...signInSites,...fresh]});
              };
              const allowStoredSite=site=>{
                if(disabled||browserDisabled||!signInScopeSupported||!view.browserSignIn||signInMode!=='allowlist')return;
                if(signInSites.includes(site))return;
                if(signInSites.length>=maxSites){setSignInSiteError(fill(t('signInErrLimit'),{max:maxSites}));return;}
                resetSignInClearConfirm();
                setSignInSiteError('');
                setSignInShareNotice(null);
                commit({browserSignInSites:[...signInSites,site]});
              };
              const removeSignInSite=site=>{
                if(disabled||browserDisabled||!signInScopeSupported)return;
                resetSignInClearConfirm();
                setSignInShareNotice(null);
                commit({browserSignInSites:signInSites.filter(item=>item!==site)});
              };
              const revokeAllSignInSites=async()=>{
                if(disabled||browserDisabled||!signInScopeSupported||!signInSites.length)return;
                resetSignInClearConfirm();
                const seq=signInPrepareSeqRef.current;
                setSignInShareNotice(null);
                setSignInClearNote(null);
                commit({browserSignInSites:[]});
                const outcome=await flush();
                if(signInPrepareSeqRef.current!==seq)return;
                if(outcome?.ok){
                  setSignInClearNote({tone:'success',text:t('signInSitesRevokedAll')});
                }else if(outcome?.ok===false){
                  setSignInClearNote({tone:'error',text:outcome.error||t('failed')});
                }
              };
              const requestClearConfirm=async(target,id='',label='',count=0)=>{
                const key=target==='every'?'every':id;
                const seq=++signInPrepareSeqRef.current;
                setSignInClearNote(null);
                setSignInClearConfirm(null);
                try{
                  const {status,data}=await requestJson(BROWSER_SIGNIN_ROUTE,{method:'POST',body:{op:'prepare-clear',target,...(id?{id}:{})},headers:{'x-wcu-request':'1'},timeoutMs:10000});
                  if(signInPrepareSeqRef.current!==seq)return;
                  if(status===200&&data?.ok&&typeof data.confirmToken==='string'){
                    setSignInClearConfirm({key,token:data.confirmToken,target,id,label,count});
                  }else{
                    setSignInClearConfirm(null);
                    setSignInClearNote({tone:'error',text:t('signInStoredFailed')});
                  }
                }catch{
                  if(signInPrepareSeqRef.current!==seq)return;
                  setSignInClearConfirm(null);
                  setSignInClearNote({tone:'error',text:t('signInStoredFailed')});
                }
              };
              const clearStoredProfile=async(target,id='',label='')=>{
                const key=target==='every'?'every':id;
                const confirmToken=signInClearConfirm?.key===key?signInClearConfirm.token:'';
                const targetName=label||signInClearConfirm?.label||'';
                signInPrepareSeqRef.current++;
                setSignInClearing(key);
                setSignInClearConfirm(null);
                setSignInClearNote(null);
                try{
                  const {status,data}=await requestJson(BROWSER_SIGNIN_ROUTE,{method:'POST',body:{op:'clear',target,...(id?{id}:{}),confirmToken},headers:{'x-wcu-request':'1'},timeoutMs:20000});
                  if(data&&Array.isArray(data.profiles)){setSignInStore(data);setSignInStoreError(false);}
                  else await loadSignInStore();
                  if(status===200&&data?.ok){
                    setSignInClearNote({tone:'success',text:target==='every'?t('signInStoredClearedAll'):fill(t('signInStoredCleared'),{target:targetName||t('signInStoredUnknownSite')})});
                  }else if(data?.reason==='inUse'){
                    setSignInClearNote({tone:'warning',text:t('signInStoredInUse')});
                  }else if(data?.reason==='busy'){
                    setSignInClearNote({tone:'warning',text:t('signInStoredBusy')});
                  }else{
                    setSignInClearNote({tone:'error',text:t('signInStoredFailed')});
                  }
                }catch{
                  setSignInClearNote({tone:'error',text:t('signInStoredFailed')});
                }finally{
                  setSignInClearing('');
                }
              };
              const renderConfirmBar=(confirmKey,promptText,confirmProps,onConfirm)=>signInClearConfirm?.key===confirmKey&&h('div',{className:'wcu-signin-confirm','data-wincu-signin-confirm-bar':confirmKey,role:'alert',...inlineConfirmContainerProps(resetSignInClearConfirm)},
                h('span',null,promptText),
                h('div',{className:'wcu-signin-actions'},
                  h('button',{type:'button',className:'wcu-signin-link','data-wincu-signin-clear-cancel':true,disabled:Boolean(signInClearing),onClick:resetSignInClearConfirm},t('signInStoredCancel')),
                  h('button',{type:'button',className:'wcu-signin-link','data-danger':true,disabled:Boolean(signInClearing),onClick:onConfirm,...confirmProps},signInClearing===confirmKey?t('signInStoredClearing'):t('signInStoredConfirm'))));
              const renderClearAllBar=()=>renderConfirmBar('every',fill(t('signInConfirmEveryPrompt'),{count:signInClearConfirm?.count||storedProfiles.length}),{'data-wincu-signin-clear-all-confirm':true},()=>{void clearStoredProfile('every');});
              const renderStoreError=()=>h('div',{className:'wcu-signin-stored-head','data-wincu-signin-store-error':true},
                h('span',{'data-tone':'error'},t('signInStoredLoadFailed')),
                h('div',{className:'wcu-signin-stored-tools'},
                  h('button',{type:'button',className:'wcu-signin-link','data-wincu-signin-retry':true,disabled:Boolean(signInClearing),onClick:()=>{setSignInClearNote(null);void loadSignInStore();}},t('signInStoredRetry'))));
              const renderStoredProfilesList=(entries,{allowReallow=false,statusMode='all'}={})=>h('ul',{className:'wcu-signin-list','data-wincu-signin-stored-list':true},...entries.map(entry=>{
                const targetLabel=profileTargetLabel(entry);
                const statusTag=entry.active
                  ?{key:'signInSiteActiveTag',accent:true}
                  :entry.kind==='allowlist-shared'
                    ?(statusMode==='off'?{key:'signInStoredKeptLocalTag',accent:false}:(statusMode!=='allowlist'||signInIsolation!=='shared')?{key:'signInStoredNotUsedTag',accent:false}:null)
                    :entry.kind==='site'
                      ?{key:statusMode==='allowlist'?(signInIsolation==='shared'?'signInStoredNotUsedTag':'signInSiteOffTag'):statusMode==='off'?'signInStoredKeptLocalTag':'signInStoredNotUsedTag',accent:false}
                      :statusMode==='off'?{key:'signInStoredKeptLocalTag',accent:false}:null;
                return h('li',{key:entry.id,className:'wcu-signin-item','data-wincu-signin-profile':entry.id,'data-kind':entry.kind},
                  h('div',{className:'wcu-signin-item-row'},
                    h('div',{className:'wcu-signin-item-main'},
                      entry.kind==='site'&&entry.site
                        ?h('span',{className:'wcu-signin-domain'},entry.site)
                        :h('span',{className:'wcu-signin-entry-name'},t(entry.kind==='allowlist-shared'?'signInStoredSharedLabel':entry.kind==='all'?'signInStoredAllLabel':'signInStoredUnknownSite')),
                      h('span',{className:'wcu-tag'},browserLabel(entry.browser)),
                      statusTag&&h('span',{className:'wcu-tag',...(statusTag.accent?{'data-tone':'accent'}:{})},t(statusTag.key))),
                    h('div',{className:'wcu-signin-actions'},
                      allowReallow&&entry.kind==='site'&&entry.site&&!signInSites.includes(entry.site)&&signInScopeSupported&&h('button',{type:'button',className:'wcu-signin-link','data-wincu-signin-reallow':entry.site,disabled:disabled||browserDisabled||Boolean(signInClearing),onClick:()=>allowStoredSite(entry.site)},t('signInSiteAllow')),
                      h('button',{type:'button',className:'wcu-signin-link','data-danger':true,'data-wincu-signin-clear':entry.id,disabled:Boolean(signInClearing),onClick:()=>{void requestClearConfirm('single',entry.id,targetLabel);}},t('signInStoredClear')))),
                  renderConfirmBar(entry.id,fill(t('signInConfirmSinglePrompt'),{target:targetLabel}),{'data-wincu-signin-clear-confirm':entry.id},()=>{void clearStoredProfile('single',entry.id,targetLabel);}));
              }));
              const topAlerts=h(React.Fragment,null,
                view.browserSignIn&&signInStore?.wslUnsupported&&h('p',{className:'wcu-signin-alert','data-tone':'warning','data-wincu-signin-wsl':true},t('signInWslNotice')),
                signInStore?.applying&&h('p',{role:'status',className:'wcu-signin-alert','data-tone':'warning','data-wincu-signin-applying':true},t('signInApplying')),
                signInClearNote&&h('p',{role:'status','aria-live':'polite',className:'wcu-signin-alert','data-tone':signInClearNote.tone,'data-leaving':signInClearNote.leaving?'true':undefined,'data-wincu-signin-clear-status':signInClearNote.tone},signInClearNote.text));
              if(!view.browserSignIn){
                if(!storedProfiles.length&&!signInStoreError&&!signInStore?.applying&&!signInClearNote)return null;
                return h(React.Fragment,null,
                  topAlerts,
                  (storedProfiles.length>0||signInStoreError)&&h('details',{className:'wcu-detail wcu-signin-leftover-fold','data-wincu-signin-leftover':true,open:signInOtherOpen,onToggle:e=>{const next=e.currentTarget.open;setSignInOtherOpen(next);if(!next)resetSignInClearConfirm();else void loadSignInStore();}},
                    h('summary',{'data-wincu-collapse':t('compactNote')},t('signInStoredTitle'),h('span',{className:'wcu-signin-head-meta'},signInStoreError?t('signInStoredLoadFailedShort'):fill(t('signInStoredCountMeta'),{count:storedProfiles.length}))),
                    h('div',{className:'wcu-notice wcu-signin-box','data-wincu-signin-stored':true},
                      signInStoreError
                        ?renderStoreError()
                        :h(React.Fragment,null,
                          h('div',{className:'wcu-signin-stored-head'},
                            h('span',null,t('signInLeftoverHint')),
                            h('div',{className:'wcu-signin-stored-tools'},
                              h('button',{type:'button',className:'wcu-signin-link','data-wincu-signin-refresh':true,disabled:Boolean(signInClearing),onClick:()=>{setSignInClearNote(null);void loadSignInStore();}},t('signInStoredRefresh')),
                              storedProfiles.length>0&&h('button',{type:'button',className:'wcu-signin-link','data-danger':true,'data-wincu-signin-clear-all':true,disabled:Boolean(signInClearing),onClick:()=>{void requestClearConfirm('every','','',storedProfiles.length);}},t('signInStoredClearAll')))),
                          renderClearAllBar(),
                          storedProfiles.length===0
                            ?h('p',{className:'wcu-signin-note','data-wincu-signin-stored-empty':true},t('signInStoredEmpty'))
                            :renderStoredProfilesList(storedProfiles,{allowReallow:false,statusMode:'off'})))));
              }
              const scopeBrief=signInMode==='all'
                ?t('signInModeAll')
                :signInSites.length
                  ?fill(t('signInScopeBriefCount'),{count:signInSites.length})
                  :t('signInScopeBriefEmpty');
              const renderStoredSection=()=>{
                if(signInStoreError)return h('div',{className:'wcu-signin-divider','data-wincu-signin-stored':true},renderStoreError());
                if(signInStore===null)return null;
                if(signInMode==='allowlist'&&extraProfiles.length===0){
                  return h('div',{className:'wcu-signin-divider','data-wincu-signin-stored':true},
                    h('div',{className:'wcu-signin-stored-head'},
                      h('span',{'data-wincu-signin-stored-empty':storedProfiles.length===0||undefined},storedProfiles.length?fill(t('signInStoredBarCount'),{count:storedProfiles.length}):t('signInStoredEmpty')),
                      h('div',{className:'wcu-signin-stored-tools'},
                        h('button',{type:'button',className:'wcu-signin-link','data-wincu-signin-refresh':true,disabled:Boolean(signInClearing),onClick:()=>{setSignInClearNote(null);void loadSignInStore();}},t('signInStoredRefresh')),
                        storedProfiles.length>0&&h('button',{type:'button',className:'wcu-signin-link','data-danger':true,'data-wincu-signin-clear-all':true,disabled:Boolean(signInClearing),onClick:()=>{void requestClearConfirm('every','','',storedProfiles.length);}},t('signInStoredClearAll')))),
                    renderClearAllBar());
                }
                if(signInMode==='all'&&storedProfiles.length===0){
                  return h('div',{className:'wcu-signin-divider','data-wincu-signin-stored':true},
                    h('div',{className:'wcu-signin-stored-head'},
                      h('span',{'data-wincu-signin-stored-empty':true},t('signInStoredEmpty')),
                      h('div',{className:'wcu-signin-stored-tools'},
                        h('button',{type:'button',className:'wcu-signin-link','data-wincu-signin-refresh':true,disabled:Boolean(signInClearing),onClick:()=>{setSignInClearNote(null);void loadSignInStore();}},t('signInStoredRefresh')))));
                }
                const listTitle=signInMode==='allowlist'&&signInIsolation!=='shared'?t('signInStoredOtherTitle'):t('signInStoredTitle');
                const listMeta=fill(t('signInStoredCountMeta'),{count:extraProfiles.length});
                return h('div',{className:'wcu-signin-divider','data-wincu-signin-stored':true},
                  h('details',{className:'wcu-detail wcu-signin-subfold','data-wincu-signin-stored-details':true,open:signInOtherOpen,onToggle:e=>{const next=e.currentTarget.open;setSignInOtherOpen(next);if(!next)resetSignInClearConfirm();else void loadSignInStore();}},
                    h('summary',{'data-wincu-collapse':t('compactNote')},listTitle,h('span',{className:'wcu-signin-head-meta'},listMeta)),
                    h('div',{className:'wcu-signin-subfold-body'},
                      h('div',{className:'wcu-signin-stored-head'},
                        h('span',null,fill(t('signInStoredBarCount'),{count:storedProfiles.length})),
                        h('div',{className:'wcu-signin-stored-tools'},
                          h('button',{type:'button',className:'wcu-signin-link','data-wincu-signin-refresh':true,disabled:Boolean(signInClearing),onClick:()=>{setSignInClearNote(null);void loadSignInStore();}},t('signInStoredRefresh')),
                          storedProfiles.length>0&&h('button',{type:'button',className:'wcu-signin-link','data-danger':true,'data-wincu-signin-clear-all':true,disabled:Boolean(signInClearing),onClick:()=>{void requestClearConfirm('every','','',storedProfiles.length);}},t('signInStoredClearAll')))),
                      renderClearAllBar(),
                      renderStoredProfilesList(extraProfiles,{allowReallow:signInMode==='allowlist',statusMode:signInMode}))));
              };
              return h(React.Fragment,null,
                topAlerts,
                signInScopeSupported&&h('details',{className:'wcu-detail wcu-signin-fold','data-wincu-signin-panel':true,open:signInPanelOpen,onToggle:e=>{const next=e.currentTarget.open;setSignInPanelOpen(next);if(!next)resetSignInClearConfirm();else void loadSignInStore();}},
                  h('summary',{'data-wincu-collapse':t('compactNote')},t('signInScope'),h('span',{className:'wcu-signin-head-meta','data-wincu-signin-head-meta':true},scopeBrief)),
                  h('div',{className:'wcu-notice wcu-signin-box'},
                    h('div',{className:'wcu-signin-mode-row','data-wincu-signin-mode':signInMode},
                      h('div',{className:'wcu-segment',role:'radiogroup','aria-label':t('signInScope')},
                        ...[['all','signInModeAll'],['allowlist','signInModeAllowlist']].map(([value,label])=>h('label',{key:value},
                          h('input',{type:'radio',name:idPrefix+'-browserSignInMode',id:idPrefix+'-browserSignInMode-'+value,value,checked:signInMode===value,disabled:disabled||browserDisabled,onChange:()=>{resetSignInClearConfirm();setSignInSiteError('');setSignInShareNotice(null);commit({browserSignInMode:value});}}),t(label)))),
                      info('signInScopeHint')),
                    h('p',{className:'wcu-signin-summary','data-wincu-signin-summary':signInMode,'data-tone':signInMode==='allowlist'&&!signInSites.length?'warning':undefined},
                      signInMode==='all'
                        ?t('signInSummaryAll')
                        :signInSites.length
                          ?fill(t(signInIsolation==='shared'?'signInSummaryAllowlistShared':'signInSummaryAllowlist'),{count:signInSites.length,match:t(signInMatch==='exact'?'signInMatchExact':'signInMatchSubdomains')})
                          :t('signInSummaryEmpty')),
                    signInMode==='allowlist'&&h('div',{'data-wincu-signin-allowlist':true},
                      h('div',{className:'wcu-signin-add','data-wincu-signin-add-row':true},
                        h('input',{className:'wcu-control',id:idPrefix+'-signInSiteInput','data-wincu-signin-input':true,type:'text',placeholder:t('signInSitePlaceholder'),value:signInSiteInput,disabled:disabled||browserDisabled,
                          onChange:e=>{setSignInSiteInput(e.target.value);if(signInSiteError)setSignInSiteError('');},
                          onKeyDown:e=>{if(e.nativeEvent?.isComposing||e.isComposing)return;if(e.key==='Enter'){e.preventDefault();addSignInSites();}}}),
                        h('button',{type:'button',className:'wcu-signin-add-btn','data-wincu-signin-add':true,disabled:disabled||browserDisabled,onClick:addSignInSites},t('signInSiteAdd'))),
                      signInSiteError&&h('p',{role:'status',className:'wcu-hint','data-tone':'error','data-wincu-signin-error':true},signInSiteError),
                      signInIsolation==='shared'&&h('p',{className:'wcu-signin-note','data-wincu-signin-share-add-note':true},t('signInShareAddNote')),
                      signInSites.length>0&&h(React.Fragment,null,
                        h('ul',{className:'wcu-signin-list','data-wincu-signin-sites':true},...signInSites.map(site=>{
                          const matches=signInIsolation==='shared'?[]:(storedBySite.get(site)??[]);
                          const isActive=matches.some(m=>m.active);
                          const singleProfile=matches.length===1?matches[0]:null;
                          const multiExpanded=matches.length>1&&Boolean(signInExpandedSites[site]);
                          const singleLabel=singleProfile?profileTargetLabel(singleProfile):'';
                          return h('li',{key:site,className:'wcu-signin-item','data-wincu-signin-site':site},
                            h('div',{className:'wcu-signin-item-row'},
                              h('div',{className:'wcu-signin-item-main'},
                                h('span',{className:'wcu-signin-domain'},site),
                                isActive&&h('span',{className:'wcu-tag','data-tone':'accent'},t('signInSiteActiveTag')),
                                matches.length===1&&h('span',{className:'wcu-tag'},fill(t('signInSiteSavedBrowser'),{browser:browserLabel(matches[0].browser)})),
                                matches.length>1&&h('span',{className:'wcu-tag'},fill(t('signInSiteSavedMulti'),{count:matches.length}))),
                              h('div',{className:'wcu-signin-actions'},
                                matches.length>1&&h('button',{type:'button',className:'wcu-signin-link','data-wincu-signin-site-expand':site,'aria-expanded':multiExpanded,onClick:()=>{resetSignInClearConfirm();setSignInExpandedSites(cur=>({...cur,[site]:!cur[site]}));}},t(multiExpanded?'signInSiteHideData':'signInSiteViewData')),
                                h('button',{type:'button',className:'wcu-signin-link','data-wincu-signin-remove':site,title:t('signInSiteRemoveTitle'),disabled:disabled||browserDisabled,onClick:()=>removeSignInSite(site)},t('signInSiteRemove')),
                                singleProfile&&h('button',{type:'button',className:'wcu-signin-link','data-danger':true,'data-wincu-signin-site-clear':site,'data-wincu-signin-clear':singleProfile.id,disabled:Boolean(signInClearing),onClick:()=>{void requestClearConfirm('single',singleProfile.id,singleLabel);}},t('signInStoredClear')))),
                            singleProfile&&renderConfirmBar(singleProfile.id,fill(t('signInConfirmSinglePrompt'),{target:singleLabel}),{'data-wincu-signin-site-clear-confirm':site,'data-wincu-signin-clear-confirm':singleProfile.id},()=>{void clearStoredProfile('single',singleProfile.id,singleLabel);}),
                            multiExpanded&&h('ul',{className:'wcu-signin-sublist','data-wincu-signin-site-profiles':site},...matches.map(entry=>{
                              const subLabel=profileTargetLabel(entry);
                              return h('li',{key:entry.id,className:'wcu-signin-subitem','data-wincu-signin-profile':entry.id,'data-kind':entry.kind},
                                h('div',{className:'wcu-signin-item-row'},
                                  h('div',{className:'wcu-signin-item-main'},
                                    h('span',{className:'wcu-tag'},browserLabel(entry.browser)),
                                    entry.active&&h('span',{className:'wcu-tag','data-tone':'accent'},t('signInSiteActiveTag'))),
                                  h('div',{className:'wcu-signin-actions'},
                                    h('button',{type:'button',className:'wcu-signin-link','data-danger':true,'data-wincu-signin-clear':entry.id,disabled:Boolean(signInClearing),onClick:()=>{void requestClearConfirm('single',entry.id,subLabel);}},t('signInStoredClear')))),
                                renderConfirmBar(entry.id,fill(t('signInConfirmSinglePrompt'),{target:subLabel}),{'data-wincu-signin-clear-confirm':entry.id},()=>{void clearStoredProfile('single',entry.id,subLabel);}));
                            })));
                        })),
                        h('div',{className:'wcu-signin-stored-head',style:{marginTop:'6px'}},
                          h('p',{className:'wcu-signin-note',style:{margin:0,flex:1,minWidth:'180px'},'data-wincu-signin-list-note':true},t('signInListBehaviorNote')),
                          h('button',{type:'button',className:'wcu-signin-link','data-danger':true,'data-wincu-signin-revoke-all':true,disabled:disabled||browserDisabled||Boolean(signInClearing),onClick:()=>{resetSignInClearConfirm();setSignInRevokeAllConfirm(true);}},t('signInSitesRevokeAll'))),
                        signInRevokeAllConfirm&&h('div',{className:'wcu-signin-confirm','data-wincu-signin-revoke-all-confirm-bar':true,role:'alert',...inlineConfirmContainerProps(()=>setSignInRevokeAllConfirm(false))},
                          h('span',null,fill(t('signInSitesRevokeAllPrompt'),{count:signInSites.length})),
                          h('div',{className:'wcu-signin-actions'},
                            h('button',{type:'button',className:'wcu-signin-link','data-wincu-signin-revoke-all-cancel':true,autoFocus:true,onClick:()=>setSignInRevokeAllConfirm(false)},t('signInStoredCancel')),
                            h('button',{type:'button',className:'wcu-signin-link','data-danger':true,'data-wincu-signin-revoke-all-confirm':true,disabled:disabled||browserDisabled,onClick:revokeAllSignInSites},t('signInSitesRevokeAllConfirm'))))),
                      signInMatchSupported&&h('div',{className:'wcu-signin-divider','data-wincu-signin-match':signInMatch},
                        h('div',{className:'wcu-signin-row'},
                          h('span',{className:'wcu-signin-label',id:idPrefix+'-signInMatch-label'},t('signInMatchTitle'),info('signInMatchHint')),
                          h('div',{className:'wcu-segment',role:'radiogroup','aria-labelledby':idPrefix+'-signInMatch-label'},
                            ...[['subdomains','signInMatchSubdomains'],['exact','signInMatchExact']].map(([value,label])=>h('label',{key:value},
                              h('input',{type:'radio',name:idPrefix+'-browserSignInMatch',id:idPrefix+'-browserSignInMatch-'+value,value,checked:signInMatch===value,disabled:disabled||browserDisabled,onChange:()=>{setSignInShareNotice(null);commit({browserSignInMatch:value});}}),t(label))))),
                        h('p',{className:'wcu-signin-summary'},t(signInMatch==='exact'?'signInMatchDescExact':'signInMatchDescSubdomains'))),
                      signInIsolationSupported&&h('div',{className:'wcu-signin-divider','data-wincu-signin-isolation':signInIsolation},
                        h('div',{className:'wcu-signin-row'},
                          h('span',{className:'wcu-signin-label',id:idPrefix+'-signInIsolation-label'},t('signInShareTitle')),
                          h('div',{className:'wcu-segment',role:'radiogroup','aria-labelledby':idPrefix+'-signInIsolation-label'},
                            ...[['isolated','signInShareIsolated'],['shared','signInShareShared']].map(([value,label])=>h('label',{key:value},
                              h('input',{type:'radio',name:idPrefix+'-browserSignInIsolation',id:idPrefix+'-browserSignInIsolation-'+value,value,checked:signInIsolation===value,disabled:disabled||browserDisabled,onChange:()=>{resetSignInClearConfirm();setSignInShareNotice(value==='shared'?'signInShareSwitchedShared':'signInShareSwitchedIsolated');commit({browserSignInIsolation:value});}}),t(label))))),
                        h('p',{className:'wcu-signin-summary'},t(signInIsolation==='shared'?'signInShareDescShared':'signInShareDescIsolated')),
                        signInShareNotice&&h('p',{role:'status','aria-live':'polite',className:'wcu-signin-alert','data-tone':'info','data-wincu-signin-share-notice':signInIsolation},t(signInShareNotice)))),
                    renderStoredSection())),
                h('details',{className:'wcu-detail wcu-signin-notice-fold','data-wincu-signin-notice':true,open:signInNoticeOpen,onToggle:e=>setSignInNoticeOpen(e.currentTarget.open)},
                  h('summary',{'data-wincu-collapse':t('compactNote')},t('signInSetup')),
                  h('div',{className:'wcu-notice'},
                    h('ol',null,h('li',null,t('signInStep1')),h('li',null,t('signInStep2')),
                      signInMode==='allowlist'&&h('li',{'data-wincu-signin-allowlist-note':true},t('signInStepAllowlist')),
                      !view.browserVisible&&h('li',{'data-wincu-signin-hidden':true},t('signInStepHidden')),
                      view.browserApp!=='chrome'&&h('li',{'data-wincu-signin-edge':true},t('signInStepEdge')),
                      keptFolder&&h('li',null,t('signInStep3'),h('span',{className:'wcu-address'},h('code',null,keptFolder),h(CopyButton,{text:keptFolder,t})))),
                    h('strong',null,t('signInRisks')),
                    h('ul',null,...[1,2,3].map(n=>h('li',{key:n},t('signInRisk'+n)))))),
                !signInNoticeOpen&&h('p',{className:'wcu-signin-risk-brief','data-wincu-signin-risk-brief':true},t('signInRiskBrief')));
            })()))),
        // 4. What shows while DSH uses the mouse and keyboard, and how to stop it.
        h('section',{className:'wcu-section','data-wincu-takeover':true,'aria-labelledby':idPrefix+'-takeover-title'},
          head(idPrefix+'-takeover-title','takeoverTitle',null,
            button('preview',{className:'wcu-small','data-wincu-preview':true,disabled:indicatorSectionDisabled||(!view.indicatorEnabled&&!view.cursorIndicatorEnabled),onClick:()=>commit({previewToken:Date.now()},{note:'previewed'}),title:t('previewTitle')}),
            button('openProgress',{className:'wcu-small','data-wincu-open-progress':true,title:t('progressSync'),disabled:indicatorSectionDisabled||!view.progressOverlayEnabled,onClick:()=>commit({progressPreviewToken:Date.now()},{note:'progressSync'})})),
          groupCard(h('div',{className:'wcu-grid'},
            switchItem('indicatorEnabled','indicator','indicatorHint',arts.indicator(view.indicatorEnabled,view.indicatorPosition==='bottom'),!view.computerUseEnabled),
            switchItem('cursorIndicatorEnabled','cursorIndicator','cursorIndicatorHint',arts.cursor(view.cursorIndicatorEnabled,idPrefix+'-spot'),!view.computerUseEnabled),
            switchItem('compactWindowEnabled','compactWindow','compactWindowHint',arts.compact(view.compactWindowEnabled),!view.computerUseEnabled),
            switchItem('progressOverlayEnabled','progressOverlay','progressOverlayHint',arts.overlay(view.progressOverlayEnabled),!view.computerUseEnabled),
            stopTile,
            item(h('label',{className:'wcu-art',htmlFor:idPrefix+'-taskListMode','aria-hidden':true},arts.taskList(view.taskListMode==='plan')),
              h('div',{className:'wcu-item-head wcu-task-mode'},title(t('taskList'),'taskListHint',{htmlFor:idPrefix+'-taskListMode'}),
                select('taskListMode',[['plan','taskListPlan'],['auto','taskListAuto']],{disabled:disabled||!supportsSetting('taskListMode')})))),
          recordMessage&&h('p',{role:'status',className:'wcu-hint'},t(recordMessage)),
          h('details',{className:'wcu-detail','data-wincu-takeover-details':true},h('summary',null,t('appearance')),
            h('div',{className:'wcu-fields'},
              h('div',{className:'wcu-field wcu-banner-text'},title(t('text'),null,{htmlFor:idPrefix+'-text'}),
                h('input',{className:'wcu-control wcu-text',id:idPrefix+'-text',type:'text',maxLength:settingRules.indicatorText.maxLength,disabled:indicatorDisabled,...typedProps('indicatorText',applyIndicatorText,shownIndicatorText)})),
              h('div',{className:'wcu-field','data-wincu-stop-hint':true},title(t('stopOnBanner'),'stopOnBannerHint',{htmlFor:idPrefix+'-indicatorStopHint'}),
                toggle('indicatorStopHint','stopOnBanner',!view.computerUseEnabled||!view.indicatorEnabled,view.indicatorEnabled&&view.indicatorStopHint)),
              field(title(t('position'),null,{id:idPrefix+'-position-label'}),h('div',{className:'wcu-segment',role:'radiogroup','aria-labelledby':idPrefix+'-position-label'},radio('indicatorPosition','top',t('top')),radio('indicatorPosition','bottom',t('bottom')))),
              field(title(t('delay'),'delayHint',{htmlFor:idPrefix+'-delay'}),h('div',{className:'wcu-number'},h('input',{className:'wcu-control',id:idPrefix+'-delay',type:'number',min:settingRules.indicatorIdleMs.min,max:settingRules.indicatorIdleMs.max,step:100,disabled:indicatorDisabled,...typedProps('indicatorIdleMs',()=>applyInteger('indicatorIdleMs'))}),h('span',{'aria-hidden':true},t('ms')))),
              field(title(t('remoteVisible'),'remoteVisibleHint',{htmlFor:idPrefix+'-remoteIndicatorVisible'}),toggle('remoteIndicatorVisible','remoteVisible')),
              field(title(t('progressMode'),'progressModeHint',{htmlFor:idPrefix+'-progressOverlayMode'}),select('progressOverlayMode',[['source','progressModeSource'],['summary','progressModeSummary']])),
              field(title(t('progressOpacity'),'progressOpacityHint',{htmlFor:idPrefix+'-progressOverlayOpacity'}),h('div',{className:'wcu-number'},h('input',{className:'wcu-control',id:idPrefix+'-progressOverlayOpacity',type:'number',min:settingRules.progressOverlayOpacity.min,max:settingRules.progressOverlayOpacity.max,disabled,...typedProps('progressOverlayOpacity',()=>applyInteger('progressOverlayOpacity'))}),h('span',{'aria-hidden':true},'%'))),
              // Size and place come from dragging the overlay (Adjust overlay);
              // a dragged place reads as Custom.
              field(title(t('progressPosition'),null,{htmlFor:idPrefix+'-progressOverlayPosition'}),select('progressOverlayPosition',[['top-right','progress_topRight'],['top-left','progress_topLeft'],['bottom-right','progress_bottomRight'],['bottom-left','progress_bottomLeft'],...(view.progressOverlayPosition==='custom'?[['custom','progress_custom']]:[])])),
              field(title(t('progressLocked'),'progressLockedHint',{htmlFor:idPrefix+'-progressOverlayLocked'}),toggle('progressOverlayLocked','progressLocked')),
              field(title(t('progressShortcut'),'progressShortcutHint',{htmlFor:idPrefix+'-progressLockShortcut'}),h('input',{className:'wcu-control wcu-text',id:idPrefix+'-progressLockShortcut',placeholder:'Ctrl+Alt+P',maxLength:50,disabled,...typedProps('progressLockShortcut',()=>applyLockShortcut()),onKeyDown:e=>{if(e.nativeEvent?.isComposing||e.isComposing||e.repeat)return;if(e.key==='Enter'){e.preventDefault();applyLockShortcut();return;}if(e.key==='Escape'&&'progressLockShortcut' in typed){e.preventDefault();e.stopPropagation();untype('progressLockShortcut');return;}if(['Control','Alt','Shift','Meta','OS','Escape','Tab'].includes(e.key))return;if(e.altKey||e.metaKey||(e.ctrlKey&&e.shiftKey)||/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(e.code||'')){const s=shortcutFromEvent(e);if(s){e.preventDefault();e.stopPropagation();applyLockShortcut(s);}}}})),
              field(title(t('physicalEscOnly'),'physicalEscOnlyHint',{htmlFor:idPrefix+'-physicalEscOnly'}),toggle('physicalEscOnly','physicalEscOnly',!view.computerUseEnabled)))))),
        // 5. Updates: whether the plugin looks for a new release by itself,
        // and whether it installs one when DSH starts. The second needs the
        // first, so it reads off while the first is off, and where the plugin
        // cannot install.
        h('section',{className:'wcu-section','data-wincu-updates':true,'aria-labelledby':idPrefix+'-updates-title'},
          head(idPrefix+'-updates-title','updatesTitle'),
          groupCard(h('div',{className:'wcu-grid'},
            switchItem('updateCheck','autoCheck','autoCheckHint',arts.updateCheck(view.updateCheck),false),
            switchItem('autoUpdate','autoUpdate',installable?'autoUpdateHint':'autoUpdateManualHint',arts.autoUpdate(view.updateCheck&&view.autoUpdate&&installable),!view.updateCheck||!installable,view.updateCheck&&view.autoUpdate&&installable)))),
        // 6. Advanced, last and open like the other cards: local icon
        // recognition beside saved workflows (#114), whose tile copies an
        // example sentence to send to DSH.
        h('section',{className:'wcu-section','data-wincu-advanced-section':true,'aria-labelledby':idPrefix+'-advanced-title'},
          head(idPrefix+'-advanced-title','advancedTitle'),
          groupCard(h('div',{className:'wcu-grid'},
            item(h('label',{className:'wcu-art',htmlFor:idPrefix+'-visualControlsEnabled','aria-hidden':true},arts.vision(view.visualControlsEnabled)),
              h('div',{className:'wcu-item-head wcu-vision-head'},
                h('div',{className:'wcu-vision-name'},title(t('visualControlsEnabled'),'visualControlsHelp',{htmlFor:idPrefix+'-visualControlsEnabled'}),
                  h('span',{className:'wcu-tag'},t('experimentalTag'))),
                toggle('visualControlsEnabled','visualControlsEnabled',!view.computerUseEnabled))),
            h('div',{className:'wcu-item','data-wincu-test-cases':true},picture(arts.cases()),
              h('div',{className:'wcu-item-main'},h('div',{className:'wcu-item-head wcu-action-head'},title(t('caseTitle'),'caseInstructions'),
                h(CopyLink,{text:t('caseSavePrompt'),label:'caseCopy',t,className:'wcu-compact-action','data-wincu-case-copy':true})))),
            // Self-learning: how DSH learns, and how often automatic
            // learning reviews its records (locked unless automatic).
            item(h('label',{className:'wcu-art',htmlFor:idPrefix+'-learningMode','aria-hidden':true},arts.learning(view.learningMode)),
              h('div',{className:'wcu-item-head','data-wincu-learning':view.learningMode},title(t('learningMode'),infoText('learningMode',t('learningInfo_'+view.learningMode)),{htmlFor:idPrefix+'-learningMode'}),
                select('learningMode',[['off','learning_off'],['explicit','learning_explicit'],['auto','learning_auto']],{disabled:disabled||!supportsSetting('learningMode')}))),
            item(h('label',{className:'wcu-art',htmlFor:idPrefix+'-learningFrequency','aria-hidden':true},arts.frequency(view.learningMode==='auto')),
              h('div',{className:'wcu-item-head'},title(t('learningFrequency'),'learningFrequencyInfo',{htmlFor:idPrefix+'-learningFrequency'}),
                select('learningFrequency',[['daily','frequency_daily'],['weekly','frequency_weekly'],['tasks20','frequency_tasks20']],{disabled:disabled||view.learningMode!=='auto'||!supportsSetting('learningFrequency')})))),
          supportsSetting('learningMode')&&h(Learned,{t,mode:view.learningMode}),
          h('div',{'data-wincu-vision':true},
            view.visualControlsEnabled&&h('div',{className:'wcu-vision-tools'},
              supportsSetting('visualFallbackMode')&&field(
                title(t('visualFallbackMode'),'visualFallbackModeInfo',{htmlFor:idPrefix+'-visualFallbackMode'}),
                select('visualFallbackMode',[['auto','visualFallback_auto'],['explicit','visualFallback_explicit']],{disabled:desktopDisabled||!supportsSetting('visualFallbackMode')})),
              pathField('visualPython','visualPython','visualPythonPlaceholder',!desktopDisabled&&supportsSetting('visualPython'),applyVisualPython,
                button(vision.phase==='running'?'visionChecking':'visionCheck',{className:'wcu-small','data-wincu-vision-check':true,disabled:desktopDisabled||visionInVm||vision.phase==='running',onClick:()=>{void checkVision();}})),
              visionInVm?h('p',{className:'wcu-hint','data-wincu-vision-vm':true},t('visionCheckVm'))
                  :vision.phase==='failed'?h('span',{role:'status','data-tone':'error','data-wincu-vision-result':'failed'},t('visionCheckFailed'))
                  :visionResult&&visionResult.every(line=>line.tone==='success')?h('span',{role:'status','data-tone':'success','data-wincu-vision-result':'ready'},t('visionReady')):null,
              visionResult&&!visionInVm&&h('ul',{className:'wcu-check','data-wincu-vision-lines':true},...visionResult.map((line,i)=>h('li',{key:i,'data-check':line.tone,title:line.title||undefined},line.text)))),
            h(VisionSetup,{t})),
          (supportsSetting('privacyCurtainEnabled')||supportsSetting('allowDshHostControl'))&&h('div',{className:'wcu-fields','data-wincu-safety-overrides':true,style:{marginTop:'12px',paddingTop:'12px',borderTop:'1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.2))'}},
            supportsSetting('privacyCurtainEnabled')&&field(
              title(t('privacyCurtainEnabled'),'privacyCurtainEnabledHint',{htmlFor:idPrefix+'-privacyCurtainEnabled'}),
              toggle('privacyCurtainEnabled','privacyCurtainEnabled',false)),
            supportsSetting('privacyCurtainEnabled')&&view.privacyCurtainEnabled===false&&h('p',{role:'status',className:'wcu-signin-alert','data-tone':'warn','data-wincu-privacy-curtain-off':true},t('privacyCurtainOffWarn')),
            supportsSetting('allowDshHostControl')&&field(
              title(t('allowDshHostControl'),'allowDshHostControlHint',{htmlFor:idPrefix+'-allowDshHostControl'}),
              toggle('allowDshHostControl','allowDshHostControl',false)),
            supportsSetting('allowDshHostControl')&&view.allowDshHostControl===true&&h('p',{role:'status',className:'wcu-signin-alert','data-tone':'warn','data-wincu-dsh-host-control-on':true},t('allowDshHostControlOnWarn'))),
          h(BuildFolders,{key:buildReset+'-'+buildLocal,t,disabled:desktopDisabled||visionInVm,local:buildLocal,onRules:setHasBuildFolders}))),
        // Standalone opt-in card at the bottom for configuring other AI clients.
        h(OtherHarnessesSetup,{t,narrow,idPrefix}),
        // 7. Restore defaults, at the bottom right; it asks once before it clears.
        h('div',{className:'wcu-reset-row','data-wincu-reset-row':true,...(confirmReset?inlineConfirmContainerProps(()=>setConfirmReset(false)):{})},
          confirmReset?[
            h('span',{key:'question'},t(hasBuildFolders?'buildResetConfirm':'resetConfirm')),
            h('button',{key:'yes',type:'button','data-wincu-reset-confirm':true,disabled:!writable,onClick:()=>{void restoreDefaults();}},t('resetConfirmYes')),
            h('button',{key:'no',type:'button','data-wincu-reset-cancel':true,autoFocus:true,onClick:()=>setConfirmReset(false)},t('resetCancel'))]
          :h('button',{type:'button','data-wincu-reset':true,disabled:!writable||!canReset,title:t(canReset?'resetDefaultsTitle':'resetNothing'),onClick:()=>setConfirmReset(true)},t('resetDefaults'))),
        status&&h('div',{className:'wcu-toast',role:'status','aria-live':'polite','data-tone':status.tone==='saving'?undefined:status.tone,'data-leaving':status.leaving?'true':undefined,'data-wincu-status':status.tone,onClick:()=>{if(status.tone!=='saving')showStatus(null);}},
          status.tone==='saving'&&h('span',{className:'wcu-spinner','aria-hidden':true}),h('span',null,status.text)),
        globalPaletteHostCount===0&&h(QuickCommandPalette,{t,onToast:showStatus,onLaunchWorkflow:wf=>setPaletteRunWf(wf),recording}),
        globalPaletteHostCount===0&&paletteRunWf&&h(WorkflowRunDialog,{t,workflow:paletteRunWf,onClose:()=>setPaletteRunWf(null)}),
        h(HandoffDockPortal,{t}));
    }
    const actionKeys={snapshot:'see',screenshot:'see',accessibility_tree:'read',list_windows:'windows',find:'findControl',element_info:'read',click:'clickAction',double_click:'doubleClick',move:'movePointer',drag:'dragAction',scroll:'scrollAction',type_text:'typeAction',keypress:'keyAction',focus:'focusAction',invoke:'invokeAction',set_value:'valueAction',activate_window:'windowAction',wait:'waitAction',ocr:'ocrAction',wait_for:'verifyAction',close_window:'closeAction',move_window:'moveWindowAction',launch_app:'launchAction',health:'healthAction',tools:'toolsAction'};


    const shortTool=name=>String(name||'').replace(/^(?:mcp__wincu__)?windows_computer_use_/,'');
    const desktopTool=name=>/^(?:mcp__wincu__)?windows_computer_use_(?!health$|tools$)[a-z_]+$/.test(name||'');
    const objectArgs=value=>{if(typeof value==='string')try{return JSON.parse(value);}catch{return {};}return value&&typeof value==='object'?value:{};};
    // DSH 0.1.7 and later send a tool result as {role:'tool', toolCallId,
    // source:{callId}, content, isError}. DSH 0.1.5 wraps it in one
    // {type:'tool-result', toolCallId, content, isError} block of a user
    // message. Neither has a top-level callId.
    function toolResult(message){
      const block=Array.isArray(message?.content)?message.content.find(part=>part?.type==='tool-result'):undefined;
      const inner=block??message??{};
      return {id:inner.toolCallId??message?.toolCallId??message?.source?.callId??message?.callId,content:Array.isArray(inner.content)?inner.content:[],isError:inner.isError===true};
    }
    function parseLeadingJsonObject(raw){
      if(typeof raw!=='string')return null;
      const trimmed=raw.trimStart();
      if(!trimmed.startsWith('{'))return null;
      try{const full=JSON.parse(trimmed);if(full&&typeof full==='object'&&!Array.isArray(full))return full;}catch{}
      const nl=trimmed.indexOf('\n');
      if(nl>0){
        const firstLine=trimmed.slice(0,nl).trim();
        if(firstLine.endsWith('}')){
          try{const parsed=JSON.parse(firstLine);if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed))return parsed;}catch{}
        }
      }
      let depth=0,inStr=false,esc=false;
      for(let i=0;i<trimmed.length;i++){
        const ch=trimmed[i];
        if(inStr){if(esc)esc=false;else if(ch==='\\')esc=true;else if(ch==='"')inStr=false;continue;}
        if(ch==='"')inStr=true;
        else if(ch==='{')depth++;
        else if(ch==='}'){
          depth--;
          if(depth===0){
            try{const obj=JSON.parse(trimmed.slice(0,i+1));if(obj&&typeof obj==='object'&&!Array.isArray(obj))return obj;}catch{}
            return null;
          }
        }
      }
      return null;
    }
    function receipt(message){
      for(const part of toolResult(message).content)if(part.type==='text'&&typeof part.text==='string'){const parsed=parseLeadingJsonObject(part.text);if(parsed)return parsed;}
      return {};
    }
    const resultStatus=message=>{
      const result=toolResult(message);
      if(result.isError)return result.content.some(part=>part.type==='text'&&/COMPUTER_USE_STOPPED_(?:BY_USER|IN_DSH)/.test(part.text))?'stopped':'failed';
      return receipt(message).verification==='unconfirmed'?'unconfirmed':'completed';
    };
    const mouseIcon=()=>h('svg',{viewBox:'0 0 24 24',width:17,height:17,fill:'none',stroke:'currentColor',strokeWidth:1.7,'aria-hidden':true,style:{verticalAlign:'middle',flexShrink:0}},h('rect',{x:6,y:2,width:12,height:20,rx:6}),h('path',{d:'M12 2v7M6 10h12'}));
    const activityCss=`.wcu-activity-wrap{margin:7px 0;color:var(--dsw-alias-label-secondary,inherit);font-size:13px;line-height:1.6}.wcu-activity{color:var(--dsw-alias-label-secondary,inherit);font-size:13px;line-height:1.6;margin:7px 0}.wcu-activity-wrap>.wcu-activity{margin:0}.wcu-activity>summary{cursor:pointer;display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;list-style:none}.wcu-activity>summary::-webkit-details-marker{display:none}.wcu-activity .wcu-activity-label{color:var(--dsw-alias-label-primary,inherit);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.wcu-activity .wcu-activity-state{font-size:12px;color:var(--dsw-alias-label-tertiary,#81858c);margin-left:4px;white-space:nowrap}.wcu-activity[open]{padding-bottom:8px}.wcu-activity ol{margin:10px 0 4px 22px;padding-left:16px}.wcu-activity li{padding:3px 0}.wcu-activity pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;max-height:240px;overflow:auto}.wcu-activity .wcu-activity-note,.wcu-activity-wrap .wcu-activity-note{font-size:12px;color:var(--dsw-alias-label-secondary,#61666b)}.wcu-activity-wrap .wcu-activity-banner{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:6px 0 0 24px;padding:6px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.24));background:var(--dsw-alias-bg-module-platform,rgba(128,128,128,.08));font-size:12px;line-height:1.5;color:var(--dsw-alias-label-primary,inherit)}.wcu-activity-wrap .wcu-activity-banner[data-tone=error]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c93b3b) 42%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c93b3b) 8%,transparent);color:var(--dsw-alias-state-error-primary,#c93b3b)}.wcu-activity-wrap .wcu-activity-banner[data-tone=ok]{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#156f40) 38%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#156f40) 8%,transparent)}.wcu-activity-wrap .wcu-activity-banner-close{margin-left:auto;border:0;background:transparent;color:var(--dsw-alias-label-tertiary,#81858c);padding:0 4px;font-size:14px;line-height:1;cursor:pointer}.wcu-activity .wcu-error-friendly{margin-top:3px;padding:4px 8px;border-radius:6px;border:.5px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#c93b3b) 36%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c93b3b) 6%,transparent);font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary,#c93b3b)}.wcu-activity .wcu-error-next{display:block;margin-top:2px;color:var(--dsw-alias-label-secondary,#61666b)}.wcu-activity button,.wcu-activity-wrap .wcu-activity-banner button:not(.wcu-activity-banner-close){color:inherit;background:transparent;border:1px solid var(--dsw-alias-border-l2,#8885);border-radius:6px;padding:3px 8px;cursor:pointer;font-size:12px}.wcu-activity button[data-saved=true]{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#156f40) 55%,transparent);color:var(--dsw-alias-state-success-primary,#156f40)}.wcu-activity button:focus-visible,.wcu-activity-wrap .wcu-activity-banner button:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:2px}`;
    function actionText(call,t){
      const args=objectArgs(call.args),action=shortTool(call.name);
      let label=t(actionKeys[action]||'seriesTitle');
      if(['activate_window','close_window','move_window'].includes(action)&&args.windowTitle)label+=quoteActivity(t,String(args.windowTitle).slice(0,90));
      if(action==='find'&&args.query)label+=quoteActivity(t,String(args.query).slice(0,60));
      return label;
    }
    function seriesText(calls,t){
      const textCall=calls.find(c=>c.status==='completed'&&shortTool(c.name)==='type_text'&&typeof objectArgs(c.args).text==='string');
      const query=textCall?objectArgs(textCall.args).text.trim():'';
      const searchWindow=calls.find(c=>c.status==='completed'&&/搜索|search|bing|google|百度/i.test(String(objectArgs(c.args).windowTitle||receipt(c.message).window?.title||'')));
      const submitted=textCall&&calls.find(c=>c.seq>textCall.seq&&shortTool(c.name)==='keypress'&&(objectArgs(c.args).keys||[]).some(key=>/^enter$/i.test(key))&&c.status==='completed');
      if(searchWindow&&submitted&&query&&query.length<=100&&!/[\r\n]/.test(query)){
        const observed=calls.some(c=>c.seq>submitted.seq&&['screenshot','snapshot','ocr','wait_for'].includes(shortTool(c.name))&&c.status==='completed'&&(String(receipt(c.message).window?.title||'').includes(query)||(shortTool(c.name)==='wait_for'&&receipt(c.message).verification==='observed'&&objectArgs(c.args).query===query)));
        return fill(t(observed?'searchObserved':'searchSubmitted'),{query});
      }
      const completed=calls.filter(c=>c.status==='completed');
      const primary=completed.filter(c=>shortTool(c.name)!=='wait');
      const selected=[...new Set((primary.length?primary:completed).map(c=>actionText(c,t)))].slice(-3);
      if(!selected.length)return t('seriesTitle');
      if(selected.length===1)return selected[0];
      return selected.slice(0,-1).join(t('listSep'))+t('and')+selected[selected.length-1];
    }
    function activityBody(call,renderFactorySlot,loadImage,openFile,t){
      const data=receipt(call.message),images=toolResult(call.message).content.filter(x=>x.type==='image'&&x.attachment);
      // Modern DSH receives a file receipt instead of storing raw MCP images
      // in its session. Open our PNG through DSH's file viewer on demand.
      const png=data.screenshot?.path;
      const hasScreenshot=data.screenshot?.delivery==='file'&&typeof png==='string'&&
        /^(?:[a-z]:[\\/]|\/(?![\\/]))[^\0\r\n]*[\\/](?:windows-computer-use-[0-9a-f]{32}|dsh-wcu-(?:browser|isolated)-screenshots[\\/][0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.png$/i.test(png);
      const errorHelp=call.status==='failed'?humanizeError(call,t):null;
      const rawErrorCode=call.status==='failed'?extractCallErrorCode(call):'';
      return h(React.Fragment,null,
        ['sent','dispatched'].includes(data.verification)&&h('div',{className:'wcu-activity-note'},t('sentOnly')),
        call.status==='unconfirmed'&&h('div',{className:'wcu-activity-note',role:'status'},t('stepUnconfirmed')),
        call.status==='stopped'&&h('div',{role:'status'},t('stoppedAction')),
        call.status==='failed'&&(errorHelp
          ?h('div',{className:'wcu-error-friendly',role:'status','data-wincu-error-code':errorHelp.code,title:errorHelp.code},
            h('span',null,errorHelp.reason),
            h('span',{className:'wcu-error-next'},errorHelp.next))
          :h('div',{role:'status','data-wincu-error-code':rawErrorCode||undefined,title:rawErrorCode||undefined},t('stepError'))),
        images.length>0&&renderFactorySlot&&loadImage&&renderFactorySlot('conversation.images.content',{images,loadImage,align:'start'}),
        hasScreenshot&&typeof openFile==='function'&&h('div',null,h('button',{type:'button',onClick:()=>openFile(png),'data-wincu-series-screenshot':true},t('viewScreenshot'))));
    }
    // DSH 0.2 passes the call's phase and, once it returned, a node holding
    // the result message. DSH 0.1.5 passes the node alone: a finished one has
    // kind, call (with argsRaw), content and isError.
    // The chat no longer shows one row per call: the task card at the bottom
    // of the turn shows the work, and the turn's summary row keeps each step
    // and its screenshots. Mark the host's call row so this works for the
    // direct and display:contents slot layouts, including mixed call groups.
    function MouseToolRow({phase,block}){
      const markedRow=React.useRef(null);
      const markCall=React.useCallback(element=>{
        const row=element?.closest('[data-chat-call-id]')??null;
        if(row===markedRow.current)return;
        markedRow.current?.removeAttribute('data-wincu-collapsed-call');
        row?.setAttribute('data-wincu-collapsed-call','');
        markedRow.current=row;
      },[]);
      const done=phase?phase==='result':!!block&&typeof block==='object'&&'kind' in block;
      const status=done?resultStatus(block?.message??block):'working';
      return h('span',{ref:markCall,hidden:true,'data-wincu-hide-call':true,'data-wincu-action':true,'data-wincu-status':status});
    }
    const hideRowsCss='[data-chat-call-id][data-wincu-collapsed-call],[data-chat-flow-kind="tool-call"]:has([data-wincu-collapsed-call]):not(:has([data-chat-call-id]:not([data-wincu-collapsed-call]))){display:none}';
    // Present-tense names for the step under the running task, or for the
    // task card's groups when DeepSeek gave no plan. Typed text is not shown.
    const stepKeys={snapshot:'step_see',screenshot:'step_see',accessibility_tree:'step_read',list_windows:'step_windows',find:'step_find',element_info:'step_read',click:'step_click',double_click:'step_doubleClick',move:'step_move',drag:'step_drag',scroll:'step_scroll',type_text:'step_type',keypress:'step_key',focus:'step_focus',invoke:'step_invoke',set_value:'step_value',activate_window:'step_window',wait:'step_wait',ocr:'step_ocr',wait_for:'step_verify',close_window:'step_close',move_window:'step_moveWindow',launch_app:'step_launch',batch:'step_batch'};
    const quoted=(value,limit,t)=>{const text=String(value??'').replace(/\s+/g,' ').trim();if(!text)return '';const clipped=text.length>limit?text.slice(0,limit)+'…':text;return typeof t==='function'?quoteActivity(t,clipped):' "'+clipped+'"';};
    function stepLabel(call,t){
      const args=objectArgs(call.args),action=shortTool(call.name),data=receipt(call.message);
      let label=t(stepKeys[action]||'seriesTitle');
      if(['activate_window','close_window','move_window'].includes(action))label+=quoted(args.windowTitle,40,t);
      else if(action==='find')label+=quoted(args.query,40,t);
      else if(['click','double_click','invoke','focus','set_value'].includes(action))label+=quoted(data.element?.name,30,t);
      else if(action==='keypress'&&Array.isArray(args.keys))label+=' '+args.keys.map(String).join('+').slice(0,40);
      else if(action==='launch_app'&&args.target)label+=quoted(String(args.target).split(/[\\/]/).pop().replace(/\.(?:exe|lnk|com)$/i,''),40,t);
      return label;
    }
    // Groups for a turn without a plan: calls in a row of the same kind.
    const stepGroups={snapshot:'look',screenshot:'look',accessibility_tree:'look',list_windows:'look',find:'look',element_info:'look',ocr:'look',activate_window:'window',close_window:'window',move_window:'window',launch_app:'window',click:'input',double_click:'input',move:'input',drag:'input',type_text:'input',keypress:'input',focus:'input',invoke:'input',set_value:'input',scroll:'scroll',wait:'check',wait_for:'check',batch:'batch'};
    const groupVerbs={click:'step_click',double_click:'step_doubleClick',move:'step_move',drag:'step_drag',type_text:'step_type',keypress:'step_keys',focus:'step_focus',invoke:'step_invoke',set_value:'step_value'};
    // Task numbers refer to the first plan in this turn. Keep their labels
    // stable even if the model sends a rolling checklist on every call.
    function taskPlan(calls){
      let plan=null,task=1;
      const tasks=calls.map(call=>{
        const args=objectArgs(call.args);
        if(Array.isArray(args.plan)){
          const items=args.plan.filter(item=>typeof item==='string').map(item=>item.replace(/\s+/g,' ').trim()).filter(Boolean).slice(0,8);
          if(items.length&&(!plan||(items.length>plan.length&&plan.every((item,i)=>item===items[i]))))plan=items;
        }
        if(!plan)return null;
        if(Number.isInteger(args.task)&&args.task>=1&&args.task<=plan.length)task=args.task;
        return task;
      });
      return plan&&{plan,tasks};
    }
    // The last call's name under the running task: repeats are counted, a
    // failed call is marked.
    function currentStep(calls,t,tasks){
      const last=calls[calls.length-1];
      if(!last)return null;
      const label=stepLabel(last,t);let count=1;
      for(let i=calls.length-2;i>=0&&calls[i].status==='completed';i--){
        if((tasks&&tasks[i]!==tasks.at(-1))||stepLabel(calls[i],t)!==label)break;
        count++;
      }
      const status=taskStatus(last);
      const errorInfo=status==='failed'?humanizeError(last,t):null;
      return {label:label+(count>1?' ×'+count:''),failed:status==='failed',unconfirmed:status==='unconfirmed',errorInfo};
    }
    const taskStatus=call=>!call?'todo':call.status==='stopped'?'failed':call.status;
    function taskRows(state,t){
      const calls=state.calls,planned=taskPlan(calls),step=currentStep(calls,t,planned?.tasks);
      if(planned){
        const {plan,tasks}=planned,current=tasks.at(-1),lastCallByTask=new Map();
        calls.forEach((call,index)=>lastCallByTask.set(tasks[index],call));
        return plan.map((label,index)=>{
          const n=index+1,status=n===current?'working':taskStatus(lastCallByTask.get(n));
          return {key:'p'+n,status,label,step:status==='working'?step:null};
        });
      }
      // No plan: finished waits are left out; the running group shows the
      // current step under it when its own name says less.
      const groups=[];
      calls.forEach((call,index)=>{
        const action=shortTool(call.name),kind=stepGroups[action]||action;
        if(kind==='check'&&action==='wait'&&call.status==='completed'&&index<calls.length-1)return;
        const last=groups[groups.length-1];
        if(last&&last.kind===kind&&kind!=='window')last.calls.push(call);else groups.push({kind,key:'g'+index,calls:[call]});
      });
      return groups.map((group,index)=>{
        const running=index===groups.length-1;
        const verbs=[...new Set(group.calls.map(call=>groupVerbs[shortTool(call.name)]).filter(Boolean))];
        const names=[...new Set(group.calls.map(call=>stepLabel(call,t)))];
        let label=verbs.length>1?verbs.slice(0,3).map(key=>t(key)).join(t('listSep')):names.length===1?names[0]:t(stepKeys[shortTool(group.calls[0].name)]||'seriesTitle');
        if(names.length===1&&group.calls.length>1)label+=' ×'+group.calls.length;
        return {key:group.key,status:running?'working':taskStatus(group.calls.at(-1)),label,
          step:running&&step&&(step.failed||step.unconfirmed||!step.label.startsWith(label))?step:null};
      });
    }
    const tasksCss=`.wcu-tasks{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));border-radius:12px;padding:6px 14px;margin:8px 0;max-width:560px;font-size:14px;line-height:22px;color:var(--dsw-alias-label-secondary,#6b7079)}.wcu-tasks ol{list-style:none;margin:0;padding:0}.wcu-tasks li{display:grid;grid-template-columns:16px minmax(0,1fr);column-gap:10px;align-items:center;margin:0;padding:5px 0;animation:wcu-task-in .3s ease-out}.wcu-tasks li>span{overflow-wrap:anywhere}.wcu-tasks li[data-task=completed]>span,.wcu-tasks li[data-task=todo]>span{color:var(--dsw-alias-label-tertiary,#8b9099)}.wcu-tasks li[data-task=failed]>span,.wcu-tasks li[data-task=failed] svg{color:var(--dsw-alias-state-error-primary,#c65050)}.wcu-tasks li[data-task=working]>span{color:var(--dsw-alias-label-primary,CanvasText);font-weight:600}.wcu-tasks svg{display:block;width:16px;height:16px;color:var(--dsw-alias-label-tertiary,#8b9099)}.wcu-tasks li[data-task=working] svg{color:var(--dsw-alias-label-secondary,#6b7079);animation:wcu-spin 1s linear infinite}.wcu-tasks .wcu-task-mark{stroke:var(--dsw-alias-bg-base,#fff)}.wcu-tasks .wcu-task-step{grid-column:2;font-size:12.5px;line-height:18px;color:var(--dsw-alias-label-tertiary,#8b9099);overflow-wrap:anywhere}.wcu-tasks .wcu-task-failed{margin-left:6px;color:var(--dsw-alias-label-warning,#c9822f)}.wcu-tasks .wcu-task-undo{margin-top:5px;padding:4px 8px;border-radius:7px;font-size:11.5px;line-height:1.45;border:.5px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 36%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 7%,transparent);color:var(--dsw-alias-label-primary,CanvasText)}.wcu-tasks .wcu-task-undo[data-tone=warn]{border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b26a00) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b26a00) 9%,transparent)}.wcu-tasks .wcu-task-footer{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:6px;padding-top:6px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));font-size:12px;color:var(--dsw-alias-label-tertiary,#8b9099)}.wcu-tasks .wcu-task-footer-err{color:var(--dsw-alias-state-error-primary,#c65050)}.wcu-tasks .wcu-task-pause-btn{height:24px;padding:0 9px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));background:transparent;color:var(--dsw-alias-label-secondary,#61666b);font:500 12px/1 inherit;cursor:pointer;white-space:nowrap}.wcu-tasks .wcu-task-pause-btn:hover:enabled{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1));color:var(--dsw-alias-label-primary,CanvasText)}.wcu-tasks .wcu-task-pause-btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6);outline-offset:2px}.wcu-tasks .wcu-task-pause-btn:disabled{opacity:.5;cursor:not-allowed}@keyframes wcu-spin{to{transform:rotate(360deg)}}@keyframes wcu-task-in{from{opacity:0;transform:translateY(4px)}}@media (prefers-reduced-motion:reduce){.wcu-tasks li,.wcu-tasks svg{animation:none!important}}`;
    const taskSvg=(...children)=>h('svg',{viewBox:'0 0 16 16','aria-hidden':true},...children);
    function taskIcon(status,t){
      if(status==='failed')return h('svg',{viewBox:'0 0 16 16',role:'img','aria-label':t('stepFailed')},
        h('circle',{cx:8,cy:8,r:6.5,fill:'none',stroke:'currentColor',strokeWidth:1.5}),
        h('path',{d:'M8 4.6v3.8m0 2.5h.01',stroke:'currentColor',strokeWidth:1.6,strokeLinecap:'round'}));
      if(status==='working')return taskSvg(h('circle',{cx:8,cy:8,r:6.4,fill:'none',stroke:'currentColor',strokeWidth:1.6,strokeOpacity:.25}),h('path',{d:'M8 1.6a6.4 6.4 0 1 1-6.1 4.4',fill:'none',stroke:'currentColor',strokeWidth:1.6,strokeLinecap:'round'}));
      if(status==='todo')return taskSvg(h('circle',{cx:8,cy:8,r:6.6,fill:'none',stroke:'currentColor',strokeWidth:1.4}));
      if(status==='unconfirmed')return h('svg',{viewBox:'0 0 16 16',role:'img','aria-label':t('stepUnconfirmed')},
        h('circle',{cx:8,cy:8,r:6.5,fill:'none',stroke:'currentColor',strokeWidth:1.5}),h('path',{d:'M6.4 6.1C6.4 4.3 10 4.3 10 6.1 10 7.6 8 7.1 8 9m0 2.4h.01',stroke:'currentColor',strokeWidth:1.4,strokeLinecap:'round',fill:'none'}));
      return taskSvg(h('circle',{cx:8,cy:8,r:8,fill:'currentColor'}),h('path',{className:'wcu-task-mark',d:'M4.7 8.3l2.2 2.2 4.4-4.7',fill:'none',strokeWidth:1.7,strokeLinecap:'round',strokeLinejoin:'round'}));
    }
    // While DSH works: the turn's tasks at the bottom of the turn, like
    // Claude's task list. Rows keep their keys, so only a new row fades in.
    function TaskCard({node,t,sessionId:propSessionId}){
      const handoffSnap=React.useSyncExternalStore(handoffClientStore.subscribe,handoffClientStore.getSnapshot,handoffClientStore.getSnapshot);
      const [pauseError,setPauseError]=React.useState('');
      const [pausing,setPausing]=React.useState(false);
      const sessionId=node?.data?.sessionId||propSessionId||inferSessionIdFromLocation()||null;
      const matchedActive=handoffSnap.active&&(!sessionId||!handoffSnap.active.sessionId||handoffSnap.active.sessionId===sessionId)?handoffSnap.active:null;
      const inlineHandoff=node?.data?.handoff??matchedActive;
      React.useEffect(()=>{if(inlineHandoff&&pauseError)setPauseError('');},[inlineHandoff,pauseError]);
      if(!node?.data||node.visibility==='hidden'||node.data.ended||!node.data.calls?.length)return null;
      const rows=taskRows(node.data,t),visibleCount=5;
      let hidden=0;
      if(rows.length>6){
        const prefix=rows.slice(0,-visibleCount);
        if(prefix.every(row=>row.status==='completed')){
          hidden=rows.length-visibleCount;
        }else if(rows.length>10){
          let leadingDone=0;
          while(leadingDone<prefix.length&&prefix[leadingDone].status!=='working')leadingDone++;
          if(leadingDone>=2)hidden=leadingDone;
        }
      }
      const undoCount=Number(node.data.undoCount||0);
      const undoBlocked=Boolean(node.data.undoBlocked);
      const triggerSoftPause=async()=>{
        if(pausing)return;
        setPauseError('');
        setPausing(true);
        try{
          const res=await handoffClientStore.submitAction({op:'pause',sessionId:sessionId||undefined,source:'chat_card',reason:'user_task_card_pause'});
          if(!res?.ok){
            const help=humanizeError(res?.data?.error||res?.error,t);
            setPauseError(help?help.summary:t('handoffActionFailed'));
          }
        }finally{
          setPausing(false);
        }
      };
      return h('div',{className:'wcu-tasks','data-wincu-tasks':true},h('style',null,tasksCss),
        h('ol',null,
          hidden>0&&h('li',{key:'earlier','data-task':'completed'},taskIcon('completed'),h('span',null,t('stepsEarlier').replace('{count}',String(hidden)))),
          ...rows.slice(hidden).map(row=>h('li',{key:row.key,'data-task':row.status},taskIcon(row.status,t),h('span',null,row.label),
            row.step&&h('div',{className:'wcu-task-step'},row.step.label,(row.step.failed||row.step.unconfirmed)&&h('span',{
              className:'wcu-task-failed',
              'data-wincu-error-code':row.step.failed&&row.step.errorInfo?row.step.errorInfo.code:undefined,
              title:row.step.failed&&row.step.errorInfo?row.step.errorInfo.code:undefined
            },row.step.failed&&row.step.errorInfo?row.step.errorInfo.summary:t(row.step.failed?'stepFailed':'stepUnconfirmed')))))),
        !inlineHandoff&&(undoBlocked||undoCount>0)&&h('div',{className:'wcu-task-undo','data-tone':undoBlocked?'warn':'info','data-wincu-task-undo-status':undoBlocked?'blocked':'available'},
          undoBlocked?t('taskUndoBlocked'):fill(t('taskUndoAvailable'),{count:undoCount})),
        !inlineHandoff&&h('div',{className:'wcu-task-footer'},
          pauseError?h('span',{className:'wcu-task-footer-err',role:'status'},pauseError):h('span',null,t('taskPauseNote')),
          h('button',{type:'button',className:'wcu-task-pause-btn','data-wincu-task-pause':true,disabled:pausing||handoffSnap.busy,onClick:()=>{void triggerSoftPause();}},t(pausing?'taskPausing':'taskPauseTakeover'))),
        inlineHandoff&&h(HandoffCard,{record:inlineHandoff,t,source:'chat_card',store:handoffClientStore}),
        h(HandoffDockPortal,{t}));
    }
    function buildFallbackTraceSteps(calls){
      return (Array.isArray(calls)?calls:[]).slice(0,500).map((c,idx)=>{
        const action=shortTool(c.name);
        const args=objectArgs(c.args);
        const safeArgs={};
        for(const k of ['browserTab','elementId','windowTitle','url','selector','role','name','keys','direction','deltaY','target','appName']){
          if(args[k]!==undefined&&k!=='text'&&k!=='value')safeArgs[k]=args[k];
        }
        const rec=receipt(c.message);
        return {
          seq:c.seq??idx+1,
          tool:c.name,
          action,
          args:safeArgs,
          status:c.status,
          ...(rec?.origin?{origin:rec.origin}:{}),
          ...(rec?.tab?.url?{url:rec.tab.url}:{}),
          ...(rec?.element?{element:rec.element}:{}),
          ...(rec?.window?{window:rec.window}:{})
        };
      });
    }
    function reduceSeries(state,event,context){
      const data=event.data||{};
      const foundSid=extractEventSessionId(event,context);
      const foundTurn=Number.isInteger(data.turn)?data.turn:state.turn;
      const base=(foundSid&&!state.sessionId)||(foundTurn!==undefined&&state.turn===undefined)
        ?{...state,...(foundSid&&!state.sessionId?{sessionId:foundSid}:{}),...(foundTurn!==undefined&&state.turn===undefined?{turn:foundTurn}:{})}
        :state;
      if(event.type==='tool/call'&&desktopTool(data.name))return {...base,calls:[...base.calls,{id:data.callId,name:data.name,args:data.arguments,seq:event.seq,status:'working'}]};
      if(event.type==='tool/result'){
        const result=toolResult(data.message),id=result.id??data.callId;
        // A first call without a plan was refused before it ran; the model
        // repeats it with one, so it is no step of its own.
        if(result.isError&&result.content.some(part=>part.type==='text'&&/PLAN_REQUIRED:/.test(part.text)))return {...base,calls:base.calls.filter(call=>call.id!==id)};
        const rec=receipt(data.message);
        const errCode=extractCallErrorCode(data.message);
        const undoSnapshotCount=Number(rec?.undoSnapshotCount??rec?.undoCount??(Array.isArray(rec?.undoJournal)?rec.undoJournal.length:NaN));
        const nextUndoCount=Number.isFinite(undoSnapshotCount)?undoSnapshotCount:base.undoCount;
        const nextUndoBlocked=Boolean(base.undoBlocked||rec?.backtrackBlocked||errCode==='BACKTRACK_IRREVERSIBLE_BARRIER');
        return {
          ...base,
          ...(nextUndoCount!==undefined?{undoCount:nextUndoCount}:{}),
          ...(nextUndoBlocked?{undoBlocked:true}:{}),
          calls:base.calls.map(call=>id!==undefined&&call.id===id?{...call,message:data.message,status:resultStatus(data.message)}:call)
        };
      }
      if(event.type==='turn/end')return {...base,ended:true,reason:data.reason?.kind||'completed'};
      return base;
    }
    // One Context per turn, started only by turn/start, as DSH's own turn-tail
    // Definition does. DSH 0.1.5 throws on a second start Match for a Context,
    // and the throw left every conversation's history paging stuck (#76).
    // Once a Definition has materialized a chat node, DSH forbids withdrawing
    // it back to null; keep the same key with hidden visibility instead.
    const hideMaterialized=context=>{const current=context.current?.get?.('chat')??null;return current==null?null:current.visibility==='hidden'?current:{...current,visibility:'hidden'};};
    const seriesEvents=['turn/start','turn/end','tool/call','tool/result'];
    const seriesDefinition={
      kind:'wincu-series',target:'chat',
      match:event=>seriesEvents.includes(event.type)&&Number.isInteger(event.data?.turn)?{id:String(event.data.turn),role:event.type==='turn/start'?'start':'update'}:null,
      start:(context,match)=>reduceSeries({calls:[],seq:match.event.seq,ended:false,turn:match.event.data?.turn},match.event,context),
      update:(context,match)=>reduceSeries(context.state,match.event,context),
      buildViewNode:context=>!context.state?.ended||!context.state.calls.length?hideMaterialized(context):{key:context.key,kind:'wincu-series',id:context.id,target:'chat',anchorSeq:context.state.calls[0].seq,location:context.start?.location??{kind:'unresolved'},visibility:'visible',groupTree:'turn',data:context.state}
    };
    // The task card's Definition. It sees the same calls as the series, and
    // also the turn's streamed text, only to keep its anchor just after the
    // latest event: DSH orders a turn's items by anchor, so the card stays
    // under the newest thinking and text. It hides once the turn ends; the
    // series row then sums the turn up.
    const tasksEvents=['turn/start','turn/end','tool/call','tool/result','assistant/live-chunk','assistant/message','assistant/attempt','step/start','step/end'];
    const tasksDefinition={
      kind:'wincu-tasks',target:'chat',
      match:event=>tasksEvents.includes(event.type)&&Number.isInteger(event.data?.turn)?{id:String(event.data.turn),role:event.type==='turn/start'?'start':'update'}:null,
      start:(context,match)=>({...reduceSeries({calls:[],seq:match.event.seq,ended:false,turn:match.event.data?.turn},match.event,context),tail:match.event.seq}),
      update:(context,match)=>{
        const state=context.state,event=match.event;
        if(['tool/call','tool/result','turn/end'].includes(event.type))return {...reduceSeries(state,event,context),tail:Math.max(state.tail??0,event.seq??0)};
        // Streamed text moves the anchor only while the card shows.
        const sid=extractEventSessionId(event,context);
        const withSid=sid&&!state.sessionId?{...state,sessionId:sid}:state;
        return !withSid.ended&&withSid.calls.length&&event.seq>(withSid.tail??0)?{...withSid,tail:event.seq}:withSid;
      },
      buildViewNode:context=>{const state=context.state;return !state||state.ended||!state.calls.length?hideMaterialized(context):{key:context.key,kind:'wincu-tasks',id:context.id,target:'chat',anchorSeq:state.tail+0.5,location:context.start?.location??{kind:'unresolved'},visibility:'visible',groupTree:'turn',data:state};}
    };
    function TurnDraftReviewDialog({draftId,initialDraft,t,onClose,onPromoted,onDiscarded}){
      const [loading,setLoading]=React.useState(true);
      const [draft,setDraft]=React.useState(initialDraft||null);
      const [draftDigest,setDraftDigest]=React.useState('');
      const [name,setName]=React.useState(String(initialDraft?.title||'').trim());
      const [aliasesText,setAliasesText]=React.useState('');
      const [removedIndices,setRemovedIndices]=React.useState([]);
      const [conflict,setConflict]=React.useState(false);
      const [replace,setReplace]=React.useState(false);
      const [busy,setBusy]=React.useState(false);
      const [confirmDiscard,setConfirmDiscard]=React.useState(false);
      const [errorMsg,setErrorMsg]=React.useState('');
      React.useEffect(()=>{
        let cancelled=false;
        const load=async()=>{
          if(!draftId||typeof fetch!=='function'){
            if(!cancelled){setLoading(false);setErrorMsg(t('turnDraftLoadFailed'));}
            return;
          }
          setLoading(true);setErrorMsg('');setRemovedIndices([]);setConflict(false);setReplace(false);
          try{
            const res=await requestJson(WORKFLOWS_ROUTE+'?op=draft-detail&draftId='+encodeURIComponent(draftId),{headers:{'x-wcu-request':'1'},timeoutMs:10000});
            if(cancelled)return;
            if(res?.ok&&res.data?.ok&&res.data.draft){
              setDraft(res.data.draft);
              setDraftDigest(String(res.data.draftDigest||''));
              setName(prev=>prev||String(res.data.draft.title||res.data.draft.expectedOrigin||draftId).trim());
            }else{
              setErrorMsg(t('turnDraftLoadFailed'));
            }
          }catch{
            if(!cancelled)setErrorMsg(t('turnDraftLoadFailed'));
          }finally{
            if(!cancelled)setLoading(false);
          }
        };
        void load();
        return ()=>{cancelled=true;};
      },[draftId]);
      const steps=Array.isArray(draft?.steps)?draft.steps:[];
      const keptIndices=steps.map((_,idx)=>idx+1).filter((_,idx)=>!removedIndices.includes(idx));
      const toggleStepKeep=idx=>{
        setRemovedIndices(cur=>cur.includes(idx)?cur.filter(i=>i!==idx):[...cur,idx]);
        if(errorMsg)setErrorMsg('');
      };
      const promote=async()=>{
        const clean=String(name||'').trim();
        if(!clean){setErrorMsg(t('turnDraftNameRequired'));return;}
        if(steps.length>0&&keptIndices.length===0){setErrorMsg(t('turnDraftStepsRequired'));return;}
        if(!draftDigest||busy)return;
        setBusy(true);setErrorMsg('');
        try{
          const aliases=String(aliasesText||'').split(/[,，]/).map(s=>s.trim()).filter(Boolean);
          const body={
            op:'draft-promote',
            draftId,
            draftDigest,
            name:clean,
            ...(aliases.length?{aliases}:{}),
            ...(replace?{replace:true}:{}),
            ...(steps.length>0?{stepIndices:keptIndices}:{})
          };
          const res=await requestJson(WORKFLOWS_ROUTE,{
            method:'POST',
            headers:{'x-wcu-request':'1'},
            body,
            timeoutMs:15000
          });
          if(res?.ok&&res.data?.ok){
            onPromoted?.(clean);
            onClose?.();
          }else{
            const rawErr=res?.data?.error||res?.error;
            const errCode=extractCallErrorCode(rawErr);
            const isExists=errCode==='TEST_CASE_EXISTS'||rawErr==='TEST_CASE_EXISTS'||(res?.status===409&&errCode!=='WORKFLOW_CONFLICT');
            if(isExists){
              setConflict(true);
              setErrorMsg(t('wfDraftConflictNote'));
            }else{
              const help=humanizeError(rawErr,t);
              setErrorMsg(help?help.summary:String(rawErr||t('turnSaveWorkflowFailed')));
            }
          }
        }catch{
          setErrorMsg(t('turnSaveWorkflowFailed'));
        }finally{
          setBusy(false);
        }
      };
      const discard=async()=>{
        if(!draftDigest||busy)return;
        setBusy(true);setErrorMsg('');
        try{
          const res=await requestJson(WORKFLOWS_ROUTE,{
            method:'POST',
            headers:{'x-wcu-request':'1'},
            body:{op:'draft-discard',draftId,draftDigest},
            timeoutMs:15000
          });
          if(res?.ok&&res.data?.ok){
            onDiscarded?.();
            onClose?.();
          }else{
            const help=humanizeError(res?.data?.error||res?.error,t);
            setErrorMsg(help?help.summary:String(res?.data?.error||t('turnSaveWorkflowFailed')));
          }
        }catch{
          setErrorMsg(t('turnSaveWorkflowFailed'));
        }finally{
          setBusy(false);
        }
      };
      const originLabel=draft?.expectedOrigin||draft?.appLabel||draft?.target?.origin||'';
      const stepsHeading=removedIndices.length>0
        ?fill(t('turnDraftStepsSelected'),{kept:keptIndices.length,steps:steps.length})
        :fill(t('turnDraftStepsHeading'),{steps:steps.length});
      return h(ComposerDialogShell,{title:t('turnDraftDialogTitle'),closeLabel:t('wfRunClose'),dataAttr:'data-wincu-turn-draft-dialog',onClose},
        loading?h('p',{className:'wcu-dialog-body',role:'status'},t('turnDraftLoading'))
          :h('div',{style:{display:'flex',flexDirection:'column',gap:'10px',marginTop:'8px'}},
            originLabel&&h('div',{className:'wcu-cmd-wf-meta'},originLabel),
            h('label',{style:{display:'flex',flexDirection:'column',gap:'4px',fontSize:'12px'}},
              h('span',null,t('turnDraftNameLabel')),
              h('input',{type:'text','data-wincu-turn-draft-name':true,value:name,disabled:busy,onChange:e=>{setName(e.target.value);if(conflict)setConflict(false);if(replace)setReplace(false);if(errorMsg)setErrorMsg('');},style:{padding:'6px 8px',borderRadius:'6px',border:'1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.34))',background:'var(--dsw-alias-bg-layer-1,Canvas)',color:'inherit',fontSize:'13px'}})),
            h('label',{style:{display:'flex',flexDirection:'column',gap:'4px',fontSize:'12px'}},
              h('span',null,t('turnDraftAliasesLabel')),
              h('input',{type:'text','data-wincu-turn-draft-aliases':true,value:aliasesText,disabled:busy,onChange:e=>setAliasesText(e.target.value),style:{padding:'6px 8px',borderRadius:'6px',border:'1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.34))',background:'var(--dsw-alias-bg-layer-1,Canvas)',color:'inherit',fontSize:'13px'}})),
            steps.length>0&&h('div',{style:{display:'flex',flexDirection:'column',gap:'4px'}},
              h('span',{style:{fontSize:'12px',fontWeight:500},'data-wincu-turn-draft-steps-heading':true},stepsHeading),
              h('div',{'data-wincu-turn-draft-steps':true,style:{display:'flex',flexDirection:'column',gap:'4px',maxHeight:'220px',overflowY:'auto',padding:'6px 8px',borderRadius:'6px',border:'1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.24))',fontSize:'12px',lineHeight:1.5}},
                ...steps.map((st,i)=>{
                  const removed=removedIndices.includes(i);
                  const stepDesc=[st.type,st.textHint||st.urlTemplate||st.selector||st.appLabel||st.reason].filter(Boolean).join(' · ');
                  return h('label',{key:i,'data-wincu-turn-draft-step':i,'data-removed':removed?'true':undefined,style:{display:'flex',alignItems:'flex-start',gap:'6px',cursor:busy?'default':'pointer',opacity:removed?0.5:1,textDecoration:removed?'line-through':'none'}},
                    h('input',{type:'checkbox','data-wincu-turn-draft-step-check':i,'aria-label':fill(t('turnDraftStepKeepLabel'),{index:i+1}),checked:!removed,disabled:busy,onChange:()=>toggleStepKeep(i),style:{marginTop:'2px',flex:'none'}}),
                    h('span',{style:{fontWeight:600,flex:'none'}},String(i+1)+'.'),
                    h('span',{style:{overflowWrap:'anywhere',flex:1}},stepDesc),
                    st.inputKey&&h('span',{className:'wcu-tag'},'{{'+st.inputKey+'}}'),
                    st.risky&&h('span',{className:'wcu-tag','data-tone':'warn'},t('wfRiskBadge')));
                }))),
            conflict&&h('label',{style:{display:'flex',alignItems:'center',gap:'6px',fontSize:'12px'}},
              h('input',{type:'checkbox','data-wincu-turn-draft-replace':true,checked:replace,disabled:busy,onChange:e=>setReplace(Boolean(e.target.checked))}),
              t('wfDraftReplaceLabel')),
            errorMsg&&h('p',{role:'status','data-wincu-turn-draft-error':true,style:{margin:0,fontSize:'12px',color:'var(--dsw-alias-state-error-primary,#c93b3b)'}},errorMsg),
            h('p',{className:'wcu-cmd-wf-meta',style:{margin:0}},t('turnDraftSettingsHint')),
            h('div',{style:{display:'flex',gap:'8px',flexWrap:'wrap',marginTop:'4px',alignItems:'center'}},
              h('button',{type:'button',className:'wcu-small','data-wincu-turn-draft-promote':true,disabled:busy||!draftDigest||(steps.length>0&&keptIndices.length===0),onClick:()=>{setConfirmDiscard(false);void promote();}},t(busy?'turnDraftSavingBtn':'turnDraftSaveBtn')),
              confirmDiscard
                ?h('span',{className:'wcu-inline-confirm','data-wincu-turn-draft-discard-confirm':true,...inlineConfirmContainerProps(()=>setConfirmDiscard(false))},
                  h('span',{className:'wcu-cmd-wf-meta'},t('wfDraftDiscardPrompt')),
                  h('button',{type:'button',className:'wcu-small','data-tone':'error','data-wincu-turn-draft-discard-yes':true,disabled:busy||!draftDigest,onClick:()=>{setConfirmDiscard(false);void discard();}},t('wfDraftDiscardConfirm')),
                  h('button',{type:'button',className:'wcu-small','data-wincu-turn-draft-discard-no':true,disabled:busy,autoFocus:true,onClick:()=>setConfirmDiscard(false)},t('workflowAliasCancel')))
                :h('button',{type:'button',className:'wcu-small','data-wincu-turn-draft-discard':true,disabled:busy||!draftDigest,onClick:()=>setConfirmDiscard(true)},t('turnDraftDiscardBtn')))));
    }
    function SeriesRow({node,t,renderFactorySlot,loadImage,openFile,sessionId:propSessionId}){
      const [reportState,setReportState]=React.useState({phase:'idle',result:null,openPhase:'idle'});
      const [wfSaveState,setWfSaveState]=React.useState({phase:'idle',result:null,error:'',promotedName:''});
      const [draftDialog,setDraftDialog]=React.useState(null);
      const [summaryCopied,setSummaryCopied]=React.useState(false);
      const [wfBtnFlash,setWfBtnFlash]=React.useState(false);
      const [reportBtnFlash,setReportBtnFlash]=React.useState(false);
      if(!node?.data||node.visibility==='hidden'||!node.data.calls?.length)return null;
      const state=node.data;
      const resolvedSessionId=state.sessionId||propSessionId||inferSessionIdFromLocation()||'';
      const status=state.reason==='aborted'||state.calls.some(c=>c.status==='stopped')?'stoppedAction'
        :state.reason==='error'||state.calls.some(c=>c.status==='failed'||c.status==='working')?'failedAction'
        :state.calls.some(c=>c.status==='unconfirmed')?'stepUnconfirmed':'completed';
      const hasFailed=status==='failedAction'||status==='stoppedAction'||state.calls.some(c=>c.status==='failed'||c.status==='stopped');
      const laneInfo=classifyTurnWorkflowLane(state.calls);
      const titleText=seriesText(state.calls,t);
      const copyTurnSummary=async event=>{
        event.preventDefault();
        event.stopPropagation();
        const ok=await copyPlainText(buildTroubleshootSummary({calls:state.calls,status}));
        if(ok){setSummaryCopied(true);setTimeout(()=>setSummaryCopied(false),1800);}
      };
      const revealOrReviewDraft=(draftId,initialDraft)=>{
        const navigated=openLearnedDraftsTarget(draftId||'');
        if(!navigated&&draftId){
          setDraftDialog({draftId,initialDraft:initialDraft||null});
        }
      };
      const saveAsWorkflow=async event=>{
        event.preventDefault();
        event.stopPropagation();
        if(wfSaveState.phase==='running'||typeof fetch!=='function')return;
        setWfSaveState({phase:'running',result:null,error:'',promotedName:''});
        try{
          const body=resolvedSessionId
            ?{op:'draft-from-turn',sessionId:resolvedSessionId,...(node.id?{turnId:String(node.id)}:{})}
            :{op:'draft-from-turn',...(node.id?{turnId:String(node.id)}:{}),traceSteps:buildFallbackTraceSteps(state.calls)};
          const {ok,data}=await requestJson(WORKFLOWS_ROUTE,{
            method:'POST',
            headers:{'x-wcu-request':'1'},
            body,
            timeoutMs:15000
          });
          if(ok&&data?.ok){
            setWfSaveState({phase:'saved',result:data,error:'',promotedName:''});
            setWfBtnFlash(true);
            setTimeout(()=>setWfBtnFlash(false),2400);
            openLearnedDraftsTarget(data.draftId||'');
          }else{
            setWfSaveState({phase:'failed',result:null,error:String(data?.error||'ERROR'),promotedName:''});
          }
        }catch{
          setWfSaveState({phase:'failed',result:null,error:'NETWORK_ERROR',promotedName:''});
        }
      };
      const exportReport=async event=>{
        event.preventDefault();
        event.stopPropagation();
        if(reportState.phase==='running'||typeof fetch!=='function')return;
        setReportState({phase:'running',result:null,openPhase:'idle'});
        const rawTurnId=node.id!==undefined&&node.id!==null?String(node.id).trim():'';
        const parsedTurnNum=/^\d+$/.test(rawTurnId)?Number(rawTurnId):(Number.isInteger(state.turn)?state.turn:undefined);
        const turnVal=parsedTurnNum!==undefined?parsedTurnNum:(rawTurnId||undefined);
        const baseBody={
          ...(resolvedSessionId?{sessionId:resolvedSessionId}:{}),
          ...(turnVal!==undefined?{turn:turnVal}:{}),
          ...(rawTurnId?{turnId:rawTurnId}:{}),
          title:titleText,
          format:'html',
          saveToDisk:true,
          openAfterSave:false
        };
        try{
          const canLoadServerTimeline=Boolean(resolvedSessionId||rawTurnId);
          let res=await requestJson(TURN_REPORT_ROUTE,{
            method:'POST',
            headers:{'x-wcu-request':'1'},
            body:canLoadServerTimeline?baseBody:{...baseBody,calls:enrichCallsForReport(state.calls)},
            timeoutMs:30000
          });
          // Only fall back to enriched frontend calls when the server has no cached timeline for this turn.
          const serverTimelineEmpty=res.data?.code==='EMPTY_TURN_TIMELINE'||res.data?.error==='EMPTY_TURN_TIMELINE'||(res.ok&&res.data?.ok&&(res.data.stepCount??0)===0&&!res.data.embeddedScreenshots&&!res.data.totalDurationMs);
          if(canLoadServerTimeline&&serverTimelineEmpty&&state.calls.length>0){
            const fallbackRes=await requestJson(TURN_REPORT_ROUTE,{
              method:'POST',
              headers:{'x-wcu-request':'1'},
              body:{...baseBody,calls:enrichCallsForReport(state.calls)},
              timeoutMs:30000
            });
            if(fallbackRes.ok&&fallbackRes.data?.ok)res=fallbackRes;
          }
          const finalCount=res.data?.stepCount;
          if(res.ok&&res.data?.ok&&(finalCount===undefined||Number(finalCount)>0)){
            setReportState({phase:'saved',result:res.data,openPhase:'idle'});
            setReportBtnFlash(true);
            setTimeout(()=>setReportBtnFlash(false),2400);
          }else{
            setReportState({phase:'failed',result:null,openPhase:'idle'});
          }
        }catch{
          setReportState({phase:'failed',result:null,openPhase:'idle'});
        }
      };
      const openSavedReport=async()=>{
        const info=reportState.result;
        if(!info)return;
        if(info.canOpenInBrowser===true&&info.fileName&&typeof fetch==='function'){
          setReportState(prev=>({...prev,openPhase:'opening'}));
          try{
            const res=await requestJson(TURN_REPORT_ROUTE,{
              method:'POST',
              headers:{'x-wcu-request':'1'},
              body:{op:'open',fileName:info.fileName},
              timeoutMs:10000
            });
            if(res?.ok&&res.data?.ok&&res.data.opened){
              setReportState(prev=>({...prev,openPhase:'opened'}));
              return;
            }
          }catch{}
          if(info.filePath&&typeof openFile==='function'){
            openFile(info.filePath);
            setReportState(prev=>({...prev,openPhase:'opened'}));
            return;
          }
          setReportState(prev=>({...prev,openPhase:'failed'}));
          return;
        }
        if(info.filePath&&typeof openFile==='function'){
          openFile(info.filePath);
          setReportState(prev=>({...prev,openPhase:'opened'}));
          return;
        }
        if(info.html){
          downloadTextFile(info.fileName||'turn-report.html',info.html,'text/html;charset=utf-8');
        }
      };
      const draftMeta=wfSaveState.result?.draft;
      const draftSurfaces=Array.isArray(draftMeta?.surfaces)?draftMeta.surfaces:[];
      const savedDraftKind=draftMeta?.kind==='mixed_workflow_draft'||draftMeta?.kind==='hybrid_workflow_draft'||(draftSurfaces.includes('desktop')&&draftSurfaces.includes('browser'))||(draftMeta?.kind!=='browser_workflow_draft'&&laneInfo.lane==='hybrid')
        ?'hybrid'
        :draftMeta?.kind==='desktop_workflow_draft'||draftSurfaces.includes('desktop')||(draftMeta?.kind!=='browser_workflow_draft'&&laneInfo.lane==='desktop')
          ?'desktop'
          :'browser';
      const savedMsgKey=savedDraftKind==='hybrid'?'turnSaveWorkflowSavedHybrid':savedDraftKind==='desktop'?'turnSaveWorkflowSavedDesktop':'turnSaveWorkflowSaved';
      const emptyMsgKey=laneInfo.lane==='desktop'?'turnSaveWorkflowDesktopEmpty':laneInfo.lane==='hybrid'?'turnSaveWorkflowHybridEmpty':'turnSaveWorkflowEmpty';
      const saveBtnTitle=t(laneInfo.lane==='hybrid'?'turnSaveWorkflowTitleHybrid':laneInfo.lane==='desktop'?'turnSaveWorkflowTitleDesktop':'turnSaveWorkflowTitleBrowser');
      const canOpenReport=Boolean(reportState.result&&(reportState.result.canOpenInBrowser===true||(reportState.result.filePath&&typeof openFile==='function')));
      return h('div',{className:'wcu-activity-wrap','data-wincu-series-wrap':true},
        h('style',null,activityCss+inlineWidgetCss),
        h('details',{className:'wcu-activity','data-wincu-series':true},
          h('summary',null,
            mouseIcon(),
            h('span',{className:'wcu-activity-label'},titleText),
            h('span',{className:'wcu-activity-state'},t(status)+' · '+state.calls.length+' '+t('seriesCount')),
            h('span',{style:{marginLeft:'auto',display:'inline-flex',alignItems:'center',gap:'6px'}},
              hasFailed&&h('button',{type:'button',style:{fontSize:'12px'},'data-wincu-series-copy-summary':true,'data-copied':summaryCopied?'true':undefined,onClick:copyTurnSummary},t(summaryCopied?'copied':'seriesCopySummary')),
              h('button',{type:'button',style:{fontSize:'12px'},title:saveBtnTitle,'data-wincu-save-workflow':wfSaveState.phase,'data-wincu-workflow-lane':laneInfo.lane,'data-saved':wfBtnFlash?'true':undefined,disabled:wfSaveState.phase==='running',onClick:saveAsWorkflow},t(wfSaveState.phase==='running'?'turnSaveWorkflowRunning':wfBtnFlash?'turnSaveWorkflowSavedBtn':'turnSaveWorkflow')),
              h('button',{type:'button',style:{fontSize:'12px'},'data-wincu-turn-report':reportState.phase,'data-saved':reportBtnFlash?'true':undefined,disabled:reportState.phase==='running',onClick:exportReport},t(reportState.phase==='running'?'turnReportRunning':reportBtnFlash?'turnReportSavedBtn':'turnReportExport')))),
          h('ol',null,...state.calls.map(call=>h('li',{key:call.id},actionText(call,t),activityBody(call,renderFactorySlot,loadImage,openFile,t))))),
        wfSaveState.phase==='saved'&&wfSaveState.result&&h('div',{className:'wcu-activity-note wcu-activity-banner','data-tone':'ok',role:'status','data-wincu-save-workflow-status':'saved','data-wincu-workflow-saved-kind':savedDraftKind},
          h('span',null,fill(t(savedMsgKey),{steps:wfSaveState.result.stepCount??wfSaveState.result.draft?.steps?.length??0})),
          h('button',{type:'button','data-wincu-save-workflow-open':wfSaveState.result.draftId||'true',onClick:()=>revealOrReviewDraft(wfSaveState.result.draftId||'',wfSaveState.result.draft)},t('turnSaveWorkflowOpen')),
          h('button',{type:'button',className:'wcu-activity-banner-close','aria-label':t('wfRunClose'),onClick:()=>setWfSaveState({phase:'idle',result:null,error:'',promotedName:''})},'×')),
        wfSaveState.phase==='promoted'&&h('div',{className:'wcu-activity-note wcu-activity-banner','data-tone':'ok',role:'status','data-wincu-save-workflow-status':'promoted'},
          h('span',null,fill(t('turnDraftPromoted'),{name:wfSaveState.promotedName})),
          h('button',{type:'button',className:'wcu-activity-banner-close','aria-label':t('wfRunClose'),onClick:()=>setWfSaveState({phase:'idle',result:null,error:'',promotedName:''})},'×')),
        wfSaveState.phase==='discarded'&&h('div',{className:'wcu-activity-note wcu-activity-banner',role:'status','data-wincu-save-workflow-status':'discarded'},
          h('span',null,t('turnDraftDiscarded')),
          h('button',{type:'button',className:'wcu-activity-banner-close','aria-label':t('wfRunClose'),onClick:()=>setWfSaveState({phase:'idle',result:null,error:'',promotedName:''})},'×')),
        wfSaveState.phase==='failed'&&h('div',{className:'wcu-activity-note wcu-activity-banner','data-tone':'error',role:'status','data-wincu-save-workflow-status':'failed'},
          h('span',null,t(wfSaveState.error==='NO_RECORDABLE_STEPS'?emptyMsgKey:'turnSaveWorkflowFailed')),
          h('button',{type:'button',className:'wcu-activity-banner-close','aria-label':t('wfRunClose'),onClick:()=>setWfSaveState({phase:'idle',result:null,error:'',promotedName:''})},'×')),
        reportState.phase==='saved'&&reportState.result&&h('div',{className:'wcu-activity-note wcu-activity-banner','data-tone':'ok',role:'status','data-wincu-turn-report-status':'saved'},
          h('span',null,reportState.openPhase==='opened'
            ?fill(t('turnReportOpened'),{fileName:reportState.result.fileName||'turn-report.html'})
            :reportState.openPhase==='failed'
              ?t('turnReportOpenFailed')
              :fill(t('turnReportSaved'),{fileName:reportState.result.fileName||'turn-report.html'})),
          canOpenReport&&h('button',{type:'button','data-wincu-turn-report-open':true,disabled:reportState.openPhase==='opening',onClick:()=>{void openSavedReport();}},t(reportState.openPhase==='opening'?'turnReportOpening':'turnReportOpen')),
          reportState.result.html&&h('button',{type:'button','data-wincu-turn-report-download':true,onClick:()=>downloadTextFile(reportState.result.fileName||'turn-report.html',reportState.result.html,'text/html;charset=utf-8')},t('turnReportDownload')),
          h('button',{type:'button',className:'wcu-activity-banner-close','aria-label':t('wfRunClose'),onClick:()=>setReportState({phase:'idle',result:null,openPhase:'idle'})},'×')),
        reportState.phase==='failed'&&h('div',{className:'wcu-activity-note wcu-activity-banner','data-tone':'error',role:'status','data-wincu-turn-report-status':'failed'},
          h('span',null,t('turnReportFailed')),
          h('button',{type:'button',className:'wcu-activity-banner-close','aria-label':t('wfRunClose'),onClick:()=>setReportState({phase:'idle',result:null,openPhase:'idle'})},'×')),
        draftDialog&&h(TurnDraftReviewDialog,{
          draftId:draftDialog.draftId,
          initialDraft:draftDialog.initialDraft,
          t,
          onClose:()=>setDraftDialog(null),
          onPromoted:savedName=>setWfSaveState({phase:'promoted',result:null,error:'',promotedName:savedName}),
          onDiscarded:()=>setWfSaveState({phase:'discarded',result:null,error:'',promotedName:''})
        }));
    }
    function registerActivity(ctx){
      ctx.slots.inject('tool.call.toolview',function*(){for(const name of allToolNames)for(const prefix of ['mcp__wincu__windows_computer_use_','windows_computer_use_'])yield ctx.slots.register({name:'tool.call.toolview',key:prefix+name,locale:NS},MouseToolRow);});
      ctx.inject(['uiConversation'],owner=>{
        owner.uiConversation.events.register(seriesDefinition);
        owner.uiConversation.events.register(tasksDefinition);
        ctx.slots.inject('conversation.chat.node',()=>ctx.slots.register({name:'conversation.chat.node',key:'wincu-series',locale:NS},SeriesRow));
        ctx.slots.inject('conversation.chat.node',()=>ctx.slots.register({name:'conversation.chat.node',key:'wincu-tasks',locale:NS},TaskCard));
      });
      if(typeof document!=='undefined'&&document.head)ctx.effect(()=>{const style=document.createElement('style');style.dataset.wincuHideRows='';style.textContent=hideRowsCss;document.head.append(style);return ()=>style.remove();});
    }
    // DSH 2.0 picks settings-nav icons by built-in section id and gives plugin sections a gear.
    // Mark this section's nav button so a stylesheet can draw a mouse instead; nothing React
    // renders is replaced. The settings panel is portaled into <body>, so only new top-level
    // layers are watched. A nav without this markup simply keeps the host's gear.
    const navMouse=`url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="#000" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="1.5" width="8" height="13" rx="4"/><path d="M8 1.5V6M4 6.75h8"/></svg>')}")`;
    function watchNavIcon(names){
      if(typeof document==='undefined'||typeof MutationObserver!=='function')return ()=>{};
      const style=document.createElement('style');
      style.textContent=`[data-wincu-nav]>svg:first-child{display:none}[data-wincu-nav]::before{content:'';flex:none;width:16px;height:16px;background:currentColor;-webkit-mask:${navMouse} center/16px no-repeat;mask:${navMouse} center/16px no-repeat}`;
      document.head.append(style);
      // The nav button carries the icon only: an update is offered on the page.
      const mark=root=>{for(const button of root.querySelectorAll('button[class*="navCell"]')){const mine=button.firstElementChild?.localName==='svg'&&names.includes(button.lastElementChild?.textContent);if(mine!==button.hasAttribute('data-wincu-nav'))button.toggleAttribute('data-wincu-nav',mine);}};
      const layers=new Map();
      // Only layers that arrive with a settings nav are observed, so chat updates cost nothing.
      const watch=node=>{if(node.nodeType!==1||layers.has(node)||!node.querySelector('button[class*="navCell"]'))return;const observer=new MutationObserver(()=>mark(node));observer.observe(node,{childList:true,subtree:true,characterData:true});layers.set(node,observer);mark(node);};
      const top=new MutationObserver(records=>{for(const record of records){record.addedNodes.forEach(watch);record.removedNodes.forEach(node=>{layers.get(node)?.disconnect();layers.delete(node);});}});
      top.observe(document.body,{childList:true});
      for(const node of document.body.children)watch(node);
      return ()=>{top.disconnect();for(const observer of layers.values())observer.disconnect();layers.clear();style.remove();for(const button of document.querySelectorAll('[data-wincu-nav]'))button.removeAttribute('data-wincu-nav');};
    }
    function createGlobalCapsStore(){
      const globalCapsListeners=new Set();
      let globalCaps={initialized:false,computerUseEnabled:true,browserEnabled:true,showChatControls:true,desktopEngine:'wincu',chatDefault:'on',chatDefaultSince:0};
      return {
        subscribe:fn=>{globalCapsListeners.add(fn);return ()=>globalCapsListeners.delete(fn);},
        getSnapshot:()=>globalCaps,
        update:value=>{
          if(!value||typeof value!=='object')return;
          const cu=value.computerUseEnabled!==false,br=value.browserEnabled!==false;
          const showChatControls=value.showChatControls!==false;
          const desktopEngine=value.desktopEngine==='official'?'official':'wincu';
          // #116: how a chat without its own choice starts.
          const chatDefault=value.chatDefault==='off'?'off':'on',chatDefaultSince=Number.isSafeInteger(value.chatDefaultSince)?value.chatDefaultSince:0;
          if(globalCaps.initialized&&cu===globalCaps.computerUseEnabled&&br===globalCaps.browserEnabled&&showChatControls===globalCaps.showChatControls&&desktopEngine===globalCaps.desktopEngine&&chatDefault===globalCaps.chatDefault&&chatDefaultSince===globalCaps.chatDefaultSince)return;
          globalCaps={initialized:true,computerUseEnabled:cu,browserEnabled:br,showChatControls,desktopEngine,chatDefault,chatDefaultSince};
          for(const fn of globalCapsListeners)fn();
        }
      };
    }
    const desktopMonitorIcon=()=>h('svg',{className:'wcu-composer-section-icon',viewBox:'0 0 24 24','aria-hidden':true,focusable:false},
      h('rect',{x:3,y:4,width:18,height:13,rx:2}),
      h('path',{d:'M12 17v4m-4 0h8'}));
    const windowAppIcon=()=>h('svg',{className:'wcu-composer-row-icon',viewBox:'0 0 24 24','aria-hidden':true,focusable:false},
      h('rect',{x:3,y:4,width:18,height:16,rx:2}),
      h('path',{d:'M3 9h18M7 6.5h.2M10 6.5h.2'}));
    const globeWebIcon=()=>h('svg',{className:'wcu-composer-row-icon',viewBox:'0 0 24 24','aria-hidden':true,focusable:false},
      h('circle',{cx:12,cy:12,r:9}),
      h('ellipse',{cx:12,cy:12,rx:4,ry:9}),
      h('path',{d:'M3 12h18'}));
    const historyClockIcon=()=>h('svg',{className:'wcu-composer-ctx-icon',viewBox:'0 0 24 24','aria-hidden':true,focusable:false},
      h('path',{d:'M3.5 10a8.5 8.5 0 1 1 1.9 8.1M3 5.5V11h5.5M12 7.5V12l3 2'}));
    const layersInfoIcon=()=>h('svg',{className:'wcu-composer-ctx-icon',viewBox:'0 0 24 24','aria-hidden':true,focusable:false},
      h('path',{d:'m12 3 10 5-10 5L2 8Zm-10 9 10 5 10-5M2 16l10 5 10-5'}));
    const checkMarkIcon=()=>h('svg',{className:'wcu-composer-check-icon',viewBox:'0 0 24 24','aria-hidden':true,focusable:false},
      h('path',{d:'m5 12 4.5 4.5L19 7'}));
    const circleInfoIcon=()=>h('svg',{className:'wcu-composer-ctx-icon',viewBox:'0 0 24 24','aria-hidden':true,focusable:false},
      h('circle',{cx:12,cy:12,r:9}),
      h('path',{d:'M12 11v5M12 8h.01'}));
    const composerCss=`.wcu-composer{position:relative;display:inline-flex;align-items:center;font-family:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei UI','Microsoft YaHei',sans-serif)}
      .wcu-composer-pill{display:inline-flex;align-items:center;height:30px;background:transparent;color:#61666b}
      body[data-ds-dark-theme] .wcu-composer-pill{color:#b7b7bb}
      body[data-ds-dark-theme] .wcu-composer-menu{--wcu-track-off:#626267;--wcu-selected:rgba(255,255,255,.08)}
      [data-wincu-hide-composer-dialog] [data-wincu-dialog-confirm]{font-weight:600}
      .wcu-composer-toggle{display:inline-flex;align-items:center;gap:5px;height:100%;border:0;background:transparent;color:inherit;font:inherit;font-size:13px;line-height:20px;border-radius:6px;cursor:pointer;white-space:nowrap}
      .wcu-composer-toggle{padding:0 7px}
      .wcu-composer-toggle svg.wcu-composer-chevron{width:12px;height:12px;opacity:.72;transition:transform .16s ease}
      .wcu-composer-toggle[aria-expanded=true] .wcu-composer-chevron{transform:rotate(180deg)}
      .wcu-composer-menu-item[data-wincu-composer-action=hide]{color:var(--dsw-alias-label-secondary,#646d7d)}
      .wcu-composer-toggle:hover:enabled{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.09))}.wcu-composer-toggle:focus-visible,.wcu-composer-menu-item:focus-visible,.wcu-composer-switch-btn:focus-visible,.wcu-composer-engine-tab:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#3268ed);outline-offset:-2px}.wcu-composer-toggle:disabled{opacity:.5;cursor:not-allowed}.wcu-composer-toggle svg{width:14px;height:14px;flex:none;fill:none;stroke:currentColor;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round}.wcu-composer-dot{width:7px;height:7px;border-radius:50%;flex:none;background:#e08600;animation:wcu-dot-pulse 1.4s ease-in-out infinite}.wcu-composer-dot[data-state=recording]{background:#d93025}@keyframes wcu-dot-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.82)}}@media (prefers-reduced-motion:reduce){.wcu-composer-dot{animation:none}}.wcu-composer-menu{position:absolute;left:0;bottom:calc(100% + 8px);width:min(296px,calc(100vw - 24px));padding:10px 13px 8px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.28));border-radius:14px;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1,#ffffff));color:var(--dsw-alias-label-primary,CanvasText);box-shadow:0 5px 18px rgba(0,0,0,.13),0 1px 3px rgba(0,0,0,.07);z-index:200;isolation:isolate;box-sizing:border-box}.wcu-composer-menu::after{content:"";position:absolute;bottom:-5px;left:22px;width:9px;height:9px;transform:rotate(45deg);background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1,#ffffff));border-right:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.28));border-bottom:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.28))}.wcu-composer-head{display:flex;align-items:center;justify-content:space-between;gap:8px}.wcu-composer-master-title{display:inline-flex;align-items:center;gap:7px;font-size:14px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary,CanvasText);white-space:nowrap}.wcu-composer-section-icon{width:18px;height:18px;flex:none;fill:none;stroke:currentColor;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round}.wcu-composer-row-icon{width:16px;height:16px;flex:none;fill:none;stroke:currentColor;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round;color:var(--dsw-alias-label-secondary,#646d7d)}.wcu-composer-ctx-icon{width:15px;height:15px;margin-top:2px;flex:none;fill:none;stroke:currentColor;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round;color:var(--dsw-alias-label-secondary,#646d7d)}.wcu-composer-check-icon{width:13px;height:13px;flex:none;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round}.wcu-composer-switch-btn{display:inline-flex;align-items:center;gap:6px;min-height:24px;padding:0;border:0;border-radius:8px;background:transparent;color:inherit;font:500 12px/16px inherit;cursor:pointer;white-space:nowrap}.wcu-composer-switch-btn:disabled{opacity:.48;cursor:not-allowed}.wcu-composer-switch-text{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary,#646d7d);transition:color .15s}.wcu-composer-switch-btn[data-manual-off=true] .wcu-composer-switch-text{color:var(--dsw-alias-label-secondary,#646d7d)}.wcu-composer-switch-btn[data-inactive=true] .wcu-composer-switch-text{color:var(--dsw-alias-state-error-primary,#c93b3b)}.wcu-composer-switch-track{position:relative;display:inline-flex;align-items:center;width:34px;height:18px;padding:2px;border-radius:18px;background:var(--wcu-track-off,#bbbdc1);box-sizing:border-box;transition:background .16s ease}.wcu-composer-switch-btn[aria-checked=true] .wcu-composer-switch-track{background:var(--dsw-alias-state-business-primary,#3268ed)}.wcu-composer-switch-btn[data-inactive=true] .wcu-composer-switch-track,.wcu-composer-switch-btn[data-manual-off=true] .wcu-composer-switch-track{background:var(--wcu-track-off,#bbbdc1)}.wcu-composer-switch-thumb{width:14px;height:14px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.18);transform:translateX(0);transition:transform .16s ease}.wcu-composer-switch-btn[aria-checked=true] .wcu-composer-switch-thumb{transform:translateX(16px)}.wcu-composer-engines{display:grid;grid-template-columns:1fr 1fr;gap:2px;background:rgba(128,128,128,.10);border-radius:9px;padding:2px;margin:8px 0 0}.wcu-composer-engine-tab{display:flex;align-items:center;justify-content:center;gap:4px;height:28px;padding:0 6px;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary,#646d7d);font:500 12.5px/16px inherit;cursor:pointer;white-space:nowrap;transition:background .15s,color .15s,box-shadow .15s}.wcu-composer-engine-tab[aria-checked=true]{background:var(--wcu-selected,#fff);box-shadow:0 1px 2px rgba(0,0,0,.08);color:inherit;font-weight:500}.wcu-composer-engine-tab:hover:enabled:not([aria-checked=true]){color:var(--dsw-alias-label-primary,CanvasText)}.wcu-composer-engine-tab:disabled{opacity:.75;cursor:not-allowed}.wcu-composer-context,.wcu-composer-note{display:flex;align-items:flex-start;gap:7px;font-size:12px;line-height:1.45;color:var(--dsw-alias-label-secondary,#646d7d);padding:7px 1px}.wcu-composer-context{border-bottom:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.2));margin-bottom:0}.wcu-composer-context strong,.wcu-composer-note strong{display:block;margin-bottom:1px;font-weight:600;color:var(--dsw-alias-label-primary,CanvasText)}.wcu-composer-context span{display:block}.wcu-composer-note{padding:8px 2px 3px}.wcu-composer-note p{margin:2px 0 0}.wcu-composer-note[data-unavailable=true] .wcu-composer-ctx-icon,.wcu-composer-note[data-unavailable=true] strong{color:var(--dsw-alias-state-error-primary,#c93b3b)}.wcu-composer-row{display:flex;align-items:center;justify-content:space-between;gap:8px;height:34px}.wcu-composer-row+.wcu-composer-row{border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.2))}.wcu-composer-row-label{display:inline-flex;align-items:center;gap:8px;font:400 13.5px/18px inherit;color:var(--dsw-alias-label-primary,CanvasText);white-space:nowrap}.wcu-composer-row-controls{display:inline-flex;align-items:center;gap:6px}.wcu-composer-off-note{font-size:12.5px;line-height:1.45;color:var(--dsw-alias-label-secondary,#646d7d);margin:8px 0 2px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.2))}.wcu-composer-off-action{margin-top:6px;display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#3268ed) 38%,transparent);border-radius:7px;background:var(--dsw-alias-state-business-tertiary,rgba(50,104,237,.12));color:var(--dsw-alias-state-business-primary,#3268ed);font:500 12px/16px inherit;cursor:pointer}.wcu-composer-off-action:hover:enabled{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3268ed) 18%,transparent)}.wcu-composer-off-action:disabled{opacity:.5;cursor:not-allowed}.wcu-composer-sep{height:1px;margin:4px 0;background:var(--dsw-alias-border-l2,rgba(128,128,128,.2))}.wcu-composer-menu-item[data-wincu-composer-action=hide]{color:var(--dsw-alias-label-secondary,#61666b)}.wcu-composer-menu-item{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:5px 6px;border:0;border-radius:7px;background:transparent;color:inherit;font:12.5px/18px inherit;text-align:left;cursor:pointer}.wcu-composer-menu-item:hover:enabled{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1))}.wcu-composer-menu-item:disabled{opacity:.5;cursor:not-allowed}.wcu-composer-badge{font-size:11px;color:var(--dsw-alias-label-tertiary,#81858c);white-space:nowrap}.wcu-composer-error{position:absolute;left:0;bottom:calc(100% + 6px);max-width:min(320px,calc(100vw - 32px));padding:4px 8px;border-radius:6px;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1,#ffffff));border:1px solid var(--dsw-alias-state-error-primary,#c93b3b);color:var(--dsw-alias-state-error-primary,#c93b3b);font-size:12px;white-space:normal;overflow-wrap:anywhere;z-index:202}.wcu-composer-error[data-menu-open=true]{display:none}.wcu-composer-status{position:absolute;left:0;bottom:calc(100% + 6px);padding:4px 8px;border-radius:6px;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1,#ffffff));border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.34));color:var(--dsw-alias-label-secondary,#61666b);font-size:12px;white-space:nowrap;z-index:201}@container (width <= 460px){.wcu-composer-label{display:none}.wcu-composer-toggle{padding:0 8px}}`;
    // A /wincu row in the conversation (the switch inside the composer menu runs
    // /wincu). The plugin writes its status in DSH's language, and earlier
    // builds wrote English; the row reads either back and shows one short line
    // in the page's language, so a later change of language reaches old rows too.
    const commandCss=`.wcu-command{display:flex;align-items:center;gap:6px;min-width:0;min-height:28px;padding:2px 0;color:var(--dsw-alias-label-secondary,#61666b);font:13px/20px var(--dsw-font-family,-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei',sans-serif)}.wcu-command svg{width:15px;height:15px}.wcu-command-title{flex:none;color:var(--dsw-alias-label-primary,CanvasText);font-weight:500}.wcu-command-sep{flex:none;opacity:.6}.wcu-command-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.wcu-command-text[data-error]{color:var(--dsw-alias-state-error-primary,#c93b3b)}`;
    const WINCU_CMD_BLOCK_RE=/\r?\n?<!--wcu-cmd:v1:([\s\S]*?)-->\s*$/;
    function parseWincuCommandBlock(text){
      const raw=String(text??'');
      const match=WINCU_CMD_BLOCK_RE.exec(raw);
      if(!match)return {visibleText:raw,block:null};
      const visibleText=raw.slice(0,match.index).trim();
      try{
        const parsed=JSON.parse(match[1]);
        if(parsed&&typeof parsed==='object'&&typeof parsed.cmd==='string')return {visibleText,block:parsed};
      }catch{}
      return {visibleText:visibleText||raw,block:null};
    }
    function parseWincuStatus(text){
      const value=String(text??'');
      const state=word=>{
        if(/(?:DSH|DeepSeek)\s*(?:Official|官方)/i.test(word))return 'commandOnOfficial';
        if(/(?:CUWin|WinCU)/i.test(word))return 'commandOnWincu';
        return /^(?:ON|开)$/.test(word)?'commandOn':/disabled globally|设置中已关闭/.test(word)?'commandOffGlobal':'commandOff';
      };
      const match=/(?:Desktop Computer Use|Desktop control): (ON(?: \([^)]+\))?|OFF(?: \(disabled globally\))?), (?:Browser Use|Browser control): (ON|OFF(?: \(disabled globally\))?)/.exec(value)
        ??/桌面操控 (开(?:（[^）]+）)?|关(?:（设置中已关闭）)?) · 浏览器操控 (开|关(?:（设置中已关闭）)?)/.exec(value);
      return match?{desktop:state(match[1]),browser:state(match[2]),paused:/Per-chat switches are off|This chat uses the global settings|follows the settings|对话里单独开关|没打开“对话开关”|本对话按设置执行|本对话沿用全局设置/.test(value)}:null;
    }
    function WincuCommandRow({node,t}){
      const [runningWf,setRunningWf]=React.useState(null);
      const [reviewDraftId,setReviewDraftId]=React.useState(null);
      const [draftNotice,setDraftNotice]=React.useState('');
      const handoffSnap=React.useSyncExternalStore(handoffClientStore.subscribe,handoffClientStore.getSnapshot,handoffClientStore.getSnapshot);
      const outcome=node?.outcome??null;
      const {visibleText,block}=outcome?parseWincuCommandBlock(outcome.text):{visibleText:'',block:null};
      if(block&&block.cmd==='doctor'){
        const initialReport={ok:true,overall:block.overall||'ok',layers:Array.isArray(block.layers)?block.layers:[],fixActions:Array.isArray(block.fixActions)?block.fixActions:[],checkedAt:block.checkedAt,...(block.summaryCounts?{summaryCounts:block.summaryCounts}:{}),...(block.wsl2?{wsl2:block.wsl2}:{}),...(block.hibernation?{hibernation:block.hibernation}:{})};
        return h('div',{className:'wcu-cmd-block','data-wincu-command':'done','data-wincu-cmd-kind':'doctor'},
          h('style',null,commandCss+inlineWidgetCss),
          h('div',{className:'wcu-command'},mouseIcon(),h('span',{className:'wcu-command-title'},t('cmdDoctorTitle')),h('span',{className:'wcu-command-sep','aria-hidden':true},'·'),h('span',{className:'wcu-command-text',style:{whiteSpace:'normal',overflowWrap:'anywhere'},title:visibleText},visibleText.split('\n')[0]||t('doctorTitle'))),
          h(DoctorPanel,{t,initialReport,compact:true,liveExtensionActions:true,onOpenExtensionGuide:()=>t('doctorExtGuideFallback'),onOpenStore:()=>t('doctorOpenStoreFallback')}));
      }
      if(block&&(block.cmd==='pause'||block.cmd==='resume')){
        const activeMatches=block.cmd==='pause'&&handoffSnap.active&&(!block.handoffId||handoffSnap.active.handoffId===block.handoffId);
        return h('div',{className:'wcu-cmd-block','data-wincu-command':'done','data-wincu-cmd-kind':block.cmd},
          h('style',null,commandCss+inlineWidgetCss),
          h('div',{className:'wcu-command'},mouseIcon(),h('span',{className:'wcu-command-title'},t('cmdHandoffTitle')),h('span',{className:'wcu-command-sep','aria-hidden':true},'·'),h('span',{className:'wcu-command-text'},visibleText)),
          activeMatches&&h(HandoffCard,{record:handoffSnap.active,t,source:'chat_card',store:handoffClientStore}));
      }
      if(block&&block.cmd==='workflows'){
        const list=Array.isArray(block.workflows)?block.workflows:[];
        const shown=list.slice(0,8);
        const extra=Math.max(0,(Number(block.count)||list.length)-shown.length);
        return h('div',{className:'wcu-cmd-block','data-wincu-command':'done','data-wincu-cmd-kind':'workflows'},
          h('style',null,commandCss+inlineWidgetCss),
          h('div',{className:'wcu-command'},mouseIcon(),h('span',{className:'wcu-command-title'},t('cmdWorkflowsTitle')),h('span',{className:'wcu-command-sep','aria-hidden':true},'·'),h('span',{className:'wcu-command-text'},visibleText||t('cmdWorkflowsEmpty'))),
          shown.length>0&&h('div',{className:'wcu-cmd-wf-list','data-wincu-cmd-workflows':true},
            ...shown.map(wf=>h('div',{key:wf.name,className:'wcu-cmd-wf-row','data-wincu-cmd-workflow':wf.name},
              h('div',{className:'wcu-cmd-wf-info'},
                h('span',{className:'wcu-cmd-wf-name'},wf.name),
                h('span',{className:'wcu-cmd-wf-meta'},[wf.origin||wf.appLabel,fill(t('workflowSteps'),{steps:wf.stepCount??0})].filter(Boolean).join(' · '))),
              h('button',{type:'button',className:'wcu-small','data-wincu-cmd-workflow-run':wf.name,disabled:Boolean(wf.disabled),onClick:()=>setRunningWf(wf)},t('wfRun'))))),
          extra>0&&h('div',{className:'wcu-cmd-wf-meta'},fill(t('cmdWorkflowsMore'),{count:extra})),
          runningWf&&h(WorkflowRunDialog,{t,workflow:runningWf,onClose:()=>setRunningWf(null)}));
      }
      if(block&&block.cmd==='save-workflow'){
        return h('div',{className:'wcu-cmd-block','data-wincu-command':block.ok===false?'error':'done','data-wincu-cmd-kind':'save-workflow'},
          h('style',null,commandCss+inlineWidgetCss),
          h('div',{className:'wcu-command'},
            mouseIcon(),
            h('span',{className:'wcu-command-title'},t('cmdWorkflowsTitle')),
            h('span',{className:'wcu-command-sep','aria-hidden':true},'·'),
            h('span',{className:'wcu-command-text','data-error':block.ok===false||undefined},draftNotice||visibleText),
            block.ok!==false&&block.draftId&&!draftNotice&&h('button',{type:'button',className:'wcu-small','data-wincu-cmd-open-draft':block.draftId,onClick:()=>{if(!openLearnedDraftsTarget(block.draftId))setReviewDraftId(block.draftId);}},t('turnSaveWorkflowOpen'))),
          reviewDraftId&&h(TurnDraftReviewDialog,{
            draftId:reviewDraftId,
            t,
            onClose:()=>setReviewDraftId(null),
            onPromoted:savedName=>setDraftNotice(fill(t('turnDraftPromoted'),{name:savedName})),
            onDiscarded:()=>setDraftNotice(t('turnDraftDiscarded'))
          }));
      }
      const parsed=outcome?parseWincuStatus(visibleText):null;
      const text=!outcome?t('commandRunning')
        :parsed?fill(t('commandLine'),{desktop:t(parsed.desktop),browser:t(parsed.browser)})+(parsed.paused?' · '+t('commandPaused'):'')
        :String(visibleText||(outcome.kind==='error'?t('composerSyncFailed'):''));
      return h('div',{className:'wcu-command','data-wincu-command':!outcome?'running':outcome.kind==='error'?'error':'done',title:visibleText&&!parsed?undefined:visibleText},
        h('style',null,commandCss),mouseIcon(),h('span',{className:'wcu-command-title'},t('commandTitle')),h('span',{className:'wcu-command-sep','aria-hidden':true},'·'),
        h('span',{className:'wcu-command-text','data-error':outcome?.kind==='error'||undefined},text));
    }
    function ComposerDialogShell({title,closeLabel='Close',onClose,dataAttr,children,confirmLabel,onConfirm}){
      const ref=React.useRef(null),closeRef=React.useRef(onClose),prevFocusRef=React.useRef(null);closeRef.current=onClose;
      React.useEffect(()=>{
        if(typeof document!=='undefined')prevFocusRef.current=document.activeElement||null;
        const node=ref.current;if(!node)return;
        const onClosed=()=>{
          const prev=prevFocusRef.current;prevFocusRef.current=null;
          if(prev&&typeof prev.focus==='function'){try{prev.focus({preventScroll:true});}catch{}}
          closeRef.current?.();
        };
        node.addEventListener('close',onClosed);
        try{if(!node.open&&typeof node.showModal==='function')node.showModal();else node.setAttribute('open','');}catch{node.setAttribute('open','');}
        return ()=>node.removeEventListener('close',onClosed);
      },[]);
      const dismiss=()=>{const node=ref.current;if(node&&typeof node.close==='function'&&node.open)node.close();else closeRef.current?.();};
      const titleId=String(dataAttr||'wcu-composer-dialog')+'-title';
      return h('dialog',{ref,className:'wcu-dialog wcu-wf-dialog','aria-labelledby':titleId,[dataAttr]:true,
        onKeyDown:e=>{if(e.key==='Tab')e.stopPropagation();if(e.key==='Escape'){e.preventDefault();e.stopPropagation();dismiss();}},
        onClick:e=>{if(e.target===ref.current)dismiss();}},
        h('style',null,inlineWidgetCss),
        h('p',{id:titleId,className:'wcu-dialog-title'},title),
        children,
        h('div',{className:'wcu-dialog-actions'},
          actionButton({'aria-label':closeLabel,title:closeLabel,'data-wincu-dialog-close':true,onClick:dismiss},onConfirm?closeLabel:'×'),
          onConfirm&&actionButton({primary:true,'data-wincu-dialog-confirm':true,onClick:onConfirm},confirmLabel)));
    }
    function SidebarMonitorPane({t,store=handoffClientStore}){
      const snap=React.useSyncExternalStore(store.subscribe,store.getSnapshot,store.getSnapshot);
      const [workflows,setWorkflows]=React.useState([]);
      const [runningWf,setRunningWf]=React.useState(null);
      const loadWorkflows=React.useCallback(async()=>{
        if(typeof fetch!=='function')return;
        const res=await requestJson(WORKFLOWS_ROUTE+'?op=list',{headers:{'x-wcu-request':'1'},timeoutMs:10000}).catch(()=>null);
        if(res?.ok&&res.data?.ok&&Array.isArray(res.data.workflows))setWorkflows(res.data.workflows.slice(0,8));
      },[]);
      React.useEffect(()=>{void loadWorkflows();},[loadWorkflows]);
      return h('div',{className:'wcu-sidebar-pane','data-wincu-sidebar-pane':true},
        h('style',null,inlineWidgetCss+handoffCss),
        h('div',{className:'wcu-sidebar-head'},
          h('strong',null,t('sidebarTabTitle')),
          h('button',{type:'button',className:'wcu-small','data-wincu-sidebar-refresh':true,onClick:()=>{void store.refresh();void loadWorkflows();}},t('sidebarRefresh'))),
        snap.active||snap.manualResume
          ?h(HandoffCard,{record:snap.active,manualResume:snap.manualResume,t,source:'sidebar',store})
          :h('div',{className:'wcu-sidebar-section','data-wincu-sidebar-idle':true},
            h('span',null,t('sidebarIdle')),
            h('div',null,h('button',{type:'button',className:'wcu-small','data-wincu-sidebar-pause':true,disabled:snap.busy,onClick:()=>{void store.submitAction({op:'pause',source:'sidebar',reason:'user_sidebar_pause'});}},t('sidebarPauseNow')))),
        h('div',{className:'wcu-sidebar-section'},
          h('span',{className:'wcu-sidebar-section-title'},t('sidebarDoctorHeading')),
          h(DoctorPanel,{t,compact:true,liveExtensionActions:true,onOpenExtensionGuide:()=>t('doctorExtGuideFallback'),onOpenStore:()=>t('doctorOpenStoreFallback')})),
        h('div',{className:'wcu-sidebar-section','data-wincu-sidebar-workflows':true},
          h('span',{className:'wcu-sidebar-section-title'},t('sidebarWorkflowsHeading')),
          workflows.length===0&&h('span',{className:'wcu-cmd-wf-meta'},t('cmdWorkflowsEmpty')),
          ...workflows.map(wf=>h('div',{key:wf.name,className:'wcu-sidebar-wf-row','data-wincu-sidebar-wf':wf.name},
            h('span',null,wf.name),
            h('button',{type:'button',className:'wcu-small',disabled:Boolean(wf.disabled),onClick:()=>setRunningWf(wf)},t('wfRun'))))),
        runningWf&&h(WorkflowRunDialog,{t,workflow:runningWf,onClose:()=>setRunningWf(null)}));
    }
    function readOptionalService(ctx,name){
      if(!ctx||(typeof ctx!=='object'&&typeof ctx!=='function'))return undefined;
      let hasReflectGet=false;
      try{
        if(typeof ctx.get==='function'){
          const svc=ctx.get(name);
          if(svc!==undefined)return svc;
          hasReflectGet=Boolean(ctx.reflect&&typeof ctx.reflect.get==='function');
        }
      }catch{}
      if(hasReflectGet)return undefined;
      try{
        return ctx[name];
      }catch{
        return undefined;
      }
    }
    function tryMountBetterSidebar(ctx,{t,handoffStore}){
      const sidebar=readOptionalService(ctx,'betterSidebar');
      if(typeof sidebar?.registerTab!=='function')return ()=>{};
      try{
        const disposer=sidebar.registerTab({
          id:'wincu-monitor',
          title:t('sidebarTabTitle'),
          icon:'mouse',
          render:()=>h(SidebarMonitorPane,{t,store:handoffStore})
        });
        return ()=>{
          try{
            if(typeof disposer==='function')disposer();
            else if(typeof disposer?.dispose==='function')disposer.dispose();
            else if(typeof sidebar?.unregisterTab==='function')sidebar.unregisterTab('wincu-monitor');
          }catch{}
        };
      }catch{
        return ()=>{};
      }
    }
    function apply(ctx) {
      hostComposerBridge=(()=>{
        const composer=readOptionalService(ctx,'composer');
        const chat=readOptionalService(ctx,'chat');
        const conversation=readOptionalService(ctx,'conversation');
        const candidate=composer?.sendPrompt||composer?.send||chat?.sendPrompt||chat?.sendMessage||conversation?.sendPrompt||conversation?.sendMessage;
        if(typeof candidate!=='function')return null;
        const owner=composer?.sendPrompt||composer?.send?composer:chat?.sendPrompt||chat?.sendMessage?chat:conversation;
        return (text,meta)=>candidate.call(owner,text,meta);
      })();
      hostComposerFillBridge=(()=>{
        const composer=readOptionalService(ctx,'composer');
        const chat=readOptionalService(ctx,'chat');
        const conversation=readOptionalService(ctx,'conversation');
        const candidate=composer?.insertText||composer?.setText||chat?.insertPrompt||chat?.setDraft||conversation?.insertText||conversation?.setText;
        if(typeof candidate!=='function')return null;
        const owner=composer?.insertText||composer?.setText?composer:chat?.insertPrompt||chat?.setDraft?chat:conversation;
        return (text,meta)=>candidate.call(owner,text,meta);
      })();
      const globalCapsStore=createGlobalCapsStore();
      ctx.effect(()=>ctx.locale.register(NS,dictionaries));
      ctx.effect(()=>watchNavIcon([dictionaries.zh.nav,dictionaries.en.nav]));
      // One update check per DSH start, a few seconds in, so it never competes
      // with the start itself; with Auto-update on, the install of
      // what it found. A second apply in the same page does not repeat it.
      ctx.effect(()=>{
        const delay=Number.isFinite(globalThis.__wcuUpdateDelayMs)?globalThis.__wcuUpdateDelayMs:8000;
        // Tests set the delay; they also get a way back to a fresh, unchecked
        // state, and can run the start's steps again.
        if(Number.isFinite(globalThis.__wcuUpdateDelayMs))globalThis.__wcuUpdateTest={check:(fresh=true)=>checkUpdate({fresh}),startup:()=>startupUpdate(),state:()=>updateStore.state,reset:({keepReceipt=false}={})=>{if(!keepReceipt)updateReceipt(null);checkSequence++;updateChecking=undefined;npmUpdateProbeInFlight=null;const keepGuide=updateStore.state.autoUpdateGuide==='saving';updateStore.set({phase:'idle',checking:false,bulletin:null,local:null,advisory:null,manual:false,installAtStartup:false,waiting:null,checkedAt:undefined,failure:null,percent:null,installed:undefined,latest:undefined,source:undefined,runtime:null,restartVia:undefined,restarting:false,restartFailed:false,dialog:false,restartRequired:false,refreshRequired:false,stage:null,bytes:null,stoppable:false,stopping:false,stopLate:false,stopUnsupported:false,notice:null,...(keepGuide?{}:{autoUpdateGuide:'idle',autoUpdateError:null})});}};
        if(updateStarted||delay<0||typeof setTimeout!=='function'||typeof fetch!=='function')return ()=>{};
        updateStarted=true;
        const timer=setTimeout(()=>{void startupUpdate().catch(()=>{});},delay);
        return ()=>clearTimeout(timer);
      });
      registerActivity(ctx);
      const t=ctx.locale.bind?ctx.locale.bind(NS):key=>key;
      let remoteCommands;
      ctx.inject(['remote','remote.commands'],owner=>{remoteCommands=owner.remote?.commands;return ()=>{remoteCommands=undefined;};});
      function resolveComposerRunPrompt(p,inp){
        const directFn=p?.onSendPrompt||p?.sendPrompt||p?.sendMessage||p?.composer?.sendPrompt||p?.composer?.send||inp?.sendPrompt||inp?.send||inp?.submit;
        if(typeof directFn==='function')return (promptText,meta)=>directFn(promptText,meta);
        return typeof hostComposerBridge==='function'?(promptText,meta)=>hostComposerBridge(promptText,meta):undefined;
      }
      function resolveComposerFillPrompt(p,inp){
        const pairs=[
          [undefined,p?.onFillPrompt],
          [undefined,p?.fillPrompt],
          [undefined,p?.insertPrompt],
          [p?.composer,p?.composer?.insertText],
          [p?.composer,p?.composer?.setText],
          [inp,inp?.insertText],
          [inp,inp?.setText],
          [inp,inp?.setValue]
        ];
        for(const [owner,fn] of pairs){
          if(typeof fn==='function')return (promptText,meta)=>fn.call(owner,promptText,meta);
        }
        return undefined;
      }
      function VerificationStop({record,t}){
        const button=React.useRef(null);
        const priorFocus=React.useRef(null);
        React.useLayoutEffect(()=>()=>{
          const prior=priorFocus.current;
          if(button.current===document.activeElement&&prior?.isConnected)prior.focus?.({preventScroll:true});
        },[]);
        const [visible,show]=React.useState(false);
        const [error,report]=React.useState('');
        const [busy,setBusy]=React.useState(false);
        const sending=React.useRef(false);
        React.useEffect(()=>{
          // Ordinary readbacks finish quickly. Avoid flashing an extra control.
          const timer=setTimeout(()=>show(true),1500);
          return ()=>clearTimeout(timer);
        },[]);
        if(!visible)return null;
        const {handoffId,sessionId,revision,turn}=record;
        const stop=async()=>{
          if(sending.current)return;
          sending.current=true;setBusy(true);report('');
          try{
            const {ok,data}=await requestJson(HANDOFF_ROUTE,{method:'POST',headers:{'x-wcu-request':'1'},timeoutMs:12000,
              body:{op:'stop_verify',source:'chat_card',handoffId,sessionId,revision,turn}});
            if(!ok||!data?.applied)report(data?.error==='STALE_REVISION'?'handoffVerifyChanged':'handoffActionFailed');
            // A response can arrive after a new handoff. Never clear it locally.
            await handoffClientStore.refresh({force:true});
          }catch{report('handoffActionFailed');}
          finally{sending.current=false;setBusy(false);}
        };
        return h('span',{className:'wcu-verify-stop'},
          h('style',null,handoffCss),
          h('span',{role:'status'},t(error||'handoffVerifyStatus')),
          h('button',{type:'button',ref:button,className:'wcu-handoff-inline-btn','aria-disabled':busy,
            onFocus:e=>{priorFocus.current=e.relatedTarget;},'aria-busy':busy,
            title:t('handoffVerifyStopHint'),'aria-label':t('handoffVerifyStopHint'),onClick:stop},t('handoffVerifyStop')));
      }
      function ChatControls(props){
        React.useEffect(()=>{
          bumpComposerInboxHostMounts(1);
          return ()=>bumpComposerInboxHostMounts(-1);
        },[]);
        const globalSnap=React.useSyncExternalStore(globalCapsStore.subscribe,globalCapsStore.getSnapshot,globalCapsStore.getSnapshot);
        const handoffSnap=React.useSyncExternalStore(handoffClientStore.subscribe,handoffClientStore.getSnapshot,handoffClientStore.getSnapshot);
        const inboxSnap=React.useSyncExternalStore(contextInboxStore.subscribe,contextInboxStore.getSnapshot,contextInboxStore.getSnapshot);
        const proj=typeof props.useProjection==='function'?props.useProjection('wincu'):undefined;
        const pendingContextItems=resolvePendingContextInboxItems(
          [props.contextInbox,props.sharedContext,extractContextInboxRaw(proj),handoffSnap?.contextInbox,inboxSnap.items],
          inboxSnap.dismissedIds
        );
        const composerHidden=useComposerHidden();
        const controls=globalSnap.showChatControls&&!composerHidden
          ?h(ComposerToggle,{...props,globalSnap,pendingContextItems})
          :pendingContextItems.length?h(ComposerInboxOnly,{...props,pendingContextItems}):null;
        const record=handoffSnap.state==='resuming_verify'?handoffSnap.current:null;
        const verifying=record?.handoffId&&Number.isSafeInteger(record.turn)&&record.sessionId&&record.sessionId===props.sessionId;
        if(!verifying)return controls;
        return h(React.Fragment,null,controls,h(VerificationStop,{
          key:record.handoffId+':'+record.revision,record,t:props.t||t}));
      }
      function ComposerInboxOnly(props){
        const tr=typeof props.t==='function'?props.t:t;
        const inputSnap=typeof props.useInput==='function'?props.useInput(s=>s):props.input;
        return h('div',{className:'wcu-composer','data-wincu-composer-inbox-only':true},
          h('style',null,composerCss),
          h(ContextInboxBanner,{t:tr,items:props.pendingContextItems,onFillPrompt:resolveComposerFillPrompt(props,inputSnap),onDismissContext:props.onDismissContext}));
      }
      function ComposerToggle(props){
        const tr=typeof props.t==='function'?props.t:t;
        const sessionId=props.sessionId??'';
        const proj=typeof props.useProjection==='function'?props.useProjection('wincu'):undefined;
        const sessionSnap=typeof props.useSession==='function'?props.useSession(s=>s):props.session;
        const inputSnap=typeof props.useInput==='function'?props.useInput(s=>s):props.input;
        const globalSnap=props.globalSnap;
        const handoffSnap=React.useSyncExternalStore(handoffClientStore.subscribe,handoffClientStore.getSnapshot,handoffClientStore.getSnapshot);
        const inboxSnap=React.useSyncExternalStore(contextInboxStore.subscribe,contextInboxStore.getSnapshot,contextInboxStore.getSnapshot);
        const [fetched,setFetched]=React.useState(null);
        const [busy,setBusy]=React.useState(false);
        const [menuOpen,setMenuOpen]=React.useState(false);
        const [errorText,setErrorText]=React.useState('');
        const [quickPanel,setQuickPanel]=React.useState(null);
        const [quickWorkflows,setQuickWorkflows]=React.useState([]);
        const [quickWorkflowsLoading,setQuickWorkflowsLoading]=React.useState(false);
        const [quickWorkflowsError,setQuickWorkflowsError]=React.useState(false);
        const [runningWf,setRunningWf]=React.useState(null);
        const rootRef=React.useRef(null);
        const triggerRef=React.useRef(null);
        const menuRef=React.useRef(null);
        const busyRef=React.useRef(false);
        const activeSessionRef=React.useRef(sessionId);
        const requestIdRef=React.useRef(0);
        // Reset before the new chat can be clicked. A passive effect can clear its first in-flight request.
        React.useLayoutEffect(()=>{
          activeSessionRef.current=sessionId;
          requestIdRef.current+=1;
          busyRef.current=false;
          setFetched(null);
          setBusy(false);
          setMenuOpen(false);
          setQuickPanel(null);
          setErrorText('');
          return ()=>{requestIdRef.current+=1;};
        },[sessionId]);
        // The switch is shown only while per-chat choices apply, so it reads the
        // recorded choice (true, false, or null for "follow the settings") when
        // the plugin reports it, even before the plugin has read the newest settings.
        const recorded=(source,key)=>source&&(source['override'+key]===null||typeof source['override'+key]==='boolean')?{value:source['override'+key]}:source&&typeof source[key[0].toLowerCase()+key.slice(1)]==='boolean'?{value:source[key[0].toLowerCase()+key.slice(1)]}:undefined;
        const recordedEngine=source=>{
          if(!source)return undefined;
          if(source.overrideDesktopEngine===null||source.overrideDesktopEngine==='wincu'||source.overrideDesktopEngine==='official')return {value:source.overrideDesktopEngine};
          if(source.desktopEngine==='wincu'||source.desktopEngine==='official')return {value:source.desktopEngine};
          return undefined;
        };
        // Only the plugin knows what a chat without its own recorded choice gets
        // (remembered last top-level choice, an older chat's preserved state,
        // a subagent following its parent, or Always off #116), so ask the
        // plugin whenever this chat has no recorded override in projection yet.
        const needDefault=globalSnap.chatDefault==='off';
        const projRecordedCU=recorded(proj,'ComputerUse');
        const projRecordedBR=recorded(proj,'Browser');
        const projRecordedEngine=recordedEngine(proj);
        const projHasRecordedMaster=proj!==undefined&&typeof proj.overrideControlEnabled==='boolean';
        const projControlToggled=projHasRecordedMaster||(
          proj!==undefined&&proj.overrideControlEnabled===undefined&&typeof proj.enabled==='boolean'
            &&projRecordedCU?.value===null&&projRecordedBR?.value===null&&projRecordedEngine?.value===null&&proj.enabled!==!needDefault
        );
        const projHasOwnChoice=proj!==undefined&&(
          (projRecordedCU!==undefined&&projRecordedCU.value!==null)
          ||(projRecordedBR!==undefined&&projRecordedBR.value!==null)
          ||(projRecordedEngine!==undefined&&projRecordedEngine.value!==null)
          ||projControlToggled
        );
        const projHasUnresolvedLane=proj!==undefined&&(
          projRecordedCU?.value===null
          ||projRecordedBR?.value===null
          ||projRecordedEngine?.value===null
        );
        const needSessionDefault=!projHasOwnChoice||projHasUnresolvedLane||needDefault;
        // A default-state read already includes metadata. Opening the menu or receiving
        // the POST result must not start another read that can undo a successful edit.
        const needMetaProbe=menuOpen&&!needSessionDefault
          &&(typeof proj?.officialCuaAvailable!=='boolean'||typeof proj?.priorCuwinUsage!=='boolean')
          &&(typeof fetched?.officialCuaAvailable!=='boolean'||typeof fetched?.priorCuwinUsage!=='boolean');
        React.useEffect(()=>{
          if((proj!==undefined&&!needSessionDefault&&!needMetaProbe)||!sessionId||typeof fetch!=='function'){
            if(proj!==undefined&&!needSessionDefault&&!needMetaProbe)return;
            setFetched(null);return;
          }
          let cancelled=false;
          const readRevision=requestIdRef.current;
          fetch('/dsh-computer-use-win/api/session-tools?sessionId='+encodeURIComponent(sessionId),{headers:{'x-wcu-request':'1'}})
            .then(res=>res.ok?res.json():null)
            .then(data=>{
              if(cancelled||activeSessionRef.current!==sessionId||typeof data?.computerUse!=='boolean')return;
              const fetchedInbox=extractContextInboxRaw(data);
              setFetched(current=>current?.sessionId===sessionId&&requestIdRef.current!==readRevision
                ?current:{sessionId,computerUse:data.computerUse,browser:data.browser,globalComputerUse:data.globalComputerUse,globalBrowser:data.globalBrowser,overrideComputerUse:data.overrideComputerUse,overrideBrowser:data.overrideBrowser,overrideControlEnabled:data.overrideControlEnabled,defaultComputerUse:data.defaultComputerUse,defaultBrowser:data.defaultBrowser,defaultControlEnabled:data.defaultControlEnabled,enabled:data.enabled,savedWincuDesktop:data.savedWincuDesktop,savedWincuBrowser:data.savedWincuBrowser,priorCuwinUsage:data.priorCuwinUsage,desktopEngine:data.desktopEngine,effectiveDesktopEngine:data.effectiveDesktopEngine,overrideDesktopEngine:data.overrideDesktopEngine,defaultDesktopEngine:data.defaultDesktopEngine,officialCuaAvailable:data.officialCuaAvailable,wincuDesktop:data.wincuDesktop,officialDesktop:data.officialDesktop,...(fetchedInbox!==undefined?{contextInbox:fetchedInbox}:{})});
            })
            .catch(()=>{});
          return ()=>{cancelled=true;};
        },[sessionId,proj===undefined,needSessionDefault,needMetaProbe,globalSnap.chatDefault,globalSnap.chatDefaultSince,globalSnap.desktopEngine]);
        React.useEffect(()=>{
          if(!menuOpen||typeof document==='undefined')return;
          const focusFirst=setTimeout(()=>{
            const first=menuRef.current?.querySelector('button:not(:disabled)');
            if(first)try{first.focus({preventScroll:true});}catch{}
          },0);
          const onPointer=e=>{if(rootRef.current&&!rootRef.current.contains(e.target))setMenuOpen(false);};
          const onKey=e=>{
            if(e.key==='Escape'){
              e.preventDefault();
              e.stopPropagation();
              setMenuOpen(false);
              try{triggerRef.current?.focus({preventScroll:true});}catch{}
              return;
            }
            if(e.key==='Tab'){
              setMenuOpen(false);
              return;
            }
            if(menuRef.current&&['ArrowDown','ArrowUp','Home','End'].includes(e.key)){
              const items=[...menuRef.current.querySelectorAll('button:not(:disabled)')];
              if(!items.length)return;
              e.preventDefault();
              e.stopPropagation();
              const idx=items.indexOf(document.activeElement);
              let next=0;
              if(e.key==='ArrowDown')next=idx<0?0:(idx+1)%items.length;
              else if(e.key==='ArrowUp')next=idx<=0?items.length-1:idx-1;
              else if(e.key==='Home')next=0;
              else if(e.key==='End')next=items.length-1;
              try{items[next]?.focus({preventScroll:true});}catch{}
            }
          };
          document.addEventListener('pointerdown',onPointer,true);
          document.addEventListener('keydown',onKey,true);
          return ()=>{clearTimeout(focusFirst);document.removeEventListener('pointerdown',onPointer,true);document.removeEventListener('keydown',onKey,true);};
        },[menuOpen]);
        const sameFetched=fetched&&fetched.sessionId===sessionId?fetched:null;
        const sameFetchedHasOwnChoice=sameFetched!==null&&(
          (recorded(sameFetched,'ComputerUse')!==undefined&&recorded(sameFetched,'ComputerUse').value!==null)
          ||(recorded(sameFetched,'Browser')!==undefined&&recorded(sameFetched,'Browser').value!==null)
          ||(recordedEngine(sameFetched)!==undefined&&recordedEngine(sameFetched).value!==null)
          ||typeof sameFetched.overrideControlEnabled==='boolean'
        );
        const globalCU=globalSnap.initialized?globalSnap.computerUseEnabled:(typeof proj?.globalComputerUse==='boolean'?proj.globalComputerUse:(typeof sameFetched?.globalComputerUse==='boolean'?sameFetched.globalComputerUse:globalSnap.computerUseEnabled));
        const globalBR=globalSnap.initialized?globalSnap.browserEnabled:(typeof proj?.globalBrowser==='boolean'?proj.globalBrowser:(typeof sameFetched?.globalBrowser==='boolean'?sameFetched.globalBrowser:globalSnap.browserEnabled));
        const officialCuaAvailable=typeof proj?.officialCuaAvailable==='boolean'?proj.officialCuaAvailable:(typeof sameFetched?.officialCuaAvailable==='boolean'?sameFetched.officialCuaAvailable:false);
        const priorCuwinUsage=proj?.priorCuwinUsage===true||sameFetched?.priorCuwinUsage===true;
        const cuwinAvailable=globalCU||globalBR;
        const desktopAvailable=globalCU||officialCuaAvailable;
        const globallyDisabled=!desktopAvailable&&!globalBR;
        // No choice recorded in this chat: what the plugin said it gets (including
        // remembered last choice), or until it answers, the settings default.
        const fallbackCU=typeof sameFetched?.defaultComputerUse==='boolean'?sameFetched.defaultComputerUse:!needDefault;
        const fallbackBR=typeof sameFetched?.defaultBrowser==='boolean'?sameFetched.defaultBrowser:!needDefault;
        const fallbackEngine=(sameFetched?.defaultDesktopEngine==='official'||sameFetched?.defaultDesktopEngine==='wincu')
          ?sameFetched.defaultDesktopEngine
          :(globalSnap.desktopEngine==='official'?'official':'wincu');
        const fallbackControlEnabled=typeof sameFetched?.defaultControlEnabled==='boolean'
          ?sameFetched.defaultControlEnabled
          :(sameFetched&&!sameFetchedHasOwnChoice&&typeof sameFetched.enabled==='boolean'?sameFetched.enabled:null);
        const rawCU=(projRecordedCU??recorded(sameFetched,'ComputerUse'))?.value??null;
        const rawBR=(projRecordedBR??recorded(sameFetched,'Browser'))?.value??null;
        const rawEngine=(projRecordedEngine??recordedEngine(sameFetched))?.value??null;
        const selectedEngine=rawEngine??fallbackEngine;
        const useFetchedForDefault=!projHasOwnChoice&&sameFetched!==null;
        const savedWincuDesktop=useFetchedForDefault
          ?(typeof sameFetched.savedWincuDesktop==='boolean'?sameFetched.savedWincuDesktop:(rawCU??fallbackCU))
          :(typeof proj?.savedWincuDesktop==='boolean'?(rawCU===null&&sameFetched!==null?fallbackCU:proj.savedWincuDesktop):(proj===undefined&&typeof sameFetched?.savedWincuDesktop==='boolean'?sameFetched.savedWincuDesktop:(rawCU??fallbackCU)));
        const savedWincuBrowser=useFetchedForDefault
          ?(typeof sameFetched.savedWincuBrowser==='boolean'?sameFetched.savedWincuBrowser:(rawBR??fallbackBR))
          :(typeof proj?.savedWincuBrowser==='boolean'?(rawBR===null&&sameFetched!==null?fallbackBR:proj.savedWincuBrowser):(proj===undefined&&typeof sameFetched?.savedWincuBrowser==='boolean'?sameFetched.savedWincuBrowser:(rawBR??fallbackBR)));
        const rawEnabled=useFetchedForDefault
          ?(typeof sameFetched.enabled==='boolean'?sameFetched.enabled:fallbackControlEnabled)
          :(projHasRecordedMaster
            ?proj.overrideControlEnabled
            :(projHasOwnChoice&&projHasUnresolvedLane&&sameFetched!==null
              ?null
              :(typeof proj?.enabled==='boolean'?proj.enabled:(proj===undefined&&typeof sameFetched?.enabled==='boolean'?sameFetched.enabled:null))));
        // When both global CUWin toggles are off and official is unavailable, global disable wins immediately.
        const enabled=!globallyDisabled&&(rawEnabled!==null
          ?rawEnabled
          :(selectedEngine==='official'?Boolean(rawCU??fallbackCU):Boolean((globalCU&&savedWincuDesktop)||(globalBR&&savedWincuBrowser))));
        // Strict upper-level mutual exclusion (Plan 2):
        // - Official mode exposes only DSH Official (never falls back silently to CUWin when unavailable).
        // - CUWin mode exposes CUWin desktop/browser sub-switches independently.
        // - `masterOn` (`enabled`) controls panel expansion so blocked saved preferences remain inspectable
        //   and recoverable without silently escalating to another lane or engine; `anyOn` reflects real effect.
        const officialDesktop=enabled&&selectedEngine==='official'&&officialCuaAvailable;
        const wincuDesktop=enabled&&selectedEngine==='wincu'&&globalCU&&savedWincuDesktop;
        const browser=enabled&&selectedEngine==='wincu'&&globalBR&&savedWincuBrowser;
        const computerUse=wincuDesktop||officialDesktop;
        const wincuActive=wincuDesktop||browser;
        const masterOn=enabled;
        const anyOn=officialDesktop||wincuActive;
        const hasSavedCuwinPref=savedWincuDesktop||savedWincuBrowser;
        const hasEffectiveCuwinPref=(savedWincuDesktop&&globalCU)||(savedWincuBrowser&&globalBR);
        const cuwinOffOnlyOfficial=!cuwinAvailable&&officialCuaAvailable&&selectedEngine==='wincu';
        const manualBothOff=masterOn&&selectedEngine==='wincu'&&!hasSavedCuwinPref;
        const masterInactive=masterOn&&!anyOn&&!manualBothOff;
        const locked=!sessionId||Boolean(props.locked)||Boolean(sessionSnap?.locked)||Boolean(inputSnap?.locked)||Boolean(sessionSnap?.removed)||(sessionSnap?.openState!==undefined&&sessionSnap.openState!=='open')||(sessionSnap?.subagent?.address?.mode==='continuable'&&!sessionSnap?.subagent?.parentAvailable);
        const disabled=locked||globallyDisabled||busy;
        React.useEffect(()=>{if(locked||globallyDisabled)setMenuOpen(false);},[locked,globallyDisabled]);
        const executeToggle=async nextState=>{
          if(disabled||busyRef.current)return;
          const targetSessionId=sessionId;
          const requestId=++requestIdRef.current;
          const isCurrent=()=>activeSessionRef.current===targetSessionId&&requestIdRef.current===requestId;
          busyRef.current=true;
          setBusy(true);setErrorText('');
          try{
            let handled=false;
            if(typeof remoteCommands?.execute==='function'){
              try{
                const res=await remoteCommands.execute(targetSessionId,'/wincu '+JSON.stringify(nextState),[]);
                if(res?.ok&&res?.value!==undefined&&res?.value?.result?.kind!=='error'&&res?.value?.kind!=='error')handled=true;
              }catch{}
            }
            if(!handled){
              if(typeof fetch!=='function')throw Error('unavailable');
              const {ok,status,data}=await requestJson('/dsh-computer-use-win/api/session-tools',{
                method:'POST',
                headers:{'x-wcu-request':'1'},
                body:{sessionId:targetSessionId,...nextState}
              });
              if(!ok||typeof data?.computerUse!=='boolean'||typeof data.browser!=='boolean'){
                const reason=status===401||status===403?'composerAccessDenied':status===404||status===405||ok?'composerUnavailable':'composerSyncFailed';
                if(isCurrent())setErrorText(tr(reason));
                return;
              }
              if(isCurrent()){
                setFetched({sessionId:targetSessionId,computerUse:data.computerUse,browser:data.browser,globalComputerUse:data.globalComputerUse,globalBrowser:data.globalBrowser,overrideComputerUse:data.overrideComputerUse,overrideBrowser:data.overrideBrowser,overrideControlEnabled:data.overrideControlEnabled,defaultComputerUse:data.defaultComputerUse,defaultBrowser:data.defaultBrowser,defaultControlEnabled:data.defaultControlEnabled,enabled:data.enabled,savedWincuDesktop:data.savedWincuDesktop,savedWincuBrowser:data.savedWincuBrowser,priorCuwinUsage:typeof data.priorCuwinUsage==='boolean'?data.priorCuwinUsage:priorCuwinUsage,desktopEngine:data.desktopEngine,effectiveDesktopEngine:data.effectiveDesktopEngine,overrideDesktopEngine:data.overrideDesktopEngine,defaultDesktopEngine:data.defaultDesktopEngine,officialCuaAvailable:typeof data.officialCuaAvailable==='boolean'?data.officialCuaAvailable:officialCuaAvailable,wincuDesktop:data.wincuDesktop,officialDesktop:data.officialDesktop});
              }
            }else if((proj===undefined||needSessionDefault||needDefault)&&isCurrent()){
              const nextEngineVal=nextState.desktopEngine??rawEngine??fallbackEngine;
              const nextSavedCU=nextState.computerUse??savedWincuDesktop;
              const nextSavedBR=nextState.browser??savedWincuBrowser;
              const nextEnabled=typeof nextState.controlEnabled==='boolean'
                ?nextState.controlEnabled
                :(nextEngineVal==='official'?true:Boolean((globalCU&&nextSavedCU)||(globalBR&&nextSavedBR)));
              const nextOfficialDesk=nextEnabled&&nextEngineVal==='official'&&officialCuaAvailable;
              const nextWincuDesk=nextEnabled&&nextEngineVal==='wincu'&&globalCU&&nextSavedCU;
              const nextBrowser=nextEnabled&&nextEngineVal==='wincu'&&globalBR&&nextSavedBR;
              const nextEff=nextOfficialDesk?'official':(nextWincuDesk?'wincu':'none');
              setFetched({sessionId:targetSessionId,computerUse:nextOfficialDesk||nextWincuDesk,browser:nextBrowser,globalComputerUse:globalCU,globalBrowser:globalBR,overrideComputerUse:nextState.computerUse??rawCU,overrideBrowser:nextState.browser??rawBR,overrideControlEnabled:typeof nextState.controlEnabled==='boolean'?nextState.controlEnabled:(sameFetched?.overrideControlEnabled??null),defaultComputerUse:fallbackCU,defaultBrowser:fallbackBR,defaultControlEnabled:fallbackControlEnabled,enabled:nextEnabled,savedWincuDesktop:nextSavedCU,savedWincuBrowser:nextSavedBR,priorCuwinUsage,desktopEngine:nextEngineVal,effectiveDesktopEngine:nextEff,overrideDesktopEngine:nextState.desktopEngine??rawEngine,defaultDesktopEngine:fallbackEngine,officialCuaAvailable,wincuDesktop:nextWincuDesk,officialDesktop:nextOfficialDesk});
            }
          }catch{
            if(isCurrent())setErrorText(tr('composerSyncFailed'));
          }finally{
            if(isCurrent()){busyRef.current=false;setBusy(false);}
          }
        };
        const cuwinLabelKey=(desk,web)=>desk&&web?'composerOn':desk?'composerDesktopOnly':web?'composerBrowserOnly':'composerInactive';
        const restoreLabelKey=selectedEngine==='official'
          ?(officialCuaAvailable?'composerOfficialDesktopOnly':'composerOfficialUnavailable')
          :(hasEffectiveCuwinPref
            ?cuwinLabelKey(savedWincuDesktop&&globalCU,savedWincuBrowser&&globalBR)
            :(!hasSavedCuwinPref&&cuwinAvailable?cuwinLabelKey(globalCU,globalBR):null));
        const labelKey=(!masterOn||manualBothOff)?'composerOff'
          :(selectedEngine==='official'
            ?(officialCuaAvailable?'composerOfficialDesktopOnly':'composerOfficialUnavailable')
            :cuwinLabelKey(wincuDesktop,browser));
        const masterStatusKey=!masterOn?'composerSwitchOff':(anyOn?'composerSwitchOn':(manualBothOff?'composerSwitchNoneSelected':'composerSwitchInactive'));
        const menuTitle=globallyDisabled?tr('composerGlobalOffTitle'):tr(labelKey)+' · '+tr('composerMenuLabel');
        const reEnableMaster=()=>{
          if(selectedEngine==='official'){
            const payload={controlEnabled:true,desktopEngine:'official'};
            executeToggle(payload);
            return;
          }
          // Preserve any recorded non-empty CUWin preference even if globally blocked right now;
          // never silently grant another lane (e.g. escalating Browser-only to Desktop).
          // Only when no CUWin lane was saved at all (e.g. legacy /wincu off or both lanes off) seed available global lanes.
          const payload=(!hasSavedCuwinPref&&cuwinAvailable)
            ?{controlEnabled:true,desktopEngine:'wincu',...(globalCU?{computerUse:true}:{}),...(globalBR?{browser:true}:{})}
            :{controlEnabled:true};
          executeToggle(payload);
        };
        const toggleMaster=()=>{
          if(masterOn){
            const payload={controlEnabled:false};
            executeToggle(payload);
            return;
          }
          reEnableMaster();
        };
        const selectEngine=nextEngine=>{
          if(nextEngine===selectedEngine&&masterOn)return;
          // Engine switching only changes the active engine and master state; never auto-enable
          // lanes the user explicitly turned off (or has not enabled under chatDefault:"off"),
          // keeping UI clicks aligned with `/wincu engine <engine>`.
          const payload={desktopEngine:nextEngine,controlEnabled:true};
          executeToggle(payload);
        };
        const toggleSubSwitch=kind=>{
          const isDesk=kind==='desktop';
          const cur=isDesk?wincuDesktop:browser;
          // Keep the panel expanded even when both Desktop and Browser sub-switches are turned off;
          // only the top master switch collapses the panel.
          const payload=isDesk?{computerUse:!cur,controlEnabled:true}:{browser:!cur,controlEnabled:true};
          executeToggle(payload);
        };
        const activeHandoff=handoffSnap.active;
        const hasActiveHandoff=Boolean(activeHandoff);
        const isRecording=Boolean(props.recording||handoffSnap.state==='recording');
        const openQuickWorkflows=async()=>{
          setMenuOpen(false);
          setQuickPanel('workflows');
          setQuickWorkflowsError(false);
          if(typeof fetch!=='function')return;
          setQuickWorkflowsLoading(true);
          try{
            const res=await requestJson(WORKFLOWS_ROUTE+'?op=list',{headers:{'x-wcu-request':'1'},timeoutMs:10000}).catch(()=>null);
            if(res?.ok&&res.data?.ok&&Array.isArray(res.data.workflows))setQuickWorkflows(res.data.workflows);
            else setQuickWorkflowsError(true);
          }finally{setQuickWorkflowsLoading(false);}
        };
        const composerRunPrompt=resolveComposerRunPrompt(props,inputSnap);
        const composerFillPrompt=resolveComposerFillPrompt(props,inputSnap);
        const allPendingContextItems=resolvePendingContextInboxItems(
          [props.pendingContextItems,props.contextInbox,props.sharedContext,extractContextInboxRaw(proj),extractContextInboxRaw(sameFetched),handoffSnap?.contextInbox,inboxSnap.items],
          inboxSnap.dismissedIds
        );
        return h('div',{ref:rootRef,className:'wcu-composer','data-wincu-composer':true},
          h('style',null,composerCss),
          h('div',{className:'wcu-composer-pill','data-active':anyOn?'true':'false'},
            composerTrigger({
              type:'button',
              className:'wcu-composer-toggle',
              'data-wincu-composer-toggle':anyOn?'on':'off',
              ref:triggerRef,
              'aria-label':tr(labelKey),
              'aria-expanded':menuOpen,
              disabled,
              title:menuTitle,
              onClick:()=>{setErrorText('');setMenuOpen(open=>!open);},
              onKeyDown:e=>{if(!menuOpen&&(e.key==='ArrowDown'||e.key==='ArrowUp')){e.preventDefault();setErrorText('');setMenuOpen(true);}}
            },isRecording?tr('composerStatusRecording'):hasActiveHandoff?tr('composerStatusHandoff'):null,
              (hasActiveHandoff||isRecording)&&h('span',{className:'wcu-composer-dot','data-state':isRecording?'recording':'handoff','data-wincu-composer-dot':isRecording?'recording':'handoff','aria-hidden':true}),mouseIcon(),h('span',{className:'wcu-composer-label'},labelKey==='composerOn'?'CUWin':tr(labelKey)),
              h('svg',{className:'wcu-composer-chevron',viewBox:'0 0 16 16','aria-hidden':true,focusable:false},h('path',{d:'M4 6l4 4 4-4'})))),
          menuOpen&&h('div',{ref:menuRef,className:'wcu-composer-menu',role:'group','aria-label':tr('composerMenuLabel')},
            h('header',{className:'wcu-composer-head'},
              h('strong',{className:'wcu-composer-master-title'},desktopMonitorIcon(),h('span',null,tr('composerMasterTitle'))),
              h('button',{
                type:'button',
                role:'switch',
                className:'wcu-composer-switch-btn',
                'data-wincu-composer-master':!masterOn?'off':(masterInactive?'inactive':'on'),
                'data-inactive':masterInactive?'true':undefined,
                'data-manual-off':manualBothOff?'true':undefined,
                'aria-label':tr('composerMasterAria'),
                'aria-checked':masterOn,
                disabled,
                onClick:toggleMaster
              },h('span',{className:'wcu-composer-switch-text'},tr(masterStatusKey)),
                h('span',{className:'wcu-composer-switch-track','aria-hidden':true},h('span',{className:'wcu-composer-switch-thumb'})))),
            masterOn?h(React.Fragment,null,
              h('div',{className:'wcu-composer-engines',role:'radiogroup','aria-label':tr('composerEngineGroupLabel'),'data-wincu-composer-engines':true},
                h('button',{
                  type:'button',
                  role:'radio',
                  className:'wcu-composer-engine-tab',
                  'data-wincu-composer-engine':'wincu',
                  'aria-checked':selectedEngine==='wincu',
                  disabled:!cuwinAvailable||locked||busy,
                  title:!cuwinAvailable?tr('composerGlobalDisabledItem'):undefined,
                  onClick:()=>selectEngine('wincu')
                },selectedEngine==='wincu'&&checkMarkIcon(),h('span',null,tr('composerEngineWincu'))),
                h('button',{
                  type:'button',
                  role:'radio',
                  className:'wcu-composer-engine-tab',
                  'data-wincu-composer-engine':'official',
                  'aria-checked':selectedEngine==='official',
                  disabled:(!officialCuaAvailable&&selectedEngine!=='official')||locked||busy,
                  title:!officialCuaAvailable?tr('composerOfficialOffItem'):undefined,
                  onClick:()=>selectEngine('official')
                },selectedEngine==='official'&&checkMarkIcon(),h('span',null,tr('composerEngineOfficial')))),
              selectedEngine==='wincu'
                ?h('div',{className:'wcu-composer-options','data-wincu-composer-panel':'wincu'},
                  h('div',{className:'wcu-composer-context','data-wincu-composer-context':priorCuwinUsage?'prior':'fresh','aria-live':'polite'},
                    priorCuwinUsage?historyClockIcon():layersInfoIcon(),
                    priorCuwinUsage
                      ?h('div',null,h('strong',null,tr('composerPriorUsageTitle')),h('span',null,tr('composerCuwinSummary')))
                      :h('div',null,tr('composerCuwinSummary'))),
                  h('div',{className:'wcu-composer-row','data-wincu-composer-section':'desktop'},
                    h('span',{className:'wcu-composer-row-label'},windowAppIcon(),h('span',null,tr('composerDesktopItem'))),
                    h('span',{className:'wcu-composer-row-controls'},
                      !globalCU&&h('span',{className:'wcu-composer-badge'},tr('composerGlobalDisabledItem')),
                      h('button',{
                        type:'button',
                        role:'switch',
                        className:'wcu-composer-switch-btn',
                        'data-wincu-composer-item':'desktop',
                        'aria-label':tr('composerDesktopItem'),
                        'aria-checked':wincuDesktop,
                        disabled:!globalCU||locked||busy,
                        onClick:()=>toggleSubSwitch('desktop')
                      },h('span',{className:'wcu-composer-switch-track','aria-hidden':true},h('span',{className:'wcu-composer-switch-thumb'}))))),
                  h('div',{className:'wcu-composer-row','data-wincu-composer-section':'browser'},
                    h('span',{className:'wcu-composer-row-label'},globeWebIcon(),h('span',null,tr('composerBrowserItem'))),
                    h('span',{className:'wcu-composer-row-controls'},
                      !globalBR&&h('span',{className:'wcu-composer-badge'},tr('composerGlobalDisabledItem')),
                      h('button',{
                        type:'button',
                        role:'switch',
                        className:'wcu-composer-switch-btn',
                        'data-wincu-composer-item':'browser',
                        'aria-label':tr('composerBrowserItem'),
                        'aria-checked':browser,
                        disabled:!globalBR||locked||busy,
                        onClick:()=>toggleSubSwitch('browser')
                      },h('span',{className:'wcu-composer-switch-track','aria-hidden':true},h('span',{className:'wcu-composer-switch-thumb'}))))))
                :h('div',{className:'wcu-composer-note','data-wincu-composer-panel':'official','data-wincu-composer-official-note':officialCuaAvailable?'active':'unavailable','data-unavailable':!officialCuaAvailable?'true':undefined},
                  circleInfoIcon(),
                  officialCuaAvailable
                    ?h('div',null,h('strong',null,tr('composerOfficialNoteTitle')),h('p',null,tr('composerOfficialNoteLine1')),h('p',null,tr('composerOfficialNoteLine2')))
                    :h('div',null,h('strong',null,tr('composerOfficialOffTitle')),h('p',null,tr('composerOfficialOffDetail')))))
              :h('div',{className:'wcu-composer-off-note','data-wincu-composer-off-note':cuwinOffOnlyOfficial?'official-entry':(restoreLabelKey?'restore':'blocked'),'aria-live':'polite'},
                cuwinOffOnlyOfficial
                  ?h(React.Fragment,null,
                    h('div',null,tr('composerCuwinGlobalOffNote')),
                    h('button',{type:'button',className:'wcu-composer-off-action','data-wincu-composer-enable-official':true,disabled:locked||busy,onClick:()=>selectEngine('official')},tr('composerEnableOfficialBtn')))
                  :(restoreLabelKey
                    ?fill(tr('composerOffRestoreNote'),{label:tr(restoreLabelKey)})
                    :tr('composerOffBlockedNote'))),
            h('div',{className:'wcu-composer-sep',role:'separator'}),
            wincuActive&&h('button',{type:'button',role:'menuitem',className:'wcu-composer-menu-item','data-wincu-composer-action':'workflows',disabled:busy,onClick:()=>{void openQuickWorkflows();}},tr('composerRunWorkflow')),
            h('button',{type:'button',role:'menuitem',className:'wcu-composer-menu-item','data-wincu-composer-action':'hide',disabled:busy,onClick:()=>{
              triggerRef.current?.focus();
              setMenuOpen(false);
              setQuickPanel('hide');
            }},tr('composerHideButton'))),
          quickPanel==='hide'&&h(ComposerDialogShell,{
            title:tr('composerHideTitle'),closeLabel:tr('resetCancel'),confirmLabel:tr('composerHideConfirm'),
            dataAttr:'data-wincu-hide-composer-dialog',onClose:()=>setQuickPanel(null),onConfirm:()=>setComposerHidden(true)
          },h('p',{className:'wcu-dialog-body'},tr('composerHideNote')),h('p',{className:'wcu-wf-target-summary'},tr('composerRestorePath'))),
          errorText&&h('div',{className:'wcu-composer-error',role:'status','data-menu-open':menuOpen?'true':undefined},errorText),
          quickPanel==='workflows'&&h(ComposerDialogShell,{title:tr('composerQuickPickTitle'),closeLabel:tr('wfRunClose'),dataAttr:'data-wincu-composer-workflows-dialog',onClose:()=>setQuickPanel(null)},
            quickWorkflowsLoading?h('p',{className:'wcu-dialog-body',role:'status'},tr('wfRunLoading'))
              :quickWorkflowsError?h('div',{className:'wcu-dialog-body',role:'status'},
                h('p',{style:{margin:'0 0 8px'}},tr('composerWorkflowsLoadFailed')),
                h('button',{type:'button',className:'wcu-small','data-wincu-composer-workflows-retry':true,onClick:()=>{void openQuickWorkflows();}},tr('composerWorkflowsRetry')))
              :quickWorkflows.length===0?h('p',{className:'wcu-dialog-body'},tr('cmdWorkflowsEmpty'))
              :h('div',{className:'wcu-cmd-wf-list'},...quickWorkflows.map(wf=>h('div',{key:wf.name,className:'wcu-cmd-wf-row'},
                h('div',{className:'wcu-cmd-wf-info'},h('span',{className:'wcu-cmd-wf-name'},wf.name),h('span',{className:'wcu-cmd-wf-meta'},[wf.origin||wf.appLabel,fill(tr('workflowSteps'),{steps:wf.stepCount??0})].filter(Boolean).join(' · '))),
                h('button',{type:'button',className:'wcu-small','data-wincu-composer-pick-wf':wf.name,disabled:Boolean(wf.disabled),onClick:()=>{setQuickPanel(null);setRunningWf(wf);}},tr('wfRun')))))),
          allPendingContextItems.length>0&&h(ContextInboxBanner,{t:tr,items:allPendingContextItems,onFillPrompt:composerFillPrompt,onDismissContext:props.onDismissContext}),
          runningWf&&h(WorkflowRunDialog,{
            t:tr,
            workflow:runningWf,
            onClose:()=>setRunningWf(null),
            onRunPrompt:composerRunPrompt
          }),
          h(HandoffDockPortal,{t:tr,onRunPrompt:composerRunPrompt}));
      }
      ctx.slots.inject('conversation.input.left',()=>ctx.slots.register({name:'conversation.input.left',id:'wincu-session-tools',order:20,locale:NS},ChatControls));
      ctx.slots.inject('conversation.chat.commandview',()=>ctx.slots.register({name:'conversation.chat.commandview',key:'wincu',locale:NS},props=>h(WincuCommandRow,{...props,t:typeof props.t==='function'?props.t:t})));
      // Global Handoff store lifecycle (deferred so startup npm-update check always stays first).
      ctx.effect(()=>{
        if(typeof setTimeout!=='function'||typeof fetch!=='function')return ()=>{};
        let stopStore=null;
        const timer=setTimeout(()=>{stopStore=handoffClientStore.start();},80);
        return ()=>{clearTimeout(timer);if(typeof stopStore==='function')stopStore();};
      });
      // Listen for host/extension browser-shared context inbox events.
      ctx.effect(()=>{
        if(typeof window==='undefined'||typeof window.addEventListener!=='function')return ()=>{};
        const onContextInbox=ev=>{
          const detail=ev?.detail;
          if(Array.isArray(detail))contextInboxStore.syncFromHost(detail);
          else if(detail&&typeof detail==='object'){
            if(Array.isArray(detail.items))contextInboxStore.syncFromHost(detail.items);
            else contextInboxStore.pushItem(detail);
          }
        };
        window.addEventListener(CONTEXT_INBOX_EVENT,onContextInbox);
        return ()=>window.removeEventListener(CONTEXT_INBOX_EVENT,onContextInbox);
      });
      // Prefer host shell.overlay slot when rendered; auto-fallback to #wcu-handoff-dock-root.
      try{
        ctx.slots.inject('shell.overlay',()=>ctx.slots.register({name:'shell.overlay',id:'wcu-handoff-dock',order:90,locale:NS},props=>h(OverlayHandoffDock,{t:typeof props?.t==='function'?props.t:t,onRunPrompt:props?.onRunPrompt||hostComposerBridge||undefined,onFillPrompt:resolveComposerFillPrompt(props)||hostComposerFillBridge||undefined})));
      }catch{}
      ctx.effect(()=>{
        if(!ReactDOMClient||typeof ReactDOMClient.createRoot!=='function'||typeof document==='undefined'||!document.body)return ()=>{};
        if(handoffDockStandaloneMounted)return ()=>{};
        const container=ensureHandoffDockContainer();
        if(!container)return ()=>{};
        handoffDockStandaloneMounted=true;
        const root=ReactDOMClient.createRoot(container);
        root.render(h(StandaloneHandoffDockHost,{t,onRunPrompt:hostComposerBridge||undefined,onFillPrompt:hostComposerFillBridge||undefined}));
        return ()=>{
          handoffDockStandaloneMounted=false;
          try{root.unmount();}catch{}
          if(container.parentNode&&!container.childNodes.length)try{container.remove();}catch{}
        };
      });
      // Optional weakly-coupled DSH-better-sidebar adapter (silent fallback when absent/failing).
      ctx.effect(()=>tryMountBetterSidebar(ctx,{t,handoffStore:handoffClientStore}));
      if(globalThis.__wcuEnableTestHooks===true){
        globalThis.__wcuTestHooks={handoffClientStore,createHandoffClientStore,contextInboxStore,createContextInboxStore,createExtensionSyncController,HYPERV_ISSUES,WINRM_ISSUES,VBOX_ISSUES,WSB_ISSUES,ERROR_HELP_MAP,parseWincuCommandBlock,humanizeError,extractEventSessionId,latestNpmVersion,buildTroubleshootSummary,classifyTurnWorkflowLane,hasInlineHandoff,filterQuickCommands,isImeKeyEvent,isQuickPaletteShortcut,sendPromptToHostChat,insertPromptIntoHostComposer,formatSharedContextForPrompt,normalizeContextInboxList,sanitizeContextAckRoute,inlineConfirmContainerProps,HandoffCard,Learned,TurnDraftReviewDialog,QuickCommandPalette,GlobalQuickPaletteHost,OverlayHandoffDock,StandaloneHandoffDockHost,ContextInboxBanner,WorkflowRunDialog,DoctorPanel,WincuCommandRow,SidebarMonitorPane,getGlobalPaletteHostMounts,DOCTOR_RUN_EVENT,OPEN_WORKFLOWS_EVENT,OPEN_PALETTE_EVENT,CONTEXT_INBOX_EVENT,CONTEXT_INBOX_ROUTE};
      }
      let mounted=false;
      let modernRemote;
      ctx.inject(['remote','remote.settings'],owner=>{modernRemote=owner.remote.settings;return ()=>{modernRemote=undefined;};});
      const mount=(scope,owner,namespace)=>{
      if(mounted)return;mounted=true;
      // The update switches, for the check at DSH start (startupUpdate).
      readSavedSettings=()=>{const snap=scope.getSnapshot();return snap?.value&&(snap.status===undefined||snap.status==='ready')?snap.value:null;};
      const syncGlobalCaps=()=>{
        const snap=scope.getSnapshot();
        if(!snap?.value||(snap.status!==undefined&&snap.status!=='ready'))return;
        globalCapsStore.update(snap.value);
      };
      syncGlobalCaps();
      ctx.effect(()=>scope.subscribe(syncGlobalCaps));
      const connection=typeof scope.mutate==='function'?undefined:owner.connection;
      const forms=namespace==='mcp-dsh-computer-use-win'?owner.configForms:undefined;
      let lastSchema,hostFields;
      const supportsSetting=(key,value)=>{
        const row=forms?.describe().namespace?.(namespace);
        if(!row)return true;
        if(row.schema&&forms.schema){
          if(row.schema!==lastSchema){hostFields=forms.schema.rehydrate(row.schema).dict;lastSchema=row.schema;}
          const field=hostFields?.[key];
          return Boolean(field)&&(key!=='vmBackend'||value===undefined||forms.schema.validate(field,value)===undefined);
        }
        return !row.value||Object.hasOwn(row.value,key);
      };
      const savePatch=async patch=>{
        const current=scope.getSnapshot();
        if(current.status!==undefined&&current.status!=='ready')throw Error(t('notLoaded'));
        if(Object.entries(patch).some(([key,value])=>!supportsSetting(key,value)))throw Error(t('settingsRestartHint'));
        if(modernRemote&&owner.configForms){
          const response=await modernRemote.mutate(namespace,Object.entries(patch).map(([field,value])=>({op:'set',path:[field],value})),current.revision);
          if(response.ok)owner.configForms.describe().acceptView(response.value);
          else await owner.configForms.describe().load();
          if(!response.ok){
            const message=response.error?.message||response.error?.code||t('persistFailed');
            throw Error(/Config field ".+" is not volatile/.test(message)?t('settingsRestartHint'):message);
          }
        }else if(typeof scope.mutate==='function'){
          const accepted=await scope.mutate(Object.entries(patch).map(([field,value])=>({op:'set',path:[field],value})),scope.getSnapshot().revision);
          if(!accepted)throw Error(t('persistFailed'));
        }else if(connection?.api?.settings?.mutate){
          const snapshot=scope.getSnapshot();
          const response=await connection.api.settings.mutate({ns:namespace,ops:Object.entries(patch).map(([field,value])=>({op:'set',path:[field],value})),...(snapshot.revision===undefined?{}:{expectedRevision:snapshot.revision})});
          if(!response.result?.ok)throw Error(response.result?.message||response.result?.error||t('persistFailed'));
          await scope.load();
        }else{
          for(const [field,value]of Object.entries(patch))await scope.set(field,value);
        }
        const value=scope.getSnapshot().value??{};
        if(Object.entries(patch).some(([key,next])=>!equal(value[key],next)))throw Error(t('persistFailed'));
        globalCapsStore.update(value);
      };
      // The fields the user changed. DSH 2 describes each namespace in layers;
      // a field present in its user layer is one the user set. Undefined on a
      // host without layers, where the page compares with the defaults.
      const userKeys=()=>{
        const row=forms?.describe().namespace?.(namespace);
        if(!row||!('user' in row||'base' in row))return undefined;
        return row.user&&typeof row.user==='object'?Object.keys(row.user):[];
      };
      // Restore defaults clears the fields instead of writing the defaults
      // back, so a later default reaches this profile too. DSH 0.1 cannot
      // clear a field: there the defaults are written.
      const resetSettings=async keys=>{
        const current=scope.getSnapshot();
        if(current.status!==undefined&&current.status!=='ready')throw Error(t('notLoaded'));
        const ops=keys.map(field=>({op:'unset',path:[field]}));
        if(modernRemote&&owner.configForms){
          const response=await modernRemote.mutate(namespace,ops,current.revision);
          if(response.ok)owner.configForms.describe().acceptView(response.value);
          else await owner.configForms.describe().load();
          if(!response.ok)throw Error(response.error?.message||response.error?.code||t('persistFailed'));
        }else if(typeof scope.mutate==='function'){
          if(!await scope.mutate(ops,scope.getSnapshot().revision))throw Error(t('persistFailed'));
        }else if(connection?.api?.settings?.mutate){
          const snapshot=scope.getSnapshot();
          const response=await connection.api.settings.mutate({ns:namespace,ops,...(snapshot.revision===undefined?{}:{expectedRevision:snapshot.revision})});
          if(!response.result?.ok)throw Error(response.result?.message||response.result?.error||t('persistFailed'));
          await scope.load();
        }else{
          for(const field of keys)await scope.set(field,defaults[field]);
        }
        globalCapsStore.update(scope.getSnapshot().value??{});
      };
      ctx.slots.inject('settings.section',()=>ctx.slots.register({name:'settings.section',id:'computer-use',order:16,label:()=>t('nav'),locale:NS,inject:()=>({scope,savePatch,supportsSetting,resetSettings,userKeys,as:'section',idPrefix:'wincu-page'})},Card));
      // Monochrome outline of assets/market/icon-180.png, sized by the settings sidebar.
      ctx.slots.inject('settings.section.icon',()=>ctx.slots.register({name:'settings.section.icon',id:'computer-use',order:16},
        ({size=16})=>h('svg',{width:size,height:size,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',
          strokeWidth:1.8,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true,focusable:false},
          h('path',{d:'M7.5 17H5a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3h14a3 3 0 0 1 3 3v8a3 3 0 0 1-.5 1.66M2 7h20'}),
          h('path',{d:'M10.5 10v10l2.9-2.5 2.2 4.6 2.2-1-2.2-4.6H20Z'}))));
      ctx.slots.inject('plugins.item',()=>ctx.slots.register({name:'plugins.item',id:'windows-computer-use',order:30,label:()=>t('nav'),locale:NS,inject:()=>({scope,savePatch,supportsSetting,resetSettings,userKeys,as:'section',idPrefix:'wincu-plugin',wide:true})},Card));
      // A keyed slot on DSH 0.1.x: the Plugins tab shows the card registered
      // under the settings namespace it edits (#76). Later hosts never declare it.
      ctx.slots.inject('settings.plugin.item',()=>ctx.slots.register({name:'settings.plugin.item',key:namespace,order:30,locale:NS,inject:()=>({scope,savePatch,supportsSetting,resetSettings,userKeys})},Card));
      };
      ctx.inject(['configForms'],owner=>mount(owner.configForms.get('mcp-dsh-computer-use-win'),owner,'mcp-dsh-computer-use-win'));
      ctx.inject(['settingsScope','connection','remote'],owner=>mount(owner.settingsScope.bind({namespace:'windows-computer-use'}),owner,'windows-computer-use'));
    }
    return {apply,inject:['slots','locale']};
  }
});
