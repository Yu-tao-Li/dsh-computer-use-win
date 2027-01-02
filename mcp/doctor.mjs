// 4-layer real-time connection diagnostic engine ("Doctor") for DSH host.
// Strictly separates read-only diagnostics (GET /api/doctor, runFourLayerDoctor)
// from explicit whitelisted repair actions (POST /api/doctor { op: 'fix', action }).
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRedactor } from './diagnostics.mjs';
import { STORAGE_CHECK_ERROR_CODES, classifyStorageSecurityError, formatAclPrincipalLabel, formatAclRuleHintText, parseSanitizedAclRuleHint, sanitizeAclRuleHint } from './acl-hint.mjs';
import { isTrustedLocalExperienceRequest } from './experience-learner.mjs';
import { exactKeys, readJsonBody } from './shared-utils.mjs';
import {
  NAT_UNREACHABLE_MESSAGE,
  NETWORKING_UNKNOWN_MESSAGE,
  checkWslDisplay,
  discoverWindowsUserBrowser,
  findLinuxBrowserExecutable,
  getWslNetworkingInfo,
  isWslEnv,
  resolveWindowsLocalAppData,
  wslDistroName,
} from './browser-wsl.mjs';

const PLUGIN_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return typeof pkg?.version === 'string' && pkg.version.trim() ? pkg.version.trim() : 'unknown';
  } catch {
    return 'unknown';
  }
})();

export const WSL2_MIRRORED_CONFIG_SNIPPET = '[wsl2]\nnetworkingMode=mirrored';
export const WSL2_EXTENSION_PIPE_BOUNDARY =
  'Windows browser extensions communicate over a Windows Named Pipe (\\\\.\\pipe\\...) hosted by Native Messaging Host, which cannot cross the WSL2 VM kernel boundary into Linux processes. In WSL2, use a Linux browser via WSLg/headless, enable networkingMode=mirrored with Windows browser remote debugging (127.0.0.1), or run DSH Desktop natively on Windows for extension mode.';

export const DOCTOR_ROUTE = '/dsh-computer-use-win/api/doctor';
export const EXPECTED_NATIVE_DLL_HELPERS = Object.freeze(['native', 'ocr', 'clipboard', 'takeover']);
export const DEFAULT_NATIVE_MANIFEST_DIR = fileURLToPath(new URL('../scripts/native', import.meta.url));

export const DOCTOR_LAYER_LABELS = Object.freeze({
  desktop_backend: Object.freeze({ zh: '桌面服务与权限', en: 'Desktop service & permissions' }),
  extension_pipe: Object.freeze({ zh: '扩展本地连接', en: 'Local extension connection' }),
  extension_connection: Object.freeze({ zh: '浏览器扩展连接', en: 'Browser extension connection' }),
  target_probe: Object.freeze({ zh: '标签页状态', en: 'Tab status' }),
});

function normalizeDoctorLocale(locale) {
  return /^en\b/i.test(String(locale ?? 'zh').trim()) ? 'en' : 'zh';
}

function layerLabelFor(id, isEn) {
  const pair = DOCTOR_LAYER_LABELS[id];
  if (!pair) return id;
  return isEn ? pair.en : pair.zh;
}

export const DOCTOR_FIX_ACTIONS = Object.freeze([
  'restart_bridge',
  'restore_control_dir',
  'repair_native_host',
  'reset_storage_acl',
  'register_custom_browser',
  'open_extension_guide',
  'open_store',
  'probe_target_page',
  'evict_dead_browser',
]);

const FIX_ACTION_LAYERS = Object.freeze({
  restart_bridge: 1,
  restore_control_dir: 1,
  repair_native_host: 2,
  reset_storage_acl: 2,
  register_custom_browser: 3,
  open_extension_guide: 3,
  open_store: 3,
  probe_target_page: 4,
  evict_dead_browser: 4,
});

export const DOCTOR_FIX_ACTION_META = Object.freeze({
  restart_bridge: Object.freeze({
    action: 'restart_bridge',
    layer: 1,
    layerId: 'desktop_backend',
    labelKey: 'doctorRestartBridge',
    mode: 'host_handler',
    degradedFallback: 'manual_guidance',
    readOnly: false,
    idempotent: true,
    requiresBrowserId: false,
    summary: '重启并重连桌面操控 MCP 桥接进程',
    summaryEn: 'Restart and reconnect the desktop MCP bridge',
    fallbackHint: '当前宿主未注册自动重启桥接处理器，请在插件设置中关闭再重新开启电脑操控开关，或重启 DSH Desktop',
    fallbackHintEn: 'Automatic bridge restart is unavailable in this host. Toggle Computer Use off and on in settings, or restart DSH Desktop.',
    manualSteps: Object.freeze([
      '在插件设置中关闭「桌面操控」后再重新打开',
      '若仍断开，请重启 DSH Desktop 后点击「重新检查」',
    ]),
    manualStepsEn: Object.freeze([
      'Toggle Desktop control off and back on in plugin settings',
      'If still disconnected, restart DSH Desktop and click "Recheck"',
    ]),
  }),
  restore_control_dir: Object.freeze({
    action: 'restore_control_dir',
    layer: 1,
    layerId: 'desktop_backend',
    labelKey: 'doctorRestoreControlDir',
    mode: 'host_handler',
    degradedFallback: 'manual_guidance',
    readOnly: false,
    idempotent: true,
    requiresBrowserId: false,
    summary: '重建被系统清理的临时控制目录与状态文件',
    summaryEn: 'Restore missing control directory and runtime state files',
    fallbackHint: '当前宿主未注册控制目录自动恢复处理器，请重新保存一次插件设置或重启 DSH Desktop 以重建临时目录',
    fallbackHintEn: 'Control directory recovery handler is unavailable. Save plugin settings once or restart DSH Desktop to recreate control files.',
    manualSteps: Object.freeze([
      '确认系统临时目录当前用户具备写入权限且未被清理工具锁定',
      '在设置页保存一次配置或重启 DSH Desktop 后重新检查',
    ]),
    manualStepsEn: Object.freeze([
      'Ensure the user temp directory is writable and not locked by cleanup software',
      'Save settings once or restart DSH Desktop and click "Recheck"',
    ]),
  }),
  repair_native_host: Object.freeze({
    action: 'repair_native_host',
    layer: 2,
    layerId: 'extension_pipe',
    labelKey: 'doctorFixNativeHost',
    mode: 'host_handler',
    degradedFallback: 'manual_guidance',
    readOnly: false,
    idempotent: true,
    requiresBrowserId: false,
    summary: '重新注册浏览器扩展 Native Messaging Host 清单与管道密钥',
    summaryEn: 'Re-register browser extension Native Messaging Host manifest and pipe secret',
    fallbackHint: '当前宿主未注册 Native Host 自动修复处理器；请确认 DSH 与浏览器以相同普通权限运行，并在设置中重新开启扩展通道',
    fallbackHintEn: 'Native Host repair handler is unavailable. Ensure DSH and the browser share the same standard privilege level and re-enable the extension toggle.',
    manualSteps: Object.freeze([
      '确认 DSH Desktop 与浏览器均以普通用户权限启动（避免一方管理员导致 Win32 错误 5）',
      '在插件设置中关闭再重新打开「浏览器扩展」开关以重写清单',
    ]),
    manualStepsEn: Object.freeze([
      'Run both DSH Desktop and the browser as a standard user (avoids Win32 error 5)',
      'Toggle Browser extension off and on in settings to rewrite the manifest',
    ]),
  }),
  reset_storage_acl: Object.freeze({
    action: 'reset_storage_acl',
    layer: 2,
    layerId: 'extension_pipe',
    labelKey: 'doctorResetStorageAcl',
    mode: 'host_handler',
    degradedFallback: 'manual_guidance',
    readOnly: false,
    idempotent: true,
    requiresBrowserId: false,
    requiresConfirm: true,
    summary: '经确认后仅将 CUWin 数据目录 NTFS 权限收紧为当前用户、SYSTEM 与 Administrators（绝不改动父目录）',
    summaryEn: 'After confirmation, reset NTFS permissions only on the CUWin data folder to current user, SYSTEM, and Administrators (never modifies parent folders)',
    fallbackHint: '当前宿主未注册数据目录权限重设处理器；请按 README [WCU-ACL] 使用 icacls 仅收紧 CUWin 自身数据目录权限（勿修改父目录 AppData/用户目录）',
    fallbackHintEn: 'Storage ACL reset handler is unavailable in this host. Follow README [WCU-ACL] to tighten only the CUWin data folder with icacls (never modify parent AppData/profile folders).',
    manualSteps: Object.freeze([
      '确认 CUWin 数据目录归属当前用户或本机管理员，且不包含符号链接/目录联接',
      '按 README [WCU-ACL] 仅对 CUWin 数据目录收紧 NTFS 权限（勿改 AppData/用户目录），再点击「重新检查」',
    ]),
    manualStepsEn: Object.freeze([
      'Verify the CUWin data folder is owned by your account or local Administrators and contains no symlink/junction',
      'Tighten NTFS permissions only on the CUWin data folder per README [WCU-ACL] (never parent AppData/profile folders), then click "Recheck"',
    ]),
  }),
  register_custom_browser: Object.freeze({
    action: 'register_custom_browser',
    layer: 3,
    layerId: 'extension_connection',
    labelKey: 'doctorRegisterCustom',
    mode: 'host_handler',
    degradedFallback: 'manual_guidance',
    readOnly: false,
    idempotent: true,
    requiresBrowserId: false,
    summary: '为自定义或便携浏览器写入当前用户（HKCU）Native Messaging Host 注册表项',
    summaryEn: 'Register HKCU Native Messaging Host entry for a custom or portable browser',
    fallbackHint: '当前宿主未注册自定义浏览器一键注册处理器；请在「网页与浏览器」设置中重新保存自定义浏览器路径并执行扩展管道修复',
    fallbackHintEn: 'Custom browser registration handler is unavailable. Re-save the custom browser path in Browser settings and run Native Host repair.',
    manualSteps: Object.freeze([
      '在「浏览器操控」设置中确认自定义浏览器可执行文件路径有效并重新保存',
      '执行第 2 层「修复本地连接配置」后重启自定义浏览器并重新检查',
    ]),
    manualStepsEn: Object.freeze([
      'Verify and re-save the custom browser executable path in Browser control settings',
      'Run Layer 2 local connection repair, restart the custom browser, and recheck',
    ]),
  }),
  open_extension_guide: Object.freeze({
    action: 'open_extension_guide',
    layer: 3,
    layerId: 'extension_connection',
    labelKey: 'doctorOpenExtGuide',
    mode: 'client_ui',
    degradedFallback: 'client_ui',
    readOnly: true,
    idempotent: true,
    requiresBrowserId: false,
    summary: '展开并滚动定位到设置页的浏览器扩展安装与更新方法',
    summaryEn: 'Open and scroll to the browser extension install and update instructions',
    fallbackHint: '请在插件设置页查看浏览器扩展安装方法，并确认浏览器中已启用扩展',
    fallbackHintEn: 'Open the browser extension install instructions in plugin settings and verify the extension is enabled in your browser.',
    manualSteps: Object.freeze([
      '在插件设置页打开「查看安装方法」',
      '在浏览器扩展管理页启用「Computer Use Win 浏览器连接扩展」并打开一个普通网页标签页',
    ]),
    manualStepsEn: Object.freeze([
      'Open the browser extension install instructions in plugin settings',
      'Enable Computer Use Win Browser Connector in your browser extensions and open a regular web tab',
    ]),
  }),
  open_store: Object.freeze({
    action: 'open_store',
    layer: 3,
    layerId: 'extension_connection',
    labelKey: 'doctorOpenStore',
    mode: 'client_ui',
    degradedFallback: 'client_ui',
    readOnly: true,
    idempotent: true,
    requiresBrowserId: false,
    summary: '打开官方扩展商店或本地加载说明',
    summaryEn: 'Open the official extension store or unpacked installation instructions',
    fallbackHint: '请在插件设置页通过商店链接或本地加载说明安装 Computer Use Win 浏览器连接扩展',
    fallbackHintEn: 'Install Computer Use Win Browser Connector via the store link or unpacked folder instructions in settings.',
    manualSteps: Object.freeze([
      '从插件设置页获取 Chrome / Edge / Firefox 扩展商店安装入口',
      '安装完成后固定工具栏图标并重新检查',
    ]),
    manualStepsEn: Object.freeze([
      'Open the Chrome / Edge / Firefox extension store link from settings',
      'Pin the extension icon after install and click "Recheck"',
    ]),
  }),
  probe_target_page: Object.freeze({
    action: 'probe_target_page',
    layer: 4,
    layerId: 'target_probe',
    labelKey: 'doctorProbeTarget',
    mode: 'probe_refresh',
    degradedFallback: 'probe_refresh',
    readOnly: true,
    idempotent: true,
    requiresBrowserId: false,
    summary: '重新检查当前活动网页标签页状态（只读，不点击、不修改页面）',
    summaryEn: 'Recheck the active web tab status (read-only; does not click or modify the page)',
    fallbackHint: '已降级为刷新四层连接诊断状态；若目标页仍无响应，请切换到普通网页标签页（非浏览器内部页）后重试',
    fallbackHintEn: 'Fell back to refreshing 4-layer connection diagnostics. Switch to a regular web tab (not an internal browser page) and retry.',
    manualSteps: Object.freeze([
      '切换到可访问的普通网页标签页（避开 chrome:// 或 edge:// 内部页）',
      '若页面被弹窗阻塞，先关闭弹窗后点击「重新检查」',
    ]),
    manualStepsEn: Object.freeze([
      'Switch to a regular web page tab (avoid chrome:// or edge:// internal pages)',
      'Dismiss any blocking modal dialog and click "Recheck"',
    ]),
  }),
  evict_dead_browser: Object.freeze({
    action: 'evict_dead_browser',
    layer: 4,
    layerId: 'target_probe',
    labelKey: 'doctorEvictDeadBrowser',
    mode: 'host_handler',
    degradedFallback: 'manual_guidance',
    readOnly: false,
    idempotent: true,
    requiresBrowserId: false,
    summary: '清理失效的浏览器连接与已退出专用浏览器的连接缓存',
    summaryEn: 'Clear stale browser connections and cached state of an exited dedicated browser',
    fallbackHint: '当前宿主未注册失效浏览器连接清理处理器；可重连桥接服务或关闭残留的 DSH 专用浏览器窗口后重新检查',
    fallbackHintEn: 'Stale browser connection cleanup handler is unavailable. Reconnect the bridge or close lingering dedicated DSH browser windows and recheck.',
    manualSteps: Object.freeze([
      '关闭残留的 DSH 专用浏览器窗口（如有）',
      '执行第 1 层「重连桥接服务」或重新运行任务以刷新浏览器连接',
    ]),
    manualStepsEn: Object.freeze([
      'Close any lingering dedicated DSH browser window',
      'Reconnect the bridge in Layer 1 or start a new browser task to refresh connections',
    ]),
  }),
});

export function buildFixActionsContract(fixHandlers = null) {
  const out = {};
  for (const action of DOCTOR_FIX_ACTIONS) {
    const meta = DOCTOR_FIX_ACTION_META[action];
    const handlerRegistered = Boolean(fixHandlers && typeof fixHandlers[action] === 'function');
    const available = handlerRegistered || meta.degradedFallback !== 'manual_guidance';
    out[action] = {
      ...meta,
      manualSteps: [...meta.manualSteps],
      manualStepsEn: [...meta.manualStepsEn],
      handlerRegistered,
      available,
    };
  }
  return out;
}

const ALLOWED_POST_KEYS = Object.freeze(['op', 'action', 'layer', 'browserId', 'confirmed']);
const MAX_BODY_BYTES = 8 * 1024;
const DEFAULT_CACHE_TTL_MS = 15 * 1000;
const POLICY_BLOCKED_WIN32 = new Set([577, 1260, 4551]);
const SMART_APP_CONTROL_RE = /\b4551\b|0x800711c7|smart\s*app\s*control|application\s*control\s*policy|智能应用控制|应用控制策略/i;
const SAFE_BROWSER_ID = /^[a-z0-9._-]{1,64}$/i;
let cachedWslWinLocalAppData = null;

export function resetWslDoctorCacheForTest() {
  cachedWslWinLocalAppData = null;
}
const POSIX_USER_PATH_RE = /(?<![A-Za-z0-9_])(?:\/mnt\/[a-zA-Z]\/[^\s"'<>|]+|\/(?:home|Users)\/[^\s"'<>|]+|~[\\/][^\s"'<>|]+)/g;
const BARE_JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const AWS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const ANSI_AND_CTRL_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~])?|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const SAFE_CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SAFE_VM_BACKENDS = new Set(['hyperv', 'wsb', 'virtualbox', 'winrm']);

function createDoctorRedactor(customRedact) {
  const baseRedact = makeRedactor();
  return (value) => {
    let text = String(value ?? '').replace(ANSI_AND_CTRL_RE, '');
    if (typeof customRedact === 'function') {
      try {
        text = String(customRedact(text) ?? '');
      } catch { /* fall back to default redactor */ }
    }
    text = baseRedact(text);
    text = text.replace(POSIX_USER_PATH_RE, '<path>');
    text = text.replace(BARE_JWT_RE, '<secret>');
    text = text.replace(AWS_KEY_RE, '<secret>');
    return text;
  };
}

function redactOneLine(value, redact, maxLen = 180) {
  const clean = redact(String(value ?? '')).replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function sanitizeConnectedBrowsersList(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList.slice(0, 16)
    .filter((item) => item && typeof item === 'object')
    .map((item) => {
      const ver = typeof item.extensionVersion === 'string'
        ? item.extensionVersion
        : (typeof item.version === 'string' ? item.version : '0.0.0');
      const caps = item.capabilities && typeof item.capabilities === 'object' && !Array.isArray(item.capabilities)
        ? Object.fromEntries(
          Object.entries(item.capabilities)
            .filter(([k, v]) => /^[A-Za-z0-9_]{1,40}$/.test(k) && (typeof v === 'number' || typeof v === 'boolean')),
        )
        : {};
      return {
        app: typeof item.app === 'string' && /^[a-z0-9._-]{1,32}$/i.test(item.app) ? item.app : 'chromium',
        version: /^\d+(?:\.\d+){0,3}$/.test(ver) ? ver : '0.0.0',
        capabilities: caps,
      };
    });
}

function sanitizeInterception(raw, redact) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const isCode = SAFE_CODE_RE.test(trimmed);
    return {
      code: isCode ? trimmed : 'INTERCEPTED',
      channel: 'unknown',
      reason: isCode ? trimmed : redactOneLine(trimmed, redact, 140),
    };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawCode = typeof raw.code === 'string' ? raw.code.trim() : '';
  const code = rawCode && SAFE_CODE_RE.test(rawCode) ? rawCode : null;
  const rawChannel = typeof raw.channel === 'string' ? raw.channel.trim().toLowerCase() : '';
  const channel = rawChannel && /^[a-z0-9_-]{1,32}$/.test(rawChannel) ? rawChannel : null;
  const rawSource = typeof raw.source === 'string' ? raw.source.trim().toLowerCase() : '';
  const source = rawSource && /^[a-z0-9_-]{1,32}$/.test(rawSource) ? rawSource : null;
  const rawReason = typeof raw.reason === 'string'
    ? raw.reason
    : (typeof raw.summary === 'string' ? raw.summary : (typeof raw.message === 'string' ? raw.message : ''));
  const reason = rawReason.trim() ? redactOneLine(rawReason, redact, 140) : null;
  const at = typeof raw.at === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(raw.at)
    ? raw.at
    : (Number.isFinite(raw.at) && raw.at > 0 ? new Date(raw.at).toISOString() : null);
  const count = Number.isSafeInteger(raw.count) && raw.count > 0 ? raw.count : null;
  if (!code && !reason && !channel && !source) return null;
  return {
    ...(code ? { code } : {}),
    ...(channel ? { channel } : {}),
    ...(source ? { source } : {}),
    ...(reason ? { reason } : {}),
    ...(at ? { at } : {}),
    ...(count !== null ? { count } : {}),
  };
}

function isDoctorLayerHealthy(layer) {
  if (!layer || typeof layer !== 'object') return false;
  if (layer.status === 'error') return false;
  return layer.status === 'ok' || layer.status === 'info' || layer.healthy === true;
}

function finalizeDoctorLayer(layer) {
  if (!layer || typeof layer !== 'object') return layer;
  if (layer.status === 'error') {
    return { ...layer, healthy: false, ...(layer.idle ? { idle: false } : {}) };
  }
  const healthy = isDoctorLayerHealthy(layer);
  return { ...layer, healthy };
}

function isReparsePointStat(st) {
  return Boolean(st && (st.isSymbolicLink?.() === true || st.isReparsePoint === true));
}

function isValidTrueTypeHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  // TrueType (00 01 00 00), OpenType CFF ('OTTO'), Apple TrueType ('true'), TrueType Collection ('ttcf')
  if (buf[0] === 0x00 && buf[1] === 0x01 && buf[2] === 0x00 && buf[3] === 0x00) return true;
  const tag = buf.subarray(0, 4).toString('ascii');
  return tag === 'OTTO' || tag === 'true' || tag === 'ttcf';
}

function readFontHeaderBytes(filePath) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(4);
    const n = readSync(fd, buf, 0, 4, 0);
    return n >= 4 ? buf : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

// Consistent with R1 P2-4 and scripts/check-extension-storage.ps1:
// Inspects the UNRESOLVED storage root path FIRST (never calling realpathSync before lstat)
// so a junction/symlink on the root folder itself or any sensitive child target is caught honestly.
export function inspectStorageRootAcl({
  root,
  lstat = lstatSync,
  readdir = readdirSync,
} = {}) {
  if (typeof root !== 'string' || !root.trim()) {
    return {
      checked: false,
      exists: false,
      ok: true,
      status: 'ok',
      healthy: true,
      code: 'NOT_CHECKED',
      reparsePoint: false,
      unresolvedRootReparsePoint: false,
      reparseTargets: [],
      issues: [],
    };
  }
  const unresolvedRoot = path.resolve(root.trim());
  const issues = [];
  let rootExists = false;

  const safeLstat = (targetPath) => {
    try {
      return { ok: true, stat: lstat(targetPath) };
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        return { ok: false, missing: true };
      }
      return { ok: false, error };
    }
  };

  const rootProbe = safeLstat(unresolvedRoot);
  if (rootProbe.ok) {
    rootExists = true;
    if (isReparsePointStat(rootProbe.stat)) {
      issues.push({ target: 'root', reason: 'reparse_point', unresolvedRoot: true });
    } else if (!rootProbe.stat.isDirectory?.()) {
      issues.push({ target: 'root', reason: 'not_a_directory', unresolvedRoot: true });
    } else {
      const hostDir = path.join(unresolvedRoot, 'browser-host');
      const targets = [
        { path: hostDir, label: 'browser-host' },
        { path: path.join(hostDir, 'secret'), label: 'browser-host\\secret' },
        { path: path.join(hostDir, 'host.mjs'), label: 'browser-host\\host.mjs' },
        { path: path.join(hostDir, 'host.cmd'), label: 'browser-host\\host.cmd' },
        { path: path.join(hostDir, 'host-config.json'), label: 'browser-host\\host-config.json' },
        { path: path.join(hostDir, 'com.dsh.computer_use.json'), label: 'browser-host\\com.dsh.computer_use.json' },
        { path: path.join(hostDir, 'com.dsh.computer_use.firefox.json'), label: 'browser-host\\com.dsh.computer_use.firefox.json' },
        { path: path.join(unresolvedRoot, 'browser-extension'), label: 'browser-extension' },
        { path: path.join(unresolvedRoot, 'browser-extension-firefox'), label: 'browser-extension-firefox' },
      ];
      const hostProbe = safeLstat(hostDir);
      if (hostProbe.ok && hostProbe.stat.isDirectory?.() && !isReparsePointStat(hostProbe.stat)) {
        try {
          for (const name of readdir(hostDir)) {
            if (/^browser-host-.*\.exe$/i.test(String(name))) {
              targets.push({ path: path.join(hostDir, name), label: `browser-host\\${name}` });
            }
          }
        } catch {}
      }
      for (const target of targets) {
        const probe = safeLstat(target.path);
        if (!probe.ok) {
          if (!probe.missing) {
            issues.push({ target: target.label, reason: 'acl_unreadable', unresolvedRoot: false });
          }
          continue;
        }
        if (isReparsePointStat(probe.stat)) {
          issues.push({ target: target.label, reason: 'reparse_point', unresolvedRoot: false });
        }
      }
    }
  } else if (!rootProbe.missing) {
    issues.push({ target: 'root', reason: 'acl_unreadable', unresolvedRoot: true });
  }

  const reparseTargets = issues.filter((i) => i.reason === 'reparse_point').map((i) => i.target);
  const reparsePoint = reparseTargets.length > 0;
  const unresolvedRootReparsePoint = issues.some((i) => i.reason === 'reparse_point' && i.unresolvedRoot === true);
  const ok = issues.length === 0;
  const status = ok ? 'ok' : 'error';
  return {
    checked: true,
    exists: rootExists,
    ok,
    status,
    healthy: status === 'error' ? false : ok,
    // lstat-only precheck can confirm reparse points, never NTFS owner/Allow ACL violations.
    code: ok ? 'OK' : (reparsePoint ? 'STORAGE_REPARSE_POINT_DENIED' : 'STORAGE_ACL_CHECK_FAILED'),
    reparsePoint,
    unresolvedRootReparsePoint,
    reparseTargets,
    issues,
  };
}

// Pure read-only 4-DLL native manifest integrity checker (consistent with scripts/native-loader.ps1 & scripts/build-native.ps1).
export function inspectNativeDllManifest({
  nativeDir,
  expectedVersion = PLUGIN_VERSION,
  verifySha256 = true,
  platform = process.platform,
  lstat = lstatSync,
  readFile = readFileSync,
  readdir = readdirSync,
} = {}) {
  const hasExplicitNativeDir = typeof nativeDir === 'string' && nativeDir.trim().length > 0;
  const applicable = Boolean(hasExplicitNativeDir || platform === 'win32');
  if (!applicable) {
    return {
      applicable: false,
      checked: false,
      ok: true,
      status: 'skipped',
      healthy: true,
      code: 'NOT_APPLICABLE',
      expectedCount: EXPECTED_NATIVE_DLL_HELPERS.length,
      verifiedCount: 0,
      schemaVersion: null,
      runtime: null,
      version: null,
      expectedVersion,
      helpers: {},
      missing: [],
      mismatched: [],
      reparsePoints: [],
      unexpected: [],
      issues: [],
    };
  }
  const dir = hasExplicitNativeDir ? path.resolve(nativeDir.trim()) : DEFAULT_NATIVE_MANIFEST_DIR;
  const manifestPath = path.join(dir, 'manifest.json');
  const missing = [];
  const mismatched = [];
  const reparsePoints = [];
  const unexpected = [];
  const issues = [];
  const helpersOut = {};
  let schemaVersion = null;
  let runtime = null;
  let manifestVersion = null;
  let verifiedCount = 0;

  try {
    const dirStat = lstat(dir);
    if (isReparsePointStat(dirStat)) {
      reparsePoints.push('native');
      issues.push('native_dir_reparse_point');
    } else if (!dirStat.isDirectory?.()) {
      issues.push('native_dir_not_directory');
    }
  } catch {
    missing.push('native');
    issues.push('native_dir_missing');
  }

  let manifest = null;
  if (issues.length === 0) {
    try {
      const mStat = lstat(manifestPath);
      if (isReparsePointStat(mStat)) {
        reparsePoints.push('manifest.json');
        issues.push('manifest_reparse_point');
      } else if (!mStat.isFile?.()) {
        issues.push('manifest_not_file');
      } else {
        const rawText = readFile(manifestPath, 'utf8');
        manifest = JSON.parse(String(rawText).replace(/^\uFEFF/, ''));
      }
    } catch (error) {
      if (error?.code === 'ENOENT') {
        missing.push('manifest.json');
        issues.push('manifest_missing');
      } else {
        issues.push('manifest_invalid_json');
      }
    }
  }

  if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
    schemaVersion = manifest.schemaVersion ?? null;
    runtime = typeof manifest.runtime === 'string' ? manifest.runtime : null;
    manifestVersion = typeof manifest.version === 'string' ? manifest.version.trim() : null;
    if (schemaVersion !== 1) issues.push('unsupported_schema_version');
    if (runtime !== 'netfx-clr4') issues.push('unsupported_runtime');
    if (expectedVersion && expectedVersion !== 'unknown' && manifestVersion !== expectedVersion) {
      issues.push('manifest_version_stale');
    }

    const rawHelpers = manifest.helpers && typeof manifest.helpers === 'object' && !Array.isArray(manifest.helpers)
      ? manifest.helpers
      : {};
    for (const key of Object.keys(rawHelpers)) {
      if (!EXPECTED_NATIVE_DLL_HELPERS.includes(key)) {
        unexpected.push(key);
        issues.push(`unexpected_helper:${key}`);
      }
    }
    try {
      const expectedDllSet = new Set(EXPECTED_NATIVE_DLL_HELPERS.map((name) => `wcu-${name}-netfx.dll`));
      for (const entryName of readdir(dir)) {
        if (/\.dll$/i.test(String(entryName)) && !expectedDllSet.has(String(entryName))) {
          unexpected.push(String(entryName));
          issues.push(`unexpected_dll:${entryName}`);
        }
      }
    } catch {}

    for (const name of EXPECTED_NATIVE_DLL_HELPERS) {
      const expectedFile = `wcu-${name}-netfx.dll`;
      const entry = rawHelpers[name];
      if (!entry || typeof entry !== 'object') {
        missing.push(expectedFile);
        issues.push(`missing_manifest_entry:${name}`);
        helpersOut[name] = { ok: false, file: expectedFile, reason: 'missing_manifest_entry' };
        continue;
      }
      if (entry.file !== expectedFile) {
        mismatched.push(expectedFile);
        issues.push(`invalid_helper_filename:${name}`);
        helpersOut[name] = { ok: false, file: expectedFile, reason: 'invalid_filename' };
        continue;
      }
      const expectedSha = typeof entry.sha256 === 'string' ? entry.sha256.trim().toLowerCase() : '';
      const expectedSourceHash = typeof entry.sourceHash === 'string' ? entry.sourceHash.trim().toLowerCase() : '';
      if (!/^[0-9a-f]{64}$/.test(expectedSha) || !/^[0-9a-f]{16}$/.test(expectedSourceHash)) {
        mismatched.push(expectedFile);
        issues.push(`invalid_manifest_hashes:${name}`);
        helpersOut[name] = { ok: false, file: expectedFile, reason: 'invalid_manifest_hashes' };
        continue;
      }
      const dllPath = path.join(dir, expectedFile);
      let dllStat;
      try {
        dllStat = lstat(dllPath);
      } catch {
        missing.push(expectedFile);
        issues.push(`dll_missing:${expectedFile}`);
        helpersOut[name] = { ok: false, file: expectedFile, reason: 'dll_missing' };
        continue;
      }
      if (isReparsePointStat(dllStat)) {
        reparsePoints.push(expectedFile);
        issues.push(`dll_reparse_point:${expectedFile}`);
        helpersOut[name] = { ok: false, file: expectedFile, reason: 'reparse_point' };
        continue;
      }
      if (!dllStat.isFile?.()) {
        mismatched.push(expectedFile);
        issues.push(`dll_not_file:${expectedFile}`);
        helpersOut[name] = { ok: false, file: expectedFile, reason: 'not_regular_file' };
        continue;
      }
      if (verifySha256) {
        try {
          const bytes = readFile(dllPath);
          const actualSha = createHash('sha256').update(bytes).digest('hex').toLowerCase();
          if (actualSha !== expectedSha) {
            mismatched.push(expectedFile);
            issues.push(`sha256_mismatch:${expectedFile}`);
            helpersOut[name] = { ok: false, file: expectedFile, reason: 'sha256_mismatch' };
            continue;
          }
        } catch {
          mismatched.push(expectedFile);
          issues.push(`dll_read_failed:${expectedFile}`);
          helpersOut[name] = { ok: false, file: expectedFile, reason: 'dll_read_failed' };
          continue;
        }
      }
      verifiedCount += 1;
      helpersOut[name] = { ok: true, file: expectedFile };
    }
  } else if (issues.length === 0) {
    issues.push('manifest_invalid');
  }

  const ok = issues.length === 0 && verifiedCount === EXPECTED_NATIVE_DLL_HELPERS.length;
  const status = ok ? 'ok' : 'error';
  return {
    checked: true,
    ok,
    status,
    healthy: status === 'error' ? false : ok,
    code: ok ? 'OK' : 'NATIVE_MANIFEST_INTEGRITY_ERROR',
    expectedCount: EXPECTED_NATIVE_DLL_HELPERS.length,
    verifiedCount,
    schemaVersion,
    runtime,
    version: manifestVersion,
    expectedVersion,
    helpers: helpersOut,
    missing,
    mismatched,
    reparsePoints,
    unexpected,
    issues,
  };
}

// Read-only Win11 SegoeIcons.ttf (+ Win10 segmdl2.ttf fallback) glyph font availability verifier.
export function inspectGlyphFonts({
  fontDirs,
  env = process.env,
  platform = process.platform,
  lstat = lstatSync,
  readHeader = readFontHeaderBytes,
} = {}) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  const explicitDirs = Array.isArray(fontDirs) ? fontDirs.filter((d) => typeof d === 'string' && d.trim()) : null;
  const applicable = Boolean(explicitDirs !== null || platform === 'win32');
  if (!applicable) {
    return {
      applicable: false,
      checked: false,
      available: false,
      segoeIconsAvailable: false,
      segoeIconsCorrupt: false,
      segmdl2Available: false,
      segmdl2Corrupt: false,
      loadedFonts: [],
      status: 'info',
      healthy: true,
      code: 'NOT_APPLICABLE',
    };
  }
  const dirs = explicitDirs ?? (() => {
    const out = [];
    const windir = safeEnv.WINDIR || safeEnv.SystemRoot || '';
    if (windir) out.push(path.join(windir, 'Fonts'));
    const localAppData = safeEnv.LOCALAPPDATA || '';
    if (localAppData) out.push(path.join(localAppData, 'Microsoft', 'Windows', 'Fonts'));
    return out;
  })();

  const probeFont = (filename) => {
    let sawCorrupt = false;
    for (const dir of dirs) {
      const candidate = path.join(dir, filename);
      let st;
      try {
        st = lstat(candidate);
      } catch {
        continue;
      }
      if (isReparsePointStat(st) || !st.isFile?.() || !(Number(st.size) > 0)) {
        sawCorrupt = true;
        continue;
      }
      const header = readHeader(candidate);
      if (isValidTrueTypeHeader(header)) {
        return { available: true, corrupt: false };
      }
      sawCorrupt = true;
    }
    return { available: false, corrupt: sawCorrupt };
  };

  const segoe = probeFont('SegoeIcons.ttf');
  const mdl2 = probeFont('segmdl2.ttf');
  const loadedFonts = [];
  if (segoe.available) loadedFonts.push('SegoeIcons.ttf');
  if (mdl2.available) loadedFonts.push('segmdl2.ttf');
  const available = loadedFonts.length > 0;
  const status = segoe.available
    ? 'ok'
    : (segoe.corrupt && !mdl2.available ? 'error' : (mdl2.available ? 'info' : 'warn'));
  const code = segoe.available
    ? 'SEGOE_ICONS_AVAILABLE'
    : (segoe.corrupt ? 'SEGOE_ICONS_CORRUPT' : (mdl2.available ? 'SEGOE_ICONS_FALLBACK_MDL2' : 'SEGOE_ICONS_UNAVAILABLE'));
  return {
    applicable: true,
    checked: true,
    available,
    segoeIconsAvailable: segoe.available,
    segoeIconsCorrupt: segoe.corrupt,
    segmdl2Available: mdl2.available,
    segmdl2Corrupt: mdl2.corrupt,
    loadedFonts,
    status,
    healthy: status === 'error' ? false : available,
    code,
  };
}

function normalizeNativeManifestDiag(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.applicable === false || raw.status === 'skipped') {
    return {
      applicable: false,
      checked: false,
      ok: true,
      status: 'skipped',
      healthy: true,
      code: 'NOT_APPLICABLE',
      expectedCount: Number.isSafeInteger(raw.expectedCount) ? raw.expectedCount : EXPECTED_NATIVE_DLL_HELPERS.length,
      verifiedCount: 0,
    };
  }
  const missing = Array.isArray(raw.missing) ? raw.missing.map((s) => String(s)).slice(0, 16) : [];
  const mismatched = Array.isArray(raw.mismatched) ? raw.mismatched.map((s) => String(s)).slice(0, 16) : [];
  const reparsePoints = Array.isArray(raw.reparsePoints) ? raw.reparsePoints.map((s) => String(s)).slice(0, 16) : [];
  const unexpected = Array.isArray(raw.unexpected) ? raw.unexpected.map((s) => String(s)).slice(0, 16) : [];
  const issues = Array.isArray(raw.issues) ? raw.issues.map((s) => String(s)).slice(0, 24) : [];
  const hasFault = raw.ok === false || raw.status === 'error' || missing.length > 0 || mismatched.length > 0 || reparsePoints.length > 0 || unexpected.length > 0 || issues.length > 0;
  const status = hasFault ? 'error' : (raw.status === 'warn' ? 'warn' : 'ok');
  const expectedCount = Number.isSafeInteger(raw.expectedCount) ? raw.expectedCount : EXPECTED_NATIVE_DLL_HELPERS.length;
  const verifiedCount = Number.isSafeInteger(raw.verifiedCount) ? raw.verifiedCount : (hasFault ? 0 : expectedCount);
  return {
    checked: raw.checked !== false,
    ok: !hasFault,
    status,
    healthy: status === 'error' ? false : (raw.healthy !== false && !hasFault),
    code: hasFault ? (typeof raw.code === 'string' && SAFE_CODE_RE.test(raw.code) && raw.code !== 'OK' ? raw.code : 'NATIVE_MANIFEST_INTEGRITY_ERROR') : 'OK',
    expectedCount,
    verifiedCount,
    ...(raw.version ? { version: String(raw.version).slice(0, 32) } : {}),
    ...(raw.runtime ? { runtime: String(raw.runtime).slice(0, 32) } : {}),
    ...(missing.length ? { missing } : {}),
    ...(mismatched.length ? { mismatched } : {}),
    ...(reparsePoints.length ? { reparsePoints } : {}),
    ...(unexpected.length ? { unexpected } : {}),
    ...(issues.length ? { issues } : {}),
  };
}

function normalizeStorageAclDiag(raw, redact) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const reparseTargets = Array.isArray(raw.reparseTargets)
    ? raw.reparseTargets.map((t) => redactOneLine(t, redact, 64)).filter(Boolean).slice(0, 16)
    : [];
  const rawIssues = Array.isArray(raw.issues) ? raw.issues.slice(0, 16) : [];
  const issues = rawIssues.map((item) => {
    if (typeof item === 'string') return { target: 'root', reason: redactOneLine(item, redact, 64) };
    if (item && typeof item === 'object') {
      return {
        target: redactOneLine(item.target || 'root', redact, 64),
        reason: redactOneLine(item.reason || 'acl_error', redact, 64),
        ...(item.unresolvedRoot === true ? { unresolvedRoot: true } : {}),
      };
    }
    return null;
  }).filter(Boolean);
  const parsedRule = raw.ruleHint && typeof raw.ruleHint === 'object'
    ? sanitizeAclRuleHint(raw.ruleHint, { includeRawSid: true })
    : parseSanitizedAclRuleHint(typeof raw.aclError === 'string' ? raw.aclError : '', { includeRawSid: true });
  const rawCode = typeof raw.code === 'string' && SAFE_CODE_RE.test(raw.code) ? raw.code : '';
  const reparsePoint = Boolean(
    raw.reparsePoint === true ||
    raw.unresolvedRootReparsePoint === true ||
    rawCode === 'STORAGE_REPARSE_POINT_DENIED' ||
    rawCode === 'WCU_STORAGE_REPARSE_POINT' ||
    parsedRule?.kind === 'reparse_point' ||
    reparseTargets.length > 0 ||
    issues.some((i) => i.reason === 'reparse_point'),
  );
  const unresolvedRootReparsePoint = Boolean(
    raw.unresolvedRootReparsePoint === true ||
    issues.some((i) => i.reason === 'reparse_point' && (i.unresolvedRoot === true || i.target === 'root')),
  );
  const hasFault = Boolean(raw.ok === false || raw.status === 'error' || reparsePoint || issues.length > 0);
  const status = hasFault ? 'error' : (raw.status === 'warn' ? 'warn' : 'ok');
  const hasOnlyNonAclCheckIssues = issues.length > 0
    && issues.every((i) => i.reason === 'not_a_directory' || i.reason === 'acl_unreadable' || i.reason === 'check_failed');
  const hasConfirmedAclIssue = Boolean(
    !reparsePoint && (
      (parsedRule && (parsedRule.kind === 'allow_rule' || parsedRule.kind === 'owner')) ||
      issues.some((i) => i.reason === 'acl_error' || i.reason === 'allow_rule' || i.reason === 'owner') ||
      ((rawCode === 'STORAGE_ACL_DENIED' || rawCode === 'WCU_STORAGE_ACL_DENIED') && !hasOnlyNonAclCheckIssues)
    ),
  );
  let resolvedCode = 'OK';
  if (hasFault) {
    if (reparsePoint) {
      resolvedCode = 'STORAGE_REPARSE_POINT_DENIED';
    } else if (hasConfirmedAclIssue) {
      resolvedCode = 'STORAGE_ACL_DENIED';
    } else {
      resolvedCode = 'STORAGE_ACL_CHECK_FAILED';
    }
  }
  return {
    checked: raw.checked !== false,
    ok: !hasFault,
    status,
    healthy: status === 'error' ? false : (raw.healthy !== false && !hasFault),
    code: resolvedCode,
    reparsePoint,
    unresolvedRootReparsePoint,
    ...(reparseTargets.length ? { reparseTargets } : {}),
    ...(issues.length ? { issues } : {}),
    ...(parsedRule ? { ruleHint: parsedRule } : {}),
  };
}

function normalizeGlyphFontsDiag(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const loadedFonts = Array.isArray(raw.loadedFonts)
    ? raw.loadedFonts.filter((f) => typeof f === 'string' && /^[A-Za-z0-9._-]{1,48}$/.test(f)).slice(0, 8)
    : [];
  const segoeIconsAvailable = raw.segoeIconsAvailable === true || raw.available === true && loadedFonts.includes('SegoeIcons.ttf');
  const segmdl2Available = raw.segmdl2Available === true || loadedFonts.includes('segmdl2.ttf');
  const segoeIconsCorrupt = raw.segoeIconsCorrupt === true;
  const available = raw.available === true || segoeIconsAvailable || segmdl2Available;
  const status = raw.status === 'error'
    ? 'error'
    : (segoeIconsAvailable ? 'ok' : (segoeIconsCorrupt && !segmdl2Available ? 'error' : (raw.status === 'warn' || (!available && raw.applicable !== false) ? 'warn' : 'info')));
  const code = typeof raw.code === 'string' && SAFE_CODE_RE.test(raw.code)
    ? raw.code
    : (segoeIconsAvailable ? 'SEGOE_ICONS_AVAILABLE' : (segoeIconsCorrupt ? 'SEGOE_ICONS_CORRUPT' : (segmdl2Available ? 'SEGOE_ICONS_FALLBACK_MDL2' : 'SEGOE_ICONS_UNAVAILABLE')));
  return {
    applicable: raw.applicable !== false,
    checked: raw.checked !== false,
    available,
    segoeIconsAvailable,
    segoeIconsCorrupt,
    segmdl2Available,
    loadedFonts,
    status,
    healthy: status === 'error' ? false : (raw.healthy === true || available || raw.applicable === false),
    code,
  };
}

function compareVersion(left, right) {
  const parse = (v) => String(v ?? '0').split('.').map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(left);
  const b = parse(right);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function resolveProbe(probes, camelKey, snakeKey) {
  const source = probes?.[camelKey] ?? probes?.[snakeKey];
  if (typeof source === 'function') {
    const val = await source();
    return val && typeof val === 'object' ? val : {};
  }
  return source && typeof source === 'object' ? source : {};
}

function evaluateLayer1DesktopBackend(raw, redact, context = {}) {
  const isEn = normalizeDoctorLocale(context.locale) === 'en';
  const label = layerLabelFor('desktop_backend', isEn);
  const bridgeState = typeof raw.bridgeState === 'string' ? raw.bridgeState : 'connected';
  const registeredTools = Number.isSafeInteger(raw.registeredTools) ? raw.registeredTools : null;
  const configuredTools = Number.isSafeInteger(raw.configuredTools) ? raw.configuredTools : null;
  const uiaOk = raw.uiaOk !== false;
  const screenshotOk = raw.screenshotOk !== false;
  const controlDirWritable = raw.controlDirWritable !== false;
  const rawPrivilege = typeof raw.privilege === 'string' ? raw.privilege.trim().toLowerCase() : '';
  const elevated = raw.elevated === true
    || rawPrivilege === 'admin'
    || rawPrivilege === 'administrator'
    || rawPrivilege === 'elevated'
    || rawPrivilege === 'high'
    || rawPrivilege === '管理员';
  const privilege = elevated ? 'admin' : 'standard';
  const privilegeLabel = isEn
    ? (elevated ? 'admin' : 'standard')
    : (elevated ? '管理员' : '标准');
  const hasElevatedWindows = raw.hasElevatedWindows === true;
  const desktopTarget = typeof raw.desktopTarget === 'string' && raw.desktopTarget.trim()
    ? raw.desktopTarget.trim()
    : 'quiet';
  const vmMode = raw.vmMode === true || desktopTarget === 'hyperv';
  const rawVmBackend = typeof raw.vmBackend === 'string' ? raw.vmBackend.trim().toLowerCase() : '';
  const vmBackend = vmMode
    ? (SAFE_VM_BACKENDS.has(rawVmBackend) ? rawVmBackend : (rawVmBackend && /^[a-z0-9_-]{1,24}$/.test(rawVmBackend) ? rawVmBackend : 'hyperv'))
    : null;
  const rawVmTarget = typeof raw.vmTarget === 'string' ? raw.vmTarget.trim() : '';
  const hasVmTarget = rawVmTarget.length > 0;
  const vmTarget = hasVmTarget ? redactOneLine(rawVmTarget, redact, 80) : null;
  const vmNeedsTarget = vmMode && vmBackend !== 'wsb';
  const vmMissingTarget = vmNeedsTarget && !hasVmTarget;
  const vmCredentialOk = raw.vmConfigured === true
    && raw.vmCredentialPresent !== false
    && raw.vmAvailable !== false;
  // Never default vmConfigured to true in VM mode when unverified/omitted.
  const vmConfigured = vmMode ? (vmCredentialOk && !vmMissingTarget) : (raw.vmConfigured !== false);
  const guestLocked = raw.guestLocked === true
    || raw.vmGuestLocked === true
    || raw.lastErrorCode === 'WCU_HYPERV_DESKTOP_LOCKED';
  const rawErrorText = typeof raw.error === 'string'
    ? raw.error
    : (typeof raw.lastError === 'string' ? raw.lastError : '');
  const smartAppControlBlocked = raw.smartAppControlBlocked === true
    || raw.nativeDllBlocked === true
    || Number(raw.win32Error) === 4551
    || raw.lastErrorCode === 'WCU_SMART_APP_CONTROL_BLOCKED'
    || SMART_APP_CONTROL_RE.test(rawErrorText);
  const hibernated = raw.hibernated === true;
  const lastInterception = sanitizeInterception(
    raw.lastInterception ?? raw.recentInterception ?? raw.lastBlockedEvent,
    redact,
  );
  const nativeManifest = normalizeNativeManifestDiag(raw.nativeManifest ?? raw.nativeDlls ?? context.nativeManifest);
  const glyphFonts = normalizeGlyphFontsDiag(raw.glyphFonts ?? raw.segoeIcons ?? context.glyphFonts);
  const layer1Acl = normalizeStorageAclDiag(
    raw.storageAcl ?? raw.aclCheck ?? (
      raw.controlDirReparsePoint === true || raw.unresolvedRootReparsePoint === true
        ? { ok: false, reparsePoint: true, unresolvedRootReparsePoint: raw.unresolvedRootReparsePoint === true, reparseTargets: ['root'] }
        : null
    ),
    redact,
  );

  const bridgeStartupErrorCode = typeof raw.bridgeStartupErrorCode === 'string'
    && (raw.bridgeStartupErrorCode === 'BRIDGE_HOST_ABI_MISMATCH'
      || raw.bridgeStartupErrorCode === 'BRIDGE_IMPORT_FAILED'
      || raw.bridgeStartupErrorCode === 'BRIDGE_STARTUP_FAILED')
    ? raw.bridgeStartupErrorCode
    : '';
  const facts = {
    bridgeState,
    ...(registeredTools !== null ? { registeredTools } : {}),
    ...(configuredTools !== null ? { configuredTools } : {}),
    ...(bridgeStartupErrorCode ? { bridgeStartupErrorCode } : {}),
    uiaOk,
    screenshotOk,
    controlDirWritable,
    elevated,
    privilege,
    privilegeLabel,
    hasElevatedWindows,
    integrityLevel: elevated ? 'high' : 'medium',
    desktopTarget,
    vmMode,
    ...(smartAppControlBlocked ? { smartAppControlBlocked: true } : {}),
    ...(vmMode ? {
      vmBackend,
      vmTarget,
      hasVmTarget,
      vmConfigured,
      guestLocked,
    } : {}),
    ...(lastInterception ? { lastInterception } : {}),
    ...(nativeManifest ? { nativeManifest } : {}),
    ...(glyphFonts ? { glyphFonts } : {}),
    ...(layer1Acl ? { storageAcl: layer1Acl } : {}),
    ...(raw.hibernated !== undefined ? { hibernated } : {}),
  };

  if (layer1Acl && layer1Acl.status === 'error') {
    if (!layer1Acl.reparsePoint && layer1Acl.code === 'STORAGE_ACL_CHECK_FAILED') {
      return {
        id: 'desktop_backend',
        label,
        index: 1,
        status: 'error',
        healthy: false,
        code: 'STORAGE_ACL_CHECK_FAILED',
        summary: isEn ? 'Data directory security check did not complete' : '数据目录安全检查未完成',
        detail: isEn
          ? 'The private NTFS folder check did not complete (for example due to concurrent writes or a check timeout). Folder permissions were not confirmed invalid; retry or reopen the client.'
          : '私有 NTFS 目录安全检查未完成（可能受并发写入或校验超时影响），尚未确认目录权限异常；请稍后重试或重启客户端。',
        facts,
        fix: { action: 'restore_control_dir', labelKey: 'doctorRestoreControlDir' },
        askDshPromptKey: 'doctorAskDshDesktopBackend',
      };
    }
    const isUnresolvedRoot = layer1Acl.unresolvedRootReparsePoint === true;
    const l1RuleHint = !layer1Acl.reparsePoint && layer1Acl.ruleHint?.kind !== 'reparse_point'
      ? layer1Acl.ruleHint
      : null;
    let l1AclDetail;
    if (layer1Acl.reparsePoint) {
      l1AclDetail = isEn
        ? `Private NTFS folder required (no ReparsePoint/junction allowed on ${layer1Acl.reparseTargets?.join(', ') || 'root'}). See README [WCU-ACL].`
        : `必须使用私有 NTFS 目录（禁止在 ${layer1Acl.reparseTargets?.join(', ') || 'root'} 上使用重解析点/目录联接），详见 README [WCU-ACL]`;
    } else if (l1RuleHint?.kind === 'owner') {
      l1AclDetail = formatAclRuleHintText(l1RuleHint, { isEn });
    } else if (l1RuleHint?.kind === 'allow_rule') {
      const target = l1RuleHint.target || 'root';
      const principalDesc = formatAclPrincipalLabel(l1RuleHint, { isEn }) || (isEn ? 'untrusted principal' : '非受信任主体');
      const rightsPart = l1RuleHint.rights ? (isEn ? ` (${l1RuleHint.rights})` : `（权限：${l1RuleHint.rights}）`) : '';
      const srcZh = l1RuleHint.ruleSource === 'inherited' ? '继承' : '显式';
      l1AclDetail = isEn
        ? `Detected ${l1RuleHint.ruleSource} Allow rule on ${target} for ${principalDesc}${rightsPart}. Tighten permissions on the data directory or use a private NTFS folder per README [WCU-ACL].`
        : `检测到 ${target} 存在${srcZh} Allow 规则：${principalDesc}${rightsPart}。请收紧数据目录权限或改用私有 NTFS 目录，详见 README [WCU-ACL]。`;
    } else {
      l1AclDetail = isEn
        ? 'The data directory failed private NTFS ACL verification (must be owned by your account or local Administrators without untrusted Allow rules). Inspect permissions or move data to a private NTFS folder per README [WCU-ACL].'
        : '数据目录未通过私有 NTFS ACL 权限校验（须归属当前账户或本机管理员，且不能对非受信任账户或用户组开放访问权限）。请核对目录权限或迁至私有 NTFS 目录，详见 README [WCU-ACL]。';
    }
    return {
      id: 'desktop_backend',
      label,
      index: 1,
      status: 'error',
      healthy: false,
      code: layer1Acl.reparsePoint ? 'STORAGE_REPARSE_POINT_DENIED' : 'STORAGE_ACL_DENIED',
      summary: layer1Acl.reparsePoint
        ? (isEn
          ? (isUnresolvedRoot ? 'Unresolved data root is a Windows ReparsePoint (junction/symlink)' : 'Data directory contains a forbidden Windows ReparsePoint')
          : (isUnresolvedRoot ? '未解析的数据根目录本身是 Windows 重解析点（联接/符号链接）' : '数据目录包含禁止的 Windows 重解析点（联接/符号链接）'))
        : (isEn ? 'Data directory NTFS ACL check failed' : '数据目录 NTFS ACL 权限校验未通过'),
      detail: l1AclDetail,
      facts,
      fix: { action: 'restore_control_dir', labelKey: 'doctorRestoreControlDir' },
      askDshPromptKey: layer1Acl.reparsePoint ? 'doctorAskDshReparse' : 'doctorAskDshAcl',
    };
  }
  if (!controlDirWritable) {
    return {
      id: 'desktop_backend',
      label,
      index: 1,
      status: 'error',
      healthy: false,
      code: 'CONTROL_DIR_UNWRITABLE',
      summary: isEn ? 'Control directory is unwritable or was cleaned up' : '控制目录不可写或已被系统清理',
      detail: isEn
        ? 'The temporary control directory is missing or restricted; state sync and privacy curtain cannot persist.'
        : '临时控制文件目录异常或权限受限，无法同步状态与隐私幕布',
      facts,
      fix: { action: 'restore_control_dir', labelKey: 'doctorRestoreControlDir' },
      askDshPromptKey: 'doctorAskDshDesktopBackend',
    };
  }
  if (nativeManifest && nativeManifest.status === 'error') {
    const problemList = [
      ...(nativeManifest.missing?.length ? [`missing=${nativeManifest.missing.join(',')}`] : []),
      ...(nativeManifest.mismatched?.length ? [`mismatched=${nativeManifest.mismatched.join(',')}`] : []),
      ...(nativeManifest.reparsePoints?.length ? [`reparse=${nativeManifest.reparsePoints.join(',')}`] : []),
      ...(nativeManifest.unexpected?.length ? [`unexpected=${nativeManifest.unexpected.join(',')}`] : []),
      ...(nativeManifest.issues?.length && !nativeManifest.missing?.length && !nativeManifest.mismatched?.length && !nativeManifest.reparsePoints?.length
        ? [nativeManifest.issues.slice(0, 3).join(',')]
        : []),
    ].join(' · ');
    return {
      id: 'desktop_backend',
      label,
      index: 1,
      status: 'error',
      healthy: false,
      code: 'NATIVE_MANIFEST_INTEGRITY_ERROR',
      summary: isEn
        ? `Native 4-DLL manifest integrity check failed (${nativeManifest.verifiedCount}/${nativeManifest.expectedCount} verified)`
        : `原生 4-DLL 清单完整性校验失败（已核验 ${nativeManifest.verifiedCount}/${nativeManifest.expectedCount}）`,
      detail: isEn
        ? `scripts/native/manifest.json verification failed${problemList ? ` (${problemList})` : ''}. Reinstall or rebuild precompiled native helpers.`
        : `scripts/native/manifest.json 校验异常${problemList ? `（${problemList}）` : ''}；请重新安装或重建原生辅助 DLL`,
      facts,
      fix: { action: 'restart_bridge', labelKey: 'doctorRestartBridge' },
      askDshPromptKey: 'doctorAskDshDesktopRuntime',
    };
  }
  if (glyphFonts && glyphFonts.status === 'error') {
    return {
      id: 'desktop_backend',
      label,
      index: 1,
      status: 'error',
      healthy: false,
      code: glyphFonts.code === 'SEGOE_ICONS_CORRUPT' ? 'SEGOE_ICONS_CORRUPT' : 'SEGOE_ICONS_UNAVAILABLE',
      summary: isEn
        ? 'SegoeIcons.ttf glyph font failed integrity validation'
        : 'SegoeIcons.ttf 图标字体校验异常',
      detail: isEn
        ? 'Windows Fluent glyph font (SegoeIcons.ttf) is unreadable or corrupt with no segmdl2.ttf fallback.'
        : 'Windows 11 图标字体（SegoeIcons.ttf）损坏或不可读，且缺少 segmdl2.ttf 回退字体',
      facts,
      fix: null,
      askDshPromptKey: 'doctorAskDshDesktopRuntime',
    };
  }
  if (smartAppControlBlocked && (bridgeState === 'disconnected' || bridgeState === 'error' || !uiaOk || !screenshotOk || raw.smartAppControlBlocked === true || raw.nativeDllBlocked === true)) {
    return {
      id: 'desktop_backend',
      label,
      index: 1,
      status: 'error',
      code: bridgeState === 'disconnected' || bridgeState === 'error' ? 'BRIDGE_DISCONNECTED' : 'SMART_APP_CONTROL_BLOCKED',
      summary: isEn
        ? 'Windows 11 Smart App Control blocked native components'
        : 'Windows 11 智能应用控制（Smart App Control）拦截了原生组件',
      detail: isEn
        ? 'Windows security policy (error 4551 / Smart App Control) blocked a native DLL or helper binary. Check Windows Security -> App & browser control -> Smart App Control, or install a signed official release.'
        : '检测到系统安全策略（错误码 4551 / Smart App Control）阻止加载本地原生 DLL 或辅助程序；请在「Windows 安全中心 → 应用和浏览器控制 → 智能应用控制」检查拦截记录，或改用已签名的官方发行版',
      remediation: isEn
        ? 'Inspect Windows 11 Smart App Control block logs or use a signed release build, then restart the bridge.'
        : '检查 Windows 11 智能应用控制（Smart App Control）拦截记录，或使用已签名版本并在放行后重启桥接',
      facts,
      fix: { action: 'restart_bridge', labelKey: 'doctorRestartBridge' },
      askDshPromptKey: 'doctorAskDshDesktopRuntime',
    };
  }
  // A management entry can remain registered even when there are no control tools.
  if (bridgeState === 'idle' && !bridgeStartupErrorCode && uiaOk && screenshotOk) {
    return {
      id: 'desktop_backend', label, index: 1, status: 'ok', healthy: true, idle: true,
      code: raw.controlsDisabled ? 'CONTROLS_DISABLED' : 'NO_CONTROL_TOOLS',
      summary: raw.controlsDisabled
        ? (isEn ? 'Desktop and browser controls off' : '桌面和浏览器操控均已关闭')
        : (isEn ? 'No control tools selected' : '未选用操控工具'),
      detail: raw.controlsDisabled
        ? (isEn ? 'Turn on the control you need in Settings.' : '需要时，在总开关里打开对应的操控。')
        : (isEn ? 'Choose a tool preset or select the tools you need.' : '在工具预设中选择一个预设，或勾选需要的工具。'),
      facts: { ...facts, idle: true },
      fix: null,
    };
  }
  if (bridgeState === 'disconnected' || bridgeState === 'error') {
    const abiMismatchDetail = bridgeStartupErrorCode === 'BRIDGE_HOST_ABI_MISMATCH'
      ? (isEn
        ? 'The MCP bridge resolved by this profile does not match the running DSH Host ABI (BRIDGE_HOST_ABI_MISMATCH). Remove the stale profile copy of @deepseek-ai/dsh-mcp-client or reinstall the plugin so it uses the DSH Host bridge.'
        : '当前 profile 解析到的 MCP 桥接与正在运行的 DSH 宿主版本不兼容（BRIDGE_HOST_ABI_MISMATCH）。请清理 profile 内残留的旧版 @deepseek-ai/dsh-mcp-client 或重新安装插件以对齐 DSH 宿主桥接。')
      : '';
    return {
      id: 'desktop_backend',
      label,
      index: 1,
      status: 'error',
      code: 'BRIDGE_DISCONNECTED',
      summary: raw.browserOnly
        ? (isEn ? 'Browser tools not connected' : '浏览器工具未连接')
        : (isEn ? 'Desktop control service not connected' : '桌面操控服务未连接'),
      detail: abiMismatchDetail
        || (raw.error
          ? redactOneLine(raw.error, redact, 200)
          : (isEn ? 'The control service is not ready.' : '操控服务未就绪')),
      facts,
      fix: { action: 'restart_bridge', labelKey: 'doctorRestartBridge' },
      askDshPromptKey: 'doctorAskDshDesktopBackend',
    };
  }
  if (bridgeState !== 'idle' && registeredTools === 0 && (configuredTools === null || configuredTools > 0)) {
    return {
      id: 'desktop_backend',
      label,
      index: 1,
      status: 'error',
      code: 'NO_REGISTERED_TOOLS',
      summary: isEn ? 'No computer-use tools registered' : '未注册任何电脑操控工具',
      detail: isEn
        ? 'The bridge started with 0 registered tools. Reconnect the MCP bridge.'
        : '桥接已启动但工具注册数为 0，建议重连 MCP 桥接',
      facts,
      fix: { action: 'restart_bridge', labelKey: 'doctorRestartBridge' },
      askDshPromptKey: 'doctorAskDshDesktopBackend',
    };
  }
  if (vmMode && guestLocked) {
    return {
      id: 'desktop_backend',
      label,
      index: 1,
      status: 'error',
      code: 'WCU_HYPERV_DESKTOP_LOCKED',
      summary: isEn
        ? 'VM guest desktop is locked; cannot capture or send input'
        : '虚拟机客机桌面已锁屏，无法截屏或发送输入',
      detail: isEn
        ? `Backend ${vmBackend}${vmTarget ? ` (${vmTarget})` : ''} detected a locked/secure guest desktop (WCU_HYPERV_DESKTOP_LOCKED). Unlock and sign into the VM desktop, then recheck.`
        : `后端 ${vmBackend}${vmTarget ? `（${vmTarget}）` : ''} 检测到客机处于锁屏/安全桌面（WCU_HYPERV_DESKTOP_LOCKED）；请先在虚拟机窗口中解锁并登录桌面后重新检查`,
      remediation: isEn
        ? 'Unlock and sign into the guest VM window, then click "Recheck" (consider disabling idle screen lock inside the guest).'
        : '在虚拟机窗口中解锁登录桌面后重新检查，建议同时关闭客机空闲自动锁屏',
      facts,
      fix: null,
    };
  }
  if (vmMode && !vmConfigured) {
    let vmReasonDetail;
    if (vmMissingTarget) {
      vmReasonDetail = isEn
        ? `VM backend ${vmBackend} is selected without a target VM name or remote host address. Fill in the target and configure credentials under Desktop mode settings, or switch back to low-disruption mode.`
        : `已选择 ${vmBackend} 虚拟机后端，但缺少目标虚拟机名称或远程主机地址；请在设置「桌面模式」中填写目标并完成配置连接，或切回少打扰模式`;
    } else if (vmBackend === 'wsb') {
      vmReasonDetail = isEn
        ? 'Windows Sandbox availability has not been verified yet. Check Sandbox status in settings and ensure Windows Sandbox is enabled, or switch back to low-disruption mode.'
        : 'Windows Sandbox 隔离环境尚未完成可用性验证；请在设置中检查环境并确认系统已启用 Windows 沙盒功能，或切回少打扰模式';
    } else {
      vmReasonDetail = isEn
        ? `VM backend ${vmBackend}${vmTarget ? ` (${vmTarget})` : ''} has not completed credential and connection setup. Click "Configure connection" in settings, or switch back to low-disruption mode.`
        : `虚拟机后端 ${vmBackend}${vmTarget ? `（${vmTarget}）` : ''} 尚未完成凭据与连接配置；请在设置中点击「配置连接」写入凭据，或切回少打扰模式`;
    }
    return {
      id: 'desktop_backend',
      label,
      index: 1,
      status: 'warn',
      code: 'VM_NOT_CONFIGURED',
      summary: vmMissingTarget
        ? (isEn ? `VM mode is missing target configuration (${vmBackend})` : `虚拟机模式缺少目标配置（${vmBackend}）`)
        : (isEn ? `VM mode is not configured yet (${vmBackend})` : `虚拟机模式尚未完成配置（${vmBackend}）`),
      detail: vmReasonDetail,
      remediation: isEn
        ? 'Complete the VM target and click "Configure connection" in settings, or switch back to low-disruption mode.'
        : '在设置「桌面模式」中补全虚拟机目标并点击「配置连接」，或切换回少打扰模式',
      facts,
      fix: null,
      askDshPromptKey: 'doctorAskDshVmSetup',
    };
  }
  if (!uiaOk || !screenshotOk) {
    return {
      id: 'desktop_backend',
      label,
      index: 1,
      status: 'error',
      code: 'BACKEND_UNHEALTHY',
      summary: isEn ? 'Desktop reading or screenshot check failed' : '桌面界面读取或截图异常',
      detail: `uiaOk=${uiaOk} · screenshotOk=${screenshotOk}`,
      facts,
      fix: { action: 'restart_bridge', labelKey: 'doctorRestartBridge' },
      askDshPromptKey: 'doctorAskDshDesktopBackend',
    };
  }
  if (!elevated && hasElevatedWindows) {
    return {
      id: 'desktop_backend',
      label,
      index: 1,
      status: 'warn',
      code: 'UIPI_ELEVATED_WINDOWS',
      summary: isEn ? 'Administrator windows detected' : '检测到管理员权限窗口',
      detail: isEn
        ? `Running with ${privilegeLabel} privileges; Windows blocks input to administrator windows. Reopen the app as a standard user or handle it manually.`
        : `当前以${privilegeLabel}权限运行，Windows 不允许向管理员窗口发送输入。如需操作该窗口，请改用普通权限打开或手动处理。`,
      facts,
      fix: null,
      askDshPromptKey: 'doctorAskDshUipi',
    };
  }
  if (bridgeState === 'reconnecting') {
    return {
      id: 'desktop_backend',
      label,
      index: 1,
      status: 'warn',
      code: 'BRIDGE_RECONNECTING',
      summary: isEn ? 'Desktop control service reconnecting' : '桌面操控服务正在重连',
      detail: isEn ? 'Wait a moment and click "Recheck".' : '稍等片刻后重新检查即可',
      facts,
      fix: null,
    };
  }

  const interceptNote = lastInterception
    ? (isEn
      ? ` · recent intercept ${lastInterception.code || lastInterception.reason}${lastInterception.channel ? `(${lastInterception.channel})` : ''}`
      : ` · 最近拦截 ${lastInterception.code || lastInterception.reason}${lastInterception.channel ? `(${lastInterception.channel})` : ''}`)
    : '';
  const vmNote = vmMode ? ` · VM ${vmBackend}${vmTarget ? `(${vmTarget})` : ''}` : '';
  const winrmLocalNote = vmMode && vmBackend === 'winrm'
    ? (isEn ? ' · local check only; remote target not probed' : ' · 仅完成本机检查，未探测远端目标')
      + (raw.winrmServiceRunning === false
        ? (isEn ? ' · local WinRM service stopped' : ' · 本机 WinRM 服务未运行')
        : '')
    : '';
  const registration = registeredTools === null ? '' : raw.lazyTools && registeredTools === 1
    ? (isEn ? 'One global entry, tools loaded on demand' : '全局已注册 1 个入口，工具按需加载')
    : (isEn ? `Globally registered tools: ${registeredTools}` : `全局已注册 ${registeredTools} 项工具`);

  return {
    id: 'desktop_backend',
    label,
    index: 1,
    status: 'ok',
    code: 'OK',
    summary: raw.browserOnly
      ? (isEn ? 'Browser tools registered' : '浏览器工具已注册')
      : vmMode && vmBackend === 'winrm'
        ? (isEn ? 'Remote Windows local setup ready (winrm)' : '远程 Windows 本机配置已就绪（winrm）')
        : vmMode
          ? (isEn ? `VM desktop service ready (${vmBackend})` : `虚拟机桌面服务已就绪（${vmBackend}）`)
          : (isEn ? 'Desktop service ready' : '桌面服务已就绪'),
    detail: [registration, isEn ? `${privilegeLabel} privileges` : `${privilegeLabel}权限`].filter(Boolean).join(' · ') + vmNote + winrmLocalNote + interceptNote,
    facts,
    fix: null,
  };
}

function evaluateLayer2ExtensionPipe(raw, redact, context = {}) {
  const isEn = normalizeDoctorLocale(context.locale) === 'en';
  const label = layerLabelFor('extension_pipe', isEn);
  const desktopTarget = typeof raw.desktopTarget === 'string' && raw.desktopTarget.trim()
    ? raw.desktopTarget.trim()
    : (context.desktopTarget ?? 'quiet');
  const vmMode = raw.vmMode === true || desktopTarget === 'hyperv' || context.vmMode === true;
  const inWsl = raw.inWsl === true || context.inWsl === true;
  const enabled = raw.enabled !== false;
  const listener = raw.listener && typeof raw.listener === 'object' ? raw.listener : {};
  const hostStatus = raw.hostStatus && typeof raw.hostStatus === 'object' ? raw.hostStatus : {};
  const extHost = (raw.extensionHost && typeof raw.extensionHost === 'object'
    ? raw.extensionHost
    : (context.extensionHost && typeof context.extensionHost === 'object' ? context.extensionHost : {}));
  const hostStateObj = raw.hostState && typeof raw.hostState === 'object' ? raw.hostState : {};
  const lastHandshake = raw.lastHandshakeError && typeof raw.lastHandshakeError === 'object' ? raw.lastHandshakeError : {};
  const listenerState = typeof listener.state === 'string' ? listener.state : 'listening';
  const listenerRole = listener.role === 'primary' || listener.role === 'secondary' ? listener.role : null;
  const listenerErrorCode = typeof listener.errorCode === 'string' ? listener.errorCode : null;
  const win32Error = Number.isSafeInteger(hostStatus.win32Error) ? hostStatus.win32Error : null;
  const hostReason = typeof hostStatus.reason === 'string' ? hostStatus.reason : null;
  const hostErrorCode = typeof hostStatus.errorCode === 'string' ? hostStatus.errorCode : null;
  const hostElevated = typeof hostStatus.elevated === 'boolean' ? hostStatus.elevated : null;
  const serverElevated = typeof raw.serverElevated === 'boolean'
    ? raw.serverElevated
    : (typeof listener.serverElevated === 'boolean' ? listener.serverElevated : null);
  const pipeAclStatus = typeof listener.pipeAclStatus === 'string' && listener.pipeAclStatus ? listener.pipeAclStatus : null;
  const pipeAclCode = typeof listener.pipeAclCode === 'string' && listener.pipeAclCode ? listener.pipeAclCode : null;
  const nativeHostIssue = typeof raw.nativeHostIssue === 'string'
    ? raw.nativeHostIssue
    : (typeof extHost.nativeHostIssue === 'string' ? extHost.nativeHostIssue : null);
  const fallbackModeRaw = String(
    raw.fallbackMode ?? extHost.fallbackMode ?? hostStatus.fallbackMode ?? hostStateObj.fallbackMode ?? '',
  ).trim().toLowerCase();
  const fallbackToNodeHost = Boolean(
    raw.fallbackToNodeHost === true ||
    extHost.fallbackToNodeHost === true ||
    hostStatus.fallbackToNodeHost === true ||
    hostStateObj.fallbackToNodeHost === true ||
    fallbackModeRaw === 'node-policy-blocked',
  );
  const secretReadable = raw.secretReadable !== false;
  const configReadable = raw.configReadable !== false;
  const aclErrorText = typeof raw.aclError === 'string'
    ? raw.aclError
    : (typeof raw.error === 'string'
      ? raw.error
      : (typeof hostStatus.message === 'string'
        ? hostStatus.message
        : (typeof listener.message === 'string' ? listener.message : '')));
  const textClassified = aclErrorText ? classifyStorageSecurityError(aclErrorText, { includeRawSid: true }) : null;
  const structuredRuleHint = sanitizeAclRuleHint(raw.aclRuleHint ?? extHost.aclRuleHint ?? listener.aclRuleHint, { includeRawSid: true });
  const parsedAclRuleHint = parseSanitizedAclRuleHint(aclErrorText, { includeRawSid: true }) ?? structuredRuleHint;
  const reparseHintFromRule = parsedAclRuleHint?.kind === 'reparse_point';
  const explicitStorageAcl = raw.storageAcl ?? raw.aclCheck ?? context.storageAcl ?? null;
  const explicitStorageAclNorm = explicitStorageAcl ? normalizeStorageAclDiag(explicitStorageAcl, redact) : null;
  const explicitStorageAclHasFault = Boolean(explicitStorageAclNorm && explicitStorageAclNorm.status === 'error');
  const explicitStorageAclIsReparse = Boolean(
    explicitStorageAclNorm?.reparsePoint === true ||
    explicitStorageAclNorm?.code === 'STORAGE_REPARSE_POINT_DENIED',
  );
  const explicitStorageAclIsConfirmedAcl = Boolean(
    explicitStorageAclHasFault &&
    !explicitStorageAclIsReparse &&
    explicitStorageAclNorm.code === 'STORAGE_ACL_DENIED',
  );
  const explicitStorageAclIsCheckFailed = Boolean(
    explicitStorageAclHasFault &&
    !explicitStorageAclIsReparse &&
    !explicitStorageAclIsConfirmedAcl,
  );
  const hasConfirmedReparseSignal = Boolean(
    raw.reparsePoint === true ||
    raw.unresolvedRootReparsePoint === true ||
    explicitStorageAclIsReparse ||
    hostReason === 'reparse_point' ||
    nativeHostIssue === 'reparse-point' ||
    listener.reason === 'storage_reparse_point' ||
    listenerErrorCode === 'WCU_STORAGE_REPARSE_POINT' ||
    reparseHintFromRule ||
    textClassified?.kind === 'reparse_point',
  );
  const hasConfirmedAclViolationSignal = Boolean(
    !hasConfirmedReparseSignal && (
      explicitStorageAclIsConfirmedAcl ||
      nativeHostIssue === 'acl-failed' ||
      (parsedAclRuleHint && (parsedAclRuleHint.kind === 'allow_rule' || parsedAclRuleHint.kind === 'owner')) ||
      textClassified?.kind === 'acl_violation' ||
      (listener.reason === 'storage_untrusted' && listenerErrorCode === 'WCU_STORAGE_ACL_DENIED')
    ),
  );
  const hasExplicitAclFaultSignal = hasConfirmedReparseSignal || hasConfirmedAclViolationSignal;
  const hasStorageCheckFailedSignal = Boolean(
    !hasExplicitAclFaultSignal && (
      explicitStorageAclIsCheckFailed ||
      nativeHostIssue === 'acl-check-failed' ||
      listener.reason === 'storage_check_failed' ||
      listener.reason === 'storage_untrusted' ||
      (aclErrorText && /\[WCU-STORAGE-CHECK:/i.test(aclErrorText) && textClassified?.kind === 'check_failed') ||
      (listenerState === 'error' && textClassified?.kind === 'check_failed' && textClassified.category !== 'unknown')
    ),
  );
  const explicitCheckSubcode = explicitStorageAclIsCheckFailed
    ? (explicitStorageAclNorm.issues?.some((i) => i.reason === 'not_a_directory')
      ? 'WCU_STORAGE_PATH_NOT_DIRECTORY'
      : (explicitStorageAclNorm.issues?.some((i) => i.reason === 'acl_unreadable')
        ? 'WCU_STORAGE_CHECK_ACCESS_DENIED'
        : null))
    : null;
  const storageCheckErrorCode = hasStorageCheckFailedSignal
    ? (STORAGE_CHECK_ERROR_CODES.includes(listenerErrorCode)
      ? listenerErrorCode
      : (typeof raw.storageCheckErrorCode === 'string' && STORAGE_CHECK_ERROR_CODES.includes(raw.storageCheckErrorCode)
        ? raw.storageCheckErrorCode
        : (explicitCheckSubcode
          || (textClassified?.kind === 'check_failed' && STORAGE_CHECK_ERROR_CODES.includes(textClassified.errorCode)
            ? textClassified.errorCode
            : 'WCU_STORAGE_CHECK_ERROR'))))
    : null;
  const synthesizedReparseTarget = reparseHintFromRule && parsedAclRuleHint?.target
    ? parsedAclRuleHint.target
    : ((explicitStorageAclNorm?.reparseTargets?.length ? explicitStorageAclNorm.reparseTargets[0] : null)
      ?? ((raw.unresolvedRootReparsePoint === true || explicitStorageAclNorm?.unresolvedRootReparsePoint === true || (hasConfirmedReparseSignal && /\bon\s+root\b/i.test(aclErrorText))) ? 'root' : null));
  const synthesizedStorageAcl = hasExplicitAclFaultSignal
    ? {
        ok: false,
        status: 'error',
        reparsePoint: hasConfirmedReparseSignal,
        unresolvedRootReparsePoint: Boolean(
          raw.unresolvedRootReparsePoint === true ||
          explicitStorageAclNorm?.unresolvedRootReparsePoint === true ||
          (hasConfirmedReparseSignal && /\bon\s+root\b/i.test(aclErrorText)) ||
          (reparseHintFromRule && parsedAclRuleHint?.target === 'root'),
        ),
        reparseTargets: Array.isArray(raw.reparseTargets) && raw.reparseTargets.length > 0
          ? raw.reparseTargets
          : (explicitStorageAclNorm?.reparseTargets?.length
            ? explicitStorageAclNorm.reparseTargets
            : (synthesizedReparseTarget ? [synthesizedReparseTarget] : [])),
        issues: [{ target: parsedAclRuleHint?.target || synthesizedReparseTarget || 'root', reason: hasConfirmedReparseSignal ? 'reparse_point' : 'acl_error' }],
        ...(!hasConfirmedReparseSignal && parsedAclRuleHint && parsedAclRuleHint.kind !== 'reparse_point' ? { ruleHint: parsedAclRuleHint } : {}),
      }
    : null;
  // Strict priority: confirmed reparse point > confirmed ACL owner/Allow violation > lstat/check failure.
  // Never let a non-reparse explicit storageAcl mask a listener/setup reparse-point rejection,
  // and never let an lstat-only `status: 'ok'` mask a real rejection (#219).
  const storageAclInput = hasConfirmedReparseSignal
    ? (explicitStorageAclIsReparse ? explicitStorageAcl : synthesizedStorageAcl)
    : (explicitStorageAclIsConfirmedAcl
      ? (parsedAclRuleHint && !explicitStorageAcl.ruleHint && parsedAclRuleHint.kind !== 'reparse_point'
        ? { ...explicitStorageAcl, ruleHint: parsedAclRuleHint }
        : explicitStorageAcl)
      : (synthesizedStorageAcl ?? (explicitStorageAclIsCheckFailed ? null : explicitStorageAcl)));
  const storageAcl = normalizeStorageAclDiag(storageAclInput, redact);
  const rawConnectedList = Array.isArray(raw.connectedBrowsers) && raw.connectedBrowsers.length > 0
    ? raw.connectedBrowsers
    : (Array.isArray(raw.connected) ? raw.connected : (Array.isArray(raw.connectedBrowsers) ? raw.connectedBrowsers : []));
  const connectedBrowsers = sanitizeConnectedBrowsersList(rawConnectedList);
  const connected = raw.connected === true || connectedBrowsers.length > 0;
  const registrationsObj = (
    (raw.registrations && typeof raw.registrations === 'object' && !Array.isArray(raw.registrations) ? raw.registrations : null) ??
    (extHost.registrations && typeof extHost.registrations === 'object' && !Array.isArray(extHost.registrations) ? extHost.registrations : null) ??
    (hostStateObj.registrations && typeof hostStateObj.registrations === 'object' && !Array.isArray(hostStateObj.registrations) ? hostStateObj.registrations : null)
  );
  const hasExplicitEmptyRegistrations = Boolean(registrationsObj && Object.keys(registrationsObj).length === 0);
  const hasActiveRegistration = Boolean(
    registrationsObj &&
    Object.values(registrationsObj).some((st) => st === true || st === 'added' || st === 'kept' || st === 'registered' || st === 'ok'),
  );
  const hostKindIsNode = Boolean(
    hostStatus.host === 'node' ||
    raw.hostKind === 'node' ||
    extHost.host === 'node' ||
    hostStateObj.host === 'node' ||
    (typeof extHost.program === 'string' && /(?:node|host\.cmd|host\.mjs)/i.test(extHost.program)),
  );
  const hasRegisteredNodeHost = Boolean(
    raw.nodeHostRegistered === true ||
    extHost.nodeHostRegistered === true ||
    extHost.registered === true ||
    hostStateObj.registered === true ||
    hasActiveRegistration ||
    connected ||
    (hostKindIsNode && !hasExplicitEmptyRegistrations),
  );
  const hasNodeHostHardFailure = Boolean(
    !secretReadable ||
    !configReadable ||
    listenerState === 'error' ||
    listenerState === 'closed' ||
    listenerState === 'stopped' ||
    listenerState === 'failed' ||
    hostReason === 'secret_unreadable' ||
    hostReason === 'config_unreadable' ||
    hostReason === 'access_denied' ||
    hostReason === 'launch_failed' ||
    lastHandshake.reason === 'secret_unreadable' ||
    nativeHostIssue === 'launch-failed',
  );
  const isNodeHostFallbackReady = Boolean(
    fallbackToNodeHost &&
    !hasNodeHostHardFailure &&
    extHost.ok !== false &&
    raw.nodeHostWorking !== false &&
    extHost.working !== false &&
    raw.nodeHostRegistered !== false &&
    extHost.nodeHostRegistered !== false &&
    extHost.registered !== false &&
    hasRegisteredNodeHost,
  );

  const facts = {
    enabled,
    vmMode,
    ...(inWsl ? { inWsl: true } : {}),
    connected,
    ...(connectedBrowsers.length > 0 ? { connectedBrowsers } : {}),
    listenerState,
    ...(listenerRole ? { listenerRole } : {}),
    ...(listenerErrorCode ? { listenerErrorCode } : {}),
    ...(typeof hostStatus.host === 'string' ? { hostKind: hostStatus.host } : (hostKindIsNode ? { hostKind: 'node' } : {})),
    ...(typeof hostStatus.stage === 'string' ? { hostStage: hostStatus.stage } : {}),
    ...(hostReason ? { hostReason } : {}),
    ...(hostErrorCode ? { hostErrorCode } : {}),
    ...(win32Error !== null ? { win32Error } : {}),
    ...(hostElevated !== null ? { hostElevated } : {}),
    ...(serverElevated !== null ? { serverElevated } : {}),
    ...(pipeAclStatus ? { pipeAclStatus } : {}),
    ...(pipeAclCode ? { pipeAclCode } : {}),
    ...(nativeHostIssue ? { nativeHostIssue } : {}),
    ...(fallbackToNodeHost ? { fallbackToNodeHost: true } : {}),
    ...(fallbackModeRaw ? { fallbackMode: fallbackModeRaw } : {}),
    ...(storageAcl ? { storageAcl } : {}),
    ...(storageCheckErrorCode ? { storageCheckErrorCode } : {}),
    secretReadable,
    configReadable,
  };

  if (storageAcl && storageAcl.status === 'error') {
    const targetsLabel = storageAcl.reparseTargets?.length ? storageAcl.reparseTargets.join(', ') : 'root';
    if (storageAcl.reparsePoint) {
      return {
        id: 'extension_pipe',
        label,
        index: 2,
        status: 'error',
        healthy: false,
        code: 'STORAGE_REPARSE_POINT_DENIED',
        summary: storageAcl.unresolvedRootReparsePoint
          ? (isEn
            ? 'Browser bridge registration blocked: unresolved data root is a Windows ReparsePoint (junction/symlink)'
            : '浏览器桥接注册被拒：未解析的数据根目录是 Windows 重解析点（联接/符号链接）')
          : (isEn
            ? `Browser bridge registration blocked: extension storage contains a Windows ReparsePoint (${targetsLabel})`
            : `浏览器桥接注册被拒：扩展存储目录包含 Windows 重解析点（${targetsLabel}）`),
        detail: isEn
          ? `Blocked registering com.dsh.computer_use. Use a private NTFS folder for DSH data; reparse point / junction is not allowed on ${targetsLabel} (R1 P2-4 / [WCU-ACL]).`
          : `已拒绝注册 com.dsh.computer_use。请将 DSH 数据目录置于私有 NTFS 目录中，禁止在 ${targetsLabel} 上使用目录联接或符号链接（R1 P2-4 / [WCU-ACL]）`,
        facts,
        fix: { action: 'repair_native_host', labelKey: 'doctorFixNativeHost' },
        askDshPromptKey: 'doctorAskDshReparse',
      };
    }
    const ruleHint = storageAcl.ruleHint ?? (parsedAclRuleHint?.kind !== 'reparse_point' ? parsedAclRuleHint : null);
    const isOwnerMismatch = ruleHint?.kind === 'owner' || textClassified?.category === 'acl_owner';
    const aclDetail = formatAclRuleHintText(ruleHint, { isEn }) || (isOwnerMismatch
      ? (isEn
        ? 'The CUWin data folder is not owned by your account or local Administrators. Change folder ownership manually or move DSH data to a private NTFS folder per README [WCU-ACL].'
        : 'CUWin 数据目录的所有者不是当前账户或本机管理员。出于安全限制无法一键重设，请手动核对目录归属或迁至私有 NTFS 目录，详见 README [WCU-ACL]。')
      : (isEn
        ? 'The CUWin data folder grants access to an untrusted Windows account/group or is not owned by your account/Administrators. Click "Reset folder permissions" to tighten it, or see README [WCU-ACL] (existing ACLs are never auto-modified without confirmation).'
        : 'CUWin 数据目录对非受信任账户或用户组开放了访问权限，或所有者不是当前用户/管理员。可点击「重设数据目录权限」确认收紧，或详见 README [WCU-ACL]（未经确认不会自动修改已有目录权限）。'));
    return {
      id: 'extension_pipe',
      label,
      index: 2,
      status: 'error',
      healthy: false,
      code: 'STORAGE_ACL_DENIED',
      summary: isEn
        ? 'Browser bridge registration (com.dsh.computer_use) blocked: extension storage NTFS ACL check failed'
        : '浏览器桥接注册（com.dsh.computer_use）被拒：扩展存储目录 NTFS ACL 权限校验未通过',
      detail: aclDetail,
      facts,
      fix: { action: 'repair_native_host', labelKey: 'doctorFixNativeHost' },
      ...(isOwnerMismatch ? {} : {
        secondaryFix: {
          action: 'reset_storage_acl',
          labelKey: 'doctorResetStorageAcl',
          requiresConfirm: true,
          confirmKey: ruleHint?.unresolvedSid ? 'doctorResetStorageAclConfirmUnresolved' : 'doctorResetStorageAclConfirm',
          confirmBtnKey: 'doctorResetStorageAclConfirmBtn',
        },
      }),
      askDshPromptKey: 'doctorAskDshAcl',
    };
  }

  if (vmMode) {
    return {
      id: 'extension_pipe',
      label,
      index: 2,
      status: 'ok',
      code: 'ISOLATED_IN_VM',
      summary: isEn
        ? 'VM isolated desktop active; browser runs inside the VM'
        : '当前使用 VM 隔离桌面，浏览器运行在虚拟机内',
      detail: isEn
        ? 'Local browser extension connection is not used in virtual machine mode.'
        : '虚拟机模式下不使用本机浏览器扩展连接',
      facts: { ...facts, desktopTarget: 'hyperv' },
      fix: null,
    };
  }
  if (inWsl && !enabled) {
    return {
      id: 'extension_pipe',
      label,
      index: 2,
      status: 'ok',
      code: 'ISOLATED_IN_WSL2',
      summary: isEn
        ? 'Windows extension connection is not used in WSL2'
        : 'WSL2 下不使用 Windows 扩展连接',
      detail: isEn
        ? 'Windows browser extensions cannot connect across the WSL2 boundary. See WSL2 diagnostics below for a Linux browser or mirrored-mode remote debugging.'
        : 'Windows 浏览器扩展无法跨 WSL2 边界连接。请参考下方 WSL2 诊断配置 Linux 浏览器或镜像网络远程调试。',
      facts,
      fix: null,
    };
  }
  if (!enabled) {
    return {
      id: 'extension_pipe',
      label,
      index: 2,
      status: 'ok',
      healthy: true,
      idle: true,
      code: 'EXTENSION_DISABLED',
      summary: isEn ? 'Browser extension disabled by settings' : '浏览器扩展已按配置关闭',
      detail: isEn
        ? 'Local browser extension connection is disabled in current settings; web pages will use the dedicated DSH browser.'
        : '当前配置已关闭浏览器扩展连接，网页将使用 DSH 专用浏览器',
      facts: { ...facts, idle: true },
      fix: null,
    };
  }
  if (hasStorageCheckFailedSignal) {
    let checkFailedDetail;
    if (storageCheckErrorCode === 'WCU_STORAGE_CHECK_CONCURRENT') {
      checkFailedDetail = isEn
        ? 'The extension storage folder was being updated concurrently while security verification ran, so the local connection service did not start. Folder permissions were not confirmed invalid—do not reset permissions; click "Repair local connection config" or reopen the client, then refresh.'
        : '安全校验期间扩展存储目录正在并发更新，导致本地连接服务未启动。尚未确认目录权限异常，请勿急于重设目录权限；可点击「修复本地连接配置」或重新打开客户端后再刷新。';
    } else if (storageCheckErrorCode === 'WCU_STORAGE_CHECK_TIMEOUT') {
      checkFailedDetail = isEn
        ? 'Extension storage security verification timed out, so the local connection service did not start. Folder permissions were not confirmed invalid; click "Repair local connection config" or reopen the client, then refresh.'
        : '扩展存储目录安全校验超时，导致本地连接服务未启动。尚未确认目录权限异常；可点击「修复本地连接配置」或重新打开客户端后再刷新。';
    } else if (storageCheckErrorCode === 'WCU_STORAGE_PATH_NOT_DIRECTORY') {
      checkFailedDetail = isEn
        ? 'Expected a directory along the extension storage path, but found a non-directory entry. Inspect the data folder layout before retrying "Repair local connection config".'
        : '扩展存储路径中存在应为目录但实际为文件的条目，已停止启动本地连接服务。请先检查数据目录结构后再重试「修复本地连接配置」。';
    } else if (storageCheckErrorCode === 'WCU_STORAGE_ROOT_VANISHED') {
      checkFailedDetail = isEn
        ? 'The extension storage root disappeared during security verification, so the local connection service did not start. Click "Repair local connection config" or reopen the client, then refresh.'
        : '安全校验期间扩展存储根目录突然消失，本地连接服务未启动。请点击「修复本地连接配置」或重新打开客户端后再刷新。';
    } else if (storageCheckErrorCode === 'WCU_STORAGE_CHECK_ACCESS_DENIED') {
      checkFailedDetail = isEn
        ? 'Could not read folder metadata or permissions during security verification, so the local connection service did not start. Verify account access to the data folder, then click "Repair local connection config" or reopen the client.'
        : '安全校验无法读取数据目录的元数据或权限信息，本地连接服务未启动。请确认当前账户可访问数据目录后，再点击「修复本地连接配置」或重新打开客户端。';
    } else {
      checkFailedDetail = isEn
        ? 'Extension storage security verification did not complete, so the local connection service did not start. Folder permissions were not confirmed invalid; click "Repair local connection config" or reopen the client, then refresh.'
        : '扩展存储目录安全校验未完成，本地连接服务未启动。尚未确认目录权限异常，请勿急于重设目录权限；可点击「修复本地连接配置」或重新打开客户端后再刷新。';
    }
    return {
      id: 'extension_pipe',
      label,
      index: 2,
      status: 'error',
      healthy: false,
      code: 'STORAGE_ACL_CHECK_FAILED',
      summary: isEn
        ? 'Local extension connection paused: storage security verification did not complete'
        : '扩展本地连接未启动：数据目录安全校验未完成',
      detail: checkFailedDetail,
      facts,
      fix: { action: 'repair_native_host', labelKey: 'doctorFixNativeHost' },
      askDshPromptKey: 'doctorAskDshPipe',
    };
  }
  // Configuration errors have their own repair actions and privacy guidance.
  const keyUnreadable = !secretReadable || hostReason === 'secret_unreadable' || lastHandshake.reason === 'secret_unreadable';
  const configUnreadable = !configReadable || hostReason === 'config_unreadable';
  if (!keyUnreadable && !configUnreadable &&
      (win32Error === 5 || hostReason === 'access_denied' || hostErrorCode === 'EACCES' || listenerErrorCode === 'EACCES')) {
    const HOST_DIAG_FRESH_MS = 5 * 60 * 1000;
    const nowMs = Number.isFinite(context.now) ? context.now : Date.now();
    const hostAtMs = typeof hostStatus.at === 'string' ? Date.parse(hostStatus.at) : NaN;
    const hostStatusFresh = Number.isFinite(hostAtMs)
      && (nowMs - hostAtMs) >= -60000
      && (nowMs - hostAtMs) <= HOST_DIAG_FRESH_MS;
    const hostBrowser = typeof hostStatus.browser === 'string' && hostStatus.browser ? hostStatus.browser : null;
    const hostBrowserConnected = Boolean(hostBrowser && connectedBrowsers.some(item => item.app === hostBrowser));
    const privilegeMismatchSuspected = Boolean(
      listenerRole !== 'secondary' &&
      hostStatus.stage === 'connect' &&
      hostStatus.state !== 'connected' &&
      hostStatusFresh &&
      !hostBrowserConnected &&
      serverElevated !== null &&
      hostElevated !== null &&
      serverElevated !== hostElevated,
    );
    return {
      id: 'extension_pipe',
      label,
      index: 2,
      status: 'error',
      code: 'PIPE_ACCESS_DENIED',
      summary: isEn ? 'Local connection access denied' : '本地连接权限被拒绝',
      detail: privilegeMismatchSuspected
        ? (isEn
          ? 'The client and browser appear to be running at different privilege levels. Quit any administrator client processes, then restart both the browser and client under the same standard user account.'
          : '客户端与浏览器可能使用了不同的权限级别运行。请完全退出以管理员身份运行的客户端，再以同一普通用户账号重开浏览器和客户端。')
        : (isEn
          ? 'Check that the browser and client run under the same standard Windows account. If so, check application access policies.'
          : '请确认浏览器和客户端都以同一个普通 Windows 用户运行。如果已一致，请检查应用访问策略。'),
      facts: privilegeMismatchSuspected ? { ...facts, privilegeMismatchSuspected: true } : facts,
      fix: null,
      askDshPromptKey: 'doctorAskDshPipe',
    };
  }
  if (!isNodeHostFallbackReady && !(fallbackToNodeHost && hasNodeHostHardFailure) && (nativeHostIssue === 'policy-blocked' || (win32Error !== null && POLICY_BLOCKED_WIN32.has(win32Error)))) {
    const isSmartAppControl = win32Error === 4551 || nativeHostIssue === 'policy-blocked';
    return {
      id: 'extension_pipe',
      label,
      index: 2,
      status: 'error',
      code: 'NATIVE_HOST_POLICY_BLOCKED',
      summary: isSmartAppControl
        ? (isEn
          ? 'Windows security policy or Win11 Smart App Control blocked the extension host'
          : 'Windows 安全策略或 Win11 智能应用控制（Smart App Control）拦截了扩展宿主')
        : (isEn
          ? 'OS security policy blocked the extension host process'
          : '系统安全策略拦截了扩展宿主进程'),
      detail: isEn
        ? `OS security policy blocked the unsigned native extension host (${win32Error ?? nativeHostIssue}; commonly Windows 11 Smart App Control). Run repair to fall back to the Node host, or allow it in Windows Security -> App & browser control.`
        : `系统安全策略拦截了未签名本地扩展宿主程序（${win32Error ?? nativeHostIssue}，Win11 常见于 Smart App Control / 应用控制策略）；点击一键修复可尝试切换 Node 备用宿主，或在「Windows 安全中心 → 应用和浏览器控制」放行`,
      remediation: isEn
        ? 'Run repair to fall back to the Node host, or inspect Windows 11 Smart App Control block logs.'
        : '点击修复切换 Node 备用宿主，或检查 Windows 11 智能应用控制（Smart App Control）拦截记录',
      facts: { ...facts, smartAppControlSuspected: isSmartAppControl },
      fix: { action: 'repair_native_host', labelKey: 'doctorFixNativeHost' },
      askDshPromptKey: 'doctorAskDshPipe',
    };
  }
  if (keyUnreadable) {
    return {
      id: 'extension_pipe',
      label,
      index: 2,
      status: 'error',
      code: 'PIPE_SECRET_UNREADABLE',
      summary: isEn ? 'Local connection key unreadable' : '本地连接密钥不可读',
      detail: isEn
        ? 'The local connection key file is missing or unreadable; click repair to rebuild the config.'
        : '本地连接密钥文件缺失或无权读取，请点击修复重新生成配置。',
      facts,
      fix: { action: 'repair_native_host', labelKey: 'doctorFixNativeHost' },
      askDshPromptKey: 'doctorAskDshPipeSecret',
    };
  }
  if (configUnreadable || nativeHostIssue === 'launch-failed') {
    return {
      id: 'extension_pipe',
      label,
      index: 2,
      status: 'error',
      code: 'NATIVE_HOST_CONFIG_ERROR',
      summary: isEn ? 'Local connection config invalid or failed to start' : '本地连接配置损坏或无法启动',
      detail: isEn
        ? 'Local connection config could not be read or started; click repair to re-register.'
        : '本地连接配置文件不可读或启动失败，请点击修复重新注册。',
      facts,
      fix: { action: 'repair_native_host', labelKey: 'doctorFixNativeHost' },
      askDshPromptKey: 'doctorAskDshPipe',
    };
  }
  if (listenerState === 'error') {
    return {
      id: 'extension_pipe',
      label,
      index: 2,
      status: 'error',
      code: 'PIPE_LISTENER_ERROR',
      summary: isEn ? 'Local extension connection failed to start' : '扩展本地连接服务启动失败',
      detail: listenerErrorCode
        ? (isEn ? `Error: ${listenerErrorCode}` : `错误：${listenerErrorCode}`)
        : (isEn ? 'The local connection service stopped unexpectedly.' : '本地连接服务异常退出。'),
      facts,
      fix: { action: 'repair_native_host', labelKey: 'doctorFixNativeHost' },
      askDshPromptKey: 'doctorAskDshPipe',
    };
  }
  if (listenerErrorCode === 'EADDRINUSE' || hostErrorCode === 'EADDRINUSE') {
    return {
      id: 'extension_pipe',
      label,
      index: 2,
      status: 'warn',
      code: 'PIPE_IN_USE',
      summary: isEn ? 'Another DSH instance holds the extension connection' : '另一 DSH 实例正在使用扩展连接',
      detail: isEn
        ? 'Multiple windows coordinate automatically through the shared connection.'
        : '多窗口会话会自动排队或共享连接。',
      facts,
      fix: null,
      askDshPromptKey: 'doctorAskDshPipe',
    };
  }
  if (listenerState === 'starting' || listenerState === 'retrying') {
    return {
      id: 'extension_pipe',
      label,
      index: 2,
      status: 'warn',
      code: 'PIPE_STARTING',
      summary: isEn ? 'Local extension connection starting' : '扩展本地连接正在启动',
      detail: isEn ? 'Waiting for connection' : '等待连接',
      facts,
      fix: null,
    };
  }
  if (lastHandshake.reason && !connected) {
    return {
      id: 'extension_pipe',
      label,
      index: 2,
      status: 'warn',
      code: 'PIPE_HANDSHAKE_WARN',
      summary: isEn ? 'Recent extension handshake failed' : '最近一次扩展握手未通过',
      detail: isEn ? `Handshake reason: ${lastHandshake.reason}` : `握手原因：${lastHandshake.reason}`,
      facts,
      fix: { action: 'repair_native_host', labelKey: 'doctorFixNativeHost' },
      askDshPromptKey: 'doctorAskDshPipe',
    };
  }

  if (raw.nativeHostRegistered === false && !connected) {
    return {
      id: 'extension_pipe',
      label,
      index: 2,
      status: 'error',
      healthy: false,
      code: 'NATIVE_HOST_NOT_REGISTERED',
      summary: isEn
        ? 'Browser bridge host not registered (com.dsh.computer_use)'
        : '浏览器桥接宿主未注册（com.dsh.computer_use）',
      detail: isEn
        ? 'The local pipe is ready, but com.dsh.computer_use is not registered in the browser Native Messaging Host registry (or its manifest is missing). Click repair to re-register and inspect any permission error.'
        : '本地管道已监听，但浏览器 Native Messaging Host（com.dsh.computer_use）尚未完成注册或清单缺失；点击修复以重新注册并检查目录权限原因',
      facts: { ...facts, nativeHostRegistered: false },
      fix: { action: 'repair_native_host', labelKey: 'doctorFixNativeHost' },
      askDshPromptKey: 'doctorAskDshPipe',
    };
  }

  const isSecondaryBroker = listenerState === 'connected' && listenerRole === 'secondary';
  const brokerLabel = listenerState === 'connected'
    ? (isSecondaryBroker
      ? (isEn ? 'Joined shared connection' : '已加入共享连接')
      : (isEn ? 'Connected' : '已连接'))
    : (isEn ? 'Waiting for connection' : '等待连接');
  if (isNodeHostFallbackReady) {
    return {
      id: 'extension_pipe',
      label,
      index: 2,
      status: 'ok',
      healthy: true,
      code: 'NODE_HOST_FALLBACK_ACTIVE',
      summary: isEn
        ? 'Using fallback local extension helper'
        : '已切换为备用本地连接程序',
      detail: isEn
        ? `Windows App Control blocked the default helper; running via the Node fallback · ${connected ? 'Connected' : brokerLabel}`
        : `系统应用控制已阻止默认连接程序，当前通过 Node 备用程序运行 · ${connected ? '已连接' : brokerLabel}`,
      facts: {
        ...facts,
        hostKind: 'node',
        fallbackToNodeHost: true,
        fallbackMode: fallbackModeRaw || 'node-policy-blocked',
        nodeHostReady: true,
        smartAppControlFallback: true,
      },
      fix: null,
    };
  }
  return {
    id: 'extension_pipe',
    label,
    index: 2,
    status: 'ok',
    code: 'OK',
    summary: isEn ? 'Local extension connection ready' : '扩展本地连接正常',
    detail: isEn
      ? `Folder permissions ok · ${isSecondaryBroker ? 'Joined shared connection' : (connected ? 'Connected' : 'Waiting for connection')}`
      : `目录权限正常 · ${isSecondaryBroker ? '已加入共享连接' : (connected ? '已连接' : '等待连接')}`,
    facts,
    fix: null,
  };
}

function evaluateLayer3ExtensionConnection(raw, _redact, context = {}) {
  const isEn = normalizeDoctorLocale(context.locale) === 'en';
  const label = layerLabelFor('extension_connection', isEn);
  const desktopTarget = typeof raw.desktopTarget === 'string' && raw.desktopTarget.trim()
    ? raw.desktopTarget.trim()
    : (context.desktopTarget ?? 'quiet');
  const vmMode = raw.vmMode === true || desktopTarget === 'hyperv' || context.vmMode === true;
  const inWsl = raw.inWsl === true || context.inWsl === true;
  const enabled = raw.enabled !== false;
  const minVersion = typeof raw.recommendedMinVersion === 'string' && /^\d+(?:\.\d+){1,3}$/.test(raw.recommendedMinVersion)
    ? raw.recommendedMinVersion
    : '0.2.0';
  const rawConnectedList = Array.isArray(raw.connectedBrowsers) && raw.connectedBrowsers.length > 0
    ? raw.connectedBrowsers
    : (Array.isArray(raw.connected) && raw.connected.length > 0
      ? raw.connected
      : (Array.isArray(raw.connectedBrowsers)
        ? raw.connectedBrowsers
        : (Array.isArray(raw.connected) ? raw.connected : [])));
  const connectedBrowsers = sanitizeConnectedBrowsersList(rawConnectedList);
  const isConnected = raw.connected === true || connectedBrowsers.length > 0;
  const hasCustomBrowserPath = typeof raw.customBrowserPath === 'string' && raw.customBrowserPath.trim().length > 0;
  const customExtensionSupported = raw.customExtensionSupported !== false;
  const customBrowserEngine = raw.customBrowserEngine === 'gecko' ? 'gecko' : null;
  const customUnsupported = hasCustomBrowserPath && !customExtensionSupported;
  const customProfileRegistered = raw.customProfileRegistered !== false;
  const customProfileExtensionEnabled = raw.customProfileExtensionEnabled !== false;
  const extensionInstalled = raw.extensionInstalled;
  const extensionDisabled = raw.extensionDisabled === true;

  const facts = {
    enabled,
    vmMode,
    ...(inWsl ? { inWsl: true } : {}),
    connected: isConnected,
    connectedBrowsers,
    hasCustomBrowserPath,
    ...(customUnsupported ? { customExtensionSupported: false, ...(customBrowserEngine ? { customBrowserEngine } : {}) } : {}),
    customProfileRegistered,
    customProfileExtensionEnabled,
    minRecommendedVersion: minVersion,
  };

  if (vmMode) {
    return {
      id: 'extension_connection',
      label,
      index: 3,
      status: 'ok',
      code: 'ISOLATED_IN_VM',
      summary: isEn
        ? 'VM isolated desktop active; browser runs inside the VM'
        : '当前使用 VM 隔离桌面，浏览器运行在虚拟机内',
      detail: isEn
        ? 'VM mode does not depend on the host local browser extension.'
        : '虚拟机模式不依赖宿主机浏览器扩展，无需连接本地扩展',
      facts: { ...facts, desktopTarget: 'hyperv' },
      fix: null,
    };
  }
  if (inWsl && !enabled) {
    return {
      id: 'extension_connection',
      label,
      index: 3,
      status: 'ok',
      code: 'ISOLATED_IN_WSL2',
      summary: isEn
        ? 'Windows browser extension not required in WSL2'
        : 'WSL2 环境下无需连接 Windows 浏览器扩展',
      detail: isEn
        ? 'Windows browser extensions cannot connect across the WSL2 boundary. To control a local browser, run DSH Desktop on Windows or enable mirrored-mode remote debugging.'
        : 'Windows 浏览器扩展无法跨 WSL2 边界连接。如需操作本地浏览器，请在 Windows 端运行 DSH Desktop 或启用镜像网络远程调试。',
      facts,
      fix: null,
    };
  }
  if (!enabled) {
    return {
      id: 'extension_connection',
      label,
      index: 3,
      status: 'ok',
      healthy: true,
      idle: true,
      code: 'EXTENSION_DISABLED',
      summary: isEn ? 'Browser extension disabled' : '浏览器扩展已按配置关闭',
      detail: isEn ? 'Web pages will open in the dedicated DSH browser.' : '将在 DSH 专用浏览器中打开网页',
      facts: { ...facts, idle: true },
      fix: null,
    };
  }
  if (hasCustomBrowserPath && customExtensionSupported && !customProfileRegistered) {
    return {
      id: 'extension_connection',
      label,
      index: 3,
      status: 'error',
      code: 'CUSTOM_PROFILE_UNREGISTERED',
      summary: isEn ? 'Custom/portable browser Native Host is not registered' : '自定义/便携浏览器尚未注册扩展宿主',
      detail: isEn
        ? 'The custom browser path does not yet have an HKCU NativeMessagingHosts registration. Click one-click register to fix.'
        : '检测到自定义浏览器路径尚未写入当前用户的 NativeMessagingHosts 注册项，点击一键注册即可修复',
      facts,
      fix: { action: 'register_custom_browser', labelKey: 'doctorRegisterCustom' },
      askDshPromptKey: 'doctorAskDshExt',
    };
  }
  if (extensionDisabled) {
    return {
      id: 'extension_connection',
      label,
      index: 3,
      status: 'error',
      code: 'EXT_DISABLED',
      summary: isEn ? 'Browser extension is disabled' : '浏览器扩展已被停用',
      detail: isEn
        ? 'Enable Computer Use Win Browser Connector on the browser extensions page.'
        : '请在浏览器扩展页启用 Computer Use Win 浏览器连接扩展',
      facts,
      fix: { action: 'open_extension_guide', labelKey: 'doctorOpenExtGuide' },
      askDshPromptKey: 'doctorAskDshExt',
    };
  }
  if (!isConnected && customUnsupported && customBrowserEngine === 'gecko' && extensionInstalled !== true) {
    return {
      id: 'extension_connection',
      label,
      index: 3,
      status: 'ok',
      healthy: true,
      idle: true,
      code: 'CUSTOM_GECKO_EXT_UNSUPPORTED',
      summary: isEn
        ? 'Custom Gecko browser does not support automatic extension registration'
        : '自定义 Gecko 浏览器暂不支持自动注册本地扩展',
      detail: isEn
        ? 'This browser can run in the background as the dedicated browser; for local browser extension control, use Chrome, Edge, or official Firefox.'
        : '此浏览器可在后台作为专用浏览器使用；如需通过扩展连接本地浏览器，请使用 Chrome、Edge 或官方 Firefox。',
      facts: { ...facts, idle: true },
      fix: null,
    };
  }
  if (!isConnected && extensionInstalled === false) {
    return {
      id: 'extension_connection',
      label,
      index: 3,
      status: 'warn',
      healthy: false,
      code: 'EXT_NOT_INSTALLED',
      summary: isEn ? 'Browser extension not installed' : '尚未安装浏览器扩展',
      detail: isEn
        ? 'Follow the install instructions to add the Chrome / Edge / Firefox extension.'
        : '请按照安装方法添加 Chrome / Edge / Firefox 浏览器连接扩展',
      facts,
      fix: { action: 'open_extension_guide', labelKey: 'doctorOpenExtGuide' },
      askDshPromptKey: 'doctorAskDshExt',
    };
  }
  if (isConnected) {
    const legacy = connectedBrowsers.filter((item) => compareVersion(item.version, minVersion) < 0);
    if (legacy.length > 0) {
      const sample = legacy[0];
      return {
        id: 'extension_connection',
        label,
        index: 3,
        status: 'warn',
        code: 'EXT_VERSION_LEGACY',
        summary: isEn
          ? `${sample.app} extension connected (v${sample.version}; recommend updating to ${minVersion})`
          : `${sample.app} 扩展已连接（v${sample.version}，建议更新至 ${minVersion}）`,
        detail: isEn
          ? `Basic control is active; update to ${minVersion} for full authorization and sidebar sync. View update instructions below.`
          : `当前支持基础控制；更新至 ${minVersion} 可获得完整授权与侧栏同步，可查看更新方法`,
        facts,
        fix: { action: 'open_extension_guide', labelKey: 'doctorUpgradeExt' },
        askDshPromptKey: 'doctorAskDshExt',
      };
    }
    if (hasCustomBrowserPath && customExtensionSupported && !customProfileExtensionEnabled) {
      return {
        id: 'extension_connection',
        label,
        index: 3,
        status: 'warn',
        code: 'CUSTOM_PROFILE_EXT_MISSING',
        summary: isEn ? 'Extension not enabled in custom profile' : '自定义 Profile 中尚未启用扩展',
        detail: isEn
          ? 'Enable Computer Use Win Browser Connector on the custom browser extensions page.'
          : '请在自定义浏览器的扩展管理页面中启用 Computer Use Win 浏览器连接扩展',
        facts,
        fix: { action: 'open_extension_guide', labelKey: 'doctorOpenExtGuide' },
        askDshPromptKey: 'doctorAskDshExt',
      };
    }
    const browserDesc = connectedBrowsers.length > 0
      ? (isEn
        ? ` (${connectedBrowsers.map((c) => `${c.app} v${c.version}`).join(' · ')})`
        : `（${connectedBrowsers.map((c) => `${c.app} v${c.version}`).join(' · ')}）`)
      : '';
    return {
      id: 'extension_connection',
      label,
      index: 3,
      status: 'ok',
      code: 'OK',
      summary: isEn ? `Browser extension connected${browserDesc}` : `浏览器扩展已连接${browserDesc}`,
      detail: isEn
        ? 'Capabilities negotiated; three-surface handoff sync is ready.'
        : '能力位协商完成，支持三端交接同步',
      facts,
      fix: null,
    };
  }

  const noFaultFlags =
    context.hasActiveBrowserTask !== true
    && context.pipeHasIssue !== true
    && raw.browserTaskActive !== true
    && raw.recentDisconnect !== true
    && raw.disconnectedUnexpectedly !== true;
  const extensionChannelDisabled =
    raw.browserEnabled === false
    || raw.browserExtension === false
    || context.browserEnabled === false
    || context.extensionDisabled === true;
  const isIdleStandby = (extensionChannelDisabled || raw.idleStandby === true) && noFaultFlags;
  const hasInstallEvidence = extensionInstalled === true;
  const summary = isIdleStandby
    ? (hasInstallEvidence
      ? (isEn ? 'Extension installed (standby until a browser opens)' : '扩展已安装（待机中，打开浏览器后自动连接）')
      : (isEn ? 'No extension connection detected yet (standby until a browser opens)' : '尚未检测到扩展连接（待机中，打开浏览器后自动连接）'))
    : (hasInstallEvidence
      ? (isEn ? 'Extension installed but not connected' : '扩展已安装但尚未连接')
      : (isEn ? 'No extension connection detected yet' : '尚未检测到扩展连接'));
  const detail = isIdleStandby
    ? (isEn
      ? 'No browser task is active right now; open a browser window with the extension when needed.'
      : '当前未开启浏览器任务，打开安装了扩展的浏览器窗口后将自动连接')
    : (hasInstallEvidence
      ? (isEn
        ? 'Open a browser window with the extension installed and click "Recheck".'
        : '请打开安装了扩展的浏览器窗口后重新检查')
      : (isEn
        ? 'Open a browser window with the extension installed and refresh, or view install instructions.'
        : '请打开已安装扩展的浏览器窗口后刷新，或查看安装方法'));
  return {
    id: 'extension_connection',
    label,
    index: 3,
    status: 'warn',
    healthy: isIdleStandby,
    idle: isIdleStandby,
    code: 'EXT_NOT_CONNECTED',
    summary,
    detail,
    facts: { ...facts, idle: isIdleStandby },
    fix: { action: 'open_extension_guide', labelKey: 'doctorOpenExtGuide' },
    ...(isIdleStandby ? {} : { askDshPromptKey: 'doctorAskDshExt' }),
  };
}

function evaluateLayer4TargetProbe(raw, _redact, context = {}) {
  const isEn = normalizeDoctorLocale(context.locale) === 'en';
  const label = layerLabelFor('target_probe', isEn);
  const desktopTarget = typeof raw.desktopTarget === 'string' && raw.desktopTarget.trim()
    ? raw.desktopTarget.trim()
    : (context.desktopTarget ?? 'quiet');
  const vmMode = raw.vmMode === true || desktopTarget === 'hyperv' || context.vmMode === true;
  const activeTabs = Number.isSafeInteger(raw.activeTabs) && raw.activeTabs >= 0 ? raw.activeTabs : 0;
  const hasAuthorizedTabCount = Number.isSafeInteger(raw.authorizedTabCount) && raw.authorizedTabCount >= 0;
  const authorizedTabCount = hasAuthorizedTabCount ? raw.authorizedTabCount : null;
  const managedBrowserAlive = raw.managedBrowserAlive !== false;
  const managedBrowserStale = raw.managedBrowserStale === true;
  const probeTimedOut = raw.probeTimedOut === true;
  const protectedPage = raw.protectedPage === true;
  const protectedUrlScheme = typeof raw.protectedUrlScheme === 'string' ? raw.protectedUrlScheme.slice(0, 32) : null;
  const privacyCurtain = raw.privacyCurtain === true;
  const signInPolicyPending = raw.signInPolicyPending === true;

  const facts = {
    activeTabs,
    authorizedTabCount,
    managedBrowserAlive,
    managedBrowserStale,
    probeTimedOut,
    protectedPage,
    ...(protectedUrlScheme ? { protectedUrlScheme } : {}),
    privacyCurtain,
    signInPolicyPending,
    vmMode,
  };

  if (managedBrowserStale || !managedBrowserAlive) {
    const hasManualOrPolicyOverlap = privacyCurtain || signInPolicyPending;
    let staleDetail;
    if (privacyCurtain && signInPolicyPending) {
      staleDetail = isEn
        ? 'The dedicated browser connection is stale while manual takeover privacy curtain is active and sign-in settings are still applying. Finish takeover and wait for sign-in settings to finish, then refresh before clearing the stale connection.'
        : '检测到专用浏览器连接已失效，但当前处于人工接管隐私幕布且登录隔离策略正在应用中。请先完成接管并等待登录设置生效后刷新，再清理失效的浏览器连接。';
    } else if (privacyCurtain) {
      staleDetail = isEn
        ? 'The dedicated browser connection is stale while the privacy curtain is active for manual takeover. Finish manual takeover and refresh before clearing the stale connection.'
        : '检测到专用浏览器连接已失效，但当前处于人工接管隐私幕布期间。请先完成人工接管后刷新，再清理失效的浏览器连接。';
    } else if (signInPolicyPending) {
      staleDetail = isEn
        ? 'The dedicated browser connection is stale while sign-in isolation settings are still applying. Wait for sign-in settings to finish applying and refresh before clearing the stale connection.'
        : '检测到专用浏览器连接已失效，但登录隔离策略正在应用中。请等待登录设置生效后刷新，再清理失效的浏览器连接。';
    } else {
      staleDetail = isEn
        ? 'A stale connection from an exited dedicated browser remains cached. Clear stale browser connections to restore normal launches.'
        : '检测到已退出专用浏览器的失效连接残留，清理失效的浏览器连接后即可恢复正常启动';
    }
    return {
      id: 'target_probe',
      label,
      index: 4,
      status: 'error',
      code: 'MANAGED_BROWSER_STALE',
      summary: isEn ? 'Dedicated browser connection is stale (browser exited)' : '专用浏览器连接已失效（进程已退出）',
      detail: staleDetail,
      facts,
      fix: hasManualOrPolicyOverlap ? null : { action: 'evict_dead_browser', labelKey: 'doctorEvictDeadBrowser' },
      ...(hasManualOrPolicyOverlap ? {} : { askDshPromptKey: 'doctorAskDshTab' }),
    };
  }
  if (privacyCurtain) {
    return {
      id: 'target_probe',
      label,
      index: 4,
      status: 'warn',
      code: 'PRIVACY_CURTAIN_ACTIVE',
      summary: isEn ? 'Privacy curtain active (awaiting manual takeover)' : '隐私幕布已开启（等待人工接管）',
      detail: isEn
        ? 'Page reading and screenshots are paused during manual takeover. Click "I\'m done, continue" when done.'
        : '人工接管期间已暂停网页读取和截图，完成后点击「我已完成，继续」恢复',
      facts,
      fix: null,
    };
  }
  if (signInPolicyPending) {
    return {
      id: 'target_probe',
      label,
      index: 4,
      status: 'warn',
      code: 'SIGNIN_POLICY_PENDING',
      summary: isEn ? 'Sign-in isolation policy applying' : '登录隔离策略正在应用中',
      detail: isEn ? 'Normal page reads will resume once policy changes finish.' : '策略切换完成后将恢复正常读取',
      facts,
      fix: null,
    };
  }
  if (protectedPage) {
    return {
      id: 'target_probe',
      label,
      index: 4,
      status: 'warn',
      code: 'TARGET_PROTECTED_PAGE',
      summary: isEn ? 'Active tab is a browser-protected internal page' : '当前焦点页为浏览器受保护内部页',
      detail: isEn
        ? `${protectedUrlScheme ?? 'Internal page'} is restricted by browser security. Switch to a regular web tab.`
        : `${protectedUrlScheme ?? '内部页'} 受浏览器安全限制无法操作，请切到普通网页标签`,
      facts,
      fix: null,
      askDshPromptKey: 'doctorAskDshTab',
    };
  }
  if (probeTimedOut) {
    return {
      id: 'target_probe',
      label,
      index: 4,
      status: 'error',
      code: 'TARGET_PROBE_TIMEOUT',
      summary: isEn ? 'Tab status check timed out' : '标签页状态检查超时',
      detail: isEn
        ? 'The active tab may be blocked by a dialog or unresponsive. Click "Recheck" after dismissing any popup.'
        : '当前标签页可能被弹窗阻塞或失去响应，请关闭弹窗后重新检查',
      facts,
      fix: { action: 'probe_target_page', labelKey: 'doctorProbeTarget' },
      askDshPromptKey: 'doctorAskDshTab',
    };
  }
  if (activeTabs === 0) {
    if (vmMode) {
      return {
        id: 'target_probe',
        label,
        index: 4,
        status: 'ok',
        code: 'ISOLATED_IN_VM',
        summary: isEn
          ? 'VM isolated desktop active; browser runs inside the VM'
          : '当前使用 VM 隔离桌面，浏览器运行在虚拟机内',
        detail: isEn
          ? 'The VM browser launches on demand per task; no pre-opened host tab is required.'
          : '虚拟机内浏览器将按任务按需启动，无需宿主机预先打开标签页',
        facts,
        fix: null,
      };
    }
    const isIdleNoTab =
      raw.browserTaskActive !== true
      && raw.expectedActiveTab !== true
      && context.l3BrowserTaskActive !== true;
    const idleDetail = isEn
      ? 'No active browser task right now; tabs open or request approval automatically when needed.'
      : '当前无进行中的浏览器任务，有任务时会自动打开或请求授权标签页';
    return {
      id: 'target_probe',
      label,
      index: 4,
      status: isIdleNoTab ? 'ok' : 'warn',
      healthy: isIdleNoTab,
      idle: isIdleNoTab,
      code: 'NO_ACTIVE_TAB',
      summary: isEn ? 'No active task tabs' : '暂无任务标签页',
      detail: isIdleNoTab
        ? idleDetail
        : (isEn
          ? 'Open a regular web page in the connected browser, allow the tab when prompted, and refresh.'
          : '请在已连接的浏览器中打开普通网页，按提示允许操作该标签页，再刷新。'),
      facts: { ...facts, idle: isIdleNoTab },
      fix: isIdleNoTab ? null : { action: 'probe_target_page', labelKey: 'doctorProbeTarget' },
      ...(isIdleNoTab ? {} : { askDshPromptKey: 'doctorAskDshTab' }),
    };
  }

  if (hasAuthorizedTabCount && authorizedTabCount > 0) {
    return {
      id: 'target_probe',
      label,
      index: 4,
      status: 'ok',
      code: 'OK',
      summary: isEn
        ? `${authorizedTabCount} authorized tab${authorizedTabCount === 1 ? '' : 's'}`
        : `已授权 ${authorizedTabCount} 个标签页`,
      detail: activeTabs > authorizedTabCount
        ? (isEn
          ? `${activeTabs} tab${activeTabs === 1 ? '' : 's'} detected in total`
          : `共检测到 ${activeTabs} 个标签页`)
        : '',
      facts,
      fix: null,
    };
  }

  if (hasAuthorizedTabCount && authorizedTabCount === 0) {
    return {
      id: 'target_probe',
      label,
      index: 4,
      status: 'ok',
      code: 'OK',
      summary: isEn
        ? `${activeTabs} tab${activeTabs === 1 ? '' : 's'} detected (not yet authorized)`
        : `检测到 ${activeTabs} 个标签页（尚未授权）`,
      detail: isEn
        ? 'Tab authorization will be requested when a browser task needs access.'
        : '将在浏览器任务需要访问时请求授权',
      facts,
      fix: null,
    };
  }

  return {
    id: 'target_probe',
    label,
    index: 4,
    status: 'ok',
    code: 'OK',
    summary: isEn
      ? `${activeTabs} tab${activeTabs === 1 ? '' : 's'} detected`
      : `检测到 ${activeTabs} 个标签页`,
    detail: '',
    facts,
    fix: null,
  };
}

export async function evaluateWsl2Doctor({
  env = process.env,
  deps = {},
  redact = makeRedactor(),
  locale = 'zh',
} = {}) {
  const isEn = normalizeDoctorLocale(locale) === 'en';
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  const safeDeps = deps && typeof deps === 'object' ? deps : {};
  const isWslFn = typeof safeDeps.isWslEnv === 'function' ? safeDeps.isWslEnv : isWslEnv;
  const platform = safeDeps.platform ?? process.platform;
  const inWsl = Boolean(
    isWslFn({
      env: safeEnv,
      platform,
      ...(safeDeps.wsl !== undefined ? { wsl: safeDeps.wsl } : {}),
      ...(safeDeps.procVersion !== undefined ? { procVersion: safeDeps.procVersion } : {}),
      ...(safeDeps.osRelease !== undefined ? { osRelease: safeDeps.osRelease } : {}),
    }),
  );

  // Fast, zero-subprocess return on pure Windows (or non-WSL Linux).
  if (!inWsl) {
    return {
      id: 'wsl2',
      applicable: false,
      status: 'ok',
      code: 'NOT_APPLICABLE',
      summary: isEn ? 'Non-WSL2 host; WSL2 diagnostics not applicable' : '当前为非 WSL2 宿主，无需 WSL2 专项诊断',
      detail: `platform=${platform} · wsl2=false`,
      facts: {
        isWsl: false,
        platform,
      },
      recommendations: [],
    };
  }

  const distroFn = typeof safeDeps.wslDistroName === 'function' ? safeDeps.wslDistroName : wslDistroName;
  const distro = distroFn({ env: safeEnv, ...(safeDeps.distro !== undefined ? { distro: safeDeps.distro } : {}) });

  const netFn = typeof safeDeps.getWslNetworkingInfo === 'function' ? safeDeps.getWslNetworkingInfo : getWslNetworkingInfo;
  const netInfo = await netFn(safeDeps).catch(() => ({ mode: 'unknown', confirmed: false, raw: '' }));
  const networkingMode = netInfo?.mode === 'mirrored' || netInfo?.mode === 'nat' ? netInfo.mode : 'unknown';
  const networkingConfirmed = Boolean(netInfo?.confirmed);

  const displayFn = typeof safeDeps.checkWslDisplay === 'function' ? safeDeps.checkWslDisplay : checkWslDisplay;
  const displayCheck = (() => {
    try {
      return displayFn(safeEnv, safeDeps);
    } catch {
      return { ok: false, reason: 'BROWSER_DISPLAY_UNAVAILABLE' };
    }
  })();
  const wslg = {
    ok: Boolean(displayCheck?.ok),
    kind: displayCheck?.ok ? (displayCheck.kind ?? null) : null,
    display: displayCheck?.ok ? (displayCheck.display ?? null) : null,
    hasDisplayEnv: Boolean(String(safeEnv.DISPLAY ?? '').trim()),
    hasWaylandEnv: Boolean(String(safeEnv.WAYLAND_DISPLAY ?? '').trim()),
    ...(!displayCheck?.ok ? { reason: redact(String(displayCheck?.reason ?? 'WSLg display unavailable')).slice(0, 220) } : {}),
  };

  const localAppDataFn = typeof safeDeps.resolveWindowsLocalAppData === 'function'
    ? safeDeps.resolveWindowsLocalAppData
    : resolveWindowsLocalAppData;
  const bypassLocalAppDataCache = safeDeps.noCache === true || safeDeps.fresh === true;
  const isInjectedLocalAppData = Boolean(
    typeof safeDeps.resolveWindowsLocalAppData === 'function' ||
    safeDeps.execCmd ||
    safeDeps.execFile ||
    String(safeEnv.WCU_WIN_LOCALAPPDATA ?? '').trim(),
  );
  let winLocalAppData = null;
  if (!bypassLocalAppDataCache && !isInjectedLocalAppData && cachedWslWinLocalAppData) {
    winLocalAppData = cachedWslWinLocalAppData;
  } else {
    // Always pass noCache: true so a transient WSL interop timeout NEVER
    // permanently poisons cachedWinLocalAppData with null.
    winLocalAppData = await localAppDataFn(safeEnv, { ...safeDeps, noCache: true }).catch(() => null);
    if (!isInjectedLocalAppData && typeof winLocalAppData === 'string' && winLocalAppData.trim()) {
      cachedWslWinLocalAppData = winLocalAppData;
    }
  }

  const discoverFn = typeof safeDeps.discoverWindowsUserBrowser === 'function'
    ? safeDeps.discoverWindowsUserBrowser
    : discoverWindowsUserBrowser;
  const discovered = await discoverFn({
    env: safeEnv,
    ...safeDeps,
    networkingMode,
    networkingRaw: netInfo?.raw ?? '',
  }).catch(() => ({ candidate: null, networkingMode, networkingConfirmed }));

  const linuxBrowserFn = typeof safeDeps.findLinuxBrowserExecutable === 'function'
    ? safeDeps.findLinuxBrowserExecutable
    : findLinuxBrowserExecutable;
  const linuxBrowser = (() => {
    try {
      return linuxBrowserFn(safeEnv, safeDeps);
    } catch {
      return null;
    }
  })();

  const wslConfigSuggestion = {
    file: '%USERPROFILE%\\.wslconfig',
    snippet: WSL2_MIRRORED_CONFIG_SNIPPET,
    applyCommand: 'Add "[wsl2]\\nnetworkingMode=mirrored" to %USERPROFILE%\\.wslconfig, then run "wsl --shutdown" in Windows PowerShell and reopen WSL2.',
  };

  const recommendations = [];
  if (networkingMode !== 'mirrored') {
    recommendations.push({
      id: 'enable_wsl2_mirrored',
      title: isEn
        ? 'Enable networkingMode=mirrored in %USERPROFILE%\\.wslconfig'
        : '在 %USERPROFILE%\\.wslconfig 中启用 networkingMode=mirrored',
      file: wslConfigSuggestion.file,
      snippet: wslConfigSuggestion.snippet,
      command: wslConfigSuggestion.applyCommand,
      reason: networkingMode === 'nat' ? NAT_UNREACHABLE_MESSAGE : NETWORKING_UNKNOWN_MESSAGE,
    });
  }
  if (!wslg.ok) {
    recommendations.push({
      id: 'check_wslg_display',
      title: isEn
        ? 'Check WSLg display (DISPLAY / WAYLAND_DISPLAY) or switch to headless mode'
        : '检查 WSLg 显示（DISPLAY / WAYLAND_DISPLAY）或切换无头模式',
      reason: wslg.reason || 'No live WSLg display detected.',
    });
  }
  recommendations.push({
    id: 'windows_extension_pipe_boundary',
    title: isEn
      ? 'Windows browser extension Named Pipe cross-OS boundary'
      : 'Windows 浏览器扩展 Named Pipe 跨系统边界说明',
    reason: WSL2_EXTENSION_PIPE_BOUNDARY,
  });

  const facts = {
    isWsl: true,
    platform,
    distro,
    networkingMode,
    networkingConfirmed,
    natLoopbackUnreachable: networkingMode === 'nat',
    wslg,
    localAppDataResolved: Boolean(winLocalAppData),
    windowsBrowserDiscovered: Boolean(discovered?.candidate),
    windowsBrowserApp: discovered?.candidate?.app ?? null,
    linuxBrowserFound: Boolean(linuxBrowser),
    linuxBrowserKey: linuxBrowser?.key ?? null,
    wslConfigSuggestion,
    extensionNamedPipeBoundary: WSL2_EXTENSION_PIPE_BOUNDARY,
  };

  let status = 'ok';
  let code = 'WSL2_MIRRORED_READY';
  let summary = isEn
    ? `WSL2 (${distro}) mirrored networking and WSLg display ready`
    : `WSL2 (${distro}) 镜像网络与 WSLg 显示就绪`;
  if (networkingMode === 'nat') {
    status = 'warn';
    code = 'WSL2_NAT_NETWORKING';
    summary = isEn
      ? `WSL2 (${distro}) is in NAT networking mode and cannot reach Windows browser 127.0.0.1 loopback; enable networkingMode=mirrored in .wslconfig`
      : `WSL2 (${distro}) 处于 NAT 网络模式，无法连接 Windows 浏览器 127.0.0.1 回环；建议在 .wslconfig 启用 networkingMode=mirrored`;
  } else if (networkingMode === 'unknown') {
    status = 'warn';
    code = 'WSL2_NETWORKING_UNKNOWN';
    summary = isEn
      ? `WSL2 (${distro}) networking mode is unconfirmed; configure networkingMode=mirrored in .wslconfig`
      : `WSL2 (${distro}) 网络模式未确认，建议在 .wslconfig 配置 networkingMode=mirrored`;
  } else if (!wslg.ok) {
    status = 'warn';
    code = 'WSL2_WSLG_UNAVAILABLE';
    summary = isEn
      ? `WSL2 (${distro}) mirrored networking is ready, but no usable WSLg display (DISPLAY/WAYLAND_DISPLAY) was detected`
      : `WSL2 (${distro}) 镜像网络就绪，但未检测到可用 WSLg 显示（DISPLAY/WAYLAND_DISPLAY）`;
  }

  const detail = redact(
    `networking=${networkingMode} · wslg=${wslg.ok ? (wslg.kind || 'ok') : 'unavailable'} · localAppData=${facts.localAppDataResolved ? 'ok' : 'unavailable'} · winBrowser=${facts.windowsBrowserApp || 'none'} · linuxBrowser=${facts.linuxBrowserKey || 'none'} · Windows extension Named Pipe cannot cross WSL2 boundary`,
  ).slice(0, 320);

  return {
    id: 'wsl2',
    applicable: true,
    status,
    code,
    summary,
    detail,
    facts,
    recommendations,
  };
}

const L2_BLOCKING_CODES = Object.freeze(new Set([
  'STORAGE_ACL_DENIED',
  'STORAGE_REPARSE_POINT_DENIED',
  'STORAGE_ACL_CHECK_FAILED',
  'PIPE_ACCESS_DENIED',
  'NATIVE_HOST_POLICY_BLOCKED',
  'PIPE_SECRET_UNREADABLE',
  'NATIVE_HOST_CONFIG_ERROR',
  'PIPE_LISTENER_ERROR',
  'PIPE_IN_USE',
  'PIPE_HANDSHAKE_WARN',
  'NATIVE_HOST_NOT_REGISTERED',
  'PROBE_FAILED',
]));

const L2_TRANSITIONAL_CODES = Object.freeze(new Set([
  'PIPE_STARTING',
]));

function applyCrossLayerGuidance(layers, { isEn = false } = {}) {
  const [layer1, layer2, layer3, layer4] = layers;

  // Never let Layer 1 desktop permissions/backend derive blocking on Layers 2-4.
  // Never mutate status, code, healthy, idle, summary, facts, or independent dual faults.
  let nextLayer3 = layer3;
  if (
    layer3
    && (layer3.code === 'EXT_NOT_CONNECTED' || layer3.code === 'EXT_NOT_INSTALLED')
    && layer3.idle !== true
    && !isDoctorLayerHealthy(layer3)
  ) {
    const isNotInstalled = layer3.code === 'EXT_NOT_INSTALLED';
    if (layer2 && L2_BLOCKING_CODES.has(layer2.code)) {
      const askDshPromptKey = layer2.code === 'STORAGE_ACL_DENIED'
        ? 'doctorAskDshExtBlockedAcl'
        : (layer2.code === 'STORAGE_REPARSE_POINT_DENIED'
          ? 'doctorAskDshExtBlockedReparse'
          : 'doctorAskDshExtBlockedPipe');
      let detail;
      if (layer2.code === 'STORAGE_ACL_DENIED') {
        detail = isNotInstalled
          ? (isEn
            ? 'Step 2 data folder permissions must be resolved before setting up or connecting the browser extension. Resolve Step 2 first, then refresh.'
            : '需先处理第 2 项的数据目录权限问题，再安装并连接浏览器扩展。请先处理第 2 项，再刷新。')
          : (isEn
            ? 'Extension connection may be affected by the data folder permission issue in Step 2. Resolve Step 2 first, then refresh.'
            : '可能受第 2 项的数据目录权限问题影响，扩展暂时无法连接。请先处理第 2 项，再刷新。');
      } else if (layer2.code === 'STORAGE_REPARSE_POINT_DENIED') {
        detail = isNotInstalled
          ? (isEn
            ? 'Step 2 folder reparse point (junction/symlink) restriction must be resolved before setting up or connecting the browser extension. Resolve Step 2 first, then refresh.'
            : '需先处理第 2 项的目录重解析点（联接/符号链接）限制，再安装并连接浏览器扩展。请先处理第 2 项，再刷新。')
          : (isEn
            ? 'Extension connection may be affected by the folder reparse point (junction/symlink) restriction in Step 2. Resolve Step 2 first, then refresh.'
            : '可能受第 2 项的目录重解析点（联接/符号链接）限制影响，扩展暂时无法连接。请先处理第 2 项，再刷新。');
      } else if (layer2.code === 'PROBE_FAILED') {
        detail = isNotInstalled
          ? (isEn
            ? 'Step 2 local connection check failed, which blocks browser extension setup and connection. Check Step 2 first, then refresh.'
            : '第 2 项本地连接检查失败，暂时无法继续安装或连接浏览器扩展。请先排查第 2 项，再刷新。')
          : (isEn
            ? 'Step 2 local connection check failed, which may affect extension connection. Check Step 2 first, then refresh.'
            : '第 2 项本地连接检查失败，扩展连接可能受影响。请先排查第 2 项，再刷新。');
      } else {
        detail = isNotInstalled
          ? (isEn
            ? 'Step 2 local extension connection must be resolved before setting up or connecting the browser extension. Resolve Step 2 first, then refresh.'
            : '需先处理第 2 项的扩展本地连接异常，再安装并连接浏览器扩展。请先处理第 2 项，再刷新。')
          : (isEn
            ? 'Extension connection may be affected by the local extension connection issue in Step 2. Resolve Step 2 first, then refresh.'
            : '可能受第 2 项的扩展本地连接异常影响，扩展暂时无法连接。请先处理第 2 项，再刷新。');
      }
      nextLayer3 = {
        ...layer3,
        detail,
        fix: null,
        askDshPromptKey,
      };
    } else if (layer2 && L2_TRANSITIONAL_CODES.has(layer2.code)) {
      const { askDshPromptKey: _dropped, ...restLayer3 } = layer3;
      nextLayer3 = {
        ...restLayer3,
        detail: isEn
          ? 'Step 2 local extension connection is still starting. Wait a moment and refresh.'
          : '第 2 项扩展本地连接正在启动，请稍等片刻后刷新。',
        fix: null,
      };
    } else {
      nextLayer3 = {
        ...layer3,
        askDshPromptKey: 'doctorAskDshExt',
      };
    }
  }

  let nextLayer4 = layer4;
  const l3Connected = nextLayer3?.facts?.connected === true;
  const l3ChannelExempt =
    nextLayer3?.code === 'EXTENSION_DISABLED'
    || nextLayer3?.code === 'ISOLATED_IN_VM'
    || nextLayer3?.code === 'ISOLATED_IN_WSL2'
    || nextLayer3?.code === 'CUSTOM_GECKO_EXT_UNSUPPORTED';

  if (layer4 && layer4.code === 'NO_ACTIVE_TAB' && layer4.idle === true) {
    // PR #223 rule: idle Layer 4 always stays status:'ok', healthy:true, idle:true, fix:null, no askDshPromptKey.
    const { askDshPromptKey: _dropped, ...restLayer4 } = layer4;
    let idleDetail;
    if (nextLayer3?.code === 'EXTENSION_DISABLED') {
      idleDetail = isEn
        ? 'No active browser task right now; tabs open in the dedicated browser when needed.'
        : '当前无进行中的浏览器任务，有任务时会在专用浏览器中打开标签页';
    } else if (l3Connected || nextLayer3?.code === 'ISOLATED_IN_VM' || nextLayer3?.code === 'ISOLATED_IN_WSL2') {
      idleDetail = isEn
        ? 'No active browser task right now; tabs open or request approval automatically when needed.'
        : '当前无进行中的浏览器任务，有任务时会自动打开或请求授权标签页';
    } else if (layer2 && L2_BLOCKING_CODES.has(layer2.code)) {
      if (layer2.code === 'STORAGE_ACL_DENIED') {
        idleDetail = isEn
          ? 'Waiting for Step 2 folder permissions and a browser connection; tabs open or request approval automatically when needed.'
          : '等待第 2 项目录权限恢复并连接浏览器后，有任务时会自动打开或请求授权标签页';
      } else if (layer2.code === 'STORAGE_REPARSE_POINT_DENIED') {
        idleDetail = isEn
          ? 'Waiting for Step 2 reparse point issue recovery and a browser connection; tabs open or request approval automatically when needed.'
          : '等待第 2 项目录重解析点问题恢复并连接浏览器后，有任务时会自动打开或请求授权标签页';
      } else {
        idleDetail = isEn
          ? 'Waiting for Step 2 local connection recovery and a browser connection; tabs open or request approval automatically when needed.'
          : '等待第 2 项本地连接恢复并连接浏览器后，有任务时会自动打开或请求授权标签页';
      }
    } else if (nextLayer3?.code === 'CUSTOM_GECKO_EXT_UNSUPPORTED') {
      idleDetail = isEn
        ? 'No active browser task right now; tabs open in the background dedicated browser when needed.'
        : '当前无进行中的浏览器任务，有任务时会在后台专用浏览器中打开标签页';
    } else if (nextLayer3?.code === 'EXT_NOT_INSTALLED') {
      idleDetail = isEn
        ? 'Waiting for the browser extension to be installed and connected in Step 3; tabs open or request approval automatically when needed.'
        : '等待在第 3 项安装并连接浏览器扩展后，有任务时会自动打开或请求授权标签页';
    } else {
      idleDetail = isEn
        ? 'Waiting for a browser connection; tabs open or request approval automatically when needed.'
        : '等待浏览器连接后，有任务时会自动打开或请求授权标签页';
    }
    nextLayer4 = {
      ...restLayer4,
      status: 'ok',
      healthy: true,
      idle: true,
      detail: idleDetail,
      fix: null,
    };
  } else if (layer4 && layer4.code === 'NO_ACTIVE_TAB' && layer4.idle !== true) {
    if (!l3Connected && !l3ChannelExempt) {
      if (layer2 && L2_BLOCKING_CODES.has(layer2.code)) {
        const askDshPromptKey = layer2.code === 'STORAGE_ACL_DENIED'
          ? 'doctorAskDshTabBlockedAcl'
          : (layer2.code === 'STORAGE_REPARSE_POINT_DENIED'
            ? 'doctorAskDshTabBlockedReparse'
            : 'doctorAskDshTabBlockedPipe');
        let detail;
        if (layer2.code === 'STORAGE_ACL_DENIED') {
          detail = isEn
            ? 'Step 2 data folder permission check failed, so ready tabs cannot be confirmed yet. Resolve Step 2 first, then refresh.'
            : '第 2 项的数据目录权限检查未通过，暂时无法确认可操作的标签页。请先处理第 2 项，再刷新查看。';
        } else if (layer2.code === 'STORAGE_REPARSE_POINT_DENIED') {
          detail = isEn
            ? 'Step 2 reported a forbidden folder reparse point (junction/symlink), so ready tabs cannot be confirmed yet. Resolve Step 2 first, then refresh.'
            : '第 2 项检测到禁止的目录重解析点（联接/符号链接），暂时无法确认可操作的标签页。请先处理第 2 项，再刷新查看。';
        } else if (layer2.code === 'PROBE_FAILED') {
          detail = isEn
            ? 'Step 2 local connection check failed, so ready tabs cannot be confirmed yet. Check Step 2 first, then refresh.'
            : '第 2 项本地连接检查失败，暂时无法确认可操作的标签页。请先排查第 2 项，再刷新查看。';
        } else {
          detail = isEn
            ? 'Step 2 local extension connection has an issue, so ready tabs cannot be confirmed yet. Resolve Step 2 first, then refresh.'
            : '第 2 项扩展本地连接异常，暂时无法确认可操作的标签页。请先处理第 2 项，再刷新查看。';
        }
        nextLayer4 = {
          ...layer4,
          detail,
          fix: null,
          askDshPromptKey,
        };
      } else if (layer2 && L2_TRANSITIONAL_CODES.has(layer2.code)) {
        const { askDshPromptKey: _dropped, ...restLayer4 } = layer4;
        nextLayer4 = {
          ...restLayer4,
          detail: isEn
            ? 'Step 2 local extension connection is starting, so ready tabs cannot be confirmed yet. Wait a moment and refresh.'
            : '第 2 项扩展本地连接正在启动，暂时无法确认可操作的标签页。请稍等片刻后刷新查看。',
          fix: null,
        };
      } else {
        let detail;
        if (nextLayer3?.code === 'EXT_NOT_INSTALLED') {
          detail = isEn
            ? 'Ready tabs cannot be confirmed yet while the browser extension in Step 3 is not installed. Complete Step 3 first, then refresh.'
            : '第 3 项尚未安装浏览器扩展，暂时无法确认可操作的标签页。请先完成第 3 项，再刷新查看。';
        } else if (nextLayer3?.code === 'EXT_DISABLED') {
          detail = isEn
            ? 'Ready tabs cannot be confirmed yet while the browser extension in Step 3 is disabled. Enable the extension in Step 3 first, then refresh.'
            : '第 3 项的浏览器扩展已停用，暂时无法确认可操作的标签页。请先在第 3 项启用扩展，再刷新查看。';
        } else if (nextLayer3?.code === 'CUSTOM_PROFILE_UNREGISTERED') {
          detail = isEn
            ? 'Ready tabs cannot be confirmed yet while the custom browser host in Step 3 is not registered. Complete Step 3 first, then refresh.'
            : '第 3 项的自定义浏览器宿主尚未注册，暂时无法确认可操作的标签页。请先完成第 3 项，再刷新查看。';
        } else if (nextLayer3?.code === 'PROBE_FAILED') {
          detail = isEn
            ? 'Ready tabs cannot be confirmed yet while the Step 3 extension check failed. Check Step 3 first, then refresh.'
            : '第 3 项扩展连接检查失败，暂时无法确认可操作的标签页。请先排查第 3 项，再刷新查看。';
        } else {
          detail = isEn
            ? 'Ready tabs cannot be confirmed yet while the browser extension in Step 3 is not connected. Resolve Step 3 first, then refresh.'
            : '第 3 项浏览器扩展尚未连接，暂时无法确认可操作的标签页。请先处理第 3 项，再刷新查看。';
        }
        nextLayer4 = {
          ...layer4,
          detail,
          fix: null,
          askDshPromptKey: 'doctorAskDshTabBlockedExt',
        };
      }
    } else {
      const dedicatedDetail = (nextLayer3?.code === 'EXTENSION_DISABLED' || nextLayer3?.code === 'CUSTOM_GECKO_EXT_UNSUPPORTED')
        ? (isEn
          ? 'Open a regular web page in the dedicated browser and refresh.'
          : '请在专用浏览器中打开普通网页后刷新。')
        : layer4.detail;
      nextLayer4 = {
        ...layer4,
        detail: dedicatedDetail,
        askDshPromptKey: 'doctorAskDshTab',
      };
    }
  }

  return [layer1, layer2, nextLayer3, nextLayer4];
}

export async function runFourLayerDoctor(
  probes = {},
  { now = Date.now, redact, env = process.env, deps = {}, fixHandlers = null, version = PLUGIN_VERSION, locale = 'zh' } = {},
) {
  const effectiveLocale = normalizeDoctorLocale(locale);
  const isEn = effectiveLocale === 'en';
  const safeRedact = createDoctorRedactor(redact);
  if (typeof probes?.invalidateCache === 'function') {
    try {
      probes.invalidateCache({ preserveWritable: !(deps?.fresh === true || deps?.noCache === true) });
    } catch { /* ignore cache invalidation errors */ }
  }
  const safeResolve = async (camelKey, snakeKey) => {
    try {
      const data = await resolveProbe(probes, camelKey, snakeKey);
      return { ok: true, data };
    } catch (error) {
      return { ok: false, error };
    }
  };
  const safeEval = (index, id, resolved, evaluator, context) => {
    const label = layerLabelFor(id, isEn);
    if (!resolved.ok) {
      return finalizeDoctorLayer({
        id,
        label,
        index,
        status: 'error',
        healthy: false,
        code: 'PROBE_FAILED',
        summary: isEn ? `Layer ${index} connection diagnostic probe failed` : `第 ${index} 层连接诊断探针执行失败`,
        detail: redactOneLine(resolved.error?.message ?? resolved.error, safeRedact, 200),
        facts: {},
        fix: null,
        askDshPromptKey: 'doctorAskDshProbeFailed',
      });
    }
    try {
      return finalizeDoctorLayer(evaluator(resolved.data, safeRedact, context));
    } catch (error) {
      return finalizeDoctorLayer({
        id,
        label,
        index,
        status: 'error',
        healthy: false,
        code: 'PROBE_FAILED',
        summary: isEn ? `Layer ${index} connection diagnostic probe failed` : `第 ${index} 层连接诊断探针执行失败`,
        detail: redactOneLine(error?.message ?? error, safeRedact, 200),
        facts: {},
        fix: null,
        askDshPromptKey: 'doctorAskDshProbeFailed',
      });
    }
  };

  const wsl2Promise = (async () => {
    try {
      const wslProbe = probes?.wsl2 !== undefined ? await resolveProbe(probes, 'wsl2', 'wsl2') : null;
      const mergedEnv = wslProbe?.env && typeof wslProbe.env === 'object' ? wslProbe.env : env;
      const mergedDeps = wslProbe && typeof wslProbe === 'object'
        ? { ...deps, ...(wslProbe.deps && typeof wslProbe.deps === 'object' ? wslProbe.deps : wslProbe) }
        : deps;
      return await evaluateWsl2Doctor({ env: mergedEnv, deps: mergedDeps, redact: safeRedact, locale: effectiveLocale });
    } catch (error) {
      return {
        id: 'wsl2',
        applicable: true,
        status: 'warn',
        code: 'WSL2_PROBE_FAILED',
        summary: isEn ? 'WSL2 diagnostic probe failed' : 'WSL2 专项诊断执行失败',
        detail: redactOneLine(error?.message ?? error, safeRedact, 200),
        facts: { isWsl: true },
        recommendations: [],
      };
    }
  })();

  const hibernationPromise = (async () => {
    if (probes?.hibernation === undefined) return null;
    try {
      const rawH = typeof probes.hibernation === 'function' ? await probes.hibernation() : probes.hibernation;
      return rawH && typeof rawH === 'object' && !Array.isArray(rawH) ? rawH : null;
    } catch {
      return null;
    }
  })();

  const nativeManifestPromise = (async () => {
    if (probes?.nativeManifest !== undefined || probes?.nativeDlls !== undefined) {
      try {
        const rawM = await resolveProbe(probes, 'nativeManifest', 'nativeDlls');
        return normalizeNativeManifestDiag(rawM);
      } catch (error) {
        return normalizeNativeManifestDiag({ ok: false, status: 'error', issues: [redactOneLine(error?.message ?? error, safeRedact, 80)] });
      }
    }
    if (deps?.skipDefaultNativeCheck === true) return null;
    try {
      const explicitNativeDir = typeof deps?.nativeDir === 'string' && deps.nativeDir.trim()
        ? deps.nativeDir
        : undefined;
      return inspectNativeDllManifest({
        ...(explicitNativeDir !== undefined ? { nativeDir: explicitNativeDir } : {}),
        expectedVersion: deps?.expectedNativeVersion ?? PLUGIN_VERSION,
        verifySha256: deps?.verifyNativeSha256 !== false,
        platform: deps?.platform ?? process.platform,
        ...(typeof deps?.lstatSync === 'function' ? { lstat: deps.lstatSync } : {}),
        ...(typeof deps?.readFileSync === 'function' ? { readFile: deps.readFileSync } : {}),
        ...(typeof deps?.readdirSync === 'function' ? { readdir: deps.readdirSync } : {}),
      });
    } catch (error) {
      return normalizeNativeManifestDiag({ ok: false, status: 'error', issues: [redactOneLine(error?.message ?? error, safeRedact, 80)] });
    }
  })();

  const glyphFontsPromise = (async () => {
    if (probes?.glyphFonts !== undefined || probes?.segoeIcons !== undefined) {
      try {
        const rawG = await resolveProbe(probes, 'glyphFonts', 'segoeIcons');
        return normalizeGlyphFontsDiag(rawG);
      } catch {
        return null;
      }
    }
    try {
      return inspectGlyphFonts({
        ...(Array.isArray(deps?.fontDirs) ? { fontDirs: deps.fontDirs } : {}),
        env,
        platform: deps?.platform ?? process.platform,
        ...(typeof deps?.lstatSync === 'function' ? { lstat: deps.lstatSync } : {}),
        ...(typeof deps?.readFontHeader === 'function' ? { readHeader: deps.readFontHeader } : {}),
      });
    } catch {
      return null;
    }
  })();

  const storageAclPromise = (async () => {
    if (probes?.storageAcl !== undefined || probes?.acl !== undefined) {
      try {
        const rawA = await resolveProbe(probes, 'storageAcl', 'acl');
        return normalizeStorageAclDiag(rawA, safeRedact);
      } catch (error) {
        return normalizeStorageAclDiag({ ok: false, status: 'error', issues: [{ target: 'root', reason: redactOneLine(error?.message ?? error, safeRedact, 80) }] }, safeRedact);
      }
    }
    if (typeof deps?.storageRoot === 'string' && deps.storageRoot.trim()) {
      try {
        return inspectStorageRootAcl({
          root: deps.storageRoot,
          ...(typeof deps?.lstatSync === 'function' ? { lstat: deps.lstatSync } : {}),
          ...(typeof deps?.readdirSync === 'function' ? { readdir: deps.readdirSync } : {}),
        });
      } catch (error) {
        return normalizeStorageAclDiag({ ok: false, status: 'error', issues: [{ target: 'root', reason: redactOneLine(error?.message ?? error, safeRedact, 80) }] }, safeRedact);
      }
    }
    return null;
  })();

  const extensionHostTopPromise = (async () => {
    if (probes?.extensionHost === undefined) return null;
    try {
      const rawH = typeof probes.extensionHost === 'function' ? await probes.extensionHost() : probes.extensionHost;
      return rawH && typeof rawH === 'object' && !Array.isArray(rawH) ? rawH : null;
    } catch {
      return null;
    }
  })();

  const [[raw1, raw2, raw3, raw4], wsl2, hibernation, nativeManifest, glyphFonts, storageAclTop, extensionHostTop] = await Promise.all([
    Promise.all([
      safeResolve('desktopBackend', 'desktop_backend'),
      safeResolve('extensionPipe', 'extension_pipe'),
      safeResolve('extensionConnection', 'extension_connection'),
      safeResolve('targetProbe', 'target_probe'),
    ]),
    wsl2Promise,
    hibernationPromise,
    nativeManifestPromise,
    glyphFontsPromise,
    storageAclPromise,
    extensionHostTopPromise,
  ]);

  let storageAcl = storageAclTop;
  if (!storageAcl) {
    const probeStorageRoot = raw2?.data?.storageRoot ?? raw1?.data?.storageRoot ?? null;
    if (typeof probeStorageRoot === 'string' && probeStorageRoot.trim()) {
      storageAcl = inspectStorageRootAcl({
        root: probeStorageRoot,
        ...(typeof deps?.lstatSync === 'function' ? { lstat: deps.lstatSync } : {}),
        ...(typeof deps?.readdirSync === 'function' ? { readdir: deps.readdirSync } : {}),
      });
    }
  }

  const layer1 = safeEval(1, 'desktop_backend', raw1, evaluateLayer1DesktopBackend, {
    locale: effectiveLocale,
    nativeManifest,
    glyphFonts,
  });
  const doctorNowMs = typeof now === 'function' ? Number(now()) : Number(now);
  const sharedContext = {
    vmMode: layer1?.facts?.vmMode === true || layer1?.facts?.desktopTarget === 'hyperv',
    desktopTarget: typeof layer1?.facts?.desktopTarget === 'string' ? layer1.facts.desktopTarget : 'quiet',
    inWsl: Boolean(wsl2?.applicable) || raw1?.data?.inWsl === true,
    locale: effectiveLocale,
    ...(Number.isFinite(doctorNowMs) ? { now: doctorNowMs } : {}),
    ...(storageAcl ? { storageAcl } : {}),
    ...(extensionHostTop ? { extensionHost: extensionHostTop } : {}),
  };
  const layer2 = safeEval(2, 'extension_pipe', raw2, evaluateLayer2ExtensionPipe, sharedContext);
  const effectiveStorageAcl = layer2?.facts?.storageAcl ?? layer1?.facts?.storageAcl ?? storageAcl ?? null;
  const effectiveNativeManifest = layer1?.facts?.nativeManifest ?? nativeManifest ?? null;
  const effectiveGlyphFonts = layer1?.facts?.glyphFonts ?? glyphFonts ?? null;
  const rawActiveTabs = Number.isSafeInteger(raw4?.data?.activeTabs) && raw4.data.activeTabs > 0
    ? raw4.data.activeTabs
    : 0;
  const hasActiveBrowserTask = Boolean(
    rawActiveTabs > 0
    || raw3?.data?.browserTaskActive === true
    || raw4?.data?.browserTaskActive === true
    || raw4?.data?.expectedActiveTab === true,
  );
  const browserEnabled =
    raw1?.data?.browserEnabled !== false
    && raw2?.data?.browserEnabled !== false
    && raw3?.data?.browserEnabled !== false
    && raw4?.data?.browserEnabled !== false;
  const extensionDisabled = layer2?.code === 'EXTENSION_DISABLED';
  const pipeHasIssue = Boolean(layer2 && (L2_BLOCKING_CODES.has(layer2.code) || L2_TRANSITIONAL_CODES.has(layer2.code)));
  const layer3Context = {
    ...sharedContext,
    hasActiveBrowserTask,
    pipeHasIssue,
    browserEnabled,
    extensionDisabled,
  };
  const layer3 = safeEval(3, 'extension_connection', raw3, evaluateLayer3ExtensionConnection, layer3Context);
  const layer4Context = {
    ...sharedContext,
    l3BrowserTaskActive: raw3?.data?.browserTaskActive === true,
  };
  const layer4 = safeEval(4, 'target_probe', raw4, evaluateLayer4TargetProbe, layer4Context);
  const layers = applyCrossLayerGuidance([layer1, layer2, layer3, layer4], { isEn });

  const summaryCounts = { ok: 0, warn: 0, error: 0 };
  for (const layer of layers) {
    if (layer.status === 'error') summaryCounts.error += 1;
    else if (layer.status === 'warn' && !isDoctorLayerHealthy(layer)) summaryCounts.warn += 1;
    else summaryCounts.ok += 1;
  }
  let overall = summaryCounts.error > 0 ? 'error' : (summaryCounts.warn > 0 ? 'warn' : 'ok');
  if (wsl2?.applicable) {
    if (wsl2.status === 'error') overall = 'error';
    else if (wsl2.status === 'warn' && !isDoctorLayerHealthy(wsl2) && overall === 'ok') overall = 'warn';
  }
  if (
    effectiveStorageAcl?.status === 'error' ||
    effectiveNativeManifest?.status === 'error' ||
    effectiveGlyphFonts?.status === 'error'
  ) {
    overall = 'error';
  }

  return {
    ok: true,
    healthy: overall === 'ok',
    locale: effectiveLocale,
    version: typeof version === 'string' && version.trim() ? redactOneLine(version, safeRedact, 48) : PLUGIN_VERSION,
    checkedAt: now(),
    cached: false,
    overall,
    summaryCounts,
    layers,
    wsl2,
    ...(effectiveNativeManifest ? { nativeManifest: effectiveNativeManifest } : {}),
    ...(effectiveGlyphFonts ? { glyphFonts: effectiveGlyphFonts } : {}),
    ...(effectiveStorageAcl ? { storageAcl: effectiveStorageAcl } : {}),
    fixActions: buildFixActionsContract(fixHandlers),
    ...(hibernation ? { hibernation } : {}),
  };
}

const ENGLISH_CODE_SUMMARIES = Object.freeze({
  OK: 'Healthy',
  ISOLATED_IN_VM: 'VM isolated desktop active; browser runs inside the VM',
  ISOLATED_IN_WSL2: 'Windows extension connection is not used in WSL2',
  SMART_APP_CONTROL_BLOCKED: 'Windows 11 Smart App Control blocked native helper/DLL',
  CONTROL_DIR_UNWRITABLE: 'Control directory unwritable or cleaned',
  STORAGE_REPARSE_POINT_DENIED: 'Data or extension storage contains a forbidden Windows ReparsePoint (junction/symlink)',
  STORAGE_ACL_DENIED: 'Data or extension storage failed NTFS private-folder ACL verification',
  STORAGE_ACL_CHECK_FAILED: 'Data or extension storage security verification did not complete',
  NATIVE_MANIFEST_INTEGRITY_ERROR: 'Native 4-DLL manifest integrity verification failed',
  SEGOE_ICONS_CORRUPT: 'SegoeIcons.ttf glyph font is corrupt or unreadable',
  SEGOE_ICONS_UNAVAILABLE: 'SegoeIcons.ttf glyph font is unavailable',
  BRIDGE_DISCONNECTED: 'Desktop control service not connected',
  NO_REGISTERED_TOOLS: 'No computer-use tools registered',
  CONTROLS_DISABLED: 'Desktop and browser controls off',
  NO_CONTROL_TOOLS: 'No control tools selected',
  BACKEND_UNHEALTHY: 'Desktop reading or screenshot check failed',
  UIPI_ELEVATED_WINDOWS: 'Administrator windows detected',
  BRIDGE_RECONNECTING: 'Desktop control service reconnecting',
  VM_NOT_CONFIGURED: 'VM isolation mode not configured (missing target or credentials)',
  WCU_HYPERV_DESKTOP_LOCKED: 'VM guest desktop is locked (cannot capture or send input)',
  EXTENSION_DISABLED: 'Browser extension disabled',
  PIPE_ACCESS_DENIED: 'Local connection access denied',
  NATIVE_HOST_POLICY_BLOCKED: 'Native Host blocked by OS security policy',
  NODE_HOST_FALLBACK_ACTIVE: 'Using fallback local extension helper',
  PIPE_SECRET_UNREADABLE: 'Local connection key unreadable',
  NATIVE_HOST_CONFIG_ERROR: 'Local connection config invalid or failed to start',
  PIPE_LISTENER_ERROR: 'Local extension connection failed to start',
  PIPE_IN_USE: 'Another DSH instance holds the extension connection',
  PIPE_STARTING: 'Local extension connection starting',
  PIPE_HANDSHAKE_WARN: 'Recent extension handshake failed',
  NATIVE_HOST_NOT_REGISTERED: 'Browser bridge host not registered (com.dsh.computer_use)',
  CUSTOM_PROFILE_UNREGISTERED: 'Custom/portable browser Native Host unregistered',
  CUSTOM_GECKO_EXT_UNSUPPORTED: 'Custom Gecko browser unsupported for automatic Native Host registration',
  EXT_DISABLED: 'Browser extension disabled in browser',
  EXT_NOT_INSTALLED: 'Browser extension not installed',
  EXT_VERSION_LEGACY: 'Browser extension connected on legacy version',
  CUSTOM_PROFILE_EXT_MISSING: 'Extension not enabled in custom browser profile',
  EXT_NOT_CONNECTED: 'Browser extension not connected',
  MANAGED_BROWSER_STALE: 'Dedicated browser connection stale (browser exited)',
  TARGET_PROBE_TIMEOUT: 'Tab status check timed out',
  PRIVACY_CURTAIN_ACTIVE: 'Privacy curtain active (awaiting manual takeover)',
  TARGET_PROTECTED_PAGE: 'Active tab is a browser-protected internal page',
  SIGNIN_POLICY_PENDING: 'Sign-in isolation policy applying',
  NO_ACTIVE_TAB: 'No active task tabs',
  PROBE_FAILED: 'Diagnostic probe threw an error',
});

const CODE_REMEDIATION_HINTS = Object.freeze({
  PIPE_ACCESS_DENIED: Object.freeze({
    zh: '确认浏览器和客户端都以同一个普通 Windows 用户运行',
    en: 'Check that the browser and client run under the same standard Windows account',
  }),
  WCU_HYPERV_DESKTOP_LOCKED: Object.freeze({
    zh: '在虚拟机窗口中解锁登录桌面后重新检查',
    en: 'Unlock the guest Windows desktop in the VM window and recheck',
  }),
  VM_NOT_CONFIGURED: Object.freeze({
    zh: '补全虚拟机目标并点击「配置连接」写入凭据，或切回少打扰模式',
    en: 'Configure VM target/credentials in settings or switch to low-disruption mode',
  }),
  UIPI_ELEVATED_WINDOWS: Object.freeze({
    zh: '目标窗口为管理员权限，请手动处理或用普通权限重开该程序',
    en: 'Target window runs as administrator; handle it manually or reopen the app as a standard user',
  }),
  PRIVACY_CURTAIN_ACTIVE: Object.freeze({
    zh: '人工接管完成后点击「我已完成，继续」解除隐私幕布',
    en: 'Complete manual takeover and click "I\'m done, continue" to lift the privacy curtain',
  }),
  TARGET_PROTECTED_PAGE: Object.freeze({
    zh: '切换到普通网页标签页（避开浏览器内部页）',
    en: 'Switch to a regular web page tab (avoid internal browser pages)',
  }),
  PIPE_IN_USE: Object.freeze({
    zh: '关闭冲突的旧 DSH 实例或等待多会话排队接管',
    en: 'Close conflicting DSH instance or wait for broker queue handoff',
  }),
  NATIVE_HOST_POLICY_BLOCKED: Object.freeze({
    zh: '检查 Windows 11 智能应用控制（Smart App Control）或点击修复切换 Node 备用宿主',
    en: 'Check Windows 11 Smart App Control or run repair to fall back to the Node host',
  }),
  SMART_APP_CONTROL_BLOCKED: Object.freeze({
    zh: '检查 Windows 11「智能应用控制」拦截记录或改用已签名发行版',
    en: 'Check Windows 11 Smart App Control logs or install a signed release build',
  }),
  STORAGE_REPARSE_POINT_DENIED: Object.freeze({
    zh: '将数据目录移至非联接/非符号链接的私有 NTFS 目录（移除 ReparsePoint，见 [WCU-ACL]）',
    en: 'Move DSH data to a private non-ReparsePoint NTFS folder (remove junction/symlink; see [WCU-ACL])',
  }),
  STORAGE_ACL_DENIED: Object.freeze({
    zh: '收紧数据目录 NTFS 权限为仅当前用户与管理员可读写（见 [WCU-ACL]）',
    en: 'Restrict DSH data folder NTFS ACLs to current user and Administrators only (see [WCU-ACL])',
  }),
  STORAGE_ACL_CHECK_FAILED: Object.freeze({
    zh: '存储安全校验未完成（未确认权限违规），请点击「修复本地连接配置」或重新打开客户端后刷新',
    en: 'Storage security verification did not complete (ACL violation not confirmed); repair local connection config or reopen client and refresh',
  }),
  NATIVE_MANIFEST_INTEGRITY_ERROR: Object.freeze({
    zh: '重新安装插件或重建 scripts/native 4-DLL 清单后重启桥接',
    en: 'Reinstall plugin or rebuild scripts/native 4-DLL manifest and restart bridge',
  }),
  SEGOE_ICONS_CORRUPT: Object.freeze({
    zh: '修复 Windows SegoeIcons.ttf 系统字体或确认 segmdl2.ttf 可用',
    en: 'Repair Windows SegoeIcons.ttf system font or verify segmdl2.ttf availability',
  }),
  WSL2_NAT_NETWORKING: Object.freeze({
    zh: '在 .wslconfig 启用 networkingMode=mirrored 并执行 wsl --shutdown',
    en: 'Enable networkingMode=mirrored in .wslconfig and run wsl --shutdown',
  }),
  WSL2_NETWORKING_UNKNOWN: Object.freeze({
    zh: '在 .wslconfig 配置 networkingMode=mirrored 并重启 WSL2',
    en: 'Set networkingMode=mirrored in .wslconfig and restart WSL2',
  }),
  WSL2_WSLG_UNAVAILABLE: Object.freeze({
    zh: '检查 WSLg DISPLAY/WAYLAND_DISPLAY 或改用无头模式',
    en: 'Verify WSLg DISPLAY/WAYLAND_DISPLAY or switch to headless mode',
  }),
});

// Pure synchronous 1-second redacted troubleshooting summary generator (8-12 lines).
// Guaranteed zero local user paths, zero raw secrets/tokens/JWTs, and zero page plaintext.
export function buildQuickTroubleshootSummary(
  report,
  { locale = 'zh', version, osInfo, redact, secrets = [] } = {},
) {
  const isEn = /^en\b/i.test(String(locale ?? 'zh'));
  const baseSecretRedactor = makeRedactor({ secrets: Array.isArray(secrets) ? secrets : [] });
  const safeRedact = createDoctorRedactor((text) => {
    const first = typeof redact === 'function' ? String(redact(text) ?? '') : text;
    return baseSecretRedactor(first);
  });
  const clean = (val, maxLen = 100) => redactOneLine(val, safeRedact, maxLen);

  const safeReport = report && typeof report === 'object' ? report : {};
  const layers = Array.isArray(safeReport.layers) ? safeReport.layers : [];
  const layerByIdx = (idx, fallbackId) => {
    const found = layers.find((l) => l && (l.index === idx || l.id === fallbackId));
    if (found && typeof found === 'object') return found;
    return { index: idx, id: fallbackId, status: 'warn', code: 'UNKNOWN', summary: isEn ? 'Unavailable' : '未采集', facts: {} };
  };

  const l1 = layerByIdx(1, 'desktop_backend');
  const l2 = layerByIdx(2, 'extension_pipe');
  const l3 = layerByIdx(3, 'extension_connection');
  const l4 = layerByIdx(4, 'target_probe');
  const fourLayers = [l1, l2, l3, l4];

  const verRaw = version ?? safeReport.version ?? safeReport.meta?.version ?? PLUGIN_VERSION;
  const verClean = clean(verRaw, 32) || PLUGIN_VERSION;

  const overallRaw = typeof safeReport.overall === 'string' ? safeReport.overall.toLowerCase() : 'warn';
  const overallTag = overallRaw === 'ok'
    ? (isEn ? 'OK' : '正常')
    : (overallRaw === 'error' ? (isEn ? 'ERROR' : '异常') : (isEn ? 'WARN' : '警告'));

  const wsl2 = safeReport.wsl2 && typeof safeReport.wsl2 === 'object' ? safeReport.wsl2 : null;
  const wslApplicable = Boolean(wsl2?.applicable);
  const wslPlatform = typeof wsl2?.facts?.platform === 'string' ? wsl2.facts.platform : process.platform;
  const arch = typeof safeReport.arch === 'string' ? safeReport.arch : process.arch;

  let osLabel;
  if (typeof osInfo === 'string' && osInfo.trim()) {
    osLabel = clean(osInfo, 64);
  } else if (typeof safeReport.os === 'string' && safeReport.os.trim()) {
    osLabel = clean(safeReport.os, 64);
  } else if (wslApplicable) {
    const distro = clean(wsl2?.facts?.distro || 'WSL2', 32);
    osLabel = `Linux (${distro}, ${arch})`;
  } else if (wslPlatform === 'win32') {
    const rel = process.platform === 'win32' ? os.release() : '';
    osLabel = rel ? `Windows ${rel} (${arch})` : `Windows (${arch})`;
  } else {
    osLabel = `${clean(wslPlatform, 24)} (${arch})`;
  }

  const wslLabel = wslApplicable
    ? `${clean(wsl2?.facts?.networkingMode || 'unknown', 16)}/${wsl2?.facts?.wslg?.ok ? 'WSLg-OK' : 'WSLg-Off'}`
    : (isEn ? 'N/A' : '否');

  const l1Facts = l1.facts && typeof l1.facts === 'object' ? l1.facts : {};
  const vmMode = l1Facts.vmMode === true || l1Facts.desktopTarget === 'hyperv';
  const desktopTarget = clean(l1Facts.desktopTarget || 'quiet', 24);
  const modeLabel = vmMode
    ? `vm(${clean(l1Facts.vmBackend || 'hyperv', 16)})`
    : desktopTarget;
  const elevated = l1Facts.elevated === true || l1Facts.privilege === 'admin';
  const privLabel = isEn
    ? (elevated ? 'admin' : 'standard')
    : (elevated ? '管理员' : '标准');

  const counts = safeReport.summaryCounts && typeof safeReport.summaryCounts === 'object'
    ? {
      ok: Number.isSafeInteger(safeReport.summaryCounts.ok) ? safeReport.summaryCounts.ok : 0,
      warn: Number.isSafeInteger(safeReport.summaryCounts.warn) ? safeReport.summaryCounts.warn : 0,
      error: Number.isSafeInteger(safeReport.summaryCounts.error) ? safeReport.summaryCounts.error : 0,
    }
    : {
      ok: fourLayers.filter((l) => isDoctorLayerHealthy(l)).length,
      warn: fourLayers.filter((l) => l.status !== 'error' && !isDoctorLayerHealthy(l)).length,
      error: fourLayers.filter((l) => l.status === 'error').length,
    };

  const checkedTime = Number.isFinite(safeReport.checkedAt)
    ? new Date(safeReport.checkedAt).toISOString()
    : (typeof safeReport.checkedAt === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(safeReport.checkedAt)
      ? clean(safeReport.checkedAt, 32)
      : 'n/a');

  const statusTag = (layerOrStatus) => {
    if (layerOrStatus && typeof layerOrStatus === 'object') {
      if (layerOrStatus.status === 'error') return 'ERR';
      if (isDoctorLayerHealthy(layerOrStatus)) return 'OK';
      return 'WARN';
    }
    if (layerOrStatus === 'ok' || layerOrStatus === 'info') return 'OK';
    if (layerOrStatus === 'error') return 'ERR';
    return 'WARN';
  };
  const safeCode = (code) => {
    const s = typeof code === 'string' ? code.trim() : '';
    return s && SAFE_CODE_RE.test(s) ? s : 'UNKNOWN';
  };
  const layerSummaryText = (layer) => {
    const code = safeCode(layer.code);
    if (isEn) return clean(ENGLISH_CODE_SUMMARIES[code] || layer.summary || code, 88);
    return clean(layer.summary || code, 88);
  };

  const keyCodes = [];
  for (const layer of fourLayers) {
    const code = safeCode(layer.code);
    if ((layer.status === 'error' || !isDoctorLayerHealthy(layer)) && code !== 'OK' && !keyCodes.includes(code)) keyCodes.push(code);
  }
  if (wslApplicable && (wsl2.status === 'error' || !isDoctorLayerHealthy(wsl2))) {
    const wCode = safeCode(wsl2.code);
    if (!keyCodes.includes(wCode)) keyCodes.push(wCode);
  }

  const lastIntercept = l1Facts.lastInterception && typeof l1Facts.lastInterception === 'object'
    ? sanitizeInterception(l1Facts.lastInterception, safeRedact)
    : null;
  const interceptNote = lastIntercept
    ? (isEn
      ? ` | Last Intercept: ${lastIntercept.code || 'INTERCEPTED'}${lastIntercept.channel ? `(${lastIntercept.channel})` : ''}`
      : ` | 最近拦截：${lastIntercept.code || 'INTERCEPTED'}${lastIntercept.channel ? `(${lastIntercept.channel})` : ''}`)
    : '';

  const actions = [];
  const pushAction = (text) => {
    const c = clean(text, 84);
    if (c && !actions.includes(c)) actions.push(c);
  };
  for (const layer of fourLayers) {
    if (layer.status !== 'error' && isDoctorLayerHealthy(layer)) continue;
    const actionKey = typeof layer.fix?.action === 'string' ? layer.fix.action : null;
    if (actionKey && DOCTOR_FIX_ACTION_META[actionKey]) {
      const meta = DOCTOR_FIX_ACTION_META[actionKey];
      pushAction(isEn ? `${actionKey} (${meta.summaryEn})` : `${actionKey}（${meta.summary}）`);
    } else {
      const code = safeCode(layer.code);
      if (CODE_REMEDIATION_HINTS[code]) {
        pushAction(isEn ? CODE_REMEDIATION_HINTS[code].en : CODE_REMEDIATION_HINTS[code].zh);
      }
    }
  }
  if (wslApplicable && wsl2.status !== 'ok') {
    const wCode = safeCode(wsl2.code);
    if (CODE_REMEDIATION_HINTS[wCode]) {
      pushAction(isEn ? CODE_REMEDIATION_HINTS[wCode].en : CODE_REMEDIATION_HINTS[wCode].zh);
    }
  }
  const actionsText = actions.length > 0
    ? actions.slice(0, 3).join(isEn ? '; ' : '；')
    : overallRaw === 'ok' && counts.error === 0 && counts.warn === 0
      ? (isEn ? 'All layers healthy. No action required.' : '全部通道正常，无需修复')
      : (isEn ? 'Review the affected checks in Service status.' : '请查看服务状态中未通过的项目');

  const lines = isEn
    ? [
      `### Computer Use Win Troubleshoot Summary (v${verClean} · Overall: ${overallTag})`,
      `- Env: ${osLabel} · WSL2=${wslLabel} · Mode=${modeLabel} · Privilege=${privLabel}`,
      `- Checked: ${checkedTime} · OK ${counts.ok} / Warn ${counts.warn} / Error ${counts.error}`,
      `- L1 Desktop service & permissions: [${statusTag(l1)}] ${safeCode(l1.code)} — ${layerSummaryText(l1)}`,
      `- L2 Local extension connection: [${statusTag(l2)}] ${safeCode(l2.code)} — ${layerSummaryText(l2)}`,
      `- L3 Browser extension connection: [${statusTag(l3)}] ${safeCode(l3.code)} — ${layerSummaryText(l3)}`,
      `- L4 Tab status: [${statusTag(l4)}] ${safeCode(l4.code)} — ${layerSummaryText(l4)}`,
      `- Key Codes: ${keyCodes.length ? keyCodes.join(', ') : 'NONE'}${interceptNote}`,
      `- Suggested Actions: ${actionsText}`,
    ]
    : [
      `### Computer Use Win 排障摘要（v${verClean} · 总体：${overallTag}）`,
      `- 环境：${osLabel} · WSL2=${wslLabel} · 模式=${modeLabel} · 权限=${privLabel}`,
      `- 诊断：${checkedTime} · 正常 ${counts.ok} / 警告 ${counts.warn} / 异常 ${counts.error}`,
      `- L1 桌面服务与权限：[${statusTag(l1)}] ${safeCode(l1.code)} — ${layerSummaryText(l1)}`,
      `- L2 扩展本地连接：[${statusTag(l2)}] ${safeCode(l2.code)} — ${layerSummaryText(l2)}`,
      `- L3 浏览器扩展连接：[${statusTag(l3)}] ${safeCode(l3.code)} — ${layerSummaryText(l3)}`,
      `- L4 标签页状态：[${statusTag(l4)}] ${safeCode(l4.code)} — ${layerSummaryText(l4)}`,
      `- 关键错误码：${keyCodes.length ? keyCodes.join(', ') : '无'}${interceptNote}`,
      `- 建议动作：${actionsText}`,
    ];

  if (wslApplicable) {
    const wCode = safeCode(wsl2.code);
    const wNet = clean(wsl2?.facts?.networkingMode || 'unknown', 16);
    const wG = wsl2?.facts?.wslg?.ok ? 'ok' : 'unavailable';
    const wWinB = clean(wsl2?.facts?.windowsBrowserApp || 'none', 16);
    lines.push(
      isEn
        ? `- WSL2: [${statusTag(wsl2.status)}] ${wCode} (networking=${wNet}, wslg=${wG}, winBrowser=${wWinB})`
        : `- WSL2 专项：[${statusTag(wsl2.status)}] ${wCode}（networking=${wNet}, wslg=${wG}, winBrowser=${wWinB}）`,
    );
  }
  if (vmMode) {
    const vmBe = clean(l1Facts.vmBackend || 'hyperv', 16);
    const vmCfg = l1Facts.vmConfigured === true ? (isEn ? 'yes' : '已配置') : (isEn ? 'no' : '未配置');
    const vmTgt = l1Facts.hasVmTarget === true
      ? (isEn ? 'set' : '已填写')
      : (vmBe === 'wsb' ? (isEn ? 'n/a' : '无需') : (isEn ? 'missing' : '缺失'));
    const vmLock = l1Facts.guestLocked === true ? (isEn ? 'LOCKED' : '已锁屏') : (isEn ? 'unlocked' : '正常');
    lines.push(
      isEn
        ? `- VM Isolation: backend=${vmBe} · configured=${vmCfg} · target=${vmTgt} · guest=${vmLock}`
        : `- VM 隔离：backend=${vmBe} · 配置=${vmCfg} · 目标=${vmTgt} · 客机桌面=${vmLock}`,
    );
  }

  lines.push(
    isEn
      ? '- Privacy: Redacted automatically (no local user paths, credentials, tokens, or page text)'
      : '- 隐私说明：已自动脱敏（不含本地用户名路径、凭据、Token 或页面原文）',
  );

  // Enforce strict 8-12 line invariant and final per-line redaction pass.
  return lines.slice(0, 12).map((line) => redactOneLine(line, safeRedact, 220)).join('\n');
}

export function createDoctorHttpHandler({
  probes = {},
  fixHandlers = {},
  trustedRequest,
  trustTransport = false,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  now = Date.now,
  env = process.env,
  deps = {},
  locale,
  getLocale,
} = {}) {
  const isTrusted = typeof trustedRequest === 'function'
    ? trustedRequest
    : (req) => isTrustedLocalExperienceRequest(req, { trustTransport });

  const cachedByLocale = new Map();
  const inFlightByLocale = new Map();
  let cacheEpoch = 0;

  const resolveRequestLocale = (request, parsedUrl) => {
    const queryLocale = parsedUrl.searchParams.get('locale');
    if (typeof queryLocale === 'string' && queryLocale.trim()) {
      return normalizeDoctorLocale(queryLocale);
    }
    if (typeof getLocale === 'function') {
      try {
        const hostLocale = getLocale(request);
        if (typeof hostLocale === 'string' && hostLocale.trim()) return normalizeDoctorLocale(hostLocale);
      } catch { /* fall back */ }
    }
    if (typeof locale === 'string' && locale.trim()) {
      return normalizeDoctorLocale(locale);
    }
    const acceptLang = request?.headers?.['accept-language'];
    if (typeof acceptLang === 'string' && /^en\b/i.test(acceptLang.trim())) {
      return 'en';
    }
    return 'zh';
  };

  const clearCache = () => {
    cacheEpoch += 1;
    cachedByLocale.clear();
    inFlightByLocale.clear();
  };

  const runFreshReport = async ({ effectiveLocale, fresh = false }) => {
    const epoch = cacheEpoch;
    const report = await runFourLayerDoctor(probes, {
      now,
      env,
      deps: fresh ? { ...deps, noCache: true, fresh: true } : deps,
      fixHandlers,
      locale: effectiveLocale,
    });
    if (cacheEpoch === epoch) {
      cachedByLocale.set(effectiveLocale, { report, at: now() });
    }
    return report;
  };

  const httpHandler = async (request, response) => {
    const sendJson = (status, body, extraHeaders = {}) => {
      response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...extraHeaders,
      });
      response.end(JSON.stringify(body));
    };

    if (!isTrusted(request)) {
      return sendJson(403, { ok: false, error: 'FORBIDDEN' });
    }

    const method = String(request?.method ?? '').toUpperCase();
    const parsedUrl = new URL(request?.url || DOCTOR_ROUTE, 'http://127.0.0.1');
    const effectiveLocale = resolveRequestLocale(request, parsedUrl);

    // GET /api/doctor is strictly read-only: NEVER invokes fixHandlers.
    if (method === 'GET') {
      const fresh = parsedUrl.searchParams.get('fresh') === '1';
      const ts = now();
      const cached = cachedByLocale.get(effectiveLocale);
      if (!fresh && cached && cacheTtlMs > 0 && (ts - cached.at) < cacheTtlMs) {
        return sendJson(200, { ...cached.report, cached: true });
      }
      if (!fresh && inFlightByLocale.has(effectiveLocale)) {
        const report = await inFlightByLocale.get(effectiveLocale);
        return sendJson(200, report);
      }
      const epoch = cacheEpoch;
      const runPromise = runFourLayerDoctor(probes, {
        now,
        env,
        deps: fresh ? { ...deps, noCache: true, fresh: true } : deps,
        fixHandlers,
        locale: effectiveLocale,
      }).then((report) => {
        if (cacheEpoch === epoch) {
          cachedByLocale.set(effectiveLocale, { report, at: ts });
        }
        return report;
      });
      if (!fresh) {
        inFlightByLocale.set(effectiveLocale, runPromise);
      }
      try {
        const report = await runPromise;
        return sendJson(200, report);
      } finally {
        if (inFlightByLocale.get(effectiveLocale) === runPromise) {
          inFlightByLocale.delete(effectiveLocale);
        }
      }
    }

    // POST /api/doctor ONLY executes explicit op:'fix' + whitelisted action.
    if (method === 'POST') {
      const parsed = await readJsonBody(request, MAX_BODY_BYTES);
      if (!parsed.ok) return sendJson(parsed.status, { ok: false, error: parsed.error });
      const body = parsed.body;
      if (!exactKeys(body, ALLOWED_POST_KEYS)) {
        return sendJson(400, { ok: false, error: 'INVALID_BODY' });
      }
      if (body.op !== 'fix') {
        return sendJson(400, { ok: false, error: 'UNSUPPORTED_OP' });
      }
      if (typeof body.action !== 'string' || !DOCTOR_FIX_ACTIONS.includes(body.action)) {
        return sendJson(400, { ok: false, error: 'DISALLOWED_FIX_ACTION' });
      }
      const expectedLayer = FIX_ACTION_LAYERS[body.action];
      if (body.layer !== undefined) {
        if (!Number.isSafeInteger(body.layer) || body.layer < 1 || body.layer > 4 || body.layer !== expectedLayer) {
          return sendJson(400, { ok: false, error: 'INVALID_LAYER' });
        }
      }
      if (body.browserId !== undefined && (typeof body.browserId !== 'string' || !SAFE_BROWSER_ID.test(body.browserId))) {
        return sendJson(400, { ok: false, error: 'INVALID_BROWSER_ID' });
      }

      const actionMeta = buildFixActionsContract(fixHandlers)[body.action];
      const handler = fixHandlers && typeof fixHandlers[body.action] === 'function'
        ? fixHandlers[body.action]
        : null;
      if (!handler) {
        if (actionMeta.degradedFallback === 'probe_refresh') {
          clearCache();
          const freshReport = await runFreshReport({ effectiveLocale, fresh: false });
          return sendJson(200, {
            ...freshReport,
            ok: true,
            fixed: false,
            degraded: true,
            probed: true,
            action: body.action,
            layer: expectedLayer,
            fixAction: actionMeta,
            message: actionMeta.fallbackHint,
            messageEn: actionMeta.fallbackHintEn,
            guidance: actionMeta.fallbackHint,
            guidanceEn: actionMeta.fallbackHintEn,
            fixResult: {
              ok: true,
              degraded: true,
              mode: 'probe_refresh',
              message: actionMeta.fallbackHint,
              messageEn: actionMeta.fallbackHintEn,
            },
          });
        }
        if (actionMeta.degradedFallback === 'client_ui') {
          const cached = cachedByLocale.get(effectiveLocale);
          const latestReport = cached?.report ?? await runFreshReport({ effectiveLocale, fresh: false });
          return sendJson(200, {
            ...latestReport,
            ok: true,
            fixed: false,
            degraded: true,
            clientActionRequired: true,
            action: body.action,
            layer: expectedLayer,
            fixAction: actionMeta,
            message: actionMeta.fallbackHint,
            messageEn: actionMeta.fallbackHintEn,
            guidance: actionMeta.fallbackHint,
            guidanceEn: actionMeta.fallbackHintEn,
            fixResult: {
              ok: true,
              degraded: true,
              mode: 'client_ui',
              clientActionRequired: true,
              message: actionMeta.fallbackHint,
              messageEn: actionMeta.fallbackHintEn,
            },
          });
        }
        return sendJson(501, {
          ok: false,
          fixed: false,
          degraded: true,
          error: 'FIX_HANDLER_UNAVAILABLE',
          action: body.action,
          layer: expectedLayer,
          fixAction: actionMeta,
          message: actionMeta.fallbackHint,
          messageEn: actionMeta.fallbackHintEn,
          guidance: actionMeta.fallbackHint,
          guidanceEn: actionMeta.fallbackHintEn,
          nextSteps: actionMeta.manualSteps,
          nextStepsEn: actionMeta.manualStepsEn,
        });
      }

      if (actionMeta?.requiresConfirm && body.confirmed !== true) {
        return sendJson(400, {
          ok: false,
          fixed: false,
          error: 'CONFIRMATION_REQUIRED',
          action: body.action,
          layer: expectedLayer,
          message: '请先明确确认后，再执行该敏感修复操作。',
          messageEn: 'Explicit confirmation is required before running this action.',
        });
      }

      try {
        const fixResult = await handler({
          action: body.action,
          layer: expectedLayer,
          ...(body.browserId ? { browserId: body.browserId } : {}),
          confirmed: Boolean(body?.confirmed === true),
        });
        clearCache();
        const freshReport = await runFreshReport({ effectiveLocale, fresh: true });
        const fixSucceeded = !(fixResult && typeof fixResult === 'object' && fixResult.ok === false);
        if (!fixSucceeded) {
          const redactor = createDoctorRedactor();
          const failureMessage = typeof fixResult.message === 'string' && fixResult.message.trim()
            ? redactOneLine(fixResult.message, redactor, 240)
            : actionMeta.fallbackHint;
          const failureMessageEn = typeof fixResult.messageEn === 'string' && fixResult.messageEn.trim()
            ? redactOneLine(fixResult.messageEn, redactor, 240)
            : actionMeta.fallbackHintEn;
          const failureError = typeof fixResult.error === 'string' && SAFE_CODE_RE.test(fixResult.error)
            ? fixResult.error
            : 'FIX_FAILED';
          return sendJson(200, {
            ...freshReport,
            ok: false,
            fixed: false,
            degraded: false,
            error: failureError,
            action: body.action,
            layer: expectedLayer,
            fixAction: actionMeta,
            message: failureMessage,
            messageEn: failureMessageEn,
            guidance: failureMessage,
            guidanceEn: failureMessageEn,
            nextSteps: actionMeta.manualSteps,
            nextStepsEn: actionMeta.manualStepsEn,
            fixResult,
          });
        }
        return sendJson(200, {
          ...freshReport,
          fixed: true,
          degraded: false,
          action: body.action,
          layer: expectedLayer,
          fixAction: actionMeta,
          fixResult: fixResult ?? null,
        });
      } catch (error) {
        return sendJson(500, {
          ok: false,
          fixed: false,
          degraded: false,
          error: 'FIX_EXECUTION_FAILED',
          action: body.action,
          layer: expectedLayer,
          fixAction: actionMeta,
          detail: redactOneLine(error?.message ?? error, createDoctorRedactor(), 200),
        });
      }
    }

    return sendJson(405, { ok: false, error: 'METHOD_NOT_ALLOWED' }, { allow: 'GET, POST' });
  };
  httpHandler.invalidateCache = clearCache;
  return httpHandler;
}
