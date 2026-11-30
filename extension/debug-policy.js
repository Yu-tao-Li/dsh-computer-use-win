// The native host can request only these operations on a tab the user has permitted.
globalThis.dshDebugPolicy = (() => {
  const scripts = globalThis.dshPageOperations;
  const deny = () => { throw new Error('This operation is unavailable through the DSH browser extension.'); };
  const pick = (object, names) => Object.fromEntries(names.filter(name => Object.hasOwn(object, name)).map(name => [name, object[name]]));
  const exactKeys = (params, names) => {
    if (!params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).some(key => !names.includes(key))) deny();
  };
  const simple = value => typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value);
  const urls = (address, blank = false) => {
    if (blank && address === 'about:blank') return true;
    try {
      const url = new URL(address);
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
        url.hostname !== 'chromewebstore.google.com' && !(url.hostname === 'chrome.google.com' && url.pathname.startsWith('/webstore')) &&
        !(url.hostname === 'microsoftedge.microsoft.com' && url.pathname.startsWith('/addons'));
    } catch { return false; }
  };
  const frame = data => pick(data, ['id', 'parentId', 'loaderId', 'url']);
  const permittedFrame = value => urls(value,true) || value === 'about:srcdoc';
  const tree = data => ({ frame: frame(data.frame), childFrames: (data.childFrames ?? []).filter(item => permittedFrame(item.frame?.url)).map(tree) });
  const methods = Object.freeze({
    'Page.enable': [], 'DOM.enable': [], 'Page.getFrameTree': [], 'Page.getLayoutMetrics': [],
    'Page.reload': ['ignoreCache'], 'Page.getNavigationHistory': [], 'Page.navigateToHistoryEntry': ['entryId'],
    'Page.navigate': ['url'], 'Page.handleJavaScriptDialog': ['accept', 'promptText'],
    'Page.captureScreenshot': ['format', 'clip', 'fromSurface', 'captureBeyondViewport'],
    'Page.createIsolatedWorld': ['frameId', 'worldName'], 'Page.setInterceptFileChooserDialog': ['enabled'],
    'Network.enable': ['maxPostDataSize'], 'Network.disable': [],
    'DOM.describeNode': ['backendNodeId', 'objectId', 'depth'], 'DOM.focus': ['backendNodeId'],
    'DOM.getBoxModel': ['backendNodeId'], 'DOM.getContentQuads': ['backendNodeId'], 'DOM.getFrameOwner': ['frameId'],
    'DOM.getNodeForLocation': ['x', 'y', 'includeUserAgentShadowDOM', 'ignorePointerEventsNone'],
    'DOM.resolveNode': ['backendNodeId', 'objectGroup'], 'DOM.scrollIntoViewIfNeeded': ['backendNodeId'],
    'Accessibility.getFullAXTree': ['frameId'], 'Accessibility.getPartialAXTree': ['backendNodeId', 'objectId', 'fetchRelatives'],
    'Emulation.setFocusEmulationEnabled': ['enabled'],
    'Input.dispatchMouseEvent': ['type','x','y','button','buttons','clickCount','modifiers','deltaX','deltaY'],
    'Input.dispatchKeyEvent': ['type','key','code','windowsVirtualKeyCode','nativeVirtualKeyCode','text','unmodifiedText','modifiers'],
    'Input.insertText': ['text'], 'Runtime.releaseObjectGroup': ['objectGroup']
  });
  function event(method, params) {
    const fields = {
      'Network.requestWillBeSent': ['requestId','type'], 'Network.loadingFinished': ['requestId'], 'Network.loadingFailed': ['requestId'],
      'Page.frameStartedLoading': ['frameId'], 'Page.frameStoppedLoading': ['frameId'], 'Page.frameDetached': ['frameId','reason'],
      'Page.loadEventFired': [], 'Page.domContentEventFired': [], 'Page.javascriptDialogClosed': [],
      'Page.javascriptDialogOpening': ['type','message','defaultPrompt'], 'Page.fileChooserOpened': ['frameId','mode','backendNodeId']
    };
    if (method === 'Page.frameNavigated') return permittedFrame(params.frame?.url) ? {frame:frame(params.frame)} : null;
    return Object.hasOwn(fields, method) ? pick(params, fields[method]) : null;
  }
  function operation(group, key) {
    if (typeof key !== 'string' || !Object.hasOwn(group, key)) deny();
    return group[key];
  }
  // The browser can detach its debugger before the extension gets a chance
  // to remove the cursor or restore the favicon. Keep both tied to a live lease.
  function updateWorkIndicator(status, point) {
    if (window !== window.top) return;
    globalThis.__dshStatus?.(status, point);
    if (status === 'capture' || status === 'captured') return;
    const previous = globalThis.__dshCursorLease;
    if (status === 'idle') { previous?.end(); return; }
    if (previous) { previous.renew(); return; }
    let timer, deadline;
    function end() {
      clearTimeout(timer);
      window.removeEventListener('pagehide', end);
      document.removeEventListener('visibilitychange', check);
      globalThis.__dshStatus?.('idle');
      delete globalThis.__dshCursorLease;
    }
    function check() { if (Date.now() >= deadline) end(); }
    function renew() {
      clearTimeout(timer);
      deadline = Date.now() + 6500;
      timer = setTimeout(end, 6500);
    }
    globalThis.__dshCursorLease = { renew, end };
    window.addEventListener('pagehide', end, { once: true });
    document.addEventListener('visibilitychange', check);
    renew();
  }
  async function pageCommand(method, p, send, onIndicator) {
    // Executable text is selected exclusively from local scripts. Native messages supply plain data.
    if (method === 'DSH.expression') {
      exactKeys(p,['operation','contextId','awaitPromise','returnByValue']);
      if (p.contextId !== undefined && !Number.isInteger(p.contextId)) deny();
      return send('Runtime.evaluate',{expression:operation(scripts.expressions,p.operation),returnByValue:true,
        ...(p.contextId===undefined?{}:{contextId:p.contextId}),awaitPromise:p.operation==='quiet'});
    }
    if (method === 'DSH.elementFunction') {
      exactKeys(p,['operation','objectId','arguments','returnByValue','awaitPromise']);
      const fn = operation(scripts.functions,p.operation);
      if (typeof p.objectId !== 'string' || !Array.isArray(p.arguments ?? [])) deny();
      const args = p.arguments ?? [];
      const ref = p.operation==='onTarget', text = ['selectOption','accepts','setValue'].includes(p.operation);
      if (args.length !== (ref || text ? 1 : 0)) deny();
      if (args.length) {
        const field = ref?'objectId':'value'; exactKeys(args[0],[field]); if(typeof args[0][field]!=='string') deny();
      }
      return send('Runtime.callFunctionOn',{objectId:p.objectId,functionDeclaration:fn,arguments:args,awaitPromise:true,
        returnByValue:!['labelControl','selectParent'].includes(p.operation)});
    }
    if (method === 'DSH.containsText') {
      exactKeys(p,['contextId','query']); if(!Number.isInteger(p.contextId)||typeof p.query!=='string') deny();
      return send('Runtime.callFunctionOn',{executionContextId:p.contextId,functionDeclaration:scripts.containsText,arguments:[{value:p.query}],returnByValue:true});
    }
    if (method === 'DSH.indicator') {
      exactKeys(p,['frameId','status','point']); if(typeof p.frameId!=='string'||!['working','idle','capture','captured'].includes(p.status)) deny();
      if(p.point!=null){exactKeys(p.point,['x','y','click']);if(!Number.isFinite(p.point.x)||!Number.isFinite(p.point.y)||(p.point.click!==undefined&&typeof p.point.click!=='boolean')) deny();}
      const { frameTree } = await send('Page.getFrameTree', {});
      if (p.frameId !== frameTree.frame.id || !urls(frameTree.frame.url, true)) deny();
      const {executionContextId}=await send('Page.createIsolatedWorld',{frameId:p.frameId,worldName:'DSH browser status'});
      await send('Runtime.evaluate',{expression:scripts.INDICATOR_SCRIPT,contextId:executionContextId});
      onIndicator?.(executionContextId, p.status);
      return send('Runtime.callFunctionOn',{executionContextId,functionDeclaration:updateWorkIndicator.toString(),arguments:[{value:p.status},{value:p.point??null}],returnByValue:true});
    }
    if (method === 'DSH.scrollPage') {
      exactKeys(p,['x','y']); if(!Number.isFinite(p.x)||!Number.isFinite(p.y)) deny();
      const {frameTree}=await send('Page.getFrameTree',{});
      const {executionContextId}=await send('Page.createIsolatedWorld',{frameId:frameTree.frame.id,worldName:'wcu-frame-read'});
      return send('Runtime.callFunctionOn',{executionContextId,functionDeclaration:"function (x, y) { scrollBy({left:x,top:y,behavior:'instant'}); }",arguments:[{value:p.x},{value:p.y}],returnByValue:true});
    }
    deny();
  }
  function attributes(node) {
    const clean=[];
    for(let i=0;i+1<(node.attributes??[]).length;i+=2) if(['type','autocomplete'].includes(node.attributes[i])) clean.push(node.attributes[i],node.attributes[i+1]);
    return clean;
  }
  function axValue(value) {
    return value && simple(value.value) ? pick(value,['type','value']) : {};
  }
  async function redactFields(nodes, send) {
    await Promise.all(nodes.filter(node=>node.value?.value!==undefined).map(async node=>{
      let protectedField=node.properties?.some(prop=>prop.name==='protected'&&prop.value?.value===true)??false;
      if(!protectedField && node.backendDOMNodeId){
        try {
          const {node:dom}=await send('DOM.describeNode',{backendNodeId:node.backendDOMNodeId,depth:0});
          const attrs=attributes(dom);
          for(let i=0;i<attrs.length;i+=2){
            if(attrs[i]==='type'&&/^password$/i.test(attrs[i+1]) || attrs[i]==='autocomplete'&&/(?:^|\s)(?:current-password|new-password|one-time-code|cc-number|cc-csc)(?:\s|$)/i.test(attrs[i+1])) protectedField=true;
          }
        } catch {protectedField=true;}
      }
      if(!protectedField && !node.backendDOMNodeId) protectedField=true;
      if(protectedField){
        const original=node.value.value,masked='[redacted]';
        node.value={type:'string',value:masked};
        if(node.name?.value===original) node.name={type:'string',value:masked};
      }
    }));
    return {nodes:nodes.map(node => ({
      ...pick(node,['nodeId','parentId','childIds','backendDOMNodeId','ignored','frameId']),
      role:axValue(node.role),name:axValue(node.name),value:axValue(node.value),
      description:axValue(node.description),
      properties:(node.properties??[]).map(prop=>({name:prop.name,value:axValue(prop.value)}))
    }))};
  }
  async function command(method,p,send,onIndicator) {
    if(method.startsWith('DSH.')) return pageCommand(method,p,send,onIndicator);
    if(method==='DOM.setFileInputFiles') throw new Error('Choose the file yourself in the browser file picker.');
    if(!Object.hasOwn(methods,method)) deny();
    exactKeys(p,methods[method]);
    for(const [key,value] of Object.entries(p)) if(key!=='clip'&&!simple(value)) deny();
    if(method==='Page.navigate'&&!urls(p.url,true)) deny();
    if(method==='Page.navigateToHistoryEntry'){
      const history=await send('Page.getNavigationHistory',{});
      const target=history.entries.find(item=>item.id===p.entryId);
      if(!target||!urls(target.url,true))deny();
    }
    if(method==='Page.captureScreenshot'){
      if(p.format!=='png'||p.captureBeyondViewport===true)deny();
      if(p.clip){exactKeys(p.clip,['x','y','width','height','scale']);if(!Object.values(p.clip).every(Number.isFinite)) deny();}
      p={...p,captureBeyondViewport:false};
    }
    if(method==='Page.createIsolatedWorld'&&p.worldName!=='wcu-frame-read')deny();
    if(method==='DOM.describeNode'&&p.depth!==undefined&&p.depth!==0)deny();
    if(method==='Network.enable')p={maxPostDataSize:0};
    if(method==='DOM.getNodeForLocation'&&p.includeUserAgentShadowDOM===true)deny();
    if(method==='Accessibility.getPartialAXTree')p={...p,fetchRelatives:false};
    const result=await send(method,p);
    if(method==='Page.getFrameTree') {
      if (!permittedFrame(result.frameTree?.frame?.url)) deny();
      return {frameTree:tree(result.frameTree)};
    }
    if(method==='Page.getNavigationHistory') return {currentIndex:result.currentIndex,entries:result.entries.map(item=>({id:item.id}))};
    if(method==='DOM.describeNode') return {node:{...pick(result.node,['nodeType','nodeName','localName','backendNodeId','frameId']),attributes:attributes(result.node)}};
    if(method==='DOM.resolveNode') return {object:pick(result.object,['type','subtype','objectId'])};
    if(method.startsWith('Accessibility.')) return redactFields(result.nodes,send);
    return result;
  }
  return Object.freeze({command,event,urls});
})();
