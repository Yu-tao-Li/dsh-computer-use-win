// Browser module: DSH React, settings transport, and real navigation slots.
window.__ModuleLoader__.load({
  id: 'dsh-computer-use-win',
  factory: (require) => {
    const React = require('react'), h = React.createElement;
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
    const defaultIndicatorTexts = __WCU_BUILD_defaultIndicatorTexts__;
    const isDefaultIndicatorText=text=>!String(text??'').trim()||defaultIndicatorTexts.includes(String(text).trim());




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
      [data-wincu-settings]{--wcu-card:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,Canvas));--wcu-card-stroke:var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l4,rgba(128,128,128,.34)));--wcu-sunken:var(--dsw-alias-bg-module-platform,color-mix(in srgb,var(--wcu-fg) 4%,var(--wcu-card)));--wcu-control:var(--dsw-alias-bg-layer-1,Canvas);--wcu-fg:var(--dsw-alias-label-primary,CanvasText);--wcu-muted:var(--dsw-alias-label-secondary,#61666b);--wcu-subtle:var(--dsw-alias-label-tertiary,#81858c);--wcu-line:var(--dsw-alias-border-l2,rgba(128,128,128,.2));--wcu-line-strong:var(--dsw-alias-border-l3,rgba(128,128,128,.3));--wcu-hover:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1));--wcu-accent:var(--dsw-alias-state-business-primary,#4176e6);--wcu-primary:var(--dsw-alias-button-primary-fill,#0f1115);--wcu-primary-fg:var(--dsw-alias-label-primary-foreground,#fff);--wcu-selected:var(--dsw-static-neutral-bluish-400,#adb2b8);--wcu-tip-bg:var(--dsw-alias-tooltip-bg,#2b2f36);--wcu-tip-fg:#fff;color:var(--wcu-fg);font:14px/1.55 var(--dsw-font-family,-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei',sans-serif);max-width:560px;list-style:none;box-sizing:border-box;margin:0;padding:0 0 8px}
      [data-wincu-settings] *{box-sizing:border-box}
      [data-wincu-settings] h2{font-size:18px;line-height:1.4;font-weight:600;margin:0}
      [data-wincu-settings] h3{font-size:15px;line-height:22px;font-weight:600;margin:0}
      [data-wincu-settings] p{margin:4px 0 0;color:var(--wcu-muted);font-size:13px;line-height:1.55}
      [data-wincu-settings] .wcu-header{padding:0 0 10px}
      [data-wincu-settings] .wcu-title-row{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
      [data-wincu-settings] .wcu-version{font-size:13px;font-weight:500;color:var(--wcu-muted);white-space:nowrap}
      [data-wincu-settings] .wcu-title-end{display:flex;align-items:center;gap:6px;margin-left:auto}
      [data-wincu-settings] .wcu-update{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:18px;color:var(--wcu-muted);white-space:nowrap}
      [data-wincu-settings] .wcu-title-end button.wcu-small{height:30px}
      [data-wincu-settings] .wcu-update a.wcu-update-link{display:inline-flex;align-items:center;height:30px;padding:0 10px;border:.5px solid var(--wcu-line-strong);border-radius:var(--dsw-radius-sm,8px);color:var(--wcu-fg);font-size:12px;text-decoration:none}
      [data-wincu-settings] .wcu-update a.wcu-update-link:hover{background:var(--wcu-hover);text-decoration:none}
      [data-wincu-settings] .wcu-update a{color:var(--dsw-alias-label-link,#4176e6);text-decoration:none;white-space:nowrap}
      [data-wincu-settings] .wcu-update a:hover{text-decoration:underline}
      [data-wincu-settings] dialog.wcu-dialog{box-sizing:border-box;width:min(380px,calc(100vw - 32px));margin:auto;padding:20px 20px 16px;border:.5px solid var(--wcu-card-stroke);border-radius:var(--dsw-radius-xl,16px);background:var(--wcu-control);color:var(--wcu-fg);box-shadow:0 16px 48px rgba(0,0,0,.22)}
      [data-wincu-settings] dialog.wcu-dialog::backdrop{background:rgba(0,0,0,.32)}
      [data-wincu-settings] dialog.wcu-dialog p{margin:0;color:var(--wcu-fg);font-size:14px;line-height:1.6}
      [data-wincu-settings] dialog.wcu-dialog p.wcu-dialog-detail{margin-top:6px;color:var(--wcu-muted);font-size:12px;overflow-wrap:anywhere}
      [data-wincu-settings] dialog.wcu-dialog .wcu-dialog-file{margin-top:8px;font-weight:600;overflow-wrap:anywhere}
      [data-wincu-settings] dialog.wcu-dialog .wcu-dialog-path{display:block;margin-top:4px;font-size:12px;overflow-wrap:anywhere;user-select:text}
      [data-wincu-settings] dialog.wcu-dialog p.wcu-dialog-title{font-weight:600}
      [data-wincu-settings] dialog.wcu-dialog p.wcu-dialog-body{margin-top:6px;font-size:13px}
      [data-wincu-settings] .wcu-dialog-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}
      [data-wincu-settings] .wcu-spinner{width:12px;height:12px;border-radius:50%;border:2px solid color-mix(in srgb,var(--wcu-muted) 35%,transparent);border-top-color:var(--wcu-muted);animation:wcu-spin .8s linear infinite}
      @keyframes wcu-spin{to{transform:rotate(360deg)}}
      @media (prefers-reduced-motion:reduce){[data-wincu-settings] .wcu-spinner{animation:none}}
      [data-wincu-settings] .wcu-update-note{margin:6px 0 0;font-size:12px;line-height:1.5}
      [data-wincu-settings] .wcu-update-note p{margin:0}
      [data-wincu-settings] .wcu-update-note p+p{margin-top:4px}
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
      [data-wincu-settings] .wcu-header-actions{display:flex;gap:0;align-items:center;margin-left:auto;padding:1px;border:.5px solid var(--wcu-line-strong);border-radius:8px;background:transparent}
            [data-wincu-settings] .wcu-project-icon{display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:0 8px;height:28px;color:var(--wcu-muted);border-radius:6px;font-size:12px;text-decoration:none;white-space:nowrap}
      [data-wincu-settings] .wcu-project-icon svg{width:16px;height:16px}
      [data-wincu-settings] .wcu-header-actions .wcu-fold{min-width:32px;height:30px;padding:4px 8px;display:inline-flex;align-items:center;justify-content:center;border:0;background:transparent;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-header>p{color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-community{display:flex;align-items:flex-start;gap:2px;padding:6px 4px 6px 10px;margin:0 0 10px;border:.5px solid var(--wcu-card-stroke);border-radius:var(--dsw-radius-md,12px);background:var(--wcu-card)}
      [data-wincu-settings] .wcu-community p{display:flow-root;flex:1 1 auto;min-width:0;margin:0;font-size:12px;line-height:2;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-community>.wcu-fold{display:inline-flex;align-items:center;height:24px;margin:0;padding:0 5px;white-space:nowrap}
      [data-wincu-settings] .wcu-community .wcu-sentence{display:inline-block;max-width:100%}
      [data-wincu-settings] .wcu-community a{display:inline-flex;align-items:center;gap:4px;vertical-align:baseline;white-space:nowrap;margin:0 1px;padding:1px 6px;border:.5px solid var(--wcu-line-strong);border-radius:999px;background:transparent;color:var(--wcu-fg);font-size:12px;line-height:20px;font-weight:500;text-decoration:none;cursor:pointer;transition:background .15s,border-color .15s}
      [data-wincu-settings] .wcu-community a:hover{background:var(--wcu-hover);border-color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-community a:focus-visible{outline:2px solid var(--wcu-accent);outline-offset:2px}
      [data-wincu-settings] .wcu-community svg{width:13px;height:13px;flex:none;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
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
      [data-wincu-settings] .wcu-tool-body{padding:0 0 10px}
      [data-wincu-settings] .wcu-tool-toolbar{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:4px}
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
      [data-wincu-settings] .wcu-segment{display:inline-flex;width:fit-content;gap:2px;padding:2px;border-radius:10px;background:var(--wcu-control);border:.5px solid var(--wcu-line-strong)}
      [data-wincu-settings] .wcu-segment label{position:relative;display:inline-flex;align-items:center;padding:4px 14px;border-radius:8px;font-size:13px;color:var(--wcu-muted);white-space:nowrap;cursor:pointer;transition:background .15s,color .15s}
      [data-wincu-settings] .wcu-segment label:has(input:checked){background:color-mix(in srgb,var(--wcu-fg) 10%,var(--wcu-control));color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-segment label:has(input:focus-visible){outline:2px solid var(--wcu-accent);outline-offset:1px}
      [data-wincu-settings] .wcu-segment label:has(input:disabled){opacity:.45;cursor:not-allowed}
      [data-wincu-settings] .wcu-segment input{position:absolute;opacity:0;width:1px;height:1px;margin:0;pointer-events:none}
      [data-wincu-settings] .wcu-control{font:inherit;font-size:13px;color:var(--wcu-fg);background:var(--wcu-control);border:.5px solid var(--wcu-line-strong);border-radius:var(--dsw-radius-sm,8px);padding:7px 10px;min-height:34px;max-width:100%;width:100%}
      [data-wincu-settings] .wcu-number{display:flex;gap:8px;align-items:center;color:var(--wcu-subtle);font-size:12px}
      [data-wincu-settings] .wcu-number input{width:100px}
      [data-wincu-settings] .wcu-key{flex:none;display:inline-flex;align-items:center;justify-content:center;min-width:38px;height:26px;padding:0 8px;font:600 12px/1 'Segoe UI',sans-serif;color:var(--wcu-fg);border:.5px solid var(--wcu-line-strong);border-bottom-width:2px;border-radius:6px;background:var(--wcu-control)}
      [data-wincu-settings] .wcu-shortcut-value[data-recording=true]{padding:2px;font-size:9px;line-height:11px;white-space:pre-line;word-break:keep-all;border-color:var(--wcu-accent);box-shadow:0 0 0 2px color-mix(in srgb,var(--wcu-accent) 14%,transparent)}
      [data-wincu-settings] button{font:inherit;font-size:13px;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:34px;padding:0 14px;border:.5px solid var(--wcu-line-strong);border-radius:var(--dsw-radius-md,12px);background:transparent;color:var(--wcu-fg);cursor:pointer;white-space:nowrap;transition:background .15s,opacity .15s}
      [data-wincu-settings] button:hover:enabled{background:var(--wcu-hover)}
      [data-wincu-settings] button.wcu-primary{background:var(--wcu-primary);border-color:transparent;color:var(--wcu-primary-fg)}
      [data-wincu-settings] button.wcu-primary:hover:enabled{background:var(--wcu-primary);opacity:.86}
      [data-wincu-settings] button.wcu-small{height:28px;padding:0 10px;font-size:12px;border-radius:var(--dsw-radius-sm,8px)}
      [data-wincu-settings] button:disabled,[data-wincu-settings] input:disabled,[data-wincu-settings] fieldset:disabled{opacity:.4;cursor:not-allowed}
      [data-wincu-settings] .wcu-control:focus-visible,[data-wincu-settings] button:focus-visible,[data-wincu-settings] input:focus-visible,[data-wincu-settings] summary:focus-visible{outline:2px solid var(--wcu-accent);outline-offset:2px}
      [data-wincu-settings] .wcu-reset-row{display:flex;justify-content:flex-end;align-items:center;flex-wrap:wrap;gap:6px;margin:10px 0 0;font-size:12px;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-reset-row button{height:26px;padding:0 8px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--wcu-subtle);font-size:12px;cursor:pointer}
      [data-wincu-settings] .wcu-reset-row button:hover:enabled{background:var(--wcu-hover);color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-reset-row button:disabled{cursor:default;opacity:.55}
      [data-wincu-settings] .wcu-reset-row button[data-wincu-reset-confirm]{border:.5px solid var(--wcu-line-strong);color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-toast{position:sticky;bottom:12px;z-index:2;display:flex;align-items:center;gap:8px;width:fit-content;max-width:100%;margin:10px auto 0;padding:7px 14px;border:.5px solid var(--wcu-card-stroke);border-radius:999px;background:var(--wcu-card);box-shadow:0 8px 24px rgba(0,0,0,.14);font-size:12.5px;line-height:18px;color:var(--wcu-muted);cursor:default}
      [data-wincu-settings] .wcu-toast[data-tone=error]{border-radius:var(--dsw-radius-md,12px)}
      [data-wincu-settings] .wcu-stop-actions{display:flex;flex-wrap:wrap;gap:0 14px;font-size:12px;line-height:18px}
      [data-wincu-settings] .wcu-stop-actions button{height:18px;padding:0;border:0;border-radius:0;background:none;color:var(--dsw-alias-label-link,#71a7ff);font-size:12px;line-height:18px}
      [data-wincu-settings] .wcu-stop-actions button:hover:enabled{background:none;text-decoration:underline}
      [data-wincu-settings] .wcu-ask{margin:0 0 10px;padding:0 0 10px;border-bottom:.5px solid var(--wcu-line)}
      [data-wincu-settings] .wcu-ask .wcu-address{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center}
      [data-wincu-settings] .wcu-ask .wcu-address p{grid-area:1/1;margin:0}
      [data-wincu-settings] .wcu-ask .wcu-address button{grid-area:1/2}
      [data-wincu-settings] .wcu-ask .wcu-address code{grid-area:2/1/auto/-1;white-space:pre-wrap;font:12.5px/1.6 var(--dsw-font-family,-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei',sans-serif);padding:4px 8px}
      [data-wincu-settings] .wcu-vision-tools{margin:8px 0 0 76px}
      [data-wincu-settings] .wcu-vision-tools .wcu-field+.wcu-field{margin-top:8px}
      [data-wincu-settings] select[id$="-learningFrequency"]:disabled{opacity:.4;cursor:not-allowed}
      [data-wincu-settings] .wcu-item:has(select[id$="-learningFrequency"]:disabled) .wcu-art{opacity:.55}
      [data-wincu-settings] .wcu-learned{margin:6px 0 0 76px;font-size:12px;line-height:18px;color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-learned-line{display:flex;flex-wrap:wrap;align-items:baseline;gap:0 14px}
      [data-wincu-settings] :is(.wcu-learned-line,.wcu-notes li,.wcu-wf-actions,.wcu-wf-alias-edit) button{height:18px;padding:0;border:0;border-radius:0;background:none;color:var(--dsw-alias-label-link,#71a7ff);font-size:12px;line-height:18px;white-space:nowrap}
      [data-wincu-settings] :is(.wcu-learned-line,.wcu-notes li,.wcu-wf-actions,.wcu-wf-alias-edit) button:hover:enabled{background:none;text-decoration:underline}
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
      [data-wincu-settings] .wcu-wf-actions button[data-tone=error],[data-wincu-settings] .wcu-wf-err[data-tone=error]{color:var(--dsw-alias-state-error-primary,#d13838)}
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
      [data-wincu-settings] .wcu-notice a,[data-wincu-settings] .wcu-detail a{color:var(--dsw-alias-label-link,#71a7ff)}
      [data-wincu-settings] [data-tone=error]{color:var(--dsw-alias-state-error-primary,#d93f3f)}
      [data-wincu-settings] [data-tone=success]{color:var(--dsw-alias-state-success-primary,#2f9e5b)}
      [data-wincu-settings] .wcu-section{border:.5px solid var(--wcu-card-stroke);border-radius:var(--dsw-radius-xl,20px);background:var(--wcu-card);padding:10px 16px 14px;margin-bottom:12px}
      [data-wincu-settings] .wcu-section-head{display:flex;align-items:center;gap:4px;min-height:30px;margin-bottom:8px}
      [data-wincu-settings] .wcu-end{margin-left:auto}
      [data-wincu-settings] .wcu-section-head>.wcu-end{display:flex;align-items:center;gap:8px}
      [data-wincu-settings] .wcu-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(max(220px,calc(50% - 10px)),1fr));gap:12px 20px}.wcu-grid>.wcu-wide{grid-column:1/-1}
      [data-wincu-settings] .wcu-item{display:flex;align-items:center;gap:12px;min-width:0}
      [data-wincu-settings] .wcu-item-main{flex:1;min-width:0;display:flex;flex-direction:column;align-items:flex-start;gap:2px}
      [data-wincu-settings] .wcu-item-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;min-width:0;align-self:stretch}
      [data-wincu-settings] .wcu-item-head>.wcu-item-title{min-width:0}
      [data-wincu-settings] .wcu-item-head>input[role=switch]{margin-top:1px}
      [data-wincu-settings] .wcu-grid>.wcu-item:has(>.wcu-item-main>:nth-child(2)),[data-wincu-settings] .wcu-grid>.wcu-item:nth-child(odd):has(+.wcu-item>.wcu-item-main>:nth-child(2)),[data-wincu-settings] .wcu-grid>.wcu-item:nth-child(odd):has(>.wcu-item-main>:nth-child(2))+.wcu-item{align-items:flex-start}
      [data-wincu-settings] .wcu-item-head:has(>select){align-items:center;flex-wrap:wrap;row-gap:4px}
      [data-wincu-settings] .wcu-grid{--wcu-tile-height:40px}
      [data-wincu-settings] .wcu-item-head:is(.wcu-action-head,.wcu-task-mode){min-height:var(--wcu-tile-height);align-items:center}
      [data-wincu-settings] .wcu-action-head{gap:4px}
      [data-wincu-settings] button.wcu-compact-action{flex:none;height:24px;padding:0 7px;border-radius:999px;font-size:12px;white-space:nowrap}
      [data-wincu-settings] .wcu-vision-head{min-height:var(--wcu-tile-height);align-items:flex-start}
      [data-wincu-settings] .wcu-item:has(.wcu-vision-head),[data-wincu-settings] [data-wincu-test-cases]{align-self:start}
      [data-wincu-settings] .wcu-item:has(.wcu-vision-head){align-items:flex-start}
      [data-wincu-settings] .wcu-vision-head>input[role=switch]{margin-top:calc((var(--wcu-tile-height) - 20px)/2)}
      [data-wincu-settings] .wcu-vision-name{display:flex;flex-wrap:wrap;align-items:center;gap:1px 4px;padding-top:calc((var(--wcu-tile-height) - 22px)/2)}
      [data-wincu-settings] .wcu-vision-name :is(.wcu-item-title,.wcu-tag){white-space:nowrap}
      [data-wincu-settings] .wcu-vision-name .wcu-tag{margin-right:0}
      [data-wincu-settings] .wcu-stop-actions{align-items:center;gap:0 7px}
      [data-wincu-settings] .wcu-stop-actions>kbd{padding:1px 5px;border-radius:5px;background:var(--wcu-control);font:11px/15px 'Segoe UI',sans-serif;color:var(--wcu-muted);white-space:nowrap}
      [data-wincu-settings] .wcu-item-head.wcu-task-mode>select.wcu-control{min-width:64px}
      [data-wincu-settings] .wcu-item-head>select.wcu-control{flex:none;min-width:76px;min-height:26px;height:26px;padding:0 6px;font-size:12px}
      [data-wincu-settings] .wcu-item-head>select.wcu-control[id$="-desktopTarget"]{field-sizing:content}
      [data-wincu-settings] .wcu-item-main>.wcu-segment+.wcu-hint{margin-top:4px}
      [data-wincu-settings] .wcu-item-main>details{align-self:stretch}
      [data-wincu-settings] .wcu-tag{display:inline-block;margin-right:6px;padding:0 5px;border:.5px solid var(--wcu-line-strong);border-radius:4px;font-size:11px;line-height:16px;color:var(--wcu-muted);vertical-align:1px}
      [data-wincu-settings] .wcu-item-title{display:block;font-size:14px;line-height:22px;color:var(--wcu-fg)}
      [data-wincu-settings] label.wcu-item-title{cursor:pointer}
      [data-wincu-settings] .wcu-nowrap{white-space:nowrap}
      [data-wincu-settings] .wcu-item-title .wcu-info{vertical-align:top;margin-left:2px}
      [data-wincu-settings] .wcu-hint{margin:6px 0 10px;font-size:12px;color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-item-main .wcu-hint{margin:0}
      [data-wincu-settings] .wcu-art{flex:none;display:flex;align-items:center;justify-content:center;width:64px;height:40px;border-radius:var(--dsw-radius-sm,8px);background:var(--wcu-sunken);border:.5px solid var(--wcu-line);overflow:hidden;transition:border-color .15s,opacity .15s;--wcu-desk:color-mix(in srgb,var(--wcu-accent) 13%,var(--wcu-control));--wcu-bar:color-mix(in srgb,var(--wcu-fg) 7%,var(--wcu-control));--wcu-ink:color-mix(in srgb,var(--wcu-fg) 16%,transparent);--wcu-ink-strong:color-mix(in srgb,var(--wcu-fg) 34%,transparent)}
      [data-wincu-settings] .wcu-art>svg{display:block;width:100%;height:100%}
      [data-wincu-settings] label.wcu-art{cursor:pointer}
      [data-wincu-settings] label.wcu-art:hover{border-color:var(--wcu-line-strong)}
      [data-wincu-settings] .wcu-item:has(input:disabled) .wcu-art{cursor:not-allowed;opacity:.55}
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
      [data-wincu-settings] .wcu-art .a-caret-off{fill:none;stroke:var(--wcu-ink-strong);stroke-width:1}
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
      [data-wincu-settings] .wcu-item:has(.wcu-presets){align-items:flex-start}
      [data-wincu-settings] .wcu-item:has(.wcu-presets)>.wcu-item-main{flex:1}
      [data-wincu-settings] .wcu-segment.wcu-presets{display:inline-flex;max-width:100%}
      [data-wincu-settings] .wcu-presets>label{justify-content:center;padding:4px 16px;white-space:nowrap}
      [data-wincu-settings] .wcu-vm-backends{flex-wrap:wrap;max-width:100%}
      [data-wincu-settings] .wcu-vm-caps{font-size:12px;color:var(--wcu-subtle);margin:0 0 8px}
      [data-wincu-settings] [data-tone=warning]{color:var(--dsw-alias-state-warning-primary,#b26a00)}
      [data-wincu-settings] .wcu-notice li[data-tone]{font-weight:600}
      [data-wincu-settings] .wcu-notice li>.wcu-control{display:block;max-width:320px;margin:4px 0 2px}
      [data-wincu-settings] .wcu-hyperv-action{display:flex;align-items:center;flex-wrap:wrap;gap:4px 10px;margin:4px 0 2px}
      [data-wincu-settings] .wcu-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px 20px;padding:4px 0 8px}
      [data-wincu-settings][data-narrow] .wcu-fields{grid-template-columns:minmax(0,1fr)}
      [data-wincu-settings] .wcu-fields>.wcu-field{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;min-height:32px}
      [data-wincu-settings] .wcu-fields>.wcu-field>:last-child{justify-self:end;max-width:100%}
      [data-wincu-settings] .wcu-fields :is(.wcu-text,select.wcu-control){min-width:0;width:190px}
      [data-wincu-settings] .wcu-fields>.wcu-banner-text{grid-template-columns:minmax(max-content,1fr) minmax(0,300px)}
      [data-wincu-settings] .wcu-fields .wcu-banner-text>.wcu-text{width:100%}
      [data-wincu-settings] .wcu-fields .wcu-number input{width:76px}
      [data-wincu-settings] .wcu-field{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-height:36px;font-size:13px;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-field>.wcu-item-title{font-size:13px;line-height:22px;color:var(--wcu-muted)}
      [data-wincu-settings] .wcu-info{display:inline-flex;align-items:center;justify-content:center;flex:none;width:22px;height:22px;border-radius:50%;color:var(--wcu-subtle);cursor:help;outline:none}
      [data-wincu-settings] .wcu-info>svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.3;stroke-linecap:round}
      [data-wincu-settings] .wcu-info:hover,[data-wincu-settings] .wcu-info[data-open],[data-wincu-settings] .wcu-info:focus-visible{color:var(--wcu-fg);background:var(--wcu-hover)}
      [data-wincu-settings] .wcu-info:focus-visible{box-shadow:0 0 0 2px var(--wcu-accent)}
      [data-wincu-settings] .wcu-tip{display:none;position:fixed;inset:auto;margin:0;z-index:2147483000;width:max-content;max-width:min(300px,calc(100vw - 16px));padding:8px 11px;overflow:visible;border-radius:var(--dsw-radius-sm,8px);background:var(--wcu-tip-bg);color:var(--wcu-tip-fg);border:.5px solid rgba(255,255,255,.1);font-size:12px;font-weight:400;line-height:1.6;text-align:left;white-space:normal;box-shadow:0 6px 20px rgba(0,0,0,.2);cursor:default}
      [data-wincu-settings] .wcu-tip[data-open]{display:block;animation:wcu-tip-in .12s ease-out}
      [data-wincu-settings] .wcu-tip:after{content:'';position:absolute;width:7px;height:7px;background:inherit;border:inherit;transform:rotate(45deg)}
      [data-wincu-settings] .wcu-tip[data-side=top]:after{left:calc(var(--wcu-caret,50%) - 4px);bottom:-4px;border-top:0;border-left:0}
      [data-wincu-settings] .wcu-tip[data-side=bottom]:after{left:calc(var(--wcu-caret,50%) - 4px);top:-4px;border-bottom:0;border-right:0}
      [data-wincu-settings] .wcu-tip[data-side=left]:after{right:-4px;top:calc(50% - 4px);border-bottom:0;border-left:0}
      @keyframes wcu-tip-in{from{opacity:0}}
      [data-wincu-settings] input[role=switch]{appearance:none;flex:none;width:36px;height:20px;margin:0;border-radius:999px;background:var(--dsw-alias-border-l4,rgba(128,128,128,.38));position:relative;cursor:pointer;transition:background .15s}
      [data-wincu-settings] input[role=switch]:after{content:'';position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.3);transition:transform .15s}
      [data-wincu-settings] input[role=switch]:checked{background:var(--wcu-accent)}
      [data-wincu-settings] input[role=switch]:checked:after{transform:translateX(16px)}
      [data-wincu-settings] .wcu-field .wcu-text{width:min(190px,100%)}
      [data-wincu-settings] .wcu-detail>summary{padding:6px 0 2px}
      [data-wincu-settings] .wcu-detail>summary[data-wincu-collapse]{width:100%;box-sizing:border-box}
      [data-wincu-settings] .wcu-detail[open]>summary[data-wincu-collapse]::after{content:attr(data-wincu-collapse);margin-inline-start:auto;color:var(--wcu-muted);font-size:12px;white-space:nowrap}
      [data-wincu-settings] .wcu-detail>.wcu-notice{margin-top:2px}
      [data-wincu-settings] .wcu-tool-detail{margin:12px 0 0;border:.5px solid var(--wcu-line-strong);border-radius:var(--dsw-radius-md,12px);padding:0 14px}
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
      [data-wincu-settings][data-wide]{max-width:960px}
      [data-wincu-settings][data-narrow] .wcu-item{gap:8px}
      [data-wincu-settings][data-narrow] .wcu-art{width:46px;height:32px}
      [data-wincu-settings][data-narrow] .wcu-grid{--wcu-tile-height:32px}
      [data-wincu-settings][data-narrow] :is(.wcu-vision-tools,.wcu-learned,.wcu-lane-hint){margin-inline-start:54px}
      [data-wincu-settings] .wcu-lane+.wcu-lane{margin-top:4px;border-top:.5px solid var(--wcu-line)}
      [data-wincu-settings] .wcu-lane-head{display:flex;align-items:center;gap:8px;min-height:32px;margin:0 0 8px}
      [data-wincu-settings] .wcu-lane-head>h4{flex:none;margin:0;font-size:13.5px;font-weight:600;line-height:22px;color:var(--wcu-fg)}
      [data-wincu-settings] .wcu-lane-note{min-width:0;font-size:12px;line-height:18px;color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-lane-head>.wcu-end{display:flex;align-items:center;flex:none}
      [data-wincu-settings] .wcu-lane-head>.wcu-end>label{font-size:13px;line-height:22px;color:var(--wcu-muted);cursor:pointer}
      [data-wincu-settings] .wcu-lane-head select.wcu-control{min-width:76px;min-height:26px;height:26px;margin-left:6px;padding:0 6px;font-size:12px}
      [data-wincu-settings] .wcu-lane-hint{margin:8px 0 0 76px;font-size:12px;line-height:18px;color:var(--wcu-subtle)}
      [data-wincu-settings] .wcu-tag[data-tone=accent]{color:var(--wcu-accent);border-color:color-mix(in srgb,var(--wcu-accent) 60%,transparent)}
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
      [data-wincu-settings] .wcu-signin-link{height:20px;padding:0;border:0;border-radius:0;background:none;color:var(--dsw-alias-label-link,#71a7ff);font-size:12px;line-height:20px}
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
      [data-wincu-settings] .wcu-address button.wcu-small{height:24px;padding:0 8px;border-radius:6px}
      @media(max-width:640px){[data-wincu-settings] .wcu-tool-grid{grid-template-columns:1fr}[data-wincu-settings] .wcu-section{padding:8px 14px 12px}}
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
      WCU_HYPERV_DESKTOP_REQUIRED:['hypervMissingDesktop',4],WCU_HYPERV_VM_UNKNOWN:['hypervErrVmUnknown',5],WCU_HYPERV_VM_REQUIRED:['hypervVmRequired',5],WCU_HYPERV_SIGNIN_FAILED:['hypervErrSignIn',6]};
    const WINRM_ISSUES={WCU_REMOTE_UNREACHABLE:['winrmErrUnreachable',1],WCU_REMOTE_UNAVAILABLE:['winrmErrUnreachable',1],WCU_HYPERV_NODE_REQUIRED:['hypervMissingNodeRemote',2],WCU_HYPERV_DESKTOP_REQUIRED:['hypervMissingDesktopRemote',2],
      WCU_REMOTE_HOST_REQUIRED:['winrmHostRequired',3],WCU_REMOTE_TRUST:['winrmErrTrust',4],WCU_REMOTE_CLIENT:['winrmErrClient',4],
      WCU_REMOTE_SIGNIN_FAILED:['winrmErrSignIn',5],WCU_REMOTE_ACCESS_DENIED:['winrmErrAccessDenied',5]};
    const VBOX_ISSUES={WCU_VBOX_SERVICE_BUSY:['vboxServiceBusy'],WCU_VBOX_VM_REQUIRED:['vboxChoose'],WCU_VBOX_ADDITIONS:['vboxAdditions'],WCU_VBOX_NOT_RUNNING:['vboxNotRunning'],WCU_VBOX_SIGNIN:['vboxSignIn'],WCU_HYPERV_DESKTOP_REQUIRED:['vboxDesktop'],WCU_HYPERV_NODE_REQUIRED:['vboxNode'],WCU_VBOX_VERSION:['vboxMissing'],WCU_VBOX_UNAVAILABLE:['vboxMissing']};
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
    // The per-chat switch (#116): hidden, or shown with new chats on or off.
    const CHAT_CHOICES=[['hidden','chatHidden'],['on','chatStartsOn'],['off','chatStartsOff']];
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
    function CopyLink({text,label,t,...props}){
      const [done,setDone]=React.useState(false);
      React.useEffect(()=>{if(!done)return;const timer=setTimeout(()=>setDone(false),1500);return ()=>clearTimeout(timer);},[done]);
      const copy=async()=>{
        let ok=true;
        try{await navigator.clipboard.writeText(text);}
        catch{const area=document.createElement('textarea');area.value=text;area.setAttribute('readonly','');area.style.position='fixed';area.style.opacity='0';document.body.appendChild(area);area.select();ok=document.execCommand('copy');area.remove();}
        setDone(ok);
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
    const EXTENSION_BROWSERS={edge:'Edge',chrome:'Chrome',brave:'Brave',chromium:'Chromium'};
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
    // Self-learning & saved workflows (已学到的内容): unified summary line and
    // expandable manager for app notes and saved workflows.
    const EXPERIENCE_ROUTE='/dsh-computer-use-win/api/experience';
    function Learned({t,mode}){
      const [data,setData]=React.useState(null);
      const [open,setOpen]=React.useState(false);
      const [message,setMessage]=React.useState('');
      const [busy,setBusy]=React.useState(false);
      const [editingWf,setEditingWf]=React.useState(null);
      const [deletingWf,setDeletingWf]=React.useState(null);
      const [aliasDraft,setAliasDraft]=React.useState('');
      const [wfError,setWfError]=React.useState(null);
      // An older plugin half without the route answers 404: the line stays away.
      const load=React.useCallback(()=>requestJson(EXPERIENCE_ROUTE,{headers:{'x-wcu-request':'1'},timeoutMs:10000}).then(({ok,data})=>setData(ok&&data?.ok?data:null)).catch(()=>setData(null)),[]);
      React.useEffect(()=>{void load();},[load,mode]);
      React.useEffect(()=>{if(!data?.reviewing)return undefined;const timer=setInterval(()=>{void load();},3000);return ()=>clearInterval(timer);},[data?.reviewing,load]);
      if(!data)return null;
      const apps=data.apps??[],total=data.notes??0,workflows=Array.isArray(data.workflows)?data.workflows:[],wfTotal=workflows.length;
      const hasAny=total>0||wfTotal>0;
      if(mode==='off'&&!hasAny)return null;
      const post=async body=>{
        setBusy(true);setWfError(null);
        try{const {ok,status:code,data:result}=await requestJson(EXPERIENCE_ROUTE,{method:'POST',body,headers:{'x-wcu-request':'1'},timeoutMs:15000});await load();return ok&&result?.ok!==false?{ok:true,result}:{ok:false,status:code,error:result?.error};}
        catch{return {ok:false,status:0,error:'NETWORK_ERROR'};}finally{setBusy(false);}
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
        if(body.op==='workflow-delete')setDeletingWf(null);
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
      return h('div',{className:'wcu-learned','data-wincu-learned':true},
        h('div',{className:'wcu-learned-line'},
          h('span',{'data-wincu-learned-count':total},countText),
          hasAny&&!open&&h('button',{type:'button','data-wincu-learned-view':true,onClick:()=>setOpen(true)},t('learnedView')),
          mode==='auto'&&h('button',{type:'button','data-wincu-learned-review':true,disabled:busy||data.reviewing||!data.pending,title:data.pending?fill(t('learnedPending'),{count:data.pending}):t('learnedReviewNothing'),onClick:()=>{void review();}},t('learnedReview')),
          status&&h('span',{role:'status','data-wincu-learned-status':true},status)),
        mode==='off'&&total>0&&h('p',{className:'wcu-hint','data-wincu-learned-off':true},t('learnedOffNote')),
        open&&hasAny&&h('div',{className:'wcu-notes','data-wincu-notes':true},
          h('div',{className:'wcu-notes-head'},h('strong',null,wfTotal>0?t('learnedTitleAll'):t('learnedTitle')),
            h('button',{type:'button',className:'wcu-fold','data-wincu-notes-fold':true,onClick:()=>{setOpen(false);setEditingWf(null);setDeletingWf(null);setWfError(null);}},t('compactNote'))),
          apps.length>0&&apps.map(app=>h('section',{key:app.key},h('h4',null,app.label),
            h('ul',null,...app.notes.map(note=>h('li',{key:note.id,'data-off':note.off?true:undefined,'data-wincu-note':note.id},
              h('span',null,note.kind==='avoid'&&h('span',{className:'wcu-tag'},t('noteAvoid')),note.text,
                h('small',null,[t(note.source==='auto'?'noteAuto':'noteUser'),note.shown?fill(t('noteStats'),{shown:note.shown,wins:note.wins}):'',note.off?t('noteOff'):''].filter(Boolean).join(' · '))),
              note.off&&h('button',{type:'button',disabled:busy,'data-wincu-note-on':note.id,onClick:()=>{void post({op:'switch',key:app.key,id:note.id,off:false});}},t('noteEnable')),
              h('button',{type:'button',disabled:busy,'data-wincu-note-delete':note.id,onClick:()=>{void post({op:'delete',key:app.key,id:note.id});}},t('noteDelete'))))))),
          wfTotal>0&&h('div',{className:'wcu-workflows','data-wincu-workflows':true,'data-divided':apps.length>0?true:undefined},
            h('h4',null,t('learnedWorkflowsHeading')),
            ...workflows.map(wf=>{
              const editing=editingWf?.name===wf.name;
              const confirmingDelete=deletingWf?.name===wf.name;
              const rowError=wfError?.name===wf.name?wfError.text:'';
              const wfGuard={revision:String(wf.revision??''),digest:String(wf.digest??'')};
              const targetText=wf.appLabel||wf.origin||t(wf.version===2?'workflowBrowserTarget':'workflowDesktopTarget');
              const metaParts=[targetText,fill(t('workflowSteps'),{steps:wf.stepCount??0}),wf.aliases?.length?fill(t('workflowAliasesLabel'),{aliases:wf.aliases.join(' / ')}):''].filter(Boolean);
              return h('div',{key:wf.name,className:'wcu-wf-item','data-wincu-workflow':wf.name,'data-off':wf.disabled?true:undefined,'data-confirming':confirmingDelete?true:undefined},
                h('div',{className:'wcu-wf-body'},
                  h('div',{className:'wcu-wf-head'},
                    h('span',{className:'wcu-tag'},t('workflowTag')),
                    h('span',{className:'wcu-wf-name'},wf.name),
                    wf.needsRecheck&&h('span',{className:'wcu-tag','data-tone':'warn','data-wincu-workflow-recheck-badge':wf.name},t('workflowRecheckTag')),
                    wf.disabled&&h('span',{className:'wcu-tag'},t('workflowDisabledTag'))),
                  h('span',{className:'wcu-wf-meta'},metaParts.join(' · '))),
                editing
                  ?h('div',{className:'wcu-wf-alias-edit','data-wincu-workflow-alias-editor':wf.name},
                    h('input',{type:'text',value:aliasDraft,disabled:busy,placeholder:t('workflowAliasPlaceholder'),onChange:e=>setAliasDraft(e.target.value),onKeyDown:e=>{if(e.key==='Enter'){e.preventDefault();void saveAliases(editingWf);}else if(e.key==='Escape'){setEditingWf(null);setWfError(null);}}}),
                    h('button',{type:'button',disabled:busy,'data-wincu-workflow-alias-save':wf.name,onClick:()=>{void saveAliases(editingWf);}},t('workflowAliasSave')),
                    h('button',{type:'button',disabled:busy,'data-wincu-workflow-alias-cancel':wf.name,onClick:()=>{setEditingWf(null);setWfError(null);}},t('workflowAliasCancel')))
                  :confirmingDelete
                    ?h('div',{className:'wcu-wf-actions','data-wincu-workflow-delete-confirm':wf.name},
                      h('span',{className:'wcu-wf-confirm-label'},t('workflowDeletePrompt')),
                      h('button',{type:'button',disabled:busy,'data-tone':'error','data-wincu-workflow-delete-yes':wf.name,onClick:()=>{void runWfAction({op:'workflow-delete',name:deletingWf.name,revision:deletingWf.revision,digest:deletingWf.digest});}},t('workflowDeleteConfirm')),
                      h('button',{type:'button',disabled:busy,'data-wincu-workflow-delete-no':wf.name,onClick:()=>{setDeletingWf(null);setWfError(null);}},t('workflowAliasCancel')))
                    :h('div',{className:'wcu-wf-actions'},
                      h('button',{type:'button',disabled:busy,'data-wincu-workflow-alias':wf.name,onClick:()=>{setDeletingWf(null);setEditingWf({name:wf.name,...wfGuard});setAliasDraft((wf.aliases??[]).join(', '));setWfError(null);}},t('workflowEditAlias')),
                      wf.needsRecheck&&h('button',{type:'button',disabled:busy,'data-wincu-workflow-recheck':wf.name,onClick:()=>{void runWfAction({op:'workflow-recheck',name:wf.name,...wfGuard});}},t('workflowMarkChecked')),
                      h('button',{type:'button',disabled:busy,'data-wincu-workflow-toggle':wf.name,onClick:()=>{void runWfAction({op:'workflow-switch',name:wf.name,disabled:!wf.disabled,...wfGuard});}},t(wf.disabled?'workflowEnable':'workflowDisable')),
                      h('button',{type:'button',disabled:busy,'data-wincu-workflow-delete':wf.name,onClick:()=>{setEditingWf(null);setDeletingWf({name:wf.name,...wfGuard});setWfError(null);}},t('workflowDelete'))),
                rowError&&h('p',{className:'wcu-wf-err','data-tone':'error',role:'status','data-wincu-workflow-error':wf.name},rowError));
            }))));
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
      // On: the page is read and filled directly; the tab icon turns into DSH's
      // badge and a small DSH pointer marks the spot. Off: your pointer does it.
      browserFirst:on=>drawing(box('a-win',8,7,96,56,5),h('path',{className:'a-bar',d:'M8 12a5 5 0 0 1 5-5h86a5 5 0 0 1 5 5v6H8z'}),h('path',{className:'a-sep',d:'M8 18h96'}),
        ...(on?[box('a-acc',12,9.2,6.6,6.6,1.8)]:[h('circle',{className:'a-ink2',cx:14,cy:12.5,r:1.4}),h('circle',{className:'a-ink2',cx:18.5,cy:12.5,r:1.4}),h('circle',{className:'a-ink2',cx:23,cy:12.5,r:1.4})]),box('a-win',29,10,52,5,2.5),
        box(on?'a-win a-edge':'a-win a-frame',18,25,52,10,3),box('a-ink2',22,29,22,2,1),box(on?'a-acc':'a-ink2',73,25,21,10,3),
        box('a-ink',18,41,64,2.6,1.3),box('a-ink',18,47,50,2.6,1.3),box('a-ink',18,53,38,2.6,1.3),box('a-frame',8,7,96,56,5),
        ...(on?[h('path',{className:'a-caret',d:'M46.5 27.5v5'}),dshArrow(83,29)]:[arrow(80,29)])),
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
      compact:on=>drawing(...monitor(),...(on?[box('a-win',66,9,31,34,2.5),h('path',{className:'a-bar',d:'M66 11.5a2.5 2.5 0 0 1 2.5-2.5h26a2.5 2.5 0 0 1 2.5 2.5V14H66z'}),box('a-text',70,19,19,1.8,.9),box('a-text',70,24,22,1.8,.9),box('a-text',70,29,15,1.8,.9),box('a-frame',66,9,31,34,2.5),dshArrow(36,24)]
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
      // The per-chat switch: a pill beside the message box; grey where new
      // chats start with it off (#116).
      chatSwitch:(on,startsOff)=>drawing(box('a-desk',8,13,96,44,9),box('a-ink',17,21,56,4,2),...(on?[box(startsOff?'a-win':'a-win a-edge',16,37,50,13,6.5),...(startsOff?[box('a-frame',16,37,50,13,6.5)]:[]),box(startsOff?'a-ink2':'a-acc',21.5,40.3,5,6.4,2.5),box('a-ink2',30,41.9,22,3.2,1.6),h('path',{className:startsOff?'a-caret-off':'a-caret',d:'M56.5 44.6l2.3-2.3 2.3 2.3'})]:[box('a-ghost',16,37,50,13,6.5)]),h('circle',{className:'a-acc',cx:94,cy:43.5,r:5.5})),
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
    const updateStore={state:{phase:'idle'},listeners:new Set(),
      set(patch){this.state={...this.state,...patch};for(const listener of [...this.listeners])listener();},
      subscribe(listener){this.listeners.add(listener);return ()=>this.listeners.delete(listener);}};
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
    // The installed version, from the plugin itself; null on a host where it
    // cannot update (no package manager from DSH, or a linked working copy).
    async function installedPackage(){
      try{
        const {status,data}=await requestJson(NPM_UPDATE_ROUTE,{timeoutMs:30000});
        return status===200&&data?.package?.source==='npm'&&versionParts(data.package.installedVersion)?data.package:null;
      }catch{return null;}
    }
    // Whether the plugin can install updates itself: DSH has to hand it a
    // package manager, and a command-line `dsh web` does not; the route then
    // answers 404. undefined when it did not answer, which settles nothing.
    async function probeInstallable(){
      try{
        const {status}=await requestJson(NPM_UPDATE_ROUTE,{timeoutMs:30000});
        return status===200?true:status===404?false:undefined;
      }catch{return undefined;}
    }
    // npm's own registry first. Where it cannot be reached, the public mirrors
    // in mainland China (Tencent Cloud, npmmirror) answer instead.
    const UPDATE_REGISTRIES=['https://registry.npmjs.org','https://mirrors.cloud.tencent.com/npm','https://registry.npmmirror.com'];
    async function latestNpmVersion(){
      for(const registry of UPDATE_REGISTRIES){
        try{
          const {status,ok,data}=await requestJson(registry+'/'+UPDATE_PACKAGE+'/latest',{timeoutMs:8000});
          if(ok)return versionParts(data?.version)?data.version:null;
          if(status!==408&&status!==429&&status<500)return null;
        }catch{}
      }
      return null;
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
    function settleUpdateCheck({found,latest,confirmation}){
      if(confirmation?.tracking)return;
      const installed=confirmation?.installed??found?.installedVersion??PLUGIN_VERSION;
      const source=found?'npm':'help';
      // A newer version already on disk is an update waiting for a restart.
      const phase=confirmation||compareVersions(installed,found?.runningVersion??PLUGIN_VERSION)>0?'updated':compareVersions(latest,installed)>0?'available':latest?'latest':'unknown';
      const success=phase==='updated';
      const restartRequired=confirmation?.restartRequired??success;
      updateStore.set({phase,source,installed,latest,failure:null,waiting:null,notice:null,stage:null,bytes:null,stoppable:false,stopping:false,checkedAt:Date.now(),restartRequired,refreshRequired:confirmation?.refreshRequired??false,dialog:confirmation?.dialog??false,runtime:found?.profile&&found.profile!=='desktop'?'web':null});
      if(restartRequired)void probeRestart();
    }
    // Checks run on their own: once per DSH start, and again when the settings
    // page opens on a result that is old or missing, and on "Check for updates".
    function checkUpdate(){
      if(updateRun||updateStore.state.phase==='updated')return Promise.resolve();
      if(updateChecking)return updateChecking;
      updateStore.set({checking:true});
      updateChecking=(async()=>{
        const [found,latest]=await Promise.all([installedPackage(),latestNpmVersion()]);
        const confirmation=await recoverUpdateConfirmation(found,latest);
        settleUpdateCheck({found,latest,confirmation});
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
      await checkUpdate();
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
        const now=await installedPackage();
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
          const now=await installedPackage();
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
      updateStore.set({phase:'updated',installed:operation.installedVersion,percent:null,stage:null,bytes:null,stoppable:false,stopping:false,restartRequired,refreshRequired:operation.outcome?.refreshRequired===true,dialog:!auto,restartFailed:false});
      if(restartRequired)await probeRestart();
    }
    // auto: started at DSH start by Auto-update (startupUpdate).
    async function startUpdate({auto=false}={}){
      const state=updateStore.state;
      if(state.source!=='npm'||state.checking||!['available','failed'].includes(state.phase))return;
      const before=state.installed,run={stop:false,wake:null,before,auto};
      updateRun=run;
      updateStore.set({phase:'updating',percent:null,failure:null,waiting:null,stage:'prepare',bytes:null,stoppable:true,stopping:false,stopLate:false,stopUnsupported:false,notice:null,restartVia:undefined});
      try{
        const [found,target]=await Promise.all([installedPackage(),latestNpmVersion()]);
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
      updateStore.set({restarting:true,restartFailed:false});
      let ok=true;
      try{
        ({ok}=await requestJson(RESTART_ROUTE,{method:'POST',body:{},headers:{'x-wcu-request':'1'},timeoutMs:15000}));
      }catch{/* A restart under way may close the connection before it replies. */}
      if(!ok){updateStore.set({restarting:false,restartFailed:true});return;}
      setTimeout(()=>{if(updateStore.state.restarting)updateStore.set({restarting:false,restartFailed:true});},restartWaitMs());
    }
    const fill=(text,values)=>String(text).replace(/\{(\w+)\}/g,(_,key)=>values[key]??'');
    const UPDATE_STALE_MS=6*60*60*1000;
    const updateResultMs=()=>Number.isFinite(globalThis.__wcuUpdateResultMs)?globalThis.__wcuUpdateResultMs:4000;
    // Left of the GitHub link, one transparent button: "Check for updates", or
    // "Update" when a newer version can be installed; a word or two while
    // either runs and after it. Versions sit in the tooltips.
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
        try{await updateChecking;await checkUpdate();}catch{}
        const phase=updateStore.state.phase;
        if(phase!=='latest'&&phase!=='unknown'){setAsked(null);return;}
        setAsked(phase);resultTimer.current=setTimeout(()=>setAsked(null),updateResultMs());
      };
      const small=(text,props)=>h('button',{type:'button',className:'wcu-small',...props},text);
      const wrap=(tone,...children)=>h('span',{className:'wcu-update','data-wincu-update':state.phase,'data-tone':tone||undefined},...children);
      if(['idle','latest','unknown'].includes(state.phase)){
        if(asked==='checking')return wrap('',h('span',{className:'wcu-spinner','aria-hidden':true}),h('span',{role:'status'},t('updateChecking')));
        if(asked)return wrap('',h('span',{role:'status','data-wincu-update-result':asked},t(asked==='latest'?'updateLatest':'updateCheckFailed')));
        return wrap('',small(t('updateCheck'),{'data-wincu-update-check':true,title:fill(t('updateCurrent'),{version:PLUGIN_VERSION}),onClick:()=>{void checkNow();}}));
      }
      if(state.phase==='available')return wrap('',state.source!=='help'
        ?small(t('updateNow'),{'data-wincu-update-now':true,disabled:state.checking,title:fill(t('updateAvailable'),{version:state.latest}),onClick:()=>{void startUpdate();}})
        :h('a',{className:'wcu-update-link',href:t('updateHelpUrl'),target:'_blank',rel:'noopener noreferrer',title:fill(t('updateAvailable'),{version:state.latest})+' · '+t('updateHow'),'data-wincu-update-help':true},t('updateNow')));
      if(state.phase==='updating')return wrap('',h('span',{className:'wcu-spinner','aria-hidden':true}),h('span',null,t('updateRunning')+(state.percent!=null?' '+state.percent+'%':'')));
      // What finishes it comes from the operation: a restart, a page reload, or
      // nothing. The dialog opens when an update the user started succeeds;
      // until DSH restarts, a button here opens it again (or, without a
      // one-click restart, the note below the title says what to do).
      if(state.phase==='updated')return h(React.Fragment,null,
        wrap('success',h('span',{title:fill(t('updateDoneTitle'),{version:state.installed})},t('updateDone')),
          state.restartRequired&&small(t(state.restarting?'updateRestartingShort':'updateRestartPending'),{'data-wincu-update-reminder':true,'data-wincu-update-restart':state.restartVia?true:undefined,disabled:state.restarting,onClick:()=>updateStore.set({dialog:true})}),
          !state.restartRequired&&state.refreshRequired&&small(t('updateRefresh'),{'data-wincu-update-refresh':true,onClick:refreshAfterUpdate})),
        state.dialog?h(UpdateDialog,{t,state}):null);
      if(state.phase==='failed'){
        const code=state.failure?.code;
        return wrap('error',h('span',null,t(code==='OPERATION_BUSY'?'updateBusy':code==='UPDATE_STATUS_UNKNOWN'?'updateUnconfirmed':'updateFailed')),
          code==='UPDATE_STATUS_UNKNOWN'?small(t('updateRecheck'),{'data-wincu-update-recheck':true,disabled:state.checking,onClick:()=>{void checkUpdate();}})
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
      const ref=React.useRef(null),ok=React.useRef(null),close=React.useRef(onClose);close.current=onClose;
      React.useEffect(()=>{
        const node=ref.current;if(!node)return;
        const closed=()=>close.current();
        node.addEventListener('close',closed);
        try{if(!node.open)node.showModal();}catch{node.setAttribute('open','');}
        ok.current?.focus({preventScroll:true});
        return ()=>node.removeEventListener('close',closed);
      },[]);
      const dismiss=()=>{const node=ref.current;if(node&&typeof node.close==='function'&&node.open)node.close();else close.current();};
      const description=[dialog.fileName&&'wcu-report-dialog-file',dialog.filePath&&'wcu-report-dialog-path',dialog.detail&&'wcu-report-dialog-detail'].filter(Boolean).join(' ');
      const [beforeLink,afterLink]=String(dialog.detail??'').split('{issueLink}');
      return h('dialog',{ref,className:'wcu-dialog','data-wincu-report-dialog':dialog.tone,'aria-labelledby':'wcu-report-dialog-text','aria-describedby':description||undefined},
        h('p',{id:'wcu-report-dialog-text'},dialog.text),
        dialog.fileName?h('p',{id:'wcu-report-dialog-file',className:'wcu-dialog-file','data-wincu-report-file':true},dialog.fileName):null,
        dialog.filePath?h('code',{id:'wcu-report-dialog-path',className:'wcu-dialog-path','data-wincu-report-path':true},dialog.filePath):null,
        dialog.detail?h('p',{id:'wcu-report-dialog-detail',className:'wcu-dialog-detail'},beforeLink,
          afterLink!==undefined?h('a',{href:REPORT_ISSUE_URL,target:'_blank',rel:'noopener noreferrer'},t('reportIssuePage')):null,afterLink):null,
        dialog.link?h('a',{href:REPORT_ISSUE_URL,target:'_blank',rel:'noopener noreferrer'},t('reportOpenIssue')):null,
        h('div',{className:'wcu-dialog-actions'},h('button',{ref:ok,type:'button',className:'wcu-small wcu-primary',onClick:dismiss},t('reportOk'))));
    }
    // After an update the user started: the new version, and the one step that
    // finishes it. A restart first says that it stops the task in progress, then
    // runs with one click where DSH allows it; elsewhere the dialog says how to
    // restart by hand.
    function dismissUpdateConfirmation(){
      const receipt=updateReceipt();
      if(receipt)updateReceipt({...receipt,dismissed:true});
      updateStore.set({dialog:false});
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
      const button=(text,props)=>h('button',{type:'button',className:'wcu-small',...props},text);
      const probing=state.restartRequired&&state.restartVia===undefined;
      const oneClick=state.restartRequired&&state.restartVia&&!state.restartFailed;
      const kind=probing?'checking':oneClick?(state.restarting?'restarting':'restart'):state.restartRequired?(state.restartFailed?'failed':'manual'):state.refreshRequired?'refresh':'done';
      const body=oneClick?t(state.restarting?'updateRestarting':'updateDialogRestart')
        :state.restartRequired?(state.restartFailed?t('updateRestartFailed')+' ':'')+t(state.runtime==='web'?'updateRestartWeb':'updateRestartDesktop')
        :t(state.refreshRequired?'updateDialogRefresh':'updateDialogReady');
      const later=()=>button(t('updateLater'),{key:'later',ref:safeButton,disabled:state.restarting,onClick:dismiss});
      const actions=probing?[later()]:oneClick?[later(),
          button(t(state.restarting?'updateRestartingShort':'updateRestartNow'),{key:'now',className:'wcu-small wcu-primary','data-wincu-update-restart-now':true,disabled:state.restarting,onClick:()=>{void restartNow();}})]
        :kind==='refresh'?[later(),button(t('updateRefresh'),{key:'refresh',className:'wcu-small wcu-primary',onClick:refreshAfterUpdate})]
        :[button(t('reportOk'),{key:'ok',ref:safeButton,className:'wcu-small wcu-primary',onClick:dismiss})];
      return h('dialog',{ref,className:'wcu-dialog',role:'dialog','aria-modal':true,'data-wincu-update-dialog':kind,'aria-labelledby':'wcu-update-dialog-title','aria-describedby':'wcu-update-dialog-body',
        onKeyDown:event=>{if(event.key==='Tab')event.stopPropagation();if(event.key==='Escape'){event.preventDefault();event.stopPropagation();if(!state.restarting)dismiss();}}},
        h('p',{id:'wcu-update-dialog-title',className:'wcu-dialog-title'},fill(t('updateDoneTitle'),{version:state.installed})),
        h('p',{id:'wcu-update-dialog-body',className:'wcu-dialog-body',role:kind==='restarting'||kind==='failed'?'status':undefined},body),
        h('div',{className:'wcu-dialog-actions'},...actions));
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
    function UpdateProgress({t,state}){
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
        state.stopUnsupported?h('p',{className:'wcu-update-progress-note','data-wincu-update-stop-unsupported':true},t('updateStopUnsupported')):null);
    }
    // The one line below the title: the progress of an update, a step it needs
    // from the user (a restart the plugin cannot run), or why it did not finish.
    function UpdateNote({t}){
      const state=React.useSyncExternalStore(listener=>updateStore.subscribe(listener),()=>updateStore.state);
      if(state.phase==='updating')return h(UpdateProgress,{t,state});
      if(state.phase==='available'&&state.notice?.kind==='stopped')return h('p',{className:'wcu-update-note','data-wincu-update-note':'stopped',role:'status'},fill(t('updateStopped'),{version:state.notice.version??PLUGIN_VERSION}));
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

    function Card({scope,t,savePatch,supportsSetting,resetSettings,userKeys,as='li',idPrefix='wincu',view,wide}) {
      if(view==='summary')return h('span',{'data-wincu-summary':true},t('pluginDescription'),' ',h('span',{style:{color:'var(--dsw-alias-label-link,#71a7ff)'}},t('openSettings')));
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
    const BROWSER_KEYS=['browserEnabled','browserFirst','browserVisible','browserApp','browserPath','browserSignIn','browserSignInMode','browserSignInMatch','browserSignInSites','browserAttachUser','browserAttachApp','browserExtension'];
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
      const rootRef=React.useRef(null),[narrow,setNarrow]=React.useState(false);
      React.useLayoutEffect(()=>{
        const element=rootRef.current;
        if(!element||typeof ResizeObserver!=='function')return;
        const check=()=>setNarrow(element.clientWidth<680);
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
      const queue=React.useRef({patch:{},note:undefined,timer:0,chain:Promise.resolve(),running:0});
      const statusTimer=React.useRef(0);
      const showStatus=(next,ms)=>{clearTimeout(statusTimer.current);setStatus(next);if(ms)statusTimer.current=setTimeout(()=>setStatus(null),ms);};
      const fail=text=>showStatus({tone:'error',text},10000);
      // Changes made close together reach DSH as one save. Saves run one after
      // another, each against the revision the one before left; a rejected
      // save is tried once more against the host's current revision.
      const flush=()=>{
        const q=queue.current;clearTimeout(q.timer);q.timer=0;
        const patch=q.patch,note=q.note;q.patch={};q.note=undefined;
        if(!Object.keys(patch).length)return q.chain;
        q.running++;
        showStatus({tone:'saving',text:t('saving')});
        q.chain=q.chain.then(async()=>{
          const sent={...patch},stored=scope.getSnapshot().value??{};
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
          if(failure)return fail(t('failed')+': '+String(failure.message||failure));
          if(q.running||Object.keys(q.patch).length)return;
          const keys=Object.keys(patch),later=keys.some(key=>BROWSER_KEYS.includes(key)||RESTART_KEYS.includes(key));
          showStatus({tone:'success',text:t(note??(keys.some(key=>BROWSER_KEYS.includes(key))?'savedBrowser':later?'savedLater':'saved'))},note||!later?2000:5000);
        });
        return q.chain;
      };
      const commit=(patch,{delay=0,note}={})=>{
        if(!writable||!Object.keys(patch).length)return;
        const q=queue.current;
        Object.assign(q.patch,patch);if(note)q.note=note;
        setPending(current=>({...current,...patch}));
        clearTimeout(q.timer);q.timer=setTimeout(flush,delay);
      };
      // Restore defaults clears what the user changed, as DSH's own 恢复默认
      // does: DSH lists those fields in the user layer, and an older host
      // compares the stored values with the defaults. The three tokens only
      // trigger a preview or a resume, so they are left alone.
      const [confirmReset,setConfirmReset]=React.useState(false);
      const layeredKeys=userKeys?.();
      const changedKeys=(layeredKeys??Object.keys(defaults).filter(key=>Object.hasOwn(state.value,key)&&!equal(state.value[key],defaults[key]))).filter(key=>!RESET_SKIP.includes(key));
      const hostReset=React.useRef(resetSettings);hostReset.current=resetSettings;
      const restoreDefaults=async()=>{
        setConfirmReset(false);
        const keys=changedKeys.slice(),q=queue.current;
        if(!keys.length||!hostReset.current)return;
        clearTimeout(q.timer);q.timer=0;q.patch={};q.note=undefined;
        await q.chain.catch(()=>{});
        setPending({});setTyped({});setHeld({});setRecording(false);
        showStatus({tone:'saving',text:t('saving')});
        try{await hostReset.current(keys);showStatus({tone:'success',text:t('resetDone')},3000);}
        catch(error){fail(t('failed')+': '+String(error?.message||error));}
      };
      // Leaving the page sends what is still waiting (the tool checklist waits briefly).
      React.useEffect(()=>()=>{clearTimeout(statusTimer.current);if(Object.keys(queue.current.patch).length)flush();},[]);
      const [recording,setRecording] = React.useState(false), [recordMessage,setRecordMessage] = React.useState('');
      const [hypervConfiguring,setHypervConfiguring] = React.useState(false), [hypervMessage,setHypervMessage] = React.useState('');
      const [vmProbes,setVmProbes] = React.useState({});
      const [vmRefresh,setVmRefresh] = React.useState(0);
      const [vision,setVision] = React.useState({phase:'idle'});
      const [browserProbe,setBrowserCheck] = React.useState({phase:'idle'});
      // #112: which browsers have the extension, read once and then every 3 s
      // while it should connect (the guide is open, or it was installed
      // before), so "connected" shows by itself once the user has loaded it;
      // every 5 s while connected, so a browser that closes shows too.
      const [extension,setExtension]=React.useState(null),[extensionGuide,setExtensionGuide]=React.useState(false),[guideBrowser,setGuideBrowser]=React.useState('');
      const [browserFallback,setBrowserFallback]=React.useState(false);
      const [storeOpening,setStoreOpening]=React.useState(false),[storeError,setStoreError]=React.useState('');
      const [extensionRetrying,setExtensionRetrying]=React.useState(false);
      // #133: per-site persistent sign-in policy & local kept-profile inspector.
      const [signInStore,setSignInStore]=React.useState(null);
      const [signInStoreError,setSignInStoreError]=React.useState(false);
      const [signInSiteInput,setSignInSiteInput]=React.useState('');
      const [signInSiteError,setSignInSiteError]=React.useState('');
      const [signInClearing,setSignInClearing]=React.useState('');
      const [signInClearConfirm,setSignInClearConfirm]=React.useState(null);
      const [signInClearNote,setSignInClearNote]=React.useState(null);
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
        if(!view.browserEnabled||view.browserApp==='firefox')return;
        void loadSignInStore();
      },[loadSignInStore,view.browserEnabled,view.browserApp,view.browserSignIn,view.browserSignInMode,view.browserSignInMatch,signInSitesKey]);
      React.useEffect(()=>{
        if(!signInStore?.applying||!view.browserEnabled||view.browserApp==='firefox')return;
        let cancelled=false,timer=0;
        const schedule=()=>{
          timer=setTimeout(()=>{
            if(cancelled)return;
            void loadSignInStore().finally(()=>{if(!cancelled)schedule();});
          },400);
        };
        schedule();
        return ()=>{cancelled=true;clearTimeout(timer);};
      },[loadSignInStore,signInStore?.applying,view.browserEnabled,view.browserApp]);
      const keptFolder=signInStore?.profileFolder || extension?.profileFolder || (extension ? '%LOCALAPPDATA%\\dsh-computer-use-win\\agent-browser' : null); // Hosts predating #117
      const extensionOn=view.browserEnabled&&view.browserExtension!==false&&supportsSetting('browserExtension');
      const extensionSeqRef=React.useRef(0);
      const extensionPostInFlightRef=React.useRef(0);
      const loadExtension=(method='GET',{poll=false}={})=>{
        if(poll&&extensionPostInFlightRef.current>0)return Promise.resolve();
        const seq=++extensionSeqRef.current;
        if(method==='POST')extensionPostInFlightRef.current++;
        return requestJson(BROWSER_EXTENSION_ROUTE,{method,...(method==='POST'?{body:{}}:{}),headers:{'x-wcu-request':'1'},timeoutMs:30000})
          .then(({status,data})=>{if(extensionSeqRef.current===seq&&status===200&&data?.ok)setExtension(data);})
          .catch(()=>{})
          .finally(()=>{if(method==='POST')extensionPostInFlightRef.current=Math.max(0,extensionPostInFlightRef.current-1);});
      };
      const extensionConnected=Boolean(extension?.browsers?.some(item=>item.connected));
      const extensionSeen=Boolean(extension?.browsers?.some(item=>item.seenAt||item.inProfile?.installed));
      React.useEffect(()=>{if(supportsSetting('browserExtension'))void loadExtension();},[extensionOn,saved.browserApp,saved.browserPath]);
      React.useEffect(()=>{
        if(!extensionOn||!(extensionGuide||extensionSeen||extensionConnected))return;
        const timer=setInterval(()=>void loadExtension('GET',{poll:true}),extensionConnected?5000:3000);
        return ()=>clearInterval(timer);
      },[extensionOn,extensionConnected,extensionGuide,extensionSeen]);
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
        if(guideConnected){setExtensionGuide(false);setBrowserFallback(false);return;}
        if(guideEntry?.installed)return;
        const nextId=pickGuideBrowser(extension.browsers);
        if(!nextId){setExtensionGuide(false);setBrowserFallback(false);setGuideBrowser('');return;}
        setStoreError('');setGuideBrowser(nextId);
        const nextEntry=extension.browsers.find(entry=>entry.id===nextId);
        const willOpenFallback=!nextEntry.store&&!nextEntry.inProfile?.installed&&!browserFallback;
        if(willOpenFallback)setBrowserFallback(true);
        if(nextEntry.inProfile?.installed||(!nextEntry.registered&&!willOpenFallback))void loadExtension('POST');
      },[extensionGuide,extension,guideBrowser,guideEntry,guideConnected,view.browserApp]);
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
      React.useEffect(()=>{
        if(!view.computerUseEnabled||view.desktopTarget!=='hyperv'){setVmProbes({});return;}
        const backend=view.vmBackend||'hyperv';
        let cancelled=false;
        requestJson('/dsh-computer-use-win/api/hyperv?backend='+encodeURIComponent(backend),{method:'GET',headers:{'x-wcu-request':'1'},timeoutMs:30000})
          .then(({data})=>{if(!cancelled&&data)setVmProbes(prev=>({...prev,[backend]:{...data,backend:data.backend||backend}}));})
          .catch(()=>{if(!cancelled&&backend==='virtualbox')setVmProbes(prev=>({...prev,[backend]:{backend,ok:false}}));});
        return ()=>{cancelled=true;};
      },[view.computerUseEnabled,view.desktopTarget,view.vmBackend,vmRefresh]);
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
        setHypervConfiguring(true);setHypervMessage('');
        const backend=saved.vmBackend||'hyperv';
        const issues=backend==='virtualbox'?VBOX_ISSUES:backend==='winrm'?WINRM_ISSUES:backend==='wsb'?WSB_ISSUES:HYPERV_ISSUES;
        const readyKey=backend==='virtualbox'?'vboxReady':backend==='winrm'?'winrmReady':backend==='wsb'?'wsbReady':'hypervReady';
        const failedKey=backend==='virtualbox'?'vboxFailed':backend==='winrm'?'winrmFailed':backend==='wsb'?'wsbFailed':'hypervFailed';
        try {
          const {status,data}=await requestJson('/dsh-computer-use-win/api/hyperv',{method:'POST',body:{},headers:{'x-wcu-request':'1'},timeoutMs:165000});
          const detail=String(data?.error||''),issue=issues[data?.ok?data.missing:detail.match(/^WCU_(?:HYPERV|REMOTE|WSB|VBOX)_[A-Z_]+/)?.[0]];
          setHypervMessage(data?.cancelled?{text:t('reportCancelledConnection')}
            :data?.ok?(issue?{text:t(issue[0]),tone:'warning',step:issue[1]}:{text:t(readyKey),tone:'success'})
            :issue?{text:t(issue[0]),tone:'error',step:issue[1],detail}
            :{text:t(failedKey)+(detail?' '+detail:status===409?' '+t('hypervBusy'):''),tone:'error'});
        } catch {setHypervMessage({text:t(failedKey),tone:'error'});}
        finally {setHypervConfiguring(false);}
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
      const toggle=(field,label,locked,checked=view[field])=>h('input',{id:idPrefix+'-'+field,type:'checkbox',role:'switch','aria-label':t(label),checked,disabled:disabled||locked||!supportsSetting(field),onChange:e=>field==='computerUseEnabled'?setComputerUse(e.target.checked):commit({[field]:e.target.checked})});
      const switchItem=(field,label,hint,art,locked,checked)=>item(h('label',{className:'wcu-art',htmlFor:idPrefix+'-'+field,'aria-hidden':true},art),
        h('div',{className:'wcu-item-head'},title(t(label),hint,{htmlFor:idPrefix+'-'+field}),toggle(field,label,locked,checked)));
      // #116: Default off counts from the moment it is chosen, so the chats
      // that exist then keep control. Default on clears that moment again.
      const chatChoice=!view.showChatControls?'hidden':view.chatDefault==='off'?'off':'on';
      const changeChat=value=>commit(value==='hidden'?{showChatControls:false}
        :value==='off'?{showChatControls:true,chatDefault:'off',chatDefaultSince:Date.now()}
        :{showChatControls:true,...(supportsSetting('chatDefault')&&(view.chatDefault==='off'||view.chatDefaultSince)?{chatDefault:'on',chatDefaultSince:0}:{})});
      const field=(label,control)=>h('div',{className:'wcu-field'},label,control);
      const pathField=(key,label,placeholder,enabled,apply,check)=>h('div',{className:'wcu-field wcu-path-field'},
        title(t(label),null,{htmlFor:idPrefix+'-'+key}),
        h('input',{className:'wcu-control wcu-path',id:idPrefix+'-'+key,type:'text',maxLength:1024,placeholder:t(placeholder),disabled:!enabled,...typedProps(key,apply)}),check);
      const select=(key,options,props={})=>h('select',{className:'wcu-control',id:idPrefix+'-'+key,value:view[key],disabled,onChange:e=>commit({[key]:e.target.value}),...props},...options.map(([value,label])=>h('option',{key:value,value},t(label))));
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
      const onPluginPage=idPrefix==='wincu-plugin';
      // #112: the extension serves the local browser lane only (bridgeConfig).
      const extensionBlocked=view.desktopTarget==='hyperv'?'extensionInVm':null;
      // inProfile is what the browser's own profile records say, read as
      // Codex does: installed and switched on reads as installed while the
      // browser is closed; installed but switched off (Edge's prompt to turn
      // off developer-mode extensions) offers the way back on. Without it, a
      // browser the extension once connected from reads as installed.
      const connectedBrowser=extension?.browsers?.find(entry=>entry.connected);
      const pendingExtensions=(extension?.browsers??[]).filter(entry=>entry.connected&&entry.updatePending);
      const enabledBrowser=extension?.browsers?.find(entry=>entry.inProfile?.enabled);
      const offBrowser=!enabledBrowser?extension?.browsers?.find(entry=>entry.inProfile?.installed):undefined;
      const seenBrowser=enabledBrowser??extension?.browsers?.find(entry=>entry.seenAt&&!entry.inProfile);
      const shownBrowser=connectedBrowser??offBrowser??seenBrowser,extensionName=id=>EXTENSION_BROWSERS[id]??id;
      const hostIssue=!extensionBlocked&&extensionOn&&!connectedBrowser?extension?.nativeHostIssue:null;
      const extensionStatus=!extensionOn&&!extensionBlocked?'extensionPaused':extension===null?'extensionChecking':!extension.available?'extensionUnavailable':connectedBrowser?'extensionConnected':hostIssue?'extensionHostUnavailable':offBrowser?'extensionDisabled':seenBrowser?'extensionSeen':'extensionMissing';
      // Install opens the guide for the browser DSH uses, else Edge, and
      // registers the host for browsers installed since DSH started. Turn
      // on opens it for the browser where the extension is switched off.
      const openExtensionGuide=prefer=>{
        const id=pickGuideBrowser(extension?.browsers,prefer,guideBrowser);
        if(!id)return;
        setStoreError('');setGuideBrowser(id);setExtensionGuide(true);
        const entry=extension.browsers.find(item=>item.id===id);
        const willOpenFallback=!entry.store&&!entry.inProfile?.installed&&!browserFallback;
        if(willOpenFallback)setBrowserFallback(true);
        if(entry.inProfile?.installed||(!entry.registered&&!willOpenFallback))void loadExtension('POST');
      };
      const storeHl=(value=>value==='zh-CN'||value==='en'?value:'')(t('extensionStoreHl'));
      const localizeStoreUrl=url=>{
        if(!url||!storeHl)return url;
        try{const u=new URL(url);u.searchParams.set('hl',storeHl);return u.toString();}catch{return url;}
      };
      const launchStore=async id=>{
        setStoreOpening(true);setStoreError('');
        try{
          const {status,data}=await requestJson(BROWSER_EXTENSION_ROUTE+'?openStore='+encodeURIComponent(id)+(storeHl?'&hl='+encodeURIComponent(storeHl):''),{method:'POST',body:{},headers:{'x-wcu-request':'1'},timeoutMs:30000});
          if(status!==200||!data?.ok)setStoreError(id);
          void loadExtension();
        }catch{setStoreError(id);}
        finally{setStoreOpening(false);}
      };
      return h(as,{'data-wincu-settings':'true',ref:rootRef,'data-narrow':narrow||undefined,'data-wide':wide||undefined},h('style',null,css),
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
            h('div',{className:'wcu-title-end'},h(UpdateInline,{t,autoCheck:view.updateCheck!==false}),h(ReportButton,{t}),noteCompact&&h('div',{className:'wcu-header-actions','data-compact':true},h('a',{href:'https://github.com/Yu-tao-Li/dsh-computer-use-win',target:'_blank',rel:'noopener noreferrer',className:'wcu-project-icon',title:t('projectTitle'),'aria-label':t('projectTitle')},linkIcon('github'),h('span',null,'GitHub')),noteToggle))),
          h(UpdateNote,{t}),
          !onPluginPage&&h('p',null,t('intro')),
          !writable&&h('p',{className:'wcu-notice',role:'status','data-tone':'error','data-wincu-readonly':true},t(available?'unavailable':'notLoaded')),
          Object.keys(defaults).some(key=>!supportsSetting(key))&&h('p',{className:'wcu-notice',role:'status','data-wincu-settings-restart':true},t('settingsRestartHint'))),
        // 1. Main switches: what DSH may operate, whether a chat can narrow
        // it, and whether a web page goes through the browser first. Each
        // tile is a picture, a name and its switch; the explanation sits
        // behind ⓘ, so the page carries no line of small print per setting.
        h('section',{className:'wcu-section','data-wincu-capabilities':true,'aria-labelledby':idPrefix+'-caps-title'},
          head(idPrefix+'-caps-title','capabilitiesTitle'),
          h('div',{className:'wcu-grid'},
            switchItem('computerUseEnabled','computerUseEnabled','computerUseEnabledHint',arts.computer(view.computerUseEnabled),false),
            switchItem('browserEnabled','browserEnabled','browserEnabledHint',arts.browserCap(view.browserEnabled),false),
            // #116: the per-chat switch and how a new chat starts, as one
            // choice on the switch's line: hidden, or shown with new chats on
            // or off.
            item(h('label',{className:'wcu-art',htmlFor:idPrefix+'-chatControls','aria-hidden':true},arts.chatSwitch(view.showChatControls,view.chatDefault==='off')),
              h('div',{className:'wcu-item-head'},title(t('showChatControls'),'showChatControlsHelp',{htmlFor:idPrefix+'-chatControls'}),
                h('select',{className:'wcu-control',id:idPrefix+'-chatControls','data-wincu-chat-default':chatChoice,value:chatChoice,disabled:disabled||!supportsSetting('showChatControls'),onChange:e=>changeChat(e.target.value)},
                  ...CHAT_CHOICES.map(([value,label])=>h('option',{key:value,value,disabled:value==='off'&&!supportsSetting('chatDefault')},t(label)))))),
            switchItem('browserFirst','browserFirst','browserFirstHint',arts.browserFirst(view.browserFirst),browserDisabled)),
          capabilityNote&&h('p',{className:'wcu-hint','data-wincu-both-disabled':true},t('bothDisabledNote'))),
        // 2. How DSH works, one row of two tiles: where it uses the desktop
        // (Low disruption, Foreground or a virtual machine) and which tools
        // load at startup. Each choice sits on its name's line at the
        // column's right edge, like a switch, and its hint explains the
        // current choice. Custom opens its tool list below the row, and the
        // virtual machine keeps its setup steps in view.
        h('section',{className:'wcu-section','data-wincu-work':true,'aria-labelledby':idPrefix+'-desktop-title'},
          head(idPrefix+'-desktop-title','workMode'),
          !view.computerUseEnabled&&h('p',{className:'wcu-hint','data-wincu-cu-disabled':true},t('computerUseDisabledNote')),
          h('div',{className:'wcu-grid'},
            item(h('label',{className:'wcu-art',htmlFor:idPrefix+'-desktopTarget','aria-hidden':true},arts.desktop(view.desktopTarget,view.vmBackend)),
              h('div',{className:'wcu-item-head'},title(t('workModeDesktop'),infoText('desktopTarget',t(desktopChoice[2])),{htmlFor:idPrefix+'-desktopTarget'}),
                h('select',{className:'wcu-control',id:idPrefix+'-desktopTarget',value:desktopChoice[0],disabled:desktopDisabled,onChange:e=>changeWork({desktopTarget:e.target.value})},
                  ...DESKTOP_OPTIONS.map(([value,label])=>h('option',{key:value,value},t(value==='hyperv'?'modeVmChoice':label)))))),
            item(h('label',{className:'wcu-art',htmlFor:idPrefix+'-toolPreset','aria-hidden':true},arts.tools(new Set(activeTools),new Set(allowedTools))),
              h('div',{className:'wcu-item-head'},title(t('toolsTitle'),infoText('toolPreset',fill(t('toolsInfoCurrent'),{info:t('toolsInfo'),preset:t(view.toolPreset),summary:fill(t(view.toolPreset+'Summary'),{count:view.toolPreset==='full'?allToolNames.length:activeTools.length})})),{htmlFor:idPrefix+'-toolPreset'}),
                h('select',{className:'wcu-control',id:idPrefix+'-toolPreset',value:view.toolPreset,disabled,onChange:e=>commit({toolPreset:e.target.value})},
                  ...['full','lazy','lite','custom'].map(preset=>h('option',{key:preset,value:preset},t(preset))))))),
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
            const result=hypervMessage&&h('span',{role:'status','data-wincu-hyperv-result':hypervMessage.tone||'info','data-tone':hypervMessage.tone,title:hypervMessage.detail||undefined},hypervMessage.text);
            const stepTone=n=>hypervMessage&&hypervMessage.step===n?hypervMessage.tone:undefined;
            return h('div',{className:'wcu-notice','data-wincu-hyperv-steps':true},
              h('div',{className:'wcu-segment wcu-vm-backends',role:'radiogroup','aria-label':t('vmBackend'),style:{marginBottom:'6px'}},
                ...[['hyperv','vmBackendHyperv'],['wsb','vmBackendWsb'],['virtualbox','vmBackendVirtualBox'],['winrm','vmBackendWinrm']].map(([value,label])=>h('label',{key:value},
                  h('input',{type:'radio',name:idPrefix+'-vmBackend',id:idPrefix+'-vmBackend-'+value,value,checked:view.vmBackend===value,disabled:desktopDisabled||!supportsSetting('vmBackend',value),onChange:()=>changeWork({vmBackend:value})}),t(label)))),
              h('p',{className:'wcu-vm-caps','data-wincu-vm-capabilities':view.vmBackend},capKeys.map(key=>t(key)).join(' · ')),
              vmHeld&&h('p',{'data-wincu-vm-held':true,'data-tone':'warning'},fill(t(view.vmBackend==='virtualbox'?'vboxPending':view.vmBackend==='winrm'?'vmPendingHost':'vmPendingName'),{mode:savedMode})),
              view.vmBackend==='hyperv'&&activeProbe?.available===false&&['home-edition','not-enabled'].includes(activeProbe.reason)&&h('p',{'data-wincu-hyperv-unavailable':activeProbe.reason,'data-tone':'warning'},
                t(activeProbe.reason==='home-edition'?'hypervHomeEdition':'hypervErrUnavailable'),' ',
                activeProbe.reason==='not-enabled'&&button('vmUseWsb',{className:'wcu-small',disabled:desktopDisabled||!supportsSetting('vmBackend','wsb'),onClick:()=>changeWork({vmBackend:'wsb'})}),
                activeProbe.reason==='not-enabled'&&' ',
                button('vmUseWinrm',{className:'wcu-small',disabled:desktopDisabled,onClick:()=>changeWork({vmBackend:'winrm'})}),' ',
                button('hypervUseQuiet',{className:'wcu-small',disabled:desktopDisabled,onClick:()=>changeWork({desktopTarget:'quiet'})})),
              wsbBanner&&h('p',{'data-wincu-hyperv-unavailable':activeProbe.reason,'data-tone':'warning'},
                t(activeProbe.reason==='home-edition'?'wsbHomeEdition':activeProbe.reason==='node-required'?'wsbErrNodeRequired':activeProbe.reason==='already-running'?'wsbErrAlreadyRunning':'wsbErrUnavailable'),
                ['home-edition','not-enabled','platform'].includes(activeProbe.reason)&&h(React.Fragment,null,' ',
                  button('vmUseWinrm',{className:'wcu-small',disabled:desktopDisabled,onClick:()=>changeWork({vmBackend:'winrm'})}),' ',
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
                    disabled:desktopDisabled||hypervConfiguring||saved.desktopTarget!=='hyperv'||saved.vmBackend!=='virtualbox'||saved.virtualboxVm!==view.virtualboxVm||!activeProbe?.machines?.some(vm=>vm.id===saved.virtualboxVm),
                    onClick:configureHyperv}),result)
                :view.vmBackend==='winrm'
                ?h('ol',null,...[1,2,3,4,5].map(n=>h('li',{key:n,'data-tone':stepTone(n)},t('winrmStep'+n),
                  n===1&&h('span',{className:'wcu-address'},h('code',null,WINRM_GUEST_COMMAND),h(CopyButton,{text:WINRM_GUEST_COMMAND,t})),
                  n===3&&h('input',{className:'wcu-control',id:idPrefix+'-remoteHost','aria-label':t('remoteHost'),placeholder:t('remoteHostExample'),type:'text',maxLength:255,disabled:desktopDisabled,...typedProps('remoteHost',()=>applyVmField('remoteHost'))}),
                  n===4&&(winrmHostCommand?h('span',{className:'wcu-address'},h('code',null,winrmHostCommand),h(CopyButton,{text:winrmHostCommand,t})):h('span',{className:'wcu-hint'},t('winrmHostRequired'))),
                  n===5&&h('div',{className:'wcu-hyperv-action'},
                    button(hypervConfiguring?'hypervConfiguring':'hypervConfigure',{className:'wcu-small',disabled:desktopDisabled||hypervConfiguring||saved.desktopTarget!=='hyperv'||saved.vmBackend!=='winrm'||!saved.remoteHost||'remoteHost' in typed,onClick:configureHyperv}),result))))
                :view.vmBackend==='wsb'
                  ?h('ol',null,...[1,2,3].map(n=>h('li',{key:n,'data-tone':stepTone(n)},t('wsbStep'+n),
                    n===3&&h('div',{className:'wcu-hyperv-action'},
                      button(hypervConfiguring?'hypervConfiguring':'wsbConfigure',{className:'wcu-small',disabled:desktopDisabled||hypervConfiguring||saved.desktopTarget!=='hyperv'||saved.vmBackend!=='wsb',onClick:configureHyperv}),result))))
                :h('ol',null,...[1,2,3,4,5,6].map(n=>h('li',{key:n,'data-tone':stepTone(n)},t('hypervStep'+n),
                  n===2&&h('span',{className:'wcu-address'},h('code',null,HYPERV_GROUP_COMMAND),h(CopyButton,{text:HYPERV_GROUP_COMMAND,t})),
                  n===5&&h('input',{className:'wcu-control',id:idPrefix+'-hypervVm','aria-label':t('hypervVm'),placeholder:t('hypervVm'),type:'text',maxLength:120,disabled:desktopDisabled,...typedProps('hypervVm',()=>applyVmField('hypervVm'))}),
                  n===6&&h('div',{className:'wcu-hyperv-action'},
                    button(hypervConfiguring?'hypervConfiguring':'hypervConfigure',{className:'wcu-small',disabled:desktopDisabled||hypervConfiguring||saved.desktopTarget!=='hyperv'||saved.vmBackend!=='hyperv'||!saved.hypervVm||'hypervVm' in typed,onClick:configureHyperv}),result)))));
          })()),
        // 3. Web pages: the two browsers DSH can use, each in its own box.
        // The connected personal browser is preferred. The dedicated browser
        // has its own profile and settings. Both boxes keep the grid aligned.
        h('section',{className:'wcu-section','data-wincu-browser-policy':true,'aria-labelledby':idPrefix+'-browser-title'},
          head(idPrefix+'-browser-title','browserTitle'),
          !view.browserEnabled&&h('p',{className:'wcu-hint','data-wincu-browser-disabled':true},t('browserDisabledNote')),
          (supportsSetting('browserExtension')||supportsSetting('browserAttachUser'))&&h('div',{className:'wcu-lane','data-wincu-personal-browser':true,role:'group','aria-labelledby':idPrefix+'-personal-title'},
            h('div',{className:'wcu-lane-head'},h('h4',{id:idPrefix+'-personal-title'},t('localBrowser')),h('span',{className:'wcu-tag','data-tone':'accent','data-wincu-recommended':true},t('extensionRecommended')),h('span',{className:'wcu-lane-note'},t('localBrowserNote'))),
            // The extension switch sits beside its connection state and action.
            supportsSetting('browserExtension')&&h('div',{className:'wcu-grid'},
              switchItem('browserExtension','browserExtension','browserExtensionHint',arts.extension(extensionOn&&!extensionBlocked),browserDisabled||Boolean(extensionBlocked),view.browserExtension!==false),
              h('div',{className:'wcu-item','data-wincu-extension-state':extensionStatus},h('div',{className:'wcu-art','aria-hidden':true},arts.extensionState(!extensionBlocked&&extensionOn&&shownBrowser?extensionName(shownBrowser.id):t('myBrowser'),!extensionBlocked&&extensionOn&&Boolean(connectedBrowser))),
                h('div',{className:'wcu-item-main'},
                  h('div',{className:'wcu-item-head wcu-action-head'},
                    extensionBlocked?h('span',{className:'wcu-item-title','data-wincu-extension-blocked':extensionBlocked},t(extensionBlocked))
                      :title(fill(t(extensionStatus),{browser:shownBrowser?extensionName(shownBrowser.id):''}),!extensionOn||hostIssue?null:connectedBrowser?'extensionConnectedHint':offBrowser?'extensionDisabledHint'
                        :enabledBrowser?infoText('extension-closed',fill(t('extensionClosedHint'),{browser:extensionName(enabledBrowser.id)}))
                        :seenBrowser?infoText('extension-seen',fill(t('extensionSeenHint'),{browser:extensionName(seenBrowser.id)})):null),
                    hostIssue&&button(extensionRetrying?'extensionChecking':'extensionRetry',{className:'wcu-compact-action','data-wincu-extension-retry':true,
                      disabled:disabled||extensionRetrying,onClick:()=>{setExtensionRetrying(true);void loadExtension('POST').finally(()=>setExtensionRetrying(false));}}),
                    !hostIssue&&!extensionBlocked&&extensionOn&&extension?.available&&extension.browsers.some(entry=>entry.installed&&!entry.connected)&&!extensionGuide&&
                      button(connectedBrowser?'extensionAddBrowserShort':offBrowser?'extensionEnable':seenBrowser?'extensionReinstall':'extensionInstall',{className:'wcu-compact-action','data-wincu-extension-install':true,
                        title:connectedBrowser?t('extensionAddBrowser'):undefined,'aria-label':connectedBrowser?t('extensionAddBrowser'):undefined,
                        disabled,onClick:()=>openExtensionGuide(connectedBrowser?undefined:(offBrowser?.id??seenBrowser?.id))}))))),
            // One line each under the tiles, not squeezed into the state tile.
            !extensionBlocked&&extension?.reason==='wsl'&&(extensionStatus==='extensionUnavailable'||extensionStatus==='extensionPaused')&&h('p',{role:'status',className:'wcu-lane-hint','data-wincu-extension-wsl':true},t('extensionWslNote')),
            hostIssue&&h('p',{role:'status',className:'wcu-lane-hint','data-wincu-extension-host-issue':hostIssue},
              t(hostIssue==='policy-blocked'?'extensionHostBlockedHint':'extensionHostFailedHint')),
            !extensionBlocked&&extensionOn&&connectedBrowser&&h('p',{className:'wcu-lane-hint','data-wincu-extension-authorization':true},t('extensionRisk1')),
            ...(!extensionBlocked&&extensionOn?pendingExtensions:[]).map(entry=>h('p',{key:entry.id,className:'wcu-lane-hint','data-wincu-extension-update':entry.id},fill(t('extensionUpdatePending'),{browser:extensionName(entry.id)}))),
            extensionOn&&!extensionBlocked&&!hostIssue&&extensionGuide&&!guideConnected&&extension?.available&&(()=>{
              const ids=extension.browsers.filter(entry=>entry.installed).map(entry=>entry.id);
              const id=ids.includes(guideBrowser)?guideBrowser:pickGuideBrowser(extension.browsers);
              if(!id)return null;
              const chromeLike=id!=='edge',entry=extension.browsers.find(item=>item.id===id);
              const enable=Boolean(entry?.inProfile?.installed&&!entry.inProfile.enabled);
              const installed=Boolean(entry?.inProfile?.enabled);
              const store=!enable&&!installed&&typeof entry?.store==='string'?localizeStoreUrl(entry.store):null;
              const canOpenStore=Boolean(store&&entry?.canOpenStore!==false);
              const otherStore=Boolean(store&&entry?.otherStore);
              const altStore=!enable&&!installed&&id==='edge'&&!otherStore&&typeof entry?.altStore==='string'?localizeStoreUrl(entry.altStore):null;
              const values={browser:extensionName(id),page:entry?.page??(chromeLike?'chrome://extensions':'edge://extensions'),
                devmode:t(chromeLike?'extDevModeChrome':'extDevModeEdge'),load:t(chromeLike?'extLoadChrome':'extLoadEdge'),folder:extension.folder,
                store:store??'',add:t(chromeLike||otherStore?'extStoreAddChrome':'extStoreAddEdge'),
                otherStoreStep:otherStore?t('extensionAllowOtherStores')+' ':''};
              const address=text=>h('span',{className:'wcu-address'},h('code',null,text),h(CopyButton,{text,t}));
              const allowTab=h('li',{key:'tab'},t('extensionRisk1'));
              const checkPopup=h('li',{key:'switch'},t('extensionCheckPopup'));
              const steps=enable?[h('li',{key:1},fill(t('extensionStep1'),values),address(values.page)),h('li',{key:2},fill(t('extensionEnableStep2'),values)),checkPopup,allowTab]
                :installed?[h('li',{key:1},fill(t('extensionConnectInstalled'),values)),checkPopup,allowTab]
                :store?[canOpenStore
                  ?h('li',{key:1},button(storeOpening?'extensionOpeningStore':'extensionOpenStore',{className:'wcu-small','data-wincu-open-extension-store':true,disabled:storeOpening||disabled,onClick:()=>{void launchStore(id);}}),
                    storeError===id&&h('p',{role:'status',className:'wcu-hint','data-wincu-store-error':true},fill(t('extensionStoreStep1'),values)),
                    otherStore&&h('p',{className:'wcu-hint'},t('extensionAllowOtherStores')))
                  :h('li',{key:1,'data-wincu-store-manual':true},fill(t('extensionStep1'),values),address(store),
                    otherStore&&h('p',{className:'wcu-hint'},t('extensionAllowOtherStores'))),
                  h('li',{key:2},fill(t('extensionStoreStep2'),values)),checkPopup,allowTab]:null;
              return h('div',{className:'wcu-notice','data-wincu-extension-guide':id,'data-wincu-extension-way':enable?'enable':installed?'connect':store?'store':'unpacked'},
                h('div',{className:'wcu-guide-head'},h('strong',null,t(enable?'extensionRepair':installed?'extensionReinstall':'extensionSetup')),
                  ids.length>1&&h('div',{className:'wcu-segment',role:'radiogroup','aria-label':t('browserApp')},...ids.map(value=>h('label',{key:value},
                    h('input',{type:'radio',name:idPrefix+'-extension-browser',value,checked:id===value,onChange:()=>{
                      setStoreError('');setGuideBrowser(value);
                      const chosen=extension.browsers.find(item=>item.id===value);
                      if(chosen&&(chosen.inProfile?.installed||!chosen.registered))void loadExtension('POST');
                    }}),extensionName(value)))),
                  h('button',{type:'button',className:'wcu-fold','data-wincu-extension-fold':true,onClick:()=>{setExtensionGuide(false);setBrowserFallback(false);}},t('compactNote'))),
                // Keep DSH's sentence ahead of the manual steps, matching the
                // VM and vision guides; the store address stays at the end.
                store&&h('details',{key:id+':prompt',className:'wcu-detail',open:true,'data-wincu-extension-online-prompt':true},
                  h('summary',{'data-wincu-collapse':t('compactNote')},t('extensionOnlinePrompt')),
                  h(AskDsh,{t,kind:'extension-store',showTitle:false,prompt:fill(t('askDshExtensionStore'),values)})),
                steps&&h('ol',{'data-wincu-extension-steps':true},...steps),
                h('p',{role:'status','data-wincu-extension-waiting':true},t('extensionWaiting')),
                h('p',{className:'wcu-hint'},t('extensionRisk2')),
                altStore&&h('p',{className:'wcu-hint','data-wincu-alt-store':true},
                  t('extensionEdgeAltStoreBefore'),
                  h('a',{href:altStore,target:'_blank',rel:'noopener noreferrer','data-wincu-extension-alt-store-link':true},t('extensionChromeStore')),
                  t('extensionEdgeAltStoreAfter')),
                store&&h('details',{key:id+':address:'+(storeError===id),open:storeError===id||undefined,className:'wcu-detail','data-wincu-store-address':true},h('summary',{'data-wincu-collapse':t('compactNote')},t('extensionStoreAddress')),h('a',{href:store,target:'_blank',rel:'noopener noreferrer','data-wincu-extension-store-link':true},t(chromeLike||otherStore?'extensionChromeStore':'extensionEdgeStore')),address(store),
                  altStore&&h('div',{'data-wincu-alt-store-address':true},h('a',{href:altStore,target:'_blank',rel:'noopener noreferrer','data-wincu-extension-alt-store-address-link':true},t('extensionChromeStore')),address(altStore))));
            })(),
            h('details',{className:'wcu-detail wcu-browser-fallback','data-wincu-browser-fallback':true,open:browserFallback,
              onToggle:event=>{
                const open=event.currentTarget.open;
                setBrowserFallback(open);
                if(open&&extensionOn&&!extensionBlocked&&extension?.available)void loadExtension('POST');
              }},
              h('summary',{'data-wincu-collapse':t('compactNote')},t('browserFallback')),
              view.browserEnabled&&view.desktopTarget!=='hyperv'&&h('div',{className:'wcu-notice'},
                extension?.reason==='wsl'&&h('p',{className:'wcu-hint','data-wincu-extension-wsl-fallback':true},t('extensionWslFallbackNote')),
                supportsSetting('browserAttachApp')&&field(h('label',{htmlFor:idPrefix+'-browserAttachApp'},t('browserAttachApp')),
                  select('browserAttachApp',[['default','browserApp_default'],['chrome','browserApp_chrome'],['edge','browserApp_edge']],{disabled:disabled||browserDisabled})),
                extensionOn&&extension?.available&&extension.folder&&(()=>{
                  const choices=extension.browsers.filter(entry=>entry.installed);
                  const chosen=view.browserAttachApp;
                  const selection=chosen&&chosen!=='default'?choices.find(entry=>entry.id===chosen):choices.find(entry=>entry.id===guideBrowser)??choices[0];
                  if(!selection)return h('p',{className:'wcu-hint'},t('extensionLocalUnavailable'));
                  const edge=selection.id==='edge';
                  const values={browser:extensionName(selection.id),page:selection.page??(edge?'edge://extensions':'chrome://extensions'),
                    devmode:t(edge?'extDevModeEdge':'extDevModeChrome'),load:t(edge?'extLoadEdge':'extLoadChrome'),folder:extension.folder};
                  const address=text=>h('span',{className:'wcu-address'},h('code',null,text),h(CopyButton,{text,t}));
                  return h('div',{'data-wincu-extension-local':true},h('strong',null,t('extensionLocalTitle')),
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
                h('select',{className:'wcu-control',id:idPrefix+'-browserApp',value:view.browserApp,disabled:disabled||browserDisabled,onChange:e=>chooseBrowserApp(e.target.value)},
                  ...['default','edge','chrome','firefox','custom'].map(app=>h('option',{key:app,value:app,disabled:app==='custom'&&!supportsSetting('browserPath')},t('browserApp_'+app)))))),
            h('div',{className:'wcu-grid'},
              switchItem('browserVisible','browserVisible','browserVisibleHint',arts.browserVisible(view.browserVisible),browserDisabled||view.browserApp==='firefox',view.browserVisible),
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
            view.browserEnabled&&view.browserApp==='firefox'&&h('p',{className:'wcu-notice','data-wincu-firefox-notice':true},t('firefoxNotice'),' ',h('a',{href:'https://github.com/Yu-tao-Li/dsh-computer-use-win/blob/main/docs/browser-bidi.md',target:'_blank',rel:'noopener noreferrer'},t('learnMore'))),
            view.browserEnabled&&view.browserApp!=='firefox'&&(()=>{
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
                    setSignInClearNote({tone:'success',text:target==='every'||!targetName?t('signInStoredClearedAll'):fill(t('signInStoredCleared'),{target:targetName})});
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
              const renderConfirmBar=(confirmKey,promptText,confirmProps,onConfirm)=>signInClearConfirm?.key===confirmKey&&h('div',{className:'wcu-signin-confirm','data-wincu-signin-confirm-bar':confirmKey,role:'alert'},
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
                signInClearNote&&h('p',{role:'status','aria-live':'polite',className:'wcu-signin-alert','data-tone':signInClearNote.tone,'data-wincu-signin-clear-status':signInClearNote.tone},signInClearNote.text));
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
                        h('p',{className:'wcu-signin-note','data-wincu-signin-list-note':true},t('signInListBehaviorNote'))),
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
            })())),
        // 4. What shows while DSH uses the mouse and keyboard, and how to stop it.
        h('section',{className:'wcu-section','data-wincu-takeover':true,'aria-labelledby':idPrefix+'-takeover-title'},
          head(idPrefix+'-takeover-title','takeoverTitle',null,
            button('preview',{className:'wcu-small','data-wincu-preview':true,disabled:indicatorSectionDisabled||(!view.indicatorEnabled&&!view.cursorIndicatorEnabled),onClick:()=>commit({previewToken:Date.now()},{note:'previewed'}),title:t('previewTitle')}),
            button('openProgress',{className:'wcu-small','data-wincu-open-progress':true,title:t('progressSync'),disabled,onClick:()=>commit({progressPreviewToken:Date.now()},{note:'progressSync'})})),
          h('div',{className:'wcu-grid'},
            switchItem('indicatorEnabled','indicator','indicatorHint',arts.indicator(view.indicatorEnabled,view.indicatorPosition==='bottom'),!view.computerUseEnabled),
            switchItem('cursorIndicatorEnabled','cursorIndicator','cursorIndicatorHint',arts.cursor(view.cursorIndicatorEnabled,idPrefix+'-spot'),!view.computerUseEnabled),
            switchItem('compactWindowEnabled','compactWindow','compactWindowHint',arts.compact(view.compactWindowEnabled),!view.computerUseEnabled),
            switchItem('progressOverlayEnabled','progressOverlay','progressOverlayHint',arts.overlay(view.progressOverlayEnabled),!view.computerUseEnabled),
            stopTile,
            item(h('label',{className:'wcu-art',htmlFor:idPrefix+'-taskListMode','aria-hidden':true},arts.taskList(view.taskListMode==='plan')),
              h('div',{className:'wcu-item-head wcu-task-mode'},title(t('taskList'),'taskListHint',{htmlFor:idPrefix+'-taskListMode'}),
                select('taskListMode',[['plan','taskListPlan'],['auto','taskListAuto']],{disabled:disabled||!supportsSetting('taskListMode')})))),
          recordMessage&&h('p',{role:'status',className:'wcu-hint'},t(recordMessage)),
          h('details',{className:'wcu-detail','data-wincu-takeover-details':true},h('summary',{'data-wincu-collapse':t('compactNote')},t('appearance')),
            h('div',{className:'wcu-fields'},
              h('div',{className:'wcu-field wcu-banner-text'},title(t('text'),null,{htmlFor:idPrefix+'-text'}),
                h('input',{className:'wcu-control wcu-text',id:idPrefix+'-text',type:'text',maxLength:settingRules.indicatorText.maxLength,disabled:indicatorDisabled,...typedProps('indicatorText',applyIndicatorText,shownIndicatorText)})),
              h('div',{className:'wcu-field','data-wincu-stop-hint':true},title(t('stopOnBanner'),'stopOnBannerHint',{htmlFor:idPrefix+'-indicatorStopHint'}),
                toggle('indicatorStopHint','stopOnBanner',!view.computerUseEnabled||!view.indicatorEnabled,view.indicatorEnabled&&view.indicatorStopHint)),
              field(title(t('position'),null,{id:idPrefix+'-position-label'}),h('div',{className:'wcu-segment',role:'radiogroup','aria-labelledby':idPrefix+'-position-label'},radio('indicatorPosition','top',t('top')),radio('indicatorPosition','bottom',t('bottom')))),
              field(title(t('delay'),'delayHint',{htmlFor:idPrefix+'-delay'}),h('div',{className:'wcu-number'},h('input',{className:'wcu-control',id:idPrefix+'-delay',type:'number',min:settingRules.indicatorIdleMs.min,max:settingRules.indicatorIdleMs.max,step:100,disabled:indicatorDisabled,...typedProps('indicatorIdleMs',()=>applyInteger('indicatorIdleMs'))}),h('span',null,t('ms')))),
              field(title(t('remoteVisible'),'remoteVisibleHint',{htmlFor:idPrefix+'-remoteIndicatorVisible'}),toggle('remoteIndicatorVisible','remoteVisible')),
              field(title(t('progressMode'),'progressModeHint',{htmlFor:idPrefix+'-progressOverlayMode'}),select('progressOverlayMode',[['source','progressModeSource'],['summary','progressModeSummary']])),
              field(title(t('progressOpacity'),null,{htmlFor:idPrefix+'-progressOverlayOpacity'}),h('div',{className:'wcu-number'},h('input',{className:'wcu-control',id:idPrefix+'-progressOverlayOpacity',type:'number',min:settingRules.progressOverlayOpacity.min,max:settingRules.progressOverlayOpacity.max,disabled,...typedProps('progressOverlayOpacity',()=>applyInteger('progressOverlayOpacity'))}))),
              // Size and place come from dragging the overlay (Adjust overlay);
              // a dragged place reads as Custom.
              field(title(t('progressPosition'),null,{htmlFor:idPrefix+'-progressOverlayPosition'}),select('progressOverlayPosition',[['top-right','progress_topRight'],['top-left','progress_topLeft'],['bottom-right','progress_bottomRight'],['bottom-left','progress_bottomLeft'],...(view.progressOverlayPosition==='custom'?[['custom','progress_custom']]:[])])),
              field(title(t('progressLocked'),'progressLockedHint',{htmlFor:idPrefix+'-progressOverlayLocked'}),toggle('progressOverlayLocked','progressLocked')),
              field(title(t('progressShortcut'),'progressShortcutHint',{htmlFor:idPrefix+'-progressLockShortcut'}),h('input',{className:'wcu-control wcu-text',id:idPrefix+'-progressLockShortcut',placeholder:'Ctrl+Alt+P',maxLength:50,disabled,...typedProps('progressLockShortcut',()=>applyLockShortcut()),onKeyDown:e=>{if(e.nativeEvent?.isComposing||e.isComposing||e.repeat)return;if(e.key==='Enter'){e.preventDefault();applyLockShortcut();return;}if(e.key==='Escape'&&'progressLockShortcut' in typed){e.preventDefault();e.stopPropagation();untype('progressLockShortcut');return;}if(['Control','Alt','Shift','Meta','OS','Escape','Tab'].includes(e.key))return;if(e.altKey||e.metaKey||(e.ctrlKey&&e.shiftKey)||/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(e.code||'')){const s=shortcutFromEvent(e);if(s){e.preventDefault();e.stopPropagation();applyLockShortcut(s);}}}}))))),
        // 5. Updates: whether the plugin looks for a new release by itself,
        // and whether it installs one when DSH starts. The second needs the
        // first, so it reads off while the first is off, and where the plugin
        // cannot install.
        h('section',{className:'wcu-section','data-wincu-updates':true,'aria-labelledby':idPrefix+'-updates-title'},
          head(idPrefix+'-updates-title','updatesTitle'),
          h('div',{className:'wcu-grid'},
            switchItem('updateCheck','autoCheck','autoCheckHint',arts.updateCheck(view.updateCheck),false),
            switchItem('autoUpdate','autoUpdate',installable?'autoUpdateHint':'autoUpdateManualHint',arts.autoUpdate(view.updateCheck&&view.autoUpdate&&installable),!view.updateCheck||!installable,view.updateCheck&&view.autoUpdate&&installable))),
        // 6. Advanced, last and open like the other cards: local icon
        // recognition beside saved workflows (#114), whose tile copies an
        // example sentence to send to DSH.
        h('section',{className:'wcu-section','data-wincu-advanced-section':true,'aria-labelledby':idPrefix+'-advanced-title'},
          head(idPrefix+'-advanced-title','advancedTitle'),
          h('div',{className:'wcu-grid'},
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
            h(VisionSetup,{t}))),
        // 7. Restore defaults, at the bottom right; it asks once before it clears.
        h('div',{className:'wcu-reset-row','data-wincu-reset-row':true},
          confirmReset?[
            h('span',{key:'question'},t('resetConfirm')),
            h('button',{key:'yes',type:'button','data-wincu-reset-confirm':true,disabled:!writable,onClick:()=>{void restoreDefaults();}},t('resetConfirmYes')),
            h('button',{key:'no',type:'button','data-wincu-reset-cancel':true,autoFocus:true,onClick:()=>setConfirmReset(false),onKeyDown:e=>{if(e.key==='Escape')setConfirmReset(false);}},t('resetCancel'))]
          :h('button',{type:'button','data-wincu-reset':true,disabled:!writable||!changedKeys.length,title:t(changedKeys.length?'resetDefaultsTitle':'resetNothing'),onClick:()=>setConfirmReset(true)},t('resetDefaults'))),
        status&&h('div',{className:'wcu-toast',role:'status','aria-live':'polite','data-tone':status.tone==='saving'?undefined:status.tone,'data-wincu-status':status.tone,onClick:()=>{if(status.tone!=='saving')showStatus(null);}},
          status.tone==='saving'&&h('span',{className:'wcu-spinner','aria-hidden':true}),h('span',null,status.text)));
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
    function receipt(message){
      for(const part of toolResult(message).content)if(part.type==='text'&&typeof part.text==='string')try{return JSON.parse(part.text);}catch{}
      return {};
    }
    const resultStatus=message=>{
      const result=toolResult(message);
      if(result.isError)return result.content.some(part=>part.type==='text'&&/COMPUTER_USE_STOPPED_(?:BY_USER|IN_DSH)/.test(part.text))?'stopped':'failed';
      return receipt(message).verification==='unconfirmed'?'unconfirmed':'completed';
    };
    const mouseIcon=()=>h('svg',{viewBox:'0 0 24 24',width:17,height:17,fill:'none',stroke:'currentColor',strokeWidth:1.7,'aria-hidden':true,style:{verticalAlign:'middle',flexShrink:0}},h('rect',{x:6,y:2,width:12,height:20,rx:6}),h('path',{d:'M12 2v7M6 10h12'}));
    const activityCss=`.wcu-activity{color:var(--dsw-alias-label-secondary,inherit);font-size:13px;line-height:1.6;margin:7px 0}.wcu-activity>summary{cursor:pointer;display:flex;align-items:center;gap:8px;list-style:none}.wcu-activity>summary::-webkit-details-marker{display:none}.wcu-activity .wcu-activity-label{color:var(--dsw-alias-label-primary,inherit)}.wcu-activity .wcu-activity-state{font-size:12px;opacity:.72;margin-left:4px}.wcu-activity[open]{padding-bottom:8px}.wcu-activity ol{margin:10px 0 4px 22px;padding-left:16px}.wcu-activity li{padding:3px 0}.wcu-activity pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;max-height:240px;overflow:auto}.wcu-activity .wcu-activity-note{font-size:12px;opacity:.75}.wcu-activity button{color:inherit;background:transparent;border:1px solid var(--dsw-alias-border-l2,#8885);border-radius:6px;padding:3px 8px;cursor:pointer}`;
    function actionText(call,t){
      const args=objectArgs(call.args),action=shortTool(call.name);
      let label=t(actionKeys[action]||'seriesTitle');
      if(['activate_window','close_window','move_window'].includes(action)&&args.windowTitle)label+=fill(t('activityQuotedValue'),{value:String(args.windowTitle).slice(0,90)});
      if(action==='find'&&args.query)label+=fill(t('activityQuotedValue'),{value:String(args.query).slice(0,60)});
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
      const actions=[...new Set(calls.filter(c=>c.status==='completed').map(c=>actionText(c,t)))];
      return actions.slice(-3).join(t('and'))||t('seriesTitle');
    }
    function activityBody(call,renderFactorySlot,loadImage,openFile,t){
      const data=receipt(call.message),images=toolResult(call.message).content.filter(x=>x.type==='image'&&x.attachment);
      // Modern DSH receives a file receipt instead of storing raw MCP images
      // in its session. Open our PNG through DSH's file viewer on demand.
      const png=data.screenshot?.path;
      const hasScreenshot=data.screenshot?.delivery==='file'&&typeof png==='string'&&
        /^(?:[a-z]:[\\/]|\/(?![\\/]))[^\0\r\n]*[\\/](?:windows-computer-use-[0-9a-f]{32}|dsh-wcu-(?:browser|isolated)-screenshots[\\/][0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.png$/i.test(png);
      return h(React.Fragment,null,
        ['sent','dispatched'].includes(data.verification)&&h('div',{className:'wcu-activity-note'},t('sentOnly')),
        call.status==='unconfirmed'&&h('div',{className:'wcu-activity-note',role:'status'},t('stepUnconfirmed')),
        ['failed','stopped'].includes(call.status)&&h('div',{role:'status'},t(call.status==='stopped'?'stoppedAction':'stepError')),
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
    const quoted=(value,limit)=>{const text=String(value??'').replace(/\s+/g,' ').trim();return text?'「'+(text.length>limit?text.slice(0,limit)+'…':text)+'」':'';};
    function stepLabel(call,t){
      const args=objectArgs(call.args),action=shortTool(call.name),data=receipt(call.message);
      let label=t(stepKeys[action]||'seriesTitle');
      if(['activate_window','close_window','move_window'].includes(action))label+=quoted(args.windowTitle,40);
      else if(action==='find')label+=quoted(args.query,40);
      else if(['click','double_click','invoke','focus','set_value'].includes(action))label+=quoted(data.element?.name,30);
      else if(action==='keypress'&&Array.isArray(args.keys))label+=' '+args.keys.map(String).join('+').slice(0,40);
      else if(action==='launch_app'&&args.target)label+=quoted(String(args.target).split(/[\\/]/).pop().replace(/\.(?:exe|lnk|com)$/i,''),40);
      return label;
    }
    // Groups for a turn without a plan: calls in a row of the same kind.
    const stepGroups={snapshot:'look',screenshot:'look',accessibility_tree:'look',list_windows:'look',find:'look',element_info:'look',ocr:'look',activate_window:'window',close_window:'window',move_window:'window',launch_app:'window',click:'input',double_click:'input',move:'input',drag:'input',type_text:'input',keypress:'input',focus:'input',invoke:'input',set_value:'input',scroll:'scroll',wait:'check',wait_for:'check',batch:'batch'};
    const groupVerbs={click:'step_click',double_click:'step_doubleClick',move:'step_move',drag:'step_drag',type_text:'step_type',keypress:'step_keys',focus:'step_focus',invoke:'step_invoke',set_value:'step_value'};
    // The plan DeepSeek gave (the latest one wins) and each call's task: its
    // own task argument, or else the one before it.
    function taskPlan(calls){
      let plan=null,task=1;
      const tasks=calls.map(call=>{
        const args=objectArgs(call.args);
        if(Array.isArray(args.plan)){const items=args.plan.map(item=>String(item??'').replace(/\s+/g,' ').trim()).filter(Boolean).slice(0,8);if(items.length)plan=items;}
        if(Number.isInteger(args.task)&&args.task>=1)task=args.task;
        return task;
      });
      return plan&&{plan,tasks};
    }
    // The last call's name under the running task: repeats are counted, a
    // failed call is marked.
    function currentStep(calls,t){
      const last=calls[calls.length-1];
      if(!last)return null;
      const label=stepLabel(last,t);let count=1;
      for(let i=calls.length-2;i>=0&&calls[i].status==='completed'&&stepLabel(calls[i],t)===label;i--)count++;
      const status=taskStatus(last);
      return {label:label+(count>1?' ×'+count:''),failed:status==='failed',unconfirmed:status==='unconfirmed'};
    }
    const taskStatus=call=>!call?'todo':call.status==='stopped'?'failed':call.status;
    function taskRows(state,t){
      const calls=state.calls,step=currentStep(calls,t),planned=taskPlan(calls);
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
    const tasksCss=`.wcu-tasks{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));border-radius:12px;padding:6px 14px;margin:8px 0;max-width:560px;font-size:14px;line-height:22px;color:var(--dsw-alias-label-secondary,#6b7079)}.wcu-tasks ol{list-style:none;margin:0;padding:0}.wcu-tasks li{display:grid;grid-template-columns:16px minmax(0,1fr);column-gap:10px;align-items:center;margin:0;padding:5px 0;animation:wcu-task-in .3s ease-out}.wcu-tasks li>span{overflow-wrap:anywhere}.wcu-tasks li[data-task=completed]>span,.wcu-tasks li[data-task=todo]>span{color:var(--dsw-alias-label-tertiary,#8b9099)}.wcu-tasks li[data-task=failed]>span,.wcu-tasks li[data-task=failed] svg{color:var(--dsw-alias-state-error-primary,#c65050)}.wcu-tasks li[data-task=working]>span{color:var(--dsw-alias-label-primary,#1f2329);font-weight:600}.wcu-tasks svg{display:block;width:16px;height:16px;color:var(--dsw-alias-label-tertiary,#8b9099)}.wcu-tasks li[data-task=working] svg{color:var(--dsw-alias-label-secondary,#6b7079);animation:wcu-spin 1s linear infinite}.wcu-tasks .wcu-task-mark{stroke:var(--dsw-alias-bg-base,#fff)}.wcu-tasks .wcu-task-step{grid-column:2;font-size:12.5px;line-height:18px;color:var(--dsw-alias-label-tertiary,#8b9099);overflow-wrap:anywhere}.wcu-tasks .wcu-task-failed{margin-left:6px;color:var(--dsw-alias-label-warning,#c9822f)}@keyframes wcu-spin{to{transform:rotate(360deg)}}@keyframes wcu-task-in{from{opacity:0;transform:translateY(4px)}}@media (prefers-reduced-motion:reduce){.wcu-tasks li,.wcu-tasks svg{animation:none!important}}`;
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
    function TaskCard({node,t}){
      if(!node?.data||node.visibility==='hidden'||node.data.ended||!node.data.calls?.length)return null;
      const rows=taskRows(node.data,t),visibleCount=5;
      const hidden=rows.length>6&&rows.slice(0,-visibleCount).every(row=>row.status==='completed')?rows.length-visibleCount:0;
      return h('div',{className:'wcu-tasks','data-wincu-tasks':true},h('style',null,tasksCss),
        h('ol',null,
          hidden>0&&h('li',{key:'earlier','data-task':'completed'},taskIcon('completed'),h('span',null,t('stepsEarlier').replace('{count}',String(hidden)))),
          ...rows.slice(hidden).map(row=>h('li',{key:row.key,'data-task':row.status},taskIcon(row.status,t),h('span',null,row.label),
            row.step&&h('div',{className:'wcu-task-step'},row.step.label,(row.step.failed||row.step.unconfirmed)&&h('span',{className:'wcu-task-failed'},t(row.step.failed?'stepFailed':'stepUnconfirmed')))))));
    }
    function reduceSeries(state,event){
      const data=event.data||{};
      if(event.type==='tool/call'&&desktopTool(data.name))return {...state,calls:[...state.calls,{id:data.callId,name:data.name,args:data.arguments,seq:event.seq,status:'working'}]};
      if(event.type==='tool/result'){
        const result=toolResult(data.message),id=result.id??data.callId;
        // A first call without a plan was refused before it ran; the model
        // repeats it with one, so it is no step of its own.
        if(result.isError&&result.content.some(part=>part.type==='text'&&/PLAN_REQUIRED:/.test(part.text)))return {...state,calls:state.calls.filter(call=>call.id!==id)};
        return {...state,calls:state.calls.map(call=>id!==undefined&&call.id===id?{...call,message:data.message,status:resultStatus(data.message)}:call)};
      }
      if(event.type==='turn/end')return {...state,ended:true,reason:data.reason?.kind||'completed'};
      return state;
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
      start:(_context,match)=>reduceSeries({calls:[],seq:match.event.seq,ended:false},match.event),
      update:(context,match)=>reduceSeries(context.state,match.event),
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
      start:(_context,match)=>({...reduceSeries({calls:[],seq:match.event.seq,ended:false},match.event),tail:match.event.seq}),
      update:(context,match)=>{
        const state=context.state,event=match.event;
        if(['tool/call','tool/result','turn/end'].includes(event.type))return {...reduceSeries(state,event),tail:Math.max(state.tail??0,event.seq??0)};
        // Streamed text moves the anchor only while the card shows.
        return !state.ended&&state.calls.length&&event.seq>(state.tail??0)?{...state,tail:event.seq}:state;
      },
      buildViewNode:context=>{const state=context.state;return !state||state.ended||!state.calls.length?hideMaterialized(context):{key:context.key,kind:'wincu-tasks',id:context.id,target:'chat',anchorSeq:state.tail+0.5,location:context.start?.location??{kind:'unresolved'},visibility:'visible',groupTree:'turn',data:state};}
    };
    function SeriesRow({node,t,renderFactorySlot,loadImage,openFile}){
      if(!node?.data||node.visibility==='hidden'||!node.data.calls?.length)return null;
      const state=node.data;
      const status=state.reason==='aborted'||state.calls.some(c=>c.status==='stopped')?'stoppedAction'
        :state.reason==='error'||state.calls.some(c=>c.status==='failed'||c.status==='working')?'failedAction'
        :state.calls.some(c=>c.status==='unconfirmed')?'stepUnconfirmed':'completed';
      return h('details',{className:'wcu-activity','data-wincu-series':true},h('style',null,activityCss),h('summary',null,mouseIcon(),h('span',{className:'wcu-activity-label'},seriesText(state.calls,t)),h('span',{className:'wcu-activity-state'},t(status)+' · '+state.calls.length+' '+t('seriesCount'))),h('ol',null,...state.calls.map(call=>h('li',{key:call.id},actionText(call,t),activityBody(call,renderFactorySlot,loadImage,openFile,t)))));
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
      let globalCaps={initialized:false,computerUseEnabled:true,browserEnabled:true,showChatControls:false,chatDefault:'on',chatDefaultSince:0};
      return {
        subscribe:fn=>{globalCapsListeners.add(fn);return ()=>globalCapsListeners.delete(fn);},
        getSnapshot:()=>globalCaps,
        update:value=>{
          if(!value||typeof value!=='object')return;
          const cu=value.computerUseEnabled!==false,br=value.browserEnabled!==false;
          const showChatControls=value.showChatControls===true;
          // #116: how a chat without its own choice starts.
          const chatDefault=value.chatDefault==='off'?'off':'on',chatDefaultSince=Number.isSafeInteger(value.chatDefaultSince)?value.chatDefaultSince:0;
          if(globalCaps.initialized&&cu===globalCaps.computerUseEnabled&&br===globalCaps.browserEnabled&&showChatControls===globalCaps.showChatControls&&chatDefault===globalCaps.chatDefault&&chatDefaultSince===globalCaps.chatDefaultSince)return;
          globalCaps={initialized:true,computerUseEnabled:cu,browserEnabled:br,showChatControls,chatDefault,chatDefaultSince};
          for(const fn of globalCapsListeners)fn();
        }
      };
    }
    const composerCss=`.wcu-composer{position:relative;display:inline-flex;align-items:center;font-family:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei',sans-serif)}.wcu-composer-pill{display:inline-flex;align-items:center;height:28px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.24));background:transparent;color:var(--dsw-alias-label-secondary,#61666b);overflow:hidden;transition:background .15s,border-color .15s,color .15s}.wcu-composer-pill[data-active=true]{background:var(--dsw-alias-state-business-tertiary,rgba(65,118,230,.12));border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 36%,transparent);color:var(--dsw-alias-state-business-primary,#4176e6)}.wcu-composer-toggle,.wcu-composer-chevron{display:inline-flex;align-items:center;gap:5px;height:100%;border:0;background:transparent;color:inherit;font:500 13px/20px inherit;cursor:pointer;white-space:nowrap}.wcu-composer-toggle{padding:0 8px 0 10px}.wcu-composer-chevron{padding:0 7px 0 4px;border-left:1px solid color-mix(in srgb,currentColor 18%,transparent)}.wcu-composer-toggle:hover:enabled,.wcu-composer-chevron:hover:enabled{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1))}.wcu-composer-toggle:disabled,.wcu-composer-chevron:disabled{opacity:.5;cursor:not-allowed}.wcu-composer-toggle svg{width:14px;height:14px;flex:none;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}.wcu-composer-chevron svg{width:12px;height:12px;flex:none;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}.wcu-composer-menu{position:absolute;left:0;bottom:calc(100% + 6px);min-width:210px;padding:4px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.28));border-radius:10px;background:var(--dsw-specific-menu,var(--dsw-alias-bg-layer-1,Canvas));color:var(--dsw-alias-label-primary,CanvasText);box-shadow:0 8px 24px rgba(0,0,0,.16);z-index:40}.wcu-composer-menu-item{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;padding:7px 10px;border:0;border-radius:7px;background:transparent;color:inherit;font:13px/18px inherit;text-align:left;cursor:pointer}.wcu-composer-menu-item:hover:enabled{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1))}.wcu-composer-menu-item:disabled{opacity:.5;cursor:not-allowed}.wcu-composer-check{display:inline-flex;align-items:center;gap:8px}.wcu-composer-badge{font-size:11px;color:var(--dsw-alias-label-tertiary,#81858c)}.wcu-composer-error{position:absolute;left:0;bottom:calc(100% + 6px);padding:4px 8px;border-radius:6px;background:var(--dsw-alias-bg-layer-1,Canvas);border:1px solid var(--dsw-alias-state-error-primary,#c93b3b);color:var(--dsw-alias-state-error-primary,#c93b3b);font-size:12px;white-space:nowrap;z-index:40}@container (width <= 460px){.wcu-composer-label{display:none}.wcu-composer-toggle{padding:0 8px}}`;
    // A /wincu row in the conversation (the switch beside the message box runs
    // /wincu). The plugin writes its status in DSH's language, and earlier
    // builds wrote English; the row reads either back and shows one short line
    // in the page's language, so a later change of language reaches old rows too.
    const commandCss=`.wcu-command{display:flex;align-items:center;gap:6px;min-width:0;min-height:28px;padding:2px 0;color:var(--dsw-alias-label-secondary,#61666b);font:13px/20px var(--dsw-font-family,-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei',sans-serif)}.wcu-command svg{width:15px;height:15px}.wcu-command-title{flex:none;color:var(--dsw-alias-label-primary,CanvasText);font-weight:500}.wcu-command-sep{flex:none;opacity:.6}.wcu-command-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.wcu-command-text[data-error]{color:var(--dsw-alias-state-error-primary,#c93b3b)}`;
    function parseWincuStatus(text){
      const value=String(text??'');
      const state=word=>/^(?:ON|开)$/.test(word)?'commandOn':/disabled globally|设置中已关闭/.test(word)?'commandOffGlobal':'commandOff';
      const match=/Desktop Computer Use: (ON|OFF(?: \(disabled globally\))?), Browser Use: (ON|OFF(?: \(disabled globally\))?)/.exec(value)
        ??/桌面操控 (开|关(?:（设置中已关闭）)?) · 浏览器操控 (开|关(?:（设置中已关闭）)?)/.exec(value);
      return match?{desktop:state(match[1]),browser:state(match[2]),paused:/Per-chat switches are off|对话里单独开关|没打开“对话开关”/.test(value)}:null;
    }
    function WincuCommandRow({node,t}){
      const outcome=node?.outcome??null,parsed=outcome?parseWincuStatus(outcome.text):null;
      const text=!outcome?t('commandRunning')
        :parsed?fill(t('commandLine'),{desktop:t(parsed.desktop),browser:t(parsed.browser)})+(parsed.paused?' · '+t('commandPaused'):'')
        :String(outcome.text??(outcome.kind==='error'?t('composerSyncFailed'):''));
      return h('div',{className:'wcu-command','data-wincu-command':!outcome?'running':outcome.kind==='error'?'error':'done',title:outcome?.text&&!parsed?undefined:outcome?.text},
        h('style',null,commandCss),mouseIcon(),h('span',{className:'wcu-command-title'},t('commandTitle')),h('span',{className:'wcu-command-sep','aria-hidden':true},'·'),
        h('span',{className:'wcu-command-text','data-error':outcome?.kind==='error'||undefined},text));
    }
    function apply(ctx) {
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
        if(Number.isFinite(globalThis.__wcuUpdateDelayMs))globalThis.__wcuUpdateTest={check:()=>checkUpdate(),startup:()=>startupUpdate(),state:()=>updateStore.state,reset:({keepReceipt=false}={})=>{if(!keepReceipt)updateReceipt(null);updateChecking=undefined;updateStore.set({phase:'idle',checking:false,waiting:null,checkedAt:undefined,failure:null,percent:null,installed:undefined,latest:undefined,source:undefined,runtime:null,restartVia:undefined,restarting:false,restartFailed:false,dialog:false,restartRequired:false,refreshRequired:false,stage:null,bytes:null,stoppable:false,stopping:false,stopLate:false,stopUnsupported:false,notice:null});}};
        if(updateStarted||delay<0||typeof setTimeout!=='function'||typeof fetch!=='function')return ()=>{};
        updateStarted=true;
        const timer=setTimeout(()=>{void startupUpdate().catch(()=>{});},delay);
        return ()=>clearTimeout(timer);
      });
      registerActivity(ctx);
      const t=ctx.locale.bind?ctx.locale.bind(NS):key=>key;
      let remoteCommands;
      ctx.inject(['remote','remote.commands'],owner=>{remoteCommands=owner.remote?.commands;return ()=>{remoteCommands=undefined;};});
      function ChatControls(props){
        const globalSnap=React.useSyncExternalStore(globalCapsStore.subscribe,globalCapsStore.getSnapshot);
        return globalSnap.showChatControls?h(ComposerToggle,{...props,globalSnap}):null;
      }
      function ComposerToggle(props){
        const tr=typeof props.t==='function'?props.t:t;
        const sessionId=props.sessionId??'';
        const proj=typeof props.useProjection==='function'?props.useProjection('wincu'):undefined;
        const sessionSnap=typeof props.useSession==='function'?props.useSession(s=>s):props.session;
        const inputSnap=typeof props.useInput==='function'?props.useInput(s=>s):props.input;
        const globalSnap=props.globalSnap;
        const [fetched,setFetched]=React.useState(null);
        const [busy,setBusy]=React.useState(false);
        const [menuOpen,setMenuOpen]=React.useState(false);
        const [errorText,setErrorText]=React.useState('');
        const rootRef=React.useRef(null);
        const busyRef=React.useRef(false);
        const activeSessionRef=React.useRef(sessionId);
        const requestIdRef=React.useRef(0);
        activeSessionRef.current=sessionId;
        React.useEffect(()=>{
          activeSessionRef.current=sessionId;
          requestIdRef.current+=1;
          busyRef.current=false;
          setBusy(false);
          setMenuOpen(false);
          setErrorText('');
          return ()=>{requestIdRef.current+=1;};
        },[sessionId]);
        // With new chats starting off (#116), only the plugin knows what this
        // chat gets without a choice of its own (an older chat keeps control,
        // a subagent follows its parent), so the switch asks it even where
        // DSH sends the recorded choice itself.
        const needDefault=globalSnap.chatDefault==='off';
        React.useEffect(()=>{
          if((proj!==undefined&&!needDefault)||!sessionId||typeof fetch!=='function'){setFetched(null);return;}
          let cancelled=false;
          const readRevision=requestIdRef.current;
          fetch('/dsh-computer-use-win/api/session-tools?sessionId='+encodeURIComponent(sessionId),{headers:{'x-wcu-request':'1'}})
            .then(res=>res.ok?res.json():null)
            .then(data=>{
              if(cancelled||activeSessionRef.current!==sessionId||typeof data?.computerUse!=='boolean')return;
              setFetched(current=>current?.sessionId===sessionId&&requestIdRef.current!==readRevision
                ?current:{sessionId,computerUse:data.computerUse,browser:data.browser,globalComputerUse:data.globalComputerUse,globalBrowser:data.globalBrowser,overrideComputerUse:data.overrideComputerUse,overrideBrowser:data.overrideBrowser,defaultComputerUse:data.defaultComputerUse,defaultBrowser:data.defaultBrowser});
            })
            .catch(()=>{});
          return ()=>{cancelled=true;};
        },[sessionId,proj===undefined,needDefault,globalSnap.chatDefaultSince]);
        React.useEffect(()=>{
          if(!menuOpen||typeof document==='undefined')return;
          const onPointer=e=>{if(rootRef.current&&!rootRef.current.contains(e.target))setMenuOpen(false);};
          const onKey=e=>{if(e.key==='Escape')setMenuOpen(false);};
          document.addEventListener('pointerdown',onPointer,true);
          document.addEventListener('keydown',onKey,true);
          return ()=>{document.removeEventListener('pointerdown',onPointer,true);document.removeEventListener('keydown',onKey,true);};
        },[menuOpen]);
        const sameFetched=fetched&&fetched.sessionId===sessionId?fetched:null;
        // The switch is shown only while per-chat choices apply, so it reads the
        // recorded choice (true, false, or null for "follow the settings") when
        // the plugin reports it, even before the plugin has read the newest settings.
        const recorded=(source,key)=>source&&(source['override'+key]===null||typeof source['override'+key]==='boolean')?{value:source['override'+key]}:source&&typeof source[key[0].toLowerCase()+key.slice(1)]==='boolean'?{value:source[key[0].toLowerCase()+key.slice(1)]}:undefined;
        const globalCU=globalSnap.initialized?globalSnap.computerUseEnabled:(typeof proj?.globalComputerUse==='boolean'?proj.globalComputerUse:(typeof sameFetched?.globalComputerUse==='boolean'?sameFetched.globalComputerUse:globalSnap.computerUseEnabled));
        const globalBR=globalSnap.initialized?globalSnap.browserEnabled:(typeof proj?.globalBrowser==='boolean'?proj.globalBrowser:(typeof sameFetched?.globalBrowser==='boolean'?sameFetched.globalBrowser:globalSnap.browserEnabled));
        const globallyDisabled=!globalCU&&!globalBR;
        // No choice recorded in this chat: what the plugin said it gets, or
        // until it has answered, what settings say a new chat starts with.
        const fallbackCU=typeof sameFetched?.defaultComputerUse==='boolean'?sameFetched.defaultComputerUse:!needDefault;
        const fallbackBR=typeof sameFetched?.defaultBrowser==='boolean'?sameFetched.defaultBrowser:!needDefault;
        const rawCU=(recorded(proj,'ComputerUse')??recorded(sameFetched,'ComputerUse'))?.value??null;
        const rawBR=(recorded(proj,'Browser')??recorded(sameFetched,'Browser'))?.value??null;
        const computerUse=globalCU&&(rawCU??fallbackCU);
        const browser=globalBR&&(rawBR??fallbackBR);
        const anyOn=computerUse||browser;
        const locked=!sessionId||Boolean(props.locked)||Boolean(sessionSnap?.locked)||Boolean(inputSnap?.locked)||Boolean(sessionSnap?.removed)||(sessionSnap?.openState!==undefined&&sessionSnap.openState!=='open')||(sessionSnap?.subagent?.address?.mode==='continuable'&&!sessionSnap?.subagent?.parentAvailable);
        const disabled=locked||globallyDisabled||busy;
        React.useEffect(()=>{if(locked||globallyDisabled)setMenuOpen(false);},[locked,globallyDisabled]);
        const executeToggle=async(cmdLine,nextState)=>{
          if(disabled||busyRef.current)return;
          const targetSessionId=sessionId;
          const requestId=++requestIdRef.current;
          const isCurrent=()=>activeSessionRef.current===targetSessionId&&requestIdRef.current===requestId;
          busyRef.current=true;
          setBusy(true);setErrorText('');setMenuOpen(false);
          try{
            let handled=false;
            if(typeof remoteCommands?.execute==='function'){
              try{
                const res=await remoteCommands.execute(targetSessionId,cmdLine,[]);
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
                setFetched({sessionId:targetSessionId,computerUse:data.computerUse,browser:data.browser,globalComputerUse:data.globalComputerUse,globalBrowser:data.globalBrowser,overrideComputerUse:data.overrideComputerUse,overrideBrowser:data.overrideBrowser,defaultComputerUse:data.defaultComputerUse,defaultBrowser:data.defaultBrowser});
              }
            }else if((proj===undefined||needDefault)&&isCurrent()){
              setFetched({sessionId:targetSessionId,computerUse:globalCU&&(nextState.computerUse??rawCU??fallbackCU),browser:globalBR&&(nextState.browser??rawBR??fallbackBR),globalComputerUse:globalCU,globalBrowser:globalBR,overrideComputerUse:nextState.computerUse??rawCU,overrideBrowser:nextState.browser??rawBR,defaultComputerUse:fallbackCU,defaultBrowser:fallbackBR});
            }
          }catch{
            if(isCurrent())setErrorText(tr('composerSyncFailed'));
          }finally{
            if(isCurrent()){busyRef.current=false;setBusy(false);}
          }
        };
        const labelKey=!anyOn?'composerOff':(computerUse&&!browser)?'composerDesktopOnly':(!computerUse&&browser)?'composerBrowserOnly':'composerOn';
        const toggleTitle=globallyDisabled?tr('composerGlobalOffTitle'):tr('composerToggleTitle');
        return h('div',{ref:rootRef,className:'wcu-composer','data-wincu-composer':true},
          h('style',null,composerCss),
          h('div',{className:'wcu-composer-pill','data-active':anyOn?'true':'false'},
            h('button',{
              type:'button',
              className:'wcu-composer-toggle',
              'data-wincu-composer-toggle':anyOn?'on':'off',
              'aria-pressed':anyOn,
              disabled,
              title:toggleTitle,
              onClick:()=>anyOn?executeToggle('/wincu off',{computerUse:false,browser:false}):executeToggle('/wincu on',{...(globalCU?{computerUse:true}:{}),...(globalBR?{browser:true}:{})})
            },mouseIcon(),h('span',{className:'wcu-composer-label'},tr(labelKey))),
            h('button',{
              type:'button',
              className:'wcu-composer-chevron',
              'data-wincu-composer-chevron':true,
              'aria-haspopup':'menu',
              'aria-expanded':menuOpen,
              'aria-label':tr('composerMenuLabel'),
              disabled,
              onClick:()=>setMenuOpen(open=>!open)
            },h('svg',{viewBox:'0 0 16 16','aria-hidden':true,focusable:false},h('path',{d:'M4 10l4-4 4 4'})))),
          menuOpen&&h('div',{className:'wcu-composer-menu',role:'menu','aria-label':tr('composerMenuLabel')},
            h('button',{
              type:'button',
              role:'menuitemcheckbox',
              className:'wcu-composer-menu-item',
              'data-wincu-composer-item':'desktop',
              'aria-checked':computerUse,
              disabled:!globalCU||locked||busy,
              onClick:()=>executeToggle(computerUse?'/wincu desktop off':'/wincu desktop on',{computerUse:!computerUse})
            },h('span',{className:'wcu-composer-check'},h('span',{'aria-hidden':true},computerUse?'✓':''),h('span',null,tr('composerDesktopItem'))),!globalCU&&h('span',{className:'wcu-composer-badge'},tr('composerGlobalDisabledItem'))),
            h('button',{
              type:'button',
              role:'menuitemcheckbox',
              className:'wcu-composer-menu-item',
              'data-wincu-composer-item':'browser',
              'aria-checked':browser,
              disabled:!globalBR||locked||busy,
              onClick:()=>executeToggle(browser?'/wincu browser off':'/wincu browser on',{browser:!browser})
            },h('span',{className:'wcu-composer-check'},h('span',{'aria-hidden':true},browser?'✓':''),h('span',null,tr('composerBrowserItem'))),!globalBR&&h('span',{className:'wcu-composer-badge'},tr('composerGlobalDisabledItem')))),
          errorText&&h('div',{className:'wcu-composer-error',role:'status'},errorText));
      }
      ctx.slots.inject('conversation.input.left',()=>ctx.slots.register({name:'conversation.input.left',id:'wincu-session-tools',order:20,locale:NS},ChatControls));
      ctx.slots.inject('conversation.chat.commandview',()=>ctx.slots.register({name:'conversation.chat.commandview',key:'wincu',locale:NS},props=>h(WincuCommandRow,{...props,t:typeof props.t==='function'?props.t:t})));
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
