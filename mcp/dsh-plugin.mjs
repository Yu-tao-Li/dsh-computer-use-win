// DSH owns MCP transport/cancellation. Display changes do not kill input.
import z from '@deepseek-ai/schemastery';
import { fileURLToPath } from 'node:url';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { DEFAULT_SETTINGS, normalizeSettings, enabledToolsForSettings, toolSelectionKey, repairStaleSettings, vmTargetOf } from './settings.mjs';
import {createSettingsFields} from './settings-schema.mjs';
import { chromiumApplication, chromePlusUserDataDir, isGeckoExecutable } from './browser-detection.mjs';
import { STORAGE_CHECK_ERROR_CODES, classifyStorageSecurityError, formatAclRuleHintText, parseSanitizedAclRuleHint, sanitizeAclRuleHint } from './acl-hint.mjs';
import { atomicJson, IN_WSL } from './platform-env.mjs';
import { PLAN_NUDGE_TEXT, REDUNDANT_PLAN_ANCHOR_TAG, WORKING_ANCHOR_HANDOFF_STATES, buildDirtyEditReminder, buildWorkingAnchor, installActivity } from './activity.mjs';
import { systemLocale } from './overlay-strings.mjs';
import { DESKTOP_ONLY_TOOLS, TOOL_NAMES } from './catalog.mjs';
import { defaultExtensionPipeName, pluginDataRoot, sharedExtensionDataPath, sharedExtensionDataRoot } from './data-paths.mjs';
import { settingsMode,findOwnEntry,bridgeSupport,bridgeDiagnostics,hostTools,resolveHostBridge,classifyBridgeStartupError } from './host-compat.mjs';
import { effectiveSignInPolicyKey, isSignInPolicyTightening } from './browser-signin-policy.mjs';
import {
  EVIDENCE_DIGEST_MAX_CHARS,
  OBSERVATION_ROLE_TIERS,
  TIER_ACTION_TRACE,
  TIER_EPHEMERAL_NAV,
  TIER_EVIDENCE,
  classifyObservationRole,
  formatEvidenceCompactedDigest,
  serializeWorkingAnchorDeterministic,
  sortObjectKeysDeep,
} from './observation-budget.mjs';

// Avoid loading the takeover controller and standalone storage on plugin import.
async function atomicJsonAsync(file, value) {
  const takeover = await import('./takeover.mjs');
  return takeover.atomicJsonAsync(file, value);
}
export {
  EVIDENCE_DIGEST_MAX_CHARS,
  OBSERVATION_ROLE_TIERS,
  TIER_ACTION_TRACE,
  TIER_EPHEMERAL_NAV,
  TIER_EVIDENCE,
  classifyObservationRole,
  formatEvidenceCompactedDigest,
  serializeWorkingAnchorDeterministic,
};

const isWincuTool = name => /^(?:mcp__[^_]+__|web:)?windows_computer_use_[a-z_]+$/.test(name);
// Code mode can present only run_code. Check the scoped tools behind that entry.
function chatHasWincuTools(tools, agent) {
  try {
    const visible = tools?.visible?.(agent);
    if (visible instanceof Map) return [...visible.keys()].some(isWincuTool);
    const direct = hostTools(tools, agent);
    if (!Array.isArray(direct)) return;
    if (direct.some(tool => isWincuTool(tool.name))) return true;
    if (!direct.some(tool => tool.name === 'run_code')) return false;
    const sdk = tools.sdkSchemas?.(agent);
    if (Array.isArray(sdk)) return sdk.some(tool => isWincuTool(tool.name));
  } catch {}
}

const shortWincuName = name => String(name ?? '').replace(/^(?:mcp__[^_]+__|web:)?windows_computer_use_/, '');

// Route paths and lightweight constants for non-startup modules that are
// lazily imported on demand (Tier 1/2 cold-start optimization).
const EXPERIENCE_ROUTE = '/dsh-computer-use-win/api/experience';
const BROWSER_EXTENSION_ROUTE = '/dsh-computer-use-win/api/browser-extension';
const DIAGNOSTICS_ROUTE = '/dsh-computer-use-win/api/diagnostics';
const HANDOFF_ROUTE = '/dsh-computer-use-win/api/handoff';
const HANDOFF_STREAM_ROUTE = '/dsh-computer-use-win/api/handoff/stream';
const HYPERV_ROUTE = '/dsh-computer-use-win/api/hyperv';
const RESTART_ROUTE = '/dsh-computer-use-win/api/restart';
const UPDATE_READY_ROUTE = '/dsh-computer-use-win/api/update-ready';
const NPM_UPDATE_ROUTE = '/dsh-computer-use-win/api/npm-update';
const VISION_CHECK_ROUTE = '/dsh-computer-use-win/api/vision-check';
const BROWSER_CHECK_ROUTE = '/dsh-computer-use-win/api/browser-check';
const BROWSER_SIGNIN_ROUTE = '/dsh-computer-use-win/api/browser-signin';
const DOCTOR_ROUTE = '/dsh-computer-use-win/api/doctor';
const TURN_REPORT_ROUTE = '/dsh-computer-use-win/api/turn-report';
const WORKFLOWS_ROUTE = '/dsh-computer-use-win/api/workflows';
const RECIPES_ROUTE = '/dsh-computer-use-win/api/recipes';

const HOST_NAME = 'com.dsh.computer_use';
const DEFAULT_EXTENSION_IDS = Object.freeze([
  'pjibdllmlcihclpkkdagglpoghdnhdoi',
  'gkkafiaamdmjfffnegnineckhabkbmgp',
  'jjoeekfcdjepbhjbkfaepdjoaihdnkga',
]);
const USER_HANDOFF_COMPLETED_RULE =
  'USER_HANDOFF_COMPLETED: The user completed the manual action. Do NOT replay the previous write action automatically. First run a read-only observation (snapshot / accessibility_tree / list_windows) to verify the current page/window state before deciding the next step.';
const MANUAL_RESUME_PROMPT_ZH =
  '我已完成刚才的手动操作，请先只读查看当前页面状态核对结果，不要重复提交，然后继续后续步骤。';
const MANUAL_RESUME_PROMPT_EN =
  'I have completed the manual action. Please inspect the current page/window state read-only first without re-submitting, then continue.';

function createCachedModuleLoader(importer) {
  let cached = null;
  let pending = null;
  return () => {
    if (cached) return Promise.resolve(cached);
    if (!pending) {
      pending = Promise.resolve()
        .then(() => importer())
        .then((mod) => {
          cached = mod;
          return mod;
        })
        .catch((err) => {
          pending = null;
          throw err;
        });
    }
    return pending;
  };
}

const loadBrowserExtensionInstallModule = createCachedModuleLoader(() => import('./browser-extension-install.mjs'));
const loadCrossLaneGuardModule = createCachedModuleLoader(() => import('./cross-lane-guard.mjs'));
const loadExperienceLearnerModule = createCachedModuleLoader(() => import('./experience-learner.mjs'));
const loadLearnedIndexModule = createCachedModuleLoader(() => import('./learned-index.mjs'));
const loadDiagnosticsModule = createCachedModuleLoader(() => import('./diagnostics.mjs'));
const loadBackgroundDesktopModule = createCachedModuleLoader(() => import('./background-desktop.mjs'));
const loadHandoffStoreModule = createCachedModuleLoader(() => import('./handoff-store.mjs'));
const loadPolicyModule = createCachedModuleLoader(() => import('./policy.mjs'));
const loadSessionToolsModule = createCachedModuleLoader(() => import('./session-tools.mjs'));
const loadUsageHistoryModule = createCachedModuleLoader(() => import('./usage-history.mjs'));
let cachedCamelTaintModule = null;
const loadCamelTaintModule = createCachedModuleLoader(async () => {
  const mod = await import('./camel-taint.mjs');
  cachedCamelTaintModule = mod;
  return mod;
});

const backgroundRequestFileLocal = (file) => file.replace(/\.json$/i, '') + '-request.json';

function defaultTrustedRequest(request) {
  const headers = request?.headers ?? {};
  const host = headers.host;
  if (host !== undefined && !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(String(host))) return false;
  if (headers['sec-fetch-site'] === 'cross-site') return false;
  if (headers['x-wcu-request'] !== '1') return false;
  const origin = headers.origin;
  if (origin === undefined) return true;
  if (host === undefined) return false;
  try {
    const page = new URL(origin);
    return ['http:', 'https:'].includes(page.protocol) && page.host === new URL(page.protocol + '//' + host).host;
  } catch {
    return false;
  }
}

const EXTENSION_BROWSER_EXES_LOCAL = Object.freeze({
  chrome: 'Google/Chrome/Application/chrome.exe',
  edge: 'Microsoft/Edge/Application/msedge.exe',
  brave: 'BraveSoftware/Brave-Browser/Application/brave.exe',
  chromium: 'Chromium/Application/chrome.exe',
  firefox: 'Mozilla Firefox/firefox.exe',
});
const EXTENSION_CUSTOM_EXES_LOCAL = Object.freeze({
  'chrome.exe': 'chrome',
  'msedge.exe': 'edge',
  'brave.exe': 'brave',
  'vivaldi.exe': 'chrome',
  'chromium.exe': 'chromium',
  'firefox.exe': 'firefox',
});

function extensionIdsLocal() {
  return [...DEFAULT_EXTENSION_IDS];
}

function extensionPathsLocal(localAppData, env = process.env) {
  const base = localAppData ? path.join(localAppData, 'dsh-computer-use-win') : sharedExtensionDataRoot(env);
  const installRoot = localAppData ? base : sharedExtensionDataPath(env);
  const installFolder = path.join(installRoot, 'browser-extension');
  const firefoxInstallFolder = path.join(installRoot, 'browser-extension-firefox');
  const host = path.join(base, 'browser-host');
  return {
    base,
    installFolder,
    firefoxInstallFolder,
    extension: path.join(base, 'browser-extension'),
    firefoxExtension: path.join(base, 'browser-extension-firefox'),
    host,
    secretFile: path.join(host, 'secret'),
    config: path.join(host, 'host-config.json'),
    seenFile: path.join(host, 'seen.json'),
  };
}

function extensionPipeLocal(user = `${process.env.USERDOMAIN ?? ''}\\${os.userInfo().username}`) {
  return defaultExtensionPipeName(user);
}

function installedBrowsersLocal(env = process.env) {
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean);
  return Object.keys(EXTENSION_BROWSER_EXES_LOCAL).filter((browser) =>
    roots.some((root) => existsSync(path.join(root, EXTENSION_BROWSER_EXES_LOCAL[browser]))),
  );
}

function extensionBrowserForPathLocal(executable) {
  if (typeof executable !== 'string') return null;
  const trimmed = executable.trim();
  if (!trimmed || !/^[a-z]:[\\/]/i.test(trimmed)) return null;
  const baseName = path.win32.basename(trimmed).toLowerCase();
  let browser = EXTENSION_CUSTOM_EXES_LOCAL[baseName];
  if (!browser) return null;
  try { if (!statSync(trimmed).isFile()) return null; } catch { return null; }
  if (browser === 'firefox') return isGeckoExecutable(trimmed) ? 'firefox' : null;
  if (isGeckoExecutable(trimmed) || !chromiumApplication(trimmed)) return null;
  if (baseName === 'chrome.exe') {
    const parentDir = path.win32.dirname(trimmed);
    const parentName = path.win32.basename(parentDir);
    const grandParentName = path.win32.basename(path.win32.dirname(parentDir));
    const candidateFolder = /^(?:application|app|bin)$/i.test(parentName) ? grandParentName : parentName;
    if (/chromium/i.test(candidateFolder) && !/\bchrome\b/i.test(candidateFolder)) {
      browser = 'chromium';
    }
  }
  return browser;
}

function extensionBrowsersForLocal(settings, env = process.env) {
  const browsers = installedBrowsersLocal(env);
  const custom = settings?.browserApp === 'custom' ? extensionBrowserForPathLocal(settings.browserPath) : null;
  return custom && !browsers.includes(custom) ? [...browsers, custom] : browsers;
}

const WPS_ET_CLASS_RE_LOCAL = /^(?:xlmain|etmain|etframe|kwps[_-]?et|wps[_-]?et)/i;
const WPS_ET_TITLE_RE_LOCAL = /\.xlsx?\b|\.xlsm\b|\.et\b|\.csv\b|wps\s*表格|金山表格|spreadsheets/i;
const WPS_WPP_CLASS_RE_LOCAL = /^(?:wppmain|wppframe|pptframeclass|kwps[_-]?wpp|wps[_-]?wpp)/i;
const WPS_WPP_TITLE_RE_LOCAL = /\.pptx?\b|\.dps\b|wps\s*演示|金山演示|presentation/i;
const WPS_WRITER_CLASS_RE_LOCAL = /^(?:opusapp|wpsmain|wpsframe|kwps[_-]?wps|wps[_-]?writer)/i;
const WPS_WRITER_TITLE_RE_LOCAL = /\.docx?\b|\.wps\b|\.rtf\b|wps\s*文字|金山文字|writer/i;

function cleanExeBaseNameLocal(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return '';
  text = text.replace(/^win:/i, '');
  const hashIdx = text.indexOf('#');
  const head = hashIdx >= 0 ? text.slice(0, hashIdx) : text;
  const sub = hashIdx >= 0 ? text.slice(hashIdx + 1).trim().toLowerCase() : '';
  const base = path.win32.basename(head).replace(/\.exe$/i, '').trim().toLowerCase();
  if (!base || base.length > 120 || /[\x00-\x1f\x7f\\/:*?"<>|]/.test(base)) return '';
  if (sub && !/^[a-z0-9._-]{1,40}$/.test(sub)) return '';
  return sub ? `${base}#${sub}` : base;
}

function normalizeDesktopAppKeyLocal({ processName = '', windowClass = '', windowTitle = '', childProcessName = '' } = {}) {
  const cleaned = cleanExeBaseNameLocal(processName);
  const childCleaned = cleanExeBaseNameLocal(childProcessName);
  const cls = String(windowClass ?? '').trim();
  const title = String(windowTitle ?? '').trim();
  if (!cleaned) {
    if (childCleaned && childCleaned !== 'applicationframehost') {
      return `win:${childCleaned.split('#')[0]}`;
    }
    return null;
  }
  const [base, explicitSub = ''] = cleaned.split('#');
  if (base === 'applicationframehost') {
    const childBase = childCleaned.split('#')[0];
    if (childBase && childBase !== 'applicationframehost') return `win:${childBase}`;
    const lowerTitle = title.toLowerCase();
    if (lowerTitle === '计算器' || lowerTitle === 'calculator') return 'win:calculatorapp';
    if (lowerTitle === '设置' || lowerTitle === 'settings') return 'win:systemsettings';
    if (lowerTitle === 'microsoft store' || lowerTitle === '应用商店') return 'win:winstore.app';
    return 'win:applicationframehost';
  }
  if (base === 'et') return 'win:wps#et';
  if (base === 'wpp') return 'win:wps#wpp';
  if (base === 'wps' || base === 'wpsoffice') {
    if (explicitSub === 'et' || explicitSub === 'wpp') return `win:wps#${explicitSub}`;
    if (explicitSub === 'wps' || explicitSub === 'wpswriter') return 'win:wps#wpswriter';
    if (WPS_ET_CLASS_RE_LOCAL.test(cls) || WPS_ET_TITLE_RE_LOCAL.test(title)) return 'win:wps#et';
    if (WPS_WPP_CLASS_RE_LOCAL.test(cls) || WPS_WPP_TITLE_RE_LOCAL.test(title)) return 'win:wps#wpp';
    if (WPS_WRITER_CLASS_RE_LOCAL.test(cls) || WPS_WRITER_TITLE_RE_LOCAL.test(title)) return 'win:wps#wpswriter';
    return 'win:wps';
  }
  if (base === 'wechatappex' || base === 'weixin' || base === 'weixinappex') return 'win:wechat';
  return explicitSub ? `win:${base}#${explicitSub}` : `win:${base}`;
}

function extractFallbackVerifyTargetLocal(where) {
  if (!where || typeof where !== 'object' || Array.isArray(where)) return null;
  if (where.fallbackVerifyTarget && typeof where.fallbackVerifyTarget === 'object' && !Array.isArray(where.fallbackVerifyTarget)) {
    const fb = structuredClone(where.fallbackVerifyTarget);
    if (!fb.browserTab) {
      const parentTab = typeof fb.parentBrowserTab === 'string' && fb.parentBrowserTab.trim()
        ? fb.parentBrowserTab.trim()
        : (typeof fb.openerTabKey === 'string' && fb.openerTabKey.trim() ? fb.openerTabKey.trim() : '');
      if (parentTab) fb.browserTab = parentTab;
    }
    if (!fb.nativeWindowHandle) {
      const ownerHandle = fb.ownerWindowHandle !== undefined && fb.ownerWindowHandle !== null && String(fb.ownerWindowHandle).trim()
        ? String(fb.ownerWindowHandle).trim()
        : (fb.ownerHwnd !== undefined && fb.ownerHwnd !== null && String(fb.ownerHwnd).trim() ? String(fb.ownerHwnd).trim() : '');
      if (ownerHandle) fb.nativeWindowHandle = ownerHandle;
    }
    return fb;
  }
  const derived = {};
  if (typeof where.parentBrowserTab === 'string' && where.parentBrowserTab.trim()) {
    derived.parentBrowserTab = where.parentBrowserTab.trim();
    derived.browserTab = where.parentBrowserTab.trim();
  }
  if (typeof where.openerTabKey === 'string' && where.openerTabKey.trim()) {
    derived.openerTabKey = where.openerTabKey.trim();
    if (!derived.browserTab) derived.browserTab = where.openerTabKey.trim();
  }
  if (where.ownerWindowHandle !== undefined && where.ownerWindowHandle !== null && String(where.ownerWindowHandle).trim()) {
    derived.ownerWindowHandle = String(where.ownerWindowHandle).trim();
    derived.nativeWindowHandle = String(where.ownerWindowHandle).trim();
  }
  if (where.ownerHwnd !== undefined && where.ownerHwnd !== null && String(where.ownerHwnd).trim()) {
    derived.ownerHwnd = String(where.ownerHwnd).trim();
    if (!derived.nativeWindowHandle) derived.nativeWindowHandle = String(where.ownerHwnd).trim();
  }
  return Object.keys(derived).length ? derived : null;
}

function resolveHandoffVerifyTargetEntriesLocal(recordOrWhere) {
  if (!recordOrWhere || typeof recordOrWhere !== 'object') {
    return { targets: [], hasPrimary: false };
  }
  const isRecord =
    Object.hasOwn(recordOrWhere, 'handoffId') ||
    Object.hasOwn(recordOrWhere, 'verifyTarget') ||
    Object.hasOwn(recordOrWhere, 'where');
  const primary = recordOrWhere.verifyTarget && typeof recordOrWhere.verifyTarget === 'object'
    ? structuredClone(recordOrWhere.verifyTarget)
    : (recordOrWhere.where && typeof recordOrWhere.where === 'object'
      ? structuredClone(recordOrWhere.where)
      : (isRecord ? null : structuredClone(recordOrWhere)));
  const targets = [];
  let hasPrimary = false;
  if (primary && typeof primary === 'object' && !Array.isArray(primary)) {
    const ownKeys = Object.keys(primary).filter((k) => k !== 'fallbackVerifyTarget');
    if (ownKeys.length) {
      targets.push(primary);
      hasPrimary = true;
    }
  }
  const explicitFallback = recordOrWhere.fallbackVerifyTarget && typeof recordOrWhere.fallbackVerifyTarget === 'object'
    ? extractFallbackVerifyTargetLocal({ fallbackVerifyTarget: recordOrWhere.fallbackVerifyTarget })
    : extractFallbackVerifyTargetLocal(primary);
  if (explicitFallback) {
    targets.push(explicitFallback);
  }
  return { targets, hasPrimary };
}

function getHandoffVerifyTargetsLocal(recordOrWhere) {
  return resolveHandoffVerifyTargetEntriesLocal(recordOrWhere).targets;
}

function buildHandoffResumePayloadLocal(record = {}) {
  const outcomeState = record?.outcomeState === 'dispatched_unverified'
    ? 'dispatched_unverified'
    : 'not_dispatched';
  const manualResumeRequired = record?.suspendMode === 'turn_ended_manual_resume';
  const fallbackVerifyTarget = record?.fallbackVerifyTarget
    ? structuredClone(record.fallbackVerifyTarget)
    : extractFallbackVerifyTargetLocal(record?.verifyTarget ?? record?.where);
  return {
    ok: true,
    handoffCompleted: true,
    code: 'USER_HANDOFF_COMPLETED',
    handoffId: typeof record?.handoffId === 'string' ? record.handoffId : null,
    previousActionState: outcomeState,
    replayPreviousWrite: false,
    readOnlyVerifyRequired: true,
    manualResumeRequired,
    ...(typeof record?.handoffKind === 'string' && record.handoffKind ? { handoffKind: record.handoffKind } : {}),
    ...(Number.isFinite(record?.unlockDetectedAt) ? { unlockDetectedAt: record.unlockDetectedAt } : {}),
    ...(typeof record?.verifyReason === 'string' && record.verifyReason ? { verifyReason: record.verifyReason } : {}),
    ...(fallbackVerifyTarget ? { fallbackVerifyTarget } : {}),
    ...(record?.fallbackVerifyUnlocked === true ? { fallbackVerifyUnlocked: true } : {}),
    ...(typeof record?.fallbackVerifyUnlockReason === 'string' && record.fallbackVerifyUnlockReason
      ? { fallbackVerifyUnlockReason: record.fallbackVerifyUnlockReason }
      : {}),
    nextStepRule: USER_HANDOFF_COMPLETED_RULE,
  };
}

function createLazyRouteHandler(loadHandler) {
  let handler = null;
  let loading = null;
  return async (request, response) => {
    if (!handler) {
      if (!loading) {
        loading = Promise.resolve()
          .then(() => loadHandler())
          .then(resolved => {
            handler = resolved;
            return resolved;
          })
          .finally(() => {
            loading = null;
          });
      }
      await loading;
    }
    return await handler(request, response);
  };
}

const SUPPORTED_CUSTOM_EXTENSION_BROWSERS = new Set(['chrome', 'edge', 'brave', 'chromium', 'firefox']);
const FALLBACK_CUSTOM_CHROMIUM_EXES = Object.freeze({
  'chrome.exe': 'chrome',
  'msedge.exe': 'edge',
  'brave.exe': 'brave',
  'chromium.exe': 'chromium',
  'vivaldi.exe': 'chrome',
  'firefox.exe': 'firefox',
});

// Resolves a custom Chromium-family or Firefox browser executable to its HKCU native-host
// registry family ('chrome' | 'edge' | 'brave' | 'chromium' | 'firefox').
export function resolveCustomExtensionBrowser(executable, { lookup = extensionBrowserForPathLocal } = {}) {
  if (typeof executable !== 'string') return null;
  const trimmed = executable.trim();
  if (!trimmed) return null;
  const useDefaultLookup = lookup === extensionBrowserForPathLocal;
  if (typeof lookup === 'function') {
    const direct = lookup(trimmed);
    if (typeof direct === 'string' && SUPPORTED_CUSTOM_EXTENSION_BROWSERS.has(direct.trim().toLowerCase())) {
      return direct.trim().toLowerCase();
    }
    if (!useDefaultLookup) return null;
  }
  if (!/^[a-z]:[\\/]/i.test(trimmed)) return null;
  const fallback = FALLBACK_CUSTOM_CHROMIUM_EXES[path.win32.basename(trimmed).toLowerCase()];
  if (!fallback || !SUPPORTED_CUSTOM_EXTENSION_BROWSERS.has(fallback)) return null;
  try { if (!statSync(trimmed).isFile()) return null; } catch { return null; }
  if (fallback === 'firefox') return isGeckoExecutable(trimmed) ? 'firefox' : null;
  if (isGeckoExecutable(trimmed) || !chromiumApplication(trimmed)) return null;
  return fallback;
}

export function resolveExtensionBrowsersFor(settings, { env = process.env, lookup = extensionBrowserForPathLocal } = {}) {
  const base = lookup === extensionBrowserForPathLocal
    ? extensionBrowsersForLocal(settings, env)
    : installedBrowsersLocal(env);
  const custom = settings?.browserApp === 'custom'
    ? resolveCustomExtensionBrowser(settings.browserPath, { lookup })
    : null;
  return custom && !base.includes(custom) ? [...base, custom] : [...base];
}

export async function resolveExtensionBrowsersAsync(
  settings,
  {
    env = process.env,
    lookup = extensionBrowserForPathLocal,
    fresh = false,
    inWsl = IN_WSL,
    platform = process.platform,
    detectFirefox,
  } = {},
) {
  const base = resolveExtensionBrowsersFor(settings, { env, lookup });
  if (base.includes('firefox') || inWsl) return base;
  const hasCustomDetect = typeof detectFirefox === 'function';
  if (!hasCustomDetect && (platform !== 'win32' || env !== process.env)) return base;
  try {
    const found = hasCustomDetect
      ? await detectFirefox({ env, fresh, inWsl, platform })
      : await (await loadBrowserExtensionInstallModule()).detectRegisteredFirefox({ env, fresh, inWsl, platform });
    return found === true ? [...base, 'firefox'] : base;
  } catch {
    return base;
  }
}

function resolvePortableProfileDirs(
  browser,
  { settings, env = process.env, includeStandard = true, lookup = extensionBrowserForPathLocal, portableDirsFor } = {},
) {
  const dirs = [];
  const seen = new Set();
  const addDir = (dir) => {
    if (typeof dir !== 'string' || !dir.trim()) return;
    const norm = path.resolve(dir).toLowerCase();
    if (norm.startsWith('\\\\') && !/^\\\\\?\\[a-z]:\\/.test(norm)) return;
    if (seen.has(norm)) return;
    seen.add(norm);
    dirs.push(dir);
  };
  if (typeof portableDirsFor === 'function') {
    for (const dir of portableDirsFor(browser, { settings, env, includeStandard })) {
      addDir(dir);
    }
  }
  if (
    settings?.browserApp === 'custom' &&
    typeof settings?.browserPath === 'string' &&
    resolveCustomExtensionBrowser(settings.browserPath, { lookup }) === browser
  ) {
    addDir(chromePlusUserDataDir(settings.browserPath, env));
  }
  return dirs;
}

export function createRegisterCustomBrowserHandler({
  getLatestSettings,
  isExtensionSetupEnabled,
  setupExtensionHost,
  resolveBrowserId = (browserPath) => resolveCustomExtensionBrowser(browserPath),
} = {}) {
  return async () => {
    const latest = typeof getLatestSettings === 'function' ? getLatestSettings() : {};
    const hasCustomBrowserPath = Boolean(latest?.browserApp === 'custom' && typeof latest?.browserPath === 'string' && latest.browserPath.trim());
    if (typeof isExtensionSetupEnabled === 'function' && !isExtensionSetupEnabled()) {
      return {
        ok: true,
        action: 'register_custom_browser',
        skipped: true,
        reason: 'extension_setup_disabled',
        registered: false,
        hasCustomBrowserPath,
      };
    }
    const customBrowserId = hasCustomBrowserPath ? resolveBrowserId(latest.browserPath) : null;
    const normalizedBrowserId =
      typeof customBrowserId === 'string' && SUPPORTED_CUSTOM_EXTENSION_BROWSERS.has(customBrowserId.trim().toLowerCase())
        ? customBrowserId.trim().toLowerCase()
        : null;
    if (hasCustomBrowserPath && !normalizedBrowserId) {
      return {
        ok: false,
        action: 'register_custom_browser',
        registered: false,
        hasCustomBrowserPath: true,
        reason: 'unsupported_custom_browser',
      };
    }
    const res = typeof setupExtensionHost === 'function' ? await setupExtensionHost(latest) : null;
    const regStatus = normalizedBrowserId ? res?.registrations?.[normalizedBrowserId] : null;
    const customOk = !hasCustomBrowserPath || (Boolean(normalizedBrowserId) && (regStatus === 'added' || regStatus === 'kept' || regStatus === true));
    const ok = !res?.nativeHostIssue && customOk;
    return {
      ok,
      action: 'register_custom_browser',
      registered: ok,
      hasCustomBrowserPath,
      ...(normalizedBrowserId ? { browser: normalizedBrowserId } : {}),
      ...(res?.nativeHostIssue ? { nativeHostIssue: res.nativeHostIssue } : {}),
      ...(normalizedBrowserId && !customOk && !res?.nativeHostIssue ? { reason: 'registry_write_failed' } : {}),
    };
  };
}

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
// Only convert profiles carrying an old override. Keep clean installs write-free.
export function chatDefaultUpgrade(settings) {
  if (!settings || settings.chatDefaultMigrated === true) return null;
  if (settings.showChatControls !== false && settings.chatDefault !== 'off' && !settings.chatDefaultSince) return null;
  return { showChatControls: true, chatDefault: 'on', chatDefaultSince: 0, chatDefaultMigrated: true };
}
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
export function extractHandoffSuspendPayload(result) {
  if (!result || typeof result !== 'object') return null;
  if (result.handoffSuspend === true) {
    return result.handoff && typeof result.handoff === 'object' ? result.handoff : result;
  }
  const text = Array.isArray(result.content)
    ? result.content.find(part => part?.type === 'text' && typeof part.text === 'string')?.text
    : typeof result.text === 'string'
      ? result.text
      : '';
  if (!text || text[0] !== '{') return null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && parsed.handoffSuspend === true) {
      return parsed.handoff && typeof parsed.handoff === 'object' ? parsed.handoff : parsed;
    }
  } catch {}
  return null;
}

const HANDOFF_READ_ONLY_OBSERVE_TOOLS = new Set([
  'snapshot',
  'accessibility_tree',
  'find',
  'element_info',
  'screenshot',
  'ocr',
  'wait_for',
]);
const HANDOFF_READ_ONLY_PASS_TOOLS = new Set(['health', 'tools', 'wait', 'list_windows']);
const HANDOFF_BATCH_READ_ONLY_STEPS = new Set([
  ...HANDOFF_READ_ONLY_OBSERVE_TOOLS,
  ...HANDOFF_READ_ONLY_PASS_TOOLS,
  'expect',
]);

function parseExecArguments(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return {};
}

function classifyResumingVerifyCall(short, args) {
  if (HANDOFF_READ_ONLY_PASS_TOOLS.has(short)) {
    return { allowed: true, verifies: false };
  }
  if (HANDOFF_READ_ONLY_OBSERVE_TOOLS.has(short)) {
    return { allowed: true, verifies: true };
  }
  if (short === 'batch') {
    if (!args || typeof args !== 'object' || args.recipe || args.testCase || !Array.isArray(args.steps) || args.steps.length === 0) {
      return { allowed: false, verifies: false };
    }
    let hasObserve = false;
    for (const step of args.steps) {
      if (!step || typeof step !== 'object') return { allowed: false, verifies: false };
      const stepAction = shortWincuName(step.action ?? step.tool ?? '');
      if (!HANDOFF_BATCH_READ_ONLY_STEPS.has(stepAction)) {
        return { allowed: false, verifies: false };
      }
      if (HANDOFF_READ_ONLY_OBSERVE_TOOLS.has(stepAction) || stepAction === 'expect') {
        hasObserve = true;
      }
    }
    return { allowed: true, verifies: hasObserve };
  }
  return { allowed: false, verifies: false };
}

function parseToolResultJson(result) {
  if (typeof result === 'string') {
    const trimmed = result.trim();
    if (!trimmed || trimmed[0] !== '{') return null;
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  if (!result || typeof result !== 'object') return null;
  const content = Array.isArray(result.content)
    ? result.content
    : (Array.isArray(result.value?.content) ? result.value.content : null);
  const text = content
    ? content.find(part => part?.type === 'text' && typeof part.text === 'string')?.text
    : typeof result.text === 'string'
      ? result.text
      : (typeof result.value?.text === 'string' ? result.value.text : '');
  if (!text || text[0] !== '{') return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function isReadOnlyObservationSuccess(result) {
  if (!result || typeof result !== 'object' || result.isError === true || result.ok === false) return false;
  const parsed = parseToolResultJson(result);
  if (parsed && (parsed.ok === false || (typeof parsed.error === 'string' && parsed.error))) return false;
  return true;
}

function extractExplicitBrowserTab(args) {
  if (!args || typeof args !== 'object') return null;
  if (typeof args.browserTab === 'string' && args.browserTab.trim() && args.browserTab !== 'desktop') {
    return args.browserTab.trim();
  }
  if (typeof args.elementId === 'string') {
    const m = /^(?:web:)?(t[0-9a-z]+):/i.exec(args.elementId.trim());
    if (m) return m[1];
  }
  return null;
}

function extractResultBrowserTab(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  const direct =
    parsed.browserTab ??
    parsed.tab?.key ??
    parsed.tab?.id ??
    parsed.target?.browserTab ??
    null;
  if (typeof direct === 'string' && direct.trim() && direct.trim() !== 'desktop') {
    return direct.trim();
  }
  return null;
}

function normalizeWindowHandle(value) {
  if (value === undefined || value === null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (/^0x[0-9a-f]+$/i.test(raw)) {
    const num = Number.parseInt(raw.slice(2), 16);
    if (Number.isSafeInteger(num)) return String(num);
  }
  if (/^\d+$/.test(raw)) {
    const num = Number.parseInt(raw, 10);
    if (Number.isSafeInteger(num)) return String(num);
  }
  return raw.toLowerCase();
}

function extractWindowHandle(obj) {
  if (!obj || typeof obj !== 'object') return null;
  return normalizeWindowHandle(
    obj.nativeWindowHandle ??
    obj.windowHandle ??
    obj.hwnd ??
    obj.window?.nativeWindowHandle ??
    obj.window?.windowHandle ??
    obj.window?.handle ??
    obj.window?.hwnd ??
    obj.activeWindow?.nativeWindowHandle ??
    obj.activeWindow?.windowHandle ??
    obj.activeWindow?.handle ??
    null
  );
}

function extractNormalizedOrigin(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin.toLowerCase();
  } catch {}
  return null;
}

function extractResultOrigin(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  for (const cand of [parsed.origin, parsed.url, parsed.tab?.origin, parsed.tab?.url, parsed.page?.url]) {
    const o = extractNormalizedOrigin(cand);
    if (o) return o;
  }
  return null;
}

function extractResultUrl(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  for (const cand of [parsed.url, parsed.tab?.url, parsed.page?.url]) {
    if (typeof cand === 'string' && cand.trim()) return cand.trim();
  }
  return null;
}

function extractWindowTitle(obj) {
  if (!obj || typeof obj !== 'object') return null;
  for (const cand of [obj.windowTitle, obj.title, obj.window?.title, obj.window?.name, obj.activeWindow?.title, obj.window]) {
    if (typeof cand === 'string' && cand.trim()) return cand.trim().toLowerCase();
  }
  return null;
}

function extractBrowserKey(obj) {
  if (!obj || typeof obj !== 'object') return null;
  for (const cand of [obj.browserKey, obj.tab?.browserKey, obj.target?.browserKey]) {
    if (typeof cand === 'string' && cand.trim()) return cand.trim().toLowerCase();
  }
  return null;
}

function extractBrowserApp(obj) {
  if (!obj || typeof obj !== 'object') return null;
  for (const cand of [obj.browserApp, obj.browser, obj.tab?.browserApp, obj.tab?.browser, obj.target?.browserApp]) {
    if (typeof cand === 'string' && cand.trim()) return cand.trim().toLowerCase();
  }
  return null;
}

function collectBatchObservationIdentity(short, args, parsed) {
  let tab = null;
  let handle = null;
  let hasDesktopStep = false;
  if (short !== 'batch') return { tab, handle, hasDesktopStep };
  if (Array.isArray(args?.steps)) {
    for (const step of args.steps) {
      const stepAction = shortWincuName(step?.action ?? step?.tool ?? '');
      if (step?.arguments?.browserTab === 'desktop') hasDesktopStep = true;
      if (HANDOFF_READ_ONLY_OBSERVE_TOOLS.has(stepAction) || stepAction === 'expect') {
        const sTab = extractExplicitBrowserTab(step?.arguments);
        if (sTab && !tab) tab = sTab;
        const sHandle = extractWindowHandle(step?.arguments);
        if (sHandle && !handle) handle = sHandle;
      }
    }
  }
  if (Array.isArray(parsed?.results)) {
    for (const item of parsed.results) {
      const iTab = extractResultBrowserTab(item);
      if (iTab && !tab) tab = iTab;
      const iHandle = extractWindowHandle(item);
      if (iHandle && !handle) handle = iHandle;
    }
  }
  return { tab, handle, hasDesktopStep };
}

function extractFailureDiagnosticText(result, parsed, thrownError) {
  const parts = [];
  const push = (val) => {
    if (typeof val === 'string' && val.trim()) parts.push(val.trim());
  };
  if (thrownError) {
    push(thrownError.code);
    push(thrownError.message);
    if (typeof thrownError === 'string') push(thrownError);
  }
  if (result && typeof result === 'object') {
    push(result.code);
    push(result.errorCode);
    if (typeof result.error === 'string') push(result.error);
    else if (result.error && typeof result.error === 'object') {
      push(result.error.code);
      push(result.error.message);
    }
    const content = Array.isArray(result.content)
      ? result.content
      : (Array.isArray(result.value?.content) ? result.value.content : null);
    if (content) {
      for (const part of content) {
        if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
          parts.push(part.text.trim());
        }
      }
    }
    push(result.text);
    push(result.value?.text);
  }
  if (parsed && typeof parsed === 'object') {
    push(parsed.code);
    push(parsed.errorCode);
    push(parsed.v7?.errorCode);
    if (typeof parsed.error === 'string') push(parsed.error);
    else if (parsed.error && typeof parsed.error === 'object') {
      push(parsed.error.code);
      push(parsed.error.message);
    }
    push(parsed.message);
  }
  return parts.join(' | ');
}

function classifyBrowserTargetGoneReason(errText) {
  if (!errText) return null;
  if (/\bBROWSER_TAB_NOT_FOUND\b/i.test(errText)) return 'BROWSER_TAB_NOT_FOUND';
  if (/\bBROWSER_TAB_CLOSED\b/i.test(errText)) return 'BROWSER_TAB_CLOSED';
  if (/\bNo\s+tab\b|\bno\s+open\s+(?:browser|firefox\s+bidi)\s+tab\b|\btab\s+[^\s]+\s+(?:was\s+closed|is\s+closed|not\s+found)\b/i.test(errText)) {
    return 'No tab';
  }
  if (/\bTarget\s+closed\b|\bTARGET_CLOSED\b|\bNo\s+target\s+with\s+given\s+id\b|\bInspected\s+target\s+navigated\s+or\s+closed\b|\bTarget\s+page,\s+context\s+or\s+browser\s+has\s+been\s+closed\b/i.test(errText)) {
    return 'Target closed';
  }
  return null;
}

function classifyDesktopTargetGoneReason(errText) {
  if (!errText) return null;
  if (/\bWINDOW_NOT_FOUND\b/i.test(errText)) return 'WINDOW_NOT_FOUND';
  if (/!\s*IsWindow\b|\bIsWindow\s*(?:===?\s*false|returned\s+false|failed)\b/i.test(errText)) return '!IsWindow';
  if (/\b(?:INVALID_WINDOW_HANDLE|Invalid\s+window\s+handle|HWND_NOT_FOUND|WINDOW_CLOSED)\b/i.test(errText)) {
    return 'WINDOW_NOT_FOUND';
  }
  if (/\b(?:window|hwnd)\b[^.\n]{0,40}\b(?:not\s+found|no\s+longer\s+exists?|does\s+not\s+exist|was\s+closed|is\s+closed|destroyed)\b|\bno\s+(?:matching|such|open)\s+window\b/i.test(errText)) {
    return 'WINDOW_NOT_FOUND';
  }
  return null;
}

export function detectVerifyTargetGoneFailure(recordOrTarget, short, args, result, thrownError = null) {
  if (!recordOrTarget || typeof recordOrTarget !== 'object' || short === 'list_windows') {
    return { gone: false, reason: null, lane: null };
  }
  const { targets, hasPrimary } = resolveHandoffVerifyTargetEntriesLocal(recordOrTarget);
  if (!hasPrimary || !targets.length) return { gone: false, reason: null, lane: null };
  const primary = targets[0];
  const primaryTab = typeof primary.browserTab === 'string' && primary.browserTab.trim() && primary.browserTab.trim() !== 'desktop'
    ? primary.browserTab.trim()
    : null;
  const primaryHandle = normalizeWindowHandle(primary.nativeWindowHandle ?? primary.windowHandle ?? null);
  const primaryOrigin = extractNormalizedOrigin(primary.origin || primary.url || '');
  const primaryUrl = typeof primary.url === 'string' && primary.url.trim() ? primary.url.trim() : null;
  const primaryTitle = typeof (primary.windowTitle || primary.title) === 'string' && String(primary.windowTitle || primary.title).trim()
    ? String(primary.windowTitle || primary.title).trim().toLowerCase()
    : null;

  const explicitTab = extractExplicitBrowserTab(args);
  const argHandle = extractWindowHandle(args);
  let targetedLane = null;

  if (primaryTab) {
    if (short !== 'ocr' && args?.browserTab !== 'desktop') {
      let matchedTab = explicitTab === primaryTab;
      if (!matchedTab && short === 'batch' && Array.isArray(args?.steps)) {
        let sawConflict = false;
        let sawMatch = false;
        for (const step of args.steps) {
          const stepAction = shortWincuName(step?.action ?? step?.tool ?? '');
          if (step?.arguments?.browserTab === 'desktop') { sawConflict = true; break; }
          const stepTab = extractExplicitBrowserTab(step?.arguments);
          if (stepTab && stepTab !== primaryTab) { sawConflict = true; break; }
          if ((HANDOFF_READ_ONLY_OBSERVE_TOOLS.has(stepAction) || stepAction === 'expect') && stepTab === primaryTab) {
            sawMatch = true;
          }
        }
        matchedTab = sawMatch && !sawConflict;
      }
      if (matchedTab) targetedLane = 'browser';
    }
    if (!targetedLane && primaryHandle && !explicitTab && argHandle === primaryHandle) {
      targetedLane = 'desktop';
    }
  } else if (primaryHandle) {
    if (!explicitTab) {
      let matchedHandle = argHandle === primaryHandle;
      if (!matchedHandle && short === 'batch' && Array.isArray(args?.steps)) {
        let sawConflict = false;
        let sawMatch = false;
        for (const step of args.steps) {
          const stepAction = shortWincuName(step?.action ?? step?.tool ?? '');
          const stepHandle = extractWindowHandle(step?.arguments);
          if (stepHandle && stepHandle !== primaryHandle) { sawConflict = true; break; }
          if ((HANDOFF_READ_ONLY_OBSERVE_TOOLS.has(stepAction) || stepAction === 'expect') && stepHandle === primaryHandle) {
            sawMatch = true;
          }
        }
        matchedHandle = sawMatch && !sawConflict;
      }
      if (matchedHandle) targetedLane = 'desktop';
    }
  } else if (primaryOrigin || primaryUrl) {
    if (args?.browserTab !== 'desktop') {
      const argOrigin = extractNormalizedOrigin(args?.origin || args?.url || '');
      const argUrl = typeof args?.url === 'string' && args.url.trim() ? args.url.trim() : null;
      if (
        (primaryOrigin && argOrigin === primaryOrigin) ||
        (primaryUrl && argUrl && (argUrl === primaryUrl || argUrl.startsWith(primaryUrl)))
      ) {
        targetedLane = 'browser';
      }
    }
  } else if (primaryTitle) {
    const argTitle = extractWindowTitle(args);
    if (argTitle && (argTitle === primaryTitle || argTitle.includes(primaryTitle))) {
      targetedLane = 'desktop';
    }
  }

  if (!targetedLane) return { gone: false, reason: null, lane: null };

  const parsed = parseToolResultJson(result);
  const errText = extractFailureDiagnosticText(result, parsed, thrownError);
  const reason = targetedLane === 'browser'
    ? classifyBrowserTargetGoneReason(errText)
    : classifyDesktopTargetGoneReason(errText);
  if (!reason) return { gone: false, reason: null, lane: targetedLane };
  return { gone: true, reason, lane: targetedLane };
}

function matchesUnlockedTargetGoneFallback(primary, short, args, result) {
  if (short === 'list_windows') return false;
  const parsed = parseToolResultJson(result);
  const batchId = collectBatchObservationIdentity(short, args, parsed);
  const obsTab = extractExplicitBrowserTab(args) || extractResultBrowserTab(parsed) || batchId.tab;
  const obsOrigin = extractNormalizedOrigin(args?.origin || args?.url || '') || extractResultOrigin(parsed);
  const obsUrl = (typeof args?.url === 'string' && args.url.trim() ? args.url.trim() : null) || extractResultUrl(parsed);
  const obsHandle = extractWindowHandle(args) || extractWindowHandle(parsed) || batchId.handle;
  const obsTitle = extractWindowTitle(args) || extractWindowTitle(parsed);
  const hasBrowserIdentity =
    short !== 'ocr' &&
    args?.browserTab !== 'desktop' &&
    !batchId.hasDesktopStep &&
    Boolean(obsTab || obsOrigin || obsUrl);
  const hasDesktopIdentity = !obsTab && Boolean(obsHandle || obsTitle);

  const primaryTab = typeof primary?.browserTab === 'string' && primary.browserTab.trim() && primary.browserTab.trim() !== 'desktop'
    ? primary.browserTab.trim()
    : null;
  const primaryHandle = normalizeWindowHandle(primary?.nativeWindowHandle ?? primary?.windowHandle ?? null);
  const primaryOrigin = extractNormalizedOrigin(primary?.origin || primary?.url || '');
  const primaryUrl = typeof primary?.url === 'string' && primary.url.trim() ? primary.url.trim() : null;
  const isBrowserPrimary = Boolean(
    primaryTab ||
    (!primaryHandle && (primaryOrigin || primaryUrl || primary?.surface === 'extension_tab' || primary?.surface === 'browser')),
  );

  if (isBrowserPrimary) {
    if (!hasBrowserIdentity) return false;
    const primaryBrowserKey = extractBrowserKey(primary);
    const obsBrowserKey = extractBrowserKey(args) || extractBrowserKey(parsed);
    if (primaryBrowserKey && obsBrowserKey && obsBrowserKey !== primaryBrowserKey) return false;
    const primaryBrowserApp = extractBrowserApp(primary);
    const obsBrowserApp = extractBrowserApp(args) || extractBrowserApp(parsed);
    if (primaryBrowserApp && obsBrowserApp && obsBrowserApp !== primaryBrowserApp) return false;
    return true;
  }

  return hasDesktopIdentity || hasBrowserIdentity;
}

function matchesSingleHandoffVerifyTarget(
  verifyTarget,
  short,
  args,
  result,
  { requireIdentity = false, allowOwnerHandleFallback = false } = {},
) {
  if (short === 'list_windows') return false;
  if (!verifyTarget || typeof verifyTarget !== 'object') return !requireIdentity;
  const rawTab = typeof verifyTarget.browserTab === 'string' && verifyTarget.browserTab.trim()
    ? verifyTarget.browserTab.trim()
    : (typeof verifyTarget.parentBrowserTab === 'string' && verifyTarget.parentBrowserTab.trim()
      ? verifyTarget.parentBrowserTab.trim()
      : (typeof verifyTarget.openerTabKey === 'string' && verifyTarget.openerTabKey.trim()
        ? verifyTarget.openerTabKey.trim()
        : ''));
  const targetTab = rawTab && rawTab !== 'desktop' ? rawTab : null;
  const targetHandle = normalizeWindowHandle(
    verifyTarget.nativeWindowHandle ??
    verifyTarget.windowHandle ??
    verifyTarget.ownerWindowHandle ??
    verifyTarget.ownerHwnd ??
    null,
  );
  const targetOrigin = extractNormalizedOrigin(verifyTarget.origin || verifyTarget.url || '');
  const targetUrl = typeof verifyTarget.url === 'string' && verifyTarget.url.trim() ? verifyTarget.url.trim() : null;
  const targetTitle = typeof (verifyTarget.windowTitle || verifyTarget.title) === 'string' && String(verifyTarget.windowTitle || verifyTarget.title).trim()
    ? String(verifyTarget.windowTitle || verifyTarget.title).trim().toLowerCase()
    : null;
  const targetBrowserKey = extractBrowserKey(verifyTarget);
  const targetBrowserApp = extractBrowserApp(verifyTarget);

  const hasTargetIdentity = Boolean(
    targetTab || targetHandle || targetOrigin || targetUrl || targetTitle || targetBrowserKey || targetBrowserApp,
  );
  if (!hasTargetIdentity) return !requireIdentity;

  const parsed = parseToolResultJson(result);
  const explicitTab = extractExplicitBrowserTab(args);
  const resultTab = extractResultBrowserTab(parsed);

  const checkHandleMatch = () => {
    if (!targetHandle) return false;
    if (explicitTab || resultTab) return false;
    const argHandle = extractWindowHandle(args);
    if (argHandle && argHandle !== targetHandle) return false;
    const resHandle = extractWindowHandle(parsed);
    if (resHandle && resHandle !== targetHandle) return false;
    let batchConfirmedHandle = false;
    if (short === 'batch' && Array.isArray(args?.steps)) {
      for (const step of args.steps) {
        const stepAction = shortWincuName(step?.action ?? step?.tool ?? '');
        const stepHandle = extractWindowHandle(step?.arguments);
        if (stepHandle && stepHandle !== targetHandle) return false;
        if (
          (HANDOFF_READ_ONLY_OBSERVE_TOOLS.has(stepAction) || stepAction === 'expect') &&
          (stepHandle === targetHandle || argHandle === targetHandle)
        ) {
          batchConfirmedHandle = true;
        }
      }
      if (!batchConfirmedHandle && Array.isArray(parsed?.results)) {
        for (const item of parsed.results) {
          const itemHandle = extractWindowHandle(item);
          if (itemHandle && itemHandle !== targetHandle) return false;
          if (itemHandle === targetHandle) batchConfirmedHandle = true;
        }
      }
    }
    return argHandle === targetHandle || resHandle === targetHandle || batchConfirmedHandle;
  };

  if (targetTab) {
    if (explicitTab && explicitTab !== targetTab) return false;
    if (resultTab && resultTab !== targetTab) return false;

    if (short !== 'ocr' && args?.browserTab !== 'desktop') {
      let batchConfirmedTab = false;
      let batchHasDesktopStep = false;
      if (short === 'batch' && Array.isArray(args?.steps)) {
        for (const step of args.steps) {
          const stepAction = shortWincuName(step?.action ?? step?.tool ?? '');
          if (step?.arguments?.browserTab === 'desktop') {
            batchHasDesktopStep = true;
            break;
          }
          const stepTab = extractExplicitBrowserTab(step?.arguments);
          if (stepTab && stepTab !== targetTab) return false;
          if (
            (HANDOFF_READ_ONLY_OBSERVE_TOOLS.has(stepAction) || stepAction === 'expect') &&
            (stepTab === targetTab || explicitTab === targetTab)
          ) {
            batchConfirmedTab = true;
          }
        }
        if (!batchHasDesktopStep && !batchConfirmedTab && Array.isArray(parsed?.results)) {
          for (const item of parsed.results) {
            const itemTab = extractResultBrowserTab(item);
            if (itemTab && itemTab !== targetTab) return false;
            if (itemTab === targetTab) batchConfirmedTab = true;
          }
        }
      }

      if (!batchHasDesktopStep) {
        if (targetHandle) {
          const argHandle = extractWindowHandle(args);
          if (argHandle && argHandle !== targetHandle) return false;
          const resHandle = extractWindowHandle(parsed);
          if (resHandle && resHandle !== targetHandle) return false;
        }
        if (explicitTab === targetTab || resultTab === targetTab || batchConfirmedTab) {
          return true;
        }
      }
    }

    if (allowOwnerHandleFallback && targetHandle) {
      return checkHandleMatch();
    }
    return false;
  }

  if (targetHandle) {
    return checkHandleMatch();
  }

  if (targetOrigin || targetUrl) {
    if (args?.browserTab === 'desktop') return false;
    const argOrigin = extractNormalizedOrigin(args?.origin || args?.url || '');
    const resOrigin = extractResultOrigin(parsed);
    if (targetOrigin) {
      if (resOrigin && resOrigin !== targetOrigin) return false;
      if (argOrigin && argOrigin !== targetOrigin) return false;
      return resOrigin === targetOrigin || argOrigin === targetOrigin;
    }
    const resUrl = extractResultUrl(parsed);
    const argUrl = typeof args?.url === 'string' && args.url.trim() ? args.url.trim() : null;
    return Boolean(
      (resUrl && (resUrl === targetUrl || resUrl.startsWith(targetUrl))) ||
      (argUrl && (argUrl === targetUrl || argUrl.startsWith(targetUrl))),
    );
  }

  if (targetTitle) {
    const argTitle = extractWindowTitle(args);
    const resTitle = extractWindowTitle(parsed);
    return Boolean(
      (resTitle && (resTitle === targetTitle || resTitle.includes(targetTitle))) ||
      (argTitle && (argTitle === targetTitle || argTitle.includes(targetTitle))),
    );
  }

  if (targetBrowserKey || targetBrowserApp) {
    if (short === 'ocr' || args?.browserTab === 'desktop') return false;
    const hasActiveBrowserObs = Boolean(explicitTab || resultTab || extractResultOrigin(parsed) || extractResultUrl(parsed));
    if (!hasActiveBrowserObs) return false;
    const obsBrowserKey = extractBrowserKey(args) || extractBrowserKey(parsed);
    const obsBrowserApp = extractBrowserApp(args) || extractBrowserApp(parsed);
    if (targetBrowserKey) return obsBrowserKey === targetBrowserKey;
    return obsBrowserApp === targetBrowserApp;
  }

  return false;
}

export function matchHandoffVerifyTarget(recordOrTarget, short, args, result) {
  if (short === 'list_windows') return { matched: false, verifiedVia: null };
  if (!recordOrTarget || typeof recordOrTarget !== 'object') {
    return { matched: true, verifiedVia: 'primary' };
  }
  const isRecord =
    Object.hasOwn(recordOrTarget, 'handoffId') ||
    Object.hasOwn(recordOrTarget, 'verifyTarget') ||
    Object.hasOwn(recordOrTarget, 'where');
  const hasAnyTargetObj =
    !isRecord ||
    (recordOrTarget.verifyTarget && typeof recordOrTarget.verifyTarget === 'object') ||
    (recordOrTarget.where && typeof recordOrTarget.where === 'object') ||
    (recordOrTarget.fallbackVerifyTarget && typeof recordOrTarget.fallbackVerifyTarget === 'object');
  if (!hasAnyTargetObj) {
    return { matched: true, verifiedVia: 'primary' };
  }
  const { targets, hasPrimary } = resolveHandoffVerifyTargetEntriesLocal(recordOrTarget);
  if (!targets.length) {
    return { matched: true, verifiedVia: 'primary' };
  }
  if (
    hasPrimary &&
    matchesSingleHandoffVerifyTarget(targets[0], short, args, result, {
      requireIdentity: false,
      allowOwnerHandleFallback: false,
    })
  ) {
    return { matched: true, verifiedVia: 'primary' };
  }
  const hasExplicitFallback = targets.length > (hasPrimary ? 1 : 0);
  for (let i = hasPrimary ? 1 : 0; i < targets.length; i++) {
    if (
      matchesSingleHandoffVerifyTarget(targets[i], short, args, result, {
        requireIdentity: true,
        allowOwnerHandleFallback: true,
      })
    ) {
      return { matched: true, verifiedVia: 'fallback' };
    }
  }
  if (
    !hasExplicitFallback &&
    recordOrTarget.fallbackVerifyUnlocked === true &&
    recordOrTarget.fallbackVerifyConsumed !== true &&
    matchesUnlockedTargetGoneFallback(hasPrimary ? targets[0] : null, short, args, result)
  ) {
    return { matched: true, verifiedVia: 'target_gone_fallback' };
  }
  return { matched: false, verifiedVia: null };
}

export function matchesHandoffVerifyTarget(verifyTarget, short, args, result) {
  return matchHandoffVerifyTarget(verifyTarget, short, args, result).matched;
}

export function writeHandoffFocusRequest(controlDir, record, meta = {}) {
  if (typeof controlDir !== 'string' || !controlDir) return null;
  const where = record?.where && typeof record.where === 'object'
    ? record.where
    : (record?.verifyTarget && typeof record.verifyTarget === 'object' ? record.verifyTarget : null);
  const payload = {
    requestId: randomUUID(),
    handoffId: typeof record?.handoffId === 'string' ? record.handoffId : null,
    sessionId: typeof record?.sessionId === 'string' ? record.sessionId : null,
    where,
    requestedAt: Date.now(),
    ...(typeof meta?.source === 'string' && meta.source.trim() ? { source: meta.source.trim() } : {}),
  };
  atomicJson(path.join(controlDir, 'handoff-focus.json'), payload);
  return payload;
}

export function classifyWorkflowDraftKind(draft) {
  const kind = typeof draft?.kind === 'string' ? draft.kind : '';
  const surfaces = Array.isArray(draft?.surfaces) ? draft.surfaces : [];
  if (kind === 'mixed_workflow_draft' || (surfaces.includes('browser') && surfaces.includes('desktop'))) {
    return {
      kind: 'mixed_workflow_draft',
      surfaceKind: 'mixed',
      surfaces: ['browser', 'desktop'],
      labelZh: '跨端混合工作流草稿（浏览器 + 桌面）',
      labelEn: 'cross-lane mixed workflow draft (browser + desktop)',
    };
  }
  if (kind === 'desktop_workflow_draft' || surfaces.includes('desktop')) {
    return {
      kind: 'desktop_workflow_draft',
      surfaceKind: 'desktop',
      surfaces: ['desktop'],
      labelZh: '桌面工作流草稿',
      labelEn: 'desktop workflow draft',
    };
  }
  return {
    kind: 'browser_workflow_draft',
    surfaceKind: 'browser',
    surfaces: ['browser'],
    labelZh: '浏览器工作流草稿',
    labelEn: 'browser workflow draft',
  };
}

const SKIP_APP_HINT_WINDOW_CLASSES = new Set(['#32770', 'shell_traywnd', 'shell_secondarytraywnd']);

function formatRecallQueryHintForAppKey(appKey) {
  if (appKey === 'win:wps#et') return 'win:wps#et wps表格';
  if (appKey === 'win:wps#wpp') return 'win:wps#wpp wps演示';
  if (appKey === 'win:wps#wps' || appKey === 'win:wps#wpswriter') return 'win:wps#wps win:wps#wpswriter wps文字';
  return appKey;
}

export function extractActiveAppHint(timeline) {
  const steps = Array.isArray(timeline?.steps) ? timeline.steps : null;
  if (!steps || !steps.length) return { key: '', queryHint: '' };
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;
    const rawClass = String(step.windowClass ?? step.desktopWindow?.windowClass ?? '').trim().toLowerCase();
    const isDesktopLike =
      step.lane === 'desktop' ||
      (!step.origin && Boolean(step.desktopWindow?.processName || step.processName || (typeof step.appKey === 'string' && step.appKey.startsWith('win:'))));
    if (isDesktopLike && rawClass && SKIP_APP_HINT_WINDOW_CLASSES.has(rawClass)) {
      continue;
    }
    if (isDesktopLike) {
      const rawAppKey = typeof step.appKey === 'string' ? step.appKey.trim() : '';
      const rawProc = step.desktopWindow?.processName || step.processName || '';
      const rawTitle = step.windowTitle || step.desktopWindow?.title || step.pageTitle || '';
      const normalizedKey = rawAppKey.startsWith('win:')
        ? (normalizeDesktopAppKeyLocal({
            processName: rawAppKey,
            windowClass: step.windowClass || step.desktopWindow?.windowClass || '',
            windowTitle: rawTitle,
            childProcessName: step.childProcessName || '',
          }) || rawAppKey)
        : (rawProc
          ? normalizeDesktopAppKeyLocal({
              processName: rawProc,
              windowClass: step.windowClass || step.desktopWindow?.windowClass || '',
              windowTitle: rawTitle,
              childProcessName: step.childProcessName || '',
            })
          : '');
      if (normalizedKey) {
        return { key: normalizedKey, queryHint: formatRecallQueryHintForAppKey(normalizedKey) };
      }
      if (rawAppKey) return { key: rawAppKey, queryHint: rawAppKey };
      if (typeof rawTitle === 'string' && rawTitle.trim()) {
        const cleanTitle = rawTitle.trim();
        return { key: cleanTitle, queryHint: cleanTitle };
      }
      continue;
    }
    if (typeof step.origin === 'string' && step.origin.trim()) {
      const origin = step.origin.trim();
      return { key: origin, queryHint: origin };
    }
    if (typeof step.appKey === 'string' && step.appKey.trim()) {
      const appKey = step.appKey.trim();
      return { key: appKey, queryHint: formatRecallQueryHintForAppKey(appKey) };
    }
    if (typeof step.pageTitle === 'string' && step.pageTitle.trim()) {
      const title = step.pageTitle.trim();
      return { key: title, queryHint: title };
    }
  }
  return { key: '', queryHint: '' };
}

function isBrowserOnlyToolArgs(args) {
  if (!args || typeof args !== 'object') return false;
  if (typeof args.browserTab === 'string' && args.browserTab.trim() && args.browserTab.trim() !== 'desktop') {
    return true;
  }
  if (typeof args.elementId === 'string' && /^(?:web:)?(?:t[0-9a-z]+:|b[0-9a-z]+:|page:)/i.test(args.elementId.trim())) {
    return true;
  }
  return false;
}

function argsSpecifyExplicitElementName(args) {
  if (!args || typeof args !== 'object') return false;
  for (const cand of [
    args.elementName,
    args.targetName,
    args.itemName,
    args.name,
    args.target?.text,
    args.target?.name,
  ]) {
    if (typeof cand === 'string' && cand.trim()) return true;
  }
  return false;
}

// list_windows describes many windows. Keep only machine identity for the next
// form-navigation batch, never the titles, and never publish it in the timeline.
function listedFormWindows(result) {
  const data = parseToolResultJson(result);
  const windows = new Map();
  if (data?.ok === false || data?.error || !Array.isArray(data?.windows) || data.windows.length > 256) return windows;
  for (const win of data.windows) {
    const {nativeWindowHandle: hwnd, processId, processName, className} = win ?? {};
    if (!Number.isSafeInteger(hwnd) || hwnd < 1) continue;
    const known = !windows.has(hwnd) && Number.isSafeInteger(processId) && processId > 0
      && typeof processName === 'string' && /^[^\\/:<>"|?*\x00-\x1f]{1,255}\.exe$/i.test(processName)
      && typeof className === 'string' && className.trim() && className.length <= 256
      && !/^(?:#32770|ConsoleWindowClass|CASCADIA_HOSTING_WINDOW_CLASS)$/i.test(className)
      && !win.elevated && !win.isElevated && !win.dialogMeta && !win.isModal
      && win.isEnabled !== false && !win.blockedByModalDialog && !win.modalBlockedBy;
    windows.set(hwnd, known ? {nativeWindowHandle:hwnd, processId, processName, className} : null);
  }
  return windows;
}

function isFormNavigationBatch(args) {
  if (!Number.isSafeInteger(args?.nativeWindowHandle) || args.windowTitle || args.browserTab
      || !Array.isArray(args.steps) || !args.steps.some(step => step?.action === 'keypress')) return false;
  return args.steps.every(step => {
    const a = step?.arguments ?? {};
    if (step?.action === 'expect' || step?.action === 'wait') return true;
    if (step?.action === 'set_value' || step?.action === 'focus') {
      const target = step.target ?? a.target;
      // set_value defaults to typing on unsupported providers. A fresh
      // list can only vouch for direct, plain UI Automation edits here.
      return target?.controlType === 'Edit' && !a.elementId && !a.activate
        && (step.action === 'focus' || (a.fallbackType === false && (a.format ?? 'plain') === 'plain'))
        && (!a.commit || a.commit === 'none');
    }
    return step?.action === 'keypress' && !a.thenKeys && !a.holdMs && Array.isArray(a.keys)
      && a.keys.length === 1 && typeof a.keys[0] === 'string'
      && /^(?:Tab|Home|End|PageUp|PageDown|(?:Arrow)?(?:Up|Down|Left|Right))$/i.test(a.keys[0]);
  });
}

export function extractTargetWindowFromTimeline(timeline, args = {}, options = {}) {
  if (isBrowserOnlyToolArgs(args)) return undefined;
  const steps = Array.isArray(timeline?.steps) ? timeline.steps : null;
  if (!steps || !steps.length) return undefined;

  const requestedHandle = normalizeWindowHandle(args?.nativeWindowHandle ?? args?.windowHandle ?? null);
  const requestedTitle = typeof args?.windowTitle === 'string' && args.windowTitle.trim()
    ? args.windowTitle.trim().toLowerCase()
    : '';
  const requestedElementId = typeof args?.elementId === 'string' && args.elementId.trim()
    ? args.elementId.trim()
    : '';
  const hasExplicitElementName = argsSpecifyExplicitElementName(args);
  const stampTrayIcon = typeof options?.stampTrayIcon === 'function'
    ? options.stampTrayIcon
    : null;

  let matchedStep = null;
  let processName = '';
  let processId = 0;
  let title = '';
  let handle = '';
  let className = '';
  let nativeWindowClass = '';
  let elementName = '';
  let sameObsTrayCandidate = null;

  const readStepDesktop = (step) => {
    const win = step?.desktopWindow && typeof step.desktopWindow === 'object' ? step.desktopWindow : null;
    const proc = String(win?.processName || step?.processName || '').trim();
    const rawPid = Number(win?.processId ?? step?.processId ?? 0);
    const pid = Number.isSafeInteger(rawPid) && rawPid > 0 ? rawPid : 0;
    const winTitle = String(win?.title || step?.windowTitle || (step?.lane === 'desktop' ? (step?.pageTitle || '') : '')).trim();
    const winHandle = String(win?.handle || step?.nativeWindowHandle || '').trim();
    const winClass = String(win?.className || win?.windowClass || step?.windowClass || step?.className || '').trim();
    const nativeWinClass = String(win?.nativeWindowClass || step?.nativeWindowClass || '').trim();
    const isLaunchStep = shortWincuName(step?.tool || step?.action || '') === 'launch_app';
    const elName = !isLaunchStep && typeof step?.elementName === 'string' && step.elementName.trim() ? step.elementName.trim() : '';
    const stepElId = !isLaunchStep
      ? String(step?.elementId || step?.args?.elementId || '').trim()
      : '';
    const rawElPid = Number(step?.elementProcessId ?? 0);
    const elPid = Number.isSafeInteger(rawElPid) && rawElPid > 0 ? rawElPid : 0;
    const elPidConflict = Boolean(step?.elementPidConflict === true || (elPid > 0 && pid > 0 && elPid !== pid));
    const elStructured = !isLaunchStep && !elPidConflict && step?.elementStructured === true && Boolean(stepElId);
    const elClassName = elStructured && typeof step?.elementClassName === 'string' ? step.elementClassName.trim() : '';
    const elAutomationId = elStructured && typeof step?.elementAutomationId === 'string' ? step.elementAutomationId.trim() : '';
    const elControlType = elStructured && typeof step?.elementControlType === 'string' ? step.elementControlType.trim() : '';
    return {
      proc,
      pid,
      winTitle,
      winHandle,
      winClass,
      nativeWinClass,
      elName,
      stepElId,
      elPid,
      elPidConflict,
      elStructured,
      elClassName,
      elAutomationId,
      elControlType,
    };
  };

  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;
    const info = readStepDesktop(step);
    const hasDesktopMeta = Boolean(info.proc || info.winTitle || info.winHandle);
    if (!hasDesktopMeta) continue;
    if (step.lane === 'browser' && !step.desktopWindow && !info.proc && !info.winHandle) continue;

    if (requestedHandle) {
      const stepNormHandle = normalizeWindowHandle(info.winHandle);
      if (!stepNormHandle || stepNormHandle !== requestedHandle) continue;
    } else if (requestedTitle) {
      const lowerWinTitle = info.winTitle.toLowerCase();
      if (!lowerWinTitle || (!lowerWinTitle.includes(requestedTitle) && !requestedTitle.includes(lowerWinTitle))) {
        continue;
      }
    }

    if (!matchedStep) {
      matchedStep = step;
      processName = info.proc;
      processId = info.pid;
      title = info.winTitle;
      handle = info.winHandle;
      className = info.winClass;
      nativeWindowClass = info.nativeWinClass;
      if (!hasExplicitElementName && info.elName) {
        if (!requestedElementId || info.stepElId === requestedElementId) {
          elementName = info.elName;
          // Tray exemption requires complete, conflict-free authoritative metadata
          // from THIS SAME observation step (never backfilled from older steps).
          if (requestedElementId && info.elStructured && !info.elPidConflict && info.winHandle && info.pid > 0 && info.proc && info.nativeWinClass) {
            sameObsTrayCandidate = {
              structured: true,
              elementId: info.stepElId,
              hwnd: info.winHandle,
              processId: info.pid,
              processName: info.proc,
              nativeWindowClass: info.nativeWinClass,
              controlType: info.elControlType,
              className: info.elClassName,
              automationId: info.elAutomationId,
              elementName: info.elName,
            };
          }
        }
      }
      if (processName && title) break;
      continue;
    }

    // Backfill missing processName/title/className from an earlier step for the same window handle
    // (for general display & conservative blocking ONLY; never used to stitch tray exemptions).
    const matchedNorm = normalizeWindowHandle(handle);
    const stepNorm = normalizeWindowHandle(info.winHandle);
    if (matchedNorm && stepNorm && matchedNorm === stepNorm) {
      const pidConflicts = Boolean(processId && info.pid && processId !== info.pid);
      if (!pidConflicts) {
        if (!processName && info.proc) processName = info.proc;
        if (!title && info.winTitle) title = info.winTitle;
        if (!className && info.winClass) className = info.winClass;
      }
      if (processName && title) break;
    }
  }

  if (!matchedStep) return undefined;
  const trayEvidence = (sameObsTrayCandidate && typeof stampTrayIcon === 'function')
    ? stampTrayIcon(sameObsTrayCandidate)
    : null;
  return {
    ...(processName ? { processName } : {}),
    ...(processId ? { processId } : {}),
    ...(title ? { title, windowTitle: title } : {}),
    ...(handle ? { nativeWindowHandle: handle } : {}),
    ...(className ? { className } : {}),
    ...(nativeWindowClass ? { nativeWindowClass } : {}),
    ...(elementName ? { elementName } : {}),
    ...(trayEvidence ? { _wcuTrayIcon: trayEvidence } : {}),
  };
}

function readStateFileSafe(stateFile) {
  if (typeof stateFile !== 'string' || !stateFile) return null;
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function probeDirWritable(dir) {
  if (typeof dir !== 'string' || !dir || !existsSync(dir)) return false;
  const probeFile = path.join(dir, `.wcu-doctor-write-${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(probeFile, '1', { flag: 'wx' });
    rmSync(probeFile, { force: true });
    return true;
  } catch {
    try { rmSync(probeFile, { force: true }); } catch {}
    return false;
  }
}

function checkSecretFileReadable(secretFile) {
  if (typeof secretFile !== 'string' || !secretFile || !existsSync(secretFile)) return null;
  try {
    const data = readFileSync(secretFile);
    return data.length === 32;
  } catch {
    return false;
  }
}

function checkConfigFileReadable(configFile) {
  if (typeof configFile !== 'string' || !configFile || !existsSync(configFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(configFile, 'utf8'));
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
  } catch {
    return false;
  }
}

function countUserTabsSafe(userTabsFile) {
  if (typeof userTabsFile !== 'string' || !userTabsFile || !existsSync(userTabsFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(userTabsFile, 'utf8'));
    if (Array.isArray(parsed)) return parsed.length;
    if (parsed && typeof parsed === 'object') {
      if (Array.isArray(parsed.tabs)) return parsed.tabs.length;
      if (parsed.tabs && typeof parsed.tabs === 'object') return Object.keys(parsed.tabs).length;
    }
    return null;
  } catch {
    return null;
  }
}

export function buildTurnReportAllowedImageDirs({
  controlDir,
  tmpDir = os.tmpdir(),
  dataRoot = pluginDataRoot(),
} = {}) {
  const dirs = [];
  const pushDir = (dir) => {
    if (typeof dir !== 'string' || !dir.trim()) return;
    const resolved = path.resolve(dir);
    if (!dirs.includes(resolved)) dirs.push(resolved);
  };
  pushDir(controlDir);
  if (typeof tmpDir === 'string' && tmpDir.trim()) {
    pushDir(path.join(tmpDir, 'dsh-wcu-browser-screenshots'));
    pushDir(path.join(tmpDir, 'dsh-wcu-isolated-screenshots'));
    pushDir(path.join(tmpDir, 'dsh-wcu-desktop-screenshots'));
  }
  if (typeof dataRoot === 'string' && dataRoot.trim()) {
    pushDir(path.join(dataRoot, 'screenshots'));
  }
  return dirs;
}

export function resolveHostRequestSessionId(request, { findSession } = {}) {
  const candidates = [
    request?.dshSessionId,
    request?.peer?.sessionId,
    request?.peer?.agent?.session?.id,
    request?.auth?.sessionId,
    request?.session?.id,
    request?.sessionId,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  const referer = request?.headers?.referer;
  const host = request?.headers?.host;
  if (typeof referer === 'string' && referer.trim() && typeof host === 'string' && host.trim() && typeof findSession === 'function') {
    try {
      const refUrl = new URL(referer);
      const expectedHost = new URL(`${refUrl.protocol}//${host}`).host;
      if (['http:', 'https:'].includes(refUrl.protocol) && refUrl.host === expectedHost) {
        const fromQuery = refUrl.searchParams.get('sessionId') || refUrl.searchParams.get('session');
        const fromPath = /\/(?:sessions?|chats?)\/([A-Za-z0-9._:-]{1,128})(?:\/|$)/.exec(refUrl.pathname)?.[1];
        let fromHash = '';
        if (refUrl.hash && refUrl.hash.length > 1) {
          const hashBody = refUrl.hash.slice(1);
          const hashQueryIdx = hashBody.indexOf('?');
          if (hashQueryIdx >= 0) {
            const hashParams = new URLSearchParams(hashBody.slice(hashQueryIdx + 1));
            fromHash = hashParams.get('sessionId') || hashParams.get('session') || '';
          }
          if (!fromHash) {
            fromHash = /\/(?:sessions?|chats?)\/([A-Za-z0-9._:-]{1,128})(?:\/|\?|$)/.exec(hashBody)?.[1] || '';
          }
        }
        const candidate = (fromQuery || fromPath || fromHash || '').trim();
        if (candidate && findSession(candidate)) return candidate;
      }
    } catch {}
  }
  return null;
}

const ACTIVE_RECORDING_FILE = 'active-recording.json';
const ACTIVE_RECORDING_MAX_BYTES = 64 * 1024;

export function readActiveRecordingFile(controlDir) {
  if (typeof controlDir !== 'string' || !controlDir.trim()) return null;
  const filePath = path.join(controlDir, ACTIVE_RECORDING_FILE);
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0 || lst.size > ACTIVE_RECORDING_MAX_BYTES) {
      return null;
    }
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (parsed.active === false || parsed.recording === false) return null;
    const state = typeof parsed.state === 'string' ? parsed.state.trim().toLowerCase() : '';
    if (state === 'idle' || state === 'stopped' || state === 'cancelled' || state === 'canceled') return null;
    if (parsed.stoppedAt !== undefined && parsed.stoppedAt !== null && parsed.active !== true) return null;
    if (parsed.recording && typeof parsed.recording === 'object' && !Array.isArray(parsed.recording)) {
      return parsed.recording;
    }
    return Object.keys(parsed).length > 0 ? parsed : null;
  } catch {
    return null;
  }
}

export function createHostWorkflowRoute({
  env = process.env,
  trustedRequest: trust = defaultTrustedRequest,
  controlDir = '',
  getTurnTimeline = null,
  getActiveRecording = null,
  getLocale = null,
  resolveSessionId = resolveHostRequestSessionId,
  onIndexChanged = null,
  ...rest
} = {}) {
  const effectiveGetActiveRecording = typeof getActiveRecording === 'function'
    ? getActiveRecording
    : (controlDir ? () => readActiveRecordingFile(controlDir) : null);
  const inner = createLazyRouteHandler(async () => {
    const { createWorkflowHttpHandler } = await import('./workflow-http.mjs');
    return createWorkflowHttpHandler({
      ...rest,
      env,
      trustedRequest: trust,
      controlDir,
      getTurnTimeline,
      ...(effectiveGetActiveRecording ? { getActiveRecording: effectiveGetActiveRecording } : {}),
      ...(typeof getLocale === 'function' ? { getLocale } : {}),
      resolveSessionId,
      onIndexChanged,
    });
  });
  const MAX_BUFFERED_BYTES = 512 * 1024;
  return async (request, response) => {
    if (String(request?.method ?? '').toUpperCase() !== 'POST') {
      return await inner(request, response);
    }
    if (typeof trust === 'function' && !trust(request)) {
      return await inner(request, response);
    }
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    for await (const chunk of request) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_BUFFERED_BYTES) {
        tooLarge = true;
        break;
      }
      chunks.push(buf);
    }
    if (tooLarge) {
      response.writeHead(413, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ ok: false, error: 'PAYLOAD_TOO_LARGE' }));
      return;
    }
    let forwardBuf = Buffer.concat(chunks);
    const rawText = forwardBuf.toString('utf8').trim();
    if (rawText && rawText[0] === '{') {
      try {
        const parsed = JSON.parse(rawText);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.op === 'draft-from-turn') {
          const trustedSid = typeof resolveSessionId === 'function' ? resolveSessionId(request) : null;
          const normTrusted = typeof trustedSid === 'string' && trustedSid.trim() ? trustedSid.trim() : '';
          const claimedSid = typeof parsed.sessionId === 'string' && parsed.sessionId.trim() ? parsed.sessionId.trim() : '';
          if (normTrusted && claimedSid && claimedSid !== normTrusted) {
            response.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
            response.end(JSON.stringify({ ok: false, error: 'WORKFLOW_SESSION_MISMATCH' }));
            return;
          }
          if (!claimedSid && !Array.isArray(parsed.traceSteps)) {
            let fallbackSid = normTrusted;
            if (!fallbackSid && typeof getTurnTimeline === 'function') {
              try {
                const tl = getTurnTimeline(undefined, parsed.turn) ?? getTurnTimeline(undefined, undefined);
                if (typeof tl?.sessionId === 'string' && tl.sessionId.trim()) {
                  fallbackSid = tl.sessionId.trim();
                }
              } catch {}
            }
            if (fallbackSid) {
              forwardBuf = Buffer.from(JSON.stringify({ ...parsed, sessionId: fallbackSid }), 'utf8');
            }
          }
        }
      } catch {}
    }
    const replayReq = Readable.from(forwardBuf.length ? [forwardBuf] : []);
    replayReq.method = request.method;
    replayReq.url = request.url;
    replayReq.headers = request.headers;
    replayReq.socket = request.socket;
    replayReq.connection = request.connection;
    if (request.dshSessionId !== undefined) replayReq.dshSessionId = request.dshSessionId;
    if (request.peer !== undefined) replayReq.peer = request.peer;
    if (request.auth !== undefined) replayReq.auth = request.auth;
    if (request.session !== undefined) replayReq.session = request.session;
    if (request.sessionId !== undefined) replayReq.sessionId = request.sessionId;
    return await inner(replayReq, response);
  };
}

export function createHostHandoffRoute(
  handoffStore,
  {
    trustedRequest: trust = defaultTrustedRequest,
    resolveSessionId = resolveHostRequestSessionId,
    requireSessionBinding = false,
    onDisablePrivacyCurtain,
    onRollbackPrivacyCurtain,
  } = {},
) {
  const boundHandler = createLazyRouteHandler(async () => {
    const { createHandoffHttpHandler } = await loadHandoffStoreModule();
    return createHandoffHttpHandler(handoffStore, {
      trustedRequest: trust,
      resolveSessionId,
      onDisablePrivacyCurtain,
      onRollbackPrivacyCurtain,
    });
  });
  const compatHandler = createLazyRouteHandler(async () => {
    const { createHandoffHttpHandler } = await loadHandoffStoreModule();
    return createHandoffHttpHandler(handoffStore, {
      trustedRequest: trust,
      onDisablePrivacyCurtain,
      onRollbackPrivacyCurtain,
    });
  });
  return async (request, response) => {
    const resolved = typeof resolveSessionId === 'function' ? resolveSessionId(request) : null;
    const hasResolvedSession = typeof resolved === 'string' && resolved.trim().length > 0;
    if (requireSessionBinding || hasResolvedSession) {
      return await boundHandler(request, response);
    }
    return await compatHandler(request, response);
  };
}

export function createHostTurnReportRoute({
  allowedImageDirs = [],
  outDir = null,
  loadTurnTimeline,
  trustedRequest: trust = defaultTrustedRequest,
  resolveSessionId = resolveHostRequestSessionId,
  getLocale,
  locale,
  ...rest
} = {}) {
  const sessionScope = new AsyncLocalStorage();
  const resolveEffectiveLocale = () => (typeof getLocale === 'function' ? getLocale() : locale);
  const inner = createLazyRouteHandler(async () => {
    const { createTurnReportHttpHandler } = await import('./turn-report.mjs');
    return createTurnReportHttpHandler({
      ...rest,
      allowedImageDirs,
      outDir,
      trustedRequest: trust,
      resolveSessionId,
      getLocale: resolveEffectiveLocale,
      locale: resolveEffectiveLocale(),
      loadTurnData: async ({ sessionId, turn, turnId } = {}) => {
        const trustedSid = sessionScope.getStore() ?? null;
        const requestedSid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null;
        if (trustedSid && requestedSid && requestedSid !== trustedSid) {
          const error = new Error('TURN_REPORT_SESSION_MISMATCH');
          error.statusCode = 403;
          error.code = 'TURN_REPORT_SESSION_MISMATCH';
          throw error;
        }
        const effectiveSid = trustedSid ?? requestedSid;
        if (typeof loadTurnTimeline !== 'function') return null;
        if (!effectiveSid) {
          const wantedTurn = turn ?? turnId;
          const byTurn = wantedTurn !== undefined && wantedTurn !== null && wantedTurn !== ''
            ? await loadTurnTimeline(undefined, wantedTurn)
            : null;
          return byTurn ?? (await loadTurnTimeline(undefined, undefined));
        }
        return await loadTurnTimeline(effectiveSid, turn ?? turnId);
      },
    });
  });
  return async (request, response) => {
    const trustedSid = typeof resolveSessionId === 'function' ? resolveSessionId(request) : null;
    const normalizedSid = typeof trustedSid === 'string' && trustedSid.trim() ? trustedSid.trim() : null;
    try {
      return await sessionScope.run(normalizedSid, () => inner(request, response));
    } catch (error) {
      if (error?.statusCode === 403 && !response.headersSent && !response.destroyed && !response.writableEnded) {
        response.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        response.end(JSON.stringify({ ok: false, error: error.code || 'FORBIDDEN' }));
        return;
      }
      throw error;
    }
  };
}

export function createHostHypervRoute({
  settings,
  reconnect,
  probeBackend,
  setup,
  env,
  onConfigureOutcome,
  onProbeResult,
} = {}) {
  const targetScope = new AsyncLocalStorage();
  const resolveEnv = () => (typeof env === 'function' ? env() : env);
  const targetForBackend = (cfg, backendId) => (
    backendId === 'winrm'
      ? (cfg?.remoteHost ?? '')
      : backendId === 'virtualbox'
        ? (cfg?.virtualboxVm ?? '')
        : backendId === 'hyperv'
          ? (cfg?.hypervVm ?? '')
          : ''
  );
  const inner = createLazyRouteHandler(async () => {
    const { createHypervSetupHandler } = await import('./hyperv-relay.mjs');
    return createHypervSetupHandler({
      settings,
      reconnect,
      ...(typeof onConfigureOutcome === 'function' ? { onConfigureOutcome } : {}),
      setup: typeof setup === 'function'
        ? setup
        : async (target, backendId = 'hyperv') => {
          const { vmBackend } = await import('./vm-backends.mjs');
          const resolvedEnv = resolveEnv();
          return await vmBackend(backendId).configure(target, resolvedEnv);
        },
      probe: async (backendId = 'hyperv') => {
        const queryTarget = targetScope.getStore();
        const cfg = typeof settings === 'function' ? settings() : {};
        const target = typeof queryTarget === 'string' && queryTarget.trim()
          ? queryTarget.trim()
          : String(targetForBackend(cfg, backendId) ?? '').trim();
        const resolvedEnv = resolveEnv();
        if (typeof probeBackend === 'function') {
          const customResult = await probeBackend(backendId, { target, ...(resolvedEnv ? { env: resolvedEnv } : {}) });
          try { onProbeResult?.(backendId, target, customResult); } catch {}
          return customResult;
        }
        const { vmBackend } = await import('./vm-backends.mjs');
        const backend = vmBackend(backendId);
        const result = await backend.probe({ ...(target ? { target } : {}), ...(resolvedEnv ? { env: resolvedEnv } : {}) });
        const payload = { capabilities: backend.capabilities, ...result, backend: result?.backend ?? backendId };
        try { onProbeResult?.(backendId, target, payload); } catch {}
        return payload;
      },
    });
  });
  return async (request, response) => {
    let queryTarget = '';
    if (String(request?.method ?? '').toUpperCase() === 'GET') {
      try {
        queryTarget = new URL(request?.url || HYPERV_ROUTE, 'http://127.0.0.1').searchParams.get('target') ?? '';
      } catch {}
    }
    return await targetScope.run(queryTarget, () => inner(request, response));
  };
}

const ALLOWED_DOCTOR_EXT_HOST_BROWSERS = new Set(['edge', 'chrome', 'brave', 'chromium', 'firefox']);
const ALLOWED_DOCTOR_EXT_HOST_REG_STATES = new Set(['added', 'kept', 'written', 'registered', 'ok', 'skipped', 'missing']);

function sanitizeExtensionHostForDoctor(setupRes) {
  if (!setupRes || typeof setupRes !== 'object' || Array.isArray(setupRes)) return null;
  if (setupRes.nativeHostIssue) return null;
  const fallbackModeRaw = typeof setupRes.fallbackMode === 'string'
    ? setupRes.fallbackMode.trim().toLowerCase()
    : '';
  const fallbackReasonRaw = typeof setupRes.nativeHostFallbackReason === 'string'
    ? setupRes.nativeHostFallbackReason.trim().toLowerCase()
    : '';
  const isConfirmedPolicyFallback = Boolean(
    setupRes.fallbackToNodeHost === true &&
    (fallbackModeRaw === 'node-policy-blocked' || (!fallbackModeRaw && fallbackReasonRaw === 'policy-blocked')),
  );
  if (!isConfirmedPolicyFallback) return null;
  const rawRegs = setupRes.registrations && typeof setupRes.registrations === 'object' && !Array.isArray(setupRes.registrations)
    ? setupRes.registrations
    : null;
  const registrations = {};
  if (rawRegs) {
    for (const [browser, state] of Object.entries(rawRegs)) {
      if (!ALLOWED_DOCTOR_EXT_HOST_BROWSERS.has(browser)) continue;
      if (state === true) {
        registrations[browser] = true;
      } else if (typeof state === 'string' && ALLOWED_DOCTOR_EXT_HOST_REG_STATES.has(state)) {
        registrations[browser] = state;
      }
    }
  }
  return {
    fallbackToNodeHost: true,
    fallbackMode: 'node-policy-blocked',
    ...(Object.keys(registrations).length > 0 ? { registrations } : {}),
  };
}

export function createHostDoctorProbes({
  getDesired,
  getBridgeDiag,
  getConnection,
  getSelectionPending,
  root,
  runtime,
  getExtensionHostResult,
  getExtensionDiagnostics,
  getExtensionHostState,
  getExtensionInProfiles,
  getInstalledBrowsers,
  getExtensionBrowserForPath,
  isGeckoExecutable: isGeckoExecutableOpt,
  localAppData,
  getHandoffSnapshot,
  getHibernationState,
  probeVm,
  vmEnv,
  onVmProbeResult,
  platform = process.platform,
  inWsl = IN_WSL,
} = {}) {
  const EXT_DIAG_MICRO_CACHE_MS = 500;
  const STATE_FILE_MICRO_CACHE_MS = 500;
  const WRITABLE_CACHE_MS = 30 * 1000;
  let extDiagCache = null;
  let stateFileCache = null;
  let writableOkAt = 0;

  const fileStamp = (filePath) => {
    if (typeof filePath !== 'string' || !filePath) return '';
    try {
      const st = statSync(filePath);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return 'missing';
    }
  };
  const readExtDiag = async () => {
    if (!runtime?.browserExtension) return null;
    const setupRes = await Promise.resolve()
      .then(() => getExtensionHostResult?.())
      .catch(() => null);
    const nativeHostIssue = setupRes?.nativeHostIssue ?? null;
    const aclRuleHint = sanitizeAclRuleHint(setupRes?.aclRuleHint, { includeRawSid: false });
    const aclRuleHintKey = aclRuleHint ? JSON.stringify(aclRuleHint) : '';
    const stateFile = runtime.browserExtension.stateFile;
    const stateStamp = fileStamp(stateFile);
    const now = Date.now();
    if (
      extDiagCache &&
      extDiagCache.nativeHostIssue === nativeHostIssue &&
      extDiagCache.aclRuleHintKey === aclRuleHintKey &&
      extDiagCache.stateFile === stateFile &&
      extDiagCache.stateStamp === stateStamp &&
      (now - extDiagCache.at) < EXT_DIAG_MICRO_CACHE_MS
    ) {
      return extDiagCache.value;
    }
    const extDiagFn = typeof getExtensionDiagnostics === 'function'
      ? getExtensionDiagnostics
      : (await loadDiagnosticsModule()).browserExtensionDiagnostics;
    const value = await extDiagFn({
      hostDir: path.dirname(runtime.browserExtension.secretFile),
      stateFile,
      nativeHostIssue: nativeHostIssue ?? undefined,
      aclRuleHint: aclRuleHint ?? undefined,
    });
    extDiagCache = { at: now, nativeHostIssue, aclRuleHintKey, stateFile, stateStamp, value };
    return value;
  };
  const readStateCached = () => {
    const file = runtime?.stateFile;
    if (typeof file !== 'string' || !file) return null;
    const stamp = fileStamp(file);
    const now = Date.now();
    if (
      stateFileCache &&
      stateFileCache.file === file &&
      stateFileCache.stamp === stamp &&
      (now - stateFileCache.at) < STATE_FILE_MICRO_CACHE_MS
    ) {
      return stateFileCache.value;
    }
    const value = readStateFileSafe(file);
    stateFileCache = { at: now, file, stamp, value };
    return value;
  };
  const checkRootWritable = () => {
    if (typeof root !== 'string' || !root || !existsSync(root)) {
      writableOkAt = 0;
      return false;
    }
    const now = Date.now();
    if (writableOkAt > 0 && (now - writableOkAt) < WRITABLE_CACHE_MS) {
      return true;
    }
    const ok = probeDirWritable(root);
    writableOkAt = ok ? now : 0;
    return ok;
  };
  const extractExtConnection = (extDiag) => {
    const connectedBrowsers = Array.isArray(extDiag?.connectedBrowsers)
      ? extDiag.connectedBrowsers
      : (Array.isArray(extDiag?.connected) ? extDiag.connected : []);
    const connected = extDiag?.connected === true || connectedBrowsers.length > 0;
    return { connected, connectedBrowsers };
  };

  return {
    invalidateCache: ({ preserveWritable = false } = {}) => {
      extDiagCache = null;
      stateFileCache = null;
      if (!preserveWritable) writableOkAt = 0;
    },
    desktopBackend: async () => {
      const desired = getDesired();
      const selected = enabledToolsForSettings(desired);
      const configuredTools = selected.length;
      const diag = getBridgeDiag(desired, configuredTools);
      const anyEnabled = desired.computerUseEnabled || desired.browserEnabled;
      const idle = !anyEnabled || !selected.some(name => name !== 'tools');
      const bridgeState = idle && !diag?.startupErrorCode
        ? 'idle'
        : (getConnection() && (diag?.registeredToolCount ?? 0) > 0)
          ? 'connected'
          : (getSelectionPending() > 0 ? 'reconnecting' : 'disconnected');
      const stateInfo = readStateCached();
      const stateLastError = typeof stateInfo?.lastError === 'string'
        ? stateInfo.lastError
        : (typeof stateInfo?.error === 'string' ? stateInfo.error : '');
      const controlDirWritable = Boolean(
        root &&
        runtime?.configFile &&
        existsSync(runtime.configFile) &&
        checkRootWritable(),
      );
      const hibernated = Boolean(getHibernationState?.()?.hibernated);
      const baseFacts = {
        bridgeState,
        registeredTools: diag?.registeredToolCount ?? 0,
        configuredTools,
        controlsDisabled: !anyEnabled,
        browserOnly: !desired.computerUseEnabled && desired.browserEnabled,
        lazyTools: desired.toolPreset === 'lazy',
        controlDirWritable,
        desktopTarget: desired.computerUseEnabled === false ? 'disabled' : desired.desktopTarget,
        inWsl: Boolean(inWsl),
        hibernated,
        ...(stateInfo?.privilege ? { privilege: stateInfo.privilege } : {}),
        ...(typeof stateInfo?.elevated === 'boolean' ? { elevated: stateInfo.elevated } : {}),
        ...(typeof stateInfo?.hasElevatedWindows === 'boolean' ? { hasElevatedWindows: stateInfo.hasElevatedWindows } : {}),
        ...(stateInfo?.lastInterception ? { lastInterception: stateInfo.lastInterception } : {}),
        ...(stateInfo?.smartAppControlBlocked === true ? { smartAppControlBlocked: true } : {}),
        ...(typeof stateInfo?.lastErrorCode === 'string' && stateInfo.lastErrorCode ? { lastErrorCode: stateInfo.lastErrorCode } : {}),
        ...(typeof diag?.startupErrorCode === 'string' && diag.startupErrorCode ? { bridgeStartupErrorCode: diag.startupErrorCode } : {}),
        ...(stateLastError ? { lastError: stateLastError } : {}),
      };

      if (baseFacts.desktopTarget === 'hyperv') {
        const vmBackendId = desired.vmBackend || 'hyperv';
        const vmTarget = vmTargetOf(desired);
        let vmProbe = null;
        let vmProbeError = '';
        try {
          const effectiveProbeVm = typeof probeVm === 'function'
            ? probeVm
            : (await import('./vm-backends.mjs')).probeVmForDoctor;
          const resolvedVmEnv = typeof vmEnv === 'function' ? vmEnv() : vmEnv;
          vmProbe = await effectiveProbeVm({
            backendId: vmBackendId,
            target: vmTarget,
            lastError: stateLastError,
            ...(resolvedVmEnv ? { env: resolvedVmEnv } : {}),
          });
          if (vmProbe && typeof onVmProbeResult === 'function') {
            try { onVmProbeResult(vmBackendId, vmTarget, vmProbe.probe ?? vmProbe); } catch {}
          }
        } catch (error) {
          vmProbeError = String(error?.message ?? error);
        }
        const vmAvailable = Boolean(vmProbe && vmProbe.ok !== false && vmProbe.available === true);
        const vmConfigured = Boolean(vmProbe && vmProbe.ok !== false && vmProbe.vmConfigured === true && vmAvailable);
        const guestLocked = Boolean(
          vmProbe?.guestLocked === true ||
          vmProbe?.guestLockCode === 'WCU_HYPERV_DESKTOP_LOCKED' ||
          stateInfo?.guestLocked === true ||
          stateInfo?.lastErrorCode === 'WCU_HYPERV_DESKTOP_LOCKED' ||
          stateLastError.includes('WCU_HYPERV_DESKTOP_LOCKED'),
        );
        const vmReady = vmConfigured && vmAvailable && !guestLocked;
        const winrmServiceRunning = vmBackendId === 'winrm' && typeof vmProbe?.probe?.details?.serviceRunning === 'boolean'
          ? vmProbe.probe.details.serviceRunning
          : undefined;
        return {
          ...baseFacts,
          vmMode: true,
          vmBackend: vmProbe?.backend || vmBackendId,
          vmTarget,
          vmConfigured,
          vmAvailable,
          guestLocked,
          uiaOk: vmReady && stateInfo?.uiaOk !== false,
          screenshotOk: vmReady && stateInfo?.screenshotOk !== false,
          ...(vmProbe?.reason ? { vmReason: vmProbe.reason } : {}),
          ...(vmProbe?.vmmsStatus ? { vmmsStatus: vmProbe.vmmsStatus } : {}),
          ...(typeof winrmServiceRunning === 'boolean' ? { winrmServiceRunning } : {}),
          ...(typeof vmProbe?.trustedHostMatched === 'boolean' ? { trustedHostMatched: vmProbe.trustedHostMatched } : {}),
          ...(vmProbe?.guestAdditions ? { guestAdditions: vmProbe.guestAdditions } : {}),
          ...(vmProbe?.guestLockState ? { guestLockState: vmProbe.guestLockState } : {}),
          ...(vmProbe?.guestLockCode ? { guestLockCode: vmProbe.guestLockCode } : {}),
          ...(vmProbeError ? { error: vmProbeError } : {}),
        };
      }

      const platformSupported = platform === 'win32' || Boolean(inWsl);
      const bridgeHealthy = bridgeState !== 'disconnected' && bridgeState !== 'error';
      return {
        ...baseFacts,
        vmMode: false,
        uiaOk: platformSupported && bridgeHealthy && stateInfo?.uiaOk !== false,
        screenshotOk: platformSupported && bridgeHealthy && stateInfo?.screenshotOk !== false,
      };
    },
    extensionPipe: async () => {
      const desired = getDesired();
      const vmMode = desired.desktopTarget === 'hyperv';
      if (!desired.browserEnabled || !desired.browserExtension || !runtime?.browserExtension) {
        return { enabled: false, desktopTarget: desired.desktopTarget, vmMode, inWsl: Boolean(inWsl) };
      }
      const extDiag = await readExtDiag();
      const { connected, connectedBrowsers } = extractExtConnection(extDiag);
      const secretFile = runtime.browserExtension.secretFile;
      const configFile = path.join(path.dirname(secretFile), 'host-config.json');
      const diskSecretOk = checkSecretFileReadable(secretFile);
      const diskConfigOk = checkConfigFileReadable(configFile);
      // An unconfigured host may not have files yet. After a connection attempt,
      // missing files need repair just as much as unreadable ones do.
      const waitingForPipe = !connected && extDiag?.hostStatus?.state === 'waiting' && extDiag.hostStatus.stage === 'connect';
      const secretReadable = extDiag?.secretReadable !== false && (diskSecretOk ?? !waitingForPipe);
      const configReadable = extDiag?.configReadable !== false && (diskConfigOk ?? !waitingForPipe);
      const aclRuleHint = sanitizeAclRuleHint(
        extDiag?.aclRuleHint ?? extDiag?.listener?.aclRuleHint,
        { includeRawSid: false },
      );
      let nativeHostRegistered;
      const shouldVerifyRegistration = Boolean(
        !vmMode &&
        !inWsl &&
        !connected &&
        !extDiag?.nativeHostIssue &&
        !['storage_untrusted', 'storage_reparse_point', 'storage_check_failed'].includes(extDiag?.listener?.reason) &&
        (runtime.browserExtension.storageRoot || (typeof getExtensionHostState === 'function' && typeof getInstalledBrowsers === 'function')),
      );
      if (shouldVerifyRegistration) {
        try {
          const extInstallMod = (typeof getExtensionHostState === 'function' && typeof getInstalledBrowsers === 'function')
            ? null
            : await loadBrowserExtensionInstallModule();
          const effHostState = typeof getExtensionHostState === 'function' ? getExtensionHostState : extInstallMod.extensionHostState;
          const installed = typeof getInstalledBrowsers === 'function'
            ? await Promise.resolve(getInstalledBrowsers())
            : await extInstallMod.resolveInstalledBrowsersWithRegisteredFirefox({ inWsl: Boolean(inWsl) });
          const hostState = await effHostState(localAppData !== undefined ? { localAppData } : {});
          const regs = hostState?.registrations && typeof hostState.registrations === 'object' ? hostState.registrations : null;
          let anyReg = null;
          if (Array.isArray(installed) && installed.length > 0 && regs) {
            anyReg = installed.some((b) => regs[b] === true);
            if (!anyReg) nativeHostRegistered = false;
          }
          const hasStorageRootOnDisk = typeof runtime.browserExtension.storageRoot === 'string'
            && Boolean(runtime.browserExtension.storageRoot)
            && existsSync(runtime.browserExtension.storageRoot);
          if (
            nativeHostRegistered !== false &&
            anyReg !== true &&
            hasStorageRootOnDisk &&
            extDiag?.listener?.state === 'listening' &&
            diskConfigOk === null &&
            diskSecretOk === null
          ) {
            nativeHostRegistered = false;
          }
        } catch {}
      }
      return {
        enabled: true,
        desktopTarget: desired.desktopTarget,
        vmMode,
        inWsl: Boolean(inWsl),
        connected,
        connectedBrowsers,
        listener: extDiag?.listener ?? (connected ? { state: 'listening' } : { state: 'starting' }),
        hostStatus: extDiag?.hostStatus ?? {},
        lastHandshakeError: extDiag?.lastHandshakeError ?? {},
        nativeHostIssue: extDiag?.nativeHostIssue ?? null,
        ...(aclRuleHint ? { aclRuleHint } : {}),
        ...(nativeHostRegistered === false ? { nativeHostRegistered: false } : {}),
        secretReadable,
        configReadable,
      };
    },
    extensionConnection: async () => {
      const desired = getDesired();
      const vmMode = desired.desktopTarget === 'hyperv';
      if (!desired.browserEnabled || !desired.browserExtension || !runtime?.browserExtension) {
        return { enabled: false, desktopTarget: desired.desktopTarget, vmMode, inWsl: Boolean(inWsl) };
      }
      const extDiag = await readExtDiag();
      const { connected, connectedBrowsers } = extractExtConnection(extDiag);
      const extInstallMod = await loadBrowserExtensionInstallModule();
      const effExtensionBrowserForPath = typeof getExtensionBrowserForPath === 'function'
        ? getExtensionBrowserForPath
        : extInstallMod.extensionBrowserForPath;
      const effExtensionHostState = typeof getExtensionHostState === 'function'
        ? getExtensionHostState
        : extInstallMod.extensionHostState;
      const effExtensionInProfiles = typeof getExtensionInProfiles === 'function'
        ? getExtensionInProfiles
        : extInstallMod.extensionInProfiles;
      const effIsGeckoExecutable = typeof isGeckoExecutableOpt === 'function'
        ? isGeckoExecutableOpt
        : isGeckoExecutable;
      const isValidLocalExeFile = (executable) => {
        if (typeof executable !== 'string') return false;
        const trimmed = executable.trim();
        if (!trimmed || !/^[a-z]:[\\/]/i.test(trimmed) || !/\.exe$/i.test(trimmed)) return false;
        try { return statSync(trimmed).isFile(); } catch { return false; }
      };
      const customBrowserPath = desired.browserApp === 'custom' ? String(desired.browserPath ?? '').trim() : '';
      const customBrowserId = customBrowserPath
        ? resolveCustomExtensionBrowser(customBrowserPath, { lookup: effExtensionBrowserForPath })
        : null;
      const customExtensionSupported = customBrowserPath ? Boolean(customBrowserId) : undefined;
      const customBrowserIsGecko = customBrowserPath && !customBrowserId && isValidLocalExeFile(customBrowserPath)
        ? Boolean(effIsGeckoExecutable(customBrowserPath))
        : false;

      let hostState = null;
      try {
        hostState = await effExtensionHostState(localAppData !== undefined ? { localAppData } : {});
      } catch {}

      let installedList = [];
      try {
        const found = typeof getInstalledBrowsers === 'function'
          ? await Promise.resolve(getInstalledBrowsers())
          : (vmMode || inWsl
            ? extInstallMod.installedBrowsers()
            : await extInstallMod.resolveInstalledBrowsersWithRegisteredFirefox({ inWsl: Boolean(inWsl) }));
        if (Array.isArray(found)) installedList = found;
      } catch {}
      const browsersToCheck = [...new Set([...installedList, ...(customBrowserId ? [customBrowserId] : [])])];
      const profileResults = await Promise.all(browsersToCheck.map(async (browser) => {
        try {
          const extraUserDataDirs = resolvePortableProfileDirs(browser, {
            settings: desired,
            includeStandard: localAppData === undefined,
            lookup: effExtensionBrowserForPath,
            portableDirsFor: extInstallMod.portableProfileDirsFor,
          });
          const profileOpts = {
            ...(localAppData !== undefined ? { localAppData } : {}),
            ...(extraUserDataDirs.length ? { extraUserDataDirs } : {}),
          };
          const info = await effExtensionInProfiles(browser, profileOpts);
          return [browser, info];
        } catch {
          return [browser, null];
        }
      }));
      const profileMap = Object.fromEntries(profileResults);

      let customProfileRegistered;
      let customProfileExtensionEnabled;
      if (customBrowserPath && customBrowserId) {
        if (hostState?.registrations && Object.hasOwn(hostState.registrations, customBrowserId)) {
          customProfileRegistered = hostState.registrations[customBrowserId] === true;
        } else {
          customProfileRegistered = false;
        }
        let customProf = profileMap[customBrowserId] ?? null;
        // A standard Chrome/Chromium profile cannot establish the state of the selected portable one.
        const selected = resolvePortableProfileDirs(customBrowserId, {
          settings: desired,
          includeStandard: false,
          lookup: effExtensionBrowserForPath,
          portableDirsFor: extInstallMod.portableProfileDirsFor,
        });
        if (selected.length) {
          try {
            customProf = await effExtensionInProfiles(customBrowserId, { extraUserDataDirs: selected, includeDefault: false });
          } catch { customProf = null; }
        }
        if (customProf && customProf.profiles > 0) {
          customProfileExtensionEnabled = customProf.enabled === true;
        }
      }

      let totalProfiles = 0;
      let anyInstalled = connected || Object.keys(hostState?.seen ?? {}).length > 0;
      let anyEnabled = connected;
      let anyProfileDisabled = false;
      for (const [, info] of profileResults) {
        if (!info || typeof info !== 'object') continue;
        if (Number.isSafeInteger(info.profiles) && info.profiles > 0) totalProfiles += info.profiles;
        if (info.installed) anyInstalled = true;
        if (info.enabled) anyEnabled = true;
        if (info.installed && !info.enabled) anyProfileDisabled = true;
      }

      let extensionInstalled;
      let extensionDisabled = false;
      if (connected) {
        extensionInstalled = true;
        extensionDisabled = false;
      } else if (anyProfileDisabled && !anyEnabled) {
        extensionInstalled = true;
        extensionDisabled = true;
      } else if (totalProfiles > 0 && !anyInstalled) {
        extensionInstalled = false;
        extensionDisabled = false;
      } else if (anyInstalled) {
        extensionInstalled = true;
        extensionDisabled = false;
      }

      return {
        enabled: true,
        desktopTarget: desired.desktopTarget,
        vmMode,
        inWsl: Boolean(inWsl),
        connected,
        connectedBrowsers,
        customBrowserPath,
        ...(customExtensionSupported !== undefined ? { customExtensionSupported } : {}),
        ...(customBrowserIsGecko ? { customBrowserEngine: 'gecko' } : {}),
        ...(customProfileRegistered !== undefined ? { customProfileRegistered } : {}),
        ...(customProfileExtensionEnabled !== undefined ? { customProfileExtensionEnabled } : {}),
        ...(extensionInstalled !== undefined ? { extensionInstalled } : {}),
        extensionDisabled,
      };
    },
    targetProbe: async () => {
      const desired = getDesired();
      const vmMode = desired.desktopTarget === 'hyperv';
      const stateInfo = readStateCached();
      const handoffSnap = getHandoffSnapshot?.();
      let activeTabs = 0;
      if (Number.isSafeInteger(stateInfo?.activeTabs) && stateInfo.activeTabs >= 0) {
        activeTabs = stateInfo.activeTabs;
      } else if (!vmMode) {
        const userTabCount = countUserTabsSafe(runtime?.userTabsFile);
        if (Number.isSafeInteger(userTabCount) && userTabCount > 0) {
          activeTabs = userTabCount;
        }
      }
      return {
        desktopTarget: desired.desktopTarget,
        vmMode,
        inWsl: Boolean(inWsl),
        activeTabs,
        ...(Number.isSafeInteger(stateInfo?.authorizedTabCount) && stateInfo.authorizedTabCount >= 0
          ? { authorizedTabCount: stateInfo.authorizedTabCount }
          : {}),
        managedBrowserAlive: stateInfo?.managedBrowserAlive !== false,
        managedBrowserStale: stateInfo?.managedBrowserStale === true,
        ...(stateInfo?.probeTimedOut === true ? { probeTimedOut: true } : {}),
        ...(stateInfo?.protectedPage === true ? { protectedPage: true } : {}),
        ...(typeof stateInfo?.protectedUrlScheme === 'string' ? { protectedUrlScheme: stateInfo.protectedUrlScheme } : {}),
        privacyCurtain: Boolean(handoffSnap?.privacyCurtain),
        signInPolicyPending: Boolean(runtime?.browserSignInPending?.()),
      };
    },
    extensionHost: async () => {
      const desired = getDesired();
      if (
        !desired.browserEnabled ||
        !desired.browserExtension ||
        desired.desktopTarget === 'hyperv' ||
        !runtime?.browserExtension
      ) {
        return null;
      }
      const setupRes = await Promise.resolve()
        .then(() => getExtensionHostResult?.())
        .catch(() => null);
      return sanitizeExtensionHostForDoctor(setupRes);
    },
    hibernation: () => getHibernationState?.(),
  };
}

// 90s MCP tool timeout detachment middleware (v0.7.0 §6.4.1):
// - Pre-call: if a user pause or human handoff is active, suspend right here
//   with ZERO timeout before invoking next().
// - Resuming verify barrier (P1-9): after resume, stay in `resuming_verify` and
//   block all non-read-only/write tools (0 next() calls) until a same-session
//   read-only observation succeeds and clears verification.
// - Post-call: if the MCP tool returned { handoffSuspend: true }, enter
//   handoffStore and await human completion with ZERO timeout. When
//   canSuspendForHuman() returns false (headless / non-interactive runtime with
//   no human approval surface), fail closed immediately without entering
//   handoffStore or awaiting forever.
// - On resume: ALWAYS return buildHandoffResumePayload() and NEVER re-invoke
//   next(), guaranteeing the prior write action is never replayed.
export function createHandoffExecuteMiddleware({
  handoffStore,
  isTargetTool = isWincuTool,
  canSuspendForHuman = () => true,
} = {}) {
  const stoppedResult = () => ({
    isError: true,
    content: [{ type: 'text', text: 'Error: COMPUTER_USE_STOPPED_IN_DSH: Stopped by user during handoff. Do not retry in this turn.' }],
    error: { message: 'COMPUTER_USE_STOPPED_IN_DSH' },
  });
  const resumeResult = (record) => {
    const payload = buildHandoffResumePayloadLocal(record);
    const content = [{ type: 'text', text: JSON.stringify(payload) }];
    return {
      isError: false,
      content,
      value: { content },
      handoffResumed: true,
      resumePayload: payload,
    };
  };
  const interruptedResult = () => ({
    isError: true,
    ok: false,
    code: 'WCU_HANDOFF_INTERRUPTED',
    content: [{ type: 'text', text: 'Error: WCU_HANDOFF_INTERRUPTED: The manual step was not confirmed. Do not repeat the action or continue dependent steps.' }],
    error: { message: 'WCU_HANDOFF_INTERRUPTED', code: 'WCU_HANDOFF_INTERRUPTED' },
  });
  const waitForHandoff = async (record, signal) => {
    const resolution = await handoffStore.awaitResolution(record.handoffId, signal);
    if (resolution?.stopped) return stoppedResult();
    // Replaced requests and ended turns also settle waiters, without a human response.
    if (resolution?.ok !== true) return interruptedResult();
    const latest = handoffStore.getSnapshot();
    if (latest.lastResolved?.handoffId === record.handoffId && latest.lastResolved.resolvedOp === 'stop') return stoppedResult();
    if (latest.epoch !== record.epoch || signal?.aborted) return interruptedResult();
    return resumeResult(resolution.handoff ?? record);
  };
  const verifyRequiredResult = (record) => {
    const payload = {
      ok: false,
      code: 'WCU_HANDOFF_VERIFY_REQUIRED',
      handoffId: typeof record?.handoffId === 'string' ? record.handoffId : null,
      state: 'resuming_verify',
      readOnlyVerifyRequired: true,
      verifyTarget: record?.verifyTarget ?? record?.where ?? null,
      ...(record?.fallbackVerifyTarget ? { fallbackVerifyTarget: record.fallbackVerifyTarget } : {}),
      ...(record?.fallbackVerifyUnlocked === true ? { fallbackVerifyUnlocked: true } : {}),
      ...(typeof record?.fallbackVerifyUnlockReason === 'string' && record.fallbackVerifyUnlockReason
        ? { fallbackVerifyUnlockReason: record.fallbackVerifyUnlockReason }
        : {}),
      nextStepRule: USER_HANDOFF_COMPLETED_RULE,
    };
    return {
      isError: true,
      ok: false,
      code: 'WCU_HANDOFF_VERIFY_REQUIRED',
      nextStepRule: USER_HANDOFF_COMPLETED_RULE,
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      error: { message: 'WCU_HANDOFF_VERIFY_REQUIRED', code: 'WCU_HANDOFF_VERIFY_REQUIRED' },
    };
  };
  const noInteractiveSurfaceResult = (result, suspendPayload) => {
    const envelope = (result && typeof result === 'object' && result.handoffSuspend === true)
      ? result
      : (parseToolResultJson(result) ?? null);
    let handoff = (envelope?.handoff && typeof envelope.handoff === 'object')
      ? envelope.handoff
      : (suspendPayload && typeof suspendPayload === 'object' ? suspendPayload : { reason: 'workflow_handoff_required' });
    if (handoff && Object.hasOwn(handoff, 'handoffSuspend')) {
      const { handoffSuspend: _dropped, ...restHandoff } = handoff;
      handoff = restHandoff;
    }
    const code = (typeof envelope?.code === 'string' && envelope.code)
      ? envelope.code
      : (typeof handoff?.code === 'string' && handoff.code ? handoff.code : 'WORKFLOW_HANDOFF_REQUIRED');
    const rawSourceCode = envelope?.sourceCode ?? handoff?.sourceCode;
    const sourceCode = typeof rawSourceCode === 'string' && rawSourceCode ? rawSourceCode : undefined;
    const rawRiskClass = envelope?.riskClass ?? handoff?.riskClass;
    const riskClass = typeof rawRiskClass === 'string' && rawRiskClass ? rawRiskClass : undefined;
    const privacyCurtain = envelope?.privacyCurtain === true || handoff?.privacyCurtain === true;
    const v7 = (envelope?.v7 && typeof envelope.v7 === 'object')
      ? envelope.v7
      : (handoff?.v7 && typeof handoff.v7 === 'object' ? handoff.v7 : undefined);
    const reason = 'no_interactive_handoff_surface';
    const message = `${code}${sourceCode ? ` (${sourceCode})` : ''}: human handoff/approval is required, but no interactive handoff UI surface is available in this non-interactive environment. The blocked action was not dispatched (0 characters written); do not retry automatically.`;
    const payload = {
      ok: false,
      verification: 'blocked',
      handoffSuspend: false,
      interactiveUiUnavailable: true,
      reason,
      code,
      ...(sourceCode ? { sourceCode } : {}),
      ...(riskClass ? { riskClass } : {}),
      ...(privacyCurtain ? { privacyCurtain: true } : {}),
      error: message,
      handoff,
      ...(v7 ? { v7 } : {}),
    };
    return {
      isError: true,
      ok: false,
      interactiveUiUnavailable: true,
      reason,
      code,
      ...(sourceCode ? { sourceCode } : {}),
      ...(riskClass ? { riskClass } : {}),
      ...(privacyCurtain ? { privacyCurtain: true } : {}),
      handoff,
      ...(v7 ? { v7 } : {}),
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      error: {
        message,
        code,
        ...(sourceCode ? { sourceCode } : {}),
        reason,
      },
    };
  };
  return async (exec, next) => {
    if (!handoffStore || !isTargetTool(exec?.name)) return next();
    const short = shortWincuName(exec.name);
    if (short === 'health' || short === 'tools') return next();
    const sessionId = exec?.agent?.session?.id ?? exec?.agent?.id ?? '';
    const turn = exec?.agent?.phase?.kind === 'running' ? exec.agent.phase.turn : undefined;
    const snap = handoffStore.getSnapshot();
    const current = snap?.current;
    const matchesSession = Boolean(current && (!current.sessionId || !sessionId || current.sessionId === sessionId));

    if (
      current &&
      (snap.state === 'paused_by_user' || snap.state === 'awaiting_human') &&
      matchesSession
    ) {
      return waitForHandoff(current, exec.signal);
    }

    if (current && snap.state === 'resuming_verify' && matchesSession) {
      const args = parseExecArguments(exec?.arguments);
      const classification = classifyResumingVerifyCall(short, args);
      if (!classification.allowed) {
        return verifyRequiredResult(current);
      }
      const sameOwnerSession = !current.sessionId || sessionId === current.sessionId;
      let result;
      try {
        result = await next();
      } catch (err) {
        if (
          classification.verifies &&
          sameOwnerSession &&
          current.fallbackVerifyUnlocked !== true &&
          typeof handoffStore.unlockFallbackVerifyOnTargetGone === 'function'
        ) {
          const gone = detectVerifyTargetGoneFailure(current, short, args, null, err);
          if (gone.gone) {
            try {
              handoffStore.unlockFallbackVerifyOnTargetGone(sessionId || undefined, {
                handoffId: current.handoffId,
                reason: gone.reason,
              });
            } catch {}
          }
        }
        throw err;
      }
      const hasSuspend = Boolean(extractHandoffSuspendPayload(result));
      const obsSucceeded = !hasSuspend && isReadOnlyObservationSuccess(result);
      const verifyMatch =
        classification.verifies &&
        obsSucceeded &&
        sameOwnerSession
          ? matchHandoffVerifyTarget(current, short, args, result)
          : { matched: false, verifiedVia: null };
      if (verifyMatch.matched) {
        try {
          handoffStore.completeVerification(current.handoffId, {
            sessionId: sessionId || undefined,
            verifiedByTool: short,
            ...(verifyMatch.verifiedVia ? { verifiedVia: verifyMatch.verifiedVia } : {}),
          });
        } catch {}
      } else if (
        classification.verifies &&
        !hasSuspend &&
        !obsSucceeded &&
        sameOwnerSession &&
        current.fallbackVerifyUnlocked !== true &&
        typeof handoffStore.unlockFallbackVerifyOnTargetGone === 'function'
      ) {
        const gone = detectVerifyTargetGoneFailure(current, short, args, result, null);
        if (gone.gone) {
          try {
            handoffStore.unlockFallbackVerifyOnTargetGone(sessionId || undefined, {
              handoffId: current.handoffId,
              reason: gone.reason,
            });
          } catch {}
        }
      }
      return result;
    }

    const result = await next();
    const suspendPayload = extractHandoffSuspendPayload(result);
    if (!suspendPayload) return result;
    if (typeof canSuspendForHuman === 'function' && !canSuspendForHuman()) {
      return noInteractiveSurfaceResult(result, suspendPayload);
    }

    const latestSnap = handoffStore.getSnapshot();
    // Another call can open and even finish a handoff while next() is in flight.
    // A late result must never replace the current card or reopen a stopped one.
    if (exec.signal?.aborted) return interruptedResult();
    const active = latestSnap.current;
    if (active) {
      if (latestSnap.state !== 'awaiting_human' || active.handoffId !== suspendPayload.handoffId
          || (active.sessionId ?? '') !== sessionId || (active.turn != null && active.turn !== turn)) return interruptedResult();
      return waitForHandoff(active, exec.signal);
    }
    if (latestSnap.epoch !== snap.epoch ||
        (suspendPayload.handoffId && suspendPayload.handoffId === latestSnap.lastResolved?.handoffId)) return interruptedResult();
    const record = handoffStore.requestHandoff({
      ...suspendPayload,
      sessionId: sessionId || suspendPayload.sessionId || undefined,
      turn: turn ?? suspendPayload.turn,
    });
    return waitForHandoff(record, exec.signal);
  };
}

const WORKING_ANCHOR_SOURCE_KIND = 'plugin:windows-computer-use';
const WORKING_ANCHOR_SOURCE_FORM = 'working-anchor';

function stripQuotedAnchorValues(summary) {
  return String(summary ?? '').replace(/"(?:\\.|[^"\\])*"/g, '""');
}

function hasExactHandoffTag(summary, handoffState) {
  if (!summary || !handoffState) return false;
  const unquoted = stripQuotedAnchorValues(summary);
  const escaped = String(handoffState).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\s)handoff=${escaped}(?=$|\\s|\\|)`).test(unquoted);
}

function isWcuWorkingAnchorMessage(msg) {
  return Boolean(
    msg &&
    typeof msg === 'object' &&
    msg.role === 'user' &&
    msg.source &&
    typeof msg.source === 'object' &&
    msg.source.kind === WORKING_ANCHOR_SOURCE_KIND &&
    msg.source.form === WORKING_ANCHOR_SOURCE_FORM,
  );
}

function parseVisibleWorkingAnchorMessage(msg) {
  if (!isWcuWorkingAnchorMessage(msg)) return null;
  let rawText = '';
  if (typeof msg.content === 'string') {
    rawText = msg.content.trim();
  } else if (
    Array.isArray(msg.content) &&
    msg.content.length > 0 &&
    msg.content.every((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
  ) {
    rawText = msg.content.map((block) => block.text).join('\n').trim();
  } else {
    // Reject non-text or heterogeneous content blocks as non-equivalent.
    return null;
  }
  if (!rawText) return null;
  const lines = rawText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let summary = '';
  let dirty = '';
  let planNudge = '';
  let canonical = true;
  for (const line of lines) {
    if (line.startsWith('[Working Anchor]')) {
      if (summary) canonical = false;
      else summary = line;
    } else if (/^\[(?:UNSAVED|UNCOMMITTED):/.test(line)) {
      if (dirty) canonical = false;
      else dirty = line;
    } else if (line === PLAN_NUDGE_TEXT) {
      if (planNudge) canonical = false;
      else planNudge = line;
    } else {
      canonical = false;
    }
  }
  return { rawText, summary, dirty, planNudge, canonical };
}

function foldSurfaceMessagesFromEvents(events) {
  if (!Array.isArray(events) || events.length === 0) return [];
  const nodes = [];
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!ev || typeof ev !== 'object') continue;
    const type = ev.type;
    if (type !== 'user/message' && type !== 'assistant/message' && type !== 'tool/result') continue;
    const msg = type === 'user/message' ? ev.data : (ev.data?.message ?? ev.data);
    const seq = Number.isSafeInteger(ev.seq) ? ev.seq : i;
    const op = ev.surfaceOp;
    if (op && typeof op === 'object' && op.op === 'replace' && Number.isSafeInteger(op.start) && Number.isSafeInteger(op.end)) {
      const startIdx = nodes.findIndex((n) => n.seq === op.start);
      const endIdx = nodes.findIndex((n) => n.seq === op.end);
      if (startIdx >= 0 && endIdx >= startIdx) {
        nodes.splice(startIdx, endIdx - startIdx + 1, { seq, msg });
      }
    } else if (op === undefined || op === 'append') {
      nodes.push({ seq, msg });
    }
  }
  return nodes.map((n) => n.msg);
}

function findLatestVisibleWorkingAnchor({ session = null, pendingMessages = [], existingMessages = null } = {}) {
  if (Array.isArray(pendingMessages)) {
    for (let i = pendingMessages.length - 1; i >= 0; i--) {
      if (isWcuWorkingAnchorMessage(pendingMessages[i])) {
        return { msg: pendingMessages[i], fromPending: true };
      }
    }
  }
  if (Array.isArray(existingMessages)) {
    for (let i = existingMessages.length - 1; i >= 0; i--) {
      if (isWcuWorkingAnchorMessage(existingMessages[i])) {
        return { msg: existingMessages[i], fromPending: false };
      }
    }
    return null;
  }
  if (!session || typeof session !== 'object') return null;
  try {
    const surfaceNodes = session?.surface?.nodes;
    if (
      Array.isArray(surfaceNodes) &&
      typeof session.eventAt === 'function' &&
      typeof session.deriveEventMessage === 'function'
    ) {
      for (let i = surfaceNodes.length - 1; i >= 0; i--) {
        const ev = session.eventAt(surfaceNodes[i]);
        if (!ev || ev.type !== 'user/message') continue;
        const msg = session.deriveEventMessage(ev);
        if (isWcuWorkingAnchorMessage(msg)) {
          return { msg, fromPending: false };
        }
      }
      return null;
    }
  } catch {}
  try {
    if (typeof session.deriveMessages === 'function') {
      const derived = session.deriveMessages();
      if (Array.isArray(derived)) {
        for (let i = derived.length - 1; i >= 0; i--) {
          if (isWcuWorkingAnchorMessage(derived[i])) {
            return { msg: derived[i], fromPending: false };
          }
        }
        return null;
      }
    }
  } catch {}
  try {
    const rawEvents = typeof session.snapshotEvents === 'function'
      ? session.snapshotEvents()
      : (Array.isArray(session.events) ? session.events : null);
    if (Array.isArray(rawEvents)) {
      const folded = foldSurfaceMessagesFromEvents(rawEvents);
      for (let i = folded.length - 1; i >= 0; i--) {
        if (isWcuWorkingAnchorMessage(folded[i])) {
          return { msg: folded[i], fromPending: false };
        }
      }
    }
  } catch {}
  return null;
}

export function attachWorkingAnchorToDecision(decision, timeline, options = {}) {
  if (!decision || decision.kind !== 'enter') return decision;
  const activeHandoffState = WORKING_ANCHOR_HANDOFF_STATES.has(options?.activeHandoffState)
    ? options.activeHandoffState
    : '';
  const anchor = buildWorkingAnchor(timeline, { ...options, activeHandoffState });
  const dirtyReminder = options?.dirtyReminder !== undefined
    ? String(options.dirtyReminder || '').trim().slice(0, 60)
    : buildDirtyEditReminder(timeline, {
        dirtyLedger: options?.dirtyLedger ?? null,
        sessionId: options?.sessionId ?? '',
        maxChars: 60,
      });
  const planNudgeText = options?.planNudge === true
    ? PLAN_NUDGE_TEXT
    : (typeof options?.planNudge === 'string' ? options.planNudge.trim() : '');
  const rawCompactionAnchor = options?.compactionAnchor;
  const compactionAnchorText = typeof rawCompactionAnchor === 'string'
    ? rawCompactionAnchor.trim()
    : (typeof rawCompactionAnchor?.text === 'string' ? rawCompactionAnchor.text.trim() : '');
  let mergedAnchor = anchor;
  if (compactionAnchorText) {
    if (mergedAnchor) {
      const stripped = compactionAnchorText.replace(/^\[Working Anchor\]\s*/i, '').trim();
      mergedAnchor = stripped ? `${mergedAnchor} | ${stripped}` : mergedAnchor;
    } else {
      mergedAnchor = compactionAnchorText;
    }
  }
  const combinedText = [mergedAnchor, dirtyReminder, planNudgeText].filter(Boolean).join('\n');
  if (!combinedText) return decision;
  const baseMessages = Array.isArray(decision.messages) ? decision.messages : [];
  let prevHit = findLatestVisibleWorkingAnchor({ pendingMessages: baseMessages });
  if (!prevHit) {
    prevHit = typeof options?.getCommittedSurfaceAnchor === 'function'
      ? options.getCommittedSurfaceAnchor()
      : findLatestVisibleWorkingAnchor({
          session: options?.session ?? null,
          existingMessages: Array.isArray(options?.existingMessages) ? options.existingMessages : null,
        });
  }
  if (prevHit) {
    const prev = parseVisibleWorkingAnchorMessage(prevHit.msg);
    const forceHandoff = Boolean(options?.handoffEventUnseen && activeHandoffState);
    const forceDirty = Boolean(options?.dirtyEventUnseen && dirtyReminder);
    if (prev && !forceHandoff && !forceDirty) {
      const planCovered = !planNudgeText || (prevHit.fromPending && prev.rawText.split(/\r?\n/).some((l) => l.trim() === planNudgeText));
      if (prev.rawText === combinedText && planCovered) {
        return decision;
      }
      if (prev.canonical && planCovered) {
        const summaryCovered = !mergedAnchor || prev.summary === mergedAnchor;
        const dirtyCovered = !dirtyReminder || prev.dirty === dirtyReminder;
        if (summaryCovered && dirtyCovered) {
          return decision;
        }
      }
    }
  }
  // Append strictly at the tail with deterministically sorted object keys so the
  // preceding prompt prefix remains 100% pure for KV-cache reuse.
  const anchorMessage = sortObjectKeysDeep({
    content: [{ text: combinedText, type: 'text' }],
    id: randomUUID(),
    role: 'user',
    source: { form: WORKING_ANCHOR_SOURCE_FORM, kind: WORKING_ANCHOR_SOURCE_KIND },
  });
  return { ...decision, messages: [...baseMessages, anchorMessage] };
}

const COMPACTABLE_OBSERVATION_TOOLS = new Set([
  'snapshot',
  'accessibility_tree',
  'ocr',
  'screenshot',
  'list_windows',
  'find',
]);
const COMPACTABLE_ACTION_OUTLINE_TOOLS = new Set([
  'click',
  'set_value',
  'type_text',
  'keypress',
  'scroll',
  'invoke',
  'batch',
]);
const COMPACTABLE_ACTION_MAP = new Map([
  ['snapshot', 'snapshot'],
  ['accessibility_tree', 'accessibility_tree'],
  ['tree', 'accessibility_tree'],
  ['ocr', 'ocr'],
  ['screenshot', 'screenshot'],
  ['list_windows', 'list_windows'],
  ['windows', 'list_windows'],
  ['find', 'find'],
  ['locate', 'find'],
]);
const COMPACTABLE_ACTION_OUTLINE_MAP = new Map([
  ['click', 'click'],
  ['set_value', 'set_value'],
  ['type_text', 'type_text'],
  ['keypress', 'keypress'],
  ['scroll', 'scroll'],
  ['invoke', 'invoke'],
  ['batch', 'batch'],
]);

function normalizeCompactableWincuTool(rawName) {
  if (typeof rawName !== 'string' || !rawName.trim()) return '';
  const trimmed = rawName.trim();
  if (!isWincuTool(trimmed) && !/^windows_computer_use_/.test(trimmed)) return '';
  const short = shortWincuName(trimmed);
  if (COMPACTABLE_OBSERVATION_TOOLS.has(short) || COMPACTABLE_ACTION_OUTLINE_TOOLS.has(short)) {
    return short;
  }
  return '';
}

function resolveAnyWincuShortTool(rawName) {
  if (typeof rawName !== 'string' || !rawName.trim()) return '';
  const trimmed = rawName.trim();
  if (!isWincuTool(trimmed) && !/^windows_computer_use_/.test(trimmed)) return '';
  return shortWincuName(trimmed);
}

function isInlineImageBlock(part) {
  if (!part || typeof part !== 'object') return false;
  if (part.type === 'image' || part.type === 'image_url') return true;
  if (part.type === 'file') {
    const mime = String(part.mediaType ?? part.mimeType ?? '').trim().toLowerCase();
    if (mime.startsWith('image/')) return true;
  }
  return false;
}

function isHostReadImageTool(rawName) {
  if (typeof rawName !== 'string') return false;
  const trimmed = rawName.trim();
  if (!trimmed || /windows_computer_use_/i.test(trimmed)) return false;
  return /^(?:[a-z0-9_.-]+__)?read[_-]?image$/i.test(trimmed);
}

const WINCU_SHOT_NAME_RE = /^(?:windows-computer-use-|wcu-shot-)[a-z0-9._-]+\.(?:png|jpe?g|webp)$/i;
const WINCU_UUID_SHOT_NAME_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(?:png|jpe?g|webp)$/i;
const WINCU_SHOT_DIR_RE = /(?:^|\/)(?:dsh-wcu-(?:browser|isolated|desktop)-screenshots|dsh-computer-use-win\/screenshots|wcu-screenshots)(?:\/|$)/i;
const GENERIC_TEMP_DIR_RE = /(?:^|\/)(?:temp|tmp)(?:\/|$)/i;

function normalizePosixLikePath(rawPath) {
  let s = String(rawPath ?? '').trim();
  if (!s) return '';
  if (/^file:\/\//i.test(s)) {
    try {
      s = decodeURIComponent(s.replace(/^file:\/\/\/?/i, ''));
      if (!/^[a-z]:[\\/]/i.test(s) && !s.startsWith('/')) s = '/' + s;
    } catch {
      return '';
    }
  }
  s = s.replace(/\\+/g, '/');
  const drivePrefix = /^[a-z]:/i.exec(s)?.[0]?.toLowerCase() ?? '';
  const body = drivePrefix ? s.slice(2) : s;
  const normalizedBody = path.posix.normalize(body);
  return drivePrefix ? `${drivePrefix}${normalizedBody.startsWith('/') ? '' : '/'}${normalizedBody}` : normalizedBody;
}

function matchWincuScreenshotPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const raw = rawPath.trim();
  const hasDir = /[\\/]/.test(raw);
  const norm = normalizePosixLikePath(raw);
  if (!norm) return null;
  const lastSlash = norm.lastIndexOf('/');
  const base = lastSlash >= 0 ? norm.slice(lastSlash + 1) : norm;
  const dir = lastSlash >= 0 ? norm.slice(0, lastSlash) : '';
  if (!base || base === '.' || base === '..') return null;

  if (!hasDir) {
    if (raw.includes('..')) return null;
    return WINCU_SHOT_NAME_RE.test(base) ? { basename: base } : null;
  }

  const lowerDir = dir.toLowerCase();
  if (WINCU_SHOT_DIR_RE.test(lowerDir)) {
    if (WINCU_SHOT_NAME_RE.test(base) || WINCU_UUID_SHOT_NAME_RE.test(base)) {
      return { basename: base };
    }
    return null;
  }

  const normTmp = normalizePosixLikePath(os.tmpdir()).replace(/\/+$/, '').toLowerCase();
  const underOsTmp = Boolean(normTmp && (lowerDir === normTmp || lowerDir.startsWith(`${normTmp}/`)));
  const isTempDir = underOsTmp || GENERIC_TEMP_DIR_RE.test(lowerDir);
  if (isTempDir && WINCU_SHOT_NAME_RE.test(base)) {
    return { basename: base };
  }
  return null;
}

function parseLooseToolArgs(rawArgs) {
  if (!rawArgs) return null;
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs;
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      } catch {}
    }
  }
  return null;
}

function extractReadImagePathFromArgs(args) {
  if (!args || typeof args !== 'object') return '';
  for (const key of ['path', 'filePath', 'file_path', 'imagePath', 'image_path', 'file', 'src', 'target']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function formatCompactedWincuScreenshotPlaceholder(basename, maxSummaryChars, imageCount = 1) {
  const cap = Math.max(40, Math.min(1000, Number.isInteger(maxSummaryChars) ? maxSummaryChars : 220));
  const safeBase = collapseInlineText(basename || 'screenshot.png', 96);
  const suffix = imageCount > 1 ? ` (images=${imageCount})` : '';
  const text = `[compacted wincu screenshot: ${safeBase}]${suffix}`;
  return text.length <= cap ? text : text.slice(0, cap);
}

const INLINE_HTTP_URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;
const INLINE_PROTO_REL_URL_RE = /(^|[\s"'(\[:=])(\/\/[^\s"'<>)\]]+)/g;
const INLINE_RELATIVE_URL_QUERY_RE = /(^|[\s"'(\[:=])((?:\.{0,2}\/)[^\s"'<>)\]?#]*)[?#][^\s"'<>)\]]*/g;
const NON_CONFIRMED_OUTCOMES = new Set([
  'unconfirmed',
  'pending',
  'unverified',
  'blocked',
  'failed',
  'rejected',
  'error',
  'timeout',
  'aborted',
  'cancelled',
  'canceled',
  'skipped',
]);
const NON_CONFIRMED_VERIFICATIONS = new Set([
  'unconfirmed',
  'pending',
  'unverified',
  'blocked',
  'rejected',
  'failed',
]);

function sanitizeNarrativeUrl(rawUrl, maxLen = 84) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  const trimmed = rawUrl.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
      // Strictly strip userinfo/credentials, ?query, and #hash -> origin + pathname only.
      const pathname = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
      return collapseInlineText(`${parsed.origin}${pathname}`, maxLen);
    } catch {
      return '';
    }
  }
  if (trimmed.startsWith('//')) {
    try {
      const parsed = new URL(`https:${trimmed}`);
      const pathname = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
      return collapseInlineText(`//${parsed.host}${pathname}`, maxLen);
    } catch {
      return '';
    }
  }
  if (/^\.{0,2}\//.test(trimmed)) {
    const cleanPath = trimmed.split(/[?#]/, 1)[0];
    return cleanPath ? collapseInlineText(cleanPath, maxLen) : '';
  }
  return '';
}

function sanitizeInlineUrls(text) {
  if (typeof text !== 'string' || !text) return '';
  return text
    .replace(INLINE_HTTP_URL_RE, (match) => sanitizeNarrativeUrl(match, 96) || '[url]')
    .replace(INLINE_PROTO_REL_URL_RE, (match, prefix, url) => `${prefix}${sanitizeNarrativeUrl(url, 96) || '[url]'}`)
    .replace(INLINE_RELATIVE_URL_QUERY_RE, '$1$2');
}

function isSensitiveCompactionStep(parsed, callArgs) {
  if (parsed && typeof parsed === 'object') {
    if (
      parsed.sensitive === true ||
      parsed.isPassword === true ||
      parsed.privacyCurtain === true ||
      parsed.redacted === true ||
      parsed.target?.sensitive === true ||
      parsed.target?.isPassword === true ||
      parsed.element?.sensitive === true ||
      parsed.element?.isPassword === true ||
      parsed.v7?.sensitive === true ||
      parsed.v7?.isPassword === true
    ) {
      return true;
    }
    const kind = String(parsed.inputType ?? parsed.controlType ?? parsed.role ?? parsed.target?.inputType ?? parsed.element?.inputType ?? '').trim().toLowerCase();
    if (kind === 'password') return true;
  }
  if (callArgs && typeof callArgs === 'object') {
    if (callArgs.sensitive === true || callArgs.isPassword === true) return true;
    const argKind = String(callArgs.inputType ?? callArgs.controlType ?? '').trim().toLowerCase();
    if (argKind === 'password') return true;
  }
  return false;
}

function classifyCompactionStepStatus(parsed, { isError = false } = {}) {
  const v7Outcome = typeof parsed?.v7?.outcome === 'string' ? parsed.v7.outcome.trim().toLowerCase() : '';
  const topOutcome = typeof parsed?.outcome === 'string' ? parsed.outcome.trim().toLowerCase() : '';
  const rawOutcome = v7Outcome || topOutcome;
  const nonConfirmedOutcome = NON_CONFIRMED_OUTCOMES.has(v7Outcome)
    ? v7Outcome
    : (NON_CONFIRMED_OUTCOMES.has(topOutcome) ? topOutcome : '');
  const verification = typeof (parsed?.verification ?? parsed?.v7?.verification) === 'string'
    ? String(parsed?.verification ?? parsed?.v7?.verification).trim().toLowerCase()
    : '';
  const errorCode = collapseInlineText(
    parsed?.errorCode ?? parsed?.blockedCode ?? parsed?.v7?.errorCode ?? (parsed?.ok === false ? parsed?.code : '') ?? '',
    48,
  );
  const explicitlyUnconfirmed = Boolean(
    NON_CONFIRMED_VERIFICATIONS.has(verification) ||
    parsed?.verified === false ||
    parsed?.confirmed === false ||
    parsed?.v7?.verified === false ||
    parsed?.v7?.confirmed === false,
  );
  const failed = Boolean(
    isError === true ||
    parsed?.isError === true ||
    parsed?.ok === false ||
    verification === 'blocked' ||
    verification === 'rejected' ||
    verification === 'failed' ||
    Boolean(nonConfirmedOutcome) ||
    (errorCode && /^(?:WCU_|ERR_|HANDOFF_|POLICY_|BLOCKED_|ELEMENT_|TIMEOUT)/i.test(errorCode)),
  );
  const confirmed = !failed && !explicitlyUnconfirmed && (
    v7Outcome === 'confirmed' ||
    v7Outcome === 'verified' ||
    v7Outcome === 'ok' ||
    topOutcome === 'confirmed' ||
    topOutcome === 'verified' ||
    topOutcome === 'ok' ||
    (!rawOutcome && parsed?.ok === true)
  );
  const outcomeLabel = (isError === true || parsed?.isError === true)
    ? (nonConfirmedOutcome || (NON_CONFIRMED_VERIFICATIONS.has(verification) ? verification : 'error'))
    : (nonConfirmedOutcome ||
      (NON_CONFIRMED_VERIFICATIONS.has(verification) ? verification : '') ||
      (explicitlyUnconfirmed ? 'unconfirmed' : '') ||
      rawOutcome ||
      (failed ? 'error' : 'ok'));
  return { confirmed, failed, outcomeLabel, errorCode };
}

function extractSanitizedUrlFromResult(parsed, obs, callArgs) {
  for (const cand of [
    parsed?.url,
    parsed?.tab?.url,
    parsed?.page?.url,
    obs?.url,
    obs?.tab?.url,
    obs?.page?.url,
    parsed?.origin,
    parsed?.tab?.origin,
    obs?.origin,
    obs?.tab?.origin,
    callArgs?.url,
  ]) {
    const clean = sanitizeNarrativeUrl(cand, 96);
    if (clean) return clean;
  }
  return '';
}

function extractSafeTargetDescriptor(toolShort, parsed, callArgs, { sensitive = false, maxLen = 48 } = {}) {
  if (sensitive) return '[redacted]';
  const obs = (parsed?.finalObservation && typeof parsed.finalObservation === 'object')
    ? parsed.finalObservation
    : ((parsed?.observation && typeof parsed.observation === 'object') ? parsed.observation : null);
  const labelCand =
    parsed?.target?.label ??
    parsed?.target?.name ??
    parsed?.element?.name ??
    parsed?.fieldLabel ??
    callArgs?.fieldLabel ??
    callArgs?.name ??
    callArgs?.label ??
    parsed?.tab?.title ??
    parsed?.page?.title ??
    parsed?.windowObservation?.title ??
    parsed?.window?.title ??
    parsed?.window?.name ??
    parsed?.windowTitle ??
    parsed?.tree?.name ??
    parsed?.title ??
    obs?.tab?.title ??
    obs?.window?.title ??
    obs?.title ??
    '';
  const cleanLabel = labelCand ? collapseInlineText(sanitizeInlineUrls(String(labelCand)), maxLen) : '';
  if (cleanLabel) return cleanLabel;
  const elemId = collapseInlineText(parsed?.elementId ?? callArgs?.elementId ?? '', 32);
  if (elemId) return elemId;
  const cleanUrl = extractSanitizedUrlFromResult(parsed, obs, callArgs);
  if (cleanUrl) return collapseInlineText(cleanUrl, maxLen);
  if (toolShort === 'batch') {
    const stepCount = Number.isSafeInteger(parsed?.completed)
      ? parsed.completed
      : (Array.isArray(parsed?.results) ? parsed.results.length : (Array.isArray(parsed?.steps) ? parsed.steps.length : null));
    if (stepCount !== null) return `${stepCount} steps`;
  }
  return 'surface';
}

// Deterministic 1-line causal narrative formatter (`<action> <target> -> <outcome>`)
// with strict URL (origin + pathname only) and sensitive-field redaction invariants.
export function formatCausalStepNarrative(toolShort, parsed, { callArgs = null, isError = false, maxChars = 160 } = {}) {
  const cap = Math.max(32, Math.min(500, Number.isInteger(maxChars) ? maxChars : 160));
  const action = collapseInlineText(toolShort || parsed?.action || 'step', 32) || 'step';
  const sensitive = isSensitiveCompactionStep(parsed, callArgs);
  const target = extractSafeTargetDescriptor(action, parsed, callArgs, { sensitive, maxLen: 52 });
  const status = classifyCompactionStepStatus(parsed, { isError });
  const outcomePart = status.errorCode && status.failed
    ? `${status.outcomeLabel} (${status.errorCode})`
    : status.outcomeLabel;
  const targetFormatted = target === '[redacted]' || target === 'surface' || /^https?:\/\//i.test(target)
    ? target
    : JSON.stringify(target);
  const line = `${action} ${targetFormatted} -> ${outcomePart}`;
  return line.length <= cap ? line : line.slice(0, cap);
}

function extractRiskRawText(raw) {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    if (raw.sensitive === true || raw.isPassword === true) return 'sensitive_risk';
    for (const cand of [raw.label, raw.kind, raw.key, raw.code, raw.name, raw.id]) {
      if (typeof cand === 'string' && cand.trim()) return cand;
    }
    return '';
  }
  return '';
}

function sanitizeRiskToken(raw) {
  const rawText = extractRiskRawText(raw);
  if (!rawText) return '';
  const urlSanitized = sanitizeInlineUrls(rawText)
    .replace(/\?[^\s"'<>)\]]*/g, '')
    .replace(/([A-Za-z0-9_./-])#[^\s"'<>)\]]*/g, '$1');
  const cleaned = collapseInlineText(urlSanitized, 48)
    .replace(/[^A-Za-z0-9_.:/@* -]/g, '')
    .trim();
  return cleaned;
}

// Builds a lightweight Working Anchor summary (`confirmedSlots` + `unsettledRisk`)
// strictly from compacted slots at a quantized stride boundary.
// Invariants:
// - Never leaks credentials, `?query`, `#hash`, raw input values, or sensitive labels/keys.
// - Never registers `confirmedSlots` or honors `settleRisks` on unconfirmed/pending/blocked/failed/isError steps.
// - Deterministically sorts all object keys for pure KV-cache serialization stability.
export function buildCompactionWorkingAnchor(compactedSlots, { maxChars = 240, compactionEpoch } = {}) {
  if (!Array.isArray(compactedSlots) || compactedSlots.length === 0) return null;
  const cap = Math.max(60, Math.min(600, Number.isInteger(maxChars) ? maxChars : 240));
  const confirmedSlots = [];
  const explicitRiskSet = new Set();
  const derivedRiskSet = new Set();
  let foldedImageCount = 0;

  for (const slot of compactedSlots) {
    if (!slot || typeof slot !== 'object') continue;
    if (slot.hostReadImage) {
      foldedImageCount += Math.max(1, Number(slot.imageCount) || 1);
      continue;
    }
    if (slot.imageCount > 0 && slot.compactionKind === 'image_only') {
      foldedImageCount += slot.imageCount;
    }
    const parsed = slot.parsed && typeof slot.parsed === 'object' ? slot.parsed : null;
    const callArgs = slot.callArgs && typeof slot.callArgs === 'object' ? slot.callArgs : null;
    const sensitive = isSensitiveCompactionStep(parsed, callArgs);
    const status = classifyCompactionStepStatus(parsed, { isError: slot.isError === true });
    const target = extractSafeTargetDescriptor(slot.tool, parsed, callArgs, { sensitive, maxLen: 40 });
    const obs = (parsed?.finalObservation && typeof parsed.finalObservation === 'object')
      ? parsed.finalObservation
      : ((parsed?.observation && typeof parsed.observation === 'object') ? parsed.observation : null);
    const cleanUrl = sensitive ? '' : extractSanitizedUrlFromResult(parsed, obs, callArgs);

    // Record any explicit risks declared by the step (sanitized).
    const declaredRisks = [];
    if (Array.isArray(parsed?.risks)) declaredRisks.push(...parsed.risks);
    if (Array.isArray(parsed?.unsettledRisk)) declaredRisks.push(...parsed.unsettledRisk);
    else if (typeof parsed?.unsettledRisk === 'string' && parsed.unsettledRisk.trim()) declaredRisks.push(parsed.unsettledRisk);
    else if (parsed?.unsettledRisk && typeof parsed.unsettledRisk === 'object') declaredRisks.push(parsed.unsettledRisk);
    if (typeof parsed?.risk === 'string' && parsed.risk.trim()) declaredRisks.push(parsed.risk);
    else if (parsed?.risk && typeof parsed.risk === 'object') declaredRisks.push(parsed.risk);
    if (parsed?.osDialog && typeof parsed.osDialog === 'object' && parsed.osDialog.closed !== true && parsed.osDialog.active !== false) {
      declaredRisks.push(`os_dialog:${sanitizeRiskToken(parsed.osDialog.kind || 'active') || 'active'}`);
    }
    const winTitle = !sensitive ? String(parsed?.windowObservation?.title ?? parsed?.window?.title ?? '') : '';
    if (winTitle && /(?:^\*|\*\s*(?:-|—|$))/.test(winTitle.trim())) {
      declaredRisks.push('unsaved_window');
    }
    for (const r of declaredRisks) {
      const tok = sensitive ? 'sensitive_risk' : sanitizeRiskToken(r);
      if (tok) explicitRiskSet.add(tok);
    }

    if (status.confirmed === true) {
      // Only genuinely confirmed steps may register confirmedSlots and honor settleRisks.
      const toSettle = [];
      if (Array.isArray(parsed?.settleRisks)) toSettle.push(...parsed.settleRisks);
      else if (typeof parsed?.settleRisks === 'string' && parsed.settleRisks.trim()) toSettle.push(parsed.settleRisks);
      else if (parsed?.settleRisks && typeof parsed.settleRisks === 'object') toSettle.push(parsed.settleRisks);
      for (const s of toSettle) {
        const tok = sanitizeRiskToken(s);
        if (tok) {
          explicitRiskSet.delete(tok);
          derivedRiskSet.delete(tok);
        }
      }
      confirmedSlots.push({
        outcome: status.outcomeLabel,
        target,
        tool: slot.tool,
        ...(cleanUrl && cleanUrl !== target ? { url: cleanUrl } : {}),
      });
    } else {
      // Unconfirmed / pending / blocked / failed / isError steps NEVER register confirmedSlots
      // and NEVER settle prior risks; instead keep/add unsettled risk.
      const riskTag = status.errorCode
        ? `${slot.tool}:${status.errorCode}`
        : `${slot.tool}:${status.outcomeLabel}`;
      const safeTag = sanitizeRiskToken(riskTag);
      if (safeTag) derivedRiskSet.add(safeTag);
    }
  }

  // Keep explicit/structural unsettled risks prioritized so bursts of derived step
  // failures never evict unsettled declared risks (such as unsaved edits or dialogs).
  const unsettledRisk = [
    ...explicitRiskSet,
    ...[...derivedRiskSet].filter((r) => !explicitRiskSet.has(r)),
  ].slice(0, 16);
  const recentConfirmed = confirmedSlots
    .slice(-3)
    .map((entry) => `${entry.tool}(${entry.target === '[redacted]' ? '[redacted]' : collapseInlineText(entry.target, 24)})`)
    .join(',');
  const riskStr = unsettledRisk.length ? unsettledRisk.slice(0, 6).join(',') : 'none';
  const confirmedPart = confirmedSlots.length
    ? `confirmedSlots=${confirmedSlots.length}${recentConfirmed ? `[${recentConfirmed}]` : ''}`
    : 'confirmedSlots=0';
  const imgPart = foldedImageCount > 0 ? ` foldedImages=${foldedImageCount}` : '';
  const hasEpoch = Number.isSafeInteger(compactionEpoch) && compactionEpoch >= 0;
  const epochPart = hasEpoch && compactionEpoch > 0 ? ` epoch=${compactionEpoch}` : '';
  let text = `[Working Anchor] ${confirmedPart} unsettledRisk=${riskStr}${imgPart}${epochPart}`;
  if (text.length > cap) {
    text = `[Working Anchor] confirmedSlots=${confirmedSlots.length} unsettledRisk=${riskStr}${imgPart}${epochPart}`;
  }
  if (text.length > cap) {
    text = text.slice(0, cap - 3) + '...';
  }
  return sortObjectKeysDeep({
    compactedCount: compactedSlots.length,
    ...(hasEpoch ? { compactionEpoch } : {}),
    confirmedSlots,
    foldedImageCount,
    text,
    unsettledRisk,
  });
}

// ============================================================================
// RoleKV Helpers & Compaction Epoch Store
// (RoleKV tier constants, classifyObservationRole, formatEvidenceCompactedDigest,
//  and serializeWorkingAnchorDeterministic are re-exported directly from
//  ./observation-budget.mjs as the single source of truth.)
// ============================================================================

function measureSlotTextChars(rawContent) {
  if (typeof rawContent === 'string') return rawContent.length;
  if (Array.isArray(rawContent)) {
    let total = 0;
    for (const part of rawContent) {
      if (typeof part === 'string') total += part.length;
      else if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
        total += part.text.length;
      }
    }
    return total;
  }
  return 0;
}

// Per-session monotonic compactionEpoch store (syncs stride-6 folds to controlDir/compaction-epoch.json
// so server.mjs's stateHashRegistry never retains dangling back-references across compaction epochs).
export function createCompactionEpochStore({
  maxSessions = 64,
  epochFile = null,
  writeEpochAsync = atomicJsonAsync,
  onEpochAdvance = null,
} = {}) {
  const cap = Math.max(1, Number.isInteger(maxSessions) ? maxSessions : 64);
  const sessions = new Map();
  let globalEpoch = 0;
  let writeChain = Promise.resolve();
  let pendingSnapshot = null;
  let drainingPersist = false;
  let persistGeneration = 0;

  const buildSnapshot = () => {
    const sortedSessions = {};
    for (const sid of [...sessions.keys()].sort()) {
      const entry = sessions.get(sid);
      sortedSessions[sid] = {
        epoch: entry.epoch,
        updatedAt: entry.updatedAt,
      };
    }
    return sortObjectKeysDeep({
      globalEpoch,
      sessions: sortedSessions,
      updatedAt: Date.now(),
      version: 1,
    });
  };

  const scheduleDrain = () => {
    if (drainingPersist || !pendingSnapshot) return;
    drainingPersist = true;
    writeChain = writeChain.then(async () => {
      try {
        while (pendingSnapshot) {
          const body = pendingSnapshot;
          pendingSnapshot = null;
          try {
            await writeEpochAsync(epochFile, body);
          } catch {}
        }
      } finally {
        drainingPersist = false;
        if (pendingSnapshot) scheduleDrain();
      }
    });
  };

  const persist = () => {
    if (!epochFile || typeof writeEpochAsync !== 'function') return;
    pendingSnapshot = buildSnapshot();
    persistGeneration += 1;
    scheduleDrain();
  };

  const flush = async () => {
    while (true) {
      const gen = persistGeneration;
      const chain = writeChain;
      await chain;
      if (!pendingSnapshot && !drainingPersist && gen === persistGeneration && chain === writeChain) {
        return;
      }
    }
  };

  const getEpoch = (sessionId) => {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return globalEpoch;
    return sessions.get(sid)?.epoch ?? 0;
  };

  const recordFold = (sessionId, foldSignature) => {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return { epoch: globalEpoch, advanced: false };
    const existing = sessions.get(sid);
    if (!foldSignature) {
      return { epoch: existing?.epoch ?? 0, advanced: false };
    }
    if (existing && existing.lastFoldSignature === foldSignature) {
      return { epoch: existing.epoch, advanced: false };
    }
    const nextEpoch = (existing?.epoch ?? 0) + 1;
    globalEpoch += 1;
    if (existing) sessions.delete(sid);
    sessions.set(sid, {
      epoch: nextEpoch,
      lastFoldSignature: foldSignature,
      updatedAt: Date.now(),
    });
    while (sessions.size > cap) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined) sessions.delete(oldest);
      else break;
    }
    persist();
    if (typeof onEpochAdvance === 'function') {
      try { onEpochAdvance(sid, nextEpoch, { foldSignature }); } catch {}
    }
    return { epoch: nextEpoch, advanced: true };
  };

  const clear = () => {
    sessions.clear();
    globalEpoch = 0;
    pendingSnapshot = null;
  };

  return {
    getEpoch,
    recordFold,
    getSnapshot: () => (sessions.size > 0 || globalEpoch > 0 ? buildSnapshot() : null),
    flush,
    clear,
  };
}

function countInlineImageBlocks(rawContent) {
  if (!Array.isArray(rawContent)) return 0;
  let count = 0;
  for (const part of rawContent) {
    if (isInlineImageBlock(part)) count++;
  }
  return count;
}

function parseObservationJson(content) {
  const candidates = [];
  if (typeof content === 'string') {
    candidates.push(content);
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') candidates.push(part);
      else if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
        candidates.push(part.text);
      }
    }
  }
  for (const raw of candidates) {
    const s = raw.trim();
    if (!s || s[0] !== '{') continue;
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return null;
}

function inferCompactableToolFromPayload(parsed) {
  if (!parsed || typeof parsed !== 'object') return '';
  const actionKey = String(parsed.action ?? '').trim().toLowerCase();
  const mappedObs = COMPACTABLE_ACTION_MAP.get(actionKey);
  if (mappedObs) {
    const looksLikeWincu = Boolean(
      parsed.v7 ||
      parsed.windowObservation ||
      parsed.pageContentBoundary ||
      parsed.screenshot ||
      parsed.tree ||
      parsed.outline !== undefined ||
      Array.isArray(parsed.lines) ||
      Array.isArray(parsed.windows) ||
      Array.isArray(parsed.tabs) ||
      Array.isArray(parsed.matches) ||
      Array.isArray(parsed.elements) ||
      parsed.budget?.fullResultPath ||
      parsed.ocrScale !== undefined ||
      parsed.imageScale !== undefined,
    );
    return looksLikeWincu ? mappedObs : '';
  }
  const mappedAction = COMPACTABLE_ACTION_OUTLINE_MAP.get(actionKey);
  if (mappedAction) {
    const hasWincuPayload = Boolean(
      parsed.v7 ||
      parsed.pageContentBoundary ||
      parsed.finalObservation ||
      parsed.observation ||
      parsed.outline !== undefined ||
      parsed.tree !== undefined ||
      Array.isArray(parsed.results) ||
      parsed.screenshot ||
      parsed.roiDiffRatio !== undefined ||
      parsed.roi,
    );
    return hasWincuPayload ? mappedAction : '';
  }
  return '';
}

function hasHeavyObservationPayload(toolShort, rawContent, parsed) {
  if (!COMPACTABLE_ACTION_OUTLINE_TOOLS.has(toolShort)) return false;
  if (Array.isArray(rawContent)) {
    let extraTextChars = 0;
    for (let i = 0; i < rawContent.length; i++) {
      const part = rawContent[i];
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'image' || part.type === 'image_url') return true;
      if (part.type === 'text' && typeof part.text === 'string') {
        if (i > 0) extraTextChars += part.text.length;
        else if (part.text.length > 600) {
          if (
            parsed &&
            (parsed.outline !== undefined ||
              parsed.tree !== undefined ||
              parsed.finalObservation !== undefined ||
              parsed.observation !== undefined ||
              Array.isArray(parsed.results) ||
              Array.isArray(parsed.steps) ||
              parsed.screenshot !== undefined ||
              parsed.roi !== undefined ||
              parsed.roiDiffRatio !== undefined)
          ) {
            return true;
          }
        }
      }
    }
    if (extraTextChars > 180) return true;
    return false;
  }
  if (typeof rawContent === 'string' && rawContent.length > 600 && parsed && typeof parsed === 'object') {
    return Boolean(
      parsed.outline !== undefined ||
      parsed.tree !== undefined ||
      parsed.finalObservation !== undefined ||
      parsed.observation !== undefined ||
      Array.isArray(parsed.results) ||
      Array.isArray(parsed.steps) ||
      parsed.screenshot !== undefined ||
      parsed.roi !== undefined ||
      parsed.roiDiffRatio !== undefined,
    );
  }
  return false;
}

function extractCompactRoiTag(parsed) {
  if (!parsed || typeof parsed !== 'object') return '';
  const ratioRaw =
    parsed.roiDiffRatio ??
    parsed.roi?.diffRatio ??
    parsed.diffRatio ??
    parsed.v7?.roiDiffRatio ??
    parsed.screenshot?.roiDiffRatio ??
    parsed.finalObservation?.roiDiffRatio ??
    parsed.observation?.roiDiffRatio;
  const parts = [];
  if (ratioRaw !== undefined && ratioRaw !== null && Number.isFinite(Number(ratioRaw))) {
    const num = Number(ratioRaw);
    const pct = num >= 0 && num <= 1 ? `${(num * 100).toFixed(1)}%` : `${num.toFixed(1)}`;
    parts.push(`roiDiff=${pct}`);
  }
  const roiBox = parsed.roi ?? parsed.screenshot?.roi ?? parsed.finalObservation?.roi;
  if (roiBox && typeof roiBox === 'object') {
    const w = Number(roiBox.width ?? roiBox.w);
    const h = Number(roiBox.height ?? roiBox.h);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      parts.push(`roi=${Math.round(w)}x${Math.round(h)}`);
    }
  }
  return parts.join(' ');
}

function collapseInlineText(raw, maxLen = 64) {
  const clean = String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return maxLen > 3 ? `${clean.slice(0, maxLen - 3)}...` : clean.slice(0, maxLen);
}

function formatCompactedObservationSummary(
  toolShort,
  parsed,
  maxSummaryChars,
  { prefixOverride = '', extraTags = [], callArgs = null, isError = false } = {},
) {
  const cap = Math.max(40, Math.min(1000, Number.isInteger(maxSummaryChars) ? maxSummaryChars : 220));
  const prefix = prefixOverride || `[compacted ${toolShort}]`;
  const sensitive = isSensitiveCompactionStep(parsed, callArgs);
  const status = classifyCompactionStepStatus(parsed, { isError });
  const obs = (parsed?.finalObservation && typeof parsed.finalObservation === 'object')
    ? parsed.finalObservation
    : ((parsed?.observation && typeof parsed.observation === 'object') ? parsed.observation : null);
  const cleanUrl = sensitive ? '' : extractSanitizedUrlFromResult(parsed, obs, callArgs);
  const winRaw = sensitive
    ? ''
    : sanitizeInlineUrls(String(
        parsed?.windowObservation?.title ??
        parsed?.window?.title ??
        parsed?.window?.name ??
        parsed?.windowTitle ??
        parsed?.tree?.name ??
        obs?.window?.title ??
        obs?.window?.name ??
        '',
      ));
  const titleRaw = sensitive
    ? ''
    : sanitizeInlineUrls(String(
        parsed?.tab?.title ??
        parsed?.page?.title ??
        parsed?.title ??
        obs?.tab?.title ??
        obs?.title ??
        (!cleanUrl ? '' : winRaw) ??
        '',
      ));
  const targetLabel = sensitive
    ? '[redacted]'
    : (titleRaw || winRaw || (!cleanUrl ? extractSafeTargetDescriptor(toolShort, parsed, callArgs, { sensitive: false, maxLen: 44 }) : ''));
  const spilledPath = sensitive
    ? ''
    : collapseInlineText(
        parsed?.budget?.fullResultPath ??
        parsed?.fullResultPath ??
        obs?.budget?.fullResultPath ??
        '',
        120,
      );
  const roiTag = extractCompactRoiTag(parsed);
  const countTags = [...extraTags];
  if (toolShort === 'list_windows') {
    if (Array.isArray(parsed?.windows)) countTags.push(`wins=${parsed.windows.length}`);
    if (Array.isArray(parsed?.tabs)) countTags.push(`tabs=${parsed.tabs.length}`);
  } else if (toolShort === 'find') {
    const matchCount = Array.isArray(parsed?.matches)
      ? parsed.matches.length
      : (Array.isArray(parsed?.elements) ? parsed.elements.length : null);
    if (matchCount !== null) countTags.push(`matches=${matchCount}`);
  } else if (toolShort === 'batch') {
    const stepCount = Number.isSafeInteger(parsed?.completed)
      ? parsed.completed
      : (Array.isArray(parsed?.results) ? parsed.results.length : (Array.isArray(parsed?.steps) ? parsed.steps.length : null));
    if (stepCount !== null) countTags.push(`steps=${stepCount}`);
  }
  const outcomeToken = status.errorCode && status.failed
    ? `v7=${status.outcomeLabel}(${status.errorCode})`
    : `v7=${status.outcomeLabel}`;

  const assemble = ({ originLen = 56, targetLen = 44, pathLen = 96, includeRoi = true } = {}) => {
    const parts = [prefix, toolShort];
    if (sensitive) {
      parts.push('[redacted]');
    } else {
      const safeTarget = targetLabel && targetLen > 0 ? collapseInlineText(targetLabel, targetLen) : '';
      const safeOrigin = cleanUrl ? collapseInlineText(cleanUrl, originLen) : '';
      if (safeTarget) parts.push(JSON.stringify(safeTarget));
      if (safeOrigin) parts.push(`origin=${safeOrigin}`);
      else if (!safeTarget && winRaw) parts.push(JSON.stringify(collapseInlineText(winRaw, Math.max(12, targetLen))));
    }
    if (countTags.length) parts.push(...countTags);
    if (includeRoi && roiTag) parts.push(roiTag);
    parts.push('->', outcomeToken);
    if (spilledPath && pathLen > 0) {
      parts.push(`fullResultPath=${collapseInlineText(spilledPath, pathLen)}`);
    }
    return parts.join(' ');
  };

  let out = assemble();
  if (out.length <= cap) return out;
  out = assemble({ originLen: 44, targetLen: 30, pathLen: 80 });
  if (out.length <= cap) return out;
  out = assemble({ originLen: 36, targetLen: 22, pathLen: 72 });
  if (out.length <= cap) return out;
  out = assemble({ originLen: 28, targetLen: 16, pathLen: Math.max(0, cap - 76) });
  if (out.length <= cap) return out;
  out = assemble({ originLen: 20, targetLen: 12, pathLen: 0, includeRoi: true });
  if (out.length <= cap) return out;
  return out.slice(0, cap);
}

function formatCompactedImagePlaceholder(toolShort, parsed, maxSummaryChars, imageCount = 1, { callArgs = null, isError = false } = {}) {
  const extraTags = imageCount > 1 ? [`images=${imageCount}`] : [];
  return formatCompactedObservationSummary(toolShort, parsed, maxSummaryChars, {
    prefixOverride: `[compacted image: ${toolShort}]`,
    extraTags,
    callArgs,
    isError,
  });
}

function buildCompactedImageParts(rawContent, placeholder) {
  if (!Array.isArray(rawContent)) return placeholder;
  const out = [];
  let inserted = false;
  for (const part of rawContent) {
    if (isInlineImageBlock(part)) {
      if (!inserted) {
        out.push({ type: 'text', text: placeholder });
        inserted = true;
      }
      continue;
    }
    out.push(part);
  }
  return out.length ? out : [{ type: 'text', text: placeholder }];
}

function buildCompactedActionOutlineParts(toolShort, rawContent, parsed, cap, { callArgs = null, isError = false } = {}) {
  const summary = formatCompactedObservationSummary(toolShort, parsed, cap, { callArgs, isError });
  if (!Array.isArray(rawContent)) return summary;
  const first = rawContent[0];
  if (
    first &&
    typeof first === 'object' &&
    first.type === 'text' &&
    typeof first.text === 'string' &&
    first.text.length <= 320 &&
    !isSensitiveCompactionStep(parsed, callArgs) &&
    !(parsed && (parsed.outline !== undefined || parsed.tree !== undefined || parsed.finalObservation !== undefined || Array.isArray(parsed.results)))
  ) {
    return [first, { type: 'text', text: summary }];
  }
  return [{ type: 'text', text: summary }];
}

function computeQuantizedBoundary(total, keep, stride) {
  const excess = Math.max(0, total - keep);
  if (excess === 0) return 0;
  if (stride <= 1) return excess;
  // Phase-aligned stride quantization: triggers once `firstBatch` excess items
  // accumulate (e.g. keep=3 -> compact 3 at total=6), then advances strictly
  // in fixed `stride` increments (3 -> 9 -> 15 -> ...) so the KV-cache prefix
  // stays byte-identical across `stride` consecutive steps.
  const firstBatch = keep > 0 && keep < stride ? keep : stride;
  if (excess < firstBatch) return 0;
  return firstBatch + Math.floor((excess - firstBatch) / stride) * stride;
}

// Non-destructive KV-cache-friendly RoleKV 3-tier stride-quantized observation
// compaction + decoupled image-history folding (universal local clear_tool_uses):
// - Advances ALL folding strictly on quantized `stride` boundaries (default 6)
//   so the prompt prefix remains byte-identical across `stride` consecutive steps
//   instead of busting KV-cache mid-window (`<= ceil(steps/6)` prefix mutations).
// - RoleKV 3-tier policies:
//   * `TIER_EPHEMERAL_NAV` & `TIER_ACTION_TRACE`: `keepRecent = 3`, compacted to
//     `<= 220 chars` deterministic causal line (`<action> <target> -> <outcome>`).
//   * `TIER_EVIDENCE` (`viewMode:"content"`, `contentMarkdown`, `structuredExcerpt`,
//     non-empty `ocr.lines`, `find` with matches, `downloads`/`$artifact:`/`$snippet:`,
//     `validationErrors`, `isError`): dedicated retention window `keepEvidence = 6`
//     (single slot cap `<= 4000 chars`, total evidence pool cap `<= 12000 chars`);
//     when folded beyond `keepEvidence` or caps, folds via `formatEvidenceCompactedDigest`
//     (`<= 560 chars`, strictly redacting sensitive steps & stripping URL secrets).
// - Increments per-session `compactionEpoch` only when a stride-6 fold advances.
// - Includes both inline wincu tool images AND host `read_image` tool results
//   referencing wincu's temporary screenshots (`windows-computer-use-*.png`,
//   `wcu-shot-*.png`, or plugin screenshot dir) in the exact same quantized
//   `stride = 6` folding schedule (never touching user/project images).
// - Honest stride-6 image retention tradeoff: `keepRecentImages = 1` converges
//   history to 1 full-resolution image AT each quantized `stride = 6` boundary
//   (e.g., steps 6, 12, 18), while intermediate steps inside a window (e.g.,
//   steps 6–11) hold up to `stride` (6) single-image turns before folding at
//   the next boundary so the KV-cache prefix remains byte-identical.
export function compactHistoricalObservationsWithAnchor(
  messages,
  {
    keepRecent = 3,
    keepEvidence = 6,
    maxEvidenceSlotChars = 4000,
    maxEvidencePoolChars = 12000,
    maxEvidenceDigestChars = EVIDENCE_DIGEST_MAX_CHARS,
    keepRecentActionOutlines = 2,
    keepRecentImages = 1,
    stride = 6,
    maxSummaryChars = 220,
    sessionId = '',
    workingAnchorStore = null,
    compactionEpochStore = null,
    onCompactionAnchor = null,
    onCompactionEpoch = null,
  } = {},
) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  const readCurrentEpoch = () => {
    if (!sid || !compactionEpochStore) return 0;
    if (typeof compactionEpochStore.getEpoch === 'function') return compactionEpochStore.getEpoch(sid);
    if (typeof compactionEpochStore.get === 'function') {
      const entry = compactionEpochStore.get(sid);
      return Number.isSafeInteger(entry?.epoch) ? entry.epoch : (Number.isSafeInteger(entry) ? entry : 0);
    }
    return 0;
  };
  if (!Array.isArray(messages)) return { messages: [], anchor: null, compactionEpoch: readCurrentEpoch(), epochAdvanced: false };
  if (messages.length === 0) return { messages: [], anchor: null, compactionEpoch: readCurrentEpoch(), epochAdvanced: false };
  const keep = Math.max(0, Number.isInteger(keepRecent) ? keepRecent : 3);
  const keepEv = Math.max(0, Number.isInteger(keepEvidence) ? keepEvidence : 6);
  const maxEvSlot = Math.max(256, Number.isInteger(maxEvidenceSlotChars) ? maxEvidenceSlotChars : 4000);
  const maxEvPool = Math.max(maxEvSlot, Number.isInteger(maxEvidencePoolChars) ? maxEvidencePoolChars : 12000);
  const maxEvDigest = Math.max(64, Number.isInteger(maxEvidenceDigestChars) ? maxEvidenceDigestChars : EVIDENCE_DIGEST_MAX_CHARS);
  const keepAction = Math.max(0, Number.isInteger(keepRecentActionOutlines) ? keepRecentActionOutlines : 2);
  const keepImages = Math.max(0, Number.isInteger(keepRecentImages) ? keepRecentImages : 1);
  const quantStride = Math.max(1, Number.isInteger(stride) ? stride : 6);
  const cap = Math.max(40, Number.isInteger(maxSummaryChars) ? maxSummaryChars : 220);

  // Map toolCallId / tool_use_id -> wincu short tool name, call args, and
  // host `read_image` target file paths from assistant tool calls.
  const callIdToTool = new Map();
  const callIdToAnyWincu = new Map();
  const callIdToCallArgs = new Map();
  const callIdToReadImagePath = new Map();
  const recordToolCall = (id, rawName, rawArgs) => {
    if (typeof id !== 'string' || !id.trim()) return;
    const key = id.trim();
    const parsedArgs = parseLooseToolArgs(rawArgs);
    if (parsedArgs) callIdToCallArgs.set(key, parsedArgs);
    if (isHostReadImageTool(rawName)) {
      const imgPath = extractReadImagePathFromArgs(parsedArgs);
      if (imgPath) callIdToReadImagePath.set(key, imgPath);
      return;
    }
    const anyShort = resolveAnyWincuShortTool(rawName);
    if (anyShort) callIdToAnyWincu.set(key, anyShort);
    const short = normalizeCompactableWincuTool(rawName);
    if (short) callIdToTool.set(key, short);
  };

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        recordToolCall(
          tc?.id ?? tc?.toolCallId,
          tc?.function?.name ?? tc?.name ?? tc?.toolName,
          tc?.function?.arguments ?? tc?.arguments ?? tc?.args ?? tc?.input,
        );
      }
    }
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'tool-call' || block.type === 'tool_use' || block.type === 'function_call') {
          recordToolCall(
            block.toolCallId ?? block.id ?? block.call_id,
            block.toolName ?? block.name,
            block.args ?? block.input ?? block.arguments,
          );
        }
      }
    }
  }

  // Locate primary observation slots, heavy action-outline slots, and inline image slots
  // (including host `read_image` tool results pointing to wincu temp screenshots).
  const obsSlots = [];
  const actionOutlineSlots = [];
  const imageSlots = [];
  const enrollSlot = (slot) => {
    slot.role = classifyObservationRole(slot);
    slot.textChars = measureSlotTextChars(slot.rawContent);
    if (slot.hostReadImage) {
      if (slot.imageCount > 0) imageSlots.push(slot);
      return;
    }
    if (COMPACTABLE_OBSERVATION_TOOLS.has(slot.tool) || (slot.tool === 'element_info' && slot.role === TIER_EVIDENCE)) {
      obsSlots.push(slot);
    } else if (hasHeavyObservationPayload(slot.tool, slot.rawContent, slot.parsed)) {
      actionOutlineSlots.push(slot);
    }
    if (slot.imageCount > 0) {
      imageSlots.push(slot);
    }
  };

  const resolveHostReadImageMatch = (rawName, callKey, holder, parsed) => {
    const isReadImage = isHostReadImageTool(rawName) || callIdToReadImagePath.has(callKey);
    if (!isReadImage) return null;
    const inlineArgs = parseLooseToolArgs(holder?.args ?? holder?.input ?? holder?.arguments);
    const candidatePath =
      callIdToReadImagePath.get(callKey) ||
      extractReadImagePathFromArgs(inlineArgs) ||
      extractReadImagePathFromArgs(parsed);
    return matchWincuScreenshotPath(candidatePath);
  };

  for (let mi = 0; mi < messages.length; mi++) {
    const msg = messages[mi];
    if (!msg || typeof msg !== 'object') continue;
    const hasToolResultBlocks = Array.isArray(msg.content) && msg.content.some(
      b => b && typeof b === 'object' && (b.type === 'tool-result' || b.type === 'tool_result'),
    );
    if (hasToolResultBlocks) {
      for (let bi = 0; bi < msg.content.length; bi++) {
        const block = msg.content[bi];
        if (!block || typeof block !== 'object' || (block.type !== 'tool-result' && block.type !== 'tool_result')) {
          continue;
        }
        const rawBlockContent = block.content !== undefined ? block.content : block.result;
        const parsed = parseObservationJson(rawBlockContent);
        const callKey = String(block.toolCallId ?? block.tool_use_id ?? '').trim();
        const callArgs = callIdToCallArgs.get(callKey) ?? parseLooseToolArgs(block.args ?? block.input ?? block.arguments);
        const rawBlockName = block.toolName ?? block.name ?? block.tool ?? '';
        const isError = block.isError === true || block.is_error === true || msg.isError === true;
        const explicitTool =
          normalizeCompactableWincuTool(rawBlockName) ||
          callIdToTool.get(callKey) ||
          '';
        const resolvedTool =
          explicitTool ||
          (!block.toolName && !block.name ? inferCompactableToolFromPayload(parsed) : '') ||
          resolveAnyWincuShortTool(rawBlockName) ||
          callIdToAnyWincu.get(callKey) ||
          '';
        const imageCount = countInlineImageBlocks(rawBlockContent);
        if (!resolvedTool) {
          if (imageCount > 0) {
            const shotMatch = resolveHostReadImageMatch(rawBlockName, callKey, block, parsed);
            if (shotMatch) {
              enrollSlot({
                msgIndex: mi,
                blockIndex: bi,
                tool: 'read_image',
                hostReadImage: true,
                screenshotBasename: shotMatch.basename,
                parsed,
                callArgs,
                rawContent: rawBlockContent,
                imageCount,
                isError,
              });
            }
          }
          continue;
        }
        const isEvidenceElementInfo = resolvedTool === 'element_info' && parsed?.structuredExcerpt !== undefined;
        if (!COMPACTABLE_OBSERVATION_TOOLS.has(resolvedTool) && !COMPACTABLE_ACTION_OUTLINE_TOOLS.has(resolvedTool) && !isEvidenceElementInfo && imageCount === 0) {
          continue;
        }
        enrollSlot({ msgIndex: mi, blockIndex: bi, tool: resolvedTool, parsed, callArgs, rawContent: rawBlockContent, imageCount, isError });
      }
      continue;
    }
    if (msg.role === 'tool') {
      const parsed = parseObservationJson(msg.content);
      const callKey = String(msg.toolCallId ?? msg.tool_call_id ?? '').trim();
      const callArgs = callIdToCallArgs.get(callKey) ?? parseLooseToolArgs(msg.args ?? msg.input ?? msg.arguments);
      const rawMsgName = msg.toolName ?? msg.name ?? msg.tool ?? '';
      const isError = msg.isError === true || msg.is_error === true;
      const explicitTool =
        normalizeCompactableWincuTool(rawMsgName) ||
        callIdToTool.get(callKey) ||
        '';
      const resolvedTool =
        explicitTool ||
        (!msg.toolName && !msg.name ? inferCompactableToolFromPayload(parsed) : '') ||
        resolveAnyWincuShortTool(rawMsgName) ||
        callIdToAnyWincu.get(callKey) ||
        '';
      const imageCount = countInlineImageBlocks(msg.content);
      if (!resolvedTool) {
        if (imageCount > 0) {
          const shotMatch = resolveHostReadImageMatch(rawMsgName, callKey, msg, parsed);
          if (shotMatch) {
            enrollSlot({
              msgIndex: mi,
              blockIndex: -1,
              tool: 'read_image',
              hostReadImage: true,
              screenshotBasename: shotMatch.basename,
              parsed,
              callArgs,
              rawContent: msg.content,
              imageCount,
              isError,
            });
          }
        }
        continue;
      }
      const isEvidenceElementInfo = resolvedTool === 'element_info' && parsed?.structuredExcerpt !== undefined;
      if (!COMPACTABLE_OBSERVATION_TOOLS.has(resolvedTool) && !COMPACTABLE_ACTION_OUTLINE_TOOLS.has(resolvedTool) && !isEvidenceElementInfo && imageCount === 0) {
        continue;
      }
      enrollSlot({ msgIndex: mi, blockIndex: -1, tool: resolvedTool, parsed, callArgs, rawContent: msg.content, imageCount, isError });
    }
  }

  const slotKey = (slot) => `${slot.msgIndex}:${slot.blockIndex}`;
  const slotAtOrBefore = (slot, cutoff) =>
    slot.msgIndex < cutoff.msgIndex ||
    (slot.msgIndex === cutoff.msgIndex && slot.blockIndex <= cutoff.blockIndex);

  const compactObsCount = computeQuantizedBoundary(obsSlots.length, keep, quantStride);
  const anchoredObsEnd = compactObsCount > 0 ? Math.min(obsSlots.length, compactObsCount + keep) : 0;
  const obsAnchorCutoff = compactObsCount > 0
    ? obsSlots[anchoredObsEnd - 1]
    : null;

  // Compute a single monotonic prefix fold/compaction count across the unified
  // chronological timeline (`slots[0 .. count - 1]`), eliminating any anchored-vs-tail
  // inversion where older slots stay unfolded while newer tail slots get folded:
  // - At quantized obs boundaries (`obsAnchorCutoff`), folds anchored excess beyond `keep`.
  // - Between obs boundaries, additional tail overflow advances strictly in quantized
  //   `stride` increments from index 0 (`Math.floor(Math.max(0, total - anchoredFold - keep) / stride) * stride`),
  //   preserving byte-identical KV-cache prefixes across `stride` consecutive steps.
  const computeMonotonicAnchoredCount = (slots, keepCount) => {
    if (!slots.length) return 0;
    if (!obsAnchorCutoff) {
      return computeQuantizedBoundary(slots.length, keepCount, quantStride);
    }
    let anchoredCount = 0;
    for (const s of slots) {
      if (slotAtOrBefore(s, obsAnchorCutoff)) anchoredCount++;
    }
    const anchoredFoldCount = Math.max(0, anchoredCount - keepCount);
    const tailOverflow = Math.max(0, slots.length - anchoredFoldCount - keepCount);
    const extraStrideFold = quantStride <= 1
      ? tailOverflow
      : Math.floor(tailOverflow / quantStride) * quantStride;
    return Math.min(slots.length, anchoredFoldCount + extraStrideFold);
  };

  // Align heavy action-outline compaction with the same quantized `stride = 6`
  // anchor using a single monotonic chronological cutoff.
  const compactActionCount = computeMonotonicAnchoredCount(actionOutlineSlots, keepAction);
  const actionsToCompact = actionOutlineSlots.slice(0, compactActionCount);

  // Quantized `stride = 6` image folding (covers both inline wincu tool images
  // and matched host `read_image` wincu temporary screenshots):
  // `keepRecentImages = 1` folds images AT quantized `stride = 6` boundaries
  // (converging to `keepRecentImages` full-res images at each boundary, e.g.,
  // step 6 / 12 / 18). Between boundaries (e.g., steps 6–11), newly arriving
  // image turns are intentionally held untouched — up to `stride` (6) single-
  // image turns — until the next quantized boundary fires, explicitly balancing
  // byte-identical KV-cache prefix stability against visual-token growth, while
  // strictly folding older images before newer ones on the unified timeline.
  const foldImageCount = computeMonotonicAnchoredCount(imageSlots, keepImages);
  const imagesToFold = imageSlots.slice(0, foldImageCount);

  if (compactObsCount === 0 && actionsToCompact.length === 0 && imagesToFold.length === 0) {
    return { messages: [...messages], anchor: null, compactionEpoch: readCurrentEpoch(), epochAdvanced: false };
  }

  // RoleKV TIER_EVIDENCE retention budget evaluated strictly over the quantized
  // anchored horizon (`obsSlots[0 .. anchoredObsEnd - 1]`) so prefix decisions
  // NEVER shift mid-window between stride-6 boundaries:
  // - Live recent slots (`[compactObsCount .. anchoredObsEnd - 1]`) always stay
  //   verbatim and account toward the `keepEvidence = 6` / `12000 chars` pool.
  // - Non-sensitive TIER_EVIDENCE slots in `[0 .. compactObsCount - 1]` stay
  //   verbatim while within `keepEvidence`, `<= 4000 chars` single-slot cap, and
  //   `<= 12000 chars` cumulative pool cap; once exceeded, fold monotonically to
  //   `formatEvidenceCompactedDigest(parsed, 560)`.
  // - Sensitive slots are NEVER retained in the evidence pool beyond `keepRecent`.
  const retainedEvidenceKeys = new Set();
  if (compactObsCount > 0 && keepEv > 0) {
    let retainedCount = 0;
    let retainedPoolChars = 0;
    let poolFull = false;
    for (let i = anchoredObsEnd - 1; i >= 0; i--) {
      const slot = obsSlots[i];
      if (slot.role !== TIER_EVIDENCE) continue;
      const sensitive = isSensitiveCompactionStep(slot.parsed, slot.callArgs);
      if (i >= compactObsCount) {
        if (!sensitive) {
          retainedCount += 1;
          retainedPoolChars += Math.min(slot.textChars, maxEvSlot);
          if (retainedCount >= keepEv || retainedPoolChars >= maxEvPool) {
            poolFull = true;
          }
        }
        continue;
      }
      if (sensitive) continue;
      if (slot.textChars > maxEvSlot) {
        // Oversized single evidence slot folds to digest without prematurely
        // evicting smaller evidence slots within the pool budget.
        continue;
      }
      if (!poolFull && retainedCount < keepEv && (retainedPoolChars + slot.textChars) <= maxEvPool) {
        retainedEvidenceKeys.add(slotKey(slot));
        retainedCount += 1;
        retainedPoolChars += slot.textChars;
        if (retainedCount >= keepEv || retainedPoolChars >= maxEvPool) {
          poolFull = true;
        }
      } else {
        poolFull = true;
      }
    }
  }

  const compactByMsg = new Map();
  const fullCompactedKeys = new Set();
  const compactedSlotsForAnchor = [];
  const foldSignatureTokens = [];
  const pushEdit = (slot, edit) => {
    let bucket = compactByMsg.get(slot.msgIndex);
    if (!bucket) {
      bucket = [];
      compactByMsg.set(slot.msgIndex, bucket);
    }
    bucket.push({ blockIndex: slot.blockIndex, ...edit });
    foldSignatureTokens.push(`${slot.msgIndex}:${slot.blockIndex}:${edit.kind}`);
  };

  for (let i = 0; i < compactObsCount; i++) {
    const slot = obsSlots[i];
    const key = slotKey(slot);
    if (slot.role === TIER_EVIDENCE) {
      if (retainedEvidenceKeys.has(key)) {
        continue;
      }
      fullCompactedKeys.add(key);
      compactedSlotsForAnchor.push({ ...slot, compactionKind: 'evidence_digest' });
      pushEdit(slot, {
        kind: 'evidence_digest',
        summary: formatEvidenceCompactedDigest(slot.parsed, maxEvDigest, {
          tool: slot.tool,
          callArgs: slot.callArgs,
          isError: slot.isError,
        }),
      });
      continue;
    }
    fullCompactedKeys.add(key);
    compactedSlotsForAnchor.push({ ...slot, compactionKind: 'observation' });
    pushEdit(slot, {
      kind: 'observation',
      summary: formatCompactedObservationSummary(slot.tool, slot.parsed, cap, {
        callArgs: slot.callArgs,
        isError: slot.isError,
      }),
    });
  }
  for (const slot of actionsToCompact) {
    fullCompactedKeys.add(slotKey(slot));
    if (slot.role === TIER_EVIDENCE) {
      compactedSlotsForAnchor.push({ ...slot, compactionKind: 'evidence_digest' });
      const digest = formatEvidenceCompactedDigest(slot.parsed, maxEvDigest, {
        tool: slot.tool,
        callArgs: slot.callArgs,
        isError: slot.isError,
      });
      pushEdit(slot, {
        kind: 'evidence_digest',
        summary: digest,
      });
      continue;
    }
    compactedSlotsForAnchor.push({ ...slot, compactionKind: 'action_outline' });
    pushEdit(slot, {
      kind: 'action_outline',
      summary: formatCompactedObservationSummary(slot.tool, slot.parsed, cap, {
        callArgs: slot.callArgs,
        isError: slot.isError,
      }),
      parts: buildCompactedActionOutlineParts(slot.tool, slot.rawContent, slot.parsed, cap, {
        callArgs: slot.callArgs,
        isError: slot.isError,
      }),
    });
  }
  for (const slot of imagesToFold) {
    if (fullCompactedKeys.has(slotKey(slot))) continue;
    compactedSlotsForAnchor.push({ ...slot, compactionKind: 'image_only' });
    const placeholder = slot.hostReadImage
      ? formatCompactedWincuScreenshotPlaceholder(slot.screenshotBasename, cap, slot.imageCount)
      : formatCompactedImagePlaceholder(slot.tool, slot.parsed, cap, slot.imageCount, {
          callArgs: slot.callArgs,
          isError: slot.isError,
        });
    pushEdit(slot, {
      kind: 'image_only',
      summary: placeholder,
      parts: buildCompactedImageParts(slot.rawContent, placeholder),
    });
  }

  if (compactByMsg.size === 0) {
    return { messages: [...messages], anchor: null, compactionEpoch: readCurrentEpoch(), epochAdvanced: false };
  }

  // Advance per-session compactionEpoch strictly when a quantized stride fold changes.
  foldSignatureTokens.sort();
  const foldSignature = foldSignatureTokens.join(',');
  let compactionEpoch = 1;
  let epochAdvanced = true;
  if (sid && compactionEpochStore) {
    if (typeof compactionEpochStore.recordFold === 'function') {
      const rec = compactionEpochStore.recordFold(sid, foldSignature);
      compactionEpoch = rec.epoch;
      epochAdvanced = rec.advanced;
    } else if (typeof compactionEpochStore.get === 'function' && typeof compactionEpochStore.set === 'function') {
      const prev = compactionEpochStore.get(sid);
      const prevEpoch = Number.isSafeInteger(prev?.epoch) ? prev.epoch : (Number.isSafeInteger(prev) ? prev : 0);
      const prevSig = typeof prev?.lastFoldSignature === 'string' ? prev.lastFoldSignature : '';
      if (prevSig === foldSignature && prevEpoch > 0) {
        compactionEpoch = prevEpoch;
        epochAdvanced = false;
      } else {
        compactionEpoch = prevEpoch + 1;
        epochAdvanced = true;
        if (compactionEpochStore.size >= 64 && !compactionEpochStore.has(sid)) {
          const oldestKey = compactionEpochStore.keys().next().value;
          if (oldestKey !== undefined) compactionEpochStore.delete(oldestKey);
        }
        compactionEpochStore.set(sid, { epoch: compactionEpoch, lastFoldSignature: foldSignature, updatedAt: Date.now() });
      }
    }
  }
  if (epochAdvanced && typeof onCompactionEpoch === 'function') {
    try { onCompactionEpoch(compactionEpoch, { sessionId: sid, foldSignature }); } catch {}
  }

  // Sort compacted slots chronologically so causal Working Anchor state transitions
  // (confirmedSlots + settleRisks) are evaluated in strict execution order.
  compactedSlotsForAnchor.sort((a, b) => (a.msgIndex - b.msgIndex) || (a.blockIndex - b.blockIndex));
  const anchor = buildCompactionWorkingAnchor(compactedSlotsForAnchor, { compactionEpoch });
  if (anchor) {
    if (sid && workingAnchorStore && typeof workingAnchorStore.set === 'function') {
      if (workingAnchorStore.size >= 64 && !workingAnchorStore.has(sid)) {
        const oldestKey = workingAnchorStore.keys().next().value;
        if (oldestKey !== undefined) workingAnchorStore.delete(oldestKey);
      }
      workingAnchorStore.set(sid, anchor);
    }
    if (typeof onCompactionAnchor === 'function') {
      try { onCompactionAnchor(anchor); } catch {}
    }
  }

  const applyCompactEdit = (existing, edit) => {
    if ((edit.kind === 'action_outline' || edit.kind === 'image_only') && Array.isArray(existing) && Array.isArray(edit.parts)) {
      return edit.parts;
    }
    if (typeof existing === 'string') return edit.summary;
    if (Array.isArray(existing)) return [{ type: 'text', text: edit.summary }];
    return edit.summary;
  };

  const compactedMessages = messages.map((msg, mi) => {
    const edits = compactByMsg.get(mi);
    if (!edits || !msg || typeof msg !== 'object') return msg;
    const wholeEdit = edits.find(e => e.blockIndex === -1);
    if (wholeEdit) {
      return { ...msg, content: applyCompactEdit(msg.content, wholeEdit) };
    }
    if (!Array.isArray(msg.content)) return msg;
    const editByBlock = new Map(edits.map(e => [e.blockIndex, e]));
    const nextContent = msg.content.map((block, bi) => {
      const edit = editByBlock.get(bi);
      if (edit === undefined || !block || typeof block !== 'object') return block;
      if (block.content !== undefined) {
        return { ...block, content: applyCompactEdit(block.content, edit) };
      }
      if (block.result !== undefined) {
        return { ...block, result: applyCompactEdit(block.result, edit) };
      }
      return { ...block, content: edit.summary };
    });
    return { ...msg, content: nextContent };
  });
  return { messages: compactedMessages, anchor, compactionEpoch, epochAdvanced };
}

export function compactHistoricalObservations(messages, options = {}) {
  return compactHistoricalObservationsWithAnchor(messages, options).messages;
}

const DIRTY_BROWSER_BACKENDS = new Set(['cdp', 'extension_020', 'extension_012', 'bidi']);

function extractRawWindowTitle(obj) {
  if (!obj || typeof obj !== 'object') return '';
  for (const cand of [
    obj.windowObservation?.title,
    obj.afterState?.title,
    obj.window?.title,
    obj.window?.name,
    obj.desktopWindow?.title,
    obj.activeWindow?.title,
    obj.windowTitle,
    obj.title,
  ]) {
    if (typeof cand === 'string' && cand.trim()) return cand.trim();
  }
  return '';
}

function extractAnyWindowHandle(obj) {
  if (!obj || typeof obj !== 'object') return null;
  return (
    extractWindowHandle(obj) ??
    normalizeWindowHandle(
      obj.windowObservation?.nativeWindowHandle ??
      obj.windowObservation?.windowHandle ??
      obj.windowObservation?.hwnd ??
      obj.afterState?.nativeWindowHandle ??
      obj.afterState?.windowHandle ??
      obj.afterState?.hwnd ??
      obj.desktopWindow?.nativeWindowHandle ??
      obj.desktopWindow?.windowHandle ??
      obj.desktopWindow?.handle ??
      obj.desktopWindow?.hwnd ??
      null,
    )
  );
}

function extractProcessName(obj) {
  if (!obj || typeof obj !== 'object') return '';
  for (const cand of [
    obj.windowObservation?.processName,
    obj.afterState?.processName,
    obj.window?.processName,
    obj.desktopWindow?.processName,
    obj.processName,
  ]) {
    if (typeof cand === 'string' && cand.trim()) return cand.trim();
  }
  return '';
}

function unwrapToolPayloadForDirtyLedger(result, explicitParsed) {
  if (explicitParsed && typeof explicitParsed === 'object' && !Array.isArray(explicitParsed)) {
    return explicitParsed;
  }
  const fromJson = parseToolResultJson(result);
  if (fromJson) return fromJson;
  if (
    result &&
    typeof result === 'object' &&
    !Array.isArray(result) &&
    !Array.isArray(result.content) &&
    !Array.isArray(result.value?.content) &&
    (
      Object.hasOwn(result, 'ok') ||
      Object.hasOwn(result, 'action') ||
      Object.hasOwn(result, 'v7') ||
      Object.hasOwn(result, 'windowObservation') ||
      Object.hasOwn(result, 'window') ||
      Object.hasOwn(result, 'windows') ||
      Object.hasOwn(result, 'tab') ||
      Object.hasOwn(result, 'steps') ||
      Object.hasOwn(result, 'results') ||
      Object.hasOwn(result, 'afterState')
    )
  ) {
    return result;
  }
  return null;
}

function isFailedOrRejectedToolPayload(result, parsed) {
  if (!result || result.isError === true || result.ok === false) return true;
  if (!parsed || typeof parsed !== 'object') return false;
  if (parsed.ok === false) return true;
  const ver = typeof parsed.verification === 'string' ? parsed.verification.trim().toLowerCase() : '';
  if (ver === 'blocked' || ver === 'rejected') return true;
  const outcome = typeof parsed.v7?.outcome === 'string' ? parsed.v7.outcome.trim().toLowerCase() : '';
  if (outcome === 'rejected') return true;
  if (typeof parsed.error === 'string' && parsed.error.trim()) return true;
  if (typeof parsed.errorCode === 'string' && parsed.errorCode.trim()) return true;
  return false;
}

// Bridges host `tools/execute` outcomes to `DirtyEditLedger` (cross-lane-guard.mjs),
// translating MCP/DSH tool results into zero-plaintext `recordActionOutcome` /
// `observeWindowState` updates so pre-step dirty-edit reminders work end-to-end.
export function recordDirtyLedgerToolResult(
  dirtyLedger,
  { sessionId = '', tool = '', args = {}, result = null, parsed: explicitParsed = null } = {},
) {
  if (!dirtyLedger || typeof dirtyLedger !== 'object') return null;
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!sid) return null;
  const short = shortWincuName(tool);
  if (!short) return null;
  const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const parsed = unwrapToolPayloadForDirtyLedger(result, explicitParsed);
  const batchItems = short === 'batch'
    ? (Array.isArray(parsed?.steps) ? parsed.steps : (Array.isArray(parsed?.results) ? parsed.results : []))
    : null;
  const hasSuccessfulBatchSteps = Boolean(
    batchItems && batchItems.some((s) => s && typeof s === 'object' && !isFailedOrRejectedToolPayload({ isError: false }, s)),
  );
  if (isFailedOrRejectedToolPayload(result, parsed) && !hasSuccessfulBatchSteps) return null;

  if (typeof dirtyLedger.recordActionOutcome !== 'function') {
    if (typeof dirtyLedger.recordToolResult === 'function') {
      return dirtyLedger.recordToolResult(sid, short, safeArgs, parsed);
    }
    if (typeof dirtyLedger.observe === 'function') {
      return dirtyLedger.observe({ sessionId: sid, tool: short, args: safeArgs, result: parsed });
    }
    return null;
  }

  const recordSingle = (actionName, stepArgs, stepParsed, inherited = {}) => {
    if (stepParsed && isFailedOrRejectedToolPayload({ isError: false }, stepParsed)) return;
    const act = shortWincuName(actionName);
    if (!act) return;
    if (act === 'list_windows' && Array.isArray(stepParsed?.windows) && typeof dirtyLedger.observeWindowState === 'function') {
      for (const win of stepParsed.windows) {
        if (!win || typeof win !== 'object') continue;
        const hwnd = normalizeWindowHandle(win.nativeWindowHandle ?? win.windowHandle ?? win.hwnd ?? win.handle ?? null);
        const title = typeof (win.title ?? win.name) === 'string' ? String(win.title ?? win.name).trim() : '';
        if (hwnd && title) {
          dirtyLedger.observeWindowState({
            sessionId: sid,
            windowHandle: hwnd,
            title,
            processName: typeof win.processName === 'string' ? win.processName : '',
          });
        }
      }
      return;
    }

    const tabKey =
      extractResultBrowserTab(stepParsed) ??
      extractExplicitBrowserTab(stepArgs) ??
      inherited.tabKey ??
      undefined;
    const backend = String(stepParsed?.v7?.backend ?? '').trim().toLowerCase();
    const isBrowser = Boolean(
      DIRTY_BROWSER_BACKENDS.has(backend) ||
      tabKey ||
      isBrowserOnlyToolArgs(stepArgs),
    );
    const lane = isBrowser ? 'browser' : 'desktop';
    const windowHandle =
      extractAnyWindowHandle(stepParsed) ??
      extractAnyWindowHandle(stepArgs) ??
      inherited.windowHandle ??
      undefined;
    const windowTitle =
      extractRawWindowTitle(stepParsed) ||
      (typeof stepArgs?.windowTitle === 'string' ? stepArgs.windowTitle.trim() : '') ||
      inherited.windowTitle ||
      '';
    const processName = extractProcessName(stepParsed) || inherited.processName || '';
    const elementId =
      (typeof stepArgs?.elementId === 'string' && stepArgs.elementId.trim() ? stepArgs.elementId.trim() : undefined) ??
      (typeof stepParsed?.elementId === 'string' && stepParsed.elementId.trim() ? stepParsed.elementId.trim() : undefined) ??
      (typeof stepParsed?.target?.elementId === 'string' && stepParsed.target.elementId.trim() ? stepParsed.target.elementId.trim() : undefined) ??
      (typeof stepParsed?.resolvedTarget?.id === 'string' && stepParsed.resolvedTarget.id.trim() ? stepParsed.resolvedTarget.id.trim() : undefined);
    const normalizedKeysArg = Array.isArray(stepArgs?.keys)
      ? stepArgs.keys.map((k) => String(k ?? '').trim()).filter(Boolean).join('+') || undefined
      : (typeof stepArgs?.keys === 'string' && stepArgs.keys.trim() ? stepArgs.keys.trim() : undefined);
    const keys =
      normalizedKeysArg ??
      (typeof stepArgs?.key === 'string' && stepArgs.key.trim()
        ? (Array.isArray(stepArgs.modifiers) && stepArgs.modifiers.length
            ? [...stepArgs.modifiers.map((m) => String(m ?? '').trim()).filter(Boolean), stepArgs.key.trim()].join('+')
            : stepArgs.key.trim())
        : undefined);
    const controlName =
      (typeof stepArgs?.controlName === 'string' && stepArgs.controlName.trim() ? stepArgs.controlName.trim() : undefined) ??
      (typeof stepArgs?.elementName === 'string' && stepArgs.elementName.trim() ? stepArgs.elementName.trim() : undefined) ??
      (typeof stepArgs?.name === 'string' && stepArgs.name.trim() ? stepArgs.name.trim() : undefined) ??
      (typeof stepParsed?.controlName === 'string' && stepParsed.controlName.trim() ? stepParsed.controlName.trim() : undefined) ??
      (typeof stepParsed?.elementName === 'string' && stepParsed.elementName.trim() ? stepParsed.elementName.trim() : undefined) ??
      (typeof stepParsed?.resolvedTarget?.name === 'string' && stepParsed.resolvedTarget.name.trim() ? stepParsed.resolvedTarget.name.trim() : undefined);
    const fieldLabel =
      (typeof stepArgs?.fieldLabel === 'string' && stepArgs.fieldLabel.trim() ? stepArgs.fieldLabel.trim() : undefined) ??
      controlName;
    const targetKey =
      elementId ??
      (typeof stepArgs?.targetKey === 'string' && stepArgs.targetKey.trim() ? stepArgs.targetKey.trim() : undefined) ??
      controlName ??
      keys ??
      (typeof stepParsed?.targetKey === 'string' && stepParsed.targetKey.trim() ? stepParsed.targetKey.trim() : undefined);
    const focusedElementId =
      (typeof stepParsed?.focusedElementId === 'string' && stepParsed.focusedElementId.trim() ? stepParsed.focusedElementId.trim() : undefined) ??
      (typeof stepParsed?.focusedId === 'string' && stepParsed.focusedId.trim() ? stepParsed.focusedId.trim() : undefined) ??
      (typeof stepParsed?.afterState?.focusedId === 'string' && stepParsed.afterState.focusedId.trim() ? stepParsed.afterState.focusedId.trim() : undefined);
    const commit = stepArgs?.commit ?? stepParsed?.commit;
    const closed = Boolean(
      lane === 'desktop' &&
      stepParsed?.closed !== false &&
      stepParsed?.windowClosed !== false &&
      stepParsed?.modalDialogDetected !== true &&
      (
        (act === 'close_window' && (stepParsed?.closed === true || stepParsed?.meta?.closed === true)) ||
        stepParsed?.windowClosed === true ||
        stepParsed?.meta?.windowClosed === true ||
        stepParsed?.afterState?.windowClosed === true ||
        stepParsed?.transitionDiff?.windowClosed === true ||
        stepParsed?.v7?.windowClosed === true
      ),
    );
    const effectiveWindowHandle = (closed && act === 'close_window')
      ? (extractAnyWindowHandle(stepArgs) ?? windowHandle)
      : windowHandle;
    const artifactSaved = Boolean(
      stepParsed?.artifactSaved === true ||
      stepParsed?.saved === true ||
      stepParsed?.registeredArtifact ||
      stepParsed?.reverifiedArtifact,
    );

    const isBrowserNavSetValue = Boolean(
      act === 'set_value'
      && (
        Boolean(stepParsed?.opened)
        || /^(?:new-tab|.*:(?:new-tab|address))$/i.test(String(elementId ?? targetKey ?? '').trim())
      ),
    );
    dirtyLedger.recordActionOutcome({
      sessionId: sid,
      lane,
      action: isBrowserNavSetValue ? 'navigate' : act,
      ...(targetKey ? { targetKey } : {}),
      ...(elementId ? { elementId } : {}),
      ...(tabKey ? { tabKey } : {}),
      ...(effectiveWindowHandle ? { windowHandle: effectiveWindowHandle } : {}),
      ...(windowTitle ? { windowTitle } : {}),
      ...(processName ? { processName } : {}),
      ...(fieldLabel ? { fieldLabel } : {}),
      ...(keys ? { keys } : {}),
      ...(focusedElementId ? { focusedElementId } : {}),
      ...(controlName ? { controlName } : {}),
      ...(artifactSaved ? { artifactSaved: true } : {}),
      ...(commit !== undefined ? { commit } : {}),
      ...(closed ? { closed: true } : {}),
    });
  };

  if (short === 'batch') {
    const outerInherited = {
      tabKey: extractResultBrowserTab(parsed) ?? extractExplicitBrowserTab(safeArgs) ?? undefined,
      windowHandle: extractAnyWindowHandle(parsed) ?? extractAnyWindowHandle(safeArgs) ?? undefined,
      windowTitle: extractRawWindowTitle(parsed) || (typeof safeArgs?.windowTitle === 'string' ? safeArgs.windowTitle.trim() : ''),
      processName: extractProcessName(parsed),
    };
    const argSteps = Array.isArray(safeArgs.steps) ? safeArgs.steps : [];
    const resItems = Array.isArray(parsed?.steps)
      ? parsed.steps
      : (Array.isArray(parsed?.results) ? parsed.results : []);
    if (resItems.length > 0) {
      for (let i = 0; i < resItems.length; i++) {
        const stepRes = resItems[i] && typeof resItems[i] === 'object' ? resItems[i] : null;
        if (!stepRes) continue;
        if (stepRes.skipped === true) continue;
        if (isFailedOrRejectedToolPayload({ isError: false }, stepRes)) continue;
        const argIdx = Number.isInteger(stepRes.index) && stepRes.index >= 1 && stepRes.index <= argSteps.length
          ? stepRes.index - 1
          : i;
        const stepArg = argSteps[argIdx] && typeof argSteps[argIdx] === 'object' ? argSteps[argIdx] : {};
        const stepAction = stepRes.action ?? stepArg.action ?? stepArg.tool ?? '';
        const stepParams = stepArg.arguments && typeof stepArg.arguments === 'object' ? stepArg.arguments : stepArg;
        recordSingle(stepAction, stepParams, stepRes, outerInherited);
      }
    } else {
      for (let i = 0; i < argSteps.length; i++) {
        const stepArg = argSteps[i] && typeof argSteps[i] === 'object' ? argSteps[i] : {};
        const stepAction = stepArg.action ?? stepArg.tool ?? '';
        const stepParams = stepArg.arguments && typeof stepArg.arguments === 'object' ? stepArg.arguments : stepArg;
        recordSingle(stepAction, stepParams, null, outerInherited);
      }
    }
    const finalObs = parsed?.finalObservation ?? parsed?.observation ?? null;
    if (finalObs && typeof finalObs === 'object' && typeof dirtyLedger.observeWindowState === 'function') {
      const finalHwnd = extractAnyWindowHandle(finalObs) ?? outerInherited.windowHandle;
      const finalTitle = extractRawWindowTitle(finalObs);
      if (finalHwnd && finalTitle) {
        dirtyLedger.observeWindowState({
          sessionId: sid,
          windowHandle: finalHwnd,
          title: finalTitle,
          processName: extractProcessName(finalObs) || outerInherited.processName,
        });
      }
    }
    return typeof dirtyLedger.getPendingCommit === 'function' ? dirtyLedger.getPendingCommit(sid) : null;
  }

  recordSingle(short, safeArgs, parsed);
  return typeof dirtyLedger.getPendingCommit === 'function' ? dirtyLedger.getPendingCommit(sid) : null;
}

// v2: Brave switched from unused BraveSoftware key to Chrome NativeMessagingHosts (Issue #197).
const EXTENSION_HOST_STAMP_VERSION = 2;
const EXTENSION_HOST_STAMP_FILE = 'host-install-stamp.json';

function statStampToken(filePath) {
  if (typeof filePath !== 'string' || !filePath) return null;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return null;
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

function collectDirFileStamps(rootDir, relDir = '', out = []) {
  let entries;
  try {
    entries = readdirSync(path.join(rootDir, relDir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    const full = path.join(rootDir, rel);
    if (entry.isDirectory()) {
      collectDirFileStamps(rootDir, rel, out);
    } else if (entry.isFile()) {
      const tok = statStampToken(full);
      if (tok) out.push(`${rel}=${tok}`);
    }
  }
  return out;
}

function hashStrings(parts) {
  const hash = createHash('sha256');
  for (const part of parts) {
    hash.update(String(part));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function computeHostConfigDigest(configFile, { pipe, secretFile, extensionDir }) {
  const tok = statStampToken(configFile);
  if (!tok) return null;
  try {
    const raw = readFileSync(configFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.pipe !== pipe ||
      parsed.secretFile !== secretFile ||
      parsed.extensionDir !== extensionDir
    ) {
      return null;
    }
    return `${tok}:${createHash('sha256').update(raw).digest('hex').slice(0, 16)}`;
  } catch {
    return null;
  }
}

export function computeExtensionHostFingerprint({
  pluginRoot,
  executable = process.execPath,
  localAppData,
  hostName = HOST_NAME,
  ids = extensionIdsLocal(),
  pipe = extensionPipeLocal(),
  native = true,
  program = null,
} = {}) {
  if (typeof pluginRoot !== 'string' || !pluginRoot) return null;
  const paths = extensionPathsLocal(localAppData);
  const extDir = path.join(pluginRoot, 'extension');
  const extFiles = collectDirFileStamps(extDir).sort();
  if (extFiles.length === 0) return null;
  const fxExtDir = path.join(pluginRoot, 'extension-firefox');
  const hasFirefoxSource = existsSync(path.join(fxExtDir, 'manifest.json'));
  const fxExtFiles = hasFirefoxSource ? collectDirFileStamps(fxExtDir).sort() : [];
  const pkgStamp = statStampToken(path.join(pluginRoot, 'package.json'));
  const csStamp = statStampToken(path.join(pluginRoot, 'extension-host', 'browser-host.cs'));
  const hostMjsSrcStamp = statStampToken(path.join(pluginRoot, 'extension-host', 'host.mjs'));
  if (!pkgStamp || !csStamp || !hostMjsSrcStamp) return null;

  const secretTok = statStampToken(paths.secretFile);
  let secretValid = false;
  if (secretTok) {
    try { secretValid = statSync(paths.secretFile).size === 32; } catch {}
  }
  const configDigest = computeHostConfigDigest(paths.config, {
    pipe,
    secretFile: paths.secretFile,
    extensionDir: paths.installFolder,
  });
  const targetHostMjs = statStampToken(path.join(paths.host, 'host.mjs'));
  const targetHostCmd = statStampToken(path.join(paths.host, 'host.cmd'));
  const targetManifest = statStampToken(path.join(paths.host, `${hostName}.json`));
  const targetExtManifest = statStampToken(path.join(paths.extension, 'manifest.json'));
  const targetFxManifest = hasFirefoxSource ? statStampToken(path.join(paths.host, `${hostName}.firefox.json`)) : 'none';
  const targetFxExtManifest = hasFirefoxSource ? statStampToken(path.join(paths.firefoxExtension, 'manifest.json')) : 'none';
  const targetProgram = typeof program === 'string' && program ? statStampToken(path.join(paths.host, program)) : null;

  const sourceDigest = hashStrings([
    EXTENSION_HOST_STAMP_VERSION,
    path.resolve(pluginRoot).toLowerCase(),
    path.resolve(executable).toLowerCase(),
    hostName,
    pipe,
    native ? 'native' : 'node',
    [...ids].sort().join(','),
    pkgStamp,
    csStamp,
    hostMjsSrcStamp,
    ...extFiles,
    ...(hasFirefoxSource ? ['__fx__', ...fxExtFiles] : []),
  ]);

  const targetReady = Boolean(
    secretValid &&
    configDigest &&
    targetHostMjs &&
    targetHostCmd &&
    targetManifest &&
    targetExtManifest &&
    targetFxManifest &&
    targetFxExtManifest &&
    targetProgram,
  );
  const targetDigest = targetReady
    ? hashStrings([
        secretTok,
        configDigest,
        targetHostMjs,
        targetHostCmd,
        targetManifest,
        targetExtManifest,
        ...(hasFirefoxSource ? [targetFxManifest, targetFxExtManifest] : []),
        program,
        targetProgram,
      ])
    : null;

  return {
    version: EXTENSION_HOST_STAMP_VERSION,
    stampFile: path.join(paths.host, EXTENSION_HOST_STAMP_FILE),
    sourceDigest,
    targetDigest,
    targetReady,
  };
}

// Lightweight stamp-cached wrapper around `installExtensionHost()`:
// compares source & target key file mtime/size, stamp protocol version, and
// host-config.json digest; when everything matches and all requested browsers
// are already registered, skips the ~250ms PowerShell ACL check + host probe.
export async function installExtensionHostWithStampCache({
  pluginRoot,
  executable = process.execPath,
  localAppData,
  hostName = HOST_NAME,
  ids = extensionIdsLocal(),
  browsers = installedBrowsersLocal(),
  pipe = extensionPipeLocal(),
  native = true,
  force = false,
  install,
  ...rest
} = {}) {
  const reqBrowsers = [...new Set((Array.isArray(browsers) ? browsers : []).filter(Boolean))].sort();
  const cacheEnabled = !force && process.env.WCU_EXTENSION_HOST_STAMP_CACHE !== '0';
  const paths = extensionPathsLocal(localAppData);
  const stampFile = path.join(paths.host, EXTENSION_HOST_STAMP_FILE);

  if (cacheEnabled) {
    try {
      const saved = JSON.parse(readFileSync(stampFile, 'utf8'));
      const savedProgram = typeof saved?.program === 'string' && saved.program ? saved.program : null;
      const savedRegs = saved?.registrations && typeof saved.registrations === 'object' ? saved.registrations : null;
      const browsersCovered = Boolean(
        savedRegs &&
        reqBrowsers.every(b => savedRegs[b] === 'added' || savedRegs[b] === 'kept'),
      );
      if (
        saved &&
        saved.version === EXTENSION_HOST_STAMP_VERSION &&
        saved.native === Boolean(native) &&
        savedProgram &&
        browsersCovered
      ) {
        const fp = computeExtensionHostFingerprint({
          pluginRoot,
          executable,
          localAppData,
          hostName,
          ids,
          pipe,
          native,
          program: savedProgram,
        });
        if (
          fp &&
          fp.targetReady &&
          fp.sourceDigest === saved.sourceDigest &&
          fp.targetDigest === saved.targetDigest &&
          saved.result &&
          typeof saved.result === 'object'
        ) {
          return {
            ...saved.result,
            extensionUpdated: false,
            registrations: Object.fromEntries(reqBrowsers.map(b => [b, 'kept'])),
            fromStampCache: true,
          };
        }
      }
    } catch {}
  }

  const installFn = typeof install === 'function'
    ? install
    : (await loadBrowserExtensionInstallModule()).installExtensionHost;
  const result = await installFn({
    pluginRoot,
    executable,
    localAppData,
    hostName,
    ids,
    browsers: reqBrowsers,
    pipe,
    native,
    ...rest,
  });

  if (
    result &&
    !result.nativeHostIssue &&
    typeof result.program === 'string' &&
    result.program &&
    reqBrowsers.every(b => result.registrations?.[b] === 'added' || result.registrations?.[b] === 'kept')
  ) {
    try {
      const fp = computeExtensionHostFingerprint({
        pluginRoot,
        executable,
        localAppData,
        hostName,
        ids,
        pipe,
        native,
        program: result.program,
      });
      if (fp && fp.targetReady) {
        let prevRegs = {};
        try {
          const prev = JSON.parse(readFileSync(stampFile, 'utf8'));
          if (
            prev?.version === EXTENSION_HOST_STAMP_VERSION &&
            prev.sourceDigest === fp.sourceDigest &&
            prev.targetDigest === fp.targetDigest &&
            prev.registrations &&
            typeof prev.registrations === 'object'
          ) {
            prevRegs = prev.registrations;
          }
        } catch {}
        const mergedRegs = {
          ...prevRegs,
          ...Object.fromEntries(reqBrowsers.map(b => [b, 'kept'])),
        };
        await atomicJsonAsync(stampFile, {
          version: EXTENSION_HOST_STAMP_VERSION,
          native: Boolean(native),
          program: result.program,
          sourceDigest: fp.sourceDigest,
          targetDigest: fp.targetDigest,
          registrations: mergedRegs,
          result: {
            pipe: result.pipe,
            secretFile: result.secretFile,
            manifest: result.manifest,
            extension: result.extension,
            extensionVersion: result.extensionVersion ?? null,
            program: result.program,
            ...(result.fallbackToNodeHost === true ? { fallbackToNodeHost: true } : {}),
            ...(typeof result.fallbackMode === 'string' && result.fallbackMode ? { fallbackMode: result.fallbackMode } : {}),
            ...(typeof result.nativeHostFallbackReason === 'string' && result.nativeHostFallbackReason ? { nativeHostFallbackReason: result.nativeHostFallbackReason } : {}),
          },
          updatedAt: Date.now(),
        });
      }
    } catch {}
  }

  return result;
}

// Per-call serialized controller for browser extension-host setup.
// Eliminates shared mutable `force` flags: every `forceSetup()` waits for any
// in-flight job to settle and then invokes `install(browsers, { force: true })`
// explicitly, never coalescing with or being downgraded by concurrent `ensure()`.
const CLASSIFIED_NATIVE_HOST_ISSUES = new Set(['policy-blocked', 'launch-failed', 'acl-failed', 'reparse-point', 'acl-check-failed']);

function classifyExtensionSetupError(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  const msg = String(error?.message ?? error ?? '');
  const aclRuleHint = sanitizeAclRuleHint(error?.aclRuleHint, { includeRawSid: false })
    ?? parseSanitizedAclRuleHint(msg, { includeRawSid: false });
  const explicit = typeof error?.nativeHostIssue === 'string' && CLASSIFIED_NATIVE_HOST_ISSUES.has(error.nativeHostIssue)
    ? error.nativeHostIssue
    : null;
  if (explicit) {
    const keepHint = explicit === 'reparse-point'
      ? (aclRuleHint?.kind === 'reparse_point' ? aclRuleHint : null)
      : (explicit === 'acl-failed'
        ? (aclRuleHint && aclRuleHint.kind !== 'reparse_point' ? aclRuleHint : null)
        : (explicit === 'acl-check-failed' ? null : aclRuleHint));
    return {
      nativeHostIssue: explicit,
      ...(keepHint ? { aclRuleHint: keepHint } : {}),
    };
  }
  const classified = classifyStorageSecurityError({
    stderr: typeof error?.stderr === 'string' ? error.stderr : '',
    message: msg,
    code,
    killed: error?.killed,
    signal: error?.signal,
    aclRuleHint: error?.aclRuleHint,
  }, { includeRawSid: false });
  if (classified.kind === 'reparse_point') {
    return {
      nativeHostIssue: 'reparse-point',
      ...(classified.ruleHint?.kind === 'reparse_point' ? { aclRuleHint: classified.ruleHint } : {}),
    };
  }
  if (classified.kind === 'acl_violation') {
    return {
      nativeHostIssue: 'acl-failed',
      ...(classified.ruleHint && classified.ruleHint.kind !== 'reparse_point' ? { aclRuleHint: classified.ruleHint } : {}),
    };
  }
  if (
    /\[WCU-STORAGE-CHECK:/i.test(msg) ||
    classified.category === 'path_not_directory' ||
    classified.category === 'concurrent_modification' ||
    classified.category === 'root_vanished'
  ) {
    return { nativeHostIssue: 'acl-check-failed' };
  }
  return null;
}

function isHealthyExtensionListener(listener) {
  return Boolean(listener && (listener.state === 'listening' || listener.state === 'connected'));
}

export function createExtensionListenerRecovery({
  getStateFile,
  readState,
  restartBridge,
  invalidateCaches,
  logError: logErr,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  preCheckTimeoutMs = 400,
  waitTimeoutMs = 1500,
  pollIntervalMs = 100,
} = {}) {
  const readSnapshot = () => {
    const sf = typeof getStateFile === 'function' ? getStateFile() : getStateFile;
    if (!sf) return { disabled: true };
    try {
      const parsed = typeof readState === 'function'
        ? readState(sf)
        : JSON.parse(readFileSync(sf, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || !parsed.listener || typeof parsed.listener !== 'object' || typeof parsed.listener.state !== 'string') {
        return { disabled: false, ok: false, reason: 'missing_listener', listener: null };
      }
      return { disabled: false, ok: true, listener: parsed.listener };
    } catch (error) {
      return {
        disabled: false,
        ok: false,
        reason: error?.code === 'ENOENT' ? 'missing' : 'corrupt',
        listener: null,
      };
    }
  };

  return async () => {
    let snap = readSnapshot();
    if (snap.disabled) return { ok: true, skipped: true };
    if (snap.ok && isHealthyExtensionListener(snap.listener)) {
      return { ok: true, skipped: true, listenerState: snap.listener.state };
    }

    const isKnownErrorState = (s) => Boolean(
      s.ok && (
        s.listener.state === 'error' ||
        ['storage_untrusted', 'storage_reparse_point', 'storage_check_failed'].includes(s.listener.reason)
      ),
    );

    // Unknown/starting/missing/corrupt listener state is NEVER silently treated as healthy:
    // recheck briefly in case startup is finishing, then restart and verify a fresh healthy state.
    if (!isKnownErrorState(snap) && preCheckTimeoutMs > 0) {
      const preDeadline = now() + preCheckTimeoutMs;
      while (now() < preDeadline) {
        await sleep(Math.min(pollIntervalMs, Math.max(1, preDeadline - now())));
        snap = readSnapshot();
        if (snap.disabled) return { ok: true, skipped: true };
        if (snap.ok && isHealthyExtensionListener(snap.listener)) {
          return { ok: true, skipped: true, listenerState: snap.listener.state };
        }
        if (isKnownErrorState(snap)) break;
      }
    }

    const prevAtMs = snap.ok && typeof snap.listener?.at === 'string' ? Date.parse(snap.listener.at) : NaN;
    const restartStartedAt = now();
    const minFreshAtMs = Number.isFinite(prevAtMs) ? Math.max(restartStartedAt, prevAtMs + 1) : restartStartedAt;
    try {
      await restartBridge?.();
      invalidateCaches?.({ preserveWritable: true });
    } catch (error) {
      logErr?.(error);
      return { ok: false, error: 'BRIDGE_RESTART_FAILED' };
    }

    const deadline = now() + Math.max(0, waitTimeoutMs);
    let latestFreshState = null;
    for (;;) {
      const cur = readSnapshot();
      if (cur.disabled) return { ok: true, skipped: true };
      if (cur.ok && cur.listener) {
        const curAtMs = typeof cur.listener.at === 'string' ? Date.parse(cur.listener.at) : NaN;
        if (Number.isFinite(curAtMs) && curAtMs >= minFreshAtMs) {
          latestFreshState = cur.listener.state;
          if (isHealthyExtensionListener(cur.listener)) {
            invalidateCaches?.({ preserveWritable: true });
            return { ok: true, listenerState: cur.listener.state };
          }
          if (cur.listener.state === 'error') {
            invalidateCaches?.({ preserveWritable: true });
            return { ok: false, error: 'LISTENER_NOT_RECOVERED', listenerState: 'error' };
          }
        }
      }
      if (now() >= deadline) break;
      await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - now())));
    }
    invalidateCaches?.({ preserveWritable: true });
    return { ok: false, error: 'LISTENER_NOT_RECOVERED', listenerState: latestFreshState || 'pending' };
  };
}

async function verifyRecoveredListener({ action, onRecovered, setupRes, extraResult, throwMsg, notReadyMsg }) {
  if (typeof onRecovered !== 'function') return null;
  let rec = null;
  try {
    rec = await onRecovered(setupRes);
  } catch {
    return {
      ok: false,
      fixed: false,
      action,
      error: 'BRIDGE_RECOVERY_FAILED',
      message: throwMsg.zh,
      messageEn: throwMsg.en,
      ...(extraResult !== undefined ? { result: extraResult } : {}),
    };
  }
  if (rec && typeof rec === 'object' && rec.ok === false) {
    return {
      ok: false,
      fixed: false,
      action,
      error: typeof rec.error === 'string' && rec.error ? rec.error : 'BRIDGE_RECOVERY_FAILED',
      message: typeof rec.message === 'string' && rec.message ? rec.message : notReadyMsg.zh,
      messageEn: typeof rec.messageEn === 'string' && rec.messageEn ? rec.messageEn : notReadyMsg.en,
      ...(extraResult !== undefined ? { result: extraResult } : {}),
    };
  }
  return null;
}

export function createRepairNativeHostHandler({
  getLatestSettings,
  isExtensionSetupEnabled,
  setupExtensionHost,
  invalidateDoctorCache,
  onRecovered,
} = {}) {
  return async () => {
    const latest = typeof getLatestSettings === 'function' ? getLatestSettings() : {};
    if (typeof isExtensionSetupEnabled === 'function' && !isExtensionSetupEnabled()) {
      return { ok: true, action: 'repair_native_host', skipped: true, reason: 'extension_setup_disabled' };
    }
    let res = null;
    try {
      res = await setupExtensionHost(latest, { allowNodeFallback: true });
    } catch (error) {
      const classified = classifyExtensionSetupError(error);
      if (classified?.nativeHostIssue === 'reparse-point') {
        return {
          ok: false,
          action: 'repair_native_host',
          error: 'STORAGE_REPARSE_POINT_DENIED',
          nativeHostIssue: 'reparse-point',
          ...(classified.aclRuleHint ? { aclRuleHint: classified.aclRuleHint } : {}),
          message: '扩展存储路径包含符号链接或目录联接，已拒绝安装；请按 README [WCU-ACL] 使用非重解析点的私有 NTFS 目录。',
          messageEn: 'Extension storage path contains a symlink or junction; move DSH data to a private non-reparse NTFS folder per README [WCU-ACL].',
          result: null,
        };
      }
      if (classified?.nativeHostIssue === 'acl-failed') {
        const hintZh = formatAclRuleHintText(classified.aclRuleHint, { isEn: false });
        const hintEn = formatAclRuleHintText(classified.aclRuleHint, { isEn: true });
        return {
          ok: false,
          action: 'repair_native_host',
          error: 'STORAGE_ACL_DENIED',
          nativeHostIssue: 'acl-failed',
          ...(classified.aclRuleHint ? { aclRuleHint: classified.aclRuleHint } : {}),
          message: hintZh || '扩展存储目录未通过私有 NTFS ACL 校验，已拒绝安装；可点击「重设数据目录权限」按提示确认仅收紧 CUWin 自身数据目录权限，或按 README [WCU-ACL] 核对权限/迁至用户私有 NTFS 目录（插件未经确认不会自动修改已有目录权限）。',
          messageEn: hintEn || 'Extension storage failed private NTFS ACL verification; click "Reset folder permissions" and confirm to tighten only the CUWin data folder, or inspect permissions / move DSH data per README [WCU-ACL] (existing folder ACLs are never auto-modified without confirmation).',
          result: null,
        };
      }
      if (classified?.nativeHostIssue === 'acl-check-failed') {
        return {
          ok: false,
          fixed: false,
          action: 'repair_native_host',
          error: 'STORAGE_ACL_CHECK_FAILED',
          nativeHostIssue: 'acl-check-failed',
          message: '扩展存储目录安全检查未完成（可能受到并发文件写入或环境异常打断），尚未确认目录权限异常；请勿急于重设目录权限，可稍后重试修复或重启客户端。',
          messageEn: 'Extension storage security verification did not complete (possibly interrupted by concurrent file writes); folder permissions were not confirmed invalid. Do not reset folder ACLs yet—retry repair or reopen the client.',
          result: null,
        };
      }
      if (classified?.nativeHostIssue) {
        return {
          ok: false,
          action: 'repair_native_host',
          error: 'NATIVE_HOST_REPAIR_FAILED',
          nativeHostIssue: classified.nativeHostIssue,
          result: null,
        };
      }
      throw error;
    } finally {
      invalidateDoctorCache?.({ preserveWritable: true });
    }
    if (!res?.nativeHostIssue) {
      const recoveryFailure = await verifyRecoveredListener({
        action: 'repair_native_host',
        onRecovered,
        setupRes: res,
        extraResult: res ?? null,
        throwMsg: {
          zh: '本地连接配置已更新，但重启扩展监听失败；请重试或重新打开客户端并核对第 2 项状态。',
          en: 'Local connection config was updated, but restarting the extension listener failed; retry or reopen the client and verify Step 2.',
        },
        notReadyMsg: {
          zh: '本地连接配置已更新，但扩展监听尚未恢复就绪；请点「刷新」确认第 2 项状态。',
          en: 'Local connection config was updated, but the extension listener is not ready yet; refresh and confirm Step 2.',
        },
      });
      if (recoveryFailure) return recoveryFailure;
    }
    const fallbackToNodeHost = Boolean(res?.fallbackToNodeHost);
    return {
      ok: !res?.nativeHostIssue,
      action: 'repair_native_host',
      ...(fallbackToNodeHost ? { fallbackToNodeHost: true } : {}),
      ...(res?.nativeHostIssue ? { error: 'NATIVE_HOST_REPAIR_FAILED', nativeHostIssue: res.nativeHostIssue } : {}),
      result: res ?? null,
    };
  };
}

function formatResetStorageAclFailure(error, { resetCompleted = false } = {}) {
  const code = typeof error?.code === 'string' ? error.code : '';
  const classified = classifyExtensionSetupError(error);
  if (code === 'WCU_ACL_RESET_CONFIRMATION_REQUIRED' || code === 'CONFIRMATION_REQUIRED') {
    return {
      ok: false,
      fixed: false,
      action: 'reset_storage_acl',
      error: 'CONFIRMATION_REQUIRED',
      message: '请先明确确认后，再重设 CUWin 数据目录权限。',
      messageEn: 'Explicit confirmation is required before resetting CUWin data folder permissions.',
    };
  }
  if (code === 'WCU_ACL_RESET_OWNER_DENIED') {
    return {
      ok: false,
      fixed: false,
      action: 'reset_storage_acl',
      error: 'WCU_ACL_RESET_OWNER_DENIED',
      message: '数据目录所有者不是当前账户或本机管理员，出于安全限制已拒绝重设权限；请先核对目录归属或改用私有 NTFS 目录，详见 README [WCU-ACL]。',
      messageEn: 'Refused to reset permissions because the data folder is not owned by your account or local Administrators; verify folder ownership or use a private NTFS folder per README [WCU-ACL].',
    };
  }
  if (code === 'ELOOP' || classified?.nativeHostIssue === 'reparse-point') {
    return {
      ok: false,
      fixed: false,
      action: 'reset_storage_acl',
      error: code === 'ELOOP' ? 'ELOOP' : 'STORAGE_REPARSE_POINT_DENIED',
      message: '检测到数据目录或其子项包含符号链接、目录联接或硬链接，出于安全限制已拒绝重设权限；请改用真实私有 NTFS 目录，详见 README [WCU-ACL]。',
      messageEn: 'Refused to reset permissions because the data folder or a child entry is a symlink, junction, or hard link; use a real private NTFS folder per README [WCU-ACL].',
    };
  }
  if (
    classified?.nativeHostIssue === 'acl-check-failed' ||
    (STORAGE_CHECK_ERROR_CODES.includes(code) && code !== 'WCU_STORAGE_ACL_DENIED' && code !== 'WCU_STORAGE_REPARSE_POINT')
  ) {
    return {
      ok: false,
      fixed: false,
      action: 'reset_storage_acl',
      error: 'STORAGE_ACL_CHECK_FAILED',
      message: resetCompleted
        ? 'CUWin 数据目录权限已重设，但随后的安全复检未完成（可能受到并发文件写入或校验中断影响）；请稍后点击「修复本地连接配置」或点「刷新」确认第 2 项状态。'
        : '数据目录安全校验未完成，暂未完成权限重设；请稍后重试或检查数据目录状态。',
      messageEn: resetCompleted
        ? 'CUWin data folder permissions were reset, but the follow-up security verification did not complete (possibly interrupted by concurrent file writes); retry "Repair local connection config" or refresh to verify Step 2.'
        : 'Data folder security verification did not complete, so permissions were not reset; retry later or inspect the folder.',
    };
  }
  if (error?.killed || code === 'ETIMEDOUT' || error?.signal === 'SIGTERM') {
    return {
      ok: false,
      fixed: false,
      action: 'reset_storage_acl',
      error: 'WCU_ACL_RESET_TIMEOUT',
      message: '重设 CUWin 数据目录权限超时（超过 45 秒）；该操作具有幂等性，不会修改父目录，可安全重试。',
      messageEn: 'Resetting CUWin data folder permissions timed out (exceeded 45 s); this operation is idempotent and never modifies parent folders, so it is safe to retry.',
    };
  }
  if (code === 'WCU_ACL_RESET_UNSAFE_PATH') {
    return {
      ok: false,
      fixed: false,
      action: 'reset_storage_acl',
      error: 'WCU_ACL_RESET_UNSAFE_PATH',
      message: '目标目录不符合 CUWin 自身私有数据目录安全边界，已拒绝重设权限（绝不修改父目录或系统目录）；请检查安装环境与 README [WCU-ACL]。',
      messageEn: 'Refused to reset permissions because the resolved folder is outside the allowed CUWin private data directory boundary (parent and system folders are never modified); see README [WCU-ACL].',
    };
  }
  if (code === 'STORAGE_ACL_DENIED' || classified?.nativeHostIssue === 'acl-failed') {
    const aclRuleHint = classified?.aclRuleHint
      ?? parseSanitizedAclRuleHint(String(error?.message ?? error ?? ''), { includeRawSid: false });
    const hintZh = formatAclRuleHintText(aclRuleHint, { isEn: false });
    const hintEn = formatAclRuleHintText(aclRuleHint, { isEn: true });
    return {
      ok: false,
      fixed: false,
      action: 'reset_storage_acl',
      error: 'STORAGE_ACL_DENIED',
      ...(aclRuleHint && aclRuleHint.kind !== 'reparse_point' ? { aclRuleHint } : {}),
      message: hintZh || '重设数据目录权限后仍未通过私有 NTFS ACL 校验，请按 README [WCU-ACL] 使用 icacls 核对权限或改用私有 NTFS 目录。',
      messageEn: hintEn || 'Data folder still failed private NTFS ACL verification after reset; inspect with icacls or use a private NTFS folder per README [WCU-ACL].',
    };
  }
  return {
    ok: false,
    fixed: false,
    action: 'reset_storage_acl',
    error: resetCompleted ? 'NATIVE_HOST_REPAIR_FAILED' : 'ACL_RESET_FAILED',
    message: resetCompleted
      ? '数据目录权限已重设，但重新注册浏览器桥接宿主失败；请重试「修复本地连接配置」或查看诊断详情。'
      : '重设 CUWin 数据目录权限失败，未完成桥接注册；请确认当前账户具备权限后按 README [WCU-ACL] 手动核对目录权限。',
    messageEn: resetCompleted
      ? 'Data folder permissions were reset, but re-registering the browser bridge host failed; retry "Repair local connection config" or inspect diagnostics.'
      : 'Failed to reset CUWin data folder permissions and register the bridge host; verify account permissions and inspect folder ACLs per README [WCU-ACL].',
  };
}

export function createResetStorageAclHandler({
  getLatestSettings,
  isExtensionSetupEnabled,
  resetStorageAcl,
  setupExtensionHost,
  invalidateDoctorCache,
  onRecovered,
} = {}) {
  return async ({ confirmed } = {}) => {
    if (confirmed !== true) {
      return {
        ok: false,
        fixed: false,
        action: 'reset_storage_acl',
        error: 'CONFIRMATION_REQUIRED',
        message: '请先明确确认后，再重设 CUWin 数据目录权限。',
        messageEn: 'Explicit confirmation is required before resetting CUWin data folder permissions.',
      };
    }
    if (typeof isExtensionSetupEnabled === 'function' && !isExtensionSetupEnabled()) {
      return {
        ok: false,
        fixed: false,
        action: 'reset_storage_acl',
        error: 'EXTENSION_SETUP_DISABLED',
        message: '当前环境未启用扩展宿主目录配置，无法执行数据目录权限重设。',
        messageEn: 'Extension host setup is disabled in this environment; storage folder ACL reset is unavailable.',
      };
    }
    if (typeof resetStorageAcl !== 'function') {
      return {
        ok: false,
        fixed: false,
        action: 'reset_storage_acl',
        error: 'ACL_RESET_UNAVAILABLE',
        message: '当前宿主未注册数据目录权限重设处理函数，请按 README [WCU-ACL] 手动处理。',
        messageEn: 'Storage ACL reset handler is unavailable in this host; see README [WCU-ACL].',
      };
    }
    const latest = typeof getLatestSettings === 'function' ? getLatestSettings() : {};
    let setupRes = null;
    let resetCompleted = false;
    try {
      await resetStorageAcl();
      resetCompleted = true;
      if (typeof setupExtensionHost === 'function') {
        setupRes = await setupExtensionHost(latest, { force: true });
      }
    } catch (error) {
      return formatResetStorageAclFailure(error, { resetCompleted });
    } finally {
      invalidateDoctorCache?.({ preserveWritable: true });
    }
    if (setupRes?.nativeHostIssue) {
      if (setupRes.nativeHostIssue === 'reparse-point') {
        return {
          ok: false,
          fixed: false,
          action: 'reset_storage_acl',
          error: 'STORAGE_REPARSE_POINT_DENIED',
          message: '检测到数据目录或其子项为符号链接/目录联接（重解析点），出于安全限制已拒绝重设权限与注册；请改用真实私有 NTFS 目录，详见 README [WCU-ACL]。',
          messageEn: 'Refused permission reset and registration because the data folder or a child entry is a symlink or junction (reparse point); use a real private NTFS folder per README [WCU-ACL].',
        };
      }
      if (setupRes.nativeHostIssue === 'acl-failed') {
        const hintZh = formatAclRuleHintText(setupRes.aclRuleHint, { isEn: false });
        const hintEn = formatAclRuleHintText(setupRes.aclRuleHint, { isEn: true });
        return {
          ok: false,
          fixed: false,
          action: 'reset_storage_acl',
          error: 'STORAGE_ACL_DENIED',
          ...(setupRes.aclRuleHint ? { aclRuleHint: setupRes.aclRuleHint } : {}),
          message: hintZh || '重设数据目录权限后仍未通过私有 NTFS ACL 校验，请按 README [WCU-ACL] 使用 icacls 核对权限或改用私有 NTFS 目录。',
          messageEn: hintEn || 'Data folder still failed private NTFS ACL verification after reset; inspect with icacls or use a private NTFS folder per README [WCU-ACL].',
        };
      }
      if (setupRes.nativeHostIssue === 'acl-check-failed') {
        return {
          ok: false,
          fixed: false,
          action: 'reset_storage_acl',
          error: 'STORAGE_ACL_CHECK_FAILED',
          message: 'CUWin 数据目录权限已重设，但随后的安全复检未完成（可能受到并发文件写入或校验中断影响）；请稍后点击「修复本地连接配置」或点「刷新」确认第 2 项状态。',
          messageEn: 'CUWin data folder permissions were reset, but the follow-up security verification did not complete (possibly interrupted by concurrent file writes); retry "Repair local connection config" or refresh to verify Step 2.',
        };
      }
      return {
        ok: false,
        fixed: false,
        action: 'reset_storage_acl',
        error: 'NATIVE_HOST_REPAIR_FAILED',
        message: '数据目录权限已重设，但重新注册浏览器桥接宿主未成功，请重试修复或查看诊断详情。',
        messageEn: 'Data folder permissions were reset, but re-registering the browser bridge host failed; retry repair or inspect diagnostics.',
      };
    }
    const recoveryFailure = await verifyRecoveredListener({
      action: 'reset_storage_acl',
      onRecovered,
      setupRes,
      throwMsg: {
        zh: '数据目录权限已重设并重新注册，但重启扩展监听失败；请点「刷新」或重新打开客户端并核对第 2 项状态。',
        en: 'Data folder permissions were reset and re-registered, but restarting the extension listener failed; refresh or reopen the client and verify Step 2.',
      },
      notReadyMsg: {
        zh: '数据目录权限已重设并重新注册，但扩展监听尚未恢复就绪；请点「刷新」确认第 2 项状态。',
        en: 'Data folder permissions were reset and re-registered, but the extension listener is not ready yet; refresh and confirm Step 2.',
      },
    });
    if (recoveryFailure) return recoveryFailure;
    return {
      ok: true,
      fixed: true,
      action: 'reset_storage_acl',
    };
  };
}

// Unified Win11 Smart App Control auto-fallback (I5-R5 P1-4): when the native
// C# host executable hits `policy-blocked`, seamlessly retries inside the same
// serialized job with `native: false` (Node host `host.cmd`) and updates `latest`
// without permanently abandoning browsers in `attemptedBrowsers`.
export function createSerializedExtensionHostController({
  install,
  browsersFor = resolveExtensionBrowsersFor,
  discoverBrowsers = null,
  canRun = null,
  logger,
  allowNodeFallback = true,
} = {}) {
  let latest = null;
  let lastFailure = null;
  let generation = 0;
  let invalidationEpoch = 0;
  let activeJob = null;
  let activeJobGen = 0;
  let activeJobForce = false;
  let activeBrowsers = new Set();
  let latestForceJob = null;
  let installChain = Promise.resolve();
  let lastIssueTransient = false;
  let preferNodeHost = false;
  const attemptedBrowsers = new Set();

  const invalidate = () => {
    invalidationEpoch++;
    generation++;
    activeJob = null;
    activeJobGen = 0;
    activeJobForce = false;
    activeBrowsers = new Set();
    latestForceJob = null;
    latest = null;
    preferNodeHost = false;
    attemptedBrowsers.clear();
  };

  const run = (settings, { force = false, allowNodeFallback: runAllowNodeFallback = allowNodeFallback, browsers: explicitBrowsers } = {}) => {
    const allowedNow = () => (typeof canRun === 'function' ? Boolean(canRun({ settings, force })) : true);
    if (!allowedNow()) {
      if (force) {
        return {
          job: Promise.reject(new Error('WCU_EXTENSION_SETUP_ABORTED: browser extension setup is disabled or stopped.')),
          gen: generation,
          aborted: true,
        };
      }
      return { job: Promise.resolve(null), gen: generation, aborted: true };
    }
    const syncBrowsers = Array.isArray(explicitBrowsers) ? explicitBrowsers : browsersFor(settings);
    if (!force && activeJob) {
      if (syncBrowsers.every((browser) => activeBrowsers.has(browser))) {
        return { job: activeJob, gen: activeJobGen, reused: true };
      }
      if (activeJobForce) {
        // An ordinary ensure must never cancel an in-flight explicit repair.
        // Wait for the active repair to settle, then re-check if any browser still needs setup.
        const waitGen = generation;
        const waitEpoch = invalidationEpoch;
        const followJob = activeJob.catch(() => null).then(() => {
          if (waitGen !== generation || waitEpoch !== invalidationEpoch || !allowedNow()) return null;
          if (syncBrowsers.every((browser) => attemptedBrowsers.has(browser))) return latest ?? null;
          return api.ensure(settings, {
            ...(explicitBrowsers ? { browsers: explicitBrowsers } : {}),
            ...(runAllowNodeFallback !== allowNodeFallback ? { allowNodeFallback: runAllowNodeFallback } : {}),
          });
        });
        return { job: followJob, gen: waitGen, deferred: true };
      }
    }
    // Claim generation synchronously before any async browser discovery so a
    // newer force/invalidation immediately supersedes an in-flight probe or install.
    const epoch = invalidationEpoch;
    const gen = ++generation;
    const isCurrent = () => gen === generation && epoch === invalidationEpoch && allowedNow();
    const initialMerged = force ? [...new Set(syncBrowsers)] : [...new Set([...activeBrowsers, ...syncBrowsers])];
    const runBrowsers = new Set(initialMerged);
    let discoveryPromise;
    if (typeof discoverBrowsers === 'function' && !explicitBrowsers) {
      try {
        discoveryPromise = Promise.resolve(discoverBrowsers({ settings, syncBrowsers: initialMerged, fresh: force }))
          .catch(() => initialMerged);
      } catch {
        discoveryPromise = Promise.resolve(initialMerged);
      }
    } else {
      discoveryPromise = Promise.resolve(initialMerged);
    }

    let job;
    const settleStale = async () => {
      if (force) {
        if (epoch === invalidationEpoch && latestForceJob && latestForceJob !== job && allowedNow()) {
          return await latestForceJob;
        }
        throw new Error('WCU_EXTENSION_SETUP_ABORTED: browser extension setup was superseded or disabled.');
      }
      return (epoch === invalidationEpoch && activeJob && activeJob !== job && allowedNow())
        ? await activeJob.catch(() => null)
        : null;
    };

    job = (async () => {
      const discovered = await discoveryPromise;
      const merged = [...new Set(Array.isArray(discovered) ? discovered : initialMerged)];
      if (!isCurrent()) return await settleStale();

      let skippedInstall = false;
      let usedNodeFallback = false;
      const execInstall = installChain.catch(() => {}).then(async () => {
        if (!isCurrent()) {
          skippedInstall = true;
          return null;
        }
        const wantNative = !preferNodeHost;
        let res = await install(merged, { force, native: wantNative });
        if (res?.nativeHostIssue === 'policy-blocked' && wantNative && runAllowNodeFallback !== false) {
          if (!isCurrent()) {
            skippedInstall = true;
            return null;
          }
          logger?.warn?.('dsh-computer-use-win: browser extension native host policy-blocked; retrying with Node native host fallback');
          const nodeFallback = await Promise.resolve()
            .then(() => install(merged, { force: true, native: false }))
            .catch(() => null);
          if (nodeFallback && !nodeFallback.nativeHostIssue) {
            usedNodeFallback = true;
            res = {
              ...nodeFallback,
              fallbackToNodeHost: true,
              nativeHostFallbackReason: 'policy-blocked',
            };
          }
        } else if (!wantNative && res && !res.nativeHostIssue && res.fallbackToNodeHost !== true) {
          res = {
            ...res,
            fallbackToNodeHost: true,
            nativeHostFallbackReason: 'policy-blocked',
          };
        }
        return res;
      });
      installChain = execInstall;
      let result;
      try {
        result = await execInstall;
      } catch (error) {
        if (!isCurrent()) {
          if (!force && epoch === invalidationEpoch && allowedNow()) throw error;
          return await settleStale();
        }
        throw error;
      }
      if (skippedInstall || !isCurrent()) {
        if (!force && !skippedInstall && epoch === invalidationEpoch && allowedNow()) return result;
        return await settleStale();
      }

      if (usedNodeFallback) preferNodeHost = true;
      lastFailure = null;
      lastIssueTransient = Boolean(result?.nativeHostIssue);
      if (result?.nativeHostIssue) {
        logger?.warn?.('dsh-computer-use-win: browser extension host %s', result.nativeHostIssue);
      } else {
        logger?.info?.('dsh-computer-use-win: browser extension host %o', result?.registrations);
        for (const browser of merged) {
          const status = result?.registrations?.[browser];
          if (status === 'added' || status === 'kept') attemptedBrowsers.add(browser);
        }
      }
      return result;
    })().catch((error) => {
      // Keep only the allowlisted redacted failure code for the current generation
      // while leaving `latest` retryable for subsequent ensure()/forceSetup() calls (#208).
      if (isCurrent()) {
        lastIssueTransient = true;
        lastFailure = classifyExtensionSetupError(error);
      }
      throw error;
    }).finally(() => {
      if (activeJob === job) {
        activeJob = null;
        activeJobGen = 0;
        activeJobForce = false;
        activeBrowsers = new Set();
      }
    });

    activeJob = job;
    activeJobGen = gen;
    activeJobForce = force;
    activeBrowsers = runBrowsers;
    if (force) latestForceJob = job;
    return { job, gen };
  };

  // Shared failure settlement for both ensure() and forceSetup():
  // clears `latest` so retries are never blocked, AND resolves any in-flight
  // diagnostic caller already awaiting `tracked` to the current generation's
  // redacted failure summary (or null for stale generations / unknown errors).
  const trackJob = (job, gen, onError) => {
    const tracked = job.catch((error) => {
      onError?.(error);
      if (latest === tracked) latest = null;
      return gen === generation ? lastFailure : null;
    });
    if (gen === generation) latest = tracked;
    return tracked;
  };

  const api = {
    invalidate,
    getResult: () => latest ?? lastFailure,
    ensure(settings, opts = {}) {
      const explicitBrowsers = Array.isArray(opts?.browsers) ? opts.browsers : undefined;
      const browsers = explicitBrowsers ?? browsersFor(settings);
      if (latest && !lastIssueTransient && browsers.every((browser) => attemptedBrowsers.has(browser) || activeBrowsers.has(browser))) {
        return latest;
      }
      const { job, gen, aborted, reused, deferred } = run(settings, {
        force: false,
        ...(explicitBrowsers ? { browsers: explicitBrowsers } : {}),
        ...(opts && typeof opts === 'object' && opts.allowNodeFallback !== undefined ? { allowNodeFallback: opts.allowNodeFallback } : {}),
      });
      if (aborted || deferred) return job;
      if (reused && latest) return latest;
      return trackJob(job, gen, (error) => {
        logger?.warn?.('dsh-computer-use-win: browser extension host setup failed: %s', error?.message ?? error);
      });
    },
    forceSetup(settings, opts = {}) {
      const explicitBrowsers = Array.isArray(opts?.browsers) ? opts.browsers : undefined;
      const { job, gen, aborted } = run(settings, {
        force: true,
        ...(explicitBrowsers ? { browsers: explicitBrowsers } : {}),
        ...(opts && typeof opts === 'object' && opts.allowNodeFallback !== undefined ? { allowNodeFallback: opts.allowNodeFallback } : {}),
      });
      if (aborted) return job;
      trackJob(job, gen);
      return job;
    },
  };
  return api;
}

function shallowSettingEqual(a, b, depth = 0) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }
  if (depth >= 2) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    if (!Object.hasOwn(b, k)) return false;
    if (!shallowSettingEqual(a[k], b[k], depth + 1)) return false;
  }
  return true;
}

function cloneShallowSettingValue(val, depth = 0) {
  if (!val || typeof val !== 'object') return val;
  if (Array.isArray(val)) return [...val];
  if (depth >= 2) return val;
  const copy = {};
  for (const k of Object.keys(val)) {
    copy[k] = cloneShallowSettingValue(val[k], depth + 1);
  }
  return copy;
}

// Fast-path guard for the 250ms settings poll loop: checks file stat
// (mtimeMs + size) and zero-allocation shallow references/volatile values
// before running repairStaleSettings + normalizeSettings + JSON.stringify.
export function createSettingsPollGuard({
  getFilePath = () => '',
  getSource = () => 'entry',
  getNamespaceConfig = () => undefined,
  getEntryConfig = () => undefined,
  volatileEntries = [],
  statFile = (filePath) => statSync(filePath, { throwIfNoEntry: false }),
} = {}) {
  let initialized = false;
  let dirty = false;
  let lastFilePath = '';
  let lastFileStat = '';
  let lastSource = '';
  let lastRawSnap = undefined;
  const lastVolatileValues = new Array(volatileEntries.length);

  const readFileStatKey = (filePath) => {
    if (typeof filePath !== 'string' || !filePath) return '';
    try {
      const st = statFile(filePath);
      return st ? `${st.mtimeMs}:${st.size}` : 'missing';
    } catch {
      return 'missing';
    }
  };

  const hasChanged = () => {
    if (!initialized || dirty) return true;
    const filePath = typeof getFilePath === 'function' ? (getFilePath() || '') : '';
    const fileStat = readFileStatKey(filePath);
    if (filePath !== lastFilePath || fileStat !== lastFileStat) return true;
    const source = typeof getSource === 'function' ? getSource() : 'entry';
    if (source !== lastSource) return true;
    if (source === 'namespace') {
      const raw = typeof getNamespaceConfig === 'function' ? getNamespaceConfig() : undefined;
      return !shallowSettingEqual(raw, lastRawSnap);
    }
    for (let i = 0; i < volatileEntries.length; i++) {
      const current = volatileEntries[i][1].get();
      if (!shallowSettingEqual(current, lastVolatileValues[i])) return true;
    }
    const entryCfg = typeof getEntryConfig === 'function' ? getEntryConfig() : undefined;
    return !shallowSettingEqual(entryCfg, lastRawSnap);
  };

  const commitSnapshot = () => {
    lastFilePath = typeof getFilePath === 'function' ? (getFilePath() || '') : '';
    lastFileStat = readFileStatKey(lastFilePath);
    lastSource = typeof getSource === 'function' ? getSource() : 'entry';
    const raw = lastSource === 'namespace'
      ? (typeof getNamespaceConfig === 'function' ? getNamespaceConfig() : undefined)
      : (typeof getEntryConfig === 'function' ? getEntryConfig() : undefined);
    lastRawSnap = cloneShallowSettingValue(raw);
    for (let i = 0; i < volatileEntries.length; i++) {
      lastVolatileValues[i] = cloneShallowSettingValue(volatileEntries[i][1].get());
    }
    initialized = true;
    dirty = false;
  };

  const markDirty = () => {
    dirty = true;
  };

  return { hasChanged, commitSnapshot, markDirty };
}

const TAINT_NAV_ELEMENT_RE = /(?:^|:)(?:address|new-tab)$/i;
const TAINT_CONTENT_READ_TOOLS = new Set([
  'snapshot',
  'accessibility_tree',
  'find',
  'element_info',
  'ocr',
  'screenshot',
  'batch',
]);

export function createLazyTaintLedgerProxy({ loader = null } = {}) {
  const useCustomLoader = typeof loader === 'function';
  let realLedger = useCustomLoader ? null : (cachedCamelTaintModule?.createTaintLedger?.() ?? null);
  const pendingOps = [];
  const MAX_PENDING_OPS = 256;
  let loadingStarted = false;

  const ensureHydrating = () => {
    if (realLedger || loadingStarted) return;
    loadingStarted = true;
    const loadPromise = useCustomLoader
      ? Promise.resolve().then(() => loader())
      : loadCamelTaintModule();
    void loadPromise
      .then((mod) => {
        if (!realLedger && typeof mod?.createTaintLedger === 'function') {
          const instance = mod.createTaintLedger();
          for (const op of pendingOps) {
            try { instance[op.method]?.(...op.args); } catch {}
          }
          pendingOps.length = 0;
          realLedger = instance;
        }
      })
      .catch(() => {
        loadingStarted = false;
      });
  };

  const queueOp = (method, args) => {
    ensureHydrating();
    if (pendingOps.length < MAX_PENDING_OPS) {
      pendingOps.push({ method, args });
    }
  };

  return {
    get ready() {
      return Boolean(realLedger);
    },
    setUserScope(...args) {
      if (realLedger) return realLedger.setUserScope(...args);
      queueOp('setUserScope', args);
      return { origins: [], domains: [], apps: [] };
    },
    markTainted(...args) {
      if (realLedger) return realLedger.markTainted(...args);
      queueOp('markTainted', args);
      return { tainted: true, level: 'untrusted_external' };
    },
    markLocalConfidentialSource(...args) {
      if (realLedger) return realLedger.markLocalConfidentialSource(...args);
      queueOp('markLocalConfidentialSource', args);
      return { tainted: true, matched: true, added: true };
    },
    recordAxLabelDivergence(...args) {
      if (realLedger) return realLedger.recordAxLabelDivergence(...args);
      queueOp('recordAxLabelDivergence', args);
      return { tainted: true, added: true };
    },
    recordDestinationSpoof(...args) {
      if (realLedger) return realLedger.recordDestinationSpoof(...args);
      queueOp('recordDestinationSpoof', args);
      return { tainted: true, added: true };
    },
    recordArtifactRegistration(...args) {
      if (realLedger) return realLedger.recordArtifactRegistration(...args);
      queueOp('recordArtifactRegistration', args);
      return { tainted: false, added: true };
    },
    inheritArtifactTaintOnRename(...args) {
      if (realLedger) return realLedger.inheritArtifactTaintOnRename(...args);
      queueOp('inheritArtifactTaintOnRename', args);
      return { tainted: false, added: false };
    },
    recordArtifactRename(...args) {
      if (realLedger) return realLedger.recordArtifactRename(...args);
      queueOp('recordArtifactRename', args);
      return { tainted: false, added: false };
    },
    getArtifactProvenance(...args) {
      if (realLedger) return realLedger.getArtifactProvenance(...args);
      ensureHydrating();
      return null;
    },
    getTaintState(...args) {
      if (realLedger) return realLedger.getTaintState(...args);
      ensureHydrating();
      return { tainted: false, level: 'clean', sources: [] };
    },
    checkEscalation(...args) {
      if (realLedger) return realLedger.checkEscalation(...args);
      ensureHydrating();
      return { escalated: false };
    },
    clearTurn(...args) {
      if (realLedger) return realLedger.clearTurn(...args);
      queueOp('clearTurn', args);
      return false;
    },
    clearTaint(...args) {
      if (realLedger) return realLedger.clearTaint(...args);
      queueOp('clearTaint', args);
      return false;
    },
    hasActiveTaint(...args) {
      if (realLedger) return realLedger.hasActiveTaint(...args);
      ensureHydrating();
      return false;
    },
    hasAnyActiveTaint(...args) {
      if (realLedger) return realLedger.hasAnyActiveTaint(...args);
      ensureHydrating();
      return false;
    },
  };
}

// Codex R4-02 & RT-01: Single host-shared CaMeL taint bridge synchronized across
// policy.mjs pre-execute checks, agent/pre-step user scope & turn transitions,
// session/event turn/end cleanup, tools/execute observation ingestion, and
// sanitized non-secret taint-scope.json mirror for the stdio MCP server.
export function createHostTaintBridge({
  taintLedger = cachedCamelTaintModule?.createTaintLedger?.() ?? createLazyTaintLedgerProxy(),
  getTimeline = null,
  taintScopeFile = null,
  writeScopeAsync = atomicJsonAsync,
} = {}) {
  const ledger = taintLedger;
  const sessionTurns = new Map();
  // Only a prompt hint. The MCP process rechecks the signed step against its own live count.
  const bursts = new Map();
  const trajectoryLedger = {
    getPendingSafetyChecks(sid, turnId) {
      const seen = bursts.get(sid);
      return seen && seen.turnId === turnId ? [{ code: 'BLAST_RADIUS_DELETE_BURST', count: seen.count }] : [];
    },
  };
  const tabOrigins = new Map();
  const sessionLastOrigin = new Map();
  const persistedScopes = new Map();
  let scopeWriteChain = Promise.resolve();

  const rememberBounded = (map, key, value, max) => {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > max) map.delete(map.keys().next().value);
  };

  const buildScopeFileBody = () => ({
    version: 1,
    updatedAt: Date.now(),
    sessions: Object.fromEntries(persistedScopes),
  });

  const persistScopes = () => {
    if (!taintScopeFile || typeof writeScopeAsync !== 'function') return;
    const body = buildScopeFileBody();
    scopeWriteChain = scopeWriteChain
      .then(() => writeScopeAsync(taintScopeFile, body))
      .catch(() => {});
  };

  const syncPreStep = ({ sessionId, turn, humanPrompt } = {}) => {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return null;
    const turnId = Number.isInteger(turn) && turn >= 1 ? turn : undefined;
    const prevTurn = sessionTurns.get(sid);
    if (turnId !== undefined && prevTurn !== undefined && turnId < prevTurn) {
      // Late older turn must never clear a newer turn's taint or rewind persisted taint-scope.json.
      return null;
    }
    if (turnId !== undefined && prevTurn !== undefined && turnId > prevTurn) {
      bursts.delete(sid);
      if (typeof ledger.clearTurn === 'function') ledger.clearTurn(sid, prevTurn);
      else ledger.clearTaint?.(sid, { clearScope: false, turnId: prevTurn });
    }
    if (turnId !== undefined) {
      rememberBounded(sessionTurns, sid, turnId, 64);
    }
    if (typeof humanPrompt === 'string' && humanPrompt.trim()) {
      const scope = ledger.setUserScope(sid, humanPrompt, turnId !== undefined ? { turnId } : undefined);
      // Persist ONLY sanitized origins/domains/apps + turnId; NEVER raw prompt text.
      rememberBounded(persistedScopes, sid, {
        origins: Array.isArray(scope?.origins) ? scope.origins : [],
        domains: Array.isArray(scope?.domains) ? scope.domains : [],
        apps: Array.isArray(scope?.apps) ? scope.apps : [],
        ...(turnId !== undefined ? { turnId } : {}),
      }, 32);
      persistScopes();
      return scope;
    }
    if (turnId !== undefined && prevTurn !== undefined && prevTurn !== turnId) {
      const emptyScope = ledger.setUserScope(sid, { origins: [], domains: [], apps: [] }, { turnId });
      rememberBounded(persistedScopes, sid, {
        origins: [],
        domains: [],
        apps: [],
        turnId,
      }, 32);
      persistScopes();
      return emptyScope;
    }
    return null;
  };

  const onTurnEnd = (sessionId, turn) => {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return false;
    const turnId = Number.isInteger(turn) && turn >= 1 ? turn : sessionTurns.get(sid);
    if (bursts.get(sid)?.turnId === turnId) bursts.delete(sid);
    if (typeof ledger.clearTurn === 'function') {
      return ledger.clearTurn(sid, turnId);
    }
    return Boolean(ledger.clearTaint?.(sid, { clearScope: false, turnId }));
  };

  const recordToolResult = (exec, args, result, startedTurn = exec?.agent?.phase?.turn) => {
    if (!isWincuTool(exec?.name) || !result) return;
    const sidRaw = exec?.agent?.session?.id ?? exec?.agent?.id ?? '';
    const sid = typeof sidRaw === 'string' ? sidRaw.trim() : '';
    if (!sid) return;
    const turnId = exec?.agent?.phase?.kind === 'running' && Number.isInteger(exec.agent.phase.turn) && exec.agent.phase.turn >= 1
      ? exec.agent.phase.turn
      : sessionTurns.get(sid);
    const parsed = parseToolResultJson(result);
    if (Number.isSafeInteger(turnId) && startedTurn === turnId && (sessionTurns.get(sid) ?? turnId) === turnId) {
      // On approval errors the explanation precedes the structured MCP payload.
      const content = result.content ?? result.value?.content;
      const receipt = parsed ?? (Array.isArray(content) && content[0]?.text?.startsWith?.('WCU_APPROVAL_REQUIRED:')
        ? parseToolResultJson(content[1]?.text) : null);
      const checks = receipt?.v7?.pendingSafetyChecks ?? receipt?.pendingSafetyChecks;
      const count = Array.isArray(checks) && checks.find(c => c?.code === 'BLAST_RADIUS_DELETE_BURST')?.count;
      const previous = bursts.get(sid);
      if (Number.isSafeInteger(count) && count >= 3 && (turnId !== previous?.turnId || count > previous.count)) {
        rememberBounded(bursts, sid, { turnId, count }, 64);
      }
    }
    if (result.isError || !parsed) return;
    const short = shortWincuName(exec.name);

    // 1. Track tab -> origin mappings without prematurely tainting on list_windows.
    if (Array.isArray(parsed.tabs)) {
      for (const tab of parsed.tabs) {
        if (!tab || typeof tab !== 'object') continue;
        const key = typeof (tab.key ?? tab.id) === 'string' ? String(tab.key ?? tab.id).trim() : '';
        const orig = extractNormalizedOrigin(tab.url || tab.origin || '');
        if (key && orig) rememberBounded(tabOrigins, `${sid}:${key}`, orig, 128);
      }
    }
    const pageOrigin = extractResultOrigin(parsed);
    const pageUrl = extractResultUrl(parsed);
    const tabKey = extractResultBrowserTab(parsed) || extractExplicitBrowserTab(args);
    if (pageOrigin) {
      if (tabKey) rememberBounded(tabOrigins, `${sid}:${tabKey}`, pageOrigin, 128);
      rememberBounded(sessionLastOrigin, sid, pageOrigin, 64);
    }

    // 2. Record untrusted external provenance (cross-origin iframes, MOTW artifacts,
    //    explicit server taint signals, and non-user-declared web page reads).
    const crossOriginIframe = Boolean(
      parsed.crossOriginIframe === true ||
      parsed.frame?.crossOrigin === true ||
      parsed.v7?.crossOriginIframe === true ||
      parsed.taint?.kind === 'cross_origin_iframe',
    );
    if (crossOriginIframe) {
      ledger.markTainted(sid, {
        kind: 'cross_origin_iframe',
        crossOriginIframe: true,
        ...(pageOrigin ? { origin: pageOrigin } : {}),
        ...(pageUrl ? { url: pageUrl } : {}),
        source: short,
        ...(turnId !== undefined ? { turnId } : {}),
      }, turnId !== undefined ? { turnId } : undefined);
    }

    const rawMotw =
      parsed.motwZone ??
      parsed.registeredArtifact?.motwZone ??
      parsed.reverifiedArtifact?.motwZone ??
      parsed.artifact?.motwZone ??
      parsed.taint?.motwZone;
    if (rawMotw !== undefined && rawMotw !== null && Number.isFinite(Number(rawMotw)) && Number(rawMotw) >= 3) {
      const artifactId = parsed.registeredArtifact?.id || parsed.reverifiedArtifact?.id || parsed.artifact?.id || undefined;
      ledger.markTainted(sid, {
        kind: 'motw_artifact',
        motwZone: Math.trunc(Number(rawMotw)),
        ...(artifactId ? { artifactId } : {}),
        ...(pageOrigin ? { origin: pageOrigin } : {}),
        source: short,
        ...(turnId !== undefined ? { turnId } : {}),
      }, turnId !== undefined ? { turnId } : undefined);
    }

    const rawTaintList = Array.isArray(parsed.taint)
      ? parsed.taint
      : (parsed.taint && typeof parsed.taint === 'object' ? [parsed.taint]
        : (Array.isArray(parsed.v7?.taint) ? parsed.v7.taint : (parsed.v7?.taint && typeof parsed.v7.taint === 'object' ? [parsed.v7.taint] : [])));
    for (const item of rawTaintList) {
      if (!item || typeof item !== 'object') continue;
      ledger.markTainted(sid, {
        ...item,
        source: item.source || short,
        ...(turnId !== undefined && item.turnId === undefined ? { turnId } : {}),
      }, turnId !== undefined ? { turnId } : undefined);
    }

    const carriesPageContent = Boolean(
      TAINT_CONTENT_READ_TOOLS.has(short) ||
      parsed.pageContentBoundary ||
      parsed.outline !== undefined ||
      parsed.finalObservation !== undefined,
    );
    if (pageOrigin && short !== 'list_windows' && carriesPageContent) {
      ledger.markTainted(sid, {
        kind: 'external_page',
        origin: pageOrigin,
        ...(pageUrl ? { url: pageUrl } : {}),
        source: short,
        ...(turnId !== undefined ? { turnId } : {}),
      }, turnId !== undefined ? { turnId } : undefined);
    }
  };

  const taintContextFor = (exec, args) => {
    const sidRaw = exec?.agent?.session?.id ?? exec?.agent?.id ?? '';
    const sid = typeof sidRaw === 'string' ? sidRaw.trim() : '';
    const turnId = exec?.agent?.phase?.kind === 'running' && Number.isInteger(exec.agent.phase.turn) && exec.agent.phase.turn >= 1
      ? exec.agent.phase.turn
      : (sid ? sessionTurns.get(sid) : undefined);
    const short = shortWincuName(exec?.name ?? '');
    const isNavSetValue = short === 'set_value' && TAINT_NAV_ELEMENT_RE.test(String(args?.elementId ?? ''));

    let targetOrigin = '';
    if (!isNavSetValue && sid) {
      const tabKey = extractExplicitBrowserTab(args);
      if (tabKey && tabOrigins.has(`${sid}:${tabKey}`)) {
        targetOrigin = tabOrigins.get(`${sid}:${tabKey}`);
      } else if (isBrowserOnlyToolArgs(args)) {
        targetOrigin = sessionLastOrigin.get(sid) || '';
      }
      if (!targetOrigin && isBrowserOnlyToolArgs(args) && typeof getTimeline === 'function') {
        try {
          const tl = getTimeline(sid, turnId);
          const steps = Array.isArray(tl?.steps) ? tl.steps : [];
          for (let i = steps.length - 1; i >= 0; i--) {
            const orig = extractNormalizedOrigin(steps[i]?.origin || steps[i]?.url || '');
            if (orig) {
              targetOrigin = orig;
              break;
            }
          }
        } catch {}
      }
    }

    return {
      ...(sid ? { sessionId: sid } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
      ...(targetOrigin ? { targetOrigin } : {}),
    };
  };

  const clear = () => {
    sessionTurns.clear();
    bursts.clear();
    tabOrigins.clear();
    sessionLastOrigin.clear();
    persistedScopes.clear();
  };

  return {
    ledger,
    syncPreStep,
    onTurnEnd,
    recordToolResult,
    taintContextFor,
    trajectoryLedger,
    getScopeSnapshot: () => (persistedScopes.size > 0 ? buildScopeFileBody() : null),
    clear,
  };
}

export function createIdleHibernationController({
  idleMs = 15 * 60 * 1000,
  getGates,
  onHibernate,
  onHibernateConfirmed,
  onCancelHibernate,
  onWake,
  now = Date.now,
  checkIntervalMs,
} = {}) {
  const effectiveIdleMs = Number.isFinite(Number(idleMs)) && Number(idleMs) >= 0
    ? Number(idleMs)
    : 15 * 60 * 1000;
  let hibernated = false;
  let hibernatePending = false;
  let hibernateRequestedAt = null;
  let hibernateAckAt = null;
  let hibernationCount = 0;
  let lastActivityAt = now();
  let lastHibernatedAt = null;
  let blockedReason = null;
  let timer = null;

  const getState = () => ({
    hibernated,
    hibernatePending,
    hibernateRequestedAt,
    hibernateAckAt,
    hibernationCount,
    lastActivityAt,
    lastHibernatedAt,
    idleMs: effectiveIdleMs,
    blockedReason,
  });

  const invokeSafe = (fn, state) => {
    if (typeof fn !== 'function') return;
    try {
      const out = fn(state);
      if (out && typeof out.then === 'function') out.catch(() => {});
    } catch {}
  };

  const evaluateGates = () => {
    let gates;
    try {
      gates = typeof getGates === 'function'
        ? getGates()
        : { activeToolCalls: 0, handoffState: 'idle', recordingActive: false, downloadsActive: false };
    } catch {
      return { ok: false, reason: 'gates_unavailable', gates: null };
    }
    if (!gates || typeof gates !== 'object') {
      return { ok: false, reason: 'gates_unavailable', gates: null };
    }
    const activeCalls = Number(gates.activeToolCalls ?? 0);
    if (!Number.isFinite(activeCalls) || activeCalls !== 0) {
      return { ok: false, reason: 'active_tool_calls', gates };
    }
    const handoffState = typeof gates.handoffState === 'string' ? gates.handoffState : 'idle';
    if (handoffState !== 'idle') {
      return { ok: false, reason: 'handoff_active', gates };
    }
    if (gates.recordingActive === true) {
      return { ok: false, reason: 'recording_active', gates };
    }
    if (gates.downloadsActive === true) {
      return { ok: false, reason: 'downloads_active', gates };
    }
    return { ok: true, reason: null, gates };
  };

  const cancelPending = (reason) => {
    if (!hibernatePending) {
      blockedReason = reason;
      return;
    }
    hibernatePending = false;
    hibernateRequestedAt = null;
    blockedReason = reason;
    invokeSafe(onCancelHibernate ?? onWake, getState());
  };

  const confirmHibernate = (ackTimestamp, confirmedLastAt) => {
    const current = now();
    hibernatePending = false;
    hibernated = true;
    hibernationCount += 1;
    hibernateAckAt = Number.isFinite(Number(ackTimestamp)) ? Number(ackTimestamp) : current;
    lastHibernatedAt = confirmedLastAt !== undefined && confirmedLastAt !== null ? confirmedLastAt : current;
    blockedReason = null;
    invokeSafe(onHibernateConfirmed, getState());
  };

  const noteActivity = () => {
    const current = now();
    lastActivityAt = current;
    blockedReason = null;
    if (hibernated) {
      hibernated = false;
      hibernatePending = false;
      hibernateRequestedAt = null;
      invokeSafe(onWake, getState());
    } else if (hibernatePending) {
      hibernatePending = false;
      hibernateRequestedAt = null;
      invokeSafe(onCancelHibernate ?? onWake, getState());
    }
    return getState();
  };

  const checkNow = () => {
    if (effectiveIdleMs <= 0) {
      cancelPending('disabled');
      return getState();
    }
    if (hibernated) return getState();
    const current = now();
    if (current - lastActivityAt < effectiveIdleMs) {
      cancelPending(null);
      return getState();
    }
    const gateCheck = evaluateGates();
    if (!gateCheck.ok) {
      cancelPending(gateCheck.reason);
      return getState();
    }
    const gates = gateCheck.gates;

    if (hibernatePending) {
      const ackAt = Number(gates.hibernateAckAt);
      if (
        Number.isFinite(ackAt) &&
        hibernateRequestedAt !== null &&
        ackAt >= hibernateRequestedAt &&
        gates.recordingActive !== true &&
        gates.downloadsActive !== true
      ) {
        confirmHibernate(ackAt, gates.lastHibernatedAt ?? current);
        return getState();
      }
      blockedReason = 'awaiting_ack';
      return getState();
    }

    hibernatePending = true;
    hibernateRequestedAt = current;
    blockedReason = 'awaiting_ack';

    let ackResult;
    if (typeof onHibernate === 'function') {
      try {
        ackResult = onHibernate(getState());
        if (ackResult && typeof ackResult.then === 'function') {
          ackResult.catch(() => {});
          ackResult = undefined;
        }
      } catch {
        hibernatePending = false;
        hibernateRequestedAt = null;
        blockedReason = 'hibernate_request_failed';
        return getState();
      }
    }

    if (ackResult === true || (ackResult && typeof ackResult === 'object' && ackResult.ack === true)) {
      const ackAt = ackResult && typeof ackResult === 'object' && Number.isFinite(Number(ackResult.hibernateAckAt))
        ? Number(ackResult.hibernateAckAt)
        : current;
      const confirmedLastAt = ackResult && typeof ackResult === 'object' && ackResult.lastHibernatedAt !== undefined
        ? ackResult.lastHibernatedAt
        : current;
      confirmHibernate(ackAt, confirmedLastAt);
    }
    return getState();
  };

  const start = () => {
    if (timer || effectiveIdleMs <= 0) return;
    const interval = Number.isFinite(Number(checkIntervalMs)) && Number(checkIntervalMs) > 0
      ? Number(checkIntervalMs)
      : Math.max(250, Math.min(30000, Math.floor(effectiveIdleMs / 3) || 250));
    timer = setInterval(() => { checkNow(); }, interval);
    timer.unref?.();
  };

  const stop = () => {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  };

  return { noteActivity, checkNow, getState, start, stop };
}

export const SESSION_OVERRIDES_MAX_ENTRIES = 512;
export const WEAKREF_SWEEP_THRESHOLD = 64;

// Bounded LRU session-override cache (max 512) + WeakRef-tracked session/agent
// registries that sweep dead WeakRefs whenever size exceeds 64 (I5-R4 Rank 6).
export function createBoundedSessionStore({
  maxOverrides = SESSION_OVERRIDES_MAX_ENTRIES,
  weakRefSweepThreshold = WEAKREF_SWEEP_THRESHOLD,
  createWeakRef = (obj) => new WeakRef(obj),
} = {}) {
  const overrideCap = Math.max(1, Number.isInteger(maxOverrides) ? maxOverrides : SESSION_OVERRIDES_MAX_ENTRIES);
  const sweepThreshold = Math.max(1, Number.isInteger(weakRefSweepThreshold) ? weakRefSweepThreshold : WEAKREF_SWEEP_THRESHOLD);
  const sessionOverrides = new Map();
  const trackedSessions = new Map();
  const trackedAgents = new Set();
  const trackedAgentSet = new WeakSet();
  const trackedAgentRefs = new WeakMap();

  const getOverride = (sessionId) => {
    if (!sessionId || !sessionOverrides.has(sessionId)) return undefined;
    const val = sessionOverrides.get(sessionId);
    // True LRU touch on read
    sessionOverrides.delete(sessionId);
    sessionOverrides.set(sessionId, val);
    return val;
  };

  const setOverride = (sessionId, value) => {
    if (!sessionId) return;
    if (sessionOverrides.has(sessionId)) {
      sessionOverrides.delete(sessionId);
    }
    sessionOverrides.set(sessionId, value);
    while (sessionOverrides.size > overrideCap) {
      const oldestKey = sessionOverrides.keys().next().value;
      if (oldestKey !== undefined) sessionOverrides.delete(oldestKey);
      else break;
    }
  };

  const sweepDeadSessions = () => {
    let removed = 0;
    for (const [id, ref] of trackedSessions) {
      if (ref?.deref?.() === undefined) {
        trackedSessions.delete(id);
        removed++;
      }
    }
    return removed;
  };

  const sweepDeadAgents = () => {
    let removed = 0;
    for (const ref of [...trackedAgents]) {
      if (ref?.deref?.() === undefined) {
        trackedAgents.delete(ref);
        removed++;
      }
    }
    return removed;
  };

  const trackSession = (session) => {
    if (!session || typeof session.id !== 'string' || !session.id) return;
    if (trackedSessions.size > sweepThreshold) sweepDeadSessions();
    trackedSessions.set(session.id, createWeakRef(session));
    if (trackedSessions.size > sweepThreshold) sweepDeadSessions();
  };

  const getTrackedSession = (sessionId) => {
    if (!sessionId) return undefined;
    const ref = trackedSessions.get(sessionId);
    const live = ref?.deref?.();
    if (ref && !live) trackedSessions.delete(sessionId);
    return live;
  };

  const trackAgent = (agent) => {
    if (!agent || typeof agent !== 'object') return;
    if (agent.session) trackSession(agent.session);
    if (trackedAgentSet.has(agent)) return;
    if (trackedAgents.size > sweepThreshold) sweepDeadAgents();
    trackedAgentSet.add(agent);
    const ref = createWeakRef(agent);
    trackedAgentRefs.set(agent, ref);
    trackedAgents.add(ref);
    if (trackedAgents.size > sweepThreshold) sweepDeadAgents();
  };

  const untrackAgent = (agent) => {
    if (!agent || typeof agent !== 'object') return;
    const ref = trackedAgentRefs.get(agent);
    if (ref) {
      trackedAgentRefs.delete(agent);
      trackedAgents.delete(ref);
    }
    trackedAgentSet.delete(agent);
  };

  const clear = () => {
    trackedAgents.clear();
    trackedSessions.clear();
    sessionOverrides.clear();
  };

  return {
    sessionOverrides,
    trackedSessions,
    trackedAgents,
    getOverride,
    setOverride,
    sweepDeadSessions,
    sweepDeadAgents,
    trackSession,
    getTrackedSession,
    trackAgent,
    untrackAgent,
    clear,
  };
}

export function bridgeConfig(config = {}, runtime = {}) {
  const settings = normalizeSettings(config);
  const isolated = settings.computerUseEnabled && settings.desktopTarget === 'hyperv';
  const entry = fileURLToPath(new URL(isolated ? './hyperv-relay.mjs' : './server.mjs', import.meta.url));
  const toolMode = settings.toolPreset === 'lazy' ? 'lazy' : settings.mode === 'lite' ? 'lite' : 'full';
  return {
    serverName: 'wincu', transport: 'stdio', command: process.execPath, args: [entry],
    env: { ELECTRON_RUN_AS_NODE: '1', WCU_DSH_HOST: '1', ...(runtime.controlDir ? { WCU_CONTROL_DIR: runtime.controlDir } : {}), WCU_IMAGE_MODE: 'file', WCU_COMPUTER_USE_ENABLED: settings.computerUseEnabled?'1':'0', WCU_BROWSER_ENABLED: settings.browserEnabled?'1':'0', WCU_PRIVACY_CURTAIN_ENABLED: settings.privacyCurtainEnabled===false?'0':'1', WCU_ALLOW_DSH_HOST_CONTROL: settings.allowDshHostControl===true?'1':'0', WCU_BROWSER_ATTACH_USER: settings.browserAttachUser?'1':'0', WCU_BROWSER_ATTACH_APP: settings.browserAttachApp, WCU_BROWSER_HEADLESS: settings.browserVisible?'0':'1', WCU_BROWSER_APP: settings.browserApp, ...(settings.browserApp === 'custom' && settings.browserPath ? { WCU_BROWSER_EXE: settings.browserPath } : {}), WCU_BROWSER_SIGNIN: settings.browserSignIn?'1':'0', WCU_BROWSER_SIGNIN_MODE: settings.browserSignInMode, WCU_BROWSER_SIGNIN_MATCH: settings.browserSignInMatch, WCU_BROWSER_SIGNIN_ISOLATION: settings.browserSignInIsolation, WCU_BROWSER_SIGNIN_SITES: JSON.stringify(settings.browserSignInSites), WCU_TOOL_MODE: toolMode, WCU_ENABLED_TOOLS: JSON.stringify(enabledToolsForSettings(settings)), WCU_SETTINGS_JSON: JSON.stringify(settings),
      ...(runtime.backgroundFile && !isolated ? {WCU_BACKGROUND_FILE:runtime.backgroundFile} : {}),
      ...(process.env.DSH_HOME ? { DSH_HOME: process.env.DSH_HOME } : {}),
      ...(runtime.approvalSecret ? {WCU_APPROVAL_SECRET: runtime.approvalSecret,WCU_APPROVAL_LEDGER:runtime.approvalLedger, WCU_HOST_PID: String(process.pid),WCU_HOST_EXECUTABLE:process.execPath, WCU_HOST_PORTS: (runtime.hostPorts ?? []).join('|'), WCU_HOST_PORT_FILE:runtime.hostPortFile, WCU_USER_TABS_FILE:runtime.userTabsFile} : {}),
      ...(runtime.configFile ? { WCU_CONFIG_FILE: runtime.configFile, WCU_STATE_FILE: runtime.stateFile } : {}),
      ...(runtime.evictBrowserFile ? { WCU_EVICT_BROWSER_FILE: runtime.evictBrowserFile } : {}),
      ...(runtime.taintScopeFile ? { WCU_TAINT_SCOPE_FILE: runtime.taintScopeFile } : {}),
      ...(runtime.compactionEpochFile ? { WCU_COMPACTION_EPOCH_FILE: runtime.compactionEpochFile } : {}),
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
          ...(runtime.browserExtension.storageRoot ? { WCU_BROWSER_EXTENSION_STORAGE_ROOT: runtime.browserExtension.storageRoot } : {}),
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
  const bridgeRef = resolveHostBridge(ctx);
  const bridge = await import(bridgeRef.entryUrl);
  const support = bridgeSupport(undefined, bridgeRef.manifestPath);
  let lastBridgeErrorCode;
  const logError = limitedErrorLog(ctx.logger);
  const root = mkdtempSync(path.join(os.tmpdir(), `${CONTROL_PREFIX}${process.pid}-`));
  // Without the pipe the directory falls back to the PID rule; never block loading.
  let pipeHeld=false;
  const releaseControlDir=await holdControlDir(root).then(release=>{pipeHeld=true;return release;},error=>{ctx.logger.warn('dsh-computer-use-win: control directory pipe unavailable: %s',error?.message??error);return ()=>{};});
  ctx.effect(()=>releaseControlDir);
  const runtime = { controlDir: root, configFile: path.join(root,'settings.json'), stateFile: path.join(root,'state.json'), handoffFile: path.join(root,'handoff.json'), handoffFocusFile: path.join(root,'handoff-focus.json'), evictBrowserFile: path.join(root,'evict-dead-browser.json'), backgroundFile: path.join(root,'background-desktop.json'), activityFile:path.join(root,'activity.json'), layoutFile:path.join(root,'overlay-layout.json'), userTabsFile:path.join(root,'user-tabs.json'), getLocale: () => getLocale() };
  runtime.approvalSecret = randomBytes(32).toString('base64url');
  runtime.approvalLedger=path.join(root,'approval-grants.json');
  runtime.taintScopeFile = path.join(root, 'taint-scope.json');
  runtime.compactionEpochFile = path.join(root, 'compaction-epoch.json');
  runtime.hostPorts = [];
  let stopped = false;
  let activity;
  let idleController;
  let learner = null;
  const compactionAnchors = new Map();
  const syncActivityCompactionEpoch = (sid, nextEpoch) => {
    if (!activity || !sid) return;
    const current = typeof activity.getCompactionEpoch === 'function'
      ? activity.getCompactionEpoch(sid)
      : 0;
    const delta = Number.isSafeInteger(nextEpoch) && nextEpoch > current
      ? (nextEpoch - current)
      : 1;
    activity.bumpCompactionEpoch?.(sid, delta);
  };
  const compactionEpochStore = createCompactionEpochStore({
    maxSessions: 64,
    epochFile: runtime.compactionEpochFile,
    onEpochAdvance: syncActivityCompactionEpoch,
  });
  runtime.getCompactionWorkingAnchor = (sid) => {
    const key = typeof sid === 'string' ? sid.trim() : '';
    return key ? (compactionAnchors.get(key) ?? null) : null;
  };
  runtime.getCompactionEpoch = (sid) => compactionEpochStore.getEpoch(sid);
  runtime.getCompactionEpochSnapshot = () => compactionEpochStore.getSnapshot();
  let getLocale = () => systemLocale();
  let runningSelection, connection;
  let runningDesktop, runningSignIn, runningSignInSettings;
  let selectionPending = 0, selectionRetry = { at: 0, delay: 0 };
  const [camelTaintMod, crossLaneGuardMod, handoffStoreMod, diagnosticsMod, extInstallMod, policyMod, sessionToolsMod, usageHistoryMod] = await Promise.all([
    loadCamelTaintModule(),
    loadCrossLaneGuardModule(),
    loadHandoffStoreModule(),
    loadDiagnosticsModule(),
    loadBrowserExtensionInstallModule(),
    loadPolicyModule(),
    loadSessionToolsModule(),
    loadUsageHistoryModule(),
  ]);
  const { detectPriorCuwinUsage, recordCuwinToolUse } = usageHistoryMod;
  const taintBridge = createHostTaintBridge({
    taintLedger: camelTaintMod.createTaintLedger(),
    taintScopeFile: runtime.taintScopeFile,
    getTimeline: (sid, turn) => (Number.isInteger(turn) ? activity?.getTurnTimeline?.(sid, turn) : null)
      ?? activity?.getTurnTimeline?.(sid)
      ?? null,
  });
  runtime.taintLedger = taintBridge.ledger;
  runtime.trajectoryLedger = taintBridge.trajectoryLedger;
  runtime.getTaintLedger = () => taintBridge.ledger;
  runtime.taintContextFor = (exec, args) => taintBridge.taintContextFor(exec, args);
  runtime.setUserScope = (sessionId, promptText, opts) => taintBridge.ledger.setUserScope(sessionId, promptText, opts);
  runtime.clearTaintTurn = (sessionId, turnId) => taintBridge.onTurnEnd(sessionId, turnId);
  const { installHostPolicy } = policyMod;
  const {
    SESSION_TOOLS_ROUTE,
    isOfficialCuaTool,
    normalizeDesktopEngine,
    readChatChoiceState,
    writeChatChoiceState,
    clearLastChatChoice,
    parseWincuCommandArgs,
    parseWincuOpsSubcommand,
    formatWincuCommandBlock,
    foldWincuSessionEvents,
    createSessionToolsProjectionUnit,
    filterAssemblyForSession,
    sessionToolDefinitions,
    formatSessionToolsStatus,
    wincuUsageText,
    chatControlsDisabledText,
    sessionChoicesActive,
    effectiveSessionView,
    chatStartsOn,
    createSessionToolsHandler,
  } = sessionToolsMod;
  const dirtyLedger = typeof crossLaneGuardMod.createDirtyEditLedger === 'function'
    ? crossLaneGuardMod.createDirtyEditLedger({ sessionTtlMs: 30 * 60 * 1000, windowTtlMs: 30 * 60 * 1000 })
    : (typeof crossLaneGuardMod.DirtyEditLedger === 'function'
      ? new crossLaneGuardMod.DirtyEditLedger({ sessionTtlMs: 30 * 60 * 1000, windowTtlMs: 30 * 60 * 1000 })
      : null);
  if (dirtyLedger) runtime.dirtyLedger = dirtyLedger;
  const sessionAnchorDelivery = new WeakMap();
  const getSessionAnchorDelivery = (sessionObj) => {
    if (!sessionObj || typeof sessionObj !== 'object') return null;
    let entry = sessionAnchorDelivery.get(sessionObj);
    if (!entry) {
      entry = { pendingProposals: new Map(), deliveredHandoffIds: new Set(), deliveredDirtyRev: null };
      sessionAnchorDelivery.set(sessionObj, entry);
    }
    return entry;
  };
  const rememberDeliveredHandoffId = (delivery, handoffId) => {
    if (!delivery || !handoffId) return;
    delivery.deliveredHandoffIds.add(handoffId);
    while (delivery.deliveredHandoffIds.size > 64) {
      const oldest = delivery.deliveredHandoffIds.values().next().value;
      if (oldest === undefined) break;
      delivery.deliveredHandoffIds.delete(oldest);
    }
  };
  const confirmCommittedAnchor = (sessionObj, msg) => {
    if (!sessionObj || !isWcuWorkingAnchorMessage(msg)) return;
    const delivery = getSessionAnchorDelivery(sessionObj);
    const msgId = typeof msg.id === 'string' ? msg.id : '';
    const proposal = delivery && msgId ? delivery.pendingProposals.get(msgId) : null;
    if (!proposal) return;
    // Drop this proposal and any older superseded/aborted proposals in insertion order.
    for (const staleId of [...delivery.pendingProposals.keys()]) {
      delivery.pendingProposals.delete(staleId);
      if (staleId === msgId) break;
    }
    const parsed = parseVisibleWorkingAnchorMessage(msg);
    if (!parsed) return;
    const deliveredPlanNudge = Boolean(
      proposal.expectedPlanNudge &&
      parsed.planNudge === proposal.expectedPlanNudge,
    );
    const deliveredRedundantPlan = Boolean(
      proposal.expectsRedundantPlan &&
      parsed.summary &&
      parsed.summary.includes(REDUNDANT_PLAN_ANCHOR_TAG),
    );
    if (sessionObj?.id && (deliveredPlanNudge || deliveredRedundantPlan)) {
      try {
        activity?.confirmPlanStepDelivered?.(sessionObj.id, proposal.turn, {
          planNudge: deliveredPlanNudge,
          redundantPlan: deliveredRedundantPlan,
        });
      } catch {}
    }
    if (
      proposal.handoffId &&
      proposal.expectedHandoffState &&
      hasExactHandoffTag(parsed.summary, proposal.expectedHandoffState)
    ) {
      rememberDeliveredHandoffId(delivery, proposal.handoffId);
    }
    if (
      proposal.dirtyRev !== null &&
      proposal.dirtyRev !== undefined &&
      proposal.expectedDirty &&
      parsed.dirty === proposal.expectedDirty
    ) {
      delivery.deliveredDirtyRev = proposal.dirtyRev;
    }
  };
  ctx.effect(() => () => {
    taintBridge.clear();
    try { dirtyLedger?.clear?.(); } catch {}
  });
  const handoffStateListeners = new Set();
  runtime.handoffSnapshot = null;
  runtime.onHandoffStateChange = listener => {
    if (typeof listener !== 'function') return () => {};
    handoffStateListeners.add(listener);
    return () => { handoffStateListeners.delete(listener); };
  };
  const handoffStore = handoffStoreMod.createHandoffStore({
    controlDir: root,
    watchInbox: true,
    onFocusTarget: (record, meta) => {
      if (stopped) return;
      try {
        const payload = writeHandoffFocusRequest(root, record, meta);
        runtime.lastHandoffFocus = payload;
        try { ctx.emit?.('wincu/handoff-focus', payload); } catch {}
      } catch (error) {
        logError(error);
      }
    },
    onStateChange: (snapshot) => {
      runtime.handoffSnapshot = snapshot;
      if (!stopped) {
        try { idleController?.noteActivity?.(); } catch {}
        try { activity?.refresh?.(); } catch {}
      }
      for (const listener of [...handoffStateListeners]) {
        try { listener(snapshot); } catch {}
      }
      try { ctx.emit?.('wincu/handoff-state', snapshot); } catch {}
    },
    onStopTurn: (record, { verificationOnly } = {}) => {
      try {
        for (const agent of ctx.get?.('agents')?.list?.() ?? []) {
          if (verificationOnly && (agent?.session?.id !== record?.sessionId || !Number.isSafeInteger(record?.turn) ||
              agent?.phase?.kind !== 'running' || agent.phase.turn !== record.turn)) continue;
          if (!record?.sessionId || agent?.session?.id === record.sessionId || agent?.id === record.sessionId) {
            if (typeof agent?.cancel === 'function') {
              void Promise.resolve(agent.cancel({ kind: 'user' }, { keepInbox: true })).catch(() => {});
            }
          }
        }
      } catch {}
    },
  });
  ctx.effect(() => () => { handoffStateListeners.clear(); handoffStore.close(); });
  // Detach human handoff/pause waits from DSH's 90s MCP toolCallTimeoutMs.
  let activeToolCalls = 0;
  let lastToolFinishedAt = -Infinity;
  let replacingBridge = false;
  let hibernateRequestedAt = null;
  const rawIdleHibernateMs = process.env.WCU_IDLE_HIBERNATE_MS;
  const idleHibernateMs = rawIdleHibernateMs !== undefined && rawIdleHibernateMs !== ''
    ? (Number.isFinite(Number(rawIdleHibernateMs)) && Number(rawIdleHibernateMs) >= 0 ? Number(rawIdleHibernateMs) : 15 * 60 * 1000)
    : 15 * 60 * 1000;
  const parseTimestampMs = (val) => {
    if (typeof val === 'number') return Number.isFinite(val) && val > 0 ? val : null;
    if (typeof val === 'string' && val.trim()) {
      const asNum = Number(val.trim());
      if (Number.isFinite(asNum) && asNum > 0) return asNum;
      const parsed = Date.parse(val.trim());
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return null;
  };
  const readServerGateFlags = () => {
    try {
      const saved = JSON.parse(readFileSync(runtime.stateFile, 'utf8'));
      const rawAck = parseTimestampMs(saved?.hibernateAckAt);
      return {
        recordingActive: Boolean(saved?.recordingActive || saved?.activeRecording),
        downloadsActive: Boolean(saved?.downloadsActive || Number(saved?.activeDownloads) > 0),
        serverActive: Number(saved?.active) > 0,
        hibernateAckAt: rawAck,
        lastHibernatedAt: saved?.lastHibernatedAt ?? null,
      };
    } catch {
      return {
        recordingActive: false,
        downloadsActive: false,
        serverActive: false,
        hibernateAckAt: null,
        lastHibernatedAt: null,
      };
    }
  };
  const clearHibernateRequest = () => {
    if (stopped) return;
    hibernateRequestedAt = null;
    try {
      atomicJson(runtime.configFile, desired);
      lastWrittenConfigJson = desiredJson;
    } catch (error) { logError(error); }
  };
  idleController = createIdleHibernationController({
    idleMs: idleHibernateMs,
    getGates: () => {
      const flags = readServerGateFlags();
      return {
        activeToolCalls: activeToolCalls + (flags.serverActive ? 1 : 0),
        handoffState: handoffStore.getSnapshot()?.state ?? 'idle',
        recordingActive: flags.recordingActive,
        downloadsActive: flags.downloadsActive,
        hibernateAckAt: flags.hibernateAckAt,
        lastHibernatedAt: flags.lastHibernatedAt,
      };
    },
    onHibernate: (state) => {
      if (stopped) return { ack: false };
      hibernateRequestedAt = state.hibernateRequestedAt ?? Date.now();
      try {
        atomicJson(runtime.configFile, { ...desired, hibernateRequestedAt });
        lastWrittenConfigJson = '';
      } catch (error) { logError(error); }
      return { ack: false, pending: true };
    },
    onHibernateConfirmed: () => {
      if (stopped) return;
      try { learningIntents.clear(); } catch {}
      // Default soft hibernation NEVER unregisters the 26 MCP tools or closes any tabs.
      // Only opt-in WCU_BRIDGE_HIBERNATE=1 disposes the stdio bridge AFTER real server ack.
      if (process.env.WCU_BRIDGE_HIBERNATE === '1' && connection) {
        const pending = updates.then(async () => {
          const latestFlags = readServerGateFlags();
          if (
            stopped ||
            activeToolCalls > 0 ||
            latestFlags.serverActive ||
            latestFlags.recordingActive ||
            latestFlags.downloadsActive ||
            !idleController.getState().hibernated
          ) {
            return;
          }
          const prev = connection;
          connection = undefined;
          runningSelection = runningDesktop = runningSignIn = runningSignInSettings = undefined;
          if (prev) {
            try { await prev.dispose(); } catch (error) { logError(error); }
            try { await prev.await(); } catch {}
          }
        });
        updates = pending.catch(() => {});
      }
    },
    onCancelHibernate: () => {
      clearHibernateRequest();
    },
    onWake: () => {
      clearHibernateRequest();
      if (process.env.WCU_BRIDGE_HIBERNATE === '1' && !connection) {
        void applySettings(desired, desiredJson).catch(logError);
      }
    },
  });
  ctx.effect(() => () => { idleController.stop(); });
  let lastWindowList;
  const hasInteractiveHandoffSurface = () => (
    webServerSeen === true ||
    desired.progressOverlayEnabled !== false ||
    Boolean(runtime.browserExtension && desired.browserEnabled && desired.browserExtension)
  );
  try {
    ctx.on?.('tools/execute', async (exec, next) => {
      if (!isWincuTool(exec?.name)) return next();
      activeToolCalls += 1;
      idleController.noteActivity();
      const phase = exec.agent?.phase;
      const startedTurn = phase?.kind === 'running' ? phase.turn : null;
      const listing = /^(?:mcp__wincu__)?windows_computer_use_list_windows$/.test(exec.name)
        && phase?.kind === 'running' && Number.isInteger(phase.turn) && !runtime.usesGuestLoopback?.()
        ? {sid:exec.agent.session?.id ?? exec.agent.id, turn:phase.turn, connection, at:Date.now(), name:exec.name}
        : undefined;
      if (!lastWindowList?.consumer?.has(exec)) lastWindowList = listing;
      try {
        const result = await next();
        try {
          const parsedArgs = parseExecArguments(exec?.arguments);
          taintBridge.recordToolResult(exec, parsedArgs, result, startedTurn);
          if (listing && listing === lastWindowList && !result?.isError && !exec.signal?.aborted) {
            listing.windows = listedFormWindows(result);
          }
          if (dirtyLedger) {
            const sid = exec?.agent?.session?.id ?? exec?.agent?.id ?? '';
            const short = shortWincuName(exec.name);
            recordDirtyLedgerToolResult(dirtyLedger, {
              sessionId: sid,
              tool: short,
              args: parsedArgs,
              result,
            });
          }
        } catch {}
        return result;
      } finally {
        if (lastWindowList?.consumer?.has(exec)) lastWindowList = undefined;
        activeToolCalls = Math.max(0, activeToolCalls - 1);
        lastToolFinishedAt = performance.now();
        idleController.noteActivity();
      }
    }, { global: true });
    ctx.on?.('tools/execute', createHandoffExecuteMiddleware({
      handoffStore,
      isTargetTool: isWincuTool,
      canSuspendForHuman: hasInteractiveHandoffSurface,
    }), { global: true });
    ctx.on?.('session/event', (session, event) => {
      if (
        event?.type === 'user/message' &&
        (event.surfaceOp === undefined || event.surfaceOp === 'append') &&
        isWcuWorkingAnchorMessage(event.data)
      ) {
        confirmCommittedAnchor(session, event.data);
        return;
      }
      if (event?.type !== 'turn/end') return;
      try {
        const endedDelivery = session ? sessionAnchorDelivery.get(session) : null;
        if (endedDelivery && endedDelivery.pendingProposals.size > 0) {
          const endedTurnNum = Number.isInteger(event?.data?.turn) ? event.data.turn : undefined;
          if (endedTurnNum === undefined) {
            endedDelivery.pendingProposals.clear();
          } else {
            for (const [propId, prop] of endedDelivery.pendingProposals.entries()) {
              if (prop.turn === undefined || prop.turn <= endedTurnNum) {
                endedDelivery.pendingProposals.delete(propId);
              }
            }
          }
        }
      } catch {}
      if (lastWindowList?.sid === session?.id) lastWindowList = undefined;
      try { taintBridge.onTurnEnd(session?.id, event?.data?.turn); } catch {}
      try { if (session?.id) compactionAnchors.delete(session.id); } catch {}
      try {
        if (session?.id && dirtyLedger) {
          const endedTurn = Number.isInteger(event?.data?.turn) ? event.data.turn : undefined;
          const endedTl = endedTurn !== undefined ? (activity?.getTurnTimeline?.(session.id, endedTurn) ?? null) : null;
          if (typeof dirtyLedger.clearTurn === 'function') {
            dirtyLedger.clearTurn(session.id, endedTurn);
          } else if (endedTurn !== undefined && (!endedTl || !Array.isArray(endedTl.steps) || endedTl.steps.length === 0)) {
            // Unresolved dirty edits survive the immediate WCU turn so a compacted follow-up
            // turn or return to the same document can still recover the reminder once; once
            // a full non-WCU turn finishes without touching desktop/browser, drop stale debt.
            dirtyLedger.clearSession?.(session.id);
          } else {
            dirtyLedger.pruneExpired?.();
          }
        }
      } catch {}
      const currentHandoff = handoffStore.getSnapshot()?.current;
      if (!currentHandoff) return;
      if (!currentHandoff.sessionId || currentHandoff.sessionId === session?.id) {
        handoffStore.markTurnEnded(currentHandoff.handoffId);
      }
    }, { global: true });
  } catch {}
  // The last body written, so a deleted file can be written again (#115).
  const writeHostPorts=body=>{atomicJson(runtime.hostPortFile,body);runtime.hostPortBody=body;};
  const writeHostPortsAsync=async body=>{await atomicJsonAsync(runtime.hostPortFile,body);runtime.hostPortBody=body;};
  runtime.hostPortFile=path.join(root,'host-ports.json');
  writeHostPorts({ports:[],pending:true});
  let webServerSeen=false,hostPortsDisposed=false,hostPortsSettled=false,hostPortsSettling=false;
  let settleReadyTimer;
  const clearHostPortSettleTimers=()=>{
    clearTimeout(settleNoWebServer);
    if(settleReadyTimer){clearTimeout(settleReadyTimer);settleReadyTimer=undefined;}
  };
  const settleEmptyHostPorts=async()=>{
    if(webServerSeen||hostPortsDisposed||hostPortsSettled||hostPortsSettling)return;
    hostPortsSettling=true;
    try{
      await writeHostPortsAsync({ports:[]});
      if(hostPortsDisposed)return;
      if(webServerSeen){
        if(!runtime.hostPorts.length){
          try{writeHostPorts({ports:[],pending:true});}catch(error){logError(error);}
        }
        return;
      }
      hostPortsSettled=true;
      clearHostPortSettleTimers();
    }catch(error){
      logError(error);
    }finally{
      hostPortsSettling=false;
    }
  };
  const settleNoWebServer=setTimeout(()=>{void settleEmptyHostPorts();},1500);
  settleNoWebServer.unref?.();
  try{
    ctx.on?.('ready',()=>{
      if(webServerSeen||hostPortsDisposed||hostPortsSettled||settleReadyTimer)return;
      settleReadyTimer=setTimeout(()=>{settleReadyTimer=undefined;void settleEmptyHostPorts();},200);
      settleReadyTimer.unref?.();
    },{global:true});
  }catch{}
  ctx.effect(()=>()=>{hostPortsDisposed=true;clearHostPortSettleTimers();});
  // "Report a problem" on the settings page: the page posts here, the export
  // writes the diagnostics file, then opens the Downloads folder and the
  // new-issue page (diagnostics.mjs).
  const callLog = diagnosticsMod.installCallLog(ctx);
  const pluginRoot = fileURLToPath(new URL('..', import.meta.url));
  // #112: the DSH browser extension needs no step from the user. This user's
  // native host is registered (and the extension folder refreshed) in the
  // background whenever the setting is on; a plugin that tests run is never
  // set up (extensionSetupAllowed).
  let profileHome; try { profileHome = ctx.get?.('profileContext')?.home; } catch {}
  if (extInstallMod.extensionSetupAllowed({ pluginRoot, home: profileHome })) {
    const paths = extInstallMod.extensionPaths();
    runtime.browserExtension = { pipe: extInstallMod.extensionPipe(), storageRoot: paths.base, secretFile: paths.secretFile, seenFile: paths.seenFile, stateFile: path.join(root, 'browser-extension.json') };
  }
  const resolveLiveExtensionBrowsers = (settings, { fresh = false } = {}) => {
    if (stopped || !runtime.browserExtension || !settings?.browserEnabled || !settings?.browserExtension || !desired?.browserEnabled || !desired?.browserExtension || settings?.desktopTarget === 'hyperv' || desired?.desktopTarget === 'hyperv') {
      return Promise.resolve(resolveExtensionBrowsersFor(settings));
    }
    return resolveExtensionBrowsersAsync(settings, {
      fresh,
      inWsl: IN_WSL,
      detectFirefox: extInstallMod.detectRegisteredFirefox,
    });
  };
  const isExtensionHostActive = (settings) => Boolean(
    !stopped
    && runtime.browserExtension
    && settings?.browserEnabled
    && settings?.browserExtension
    && desired?.browserEnabled
    && desired?.browserExtension,
  );
  const extensionHost = createSerializedExtensionHostController({
    install: (browsers, { force = false, native = true } = {}) => installExtensionHostWithStampCache({
      pluginRoot,
      executable: process.execPath,
      browsers,
      native,
      force,
      install: extInstallMod.installExtensionHost,
    }),
    browsersFor: settings => resolveExtensionBrowsersFor(settings),
    discoverBrowsers: ({ settings, fresh }) => resolveLiveExtensionBrowsers(settings, { fresh }),
    canRun: ({ settings }) => isExtensionHostActive(settings),
    logger: ctx.logger,
    allowNodeFallback: true,
  });
  const ensureExtensionHost = settings => {
    if (!isExtensionHostActive(settings)) return null;
    return extensionHost.ensure(settings);
  };
  const forceExtensionHostSetup = (settings, opts) => extensionHost.forceSetup(settings, opts);
  let firstBridgeStartupMs;
  const dshVmEnv = () => (process.env.WCU_DSH_HOST === '1' ? process.env : { ...process.env, WCU_DSH_HOST: '1' });
  let lastVmConfigure = null;
  let lastVmProbe = null;
  const recordVmProbeSnapshot = (backendId, target, result) => {
    if (!backendId || !result || typeof result !== 'object') return;
    const details = result.details && typeof result.details === 'object' ? result.details : {};
    lastVmProbe = {
      backend: backendId,
      target: String(target ?? '').trim(),
      ...(typeof result.available === 'boolean' ? { available: result.available } : {}),
      ...(typeof result.reason === 'string' || result.reason === null ? { reason: result.reason } : {}),
      ...(typeof details.serviceRunning === 'boolean' ? { serviceRunning: details.serviceRunning } : {}),
      ...(typeof details.trustedHostsConfigured === 'boolean' ? { trustedHostsConfigured: details.trustedHostsConfigured } : {}),
      ...(typeof result.trustedHostMatched === 'boolean' || result.trustedHostMatched === null ? { trustedHostMatched: result.trustedHostMatched } : {}),
      ...(typeof result.vmmsStatus === 'string' || result.vmmsStatus === null ? { vmmsStatus: result.vmmsStatus } : {}),
    };
  };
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
    const browserExtension = runtime.browserExtension ? diagnosticsMod.browserExtensionDiagnostics({
      hostDir: path.dirname(runtime.browserExtension.secretFile),
      stateFile: runtime.browserExtension.stateFile,
      nativeHostIssue: setupResult?.nativeHostIssue,
      aclRuleHint: setupResult?.aclRuleHint ?? undefined,
    }) : undefined;
    const diagSettings = (() => { try { return readSavedConfig() ?? desired; } catch { return desired; } })();
    let isolatedDesktop;
    if (diagSettings.desktopTarget === 'hyperv') {
      const currentBackend = diagSettings.vmBackend || 'hyperv';
      const currentTarget = String(vmTargetOf(diagSettings) ?? '').trim();
      let credentialConfigured = null;
      try {
        const { hasVmCredential } = await import('./vm-backends.mjs');
        credentialConfigured = hasVmCredential(currentBackend, currentTarget, { env: dshVmEnv() });
      } catch {}
      const localProbe = lastVmProbe && lastVmProbe.backend === currentBackend && lastVmProbe.target === currentTarget
        ? (({ backend: _b, target: _t, ...rest }) => rest)(lastVmProbe)
        : undefined;
      const lastConfigure = lastVmConfigure && lastVmConfigure.backend === currentBackend && lastVmConfigure.target === currentTarget
        ? (({ target: _t, ...rest }) => rest)(lastVmConfigure)
        : undefined;
      isolatedDesktop = {
        desktopTarget: 'hyperv',
        vmBackend: currentBackend,
        targetConfigured: currentBackend === 'wsb' ? true : Boolean(currentTarget),
        credentialConfigured,
        ...(localProbe && Object.keys(localProbe).length ? { localProbe } : {}),
        ...(lastConfigure ? { lastConfigure } : {}),
      };
    }
    return diagnosticsMod.exportDiagnostics({ version, settings: diagSettings, calls: callLog.list(), host: desktop ? 'DSH Desktop' : 'DSH',
      mcpClient: support.version, bridge: { ...bridgeDiagnostics(bridge, connection, ctx.tools, enabledToolsForSettings(diagSettings).length, support.peerMismatches, lastBridgeErrorCode),
        liveAdapterCount: liveAdapters.size, firstBridgeStartupMs },
      browserExtension,
      isolatedDesktop,
      dshLocale: getLocale(), installSpec: diagnosticsMod.readInstallSpec(pluginRoot, current?.dir ?? profile?.dir),
      secrets: [runtime.approvalSecret], serverPath: fileURLToPath(new URL('./server.mjs', import.meta.url)) });
  };
  let desired = normalizeSettings(config), desiredJson = JSON.stringify(desired), desiredKey = toolSelectionKey(desired), lastWrittenConfigJson = desiredJson;
  const sessionStore = createBoundedSessionStore({
    maxOverrides: SESSION_OVERRIDES_MAX_ENTRIES,
    weakRefSweepThreshold: WEAKREF_SWEEP_THRESHOLD,
  });
  const { sessionOverrides, trackedSessions, trackedAgents } = sessionStore;
  const sessionQueues = new Map();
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
  const SESSION_BASELINES_MAX_ENTRIES = 256;
  const sessionBirthBaselines = new Map();
  const canonicalFsPath = p => {
    const resolved = path.resolve(p);
    try { return realpathSync.native(resolved); }
    catch { return resolved; }
  };
  const lastChoiceOptions = () => {
    if (process.env.WCU_DATA_DIR) return { env: process.env };
    if (typeof profileHome === 'string' && path.isAbsolute(profileHome)) {
      const normalizedHome = canonicalFsPath(profileHome);
      const defaultDshHome = canonicalFsPath(process.env.DSH_HOME && path.isAbsolute(process.env.DSH_HOME)
        ? process.env.DSH_HOME
        : path.join(process.env.USERPROFILE || os.homedir(), '.dsh'));
      if (normalizedHome.toLowerCase() !== defaultDshHome.toLowerCase()) {
        return { dataRoot: path.join(normalizedHome, 'dsh-computer-use-win'), env: process.env };
      }
    }
    return { env: process.env };
  };
  const loadedChoiceState = readChatChoiceState(lastChoiceOptions());
  let lastChatChoice = loadedChoiceState.lastChoice;
  for (const [sid, entry] of Object.entries(loadedChoiceState.sessionBaselines)) {
    sessionBirthBaselines.set(sid, { ...entry, fromRemembered: true, persisted: true });
  }
  const serializeSessionBaselines = () => {
    const out = {};
    for (const [sid, entry] of sessionBirthBaselines.entries()) {
      if (!entry.persisted && !entry.fromRemembered) continue;
      out[sid] = {
        computerUse: Boolean(entry.computerUse),
        browser: Boolean(entry.browser),
        desktopEngine: normalizeDesktopEngine(entry.desktopEngine) ?? 'wincu',
        controlEnabled: Boolean(entry.controlEnabled),
        pinnedAt: Number.isSafeInteger(entry.pinnedAt) && entry.pinnedAt > 0 ? entry.pinnedAt : Date.now(),
      };
    }
    return out;
  };
  const persistChatChoiceState = ({ at } = {}) => {
    const baselinesObj = serializeSessionBaselines();
    if (!lastChatChoice && Object.keys(baselinesObj).length === 0) {
      clearLastChatChoice(lastChoiceOptions());
      return null;
    }
    const opts = Number.isSafeInteger(at) && at > 0 ? { ...lastChoiceOptions(), at } : lastChoiceOptions();
    return writeChatChoiceState({ lastChoice: lastChatChoice, sessionBaselines: baselinesObj }, opts);
  };
  const computeTopLevelFallback = header => {
    const globalEngine = normalizeDesktopEngine(desired.desktopEngine) ?? 'wincu';
    if (!chatStartsOn(desired)) {
      const since = desired.chatDefaultSince, createdAt = header?.createdAt;
      const on = since > 0 && Number.isFinite(createdAt) && createdAt < since;
      return { computerUse: on, browser: on, desktopEngine: globalEngine, controlEnabled: on, fromRemembered: false };
    }
    const createdAt = header?.createdAt;
    if (lastChatChoice && (!Number.isFinite(createdAt) || createdAt >= lastChatChoice.updatedAt)) {
      return {
        computerUse: lastChatChoice.computerUse,
        browser: lastChatChoice.browser,
        desktopEngine: lastChatChoice.desktopEngine,
        controlEnabled: lastChatChoice.controlEnabled,
        fromRemembered: true,
      };
    }
    return { computerUse: true, browser: true, desktopEngine: globalEngine, controlEnabled: true, fromRemembered: false };
  };
  const ensureSessionBaseline = (session, { persist = true } = {}) => {
    if (!session || typeof session !== 'object') return undefined;
    const header = session.header;
    if (typeof header?.parentSession === 'string' && header.parentSession) return undefined;
    const id = typeof session.id === 'string' && session.id ? session.id : '';
    if (!id) return undefined;
    if (sessionBirthBaselines.has(id)) {
      const existing = sessionBirthBaselines.get(id);
      if (!chatStartsOn(desired) && existing.controlEnabled !== false) return undefined;
      sessionBirthBaselines.delete(id);
      sessionBirthBaselines.set(id, existing);
      return existing;
    }
    if (!chatStartsOn(desired)) return undefined;
    const computed = computeTopLevelFallback(header);
    const baseline = { ...computed, pinnedAt: Date.now(), persisted: computed.fromRemembered };
    sessionBirthBaselines.set(id, baseline);
    while (sessionBirthBaselines.size > SESSION_BASELINES_MAX_ENTRIES) {
      const oldest = sessionBirthBaselines.keys().next().value;
      if (oldest !== undefined) sessionBirthBaselines.delete(oldest);
      else break;
    }
    if (persist && baseline.fromRemembered) {
      persistChatChoiceState();
    }
    return baseline;
  };
  const pinLiveTopLevelSessions = () => {
    for (const ref of trackedSessions.values()) {
      const existing = ref.deref?.();
      if (existing) ensureSessionBaseline(existing, { persist: false });
    }
    try {
      const listed = ctx.get?.('sessions')?.list?.();
      if (Array.isArray(listed)) {
        for (const existing of listed) ensureSessionBaseline(existing, { persist: false });
      }
    } catch {}
  };
  const rememberChatChoice = ({ session, view }) => {
    if (!sessionChoicesActive(desired) || !chatStartsOn(desired)) return;
    if (!session || typeof session !== 'object') return;
    if (typeof session.header?.parentSession === 'string' && session.header.parentSession) return;
    pinLiveTopLevelSessions();
    const now = Date.now();
    const nextChoice = {
      schemaVersion: 1,
      computerUse: Boolean(view.savedWincuDesktop),
      browser: Boolean(view.savedWincuBrowser),
      desktopEngine: normalizeDesktopEngine(view.desktopEngine) ?? (normalizeDesktopEngine(desired.desktopEngine) ?? 'wincu'),
      controlEnabled: Boolean(view.enabled),
      updatedAt: now,
    };
    lastChatChoice = nextChoice;
    const written = persistChatChoiceState({ at: now });
    if (written?.lastChoice) lastChatChoice = written.lastChoice;
  };
  const materializeRememberedOverride = (override, fallback, { preservesMaster = false } = {}) => {
    if (!override || !fallback?.fromRemembered) return { override, materialized: false };
    const globalEngine = normalizeDesktopEngine(desired.desktopEngine) ?? 'wincu';
    let materialized = false;
    let computerUse = override.computerUse ?? null;
    let browser = override.browser ?? null;
    let desktopEngine = normalizeDesktopEngine(override.desktopEngine);
    let controlEnabled = typeof override.controlEnabled === 'boolean' ? override.controlEnabled : undefined;
    if (computerUse === null && fallback.computerUse !== true) {
      computerUse = fallback.computerUse;
      materialized = true;
    }
    if (browser === null && fallback.browser !== true) {
      browser = fallback.browser;
      materialized = true;
    }
    if (desktopEngine === null && fallback.desktopEngine && fallback.desktopEngine !== globalEngine) {
      desktopEngine = fallback.desktopEngine;
      materialized = true;
    }
    if (controlEnabled === undefined && typeof fallback.controlEnabled === 'boolean') {
      if (preservesMaster && fallback.controlEnabled === false) {
        controlEnabled = false;
        materialized = true;
      } else if (preservesMaster && fallback.controlEnabled === true && (desktopEngine ?? fallback.desktopEngine) === 'official' && (override.computerUse ?? null) === null && fallback.computerUse === false) {
        controlEnabled = true;
        materialized = true;
      }
    }
    if (!materialized) return { override, materialized: false };
    const next = { computerUse, browser };
    if (desktopEngine) next.desktopEngine = desktopEngine;
    if (typeof controlEnabled === 'boolean') next.controlEnabled = controlEnabled;
    return { override: next, materialized: true };
  };
  const trackSession = session => {
    sessionStore.trackSession(session);
    ensureSessionBaseline(session);
  };
  const findSession = sessionId => {
    if (!sessionId) return undefined;
    try {
      const fromStore = ctx.get?.('sessions')?.get?.(sessionId);
      if (fromStore) return fromStore;
    } catch {}
    return sessionStore.getTrackedSession(sessionId);
  };
  const trackAgent = agent => {
    sessionStore.trackAgent(agent);
    if (agent?.session) ensureSessionBaseline(agent.session);
  };
  // Detect verifiable prior CUWin usage once at startup; record first real tool use for future sessions.
  const priorCuwinUsageAtBoot = detectPriorCuwinUsage({ env: process.env }).hasEvidence;
  const getPriorCuwinUsage = () => priorCuwinUsageAtBoot;
  let recordedToolUseThisBoot = false;
  try {
    ctx.on?.('tools/result', (exec, result) => {
      if (recordedToolUseThisBoot || result?.isError) return;
      const short = isWincuTool(exec?.name) ? shortWincuName(exec.name) : '';
      if (!short || short === 'health' || short === 'tools') return;
      recordedToolUseThisBoot = true;
      recordCuwinToolUse({ env: process.env });
    }, { global: true });
  } catch {}
  // Detect DSH 0.3+ built-in Computer Use (cuaEnabled service or registered cua tools).
  let officialCuaServiceActive = false;
  const isOfficialCuaAvailable = () => {
    if (officialCuaServiceActive) return true;
    try {
      if (typeof ctx.tools?.schemas === 'function') {
        return ctx.tools.schemas().some(t => isOfficialCuaTool(t?.name));
      }
      if (typeof ctx.tools?.names === 'function') {
        const known = ctx.tools.names()?.known;
        if (known && typeof known[Symbol.iterator] === 'function') {
          for (const name of known) {
            if (isOfficialCuaTool(name)) return true;
          }
        }
      }
    } catch {}
    return false;
  };
  // Settings decide; a conversation's own choice narrows them only while the
  // chat switch is on in settings (effectiveSessionView).
  const viewForOverride = (override, fallback) => effectiveSessionView(override, desired, fallback, {
    officialCuaAvailable: isOfficialCuaAvailable(),
    priorCuwinUsage: getPriorCuwinUsage(),
  });
  // Command rows read in DSH's language. getLocale is declared further down;
  // a call that comes before it exists reads the system language.
  const statusLocale = () => { try { return getLocale(); } catch { return systemLocale(); } };
  const statusFor = view => formatSessionToolsStatus(view, desired, statusLocale());
  // A chat's own recorded choice (null where it made none).
  const ownOverride = ({ resolvedSession, resolvedId, excludeCommandId, excludeOpenSlashCommands, fallback }) => {
    let override = resolvedId ? sessionStore.getOverride(resolvedId) : undefined;
    if (override === undefined && resolvedSession) {
      const projected = !excludeCommandId && !excludeOpenSlashCommands
        ? ctx.get?.('sessionProjections')?.stateOf?.(resolvedSession, 'wincu')
        : undefined;
      const folded = projected ?? foldWincuSessionEvents(sessionEvents(resolvedSession), desired, { excludeCommandId, excludeOpenSlashCommands, fallback });
      if (folded.computerUse !== null || folded.browser !== null
        || normalizeDesktopEngine(folded.desktopEngine) !== null
        || typeof folded.controlEnabled === 'boolean') {
        override = folded;
        if (resolvedId) sessionStore.setOverride(resolvedId, folded);
      }
    }
    return override;
  };
  // What a chat without its own choice gets. A subagent or a fork, whose
  // header names the session it came from, follows that chat as it is now, so
  // switching control off in a chat also covers the subagents it starts.
  // Any other chat remembers the user's last top-level choice by default
  // (starting on before any choice is recorded), or starts off when settings
  // explicitly choose Always off (#116) for chats created from chatDefaultSince on.
  const chatFallback = (session, depth = 0, sessionId, officialAvailOverride) => {
    const header = session?.header;
    const parentId = typeof header?.parentSession === 'string' && header.parentSession ? header.parentSession : undefined;
    const parent = parentId && depth < 8 ? findSession(parentId) : undefined;
    if (parent) {
      const parentFallback = chatFallback(parent, depth + 1, parent.id ?? parentId, officialAvailOverride);
      const own = ownOverride({ resolvedSession: parent, resolvedId: parent.id ?? parentId, fallback: parentFallback });
      const parentView = effectiveSessionView(own, { ...desired, showChatControls: true }, parentFallback, {
        officialCuaAvailable: officialAvailOverride ?? isOfficialCuaAvailable(),
      });
      return {
        computerUse: own?.computerUse ?? parentFallback.computerUse,
        browser: own?.browser ?? parentFallback.browser,
        desktopEngine: normalizeDesktopEngine(own?.desktopEngine) ?? parentFallback.desktopEngine,
        controlEnabled: parentView.enabled,
        fromRemembered: false,
      };
    }
    const pinned = ensureSessionBaseline(session);
    if (pinned) return pinned;
    const fallbackId = typeof sessionId === 'string' && sessionId ? sessionId : '';
    if (!session && fallbackId && sessionBirthBaselines.has(fallbackId)) {
      const existing = sessionBirthBaselines.get(fallbackId);
      if (chatStartsOn(desired) || existing.controlEnabled === false) {
        sessionBirthBaselines.delete(fallbackId);
        sessionBirthBaselines.set(fallbackId, existing);
        return existing;
      }
    }
    return computeTopLevelFallback(header);
  };
  const withHttpControlFields = (view, override, fallback) => ({
    ...view,
    defaultControlEnabled: typeof fallback?.controlEnabled === 'boolean' ? fallback.controlEnabled : chatStartsOn(desired),
    overrideControlEnabled: typeof override?.controlEnabled === 'boolean' ? override.controlEnabled : null,
  });
  const resolveSessionState = ({ sessionId, session, agent, excludeCommandId, excludeOpenSlashCommands } = {}) => {
    const resolvedSession = session ?? agent?.session ?? (sessionId ? findSession(sessionId) : undefined);
    const resolvedId = sessionId ?? resolvedSession?.id ?? agent?.id;
    if (resolvedSession) trackSession(resolvedSession);
    const fallback = chatFallback(resolvedSession, 0, resolvedId);
    const override = ownOverride({ resolvedSession, resolvedId, excludeCommandId, excludeOpenSlashCommands, fallback });
    const view = viewForOverride(override, fallback);
    return { ...view, fallback };
  };
  const resolveSessionToolsView = sessionId => {
    const { fallback } = resolveSessionState({ sessionId });
    const override = sessionId ? sessionStore.getOverride(sessionId) : undefined;
    return withHttpControlFields(viewForOverride(override, fallback), override, fallback);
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
      const { wincuDesktop, browser, officialDesktop } = resolveSessionState({ agent, session: agent.session, sessionId: agent.session?.id ?? agent.id });
      // DSH 0.3 permits denying names before registration. Its PTC root only
      // lists run_code, so enumerating getAll() would miss program bindings.
      const hasLegacySchemas = typeof ctx.tools.schemas === 'function';
      const registeredWincu = hasLegacySchemas
        ? ctx.tools.schemas().map(t => t.name).filter(isWincuTool)
        : TOOL_NAMES.map(name => 'mcp__wincu__windows_computer_use_' + name);
      let denyList = [];
      if (!wincuDesktop && !browser) {
        denyList = [...registeredWincu];
      } else if (!wincuDesktop && browser) {
        denyList = registeredWincu.filter(name => DESKTOP_ONLY_TOOLS.has(shortWincuName(name)));
      }
      if (!officialDesktop) {
        if (hasLegacySchemas) {
          for (const tool of ctx.tools.schemas()) {
            if (isOfficialCuaTool(tool?.name)) denyList.push(tool.name);
          }
        } else {
          denyList.push('cua', 'cua_run_code', 'cua_get_api_reference', 'cua_reset');
          try {
            const restrictable = ctx.tools.names?.(agent)?.restrictable;
            if (restrictable && typeof restrictable[Symbol.iterator] === 'function') {
              for (const name of restrictable) {
                if (isOfficialCuaTool(name)) denyList.push(name);
              }
            }
          } catch {}
        }
      }
      denyList = [...new Set(denyList)].sort();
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
  try {
    ctx.inject?.(['cuaEnabled'], () => {
      officialCuaServiceActive = true;
      syncAllAgents();
      return () => {
        officialCuaServiceActive = false;
        syncAllAgents();
      };
    });
  } catch {}
  const appendSessionChoice = async (session, choice, text) => {
    const commandId = `wcu-http-${randomUUID()}`;
    await session.append('command/run', {
      commandId, name: 'wincu', args: ' ' + JSON.stringify(choice), source: { kind: 'user' },
    });
    await session.append('command/done', { commandId, kind: 'success', text });
  };
  const setSessionTools = (sessionId, patch) => enqueueSessionMutation(sessionId, async () => {
    const { fallback } = resolveSessionState({ sessionId, excludeOpenSlashCommands: true });
    const prevOverride = sessionStore.getOverride(sessionId);
    const nextEngine = normalizeDesktopEngine(patch.desktopEngine) ?? normalizeDesktopEngine(prevOverride?.desktopEngine);
    const nextControlEnabled = typeof patch.controlEnabled === 'boolean'
      ? patch.controlEnabled
      : (typeof prevOverride?.controlEnabled === 'boolean' ? prevOverride.controlEnabled : null);
    const rawNextOverride = {
      computerUse: typeof patch.computerUse === 'boolean' ? patch.computerUse : (prevOverride?.computerUse ?? null),
      browser: typeof patch.browser === 'boolean' ? patch.browser : (prevOverride?.browser ?? null),
      ...(nextEngine ? { desktopEngine: nextEngine } : {}),
      ...(typeof nextControlEnabled === 'boolean' ? { controlEnabled: nextControlEnabled } : {}),
    };
    const prevInheritsMaster = (prevOverride?.computerUse ?? null) === null
      && (prevOverride?.browser ?? null) === null
      && !normalizeDesktopEngine(prevOverride?.desktopEngine)
      && typeof prevOverride?.controlEnabled !== 'boolean';
    const patchEnablesLane = patch.controlEnabled === true || patch.computerUse === true || patch.browser === true;
    const preservesMaster = prevInheritsMaster && typeof patch.controlEnabled !== 'boolean' && !patchEnablesLane;
    const { override: nextOverride } = materializeRememberedOverride(rawNextOverride, fallback, { preservesMaster });
    const effectiveEngine = normalizeDesktopEngine(nextOverride.desktopEngine) ?? null;
    const effectiveControlEnabled = typeof nextOverride.controlEnabled === 'boolean' ? nextOverride.controlEnabled : null;
    sessionStore.setOverride(sessionId, nextOverride);
    const session = findSession(sessionId);
    const nextView = viewForOverride(nextOverride, fallback);
    if (session && typeof session.append === 'function') {
      const folded = foldWincuSessionEvents(sessionEvents(session), desired, { excludeOpenSlashCommands: true, fallback });
      const foldedControlEnabled = typeof folded.controlEnabled === 'boolean' ? folded.controlEnabled : null;
      if (folded.computerUse !== nextOverride.computerUse
        || folded.browser !== nextOverride.browser
        || (normalizeDesktopEngine(folded.desktopEngine) ?? null) !== effectiveEngine
        || foldedControlEnabled !== effectiveControlEnabled) {
        try {
          await appendSessionChoice(session, nextOverride, statusFor(nextView));
        } catch (error) {
          ctx.logger?.warn?.('dsh-computer-use-win: failed to append session toggle event: %s', error?.message ?? error);
        }
      }
    }
    rememberChatChoice({ session, view: nextView });
    // Every agent: the subagents of this chat follow it (#116).
    syncAllAgents();
    return withHttpControlFields(nextView, nextOverride, fallback);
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
  // Guard tool selection and recheck at dispatch. A command can switch engines
  // between these stages, or while an earlier call is still running.
  ctx.inject(['tools'], owner => {
    if (typeof owner.tools?.guard !== 'function') return;
    const running = new Map();
    const checkEngine = exec => {
      const name = String(exec?.name ?? '');
      const official = isOfficialCuaTool(name);
      if (!official && !isWincuTool(name)) return;
      const agent = exec.agent;
      const id = agent?.session?.id ?? agent?.id;
      if (agent && disposedAgents.has(agent)) return 'WCU_CONTROL_DISABLED_IN_SESSION: This session ended.';
      const state = resolveSessionState({ agent, session: agent?.session, sessionId: id });
      if (official && !state.officialDesktop) {
        return state.wincuDesktop || state.browser
          ? 'WCU_ENGINE_WINCU_ACTIVE: This conversation uses the CUWin plugin.'
          : 'WCU_DESKTOP_DISABLED_IN_SESSION: DSH Official is off in this conversation.';
      }
      if (!official && !state.wincuDesktop && !state.browser) {
        return state.officialDesktop
          ? 'WCU_ENGINE_OFFICIAL_ACTIVE: This conversation uses DSH Official. CUWin is paused.'
          : 'WCU_CONTROL_DISABLED_IN_SESSION: CUWin is off in this conversation.';
      }
      const active = running.get(id);
      if (active && active.official !== official) {
        return 'WCU_ENGINE_BUSY: The previous engine is still finishing a call. Wait for it to finish before retrying.';
      }
    };
    owner.on('tools/execute', async (exec, next) => {
      const official = isOfficialCuaTool(exec.name);
      if (!official && !isWincuTool(exec.name)) return next();
      const denial = checkEngine(exec);
      if (denial) throw Error(denial);
      const id = exec.agent?.session?.id ?? exec.agent?.id;
      const active = running.get(id) ?? { official, count: 0 };
      active.count++;
      running.set(id, active);
      try { return await next(); }
      finally { if (--active.count === 0) running.delete(id); }
    }, { global: true });
    return owner.tools.guard(checkEngine);
  });
  // DSH 0.3/0.4 dsh-cua registers cua / cua_run_code directly on the Agent's own
  // scope, which tools.restrict() exempts. Wrap the verified instance-level lookup
  // pair atomically so non-official sessions hide same-layer CUA from both PTC
  // tools:sdk / run_code bindings and native ToolStep capture without mutating
  // prototypes, names(), or PTC stepBindings caches.
  ctx.inject(['tools'], owner => {
    const registry = owner.tools;
    if (typeof registry?.setRoot !== 'function'
      || typeof registry?.visible !== 'function'
      || typeof registry?.names !== 'function') return;
    const regMethod = typeof registry.getRegistration === 'function'
      ? 'getRegistration'
      : (typeof registry.registered === 'function' ? 'registered' : null);
    if (!regMethod || !/^0\.[34]\./.test(support.version)) return;
    const prevVisible = Object.getOwnPropertyDescriptor(registry, 'visible');
    const prevReg = Object.getOwnPropertyDescriptor(registry, regMethod);
    if ((prevVisible && prevVisible.configurable === false)
      || (prevReg && prevReg.configurable === false)) return;
    if ((!prevVisible || !prevReg) && !Object.isExtensible(registry)) return;
    const origVisible = registry.visible;
    const origReg = registry[regMethod];
    let active = true;
    let checking = false;
    const isLiveAgent = scope => Boolean(
      scope && typeof scope === 'object'
      && scope.session && typeof scope.session === 'object'
      && !disposedAgents.has(scope)
    );
    const shouldHideOfficialCua = scope => {
      const session = scope.session;
      const sessionId = session?.id ?? scope.id;
      if (typeof sessionId !== 'string' || !sessionId) return false;
      checking = true;
      try {
        const fallback = chatFallback(session, 0, sessionId, true);
        const override = ownOverride({ resolvedSession: session, resolvedId: sessionId, fallback });
        const view = effectiveSessionView(override, desired, fallback, {
          officialCuaAvailable: true,
          priorCuwinUsage: getPriorCuwinUsage(),
        });
        return !view.officialDesktop;
      } catch {
        return false;
      } finally {
        checking = false;
      }
    };
    function visible(scope) {
      const result = origVisible.call(this, scope);
      if (!active || checking || !isLiveAgent(scope) || !(result instanceof Map)) return result;
      let hasOfficial = false;
      for (const name of result.keys()) {
        if (isOfficialCuaTool(name)) { hasOfficial = true; break; }
      }
      if (!hasOfficial || !shouldHideOfficialCua(scope)) return result;
      const filtered = new Map();
      for (const [name, candidate] of result.entries()) {
        if (!isOfficialCuaTool(name)) filtered.set(name, candidate);
      }
      return filtered;
    }
    function registered(name, scope) {
      if (active && !checking && isOfficialCuaTool(name) && isLiveAgent(scope) && shouldHideOfficialCua(scope)) {
        return undefined;
      }
      return origReg.call(this, name, scope);
    }
    const restoreProp = (key, wrapped, prev) => {
      if (Object.getOwnPropertyDescriptor(registry, key)?.value !== wrapped) return;
      if (prev) Object.defineProperty(registry, key, prev);
      else delete registry[key];
    };
    try {
      Object.defineProperty(registry, 'visible', { configurable: true, writable: true, value: visible });
      Object.defineProperty(registry, regMethod, { configurable: true, writable: true, value: registered });
    } catch {
      active = false;
      try { restoreProp('visible', visible, prevVisible); } catch {}
      try { restoreProp(regMethod, registered, prevReg); } catch {}
      return;
    }
    return () => {
      active = false;
      try { restoreProp('visible', visible, prevVisible); } catch {}
      try { restoreProp(regMethod, registered, prevReg); } catch {}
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
    sessionStore.clear();
    sessionQueues.clear();
  });

  const doctorProbes = createHostDoctorProbes({
    getDesired: () => desired,
    getBridgeDiag: (_settings, configuredTools) => bridgeDiagnostics(bridge, connection, ctx.tools, configuredTools, support.peerMismatches, lastBridgeErrorCode),
    getConnection: () => connection,
    getSelectionPending: () => selectionPending,
    root,
    runtime,
    getExtensionHostResult: () => extensionHost.getResult?.(),
    getHandoffSnapshot: () => handoffStore.getSnapshot(),
    getHibernationState: () => idleController.checkNow(),
    vmEnv: dshVmEnv,
    onVmProbeResult: recordVmProbeSnapshot,
  });
  let doctorHttpInvalidate = null;
  const invalidateAllDoctorCaches = (opts) => {
    doctorProbes.invalidateCache?.(opts);
    doctorHttpInvalidate?.();
  };
  const restartBridgeIfStorageUntrusted = createExtensionListenerRecovery({
    getStateFile: () => runtime.browserExtension?.stateFile,
    restartBridge: () => applySettings(desired, desiredJson, { forceRestart: true }),
    invalidateCaches: invalidateAllDoctorCaches,
    logError,
  });
  const getLatestSettings = () => { try { return readSavedConfig() ?? desired; } catch { return desired; } };
  const doctorFixHandlers = {
    restart_bridge: async () => {
      await applySettings(desired, desiredJson, { forceRestart: true });
      return { ok: true, action: 'restart_bridge', restarted: true };
    },
    restore_control_dir: async () => {
      const restored = restoreControlFiles({ throwOnError: true });
      invalidateAllDoctorCaches();
      if (!probeDirWritable(root)) {
        throw new Error('WCU_CONTROL_DIR_UNWRITABLE: control directory is not writable');
      }
      return { ok: true, action: 'restore_control_dir', restored };
    },
    repair_native_host: createRepairNativeHostHandler({
      getLatestSettings,
      isExtensionSetupEnabled: () => Boolean(runtime.browserExtension),
      setupExtensionHost: (latest, opts) => forceExtensionHostSetup(latest, opts),
      invalidateDoctorCache: (opts) => (doctorProbes.invalidateCache?.(opts), doctorHttpInvalidate?.()),
      onRecovered: restartBridgeIfStorageUntrusted,
    }),
    reset_storage_acl: createResetStorageAclHandler({
      getLatestSettings,
      isExtensionSetupEnabled: () => Boolean(runtime.browserExtension),
      resetStorageAcl: () => extInstallMod.resetExtensionStorageAcl({ pluginRoot, confirmExplicit: true }),
      setupExtensionHost: (latest, opts) => forceExtensionHostSetup(latest, opts),
      invalidateDoctorCache: (opts) => (doctorProbes.invalidateCache?.(opts), doctorHttpInvalidate?.()),
      onRecovered: restartBridgeIfStorageUntrusted,
    }),
    register_custom_browser: createRegisterCustomBrowserHandler({
      getLatestSettings,
      isExtensionSetupEnabled: () => Boolean(runtime.browserExtension),
      setupExtensionHost: (latest) => forceExtensionHostSetup(latest),
      resolveBrowserId: (browserPath) => resolveCustomExtensionBrowser(browserPath),
    }),
    probe_target_page: async () => {
      const [target, ext] = await Promise.all([
        doctorProbes.targetProbe(),
        doctorProbes.extensionConnection().catch(() => null),
      ]);
      return {
        ok: true,
        action: 'probe_target_page',
        probedAt: Date.now(),
        target,
        ...(ext ? { extensionConnected: Boolean(ext.connected) } : {}),
      };
    },
    evict_dead_browser: async ({ browserId } = {}) => {
      const payload = {
        requestId: randomUUID(),
        action: 'evict_dead_browser',
        browserId: typeof browserId === 'string' && browserId.trim() ? browserId.trim() : null,
        requestedAt: Date.now(),
      };
      atomicJson(runtime.evictBrowserFile, payload);
      runtime.lastEvictRequest = payload;
      syncAllAgents();
      await applySettings(desired, desiredJson, { forceRestart: true });
      return {
        ok: true,
        action: 'evict_dead_browser',
        evicted: payload.browserId ?? 'all',
        requestId: payload.requestId,
        requestedAt: payload.requestedAt,
        bridgeRefreshed: true,
      };
    },
  };
  const runDoctorNow = async () => {
    const { runFourLayerDoctor } = await import('./doctor.mjs');
    return await runFourLayerDoctor(doctorProbes, {
      fixHandlers: doctorFixHandlers,
      locale: statusLocale(),
      redact: (value) => typeof value === 'string' && runtime.approvalSecret ? value.replaceAll(runtime.approvalSecret, '[REDACTED]') : value,
    });
  };

  ctx.inject(['webServer'], owner => {
    webServerSeen=true;clearHostPortSettleTimers();
    try { if(!owner.webServer.port)writeHostPorts({ports:[],pending:true}); }
    catch (error) { logError(error); }
    let timer;
    let updating=false;
    const update=async()=>{
      if (updating) return;
      const port=owner.webServer.port;
      if (!port) return;
      const portStr = String(port);
      if (runtime.hostPortBody?.pending || !runtime.hostPorts.includes(portStr)) {
        updating = true;
        try {
          const ports = [portStr];
          if (hostPortsDisposed) return;
          await writeHostPortsAsync({ ports });
          if (hostPortsDisposed) return;
          runtime.hostPorts = ports;
        } finally {
          updating = false;
        }
      }
      clearInterval(timer);timer=undefined;
    };
    owner.effect(()=>{timer=setInterval(()=>{void update().catch(logError);},50);timer.unref();return ()=>clearInterval(timer);});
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
      try {
        return owner.webServer.register({
          kind: 'exact',
          path: DIAGNOSTICS_ROUTE,
          handler: createLazyRouteHandler(async () => {
            const { createDiagnosticsHandler } = await loadDiagnosticsModule();
            return createDiagnosticsHandler({ collect: collectDiagnostics, logger: owner.logger });
          }),
        });
      }
      catch (error) { owner.logger.warn('dsh-computer-use-win: the problem-report route is unavailable: %s', error?.message ?? error); return () => {}; }
    });
    if (typeof owner.webServer.register === 'function') {
      const readPersistedVmSettings = () => {
        const latest = readSavedConfig();
        if (!latest) throw new Error('WCU_SETTINGS_UNAVAILABLE');
        return latest;
      };
      registerRoute(HYPERV_ROUTE, createHostHypervRoute({
        settings: readPersistedVmSettings,
        reconnect: (target, backend) => {
          const latest = readPersistedVmSettings();
          return applySettings(latest, JSON.stringify(latest), { target, backend });
        },
        env: dshVmEnv,
        onConfigureOutcome: outcome => { lastVmConfigure = outcome; },
        onProbeResult: recordVmProbeSnapshot,
      }));
      registerRoute(RESTART_ROUTE, createLazyRouteHandler(async () => {
        const { createRestartHandler } = await import('./restart.mjs');
        return createRestartHandler({ logger: owner.logger });
      }));
    }
    // One update handler for this host: the folder check asks it whether an
    // update (started from another window, or at startup) is running.
    let npmUpdateInstance = null;
    const npmUpdateHandler = createLazyRouteHandler(async () => {
      const { createNpmUpdateHandler } = await import('./npm-update.mjs');
      npmUpdateInstance = createNpmUpdateHandler({
        getProfile: () => owner.get('profileContext'),
        agentsRunning: () => owner.get('agents')?.list().some(agent => agent?.status === 'running') ?? false,
      });
      return npmUpdateInstance;
    });
    if (typeof owner.webServer.register === 'function') {
      registerRoute(UPDATE_READY_ROUTE, createLazyRouteHandler(async () => {
        const { createUpdateReadyHandler } = await import('./update-guard.mjs');
        return createUpdateReadyHandler({ logger: owner.logger, busy: () => Boolean(npmUpdateInstance?.busy?.()) });
      }));
      registerRoute(VISION_CHECK_ROUTE, createLazyRouteHandler(async () => {
        const { createVisionCheckHandler } = await import('./vision-check.mjs');
        return createVisionCheckHandler({ settings: () => desired });
      }));
      registerRoute(BROWSER_CHECK_ROUTE, createLazyRouteHandler(async () => {
        const { createBrowserCheckHandler } = await import('./browser-check.mjs');
        return createBrowserCheckHandler({ settings: readSavedConfig });
      }));
    }
    if (typeof owner.webServer.register === 'function') {
      const isSignInClearBusy = () => {
        if (activeToolCalls > 0) return true;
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
      if (process.platform === 'win32') registerRoute('/dsh-computer-use-win/api/build-trust', createLazyRouteHandler(async () => {
        const {createBuildTrust} = await import('./build-trust.mjs');
        runtime.buildTrust ??= createBuildTrust({
          available: () => desired.computerUseEnabled && desired.desktopTarget !== 'hyperv' && !runtime.desktopRoutePending?.(),
          busy: isSignInClearBusy,
          english: () => !String(getLocale()).startsWith('zh'),
        });
        return runtime.buildTrust.handle;
      }));
      registerRoute(BROWSER_SIGNIN_ROUTE, createLazyRouteHandler(async () => {
        const { createBrowserSignInHandler } = await import('./browser-signin-store.mjs');
        return createBrowserSignInHandler({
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
        });
      }));
    }
    // Self-learning: the settings page lists, switches and deletes notes and
    // asks for a review. `learner` is pre-declared at the top of apply() to
    // prevent any TDZ ReferenceError if requests arrive before installLearner().
    if (typeof owner.webServer.register === 'function') owner.effect(() => {
      try {
        return owner.webServer.register({
          kind: 'exact',
          path: EXPERIENCE_ROUTE,
          handler: createLazyRouteHandler(async () => {
            const { createExperienceHandler } = await loadExperienceLearnerModule();
            return createExperienceHandler({
              status: () => learner
                ? learner.status()
                : Promise.resolve({ ok: true, mode: desired.learningMode, pending: 0, running: false, apps: [], workflows: [] }),
              reviewNow: () => learner
                ? learner.reviewNow()
                : Promise.resolve({ started: false, reason: 'initializing' }),
            });
          }),
        });
      }
      catch (error) { owner.logger.warn('dsh-computer-use-win: the self-learning route is unavailable: %s', error?.message ?? error); return () => {}; }
    });
    // #112 / #159: the settings page's browser extension card.
    if (typeof owner.webServer.register === 'function') {
      const latestSettings = () => { try { return readSavedConfig() ?? desired; } catch { return desired; } };
      registerRoute(BROWSER_EXTENSION_ROUTE, createLazyRouteHandler(async () => {
        const mod = await loadBrowserExtensionInstallModule();
        return mod.createBrowserExtensionHandler({
          allowed: () => Boolean(runtime.browserExtension), stateFile: runtime.browserExtension?.stateFile,
          browsers: () => resolveLiveExtensionBrowsers(latestSettings()),
          launchableBrowsers: () => mod.installedBrowsers(),
          customBrowsers: () => {
            const s = latestSettings();
            const custom = s?.browserApp === 'custom' ? resolveCustomExtensionBrowser(s.browserPath) : null;
            return custom ? [custom] : [];
          },
          extraUserDataDirs: browser => resolvePortableProfileDirs(browser, { settings: latestSettings(), portableDirsFor: mod.portableProfileDirsFor }),
          getSetupResult: () => extensionHost.getResult(),
          setup: async () => {
            try {
              const res = await forceExtensionHostSetup(latestSettings());
              if (!res?.nativeHostIssue) await restartBridgeIfStorageUntrusted();
              return res;
            } finally {
              invalidateAllDoctorCaches({ preserveWritable: true });
            }
          },
        });
      }));
      registerRoute(NPM_UPDATE_ROUTE, npmUpdateHandler);
    }
    if (typeof owner.webServer.register === 'function') owner.effect(() => {
      try {
        return owner.webServer.register({
          kind: 'exact',
          path: SESSION_TOOLS_ROUTE,
          handler: createSessionToolsHandler({
            getSessionTools: sessionId => resolveSessionToolsView(sessionId),
            setSessionTools: (sessionId, patch) => setSessionTools(sessionId, patch),
            getDefaultFallback: () => computeTopLevelFallback(undefined),
            getGlobalDefaults: () => desired,
            isOfficialCuaAvailable,
            getPriorCuwinUsage,
          }),
        });
      } catch (error) {
        owner.logger.warn('dsh-computer-use-win: the session-tools route is unavailable: %s', error?.message ?? error);
        return () => {};
      }
    });
    if (typeof owner.webServer.register === 'function') {
      const resolveSessionId = (request) => resolveHostRequestSessionId(request, { findSession });
      const trustReq = diagnosticsMod.trustedRequest;
      const syncIndexLazy = () => loadLearnedIndexModule().then(m => m.syncLearnedIndex()).catch(() => {});
      const handoffHandler = createHostHandoffRoute(handoffStore, {
        trustedRequest: trustReq,
        resolveSessionId,
        onDisablePrivacyCurtain: async () => {
          if (typeof saveOverlayPatch !== 'function') throw Error('SETTINGS_UNAVAILABLE');
          const previousEnabled = desired.privacyCurtainEnabled !== false;
          const prev = desired;
          const next = normalizeSettings({ ...desired, privacyCurtainEnabled: false });
          suppressingCurtainAutoLift = true;
          let overlaySaved = false;
          try {
            await saveOverlayPatch({ privacyCurtainEnabled: false });
            overlaySaved = true;
            await applySettings(next);
            return { previousEnabled };
          } catch (error) {
            if (overlaySaved) {
              try {
                await saveOverlayPatch({ privacyCurtainEnabled: previousEnabled });
                await applySettings(normalizeSettings({ ...prev, privacyCurtainEnabled: previousEnabled }));
              } catch (rollbackError) {
                owner.logger?.warn?.('dsh-computer-use-win: privacyCurtainEnabled rollback after applySettings failure failed: %s', rollbackError?.message ?? rollbackError);
              }
            }
            throw error;
          } finally {
            suppressingCurtainAutoLift = false;
          }
        },
        onRollbackPrivacyCurtain: async (_handoff, token) => {
          if (typeof saveOverlayPatch !== 'function') return;
          const restoreVal = token && typeof token.previousEnabled === 'boolean' ? token.previousEnabled : true;
          // Compare-and-restore: only restore when our disable write is still the active state.
          if (desired.privacyCurtainEnabled !== false || restoreVal === false) return;
          suppressingCurtainAutoLift = true;
          try {
            await saveOverlayPatch({ privacyCurtainEnabled: restoreVal });
            await applySettings(normalizeSettings({ ...desired, privacyCurtainEnabled: restoreVal }));
          } catch (rollbackError) {
            owner.logger?.warn?.('dsh-computer-use-win: privacyCurtainEnabled rollback failed: %s', rollbackError?.message ?? rollbackError);
          } finally {
            suppressingCurtainAutoLift = false;
          }
        },
      });
      registerRoute(HANDOFF_ROUTE, handoffHandler);
      registerRoute(HANDOFF_STREAM_ROUTE, handoffHandler);
      registerRoute(DOCTOR_ROUTE, createLazyRouteHandler(async () => {
        const { createDoctorHttpHandler } = await import('./doctor.mjs');
        const handler = createDoctorHttpHandler({
          probes: doctorProbes,
          fixHandlers: doctorFixHandlers,
          trustedRequest: trustReq,
          getLocale: statusLocale,
        });
        doctorHttpInvalidate = () => handler.invalidateCache?.();
        return handler;
      }));
      const reportsOutDir = path.join(pluginDataRoot(), 'reports');
      registerRoute(TURN_REPORT_ROUTE, createHostTurnReportRoute({
        allowedImageDirs: buildTurnReportAllowedImageDirs({ controlDir: root }),
        outDir: reportsOutDir,
        openReport: process.platform === 'win32'
          ? async ({ filePath }) => {
              if (typeof filePath !== 'string' || !filePath.trim()) return false;
              const realRoot = realpathSync(reportsOutDir);
              const lst = lstatSync(filePath);
              if (lst.isSymbolicLink() || !lst.isFile()) return false;
              const realTarget = realpathSync(filePath);
              const rel = path.relative(realRoot, realTarget);
              if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !/\.html$/i.test(realTarget)) return false;
              const explorer = path.join(process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
              return await new Promise((resolve) => {
                const child = spawn(explorer, [realTarget], { detached: true, stdio: 'ignore', windowsHide: true });
                child.once('error', () => resolve(false));
                child.once('spawn', () => { child.unref(); resolve(true); });
              });
            }
          : undefined,
        loadTurnTimeline: (sessionId, turn) => activity?.getTurnTimeline?.(sessionId, turn) ?? null,
        trustedRequest: trustReq,
        resolveSessionId,
        getLocale: statusLocale,
      }));
      registerRoute(WORKFLOWS_ROUTE, createHostWorkflowRoute({
        env: process.env,
        trustedRequest: trustReq,
        controlDir: root,
        getTurnTimeline: (sid, turn) => activity?.getTurnTimeline?.(sid, turn) ?? null,
        getActiveRecording: () => readActiveRecordingFile(root),
        getLocale: statusLocale,
        resolveSessionId,
        onIndexChanged: syncIndexLazy,
      }));
      registerRoute(RECIPES_ROUTE, createLazyRouteHandler(async () => {
        const { createRecipeHttpHandler } = await import('./recipe-store.mjs');
        return createRecipeHttpHandler({
          env: process.env,
          trustedRequest: trustReq,
          onIndexChanged: syncIndexLazy,
        });
      }));
    }
  });
  ctx.inject(['sessionProjections'], owner => {
    if (typeof owner.sessionProjections?.register === 'function') owner.effect(() => {
      try { return owner.sessionProjections.register(createSessionToolsProjectionUnit(() => desired, { isOfficialCuaAvailable, getPriorCuwinUsage })); }
      catch (error) { owner.logger.warn('dsh-computer-use-win: session projection registration unavailable: %s', error?.message ?? error); return () => {}; }
    });
  });
  // /wincu is permanently registered for zero-model-token operational commands
  // (doctor, pause, resume, workflows/wf). Per-chat capability toggles remain
  // gated on desired.showChatControls === true and never pollute overrides when off.
  let wincuCommandsOwner, wincuCommandDispose;
  const syncWincuCommand = () => {
    const owner = wincuCommandsOwner;
    const wanted = Boolean(owner);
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
          description: 'Manage Computer Use Win (doctor, pause, resume, workflows, save-workflow, and session toggles)',
          input: { hint: '[doctor|pause|resume|workflows|save-workflow|on|off|toggle|desktop on|off|wincu|official|browser on|off|engine wincu|official]' },
          handler: ({ commandId, agent, rawInput, sessionId: ctxSessionId }) => {
            const session = agent?.session;
            const sessionId = session?.id ?? ctxSessionId ?? agent?.id;
            const ops = parseWincuOpsSubcommand(rawInput);
            if (ops) {
              return (async () => {
                const isZh = /^zh/i.test(String(statusLocale() ?? ''));
                if (ops.subcommand === 'doctor') {
                  const report = await runDoctorNow();
                  const layerSummary = report.layers.map(l => `${l.label || l.id}: ${l.status}`).join(' · ');
                  const view = sessionId && resolveSessionState({
                    sessionId, session, agent, excludeOpenSlashCommands: true,
                    excludeCommandId: commandId ?? findOpenWincuCommandId(session, rawInput),
                  });
                  let chat = view ? statusFor(view) : '';
                  if (view && !view.officialDesktop && report.layers[0]?.code === 'NO_CONTROL_TOOLS') {
                    chat = report.layers[0].summary;
                  } else if (agent && (view?.wincuDesktop || view?.browser) && report.layers[0]?.status === 'ok') {
                    const visible = chatHasWincuTools(ctx.tools, agent);
                    if (!visible) {
                      const note = visible === false
                        ? (isZh ? '当前工具列表中没有 CUWin，请检查本对话的工具权限' : 'CUWin is missing from this chat’s tool list. Check the tool permissions for this chat.')
                        : (isZh ? '暂时无法确认本对话的工具列表' : 'This chat’s tool list could not be verified');
                      chat = `${note} · ${chat}`;
                    }
                  }
                  const headline = isZh
                    ? `全局自检：${report.overall.toUpperCase()}（${layerSummary}）`
                    : `Global Doctor: ${report.overall.toUpperCase()} (${layerSummary})`;
                  const block = formatWincuCommandBlock({
                    cmd: 'doctor',
                    overall: report.overall,
                    layers: report.layers,
                    fixActions: report.fixActions,
                    wsl2: report.wsl2,
                    hibernation: report.hibernation,
                    checkedAt: report.checkedAt,
                  });
                  return { kind: 'success', text: [chat, headline, block].filter(Boolean).join('\n') };
                }
                if (ops.subcommand === 'pause') {
                  const paused = handoffStore.requestPause({
                    sessionId: sessionId || undefined,
                    reason: 'user_slash_pause',
                    source: 'slash_command',
                    ...(ops.args ? { instruction: ops.args.slice(0, 200) } : {}),
                  });
                  const rec = paused?.handoff ?? handoffStore.getSnapshot()?.current;
                  const sameOwner = !rec?.sessionId || !sessionId || rec.sessionId === sessionId;
                  const headline = isZh
                    ? '已暂停当前电脑/浏览器操控；完成手动操作后运行 /wincu resume 或在卡片点击「我已完成，继续」。'
                    : 'Paused desktop/browser automation; run /wincu resume or click "Done, continue" when ready.';
                  const block = formatWincuCommandBlock({
                    cmd: 'pause',
                    state: rec?.state ?? handoffStore.getSnapshot().state,
                    handoffId: sameOwner ? (rec?.handoffId ?? null) : null,
                    sessionId: sessionId || null,
                  });
                  return { kind: 'success', text: `${headline}\n${block}` };
                }
                if (ops.subcommand === 'resume') {
                  const snap = handoffStore.getSnapshot();
                  let resumed = false;
                  let handoffId = null;
                  let errorCode = null;
                  let manualResumeRequired = false;
                  let manualResumePrompt = null;
                  if (snap?.current && (snap.state === 'paused_by_user' || snap.state === 'awaiting_human')) {
                    const res = handoffStore.handleAction(
                      {
                        op: 'complete',
                        handoffId: snap.current.handoffId,
                        revision: snap.current.revision,
                        source: 'slash_command',
                      },
                      {
                        trustedSessionId: sessionId || null,
                        requireTrustedSession: true,
                        channel: 'slash_command',
                      },
                    );
                    if (res?.ok && res?.applied) {
                      resumed = true;
                      handoffId = snap.current.handoffId;
                      manualResumeRequired = Boolean(res.manualResumeRequired || res.resumePayload?.manualResumeRequired);
                      const rawPrompt = typeof res.manualResumePrompt === 'string' && res.manualResumePrompt.trim()
                        ? res.manualResumePrompt.trim()
                        : (typeof res.resumePayload?.manualResumePrompt === 'string' && res.resumePayload.manualResumePrompt.trim()
                          ? res.resumePayload.manualResumePrompt.trim()
                          : '');
                      if (rawPrompt) {
                        manualResumePrompt = rawPrompt;
                      } else if (manualResumeRequired) {
                        manualResumePrompt = isZh ? MANUAL_RESUME_PROMPT_ZH : MANUAL_RESUME_PROMPT_EN;
                      }
                    } else if (!res?.ok) {
                      errorCode = res?.error || 'HANDOFF_RESUME_REJECTED';
                    }
                  }
                  if (errorCode) {
                    const isMismatch = errorCode === 'HANDOFF_SESSION_MISMATCH';
                    const headline = isMismatch
                      ? (isZh ? '拒绝恢复：当前暂停或人工交接属于其他会话，请在原会话中运行 /wincu resume。' : 'Resume refused: the active pause or human handoff belongs to another session.')
                      : (isZh ? `拒绝恢复（${errorCode}）。` : `Resume refused (${errorCode}).`);
                    const block = formatWincuCommandBlock({
                      cmd: 'resume',
                      resumed: false,
                      error: errorCode,
                      handoffId: null,
                      state: handoffStore.getSnapshot(sessionId || undefined).state,
                    });
                    return { kind: 'error', text: `${headline}\n${block}` };
                  }
                  const headline = resumed
                    ? (manualResumeRequired
                      ? (isZh
                        ? `已确认人工操作完成，但上一轮对话已结束，无法自动续跑。请在聊天框发送以下提示以继续（将先只读核对当前页面/窗口状态，不重复提交）：\n${manualResumePrompt}`
                        : `Manual action confirmed, but the previous turn already ended so automatic resume cannot continue on its own. Send this message in chat to resume (read-only verification first, no re-submit):\n${manualResumePrompt}`)
                      : (isZh ? '已恢复执行，系统将先只读核对当前页面/窗口状态后再继续写入操作。' : 'Resumed automation; a read-only state verification is required before continuing.'))
                    : (isZh ? '当前没有等待恢复的暂停或人工交接任务。' : 'No active pause or human handoff to resume.');
                  const block = formatWincuCommandBlock({
                    cmd: 'resume',
                    resumed,
                    handoffId,
                    state: handoffStore.getSnapshot(sessionId || undefined).state,
                    manualResumeRequired,
                    ...(manualResumePrompt ? { manualResumePrompt } : {}),
                  });
                  return {
                    kind: 'success',
                    text: `${headline}\n${block}`,
                    manualResumeRequired,
                    ...(manualResumePrompt ? { manualResumePrompt } : {}),
                  };
                }
                if (ops.subcommand === 'save-workflow') {
                  const normalizedSid = typeof sessionId === 'string' ? sessionId.trim() : '';
                  if (!normalizedSid || normalizedSid.toLowerCase() === 'default') {
                    const headline = isZh
                      ? '本会话暂无可编译为工作流的成功浏览器或桌面操作步骤。'
                      : 'No recordable browser or desktop steps found in this session.';
                    const block = formatWincuCommandBlock({
                      cmd: 'save-workflow',
                      ok: false,
                      error: 'NO_RECORDABLE_STEPS',
                    });
                    return { kind: 'error', text: `${headline}\n${block}` };
                  }
                  try {
                    const [{ compileTurnTraceToDraft, readRedactedTurnTrace }, { writeDraft }] = await Promise.all([
                      import('./workflow-http.mjs'),
                      import('./workflow-recorder.mjs'),
                    ]);
                    const traceFile = path.join(root, 'turn-trace.jsonl');
                    const traceSteps = await readRedactedTurnTrace(traceFile, { sessionId: normalizedSid });
                    const timeline = activity?.getTurnTimeline?.(normalizedSid) ?? null;
                    const draft = compileTurnTraceToDraft({
                      traceSteps,
                      timeline,
                      name: ops.args || undefined,
                      sessionId: normalizedSid,
                    });
                    await writeDraft(draft, process.env);
                    const stepCount = draft.steps.length;
                    const riskCount = draft.steps.filter(s => s.risky === true).length;
                    const draftMeta = classifyWorkflowDraftKind(draft);
                    const headline = isZh
                      ? `已将本会话存为${draftMeta.labelZh}「${draft.title}」（${stepCount} 步，其中 ${riskCount} 步需确认），可在「设置 → 已学到的内容 → 待审草稿」审阅并转正。`
                      : `Saved session as ${draftMeta.labelEn} "${draft.title}" (${stepCount} steps, ${riskCount} risky). Review and promote it in Settings → Learned → Pending drafts.`;
                    const block = formatWincuCommandBlock({
                      cmd: 'save-workflow',
                      ok: true,
                      kind: draftMeta.kind,
                      surfaceKind: draftMeta.surfaceKind,
                      surfaces: draftMeta.surfaces,
                      draftId: draft.draftId,
                      title: draft.title,
                      stepCount,
                      riskCount,
                      expectedOrigin: draft.expectedOrigin || '',
                      ...(Array.isArray(draft.desktopApps) && draft.desktopApps.length
                        ? { desktopApps: draft.desktopApps.map(a => a.appKey || a.processName).filter(Boolean) }
                        : {}),
                      ...(Array.isArray(draft.artifacts) && draft.artifacts.length
                        ? { artifactCount: draft.artifacts.length }
                        : {}),
                    });
                    return { kind: 'success', text: `${headline}\n${block}` };
                  } catch (error) {
                    const raw = String(error?.message ?? error);
                    const code = /^[A-Z][A-Z0-9_]+/.exec(raw)?.[0] || 'NO_RECORDABLE_STEPS';
                    const headline = code === 'NO_RECORDABLE_STEPS'
                      ? (isZh ? '本会话暂无可编译为工作流的成功浏览器或桌面操作步骤。' : 'No recordable browser or desktop steps found in this session.')
                      : (isZh ? `保存工作流草稿失败（${code}）。` : `Could not save workflow draft (${code}).`);
                    const block = formatWincuCommandBlock({
                      cmd: 'save-workflow',
                      ok: false,
                      error: code,
                    });
                    return { kind: 'error', text: `${headline}\n${block}` };
                  }
                }
                // workflows / wf
                const { listCaseDetails } = await import('./test-cases.mjs');
                const { cases } = await listCaseDetails(process.env).catch(() => ({ cases: [] }));
                const items = cases.map(def => ({
                  name: def.name,
                  version: def.version ?? 1,
                  stepCount: Array.isArray(def.steps) ? def.steps.length : 0,
                  disabled: def.disabled === true,
                  needsRecheck: def.needsRecheck === true,
                  origin: def.version === 2 ? String(def.target?.origin ?? '') : '',
                }));
                const headline = items.length
                  ? (isZh
                      ? `已保存 ${items.length} 条本地工作流：${items.slice(0, 8).map(w => w.name + (w.needsRecheck ? '（待复核）' : w.disabled ? '（已停用）' : '')).join('、')}`
                      : `Saved workflows (${items.length}): ${items.slice(0, 8).map(w => w.name + (w.needsRecheck ? ' [needs recheck]' : w.disabled ? ' [disabled]' : '')).join(', ')}`)
                  : (isZh ? '当前暂无已保存的本地工作流。' : 'No saved local workflows yet.');
                const block = formatWincuCommandBlock({
                  cmd: 'workflows',
                  count: items.length,
                  workflows: items,
                });
                return { kind: 'success', text: `${headline}\n${block}` };
              })();
            }
            return enqueueSessionMutation(sessionId, async () => {
              if (agent) trackAgent(agent);
              if (session) trackSession(session);
              const activeCommandId = commandId ?? findOpenWincuCommandId(session, rawInput);
              const current = resolveSessionState({ sessionId, session, agent, excludeCommandId: activeCommandId, excludeOpenSlashCommands: true });
              const trimmed = String(rawInput ?? '').trim();
              if (!trimmed || trimmed === 'status' || trimmed === '?') {
                const baseText = statusFor(current);
                if (trimmed === 'status' && idleController.checkNow().hibernated) {
                  const isZh = /^zh/i.test(String(statusLocale() ?? ''));
                  return { kind: 'success', text: `${baseText}${isZh ? ' · 空闲休眠中' : ' (Idle hibernated)'}` };
                }
                return { kind: 'success', text: baseText };
              }
              if (!sessionChoicesActive(desired)) {
                return { kind: 'error', text: chatControlsDisabledText(statusLocale()) };
              }
              const currentOverride = sessionId ? sessionStore.getOverride(sessionId) : undefined;
              const base = {
                computerUse: currentOverride?.computerUse ?? null,
                browser: currentOverride?.browser ?? null,
                desktopEngine: normalizeDesktopEngine(currentOverride?.desktopEngine),
                ...(typeof currentOverride?.controlEnabled === 'boolean' ? { controlEnabled: currentOverride.controlEnabled } : {}),
                ...(typeof current.fallback?.controlEnabled === 'boolean' ? { defaultControlEnabled: current.fallback.controlEnabled } : {}),
                officialCuaAvailable: isOfficialCuaAvailable(),
              };
              const rawNext = parseWincuCommandArgs(rawInput, { ...base, defaultComputerUse: current.fallback.computerUse, defaultBrowser: current.fallback.browser, defaultDesktopEngine: current.fallback.desktopEngine }, desired);
              if (!rawNext) {
                return { kind: 'error', text: wincuUsageText(statusLocale()) };
              }
              const baseInheritsMaster = base.computerUse === null
                && base.browser === null
                && !base.desktopEngine
                && typeof base.controlEnabled !== 'boolean';
              const cmdEnablesLane = rawNext.controlEnabled === true
                || (rawNext.computerUse === true && base.computerUse !== true)
                || (rawNext.browser === true && base.browser !== true);
              const cmdPreservesMaster = baseInheritsMaster
                && typeof rawNext.controlEnabled !== 'boolean'
                && !cmdEnablesLane;
              const { override: next, materialized } = materializeRememberedOverride(rawNext, current.fallback, { preservesMaster: cmdPreservesMaster });
              if (sessionId) sessionStore.setOverride(sessionId, next);
              const nextView = viewForOverride(next, current.fallback);
              rememberChatChoice({ session, view: nextView });
              // Every agent: the subagents of this chat follow it (#116).
              syncAllAgents();
              const statusText = statusFor(nextView);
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
              const fallbackDiffersFromDefault = current.fallback.computerUse !== true
                || current.fallback.browser !== true
                || current.fallback.controlEnabled !== true
                || current.fallback.desktopEngine !== (normalizeDesktopEngine(desired.desktopEngine) ?? 'wincu');
              const usesChatDefault = relative && (base.computerUse === null || base.browser === null)
                && (!chatStartsOn(desired) || !!session?.header?.parentSession || fallbackDiffersFromDefault);
              const folded = hasHttpAfterActive && foldWincuSessionEvents(events, desired, { fallback: current.fallback });
              if (typeof session?.append === 'function' && (usesChatDefault || materialized ||
                  (folded && (folded.computerUse !== next.computerUse
                    || folded.browser !== next.browser
                    || (normalizeDesktopEngine(folded.desktopEngine) ?? null) !== (normalizeDesktopEngine(next.desktopEngine) ?? null)
                    || (typeof folded.controlEnabled === 'boolean' ? folded.controlEnabled : null) !== (typeof next.controlEnabled === 'boolean' ? next.controlEnabled : null))))) {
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
        sessionStore.untrackAgent(agent);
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
      if (hasSdkSection && agent && (restrictionChanged || !sessionState.wincuDesktop || !sessionState.browser)) {
        const sdkSecDef = typeof ctx.tools?.sdkSection === 'function' ? ctx.tools.sdkSection() : undefined;
        if (typeof sdkSecDef?.text === 'function') {
          try {
            sdkSectionText = sdkSecDef.text({ ...context, scope: context?.scope ?? agent });
          } catch {}
        }
      }
      const filtered = filterAssemblyForSession(assembled, { sessionState, globalSettings: desired, sdkSectionText });
      const { attachLearnedRecallToAssembly } = await loadLearnedIndexModule();
      return attachLearnedRecallToAssembly(filtered, {
        sessionState,
        globalSettings: desired,
      });
    }, { global: true });
  } catch {}
  const LEARNING_INTENT_TTL_MS = 5 * 60 * 1000;
  const learningIntents = new Map();
  let recallTracker = null;
  const ensureRecallTracker = async () => {
    const learnedMod = await loadLearnedIndexModule();
    if (!recallTracker) {
      recallTracker = learnedMod.createSessionRecallTracker({ maxSessions: 64, cooldownTurns: 4 });
    }
    return { learnedMod, tracker: recallTracker };
  };
  ctx.effect(() => () => { recallTracker?.clear(); recallTracker = null; compactionAnchors.clear(); compactionEpochStore.clear(); });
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
      const { learnedMod, tracker } = await ensureRecallTracker();
      const humanPrompt = learnedMod.extractClaimedHumanPrompt(payload?.messages);
      try {
        taintBridge.syncPreStep({ sessionId, turn: stepTurn, humanPrompt });
      } catch {}
      if (humanPrompt) {
        if (Number.isInteger(stepTurn) && stepTurn >= 1 && learnedMod.hasExplicitLearningIntent(humanPrompt)) {
          if (learningIntents.size >= 64 && !learningIntents.has(sessionId)) {
            learningIntents.delete(learningIntents.keys().next().value);
          }
          learningIntents.set(sessionId, { expiresAt: Date.now() + LEARNING_INTENT_TTL_MS, boundTurn: stepTurn });
        } else {
          learningIntents.delete(sessionId);
        }
      }
      let currentTurnTl = null;
      let latestTl = null;
      let activeAppHint = '';
      try {
        currentTurnTl = Number.isInteger(stepTurn) ? (activity?.getTurnTimeline?.(sessionId, stepTurn) ?? null) : null;
        latestTl = currentTurnTl ?? activity?.getTurnTimeline?.(sessionId) ?? null;
        const appHint = extractActiveAppHint(latestTl);
        if (appHint.key && tracker.noteActiveApp(sessionId, appHint.key)) {
          activeAppHint = appHint.queryHint || appHint.key;
        }
      } catch {}
      const sessionState = resolveSessionState({ sessionId, session, agent });
      const withRecall = await learnedMod.applyLearnedRecallPreStep({
        messages: payload?.messages,
        decision,
        sessionState,
        globalSettings: desired,
        recallTracker: tracker,
        sessionId,
        turn: stepTurn ?? 0,
        activeAppHint,
      });
      if (!sessionState.wincuDesktop && !sessionState.browser) return withRecall;
      const handoffSnap = handoffStore.getSnapshot(sessionId);
      const ownedHandoffState = handoffSnap?.state && handoffSnap.state !== 'idle' ? handoffSnap.state : 'idle';
      // Only treat the current turn's WCU timeline (or an explicitly running timeline on hosts
      // without turn ids) as active for routine Working Anchor emission; completed/stopped/failed
      // prior turns must never re-inject or resurrect on unrelated non-WCU turns (cross-turn WCU
      // continuity is already carried via activity.mjs priorContext on the next WCU tool call).
      const activeTl = currentTurnTl ?? (stepTurn === undefined && latestTl?.status === 'running' ? latestTl : null);
      // Only surface another session's privacyCurtain on an already-active WCU turn; never inject
      // another session's handoff/pause state into an unrelated non-WCU session.
      const activeHandoffState = ownedHandoffState !== 'idle'
        ? ownedHandoffState
        : (activeTl && handoffSnap?.privacyCurtain ? 'privacy_curtain' : 'idle');
      const activeHandoffId = ownedHandoffState !== 'idle'
        ? (handoffSnap?.handoffId ?? null)
        : (activeHandoffState === 'privacy_curtain' ? `privacy_curtain:${handoffSnap?.revision ?? 0}` : null);
      const anchorTimeline = activeTl ? { ...activeTl, handoffState: activeHandoffState } : null;
      const hasSessionProjection = Boolean(
        session && (
          typeof session.deriveMessages === 'function' ||
          (Array.isArray(session.surface?.nodes) && typeof session.eventAt === 'function') ||
          typeof session.snapshotEvents === 'function' ||
          Array.isArray(session.events)
        ),
      );
      const delivery = hasSessionProjection ? getSessionAnchorDelivery(session) : null;
      let committedSurfaceAnchorLoaded = false;
      let committedSurfaceAnchorHit = null;
      const getCommittedSurfaceAnchor = () => {
        if (!committedSurfaceAnchorLoaded) {
          committedSurfaceAnchorLoaded = true;
          committedSurfaceAnchorHit = findLatestVisibleWorkingAnchor({ session });
        }
        return committedSurfaceAnchorHit;
      };
      // Fallback reconciliation for sessions that append without emitting session/event:
      // only confirm a pending proposal if its exact message id actually landed on the live surface.
      if (delivery && delivery.pendingProposals.size > 0) {
        const latestVisible = getCommittedSurfaceAnchor();
        if (latestVisible?.msg && typeof latestVisible.msg.id === 'string' && delivery.pendingProposals.has(latestVisible.msg.id)) {
          confirmCommittedAnchor(session, latestVisible.msg);
        }
      }
      const planStepCtx = hasSessionProjection
        ? (activity?.getPlanState?.(sessionId, stepTurn) ?? { redundantPlanSeen: false, needsPlanNudge: false })
        : (activity?.consumePlanStepContext?.(sessionId, stepTurn) ?? { redundantPlanSeen: false, needsPlanNudge: false });
      let compactedDecision = withRecall;
      let compactionAnchor = null;
      if (withRecall?.kind === 'enter' && Array.isArray(withRecall.messages) && withRecall.messages.length > 0) {
        const compacted = compactHistoricalObservationsWithAnchor(withRecall.messages, {
          sessionId,
          workingAnchorStore: compactionAnchors,
          compactionEpochStore,
        });
        compactedDecision = { ...withRecall, messages: compacted.messages };
        compactionAnchor = compacted.anchor;
        if (compacted.epochAdvanced) {
          await compactionEpochStore.flush();
        }
      }
      try { dirtyLedger?.pruneExpired?.(); } catch {}
      const currentDirtyRev = typeof dirtyLedger?.getSessionRevision === 'function'
        ? dirtyLedger.getSessionRevision(sessionId)
        : null;
      const currentDirtyReminder = buildDirtyEditReminder(anchorTimeline, {
        dirtyLedger,
        sessionId,
        maxChars: 60,
      });
      const handoffEventUnseen = Boolean(
        delivery &&
        activeHandoffId &&
        delivery.deliveredHandoffIds.size > 0 &&
        !delivery.deliveredHandoffIds.has(activeHandoffId),
      );
      const dirtyEventUnseen = Boolean(
        delivery &&
        currentDirtyRev !== null &&
        delivery.deliveredDirtyRev !== null &&
        delivery.deliveredDirtyRev !== currentDirtyRev,
      );
      const attached = attachWorkingAnchorToDecision(compactedDecision, anchorTimeline, {
        dirtyLedger,
        dirtyReminder: currentDirtyReminder,
        sessionId,
        session,
        getCommittedSurfaceAnchor,
        activeHandoffState: activeHandoffState !== 'idle' ? activeHandoffState : '',
        handoffEventUnseen,
        dirtyEventUnseen,
        redundantPlanSeen: planStepCtx.redundantPlanSeen,
        planNudge: planStepCtx.needsPlanNudge,
        compactionAnchor,
      });
      const needsSurfaceConfirm = Boolean(
        delivery &&
        compactedDecision?.kind === 'enter' &&
        (
          (activeHandoffId && activeHandoffState !== 'idle') ||
          (currentDirtyRev !== null && currentDirtyReminder) ||
          planStepCtx.redundantPlanSeen
        ),
      );
      if (needsSurfaceConfirm && attached === compactedDecision) {
        // Confirm only components visibly covered on the committed session surface
        // (never uncommitted pendingMessages) and reuse the single memoized scan.
        const coveredHit = getCommittedSurfaceAnchor();
        const covered = coveredHit ? parseVisibleWorkingAnchorMessage(coveredHit.msg) : null;
        if (covered) {
          if (activeHandoffId && activeHandoffState !== 'idle' && hasExactHandoffTag(covered.summary, activeHandoffState)) {
            rememberDeliveredHandoffId(delivery, activeHandoffId);
          }
          if (currentDirtyRev !== null && currentDirtyReminder && covered.dirty === currentDirtyReminder) {
            delivery.deliveredDirtyRev = currentDirtyRev;
          }
          if (planStepCtx.redundantPlanSeen && covered.summary && covered.summary.includes(REDUNDANT_PLAN_ANCHOR_TAG)) {
            try {
              activity?.confirmPlanStepDelivered?.(sessionId, stepTurn, { redundantPlan: true });
            } catch {}
          }
        }
      }
      if (delivery && attached !== compactedDecision && Array.isArray(attached?.messages)) {
        const proposedMsg = attached.messages.at(-1);
        if (proposedMsg && typeof proposedMsg.id === 'string' && isWcuWorkingAnchorMessage(proposedMsg)) {
          const proposedParsed = parseVisibleWorkingAnchorMessage(proposedMsg);
          delivery.pendingProposals.set(proposedMsg.id, {
            turn: stepTurn,
            handoffId: activeHandoffId,
            expectedHandoffState: activeHandoffState !== 'idle' ? activeHandoffState : '',
            dirtyRev: proposedParsed?.dirty ? currentDirtyRev : null,
            expectedDirty: proposedParsed?.dirty ?? '',
            expectedPlanNudge: planStepCtx.needsPlanNudge ? PLAN_NUDGE_TEXT : '',
            expectsRedundantPlan: Boolean(
              planStepCtx.redundantPlanSeen &&
              proposedParsed?.summary &&
              proposedParsed.summary.includes(REDUNDANT_PLAN_ANCHOR_TAG),
            ),
          });
          while (delivery.pendingProposals.size > 16) {
            const oldest = delivery.pendingProposals.keys().next().value;
            if (oldest === undefined) break;
            delivery.pendingProposals.delete(oldest);
          }
        }
      }
      return attached;
    }, { global: true });
  } catch {}
  runtime.targetWindowFor = (exec, args) => {
    try {
      if (!activity) return undefined;
      const sid = exec?.agent?.session?.id ?? exec?.agent?.id;
      if (typeof sid !== 'string' || !sid.trim()) return undefined;
      const turn = exec?.agent?.phase?.kind === 'running' && Number.isInteger(exec.agent.phase.turn)
        ? exec.agent.phase.turn
        : undefined;
      const list = lastWindowList;
      if (list && list.sid === sid && exec.name === list.name.replace(/list_windows$/, 'batch') && isFormNavigationBatch(args)) {
        // Pre-execute and execute consult the same result. A failed lookup must
        // not fall through to an older timeline entry for a recycled HWND.
        list.consumer ??= new WeakSet([exec]);
        const age = Date.now() - list.at;
        const win = list.windows?.get(args.nativeWindowHandle);
        if (list.consumer.has(exec) && list.turn === turn && list.connection === connection && age >= 0 && age < 30000
            && !runtime.usesGuestLoopback?.() && win && (args.processId == null || args.processId === win.processId)) return win;
        return {};
      }
      const tl = (turn !== undefined ? activity.getTurnTimeline(sid, turn) : null)
        ?? activity.getTurnTimeline(sid);
      return extractTargetWindowFromTimeline(tl, args, { stampTrayIcon: policyMod.stampAuthoritativeTrayIconEvidence });
    } catch {
      return undefined;
    }
  };
  runtime.getSettings = () => desired;
  installHostPolicy(ctx, runtime);
  // The MCP server polls these files until DSH has closed its connection, which
  // runs alongside this adapter's disposal, and its next write would recreate a
  // removed directory. Remove it once the server has had time to exit; the
  // next start sweeps whatever a crash or a quit left behind.
  ctx.effect(() => () => { for (const delay of [1500, 6000]) setTimeout(() => removeControlDir(root), delay).unref(); });
  const sweepTimer = setTimeout(() => { void sweepControlDirs({ keep: root }).catch(logError); }, 3000);
  sweepTimer.unref();
  ctx.effect(() => () => clearTimeout(sweepTimer));
  // A new version alone is not a compatibility failure. Keep actionable
  // diagnostics for mismatched dependencies and known approval limitations.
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
  const desktopRoute = settings => JSON.stringify(!settings.computerUseEnabled ? ['disabled', ''] : settings.desktopTarget === 'hyperv' ? ['hyperv', settings.vmBackend, vmTargetOf(settings)] : ['local', '']);
  const signInRoute = effectiveSignInPolicyKey;
  runtime.desktopRoutePending = () => replacingBridge || runningDesktop !== desktopRoute(desired);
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
  getLocale = () => {
    if (Date.now() - localeReadAt > 5000) { uiLocale = readDshLocale(settingsService); localeReadAt = Date.now(); }
    return uiLocale;
  };
  // The plan is asked for only while the tools take it: not with the task list
  // grouping calls by itself, nor in a virtual machine, whose server may be older.
  activity = installActivity(ctx,runtime.activityFile,{getSettings:()=>desired,getLocale,requirePlan:()=>desired.taskListMode!=='auto'&&desired.desktopTarget!=='hyperv',stateFile:runtime.stateFile});
  const preExistingEpochSessions = compactionEpochStore.getSnapshot()?.sessions;
  if (preExistingEpochSessions && typeof activity?.bumpCompactionEpoch === 'function') {
    for (const [sid, rec] of Object.entries(preExistingEpochSessions)) {
      const target = Number.isSafeInteger(rec?.epoch) ? rec.epoch : 0;
      const current = typeof activity.getCompactionEpoch === 'function' ? activity.getCompactionEpoch(sid) : 0;
      if (target > current) activity.bumpCompactionEpoch(sid, target - current);
    }
  }
  const { installLearner } = await loadExperienceLearnerModule();
  learner = installLearner(ctx,{getSettings:()=>desired,getLocale});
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
  let backgroundOwner, backgroundReady, backgroundOpening = false;
  const backgroundRequest = backgroundRequestFileLocal(runtime.backgroundFile);
  const closeBackground = async () => {
    backgroundOpening = false;
    const owner = backgroundOwner;
    backgroundOwner = backgroundReady = undefined;
    try { rmSync(runtime.backgroundFile, { force: true }); } catch {}
    return owner?.dispose();
  };
  const openBackground = () => {
    if (backgroundOwner || backgroundOpening) return;
    backgroundOpening = true;
    void loadBackgroundDesktopModule().then(({ startBackgroundDesktop }) => {
      if (stopped || !backgroundOpening) return;
      backgroundOpening = false;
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
    }, error => {
      backgroundOpening = false;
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
    try {
      connection = ctx.plugin(bridge, options);
      await connection;
      lastBridgeErrorCode = undefined;
    } catch (error) {
      lastBridgeErrorCode = classifyBridgeStartupError(error, support.peerMismatches);
      throw error;
    }
  }
  let saveOverlayPatch, configDocumentPath = '', settingsSource = 'entry', namespaceScope, layoutId, layoutStatKey = '', layoutSaving = false, layoutRetry = { id: undefined, at: 0, delay: 0 };
  // A path can be saved and checked between two polls of the desktop backend.
  function readSavedConfig() {
    const raw=settingsSource==='namespace' ? namespaceScope?.get() : {...config,...repairStaleSettings(ctx.fiber.entry?.options?.config).value};
    return raw && normalizeSettings(raw);
  }
  const volatileConfigEntries = config && typeof config === 'object'
    ? Object.entries(config).filter(([, value]) => typeof value?.get === 'function')
    : [];
  const settingsPollGuard = createSettingsPollGuard({
    getFilePath: () => configDocumentPath,
    getSource: () => settingsSource,
    getNamespaceConfig: () => namespaceScope?.get(),
    getEntryConfig: () => ctx.fiber.entry?.options?.config,
    volatileEntries: volatileConfigEntries,
  });
  // The settings page applies each change as it is made. A burst of changes
  // (a few switches within a second) restarts the tools once, after the last.
  const SETTINGS_SETTLE_MS = 700;
  let settingsChangedAt = 0;
  atomicJson(runtime.configFile, desired);
  ctx.effect(() => () => { stopped = true; extensionHost.invalidate(); void closeBackground().catch(logError); });
  const isSelectedVm = ({ target, backend }) => desired.computerUseEnabled && desired.desktopTarget === 'hyperv' && desired.vmBackend === backend && vmTargetOf(desired) === target;
  let suppressingCurtainAutoLift = false;
  const applySettings = (next, nextJson, reconnectOptions) => {
    const forceRestart = Boolean(reconnectOptions && typeof reconnectOptions === 'object' && reconnectOptions.forceRestart === true);
    const reconnectVm = reconnectOptions && typeof reconnectOptions === 'object' && ('target' in reconnectOptions || 'backend' in reconnectOptions)
      ? reconnectOptions
      : null;
    const nextSettings = next === desired ? desired : normalizeSettings(next);
    const json = next === desired ? desiredJson : (nextJson ?? JSON.stringify(nextSettings));
    // A preview shows the DSH language of this moment. It goes into the
    // activity file before the server reads the new preview token.
    if (nextSettings.previewToken !== desired.previewToken || nextSettings.progressPreviewToken !== desired.progressPreviewToken) { localeReadAt = 0; activity.refresh(); }
    writeConfigIfChanged(nextSettings, json);
    // Windows readers can briefly deny replacement. Keep desired unchanged
    // on a failed write so the next poll retries the pending settings.
    if (nextSettings !== desired) {
      const prevDesired = desired;
      const chatModeChanged = prevDesired.chatDefault !== nextSettings.chatDefault
        || prevDesired.chatDefaultSince !== nextSettings.chatDefaultSince
        || prevDesired.desktopEngine !== nextSettings.desktopEngine;
      if (chatModeChanged) pinLiveTopLevelSessions();
      desired = nextSettings;
      if (!suppressingCurtainAutoLift && prevDesired.privacyCurtainEnabled !== false && nextSettings.privacyCurtainEnabled === false) {
        try {
          const snap = handoffStore.getSnapshot();
          const cur = snap?.current;
          if (cur && snap?.privacyCurtain && handoffStoreMod.isPasswordCurtainHandoff(cur)) {
            handoffStore.handleAction(
              { op: 'complete', handoffId: cur.handoffId, revision: cur.revision, source: 'settings_ui', ...(cur.sessionId ? { sessionId: cur.sessionId } : {}) },
              { channel: 'internal', ...(cur.sessionId ? { trustedSessionId: cur.sessionId, requireTrustedSession: true } : {}) },
            );
          }
        } catch {}
      }
      if (!desired.computerUseEnabled || desired.desktopTarget === 'hyperv') runtime.buildTrust?.clear();
      if (prevDesired.desktopTarget !== nextSettings.desktopTarget
        || prevDesired.vmBackend !== nextSettings.vmBackend
        || prevDesired.remoteHost !== nextSettings.remoteHost
        || prevDesired.hypervVm !== nextSettings.hypervVm
        || prevDesired.virtualboxVm !== nextSettings.virtualboxVm) {
        lastVmConfigure = null;
        lastVmProbe = null;
      }
      desiredJson = json;
      desiredKey = toolSelectionKey(desired);
      settingsChangedAt = Date.now();
      if (chatModeChanged) {
        const upgradingChatDefault = !prevDesired.chatDefaultMigrated && desired.chatDefaultMigrated;
        if (prevDesired.chatDefault === 'off' && desired.chatDefault !== 'off' && !upgradingChatDefault) {
          lastChatChoice = null;
          persistChatChoiceState();
        } else if (prevDesired.desktopEngine !== desired.desktopEngine && lastChatChoice) {
          const nextEngine = normalizeDesktopEngine(desired.desktopEngine) ?? 'wincu';
          const now = Date.now();
          lastChatChoice = { ...lastChatChoice, desktopEngine: nextEngine, updatedAt: now };
          const written = persistChatChoiceState({ at: now });
          if (written?.lastChoice) lastChatChoice = written.lastChoice;
        } else if (prevDesired.chatDefault !== desired.chatDefault) {
          persistChatChoiceState();
        }
      }
      const extBrowserConfigChanged = prevDesired.browserEnabled !== nextSettings.browserEnabled
        || prevDesired.browserExtension !== nextSettings.browserExtension
        || prevDesired.desktopTarget !== nextSettings.desktopTarget
        || prevDesired.browserApp !== nextSettings.browserApp
        || prevDesired.browserPath !== nextSettings.browserPath;
      if (extBrowserConfigChanged) {
        extInstallMod.invalidateInstalledBrowsersCache();
        extensionHost.invalidate();
      }
      ensureExtensionHost(desired);
      invalidateAllDoctorCaches({ preserveWritable: true });
      syncAllAgents();
      syncWincuCommand();
    }
    selectionPending++;
    const pending = updates.then(async () => {try{
      if (stopped || (reconnectVm && !isSelectedVm(reconnectVm))) return;
      if (!reconnectVm && !forceRestart && runningSelection === desiredKey) return;
      while (!reconnectVm && !forceRestart && !isSignInPolicyTightening(runningSignInSettings, desired) && !stopped && Date.now() - settingsChangedAt < SETTINGS_SETTLE_MS) await new Promise(resolve => setTimeout(resolve, 100));
      if (stopped || (!reconnectVm && !forceRestart && runningSelection === desiredKey)) return;
      const deadline = Date.now() + 65000;
      const pollMs = 100;
      let settleUntil;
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
        // The first cold call can spend longer than the debounce in the host
        // or starting the worker, before state.json reports any activity.
        if (stopped) break;
        if (!active && activeToolCalls === 0) {
          // A host can issue the next call as soon as it receives the result.
          // Allow one quiet poll between calls, bounded by the existing debounce.
          const now = performance.now();
          settleUntil ??= now + SETTINGS_SETTLE_MS;
          if (now - lastToolFinishedAt >= pollMs || now >= settleUntil ||
              reconnectVm || forceRestart || isSignInPolicyTightening(runningSignInSettings, desired)) break;
        }
        if (Date.now() > deadline) throw new Error('Tool selection change is waiting for the current desktop action to finish');
        await new Promise(resolve => setTimeout(resolve,pollMs));
      }
      if (stopped || (reconnectVm && !isSelectedVm(reconnectVm))) return;
      if (!reconnectVm && !forceRestart && runningSelection === desiredKey) return;
      // Claim the idle bridge synchronously, before prepareBridge can yield.
      replacingBridge = true;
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
      invalidateAllDoctorCaches({ preserveWritable: true });
      syncAllAgents();
    }catch(error){
      const delay=Math.min((selectionRetry.delay||250)*2,60000);selectionRetry={at:Date.now()+delay,delay};throw error;
    }finally{replacingBridge=false;selectionPending--;}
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
  const restoreControlFiles = ({ throwOnError = false } = {}) => {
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
    restore('settings.json', () => {
      atomicJson(runtime.configFile, hibernateRequestedAt !== null ? { ...desired, hibernateRequestedAt } : desired);
      lastWrittenConfigJson = hibernateRequestedAt !== null ? '' : desiredJson;
    });
    restore('handoff.json', () => { atomicJson(runtime.handoffFile, handoffStore.getSnapshot()); });
    const taintScopeSnap = taintBridge.getScopeSnapshot();
    if (taintScopeSnap) restore('taint-scope.json', () => { atomicJson(runtime.taintScopeFile, taintScopeSnap); });
    const compactionEpochSnap = compactionEpochStore.getSnapshot();
    if (compactionEpochSnap) restore('compaction-epoch.json', () => { atomicJson(runtime.compactionEpochFile, compactionEpochSnap); });
    if (runtime.hostPortBody) restore('host-ports.json', () => atomicJson(runtime.hostPortFile, runtime.hostPortBody));
    restore('activity.json', () => activity.refresh());
    if (backgroundReady) restore('background-desktop.json', () => atomicJson(runtime.backgroundFile, backgroundReady));
    // The pipe still holds the folder; its marker keeps another DSH's sweep off it.
    if (pipeHeld) restore('.pipe-owner', () => writeFileSync(path.join(root, '.pipe-owner'), '1'));
    if (failure) {
      logError(failure);
      if (throwOnError) throw failure;
    }
    if (!restored.length) return restored;
    if (Date.now() - restoreWarnedAt < 60000) { restoresSinceWarning++; return restored; }
    ctx.logger.warn('dsh-computer-use-win: files in %s were deleted while DSH was running (a temp-file cleanup?) and were written again: %s%s', root, restored.join(', '),
      restoresSinceWarning ? ` (${restoresSinceWarning} more times in the last minute)` : '');
    restoreWarnedAt = Date.now(); restoresSinceWarning = 0;
    return restored;
  };
  // Volatile references belong to this adapter. Keep their polling lifetime
  // with the owner rather than a settings-service injection child.
  ctx.effect(() => {
    const timer = setInterval(()=>{
      if (idleController.getState().hibernatePending) {
        try { idleController.checkNow(); } catch (error) { logError(error); }
      }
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
      // Short-circuit idle ticks via file stat (mtimeMs + size) + zero-alloc
      // shallow reference/volatile checks before normalizeSettings + JSON.stringify.
      try {
        if (settingsPollGuard.hasChanged()) {
          const next = readSavedConfig();
          if (next) {
            const nextJson = JSON.stringify(next);
            if (nextJson !== desiredJson) applySettings(next, nextJson).catch(logError);
          }
          settingsPollGuard.commitSnapshot();
        }
        if (runningSelection !== desiredKey && selectionPending === 0 && Date.now() >= selectionRetry.at) {
          applySettings(desired, desiredJson).catch(logError);
        }
      }
      catch (error) {
        settingsPollGuard.markDirty();
        logError(error);
      }
    },250);
    timer.unref(); return ()=>clearInterval(timer);
  });
  ctx.inject(['settings'], settingsContext => {
    settingsService = settingsContext.settings; localeReadAt = 0;
    settingsContext.effect(() => () => { settingsService = undefined; localeReadAt = 0; });
    settingsContext.on?.('settings/document-updated', ns => {
      if (String(ns) === 'locale') refreshLocale();
      else settingsPollGuard.markDirty();
    });
    if (settingsMode(settingsContext.settings) === 'entry') {
      if(typeof settingsContext.settings.update==='function')settingsContext.inject(['configEditor'],owner=>{
        // DSH 0.2.2's Loader (cordis 4.1) keeps a wrapper of the plugin's fiber
        // on its entry where 0.2.1 kept the fiber itself; the fiber knows its
        // entry either way (#72).
        configDocumentPath = typeof owner.configEditor?.documentPath === 'string' ? owner.configEditor.documentPath : '';
        settingsPollGuard.markDirty();
        // SettingsForms exposes only active fibers. Wait outside the activation
        // itself, then re-read the revision so a concurrent user edit wins.
        let disposed=false;
        if(chatDefaultUpgrade(desired))void Promise.resolve().then(async()=>{
          await ctx.fiber?.inertia;
          if(stopped||disposed)return;
          const entry=findOwnEntry(owner.configEditor.entries(),ctx.fiber);
          if(!entry)return;
          const row=owner.settings.describe?.().find(item=>item.ns===entry.options.id);
          if(!row||row.writable===false)return;
          const patch=chatDefaultUpgrade(row.value);
          if(patch)await owner.settings.update(row.ns,patch,row.revision);
        }).catch(logError);
        saveOverlayPatch=patch=>{
          const entries=owner.configEditor.entries();
          const entry=findOwnEntry(entries,ctx.fiber);
          if(!entry)throw Error('DSH has no editable profile entry for this plugin (check if it is duplicated or nested inside another entry), so overlay position and size changes cannot be saved.');
          return owner.settings.update(entry.options.id,patch);
        };
        return ()=>{disposed=true;saveOverlayPatch=undefined;configDocumentPath='';settingsPollGuard.markDirty();};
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
    settingsPollGuard.markDirty();
    settingsContext.effect(() => () => { settingsSource = 'entry';namespaceScope=undefined;saveOverlayPatch=undefined;settingsPollGuard.markDirty(); });
    saveOverlayPatch=patch=>scope.update(patch);
    desired = normalizeSettings(scope.get()); desiredJson = JSON.stringify(desired); desiredKey = toolSelectionKey(desired); writeConfigIfChanged(desired, desiredJson);
    syncAllAgents(); syncWincuCommand();
    settingsContext.effect(() => scope.watch(next => {
      try { return applySettings(next).catch(logError); }
      catch (error) { logError(error); }
    }));
    if(chatDefaultUpgrade(desired))void Promise.resolve().then(()=>{
      if(stopped||namespaceScope!==scope)return;
      const patch=chatDefaultUpgrade(scope.get());
      if(patch)return scope.update(patch);
    }).catch(logError);
    if (connection) {
      try { void applySettings(desired, desiredJson).catch(logError); }
      catch (error) { logError(error); }
    }
  });
  idleController.start();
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
