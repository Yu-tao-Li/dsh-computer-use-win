const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

app.commandLine.appendSwitch('disable-gpu');
const root = process.env.WCU_E2E_UI_ROOT;
const repoRoot = process.env.WCU_REPO_ROOT || path.resolve(__dirname, '../..');
const scenario = process.env.WCU_E2E_SCENARIO || 'settings-vm-backends';
const payload = JSON.parse(process.env.WCU_E2E_PAYLOAD || '{}');
app.setPath('userData', path.join(root, 'user-data'));

async function main() {
  const win = new BrowserWindow({
    show: false,
    skipTaskbar: true,
    focusable: false,
    width: 960,
    height: 1200,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false,
      offscreen: true,
      backgroundThrottling: false,
    },
  });

  const evaluate = async code => {
    try {
      return await win.webContents.executeJavaScript(code, true);
    } catch (err) {
      const head = String(code).slice(0, 120).replace(/\s+/g, ' ');
      throw new Error(`executeJavaScript failed (${head}...): ${err.message}`);
    }
  };
  win.webContents.on('console-message', details => {
    if (details?.level === 'warning' || details?.level === 'error') {
      console.error('[renderer]', details.message);
    }
  });
  const until = async (code, timeoutMs = 15000) => {
    const end = Date.now() + timeoutMs;
    while (!await evaluate(`Boolean(${code})`)) {
      if (Date.now() > end) throw new Error(`UI condition timed out: ${code}`);
      await new Promise(r => setTimeout(r, 25));
    }
  };

  await win.loadURL('data:text/html,<html><meta charset="utf-8"><body style="background:white;color:%23203040"><div id="app"></div><div id="composer"></div></body></html>');

  await evaluate(`
    const nativeRequire = window.require;
    window.__React = nativeRequire(${JSON.stringify(process.env.WCU_REACT_ENTRY)});
    window.__ReactDOM = nativeRequire(${JSON.stringify(process.env.WCU_REACT_DOM_ENTRY)});
    window.require = undefined;
    window.__ModuleLoader__ = { load: entry => { window.clientModule = entry.factory(name => name === 'react' ? window.__React : nativeRequire(name)); } };
    window.__wcuUpdateDelayMs = -1;
    void 0;
  `);

  await evaluate(fs.readFileSync(path.join(repoRoot, 'mcp/client.js'), 'utf8'));

  const initialSettings = {
    mode: 'full',
    toolPreset: 'full',
    showChatControls: scenario.startsWith('composer-slot'),
    desktopTarget: 'quiet',
    vmBackend: 'hyperv',
    hypervVm: '',
    remoteHost: '',
    indicatorEnabled: true,
    indicatorText: 'DSH 正在控制电脑',
    indicatorPosition: 'top',
    indicatorIdleMs: 800,
    stopShortcut: '',
    browserFirst: true,
    browserVisible: true,
    browserApp: 'default',
    browserSignIn: false,
    browserAttachUser: false,
    ...payload.initialSettings,
  };

  await evaluate(`
    const store = new Map();
    Object.defineProperty(window, 'sessionStorage', {
      value: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) }
    });
    window.fetchCalls = [];
    window.probeByBackend = ${JSON.stringify(payload.probeByBackend || {
      hyperv: { ok: true, backend: 'hyperv', available: false, reason: 'home-edition', edition: 'CoreCountrySpecific' },
      winrm: { ok: true, backend: 'winrm', available: true, reason: null },
      wsb: { ok: true, backend: 'wsb', available: true, reason: null },
    })};
    window.sessionToolsState = ${JSON.stringify(payload.initialProjection || { computerUse: true, browser: true })};
    window.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = init.method || 'GET';
      const headers = init.headers || {};
      const body = init.body ? JSON.parse(init.body) : undefined;
      const call = { url: u, method, headers, body, done: false };
      window.fetchCalls.push(call);
      const jsonResponse = (status, ok, value) => ({
        status,
        ok,
        json: async () => {
          const out = typeof value === 'function' ? await value() : value;
          call.done = true;
          return out;
        },
      });
      if (u.startsWith('/dsh-computer-use-win/api/hyperv')) {
        if (method === 'GET') {
          const parsed = new URL(u, 'http://127.0.0.1');
          const backend = parsed.searchParams.get('backend') || 'hyperv';
          const res = window.probeByBackend[backend] || { ok: true, backend, available: true, reason: null };
          return jsonResponse(200, true, res);
        }
        if (method === 'POST') {
          return jsonResponse(200, true, { ok: true, missing: null });
        }
      }
      if (u.startsWith('/dsh-computer-use-win/api/session-tools')) {
        if (method === 'POST' && body && typeof body === 'object') {
          window.sessionToolsState = { ...window.sessionToolsState, ...body };
          window.notifyProjection?.(window.sessionToolsState);
          return jsonResponse(200, true, { ok: true, ...window.sessionToolsState });
        }
        return jsonResponse(200, true, { ok: true, ...window.sessionToolsState });
      }
      return jsonResponse(404, false, null);
    };
    window.V = ${JSON.stringify(require(path.join(repoRoot, 'package.json')).version)};
    window.snapshot = { value: ${JSON.stringify(initialSettings)}, revision: 1, writable: true };
    window.writes = [];
    window.listeners = new Set();
    window.scope = {
      getSnapshot: () => window.snapshot,
      subscribe: fn => { window.listeners.add(fn); return () => window.listeners.delete(fn); },
      load: async () => {},
      mutate: async (ops, revision) => {
        if (revision !== window.snapshot.revision) throw new Error('revision conflict');
        window.writes.push(ops);
        const value = { ...window.snapshot.value };
        for (const op of ops) value[op.path[0]] = JSON.parse(JSON.stringify(op.value));
        window.snapshot = { ...window.snapshot, value, revision: window.snapshot.revision + 1 };
        for (const fn of window.listeners) fn();
        return true;
      },
      set: async (field, value) => {
        window.writes.push([{ op: 'set', path: [field], value }]);
        window.snapshot = { ...window.snapshot, value: { ...window.snapshot.value, [field]: value }, revision: window.snapshot.revision + 1 };
        for (const fn of window.listeners) fn();
      },
    };
    window.entries = [];
    window.declaredSlots = ${JSON.stringify(payload.declaredSlots || [
      'settings.section',
      'settings.plugin.item',
      'tool.call.toolview',
      'conversation.chat.node',
      'conversation.input.left',
      'conversation.input.right',
    ])};
    window.commandCalls = [];
    window.projectionListeners = new Set();
    window.notifyProjection = next => {
      window.sessionToolsState = next;
      for (const fn of window.projectionListeners) fn();
    };
    window.ctx = {
      effect: fn => fn(),
      uiConversation: { events: { register: () => () => {} } },
      locale: { register: (_ns, dict) => { window.dictionary = dict; return () => {}; }, bind: () => key => window.dictionary.zh[key] },
      settingsScope: { bind: options => { window.namespace = options.namespace; return window.scope; } },
      configForms: {
        get: ns => { window.namespace = ns; return window.scope; },
        describe: () => ({ acceptView: view => { window.snapshot = view.snapshot; for (const fn of window.listeners) fn(); }, load: async () => {} }),
      },
      remote: ${payload.omitRemoteCommands ? '{}' : `{
        settings: {
          mutate: async (ns, ops, revision) => {
            await window.scope.mutate(ops, revision);
            return { ok: true, value: { ns, snapshot: window.snapshot } };
          }
        },
        commands: {
          execute: async (sessionId, line) => {
            window.commandCalls.push({ sessionId, line });
            const next = { ...window.sessionToolsState };
            if (/off|false|disable/i.test(line)) { next.computerUse = false; next.browser = false; }
            else if (/on|true|enable/i.test(line)) { next.computerUse = true; next.browser = true; }
            else { next.computerUse = !next.computerUse; }
            window.notifyProjection(next);
            return { ok: true, value: { commandId: 'cmd-1', result: { kind: 'success', text: 'ok' } } };
          }
        }
      }`},
      slots: {
        inject: (name, fn) => {
          if (!window.declaredSlots.includes(name)) return () => {};
          const res = fn();
          if (res && typeof res.next === 'function') for (const _ of res) {}
          return res;
        },
        register: (entry, comp) => {
          if (!window.declaredSlots.includes(entry.name)) {
            throw new Error('Undeclared slot: ' + entry.name);
          }
          window.entries.push({ entry, comp });
          return () => {};
        },
      },
      inject: (names, fn) => {
        const available = new Set(['uiConversation', 'remote.settings', 'configForms', 'settingsScope', 'remote', 'remote.commands', 'sessionProjections']);
        if (${Boolean(payload.omitOptionalHostServices)}) {
          available.delete('remote.commands');
          available.delete('sessionProjections');
        }
        if (names.every(n => available.has(n) || n === 'uiConversation' || n === 'remote.settings' || n === 'configForms')) {
          fn(window.ctx);
        }
      },
    };
    window.clientModule.apply(window.ctx);
    window.page = window.entries.find(x => x.entry.name === 'settings.section');
    window.settingsRoot = window.__ReactDOM.createRoot(document.getElementById('app'));
    window.__settingsCommitWaiters = [];
    window.__settingsBumpCommit = null;
    function SettingsCommitHost({ Comp, props }) {
      const [commitTick, setCommitTick] = window.__React.useState(0);
      window.__settingsBumpCommit = () => setCommitTick(n => n + 1);
      window.__React.useEffect(() => {
        const list = window.__settingsCommitWaiters.splice(0);
        for (const fn of list) fn(commitTick);
      }, [commitTick]);
      return window.__React.createElement(Comp, props);
    }
    window.__wcuDrainMicrotasks = () => new Promise(resolve => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => resolve();
      ch.port2.postMessage(0);
    });
    window.__wcuFlushSettingsCommit = async () => {
      await window.__wcuDrainMicrotasks();
      if (typeof window.__settingsBumpCommit !== 'function') return;
      await new Promise(resolve => {
        window.__settingsCommitWaiters.push(resolve);
        window.__settingsBumpCommit();
      });
    };
    window.renderSettings = (lang = 'zh') => {
      if (!window.page) return false;
      const Comp = window.page.comp;
      window.settingsRoot.render(window.__React.createElement(SettingsCommitHost, {
        Comp,
        props: { ...window.page.entry.inject?.(), t: k => window.dictionary[lang][k] ?? k },
      }));
      return true;
    };
    void 0;
  `);

  let result = {};

  if (scenario === 'settings-vm-backends') {
    await evaluate(`window.renderSettings('zh');`);
    await until(`document.getElementById('wincu-page-desktopTarget')`);
    await evaluate(`(e=>{Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(e,'hyperv');e.dispatchEvent(new Event('change',{bubbles:true}))})(document.getElementById('wincu-page-desktopTarget'))`);
    await until(`document.querySelector('[data-wincu-hyperv-steps]') && window.fetchCalls.some(c => c.url.includes('/api/hyperv') && c.done)`);
    await evaluate(`window.__wcuFlushSettingsCommit()`);
    const hypervProbeWait = await evaluate(`window.fetchCalls.some(c => c.url.includes('/api/hyperv') && c.done)`);
    // Hyper-V without a machine name waits: nothing is saved and Configure stays off.
    await until(`Boolean(document.querySelector('[data-wincu-vm-held]'))`);
    const configureBtnDisabledBeforeSave = await evaluate(`Boolean(document.querySelector('.wcu-hyperv-action button')?.disabled) && window.snapshot.value.desktopTarget !== 'hyperv'`);
    const hasWsbRadio = await evaluate(`Boolean(document.getElementById('wincu-page-vmBackend-wsb'))`);
    assert.ok(hasWsbRadio, 'Issue #105 UI missing #wincu-page-vmBackend-wsb radio button');
    // Windows Sandbox needs no name or address, so choosing it applies at once.
    await evaluate(`document.getElementById('wincu-page-vmBackend-wsb').click()`);
    await until(`window.fetchCalls.some(c => c.url.includes('backend=wsb') && c.done) && window.snapshot.value.desktopTarget === 'hyperv' && window.snapshot.value.vmBackend === 'wsb'`);
    await evaluate(`window.__wcuFlushSettingsCommit()`);
    const hasTargetInputInWsb = await evaluate(`Boolean(document.getElementById('wincu-page-hypervVm') || document.getElementById('wincu-page-remoteHost'))`);
    assert.equal(hasTargetInputInWsb, false, 'WSB mode must not render hypervVm or remoteHost input');
    await until(`Boolean(document.querySelector('.wcu-hyperv-action button') && !document.querySelector('.wcu-hyperv-action button').disabled)`);
    await evaluate(`document.querySelector('.wcu-hyperv-action button').click()`);
    await until(`window.fetchCalls.some(c => c.url === '/dsh-computer-use-win/api/hyperv' && c.method === 'POST' && c.done) && Boolean(document.querySelector('[data-wincu-hyperv-result]'))`);
    const postConfigureCalls = await evaluate(`window.fetchCalls.filter(c => c.url === '/dsh-computer-use-win/api/hyperv' && c.method === 'POST')`);
    const configureResultTone = await evaluate(`document.querySelector('[data-wincu-hyperv-result]')?.getAttribute('data-tone') || null`);
    result = {
      ok: true,
      hypervProbeWait,
      hasWsbRadio,
      hasTargetInputInWsb,
      configureBtnDisabledBeforeSave,
      postConfigureCalls,
      configureResultTone,
      fetchCalls: await evaluate(`window.fetchCalls`),
    };
  } else if (scenario === 'settings-decoupling') {
    await evaluate(`window.renderSettings('zh');`);
    await until(`document.getElementById('wincu-page-desktopTarget')?.value==='quiet'`);
    const cuSwitch = await evaluate(`Boolean(document.getElementById('wincu-page-computerUseEnabled'))`);
    const brSwitch = await evaluate(`Boolean(document.getElementById('wincu-page-browserEnabled'))`);
    assert.ok(cuSwitch, 'Issue #104 UI missing #wincu-page-computerUseEnabled toggle');
    assert.ok(brSwitch, 'Issue #104 UI missing #wincu-page-browserEnabled toggle');
    // Each switch applies as it is clicked.
    await evaluate(`document.getElementById('wincu-page-computerUseEnabled').click()`);
    await until(`window.snapshot.value.computerUseEnabled === false`);
    assert.equal(await evaluate(`window.snapshot.value.browserEnabled`), true, 'Disabling computerUseEnabled must not disable browserEnabled');
    await evaluate(`document.getElementById('wincu-page-browserEnabled').click()`);
    await until(`window.snapshot.value.browserEnabled === false`);
    const attachDisabled = await evaluate(`Boolean(document.getElementById('wincu-page-browserAttachUser')?.disabled) || !document.getElementById('wincu-page-browserAttachUser')`);
    await evaluate(`document.getElementById('wincu-page-browserEnabled').click()`);
    await until(`window.snapshot.value.browserEnabled === true && !document.getElementById('wincu-page-browserAttachUser').disabled`);
    result = { ok: true, cuSwitch, brSwitch, attachDisabled, saved: await evaluate(`window.snapshot.value`) };
  } else if (scenario === 'composer-slot') {
    const slotEntries = await evaluate(`window.entries.filter(e => e.entry.name === 'conversation.input.left' || e.entry.name === 'conversation.input.right').map(e => ({ name: e.entry.name, key: e.entry.key }))`);
    assert.ok(slotEntries.length > 0, 'Issue #104 Part 2 missing conversation.input.left or conversation.input.right slot registration');
    await evaluate(`
      const slotItem = window.entries.find(e => e.entry.name === 'conversation.input.left' || e.entry.name === 'conversation.input.right');
      const Comp = slotItem.comp;
      window.composerRoot = window.__ReactDOM.createRoot(document.getElementById('composer'));
      function Wrapper() {
        const [, force] = window.__React.useState(0);
        window.__React.useEffect(() => {
          const cb = () => force(x => x + 1);
          window.projectionListeners.add(cb);
          return () => window.projectionListeners.delete(cb);
        }, []);
        const useProjection = key => window.sessionToolsState;
        return window.__React.createElement(Comp, {
          sessionId: 'sess-e2e-1',
          useProjection,
          useSession: () => ({ id: 'sess-e2e-1', locked: ${Boolean(payload.locked)} }),
          useInput: () => ({ text: '', locked: ${Boolean(payload.locked)} }),
          t: k => (window.dictionary?.zh?.[k] ?? k),
        });
      }
      window.composerRoot.render(window.__React.createElement(Wrapper));
    `);
    await until(`document.querySelector('#composer button')`);
    const disabledWhenLocked = await evaluate(`Boolean(document.querySelector('#composer button').disabled)`);
    if (!payload.locked) {
      await evaluate(`if(!document.querySelector('[data-wincu-composer-master]'))document.querySelector('#composer button').click()`);
      await until("document.querySelector('[data-wincu-composer-master]')?.disabled===false");
      await evaluate("document.querySelector('[data-wincu-composer-master]').click()");
      await until(`window.commandCalls.length > 0 || window.fetchCalls.some(c => c.url.includes('/api/session-tools') && c.done)`);
    }
    result = {
      ok: true,
      slotEntries,
      disabledWhenLocked,
      commandCalls: await evaluate(`window.commandCalls`),
      fetchCalls: await evaluate(`window.fetchCalls`),
      finalState: await evaluate(`window.sessionToolsState`),
    };
  } else if (scenario === 'composer-slot-adversarial') {
    await evaluate(`
      const slotItem = window.entries.find(e => e.entry.name === 'conversation.input.left' || e.entry.name === 'conversation.input.right');
      const Comp = slotItem.comp;
      window.composerRoot = window.__ReactDOM.createRoot(document.getElementById('composer'));
      window.advMode = { sid: 'sess-adv-proj', useProj: true, openState: 'open', cmdBehavior: 'error-shape', postStatus: 200, slowPost: false };
      window.advSessionStates = {
        'sess-adv-proj': { computerUse: true, browser: true, globalComputerUse: true, globalBrowser: true },
        'sess-adv-fetch': { computerUse: true, browser: true, globalComputerUse: true, globalBrowser: true },
        'sess-adv-a': { computerUse: true, browser: true, globalComputerUse: true, globalBrowser: true },
        'sess-adv-b': { computerUse: true, browser: true, globalComputerUse: true, globalBrowser: true },
      };
      window.slowPostResolvers = [];
      window.fetch = async (url, init = {}) => {
        const u = String(url);
        const method = init.method || 'GET';
        const headers = init.headers || {};
        const body = init.body ? JSON.parse(init.body) : undefined;
        const call = { url: u, method, headers, body, done: false };
        window.fetchCalls.push(call);
        const jsonResponse = (status, ok, value) => ({
          status,
          ok,
          json: async () => {
            const out = typeof value === 'function' ? await value() : value;
            call.done = true;
            return out;
          },
        });
        if (u.startsWith('/dsh-computer-use-win/api/session-tools')) {
          if (method === 'GET') {
            const parsed = new URL(u, 'http://127.0.0.1');
            const sid = parsed.searchParams.get('sessionId') || 'sess-adv-fetch';
            return jsonResponse(200, true, { ok: true, sessionId: sid, ...(window.advSessionStates[sid] || window.sessionToolsState) });
          }
          if (method === 'POST') {
            if (window.advMode.slowPost) {
              return await new Promise(resolve => {
                window.slowPostResolvers.push(() => resolve(jsonResponse(
                  200,
                  true,
                  { ok: true, sessionId: body.sessionId, computerUse: false, browser: false, globalComputerUse: true, globalBrowser: true },
                )));
              });
            }
            if (window.advMode.postStatus !== 200) {
              return jsonResponse(window.advMode.postStatus, false, { ok: false });
            }
            const next = { ...(window.advSessionStates[body.sessionId] || window.sessionToolsState), ...body };
            window.advSessionStates[body.sessionId] = next;
            return jsonResponse(200, true, { ok: true, sessionId: body.sessionId, ...next });
          }
        }
        return jsonResponse(404, false, null);
      };
      window.ctx.remote.commands.execute = async (sessionId, line) => {
        window.commandCalls.push({ sessionId, line });
        if (window.advMode.cmdBehavior === 'error-shape') {
          return { ok: true, value: { commandId: 'cmd-err-shape', result: { kind: 'error', text: 'Usage error' } } };
        }
        return { ok: true, value: { commandId: 'cmd-ok', result: { kind: 'success', text: 'ok' } } };
      };
      window.__advCommitWaiters = [];
      window.__advBumpCommit = null;
      function AdvCommitHost({ mode }) {
        const [commitTick, setCommitTick] = window.__React.useState(0);
        window.__advBumpCommit = () => setCommitTick(n => n + 1);
        window.__React.useEffect(() => {
          const list = window.__advCommitWaiters.splice(0);
          for (const fn of list) fn(commitTick);
        }, [commitTick, mode.sid, mode.useProj, mode.openState]);
        return window.__React.createElement(Comp, {
          sessionId: mode.sid,
          useProjection: () => mode.useProj ? window.advSessionStates[mode.sid] : undefined,
          useSession: sel => sel({ id: mode.sid, openState: mode.openState }),
          useInput: sel => sel({ text: '' }),
          t: k => (window.dictionary?.en?.[k] ?? k),
        });
      }
      window.__wcuFlushAdvCommit = async () => {
        await window.__wcuDrainMicrotasks();
        if (typeof window.__advBumpCommit !== 'function') return;
        await new Promise(resolve => {
          window.__advCommitWaiters.push(resolve);
          window.__advBumpCommit();
        });
      };
      window.renderAdv = (patch = {}) => {
        Object.assign(window.advMode, patch);
        window.composerRoot.render(window.__React.createElement(AdvCommitHost, { mode: { ...window.advMode } }));
      };
      window.renderAdv();
    `);
    await until(`document.querySelector('[data-wincu-composer-toggle="on"]')`);

    // 1a. Live globalCapsStore update overrides populated proj (Bug #2)
    await evaluate(`window.scope.mutate([{ op: 'set', path: ['computerUseEnabled'], value: false }, { op: 'set', path: ['browserEnabled'], value: false }], window.snapshot.revision)`);
    await until(`document.querySelector('#composer .wcu-composer-pill')?.dataset.active === 'false' && document.querySelector('#composer button')?.disabled === true`);
    const projAfterGlobalDisable = await evaluate(`({ active: document.querySelector('#composer .wcu-composer-pill').dataset.active, disabled: document.querySelector('#composer button').disabled, label: document.querySelector('.wcu-composer-label').textContent })`);
    assert.deepEqual(projAfterGlobalDisable, { active: 'false', disabled: true, label: 'Control off' });

    // Restore global caps for remaining tests
    await evaluate(`window.scope.mutate([{ op: 'set', path: ['computerUseEnabled'], value: true }, { op: 'set', path: ['browserEnabled'], value: true }], window.snapshot.revision)`);
    await until(`document.querySelector('#composer .wcu-composer-pill')?.dataset.active === 'true' && document.querySelector('#composer button')?.disabled === false`);

    // 1b. Live globalCapsStore update overrides populated HTTP sameFetched (Bug #2)
    await evaluate(`window.renderAdv({ sid: 'sess-adv-fetch', useProj: false })`);
    await until(`window.fetchCalls.some(c => c.method === 'GET' && c.url.includes('sess-adv-fetch') && c.done)`);
    await evaluate(`window.__wcuFlushAdvCommit()`);
    await until(`document.querySelector('#composer .wcu-composer-pill')?.dataset.active === 'true'`);
    await evaluate(`window.scope.mutate([{ op: 'set', path: ['computerUseEnabled'], value: false }, { op: 'set', path: ['browserEnabled'], value: false }], window.snapshot.revision)`);
    await until(`document.querySelector('#composer .wcu-composer-pill')?.dataset.active === 'false' && document.querySelector('#composer button')?.disabled === true`);
    const fetchedAfterGlobalDisable = await evaluate(`({ active: document.querySelector('#composer .wcu-composer-pill').dataset.active, disabled: document.querySelector('#composer button').disabled, label: document.querySelector('.wcu-composer-label').textContent })`);
    assert.deepEqual(fetchedAfterGlobalDisable, { active: 'false', disabled: true, label: 'Control off' });
    await evaluate(`window.scope.mutate([{ op: 'set', path: ['computerUseEnabled'], value: true }, { op: 'set', path: ['browserEnabled'], value: true }], window.snapshot.revision)`);
    await until(`document.querySelector('#composer .wcu-composer-pill')?.dataset.active === 'true' && document.querySelector('#composer button')?.disabled === false`);

    // 2. remoteCommands.execute returning { value: { commandId, result: { kind: 'error' } } } falls back to HTTP POST & surfaces error on HTTP failure (Bug #3)
    await evaluate(`window.fetchCalls = []; window.commandCalls = []; window.renderAdv({ sid: 'sess-adv-proj', useProj: true, cmdBehavior: 'error-shape', postStatus: 200 });`);
    await until(`document.querySelector('#composer .wcu-composer-pill')?.dataset.active === 'true' && !document.querySelector('#composer button').disabled`);
    await evaluate(`if(!document.querySelector('[data-wincu-composer-master]'))document.querySelector('#composer button').click()`);
    await until("document.querySelector('[data-wincu-composer-master]')?.disabled===false");
    await evaluate("document.querySelector('[data-wincu-composer-master]').click()");
    await until(`window.fetchCalls.some(c => c.method === 'POST' && c.body?.sessionId === 'sess-adv-proj' && c.done) && document.querySelector('#composer button')?.disabled === false`);
    await evaluate(`window.__wcuFlushAdvCommit()`);
    await evaluate(`window.fetchCalls = []; window.advMode.postStatus = 500; if(!document.querySelector('[data-wincu-composer-master]'))document.querySelector('#composer button').click()`);
    await until("document.querySelector('[data-wincu-composer-master]')?.disabled===false");
    await evaluate("document.querySelector('[data-wincu-composer-master]').click()");
    await until(`window.fetchCalls.some(c => c.method === 'POST' && c.body?.sessionId === 'sess-adv-proj' && c.done) && Boolean(document.querySelector('.wcu-composer-error'))`);
    const errorBannerText = await evaluate(`document.querySelector('.wcu-composer-error').textContent`);
    assert.ok(errorBannerText.length > 0);

    // 3. Rapid session-switch stale-POST race (Bug #4 coverage)
    await evaluate(`window.fetchCalls = []; window.renderAdv({ sid: 'sess-adv-a', useProj: true, cmdBehavior: 'error-shape', postStatus: 200, slowPost: true });`);
    await until(`document.querySelector('#composer .wcu-composer-pill')?.dataset.active === 'true' && !document.querySelector('#composer button').disabled`);
    await evaluate(`if(!document.querySelector('[data-wincu-composer-master]'))document.querySelector('#composer button').click()`);
    await until("document.querySelector('[data-wincu-composer-master]')?.disabled===false");
    await evaluate("document.querySelector('[data-wincu-composer-master]').click()");
    await until(`window.slowPostResolvers.length === 1 && document.querySelector('#composer button').disabled === true`);
    await evaluate(`window.renderAdv({ sid: 'sess-adv-b' })`);
    await until(`document.querySelector('#composer button').disabled === false`);
    await evaluate(`window.renderAdv({ sid: 'sess-adv-a' })`);
    await until(`document.querySelector('#composer button').disabled === false`);
    await evaluate(`window.slowPostResolvers.shift()()`);
    await until(`window.fetchCalls.some(c => c.method === 'POST' && c.body?.sessionId === 'sess-adv-a' && c.done)`);
    await evaluate(`window.__wcuFlushAdvCommit()`);
    const pillActiveAfterStalePost = await evaluate(`document.querySelector('#composer .wcu-composer-pill').dataset.active`);
    assert.equal(pillActiveAfterStalePost, 'true', 'Stale POST resolution after A->B->A switch must be ignored');

    // 4. sessionSnap.openState !== 'open' ('error', 'loading') disables ComposerToggle (Bug #4)
    await evaluate(`window.renderAdv({ sid: 'sess-adv-a', openState: 'error' })`);
    await until(`document.querySelector('#composer button').disabled === true`);
    await evaluate(`window.renderAdv({ sid: 'sess-adv-a', openState: 'loading' })`);
    await until(`document.querySelector('#composer button').disabled === true`);
    await evaluate(`window.renderAdv({ sid: 'sess-adv-a', openState: 'open' })`);
    await until(`document.querySelector('#composer button').disabled === false`);

    result = {
      ok: true,
      projAfterGlobalDisable,
      fetchedAfterGlobalDisable,
      errorBannerShownOnPostFailure: true,
      pillActiveAfterStalePost,
      openStateGuardVerified: true,
    };
  } else if (scenario === 'legacy-slots-missing') {
    const rendered = await evaluate(`window.renderSettings('zh')`);
    assert.equal(rendered, true, 'settings.section must still mount when conversation.input.* slots are absent');
    await until(`document.getElementById('wincu-page-tool-screenshot')`);
    result = { ok: true, rendered, entryNames: await evaluate(`window.entries.map(e => e.entry.name)`) };
  } else {
    throw new Error(`Unknown Electron UI scenario: ${scenario}`);
  }

  console.log(JSON.stringify(result));
}

app.whenReady()
  .then(main)
  .then(() => app.exit(0))
  .catch(err => {
    console.error(err?.stack || err?.message || String(err));
    app.exit(1);
  });
