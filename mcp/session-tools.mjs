import { DESKTOP_ONLY_TOOLS, pruneToolSchemaForComponents } from './catalog.mjs';
import { trustedRequest } from './diagnostics.mjs';
import { isWincuTool } from './policy.mjs';
import { buildServerInstructions, enabledToolsForSettings, normalizeSettings } from './settings.mjs';

export const SESSION_TOOLS_ROUTE = '/dsh-computer-use-win/api/session-tools';
const MAX_BODY_BYTES = 64 * 1024;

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

export function effectiveSessionView(override, globalSettings = {}, fallback) {
  const globalComputerUse = Boolean(globalSettings?.computerUseEnabled ?? true);
  const globalBrowser = Boolean(globalSettings?.browserEnabled ?? true);
  const active = sessionChoicesActive(globalSettings);
  const overrideComputerUse = typeof override?.computerUse === 'boolean' ? override.computerUse : null;
  const overrideBrowser = typeof override?.browser === 'boolean' ? override.browser : null;
  const startsOn = chatStartsOn(globalSettings);
  const defaultComputerUse = typeof fallback?.computerUse === 'boolean' ? fallback.computerUse : startsOn;
  const defaultBrowser = typeof fallback?.browser === 'boolean' ? fallback.browser : startsOn;
  return {
    computerUse: globalComputerUse && (active ? (overrideComputerUse ?? defaultComputerUse) : true),
    browser: globalBrowser && (active ? (overrideBrowser ?? defaultBrowser) : true),
    globalComputerUse,
    globalBrowser,
    // The recorded choices themselves, so a client that shows the switch can
    // apply them before the plugin has read the newest settings.
    overrideComputerUse,
    overrideBrowser,
    // What this chat gets where it has no choice of its own.
    defaultComputerUse,
    defaultBrowser,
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
  const baseCU = currentState?.computerUse === null || typeof currentState?.computerUse === 'boolean' ? currentState.computerUse : null;
  const baseBR = currentState?.browser === null || typeof currentState?.browser === 'boolean' ? currentState.browser : null;
  const hasGlobal = Boolean(globalSettings && typeof globalSettings === 'object');
  const globalCU = hasGlobal ? Boolean(globalSettings.computerUseEnabled ?? true) : true;
  const globalBR = hasGlobal ? Boolean(globalSettings.browserEnabled ?? true) : true;
  // "toggle" starts from what the chat has now, its default included (#116).
  const startsOn = hasGlobal ? chatStartsOn(globalSettings) : true;
  const currentCU = globalCU && (baseCU ?? (typeof currentState?.defaultComputerUse === 'boolean' ? currentState.defaultComputerUse : startsOn));
  const currentBR = globalBR && (baseBR ?? (typeof currentState?.defaultBrowser === 'boolean' ? currentState.defaultBrowser : startsOn));

  if (trimmed.startsWith('{')) {
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { return null; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const hasCU = Object.hasOwn(parsed, 'computerUse') && typeof parsed.computerUse === 'boolean';
    const hasBR = Object.hasOwn(parsed, 'browser') && typeof parsed.browser === 'boolean';
    const resetCU = Object.hasOwn(parsed, 'computerUse') && parsed.computerUse === null;
    const resetBR = Object.hasOwn(parsed, 'browser') && parsed.browser === null;
    if (!hasCU && !hasBR && !resetCU && !resetBR) return null;
    return {
      computerUse: hasCU ? parsed.computerUse : (resetCU ? null : baseCU),
      browser: hasBR ? parsed.browser : (resetBR ? null : baseBR),
    };
  }

  const lower = trimmed.toLowerCase();
  if (['off', 'disable', 'disabled', 'false', '0'].includes(lower)) {
    return { computerUse: false, browser: false };
  }
  if (['on', 'enable', 'enabled', 'true', '1'].includes(lower)) {
    return { computerUse: true, browser: true };
  }
  if (lower === 'toggle') {
    const next = !(currentCU || currentBR);
    return { computerUse: next, browser: next };
  }

  const singleMatch = /^(desktop|computer-use|computeruse|cu|browser)\s+(on|off|enable|enabled|disable|disabled|true|false|1|0|toggle)$/i.exec(trimmed);
  if (singleMatch) {
    const target = singleMatch[1].toLowerCase();
    const action = singleMatch[2].toLowerCase();
    if (action === 'toggle') {
      if (target === 'browser') return { computerUse: baseCU, browser: !currentBR };
      return { computerUse: !currentCU, browser: baseBR };
    }
    const flag = parseBoolToken(action);
    if (flag === undefined) return null;
    if (target === 'browser') return { computerUse: baseCU, browser: flag };
    return { computerUse: flag, browser: baseBR };
  }

  const pairs = trimmed.split(/\s+/);
  let nextCU = baseCU;
  let nextBR = baseBR;
  let matchedAny = false;
  for (const pair of pairs) {
    const kv = /^([a-zA-Z_-]+)=([a-zA-Z0-9]+)$/.exec(pair);
    if (!kv) return null;
    const key = kv[1].toLowerCase();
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
  return matchedAny ? { computerUse: nextCU, browser: nextBR } : null;
}

// Commands from before Default off was selected used the original on default.
// A hand-edited default with no date likewise cannot date those old commands.
// New relative commands made under Default off record their resolved choice.
function replayCommand(event, state, settings, fallback) {
  const predatesDefault = settings?.chatDefault === 'off' && Number.isFinite(event.time)
    && (!settings.chatDefaultSince || event.time < settings.chatDefaultSince);
  const defaults = predatesDefault ? { computerUse: true, browser: true } : fallback;
  return parseWincuCommandArgs(event.data.args, defaults ? {
    ...state, defaultComputerUse: defaults.computerUse, defaultBrowser: defaults.browser,
  } : state, settings);
}

export function foldWincuSessionEvents(events, globalSettings = {}, { excludeCommandId, excludeOpenSlashCommands, fallback } = {}) {
  let doneIds;
  if (excludeOpenSlashCommands) {
    doneIds = new Set();
    for (const event of events ?? []) {
      if (event?.type === 'command/done' && event?.data?.commandId) {
        doneIds.add(event.data.commandId);
      }
    }
  }
  let state = { computerUse: null, browser: null };
  for (const event of events ?? []) {
    if (event?.type !== 'command/run' || event?.data?.name !== 'wincu') continue;
    const cid = event?.data?.commandId;
    if (excludeCommandId && cid === excludeCommandId) continue;
    if (excludeOpenSlashCommands && cid && !String(cid).startsWith('wcu-http-') && !doneIds.has(cid)) continue;
    const next = replayCommand(event, state, globalSettings, fallback);
    if (!next) continue;
    state = {
      computerUse: next.computerUse === undefined ? state.computerUse : next.computerUse,
      browser: next.browser === undefined ? state.browser : next.browser,
    };
  }
  return state;
}

export function createSessionToolsProjectionUnit(getGlobalSettings = () => ({})) {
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
      for (const field of ['overrideComputerUse', 'overrideBrowser']) {
        if (value[field] !== undefined && value[field] !== null && typeof value[field] !== 'boolean') {
          throw new TypeError(`wincu session projection "${field}" must be a boolean or null`);
        }
      }
      return {
        computerUse: value.computerUse,
        browser: value.browser,
        globalComputerUse: value.globalComputerUse,
        globalBrowser: value.globalBrowser,
        overrideComputerUse: value.overrideComputerUse ?? null,
        overrideBrowser: value.overrideBrowser ?? null,
      };
    },
  };
  const view = (state) => {
    const { computerUse, browser, globalComputerUse, globalBrowser, overrideComputerUse, overrideBrowser } =
      effectiveSessionView(state, getGlobalSettings() ?? {});
    return { computerUse, browser, globalComputerUse, globalBrowser, overrideComputerUse, overrideBrowser };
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
        return { computerUse: value.computerUse, browser: value.browser };
      },
    },
    init: () => ({ computerUse: null, browser: null }),
    apply: (state, event) => {
      if (event?.type !== 'command/run' || event?.data?.name !== 'wincu') return state;
      const global = getGlobalSettings?.() ?? {};
      const next = replayCommand(event, state, global);
      if (!next) return state;
      const nextCU = next.computerUse === undefined ? state.computerUse : next.computerUse;
      const nextBR = next.browser === undefined ? state.browser : next.browser;
      if (nextCU === state.computerUse && nextBR === state.browser) return state;
      return { computerUse: nextCU, browser: nextBR };
    },
  };
}

export function sessionToolDefinitions(tools, { computerUse, browser }) {
  if (computerUse && browser) return tools;
  const result = [];
  for (const tool of tools) {
    if (!isWincuTool(tool?.name)) { result.push(tool); continue; }
    const short = shortWincuName(tool.name);
    if (!computerUse && (!browser || DESKTOP_ONLY_TOOLS.has(short))) continue;
    result.push(short === 'tools' ? tool : {
      ...tool,
      parameters: pruneToolSchemaForComponents(tool.parameters, short, {
        computerUseEnabled: computerUse, browserEnabled: browser,
      }),
    });
  }
  return result;
}

export function filterAssemblyForSession(assembly, { sessionState, globalSettings = {}, sdkSectionText } = {}) {
  if (!assembly || typeof assembly !== 'object') return assembly;
  const normalizedGlobal = normalizeSettings(globalSettings);
  const computerUse = Boolean(sessionState?.computerUse ?? normalizedGlobal.computerUseEnabled);
  const browser = Boolean(sessionState?.browser ?? normalizedGlobal.browserEnabled);
  if (computerUse === normalizedGlobal.computerUseEnabled && browser === normalizedGlobal.browserEnabled && sdkSectionText === undefined) {
    return assembly;
  }

  const tools = Array.isArray(assembly.tools) ? assembly.tools : [];
  const nextTools = sessionToolDefinitions(tools, { computerUse, browser });

  const sections = Array.isArray(assembly.sections) ? assembly.sections : [];
  const hasMcpWincu = sections.some(sec => sec?.name === 'mcp:wincu');
  const hasSdkSection = typeof sdkSectionText === 'string' && sections.some(sec => sec?.name === 'tools:sdk');
  let nextSections;
  if (!computerUse && !browser && !hasSdkSection) {
    nextSections = sections.filter(sec => sec?.name !== 'mcp:wincu');
  } else if (hasMcpWincu || hasSdkSection) {
    let globalInstructions = '';
    let sessionInstructions = '';
    if (hasMcpWincu && (computerUse || browser)) {
      const globalAllowed = enabledToolsForSettings(normalizedGlobal);
      const sessionSettings = { ...normalizedGlobal, computerUseEnabled: computerUse, browserEnabled: browser };
      const sessionAllowed = enabledToolsForSettings(sessionSettings);
      globalInstructions = buildServerInstructions(normalizedGlobal, globalAllowed);
      sessionInstructions = buildServerInstructions(sessionSettings, sessionAllowed);
    }
    nextSections = [];
    for (const sec of sections) {
      if (sec?.name === 'tools:sdk' && typeof sdkSectionText === 'string') {
        nextSections.push({ ...sec, text: sdkSectionText });
        continue;
      }
      if (sec?.name !== 'mcp:wincu') {
        nextSections.push(sec);
        continue;
      }
      if (!computerUse && !browser) continue;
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
    paused: ' Per-chat switches are off in settings, so this chat follows the settings.',
    usage: 'Usage: /wincu [on|off|toggle|desktop on|off|browser on|off]',
  },
  zh: {
    line: parts => `本对话：${parts.join(' · ')}`,
    desktop: '桌面操控', browser: '浏览器操控', on: '开', off: '关', offGlobal: '关（设置中已关闭）',
    paused: '。设置里没打开“对话开关”，本对话按设置执行',
    usage: '用法：/wincu on|off|toggle，或 /wincu desktop on|off、/wincu browser on|off',
  },
};
const statusText = locale => STATUS_TEXT[/^zh/i.test(String(locale ?? '')) ? 'zh' : 'en'];
const statusPart = (text, label, on, globallyOn) => text === STATUS_TEXT.en
  ? `${label}: ${on ? text.on : (globallyOn ? text.off : text.offGlobal)}`
  : `${label} ${on ? text.on : (globallyOn ? text.off : text.offGlobal)}`;

export function formatSessionToolsStatus({ computerUse, browser }, globalSettings = {}, locale) {
  const text = statusText(locale);
  const globalCU = Boolean(globalSettings.computerUseEnabled ?? true);
  const globalBR = Boolean(globalSettings.browserEnabled ?? true);
  const parts = [statusPart(text, text.desktop, computerUse, globalCU), statusPart(text, text.browser, browser, globalBR)];
  return text.line(parts) + (sessionChoicesActive(globalSettings) ? '' : text.paused);
}

export const wincuUsageText = locale => statusText(locale).usage;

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
  getGlobalDefaults = () => ({ computerUseEnabled: true, browserEnabled: true }),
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

    if (method === 'GET') {
      await drainRequest(request);
      const url = new URL(request.url || SESSION_TOOLS_ROUTE, 'http://127.0.0.1');
      const sessionId = url.searchParams.get('sessionId');
      if (sessionId !== null && !sessionId.trim()) {
        return send(400, { ok: false, error: 'INVALID_SESSION_ID' });
      }
      const state = sessionId && typeof getSessionTools === 'function'
        ? await getSessionTools(sessionId)
        : { computerUse: globalComputerUse, browser: globalBrowser };
      return send(200, {
        ok: true,
        sessionId: sessionId || null,
        computerUse: Boolean(state?.computerUse),
        browser: Boolean(state?.browser),
        globalComputerUse,
        globalBrowser,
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
    if ((hasCU && typeof body.computerUse !== 'boolean') || (hasBR && typeof body.browser !== 'boolean') || (!hasCU && !hasBR)) {
      return send(400, { ok: false, error: 'INVALID_CAPABILITY_FLAGS' });
    }
    const patch = {
      ...(hasCU ? { computerUse: body.computerUse } : {}),
      ...(hasBR ? { browser: body.browser } : {}),
    };
    const updated = typeof setSessionTools === 'function'
      ? await setSessionTools(body.sessionId, patch)
      : { computerUse: patch.computerUse ?? globalComputerUse, browser: patch.browser ?? globalBrowser };
    return send(200, {
      ok: true,
      sessionId: body.sessionId,
      computerUse: Boolean(updated?.computerUse),
      browser: Boolean(updated?.browser),
      globalComputerUse: typeof updated?.globalComputerUse === 'boolean' ? updated.globalComputerUse : globalComputerUse,
      globalBrowser: typeof updated?.globalBrowser === 'boolean' ? updated.globalBrowser : globalBrowser,
      ...overrideFields(updated),
    });
  };
}

// Recorded choices (true, false or null for "follow the settings"), what the
// chat gets without a choice (#116) and whether the settings currently pause
// the choices; omitted when the caller does not know.
function overrideFields(state) {
  const fields = {};
  for (const key of ['overrideComputerUse', 'overrideBrowser']) {
    if (state?.[key] === null || typeof state?.[key] === 'boolean') fields[key] = state[key];
  }
  for (const key of ['defaultComputerUse', 'defaultBrowser']) {
    if (typeof state?.[key] === 'boolean') fields[key] = state[key];
  }
  if (typeof state?.paused === 'boolean') fields.paused = state.paused;
  return fields;
}
