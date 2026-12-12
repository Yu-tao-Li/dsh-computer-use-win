// DSH owns MCP transport/cancellation. Display changes do not kill input.
import z from '@deepseek-ai/schemastery';
import { fileURLToPath } from 'node:url';
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_SETTINGS, normalizeSettings, enabledToolsForSettings, toolSelectionKey, repairStaleSettings, vmTargetOf } from './settings.mjs';
import {createSettingsFields} from './settings-schema.mjs';
import { BROWSER_EXTENSION_ROUTE, createBrowserExtensionHandler, createExtensionHostSetup, extensionBrowsersFor, extensionPaths, extensionPipe, extensionSetupAllowed, installedBrowsers, installExtensionHost } from './browser-extension-install.mjs';
import { atomicJson, atomicJsonAsync, IN_WSL } from './takeover.mjs';
import { installActivity } from './activity.mjs';
import { installLearner, createExperienceHandler, EXPERIENCE_ROUTE } from './experience-learner.mjs';
import { applyLearnedRecallPreStep, attachLearnedRecallToAssembly, extractClaimedHumanPrompt, hasExplicitLearningIntent } from './learned-index.mjs';
import { systemLocale } from './overlay-strings.mjs';
import { randomBytes, randomUUID } from 'node:crypto';
import { DESKTOP_ONLY_TOOLS, TOOL_NAMES } from './catalog.mjs';
import { installHostPolicy, isWincuTool } from './policy.mjs';
import {
  SESSION_TOOLS_ROUTE,
  shortWincuName,
  parseWincuCommandArgs,
  foldWincuSessionEvents,
  createSessionToolsProjectionUnit,
  filterAssemblyForSession,
  sessionToolDefinitions,
  formatSessionToolsStatus,
  wincuUsageText,
  effectiveSessionView,
  chatStartsOn,
  createSessionToolsHandler,
} from './session-tools.mjs';
import { settingsMode,findOwnEntry,bridgeSupport,bridgeDiagnostics } from './host-compat.mjs';
import { browserExtensionDiagnostics, installCallLog, createDiagnosticsHandler, exportDiagnostics, DIAGNOSTICS_ROUTE, readInstallSpec } from './diagnostics.mjs';
import { createHypervSetupHandler, HYPERV_ROUTE } from './hyperv-relay.mjs';
import { createRestartHandler, RESTART_ROUTE } from './restart.mjs';
import { createUpdateReadyHandler, UPDATE_READY_ROUTE } from './update-guard.mjs';
import { createNpmUpdateHandler, NPM_UPDATE_ROUTE } from './npm-update.mjs';
import { createVisionCheckHandler, VISION_CHECK_ROUTE } from './vision-check.mjs';
import { createBrowserCheckHandler, BROWSER_CHECK_ROUTE } from './browser-check.mjs';
import { createBrowserSignInHandler, BROWSER_SIGNIN_ROUTE } from './browser-signin-store.mjs';
import { effectiveSignInPolicyKey, isSignInPolicyTightening } from './browser-signin-policy.mjs';
import { backgroundRequestFile, startBackgroundDesktop } from './background-desktop.mjs';

export const name = 'windows-computer-use';
export const inject = ['tools'];
export function createLiveReference(value){
  let current=Array.isArray(value)?Object.freeze([...value]):value;
  return Object.freeze({get:()=>current,[Symbol.for('cosmokit.volatile.write')]:next=>{current=next;}});
}
const fields = createSettingsFields(z);
export const SettingsConfig = z.object(fields);
// Some Desktop loaders resolve Schemastery without the volatile() convenience
// method. Never silently omit the metadata the host uses to expose the form.
export const Config = z.object({ ...Object.fromEntries(Object.entries(fields).map(([key,field])=>[key,typeof field.volatile === 'function' ? field.volatile() : field.extra('volatile',true)])),
  // wait_for accepts 60 s; leave room for backend startup and its final result.
  toolCallTimeoutMs: z.number().min(1).default(90000).description('工具调用超时（毫秒） / Tool timeout (ms)'),
  failOnStartupError: z.boolean().default(false)
});
// A mixed-version Desktop can understand volatile schema metadata while its
// selected validator still returns plain values. Give the Loader the official
// shared reference protocol for both initial and candidate validation. The
// fields are validated JSON scalars or an immutable array of tool names.
// The same validator also accepts a saved choice this version no longer offers
// (see repairStaleSettings): DSH would otherwise refuse the entry and every
// tool would vanish. What was reset rides along on the value for apply().
export const REPAIRED_SETTINGS=Symbol.for('dsh-computer-use-win.repairedSettings');
const validation=Config['~standard'];
Object.defineProperty(Config,'~standard',{value:{...validation,validate(input){
  let result=validation.validate(input),repaired=[];
  if(result.issues){
    const repair=repairStaleSettings(input);
    if(repair.repaired.length||repair.migrated){const retry=validation.validate(repair.value);if(!retry.issues){result=retry;repaired=repair.repaired;}}
  }
  if(!result.issues){
    try { normalizeSettings(result.value); } catch(error) { return {issues:[{message:error.message}]}; }
    for(const key of Object.keys(fields)){
      if(typeof result.value[key]?.get!=='function')result.value[key]=createLiveReference(result.value[key]);
    }
    if(repaired.length)Object.defineProperty(result.value,REPAIRED_SETTINGS,{value:Object.freeze(repaired)});
  }
  return result;
}}});
// Two entries of this plugin in one profile (a bundle listed twice, or an old
// manual entry beside the bundle) start two servers under one name, and DSH
// keeps one set of mcp__wincu tools. Report it instead of leaving it silent.
const liveAdapters=new Set();
// A failure seen by a 250 ms poll would otherwise fill the DSH log (#72): each
// distinct message is logged at most once a minute, then with a repeat count.
export function limitedErrorLog(logger,windowMs=60000,now=Date.now){
  const recent=new Map();
  return error=>{
    const key=String(error?.message??error),time=now(),seen=recent.get(key);
    if(seen&&time-seen.at<windowMs){seen.skipped++;return;}
    recent.delete(key);recent.set(key,{at:time,skipped:0});
    while(recent.size>16)recent.delete(recent.keys().next().value);
    logger.error(error);
    if(seen?.skipped)logger.warn?.('dsh-computer-use-win: the error above occurred %d more times in the last %d s.',seen.skipped,Math.round((time-seen.at)/1000));
  };
}
// Each adapter keeps its control files in a temp directory named after the
// DSH process, so a later start can tell a directory left by a crash from one
// in use (#71). Directories from versions before 0.5.5 carry no process id.
const CONTROL_PREFIX='dsh-wcu-control-',CONTROL_MAX_AGE_MS=7*24*3600*1000;
// How often the adapter checks that its control files still exist (#115).
const CONTROL_CHECK_MS=2000;
const processAlive=pid=>{try{process.kill(pid,0);return true;}catch(error){return error.code==='EPERM';}};
const controlPipe=dir=>process.platform==='win32'?'\\\\.\\pipe\\'+path.basename(dir):path.join(dir,'control.sock');
// A pipe belongs to this adapter lifetime; unlike a PID it cannot be reused
// by an unrelated process after a crash. No polling or process queries.
export async function holdControlDir(dir){
  const server=createServer(socket=>socket.destroy());
  await new Promise((resolve,reject)=>server.once('error',reject).listen(controlPipe(dir),resolve));
  server.on('error',()=>{});
  server.unref();
  try{writeFileSync(path.join(dir,'.pipe-owner'),'1');}catch(error){server.close();throw error;}
  return ()=>server.close();
}
function controlPipeAlive(dir){
  return new Promise(resolve=>{
    const socket=connect(controlPipe(dir));
    const finish=alive=>{socket.destroy();resolve(alive);};
    socket.once('connect',()=>finish(true));
    socket.once('error',error=>finish(!['ENOENT','ECONNREFUSED'].includes(error.code)));
    socket.setTimeout(250,()=>finish(true));
  });
}
export function removeControlDir(dir){
  try{if(!lstatSync(dir).isDirectory())return false;rmSync(dir,{recursive:true,force:true,maxRetries:2,retryDelay:100});}
  catch(error){if(error.code!=='ENOENT')return false;}
  return !existsSync(dir);
}
export async function sweepControlDirs({tmp=os.tmpdir(),keep,now=Date.now(),maxAgeMs=CONTROL_MAX_AGE_MS,alive=processAlive}={}){
  const removed=[];let names;
  try{names=readdirSync(tmp);}catch{return removed;}
  for(const name of names){
    if(!name.startsWith(CONTROL_PREFIX))continue;
    const dir=path.join(tmp,name);if(dir===keep)continue;
    const owner=/^dsh-wcu-control-(\d+)-[^-]+$/.exec(name);
    let orphan=false;
    try{
      if(!lstatSync(dir).isDirectory())continue;
      if(existsSync(path.join(dir,'.pipe-owner')))orphan=!await controlPipeAlive(dir);
      else if(owner){const pid=Number(owner[1]);orphan=pid!==process.pid&&!alive(pid);}
      else{let touched=lstatSync(dir).mtimeMs;for(const file of readdirSync(dir))touched=Math.max(touched,lstatSync(path.join(dir,file)).mtimeMs);orphan=now-touched>maxAgeMs;}
    }catch{continue;}
    if(orphan&&removeControlDir(dir))removed.push(name);
  }
  return removed;
}
// The overlay speaks the DSH interface language (#74): the language chosen in
// DSH, which every DSH line keeps as `preference` in its `locale` settings
// entry (DSH Desktop reads it the same way for its own menus), else the system
// locale, which is also what DSH follows while nothing is chosen.
export function readDshLocale(settings) {
  try {
    const preference = settings?.describe?.().find(entry => String(entry.ns) === 'locale')?.value?.preference;
    if (typeof preference === 'string' && preference.trim()) return preference.trim();
  } catch {}
  return systemLocale();
}
export function bridgeConfig(config = {}, runtime = {}) {
  const settings = normalizeSettings(config);
  const isolated = settings.computerUseEnabled && settings.desktopTarget === 'hyperv';
  const entry = fileURLToPath(new URL(isolated ? './hyperv-relay.mjs' : './server.mjs', import.meta.url));
  const toolMode = settings.toolPreset === 'lazy' ? 'lazy' : settings.mode === 'lite' ? 'lite' : 'full';
  return {
    serverName: 'wincu', transport: 'stdio', command: process.execPath, args: [entry],
    env: { ELECTRON_RUN_AS_NODE: '1', WCU_IMAGE_MODE: 'file', WCU_COMPUTER_USE_ENABLED: settings.computerUseEnabled?'1':'0', WCU_BROWSER_ENABLED: settings.browserEnabled?'1':'0', WCU_BROWSER_ATTACH_USER: settings.browserAttachUser?'1':'0', WCU_BROWSER_ATTACH_APP: settings.browserAttachApp, WCU_BROWSER_HEADLESS: settings.browserVisible?'0':'1', WCU_BROWSER_APP: settings.browserApp, ...(settings.browserApp === 'custom' && settings.browserPath ? { WCU_BROWSER_EXE: settings.browserPath } : {}), WCU_BROWSER_SIGNIN: settings.browserSignIn?'1':'0', WCU_BROWSER_SIGNIN_MODE: settings.browserSignInMode, WCU_BROWSER_SIGNIN_MATCH: settings.browserSignInMatch, WCU_BROWSER_SIGNIN_ISOLATION: settings.browserSignInIsolation, WCU_BROWSER_SIGNIN_SITES: JSON.stringify(settings.browserSignInSites), WCU_TOOL_MODE: toolMode, WCU_ENABLED_TOOLS: JSON.stringify(enabledToolsForSettings(settings)), WCU_SETTINGS_JSON: JSON.stringify(settings),
      ...(runtime.backgroundFile && !isolated ? {WCU_BACKGROUND_FILE:runtime.backgroundFile} : {}),
      ...(process.env.DSH_HOME ? { DSH_HOME: process.env.DSH_HOME } : {}),
      ...(runtime.approvalSecret ? {WCU_APPROVAL_SECRET: runtime.approvalSecret,WCU_APPROVAL_LEDGER:runtime.approvalLedger, WCU_HOST_PID: String(process.pid),WCU_HOST_EXECUTABLE:process.execPath, WCU_HOST_PORTS: (runtime.hostPorts ?? []).join('|'), WCU_HOST_PORT_FILE:runtime.hostPortFile, WCU_USER_TABS_FILE:runtime.userTabsFile} : {}),
      ...(runtime.configFile ? { WCU_CONFIG_FILE: runtime.configFile, WCU_STATE_FILE: runtime.stateFile } : {}),
      ...(!isolated && settings.visualControlsEnabled ? Object.fromEntries(
        ['WCU_VISION_PYTHON','WCU_VISION_MODELS','WCU_VISION_DEVICE','WCU_VISION_FALLBACK_MODE'].filter(key=>process.env[key]).map(key=>[key,process.env[key]])
      ) : {}),
      ...(runtime.activityFile ? {WCU_ACTIVITY_FILE:runtime.activityFile}: {}),
      // DSH Desktop's window belongs to the process that started this host,
      // which runs the same executable; the overlay checks both before it
      // makes that window small while DSH controls the computer.
      ...(process.platform === 'win32' && process.versions.electron && !isolated ? { WCU_HOST_UI_PID: String(process.ppid), WCU_HOST_UI_EXE: process.execPath } : {}),
      ...(runtime.layoutFile ? {WCU_LAYOUT_FILE:runtime.layoutFile}: {}),
      ...(isolated ? { WCU_VM_BACKEND: settings.vmBackend, ...(settings.vmBackend === 'winrm' ? { WCU_REMOTE_HOST: settings.remoteHost } : settings.vmBackend === 'virtualbox' ? { WCU_VBOX_VM: settings.virtualboxVm } : settings.vmBackend === 'hyperv' ? { WCU_HYPERV_VM: settings.hypervVm } : {}) } : {}),
      ...(runtime.notices ? {WCU_ADAPTER_NOTICES:JSON.stringify(runtime.notices)}: {}),
      // #112: the server accepts the DSH browser extension on this user's pipe.
      // Not in a VM work mode, whose browser runs in the VM. The user's own
      // browser is independent of which browser DSH starts (Firefox too).
      ...(runtime.browserExtension && settings.browserEnabled && settings.browserExtension && !isolated
        ? { WCU_BROWSER_EXTENSION_PIPE: runtime.browserExtension.pipe, WCU_BROWSER_EXTENSION_SECRET_FILE: runtime.browserExtension.secretFile,
          ...(runtime.browserExtension.stateFile ? { WCU_BROWSER_EXTENSION_STATE_FILE: runtime.browserExtension.stateFile } : {}),
          ...(runtime.browserExtension.seenFile ? { WCU_BROWSER_EXTENSION_SEEN_FILE: runtime.browserExtension.seenFile } : {}) } : {}) },
    toolCallTimeoutMs: config.toolCallTimeoutMs ?? 90000,
    failOnStartupError: config.failOnStartupError ?? false
  };
}
export async function apply(ctx, config) {
  if (process.platform !== 'win32' && !IN_WSL) {
    ctx.logger?.warn?.('dsh-computer-use-win: only Windows and WSL2 are supported; plugin tools are disabled on %s.', process.platform);
    return;
  }
  const bridge = await import('@deepseek-ai/dsh-mcp-client');
  const support = bridgeSupport();
  const logError = limitedErrorLog(ctx.logger);
  const root = mkdtempSync(path.join(os.tmpdir(), `${CONTROL_PREFIX}${process.pid}-`));
  // Without the pipe the directory falls back to the PID rule; never block loading.
  let pipeHeld=false;
  const releaseControlDir=await holdControlDir(root).then(release=>{pipeHeld=true;return release;},error=>{ctx.logger.warn('dsh-computer-use-win: control directory pipe unavailable: %s',error?.message??error);return ()=>{};});
  ctx.effect(()=>releaseControlDir);
  const runtime = { configFile: path.join(root,'settings.json'), stateFile: path.join(root,'state.json'), backgroundFile: path.join(root,'background-desktop.json'), activityFile:path.join(root,'activity.json'), layoutFile:path.join(root,'overlay-layout.json'), userTabsFile:path.join(root,'user-tabs.json'), getLocale: () => getLocale() };
  runtime.approvalSecret = randomBytes(32).toString('base64url');
  runtime.approvalLedger=path.join(root,'approval-grants.json');
  runtime.hostPorts = [];
  // The last body written, so a deleted file can be written again (#115).
  const writeHostPorts=body=>{atomicJson(runtime.hostPortFile,body);runtime.hostPortBody=body;};
  const writeHostPortsAsync=async body=>{await atomicJsonAsync(runtime.hostPortFile,body);runtime.hostPortBody=body;};
  runtime.hostPortFile=path.join(root,'host-ports.json');writeHostPorts({ports:[],pending:true});let webServerSeen=false,hostPortsDisposed=false;const settleNoWebServer=setTimeout(()=>{if(!webServerSeen&&!hostPortsDisposed)void writeHostPortsAsync({ports:[]}).catch(logError);},1500);settleNoWebServer.unref?.();ctx.effect(()=>()=>{hostPortsDisposed=true;clearTimeout(settleNoWebServer);});
  // "Report a problem" on the settings page: the page posts here, the export
  // writes the diagnostics file, then opens the Downloads folder and the
  // new-issue page (diagnostics.mjs).
  const callLog = installCallLog(ctx);
  const pluginRoot = fileURLToPath(new URL('..', import.meta.url));
  // #112: the DSH browser extension needs no step from the user. This user's
  // native host is registered (and the extension folder refreshed) in the
  // background whenever the setting is on; a plugin that tests run is never
  // set up (extensionSetupAllowed).
  let profileHome; try { profileHome = ctx.get?.('profileContext')?.home; } catch {}
  if (extensionSetupAllowed({ pluginRoot, home: profileHome })) {
    const paths = extensionPaths();
    runtime.browserExtension = { pipe: extensionPipe(), secretFile: paths.secretFile, seenFile: paths.seenFile, stateFile: path.join(root, 'browser-extension.json') };
  }
  const extensionHost = createExtensionHostSetup({
    install: browsers => installExtensionHost({ pluginRoot, executable: process.execPath, browsers }),
    logger: ctx.logger,
  });
  const ensureExtensionHost = settings => {
    if (!runtime.browserExtension || !settings.browserEnabled || !settings.browserExtension) return;
    extensionHost.ensure(settings);
  };
  let firstBridgeStartupMs;
  const collectDiagnostics = async () => {
    const profiles = ctx.get?.('desktopProfiles');
    let current; try { current = profiles?.current; } catch {}
    // DSH Desktop 0.1 names its profile through desktopProfiles. DeepSeek
    // Harness 0.2 has none: its Host runs on the Desktop's own Electron in
    // Node mode, and profileContext names the profile folder (#121, #123).
    let profile; try { profile = ctx.get?.('profileContext'); } catch {}
    const desktop = Boolean(current || profile?.name === 'desktop' || process.versions.electron);
    let version = 'unknown'; try { version = JSON.parse(readFileSync(path.join(pluginRoot, 'package.json'), 'utf8')).version; } catch {}
    let setupTimer;
    const setupResult = await Promise.race([
      Promise.resolve(extensionHost.getResult()).catch(() => null),
      new Promise(resolve => { setupTimer = setTimeout(() => resolve(null), 200); setupTimer.unref?.(); }),
    ]).finally(() => clearTimeout(setupTimer));
    const browserExtension = runtime.browserExtension ? browserExtensionDiagnostics({
      hostDir: path.dirname(runtime.browserExtension.secretFile),
      stateFile: runtime.browserExtension.stateFile,
      nativeHostIssue: setupResult?.nativeHostIssue,
    }) : undefined;
    return exportDiagnostics({ version, settings: desired, calls: callLog.list(), host: desktop ? 'DSH Desktop' : 'DSH',
      mcpClient: support.version, bridge: { ...bridgeDiagnostics(bridge, connection, ctx.tools, enabledToolsForSettings(desired).length, support.peerMismatches),
        liveAdapterCount: liveAdapters.size, firstBridgeStartupMs },
      browserExtension,
      dshLocale: getLocale(), installSpec: readInstallSpec(pluginRoot, current?.dir ?? profile?.dir),
      secrets: [runtime.approvalSecret], serverPath: fileURLToPath(new URL('./server.mjs', import.meta.url)) });
  };
  let desired = normalizeSettings(config), desiredJson = JSON.stringify(desired), desiredKey = toolSelectionKey(desired), lastWrittenConfigJson = desiredJson;
  const sessionOverrides = new Map();
  const sessionQueues = new Map();
  const trackedSessions = new Map();
  const trackedAgents = new Set();
  const trackedAgentSet = new WeakSet();
  const trackedAgentRefs = new WeakMap();
  const agentRestrictions = new WeakMap();
  const syncingAgents = new WeakSet();
  const enqueueSessionMutation = (sessionId, fn) => {
    if (!sessionId) return Promise.resolve().then(fn);
    const prev = sessionQueues.get(sessionId);
    if (!prev) {
      let result;
      try {
        result = fn();
      } catch (error) {
        return Promise.reject(error);
      }
      if (result && typeof result.then === 'function') {
        const tail = result.then(() => {}, () => {});
        sessionQueues.set(sessionId, tail);
        tail.finally(() => {
          if (sessionQueues.get(sessionId) === tail) sessionQueues.delete(sessionId);
        });
      }
      return Promise.resolve(result);
    }
    const run = prev.then(() => fn());
    const tail = run.then(() => {}, () => {});
    sessionQueues.set(sessionId, tail);
    tail.finally(() => {
      if (sessionQueues.get(sessionId) === tail) sessionQueues.delete(sessionId);
    });
    return run;
  };
  const sessionEvents = session => session?.snapshotEvents?.() ?? session?.events ?? [];
  const findOpenWincuCommandId = (session, rawInput) => {
    const events = sessionEvents(session);
    if (!Array.isArray(events) || events.length === 0) return undefined;
    const doneIds = new Set();
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev?.type === 'command/done' && ev?.data?.commandId) {
        doneIds.add(ev.data.commandId);
        continue;
      }
      if (ev?.type === 'command/run' && ev?.data?.name === 'wincu') {
        const cid = ev?.data?.commandId;
        if (!cid || doneIds.has(cid) || String(cid).startsWith('wcu-http-')) continue;
        if (String(ev.data.args ?? '') === String(rawInput ?? '')) {
          return cid;
        }
      }
    }
    return undefined;
  };
  const trackSession = session => {
    if (session && typeof session.id === 'string' && session.id) {
      trackedSessions.set(session.id, new WeakRef(session));
    }
  };
  const findSession = sessionId => {
    if (!sessionId) return undefined;
    try {
      const fromStore = ctx.get?.('sessions')?.get?.(sessionId);
      if (fromStore) return fromStore;
    } catch {}
    const ref = trackedSessions.get(sessionId);
    const live = ref?.deref();
    if (ref && !live) trackedSessions.delete(sessionId);
    return live;
  };
  const trackAgent = agent => {
    if (!agent || typeof agent !== 'object') return;
    if (agent.session) trackSession(agent.session);
    if (trackedAgentSet.has(agent)) return;
    trackedAgentSet.add(agent);
    const ref = new WeakRef(agent);
    trackedAgentRefs.set(agent, ref);
    trackedAgents.add(ref);
  };
  // Settings decide; a conversation's own choice narrows them only while the
  // chat switch is on in settings (effectiveSessionView).
  const viewForOverride = (override, fallback) => effectiveSessionView(override, desired, fallback);
  // Command rows read in DSH's language. getLocale is declared further down;
  // a call that comes before it exists reads the system language.
  const statusLocale = () => { try { return getLocale(); } catch { return systemLocale(); } };
  const statusFor = view => formatSessionToolsStatus(view, desired, statusLocale());
  // A chat's own recorded choice (null where it made none).
  const ownOverride = ({ resolvedSession, resolvedId, excludeCommandId, excludeOpenSlashCommands, fallback }) => {
    let override = resolvedId ? sessionOverrides.get(resolvedId) : undefined;
    if (override === undefined && resolvedSession) {
      const projected = !excludeCommandId && !excludeOpenSlashCommands
        ? ctx.get?.('sessionProjections')?.stateOf?.(resolvedSession, 'wincu')
        : undefined;
      const folded = projected ?? foldWincuSessionEvents(sessionEvents(resolvedSession), desired, { excludeCommandId, excludeOpenSlashCommands, fallback });
      if (folded.computerUse !== null || folded.browser !== null) {
        override = folded;
        if (resolvedId) sessionOverrides.set(resolvedId, folded);
      }
    }
    return override;
  };
  // What a chat without its own choice gets (#116). A subagent or a fork, whose
  // header names the session it came from, follows that chat as it is now, so
  // switching control off in a chat also covers the subagents it starts.
  // Any other chat starts on, or off when settings say new chats start off
  // and it was created after that choice: older chats keep what they had.
  const chatFallback = (session, depth = 0) => {
    const header = session?.header;
    const parentId = typeof header?.parentSession === 'string' && header.parentSession ? header.parentSession : undefined;
    const parent = parentId && depth < 8 ? findSession(parentId) : undefined;
    if (parent) {
      const parentFallback = chatFallback(parent, depth + 1);
      const own = ownOverride({ resolvedSession: parent, resolvedId: parent.id ?? parentId, fallback: parentFallback });
      return { computerUse: own?.computerUse ?? parentFallback.computerUse, browser: own?.browser ?? parentFallback.browser };
    }
    const since = desired.chatDefaultSince, createdAt = header?.createdAt;
    const on = chatStartsOn(desired) || (since > 0 && Number.isFinite(createdAt) && createdAt < since);
    return { computerUse: on, browser: on };
  };
  const resolveSessionState = ({ sessionId, session, agent, excludeCommandId, excludeOpenSlashCommands } = {}) => {
    const resolvedSession = session ?? agent?.session ?? (sessionId ? findSession(sessionId) : undefined);
    const resolvedId = sessionId ?? resolvedSession?.id ?? agent?.id;
    if (resolvedSession) trackSession(resolvedSession);
    const fallback = chatFallback(resolvedSession);
    const override = ownOverride({ resolvedSession, resolvedId, excludeCommandId, excludeOpenSlashCommands, fallback });
    const { computerUse, browser } = viewForOverride(override, fallback);
    return { computerUse, browser, fallback };
  };
  const resolveSessionToolsView = sessionId => {
    const { fallback } = resolveSessionState({ sessionId });
    return viewForOverride(sessionId ? sessionOverrides.get(sessionId) : undefined, fallback);
  };
  const syncAgentRestriction = agent => {
    const unchanged = () => ({ changed: false, ready: agent ? agentRestrictions.get(agent)?.ready : undefined });
    if (!agent || syncingAgents.has(agent)) return unchanged();
    if (!agent.ctx || !ctx.tools) return unchanged();
    if (typeof ctx.tools?.restrict !== 'function' && typeof agent.ctx.tools?.restrict !== 'function') return unchanged();
    const canInject = typeof agent.ctx.inject === 'function';
    if (!canInject && typeof agent.ctx.tools?.restrict !== 'function') return unchanged();
    syncingAgents.add(agent);
    try {
      const { computerUse, browser } = resolveSessionState({ agent, session: agent.session, sessionId: agent.session?.id ?? agent.id });
      // DSH 0.3 permits denying names before registration. Its PTC root only
      // lists run_code, so enumerating getAll() would miss program bindings.
      const registeredWincu = typeof ctx.tools.schemas === 'function'
        ? ctx.tools.schemas().map(t => t.name).filter(isWincuTool)
        : TOOL_NAMES.map(name => 'mcp__wincu__windows_computer_use_' + name);
      let denyList = [];
      if (!computerUse && !browser) {
        denyList = registeredWincu;
      } else if (!computerUse && browser) {
        denyList = registeredWincu.filter(name => DESKTOP_ONLY_TOOLS.has(shortWincuName(name)));
      }
      denyList.sort();
      const denyKey = denyList.join(',');
      const prev = agentRestrictions.get(agent);
      if (prev ? prev.denyKey === denyKey : denyList.length === 0) return unchanged();
      if (prev) {
        agentRestrictions.delete(agent);
        try { prev.dispose?.(); } catch {}
      }
      if (denyList.length > 0) {
        const entry = { dispose: () => {}, denyKey, ready: undefined };
        agentRestrictions.set(agent, entry);
        try {
          if (canInject) {
            const fork = agent.ctx.inject(['tools'], scopedCtx => scopedCtx.tools.restrict({ deny: denyList }));
            entry.dispose = () => fork?.dispose?.();
            entry.ready = Promise.resolve(fork).catch(() => {});
          } else {
            const dispose = agent.ctx.tools.restrict({ deny: denyList });
            entry.dispose = typeof dispose === 'function' ? dispose : () => {};
          }
        } catch (error) {
          agentRestrictions.delete(agent);
          ctx.logger?.warn?.('dsh-computer-use-win: failed to restrict session tools: %s', error?.message ?? error);
          return { changed: false, ready: undefined };
        }
        return { changed: true, ready: entry.ready };
      }
      return { changed: true, ready: undefined };
    } finally {
      syncingAgents.delete(agent);
    }
  };
  const syncAllAgents = filterSessionId => {
    try {
      for (const agent of ctx.get?.('agents')?.list?.() ?? []) trackAgent(agent);
    } catch {}
    for (const ref of [...trackedAgents]) {
      const agent = ref.deref();
      if (!agent) { trackedAgents.delete(ref); continue; }
      const id = agent.session?.id ?? agent.id;
      if (!filterSessionId || id === filterSessionId) syncAgentRestriction(agent);
    }
  };
  const appendSessionChoice = async (session, choice, text) => {
    const commandId = `wcu-http-${randomUUID()}`;
    await session.append('command/run', {
      commandId, name: 'wincu', args: ' ' + JSON.stringify(choice), source: { kind: 'user' },
    });
    await session.append('command/done', { commandId, kind: 'success', text });
  };
  const setSessionTools = (sessionId, patch) => enqueueSessionMutation(sessionId, async () => {
    const { fallback } = resolveSessionState({ sessionId, excludeOpenSlashCommands: true });
    const prevOverride = sessionOverrides.get(sessionId);
    const nextOverride = {
      computerUse: typeof patch.computerUse === 'boolean' ? patch.computerUse : (prevOverride?.computerUse ?? null),
      browser: typeof patch.browser === 'boolean' ? patch.browser : (prevOverride?.browser ?? null),
    };
    sessionOverrides.set(sessionId, nextOverride);
    const session = findSession(sessionId);
    if (session && typeof session.append === 'function') {
      const folded = foldWincuSessionEvents(sessionEvents(session), desired, { excludeOpenSlashCommands: true, fallback });
      if (folded.computerUse !== nextOverride.computerUse || folded.browser !== nextOverride.browser) {
        try {
          await appendSessionChoice(session, nextOverride, statusFor(viewForOverride(nextOverride, fallback)));
        } catch (error) {
          ctx.logger?.warn?.('dsh-computer-use-win: failed to append session toggle event: %s', error?.message ?? error);
        }
      }
    }
    // Every agent: the subagents of this chat follow it (#116).
    syncAllAgents();
    return viewForOverride(nextOverride, fallback);
  });
  const disposedAgents = new WeakSet();
  runtime.sessionToolsFor = agent => {
    if (!agent) return undefined;
    trackAgent(agent);
    const sessionId = agent.session?.id ?? agent.id;
    if (!sessionId && !agent.session) return undefined;
    return resolveSessionState({ agent, session: agent.session, sessionId });
  };
  // DSH 0.3 appends tools after the prompt waterfall. Project the returned
  // schemas only: ToolStep checks the identity of registered definitions.
  ctx.inject(['tools','systemPrompt'], owner => {
    const prompt = owner.systemPrompt;
    if (typeof owner.tools.setRoot !== 'function' || typeof prompt.assemble !== 'function') return;
    const previous = Object.getOwnPropertyDescriptor(prompt, 'assemble');
    const read = prompt.assemble;
    let prepare = context => {
      const agent = context?.agent ?? context?.scope;
      const session = agent?.session ?? context?.session;
      const sessionId = session?.id ?? agent?.id ?? context?.sessionId;
      if (!sessionId || disposedAgents.has(agent)) return;
      return { agent, session, sessionId, ready: agent && syncAgentRestriction(agent).ready };
    };
    async function assemble(...args) {
      const view = prepare?.(args[0]);
      if (view?.ready) await view.ready;
      const result = await read.apply(this, args);
      if (!view || !prepare || disposedAgents.has(view.agent) || !Array.isArray(result?.tools)) return result;
      const tools = sessionToolDefinitions(result.tools, resolveSessionState(view));
      return tools === result.tools ? result : { ...result, tools };
    }
    Object.defineProperty(prompt, 'assemble', { configurable: true, writable: true, value: assemble });
    return () => {
      prepare = undefined;
      if (Object.getOwnPropertyDescriptor(prompt, 'assemble')?.value !== assemble) return;
      if (previous) Object.defineProperty(prompt, 'assemble', previous);
      else delete prompt.assemble;
    };
  });
  ctx.inject(['tools'], owner => {
    const registry = owner.tools;
    // 0.2.2 executors read declarations from definitions(scope, toolSet) outside
    // the prompt waterfall. Preserve the host's admitted set and executable lookup.
    if (typeof registry.setExecutor !== 'function' || typeof registry.definitions !== 'function') return;
    const previous = Object.getOwnPropertyDescriptor(registry, 'definitions');
    const read = registry.definitions;
    let sessionFor = runtime.sessionToolsFor;
    function definitions(scope, toolSet) {
      const admitted = read.call(this, scope, toolSet);
      const state = scope?.session && !disposedAgents.has(scope) && sessionFor?.(scope);
      return state ? sessionToolDefinitions(admitted, state) : admitted;
    }
    Object.defineProperty(registry, 'definitions', { configurable: true, writable: true, value: definitions });
    return () => {
      sessionFor = undefined;
      if (Object.getOwnPropertyDescriptor(registry, 'definitions')?.value !== definitions) return;
      if (previous) Object.defineProperty(registry, 'definitions', previous);
      else delete registry.definitions;
    };
  });
  ctx.effect(() => () => {
    for (const ref of trackedAgents) {
      const agent = ref.deref();
      if (!agent) continue;
      const entry = agentRestrictions.get(agent);
      if (entry) {
        agentRestrictions.delete(agent);
        try { entry.dispose?.(); } catch {}
      }
    }
    trackedAgents.clear();
    trackedSessions.clear();
    sessionOverrides.clear();
    sessionQueues.clear();
  });

  ctx.inject(['webServer'], owner => {
    webServerSeen=true;clearTimeout(settleNoWebServer);
    try { if(!owner.webServer.port)writeHostPorts({ports:[],pending:true}); }
    catch (error) { logError(error); }
    let timer;
    const update=async()=>{
      const port=owner.webServer.port;
      if (!port) return;
      if (!runtime.hostPorts.includes(String(port))) {
        const ports = [String(port)];
        if (hostPortsDisposed) return;
        await writeHostPortsAsync({ ports });
        if (hostPortsDisposed) return;
        runtime.hostPorts = ports;
      }
      clearInterval(timer);timer=undefined;
    };
    owner.effect(()=>{timer=setInterval(()=>{void update().catch(logError);},250);timer.unref();return ()=>clearInterval(timer);});
    void update().catch(logError);
    const registerRoute = (path, handle) => owner.effect(() => {
      try {
        return owner.webServer.register({ kind: 'exact', path, handler: async (request, response) => {
          try { await handle(request, response); }
          catch (error) {
            logError(error);
            if (response.destroyed || response.writableEnded) return;
            if (response.headersSent) return response.end();
            response.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
            response.end('{"ok":false,"error":"WCU_HOST_REQUEST_FAILED"}');
          }
        } });
      } catch (error) {
        logError(error);
        return () => {};
      }
    });
    if (typeof owner.webServer.register === 'function') owner.effect(() => {
      try { return owner.webServer.register({ kind: 'exact', path: DIAGNOSTICS_ROUTE, handler: createDiagnosticsHandler({ collect: collectDiagnostics, logger: owner.logger }) }); }
      catch (error) { owner.logger.warn('dsh-computer-use-win: the problem-report route is unavailable: %s', error?.message ?? error); return () => {}; }
    });
    if (typeof owner.webServer.register === 'function') {
      registerRoute(HYPERV_ROUTE, createHypervSetupHandler({ settings: () => desired, reconnect: (target, backend) => applySettings(desired, desiredJson, { target, backend }) }));
      registerRoute(RESTART_ROUTE, createRestartHandler({ logger: owner.logger }));
    }
    // One update handler for this host: the folder check asks it whether an
    // update (started from another window, or at startup) is running.
    const npmUpdate = createNpmUpdateHandler({
      getProfile: () => owner.get('profileContext'),
      agentsRunning: () => owner.get('agents')?.list().some(agent => agent?.status === 'running') ?? false,
    });
    if (typeof owner.webServer.register === 'function') owner.effect(() => {
      try { return owner.webServer.register({ kind: 'exact', path: UPDATE_READY_ROUTE, handler: createUpdateReadyHandler({ logger: owner.logger, busy: npmUpdate.busy }) }); }
      catch (error) { owner.logger.warn('dsh-computer-use-win: the update check route is unavailable: %s', error?.message ?? error); return () => {}; }
    });
    if (typeof owner.webServer.register === 'function') owner.effect(() => {
      try { return owner.webServer.register({ kind: 'exact', path: VISION_CHECK_ROUTE, handler: createVisionCheckHandler({ settings: () => desired }) }); }
      catch (error) { owner.logger.warn('dsh-computer-use-win: the icon recognition check route is unavailable: %s', error?.message ?? error); return () => {}; }
    });
    if (typeof owner.webServer.register === 'function') owner.effect(() => {
      try { return owner.webServer.register({ kind: 'exact', path: BROWSER_CHECK_ROUTE, handler: createBrowserCheckHandler({ settings: readSavedConfig }) }); }
      catch (error) { owner.logger.warn('dsh-computer-use-win: the browser check route is unavailable: %s', error?.message ?? error); return () => {}; }
    });
    if (typeof owner.webServer.register === 'function') {
      const isSignInClearBusy = () => {
        if (owner.get('agents')?.list().some(agent => agent?.status === 'running')) return true;
        try {
          const saved = JSON.parse(readFileSync(runtime.stateFile, 'utf8'));
          const guest = runningDesktop ? JSON.parse(runningDesktop)[0] === 'hyperv' : false;
          if (saved.active > 0 && (guest || !Number.isSafeInteger(saved.pid) || processAlive(saved.pid))) return true;
        } catch (error) {
          if (['EACCES', 'EBUSY', 'EPERM'].includes(error?.code)) return true;
        }
        return false;
      };
      registerRoute(BROWSER_SIGNIN_ROUTE, createBrowserSignInHandler({
        settings: readSavedConfig,
        agentsRunning: isSignInClearBusy,
        policyApplying: () => runtime.browserSignInPending?.() ?? false,
        withIdleBrowserReleased: async (fn, activeIds = []) => {
          let outcome;
          selectionPending++;
          const job = updates.then(async () => {
            if (stopped) return;
            if (isSignInClearBusy()) {
              outcome = { removed: [], busy: [], inUse: activeIds };
              return;
            }
            const previous = connection;
            connection = undefined;
            runningSelection = runningDesktop = runningSignIn = runningSignInSettings = undefined;
            if (previous) {
              try { await previous.dispose(); } catch (error) { logError(error); }
              try { await previous.await(); } catch { }
            }
            try {
              outcome = await fn();
            } finally {
              if (!stopped) {
                const latest = { ...desired }, latestSelection = desiredKey;
                try {
                  const nextBridge = await prepareBridge({ ...config, ...latest });
                  if (!stopped) {
                    await replaceBridge(nextBridge);
                    runningSelection = latestSelection;
                    runningDesktop = desktopRoute(latest);
                    runningSignIn = signInRoute(latest);
                    runningSignInSettings = latest;
                    syncAllAgents();
                  }
                } catch (error) {
                  logError(error);
                  selectionRetry = { at: Date.now() + 500, delay: 500 };
                }
              }
            }
          }).finally(() => { selectionPending--; });
          updates = job.catch(() => {});
          await job;
          return outcome;
        },
      }));
    }
    // Self-learning: the settings page lists, switches and deletes notes and
    // asks for a review. The learner is installed below; requests come later.
    if (typeof owner.webServer.register === 'function') owner.effect(() => {
      try { return owner.webServer.register({ kind: 'exact', path: EXPERIENCE_ROUTE, handler: createExperienceHandler({ status: () => learner.status(), reviewNow: () => learner.reviewNow() }) }); }
      catch (error) { owner.logger.warn('dsh-computer-use-win: the self-learning route is unavailable: %s', error?.message ?? error); return () => {}; }
    });
    // #112 / #159: the settings page's browser extension card.
    if (typeof owner.webServer.register === 'function') {
      const latestSettings = () => { try { return readSavedConfig() ?? desired; } catch { return desired; } };
      registerRoute(BROWSER_EXTENSION_ROUTE, createBrowserExtensionHandler({
        allowed: () => Boolean(runtime.browserExtension), stateFile: runtime.browserExtension?.stateFile,
        browsers: () => extensionBrowsersFor(latestSettings()),
        launchableBrowsers: () => installedBrowsers(),
        getSetupResult: () => extensionHost.getResult(),
        setup: () => extensionHost.setup(latestSettings()),
      }));
      registerRoute(NPM_UPDATE_ROUTE, npmUpdate);
    }
    if (typeof owner.webServer.register === 'function') owner.effect(() => {
      try {
        return owner.webServer.register({
          kind: 'exact',
          path: SESSION_TOOLS_ROUTE,
          handler: createSessionToolsHandler({
            getSessionTools: sessionId => resolveSessionToolsView(sessionId),
            setSessionTools: (sessionId, patch) => setSessionTools(sessionId, patch),
            getGlobalDefaults: () => desired,
          }),
        });
      } catch (error) {
        owner.logger.warn('dsh-computer-use-win: the session-tools route is unavailable: %s', error?.message ?? error);
        return () => {};
      }
    });
  });
  ctx.inject(['sessionProjections'], owner => {
    if (typeof owner.sessionProjections?.register === 'function') owner.effect(() => {
      try { return owner.sessionProjections.register(createSessionToolsProjectionUnit(() => desired)); }
      catch (error) { owner.logger.warn('dsh-computer-use-win: session projection registration unavailable: %s', error?.message ?? error); return () => {}; }
    });
  });
  // /wincu exists while the chat switch is on in settings. With it off every
  // conversation follows the settings, so there is nothing to switch; turning
  // it on in settings registers the command again (syncWincuCommand runs on
  // each settings change).
  let wincuCommandsOwner, wincuCommandDispose;
  const syncWincuCommand = () => {
    const owner = wincuCommandsOwner;
    const wanted = Boolean(owner) && desired.showChatControls === true;
    if (wanted === Boolean(wincuCommandDispose)) return;
    if (!wanted) {
      const dispose = wincuCommandDispose;
      wincuCommandDispose = undefined;
      try { dispose?.(); } catch (error) { ctx.logger?.warn?.('dsh-computer-use-win: /wincu command removal failed: %s', error?.message ?? error); }
      return;
    }
    try {
      wincuCommandDispose = owner.effect(() => {
        try { return owner.commands.register(wincuCommand); }
        catch (error) { owner.logger.warn('dsh-computer-use-win: /wincu command registration unavailable: %s', error?.message ?? error); return () => {}; }
      });
    } catch (error) {
      wincuCommandDispose = undefined;
      ctx.logger?.warn?.('dsh-computer-use-win: /wincu command registration unavailable: %s', error?.message ?? error);
    }
  };
  const wincuCommand = {
          name: 'wincu',
          description: 'Toggle Windows Computer Use or Browser Use for this conversation',
          input: { hint: '[on|off|toggle|desktop on|off|browser on|off]' },
          handler: ({ commandId, agent, rawInput }) => {
            const session = agent?.session;
            const sessionId = session?.id ?? agent?.id;
            return enqueueSessionMutation(sessionId, async () => {
              if (agent) trackAgent(agent);
              if (session) trackSession(session);
              const activeCommandId = commandId ?? findOpenWincuCommandId(session, rawInput);
              const current = resolveSessionState({ sessionId, session, agent, excludeCommandId: activeCommandId, excludeOpenSlashCommands: true });
              const trimmed = String(rawInput ?? '').trim();
              if (!trimmed || trimmed === 'status' || trimmed === '?') {
                return { kind: 'success', text: statusFor(current) };
              }
              const currentOverride = sessionId ? sessionOverrides.get(sessionId) : undefined;
              const base = {
                computerUse: currentOverride?.computerUse ?? null,
                browser: currentOverride?.browser ?? null,
              };
              const next = parseWincuCommandArgs(rawInput, { ...base, defaultComputerUse: current.fallback.computerUse, defaultBrowser: current.fallback.browser }, desired);
              if (!next) {
                return { kind: 'error', text: wincuUsageText(statusLocale()) };
              }
              if (sessionId) sessionOverrides.set(sessionId, next);
              // Every agent: the subagents of this chat follow it (#116).
              syncAllAgents();
              const statusText = statusFor(viewForOverride(next, current.fallback));
              const events = sessionEvents(session);
              let hasHttpAfterActive = false;
              if (activeCommandId && Array.isArray(events)) {
                const activeIdx = events.findIndex(ev => ev?.type === 'command/run' && ev?.data?.commandId === activeCommandId);
                if (activeIdx >= 0) {
                  hasHttpAfterActive = events.slice(activeIdx + 1).some(
                    ev => ev?.type === 'command/run' && ev?.data?.name === 'wincu' && String(ev?.data?.commandId ?? '').startsWith('wcu-http-'),
                  );
                }
              }
              // DSH records the word "toggle" before calling the handler. A
              // replay has neither the old preference nor the parent's state.
              const relative = /(?:^|\s)toggle$/i.test(trimmed);
              const usesChatDefault = relative && (base.computerUse === null || base.browser === null)
                && (!chatStartsOn(desired) || !!session?.header?.parentSession);
              const folded = hasHttpAfterActive && foldWincuSessionEvents(events, desired, { fallback: current.fallback });
              if (typeof session?.append === 'function' && (usesChatDefault ||
                  (folded && (folded.computerUse !== next.computerUse || folded.browser !== next.browser)))) {
                try { await appendSessionChoice(session, next, statusText); }
                catch (error) {
                  ctx.logger?.warn?.('dsh-computer-use-win: failed to reconcile session toggle event: %s', error?.message ?? error);
                  throw error;
                }
              }
              return { kind: 'success', text: statusText };
            });
          },
  };
  ctx.inject(['commands'], owner => {
    if (typeof owner.commands?.register !== 'function') return;
    wincuCommandsOwner = owner;
    syncWincuCommand();
    // The owner's disposal removes a registration it holds.
    return () => { if (wincuCommandsOwner === owner) { wincuCommandsOwner = undefined; wincuCommandDispose = undefined; } };
  });
  ctx.inject(['agents'], owner => {
    try {
      for (const agent of owner.agents?.list?.() ?? []) {
        trackAgent(agent);
        syncAgentRestriction(agent);
      }
      owner.on?.('agent/created', payload => {
        const agent = payload?.agent ?? payload;
        if (!agent) return;
        disposedAgents.delete(agent);
        trackAgent(agent);
        syncAgentRestriction(agent);
      }, { global: true });
      owner.on?.('agent/disposed', payload => {
        const agent = payload?.agent ?? payload;
        if (!agent) return;
        disposedAgents.add(agent);
        const entry = agentRestrictions.get(agent);
        if (entry) {
          agentRestrictions.delete(agent);
          try { entry.dispose?.(); } catch {}
        }
        const ref = trackedAgentRefs.get(agent);
        if (ref) {
          trackedAgentRefs.delete(agent);
          trackedAgents.delete(ref);
        }
        trackedAgentSet.delete(agent);
      }, { global: true });
    } catch (error) {
      owner.logger.warn('dsh-computer-use-win: agent tracking unavailable: %s', error?.message ?? error);
    }
  });
  try {
    ctx.on?.('tools/change', () => { syncAllAgents(); }, { global: true });
  } catch {}
  try {
    ctx.on?.('system-prompt/assemble', async (assembly, context, next) => {
      const agent = context?.agent ?? context?.scope;
      const session = agent?.session ?? context?.session;
      const sessionId = session?.id ?? agent?.id ?? context?.sessionId;
      if (agent) trackAgent(agent);
      if (session) trackSession(session);
      const { changed: restrictionChanged, ready: restrictionReady } = agent && sessionId
        ? syncAgentRestriction(agent)
        : { changed: false, ready: undefined };
      if (restrictionReady) {
        try { await restrictionReady; } catch {}
      }
      const assembled = await next();
      if (!sessionId) return assembled;
      const sessionState = resolveSessionState({ sessionId, session, agent });
      let sdkSectionText;
      const hasSdkSection = Array.isArray(assembled?.sections) && assembled.sections.some(sec => sec?.name === 'tools:sdk');
      if (hasSdkSection && agent && (restrictionChanged || !sessionState.computerUse || !sessionState.browser)) {
        const sdkSecDef = typeof ctx.tools?.sdkSection === 'function' ? ctx.tools.sdkSection() : undefined;
        if (typeof sdkSecDef?.text === 'function') {
          try {
            sdkSectionText = sdkSecDef.text({ ...context, scope: context?.scope ?? agent });
          } catch {}
        }
      }
      const filtered = filterAssemblyForSession(assembled, { sessionState, globalSettings: desired, sdkSectionText });
      return attachLearnedRecallToAssembly(filtered, {
        sessionState,
        globalSettings: desired,
      });
    }, { global: true });
  } catch {}
  const LEARNING_INTENT_TTL_MS = 5 * 60 * 1000;
  const learningIntents = new Map();
  runtime.learningIntentFor = (sessionId, turn) => {
    if (typeof sessionId !== 'string' || !sessionId) return null;
    if (!Number.isInteger(turn) || turn < 1) return null;
    const now = Date.now();
    const entry = learningIntents.get(sessionId);
    if (!entry || entry.expiresAt <= now) {
      learningIntents.delete(sessionId);
      return null;
    }
    if (!Number.isInteger(entry.boundTurn) || entry.boundTurn !== turn) {
      learningIntents.delete(sessionId);
      return null;
    }
    return { expiresAt: entry.expiresAt, turn: entry.boundTurn };
  };
  try {
    ctx.on?.('agent/pre-step', async (payload, next) => {
      const decision = await next();
      if (!decision || decision.kind !== 'enter') return decision;
      const agent = payload?.agent;
      const session = agent?.session;
      const sessionId = session?.id ?? agent?.id;
      if (!sessionId) return decision;
      if (agent) trackAgent(agent);
      if (session) trackSession(session);
      const stepTurn = Number.isInteger(payload?.turn) && payload.turn >= 1
        ? payload.turn
        : (agent?.phase?.kind === 'running' && Number.isInteger(agent.phase.turn) && agent.phase.turn >= 1 ? agent.phase.turn : undefined);
      const humanPrompt = extractClaimedHumanPrompt(payload?.messages);
      if (humanPrompt) {
        if (Number.isInteger(stepTurn) && stepTurn >= 1 && hasExplicitLearningIntent(humanPrompt)) {
          if (learningIntents.size >= 64 && !learningIntents.has(sessionId)) {
            learningIntents.delete(learningIntents.keys().next().value);
          }
          learningIntents.set(sessionId, { expiresAt: Date.now() + LEARNING_INTENT_TTL_MS, boundTurn: stepTurn });
        } else {
          learningIntents.delete(sessionId);
        }
      }
      const sessionState = resolveSessionState({ sessionId, session, agent });
      return applyLearnedRecallPreStep({
        messages: payload?.messages,
        decision,
        sessionState,
        globalSettings: desired,
      });
    }, { global: true });
  } catch {}
  installHostPolicy(ctx, runtime);
  // The MCP server polls these files until DSH has closed its connection, which
  // runs alongside this adapter's disposal, and its next write would recreate a
  // removed directory. Remove it once the server has had time to exit; the
  // next start sweeps whatever a crash or a quit left behind.
  ctx.effect(() => () => { for (const delay of [1500, 6000]) setTimeout(() => removeControlDir(root), delay).unref(); });
  const sweepTimer = setTimeout(() => { void sweepControlDirs({ keep: root }).catch(logError); }, 3000);
  sweepTimer.unref();
  ctx.effect(() => () => clearTimeout(sweepTimer));
  if(!support.tested){runtime.notices={hostBridgeUnverified:support.version};ctx.logger.warn('dsh-computer-use-win: bridge %s is unverified for this release; actions requiring approval fail closed if approval is unavailable.',support.version);}
  if(support.peerMismatches.length)ctx.logger.warn('dsh-computer-use-win: bridge %s resolved DSH peer versions outside its declared requirements: %s. Use the bridge supplied with this DSH Host.',support.version,support.peerMismatches.map(({name,expected,actual})=>name+' '+actual+' (expected '+expected+')').join(', '));
  if(support.legacyApprovalUiUnverified){runtime.notices={...runtime.notices,legacyApprovalUiUnverified:support.version};ctx.logger.warn('dsh-computer-use-win: legacy bridge %s does not support interactive web approval prompts; actions requiring approval will be blocked.',support.version);}
  // Reset settings go to the DSH log and, through the server, into the health
  // and tools results the agent reads. Which duplicate's tools DSH keeps is
  // up to the host, so a duplicate entry is reported in the log only.
  const self = {};
  if (config?.[REPAIRED_SETTINGS]?.length) {
    runtime.notices = {...runtime.notices, settingsRepaired: [...config[REPAIRED_SETTINGS]] };
    ctx.logger.warn('dsh-computer-use-win: saved settings this version does not offer were reset to their defaults: %s', runtime.notices.settingsRepaired.join('; '));
  }
  liveAdapters.add(self); ctx.effect(() => () => { liveAdapters.delete(self); });
  if (liveAdapters.size > 1) ctx.logger.warn('dsh-computer-use-win: %d entries of this plugin run in one profile, and DSH keeps only one set of mcp__wincu tools. Remove the extra entry from dsh.profile.bundles in the profile package.json or from its cordis.patch.yml.', liveAdapters.size);
  let runningSelection, connection, stopped = false;
  const desktopRoute = settings => JSON.stringify(!settings.computerUseEnabled ? ['disabled', ''] : settings.desktopTarget === 'hyperv' ? ['hyperv', settings.vmBackend, vmTargetOf(settings)] : ['local', '']);
  const signInRoute = effectiveSignInPolicyKey;
  let runningDesktop, runningSignIn, runningSignInSettings;
  runtime.desktopRoutePending = () => runningDesktop !== desktopRoute(desired);
  runtime.browserSignInPending = () => runningSignIn !== signInRoute(desired);
  runtime.usesGuestLoopback = () => desired.computerUseEnabled && desired.desktopTarget === 'hyperv';
  const writeConfigIfChanged = (settings, json = JSON.stringify(settings)) => {
    if (json === lastWrittenConfigJson) return;
    atomicJson(runtime.configFile, settings);
    lastWrittenConfigJson = json;
  };
  // Read only when the overlay asks, at most every 5 s and again after DSH's
  // change notice: the locale entry may start after this plugin, and an idle
  // plugin never calls describe(), which announces every entry the first time.
  let settingsService, uiLocale = systemLocale(), localeReadAt = 0;
  const getLocale = () => {
    if (Date.now() - localeReadAt > 5000) { uiLocale = readDshLocale(settingsService); localeReadAt = Date.now(); }
    return uiLocale;
  };
  // The plan is asked for only while the tools take it: not with the task list
  // grouping calls by itself, nor in a virtual machine, whose server may be older.
  const activity = installActivity(ctx,runtime.activityFile,{getSettings:()=>desired,getLocale,requirePlan:()=>desired.taskListMode!=='auto'&&desired.desktopTarget!=='hyperv',stateFile:runtime.stateFile});
  const learner = installLearner(ctx,{getSettings:()=>desired,getLocale});
  // A new DSH language reaches the overlay while it is idle too. DSH sends its
  // change notice from inside describe(), so the language is read once that
  // call has returned.
  let localeRefresh;
  const refreshLocale = () => {
    localeReadAt = 0;
    if (localeRefresh) return;
    localeRefresh = setTimeout(() => {
      localeRefresh = undefined;
      try { activity.refresh(); } catch (error) { logError(error); }
    }, 0);
    localeRefresh.unref?.();
  };
  ctx.effect(() => () => { clearTimeout(localeRefresh); localeRefresh = undefined; });
  let updates = Promise.resolve();
  // Low disruption opens the apps DSH starts on a hidden desktop of this
  // Windows session. The desktop belongs to this adapter, not to the server,
  // so its apps outlive an MCP restart (DSH restarts MCP for tool and browser
  // settings). It opens when the server first asks for it (a request file next
  // to backgroundFile, which then holds its name) and closes with DSH or when
  // the virtual machine is chosen; closing it ends the apps on it.
  // backgroundReady: the name the file holds while the desktop is open.
  let backgroundOwner, backgroundReady;
  const backgroundRequest = backgroundRequestFile(runtime.backgroundFile);
  const closeBackground = async () => {
    const owner = backgroundOwner;
    backgroundOwner = backgroundReady = undefined;
    try { rmSync(runtime.backgroundFile, { force: true }); } catch {}
    return owner?.dispose();
  };
  const openBackground = () => {
    const owner = startBackgroundDesktop(error => {
      if (backgroundOwner !== owner) return;
      void closeBackground().catch(logError);
      logError(error);
    });
    backgroundOwner = owner;
    owner.ready.then(() => {
      if (backgroundOwner === owner) { atomicJson(runtime.backgroundFile, { name: owner.name }); backgroundReady = { name: owner.name }; }
    }).catch(error => {
      if (backgroundOwner !== owner) return;
      backgroundOwner = undefined;
      try { atomicJson(runtime.backgroundFile, { error: String(error?.message ?? error).slice(0, 400), at: Date.now() }); } catch {}
      logError(error);
    });
  };
  async function prepareBridge(settings) { ensureExtensionHost(normalizeSettings(settings)); return bridgeConfig(settings, runtime); }
  // A settings change starts a new bridge rather than updating the running one.
  // cordis 4.0 (DSH Desktop 2.0) drops the promise of the restart that
  // Fiber.update() begins, so a desktop that cannot start, such as a VM whose
  // connection is not configured yet, rejected it unhandled, and DSH's
  // fail-loud handler then quit the host. Awaiting the new bridge keeps the
  // failure on this path, where it is logged and retried.
  async function replaceBridge(options) {
    const previous = connection;
    connection = undefined;
    if (previous) {
      try { await previous.dispose(); } catch (error) { logError(error); }
      // Unloading finishes after dispose() returns, and the bridge's server
      // name is free only then.
      try { await previous.await(); } catch {}
    }
    if (stopped) return;
    connection = ctx.plugin(bridge, options);
    await connection;
  }
  let saveOverlayPatch, settingsSource = 'entry', namespaceScope, layoutId, layoutStatKey = '', layoutSaving = false, layoutRetry = { id: undefined, at: 0, delay: 0 };
  // A path can be saved and checked between two polls of the desktop backend.
  function readSavedConfig() {
    const raw=settingsSource==='namespace' ? namespaceScope?.get() : {...config,...repairStaleSettings(ctx.fiber.entry?.options?.config).value};
    return raw && normalizeSettings(raw);
  }
  let selectionPending=0,selectionRetry={at:0,delay:0};
  // The settings page applies each change as it is made. A burst of changes
  // (a few switches within a second) restarts the tools once, after the last.
  const SETTINGS_SETTLE_MS = 700;
  let settingsChangedAt = 0;
  atomicJson(runtime.configFile, desired);
  ctx.effect(() => () => { stopped = true; void closeBackground().catch(logError); });
  const isSelectedVm = ({ target, backend }) => desired.computerUseEnabled && desired.desktopTarget === 'hyperv' && desired.vmBackend === backend && vmTargetOf(desired) === target;
  const applySettings = (next, nextJson, reconnectVm) => {
    const nextSettings = next === desired ? desired : normalizeSettings(next);
    const json = next === desired ? desiredJson : (nextJson ?? JSON.stringify(nextSettings));
    // A preview shows the DSH language of this moment. It goes into the
    // activity file before the server reads the new preview token.
    if (nextSettings.previewToken !== desired.previewToken || nextSettings.progressPreviewToken !== desired.progressPreviewToken) { localeReadAt = 0; activity.refresh(); }
    writeConfigIfChanged(nextSettings, json);
    // Windows readers can briefly deny replacement. Keep desired unchanged
    // on a failed write so the next poll retries the pending settings.
    if (nextSettings !== desired) {
      desired = nextSettings;
      desiredJson = json;
      desiredKey = toolSelectionKey(desired);
      settingsChangedAt = Date.now();
      ensureExtensionHost(desired);
      syncAllAgents();
      syncWincuCommand();
    }
    selectionPending++;
    const pending = updates.then(async () => {try{
      if (stopped || (reconnectVm && !isSelectedVm(reconnectVm))) return;
      if (!reconnectVm && runningSelection === desiredKey) return;
      while (!reconnectVm && !isSignInPolicyTightening(runningSignInSettings, desired) && !stopped && Date.now() - settingsChangedAt < SETTINGS_SETTLE_MS) await new Promise(resolve => setTimeout(resolve, 100));
      if (stopped || (!reconnectVm && runningSelection === desiredKey)) return;
      const deadline = Date.now() + 65000;
      while (runningDesktop !== undefined) {
        let active = false;
        try {
          const saved = JSON.parse(readFileSync(runtime.stateFile,'utf8'));
          const guest = JSON.parse(runningDesktop)[0] === 'hyperv';
          active = saved.active > 0 && (guest || !Number.isSafeInteger(saved.pid) || processAlive(saved.pid));
        } catch (error) {
          if (['EACCES','EBUSY','EPERM'].includes(error.code)) active = true;
          else if (error.code !== 'ENOENT') throw error;
        }
        if (!active || stopped) break;
        if (Date.now() > deadline) throw new Error('Tool selection change is waiting for the current desktop action to finish');
        await new Promise(resolve => setTimeout(resolve,100));
      }
      if (stopped || (reconnectVm && !isSelectedVm(reconnectVm))) return;
      const latest={...desired},latestSelection=desiredKey;
      const required = runningDesktop !== desktopRoute(latest) || Boolean(reconnectVm);
      const nextConfig = { ...config, ...latest };
      if (required) nextConfig.failOnStartupError = true;
      const nextBridge = await prepareBridge(nextConfig);
      if (stopped) return;
      // The virtual machine cannot reach the hidden desktop's apps: choosing it
      // (or disabling Computer Use) closes them, whether or not the machine connects.
      if (latest.desktopTarget === 'hyperv' || !latest.computerUseEnabled) await closeBackground();
      runningSelection = runningDesktop = runningSignIn = runningSignInSettings = undefined;
      await replaceBridge(nextBridge);
      runningSelection = latestSelection; runningDesktop = desktopRoute(latest); runningSignIn = signInRoute(latest); runningSignInSettings = latest; selectionRetry={at:0,delay:0};
      syncAllAgents();
    }catch(error){
      const delay=Math.min((selectionRetry.delay||250)*2,60000);selectionRetry={at:Date.now()+delay,delay};throw error;
    }finally{selectionPending--;}
    });
    updates = pending.catch(() => {});
    return pending;
  };
  // A temp-file cleanup (Storage Sense, Disk Cleanup, a third-party cleaner)
  // can delete this folder, or single files in it, while DSH runs (#115). The
  // server then keeps its last settings, and this writes every file the
  // adapter owns again within CONTROL_CHECK_MS. The server writes its own
  // files (state, overlay layout, user tabs, approvals) again itself.
  let controlCheckAt = 0, restoreWarnedAt = 0, restoresSinceWarning = 0;
  const restoreControlFiles = () => {
    let present;
    try { present = new Set(readdirSync(root)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; present = new Set(); }
    const restored = [];
    let failure;
    const restore = (name, write) => {
      if (present.has(name)) return;
      try { write(); restored.push(name); } catch (error) { failure ??= error; }
    };
    // settings.json first: its write puts the folder itself back.
    restore('settings.json', () => { atomicJson(runtime.configFile, desired); lastWrittenConfigJson = desiredJson; });
    if (runtime.hostPortBody) restore('host-ports.json', () => atomicJson(runtime.hostPortFile, runtime.hostPortBody));
    restore('activity.json', () => activity.refresh());
    if (backgroundReady) restore('background-desktop.json', () => atomicJson(runtime.backgroundFile, backgroundReady));
    // The pipe still holds the folder; its marker keeps another DSH's sweep off it.
    if (pipeHeld) restore('.pipe-owner', () => writeFileSync(path.join(root, '.pipe-owner'), '1'));
    if (failure) logError(failure);
    if (!restored.length) return;
    if (Date.now() - restoreWarnedAt < 60000) { restoresSinceWarning++; return; }
    ctx.logger.warn('dsh-computer-use-win: files in %s were deleted while DSH was running (a temp-file cleanup?) and were written again: %s%s', root, restored.join(', '),
      restoresSinceWarning ? ` (${restoresSinceWarning} more times in the last minute)` : '');
    restoreWarnedAt = Date.now(); restoresSinceWarning = 0;
  };
  // Volatile references belong to this adapter. Keep their polling lifetime
  // with the owner rather than a settings-service injection child.
  ctx.effect(() => {
    const timer = setInterval(()=>{
      if (Date.now() >= controlCheckAt) {
        controlCheckAt = Date.now() + CONTROL_CHECK_MS;
        try { restoreControlFiles(); } catch (error) { logError(error); }
      }
      if(saveOverlayPatch&&!layoutSaving)try{
        const st = statSync(runtime.layoutFile, { bigint: true, throwIfNoEntry: false });
        const statKey = st ? `${st.ino}:${st.mtimeNs}:${st.size}` : '';
        // An unchanged file is skipped, except when its failed save is due for
        // a retry: the backoff ends without the file changing.
        const retryDue = layoutRetry.id !== undefined && Date.now() >= layoutRetry.at;
        if (st && (statKey !== layoutStatKey || retryDue)) {
          const layout=JSON.parse(readFileSync(runtime.layoutFile,'utf8'));
          layoutStatKey = statKey;
          // A failed save is retried with backoff (0.5 s, doubling up to 60 s) and
          // a newer layout at once. A patch that cannot apply is dropped.
          if(layout.id!==layoutId&&!(layout.id===layoutRetry.id&&Date.now()<layoutRetry.at)){
            const allowed=['progressOverlayWidth','progressOverlayHeight','progressOverlayPosition','progressOverlayX','progressOverlayY','progressOverlayLocked'];
            let usable=false;
            try{
              if(!layout.patch||typeof layout.patch!=='object'||Object.keys(layout.patch).some(key=>!allowed.includes(key)))throw Error('Invalid overlay layout patch');
              normalizeSettings({...desired,...layout.patch});
              usable=!(layout.base&&Object.entries(layout.base).some(([key,value])=>!allowed.includes(key)||desired[key]!==value));
            }finally{if(!usable){layoutId=layout.id;if(layoutRetry.id===layout.id)layoutRetry={id:undefined,at:0,delay:0};}}
            if(usable){
              layoutSaving=true;
              Promise.resolve().then(()=>saveOverlayPatch(layout.patch)).then(()=>{layoutId=layout.id;layoutRetry={id:undefined,at:0,delay:0};},error=>{
                const delay=layoutRetry.id===layout.id?Math.min(layoutRetry.delay*2,60000):500;
                layoutRetry={id:layout.id,at:Date.now()+delay,delay};layoutStatKey='';logError(error);
              }).finally(()=>{layoutSaving=false;}).catch(logError);
            }
          }
        }
      }catch(error){if(error.code!=='ENOENT')logError(error);}
      try {
        if (existsSync(backgroundRequest)) {
          rmSync(backgroundRequest, { force: true });
          if (!backgroundOwner && desired.computerUseEnabled && desired.desktopTarget !== 'hyperv' && !stopped) openBackground();
        }
      } catch (error) { logError(error); }
      // Older validators keep plain values rather than volatile references.
      // The Loader still commits the validated raw options for those hosts.
      // The raw entry still holds any value the validator reset; reset it here too.
      try {
        const next=readSavedConfig();
        if(next){const nextJson=JSON.stringify(next);if(nextJson!==desiredJson)applySettings(next,nextJson).catch(logError);}
        if(runningSelection!==desiredKey&&selectionPending===0&&Date.now()>=selectionRetry.at)applySettings(desired,desiredJson).catch(logError);
      }
      catch(error){logError(error);}
    },250);
    timer.unref(); return ()=>clearInterval(timer);
  });
  ctx.inject(['settings'], settingsContext => {
    settingsService = settingsContext.settings; localeReadAt = 0;
    settingsContext.effect(() => () => { settingsService = undefined; localeReadAt = 0; });
    settingsContext.on?.('settings/document-updated', ns => { if (String(ns) === 'locale') refreshLocale(); });
    if (settingsMode(settingsContext.settings) === 'entry') {
      if(typeof settingsContext.settings.update==='function')settingsContext.inject(['configEditor'],owner=>{
        // DSH 0.2.2's Loader (cordis 4.1) keeps a wrapper of the plugin's fiber
        // on its entry where 0.2.1 kept the fiber itself; the fiber knows its
        // entry either way (#72).
        saveOverlayPatch=patch=>{
          const entries=owner.configEditor.entries();
          const entry=findOwnEntry(entries,ctx.fiber);
          if(!entry)throw Error('DSH has no editable profile entry for this plugin (check if it is duplicated or nested inside another entry), so overlay position and size changes cannot be saved.');
          return owner.settings.update(entry.options.id,patch);
        };
        return ()=>{saveOverlayPatch=undefined;};
      });
      // DSH 0.2 uses volatile Config fields keyed by the profile entry id.
      if (settingsContext.settings.configure) settingsContext.effect(()=>settingsContext.settings.configure({auto:false},ctx.fiber));
      return;
    }
    const scope = settingsContext.settings.register('windows-computer-use', SettingsConfig, {
      base: normalizeSettings(config), applies: 'live', validate: normalizeSettings
    });
    settingsSource = 'namespace';
    namespaceScope=scope;
    settingsContext.effect(() => () => { settingsSource = 'entry';namespaceScope=undefined;saveOverlayPatch=undefined; });
    saveOverlayPatch=patch=>scope.update(patch);
    desired = normalizeSettings(scope.get()); desiredJson = JSON.stringify(desired); desiredKey = toolSelectionKey(desired); writeConfigIfChanged(desired, desiredJson);
    syncAllAgents(); syncWincuCommand();
    settingsContext.effect(() => scope.watch(next => {
      try { return applySettings(next).catch(logError); }
      catch (error) { logError(error); }
    }));
    if (connection) {
      try { void applySettings(desired, desiredJson).catch(logError); }
      catch (error) { logError(error); }
    }
  });
  const initial = desired, initialSelection = desiredKey;
  const startupAt = performance.now();
  selectionPending++;
  const startup = prepareBridge({ ...config, ...initial }).then(async options => {
    if (stopped) return;
    await replaceBridge(options);
    runningSelection = initialSelection;
    runningDesktop = desktopRoute(initial);
    runningSignIn = signInRoute(initial);
    runningSignInSettings = initial;
    syncAllAgents();
  }).catch(error => {
    logError(error);
    selectionRetry = { at: Date.now() + 500, delay: 500 };
  }).finally(() => {
    firstBridgeStartupMs = Math.round(performance.now() - startupAt);
    selectionPending--;
  });
  updates = startup;
  await startup;
  if (runningSelection !== undefined && desiredKey !== runningSelection && !stopped) await applySettings(desired, desiredJson).catch(logError);
}
