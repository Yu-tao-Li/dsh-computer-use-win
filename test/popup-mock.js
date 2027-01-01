(() => {
  const current = {id: 37, type: 'normal', incognito: false};
  const listeners = [];
  const requests = window.messageTypes = [];
  const notify = () => listeners.forEach(cb => cb({type:'changed'}));
  const empty = {addListener:()=>{}, removeListener:()=>{}};
  const lang = document.documentElement.dataset.testLang;
  const lookup = window.testStrings;
  let status;
  window.setConnection = view => {
    status = {state:'waiting', allowed:true, version:'0.2.1', tabs:[], borrowedTabs:[], pendingBorrows:[], downloads:[],
      userCanceledLock:false, recording:null, policy:{mode:'balanced',trustedOrigins:{}}, ...view};
    notify();
  };
  window.setConnection({});
  window.frontendErrors = [];
  addEventListener('error', e=>frontendErrors.push(String(e.message).slice(0,150)));
  addEventListener('unhandledrejection',e=>frontendErrors.push(String(e.reason).slice(0,150)));
  const mock = {
    i18n: { getUILanguage:()=>lang, getMessage:(key, args=[])=>{
      const rec=lookup[key];
      if (!rec) return '';
      let message=rec.message;
      for (const [n,v] of Object.entries(rec.placeholders||{})){
        const idx=Number(v.content.slice(1))-1;
        message=message.replaceAll('$'+n+'$',(Array.isArray(args)?args[idx]:args)||'');
      }
      return message;
    }},
    extension:{inIncognitoContext:false},tabs:{getCurrent:async()=>null, query:async()=>[]}, windows:{getCurrent:async()=>current},
    permissions:{contains:async()=>false, onAdded:empty,onRemoved:empty},storage:{local:{get:async()=>({})},onChanged:empty},
    runtime:{id:'local-test',getManifest:()=>({version:'0.2.1',manifest_version:3,permissions:[]}),getURL:p=>new URL(p,location.href).href,
      onMessage:{addListener(cb){listeners.push(cb)}},sendMessage:async m=>{
        requests.push(m.type);
        if(m.type==='companion-status'||m.type==='status')return structuredClone(status);
        return {pending:false,allowed:false,ok:true};
      }},
    sidePanel:{open:async()=>{}},
  };
  Object.assign(window.chrome ||= {},mock);
})();