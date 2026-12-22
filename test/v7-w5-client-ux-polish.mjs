// W5-14 Client Workbench UX Polish end-to-end Electron acceptance suite:
// Verifies all 7 high-impact UX fixes against built mcp/client.js:
// 1. DoctorPanel WSL2 dedicated diagnostics card (pure Windows hidden, NAT warn + .wslconfig copy + pipe boundary, Mirrored ok, /wincu doctor passthrough)
// 2. Doctor jump to extension guide smooth scrollIntoView + highlight + 1-second redacted troubleshoot summary copy (DoctorPanel & failed SeriesRow)
// 3. Settings slim contract (removed presets/density/logo, promo above title in default & [data-wincu-native], lane notes hidden) and green DoctorPanel two-way auto-collapse
// 4. TaskCard inline HandoffCard vs global HandoffDock mutual exclusion (zero double-display) + STALE_REVISION silent refresh + TaskCard soft pause button
// 5. SeriesRow -> POST /api/turn-report preserves server rich timeline (omits calls on primary request, passes sessionId/turn/turnId, falls back only when server has 0 steps)
// 6. Actionable bilingual (zh/en) friendly error mapping across SeriesRow, TaskCard, and HandoffCard for all required desktop/cross-lane error codes
// 7. Save as Workflow support & clear status for desktop, hybrid, and browser turns
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-v7-w5-ux-'));

function electronRunner() {
  const { app, BrowserWindow } = require('electron');
  const fs = require('node:fs');
  const path = require('node:path');
  const assert = require('node:assert/strict');

  app.commandLine.appendSwitch('disable-gpu');
  app.setPath('userData', path.join(process.env.WCU_W5_TEST_ROOT, 'user-data'));

  app.whenReady().then(async () => {
    const win = new BrowserWindow({
      show: false,
      width: 1024,
      height: 1280,
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false,
        sandbox: false,
        offscreen: true,
        backgroundThrottling: false,
      },
    });

    const evalJs = async (code) => {
      try {
        return await win.webContents.executeJavaScript(code);
      } catch (error) {
        throw new Error('W5 UX renderer evaluation failed: ' + code.slice(0, 220) + '\n' + error.message, { cause: error });
      }
    };

    const waitFor = async (expr, timeoutMs = 10000) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        if (await evalJs('Boolean(' + expr + ')')) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error('Timed out waiting for: ' + expr);
    };

    await win.loadURL('data:text/html,<html><meta charset="utf-8"><body style="font-family:Arial;padding:16px;background:white;color:%231f2329"><div id="app"></div><div id="chat"></div></body></html>');

    await evalJs(
      'const nativeRequire = window.require;' +
      'window.__React = nativeRequire(' + JSON.stringify(process.env.WCU_REACT_ENTRY) + ');' +
      'window.__ReactDOM = nativeRequire(' + JSON.stringify(process.env.WCU_REACT_DOM_BASE) + ');' +
      'window.__ReactDOMClient = nativeRequire(' + JSON.stringify(process.env.WCU_REACT_DOM_CLIENT) + ');' +
      'window.require = undefined;' +
      'window.__wcuUpdateDelayMs = -1;' +
      'window.__wcuEnableTestHooks = true;' +
      'const lsMap = new Map();' +
      'Object.defineProperty(window, "localStorage", { value: { getItem: k => lsMap.has(k) ? lsMap.get(k) : null, setItem: (k, v) => lsMap.set(k, String(v)), removeItem: k => lsMap.delete(k), clear: () => lsMap.clear() }, configurable: true });' +
      'window.__copiedTexts = [];' +
      'Object.defineProperty(navigator, "clipboard", { value: { writeText: async t => { window.__copiedTexts.push(String(t)); } }, configurable: true });' +
      'window.__scrollCalls = [];' +
      'const origScrollIntoView = Element.prototype.scrollIntoView;' +
      'Element.prototype.scrollIntoView = function(opts) { window.__scrollCalls.push({ tag: this.tagName, guide: this.getAttribute("data-wincu-extension-guide"), personal: this.hasAttribute("data-wincu-personal-browser"), opts: opts || null }); if (origScrollIntoView) try { origScrollIntoView.call(this, opts); } catch {} };' +
      'window.__ModuleLoader__ = { load: entry => { window.clientModule = entry.factory(name => name === "react" ? window.__React : name === "react-dom" ? window.__ReactDOM : name === "react-dom/client" ? window.__ReactDOMClient : nativeRequire(name)); } };' +
      'void 0;'
    );

    await evalJs(fs.readFileSync(path.join(process.env.WCU_REPO_ROOT, 'mcp/client.js'), 'utf8'));

    await evalJs(`
      window.__apiCalls = [];
      const baseOkLayers = () => ([
        { index: 1, id: 'desktop_backend', status: 'ok', code: 'OK', summary: 'Desktop backend ready', detail: 'Normal privilege', fix: null, askDshPromptKey: null },
        { index: 2, id: 'extension_pipe', status: 'ok', code: 'OK', summary: 'Named pipe listening', detail: 'User-only DACL', fix: null, askDshPromptKey: null },
        { index: 3, id: 'extension_connection', status: 'ok', code: 'OK', summary: 'Edge connected', detail: 'v0.2.0', fix: null, askDshPromptKey: null },
        { index: 4, id: 'target_probe', status: 'ok', code: 'OK', summary: 'Target page ready', detail: '1 tab', fix: null, askDshPromptKey: null },
      ]);

      window.__doctorState = {
        ok: true,
        overall: 'ok',
        checkedAt: Date.now(),
        summaryCounts: { ok: 4, warn: 0, error: 0 },
        layers: baseOkLayers(),
        wsl2: { id: 'wsl2', applicable: false, status: 'ok', code: 'NOT_APPLICABLE', summary: 'Not WSL2', detail: 'win32', facts: { isWsl: false }, recommendations: [] },
        hibernation: { hibernated: false, hibernationCount: 0 },
        fixActions: [],
      };
      window.__baseOkLayers = baseOkLayers;

      window.__extensionState = {
        ok: true,
        available: true,
        folder: 'C:\\\\Users\\\\Alice\\\\AppData\\\\Local\\\\dsh\\\\ext',
        browsers: [
          { id: 'edge', installed: true, registered: true, connected: false, page: 'edge://extensions', store: 'https://microsoftedge.microsoft.com/addons/detail/test' },
          { id: 'chrome', installed: true, registered: true, connected: false, page: 'chrome://extensions', store: 'https://chromewebstore.google.com/detail/test' },
        ],
      };

      window.__handoffSnapshot = {
        ok: true,
        state: 'idle',
        privacyCurtain: false,
        active: null,
        current: null,
        bySession: {},
        revision: 1,
      };
      window.__nextHandoffPostReply = null;
      window.__turnReportMode = 'server_timeline';
      window.__nextDraftFromTurnReply = null;

      window.fetch = async (url, init = {}) => {
        const u = String(url);
        const method = String(init.method || 'GET').toUpperCase();
        const headers = init.headers || {};
        const body = init.body ? JSON.parse(init.body) : undefined;
        window.__apiCalls.push({ url: u, method, headers, body });
        const jsonRes = (status, data) => ({ status, ok: status >= 200 && status < 300, json: async () => data });

        if (u.startsWith('/dsh-computer-use-win/api/npm-update')) return jsonRes(404, {});
        if (u.startsWith('/dsh-computer-use-win/api/browser-signin')) return jsonRes(404, {});
        if (u.startsWith('/dsh-computer-use-win/api/browser-extension')) return jsonRes(window.__extensionStatus ?? 200, window.__extensionState);
        if (u.startsWith('/dsh-computer-use-win/api/handoff/stream')) return { status: 404, ok: false, body: null, json: async () => ({}) };

        if (u.startsWith('/dsh-computer-use-win/api/doctor')) {
          if (headers['x-wcu-request'] !== '1') return jsonRes(403, { ok: false, error: 'FORBIDDEN' });
          return jsonRes(window.__doctorStatus ?? 200, window.__doctorState);
        }

        if (u.startsWith('/dsh-computer-use-win/api/handoff')) {
          if (headers['x-wcu-request'] !== '1') return jsonRes(403, { ok: false, error: 'FORBIDDEN' });
          if (method === 'GET') return jsonRes(200, window.__handoffSnapshot);
          if (method === 'POST') {
            if (window.__nextHandoffPostReply) {
              const reply = window.__nextHandoffPostReply;
              window.__nextHandoffPostReply = null;
              if (reply.nextSnapshot) window.__handoffSnapshot = reply.nextSnapshot;
              return jsonRes(reply.status, reply.data);
            }
            if (body.op === 'pause') {
              const rec = {
                handoffId: 'hf-ux-1',
                state: 'paused_by_user',
                privacyCurtain: true,
                outcomeState: 'not_dispatched',
                riskLevel: 'medium',
                revision: 2,
                sessionId: body.sessionId || 'sess-ux-1',
                where: { domain: 'app.example.test', windowTitle: 'Demo App' },
                whatToDo: { headline: 'Paused by user', instruction: 'Finish manual check' },
              };
              window.__handoffSnapshot = { ok: true, state: 'paused_by_user', privacyCurtain: true, active: rec, current: rec, bySession: {}, revision: 2 };
              return jsonRes(200, { ok: true, state: 'paused_by_user', handoff: rec });
            }
            window.__handoffSnapshot = { ok: true, state: 'idle', privacyCurtain: false, active: null, current: null, bySession: {}, revision: 9 };
            return jsonRes(200, { ok: true, state: 'idle' });
          }
        }

        if (u.startsWith('/dsh-computer-use-win/api/turn-report') && method === 'POST') {
          if (headers['x-wcu-request'] !== '1') return jsonRes(403, { ok: false, error: 'FORBIDDEN' });
          if (window.__turnReportMode === 'server_timeline') {
            // Simulate rich backend timeline when calls is omitted
            const hasServerData = !('calls' in body);
            return jsonRes(200, {
              ok: true,
              format: 'html',
              fileName: 'wincu-report-rich.html',
              filePath: 'C:/Reports/wincu-report-rich.html',
              stepCount: hasServerData ? 3 : body.calls.length,
              embeddedScreenshots: hasServerData ? 2 : 0,
              totalDurationMs: hasServerData ? 1450 : 0,
              html: '<!doctype html><html><body>Rich Report</body></html>',
            });
          }
          // Empty server timeline mode: returns 0 steps without calls, uses fallback calls when sent
          if (!Array.isArray(body.calls)) {
            return jsonRes(200, {
              ok: true,
              format: 'html',
              fileName: 'wincu-report-empty.html',
              stepCount: 0,
              embeddedScreenshots: 0,
              totalDurationMs: 0,
              html: '<!doctype html><html><body>Empty</body></html>',
            });
          }
          return jsonRes(200, {
            ok: true,
            format: 'html',
            fileName: 'wincu-report-fallback.html',
            filePath: 'C:/Reports/wincu-report-fallback.html',
            stepCount: body.calls.length,
            embeddedScreenshots: body.calls.filter((c) => Boolean(c.screenshotPath)).length,
            totalDurationMs: 0,
            html: '<!doctype html><html><body>Fallback Report</body></html>',
          });
        }

        if (u.startsWith('/dsh-computer-use-win/api/workflows') && method === 'POST' && body.op === 'draft-from-turn') {
          if (window.__nextDraftFromTurnReply) {
            const r = window.__nextDraftFromTurnReply;
            window.__nextDraftFromTurnReply = null;
            return jsonRes(r.status, r.data);
          }
          return jsonRes(200, {
            ok: true,
            draftId: 'draft-default',
            stepCount: 2,
            draft: { draftId: 'draft-default', kind: 'browser_workflow_draft', title: 'Flow', steps: [{}, {}] },
          });
        }

        if (u.startsWith('/dsh-computer-use-win/api/workflows') && method === 'GET') {
          return jsonRes(200, { ok: true, workflows: [], drafts: [], pendingDriftTotal: 0 });
        }
        if (u.startsWith('/dsh-computer-use-win/api/experience')) {
          return jsonRes(200, { ok: true, notes: 0, pending: 0, reviewing: false, apps: [], workflows: [] });
        }
        if (u.startsWith('/dsh-computer-use-win/api/recipes')) {
          return jsonRes(200, { ok: true, recipes: [] });
        }
        return jsonRes(404, {});
      };

      window.snapshot = {
        value: {
          computerUseEnabled: true,
          browserEnabled: true,
          showChatControls: true,
          desktopTarget: 'quiet',
          browserExtension: true,
          learningMode: 'explicit',
          mode: 'lite',
        },
        revision: 1,
        writable: true,
      };
      window.listeners = new Set();
      window.scope = {
        getSnapshot: () => window.snapshot,
        subscribe: (fn) => { window.listeners.add(fn); return () => window.listeners.delete(fn); },
        load: async () => {},
        mutate: async () => true,
      };
      window.slotsMap = new Map();
      const ctx = {
        effect: (fn) => { fn(); },
        locale: {
          register: (_ns, dict) => { window.dict = dict; return () => {}; },
          bind: () => (k) => window.dict.zh[k] ?? k,
        },
        slots: {
          inject: (_n, f) => { const out = f(); if (out && typeof out.next === 'function') for (const _ of out) {} },
          register: (entry, component) => { window.slotsMap.set(entry.name + ':' + (entry.key || entry.id || ''), { entry, component }); return () => {}; },
        },
        uiConversation: { events: { register: () => () => {} } },
        configForms: { get: () => window.scope, describe: () => ({ acceptView: () => {}, load: async () => {} }) },
        inject: (names, fn) => { if (names.includes('uiConversation') || names.includes('configForms')) fn(ctx); },
      };
      window.clientModule.apply(ctx);
      window.tZh = (k) => window.dict.zh[k] ?? k;
      window.tEn = (k) => window.dict.en[k] ?? k;
      window.settingsRoot = window.__ReactDOMClient.createRoot(document.getElementById('app'));
      window.chatRoot = window.__ReactDOMClient.createRoot(document.getElementById('chat'));
      window.settingsSlot = window.slotsMap.get('settings.section:computer-use');
      window.TaskCard = window.slotsMap.get('conversation.chat.node:wincu-tasks').component;
      window.SeriesRow = window.slotsMap.get('conversation.chat.node:wincu-series').component;
      window.WincuCmd = window.slotsMap.get('conversation.chat.commandview:wincu').component;
      window.settingsRoot.render(window.__React.createElement(window.settingsSlot.component, { ...window.settingsSlot.entry.inject(), t: window.tZh }));
      void 0;
    `);

    // =========================================================================
    // Suite 3 & 1a: Pure Windows + healthy Doctor -> auto-collapsed; slim CSS active; removed presets/density/logo + no WSL2 card
    // =========================================================================
    await waitFor("window.__apiCalls.some(c => c.url === '/dsh-computer-use-win/api/doctor') && document.querySelectorAll('[data-wincu-settings] > section').length === 6");
    const slimState = await evalJs(`(() => {
      const root = document.querySelector('[data-wincu-settings]');
      const doc = document.querySelector('[data-wincu-doctor]');
      const laneNote = document.querySelector('.wcu-lane-note');
      const intro = document.querySelector('.wcu-header > p:not(.wcu-notice)');
      const sec = document.querySelector('[data-wincu-settings] > section');
      const community = document.querySelector('[data-wincu-community]');
      const titleRow = document.querySelector('.wcu-title-row');
      const promoAboveTitleDefault = Boolean(community && titleRow && community.getBoundingClientRect().bottom <= titleRow.getBoundingClientRect().top);
      const hadNative = root.hasAttribute('data-wincu-native');
      root.setAttribute('data-wincu-native', 'true');
      let nativeTitleOrder = null;
      let promoAboveTitleNative = false;
      let nativeCommunityBorder = null;
      try {
        nativeTitleOrder = getComputedStyle(titleRow).order;
        promoAboveTitleNative = Boolean(community && titleRow && community.getBoundingClientRect().bottom <= titleRow.getBoundingClientRect().top);
        nativeCommunityBorder = getComputedStyle(community).borderTopStyle;
      } finally {
        if (!hadNative) root.removeAttribute('data-wincu-native');
      }
      return {
        sections: document.querySelectorAll('[data-wincu-settings] > section').length,
        hasDoctorCard: Boolean(doc),
        hasWsl2Card: Boolean(document.querySelector('[data-wincu-doctor-wsl2]')),
        laneNoteDisplay: getComputedStyle(laneNote).display,
        hasIntro: Boolean(intro),
        sectionMarginBottom: getComputedStyle(sec).marginBottom,
        presetsBars: document.querySelectorAll('[data-wincu-presets]').length,
        presetButtons: document.querySelectorAll('[data-wincu-preset]').length,
        densityControls: document.querySelectorAll('[data-wincu-density]').length,
        hasDensityAttr: root.hasAttribute('data-density'),
        titleLogoImg: document.querySelectorAll('.wcu-title-row h2 img').length,
        promoAboveTitleDefault,
        nativeTitleOrder,
        promoAboveTitleNative,
        nativeCommunityBorder,
      };
    })()`);
    assert.equal(slimState.sections, 6, '6-section settings contract preserved');
    assert.equal(slimState.hasDoctorCard, false, 'Healthy DoctorPanel details stay hidden by default');
    assert.equal(slimState.hasWsl2Card, false, 'Pure Windows hides WSL2 diagnostics card');
    assert.equal(slimState.laneNoteDisplay, 'none', 'Slim layout hides secondary lane notes');
    assert.equal(slimState.hasIntro, false, 'Header omits redundant intro text');
    assert.equal(slimState.sectionMarginBottom, '8px', 'Slim layout keeps tightened 8px section spacing');
    assert.equal(slimState.presetsBars, 0, 'Removed scene presets container must not render');
    assert.equal(slimState.presetButtons, 0, 'Removed scene preset buttons must not render');
    assert.equal(slimState.densityControls, 0, 'Removed density controls must not render');
    assert.equal(slimState.hasDensityAttr, false, 'Removed data-density attribute must not be present');
    assert.equal(slimState.titleLogoImg, 0, 'Title must not render cuwinLogo img');
    assert.equal(slimState.promoAboveTitleDefault, true, 'Star/Issue promo stays above title row by default');
    assert.notEqual(slimState.nativeTitleOrder, '-1', 'Native host mode must not reorder .wcu-title-row above .wcu-community');
    assert.equal(slimState.promoAboveTitleNative, true, 'Native host mode keeps Star/Issue promo above .wcu-title-row');
    assert.equal(slimState.nativeCommunityBorder, 'none', 'Native host mode renders borderless .wcu-community');

    // A successful probe collapses detail, not the manual entry. Both requests must be read-only.
    await waitFor("document.querySelector('[data-wincu-check-bar] [data-wincu-check-details]')");
    // A failed probe must replace stale success. Never imply that an extension is connected from a healthy desktop alone.
    const refreshWith = (doctor, extension) => evalJs(`window.__doctorStatus=${doctor};window.__extensionStatus=${extension};document.querySelector('[data-wincu-doctor-recheck]').click()`);
    await waitFor("document.querySelector('[data-wincu-check-bar]').textContent.includes(window.tZh('checkNoneConnected'))");
    await refreshWith(503, 200);
    await waitFor("document.querySelector('[data-wincu-check-bar]').textContent.includes(window.tZh('doctorLoadFailed'))");
    await refreshWith(200, 503);
    await waitFor("document.querySelector('[data-wincu-check-bar]').textContent.includes(window.tZh('checkBrowserUnknown'))");
    assert.equal(await evalJs("document.querySelector('[data-wincu-check-bar]').dataset.state"),'error','Desktop success must not turn a failed browser read green');
    assert.equal(await evalJs("document.querySelectorAll('[data-wincu-browser-link]').length"),0);
    await evalJs("window.__extensionStatus=200;window.__apiCalls=[];document.querySelector('[data-wincu-doctor-recheck]').click()");
    await waitFor("window.__apiCalls.some(c=>c.url.endsWith('/doctor?fresh=1')) && !!document.querySelector('[data-wincu-check-details]')");
    await waitFor("document.querySelector('[data-wincu-check-bar]').textContent.includes(window.tZh('checkNoneConnected'))");
    assert.equal(await evalJs("document.querySelector('[data-wincu-check-bar]').dataset.state"),'idle','No active extension is a neutral state');
    assert.ok(await evalJs("window.__apiCalls.some(c=>c.url.endsWith('/browser-extension')&&c.method==='GET')"));
    assert.ok(await evalJs("window.__apiCalls.every(c=>!c.url.match(/(doctor|browser-extension)/)||c.method==='GET')"));
    await evalJs("document.querySelector('[data-wincu-check-details]').click()");
    await waitFor("document.querySelectorAll('[data-wincu-doctor-layer]').length===4");
    await evalJs("document.querySelector('[data-wincu-doctor-close]').click()");
    await waitFor("!!document.querySelector('[data-wincu-check-bar]')");
    await refreshWith(404, 200);
    await waitFor("document.querySelector('[data-wincu-check-bar]').textContent.includes(window.tZh('checkUnsupported'))");
    assert.equal(await evalJs("document.querySelector('[data-wincu-check-bar]').dataset.state"),'idle','Unsupported doctor route must render neutral gray state (not error)');
    assert.equal(await evalJs("!!document.querySelector('[data-wincu-doctor-recheck]')"),false,'Unsupported doctor route must hide refresh button');
    await evalJs("window.__doctorStatus=200;void 0");

    // On-demand Quick Command event opens DoctorPanel when healthy, and Collapse hides it back
    await evalJs("window.dispatchEvent(new CustomEvent(window.__wcuTestHooks.DOCTOR_RUN_EVENT))");
    await waitFor("document.querySelector('[data-wincu-doctor=\"ok\"]') && document.querySelectorAll('[data-wincu-doctor-layer]').length === 4");
    await evalJs("document.querySelector('[data-wincu-doctor-close]').click()");
    await waitFor("!document.querySelector('[data-wincu-doctor]')");

    // =========================================================================
    // Suite 1b & 2: WSL2 NAT diagnostics card + issues-only filtering + .wslconfig copy + Doctor scrollIntoView + Doctor summary copy
    // =========================================================================
    await evalJs(`
      window.__doctorState = {
        ok: true,
        overall: 'warn',
        checkedAt: Date.now(),
        summaryCounts: { ok: 3, warn: 1, error: 0 },
        layers: window.__baseOkLayers().map((l) => l.id === 'extension_connection'
          ? { ...l, status: 'warn', code: 'EXT_NOT_CONNECTED', summary: 'Extension not connected', detail: 'Open browser', fix: { action: 'open_extension_guide', labelKey: 'doctorOpenExtGuide' } }
          : l),
        wsl2: {
          id: 'wsl2',
          applicable: true,
          status: 'warn',
          code: 'WSL2_NAT_NETWORKING',
          summary: 'WSL2 (Ubuntu-24.04) 处于 NAT 网络模式，建议启用 networkingMode=mirrored',
          detail: 'networking=nat · wslg=unavailable',
          facts: {
            isWsl: true,
            distro: 'Ubuntu-24.04',
            networkingMode: 'nat',
            wslg: { ok: false, kind: null, reason: 'DISPLAY missing' },
            wslConfigSuggestion: {
              file: '%USERPROFILE%\\\\.wslconfig',
              snippet: '[wsl2]\\nnetworkingMode=mirrored\\n',
            },
            extensionNamedPipeBoundary: 'Windows extension Named Pipe cannot cross WSL2 boundary',
          },
          recommendations: [],
        },
        hibernation: { hibernated: false, hibernationCount: 1 },
        fixActions: ['open_extension_guide'],
      };
      // Trigger config refresh via settings re-render or explicit doctor run; first test background auto-appear with issues-only filtering:
      window.settingsRoot.render(window.__React.createElement(window.settingsSlot.component, { ...window.settingsSlot.entry.inject(), t: window.tZh, key: 'recheck-wsl2' }));
    `);
    await waitFor("document.querySelector('[data-wincu-doctor-wsl2=\"warn\"]')");
    const wslNatCheck = await evalJs(`({
      expanded: document.querySelector('[data-wincu-doctor]').getAttribute('data-expanded'),
      layerIds: [...document.querySelectorAll('[data-wincu-doctor-layer]')].map(n => n.getAttribute('data-wincu-doctor-layer')),
      networking: document.querySelector('[data-wincu-wsl2-networking]').getAttribute('data-wincu-wsl2-networking'),
      wslg: document.querySelector('[data-wincu-wsl2-wslg]').getAttribute('data-wincu-wsl2-wslg'),
      configText: document.querySelector('[data-wincu-wsl2-config] code').textContent,
      pipeText: document.querySelector('[data-wincu-wsl2-pipe-boundary]').textContent,
    })`);
    assert.equal(wslNatCheck.expanded, 'true', 'DoctorPanel auto-appears when WSL2/Layer warns');
    assert.deepEqual(wslNatCheck.layerIds, ['extension_connection'], 'DoctorPanel renders only the problematic layer by default');
    assert.equal(wslNatCheck.networking, 'nat', 'WSL2 card renders NAT networking mode');
    assert.equal(wslNatCheck.wslg, 'unavailable', 'WSL2 card renders WSLg unavailable status');
    assert.match(wslNatCheck.configText, /networkingMode=mirrored/, 'WSL2 card renders .wslconfig snippet');
    assert.match(wslNatCheck.pipeText, /Named Pipe|命名管道/, 'WSL2 card explains cross-OS pipe boundary');

    // Click copy .wslconfig snippet
    await evalJs("window.__copiedTexts = []; document.querySelector('[data-wincu-wsl2-copy-config]').click()");
    await waitFor("document.querySelector('[data-wincu-wsl2-copy-config]').getAttribute('data-copied') === 'true'");
    assert.match(await evalJs("window.__copiedTexts.at(-1)"), /\[wsl2\]\nnetworkingMode=mirrored/, 'Copied .wslconfig snippet matches');

    // Click Doctor "Copy summary" -> <= 10 lines, includes version + layers + WSL2
    await evalJs("window.__copiedTexts = []; document.querySelector('[data-wincu-doctor-copy-summary]').click()");
    await waitFor("document.querySelector('[data-wincu-doctor-copy-summary]').getAttribute('data-copied') === 'true'");
    const doctorSummary = await evalJs("window.__copiedTexts.at(-1)");
    assert.ok(doctorSummary.split('\n').length <= 10, 'Doctor troubleshoot summary is concise (<= 10 lines)');
    const pkgVersion = JSON.parse(fs.readFileSync(path.join(process.env.WCU_REPO_ROOT, 'package.json'), 'utf8')).version;
    assert.ok(doctorSummary.includes(`DSH Computer Use v${pkgVersion}`), 'Summary includes version');
    assert.match(doctorSummary, /EXT_NOT_CONNECTED/, 'Summary includes layer diagnostic code');
    assert.match(doctorSummary, /WSL2:.*net=nat.*wslg=off/, 'Summary includes WSL2 state');

    // Click Doctor "Open extension guide" -> expands guide AND scrolls it into view with highlight!
    await evalJs("window.__scrollCalls = []; document.querySelector('[data-wincu-doctor-fix=\"open_extension_guide\"]').click()");
    await waitFor("document.querySelector('[data-wincu-extension-guide]') && window.__scrollCalls.length >= 1");
    const scrollInfo = await evalJs("({ call: window.__scrollCalls.at(-1), highlighted: document.querySelector('[data-wincu-extension-guide]').getAttribute('data-wincu-highlight') })");
    assert.equal(scrollInfo.call.opts.behavior, 'smooth', 'Doctor jump calls scrollIntoView smooth');
    assert.equal(scrollInfo.call.opts.block, 'nearest', 'Doctor jump calls scrollIntoView nearest');
    assert.equal(scrollInfo.highlighted, 'true', 'Target extension guide receives temporary highlight');

    // WSL2 Mirrored + Wayland ready state: recheck collapses to 1-line healthy summary, and Show all reveals WSL2 ok card
    await evalJs(`
      window.__doctorState = {
        ...window.__doctorState,
        overall: 'ok',
        summaryCounts: { ok: 4, warn: 0, error: 0 },
        layers: window.__baseOkLayers(),
        wsl2: {
          id: 'wsl2',
          applicable: true,
          status: 'ok',
          code: 'WSL2_MIRRORED_READY',
          summary: 'WSL2 (Ubuntu-24.04) 镜像网络与 WSLg 显示就绪',
          facts: { isWsl: true, distro: 'Ubuntu-24.04', networkingMode: 'mirrored', wslg: { ok: true, kind: 'wayland' }, extensionNamedPipeBoundary: 'Named Pipe boundary' },
          recommendations: [],
        },
      };
      document.querySelector('[data-wincu-doctor-recheck]').click();
    `);
    await waitFor("document.querySelector('[data-wincu-doctor=\"ok\"]') && document.querySelectorAll('[data-wincu-doctor-layer]').length === 4");
    assert.equal(await evalJs("!!document.querySelector('[data-wincu-doctor-toggle]')"),false,'All healthy checks already visible');
    await waitFor("document.querySelector('[data-wincu-wsl2-networking=\"mirrored\"]') && document.querySelector('[data-wincu-wsl2-wslg=\"ok\"]')");
    assert.match(await evalJs("document.querySelector('[data-wincu-wsl2-wslg=\"ok\"]').textContent"), /wayland/i, 'WSL2 Mirrored displays wayland WSLg status');

    // WincuCommandRow (/wincu doctor) also passes wsl2 through to inline DoctorPanel
    await evalJs(`
      const block = '<!--wcu-cmd:v1:' + JSON.stringify({ cmd: 'doctor', overall: 'warn', layers: window.__baseOkLayers(), wsl2: { id: 'wsl2', applicable: true, status: 'warn', summary: 'WSL2 NAT', facts: { networkingMode: 'nat', wslg: { ok: false }, wslConfigSuggestion: { snippet: '[wsl2]\\nnetworkingMode=mirrored' } } } }) + '-->';
      window.chatRoot.render(window.__React.createElement(window.WincuCmd, { node: { outcome: { kind: 'success', text: 'Doctor\\n' + block } }, t: window.tZh }));
    `);
    await waitFor("document.querySelector('#chat [data-wincu-doctor-wsl2=\"warn\"]')");

    // =========================================================================
    // Suite 4: TaskCard soft pause + TaskCard/HandoffDock mutual exclusion + STALE_REVISION silent refresh
    // =========================================================================
    await evalJs(`
      // Switch viewport from Settings view to Chat view so TaskCard is visibly on-screen.
      document.getElementById('app').style.display = 'none';
      window.__apiCalls = [];
      window.__wcuTestHooks.handoffClientStore.resetForTest({});
      const runningNode = {
        visibility: 'visible',
        data: {
          sessionId: 'sess-ux-1',
          ended: false,
          calls: [{ id: 'c1', name: 'mcp__wincu__windows_computer_use_click', args: { plan: ['Open app', 'Save file'], task: 1 }, seq: 1, status: 'working' }],
        },
      };
      window.__runningTaskNode = runningNode;
      window.chatRoot.render(window.__React.createElement(window.TaskCard, { node: runningNode, t: window.tZh }));
    `);
    await waitFor("document.querySelector('[data-wincu-task-pause]')");
    await evalJs("document.querySelector('[data-wincu-task-pause]').click()");
    await waitFor("document.querySelector('[data-wincu-tasks] [data-wincu-handoff=\"hf-ux-1\"]')");
    const pauseApi = await evalJs("window.__apiCalls.find(c => c.url === '/dsh-computer-use-win/api/handoff' && c.method === 'POST' && c.body?.op === 'pause')");
    assert.equal(pauseApi.body.source, 'chat_card', 'TaskCard soft pause sends chat_card pause op');
    assert.equal(pauseApi.body.sessionId, 'sess-ux-1', 'TaskCard soft pause forwards sessionId');

    // Verify mutual exclusion: while TaskCard renders hf-ux-1 inline, HandoffDock is suppressed & invisible!
    await waitFor("document.querySelector('#wcu-handoff-dock-root [data-wincu-handoff-dock]')?.getAttribute('data-wincu-handoff-suppressed') === 'inline'");
    const dedupCheck = await evalJs(`(() => {
      const dock = document.querySelector('#wcu-handoff-dock-root [data-wincu-handoff-dock]');
      const inline = document.querySelector('[data-wincu-tasks] [data-wincu-handoff="hf-ux-1"]');
      return {
        inlineTracked: window.__wcuTestHooks.hasInlineHandoff('hf-ux-1'),
        dockHidden: dock.hidden,
        dockAriaHidden: dock.getAttribute('aria-hidden'),
        dockDisplay: getComputedStyle(dock).display,
        dockWidth: dock.getBoundingClientRect().width,
        inlineWidth: inline.getBoundingClientRect().width,
        softPauseHiddenDuringHandoff: !document.querySelector('[data-wincu-task-pause]'),
      };
    })()`);
    assert.equal(dedupCheck.inlineTracked, true);
    assert.equal(dedupCheck.dockHidden, true, 'HandoffDock is hidden when TaskCard displays same handoff inline');
    assert.equal(dedupCheck.dockAriaHidden, 'true');
    assert.equal(dedupCheck.dockDisplay, 'none', 'HandoffDock has display:none when suppressed by TaskCard');
    assert.equal(dedupCheck.dockWidth, 0, 'HandoffDock occupies zero screen pixels when suppressed');
    assert.ok(dedupCheck.inlineWidth > 0, 'Inline TaskCard HandoffCard remains visible');
    assert.equal(dedupCheck.softPauseHiddenDuringHandoff, true, 'Soft pause hides once handoff card is already active');

    // STALE_REVISION on complete -> silent refresh, ZERO red error text, transitions cleanly!
    await evalJs(`
      window.__apiCalls = [];
      const updatedRec = {
        handoffId: 'hf-ux-1',
        state: 'awaiting_human',
        privacyCurtain: true,
        outcomeState: 'not_dispatched',
        riskLevel: 'medium',
        revision: 9,
        sessionId: 'sess-ux-1',
        where: { domain: 'app.example.test' },
        whatToDo: { headline: 'Refreshed headline', instruction: 'Updated instruction' },
      };
      window.__nextHandoffPostReply = {
        status: 409,
        data: { ok: false, error: 'STALE_REVISION' },
        nextSnapshot: { ok: true, state: 'awaiting_human', privacyCurtain: true, active: updatedRec, current: updatedRec, bySession: {}, revision: 9 },
      };
      document.querySelector('[data-wincu-tasks] [data-wincu-handoff-action="complete"]').click();
    `);
    await waitFor("document.querySelector('[data-wincu-tasks] .wcu-handoff-title')?.textContent === 'Refreshed headline'");
    const staleCheck = await evalJs(`({
      hasErrorDom: Boolean(document.querySelector('[data-wincu-handoff-error]')),
      storeError: window.__wcuTestHooks.handoffClientStore.getSnapshot().error,
      refreshedRevision: window.__wcuTestHooks.handoffClientStore.getSnapshot().revision,
      getRefreshCalled: window.__apiCalls.some(c => c.url === '/dsh-computer-use-win/api/handoff' && c.method === 'GET'),
    })`);
    assert.equal(staleCheck.hasErrorDom, false, 'STALE_REVISION never flashes red error text');
    assert.equal(staleCheck.storeError, '', 'STALE_REVISION clears store error');
    assert.equal(staleCheck.refreshedRevision, 9, 'STALE_REVISION refreshes latest snapshot revision');
    assert.equal(staleCheck.getRefreshCalled, true, 'STALE_REVISION calls GET /api/handoff');

    // Unmount TaskCard -> HandoffDock immediately reappears cleanly!
    await evalJs("window.chatRoot.render(window.__React.createElement('div', { id: 'empty-chat' }))");
    await waitFor("!document.querySelector('#wcu-handoff-dock-root [data-wincu-handoff-dock]')?.hasAttribute('data-wincu-handoff-suppressed')");
    const dockRestored = await evalJs(`(() => {
      const dock = document.querySelector('#wcu-handoff-dock-root [data-wincu-handoff-dock]');
      return {
        inlineTracked: window.__wcuTestHooks.hasInlineHandoff('hf-ux-1'),
        dockHidden: dock.hidden,
        dockDisplay: getComputedStyle(dock).display,
        dockWidth: dock.getBoundingClientRect().width,
      };
    })()`);
    assert.equal(dockRestored.inlineTracked, false);
    assert.equal(dockRestored.dockHidden, false, 'HandoffDock reappears after TaskCard unmounts');
    assert.notEqual(dockRestored.dockDisplay, 'none');
    assert.ok(dockRestored.dockWidth > 0);

    // Non-STALE_REVISION HandoffCard error -> friendly bilingual mapping!
    await evalJs(`
      window.__nextHandoffPostReply = { status: 403, data: { ok: false, error: 'HANDOFF_SESSION_MISMATCH' } };
      document.querySelector('#wcu-handoff-dock-root [data-wincu-handoff-action="complete"]').click();
    `);
    await waitFor("document.querySelector('#wcu-handoff-dock-root [data-wincu-handoff-error=\"HANDOFF_SESSION_MISMATCH\"]')");
    const hfErrText = await evalJs("document.querySelector('#wcu-handoff-dock-root [data-wincu-handoff-error=\"HANDOFF_SESSION_MISMATCH\"]').textContent");
    assert.match(hfErrText, /另一个对话/, 'HandoffCard maps HANDOFF_SESSION_MISMATCH to plain Chinese reason & action');
    await evalJs("window.__wcuTestHooks.handoffClientStore.resetForTest({})");

    // =========================================================================
    // Suite 5: SeriesRow -> POST /api/turn-report preserves server timeline (and falls back only when 0 steps)
    // =========================================================================
    await evalJs(`
      window.__apiCalls = [];
      window.__turnReportMode = 'server_timeline';
      const richNode = {
        id: '7',
        visibility: 'visible',
        data: {
          sessionId: 'sess-rep-1',
          ended: true,
          reason: 'completed',
          calls: [
            { id: 'r1', name: 'mcp__wincu__windows_computer_use_snapshot', args: {}, seq: 1, status: 'completed', message: { role: 'tool', toolCallId: 'r1', content: [{ type: 'text', text: JSON.stringify({ ok: true, verification: 'observed', screenshot: { delivery: 'file', path: 'C:/tmp/windows-computer-use-0123456789abcdef0123456789abcdef.png' } }) }] } },
            { id: 'r2', name: 'mcp__wincu__windows_computer_use_click', args: { x: 20, y: 30 }, seq: 2, status: 'completed', message: { role: 'tool', toolCallId: 'r2', content: [{ type: 'text', text: '{"ok":true,"verification":"observed"}' }] } },
          ],
        },
      };
      window.__richNode = richNode;
      window.chatRoot.render(window.__React.createElement(window.SeriesRow, { node: richNode, t: window.tZh }));
    `);
    await waitFor("document.querySelector('[data-wincu-turn-report=\"idle\"]')");
    assert.equal(await evalJs("Boolean(document.querySelector('[data-wincu-series-copy-summary]'))"), false, 'Successful SeriesRow does not clutter summary with troubleshoot button');
    await evalJs("document.querySelector('[data-wincu-turn-report]').click()");
    await waitFor("document.querySelector('[data-wincu-turn-report-status=\"saved\"]')");
    const richPosts = await evalJs("window.__apiCalls.filter(c => c.url === '/dsh-computer-use-win/api/turn-report')");
    assert.equal(richPosts.length, 1, 'When server timeline returns steps, only 1 POST is sent');
    assert.equal(richPosts[0].body.sessionId, 'sess-rep-1');
    assert.equal(richPosts[0].body.turn, 7);
    assert.equal(richPosts[0].body.turnId, '7');
    assert.equal('calls' in richPosts[0].body, false, 'Primary turn-report POST omits calls so server rich timeline is never bypassed');

    // Empty server timeline fallback: sends enriched calls with screenshotPath only after server returns 0 steps
    await evalJs(`
      window.__apiCalls = [];
      window.__turnReportMode = 'empty_timeline_fallback';
      window.chatRoot.render(window.__React.createElement(window.SeriesRow, { node: { ...window.__richNode, id: '8' }, t: window.tZh }));
    `);
    await waitFor("document.querySelector('[data-wincu-turn-report]')");
    await evalJs("document.querySelector('[data-wincu-turn-report]').click()");
    await waitFor("window.__apiCalls.filter(c => c.url === '/dsh-computer-use-win/api/turn-report').length === 2 && document.querySelector('[data-wincu-turn-report-status=\"saved\"]')");
    const fbPosts = await evalJs("window.__apiCalls.filter(c => c.url === '/dsh-computer-use-win/api/turn-report')");
    assert.equal('calls' in fbPosts[0].body, false, 'First attempt still asks server timeline without calls');
    assert.equal(Array.isArray(fbPosts[1].body.calls), true, 'Second fallback attempt supplies enriched calls');
    assert.match(fbPosts[1].body.calls[0].screenshotPath, /windows-computer-use-0123456789abcdef0123456789abcdef\.png$/);

    // =========================================================================
    // Suite 6: All 7 required structured error codes mapped cleanly in zh & en across SeriesRow & TaskCard + Failed SeriesRow summary copy
    // =========================================================================
    const requiredCodes = [
      { code: 'WCU_ELEVATED_WINDOW_UIPI', zhRe: /管理员权限/, enRe: /administrator|UIPI/i },
      { code: 'ELEVATED_TARGET_DENIED', zhRe: /管理员权限/, enRe: /administrator|UIPI/i },
      { code: 'DESKTOP_PASSWORD_FIELD_BLOCKED', zhRe: /密码框|高敏感/, enRe: /password|high-sensitivity/i },
      { code: 'HIGH_RISK_CLASS_A', zhRe: /密码框|高敏感/, enRe: /password|high-sensitivity/i },
      { code: 'BROWSER_LOOP_CIRCUIT_BREAKER', zhRe: /熔断|死循环/, enRe: /loop|no visible effect/i },
      { code: 'CROSS_LANE_LOOP_CIRCUIT_BREAKER', zhRe: /桌面与浏览器|熔断/, enRe: /desktop-browser|no progress/i },
      { code: 'WCU_TARGET_MODAL_BLOCKED', zhRe: /模态弹窗|阻塞/, enRe: /modal dialog/i },
      { code: 'POINT_COVERED', zhRe: /遮挡/, enRe: /covered/i },
      { code: 'BROWSER_OS_DIALOG_OPEN', zhRe: /对话框|文件选择/, enRe: /system dialog|file picker/i },
    ];

    for (const item of requiredCodes) {
      for (const locale of ['zh', 'en']) {
        const res = await evalJs(`(() => {
          const tFn = ${locale === 'zh' ? 'window.tZh' : 'window.tEn'};
          const failedCall = {
            id: 'err-${item.code}',
            name: 'mcp__wincu__windows_computer_use_click',
            args: { x: 100, y: 200 },
            seq: 3,
            status: 'failed',
            message: {
              role: 'tool',
              toolCallId: 'err-${item.code}',
              isError: true,
              content: [{ type: 'text', text: 'Error: ${item.code}: blocked on https://secret.example.test/pay?token=SECRET_TOKEN_999 C:\\\\Users\\\\Alice\\\\doc.txt' }],
            },
          };
          const seriesNode = { id: '99', visibility: 'visible', data: { sessionId: 'sess-err', ended: true, reason: 'error', calls: [failedCall] } };
          const taskNode = { visibility: 'visible', data: { sessionId: 'sess-err', ended: false, calls: [failedCall] } };
          window.chatRoot.render(window.__React.createElement('div', { id: 'err-pair' },
            window.__React.createElement(window.SeriesRow, { node: seriesNode, t: tFn }),
            window.__React.createElement(window.TaskCard, { node: taskNode, t: tFn }),
          ));
          return true;
        })()`);
        assert.equal(res, true);
        await waitFor(`document.querySelector('[data-wincu-series] [data-wincu-error-code="${item.code}"]') && document.querySelector('[data-wincu-tasks] [data-wincu-error-code="${item.code}"]')`);
        const texts = await evalJs(`({
          seriesText: document.querySelector('[data-wincu-series] [data-wincu-error-code="${item.code}"]').textContent,
          taskText: document.querySelector('[data-wincu-tasks] [data-wincu-error-code="${item.code}"]').textContent,
        })`);
        const re = locale === 'zh' ? item.zhRe : item.enRe;
        assert.match(texts.seriesText, re, `SeriesRow ${locale} text for ${item.code}`);
        assert.match(texts.taskText, re, `TaskCard ${locale} text for ${item.code}`);
        assert.notEqual(texts.seriesText.trim(), locale === 'zh' ? '操作失败' : 'Action failed', 'Must not flatten to generic failure');
        assert.notEqual(texts.taskText.trim(), locale === 'zh' ? '没成功' : "Didn't work", 'TaskCard must not flatten to generic failure');
      }
    }

    // Failed SeriesRow 1-second redacted troubleshoot summary copy
    await evalJs("window.__copiedTexts = []; document.querySelector('[data-wincu-series-copy-summary]').click()");
    await waitFor("document.querySelector('[data-wincu-series-copy-summary]').getAttribute('data-copied') === 'true'");
    const seriesSummary = await evalJs("window.__copiedTexts.at(-1)");
    assert.ok(seriesSummary.split('\n').length <= 10, 'Series troubleshoot summary <= 10 lines');
    assert.match(seriesSummary, /BROWSER_OS_DIALOG_OPEN/, 'Series troubleshoot summary records structured error code');
    assert.equal(seriesSummary.includes('SECRET_TOKEN_999'), false, 'Troubleshoot summary strips secret query tokens');
    assert.equal(seriesSummary.includes('Alice'), false, 'Troubleshoot summary strips local username/paths');

    // =========================================================================
    // Suite 7: Save as Workflow supports desktop & hybrid turns with clear status
    // =========================================================================
    // (a) Desktop turn -> saved as desktop workflow draft
    await evalJs(`
      window.__nextDraftFromTurnReply = {
        status: 200,
        data: { ok: true, draftId: 'draft-desk-1', stepCount: 3, draft: { draftId: 'draft-desk-1', kind: 'desktop_workflow_draft', title: 'Notepad Save', steps: [{}, {}, {}] } },
      };
      const deskNode = {
        id: '11',
        visibility: 'visible',
        data: {
          sessionId: 'sess-wf-desk',
          ended: true,
          reason: 'completed',
          calls: [
            { id: 'd1', name: 'mcp__wincu__windows_computer_use_click', args: { x: 50, y: 80 }, seq: 1, status: 'completed', message: { role: 'tool', toolCallId: 'd1', content: [{ type: 'text', text: '{"ok":true}' }] } },
            { id: 'd2', name: 'mcp__wincu__windows_computer_use_type_text', args: { text: 'hello' }, seq: 2, status: 'completed', message: { role: 'tool', toolCallId: 'd2', content: [{ type: 'text', text: '{"ok":true}' }] } },
          ],
        },
      };
      window.__deskNode = deskNode;
      window.chatRoot.render(window.__React.createElement(window.SeriesRow, { node: deskNode, t: window.tZh }));
    `);
    await waitFor("document.querySelector('[data-wincu-save-workflow][data-wincu-workflow-lane=\"desktop\"]')");
    await evalJs("document.querySelector('[data-wincu-save-workflow]').click()");
    await waitFor("document.querySelector('[data-wincu-save-workflow-status=\"saved\"][data-wincu-workflow-saved-kind=\"desktop\"]')");
    assert.match(await evalJs("document.querySelector('[data-wincu-save-workflow-status=\"saved\"]').textContent"), /桌面工作流草稿.*3 步/);

    // (b) Hybrid desktop + browser turn -> saved as mixed/hybrid workflow draft (matches mcp/workflow-http.mjs mixed_workflow_draft)
    await evalJs(`
      window.__nextDraftFromTurnReply = {
        status: 200,
        data: { ok: true, draftId: 'draft-hyb-1', stepCount: 5, draft: { draftId: 'draft-hyb-1', kind: 'mixed_workflow_draft', surfaces: ['browser', 'desktop'], title: 'Export & Upload', steps: [{}, {}, {}, {}, {}] } },
      };
      const hybridNode = {
        id: '12',
        visibility: 'visible',
        data: {
          sessionId: 'sess-wf-hyb',
          ended: true,
          reason: 'completed',
          calls: [
            { id: 'h1', name: 'mcp__wincu__windows_computer_use_click', args: { browserTab: 't1' }, seq: 1, status: 'completed', message: { role: 'tool', toolCallId: 'h1', content: [{ type: 'text', text: '{"ok":true}' }] } },
            { id: 'h2', name: 'mcp__wincu__windows_computer_use_click', args: { x: 400, y: 300 }, seq: 2, status: 'completed', message: { role: 'tool', toolCallId: 'h2', content: [{ type: 'text', text: '{"ok":true}' }] } },
          ],
        },
      };
      window.chatRoot.render(window.__React.createElement(window.SeriesRow, { node: hybridNode, t: window.tEn }));
    `);
    await waitFor("document.querySelector('[data-wincu-save-workflow][data-wincu-workflow-lane=\"hybrid\"]')");
    await evalJs("document.querySelector('[data-wincu-save-workflow]').click()");
    await waitFor("document.querySelector('[data-wincu-save-workflow-status=\"saved\"][data-wincu-workflow-saved-kind=\"hybrid\"]')");
    assert.match(await evalJs("document.querySelector('[data-wincu-save-workflow-status=\"saved\"]').textContent"), /hybrid workflow draft \(5 steps\)/i);

    // (c) Desktop-only turn when server returns NO_RECORDABLE_STEPS -> clear desktop guidance
    await evalJs(`
      window.__nextDraftFromTurnReply = { status: 400, data: { ok: false, error: 'NO_RECORDABLE_STEPS' } };
      window.chatRoot.render(window.__React.createElement(window.SeriesRow, { node: { ...window.__deskNode, id: '13' }, t: window.tZh }));
    `);
    await waitFor("document.querySelector('[data-wincu-save-workflow][data-wincu-workflow-lane=\"desktop\"]')");
    await evalJs("document.querySelector('[data-wincu-save-workflow]').click()");
    await waitFor("document.querySelector('[data-wincu-save-workflow-status=\"failed\"]')");
    assert.match(await evalJs("document.querySelector('[data-wincu-save-workflow-status=\"failed\"]').textContent"), /纯桌面操作|固定工作流/);

    console.log(JSON.stringify({
      passed: true,
      suite: 'v7-w5-client-ux-polish',
      checks: [
        'wsl2-doctor-card-nat-mirrored-and-command',
        'doctor-scroll-into-view-and-redacted-summary-copy',
        'settings-slim-contract-and-doctor-auto-collapse',
        'handoff-inline-dock-mutex-stale-revision-and-task-soft-pause',
        'series-row-turn-report-preserves-server-timeline',
        'friendly-bilingual-error-mapping-all-7-groups',
        'save-workflow-desktop-and-hybrid-turns',
      ],
    }));
    win.destroy();
    app.quit();
  }).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

try {
  const runnerPath = path.join(root, 'v7-w5-ux-electron.cjs');
  await writeFile(runnerPath, '(' + electronRunner.toString() + ')();\n', 'utf8');
  const env = {
    ...process.env,
    ELECTRON_NO_ATTACH_CONSOLE: '1',
    WCU_W5_TEST_ROOT: root,
    WCU_REPO_ROOT: REPO_ROOT,
    WCU_REACT_ENTRY: fileURLToPath(import.meta.resolve('react')),
    WCU_REACT_DOM_BASE: fileURLToPath(import.meta.resolve('react-dom')),
    WCU_REACT_DOM_CLIENT: fileURLToPath(import.meta.resolve('react-dom/client')),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(electron, [runnerPath], {
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 90000,
    maxBuffer: 2 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const lastLine = result.stdout.trim().split(/\r?\n/).at(-1);
  const parsed = JSON.parse(lastLine);
  assert.equal(parsed.passed, true);
  console.log(lastLine);
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
