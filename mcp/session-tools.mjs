import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DESKTOP_ONLY_TOOLS, pruneToolSchemaForComponents } from './catalog.mjs';
import { assertNoReparsePointsOnPrefix, pluginDataRoot } from './data-paths.mjs';
import { trustedRequest } from './diagnostics.mjs';
import { validateExplicitDataDir } from './harness-brand.mjs';
import { isWincuTool } from './policy.mjs';
import { buildServerInstructions, enabledToolsForSettings, normalizeSettings } from './settings.mjs';

export const SESSION_TOOLS_ROUTE = '/dsh-computer-use-win/api/session-tools';
export const LAST_CHAT_CHOICE_FILENAME = 'last-chat-choice.json';
export const WINCU_OPS_SUBCOMMANDS = Object.freeze(['doctor', 'pause', 'resume', 'workflows', 'wf']);
export const DESKTOP_ENGINES = Object.freeze(['wincu', 'official']);
export const OFFICIAL_CUA_PROMPT_SECTION = 'computer-use:dsh-cua';
const MAX_BODY_BYTES = 64 * 1024;
const MAX_LAST_CHOICE_BYTES = 128 * 1024;
const MAX_SESSION_BASELINES = 256;
const BUSY_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const isOfficialCuaTool = name => {
  const s = String(name ?? '');
  return s === 'cua_run_code'
    || s === 'cua'
    || s === 'cua_get_api_reference'
    || s === 'cua_reset'
    || /^mcp__[^_]+__cua_(?:run_code|get_api_reference|reset)$/.test(s);
};

export const normalizeDesktopEngine = value => {
  const s = String(value ?? '').trim().toLowerCase();
  if (s === 'official' || s === 'deepseek' || s === 'cua' || s === 'builtin') return 'official';
  if (s === 'wincu' || s === 'plugin' || s === 'enhanced') return 'wincu';
  return null;
};

export function normalizeLastChatChoice(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.computerUse !== 'boolean' || typeof raw.browser !== 'boolean' || typeof raw.controlEnabled !== 'boolean') {
    return null;
  }
  const desktopEngine = normalizeDesktopEngine(raw.desktopEngine) ?? 'wincu';
  const updatedAt = Number.isSafeInteger(raw.updatedAt) && raw.updatedAt > 0 ? raw.updatedAt : 0;
  return {
    schemaVersion: 1,
    computerUse: raw.computerUse,
    browser: raw.browser,
    desktopEngine,
    controlEnabled: raw.controlEnabled,
    updatedAt,
  };
}

function normalizeSessionBaselineEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.computerUse !== 'boolean' || typeof raw.browser !== 'boolean' || typeof raw.controlEnabled !== 'boolean') {
    return null;
  }
  const desktopEngine = normalizeDesktopEngine(raw.desktopEngine) ?? 'wincu';
  const pinnedAt = Number.isSafeInteger(raw.pinnedAt) && raw.pinnedAt > 0 ? raw.pinnedAt : 0;
  return {
    computerUse: raw.computerUse,
    browser: raw.browser,
    desktopEngine,
    controlEnabled: raw.controlEnabled,
    pinnedAt,
  };
}

function normalizeSessionBaselinesMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const entries = Object.entries(raw);
  const start = Math.max(0, entries.length - MAX_SESSION_BASELINES);
  for (let i = start; i < entries.length; i++) {
    const [key, val] = entries[i];
    if (typeof key !== 'string' || !key || key.length > 256 || RESERVED_KEYS.has(key)) continue;
    const norm = normalizeSessionBaselineEntry(val);
    if (norm) out[key] = norm;
  }
  return out;
}

function sleepBrief(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch { for (const end = Date.now() + ms; Date.now() < end;) {} }
}

function retryBusyFs(fn) {
  for (let delay = 15, waited = 0; ; delay = Math.min(delay * 2, 160)) {
    try { return fn(); }
    catch (error) {
      if (!BUSY_FS_CODES.has(error?.code) || waited >= 1000) throw error;
      sleepBrief(delay);
      waited += delay;
    }
  }
}

function resolveLastChoicePath({ dataRoot, env = process.env } = {}) {
  let root;
  if (dataRoot !== undefined) {
    try {
      const explicit = validateExplicitDataDir(dataRoot);
      if (!explicit) return null;
      assertNoReparsePointsOnPrefix(explicit);
      root = explicit;
    } catch { return null; }
  } else {
    try { root = pluginDataRoot(env); } catch { return null; }
  }
  if (typeof root !== 'string' || !root.trim()) return null;
  return { root, filePath: path.join(root, LAST_CHAT_CHOICE_FILENAME), explicitRoot: dataRoot !== undefined };
}

function isPlainDirectory(dir) {
  try {
    const st = lstatSync(dir, { throwIfNoEntry: false });
    return !!st && st.isDirectory() && !st.isSymbolicLink();
  } catch { return false; }
}

export function readChatChoiceState(options = {}) {
  const loc = resolveLastChoicePath(options);
  if (!loc || !isPlainDirectory(loc.root)) return { lastChoice: null, sessionBaselines: {} };
  try {
    const st = lstatSync(loc.filePath, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_LAST_CHOICE_BYTES) {
      return { lastChoice: null, sessionBaselines: {} };
    }
    const parsed = JSON.parse(readFileSync(loc.filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { lastChoice: null, sessionBaselines: {} };
    }
    const lastChoice = parsed.cleared === true ? null : normalizeLastChatChoice(parsed);
    const sessionBaselines = normalizeSessionBaselinesMap(parsed.sessionBaselines);
    return { lastChoice, sessionBaselines };
  } catch {
    return { lastChoice: null, sessionBaselines: {} };
  }
}

export function writeChatChoiceState({ lastChoice = null, sessionBaselines = {} } = {}, options = {}) {
  const normalizedChoice = lastChoice
    ? normalizeLastChatChoice({
        ...lastChoice,
        updatedAt: Number.isSafeInteger(options.at) && options.at > 0
          ? options.at
          : (Number.isSafeInteger(lastChoice.updatedAt) && lastChoice.updatedAt > 0 ? lastChoice.updatedAt : Date.now()),
      })
    : null;
  const normalizedBaselines = normalizeSessionBaselinesMap(sessionBaselines);
  const loc = resolveLastChoicePath(options);
  if (!loc) return null;
  const payload = normalizedChoice
    ? (Object.keys(normalizedBaselines).length > 0
        ? { ...normalizedChoice, schemaVersion: 2, sessionBaselines: normalizedBaselines }
        : normalizedChoice)
    : { schemaVersion: 2, cleared: true, sessionBaselines: normalizedBaselines };
  try {
    const rootSt = lstatSync(loc.root, { throwIfNoEntry: false });
    if (rootSt) {
      if (!rootSt.isDirectory() || rootSt.isSymbolicLink()) return null;
    } else {
      mkdirSync(loc.root, { recursive: true });
      if (loc.explicitRoot) assertNoReparsePointsOnPrefix(loc.root);
      if (!isPlainDirectory(loc.root)) return null;
    }
    const targetSt = lstatSync(loc.filePath, { throwIfNoEntry: false });
    if (targetSt && (!targetSt.isFile() || targetSt.isSymbolicLink())) return null;
    const tmp = `${loc.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const serialized = JSON.stringify(payload, null, 2) + '\n';
    try {
      retryBusyFs(() => writeFileSync(tmp, serialized, { encoding: 'utf8', flag: 'wx' }));
      retryBusyFs(() => renameSync(tmp, loc.filePath));
    } catch (error) {
      for (let i = 0; i < 4; i++) {
        try { unlinkSync(tmp); break; }
        catch (u) { if (!BUSY_FS_CODES.has(u?.code)) break; sleepBrief(15 * (i + 1)); }
      }
      throw error;
    }
    return { lastChoice: normalizedChoice, sessionBaselines: normalizedBaselines };
  } catch {
    return null;
  }
}

export function readLastChatChoice(options = {}) {
  return readChatChoiceState(options).lastChoice;
}

export function writeLastChatChoice(choice, options = {}) {
  const at = Number.isSafeInteger(options.at) && options.at > 0 ? options.at : Date.now();
  const normalized = normalizeLastChatChoice({ ...choice, updatedAt: at });
  if (!normalized) return null;
  const res = writeChatChoiceState({ lastChoice: normalized, sessionBaselines: {} }, { ...options, at });
  return res?.lastChoice ?? null;
}

export function clearLastChatChoice(options = {}) {
  const loc = resolveLastChoicePath(options);
  if (!loc || !isPlainDirectory(loc.root)) return false;
  try {
    const st = lstatSync(loc.filePath, { throwIfNoEntry: false });
    if (!st) return true;
    if (!st.isFile() || st.isSymbolicLink()) return false;
    retryBusyFs(() => unlinkSync(loc.filePath));
    return true;
  } catch {
    return false;
  }
}

function makeRawOverride(computerUse, browser, desktopEngine = null, controlEnabled) {
  const out = { computerUse, browser };
  if (desktopEngine === 'wincu' || desktopEngine === 'official') out.desktopEngine = desktopEngine;
  if (typeof controlEnabled === 'boolean') out.controlEnabled = controlEnabled;
  return out;
}

export function parseWincuOpsSubcommand(rawArgs) {
  const trimmed = String(rawArgs ?? '').trim();
  if (!trimmed) return null;
  const match = /^([a-zA-Z_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  const head = match[1].toLowerCase();
  const rest = (match[2] ?? '').trim();
  if (head === 'doctor' || head === 'pause' || head === 'resume') {
    return { subcommand: head, args: rest };
  }
  if (head === 'workflows' || head === 'wf') {
    return { subcommand: 'workflows', alias: head, args: rest };
  }
  if (head === 'save-workflow' || head === 'save-wf') {
    return { subcommand: 'save-workflow', alias: head, args: rest };
  }
  return null;
}

export const parseWincuOpsCommand = parseWincuOpsSubcommand;

export function formatWincuCommandBlock(payload) {
  const json = JSON.stringify(payload ?? {}).replaceAll('-->', '--\\u003e');
  return `<!--wcu-cmd:v1:${json}-->`;
}

export const shortWincuName = name => String(name ?? '').replace(/^(?:mcp__[^_]+__|web:)?windows_computer_use_/, '');

// Per-conversation choices apply only while the chat switch is turned on in
// settings. Turned off, every conversation follows the settings; the choices
// stay recorded and apply again once the switch is back on. Settings objects
// without the field (older callers and unit fixtures) keep the choices active.
export const sessionChoicesActive = (globalSettings = {}) => globalSettings?.showChatControls !== false;

// What a chat without its own choice gets (#116): on, unless settings say new
// chats start off. The adapter knows more per chat: a chat created before Off
// was chosen keeps control, and a subagent or a fork follows the chat it came
// from (dsh-plugin.mjs chatFallback). It passes that as `fallback`; without it
// this settings-only answer applies.
export const chatStartsOn = (globalSettings = {}) => globalSettings?.chatDefault !== 'off';

export function effectiveSessionView(override, globalSettings = {}, fallback, { officialCuaAvailable = false } = {}) {
  const globalComputerUse = Boolean(globalSettings?.computerUseEnabled ?? true);
  const globalBrowser = Boolean(globalSettings?.browserEnabled ?? true);
  const globalDesktopEngine = normalizeDesktopEngine(globalSettings?.desktopEngine) ?? 'wincu';
  const officialAvailable = Boolean(officialCuaAvailable);
  const active = sessionChoicesActive(globalSettings);
  const overrideComputerUse = typeof override?.computerUse === 'boolean' ? override.computerUse : null;
  const overrideBrowser = typeof override?.browser === 'boolean' ? override.browser : null;
  const overrideDesktopEngine = normalizeDesktopEngine(override?.desktopEngine);
  const overrideControlEnabled = typeof override?.controlEnabled === 'boolean' ? override.controlEnabled : null;
  const startsOn = chatStartsOn(globalSettings);
  const defaultComputerUse = typeof fallback?.computerUse === 'boolean' ? fallback.computerUse : startsOn;
  const defaultBrowser = typeof fallback?.browser === 'boolean' ? fallback.browser : startsOn;
  const defaultDesktopEngine = normalizeDesktopEngine(fallback?.desktopEngine) ?? globalDesktopEngine;
  const desktopEngine = active ? (overrideDesktopEngine ?? defaultDesktopEngine) : globalDesktopEngine;
  // Keep the last CUWin combination independent of both the master and the selected engine.
  const savedWincuDesktop = overrideComputerUse ?? defaultComputerUse;
  const savedWincuBrowser = overrideBrowser ?? defaultBrowser;
  const inherited = overrideComputerUse === null && overrideBrowser === null && !overrideDesktopEngine
    ? fallback?.controlEnabled : undefined;
  const master = override?.controlEnabled ?? inherited;
  const enabled = !active || (typeof master === 'boolean' ? master
    : (desktopEngine === 'official' ? savedWincuDesktop : savedWincuDesktop || savedWincuBrowser));
  const wantsDesktop = enabled && (!active || desktopEngine === 'official' || savedWincuDesktop);
  let effectiveDesktopEngine = 'none';
  if (wantsDesktop) {
    if (desktopEngine === 'official') {
      // Losing the selected provider is not consent to give another provider control.
      effectiveDesktopEngine = officialAvailable ? 'official' : 'none';
    } else if (globalComputerUse) {
      effectiveDesktopEngine = 'wincu';
    } else if (!active && officialAvailable) {
      // When the chat switch is hidden and the user disabled CUWin desktop globally,
      // never interfere with DSH's own built-in CUA.
      effectiveDesktopEngine = 'official';
    }
  }
  const wincuDesktop = effectiveDesktopEngine === 'wincu';
  const officialDesktop = effectiveDesktopEngine === 'official';
  return {
    computerUse: wincuDesktop || officialDesktop,
    // Keep the saved browser flag for the return trip, never grant both engines.
    enabled, savedWincuDesktop, savedWincuBrowser,
    browser: enabled && desktopEngine === 'wincu' && !officialDesktop && globalBrowser && (!active || savedWincuBrowser),
    globalComputerUse,
    globalBrowser,
    // The recorded choices themselves, so a client that shows the switch can
    // apply them before the plugin has read the newest settings.
    overrideComputerUse,
    overrideBrowser,
    overrideControlEnabled,
    // What this chat gets where it has no choice of its own.
    defaultComputerUse,
    defaultBrowser,
    desktopEngine,
    effectiveDesktopEngine,
    globalDesktopEngine,
    overrideDesktopEngine,
    defaultDesktopEngine,
    wincuDesktop,
    officialDesktop,
    officialCuaAvailable: officialAvailable,
    paused: !active,
  };
}

function parseBoolToken(token) {
  const lower = String(token ?? '').trim().toLowerCase();
  if (['on', 'true', '1', 'enable', 'enabled'].includes(lower)) return true;
  if (['off', 'false', '0', 'disable', 'disabled'].includes(lower)) return false;
  return undefined;
}

export function parseWincuCommandArgs(rawArgs, currentState = {}, globalSettings) {
  const trimmed = String(rawArgs ?? '').trim();
  if (!trimmed) return null;
  if (parseWincuOpsSubcommand(trimmed)) return null;
  const baseCU = currentState?.computerUse === null || typeof currentState?.computerUse === 'boolean' ? currentState.computerUse : null;
  const baseBR = currentState?.browser === null || typeof currentState?.browser === 'boolean' ? currentState.browser : null;
  const baseEngine = normalizeDesktopEngine(currentState?.desktopEngine);
  const master = currentState?.controlEnabled;
  const inheritsDefaultMaster = baseCU === null && baseBR === null && baseEngine === null;
  const effectiveMaster = typeof master === 'boolean' ? master : (inheritsDefaultMaster ? currentState?.defaultControlEnabled : undefined);
  const hasGlobal = Boolean(globalSettings && typeof globalSettings === 'object');
  const globalCU = hasGlobal ? Boolean(globalSettings.computerUseEnabled ?? true) : true;
  const globalBR = hasGlobal ? Boolean(globalSettings.browserEnabled ?? true) : true;
  const officialAvail = Boolean(currentState?.officialCuaAvailable);
  // "toggle" starts from what the chat has now, its default included (#116).
  const startsOn = hasGlobal ? chatStartsOn(globalSettings) : true;
  const official = (baseEngine ?? normalizeDesktopEngine(currentState?.defaultDesktopEngine) ?? normalizeDesktopEngine(globalSettings?.desktopEngine)) === 'official';
  const currentCU = official && typeof effectiveMaster === 'boolean' ? effectiveMaster : effectiveMaster !== false && (globalCU || officialAvail) && (baseCU ?? (typeof currentState?.defaultComputerUse === 'boolean' ? currentState.defaultComputerUse : startsOn));
  const currentBR = effectiveMaster !== false && !official && globalBR && (baseBR ?? (typeof currentState?.defaultBrowser === 'boolean' ? currentState.defaultBrowser : startsOn));

  if (trimmed.startsWith('{')) {
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { return null; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const hasCU = Object.hasOwn(parsed, 'computerUse') && typeof parsed.computerUse === 'boolean';
    const hasBR = Object.hasOwn(parsed, 'browser') && typeof parsed.browser === 'boolean';
    const hasEngine = Object.hasOwn(parsed, 'desktopEngine') && normalizeDesktopEngine(parsed.desktopEngine) !== null;
    const resetCU = Object.hasOwn(parsed, 'computerUse') && parsed.computerUse === null;
    const resetBR = Object.hasOwn(parsed, 'browser') && parsed.browser === null;
    const resetEngine = Object.hasOwn(parsed, 'desktopEngine') && parsed.desktopEngine === null;
    const hasMaster = Object.hasOwn(parsed, 'controlEnabled');
    if (hasMaster && typeof parsed.controlEnabled !== 'boolean') return null;
    if (!hasMaster && !hasCU && !hasBR && !hasEngine && !resetCU && !resetBR && !resetEngine) return null;
    return makeRawOverride(
      hasCU ? parsed.computerUse : (resetCU ? null : baseCU),
      hasBR ? parsed.browser : (resetBR ? null : baseBR),
      hasEngine ? normalizeDesktopEngine(parsed.desktopEngine) : (resetEngine ? null : baseEngine),
      hasMaster ? parsed.controlEnabled : master,
    );
  }

  // Legacy commands have no master field. Preserve their wire shape on old logs.
  const hasMaster = typeof master === 'boolean';
  const switchLane = (web, flag) => {
    if (!hasMaster) return makeRawOverride(web ? baseCU : flag, web ? flag : baseBR, baseEngine);
    if (official) return makeRawOverride(baseCU, web ? flag : baseBR, baseEngine, web ? master : flag);
    if (!flag && (!master || !(web ? currentCU : currentBR))) return makeRawOverride(baseCU, baseBR, baseEngine, false);
    return makeRawOverride(web ? baseCU : flag, web ? flag : baseBR, baseEngine, true);
  };
  const lower = trimmed.toLowerCase();
  if (['off', 'disable', 'disabled', 'false', '0'].includes(lower)) {
    return hasMaster ? makeRawOverride(baseCU, baseBR, baseEngine, false) : makeRawOverride(false, false, baseEngine);
  }
  if (['on', 'enable', 'enabled', 'true', '1'].includes(lower)) {
    return hasMaster ? makeRawOverride(baseCU, baseBR, baseEngine, true) : makeRawOverride(true, true, baseEngine);
  }
  if (lower === 'toggle') {
    if (hasMaster) return makeRawOverride(baseCU, baseBR, baseEngine, !master);
    if (inheritsDefaultMaster && currentState?.defaultControlEnabled === false && (currentState?.defaultComputerUse || currentState?.defaultBrowser || official)) {
      return makeRawOverride(baseCU, baseBR, baseEngine, true);
    }
    const next = !(currentCU || currentBR);
    return makeRawOverride(next, next, baseEngine);
  }
  if (lower === 'official' || lower === 'wincu') {
    return hasMaster ? makeRawOverride(baseCU, baseBR, lower, true) : makeRawOverride(true, baseBR, lower);
  }

  const engineMatch = /^(?:engine|desktop-engine|desktopengine)\s+(wincu|official|deepseek|cua|builtin|plugin|enhanced)$/i.exec(trimmed);
  if (engineMatch) {
    const engine = normalizeDesktopEngine(engineMatch[1]);
    return engine ? makeRawOverride(baseCU, baseBR, engine, master) : null;
  }

  const desktopEngineMatch = /^(?:desktop|computer-use|computeruse|cu)\s+(wincu|official|deepseek|cua|builtin|plugin|enhanced)$/i.exec(trimmed);
  if (desktopEngineMatch) {
    const engine = normalizeDesktopEngine(desktopEngineMatch[1]);
    return engine ? makeRawOverride(hasMaster && engine === 'official' ? baseCU : true, baseBR, engine, hasMaster ? true : undefined) : null;
  }

  const singleMatch = /^(desktop|computer-use|computeruse|cu|browser)\s+(on|off|enable|enabled|disable|disabled|true|false|1|0|toggle)$/i.exec(trimmed);
  if (singleMatch) {
    const target = singleMatch[1].toLowerCase();
    const action = singleMatch[2].toLowerCase();
    const web = target === 'browser';
    const flag = action === 'toggle' ? !(web ? currentBR : currentCU) : parseBoolToken(action);
    return flag === undefined ? null : switchLane(web, flag);
  }

  const pairs = trimmed.split(/\s+/);
  let nextCU = baseCU;
  let nextBR = baseBR;
  let nextEngine = baseEngine;
  let matchedAny = false;
  for (const pair of pairs) {
    const kv = /^([a-zA-Z_-]+)=([a-zA-Z0-9_-]+)$/.exec(pair);
    if (!kv) return null;
    const key = kv[1].toLowerCase();
    if (['engine', 'desktopengine', 'desktop-engine'].includes(key)) {
      const engine = normalizeDesktopEngine(kv[2]);
      if (!engine) return null;
      nextEngine = engine;
      matchedAny = true;
      continue;
    }
    const flag = parseBoolToken(kv[2]);
    if (flag === undefined) return null;
    if (['computeruse', 'computer-use', 'desktop', 'cu'].includes(key)) {
      nextCU = flag;
      matchedAny = true;
    } else if (key === 'browser') {
      nextBR = flag;
      matchedAny = true;
    } else {
      return null;
    }
  }
  return matchedAny ? makeRawOverride(nextCU, nextBR, nextEngine, master) : null;
}

// Commands from before Default off was selected used the original on default.
// A hand-edited default with no date likewise cannot date those old commands.
// New relative commands made under Default off record their resolved choice.
function replayCommand(event, state, settings, fallback) {
  const predatesDefault = settings?.chatDefault === 'off' && Number.isFinite(event.time)
    && (!settings.chatDefaultSince || event.time < settings.chatDefaultSince);
  const defaults = predatesDefault ? { computerUse: true, browser: true, controlEnabled: true } : fallback;
  return parseWincuCommandArgs(event.data.args, defaults ? {
    ...state,
    defaultComputerUse: defaults.computerUse,
    defaultBrowser: defaults.browser,
    ...(normalizeDesktopEngine(defaults.desktopEngine) ? { defaultDesktopEngine: normalizeDesktopEngine(defaults.desktopEngine) } : {}),
    ...(typeof defaults.controlEnabled === 'boolean' ? { defaultControlEnabled: defaults.controlEnabled } : {}),
  } : state, settings);
}

export function foldWincuSessionEvents(events, globalSettings = {}, { excludeCommandId, excludeOpenSlashCommands, fallback } = {}) {
  const doneKinds = new Map();
  for (const event of events ?? []) {
    if (event?.type === 'command/done' && event?.data?.commandId) {
      doneKinds.set(event.data.commandId, event.data.kind ?? 'success');
    }
  }
  let state = { computerUse: null, browser: null };
  for (const event of events ?? []) {
    if (event?.type !== 'command/run' || event?.data?.name !== 'wincu') continue;
    if (parseWincuOpsSubcommand(event?.data?.args)) continue;
    const cid = event?.data?.commandId;
    if (excludeCommandId && cid === excludeCommandId) continue;
    if (cid && doneKinds.has(cid) && doneKinds.get(cid) !== 'success') continue;
    if (excludeOpenSlashCommands && cid && !String(cid).startsWith('wcu-http-') && !doneKinds.has(cid)) continue;
    const next = replayCommand(event, state, globalSettings, fallback);
    if (!next) continue;
    state = makeRawOverride(
      next.computerUse === undefined ? state.computerUse : next.computerUse,
      next.browser === undefined ? state.browser : next.browser,
      next.desktopEngine === undefined ? (state.desktopEngine ?? null) : next.desktopEngine,
      next.controlEnabled,
    );
  }
  return state;
}

export function createSessionToolsProjectionUnit(getGlobalSettings = () => ({}), { isOfficialCuaAvailable = () => false, getPriorCuwinUsage = () => false } = {}) {
  const MAX_TRACKED_COMMANDS = 64;
  const chainByState = new WeakMap();
  const createChain = () => ({
    deferredRuns: new Map(),
    appliedRuns: new Map(),
  });
  const getChain = (state) => {
    let chain = chainByState.get(state);
    if (!chain) {
      chain = createChain();
      chainByState.set(state, chain);
    }
    return chain;
  };
  const trackWithCap = (map, key, value) => {
    map.delete(key);
    map.set(key, value);
    while (map.size > MAX_TRACKED_COMMANDS) {
      map.delete(map.keys().next().value);
    }
  };
  const applyParsed = (baseState, event, global) => {
    const next = replayCommand(event, baseState, global);
    if (!next) return baseState;
    const nextCU = next.computerUse === undefined ? baseState.computerUse : next.computerUse;
    const nextBR = next.browser === undefined ? baseState.browser : next.browser;
    const nextEngine = next.desktopEngine === undefined ? (baseState.desktopEngine ?? null) : next.desktopEngine;
    if (next.controlEnabled === baseState.controlEnabled && nextCU === baseState.computerUse && nextBR === baseState.browser && nextEngine === (baseState.desktopEngine ?? null)) return baseState;
    return makeRawOverride(nextCU, nextBR, nextEngine, next.controlEnabled);
  };
  const finalizeState = (state, candidate, chain) => {
    if (candidate.controlEnabled === state.controlEnabled && candidate.computerUse === state.computerUse
      && candidate.browser === state.browser
      && (candidate.desktopEngine ?? null) === (state.desktopEngine ?? null)) {
      return state;
    }
    const nextState = makeRawOverride(candidate.computerUse, candidate.browser, candidate.desktopEngine ?? null, candidate.controlEnabled);
    chainByState.set(nextState, chain);
    return nextState;
  };
  const viewSchema = {
    parse(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError('wincu session projection view must be an object');
      }
      for (const field of ['computerUse', 'browser', 'globalComputerUse', 'globalBrowser']) {
        if (typeof value[field] !== 'boolean') {
          throw new TypeError(`wincu session projection "${field}" must be a boolean`);
        }
      }
      for (const field of ['overrideComputerUse', 'overrideBrowser', 'overrideControlEnabled']) {
        if (value[field] !== undefined && value[field] !== null && typeof value[field] !== 'boolean') {
          throw new TypeError(`wincu session projection "${field}" must be a boolean or null`);
        }
      }
      for (const key of ['enabled', 'savedWincuDesktop', 'savedWincuBrowser', 'priorCuwinUsage']) {
        if (value[key] !== undefined && typeof value[key] !== 'boolean') throw new TypeError('Expected boolean for ' + key);
      }
      const desktopEngine = normalizeDesktopEngine(value.desktopEngine) ?? 'wincu';
      const effectiveDesktopEngine = value.effectiveDesktopEngine === 'official' || value.effectiveDesktopEngine === 'wincu' || value.effectiveDesktopEngine === 'none'
        ? value.effectiveDesktopEngine
        : (value.computerUse ? desktopEngine : 'none');
      const overrideDesktopEngine = value.overrideDesktopEngine === undefined || value.overrideDesktopEngine === null
        ? null
        : normalizeDesktopEngine(value.overrideDesktopEngine);
      const officialCuaAvailable = typeof value.officialCuaAvailable === 'boolean' ? value.officialCuaAvailable : false;
      const wincuDesktop = typeof value.wincuDesktop === 'boolean' ? value.wincuDesktop : (effectiveDesktopEngine === 'wincu');
      const officialDesktop = typeof value.officialDesktop === 'boolean' ? value.officialDesktop : (effectiveDesktopEngine === 'official');
      return {
        computerUse: value.computerUse,
        browser: value.browser,
        globalComputerUse: value.globalComputerUse,
        globalBrowser: value.globalBrowser,
        overrideComputerUse: value.overrideComputerUse ?? null,
        overrideBrowser: value.overrideBrowser ?? null,
        overrideControlEnabled: value.overrideControlEnabled ?? null,
        enabled: value.enabled ?? (value.computerUse || value.browser),
        savedWincuDesktop: value.savedWincuDesktop ?? value.overrideComputerUse ?? wincuDesktop,
        savedWincuBrowser: value.savedWincuBrowser ?? value.overrideBrowser ?? value.browser,
        priorCuwinUsage: value.priorCuwinUsage === true,
        desktopEngine,
        effectiveDesktopEngine,
        overrideDesktopEngine,
        officialCuaAvailable,
        wincuDesktop,
        officialDesktop,
      };
    },
  };
  const view = (state) => {
    const stateView = effectiveSessionView(state, getGlobalSettings() ?? {}, undefined, { officialCuaAvailable: Boolean(isOfficialCuaAvailable?.()) });
    return viewSchema.parse({ ...stateView, priorCuwinUsage: getPriorCuwinUsage() === true });
  };
  return {
    key: 'wincu',
    stateVersion: 1,
    // DSH 0.1 reads schema/view. DSH 0.2 persists raw overrides and publishes wire views.
    schema: viewSchema,
    view,
    wire: { viewSchema, view },
    stateSchema: {
      parse(value) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          throw new TypeError('Expected wincu session overrides');
        }
        for (const field of ['computerUse', 'browser']) {
          if (value[field] !== null && typeof value[field] !== 'boolean') {
            throw new TypeError(`Expected boolean or null for wincu session override "${field}"`);
          }
        }
        let desktopEngine = null;
        if (value.desktopEngine !== undefined && value.desktopEngine !== null) {
          desktopEngine = normalizeDesktopEngine(value.desktopEngine);
          if (!desktopEngine) {
            throw new TypeError('Expected "wincu", "official", or null for wincu session override "desktopEngine"');
          }
        }
        if (value.controlEnabled !== undefined && typeof value.controlEnabled !== 'boolean') throw new TypeError('Invalid controlEnabled');
        return makeRawOverride(value.computerUse, value.browser, desktopEngine, value.controlEnabled);
      },
    },
    init: () => {
      const initial = { computerUse: null, browser: null };
      chainByState.set(initial, createChain());
      return initial;
    },
    apply: (state, event) => {
      const global = getGlobalSettings?.() ?? {};

      if (event?.type === 'command/done') {
        const cid = typeof event?.data?.commandId === 'string' ? event.data.commandId : '';
        if (!cid) return state;
        const chain = chainByState.get(state);
        if (!chain) return state;
        const isSuccess = (event?.data?.kind ?? 'success') === 'success';

        if (!isSuccess) {
          for (const entry of chain.deferredRuns.values()) {
            for (const later of entry.laterEvents) {
              if (later.commandId === cid) later.failed = true;
            }
          }
          for (const entry of chain.appliedRuns.values()) {
            for (const later of entry.laterEvents) {
              if (later.commandId === cid) later.failed = true;
            }
          }
        }

        if (chain.deferredRuns.has(cid)) {
          const entry = chain.deferredRuns.get(cid);
          chain.deferredRuns.delete(cid);
          if (!isSuccess) return state;
          let candidate;
          if (entry.laterEvents.length === 0) {
            candidate = applyParsed(state, entry.event, global);
          } else {
            candidate = applyParsed(entry.stateAtRun, entry.event, global);
            for (const later of entry.laterEvents) {
              if (later.failed) continue;
              candidate = applyParsed(candidate, later.event, global);
            }
          }
          return finalizeState(state, candidate, chain);
        }

        if (chain.appliedRuns.has(cid)) {
          const entry = chain.appliedRuns.get(cid);
          chain.appliedRuns.delete(cid);
          if (isSuccess) return state;
          let candidate = entry.prevState;
          for (const later of entry.laterEvents) {
            if (later.failed) continue;
            candidate = applyParsed(candidate, later.event, global);
          }
          return finalizeState(state, candidate, chain);
        }

        return state;
      }

      if (event?.type !== 'command/run' || event?.data?.name !== 'wincu') return state;
      if (parseWincuOpsSubcommand(event?.data?.args)) return state;

      const cid = typeof event?.data?.commandId === 'string' ? event.data.commandId : '';
      // Bare command/run without commandId (legacy logs and contract fixtures) has no
      // paired command/done, so record the choice even while showChatControls is off.
      if (!cid) {
        const chain = getChain(state);
        const candidate = applyParsed(state, event, global);
        return finalizeState(state, candidate, chain);
      }

      const parsed = replayCommand(event, state, global);
      if (!parsed) return state;

      const chain = getChain(state);
      const isHttp = cid.startsWith('wcu-http-');
      // When showChatControls is off, defer slash command/run (with commandId) until
      // command/done distinguishes historical succeeded commands (kind === 'success')
      // from newly refused commands (kind !== 'success'). HTTP wcu-http-* choices
      // remain eagerly applied for paused-choice persistence.
      if (!sessionChoicesActive(global) && !isHttp) {
        trackWithCap(chain.deferredRuns, cid, {
          event,
          stateAtRun: state,
          laterEvents: [],
        });
        return state;
      }

      const prevState = state;
      const nextCU = parsed.computerUse === undefined ? state.computerUse : parsed.computerUse;
      const nextBR = parsed.browser === undefined ? state.browser : parsed.browser;
      const nextEngine = parsed.desktopEngine === undefined ? (state.desktopEngine ?? null) : parsed.desktopEngine;
      const nextMaster = parsed.controlEnabled;
      const candidate = (nextMaster === state.controlEnabled && nextCU === state.computerUse && nextBR === state.browser && nextEngine === (state.desktopEngine ?? null))
        ? state
        : makeRawOverride(nextCU, nextBR, nextEngine, nextMaster);
      for (const entry of chain.deferredRuns.values()) {
        entry.laterEvents.push({ commandId: cid, event, failed: false });
      }
      for (const entry of chain.appliedRuns.values()) {
        entry.laterEvents.push({ commandId: cid, event, failed: false });
      }
      trackWithCap(chain.appliedRuns, cid, {
        prevState,
        laterEvents: [],
      });
      return finalizeState(state, candidate, chain);
    },
  };
}

// Also sanitize partial and older views where browser reflected the saved preference.
function sessionLanes(state, defaults) {
  const officialDesktop = state?.officialDesktop ?? Boolean(state?.officialCuaAvailable && state?.computerUse && state?.desktopEngine === 'official');
  const usePlugin = !officialDesktop && state?.desktopEngine !== 'official';
  return {
    officialDesktop,
    wincuDesktop: usePlugin && Boolean(state?.wincuDesktop ?? state?.computerUse ?? defaults?.computerUseEnabled),
    browser: usePlugin && Boolean(state?.browser ?? defaults?.browserEnabled),
  };
}

// Native tools and the rendered PTC SDK both use the batch description.
function batchTargetText(text, desktop, browser) {
  if (desktop === browser || typeof text !== 'string') return text;
  return text.replace(/(steps\/testCase\/(?:experience\/)?recipe on )browserTab\/nativeWindowHandle/g,
    desktop ? '$1nativeWindowHandle' : '$1browserTab');
}

export function sessionToolDefinitions(tools, state = {}) {
  const { wincuDesktop, browser, officialDesktop } = sessionLanes(state);
  const hasOfficialTools = Array.isArray(tools) && tools.some(t => isOfficialCuaTool(t?.name));
  if (wincuDesktop && browser && !hasOfficialTools) return tools;
  const result = [];
  for (const tool of tools) {
    if (isOfficialCuaTool(tool?.name)) {
      if (officialDesktop) result.push(tool);
      continue;
    }
    if (!isWincuTool(tool?.name)) { result.push(tool); continue; }
    if (wincuDesktop && browser) { result.push(tool); continue; }
    const short = shortWincuName(tool.name);
    if (!wincuDesktop && (!browser || DESKTOP_ONLY_TOOLS.has(short))) continue;
    const nextDesc = short === 'batch'
      ? batchTargetText(tool.description, wincuDesktop, browser)
      : tool.description;
    result.push(short === 'tools' ? tool : {
      ...tool,
      ...(nextDesc !== tool.description ? { description: nextDesc } : {}),
      parameters: pruneToolSchemaForComponents(tool.parameters, short, {
        computerUseEnabled: wincuDesktop, browserEnabled: browser,
      }),
    });
  }
  return result;
}

export function filterAssemblyForSession(assembly, { sessionState, globalSettings = {}, sdkSectionText } = {}) {
  if (!assembly || typeof assembly !== 'object') return assembly;
  const normalizedGlobal = normalizeSettings(globalSettings);
  const { wincuDesktop, browser, officialDesktop } = sessionLanes(sessionState, normalizedGlobal);
  const tools = Array.isArray(assembly.tools) ? assembly.tools : [];
  const sections = Array.isArray(assembly.sections) ? assembly.sections : [];
  const hasOfficialTools = tools.some(t => isOfficialCuaTool(t?.name));
  const hasOfficialPromptSection = sections.some(sec => sec?.name === OFFICIAL_CUA_PROMPT_SECTION);
  const officialCuaAvailable = Boolean(sessionState?.officialCuaAvailable || hasOfficialTools || hasOfficialPromptSection);
  const stripOfficial = !officialDesktop && (hasOfficialTools || hasOfficialPromptSection);
  // DSH 0.3 renders the SDK before the assemble hook, without tools.sdkSection().
  if (wincuDesktop !== browser) {
    const sdk = sdkSectionText ?? sections.find(sec => sec?.name === 'tools:sdk')?.text;
    const trimmed = batchTargetText(sdk, wincuDesktop, browser);
    if (trimmed !== sdk) sdkSectionText = trimmed;
  }
  const needsCoexistenceGuidance = officialCuaAvailable && (wincuDesktop || browser);
  if ((wincuDesktop || browser) && wincuDesktop === normalizedGlobal.computerUseEnabled
    && browser === normalizedGlobal.browserEnabled
    && sdkSectionText === undefined
    && !stripOfficial
    && !needsCoexistenceGuidance) {
    return assembly;
  }

  const nextTools = sessionToolDefinitions(tools, { wincuDesktop, browser, officialDesktop, officialCuaAvailable });

  const hasMcpWincu = sections.some(sec => sec?.name === 'mcp:wincu');
  const hasSdkSection = typeof sdkSectionText === 'string' && sections.some(sec => sec?.name === 'tools:sdk');
  let nextSections;
  if (!wincuDesktop && !browser && !hasSdkSection && !stripOfficial) {
    nextSections = sections.filter(sec => sec?.name !== 'mcp:wincu');
  } else if (hasMcpWincu || hasSdkSection || stripOfficial) {
    let globalInstructions = '';
    let sessionInstructions = '';
    if (hasMcpWincu && (wincuDesktop || browser)) {
      const globalAllowed = enabledToolsForSettings(normalizedGlobal);
      const sessionSettings = { ...normalizedGlobal, computerUseEnabled: wincuDesktop, browserEnabled: browser };
      const sessionAllowed = enabledToolsForSettings(sessionSettings);
      globalInstructions = buildServerInstructions(normalizedGlobal, globalAllowed);
      sessionInstructions = buildServerInstructions(sessionSettings, sessionAllowed, {
        officialCuaAvailable,
        officialDesktop,
      });
    }
    nextSections = [];
    for (const sec of sections) {
      if (stripOfficial && sec?.name === OFFICIAL_CUA_PROMPT_SECTION) continue;
      if (sec?.name === 'tools:sdk' && typeof sdkSectionText === 'string') {
        nextSections.push({ ...sec, text: sdkSectionText });
        continue;
      }
      if (sec?.name !== 'mcp:wincu') {
        nextSections.push(sec);
        continue;
      }
      if (!wincuDesktop && !browser) continue;
      const text = typeof sec.text === 'string' ? sec.text : '';
      if (globalInstructions && text.includes(globalInstructions)) {
        if (sessionInstructions) {
          nextSections.push({ ...sec, text: text.replace(globalInstructions, sessionInstructions) });
        }
      } else if (!text && sessionInstructions) {
        nextSections.push({ ...sec, text: sessionInstructions });
      } else {
        nextSections.push(sec);
      }
    }
  } else {
    nextSections = sections;
  }

  return { ...assembly, tools: nextTools, sections: nextSections };
}

// The command row text, in DSH's language. The settings page's command view
// reads either language back (and the English rows of earlier builds), so a
// row follows a later change of language.
const STATUS_TEXT = {
  en: {
    line: parts => `Session capabilities — ${parts.join(', ')}.`,
    desktop: 'Desktop Computer Use', browser: 'Browser Use', on: 'ON', off: 'OFF', offGlobal: 'OFF (disabled globally)',
    engineWincu: 'CUWin Plugin', engineOfficial: 'DSH Official',
    paused: ' Per-chat switches are off in settings, so this chat follows the settings.',
    disabledToggle: 'Per-chat switches are disabled in settings; enable "Chat control button" to change capabilities per conversation. Operational commands (/wincu doctor|pause|resume|workflows) remain available.',
    usage: 'Usage: /wincu [on|off|toggle|desktop on|off|wincu|official|browser on|off|engine wincu|official]',
  },
  zh: {
    line: parts => `本对话：${parts.join(' · ')}`,
    desktop: '桌面操控', browser: '浏览器操控', on: '开', off: '关', offGlobal: '关（设置中已关闭）',
    engineWincu: 'CUWin 插件', engineOfficial: 'DSH 官方',
    paused: '。设置里没打开“对话开关”，本对话按设置执行',
    disabledToggle: '设置中未开启“对话操控按钮”，无法在对话内单独开关能力；可继续使用 /wincu doctor|pause|resume|workflows。',
    usage: '用法：/wincu doctor|pause|resume|workflows，或 /wincu on|off|toggle、/wincu desktop on|off|wincu|official、/wincu browser on|off',
  },
};
const statusText = locale => STATUS_TEXT[/^zh/i.test(String(locale ?? '')) ? 'zh' : 'en'];
const statusPart = (text, label, on, globallyOn, engineTag = '') => text === STATUS_TEXT.en
  ? `${label}: ${on ? (engineTag ? `${text.on} (${engineTag})` : text.on) : (globallyOn ? text.off : text.offGlobal)}`
  : `${label} ${on ? (engineTag ? `${text.on}（${engineTag}）` : text.on) : (globallyOn ? text.off : text.offGlobal)}`;

export function formatSessionToolsStatus(view = {}, globalSettings = {}, locale) {
  const text = statusText(locale);
  const computerUse = Boolean(view?.computerUse);
  const browser = Boolean(view?.browser);
  const officialAvail = Boolean(view?.officialCuaAvailable);
  const globalCU = Boolean(globalSettings.computerUseEnabled ?? true) || officialAvail;
  const globalBR = Boolean(globalSettings.browserEnabled ?? true);
  const effEngine = view?.effectiveDesktopEngine ?? (view?.officialDesktop ? 'official' : (computerUse ? (normalizeDesktopEngine(view?.desktopEngine) ?? 'wincu') : 'none'));
  const engineTag = !computerUse ? ''
    : effEngine === 'official' ? text.engineOfficial
      : (officialAvail ? text.engineWincu : '');
  const parts = [statusPart(text, text.desktop, computerUse, globalCU, engineTag), statusPart(text, text.browser, browser, globalBR)];
  return text.line(parts) + (sessionChoicesActive(globalSettings) ? '' : text.paused);
}

export const wincuUsageText = locale => statusText(locale).usage;
export const chatControlsDisabledText = locale => statusText(locale).disabledToggle;

async function drainRequest(request) {
  if (!request || typeof request.on !== 'function' || request.complete || request.readableEnded) return;
  await new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      request.off?.('end', finish);
      request.off?.('close', finish);
      request.off?.('error', finish);
      resolve();
    };
    request.on('end', finish);
    request.on('close', finish);
    request.on('error', finish);
    request.resume?.();
  });
}

async function readJsonBody(request, maxBytes = MAX_BODY_BYTES) {
  if (!request || typeof request[Symbol.asyncIterator] !== 'function') {
    if (request && Object.hasOwn(request, 'body')) {
      return { ok: true, body: request.body };
    }
    return { ok: false, status: 400, error: 'INVALID_JSON' };
  }
  const chunks = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of request) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      tooLarge = true;
      continue;
    }
    chunks.push(buf);
  }
  if (tooLarge) return { ok: false, status: 413, error: 'PAYLOAD_TOO_LARGE' };
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return { ok: false, status: 400, error: 'INVALID_JSON' };
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return { ok: false, status: 400, error: 'INVALID_JSON' }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: 'INVALID_BODY' };
  }
  return { ok: true, body: parsed };
}

export function createSessionToolsHandler({
  getSessionTools,
  setSessionTools,
  getDefaultFallback,
  getGlobalDefaults = () => ({ computerUseEnabled: true, browserEnabled: true, desktopEngine: 'wincu' }),
  isOfficialCuaAvailable = () => false,
  getPriorCuwinUsage = () => false,
} = {}) {
  return async (request, response) => {
    const send = (status, body, extraHeaders = {}) => {
      response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...extraHeaders,
      });
      response.end(JSON.stringify(body));
    };

    const method = String(request?.method ?? '').toUpperCase();
    if (method !== 'GET' && method !== 'POST') {
      await drainRequest(request);
      return send(405, { ok: false, error: 'METHOD_NOT_ALLOWED' }, { allow: 'GET, POST' });
    }
    if (!trustedRequest(request)) {
      await drainRequest(request);
      return send(403, { ok: false, error: 'FORBIDDEN' });
    }

    const defaults = getGlobalDefaults() ?? {};
    const globalComputerUse = Boolean(defaults.computerUseEnabled ?? true);
    const globalBrowser = Boolean(defaults.browserEnabled ?? true);
    const globalDesktopEngine = normalizeDesktopEngine(defaults.desktopEngine) ?? 'wincu';
    const officialCuaAvailable = Boolean(isOfficialCuaAvailable?.());

    if (method === 'GET') {
      await drainRequest(request);
      const url = new URL(request.url || SESSION_TOOLS_ROUTE, 'http://127.0.0.1');
      const sessionId = url.searchParams.get('sessionId');
      if (sessionId !== null && !sessionId.trim()) {
        return send(400, { ok: false, error: 'INVALID_SESSION_ID' });
      }
      const defaultFallback = !sessionId && typeof getDefaultFallback === 'function' ? getDefaultFallback() : undefined;
      const state = sessionId && typeof getSessionTools === 'function'
        ? await getSessionTools(sessionId)
        : {
            ...effectiveSessionView(undefined, defaults, defaultFallback, { officialCuaAvailable }),
            ...(defaultFallback ? { defaultControlEnabled: typeof defaultFallback.controlEnabled === 'boolean' ? defaultFallback.controlEnabled : chatStartsOn(defaults), overrideControlEnabled: null } : {}),
          };
      return send(200, {
        ok: true,
        sessionId: sessionId || null,
        computerUse: Boolean(state?.computerUse),
        browser: Boolean(state?.browser),
        globalComputerUse,
        globalBrowser,
        globalDesktopEngine,
        officialCuaAvailable: typeof state?.officialCuaAvailable === 'boolean' ? state.officialCuaAvailable : officialCuaAvailable,
        priorCuwinUsage: getPriorCuwinUsage() === true,
        ...overrideFields(state),
      });
    }

    const parsed = await readJsonBody(request, MAX_BODY_BYTES);
    if (!parsed.ok) {
      return send(parsed.status, { ok: false, error: parsed.error });
    }
    const body = parsed.body;
    if (typeof body.sessionId !== 'string' || !body.sessionId.trim()) {
      return send(400, { ok: false, error: 'INVALID_SESSION_ID' });
    }
    const hasCU = Object.hasOwn(body, 'computerUse') && body.computerUse !== undefined;
    const hasBR = Object.hasOwn(body, 'browser') && body.browser !== undefined;
    const hasMaster = Object.hasOwn(body, 'controlEnabled');
    const hasEngine = Object.hasOwn(body, 'desktopEngine') && body.desktopEngine !== undefined;
    const normalizedEngine = hasEngine ? normalizeDesktopEngine(body.desktopEngine) : null;
    if ((hasCU && typeof body.computerUse !== 'boolean')
      || (hasBR && typeof body.browser !== 'boolean')
      || (hasEngine && !normalizedEngine)
      || (hasMaster && typeof body.controlEnabled !== 'boolean')
      || (!hasCU && !hasBR && !hasEngine && !hasMaster)) {
      return send(400, { ok: false, error: 'INVALID_CAPABILITY_FLAGS' });
    }
    const patch = {
      ...(hasMaster ? { controlEnabled: body.controlEnabled } : {}),
      ...(hasCU ? { computerUse: body.computerUse } : {}),
      ...(hasBR ? { browser: body.browser } : {}),
      ...(hasEngine ? { desktopEngine: normalizedEngine } : {}),
    };
    const updated = typeof setSessionTools === 'function'
      ? await setSessionTools(body.sessionId, patch)
      : effectiveSessionView(patch, defaults, undefined, { officialCuaAvailable });
    return send(200, {
      ok: true,
      sessionId: body.sessionId,
      computerUse: Boolean(updated?.computerUse),
      browser: Boolean(updated?.browser),
      globalComputerUse: typeof updated?.globalComputerUse === 'boolean' ? updated.globalComputerUse : globalComputerUse,
      globalBrowser: typeof updated?.globalBrowser === 'boolean' ? updated.globalBrowser : globalBrowser,
      globalDesktopEngine: normalizeDesktopEngine(updated?.globalDesktopEngine) ?? globalDesktopEngine,
      officialCuaAvailable: typeof updated?.officialCuaAvailable === 'boolean' ? updated.officialCuaAvailable : officialCuaAvailable,
      priorCuwinUsage: getPriorCuwinUsage() === true,
      ...overrideFields(updated),
    });
  };
}

// Recorded choices (true, false or null for "follow the settings"), what the
// chat gets without a choice (#116) and whether the settings currently pause
// the choices; omitted when the caller does not know.
function overrideFields(state) {
  const fields = {};
  for (const key of ['overrideComputerUse', 'overrideBrowser', 'overrideControlEnabled']) {
    if (state?.[key] === null || typeof state?.[key] === 'boolean') fields[key] = state[key];
  }
  for (const key of ['defaultComputerUse', 'defaultBrowser', 'defaultControlEnabled', 'enabled', 'savedWincuDesktop', 'savedWincuBrowser']) {
    if (typeof state?.[key] === 'boolean') fields[key] = state[key];
  }
  if (state?.overrideDesktopEngine === null || normalizeDesktopEngine(state?.overrideDesktopEngine)) {
    fields.overrideDesktopEngine = state.overrideDesktopEngine === null ? null : normalizeDesktopEngine(state.overrideDesktopEngine);
  }
  if (normalizeDesktopEngine(state?.defaultDesktopEngine)) {
    fields.defaultDesktopEngine = normalizeDesktopEngine(state.defaultDesktopEngine);
  }
  if (normalizeDesktopEngine(state?.desktopEngine)) {
    fields.desktopEngine = normalizeDesktopEngine(state.desktopEngine);
  }
  if (state?.effectiveDesktopEngine === 'wincu' || state?.effectiveDesktopEngine === 'official' || state?.effectiveDesktopEngine === 'none') {
    fields.effectiveDesktopEngine = state.effectiveDesktopEngine;
  }
  if (typeof state?.wincuDesktop === 'boolean') fields.wincuDesktop = state.wincuDesktop;
  if (typeof state?.officialDesktop === 'boolean') fields.officialDesktop = state.officialDesktop;
  if (typeof state?.paused === 'boolean') fields.paused = state.paused;
  return fields;
}
