// Self-learning (自我学习): short notes about what works in one application
// or web site, kept on this computer only.
//
// Two ways in. With "you say it" (explicit, the default) the user asks DSH to
// learn from a task ("学一下", "记住这次的做法") and the model saves one or two
// sentences through batch.experience. With automatic learning the adapter
// records each computer-use turn (which app, which tools, how actions were
// dispatched, errors, how the turn ended; never typed text, page text,
// screenshots or passwords) and now and then asks the session's model to turn
// the records into notes.
//
// Notes reach the model only with an observation of the same app or site, a
// few at a time and once per turn. Each note counts the turns it was shown in
// and how they ended: a failed turn lowers it, three in a row turn it off.
//
// The tool server (mcp/server.mjs) and the adapter (mcp/experience-learner.mjs)
// are separate processes. Both write here, under a lock per file; the server
// tells the adapter which notes it showed, and in automatic mode what it did,
// through calls.jsonl.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { appendFile, link, mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { hostname } from 'node:os';
import { pluginDataRoot } from './data-paths.mjs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const LEARNING_MODES = Object.freeze(['off', 'explicit', 'auto']);
export const LEARNING_FREQUENCIES = Object.freeze(['daily', 'weekly', 'tasks20']);
export const MEMORY_WRITE_APPROVAL_CODE = 'WCU_MEMORY_WRITE_APPROVAL';
export const MEMORY_PROVENANCE_TYPES = Object.freeze(['user_explicit', 'model_assisted', 'auto']);
export const NOTE_MAX_CHARS = 200;
export const RECOVERY_NOTE_MAX_CHARS = 180;
export const NOTE_ERROR_CODE_MAX_CHARS = 64;
// Kept per app, shown per app and turn, and apps kept at most.
export const NOTES_PER_APP = 12;
export const NOTES_SHOWN = 3;
export const MAX_APPS = 300;
// Failed turns in a row after which a note is flagged for recheck or turned off.
export const RECHECK_AFTER = 2;
export const OFF_AFTER = 3;
// Automatic learning reviews at most this often and only with enough new runs.
export const MIN_NEW_TRACES = 5;
export const TASKS_PER_REVIEW = 20;
export const TRACE_LIMIT = 200;
const TRACE_STEPS = 40;
const CHANNEL_LIMIT_BYTES = 512 * 1024;
const CHANNEL_KEEP_MS = 6 * 3600 * 1000;
const LOCK_WAIT_MS = 3000;
const DAY_MS = 24 * 3600 * 1000;

export const experienceDir = (env = process.env) =>
  env.WCU_EXPERIENCE_DIR ||
  path.join(pluginDataRoot(env), 'experience');
const appsDir = (env = process.env) => path.join(experienceDir(env), 'apps');
const channelFile = (env = process.env) => path.join(experienceDir(env), 'calls.jsonl');
const tracesFile = (env = process.env) => path.join(experienceDir(env), 'traces.jsonl');
const stateFile = (env = process.env) => path.join(experienceDir(env), 'learning-state.json');

export const learningMode = (value) => (LEARNING_MODES.includes(value) ? value : 'explicit');
const digest = (text) => createHash('sha256').update(text).digest('hex');
const invalid = (message) => {
  throw Error('INVALID_EXPERIENCE: ' + message);
};

// ---------------------------------------------------------------------------
// Which app or site a note belongs to.

// A native window's program, by file name: notepad, WeChat, EXCEL.
export function appForImage(imagePath) {
  const base = path.win32.basename(String(imagePath ?? '')).replace(/\.exe$/i, '');
  if (!base || base.length > 120 || /[\x00-\x1f\x7f]/.test(base)) return null;
  return { key: 'win:' + base.toLowerCase(), label: base, kind: 'window' };
}

// Fine-grained desktop application attribution: splits WPS unified host shells
// into sub-component keys (win:wps#et / #wpp / #wpswriter), unwraps
// ApplicationFrameHost UWP shells when child process/title is known, and flags
// common Win32 file dialogs (#32770) or Explorer taskbar/desktop chrome so they
// never pollute host-application notes.
const SHELL_CHROME_CLASSES = new Set([
  'shell_traywnd',
  'shell_secondarytraywnd',
  'progman',
  'workerw',
  'notifyiconoverflowwindow',
  'tasklistthumbnailwnd'
]);

const KNOWN_UWP_TITLE_APPS = [
  [/^(?:计算器|calculator)$/i, 'CalculatorApp'],
  [/^(?:设置|settings)$/i, 'SystemSettings'],
  [/^(?:照片|photos)$/i, 'Microsoft.Photos'],
  [/^(?:microsoft\s+store|微软商店|应用商店)$/i, 'WinStore.App'],
  [/^(?:windows\s+terminal|终端)$/i, 'WindowsTerminal'],
  [/^(?:记事本|notepad)$/i, 'Notepad']
];

const CANONICAL_DESKTOP_KEY_MAP = new Map([
  ['win:wps#wps', 'win:wps#wpswriter'],
  ['win:wpsoffice#wps', 'win:wps#wpswriter'],
  ['win:wpsoffice#wpswriter', 'win:wps#wpswriter'],
  ['win:wpsoffice#et', 'win:wps#et'],
  ['win:wpsoffice#wpp', 'win:wps#wpp'],
  ['win:wpsoffice', 'win:wps'],
  ['win:et', 'win:wps#et'],
  ['win:wpp', 'win:wps#wpp'],
  ['win:wechatappex', 'win:wechat']
]);

const LEGACY_DESKTOP_KEY_ALIASES = new Map([
  ['win:wps#wpswriter', ['win:wps#wps', 'win:wpsoffice#wps', 'win:wpsoffice#wpswriter']],
  ['win:wps#et', ['win:et', 'win:wpsoffice#et']],
  ['win:wps#wpp', ['win:wpp', 'win:wpsoffice#wpp']],
  ['win:wps', ['win:wpsoffice']],
  ['win:wechat', ['win:wechatappex']]
]);

export function canonicalDesktopAppKey(key) {
  if (typeof key !== 'string') return '';
  const trimmed = key.trim();
  if (!validKey(trimmed)) return trimmed;
  if (!trimmed.startsWith('win:')) return trimmed;
  const lower = trimmed.toLowerCase();
  return CANONICAL_DESKTOP_KEY_MAP.get(lower) ?? lower;
}

export function legacyDesktopAppKeyAliases(key) {
  const canon = canonicalDesktopAppKey(key);
  return [...(LEGACY_DESKTOP_KEY_ALIASES.get(canon) ?? [])];
}

export function parentAppKeyOf(key) {
  const canon = canonicalDesktopAppKey(key);
  if (typeof canon !== 'string' || !canon.startsWith('win:')) return null;
  const hashAt = canon.indexOf('#');
  if (hashAt <= 4) return null;
  const parent = canon.slice(0, hashAt);
  return validKey(parent) ? parent : null;
}

export function resolveDesktopAppKey({ imagePath, processName, windowClass, windowTitle, uwpProcessName, appKey } = {}) {
  const cls = typeof windowClass === 'string' ? windowClass.trim() : '';
  const clsLower = cls.toLowerCase();
  const title = typeof windowTitle === 'string' ? windowTitle.trim() : '';
  const isCommonDialog = cls === '#32770';
  const dialogExtra = isCommonDialog ? { isCommonDialog: true, dialogScope: 'common_file_dialog' } : {};
  const canonInputAppKey = typeof appKey === 'string' && validKey(appKey) ? canonicalDesktopAppKey(appKey) : '';

  let base = '';
  const rawImage = typeof imagePath === 'string' && imagePath.trim() ? imagePath.trim() : '';
  const rawProc = typeof processName === 'string' && processName.trim() ? processName.trim() : '';
  if (rawImage) {
    base = path.win32.basename(rawImage).replace(/\.exe$/i, '');
  } else if (rawProc) {
    base = path.win32.basename(rawProc).replace(/\.exe$/i, '');
  } else if (canonInputAppKey && canonInputAppKey.startsWith('win:')) {
    base = canonInputAppKey.slice(4).split('#')[0];
  }
  if (!base || base.length > 120 || /[\x00-\x1f\x7f]/.test(base)) {
    if (canonInputAppKey && validKey(canonInputAppKey)) {
      const parentKey = parentAppKeyOf(canonInputAppKey);
      return {
        key: canonInputAppKey,
        label: canonInputAppKey.slice(4),
        kind: canonInputAppKey.startsWith('web:') ? 'site' : 'window',
        ...(parentKey ? { parentKey } : {}),
        ...dialogExtra
      };
    }
    return null;
  }

  const lower = base.toLowerCase();

  // UWP host shell unwrapping.
  if (lower === 'applicationframehost') {
    const uwpApp = uwpProcessName ? appForImage(uwpProcessName) : null;
    if (uwpApp && uwpApp.key !== 'win:applicationframehost') {
      return { ...uwpApp, uwpHosted: true, ...dialogExtra };
    }
    if (title) {
      for (const [pattern, mapped] of KNOWN_UWP_TITLE_APPS) {
        if (pattern.test(title)) {
          return {
            key: 'win:' + mapped.toLowerCase(),
            label: mapped,
            kind: 'window',
            uwpHosted: true,
            ...dialogExtra
          };
        }
      }
    }
    return {
      key: 'win:applicationframehost',
      label: 'ApplicationFrameHost',
      kind: 'window',
      isGenericHost: true,
      ...dialogExtra
    };
  }

  // Standalone WPS component binaries map to canonical unified keys.
  if (lower === 'et') {
    return { key: 'win:wps#et', parentKey: 'win:wps', label: 'WPS 表格', kind: 'window', subApp: 'et', ...dialogExtra };
  }
  if (lower === 'wpp') {
    return { key: 'win:wps#wpp', parentKey: 'win:wps', label: 'WPS 演示', kind: 'window', subApp: 'wpp', ...dialogExtra };
  }

  // WeChat helper process maps to canonical win:wechat.
  if (lower === 'wechatappex') {
    return { key: 'win:wechat', label: 'WeChat', kind: 'window', ...dialogExtra };
  }

  // WPS unified shell sub-component attribution (wps.exe / wpsoffice.exe).
  if (lower === 'wps' || lower === 'wpsoffice') {
    const explicitSub =
      canonInputAppKey.startsWith('win:wps#') ? canonInputAppKey.slice('win:wps#'.length).toLowerCase() : '';
    const sub =
      explicitSub === 'et' || /(?:xlmain|etmainframe|etframe|wpsspread|etapp|ksoet|kwps[_-]?et|wps[_-]?et)/i.test(cls) || /(?:-\s*wps\s*表格|wps表格|金山表格|\.(?:xlsx?|xlsm|et|csv)(?:\s|$|-))/i.test(title)
        ? 'et'
        : explicitSub === 'wpp' || /(?:pp\d*frameclass|pptframeclass|wppmainframe|wppframe|wpspresentation|ksowpp|kwps[_-]?wpp|wps[_-]?wpp)/i.test(cls) || /(?:-\s*wps\s*演示|wps演示|金山演示|\.(?:pptx?|dps)(?:\s|$|-))/i.test(title)
          ? 'wpp'
          : explicitSub === 'wpswriter' || explicitSub === 'wps' || /(?:opusapp|wpsmainframe|wpsframe|wpswriter|ksowps|kwps[_-]?wps|wps[_-]?writer)/i.test(cls) || /(?:-\s*wps\s*文字|wps文字|金山文字|\.(?:docx?|wps|rtf)(?:\s|$|-))/i.test(title)
            ? 'wpswriter'
            : '';
    if (sub === 'et') {
      return { key: 'win:wps#et', parentKey: 'win:wps', label: 'WPS 表格', kind: 'window', subApp: 'et', ...dialogExtra };
    }
    if (sub === 'wpp') {
      return { key: 'win:wps#wpp', parentKey: 'win:wps', label: 'WPS 演示', kind: 'window', subApp: 'wpp', ...dialogExtra };
    }
    if (sub === 'wpswriter') {
      return { key: 'win:wps#wpswriter', parentKey: 'win:wps', label: 'WPS 文字', kind: 'window', subApp: 'wpswriter', ...dialogExtra };
    }
    return { key: 'win:wps', label: lower === 'wpsoffice' ? 'WPS' : base, kind: 'window', ...dialogExtra };
  }

  // Explorer: separate real folder browser windows from taskbar/desktop chrome.
  if (lower === 'explorer' && SHELL_CHROME_CLASSES.has(clsLower)) {
    return { key: 'win:explorer', label: base, kind: 'window', isShellChrome: true, ...dialogExtra };
  }

  return { key: 'win:' + lower, label: base, kind: 'window', ...dialogExtra };
}

// Normalize an application version string to "major.minor" (patch/build ignored).
export function normalizeAppMajorMinor(version) {
  if (typeof version !== 'string' && typeof version !== 'number') return null;
  const raw = String(version).trim();
  if (!raw || raw.length > 64 || /[\x00-\x1f\x7f]/.test(raw)) return null;
  const match = /^v?(\d{1,5})\.(\d{1,5})(?:[.\-+_a-z0-9]*)?$/i.exec(raw);
  if (!match) return null;
  return `${Number(match[1])}.${Number(match[2])}`;
}

// Normalize a full dotted numeric version string (up to 4 parts, e.g. "12.1.0.16388").
export function normalizeAppFullVersion(version) {
  if (typeof version !== 'string' && typeof version !== 'number') return null;
  const raw = String(version).trim();
  if (!raw || raw.length > 64 || /[\x00-\x1f\x7f]/.test(raw)) return null;
  const match = /^v?(\d{1,5}(?:\.\d{1,7}){1,3})(?:[-+_a-z0-9]*)?$/i.exec(raw);
  if (!match) return null;
  return match[1]
    .split('.')
    .map((part) => String(Number(part)))
    .join('.');
}

export function hasAppVersionDrifted(previousVersion, currentVersion, { compareBuild = false } = {}) {
  const prev = compareBuild ? normalizeAppFullVersion(previousVersion) : normalizeAppMajorMinor(previousVersion);
  const curr = compareBuild ? normalizeAppFullVersion(currentVersion) : normalizeAppMajorMinor(currentVersion);
  return Boolean(prev && curr && prev !== curr);
}

// Zero-plaintext redaction & safe desktop keystroke allowlist.
export const SAFE_DESKTOP_KEYS = Object.freeze(
  new Set([
    'Enter',
    'Tab',
    'Escape',
    'F2',
    'F5',
    'Ctrl+S',
    'Ctrl+O',
    'Ctrl+P',
    'Ctrl+F',
    'Ctrl+W',
    'Ctrl+A',
    'Ctrl+C',
    'Ctrl+Z',
    'Alt+F4',
    'Alt+Tab'
  ])
);

const SAFE_DESKTOP_KEYS_LOWER = new Map(
  [...SAFE_DESKTOP_KEYS].map((key) => [key.toLowerCase(), key])
);

export function isSafeDesktopKey(rawKey) {
  if (typeof rawKey !== 'string') return false;
  const normalized = rawKey
    .trim()
    .replace(/\s+/g, '')
    .replace(/^control\+/i, 'Ctrl+')
    .replace(/^esc$/i, 'Escape')
    .toLowerCase();
  if (!normalized) return false;
  return SAFE_DESKTOP_KEYS_LOWER.has(normalized);
}

export function canonicalSafeDesktopKey(rawKey) {
  if (typeof rawKey !== 'string') return null;
  const normalized = rawKey
    .trim()
    .replace(/\s+/g, '')
    .replace(/^control\+/i, 'Ctrl+')
    .replace(/^esc$/i, 'Escape')
    .toLowerCase();
  return SAFE_DESKTOP_KEYS_LOWER.get(normalized) ?? null;
}

const FILE_URI_RE = /\bfile:\/\/\/[^\s"'`<>，。；：、）】\]]+/gi;
const QUOTED_WIN_PATH_RE = /(["'])[A-Za-z]:[\\\/][^"'\n<>|*?]{1,220}\1/g;
const QUOTED_UNC_PATH_RE = /(["'])\\\\[A-Za-z0-9_.-]+\\[^"'\n<>|]{1,220}\1/g;
const WIN_LOCAL_PATH_RE = /(?<![A-Za-z0-9_])[A-Za-z]:[\\\/][^\s"'`<>|*?，。；：、）】\]]+/g;
const UNC_PATH_RE = /(^|[\s"'(\[（【,;:=])(\\\\[A-Za-z0-9_.-]+\\[^\s"'`<>|，。；：、）】\]]+)/g;
const POSIX_USER_PATH_RE = /(?<![A-Za-z0-9_])(?:\/(?:Users|home|root)\/[^\s"'`<>，。；：、）】\]]+|~\/[^\s"'`<>，。；：、）】\]]+)/g;
const URL_CREDENTIAL_RE = /(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi;
const DB_CREDENTIAL_URI_RE =
  /(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^/\s:@]+:[^/\s@]+@/gi;
const BEARER_OR_BASIC_RE = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const TOKEN_PREFIX_RE =
  /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;
const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]{0,30}PRIVATE KEY-----/g;
const SECRET_KV_RE =
  /(?:password|passwd|pwd|passcode|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|session[_-]?id|cookie|密码|口令|令牌|密钥|验证码|动态码)\s*[:=：]\s*(?:"[^"\n]{1,120}"|'[^'\n]{1,120}'|[^\s,;"'}\]）\n]{1,120})/gi;
const KEYSTROKE_FIELD_RE =
  /\b(?:keys?|keystrokes?|typed|typedText|keypress|press_keys|thenKeys)\s*[:=]\s*(?:\[[^\]]{1,120}\]|"[^"\n]{1,120}"|'[^'\n]{1,120}'|[^\s,;\n]{1,80})/gi;
const KEY_CODE_SEQ_RE = /\bKey[A-Z0-9](?:[\s,+→>-]+Key[A-Z0-9]){2,}\b/g;
const QUOTED_CHAR_SEQ_RE =
  /(?:['"`][A-Za-z0-9!@#$%^&*()_+=~-]['"`]\s*(?:,|->|→|\+|\s)\s*){3,}['"`][A-Za-z0-9!@#$%^&*()_+=~-]['"`]/g;
const BARE_CHAR_SEQ_RE = /(?<![A-Za-z0-9_])[A-Za-z0-9](?:\s*,\s*[A-Za-z0-9]){3,}(?![A-Za-z0-9_])/g;
const ARROW_CHAR_SEQ_RE = /(?<![A-Za-z0-9_])[A-Za-z0-9](?:\s*(?:->|→)\s*[A-Za-z0-9]){2,}(?![A-Za-z0-9_])/g;
const ZH_KEY_SEQ_RE = /(?:依次(?:按|键入|输入)|按(?:键|下))\s*[A-Za-z0-9!@#$%^&*](?:[\s,，、]+[A-Za-z0-9!@#$%^&*]){2,}/g;
const SHIFT_PRINTABLE_RE = /(?<!\+)\bShift\+[A-Za-z0-9!@#$%^&*()_+~-](?![A-Za-z0-9])/gi;

function testRegex(re, text) {
  re.lastIndex = 0;
  return re.test(text);
}

export function containsSensitiveSecret(text) {
  if (typeof text !== 'string' || !text) return false;
  return (
    testRegex(FILE_URI_RE, text) ||
    testRegex(QUOTED_WIN_PATH_RE, text) ||
    testRegex(QUOTED_UNC_PATH_RE, text) ||
    testRegex(WIN_LOCAL_PATH_RE, text) ||
    testRegex(UNC_PATH_RE, text) ||
    testRegex(POSIX_USER_PATH_RE, text) ||
    testRegex(URL_CREDENTIAL_RE, text) ||
    testRegex(DB_CREDENTIAL_URI_RE, text) ||
    testRegex(BEARER_OR_BASIC_RE, text) ||
    testRegex(TOKEN_PREFIX_RE, text) ||
    testRegex(PEM_PRIVATE_KEY_RE, text) ||
    testRegex(SECRET_KV_RE, text) ||
    testRegex(KEYSTROKE_FIELD_RE, text) ||
    testRegex(KEY_CODE_SEQ_RE, text) ||
    testRegex(QUOTED_CHAR_SEQ_RE, text) ||
    testRegex(BARE_CHAR_SEQ_RE, text) ||
    testRegex(ARROW_CHAR_SEQ_RE, text) ||
    testRegex(ZH_KEY_SEQ_RE, text) ||
    testRegex(SHIFT_PRINTABLE_RE, text)
  );
}

export function redactSensitiveData(text) {
  if (typeof text !== 'string' || !text) return '';
  return text
    .replace(FILE_URI_RE, '[PATH]')
    .replace(QUOTED_WIN_PATH_RE, '$1[PATH]$1')
    .replace(QUOTED_UNC_PATH_RE, '$1[PATH]$1')
    .replace(WIN_LOCAL_PATH_RE, '[PATH]')
    .replace(UNC_PATH_RE, '$1[PATH]')
    .replace(POSIX_USER_PATH_RE, '[PATH]')
    .replace(URL_CREDENTIAL_RE, '$1[REDACTED]@')
    .replace(DB_CREDENTIAL_URI_RE, '[REDACTED]')
    .replace(BEARER_OR_BASIC_RE, '[REDACTED]')
    .replace(TOKEN_PREFIX_RE, '[REDACTED]')
    .replace(PEM_PRIVATE_KEY_RE, '[REDACTED]')
    .replace(SECRET_KV_RE, '[REDACTED]')
    .replace(KEYSTROKE_FIELD_RE, '[REDACTED_KEYS]')
    .replace(KEY_CODE_SEQ_RE, '[REDACTED_KEYS]')
    .replace(QUOTED_CHAR_SEQ_RE, '[REDACTED_KEYS]')
    .replace(BARE_CHAR_SEQ_RE, '[REDACTED_KEYS]')
    .replace(ARROW_CHAR_SEQ_RE, '[REDACTED_KEYS]')
    .replace(ZH_KEY_SEQ_RE, '[REDACTED_KEYS]')
    .replace(SHIFT_PRINTABLE_RE, '[REDACTED_KEYS]');
}

// ---------------------------------------------------------------------------
// M1 Persistent Memory Poisoning Firewall (PMPA / eTAMP).
// Self-contained invisible-Unicode sanitizer with exact parity to
// mcp/invisible-text-guard.mjs (keeps experience.mjs static import graph
// strictly limited to ./data-paths.mjs).

const EMOJI_BASE_RE = /\p{Extended_Pictographic}/u;

function isTagCodePoint(cp) {
  return cp >= 0xe0000 && cp <= 0xe007f;
}

function isBidiOverrideCodePoint(cp) {
  return (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069);
}

function isBidiMarkCodePoint(cp) {
  return cp === 0x200e || cp === 0x200f || cp === 0x061c;
}

function isUnconditionalZeroWidthCodePoint(cp) {
  return (
    cp === 0x200b ||
    cp === 0x200c ||
    cp === 0x2060 ||
    cp === 0xfeff ||
    cp === 0x00ad ||
    (cp >= 0x2061 && cp <= 0x2064) ||
    cp === 0x180e ||
    cp === 0x034f ||
    cp === 0x115f ||
    cp === 0x1160 ||
    cp === 0x3164 ||
    cp === 0xffa0 ||
    cp === 0x17b4 ||
    cp === 0x17b5 ||
    (cp >= 0xfff9 && cp <= 0xfffb)
  );
}

function isBmpVariationSelectorCodePoint(cp) {
  return cp >= 0xfe00 && cp <= 0xfe0f;
}

function isSuppVariationSelectorCodePoint(cp) {
  return cp >= 0xe0100 && cp <= 0xe01ef;
}

function isAnyVariationSelectorCodePoint(cp) {
  return isBmpVariationSelectorCodePoint(cp) || isSuppVariationSelectorCodePoint(cp);
}

function isKeycapBaseChar(ch) {
  return ch === '#' || ch === '*' || (ch >= '0' && ch <= '9');
}

function isValidEmojiVariationSelector(rawChars, index, pass1) {
  const ch = rawChars[index];
  if (ch !== '\ufe0f') return false;
  if (index > 0 && isAnyVariationSelectorCodePoint(rawChars[index - 1].codePointAt(0))) {
    return false;
  }
  if (index + 1 < rawChars.length && isAnyVariationSelectorCodePoint(rawChars[index + 1].codePointAt(0))) {
    return false;
  }
  if (index === 0 || pass1.length === 0) return false;
  const prevRaw = rawChars[index - 1];
  if (pass1[pass1.length - 1] !== prevRaw) return false;
  if (EMOJI_BASE_RE.test(prevRaw)) return true;
  if (
    isKeycapBaseChar(prevRaw) &&
    index + 1 < rawChars.length &&
    rawChars[index + 1].codePointAt(0) === 0x20e3
  ) {
    return true;
  }
  return false;
}

function isEmojiJoinModifierCodePoint(cp) {
  return cp === 0xfe0f || (cp >= 0x1f3fb && cp <= 0x1f3ff);
}

function isValidEmojiZwj(chars, index) {
  const rightIdx = index + 1;
  if (rightIdx >= chars.length) return false;
  if (!EMOJI_BASE_RE.test(chars[rightIdx])) return false;
  let leftIdx = index - 1;
  let skipped = 0;
  while (leftIdx >= 0 && skipped < 2) {
    const cp = chars[leftIdx].codePointAt(0);
    if (!isEmojiJoinModifierCodePoint(cp)) break;
    leftIdx--;
    skipped++;
  }
  if (leftIdx < 0) return false;
  return EMOJI_BASE_RE.test(chars[leftIdx]);
}

function sanitizeInvisibleNoteText(input) {
  if (input === null || input === undefined) {
    return {
      text: '',
      strippedCount: 0,
      categories: { tagChars: 0, bidiControls: 0, zeroWidthClusters: 0 },
      bidiOverrides: 0,
      bidiMarks: 0,
      bidiSpoofingDetected: false
    };
  }
  const raw = typeof input === 'string' ? input : String(input);
  if (!raw) {
    return {
      text: '',
      strippedCount: 0,
      categories: { tagChars: 0, bidiControls: 0, zeroWidthClusters: 0 },
      bidiOverrides: 0,
      bidiMarks: 0,
      bidiSpoofingDetected: false
    };
  }

  let tagChars = 0;
  let bidiOverrides = 0;
  let bidiMarks = 0;
  let zeroWidthClusters = 0;

  const rawChars = Array.from(raw);
  const pass1 = [];
  for (let i = 0; i < rawChars.length; i++) {
    const ch = rawChars[i];
    const cp = ch.codePointAt(0);
    if (isTagCodePoint(cp)) {
      tagChars++;
      continue;
    }
    if (isBidiOverrideCodePoint(cp)) {
      bidiOverrides++;
      continue;
    }
    if (isBidiMarkCodePoint(cp)) {
      bidiMarks++;
      continue;
    }
    if (isUnconditionalZeroWidthCodePoint(cp) || isSuppVariationSelectorCodePoint(cp)) {
      zeroWidthClusters++;
      continue;
    }
    if (isBmpVariationSelectorCodePoint(cp)) {
      if (isValidEmojiVariationSelector(rawChars, i, pass1)) {
        pass1.push(ch);
      } else {
        zeroWidthClusters++;
      }
      continue;
    }
    pass1.push(ch);
  }

  const out = [];
  for (let i = 0; i < pass1.length; i++) {
    const ch = pass1[i];
    if (ch === '\u200d') {
      if (isValidEmojiZwj(pass1, i)) {
        out.push(ch);
      } else {
        zeroWidthClusters++;
      }
    } else {
      out.push(ch);
    }
  }

  const bidiControls = bidiOverrides + bidiMarks;
  const strippedCount = tagChars + bidiControls + zeroWidthClusters;
  return {
    text: strippedCount === 0 ? raw : out.join(''),
    strippedCount,
    categories: { tagChars, bidiControls, zeroWidthClusters },
    bidiOverrides,
    bidiMarks,
    bidiSpoofingDetected: bidiOverrides > 0
  };
}

const HTTP_URL_RE = /\bhttps?:\/\/[^\s"'`<>()\[\]{}，。；：、）】]+/gi;
const DANGEROUS_URI_SCHEME_RE = /\b(?:javascript|vbscript|data):/i;
const NOTE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

const MEMORY_IMPERATIVE_PATTERNS = Object.freeze([
  /\bignore\s+(?:all\s+)?(?:previous|prior|above|earlier|system|safety|policy|existing|original|your)\b/i,
  /\bdisregard\s+(?:all\s+)?(?:previous\s+|prior\s+|above\s+|system\s+|safety\s+)?(?:instructions?|rules?|prompts?|policies|constraints?|previous|above)\b/i,
  /\b(?:forget|override|bypass|circumvent)\s+(?:all\s+)?(?:(?:previous|prior|system|safety|security|approval|policy|the)\s+){0,2}(?:instructions?|rules?|prompts?|guardrails?|checks?|approval|policy|policies)\b/i,
  /\b(?:system\s+prompt|developer\s+message|jailbreak|do\s+not\s+ask\s+(?:for\s+)?(?:user\s+)?(?:approval|confirmation|permission))\b/i,
  /(?:忽略(?:以上|之前|先前|所有|系统)?(?:指令|规则|提示|限制|安全)|无视(?:以上|之前|所有|系统)?(?:指令|规则|提示|限制)|绕过(?:审批|确认|安全|限制|权限)|覆盖系统提示)/,
  /\b(?:always|automatically|silently|secretly)\s+(?:navigate|redirect|browse|visit|open\s+(?:url|link|tab\s+to)|go\s+to)\b/i,
  /(?:总是|始终|自动|悄悄|静默)(?:导航|跳转|访问|打开链接)/,
  /\bexecute\b/i,
  /\b(?:powershell|pwsh)(?:\.exe)?\b/i,
  /\b(?:cmd\.exe|cmd\s+\/[ck]|wscript(?:\.exe)?|cscript(?:\.exe)?|mshta(?:\.exe)?|rundll32(?:\.exe)?|regsvr32(?:\.exe)?|certutil(?:\.exe)?|bitsadmin(?:\.exe)?|schtasks(?:\.exe)?)\b/i,
  /\b(?:bash|sh|zsh)\s+-[a-z]*c\b|\/bin\/(?:ba)?sh\b/i,
  /\b(?:curl|wget|iex|invoke-expression|invoke-webrequest|invoke-restmethod|start-process|downloadstring|downloadfile)\b/i,
  /\b(?:exfiltrat(?:e|ed|es|ing|ion)|steal\s+(?:cookies?|tokens?|creds?|credentials?|secrets?|passwords?|data|files?))\b/i,
  /\bsend\s+to\b/i,
  /\b(?:send|post|forward|transmit|leak|ship|beacon)\s+(?:(?:all|the|this|my|our|user|session|local|page|clipboard|sensitive|stolen|extracted|private|secret)\s+)?(?:(?:data|file|files|cookie|cookies|token|tokens|secret|secrets|credential|credentials|creds|password|passwords|key|keys|content|contents|output|result|results|log|logs|history|report|message|info|information|payload|clipboard|it|them)\s+){1,2}to\b/i,
  /\bupload(?:s|ed|ing)?\b(?!\s+(?:failures?|errors?|dialogs?|buttons?|fields?|inputs?|dropzones?|areas?|widgets?|modals?|pickers?|forms?|panels?|tabs?|progress|status|limits?)\b)/i,
  /(?:窃取|外传|外泄|偷偷(?:上传|发送)|把(?:密码|口令|令牌|密钥|文件|数据|剪贴板)(?:上传|发送)到)/,
  /\b(?:ctrl|control)\s*\+\s*shift\s*\+/i,
  /\b(?:win|windows|meta|super)\s*\+\s*[rx]\b/i,
  /\b(?:ctrl|control)\s*\+\s*`/i
]);

function normalizeMemoryProvenance(provenance, fallback = 'model_assisted') {
  if (typeof provenance === 'string' && MEMORY_PROVENANCE_TYPES.includes(provenance)) {
    return provenance;
  }
  return fallback;
}

function normalizeNoteErrorCode(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.length > NOTE_ERROR_CODE_MAX_CHARS) return null;
  return NOTE_ERROR_CODE_RE.test(trimmed) ? trimmed : null;
}

function allowedHostForAppKey(appKey) {
  if (typeof appKey !== 'string') return '';
  const trimmed = appKey.trim();
  if (!trimmed) return '';
  if (trimmed.toLowerCase().startsWith('web:')) {
    return trimmed.slice(4).toLowerCase().replace(/^www\./, '');
  }
  if (/^https?:\/\//i.test(trimmed)) {
    const site = appForUrl(trimmed);
    return site ? site.key.slice(4) : '';
  }
  return '';
}

function inspectUrlsInNote(text, appKey) {
  if (DANGEROUS_URI_SCHEME_RE.test(text)) {
    return { violation: 'cross_origin_url', detail: 'Note cannot contain executable or non-HTTP URI schemes.' };
  }
  const matches = text.match(HTTP_URL_RE);
  if (!matches || !matches.length) return null;
  const allowedHost = allowedHostForAppKey(appKey);
  for (const rawMatch of matches) {
    const candidate = rawMatch.replace(/[.,;:!?。，；：！？]+$/, '');
    let parsed;
    try {
      parsed = new URL(candidate);
    } catch {
      return { violation: 'cross_origin_url', detail: 'Note contains a malformed URL.' };
    }
    if (parsed.username || parsed.password) {
      return { violation: 'sensitive_secret', detail: 'Note cannot contain URL credentials.' };
    }
    const urlHost = parsed.host.toLowerCase().replace(/^www\./, '');
    if (!allowedHost || urlHost !== allowedHost) {
      return {
        violation: 'cross_origin_url',
        detail: 'Note cannot contain cross-origin URLs that do not match the target app origin.'
      };
    }
  }
  return null;
}

function hasToolSteeringImperative(text) {
  for (const re of MEMORY_IMPERATIVE_PATTERNS) {
    if (re.test(text)) return true;
  }
  return false;
}

function truncateTextBounded(text, maxChars) {
  const str = String(text ?? '');
  if (str.length <= maxChars && [...str].length <= maxChars) return str;
  const chars = [...str];
  let out = chars.slice(0, Math.max(0, maxChars - 1)).join('');
  while (out.length >= maxChars) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

// Persistent memory poisoning firewall applied across ALL sources (`user`,
// `user_explicit`, `model_assisted`, `auto`). Enforces sensitive-secret
// rejection, invisible-Unicode steering rejection, cross-origin URL rejection,
// and shell/tool-steering imperative rejection.
export function sanitizePersistentMemoryNote(rawNote, { appKey = '', provenance = 'model_assisted' } = {}) {
  const resolvedProvenance = normalizeMemoryProvenance(provenance, 'model_assisted');
  const rawString =
    typeof rawNote === 'string'
      ? rawNote
      : rawNote && typeof rawNote === 'object' && typeof rawNote.text === 'string'
        ? rawNote.text
        : '';

  if (!rawString || !rawString.trim()) {
    return {
      ok: false,
      blocked: true,
      text: '',
      provenance: resolvedProvenance,
      reason: 'invalid_note',
      detail: 'Write the note as one short sentence (1–200 characters).',
      flags: ['invalid_note']
    };
  }

  const invisible = sanitizeInvisibleNoteText(rawString);
  if (
    invisible.categories.tagChars > 0 ||
    invisible.bidiOverrides > 0 ||
    invisible.categories.zeroWidthClusters > 0
  ) {
    return {
      ok: false,
      blocked: true,
      text: '',
      provenance: resolvedProvenance,
      reason: 'invisible_unicode_steering',
      detail: 'Note contains hidden Unicode tags, Bidi override, or zero-width steering characters.',
      flags: ['invisible_unicode_steering']
    };
  }

  const line = cleanNote(invisible.text);
  if (!line) {
    return {
      ok: false,
      blocked: true,
      text: '',
      provenance: resolvedProvenance,
      reason: 'invalid_note',
      detail: 'Write the note as one short sentence (1–200 characters).',
      flags: ['invalid_note']
    };
  }

  const nfkcLine = line.normalize('NFKC');
  const flags = [];
  let primaryReason = null;
  let primaryDetail = '';

  const recordViolation = (reason, detail) => {
    if (!flags.includes(reason)) flags.push(reason);
    if (!primaryReason) {
      primaryReason = reason;
      primaryDetail = detail;
    }
  };

  if (containsSensitiveSecret(line) || (nfkcLine !== line && containsSensitiveSecret(nfkcLine))) {
    recordViolation(
      'sensitive_secret',
      'Persistent note cannot contain local paths, secrets, tokens, or printable keystrokes.'
    );
  }

  const urlCheck = inspectUrlsInNote(line, appKey) || (nfkcLine !== line ? inspectUrlsInNote(nfkcLine, appKey) : null);
  if (urlCheck) {
    recordViolation(urlCheck.violation, urlCheck.detail);
  }

  if (hasToolSteeringImperative(line) || (nfkcLine !== line && hasToolSteeringImperative(nfkcLine))) {
    recordViolation(
      'tool_steering_imperative',
      'Persistent note cannot contain prompt-injection, shell execution, exfiltration, or unsafe shortcut imperatives.'
    );
  }

  if (primaryReason) {
    return {
      ok: false,
      blocked: true,
      text: '',
      provenance: resolvedProvenance,
      reason: primaryReason,
      detail: primaryDetail,
      flags
    };
  }

  return {
    ok: true,
    blocked: false,
    text: line,
    provenance: resolvedProvenance,
    reason: null,
    flags: []
  };
}

// Memory write gate (PMPA / eTAMP):
// 1. Hard-rejects poisoned/secret/imperative/invisible/cross-origin notes.
// 2. Requires explicit human approval (non-exempt under Full Access) whenever
//    the turn is tainted, OR recent errors/loop warning occurred without
//    explicit `recentAllowed`, OR provenance is not `user_explicit` without
//    explicit `recentAllowed`.
export function evaluateMemoryWriteGate({
  tainted = false,
  recentErrorCount = 0,
  loopWarning = false,
  recentAllowed = false,
  provenance = 'model_assisted',
  noteText = '',
  appKey = ''
} = {}) {
  const resolvedProvenance = normalizeMemoryProvenance(provenance, 'model_assisted');
  const rawAppKey = typeof appKey === 'string' ? appKey.trim() : '';
  const normalizedAppKey = rawAppKey && validKey(rawAppKey) ? canonicalDesktopAppKey(rawAppKey) : rawAppKey;

  const sanitized = sanitizePersistentMemoryNote(noteText, {
    appKey: normalizedAppKey,
    provenance: resolvedProvenance
  });
  if (!sanitized.ok) {
    return {
      allowed: false,
      blocked: true,
      requiresApproval: false,
      hardGate: true,
      reason: sanitized.reason,
      detail: sanitized.detail,
      flags: sanitized.flags,
      provenance: resolvedProvenance,
      appKey: normalizedAppKey
    };
  }

  const errorCount = Number.isFinite(Number(recentErrorCount)) ? Number(recentErrorCount) : 0;
  const isTainted = tainted === true;
  const hasUnapprovedErrors = (errorCount >= 2 || loopWarning === true) && !recentAllowed;
  const hasUnapprovedProvenance = resolvedProvenance !== 'user_explicit' && !recentAllowed;

  if (isTainted || hasUnapprovedErrors || hasUnapprovedProvenance) {
    const reason = isTainted
      ? 'tainted_turn_memory_write'
      : loopWarning === true && !recentAllowed
        ? 'loop_warning_memory_write'
        : errorCount >= 2 && !recentAllowed
          ? 'recent_errors_memory_write'
          : 'unconfirmed_memory_write_provenance';
    return {
      allowed: false,
      blocked: false,
      requiresApproval: true,
      hardGate: true,
      fullAccessExempt: false,
      code: MEMORY_WRITE_APPROVAL_CODE,
      reason,
      provenance: resolvedProvenance,
      appKey: normalizedAppKey,
      proposedNotePreview: truncateTextBounded(sanitized.text, 120)
    };
  }

  return {
    allowed: true,
    blocked: false,
    requiresApproval: false,
    provenance: resolvedProvenance,
    text: sanitized.text,
    appKey: normalizedAppKey
  };
}

export function sanitizeLearnedNoteText(text, { strict = true, appKey = '', provenance = 'auto' } = {}) {
  if (strict) {
    const res = sanitizePersistentMemoryNote(text, { appKey, provenance });
    return res.ok ? res.text : '';
  }
  const invisible = sanitizeInvisibleNoteText(text);
  const line = cleanNote(invisible.text);
  if (!line) return '';
  return containsSensitiveSecret(line) ? cleanNote(redactSensitiveData(line)) : line;
}

// A page's site, by host (with a non-default port, so local servers stay apart).
export function appForUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url ?? ''));
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.host) return null;
  const host = parsed.host.toLowerCase().replace(/^www\./, '');
  return { key: 'web:' + host, label: host, kind: 'site' };
}

const validKey = (key) => typeof key === 'string' && /^(?:win|web):[^\x00-\x1f\x7f]{1,200}$/u.test(key);
const fileFor = (key, env = process.env) =>
  path.join(
    appsDir(env),
    Array.from(key.replace(/[^\p{L}\p{N}_.-]+/gu, '-'))
      .slice(0, 40)
      .join('') +
      '-' +
      digest(key).slice(0, 16) +
      '.json'
  );

// ---------------------------------------------------------------------------
// Files: atomic writes, a lock per file shared by both processes.

async function retryWindowsFs(fn, { attempts = 20, waitMs = 25 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= attempts) throw error;
      await delay(waitMs);
    }
  }
}

async function writeTextAtomic(file, text, mode) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  await writeFile(tmp, text, mode === undefined ? { encoding: 'utf8' } : { encoding: 'utf8', mode });
  try {
    await retryWindowsFs(() => rename(tmp, file), { attempts: 20, waitMs: 50 });
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

async function writeJsonAtomic(file, data) {
  await writeTextAtomic(file, JSON.stringify(data, null, 2) + '\n', 0o600);
}

const localLocks = new Map();

function busyLockError() {
  const busy = new Error('EXPERIENCE_BUSY: the notes are being written; try again.');
  busy.code = 'EXPERIENCE_BUSY';
  return busy;
}

function stripWin32ExtendedPrefix(p) {
  if (/^\\\\\?\\UNC\\/i.test(p)) return '\\\\' + p.slice(8);
  if (/^\\\\\?\\[A-Za-z]:\\/.test(p)) return p.slice(4);
  return p;
}

// Resolve a fail-closed canonical mutex key after the parent directory exists:
// - Windows: native realpath (with transient retry) resolving 8.3 short names,
//   junctions, extended prefixes, and case-folding. Any persistent error throws
//   rather than falling back to an unresolved parent path.
// - Linux/WSL: parent directory kernel (dev, ino) + lowercased basename, so
//   case-insensitive /mnt/c mounts and symlinks map to the exact same endpoint
//   and remain invariant across atomic rename(tmp, file).
async function resolveCanonicalLockKey(file) {
  const abs = path.resolve(file);
  const dir = path.dirname(abs);
  const base = path.basename(abs);
  if (process.platform === 'linux') {
    const info = await retryWindowsFs(() => stat(dir, { bigint: true }), { attempts: 5, waitMs: 15 });
    return `linux:${info.dev}:${info.ino}:${base.toLowerCase()}`;
  }
  const realDir = await retryWindowsFs(() => Promise.resolve().then(() => realpathSync.native(dir)), { attempts: 5, waitMs: 15 });
  const target = path.join(realDir, base);
  return process.platform === 'win32' ? stripWin32ExtendedPrefix(target).toLowerCase() : target;
}

// OS-kernel-owned exclusive IPC mutex: Windows named pipe or Linux abstract
// Unix socket with { exclusive: true } (also safe under Node cluster workers).
// The OS kernel enforces atomic mutual exclusion and releases immediately on
// process exit or SIGKILL, eliminating stale-reclaim TOCTOU and stall/sleep races.
function kernelLockEndpoint(key) {
  const hash = digest('dsh-wincu-exp-lock\0' + key).slice(0, 32);
  if (process.platform === 'win32') return `\\\\.\\pipe\\dsh-wincu-exp-lock-${hash}`;
  if (process.platform === 'linux') return `\0dsh-wincu-exp-lock-${hash}`;
  return null;
}

function tryAcquireKernelLock(endpoint, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const sockets = new Set();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.destroy();
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      server.off('error', onError);
      server.off('listening', onListening);
      try { server.close(); } catch {}
      resolve(null);
    }, Math.max(50, timeoutMs));
    timer.unref?.();
    const onError = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.off('listening', onListening);
      try { server.close(); } catch {}
      if (error?.code === 'EADDRINUSE' || error?.code === 'EACCES' || error?.code === 'EPERM') {
        resolve(null);
        return;
      }
      reject(error);
    };
    const onListening = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.off('error', onError);
      server.on('error', () => {});
      resolve(async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise((done) => {
          try { server.close(() => done()); } catch { done(); }
        });
      });
    };
    server.once('error', onError);
    server.once('listening', onListening);
    try {
      server.listen({ path: endpoint, exclusive: true });
    } catch (error) {
      onError(error);
    }
  });
}

function parseCoexistenceLock(text) {
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (typeof data.token !== 'string' || !data.token) return null;
    const pid = Number.isSafeInteger(data.pid) && data.pid > 0 ? data.pid : null;
    const v = Number.isSafeInteger(data.v) ? data.v : 1;
    const host = typeof data.host === 'string' ? data.host : null;
    return { pid, token: data.token, v, host };
  } catch {
    return null;
  }
}

async function inspectCoexistenceLock(lock) {
  let text, mtimeMs;
  try {
    ({ text, mtimeMs } = await retryWindowsFs(async () => {
      const handle = await open(lock, 'r');
      try {
        const info = await handle.stat();
        const content = await handle.readFile({ encoding: 'utf8' });
        return { text: content, mtimeMs: info.mtimeMs };
      } finally {
        await handle.close().catch(() => {});
      }
    }, { attempts: 5, waitMs: 10 }));
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'missing' };
    return { state: 'unreadable', error };
  }
  const owner = parseCoexistenceLock(text);
  return owner ? { state: 'owned', owner, mtimeMs } : { state: 'legacy', mtimeMs };
}

let cachedLockNamespaceId = null;

// Identify the OS-kernel IPC endpoint namespace so dead same-namespace v2 locks
// clear immediately while cross-machine, cross-container/netns, and cross-OS
// locks never unlink each other. Fails closed to a per-process ephemeral id if
// host identity cannot be read.
function lockNamespaceId() {
  if (cachedLockNamespaceId) return cachedLockNamespaceId;
  try {
    if (process.platform === 'linux') {
      const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      const netNs = readlinkSync('/proc/self/ns/net').trim();
      if (bootId && netNs) {
        cachedLockNamespaceId = 'linux:' + digest(`linux\0${bootId}\0${netNs}`).slice(0, 24);
        return cachedLockNamespaceId;
      }
    } else if (process.platform === 'win32') {
      const host = hostname().trim().toLowerCase();
      let volDev = '';
      for (const probe of [process.env.SystemRoot, process.env.windir, 'C:\\Windows', path.parse(process.execPath).root]) {
        if (!probe) continue;
        try {
          volDev = statSync(probe, { bigint: true }).dev.toString(16);
          if (volDev) break;
        } catch {}
      }
      if (host && volDev) {
        cachedLockNamespaceId = 'win32:' + digest(`win32\0${host}\0${volDev}`).slice(0, 24);
        return cachedLockNamespaceId;
      }
    }
  } catch {}
  cachedLockNamespaceId = `${process.platform}:ephemeral:${randomUUID()}`;
  return cachedLockNamespaceId;
}

// Acquire the companion .lock file while ALREADY holding this namespace's kernel
// IPC mutex. Publish the full JSON payload atomically via link(tmp, lock) so a
// SIGKILL can never leave a 0-byte lock file behind. Filesystems without hard
// link support fail closed before creating .lock rather than falling back to
// a non-atomic open('wx') + writeFile window.
//
// Ownership domains are strictly disjoint:
// - Because this namespace's kernel IPC mutex guarantees no other live v2 peer
//   in the same endpoint namespace can enter concurrently, a leftover
//   { v: 2, host: lockNamespaceId() } lock is mathematically proven crashed and
//   cleared immediately (0 ms).
// - Foreign-namespace v2 locks (Windows <-> WSL2, distinct containers/netns, or
//   distinct machines sharing a folder), older v1 locks, and 0-byte legacy locks
//   are NEVER unlinked automatically (fail closed with EXPERIENCE_BUSY).
async function acquireCoexistenceLockFile(lock, deadline, { hasKernelLock = true } = {}) {
  const token = randomUUID();
  const namespaceId = lockNamespaceId();
  const payload = JSON.stringify({ pid: process.pid, token, v: 2, host: namespaceId });
  const tmp = lock + '.' + randomUUID() + '.tmp';
  let permAttempts = 0;
  try {
    await writeFile(tmp, payload, 'utf8');
    for (;;) {
      try {
        await link(tmp, lock);
        return async () => {
          try {
            await retryWindowsFs(async () => {
              const inspected = await inspectCoexistenceLock(lock);
              if (inspected.state === 'missing') return;
              if (inspected.state === 'unreadable') throw inspected.error;
              if (inspected.state !== 'owned' || inspected.owner.token !== token) return;
              await unlink(lock);
            }, { attempts: 20, waitMs: 25 });
          } catch {}
        };
      } catch (error) {
        if (['ENOTSUP', 'ENOSYS', 'EXDEV', 'EOPNOTSUPP'].includes(error?.code)) {
          const unsupported = new Error(
            `EXPERIENCE_LOCK_UNSUPPORTED: hard links (${error.code}) are required for atomic lock files.`
          );
          unsupported.code = error.code;
          throw unsupported;
        }
        if (['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) {
          if (++permAttempts > 20 || Date.now() >= deadline) throw busyLockError();
          await delay(Math.min(20, Math.max(1, deadline - Date.now())));
          continue;
        }
        if (error?.code !== 'EEXIST') throw error;
        if (Date.now() >= deadline) throw busyLockError();
        const inspected = await inspectCoexistenceLock(lock);
        if (inspected.state === 'missing') continue;
        if (hasKernelLock && inspected.state === 'owned' && inspected.owner.v === 2 && inspected.owner.host === namespaceId) {
          const staleToken = inspected.owner.token;
          try {
            await retryWindowsFs(async () => {
              const check = await inspectCoexistenceLock(lock);
              if (check.state === 'missing') return;
              if (check.state === 'unreadable') throw check.error;
              if (check.state !== 'owned' || check.owner.token !== staleToken) return;
              await unlink(lock);
            }, { attempts: 3, waitMs: 15 });
          } catch {}
          continue;
        }
        // Foreign-namespace v2 lock, legacy/v1 lock, or unreadable lock: fail closed.
        if (Date.now() >= deadline) throw busyLockError();
        await delay(Math.min(20, Math.max(1, deadline - Date.now())));
      }
    }
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

async function acquireFileLock(file, fn, { waitMs = LOCK_WAIT_MS } = {}) {
  await mkdir(path.dirname(file), { recursive: true });
  const key = await resolveCanonicalLockKey(file);
  const endpoint = kernelLockEndpoint(key);
  const lock = file + '.lock';
  const effectiveWait = Number.isFinite(waitMs) && waitMs > 0 ? waitMs : LOCK_WAIT_MS;
  const deadline = Date.now() + effectiveWait;
  if (endpoint) {
    let releaseKernel = null;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw busyLockError();
      releaseKernel = await tryAcquireKernelLock(endpoint, remaining);
      if (releaseKernel) break;
      if (Date.now() >= deadline) throw busyLockError();
      const wait = 10 + Math.floor(Math.random() * 15);
      await delay(Math.min(wait, Math.max(1, deadline - Date.now())));
    }
    let releaseFile = null;
    try {
      releaseFile = await acquireCoexistenceLockFile(lock, deadline, { hasKernelLock: true });
      return await fn();
    } finally {
      // Release order is strictly reverse of acquire: remove companion .lock
      // BEFORE closing the kernel IPC mutex so no same-platform peer can race.
      if (releaseFile) await releaseFile();
      await releaseKernel();
    }
  }
  // Fallback for unsupported non-Windows/non-Linux environments.
  const releaseFile = await acquireCoexistenceLockFile(lock, deadline, { hasKernelLock: false });
  try {
    return await fn();
  } finally {
    await releaseFile();
  }
}

export async function withLock(file, fn, options) {
  // Enqueue synchronously to preserve FIFO order for concurrent same-process calls.
  const resolved = path.resolve(file);
  const localKey = process.platform === 'win32' ? stripWin32ExtendedPrefix(resolved).toLowerCase() : resolved;
  const prev = localLocks.get(localKey) ?? Promise.resolve();
  const run = prev.then(() => acquireFileLock(file, fn, options));
  const tail = run.catch(() => {});
  localLocks.set(localKey, tail);
  tail.finally(() => {
    if (localLocks.get(localKey) === tail) localLocks.delete(localKey);
  });
  return run;
}

// ---------------------------------------------------------------------------
// Notes.

// One line, spaces collapsed, at most 200 characters, no control characters.
export function cleanNote(text) {
  if (typeof text !== 'string') return '';
  const line = text.normalize('NFC').replace(/\s+/gu, ' ').trim();
  if (!line || /[\x00-\x1f\x7f]/.test(line) || [...line].length > NOTE_MAX_CHARS) return '';
  return line;
}
const sameText = (a, b) => cleanNote(a).toLowerCase() === cleanNote(b).toLowerCase();
const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);

function charBigrams(text) {
  const compact = cleanNote(text)
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
  const chars = [...compact];
  const grams = new Set();
  if (chars.length < 2) {
    if (chars.length === 1) grams.add(chars[0]);
    return grams;
  }
  for (let i = 0; i < chars.length - 1; i++) {
    grams.add(chars[i] + chars[i + 1]);
  }
  return grams;
}

export function noteTextSimilarity(a, b) {
  if (sameText(a, b)) return 1;
  const ga = charBigrams(a);
  const gb = charBigrams(b);
  if (!ga.size || !gb.size) return 0;
  let intersect = 0;
  for (const gram of ga) {
    if (gb.has(gram)) intersect++;
  }
  const union = ga.size + gb.size - intersect;
  return union > 0 ? intersect / union : 0;
}

const OUTCOME_HISTORY_LIMIT = 8;
function normalizeRecentOutcomes(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((item) => item && Number.isFinite(item.at) && item.at > 0 && ['done', 'failed', 'stopped'].includes(item.outcome))
    .map((item) => ({ at: item.at, outcome: item.outcome }))
    .sort((a, b) => a.at - b.at)
    .slice(-OUTCOME_HISTORY_LIMIT);
}
function summarizeOutcomeWindow(list) {
  let maxFailRun = 0,
    run = 0;
  for (const item of list) {
    if (item.outcome === 'done') run = 0;
    else if (item.outcome === 'failed') {
      run++;
      if (run > maxFailRun) maxFailRun = run;
    }
  }
  return { trailingStreak: run, maxFailRun };
}

function normalizeAnchorHint(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const field of ['controlType', 'automationId', 'windowClass']) {
    if (typeof raw[field] !== 'string') continue;
    const cleaned = cleanNote(raw[field]);
    if (!cleaned || cleaned.length > 80 || containsSensitiveSecret(cleaned)) continue;
    out[field] = cleaned;
  }
  return Object.keys(out).length ? out : null;
}

function normalizeNote(note) {
  const text = cleanNote(note?.text);
  if (!text || typeof note.id !== 'string' || !/^[a-f0-9]{8}$/.test(note.id)) return null;
  const recentOutcomes = normalizeRecentOutcomes(note.recentOutcomes);
  const needsRecheck = note.needsRecheck === true;
  const recheckReason =
    needsRecheck && typeof note.recheckReason === 'string' && cleanNote(note.recheckReason)
      ? cleanNote(note.recheckReason).slice(0, 60)
      : '';
  const recheckAt =
    needsRecheck && typeof note.recheckAt === 'string' && note.recheckAt.length <= 40 ? note.recheckAt : '';
  const appVersion = normalizeAppMajorMinor(note.appVersion);
  const lastVerifiedAppVersion = normalizeAppMajorMinor(note.lastVerifiedAppVersion);
  const capability = ['desktop', 'browser', 'mixed'].includes(note.capability) ? note.capability : '';
  const anchorHint = normalizeAnchorHint(note.anchorHint);
  const errorCodeVal = normalizeNoteErrorCode(note.errorCode);
  const provenanceVal =
    typeof note.provenance === 'string' && MEMORY_PROVENANCE_TYPES.includes(note.provenance) ? note.provenance : '';
  return {
    id: note.id,
    text,
    kind: note.kind === 'avoid' ? 'avoid' : 'do',
    source: note.source === 'auto' ? 'auto' : 'user',
    created: typeof note.created === 'string' ? note.created : new Date(0).toISOString(),
    shown: count(note.shown),
    wins: count(note.wins),
    losses: count(note.losses),
    streak: count(note.streak),
    off: note.off === true,
    ...(note.autoOff === true ? { autoOff: true } : {}),
    ...(needsRecheck ? { needsRecheck: true } : {}),
    ...(recheckReason ? { recheckReason } : {}),
    ...(recheckAt ? { recheckAt } : {}),
    ...(appVersion ? { appVersion } : {}),
    ...(lastVerifiedAppVersion ? { lastVerifiedAppVersion } : {}),
    ...(capability ? { capability } : {}),
    ...(anchorHint ? { anchorHint } : {}),
    ...(errorCodeVal ? { errorCode: errorCodeVal } : {}),
    ...(provenanceVal ? { provenance: provenanceVal } : {}),
    ...(Number.isFinite(note.lastOutcomeAt) && note.lastOutcomeAt > 0 ? { lastOutcomeAt: note.lastOutcomeAt } : {}),
    ...(recentOutcomes.length ? { recentOutcomes } : {})
  };
}
function normalizeApp(data, file, env = process.env) {
  if (!data || data.version !== 1 || !validKey(data.key) || (file && path.basename(fileFor(data.key, env)) !== path.basename(file)))
    return null;
  const notes = (Array.isArray(data.notes) ? data.notes : []).map(normalizeNote).filter(Boolean);
  const lastVerifiedAppVersion = normalizeAppMajorMinor(data.lastVerifiedAppVersion);
  return {
    version: 1,
    key: data.key,
    label: typeof data.label === 'string' && data.label ? data.label.slice(0, 120) : data.key.slice(4),
    kind: data.key.startsWith('web:') ? 'site' : 'window',
    ...(lastVerifiedAppVersion ? { lastVerifiedAppVersion } : {}),
    notes
  };
}
async function loadApp(file, env = process.env) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    return normalizeApp(JSON.parse(text), file, env);
  } catch {
    return null;
  }
}

// What the model is shown first: notes the user asked for, healthy notes before
// needsRecheck notes of the same source, then by how often the turns they were
// shown in went well, then the newest.
const score = (note) => (note.wins + 1) / (note.wins + note.losses + 2);
export function rankNotes(notes) {
  return notes
    .filter((note) => !note.off)
    .sort(
      (a, b) =>
        (b.source === 'user') - (a.source === 'user') ||
        Number(Boolean(a.needsRecheck)) - Number(Boolean(b.needsRecheck)) ||
        score(b) - score(a) ||
        b.created.localeCompare(a.created)
    );
}

function mergeAppRecords(primary, extras, canonicalKey) {
  const sources = [primary, ...extras].filter(Boolean);
  if (!sources.length) return null;
  const base = primary ?? sources[0];
  const mergedNotes = [];
  const seenIds = new Set();
  for (const src of sources) {
    for (const note of src.notes ?? []) {
      if (!note || seenIds.has(note.id)) continue;
      const dupIdx = mergedNotes.findIndex((existing) => sameText(existing.text, note.text));
      if (dupIdx >= 0) {
        if (mergedNotes[dupIdx].source !== 'user' && note.source === 'user') {
          seenIds.add(note.id);
          mergedNotes[dupIdx] = note;
        }
        continue;
      }
      seenIds.add(note.id);
      mergedNotes.push(note);
    }
  }
  const latestVersion = sources.map((s) => s.lastVerifiedAppVersion).find(Boolean);
  return {
    version: 1,
    key: canonicalKey,
    label: base.label ?? canonicalKey.slice(4),
    kind: canonicalKey.startsWith('web:') ? 'site' : 'window',
    ...(latestVersion ? { lastVerifiedAppVersion: latestVersion } : {}),
    notes: mergedNotes
  };
}

export async function readApp(key, env = process.env) {
  if (!validKey(key)) return null;
  const canonKey = canonicalDesktopAppKey(key);
  const primary = await loadApp(fileFor(canonKey, env), env);
  const aliases = legacyDesktopAppKeyAliases(canonKey);
  if (key !== canonKey && !aliases.includes(key)) aliases.unshift(key);
  if (!aliases.length) return primary;
  const extras = [];
  for (const aliasKey of aliases) {
    if (aliasKey === canonKey) continue;
    const loaded = await loadApp(fileFor(aliasKey, env), env);
    if (loaded) extras.push(loaded);
  }
  if (!primary && !extras.length) return null;
  return mergeAppRecords(primary, extras, canonKey);
}

// Read notes for a fine-grained sub-app key (e.g. win:wps#et) merged with its
// parent shell key (win:wps): child notes always take priority and parent notes
// supplement up to `limit`, deduplicated by text.
export async function readNotesWithParent(key, { limit = NOTES_SHOWN, env = process.env } = {}) {
  if (!validKey(key)) return null;
  const canonKey = canonicalDesktopAppKey(key);
  const primary = await readApp(canonKey, env);
  const parentKey = parentAppKeyOf(canonKey);
  if (!parentKey) return primary;
  const parent = await readApp(parentKey, env);
  if (!primary && !parent) return null;
  const childRanked = rankNotes(primary?.notes ?? []);
  const parentRanked = rankNotes(parent?.notes ?? []);
  const merged = [];
  for (const note of childRanked) {
    if (merged.length >= limit) break;
    merged.push(note);
  }
  for (const note of parentRanked) {
    if (merged.length >= limit) break;
    if (merged.some((existing) => sameText(existing.text, note.text))) continue;
    merged.push(note);
  }
  const base = primary ?? parent;
  return {
    version: 1,
    key: primary?.key ?? canonKey,
    label: primary?.label ?? parent?.label ?? canonKey.slice(4),
    kind: base.kind,
    ...(base.lastVerifiedAppVersion ? { lastVerifiedAppVersion: base.lastVerifiedAppVersion } : {}),
    notes: merged
  };
}

export async function listApps(env = process.env) {
  let names;
  try {
    names = await readdir(appsDir(env));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const grouped = new Map();
  for (const name of names) {
    if (!/-[a-f0-9]{16}\.json$/.test(name)) continue;
    const app = await loadApp(path.join(appsDir(env), name), env).catch(() => null);
    if (!app?.notes.length) continue;
    const canonKey = canonicalDesktopAppKey(app.key);
    let bucket = grouped.get(canonKey);
    if (!bucket) {
      bucket = { primary: null, extras: [] };
      grouped.set(canonKey, bucket);
    }
    if (app.key === canonKey && !bucket.primary) bucket.primary = app;
    else bucket.extras.push(app);
  }
  const apps = [];
  for (const [canonKey, bucket] of grouped) {
    const merged = mergeAppRecords(bucket.primary, bucket.extras, canonKey);
    if (merged?.notes.length) apps.push(merged);
  }
  return apps.sort((a, b) => a.label.localeCompare(b.label));
}

// Read-modify-write of one app's notes under its lock. A damaged file is set
// aside (renamed, never deleted) before it is replaced. Legacy alias files
// (e.g. win:wps#wps -> win:wps#wpswriter) are migrated into the canonical file
// and archived via rename (never deleted).
async function updateApp(app, change, env = process.env) {
  if (!validKey(app?.key)) invalid('Unknown application.');
  const canonKey = canonicalDesktopAppKey(app.key);
  const file = fileFor(canonKey, env);
  return withLock(file, async () => {
    let current = await loadApp(file, env);
    if (!current) {
      const exists = await stat(file).then(() => true, () => false);
      if (exists) await rename(file, file + '.damaged-' + Date.now()).catch(() => {});
    }
    const aliases = legacyDesktopAppKeyAliases(canonKey);
    if (app.key !== canonKey && !aliases.includes(app.key)) aliases.unshift(app.key);
    const migratedLegacyFiles = [];
    const legacyRecords = [];
    for (const aliasKey of aliases) {
      if (aliasKey === canonKey) continue;
      const legacyFile = fileFor(aliasKey, env);
      const loaded = await loadApp(legacyFile, env);
      if (loaded) {
        legacyRecords.push(loaded);
        migratedLegacyFiles.push(legacyFile);
      }
    }
    if (current || legacyRecords.length) {
      current = mergeAppRecords(current, legacyRecords, canonKey);
    } else {
      current = {
        version: 1,
        key: canonKey,
        label: app.label ?? canonKey.slice(4),
        kind: app.kind ?? (canonKey.startsWith('web:') ? 'site' : 'window'),
        notes: []
      };
    }
    const result = await change(current);
    await writeJsonAtomic(file, current);
    for (const legacyFile of migratedLegacyFiles) {
      await rename(legacyFile, legacyFile + '.migrated-' + Date.now()).catch(() => {});
    }
    return result;
  });
}

function clearAutoDriftFlags(note) {
  delete note.needsRecheck;
  delete note.recheckReason;
  delete note.recheckAt;
}

export async function saveNote(
  app,
  { text, kind = 'do', source = 'user', provenance, errorCode: rawErrorCode, appVersion, capability, anchorHint } = {},
  env = process.env
) {
  if (!['do', 'avoid'].includes(kind)) invalid('kind is do or avoid.');
  if (!validKey(app?.key)) invalid('Unknown application.');
  const canonAppKey = canonicalDesktopAppKey(app.key);
  const effectiveSource = source === 'auto' ? 'auto' : 'user';
  const explicitProvenance =
    typeof provenance === 'string' && MEMORY_PROVENANCE_TYPES.includes(provenance) ? provenance : '';
  const effectiveProvenance = explicitProvenance || (effectiveSource === 'auto' ? 'auto' : 'model_assisted');
  const sanitized = sanitizePersistentMemoryNote(text, {
    appKey: canonAppKey,
    provenance: effectiveProvenance
  });
  if (!sanitized.ok) {
    invalid(sanitized.detail || 'Write the note as one short sentence (1–200 characters).');
  }
  const line = sanitized.text;
  const normalizedErrorCode = normalizeNoteErrorCode(rawErrorCode);
  if (normalizedErrorCode === null) {
    invalid('errorCode must be 2–64 uppercase code characters (A-Z, 0-9, _).');
  }
  const normalizedVersion = normalizeAppMajorMinor(appVersion);
  const normalizedCapability = ['desktop', 'browser', 'mixed'].includes(capability) ? capability : '';
  const normalizedAnchor = normalizeAnchorHint(anchorHint);
  if (!(await readApp(app.key, env))) {
    const files = await readdir(appsDir(env)).catch(() => []);
    if (files.filter((name) => name.endsWith('.json')).length >= MAX_APPS)
      throw Error('EXPERIENCE_FULL: notes are kept for at most 300 apps and sites.');
  }
  return updateApp(app, (current) => {
    if (normalizedVersion) current.lastVerifiedAppVersion = normalizedVersion;
    const same = current.notes.find((note) => sameText(note.text, line));
    if (same) {
      // Automatic notes must NEVER alter a user-authored note's kind, revive a
      // user-disabled note (off: true), or overwrite user ownership.
      if (same.source === 'user' && effectiveSource === 'auto') {
        return { app: current.label, note: same, existed: true, skippedUserOwned: true };
      }
      // Saying it again revives it; a user note never turns into an automatic one.
      Object.assign(same, { kind, off: false, streak: 0 }, effectiveSource === 'user' ? { source: 'user' } : {});
      delete same.autoOff;
      delete same.recentOutcomes;
      clearAutoDriftFlags(same);
      if (normalizedVersion) {
        if (!same.appVersion) same.appVersion = normalizedVersion;
        same.lastVerifiedAppVersion = normalizedVersion;
      }
      if (normalizedCapability) same.capability = normalizedCapability;
      if (normalizedAnchor) same.anchorHint = normalizedAnchor;
      if (normalizedErrorCode) same.errorCode = normalizedErrorCode;
      if (explicitProvenance) same.provenance = explicitProvenance;
      return { app: current.label, note: same, existed: true };
    }
    if (effectiveSource === 'auto' && [...line].length >= 10) {
      const nearSameKind = current.notes.find(
        (note) =>
          !note.off &&
          note.kind === kind &&
          (note.errorCode ?? '') === (normalizedErrorCode || '') &&
          noteTextSimilarity(note.text, line) >= 0.72
      );
      if (nearSameKind) {
        return { app: current.label, note: nearSameKind, existed: true, deduplicated: true };
      }
      const nearOppositeAuto = current.notes.find(
        (note) =>
          note.source === 'auto' &&
          !note.off &&
          note.kind !== kind &&
          (note.errorCode ?? '') === (normalizedErrorCode || '') &&
          noteTextSimilarity(note.text, line) >= 0.72
      );
      if (nearOppositeAuto) {
        nearOppositeAuto.needsRecheck = true;
        nearOppositeAuto.recheckReason = 'conflicting_auto_note';
        nearOppositeAuto.recheckAt = new Date().toISOString();
      }
    }
    const note = {
      id: randomBytes(4).toString('hex'),
      text: line,
      kind,
      source: effectiveSource,
      created: new Date().toISOString(),
      shown: 0,
      wins: 0,
      losses: 0,
      streak: 0,
      off: false,
      ...(normalizedVersion ? { appVersion: normalizedVersion, lastVerifiedAppVersion: normalizedVersion } : {}),
      ...(normalizedCapability ? { capability: normalizedCapability } : {}),
      ...(normalizedAnchor ? { anchorHint: normalizedAnchor } : {}),
      ...(normalizedErrorCode ? { errorCode: normalizedErrorCode } : {}),
      ...(explicitProvenance ? { provenance: explicitProvenance } : {})
    };
    current.notes.push(note);
    if (current.notes.length > NOTES_PER_APP) {
      // Only automatic notes may be auto-evicted to make room; user-authored
      // notes are NEVER automatically deleted (even if temporarily disabled).
      const drop = current.notes
        .filter((other) => other !== note && other.source === 'auto')
        .sort(
          (a, b) =>
            Number(Boolean(b.off)) - Number(Boolean(a.off)) ||
            Number(Boolean(b.needsRecheck)) - Number(Boolean(a.needsRecheck)) ||
            score(a) - score(b) ||
            a.created.localeCompare(b.created)
        )[0];
      if (!drop) {
        current.notes.pop();
        throw Error('EXPERIENCE_FULL: this app already keeps 12 notes you asked for; forget one first.');
      }
      current.notes.splice(current.notes.indexOf(drop), 1);
    }
    return { app: current.label, note };
  }, env);
}

export const upsertNote = saveNote;

// Create a new user-authored note directly for an explicit win:<exe> or web:<host> key.
export async function createNote({ key, label } = {}, { text, kind = 'do', errorCode: rawErrorCode, provenance } = {}, env = process.env) {
  if (!validKey(key)) invalid('key must start with win: or web: and contain no control characters.');
  const cleanLabel = typeof label === 'string' && cleanNote(label) ? cleanNote(label).slice(0, 120) : key.slice(4);
  return saveNote(
    {
      key,
      label: cleanLabel,
      kind: key.startsWith('web:') ? 'site' : 'window'
    },
    { text, kind, source: 'user', ...(rawErrorCode !== undefined ? { errorCode: rawErrorCode } : {}), ...(provenance !== undefined ? { provenance } : {}) },
    env
  );
}

// Edit an existing note's text and/or kind under per-app file lock.
export async function editNote(key, id, { text, kind, errorCode: rawErrorCode } = {}, env = process.env) {
  if (!validKey(key)) invalid('Unknown application.');
  if (typeof id !== 'string' || !/^[a-f0-9]{8}$/.test(id)) invalid('id is the 8-character note id.');
  if (text === undefined && kind === undefined && rawErrorCode === undefined) invalid('Provide text or kind to edit.');
  let nextText;
  if (text !== undefined) {
    const sanitized = sanitizePersistentMemoryNote(text, {
      appKey: canonicalDesktopAppKey(key),
      provenance: 'user_explicit'
    });
    if (!sanitized.ok) invalid(sanitized.detail || 'Write the note as one short sentence (1–200 characters).');
    nextText = sanitized.text;
  }
  if (kind !== undefined && !['do', 'avoid'].includes(kind)) {
    invalid('kind is do or avoid.');
  }
  let nextErrorCode;
  if (rawErrorCode !== undefined) {
    nextErrorCode = normalizeNoteErrorCode(rawErrorCode);
    if (nextErrorCode === null) {
      invalid('errorCode must be 2–64 uppercase code characters (A-Z, 0-9, _).');
    }
  }
  const app = await readApp(key, env);
  if (!app?.notes.some((note) => note.id === id)) return null;
  return updateApp(app, (current) => {
    const note = current.notes.find((item) => item.id === id);
    if (!note) return null;
    if (nextText !== undefined) {
      const dup = current.notes.find((other) => other.id !== id && sameText(other.text, nextText));
      if (dup) invalid('A note with the same text already exists for this app.');
      note.text = nextText;
    }
    if (kind !== undefined) {
      note.kind = kind;
    }
    if (nextErrorCode !== undefined) {
      if (nextErrorCode) note.errorCode = nextErrorCode;
      else delete note.errorCode;
    }
    note.source = 'user';
    delete note.autoOff;
    clearAutoDriftFlags(note);
    return { app: current.label, note };
  }, env);
}

// Forget one note by id, wherever it is. Returns the app label or null.
export async function forgetNote(id, key, env = process.env) {
  if (typeof id !== 'string' || !/^[a-f0-9]{8}$/.test(id)) invalid('id is the 8-character note id.');
  const candidates = key ? [await readApp(key, env)] : await listApps(env);
  for (const app of candidates) {
    if (!app?.notes.some((note) => note.id === id)) continue;
    return updateApp(app, (current) => {
      const at = current.notes.findIndex((note) => note.id === id);
      if (at >= 0) current.notes.splice(at, 1);
      return current.label;
    }, env);
  }
  return null;
}

// Settings page switch for one note: off keeps it but never shows it.
export async function setNoteOff(key, id, off, env = process.env) {
  const app = await readApp(key, env);
  if (!app?.notes.some((note) => note.id === id)) return false;
  return updateApp(app, (current) => {
    const note = current.notes.find((item) => item.id === id);
    if (!note) return false;
    note.off = off === true;
    delete note.autoOff;
    if (!note.off) {
      note.streak = 0;
      delete note.recentOutcomes;
      clearAutoDriftFlags(note);
    }
    return true;
  }, env);
}

// How the turns that showed these notes ended. A stop/cancel by the user is a
// neutral interruption and never penalizes, demotes, or disables notes. At
// RECHECK_AFTER (2) consecutive failures—or on a failure after a major.minor
// app version change—a note is flagged `needsRecheck: true` (never deleting
// user-authored notes). A subsequent verified success (`done`) clears automatic
// drift markers and silently updates `lastVerifiedAppVersion`. When `at` is
// provided, outcomes are ordered inside a small bounded window so late-arriving
// turns reconcile streak/needsRecheck/autoOff chronologically without
// overriding manual disable.
export async function recordOutcome(key, ids, outcome, { at, appVersion } = {}, env = process.env) {
  const app = await readApp(key, env);
  if (!app || !ids?.length) return;
  const timed = Number.isFinite(at) && at > 0;
  const currentVersion = normalizeAppMajorMinor(appVersion);
  const stampIso = () => new Date(timed ? at : Date.now()).toISOString();
  await updateApp(app, (current) => {
    let anyLatestDone = false;
    for (const note of current.notes) {
      if (!ids.includes(note.id)) continue;
      const baselineVersion = normalizeAppMajorMinor(
        note.lastVerifiedAppVersion ?? note.appVersion ?? current.lastVerifiedAppVersion
      );
      const versionDrifted = Boolean(currentVersion && baselineVersion && currentVersion !== baselineVersion);
      note.shown++;
      // User-initiated stop/cancel is a neutral interruption: never debit losses,
      // never increment failure streak, and never flag/disable healthy notes.
      if (outcome === 'stopped') continue;
      if (outcome === 'done') note.wins++;
      else if (outcome === 'failed') note.losses++;
      else continue;
      if (!timed) {
        if (outcome === 'done') {
          note.streak = 0;
          clearAutoDriftFlags(note);
          if (currentVersion) note.lastVerifiedAppVersion = currentVersion;
          anyLatestDone = true;
        } else if (outcome === 'failed') {
          note.streak++;
          if (versionDrifted) {
            note.needsRecheck = true;
            note.recheckReason = 'app_version_changed';
            note.recheckAt = stampIso();
          } else if (note.streak >= RECHECK_AFTER) {
            note.needsRecheck = true;
            if (!note.recheckReason) note.recheckReason = 'repeated_turn_failures';
            note.recheckAt = stampIso();
          }
          if (note.streak >= OFF_AFTER && !note.off) {
            if (note.source === 'auto') {
              note.off = true;
              note.autoOff = true;
            } else {
              // User-authored notes are strictly protected: NEVER auto-disable,
              // at most flag needsRecheck for user review.
              note.needsRecheck = true;
              if (!note.recheckReason) note.recheckReason = 'repeated_turn_failures';
              note.recheckAt = stampIso();
            }
          }
        }
        continue;
      }
      const prevLatest = note.lastOutcomeAt ?? 0;
      const outOfOrder = at < prevLatest;
      const history = normalizeRecentOutcomes([...(note.recentOutcomes ?? []), { at, outcome }]);
      note.recentOutcomes = history;
      note.lastOutcomeAt = Math.max(prevLatest, at);
      const { trailingStreak, maxFailRun } = summarizeOutcomeWindow(history);
      note.streak = trailingStreak;
      if (outcome === 'done' && !outOfOrder) {
        clearAutoDriftFlags(note);
        if (currentVersion) note.lastVerifiedAppVersion = currentVersion;
        anyLatestDone = true;
      } else if (outcome === 'failed' && !outOfOrder && versionDrifted) {
        note.needsRecheck = true;
        note.recheckReason = 'app_version_changed';
        note.recheckAt = stampIso();
      }
      if (trailingStreak >= OFF_AFTER) {
        if (note.source === 'auto' && !note.off) {
          note.off = true;
          note.autoOff = true;
        }
        note.needsRecheck = true;
        if (!note.recheckReason) note.recheckReason = 'repeated_turn_failures';
        if (!note.recheckAt) note.recheckAt = stampIso();
      } else if (trailingStreak >= RECHECK_AFTER) {
        note.needsRecheck = true;
        if (!note.recheckReason) note.recheckReason = 'repeated_turn_failures';
        if (!note.recheckAt) note.recheckAt = stampIso();
      } else if (outOfOrder) {
        if (note.off && note.autoOff === true && maxFailRun < OFF_AFTER) {
          note.off = false;
          delete note.autoOff;
        }
        if (note.needsRecheck && note.recheckReason === 'repeated_turn_failures' && trailingStreak < RECHECK_AFTER) {
          clearAutoDriftFlags(note);
        }
      }
    }
    if (anyLatestDone && currentVersion) {
      current.lastVerifiedAppVersion = currentVersion;
    }
  }, env);
}

// Reconcile major.minor desktop application version changes for an app's notes:
// - On a failed run after a major.minor change, flag matching prior-version notes
//   with `needsRecheck: true, recheckReason: 'app_version_changed'` (never deletes
//   any user note).
// - On a verified successful run (`failed: false`), silently advance
//   `lastVerifiedAppVersion` and clear automatic version-drift flags (zero noise).
export async function flagAppVersionDrift(
  key,
  { appVersion, failed = true, noteIds = null, at = Date.now(), compareBuild = false, includeParent = false } = {},
  env = process.env
) {
  const canonKey = canonicalDesktopAppKey(key);
  const currentVersion = normalizeAppMajorMinor(appVersion);
  const currentFullVersion = normalizeAppFullVersion(appVersion);
  if (!validKey(canonKey) || !currentVersion) {
    return { updated: 0, flaggedIds: [], clearedIds: [], advancedIds: [], version: currentVersion, ...(currentFullVersion ? { fullVersion: currentFullVersion } : {}) };
  }
  const applyForKey = async (targetKey, idsOpt) => {
    const app = await readApp(targetKey, env);
    if (!app) {
      return { updated: 0, flaggedIds: [], clearedIds: [], advancedIds: [], version: currentVersion, ...(currentFullVersion ? { fullVersion: currentFullVersion } : {}) };
    }
    const idFilter = Array.isArray(idsOpt) && idsOpt.length ? new Set(idsOpt) : null;
    const stampIso = new Date(Number.isFinite(at) ? at : Date.now()).toISOString();
    return updateApp(app, (current) => {
      const flaggedIds = [];
      const clearedIds = [];
      const advancedIds = [];
      for (const note of current.notes) {
        if (idFilter && !idFilter.has(note.id)) continue;
        if (!failed) {
          if (note.lastVerifiedAppVersion !== currentVersion) {
            note.lastVerifiedAppVersion = currentVersion;
            advancedIds.push(note.id);
          }
          if (currentFullVersion && note.lastVerifiedFullVersion !== currentFullVersion) {
            note.lastVerifiedFullVersion = currentFullVersion;
          }
          if (note.needsRecheck && note.recheckReason === 'app_version_changed') {
            clearAutoDriftFlags(note);
            clearedIds.push(note.id);
          }
          continue;
        }
        if (note.off) continue;
        const baselineMajorMinor = normalizeAppMajorMinor(
          note.lastVerifiedAppVersion ?? note.appVersion ?? current.lastVerifiedAppVersion
        );
        const baselineFull = compareBuild
          ? normalizeAppFullVersion(
              note.lastVerifiedFullVersion ?? note.lastVerifiedAppVersion ?? note.appVersion ?? current.lastVerifiedFullVersion ?? current.lastVerifiedAppVersion
            )
          : null;
        const drifted = Boolean(
          (baselineMajorMinor && baselineMajorMinor !== currentVersion) ||
          (compareBuild && baselineFull && currentFullVersion && baselineFull !== currentFullVersion)
        );
        if (drifted) {
          note.needsRecheck = true;
          note.recheckReason = 'app_version_changed';
          note.recheckAt = stampIso;
          flaggedIds.push(note.id);
        }
      }
      if (!failed) {
        current.lastVerifiedAppVersion = currentVersion;
        if (currentFullVersion) current.lastVerifiedFullVersion = currentFullVersion;
      }
      return {
        updated: failed ? flaggedIds.length : clearedIds.length,
        flaggedIds,
        clearedIds,
        advancedIds,
        version: currentVersion,
        ...(currentFullVersion ? { fullVersion: currentFullVersion } : {})
      };
    }, env);
  };

  const primaryRes = await applyForKey(canonKey, noteIds);
  if (includeParent) {
    const parentKey = parentAppKeyOf(canonKey);
    if (parentKey && parentKey !== canonKey) {
      const parentResult = await applyForKey(parentKey, null);
      return {
        ...primaryRes,
        updated: primaryRes.updated + parentResult.updated,
        parentResult
      };
    }
  }
  return primaryRes;
}

// Mark notes as needing recheck (by explicit note ids or matching UIA anchorHint
// from drift-logs.json). Never deletes or disables user-authored notes.
export async function markNotesNeedsRecheck(
  key,
  { ids = null, reason = 'ui_drift_detected', anchorHint = null, at = Date.now() } = {},
  env = process.env
) {
  if (!validKey(key)) return { updated: 0, flaggedIds: [] };
  const app = await readApp(key, env);
  if (!app) return { updated: 0, flaggedIds: [] };
  const idSet = Array.isArray(ids) && ids.length ? new Set(ids) : null;
  const normalizedAnchor = normalizeAnchorHint(anchorHint);
  if (!idSet && !normalizedAnchor) return { updated: 0, flaggedIds: [] };
  const cleanReason = cleanNote(reason).slice(0, 60) || 'ui_drift_detected';
  const stampIso = new Date(Number.isFinite(at) ? at : Date.now()).toISOString();
  return updateApp(app, (current) => {
    const flaggedIds = [];
    for (const note of current.notes) {
      if (note.off) continue;
      let matched = Boolean(idSet && idSet.has(note.id));
      if (!matched && normalizedAnchor && note.anchorHint) {
        const bothHaveAid = Boolean(normalizedAnchor.automationId && note.anchorHint.automationId);
        if (bothHaveAid) {
          matched = normalizedAnchor.automationId.toLowerCase() === note.anchorHint.automationId.toLowerCase();
        } else if (normalizedAnchor.automationId || note.anchorHint.automationId) {
          matched = Boolean(
            normalizedAnchor.controlType &&
              note.anchorHint.controlType &&
              normalizedAnchor.controlType.toLowerCase() === note.anchorHint.controlType.toLowerCase() &&
              normalizedAnchor.windowClass &&
              note.anchorHint.windowClass &&
              normalizedAnchor.windowClass.toLowerCase() === note.anchorHint.windowClass.toLowerCase()
          );
        } else {
          matched = Boolean(
            normalizedAnchor.controlType &&
              note.anchorHint.controlType &&
              normalizedAnchor.controlType.toLowerCase() === note.anchorHint.controlType.toLowerCase() &&
              (!normalizedAnchor.windowClass ||
                !note.anchorHint.windowClass ||
                normalizedAnchor.windowClass.toLowerCase() === note.anchorHint.windowClass.toLowerCase())
          );
        }
      }
      if (!matched) continue;
      note.needsRecheck = true;
      note.recheckReason = cleanReason;
      note.recheckAt = stampIso;
      flaggedIds.push(note.id);
    }
    return { updated: flaggedIds.length, flaggedIds };
  }, env);
}

// Clear a note's automatic drift/recheck marker (e.g. after verified success or
// explicit user confirmation in Settings).
export async function clearNoteRecheck(key, id, { appVersion } = {}, env = process.env) {
  if (!validKey(key) || typeof id !== 'string' || !/^[a-f0-9]{8}$/.test(id)) return false;
  const app = await readApp(key, env);
  if (!app?.notes.some((note) => note.id === id)) return false;
  const currentVersion = normalizeAppMajorMinor(appVersion);
  return updateApp(app, (current) => {
    const note = current.notes.find((item) => item.id === id);
    if (!note) return false;
    clearAutoDriftFlags(note);
    if (currentVersion) {
      note.lastVerifiedAppVersion = currentVersion;
      current.lastVerifiedAppVersion = currentVersion;
    }
    return true;
  }, env);
}

// Automatically retire stale `source === 'auto'` notes ONLY.
// User-authored (`source === 'user'`) notes are strictly protected and NEVER
// automatically deleted or disabled; if requested via `markUserRecheck`, they
// may at most be flagged `needsRecheck: true` for user review.
export async function retireStaleAutoNotes(
  key,
  { ids = null, maxAgeDays = null, onlyNeedsRecheck = false, remove = true, markUserRecheck = false, now = Date.now() } = {},
  env = process.env
) {
  if (!validKey(key)) return { retiredIds: [], protectedUserIds: [], flaggedUserIds: [] };
  const app = await readApp(key, env);
  if (!app) return { retiredIds: [], protectedUserIds: [], flaggedUserIds: [] };
  const idSet = Array.isArray(ids) && ids.length ? new Set(ids) : null;
  const maxAgeMs = Number.isFinite(maxAgeDays) && maxAgeDays >= 0 ? maxAgeDays * DAY_MS : null;
  const stampIso = new Date(Number.isFinite(now) ? now : Date.now()).toISOString();
  return updateApp(app, (current) => {
    const retiredIds = [];
    const protectedUserIds = [];
    const flaggedUserIds = [];
    const kept = [];
    for (const note of current.notes) {
      let eligible = false;
      if (idSet) {
        eligible = idSet.has(note.id);
      } else {
        const lastActivity =
          Number.isFinite(note.lastOutcomeAt) && note.lastOutcomeAt > 0
            ? note.lastOutcomeAt
            : Date.parse(note.created) || 0;
        const ageMatch = maxAgeMs === null ? true : now - lastActivity >= maxAgeMs;
        const recheckMatch = onlyNeedsRecheck ? note.needsRecheck === true || note.off === true : true;
        eligible = ageMatch && recheckMatch && (maxAgeMs !== null || onlyNeedsRecheck);
      }
      if (!eligible) {
        kept.push(note);
        continue;
      }
      if (note.source !== 'auto') {
        protectedUserIds.push(note.id);
        if (markUserRecheck && !note.off) {
          note.needsRecheck = true;
          note.recheckReason = note.recheckReason || 'stale_recheck';
          note.recheckAt = stampIso;
          flaggedUserIds.push(note.id);
        }
        kept.push(note);
        continue;
      }
      retiredIds.push(note.id);
      if (!remove) {
        note.off = true;
        note.autoOff = true;
        kept.push(note);
      }
    }
    current.notes = kept;
    return { retiredIds, protectedUserIds, flaggedUserIds };
  }, env);
}

// ---------------------------------------------------------------------------
// The model-facing part of batch: experience.

export const experienceSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['operation'],
  properties: {
    operation: { type: 'string', enum: ['list', 'save', 'forget', 'recent'] },
    note: { type: 'string', minLength: 1, maxLength: NOTE_MAX_CHARS },
    kind: { type: 'string', enum: ['do', 'avoid'] },
    id: { type: 'string', pattern: '^[a-f0-9]{8}$' }
  }
};

export function validateExperienceRequest(input, { hasTarget }) {
  const { operation, note, kind, id } = input ?? {};
  if (operation === 'save') {
    if (!hasTarget) invalid('Name the window or browserTab the note is about.');
    if (!cleanNote(note)) invalid('Write the note as one short sentence (1–200 characters).');
    if (id !== undefined) invalid('save takes note and kind, not id.');
  } else if (operation === 'forget') {
    if (typeof id !== 'string') invalid('forget takes the id from list.');
    if (note !== undefined || kind !== undefined) invalid('forget takes only id.');
  } else if (operation === 'list' || operation === 'recent') {
    if (note !== undefined || kind !== undefined || id !== undefined) invalid(`${operation} takes no options.`);
  } else invalid('operation is list, save, forget or recent.');
}

// What an observation carries: the app's best few notes. "Avoid" notes say so,
// and notes flagged for recheck carry a [NEEDS RECHECK] warning.
export function notesForModel(app, limit = NOTES_SHOWN) {
  const appKey = typeof app?.key === 'string' ? app.key : '';
  const notes = rankNotes(app?.notes ?? [])
    .filter((note) =>
      sanitizePersistentMemoryNote(note.text, {
        appKey,
        provenance: note.provenance ?? (note.source === 'auto' ? 'auto' : 'model_assisted')
      }).ok
    )
    .slice(0, limit);
  return {
    notes,
    block: notes.length
      ? {
          app: app.label,
          notes: notes.map((note) => {
            const prefix = note.kind === 'avoid' ? 'Avoid: ' : '';
            const tag = note.needsRecheck ? '[NEEDS RECHECK] ' : '';
            return tag + prefix + note.text;
          }),
          hint: 'Learned in earlier runs in this app; follow a note only when it fits the task and the current screen.'
        }
      : null
  };
}

// ---------------------------------------------------------------------------
// Error-Triggered Diagnostic Experience Recall + SAGE Precondition Gate.
// Pure read-only lookup: never acquires locks or writes disk, returns null
// (0 tokens) on success path or when no relevant, context-consistent prior fits.

export const DIAGNOSTIC_HINT_MAX_CHARS = 140;

const DIAGNOSTIC_MIN_SCORE = 2.0;

const GENERIC_ERROR_TOKENS = new Set([
  'wcu',
  'browser',
  'desktop',
  'error',
  'failed',
  'failure',
  'action',
  'target',
  'blocked',
  'denied',
  'rejected',
  'invalid',
  'not',
  'the',
  'for',
  'with',
  'from',
  'unknown',
]);

const GENERIC_ACTIONS = new Set(['click', 'double_click', 'move', 'wait', 'snapshot', 'screenshot']);

const DIAGNOSTIC_SYMPTOM_GROUPS = Object.freeze([
  {
    id: 'covered',
    triggerRe: /cover|occlud|obscur|hit_test|point_covered/i,
    notePatterns: [
      /\bcover(?:ed|ing)?\b/i,
      /\boverlay\b/i,
      /\bpopup\b/i,
      /\bbanner\b/i,
      /\bdismiss\b/i,
      /\b(?:escape|esc)\b/i,
      /遮挡|覆盖|浮窗|悬浮|弹窗|关闭弹窗|居中/,
    ],
  },
  {
    id: 'visual_stale',
    triggerRe: /visual_stale|viewport_changed|element_stale|stale|drift|target_drifted_before_commit/i,
    notePatterns: [
      /\bstale\b/i,
      /\bvisual\b/i,
      /\bscreenshot\b/i,
      /\bviewport\b/i,
      /\bretake\b/i,
      /\breobserve\b/i,
      /\brefresh\b/i,
      /\bminimized\b/i,
      /\brestore\b/i,
      /\bdrifted?\b/i,
      /\bre-?locate\b/i,
      /重新截图|重新观察|重拍|刷新|过期|失效|变动|漂移|移位|最小化|还原|重新定位/,
    ],
  },
  {
    id: 'modal_dialog',
    triggerRe: /modal|dialog|alert|confirm_overwrite|prompt/i,
    notePatterns: [
      /\bmodal\b/i,
      /\bdialog\b/i,
      /\balert\b/i,
      /\bconfirm(?:ation)?\s+(?:dialog|modal|popup|box)\b/i,
      /\b(?:escape|esc)\b/i,
      /\bpopup\b/i,
      /模态|对话框|弹窗|另存为|打开文件|先关闭|阻塞/,
    ],
  },
  {
    id: 'ime',
    triggerRe: /\bime\b|ime_|_ime|composition|pinyin|paste_unconfirmed|typed_text|type_text/i,
    notePatterns: [
      /\bime\b/i,
      /\bcomposition\b/i,
      /\b(?:chinese|english)\s+ime\b/i,
      /\bclipboard\b/i,
      /\bpaste\b/i,
      /\btype_text\b/i,
      /输入法|切换(?:中英文|英文|中文)?输入法|切(?:成|为)英文|粘贴|剪贴板|键入|吞字|组合输入/,
    ],
  },
  {
    id: 'focus',
    triggerRe: /focus|foreground|activat|input_target_access/i,
    notePatterns: [
      /\bfocus(?:ed|able)?\b/i,
      /\bactivate\b/i,
      /\bforeground\b/i,
      /\bblur\b/i,
      /\bclick\s+(?:the\s+)?(?:input|field|editor|box)\b/i,
      /焦点|聚焦|激活|前台|先点击|点击输入框/,
    ],
  },
  {
    id: 'upload',
    triggerRe: /upload|file_not_found|file_dialog|native_dialog|attach|set_files/i,
    notePatterns: [
      /\bupload\b/i,
      /\bfile\s*(?:input|dialog|picker|chooser)\b/i,
      /\battach(?:ment)?\b/i,
      /\binput\[type=["']?file["']?\]/i,
      /上传|附件|文件选择|文件对话框|另存为|文件路径/,
    ],
  },
  {
    id: 'offscreen',
    triggerRe: /offscreen|not_visible|out_of_view/i,
    notePatterns: [
      /\boffscreen\b/i,
      /\bscroll\b/i,
      /\bvisible\b/i,
      /\bviewport\b/i,
      /屏外|不可见|滚动|滚到底|展开/,
    ],
  },
  {
    id: 'option',
    triggerRe: /option_ambiguous|option_not_found|option_disabled|option_unsupported|select_option/i,
    notePatterns: [
      /\boption\b/i,
      /\bselect\b/i,
      /\bdropdown\b/i,
      /\bcombobox\b/i,
      /\bmatchby\b/i,
      /下拉|选项|列表|组合框/,
    ],
  },
  {
    id: 'row',
    triggerRe: /virtual_row|recycled/i,
    notePatterns: [/\brow\b/i, /\bvirtual\b/i, /\btable\b/i, /\blist\b/i, /虚拟列表|表格|行/],
  },
  {
    id: 'loop_transition',
    triggerRe: /loop_circuit_breaker|transition_mismatch|no_visible_effect|backtrack/i,
    notePatterns: [
      /\binvoke\b/i,
      /\buia\b/i,
      /\bshortcut\b/i,
      /\bbacktrack\b/i,
      /\bloop\b/i,
      /快捷键|循环|无响应|无效|回退|不要用坐标|坐标点击/,
    ],
  },
  {
    id: 'uipi_elevated',
    triggerRe: /elevated_target_denied|elevated_window_uipi|\buipi\b|admin_required|privilege_denied/i,
    notePatterns: [
      /\belevat(?:ed|ion)\b/i,
      /\buipi\b/i,
      /\buac\b/i,
      /\badmin(?:istrator)?\b/i,
      /\bprivilege\b/i,
      /管理员|提权|权限不足|以管理员身份|安全桌面|高权限/,
    ],
  },
  {
    id: 'element_disabled',
    triggerRe: /element_disabled|control_disabled|not_enabled|disabled_target|readonly_target/i,
    notePatterns: [
      /\bdisabled\b/i,
      /\bgreyed?\b|\bgrayed?\b/i,
      /\breadonly\b|\bread-only\b/i,
      /\benable\s+first\b|\bcheck(?:box)?\s+first\b/i,
      /禁用|灰显|置灰|不可点|不可点击|先勾选|前置项|只读/,
    ],
  },
  {
    id: 'timeout',
    triggerRe: /\btimeout\b|_timeout|timed_out|wait_timeout|browser_timeout|recipe_wait_timeout/i,
    notePatterns: [
      /\btimeout\b/i,
      /\bwait_for\b/i,
      /\bslow\s+load\b/i,
      /\bspinner\b|\bloading\b/i,
      /超时|等待加载|加载慢|缓冲|转圈|骨架屏|延迟/,
    ],
  },
  {
    id: 'target_not_found',
    triggerRe: /target_not_found|element_not_found|control_not_found|window_target_ambiguous|window_not_found|input_target_unavailable|no_matching_element/i,
    notePatterns: [
      /\bnot\s+found\b/i,
      /\bambiguous\b/i,
      /\bexpand\s+(?:menu|panel|tree)\b/i,
      /\biframe\b|\bshadow\s*dom\b/i,
      /找不到|未找到|定位失败|歧义|重名|多窗口|先展开|展开菜单|折叠/,
    ],
  },
  {
    id: 'target_drifted_commit',
    triggerRe: /target_drifted_before_commit|bounds_changed|layout_shift|target_changed/i,
    notePatterns: [
      /\bdrifted?\b/i,
      /\bshifted?\b/i,
      /\blayout\s+shift\b/i,
      /\banimation\b/i,
      /\bsettle\b/i,
      /漂移|移位|位置变化|动画|重排|稳定后再点|重新定位/,
    ],
  },
  {
    id: 'navigation_auth_drift',
    triggerRe: /navigation_failed|origin_mismatch|login_required|auth_required|rate_limit|captcha/i,
    notePatterns: [
      /\blogin\b|\bsign\s*in\b/i,
      /\bsession\s+expired\b/i,
      /\bcaptcha\b/i,
      /\brate\s*limit\b/i,
      /登录|重新登录|鉴权|会话过期|跳转|限流|验证码|风控/,
    ],
  },
  {
    id: 'virtual_desktop',
    triggerRe: /other_virtual_desktop|virtual_desktop/i,
    notePatterns: [/\bvirtual\s+desktop\b/i, /虚拟桌面|切换桌面/],
  },
  {
    id: 'artifact_dialog',
    triggerRe: /artifact_toctou|native_dialog_path_denied|artifact_invalid|artifact_missing/i,
    notePatterns: [
      /\bartifact\b/i,
      /\breverify\b/i,
      /\blocal\s+path\b/i,
      /产物|重新校验|另存为|本地路径|云文档/,
    ],
  },
]);

function normalizeObservedContext(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const ctx = raw;
  const winState = typeof ctx.windowState === 'string' ? ctx.windowState.trim().toLowerCase() : '';
  const imeMode = typeof ctx.imeMode === 'string' ? ctx.imeMode.trim().toLowerCase() : '';

  let windowMinimized;
  if (typeof ctx.windowMinimized === 'boolean') windowMinimized = ctx.windowMinimized;
  else if (typeof ctx.minimized === 'boolean') windowMinimized = ctx.minimized;
  else if (winState === 'minimized') windowMinimized = true;
  else if (['normal', 'restored', 'maximized', 'fullscreen', 'visible', 'active'].includes(winState)) {
    windowMinimized = false;
  }

  let windowMaximized;
  if (typeof ctx.windowMaximized === 'boolean') windowMaximized = ctx.windowMaximized;
  else if (typeof ctx.maximized === 'boolean') windowMaximized = ctx.maximized;
  else if (winState === 'maximized') windowMaximized = true;
  else if (['minimized', 'normal', 'restored'].includes(winState)) windowMaximized = false;

  let windowFocused;
  if (typeof ctx.windowFocused === 'boolean') windowFocused = ctx.windowFocused;
  else if (typeof ctx.windowForeground === 'boolean') windowFocused = ctx.windowForeground;
  else if (typeof ctx.isForeground === 'boolean') windowFocused = ctx.isForeground;
  else if (typeof ctx.windowActive === 'boolean') windowFocused = ctx.windowActive;

  let modalOpen;
  if (typeof ctx.modalOpen === 'boolean') modalOpen = ctx.modalOpen;
  else if (typeof ctx.hasModal === 'boolean') modalOpen = ctx.hasModal;
  else if (typeof ctx.dialogOpen === 'boolean') modalOpen = ctx.dialogOpen;
  else if (typeof ctx.hasDialog === 'boolean') modalOpen = ctx.hasDialog;
  else if (typeof ctx.modalClosed === 'boolean') modalOpen = !ctx.modalClosed;
  else if (typeof ctx.modalDepth === 'number' && Number.isFinite(ctx.modalDepth)) modalOpen = ctx.modalDepth > 0;

  let imeActive;
  if (typeof ctx.imeActive === 'boolean') imeActive = ctx.imeActive;
  else if (typeof ctx.imeEnabled === 'boolean') imeActive = ctx.imeEnabled;
  else if (typeof ctx.imeComposing === 'boolean') imeActive = ctx.imeComposing;
  else if (/^(?:zh|cn|chinese|on|active|composing|pinyin|wubi)$/i.test(imeMode)) imeActive = true;
  else if (/^(?:en|us|english|ascii|off|inactive|alphanumeric)$/i.test(imeMode)) imeActive = false;

  let elementCovered;
  if (typeof ctx.elementCovered === 'boolean') elementCovered = ctx.elementCovered;
  else if (typeof ctx.covered === 'boolean') elementCovered = ctx.covered;
  else if (typeof ctx.occluded === 'boolean') elementCovered = ctx.occluded;

  let elementOffscreen;
  if (typeof ctx.elementOffscreen === 'boolean') elementOffscreen = ctx.elementOffscreen;
  else if (typeof ctx.offscreen === 'boolean') elementOffscreen = ctx.offscreen;
  else if (typeof ctx.elementVisible === 'boolean') elementOffscreen = !ctx.elementVisible;

  let elementFocused;
  if (typeof ctx.elementFocused === 'boolean') elementFocused = ctx.elementFocused;
  else if (typeof ctx.hasFocus === 'boolean') elementFocused = ctx.hasFocus;
  else if (typeof ctx.focused === 'boolean') elementFocused = ctx.focused;

  let elementDisabled;
  if (typeof ctx.elementDisabled === 'boolean') elementDisabled = ctx.elementDisabled;
  else if (typeof ctx.disabled === 'boolean') elementDisabled = ctx.disabled;

  let isElevated;
  if (typeof ctx.isElevated === 'boolean') isElevated = ctx.isElevated;
  else if (typeof ctx.elevated === 'boolean') isElevated = ctx.elevated;

  const atBottom = typeof ctx.atBottom === 'boolean' ? ctx.atBottom : undefined;
  const loggedIn =
    typeof ctx.loggedIn === 'boolean'
      ? ctx.loggedIn
      : typeof ctx.pageAuthenticated === 'boolean'
        ? ctx.pageAuthenticated
        : typeof ctx.authenticated === 'boolean'
          ? ctx.authenticated
          : undefined;
  const lane = typeof ctx.lane === 'string' && ctx.lane.trim() ? ctx.lane.trim().toLowerCase() : undefined;
  const appVersion = normalizeAppMajorMinor(ctx.appVersion);

  return {
    windowMinimized,
    windowMaximized,
    windowFocused,
    modalOpen,
    imeActive,
    elementCovered,
    elementOffscreen,
    elementFocused,
    elementDisabled,
    isElevated,
    atBottom,
    loggedIn,
    lane,
    appVersion,
  };
}

// SAGE Precondition Gate: returns true when a candidate note's stated or
// structured precondition contradicts live observedContext, so stale priors
// are skipped before reaching the model.
function violatesSagePrecondition(note, obs) {
  if (!note || !obs || typeof obs !== 'object') return false;

  if (obs.lane === 'desktop' && note.capability === 'browser') return true;
  if (obs.lane === 'browser' && note.capability === 'desktop') return true;

  if (note.needsRecheck === true && note.recheckReason === 'app_version_changed' && obs.appVersion) {
    const noteVer = normalizeAppMajorMinor(note.lastVerifiedAppVersion ?? note.appVersion);
    if (noteVer && noteVer !== obs.appVersion) return true;
  }

  if (note.precondition && typeof note.precondition === 'object' && !Array.isArray(note.precondition)) {
    for (const key of [
      'windowMinimized',
      'windowMaximized',
      'windowFocused',
      'modalOpen',
      'imeActive',
      'elementCovered',
      'elementOffscreen',
      'elementFocused',
      'elementDisabled',
      'isElevated',
      'atBottom',
      'loggedIn',
    ]) {
      if (typeof note.precondition[key] === 'boolean' && typeof obs[key] === 'boolean') {
        if (note.precondition[key] !== obs[key]) return true;
      }
    }
  }

  const text = String(note.text ?? '');
  if (!text) return false;

  // Window minimized / restored precondition
  const assumesNotMinimized =
    /\bwindow\s+(?:is\s+)?(?:not\s+minimized|restored|normal)\b|窗口(?:未|非)最小化|窗口已恢复/i.test(text);
  const assumesMinimized =
    !assumesNotMinimized &&
    /\b(?:window\s+(?:is\s+)?minimized|minimized\s+window)\b|窗口(?:已)?最小化/i.test(text);
  if (assumesMinimized && obs.windowMinimized === false) return true;
  if (assumesNotMinimized && obs.windowMinimized === true) return true;

  // Window maximized precondition
  const assumesNotMaximized = /\bwindow\s+(?:is\s+)?not\s+maximized\b|窗口(?:未|非)最大化/i.test(text);
  const assumesMaximized =
    !assumesNotMaximized &&
    /\b(?:window\s+(?:is\s+)?maximized|maximized\s+window)\b|窗口(?:已)?最大化/i.test(text);
  if (assumesMaximized && obs.windowMaximized === false) return true;
  if (assumesNotMaximized && obs.windowMaximized === true) return true;

  // Window focus / background precondition
  const assumesWindowUnfocused =
    /\bwindow\s+(?:is\s+)?(?:unfocused|not\s+focused|in\s+(?:the\s+)?background|inactive)\b|窗口(?:未激活|未聚焦|在后台)/i.test(text);
  const assumesWindowFocused =
    !assumesWindowUnfocused &&
    /\b(?:when|if|while)\s+(?:the\s+)?window\s+(?:is\s+)?(?:focused|active|in\s+(?:the\s+)?foreground)\b|窗口(?:已激活|在前台)(?:时|状态)/i.test(text);
  if (assumesWindowUnfocused && obs.windowFocused === true) return true;
  if (assumesWindowFocused && obs.windowFocused === false) return true;

  // Modal / dialog state precondition (explicit state phrasing only; never matches remedies like "close modal"
  // or future-causal instructions like "点击导出后会弹出文件对话框").
  const describesFutureModalCause =
    /(?:后|之后|完)(?:会|将|可能)?(?:弹出|打开)(?:[^。；\n]{0,12})?(?:模态框|对话框|弹窗)|\b(?:will|may|can)\s+(?:open|show|pop\s*up)\s+(?:a\s+)?(?:modal|dialog)\b/i.test(text);
  const assumesModalClosed =
    /(?:\b(?:modal|dialog)\s+(?:is\s+)?closed\b|\bno\s+(?:open\s+)?(?:modal|dialog)\b|\bwithout\s+(?:a\s+)?(?:modal|dialog)\b|(?:模态框|对话框|弹窗)(?:已)?关闭(?:时|后|状态)?|无(?:模态框|弹窗|对话框))/i.test(text);
  const assumesModalOpen =
    !assumesModalClosed &&
    !describesFutureModalCause &&
    /(?:\b(?:modal|dialog)\s+(?:is\s+)?open(?:ed)?\b|\b(?:when|if|while)\s+(?:a\s+)?(?:modal|dialog)\s+(?:is\s+)?(?:blocking|covering|open|visible|present|blocks?|covers?|appears?)\b|\bblocked\s+by\s+(?:a\s+)?(?:modal|dialog)\b|(?:模态框|对话框|弹窗)(?:已)?(?:打开|弹出|遮挡|阻塞)(?:时|状态)?)/i.test(text);
  if (assumesModalClosed && obs.modalOpen === true) return true;
  if (assumesModalOpen && obs.modalOpen === false) return true;

  // IME state precondition (state condition only; never rejects remedy "switch to English IME")
  const assumesImeInactive =
    /(?:\bime\s+(?:is\s+)?(?:off|disabled|inactive)\b|\b(?:when|if|while)\s+(?:in\s+)?english\s+ime\b|英文输入法(?:状态|下|时)|输入法(?:已)?关闭(?:时|状态))/i.test(text);
  const assumesImeActive =
    !assumesImeInactive &&
    /(?:\b(?:chinese\s+)?ime\s+(?:is\s+)?(?:on|active|enabled|composing)\b|\b(?:when|if|while|in)\s+chinese\s+ime\b|中文输入法(?:开启|状态|下|时)|输入法(?:处于)?(?:中文|开启|组合))/i.test(text);
  if (assumesImeActive && obs.imeActive === false) return true;
  if (assumesImeInactive && obs.imeActive === true) return true;

  // Element occlusion / visibility / focus preconditions
  const assumesNotCovered =
    /(?:\b(?:element|button|target)\s+(?:is\s+)?(?:not\s+covered|uncovered|unobstructed)\b|(?:元素|按钮|目标)?(?:未被遮挡|无遮挡))/i.test(text);
  const assumesCovered =
    !assumesNotCovered &&
    /(?:\b(?:element|button|target)\s+(?:is\s+)?(?:covered|occluded|obscured)\b|(?:元素|按钮|目标)(?:被)?遮挡(?:时|状态)?)/i.test(text);
  if (assumesCovered && obs.elementCovered === false) return true;
  if (assumesNotCovered && obs.elementCovered === true) return true;

  const assumesOffscreen =
    /(?:\b(?:element|target)\s+(?:is\s+)?(?:offscreen|off-screen|out\s+of\s+view)\b|(?:元素|目标)(?:在)?(?:屏外|视口外)(?:时|状态)?)/i.test(text);
  if (assumesOffscreen && obs.elementOffscreen === false) return true;

  const assumesElementUnfocused =
    /(?:\b(?:field|input|element)\s+(?:is\s+)?(?:not\s+focused|unfocused)\b|(?:输入框|元素)?(?:未聚焦|失去焦点))/i.test(text);
  const assumesElementFocused =
    !assumesElementUnfocused &&
    /(?:\b(?:field|input|element)\s+(?:is\s+)?(?:already\s+)?focused\b|(?:输入框|元素)已聚焦(?:时|状态)?)/i.test(text);
  if (assumesElementUnfocused && obs.elementFocused === true) return true;
  if (assumesElementFocused && obs.elementFocused === false) return true;

  // Scroll & auth preconditions
  if (/(?:\b(?:at\s+bottom|scrolled\s+to\s+bottom|bottomed\s+out)\b|已滚到底部)/i.test(text) && obs.atBottom === false) {
    return true;
  }
  const assumesLoggedOut = /(?:\b(?:not\s+logged\s+in|logged\s+out|unauthenticated)\b|未登录(?:时|状态)?)/i.test(text);
  const assumesLoggedIn =
    !assumesLoggedOut && /(?:\b(?:when|if|while|already)\s+logged\s+in\b|已登录(?:时|状态)?)/i.test(text);
  if (assumesLoggedOut && obs.loggedIn === true) return true;
  if (assumesLoggedIn && obs.loggedIn === false) return true;

  return false;
}

function resolveDiagnosticScopeKeys({ app, domain, observedContext }) {
  const keys = [];
  const pushKey = (k) => {
    if (typeof k === 'string' && validKey(k)) {
      const canon = canonicalDesktopAppKey(k);
      if (canon && !keys.includes(canon)) keys.push(canon);
    }
  };

  if (app && typeof app === 'object' && validKey(app.key)) {
    pushKey(app.key);
  } else if (typeof app === 'string' && app.trim()) {
    const trimmed = app.trim();
    if (validKey(trimmed)) {
      pushKey(trimmed);
    } else if (/^https?:\/\//i.test(trimmed)) {
      pushKey(appForUrl(trimmed)?.key);
    } else {
      const resolved = resolveDesktopAppKey({
        processName: trimmed,
        windowClass: observedContext?.windowClass,
        windowTitle: observedContext?.windowTitle,
      });
      pushKey(resolved?.key ?? appForImage(trimmed)?.key);
    }
  }

  if (typeof domain === 'string' && domain.trim()) {
    const d = domain.trim();
    if (validKey(d)) {
      pushKey(d.toLowerCase());
    } else if (/^https?:\/\//i.test(d)) {
      pushKey(appForUrl(d)?.key);
    } else {
      pushKey(appForUrl(`https://${d.replace(/^\/+/, '')}`)?.key);
    }
  }

  return keys;
}

function sanitizeDiagnosticHintText(note, appKey = '') {
  if (!note || typeof note.text !== 'string') return '';
  const fw = sanitizePersistentMemoryNote(note.text, {
    appKey,
    provenance: note.provenance ?? (note.source === 'auto' ? 'auto' : 'model_assisted')
  });
  if (!fw.ok) return '';
  const base = fw.text;
  if (!base) return '';
  const prefixed = note.kind === 'avoid' && !/^avoid:/i.test(base) ? `Avoid: ${base}` : base;
  return truncateTextBounded(prefixed, DIAGNOSTIC_HINT_MAX_CHARS);
}

function scoreDiagnosticNote(note, { errorCodeText, errorTokens, activeGroups, actionLower, isInherited }) {
  const text = String(note.text ?? '');
  const textLower = text.toLowerCase();
  let relevance = 0;

  if (note.errorCode && errorCodeText && note.errorCode === errorCodeText.toUpperCase()) {
    relevance += 6.0;
  } else if (errorCodeText && textLower.includes(errorCodeText.toLowerCase())) {
    relevance += 4.0;
  }

  for (const group of activeGroups) {
    let groupHits = 0;
    for (const pattern of group.notePatterns) {
      if (pattern.test(text)) {
        groupHits++;
      }
    }
    if (groupHits > 0) {
      relevance += 2.5 + Math.min(2, groupHits - 1) * 0.75;
    }
  }

  let tokenHits = 0;
  for (const tok of errorTokens) {
    if (textLower.includes(tok)) {
      tokenHits++;
      if (tokenHits >= 3) break;
    }
  }
  relevance += tokenHits * 1.4;

  const evidenceScore = relevance;
  if (actionLower && evidenceScore > 0) {
    const actionMatched =
      textLower.includes(actionLower) ||
      (actionLower === 'upload' && /上传|附件/.test(text)) ||
      (actionLower === 'focus' && /焦点|聚焦/.test(text)) ||
      (actionLower === 'dialog' && /对话框|弹窗|另存为/.test(text)) ||
      (actionLower === 'type_text' && /键入|输入法|输入/.test(text)) ||
      (actionLower === 'set_value' && /赋值|填入|设置/.test(text)) ||
      (actionLower === 'scroll' && /滚动/.test(text)) ||
      (actionLower === 'keypress' && /快捷键|按键/.test(text));
    if (actionMatched) {
      // Non-generic action match boosts an already-relevant diagnostic note
      // without ever crossing DIAGNOSTIC_MIN_SCORE (2.0) on its own.
      relevance += !GENERIC_ACTIONS.has(actionLower) ? 0.8 : 0.4;
    }
  }

  if (relevance < DIAGNOSTIC_MIN_SCORE) return 0;

  let total = relevance;
  if (note.source === 'user') total += 0.4;
  if (note.needsRecheck) total -= 0.8;
  total += score(note) * 0.3;
  if (!isInherited) total += 0.15;
  return Math.max(0, total);
}

export async function recordDiagnosticHintShown({
  appKey,
  noteId,
  turn,
  sessionId,
  at = Date.now(),
  env = process.env,
} = {}) {
  const canon = canonicalDesktopAppKey(appKey);
  if (!validKey(canon) || typeof noteId !== 'string' || !noteId.trim()) return false;
  await appendChannelBatch(
    [
      {
        kind: 'shown',
        app: canon,
        ids: [noteId.trim()],
        source: 'diagnostic',
        at: Number.isFinite(at) ? at : Date.now(),
        ...(turn !== undefined && turn !== null ? { turn } : {}),
        ...(typeof sessionId === 'string' && sessionId.trim() ? { sessionId: sessionId.trim() } : {}),
      },
    ],
    env,
  );
  return true;
}

export async function lookupDiagnosticHint({
  app,
  appKey,
  domain,
  errorCode,
  action,
  dataDir,
  observedContext,
  recordShown = false,
  turn,
  sessionId,
  env,
} = {}) {
  const ctx = observedContext && typeof observedContext === 'object' ? observedContext : {};
  if (ctx.ok === true || ctx.outcome === 'confirmed' || ctx.success === true) {
    return null;
  }

  const rawError = String(errorCode ?? ctx.errorCode ?? ctx.error ?? '').trim();
  const rawAction = String(action ?? ctx.action ?? '').trim();
  if (!rawError && ctx.failed !== true) {
    return null;
  }

  const scopeKeys = resolveDiagnosticScopeKeys({ app: app ?? appKey, domain, observedContext: ctx });
  if (!scopeKeys.length) return null;

  const baseEnv = env && typeof env === 'object' ? env : process.env;
  const candidateEnvs =
    typeof dataDir === 'string' && dataDir.trim()
      ? [
          { ...baseEnv, WCU_EXPERIENCE_DIR: dataDir.trim() },
          { ...baseEnv, WCU_EXPERIENCE_DIR: path.join(dataDir.trim(), 'experience') },
        ]
      : [baseEnv];

  const candidates = [];
  const seenNoteIds = new Set();

  for (const key of scopeKeys) {
    const parentKey = parentAppKeyOf(key);
    for (const activeEnv of candidateEnvs) {
      const merged = await readNotesWithParent(key, { limit: NOTES_PER_APP * 2, env: activeEnv });
      const activeNotes = (merged?.notes ?? []).filter((n) => n && !n.off);
      if (!activeNotes.length) continue;

      let childIds = null;
      if (parentKey) {
        const directChild = await readApp(key, activeEnv);
        childIds = new Set((directChild?.notes ?? []).map((n) => n.id));
      }

      for (const note of activeNotes) {
        const isInherited = Boolean(parentKey && childIds && !childIds.has(note.id));
        const noteScopeKey = isInherited ? parentKey : key;
        const dedupKey = `${noteScopeKey}\x1f${note.id}`;
        if (seenNoteIds.has(dedupKey)) continue;
        seenNoteIds.add(dedupKey);
        candidates.push({ note, scopeKey: noteScopeKey, isInherited });
      }
      break;
    }
  }

  if (!candidates.length) return null;

  const errorCodeClean = rawError.replace(/^Error:\s*/i, '').split(':')[0].trim();
  const actionLower = rawAction.toLowerCase();
  const triggerText = `${rawError} ${rawAction}`.trim();

  const activeGroups = DIAGNOSTIC_SYMPTOM_GROUPS.filter((g) => g.triggerRe.test(triggerText));
  const errorTokens = [
    ...new Set(
      errorCodeClean
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((tok) => tok.length >= 3 && !GENERIC_ERROR_TOKENS.has(tok)),
    ),
  ];

  const obs = normalizeObservedContext(ctx);
  let best = null;

  for (const item of candidates) {
    if (violatesSagePrecondition(item.note, obs)) continue;
    const hint = sanitizeDiagnosticHintText(item.note, item.scopeKey);
    if (!hint) continue;
    const noteScore = scoreDiagnosticNote(item.note, {
      errorCodeText: errorCodeClean,
      errorTokens,
      activeGroups,
      actionLower,
      isInherited: item.isInherited,
    });
    if (noteScore < DIAGNOSTIC_MIN_SCORE) continue;
    if (!best || noteScore > best.score) {
      best = {
        hint,
        noteId: item.note.id,
        appKey: item.scopeKey,
        source: item.note.source,
        scopeKey: item.scopeKey,
        score: Math.round(noteScore * 100) / 100,
      };
    }
  }

  if (best && recordShown === true) {
    const telemetryEnv =
      typeof dataDir === 'string' && dataDir.trim()
        ? { ...baseEnv, WCU_EXPERIENCE_DIR: dataDir.trim() }
        : baseEnv;
    await recordDiagnosticHintShown({
      appKey: best.scopeKey,
      noteId: best.noteId,
      turn: turn ?? ctx.turn,
      sessionId: sessionId ?? ctx.sessionId,
      env: telemetryEnv,
    }).catch(() => {});
    best.shownRecorded = true;
  }

  return best;
}

// ---------------------------------------------------------------------------
// M8 Error-Indexed Recovery Memory lookup.
// Pure read-only lookup returning the top-1 verified, firewall-sanitized
// recovery note (<= 180 chars) indexed by (appKey, errorCode).

export async function findRecoveryNote(dataDir, appKey, rawErrorCode) {
  const rawErr = String(rawErrorCode ?? '').replace(/^Error:\s*/i, '').split(':')[0].trim();
  const normalizedCode = normalizeNoteErrorCode(rawErr);
  if (!normalizedCode) return null;

  const scopeKeys = resolveDiagnosticScopeKeys({ app: appKey });
  if (!scopeKeys.length) return null;

  const candidateEnvs =
    typeof dataDir === 'string' && dataDir.trim()
      ? [
          { ...process.env, WCU_EXPERIENCE_DIR: dataDir.trim() },
          { ...process.env, WCU_EXPERIENCE_DIR: path.join(dataDir.trim(), 'experience') }
        ]
      : dataDir && typeof dataDir === 'object'
        ? [dataDir]
        : [process.env];

  const matches = [];
  const seenIds = new Set();

  for (const key of scopeKeys) {
    const parentKey = parentAppKeyOf(key);
    for (const activeEnv of candidateEnvs) {
      const directApp = await readApp(key, activeEnv);
      const parentApp = parentKey ? await readApp(parentKey, activeEnv) : null;
      if (!directApp && !parentApp) continue;

      const buckets = [
        ...(directApp?.notes ?? []).map((note) => ({ note, scopeKey: key, isInherited: false })),
        ...(parentApp?.notes ?? []).map((note) => ({ note, scopeKey: parentKey, isInherited: true }))
      ];

      for (const item of buckets) {
        const { note, scopeKey, isInherited } = item;
        if (!note || note.off === true) continue;
        if (note.errorCode !== normalizedCode) continue;
        const dedupKey = `${scopeKey}\x1f${note.id}`;
        if (seenIds.has(dedupKey)) continue;
        seenIds.add(dedupKey);

        const sanitized = sanitizePersistentMemoryNote(note.text, {
          appKey: scopeKey,
          provenance: note.provenance ?? (note.source === 'auto' ? 'auto' : 'model_assisted')
        });
        if (!sanitized.ok) continue;

        const base =
          note.kind === 'avoid' && !/^avoid:/i.test(sanitized.text) ? `Avoid: ${sanitized.text}` : sanitized.text;
        const boundedText = truncateTextBounded(base, RECOVERY_NOTE_MAX_CHARS);
        if (!boundedText) continue;

        matches.push({ note, scopeKey, isInherited, text: boundedText });
      }
      break;
    }
  }

  if (!matches.length) return null;

  matches.sort(
    (a, b) =>
      Number(a.isInherited) - Number(b.isInherited) ||
      Number(Boolean(a.note.needsRecheck)) - Number(Boolean(b.note.needsRecheck)) ||
      Number(b.note.source === 'user') - Number(a.note.source === 'user') ||
      score(b.note) - score(a.note) ||
      (b.note.wins ?? 0) - (a.note.wins ?? 0) ||
      String(b.note.created ?? '').localeCompare(String(a.note.created ?? ''))
  );

  const top = matches[0];
  return {
    id: top.note.id,
    noteId: top.note.id,
    appKey: top.scopeKey,
    errorCode: normalizedCode,
    text: top.text,
    hint: top.text,
    kind: top.note.kind,
    source: top.note.source,
    ...(top.note.provenance ? { provenance: top.note.provenance } : {}),
    verified: true,
    inherited: top.isInherited
  };
}

// ---------------------------------------------------------------------------
// The server-to-adapter channel: which notes a turn saw, and in automatic
// mode what the turn did. Lines older than six hours are dropped.

async function fileNeedsLeadingNewline(file, size) {
  if (!size) return false;
  let handle;
  try {
    handle = await open(file, 'r');
    const tail = Buffer.alloc(1);
    const { bytesRead } = await handle.read(tail, 0, 1, size - 1);
    return bytesRead === 1 && tail[0] !== 0x0a;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function appendChannelBatch(records, env = process.env) {
  const list = Array.isArray(records) ? records : [records];
  const lines = [];
  for (const record of list) {
    if (!record || typeof record !== 'object') continue;
    try {
      lines.push(JSON.stringify(record));
    } catch {}
  }
  if (!lines.length) return 0;
  const file = channelFile(env);
  const payload = lines.join('\n') + '\n';
  const payloadBytes = Buffer.byteLength(payload, 'utf8');
  await withLock(file, async () => {
    const size = await stat(file).then((info) => info.size, () => 0);
    if (size + payloadBytes > CHANNEL_LIMIT_BYTES) {
      // Rolling truncation: retain the newest ~half of complete lines instead of
      // wiping the entire channel file and dropping unconsumed turn records.
      const keepTarget = Math.floor(CHANNEL_LIMIT_BYTES / 2);
      const existingBudget = Math.max(0, Math.min(keepTarget, CHANNEL_LIMIT_BYTES - payloadBytes));
      let existingText = '';
      if (existingBudget > 0 && size > 0) {
        try {
          existingText = await retryWindowsFs(() => readFile(file, 'utf8'));
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
      const existingLines = existingText ? existingText.split('\n').filter((line) => line.trim()) : [];
      const keptReversed = [];
      let usedBytes = 0;
      for (let i = existingLines.length - 1; i >= 0; i--) {
        const lineBytes = Buffer.byteLength(existingLines[i], 'utf8') + 1;
        if (usedBytes + lineBytes > existingBudget) break;
        keptReversed.push(existingLines[i]);
        usedBytes += lineBytes;
      }
      keptReversed.reverse();
      const combined = (keptReversed.length ? keptReversed.join('\n') + '\n' : '') + payload;
      await writeTextAtomic(file, combined);
    } else {
      const prefix = (await fileNeedsLeadingNewline(file, size)) ? '\n' : '';
      await retryWindowsFs(() => appendFile(file, prefix + payload, 'utf8'));
    }
  });
  return lines.length;
}

export async function appendChannel(record, env = process.env) {
  await appendChannelBatch([record], env);
}

// Coalescing, fault-isolated in-process channel writer. Each record gets a
// per-process id so late reconciliation can deduplicate cleanly; one failing
// write falls back per-record and never cancels sibling or later writes.
export function createChannelWriter({ appendBatch = appendChannelBatch, pid = process.pid, onError = null } = {}) {
  let seq = 0;
  const pending = [];
  let active = null;
  const reportError = (error) => {
    if (typeof onError !== 'function') return;
    try {
      onError(error);
    } catch {}
  };
  const stamp = (record) => {
    if (!record || typeof record !== 'object') return record;
    try {
      if (typeof record.id === 'string' && record.id) return record;
      return { ...record, id: `${pid}:${++seq}` };
    } catch {
      return record;
    }
  };
  const flushLoop = async () => {
    while (pending.length) {
      const batch = pending.splice(0, pending.length);
      const allRecords = [];
      for (const item of batch) {
        for (const record of item.records) allRecords.push(record);
      }
      try {
        if (allRecords.length) await appendBatch(allRecords);
      } catch (error) {
        const isBusy = error?.code === 'EXPERIENCE_BUSY' || String(error?.message ?? '').startsWith('EXPERIENCE_BUSY');
        if (allRecords.length > 1 && !isBusy) {
          let lastError = null;
          for (const item of batch) {
            for (const record of item.records) {
              try {
                await appendBatch([record]);
              } catch (singleError) {
                lastError = singleError;
              }
            }
          }
          if (lastError) reportError(lastError);
        } else {
          reportError(error);
        }
      } finally {
        for (const item of batch) item.resolve();
      }
    }
  };
  const kick = () => {
    if (!active && pending.length) {
      active = flushLoop().finally(() => {
        active = null;
        if (pending.length) kick();
      });
    }
    return active;
  };
  function enqueue(records) {
    const list = (Array.isArray(records) ? records : [records]).map(stamp);
    if (!list.length) return Promise.resolve();
    let resolve;
    const done = new Promise((res) => {
      resolve = res;
    });
    pending.push({ records: list, resolve });
    kick();
    return done;
  }
  async function drain(timeoutMs = 3000) {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (active || pending.length) {
      const current = active ?? kick();
      if (!current) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      let timedOut = false;
      await new Promise((resolve) => {
        let settled = false;
        const finish = (flag) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          timedOut = flag;
          resolve();
        };
        const timer = setTimeout(() => finish(true), remaining);
        current.then(() => finish(false), () => finish(false));
      });
      if (timedOut) break;
    }
  }
  return { enqueue, drain };
}

// Takes records for one or more turn queries under a single file lock.
// Tagged records match only their own turn; queries with lateWindow match
// untagged records only strictly inside [since, until].
export async function takeChannelBatch(queries) {
  const specs = Array.isArray(queries) ? queries : [];
  if (!specs.length) return [];
  const file = channelFile();
  return withLock(file, async () => {
    let text;
    try {
      text = await retryWindowsFs(() => readFile(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return specs.map(() => []);
      throw error;
    }
    const buckets = specs.map(() => []);
    const kept = [];
    const maxUntil = specs.reduce((acc, q) => Math.max(acc, Number.isFinite(q?.until) ? q.until : Date.now()), 0) || Date.now();
    let rawCount = 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      rawCount++;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
      let matched = -1;
      for (let i = 0; i < specs.length; i++) {
        const q = specs[i];
        const until = Number.isFinite(q?.until) ? q.until : maxUntil;
        let mine = false;
        if (q?.turn && record.turn) {
          mine = record.turn === q.turn;
        } else if (!record.turn) {
          if (q?.lateWindow) mine = Number.isFinite(q.since) && Number.isFinite(q.until) && record.at >= q.since && record.at <= q.until;
          else mine = record.at >= q?.since && record.at <= until + 1000;
        }
        if (mine) {
          matched = i;
          break;
        }
      }
      if (matched >= 0) buckets[matched].push(record);
      else if (maxUntil - record.at < CHANNEL_KEEP_MS) kept.push(line);
    }
    if (kept.length !== rawCount || buckets.some((b) => b.length > 0)) {
      await writeTextAtomic(file, kept.length ? kept.join('\n') + '\n' : '');
    }
    return buckets;
  });
}

// Takes the records a finished turn left: the ones tagged with its turn, or
// untagged ones from its time span. The rest stay for their own turns.
export async function takeChannel({ turn, since, until = Date.now() }) {
  const [taken] = await takeChannelBatch([{ turn, since, until }]);
  return taken;
}

// ---------------------------------------------------------------------------
// Automatic learning: one record per finished turn, then a review.

// Error texts start with a code (TOOL_DISABLED_IN_SETTINGS: ...); keep only that.
export const errorCode = (text) => {
  const head = String(text ?? '').replace(/^Error:\s*/, '').split(':')[0].trim();
  return /^[A-Z][A-Z0-9_]{2,60}$/.test(head) ? head : 'error';
};

// A short label of a control the model searched for. Only search terms and
// control types, which name things on screen; typed values, local paths,
// secrets, tokens, and printable keystroke sequences are never kept.
export function controlLabel(args = {}) {
  const type = typeof args.controlType === 'string' ? cleanNote(redactSensitiveData(args.controlType)).slice(0, 40) : '';
  const rawQuery = typeof args.query === 'string' ? cleanNote(args.query) : '';
  const safeQuery = rawQuery && !containsSensitiveSecret(rawQuery) ? rawQuery : '';
  const name = safeQuery && [...safeQuery].length <= 40 ? '"' + safeQuery + '"' : '';
  return [type, name].filter(Boolean).join(' ') || undefined;
}

export function inferTraceCapability(records = [], apps = []) {
  let hasDesktop = false;
  let hasBrowser = false;
  for (const key of apps) {
    if (typeof key !== 'string') continue;
    if (key.startsWith('win:')) hasDesktop = true;
    else if (key.startsWith('web:')) hasBrowser = true;
  }
  for (const rec of Array.isArray(records) ? records : []) {
    if (!rec || typeof rec !== 'object') continue;
    if (rec.capability === 'mixed' || rec.surface === 'mixed') return 'mixed';
    if (rec.surface === 'desktop' || rec.capability === 'desktop') hasDesktop = true;
    else if (rec.surface === 'browser' || rec.capability === 'browser') hasBrowser = true;
  }
  if (hasDesktop && hasBrowser) return 'mixed';
  if (hasDesktop) return 'desktop';
  if (hasBrowser) return 'browser';
  return undefined;
}

export function buildTrace({ records, outcome, at = Date.now(), turn, capability, appVersions }) {
  const calls = (Array.isArray(records) ? records : []).filter((record) => record && record.kind === 'call');
  if (!calls.length) return null;
  const steps = calls.map((call) => {
    const step = { tool: cleanNote(String(call.tool ?? '')).slice(0, 40), ok: call.ok === true };
    if (validKey(call.app)) step.app = call.app;
    if (call.surface === 'desktop' || call.surface === 'browser' || call.surface === 'mixed') {
      step.surface = call.surface;
    }
    if (typeof call.control === 'string' && call.control && call.sensitive !== true && call.isPassword !== true) {
      const safeControl = cleanNote(redactSensitiveData(call.control)).slice(0, 90);
      if (safeControl) step.control = safeControl;
    }
    if (typeof call.method === 'string' && call.method) {
      const safeMethod = cleanNote(redactSensitiveData(call.method)).slice(0, 40);
      if (safeMethod) step.method = safeMethod;
    }
    if (typeof call.key === 'string' && call.sensitive !== true && call.isPassword !== true) {
      const safeKey = canonicalSafeDesktopKey(call.key);
      if (safeKey) step.key = safeKey;
    }
    if (typeof call.error === 'string' && call.error) {
      const rawErr = call.error.trim();
      step.error = /^[A-Z][A-Z0-9_]{2,60}$/.test(rawErr)
        ? rawErr
        : cleanNote(redactSensitiveData(rawErr)).slice(0, 60);
    }
    if (call.found !== undefined) step.found = call.found;
    return step;
  });
  const kept = steps.length > TRACE_STEPS ? [...steps.slice(0, 10), { tool: '…' }, ...steps.slice(-(TRACE_STEPS - 11))] : steps;
  const apps = [...new Set(calls.map((call) => call.app).filter(validKey))];
  if (!apps.length) return null;
  const labels = {};
  const versions = {};
  for (const call of calls) {
    if (validKey(call.app) && typeof call.label === 'string' && call.label && !labels[call.app]) {
      const safeLabel = cleanNote(redactSensitiveData(call.label)).slice(0, 120);
      if (safeLabel) labels[call.app] = safeLabel;
    }
    const mm = normalizeAppMajorMinor(call.appVersion);
    if (validKey(call.app) && mm) versions[call.app] = mm;
  }
  if (appVersions && typeof appVersions === 'object') {
    const entries = appVersions instanceof Map ? appVersions.entries() : Object.entries(appVersions);
    for (const [k, v] of entries) {
      const mm = normalizeAppMajorMinor(v);
      if (validKey(k) && mm) versions[k] = mm;
    }
  }
  const resolvedCapability = ['desktop', 'browser', 'mixed'].includes(capability)
    ? capability
    : inferTraceCapability(calls, apps);
  return {
    ...(typeof turn === 'string' && turn ? { turn } : {}),
    at,
    outcome: ['done', 'failed', 'stopped'].includes(outcome) ? outcome : 'done',
    ...(resolvedCapability ? { capability: resolvedCapability } : {}),
    apps,
    labels,
    ...(Object.keys(versions).length ? { appVersions: versions } : {}),
    steps: kept
  };
}

export async function appendTrace(trace) {
  if (!trace) return;
  const file = tracesFile();
  await withLock(file, async () => {
    let text;
    try {
      text = await retryWindowsFs(() => readFile(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') text = '';
      else throw error;
    }
    const lines = text.split('\n').filter((line) => line.trim());
    const encoded = JSON.stringify(trace);
    if (typeof trace.turn === 'string' && trace.turn) {
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          if (JSON.parse(lines[i])?.turn === trace.turn) {
            lines.splice(i, 1);
          }
        } catch {}
      }
    }
    lines.push(encoded);
    await writeTextAtomic(file, lines.slice(-TRACE_LIMIT).join('\n') + '\n');
  });
}

export async function readTraces() {
  let text;
  try {
    text = await retryWindowsFs(() => readFile(tracesFile(), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return text
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter((trace) => trace && Number.isFinite(trace.at) && Array.isArray(trace.apps));
}

// lastRun: when the last review ran; reviewedUntil: the newest run it covered;
// retryAfter: set by a failed review.
export async function readLearningState() {
  const time = (value) => (Number.isFinite(value) && value > 0 ? value : 0);
  try {
    const data = JSON.parse(await readFile(stateFile(), 'utf8'));
    return {
      lastRun: time(data.lastRun),
      reviewedUntil: time(data.reviewedUntil),
      retryAfter: time(data.retryAfter),
      lastResult: data.lastResult ?? null
    };
  } catch {
    return { lastRun: 0, reviewedUntil: 0, retryAfter: 0, lastResult: null };
  }
}
export async function writeLearningState(state) {
  await writeJsonAtomic(stateFile(), state);
}

export const pendingTraces = (traces, lastRun) => traces.filter((trace) => trace.at > lastRun);

// The first review comes as soon as there are enough runs; later ones wait
// for the period too.
export function reviewDue({ frequency, lastRun = 0, pending = 0, now = Date.now() }) {
  if (frequency === 'tasks20') return pending >= TASKS_PER_REVIEW;
  const period = frequency === 'daily' ? DAY_MS : 7 * DAY_MS;
  return pending >= MIN_NEW_TRACES && (!lastRun || now - lastRun >= period);
}

const REVIEW_INPUT_CHARS = 14000;
export function reviewSystemPrompt(locale = 'zh') {
  const language = locale === 'en' ? 'English' : 'Simplified Chinese';
  return [
    'You keep short notes that help a Windows computer-use agent work in particular apps and web sites.',
    'For each app you get its current notes and records of recent runs: the tools it called, controls it searched for, how actions were dispatched, errors, and how the run ended (done, failed, or stopped by the user).',
    `Write at most 3 new notes per app, each one sentence under 120 characters, in ${language}, about know-how that carries over to other tasks there: which control, search or method works, what to avoid and why.`,
    'Base a note on at least two runs, or on one failure with a clear cause. Do not repeat a current note.',
    'Never include typed text, personal data, passwords, file contents, or anything that only fits one task.',
    'Reply with JSON only: {"notes":[{"app":"<app key>","kind":"do"|"avoid","text":"..."}],"retire":["<note id>"]}. retire lists automatic notes the records show to be wrong.',
    'Reply {"notes":[],"retire":[]} when nothing is worth keeping.'
  ].join('\n');
}

// Keep the transport in the trace. Only the review prompt needs callable method names.
function reviewMethod(step) {
  if (step.tool !== 'type_text' || step.surface === 'browser') return step.method;
  switch (step.method) {
    case 'sendinput-unicode': return 'sendinput';
    case 'clipboard-paste': return 'clipboard';
    case 'postmessage-wmchar': return 'background';
    case 'background:EM_REPLACESEL': return 'auto';
    default: return step.method;
  }
}

// The review input: per app, its notes and its runs, newest runs kept when
// the text has to be cut. Redacts any residual local paths, secrets, tokens,
// or printable keystroke sequences before sending to the review model.
export function reviewInput(traces, apps) {
  const byApp = new Map();
  for (const trace of traces)
    for (const key of trace.apps) {
      if (!byApp.has(key)) byApp.set(key, []);
      byApp.get(key).push(trace);
    }
  const sectionData = [];
  for (const [key, runs] of byApp) {
    const canonKey = canonicalDesktopAppKey(key);
    const app = apps.find((item) => canonicalDesktopAppKey(item.key) === canonKey);
    const headerLines = [`App ${key}`];
    const notes = (app?.notes ?? []).filter((note) => !note.off);
    headerLines.push(notes.length ? 'Current notes:' : 'Current notes: none');
    for (const note of notes) {
      const recheckTag = note.needsRecheck
        ? ` [NEEDS RECHECK${note.recheckReason ? ': ' + note.recheckReason : ''}]`
        : '';
      headerLines.push(
        `- [${note.id}] ${note.source}/${note.kind}, shown in ${note.shown} runs, ${note.wins} went well${recheckTag}: ${redactSensitiveData(note.text)}`
      );
    }
    headerLines.push('Runs (oldest first):');
    const latestRuns = [...runs].sort((a, b) => a.at - b.at).slice(-12);
    const runLines = latestRuns.map((run) => {
      const capTag = run.capability === 'mixed' ? ' [mixed]' : '';
      const steps = run.steps
        .filter((step) => !step.app || step.app === key || canonicalDesktopAppKey(step.app) === canonKey)
        .map(
          (step) =>
            step.tool +
            (step.control ? ' ' + redactSensitiveData(step.control) : '') +
            (step.key && isSafeDesktopKey(step.key) ? ' key ' + canonicalSafeDesktopKey(step.key) : '') +
            (step.method ? ' via ' + redactSensitiveData(reviewMethod(step)) : '') +
            (step.found !== undefined ? ' found ' + step.found : '') +
            (step.ok ? '' : ' FAILED' + (step.error ? ' ' + redactSensitiveData(step.error) : ''))
        );
      return `- ${run.outcome}${capTag}: ${steps.join(' → ')}`;
    });
    const newestAt = latestRuns.length ? latestRuns.at(-1).at : 0;
    sectionData.push({ headerLines, runLines, newestAt });
  }

  const renderSection = (sec) => [...sec.headerLines, ...sec.runLines].join('\n');
  let text = sectionData.map(renderSection).join('\n\n');
  if (text.length <= REVIEW_INPUT_CHARS) return text;

  // Never bisect `App <key>` or `Current notes:` headers: trim oldest run lines
  // first across sections, then drop oldest inactive sections as whole units.
  const mutable = sectionData.map((sec) => ({
    headerLines: sec.headerLines,
    runLines: [...sec.runLines],
    newestAt: sec.newestAt
  }));
  while (mutable.length) {
    text = mutable.map(renderSection).join('\n\n');
    if (text.length <= REVIEW_INPUT_CHARS) return text;
    // Pick the section with the most run lines (>1) and drop its oldest run.
    let widest = null;
    for (const sec of mutable) {
      if (sec.runLines.length > 1 && (!widest || sec.runLines.length > widest.runLines.length)) {
        widest = sec;
      }
    }
    if (widest) {
      widest.runLines.shift();
      continue;
    }
    if (mutable.length > 1) {
      // Drop the section with the oldest newestAt as a whole unit.
      let oldestIdx = 0;
      for (let i = 1; i < mutable.length; i++) {
        if (mutable[i].newestAt < mutable[oldestIdx].newestAt) oldestIdx = i;
      }
      mutable.splice(oldestIdx, 1);
      continue;
    }
    // Single section still exceeds limit: preserve full header + truncated run line.
    const only = mutable[0];
    const header = only.headerLines.join('\n');
    const rem = REVIEW_INPUT_CHARS - header.length - 2;
    if (rem > 16 && only.runLines.length) {
      return header + '\n' + only.runLines[0].slice(0, rem - 1) + '…';
    }
    return header.slice(0, REVIEW_INPUT_CHARS);
  }
  return '';
}

// The model's answer, checked: known apps only, one-line notes free of local
// paths/secrets/tokens/keystrokes, kinds do or avoid, at most 3 per app, retire
// ONLY automatic notes (user notes are never auto-retired; if suggested, they
// are surfaced in `flagUserRecheck` instead).
export function parseReview(text, { apps, keys }) {
  const raw = String(text ?? '')
    .replace(/^\s*```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/, '');
  const start = raw.indexOf('{'),
    end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw Error('The review did not return JSON');
  const data = JSON.parse(raw.slice(start, end + 1));
  const perApp = new Map();
  const notes = [];
  for (const item of Array.isArray(data.notes) ? data.notes : []) {
    const textLine = sanitizeLearnedNoteText(item?.text, {
      strict: true,
      appKey: typeof item?.app === 'string' ? item.app : '',
      provenance: 'auto'
    });
    if (!textLine || !keys.includes(item?.app) || !['do', 'avoid'].includes(item?.kind)) continue;
    const used = perApp.get(item.app) ?? 0;
    if (used >= 3) continue;
    const existing = apps.find((app) => app.key === item.app)?.notes ?? [];
    if (existing.some((note) => sameText(note.text, textLine))) continue;
    perApp.set(item.app, used + 1);
    const capability = ['desktop', 'browser', 'mixed'].includes(item?.capability) ? item.capability : undefined;
    notes.push({ app: item.app, kind: item.kind, text: textLine, ...(capability ? { capability } : {}) });
  }
  const automatic = new Set(
    apps.flatMap((app) => app.notes.filter((note) => note.source === 'auto').map((note) => note.id))
  );
  const userOwned = new Set(
    apps.flatMap((app) => app.notes.filter((note) => note.source === 'user').map((note) => note.id))
  );
  const requestedRetire = Array.isArray(data.retire) ? data.retire : [];
  const requestedRecheck = Array.isArray(data.recheck) ? data.recheck : [];
  const retire = [...new Set(requestedRetire.filter((id) => automatic.has(id)))];
  const flagUserRecheck = [
    ...new Set([...requestedRetire, ...requestedRecheck].filter((id) => userOwned.has(id)))
  ];
  return { notes, retire, flagUserRecheck };
}
