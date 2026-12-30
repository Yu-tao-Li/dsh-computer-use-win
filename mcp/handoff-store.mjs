// Authoritative global human-in-the-loop handoff state machine for DSH host.
// Coordinates three surfaces (DSH chat/dock, Windows native overlay, browser
// extension sidebar) via atomic handoff.json + reverse handoff-inbox/*.json +
// native overlay handoff-inbox.jsonl + hardened loopback HTTP/SSE routes,
// detaching human waits from the 90 s MCP tool timeout while keeping
// privacyCurtain fail-closed.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let cachedTrustedLocalExperienceRequest = null;
let loadingTrustedLocalExperienceRequest = null;
async function loadTrustedLocalExperienceRequest() {
  if (cachedTrustedLocalExperienceRequest) return cachedTrustedLocalExperienceRequest;
  if (!loadingTrustedLocalExperienceRequest) {
    loadingTrustedLocalExperienceRequest = import('./experience-learner.mjs')
      .then((mod) => {
        cachedTrustedLocalExperienceRequest = mod.isTrustedLocalExperienceRequest;
        return cachedTrustedLocalExperienceRequest;
      })
      .finally(() => {
        loadingTrustedLocalExperienceRequest = null;
      });
  }
  return loadingTrustedLocalExperienceRequest;
}

const REDACT_CREDENTIAL_HEADER = 'cookie|set-cookie|authorization|proxy-authorization';
const REDACT_TOKEN_FIELD = '[a-z]*[_-]?token';
const REDACT_CREDENTIAL_FIELD = REDACT_CREDENTIAL_HEADER + `|cookies|${REDACT_TOKEN_FIELD}|api[_-]?key|password|secret`;
const REDACT_QUOTED_CREDENTIAL = new RegExp(`(["'](?:${REDACT_CREDENTIAL_FIELD})["'][ \\t]*[:=][ \\t]*)(?:"(?:\\\\.|[^"\\\\\\r\\n])*"|'(?:\\\\.|[^'\\\\\\r\\n])*')`, 'gi');
const REDACT_RAW_CREDENTIAL = new RegExp(`(\\b(?:${REDACT_CREDENTIAL_HEADER})[ \\t]*[:=][ \\t]*)[^\\r\\n]*(?:\\r?\\n[ \\t]+[^\\r\\n]*)*`, 'gi');
const REDACT_MASKED_CREDENTIAL = new RegExp(`(?:["'](?:${REDACT_CREDENTIAL_FIELD})["']|\\b(?:${REDACT_CREDENTIAL_FIELD}))\\s*[:=]\\s*(?:"<secret>"|<secret>)`, 'gi');
const REDACT_LABELED_SECRET = new RegExp(`(["']?(?:${REDACT_TOKEN_FIELD}|api[_-]?key|password|secret)["']?\\s*[:=]\\s*)(?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\s,;]+)(?=\\s|[,;}]|$)`, 'gi');
const REDACT_STRUCTURED_CREDENTIAL = new RegExp(`["'](?:${REDACT_CREDENTIAL_FIELD})["']\\s*[:,=]|[=:]\\s*["'](?:${REDACT_CREDENTIAL_HEADER})["']|\\b(?:${REDACT_CREDENTIAL_FIELD})\\s*[:=]\\s*[\\[{]`, 'i');
const REDACT_WINDOWS_PATH = /(?<![\w])(?:[A-Z]:[\\/]+|\\\\+[^\\/\s"<>|]+[\\/]+|%USERPROFILE%[\\/]+)[^"<>|\r\n]*/gi;
const REDACT_WINDOWS_PATH_ON_SLASHES = /(?:\b[A-Z]:\/|\/\/[^/\s"<>|]+\/|%USERPROFILE%\/)/i;

function safeUserName() {
  try { return os.userInfo().username; } catch { return process.env.USERNAME ?? ''; }
}
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function omitSensitiveLine(line) {
  const normalized = line
    .replace(/\\+u([\da-f]{4})/gi, (_match, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\+(?=["'/])/g, '');
  return REDACT_STRUCTURED_CREDENTIAL.test(normalized.replace(REDACT_MASKED_CREDENTIAL, ''))
    || (normalized !== line && (normalized.search(REDACT_WINDOWS_PATH) >= 0 || REDACT_WINDOWS_PATH_ON_SLASHES.test(normalized)));
}
function makeDefaultHandoffRedactor({ user = safeUserName(), host = os.hostname(), home = os.homedir(), secrets = [] } = {}) {
  const words = [];
  for (const [value, mark] of [[user, '<user>'], [host, '<computer>']]) {
    if (typeof value === 'string' && value.trim().length >= 3) {
      words.push([new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(value.trim())}(?![A-Za-z0-9])`, 'gi'), mark]);
    }
  }
  const hidden = secrets.filter((secret) => typeof secret === 'string' && secret.length >= 8);
  const homePath = home && new RegExp(home.split(/[\\/]+/).map(escapeRegExp).join('[\\\\/]+') + '[^"\'<>|\\r\\n]*', 'gi');
  return (value) => {
    let text = String(value ?? '');
    for (const secret of hidden) text = text.split(secret).join('<secret>');
    text = text.replace(REDACT_QUOTED_CREDENTIAL, '$1"<secret>"').replace(REDACT_RAW_CREDENTIAL, '$1<secret>');
    if (text.split('\n').some(omitSensitiveLine)) return '<redacted diagnostic entry>';
    text = text.replace(/\b(?:https?|wss?|file):\/\/[^\s"'<>]+/gi, '<url>');
    text = text.replace(REDACT_WINDOWS_PATH, '<path>');
    if (homePath) text = text.replace(homePath, '<path>');
    text = text.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '<email>');
    text = text.replace(/\b(?:Bearer\s+[A-Za-z0-9._~+\/-]+|(?:gh[pousr]_|github_pat_|npm_)[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9][A-Za-z0-9_-]{15,})/gi, '<secret>');
    text = text.replace(REDACT_LABELED_SECRET, '$1<secret>');
    for (const [pattern, mark] of words) text = text.replace(pattern, mark);
    return text;
  };
}

export const HANDOFF_ROUTE = '/dsh-computer-use-win/api/handoff';
export const HANDOFF_STREAM_ROUTE = '/dsh-computer-use-win/api/handoff/stream';
export const PRIVACY_CURTAIN_ERROR = 'WCU_PRIVACY_CURTAIN_ACTIVE';
export const HANDOFF_STATES = Object.freeze([
  'idle',
  'awaiting_human',
  'paused_by_user',
  'resuming_verify',
]);
export const HANDOFF_OPS = Object.freeze([
  'pause',
  'focus',
  'complete',
  'stop',
  'stop_verify',
  'approve_once',
  'disable_privacy_curtain',
]);
export const PASSWORD_CURTAIN_REASONS = Object.freeze([
  'desktop_password_field',
  'high_risk_credential_field',
  'password_manager',
  'credential_ui',
]);
const PASSWORD_CURTAIN_REASON_SET = new Set(PASSWORD_CURTAIN_REASONS);
export function isPasswordCurtainHandoff(record) {
  if (!record || typeof record !== 'object') return false;
  const reason = typeof record.reason === 'string' ? record.reason.trim().toLowerCase() : '';
  if (PASSWORD_CURTAIN_REASON_SET.has(reason)) return true;
  if (reason) return false;
  const code = typeof record.sourceCode === 'string' ? record.sourceCode.trim().toUpperCase() : '';
  return code === 'DESKTOP_PASSWORD_FIELD_BLOCKED';
}
const INBOX_UNLOCK_OPS = Object.freeze([
  'desktop_unlocked',
  'secure_desktop_exited',
]);
export const SECURE_DESKTOP_HANDOFF_KINDS = Object.freeze([
  'lock_screen',
  'uac_prompt',
]);
export const DESKTOP_CLASS_A_REASONS = Object.freeze([
  'desktop_password_field',
  'uipi_elevated',
  'secure_desktop',
  'credential_ui',
  'external_protocol_dialog',
  'hidden_desktop_modal',
  'high_risk_credential_field',
  'uac_prompt',
  'windows_security_dialog',
  'password_manager',
  'lock_screen',
  'confirm_overwrite',
  'confirm_exit',
  'confirm_choice',
  'print_dialog',
  'os_print_dialog',
]);
const DESKTOP_CLASS_A_REASON_SET = new Set(DESKTOP_CLASS_A_REASONS);
export function isDesktopClassAReason(reason) {
  return typeof reason === 'string' && DESKTOP_CLASS_A_REASON_SET.has(reason.trim().toLowerCase());
}
const SECURE_DESKTOP_KIND_REASON_SET = new Set([
  'lock_screen',
  'uac_prompt',
  'secure_desktop',
  'windows_security_dialog',
  'desktop_locked',
  'workstation_locked',
  'session_locked',
  'screen_locked',
  'uac',
  'consent_ui',
]);
const LOCK_SCREEN_PROCESS_RE = /^(?:lockapp|logonui)(?:\.exe)?$/i;
const UAC_PROCESS_RE = /^consent(?:\.exe)?$/i;
const LOCK_SCREEN_HINT_RE = /\b(?:lock\s*screen|workstation\s*locked|session\s*locked|screen\s*locked|desktop_locked|lockapp|logonui|wcu_desktop_locked|guest_desktop_locked)\b|锁屏|屏幕已锁定/i;
const UAC_HINT_RE = /\b(?:uac|uac_prompt|user\s*account\s*control|consent\.exe|consent_ui|elevation\s*prompt|wcu_uac_prompt)\b|用户账户控制/i;

function normalizeSecureDesktopKindToken(raw) {
  if (typeof raw !== 'string') return null;
  const norm = raw.trim().toLowerCase();
  if (!norm) return null;
  if (norm === 'lock_screen' || norm === 'desktop_locked' || norm === 'workstation_locked' || norm === 'session_locked' || norm === 'screen_locked') {
    return 'lock_screen';
  }
  if (norm === 'uac_prompt' || norm === 'uac' || norm === 'consent_ui' || norm === 'elevation_prompt') {
    return 'uac_prompt';
  }
  return null;
}

export function classifySecureDesktopHandoffKind(input) {
  if (typeof input === 'string') {
    return normalizeSecureDesktopKindToken(input);
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const rawReason = typeof input.reason === 'string' ? input.reason.trim().toLowerCase() : '';
  if (rawReason && !SECURE_DESKTOP_KIND_REASON_SET.has(rawReason)) {
    return null;
  }
  const explicitKind =
    normalizeSecureDesktopKindToken(input.handoffKind) ??
    normalizeSecureDesktopKindToken(input.secureDesktopKind) ??
    normalizeSecureDesktopKindToken(input.desktopKind) ??
    normalizeSecureDesktopKindToken(rawReason);
  if (explicitKind) return explicitKind;

  const where = input.where && typeof input.where === 'object' ? input.where : {};
  const proc = String(where.processName ?? input.processName ?? '').trim();
  if (UAC_PROCESS_RE.test(proc)) return 'uac_prompt';
  if (LOCK_SCREEN_PROCESS_RE.test(proc)) return 'lock_screen';

  const signals = [
    input.sourceCode,
    input.desktopState,
    where.windowTitle,
    where.windowClass,
    where.title,
    input.whatToDo?.headline,
    input.whatToDo?.instruction,
  ]
    .filter((v) => typeof v === 'string' && v.trim())
    .join(' ');
  if (!signals) return null;
  const hasLock = LOCK_SCREEN_HINT_RE.test(signals);
  const hasUac = UAC_HINT_RE.test(signals);
  if (hasLock && !hasUac) return 'lock_screen';
  if (hasUac && !hasLock) return 'uac_prompt';
  return null;
}
export const USER_HANDOFF_COMPLETED_RULE =
  'USER_HANDOFF_COMPLETED: The user completed the manual action. Do NOT replay the previous write action automatically. First run a read-only observation (snapshot / accessibility_tree / list_windows) to verify the current page/window state before deciding the next step.';
export const MANUAL_RESUME_PROMPTS = Object.freeze({
  zh: '我已完成刚才的手动操作，请先只读查看当前页面状态核对结果，不要重复提交，然后继续后续步骤。',
  en: 'I have completed the manual action. Please inspect the current page/window state read-only first without re-submitting, then continue.',
});
export const MANUAL_RESUME_PROMPT = MANUAL_RESUME_PROMPTS.zh;
export function getManualResumePrompt(locale) {
  if (typeof locale === 'string' && locale.trim().toLowerCase().startsWith('en')) {
    return MANUAL_RESUME_PROMPTS.en;
  }
  return MANUAL_RESUME_PROMPTS.zh;
}

const HANDOFF_FILE = 'handoff.json';
const INBOX_DIR = 'handoff-inbox';
const INBOX_JSONL_FILE = 'handoff-inbox.jsonl';
const MAX_BODY_BYTES = 16 * 1024;
const MAX_INBOX_JSONL_BYTES = 1024 * 1024;
const MAX_INBOX_JSONL_LINE_BYTES = MAX_BODY_BYTES;
const MAX_CONSUMED_INBOX_IDS = 256;
const MAX_APPROVAL_TOKENS = 64;
const MAX_HISTORY = 64;
const DEFAULT_HEARTBEAT_MS = 25000;
const DEFAULT_ACTIVE_POLL_MS = 200;
const DEFAULT_IDLE_POLL_MS = 800;
const FULL_DIR_SCAN_FALLBACK_MS = 5000;
const CROSS_CHANNEL_DEDUP_WINDOW_MS = 5000;
const APPROVAL_TTL_MS = 2 * 60 * 1000;
const BUSY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
export const CLASS_A_REASONS = Object.freeze([
  'password',
  'otp',
  '2fa',
  '2fa_code',
  'captcha',
  'payment_credential',
  'file_chooser',
  'native_dialog',
  'beforeunload',
  'class_a',
  'desktop_password_field',
  'uipi_elevated',
  'secure_desktop',
  'credential_ui',
  'external_protocol_dialog',
  'hidden_desktop_modal',
  'high_risk_credential_field',
  'uac_prompt',
  'windows_security_dialog',
  'password_manager',
  'lock_screen',
  'confirm_overwrite',
  'confirm_exit',
  'confirm_choice',
  'print_dialog',
  'os_print_dialog',
]);
const CLASS_A_REASON_SET = new Set(CLASS_A_REASONS);
export function isClassAReason(reason) {
  return typeof reason === 'string' && CLASS_A_REASON_SET.has(reason.trim().toLowerCase());
}
const ALLOWED_POST_KEYS = Object.freeze(['op', 'handoffId', 'revision', 'source', 'sessionId', 'reason', 'locale']);
const ALLOWED_COMPLETE_SOURCES = new Set([
  'slash_command',
  'chat_card',
  'composer_menu',
  'quick_palette',
  'global_dock',
  'settings_ui',
  'sidebar',
  'desktop_overlay',
  'native_overlay',
  'overlay',
  'extension_sidebar',
  'extension',
  'popup',
  'sidepanel',
  'side_panel',
  'inbox',
]);
const GLOBAL_UI_COMPLETE_SOURCES = new Set([
  'quick_palette',
  'global_dock',
  'sidebar',
]);
const LOCAL_OUT_OF_BAND_SOURCES = new Set([
  'desktop_overlay',
  'native_overlay',
  'overlay',
  'extension_sidebar',
  'extension',
  'popup',
  'sidepanel',
  'side_panel',
  'inbox',
]);
const LOCAL_EMERGENCY_STOP_SOURCES = new Set([
  'native_overlay',
  'desktop_overlay',
  'overlay',
  'hotkey',
  'escape_hotkey',
  'native_hotkey',
  'global_hotkey',
  'takeover_hotkey',
]);
const ALLOWED_STOP_SOURCES = new Set([
  ...ALLOWED_COMPLETE_SOURCES,
  ...LOCAL_EMERGENCY_STOP_SOURCES,
]);
const CHAT_SESSION_SCOPED_SOURCES = new Set([
  'chat_card',
  'slash_command',
  'composer_menu',
]);
const VALID_RISK_LEVELS = new Set(['low', 'medium', 'high']);
const VALID_OUTCOME_STATES = new Set(['not_dispatched', 'dispatched_unverified']);
const VALID_SUSPEND_MODES = new Set(['in_turn_middleware', 'turn_ended_manual_resume']);

function pauseSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* busy wait fallback */ }
  }
}

function replaceFileSync(from, to) {
  for (let delay = 10, waited = 0; ; delay = Math.min(delay * 2, 100)) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (!BUSY_CODES.has(error?.code) || waited >= 1000) throw error;
      pauseSync(delay);
      waited += delay;
    }
  }
}

function writeAtomicJsonSync(file, value) {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`);
  const payload = JSON.stringify(value, (_k, v) => (typeof v === 'string' ? v.toWellFormed() : v), 2) + '\n';
  try {
    try {
      writeFileSync(tmp, payload, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      mkdirSync(dir, { recursive: true });
      writeFileSync(tmp, payload, 'utf8');
    }
    replaceFileSync(tmp, file);
  } catch (error) {
    try { unlinkSync(tmp); } catch {}
    throw error;
  }
}

function readRegularJsonSync(file) {
  for (let attempt = 0; ; attempt++) {
    try {
      const info = lstatSync(file);
      if (info.isSymbolicLink() || !info.isFile()) return { ok: false, reason: 'not_regular_file' };
      if (info.size > MAX_INBOX_JSONL_BYTES) return { ok: false, reason: 'file_too_large' };
      const raw = readFileSync(file, 'utf8');
      return { ok: true, value: JSON.parse(raw) };
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: false, reason: 'enoent' };
      if (BUSY_CODES.has(error?.code) && attempt < 4) {
        pauseSync(10 * (attempt + 1));
        continue;
      }
      return { ok: false, reason: 'read_error', error };
    }
  }
}

function clipText(value, max = 300) {
  const s = String(value ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function normalizeHandoffSource(raw, fallback = 'unknown') {
  const cleaned = typeof raw === 'string' && raw.trim() ? clipText(raw, 64) : fallback;
  return cleaned === 'side_panel' ? 'sidepanel' : cleaned;
}

function sanitizeWhereFields(target, redact) {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return null;
  const out = {};
  if (typeof target.surface === 'string' && target.surface.trim()) out.surface = clipText(target.surface, 64);
  if (typeof target.origin === 'string' && target.origin.trim()) {
    try {
      const parsed = new URL(target.origin.trim());
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        out.origin = parsed.origin;
        out.domain = parsed.hostname;
      }
    } catch {
      out.origin = clipText(redact(target.origin), 120);
    }
  }
  if (typeof target.domain === 'string' && target.domain.trim() && !out.domain) out.domain = clipText(target.domain, 120);
  if (typeof target.url === 'string' && target.url.trim()) {
    try {
      const parsed = new URL(target.url.trim());
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        out.url = clipText(`${parsed.origin}${parsed.pathname}`, 240);
        if (!out.origin) out.origin = parsed.origin;
        if (!out.domain) out.domain = parsed.hostname;
      }
    } catch {
      out.url = clipText(redact(target.url), 240);
    }
  }
  if (typeof target.title === 'string' && target.title.trim()) out.title = clipText(redact(target.title), 160);
  if (typeof target.browserTab === 'string' && target.browserTab.trim()) out.browserTab = clipText(target.browserTab, 64);
  if (typeof target.parentBrowserTab === 'string' && target.parentBrowserTab.trim()) out.parentBrowserTab = clipText(target.parentBrowserTab, 64);
  if (typeof target.openerTabKey === 'string' && target.openerTabKey.trim()) out.openerTabKey = clipText(target.openerTabKey, 64);
  if (typeof target.browserKey === 'string' && target.browserKey.trim()) out.browserKey = clipText(target.browserKey, 64);
  if (typeof target.browserApp === 'string' && target.browserApp.trim()) out.browserApp = clipText(target.browserApp, 32);
  if (typeof target.windowTitle === 'string' && target.windowTitle.trim()) out.windowTitle = clipText(redact(target.windowTitle), 160);
  if (typeof target.windowClass === 'string' && target.windowClass.trim()) out.windowClass = clipText(target.windowClass, 64);
  if (typeof target.processName === 'string' && target.processName.trim()) out.processName = clipText(target.processName, 64);
  if (target.nativeWindowHandle !== undefined && target.nativeWindowHandle !== null && String(target.nativeWindowHandle).trim()) {
    out.nativeWindowHandle = clipText(String(target.nativeWindowHandle), 64);
  }
  if (target.ownerWindowHandle !== undefined && target.ownerWindowHandle !== null && String(target.ownerWindowHandle).trim()) {
    out.ownerWindowHandle = clipText(String(target.ownerWindowHandle), 64);
  }
  if (target.ownerHwnd !== undefined && target.ownerHwnd !== null && String(target.ownerHwnd).trim()) {
    out.ownerHwnd = clipText(String(target.ownerHwnd), 64);
  }
  if (target.transient === true) out.transient = true;
  if (typeof target.expectedState === 'string' && target.expectedState.trim()) {
    out.expectedState = clipText(redact(target.expectedState), 160);
  } else if (target.expectedState && typeof target.expectedState === 'object' && !Array.isArray(target.expectedState)) {
    const cleanExpected = {};
    for (const [k, v] of Object.entries(target.expectedState).slice(0, 8)) {
      const key = clipText(String(k ?? ''), 48);
      if (!key) continue;
      if (typeof v === 'boolean') cleanExpected[key] = v;
      else if (typeof v === 'number' && Number.isFinite(v)) cleanExpected[key] = v;
      else if (typeof v === 'string' && v.trim()) cleanExpected[key] = clipText(redact(v), 120);
    }
    if (Object.keys(cleanExpected).length) out.expectedState = cleanExpected;
  }
  return Object.keys(out).length ? out : null;
}

function sanitizeWhere(where, redact, topLevelFallback = null) {
  const base = sanitizeWhereFields(where, redact);
  const nestedFallback = where && typeof where === 'object' && !Array.isArray(where) && where.fallbackVerifyTarget !== undefined
    ? sanitizeWhereFields(where.fallbackVerifyTarget, redact)
    : null;
  const fallback = nestedFallback ?? sanitizeWhereFields(topLevelFallback, redact);
  if (!base && !fallback) return null;
  const out = base ? { ...base } : {};
  if (fallback) out.fallbackVerifyTarget = fallback;
  return Object.keys(out).length ? out : null;
}

function extractFallbackVerifyTarget(where) {
  if (!where || typeof where !== 'object' || Array.isArray(where)) return null;
  if (where.fallbackVerifyTarget && typeof where.fallbackVerifyTarget === 'object' && !Array.isArray(where.fallbackVerifyTarget)) {
    const fb = clone(where.fallbackVerifyTarget);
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

export function getHandoffVerifyTargets(recordOrWhere) {
  if (!recordOrWhere || typeof recordOrWhere !== 'object') return [];
  const primary = recordOrWhere.verifyTarget && typeof recordOrWhere.verifyTarget === 'object'
    ? clone(recordOrWhere.verifyTarget)
    : (recordOrWhere.where && typeof recordOrWhere.where === 'object'
      ? clone(recordOrWhere.where)
      : clone(recordOrWhere));
  const targets = [];
  if (primary && typeof primary === 'object' && !Array.isArray(primary)) {
    const ownKeys = Object.keys(primary).filter((k) => k !== 'fallbackVerifyTarget');
    if (ownKeys.length) {
      targets.push(primary);
    }
  }
  const explicitFallback = recordOrWhere.fallbackVerifyTarget && typeof recordOrWhere.fallbackVerifyTarget === 'object'
    ? extractFallbackVerifyTarget({ fallbackVerifyTarget: recordOrWhere.fallbackVerifyTarget })
    : extractFallbackVerifyTarget(primary);
  if (explicitFallback) {
    targets.push(explicitFallback);
  }
  return targets;
}

function sanitizeWhatToDo(whatToDo, redact) {
  if (!whatToDo || typeof whatToDo !== 'object' || Array.isArray(whatToDo)) return null;
  const out = {};
  if (typeof whatToDo.headline === 'string' && whatToDo.headline.trim()) out.headline = clipText(redact(whatToDo.headline), 180);
  if (typeof whatToDo.instruction === 'string' && whatToDo.instruction.trim()) out.instruction = clipText(redact(whatToDo.instruction), 400);
  if (whatToDo.riskHighlights && typeof whatToDo.riskHighlights === 'object' && !Array.isArray(whatToDo.riskHighlights)) {
    const rh = {};
    const raw = whatToDo.riskHighlights;
    if (typeof raw.targetControl === 'string' && raw.targetControl.trim()) rh.targetControl = clipText(redact(raw.targetControl), 160);
    if (typeof raw.destination === 'string' && raw.destination.trim()) rh.destination = clipText(redact(raw.destination), 160);
    if (Array.isArray(raw.outboundSummary)) {
      rh.outboundSummary = raw.outboundSummary.slice(0, 10).map((item) => clipText(redact(String(item ?? '')), 160)).filter(Boolean);
    }
    if (typeof raw.irreversibleConsequence === 'string' && raw.irreversibleConsequence.trim()) {
      rh.irreversibleConsequence = clipText(redact(raw.irreversibleConsequence), 240);
    }
    if (Object.keys(rh).length) out.riskHighlights = rh;
  }
  return Object.keys(out).length ? out : null;
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function makeAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const msg = typeof signal?.reason === 'string' && signal.reason ? signal.reason : 'Handoff wait aborted';
  const err = new Error(msg);
  err.name = 'AbortError';
  return err;
}

function exactKeys(obj, allowed) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  return Object.keys(obj).every((key) => allowed.includes(key));
}

function isBlockingState(state) {
  return state === 'awaiting_human' || state === 'paused_by_user';
}

function hashApprovalToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

function formatApprovalTokenDigest(tokenHash) {
  return `sha256:${String(tokenHash).slice(0, 16)}`;
}

function sanitizePublicRecord(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const copy = clone(rec);
  if (Object.prototype.hasOwnProperty.call(copy, 'approvalToken')) {
    if (typeof copy.approvalToken === 'string' && copy.approvalToken) {
      if (copy.hasApprovalToken === undefined) copy.hasApprovalToken = true;
      if (!copy.approvalTokenDigest) {
        copy.approvalTokenDigest = formatApprovalTokenDigest(hashApprovalToken(copy.approvalToken));
      }
    }
    delete copy.approvalToken;
  }
  return copy;
}

function hasSameOriginBrowserProof(request) {
  const headers = request?.headers ?? {};
  const host = String(headers.host ?? '').trim();
  const origin = String(headers.origin ?? '').trim();
  const secFetchSite = String(headers['sec-fetch-site'] ?? '').trim().toLowerCase();
  if (!host || !origin || secFetchSite !== 'same-origin') return false;
  try {
    const parsedOrigin = new URL(origin);
    if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') return false;
    const parsedHost = new URL(`${parsedOrigin.protocol}//${host}`);
    return parsedOrigin.host.toLowerCase() === parsedHost.host.toLowerCase();
  } catch {
    return false;
  }
}

export function buildHandoffResumePayload(record = {}, options = {}) {
  const outcomeState = record?.outcomeState === 'dispatched_unverified'
    ? 'dispatched_unverified'
    : 'not_dispatched';
  const manualResumeRequired = record?.suspendMode === 'turn_ended_manual_resume';
  const resolvedLocale = typeof options === 'string'
    ? options
    : (options?.locale ?? record?.locale);
  const manualResumePrompt = manualResumeRequired
    ? getManualResumePrompt(resolvedLocale)
    : undefined;
  const fallbackVerifyTarget = record?.fallbackVerifyTarget
    ? clone(record.fallbackVerifyTarget)
    : extractFallbackVerifyTarget(record?.verifyTarget ?? record?.where);
  return {
    ok: true,
    handoffCompleted: true,
    code: 'USER_HANDOFF_COMPLETED',
    handoffId: typeof record?.handoffId === 'string' ? record.handoffId : null,
    previousActionState: outcomeState,
    replayPreviousWrite: false,
    readOnlyVerifyRequired: true,
    manualResumeRequired,
    ...(manualResumePrompt ? { manualResumePrompt } : {}),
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

const MAX_PRIVACY_CURTAIN_CACHE = 16;
const privacyCurtainCache = new Map();

function privacyCurtainCacheKey(file) {
  return path.resolve(file).toLowerCase();
}

function invalidatePrivacyCurtainCache(file) {
  if (typeof file !== 'string' || !file) return;
  privacyCurtainCache.delete(privacyCurtainCacheKey(file));
}

export function readPrivacyCurtain(controlDir) {
  const inactive = {
    active: false,
    privacyCurtain: false,
    state: 'idle',
    handoffId: null,
    sessionId: null,
    revision: 0,
    reason: null,
  };
  if (typeof controlDir !== 'string' || !controlDir) return inactive;
  const file = path.join(controlDir, HANDOFF_FILE);
  const cacheKey = privacyCurtainCacheKey(file);
  let statSig = null;
  try {
    const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (info === undefined) {
      privacyCurtainCache.delete(cacheKey);
      return inactive;
    }
    if (info.isSymbolicLink() || !info.isFile() || info.size > BigInt(MAX_INBOX_JSONL_BYTES)) {
      privacyCurtainCache.delete(cacheKey);
      return {
        ...inactive,
        active: true,
        privacyCurtain: true,
        state: 'awaiting_human',
        reason: 'corrupt_handoff_state',
        error: PRIVACY_CURTAIN_ERROR,
      };
    }
    statSig = `${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}`;
    const cached = privacyCurtainCache.get(cacheKey);
    if (cached && cached.sig === statSig) {
      return { ...cached.result };
    }
  } catch {
    privacyCurtainCache.delete(cacheKey);
  }

  const res = readRegularJsonSync(file);
  if (!res.ok) {
    privacyCurtainCache.delete(cacheKey);
    if (res.reason === 'enoent') return inactive;
    return {
      ...inactive,
      active: true,
      privacyCurtain: true,
      state: 'awaiting_human',
      reason: 'corrupt_handoff_state',
      error: PRIVACY_CURTAIN_ERROR,
    };
  }
  const data = res.value;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    if (statSig) {
      privacyCurtainCache.set(cacheKey, { sig: statSig, result: inactive });
      if (privacyCurtainCache.size > MAX_PRIVACY_CURTAIN_CACHE) {
        privacyCurtainCache.delete(privacyCurtainCache.keys().next().value);
      }
    }
    return { ...inactive };
  }
  const state = HANDOFF_STATES.includes(data.state) ? data.state : 'idle';
  const active = data.privacyCurtain === true || isBlockingState(state);
  const record = data.active ?? data.current ?? null;
  const result = {
    active,
    privacyCurtain: active,
    state,
    handoffId: typeof data.handoffId === 'string' ? data.handoffId : (typeof record?.handoffId === 'string' ? record.handoffId : null),
    sessionId: typeof data.sessionId === 'string' ? data.sessionId : (typeof record?.sessionId === 'string' ? record.sessionId : null),
    revision: Number.isSafeInteger(data.revision) && data.revision >= 0 ? data.revision : 0,
    reason: typeof record?.reason === 'string' ? record.reason : (typeof data.reason === 'string' ? data.reason : null),
    ...(active ? { error: PRIVACY_CURTAIN_ERROR } : {}),
  };
  if (statSig) {
    privacyCurtainCache.set(cacheKey, { sig: statSig, result });
    if (privacyCurtainCache.size > MAX_PRIVACY_CURTAIN_CACHE) {
      privacyCurtainCache.delete(privacyCurtainCache.keys().next().value);
    }
  }
  return { ...result };
}

export async function writeHandoffInboxAction(controlDir, action) {
  if (typeof controlDir !== 'string' || !controlDir) {
    throw new Error('INVALID_CONTROL_DIR: controlDir must be a non-empty path');
  }
  if (!action || typeof action !== 'object' || Array.isArray(action)) {
    throw new Error('INVALID_ACTION: action must be an object');
  }
  const op = action.op ?? action.action;
  if (typeof op !== 'string' || (!HANDOFF_OPS.includes(op) && !INBOX_UNLOCK_OPS.includes(op))) {
    throw new Error(`UNSUPPORTED_OP: ${String(op)}`);
  }
  const inboxDir = path.join(controlDir, INBOX_DIR);
  mkdirSync(inboxDir, { recursive: true });
  const id = randomUUID();
  const createdAt = Date.now();
  const payload = {
    id,
    op,
    createdAt,
    ...(typeof action.handoffId === 'string' && action.handoffId ? { handoffId: action.handoffId } : {}),
    ...(Number.isSafeInteger(action.revision) && action.revision >= 0 ? { revision: action.revision } : {}),
    ...(typeof action.source === 'string' && action.source ? { source: clipText(action.source, 64) } : {}),
    ...(typeof action.sessionId === 'string' && action.sessionId ? { sessionId: clipText(action.sessionId, 128) } : {}),
    ...(typeof action.reason === 'string' && action.reason ? { reason: clipText(action.reason, 200) } : {}),
    ...(typeof action.locale === 'string' && action.locale.trim() ? { locale: clipText(action.locale, 32) } : {}),
    ...(INBOX_UNLOCK_OPS.includes(op) && typeof action.handoffKind === 'string' && action.handoffKind
      ? { handoffKind: clipText(action.handoffKind, 32) }
      : {}),
    ...(INBOX_UNLOCK_OPS.includes(op) && typeof action.verifyReason === 'string' && action.verifyReason
      ? { verifyReason: clipText(action.verifyReason, 120) }
      : {}),
    ...(INBOX_UNLOCK_OPS.includes(op) && Number.isFinite(action.unlockDetectedAt) && action.unlockDetectedAt > 0
      ? { unlockDetectedAt: Math.trunc(action.unlockDetectedAt) }
      : {}),
  };
  const fileName = `${String(createdAt).padStart(14, '0')}-${id}.json`;
  const file = path.join(inboxDir, fileName);
  writeAtomicJsonSync(file, payload);
  return { file, id, action: payload };
}

export function createHandoffStore({
  controlDir = null,
  onStateChange,
  onFocusTarget,
  onStopTurn,
  probeDesktopUnlock,
  now = Date.now,
  redact = makeDefaultHandoffRedactor(),
  locale,
  getLocale,
  watchInbox = false,
  pollIntervalMs = DEFAULT_ACTIVE_POLL_MS,
  idlePollIntervalMs,
} = {}) {
  function resolveStoreLocale(explicitLocale, recordLocale) {
    if (typeof explicitLocale === 'string' && explicitLocale.trim()) return clipText(explicitLocale, 32);
    if (typeof recordLocale === 'string' && recordLocale.trim()) return clipText(recordLocale, 32);
    if (typeof getLocale === 'function') {
      try {
        const val = getLocale();
        if (typeof val === 'string' && val.trim()) return clipText(val, 32);
      } catch {}
    }
    if (typeof locale === 'string' && locale.trim()) return clipText(locale, 32);
    return undefined;
  }
  let state = 'idle';
  let epoch = 0;
  let globalRevision = 0;
  let current = null;
  let lastResolved = null;
  const resolvedHistory = new Map();
  const approvalTokens = new Map(); // sha256(token) -> { tokenHash, handoffId, sessionId, expiresAt, consumed, createdAt }
  const consumedInboxIds = new Set();
  const waiters = new Map();
  const subscribers = new Set();
  let watcher = null;
  let controlWatcher = null;
  let pollTimer = null;
  let watching = false;
  let activePollMs = Math.max(20, Number.isFinite(pollIntervalMs) ? pollIntervalMs : DEFAULT_ACTIVE_POLL_MS);
  let idlePollMs = Math.max(
    activePollMs,
    Number.isFinite(idlePollIntervalMs)
      ? idlePollIntervalMs
      : (activePollMs < DEFAULT_ACTIVE_POLL_MS ? activePollMs * 4 : DEFAULT_IDLE_POLL_MS),
  );
  let scheduledPollMs = 0;
  let closed = false;
  let unlockProbeInFlight = false;

  // Incremental JSONL cursor & lightweight stat/mtime tracking (G4-1 + W6R-02).
  let inboxJsonlOffset = 0;
  let inboxJsonlIno = null;
  let inboxJsonlMtimeMs = -1;
  let inboxJsonlSize = -1;
  let inboxDirDirty = true;
  let lastCleanInboxDirMtimeMs = -1;
  let lastFullInboxDirScanAt = 0;
  let watchReaddirCount = 0;
  let watchSkippedReaddirCount = 0;
  let watchPollCount = 0;

  const handoffFile = controlDir ? path.join(controlDir, HANDOFF_FILE) : null;
  const inboxDir = controlDir ? path.join(controlDir, INBOX_DIR) : null;
  const inboxJsonlFile = controlDir ? path.join(controlDir, INBOX_JSONL_FILE) : null;

  function pruneApprovalTokens() {
    const t = now();
    for (const [hash, entry] of approvalTokens) {
      if (t > entry.expiresAt) {
        approvalTokens.delete(hash);
      }
    }
    while (approvalTokens.size > MAX_APPROVAL_TOKENS) {
      approvalTokens.delete(approvalTokens.keys().next().value);
    }
  }

  function invalidateApprovalTokensForHandoff(targetHandoffId) {
    if (!targetHandoffId) return;
    for (const [hash, entry] of approvalTokens) {
      if (entry.handoffId === targetHandoffId) {
        approvalTokens.delete(hash);
      }
    }
  }

  function rememberConsumedInboxId(id) {
    if (typeof id !== 'string' || !id) return;
    consumedInboxIds.delete(id);
    consumedInboxIds.add(id);
    while (consumedInboxIds.size > MAX_CONSUMED_INBOX_IDS) {
      consumedInboxIds.delete(consumedInboxIds.values().next().value);
    }
  }

  function recordHistory(rec) {
    if (!rec?.handoffId) return;
    const clean = sanitizePublicRecord(rec);
    resolvedHistory.delete(clean.handoffId);
    resolvedHistory.set(clean.handoffId, clean);
    while (resolvedHistory.size > MAX_HISTORY) {
      resolvedHistory.delete(resolvedHistory.keys().next().value);
    }
  }

  function buildSnapshot(filterSessionId) {
    const filterId = typeof filterSessionId === 'string' && filterSessionId.trim()
      ? filterSessionId.trim()
      : null;
    const blocking = current && isBlockingState(state) ? sanitizePublicRecord(current) : null;
    const bySession = {};
    if (blocking?.sessionId && (!filterId || blocking.sessionId === filterId)) {
      bySession[blocking.sessionId] = blocking;
    }
    if (!filterId) {
      return {
        ok: true,
        state,
        privacyCurtain: Boolean(blocking?.privacyCurtain),
        privacyCurtainOnly: false,
        handoffId: current?.handoffId ?? null,
        sessionId: current?.sessionId ?? null,
        epoch,
        revision: globalRevision,
        active: blocking,
        current: current ? sanitizePublicRecord(current) : null,
        bySession,
        lastResolved: lastResolved ? sanitizePublicRecord(lastResolved) : null,
      };
    }
    const currentMatches = Boolean(current && (!current.sessionId || current.sessionId === filterId));
    const blockingMatches = Boolean(blocking && (!blocking.sessionId || blocking.sessionId === filterId));
    const lastMatches = Boolean(lastResolved && (!lastResolved.sessionId || lastResolved.sessionId === filterId));
    return {
      ok: true,
      state: currentMatches ? state : 'idle',
      privacyCurtain: Boolean(blocking?.privacyCurtain),
      privacyCurtainOnly: Boolean(blocking?.privacyCurtain && !blockingMatches),
      handoffId: currentMatches ? (current?.handoffId ?? null) : null,
      sessionId: currentMatches ? (current?.sessionId ?? null) : null,
      epoch,
      revision: globalRevision,
      active: blockingMatches ? blocking : null,
      current: currentMatches ? sanitizePublicRecord(current) : null,
      bySession,
      lastResolved: lastMatches ? sanitizePublicRecord(lastResolved) : null,
    };
  }

  function persist() {
    if (!handoffFile) return;
    const snap = buildSnapshot();
    writeAtomicJsonSync(handoffFile, {
      v: 1,
      updatedAt: now(),
      state: snap.state,
      privacyCurtain: snap.privacyCurtain,
      handoffId: snap.handoffId,
      sessionId: snap.sessionId,
      epoch: snap.epoch,
      revision: snap.revision,
      active: snap.active,
      current: snap.current,
      lastResolved: snap.lastResolved,
      ...(inboxJsonlOffset > 0
        ? {
            inboxJsonlCursor: {
              offset: inboxJsonlOffset,
              ...(typeof inboxJsonlIno === 'number' && Number.isFinite(inboxJsonlIno) ? { ino: inboxJsonlIno } : {}),
            },
          }
        : {}),
    });
    invalidatePrivacyCurtainCache(handoffFile);
  }

  function emitChange() {
    const snap = buildSnapshot();
    if (typeof onStateChange === 'function') {
      try { onStateChange(snap); } catch {}
    }
    for (const listener of [...subscribers]) {
      try { listener(snap); } catch {}
    }
  }

  function isStoreActive() {
    return state !== 'idle' || waiters.size > 0;
  }

  function desiredPollMs() {
    return isStoreActive() ? activePollMs : idlePollMs;
  }

  function syncWatchRef() {
    const keepAlive = waiters.size > 0 && !closed;
    if (watcher) {
      if (keepAlive) watcher.ref?.();
      else watcher.unref?.();
    }
    if (controlWatcher) {
      if (keepAlive) controlWatcher.ref?.();
      else controlWatcher.unref?.();
    }
    if (watching && !closed && pollTimer && isStoreActive() && scheduledPollMs > activePollMs) {
      scheduleNextPoll();
      return;
    }
    if (pollTimer) {
      if (keepAlive) pollTimer.ref?.();
      else pollTimer.unref?.();
    }
  }

  function scheduleNextPoll() {
    if (!watching || closed) return;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    const delay = desiredPollMs();
    scheduledPollMs = delay;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      scheduledPollMs = 0;
      if (!watching || closed) return;
      try { pollInbox({ fromTimer: true }); } catch {}
      scheduleNextPoll();
    }, delay);
    const keepAlive = waiters.size > 0 && !closed;
    if (keepAlive) pollTimer.ref?.();
    else pollTimer.unref?.();
  }

  function settleWaiters(handoffId, resolution) {
    const set = waiters.get(handoffId);
    if (!set || !set.size) return;
    waiters.delete(handoffId);
    syncWatchRef();
    for (const entry of set) {
      entry.cleanup();
      entry.resolve(clone(resolution));
    }
  }

  // Hydrate persisted state across bridge restarts if controlDir already holds a valid handoff.json.
  if (handoffFile) {
    const existing = readRegularJsonSync(handoffFile);
    if (existing.ok && existing.value && typeof existing.value === 'object') {
      const saved = existing.value;
      let hadLegacyToken = false;
      if (Number.isSafeInteger(saved.epoch) && saved.epoch >= 0) epoch = saved.epoch;
      if (Number.isSafeInteger(saved.revision) && saved.revision >= 0) globalRevision = saved.revision;
      if (saved.inboxJsonlCursor && typeof saved.inboxJsonlCursor === 'object') {
        const savedOffset = saved.inboxJsonlCursor.offset;
        if (Number.isSafeInteger(savedOffset) && savedOffset >= 0) {
          inboxJsonlOffset = savedOffset;
        }
        if (typeof saved.inboxJsonlCursor.ino === 'number' && Number.isFinite(saved.inboxJsonlCursor.ino)) {
          inboxJsonlIno = saved.inboxJsonlCursor.ino;
        }
      }
      if (saved.lastResolved && typeof saved.lastResolved === 'object') {
        if (Object.prototype.hasOwnProperty.call(saved.lastResolved, 'approvalToken')) hadLegacyToken = true;
        lastResolved = sanitizePublicRecord(saved.lastResolved);
        recordHistory(lastResolved);
      }
      if (HANDOFF_STATES.includes(saved.state) && saved.state !== 'idle' && saved.current && typeof saved.current === 'object') {
        if (Object.prototype.hasOwnProperty.call(saved.current, 'approvalToken')) hadLegacyToken = true;
        state = saved.state;
        const hydrated = sanitizePublicRecord(saved.current);
        const hydratedKind = hydrated.handoffKind ?? classifySecureDesktopHandoffKind(hydrated);
        if (hydratedKind && !hydrated.handoffKind) {
          hydrated.handoffKind = hydratedKind;
          if (hydrated.autoResumeOnUnlock === undefined) hydrated.autoResumeOnUnlock = true;
        }
        if (!hydrated.fallbackVerifyTarget) {
          const derivedFb = extractFallbackVerifyTarget(hydrated.verifyTarget ?? hydrated.where);
          if (derivedFb) hydrated.fallbackVerifyTarget = derivedFb;
        }
        current = hydrated;
      }
      if (saved.active && typeof saved.active === 'object' && Object.prototype.hasOwnProperty.call(saved.active, 'approvalToken')) {
        hadLegacyToken = true;
      }
      // Scrub any legacy plaintext approvalToken that may exist in an older handoff.json.
      if (hadLegacyToken) {
        persist();
      }
    } else {
      persist();
    }
  }

  function requestHandoff(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const targetState = opts.state === 'paused_by_user' ? 'paused_by_user' : 'awaiting_human';
    const handoffId = typeof opts.handoffId === 'string' && /^hf_[A-Za-z0-9_-]{4,64}$/.test(opts.handoffId)
      ? opts.handoffId
      : `hf_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const explicitSecureKind =
      normalizeSecureDesktopKindToken(opts.handoffKind) ??
      normalizeSecureDesktopKindToken(opts.secureDesktopKind) ??
      normalizeSecureDesktopKindToken(opts.desktopKind);
    const reason = typeof opts.reason === 'string' && opts.reason.trim()
      ? clipText(redact(opts.reason), 120)
      : (targetState === 'paused_by_user' ? 'user_paused' : (explicitSecureKind || 'manual_intervention'));
    const riskLevel = VALID_RISK_LEVELS.has(opts.riskLevel) ? opts.riskLevel : 'medium';
    const outcomeState = VALID_OUTCOME_STATES.has(opts.outcomeState) ? opts.outcomeState : 'not_dispatched';
    const suspendMode = VALID_SUSPEND_MODES.has(opts.suspendMode) ? opts.suspendMode : 'in_turn_middleware';
    const sanitizedWhere = sanitizeWhere(opts.where, redact, opts.fallbackVerifyTarget);
    const sanitizedWhatToDo = sanitizeWhatToDo(opts.whatToDo, redact);
    const fallbackVerifyTarget = extractFallbackVerifyTarget(sanitizedWhere);
    const handoffKind = targetState === 'awaiting_human'
      ? classifySecureDesktopHandoffKind({
          reason,
          handoffKind: opts.handoffKind,
          secureDesktopKind: opts.secureDesktopKind,
          desktopKind: opts.desktopKind,
          sourceCode: opts.sourceCode,
          desktopState: opts.desktopState,
          where: sanitizedWhere,
          whatToDo: sanitizedWhatToDo,
        })
      : null;
    const isClassA = isClassAReason(reason) || Boolean(handoffKind);
    const allowApproveOnce = isClassA
      ? false
      : (typeof opts.allowApproveOnce === 'boolean' ? opts.allowApproveOnce : true);

    // RED-20: Settle any orphaned waiters & invalidate unused tokens from a superseded active handoff.
    const prevCurrent = current;
    if (prevCurrent && prevCurrent.handoffId && prevCurrent.handoffId !== handoffId) {
      invalidateApprovalTokensForHandoff(prevCurrent.handoffId);
      if (waiters.has(prevCurrent.handoffId)) {
        settleWaiters(prevCurrent.handoffId, {
          ok: false,
          superseded: true,
          handoffId: prevCurrent.handoffId,
          supersededBy: handoffId,
          op: 'superseded',
          state: targetState,
          handoff: sanitizePublicRecord(prevCurrent),
        });
      }
    }

    epoch += 1;
    globalRevision += 1;
    state = targetState;
    current = {
      handoffId,
      epoch,
      revision: globalRevision,
      sessionId: typeof opts.sessionId === 'string' && opts.sessionId.trim() ? clipText(opts.sessionId, 128) : null,
      turn: Number.isSafeInteger(opts.turn) && opts.turn >= 0 ? opts.turn : null,
      state: targetState,
      suspendMode,
      privacyCurtain: true,
      reason,
      ...(handoffKind
        ? {
            handoffKind,
            autoResumeOnUnlock: opts.autoResumeOnUnlock !== false,
          }
        : {}),
      riskLevel,
      outcomeState,
      allowApproveOnce,
      ...(typeof opts.locale === 'string' && opts.locale.trim() ? { locale: clipText(opts.locale, 32) } : {}),
      createdAt: now(),
      where: sanitizedWhere,
      ...(fallbackVerifyTarget ? { fallbackVerifyTarget } : {}),
      whatToDo: sanitizedWhatToDo,
      focusCount: 0,
      resolvedOp: null,
      resolvedBy: null,
      resolvedSource: null,
      resolvedAt: null,
    };

    persist();
    syncWatchRef();
    emitChange();
    return sanitizePublicRecord(current);
  }

  function validateStopAuthorization(record, input, context, effectiveSource) {
    const recordSessionId = typeof record?.sessionId === 'string' && record.sessionId.trim()
      ? record.sessionId.trim()
      : null;
    const trustedSessionId = typeof context?.trustedSessionId === 'string' && context.trustedSessionId.trim()
      ? context.trustedSessionId.trim()
      : null;
    const claimedSessionId = typeof input?.sessionId === 'string' && input.sessionId.trim()
      ? input.sessionId.trim()
      : null;
    const handoffId = typeof input?.handoffId === 'string' && input.handoffId.trim()
      ? input.handoffId.trim()
      : null;
    const matchedHandoffId = Boolean(handoffId && record?.handoffId && handoffId === record.handoffId);
    const isHttp = context?.channel === 'http';
    const isTrustedLocalEmergencyStop = !isHttp && LOCAL_EMERGENCY_STOP_SOURCES.has(effectiveSource);

    if (trustedSessionId && claimedSessionId && claimedSessionId !== trustedSessionId) {
      return { ok: false, error: 'HANDOFF_SESSION_MISMATCH' };
    }

    if (recordSessionId) {
      if (context?.requireTrustedSession) {
        if (!trustedSessionId || trustedSessionId !== recordSessionId) {
          return { ok: false, error: 'HANDOFF_SESSION_MISMATCH' };
        }
        return { ok: true };
      }
      if (trustedSessionId !== null) {
        if (trustedSessionId !== recordSessionId) {
          return { ok: false, error: 'HANDOFF_SESSION_MISMATCH' };
        }
        return { ok: true };
      }
      if (claimedSessionId !== null) {
        if (claimedSessionId !== recordSessionId) {
          return { ok: false, error: 'HANDOFF_SESSION_MISMATCH' };
        }
        if (isHttp && !ALLOWED_STOP_SOURCES.has(effectiveSource)) {
          return { ok: false, error: 'UNTRUSTED_SOURCE' };
        }
        return { ok: true };
      }
      // No sessionId supplied for a session-bound handoff:
      // Allow trusted local desktop emergency stop (native_overlay / desktop_overlay / hotkey via non-HTTP),
      // or an explicit matching handoffId from a recognized source. Never allow bare unauthenticated stop.
      if (isTrustedLocalEmergencyStop) {
        return { ok: true };
      }
      if (matchedHandoffId) {
        if (!ALLOWED_STOP_SOURCES.has(effectiveSource)) {
          return { ok: false, error: 'UNTRUSTED_SOURCE' };
        }
        return { ok: true };
      }
      return { ok: false, error: 'HANDOFF_SESSION_MISMATCH' };
    }

    // Unbound record (recordSessionId === null): still block bare unauthenticated HTTP stop.
    if (isHttp) {
      if (!ALLOWED_STOP_SOURCES.has(effectiveSource) && !trustedSessionId) {
        return { ok: false, error: 'UNTRUSTED_SOURCE' };
      }
      if (!matchedHandoffId && !trustedSessionId && !context?.hasSameOriginProof && !context?.allowUnboundSession) {
        return { ok: false, error: 'HANDOFF_SESSION_MISMATCH' };
      }
    }
    return { ok: true };
  }

  function applyStop({ handoffId, source, input = {}, context = {} }) {
    const effectiveSource = normalizeHandoffSource(source, 'unknown');

    // Case 1: Active blocking OR resuming_verify handoff (STOP preempts resuming_verify!).
    if (current && (!handoffId || current.handoffId === handoffId)) {
      const auth = validateStopAuthorization(current, input, context, effectiveSource);
      if (!auth.ok) {
        return { ok: false, applied: false, error: auth.error };
      }
      const overrodeResume = state === 'resuming_verify';
      globalRevision += 1;
      const stoppedRecord = sanitizePublicRecord({
        ...current,
        state: 'idle',
        privacyCurtain: false,
        revision: globalRevision,
        resolvedOp: 'stop',
        resolvedBy: 'stop',
        resolvedSource: effectiveSource,
        resolvedAt: now(),
        ...(overrodeResume ? { overrodeResume: true } : {}),
        ...(current.hasApprovalToken ? { hasApprovalToken: false, approvalConsumed: true } : {}),
      });
      const targetId = stoppedRecord.handoffId;
      invalidateApprovalTokensForHandoff(targetId);
      current = null;
      state = 'idle';
      lastResolved = stoppedRecord;
      recordHistory(stoppedRecord);
      persist();
      syncWatchRef();

      if (typeof onStopTurn === 'function') {
        try { onStopTurn(sanitizePublicRecord(stoppedRecord), { source: effectiveSource, overrodeResume, verificationOnly: input.op === 'stop_verify' }); } catch {}
      }

      const resolution = {
        ok: false,
        stopped: true,
        handoffId: targetId,
        op: 'stop',
        source: effectiveSource,
        state: 'idle',
        overrodeResume,
        handoff: sanitizePublicRecord(stoppedRecord),
      };
      settleWaiters(targetId, resolution);
      emitChange();

      return {
        ok: true,
        applied: true,
        op: 'stop',
        stopped: true,
        overrodeResume,
        handoff: sanitizePublicRecord(stoppedRecord),
      };
    }

    // Case 2: Already resolved handoff in history.
    if (handoffId && resolvedHistory.has(handoffId)) {
      const prev = resolvedHistory.get(handoffId);
      const auth = validateStopAuthorization(prev, input, context, effectiveSource);
      if (!auth.ok) {
        return { ok: false, applied: false, error: auth.error };
      }
      if (prev.resolvedOp === 'stop') {
        return {
          ok: true,
          applied: false,
          op: 'stop',
          stopped: true,
          alreadyResolvedBy: prev.resolvedSource,
          resolution: 'stop',
          handoff: sanitizePublicRecord(prev),
        };
      }
      // STOP ALWAYS beats a prior complete/approve_once even after settling to idle.
      invalidateApprovalTokensForHandoff(handoffId);
      globalRevision += 1;
      const upgraded = sanitizePublicRecord({
        ...prev,
        revision: globalRevision,
        resolvedOp: 'stop',
        resolvedBy: 'stop',
        resolvedSource: effectiveSource,
        resolvedAt: now(),
        overrodeResume: true,
        ...(prev.hasApprovalToken ? { hasApprovalToken: false, approvalConsumed: true } : {}),
      });
      lastResolved = upgraded;
      recordHistory(upgraded);
      persist();
      if (typeof onStopTurn === 'function') {
        try { onStopTurn(sanitizePublicRecord(upgraded), { source: effectiveSource, overrodeResume: true }); } catch {}
      }
      emitChange();
      return {
        ok: true,
        applied: true,
        op: 'stop',
        stopped: true,
        overrodeResume: true,
        handoff: sanitizePublicRecord(upgraded),
      };
    }

    // Case 3: Global emergency stop while idle (no handoffId specified).
    if (!handoffId) {
      const isHttp = context?.channel === 'http';
      const trustedSessionId = typeof context?.trustedSessionId === 'string' && context.trustedSessionId.trim()
        ? context.trustedSessionId.trim()
        : null;
      const claimedSessionId = typeof input?.sessionId === 'string' && input.sessionId.trim()
        ? input.sessionId.trim()
        : null;
      if (trustedSessionId && claimedSessionId && claimedSessionId !== trustedSessionId) {
        return { ok: false, applied: false, error: 'HANDOFF_SESSION_MISMATCH' };
      }
      if (context?.requireTrustedSession && !trustedSessionId) {
        return { ok: false, applied: false, error: 'HANDOFF_SESSION_MISMATCH' };
      }
      if (isHttp && !trustedSessionId && !context?.hasSameOriginProof && !context?.allowUnboundSession) {
        return { ok: false, applied: false, error: 'HANDOFF_SESSION_MISMATCH' };
      }
      const stopScopeSession = trustedSessionId || claimedSessionId || null;
      if (typeof onStopTurn === 'function') {
        try {
          onStopTurn(stopScopeSession ? { sessionId: stopScopeSession } : null, {
            source: effectiveSource,
            overrodeResume: false,
          });
        } catch {}
      }
      return { ok: true, applied: false, op: 'stop', stopped: true, handoff: null };
    }

    return { ok: false, applied: false, error: 'HANDOFF_NOT_FOUND' };
  }

  function validateSessionBinding(record, input, context, effectiveSource) {
    const recordSessionId = typeof record?.sessionId === 'string' && record.sessionId.trim()
      ? record.sessionId.trim()
      : null;
    const trustedSessionId = typeof context?.trustedSessionId === 'string' && context.trustedSessionId.trim()
      ? context.trustedSessionId.trim()
      : null;
    const claimedSessionId = typeof input?.sessionId === 'string' && input.sessionId.trim()
      ? input.sessionId.trim()
      : null;

    if (trustedSessionId && claimedSessionId && claimedSessionId !== trustedSessionId) {
      return { ok: false, error: 'HANDOFF_SESSION_MISMATCH' };
    }
    if (context?.requireTrustedSession) {
      if (recordSessionId && (!trustedSessionId || trustedSessionId !== recordSessionId)) {
        return { ok: false, error: 'HANDOFF_SESSION_MISMATCH' };
      }
      return { ok: true };
    }
    if (recordSessionId) {
      if (trustedSessionId !== null) {
        if (trustedSessionId !== recordSessionId) {
          return { ok: false, error: 'HANDOFF_SESSION_MISMATCH' };
        }
        return { ok: true };
      }
      const isTrustedInboxOob = context?.channel === 'inbox' && LOCAL_OUT_OF_BAND_SOURCES.has(effectiveSource);
      if (isTrustedInboxOob) {
        if (claimedSessionId && claimedSessionId !== recordSessionId) {
          return { ok: false, error: 'HANDOFF_SESSION_MISMATCH' };
        }
        return { ok: true };
      }
      // Settings-page / global UI surfaces (quick_palette, global_dock, sidebar)
      // may not hold a chat sessionId. Permit completion only when the request
      // has no conflicting sessionId, carries same-origin proof (or non-HTTP /
      // allowUnboundSession), and targets the sole active blocking handoff.
      const isTrustedGlobalUiUnbound = !claimedSessionId
        && !trustedSessionId
        && !context?.requireTrustedSession
        && GLOBAL_UI_COMPLETE_SOURCES.has(effectiveSource)
        && Boolean(current && isBlockingState(state) && record?.handoffId && current.handoffId === record.handoffId)
        && (context?.channel !== 'http' || context?.hasSameOriginProof === true || context?.allowUnboundSession === true);
      if (isTrustedGlobalUiUnbound) {
        return { ok: true };
      }
      if (!claimedSessionId || claimedSessionId !== recordSessionId) {
        return { ok: false, error: 'HANDOFF_SESSION_MISMATCH' };
      }
    }
    return { ok: true };
  }

  function consumeApprovalToken(token, { handoffId, sessionId } = {}) {
    pruneApprovalTokens();
    if (typeof token !== 'string' || !token.startsWith('wcu_apv_') || token.length < 16) {
      return { ok: false, consumed: false, error: 'INVALID_APPROVAL_TOKEN' };
    }
    const tokenHash = hashApprovalToken(token);
    const entry = approvalTokens.get(tokenHash);
    if (!entry) {
      return { ok: false, consumed: false, error: 'INVALID_APPROVAL_TOKEN' };
    }
    const expectedBuf = Buffer.from(entry.tokenHash, 'hex');
    const actualBuf = Buffer.from(tokenHash, 'hex');
    if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
      return { ok: false, consumed: false, error: 'INVALID_APPROVAL_TOKEN' };
    }
    if (entry.consumed) {
      return { ok: false, consumed: false, error: 'APPROVAL_TOKEN_ALREADY_CONSUMED' };
    }
    if (now() > entry.expiresAt) {
      approvalTokens.delete(tokenHash);
      return { ok: false, consumed: false, error: 'APPROVAL_TOKEN_EXPIRED' };
    }
    const wantHandoffId = typeof handoffId === 'string' && handoffId.trim() ? handoffId.trim() : null;
    if (wantHandoffId && entry.handoffId !== wantHandoffId) {
      return { ok: false, consumed: false, error: 'APPROVAL_TOKEN_MISMATCH' };
    }
    const callerSessionId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null;
    if (entry.sessionId && callerSessionId !== entry.sessionId) {
      return { ok: false, consumed: false, error: 'HANDOFF_SESSION_MISMATCH' };
    }
    entry.consumed = true;
    entry.consumedAt = now();

    let mutatedRecord = false;
    if (current && current.handoffId === entry.handoffId) {
      current = sanitizePublicRecord({ ...current, hasApprovalToken: false, approvalConsumed: true });
      mutatedRecord = true;
    }
    if (lastResolved && lastResolved.handoffId === entry.handoffId) {
      lastResolved = sanitizePublicRecord({ ...lastResolved, hasApprovalToken: false, approvalConsumed: true });
      mutatedRecord = true;
    }
    if (resolvedHistory.has(entry.handoffId)) {
      const prev = resolvedHistory.get(entry.handoffId);
      recordHistory({ ...prev, hasApprovalToken: false, approvalConsumed: true });
    }
    if (mutatedRecord) {
      persist();
    }
    return {
      ok: true,
      consumed: true,
      handoffId: entry.handoffId,
      sessionId: entry.sessionId,
      digest: formatApprovalTokenDigest(entry.tokenHash),
    };
  }

  function resolveActiveUnlockHandoffKind(record) {
    if (!record || typeof record !== 'object') return null;
    if (record.handoffKind === 'lock_screen' || record.handoffKind === 'uac_prompt') {
      return record.handoffKind;
    }
    return classifySecureDesktopHandoffKind(record);
  }

  function isAutoUnlockEligible(record) {
    return Boolean(record && resolveActiveUnlockHandoffKind(record) && record.autoResumeOnUnlock !== false);
  }

  function notifyDesktopUnlock(input = {}, context = {}) {
    if (closed) {
      return { ok: false, applied: false, error: 'STORE_CLOSED', state };
    }
    const opts = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    if (context?.channel === 'http') {
      return { ok: false, applied: false, error: 'UNTRUSTED_SOURCE', state };
    }

    const requestedHandoffId = typeof opts.handoffId === 'string' && opts.handoffId.trim()
      ? opts.handoffId.trim()
      : null;
    const claimedSessionId = typeof opts.sessionId === 'string' && opts.sessionId.trim()
      ? opts.sessionId.trim()
      : null;
    const effectiveSource = normalizeHandoffSource(
      opts.source,
      context?.channel === 'inbox' ? 'inbox' : 'desktop_unlock_detector',
    );

    if (
      opts.unlocked === false ||
      opts.desktopLocked === true ||
      opts.locked === true ||
      opts.secureDesktopActive === true ||
      opts.uacActive === true
    ) {
      return {
        ok: true,
        applied: false,
        reason: 'still_locked',
        state,
        handoff: current ? sanitizePublicRecord(current) : null,
      };
    }

    if (requestedHandoffId && (!current || current.handoffId !== requestedHandoffId)) {
      if (resolvedHistory.has(requestedHandoffId)) {
        const prev = resolvedHistory.get(requestedHandoffId);
        if (claimedSessionId && prev.sessionId && claimedSessionId !== prev.sessionId) {
          return { ok: false, applied: false, error: 'HANDOFF_SESSION_MISMATCH', state };
        }
        return {
          ok: true,
          applied: false,
          op: 'desktop_unlocked',
          alreadyResolvedBy: prev.resolvedSource,
          resolution: prev.resolvedOp,
          state,
          handoff: sanitizePublicRecord(prev),
        };
      }
      return { ok: false, applied: false, error: 'HANDOFF_NOT_FOUND', state };
    }

    if (!current) {
      return { ok: false, applied: false, error: 'HANDOFF_NOT_FOUND', state };
    }
    if (requestedHandoffId && current.handoffId !== requestedHandoffId) {
      return { ok: false, applied: false, error: 'HANDOFF_NOT_FOUND', state };
    }
    if (claimedSessionId && current.sessionId && claimedSessionId !== current.sessionId) {
      return { ok: false, applied: false, error: 'HANDOFF_SESSION_MISMATCH', state };
    }

    if (state === 'resuming_verify') {
      return {
        ok: true,
        applied: false,
        op: 'desktop_unlocked',
        alreadyResolvedBy: current.resolvedSource,
        resolution: current.resolvedOp,
        state,
        handoff: sanitizePublicRecord(current),
      };
    }

    const activeKind = resolveActiveUnlockHandoffKind(current);
    if (state !== 'awaiting_human' || !activeKind || current.autoResumeOnUnlock === false) {
      return {
        ok: false,
        applied: false,
        error: 'UNLOCK_AUTO_RESUME_NOT_SUPPORTED',
        state,
        handoff: sanitizePublicRecord(current),
      };
    }

    const rawEventKind = opts.handoffKind ?? opts.kind ?? opts.eventKind ?? null;
    const normalizedEventKind = typeof rawEventKind === 'string' ? rawEventKind.trim().toLowerCase() : '';
    if (
      (normalizedEventKind === 'lock_screen' && activeKind !== 'lock_screen') ||
      (normalizedEventKind === 'uac_prompt' && activeKind !== 'uac_prompt')
    ) {
      return {
        ok: false,
        applied: false,
        error: 'HANDOFF_KIND_MISMATCH',
        expectedKind: activeKind,
        receivedKind: normalizedEventKind,
        state,
        handoff: sanitizePublicRecord(current),
      };
    }

    if (opts.revision !== undefined && opts.revision !== null) {
      if (!Number.isSafeInteger(opts.revision) || opts.revision < 0) {
        return { ok: false, applied: false, error: 'INVALID_REVISION', state };
      }
      if (opts.revision !== current.revision) {
        return {
          ok: false,
          applied: false,
          error: 'STALE_REVISION',
          currentRevision: current.revision,
          state,
          handoff: sanitizePublicRecord(current),
        };
      }
    }

    const rawDetectedAt = opts.unlockDetectedAt ?? opts.detectedAt;
    const unlockDetectedAt = Number.isFinite(rawDetectedAt) && rawDetectedAt > 0
      ? Math.trunc(rawDetectedAt)
      : now();
    const defaultVerifyReason = activeKind === 'uac_prompt'
      ? 'uac_secure_desktop_exited'
      : 'lock_screen_unlocked';
    const verifyReason = typeof opts.verifyReason === 'string' && opts.verifyReason.trim()
      ? clipText(redact(opts.verifyReason), 120)
      : defaultVerifyReason;

    const manualResumeRequired = current.suspendMode === 'turn_ended_manual_resume';
    globalRevision += 1;
    const nextState = 'resuming_verify';
    const verifyTarget = current.where ? clone(current.where) : null;
    const fallbackVerifyTarget = current.fallbackVerifyTarget
      ? clone(current.fallbackVerifyTarget)
      : extractFallbackVerifyTarget(current.where);

    const updated = sanitizePublicRecord({
      ...current,
      handoffKind: activeKind,
      state: nextState,
      privacyCurtain: false,
      revision: globalRevision,
      resolvedOp: 'desktop_unlocked',
      resolvedBy: 'unlock_auto_resume',
      resolvedSource: effectiveSource,
      resolvedAt: unlockDetectedAt,
      unlockDetectedAt,
      verifyReason,
      autoResumedOnUnlock: true,
      verifyTarget,
      ...(fallbackVerifyTarget ? { fallbackVerifyTarget } : {}),
    });

    const effectiveLocale = resolveStoreLocale(opts.locale ?? context?.locale, updated.locale);
    const manualResumePrompt = manualResumeRequired ? getManualResumePrompt(effectiveLocale) : undefined;
    const resumePayload = buildHandoffResumePayload(updated, { locale: effectiveLocale });
    recordHistory(updated);
    lastResolved = updated;

    current = updated;
    state = nextState;

    persist();
    syncWatchRef();

    const waiterResolution = {
      ok: true,
      handoffId: updated.handoffId,
      op: 'desktop_unlocked',
      source: effectiveSource,
      state: nextState,
      handoffKind: activeKind,
      unlockDetectedAt,
      verifyReason,
      autoResumedOnUnlock: true,
      manualResumeRequired,
      ...(manualResumePrompt ? { manualResumePrompt } : {}),
      resumePayload,
      handoff: sanitizePublicRecord(updated),
    };
    settleWaiters(updated.handoffId, waiterResolution);
    emitChange();

    return {
      ok: true,
      applied: true,
      op: 'desktop_unlocked',
      state: nextState,
      handoffKind: activeKind,
      unlockDetectedAt,
      verifyReason,
      autoResumedOnUnlock: true,
      manualResumeRequired,
      ...(manualResumePrompt ? { manualResumePrompt } : {}),
      resumePayload,
      handoff: sanitizePublicRecord(updated),
    };
  }

  function applyDesktopUnlockProbeResult(probeResult, targetHandoffId) {
    if (closed || !current || state !== 'awaiting_human' || current.handoffId !== targetHandoffId) {
      return { ok: true, applied: false, state, reason: 'state_changed' };
    }
    if (probeResult === true) {
      return notifyDesktopUnlock({ handoffId: targetHandoffId, source: 'desktop_unlock_probe' });
    }
    if (!probeResult || typeof probeResult !== 'object') {
      return { ok: true, applied: false, state, reason: 'still_locked' };
    }
    const isStillLocked =
      probeResult.unlocked === false ||
      probeResult.desktopLocked === true ||
      probeResult.locked === true ||
      probeResult.secureDesktopActive === true ||
      probeResult.uacActive === true;
    const didUnlock =
      !isStillLocked &&
      (probeResult.unlocked === true ||
        probeResult.desktopUnlocked === true ||
        probeResult.secureDesktopExited === true ||
        probeResult.secureDesktopActive === false ||
        probeResult.desktopLocked === false);
    if (!didUnlock) {
      return { ok: true, applied: false, state, reason: 'still_locked' };
    }
    return notifyDesktopUnlock({
      handoffId: targetHandoffId,
      source: typeof probeResult.source === 'string' && probeResult.source.trim()
        ? probeResult.source.trim()
        : 'desktop_unlock_probe',
      ...(probeResult.handoffKind !== undefined ? { handoffKind: probeResult.handoffKind } : {}),
      ...(probeResult.kind !== undefined ? { kind: probeResult.kind } : {}),
      ...(probeResult.verifyReason !== undefined ? { verifyReason: probeResult.verifyReason } : {}),
      ...(probeResult.unlockDetectedAt !== undefined ? { unlockDetectedAt: probeResult.unlockDetectedAt } : {}),
      ...(probeResult.detectedAt !== undefined ? { detectedAt: probeResult.detectedAt } : {}),
    });
  }

  function checkDesktopUnlock() {
    if (closed || !current || state !== 'awaiting_human' || !isAutoUnlockEligible(current) || typeof probeDesktopUnlock !== 'function') {
      return { ok: true, applied: false, state, reason: 'not_eligible' };
    }
    if (unlockProbeInFlight) {
      return { ok: true, applied: false, state, reason: 'probe_in_flight' };
    }
    const targetHandoffId = current.handoffId;
    const snapshotRecord = sanitizePublicRecord(current);
    try {
      const result = probeDesktopUnlock(snapshotRecord);
      if (result && typeof result.then === 'function') {
        unlockProbeInFlight = true;
        return result
          .then((resolved) => applyDesktopUnlockProbeResult(resolved, targetHandoffId))
          .catch(() => ({ ok: false, applied: false, state, error: 'UNLOCK_PROBE_ERROR' }))
          .finally(() => {
            unlockProbeInFlight = false;
          });
      }
      return applyDesktopUnlockProbeResult(result, targetHandoffId);
    } catch {
      return { ok: false, applied: false, state, error: 'UNLOCK_PROBE_ERROR' };
    }
  }

  function handleAction(input = {}, context = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return { ok: false, applied: false, error: 'INVALID_ACTION' };
    }
    const op = input.op ?? input.action;
    if (typeof op === 'string' && INBOX_UNLOCK_OPS.includes(op)) {
      if (context?.channel === 'http') {
        return { ok: false, applied: false, error: 'UNTRUSTED_SOURCE' };
      }
      return notifyDesktopUnlock(
        {
          ...input,
          ...(op === 'secure_desktop_exited' && !input.kind && !input.handoffKind && !input.eventKind
            ? { eventKind: 'secure_desktop_exited' }
            : {}),
        },
        context,
      );
    }
    if (typeof op !== 'string' || !HANDOFF_OPS.includes(op)) {
      return { ok: false, applied: false, error: 'UNSUPPORTED_OP' };
    }
    const source = normalizeHandoffSource(input.source, 'unknown');
    const handoffId = typeof input.handoffId === 'string' && input.handoffId.trim() ? input.handoffId.trim() : undefined;
    const hasRevision = input.revision !== undefined && input.revision !== null;
    if (hasRevision && (!Number.isSafeInteger(input.revision) || input.revision < 0)) {
      return { ok: false, applied: false, error: 'INVALID_REVISION' };
    }

    // The inline button belongs to one verification, never to resolved history
    // or a later task. Check and stop synchronously, preserving emergency Stop.
    if (op === 'stop_verify') {
      if (context.channel !== 'http') return { ok: false, applied: false, error: 'UNTRUSTED_SOURCE' };
      if (!current || state !== 'resuming_verify' || handoffId !== current.handoffId ||
          input.revision !== current.revision || !current.sessionId || input.sessionId !== current.sessionId ||
          !Number.isSafeInteger(current.turn) || input.turn !== current.turn) {
        return { ok: false, applied: false, error: 'STALE_REVISION' };
      }
      return applyStop({ handoffId, source, input, context });
    }

    // STOP always takes absolute precedence over revision races, while still enforcing session/handoff authorization.
    if (op === 'stop') {
      return applyStop({ handoffId, source, input, context });
    }

    if (op === 'pause') {
      const trustedSessionId = typeof context?.trustedSessionId === 'string' && context.trustedSessionId.trim()
        ? context.trustedSessionId.trim()
        : null;
      const claimedSessionId = typeof input?.sessionId === 'string' && input.sessionId.trim()
        ? input.sessionId.trim()
        : null;
      if (trustedSessionId && claimedSessionId && claimedSessionId !== trustedSessionId) {
        return { ok: false, applied: false, error: 'HANDOFF_SESSION_MISMATCH' };
      }
      if (context?.requireTrustedSession && !trustedSessionId) {
        return { ok: false, applied: false, error: 'HANDOFF_SESSION_MISMATCH' };
      }
      if (current && current.sessionId) {
        const callerSession = trustedSessionId ?? claimedSessionId;
        if (callerSession && callerSession !== current.sessionId) {
          return { ok: false, applied: false, error: 'HANDOFF_SESSION_MISMATCH' };
        }
      }
      if (current && isBlockingState(state)) {
        return {
          ok: true,
          applied: false,
          op: 'pause',
          alreadyActive: true,
          handoff: sanitizePublicRecord(current),
        };
      }
      const explicitWhatToDo = (input.whatToDo && typeof input.whatToDo === 'object' && !Array.isArray(input.whatToDo))
        ? input.whatToDo
        : (typeof input.instruction === 'string' && input.instruction.trim() ? { instruction: input.instruction } : null);
      const rec = requestHandoff({
        state: 'paused_by_user',
        sessionId: trustedSessionId || claimedSessionId || undefined,
        reason: input.reason || 'user_paused',
        riskLevel: 'low',
        outcomeState: 'not_dispatched',
        allowApproveOnce: false,
        whatToDo: explicitWhatToDo,
        ...(typeof (input.locale ?? context?.locale) === 'string' && String(input.locale ?? context?.locale).trim()
          ? { locale: input.locale ?? context?.locale }
          : {}),
      });
      return { ok: true, applied: true, op: 'pause', handoff: rec };
    }

    let effectiveHandoffId = handoffId;
    let effectiveRevision = hasRevision ? input.revision : undefined;
    let effectiveHasRevision = hasRevision;

    if (!effectiveHandoffId) {
      const canUseGlobalUiFallback = op === 'complete'
        && GLOBAL_UI_COMPLETE_SOURCES.has(source)
        && !context?.requireTrustedSession
        && (context?.channel !== 'http' || context?.hasSameOriginProof === true || context?.allowUnboundSession === true);
      if (canUseGlobalUiFallback) {
        if (current && isBlockingState(state)) {
          effectiveHandoffId = current.handoffId;
          if (!effectiveHasRevision) {
            effectiveRevision = current.revision;
            effectiveHasRevision = true;
          }
        } else {
          const diskCurtain = controlDir ? readPrivacyCurtain(controlDir).privacyCurtain : false;
          const snapCurtain = Boolean(buildSnapshot().privacyCurtain);
          const privacyCurtainOnly = Boolean(diskCurtain || snapCurtain);
          return {
            ok: true,
            applied: false,
            op,
            code: privacyCurtainOnly ? 'PRIVACY_CURTAIN_ONLY_NO_ACTIVE_HANDOFF' : 'NO_ACTIVE_HANDOFF',
            privacyCurtainOnly,
            privacyCurtain: privacyCurtainOnly,
            activeHandoff: false,
            state,
            handoff: null,
          };
        }
      } else {
        return { ok: false, applied: false, error: 'INVALID_HANDOFF_ID' };
      }
    }

    if (op === 'focus') {
      if (!current || !isBlockingState(state) || current.handoffId !== effectiveHandoffId) {
        if (resolvedHistory.has(effectiveHandoffId)) {
          const prev = resolvedHistory.get(effectiveHandoffId);
          const sessCheck = validateSessionBinding(prev, input, context, source);
          if (!sessCheck.ok) return { ok: false, applied: false, error: sessCheck.error };
          return {
            ok: true,
            applied: false,
            op: 'focus',
            alreadyResolvedBy: prev.resolvedSource,
            resolution: prev.resolvedOp,
            handoff: sanitizePublicRecord(prev),
          };
        }
        return { ok: false, applied: false, error: 'HANDOFF_NOT_FOUND' };
      }
      const sessCheck = validateSessionBinding(current, input, context, source);
      if (!sessCheck.ok) return { ok: false, applied: false, error: sessCheck.error };
      if (effectiveHasRevision && effectiveRevision !== current.revision) {
        return { ok: false, applied: false, error: 'STALE_REVISION', currentRevision: current.revision, handoff: sanitizePublicRecord(current) };
      }
      current.focusCount = (current.focusCount ?? 0) + 1;
      current.lastFocusAt = now();
      current.lastFocusSource = source;
      if (typeof onFocusTarget === 'function') {
        try { onFocusTarget(sanitizePublicRecord(current), { source }); } catch {}
      }
      return { ok: true, applied: true, op: 'focus', handoff: sanitizePublicRecord(current) };
    }

    // op === 'complete' || op === 'approve_once'
    // P0-4 / RED-09: Lifting privacy curtain or granting one-time approval requires a trusted
    // source, mandatory exact handoffId + revision, and strict owning session match.
    if (!ALLOWED_COMPLETE_SOURCES.has(source)) {
      return { ok: false, applied: false, error: 'UNTRUSTED_SOURCE' };
    }
    if (!effectiveHasRevision) {
      return { ok: false, applied: false, error: 'REVISION_REQUIRED' };
    }

    // First-Write-Wins: if this handoffId was already resolved, verify session binding
    // before returning idempotent applied:false so other sessions cannot probe history.
    if (resolvedHistory.has(effectiveHandoffId)) {
      const prev = resolvedHistory.get(effectiveHandoffId);
      const sessCheck = validateSessionBinding(prev, input, context, source);
      if (!sessCheck.ok) {
        return { ok: false, applied: false, error: sessCheck.error };
      }
      const prevManualResume = prev.suspendMode === 'turn_ended_manual_resume';
      const prevLocale = resolveStoreLocale(input?.locale ?? context?.locale, prev?.locale);
      return {
        ok: true,
        applied: false,
        op,
        alreadyResolvedBy: prev.resolvedSource,
        resolution: prev.resolvedOp,
        manualResumeRequired: prevManualResume,
        ...(prevManualResume ? { manualResumePrompt: getManualResumePrompt(prevLocale) } : {}),
        handoff: sanitizePublicRecord(prev),
      };
    }

    if (!current || !isBlockingState(state) || current.handoffId !== effectiveHandoffId) {
      return { ok: false, applied: false, error: 'HANDOFF_NOT_FOUND' };
    }

    const sessCheck = validateSessionBinding(current, input, context, source);
    if (!sessCheck.ok) {
      return { ok: false, applied: false, error: sessCheck.error };
    }

    if (effectiveRevision !== current.revision) {
      return {
        ok: false,
        applied: false,
        error: 'STALE_REVISION',
        currentRevision: current.revision,
        handoff: sanitizePublicRecord(current),
      };
    }

    if (op === 'approve_once' && current.allowApproveOnce === false) {
      return {
        ok: false,
        applied: false,
        error: 'APPROVE_ONCE_NOT_ALLOWED',
        handoff: sanitizePublicRecord(current),
      };
    }

    if (op === 'disable_privacy_curtain' && !isPasswordCurtainHandoff(current)) {
      return {
        ok: false,
        applied: false,
        error: 'DISABLE_PRIVACY_CURTAIN_NOT_ALLOWED',
        handoff: sanitizePublicRecord(current),
      };
    }

    // RED-09 production HTTP boundary guard when resolveSessionId is not configured:
    // Reject forged chat_card / slash_command / local-OOB HTTP takeovers from non-browser local callers.
    if (context?.channel === 'http' && !context?.trustedSessionId && !context?.allowUnboundSession) {
      if (source === 'slash_command' || LOCAL_OUT_OF_BAND_SOURCES.has(source)) {
        return { ok: false, applied: false, error: 'UNTRUSTED_SOURCE' };
      }
      if (!context?.hasSameOriginProof && (CHAT_SESSION_SCOPED_SOURCES.has(source) || Boolean(current.sessionId))) {
        return { ok: false, applied: false, error: 'UNTRUSTED_SOURCE' };
      }
    }

    if (context?.dryRun === true) {
      return {
        ok: true,
        applied: true,
        dryRun: true,
        op,
        handoff: sanitizePublicRecord(current),
      };
    }

    const manualResumeRequired = current.suspendMode === 'turn_ended_manual_resume';
    let approvalToken;
    let approvalTokenDigest;
    let approvalExpiresAt;
    if (op === 'approve_once') {
      pruneApprovalTokens();
      approvalToken = `wcu_apv_${randomBytes(16).toString('hex')}`;
      approvalExpiresAt = now() + APPROVAL_TTL_MS;
      const tokenHash = hashApprovalToken(approvalToken);
      approvalTokenDigest = formatApprovalTokenDigest(tokenHash);
      approvalTokens.set(tokenHash, {
        tokenHash,
        handoffId: effectiveHandoffId,
        sessionId: current.sessionId ?? null,
        expiresAt: approvalExpiresAt,
        consumed: false,
        createdAt: now(),
      });
      pruneApprovalTokens();
    }

    globalRevision += 1;
    const nextState = 'resuming_verify';
    const verifyTarget = current.where ? clone(current.where) : null;
    const fallbackVerifyTarget = current.fallbackVerifyTarget
      ? clone(current.fallbackVerifyTarget)
      : extractFallbackVerifyTarget(current.where);
    // RED-09: NEVER store plaintext approvalToken on persisted/snapshot/SSE handoff records!
    const updated = sanitizePublicRecord({
      ...current,
      state: nextState,
      privacyCurtain: false,
      revision: globalRevision,
      resolvedOp: op,
      resolvedBy: op,
      resolvedSource: source,
      resolvedAt: now(),
      verifyTarget,
      ...(fallbackVerifyTarget ? { fallbackVerifyTarget } : {}),
      ...(approvalToken
        ? {
            hasApprovalToken: true,
            approvalTokenDigest,
            approvalExpiresAt,
            approvalConsumed: false,
          }
        : {}),
    });

    const effectiveLocale = resolveStoreLocale(input?.locale ?? context?.locale, updated.locale);
    const manualResumePrompt = manualResumeRequired ? getManualResumePrompt(effectiveLocale) : undefined;
    const resumePayload = buildHandoffResumePayload(updated, { locale: effectiveLocale });
    recordHistory(updated);
    lastResolved = updated;

    current = updated;
    state = 'resuming_verify';

    persist();
    syncWatchRef();

    const waiterResolution = {
      ok: true,
      handoffId: effectiveHandoffId,
      op,
      source,
      state: nextState,
      manualResumeRequired,
      ...(manualResumePrompt ? { manualResumePrompt } : {}),
      ...(approvalToken
        ? {
            approvalToken,
            hasApprovalToken: true,
            approvalTokenDigest,
            approvalExpiresAt,
          }
        : {}),
      resumePayload,
      handoff: sanitizePublicRecord(updated),
    };
    settleWaiters(effectiveHandoffId, waiterResolution);
    emitChange();

    const exposeDirectToken = Boolean(approvalToken && context?.channel !== 'http');
    return {
      ok: true,
      applied: true,
      op,
      state: nextState,
      manualResumeRequired,
      ...(manualResumePrompt ? { manualResumePrompt } : {}),
      ...(approvalToken
        ? {
            ...(exposeDirectToken ? { approvalToken } : {}),
            hasApprovalToken: true,
            approvalTokenDigest,
            approvalExpiresAt,
          }
        : {}),
      resumePayload,
      handoff: sanitizePublicRecord(updated),
    };
  }

  function unlockFallbackVerifyOnTargetGone(sessionIdOrOpts, options = {}) {
    if (closed) {
      return { ok: false, unlocked: false, applied: false, error: 'STORE_CLOSED', state, revision: globalRevision };
    }
    const isObjFirst = sessionIdOrOpts && typeof sessionIdOrOpts === 'object' && !Array.isArray(sessionIdOrOpts);
    const opts = isObjFirst
      ? sessionIdOrOpts
      : (options && typeof options === 'object' && !Array.isArray(options) ? options : {});
    const rawSessionId = isObjFirst ? sessionIdOrOpts.sessionId : sessionIdOrOpts;
    const callerSessionId = typeof rawSessionId === 'string' && rawSessionId.trim()
      ? rawSessionId.trim()
      : (typeof opts.sessionId === 'string' && opts.sessionId.trim() ? opts.sessionId.trim() : null);
    const requestedHandoffId = typeof opts.handoffId === 'string' && opts.handoffId.trim()
      ? opts.handoffId.trim()
      : null;

    if (state !== 'resuming_verify' || !current) {
      return {
        ok: false,
        unlocked: false,
        applied: false,
        error: 'NOT_RESUMING_VERIFY',
        state,
        revision: globalRevision,
      };
    }
    if (requestedHandoffId && current.handoffId !== requestedHandoffId) {
      return {
        ok: false,
        unlocked: false,
        applied: false,
        error: 'HANDOFF_NOT_FOUND',
        state,
        revision: globalRevision,
      };
    }
    if (current.sessionId && callerSessionId !== current.sessionId) {
      return {
        ok: false,
        unlocked: false,
        applied: false,
        error: 'HANDOFF_SESSION_MISMATCH',
        state,
        revision: globalRevision,
      };
    }
    // Strictly single-use per handoff record; never bypasses the mandatory read-only observation.
    if (current.fallbackVerifyUnlocked === true || current.fallbackVerifyConsumed === true) {
      return {
        ok: false,
        unlocked: false,
        applied: false,
        alreadyUnlocked: true,
        error: 'FALLBACK_VERIFY_ALREADY_UNLOCKED',
        state,
        revision: globalRevision,
        handoff: sanitizePublicRecord(current),
      };
    }

    const cleanReason = typeof opts.reason === 'string' && opts.reason.trim()
      ? clipText(redact(opts.reason), 120)
      : 'target_gone';
    const unlockedAt = now();
    globalRevision += 1;
    current = sanitizePublicRecord({
      ...current,
      state: 'resuming_verify',
      privacyCurtain: false,
      revision: globalRevision,
      fallbackVerifyUnlocked: true,
      fallbackVerifyUnlockedAt: unlockedAt,
      fallbackVerifyUnlockReason: cleanReason,
      fallbackVerifyConsumed: false,
    });
    persist();
    emitChange();
    return {
      ok: true,
      unlocked: true,
      applied: true,
      handoffId: current.handoffId,
      state: 'resuming_verify',
      revision: globalRevision,
      reason: cleanReason,
      unlockedAt,
      readOnlyVerifyRequired: true,
      handoff: sanitizePublicRecord(current),
    };
  }

  function completeVerification(handoffId, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    if (state !== 'resuming_verify' || !current) {
      return { ok: true, applied: false, state, revision: globalRevision };
    }
    if (handoffId && current.handoffId !== handoffId) {
      return { ok: false, applied: false, error: 'HANDOFF_NOT_FOUND', state, revision: globalRevision };
    }
    const callerSessionId = typeof opts.sessionId === 'string' && opts.sessionId.trim()
      ? opts.sessionId.trim()
      : null;
    const hasSessionOption = Object.prototype.hasOwnProperty.call(opts, 'sessionId') || opts.requireSession === true;
    if (current.sessionId && (hasSessionOption ? callerSessionId !== current.sessionId : (callerSessionId !== null && callerSessionId !== current.sessionId))) {
      return { ok: false, applied: false, error: 'HANDOFF_SESSION_MISMATCH', state, revision: globalRevision };
    }
    globalRevision += 1;
    const finished = sanitizePublicRecord({
      ...current,
      state: 'idle',
      privacyCurtain: false,
      revision: globalRevision,
      verifiedAt: now(),
      ...(typeof opts.verifiedByTool === 'string' && opts.verifiedByTool
        ? { verifiedByTool: clipText(opts.verifiedByTool, 64) }
        : {}),
      ...(opts.verifiedVia === 'primary' || opts.verifiedVia === 'fallback' || opts.verifiedVia === 'target_gone_fallback'
        ? { verifiedVia: opts.verifiedVia }
        : {}),
      ...(current.fallbackVerifyUnlocked === true ? { fallbackVerifyConsumed: true } : {}),
    });
    lastResolved = finished;
    recordHistory(finished);
    current = null;
    state = 'idle';
    persist();
    syncWatchRef();
    emitChange();
    return { ok: true, applied: true, state: 'idle', revision: globalRevision, handoff: sanitizePublicRecord(finished) };
  }

  function markTurnEnded(handoffId, options = {}) {
    if (!current || !isBlockingState(state)) return null;
    if (handoffId && current.handoffId !== handoffId) return null;
    const explicitLocale = typeof options === 'string' ? options : options?.locale;
    const effectiveLocale = resolveStoreLocale(explicitLocale, current.locale);
    globalRevision += 1;
    current = sanitizePublicRecord({
      ...current,
      suspendMode: 'turn_ended_manual_resume',
      revision: globalRevision,
    });
    persist();
    settleWaiters(current.handoffId, {
      ok: false,
      handoffId: current.handoffId,
      op: 'turn_ended',
      manualResumeRequired: true,
      manualResumePrompt: getManualResumePrompt(effectiveLocale),
      handoff: sanitizePublicRecord(current),
    });
    emitChange();
    return sanitizePublicRecord(current);
  }

  function awaitResolution(handoffId, abortSignal) {
    if (typeof handoffId !== 'string' || !handoffId) {
      return Promise.reject(new Error('INVALID_HANDOFF_ID'));
    }
    if (resolvedHistory.has(handoffId)) {
      const prev = resolvedHistory.get(handoffId);
      const isStop = prev.resolvedOp === 'stop';
      return Promise.resolve({
        ok: !isStop,
        ...(isStop ? { stopped: true } : {}),
        handoffId,
        op: prev.resolvedOp,
        source: prev.resolvedSource,
        state: prev.state,
        manualResumeRequired: prev.suspendMode === 'turn_ended_manual_resume',
        ...(!isStop ? { resumePayload: buildHandoffResumePayload(prev, { locale: resolveStoreLocale(undefined, prev?.locale) }) } : {}),
        handoff: sanitizePublicRecord(prev),
      });
    }
    if (abortSignal?.aborted) {
      return Promise.reject(makeAbortError(abortSignal));
    }
    // Intentionally NO timeout: detaches human actions from MCP's 90 s toolCallTimeoutMs.
    return new Promise((resolve, reject) => {
      let entry;
      const onAbort = () => {
        cleanup();
        const set = waiters.get(handoffId);
        if (set) {
          set.delete(entry);
          if (!set.size) waiters.delete(handoffId);
        }
        syncWatchRef();
        reject(makeAbortError(abortSignal));
      };
      const cleanup = () => {
        if (abortSignal && typeof abortSignal.removeEventListener === 'function') {
          abortSignal.removeEventListener('abort', onAbort);
        }
      };
      entry = { resolve, reject, cleanup };
      let set = waiters.get(handoffId);
      if (!set) {
        set = new Set();
        waiters.set(handoffId, set);
      }
      set.add(entry);
      syncWatchRef();
      if (abortSignal && typeof abortSignal.addEventListener === 'function') {
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  function readInboxJsonlIncremental() {
    if (!inboxJsonlFile || closed) return { items: [], advanced: false };
    for (let attempt = 0; ; attempt++) {
      let fd = null;
      try {
        const info = lstatSync(inboxJsonlFile);
        // Security: reject symlinks, non-regular files, and oversized files.
        if (info.isSymbolicLink() || !info.isFile()) {
          return { items: [], advanced: false };
        }
        if (info.size > MAX_INBOX_JSONL_BYTES) {
          return { items: [], advanced: false };
        }
        const infoIno = typeof info.ino === 'number' && info.ino > 0 ? info.ino : null;
        if (
          info.size < inboxJsonlOffset ||
          (infoIno !== null && inboxJsonlIno !== null && infoIno !== inboxJsonlIno)
        ) {
          inboxJsonlOffset = 0;
          inboxJsonlIno = infoIno;
        }
        if (info.size <= inboxJsonlOffset) {
          if (info.mtimeMs !== inboxJsonlMtimeMs || info.size !== inboxJsonlSize) {
            inboxJsonlMtimeMs = info.mtimeMs;
            inboxJsonlSize = info.size;
            if (infoIno !== null) inboxJsonlIno = infoIno;
          }
          return { items: [], advanced: false };
        }

        fd = openSync(inboxJsonlFile, 'r');
        const fdStat = fstatSync(fd);
        if (!fdStat.isFile() || fdStat.size > MAX_INBOX_JSONL_BYTES) {
          return { items: [], advanced: false };
        }
        const fdIno = typeof fdStat.ino === 'number' && fdStat.ino > 0 ? fdStat.ino : infoIno;
        if (
          fdStat.size < inboxJsonlOffset ||
          (fdIno !== null && inboxJsonlIno !== null && fdIno !== inboxJsonlIno)
        ) {
          inboxJsonlOffset = 0;
        }
        const toRead = fdStat.size - inboxJsonlOffset;
        if (toRead <= 0) {
          inboxJsonlMtimeMs = fdStat.mtimeMs;
          inboxJsonlSize = fdStat.size;
          if (fdIno !== null) inboxJsonlIno = fdIno;
          return { items: [], advanced: false };
        }

        const buf = Buffer.allocUnsafe(toRead);
        let totalRead = 0;
        while (totalRead < toRead) {
          const n = readSync(fd, buf, totalRead, toRead - totalRead, inboxJsonlOffset + totalRead);
          if (n <= 0) break;
          totalRead += n;
        }
        if (totalRead <= 0) return { items: [], advanced: false };

        // Partial-line resilience: only consume bytes up to the final newline ('\n').
        // Incomplete trailing bytes remain buffered in the file until the writer completes the line.
        const lastNl = buf.lastIndexOf(0x0a, totalRead - 1);
        if (lastNl === -1) {
          return { items: [], advanced: false };
        }

        const consumedBytes = lastNl + 1;
        const startOffset = inboxJsonlOffset;
        inboxJsonlOffset += consumedBytes;
        inboxJsonlMtimeMs = fdStat.mtimeMs;
        inboxJsonlSize = fdStat.size;
        if (fdIno !== null) inboxJsonlIno = fdIno;

        const chunkText = buf.subarray(0, consumedBytes).toString('utf8');
        const lines = chunkText.split(/\r?\n/);
        const items = [];
        let lineIdx = 0;
        for (const rawLine of lines) {
          lineIdx += 1;
          const line = rawLine.replace(/^\uFEFF/, '').trim();
          if (!line) continue;
          if (Buffer.byteLength(line, 'utf8') > MAX_INBOX_JSONL_LINE_BYTES) continue;
          let body;
          try {
            body = JSON.parse(line);
          } catch {
            // Corrupt/truncated line terminated by newline: skip safely without stalling subsequent lines.
            continue;
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)) continue;
          const op = body.op ?? body.action;
          if (typeof op !== 'string' || (!HANDOFF_OPS.includes(op) && !INBOX_UNLOCK_OPS.includes(op))) continue;
          const itemId = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : null;
          if (itemId) {
            if (consumedInboxIds.has(itemId)) continue;
            rememberConsumedInboxId(itemId);
          }
          items.push({
            file: inboxJsonlFile,
            name: `${INBOX_JSONL_FILE}@${startOffset}:${lineIdx}`,
            fromJsonl: true,
            op,
            createdAt: Number.isFinite(body.createdAt) ? body.createdAt : 0,
            body,
          });
        }
        return { items, advanced: true };
      } catch (error) {
        if (error?.code === 'ENOENT') {
          if (inboxJsonlOffset !== 0 || inboxJsonlSize !== -1) {
            inboxJsonlOffset = 0;
            inboxJsonlIno = null;
            inboxJsonlMtimeMs = -1;
            inboxJsonlSize = -1;
          }
          return { items: [], advanced: false };
        }
        if (BUSY_CODES.has(error?.code) && attempt < 3) {
          pauseSync(10 * (attempt + 1));
          continue;
        }
        return { items: [], advanced: false };
      } finally {
        if (fd !== null) {
          try { closeSync(fd); } catch {}
        }
      }
    }
  }

  function pollInbox({ fromTimer = false, fromWatch = false, jsonlOnly = false } = {}) {
    if ((!inboxDir && !inboxJsonlFile && typeof probeDesktopUnlock !== 'function') || closed) return [];
    if (fromTimer || fromWatch) watchPollCount += 1;

    const jsonItems = [];
    if (inboxDir && !jsonlOnly) {
      let shouldScanDir = !fromTimer || inboxDirDirty || lastCleanInboxDirMtimeMs < 0;
      let dirMtimeMs = -1;
      try {
        const dirInfo = lstatSync(inboxDir);
        if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
          shouldScanDir = false;
        } else {
          dirMtimeMs = dirInfo.mtimeMs;
          if (!shouldScanDir) {
            const elapsedSinceFullScan = now() - lastFullInboxDirScanAt;
            const recentlyModified = Math.abs(now() - dirMtimeMs) <= 50;
            if (
              dirMtimeMs !== lastCleanInboxDirMtimeMs ||
              elapsedSinceFullScan >= FULL_DIR_SCAN_FALLBACK_MS ||
              recentlyModified
            ) {
              shouldScanDir = true;
            }
          }
        }
      } catch {
        shouldScanDir = false;
      }

      if (shouldScanDir) {
        let names = null;
        try {
          watchReaddirCount += 1;
          names = readdirSync(inboxDir);
          inboxDirDirty = false;
          lastFullInboxDirScanAt = now();
        } catch {
          names = null;
        }
        if (Array.isArray(names)) {
          let sawCandidate = false;
          for (const name of names) {
            if (!name.endsWith('.json') || name.endsWith('.tmp') || name.startsWith('.')) continue;
            sawCandidate = true;
            const file = path.join(inboxDir, name);
            const read = readRegularJsonSync(file);
            if (!read.ok) {
              if (read.reason === 'read_error') {
                try { unlinkSync(file); } catch {}
              }
              continue;
            }
            try { unlinkSync(file); } catch {}
            const body = read.value;
            if (!body || typeof body !== 'object' || Array.isArray(body)) continue;
            const op = body.op ?? body.action;
            if (typeof op !== 'string' || (!HANDOFF_OPS.includes(op) && !INBOX_UNLOCK_OPS.includes(op))) continue;
            const itemId = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : null;
            if (itemId) {
              if (consumedInboxIds.has(itemId)) continue;
              rememberConsumedInboxId(itemId);
            }
            jsonItems.push({
              file,
              name,
              fromJsonl: false,
              op,
              createdAt: Number.isFinite(body.createdAt) ? body.createdAt : 0,
              body,
            });
          }
          if (!sawCandidate) {
            try {
              lastCleanInboxDirMtimeMs = statSync(inboxDir).mtimeMs;
            } catch {
              lastCleanInboxDirMtimeMs = dirMtimeMs;
            }
          } else {
            lastCleanInboxDirMtimeMs = -1;
          }
        }
      } else if (fromTimer) {
        watchSkippedReaddirCount += 1;
      }
    }

    // G4-1: Consume native overlay handoff-inbox.jsonl alongside handoff-inbox/*.json.
    // Collapse same-batch mirror duplicates (e.g. native helper writing atomic pause-*.json +
    // handoff-inbox.jsonl + host callback forwarding the exact same soft-pause click).
    const jsonlRead = readInboxJsonlIncremental();
    const dedupedJsonItems = [];
    for (const aItem of jsonItems) {
      const aSource = normalizeHandoffSource(aItem.body.source, 'inbox');
      if (aItem.op === 'pause') {
        const dupPause = dedupedJsonItems.some((prev) => {
          if (prev.op !== 'pause') return false;
          const pSource = normalizeHandoffSource(prev.body.source, 'inbox');
          const sameFields =
            pSource === aSource &&
            (prev.body.sessionId ?? '') === (aItem.body.sessionId ?? '') &&
            (prev.body.reason ?? '') === (aItem.body.reason ?? '');
          const closeInTime =
            prev.createdAt === 0 ||
            aItem.createdAt === 0 ||
            Math.abs(prev.createdAt - aItem.createdAt) <= CROSS_CHANNEL_DEDUP_WINDOW_MS;
          return sameFields && closeInTime;
        });
        if (dupPause) continue;
      }
      dedupedJsonItems.push(aItem);
    }

    const matchedJsonIndices = new Set();
    const filteredJsonlItems = [];
    for (const jItem of jsonlRead.items) {
      const jSource = normalizeHandoffSource(jItem.body.source, 'inbox');
      let isMirror = false;
      for (let i = 0; i < dedupedJsonItems.length; i++) {
        if (matchedJsonIndices.has(i)) continue;
        const aItem = dedupedJsonItems[i];
        const aSource = normalizeHandoffSource(aItem.body.source, 'inbox');
        const sameAction =
          aItem.op === jItem.op &&
          aSource === jSource &&
          (aItem.body.handoffId ?? '') === (jItem.body.handoffId ?? '') &&
          (aItem.body.revision ?? '') === (jItem.body.revision ?? '') &&
          (aItem.body.sessionId ?? '') === (jItem.body.sessionId ?? '');
        const closeInTime =
          aItem.createdAt === 0 ||
          jItem.createdAt === 0 ||
          Math.abs(aItem.createdAt - jItem.createdAt) <= CROSS_CHANNEL_DEDUP_WINDOW_MS;
        if (sameAction && closeInTime) {
          matchedJsonIndices.add(i);
          isMirror = true;
          break;
        }
      }
      if (!isMirror) {
        filteredJsonlItems.push(jItem);
      }
    }

    const items = [...dedupedJsonItems, ...filteredJsonlItems];
    // STOP always runs before any other concurrently arrived inbox action.
    items.sort((a, b) => {
      const pa = a.op === 'stop' ? 0 : 1;
      const pb = b.op === 'stop' ? 0 : 1;
      if (pa !== pb) return pa - pb;
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return a.name.localeCompare(b.name);
    });

    const results = [];
    let persistedDuringActions = false;
    for (const item of items) {
      const result = handleAction(
        {
          handoffId: item.body.handoffId,
          revision: item.body.revision,
          op: item.op,
          source: item.body.source ?? 'inbox',
          sessionId: item.body.sessionId,
          reason: item.body.reason,
          ...(typeof item.body.locale === 'string' && item.body.locale.trim() ? { locale: item.body.locale } : {}),
          ...(item.body.handoffKind !== undefined ? { handoffKind: item.body.handoffKind } : {}),
          ...(item.body.kind !== undefined ? { kind: item.body.kind } : {}),
          ...(item.body.verifyReason !== undefined ? { verifyReason: item.body.verifyReason } : {}),
          ...(item.body.unlockDetectedAt !== undefined ? { unlockDetectedAt: item.body.unlockDetectedAt } : {}),
          ...(item.body.unlocked !== undefined ? { unlocked: item.body.unlocked } : {}),
          ...(item.body.desktopLocked !== undefined ? { desktopLocked: item.body.desktopLocked } : {}),
          ...(item.body.secureDesktopActive !== undefined ? { secureDesktopActive: item.body.secureDesktopActive } : {}),
        },
        { channel: 'inbox' },
      );
      if (result.applied && item.op !== 'focus') {
        persistedDuringActions = true;
      }
      results.push({ file: item.file, op: item.op, result });
    }

    // Persist updated JSONL cursor across restarts even if all consumed lines were malformed or idempotent.
    if (jsonlRead.advanced && !persistedDuringActions) {
      persist();
    }

    // Auto-transition lock_screen / uac_prompt handoffs into resuming_verify upon unlock detection.
    if (!closed && typeof probeDesktopUnlock === 'function' && current && state === 'awaiting_human' && isAutoUnlockEligible(current)) {
      const probeOutcome = checkDesktopUnlock();
      if (probeOutcome && typeof probeOutcome.then === 'function') {
        probeOutcome.catch(() => {});
      } else if (probeOutcome?.applied) {
        results.push({ file: null, op: 'desktop_unlocked', result: probeOutcome });
      }
    }
    return results;
  }

  function startWatching({
    pollIntervalMs: interval = activePollMs,
    idlePollIntervalMs: idleInterval = idlePollIntervalMs,
  } = {}) {
    if ((!inboxDir && !inboxJsonlFile && typeof probeDesktopUnlock !== 'function') || closed) return () => {};
    stopWatching();
    if (inboxDir) {
      mkdirSync(inboxDir, { recursive: true });
      try {
        watcher = watch(inboxDir, () => {
          inboxDirDirty = true;
          try { pollInbox({ fromWatch: true }); } catch {}
        });
        watcher.on?.('error', () => {});
        watcher.unref?.();
      } catch {
        watcher = null;
      }
    }
    if (controlDir) {
      try {
        controlWatcher = watch(controlDir, (_eventType, filename) => {
          if (filename && String(filename).toLowerCase() !== INBOX_JSONL_FILE) return;
          try { pollInbox({ fromWatch: true, jsonlOnly: Boolean(filename) }); } catch {}
        });
        controlWatcher.on?.('error', () => {});
        controlWatcher.unref?.();
      } catch {
        controlWatcher = null;
      }
    }
    activePollMs = Math.max(20, Number.isFinite(interval) ? interval : DEFAULT_ACTIVE_POLL_MS);
    idlePollMs = Math.max(
      activePollMs,
      Number.isFinite(idleInterval)
        ? idleInterval
        : (activePollMs < DEFAULT_ACTIVE_POLL_MS ? activePollMs * 4 : DEFAULT_IDLE_POLL_MS),
    );
    watching = true;
    inboxDirDirty = true;
    pollInbox();
    scheduleNextPoll();
    return () => stopWatching();
  }

  function stopWatching() {
    watching = false;
    if (watcher) {
      try { watcher.close(); } catch {}
      watcher = null;
    }
    if (controlWatcher) {
      try { controlWatcher.close(); } catch {}
      controlWatcher = null;
    }
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    scheduledPollMs = 0;
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    subscribers.add(listener);
    return () => { subscribers.delete(listener); };
  }

  function getWatchStats() {
    return {
      watching,
      activePollMs,
      idlePollMs,
      currentIntervalMs: scheduledPollMs || desiredPollMs(),
      readdirCount: watchReaddirCount,
      skippedReaddirCount: watchSkippedReaddirCount,
      pollCount: watchPollCount,
      jsonlOffset: inboxJsonlOffset,
    };
  }

  function close() {
    closed = true;
    stopWatching();
    subscribers.clear();
    approvalTokens.clear();
    consumedInboxIds.clear();
    for (const [, set] of waiters) {
      for (const entry of set) {
        entry.cleanup();
      }
    }
    waiters.clear();
  }

  if (watchInbox && (inboxDir || typeof probeDesktopUnlock === 'function')) {
    startWatching({ pollIntervalMs: activePollMs, idlePollIntervalMs: idlePollMs });
  }

  return {
    getSnapshot: buildSnapshot,
    getState: buildSnapshot,
    requestHandoff,
    requestPause: (opts = {}) => handleAction({ ...opts, op: 'pause' }),
    complete: (opts = {}, context = {}) => handleAction({ ...opts, op: 'complete' }, context),
    handleAction,
    notifyDesktopUnlock,
    checkDesktopUnlock,
    consumeApprovalToken,
    unlockFallbackVerifyOnTargetGone,
    completeVerification,
    markTurnEnded,
    awaitResolution,
    pollInbox,
    startWatching,
    stopWatching,
    getWatchStats,
    subscribe,
    close,
  };
}

async function readJsonBody(request, limit = MAX_BODY_BYTES) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > limit) return { ok: false, status: 413, error: 'PAYLOAD_TOO_LARGE' };
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return { ok: true, body: {} };
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { ok: false, status: 400, error: 'INVALID_BODY' };
    }
    return { ok: true, body };
  } catch {
    return { ok: false, status: 400, error: 'INVALID_BODY' };
  }
}

export function createHandoffHttpHandler(
  store,
  {
    trustedRequest,
    trustTransport = false,
    heartbeatMs = DEFAULT_HEARTBEAT_MS,
    resolveSessionId,
    requireResolvedSession = false,
    allowUnboundSession = false,
    getLocale,
    onDisablePrivacyCurtain,
    onRollbackPrivacyCurtain,
  } = {},
) {
  const isTrusted = typeof trustedRequest === 'function'
    ? async (req) => Boolean(await trustedRequest(req))
    : async (req) => {
        try {
          const check = await loadTrustedLocalExperienceRequest();
          return Boolean(check(req, { trustTransport }));
        } catch {
          return false;
        }
      };
  const hasSessionResolver = typeof resolveSessionId === 'function';
  const strictResolver = Boolean(requireResolvedSession && hasSessionResolver);
  const getTrustedSessionId = (req) => {
    const resolved = hasSessionResolver
      ? resolveSessionId(req)
      : (req?.dshSessionId ?? req?.peer?.sessionId ?? req?.auth?.sessionId ?? null);
    return typeof resolved === 'string' && resolved.trim() ? resolved.trim() : null;
  };
  const redactUnboundSnapshot = (snapshot) => {
    const base = snapshot && typeof snapshot === 'object' ? snapshot : store.getSnapshot();
    return {
      ok: true,
      state: 'idle',
      privacyCurtain: Boolean(base?.privacyCurtain),
      privacyCurtainOnly: Boolean(base?.privacyCurtain),
      handoffId: null,
      sessionId: null,
      epoch: base?.epoch ?? 0,
      revision: base?.revision ?? 0,
      active: null,
      current: null,
      bySession: {},
      lastResolved: null,
    };
  };
  const scrubHttpResponse = (value) => {
    if (!value || typeof value !== 'object') return value;
    const copy = clone(value);
    if (Object.prototype.hasOwnProperty.call(copy, 'approvalToken')) {
      delete copy.approvalToken;
    }
    if (copy.handoff && typeof copy.handoff === 'object') {
      copy.handoff = sanitizePublicRecord(copy.handoff);
    }
    if (copy.active && typeof copy.active === 'object') {
      copy.active = sanitizePublicRecord(copy.active);
    }
    if (copy.current && typeof copy.current === 'object') {
      copy.current = sanitizePublicRecord(copy.current);
    }
    if (copy.lastResolved && typeof copy.lastResolved === 'object') {
      copy.lastResolved = sanitizePublicRecord(copy.lastResolved);
    }
    return copy;
  };

  return async (request, response) => {
    const sendJson = (status, body, extraHeaders = {}) => {
      response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...extraHeaders,
      });
      response.end(JSON.stringify(scrubHttpResponse(body)));
    };

    if (!(await isTrusted(request))) {
      return sendJson(403, { ok: false, error: 'FORBIDDEN' });
    }

    const method = String(request?.method ?? '').toUpperCase();
    const parsedUrl = new URL(request?.url || HANDOFF_ROUTE, 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    const isStream = pathname === HANDOFF_STREAM_ROUTE
      || pathname.endsWith('/stream')
      || (method === 'GET' && String(request?.headers?.accept ?? '').includes('text/event-stream'));

    if (method === 'GET') {
      const trustedSessionId = getTrustedSessionId(request);
      const resolverUnauthenticated = strictResolver && !trustedSessionId;
      const sessionId = resolverUnauthenticated
        ? null
        : (trustedSessionId || parsedUrl.searchParams.get('sessionId') || undefined);
      const getScopedSnapshot = (snapshot) => {
        if (resolverUnauthenticated) return redactUnboundSnapshot(snapshot);
        return scrubHttpResponse(sessionId ? store.getSnapshot(sessionId) : (snapshot ?? store.getSnapshot()));
      };
      if (isStream) {
        response.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        const writeEvent = (snapshot) => {
          if (response.destroyed || response.writableEnded) return;
          const scoped = getScopedSnapshot(snapshot);
          response.write(`event: handoff\ndata: ${JSON.stringify(scoped)}\n\n`);
        };
        writeEvent(store.getSnapshot(sessionId || undefined));
        const unsubscribe = store.subscribe(writeEvent);
        let heartbeat = null;
        if (Number.isFinite(heartbeatMs) && heartbeatMs > 0) {
          heartbeat = setInterval(() => {
            if (!response.destroyed && !response.writableEnded) {
              response.write(': keepalive\n\n');
            }
          }, heartbeatMs);
          heartbeat.unref?.();
        }
        const cleanup = () => {
          unsubscribe();
          if (heartbeat) {
            clearInterval(heartbeat);
            heartbeat = null;
          }
        };
        request.on?.('close', cleanup);
        response.on?.('close', cleanup);
        response.on?.('error', cleanup);
        return;
      }
      return sendJson(200, getScopedSnapshot(store.getSnapshot(sessionId || undefined)));
    }

    if (method === 'POST') {
      if (pathname === HANDOFF_STREAM_ROUTE || pathname.endsWith('/stream')) {
        return sendJson(405, { ok: false, error: 'METHOD_NOT_ALLOWED' }, { allow: 'GET' });
      }
      const parsed = await readJsonBody(request);
      if (!parsed.ok) return sendJson(parsed.status, { ok: false, error: parsed.error });
      const body = parsed.body;
      if (!exactKeys(body, body?.op === 'stop_verify' ? [...ALLOWED_POST_KEYS, 'turn'] : ALLOWED_POST_KEYS)) {
        return sendJson(400, { ok: false, error: 'INVALID_BODY' });
      }
      if (typeof body.op !== 'string' || !HANDOFF_OPS.includes(body.op)) {
        return sendJson(400, { ok: false, error: 'UNSUPPORTED_OP' });
      }
      if (body.handoffId !== undefined && (typeof body.handoffId !== 'string' || !body.handoffId.trim())) {
        return sendJson(400, { ok: false, error: 'INVALID_HANDOFF_ID' });
      }
      if (body.revision !== undefined && (!Number.isSafeInteger(body.revision) || body.revision < 0)) {
        return sendJson(400, { ok: false, error: 'INVALID_REVISION' });
      }
      if (body.source !== undefined && typeof body.source !== 'string') {
        return sendJson(400, { ok: false, error: 'INVALID_BODY' });
      }
      if (body.sessionId !== undefined && typeof body.sessionId !== 'string') {
        return sendJson(400, { ok: false, error: 'INVALID_BODY' });
      }
      if (body.reason !== undefined && typeof body.reason !== 'string') {
        return sendJson(400, { ok: false, error: 'INVALID_BODY' });
      }
      if (body.locale !== undefined && typeof body.locale !== 'string') {
        return sendJson(400, { ok: false, error: 'INVALID_BODY' });
      }

      let handlerLocale;
      if (typeof getLocale === 'function') {
        try {
          const val = getLocale(request);
          if (typeof val === 'string' && val.trim()) handlerLocale = clipText(val, 32);
        } catch {}
      }
      const trustedSessionId = getTrustedSessionId(request);
      const requireTrusted = strictResolver || Boolean(trustedSessionId);
      const actionContext = {
        channel: 'http',
        hasSessionResolver,
        hasSameOriginProof: hasSameOriginBrowserProof(request),
        allowUnboundSession: Boolean(allowUnboundSession),
        ...(handlerLocale ? { locale: handlerLocale } : {}),
        ...(requireTrusted ? { trustedSessionId, requireTrustedSession: true } : {}),
      };
      const sendActionError = (res) => {
        if (res.error === 'HANDOFF_SESSION_MISMATCH' || res.error === 'UNTRUSTED_SOURCE') {
          return sendJson(403, res);
        }
        if (res.error === 'STALE_REVISION' || res.error === 'APPROVE_ONCE_NOT_ALLOWED' || res.error === 'DISABLE_PRIVACY_CURTAIN_NOT_ALLOWED' || res.error === 'PRIVACY_CURTAIN_TOGGLE_UNAVAILABLE') {
          return sendJson(409, res);
        }
        if (res.error === 'HANDOFF_NOT_FOUND') {
          return sendJson(404, res);
        }
        return sendJson(400, res);
      };
      let disabledCurtainHandoff = null;
      let disableCurtainToken = null;
      if (body.op === 'disable_privacy_curtain') {
        if (typeof onDisablePrivacyCurtain !== 'function') {
          return sendJson(409, { ok: false, applied: false, error: 'PRIVACY_CURTAIN_TOGGLE_UNAVAILABLE' });
        }
        const precheck = store.handleAction(body, { ...actionContext, dryRun: true });
        if (!precheck.ok) return sendActionError(precheck);
        if (precheck.applied === false) return sendJson(200, precheck);
        try {
          disableCurtainToken = await onDisablePrivacyCurtain(precheck.handoff);
          disabledCurtainHandoff = precheck.handoff;
        } catch (error) {
          return sendJson(500, { ok: false, applied: false, error: 'SETTINGS_SAVE_FAILED', detail: clipText(String(error?.message ?? error), 200) });
        }
      }
      let result;
      try {
        result = store.handleAction(body, actionContext);
      } catch (error) {
        if (disabledCurtainHandoff && typeof onRollbackPrivacyCurtain === 'function') {
          try { await onRollbackPrivacyCurtain(disabledCurtainHandoff, disableCurtainToken); } catch {}
        }
        throw error;
      }
      if (!result.ok || (disabledCurtainHandoff && result.applied === false)) {
        if (disabledCurtainHandoff && typeof onRollbackPrivacyCurtain === 'function') {
          try { await onRollbackPrivacyCurtain(disabledCurtainHandoff, disableCurtainToken); } catch {}
        }
        if (!result.ok) return sendActionError(result);
        return sendJson(200, result);
      }
      return sendJson(200, body.op === 'disable_privacy_curtain' ? { ...result, privacyCurtainDisabled: true } : result);
    }

    return sendJson(405, { ok: false, error: 'METHOD_NOT_ALLOWED' }, { allow: 'GET, POST' });
  };
}
