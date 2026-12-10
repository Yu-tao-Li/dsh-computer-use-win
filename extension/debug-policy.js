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
  function visibleQuadPoint(quad, width, height) {
    if (!Array.isArray(quad) || quad.length < 8 || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
    let polygon = [{ x: quad[0], y: quad[1] }, { x: quad[2], y: quad[3] },
      { x: quad[4], y: quad[5] }, { x: quad[6], y: quad[7] }];
    for (const [axis, edge, sign] of [['x', 0, 1], ['x', width - 1, -1], ['y', 0, 1], ['y', height - 1, -1]]) {
      if (!polygon.length) return null;
      const clipped = [];
      let previous = polygon[polygon.length - 1];
      for (const point of polygon) {
        const inside = sign * (point[axis] - edge) >= 0;
        if (inside !== (sign * (previous[axis] - edge) >= 0)) {
          const t = (edge - previous[axis]) / (point[axis] - previous[axis]);
          clipped.push({ x: previous.x + t * (point.x - previous.x), y: previous.y + t * (point.y - previous.y) });
        }
        if (inside) clipped.push(point);
        previous = point;
      }
      polygon = clipped;
    }
    const doubleArea = polygon.reduce((sum, point, i) => {
      const next = polygon[(i + 1) % polygon.length];
      return sum + point.x * next.y - next.x * point.y;
    }, 0);
    if (Math.abs(doubleArea) <= 2) return null;
    const x = polygon.reduce((sum, point) => sum + point.x, 0) / polygon.length;
    const y = polygon.reduce((sum, point) => sum + point.y, 0) / polygon.length;
    return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
  }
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
  async function pageCommand(method, p, send, onIndicator, getDocVersion) {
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
    if (method === 'DSH.workflowResolveSelector') {
      exactKeys(p, ['selector']);
      if (typeof p.selector !== 'string' || !p.selector.trim() || p.selector.length > 300 || /[\x00-\x1f\x7f]/.test(p.selector)) deny();
      const docVersionBefore = typeof getDocVersion === 'function' ? getDocVersion() : undefined;
      const { frameTree } = await send('Page.getFrameTree', {});
      if (!permittedFrame(frameTree?.frame?.url)) deny();
      const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'wcu-frame-read' });
      const countRes = await send('Runtime.callFunctionOn', {
        executionContextId,
        functionDeclaration: scripts.workflowResolveCount,
        arguments: [{ value: p.selector }],
        returnByValue: true
      });
      const count = Number(countRes?.result?.value ?? 0);
      const docVersionAfter = typeof getDocVersion === 'function' ? getDocVersion() : undefined;
      if (docVersionBefore !== undefined && docVersionAfter !== docVersionBefore) {
        return { status: 'missing', documentChanged: true, documentVersion: docVersionAfter };
      }
      if (count <= 0) return { status: 'missing', ...(docVersionAfter !== undefined ? { documentVersion: docVersionAfter } : {}) };
      if (count > 1) return { status: 'ambiguous', count, ...(docVersionAfter !== undefined ? { documentVersion: docVersionAfter } : {}) };
      let objectId = '';
      try {
        const nodeRes = await send('Runtime.callFunctionOn', {
          executionContextId,
          functionDeclaration: scripts.workflowResolveNode,
          arguments: [{ value: p.selector }],
          returnByValue: false
        });
        objectId = nodeRes?.result?.objectId || '';
        if (!objectId) return { status: 'missing', ...(docVersionAfter !== undefined ? { documentVersion: docVersionAfter } : {}) };
        const described = await send('DOM.describeNode', { objectId, depth: 0 });
        const backendNodeId = described?.node?.backendNodeId;
        const finalDocVersion = typeof getDocVersion === 'function' ? getDocVersion() : undefined;
        if (docVersionBefore !== undefined && finalDocVersion !== docVersionBefore) {
          return { status: 'missing', documentChanged: true, documentVersion: finalDocVersion };
        }
        return backendNodeId
          ? { status: 'found', backendNodeId, ...(finalDocVersion !== undefined ? { documentVersion: finalDocVersion } : {}) }
          : { status: 'missing', ...(finalDocVersion !== undefined ? { documentVersion: finalDocVersion } : {}) };
      } finally {
        if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => {});
      }
    }
    if (method === 'DSH.workflowInspectInput') {
      exactKeys(p, ['backendNodeId', 'expectedDocVersion']);
      if (!Number.isInteger(p.backendNodeId) || p.backendNodeId <= 0) deny();
      if (p.expectedDocVersion !== undefined && !Number.isInteger(p.expectedDocVersion)) deny();
      const docBefore = typeof getDocVersion === 'function' ? getDocVersion() : undefined;
      if (p.expectedDocVersion !== undefined && docBefore !== undefined && docBefore !== p.expectedDocVersion) {
        return { sensitive: true, reason: 'document_changed', documentVersion: docBefore };
      }
      let objectId = '';
      try {
        const described = await send('DOM.describeNode', { backendNodeId: p.backendNodeId, depth: 0 });
        const attrs = attributes(described?.node ?? {});
        for (let i = 0; i + 1 < attrs.length; i += 2) {
          if ((attrs[i] === 'type' && /^password$/i.test(attrs[i + 1])) ||
              (attrs[i] === 'autocomplete' && /(?:^|\s)(?:current-password|new-password|one-time-code|cc-number|cc-csc)(?:\s|$)/i.test(attrs[i + 1]))) {
            return { sensitive: true, reason: 'live_sensitive_field', ...(docBefore !== undefined ? { documentVersion: docBefore } : {}) };
          }
        }
        const resolved = await send('DOM.resolveNode', { backendNodeId: p.backendNodeId });
        objectId = resolved?.object?.objectId || '';
        if (!objectId) return { sensitive: true, reason: 'unverified_input', ...(docBefore !== undefined ? { documentVersion: docBefore } : {}) };
        const res = await send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: scripts.workflowInspectInput,
          arguments: [],
          returnByValue: true
        });
        const docAfter = typeof getDocVersion === 'function' ? getDocVersion() : undefined;
        if (docBefore !== undefined && docAfter !== docBefore) {
          return { sensitive: true, reason: 'document_changed', documentVersion: docAfter };
        }
        const val = res?.result?.value;
        if (!val || typeof val.sensitive !== 'boolean') {
          return { sensitive: true, reason: 'unverified_input', ...(docAfter !== undefined ? { documentVersion: docAfter } : {}) };
        }
        return {
          sensitive: val.sensitive,
          ...(val.sensitive ? { reason: typeof val.reason === 'string' ? val.reason : 'live_sensitive_field' } : {}),
          ...(docAfter !== undefined ? { documentVersion: docAfter } : {})
        };
      } catch {
        return { sensitive: true, reason: 'unverified_input', ...(docBefore !== undefined ? { documentVersion: docBefore } : {}) };
      } finally {
        if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => {});
      }
    }
    if (method === 'DSH.workflowInspectClick') {
      exactKeys(p, ['backendNodeId', 'expectedDocVersion']);
      if (!Number.isInteger(p.backendNodeId) || p.backendNodeId <= 0) deny();
      if (p.expectedDocVersion !== undefined && !Number.isInteger(p.expectedDocVersion)) deny();
      const docBefore = typeof getDocVersion === 'function' ? getDocVersion() : undefined;
      if (p.expectedDocVersion !== undefined && docBefore !== undefined && docBefore !== p.expectedDocVersion) {
        return { risky: true, reason: 'document_changed', documentVersion: docBefore };
      }
      let objectId = '';
      try {
        const resolved = await send('DOM.resolveNode', { backendNodeId: p.backendNodeId });
        objectId = resolved?.object?.objectId || '';
        if (!objectId) return { risky: true, reason: 'unverified_click_target', ...(docBefore !== undefined ? { documentVersion: docBefore } : {}) };
        const res = await send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: scripts.workflowInspectClick,
          arguments: [],
          returnByValue: true
        });
        const docAfter = typeof getDocVersion === 'function' ? getDocVersion() : undefined;
        if (docBefore !== undefined && docAfter !== docBefore) {
          return { risky: true, reason: 'document_changed', documentVersion: docAfter };
        }
        const val = res?.result?.value;
        if (!val || typeof val.risky !== 'boolean') {
          return { risky: true, reason: 'unverified_click_target', ...(docAfter !== undefined ? { documentVersion: docAfter } : {}) };
        }
        return {
          risky: val.risky,
          ...(val.risky ? { reason: typeof val.reason === 'string' ? val.reason : 'unverified_click_target' } : {}),
          ...(docAfter !== undefined ? { documentVersion: docAfter } : {})
        };
      } catch {
        return { risky: true, reason: 'unverified_click_target', ...(docBefore !== undefined ? { documentVersion: docBefore } : {}) };
      } finally {
        if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => {});
      }
    }
    if (method === 'DSH.workflowTabState') {
      exactKeys(p, []);
      const { frameTree } = await send('Page.getFrameTree', {});
      const rawUrl = frameTree?.frame?.url || '';
      if (!permittedFrame(rawUrl)) deny();
      let origin = '';
      try { const u = new URL(rawUrl); if (u.protocol === 'http:' || u.protocol === 'https:') origin = u.origin; } catch {}
      const docVersion = typeof getDocVersion === 'function' ? getDocVersion() : undefined;
      return { url: rawUrl, origin, ...(docVersion !== undefined ? { documentVersion: docVersion } : {}) };
    }
    if (method === 'DSH.workflowNavigate') {
      exactKeys(p, ['expectedDocVersion', 'expectedCurrentOrigin', 'expectedTargetOrigin', 'url']);
      if (!Number.isInteger(p.expectedDocVersion) || typeof p.expectedCurrentOrigin !== 'string' || !p.expectedCurrentOrigin) deny();
      if (typeof p.expectedTargetOrigin !== 'string' || !p.expectedTargetOrigin || typeof p.url !== 'string' || !urls(p.url, false)) deny();
      let targetOrigin = '';
      try { const u = new URL(p.url); if (u.protocol === 'http:' || u.protocol === 'https:') targetOrigin = u.origin; } catch {}
      if (!targetOrigin || targetOrigin !== p.expectedTargetOrigin) deny();
      const docBefore = typeof getDocVersion === 'function' ? getDocVersion() : undefined;
      if (docBefore !== p.expectedDocVersion) return { ok: false, reason: 'document_changed', documentVersion: docBefore };
      const { frameTree } = await send('Page.getFrameTree', {});
      const rawUrl = frameTree?.frame?.url || '';
      if (!permittedFrame(rawUrl)) return { ok: false, reason: 'origin_mismatch', documentVersion: docBefore };
      let liveOrigin = '';
      try { const u = new URL(rawUrl); if (u.protocol === 'http:' || u.protocol === 'https:') liveOrigin = u.origin; } catch {}
      if (liveOrigin !== p.expectedCurrentOrigin) return { ok: false, reason: 'origin_mismatch', documentVersion: docBefore };
      const docPreNav = typeof getDocVersion === 'function' ? getDocVersion() : undefined;
      if (docPreNav !== p.expectedDocVersion) return { ok: false, reason: 'document_changed', documentVersion: docPreNav };
      const navRes = await send('Page.navigate', { url: p.url });
      if (navRes?.isDownload === true) {
        return { ok: false, reason: 'unexpected_download', documentVersion: typeof getDocVersion === 'function' ? getDocVersion() : undefined };
      }
      if (navRes?.errorText) {
        return { ok: false, reason: 'navigation_failed', documentVersion: typeof getDocVersion === 'function' ? getDocVersion() : undefined };
      }
      return {
        ok: true,
        ...(typeof navRes?.loaderId === 'string' && navRes.loaderId ? { loaderId: navRes.loaderId } : {}),
        documentVersion: typeof getDocVersion === 'function' ? getDocVersion() : undefined
      };
    }
    if (method === 'DSH.workflowClick') {
      exactKeys(p, ['backendNodeId', 'expectedDocVersion', 'expectedOrigin', 'clickCount', 'allowRisky']);
      if (!Number.isInteger(p.backendNodeId) || p.backendNodeId <= 0) deny();
      if (!Number.isInteger(p.expectedDocVersion) || typeof p.expectedOrigin !== 'string' || !p.expectedOrigin) deny();
      const clickCount = p.clickCount === undefined ? 1 : p.clickCount;
      if (clickCount !== 1 && clickCount !== 2) deny();
      if (p.allowRisky !== undefined && typeof p.allowRisky !== 'boolean') deny();
      const allowRisky = p.allowRisky === true;
      const docNowOf = () => (typeof getDocVersion === 'function' ? getDocVersion() : undefined);
      const checkOriginAndDoc = async () => {
        const docNow = docNowOf();
        if (docNow !== p.expectedDocVersion) return { ok: false, reason: 'document_changed', documentVersion: docNow };
        const { frameTree } = await send('Page.getFrameTree', {});
        const mainFrameId = frameTree?.frame?.id || '';
        const rawUrl = frameTree?.frame?.url || '';
        if (!mainFrameId || !permittedFrame(rawUrl)) return { ok: false, reason: 'origin_mismatch', documentVersion: docNow };
        let liveOrigin = '';
        try { const u = new URL(rawUrl); if (u.protocol === 'http:' || u.protocol === 'https:') liveOrigin = u.origin; } catch {}
        if (liveOrigin !== p.expectedOrigin) return { ok: false, reason: 'origin_mismatch', documentVersion: docNow };
        const docAfter = docNowOf();
        if (docAfter !== p.expectedDocVersion) return { ok: false, reason: 'document_changed', documentVersion: docAfter };
        return { ok: true, mainFrameId, documentVersion: docAfter };
      };
      const verifyClickTarget = async () => {
        const pre = await checkOriginAndDoc();
        if (!pre.ok) return pre;
        let targetObj = '';
        let hitObj = '';
        try {
          const described = await send('DOM.describeNode', { backendNodeId: p.backendNodeId, depth: 0 });
          const node = described?.node;
          if (!node) return { ok: false, reason: 'target_missing', documentVersion: docNowOf() };
          if (node.frameId && node.frameId !== pre.mainFrameId) return { ok: false, reason: 'frame_mismatch', documentVersion: docNowOf() };
          const resolved = await send('DOM.resolveNode', { backendNodeId: p.backendNodeId });
          targetObj = resolved?.object?.objectId || '';
          if (!targetObj) return { ok: false, reason: 'target_missing', documentVersion: docNowOf() };
          const connRes = await send('Runtime.callFunctionOn', {
            objectId: targetObj,
            functionDeclaration: scripts.functions.isConnected,
            arguments: [],
            returnByValue: true
          });
          if (connRes?.exceptionDetails || connRes?.result?.value !== true) {
            return { ok: false, reason: 'target_missing', documentVersion: docNowOf() };
          }
          const disRes = await send('Runtime.callFunctionOn', {
            objectId: targetObj,
            functionDeclaration: scripts.functions.disabled,
            arguments: [],
            returnByValue: true
          });
          if (disRes?.exceptionDetails || disRes?.result?.value === true) {
            return { ok: false, reason: 'target_disabled', documentVersion: docNowOf() };
          }
          if (!allowRisky) {
            const riskRes = await send('Runtime.callFunctionOn', {
              objectId: targetObj,
              functionDeclaration: scripts.workflowInspectClick,
              arguments: [],
              returnByValue: true
            });
            const riskVal = riskRes?.result?.value;
            if (riskRes?.exceptionDetails || !riskVal || riskVal.risky !== false) {
              return { ok: false, reason: 'unapproved_risky_click', documentVersion: docNowOf() };
            }
          }
          const metrics = await send('Page.getLayoutMetrics', {});
          const viewport = metrics?.cssLayoutViewport ?? metrics?.layoutViewport;
          const clientWidth = viewport?.clientWidth;
          const clientHeight = viewport?.clientHeight;
          const pageX = Number.isFinite(viewport?.pageX) ? viewport.pageX : 0;
          const pageY = Number.isFinite(viewport?.pageY) ? viewport.pageY : 0;
          if (!Number.isFinite(clientWidth) || !Number.isFinite(clientHeight) || clientWidth <= 0 || clientHeight <= 0) {
            return { ok: false, reason: 'target_not_visible', documentVersion: docNowOf() };
          }
          const quadsRes = await send('DOM.getContentQuads', { backendNodeId: p.backendNodeId });
          const quads = Array.isArray(quadsRes?.quads) ? quadsRes.quads : [];
          let point = null;
          for (const quad of quads) {
            point = visibleQuadPoint(quad, clientWidth, clientHeight);
            if (point) break;
          }
          if (!point) return { ok: false, reason: 'target_not_visible', documentVersion: docNowOf() };
          const hit = await send('DOM.getNodeForLocation', {
            x: Math.round(point.x + pageX),
            y: Math.round(point.y + pageY),
            includeUserAgentShadowDOM: false,
            ignorePointerEventsNone: false
          });
          if (!Number.isInteger(hit?.backendNodeId) || hit.backendNodeId <= 0) {
            return { ok: false, reason: 'hit_test_failed', documentVersion: docNowOf() };
          }
          if (hit.frameId && hit.frameId !== pre.mainFrameId) {
            return { ok: false, reason: 'frame_mismatch', documentVersion: docNowOf() };
          }
          if (hit.backendNodeId !== p.backendNodeId) {
            const hitDesc = await send('DOM.describeNode', { backendNodeId: hit.backendNodeId, depth: 0 });
            if (hitDesc?.node?.frameId && hitDesc.node.frameId !== pre.mainFrameId) {
              return { ok: false, reason: 'frame_mismatch', documentVersion: docNowOf() };
            }
            const hitResolved = await send('DOM.resolveNode', { backendNodeId: hit.backendNodeId });
            hitObj = hitResolved?.object?.objectId || '';
            if (!hitObj) return { ok: false, reason: 'hit_test_failed', documentVersion: docNowOf() };
            const onTargetRes = await send('Runtime.callFunctionOn', {
              objectId: targetObj,
              functionDeclaration: scripts.functions.onTarget,
              arguments: [{ objectId: hitObj }],
              returnByValue: true
            });
            if (onTargetRes?.exceptionDetails || onTargetRes?.result?.value !== true) {
              return { ok: false, reason: 'target_covered', documentVersion: docNowOf() };
            }
            if (!allowRisky) {
              const hitRiskRes = await send('Runtime.callFunctionOn', {
                objectId: hitObj,
                functionDeclaration: scripts.workflowInspectClick,
                arguments: [],
                returnByValue: true
              });
              const hitRiskVal = hitRiskRes?.result?.value;
              if (hitRiskRes?.exceptionDetails || !hitRiskVal || hitRiskVal.risky !== false) {
                return { ok: false, reason: 'unapproved_risky_click', documentVersion: docNowOf() };
              }
            }
          }
          const post = await checkOriginAndDoc();
          if (!post.ok) return post;
          return { ok: true, point, documentVersion: post.documentVersion };
        } catch {
          return { ok: false, reason: 'hit_test_failed', documentVersion: docNowOf() };
        } finally {
          if (hitObj) await send('Runtime.releaseObject', { objectId: hitObj }).catch(() => {});
          if (targetObj) await send('Runtime.releaseObject', { objectId: targetObj }).catch(() => {});
        }
      };
      const pre = await checkOriginAndDoc();
      if (!pre.ok) return pre;
      await send('DOM.scrollIntoViewIfNeeded', { backendNodeId: p.backendNodeId }).catch(() => {});
      const initialCheck = await verifyClickTarget();
      if (!initialCheck.ok) return initialCheck;
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: initialCheck.point.x, y: initialCheck.point.y, button: 'none', buttons: 0 });
      for (let c = 1; c <= clickCount; c++) {
        const verified = await verifyClickTarget();
        if (!verified.ok) return verified;
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: verified.point.x, y: verified.point.y, button: 'left', buttons: 1, clickCount: c });
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: verified.point.x, y: verified.point.y, button: 'left', buttons: 0, clickCount: c });
      }
      return { ok: true, documentVersion: docNowOf() };
    }
    if (method === 'DSH.workflowSetValue') {
      exactKeys(p, ['backendNodeId', 'expectedDocVersion', 'expectedOrigin', 'value']);
      if (!Number.isInteger(p.backendNodeId) || p.backendNodeId <= 0) deny();
      if (!Number.isInteger(p.expectedDocVersion) || typeof p.expectedOrigin !== 'string' || !p.expectedOrigin || typeof p.value !== 'string') deny();
      const docNowOf = () => (typeof getDocVersion === 'function' ? getDocVersion() : undefined);
      const docBefore = docNowOf();
      if (docBefore !== p.expectedDocVersion) return { ok: false, reason: 'document_changed', documentVersion: docBefore };
      const { frameTree } = await send('Page.getFrameTree', {});
      const mainFrameId = frameTree?.frame?.id || '';
      const rawUrl = frameTree?.frame?.url || '';
      if (!mainFrameId || !permittedFrame(rawUrl)) return { ok: false, reason: 'origin_mismatch', documentVersion: docBefore };
      let liveOrigin = '';
      try { const u = new URL(rawUrl); if (u.protocol === 'http:' || u.protocol === 'https:') liveOrigin = u.origin; } catch {}
      if (liveOrigin !== p.expectedOrigin) return { ok: false, reason: 'origin_mismatch', documentVersion: docBefore };
      let objectId = '';
      try {
        const described = await send('DOM.describeNode', { backendNodeId: p.backendNodeId, depth: 0 });
        const node = described?.node;
        if (!node) return { ok: false, reason: 'target_missing', documentVersion: docNowOf() };
        if (node.frameId && node.frameId !== mainFrameId) return { ok: false, reason: 'frame_mismatch', documentVersion: docNowOf() };
        const attrs = attributes(node);
        for (let i = 0; i + 1 < attrs.length; i += 2) {
          if ((attrs[i] === 'type' && /^password$/i.test(attrs[i + 1])) ||
              (attrs[i] === 'autocomplete' && /(?:^|\s)(?:current-password|new-password|one-time-code|cc-number|cc-csc)(?:\s|$)/i.test(attrs[i + 1]))) {
            return { ok: false, reason: 'sensitive_input', documentVersion: docNowOf() };
          }
        }
        const resolved = await send('DOM.resolveNode', { backendNodeId: p.backendNodeId });
        objectId = resolved?.object?.objectId || '';
        if (!objectId) return { ok: false, reason: 'target_missing', documentVersion: docNowOf() };
        const insp = await send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: scripts.workflowInspectInput,
          arguments: [],
          returnByValue: true
        });
        const docMid = docNowOf();
        if (docMid !== p.expectedDocVersion) return { ok: false, reason: 'document_changed', documentVersion: docMid };
        const inspVal = insp?.result?.value;
        if (insp?.exceptionDetails || !inspVal || typeof inspVal.sensitive !== 'boolean' || inspVal.sensitive) {
          return { ok: false, reason: 'sensitive_input', documentVersion: docMid };
        }
        await send('DOM.focus', { backendNodeId: p.backendNodeId }).catch(() => {});
        const docPreWrite = docNowOf();
        if (docPreWrite !== p.expectedDocVersion) return { ok: false, reason: 'document_changed', documentVersion: docPreWrite };
        const setRes = await send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: scripts.workflowSetValue,
          arguments: [{ value: p.value }],
          awaitPromise: true,
          returnByValue: true
        });
        const docAfter = docNowOf();
        if (setRes?.exceptionDetails) {
          return { ok: false, reason: 'set_value_exception', documentVersion: docAfter };
        }
        const setVal = setRes?.result?.value;
        if (!setVal || setVal.ok !== true) {
          return {
            ok: false,
            reason: typeof setVal?.reason === 'string' && setVal.reason ? setVal.reason : 'set_value_failed',
            documentVersion: docAfter
          };
        }
        return { ok: true, documentVersion: docAfter };
      } catch {
        return { ok: false, reason: 'set_value_exception', documentVersion: docNowOf() };
      } finally {
        if (objectId) await send('Runtime.releaseObject', { objectId }).catch(() => {});
      }
    }
    if (method === 'DSH.workflowKeypress') {
      exactKeys(p, ['expectedDocVersion', 'expectedOrigin', 'key', 'expectedBackendNodeId', 'allowRisky']);
      if (!Number.isInteger(p.expectedDocVersion) || typeof p.expectedOrigin !== 'string' || !p.expectedOrigin || p.key !== 'Enter') deny();
      if (!Number.isInteger(p.expectedBackendNodeId) || p.expectedBackendNodeId <= 0) deny();
      if (p.allowRisky !== undefined && typeof p.allowRisky !== 'boolean') deny();
      const allowRisky = p.allowRisky === true;
      const docNowOf = () => (typeof getDocVersion === 'function' ? getDocVersion() : undefined);
      const docBefore = docNowOf();
      if (docBefore !== p.expectedDocVersion) return { ok: false, reason: 'document_changed', documentVersion: docBefore };
      const { frameTree } = await send('Page.getFrameTree', {});
      const mainFrameId = frameTree?.frame?.id || '';
      const rawUrl = frameTree?.frame?.url || '';
      if (!mainFrameId || !permittedFrame(rawUrl)) return { ok: false, reason: 'origin_mismatch', documentVersion: docBefore };
      let liveOrigin = '';
      try { const u = new URL(rawUrl); if (u.protocol === 'http:' || u.protocol === 'https:') liveOrigin = u.origin; } catch {}
      if (liveOrigin !== p.expectedOrigin) return { ok: false, reason: 'origin_mismatch', documentVersion: docBefore };
      let expectedObj = '';
      let activeObj = '';
      try {
        const described = await send('DOM.describeNode', { backendNodeId: p.expectedBackendNodeId, depth: 0 });
        const node = described?.node;
        if (!node) return { ok: false, reason: 'target_missing', documentVersion: docNowOf() };
        if (node.frameId && node.frameId !== mainFrameId) return { ok: false, reason: 'frame_mismatch', documentVersion: docNowOf() };
        const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: mainFrameId, worldName: 'wcu-frame-read' });
        const focusInsp = await send('Runtime.callFunctionOn', {
          executionContextId,
          functionDeclaration: scripts.workflowInspectFocused,
          arguments: [],
          returnByValue: true
        });
        const focusVal = focusInsp?.result?.value;
        if (focusInsp?.exceptionDetails || !focusVal || focusVal.ok !== true) {
          return { ok: false, reason: typeof focusVal?.reason === 'string' ? focusVal.reason : 'unverified_focus', documentVersion: docNowOf() };
        }
        if (!allowRisky && focusVal.risky) {
          return { ok: false, reason: 'unapproved_risky_focus', documentVersion: docNowOf() };
        }
        const activeRes = await send('Runtime.callFunctionOn', {
          executionContextId,
          functionDeclaration: scripts.workflowResolveFocused,
          arguments: [],
          returnByValue: false
        });
        activeObj = activeRes?.result?.objectId || '';
        if (activeRes?.exceptionDetails || !activeObj) {
          return { ok: false, reason: 'no_focused_element', documentVersion: docNowOf() };
        }
        const expectedRes = await send('DOM.resolveNode', { backendNodeId: p.expectedBackendNodeId, executionContextId });
        expectedObj = expectedRes?.object?.objectId || '';
        if (!expectedObj) return { ok: false, reason: 'target_missing', documentVersion: docNowOf() };
        const onTargetRes = await send('Runtime.callFunctionOn', {
          objectId: expectedObj,
          functionDeclaration: scripts.functions.onTarget,
          arguments: [{ objectId: activeObj }],
          returnByValue: true
        });
        if (onTargetRes?.exceptionDetails || onTargetRes?.result?.value !== true) {
          return { ok: false, reason: 'focus_mismatch', documentVersion: docNowOf() };
        }
        const docPreKey = docNowOf();
        if (docPreKey !== p.expectedDocVersion) return { ok: false, reason: 'document_changed', documentVersion: docPreKey };
        await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
        return { ok: true, documentVersion: docNowOf() };
      } catch {
        return { ok: false, reason: 'unverified_focus', documentVersion: docNowOf() };
      } finally {
        if (activeObj) await send('Runtime.releaseObject', { objectId: activeObj }).catch(() => {});
        if (expectedObj) await send('Runtime.releaseObject', { objectId: expectedObj }).catch(() => {});
      }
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
  async function command(method,p,send,onIndicator,getDocVersion) {
    if(method.startsWith('DSH.')) return pageCommand(method,p,send,onIndicator,getDocVersion);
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
