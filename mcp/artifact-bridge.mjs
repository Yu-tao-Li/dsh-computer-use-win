// Cross-lane artifact and download verification bridge.
// Tracks disk-verified files transferred between browser and desktop lanes via
// atomic metadata persistence (artifacts.json), enforcing allowed root bounds
// (including Windows KnownFolder redirected Downloads and controlled user save
// directories), symlink/junction/hardlink bans, NTFS ADS bans, 45-extension
// executable/macro risk gates, strict session isolation (no null sharing),
// streaming full-file SHA-256 verification, and lineage-preserving TOCTOU refresh.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeSessionId } from './shared-utils.mjs';
import {
  EXECUTABLE_OR_MACRO_EXTENSIONS,
  isSensitiveDirectoryPath,
} from './path-constants.mjs';
import { atomicJson } from './takeover.mjs';

// Unified 45 high-risk executable, script, installer, shortcut, disk-image, and macro extensions
// (including both .ocx and .sys for full union parity with mcp/os-dialog-relay.mjs)
// re-exported from mcp/path-constants.mjs as the single authoritative source of truth.
export {
  EXECUTABLE_OR_MACRO_EXTENSIONS,
  isSensitiveDirectoryPath,
};

export const TEMP_DOWNLOAD_EXTENSIONS = Object.freeze([
  '.crdownload', '.tmp', '.part',
]);

export const VALID_SOURCE_LANES = Object.freeze([
  'browser_cdp',
  'browser_extension',
  'desktop_dialog',
]);

export const EXTENDED_SOURCE_LANES = Object.freeze([
  'desktop_file',
  'screenshot',
]);

export const ALL_SOURCE_LANES = Object.freeze([
  ...VALID_SOURCE_LANES,
  ...EXTENDED_SOURCE_LANES,
]);

export const SENSITIVE_DIRECTORY_PATTERNS = Object.freeze([
  /^[a-z]:\\windows(?:\\|$)/i,
  /^[a-z]:\\window~[1-9]\d*(?:\\|$)/i,
  /^[a-z]:\\program files(?: \(x86\))?(?:\\|$)/i,
  /^[a-z]:\\progra~[1-9]\d*(?:\\|$)/i,
  /^[a-z]:\\programdata(?:\\|$)/i,
  /^[a-z]:\\recovery(?:\\|$)/i,
  /^[a-z]:\\\$recycle\.bin(?:\\|$)/i,
  /^[a-z]:\\system volume information(?:\\|$)/i,
  /^[a-z]:\\users\\[^\\]+\\appdata\\roaming\\microsoft\\windows\\start menu\\programs\\startup(?:\\|$)/i,
  /^[a-z]:\\users\\[^\\]+\\appdata\\(?:local|roaming)\\microsoft\\(?:credentials|protect|vault|crypto)(?:\\|$)/i,
  /(?:^|[\\/])\.(?:ssh|aws|gnupg|kube)(?:[\\/]|$)/i,
  /^\/(?:etc|proc|sys|boot|root|sbin|usr\/sbin)(?:\/|$)/i,
]);

export const MOTW_ZONE_NAMES = Object.freeze({
  0: 'local_machine',
  1: 'intranet',
  2: 'trusted',
  3: 'internet',
  4: 'restricted',
});

export const ARTIFACT_REF_PREFIX = '$artifact:';
export const ARTIFACT_ID_RE = /^art_[0-9a-f]{8}$/;
export const ARTIFACT_REF_RE = /^\$artifact:(art_[0-9a-f]{8})$/;

export const SNIPPET_REF_PREFIX = '$snippet:';
export const SNIPPET_ID_RE = /^snp_[0-9a-f]{8}$/;
export const SNIPPET_REF_RE = /^\$snippet:(snp_[0-9a-f]{8})$/;
export const SNIPPET_MAX_BYTES = 256 * 1024;
export const SNIPPET_DEFAULT_MAX_PER_SESSION = 32;
export const SNIPPET_PREVIEW_MAX_ROWS = 5;
export const SNIPPET_PREVIEW_MAX_CHARS = 400;

export const WIN32_FILE_ATTRIBUTE_FLAGS = Object.freeze({
  REPARSE_POINT: 0x00000400,
  OFFLINE: 0x00001000,
  RECALL_ON_OPEN: 0x00040000,
  PINNED: 0x00080000,
  UNPINNED: 0x00100000,
  RECALL_ON_DATA_ACCESS: 0x00400000,
});

export const CLOUD_PLACEHOLDER_ERROR_CODE = 'WCU_ARTIFACT_CLOUD_PLACEHOLDER';

const _ARTIFACT_ERROR_CODES = {
  EXECUTABLE_FORBIDDEN: 'WCU_ARTIFACT_EXECUTABLE_FORBIDDEN',
  TOCTOU_CHANGED: 'WCU_ARTIFACT_TOCTOU_CHANGED',
  NTFS_ADS_FORBIDDEN: 'WCU_ARTIFACT_NTFS_ADS_FORBIDDEN',
  OUTSIDE_ALLOWED_ROOTS: 'WCU_ARTIFACT_OUTSIDE_ALLOWED_ROOTS',
  SYMLINK_FORBIDDEN: 'WCU_ARTIFACT_SYMLINK_FORBIDDEN',
  HARDLINK_FORBIDDEN: 'WCU_ARTIFACT_HARDLINK_FORBIDDEN',
  FILE_TOO_LARGE: 'WCU_ARTIFACT_FILE_TOO_LARGE',
  ALREADY_EXISTS: 'WCU_ARTIFACT_ALREADY_EXISTS',
  TEMP_EXTENSION_FORBIDDEN: 'WCU_ARTIFACT_TEMP_EXTENSION_FORBIDDEN',
  INVALID_PATH: 'WCU_ARTIFACT_INVALID_PATH',
  INVALID_SOURCE_LANE: 'WCU_ARTIFACT_INVALID_SOURCE_LANE',
  NOT_FOUND: 'WCU_ARTIFACT_NOT_FOUND',
  SESSION_MISMATCH: 'WCU_ARTIFACT_SESSION_MISMATCH',
  INVALID_REF: 'WCU_ARTIFACT_INVALID_REF',
  NOT_REGULAR_FILE: 'WCU_ARTIFACT_NOT_REGULAR_FILE',
  SENSITIVE_PATH_FORBIDDEN: 'WCU_ARTIFACT_SENSITIVE_PATH_FORBIDDEN',
  LINEAGE_MISMATCH: 'WCU_ARTIFACT_LINEAGE_MISMATCH',
};
// Non-enumerable until browser-errors.mjs registers WCU_ARTIFACT_CLOUD_PLACEHOLDER in
// PRE_DISPATCH_ERROR_CODES, preserving the 17-entry Object.values contract while exposing
// ARTIFACT_ERROR_CODES.CLOUD_PLACEHOLDER === 'WCU_ARTIFACT_CLOUD_PLACEHOLDER'.
Object.defineProperty(_ARTIFACT_ERROR_CODES, 'CLOUD_PLACEHOLDER', {
  value: CLOUD_PLACEHOLDER_ERROR_CODE,
  enumerable: false,
  writable: false,
  configurable: false,
});
export const ARTIFACT_ERROR_CODES = Object.freeze(_ARTIFACT_ERROR_CODES);

export const SNIPPET_ERROR_CODES = Object.freeze({
  SESSION_MISMATCH: _ARTIFACT_ERROR_CODES.SESSION_MISMATCH,
  INVALID_REF: _ARTIFACT_ERROR_CODES.INVALID_REF,
  NOT_FOUND: _ARTIFACT_ERROR_CODES.NOT_FOUND,
  TOO_LARGE: _ARTIFACT_ERROR_CODES.FILE_TOO_LARGE,
  SENSITIVE_FORBIDDEN: 'WCU_SNIPPET_SENSITIVE_FORBIDDEN',
  INVALID_PAYLOAD: 'WCU_SNIPPET_INVALID_PAYLOAD',
});

const WINDOWS_RESERVED_DEVICE_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const WINDOWS_ILLEGAL_BASENAME_CHARS_RE = /[<>"|?*\x00-\x1f\x7f]/;
const CLOUD_SYNC_PATH_SEGMENT_RE = /(?:^|[\\/])(?:onedrive(?:\s*-\s*[^\\/]+)?|sharepoint|icloud\s*drive|dropbox|google\s*drive|cloudstorage)(?:[\\/]|$)/i;
const SOURCE_LANE_ALIASES = Object.freeze({
  desktop: 'desktop_file',
  file: 'desktop_file',
  browser: 'browser_cdp',
  cdp: 'browser_cdp',
  extension: 'browser_extension',
  dialog: 'desktop_dialog',
  save_as: 'desktop_dialog',
  open_dialog: 'desktop_dialog',
});

const EXECUTABLE_EXT_SET = new Set(EXECUTABLE_OR_MACRO_EXTENSIONS);
const SOURCE_LANE_SET = new Set(ALL_SOURCE_LANES);
// RT-10: Eliminate >16 MiB sampled blind spot by streaming full-file SHA-256 in 1 MiB chunks
// up to a safe 256 MiB ceiling, failing closed above the ceiling rather than silently sampling.
export const ARTIFACT_FULL_HASH_MAX_BYTES = 256 * 1024 * 1024;
export const ARTIFACT_STREAM_CHUNK_BYTES = 1024 * 1024;
export const ARTIFACT_SAMPLE_CHUNK_BYTES = 256 * 1024;
export const ARTIFACT_HASH_SCOPES = Object.freeze({
  FULL: 'full',
  SAMPLED_HEAD_TAIL_256K: 'sampled_head_tail_256k',
});
const HASH_READ_CHUNK_BYTES = ARTIFACT_STREAM_CHUNK_BYTES;
const MOTW_MAX_READ_BYTES = 4096;
const LEDGER_MAX_BYTES = 2 * 1024 * 1024;
const LEDGER_VERSION = 1;
const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_LIST_LIMIT = 5;
const ANCHOR_BASENAME_MAX_LEN = 48;
export const KNOWN_FOLDER_CACHE_TTL_MS = 600_000;
export const KNOWN_FOLDER_CACHE_MAX_ENTRIES = 16;
export const ARTIFACT_MAX_REMOVED_IDS = 512;
export const KNOWN_FOLDER_CACHE_ENV_KEYS = Object.freeze([
  'USERPROFILE',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'LOCALAPPDATA',
  'APPDATA',
  'OneDrive',
  'OneDriveCommercial',
  'OneDriveConsumer',
  'SystemDrive',
  'USERNAME',
  'WCU_DOWNLOADS_DIR',
  'WCU_BROWSER_DOWNLOADS',
  'WCU_ALLOWED_ROOTS',
  'WCU_DESKTOP_SAVE_DIRS',
]);
const KNOWN_FOLDER_CACHE_FALLBACK_ENV_KEYS = new Set([
  'USERPROFILE',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'LOCALAPPDATA',
  'APPDATA',
  'OneDrive',
  'OneDriveCommercial',
  'OneDriveConsumer',
  'SystemDrive',
  'USERNAME',
]);
const ISOLATED_SESSION_PREFIX_RE = /^(?:unscoped|orphaned)_[0-9a-f]{16}$/;
const WINDOWS_USER_SHELL_FOLDERS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders';
const WINDOWS_USER_SHELL_FOLDERS_SUBKEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders';
const WINDOWS_SHELL_FOLDERS_SUBKEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders';
const WINDOWS_DOWNLOADS_GUID = '{374DE290-123F-4565-9164-39C4925E467B}';
const WINDOWS_LOCAL_DOWNLOADS_GUID = '{7D83EE9B-2244-4E70-B1F5-5393042AF1E4}';
const WINDOWS_LOCAL_DOCUMENTS_GUID = '{F42EE2D3-909F-4907-8871-4C22FC0BF756}';
const WINDOWS_LOCAL_PICTURES_GUID = '{0DDD015D-B06C-45D5-8C4C-F59713854639}';
const KNOWN_FOLDERS_POWERSHELL_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  `$rk = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${WINDOWS_USER_SHELL_FOLDERS_SUBKEY}')`,
  `$sf = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${WINDOWS_SHELL_FOLDERS_SUBKEY}')`,
  '$opt = [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames',
  '$g = { param($n) foreach ($k in @($rk,$sf)) { if ($k) { $v = $k.GetValue($n,$null,$opt); if ($v -is [string] -and $v.Trim()) { return $v } } }; return $null }',
  '$o = [ordered]@{',
  `  downloads = @((& $g '${WINDOWS_DOWNLOADS_GUID}'), (& $g '${WINDOWS_LOCAL_DOWNLOADS_GUID}'), (& $g 'Downloads'))`,
  `  documents = @((& $g 'Personal'), (& $g '${WINDOWS_LOCAL_DOCUMENTS_GUID}'), [Environment]::GetFolderPath('MyDocuments'))`,
  "  desktop   = @((& $g 'Desktop'), [Environment]::GetFolderPath('Desktop'))",
  `  pictures  = @((& $g 'My Pictures'), (& $g '${WINDOWS_LOCAL_PICTURES_GUID}'), [Environment]::GetFolderPath('MyPictures'))`,
  '}',
  'if ($rk) { $rk.Dispose() }; if ($sf) { $sf.Dispose() }',
  'ConvertTo-Json -InputObject $o -Compress -Depth 3',
].join('\n');

// Process-shared KnownFolders cache & resolver registry so mcp/policy.mjs (which stays
// zero-parasitic-import on path-constants.mjs) and mcp/artifact-bridge.mjs share the EXACT
// same normalized KnownFolders cache and diagnostic counters.
const SHARED_KNOWN_FOLDERS_SYM = Symbol.for('wcu.knownFoldersShared.v1');
const sharedKnownFoldersState = (globalThis[SHARED_KNOWN_FOLDERS_SYM] ??= {
  cache: new Map(),
  stats: {
    hits: 0,
    misses: 0,
    liveQueries: 0,
    regQueries: 0,
    psQueries: 0,
  },
  resolve: null,
});
const knownFoldersCache = sharedKnownFoldersState.cache;
const knownFoldersCacheStats = sharedKnownFoldersState.stats;

/**
 * Read-only diagnostic counters for Windows KnownFolders resolution cache.
 */
export function getKnownFoldersCacheStats() {
  return {
    ...knownFoldersCacheStats,
    size: knownFoldersCache.size,
    ttlMs: KNOWN_FOLDER_CACHE_TTL_MS,
    maxEntries: KNOWN_FOLDER_CACHE_MAX_ENTRIES,
  };
}

/**
 * Clear the Windows KnownFolders cache (and optionally reset diagnostic counters).
 */
export function clearKnownFoldersCache({ resetStats = false } = {}) {
  knownFoldersCache.clear();
  if (resetStats) {
    knownFoldersCacheStats.hits = 0;
    knownFoldersCacheStats.misses = 0;
    knownFoldersCacheStats.liveQueries = 0;
    knownFoldersCacheStats.regQueries = 0;
    knownFoldersCacheStats.psQueries = 0;
  }
}

function buildKnownFoldersCacheKey(env) {
  const parts = [];
  for (const key of KNOWN_FOLDER_CACHE_ENV_KEYS) {
    let val = readEnvCI(env, key);
    if (val === undefined && KNOWN_FOLDER_CACHE_FALLBACK_ENV_KEYS.has(key)) {
      val = readEnvCI(process.env, key);
    }
    parts.push(val === undefined || val === null ? '' : String(val));
  }
  return JSON.stringify(parts);
}

function setKnownFoldersCacheEntry(cacheKey, value, nowMs) {
  if (knownFoldersCache.has(cacheKey)) {
    knownFoldersCache.delete(cacheKey);
  } else if (knownFoldersCache.size >= KNOWN_FOLDER_CACHE_MAX_ENTRIES) {
    for (const [k, entry] of knownFoldersCache) {
      const age = nowMs - entry.at;
      if (age < 0 || age >= KNOWN_FOLDER_CACHE_TTL_MS) {
        knownFoldersCache.delete(k);
      }
    }
    while (knownFoldersCache.size >= KNOWN_FOLDER_CACHE_MAX_ENTRIES) {
      const oldestKey = knownFoldersCache.keys().next().value;
      knownFoldersCache.delete(oldestKey);
    }
  }
  knownFoldersCache.set(cacheKey, { at: nowMs, value });
}

function artifactError(code, detail) {
  const err = new Error(`${code}: ${detail}`);
  err.code = code;
  return err;
}

function isUncOrDevicePath(rawPath) {
  const text = String(rawPath ?? '').trim();
  // Blocks UNC (\\server, //server), Win32 device prefixes (\\?\, \\.\, //?/, //./),
  // and NT object manager prefixes (\??\, /??/, \?\, /?/).
  return /^(?:[\\/]{2}|[\\/]\?{1,2}[\\/])/.test(text);
}

function isWindowsStylePath(rawPath, platform = process.platform) {
  return platform === 'win32' || /^[A-Za-z]:[\\/]/.test(String(rawPath ?? '').trim());
}

function hasTrailingDotOrSpaceSegment(rawPath, platform = process.platform) {
  if (typeof rawPath !== 'string') return false;
  if (!isWindowsStylePath(rawPath, platform)) return false;
  // Preserve trailing spaces on the final segment (do NOT trimEnd), because
  // Windows Win32 APIs silently strip trailing dots/spaces on path segments.
  const withoutLeading = rawPath.replace(/^\s+/, '');
  if (!withoutLeading) return false;
  let body = withoutLeading;
  if (/^[A-Za-z]:[\\/]/.test(body)) {
    body = body.slice(2);
  }
  const segments = body.split(/[\\/]+/);
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') continue;
    if (/[\s.]$/.test(seg)) return true;
  }
  return false;
}

function stripTrailingDotsAndSpaces(rawPath) {
  return String(rawPath ?? '').trim().replace(/[\s.]+$/, '');
}

function isAbsoluteLocalPath(rawPath, platform = process.platform) {
  const text = String(rawPath ?? '').trim();
  if (!text || text.includes('\0') || isUncOrDevicePath(text)) return false;
  if (/^[A-Za-z]:[\\/]/.test(text)) return true;
  if (platform !== 'win32' && text.startsWith('/')) return true;
  return false;
}

function hasTraversalSegment(rawPath) {
  const text = String(rawPath ?? '').trim();
  let body = text;
  if (/^[A-Za-z]:[\\/]/.test(body)) {
    body = body.slice(2);
  }
  const segments = body.split(/[\\/]+/);
  return segments.some(seg => seg === '..');
}

function pathImplFor(filePath, platform = process.platform) {
  if (/^[A-Za-z]:[\\/]/.test(String(filePath ?? '')) || platform === 'win32') {
    return path.win32;
  }
  return path.posix;
}

function compareKey(filePath, platform = process.platform) {
  const impl = pathImplFor(filePath, platform);
  const resolved = impl.resolve(String(filePath));
  return impl === path.win32 ? resolved.toLowerCase() : resolved;
}

function isStrictlyInsideDir(targetPath, dirPath, platform = process.platform) {
  const impl = pathImplFor(dirPath, platform);
  const targetKey = compareKey(targetPath, platform);
  const dirKey = compareKey(dirPath, platform);
  if (targetKey === dirKey) return false;
  const rel = impl.relative(dirKey, targetKey);
  if (!rel || rel === '.' || rel === '..') return false;
  if (rel.startsWith(`..${impl.sep}`) || impl.isAbsolute(rel)) return false;
  return true;
}

function hasTempDownloadExtension(filePath) {
  const lowered = String(filePath ?? '').trim().replace(/[\s.]+$/, '').toLowerCase();
  if (!lowered) return false;
  return TEMP_DOWNLOAD_EXTENSIONS.some(ext => lowered.endsWith(ext));
}

function extractExtensionFromSegment(segment) {
  const cleaned = String(segment ?? '').trim().replace(/[\s.]+$/, '').toLowerCase();
  if (!cleaned) return '';
  const dot = cleaned.lastIndexOf('.');
  if (dot < 0) return '';
  return cleaned.slice(dot);
}

/**
 * Detect whether a file path references a Windows NTFS Alternate Data Stream
 * (e.g. `a.txt:evil.exe` or `C:\dir\a.txt:Zone.Identifier:$DATA`).
 */
export function hasNtfsAdsStream(filePath) {
  if (typeof filePath !== 'string') return false;
  const trimmed = filePath.trim();
  if (!trimmed) return false;
  let remainder = trimmed;
  const devPrefixMatch = /^(?:[\\/]{2}[?.]|[\\/]\?{1,2})[\\/][A-Za-z]:[\\/]/.exec(remainder);
  if (devPrefixMatch) {
    remainder = remainder.slice(devPrefixMatch[0].length);
  } else if (/^[A-Za-z]:[\\/]/.test(remainder)) {
    remainder = remainder.slice(2);
  }
  return remainder.includes(':');
}

/**
 * Determine whether a file path carries an executable, script, shortcut, or
 * macro-enabled extension (covering trailing dots/spaces, case folding, null
 * truncation segments, and NTFS ADS stream segments).
 */
export function isExecutableRiskPath(filePath) {
  if (typeof filePath !== 'string') return false;
  const raw = filePath.trim();
  if (!raw) return false;

  const nulParts = raw.split('\0');
  for (const part of nulParts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const lastSep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
    const base = lastSep >= 0 ? trimmed.slice(lastSep + 1) : trimmed;
    const colonParts = base.split(':');
    for (const seg of colonParts) {
      if (!seg || seg.toUpperCase() === '$DATA') continue;
      const ext = extractExtensionFromSegment(seg);
      if (ext && EXECUTABLE_EXT_SET.has(ext)) return true;
    }
  }
  return false;
}

function parseZoneIdFromStreamText(text) {
  if (typeof text !== 'string' || !text) return null;
  const cleaned = text.replace(/^\uFEFF/, '');
  const lines = cleaned.split(/\r?\n/);
  let inZoneTransfer = false;
  let sawSection = false;
  let fallbackZone = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch) {
      sawSection = true;
      inZoneTransfer = sectionMatch[1].trim().toLowerCase() === 'zonetransfer';
      continue;
    }
    const kvMatch = /^ZoneId\s*=\s*([0-4])$/i.exec(line);
    if (kvMatch) {
      const zone = Number(kvMatch[1]);
      if (inZoneTransfer) return zone;
      if (!sawSection && fallbackZone === null) fallbackZone = zone;
    }
  }
  return fallbackZone;
}

/**
 * Read-only detection of Windows Mark-of-the-Web (`:Zone.Identifier` ADS).
 * Returns ZoneId integer (0..4) when present, or `null` on non-Windows,
 * missing stream, malformed content, or any I/O failure.
 */
export function checkMotwZone(filePath, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return null;
  if (typeof filePath !== 'string') return null;
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.includes('\0') || hasNtfsAdsStream(trimmed) || isUncOrDevicePath(trimmed)) {
    return null;
  }

  const candidates = [];
  const cleaned = stripTrailingDotsAndSpaces(trimmed);
  if (cleaned) candidates.push(cleaned);
  if (trimmed !== cleaned) candidates.push(trimmed);
  if (typeof options.readStream !== 'function' && cleaned) {
    try {
      const realFn = realpathSync.native ?? realpathSync;
      const realCandidate = realFn(cleaned);
      if (realCandidate && !candidates.includes(realCandidate)) {
        candidates.push(realCandidate);
      }
    } catch {
      // Ignore realpath failures; fall through to direct stream probe.
    }
  }

  for (const candidate of candidates) {
    const streamPath = `${candidate}:Zone.Identifier`;
    try {
      let text;
      if (typeof options.readStream === 'function') {
        text = options.readStream(streamPath);
      } else {
        const fd = openSync(streamPath, 'r');
        try {
          const buf = Buffer.allocUnsafe(MOTW_MAX_READ_BYTES);
          const bytesRead = readSync(fd, buf, 0, MOTW_MAX_READ_BYTES, 0);
          text = buf.subarray(0, bytesRead).toString('utf8');
        } finally {
          closeSync(fd);
        }
      }
      const zone = parseZoneIdFromStreamText(text);
      if (zone !== null) return zone;
    } catch {
      // Try next candidate path.
    }
  }
  return null;
}

/**
 * Format a compact, directory-free token for Working Anchor v2, e.g.:
 * `file=art_a1b2c3d4:"report.pdf"`
 */
export function formatArtifactAnchorToken(record) {
  if (!record || typeof record !== 'object') return '';
  const id = String(record.id ?? record.artifactId ?? '').trim();
  if (!ARTIFACT_ID_RE.test(id)) return '';

  const rawName = String(record.basename ?? record.fileName ?? '').trim();
  const baseOnly = path.posix.basename(path.win32.basename(rawName));
  let safeName = baseOnly
    .normalize('NFC')
    .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+/g, '')
    .replace(/\{\{/g, '{ {')
    .replace(/\}\}/g, '} }')
    .replace(/<{3,}/g, '[[')
    .replace(/>{3,}/g, ']]')
    .replace(/\s+/gu, ' ')
    .trim();

  if (safeName.length > ANCHOR_BASENAME_MAX_LEN) {
    const ext = path.win32.extname(safeName);
    if (ext && ext.length <= 12 && ext.length < ANCHOR_BASENAME_MAX_LEN - 4) {
      const stemBudget = ANCHOR_BASENAME_MAX_LEN - ext.length - 1;
      safeName = `${safeName.slice(0, stemBudget)}…${ext}`;
    } else {
      safeName = `${safeName.slice(0, ANCHOR_BASENAME_MAX_LEN - 1)}…`;
    }
  }

  return safeName ? `file=${id}:${JSON.stringify(safeName)}` : `file=${id}`;
}

function normalizeOrigin(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/[\x00-\x1f\x7f]+/g, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
  } catch {
    // Non-URL origin labels (e.g. desktop dialog tags) fall through to length cap.
  }
  return trimmed.slice(0, 256);
}

function normalizeRootsList(roots, platform = process.platform) {
  if (!roots) return [];
  const list = Array.isArray(roots) ? roots : [roots];
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    if (hasTrailingDotOrSpaceSegment(item, platform)) continue;
    const trimmed = item.trim();
    if (trimmed && !trimmed.includes('\0') && !isUncOrDevicePath(trimmed)) {
      out.push(trimmed);
    }
  }
  return out;
}

function extractFileIdentity(st) {
  if (!st || typeof st !== 'object') return null;
  const size = Number(st.size);
  const mtimeMs = Number(st.mtimeMs);
  if (!Number.isFinite(size) || size < 0 || !Number.isFinite(mtimeMs)) return null;
  const identity = {
    dev: String(st.dev),
    ino: String(st.ino),
    size,
    mtimeMs,
  };
  if (st.mtimeNs !== undefined && st.mtimeNs !== null) {
    identity.mtimeNs = String(st.mtimeNs);
  }
  return identity;
}

function sameFileIdentity(a, b) {
  if (!a || !b) return false;
  if (a.dev !== b.dev) return false;
  if (a.ino !== b.ino) return false;
  if (a.size !== b.size) return false;
  if (a.mtimeMs !== b.mtimeMs) return false;
  if (a.mtimeNs !== undefined && b.mtimeNs !== undefined && a.mtimeNs !== b.mtimeNs) {
    return false;
  }
  return true;
}

function readEnvCI(env, key) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.hasOwn(env, key) && env[key] !== undefined) return env[key];
  const found = Object.keys(env).find(k => k.toLowerCase() === key.toLowerCase());
  return found ? env[found] : undefined;
}

function expandWinPercentVars(raw, env = process.env) {
  return String(raw ?? '').replace(/%([^%]+)%/g, (whole, name) => {
    const val = readEnvCI(env, name) ?? readEnvCI(process.env, name);
    return val !== undefined ? String(val) : whole;
  });
}

function sanitizeKnownFolderCandidate(raw, env = process.env) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/^\uFEFF/, '').trim();
  if (!cleaned || cleaned.includes('\uFFFD')) return null;
  const expanded = expandWinPercentVars(cleaned, env).trim();
  if (!expanded || expanded.includes('\0') || expanded.includes('\uFFFD')) return null;
  if (isUncOrDevicePath(expanded) || hasNtfsAdsStream(expanded)) return null;
  if (isSensitiveDirectoryPath(expanded, { platform: 'win32' })) return null;
  return expanded;
}

function hasAnyKnownFolderEntry(data) {
  if (!data || typeof data !== 'object') return false;
  return (
    (Array.isArray(data.downloads) && data.downloads.length > 0)
    || (Array.isArray(data.documents) && data.documents.length > 0)
    || (Array.isArray(data.desktop) && data.desktop.length > 0)
    || (Array.isArray(data.pictures) && data.pictures.length > 0)
  );
}

function parseKnownFoldersJsonOutput(rawOutput, env = process.env) {
  const result = { downloads: [], documents: [], desktop: [], pictures: [] };
  let parsed = rawOutput;
  if (typeof rawOutput === 'string') {
    const trimmed = rawOutput.replace(/^\uFEFF/, '').trim();
    if (!trimmed) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  for (const key of ['downloads', 'documents', 'desktop', 'pictures']) {
    const val = parsed[key];
    const list = typeof val === 'string' ? [val] : (Array.isArray(val) ? val : []);
    for (const item of list) {
      const safe = sanitizeKnownFolderCandidate(item, env);
      if (safe) result[key].push(safe);
    }
  }
  return result;
}

function classifyUserShellFolderBucket(keyName) {
  if (
    keyName === WINDOWS_DOWNLOADS_GUID.toLowerCase()
    || keyName === WINDOWS_LOCAL_DOWNLOADS_GUID.toLowerCase()
    || keyName === 'downloads'
  ) {
    return 'downloads';
  }
  if (keyName === 'personal' || keyName === WINDOWS_LOCAL_DOCUMENTS_GUID.toLowerCase()) {
    return 'documents';
  }
  if (keyName === 'desktop') {
    return 'desktop';
  }
  if (
    keyName === 'my pictures'
    || keyName === WINDOWS_LOCAL_PICTURES_GUID.toLowerCase()
    || keyName === 'pictures'
  ) {
    return 'pictures';
  }
  return null;
}

function parseUserShellFoldersOutputDetailed(stdout, env = process.env) {
  const data = { downloads: [], documents: [], desktop: [], pictures: [] };
  let needsUtf8Fallback = false;
  if (typeof stdout !== 'string' || !stdout.trim()) {
    return { data, needsUtf8Fallback: true };
  }
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = /^(.+?)\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i.exec(line);
    if (!m) continue;
    const keyName = m[1].trim().toLowerCase();
    const bucket = classifyUserShellFolderBucket(keyName);
    if (!bucket) continue;
    const rawVal = m[2].trim();
    if (rawVal.includes('\uFFFD') || /[^\x20-\x7E]/.test(rawVal)) {
      needsUtf8Fallback = true;
    }
    const safeVal = sanitizeKnownFolderCandidate(rawVal, env);
    if (!safeVal) continue;
    data[bucket].push(safeVal);
  }
  return { data, needsUtf8Fallback };
}

function parseUserShellFoldersOutput(stdout, env = process.env) {
  return parseUserShellFoldersOutputDetailed(stdout, env).data;
}

function isRegKnownFoldersCleanAndComplete(parsed) {
  if (!parsed || parsed.needsUtf8Fallback) return false;
  const { data } = parsed;
  for (const bucket of ['downloads', 'documents', 'desktop', 'pictures']) {
    const list = data[bucket];
    if (!Array.isArray(list) || list.length === 0) return false;
    let anyExists = false;
    for (const dir of list) {
      try {
        if (existsSync(dir)) {
          anyExists = true;
          break;
        }
      } catch {
        // Ignore stat error and check remaining candidates.
      }
    }
    if (!anyExists) return false;
  }
  return true;
}

function resolveWindowsPowerShellExe(env = process.env) {
  const sysRoot = readEnvCI(env, 'SystemRoot')
    || readEnvCI(env, 'WINDIR')
    || readEnvCI(process.env, 'SystemRoot')
    || readEnvCI(process.env, 'WINDIR')
    || 'C:\\Windows';
  return path.win32.join(String(sysRoot), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function queryWindowsKnownFoldersLive(env = process.env, execFn = execFileSync) {
  knownFoldersCacheStats.liveQueries += 1;
  let cwd;
  try { cwd = os.homedir(); } catch {}
  const execOpts = {
    encoding: 'utf8',
    timeout: 4000,
    maxBuffer: 256 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    ...(cwd ? { cwd } : {}),
  };

  // Fast path (~39 ms on ASCII/EN Windows): query User Shell Folders via reg.exe first.
  // If any relevant value has non-ASCII / U+FFFD mojibake, is missing, or does not exist
  // on disk, fall back once to UTF-8 PowerShell and cache for KNOWN_FOLDER_CACHE_TTL_MS.
  let regFallbackData = null;
  let regNeedsUtf8Fallback = false;
  try {
    knownFoldersCacheStats.regQueries += 1;
    const regOut = execFn(
      'reg.exe',
      ['query', WINDOWS_USER_SHELL_FOLDERS_KEY],
      { ...execOpts, timeout: 2500, windowsHide: true },
    );
    const regParsed = parseUserShellFoldersOutputDetailed(regOut, env);
    regFallbackData = regParsed.data;
    regNeedsUtf8Fallback = regParsed.needsUtf8Fallback === true;
    if (isRegKnownFoldersCleanAndComplete(regParsed)) {
      return { ok: true, data: regParsed.data };
    }
  } catch {
    // Fall through to UTF-8 PowerShell query below.
  }

  try {
    knownFoldersCacheStats.psQueries += 1;
    const psOut = execFn(
      resolveWindowsPowerShellExe(env),
      ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', KNOWN_FOLDERS_POWERSHELL_SCRIPT],
      execOpts,
    );
    const parsed = parseKnownFoldersJsonOutput(psOut, env);
    if (hasAnyKnownFolderEntry(parsed)) return { ok: true, data: parsed };
  } catch {
    // Fall back to sanitized reg.exe data if available, without poisoning the 10-min cache.
  }

  if (regFallbackData) {
    // B15 P1-3: Never write degraded/OEM-corrupted regFallbackData into the 10-minute cache
    // when UTF-8 PowerShell fallback failed or timed out.
    return {
      ok: false,
      data: regFallbackData,
      ...(regNeedsUtf8Fallback ? { degradedUtf8Fallback: true } : {}),
    };
  }
  return { ok: false, data: { downloads: [], documents: [], desktop: [], pictures: [] } };
}

function dedupePathsList(items, platform = process.platform) {
  const seen = new Set();
  const out = [];
  for (const raw of items) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes('\0') || isUncOrDevicePath(trimmed) || hasNtfsAdsStream(trimmed)) continue;
    if (hasTrailingDotOrSpaceSegment(trimmed, platform)) continue;
    if (!isAbsoluteLocalPath(trimmed, platform) || hasTraversalSegment(trimmed)) continue;
    if (isSensitiveDirectoryPath(trimmed, { platform })) continue;
    const key = compareKey(trimmed, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/**
 * Read-only resolution of Windows KnownFolders (redirected Downloads, Documents,
 * Desktop, Pictures) via UTF-8 PowerShell registry + Shell KnownFolder query with
 * safe fallbacks and 0 third-party deps. Never flashes a console window (`windowsHide: true`).
 */
export function resolveWindowsKnownFolders({
  env = process.env,
  platform = process.platform,
  regQuery,
  psQuery,
  bypassCache = false,
  now,
  _execFileSync,
} = {}) {
  const downloads = [];
  const documents = [];
  const desktop = [];
  const pictures = [];

  if (platform === 'win32') {
    let regData = null;
    const hasCustomQuery = typeof psQuery === 'function' || typeof regQuery === 'function';
    const useCache = !bypassCache && !hasCustomQuery;
    const nowMs = typeof now === 'function' ? now() : Date.now();
    const cacheKey = useCache ? buildKnownFoldersCacheKey(env) : null;

    if (useCache) {
      const cached = knownFoldersCache.get(cacheKey);
      if (cached) {
        const age = nowMs - cached.at;
        if (age >= 0 && age < KNOWN_FOLDER_CACHE_TTL_MS) {
          knownFoldersCache.delete(cacheKey);
          knownFoldersCache.set(cacheKey, cached);
          knownFoldersCacheStats.hits += 1;
          regData = cached.value;
        } else {
          knownFoldersCache.delete(cacheKey);
        }
      }
    }

    if (regData) {
      // Resolved from normalized-env KnownFolders cache.
    } else if (hasCustomQuery) {
      let parsed = null;
      if (typeof psQuery === 'function') {
        try {
          parsed = parseKnownFoldersJsonOutput(psQuery(KNOWN_FOLDERS_POWERSHELL_SCRIPT), env);
        } catch {
          parsed = null;
        }
      }
      if (!hasAnyKnownFolderEntry(parsed) && typeof regQuery === 'function') {
        try {
          const raw = regQuery(WINDOWS_USER_SHELL_FOLDERS_KEY);
          parsed = (typeof raw === 'string' && raw.replace(/^\uFEFF/, '').trim().startsWith('{'))
            || (raw && typeof raw === 'object')
            ? parseKnownFoldersJsonOutput(raw, env)
            : parseUserShellFoldersOutput(raw, env);
        } catch {
          parsed = null;
        }
      }
      regData = parsed ?? { downloads: [], documents: [], desktop: [], pictures: [] };
    } else {
      if (useCache) knownFoldersCacheStats.misses += 1;
      const live = queryWindowsKnownFoldersLive(env, typeof _execFileSync === 'function' ? _execFileSync : execFileSync);
      regData = live.data;
      if (useCache && live.ok) {
        setKnownFoldersCacheEntry(cacheKey, regData, nowMs);
      }
    }
    downloads.push(...regData.downloads);
    documents.push(...regData.documents);
    desktop.push(...regData.desktop);
    pictures.push(...(regData.pictures ?? []));
  }

  const userProfile = readEnvCI(env, 'USERPROFILE');
  const home = readEnvCI(env, 'HOME');
  if (typeof userProfile === 'string' && userProfile.trim()) {
    const base = userProfile.trim();
    downloads.push(path.win32.join(base, 'Downloads'));
    documents.push(path.win32.join(base, 'Documents'));
    desktop.push(path.win32.join(base, 'Desktop'));
    pictures.push(path.win32.join(base, 'Pictures'));
  }
  if (typeof home === 'string' && home.trim()) {
    const base = home.trim();
    const impl = pathImplFor(base, platform);
    downloads.push(impl.join(base, 'Downloads'));
    documents.push(impl.join(base, 'Documents'));
    desktop.push(impl.join(base, 'Desktop'));
    pictures.push(impl.join(base, 'Pictures'));
  }
  try {
    const hd = os.homedir();
    if (hd) {
      const impl = pathImplFor(hd, platform);
      downloads.push(impl.join(hd, 'Downloads'));
      documents.push(impl.join(hd, 'Documents'));
      desktop.push(impl.join(hd, 'Desktop'));
      pictures.push(impl.join(hd, 'Pictures'));
    }
  } catch {}

  for (const envKey of ['WCU_BROWSER_DOWNLOADS', 'WCU_DOWNLOADS_DIR', 'WCU_DOWNLOAD_DIR']) {
    const val = readEnvCI(env, envKey);
    if (typeof val === 'string' && val.trim()) {
      for (const part of val.split('|')) {
        if (part.trim()) downloads.push(part.trim());
      }
    }
  }

  return {
    downloads: dedupePathsList(downloads, platform),
    documents: dedupePathsList(documents, platform),
    desktop: dedupePathsList(desktop, platform),
    pictures: dedupePathsList(pictures, platform),
  };
}
sharedKnownFoldersState.resolve = resolveWindowsKnownFolders;

/**
 * Resolve default artifact allowed roots, combining configured env roots,
 * Windows KnownFolder redirected Downloads (e.g. D:\Downloads), and optionally
 * controlled user desktop save directories (Documents / Desktop / Pictures).
 */
export function resolveDefaultArtifactAllowedRoots({
  env = process.env,
  platform = process.platform,
  includeDesktopSaveDirs = false,
  pluginDataDownloads,
  regQuery,
  psQuery,
  bypassCache = false,
  now,
} = {}) {
  const candidates = [];
  for (const envKey of ['WCU_ARTIFACT_ALLOWED_ROOTS', 'WCU_ALLOWED_UPLOAD_ROOTS', 'WCU_ALLOWED_FILE_ROOTS', 'WCU_BROWSER_DOWNLOADS', 'WCU_DOWNLOADS_DIR']) {
    const val = readEnvCI(env, envKey);
    if (typeof val === 'string' && val.trim()) {
      for (const part of val.split('|')) {
        if (part.trim()) candidates.push(part.trim());
      }
    }
  }
  if (typeof pluginDataDownloads === 'string' && pluginDataDownloads.trim()) {
    candidates.push(pluginDataDownloads.trim());
  }
  const known = resolveWindowsKnownFolders({ env, platform, regQuery, psQuery, bypassCache, now });
  candidates.push(...known.downloads);
  if (includeDesktopSaveDirs) {
    candidates.push(...known.documents, ...known.desktop, ...known.pictures);
  }
  return dedupePathsList(candidates, platform);
}

function isIsolatedSessionId(sid) {
  return typeof sid === 'string' && ISOLATED_SESSION_PREFIX_RE.test(sid);
}

function mintIsolatedSessionId(prefix = 'unscoped') {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

function isHardLinked(st) {
  if (!st || st.nlink === undefined || st.nlink === null) return false;
  const count = typeof st.nlink === 'bigint' ? st.nlink : BigInt(Math.trunc(Number(st.nlink) || 0));
  return count > 1n;
}

function normalizeMotwZoneId(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(num) || num < 0 || num > 4) return null;
  return num;
}

function mergeMotwZone(...zones) {
  let highest = null;
  for (const raw of zones) {
    const z = normalizeMotwZoneId(raw);
    if (z === null) continue;
    if (highest === null || z > highest) highest = z;
  }
  return highest;
}

function resolveEffectiveSourceLane(sourceLane, source) {
  if (sourceLane !== undefined) {
    if (typeof sourceLane !== 'string' || !SOURCE_LANE_SET.has(sourceLane)) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.INVALID_SOURCE_LANE,
        `sourceLane must be one of: ${ALL_SOURCE_LANES.join(', ')}.`,
      );
    }
    return sourceLane;
  }
  if (source !== undefined) {
    if (typeof source !== 'string' || !source.trim()) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.INVALID_SOURCE_LANE,
        `source must be one of: ${ALL_SOURCE_LANES.join(', ')}.`,
      );
    }
    const raw = source.trim();
    if (SOURCE_LANE_SET.has(raw)) return raw;
    const mapped = SOURCE_LANE_ALIASES[raw.toLowerCase()];
    if (mapped) return mapped;
    throw artifactError(
      ARTIFACT_ERROR_CODES.INVALID_SOURCE_LANE,
      `source must be one of: ${ALL_SOURCE_LANES.join(', ')}.`,
    );
  }
  return 'desktop_file';
}

function isCloudSyncedPath(filePath, env = process.env, platform = process.platform) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  if (CLOUD_SYNC_PATH_SEGMENT_RE.test(filePath)) return true;
  for (const key of ['OneDrive', 'OneDriveCommercial', 'OneDriveConsumer']) {
    const root = readEnvCI(env, key);
    if (typeof root === 'string' && root.trim()) {
      if (isStrictlyInsideDir(filePath, root.trim(), platform)) return true;
    }
  }
  return false;
}

function hasExplicitStatFileAttributes(stat) {
  if (!stat || typeof stat !== 'object') return false;
  const val = stat.fileAttributes ?? stat.win32Attributes ?? stat.attributes;
  return val !== undefined && val !== null;
}

function queryWin32FileAttributesNative(filePath, { env = process.env, execFn = execFileSync } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  let cwd;
  try { cwd = os.homedir(); } catch {}
  try {
    const out = execFn(
      resolveWindowsPowerShellExe(env),
      [
        '-NoProfile',
        '-NonInteractive',
        '-NoLogo',
        '-Command',
        '[int][System.IO.File]::GetAttributes($env:WCU_ATTR_PATH)',
      ],
      {
        encoding: 'utf8',
        timeout: 1500,
        maxBuffer: 4096,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        ...(cwd ? { cwd } : {}),
        env: { ...env, WCU_ATTR_PATH: filePath },
      },
    );
    const parsed = Number.parseInt(String(out ?? '').trim(), 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Inspect Windows file attributes without opening or reading file data to detect
 * unhydrated OneDrive / Cloud Files placeholders (`FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS`
 * = 0x00400000, `FILE_ATTRIBUTE_RECALL_ON_OPEN` = 0x00040000, `FILE_ATTRIBUTE_OFFLINE`
 * = 0x00001000) before hashing or reading can trigger a blocking cloud hydration hang.
 */
export function inspectCloudPlaceholderAttributes(filePath, {
  readFileAttributes,
  stat,
  platform = process.platform,
  env = process.env,
  forceNativeCheck = false,
  _execFileSync,
} = {}) {
  let rawAttr = null;
  let explicitHydrated = false;
  let source = 'none';

  const parseAttrInput = (val) => {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return { attrs: Math.trunc(val), hydrated: false };
    }
    if (typeof val === 'bigint' && val >= 0n) {
      return { attrs: Number(val), hydrated: false };
    }
    if (val && typeof val === 'object') {
      const hydrated = val.hydrated === true || val.isHydrated === true || val.locallyHydrated === true;
      const numeric = val.attributes ?? val.fileAttributes ?? val.win32Attributes ?? val.dwFileAttributes;
      if (typeof numeric === 'number' && Number.isFinite(numeric) && numeric >= 0) {
        return { attrs: Math.trunc(numeric), hydrated };
      }
      if (typeof numeric === 'bigint' && numeric >= 0n) {
        return { attrs: Number(numeric), hydrated };
      }
      let mask = 0;
      if (val.recallOnDataAccess === true) mask |= WIN32_FILE_ATTRIBUTE_FLAGS.RECALL_ON_DATA_ACCESS;
      if (val.recallOnOpen === true) mask |= WIN32_FILE_ATTRIBUTE_FLAGS.RECALL_ON_OPEN;
      if (val.offline === true) mask |= WIN32_FILE_ATTRIBUTE_FLAGS.OFFLINE;
      if (val.pinned === true) mask |= WIN32_FILE_ATTRIBUTE_FLAGS.PINNED;
      if (val.unpinned === true) mask |= WIN32_FILE_ATTRIBUTE_FLAGS.UNPINNED;
      if (val.reparsePoint === true) mask |= WIN32_FILE_ATTRIBUTE_FLAGS.REPARSE_POINT;
      if (mask > 0 || hydrated) return { attrs: mask, hydrated };
    }
    return null;
  };

  if (typeof readFileAttributes === 'function') {
    const parsed = parseAttrInput(readFileAttributes(filePath));
    if (parsed) {
      rawAttr = parsed.attrs;
      explicitHydrated = parsed.hydrated;
      source = 'hook';
    }
  }

  if (rawAttr === null && stat && typeof stat === 'object') {
    const statAttr = stat.fileAttributes ?? stat.win32Attributes ?? stat.attributes;
    const parsed = parseAttrInput(statAttr);
    if (parsed) {
      rawAttr = parsed.attrs;
      explicitHydrated = parsed.hydrated;
      source = 'stat';
    }
  }

  if (
    rawAttr === null
    && platform === 'win32'
    && (
      forceNativeCheck
      || typeof _execFileSync === 'function'
      || isCloudSyncedPath(filePath, env, platform)
    )
  ) {
    const nativeAttr = queryWin32FileAttributesNative(filePath, {
      env,
      execFn: typeof _execFileSync === 'function' ? _execFileSync : execFileSync,
    });
    if (nativeAttr !== null) {
      rawAttr = nativeAttr;
      source = 'win32_native';
    }
  }

  if (rawAttr === null) {
    return {
      isCloudPlaceholder: false,
      attributes: null,
      recallOnDataAccess: false,
      recallOnOpen: false,
      offline: false,
      pinned: false,
      unpinned: false,
      locallyHydrated: true,
      matchedFlags: [],
      source,
      guidance: null,
    };
  }

  const recallOnDataAccess = Boolean(rawAttr & WIN32_FILE_ATTRIBUTE_FLAGS.RECALL_ON_DATA_ACCESS);
  const recallOnOpen = Boolean(rawAttr & WIN32_FILE_ATTRIBUTE_FLAGS.RECALL_ON_OPEN);
  const offline = Boolean(rawAttr & WIN32_FILE_ATTRIBUTE_FLAGS.OFFLINE);
  const pinned = Boolean(rawAttr & WIN32_FILE_ATTRIBUTE_FLAGS.PINNED);
  const unpinned = Boolean(rawAttr & WIN32_FILE_ATTRIBUTE_FLAGS.UNPINNED);

  const matchedFlags = [];
  if (recallOnDataAccess) matchedFlags.push('FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS');
  if (recallOnOpen) matchedFlags.push('FILE_ATTRIBUTE_RECALL_ON_OPEN');
  if (offline) matchedFlags.push('FILE_ATTRIBUTE_OFFLINE');

  // Unhydrated cloud placeholders carry RECALL_ON_DATA_ACCESS (0x400000), RECALL_ON_OPEN (0x40000),
  // or OFFLINE (0x1000) without PINNED/local hydration.
  const isCloudPlaceholder = !explicitHydrated && (recallOnDataAccess || recallOnOpen || (offline && !pinned));
  const guidance = isCloudPlaceholder
    ? 'OneDrive/cloud placeholder is not locally hydrated; download or pin it locally (e.g., "Always keep on this device") before registering, resolving, or hashing.'
    : null;

  return {
    isCloudPlaceholder,
    attributes: rawAttr,
    recallOnDataAccess,
    recallOnOpen,
    offline,
    pinned,
    unpinned,
    locallyHydrated: !isCloudPlaceholder,
    matchedFlags,
    source,
    guidance,
  };
}

function assertNotCloudPlaceholder(filePath, stat, opts = {}) {
  const info = inspectCloudPlaceholderAttributes(filePath, { ...opts, stat });
  if (info.isCloudPlaceholder) {
    const flagsHex = `0x${info.attributes.toString(16).toUpperCase().padStart(8, '0')}`;
    const flagsList = info.matchedFlags.join('|') || flagsHex;
    const err = artifactError(
      ARTIFACT_ERROR_CODES.CLOUD_PLACEHOLDER,
      `File "${filePath}" is an unhydrated OneDrive/cloud placeholder (${flagsList}, attrs=${flagsHex}); ${info.guidance}`,
    );
    err.attributes = info.attributes;
    err.placeholderFlags = info.matchedFlags;
    err.recoveryHint = info.guidance;
    throw err;
  }
  return info;
}

function defaultFsOps() {
  const realpathFn = realpathSync.native ?? realpathSync;
  return {
    lstatSync: (p) => lstatSync(p, { bigint: true }),
    fstatSync: (fd) => fstatSync(fd, { bigint: true }),
    realpathSync: (p) => realpathFn(p),
    openSync,
    readSync,
    closeSync,
    readFileSync,
    renameSync,
  };
}

function computeFileDigest(realPath, identity, fsOps, { maxHashBytes = ARTIFACT_FULL_HASH_MAX_BYTES } = {}) {
  const size = identity.size;
  const limit = Number.isFinite(maxHashBytes) && maxHashBytes > 0 ? Math.trunc(maxHashBytes) : ARTIFACT_FULL_HASH_MAX_BYTES;
  if (size > limit) {
    throw artifactError(
      ARTIFACT_ERROR_CODES.FILE_TOO_LARGE,
      `File size (${size} bytes) exceeds maximum verified streaming hash limit (${limit} bytes).`,
    );
  }
  const hash = createHash('sha256');
  const fd = fsOps.openSync(realPath, 'r');
  try {
    if (typeof fsOps.fstatSync === 'function') {
      const fdStat = fsOps.fstatSync(fd);
      if (fdStat.isFile?.() !== true) {
        throw artifactError(ARTIFACT_ERROR_CODES.TOCTOU_CHANGED, 'File descriptor is no longer a regular file.');
      }
      if (isHardLinked(fdStat)) {
        throw artifactError(
          ARTIFACT_ERROR_CODES.HARDLINK_FORBIDDEN,
          'NTFS hard-linked files (nlink > 1) are forbidden to prevent directory boundary escape.',
        );
      }
      const fdIdentity = extractFileIdentity(fdStat);
      if (!sameFileIdentity(identity, fdIdentity)) {
        throw artifactError(ARTIFACT_ERROR_CODES.TOCTOU_CHANGED, 'File changed while opening for hashing.');
      }
    }

    const chunkSize = Math.min(Math.max(size, 1), HASH_READ_CHUNK_BYTES);
    const buf = Buffer.allocUnsafe(chunkSize);
    let offset = 0;
    while (offset < size) {
      const toRead = Math.min(buf.length, size - offset);
      const bytesRead = fsOps.readSync(fd, buf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      hash.update(buf.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (offset !== size) {
      throw artifactError(ARTIFACT_ERROR_CODES.TOCTOU_CHANGED, 'File truncated while hashing.');
    }
    return {
      sha256: hash.digest('hex'),
      hashMode: 'full',
      hashScope: ARTIFACT_HASH_SCOPES.FULL,
    };
  } finally {
    fsOps.closeSync(fd);
  }
}

function hashScopeForMode(hashMode, explicitScope) {
  if (explicitScope === ARTIFACT_HASH_SCOPES.FULL || explicitScope === ARTIFACT_HASH_SCOPES.SAMPLED_HEAD_TAIL_256K) {
    return explicitScope;
  }
  return hashMode === 'sampled'
    ? ARTIFACT_HASH_SCOPES.SAMPLED_HEAD_TAIL_256K
    : ARTIFACT_HASH_SCOPES.FULL;
}

// Note: Node.js native fs.Stats does NOT define `isReparsePoint` (always undefined
// on real OS Stats; retained only for injected mock fsOps). Real reparse-point
// detection MUST pair lstatSync with realpathSync.native drift checks below.
function isLinkOrReparse(st) {
  return Boolean(st && (st.isSymbolicLink?.() === true || st.isReparsePoint === true));
}

function verifyPathAndParentsNoReparse(candidatePath, matchedRawRoot, matchedRealRoot, fsOps, platform) {
  const impl = pathImplFor(candidatePath, platform);
  const resolvedCandidate = impl.resolve(candidatePath);
  const resolvedRawRoot = impl.resolve(matchedRawRoot);
  const resolvedRealRoot = impl.resolve(matchedRealRoot);
  const realRootKey = compareKey(resolvedRealRoot, platform);

  let anchorRoot = null;
  if (isStrictlyInsideDir(resolvedCandidate, resolvedRawRoot, platform)) {
    anchorRoot = resolvedRawRoot;
  } else if (isStrictlyInsideDir(resolvedCandidate, resolvedRealRoot, platform)) {
    anchorRoot = resolvedRealRoot;
  } else {
    // Candidate lexically lies outside the allowed root yet resolved inside it ->
    // necessarily traversed an external symlink/junction/reparse point.
    return false;
  }

  const anchorKey = compareKey(anchorRoot, platform);

  // 1. Check leaf itself via lstatSync + realpathSync.native comparison against expected real path.
  const relLeaf = impl.relative(anchorRoot, resolvedCandidate);
  if (!relLeaf || relLeaf === '.' || relLeaf === '..' || relLeaf.startsWith(`..${impl.sep}`) || impl.isAbsolute(relLeaf)) {
    return false;
  }
  const expectedRealLeaf = impl.resolve(resolvedRealRoot, relLeaf);
  let selfStat;
  try {
    selfStat = fsOps.lstatSync(resolvedCandidate);
  } catch {
    return false;
  }
  if (isLinkOrReparse(selfStat)) {
    return false;
  }
  let realSelf;
  try {
    realSelf = fsOps.realpathSync(resolvedCandidate);
  } catch {
    return false;
  }
  if (compareKey(realSelf, platform) !== compareKey(expectedRealLeaf, platform)) {
    return false;
  }
  if (!isStrictlyInsideDir(realSelf, resolvedRealRoot, platform)) {
    return false;
  }

  // 2. Walk every intermediate parent directory up to anchorRoot and compare
  // lstatSync + realpathSync.native against the expected non-redirected real directory.
  let current = impl.dirname(resolvedCandidate);
  const visited = new Set();

  while (current) {
    const curKey = compareKey(current, platform);
    if (visited.has(curKey)) break;
    visited.add(curKey);

    if (curKey === anchorKey || curKey === realRootKey) {
      let rootReal;
      try {
        rootReal = fsOps.realpathSync(current);
      } catch {
        return false;
      }
      return compareKey(rootReal, platform) === realRootKey;
    }

    let dirStat;
    try {
      dirStat = fsOps.lstatSync(current);
    } catch {
      return false;
    }
    if (isLinkOrReparse(dirStat)) {
      return false;
    }
    if (typeof dirStat.isDirectory === 'function' && !dirStat.isDirectory()) {
      return false;
    }

    let realCur;
    try {
      realCur = fsOps.realpathSync(current);
    } catch {
      return false;
    }
    const relCur = impl.relative(anchorRoot, current);
    if (relCur.startsWith(`..${impl.sep}`) || relCur === '..' || impl.isAbsolute(relCur)) {
      return false;
    }
    const expectedRealCur = relCur && relCur !== '.'
      ? impl.resolve(resolvedRealRoot, relCur)
      : resolvedRealRoot;
    const realCurKey = compareKey(realCur, platform);
    if (realCurKey !== compareKey(expectedRealCur, platform)) {
      return false;
    }
    if (realCurKey !== realRootKey && !isStrictlyInsideDir(realCur, resolvedRealRoot, platform)) {
      return false;
    }

    const parent = impl.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

function verifyStandalonePathNoReparse(normalizedPath, fsOps, platform) {
  const impl = pathImplFor(normalizedPath, platform);
  const resolved = impl.resolve(normalizedPath);
  let selfStat;
  try {
    selfStat = fsOps.lstatSync(resolved);
  } catch {
    return { ok: false, exists: false, stat: null, realPath: null };
  }
  if (isLinkOrReparse(selfStat)) {
    return { ok: false, exists: true, isLink: true, stat: selfStat, realPath: null };
  }
  let realSelf;
  try {
    realSelf = fsOps.realpathSync(resolved);
  } catch {
    return { ok: false, exists: true, isLink: true, stat: selfStat, realPath: null };
  }
  const parentDir = impl.dirname(resolved);
  let realParent;
  try {
    realParent = fsOps.realpathSync(parentDir);
  } catch {
    return { ok: false, exists: true, isLink: true, stat: selfStat, realPath: null };
  }
  const expectedSelf = impl.resolve(realParent, impl.basename(resolved));
  if (compareKey(realSelf, platform) !== compareKey(expectedSelf, platform)) {
    return { ok: false, exists: true, isLink: true, stat: selfStat, realPath: realSelf };
  }
  // Walk ancestor directories up to volume root to catch intermediate symlinks/junctions
  // while remaining tolerant of Windows 8.3 short-name parent segments.
  let cur = parentDir;
  const seenDirs = new Set();
  while (cur) {
    const curKey = compareKey(cur, platform);
    if (seenDirs.has(curKey)) break;
    seenDirs.add(curKey);
    const up = impl.dirname(cur);
    if (up === cur) break; // Reached filesystem root
    let dirStat;
    try {
      dirStat = fsOps.lstatSync(cur);
    } catch {
      return { ok: false, exists: true, isLink: true, stat: selfStat, realPath: null };
    }
    if (isLinkOrReparse(dirStat)) {
      return { ok: false, exists: true, isLink: true, stat: selfStat, realPath: null };
    }
    cur = up;
  }
  return { ok: true, exists: true, isLink: false, stat: selfStat, realPath: realSelf };
}

function sanitizeShortMetaString(raw, maxLen = 128) {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().replace(/[\x00-\x1f\x7f]+/g, '');
  return cleaned ? cleaned.slice(0, maxLen) : undefined;
}

function clonePublicRecord(entry) {
  const hashMode = entry.hashMode === 'sampled' ? 'sampled' : 'full';
  const version = Number.isInteger(entry.version) && entry.version >= 1 ? entry.version : 1;
  const motwZone = normalizeMotwZoneId(entry.motwZone);
  const tainted = Boolean(entry.tainted || (motwZone !== null && motwZone >= 3));
  const out = {
    id: entry.id,
    ref: `${ARTIFACT_REF_PREFIX}${entry.id}`,
    basename: entry.basename,
    path: entry.path,
    size: entry.size,
    sha256: entry.sha256,
    hashMode,
    hashScope: hashScopeForMode(hashMode, entry.hashScope),
    sourceLane: entry.sourceLane,
    origin: entry.origin,
    executableRisk: entry.executableRisk,
    motwZone,
    motwZoneId: motwZone,
    motwZoneName: motwZone !== null ? (MOTW_ZONE_NAMES[motwZone] ?? null) : null,
    tainted,
    sessionId: entry.sessionId,
    verifiedAt: entry.verifiedAt,
    version,
  };
  if (Number.isInteger(entry.seq) && entry.seq >= 1) out.seq = entry.seq;
  if (entry.parentArtifactId !== undefined) out.parentArtifactId = entry.parentArtifactId;
  if (entry.rootArtifactId !== undefined) out.rootArtifactId = entry.rootArtifactId;
  if (entry.previousSha256 !== undefined) out.previousSha256 = entry.previousSha256;
  if (entry.cdpGuid !== undefined) out.cdpGuid = entry.cdpGuid;
  if (entry.chromeDownloadId !== undefined) out.chromeDownloadId = entry.chromeDownloadId;
  if (entry.reverifiedAt !== undefined) out.reverifiedAt = entry.reverifiedAt;
  if (entry.reverifyCount !== undefined) out.reverifyCount = entry.reverifyCount;
  if (entry.batchId !== undefined) out.batchId = entry.batchId;
  if (entry.tabKey !== undefined) out.tabKey = entry.tabKey;
  if (entry.targetId !== undefined) out.targetId = entry.targetId;
  if (entry.producerStep !== undefined) out.producerStep = entry.producerStep;
  if (entry.label !== undefined) out.label = entry.label;
  return out;
}

export function sanitizePersistedEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.id !== 'string' || !ARTIFACT_ID_RE.test(raw.id)) return null;
  if (typeof raw.basename !== 'string' || !raw.basename) return null;
  if (typeof raw.path !== 'string' || !raw.path || raw.path.includes('\0') || hasNtfsAdsStream(raw.path)) return null;
  if (!Number.isFinite(raw.size) || raw.size < 0) return null;
  if (typeof raw.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(raw.sha256)) return null;
  if (!SOURCE_LANE_SET.has(raw.sourceLane)) return null;
  if (!Number.isFinite(raw.verifiedAt)) return null;

  const fi = raw.fileIdentity;
  if (!fi || typeof fi !== 'object') return null;
  if (typeof fi.dev !== 'string' || typeof fi.ino !== 'string') return null;
  if (!Number.isFinite(fi.size) || fi.size < 0 || !Number.isFinite(fi.mtimeMs)) return null;

  const motwZone = normalizeMotwZoneId(raw.motwZone ?? raw.motwZoneId);
  const hashMode = raw.hashMode === 'sampled' ? 'sampled' : 'full';
  const version = Number.isInteger(raw.version) && raw.version >= 1 ? raw.version : 1;
  // RT-10: Never allow persisted null sessionId entries to be shared across unscoped callers.
  const persistedSessionId = normalizeSessionId(raw.sessionId) ?? mintIsolatedSessionId('orphaned');

  const entry = {
    id: raw.id,
    basename: raw.basename,
    path: raw.path,
    size: Number(raw.size),
    sha256: raw.sha256,
    hashMode,
    hashScope: hashScopeForMode(hashMode, raw.hashScope),
    sourceLane: raw.sourceLane,
    origin: typeof raw.origin === 'string' && raw.origin ? raw.origin : null,
    executableRisk: Boolean(raw.executableRisk) || isExecutableRiskPath(raw.path),
    motwZone,
    tainted: Boolean(raw.tainted) || (motwZone !== null && motwZone >= 3),
    sessionId: persistedSessionId,
    verifiedAt: Math.trunc(Number(raw.verifiedAt)),
    version,
    fileIdentity: {
      dev: fi.dev,
      ino: fi.ino,
      size: Number(fi.size),
      mtimeMs: Number(fi.mtimeMs),
      ...(typeof fi.mtimeNs === 'string' ? { mtimeNs: fi.mtimeNs } : {}),
    },
  };
  if (Number.isInteger(raw.seq) && raw.seq >= 1) entry.seq = raw.seq;
  if (raw.allowedViaUserSaveDir === true) {
    entry.allowedViaUserSaveDir = true;
  }
  if (typeof raw.parentArtifactId === 'string' && ARTIFACT_ID_RE.test(raw.parentArtifactId.trim())) {
    entry.parentArtifactId = raw.parentArtifactId.trim();
  }
  if (typeof raw.rootArtifactId === 'string' && ARTIFACT_ID_RE.test(raw.rootArtifactId.trim())) {
    entry.rootArtifactId = raw.rootArtifactId.trim();
  }
  if (typeof raw.previousSha256 === 'string' && /^[0-9a-f]{64}$/.test(raw.previousSha256)) {
    entry.previousSha256 = raw.previousSha256;
  }
  if (typeof raw.cdpGuid === 'string' && raw.cdpGuid.trim()) {
    entry.cdpGuid = raw.cdpGuid.trim();
  }
  if (Number.isInteger(raw.chromeDownloadId) && raw.chromeDownloadId > 0) {
    entry.chromeDownloadId = raw.chromeDownloadId;
  }
  if (Number.isFinite(raw.reverifiedAt)) {
    entry.reverifiedAt = Math.trunc(Number(raw.reverifiedAt));
  }
  if (Number.isInteger(raw.reverifyCount) && raw.reverifyCount > 0) {
    entry.reverifyCount = raw.reverifyCount;
  }
  const cleanBatchId = sanitizeShortMetaString(raw.batchId, 96);
  if (cleanBatchId) entry.batchId = cleanBatchId;
  const cleanTabKey = sanitizeShortMetaString(raw.tabKey, 64);
  if (cleanTabKey) entry.tabKey = cleanTabKey;
  const cleanTargetId = sanitizeShortMetaString(raw.targetId, 128);
  if (cleanTargetId) entry.targetId = cleanTargetId;
  if (Number.isInteger(raw.producerStep) && raw.producerStep >= 0) {
    entry.producerStep = raw.producerStep;
  }
  const cleanLabel = sanitizeShortMetaString(raw.label, 96);
  if (cleanLabel) entry.label = cleanLabel;
  return entry;
}

/**
 * Capture a read-only, TOCTOU-safe disk signature of `filePath` for before/after
 * save verification (R3-02). Never follows symlinks/reparse points or NTFS hard links,
 * and never throws on missing files (returns `{ exists: false, ... }`).
 */
export function snapshotFileSignature(filePath, {
  allowedRoots,
  expectedRoot,
  maxHashBytes = ARTIFACT_FULL_HASH_MAX_BYTES,
  fsOps: customFsOps,
  platform = process.platform,
  env = process.env,
  readFileAttributes,
  forceNativeAttributeCheck = false,
} = {}) {
  const fsOps = { ...defaultFsOps(), ...(customFsOps && typeof customFsOps === 'object' ? customFsOps : {}) };
  const attrReader = typeof readFileAttributes === 'function'
    ? readFileAttributes
    : (typeof fsOps.readFileAttributes === 'function' ? fsOps.readFileAttributes : undefined);
  const empty = (extra = {}) => ({
    exists: false,
    isRegularFile: false,
    isLinkOrReparse: false,
    isHardLink: false,
    isCloudPlaceholder: false,
    path: null,
    basename: null,
    size: null,
    mtimeMs: null,
    sha256: null,
    hashMode: null,
    hashScope: null,
    executableRisk: false,
    fileIdentity: null,
    ...extra,
  });

  if (typeof filePath !== 'string' || !filePath.trim()) {
    return empty({ valid: false, errorCode: ARTIFACT_ERROR_CODES.INVALID_PATH });
  }
  if (hasTrailingDotOrSpaceSegment(filePath, platform)) {
    return empty({ valid: false, errorCode: ARTIFACT_ERROR_CODES.INVALID_PATH });
  }
  const trimmed = filePath.trim();
  if (trimmed.includes('\0') || isUncOrDevicePath(trimmed)) {
    return empty({ valid: false, errorCode: ARTIFACT_ERROR_CODES.INVALID_PATH });
  }
  if (hasNtfsAdsStream(trimmed)) {
    return empty({ valid: false, errorCode: ARTIFACT_ERROR_CODES.NTFS_ADS_FORBIDDEN });
  }
  if (!isAbsoluteLocalPath(trimmed, platform)) {
    return empty({ valid: false, errorCode: ARTIFACT_ERROR_CODES.INVALID_PATH });
  }
  if (hasTraversalSegment(trimmed)) {
    return empty({ valid: false, errorCode: ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS });
  }

  const impl = pathImplFor(trimmed, platform);
  const normalizedPath = impl.resolve(trimmed);

  // R2 P2-2: Inspect Win32 cloud placeholder attributes BEFORE lstatSync/realpathSync/openSync
  // so FILE_ATTRIBUTE_RECALL_ON_OPEN (0x00040000) files never trigger hydration before inspection.
  const preCloudCheck = inspectCloudPlaceholderAttributes(normalizedPath, {
    readFileAttributes: attrReader,
    platform,
    env,
    forceNativeCheck: forceNativeAttributeCheck,
  });
  if (preCloudCheck.isCloudPlaceholder) {
    return empty({
      exists: true,
      valid: false,
      isRegularFile: true,
      isCloudPlaceholder: true,
      path: normalizedPath,
      basename: impl.basename(normalizedPath),
      errorCode: ARTIFACT_ERROR_CODES.CLOUD_PLACEHOLDER,
      placeholderFlags: preCloudCheck.matchedFlags,
      guidance: preCloudCheck.guidance,
    });
  }

  let st1;
  try {
    st1 = fsOps.lstatSync(normalizedPath);
  } catch {
    return empty({ valid: true, path: normalizedPath, basename: impl.basename(normalizedPath) });
  }
  if (isLinkOrReparse(st1)) {
    return empty({
      exists: true,
      valid: false,
      isLinkOrReparse: true,
      path: normalizedPath,
      basename: impl.basename(normalizedPath),
      errorCode: ARTIFACT_ERROR_CODES.SYMLINK_FORBIDDEN,
    });
  }
  if (st1.isFile?.() !== true) {
    return empty({
      exists: true,
      valid: true,
      isRegularFile: false,
      path: normalizedPath,
      basename: impl.basename(normalizedPath),
      errorCode: ARTIFACT_ERROR_CODES.NOT_REGULAR_FILE,
    });
  }
  if (isHardLinked(st1)) {
    return empty({
      exists: true,
      valid: false,
      isRegularFile: true,
      isHardLink: true,
      path: normalizedPath,
      basename: impl.basename(normalizedPath),
      errorCode: ARTIFACT_ERROR_CODES.HARDLINK_FORBIDDEN,
    });
  }

  if (hasExplicitStatFileAttributes(st1)) {
    const statCloudCheck = inspectCloudPlaceholderAttributes(normalizedPath, {
      stat: st1,
      platform,
      env,
      forceNativeCheck: false,
    });
    if (statCloudCheck.isCloudPlaceholder) {
      return empty({
        exists: true,
        valid: false,
        isRegularFile: true,
        isCloudPlaceholder: true,
        path: normalizedPath,
        basename: impl.basename(normalizedPath),
        errorCode: ARTIFACT_ERROR_CODES.CLOUD_PLACEHOLDER,
        placeholderFlags: statCloudCheck.matchedFlags,
        guidance: statCloudCheck.guidance,
      });
    }
  }

  const standaloneCheck = verifyStandalonePathNoReparse(normalizedPath, fsOps, platform);
  if (!standaloneCheck.ok) {
    return empty({
      exists: true,
      valid: false,
      isLinkOrReparse: Boolean(standaloneCheck.isLink),
      path: normalizedPath,
      basename: impl.basename(normalizedPath),
      errorCode: ARTIFACT_ERROR_CODES.SYMLINK_FORBIDDEN,
    });
  }
  const realTarget = standaloneCheck.realPath;
  if (hasNtfsAdsStream(realTarget)) {
    return empty({
      exists: true,
      valid: false,
      path: normalizedPath,
      basename: impl.basename(normalizedPath),
      errorCode: ARTIFACT_ERROR_CODES.NTFS_ADS_FORBIDDEN,
    });
  }

  const rootSetsToEnforce = [];
  if (allowedRoots !== undefined) rootSetsToEnforce.push(allowedRoots);
  if (expectedRoot !== undefined) rootSetsToEnforce.push(expectedRoot);
  for (const rawSet of rootSetsToEnforce) {
    const normalizedRoots = normalizeRootsList(rawSet, platform);
    const resolvedRoots = [];
    for (const root of normalizedRoots) {
      if (!isAbsoluteLocalPath(root, platform) || hasTraversalSegment(root) || hasNtfsAdsStream(root)) continue;
      try {
        resolvedRoots.push({ rawRoot: root, realRoot: fsOps.realpathSync(root) });
      } catch {
        // Non-existent root.
      }
    }
    const matching = resolvedRoots.filter(({ realRoot }) => isStrictlyInsideDir(realTarget, realRoot, platform));
    if (!matching.length) {
      return empty({
        exists: true,
        valid: false,
        isRegularFile: true,
        path: realTarget,
        basename: impl.basename(realTarget),
        errorCode: ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS,
      });
    }
    const safeRoot = matching.find(({ rawRoot, realRoot }) =>
      verifyPathAndParentsNoReparse(normalizedPath, rawRoot, realRoot, fsOps, platform),
    );
    if (!safeRoot) {
      return empty({
        exists: true,
        valid: false,
        isLinkOrReparse: true,
        path: normalizedPath,
        basename: impl.basename(normalizedPath),
        errorCode: ARTIFACT_ERROR_CODES.SYMLINK_FORBIDDEN,
      });
    }
  }

  const identity1 = extractFileIdentity(st1);
  if (!identity1) {
    return empty({
      exists: true,
      valid: false,
      isRegularFile: true,
      path: realTarget,
      basename: impl.basename(realTarget),
      errorCode: ARTIFACT_ERROR_CODES.INVALID_PATH,
    });
  }

  try {
    const { sha256, hashMode, hashScope } = computeFileDigest(realTarget, identity1, fsOps, { maxHashBytes });
    const st2 = fsOps.lstatSync(realTarget);
    const identity2 = extractFileIdentity(st2);
    if (isHardLinked(st2)) {
      return empty({
        exists: true,
        valid: false,
        isRegularFile: true,
        isHardLink: true,
        path: realTarget,
        basename: impl.basename(realTarget),
        size: identity2?.size ?? identity1.size,
        mtimeMs: identity2?.mtimeMs ?? identity1.mtimeMs,
        errorCode: ARTIFACT_ERROR_CODES.HARDLINK_FORBIDDEN,
      });
    }
    if (isLinkOrReparse(st2) || st2.isFile?.() !== true || !sameFileIdentity(identity1, identity2)) {
      return empty({
        exists: true,
        valid: false,
        isRegularFile: true,
        path: realTarget,
        basename: impl.basename(realTarget),
        size: identity2?.size ?? identity1.size,
        mtimeMs: identity2?.mtimeMs ?? identity1.mtimeMs,
        errorCode: ARTIFACT_ERROR_CODES.TOCTOU_CHANGED,
      });
    }
    return {
      exists: true,
      valid: true,
      isRegularFile: true,
      isLinkOrReparse: false,
      isHardLink: false,
      path: realTarget,
      basename: impl.basename(realTarget),
      size: identity2.size,
      mtimeMs: identity2.mtimeMs,
      sha256,
      hashMode,
      hashScope,
      executableRisk: isExecutableRiskPath(normalizedPath) || isExecutableRiskPath(realTarget),
      fileIdentity: identity2,
    };
  } catch (err) {
    return empty({
      exists: true,
      valid: false,
      isRegularFile: true,
      isHardLink: err?.code === ARTIFACT_ERROR_CODES.HARDLINK_FORBIDDEN,
      path: realTarget,
      basename: impl.basename(realTarget),
      size: identity1.size,
      mtimeMs: identity1.mtimeMs,
      errorCode: err?.code || ARTIFACT_ERROR_CODES.TOCTOU_CHANGED,
    });
  }
}

const SNIPPET_MAX_DANGEROUS_CELLS = 64;
const SNIPPET_FORMULA_CELL_PREVIEW_CHARS = 120;
const SPREADSHEET_TARGET_APP_RE = /(?:^|[\\/\s_-])(?:excel|et|wps(?:\s*(?:spreadsheets|表格))?|wpsoffice|calc|scalc|soffice|libreoffice\s*calc|xlmain|numbers|google\s*sheets|sheets)(?:\.exe)?(?:$|[\\/\s_-])/i;
const SPREADSHEET_TARGET_FORMAT_RE = /^(?:spreadsheet|xlsx?|xlsm|ods|csv|tsv|table)$/i;
const SPREADSHEET_TARGET_ORIGIN_RE = /(?:sheets\.google\.com|docs\.google\.com\/spreadsheets|excel\.(?:office\.com|cloud\.microsoft|live\.com))/i;
const SNIPPET_VALID_FORMATS = new Set(['tsv', 'csv', 'text', 'plain', 'html', 'json', 'markdown', 'table']);
const SNIPPET_BROWSER_LANES = new Set(['browser_cdp', 'browser_extension', 'browser_bidi', 'browser_dom', 'browser', 'cdp', 'extension', 'bidi']);
const SNIPPET_LANE_ALIASES = Object.freeze({ cdp: 'browser_cdp', extension: 'browser_extension', bidi: 'browser_bidi', file: 'desktop_file', dialog: 'desktop_dialog', save_as: 'desktop_dialog', open_dialog: 'desktop_dialog' });
const SNIPPET_SENSITIVE_HEADER_RE = /^(?:user[_\s-]?)?(?:password|passwd|pwd|passcode|otp|totp|2fa(?:[_\s-]?code)?|verification[_\s-]?code|one[_\s-]?time[_\s-]?(?:code|password)|secret(?:[_\s-]?key)?|api[_\s-]?key|client[_\s-]?secret|access[_\s-]?token|refresh[_\s-]?token|private[_\s-]?key|cvv|cvc|pin|密码|登录密码|口令|验证码|动态码|动态口令|密钥)$/i;
const SNIPPET_SENSITIVE_KV_RE = /(?:^|[\r\n\t,; ])(?:password|passwd|pwd|passcode|secret(?:[_\s-]?key)?|api[_\s-]?key|access[_\s-]?token|refresh[_\s-]?token|client[_\s-]?secret|private[_\s-]?key|otp|totp|one[_\s-]?time[_\s-]?(?:code|password)|verification[_\s-]?code|auth[_\s-]?code|密码|登录密码|口令|验证码|动态码|动态口令|密钥)\s*[:=：]\s*\S+/i;
const SNIPPET_SENSITIVE_OTP_SENTENCE_RE = /(?:(?:your\s+)?(?:verification|security|login|otp|one[_\s-]?time)\s+code\s+(?:is|:)|(?:您的)?(?:验证码|动态码|动态口令)(?:为|是)?)\s*[:：]?\s*[A-Za-z0-9]{4,12}\b/i;
const SNIPPET_SENSITIVE_SECRET_TOKEN_RE = /(?:-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+|DSA\s+|PGP\s+)?PRIVATE\s+KEY-----|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9_]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bsk-(?:live|proj|ant-api03)-[A-Za-z0-9_-]{16,}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}\b|\bBearer\s+eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b)/;
const SNIPPET_SENSITIVE_HTML_PASSWORD_RE = /<input\b[^>]*\btype\s*=\s*["']?password["']?/i;
const SNIPPET_SENSITIVE_WINDOW_RE = /(?:1password|keepass|bitwarden|lastpass|dashlane|windows\s+security|windows\s*安全中心|credential(?:\s+manager|uibroker)|凭据管理器)/i;

function colIndexToExcelCol(colIndex) {
  let n = Math.max(0, Math.trunc(Number(colIndex) || 0));
  let label = '';
  do {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return label;
}

const HTML_NAMED_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00A0',
  tab: '\t',
  newline: '\n',
  equals: '=',
  plus: '+',
  minus: '-',
  commat: '@',
  colon: ':',
  semi: ';',
  num: '#',
});
const FORMULA_LEADING_WS_RE = /^([\t\r\n\v\f \u00A0\uFEFF]+)([=+\-@])/;
const FORMULA_EMBEDDED_LINE_RE = /[\r\n]+[\t\v\f \u00A0\uFEFF]*([=+\-@])/;
const BARE_CR_FORMULA_LOOKAHEAD_RE = /^[\t\r\v\f \u00A0\uFEFF]*[=+\-@]/;

function decodeHtmlEntities(raw) {
  if (typeof raw !== 'string' || !raw.includes('&')) return String(raw ?? '');
  return raw.replace(/&(?:#x([0-9a-fA-F]{1,6})|#(\d{1,7})|([a-zA-Z][a-zA-Z0-9]{1,15}));/g, (full, hex, dec, named) => {
    if (hex !== undefined) {
      const cp = Number.parseInt(hex, 16);
      if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10FFFF && !(cp >= 0xD800 && cp <= 0xDFFF)) {
        try { return String.fromCodePoint(cp); } catch { return full; }
      }
      return full;
    }
    if (dec !== undefined) {
      const cp = Number.parseInt(dec, 10);
      if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10FFFF && !(cp >= 0xD800 && cp <= 0xDFFF)) {
        try { return String.fromCodePoint(cp); } catch { return full; }
      }
      return full;
    }
    if (named !== undefined) {
      const mapped = HTML_NAMED_ENTITIES[named.toLowerCase()];
      if (mapped !== undefined) return mapped;
    }
    return full;
  });
}

function stripHtmlCellInnerTags(rawInner) {
  if (typeof rawInner !== 'string' || rawInner.length === 0) return '';
  const withoutComments = rawInner.replace(/<!--[\s\S]*?-->/g, '');
  const withBreaks = withoutComments
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|pre|blockquote)\s*>/gi, '\n');
  const stripped = withBreaks.replace(/<[^>]+>/g, '');
  return decodeHtmlEntities(stripped);
}

function stripHtmlTagsToText(html) {
  if (typeof html !== 'string' || html.length === 0) return '';
  const withoutComments = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  const withStructure = withoutComments
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:td|th)\s*>/gi, '\t')
    .replace(/<\/(?:tr|p|div|li|h[1-6]|section|article|header|footer|pre|blockquote|dt|dd|table)\s*>/gi, '\n')
    .replace(/<(?:tr|p|div|li|h[1-6]|pre|blockquote)\b[^>]*>/gi, '\n');
  const stripped = withStructure.replace(/<[^>]+>/g, '');
  return decodeHtmlEntities(stripped);
}

function extractHtmlTableRowsDetailed(html) {
  if (typeof html !== 'string' || html.length === 0) return [];
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  if (!/<t[dh]\b/i.test(cleaned)) return [];

  const tagRe = /<(\/?)(tr|td|th|table)\b[^>]*>/gi;
  const rows = [];
  let currentRow = [];
  let activeCell = null;

  const closeActiveCell = (endIdx) => {
    if (!activeCell) return;
    const rawInner = cleaned.slice(activeCell.contentStart, endIdx);
    currentRow.push({
      tag: activeCell.tag,
      text: stripHtmlCellInnerTags(rawInner),
    });
    activeCell = null;
  };

  const flushRow = () => {
    if (currentRow.length > 0) {
      rows.push(currentRow);
      currentRow = [];
    }
  };

  let m;
  while ((m = tagRe.exec(cleaned)) !== null) {
    const isClose = m[1] === '/';
    const tag = m[2].toLowerCase();
    const matchStart = m.index;
    const matchEnd = tagRe.lastIndex;

    if (tag === 'td' || tag === 'th') {
      if (!isClose) {
        closeActiveCell(matchStart);
        activeCell = { tag, contentStart: matchEnd };
      } else if (activeCell && activeCell.tag === tag) {
        closeActiveCell(matchStart);
      }
    } else if (tag === 'tr' || tag === 'table') {
      closeActiveCell(matchStart);
      flushRow();
    }
  }
  closeActiveCell(cleaned.length);
  flushRow();
  return rows;
}

function extractHtmlTableRows(html) {
  return extractHtmlTableRowsDetailed(html).map(row => row.map(cell => cell.text));
}

function hasUnquotedChar(rawText, targetChar) {
  let inQuotes = false;
  let fieldStart = true;
  for (let i = 0; i < rawText.length; i += 1) {
    const ch = rawText[i];
    if (inQuotes) {
      if (ch === '"') {
        if (rawText[i + 1] === '"') {
          i += 1;
        } else {
          inQuotes = false;
        }
      }
      continue;
    }
    if (fieldStart && ch === '"') {
      inQuotes = true;
      fieldStart = false;
      continue;
    }
    if (ch === targetChar) return true;
    if (ch === '\n' || ch === '\r' || ch === '\t' || ch === ',') {
      fieldStart = true;
    } else {
      fieldStart = false;
    }
  }
  return false;
}

function shouldParseAsCsv(rawText, format = null) {
  if (typeof rawText !== 'string' || rawText.length === 0) return false;
  const fmt = typeof format === 'string' ? format.trim().toLowerCase() : '';
  if (fmt === 'csv') return true;
  if (!rawText.includes(',')) return false;
  if (!rawText.includes('\t')) return hasUnquotedChar(rawText, ',');
  return !hasUnquotedChar(rawText, '\t') && hasUnquotedChar(rawText, ',');
}

function parseDelimitedRows(rawText, delimiter = '\t') {
  if (typeof rawText !== 'string' || rawText.length === 0) return [];
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let fieldStart = true;

  for (let i = 0; i < rawText.length; i += 1) {
    const ch = rawText[i];
    if (inQuotes) {
      if (ch === '"') {
        if (rawText[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (fieldStart && ch === '"') {
      inQuotes = true;
      fieldStart = false;
      continue;
    }
    if (ch === delimiter) {
      row.push(field);
      field = '';
      fieldStart = true;
      continue;
    }
    if (ch === '\r' && rawText[i + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      fieldStart = true;
      i += 1;
      continue;
    }
    if (ch === '\r') {
      // Preserve a leading bare \r immediately preceding a formula sigil at the start of a cell
      // (e.g. "CrPrefix\t\r=1+1" -> prefix "\r="), while splitting classic bare-\r rows
      // (e.g. "Alice\r=cmd|calc!A0" or "Name,Formula\rAlice,=1+1") into distinct rows.
      if (
        (fieldStart || /^[\t\r\v\f \u00A0\uFEFF]+$/.test(field)) &&
        BARE_CR_FORMULA_LOOKAHEAD_RE.test(rawText.slice(i))
      ) {
        field += ch;
        fieldStart = false;
        continue;
      }
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      fieldStart = true;
      continue;
    }
    if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      fieldStart = true;
      continue;
    }
    field += ch;
    fieldStart = false;
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  // Drop a single trailing empty line produced by a terminal newline.
  if (rows.length > 1) {
    const last = rows[rows.length - 1];
    if (last.length === 1 && last[0] === '') {
      rows.pop();
    }
  }
  return rows;
}

function parseTsvRows(rawText) {
  return parseDelimitedRows(rawText, '\t');
}

function parseTabularRows(rawText, { format = null } = {}) {
  if (typeof rawText !== 'string' || rawText.length === 0) return [];
  const delimiter = shouldParseAsCsv(rawText, format) ? ',' : '\t';
  return parseDelimitedRows(rawText, delimiter);
}

function serializeRowsToTsv(headers, rows) {
  const escapeCell = (val) => {
    const str = val === null || val === undefined ? '' : String(val);
    if (str.includes('\t') || str.includes('\n') || str.includes('\r') || str.includes('"')) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };
  const allRows = [];
  if (Array.isArray(headers) && headers.length > 0) {
    allRows.push(headers);
  }
  if (Array.isArray(rows) && rows.length > 0) {
    for (const r of rows) {
      allRows.push(Array.isArray(r) ? r : [r]);
    }
  }
  return allRows.map(r => r.map(escapeCell).join('\t')).join('\n');
}

function classifyFormulaInjectionPrefix(cellValue) {
  if (cellValue === null || cellValue === undefined) return null;
  const str = String(cellValue);
  if (!str) return null;

  const tabOrCrDirect = /^([\t\r])([=+\-@])/.exec(str);
  if (tabOrCrDirect) {
    return `${tabOrCrDirect[1]}${tabOrCrDirect[2]}`;
  }

  const direct = /^([=+\-@])/.exec(str);
  if (direct) {
    return direct[1];
  }

  const leadingWs = FORMULA_LEADING_WS_RE.exec(str);
  if (leadingWs) {
    const ws = leadingWs[1];
    const sigil = leadingWs[2];
    if (ws.includes('\t')) return `\t${sigil}`;
    if (ws.includes('\r')) return `\r${sigil}`;
    return sigil;
  }

  // Catch formula sigils following an embedded \r or \n line break inside a cell
  // (e.g. 'Alice\r=cmd|calc!A0' or multiline cell 'Note\n=1+1').
  const embedded = FORMULA_EMBEDDED_LINE_RE.exec(str);
  if (embedded) {
    const matchStr = embedded[0];
    const sigil = embedded[1];
    if (matchStr.includes('\r') && !matchStr.includes('\n')) {
      return `\r${sigil}`;
    }
    return sigil;
  }

  return null;
}

/**
 * Detect spreadsheet formula / DDE injection payloads in TSV/CSV strings, 2D row arrays,
 * or HTML table snippets. Flags cells starting with `=`, `+`, `-`, `@`, `\t=`, `\r=`
 * (including leading whitespace/BOM/vertical-tab/NBSP `[\t\r\n\v\f \u00A0\uFEFF]+` or
 * formula sigils after bare `\r` / embedded line breaks) so callers can gate or escape
 * safely before pasting into Excel / WPS Spreadsheets / LibreOffice Calc.
 */
export function detectSpreadsheetFormulaInjection(tsvOrRows, options = {}) {
  const optFormat = typeof options?.format === 'string' ? options.format : null;
  const optHtml = typeof options?.html === 'string' && options.html.length > 0 ? options.html : null;

  let matrix = [];
  let htmlMatrix = [];
  let htmlStr = optHtml;
  let effectiveFormat = optFormat;
  let sourceText = '';

  if (typeof tsvOrRows === 'string') {
    if (optFormat === 'html' || /<t[dh]\b/i.test(tsvOrRows)) {
      htmlStr = tsvOrRows;
    } else {
      sourceText = tsvOrRows;
      matrix = parseTabularRows(tsvOrRows, { format: effectiveFormat });
    }
  } else if (Array.isArray(tsvOrRows)) {
    if (tsvOrRows.length > 0 && !Array.isArray(tsvOrRows[0])) {
      matrix = [tsvOrRows];
    } else {
      matrix = tsvOrRows.map(r => (Array.isArray(r) ? r : [r]));
    }
  } else if (tsvOrRows && typeof tsvOrRows === 'object') {
    if (typeof tsvOrRows.format === 'string' && tsvOrRows.format.trim()) {
      effectiveFormat = tsvOrRows.format.trim().toLowerCase();
    }
    if (typeof tsvOrRows.html === 'string' && tsvOrRows.html.length > 0) {
      htmlStr = tsvOrRows.html;
    }
    if (typeof tsvOrRows.text === 'string' && tsvOrRows.text.length > 0) {
      sourceText = tsvOrRows.text;
    }
    if (Array.isArray(tsvOrRows.rows) && tsvOrRows.rows.length > 0) {
      const hdr = Array.isArray(tsvOrRows.headers) && tsvOrRows.headers.length > 0 ? [tsvOrRows.headers] : [];
      matrix = [...hdr, ...tsvOrRows.rows.map(r => (Array.isArray(r) ? r : [r]))];
      // If rows came from a single-column plain-text parse but raw text is actually comma-delimited
      // without tabs (e.g. format:'text' carrying CSV), also re-parse via RFC-4180 CSV splitting.
      let maxRowCols = 0;
      for (const r of matrix) {
        if (Array.isArray(r) && r.length > maxRowCols) maxRowCols = r.length;
      }
      if (maxRowCols <= 1 && sourceText && shouldParseAsCsv(sourceText, effectiveFormat)) {
        matrix = parseDelimitedRows(sourceText, ',');
      }
    } else if (typeof tsvOrRows.tsv === 'string' && tsvOrRows.tsv.length > 0) {
      matrix = parseTabularRows(tsvOrRows.tsv, { format: effectiveFormat });
    } else if (sourceText) {
      matrix = parseTabularRows(sourceText, { format: effectiveFormat });
    }
  }

  if (htmlStr) {
    const extractedCells = extractHtmlTableRows(htmlStr);
    if (extractedCells.length > 0) {
      htmlMatrix = extractedCells;
    } else {
      const plainFromHtml = stripHtmlTagsToText(htmlStr);
      if (plainFromHtml.trim() && (matrix.length === 0 || plainFromHtml.trim() !== sourceText.trim())) {
        htmlMatrix = parseTabularRows(plainFromHtml, { format: effectiveFormat });
      }
    }
  }

  const dangerousCells = [];
  let dangerousCount = 0;
  let totalCols = 0;

  const scanMatrix = (mat, sourceTag = null) => {
    for (let r = 0; r < mat.length; r += 1) {
      const row = Array.isArray(mat[r]) ? mat[r] : [mat[r]];
      if (row.length > totalCols) totalCols = row.length;
      for (let c = 0; c < row.length; c += 1) {
        const cellStr = row[c] === null || row[c] === undefined ? '' : String(row[c]);
        const prefix = classifyFormulaInjectionPrefix(cellStr);
        if (!prefix) continue;
        dangerousCount += 1;
        if (dangerousCells.length < SNIPPET_MAX_DANGEROUS_CELLS) {
          const previewValue = cellStr.length > SNIPPET_FORMULA_CELL_PREVIEW_CHARS
            ? `${cellStr.slice(0, SNIPPET_FORMULA_CELL_PREVIEW_CHARS - 1)}…`
            : cellStr;
          dangerousCells.push({
            row: r,
            col: c,
            cellRef: `${colIndexToExcelCol(c)}${r + 1}`,
            prefix,
            value: previewValue,
            ...(sourceTag ? { source: sourceTag } : {}),
          });
        }
      }
    }
  };

  scanMatrix(matrix);
  if (htmlMatrix.length > 0) {
    scanMatrix(htmlMatrix, 'html');
  }

  return {
    formulaInjectionRisk: dangerousCount > 0,
    safe: dangerousCount === 0,
    dangerousCells,
    dangerousCount,
    totalRows: matrix.length > 0 ? matrix.length : htmlMatrix.length,
    totalCols,
    truncated: dangerousCount > dangerousCells.length,
    escapeHint: dangerousCount > 0
      ? "Prefix formula-triggering cells with a leading apostrophe (') or confirm before pasting into a spreadsheet."
      : null,
  };
}

function hasSensitiveTableHeaders(tableRows, explicitHeaders = []) {
  const cleanHeader = h => String(h ?? '').replace(/^\uFEFF+/, '').trim();
  const candidateHeaders = Array.isArray(explicitHeaders) && explicitHeaders.length > 0
    ? explicitHeaders.map(cleanHeader)
    : (Array.isArray(tableRows) && tableRows.length > 1 && Array.isArray(tableRows[0])
        ? tableRows[0].map(cleanHeader)
        : []);
  const dataRowCount = Array.isArray(explicitHeaders) && explicitHeaders.length > 0
    ? (Array.isArray(tableRows) ? tableRows.length : 0)
    : (Array.isArray(tableRows) && tableRows.length > 1 ? tableRows.length - 1 : 0);

  if (candidateHeaders.length > 0 && dataRowCount > 0) {
    for (const h of candidateHeaders) {
      if (h && SNIPPET_SENSITIVE_HEADER_RE.test(h)) {
        return true;
      }
    }
  }
  if (Array.isArray(tableRows)) {
    for (const row of tableRows) {
      if (!Array.isArray(row) || row.length < 2) continue;
      const keyText = cleanHeader(row[0]);
      const valText = String(row[1] ?? '').trim();
      if (keyText && valText && SNIPPET_SENSITIVE_HEADER_RE.test(keyText)) {
        return true;
      }
    }
  }
  return false;
}

function hasSensitiveHtmlTableRows(detailedHtmlRows) {
  if (!Array.isArray(detailedHtmlRows) || detailedHtmlRows.length === 0) return false;
  const plainRows = detailedHtmlRows.map(r => r.map(c => c.text));
  if (hasSensitiveTableHeaders(plainRows)) return true;

  // Also catch vertical 2-column HTML tables (e.g. <tr><th>Password</th><td>hunter2</td></tr>
  // or <tr><td>OTP</td><td>482910</td></tr>) while skipping header-only <th>/<th> rows.
  for (const row of detailedHtmlRows) {
    if (row.length < 2) continue;
    const keyCell = row[0];
    const valCell = row[1];
    const keyText = String(keyCell?.text ?? '').replace(/^\uFEFF+/, '').trim();
    const valText = String(valCell?.text ?? '').trim();
    if (!keyText || !valText) continue;
    if (!SNIPPET_SENSITIVE_HEADER_RE.test(keyText)) continue;
    if (keyCell.tag === 'th' && valCell.tag === 'th') continue;
    return true;
  }
  return false;
}

function detectSensitiveSnippetPayload({ sensitive, text, html, rows, headers, windowTitle, appName }) {
  if (sensitive === true) {
    return { sensitive: true, reason: 'explicit_sensitive_flag' };
  }
  const textStr = typeof text === 'string' ? text : '';
  const htmlStr = typeof html === 'string' ? html : '';
  const titleStr = typeof windowTitle === 'string' ? windowTitle : '';
  const appStr = typeof appName === 'string' ? appName : '';
  const hasPayload = Boolean(textStr.trim() || htmlStr.trim() || (Array.isArray(rows) && rows.length > 0));

  const htmlPlainText = htmlStr ? stripHtmlTagsToText(htmlStr) : '';
  const detailedHtmlRows = htmlStr ? extractHtmlTableRowsDetailed(htmlStr) : [];
  const htmlCellsText = detailedHtmlRows.length > 0
    ? detailedHtmlRows.map(r => r.map(c => c.text).join('\t')).join('\n')
    : '';

  if (htmlStr && SNIPPET_SENSITIVE_HTML_PASSWORD_RE.test(htmlStr)) {
    return { sensitive: true, reason: 'html_password_input' };
  }
  if (
    (textStr && SNIPPET_SENSITIVE_SECRET_TOKEN_RE.test(textStr)) ||
    (htmlStr && SNIPPET_SENSITIVE_SECRET_TOKEN_RE.test(htmlStr)) ||
    (htmlPlainText && SNIPPET_SENSITIVE_SECRET_TOKEN_RE.test(htmlPlainText)) ||
    (htmlCellsText && SNIPPET_SENSITIVE_SECRET_TOKEN_RE.test(htmlCellsText))
  ) {
    return { sensitive: true, reason: 'secret_credential_pattern' };
  }
  if (
    (textStr && (SNIPPET_SENSITIVE_KV_RE.test(textStr) || SNIPPET_SENSITIVE_OTP_SENTENCE_RE.test(textStr))) ||
    (htmlPlainText && (SNIPPET_SENSITIVE_KV_RE.test(htmlPlainText) || SNIPPET_SENSITIVE_OTP_SENTENCE_RE.test(htmlPlainText))) ||
    (htmlCellsText && (SNIPPET_SENSITIVE_KV_RE.test(htmlCellsText) || SNIPPET_SENSITIVE_OTP_SENTENCE_RE.test(htmlCellsText)))
  ) {
    return { sensitive: true, reason: 'password_or_otp_content' };
  }
  if (hasPayload && ((titleStr && SNIPPET_SENSITIVE_WINDOW_RE.test(titleStr)) || (appStr && SNIPPET_SENSITIVE_WINDOW_RE.test(appStr)))) {
    return { sensitive: true, reason: 'sensitive_window_context' };
  }

  if (hasSensitiveTableHeaders(rows, headers)) {
    return { sensitive: true, reason: 'sensitive_column_header' };
  }
  if (textStr && shouldParseAsCsv(textStr)) {
    const csvRows = parseDelimitedRows(textStr, ',');
    if (hasSensitiveTableHeaders(csvRows, headers)) {
      return { sensitive: true, reason: 'sensitive_column_header' };
    }
  }
  if (hasSensitiveHtmlTableRows(detailedHtmlRows)) {
    return { sensitive: true, reason: 'sensitive_html_table' };
  }

  return { sensitive: false, reason: null };
}

function isSpreadsheetTarget(targetApp, targetFormat, targetOrigin) {
  const app = typeof targetApp === 'string' ? targetApp.trim() : '';
  const fmt = typeof targetFormat === 'string' ? targetFormat.trim() : '';
  const orig = typeof targetOrigin === 'string' ? targetOrigin.trim() : '';
  if (app && SPREADSHEET_TARGET_APP_RE.test(app)) return true;
  if (fmt && SPREADSHEET_TARGET_FORMAT_RE.test(fmt)) return true;
  if (orig && SPREADSHEET_TARGET_ORIGIN_RE.test(orig)) return true;
  return false;
}

function isBrowserSourceLane(sourceLane) {
  if (typeof sourceLane !== 'string') return false;
  return SNIPPET_BROWSER_LANES.has(sourceLane.trim().toLowerCase());
}

function isDesktopSourceLane(sourceLane) {
  if (typeof sourceLane !== 'string') return false;
  const lower = sourceLane.trim().toLowerCase();
  return lower === 'desktop' || lower.startsWith('desktop_') || lower.startsWith('desktop:');
}

function normalizeSnippetSourceLane(sourceLane) {
  if (typeof sourceLane !== 'string') return null;
  const raw = sourceLane.trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower === 'desktop' || /^desktop[_:][a-z0-9_-]{1,55}$/.test(lower)) return lower;
  if (SOURCE_LANE_SET.has(raw)) return raw;
  return SNIPPET_LANE_ALIASES[lower] ?? sanitizeShortMetaString(raw, 64) ?? null;
}

function buildCompactSnippetPreview(headers, dataRows) {
  const previewRows = dataRows.slice(0, SNIPPET_PREVIEW_MAX_ROWS).map(r => r.map(c => String(c ?? '')));
  const cleanCellForPreview = (cell) => String(cell ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  const lines = [];
  if (headers.length > 0) {
    lines.push(headers.map(cleanCellForPreview).join('\t'));
  }
  for (const r of previewRows) {
    lines.push(r.map(cleanCellForPreview).join('\t'));
  }
  const rawPreview = lines.join('\n');
  let preview = rawPreview;
  let charTruncated = false;
  if (preview.length > SNIPPET_PREVIEW_MAX_CHARS) {
    preview = `${preview.slice(0, SNIPPET_PREVIEW_MAX_CHARS - 1)}…`;
    charTruncated = true;
  }
  return {
    preview,
    previewRows,
    previewRowCount: previewRows.length,
    previewTruncated: dataRows.length > SNIPPET_PREVIEW_MAX_ROWS || charTruncated,
  };
}

/**
 * Create a disk-verified cross-lane artifact bridge backed by atomic JSON
 * metadata persistence at `path.join(controlDir, 'artifacts.json')`.
 */
export function createArtifactBridge({
  controlDir,
  allowedRoots,
  includeKnownFolderDownloads = false,
  includeDesktopSaveDirs = false,
  maxEntries = DEFAULT_MAX_ENTRIES,
  maxHashBytes = ARTIFACT_FULL_HASH_MAX_BYTES,
  maxSnippetsPerSession = SNIPPET_DEFAULT_MAX_PER_SESSION,
  maxSnippetBytes = SNIPPET_MAX_BYTES,
  requireSessionId = false,
  now = Date.now,
  env = process.env,
  regQuery,
  psQuery,
  fsOps: customFsOps,
  platform = process.platform,
  motwChecker,
  readFileAttributes,
  forceNativeAttributeCheck = false,
} = {}) {
  const fsOps = { ...defaultFsOps(), ...(customFsOps && typeof customFsOps === 'object' ? customFsOps : {}) };
  const bridgeReadFileAttributes = typeof readFileAttributes === 'function'
    ? readFileAttributes
    : (typeof fsOps.readFileAttributes === 'function' ? fsOps.readFileAttributes : undefined);
  const clock = typeof now === 'function' ? now : Date.now;
  const capacity = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_MAX_ENTRIES;
  const hashCeiling = Number.isFinite(maxHashBytes) && maxHashBytes > 0
    ? Math.trunc(maxHashBytes)
    : ARTIFACT_FULL_HASH_MAX_BYTES;
  const explicitRootsProvided = allowedRoots !== undefined;
  const initialRoots = explicitRootsProvided
    ? normalizeRootsList(allowedRoots, platform)
    : resolveDefaultArtifactAllowedRoots({
        env,
        platform,
        includeDesktopSaveDirs,
        regQuery,
        psQuery,
      });
  const extraDownloadRoots = explicitRootsProvided && includeKnownFolderDownloads
    ? resolveWindowsKnownFolders({ env, platform, regQuery, psQuery }).downloads
    : [];
  const defaultRoots = dedupePathsList([...initialRoots, ...extraDownloadRoots], platform);
  const ledgerFile = typeof controlDir === 'string' && controlDir.trim()
    ? path.join(controlDir.trim(), 'artifacts.json')
    : null;

  let entries = [];
  let seqCounter = 0;
  const removedIds = new Set();
  const maxRemovedIds = Math.max(ARTIFACT_MAX_REMOVED_IDS, capacity * 4);
  const snippetCapPerSession = Number.isInteger(maxSnippetsPerSession) && maxSnippetsPerSession > 0
    ? maxSnippetsPerSession
    : SNIPPET_DEFAULT_MAX_PER_SESSION;
  const snippetByteCap = Number.isFinite(maxSnippetBytes) && maxSnippetBytes > 0
    ? Math.min(Math.trunc(maxSnippetBytes), SNIPPET_MAX_BYTES)
    : SNIPPET_MAX_BYTES;
  const snippetsBySession = new Map(); // sessionId -> Map<snippetId, internalSnippetEntry>
  const snippetOwnerById = new Map(); // snippetId -> sessionId

  function markRemovedId(id) {
    if (!id) return;
    if (removedIds.has(id)) {
      removedIds.delete(id);
    }
    removedIds.add(id);
    while (removedIds.size > maxRemovedIds) {
      const oldest = removedIds.values().next().value;
      if (oldest === undefined) break;
      removedIds.delete(oldest);
    }
  }

  function getUserSaveDirRoots() {
    const known = resolveWindowsKnownFolders({ env, platform, regQuery, psQuery });
    return dedupePathsList([...known.documents, ...known.desktop, ...known.pictures], platform);
  }

  function readLedgerEntriesFromDisk() {
    if (!ledgerFile) return null;
    try {
      const ledgerCheck = verifyStandalonePathNoReparse(ledgerFile, defaultFsOps(), platform);
      if (!ledgerCheck.ok || !ledgerCheck.stat || !ledgerCheck.stat.isFile() || Number(ledgerCheck.stat.size) > LEDGER_MAX_BYTES) return null;
      const parsed = JSON.parse(readFileSync(ledgerFile, 'utf8'));
      if (!parsed || parsed.version !== LEDGER_VERSION || !Array.isArray(parsed.entries)) return null;
      const valid = [];
      const seenIds = new Set();
      for (const raw of parsed.entries) {
        const clean = sanitizePersistedEntry(raw);
        if (!clean || seenIds.has(clean.id)) continue;
        seenIds.add(clean.id);
        valid.push(clean);
      }
      return valid;
    } catch {
      return null;
    }
  }

  function loadLedger() {
    if (!ledgerFile) return;
    const diskEntries = readLedgerEntriesFromDisk();
    if (!diskEntries) {
      entries = [];
      return;
    }
    entries = diskEntries.slice(-capacity);
    for (const item of entries) {
      if (Number.isInteger(item.seq) && item.seq > seqCounter) {
        seqCounter = item.seq;
      }
    }
  }

  function persistLedger({ mergeDisk = true } = {}) {
    if (!ledgerFile) return;
    let toPersist = entries;
    if (mergeDisk) {
      const diskEntries = readLedgerEntriesFromDisk();
      if (Array.isArray(diskEntries) && diskEntries.length) {
        const memById = new Map(entries.map(item => [item.id, item]));
        const merged = [];
        const seen = new Set();
        for (const diskItem of diskEntries) {
          if (removedIds.has(diskItem.id)) continue;
          const latest = memById.get(diskItem.id) ?? diskItem;
          if (!seen.has(latest.id)) {
            seen.add(latest.id);
            merged.push(latest);
          }
        }
        for (const memItem of entries) {
          if (!seen.has(memItem.id)) {
            seen.add(memItem.id);
            merged.push(memItem);
          }
        }
        entries = merged.slice(-capacity);
        toPersist = entries;
      }
    }
    atomicJson(ledgerFile, {
      version: LEDGER_VERSION,
      updatedAt: Math.trunc(Number(clock())),
      entries: toPersist,
    });
  }

  function resolveAllowedRealRoots(overrideRoots, { allowUserSaveDirs = false } = {}) {
    const baseRoots = overrideRoots !== undefined ? normalizeRootsList(overrideRoots, platform) : defaultRoots;
    const rawRoots = allowUserSaveDirs || (overrideRoots === undefined && includeDesktopSaveDirs)
      ? dedupePathsList([...baseRoots, ...getUserSaveDirRoots()], platform)
      : baseRoots;
    const resolvedRoots = [];
    const seenReal = new Set();
    for (const root of rawRoots) {
      if (!isAbsoluteLocalPath(root, platform) || hasTraversalSegment(root) || hasNtfsAdsStream(root)) {
        continue;
      }
      try {
        const realRoot = fsOps.realpathSync(root);
        const key = `${compareKey(root, platform)}|${compareKey(realRoot, platform)}`;
        if (seenReal.has(key)) continue;
        seenReal.add(key);
        resolvedRoots.push({ rawRoot: root, realRoot });
      } catch {
        // Non-existent root cannot validate any real disk file.
      }
    }
    return resolvedRoots;
  }

  function generateArtifactId() {
    const existing = new Set(entries.map(e => e.id));
    for (let attempt = 0; attempt < 32; attempt++) {
      const candidate = `art_${randomBytes(4).toString('hex')}`;
      if (!existing.has(candidate)) return candidate;
    }
    throw artifactError(ARTIFACT_ERROR_CODES.INVALID_REF, 'Failed to allocate unique artifact id.');
  }

  function parseArtifactIdInput(idOrRef, label = 'Artifact id') {
    if (typeof idOrRef !== 'string' || !idOrRef.trim()) {
      throw artifactError(ARTIFACT_ERROR_CODES.INVALID_REF, `${label} must be a non-empty string.`);
    }
    const rawTrimmed = idOrRef.trim();
    if (rawTrimmed.startsWith(ARTIFACT_REF_PREFIX)) {
      const m = ARTIFACT_REF_RE.exec(rawTrimmed);
      if (!m) {
        throw artifactError(ARTIFACT_ERROR_CODES.INVALID_REF, 'Malformed artifact reference; expected "$artifact:art_<8hex>".');
      }
      return m[1];
    }
    if (!ARTIFACT_ID_RE.test(rawTrimmed)) {
      throw artifactError(ARTIFACT_ERROR_CODES.INVALID_REF, 'Malformed artifact id; expected "art_<8hex>".');
    }
    return rawTrimmed;
  }

  function assertExplicitCallerSession(sessionId, contextLabel) {
    const callerSession = normalizeSessionId(sessionId);
    if (!callerSession) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.SESSION_MISMATCH,
        `Explicit non-empty sessionId is required to ${contextLabel}; null/empty sessionId cannot be shared across callers.`,
      );
    }
    return callerSession;
  }

  function resolveParentLineage(parentArtifactId, callerSession) {
    if (parentArtifactId === undefined || parentArtifactId === null || parentArtifactId === '') {
      return {
        parentArtifactId: undefined,
        rootArtifactId: undefined,
        version: 1,
        parentOrigin: null,
        parentMotwZone: null,
        parentTainted: false,
      };
    }
    const parentId = parseArtifactIdInput(parentArtifactId, 'parentArtifactId');
    const parent = entries.find(item => item.id === parentId);
    if (!parent) {
      throw artifactError(ARTIFACT_ERROR_CODES.NOT_FOUND, `Parent artifact ${parentId} is not registered.`);
    }
    if (!callerSession || parent.sessionId !== callerSession) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.SESSION_MISMATCH,
        `Parent artifact ${parentId} is isolated to another session.`,
      );
    }
    const parentVersion = Number.isInteger(parent.version) && parent.version >= 1 ? parent.version : 1;
    const parentMotwZone = normalizeMotwZoneId(parent.motwZone);
    return {
      parentArtifactId: parent.id,
      rootArtifactId: parent.rootArtifactId ?? parent.id,
      version: parentVersion + 1,
      parentOrigin: parent.origin ?? null,
      parentMotwZone,
      parentTainted: Boolean(parent.tainted || (parentMotwZone !== null && parentMotwZone >= 3)),
    };
  }

  function assertExpectedLineage(record, expectedLineage) {
    if (expectedLineage === undefined || expectedLineage === null) return;
    const recordRoot = record.rootArtifactId ?? record.id;
    const recordVersion = Number.isInteger(record.version) && record.version >= 1 ? record.version : 1;
    if (typeof expectedLineage === 'string') {
      const wantId = parseArtifactIdInput(expectedLineage, 'expectedLineage');
      if (record.id !== wantId && record.parentArtifactId !== wantId && recordRoot !== wantId) {
        throw artifactError(
          ARTIFACT_ERROR_CODES.LINEAGE_MISMATCH,
          `Artifact ${record.id} does not belong to expected lineage ${wantId}.`,
        );
      }
      return;
    }
    if (typeof expectedLineage !== 'object' || Array.isArray(expectedLineage)) {
      throw artifactError(ARTIFACT_ERROR_CODES.LINEAGE_MISMATCH, 'expectedLineage must be an artifact id/ref string or object.');
    }
    if (expectedLineage.parentArtifactId !== undefined && expectedLineage.parentArtifactId !== null) {
      const wantParent = parseArtifactIdInput(expectedLineage.parentArtifactId, 'expectedLineage.parentArtifactId');
      if (record.parentArtifactId !== wantParent) {
        throw artifactError(
          ARTIFACT_ERROR_CODES.LINEAGE_MISMATCH,
          `Artifact ${record.id} parentArtifactId (${record.parentArtifactId ?? 'none'}) does not match expected ${wantParent}.`,
        );
      }
    }
    if (expectedLineage.rootArtifactId !== undefined && expectedLineage.rootArtifactId !== null) {
      const wantRoot = parseArtifactIdInput(expectedLineage.rootArtifactId, 'expectedLineage.rootArtifactId');
      if (recordRoot !== wantRoot) {
        throw artifactError(
          ARTIFACT_ERROR_CODES.LINEAGE_MISMATCH,
          `Artifact ${record.id} rootArtifactId (${recordRoot}) does not match expected ${wantRoot}.`,
        );
      }
    }
    if (expectedLineage.expectedVersion !== undefined) {
      if (!Number.isInteger(expectedLineage.expectedVersion) || recordVersion !== expectedLineage.expectedVersion) {
        throw artifactError(
          ARTIFACT_ERROR_CODES.LINEAGE_MISMATCH,
          `Artifact ${record.id} version (${recordVersion}) does not match expectedVersion (${expectedLineage.expectedVersion}).`,
        );
      }
    }
    if (expectedLineage.minVersion !== undefined) {
      if (!Number.isInteger(expectedLineage.minVersion) || recordVersion < expectedLineage.minVersion) {
        throw artifactError(
          ARTIFACT_ERROR_CODES.LINEAGE_MISMATCH,
          `Artifact ${record.id} version (${recordVersion}) is below expected minVersion (${expectedLineage.minVersion}).`,
        );
      }
    }
    if (typeof expectedLineage.expectedPreviousSha256 === 'string' && expectedLineage.expectedPreviousSha256.trim()) {
      if (record.sha256 !== expectedLineage.expectedPreviousSha256.trim().toLowerCase()) {
        throw artifactError(
          ARTIFACT_ERROR_CODES.LINEAGE_MISMATCH,
          `Artifact ${record.id} current digest does not match expectedPreviousSha256.`,
        );
      }
    }
    if (typeof expectedLineage.expectedBasename === 'string' && expectedLineage.expectedBasename.trim()) {
      if (record.basename.toLowerCase() !== expectedLineage.expectedBasename.trim().toLowerCase()) {
        throw artifactError(
          ARTIFACT_ERROR_CODES.LINEAGE_MISMATCH,
          `Artifact ${record.id} basename (${record.basename}) does not match expectedBasename.`,
        );
      }
    }
  }

  function registerArtifact({
    filePath,
    sourceLane,
    source,
    origin,
    motwZoneId,
    motwZone: explicitMotwZone,
    tainted: explicitTainted,
    cdpGuid,
    chromeDownloadId,
    sessionId,
    parentArtifactId,
    allowedRoots: overrideRoots,
    allowUserSaveDirs = false,
    blockExecutable = false,
    blockSensitiveDirs = false,
    blockedDirs = [],
    batchId,
    tabKey,
    targetId,
    producerStep,
    label,
    readFileAttributes: callReadFileAttributes,
  } = {}) {
    const effectiveSourceLane = resolveEffectiveSourceLane(sourceLane, source);
    if (typeof filePath !== 'string' || !filePath.trim()) {
      throw artifactError(ARTIFACT_ERROR_CODES.INVALID_PATH, 'filePath must be a non-empty string.');
    }
    if (hasTrailingDotOrSpaceSegment(filePath, platform)) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.INVALID_PATH,
        'Trailing dots or spaces in Windows path segments are forbidden.',
      );
    }
    const trimmedPath = filePath.trim();
    if (trimmedPath.includes('\0') || isUncOrDevicePath(trimmedPath)) {
      throw artifactError(ARTIFACT_ERROR_CODES.INVALID_PATH, 'UNC, device, or null-byte paths are forbidden.');
    }
    if (hasNtfsAdsStream(trimmedPath)) {
      throw artifactError(ARTIFACT_ERROR_CODES.NTFS_ADS_FORBIDDEN, 'NTFS Alternate Data Stream paths are forbidden.');
    }
    if (!isAbsoluteLocalPath(trimmedPath, platform)) {
      throw artifactError(ARTIFACT_ERROR_CODES.INVALID_PATH, 'filePath must be an absolute local path.');
    }
    if (hasTraversalSegment(trimmedPath)) {
      throw artifactError(ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS, 'Path traversal segments ("..") are forbidden.');
    }
    if (hasTempDownloadExtension(trimmedPath)) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.TEMP_EXTENSION_FORBIDDEN,
        'Incomplete temporary download extensions (.crdownload/.tmp/.part) cannot be registered.',
      );
    }

    const explicitSession = normalizeSessionId(sessionId);
    if (!explicitSession && requireSessionId) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.SESSION_MISMATCH,
        'Explicit non-empty sessionId is required to register artifacts.',
      );
    }
    // RT-10: Never store sessionId: null; assign a unique non-shareable isolated session token.
    const callerSession = explicitSession ?? mintIsolatedSessionId('unscoped');
    const lineage = resolveParentLineage(parentArtifactId, callerSession);

    const impl = pathImplFor(trimmedPath, platform);
    const normalizedPath = impl.resolve(trimmedPath);

    if (blockSensitiveDirs && isSensitiveDirectoryPath(normalizedPath, { platform, blockedDirs })) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
        'Target file resides in a protected system, startup, or credential directory.',
      );
    }
    if (blockExecutable && isExecutableRiskPath(normalizedPath)) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.EXECUTABLE_FORBIDDEN,
        'Executable, script, shortcut, or macro-enabled files cannot be registered as desktop artifacts.',
      );
    }

    const baseAllowedRealRoots = resolveAllowedRealRoots(overrideRoots, { allowUserSaveDirs: false });
    const allowedRealRoots = allowUserSaveDirs
      ? resolveAllowedRealRoots(overrideRoots, { allowUserSaveDirs: true })
      : baseAllowedRealRoots;
    if (!allowedRealRoots.length) {
      throw artifactError(ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS, 'No valid allowedRoots configured.');
    }

    const effectiveAttrReader = typeof callReadFileAttributes === 'function'
      ? callReadFileAttributes
      : bridgeReadFileAttributes;
    assertNotCloudPlaceholder(normalizedPath, null, {
      readFileAttributes: effectiveAttrReader,
      platform,
      env,
      forceNativeCheck: forceNativeAttributeCheck,
    });

    let stat1;
    try {
      stat1 = fsOps.lstatSync(normalizedPath);
    } catch {
      throw artifactError(ARTIFACT_ERROR_CODES.NOT_FOUND, 'Target file does not exist on disk.');
    }
    if (isLinkOrReparse(stat1)) {
      throw artifactError(ARTIFACT_ERROR_CODES.SYMLINK_FORBIDDEN, 'Symbolic links and reparse points are forbidden.');
    }
    if (stat1.isFile?.() !== true) {
      throw artifactError(ARTIFACT_ERROR_CODES.NOT_REGULAR_FILE, 'Target artifact must be a regular file.');
    }
    if (isHardLinked(stat1)) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.HARDLINK_FORBIDDEN,
        'NTFS hard-linked files (nlink > 1) are forbidden to prevent directory boundary escape.',
      );
    }
    if (hasExplicitStatFileAttributes(stat1)) {
      assertNotCloudPlaceholder(normalizedPath, stat1, {
        platform,
        env,
        forceNativeCheck: false,
      });
    }

    let realTarget;
    try {
      realTarget = fsOps.realpathSync(normalizedPath);
    } catch {
      throw artifactError(ARTIFACT_ERROR_CODES.NOT_FOUND, 'Unable to resolve realpath for target file.');
    }
    if (hasNtfsAdsStream(realTarget)) {
      throw artifactError(ARTIFACT_ERROR_CODES.NTFS_ADS_FORBIDDEN, 'Resolved target path contains an NTFS ADS stream.');
    }
    if (hasTempDownloadExtension(realTarget)) {
      throw artifactError(ARTIFACT_ERROR_CODES.TEMP_EXTENSION_FORBIDDEN, 'Resolved target has a temporary download extension.');
    }
    if (blockSensitiveDirs && isSensitiveDirectoryPath(realTarget, { platform, blockedDirs })) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
        'Resolved target file resides in a protected system, startup, or credential directory.',
      );
    }
    if (blockExecutable && isExecutableRiskPath(realTarget)) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.EXECUTABLE_FORBIDDEN,
        'Resolved target file is an executable or macro-enabled file and cannot be registered.',
      );
    }

    const matchingRoots = allowedRealRoots.filter(({ realRoot }) => isStrictlyInsideDir(realTarget, realRoot, platform));
    if (!matchingRoots.length) {
      throw artifactError(ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS, 'Target file is outside allowedRoots.');
    }
    const verifiedRoot = matchingRoots.find(({ rawRoot, realRoot }) =>
      verifyPathAndParentsNoReparse(normalizedPath, rawRoot, realRoot, fsOps, platform),
    );
    if (!verifiedRoot) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.SYMLINK_FORBIDDEN,
        'Target path or an intermediate parent traverses a symlink, NTFS junction, or reparse point.',
      );
    }
    const matchedBaseRoot = baseAllowedRealRoots.some(({ rawRoot, realRoot }) =>
      isStrictlyInsideDir(realTarget, realRoot, platform)
      && verifyPathAndParentsNoReparse(normalizedPath, rawRoot, realRoot, fsOps, platform),
    );

    const identity1 = extractFileIdentity(stat1);
    if (!identity1) {
      throw artifactError(ARTIFACT_ERROR_CODES.INVALID_PATH, 'Unable to extract disk file identity.');
    }

    const { sha256, hashMode, hashScope } = computeFileDigest(realTarget, identity1, fsOps, { maxHashBytes: hashCeiling });

    let stat2;
    try {
      stat2 = fsOps.lstatSync(realTarget);
    } catch {
      throw artifactError(ARTIFACT_ERROR_CODES.TOCTOU_CHANGED, 'Target file disappeared during registration.');
    }
    if (isHardLinked(stat2)) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.HARDLINK_FORBIDDEN,
        'Target file became an NTFS hard link during registration.',
      );
    }
    if (isLinkOrReparse(stat2) || stat2.isFile?.() !== true) {
      throw artifactError(ARTIFACT_ERROR_CODES.TOCTOU_CHANGED, 'Target file type changed during registration.');
    }
    const identity2 = extractFileIdentity(stat2);
    if (!sameFileIdentity(identity1, identity2)) {
      throw artifactError(ARTIFACT_ERROR_CODES.TOCTOU_CHANGED, 'Target file changed during registration.');
    }

    const executableRisk = isExecutableRiskPath(normalizedPath) || isExecutableRiskPath(realTarget);
    const detectedMotw = typeof motwChecker === 'function'
      ? motwChecker(realTarget)
      : checkMotwZone(realTarget, { platform });
    const effectiveMotwZone = mergeMotwZone(
      detectedMotw,
      normalizeMotwZoneId(motwZoneId ?? explicitMotwZone),
      lineage.parentMotwZone,
    );
    const effectiveTainted = Boolean(
      explicitTainted
      || lineage.parentTainted
      || (effectiveMotwZone !== null && effectiveMotwZone >= 3),
    );

    const cleanCdpGuid = typeof cdpGuid === 'string' && cdpGuid.trim() ? cdpGuid.trim().slice(0, 128) : undefined;
    const cleanChromeId = Number.isInteger(chromeDownloadId) && chromeDownloadId > 0 ? chromeDownloadId : undefined;
    const cleanBatchId = sanitizeShortMetaString(batchId, 96);
    const cleanTabKey = sanitizeShortMetaString(tabKey, 64);
    const cleanTargetId = sanitizeShortMetaString(targetId, 128);
    const cleanProducerStep = Number.isInteger(producerStep) && producerStep >= 0 ? producerStep : undefined;
    const cleanLabel = sanitizeShortMetaString(label, 96);

    const fallbackDesktopOrigin = effectiveSourceLane === 'screenshot'
      ? 'desktop:screenshot'
      : effectiveSourceLane === 'desktop_dialog'
        ? 'desktop:#32770'
        : effectiveSourceLane === 'desktop_file'
          ? 'desktop:file'
          : null;

    seqCounter += 1;
    const record = {
      id: generateArtifactId(),
      seq: seqCounter,
      basename: impl.basename(realTarget),
      path: realTarget,
      size: identity2.size,
      sha256,
      hashMode,
      hashScope,
      sourceLane: effectiveSourceLane,
      origin: normalizeOrigin(origin) ?? lineage.parentOrigin ?? fallbackDesktopOrigin,
      executableRisk,
      motwZone: effectiveMotwZone,
      tainted: effectiveTainted,
      sessionId: callerSession,
      verifiedAt: Math.trunc(Number(clock())),
      version: lineage.version,
      fileIdentity: identity2,
      ...(allowUserSaveDirs && !matchedBaseRoot ? { allowedViaUserSaveDir: true } : {}),
      ...(lineage.parentArtifactId !== undefined ? { parentArtifactId: lineage.parentArtifactId } : {}),
      ...(lineage.rootArtifactId !== undefined ? { rootArtifactId: lineage.rootArtifactId } : {}),
      ...(cleanCdpGuid !== undefined ? { cdpGuid: cleanCdpGuid } : {}),
      ...(cleanChromeId !== undefined ? { chromeDownloadId: cleanChromeId } : {}),
      ...(cleanBatchId !== undefined ? { batchId: cleanBatchId } : {}),
      ...(cleanTabKey !== undefined ? { tabKey: cleanTabKey } : {}),
      ...(cleanTargetId !== undefined ? { targetId: cleanTargetId } : {}),
      ...(cleanProducerStep !== undefined ? { producerStep: cleanProducerStep } : {}),
      ...(cleanLabel !== undefined ? { label: cleanLabel } : {}),
    };

    entries.push(record);
    if (entries.length > capacity) {
      entries = entries.slice(-capacity);
    }
    persistLedger();

    return clonePublicRecord(record);
  }

  /**
   * Register a desktop-authored file or screenshot as a disk-verified artifact
   * with strict symlink/reparse/hardlink verification, 45-ext executable blocking,
   * sensitive directory blocking, controlled user save dir (Documents/Desktop) support,
   * and parent/version lineage tracking.
   */
  function registerDesktopArtifact(filePathOrOpts, opts = {}) {
    const isObjArg = filePathOrOpts && typeof filePathOrOpts === 'object' && !Array.isArray(filePathOrOpts);
    const filePath = isObjArg ? filePathOrOpts.filePath : filePathOrOpts;
    const merged = isObjArg ? filePathOrOpts : (opts && typeof opts === 'object' ? opts : {});
    const {
      sessionId,
      sourceLane = 'desktop_file',
      origin,
      parentArtifactId: rawParentId,
      parentRef,
      sourceArtifactId,
      inferParentByPath = false,
      allowedRoots: overrideRoots,
      allowUserSaveDirs = false,
      allowExecutable = false,
      blockedDirs = [],
      batchId,
      tabKey,
      targetId,
      producerStep,
      label,
      motwZoneId,
      motwZone,
      tainted,
      readFileAttributes: callReadFileAttributes,
    } = merged;
    let effectiveParentId = rawParentId ?? parentRef ?? sourceArtifactId;
    if (!effectiveParentId && inferParentByPath && typeof filePath === 'string' && filePath.trim()) {
      const wantSession = normalizeSessionId(sessionId);
      if (wantSession) {
        const targetKey = compareKey(filePath.trim(), platform);
        for (let i = entries.length - 1; i >= 0; i--) {
          const item = entries[i];
          if (item.sessionId === wantSession && compareKey(item.path, platform) === targetKey) {
            effectiveParentId = item.id;
            break;
          }
        }
      }
    }
    const defaultOrigin = sourceLane === 'screenshot'
      ? 'desktop:screenshot'
      : sourceLane === 'desktop_dialog'
        ? 'desktop:#32770'
        : 'desktop:file';
    return registerArtifact({
      filePath,
      sourceLane,
      origin: origin ?? (effectiveParentId ? undefined : defaultOrigin),
      motwZoneId,
      motwZone,
      tainted,
      sessionId,
      parentArtifactId: effectiveParentId,
      allowedRoots: overrideRoots,
      allowUserSaveDirs,
      blockExecutable: allowExecutable !== true,
      blockSensitiveDirs: true,
      blockedDirs,
      batchId,
      tabKey,
      targetId,
      producerStep,
      label,
      readFileAttributes: callReadFileAttributes,
    });
  }

  function resolveArtifactRef(ref, {
    sessionId,
    allowExecutable = false,
    allowedRoots: overrideRoots,
    allowUserSaveDirs = false,
    readFileAttributes: callReadFileAttributes,
  } = {}) {
    if (typeof ref !== 'string') {
      return { isRef: false, value: ref };
    }
    const trimmed = ref.trim();
    if (!trimmed.startsWith(ARTIFACT_REF_PREFIX)) {
      return { isRef: false, value: ref };
    }

    const match = ARTIFACT_REF_RE.exec(trimmed);
    if (!match) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.INVALID_REF,
        'Malformed artifact reference; expected "$artifact:art_<8hex>".',
      );
    }

    const id = match[1];
    const record = entries.find(item => item.id === id);
    if (!record) {
      throw artifactError(ARTIFACT_ERROR_CODES.NOT_FOUND, `Artifact ${id} is not registered.`);
    }

    const callerSession = assertExplicitCallerSession(sessionId, 'resolve artifact references');
    if (record.sessionId !== callerSession) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.SESSION_MISMATCH,
        `Artifact ${id} is isolated to another session.`,
      );
    }

    if (!allowExecutable && (record.executableRisk || isExecutableRiskPath(record.path))) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.EXECUTABLE_FORBIDDEN,
        `Artifact ${id} (${record.basename}) is an executable or macro-enabled file and cannot be resolved automatically.`,
      );
    }

    if (hasTrailingDotOrSpaceSegment(record.path, platform)) {
      throw artifactError(ARTIFACT_ERROR_CODES.INVALID_PATH, `Artifact ${id} path contains forbidden trailing dots or spaces.`);
    }
    if (hasNtfsAdsStream(record.path)) {
      throw artifactError(ARTIFACT_ERROR_CODES.NTFS_ADS_FORBIDDEN, `Artifact ${id} path contains an NTFS ADS stream.`);
    }
    if (hasTempDownloadExtension(record.path)) {
      throw artifactError(ARTIFACT_ERROR_CODES.TEMP_EXTENSION_FORBIDDEN, `Artifact ${id} has a temporary download extension.`);
    }

    const effectiveAllowSaveDirs = allowUserSaveDirs || (overrideRoots === undefined && record.allowedViaUserSaveDir === true);
    const allowedRealRoots = resolveAllowedRealRoots(overrideRoots, { allowUserSaveDirs: effectiveAllowSaveDirs });
    if (!allowedRealRoots.length) {
      throw artifactError(ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS, 'No valid allowedRoots configured for resolution.');
    }

    const effectiveAttrReader = typeof callReadFileAttributes === 'function'
      ? callReadFileAttributes
      : bridgeReadFileAttributes;
    assertNotCloudPlaceholder(record.path, null, {
      readFileAttributes: effectiveAttrReader,
      platform,
      env,
      forceNativeCheck: forceNativeAttributeCheck,
    });

    let liveStat;
    try {
      liveStat = fsOps.lstatSync(record.path);
    } catch {
      throw artifactError(ARTIFACT_ERROR_CODES.TOCTOU_CHANGED, `Artifact ${id} no longer exists on disk.`);
    }
    if (isLinkOrReparse(liveStat) || liveStat.isFile?.() !== true) {
      throw artifactError(ARTIFACT_ERROR_CODES.TOCTOU_CHANGED, `Artifact ${id} was replaced by a symlink or non-regular file.`);
    }
    if (isHardLinked(liveStat)) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.HARDLINK_FORBIDDEN,
        `Artifact ${id} has NTFS hard links (nlink > 1) and cannot be resolved.`,
      );
    }
    if (hasExplicitStatFileAttributes(liveStat)) {
      assertNotCloudPlaceholder(record.path, liveStat, {
        platform,
        env,
        forceNativeCheck: false,
      });
    }

    let liveRealPath;
    try {
      liveRealPath = fsOps.realpathSync(record.path);
    } catch {
      throw artifactError(ARTIFACT_ERROR_CODES.TOCTOU_CHANGED, `Artifact ${id} realpath could not be verified.`);
    }
    if (compareKey(liveRealPath, platform) !== compareKey(record.path, platform)) {
      throw artifactError(ARTIFACT_ERROR_CODES.TOCTOU_CHANGED, `Artifact ${id} realpath drifted since registration.`);
    }

    const matchingRoots = allowedRealRoots.filter(({ realRoot }) => isStrictlyInsideDir(liveRealPath, realRoot, platform));
    if (!matchingRoots.length) {
      throw artifactError(ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS, `Artifact ${id} is outside allowedRoots.`);
    }
    const verifiedRoot = matchingRoots.find(({ rawRoot, realRoot }) =>
      verifyPathAndParentsNoReparse(record.path, rawRoot, realRoot, fsOps, platform),
    );
    if (!verifiedRoot) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.TOCTOU_CHANGED,
        `Artifact ${id} path or parent now traverses a symlink, NTFS junction, or reparse point.`,
      );
    }

    if (!allowExecutable && isExecutableRiskPath(liveRealPath)) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.EXECUTABLE_FORBIDDEN,
        `Artifact ${id} resolved to an executable or macro-enabled file.`,
      );
    }

    const liveIdentity = extractFileIdentity(liveStat);
    if (!sameFileIdentity(record.fileIdentity, liveIdentity)) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.TOCTOU_CHANGED,
        `Artifact ${id} disk metadata (dev/ino/size/mtime) changed since verification.`,
      );
    }

    const { sha256: liveDigest } = computeFileDigest(liveRealPath, liveIdentity, fsOps, { maxHashBytes: hashCeiling });
    if (liveDigest !== record.sha256) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.TOCTOU_CHANGED,
        `Artifact ${id} content digest changed since verification.`,
      );
    }

    return {
      isRef: true,
      id: record.id,
      ref: `${ARTIFACT_REF_PREFIX}${record.id}`,
      path: liveRealPath,
      basename: record.basename,
      record: clonePublicRecord(record),
    };
  }

  /**
   * Controlled TOCTOU fingerprint refresh or linked child revision minting for
   * an already-registered non-executable artifact after a confirmed desktop
   * in-place save (G1-4). Strictly enforces session isolation, 45-ext executable
   * bans, sensitive directory bans, NTFS ADS & hardlink bans, allowedRoots +
   * expectedRoot containment, cross-volume dev stability, optional
   * expectedLineage / requireSameInode verification, and lstat+realpath reparse checks.
   */
  function reverifyArtifact(idOrRef, {
    sessionId,
    expectedRoot,
    allowedRoots: overrideRoots,
    allowUserSaveDirs = false,
    expectedLineage,
    requireSameInode = false,
    mintRevision = false,
    mode,
    sourceLane,
    origin,
    blockedDirs = [],
    readFileAttributes: callReadFileAttributes,
  } = {}) {
    const id = parseArtifactIdInput(idOrRef, 'Artifact id');

    const record = entries.find(item => item.id === id);
    if (!record) {
      throw artifactError(ARTIFACT_ERROR_CODES.NOT_FOUND, `Artifact ${id} is not registered.`);
    }

    const callerSession = assertExplicitCallerSession(sessionId, 'reverify artifacts');
    if (record.sessionId !== callerSession) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.SESSION_MISMATCH,
        `Artifact ${id} is isolated to another session.`,
      );
    }

    assertExpectedLineage(record, expectedLineage);

    if (record.executableRisk || isExecutableRiskPath(record.path)) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.EXECUTABLE_FORBIDDEN,
        `Artifact ${id} (${record.basename}) is an executable or macro-enabled file and cannot be reverified.`,
      );
    }
    if (hasTrailingDotOrSpaceSegment(record.path, platform) || isUncOrDevicePath(record.path)) {
      throw artifactError(ARTIFACT_ERROR_CODES.INVALID_PATH, `Artifact ${id} path is invalid.`);
    }
    if (hasNtfsAdsStream(record.path)) {
      throw artifactError(ARTIFACT_ERROR_CODES.NTFS_ADS_FORBIDDEN, `Artifact ${id} path contains an NTFS ADS stream.`);
    }
    if (hasTempDownloadExtension(record.path)) {
      throw artifactError(ARTIFACT_ERROR_CODES.TEMP_EXTENSION_FORBIDDEN, `Artifact ${id} has a temporary download extension.`);
    }
    if (isSensitiveDirectoryPath(record.path, { platform, blockedDirs })) {
      throw artifactError(ARTIFACT_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN, `Artifact ${id} resides in a protected sensitive directory.`);
    }

    const shouldMintChild = mintRevision === true || mode === 'child_revision' || mode === 'mint_revision';
    const childLane = sourceLane !== undefined ? sourceLane : 'desktop_file';
    if (shouldMintChild && (typeof childLane !== 'string' || !SOURCE_LANE_SET.has(childLane))) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.INVALID_SOURCE_LANE,
        `sourceLane must be one of: ${ALL_SOURCE_LANES.join(', ')}.`,
      );
    }

    const effectiveAllowSaveDirs = allowUserSaveDirs || (overrideRoots === undefined && record.allowedViaUserSaveDir === true);
    const allowedRealRoots = resolveAllowedRealRoots(overrideRoots, { allowUserSaveDirs: effectiveAllowSaveDirs });
    if (!allowedRealRoots.length) {
      throw artifactError(ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS, 'No valid allowedRoots configured for reverification.');
    }

    let expectedRealRoots = null;
    if (expectedRoot !== undefined && expectedRoot !== null) {
      expectedRealRoots = resolveAllowedRealRoots(expectedRoot);
      if (!expectedRealRoots.length) {
        throw artifactError(ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS, 'Provided expectedRoot is invalid or does not exist.');
      }
    }

    const effectiveAttrReader = typeof callReadFileAttributes === 'function'
      ? callReadFileAttributes
      : bridgeReadFileAttributes;
    assertNotCloudPlaceholder(record.path, null, {
      readFileAttributes: effectiveAttrReader,
      platform,
      env,
      forceNativeCheck: forceNativeAttributeCheck,
    });

    let liveStat1;
    try {
      liveStat1 = fsOps.lstatSync(record.path);
    } catch {
      throw artifactError(ARTIFACT_ERROR_CODES.NOT_FOUND, `Artifact ${id} no longer exists on disk.`);
    }
    if (isLinkOrReparse(liveStat1)) {
      throw artifactError(ARTIFACT_ERROR_CODES.SYMLINK_FORBIDDEN, `Artifact ${id} was replaced by a symlink or reparse point.`);
    }
    if (liveStat1.isFile?.() !== true) {
      throw artifactError(ARTIFACT_ERROR_CODES.NOT_REGULAR_FILE, `Artifact ${id} is no longer a regular file.`);
    }
    if (isHardLinked(liveStat1)) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.HARDLINK_FORBIDDEN,
        `Artifact ${id} has NTFS hard links (nlink > 1) and cannot be reverified.`,
      );
    }
    if (hasExplicitStatFileAttributes(liveStat1)) {
      assertNotCloudPlaceholder(record.path, liveStat1, {
        platform,
        env,
        forceNativeCheck: false,
      });
    }

    let liveRealPath;
    try {
      liveRealPath = fsOps.realpathSync(record.path);
    } catch {
      throw artifactError(ARTIFACT_ERROR_CODES.NOT_FOUND, `Artifact ${id} realpath could not be resolved.`);
    }
    if (hasNtfsAdsStream(liveRealPath)) {
      throw artifactError(ARTIFACT_ERROR_CODES.NTFS_ADS_FORBIDDEN, `Artifact ${id} resolved path contains an NTFS ADS stream.`);
    }
    if (hasTempDownloadExtension(liveRealPath)) {
      throw artifactError(ARTIFACT_ERROR_CODES.TEMP_EXTENSION_FORBIDDEN, `Artifact ${id} resolved to a temporary extension.`);
    }
    if (isExecutableRiskPath(liveRealPath)) {
      throw artifactError(ARTIFACT_ERROR_CODES.EXECUTABLE_FORBIDDEN, `Artifact ${id} resolved to an executable or macro-enabled file.`);
    }
    if (isSensitiveDirectoryPath(liveRealPath, { platform, blockedDirs })) {
      throw artifactError(ARTIFACT_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN, `Artifact ${id} resolved inside a protected sensitive directory.`);
    }
    if (compareKey(liveRealPath, platform) !== compareKey(record.path, platform)) {
      throw artifactError(ARTIFACT_ERROR_CODES.SYMLINK_FORBIDDEN, `Artifact ${id} realpath drifted via symlink or reparse point.`);
    }

    const matchingAllowed = allowedRealRoots.filter(({ realRoot }) => isStrictlyInsideDir(liveRealPath, realRoot, platform));
    if (!matchingAllowed.length) {
      throw artifactError(ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS, `Artifact ${id} is outside allowedRoots.`);
    }
    const verifiedAllowed = matchingAllowed.find(({ rawRoot, realRoot }) =>
      verifyPathAndParentsNoReparse(record.path, rawRoot, realRoot, fsOps, platform),
    );
    if (!verifiedAllowed) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.SYMLINK_FORBIDDEN,
        `Artifact ${id} path or parent traverses a symlink, NTFS junction, or reparse point.`,
      );
    }

    if (expectedRealRoots) {
      const matchingExpected = expectedRealRoots.filter(({ realRoot }) => isStrictlyInsideDir(liveRealPath, realRoot, platform));
      if (!matchingExpected.length) {
        throw artifactError(ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS, `Artifact ${id} is outside expectedRoot.`);
      }
      const verifiedExpected = matchingExpected.find(({ rawRoot, realRoot }) =>
        verifyPathAndParentsNoReparse(record.path, rawRoot, realRoot, fsOps, platform),
      );
      if (!verifiedExpected) {
        throw artifactError(
          ARTIFACT_ERROR_CODES.SYMLINK_FORBIDDEN,
          `Artifact ${id} traverses a symlink or reparse point relative to expectedRoot.`,
        );
      }
    }

    const identity1 = extractFileIdentity(liveStat1);
    if (!identity1) {
      throw artifactError(ARTIFACT_ERROR_CODES.INVALID_PATH, `Unable to extract updated disk identity for ${id}.`);
    }
    if (record.fileIdentity && identity1.dev !== record.fileIdentity.dev) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.TOCTOU_CHANGED,
        `Artifact ${id} volume device id changed since registration (mount/volume swap rejected).`,
      );
    }
    if (requireSameInode && record.fileIdentity && identity1.ino !== record.fileIdentity.ino) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.TOCTOU_CHANGED,
        `Artifact ${id} file inode changed since registration and requireSameInode is enabled.`,
      );
    }

    const { sha256, hashMode, hashScope } = computeFileDigest(liveRealPath, identity1, fsOps, { maxHashBytes: hashCeiling });

    let liveStat2;
    try {
      liveStat2 = fsOps.lstatSync(liveRealPath);
    } catch {
      throw artifactError(ARTIFACT_ERROR_CODES.TOCTOU_CHANGED, `Artifact ${id} disappeared during reverification.`);
    }
    if (isHardLinked(liveStat2)) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.HARDLINK_FORBIDDEN,
        `Artifact ${id} acquired NTFS hard links during reverification.`,
      );
    }
    if (isLinkOrReparse(liveStat2) || liveStat2.isFile?.() !== true) {
      throw artifactError(ARTIFACT_ERROR_CODES.TOCTOU_CHANGED, `Artifact ${id} type changed during reverification.`);
    }
    const identity2 = extractFileIdentity(liveStat2);
    if (!sameFileIdentity(identity1, identity2)) {
      throw artifactError(ARTIFACT_ERROR_CODES.TOCTOU_CHANGED, `Artifact ${id} changed while reverifying (save still in progress).`);
    }

    const previousSha256 = record.sha256;
    const previousSize = record.size;
    const inodeChanged = Boolean(record.fileIdentity && (record.fileIdentity.dev !== identity2.dev || record.fileIdentity.ino !== identity2.ino));
    const changed = !sameFileIdentity(record.fileIdentity, identity2) || previousSha256 !== sha256;
    const motwZone = typeof motwChecker === 'function'
      ? motwChecker(liveRealPath)
      : checkMotwZone(liveRealPath, { platform });
    const cleanMotw = mergeMotwZone(record.motwZone, motwZone);
    const inheritedTainted = Boolean(record.tainted || (cleanMotw !== null && cleanMotw >= 3));
    const ts = Math.trunc(Number(clock()));
    const prevVersion = Number.isInteger(record.version) && record.version >= 1 ? record.version : 1;

    if (shouldMintChild) {
      const impl = pathImplFor(liveRealPath, platform);
      seqCounter += 1;
      const childRecord = {
        id: generateArtifactId(),
        seq: seqCounter,
        basename: impl.basename(liveRealPath),
        path: liveRealPath,
        size: identity2.size,
        sha256,
        hashMode,
        hashScope,
        sourceLane: childLane,
        origin: normalizeOrigin(origin) ?? record.origin,
        executableRisk: false,
        motwZone: cleanMotw,
        tainted: inheritedTainted,
        sessionId: record.sessionId,
        verifiedAt: ts,
        reverifiedAt: ts,
        reverifyCount: 1,
        version: prevVersion + 1,
        parentArtifactId: record.id,
        rootArtifactId: record.rootArtifactId ?? record.id,
        previousSha256,
        fileIdentity: identity2,
        ...(record.allowedViaUserSaveDir ? { allowedViaUserSaveDir: true } : {}),
        ...(record.batchId !== undefined ? { batchId: record.batchId } : {}),
        ...(record.tabKey !== undefined ? { tabKey: record.tabKey } : {}),
        ...(record.targetId !== undefined ? { targetId: record.targetId } : {}),
      };
      entries.push(childRecord);
      if (entries.length > capacity) {
        entries = entries.slice(-capacity);
      }
      persistLedger();
      return {
        ...clonePublicRecord(childRecord),
        changed,
        inodeChanged,
        previousSha256,
        previousSize,
        parentId: record.id,
        parentRef: `${ARTIFACT_REF_PREFIX}${record.id}`,
        mode: 'child_revision',
      };
    }

    record.size = identity2.size;
    record.sha256 = sha256;
    record.hashMode = hashMode;
    record.hashScope = hashScope;
    record.fileIdentity = identity2;
    record.motwZone = cleanMotw;
    record.tainted = inheritedTainted;
    record.verifiedAt = ts;
    record.reverifiedAt = ts;
    record.reverifyCount = (record.reverifyCount ?? 0) + 1;
    record.version = changed ? prevVersion + 1 : prevVersion;
    if (changed) record.previousSha256 = previousSha256;

    persistLedger();

    return {
      ...clonePublicRecord(record),
      changed,
      inodeChanged,
      previousSha256,
      previousSize,
      mode: 'refresh',
    };
  }

  /**
   * Controlled same-directory rename of a verified non-executable artifact,
   * preserving full parentArtifactId/rootArtifactId lineage and strictly inheriting
   * MOTW (ZoneId >= 3) & origin/taint provenance. Refuses traversal, ADS, reserved
   * Windows device names, executable extensions, hard links, and overwrites unless
   * explicitly opted in via `overwrite: true`.
   *
   * Supports both positional `(idOrRef, newBasename, opts)` and object-style
   * `({ artifactId, newName, overwrite = false, sessionId, ... })` invocations.
   */
  function renameArtifact(idOrRefOrOpts, newBasenameArg, optsArg = {}) {
    const isObjArg = idOrRefOrOpts && typeof idOrRefOrOpts === 'object' && !Array.isArray(idOrRefOrOpts);
    const idOrRef = isObjArg
      ? (idOrRefOrOpts.artifactId ?? idOrRefOrOpts.id ?? idOrRefOrOpts.ref)
      : idOrRefOrOpts;
    const newBasename = isObjArg
      ? (idOrRefOrOpts.newName ?? idOrRefOrOpts.newBasename)
      : newBasenameArg;
    const opts = isObjArg
      ? idOrRefOrOpts
      : (optsArg && typeof optsArg === 'object' ? optsArg : {});
    const {
      sessionId,
      allowedRoots: overrideRoots,
      allowUserSaveDirs = false,
      overwrite = false,
      readFileAttributes: callReadFileAttributes,
    } = opts;

    const id = parseArtifactIdInput(idOrRef, 'Artifact id');
    const origEntry = entries.find(item => item.id === id) ?? null;
    const effectiveSessionId = (
      sessionId === undefined
      && !requireSessionId
      && origEntry
      && typeof origEntry.sessionId === 'string'
      && origEntry.sessionId.startsWith('unscoped_')
    )
      ? origEntry.sessionId
      : sessionId;

    const effectiveAttrReader = typeof callReadFileAttributes === 'function'
      ? callReadFileAttributes
      : bridgeReadFileAttributes;
    const resolved = resolveArtifactRef(`${ARTIFACT_REF_PREFIX}${id}`, {
      sessionId: effectiveSessionId,
      allowExecutable: false,
      allowedRoots: overrideRoots,
      allowUserSaveDirs,
      readFileAttributes: effectiveAttrReader,
    });
    if (typeof newBasename !== 'string' || !newBasename.trim()) {
      throw artifactError(ARTIFACT_ERROR_CODES.INVALID_PATH, 'newName must be a non-empty filename.');
    }
    if (hasTrailingDotOrSpaceSegment(newBasename, platform)) {
      throw artifactError(ARTIFACT_ERROR_CODES.INVALID_PATH, 'Trailing dots or spaces in newName are forbidden.');
    }
    const cleanName = newBasename.trim();
    if (
      WINDOWS_ILLEGAL_BASENAME_CHARS_RE.test(cleanName)
      || cleanName.includes('/')
      || cleanName.includes('\\')
      || cleanName === '.'
      || cleanName === '..'
      || cleanName.includes('..')
    ) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.INVALID_PATH,
        'newName must be a single safe basename without path separators, traversal (".."), or illegal characters.',
      );
    }
    if (cleanName.includes(':')) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.NTFS_ADS_FORBIDDEN,
        'newName must not contain ":" or NTFS Alternate Data Stream syntax.',
      );
    }
    if (WINDOWS_RESERVED_DEVICE_NAME_RE.test(cleanName.replace(/[. ]+$/, ''))) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.INVALID_PATH,
        `Windows reserved device name "${cleanName}" is forbidden for artifact rename.`,
      );
    }
    if (hasTempDownloadExtension(cleanName)) {
      throw artifactError(ARTIFACT_ERROR_CODES.TEMP_EXTENSION_FORBIDDEN, 'Cannot rename artifact to a temporary download extension.');
    }
    if (isExecutableRiskPath(cleanName)) {
      throw artifactError(ARTIFACT_ERROR_CODES.EXECUTABLE_FORBIDDEN, 'Cannot rename artifact to an executable, script, shortcut, or macro extension.');
    }

    const impl = pathImplFor(resolved.path, platform);
    const parentDir = impl.dirname(resolved.path);
    const targetPath = impl.join(parentDir, cleanName);
    if (compareKey(impl.dirname(targetPath), platform) !== compareKey(parentDir, platform)) {
      throw artifactError(ARTIFACT_ERROR_CODES.OUTSIDE_ALLOWED_ROOTS, 'Renamed target must stay inside the same directory.');
    }
    if (compareKey(targetPath, platform) === compareKey(resolved.path, platform)) {
      return resolved.record;
    }

    assertNotCloudPlaceholder(targetPath, null, {
      readFileAttributes: effectiveAttrReader,
      platform,
      env,
      forceNativeCheck: forceNativeAttributeCheck,
    });

    let existingTargetStat = null;
    try {
      existingTargetStat = fsOps.lstatSync(targetPath);
    } catch {
      existingTargetStat = null;
    }
    if (existingTargetStat) {
      if (overwrite !== true) {
        throw artifactError(ARTIFACT_ERROR_CODES.ALREADY_EXISTS, `Target filename '${cleanName}' already exists in the same directory.`);
      }
      if (isLinkOrReparse(existingTargetStat)) {
        throw artifactError(ARTIFACT_ERROR_CODES.SYMLINK_FORBIDDEN, 'Cannot overwrite a symbolic link or reparse point.');
      }
      if (existingTargetStat.isFile?.() !== true) {
        throw artifactError(ARTIFACT_ERROR_CODES.NOT_REGULAR_FILE, 'Cannot overwrite a non-regular file or directory.');
      }
      if (isHardLinked(existingTargetStat)) {
        throw artifactError(ARTIFACT_ERROR_CODES.HARDLINK_FORBIDDEN, 'Cannot overwrite an NTFS hard-linked file.');
      }
      if (hasExplicitStatFileAttributes(existingTargetStat)) {
        assertNotCloudPlaceholder(targetPath, existingTargetStat, {
          platform,
          env,
          forceNativeCheck: false,
        });
      }
    }

    const origRecord = entries.find(item => item.id === resolved.id);
    const preservedMotwZone = normalizeMotwZoneId(origRecord?.motwZone);
    const preservedTainted = Boolean(origRecord?.tainted || (preservedMotwZone !== null && preservedMotwZone >= 3));

    fsOps.renameSync(resolved.path, targetPath);
    return registerDesktopArtifact({
      filePath: targetPath,
      sourceLane: origRecord?.sourceLane ?? 'desktop_file',
      origin: origRecord?.origin ?? 'desktop:file',
      motwZoneId: preservedMotwZone,
      tainted: preservedTainted,
      sessionId: origRecord?.sessionId ?? effectiveSessionId,
      parentArtifactId: resolved.id,
      allowedRoots: overrideRoots,
      allowUserSaveDirs: allowUserSaveDirs || Boolean(origRecord?.allowedViaUserSaveDir),
      batchId: origRecord?.batchId,
      tabKey: origRecord?.tabKey,
      targetId: origRecord?.targetId,
      producerStep: origRecord?.producerStep,
      label: origRecord?.label,
      readFileAttributes: effectiveAttrReader,
    });
  }

  function getArtifactLineage(idOrRef, { sessionId } = {}) {
    const id = parseArtifactIdInput(idOrRef, 'Artifact id');
    const filterSession = sessionId !== undefined;
    const wantSession = filterSession ? assertExplicitCallerSession(sessionId, 'inspect artifact lineage') : null;
    const chain = [];
    const seen = new Set();
    let cur = entries.find(item => item.id === id);
    if (!cur) return [];
    if (filterSession && cur.sessionId !== wantSession) {
      throw artifactError(ARTIFACT_ERROR_CODES.SESSION_MISMATCH, `Artifact ${id} is isolated to another session.`);
    }
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.push(clonePublicRecord(cur));
      if (!cur.parentArtifactId) break;
      const parent = entries.find(item => item.id === cur.parentArtifactId);
      if (!parent || (filterSession && parent.sessionId !== wantSession)) break;
      cur = parent;
    }
    return chain.reverse();
  }

  function matchesNamePattern(basename, pattern) {
    if (!pattern) return true;
    const base = String(basename ?? '').toLowerCase();
    const pat = String(pattern).trim().toLowerCase();
    if (!pat) return true;
    if (!pat.includes('*') && !pat.includes('?')) {
      return base.includes(pat);
    }
    const escaped = pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    return new RegExp(`^${escaped}$`, 'i').test(base);
  }

  function listRecentArtifacts({
    sessionId,
    limit = DEFAULT_LIST_LIMIT,
    includeExecutable = true,
    includeUnscoped = false,
    order = 'desc',
    ext,
    namePattern,
    origin,
    tabKey,
    targetId,
    batchId,
    sinceSeq,
  } = {}) {
    const maxItems = Number.isInteger(limit) ? limit : DEFAULT_LIST_LIMIT;
    if (maxItems <= 0) return [];
    const filterBySession = sessionId !== undefined;
    const wantSession = filterBySession ? normalizeSessionId(sessionId) : null;
    // RT-10: Explicit null/empty sessionId never matches any shared records.
    if (filterBySession && !wantSession) return [];

    const wantExt = typeof ext === 'string' && ext.trim()
      ? (ext.trim().startsWith('.') ? ext.trim().toLowerCase() : `.${ext.trim().toLowerCase()}`)
      : '';
    const wantOrigin = typeof origin === 'string' && origin.trim() ? normalizeOrigin(origin) : null;
    const wantTabKey = sanitizeShortMetaString(tabKey, 64)?.toLowerCase() ?? '';
    const wantTargetId = sanitizeShortMetaString(targetId, 128) ?? '';
    const wantBatchId = sanitizeShortMetaString(batchId, 96) ?? '';
    const minSeq = Number.isInteger(sinceSeq) ? sinceSeq : null;

    const matched = [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (filterBySession) {
        if (entry.sessionId !== wantSession) continue;
      } else if (!includeUnscoped && isIsolatedSessionId(entry.sessionId)) {
        continue;
      }
      if (!includeExecutable && (entry.executableRisk || isExecutableRiskPath(entry.path))) continue;
      if (wantExt && extractExtensionFromSegment(entry.basename) !== wantExt) continue;
      if (namePattern && !matchesNamePattern(entry.basename, namePattern)) continue;
      if (wantOrigin && entry.origin !== wantOrigin) continue;
      if (wantTabKey && String(entry.tabKey ?? '').toLowerCase() !== wantTabKey) continue;
      if (wantTargetId && entry.targetId !== wantTargetId) continue;
      if (wantBatchId && entry.batchId !== wantBatchId) continue;
      if (minSeq !== null && (entry.seq ?? 0) <= minSeq) continue;
      matched.push(entry);
    }

    if (order === 'asc') {
      matched.sort((a, b) => (a.verifiedAt - b.verifiedAt) || ((a.seq ?? 0) - (b.seq ?? 0)));
    } else {
      matched.sort((a, b) => (b.verifiedAt - a.verifiedAt) || ((b.seq ?? 0) - (a.seq ?? 0)));
    }
    return matched.slice(0, maxItems).map(clonePublicRecord);
  }

  function getArtifact(id, { sessionId } = {}) {
    if (typeof id !== 'string' || !ARTIFACT_ID_RE.test(id.trim())) return null;
    const entry = entries.find(item => item.id === id.trim());
    if (!entry) return null;
    if (sessionId !== undefined) {
      const wantSession = normalizeSessionId(sessionId);
      if (!wantSession || entry.sessionId !== wantSession) return null;
    }
    return clonePublicRecord(entry);
  }

  function removeArtifact(id) {
    if (typeof id !== 'string') return false;
    const cleanId = id.trim();
    const before = entries.length;
    entries = entries.filter(item => item.id !== cleanId);
    if (entries.length === before) return false;
    markRemovedId(cleanId);
    persistLedger();
    return true;
  }

  // ===========================================================================
  // I5-R1 #5: Zero-Token Cross-Lane Structured Data Bridge ($snippet:snp_<8hex>)
  // Session-isolated bounded in-memory registry (never persisted to disk).
  // ===========================================================================
  function generateSnippetId() {
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const candidate = `snp_${randomBytes(4).toString('hex')}`;
      if (!snippetOwnerById.has(candidate)) return candidate;
    }
    throw artifactError(ARTIFACT_ERROR_CODES.INVALID_REF, 'Failed to allocate unique snippet id.');
  }

  function parseSnippetIdInput(refOrId) {
    if (typeof refOrId !== 'string' || !refOrId.trim()) {
      throw artifactError(ARTIFACT_ERROR_CODES.INVALID_REF, 'Snippet reference must be a non-empty string.');
    }
    const trimmed = refOrId.trim();
    if (trimmed.startsWith(SNIPPET_REF_PREFIX)) {
      const m = SNIPPET_REF_RE.exec(trimmed);
      if (!m) {
        throw artifactError(ARTIFACT_ERROR_CODES.INVALID_REF, 'Malformed snippet reference; expected "$snippet:snp_<8hex>".');
      }
      return m[1];
    }
    if (!SNIPPET_ID_RE.test(trimmed)) {
      throw artifactError(ARTIFACT_ERROR_CODES.INVALID_REF, 'Malformed snippet id; expected "snp_<8hex>".');
    }
    return trimmed;
  }

  function toCompactSnippetSummary(entry) {
    return {
      id: entry.id,
      ref: entry.ref,
      sessionId: entry.sessionId,
      format: entry.format,
      byteLength: entry.byteLength,
      sha256: entry.sha256,
      rowCount: entry.rowCount,
      colCount: entry.colCount,
      headers: [...entry.headers],
      preview: entry.preview,
      previewRows: entry.previewRows.map(r => [...r]),
      previewRowCount: entry.previewRowCount,
      previewTruncated: entry.previewTruncated,
      sourceLane: entry.sourceLane,
      origin: entry.origin,
      appName: entry.appName,
      windowTitle: entry.windowTitle,
      ...(entry.sourceKind ? { sourceKind: entry.sourceKind } : {}),
      tainted: entry.tainted,
      createdAt: entry.createdAt,
    };
  }

  function registerSnippet({
    sessionId,
    format = 'tsv',
    text,
    html,
    rows,
    headers,
    sourceLane,
    origin,
    appName,
    processName,
    windowTitle,
    sourceKind,
    sensitive = false,
    tainted = false,
  } = {}) {
    // Strictly refuse empty / null sessionId — snippets are ALWAYS session-isolated.
    const callerSession = assertExplicitCallerSession(sessionId, 'register snippet');

    const rawFmt = typeof format === 'string' && format.trim() ? format.trim().toLowerCase() : 'tsv';
    const effectiveFormat = SNIPPET_VALID_FORMATS.has(rawFmt) ? rawFmt : 'tsv';

    const cellToStr = c => (c === null || c === undefined ? '' : String(c));
    let hasExplicitHeaders = Array.isArray(headers) && headers.length > 0;
    let normalizedHeaders = hasExplicitHeaders ? headers.map(cellToStr) : [];
    const hasExplicitRows = Array.isArray(rows) && rows.length > 0;
    let normalizedExplicitRows = [];
    if (hasExplicitRows) {
      const hasObjRow = rows.some(r => r && typeof r === 'object' && !Array.isArray(r));
      if (hasObjRow) {
        if (!hasExplicitHeaders) {
          const seenCols = new Set();
          for (const r of rows) {
            if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
            for (const k of Object.keys(r)) {
              if (!seenCols.has(k) && seenCols.size < 64) seenCols.add(k);
            }
          }
          normalizedHeaders = Array.from(seenCols);
          hasExplicitHeaders = normalizedHeaders.length > 0;
        }
        normalizedExplicitRows = rows.map(r => (
          Array.isArray(r)
            ? r.map(cellToStr)
            : (r && typeof r === 'object' ? normalizedHeaders.map(k => cellToStr(r[k])) : [cellToStr(r)])
        ));
      } else {
        normalizedExplicitRows = rows.map(r => (Array.isArray(r) ? r.map(cellToStr) : [cellToStr(r)]));
      }
    }

    const normalizedHtml = typeof html === 'string' && html.length > 0 ? html : null;
    let normalizedText = typeof text === 'string' ? text : '';
    if (!normalizedText && (hasExplicitHeaders || hasExplicitRows)) {
      normalizedText = serializeRowsToTsv(normalizedHeaders, normalizedExplicitRows);
    }

    if (!normalizedText && !normalizedHtml && !hasExplicitRows) {
      throw artifactError(
        SNIPPET_ERROR_CODES.INVALID_PAYLOAD,
        'Snippet registration requires non-empty text, rows, or html payload.',
      );
    }

    const cleanAppName = sanitizeShortMetaString(appName ?? processName, 120) ?? null;
    const cleanSourceKind = sanitizeShortMetaString(sourceKind, 64) ?? null;

    const isPlainTextFormat = effectiveFormat === 'text' || effectiveFormat === 'plain' || effectiveFormat === 'markdown';
    const parsedFromText = normalizedText
      ? (isPlainTextFormat ? parseTsvRows(normalizedText) : parseTabularRows(normalizedText, { format: effectiveFormat }))
      : [];
    const htmlTableRows = normalizedHtml ? extractHtmlTableRows(normalizedHtml) : [];
    const htmlPlainRows = (!normalizedText && !hasExplicitRows && normalizedHtml && htmlTableRows.length === 0)
      ? parseTabularRows(stripHtmlTagsToText(normalizedHtml), { format: effectiveFormat })
      : [];
    const rowsDerivedFromHtml = !hasExplicitRows && !normalizedText && (htmlTableRows.length > 0 || htmlPlainRows.length > 0);
    const scanRows = hasExplicitRows
      ? normalizedExplicitRows
      : (parsedFromText.length > 0 ? parsedFromText : (htmlTableRows.length > 0 ? htmlTableRows : htmlPlainRows));

    // Strictly refuse sensitive === true or password/OTP/secret content; never mint $snippet: handles for secrets.
    const sensitiveCheck = detectSensitiveSnippetPayload({
      sensitive: sensitive === true,
      text: normalizedText,
      html: normalizedHtml,
      rows: scanRows,
      headers: normalizedHeaders,
      windowTitle,
      appName: cleanAppName,
    });
    if (sensitiveCheck.sensitive) {
      throw artifactError(
        SNIPPET_ERROR_CODES.SENSITIVE_FORBIDDEN,
        `Refusing to register $snippet: handle for sensitive/password/OTP/secret content (${sensitiveCheck.reason}).`,
      );
    }

    // Enforce <= 256 KB UTF-8 byte cap.
    const textBytes = Buffer.byteLength(normalizedText, 'utf8');
    const htmlBytes = normalizedHtml ? Buffer.byteLength(normalizedHtml, 'utf8') : 0;
    const byteLength = textBytes + htmlBytes;
    if (byteLength > snippetByteCap) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.FILE_TOO_LARGE,
        `Snippet payload (${byteLength} bytes) exceeds maximum allowed limit (${snippetByteCap} bytes).`,
      );
    }

    // Derive headers, data rows, and dimensions.
    let effectiveHeaders = [];
    let dataRows = [];
    if (hasExplicitHeaders) {
      effectiveHeaders = normalizedHeaders;
      if (hasExplicitRows) {
        dataRows = normalizedExplicitRows;
      } else if (
        parsedFromText.length > 0
        && parsedFromText[0].length === normalizedHeaders.length
        && parsedFromText[0].every((cell, idx) => cell === normalizedHeaders[idx])
      ) {
        dataRows = parsedFromText.slice(1);
      } else {
        dataRows = parsedFromText;
      }
    } else if (
      scanRows.length > 1
      && (effectiveFormat === 'tsv' || effectiveFormat === 'csv' || effectiveFormat === 'table' || scanRows.some(r => r.length > 1))
    ) {
      effectiveHeaders = scanRows[0];
      dataRows = scanRows.slice(1);
    } else {
      effectiveHeaders = [];
      dataRows = scanRows;
    }

    const allRowsForScan = effectiveHeaders.length > 0 ? [effectiveHeaders, ...dataRows] : dataRows;
    const rowCount = dataRows.length;
    let colCount = effectiveHeaders.length;
    for (const r of dataRows) {
      if (r.length > colCount) colCount = r.length;
    }

    const tsvPayload = (hasExplicitHeaders || hasExplicitRows) && !text
      ? normalizedText
      : (effectiveFormat === 'tsv' || effectiveFormat === 'table'
          ? normalizedText
          : (allRowsForScan.length > 0 ? serializeRowsToTsv([], allRowsForScan) : normalizedText));

    const digestHash = createHash('sha256');
    digestHash.update(normalizedText, 'utf8');
    if (normalizedHtml !== null) {
      digestHash.update('\0', 'utf8');
      digestHash.update(normalizedHtml, 'utf8');
    }
    const sha256 = digestHash.digest('hex');

    const { preview, previewRows, previewRowCount, previewTruncated } = buildCompactSnippetPreview(effectiveHeaders, dataRows);
    const id = generateSnippetId();
    const ref = `${SNIPPET_REF_PREFIX}${id}`;
    const normalizedLane = normalizeSnippetSourceLane(sourceLane);
    const normalizedOrigin = normalizeOrigin(origin);
    const cleanWindowTitle = sanitizeShortMetaString(windowTitle, 160) ?? null;
    const isTainted = Boolean(tainted);
    const createdAt = Math.trunc(Number(clock()));

    let sessionMap = snippetsBySession.get(callerSession);
    if (!sessionMap) {
      sessionMap = new Map();
      snippetsBySession.set(callerSession, sessionMap);
    }
    while (sessionMap.size >= snippetCapPerSession) {
      const oldestId = sessionMap.keys().next().value;
      if (oldestId === undefined) break;
      sessionMap.delete(oldestId);
      snippetOwnerById.delete(oldestId);
    }

    const internalEntry = {
      id,
      ref,
      sessionId: callerSession,
      format: effectiveFormat,
      text: normalizedText,
      tsv: tsvPayload,
      html: normalizedHtml,
      headers: effectiveHeaders,
      allRowsForScan,
      rowsDerivedFromHtml,
      rowCount,
      colCount,
      byteLength,
      sha256,
      preview,
      previewRows,
      previewRowCount,
      previewTruncated,
      sourceLane: normalizedLane,
      origin: normalizedOrigin,
      appName: cleanAppName,
      windowTitle: cleanWindowTitle,
      sourceKind: cleanSourceKind,
      tainted: isTainted,
      createdAt,
    };
    sessionMap.set(id, internalEntry);
    snippetOwnerById.set(id, callerSession);

    return toCompactSnippetSummary(internalEntry);
  }

  function resolveSnippetRef(refOrId, { sessionId, targetApp, targetFormat, targetOrigin } = {}) {
    const id = parseSnippetIdInput(refOrId);
    const callerSession = assertExplicitCallerSession(sessionId, 'resolve snippet reference');
    const ownerSession = snippetOwnerById.get(id);
    if (!ownerSession) {
      throw artifactError(ARTIFACT_ERROR_CODES.NOT_FOUND, `Snippet ${id} is not registered.`);
    }
    if (ownerSession !== callerSession) {
      throw artifactError(
        ARTIFACT_ERROR_CODES.SESSION_MISMATCH,
        `Snippet ${id} is isolated to another session and cannot be accessed by session '${callerSession}'.`,
      );
    }
    const sessionMap = snippetsBySession.get(callerSession);
    const entry = sessionMap?.get(id);
    if (!entry) {
      snippetOwnerById.delete(id);
      throw artifactError(ARTIFACT_ERROR_CODES.NOT_FOUND, `Snippet ${id} is not registered.`);
    }

    // Refresh LRU order on read.
    sessionMap.delete(id);
    sessionMap.set(id, entry);

    const spreadsheetTarget = isSpreadsheetTarget(targetApp, targetFormat, targetOrigin);
    let formulaInjectionRisk = false;
    let dangerousCells = [];
    if (spreadsheetTarget) {
      const scan = detectSpreadsheetFormulaInjection({
        rows: entry.rowsDerivedFromHtml ? [] : entry.allRowsForScan,
        text: entry.text,
        tsv: entry.rowsDerivedFromHtml ? '' : entry.tsv,
        html: entry.html,
        format: entry.format,
      });
      formulaInjectionRisk = scan.formulaInjectionRisk;
      dangerousCells = scan.dangerousCells;
    }

    return {
      id: entry.id,
      ref: entry.ref,
      isRef: true,
      sessionId: entry.sessionId,
      format: entry.format,
      text: entry.text,
      tsv: entry.tsv,
      html: entry.html,
      headers: [...entry.headers],
      rowCount: entry.rowCount,
      colCount: entry.colCount,
      byteLength: entry.byteLength,
      sha256: entry.sha256,
      preview: entry.preview,
      sourceLane: entry.sourceLane,
      origin: entry.origin,
      appName: entry.appName,
      windowTitle: entry.windowTitle,
      ...(entry.sourceKind ? { sourceKind: entry.sourceKind } : {}),
      tainted: entry.tainted,
      createdAt: entry.createdAt,
      targetApp: typeof targetApp === 'string' && targetApp.trim() ? targetApp.trim() : null,
      targetFormat: typeof targetFormat === 'string' && targetFormat.trim() ? targetFormat.trim() : null,
      spreadsheetTarget,
      formulaInjectionRisk,
      dangerousCells,
    };
  }

  function listSnippets({ sessionId, sourceLane } = {}) {
    const callerSession = normalizeSessionId(sessionId);
    if (!callerSession) return [];
    const sessionMap = snippetsBySession.get(callerSession);
    if (!sessionMap || sessionMap.size === 0) return [];
    const wantLane = sourceLane !== undefined && sourceLane !== null && String(sourceLane).trim()
      ? normalizeSnippetSourceLane(String(sourceLane))
      : null;
    let list = Array.from(sessionMap.values()).reverse();
    if (wantLane) {
      list = list.filter(entry => (
        entry.sourceLane === wantLane
        || (wantLane === 'desktop' && isDesktopSourceLane(entry.sourceLane))
        || (wantLane === 'browser' && isBrowserSourceLane(entry.sourceLane))
      ));
    }
    return list.map(toCompactSnippetSummary);
  }

  function clearSessionSnippets(sessionIdOrOpts) {
    const rawSid = sessionIdOrOpts && typeof sessionIdOrOpts === 'object'
      ? sessionIdOrOpts.sessionId
      : sessionIdOrOpts;
    const targetSession = normalizeSessionId(rawSid);
    if (!targetSession) return { cleared: false, clearedCount: 0 };
    const sessionMap = snippetsBySession.get(targetSession);
    if (!sessionMap) return { cleared: false, clearedCount: 0 };
    let clearedCount = 0;
    for (const id of sessionMap.keys()) {
      snippetOwnerById.delete(id);
      clearedCount += 1;
    }
    snippetsBySession.delete(targetSession);
    return { cleared: clearedCount > 0, clearedCount };
  }

  function clear({ sessionId } = {}) {
    if (sessionId === undefined) {
      for (const e of entries) markRemovedId(e.id);
      entries = [];
      snippetsBySession.clear();
      snippetOwnerById.clear();
      persistLedger({ mergeDisk: false });
      return;
    }
    const targetSession = normalizeSessionId(sessionId);
    if (!targetSession) return;
    for (const e of entries) {
      if (e.sessionId === targetSession) markRemovedId(e.id);
    }
    entries = entries.filter(item => item.sessionId !== targetSession);
    clearSessionSnippets(targetSession);
    persistLedger();
  }

  loadLedger();

  return Object.freeze({
    ledgerPath: ledgerFile,
    registerArtifact,
    registerDesktopArtifact,
    resolveArtifactRef,
    reverifyArtifact,
    renameArtifact,
    getArtifactLineage,
    snapshotFileSignature: (filePath, opts = {}) => snapshotFileSignature(filePath, {
      fsOps,
      platform,
      env,
      maxHashBytes: hashCeiling,
      readFileAttributes: bridgeReadFileAttributes,
      forceNativeAttributeCheck,
      ...opts,
    }),
    inspectCloudPlaceholderAttributes: (filePath, opts = {}) => inspectCloudPlaceholderAttributes(filePath, {
      readFileAttributes: bridgeReadFileAttributes,
      platform,
      env,
      forceNativeCheck: forceNativeAttributeCheck,
      ...opts,
    }),
    listRecentArtifacts,
    listRecent: listRecentArtifacts,
    getArtifact,
    removeArtifact,
    clear,
    formatArtifactAnchorToken,
    registerSnippet,
    resolveSnippetRef,
    listSnippets,
    clearSessionSnippets,
  });
}

function resolveStandaloneBridge(merged, methodName) {
  const {
    bridge,
    controlDir,
    allowedRoots,
    includeKnownFolderDownloads,
    includeDesktopSaveDirs,
    maxEntries,
    maxHashBytes,
    requireSessionId,
    now,
    env,
    regQuery,
    psQuery,
    fsOps,
    platform,
    motwChecker,
    readFileAttributes,
    forceNativeAttributeCheck,
    ...rest
  } = merged;
  const targetBridge = bridge && typeof bridge[methodName] === 'function'
    ? bridge
    : createArtifactBridge({
        controlDir,
        allowedRoots,
        includeKnownFolderDownloads,
        includeDesktopSaveDirs,
        maxEntries,
        maxHashBytes,
        requireSessionId,
        now,
        env,
        regQuery,
        psQuery,
        fsOps,
        platform,
        motwChecker,
        readFileAttributes,
        forceNativeAttributeCheck,
      });
  return { targetBridge, rest, allowedRoots };
}

/**
 * Standalone helper to register a disk-verified artifact against an existing
 * bridge (`opts.bridge`) or a controlDir-backed artifact ledger.
 */
export function registerArtifact(filePathOrOpts, opts = {}) {
  const isObjArg = filePathOrOpts && typeof filePathOrOpts === 'object' && !Array.isArray(filePathOrOpts);
  const filePath = isObjArg ? filePathOrOpts.filePath : filePathOrOpts;
  const merged = isObjArg ? filePathOrOpts : (opts && typeof opts === 'object' ? opts : {});
  const { targetBridge, rest, allowedRoots } = resolveStandaloneBridge(merged, 'registerArtifact');
  return targetBridge.registerArtifact({ ...rest, filePath, allowedRoots });
}

/**
 * Standalone helper to register a desktop artifact against an existing bridge
 * (`opts.bridge`) or a controlDir-backed artifact ledger.
 */
export function registerDesktopArtifact(filePathOrOpts, opts = {}) {
  const isObjArg = filePathOrOpts && typeof filePathOrOpts === 'object' && !Array.isArray(filePathOrOpts);
  const filePath = isObjArg ? filePathOrOpts.filePath : filePathOrOpts;
  const merged = isObjArg ? filePathOrOpts : (opts && typeof opts === 'object' ? opts : {});
  const { targetBridge, rest, allowedRoots } = resolveStandaloneBridge(merged, 'registerDesktopArtifact');
  return targetBridge.registerDesktopArtifact(filePath, { ...rest, allowedRoots });
}

/**
 * Standalone helper to explicitly re-verify an artifact against an existing
 * bridge (`opts.bridge`) or a controlDir-backed artifact ledger.
 */
export function reverifyArtifact(idOrRef, opts = {}) {
  const merged = opts && typeof opts === 'object' ? opts : {};
  const { targetBridge, rest, allowedRoots } = resolveStandaloneBridge(merged, 'reverifyArtifact');
  return targetBridge.reverifyArtifact(idOrRef, { ...rest, allowedRoots });
}

/**
 * Standalone helper to safely rename an artifact within the same directory while
 * preserving parentArtifactId lineage and MOTW/origin taint provenance.
 * Supports both `(idOrRef, newBasename, opts)` and `({ artifactId, newName, ... })`.
 */
export function renameArtifact(idOrRefOrOpts, newBasename, opts = {}) {
  const isObjArg = idOrRefOrOpts && typeof idOrRefOrOpts === 'object' && !Array.isArray(idOrRefOrOpts);
  const merged = isObjArg ? idOrRefOrOpts : (opts && typeof opts === 'object' ? opts : {});
  const { targetBridge, rest, allowedRoots } = resolveStandaloneBridge(merged, 'renameArtifact');
  if (isObjArg) {
    return targetBridge.renameArtifact({ ...rest, allowedRoots });
  }
  return targetBridge.renameArtifact(idOrRefOrOpts, newBasename, { ...rest, allowedRoots });
}
