// Problem reports. "Report a problem" on the settings page writes one plain
// text file to the user's Downloads folder: the environment, the plugin's
// self-test, its recent computer-use calls and its lines from the DSH log. It
// then opens the Downloads folder and GitHub's new-issue page, and the user
// drags the file there. Nothing leaves this computer unless the user attaches
// it. Local paths, the user name and the computer name are replaced, typed
// text is kept as its length only, and no screenshot is added.
// Patterns: DSH Desktop's own diagnostics export (logs plus system facts in one
// archive), dshmarket's home-path redaction, VS Code's issue reporter and
// electron-util's debugInfo + openNewGitHubIssue (the material attached to a
// new issue).
import { execFile, spawn } from 'node:child_process';
import { fstatSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, openSync, readSync, closeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SETTINGS_SCHEMA, STOP_SHORTCUT_PATTERN } from './settings-schema.mjs';
import { SENSITIVE_FIELD, describeArgs, makeRedactor } from './redact-core.mjs';
import { STORAGE_CHECK_ERROR_CODES, parseSanitizedAclRuleHint, sanitizeAclRuleHint } from './acl-hint.mjs';

export { describeArgs, makeRedactor, parseSanitizedAclRuleHint, sanitizeAclRuleHint };

export const ISSUE_URL = 'https://github.com/Yu-tao-Li/dsh-computer-use-win/issues/new';
export const DIAGNOSTICS_ROUTE = '/dsh-computer-use-win/api/diagnostics';
const CALL_LIMIT = 30;
const LOG_LINE_LIMIT = 200;
const LOG_TAIL_BYTES = 2 * 1024 * 1024;
const PLUGIN_MARKERS = ['windows-computer-use', 'dsh-computer-use-win', 'wincu', 'WCU_'];
// DSH 0.2 (DeepSeek Harness) writes one crash report per fatal Desktop failure
// to its logs folder, named in this exact syntax, and keeps the newest ten.
const CRASH_REPORT_NAME = /^crash-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-(?:host|web-boot|renderer|main)\.log$/;
const CRASH_REPORT_LIMIT = 3, CRASH_SECTION_LINES = 8, CRASH_PLUGIN_LINES = 10, CRASH_READ_BYTES = 1024 * 1024;
const CRASH_LINE_CHARS = 400, CRASH_REPORT_CHARS = 6000;
const CRASH_HEADER_SOURCE = /^(?:host|web-boot|renderer|main)$/i;
const CRASH_HEADER_PHASE = /^[A-Za-z0-9._-]{1,64}$/;
const CRASH_HEADER_APP = /^[\x20-\x7e]{1,120}$/;
const EXT_DIAG_READ_BYTES = 32 * 1024;
const EXT_DIAG_LOG_LIMIT = 15;
const EXT_ACTIVE_FAILURE_MS = 5 * 60 * 1000;
const EXT_ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const EXT_ERROR_CODES = new Set([
  'EACCES', 'EPERM', 'ENOENT', 'EISDIR', 'EBUSY', 'EPIPE',
  'ECONNRESET', 'ETIMEDOUT', 'EADDRINUSE', 'EINVAL', 'EIO', 'EOF',
  ...STORAGE_CHECK_ERROR_CODES,
]);
const EXT_VERSION = /^\d+(?:\.\d+){0,3}$/;
const EXT_BROWSERS = new Set(['chrome', 'edge', 'brave', 'chromium', 'firefox']);
const EXT_HOST_SLOTS = [...EXT_BROWSERS, 'unknown'];
const EXT_HOST_KINDS = new Set(['exe', 'node']);
const EXT_HOST_STATES = new Set(['connected', 'waiting']);
const EXT_HOST_STAGES = new Set(['config', 'connect', 'secret', 'handshake', 'runtime', 'connected']);
const EXT_HOST_REASONS = new Set([
  'config_unreadable', 'waiting_for_dsh', 'access_denied', 'secret_unreadable',
  'extension_hello_timeout', 'challenge_invalid', 'auth_denied', 'server_auth_failed',
  'disconnected', 'io_error',
]);
const EXT_LISTENER_STATES = new Set(['starting', 'listening', 'connected', 'retrying', 'error']);
const EXT_LISTENER_ROLES = new Set(['primary', 'secondary']);
const EXT_LISTENER_REASONS = new Set(['storage_untrusted', 'storage_reparse_point', 'storage_check_failed']);
const EXT_PIPE_ACL_STATUSES = new Set(['updated', 'already_allowed', 'already_standard', 'degraded']);
const EXT_PIPE_ACL_CODE_RE = /^[a-z_]+(?::\d{1,5})?$/;
const EXT_HANDSHAKE_REASONS = new Set(['hello_timeout', 'hello_invalid', 'secret_unreadable', 'auth_denied', 'policy_unsupported']);
const EXT_NATIVE_HOST_ISSUES = new Set(['policy-blocked', 'launch-failed', 'acl-failed', 'reparse-point', 'acl-check-failed']);
export const DESKTOP_VERSION_PATTERN = /^\d+(?:\.\d+){1,3}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const stripControl = text => String(text ?? '').replace(/\x1b(?:\[[0-9;?]*[ -/]*[@-~])?/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');

const desktopCall = name => /^(?:mcp__wincu__)?windows_computer_use_[a-z_]+$/.test(String(name ?? ''));
const shortName = name => String(name ?? '').replace(/^(?:mcp__wincu__)?windows_computer_use_/, '');
const clip = (text, max) => text.length > max ? text.slice(0, max - 1) + '…' : text;

function redactDiagnosticValue(value, redact) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(item => redactDiagnosticValue(item, redact));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    redact(key), SENSITIVE_FIELD.test(key) ? '<secret>' : redactDiagnosticValue(item, redact),
  ]));
  return value;
}

function errorText(result) {
  const text = Array.isArray(result?.content) ? result.content.filter(part => part?.type === 'text').map(part => part.text).join('\n') : '';
  return text || String(result?.error?.message ?? '');
}

function handoffCallSummary(result, redact) {
  const raw = errorText(result);
  if (!raw || raw[0] !== '{') return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  if (parsed.handoffSuspend !== true && !(parsed.ok === false && (parsed.sourceCode || parsed.code))) return null;
  const code = typeof parsed.sourceCode === 'string' && parsed.sourceCode
    ? parsed.sourceCode
    : (typeof parsed.code === 'string' && parsed.code ? parsed.code : 'WORKFLOW_HANDOFF_REQUIRED');
  const reason = typeof parsed.handoff?.reason === 'string' && parsed.handoff.reason
    ? parsed.handoff.reason
    : (typeof parsed.v7?.reason === 'string' && parsed.v7.reason ? parsed.v7.reason : '');
  const trigger = typeof parsed.v7?.details?.trigger === 'string' && parsed.v7.details.trigger
    ? parsed.v7.details.trigger
    : '';
  const parts = [code];
  if (reason) parts.push(`reason=${reason}`);
  if (trigger) parts.push(trigger);
  return clip(redact(`handoff: ${parts.join(' ')}`), 400);
}

// The last computer-use calls in this DSH run, in memory only.
export function installCallLog(ctx, { limit = CALL_LIMIT, redact = makeRedactor() } = {}) {
  const calls = [];
  ctx.on('tools/execute', async (exec, next) => {
    if (!desktopCall(exec?.name)) return next();
    const started = Date.now();
    const entry = { at: new Date(started).toISOString(), tool: shortName(exec.name), args: describeArgs(exec.arguments, redact) };
    const finish = patch => {
      Object.assign(entry, { ms: Date.now() - started }, patch);
      calls.push(entry);
      if (calls.length > limit) calls.splice(0, calls.length - limit);
    };
    try {
      const result = await next();
      if (result?.isError) {
        finish({ ok: false, error: clip(redact(errorText(result)), 400) });
      } else {
        const handoffError = handoffCallSummary(result, redact);
        finish(handoffError ? { ok: false, error: handoffError } : { ok: true });
      }
      return result;
    } catch (error) {
      finish({ ok: false, error: clip(redact(String(error?.message ?? error)), 400) });
      throw error;
    }
  }, { global: true });
  return { list: () => calls.map(call => ({ ...call })) };
}

const runFile = (file, args, { timeout = 15000, env } = {}) => new Promise(resolve => {
  execFile(file, args, { windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', ...(env ? { env } : {}) },
    (error, stdout, stderr) => resolve({ error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }));
});
const windowsDir = () => process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
const powershellPath = () => path.join(windowsDir(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

// Facts only Windows knows: where Downloads really is (users move it), the
// Windows release, the screens and the browsers. Base64 keeps non-ASCII paths
// intact whatever the console code page.
const SYSTEM_SCRIPT = `
$ErrorActionPreference='SilentlyContinue'
# Per-monitor DPI aware first, so screens report physical pixels and the real DPI.
try{Add-Type -Namespace WcuDiag -Name Dpi -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(System.IntPtr v);';[void][WcuDiag.Dpi]::SetProcessDpiAwarenessContext([IntPtr](-4))}catch{}
$o=[ordered]@{}
try{$o.downloads=(New-Object -ComObject Shell.Application).NameSpace('shell:Downloads').Self.Path}catch{}
$cv=Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion'
$o.windows=[ordered]@{product=$cv.ProductName;display=$cv.DisplayVersion;build=$cv.CurrentBuild;ubr=$cv.UBR;edition=$cv.EditionID}
$o.powershell=$PSVersionTable.PSVersion.ToString()
$o.pwsh=[bool](Get-Command pwsh -ErrorAction SilentlyContinue)
# DSH Desktop 0.1 runs as "DSH Desktop"; DeepSeek Harness 0.2 has versions such as 0.2.2-rc.5 or 0.2.3-alpha.4.
try{$o.desktopVersions=@(Get-Process -Name 'DSH Desktop','DeepSeek Harness' | ForEach-Object {$_.FileVersion} | Where-Object {$_ -match '^\\d+(\\.\\d+){1,3}(-[0-9A-Za-z.-]+)?(\\+[0-9A-Za-z.-]+)?$'} | Sort-Object -Unique)}catch{}
try{Add-Type -AssemblyName System.Windows.Forms,System.Drawing;$g=[System.Drawing.Graphics]::FromHwnd([IntPtr]::Zero);$o.systemDpi=[int]$g.DpiX;$g.Dispose();$o.screens=@([System.Windows.Forms.Screen]::AllScreens|ForEach-Object{[ordered]@{primary=$_.Primary;bounds="$($_.Bounds.Width)x$($_.Bounds.Height)@$($_.Bounds.X),$($_.Bounds.Y)"}})}catch{}
$k='HKCU:\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https'
$o.defaultBrowser=(Get-ItemProperty "$k\\UserChoiceLatest\\ProgId").ProgId
if(-not $o.defaultBrowser){$o.defaultBrowser=(Get-ItemProperty "$k\\UserChoice").ProgId}
$o.uiCulture=(Get-UICulture).Name
$o.culture=(Get-Culture).Name
[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($o|ConvertTo-Json -Depth 4 -Compress)))
`;
export async function systemFacts() {
  if (process.platform !== 'win32') return {};
  const { stdout } = await runFile(powershellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SYSTEM_SCRIPT], { timeout: 20000 });
  let facts;
  try { facts = JSON.parse(Buffer.from(stdout.trim().split(/\s+/).pop() ?? '', 'base64').toString('utf8')); } catch { return {}; }
  // Windows 11 still calls itself "Windows 10" in ProductName; its build says otherwise.
  if (/^Windows 10/.test(facts.windows?.product ?? '') && Number(facts.windows?.build) >= 22000) facts.windows.product = facts.windows.product.replace(/^Windows 10/, 'Windows 11');
  return facts;
}

// Browser versions from their install folders (each version has a folder).
export function browserVersions(env = process.env) {
  const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean);
  const apps = { edge: 'Microsoft/Edge/Application', chrome: 'Google/Chrome/Application' };
  const found = {};
  for (const [key, rel] of Object.entries(apps)) for (const root of roots) {
    try {
      const versions = readdirSync(path.join(root, rel)).filter(name => /^\d+\.\d+\.\d+\.\d+$/.test(name)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      if (versions.length) { found[key] = versions[0]; break; }
    } catch { }
  }
  for (const root of roots) {
    try {
      const version = /^Version=([0-9.]+[a-z\d]*)\r?$/im.exec(readFileSync(path.join(root, 'Mozilla Firefox', 'application.ini'), 'utf8'))?.[1];
      if (version) { found.firefox = version; break; }
    } catch { }
  }
  return found;
}

// The plugin's own self-test (backend health and a test capture), in a
// separate process so a busy session is not disturbed. The active window's
// title and the capture's path stay out.
export async function runSelfTest(serverPath, { timeout = 45000, env = process.env } = {}) {
  const { error, stdout } = await runFile(process.execPath, [serverPath, '--self-test'], { timeout, env: { ...env, ELECTRON_RUN_AS_NODE: '1' } });
  let data;
  try { data = JSON.parse(stdout); } catch { return { ok: false, error: clip(String(error?.message ?? 'no output'), 300) }; }
  const backend = data.backend ?? {};
  return {
    ok: data.ok === true,
    serverVersion: data.server?.version,
    tools: data.tools,
    inputDesktopAvailable: data.inputDesktopAvailable,
    backend: {
      ok: backend.ok, powershell: backend.powershell, mode: backend.mode, uiAutomation: backend.uiAutomation,
      screenshot: backend.screenshot, sendInput: backend.sendInput, postmessage: backend.postmessage, ocr: backend.ocr,
      homing: backend.homing, targetResponsive: backend.targetResponsive, inputDesktopAvailable: backend.inputDesktopAvailable,
      virtualScreen: backend.virtualScreen, error: backend.error,
    },
    capture: { ok: data.screenshot?.ok, bytes: data.screenshot?.bytes, bounds: data.screenshot?.bounds },
  };
}

// The plugin's lines from DSH's own log files (newest two per folder, their
// last 2 MiB), the last 200 of them. DSH writes warnings to its main log and
// its error log alike, so a line already taken from one file is not repeated.
// Crash reports have a section of their own (dshCrashReports).
export function pluginLogLines(dirs, { limit = LOG_LINE_LIMIT, markers = PLUGIN_MARKERS } = {}) {
  const lines = [], seen = new Set();
  for (const dir of dirs) {
    let names = [];
    try {
      names = readdirSync(dir).filter(name => name.endsWith('.log') && !CRASH_REPORT_NAME.test(name)).flatMap(name => {
        try { return [{name,at:statSync(path.join(dir,name)).mtimeMs}]; }
        catch { return []; }
      }).sort((a,b)=>b.at-a.at).slice(0,2).map(item=>item.name).reverse();
    } catch { continue; }
    for (const name of names) {
      const file = path.join(dir, name);
      let text = '';
      try {
        const size = statSync(file).size, start = Math.max(0, size - LOG_TAIL_BYTES), buffer = Buffer.alloc(size - start), fd = openSync(file, 'r');
        try { readSync(fd, buffer, 0, buffer.length, start); } finally { closeSync(fd); }
        text = buffer.toString('utf8');
        if (start > 0) {
          const nextLine = text.indexOf('\n');
          text = nextLine < 0 ? '' : text.slice(nextLine + 1);
        }
      } catch { continue; }
      for (const line of text.split(/\r?\n/)) {
        if (!line || !markers.some(marker => line.includes(marker)) || seen.has(line)) continue;
        seen.add(line);
        lines.push(`${path.basename(dir)}/${name}: ${line}`);
      }
    }
  }
  return lines.slice(-limit);
}

// The newest DSH crash reports, newest first (#123): only structured header
// fields (source, phase, app), the opening lines of the error and Host
// diagnostic sections, and later lines in those structured error/host sections
// that name the plugin. Renderer console sections are excluded completely so
// arbitrary page or chat text that mentions the plugin never enters diagnostics.
export function dshCrashReports(dirs, { limit = CRASH_REPORT_LIMIT, markers = PLUGIN_MARKERS } = {}) {
  const candidates = new Map();
  for (const dir of dirs) {
    const resolvedDir = path.resolve(dir);
    try {
      for (const name of readdirSync(resolvedDir)) {
        if (!CRASH_REPORT_NAME.test(name)) continue;
        let list = candidates.get(name);
        if (!list) { list = []; candidates.set(name, list); }
        list.push({ dir: resolvedDir, file: path.resolve(resolvedDir, name) });
      }
    } catch { }
  }
  const reports = [];
  // A report's name starts with the failure time, so names sort by time.
  // Deduplicate by name only after reading a valid regular file, so an invalid
  // directory or symlink in an earlier folder never shadows a real report in a
  // later folder.
  for (const name of [...candidates.keys()].sort().reverse()) {
    if (reports.length >= limit) break;
    let text = null;
    for (const { dir: resolvedDir, file } of candidates.get(name)) {
      const rel = path.relative(resolvedDir, file);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) continue;
      try {
        const lstat = lstatSync(file);
        if (lstat.isSymbolicLink() || !lstat.isFile()) continue;
        const fd = openSync(file, 'r');
        try {
          const fstat = fstatSync(fd);
          if (!fstat.isFile()) continue;
          const buffer = Buffer.alloc(Math.min(fstat.size, CRASH_READ_BYTES));
          text = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8');
          break;
        } finally { closeSync(fd); }
      } catch { continue; }
    }
    if (text === null) continue;
    const sections = [['', []]];
    for (const rawLine of text.split(/\r?\n/)) {
      const line = stripControl(rawLine);
      const heading = /^--- (.+) ---$/.exec(line);
      if (heading) sections.push([heading[1].trim(), []]); else sections.at(-1)[1].push(line);
    }
    const header = {};
    for (const line of sections[0][1]) {
      const match = /^(source|phase|app): (.+)$/.exec(line);
      if (!match) continue;
      const [, key, rawVal] = match;
      const value = rawVal.trim();
      if (key === 'source' && CRASH_HEADER_SOURCE.test(value)) header.source = value.toLowerCase();
      else if (key === 'phase' && CRASH_HEADER_PHASE.test(value)) header.phase = value;
      else if (key === 'app' && CRASH_HEADER_APP.test(value)) header.app = value;
    }
    const isStructuredDiag = heading => {
      const lower = heading.toLowerCase();
      if (!lower || lower.startsWith('renderer')) return false;
      return lower === 'error' || lower.startsWith('error ') || lower.startsWith('error(')
        || lower === 'host diagnostic' || lower.startsWith('host diagnostic ') || lower.startsWith('host diagnostic(');
    };
    const opening = title => sections.find(([heading]) => heading.toLowerCase().startsWith(title))?.[1].filter(line => line.trim()).slice(0, CRASH_SECTION_LINES) ?? [];
    const error = opening('error'), host = opening('host diagnostic'), shown = new Set([...error, ...host]), plugin = [];
    for (const [heading, lines] of sections) {
      if (!isStructuredDiag(heading)) continue;
      for (const line of lines) {
        if (plugin.length >= CRASH_PLUGIN_LINES) break;
        if (!shown.has(line) && markers.some(marker => line.includes(marker))) { shown.add(line); plugin.push(line); }
      }
      if (plugin.length >= CRASH_PLUGIN_LINES) break;
    }
    reports.push({ name, ...header, error, host, plugin });
  }
  return reports;
}

// Redacted local diagnostics for the browser extension native host and named
// pipe listener (#154). Only finite allowlisted status/error codes, timestamps,
// PIDs and browser labels are kept; paths, secrets, nonces, MACs and free-form
// strings are dropped.
function readRegularText(file, maxBytes = EXT_DIAG_READ_BYTES) {
  if (typeof file !== 'string' || !file) return null;
  try {
    const info = lstatSync(file);
    if (info.isSymbolicLink() || !info.isFile()) return null;
    const fd = openSync(file, 'r');
    try {
      const fstat = fstatSync(fd);
      if (!fstat.isFile()) return null;
      const start = Math.max(0, fstat.size - maxBytes);
      const buffer = Buffer.alloc(fstat.size - start);
      const got = readSync(fd, buffer, 0, buffer.length, start);
      let text = buffer.subarray(0, got).toString('utf8');
      if (start > 0) {
        const nextLine = text.indexOf('\n');
        text = nextLine < 0 ? '' : text.slice(nextLine + 1);
      }
      return text;
    } finally { closeSync(fd); }
  } catch { return null; }
}

function sanitizeHostDiagEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!EXT_HOST_STATES.has(raw.state)) return null;
  const entry = { state: raw.state };
  if (typeof raw.at === 'string' && EXT_ISO_TIME.test(raw.at)) entry.at = raw.at;
  if (EXT_HOST_KINDS.has(raw.host)) entry.host = raw.host;
  if (Number.isSafeInteger(raw.pid) && raw.pid > 0) entry.pid = raw.pid;
  if (EXT_BROWSERS.has(raw.browser)) entry.browser = raw.browser;
  if (EXT_HOST_STAGES.has(raw.stage)) entry.stage = raw.stage;
  if (EXT_HOST_REASONS.has(raw.reason)) entry.reason = raw.reason;
  if (typeof raw.errorCode === 'string' && EXT_ERROR_CODES.has(raw.errorCode)) entry.errorCode = raw.errorCode;
  if (Number.isSafeInteger(raw.win32Error) && raw.win32Error > 0 && raw.win32Error <= 0xFFFF) entry.win32Error = raw.win32Error;
  if (Number.isSafeInteger(raw.repeats) && raw.repeats > 0) entry.repeats = raw.repeats;
  if (typeof raw.elevated === 'boolean') entry.elevated = raw.elevated;
  return entry;
}

export function sanitizeBrowserExtensionDiagnostics(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out = {};
  if (EXT_NATIVE_HOST_ISSUES.has(raw.nativeHostIssue)) out.nativeHostIssue = raw.nativeHostIssue;
  const topAclRuleHint = sanitizeAclRuleHint(raw.aclRuleHint, { includeRawSid: false });
  if (topAclRuleHint) out.aclRuleHint = topAclRuleHint;
  if (EXT_LISTENER_STATES.has(raw.listener?.state)) {
    const listener = { state: raw.listener.state };
    if (EXT_LISTENER_ROLES.has(raw.listener.role)) listener.role = raw.listener.role;
    if (EXT_LISTENER_REASONS.has(raw.listener.reason)) listener.reason = raw.listener.reason;
    if (typeof raw.listener.errorCode === 'string' && EXT_ERROR_CODES.has(raw.listener.errorCode)) listener.errorCode = raw.listener.errorCode;
    if (EXT_PIPE_ACL_STATUSES.has(raw.listener.pipeAclStatus)) listener.pipeAclStatus = raw.listener.pipeAclStatus;
    if (typeof raw.listener.pipeAclCode === 'string' && EXT_PIPE_ACL_CODE_RE.test(raw.listener.pipeAclCode)) listener.pipeAclCode = raw.listener.pipeAclCode;
    if (typeof raw.listener.serverElevated === 'boolean') listener.serverElevated = raw.listener.serverElevated;
    if (typeof raw.listener.at === 'string' && EXT_ISO_TIME.test(raw.listener.at)) listener.at = raw.listener.at;
    if (listener.reason === 'storage_untrusted' || listener.reason === 'storage_reparse_point') {
      const listenerHint = sanitizeAclRuleHint(raw.listener.aclRuleHint, { includeRawSid: false })
        ?? parseSanitizedAclRuleHint(raw.listener.message, { includeRawSid: false });
      if (listenerHint) listener.aclRuleHint = listenerHint;
    }
    out.listener = listener;
  }
  if (EXT_HANDSHAKE_REASONS.has(raw.lastHandshakeError?.reason)) {
    const handshake = { reason: raw.lastHandshakeError.reason };
    if (typeof raw.lastHandshakeError.errorCode === 'string' && EXT_ERROR_CODES.has(raw.lastHandshakeError.errorCode)) handshake.errorCode = raw.lastHandshakeError.errorCode;
    if (typeof raw.lastHandshakeError.at === 'string' && EXT_ISO_TIME.test(raw.lastHandshakeError.at)) handshake.at = raw.lastHandshakeError.at;
    out.lastHandshakeError = handshake;
  }
  const rawConnectedList = Array.isArray(raw.connectedBrowsers)
    ? raw.connectedBrowsers
    : (Array.isArray(raw.connected) ? raw.connected : null);
  if (rawConnectedList) {
    const connected = [];
    for (const item of rawConnectedList.slice(0, 16)) {
      if (!item || typeof item !== 'object' || !EXT_BROWSERS.has(item.app)) continue;
      const entry = { app: item.app };
      if (typeof item.extensionVersion === 'string' && EXT_VERSION.test(item.extensionVersion)) entry.extensionVersion = item.extensionVersion;
      if (item.updatePending === true) entry.updatePending = true;
      connected.push(entry);
    }
    out.connectedBrowsers = connected;
  }
  const hostStatus = sanitizeHostDiagEntry(raw.hostStatus);
  if (hostStatus) out.hostStatus = hostStatus;
  if (raw.hostStatusByBrowser && typeof raw.hostStatusByBrowser === 'object' && !Array.isArray(raw.hostStatusByBrowser)) {
    const byBrowser = {};
    for (const slot of EXT_HOST_SLOTS) {
      const sanitized = sanitizeHostDiagEntry(raw.hostStatusByBrowser[slot]);
      if (sanitized) byBrowser[slot] = sanitized;
    }
    if (Object.keys(byBrowser).length) out.hostStatusByBrowser = byBrowser;
  }
  if (Array.isArray(raw.recentHostEvents)) {
    const events = [];
    for (const item of raw.recentHostEvents) {
      const sanitized = sanitizeHostDiagEntry(item);
      if (sanitized) events.push(sanitized);
    }
    if (events.length) out.recentHostEvents = events.slice(-EXT_DIAG_LOG_LIMIT);
  }
  if (!Object.keys(out).length) return undefined;
  // Expose explicit boolean `connected` alongside `connectedBrowsers` to eliminate
  // connected vs connectedBrowsers mismatch without breaking strict deepEqual snapshots.
  Object.defineProperty(out, 'connected', {
    value: Array.isArray(out.connectedBrowsers) && out.connectedBrowsers.length > 0,
    enumerable: false,
    configurable: true,
  });
  return out;
}

export function browserExtensionDiagnostics({ hostDir, stateFile, nativeHostIssue, aclRuleHint, now = Date.now() } = {}) {
  const out = {};
  if (EXT_NATIVE_HOST_ISSUES.has(nativeHostIssue)) out.nativeHostIssue = nativeHostIssue;
  const safeHint = sanitizeAclRuleHint(aclRuleHint, { includeRawSid: false });
  if (safeHint) out.aclRuleHint = safeHint;
  if (typeof stateFile === 'string' && stateFile) {
    const rawState = readRegularText(stateFile);
    if (rawState !== null) {
      try {
        const parsed = JSON.parse(rawState);
        if (parsed && typeof parsed === 'object') {
          if (parsed.listener) out.listener = parsed.listener;
          if (parsed.lastHandshakeError) out.lastHandshakeError = parsed.lastHandshakeError;
          if (Array.isArray(parsed.browsers)) out.connectedBrowsers = parsed.browsers;
        }
      } catch { }
    }
  }
  if (typeof hostDir === 'string' && hostDir) {
    const byBrowser = {};
    for (const slot of EXT_HOST_SLOTS) {
      const rawStatus = readRegularText(path.join(hostDir, `host-status-${slot}.json`));
      if (rawStatus === null) continue;
      try {
        const sanitized = sanitizeHostDiagEntry(JSON.parse(rawStatus));
        if (sanitized) byBrowser[slot] = sanitized;
      } catch { }
    }
    if (!Object.keys(byBrowser).length) {
      const legacyStatus = readRegularText(path.join(hostDir, 'host-status.json'));
      if (legacyStatus !== null) {
        try {
          const sanitized = sanitizeHostDiagEntry(JSON.parse(legacyStatus));
          if (sanitized) byBrowser[sanitized.browser ?? 'unknown'] = sanitized;
        } catch { }
      }
    }
    const statusList = Object.values(byBrowser);
    if (statusList.length) {
      out.hostStatusByBrowser = byBrowser;
      const byTimeDesc = (a, b) => String(b.at ?? '').localeCompare(String(a.at ?? ''));
      // Only prioritize a waiting failure when its heartbeat is still fresh
      // (hosts refresh steady waiting states every 60 s), so a historical error
      // from a closed browser cannot overshadow a later healthy connection.
      const freshWaiting = statusList.filter(item => {
        if (item.state !== 'waiting' || typeof item.at !== 'string') return false;
        const ts = Date.parse(item.at);
        return Number.isFinite(ts) && (now - ts) <= EXT_ACTIVE_FAILURE_MS;
      }).sort(byTimeDesc);
      out.hostStatus = freshWaiting[0] ?? [...statusList].sort(byTimeDesc)[0];
    }
    const entries = [];
    for (const slot of EXT_HOST_SLOTS) {
      const rawLog = readRegularText(path.join(hostDir, `host-diagnostics-${slot}.log`));
      if (rawLog === null) continue;
      for (const line of rawLog.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const sanitized = sanitizeHostDiagEntry(JSON.parse(line));
          if (sanitized) entries.push(sanitized);
        } catch { }
      }
    }
    if (!entries.length) {
      const legacyLog = readRegularText(path.join(hostDir, 'host-diagnostics.log'));
      if (legacyLog !== null) {
        for (const line of legacyLog.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const sanitized = sanitizeHostDiagEntry(JSON.parse(line));
            if (sanitized) entries.push(sanitized);
          } catch { }
        }
      }
    }
    if (entries.length) {
      entries.sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')));
      out.recentHostEvents = entries.slice(-EXT_DIAG_LOG_LIMIT);
    }
  }
  return sanitizeBrowserExtensionDiagnostics(out);
}

// DSH Desktop 0.1 logs under "DSH Desktop". DeepSeek Harness 0.2 keeps its
// logs folder, with the crash reports, under its Electron app name
// (@deepseek-ai/dsh-desktop). The DSH CLI logs under DSH_HOME.
export function dshLogDirs(env = process.env) {
  const dirs = [];
  if (env.APPDATA) for (const sub of ['DSH Desktop/logs', 'DSH Desktop/logs/host', '@deepseek-ai/dsh-desktop/logs']) dirs.push(path.join(env.APPDATA, sub));
  const home = env.DSH_HOME || path.join(os.homedir(), '.dsh');
  dirs.push(path.join(home, 'logs'));
  return dirs.filter(dir => { try { return statSync(dir).isDirectory(); } catch { return false; } });
}

// The environment in a few lines, at the top of the file.
export function environmentSummary(facts) {
  const s = facts.settings ?? {};
  const rows = [
    `插件 / Plugin: ${facts.version}${facts.installSource ? ` (${facts.installSource})` : ''}`,
    `宿主 / Host: ${facts.host ?? 'unknown'}${facts.desktopVersions?.length ? ` ${facts.desktopVersions.join(' / ')}` : ''}${facts.mcpClient ? `, dsh-mcp-client ${facts.mcpClient}` : ''}${facts.electron ? `, Electron ${facts.electron}` : ''}, Node ${facts.node}`,
    `Windows: ${[facts.windows?.product, facts.windows?.display, facts.windows?.build ? `build ${facts.windows.build}${facts.windows.ubr != null ? '.' + facts.windows.ubr : ''}` : ''].filter(Boolean).join(' ') || facts.osRelease}${facts.arch ? ` (${facts.arch})` : ''}`,
    `PowerShell: ${facts.powershell ?? 'unknown'}${facts.pwsh ? ' (pwsh available)' : ''}`,
    `屏幕 / Screens: ${(facts.screens ?? []).map(screen => screen.bounds + (screen.primary ? '*' : '')).join(' ') || 'unknown'}${facts.systemDpi ? `, ${facts.systemDpi} dpi` : ''}`,
    `语言 / Locale: DSH ${facts.dshLocale ?? '?'}, ${facts.culture ?? '?'} / UI ${facts.uiCulture ?? '?'}`,
    `浏览器 / Browsers: default ${facts.defaultBrowser ?? '?'}${Object.entries(facts.browsers ?? {}).map(([key, version]) => `, ${key} ${version}`).join('')}`,
    `设置 / Settings: tools ${s.toolPreset ?? '?'}, browser ${s.browserApp ?? '?'}, visible ${s.browserVisible}, sign-ins ${s.browserSignIn}, attach ${s.browserAttachUser}, overlay ${s.progressOverlayEnabled}`,
    `__COMPAT_LAYER: ${facts.compatLayer ? facts.compatLayer : 'not set'}`,
    `自检 / Self-test: ${facts.selfTest ? (facts.selfTest.ok ? 'ok' : 'failed') + (facts.selfTest.backend?.powershell ? `, backend ${facts.selfTest.backend.powershell}` : '') + (facts.selfTest.backend?.uiAutomation === false ? ', no UIA' : '') + (facts.selfTest.inputDesktopAvailable === false ? ', input desktop unavailable' : '') : 'not run'}`,
  ];
  return rows.join('\n');
}

// The file is plain text (Notepad opens it on any Windows): a heading line
// per section, one call per line.
// One crash report: its file name and facts, then its excerpts, indented.
const crashReportText = report => [
  `${report.name}: ${['source', 'phase', 'app'].filter(key => report[key]).map(key => `${key} ${report[key]}`).join(', ') || 'no header'}`,
  ...['error', 'host', 'plugin'].flatMap(kind => (report[kind] ?? []).map(line => `  ${kind}: ${line}`)),
].join('\n');

const VM_DIAG_BACKENDS = new Set(['hyperv', 'wsb', 'virtualbox', 'winrm']);
const VM_DIAG_STAGES = new Set(['precheck', 'setup', 'reconnect', 'post-setup', 'post-reconnect']);
const VM_DIAG_PROBE_REASONS = new Set([
  'platform', 'home-edition', 'not-enabled', 'vmms-stopped', 'permission',
  'winrm-missing', 'service-disabled', 'winrm-service-stopped', 'client-stopped',
  'node-required', 'already-running',
]);
const VM_DIAG_VMMS_STATUSES = new Set(['Running', 'Stopped', 'Paused', 'StartPending', 'StopPending', 'Missing']);
export const ALLOWED_VM_CONFIGURE_CODES = Object.freeze(new Set([
  'WCU_INVALID_REQUEST', 'WCU_REQUEST_TOO_LARGE', 'WCU_VM_BACKEND_UNKNOWN',
  'WCU_VM_CONFIGURE_BUSY', 'WCU_VM_TARGET_CHANGED', 'WCU_VM_CONFIGURE_TIMEOUT',
  'WCU_VM_RECONNECT_FAILED', 'WCU_VM_CONFIGURE_FAILED', 'WCU_SETTINGS_UNAVAILABLE',
  'WCU_HYPERV_UNAVAILABLE', 'WCU_HYPERV_PERMISSION', 'WCU_HYPERV_VM_UNAVAILABLE',
  'WCU_HYPERV_NODE_REQUIRED', 'WCU_HYPERV_DESKTOP_REQUIRED', 'WCU_HYPERV_DESKTOP_LOCKED',
  'WCU_HYPERV_VM_UNKNOWN', 'WCU_HYPERV_VM_REQUIRED', 'WCU_HYPERV_SIGNIN_FAILED',
  'WCU_HYPERV_READINESS_FAILED', 'WCU_HYPERV_CONFIG_REQUIRED',
  'WCU_REMOTE_UNREACHABLE', 'WCU_REMOTE_UNAVAILABLE', 'WCU_REMOTE_HOST_REQUIRED',
  'WCU_REMOTE_TRUST', 'WCU_REMOTE_CLIENT', 'WCU_REMOTE_SIGNIN_FAILED', 'WCU_REMOTE_ACCESS_DENIED',
  'WCU_VBOX_SERVICE_BUSY', 'WCU_VBOX_VM_REQUIRED', 'WCU_VBOX_ADDITIONS',
  'WCU_VBOX_NOT_RUNNING', 'WCU_VBOX_SIGNIN', 'WCU_VBOX_VERSION', 'WCU_VBOX_UNAVAILABLE',
  'WCU_WSB_HOME_EDITION', 'WCU_WSB_UNAVAILABLE', 'WCU_WSB_PLATFORM',
  'WCU_WSB_NODE_REQUIRED', 'WCU_WSB_ALREADY_RUNNING',
]));

export function sanitizeVmConfigureCode(raw) {
  return typeof raw === 'string' && ALLOWED_VM_CONFIGURE_CODES.has(raw) ? raw : null;
}

export function extractVmConfigureCode(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (ALLOWED_VM_CONFIGURE_CODES.has(trimmed)) return trimmed;
  const match = trimmed.match(/^(WCU_[A-Z_]+)(?::|\s|$)/);
  return match && ALLOWED_VM_CONFIGURE_CODES.has(match[1]) ? match[1] : null;
}

export function sanitizeIsolatedDesktopDiagnostics(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  if (!VM_DIAG_BACKENDS.has(raw.vmBackend)) return undefined;
  const out = {
    desktopTarget: 'hyperv',
    vmBackend: raw.vmBackend,
  };
  if (typeof raw.targetConfigured === 'boolean') out.targetConfigured = raw.targetConfigured;
  if (typeof raw.credentialConfigured === 'boolean' || raw.credentialConfigured === null) {
    out.credentialConfigured = raw.credentialConfigured;
  }
  if (raw.localProbe && typeof raw.localProbe === 'object' && !Array.isArray(raw.localProbe)) {
    const lp = {};
    if (typeof raw.localProbe.available === 'boolean') lp.available = raw.localProbe.available;
    if (raw.localProbe.reason === null || VM_DIAG_PROBE_REASONS.has(raw.localProbe.reason)) lp.reason = raw.localProbe.reason;
    if (typeof raw.localProbe.serviceRunning === 'boolean') lp.serviceRunning = raw.localProbe.serviceRunning;
    if (typeof raw.localProbe.trustedHostsConfigured === 'boolean') lp.trustedHostsConfigured = raw.localProbe.trustedHostsConfigured;
    if (typeof raw.localProbe.trustedHostMatched === 'boolean' || raw.localProbe.trustedHostMatched === null) lp.trustedHostMatched = raw.localProbe.trustedHostMatched;
    if (raw.localProbe.vmmsStatus === null || VM_DIAG_VMMS_STATUSES.has(raw.localProbe.vmmsStatus)) lp.vmmsStatus = raw.localProbe.vmmsStatus;
    if (Object.keys(lp).length) out.localProbe = lp;
  }
  if (raw.lastConfigure && typeof raw.lastConfigure === 'object' && !Array.isArray(raw.lastConfigure)) {
    const lc = {};
    if (typeof raw.lastConfigure.at === 'string' && EXT_ISO_TIME.test(raw.lastConfigure.at)) lc.at = raw.lastConfigure.at;
    if (VM_DIAG_BACKENDS.has(raw.lastConfigure.backend)) lc.backend = raw.lastConfigure.backend;
    if (VM_DIAG_STAGES.has(raw.lastConfigure.stage)) lc.stage = raw.lastConfigure.stage;
    if (typeof raw.lastConfigure.ok === 'boolean') lc.ok = raw.lastConfigure.ok;
    if (typeof raw.lastConfigure.cancelled === 'boolean') lc.cancelled = raw.lastConfigure.cancelled;
    if (raw.lastConfigure.missing === null) lc.missing = null;
    else {
      const safeMissing = sanitizeVmConfigureCode(raw.lastConfigure.missing);
      if (safeMissing) lc.missing = safeMissing;
    }
    if (raw.lastConfigure.errorCode === null) lc.errorCode = null;
    else {
      const safeError = sanitizeVmConfigureCode(raw.lastConfigure.errorCode);
      if (safeError) lc.errorCode = safeError;
    }
    if (typeof raw.lastConfigure.credentialsSaved === 'boolean') lc.credentialsSaved = raw.lastConfigure.credentialsSaved;
    if (Object.keys(lc).length) out.lastConfigure = lc;
  }
  return out;
}

export function diagnosticsText(facts, { calls = [], logs = [], crashes = [], at = new Date() } = {}) {
  const oneLine = text => String(text ?? '').replace(/\s*\r?\n\s*/g, ' ');
  const section = (title, body) => ['', `== ${title} ==`, body];
  const callLines = calls.length
    ? calls.map(call => [call.at, call.tool, `${call.ms ?? '?'} ms`, call.ok ? 'ok' : `error: ${oneLine(call.error)}`, JSON.stringify(call.args ?? {})].join('  ')).join('\n')
    : '这次启动 DSH 后还没有电脑操控调用。/ No computer-use calls since DSH started.';
  const isIsolatedMode = facts.settings?.desktopTarget === 'hyperv' || Boolean(facts.isolatedDesktop);
  const bridgeNote = facts.bridge?.state === 'unavailable' && facts.bridge?.bridgeToolCount === undefined
    ? '\n说明：本次未取得实时连接状态，请结合工具注册数判断。/ Note: Live connection status was not available for this report; check registeredToolCount alongside this field.'
    : '';
  const selfTestNote = isIsolatedMode
    ? '\n说明：本机自检仅检查宿主机本地进程，未连接虚拟机或远程 Windows 目标。/ Note: Local self-test checks the host process only and does not connect to the VM or remote Windows target.'
    : '';
  return [
    'dsh-computer-use-win 诊断信息 / diagnostics',
    `导出时间 / Exported: ${at.toISOString()} · 插件 / plugin ${facts.version}`,
    '上传前请检查日志和错误信息。工具输入文字只保留长度，报告不包含截图。',
    'Review the logs and errors before attaching this file. Tool input text is kept as its length; screenshots are excluded.',
    ...section('环境 / Environment', environmentSummary(facts)),
    ...section('设置 / Settings', JSON.stringify(facts.settings ?? {}, null, 2)),
    ...(facts.isolatedDesktop ? section(
      '隔离桌面 / Isolated desktop',
      '说明：desktopTarget="hyperv" 是所有隔离桌面后端共用的内部键，实际后端见 vmBackend；隔离模式下本机浏览器扩展管道默认停用。/ Note: desktopTarget="hyperv" is the shared internal key for all isolated desktop backends (see vmBackend); the local browser extension pipe is inactive in isolated mode.\n'
        + JSON.stringify(facts.isolatedDesktop, null, 2),
    ) : []),
    ...(facts.bridge ? section('宿主 MCP 注册 / Host MCP registration', JSON.stringify(facts.bridge, null, 2) + bridgeNote) : []),
    ...(facts.browserExtension ? section('浏览器扩展连接 / Browser extension', JSON.stringify(facts.browserExtension, null, 2)) : []),
    ...section('自检 / Self-test', JSON.stringify(facts.selfTest ?? { ok: false, error: 'not run' }, null, 2) + selfTestNote),
    ...section(`最近的电脑操控调用 / Recent computer-use calls (${calls.length})`, callLines),
    ...section(`DSH 日志里和本插件相关的行 / Plugin lines in the DSH log (${logs.length})`, logs.length ? logs.join('\n') : '没有找到。/ None found.'),
    ...section(`DSH 最近的崩溃报告 / Recent DSH crash reports (${crashes.length})`, crashes.length ? crashes.map(crashReportText).join('\n') : '没有找到。/ None found.'),
    '',
  ].join('\n');
}

const stamp = (at = new Date()) => {
  const pad = number => String(number).padStart(2, '0');
  return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
};

function diagnosticSettings(settings) {
  const result = {};
  for (const [key, field] of Object.entries(SETTINGS_SCHEMA)) {
    if (field.command || key === 'communityNote' || key === 'hypervVm' || key === 'virtualboxVm' || key === 'remoteHost') continue;
    const value = settings[key];
    if (field.type === 'text' && typeof value === 'string') result[key] = `<${[...value].length} chars>`;
    if (field.type === 'boolean' && typeof value === 'boolean') result[key] = value;
    if (field.type === 'integer' && Number.isSafeInteger(value)) result[key] = value;
    if (field.type === 'enum' && field.values.includes(value)) result[key] = value;
    if (field.type === 'shortcut' && typeof value === 'string' && STOP_SHORTCUT_PATTERN.test(value)) result[key] = value;
    if (field.type === 'tools' && settings.toolPreset === 'custom' && Array.isArray(value)) result[key] = value.filter(tool => field.default.includes(tool));
  }
  return result;
}

// Collects, writes and returns { file, fileName }. Settings keep their shape;
// the banner text the user wrote is kept as its length.
export async function exportDiagnostics({ version, settings = {}, calls = [], host, mcpClient, bridge, browserExtension, isolatedDesktop, dshLocale, installSpec, serverPath, defaultBrowser, env = process.env, secrets = [], at = new Date(), outDir, selfTest, facts: given, saveAs = saveDiagnosticsAs } = {}) {
  const redact = makeRedactor({ secrets: [...secrets, env.WCU_APPROVAL_SECRET] });
  const [system,health] = await Promise.all([
    given?.system ?? systemFacts(),
    selfTest ?? (serverPath ? runSelfTest(serverPath, { env }) : undefined),
  ]);
  const installSource = !installSpec ? undefined : /^(?:file|link):/.test(installSpec) ? 'local' : /^(?:git|https?:|github:)/.test(installSpec) ? 'git' : 'registry';
  const facts = {
    version, host, mcpClient, bridge, browserExtension: sanitizeBrowserExtensionDiagnostics(browserExtension), isolatedDesktop: sanitizeIsolatedDesktopDiagnostics(isolatedDesktop), dshLocale, installSource, settings: diagnosticSettings(settings),
    desktopVersions: host === 'DSH Desktop' ? system.desktopVersions : undefined,
    node: process.versions.node, electron: process.versions.electron, arch: process.arch, osRelease: `${os.type()} ${os.release()}`,
    windows: system.windows, powershell: system.powershell, pwsh: system.pwsh, screens: system.screens, systemDpi: system.systemDpi,
    culture: system.culture, uiCulture: system.uiCulture, browsers: given?.browsers ?? browserVersions(env), defaultBrowser: defaultBrowser ?? system.defaultBrowser,
    compatLayer: Object.entries(env).find(([key]) => key.toUpperCase() === '__COMPAT_LAYER')?.[1],
    selfTest: health,
  };
  const logDirs = dshLogDirs(env);
  const logs = (given?.logs ?? pluginLogLines(logDirs)).map(line => clip(redact(line), 600));
  const crashes = (given?.crashes ?? dshCrashReports(logDirs)).map(report => {
    let remaining = CRASH_REPORT_CHARS;
    const takeLines = items => {
      const out = [];
      for (const raw of items ?? []) {
        if (remaining <= 0) break;
        const safe = clip(redact(stripControl(raw)), Math.min(CRASH_LINE_CHARS, remaining));
        out.push(safe);
        remaining -= safe.length + 1;
      }
      return out;
    };
    return {
      ...Object.fromEntries(['name', 'source', 'phase', 'app'].filter(key => typeof report[key] === 'string').map(key => [key, clip(redact(stripControl(report[key])), 160)])),
      error: takeLines(report.error),
      host: takeLines(report.host),
      plugin: takeLines(report.plugin),
    };
  });
  // A BOM and CRLF line ends, so every Notepad shows the Chinese and the lines right.
  const text = diagnosticsText(redactDiagnosticValue(facts, redact), {
    calls: redactDiagnosticValue(calls, redact), logs, crashes, at,
  }).replace(/\r?\n/g, '\r\n');
  const fileName = `wincu-diagnostics-${stamp(at)}.txt`;
  const contents = '\ufeff' + text;
  try {
    const folder = path.resolve(outDir ?? (system.downloads || path.join(os.homedir(), 'Downloads')));
    mkdirSync(folder, { recursive: true });
    for (let index = 1; ; index++) {
      const name = index === 1 ? fileName : fileName.slice(0, -4) + '-' + index + '.txt';
      const file = path.join(folder, name);
      try { writeFileSync(file, contents, { encoding: 'utf8', flag: 'wx' }); }
      catch (error) { if (error.code === 'EEXIST' && index < 100) continue; throw error; }
      return { file, fileName: name };
    }
  } catch (error) {
    if (!saveAs) throw error;
    const file = await saveAs({ fileName, contents, dshLocale });
    return file === null ? { cancelled: true } : { file, fileName: path.basename(file) };
  }
}

const saveDialogScript = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -AssemblyName System.Windows.Forms
$owner = [Windows.Forms.Form]::new()
$owner.ShowInTaskbar = $false
$owner.FormBorderStyle = 'FixedToolWindow'
$owner.StartPosition = 'CenterScreen'
$owner.Opacity = 0
$owner.TopMost = $true
$dialog = [Windows.Forms.SaveFileDialog]::new()
try {
  $owner.Show()
  $dialog.Title = $request.title
  $dialog.FileName = $request.fileName
  $dialog.Filter = 'TXT (*.txt)|*.txt'
  $dialog.DefaultExt = 'txt'
  $dialog.AddExtension = $true
  $dialog.RestoreDirectory = $true
  while ($dialog.ShowDialog($owner) -eq [Windows.Forms.DialogResult]::OK) {
    try {
      [IO.File]::WriteAllText($dialog.FileName, $request.contents, [Text.UTF8Encoding]::new($false))
      [Console]::WriteLine((@{file=$dialog.FileName} | ConvertTo-Json -Compress))
      exit 0
    } catch {
      [void][Windows.Forms.MessageBox]::Show($owner, $request.writeError, $request.title)
    }
  }
  [Console]::WriteLine('null')
} finally { $dialog.Dispose(); $owner.Dispose() }
`;

export function saveDiagnosticsAs({ fileName, contents, dshLocale }) {
  if (process.platform !== 'win32') throw new Error('Windows Save As is unavailable in this host');
  const zh = /^zh\b/i.test(dshLocale ?? '');
  const command = Buffer.from(saveDialogScript, 'utf16le').toString('base64');
  return new Promise((resolve, reject) => {
    const child = spawn(powershellPath(), ['-NoProfile', '-STA', '-EncodedCommand', command], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Diagnostics Save As timed out'));
    }, 90_000);
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { if (output.length < 128 * 1024) output += chunk; });
    child.stdin.on('error', () => {});
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      try {
        if (code !== 0) throw new Error('Windows Save As failed');
        const result = JSON.parse(output);
        if (result !== null && (typeof result?.file !== 'string' || !path.isAbsolute(result.file))) throw new Error('Windows Save As returned no file');
        resolve(result === null ? null : result.file);
      } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify({
      fileName, contents,
      title: zh ? '另存诊断文件' : 'Save diagnostics as',
      writeError: zh ? '无法保存到此位置，请选择其他位置。' : 'This location is not writable. Choose a different location.',
    }), 'utf8');
  });
}

async function launch(command, args, { waitForExit = false } = {}) {
  if (waitForExit) return !(await runFile(command, args, { timeout: 10000 })).error;
  return new Promise(resolve => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.once('error', () => resolve(false));
    child.once('spawn', () => { child.unref(); resolve(true); });
  });
}

// ShellExecute uses the registered HTTPS handler, including an already-open
// browser. The wrapper reports an error if Windows rejects the URL request.
const issueOpenScript = `
$ErrorActionPreference='Stop'
$start=[System.Diagnostics.ProcessStartInfo]::new()
$start.FileName='${ISSUE_URL}'
$start.UseShellExecute=$true
$start.WindowStyle=[System.Diagnostics.ProcessWindowStyle]::Normal
[void][System.Diagnostics.Process]::Start($start)
`;

// Two windows and no more: File Explorer on the Downloads folder with the file
// selected, and the default browser on the new-issue page.
export async function revealAndOpen({ file }, run = launch) {
  if (process.platform !== 'win32') return { folderOpened: false, issueOpened: false };
  const opened = (command, args, options) => Promise.resolve().then(() => run(command, args, options)).catch(() => false);
  const folderOpened = Boolean(file) && await opened(path.join(windowsDir(), 'explorer.exe'), ['/select,', file]);
  const issueOpened = await opened(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', issueOpenScript], { waitForExit: true });
  return { folderOpened, issueOpened };
}

// A request from the DSH page itself: loopback host, not cross-site, the same
// origin when one is sent, and this plugin's own header, which a page on
// another site cannot add without a preflight that is never answered.
export function trustedRequest(request) {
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
    return ['http:','https:'].includes(page.protocol) && page.host === new URL(page.protocol+'//'+host).host;
  } catch { return false; }
}

const sendJson = (response, status, body) => {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
};

// POST runs one export at a time. The issue page remains available if saving fails.
export function createDiagnosticsHandler({ collect, open = revealAndOpen, logger } = {}) {
  let running = false;
  return async (request, response) => {
    if (request.method !== 'POST') { response.writeHead(405, { allow: 'POST' }); response.end(); return; }
    if (!trustedRequest(request)) { sendJson(response, 403, { ok: false, error: 'untrusted request' }); return; }
    if (running) { sendJson(response, 409, { ok: false, error: 'an export is already running' }); return; }
    running = true;
    try {
      let result;
      try { result = await collect(); }
      catch (error) { logger?.warn?.('dsh-computer-use-win: diagnostics export failed: %s', error?.message ?? error); }
      if (result?.cancelled) { sendJson(response, 200, { ok: false, cancelled: true }); return; }
      let opened;
      try { opened = await open(result ?? {}); }
      catch (error) { logger?.warn?.('dsh-computer-use-win: could not open the diagnostics: %s', error?.message ?? error); }
      sendJson(response, result ? 200 : 500, { ok: Boolean(result), fileName: result?.fileName, filePath: result?.file, ...opened });
    } finally { running = false; }
  };
}

// The dependency spec the profile installed this plugin with (a version, or a
// file: or link: path). pnpm keeps the package below node_modules/.pnpm, so
// the profile is found by walking up to the package.json that lists it.
export function readInstallSpec(pluginRoot, profileDir) {
  const candidates = profileDir ? [profileDir] : [];
  let dir = path.resolve(pluginRoot);
  for (let i = 0; i < 8; i++) { const parent = path.dirname(dir); if (parent === dir) break; dir = parent; candidates.push(dir); }
  for (const candidate of candidates) {
    try { const spec = JSON.parse(readFileSync(path.join(candidate, 'package.json'), 'utf8')).dependencies?.['dsh-computer-use-win']; if (typeof spec === 'string') return spec; } catch { }
  }
  return undefined;
}
