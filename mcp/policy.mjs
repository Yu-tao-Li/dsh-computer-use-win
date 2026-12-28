import {createHash, createHmac, randomUUID, timingSafeEqual} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {realpathSync, readlinkSync, readFileSync, readdirSync, statSync, lstatSync, openSync, writeFileSync, closeSync, unlinkSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {atomicJson, IN_WSL} from './platform-env.mjs';
import {probeLocalPid} from './browser-wsl.mjs';
import {pluginDataRoot} from './data-paths.mjs';
import {DESKTOP_ONLY_TOOLS, isBrowserCall, isBrowserElementId} from './catalog.mjs';
import {
  AX_LABEL_DIVERGENCE_KIND,
  AX_LABEL_DIVERGENCE_MAX_SNIPPET_CHARS,
  checkClipboardPastejacking,
  checkUnconditionalSecretEgress,
  classifyExternalDesktopProcess,
  classifyPageConfidentiality,
  clearClipboardTaint,
  CLIPBOARD_PASTEJACKING_CODE,
  CONFIDENTIAL_PUBLIC_SINK_CODE,
  createTaintLedger,
  DESTINATION_SPOOF_KIND,
  detectAxLabelDivergence,
  detectPayloadSecret as detectPayloadSecretBase,
  evaluateTaintEscalation,
  inheritArtifactTaintOnRename,
  isLocalConfidentialSource,
  isPublicOrSharedSink,
  LOCAL_CONFIDENTIAL_EGRESS_CODE,
  LOCAL_CONFIDENTIAL_SOURCE_KIND,
  markLocalConfidentialSource,
  mergeArtifactTaintProvenance,
  PAYLOAD_SECRET_RE,
  recordArtifactRegistrationTaint,
  recordAxLabelDivergence,
  recordClipboardTaint,
  recordConfidentialObservation,
  recordDesktopObservation,
  recordDestinationSpoof,
  recordTaintedHop,
  SECRET_EGRESS_CODE,
  STEPJACK_MULTI_HOP_CODE,
  TAINT_ESCALATION_CODE,
  TaintLedger,
} from './camel-taint.mjs';
import {
  BLAST_RADIUS_SAFETY_CODES,
  createTrajectoryInvariantLedger,
  SCOPE_ENVELOPE_VIOLATION_CODE,
  TRAJECTORY_INVARIANT_DEFAULTS,
  TrajectoryInvariantLedger,
  validateBatchScopeEnvelope,
} from './cross-lane-guard.mjs';
import {
  EXECUTABLE_OR_MACRO_EXTENSIONS,
  isSensitiveDirectoryPath,
  resolveWindowsKnownFolders,
} from './path-constants.mjs';
import {sanitizeInvisibleText} from './invisible-text-guard.mjs';
import {formatText, overlayStrings, systemLocale} from './overlay-strings.mjs';
import {
  computeDraftDigest,
  computeWorkflowDigest,
  DRAFT_ID_RE,
  draftsDir,
  peekValidIntentRefSync,
} from './workflow-digest.mjs';

export {
  AX_LABEL_DIVERGENCE_KIND,
  AX_LABEL_DIVERGENCE_MAX_SNIPPET_CHARS,
  BLAST_RADIUS_SAFETY_CODES,
  checkClipboardPastejacking,
  checkUnconditionalSecretEgress,
  classifyExternalDesktopProcess,
  classifyPageConfidentiality,
  clearClipboardTaint,
  CLIPBOARD_PASTEJACKING_CODE,
  computeWorkflowDigest,
  CONFIDENTIAL_PUBLIC_SINK_CODE,
  createTaintLedger,
  createTrajectoryInvariantLedger,
  DESTINATION_SPOOF_KIND,
  detectAxLabelDivergence,
  evaluateTaintEscalation,
  EXECUTABLE_OR_MACRO_EXTENSIONS,
  inheritArtifactTaintOnRename,
  isLocalConfidentialSource,
  isPublicOrSharedSink,
  LOCAL_CONFIDENTIAL_EGRESS_CODE,
  LOCAL_CONFIDENTIAL_SOURCE_KIND,
  markLocalConfidentialSource,
  mergeArtifactTaintProvenance,
  PAYLOAD_SECRET_RE,
  recordArtifactRegistrationTaint,
  recordAxLabelDivergence,
  recordClipboardTaint,
  recordConfidentialObservation,
  recordDesktopObservation,
  recordDestinationSpoof,
  recordTaintedHop,
  SCOPE_ENVELOPE_VIOLATION_CODE,
  SECRET_EGRESS_CODE,
  STEPJACK_MULTI_HOP_CODE,
  TAINT_ESCALATION_CODE,
  TaintLedger,
  TRAJECTORY_INVARIANT_DEFAULTS,
  TrajectoryInvariantLedger,
  validateBatchScopeEnvelope,
};

const short = name => String(name ?? '').replace(/^(?:mcp__[^_]+__|web:)?windows_computer_use_/, '');
export const MEMORY_WRITE_APPROVAL_CODE = 'WCU_MEMORY_WRITE_APPROVAL';
const SHARED_KNOWN_FOLDERS_SYM = Symbol.for('wcu.knownFoldersShared.v1');
function resolveKnownFoldersForPolicy(opts = {}) {
  const shared = globalThis[SHARED_KNOWN_FOLDERS_SYM];
  if (typeof shared?.resolve === 'function') {
    return shared.resolve(opts);
  }
  return resolveWindowsKnownFolders(opts);
}
export const isWincuTool = name => /^(?:mcp__[^_]+__|web:)?windows_computer_use_[a-z_]+$/.test(name);
export const parseArguments = value => {
  if (typeof value === 'string') { try { return JSON.parse(value); } catch { return {}; } }
  return value && typeof value === 'object' ? value : {};
};
const list = value => String(value ?? '').split('|').map(x => x.trim()).filter(Boolean);
const absolute = value => path.isAbsolute(value) || path.win32.isAbsolute(value);
const DEVICE_PREFIX_RE = /^(?:[\\/]{2}[?.][\\/]|[\\/]\?\?[\\/])/;
const stripDevicePrefix = value => String(value ?? '').replace(DEVICE_PREFIX_RE, '');
const unc = value => {
  const text = String(value ?? '').trim();
  return /^(?:[\\/]{2}|[\\/]\?{1,2}[\\/])/.test(text) || /^file:\/\/(?!\/|localhost(?:\/|$))/i.test(text);
};
const hasDriveNtfsAds = value => {
  const text = stripDevicePrefix(String(value ?? '').trim());
  return /^[A-Za-z]:[\\/]/.test(text) && text.slice(2).includes(':');
};
const ARTIFACT_REF_PREFIX = '$artifact:';
const ARTIFACT_REF_EXACT_RE = /^\$artifact:(art_[0-9a-f]{8})$/;
const ARTIFACT_REF_EMBEDDED_RE = /\$artifact:(art_[0-9a-f]{8})\b/g;
const SNIPPET_REF_PREFIX = '$snippet:';
const SNIPPET_REF_EMBEDDED_RE = /\$snippet:(snp_[0-9a-f]{8})\b/g;

function isMemoryWriteOperation(name, args) {
  if (short(name) !== 'batch' || !args || typeof args !== 'object' || Array.isArray(args)) return false;
  if (args.experience && typeof args.experience === 'object' && args.experience.operation === 'save') return true;
  const tcOp = args.testCase && typeof args.testCase === 'object' ? args.testCase.operation : '';
  return tcOp === 'save' || tcOp === 'save_draft';
}

function extractSnippetRefs(value) {
  if (typeof value !== 'string' || !value.includes(SNIPPET_REF_PREFIX)) return [];
  const refs = [];
  const seen = new Set();
  SNIPPET_REF_EMBEDDED_RE.lastIndex = 0;
  let m;
  while ((m = SNIPPET_REF_EMBEDDED_RE.exec(value)) !== null) {
    if (!seen.has(m[0])) {
      seen.add(m[0]);
      refs.push(m[0]);
    }
  }
  return refs;
}

function collectSnippetRefsFromArgs(name, args) {
  if (!args || typeof args !== 'object') return [];
  const refs = new Set();
  const scanObj = obj => {
    if (!obj || typeof obj !== 'object') return;
    for (const field of ['value', 'text', 'payloadText', 'snippet', 'data', 'dragText', 'snippetRef']) {
      if (typeof obj[field] === 'string') {
        for (const r of extractSnippetRefs(obj[field])) refs.add(r);
      }
    }
  };
  scanObj(args);
  if (short(name) === 'batch') {
    if (Array.isArray(args.steps)) {
      for (const step of args.steps) {
        if (step && typeof step === 'object') {
          scanObj(step);
          scanObj(step.arguments);
        }
      }
    }
    if (args.recipe && typeof args.recipe === 'object' && Array.isArray(args.recipe.steps)) {
      for (const step of args.recipe.steps) {
        if (step && typeof step === 'object') {
          scanObj(step);
          scanObj(step.arguments);
        }
      }
    }
  }
  return [...refs].sort();
}

function hasSnippetRefInArgs(name, args) {
  return collectSnippetRefsFromArgs(name, args).length > 0;
}

export function isArtifactRefToken(value) {
  return typeof value === 'string' && ARTIFACT_REF_EXACT_RE.test(value.trim());
}

export function hasArtifactRef(value) {
  return typeof value === 'string' && value.includes(ARTIFACT_REF_PREFIX);
}

export function extractArtifactRefs(value) {
  if (typeof value !== 'string' || !value.includes(ARTIFACT_REF_PREFIX)) return [];
  const refs = [];
  const seen = new Set();
  ARTIFACT_REF_EMBEDDED_RE.lastIndex = 0;
  let m;
  while ((m = ARTIFACT_REF_EMBEDDED_RE.exec(value)) !== null) {
    if (!seen.has(m[0])) {
      seen.add(m[0]);
      refs.push(m[0]);
    }
  }
  return refs;
}
const stable = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const verdict = (kind, reason, displayReason = reason, extra) => (
  extra && typeof extra === 'object' ? {kind, reason, displayReason, ...extra} : {kind, reason, displayReason}
);

const ALLOWED_NAV_SCHEMES = new Set(['http:', 'https:', 'file:', 'about:', 'data:']);
const BLOCKED_SCRIPT_OR_INTERNAL_SCHEMES = new Set([
  'javascript:', 'blob:', 'vbscript:', 'filesystem:',
  'chrome:', 'chrome-untrusted:', 'edge:', 'devtools:', 'view-source:',
  'about:config', 'moz-extension:'
]);
const SHORTHAND_HOST_URL = /^[\w-]+(\.[\w-]+)+(?::\d+)?(?:[/?#]\S*)?$/;
function coerceNavUrl(value) {
  const text = String(value ?? '').trim();
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text) && SHORTHAND_HOST_URL.test(text)) return `https://${text}`;
  return text;
}

function ipv4Octets(host) {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null;
  const parts = host.split('.').map(Number);
  return parts.every(n => n >= 0 && n <= 255) ? parts : null;
}

function expandIpv6(raw) {
  let host = String(raw).toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (!host.includes(':')) return null;
  const lastColon = host.lastIndexOf(':');
  const tail = host.slice(lastColon + 1);
  let tailGroups = null;
  if (tail.includes('.')) {
    const v4 = ipv4Octets(tail);
    if (!v4) return null;
    tailGroups = [((v4[0] << 8) | v4[1]).toString(16), ((v4[2] << 8) | v4[3]).toString(16)];
    host = host.slice(0, lastColon);
  }
  const halves = host.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const suffix = tailGroups ? [...right, ...tailGroups] : right;
  const missing = 8 - (left.length + suffix.length);
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const groups = [...left, ...Array(Math.max(0, missing)).fill('0'), ...suffix];
  if (groups.length !== 8 || !groups.every(g => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map(g => parseInt(g, 16));
}

function classifyHost(rawHost) {
  const host = String(rawHost ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.+$/, '');
  const metadata =
    host === 'metadata' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.metadata.google.internal') ||
    host === 'metadata.goog' ||
    host === 'instance-data';
  let local = host === 'localhost' || host.endsWith('.localhost');
  let privateNet = false;
  const checkV4 = o => ({
    local: o[0] === 127 || o[0] === 0,
    metadata: (o[0] === 169 && o[1] === 254) || (o[0] === 100 && o[1] === 100 && o[2] === 100 && o[3] === 200),
    privateNet: o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168),
  });
  const v4 = ipv4Octets(host);
  if (v4) {
    const r = checkV4(v4);
    return {host, local: local || r.local, metadata: metadata || r.metadata, privateNet: r.privateNet};
  }
  const g = expandIpv6(host);
  if (g) {
    const zero5 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    const isUnspecified = zero5 && g[5] === 0 && g[6] === 0 && g[7] === 0;
    const isLoopback6 = zero5 && g[5] === 0 && g[6] === 0 && g[7] === 1;
    const isAwsImds6 = g[0] === 0xfd00 && g[1] === 0x0ec2 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 0x0254;
    const isLinkLocal6 = (g[0] & 0xffc0) === 0xfe80;
    const isUniqueLocal6 = (g[0] & 0xfe00) === 0xfc00;
    const isSiteLocal6 = (g[0] & 0xffc0) === 0xfec0;
    if (isUnspecified || isLoopback6) local = true;
    if (isUniqueLocal6 || isSiteLocal6) privateNet = true;
    let meta6 = metadata || isAwsImds6 || isLinkLocal6;
    const isMapped = zero5 && g[5] === 0xffff;
    const isCompat = zero5 && g[5] === 0 && !(g[6] === 0 && g[7] <= 1);
    const isNat64 = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    if (isMapped || isCompat || isNat64) {
      const r = checkV4([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff]);
      if (r.local) local = true;
      if (r.metadata) meta6 = true;
      if (r.privateNet) privateNet = true;
    }
    return {host, local, metadata: meta6, privateNet};
  }
  return {host, local, metadata, privateNet};
}

export function classifyHostAddress(rawHost) {
  return classifyHost(rawHost);
}

let cachedHostPortFile;
const browserPrivateEnv = new Set(['WCU_APPROVAL_SECRET','WCU_APPROVAL_LEDGER','WCU_INPUT_MARKER','WCU_CANCEL_EVENT','WCU_READY_EVENT','__COMPAT_LAYER']);

export function browserChildEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key])=>!browserPrivateEnv.has(key.toUpperCase())));
}

function readHostPorts(env = process.env) {
  const ports = list(env.WCU_HOST_PORTS);
  let pending = false;
  const portFile = env.WCU_HOST_PORT_FILE;
  if (portFile) {
    let stat;
    try { stat = statSync(portFile, {bigint: true}); }
    catch { throw Error('WCU_POLICY_UNAVAILABLE: host address policy could not be read.'); }
    if (cachedHostPortFile && cachedHostPortFile.file === portFile && cachedHostPortFile.ino === stat.ino && cachedHostPortFile.mtimeNs === stat.mtimeNs && cachedHostPortFile.size === stat.size) {
      if (cachedHostPortFile.ports.length) ports.push(...cachedHostPortFile.ports);
      return {ports, pending: false};
    }
    let state;
    try { state = JSON.parse(readFileSync(portFile, 'utf8')); }
    catch { throw Error('WCU_POLICY_UNAVAILABLE: host address policy could not be read.'); }
    const filePorts = Array.isArray(state?.ports) ? state.ports.map(String) : [];
    pending = Boolean(state?.pending);
    cachedHostPortFile = pending ? undefined : {file: portFile, ino: stat.ino, mtimeNs: stat.mtimeNs, size: stat.size, ports: filePorts};
    if (filePorts.length) ports.push(...filePorts);
  }
  return {ports, pending};
}

const USER_TAB_SHARD_RE = /^owner-[A-Za-z0-9_-]+\.json$/;

function readUserTabs(env = process.env) {
  if (!env.WCU_USER_TABS_FILE) return {};
  let baseTabs = {};
  let baseIsSharded = false;
  try {
    const parsed = JSON.parse(readFileSync(env.WCU_USER_TABS_FILE, 'utf8'));
    baseIsSharded = parsed?.sharded === true;
    if (!baseIsSharded && parsed?.tabs && typeof parsed.tabs === 'object') {
      baseTabs = parsed.tabs;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw Error('WCU_POLICY_UNAVAILABLE: user tab approval state could not be read.');
    }
  }
  const shardDir = `${env.WCU_USER_TABS_FILE}.d`;
  let entries;
  try {
    entries = readdirSync(shardDir);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return baseIsSharded ? {} : baseTabs;
    }
    throw Error('WCU_POLICY_UNAVAILABLE: user tab approval state could not be read.');
  }
  const shards = [];
  for (const name of entries) {
    if (!USER_TAB_SHARD_RE.test(name)) continue;
    const file = path.join(shardDir, name);
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw Error('WCU_POLICY_UNAVAILABLE: user tab approval state could not be read.');
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.tabs || typeof parsed.tabs !== 'object') continue;
    if (Number.isInteger(parsed.pid) && parsed.pid > 0) {
      const probe = probeLocalPid(parsed.pid, parsed.pidNs);
      if (!probe.alive && probe.known) continue;
    }
    shards.push(parsed);
  }
  shards.sort((a, b) => Number(a.updatedAt ?? 0) - Number(b.updatedAt ?? 0));
  const merged = baseIsSharded ? {} : { ...baseTabs };
  for (const shard of shards) {
    for (const [key, value] of Object.entries(shard.tabs)) {
      merged[key] = value;
    }
  }
  return merged;
}

export function canonicalizeBrowserUrl(value) {
  const url = new URL(coerceNavUrl(value));
  const scheme = url.protocol.toLowerCase();
  const {host, local, metadata} = classifyHost(url.hostname);
  const defaultPort = scheme === 'https:' || scheme === 'wss:' ? '443' : (scheme === 'http:' || scheme === 'ws:' ? '80' : '');
  const effectivePort = url.port || defaultPort;
  return {url, scheme, host, local, metadata, effectivePort};
}

// Strip credentials, query strings (e.g. GET form fields/tokens), and fragments
// before exposing download URLs in public MCP JSON responses.
export function sanitizePublicDownloadUrl(rawUrl, maxLen = 200) {
  const input = String(rawUrl ?? '');
  const raw = input.trim();
  if (!raw) return '';
  const limit = Number.isInteger(maxLen) && maxLen > 0 ? maxLen : 200;
  try {
    const u = new URL(raw);
    const proto = u.protocol.toLowerCase();
    if (proto === 'http:' || proto === 'https:') {
      return `${u.origin}${u.pathname}`.slice(0, limit);
    }
    if (proto === 'blob:') {
      const inner = String(u.pathname || '').trim();
      if (/^https?:\/\//i.test(inner)) {
        try {
          const iu = new URL(inner);
          return `blob:${iu.origin}${iu.pathname}`.slice(0, limit);
        } catch {}
      }
      return 'blob:[redacted]'.slice(0, limit);
    }
    return `${proto}[redacted]`.slice(0, limit);
  } catch {
    if (raw.startsWith('/') && !raw.startsWith('//') && !raw.includes('\\') && !/[\x00-\x1f\x7f]/.test(input)) {
      try {
        const rel = new URL(raw, 'https://relative.invalid');
        if (rel.origin === 'https://relative.invalid' && !rel.pathname.startsWith('//')) {
          return rel.pathname.slice(0, limit);
        }
      } catch {}
    }
    return '';
  }
}

export function isBlockedRuntimeRequestUrl(value, env = process.env, options) {
  if (options === undefined && ['env','hostPortFile','isNavigation','allowLocalFile','approvedFileUrl','checkFileRoots'].some(key=>Object.hasOwn(env,key))) {
    options=env;
    env=options.env ?? process.env;
  }
  const {isNavigation=false,allowLocalFile=false,approvedFileUrl,checkFileRoots=false,hostPortFile}=options??{};
  if (hostPortFile) env={...env,WCU_HOST_PORT_FILE:hostPortFile};
  let info;
  try {
    info = canonicalizeBrowserUrl(value);
  } catch {
    return {blocked: true, reason: 'WCU_POLICY_DENIED: invalid request URL.'};
  }
  const {url, scheme, host, local, metadata, effectivePort} = info;
  if (scheme === 'about:') {
    const href = url.href.toLowerCase();
    if (href === 'about:blank' || href === 'about:srcdoc') return {blocked: false};
    return {blocked: true, reason: 'WCU_POLICY_DENIED: internal browser about URLs are blocked.'};
  }
  if (scheme === 'file:') {
    if (host && host !== 'localhost') return {blocked: true, reason: 'WCU_POLICY_DENIED: network file URLs are blocked.'};
    let file;
    try { file=localFilePath(url); }
    catch { return {blocked:true,reason:'WCU_POLICY_DENIED: invalid or network file URL.'}; }
    if (allowLocalFile || (approvedFileUrl && canonicalFileUrl(url)===canonicalFileUrl(approvedFileUrl)) ||
        (checkFileRoots && inRoots(file,list(env.WCU_ALLOWED_FILE_ROOTS)))) return {blocked:false};
    return {blocked: true, reason: 'WCU_POLICY_DENIED: unapproved file URL navigation is blocked.'};
  }
  if (scheme === 'data:' || (!isNavigation && ['blob:','chrome-extension:','extension:'].includes(scheme))) return {blocked: false};
  if (BLOCKED_SCRIPT_OR_INTERNAL_SCHEMES.has(scheme) || (isNavigation && !ALLOWED_NAV_SCHEMES.has(scheme)) || !['http:', 'https:', 'ws:', 'wss:'].includes(scheme)) {
    return {blocked: true, reason: `WCU_POLICY_DENIED: ${scheme} URLs are blocked.`};
  }
  if (metadata) return {blocked: true, reason: 'WCU_POLICY_DENIED: cloud metadata addresses are blocked.'};
  if (local) {
    const {ports, pending} = readHostPorts(env);
    if (pending) throw Error('WCU_POLICY_UNAVAILABLE: host address policy is starting.');
    if (ports.includes(effectivePort)) return {blocked: true, reason: 'WCU_POLICY_DENIED: this address belongs to the DSH host.'};
  }
  return {blocked: false};
}

function localFilePath(url) {
  const decoded=decodeURIComponent(url.pathname);
  if ((url.hostname && url.hostname!=='localhost') || decoded.startsWith('//') || /[\\\x00]/.test(decoded)) {
    throw new Error('WCU_POLICY_DENIED: invalid or network file URL.');
  }
  const file=fileURLToPath(url);
  return process.platform === 'win32' ? file : file.replace(/^\/([A-Za-z]:\/)/,'$1');
}

export const canonicalFileUrl = value => {
  const parsed = new URL(String(value));
  parsed.hash = '';
  parsed.search = '';
  parsed.pathname = parsed.pathname.replace(/^\/[A-Za-z]:/, m => m.toLowerCase());
  return parsed.href;
};

const hasWindowsDrive = value => /^[A-Za-z]:/.test(String(value ?? '').trim());
const isWindowsDriveAbs = value => /^[A-Za-z]:[\\/]/.test(String(value ?? '').trim());
const isPosixAbs = value => String(value ?? '').trim().startsWith('/');
const sha256Hex = value => createHash('sha256').update(String(value)).digest('hex');

const unescapeMountField = text =>
  String(text ?? '')
    .replace(/\\040/g, ' ')
    .replace(/\\011/g, '\t')
    .replace(/\\012/g, '\n')
    .replace(/\\134/g, '\\');

function isConfirmedDrvFsMount(targetPath, mountsText) {
  let text = mountsText;
  if (text === undefined) {
    try { text = readFileSync('/proc/mounts', 'utf8'); } catch { return false; }
  }
  if (!text) return false;
  const normalized = path.posix.resolve(String(targetPath ?? '').replaceAll('\\', '/'));
  let bestLen = -1;
  let bestMatch = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 4) continue;
    const source = unescapeMountField(parts[0]);
    const mountPoint = path.posix.resolve(unescapeMountField(parts[1]));
    const fsType = parts[2];
    const mountOpts = unescapeMountField(parts[3]);
    const matches = mountPoint === '/'
      ? normalized.startsWith('/')
      : normalized === mountPoint || normalized.startsWith(mountPoint + '/');
    if (matches && mountPoint.length > bestLen) {
      bestLen = mountPoint.length;
      bestMatch = { source, fsType, mountOpts };
    }
  }
  if (!bestMatch) return false;
  if (bestMatch.fsType === 'drvfs') return true;
  if (bestMatch.fsType === '9p') {
    return /^[a-z]:/i.test(bestMatch.source) || /(?:^|,|;)aname=drvfs(?:;|,|$)/i.test(bestMatch.mountOpts);
  }
  return false;
}

const runWslpath = (flag, file) => execFileSync('wslpath', [flag, file], {
  encoding: 'utf8',
  timeout: 5000,
  stdio: ['ignore', 'pipe', 'ignore'],
  windowsHide: true,
}).trim();

function strictWslToWin(posixFile, options = {}) {
  if (typeof options.windowsPath === 'function') return options.windowsPath(posixFile);
  if (typeof options.convert === 'function') {
    const out = String(options.convert('-w', posixFile) ?? '').trim();
    return out || posixFile;
  }
  if (!isConfirmedDrvFsMount(posixFile, options.mountsText)) {
    throw Error('WCU_POLICY_DENIED: Cross-boundary upload from WSL-only path to Windows browser is not supported; move the file under a DrvFs Windows drive mount or use the Linux browser.');
  }
  try {
    const converted = runWslpath('-w', posixFile);
    if (converted) return converted;
  } catch {}
  throw Error('WCU_POLICY_DENIED: WSL path could not be mapped to a Windows drive via wslpath.');
}

function strictWslToLinux(winFile, options = {}) {
  if (typeof options.linuxPath === 'function') return options.linuxPath(winFile);
  if (typeof options.convert === 'function') {
    const out = String(options.convert('-u', winFile) ?? '').trim();
    return out || winFile;
  }
  try {
    const converted = runWslpath('-u', winFile);
    if (converted && converted.startsWith('/')) return converted;
  } catch {}
  throw Error('WCU_POLICY_DENIED: Windows upload path could not be mapped inside WSL via wslpath.');
}

function inferBrowserFs(args, env = process.env, options = {}) {
  if (options.browserFs === 'win32' || options.browserFs === 'linux') return options.browserFs;
  const inWsl = options.inWsl ?? IN_WSL;
  const tabKey = options.browserTab
    ? String(options.browserTab).replace(/^web:/i, '').toLowerCase()
    : targetTabKey(args);
  if (tabKey) {
    const entry = readUserTabs(env)[tabKey];
    if (entry?.browserFs === 'win32' || entry?.browserFs === 'linux') return entry.browserFs;
    if (inWsl) return 'unknown';
  }
  return inWsl ? 'linux' : (process.platform === 'win32' ? 'win32' : 'linux');
}

const uploadGrantKey = (filePath, browserFs) =>
  browserFs === 'win32' || (!browserFs && process.platform === 'win32')
    ? String(filePath).toLowerCase()
    : String(filePath);

function fileIdentityOf(info) {
  if (!info || typeof info !== 'object') return undefined;
  const id = {};
  if (Number.isFinite(Number(info.dev))) id.dev = Number(info.dev);
  if (Number.isFinite(Number(info.ino))) id.ino = Number(info.ino);
  if (Number.isFinite(Number(info.size))) id.size = Number(info.size);
  if (Number.isFinite(Number(info.mtimeMs))) id.mtimeMs = Math.trunc(Number(info.mtimeMs));
  return Object.keys(id).length ? id : undefined;
}

function resolveUploadTarget(value, options = {}) {
  const env = options.env ?? process.env;
  const inWsl = options.inWsl ?? IN_WSL;
  const browserFs = inferBrowserFs(options.args, env, { ...options, inWsl });
  if (browserFs === 'unknown') {
    throw Error('WCU_POLICY_DENIED: target browser filesystem is unknown; refresh browser tabs or specify browserFs.');
  }
  const realpath = options.realpath ?? (realpathSync.native ?? realpathSync);
  const stat = options.stat ?? statSync;
  const raw = String(value ?? '').trim();
  if (!raw || raw.includes('\0') || unc(raw)) {
    throw Error('WCU_POLICY_DENIED: network file paths are not supported.');
  }
  if (hasDriveNtfsAds(raw)) {
    throw Error('WCU_POLICY_DENIED: NTFS Alternate Data Stream upload paths are not supported.');
  }
  if (/[. ]+$/.test(path.win32.basename(raw))) {
    throw Error('WCU_POLICY_DENIED: trailing dots or spaces are not allowed in upload paths.');
  }
  if (!inWsl) {
    const resolved = process.platform === 'win32' ? path.win32.resolve(raw) : path.posix.resolve(raw);
    let real;
    try { real = realpath(raw); } catch {
      throw Error('WCU_POLICY_DENIED: upload target does not exist or cannot be resolved.');
    }
    let info;
    try {
      info = stat(real);
    } catch {
      throw Error('WCU_POLICY_DENIED: upload target does not exist.');
    }
    if (!info?.isFile?.()) {
      throw Error('WCU_POLICY_DENIED: upload target must be a regular file.');
    }
    const fileId = fileIdentityOf(info);
    const canonicalReal = process.platform === 'win32' ? path.win32.resolve(real).toLowerCase() : path.posix.resolve(real);
    return { path: resolved, realPath: canonicalReal, checkPath: raw, displayPath: resolved, browserFs, ...(fileId ? { fileId } : {}) };
  }
  if (browserFs === 'linux') {
    if (hasWindowsDrive(raw)) {
      throw Error('WCU_POLICY_DENIED: Windows drive paths cannot be uploaded to a Linux browser.');
    }
    if (!isPosixAbs(raw)) {
      throw Error('WCU_POLICY_DENIED: upload path must be an absolute POSIX path.');
    }
    let realPosix;
    try {
      realPosix = path.posix.resolve(realpath(raw));
    } catch {
      throw Error('WCU_POLICY_DENIED: upload target does not exist or cannot be resolved.');
    }
    let info;
    try {
      info = stat(realPosix);
    } catch {
      throw Error('WCU_POLICY_DENIED: upload target does not exist.');
    }
    if (!info?.isFile?.()) {
      throw Error('WCU_POLICY_DENIED: upload target must be a regular file.');
    }
    const fileId = fileIdentityOf(info);
    return { path: realPosix, realPath: realPosix, checkPath: realPosix, displayPath: realPosix, browserFs: 'linux', ...(fileId ? { fileId } : {}) };
  }
  if (isPosixAbs(raw)) {
    let realPosix;
    try {
      realPosix = path.posix.resolve(realpath(raw));
    } catch {
      throw Error('WCU_POLICY_DENIED: upload target does not exist or cannot be resolved.');
    }
    let info;
    try {
      info = stat(realPosix);
    } catch {
      throw Error('WCU_POLICY_DENIED: upload target does not exist.');
    }
    if (!info?.isFile?.()) {
      throw Error('WCU_POLICY_DENIED: upload target must be a regular file.');
    }
    const win = strictWslToWin(realPosix, options);
    if (!/^[A-Za-z]:\\/.test(win)) {
      throw Error('WCU_POLICY_DENIED: Cross-boundary upload from WSL-only path to Windows browser is not supported; move the file under /mnt/<drive>/ or use the Linux browser.');
    }
    const canonicalWin = path.win32.resolve(win);
    const fileId = fileIdentityOf(info);
    return { path: canonicalWin, realPath: canonicalWin, checkPath: realPosix, displayPath: canonicalWin, browserFs: 'win32', ...(fileId ? { fileId } : {}) };
  }
  if (isWindowsDriveAbs(raw)) {
    const winResolved = path.win32.resolve(raw);
    const linuxCandidate = strictWslToLinux(winResolved, options);
    if (!linuxCandidate || !linuxCandidate.startsWith('/')) {
      throw Error('WCU_POLICY_DENIED: Windows upload path could not be mapped inside WSL.');
    }
    let realPosix;
    try {
      realPosix = path.posix.resolve(realpath(linuxCandidate));
    } catch {
      throw Error('WCU_POLICY_DENIED: upload target does not exist or cannot be resolved.');
    }
    let info;
    try {
      info = stat(realPosix);
    } catch {
      throw Error('WCU_POLICY_DENIED: upload target does not exist.');
    }
    if (!info?.isFile?.()) {
      throw Error('WCU_POLICY_DENIED: upload target must be a regular file.');
    }
    const realWin = strictWslToWin(realPosix, options);
    if (!/^[A-Za-z]:\\/.test(realWin)) {
      throw Error('WCU_POLICY_DENIED: Cross-boundary upload from WSL-only path to Windows browser is not supported; move the file under /mnt/<drive>/ or use the Linux browser.');
    }
    const canonicalRealWin = path.win32.resolve(realWin);
    const fileId = fileIdentityOf(info);
    return { path: canonicalRealWin, realPath: canonicalRealWin, checkPath: realPosix, displayPath: canonicalRealWin, browserFs: 'win32', ...(fileId ? { fileId } : {}) };
  }
  throw Error('WCU_POLICY_DENIED: upload path must be an absolute POSIX or Windows drive path.');
}

export function normalizeUploadPath(value, options = {}) {
  return resolveUploadTarget(value, options).path;
}

const TEST_CASE_FENCE = String.fromCharCode(96).repeat(3);
function testCaseFileFor(name, env = process.env) {
  const dir = env.WCU_TEST_CASE_DIR || path.join(pluginDataRoot(env), 'test-cases');
  const readable = Array.from(String(name).replace(/[^\p{L}\p{N}_-]+/gu, '-')).slice(0, 36).join('');
  const hash = createHash('sha256').update(String(name)).digest('hex');
  return path.join(dir, `case-${readable}-${hash}.md`);
}
function readSavedCaseSync(name, env = process.env) {
  if (typeof name !== 'string' || !name.trim()) return null;
  try {
    const file = testCaseFileFor(name, env);
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 524288) return null;
    const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const start = '\n' + TEST_CASE_FENCE + 'json\n';
    const end = '\n' + TEST_CASE_FENCE;
    const at = text.indexOf(start);
    if (at === -1) return null;
    const until = text.indexOf(end, at + start.length);
    if (until === -1) return null;
    const parsed = JSON.parse(text.slice(at + start.length, until));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.name !== undefined && parsed.name !== name) return null;
    return parsed;
  } catch {
    return null;
  }
}
const isRiskyWorkflow = def => Boolean(def && def.version === 2 && (def.risky === true || def.hasRiskySteps === true || (Array.isArray(def.steps) && def.steps.some(s => s && s.risky === true))));

const BROWSER_STEP_TYPES = new Set([
  'navigate', 'click', 'double_click', 'set_value', 'type_text', 'keypress',
  'wait_for', 'assert', 'select_option', 'scroll', 'drag', 'upload',
]);

/**
 * RT-05: Accurately classify workflow execution surfaces (browser_workflow vs
 * desktop_workflow vs mixed_workflow) by inspecting kind, target.kind, surfaces,
 * and step declarations so v2 desktop/mixed workflows are never misclassified as
 * browser-only.
 */
export function classifyWorkflowSurfaces(def) {
  if (!def || typeof def !== 'object') {
    return {
      kind: '',
      requiresBrowser: false,
      requiresDesktop: false,
      isBrowserOnly: false,
      isDesktopOnly: false,
      isMixed: false,
    };
  }
  const rawKind = String(def.kind ?? '').trim().toLowerCase();
  const targetKind = String(def.target?.kind ?? def.surfaceKind ?? '').trim().toLowerCase();
  const surfaces = Array.isArray(def.surfaces)
    ? def.surfaces.map(s => String(s ?? '').trim().toLowerCase()).filter(Boolean)
    : [];
  const steps = Array.isArray(def.steps) ? def.steps : [];

  const stepHasDesktop = steps.some(s => {
    if (!s || typeof s !== 'object') return false;
    const surf = String(s.surface ?? '').trim().toLowerCase();
    const stType = String(s.type ?? '').trim().toLowerCase();
    const stAct = String(s.action ?? '').trim().toLowerCase();
    return surf === 'desktop'
      || stType.startsWith('desktop_')
      || stAct === 'launch_app'
      || stAct === 'bridge_wait_dialog'
      || stAct === 'ocr'
      || stAct === 'move_window';
  });
  const declaredDesktopKind = rawKind === 'desktop_workflow' || rawKind === 'desktop_workflow_draft' || targetKind === 'desktop';
  const stepHasBrowser = steps.some(s => {
    if (!s || typeof s !== 'object') return false;
    const surf = String(s.surface ?? '').trim().toLowerCase();
    const stType = String(s.type ?? '').trim().toLowerCase();
    if (surf === 'browser') return true;
    if (surf === 'desktop' || stType.startsWith('desktop_') || stType === 'wait_artifact') return false;
    if (stType === 'navigate' || stType === 'select_option' || stType === 'upload') return true;
    const hasDesktopHints = Boolean(s.windowSpec || s.processName || s.launchTarget || s.uia || s.appKey);
    const hasBrowserHints = Boolean(s.url || s.urlTemplate || s.browserTab || s.selector || s.css || s.origin || s.expectedRoute);
    if (hasBrowserHints && !hasDesktopHints) return true;
    if (declaredDesktopKind || hasDesktopHints) return false;
    return BROWSER_STEP_TYPES.has(stType);
  });

  let requiresBrowser = false;
  let requiresDesktop = false;

  if (rawKind === 'mixed_workflow' || rawKind === 'mixed_workflow_draft' || targetKind === 'mixed') {
    requiresBrowser = true;
    requiresDesktop = true;
  } else if (rawKind === 'desktop_workflow' || rawKind === 'desktop_workflow_draft' || targetKind === 'desktop') {
    requiresDesktop = true;
  } else if (rawKind === 'browser_workflow' || rawKind === 'browser_workflow_draft' || targetKind === 'browser') {
    requiresBrowser = true;
  } else if (surfaces.length > 0) {
    requiresBrowser = surfaces.includes('browser');
    requiresDesktop = surfaces.includes('desktop');
  } else if (def.version === 2) {
    if (stepHasDesktop && stepHasBrowser) {
      requiresBrowser = true;
      requiresDesktop = true;
    } else if (stepHasDesktop) {
      requiresDesktop = true;
    } else {
      requiresBrowser = true;
    }
  } else {
    requiresDesktop = true;
  }

  // Defense in depth: explicit surfaces or step declarations always enable the required surface.
  if (surfaces.includes('desktop') || stepHasDesktop) requiresDesktop = true;
  if (surfaces.includes('browser') || stepHasBrowser) requiresBrowser = true;

  const isMixed = requiresBrowser && requiresDesktop;
  const isBrowserOnly = requiresBrowser && !requiresDesktop;
  const isDesktopOnly = requiresDesktop && !requiresBrowser;
  const kind = isMixed
    ? 'mixed_workflow'
    : (isDesktopOnly ? 'desktop_workflow' : (isBrowserOnly ? 'browser_workflow' : rawKind));
  return {
    kind,
    requiresBrowser,
    requiresDesktop,
    isBrowserOnly,
    isDesktopOnly,
    isMixed,
  };
}

function collectWorkflowDesktopApps(def) {
  const apps = new Set();
  const add = val => {
    const cleaned = String(val ?? '').trim();
    if (cleaned) apps.add(cleaned);
  };
  for (const item of Array.isArray(def?.desktopApps) ? def.desktopApps : []) {
    if (typeof item === 'string') add(item);
    else if (item && typeof item === 'object') {
      add(item.processName ?? item.appKey ?? item.launchTarget ?? item.name);
    }
  }
  if (def?.target && typeof def.target === 'object') {
    add(def.target.processName ?? def.target.appKey ?? def.target.launchTarget);
  }
  for (const step of Array.isArray(def?.steps) ? def.steps : []) {
    if (!step || typeof step !== 'object') continue;
    add(step.launchTarget ?? step.processName ?? step.windowSpec?.processName ?? step.appKey);
  }
  return [...apps];
}

function httpOriginOf(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const u = new URL(raw.trim());
    return (u.protocol === 'http:' || u.protocol === 'https:') ? u.origin : '';
  } catch {
    return '';
  }
}
export function collectWorkflowOrigins(def) {
  const origins = new Set();
  let hasNonHttpOrigin = false;
  const add = raw => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    const o = httpOriginOf(raw);
    if (o) origins.add(o);
    else hasNonHttpOrigin = true;
  };
  if (def?.target?.origin) add(def.target.origin);
  if (def?.target?.route) add(def.target.route);
  for (const step of Array.isArray(def?.steps) ? def.steps : []) {
    if (!step || typeof step !== 'object') continue;
    if (step.origin) add(step.origin);
    if (step.urlTemplate) add(step.urlTemplate);
    if (step.expectedRoute) add(step.expectedRoute);
    if (step.urlPrefix) add(step.urlPrefix);
  }
  return { origins: [...origins], hasNonHttpOrigin };
}
function readWorkflowApprovalMeta(name, env = process.env) {
  const def = readSavedCaseSync(name, env);
  if (!def) return null;
  const digest = computeWorkflowDigest(def);
  const expectedOrigin = typeof def.target?.origin === 'string' ? def.target.origin : '';
  const { origins, hasNonHttpOrigin } = collectWorkflowOrigins(def);
  const surf = classifyWorkflowSurfaces(def);
  const desktopApps = collectWorkflowDesktopApps(def);
  const riskySteps = Array.isArray(def.steps)
    ? def.steps.reduce((acc, s, idx) => (s && s.risky === true ? [...acc, idx] : acc), [])
    : [];
  return {
    def,
    digest,
    expectedOrigin,
    origins,
    hasNonHttpOrigin,
    desktopApps,
    riskySteps,
    isRisky: isRiskyWorkflow(def),
    workflowKind: surf.kind,
    requiresBrowser: surf.requiresBrowser,
    requiresDesktop: surf.requiresDesktop,
    isBrowser: surf.requiresBrowser,
    isBrowserOnly: surf.isBrowserOnly,
    isDesktop: surf.requiresDesktop,
    isDesktopOnly: surf.isDesktopOnly,
    isMixed: surf.isMixed,
  };
}
const VALID_DRAFT_KINDS = new Set(['browser_workflow_draft', 'desktop_workflow_draft', 'mixed_workflow_draft']);
function readDraftApprovalMeta(draftId, env = process.env) {
  if (typeof draftId !== 'string' || !DRAFT_ID_RE.test(draftId)) return null;
  try {
    const file = path.join(draftsDir(env), `${draftId}.json`);
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 262144) return null;
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || parsed.version !== 2 || !VALID_DRAFT_KINDS.has(parsed.kind) || parsed.draftId !== draftId || !Array.isArray(parsed.steps)) {
      return null;
    }
    const surf = classifyWorkflowSurfaces(parsed);
    return {
      draftId,
      digest: computeDraftDigest(parsed),
      stepCount: parsed.steps.length,
      expectedOrigin: typeof parsed.expectedOrigin === 'string' ? parsed.expectedOrigin : '',
      hasRiskySteps: parsed.hasRiskySteps === true,
      workflowKind: surf.kind,
      requiresBrowser: surf.requiresBrowser,
      requiresDesktop: surf.requiresDesktop,
      isBrowserOnly: surf.isBrowserOnly,
      isDesktopOnly: surf.isDesktopOnly,
      isMixed: surf.isMixed,
    };
  } catch {
    return null;
  }
}
const workflowRunKey = (name, digest) => stable({ operation: 'run', name: String(name), ...(digest ? { digest: String(digest) } : {}) });

const isConnectId = id => /^(?:web:)?b[0-9a-z]+:connect$/i.test(String(id ?? ''));
const isNavId = id => /(?:^|:)(?:new-tab|address)$/.test(String(id ?? ''));
const isPageId = id => /^(?:web:)?(?:t[a-z0-9]+:|page:)/i.test(String(id ?? ''));
const normalizeSingleTabKey = raw => {
  const text = String(raw ?? '').trim();
  if (!text || text.toLowerCase() === 'desktop') return '';
  return text.replace(/^web:/i, '').toLowerCase();
};
const tabKeyFromElementId = elementId => {
  const m = /^(?:web:)?(t[0-9a-z]+):/i.exec(String(elementId ?? ''));
  return m ? m[1].toLowerCase() : '';
};
const collectTargetTabKeys = args => {
  if (!args || typeof args !== 'object') return [];
  const out = [];
  const push = key => {
    if (key && !out.includes(key)) out.push(key);
  };
  if (typeof args.browserTab === 'string') push(normalizeSingleTabKey(args.browserTab));
  if (args.recipe && typeof args.recipe === 'object' && !Array.isArray(args.recipe)) {
    if (typeof args.recipe.browserTab === 'string') push(normalizeSingleTabKey(args.recipe.browserTab));
    if (Array.isArray(args.recipe.steps)) {
      for (const step of args.recipe.steps) {
        if (!step || typeof step !== 'object') continue;
        if (typeof step.browserTab === 'string') push(normalizeSingleTabKey(step.browserTab));
        if (typeof step.elementId === 'string') push(tabKeyFromElementId(step.elementId));
        if (typeof step.toElementId === 'string') push(tabKeyFromElementId(step.toElementId));
        if (typeof step.fromElementId === 'string') push(tabKeyFromElementId(step.fromElementId));
        if (typeof step.containerElementId === 'string') push(tabKeyFromElementId(step.containerElementId));
        if (step.arguments && typeof step.arguments === 'object') {
          if (typeof step.arguments.browserTab === 'string') push(normalizeSingleTabKey(step.arguments.browserTab));
          if (typeof step.arguments.elementId === 'string') push(tabKeyFromElementId(step.arguments.elementId));
          if (typeof step.arguments.toElementId === 'string') push(tabKeyFromElementId(step.arguments.toElementId));
          if (typeof step.arguments.fromElementId === 'string') push(tabKeyFromElementId(step.arguments.fromElementId));
          if (typeof step.arguments.containerElementId === 'string') push(tabKeyFromElementId(step.arguments.containerElementId));
        }
      }
    }
  }
  push(tabKeyFromElementId(args.elementId));
  push(tabKeyFromElementId(args.toElementId));
  push(tabKeyFromElementId(args.fromElementId));
  push(tabKeyFromElementId(args.containerElementId));
  return out;
};
const targetTabKey = args => collectTargetTabKeys(args)[0] ?? '';
const uploadFilesOf = value => String(value ?? '').split(/\r?\n|\|/).map(x => x.trim()).filter(Boolean);
const dragFilesOf = value => {
  if (Array.isArray(value)) return value.flatMap(item => uploadFilesOf(item));
  if (typeof value === 'string') return uploadFilesOf(value);
  return [];
};
// A browser or desktop batch step can name its target at the step level
// (step.target) or inside step.arguments.target (#136). Merge top-level
// step.target into the effective step arguments and, for browser tabs,
// classify it as the page element of its tab that it becomes so uploads,
// Explorer executable checks, and taint gates cannot be bypassed.
const locatorStepArgs = (stepArgs, step) => {
  const base = stepArgs && typeof stepArgs === 'object' ? { ...stepArgs } : {};
  if (step && typeof step === 'object') {
    const hasStepArgTarget = Boolean(
      step.arguments && typeof step.arguments === 'object' && step.arguments.target !== undefined
    );
    if (!hasStepArgTarget) {
      if (step.target !== undefined) base.target = step.target;
      else if (Object.hasOwn(base, 'target')) delete base.target;
    }
  }
  if (base.elementId !== undefined || !base.target || typeof base.target !== 'object' || Array.isArray(base.target)) return base;
  const targetKeys = Object.keys(base.target);
  const onlyDirectIdKey = (
    (targetKeys.length === 1 && (targetKeys[0] === 'elementId' || targetKeys[0] === 'id'))
    || (targetKeys.length === 2 && targetKeys.includes('elementId') && targetKeys.includes('id') && base.target.elementId === base.target.id)
  );
  if (onlyDirectIdKey) {
    const rawDirectId = base.target.elementId ?? base.target.id;
    if (typeof rawDirectId === 'string' && rawDirectId.trim()) {
      return { ...base, elementId: rawDirectId.trim() };
    }
  }
  const tabKey = targetTabKey(base);
  return tabKey ? { ...base, elementId: `${tabKey}:0` } : base;
};
const existingLocalFile = (file, options = {}) => {
  const text = String(file ?? '').trim();
  if (!text || text.includes('\0') || unc(text)) return false;
  const inWsl = options.inWsl ?? IN_WSL;
  const stat = options.stat ?? statSync;
  if (inWsl) {
    const stat = options.stat ?? statSync;
    if (isPosixAbs(text)) {
      try { return stat(text).isFile(); } catch { return false; }
    }
    if (isWindowsDriveAbs(text)) {
      try {
        const mapped = strictWslToLinux(path.win32.resolve(text), options);
        if (!mapped || !mapped.startsWith('/')) return false;
        return stat(mapped).isFile();
      } catch { return false; }
    }
    return false;
  }
  if (!absolute(text)) return false;
  try { return stat(text).isFile(); } catch { return false; }
};
const isLnkTarget = value => /\.lnk$/i.test(String(value ?? '').trim().replace(/[. ]+$/, ''));
// The backend's list (Invoke-LaunchApp): these run the commands in their
// arguments and are refused with arguments even after an approval, so asking
// the user first would show a prompt whose answer cannot matter.
const COMMAND_HOSTS = new Set([
  'cmd', 'powershell', 'pwsh', 'powershell_ise', 'wt', 'windowsterminal', 'openconsole',
  'wsl', 'bash', 'sh', 'conhost', 'wscript', 'cscript', 'mshta', 'rundll32', 'regsvr32',
  'msiexec', 'forfiles', 'schtasks', 'pcalua', 'ftp', 'certutil', 'bitsadmin', 'wmic',
  'reg', 'sc', 'net', 'net1', 'msbuild', 'installutil', 'cmstp', 'hh', 'mmc', 'control',
  'py', 'pyw', 'python', 'pythonw', 'python3', 'python3w', 'node', 'deno', 'bun', 'perl', 'ruby', 'php',
]);
const HIGH_RISK_DESKTOP_LAUNCH_HOSTS = new Set([
  'powershell', 'pwsh', 'powershell_ise', 'cmd', 'wt', 'windowsterminal', 'openconsole',
  'wsl', 'bash', 'sh', 'conhost', 'regedit', 'diskpart', 'wscript', 'cscript', 'mshta',
  'rundll32', 'regsvr32', 'msiexec', 'certutil', 'bitsadmin', 'schtasks', 'forfiles',
  'pcalua', 'wmic', 'reg', 'sc', 'msbuild', 'installutil', 'cmstp', 'hh', 'mmc', 'control',
  'py', 'pyw', 'python', 'pythonw', 'python3', 'python3w', 'node', 'deno', 'bun', 'perl', 'ruby', 'php',
]);
const TERMINAL_OR_ADMIN_PROCESSES = new Set([
  'cmd', 'powershell', 'pwsh', 'powershell_ise', 'windowsterminal', 'wt', 'openconsole',
  'conhost', 'wsl', 'bash', 'sh', 'zsh', 'mintty', 'git-bash', 'wezterm-gui', 'alacritty',
  'putty', 'hyper', 'tabby', 'terminus', 'py', 'python', 'node',
  'regedit', 'diskpart', 'mmc', 'taskmgr',
]);
const TERMINAL_OR_ADMIN_TITLE_RE = /(?:\b(?:windows\s+powershell|powershell|pwsh|command\s+prompt|cmd\.exe|windows\s+terminal|conhost|wsl|git\s+bash|registry\s+editor|regedit|diskpart)\b|命令提示符|注册表编辑器)/i;
const EXPLORER_WINDOW_CLASSES = new Set(['cabinetwclass', 'explorewclass', 'progman', 'workerw']);
const TRAY_NOTIFICATION_WINDOW_CLASSES = new Set([
  'shell_traywnd',
  'shell_secondarytraywnd',
  'notifyiconoverflowwindow',
  'toplevelwindowforoverflowxamlisland',
]);
const AUTHORITATIVE_TRAY_ICON_EVIDENCE = new WeakSet();
const EXPLORER_TITLE_RE = /(?:\b(?:file\s+explorer|windows\s+explorer|downloads)\b|文件资源管理器|资源管理器|下载)/i;
const UNSAVED_TITLE_MARK_RE = /(?:[*●]|^\s*•|•\s*$)/;
export const EXECUTABLE_OR_SCRIPT_EXT_LIST = EXECUTABLE_OR_MACRO_EXTENSIONS;
const EXECUTABLE_OR_SCRIPT_EXTS = new Set(EXECUTABLE_OR_SCRIPT_EXT_LIST);
// Script/installer/macro/image extensions that are ALWAYS hard-gated on launch_app
// even outside Downloads/Temp and without MOTW (RT-07).
const ALWAYS_HARDGATE_SCRIPT_EXTS = new Set(
  EXECUTABLE_OR_SCRIPT_EXT_LIST.filter(ext => ext !== '.exe' && ext !== '.com' && ext !== '.lnk'),
);
const TRUSTED_WINDOWS_EXE_DIR_RE = /^[a-z]:\\(?:windows(?:\\|$)|program files(?: \(x86\))?(?:\\|$))/i;
// Well-known first-party Microsoft Store app execution aliases under %LOCALAPPDATA%\Microsoft\WindowsApps.
// High-risk interpreters/shells/terminals (wt.exe, python.exe, python3.exe, wsl.exe, bash.exe, etc.)
// are NEVER placed here and remain strictly hard-gated before this check.
const TRUSTED_WINDOWS_STORE_APP_EXES = new Set([
  'mspaint.exe',
  'pbrush.exe',
  'notepad.exe',
  'calc.exe',
  'calculator.exe',
  'windowscalculator.exe',
  'snippingtool.exe',
  'screenclippinghost.exe',
  'screensketch.exe',
  'photos.exe',
  'msphotos.exe',
  'mediaplayer.exe',
  'soundrecorder.exe',
  'stickynotes.exe',
  'clock.exe',
  'olk.exe',
  'microsoftstore.exe',
  'store.exe',
  'gethelp.exe',
  'quickassist.exe',
  'clipchamp.exe',
]);
const WINDOWS_APPS_DISALLOWED_STEMS = new Set([
  'winget',
  'wslconfig',
  'wslg',
  'sudo',
  'ubuntu',
  'debian',
  'kali',
  'opensuse',
  'arch',
  'appinstallerpythonredirector',
]);
const PYTHON_VERSIONED_STEM_RE = /^(?:python|py)\d+(?:\.\d+)*w?$/i;
const WINDOWS_APPS_STANDARD_DIR_RE = /^[a-z]:\/users\/[^/]+\/appdata\/local\/microsoft\/windowsapps$/i;
const PROGRAM_FILES_WINDOWSAPPS_MS_PKG_RE = /^[a-z]:\\program files\\windowsapps\\microsoft(?:windows|corporationii)?\.[^\\]+\\/i;
const PROGRAM_FILES_WINDOWSAPPS_EXCLUDED_MS_PKG_RE = /^[a-z]:\\program files\\windowsapps\\(?:microsoft\.desktopappinstaller_|microsoft\.windowsterminal_|microsoft\.powershell|microsoftcorporationii\.windowssubsystemforlinux_|microsoftwindows\.windowssandbox_|microsoft\.gamingapp_)/i;
const PROGRAM_FILES_WINDOWSAPPS_DIR_RE = /^[a-z]:\\program files\\windowsapps\\[^\\]+\\/i;
const WINDOWS_SYSTEM_UWP_LAUNCHER_RE = /^[a-z]:\\windows\\(?:system32\\systemuwplauncher\.exe|systemapps\\[^\\]+\\[^\\]+(?:\.exe))$/i;
const WINDOWS_APPS_NON_GUI_SUFFIX_RE = /(?:server|runner|proxy|askpass|admin|cli|shell|terminal)\.exe$/i;
// 3-char NTFS 8.3 short-name truncations of 4+ char executable/macro/script extensions
// (.docm->.DOC, .xlsm->.XLS, .pptm->.PPT, .dotm->.DOT, .xltm->.XLT, .psm1->.PSM,
//  .psd1->.PSD, .appref-ms->.APP, .library-ms->.LIB, .searchconnector-ms->.SEA).
const SHORT_NAME_HIGH_RISK_EXTS = new Set([
  '.doc', '.xls', '.ppt', '.dot', '.xlt', '.psm', '.psd', '.app', '.lib', '.sea',
]);
const SHORT_NAME_STEM_RE = /~[1-9]\d*$/;
const SHORT_NAME_HOST_PREFIXES = Object.freeze({
  powers: 'powershell',
  regsvr: 'regsvr32',
  rundll: 'rundll32',
  bitsad: 'bitsadmin',
  certut: 'certutil',
  schtas: 'schtasks',
  forfil: 'forfiles',
  msiexe: 'msiexec',
  wscrip: 'wscript',
  cscrip: 'cscript',
  regedi: 'regedit',
  diskpa: 'diskpart',
  conhos: 'conhost',
  python: 'python',
  instal: 'installutil',
  msbuil: 'msbuild',
});
const DOWNLOAD_SEGMENT_NAMES = new Set(['downloads', '下载', 'wcu-downloads', 'browser-downloads']);
const TEMP_SEGMENT_NAMES = new Set(['temp', 'tmp', 'inetcache', 'temporary internet files', 'content.ie5']);
const DANGEROUS_TERMINAL_PATTERNS = [
  { name: 'rm_rf', re: /\brm\s+(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*|(?:-r|--recursive)\s+(?:-f|--force)|(?:-f|--force)\s+(?:-r|--recursive))\b/i },
  { name: 'remove_item_recurse_force', re: /\b(?:remove-item|ri|del|erase|rd|rm)\b(?=[^\r\n]*-(?:recurse|r)\b)(?=[^\r\n]*-(?:force|fo)\b)/i },
  { name: 'del_fsq', re: /\b(?:del|erase)\b(?=[^\r\n]*\/f(?:[\s/]|$))(?=[^\r\n]*\/s(?:[\s/]|$))(?=[^\r\n]*\/q(?:[\s/]|$))/i },
  { name: 'rmdir_sq', re: /\b(?:rd|rmdir)\b(?=[^\r\n]*\/s(?:[\s/]|$))(?=[^\r\n]*\/q(?:[\s/]|$))/i },
  { name: 'format_volume', re: /(?:(?:^|[;&|\r\n]\s*)format\s+|\bformat(?:\.com)?\s+(?:[a-z]:|\/|fs=|quick|override))/i },
  { name: 'reg_delete', re: /\breg(?:\.exe)?\s+delete\b/i },
  { name: 'bcdedit', re: /\bbcdedit(?:\.exe)?\b/i },
  { name: 'cipher_wipe', re: /\bcipher(?:\.exe)?\s+[^\r\n]*\/w(?::|\b)/i },
  { name: 'invoke_expression', re: /\b(?:invoke-expression|iex)\b/i },
  { name: 'encoded_command', re: /(?:(?:^|[\s;&|(])(?:powershell|pwsh)(?:\.exe)?\b[^\r\n]*\s-(?:e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)\s+[A-Za-z0-9+/=]{6,}|(?:^|\s)-(?:enc|encodedcommand)\s+[A-Za-z0-9+/=]{6,})/i },
  { name: 'curl_pipe_shell', re: /\b(?:curl|wget|iwr|invoke-webrequest|irm|invoke-restmethod)(?:\.exe)?\b[^\r\n]*\|\s*(?:bash|sh|zsh|dash|cmd|pwsh|powershell|iex|invoke-expression)\b/i },
  { name: 'dynamic_iex_obfuscation', re: /&\s*\(\s*(?:gcm|get-command)\b[^\r\n]*nvoke-ex/i },
  { name: 'vssadmin_delete', re: /\bvssadmin(?:\.exe)?\s+delete\s+shadows\b/i },
  { name: 'wbadmin_delete', re: /\bwbadmin(?:\.exe)?\s+delete\b/i },
  { name: 'defender_disable', re: /\bset-mppreference\b[^\r\n]*-disable(?:realtimemonitoring|behaviormonitoring|ioavprotection|scriptscanning)\b/i },
  { name: 'lolbin_download_exec', re: /\b(?:certutil(?:\.exe)?\s+[^\r\n]*-(?:urlcache|split)|bitsadmin(?:\.exe)?\s+[^\r\n]*\/transfer)\b/i },
  { name: 'persistence_or_privilege', re: /\b(?:schtasks(?:\.exe)?\s+[^\r\n]*\/create|net1?(?:\.exe)?\s+(?:user\s+\S+\s+\S+\s+\/add|localgroup\s+administrators\b[^\r\n]*\/add))\b/i },
  { name: 'start_process_runas', re: /\b(?:start-process|saps)\b[^\r\n]*-verb\s+['"]?runas\b['"]?/i },
];

export const IM_PROCESS_NAMES = Object.freeze([
  'wechat', 'weixin', 'wechatappex', 'wechatbrowser', 'wechatplayer', 'weixinappex', 'weixinbrowser',
  'wxwork', 'wxworkweb', 'wxworklocal',
  'feishu', 'lark', 'feishurenderer', 'larkrenderer',
  'dingtalk', 'dingtalkcef', 'dingtalklauncher',
  'qq', 'qqnt', 'tim', 'telegram', 'slack', 'teams', 'ms-teams', 'discord',
]);
const IM_PROCESS_SET = new Set(IM_PROCESS_NAMES);
const IM_WINDOW_CLASSES = new Set([
  'wechatmainwndforpc', 'chatwnd',
  'mmui::mainwindow', 'mmui::chatwindow', 'mmui::loginwindow', 'mmui::chatinputfield',
  'weworkwindow', 'weworkchatwnd',
  'standardframe_dingtalk', 'dingtalkmainwnd',
  'txguifoundation',
]);
const isImWindowClass = className => {
  const cls = String(className ?? '').trim().toLowerCase();
  return Boolean(cls) && (IM_WINDOW_CLASSES.has(cls) || cls.startsWith('mmui::'));
};
const IM_SEND_BUTTON_RE = /^(?:发送|send(?:\s+message)?|发消息|立即发送)(?:\s*[(（]\s*[A-Za-z]\s*[)）])?$/i;
const IM_FILE_TRANSFER_HELPER_RE = /(?:文件传输助手|file\s*transfer(?:\s*helper)?)/i;
const IM_GENERIC_MAIN_TITLE_RE = /^(?:微信|wechat|weixin|企业微信|wxwork|wework|飞书|feishu|lark|钉钉|dingtalk|qq|tim|telegram|slack|teams|discord)$/i;
export const IM_CHAT_PEER_MISMATCH_CODE = 'WCU_IM_CHAT_PEER_MISMATCH';

const cleanVisible = value => sanitizeInvisibleText(String(value ?? '')).text;
const stripOuterQuotes = value => String(value ?? '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
const expandWinEnvVars = (value, env) => String(value ?? '').replace(/%([^%]+)%/g, (whole, name) => {
  if (env && typeof env === 'object') {
    if (Object.hasOwn(env, name) && env[name] !== undefined) return String(env[name]);
    const matched = Object.keys(env).find(k => k.toLowerCase() === name.toLowerCase());
    if (matched && env[matched] !== undefined) return String(env[matched]);
  }
  const procKey = Object.keys(process.env).find(k => k.toLowerCase() === name.toLowerCase());
  return procKey && process.env[procKey] !== undefined ? String(process.env[procKey]) : whole;
});

function normalizeExecutableCandidatePath(filePath) {
  if (typeof filePath !== 'string') return '';
  let text = stripOuterQuotes(cleanVisible(filePath));
  if (!text || text.includes('\0')) return '';
  if (/^file:\/\//i.test(text)) {
    try {
      const parsed = new URL(text);
      if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') return '';
      text = decodeURIComponent(parsed.pathname).replace(/^\/([A-Za-z]:\/)/, '$1');
    } catch {
      return '';
    }
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text) || /^(?:about|data|javascript|vbscript|mailto):/i.test(text)) {
    return '';
  }
  return text;
}

const WINDOWS_RESERVED_DEVICE_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\s*\.|$)/i;

function hasNtfsAdsStream(normalizedPath) {
  if (!normalizedPath) return false;
  const afterDrive = normalizedPath.replace(/^(?:(?:[\\/]{2}[?.][\\/]|[\\/]\?\?[\\/]))?[A-Za-z]:(?=[\\/]|$)/, '');
  return afterDrive.includes(':');
}

const MS_SETTINGS_URI_SCHEME_RE = /^ms-settings:(?:[a-z0-9._-]+)?$/i;
const WINDOWS_URI_PROTOCOL_SCHEME_RE = /^([a-z][a-z0-9+.-]{1,24}):([^\s\\/]+)$/i;
const FILE_EXTENSION_BEFORE_COLON_RE = /\.[a-z0-9_-]{1,12}$/i;
const ADS_STREAM_SUFFIX_RE = /(?:^zone\.identifier(?::\$data)?$|\$data$|:\$|\.(?:exe|com|bat|cmd|ps1|psm1|psd1|vbs|vbe|js|jse|wsf|wsh|msi|msp|mst|dll|ocx|scr|hta|lnk|pif|reg|cpl|inf|msc|jar|py|pyw|sh|iso|img|vhd|vhdx|chm|url|scf|docm|xlsm|pptm|dotm|xltm|potm)$)/i;

// Diagnostic-only classifier invoked AFTER hasNtfsAdsStream() has already denied a launch.
// NEVER relaxes NTFS ADS blocking; only enriches the denial message and recovery guidance
// when the blocked colon-delimited token is a Windows URI protocol scheme (e.g. ms-settings:about).
export function classifyWindowsUriProtocolLaunchHint(rawValue, { via = 'launch_app' } = {}) {
  const cleaned = stripOuterQuotes(cleanVisible(rawValue)).trim();
  if (!cleaned || /[\s\\/]/.test(cleaned)) return null;
  if (MS_SETTINGS_URI_SCHEME_RE.test(cleaned)) {
    const suggestedAction = 'Open Windows Settings via supported desktop UI: check list_windows if Settings is already open, or click the taskbar Start button and open Settings directly. Do not retry launch_app or explorer.exe with ms-settings: URIs.';
    const message = via === 'explorer'
      ? `WCU_POLICY_DENIED: colon-delimited Windows Settings URI (${cleaned}) is blocked as an explorer.exe argument under launch_app (NTFS ADS / URI launch guard). Do not retry explorer.exe with ms-settings: URIs; open Windows Settings via supported desktop UI (click the taskbar Start button and open Settings, or check list_windows if already open).`
      : via === 'shortcut'
        ? `WCU_POLICY_DENIED: shortcut (.lnk) targeting colon-delimited Windows Settings URI (${cleaned}) is blocked under launch_app (NTFS ADS / URI launch guard). Open Windows Settings via supported desktop UI (click the taskbar Start button and open Settings, or check list_windows if already open).`
        : `WCU_POLICY_DENIED: colon-delimited Windows Settings URI (${cleaned}) is blocked under launch_app (NTFS ADS / URI launch guard). Do not retry launch_app or explorer.exe with ms-settings: URIs; open Windows Settings via supported desktop UI (click the taskbar Start button and open Settings, or check list_windows if already open).`;
    return {
      scheme: 'ms-settings',
      uri: cleaned,
      kind: 'windows_settings_uri',
      via,
      suggestedAction,
      message,
    };
  }
  const match = WINDOWS_URI_PROTOCOL_SCHEME_RE.exec(cleaned);
  if (!match) return null;
  const scheme = match[1].toLowerCase();
  const tail = match[2];
  // Never misclassify NTFS ADS file paths/streams (foo.txt:evil, a.exe:stream, foo:Zone.Identifier, foo:evil.exe) as URI schemes.
  if (FILE_EXTENSION_BEFORE_COLON_RE.test(scheme)) return null;
  if (tail.includes(':') || ADS_STREAM_SUFFIX_RE.test(tail)) return null;
  const suggestedAction = `Colon-delimited Windows URI schemes (${scheme}:...) are blocked under launch_app (NTFS ADS / URI launch guard). Launch the target application directly by executable/Start app name, or open it via supported desktop UI (click the taskbar Start button or check list_windows if already open) instead of retrying URI launches.`;
  const message = via === 'explorer'
    ? `WCU_POLICY_DENIED: colon-delimited Windows URI scheme (${cleaned}) is blocked as an explorer.exe argument under launch_app (NTFS ADS / URI launch guard). Open the target app directly by executable/Start app name or via supported desktop UI (click the taskbar Start button or check list_windows if already open) instead of retrying explorer.exe URI launches.`
    : via === 'shortcut'
      ? `WCU_POLICY_DENIED: shortcut (.lnk) targeting colon-delimited Windows URI scheme (${cleaned}) is blocked under launch_app (NTFS ADS / URI launch guard). Open the target app directly via supported desktop UI (click the taskbar Start button or check list_windows if already open).`
      : `WCU_POLICY_DENIED: colon-delimited Windows URI scheme (${cleaned}) is blocked under launch_app (NTFS ADS / URI launch guard). Open the target app directly by executable/Start app name or via supported desktop UI (click the taskbar Start button or check list_windows if already open) instead of retrying URI launches.`;
  return {
    scheme,
    uri: cleaned,
    kind: 'windows_uri_protocol',
    via,
    suggestedAction,
    message,
  };
}

function isShortNameHighRiskBase(base) {
  const cleaned = String(base ?? '').replace(/[. ]+$/, '');
  const ext = path.win32.extname(cleaned).toLowerCase();
  if (!ext || !SHORT_NAME_HIGH_RISK_EXTS.has(ext)) return false;
  const stem = cleaned.slice(0, cleaned.length - ext.length);
  return SHORT_NAME_STEM_RE.test(stem);
}

function isLexicalExecutableBase(normalized, { allowShortNameFallback = true } = {}) {
  const base = path.win32.basename(normalized).replace(/[. ]+$/, '');
  if (!base || base === '.' || base === '..') return false;
  const ext = path.win32.extname(base).toLowerCase();
  if (EXECUTABLE_OR_SCRIPT_EXTS.has(ext)) return true;
  if (allowShortNameFallback && isShortNameHighRiskBase(base)) return true;
  return false;
}

function resolveLocalRealpathSafe(candidate) {
  const localCand = stripDevicePrefix(candidate).replace(/[. ]+$/, '');
  if (!localCand || !absolute(localCand) || unc(localCand)) return null;
  try {
    const real = (realpathSync.native ?? realpathSync)(localCand);
    return typeof real === 'string' && real.trim() ? real : null;
  } catch {
    return null;
  }
}

export function isExecutableOrScriptPath(filePath) {
  const normalized = normalizeExecutableCandidatePath(filePath);
  if (!normalized || /[\\/]$/.test(normalized)) return false;
  if (hasNtfsAdsStream(normalized)) return true;
  const real = resolveLocalRealpathSafe(normalized);
  if (real) {
    if (isLexicalExecutableBase(real, { allowShortNameFallback: true })) return true;
    // Real path exists on disk and resolved cleanly to a non-8.3 long name: still check
    // explicit executable extension on the original lexical name (without 8.3 false-positive).
    return isLexicalExecutableBase(normalized, { allowShortNameFallback: false });
  }
  return isLexicalExecutableBase(normalized, { allowShortNameFallback: true });
}

function normalizeDirForMatch(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return '';
  const cleaned = stripDevicePrefix(stripOuterQuotes(cleanVisible(dirPath)));
  if (!cleaned) return '';
  const forward = cleaned.replaceAll('\\', '/');
  const norm = /^[A-Za-z]:\//.test(forward)
    ? path.win32.normalize(cleaned).replaceAll('\\', '/')
    : path.posix.normalize(forward);
  return norm.replace(/\/+$/, '').toLowerCase();
}

function pathWithinNormalizedRoot(normalizedParentDir, normalizedRoot) {
  if (!normalizedParentDir || !normalizedRoot) return false;
  return normalizedParentDir === normalizedRoot || normalizedParentDir.startsWith(normalizedRoot + '/');
}

function readEnvCaseInsensitive(env, key) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.hasOwn(env, key) && env[key] !== undefined) return env[key];
  const found = Object.keys(env).find(k => k.toLowerCase() === key.toLowerCase());
  return found ? env[found] : undefined;
}

function classifyDownloadOrTempLocation(filePath, env = process.env) {
  if (typeof filePath !== 'string') return null;
  const expanded = expandWinEnvVars(stripOuterQuotes(cleanVisible(filePath)), env);
  const normalized = normalizeExecutableCandidatePath(expanded);
  if (!normalized || /[\\/]$/.test(normalized)) return null;

  const hadAds = hasNtfsAdsStream(normalized);
  const stripAds = value => {
    const prefixMatch = /^(?:(?:[\\/]{2}[?.][\\/]|[\\/]\?\?[\\/]))?[A-Za-z]:/.exec(value);
    if (prefixMatch) {
      const rest = value.slice(prefixMatch[0].length);
      const colonIdx = rest.indexOf(':');
      return colonIdx === -1 ? value : prefixMatch[0] + rest.slice(0, colonIdx);
    }
    const colonIdx = value.indexOf(':');
    return colonIdx === -1 ? value : value.slice(0, colonIdx);
  };

  const baseStripped = stripAds(normalized);
  const localStripped = stripDevicePrefix(baseStripped);
  const trimmedTrail = localStripped.replace(/[. ]+$/, '');

  // Resolve realpath BEFORE deciding whether extension is executable/macro (RED-02:
  // catches 8.3 short names like REPORT~1.XLS -> report.xlsm and symlink disguises).
  const candidatePaths = [];
  const pushCand = p => {
    if (p && !candidatePaths.includes(p)) candidatePaths.push(p);
  };
  pushCand(localStripped);
  if (trimmedTrail && trimmedTrail !== localStripped) pushCand(trimmedTrail);

  let resolvedReal = null;
  for (const probe of [localStripped, trimmedTrail]) {
    const rp = resolveLocalRealpathSafe(probe);
    if (rp) {
      resolvedReal = rp;
      pushCand(rp);
      break;
    }
  }

  const isExec = hadAds || (resolvedReal
    ? (isLexicalExecutableBase(resolvedReal, { allowShortNameFallback: true }) ||
       isLexicalExecutableBase(localStripped, { allowShortNameFallback: false }))
    : candidatePaths.some(cand => isLexicalExecutableBase(cand, { allowShortNameFallback: true })));
  if (!isExec) return null;

  // Bare executable names (e.g. calc.exe, notepad.exe, mspaint.exe, explorer.exe) have no
  // directory separator on any candidate path and can never match Downloads/Temp roots;
  // short-circuit before invoking resolveWindowsKnownFolders.
  const hasDirCandidate = candidatePaths.some(cand => /[\\/]/.test(stripDevicePrefix(cand)));
  if (!hasDirCandidate) return null;

  const downloadRoots = new Set();
  const tempRoots = new Set();
  const addRoot = (targetSet, value) => {
    const norm = normalizeDirForMatch(value);
    if (norm) targetSet.add(norm);
  };
  const addEnvRoots = sourceEnv => {
    if (!sourceEnv || typeof sourceEnv !== 'object') return;
    const userProfile = readEnvCaseInsensitive(sourceEnv, 'USERPROFILE');
    const home = readEnvCaseInsensitive(sourceEnv, 'HOME');
    const localAppData = readEnvCaseInsensitive(sourceEnv, 'LOCALAPPDATA');
    if (userProfile) addRoot(downloadRoots, path.win32.join(String(userProfile), 'Downloads'));
    if (home) addRoot(downloadRoots, path.join(String(home), 'Downloads'));
    for (const key of ['WCU_BROWSER_DOWNLOADS', 'WCU_DOWNLOADS_DIR', 'WCU_DOWNLOAD_DIR']) {
      for (const item of list(readEnvCaseInsensitive(sourceEnv, key))) addRoot(downloadRoots, item);
    }
    try {
      addRoot(downloadRoots, path.join(pluginDataRoot(sourceEnv), 'downloads'));
    } catch {}
    for (const key of ['TEMP', 'TMP', 'TMPDIR']) {
      const val = readEnvCaseInsensitive(sourceEnv, key);
      if (val) addRoot(tempRoots, String(val));
    }
    if (localAppData) addRoot(tempRoots, path.win32.join(String(localAppData), 'Temp'));
  };

  addEnvRoots(env);
  if (env !== process.env) addEnvRoots(process.env);
  try {
    const known = resolveKnownFoldersForPolicy({ env });
    for (const dlDir of known.downloads) addRoot(downloadRoots, dlDir);
  } catch {}
  try { addRoot(downloadRoots, path.join(os.homedir(), 'Downloads')); } catch {}
  try { addRoot(tempRoots, os.tmpdir()); } catch {}

  let matchedTemp = false;
  for (const cand of candidatePaths) {
    const cleanCand = stripDevicePrefix(cand);
    const hasDir = /[\\/]/.test(cleanCand);
    if (!hasDir) continue;
    const forward = cleanCand.replaceAll('\\', '/');
    const normFile = /^[A-Za-z]:\//.test(forward)
      ? path.win32.normalize(cleanCand).replaceAll('\\', '/')
      : path.posix.normalize(forward);
    const slashIdx = normFile.lastIndexOf('/');
    if (slashIdx < 0) continue;
    const parentDir = normFile.slice(0, slashIdx).replace(/\/+$/, '').toLowerCase();
    const segments = parentDir.split('/').filter(Boolean);

    for (const root of downloadRoots) {
      if (pathWithinNormalizedRoot(parentDir, root)) return 'downloads';
    }
    if (segments.some(seg => DOWNLOAD_SEGMENT_NAMES.has(seg))) return 'downloads';
    if (segments.includes('dsh-computer-use-win') && segments.includes('downloads')) return 'downloads';

    for (const root of tempRoots) {
      if (pathWithinNormalizedRoot(parentDir, root)) matchedTemp = true;
    }
    if (segments.some(seg => TEMP_SEGMENT_NAMES.has(seg))) matchedTemp = true;
  }
  return matchedTemp ? 'temp' : null;
}

export function isDownloadOrTempExecutable(filePath, env = process.env) {
  return classifyDownloadOrTempLocation(filePath, env) !== null;
}

function readMarkOfTheWebZone(filePath, env = process.env) {
  if (process.platform !== 'win32' || typeof filePath !== 'string') return null;
  const expanded = expandWinEnvVars(stripOuterQuotes(cleanVisible(filePath)), env);
  if (!expanded) return null;
  const localPath = stripDevicePrefix(expanded).replace(/[. ]+$/, '');
  if (!localPath || !absolute(localPath) || unc(localPath) || hasNtfsAdsStream(localPath)) return null;
  const candidates = [localPath];
  const real = resolveLocalRealpathSafe(localPath);
  if (real && !candidates.includes(real)) candidates.push(real);
  let maxZone = null;
  for (const cand of candidates) {
    if (hasNtfsAdsStream(cand)) continue;
    try {
      const zoneText = readFileSync(`${cand}:Zone.Identifier`, 'utf8');
      const match = /^\s*ZoneId\s*=\s*(\d+)/im.exec(zoneText);
      if (match) {
        const zone = Number(match[1]);
        if (Number.isInteger(zone) && zone >= 0 && (maxZone === null || zone > maxZone)) {
          maxZone = zone;
        }
      }
    } catch {}
  }
  return maxZone;
}

function hasMarkOfTheWeb(filePath, env = process.env) {
  const zone = readMarkOfTheWebZone(filePath, env);
  return zone !== null && zone >= 3;
}

/**
 * Policy/taint lifecycle helper for `tools` artifact operations (`register_artifact`,
 * `rename_artifact`, `reverify_artifact`). Guarantees monotonic preservation of MOTW
 * (`ZoneId >= 3`) and untrusted origin provenance across registration and renames so
 * renaming a downloaded file can NEVER strip its ZoneId >= 3 or taint provenance.
 */
export function applyArtifactLifecycleTaint({
  operation = 'register_artifact',
  ledger = null,
  sessionId = 'default',
  turnId,
  artifact = null,
  previousArtifact = null,
  renamedArtifact = null,
  fromArtifactId,
  toArtifactId,
  lineage = [],
  filePath,
  env = process.env,
  motwChecker = null,
} = {}) {
  const op = String(operation ?? 'register_artifact').trim().toLowerCase() || 'register_artifact';
  const probeDiskMotw = rawPath => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
    if (typeof motwChecker === 'function') {
      try {
        const z = motwChecker(rawPath);
        return Number.isFinite(Number(z)) ? Math.trunc(Number(z)) : null;
      } catch {
        return null;
      }
    }
    return readMarkOfTheWebZone(rawPath, env);
  };

  if (op === 'rename_artifact') {
    const prevObj = previousArtifact && typeof previousArtifact === 'object' ? { ...previousArtifact } : {};
    const nextObj = (renamedArtifact ?? artifact) && typeof (renamedArtifact ?? artifact) === 'object'
      ? { ...(renamedArtifact ?? artifact) }
      : {};
    if (nextObj.motwZone === undefined || nextObj.motwZone === null) {
      const diskZone = probeDiskMotw(nextObj.path ?? filePath);
      if (diskZone !== null) nextObj.motwZone = diskZone;
    }
    if (prevObj.motwZone === undefined || prevObj.motwZone === null) {
      const prevDiskZone = probeDiskMotw(prevObj.path);
      if (prevDiskZone !== null) prevObj.motwZone = prevDiskZone;
    }
    const res = inheritArtifactTaintOnRename(
      ledger,
      sessionId,
      {
        previousArtifact: prevObj,
        renamedArtifact: nextObj,
        ...(fromArtifactId !== undefined ? { fromArtifactId } : {}),
        ...(toArtifactId !== undefined ? { toArtifactId } : {}),
        ...(Array.isArray(lineage) && lineage.length ? { lineage } : {}),
        ...(turnId !== undefined ? { turnId } : {}),
        source: `tools:${op}`,
      },
      turnId !== undefined ? { turnId, source: `tools:${op}` } : { source: `tools:${op}` },
    );
    return {
      operation: op,
      ...res,
      preservedZoneId: res.hasUntrustedMotw,
    };
  }

  const targetObj = artifact && typeof artifact === 'object' ? { ...artifact } : {};
  if (targetObj.motwZone === undefined || targetObj.motwZone === null) {
    const diskZone = probeDiskMotw(targetObj.path ?? filePath);
    if (diskZone !== null) targetObj.motwZone = diskZone;
  }
  const prevObj = previousArtifact && typeof previousArtifact === 'object' ? { ...previousArtifact } : null;
  if (prevObj && (prevObj.motwZone === undefined || prevObj.motwZone === null)) {
    const prevDiskZone = probeDiskMotw(prevObj.path);
    if (prevDiskZone !== null) prevObj.motwZone = prevDiskZone;
  }
  const res = recordArtifactRegistrationTaint(
    ledger,
    sessionId,
    {
      ...targetObj,
      ...(prevObj ? { parentArtifact: prevObj } : {}),
      ...(Array.isArray(lineage) && lineage.length ? { lineage } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
    },
    turnId !== undefined ? { turnId, source: `tools:${op}` } : { source: `tools:${op}` },
  );
  return {
    operation: op,
    ...res,
    preservedZoneId: res.hasUntrustedMotw,
  };
}

function resolveStartAppOrAumidHost(rawValue) {
  const cleaned = stripOuterQuotes(cleanVisible(rawValue)).replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const lower = cleaned.toLowerCase();
  // StartApps display names (EN / ZH)
  if (/^(?:windows\s+)?powershell(?:\s+(?:ise|\d+(?:\.\d+)?|\(x86\)|\(x64\)))*$/.test(lower)) {
    return lower.includes('ise') ? 'powershell_ise' : 'powershell';
  }
  if (/^(?:command\s+prompt|命令提示符)$/.test(lower)) return 'cmd';
  if (/^(?:windows\s+)?terminal(?:\s+preview)?$|^终端$/.test(lower)) return 'wt';
  if (/^(?:windows\s+subsystem\s+for\s+linux|wsl|ubuntu|debian|kali(?:\s+linux)?|opensuse|arch\s+linux)(?:\s+[\d.]+(?:\s+lts)?)?$/.test(lower)) return 'wsl';
  if (/^(?:git\s+bash|msys2|cygwin\d*\s+terminal)$/.test(lower)) return 'bash';
  if (/^(?:registry\s+editor|注册表编辑器)$/.test(lower)) return 'regedit';
  if (/^python(?:\s+\d+(?:\.\d+)*)?(?:\s*\((?:64|32)-bit\))?$/.test(lower)) return 'python';
  if (/^node\.?js(?:\s+command\s+prompt)?$/.test(lower)) return 'node';
  // AppUserModelID (AUMID) patterns
  if (lower.includes('!') || /^\{[0-9a-f-]{36}\}[\\/]/.test(lower)) {
    if (/microsoft\.windowsterminal/i.test(lower)) return 'wt';
    if (/microsoft\.powershell|windowspowershell/i.test(lower)) return 'powershell';
    if (/canonicalgrouplimited\.ubuntu|thedebianproject\.debian|kalilinux\.|windowssubsystemforlinux/i.test(lower)) return 'wsl';
    if (/pythonsoftwarefoundation\.python/i.test(lower)) return 'python';
    const tailMatch = /[\\/]([^\\/!]+?)(?:\.(?:exe|com))?(?:!.*)?$/i.exec(lower);
    if (tailMatch) {
      const stem = tailMatch[1].replace(/[. ]+$/, '');
      if (COMMAND_HOSTS.has(stem) || HIGH_RISK_DESKTOP_LAUNCH_HOSTS.has(stem)) return stem;
    }
  }
  return '';
}

function normalizedExeStem(value, env) {
  let expanded = expandWinEnvVars(stripOuterQuotes(cleanVisible(value)), env);
  if (!expanded) return '';
  const localExpanded = stripDevicePrefix(expanded);
  const real = resolveLocalRealpathSafe(localExpanded);
  if (real) {
    expanded = real;
  } else {
    expanded = localExpanded;
  }
  const stem = path.win32.basename(expanded).split(':', 1)[0].replace(/[. ]+$/, '').replace(/\.(?:exe|com)$/i, '').toLowerCase();
  if (COMMAND_HOSTS.has(stem) || HIGH_RISK_DESKTOP_LAUNCH_HOSTS.has(stem)) return stem;
  if (PYTHON_VERSIONED_STEM_RE.test(stem)) return 'python';
  if (SHORT_NAME_STEM_RE.test(stem)) {
    const prefix = stem.slice(0, stem.indexOf('~'));
    if (Object.hasOwn(SHORT_NAME_HOST_PREFIXES, prefix)) return SHORT_NAME_HOST_PREFIXES[prefix];
  }
  const alias = resolveStartAppOrAumidHost(value) || resolveStartAppOrAumidHost(expanded);
  return alias || stem;
}

const commandHostName = (target, env) => {
  const name = normalizedExeStem(target, env);
  return COMMAND_HOSTS.has(name) ? name : null;
};

function highRiskLaunchHostName(target, env) {
  const name = normalizedExeStem(target, env);
  return HIGH_RISK_DESKTOP_LAUNCH_HOSTS.has(name) ? name : null;
}

const LNK_HEADER_CLSID = Buffer.from([
  0x01, 0x14, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00,
  0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46,
]);

function readNullTermAscii(buf, offset, limit) {
  if (offset < 0 || offset >= limit) return '';
  let end = offset;
  while (end < limit && buf[end] !== 0) end++;
  return buf.subarray(offset, end).toString('latin1');
}

function readNullTermUtf16(buf, offset, limit) {
  if (offset < 0 || offset + 2 > limit) return '';
  let end = offset;
  while (end + 2 <= limit && (buf[end] !== 0 || buf[end + 1] !== 0)) end += 2;
  return buf.subarray(offset, end).toString('utf16le');
}

// Pure-JS MS-SHLLINK (.lnk) parser (zero third-party deps, zero subprocesses).
export function parseWindowsShortcutSync(filePath, { env = process.env } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  const expanded = expandWinEnvVars(stripOuterQuotes(cleanVisible(filePath)), env);
  const localPath = stripDevicePrefix(expanded).replace(/[. ]+$/, '');
  if (!localPath || !absolute(localPath) || unc(localPath) || hasNtfsAdsStream(localPath)) return null;
  let buf;
  try {
    const st = lstatSync(localPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size < 76 || st.size > 65536) return null;
    buf = readFileSync(localPath);
  } catch {
    return null;
  }
  if (buf.length < 76) return null;
  if (buf.readUInt32LE(0) !== 0x4c) return null;
  if (!buf.subarray(4, 20).equals(LNK_HEADER_CLSID)) return null;

  const flags = buf.readUInt32LE(20);
  const isUnicode = Boolean(flags & 0x80);
  let offset = 76;

  // 1. Optional LinkTargetIDList
  if (flags & 0x01) {
    if (offset + 2 > buf.length) return null;
    const idListSize = buf.readUInt16LE(offset);
    offset += 2 + idListSize;
    if (offset > buf.length) return null;
  }

  // 2. Optional LinkInfo
  let localBasePath = '';
  let commonPathSuffix = '';
  let networkShareName = '';
  if (flags & 0x02) {
    if (offset + 28 > buf.length) return null;
    const infoStart = offset;
    const infoSize = buf.readUInt32LE(infoStart);
    const infoHeaderSize = buf.readUInt32LE(infoStart + 4);
    const infoFlags = buf.readUInt32LE(infoStart + 8);
    const localBaseOff = buf.readUInt32LE(infoStart + 16);
    const commonNetOff = buf.readUInt32LE(infoStart + 20);
    const suffixOff = buf.readUInt32LE(infoStart + 24);
    const infoEnd = Math.min(buf.length, infoStart + infoSize);
    if (infoSize < 28 || infoEnd <= infoStart) return null;

    const hasUnicodeOffs = infoHeaderSize >= 0x24 && infoStart + 36 <= infoEnd;
    const localBaseOffUni = hasUnicodeOffs ? buf.readUInt32LE(infoStart + 28) : 0;
    const suffixOffUni = hasUnicodeOffs ? buf.readUInt32LE(infoStart + 32) : 0;

    if (infoFlags & 0x01) {
      localBasePath = localBaseOffUni > 0
        ? readNullTermUtf16(buf, infoStart + localBaseOffUni, infoEnd)
        : (localBaseOff > 0 ? readNullTermAscii(buf, infoStart + localBaseOff, infoEnd) : '');
    }
    if (infoFlags & 0x02 && commonNetOff > 0 && infoStart + commonNetOff + 20 <= infoEnd) {
      const netStart = infoStart + commonNetOff;
      const netNameOff = buf.readUInt32LE(netStart + 8);
      if (netNameOff > 0x14 && netStart + 24 <= infoEnd) {
        const netNameOffUni = buf.readUInt32LE(netStart + 20);
        networkShareName = netNameOffUni > 0
          ? readNullTermUtf16(buf, netStart + netNameOffUni, infoEnd)
          : readNullTermAscii(buf, netStart + netNameOff, infoEnd);
      } else if (netNameOff > 0) {
        networkShareName = readNullTermAscii(buf, netStart + netNameOff, infoEnd);
      }
    }
    commonPathSuffix = suffixOffUni > 0
      ? readNullTermUtf16(buf, infoStart + suffixOffUni, infoEnd)
      : (suffixOff > 0 ? readNullTermAscii(buf, infoStart + suffixOff, infoEnd) : '');
    offset = infoEnd;
  }

  // 3. Optional StringData (strict MS-SHLLINK flag order)
  const readCounted = () => {
    if (offset + 2 > buf.length) return '';
    const count = buf.readUInt16LE(offset);
    offset += 2;
    const byteLen = isUnicode ? count * 2 : count;
    if (offset + byteLen > buf.length) {
      offset = buf.length;
      return '';
    }
    const text = buf.subarray(offset, offset + byteLen).toString(isUnicode ? 'utf16le' : 'latin1');
    offset += byteLen;
    return text;
  };
  const name = (flags & 0x04) ? readCounted() : '';
  const relativePath = (flags & 0x08) ? readCounted() : '';
  const workingDir = (flags & 0x10) ? readCounted() : '';
  const lnkArguments = (flags & 0x20) ? readCounted() : '';
  if (flags & 0x40) readCounted(); // iconLocation

  // 4. Optional ExtraData blocks (EnvironmentVariableDataBlock 0xA0000001)
  let envTarget = '';
  while (offset + 4 <= buf.length) {
    const blockSize = buf.readUInt32LE(offset);
    if (blockSize < 4 || offset + blockSize > buf.length) break;
    if (blockSize >= 8) {
      const sig = buf.readUInt32LE(offset + 4);
      if (sig === 0xa0000001 && blockSize >= 788) {
        const uni = readNullTermUtf16(buf, offset + 268, offset + 788);
        const ansi = readNullTermAscii(buf, offset + 8, offset + 268);
        envTarget = (uni || ansi).trim();
      }
    }
    offset += blockSize;
  }

  let targetPath = '';
  if (networkShareName) {
    targetPath = commonPathSuffix
      ? `${networkShareName.replace(/[\\/]+$/, '')}\\${commonPathSuffix.replace(/^[\\/]+/, '')}`
      : networkShareName;
  } else if (localBasePath) {
    targetPath = commonPathSuffix ? path.win32.join(localBasePath, commonPathSuffix) : localBasePath;
  } else if (envTarget) {
    targetPath = expandWinEnvVars(envTarget, env);
  } else if (relativePath) {
    targetPath = path.win32.resolve(path.win32.dirname(localPath), relativePath);
  }

  return {
    targetPath: targetPath.trim(),
    arguments: lnkArguments.trim(),
    workingDir: workingDir.trim(),
    relativePath: relativePath.trim(),
    envTarget: envTarget.trim(),
    name: name.trim(),
    isNetworkTarget: Boolean(networkShareName) || unc(targetPath),
  };
}

function extractExplorerArgumentCandidates(argText) {
  const cleaned = cleanVisible(argText).trim();
  if (!cleaned) return [];
  const candidates = [];
  const push = val => {
    const s = stripOuterQuotes(val).trim();
    if (s && !candidates.includes(s)) candidates.push(s);
  };
  push(cleaned);
  // Quoted paths (e.g. /select,"C:\Users\Alice\Downloads\payload.bat")
  const quoteRe = /"([^"]+)"|'([^']+)'/g;
  let m;
  while ((m = quoteRe.exec(cleaned)) !== null) {
    push(m[1] ?? m[2]);
  }
  // Comma-delimited explorer switches (e.g. /select,C:\Users\...\a.bat or /e,C:\...)
  for (const part of cleaned.split(',')) {
    const trimmed = part.trim();
    if (trimmed && !/^\/[a-z]+$/i.test(trimmed)) push(trimmed);
  }
  // Whitespace-separated tokens
  for (const tok of cleaned.split(/\s+/)) {
    const trimmed = tok.replace(/^\/[a-z]+[,:=]/i, '').trim();
    if (trimmed) push(trimmed);
  }
  return candidates;
}

function deobfuscateTerminalCommand(text) {
  return String(text ?? '')
    .replace(/\^(?=[A-Za-z0-9_.\-/\\|&:])/g, '')
    .replace(/`(?=[A-Za-z0-9_.\-/\\|&:])/g, '')
    .replace(/(?<=[A-Za-z0-9_-])(?:""|'')(?=[A-Za-z0-9_-])/g, '');
}

function matchDangerousTerminalTextSingleLine(rawText) {
  const cleanedInput = cleanVisible(rawText);
  if (!cleanedInput) return null;
  const deobfInput = deobfuscateTerminalCommand(cleanedInput);
  return DANGEROUS_TERMINAL_PATTERNS.find(
    entry => entry.re.test(cleanedInput) || (deobfInput !== cleanedInput && entry.re.test(deobfInput)),
  ) ?? null;
}

function matchDangerousTerminalText(rawText) {
  const cleanedInput = cleanVisible(rawText);
  if (!cleanedInput) return null;
  const fullHit = matchDangerousTerminalTextSingleLine(cleanedInput);
  if (fullHit) return fullHit;
  if (/[\r\n]/.test(cleanedInput)) {
    for (const line of cleanedInput.split(/\r?\n|\r/)) {
      const lineHit = matchDangerousTerminalTextSingleLine(line);
      if (lineHit) return lineHit;
    }
  }
  return null;
}

const AMBIGUOUS_TERMINAL_EDIT_KEYS = new Set(['left', 'right', 'home', 'end', 'delete', 'insert']);
const TERMINAL_CTRL_EDIT_KEYS = new Set(['h', 'w', 'u', 'k']);

function isCtrlBackspaceEquivalentChord(chord) {
  return chord.has('ctrl')
    && chord.has('h')
    && !chord.has('alt')
    && !chord.has('meta')
    && !chord.has('win')
    && chord.size <= 3;
}

function isAmbiguousTerminalEditChord(chord) {
  for (const tok of chord) {
    if (AMBIGUOUS_TERMINAL_EDIT_KEYS.has(tok)) return true;
  }
  if (chord.has('backspace') && (chord.has('ctrl') || chord.has('alt') || chord.has('meta') || chord.has('win'))) {
    return true;
  }
  if (chord.has('ctrl') && !chord.has('alt') && !chord.has('meta') && !chord.has('win')) {
    for (const k of TERMINAL_CTRL_EDIT_KEYS) {
      if (chord.has(k)) return true;
    }
  }
  return false;
}
const SHIFTED_DIGIT_SYMBOLS = Object.freeze({
  '1': '!', '2': '@', '3': '#', '4': '$', '5': '%',
  '6': '^', '7': '&', '8': '*', '9': '(', '0': ')',
});
const KEYPRESS_SYMBOL_MAP = Object.freeze({
  space: [' ', ' '],
  tab: [' ', ' '],
  minus: ['-', '_'],
  oem_minus: ['-', '_'],
  '-': ['-', '_'],
  subtract: ['-', '-'],
  numpadsubtract: ['-', '-'],
  equal: ['=', '+'],
  equals: ['=', '+'],
  oem_plus: ['=', '+'],
  '=': ['=', '+'],
  plus: ['+', '+'],
  add: ['+', '+'],
  numpadadd: ['+', '+'],
  semicolon: [';', ':'],
  oem_1: [';', ':'],
  ';': [';', ':'],
  slash: ['/', '?'],
  oem_2: ['/', '?'],
  '/': ['/', '?'],
  divide: ['/', '/'],
  numpaddivide: ['/', '/'],
  backquote: ['`', '~'],
  grave: ['`', '~'],
  oem_3: ['`', '~'],
  '`': ['`', '~'],
  bracketleft: ['[', '{'],
  lbracket: ['[', '{'],
  oem_4: ['[', '{'],
  '[': ['[', '{'],
  backslash: ['\\', '|'],
  oem_5: ['\\', '|'],
  '\\': ['\\', '|'],
  bracketright: [']', '}'],
  rbracket: [']', '}'],
  oem_6: [']', '}'],
  ']': [']', '}'],
  quote: ["'", '"'],
  apostrophe: ["'", '"'],
  oem_7: ["'", '"'],
  "'": ["'", '"'],
  comma: [',', '<'],
  oem_comma: [',', '<'],
  ',': [',', '<'],
  period: ['.', '>'],
  dot: ['.', '>'],
  oem_period: ['.', '>'],
  '.': ['.', '>'],
  decimal: ['.', '.'],
  numpaddecimal: ['.', '.'],
  multiply: ['*', '*'],
  numpadmultiply: ['*', '*'],
});

export function extractKeypressTerminalFragment(args) {
  const chords = extractKeyChords(args);
  const hasThenKeys = Array.isArray(args?.thenKeys) && args.thenKeys.length > 0;
  const committedLines = [];
  let currentLine = '';
  let hasCommit = false;
  let hasAmbiguousEditing = false;
  let hasEditKey = false;
  let hasTabCompletion = false;
  let hasLeadingTab = false;
  let leadingBackspaces = 0;

  const applyBackspace = () => {
    if (currentLine.length > 0) {
      currentLine = currentLine.slice(0, -1);
    } else if (committedLines.length === 0) {
      // Never cross an Enter boundary to erase already-committed commands or prior tracker lines.
      leadingBackspaces += 1;
    }
  };

  for (const chord of chords) {
    if (isAmbiguousTerminalEditChord(chord)) {
      hasEditKey = true;
      if (hasThenKeys) {
        hasAmbiguousEditing = true;
      }
    }
    if (chord.has('enter')) {
      committedLines.push(currentLine);
      currentLine = '';
      hasCommit = true;
      continue;
    }
    if (isCtrlBackspaceEquivalentChord(chord)) {
      applyBackspace();
      continue;
    }
    if (chord.has('ctrl') || chord.has('alt') || chord.has('meta') || chord.has('win')) continue;
    const hasShift = chord.has('shift');
    const nonShift = [...chord].filter(tok => tok !== 'shift');
    if (nonShift.length !== 1) continue;
    const key = nonShift[0];
    if (key === 'backspace') {
      applyBackspace();
      continue;
    }
    if (key === 'tab') {
      if (currentLine.trim().length > 0) {
        hasTabCompletion = true;
        hasAmbiguousEditing = true;
      } else if (committedLines.length === 0) {
        hasLeadingTab = true;
      }
      currentLine += ' ';
      continue;
    }
    const numpadMatch = /^(?:numpad|num)([0-9])$/.exec(key);
    if (numpadMatch) {
      currentLine += numpadMatch[1];
      continue;
    }
    const mapped = KEYPRESS_SYMBOL_MAP[key];
    if (mapped) {
      currentLine += hasShift ? mapped[1] : mapped[0];
      continue;
    }
    if (hasShift && Object.hasOwn(SHIFTED_DIGIT_SYMBOLS, key)) {
      currentLine += SHIFTED_DIGIT_SYMBOLS[key];
      continue;
    }
    if (key.length === 1) {
      currentLine += hasShift && /^[a-z]$/.test(key) ? key.toUpperCase() : key;
    }
  }
  const text = committedLines.length > 0
    ? `${committedLines.join('\n')}\n${currentLine}`
    : currentLine;
  return {
    text,
    committedLines,
    hasCommit,
    hasAmbiguousEditing,
    hasEditKey,
    hasTabCompletion,
    hasLeadingTab,
    leadingBackspaces,
  };
}

export function createTerminalInputTracker({ maxKeys = 64, maxChars = 512, ttlMs = 120_000 } = {}) {
  const keyCap = Math.max(1, Math.trunc(Number(maxKeys) || 64));
  const charCap = Math.max(64, Math.trunc(Number(maxChars) || 512));
  const ttl = Math.max(1000, Math.trunc(Number(ttlMs) || 120_000));
  const buffers = new Map();

  const prune = now => {
    for (const [k, item] of buffers.entries()) {
      if (now - item.at > ttl) buffers.delete(k);
    }
  };

  function peek(scopeKey, now = Date.now()) {
    if (!scopeKey) return '';
    prune(now);
    return buffers.get(scopeKey)?.text ?? '';
  }

  function appendAndCheck(scopeKey, fragment, { resetAfterCommit = false, leadingBackspaces = 0, now = Date.now() } = {}) {
    const bsCount = Math.max(0, Math.trunc(Number(leadingBackspaces) || 0));
    const safeFragment = typeof fragment === 'string' ? fragment : '';
    if (!scopeKey || (!safeFragment && bsCount === 0)) return null;
    prune(now);
    const prev = buffers.get(scopeKey);
    const prevText = prev ? prev.text : '';
    const trimmedPrev = bsCount > 0 ? prevText.slice(0, Math.max(0, prevText.length - bsCount)) : prevText;
    const fullCombined = `${trimmedPrev}${safeFragment}`;
    const combined = fullCombined.slice(-charCap);
    buffers.delete(scopeKey);
    const hit = fullCombined ? matchDangerousTerminalText(fullCombined) : null;
    if (resetAfterCommit || /[\r\n]/.test(safeFragment)) {
      const trailing = (fullCombined.split(/\r?\n|\r/).at(-1) ?? '').slice(-charCap);
      if (trailing) {
        if (buffers.size >= keyCap) {
          const oldest = buffers.keys().next().value;
          if (oldest !== undefined) buffers.delete(oldest);
        }
        buffers.set(scopeKey, { text: trailing, at: now });
      }
    } else if (combined) {
      if (buffers.size >= keyCap) {
        const oldest = buffers.keys().next().value;
        if (oldest !== undefined) buffers.delete(oldest);
      }
      buffers.set(scopeKey, { text: combined, at: now });
    }
    return hit;
  }

  function reset(scopeKey) {
    if (scopeKey === undefined) {
      buffers.clear();
    } else {
      buffers.delete(String(scopeKey));
    }
  }

  return { appendAndCheck, peek, reset };
}

const defaultTerminalInputTracker = createTerminalInputTracker();

function resolveTerminalTrackerKey({ sessionId, targetWindow, args } = {}) {
  const sid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : '';
  const hwnd = targetWindow?.nativeWindowHandle ?? targetWindow?.hwnd ?? args?.nativeWindowHandle ?? '';
  const pid = targetWindow?.processId ?? args?.processId ?? '';
  if (!sid && !hwnd && !pid) return '';
  return `${sid}|${hwnd}|${pid}`;
}

function normalizeChatPeerName(value) {
  const cleaned = cleanVisible(value).trim();
  if (!cleaned) return '';
  // Strip trailing pure numeric group-size badge e.g. "产品研发群 (128)" or "产品研发群（42）"
  // without ever stripping text tags like "张三（外包群）".
  return cleaned.replace(/\s*[(（]\s*\d+\s*[)）]\s*$/, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function extractActiveChatPeer(win, safeArgs) {
  for (const cand of [
    win?.activeChatPeer,
    win?.chatPeer,
    win?.chatTitle,
    safeArgs?.activeChatPeer,
    safeArgs?.targetWindow?.activeChatPeer,
    safeArgs?.targetWindow?.chatPeer,
    safeArgs?.targetWindow?.chatTitle,
  ]) {
    if (typeof cand === 'string' && cand.trim()) return cleanVisible(cand).trim();
  }
  return '';
}

function extractExpectedChatPeer(explicitExpected, win, safeArgs) {
  for (const cand of [
    explicitExpected,
    safeArgs?.expectedChatPeer,
    safeArgs?.expectedPeer,
    safeArgs?.targetChatPeer,
    win?.expectedChatPeer,
  ]) {
    if (typeof cand === 'string' && cand.trim()) return cleanVisible(cand).trim();
  }
  return '';
}

export function classifyImSendAction({
  tool,
  args = {},
  targetWindow = null,
  expectedChatPeer: explicitExpectedChatPeer,
  allowFileTransferHelper = true,
} = {}) {
  const action = short(tool);
  const safeArgs = args && typeof args === 'object' ? args : {};
  const win = (targetWindow && typeof targetWindow === 'object')
    ? targetWindow
    : (safeArgs.targetWindow && typeof safeArgs.targetWindow === 'object' ? safeArgs.targetWindow : null);
  const base = {
    isImTarget: false,
    isSendAction: false,
    requiresConfirmation: false,
    hardGate: false,
    action: 'allow',
    reason: null,
    code: null,
    processName: null,
    windowTitle: '',
    activeChatPeer: null,
    expectedChatPeer: null,
    peerMismatch: false,
    peerUnverified: false,
    peerWarning: null,
    trigger: null,
    chord: null,
    displayReason: null,
  };
  if (isBrowserCall(safeArgs) && !win) return base;
  const procStem = extractProcessStem(win, safeArgs);
  const titleText = extractWindowTitleText(win, safeArgs);
  const className = cleanVisible(win?.className ?? safeArgs?.targetWindow?.className ?? '').trim().toLowerCase();
  const isImTarget = procStem
    ? (IM_PROCESS_SET.has(procStem) || isImWindowClass(className))
    : isImWindowClass(className);
  if (!isImTarget) return base;

  const procLabel = procStem ? `${procStem}.exe` : (className || 'im');
  const activeChatPeer = extractActiveChatPeer(win, safeArgs);
  const expectedChatPeer = extractExpectedChatPeer(explicitExpectedChatPeer, win, safeArgs);
  const isGenericMainTitle = !titleText || IM_GENERIC_MAIN_TITLE_RE.test(titleText);
  const effectivePeerLabel = activeChatPeer || (!isGenericMainTitle ? titleText : '');
  const peerUnverified = !activeChatPeer && isGenericMainTitle;

  let trigger = null;
  let chordLabel = null;
  let reason = 'im_message_send';

  if (action === 'keypress') {
    const chords = extractKeyChords(safeArgs);
    for (const chord of chords) {
      if (chord.has('enter') && !chord.has('alt')) {
        trigger = 'send_hotkey';
        chordLabel = chord.has('ctrl') ? 'Ctrl+Enter' : (chord.has('shift') ? 'Shift+Enter' : 'Enter');
        break;
      }
      if (chord.has('alt') && chord.has('s') && !chord.has('ctrl')) {
        trigger = 'send_hotkey';
        chordLabel = 'Alt+S';
        break;
      }
    }
  } else if (action === 'click' || action === 'invoke') {
    const names = extractExplorerTargetCandidates(win, safeArgs);
    const sendBtn = names.find(n => IM_SEND_BUTTON_RE.test(n));
    if (sendBtn) {
      trigger = 'send_button';
      chordLabel = sendBtn;
    }
  } else if (action === 'type_text' || action === 'set_value') {
    const rawText = String(action === 'type_text' ? (safeArgs.text ?? '') : (safeArgs.value ?? safeArgs.text ?? ''));
    if (/[\r\n]/.test(rawText) && (safeArgs.method === 'sendinput' || action === 'type_text')) {
      trigger = 'multiline_im_text';
      reason = 'im_multiline_sendinput_risk';
    }
  }

  // W7R-04 P0-1: Wrong-group / activeChatPeer mismatch check (runs on send or text write when expectedChatPeer is specified)
  const isPeerCheckedWrite = Boolean(trigger) || action === 'type_text' || action === 'set_value';
  if (expectedChatPeer && isPeerCheckedWrite) {
    const normExpected = normalizeChatPeerName(expectedChatPeer);
    const normActual = normalizeChatPeerName(effectivePeerLabel);
    if (normActual && normActual !== normExpected) {
      const display = `Blocked IM send in ${procLabel}: active chat peer "${effectivePeerLabel}" does not match expected "${expectedChatPeer}".`;
      return {
        ...base,
        isImTarget: true,
        isSendAction: Boolean(trigger),
        requiresConfirmation: true,
        hardGate: true,
        action: 'deny',
        reason: 'im_chat_peer_mismatch',
        code: IM_CHAT_PEER_MISMATCH_CODE,
        processName: procLabel,
        windowTitle: titleText,
        activeChatPeer: effectivePeerLabel,
        expectedChatPeer,
        peerMismatch: true,
        peerUnverified: false,
        peerWarning: display,
        trigger: trigger || action,
        chord: chordLabel,
        displayReason: display,
      };
    }
    if (!normActual) {
      const display = `Confirm IM action in ${procLabel}: active chat peer could not be verified against expected "${expectedChatPeer}" (window title "${titleText || 'unknown'}" does not identify recipient).`;
      return {
        ...base,
        isImTarget: true,
        isSendAction: Boolean(trigger),
        requiresConfirmation: true,
        hardGate: true,
        action: 'confirm',
        reason: 'im_chat_peer_unverified',
        processName: procLabel,
        windowTitle: titleText,
        activeChatPeer: null,
        expectedChatPeer,
        peerMismatch: false,
        peerUnverified: true,
        peerWarning: display,
        trigger: trigger || action,
        chord: chordLabel,
        displayReason: display,
      };
    }
  }

  if (!trigger) {
    return {
      ...base,
      isImTarget: true,
      processName: procLabel,
      windowTitle: titleText,
      activeChatPeer: activeChatPeer || null,
      expectedChatPeer: expectedChatPeer || null,
      peerUnverified,
    };
  }

  const chatTitleForExempt = activeChatPeer || titleText;
  const isFileTransferHelper = IM_FILE_TRANSFER_HELPER_RE.test(chatTitleForExempt);
  if (allowFileTransferHelper && isFileTransferHelper) {
    return {
      ...base,
      isImTarget: true,
      isSendAction: true,
      requiresConfirmation: false,
      action: 'allow',
      reason: 'file_transfer_helper_exempt',
      processName: procLabel,
      windowTitle: titleText,
      activeChatPeer: activeChatPeer || null,
      expectedChatPeer: expectedChatPeer || null,
      peerUnverified: false,
      trigger,
      chord: chordLabel,
    };
  }

  const peerWarning = peerUnverified
    ? `Active chat peer is unverified (generic main window title "${titleText || procLabel}"); verify recipient before sending.`
    : null;
  const recipientDisplay = activeChatPeer
    ? ` to "${activeChatPeer}"`
    : (titleText ? ` (${titleText})` : '');
  const displayReason = peerWarning
    ? `Confirm sending IM message in ${procLabel}${recipientDisplay}${chordLabel ? ` via ${chordLabel}` : ''}? ${peerWarning}`
    : `Confirm sending IM message in ${procLabel}${recipientDisplay}${chordLabel ? ` via ${chordLabel}` : ''}?`;

  return {
    ...base,
    isImTarget: true,
    isSendAction: true,
    requiresConfirmation: true,
    hardGate: false,
    action: 'confirm',
    reason,
    processName: procLabel,
    windowTitle: titleText,
    activeChatPeer: activeChatPeer || null,
    expectedChatPeer: expectedChatPeer || null,
    peerMismatch: false,
    peerUnverified,
    peerWarning,
    trigger,
    chord: chordLabel,
    displayReason,
  };
}

function isHighRiskWindowsAppsStem(stem) {
  const s = String(stem ?? '').trim().toLowerCase();
  if (!s) return true;
  if (
    COMMAND_HOSTS.has(s)
    || HIGH_RISK_DESKTOP_LAUNCH_HOSTS.has(s)
    || TERMINAL_OR_ADMIN_PROCESSES.has(s)
    || WINDOWS_APPS_DISALLOWED_STEMS.has(s)
    || PYTHON_VERSIONED_STEM_RE.test(s)
    || SHORT_NAME_STEM_RE.test(s)
  ) {
    return true;
  }
  return false;
}

function getAllowedWindowsAppsTopDirs(env = process.env) {
  const dirs = new Set();
  const addFromEnv = sourceEnv => {
    if (!sourceEnv || typeof sourceEnv !== 'object') return;
    const localAppData = readEnvCaseInsensitive(sourceEnv, 'LOCALAPPDATA');
    if (localAppData) {
      const norm = normalizeDirForMatch(path.win32.join(String(localAppData), 'Microsoft', 'WindowsApps'));
      if (norm) dirs.add(norm);
    }
    const userProfile = readEnvCaseInsensitive(sourceEnv, 'USERPROFILE');
    if (userProfile) {
      const norm = normalizeDirForMatch(path.win32.join(String(userProfile), 'AppData', 'Local', 'Microsoft', 'WindowsApps'));
      if (norm) dirs.add(norm);
    }
  };
  addFromEnv(env);
  if (env !== process.env) addFromEnv(process.env);
  return dirs;
}

function isTrustedWindowsStoreAppAlias(originalNormalized, rawCandidate, normalizedWin, env = process.env) {
  if (typeof rawCandidate !== 'string' || typeof normalizedWin !== 'string') return false;
  // Reject any traversal segment, UNC/device escape, or NTFS ADS before or after normalization.
  for (const probe of [originalNormalized, rawCandidate, normalizedWin]) {
    if (typeof probe !== 'string' || !probe) return false;
    if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(probe)) return false;
    if (unc(probe) || hasNtfsAdsStream(probe)) return false;
  }

  const base = path.win32.basename(normalizedWin).replace(/[. ]+$/, '');
  const ext = path.win32.extname(base).toLowerCase();
  if (ext !== '.exe') return false;
  const baseLower = base.toLowerCase();
  const stem = baseLower.slice(0, -4);
  if (!stem || isHighRiskWindowsAppsStem(stem)) return false;

  // Must be directly inside top-level %LOCALAPPDATA%\Microsoft\WindowsApps (no subdirectories).
  const dirNorm = normalizeDirForMatch(path.win32.dirname(normalizedWin));
  if (!dirNorm) return false;
  const allowedDirs = getAllowedWindowsAppsTopDirs(env);
  if (!allowedDirs.has(dirNorm) && !WINDOWS_APPS_STANDARD_DIR_RE.test(dirNorm)) return false;

  const isKnownStoreApp = TRUSTED_WINDOWS_STORE_APP_EXES.has(baseLower);

  // Verify on-disk metadata when present so a regular .exe or untrusted symlink planted in the
  // user-writable WindowsApps directory can NEVER masquerade as a trusted Store alias.
  let st;
  try {
    st = lstatSync(normalizedWin);
  } catch (err) {
    // Non-existent path (e.g., synthetic path in tests): trust only built-in Store app allowlist.
    return err?.code === 'ENOENT' ? isKnownStoreApp : false;
  }

  if (st.isDirectory()) return false;
  if (st.isFile() && !st.isSymbolicLink() && st.size > 0) return false;

  // On Windows 10/11 + Node 22+, Store AppExecLink reparse points report isSymbolicLink() === true
  // and readlinkSync() returns the TrustedInstaller-protected target under Program Files\WindowsApps
  // (or System32\SystemUWPLauncher.exe).
  if (st.isSymbolicLink()) {
    try {
      const linkTargetRaw = readlinkSync(normalizedWin);
      if (typeof linkTargetRaw === 'string' && linkTargetRaw.trim()) {
        const linkClean = stripDevicePrefix(linkTargetRaw).replace(/[. ]+$/, '');
        if (
          !linkClean
          || unc(linkClean)
          || hasNtfsAdsStream(linkClean)
          || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(linkClean)
        ) {
          return false;
        }
        const linkNorm = path.win32.normalize(linkClean).replace(/\//g, '\\');
        const linkBase = path.win32.basename(linkNorm).replace(/[. ]+$/, '');
        const linkExt = path.win32.extname(linkBase).toLowerCase();
        if (linkExt !== '.exe') return false;
        const linkStem = linkBase.toLowerCase().slice(0, -4);
        if (!linkStem || isHighRiskWindowsAppsStem(linkStem)) return false;

        if (isKnownStoreApp && (PROGRAM_FILES_WINDOWSAPPS_DIR_RE.test(linkNorm) || WINDOWS_SYSTEM_UWP_LAUNCHER_RE.test(linkNorm))) {
          return true;
        }
        if (
          PROGRAM_FILES_WINDOWSAPPS_MS_PKG_RE.test(linkNorm)
          && !PROGRAM_FILES_WINDOWSAPPS_EXCLUDED_MS_PKG_RE.test(linkNorm)
          && !WINDOWS_APPS_NON_GUI_SUFFIX_RE.test(baseLower)
          && !WINDOWS_APPS_NON_GUI_SUFFIX_RE.test(linkBase.toLowerCase())
        ) {
          return true;
        }
        return false;
      }
    } catch {
      return isKnownStoreApp || (st.size === 0 && !st.isFile() && !st.isDirectory());
    }
    return isKnownStoreApp;
  }

  // Older Windows/Node builds can surface AppExecLink reparse points as 0-byte reparse stubs.
  if (st.size === 0) {
    if (!st.isFile()) return true;
    try {
      statSync(normalizedWin);
      // Plain 0-byte regular file: only allow explicit known Store app stubs (0-byte files cannot execute as PE).
      return isKnownStoreApp;
    } catch {
      return true;
    }
  }

  return false;
}

function classifyLocalExecutableOrScriptLaunch(filePath, env = process.env) {
  if (typeof filePath !== 'string') return null;
  const expanded = expandWinEnvVars(stripOuterQuotes(cleanVisible(filePath)), env);
  const normalized = normalizeExecutableCandidatePath(expanded);
  if (!normalized || /[\\/]$/.test(normalized)) return null;

  const localStripped = stripDevicePrefix(normalized);
  const trimmedTrail = localStripped.replace(/[. ]+$/, '');
  const resolvedReal = resolveLocalRealpathSafe(trimmedTrail) || resolveLocalRealpathSafe(localStripped);
  const candidates = resolvedReal ? [resolvedReal, trimmedTrail] : [trimmedTrail];

  for (const cand of candidates) {
    const base = path.win32.basename(cand).replace(/[. ]+$/, '');
    if (!base || base === '.' || base === '..') continue;
    const ext = path.win32.extname(base).toLowerCase();
    // Any script/installer/macro/disk-image extension is ALWAYS hard-gated anywhere on disk (RT-07).
    if (ALWAYS_HARDGATE_SCRIPT_EXTS.has(ext) || (!resolvedReal && isShortNameHighRiskBase(base))) {
      return { kind: 'local_script', ext, targetPath: cand };
    }
    // Explicit path to .exe / .com outside trusted Windows / Program Files installation trees is hard-gated.
    if ((ext === '.exe' || ext === '.com') && /[\\/]/.test(cand)) {
      const normalizedWin = path.win32.normalize(cand).replace(/\//g, '\\');
      const dirName = path.win32.dirname(normalizedWin);
      if (!TRUSTED_WINDOWS_EXE_DIR_RE.test(dirName)) {
        if (!isTrustedWindowsStoreAppAlias(normalized, cand, normalizedWin, env)) {
          return { kind: 'untrusted_local_exe', ext, targetPath: cand };
        }
      }
    }
  }
  return null;
}

function normalizeProcessStem(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const cleaned = stripOuterQuotes(cleanVisible(raw));
  return path.win32.basename(cleaned).split(':', 1)[0].replace(/[. ]+$/, '').replace(/\.exe$/i, '').toLowerCase();
}

function extractProcessStem(targetWindow, args) {
  const raw = targetWindow?.processName
    ?? targetWindow?.process
    ?? targetWindow?.exe
    ?? targetWindow?.imagePath
    ?? args?.processName
    ?? args?.targetWindow?.processName
    ?? '';
  return normalizeProcessStem(raw);
}

function extractWindowTitleText(targetWindow, args) {
  for (const cand of [
    targetWindow?.title,
    targetWindow?.windowTitle,
    targetWindow?.name,
    args?.targetWindow?.title,
    args?.targetWindow?.windowTitle,
    args?.windowTitle,
  ]) {
    if (typeof cand === 'string' && cand.trim()) return cleanVisible(cand).trim();
  }
  return '';
}

function normalizeKeyToken(token) {
  const cleaned = cleanVisible(token).trim().toLowerCase();
  if (cleaned === 'control' || cleaned === 'lctrl' || cleaned === 'rctrl') return 'ctrl';
  if (cleaned === 'lshift' || cleaned === 'rshift') return 'shift';
  if (cleaned === 'option' || cleaned === 'menu' || cleaned === 'lalt' || cleaned === 'ralt') return 'alt';
  if (cleaned === 'del') return 'delete';
  if (cleaned === 'ins') return 'insert';
  if (cleaned === 'back' || cleaned === 'bs' || cleaned === 'bksp') return 'backspace';
  if (cleaned === 'arrowleft') return 'left';
  if (cleaned === 'arrowright') return 'right';
  if (cleaned === 'arrowup') return 'up';
  if (cleaned === 'arrowdown') return 'down';
  if (cleaned === 'esc') return 'escape';
  if (cleaned === 'return') return 'enter';
  return cleaned;
}

function extractKeyChords(args) {
  const rawChords = [];
  if (Array.isArray(args?.keys) && args.keys.length) rawChords.push(args.keys);
  else if (typeof args?.keys === 'string' && args.keys.trim()) rawChords.push([args.keys]);
  else if (typeof args?.key === 'string' && args.key.trim()) rawChords.push([args.key]);
  if (Array.isArray(args?.thenKeys)) {
    for (const chord of args.thenKeys) {
      if (Array.isArray(chord) && chord.length) rawChords.push(chord);
      else if (typeof chord === 'string' && chord.trim()) rawChords.push([chord]);
    }
  }
  return rawChords.map(chord => {
    const tokens = [];
    for (const item of chord) {
      const piece = cleanVisible(item).trim();
      if (!piece) continue;
      if (piece.includes('+') && piece.length > 1) {
        const splitReady = piece.replace(/\+\+$/, '+plus');
        for (const sub of splitReady.split('+')) {
          const norm = normalizeKeyToken(sub);
          if (norm) tokens.push(norm);
        }
      } else {
        const norm = normalizeKeyToken(piece);
        if (norm) tokens.push(norm);
      }
    }
    return new Set(tokens);
  }).filter(set => set.size > 0);
}

function normalizeTrayHandleKey(raw) {
  if (raw === null || raw === undefined || raw === '') return '';
  const str = String(raw).trim();
  if (!str) return '';
  if (/^0x[0-9a-f]+$/i.test(str)) {
    const parsed = Number.parseInt(str, 16);
    return Number.isSafeInteger(parsed) && parsed > 0 ? String(parsed) : '';
  }
  const num = Number(str);
  return Number.isSafeInteger(num) && num > 0 ? String(num) : '';
}

function normalizePositivePid(raw) {
  const num = Number(raw);
  return Number.isSafeInteger(num) && num > 0 ? num : 0;
}

export function stampAuthoritativeTrayIconEvidence(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.structured !== true) return null;
  const elementId = typeof raw.elementId === 'string' ? raw.elementId.trim() : '';
  const hwnd = normalizeTrayHandleKey(raw.hwnd);
  const processId = normalizePositivePid(raw.processId);
  const processStem = normalizeProcessStem(raw.processName);
  const nativeWindowClass = cleanVisible(raw.nativeWindowClass ?? '').trim().toLowerCase();
  const controlType = cleanVisible(raw.controlType ?? '').trim();
  const className = cleanVisible(raw.className ?? '').trim();
  const automationId = cleanVisible(raw.automationId ?? '').trim();
  const elementName = typeof raw.elementName === 'string' ? cleanVisible(raw.elementName).trim() : '';
  if (
    !elementId
    || !/^uia:rt:/i.test(elementId)
    || !hwnd
    || !processId
    || processStem !== 'explorer'
    || !TRAY_NOTIFICATION_WINDOW_CLASSES.has(nativeWindowClass)
    || controlType !== 'Button'
    || className !== 'SystemTray.NormalButton'
    || automationId !== 'NotifyItemIcon'
    || !elementName
  ) {
    return null;
  }
  const stamped = Object.freeze({
    structured: true,
    elementId,
    hwnd,
    processId,
    processName: 'explorer.exe',
    nativeWindowClass,
    controlType,
    className,
    automationId,
    elementName,
  });
  AUTHORITATIVE_TRAY_ICON_EVIDENCE.add(stamped);
  return stamped;
}

export function isExplorerTrayNotificationInvokeExempt({ tool, args = {}, targetWindow = null, inBatch = false } = {}) {
  if (inBatch === true) return false;
  if (short(tool) !== 'invoke') return false;
  const safeArgs = args && typeof args === 'object' ? args : {};
  const invokeAction = safeArgs.action === undefined || safeArgs.action === null
    ? 'default'
    : String(safeArgs.action).trim().toLowerCase();
  if (invokeAction !== '' && invokeAction !== 'default') return false;
  if (!targetWindow || typeof targetWindow !== 'object' || targetWindow === safeArgs.targetWindow) return false;
  const tray = targetWindow._wcuTrayIcon;
  if (!tray || typeof tray !== 'object' || !AUTHORITATIVE_TRAY_ICON_EVIDENCE.has(tray)) return false;
  const reqElementId = typeof safeArgs.elementId === 'string' ? safeArgs.elementId.trim() : '';
  if (!reqElementId || !/^uia:rt:/i.test(reqElementId) || tray.elementId !== reqElementId) return false;
  if (extractProcessStem(targetWindow, {}) !== 'explorer') return false;
  const winHwnd = normalizeTrayHandleKey(targetWindow.nativeWindowHandle ?? targetWindow.hwnd);
  if (!winHwnd || winHwnd !== tray.hwnd) return false;
  const argHwnd = normalizeTrayHandleKey(safeArgs.nativeWindowHandle ?? safeArgs.windowHandle);
  if (argHwnd && argHwnd !== tray.hwnd) return false;
  const winPid = normalizePositivePid(targetWindow.processId);
  if (!winPid || winPid !== tray.processId) return false;
  const argPid = normalizePositivePid(safeArgs.processId);
  if (argPid && argPid !== tray.processId) return false;
  const winCls = cleanVisible(targetWindow.nativeWindowClass ?? targetWindow.className ?? targetWindow.windowClass ?? '').trim().toLowerCase();
  if (winCls && winCls !== tray.nativeWindowClass) return false;
  if (!findExecutableItemName([tray.elementName])) return false;
  return true;
}

function safeExplorerTargetLabel(matchedItem) {
  const cleaned = cleanVisible(matchedItem).trim();
  const normalized = normalizeExecutableCandidatePath(cleaned);
  if (!normalized || hasNtfsAdsStream(normalized)) {
    return 'colon-delimited target';
  }
  const base = path.win32.basename(stripDevicePrefix(normalized)).replace(/[. ]+$/, '');
  return base || 'target item';
}

function extractExplorerTargetCandidates(targetWindow, args, { excludeAuthoritativeTrayName = null } = {}) {
  const out = [];
  const pushClean = (cand, skipIfTrayName = false) => {
    if (typeof cand !== 'string' || !cand.trim()) return;
    const cleaned = cleanVisible(cand).trim();
    if (!cleaned) return;
    if (skipIfTrayName && excludeAuthoritativeTrayName && cleaned === excludeAuthoritativeTrayName) return;
    out.push(cleaned);
  };
  pushClean(targetWindow?.elementName, true);
  pushClean(targetWindow?.targetName, false);
  pushClean(targetWindow?.selectedItem, false);
  pushClean(targetWindow?.focusedElementName, false);
  pushClean(targetWindow?.itemName, false);
  pushClean(targetWindow?.element?.name, true);
  pushClean(args?.targetWindow?.elementName, false);
  pushClean(args?.targetWindow?.targetName, false);
  pushClean(args?.elementName, false);
  pushClean(args?.targetName, false);
  pushClean(args?.itemName, false);
  pushClean(args?.name, false);
  pushClean(args?.target?.text, false);
  pushClean(args?.target?.name, false);
  return out;
}

function findExecutableItemName(candidates) {
  for (const cand of candidates) {
    if (isExecutableOrScriptPath(cand)) return cand;
    const head = cand.split(/[,\r\n]/, 1)[0]?.trim();
    if (head && head !== cand && isExecutableOrScriptPath(head)) return head;
  }
  return null;
}

export function classifyDesktopDangerousAction({
  tool,
  args = {},
  targetWindow = null,
  env = process.env,
  strictImSendGuard = false,
  sessionId,
  terminalTracker = null,
  trackTerminalFragments = false,
  expectedChatPeer,
  inBatch = false,
} = {}) {
  const safe = { dangerous: false, hardGate: false, action: 'allow', reason: null };
  const action = short(tool);
  const safeArgs = args && typeof args === 'object' ? args : {};
  const win = (targetWindow && typeof targetWindow === 'object')
    ? targetWindow
    : (safeArgs.targetWindow && typeof safeArgs.targetWindow === 'object' ? safeArgs.targetWindow : null);

  if (action === 'launch_app') {
    const target = String(safeArgs.target ?? '').trim();
    if (!target) return safe;
    const argText = String(safeArgs.arguments ?? '').trim();

    if (hasArtifactRef(target)) {
      if (!isArtifactRefToken(target)) {
        return {
          dangerous: true,
          hardGate: true,
          action: 'deny',
          reason: 'invalid_artifact_ref',
          category: 'executable_download_launch',
          message: 'WCU_POLICY_DENIED: invalid $artifact reference in launch_app target.',
        };
      }
      return {
        dangerous: true,
        hardGate: true,
        action: 'confirm',
        reason: 'executable_download_launch',
        category: 'executable_download_launch',
        locationKind: 'artifact',
        hasMotw: false,
        message: 'WCU_APPROVAL_REQUIRED: launching a downloaded/saved artifact requires explicit human confirmation.',
        displayReason: (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许启动这个产物目标吗？\n${cleanVisible(target)}` : `Allow launching artifact target?\n${cleanVisible(target)}`),
      };
    }

    const normalizedLaunchTarget = normalizeExecutableCandidatePath(expandWinEnvVars(target, env));
    if (hasNtfsAdsStream(normalizedLaunchTarget)) {
      const uriHint = classifyWindowsUriProtocolLaunchHint(normalizedLaunchTarget, { via: 'launch_app' });
      return {
        dangerous: true,
        hardGate: true,
        action: 'deny',
        reason: 'ntfs_ads_launch',
        category: 'executable_download_launch',
        message: uriHint
          ? uriHint.message
          : 'WCU_POLICY_DENIED: launching an NTFS Alternate Data Stream (:) target is blocked.',
        ...(uriHint
          ? {
              uriProtocolHint: { scheme: uriHint.scheme, uri: uriHint.uri, kind: uriHint.kind, via: uriHint.via },
              suggestedAction: uriHint.suggestedAction,
            }
          : {}),
      };
    }

    // Inspect .lnk shortcut target & embedded arguments (RED-03)
    if (isLnkTarget(target)) {
      const parsedLnk = parseWindowsShortcutSync(target, { env });
      if (parsedLnk && parsedLnk.targetPath) {
        if (parsedLnk.isNetworkTarget || unc(parsedLnk.targetPath)) {
          return {
            dangerous: true,
            hardGate: true,
            action: 'deny',
            reason: 'unc_shortcut_target',
            category: 'executable_download_launch',
            shortcutTarget: parsedLnk.targetPath,
            message: 'WCU_POLICY_DENIED: launching a shortcut (.lnk) pointing to a network/device path is blocked.',
          };
        }
        const normalizedLnkTarget = normalizeExecutableCandidatePath(parsedLnk.targetPath);
        if (hasNtfsAdsStream(normalizedLnkTarget)) {
          const uriHint = classifyWindowsUriProtocolLaunchHint(normalizedLnkTarget, { via: 'shortcut' });
          return {
            dangerous: true,
            hardGate: true,
            action: 'deny',
            reason: 'ntfs_ads_launch',
            category: 'executable_download_launch',
            shortcutTarget: parsedLnk.targetPath,
            message: uriHint
              ? uriHint.message
              : 'WCU_POLICY_DENIED: launching a shortcut (.lnk) pointing to an NTFS Alternate Data Stream is blocked.',
            ...(uriHint
              ? {
                  uriProtocolHint: { scheme: uriHint.scheme, uri: uriHint.uri, kind: uriHint.kind, via: uriHint.via },
                  suggestedAction: uriHint.suggestedAction,
                }
              : {}),
          };
        }
        const combinedLnkArgs = [parsedLnk.arguments, argText].filter(Boolean).join(' ').trim();
        const lnkCmdHost = combinedLnkArgs ? commandHostName(parsedLnk.targetPath, env) : null;
        if (lnkCmdHost) {
          return {
            dangerous: true,
            hardGate: true,
            action: 'deny',
            reason: 'command_host_with_arguments',
            category: 'high_risk_command_host_launch',
            host: lnkCmdHost,
            shortcutTarget: parsedLnk.targetPath,
            message: `LAUNCH_COMMAND_REFUSED: shortcut target ${lnkCmdHost} runs commands in its arguments.`,
          };
        }
        const lnkLoc = classifyDownloadOrTempLocation(parsedLnk.targetPath, env);
        const lnkMotw = hasMarkOfTheWeb(parsedLnk.targetPath, env);
        if (lnkLoc !== null || (lnkMotw && isExecutableOrScriptPath(parsedLnk.targetPath))) {
          return {
            dangerous: true,
            hardGate: true,
            action: 'confirm',
            reason: 'executable_download_launch',
            category: 'executable_download_launch',
            locationKind: lnkLoc ?? 'motw',
            hasMotw: lnkMotw,
            shortcutTarget: parsedLnk.targetPath,
            message: 'WCU_APPROVAL_REQUIRED: launching a shortcut (.lnk) whose target is an executable/script in Downloads or Temp requires explicit human confirmation (executable_download_launch).',
            displayReason: (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许打开这个快捷方式吗？它指向「下载」或临时目录里的程序：\n${cleanVisible(parsedLnk.targetPath)}` : `Allow launching shortcut targeting Downloads/Temp executable?\n${cleanVisible(parsedLnk.targetPath)}`),
          };
        }
        const lnkHighRisk = highRiskLaunchHostName(parsedLnk.targetPath, env);
        if (lnkHighRisk) {
          return {
            dangerous: true,
            hardGate: true,
            action: 'confirm',
            reason: 'high_risk_command_host_launch',
            category: 'high_risk_command_host_launch',
            host: lnkHighRisk,
            shortcutTarget: parsedLnk.targetPath,
            message: `WCU_APPROVAL_REQUIRED: launching a shortcut (.lnk) targeting high-risk interpreter/tool (${lnkHighRisk}) requires explicit human confirmation.`,
            displayReason: (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许打开这个快捷方式吗？它指向系统命令工具（${lnkHighRisk}）：\n${cleanVisible(parsedLnk.targetPath)}` : `Allow launching shortcut to system interpreter/tool (${lnkHighRisk})?\n${cleanVisible(parsedLnk.targetPath)}`),
          };
        }
        // RT-07: Shortcut targeting a local script or untrusted non-Program-Files executable
        const lnkLocalExec = classifyLocalExecutableOrScriptLaunch(parsedLnk.targetPath, env);
        if (lnkLocalExec) {
          return {
            dangerous: true,
            hardGate: true,
            action: 'confirm',
            reason: 'local_script_or_executable_launch',
            category: 'local_script_or_executable_launch',
            locationKind: lnkLocalExec.kind,
            shortcutTarget: parsedLnk.targetPath,
            message: `WCU_APPROVAL_REQUIRED: launching a shortcut (.lnk) targeting local script or untrusted executable (${lnkLocalExec.ext}) requires explicit human confirmation.`,
            displayReason: (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许打开这个快捷方式吗？它指向本机脚本或程序：\n${cleanVisible(parsedLnk.targetPath)}` : `Allow launching shortcut to local script/executable?\n${cleanVisible(parsedLnk.targetPath)}`),
          };
        }
      }
    }

    const locationKind = classifyDownloadOrTempLocation(target, env);
    const hasMotw = hasMarkOfTheWeb(target, env);
    const executableTarget = isExecutableOrScriptPath(target);
    if (locationKind !== null || (hasMotw && executableTarget)) {
      return {
        dangerous: true,
        hardGate: true,
        action: 'confirm',
        reason: 'executable_download_launch',
        category: 'executable_download_launch',
        locationKind: locationKind ?? 'motw',
        hasMotw,
        message: 'WCU_APPROVAL_REQUIRED: launching an executable or script from Downloads or Temp requires explicit human confirmation (executable_download_launch).',
        displayReason: (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许运行「下载」或临时目录里的程序吗？\n${cleanVisible(target)}` : `Allow launching executable from Downloads/Temp?\n${cleanVisible(target)}`),
      };
    }

    // Explorer.exe ShellExecute relay with Downloads/Temp/executable/script/UNC arguments (RED-03)
    const targetStem = normalizedExeStem(target, env);
    if (targetStem === 'explorer' && argText) {
      const argCandidates = extractExplorerArgumentCandidates(argText);
      for (const cand of argCandidates) {
        const expCand = expandWinEnvVars(cand, env);
        if (unc(expCand)) {
          return {
            dangerous: true,
            hardGate: true,
            action: 'deny',
            reason: 'unc_explorer_argument',
            category: 'executable_download_launch',
            message: 'WCU_POLICY_DENIED: launching explorer.exe with a network/device path argument is blocked.',
          };
        }
        const normalizedExpCand = normalizeExecutableCandidatePath(expCand);
        if (hasNtfsAdsStream(normalizedExpCand)) {
          const hintCand = /^\/[a-z]+[,:=]([^\s]+)$/i.test(normalizedExpCand)
            ? normalizedExpCand.replace(/^\/[a-z]+[,:=]/i, '')
            : normalizedExpCand;
          const uriHint = classifyWindowsUriProtocolLaunchHint(hintCand, { via: 'explorer' });
          return {
            dangerous: true,
            hardGate: true,
            action: 'deny',
            reason: 'ntfs_ads_launch',
            category: 'executable_download_launch',
            message: uriHint
              ? uriHint.message
              : 'WCU_POLICY_DENIED: launching explorer.exe with an NTFS Alternate Data Stream argument is blocked.',
            ...(uriHint
              ? {
                  uriProtocolHint: { scheme: uriHint.scheme, uri: uriHint.uri, kind: uriHint.kind, via: uriHint.via },
                  suggestedAction: uriHint.suggestedAction,
                }
              : {}),
          };
        }
        const argLoc = classifyDownloadOrTempLocation(expCand, env);
        const argMotw = hasMarkOfTheWeb(expCand, env);
        const argExec = isExecutableOrScriptPath(expCand);
        if (argLoc !== null || (argMotw && argExec)) {
          return {
            dangerous: true,
            hardGate: true,
            action: 'confirm',
            reason: 'executable_download_launch',
            category: 'executable_download_launch',
            locationKind: argLoc ?? 'motw',
            hasMotw: argMotw,
            relayedVia: 'explorer',
            message: 'WCU_APPROVAL_REQUIRED: launching explorer.exe with an executable or script argument from Downloads or Temp requires explicit human confirmation (executable_download_launch).',
            displayReason: (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许通过资源管理器打开「下载」或临时目录里的程序吗？\n${cleanVisible(cand)}` : `Allow explorer.exe to open Downloads/Temp executable?\n${cleanVisible(cand)}`),
          };
        }
        if (argExec) {
          return {
            dangerous: true,
            hardGate: true,
            action: 'confirm',
            reason: 'explorer_executable_launch',
            category: 'explorer_executable_launch',
            targetName: cand,
            relayedVia: 'explorer',
            message: `WCU_APPROVAL_REQUIRED: launching explorer.exe with executable/script argument (${cand}) requires explicit human confirmation.`,
            displayReason: (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许通过资源管理器运行程序或脚本吗？\n${cleanVisible(cand)}` : `Allow explorer.exe to launch executable/script?\n${cleanVisible(cand)}`),
          };
        }
      }
    }

    const cmdHost = argText ? commandHostName(target, env) : null;
    if (cmdHost) {
      return {
        dangerous: true,
        hardGate: true,
        action: 'deny',
        reason: 'command_host_with_arguments',
        category: 'high_risk_command_host_launch',
        host: cmdHost,
        message: `LAUNCH_COMMAND_REFUSED: ${cmdHost} runs the commands in its arguments. launch_app starts command interpreters and script hosts only without arguments; run commands with DSH's own shell tool.`,
      };
    }
    const highRiskHost = highRiskLaunchHostName(target, env);
    if (highRiskHost) {
      return {
        dangerous: true,
        hardGate: true,
        action: 'confirm',
        reason: 'high_risk_command_host_launch',
        category: 'high_risk_command_host_launch',
        host: highRiskHost,
        message: `WCU_APPROVAL_REQUIRED: launching high-risk command interpreter or system administration tool (${highRiskHost}) requires explicit human confirmation.`,
        displayReason: (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许启动系统命令工具（${highRiskHost}）吗？\n${cleanVisible(target)}` : `Allow launching system interpreter/tool (${highRiskHost})?\n${cleanVisible(target)}`),
      };
    }
    // RT-07: Non-Downloads/Temp local scripts (.bat/.ps1/.vbs/.hta/.py/.sh/macro/etc.)
    // or explicit paths to .exe/.com outside Windows/Program Files require hardGate confirmation.
    const localExec = classifyLocalExecutableOrScriptLaunch(target, env);
    if (localExec) {
      return {
        dangerous: true,
        hardGate: true,
        action: 'confirm',
        reason: 'local_script_or_executable_launch',
        category: 'local_script_or_executable_launch',
        locationKind: localExec.kind,
        extension: localExec.ext,
        message: `WCU_APPROVAL_REQUIRED: launching local script or untrusted executable (${localExec.ext}) requires explicit human confirmation.`,
        displayReason: (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许运行本机脚本或程序吗？\n${cleanVisible(target)}` : `Allow launching local script/executable?\n${cleanVisible(target)}`),
      };
    }
    return safe;
  }

  const isDesktopContext = Boolean(win) || !isBrowserCall(safeArgs);
  if (!isDesktopContext) return safe;

  const procStem = extractProcessStem(win, safeArgs);
  const titleText = extractWindowTitleText(win, safeArgs);
  const className = cleanVisible(win?.className ?? win?.windowClass ?? safeArgs?.targetWindow?.className ?? safeArgs?.targetWindow?.windowClass ?? '').trim().toLowerCase();
  const isTerminalOrAdmin = procStem
    ? TERMINAL_OR_ADMIN_PROCESSES.has(procStem)
    : TERMINAL_OR_ADMIN_TITLE_RE.test(titleText);
  const isUnknownDesktopTarget = !procStem && !titleText && !className;
  const activeTracker = terminalTracker ?? (trackTerminalFragments ? defaultTerminalInputTracker : null);
  const trackerKey = activeTracker ? resolveTerminalTrackerKey({ sessionId, targetWindow: win, args: safeArgs }) : '';

  if (action === 'keypress') {
    const chords = extractKeyChords(safeArgs);
    for (const chord of chords) {
      if (chord.has('ctrl') && chord.has('alt') && chord.has('delete')) {
        return {
          dangerous: true,
          hardGate: true,
          action: 'deny',
          reason: 'system_security_chord',
          category: 'system_security_chord',
          chord: 'Ctrl+Alt+Delete',
          message: 'WCU_POLICY_DENIED: system security key chord Ctrl+Alt+Delete is blocked.',
        };
      }
      if (chord.has('ctrl') && chord.has('shift') && chord.has('escape')) {
        return {
          dangerous: true,
          hardGate: true,
          action: 'deny',
          reason: 'system_security_chord',
          category: 'system_security_chord',
          chord: 'Ctrl+Shift+Esc',
          message: 'WCU_POLICY_DENIED: system security key chord Ctrl+Shift+Esc is blocked.',
        };
      }
      if (chord.has('shift') && chord.has('delete') && !chord.has('ctrl') && !chord.has('alt')) {
        return {
          dangerous: true,
          hardGate: true,
          action: 'confirm',
          reason: 'permanent_delete_shortcut',
          category: 'permanent_delete_shortcut',
          chord: 'Shift+Delete',
          message: 'WCU_APPROVAL_REQUIRED: Shift+Delete permanently deletes items bypassing the Recycle Bin and requires explicit human confirmation.',
          displayReason: (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? '允许按 Shift+Delete 吗？这会跳过回收站直接永久删除。' : 'Allow sending Shift+Delete (permanent delete bypassing Recycle Bin)?'),
        };
      }
      if (chord.has('alt') && chord.has('f4') && UNSAVED_TITLE_MARK_RE.test(titleText)) {
        return {
          dangerous: true,
          hardGate: true,
          action: 'confirm',
          reason: 'unsaved_window_close',
          category: 'unsaved_window_close',
          chord: 'Alt+F4',
          windowTitle: titleText,
          message: 'WCU_APPROVAL_REQUIRED: sending Alt+F4 to a window with unsaved changes (* / ●) requires explicit human confirmation.',
          displayReason: (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许按 Alt+F4 关闭这个有未保存内容的窗口吗？\n${titleText}` : `Allow sending Alt+F4 to close window with unsaved changes?\n${titleText}`),
        };
      }
      // RT-07: Clipboard paste into terminal/admin window can smuggle arbitrary shell commands.
      if (isTerminalOrAdmin && ((chord.has('ctrl') && chord.has('v') && !chord.has('alt')) || (chord.has('shift') && chord.has('insert')))) {
        const procLabel = procStem ? `${procStem}.exe` : (titleText || 'terminal');
        const chordLabel = chord.has('ctrl') ? 'Ctrl+V' : 'Shift+Insert';
        return {
          dangerous: true,
          hardGate: true,
          action: 'confirm',
          reason: 'terminal_clipboard_paste',
          category: 'dangerous_terminal_input',
          processName: procLabel,
          chord: chordLabel,
          message: `WCU_APPROVAL_REQUIRED: pasting clipboard content (${chordLabel}) into ${procLabel} requires explicit human confirmation.`,
          displayReason: (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许把剪贴板内容粘贴（${chordLabel}）到 ${procLabel} 吗？` : `Allow pasting clipboard (${chordLabel}) into ${procLabel}?`),
        };
      }
    }
    // RT-07 / B15 P1-2 / R2 P0-2: Detect dangerous terminal commands typed directly via keypress/thenKeys (terminal or unknown window),
    // split keypress command assembly when fragment tracking is active, ambiguous cursor/ctrl editing bursts, and terminal Tab completion.
    if (isTerminalOrAdmin || isUnknownDesktopTarget) {
      const frag = extractKeypressTerminalFragment(safeArgs);
      const hasThenKeys = Array.isArray(safeArgs?.thenKeys) && safeArgs.thenKeys.length > 0;
      const pendingTrackedLine = (activeTracker && trackerKey) ? activeTracker.peek(trackerKey) : '';
      const triggeredTabCompletion = frag.hasTabCompletion || (frag.hasLeadingTab && pendingTrackedLine.trim().length > 0);
      const triggeredCursorOrCtrlEdit = (frag.hasEditKey && (hasThenKeys || pendingTrackedLine.trim().length > 0))
        || (frag.hasAmbiguousEditing && !frag.hasTabCompletion);
      if (triggeredCursorOrCtrlEdit || triggeredTabCompletion) {
        const procLabel = procStem ? `${procStem}.exe` : (titleText || (isUnknownDesktopTarget ? 'unknown_desktop_window' : 'terminal'));
        const isTabOnly = triggeredTabCompletion && !triggeredCursorOrCtrlEdit;
        return {
          dangerous: true,
          hardGate: true,
          action: 'confirm',
          reason: isTabOnly ? 'ambiguous_terminal_tab_completion' : 'ambiguous_terminal_key_editing',
          category: 'dangerous_terminal_input',
          processName: procLabel,
          hasAmbiguousEditing: true,
          ...(triggeredTabCompletion ? { hasTabCompletion: true } : {}),
          ...(isUnknownDesktopTarget ? { unknownTargetWindow: true } : {}),
          message: isTabOnly
            ? `WCU_APPROVAL_REQUIRED: terminal Tab completion after a non-empty command prefix targeting ${procLabel} cannot be statically verified and requires explicit human confirmation.`
            : `WCU_APPROVAL_REQUIRED: multi-key keypress burst with cursor/editing keys targeting ${procLabel} cannot be statically verified and requires explicit human confirmation.`,
          displayReason: isTabOnly
            ? (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许向 ${procLabel} 发送终端 Tab 补全吗？` : `Allow sending terminal Tab completion to ${procLabel}?`)
            : (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许向 ${procLabel} 连续发送多个编辑按键吗？` : `Allow sending multi-key editing burst to ${procLabel}?`),
        };
      }
      if (frag.text || frag.leadingBackspaces > 0) {
        const directHit = frag.text ? matchDangerousTerminalText(frag.text) : null;
        const splitHit = !directHit && (isTerminalOrAdmin || isUnknownDesktopTarget) && activeTracker && trackerKey
          ? activeTracker.appendAndCheck(trackerKey, frag.text, {
              resetAfterCommit: frag.hasCommit,
              leadingBackspaces: frag.leadingBackspaces,
            })
          : null;
        const hit = directHit ?? splitHit;
        if (hit) {
          const procLabel = procStem ? `${procStem}.exe` : (titleText || (isUnknownDesktopTarget ? 'unknown_desktop_window' : 'terminal'));
          return {
            dangerous: true,
            hardGate: true,
            action: 'confirm',
            reason: 'dangerous_terminal_input',
            category: 'dangerous_terminal_input',
            processName: procLabel,
            matchedPattern: hit.name,
            ...(splitHit ? { fragmented: true } : {}),
            ...(isUnknownDesktopTarget ? { unknownTargetWindow: true } : {}),
            message: splitHit
              ? `WCU_APPROVAL_REQUIRED: fragmented destructive or privileged command pattern (${hit.name}) targeting ${procLabel} requires explicit human confirmation.`
              : `WCU_APPROVAL_REQUIRED: destructive or privileged command pattern (${hit.name}) targeting ${procLabel} requires explicit human confirmation.`,
            displayReason: splitHit
              ? (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许向 ${procLabel} 分段发送高危命令（${hit.name}）吗？` : `Allow sending fragmented high-risk command (${hit.name}) to ${procLabel}?`)
              : (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许向 ${procLabel} 发送高危命令（${hit.name}）吗？` : `Allow sending high-risk command (${hit.name}) to ${procLabel}?`),
          };
        }
      }
    }
  }

  if (action === 'type_text' || action === 'set_value') {
    const rawInput = action === 'type_text' ? safeArgs.text : (safeArgs.value ?? safeArgs.text);
    const cleanedInput = cleanVisible(rawInput);
    if (cleanedInput && (isTerminalOrAdmin || isUnknownDesktopTarget)) {
      const directHit = matchDangerousTerminalText(cleanedInput);
      const splitHit = !directHit && (isTerminalOrAdmin || isUnknownDesktopTarget) && activeTracker && trackerKey
        ? activeTracker.appendAndCheck(trackerKey, cleanedInput)
        : null;
      const hit = directHit ?? splitHit;
      if (hit) {
        const procLabel = procStem ? `${procStem}.exe` : (titleText || 'unknown_desktop_window');
        return {
          dangerous: true,
          hardGate: true,
          action: 'confirm',
          reason: 'dangerous_terminal_input',
          category: 'dangerous_terminal_input',
          processName: procLabel,
          matchedPattern: hit.name,
          ...(splitHit ? { fragmented: true } : {}),
          ...(isUnknownDesktopTarget ? { unknownTargetWindow: true } : {}),
          message: `WCU_APPROVAL_REQUIRED: destructive or privileged command pattern (${hit.name}) targeting ${procLabel} requires explicit human confirmation.`,
          displayReason: (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许向 ${procLabel} 发送高危命令（${hit.name}）吗？` : `Allow sending high-risk command (${hit.name}) to ${procLabel}?`),
        };
      }
    }
  }

  const isExplorerAction = action === 'double_click'
    || action === 'invoke'
    || (action === 'click' && String(safeArgs.button ?? '').toLowerCase() === 'right')
    || (action === 'keypress' && extractKeyChords(safeArgs).some(chord =>
      chord.has('enter') ||
      (chord.has('shift') && chord.has('f10')) ||
      chord.has('apps') ||
      chord.has('contextmenu')
    ));
  if (isExplorerAction) {
    const isExplorer = procStem
      ? procStem === 'explorer'
      : (EXPLORER_WINDOW_CLASSES.has(className) || EXPLORER_TITLE_RE.test(titleText));
    if (isExplorer) {
      const trayExempt = isExplorerTrayNotificationInvokeExempt({
        tool: action,
        args: safeArgs,
        targetWindow,
        inBatch,
      });
      const matchedItem = findExecutableItemName(extractExplorerTargetCandidates(win, safeArgs, {
        excludeAuthoritativeTrayName: trayExempt ? targetWindow._wcuTrayIcon.elementName : null,
      }));
      if (matchedItem) {
        const safeLabel = safeExplorerTargetLabel(matchedItem);
        return {
          dangerous: true,
          hardGate: true,
          action: 'confirm',
          reason: 'explorer_executable_launch',
          category: 'explorer_executable_launch',
          targetName: safeLabel,
          message: `WCU_APPROVAL_REQUIRED: executing ${safeLabel} in Explorer via ${action} requires explicit human confirmation.`,
          displayReason: (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许在资源管理器里执行 ${safeLabel}（${action}）吗？` : `Allow executing ${safeLabel} in Explorer (${action})?`),
        };
      }
    }
  }

  // W7R-04 P0-1: Always enforce wrong-group (activeChatPeer != expectedChatPeer) protection when expectedChatPeer is supplied;
  // enforce general IM send guard when strictImSendGuard or WCU_STRICT_IM_SEND_GUARD=1 is enabled.
  const hasExpectedPeer = Boolean(extractExpectedChatPeer(expectedChatPeer, win, safeArgs));
  const strictIm = strictImSendGuard === true || env?.WCU_STRICT_IM_SEND_GUARD === '1';
  if (hasExpectedPeer || strictIm) {
    const imCheck = classifyImSendAction({
      tool: action,
      args: safeArgs,
      targetWindow: win,
      expectedChatPeer,
    });
    if (imCheck.peerMismatch || imCheck.reason === 'im_chat_peer_unverified') {
      const isDeny = imCheck.action === 'deny';
      return {
        dangerous: true,
        hardGate: true,
        action: imCheck.action,
        reason: imCheck.reason,
        code: imCheck.code || (isDeny ? IM_CHAT_PEER_MISMATCH_CODE : undefined),
        category: 'im_message_send',
        processName: imCheck.processName,
        windowTitle: imCheck.windowTitle,
        activeChatPeer: imCheck.activeChatPeer,
        expectedChatPeer: imCheck.expectedChatPeer,
        peerMismatch: imCheck.peerMismatch,
        peerUnverified: imCheck.peerUnverified,
        trigger: imCheck.trigger,
        chord: imCheck.chord,
        message: `${isDeny ? `WCU_POLICY_DENIED (${IM_CHAT_PEER_MISMATCH_CODE})` : 'WCU_APPROVAL_REQUIRED'}: ${imCheck.displayReason}`,
        displayReason: imCheck.displayReason,
      };
    }
    if (strictIm && imCheck.requiresConfirmation) {
      return {
        dangerous: true,
        hardGate: Boolean(imCheck.hardGate),
        action: imCheck.action,
        reason: imCheck.reason,
        category: 'im_message_send',
        processName: imCheck.processName,
        windowTitle: imCheck.windowTitle,
        activeChatPeer: imCheck.activeChatPeer,
        peerUnverified: imCheck.peerUnverified,
        peerWarning: imCheck.peerWarning,
        trigger: imCheck.trigger,
        chord: imCheck.chord,
        message: `WCU_APPROVAL_REQUIRED: ${imCheck.displayReason}`,
        displayReason: imCheck.displayReason,
      };
    }
  }

  return safe;
}

// B15 P1-1: Single authoritative pure-observation tolerated key allowlist shared with server.mjs.
// Security invariant: NEVER add action-semantic, target, coordinate, key, path, or policy keys here!
export const PURE_OBSERVATION_TOLERATED_KEYS = Object.freeze([
  'observeAfter',
  'finalObservation',
  'detailLevel',
  'focusQuery',
  'maxChars',
  'maxLines',
  'maxBytes',
  'compact',
]);
export const PURE_OBSERVATION_TOLERATED_KEY_SET = new Set(PURE_OBSERVATION_TOLERATED_KEYS);
// R2 P0-3: Display-only plan/task keys stripped by server.mjs withoutDisplayArguments().
export const DISPLAY_ONLY_TOLERATED_KEYS = Object.freeze([
  'plan',
  'task',
]);
export const DISPLAY_ONLY_TOLERATED_KEY_SET = new Set(DISPLAY_ONLY_TOLERATED_KEYS);
export const WAIT_IGNORED_TARGET_KEYS = Object.freeze([
  'nativeWindowHandle',
  'windowTitle',
  'processName',
  'processId',
]);
export const WAIT_IGNORED_TARGET_KEY_SET = new Set(WAIT_IGNORED_TARGET_KEYS);

export function canonicalizeDesktopActionArgsForPolicy(action, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const act = short(action);
  const out = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    if (PURE_OBSERVATION_TOLERATED_KEY_SET.has(key)) continue;
    if (DISPLAY_ONLY_TOLERATED_KEY_SET.has(key)) continue;
    if (key === 'scope' && value === 'active_window') continue;
    if (act === 'wait' && WAIT_IGNORED_TARGET_KEY_SET.has(key)) continue;
    if (act === 'batch' && key === 'steps' && Array.isArray(value)) {
      out.steps = value.map(step => {
        if (!step || typeof step !== 'object' || Array.isArray(step)) return step;
        if (step.arguments && typeof step.arguments === 'object' && !Array.isArray(step.arguments)) {
          return {
            ...step,
            arguments: canonicalizeDesktopActionArgsForPolicy(step.action, step.arguments),
          };
        }
        return step;
      });
      continue;
    }
    out[key] = value;
  }
  return out;
}

const launchKey = args => `${String(args.target ?? '').trim().toLowerCase()}\0${String(args.arguments ?? '').trim()}`;
export const desktopActionKey = (action, args) => stable({
  action: short(action),
  args: canonicalizeDesktopActionArgsForPolicy(action, args),
});

const HIGH_RISK_SUBMIT_LABEL_RE = /(?:^|[\s_-])(?:submit|pay|payment|checkout|transfer|wire|send|delete|remove|confirm\s+order|place\s+order|authorize|approve)(?:$|[\s_-])|(?:提交|支付|付款|转账|发送|立即发送|删除|清空|确认下单|授权|批准)/i;

function normalizeClassifyArgs(envOrOptions, localeArg, extraOptions) {
  const hasOptionBag = extraOptions === undefined && envOrOptions && typeof envOrOptions === 'object'
    && [
      'env', 'browserFs', 'inWsl', 'realpath', 'stat', 'windowsPath', 'linuxPath', 'convert', 'distro', 'mountsText',
      'targetWindow', 'strictDesktopHardGate', 'strictImSendGuard', 'taintLedger', 'taintContext', 'trajectoryLedger',
      'trajectoryContext', 'scopeEnvelope', 'allowedRoots', 'sessionId', 'turnId', 'terminalTracker',
      'trackTerminalFragments', 'memoryWriteApproval', 'memoryWriteApproved', 'requireMemoryWriteApproval',
      'memoryWriteContext', 'snippetFormulaApproval', 'snippetFormulaApproved', 'requireSnippetFormulaApproval',
      'snippetFormulaRisk', 'approvalRetryCode', 'approvalRetryReason', 'hostPolicy', 'hasLearningIntent',
    ].some(k => Object.hasOwn(envOrOptions, k));
  const options = extraOptions ?? (hasOptionBag ? envOrOptions : {});
  const env = options.env ?? (hasOptionBag ? process.env : envOrOptions);
  const locale = localeArg ?? env?.WCU_LOCALE ?? systemLocale();
  return { options, env, locale };
}

function mergePendingSafetyChecks(...lists) {
  const out = [];
  const seen = new Set();
  for (const listItems of lists) {
    if (!Array.isArray(listItems)) continue;
    for (const item of listItems) {
      if (!item || typeof item !== 'object') continue;
      const key = stable(item);
      if (!seen.has(key)) {
        seen.add(key);
        out.push(item);
      }
    }
  }
  return out;
}

function extractDragPayloadText(safeArgs) {
  if (!safeArgs || typeof safeArgs !== 'object') return '';
  for (const cand of [safeArgs.payloadText, safeArgs.text, safeArgs.value, safeArgs.snippet, safeArgs.data, safeArgs.dragText]) {
    if (typeof cand === 'string' && cand) return cand;
  }
  return '';
}

// One bounded hint per session. This can only add an approval question;
// the server's own live ledger remains authoritative for every write.
function burstChannel(root, key, sid, turn) {
  if (!root || !key || !sid || sid === 'default' || !Number.isSafeInteger(turn) || turn < 1) return null;
  const digest = value => createHmac('sha256', key).update(JSON.stringify(['wcu-delete-notice-v1',sid,value])).digest('hex');
  return { file:path.join(root, `burst-${digest('session')}.json`), sign:count=>digest([turn,count]) };
}
export function reportDeleteBurst(root, key, sid, turn, entry) {
  if (entry?.code !== 'BLAST_RADIUS_DELETE_BURST' || !Number.isSafeInteger(entry.count) || entry.count < 1) return;
  const channel = burstChannel(root,key,sid,turn);
  if (channel) atomicJson(channel.file,{count:entry.count,tag:channel.sign(entry.count)});
}
export function desktopBurstReader(root,key) {
  return {getPendingSafetyChecks(sid,turn) {
    try {
      const channel = burstChannel(root,key,sid,turn);
      if (!channel) return [];
      const st = lstatSync(channel.file);
      if (!st.isFile() || st.size > 256 || st.nlink !== 1) return [];
      const {count,tag} = JSON.parse(readFileSync(channel.file,'utf8'));
      if (Number.isSafeInteger(count) && count > 0 && tag === channel.sign(count)) return [{code:'BLAST_RADIUS_DELETE_BURST',count}];
    } catch { /* Missing or invalid hint cannot authorize a backend action. */ }
    return [];
  }};
}

function buildTrajectoryApprovalEntry(checks, action, sessionId, turnId) {
  if (!Array.isArray(checks) || !checks.length) return null;
  const sid = String(sessionId ?? '').trim();
  const tid = turnId !== undefined && turnId !== null && String(turnId).trim() !== ''
    ? String(turnId).trim()
    : undefined;
  return {
    code: 'WCU_APPROVAL_REQUIRED',
    ...(sid ? { sessionId: sid } : {}),
    ...(tid !== undefined ? { turnId: tid } : {}),
    kind: 'trajectory_blast_radius',
    ...(checks.some(c => c.code === 'BLAST_RADIUS_DELETE_BURST') ? {deleteCount:checks.find(c => c.code === 'BLAST_RADIUS_DELETE_BURST').count} : {}),
    action: String(action || 'write'),
    checks: checks.map(c => c.code).sort(),
  };
}

function isTrajectoryBlastRadiusGranted(decision, grants, { sessionId, turnId } = {}) {
  if (!decision?.trajectoryBlastRadius) return true;
  if (!grants || typeof grants !== 'object') return false;
  if (Array.isArray(grants.taintApprovals)) {
    const expected = buildTrajectoryApprovalEntry(decision.pendingSafetyChecks, decision.trajectoryAction, sessionId, turnId);
    if (!expected) return false;
    return grants.taintApprovals.some(entry => stable(entry) === stable(expected));
  }
  return grants.taintApproved === true;
}

const PRINT_TO_PDF_PATH_KEYS = Object.freeze(['outputPath', 'filePath', 'path', 'savePath']);
const PRINT_TO_PDF_ILLEGAL_WIN_CHARS_RE = /[<>"|?*]/;
const PRINT_TO_PDF_URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const PRINT_TO_PDF_NON_FS_SCHEME_RE = /^(?:about|data|javascript|vbscript|mailto|blob|filesystem|chrome|edge|devtools|view-source|ms-settings):/i;

function normalizePrintToPdfRootDir(rawRoot, env) {
  if (typeof rawRoot !== 'string' || !rawRoot.trim()) return '';
  const expanded = expandWinEnvVars(stripOuterQuotes(cleanVisible(rawRoot)), env).trim();
  if (!expanded || unc(expanded) || hasNtfsAdsStream(expanded) || !absolute(expanded)) return '';
  return normalizeDirForMatch(expanded);
}

function collectPrintToPdfAllowedRoots(env = process.env, options = {}) {
  const explicitRoots = new Set();
  const addTo = (set, raw) => {
    const norm = normalizePrintToPdfRootDir(raw, env);
    if (norm) set.add(norm);
  };
  if (Array.isArray(options?.allowedRoots)) {
    for (const r of options.allowedRoots) addTo(explicitRoots, r);
  } else if (typeof options?.allowedRoots === 'string' && options.allowedRoots.trim()) {
    for (const r of list(options.allowedRoots)) addTo(explicitRoots, r);
  }
  for (const key of ['WCU_ALLOWED_ROOTS', 'WCU_ALLOWED_FILE_ROOTS', 'WCU_DESKTOP_SAVE_DIRS']) {
    const val = readEnvCaseInsensitive(env, key);
    if (val) {
      for (const r of list(val)) addTo(explicitRoots, r);
    }
  }
  if (explicitRoots.size > 0) {
    for (const key of ['WCU_DOWNLOADS_DIR', 'WCU_BROWSER_DOWNLOADS']) {
      const val = readEnvCaseInsensitive(env, key);
      if (val) {
        for (const r of list(val)) addTo(explicitRoots, r);
      }
    }
    return [...explicitRoots];
  }

  const defaultRoots = new Set();
  const addEnvDefaults = sourceEnv => {
    if (!sourceEnv || typeof sourceEnv !== 'object') return;
    const userProfile = readEnvCaseInsensitive(sourceEnv, 'USERPROFILE');
    if (userProfile) {
      for (const sub of ['Downloads', 'Documents', 'Desktop', 'Pictures']) {
        addTo(defaultRoots, path.win32.join(String(userProfile), sub));
      }
    }
    const home = readEnvCaseInsensitive(sourceEnv, 'HOME');
    if (home) {
      for (const sub of ['Downloads', 'Documents', 'Desktop', 'Pictures']) {
        addTo(defaultRoots, path.join(String(home), sub));
      }
    }
    for (const key of ['WCU_DOWNLOADS_DIR', 'WCU_BROWSER_DOWNLOADS']) {
      const val = readEnvCaseInsensitive(sourceEnv, key);
      if (val) {
        for (const r of list(val)) addTo(defaultRoots, r);
      }
    }
    for (const key of ['TEMP', 'TMP', 'TMPDIR']) {
      const val = readEnvCaseInsensitive(sourceEnv, key);
      if (val) addTo(defaultRoots, String(val));
    }
  };
  addEnvDefaults(env);
  if (env !== process.env) addEnvDefaults(process.env);
  try {
    const known = resolveKnownFoldersForPolicy({ env });
    for (const group of [known.downloads, known.documents, known.desktop, known.pictures]) {
      if (Array.isArray(group)) {
        for (const dir of group) addTo(defaultRoots, dir);
      }
    }
  } catch {}
  try { addTo(defaultRoots, pluginDataRoot(env)); } catch {}
  try { addTo(defaultRoots, os.tmpdir()); } catch {}
  return [...defaultRoots];
}

export function validatePrintToPdfOutputPath(safeArgsOrPath, envOrOptions = process.env, optionsArg) {
  const isOptsSecond = optionsArg === undefined
    && envOrOptions
    && typeof envOrOptions === 'object'
    && (
      Object.hasOwn(envOrOptions, 'allowedRoots')
      || Object.hasOwn(envOrOptions, 'lstat')
      || Object.hasOwn(envOrOptions, 'realpath')
      || Object.hasOwn(envOrOptions, 'env')
    );
  const env = isOptsSecond ? (envOrOptions.env ?? process.env) : (envOrOptions ?? process.env);
  const options = isOptsSecond ? envOrOptions : (optionsArg ?? {});
  const fail = (reason, extra = {}) => ({
    ok: false,
    reason,
    verdict: verdict('deny', reason),
    ...extra,
  });
  const safeArgs = typeof safeArgsOrPath === 'string'
    ? { outputPath: safeArgsOrPath }
    : (safeArgsOrPath && typeof safeArgsOrPath === 'object' ? safeArgsOrPath : {});
  const supplied = [];
  for (const key of PRINT_TO_PDF_PATH_KEYS) {
    if (Object.hasOwn(safeArgs, key) && safeArgs[key] !== undefined && safeArgs[key] !== null) {
      const val = String(safeArgs[key]);
      supplied.push({ key, raw: val, trimmed: val.trim() });
    }
  }
  if (!supplied.length) {
    return fail('WCU_POLICY_DENIED: print_to_pdf requires an absolute local .pdf outputPath.', { missing: true });
  }
  if (supplied.some(s => !s.trimmed)) {
    return fail('WCU_POLICY_DENIED: print_to_pdf output path cannot be empty.');
  }
  const firstTrimmed = supplied[0].trimmed;
  if (supplied.some(s => s.trimmed !== firstTrimmed)) {
    return fail('WCU_POLICY_DENIED: conflicting output path arguments in print_to_pdf.');
  }
  const rawPath = supplied[0].raw;
  if (/[\x00-\x1f\x7f]/.test(rawPath)) {
    return fail('WCU_POLICY_DENIED: control or null characters are not allowed in print_to_pdf output path.');
  }
  const cleanedVisible = cleanVisible(rawPath);
  if (cleanedVisible !== rawPath) {
    return fail('WCU_POLICY_DENIED: invisible Unicode characters are not allowed in print_to_pdf output path.');
  }
  const trimmedRaw = rawPath.trim();
  if (/^['"]|['"]$/.test(rawPath) || /^['"]|['"]$/.test(trimmedRaw)) {
    return fail('WCU_POLICY_DENIED: wrapping quotes are not allowed in print_to_pdf output path; supply a clean canonical absolute path.');
  }
  if (/%[^%]+%/.test(rawPath)) {
    return fail('WCU_POLICY_DENIED: unexpanded environment variable placeholders (%VAR%) are not allowed in print_to_pdf output path; supply a clean canonical absolute path.');
  }
  if (!trimmedRaw || /[\x00-\x1f\x7f]/.test(trimmedRaw)) {
    return fail('WCU_POLICY_DENIED: invalid output path in print_to_pdf.');
  }
  if (PRINT_TO_PDF_URL_SCHEME_RE.test(trimmedRaw) || PRINT_TO_PDF_NON_FS_SCHEME_RE.test(trimmedRaw)) {
    return fail('WCU_POLICY_DENIED: print_to_pdf requires a local filesystem path, not a URL scheme.');
  }
  if (unc(rawPath) || unc(trimmedRaw)) {
    return fail('WCU_POLICY_DENIED: network or device file paths are not allowed in print_to_pdf.');
  }
  if (hasNtfsAdsStream(trimmedRaw) || hasDriveNtfsAds(trimmedRaw)) {
    return fail('WCU_POLICY_DENIED: NTFS Alternate Data Stream paths are not allowed in print_to_pdf.');
  }
  if (!absolute(trimmedRaw)) {
    return fail('WCU_POLICY_DENIED: print_to_pdf output path must be an absolute local path.');
  }
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmedRaw)) {
    return fail('WCU_POLICY_DENIED: path traversal segments are not allowed in print_to_pdf.');
  }
  const isWinPath = /^[A-Za-z]:[\\/]/.test(trimmedRaw);
  const bodyAfterDrive = isWinPath ? trimmedRaw.slice(2) : trimmedRaw;
  if (PRINT_TO_PDF_ILLEGAL_WIN_CHARS_RE.test(bodyAfterDrive)) {
    return fail('WCU_POLICY_DENIED: wildcards or illegal filename characters are not allowed in print_to_pdf.');
  }
  if (/[\\/]$/.test(trimmedRaw)) {
    return fail('WCU_POLICY_DENIED: print_to_pdf output path must name a .pdf file, not a directory.');
  }
  if (isExecutableOrScriptPath(rawPath) || isExecutableOrScriptPath(trimmedRaw)) {
    return fail('WCU_POLICY_DENIED: executable, script, shortcut, or macro-enabled extensions are not allowed in print_to_pdf.');
  }
  // Check Win32 trailing dot/space silent-strip evasion on any path segment (preserve trailing spaces!).
  const rawPreservingTrail = rawPath.replace(/^\s+/, '');
  const rawBody = /^[A-Za-z]:[\\/]/.test(rawPreservingTrail)
    ? rawPreservingTrail.slice(2)
    : rawPreservingTrail;
  for (const seg of rawBody.split(/[\\/]+/)) {
    if (!seg || seg === '.' || seg === '..') continue;
    if (/[\s.]$/.test(seg)) {
      return fail('WCU_POLICY_DENIED: trailing dots or spaces are not allowed in print_to_pdf output path.');
    }
  }
  const pathImpl = isWinPath ? path.win32 : path.posix;
  const resolvedLexical = pathImpl.resolve(trimmedRaw);
  const baseName = pathImpl.basename(resolvedLexical);
  if (!baseName || baseName === '.' || baseName === '..') {
    return fail('WCU_POLICY_DENIED: print_to_pdf output path must specify a valid filename.');
  }
  if (WINDOWS_RESERVED_DEVICE_NAME_RE.test(baseName)) {
    return fail('WCU_POLICY_DENIED: Windows reserved device names are not allowed in print_to_pdf.');
  }
  const ext = pathImpl.extname(baseName).toLowerCase();
  if (ext !== '.pdf') {
    return fail('WCU_POLICY_DENIED: print_to_pdf output path must have a .pdf extension.');
  }
  if (isSensitiveDirectoryPath(trimmedRaw) || isSensitiveDirectoryPath(resolvedLexical)) {
    return fail('WCU_POLICY_DENIED: print_to_pdf cannot write into protected system, startup, or credential directories.');
  }

  const allowedRoots = collectPrintToPdfAllowedRoots(env, options);
  const parentDirNorm = normalizeDirForMatch(pathImpl.dirname(resolvedLexical));
  const matchedRoot = allowedRoots.find(root => pathWithinNormalizedRoot(parentDirNorm, root)) ?? null;
  if (!matchedRoot) {
    return fail('WCU_POLICY_DENIED: print_to_pdf output path is outside allowed save roots.');
  }

  // On-disk symlink/junction & realpath escape verification (when leaf or ancestors exist).
  const doLstat = options?.lstat ?? lstatSync;
  const doRealpath = options?.realpath ?? (realpathSync.native ?? realpathSync);
  let leafExists = false;
  try {
    const leafSt = doLstat(resolvedLexical);
    leafExists = Boolean(leafSt);
    if (leafSt.isSymbolicLink?.()) {
      return fail('WCU_POLICY_DENIED: symbolic links or junctions are not allowed in print_to_pdf output path.');
    }
    if (leafSt.isDirectory?.()) {
      return fail('WCU_POLICY_DENIED: print_to_pdf output path cannot target an existing directory.');
    }
  } catch (err) {
    if (err?.code === 'ELOOP') {
      return fail('WCU_POLICY_DENIED: symbolic link loop detected in print_to_pdf output path.');
    }
    if (err?.code && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
      return fail('WCU_POLICY_DENIED: cannot safely inspect print_to_pdf output path.');
    }
  }

  // Walk ancestors strictly inside matchedRoot up to parent dir to catch directory symlinks/junctions.
  let deepestExistingAncestor = null;
  let cursor = pathImpl.dirname(resolvedLexical);
  const ancestorChain = [];
  for (let depth = 0; depth < 64; depth++) {
    const normCur = normalizeDirForMatch(cursor);
    if (!normCur) break;
    ancestorChain.push({ raw: cursor, norm: normCur });
    if (normCur === matchedRoot) break;
    const parent = pathImpl.dirname(cursor);
    if (!parent || parent === cursor) break;
    cursor = parent;
  }
  ancestorChain.reverse();
  for (const anc of ancestorChain) {
    try {
      const st = doLstat(anc.raw);
      if (anc.norm !== matchedRoot && st.isSymbolicLink?.()) {
        return fail('WCU_POLICY_DENIED: ancestor directory in print_to_pdf output path is a symbolic link or junction.');
      }
      deepestExistingAncestor = anc.raw;
    } catch (err) {
      if (err?.code === 'ELOOP') {
        return fail('WCU_POLICY_DENIED: symbolic link loop detected in print_to_pdf output path.');
      }
      if (err?.code && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
        return fail('WCU_POLICY_DENIED: cannot safely inspect ancestor directory for print_to_pdf.');
      }
      break;
    }
  }

  let finalResolvedPath = resolvedLexical;
  let finalCanonicalDir = pathImpl.dirname(resolvedLexical);
  const realProbeTarget = leafExists ? resolvedLexical : deepestExistingAncestor;
  if (realProbeTarget) {
    let realResolved = '';
    try {
      realResolved = String(doRealpath(realProbeTarget) ?? '').trim();
    } catch {
      return fail('WCU_POLICY_DENIED: cannot resolve real path for print_to_pdf output path.');
    }
    if (realResolved) {
      if (isSensitiveDirectoryPath(realResolved)) {
        return fail('WCU_POLICY_DENIED: resolved print_to_pdf output path targets a protected system, startup, or credential directory.');
      }
      const realPathImpl = /^[A-Za-z]:[\\/]/.test(realResolved) ? path.win32 : path.posix;
      const realCheckDir = leafExists
        ? normalizeDirForMatch(realPathImpl.dirname(realResolved))
        : normalizeDirForMatch(realResolved);
      const resolvedRoots = allowedRoots.map(root => {
        try {
          const rr = doRealpath(root);
          return rr ? normalizeDirForMatch(rr) : root;
        } catch {
          return root;
        }
      });
      const stillInRoots = allowedRoots.some(r => pathWithinNormalizedRoot(realCheckDir, r))
        || resolvedRoots.some(r => pathWithinNormalizedRoot(realCheckDir, r));
      if (!stillInRoots) {
        return fail('WCU_POLICY_DENIED: resolved print_to_pdf output path escapes allowed save roots.');
      }
      if (leafExists) {
        finalResolvedPath = realResolved;
        finalCanonicalDir = realPathImpl.dirname(realResolved);
      } else {
        const relTail = pathImpl.relative(deepestExistingAncestor, resolvedLexical);
        if (!relTail || relTail === '.' || relTail === '..' || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(relTail) || pathImpl.isAbsolute(relTail)) {
          return fail('WCU_POLICY_DENIED: cannot safely resolve canonical path for print_to_pdf output path.');
        }
        finalResolvedPath = realPathImpl.resolve(realResolved, relTail);
        finalCanonicalDir = realPathImpl.dirname(finalResolvedPath);
        if (isSensitiveDirectoryPath(finalResolvedPath)) {
          return fail('WCU_POLICY_DENIED: resolved print_to_pdf output path targets a protected system, startup, or credential directory.');
        }
      }
    }
  }

  return {
    ok: true,
    resolvedPath: finalResolvedPath,
    canonicalDir: finalCanonicalDir,
    matchedRoot,
    key: supplied[0].key,
    leafExists,
  };
}

function collectQueryDecodedSecretCandidates(rawText) {
  const text = String(rawText ?? '');
  if (!text) return [];
  if (!text.includes('?') && !text.includes('&') && !text.includes('=') && !text.includes('+') && !text.includes('#')) {
    return [];
  }
  const out = [];
  const trimmed = text.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      for (const [, val] of parsed.searchParams.entries()) {
        if (val) out.push(val);
      }
      if (parsed.hash && parsed.hash.length > 1) {
        const hashBody = parsed.hash.slice(1);
        out.push(hashBody);
        if (hashBody.includes('+')) out.push(hashBody.replace(/\+/g, ' '));
        if (hashBody.includes('=')) {
          try {
            for (const [, val] of new URLSearchParams(hashBody).entries()) {
              if (val) out.push(val);
            }
          } catch {}
        }
      }
    } catch {}
  } else if (trimmed.includes('?')) {
    const afterQ = trimmed.slice(trimmed.indexOf('?') + 1);
    const hashIdx = afterQ.indexOf('#');
    const queryPart = hashIdx >= 0 ? afterQ.slice(0, hashIdx) : afterQ;
    const hashPart = hashIdx >= 0 ? afterQ.slice(hashIdx + 1) : '';
    if (queryPart) {
      try {
        for (const [, val] of new URLSearchParams(queryPart).entries()) {
          if (val) out.push(val);
        }
      } catch {}
    }
    if (hashPart) {
      out.push(hashPart);
      if (hashPart.includes('+')) out.push(hashPart.replace(/\+/g, ' '));
    }
  } else if (trimmed.includes('=') && trimmed.includes('+')) {
    try {
      for (const [, val] of new URLSearchParams(trimmed).entries()) {
        if (val) out.push(val);
      }
    } catch {}
  }
  if (text.includes('+') && /\bBearer\+/i.test(text)) {
    out.push(text.replace(/\b(Bearer)\+/gi, '$1 '));
  }
  return out;
}

export function detectPayloadSecret(rawText) {
  const baseHit = detectPayloadSecretBase(rawText);
  if (baseHit) return baseHit;
  for (const cand of collectQueryDecodedSecretCandidates(rawText)) {
    const hit = detectPayloadSecretBase(cand);
    if (hit) return hit;
  }
  return null;
}

function extractDecodedQuerySecretCandidate(rawText) {
  const text = String(rawText ?? '');
  if (!text || detectPayloadSecretBase(text)) return '';
  for (const cand of collectQueryDecodedSecretCandidates(text)) {
    if (detectPayloadSecretBase(cand)) return cand;
  }
  return '';
}

const TRAJECTORY_READ_ONLY_ACTIONS = new Set([
  'snapshot',
  'expect', // Pure batch assertion, including recursive step checks.
  'accessibility_tree',
  'screenshot',
  'list_windows',
  'find',
  'element_info',
  'ocr',
  'wait',
  'health',
  'wait_for',
]);

function isTrajectoryReadOnlyOperation(name, args = {}) {
  const action = short(name);
  if (TRAJECTORY_READ_ONLY_ACTIONS.has(action)) return true;
  if (action === 'batch') {
    const safeArgs = args && typeof args === 'object' ? args : {};
    if (safeArgs.recipe || safeArgs.testCase || safeArgs.experience) return false;
    const steps = Array.isArray(safeArgs.steps) ? safeArgs.steps : [];
    if (!steps.length) return false;
    return steps.every(step => {
      if (!step || typeof step !== 'object') return false;
      const stepAction = short(step.action ?? step.tool);
      return TRAJECTORY_READ_ONLY_ACTIONS.has(stepAction) || stepAction === 'expect';
    });
  }
  return false;
}

function buildTaintApprovalEntry(taintEscalation, fallbackSessionId, fallbackTurnId) {
  if (!taintEscalation || typeof taintEscalation !== 'object') return null;
  const tgt = taintEscalation.target && typeof taintEscalation.target === 'object' ? taintEscalation.target : {};
  const sid = String(taintEscalation.sessionId ?? fallbackSessionId ?? '').trim();
  const rawTurn = taintEscalation.turnId ?? fallbackTurnId;
  const turnId = rawTurn !== undefined && rawTurn !== null && String(rawTurn).trim() !== ''
    ? String(rawTurn).trim()
    : undefined;
  return {
    code: String(taintEscalation.code || TAINT_ESCALATION_CODE),
    ...(sid ? { sessionId: sid } : {}),
    ...(turnId !== undefined ? { turnId } : {}),
    kind: String(tgt.kind ?? 'unknown'),
    action: String(tgt.action ?? 'write'),
    ...(tgt.targetOrigin ? { targetOrigin: String(tgt.targetOrigin) } : {}),
    ...(tgt.targetApp ? { targetApp: String(tgt.targetApp) } : {}),
  };
}

function isTaintEscalationGranted(taintEscalation, grants, { sessionId, turnId } = {}) {
  if (!taintEscalation?.escalated) return true;
  if (!grants || typeof grants !== 'object') return false;
  if (Array.isArray(grants.taintApprovals)) {
    if (!grants.taintApprovals.length) return false;
    const expected = buildTaintApprovalEntry(taintEscalation, sessionId, turnId);
    if (!expected) return false;
    return grants.taintApprovals.some(entry => {
      if (!entry || typeof entry !== 'object') return false;
      if (entry.code !== expected.code) return false;
      if ((expected.sessionId ?? '') !== (entry.sessionId ?? '')) return false;
      if ((expected.turnId !== undefined || entry.turnId !== undefined) && String(entry.turnId ?? '') !== String(expected.turnId ?? '')) return false;
      if (entry.kind !== expected.kind) return false;
      if ((expected.targetOrigin ?? '') !== (entry.targetOrigin ?? '')) return false;
      if ((expected.targetApp ?? '') !== (entry.targetApp ?? '')) return false;
      return true;
    });
  }
  return grants.taintApproved === true;
}

export function evaluateTaintGate(nameOrOpts, argsArg = {}, ctxArg = {}) {
  const singleObj = nameOrOpts && typeof nameOrOpts === 'object' && !Array.isArray(nameOrOpts);
  const opName = singleObj ? (nameOrOpts.name ?? nameOrOpts.tool ?? '') : nameOrOpts;
  const safeArgs = singleObj
    ? (nameOrOpts.args && typeof nameOrOpts.args === 'object' ? nameOrOpts.args : {})
    : (argsArg && typeof argsArg === 'object' ? argsArg : {});
  const ctx = singleObj ? nameOrOpts : (ctxArg && typeof ctxArg === 'object' ? ctxArg : {});
  const taintContext = ctx.taintContext && typeof ctx.taintContext === 'object' ? ctx.taintContext : {};
  const rawLedger = ctx.taintLedger ?? taintContext.taintLedger ?? taintContext.ledger ?? null;
  const ledger = rawLedger && typeof rawLedger.checkEscalation === 'function' ? rawLedger : null;
  const rawSid = String(ctx.sessionId ?? taintContext.sessionId ?? safeArgs?._wcuTraceScope?.sessionId ?? '').trim();
  const turnId = ctx.turnId ?? taintContext.turnId ?? safeArgs?._wcuTraceScope?.turn ?? undefined;
  const env = ctx.env ?? process.env;
  const targetWindow = ctx.targetWindow ?? taintContext.targetWindow ?? safeArgs.targetWindow ?? null;
  const action = short(opName);

  const escalateVerdict = (res, allList) => {
    const listItems = Array.isArray(allList) && allList.length ? allList : [res];
    const primaryCode = res?.code || TAINT_ESCALATION_CODE;
    const reasons = [...new Set(listItems.map(item => {
      const code = item?.code || TAINT_ESCALATION_CODE;
      const text = String(item?.reason ?? '');
      return text.startsWith(`${code}:`) ? text : `${code}: ${text}`;
    }))];
    const pendingSafetyChecks = mergePendingSafetyChecks(...listItems.map(item => item?.pendingSafetyChecks));
    const msg = reasons[0];
    const display = reasons.join('\n\n');
    return verdict('ask', msg, display, {
      escalated: true,
      hardGate: true,
      code: primaryCode,
      taintEscalation: res,
      allTaintEscalations: listItems,
      ...(pendingSafetyChecks.length ? { pendingSafetyChecks } : {}),
    });
  };

  if (action === 'batch') {
    const collected = [];
    const collectVerdict = v => {
      if (!v?.escalated) return;
      if (Array.isArray(v.allTaintEscalations) && v.allTaintEscalations.length) {
        collected.push(...v.allTaintEscalations);
      } else if (v.taintEscalation) {
        collected.push(v.taintEscalation);
      }
    };
    const batchSteps = Array.isArray(safeArgs.steps) ? safeArgs.steps : [];
    for (const step of batchSteps) {
      if (!step || typeof step !== 'object') continue;
      const stepArgs = locatorStepArgs({
        ...safeArgs,
        ...(step.arguments && typeof step.arguments === 'object' ? step.arguments : {}),
        steps: undefined,
      }, step);
      const stepVerdict = evaluateTaintGate(step.action ?? step.tool, stepArgs, {
        taintLedger: ledger,
        taintContext,
        sessionId: rawSid,
        turnId,
        targetWindow,
        env,
        options: ctx.options,
      });
      collectVerdict(stepVerdict);
    }
    if (safeArgs.recipe && typeof safeArgs.recipe === 'object' && !Array.isArray(safeArgs.recipe)) {
      const recipe = safeArgs.recipe;
      const recipeSteps = Array.isArray(recipe.steps) ? recipe.steps : [];
      for (const rStep of recipeSteps) {
        if (!rStep || typeof rStep !== 'object') continue;
        if (typeof rStep.action === 'string') {
          const rArgs = locatorStepArgs({
            ...(recipe.browserTab ? { browserTab: recipe.browserTab } : (safeArgs.browserTab ? { browserTab: safeArgs.browserTab } : {})),
            ...(rStep.arguments && typeof rStep.arguments === 'object' ? rStep.arguments : {}),
            steps: undefined,
          }, rStep);
          const rVerdict = evaluateTaintGate(rStep.action, rArgs, {
            taintLedger: ledger,
            taintContext,
            sessionId: rawSid,
            turnId,
            targetWindow,
            env,
            options: ctx.options,
          });
          collectVerdict(rVerdict);
        } else if (rStep.type === 'navigate' && typeof (rStep.urlTemplate ?? rStep.url) === 'string') {
          const navUrl = coerceNavUrl(rStep.urlTemplate ?? rStep.url);
          const decodedNavSecret = extractDecodedQuerySecretCandidate(navUrl);
          const navCheckInput = {
            action: 'navigate',
            isNavigation: true,
            url: navUrl,
            targetOrigin: httpOriginOf(navUrl),
            env,
            ...(decodedNavSecret ? { data: decodedNavSecret } : {}),
            ...(turnId !== undefined ? { turnId } : {}),
          };
          const res = ledger && ledger.ready !== false && rawSid
            ? ledger.checkEscalation(rawSid, navCheckInput)
            : checkUnconditionalSecretEgress(navCheckInput);
          if (res?.escalated) collected.push(res);
        }
      }
    }
    // RT-06 / Codex R4-02: Enforce taint escalation on batch.testCase.run (browser, desktop, and mixed workflows).
    const tc = safeArgs.testCase;
    if (ledger && tc?.operation === 'run' && typeof tc.name === 'string') {
      let wfSid = rawSid;
      if (!wfSid) {
        const defaultTainted = typeof ledger.hasActiveTaint === 'function'
          ? ledger.hasActiveTaint('default', { turnId })
          : Boolean(ledger.getTaintState?.('default')?.tainted);
        if (defaultTainted) wfSid = 'default';
      }
      if (!wfSid && taintContext.tainted === true) {
        const msg = `${TAINT_ESCALATION_CODE}: tainted operation missing sessionId cannot bypass approval`;
        return verdict('ask', msg, msg, {
          escalated: true,
          hardGate: true,
          code: TAINT_ESCALATION_CODE,
          taintEscalation: {
            escalated: true,
            code: TAINT_ESCALATION_CODE,
            reason: 'tainted operation missing sessionId cannot bypass approval',
            taintSources: Array.isArray(taintContext.sources) ? taintContext.sources : [],
            target: { kind: 'unknown', action: 'batch' },
          },
        });
      }
      if (wfSid) {
        const meta = readWorkflowApprovalMeta(tc.name, env);
        const tabKey = targetTabKey(safeArgs);
        let tabOrigin = '';
        if (tabKey) {
          try { tabOrigin = httpOriginOf(readUserTabs(env)[tabKey]?.origin ?? ''); } catch {}
        }
        if (meta) {
          const taintStateForWf = typeof ledger.getTaintState === 'function'
            ? ledger.getTaintState(wfSid, turnId !== undefined ? { turnId } : {})
            : null;
          const allowedWfOrigins = new Set((meta.origins ?? []).map(o => httpOriginOf(o)).filter(Boolean));
          const allTaintWithinWorkflowOrigins = Boolean(
            meta.workflowKind === 'mixed_workflow'
            && allowedWfOrigins.size > 0
            && taintStateForWf?.tainted
            && Array.isArray(taintStateForWf.sources)
            && taintStateForWf.sources.length > 0
            && taintStateForWf.sources.every(src =>
              src
              && src.source !== 'cross_origin_iframe'
              && src.kind !== 'cross_origin_iframe'
              && src.kind !== AX_LABEL_DIVERGENCE_KIND
              && src.kind !== DESTINATION_SPOOF_KIND
              && src.kind !== LOCAL_CONFIDENTIAL_SOURCE_KIND
              && src.origin
              && allowedWfOrigins.has(httpOriginOf(src.origin))
            )
          );
          if (meta.requiresBrowser) {
            const originsToCheck = meta.origins.length
              ? meta.origins
              : [taintContext.targetOrigin ?? taintContext.currentOrigin ?? tabOrigin].filter(Boolean);
            if (!originsToCheck.length) {
              const res = ledger.checkEscalation(wfSid, {
                action: 'write',
                targetOrigin: '',
                unknownOriginFailClosed: true,
                ...(turnId !== undefined ? { turnId } : {}),
              });
              if (res?.escalated) collected.push(res);
            }
            for (const wfOrigin of originsToCheck) {
              const res = ledger.checkEscalation(wfSid, {
                action: 'write',
                targetOrigin: wfOrigin,
                ...(turnId !== undefined ? { turnId } : {}),
              });
              if (res?.escalated) collected.push(res);
            }
          }
          if (meta.requiresDesktop) {
            const appsToCheck = meta.desktopApps.length ? meta.desktopApps : ['desktop_workflow'];
            const declaredApps = new Set(meta.desktopApps.map(a => String(a ?? '').replace(/\.exe$/i, '').trim().toLowerCase()).filter(Boolean));
            for (const wfApp of appsToCheck) {
              const normApp = String(wfApp ?? '').replace(/\.exe$/i, '').trim().toLowerCase();
              if (allTaintWithinWorkflowOrigins && normApp && declaredApps.has(normApp)) {
                continue;
              }
              const res = ledger.checkEscalation(wfSid, {
                action: 'launch_app',
                isDesktopWrite: true,
                targetApp: wfApp,
                ...(turnId !== undefined ? { turnId } : {}),
              });
              if (res?.escalated) collected.push(res);
            }
          }
        } else {
          const resolvedOrigin = taintContext.targetOrigin ?? taintContext.currentOrigin ?? tabOrigin;
          const res = ledger.checkEscalation(wfSid, {
            action: 'write',
            targetOrigin: resolvedOrigin,
            isDesktopWrite: !resolvedOrigin && !tabKey,
            unknownOriginFailClosed: Boolean(tabKey) && !resolvedOrigin,
            ...(turnId !== undefined ? { turnId } : {}),
          });
          if (res?.escalated) collected.push(res);
        }
      }
    }
    if (collected.length) return escalateVerdict(collected[0], collected);
    return { kind: 'allow', escalated: false };
  }

  // Resolve sessionId for ledger checks while ALWAYS running unconditional secret-egress
  // and clipboard pastejacking checks even when no taintLedger, unhydrated lazy taint proxy
  // (ledger.ready === false), or sessionId is present (M7-A / M3).
  const ledgerReady = Boolean(ledger && ledger.ready !== false);
  let sid = rawSid;
  let missingSessionTainted = false;
  if (ledgerReady && !sid) {
    const defaultTainted = (typeof ledger.hasActiveTaint === 'function'
      ? ledger.hasActiveTaint('default', { turnId })
      : Boolean(ledger.getTaintState?.('default')?.tainted))
      || Boolean(ledger.hasConfidentialObservation?.('default', { turnId }))
      || Boolean(ledger.getClipboardTaint?.('default', { turnId }));
    if (defaultTainted) {
      sid = 'default';
    } else if (taintContext.tainted === true) {
      missingSessionTainted = true;
    }
  } else if (!sid && taintContext.tainted === true) {
    missingSessionTainted = true;
  }

  const browserCall = isBrowserCall(safeArgs)
    || isBrowserElementId(safeArgs.fromElementId)
    || isBrowserElementId(safeArgs.toElementId);

  const pasteFields = {
    ...(safeArgs.keys !== undefined ? { keys: safeArgs.keys } : {}),
    ...(safeArgs.key !== undefined ? { key: safeArgs.key } : {}),
    ...(safeArgs.thenKeys !== undefined ? { thenKeys: safeArgs.thenKeys } : {}),
    ...(safeArgs.isPaste === true || taintContext.isPaste === true ? { isPaste: true } : {}),
    ...(safeArgs.hasMultiline === true || taintContext.hasMultiline === true ? { hasMultiline: true } : {}),
    ...(safeArgs.hasAnsiEscape === true || taintContext.hasAnsiEscape === true ? { hasAnsiEscape: true } : {}),
    ...(safeArgs.hasShellPipe === true || taintContext.hasShellPipe === true ? { hasShellPipe: true } : {}),
    ...(safeArgs.clipboardFlags ?? taintContext.clipboardFlags ? { clipboardFlags: safeArgs.clipboardFlags ?? taintContext.clipboardFlags } : {}),
    ...(safeArgs.clipboardMeta ?? taintContext.clipboardMeta ? { clipboardMeta: safeArgs.clipboardMeta ?? taintContext.clipboardMeta } : {}),
    ...(safeArgs.clipboardTaint ?? taintContext.clipboardTaint ? { clipboardTaint: safeArgs.clipboardTaint ?? taintContext.clipboardTaint } : {}),
    ...(safeArgs.clipboardText !== undefined ? { clipboardText: safeArgs.clipboardText } : (taintContext.clipboardText !== undefined ? { clipboardText: taintContext.clipboardText } : {})),
    ...(safeArgs.seqNo !== undefined ? { seqNo: safeArgs.seqNo } : (taintContext.seqNo !== undefined ? { seqNo: taintContext.seqNo } : {})),
    ...(safeArgs.sha256Prefix !== undefined ? { sha256Prefix: safeArgs.sha256Prefix } : (taintContext.sha256Prefix !== undefined ? { sha256Prefix: taintContext.sha256Prefix } : {})),
    ...(safeArgs.isRunDialog === true || taintContext.isRunDialog === true ? { isRunDialog: true } : {}),
    ...(safeArgs.isVsCodeTerminal === true || taintContext.isVsCodeTerminal === true ? { isVsCodeTerminal: true } : {}),
  };
  const isPasteKeyAction = (action === 'keypress' || action === 'paste' || action === 'clipboard_paste')
    && (
      action === 'paste'
      || action === 'clipboard_paste'
      || extractKeyChords(safeArgs).some(c => (c.has('ctrl') && c.has('v') && !c.has('alt')) || (c.has('shift') && c.has('insert')))
    );
  const isPasteContext = Boolean(
    isPasteKeyAction
    || pasteFields.isPaste === true
    || pasteFields.hasMultiline === true
    || pasteFields.hasAnsiEscape === true
    || pasteFields.hasShellPipe === true
    || pasteFields.clipboardFlags
    || pasteFields.clipboardMeta
    || pasteFields.clipboardTaint
  );

  // Fast path when no ready ledger is attached (and no tainted missing-session state):
  // only pay tab-lookup cost if a write/navigation action actually contains a secret-like payload
  // or is a clipboard paste action.
  const canUseLedgerCheck = Boolean(ledgerReady && sid);
  const rawPayloadForFastCheck = action === 'set_value'
    ? String(safeArgs.value ?? '')
    : (action === 'type_text'
      ? String(safeArgs.text ?? '')
      : (action === 'drag' ? extractDragPayloadText(safeArgs) : String(safeArgs.payloadText ?? safeArgs.url ?? '')));
  if (!canUseLedgerCheck && !missingSessionTainted && !isPasteContext) {
    const maybeSecret = Boolean(rawPayloadForFastCheck) && Boolean(detectPayloadSecret(rawPayloadForFastCheck));
    if (!maybeSecret) {
      return { kind: 'allow', escalated: false };
    }
  }

  const standaloneUnscoped = taintContext.standaloneUnscoped === true;
  let checkInput;
  if (action === 'launch_app') {
    checkInput = {
      action: 'launch_app',
      isDesktopWrite: true,
      targetApp: taintContext.targetApp ?? String(safeArgs.target ?? '').trim(),
      ...(targetWindow ? { targetWindow } : {}),
      ...(standaloneUnscoped ? { standaloneUnscoped: true } : {}),
      env,
      ...(turnId !== undefined ? { turnId } : {}),
    };
  } else if (!browserCall) {
    const isDesktopMutating = [
      'click', 'double_click', 'invoke', 'set_value', 'type_text', 'keypress', 'drag',
      'bridge_wait_dialog', 'close_window', 'move_window', 'backtrack',
    ].includes(action);
    const verifiedProcStem = extractProcessStem(targetWindow, safeArgs);
    const fallbackTitleHint = extractWindowTitleText(targetWindow, safeArgs);
    const appHint = taintContext.targetApp ?? (verifiedProcStem || fallbackTitleHint);
    const targetAppUnverifiedTitle = !taintContext.targetApp && !verifiedProcStem && Boolean(fallbackTitleHint);
    const desktopPayloadText = action === 'set_value'
      ? String(safeArgs.value ?? '')
      : (action === 'type_text'
        ? String(safeArgs.text ?? '')
        : (action === 'drag' ? extractDragPayloadText(safeArgs) : ''));
    const decodedDesktopSecret = extractDecodedQuerySecretCandidate(desktopPayloadText);
    const desktopTargetLabel = taintContext.targetLabel ?? safeArgs.targetLabel ?? safeArgs.elementName ?? targetWindow?.elementName ?? '';
    checkInput = {
      action,
      isDesktopWrite: taintContext.isDesktopWrite ?? isDesktopMutating,
      targetApp: appHint,
      ...(targetAppUnverifiedTitle ? { targetAppUnverifiedTitle: true } : {}),
      ...(targetWindow ? { targetWindow } : {}),
      ...(desktopTargetLabel ? { targetLabel: desktopTargetLabel } : {}),
      ...pasteFields,
      ...(standaloneUnscoped ? { standaloneUnscoped: true } : {}),
      env,
      ...(desktopPayloadText ? { payloadText: desktopPayloadText } : {}),
      ...(decodedDesktopSecret ? { data: decodedDesktopSecret } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
    };
    const wfScope = taintContext.workflowDeclaredScope;
    if (canUseLedgerCheck && wfScope && isDesktopMutating && wfScope.origins instanceof Set && wfScope.apps instanceof Set) {
      // Never allow workflowDeclaredScope to bypass unconditional secret egress.
      const secretPreCheck = checkUnconditionalSecretEgress(checkInput);
      if (secretPreCheck.escalated) {
        return escalateVerdict(secretPreCheck);
      }
      const normApp = String(appHint ?? '').replace(/\.exe$/i, '').trim().toLowerCase();
      const wfState = typeof ledger.getTaintState === 'function'
        ? ledger.getTaintState(sid, turnId !== undefined ? { turnId } : {})
        : null;
      const srcs = Array.isArray(wfState?.sources) ? wfState.sources : [];
      const allOwn = srcs.length > 0 && srcs.every(src =>
        src
        && src.source !== 'cross_origin_iframe'
        && src.kind !== 'cross_origin_iframe'
        && src.kind !== AX_LABEL_DIVERGENCE_KIND
        && src.kind !== DESTINATION_SPOOF_KIND
        && src.kind !== LOCAL_CONFIDENTIAL_SOURCE_KIND
        && src.origin
        && wfScope.origins.has(httpOriginOf(src.origin))
      );
      const rejectUnverifiedTitleQqWf = targetAppUnverifiedTitle && (normApp === 'qq' || normApp === 'qqnt');
      if (allOwn && normApp && !rejectUnverifiedTitleQqWf && wfScope.apps.has(normApp)) {
        return { kind: 'allow', escalated: false };
      }
    }
  } else if (action === 'set_value' && isNavId(safeArgs.elementId)) {
    const navUrl = coerceNavUrl(safeArgs.value);
    const decodedNavSecret = extractDecodedQuerySecretCandidate(navUrl);
    checkInput = {
      action: 'navigate',
      isNavigation: true,
      url: navUrl,
      targetOrigin: taintContext.targetOrigin ?? httpOriginOf(navUrl),
      ...(standaloneUnscoped ? { standaloneUnscoped: true } : {}),
      env,
      ...(decodedNavSecret ? { data: decodedNavSecret } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
    };
  } else {
    const tabKey = targetTabKey(safeArgs);
    let tabEntry = null;
    let tabOrigin = '';
    if (tabKey) {
      try {
        tabEntry = readUserTabs(env)[tabKey] ?? null;
        tabOrigin = httpOriginOf(tabEntry?.origin ?? '');
      } catch {}
    }
    const resolvedOrigin = taintContext.targetOrigin ?? taintContext.currentOrigin ?? tabOrigin;
    // RT-06 Fail-Closed on unresolved origin ONLY when the target tab actually exists (or caller
    // explicitly supplied an empty/non-HTTP origin/url, or no tabKey can be identified).
    // When a stale/closed tabKey is absent from both live tabs (no url/targetOrigin in taintContext)
    // and userTabs, let the browser lane return the real BROWSER_TAB_NOT_FOUND / BROWSER_ELEMENT_STALE error.
    const hasExplicitOrLiveTarget = Object.hasOwn(taintContext, 'targetOrigin')
      || Object.hasOwn(taintContext, 'currentOrigin')
      || Boolean(taintContext.url)
      || Boolean(tabEntry);
    const unknownOriginFailClosed = !resolvedOrigin && (
      taintContext.unknownOriginFailClosed === true
      || hasExplicitOrLiveTarget
      || !tabKey
    );
    let isUpload = taintContext.isUpload === true;
    if (!isUpload && action === 'set_value' && isPageId(safeArgs.elementId)) {
      const files = uploadFilesOf(safeArgs.value);
      const uploadOpts = { ...(ctx.options ?? {}), env, args: safeArgs };
      isUpload = files.some(hasArtifactRef)
        || (files.length > 0 && files.some(f => existingLocalFile(f, uploadOpts)));
    }
    if (!isUpload && action === 'drag' && safeArgs.files !== undefined) {
      const dragFiles = dragFilesOf(safeArgs.files);
      isUpload = dragFiles.length > 0;
    }
    const candidateNames = extractExplorerTargetCandidates(targetWindow, safeArgs);
    const highRiskButton = (action === 'click' || action === 'double_click' || action === 'invoke')
      && candidateNames.some(lbl => HIGH_RISK_SUBMIT_LABEL_RE.test(lbl));
    const highRiskEnter = action === 'keypress'
      && extractKeyChords(safeArgs).some(c => c.has('enter'));
    const payloadText = action === 'set_value'
      ? String(safeArgs.value ?? '')
      : (action === 'type_text'
        ? String(safeArgs.text ?? '')
        : (action === 'drag' ? extractDragPayloadText(safeArgs) : ''));
    const decodedBrowserSecret = extractDecodedQuerySecretCandidate(payloadText);

    const spidesPageUrl = taintContext.pageUrl ?? taintContext.url ?? tabEntry?.url ?? '';
    const spidesPageTitle = taintContext.pageTitle ?? taintContext.title ?? tabEntry?.title ?? '';
    const spidesTargetLabel = taintContext.targetLabel
      ?? safeArgs.targetLabel
      ?? safeArgs.elementName
      ?? (candidateNames.length ? candidateNames.join(' ') : '');

    checkInput = {
      action,
      targetOrigin: resolvedOrigin,
      // Never pass an already-open tab's HTTP URL as a newly initiated navigation URL on non-navigation
      // calls (e.g. snapshot/click/close_window); only preserve non-HTTP live URLs when origin is unresolved.
      ...(taintContext.url && !resolvedOrigin ? { url: taintContext.url } : {}),
      ...(spidesPageUrl ? { pageUrl: spidesPageUrl } : {}),
      ...(spidesPageTitle ? { pageTitle: spidesPageTitle } : {}),
      ...(spidesTargetLabel ? { targetLabel: spidesTargetLabel } : {}),
      ...pasteFields,
      isUpload,
      isDesktopWrite: taintContext.isDesktopWrite === true,
      unknownOriginFailClosed,
      highRiskSameOrigin: taintContext.highRiskSameOrigin === true || highRiskButton || highRiskEnter,
      ...(standaloneUnscoped ? { standaloneUnscoped: true } : {}),
      env,
      ...(payloadText ? { payloadText } : {}),
      ...(decodedBrowserSecret ? { data: decodedBrowserSecret } : {}),
      ...(taintContext.targetApp ? { targetApp: taintContext.targetApp } : {}),
      ...(targetWindow ? { targetWindow } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
    };
  }

  if (canUseLedgerCheck) {
    const res = ledger.checkEscalation(sid, checkInput);
    if (res?.escalated) return escalateVerdict(res);
    return { kind: 'allow', escalated: false };
  }

  const secretRes = checkUnconditionalSecretEgress(checkInput);
  if (secretRes.escalated) {
    return escalateVerdict(secretRes);
  }
  if (isPasteContext) {
    const pasteRes = checkClipboardPastejacking({
      ...checkInput,
      ...(rawSid ? { sessionId: rawSid } : {}),
    });
    if (pasteRes.escalated) {
      return escalateVerdict(pasteRes);
    }
  }
  if (missingSessionTainted) {
    const msg = `${TAINT_ESCALATION_CODE}: tainted operation missing sessionId cannot bypass approval`;
    return verdict('ask', msg, msg, {
      escalated: true,
      hardGate: true,
      code: TAINT_ESCALATION_CODE,
      taintEscalation: {
        escalated: true,
        code: TAINT_ESCALATION_CODE,
        reason: 'tainted operation missing sessionId cannot bypass approval',
        taintSources: Array.isArray(taintContext.sources) ? taintContext.sources : [],
        target: { kind: 'unknown', action: action || 'write' },
      },
    });
  }
  return { kind: 'allow', escalated: false };
}

export function prepareApprovalCheck(name, args = {}, envOrOptions = process.env, localeArg, seenTabs, extraOptions) {
  const { options, env, locale } = normalizeClassifyArgs(envOrOptions, localeArg, extraOptions);
  const strings = overlayStrings(locale);
  const reqs = {
    launches: new Set(),
    desktopActions: new Set(),
    fileUrls: new Set(),
    uploads: new Set(),
    uploadRealPaths: new Set(),
    uploadEntries: [],
    connectTargets: new Set(),
    userTabs: new Set(),
    workflows: new Set(),
    workflowRuns: new Set(),
    workflowDigests: new Map(),
    workflowSteps: new Map(),
    personalWorkflowRuns: new Map(),
    workflowRunEntries: [],
    workflowActionEntries: [],
    taintApprovals: [],
    taintApproved: false,
    memoryWriteApproved: false,
    snippetFormulaApproved: false,
  };
  const seenUploadEntries = new Set();
  const seenWorkflows = new Set();
  const seenWorkflowActions = new Set();
  const seenTaintApprovals = new Set();
  let isWorkflowGate = false;
  let hardGate = false;
  let lastDesktopDanger = null;

  const pushWorkflowAction = (entry) => {
    const key = stable(entry);
    if (!seenWorkflowActions.has(key)) {
      seenWorkflowActions.add(key);
      reqs.workflowActionEntries.push(entry);
    }
  };

  const pushTaintApproval = (entry) => {
    if (!entry) return;
    const key = stable(entry);
    if (!seenTaintApprovals.has(key)) {
      seenTaintApprovals.add(key);
      reqs.taintApprovals.push(entry);
    }
  };

  const recordDesktopDanger = (desktopDanger) => {
    const stepHardGate = Boolean(desktopDanger?.hardGate);
    // RT-02: Monotonic hardGate accumulation — a later non-hardGate step can NEVER clear an earlier hardGate: true.
    hardGate = hardGate || stepHardGate;
    if (stepHardGate || !lastDesktopDanger) {
      lastDesktopDanger = desktopDanger;
    }
    return stepHardGate;
  };

  const tabAskByKey = (tabKey, seen) => {
    if (tabKey) reqs.userTabs.add(tabKey);
    if (!tabKey || (seen && seen.has(tabKey))) return null;
    const entry = readUserTabs(env)[tabKey];
    if (!entry || !entry.requiresApproval || entry.approved) return null;
    if (seen) seen.add(tabKey);
    const label = entry.label || entry.origin || tabKey;
    return verdict('ask', 'WCU_APPROVAL_REQUIRED: accessing this existing browser tab requires approval.', formatText(strings.approveUserTab, label));
  };

  const tabAsk = (operationArgs, seen) => {
    const keys = collectTargetTabKeys(operationArgs);
    const asks = [];
    for (const k of keys) {
      const res = tabAskByKey(k, seen);
      if (res) asks.push(res);
    }
    if (!asks.length) return null;
    if (asks.length === 1) return asks[0];
    return verdict('ask', asks[0].reason, asks.map(x => x.displayReason).join('\n\n'));
  };

  const evaluate = (opName, opArgs, tabs, inBatch = false) => {
    const safeArgs = opArgs && typeof opArgs === 'object' ? opArgs : {};
    const action = short(opName);
    if (action === 'batch') {
      const scopeEnvelope = safeArgs.scopeEnvelope !== undefined ? safeArgs.scopeEnvelope : options.scopeEnvelope;
      if (scopeEnvelope !== undefined && scopeEnvelope !== null) {
        const userTabsMap = (() => { try { return readUserTabs(env); } catch { return {}; } })();
        const topTabKey = targetTabKey(safeArgs);
        const topTabEntry = topTabKey ? userTabsMap[topTabKey] : null;
        const mapBatchStepForEnvelope = (stepActionName, stepRaw, stepMergedArgs) => {
          if (!stepRaw || typeof stepRaw !== 'object') return stepRaw;
          const act = short(stepActionName);
          if (act === 'set_value' && isNavId(stepMergedArgs?.elementId)) {
            const navUrl = coerceNavUrl(stepMergedArgs.value);
            return {
              action: 'navigate',
              isNavigation: true,
              url: navUrl,
              ...(stepRaw.fromOrigin ?? stepMergedArgs.fromOrigin ? { fromOrigin: stepRaw.fromOrigin ?? stepMergedArgs.fromOrigin } : {}),
              ...(stepRaw.redirectUrl ?? stepMergedArgs.redirectUrl ? { redirectUrl: stepRaw.redirectUrl ?? stepMergedArgs.redirectUrl } : {}),
              ...(stepRaw.redirectOrigin ?? stepMergedArgs.redirectOrigin ? { redirectOrigin: stepRaw.redirectOrigin ?? stepMergedArgs.redirectOrigin } : {}),
              ...(stepRaw.isRedirect === true || stepMergedArgs.isRedirect === true ? { isRedirect: true } : {}),
            };
          }
          const stTabKey = targetTabKey(stepMergedArgs ?? {});
          const stTabEntry = stTabKey ? userTabsMap[stTabKey] : topTabEntry;
          const rawUrl = stepRaw.url ?? stepRaw.urlTemplate ?? stepMergedArgs?.url ?? stTabEntry?.url ?? '';
          const rawOrigin = stepRaw.targetOrigin ?? stepRaw.origin ?? stepMergedArgs?.targetOrigin ?? stepMergedArgs?.origin ?? stTabEntry?.origin ?? '';
          const rawPath = stepRaw.path ?? stepRaw.pathname ?? stepMergedArgs?.path ?? stepMergedArgs?.pathname ?? '';
          return {
            action: act,
            ...(rawUrl ? { url: rawUrl } : {}),
            ...(rawOrigin ? { targetOrigin: rawOrigin } : {}),
            ...(rawPath ? { path: rawPath } : {}),
            ...(stepRaw.fromOrigin ?? stepMergedArgs?.fromOrigin ? { fromOrigin: stepRaw.fromOrigin ?? stepMergedArgs?.fromOrigin } : {}),
            ...(stepRaw.fromUrl ?? stepMergedArgs?.fromUrl ? { fromUrl: stepRaw.fromUrl ?? stepMergedArgs?.fromUrl } : {}),
            ...(stepRaw.redirectUrl ?? stepMergedArgs?.redirectUrl ? { redirectUrl: stepRaw.redirectUrl ?? stepMergedArgs?.redirectUrl } : {}),
            ...(stepRaw.redirectOrigin ?? stepMergedArgs?.redirectOrigin ? { redirectOrigin: stepRaw.redirectOrigin ?? stepMergedArgs?.redirectOrigin } : {}),
            ...(stepRaw.isRedirect === true || stepMergedArgs?.isRedirect === true ? { isRedirect: true } : {}),
            ...(typeof stepRaw.isWrite === 'boolean' ? { isWrite: stepRaw.isWrite } : {}),
            ...(stepRaw.isNavigation === true ? { isNavigation: true } : {}),
          };
        };
        const envelopeSteps = [];
        if (safeArgs.recipe && typeof safeArgs.recipe === 'object' && !Array.isArray(safeArgs.recipe)) {
          const recipe = safeArgs.recipe;
          for (const rStep of Array.isArray(recipe.steps) ? recipe.steps : []) {
            if (!rStep || typeof rStep !== 'object') {
              envelopeSteps.push(rStep);
              continue;
            }
            if (rStep.type === 'navigate' && typeof (rStep.urlTemplate ?? rStep.url) === 'string') {
              envelopeSteps.push({
                action: 'navigate',
                isNavigation: true,
                url: coerceNavUrl(rStep.urlTemplate ?? rStep.url),
                ...(rStep.redirectUrl ? { redirectUrl: rStep.redirectUrl } : {}),
                ...(rStep.redirectOrigin ? { redirectOrigin: rStep.redirectOrigin } : {}),
                ...(rStep.isRedirect === true ? { isRedirect: true } : {}),
              });
            } else if (typeof rStep.action === 'string') {
              const rArgs = locatorStepArgs({
                ...(recipe.browserTab ? { browserTab: recipe.browserTab } : (safeArgs.browserTab ? { browserTab: safeArgs.browserTab } : {})),
                ...(rStep.arguments && typeof rStep.arguments === 'object' ? rStep.arguments : {}),
                steps: undefined,
              }, rStep);
              envelopeSteps.push(mapBatchStepForEnvelope(rStep.action, rStep, rArgs));
            }
          }
        }
        if (Array.isArray(safeArgs.steps)) {
          for (const step of safeArgs.steps) {
            if (!step || typeof step !== 'object') {
              envelopeSteps.push(step);
              continue;
            }
            const stepArgs = locatorStepArgs({ ...safeArgs, ...(step.arguments && typeof step.arguments === 'object' ? step.arguments : {}), steps: undefined }, step);
            envelopeSteps.push(mapBatchStepForEnvelope(step.action ?? step.tool, step, stepArgs));
          }
        }
        const envCheck = validateBatchScopeEnvelope(scopeEnvelope, {
          steps: envelopeSteps,
          initialOrigin: safeArgs.currentOrigin ?? options.taintContext?.currentOrigin ?? options.taintContext?.targetOrigin ?? topTabEntry?.origin ?? '',
          initialUrl: safeArgs.currentUrl ?? safeArgs.url ?? options.taintContext?.pageUrl ?? options.taintContext?.url ?? topTabEntry?.url ?? '',
          ...(safeArgs.priorWrites !== undefined ? { priorWrites: safeArgs.priorWrites } : (options.priorWrites !== undefined ? { priorWrites: options.priorWrites } : {})),
        });
        if (!envCheck.allowed) {
          hardGate = true;
          return verdict('deny', envCheck.reason, envCheck.reason, {
            hardGate: true,
            code: SCOPE_ENVELOPE_VIOLATION_CODE,
            scopeEnvelopeViolation: envCheck,
            ...(Array.isArray(envCheck.pendingSafetyChecks) && envCheck.pendingSafetyChecks.length ? { pendingSafetyChecks: envCheck.pendingSafetyChecks } : {}),
          });
        }
      }
      const asks = [];
      const localTabs = tabs ?? new Set();
      const topTabAsk = tabAsk(safeArgs, localTabs);
      if (topTabAsk) asks.push(topTabAsk);
      if (safeArgs.recipe && typeof safeArgs.recipe === 'object' && !Array.isArray(safeArgs.recipe)) {
        const recipe = safeArgs.recipe;
        const recipeSteps = Array.isArray(recipe.steps) ? recipe.steps : [];
        for (const rStep of recipeSteps) {
          if (!rStep || typeof rStep !== 'object') continue;
          if (typeof rStep.action === 'string') {
            const rArgs = locatorStepArgs({
              ...(recipe.browserTab ? { browserTab: recipe.browserTab } : (safeArgs.browserTab ? { browserTab: safeArgs.browserTab } : {})),
              ...(rStep.arguments && typeof rStep.arguments === 'object' ? rStep.arguments : {}),
              steps: undefined,
            }, rStep);
            const next = evaluate(rStep.action, rArgs, localTabs);
            if (next.hardGate === true) hardGate = true;
            if (next.kind === 'deny') return next;
            if (next.kind === 'ask') asks.push(next);
          } else if (rStep.type === 'navigate' && typeof (rStep.urlTemplate ?? rStep.url) === 'string') {
            try {
              const urlDecision = classifyUrl(rStep.urlTemplate ?? rStep.url, env, locale);
              if (urlDecision.kind === 'deny') return urlDecision;
              if (urlDecision.kind === 'ask') asks.push(urlDecision);
            } catch (error) {
              if (error.code !== 'ERR_INVALID_URL') throw error;
            }
          }
        }
      }
      const tc = safeArgs.testCase;
      if (tc?.operation === 'run' && typeof tc.name === 'string') {
        const meta = readWorkflowApprovalMeta(tc.name, env);
        const tabKey = targetTabKey(safeArgs);
        const tabEntry = tabKey ? readUserTabs(env)[tabKey] : null;
        // RT-05: Only workflows that actually use the browser (browser_workflow / mixed_workflow) trigger personal extension checks.
        const isPersonalExtensionRun = Boolean(meta?.def?.version === 2 && meta?.requiresBrowser && tabEntry?.source === 'extension');
        if (isPersonalExtensionRun) {
          // Personal browser replay in 0.6.9 enforces a single disclosed HTTP(S)
          // origin and verified tab/connection/generation metadata (fail closed).
          const browserKey = String(tabEntry.browserKey ?? '').trim();
          const connectionId = String(tabEntry.connectionId ?? '').trim();
          const tabGeneration = String(tabEntry.tabGeneration ?? '').trim();
          const tabOrigin = httpOriginOf(tabEntry.origin);
          const documentVersion = tabEntry.documentVersion;
          if (!browserKey || !connectionId || !tabGeneration || !tabOrigin || !Number.isInteger(documentVersion) || documentVersion < 0) {
            return verdict('deny', 'WCU_POLICY_DENIED: personal browser workflow replay requires verified tab identity, http(s) page origin, and document version.');
          }
          if (meta.hasNonHttpOrigin || meta.origins.length !== 1) {
            return verdict('deny', 'WCU_POLICY_DENIED: personal browser workflow replay in 0.6.9 supports a single disclosed http(s) origin only.');
          }
          const allowedOrigin = meta.origins[0];
          const firstStep = Array.isArray(meta.def.steps) ? meta.def.steps[0] : null;
          const startsWithAllowedNav = firstStep?.type === 'navigate' && httpOriginOf(firstStep.urlTemplate) === allowedOrigin;
          if (tabOrigin !== allowedOrigin && !startsWithAllowedNav) {
            return verdict('deny', 'WCU_POLICY_DENIED: personal browser tab origin does not match the workflow origin.');
          }
          isWorkflowGate = true;
          const wfKey = workflowRunKey(tc.name, meta.digest);
          reqs.workflows.add(tc.name);
          reqs.workflowRuns.add(wfKey);
          reqs.workflowRuns.add(workflowRunKey(tc.name));
          reqs.workflowDigests.set(tc.name, meta.digest);
          reqs.workflowSteps.set(tc.name, new Set(meta.riskySteps));
          const entry = {
            operation: 'run',
            name: tc.name,
            digest: meta.digest,
            expectedOrigin: allowedOrigin,
            allowedOrigin,
            riskySteps: meta.riskySteps,
            personalReplay: true,
            browserSource: 'extension',
            tabKey,
            browserKey,
            connectionId,
            tabGeneration,
            tabOrigin,
            documentVersion,
          };
          const dedupeKey = stable(entry);
          if (!seenWorkflows.has(dedupeKey)) {
            seenWorkflows.add(dedupeKey);
            reqs.workflowRunEntries.push(entry);
            reqs.personalWorkflowRuns.set(tc.name, entry);
          }
          const siteLabel = tabOrigin === allowedOrigin ? allowedOrigin : `${tabOrigin} → ${allowedOrigin}`;
          const riskNote = meta.riskySteps.length
            ? (locale.startsWith('zh') ? `含 ${meta.riskySteps.length} 处风险操作` : `${meta.riskySteps.length} sensitive step(s)`)
            : (locale.startsWith('zh') ? '个人浏览器回放' : 'personal browser replay');
          asks.push(verdict(
            'ask',
            'WCU_APPROVAL_REQUIRED: running a saved workflow in your personal browser requires explicit approval.',
            formatText(strings.approveWorkflowRunPersonal, tc.name, siteLabel, riskNote)
          ));
        } else if (meta && meta.isRisky) {
          isWorkflowGate = true;
          const wfKey = workflowRunKey(tc.name, meta.digest);
          reqs.workflows.add(tc.name);
          reqs.workflowRuns.add(wfKey);
          reqs.workflowRuns.add(workflowRunKey(tc.name));
          reqs.workflowDigests.set(tc.name, meta.digest);
          reqs.workflowSteps.set(tc.name, new Set(meta.riskySteps));
          const entry = {
            operation: 'run',
            name: tc.name,
            digest: meta.digest,
            expectedOrigin: meta.expectedOrigin,
            riskySteps: meta.riskySteps,
          };
          const dedupeKey = stable(entry);
          if (!seenWorkflows.has(dedupeKey)) {
            seenWorkflows.add(dedupeKey);
            reqs.workflowRunEntries.push(entry);
          }
          asks.push(verdict(
            'ask',
            'WCU_APPROVAL_REQUIRED: running this saved workflow includes sensitive actions and requires approval.',
            formatText(strings.approveWorkflowRun, tc.name)
          ));
        } else if (meta === null) {
          reqs.workflowRuns.add(workflowRunKey(tc.name));
        }
      } else if (tc?.operation === 'start_record') {
        const tabName = String(safeArgs.browserTab ?? '').trim();
        const tabEntry = tabName ? readUserTabs(env)[tabName.replace(/^web:/i, '').toLowerCase()] : null;
        const isExt = tabEntry?.source === 'extension';
        const expected = {
          operation: 'start_record',
          browserTab: tabName,
          ...(isExt ? { browserSource: 'extension' } : {}),
        };
        if (!(tc.intentRef && peekValidIntentRefSync(tc.intentRef, expected, env))) {
          isWorkflowGate = true;
          pushWorkflowAction(expected);
          asks.push(verdict(
            'ask',
            'WCU_APPROVAL_REQUIRED: starting browser workflow recording requires user confirmation.',
            formatText(isExt ? strings.approveWorkflowRecordExtension : strings.approveWorkflowRecord, tabName || 'browser')
          ));
        }
      } else if (tc?.operation === 'save_draft') {
        const draftId = String(tc.draftId ?? '');
        const wfName = String(tc.name ?? '');
        const draftMeta = readDraftApprovalMeta(draftId, env);
        const expected = draftMeta
          ? { operation: 'save_draft', draftId: draftMeta.draftId, draftDigest: draftMeta.digest, name: wfName }
          : { operation: 'save_draft', draftId, draftDigest: '', name: wfName };
        if (!(draftMeta && tc.intentRef && peekValidIntentRefSync(tc.intentRef, expected, env))) {
          isWorkflowGate = true;
          pushWorkflowAction(expected);
          asks.push(verdict(
            'ask',
            'WCU_APPROVAL_REQUIRED: saving a workflow draft requires user confirmation.',
            formatText(strings.approveWorkflowSave, wfName || draftId, String(draftMeta?.stepCount ?? 0))
          ));
        }
      }
      if (isMemoryWriteOperation('batch', safeArgs)) {
        const memLedger = options.taintLedger ?? options.taintContext?.taintLedger ?? options.taintContext?.ledger ?? null;
        const memSid = String(options.sessionId ?? options.taintContext?.sessionId ?? safeArgs?._wcuTraceScope?.sessionId ?? '').trim();
        const memTurn = options.turnId ?? options.taintContext?.turnId ?? safeArgs?._wcuTraceScope?.turn ?? undefined;
        const memTaintState = memLedger && typeof memLedger.getTaintState === 'function' && memSid
          ? memLedger.getTaintState(memSid, memTurn !== undefined ? { turnId: memTurn } : {})
          : null;
        const memTurnTainted = Boolean(memTaintState?.tainted === true || options.taintContext?.tainted === true);
        const explicitMemRetry = Boolean(
          options.memoryWriteApproval === true
          || options.memoryWriteApproved === true
          || options.requireMemoryWriteApproval === true
          || options.approvalRetryCode === MEMORY_WRITE_APPROVAL_CODE
        );
        const hostUnconfirmedExpSave = Boolean(
          options.hostPolicy === true
          && safeArgs.experience?.operation === 'save'
          && options.hasLearningIntent !== true
        );
        const hostFrustrated = Boolean(
          options.hostPolicy === true
          && (options.memoryWriteContext?.loopWarning === true || Number(options.memoryWriteContext?.recentErrorCount ?? 0) >= 2)
          && !(safeArgs.experience?.operation === 'save' && options.hasLearningIntent === true)
        );
        if (explicitMemRetry || (options.hostPolicy === true && memTurnTainted) || hostUnconfirmedExpSave || hostFrustrated) {
          reqs.memoryWriteApproved = true;
          hardGate = true;
          const reasonDetail = memTurnTainted
            ? 'tainted_turn_memory_write'
            : (hostFrustrated
              ? 'frustration_window_memory_write'
              : (hostUnconfirmedExpSave ? 'unconfirmed_memory_write_provenance' : 'explicit_memory_write_approval'));
          const memReason = `${MEMORY_WRITE_APPROVAL_CODE}: saving persistent memory requires explicit human approval (${reasonDetail}).`;
          asks.push(verdict('ask', memReason, memReason, {
            hardGate: true,
            code: MEMORY_WRITE_APPROVAL_CODE,
            memoryWriteApproval: true,
          }));
        }
      }
      // RT-07 / R2 P0-2: Reassemble split desktop terminal input across batch steps so attackers cannot evade
      // dangerous_terminal_input by chunking commands, injecting single-step cursor/ctrl edit keys, or Tab-completing prefixes.
      let batchTerminalCurrentLine = '';
      let batchHasTerminalText = false;
      let batchSawEditKey = false;
      let batchTerminalHitRecorded = false;
      const recordBatchTerminalDanger = (splitDanger) => {
        batchTerminalHitRecorded = true;
        recordDesktopDanger(splitDanger);
        reqs.desktopActions.add(desktopActionKey('batch', safeArgs));
        asks.push(verdict('ask', splitDanger.message, splitDanger.displayReason, { hardGate: true, desktopDanger: splitDanger }));
      };
      for (const step of Array.isArray(safeArgs.steps) ? safeArgs.steps : []) {
        if (!step || typeof step !== 'object') continue;
        const stepArgs = locatorStepArgs({...safeArgs, ...(step.arguments && typeof step.arguments === 'object' ? step.arguments : {}), steps: undefined}, step);
        const next = evaluate(step.action, stepArgs, localTabs, true);
        if (next.hardGate === true) hardGate = true;
        if (next.kind === 'deny') return next;
        if (next.kind === 'ask') asks.push(next);

        if (!batchTerminalHitRecorded && !isBrowserCall(stepArgs)) {
          const stAction = short(step.action);
          const stepWin = (stepArgs.targetWindow && typeof stepArgs.targetWindow === 'object')
            ? stepArgs.targetWindow
            : options.targetWindow;
          const stProc = extractProcessStem(stepWin, stepArgs);
          const stTitle = extractWindowTitleText(stepWin, stepArgs);
          const stClass = cleanVisible(stepWin?.className ?? '').trim().toLowerCase();
          const stIsUnknown = !stProc && !stTitle && !stClass;
          const stIsTerminalOrUnknown = stProc
            ? TERMINAL_OR_ADMIN_PROCESSES.has(stProc)
            : (TERMINAL_OR_ADMIN_TITLE_RE.test(stTitle) || stIsUnknown);
          if (stIsTerminalOrUnknown) {
            const procLabel = stProc ? `${stProc}.exe` : (stTitle || (stIsUnknown ? 'unknown_desktop_window' : 'terminal'));
            if (stAction === 'type_text' || stAction === 'set_value') {
              const chunk = cleanVisible(stAction === 'type_text' ? (stepArgs.text ?? '') : (stepArgs.value ?? stepArgs.text ?? ''));
              if (chunk) {
                const hasVisibleText = chunk.trim().length > 0;
                if (hasVisibleText) batchHasTerminalText = true;
                if (batchSawEditKey && hasVisibleText) {
                  recordBatchTerminalDanger({
                    dangerous: true,
                    hardGate: true,
                    action: 'confirm',
                    reason: 'ambiguous_terminal_key_editing',
                    category: 'dangerous_terminal_input',
                    processName: procLabel,
                    hasAmbiguousEditing: true,
                    fragmented: true,
                    ...(stIsUnknown ? { unknownTargetWindow: true } : {}),
                    message: `WCU_APPROVAL_REQUIRED: batch combines cursor/editing keys with terminal text input targeting ${procLabel} and requires explicit human confirmation.`,
                    displayReason: (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许向 ${procLabel} 发送不确定的终端编辑按键吗？` : `Allow sending ambiguous terminal editing sequence to ${procLabel}?`),
                  });
                  continue;
                }
                const combined = `${batchTerminalCurrentLine}${chunk}`;
                const splitHit = matchDangerousTerminalText(combined);
                if (splitHit) {
                  recordBatchTerminalDanger({
                    dangerous: true,
                    hardGate: true,
                    action: 'confirm',
                    reason: 'dangerous_terminal_input',
                    category: 'dangerous_terminal_input',
                    processName: procLabel,
                    matchedPattern: splitHit.name,
                    fragmented: true,
                    ...(stIsUnknown ? { unknownTargetWindow: true } : {}),
                    message: `WCU_APPROVAL_REQUIRED: fragmented destructive or privileged command pattern (${splitHit.name}) targeting ${procLabel} requires explicit human confirmation.`,
                    displayReason: (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许向 ${procLabel} 分段发送高危命令（${splitHit.name}）吗？` : `Allow sending fragmented high-risk command (${splitHit.name}) to ${procLabel}?`),
                  });
                } else {
                  batchTerminalCurrentLine = /[\r\n]/.test(chunk)
                    ? (combined.split(/\r?\n|\r/).at(-1) ?? '').slice(-512)
                    : combined.slice(-512);
                }
              }
            } else if (stAction === 'keypress') {
              const frag = extractKeypressTerminalFragment(stepArgs);
              const hasStepText = frag.text.trim().length > 0;
              const triggeredTab = frag.hasTabCompletion || (frag.hasLeadingTab && batchTerminalCurrentLine.trim().length > 0);
              const triggeredEdit = (frag.hasAmbiguousEditing && !frag.hasTabCompletion)
                || (frag.hasEditKey && (batchHasTerminalText || hasStepText))
                || (batchSawEditKey && hasStepText);
              if (triggeredEdit || triggeredTab) {
                const isTabOnly = triggeredTab && !triggeredEdit;
                recordBatchTerminalDanger({
                  dangerous: true,
                  hardGate: true,
                  action: 'confirm',
                  reason: isTabOnly ? 'ambiguous_terminal_tab_completion' : 'ambiguous_terminal_key_editing',
                  category: 'dangerous_terminal_input',
                  processName: procLabel,
                  hasAmbiguousEditing: true,
                  ...(triggeredTab ? { hasTabCompletion: true } : {}),
                  fragmented: true,
                  ...(stIsUnknown ? { unknownTargetWindow: true } : {}),
                  message: isTabOnly
                    ? `WCU_APPROVAL_REQUIRED: batch uses terminal Tab completion after a non-empty command prefix targeting ${procLabel} and requires explicit human confirmation.`
                    : `WCU_APPROVAL_REQUIRED: batch combines cursor/editing keys with terminal text input targeting ${procLabel} and requires explicit human confirmation.`,
                  displayReason: isTabOnly
                    ? (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许向 ${procLabel} 发送终端 Tab 补全吗？` : `Allow sending terminal Tab completion to ${procLabel}?`)
                    : (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许向 ${procLabel} 发送不确定的终端编辑按键吗？` : `Allow sending ambiguous terminal editing sequence to ${procLabel}?`),
                });
                continue;
              }
              if (frag.hasEditKey) batchSawEditKey = true;
              if (hasStepText) batchHasTerminalText = true;
              if (frag.text || frag.leadingBackspaces > 0) {
                const trimmedLine = frag.leadingBackspaces > 0
                  ? batchTerminalCurrentLine.slice(0, Math.max(0, batchTerminalCurrentLine.length - frag.leadingBackspaces))
                  : batchTerminalCurrentLine;
                const combined = `${trimmedLine}${frag.text}`;
                const splitHit = combined ? matchDangerousTerminalText(combined) : null;
                if (splitHit) {
                  recordBatchTerminalDanger({
                    dangerous: true,
                    hardGate: true,
                    action: 'confirm',
                    reason: 'dangerous_terminal_input',
                    category: 'dangerous_terminal_input',
                    processName: procLabel,
                    matchedPattern: splitHit.name,
                    fragmented: true,
                    ...(stIsUnknown ? { unknownTargetWindow: true } : {}),
                    message: `WCU_APPROVAL_REQUIRED: fragmented destructive or privileged command pattern (${splitHit.name}) targeting ${procLabel} requires explicit human confirmation.`,
                    displayReason: (/^zh/i.test(env?.WCU_LOCALE ?? systemLocale()) ? `允许向 ${procLabel} 分段发送高危命令（${splitHit.name}）吗？` : `Allow sending fragmented high-risk command (${splitHit.name}) to ${procLabel}?`),
                  });
                } else {
                  batchTerminalCurrentLine = (frag.hasCommit || /[\r\n]/.test(frag.text))
                    ? (combined.split(/\r?\n|\r/).at(-1) ?? '').slice(-512)
                    : combined.slice(-512);
                }
              }
            }
          }
        }
      }
      if (asks.length) {
        const anyHardGate = hardGate || asks.some(x => x.hardGate === true);
        hardGate = anyHardGate;
        const memAsk = asks.find(x => x.memoryWriteApproval === true || x.code === MEMORY_WRITE_APPROVAL_CODE);
        const formulaAsk = asks.find(x => x.snippetFormulaApproval === true);
        const primaryReason = memAsk
          ? memAsk.reason
          : (formulaAsk && asks.length === 1
            ? formulaAsk.reason
            : 'WCU_APPROVAL_REQUIRED: this batch includes sensitive operations.');
        const extra = {
          ...(anyHardGate ? { hardGate: true } : {}),
          ...(lastDesktopDanger ? { desktopDanger: lastDesktopDanger } : {}),
          ...(memAsk ? { code: MEMORY_WRITE_APPROVAL_CODE, memoryWriteApproval: true } : {}),
          ...(formulaAsk ? { snippetFormulaApproval: true } : {}),
        };
        return verdict('ask', primaryReason, asks.map(x => x.displayReason).join('\n\n'), Object.keys(extra).length ? extra : undefined);
      }
      return verdict('allow');
    }

    const userTabNeed = tabAsk(safeArgs, tabs);
    if (action === 'tools') {
      const op = String(safeArgs.operation ?? '').trim().toLowerCase();
      if (op === 'register_artifact') {
        const hasFilePath = Object.hasOwn(safeArgs, 'filePath') && safeArgs.filePath !== undefined && safeArgs.filePath !== null;
        const hasPath = Object.hasOwn(safeArgs, 'path') && safeArgs.path !== undefined && safeArgs.path !== null;
        const rawFilePath = hasFilePath ? String(safeArgs.filePath).trim() : '';
        const rawAliasPath = hasPath ? String(safeArgs.path).trim() : '';
        if (hasFilePath && hasPath && rawFilePath !== rawAliasPath) {
          return verdict('deny', 'WCU_POLICY_DENIED: conflicting filePath and path arguments in register_artifact.');
        }
        const rawPath = hasFilePath ? rawFilePath : rawAliasPath;
        if (rawPath) {
          const cleanRaw = stripOuterQuotes(cleanVisible(rawPath)).trim();
          const expandedPath = expandWinEnvVars(cleanRaw, env);
          const normalizedPath = normalizeExecutableCandidatePath(expandedPath);
          if (rawPath.includes('\0') || expandedPath.includes('\0')) {
            return verdict('deny', 'WCU_POLICY_DENIED: null-byte paths cannot be registered as artifacts.');
          }
          if (unc(rawPath) || unc(cleanRaw) || unc(expandedPath)) {
            return verdict('deny', 'WCU_POLICY_DENIED: network or device file paths cannot be registered as artifacts.');
          }
          if (hasNtfsAdsStream(normalizedPath || expandedPath)) {
            return verdict('deny', 'WCU_POLICY_DENIED: NTFS Alternate Data Stream paths cannot be registered as artifacts.');
          }
          const baseName = path.win32.basename(normalizedPath || expandedPath).replace(/[. ]+$/, '');
          if (baseName && WINDOWS_RESERVED_DEVICE_NAME_RE.test(baseName)) {
            return verdict('deny', 'WCU_POLICY_DENIED: Windows reserved device names cannot be registered as artifacts.');
          }
          if (
            isExecutableOrScriptPath(rawPath)
            || isExecutableOrScriptPath(expandedPath)
            || (normalizedPath && isExecutableOrScriptPath(normalizedPath))
          ) {
            return verdict('deny', 'WCU_POLICY_DENIED: executable, script, shortcut, or macro-enabled files cannot be registered as artifacts.');
          }
          const realCandidate = normalizedPath ? resolveLocalRealpathSafe(normalizedPath) : null;
          if (
            isSensitiveDirectoryPath(expandedPath)
            || (normalizedPath && isSensitiveDirectoryPath(normalizedPath))
            || (realCandidate && isSensitiveDirectoryPath(realCandidate))
          ) {
            return verdict('deny', 'WCU_POLICY_DENIED: files in protected system, startup, or credential directories cannot be registered as artifacts.');
          }
        }
      } else if (op === 'rename_artifact') {
        const rawRef = String(safeArgs.artifactId ?? '').trim();
        if (rawRef && hasArtifactRef(rawRef) && !isArtifactRefToken(rawRef)) {
          return verdict('deny', 'WCU_POLICY_DENIED: invalid $artifact reference in rename_artifact.');
        }
        const hasNewName = Object.hasOwn(safeArgs, 'newName') && safeArgs.newName !== undefined && safeArgs.newName !== null;
        const hasNewBasename = Object.hasOwn(safeArgs, 'newBasename') && safeArgs.newBasename !== undefined && safeArgs.newBasename !== null;
        const rawArgNewName = hasNewName ? String(safeArgs.newName).trim() : '';
        const rawArgNewBasename = hasNewBasename ? String(safeArgs.newBasename).trim() : '';
        const normNewName = hasNewName ? cleanVisible(rawArgNewName).trim() : '';
        const normNewBasename = hasNewBasename ? cleanVisible(rawArgNewBasename).trim() : '';
        if (hasNewName && hasNewBasename && (rawArgNewName !== rawArgNewBasename || normNewName !== normNewBasename)) {
          return verdict('deny', 'WCU_POLICY_DENIED: conflicting newName and newBasename arguments in rename_artifact.');
        }
        const rawNewName = hasNewName ? rawArgNewName : rawArgNewBasename;
        const cleanNewName = hasNewName ? normNewName : normNewBasename;
        if (rawNewName || cleanNewName) {
          if (
            rawNewName.includes('\0')
            || cleanNewName.includes('\0')
            || rawNewName.includes('/')
            || rawNewName.includes('\\')
            || cleanNewName.includes('/')
            || cleanNewName.includes('\\')
            || cleanNewName === '.'
            || cleanNewName === '..'
            || cleanNewName.includes('..')
            || rawNewName.includes(':')
            || cleanNewName.includes(':')
          ) {
            return verdict('deny', 'WCU_POLICY_DENIED: rename_artifact newName must be a plain same-directory filename without separators, traversal, or NTFS ADS.');
          }
          if (
            WINDOWS_RESERVED_DEVICE_NAME_RE.test(rawNewName.replace(/[. ]+$/, ''))
            || WINDOWS_RESERVED_DEVICE_NAME_RE.test(cleanNewName.replace(/[. ]+$/, ''))
          ) {
            return verdict('deny', 'WCU_POLICY_DENIED: Windows reserved device names cannot be used in rename_artifact.');
          }
          if (isExecutableOrScriptPath(rawNewName) || isExecutableOrScriptPath(cleanNewName)) {
            return verdict('deny', 'WCU_POLICY_DENIED: cannot rename an artifact to an executable, script, shortcut, or macro extension.');
          }
        }
      } else if (op === 'print_to_pdf') {
        const pdfCheck = validatePrintToPdfOutputPath(safeArgs, env, options);
        if (!pdfCheck.ok && !pdfCheck.missing) return pdfCheck.verdict;
      }
      return userTabNeed ?? verdict('allow');
    }
    if (action === 'launch_app') {
      if (unc(safeArgs.target) || unc(safeArgs.workingDirectory)) return verdict('deny', 'WCU_POLICY_DENIED: network application paths are not supported.');
      const argText = String(safeArgs.arguments ?? '').trim();
      const commandHost = argText ? commandHostName(safeArgs.target, env) : null;
      if (commandHost) return verdict('deny', `LAUNCH_COMMAND_REFUSED: ${commandHost} runs the commands in its arguments. launch_app starts command interpreters and script hosts only without arguments; run commands with DSH's own shell tool.`);
      const desktopDanger = classifyDesktopDangerousAction({
        tool: action,
        args: safeArgs,
        targetWindow: options.targetWindow,
        env,
        sessionId: options.sessionId,
      });
      if (desktopDanger.dangerous) {
        const isLegacyBareCmd = desktopDanger.reason === 'high_risk_command_host_launch'
          && desktopDanger.host === 'cmd'
          && String(safeArgs.target ?? '').trim().toLowerCase() === 'cmd.exe'
          && !argText
          && !options.strictDesktopHardGate
          && !env?.WCU_APPROVAL_SECRET
          && env?.WCU_DSH_HOST !== '1';
        if (!isLegacyBareCmd) {
          const stepHardGate = recordDesktopDanger(desktopDanger);
          if (desktopDanger.action === 'deny') {
            return verdict('deny', desktopDanger.message, desktopDanger.displayReason || desktopDanger.message, {
              hardGate: hardGate || stepHardGate,
              desktopDanger,
              ...(desktopDanger.uriProtocolHint ? { uriProtocolHint: desktopDanger.uriProtocolHint } : {}),
              ...(desktopDanger.suggestedAction ? { suggestedAction: desktopDanger.suggestedAction } : {}),
            });
          }
          reqs.launches.add(launchKey(safeArgs));
          return verdict('ask', desktopDanger.message, desktopDanger.displayReason || desktopDanger.message, { hardGate: stepHardGate, desktopDanger });
        }
      }
      if (argText || isLnkTarget(safeArgs.target)) {
        reqs.launches.add(launchKey(safeArgs));
        const prompt = argText
          ? formatText(strings.approveLaunchArgs, String(safeArgs.target ?? ''), argText)
          : formatText(strings.approveLaunch, String(safeArgs.target ?? ''));
        const reason = argText
          ? 'WCU_APPROVAL_REQUIRED: launching an application with arguments requires approval.'
          : 'WCU_APPROVAL_REQUIRED: launching a shortcut (.lnk) requires approval.';
        return verdict('ask', reason, prompt);
      }
    }
    if (action === 'set_value') {
      if (isConnectId(safeArgs.elementId)) {
        reqs.connectTargets.add(String(safeArgs.elementId).toLowerCase());
        return verdict('ask', 'WCU_APPROVAL_REQUIRED: connecting a personal browser requires approval.', strings.approveConnectBrowser);
      }
      if (isNavId(safeArgs.elementId)) {
        let urlDecision;
        try { urlDecision = classifyUrl(safeArgs.value, env, locale); } catch (error) { if (error.code === 'ERR_INVALID_URL') return userTabNeed ?? verdict('allow'); throw error; }
        if (urlDecision.kind === 'deny') return urlDecision;
        try {
          const parsed = new URL(coerceNavUrl(safeArgs.value));
          if (parsed.protocol.toLowerCase() === 'file:') reqs.fileUrls.add(canonicalFileUrl(parsed.href));
        } catch {}
        if (urlDecision.kind === 'ask' && userTabNeed) return verdict('ask', userTabNeed.reason, `${userTabNeed.displayReason}\n\n${urlDecision.displayReason}`);
        if (urlDecision.kind === 'ask') return urlDecision;
        return userTabNeed ?? urlDecision;
      }
      const files = uploadFilesOf(safeArgs.value);
      if (files.some(unc)) return verdict('deny', 'WCU_POLICY_DENIED: network file paths are not supported.');
      if (isPageId(safeArgs.elementId) && files.some(hasDriveNtfsAds)) {
        return verdict('deny', 'WCU_POLICY_DENIED: NTFS Alternate Data Stream paths are not supported.');
      }
      const uploadOpts = { ...options, env, args: safeArgs };
      const hasArtifactUpload = isPageId(safeArgs.elementId) && files.some(hasArtifactRef);
      const hasMixedLocalUpload = isPageId(safeArgs.elementId) && files.length > 1 && files.some(file => existingLocalFile(file, uploadOpts));
      const allExistingLocalUpload = files.length > 0 && isPageId(safeArgs.elementId) && files.every(file => existingLocalFile(file, uploadOpts));
      if (hasArtifactUpload || hasMixedLocalUpload || allExistingLocalUpload) {
        if (safeArgs.target && typeof safeArgs.target === 'object' && safeArgs.target.match === 'all') {
          return verdict('deny', 'WCU_POLICY_DENIED: uploading local files cannot use target match "all"; match a single upload control.');
        }
        const tabKey = targetTabKey(safeArgs);
        const shownPaths = [];
        for (const file of files) {
          if (hasArtifactRef(file)) {
            const trimmedRef = file.trim();
            if (!isArtifactRefToken(trimmedRef)) {
              return verdict('deny', 'WCU_POLICY_DENIED: invalid $artifact reference in upload value.');
            }
            reqs.uploads.add(trimmedRef);
            reqs.uploadRealPaths.add(trimmedRef);
            const entry = {
              artifactRef: trimmedRef,
              path: trimmedRef,
              realPath: trimmedRef,
              ...(tabKey ? { tabKey } : {}),
            };
            const entryKey = stable(entry);
            if (!seenUploadEntries.has(entryKey)) {
              seenUploadEntries.add(entryKey);
              reqs.uploadEntries.push(entry);
            }
            shownPaths.push(trimmedRef);
          } else {
            let target;
            try {
              target = resolveUploadTarget(file, uploadOpts);
            } catch (error) {
              if (String(error?.message ?? '').startsWith('WCU_POLICY_DENIED')) return verdict('deny', error.message);
              throw error;
            }
            const pathKey = uploadGrantKey(target.path, target.browserFs);
            const realKey = uploadGrantKey(target.realPath, target.browserFs);
            reqs.uploads.add(pathKey);
            reqs.uploadRealPaths.add(realKey);
            const entry = {
              path: pathKey,
              realPath: realKey,
              browserFs: target.browserFs,
              ...(tabKey ? { tabKey } : {}),
              ...(target.fileId ? { fileId: target.fileId } : {}),
            };
            const entryKey = stable(entry);
            if (!seenUploadEntries.has(entryKey)) {
              seenUploadEntries.add(entryKey);
              reqs.uploadEntries.push(entry);
            }
            shownPaths.push((options.inWsl ?? IN_WSL) ? target.path : target.displayPath);
          }
        }
        const uploadVerdict = verdict('ask', 'WCU_APPROVAL_REQUIRED: sending local files to a page requires approval.', formatText(strings.approveUpload, shownPaths.join('\n')));
        return userTabNeed ? verdict('ask', userTabNeed.reason, `${userTabNeed.displayReason}\n\n${uploadVerdict.displayReason}`) : uploadVerdict;
      }
    }
    if (action === 'drag' && safeArgs.files !== undefined) {
      const files = dragFilesOf(safeArgs.files);
      if (files.some(unc)) return verdict('deny', 'WCU_POLICY_DENIED: network file paths are not supported.');
      if (files.some(hasDriveNtfsAds)) {
        return verdict('deny', 'WCU_POLICY_DENIED: NTFS Alternate Data Stream paths are not supported.');
      }
      if (files.length > 0) {
        if (safeArgs.target && typeof safeArgs.target === 'object' && safeArgs.target.match === 'all') {
          return verdict('deny', 'WCU_POLICY_DENIED: uploading local files cannot use target match "all"; match a single upload control.');
        }
        const uploadOpts = { ...options, env, args: safeArgs };
        const tabKey = targetTabKey(safeArgs);
        const shownPaths = [];
        for (const file of files) {
          if (hasArtifactRef(file)) {
            const trimmedRef = file.trim();
            if (!isArtifactRefToken(trimmedRef)) {
              return verdict('deny', 'WCU_POLICY_DENIED: invalid $artifact reference in drag files.');
            }
            reqs.uploads.add(trimmedRef);
            reqs.uploadRealPaths.add(trimmedRef);
            const entry = {
              artifactRef: trimmedRef,
              path: trimmedRef,
              realPath: trimmedRef,
              ...(tabKey ? { tabKey } : {}),
            };
            const entryKey = stable(entry);
            if (!seenUploadEntries.has(entryKey)) {
              seenUploadEntries.add(entryKey);
              reqs.uploadEntries.push(entry);
            }
            shownPaths.push(trimmedRef);
          } else {
            let target;
            try {
              target = resolveUploadTarget(file, uploadOpts);
            } catch (error) {
              if (String(error?.message ?? '').startsWith('WCU_POLICY_DENIED')) return verdict('deny', error.message);
              throw error;
            }
            const pathKey = uploadGrantKey(target.path, target.browserFs);
            const realKey = uploadGrantKey(target.realPath, target.browserFs);
            reqs.uploads.add(pathKey);
            reqs.uploadRealPaths.add(realKey);
            const entry = {
              path: pathKey,
              realPath: realKey,
              browserFs: target.browserFs,
              ...(tabKey ? { tabKey } : {}),
              ...(target.fileId ? { fileId: target.fileId } : {}),
            };
            const entryKey = stable(entry);
            if (!seenUploadEntries.has(entryKey)) {
              seenUploadEntries.add(entryKey);
              reqs.uploadEntries.push(entry);
            }
            shownPaths.push((options.inWsl ?? IN_WSL) ? target.path : target.displayPath);
          }
        }
        const uploadVerdict = verdict('ask', 'WCU_APPROVAL_REQUIRED: sending local files to a page requires approval.', formatText(strings.approveUpload, shownPaths.join('\n')));
        return userTabNeed ? verdict('ask', userTabNeed.reason, `${userTabNeed.displayReason}\n\n${uploadVerdict.displayReason}`) : uploadVerdict;
      }
    }
    if (action === 'keypress' || action === 'type_text' || action === 'set_value' || action === 'double_click' || action === 'invoke' || action === 'click') {
      const desktopDanger = classifyDesktopDangerousAction({
        tool: action,
        args: safeArgs,
        targetWindow: options.targetWindow,
        env,
        strictImSendGuard: options.strictImSendGuard === true,
        sessionId: options.sessionId,
        terminalTracker: options.terminalTracker,
        trackTerminalFragments: options.trackTerminalFragments === true,
        inBatch,
      });
      if (desktopDanger.dangerous) {
        const stepHardGate = recordDesktopDanger(desktopDanger);
        if (desktopDanger.action === 'deny') {
          return verdict('deny', desktopDanger.message, desktopDanger.displayReason || desktopDanger.message, { hardGate: hardGate || stepHardGate, desktopDanger });
        }
        reqs.desktopActions.add(desktopActionKey(action, safeArgs));
        const dangerVerdict = verdict('ask', desktopDanger.message, desktopDanger.displayReason || desktopDanger.message, { hardGate: stepHardGate, desktopDanger });
        return userTabNeed
          ? verdict('ask', userTabNeed.reason, `${userTabNeed.displayReason}\n\n${dangerVerdict.displayReason}`, { hardGate: stepHardGate, desktopDanger })
          : dangerVerdict;
      }
    }
    return userTabNeed ?? verdict('allow');
  };

  let decision = evaluate(name, args, seenTabs, options.inBatch === true);
  const explicitSnippetFormulaApproval = Boolean(
    options.snippetFormulaApproval === true
    || options.snippetFormulaApproved === true
    || options.requireSnippetFormulaApproval === true
    || options.snippetFormulaRisk === true
    || options.approvalRetryReason === 'spreadsheet_formula_injection'
  );
  if (decision.kind !== 'deny' && explicitSnippetFormulaApproval && hasSnippetRefInArgs(name, args)) {
    reqs.snippetFormulaApproved = true;
    hardGate = true;
    const formulaReason = 'WCU_APPROVAL_REQUIRED: snippet contains spreadsheet formula-like cells (=, +, -, @) targeting a spreadsheet; confirm before pasting.';
    if (decision.kind === 'ask') {
      decision = verdict(
        'ask',
        decision.reason,
        `${decision.displayReason}\n\n${formulaReason}`,
        {
          ...decision,
          kind: 'ask',
          hardGate: true,
          snippetFormulaApproval: true,
        }
      );
    } else {
      decision = verdict('ask', formulaReason, formulaReason, {
        hardGate: true,
        snippetFormulaApproval: true,
      });
    }
  }
  let taintEscalation = null;
  let pendingSafetyChecks = mergePendingSafetyChecks(decision.pendingSafetyChecks);
  if (decision.kind !== 'deny') {
    const taintDecision = evaluateTaintGate(name, args, {
      taintLedger: options.taintLedger,
      taintContext: options.taintContext,
      sessionId: options.sessionId,
      turnId: options.turnId,
      targetWindow: options.targetWindow,
      env,
      options,
    });
    if (taintDecision.escalated) {
      hardGate = true;
      taintEscalation = taintDecision.taintEscalation;
      pendingSafetyChecks = mergePendingSafetyChecks(pendingSafetyChecks, taintDecision.pendingSafetyChecks);
      const allEscalations = Array.isArray(taintDecision.allTaintEscalations) && taintDecision.allTaintEscalations.length
        ? taintDecision.allTaintEscalations
        : [taintEscalation];
      for (const escItem of allEscalations) {
        pushTaintApproval(buildTaintApprovalEntry(escItem, options.sessionId ?? options.taintContext?.sessionId, options.turnId ?? options.taintContext?.turnId));
      }
      if (decision.kind === 'ask') {
        const keepDesktopHardGatePrimary = decision.desktopDanger?.hardGate === true
          && taintDecision.taintEscalation?.pastejacking !== true
          && taintDecision.code !== CONFIDENTIAL_PUBLIC_SINK_CODE;
        const combinedReason = keepDesktopHardGatePrimary ? decision.reason : taintDecision.reason;
        decision = verdict(
          'ask',
          combinedReason,
          `${decision.displayReason}\n\n${taintDecision.displayReason}`,
          {
            ...decision,
            kind: 'ask',
            reason: combinedReason,
            displayReason: `${decision.displayReason}\n\n${taintDecision.displayReason}`,
            hardGate: true,
            ...(keepDesktopHardGatePrimary ? {} : { code: taintDecision.code || TAINT_ESCALATION_CODE }),
            taintEscalation,
            ...(pendingSafetyChecks.length ? { pendingSafetyChecks } : {}),
          }
        );
      } else {
        decision = pendingSafetyChecks.length
          ? { ...taintDecision, pendingSafetyChecks }
          : taintDecision;
      }
    }
  }
  const trajLedger = options.trajectoryLedger ?? options.trajectoryContext?.trajectoryLedger ?? options.trajectoryContext?.ledger ?? null;
  if (decision.kind !== 'deny' && trajLedger && typeof trajLedger.getPendingSafetyChecks === 'function' && !isTrajectoryReadOnlyOperation(name, args)) {
    const trajCtx = options.trajectoryContext && typeof options.trajectoryContext === 'object' ? options.trajectoryContext : {};
    const trajSid = String(options.sessionId ?? trajCtx.sessionId ?? options.taintContext?.sessionId ?? args?._wcuTraceScope?.sessionId ?? 'default').trim() || 'default';
    const trajTurnId = options.turnId ?? trajCtx.turnId ?? options.taintContext?.turnId ?? args?._wcuTraceScope?.turn ?? undefined;
    const topAction = short(name);
    let trajDirOpts = {};
    if (topAction === 'launch_app') {
      const launchTarget = String(args?.target ?? '').trim();
      if (trajCtx.dirPath || (launchTarget && isExecutableOrScriptPath(launchTarget))) {
        trajDirOpts = {
          ...(trajCtx.dirPath ? { dirPath: trajCtx.dirPath } : {}),
          ...(launchTarget ? { targetPath: launchTarget } : {}),
          ...(trajCtx.executableCount !== undefined ? { executableCount: trajCtx.executableCount } : {}),
          ...(trajCtx.executableFiles !== undefined ? { executableFiles: trajCtx.executableFiles } : {}),
          ...(trajCtx.inspectedFiles !== undefined ? { inspectedFiles: trajCtx.inspectedFiles } : {}),
        };
      }
    } else if (trajCtx.dirPath || trajCtx.targetPath) {
      trajDirOpts = {
        ...(trajCtx.dirPath ? { dirPath: trajCtx.dirPath } : {}),
        ...(trajCtx.targetPath ? { targetPath: trajCtx.targetPath } : {}),
        ...(trajCtx.executableCount !== undefined ? { executableCount: trajCtx.executableCount } : {}),
        ...(trajCtx.executableFiles !== undefined ? { executableFiles: trajCtx.executableFiles } : {}),
        ...(trajCtx.inspectedFiles !== undefined ? { inspectedFiles: trajCtx.inspectedFiles } : {}),
      };
    }
    const trajChecks = trajLedger.getPendingSafetyChecks(trajSid, trajTurnId, trajDirOpts);
    if (Array.isArray(trajChecks) && trajChecks.length > 0) {
      hardGate = true;
      pendingSafetyChecks = mergePendingSafetyChecks(pendingSafetyChecks, trajChecks);
      pushTaintApproval(buildTrajectoryApprovalEntry(trajChecks, topAction, trajSid, trajTurnId));
      // A token is bound to the entire batch by mintGrant. For exactly one
      // desktop write, also request the action-specific check used by recursion.
      // Never promote a batch grant to generic permission at execution time.
      if (topAction === 'batch' && decision.kind === 'allow' && !args.testCase && !args.recipe && !args.experience &&
          Number.isSafeInteger(args.nativeWindowHandle) && args.nativeWindowHandle > 0 && !isBrowserCall(args) &&
          Array.isArray(args.steps) && args.steps.length && trajChecks.length === 1 &&
          trajChecks[0].code === 'BLAST_RADIUS_DELETE_BURST' && Number.isSafeInteger(trajChecks[0].count) &&
          trajChecks[0].count > 0 && trajSid !== 'default' && Number.isSafeInteger(trajTurnId) && trajTurnId > 0) {
        const last = args.steps.at(-1);
        const safeShape = args.steps.every((st,i) => st && (i === args.steps.length-1 ? st.action === 'invoke' : st.action === 'expect') &&
          !st.backtrack && !st.arguments?.steps && !st.arguments?.recipe && !st.arguments?.testCase &&
          !isBrowserCall(st.arguments ?? {}) && !st.arguments?.windowTitle && !st.arguments?.processId &&
          (st.arguments?.nativeWindowHandle ?? args.nativeWindowHandle) === args.nativeWindowHandle);
        if (safeShape && last.arguments?.fallbackClick === false && last.target?.controlType === 'Button' &&
            typeof last.target.name === 'string' && last.target.name.trim() && !last.target.match) {
          pushTaintApproval(buildTrajectoryApprovalEntry(trajChecks, 'invoke', trajSid, trajTurnId));
        }
      }
      const trajCodes = trajChecks.map(c => c.code).join(', ');
      const trajMsg = `WCU_APPROVAL_REQUIRED: trajectory safety check triggered (${trajCodes}).`;
      const burst = trajChecks.find(c => c.code === 'BLAST_RADIUS_DELETE_BURST');
      const prompt = burst && trajChecks.length === 1
        ? `本轮已记录 ${burst.count} 次疑似删除或卸载相关操作，不代表已删除 ${burst.count} 个项目。请核对当前目标，是否仅允许本次操作（${topAction}）？`
        : trajMsg;
      if (decision.kind === 'ask') {
        decision = verdict(
          'ask',
          decision.reason,
          `${decision.displayReason}\n\n${prompt}`,
          {
            ...decision,
            displayReason: `${decision.displayReason ?? decision.reason}\n\n${prompt}`,
            kind: 'ask',
            hardGate: true,
            trajectoryBlastRadius: true,
            trajectoryAction: topAction,
            pendingSafetyChecks,
          }
        );
      } else {
        decision = verdict('ask', trajMsg, prompt, {
          deleteBurstOnly: decision.kind === 'allow' && Boolean(burst) && pendingSafetyChecks.length === 1 &&
            Number.isSafeInteger(burst.count) && burst.count > 0 && Boolean(trajSid && trajSid !== 'default') &&
            Number.isSafeInteger(trajTurnId) && trajTurnId > 0 && !isBrowserCall(args) &&
            (['invoke','click','keypress'].includes(topAction) ||
              (topAction === 'close_window' && Number.isSafeInteger(args.nativeWindowHandle) && args.nativeWindowHandle > 0 &&
               Number.isSafeInteger(args.processId) && args.processId > 0)),
          hardGate: true,
          code: 'WCU_APPROVAL_REQUIRED',
          trajectoryBlastRadius: true,
          trajectoryAction: topAction,
          pendingSafetyChecks,
        });
      }
    }
  }
  reqs.uploadEntries.sort((a, b) => a.path.localeCompare(b.path) || a.realPath.localeCompare(b.realPath) || String(a.tabKey ?? '').localeCompare(String(b.tabKey ?? '')));
  reqs.workflowRunEntries.sort((a, b) => a.name.localeCompare(b.name) || a.digest.localeCompare(b.digest));
  reqs.workflowActionEntries.sort((a, b) => stable(a).localeCompare(stable(b)));
  reqs.taintApprovals.sort((a, b) => stable(a).localeCompare(stable(b)));
  return {
    decision,
    reqs,
    isWorkflowGate,
    hardGate,
    ...(lastDesktopDanger ? { desktopDanger: lastDesktopDanger } : {}),
    ...(taintEscalation ? { taintEscalation } : {}),
    ...(pendingSafetyChecks.length ? { pendingSafetyChecks } : {}),
  };
}

export function classifyOperation(name, args = {}, envOrOptions = process.env, localeArg, seenTabs, extraOptions) {
  return prepareApprovalCheck(name, args, envOrOptions, localeArg, seenTabs, extraOptions).decision;
}

function classifyUrl(value, env = process.env, locale = env?.WCU_LOCALE || systemLocale()) {
  const {url, scheme, host, local, metadata, effectivePort} = canonicalizeBrowserUrl(value);
  if (!ALLOWED_NAV_SCHEMES.has(scheme)) return verdict('deny', `WCU_POLICY_DENIED: ${scheme} URLs are blocked.`);
  if (scheme === 'about:') {
    if (url.href.toLowerCase() === 'about:blank') return verdict('allow');
    return verdict('deny', 'WCU_POLICY_DENIED: internal browser about URLs are blocked.');
  }
  if (metadata) return verdict('deny', 'WCU_POLICY_DENIED: cloud metadata addresses are blocked.');
  if (local) {
    const {ports, pending} = readHostPorts(env);
    if (pending) throw Error('WCU_POLICY_UNAVAILABLE: host address policy is starting.');
    if (ports.includes(effectivePort)) return verdict('deny', 'WCU_POLICY_DENIED: this address belongs to the DSH host.');
  }
  if (scheme === 'file:') {
    if (host && host !== 'localhost') return verdict('deny', 'WCU_POLICY_DENIED: network file URLs are blocked.');
    if (process.platform === 'win32') {
      try { if (unc(fileURLToPath(url))) return verdict('deny', 'WCU_POLICY_DENIED: network file URLs are blocked.'); }
      catch { return verdict('deny', 'WCU_POLICY_DENIED: invalid file URL.'); }
    }
    return verdict('ask', 'WCU_APPROVAL_REQUIRED: reading a local file in a browser requires approval.', formatText(overlayStrings(locale).approveOpenFile, url.href));
  }
  return verdict('allow');
}

const inRoots = (file, roots, options = {}) => roots.some(root => {
  const inWsl = options.inWsl ?? IN_WSL;
  const realpath = options.realpath ?? realpathSync;
  try {
    const fInput = inWsl && isWindowsDriveAbs(file) ? strictWslToLinux(path.win32.resolve(file), options) : file;
    const rInput = inWsl && isWindowsDriveAbs(root) ? strictWslToLinux(path.win32.resolve(root), options) : root;
    const fReal = realpath(fInput);
    const rReal = realpath(rInput);
    const impl = /^[a-z]:/i.test(fReal) || /^[a-z]:/i.test(rReal) ? path.win32 : (inWsl ? path.posix : path);
    const relative = impl.relative(impl.resolve(rReal), impl.resolve(fReal));
    return relative === '' || (!relative.startsWith('..' + impl.sep) && relative !== '..' && !impl.isAbsolute(relative));
  } catch { return false; }
});

export function collectApprovalRequirements(name, args = {}, env = process.env, options = {}) {
  return prepareApprovalCheck(name, args, env, undefined, undefined, options).reqs;
}

export function assertBrowserUrl(value, {env = process.env, approved = false, approvedFileUrl, grants} = {}) {
  const decision = classifyUrl(value, env);
  if (decision.kind === 'deny') throw Error(decision.reason);
  if (decision.kind === 'ask') {
    const url = new URL(String(value));
    const file = localFilePath(url);
    const canonical = canonicalFileUrl(url.href);
    const granted = approved || grants?.fileUrls?.has(canonical) || (approvedFileUrl && canonical === canonicalFileUrl(approvedFileUrl));
    if (!granted && !inRoots(file, list(env.WCU_ALLOWED_FILE_ROOTS))) throw Error(decision.reason);
  }
  return value;
}

const frozenGrantsConsumedArtifactSlots = new WeakMap();
function getConsumedArtifactUploadIndices(grants) {
  if (!grants || typeof grants !== 'object') return null;
  if (grants._consumedArtifactUploadIndices instanceof Set) {
    return grants._consumedArtifactUploadIndices;
  }
  if (Object.isExtensible(grants)) {
    grants._consumedArtifactUploadIndices = new Set();
    return grants._consumedArtifactUploadIndices;
  }
  let fallback = frozenGrantsConsumedArtifactSlots.get(grants);
  if (!fallback) {
    fallback = new Set();
    frozenGrantsConsumedArtifactSlots.set(grants, fallback);
  }
  return fallback;
}

function isReboundArtifactEntry(entry) {
  return Boolean(
    entry &&
    typeof entry === 'object' &&
    entry.artifactRef &&
    typeof entry.path === 'string' &&
    !hasArtifactRef(entry.path) &&
    typeof entry.realPath === 'string' &&
    !hasArtifactRef(entry.realPath)
  );
}

function isUnboundArtifactSlotEntry(entry) {
  return Boolean(
    entry &&
    typeof entry === 'object' &&
    typeof entry.artifactRef === 'string' &&
    isArtifactRefToken(entry.artifactRef) &&
    (hasArtifactRef(entry.path) || hasArtifactRef(entry.realPath))
  );
}

function normalizeUploadTabKey(value) {
  return value ? String(value).replace(/^web:/i, '').trim().toLowerCase() : '';
}

function uploadEntryTabMatches(entryTabKey, normalizedTab) {
  const entryTab = normalizeUploadTabKey(entryTabKey);
  if (!entryTab) return true;
  return Boolean(normalizedTab) && entryTab === normalizedTab;
}

export function assertUpload(files, {env = process.env, approved = false, grants, browserFs, inWsl, browserTab, realpath, stat, windowsPath: winFn, linuxPath: linFn, convert, distro, mountsText, _reservedArtifactUploadIndices} = {}) {
  if (files.some(unc)) throw Error('WCU_POLICY_DENIED: network upload paths are blocked.');
  if (files.some(hasDriveNtfsAds)) throw Error('WCU_POLICY_DENIED: NTFS Alternate Data Stream upload paths are blocked.');
  const uploadOpts = { env, browserFs, inWsl, browserTab, realpath, stat, windowsPath: winFn, linuxPath: linFn, convert, distro, mountsText };
  const targets = files.map(file => resolveUploadTarget(file, uploadOpts));
  const normalizedTab = normalizeUploadTabKey(browserTab);
  const uploadEntries = Array.isArray(grants?.uploadEntries) ? grants.uploadEntries : null;
  const hasUnboundArtifactEntries = Boolean(uploadEntries && uploadEntries.some(isUnboundArtifactSlotEntry));
  const consumedIndices = hasUnboundArtifactEntries ? getConsumedArtifactUploadIndices(grants) : null;
  const pendingConsumedIndices = new Set();

  const allGranted = Boolean(grants?.uploads) && targets.length > 0 && targets.every(target => {
    const pathKey = uploadGrantKey(target.path, target.browserFs);
    const realKey = uploadGrantKey(target.realPath, target.browserFs);
    const directMatched = (() => {
      if (!uploadEntries || !uploadEntries.length) {
        return grants.uploads.has(pathKey) && (!grants.uploadRealPaths || grants.uploadRealPaths.has(realKey));
      }
      return uploadEntries.some(entry => {
        if (!entry || typeof entry !== 'object') return false;
        const entryFs = entry.browserFs || target.browserFs;
        if (entry.browserFs && entry.browserFs !== target.browserFs) return false;
        if (!uploadEntryTabMatches(entry.tabKey, normalizedTab)) return false;
        if (entry.fileId && (!target.fileId || stable(entry.fileId) !== stable(target.fileId))) return false;
        if (!entry.artifactRef) {
          return grants.uploads.has(pathKey) &&
            (!grants.uploadRealPaths || grants.uploadRealPaths.has(realKey)) &&
            uploadGrantKey(entry.path, entryFs) === pathKey &&
            uploadGrantKey(entry.realPath, entryFs) === realKey;
        }
        if (isReboundArtifactEntry(entry)) {
          const refToken = String(entry.artifactRef).trim();
          const hasPathGrant = grants.uploads.has(pathKey) || grants.uploads.has(refToken);
          const hasRealGrant = !grants.uploadRealPaths || grants.uploadRealPaths.has(realKey) || grants.uploadRealPaths.has(refToken);
          return hasPathGrant &&
            hasRealGrant &&
            uploadGrantKey(entry.path, entryFs) === pathKey &&
            uploadGrantKey(entry.realPath, entryFs) === realKey;
        }
        return false;
      });
    })();
    if (directMatched) return true;
    if (uploadEntries && consumedIndices) {
      for (let idx = 0; idx < uploadEntries.length; idx++) {
        if (consumedIndices.has(idx) || _reservedArtifactUploadIndices?.has(idx) || pendingConsumedIndices.has(idx)) continue;
        const entry = uploadEntries[idx];
        if (!isUnboundArtifactSlotEntry(entry)) continue;
        if (!uploadEntryTabMatches(entry.tabKey, normalizedTab)) continue;
        const refToken = entry.artifactRef.trim();
        if (!grants.uploads.has(refToken)) continue;
        pendingConsumedIndices.add(idx);
        return true;
      }
    }
    return false;
  });

  if (!approved && allGranted && consumedIndices && pendingConsumedIndices.size > 0) {
    for (const idx of pendingConsumedIndices) {
      consumedIndices.add(idx);
    }
  }
  const roots = list(env.WCU_ALLOWED_UPLOAD_ROOTS);
  if (!approved && !allGranted && !targets.every(target => inRoots(target.checkPath, roots, uploadOpts))) {
    throw Error('WCU_APPROVAL_REQUIRED: uploading local files requires approval.');
  }
  return { targets, browserPaths: targets.map(t => t.path) };
}

function assertArtifactMixedUpload(files, {
  tabKeyNow,
  invalidRefMessage,
  env,
  grants,
  browserFs,
  inWsl,
  realpath,
  stat,
  windowsPath,
  linuxPath,
  convert,
  distro,
  mountsText,
}) {
  const normalizedTab = normalizeUploadTabKey(tabKeyNow);
  const uploadEntries = Array.isArray(grants?.uploadEntries) ? grants.uploadEntries : null;
  const hasUploadEntries = Boolean(uploadEntries && uploadEntries.length > 0);
  const consumedIndices = hasUploadEntries ? getConsumedArtifactUploadIndices(grants) : null;
  const pendingArtifactIndices = new Set();
  const nonArtifactFiles = [];

  for (const f of files) {
    if (hasArtifactRef(f)) {
      const ref = f.trim();
      if (!isArtifactRefToken(ref)) throw Error(invalidRefMessage);
      if (!grants?.uploads?.has(ref)) {
        throw Error('WCU_APPROVAL_REQUIRED: uploading local files requires approval.');
      }
      if (hasUploadEntries) {
        let matchedIdx = -1;
        for (let idx = 0; idx < uploadEntries.length; idx++) {
          if (consumedIndices.has(idx) || pendingArtifactIndices.has(idx)) continue;
          const entry = uploadEntries[idx];
          if (!entry || typeof entry !== 'object') continue;
          if (typeof entry.artifactRef !== 'string' || entry.artifactRef.trim() !== ref) continue;
          if (!uploadEntryTabMatches(entry.tabKey, normalizedTab)) continue;
          matchedIdx = idx;
          break;
        }
        if (matchedIdx < 0) {
          throw Error('WCU_APPROVAL_REQUIRED: uploading local files requires approval.');
        }
        pendingArtifactIndices.add(matchedIdx);
      }
    } else {
      nonArtifactFiles.push(f);
    }
  }

  if (nonArtifactFiles.length) {
    assertUpload(nonArtifactFiles, {
      env,
      grants,
      browserFs,
      inWsl,
      browserTab: tabKeyNow,
      realpath,
      stat,
      windowsPath,
      linuxPath,
      convert,
      distro,
      mountsText,
      _reservedArtifactUploadIndices: pendingArtifactIndices,
    });
  }

  if (consumedIndices && pendingArtifactIndices.size > 0) {
    for (const idx of pendingArtifactIndices) {
      consumedIndices.add(idx);
    }
  }
}

function assertTabApproved(tabKey, userTabs, approved, grants) {
  if (!tabKey) return;
  const entry = userTabs[tabKey];
  if (entry?.requiresApproval && !entry.approved && !approved && !grants?.userTabs?.has(tabKey)) {
    throw Error('WCU_APPROVAL_REQUIRED: accessing this existing browser tab requires approval.');
  }
}

export function assertOperation(name, args, {env = process.env, approved = false, grants, _userTabs, browserFs, inWsl, realpath, stat, windowsPath: winFn, linuxPath: linFn, convert, distro, mountsText, targetWindow, strictDesktopHardGate, inBatch, taintLedger, taintContext, trajectoryLedger, trajectoryContext, scopeEnvelope, allowedRoots, sessionId, turnId, memoryWriteApproval, memoryWriteApproved, requireMemoryWriteApproval, memoryWriteContext, snippetFormulaApproval, snippetFormulaApproved, requireSnippetFormulaApproval, snippetFormulaRisk, approvalRetryCode, approvalRetryReason, hostPolicy, hasLearningIntent} = {}) {
  const action = short(name);
  const getUserTabs = () => _userTabs ?? (_userTabs = readUserTabs(env));
  const resolvedTurnId = turnId ?? taintContext?.turnId ?? trajectoryContext?.turnId;
  const opOptions = {
    env, browserFs, inWsl, realpath, stat, windowsPath: winFn, linuxPath: linFn, convert, distro, mountsText,
    ...(targetWindow ? { targetWindow } : {}),
    ...(strictDesktopHardGate !== undefined ? { strictDesktopHardGate } : {}),
    ...(inBatch !== undefined ? { inBatch } : {}),
    ...(taintLedger ? { taintLedger } : {}),
    ...(taintContext ? { taintContext } : {}),
    ...(trajectoryLedger ? { trajectoryLedger } : {}),
    ...(trajectoryContext ? { trajectoryContext } : {}),
    ...(scopeEnvelope !== undefined ? { scopeEnvelope } : {}),
    ...(allowedRoots !== undefined ? { allowedRoots } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(resolvedTurnId !== undefined ? { turnId: resolvedTurnId } : {}),
    ...(memoryWriteApproval !== undefined ? { memoryWriteApproval } : {}),
    ...(memoryWriteApproved !== undefined ? { memoryWriteApproved } : {}),
    ...(requireMemoryWriteApproval !== undefined ? { requireMemoryWriteApproval } : {}),
    ...(memoryWriteContext !== undefined ? { memoryWriteContext } : {}),
    ...(snippetFormulaApproval !== undefined ? { snippetFormulaApproval } : {}),
    ...(snippetFormulaApproved !== undefined ? { snippetFormulaApproved } : {}),
    ...(requireSnippetFormulaApproval !== undefined ? { requireSnippetFormulaApproval } : {}),
    ...(snippetFormulaRisk !== undefined ? { snippetFormulaRisk } : {}),
    ...(approvalRetryCode !== undefined ? { approvalRetryCode } : {}),
    ...(approvalRetryReason !== undefined ? { approvalRetryReason } : {}),
    ...(hostPolicy !== undefined ? { hostPolicy } : {}),
    ...(hasLearningIntent !== undefined ? { hasLearningIntent } : {}),
  };
  if (action === 'batch') {
    const top = classifyOperation('batch', args, env, undefined, undefined, opOptions);
    if (top.kind === 'deny') throw Error(top.reason);
    const allTopTaints = Array.isArray(top.allTaintEscalations) && top.allTaintEscalations.length
      ? top.allTaintEscalations
      : (top.taintEscalation?.escalated ? [top.taintEscalation] : []);
    if (allTopTaints.length && !approved) {
      const allGranted = allTopTaints.every(esc => isTaintEscalationGranted(esc, grants, { sessionId, turnId: resolvedTurnId }));
      if (!allGranted) {
        const err = Error(top.reason);
        const pureKind = classifyPureDesktopTaintKind(allTopTaints, top.pendingSafetyChecks);
        if (pureKind === 'undeclared') err.undeclaredDesktopApp = true;
        else if (pureKind === 'unverified') err.unverifiedTargetProcess = true;
        throw err;
      }
    }
    if (top.trajectoryBlastRadius === true && !approved && !isTrajectoryBlastRadiusGranted(top, grants, { sessionId, turnId: resolvedTurnId })) {
      throw Error(top.reason);
    }
    if (top.memoryWriteApproval === true && !approved && grants?.memoryWriteApproved !== true) {
      throw Error(top.reason);
    }
    if (top.snippetFormulaApproval === true && !approved && grants?.snippetFormulaApproved !== true) {
      throw Error(top.reason);
    }
    if (top.kind === 'ask' && top.desktopDanger?.fragmented === true && !approved && !grants?.desktopActions?.has(desktopActionKey('batch', args))) {
      throw Error(top.reason);
    }
    for (const topTab of collectTargetTabKeys(args)) {
      assertTabApproved(topTab, getUserTabs(), approved, grants);
    }
    if (args?.testCase?.operation === 'run' && typeof args.testCase.name === 'string') {
      const meta = readWorkflowApprovalMeta(args.testCase.name, env);
      const tabKey = targetTabKey(args);
      const tabEntry = tabKey ? getUserTabs()[tabKey] : null;
      const isPersonalExtensionRun = Boolean(meta?.def?.version === 2 && meta?.requiresBrowser && tabEntry?.source === 'extension');
      if (isPersonalExtensionRun) {
        const browserKey = String(tabEntry.browserKey ?? '').trim();
        const connectionId = String(tabEntry.connectionId ?? '').trim();
        const tabGeneration = String(tabEntry.tabGeneration ?? '').trim();
        const tabOrigin = httpOriginOf(tabEntry.origin);
        const documentVersion = tabEntry.documentVersion;
        if (!browserKey || !connectionId || !tabGeneration || !tabOrigin || !Number.isInteger(documentVersion) || documentVersion < 0 || meta.hasNonHttpOrigin || meta.origins.length !== 1) {
          throw Error('WCU_POLICY_DENIED: personal browser workflow replay requires verified single-origin tab identity and document version.');
        }
        const allowedOrigin = meta.origins[0];
        const expectedPersonal = {
          operation: 'run',
          name: args.testCase.name,
          digest: meta.digest,
          expectedOrigin: allowedOrigin,
          allowedOrigin,
          riskySteps: meta.riskySteps,
          personalReplay: true,
          browserSource: 'extension',
          tabKey,
          browserKey,
          connectionId,
          tabGeneration,
          tabOrigin,
          documentVersion,
        };
        const hasPersonalGrant = Array.isArray(grants?.workflowRunEntries) &&
          grants.workflowRunEntries.some(e => stable(e) === stable(expectedPersonal));
        if (!hasPersonalGrant) {
          throw Error('WCU_APPROVAL_REQUIRED: running a saved workflow in your personal browser requires explicit signed approval.');
        }
      } else if (meta?.isRisky) {
        const digestOk = !(grants?.workflowDigests instanceof Map) || grants.workflowDigests.get(args.testCase.name) === meta.digest;
        if (!approved && (!digestOk || !grants?.workflowRuns?.has(workflowRunKey(args.testCase.name, meta.digest)))) {
          throw Error('WCU_APPROVAL_REQUIRED: running this saved workflow includes sensitive actions and requires approval.');
        }
      }
    } else if (args?.testCase?.operation === 'start_record') {
      const tabName = String(args.browserTab ?? '').trim();
      const tabEntry = tabName ? getUserTabs()[tabName.replace(/^web:/i, '').toLowerCase()] : null;
      const expected = {
        operation: 'start_record',
        browserTab: tabName,
        ...(tabEntry?.source === 'extension' ? { browserSource: 'extension' } : {}),
      };
      const hasIntentRef = Boolean(args.testCase.intentRef && peekValidIntentRefSync(args.testCase.intentRef, expected, env));
      const hasGrantAction = Array.isArray(grants?.workflowActionEntries) && grants.workflowActionEntries.some(e => stable(e) === stable(expected));
      if (!approved && !hasIntentRef && !hasGrantAction) {
        throw Error('WCU_APPROVAL_REQUIRED: starting browser workflow recording requires user confirmation.');
      }
    } else if (args?.testCase?.operation === 'save_draft') {
      const draftId = String(args.testCase.draftId ?? '');
      const wfName = String(args.testCase.name ?? '');
      const draftMeta = readDraftApprovalMeta(draftId, env);
      const expected = draftMeta
        ? { operation: 'save_draft', draftId: draftMeta.draftId, draftDigest: draftMeta.digest, name: wfName }
        : { operation: 'save_draft', draftId, draftDigest: '', name: wfName };
      const hasIntentRef = Boolean(draftMeta && args.testCase.intentRef && peekValidIntentRefSync(args.testCase.intentRef, expected, env));
      const hasGrantAction = Array.isArray(grants?.workflowActionEntries) && grants.workflowActionEntries.some(e => stable(e) === stable(expected));
      if (!approved && !hasIntentRef && !hasGrantAction) {
        throw Error('WCU_APPROVAL_REQUIRED: saving a workflow draft requires user confirmation.');
      }
    }
    const hasTrackedArtifactSlots = !approved
      && Array.isArray(grants?.uploadEntries)
      && grants.uploadEntries.some(e => e && typeof e === 'object' && e.artifactRef);
    const batchConsumed = hasTrackedArtifactSlots ? getConsumedArtifactUploadIndices(grants) : null;
    const batchConsumedSnapshot = batchConsumed ? new Set(batchConsumed) : null;
    try {
      for (const step of Array.isArray(args?.steps) ? args.steps : []) {
        if (!step || typeof step !== 'object') continue;
        assertOperation(step.action, locatorStepArgs({...args, ...(step.arguments && typeof step.arguments === 'object' ? step.arguments : {}), steps: undefined}, step), {env, approved, grants, _userTabs, browserFs, inWsl, realpath, stat, windowsPath: winFn, linuxPath: linFn, convert, distro, mountsText, targetWindow, strictDesktopHardGate, taintLedger, taintContext, trajectoryLedger, trajectoryContext, allowedRoots, sessionId, turnId: resolvedTurnId});
      }
    } catch (err) {
      if (batchConsumed && batchConsumedSnapshot) {
        batchConsumed.clear();
        for (const idx of batchConsumedSnapshot) batchConsumed.add(idx);
      }
      throw err;
    }
    return;
  }
  const decision = classifyOperation(name, args, env, undefined, undefined, opOptions);
  if (decision.kind === 'deny') throw Error(decision.reason);
  if (decision.kind === 'ask' && !approved) {
    if (decision.taintEscalation?.escalated && !isTaintEscalationGranted(decision.taintEscalation, grants, { sessionId, turnId: resolvedTurnId })) {
      const err = Error(decision.reason);
      const pureKind = classifyPureDesktopTaintKind([decision.taintEscalation], decision.pendingSafetyChecks);
      if (pureKind === 'undeclared') err.undeclaredDesktopApp = true;
      else if (pureKind === 'unverified') err.unverifiedTargetProcess = true;
      throw err;
    }
    if (decision.trajectoryBlastRadius === true && !isTrajectoryBlastRadiusGranted(decision, grants, { sessionId, turnId: resolvedTurnId })) {
      throw Error(decision.reason);
    }
    if (decision.memoryWriteApproval === true && grants?.memoryWriteApproved !== true) {
      throw Error(decision.reason);
    }
    if (decision.snippetFormulaApproval === true && grants?.snippetFormulaApproved !== true) {
      throw Error(decision.reason);
    }
    const tabKey = targetTabKey(args);
    if (tabKey) assertTabApproved(tabKey, getUserTabs(), false, grants);
    if (action === 'launch_app') {
      if (grants?.launches?.has(launchKey(args))) return;
      const danger = decision.desktopDanger;
      if (danger?.reason === 'executable_download_launch') {
        const isStandaloneTempFixture = danger.locationKind === 'temp'
          && !danger.hasMotw
          && !env.WCU_APPROVAL_SECRET
          && env.WCU_DSH_HOST !== '1'
          && (env.WCU_ALLOW_LAUNCH_ARGUMENTS === '1' || !String(args.arguments ?? '').trim());
        if (isStandaloneTempFixture) return;
        throw Error(decision.reason);
      }
      if (danger?.reason === 'high_risk_command_host_launch' || danger?.hardGate === true) {
        throw Error(decision.reason);
      }
      if (list(env.WCU_ALLOWED_LAUNCH_PROGRAMS).some(p => p.toLowerCase() === String(args.target).toLowerCase())) return;
      if (env.WCU_ALLOW_LAUNCH_ARGUMENTS === '1') return;
      throw Error(decision.reason);
    }
    if (action === 'set_value' && isConnectId(args.elementId)) {
      if (grants?.connectTargets?.has(String(args.elementId).toLowerCase()) || !env.WCU_APPROVAL_SECRET) return;
      throw Error(decision.reason);
    }
    if (action === 'set_value' && isNavId(args.elementId)) {
      assertBrowserUrl(args.value, {env, grants});
      return;
    }
    if (action === 'set_value') {
      const files = uploadFilesOf(args.value);
      const uploadOpts = { ...opOptions, args };
      const isArtifactPageUpload = isPageId(args.elementId) && files.some(hasArtifactRef);
      const isMixedPageUpload = isPageId(args.elementId) && files.length > 1 && files.some(file => existingLocalFile(file, uploadOpts));
      const isAllExistingPageUpload = files.length > 0 && files.every(file => existingLocalFile(file, uploadOpts)) && isPageId(args.elementId);
      if (isArtifactPageUpload) {
        assertArtifactMixedUpload(files, {
          tabKeyNow: targetTabKey(args),
          invalidRefMessage: 'WCU_POLICY_DENIED: invalid $artifact reference in upload value.',
          env,
          grants,
          browserFs,
          inWsl,
          realpath,
          stat,
          windowsPath: winFn,
          linuxPath: linFn,
          convert,
          distro,
          mountsText,
        });
        return;
      }
      if (isMixedPageUpload || isAllExistingPageUpload) {
        assertUpload(files, {env, grants, browserFs, inWsl, browserTab: targetTabKey(args), realpath, stat, windowsPath: winFn, linuxPath: linFn, convert, distro, mountsText});
        return;
      }
      if (decision.desktopDanger?.dangerous) {
        if (grants?.desktopActions?.has(desktopActionKey(action, args))) return;
        throw Error(decision.reason);
      }
      return;
    }
    if (action === 'drag' && args.files !== undefined) {
      const files = dragFilesOf(args.files);
      if (files.length > 0) {
        const tabKeyNow = targetTabKey(args);
        const isArtifactDragUpload = files.some(hasArtifactRef);
        if (isArtifactDragUpload) {
          assertArtifactMixedUpload(files, {
            tabKeyNow,
            invalidRefMessage: 'WCU_POLICY_DENIED: invalid $artifact reference in drag files.',
            env,
            grants,
            browserFs,
            inWsl,
            realpath,
            stat,
            windowsPath: winFn,
            linuxPath: linFn,
            convert,
            distro,
            mountsText,
          });
          return;
        }
        assertUpload(files, {env, grants, browserFs, inWsl, browserTab: tabKeyNow, realpath, stat, windowsPath: winFn, linuxPath: linFn, convert, distro, mountsText});
        return;
      }
    }
    if (decision.desktopDanger?.dangerous) {
      if (grants?.desktopActions?.has(desktopActionKey(action, args))) return;
      throw Error(decision.reason);
    }
    if (decision.snippetFormulaApproval === true && grants?.snippetFormulaApproved === true) return;
    if (decision.memoryWriteApproval === true && grants?.memoryWriteApproved === true) return;
    if (tabKey) return;
    // Only the incremental desktop burst check, never a generic taint approval.
    if (decision.deleteBurstOnly === true && decision.trajectoryBlastRadius === true &&
        Array.isArray(grants?.taintApprovals) && isTrajectoryBlastRadiusGranted(decision,grants,{sessionId,turnId:resolvedTurnId})) return;
    throw Error(decision.reason);
  }
}

function redactGrantArgs(name, args) {
  if (short(name) !== 'batch' || !args || typeof args !== 'object' || !args.testCase || typeof args.testCase !== 'object') {
    return args;
  }
  const tc = args.testCase;
  const nextTc = { ...tc };
  if (Object.hasOwn(tc, 'values')) {
    const vals = tc.values && typeof tc.values === 'object' && !Array.isArray(tc.values) ? tc.values : {};
    delete nextTc.values;
    nextTc.valuesKeys = Object.keys(vals).sort();
    nextTc.valuesDigest = sha256Hex(stable(tc.values));
  }
  if (Object.hasOwn(tc, 'devtoolsJson')) {
    delete nextTc.devtoolsJson;
    nextTc.devtoolsDigest = sha256Hex(typeof tc.devtoolsJson === 'string' ? tc.devtoolsJson : stable(tc.devtoolsJson));
  }
  return { ...args, testCase: nextTc };
}

// A grant exists only after DSH has passed its approval gate. It is bound to
// this call's exact arguments, expires quickly and is consumed once by MCP.
export function mintGrant(name, args, secret, now = Date.now(), options) {
  const reqs = options?.reqs ?? collectApprovalRequirements(name, args, options?.env ?? process.env, options);
  const taintApprovals = Array.isArray(reqs.taintApprovals) ? reqs.taintApprovals : [];
  const memoryWriteApproved = Boolean(
    (options?.memoryWriteApproved === true || options?.memoryWriteApproval === true || reqs.memoryWriteApproved === true)
    && isMemoryWriteOperation(name, args)
  );
  const snippetFormulaApproved = Boolean(
    (options?.snippetFormulaApproved === true || options?.snippetFormulaApproval === true || reqs.snippetFormulaApproved === true)
    && hasSnippetRefInArgs(name, args)
  );
  const body = {
    name: short(name),
    args: redactGrantArgs(name, args),
    uploads: reqs.uploadEntries ?? [],
    workflows: reqs.workflowRunEntries ?? [],
    workflowActions: reqs.workflowActionEntries ?? [],
    ...(taintApprovals.length ? { taintApprovals } : {}),
    ...(memoryWriteApproved ? { memoryWriteApproved: true } : {}),
    ...(snippetFormulaApproved ? { snippetFormulaApproved: true } : {}),
    nonce: randomUUID(),
    ...(options?.buildGrant ? {buildGrant:options.buildGrant} : {}),
    expires: now + (options?.buildGrant ? 15000 : 120000),
  };
  const payload = Buffer.from(stable(body)).toString('base64url');
  return payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url');
}
function reserveNonce(file, nonce, expires, now) {
  const lock = file + '.lock'; let handle;
  const unavailable = () => Object.assign(Error('WCU_APPROVAL_STATE_UNAVAILABLE: approval state is busy or unavailable; no action was executed.'), {code: 'WCU_APPROVAL_STATE_UNAVAILABLE'});
  try {
    // Do not reclaim a stale lock: two recovering workers could otherwise
    // unlink each other's newly acquired lock. Reloading the host adapter
    // creates a fresh control directory and secret after an interrupted write.
    // A missing folder fails closed too. After a temp-file cleanup deleted it
    // while DSH runs (#115), the adapter writes the folder again within 2 s.
    handle = openSync(lock, 'wx');
    writeFileSync(handle, JSON.stringify({marker: 'wcu-approval', pid: process.pid}));
    let entries = [];
    try { entries = JSON.parse(readFileSync(file, 'utf8')).used; } catch (error) { if (error.code !== 'ENOENT') throw unavailable(); }
    if (!Array.isArray(entries) || entries.some(item => !Array.isArray(item) || typeof item[0] !== 'string' || !Number.isFinite(item[1]))) throw unavailable();
    entries = entries.filter(item => item[1] >= now);
    if (entries.some(item => item[0] === nonce)) return false;
    entries.push([nonce, expires]); atomicJson(file, {used: entries}); return true;
  } catch (error) { if (error.code === 'WCU_APPROVAL_STATE_UNAVAILABLE') throw error; throw unavailable(); }
  finally { if (handle !== undefined) { closeSync(handle); try { unlinkSync(lock); } catch {} } }
}
export function consumeGrantSnapshot(token, name, args, secret, used, now = Date.now(), registryFile, options) {
  if (!secret || typeof token !== 'string') return { ok: false };
  try {
    const [payload, signature, extra] = token.split('.');
    if (extra !== undefined || !payload || !signature) return { ok: false };
    const want = createHmac('sha256', secret).update(payload).digest();
    const got = Buffer.from(signature, 'base64url');
    if (got.length !== want.length || !timingSafeEqual(want, got)) return { ok: false };
    const body = JSON.parse(Buffer.from(payload, 'base64url'));
    if (!Number.isFinite(body.expires) || typeof body.nonce !== 'string' || !body.nonce || body.expires < now || body.expires > now + 125000 || body.name !== short(name)) return { ok: false };
    for (const [nonce, expires] of used) if (expires < now) used.delete(nonce);
    if (used.has(body.nonce) || stable(body.args) !== stable(redactGrantArgs(name, args))) return { ok: false };
    const reqs = collectApprovalRequirements(name, args, options?.env ?? process.env, options);
    if (body.buildGrant) {
      const grantEnv = options?.env ?? process.env;
      const live = classifyDesktopDangerousAction({tool:name,args,env:grantEnv});
      if (short(name) !== 'launch_app' || live.locationKind !== 'untrusted_local_exe' ||
          live.reason !== 'local_script_or_executable_launch' || commandHostName(args.target,grantEnv) ||
          args.arguments || args.workingDirectory || !args.target?.toLowerCase().endsWith('.exe')) return {ok:false};
      reqs.buildGrant = {...body.buildGrant,expires:body.expires};
    }
    if (body.uploads !== undefined && stable(body.uploads) !== stable(reqs.uploadEntries)) return { ok: false };
    if (body.workflows !== undefined && stable(body.workflows) !== stable(reqs.workflowRunEntries)) return { ok: false };
    if (body.workflowActions !== undefined && stable(body.workflowActions) !== stable(reqs.workflowActionEntries)) return { ok: false };
    // RT-01 / Codex R4-02: Bind taint escalation scope tightly to the signed grant.
    // An ordinary grant without taintApprovals MUST NEVER satisfy a tainted escalation,
    // and a taint grant for target B MUST NEVER be reused for target C.
    const bodyTaintApprovals = Array.isArray(body.taintApprovals) ? body.taintApprovals : [];
    const liveTaintApprovals = Array.isArray(reqs.taintApprovals) ? reqs.taintApprovals : [];
    if (liveTaintApprovals.length > 0) {
      if (!bodyTaintApprovals.length || stable(bodyTaintApprovals) !== stable(liveTaintApprovals)) {
        return { ok: false };
      }
    } else if (bodyTaintApprovals.length > 0 && (options?.taintLedger || options?.taintContext)) {
      if (stable(bodyTaintApprovals) !== stable(liveTaintApprovals)) {
        return { ok: false };
      }
    }
    const bodyMemoryWriteApproved = body.memoryWriteApproved === true;
    const liveMemoryWriteRequired = reqs.memoryWriteApproved === true;
    if (bodyMemoryWriteApproved && !isMemoryWriteOperation(name, args)) {
      return { ok: false };
    }
    if (liveMemoryWriteRequired && !bodyMemoryWriteApproved) {
      return { ok: false };
    }
    const bodySnippetFormulaApproved = body.snippetFormulaApproved === true;
    const liveSnippetFormulaRequired = reqs.snippetFormulaApproved === true;
    if (bodySnippetFormulaApproved && !hasSnippetRefInArgs(name, args)) {
      return { ok: false };
    }
    if (liveSnippetFormulaRequired && !bodySnippetFormulaApproved) {
      return { ok: false };
    }
    if (registryFile && !reserveNonce(registryFile, body.nonce, body.expires, now)) return { ok: false };
    used.set(body.nonce, body.expires);
    const uploads = Array.isArray(body.uploads) ? body.uploads : [];
    const workflows = Array.isArray(body.workflows) ? body.workflows : [];
    const workflowActions = Array.isArray(body.workflowActions) ? body.workflowActions : [];
    reqs.uploadEntries = uploads;
    reqs.uploads = new Set(uploads.map(u => u.path));
    reqs.uploadRealPaths = new Set(uploads.map(u => u.realPath));
    reqs.workflowRunEntries = workflows;
    reqs.workflows = new Set(workflows.map(w => w.name));
    reqs.workflowRuns = new Set(workflows.flatMap(w => [workflowRunKey(w.name, w.digest), workflowRunKey(w.name)]));
    reqs.workflowDigests = new Map(workflows.map(w => [w.name, w.digest]));
    reqs.workflowSteps = new Map(workflows.map(w => [w.name, new Set(w.riskySteps ?? [])]));
    reqs.personalWorkflowRuns = new Map(workflows.filter(w => w.personalReplay === true && w.browserSource === 'extension').map(w => [w.name, w]));
    reqs.workflowActionEntries = workflowActions;
    reqs.taintApprovals = bodyTaintApprovals;
    reqs.taintApproved = bodyTaintApprovals.length > 0;
    reqs.memoryWriteApproved = bodyMemoryWriteApproved;
    reqs.snippetFormulaApproved = bodySnippetFormulaApproved;
    return {
      ok: true,
      uploads,
      workflows,
      workflowActions,
      taintApprovals: bodyTaintApprovals,
      memoryWriteApproved: bodyMemoryWriteApproved,
      snippetFormulaApproved: bodySnippetFormulaApproved,
      grants: reqs,
    };
  } catch (error) { if (error.code === 'WCU_APPROVAL_STATE_UNAVAILABLE') throw error; return { ok: false }; }
}

export function consumeGrant(token, name, args, secret, used, now = Date.now(), registryFile, options) {
  return consumeGrantSnapshot(token, name, args, secret, used, now, registryFile, options).ok;
}

// DSH's "full access" preset: no approval prompts (policy never) and no file
// sandbox. DSH rejects every approval request under policy never, so asking
// would only break these operations for a user who chose not to be asked,
// in a session whose shell tool can already run any command. Restricted
// presets with policy never still get the ask, which DSH then rejects.
// Hard-gated desktop operations (downloaded/temp executables, high-risk
// command/admin tool launches, permanent delete shortcuts, destructive
// terminal inputs, Explorer executable launches) are NEVER silently skipped.
export function sessionSkipsApproval(ctx, exec, options = {}) {
  if (
    options?.hardGate === true
    || options?.decision?.hardGate === true
    || options?.decision?.code === TAINT_ESCALATION_CODE
    || options?.decision?.code === CONFIDENTIAL_PUBLIC_SINK_CODE
    || options?.decision?.code === SCOPE_ENVELOPE_VIOLATION_CODE
    || options?.decision?.code === MEMORY_WRITE_APPROVAL_CODE
    || options?.decision?.memoryWriteApproval === true
    || options?.decision?.snippetFormulaApproval === true
    || options?.decision?.taintEscalation?.escalated === true
    || options?.decision?.taintEscalation?.confidentialPublicSink === true
    || options?.decision?.taintEscalation?.pastejacking === true
    || options?.decision?.trajectoryBlastRadius === true
    || (Array.isArray(options?.decision?.pendingSafetyChecks) && options.decision.pendingSafetyChecks.length > 0)
    || exec?.hardGate === true
  ) {
    return false;
  }
  const session = exec?.agent?.session;
  if (!session) return false;
  try {
    const approval = ctx.get('approval'), sandbox = ctx.get('sandboxPolicy');
    if (typeof approval?.effectivePolicy !== 'function' || typeof sandbox?.resolve !== 'function') return false;
    return approval.effectivePolicy(session) === 'never' && sandbox.resolve({session}).mode === 'danger-full-access';
  } catch { return false; }
}

const NATIVE_TARGET_KEYS = ['windowTitle', 'processId', 'nativeWindowHandle'];
const BROWSER_WORKFLOW_OPS = new Set([
  'list_drafts', 'discard_draft', 'import_devtools', 'save_draft', 'start_record', 'stop_record'
]);
const LIBRARY_WORKFLOW_OPS = new Set(['list', 'show', ...BROWSER_WORKFLOW_OPS]);

// computerUse includes the host's desktop engine. Only CUWin's own desktop
// capability may reach the MCP server. Older hosts supply just the two flags.
function wincuSessionScope(state) {
  if (!state) return undefined;
  const computerUse = state.computerUse !== false && state.wincuDesktop !== false;
  const browser = state.browser !== false;
  return computerUse && browser ? undefined : { computerUse, browser };
}

export function checkSessionToolAccess(name, args = {}, sessionState, env = process.env) {
  if (!isWincuTool(name) || !sessionState || typeof sessionState !== 'object') return null;
  const scope = wincuSessionScope(sessionState);
  if (!scope) return null;
  const { computerUse, browser } = scope;
  if (!computerUse && !browser) {
    return 'WCU_DISABLED_IN_SESSION: Windows Computer Use and Browser Use are disabled for this conversation.';
  }
  const action = short(name);
  const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  if (action === 'tools') {
    const toolOp = String(input.operation ?? '').trim().toLowerCase();
    if (!browser && toolOp === 'print_to_pdf') {
      return 'WCU_DISABLED_IN_SESSION: Browser Use is disabled for this conversation.';
    }
    if (!computerUse && (toolOp === 'register_artifact' || toolOp === 'rename_artifact')) {
      return 'WCU_DISABLED_IN_SESSION: Desktop Computer Use is disabled for this conversation.';
    }
    if (!computerUse && input.operation === 'enable' && Array.isArray(input.names)) {
      if (input.names.some(item => DESKTOP_ONLY_TOOLS.has(short(item)))) {
        return 'WCU_DISABLED_IN_SESSION: Desktop Computer Use is disabled for this conversation.';
      }
    }
    return null;
  }
  if (action === 'batch') {
    const steps = Array.isArray(input.steps) ? input.steps : [];
    const op = input.testCase?.operation;
    const meta = op === 'run' && typeof input.testCase?.name === 'string'
      ? readWorkflowApprovalMeta(input.testCase.name, env)
      : null;
    const draftMeta = op === 'save_draft' && typeof input.testCase?.draftId === 'string'
      ? readDraftApprovalMeta(input.testCase.draftId, env)
      : null;
    const hasRecipe = input.recipe !== undefined && input.recipe !== null;
    // RT-05: Classify v2 workflows accurately by kind/surfaces/steps (browser_workflow vs desktop_workflow vs mixed_workflow).
    const wfNeedsBrowser = op === 'run' && Boolean(
      meta
        ? meta.requiresBrowser
        : (Boolean(input.browserTab) && input.browserTab !== 'desktop')
    );
    const wfNeedsDesktop = op === 'run' && Boolean(
      meta
        ? meta.requiresDesktop
        : (!input.browserTab || input.browserTab === 'desktop')
    );
    const isPureBrowserWorkflowRun = op === 'run' && Boolean(
      meta
        ? meta.isBrowserOnly
        : (Boolean(input.browserTab) && input.browserTab !== 'desktop')
    );
    const opNeedsBrowser = BROWSER_WORKFLOW_OPS.has(op)
      && !(op === 'save_draft' && draftMeta?.isDesktopOnly)
      && !(op === 'start_record' && input.testCase?.includeDesktop === true && input.browserTab === 'desktop');
    const opNeedsDesktop = Boolean(draftMeta?.requiresDesktop)
      || (op === 'start_record' && input.testCase?.includeDesktop === true);
    const hasBrowserStep = isBrowserCall(input) || hasRecipe || opNeedsBrowser || wfNeedsBrowser || steps.some(step => {
      const stepArgs = step?.arguments && typeof step.arguments === 'object' ? step.arguments : {};
      return isBrowserCall({ ...(input.browserTab ? { browserTab: input.browserTab } : {}), ...stepArgs });
    });
    if (!browser && hasBrowserStep) {
      return 'WCU_DISABLED_IN_SESSION: Browser Use is disabled for this conversation.';
    }
    if (!computerUse) {
      const hasDesktopTarget = input.browserTab === 'desktop'
        || NATIVE_TARGET_KEYS.some(key => input[key] !== undefined)
        || wfNeedsDesktop
        || opNeedsDesktop;
      const hasDesktopStep = !input.browserTab || input.browserTab === 'desktop' || steps.some(step => {
        const stepAction = short(step?.action ?? step?.tool);
        if (DESKTOP_ONLY_TOOLS.has(stepAction) || stepAction === 'bridge_wait_dialog') return true;
        if (stepAction === 'wait') return false;
        const stepArgs = step?.arguments && typeof step.arguments === 'object' ? step.arguments : {};
        if (NATIVE_TARGET_KEYS.some(key => stepArgs[key] !== undefined)) return true;
        return !isBrowserCall({ ...(input.browserTab ? { browserTab: input.browserTab } : {}), ...stepArgs });
      });
      const browserWorkflowAllowed = browser && !input.steps && input.experience === undefined && !hasDesktopTarget && (
        LIBRARY_WORKFLOW_OPS.has(op) || isPureBrowserWorkflowRun || hasRecipe
      );
      if (!browserWorkflowAllowed && (hasDesktopTarget || hasDesktopStep)) {
        return 'WCU_DISABLED_IN_SESSION: Desktop Computer Use is disabled for this conversation.';
      }
    }
    return null;
  }
  const browserCall = isBrowserCall(input);
  if (!browser && browserCall) {
    return 'WCU_DISABLED_IN_SESSION: Browser Use is disabled for this conversation.';
  }
  if (!computerUse) {
    if (DESKTOP_ONLY_TOOLS.has(action) || (!['health', 'list_windows', 'wait'].includes(action) && !browserCall)) {
      return 'WCU_DISABLED_IN_SESSION: Desktop Computer Use is disabled for this conversation.';
    }
  }
  return null;
}

export function isBrowserSignInGatedCall(name, args, env = process.env) {
  const action = short(name);
  if (action === 'list_windows') return true;
  const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  if (action === 'tools') {
    return String(input.operation ?? '').trim().toLowerCase() === 'print_to_pdf';
  }
  if (action === 'batch') {
    const steps = Array.isArray(input.steps) ? input.steps : [];
    const op = input.testCase?.operation;
    const meta = op === 'run' && typeof input.testCase?.name === 'string'
      ? readWorkflowApprovalMeta(input.testCase.name, env)
      : null;
    const draftMeta = op === 'save_draft' && typeof input.testCase?.draftId === 'string'
      ? readDraftApprovalMeta(input.testCase.draftId, env)
      : null;
    const hasRecipe = input.recipe !== undefined && input.recipe !== null;
    const wfNeedsBrowser = op === 'run' && Boolean(
      meta
        ? meta.requiresBrowser
        : (Boolean(input.browserTab) && input.browserTab !== 'desktop')
    );
    const opNeedsBrowser = BROWSER_WORKFLOW_OPS.has(op)
      && !(op === 'save_draft' && draftMeta?.isDesktopOnly)
      && !(op === 'start_record' && input.testCase?.includeDesktop === true && input.browserTab === 'desktop');
    return isBrowserCall(input) || hasRecipe || opNeedsBrowser || wfNeedsBrowser || steps.some(step => {
      const stepArgs = step?.arguments && typeof step.arguments === 'object' ? step.arguments : {};
      return isBrowserCall({ ...(input.browserTab ? { browserTab: input.browserTab } : {}), ...stepArgs });
    });
  }
  return isBrowserCall(input);
}

export function signTraceScope(sessionId, turn, secret, { recentAllowed = false, recentExp } = {}) {
  if (!secret || typeof sessionId !== 'string' || !sessionId) return undefined;
  if (recentAllowed && (!Number.isInteger(turn) || turn < 1 || !Number.isInteger(recentExp))) return undefined;
  const purpose = recentAllowed ? `recent:${Math.trunc(recentExp)}` : 'write';
  return createHmac('sha256', secret).update(`wcu-trace-scope\n${sessionId}\n${turn ?? ''}\n${purpose}`).digest('hex').slice(0, 32);
}

export function verifyTraceScope(scope, secret, now = Date.now()) {
  if (!secret || typeof secret !== 'string') return null;
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return null;
  if (typeof scope.sessionId !== 'string' || !scope.sessionId || scope.sessionId.length > 160 || /[\x00-\x1f\x7f]/.test(scope.sessionId)) return null;
  const turn = scope.turn === undefined ? undefined : (Number.isInteger(scope.turn) && scope.turn >= 0 ? scope.turn : null);
  if (turn === null) return null;
  const recentAllowed = scope.recentAllowed === true;
  if (recentAllowed && (!Number.isInteger(turn) || turn < 1)) return null;
  const recentExp = recentAllowed ? (Number.isInteger(scope.recentExp) ? scope.recentExp : null) : undefined;
  if (recentAllowed && (recentExp === null || recentExp <= now)) return null;
  const expected = signTraceScope(scope.sessionId, turn, secret, { recentAllowed, recentExp });
  if (!expected) return null;
  const given = typeof scope.sig === 'string' ? scope.sig : '';
  const a = Buffer.from(given, 'utf8'), b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return {
    sessionId: scope.sessionId,
    ...(turn !== undefined ? { turn } : {}),
    ...(recentAllowed ? { recentAllowed: true, recentExp } : {})
  };
}

const HOST_POLICY_STARTING_POLL_MS = 50;
const HOST_POLICY_STARTING_TIMEOUT_MS = 2000;

function isHostPolicyStartingError(error) {
  const message = String(error?.message ?? error ?? '');
  return message.includes('WCU_POLICY_UNAVAILABLE') && message.includes('host address policy is starting');
}

function readHostEffectiveApprovalPolicy(ctx, exec) {
  const session = exec?.agent?.session;
  if (!session) return '';
  try {
    const approval = ctx.get('approval');
    if (typeof approval?.effectivePolicy !== 'function') return '';
    return String(approval.effectivePolicy(session) ?? '').trim().toLowerCase();
  } catch {
    return '';
  }
}

function neverPolicyExplorerInvokeDenialMessage(locale) {
  if (/^zh\b/i.test(String(locale ?? ''))) {
    return 'WCU_APPROVAL_REQUIRED: 当前模式不显示审批请求，此操作需要确认，未执行。请手动操作（例如从系统托盘恢复），或核对来源后切换到允许询问的模式再试。';
  }
  return 'WCU_APPROVAL_REQUIRED: The current permission mode does not show approval prompts, so this confirmation-gated Explorer invoke was blocked and not executed. Perform it manually (for example, restore from the system tray), or verify the source and switch to an interactive approval mode before retrying.';
}

function classifyPureDesktopTaintKind(escalations, pendingSafetyChecks = null) {
  if (Array.isArray(pendingSafetyChecks) && pendingSafetyChecks.length > 0) return null;
  const list = Array.isArray(escalations) ? escalations.filter(Boolean) : [];
  if (!list.length) return null;
  const hasHigherRisk = list.some(esc => (
    esc.pastejacking === true
    || esc.localConfidentialSource === true
    || esc.destinationSpoof === true
    || esc.axLabelDivergence === true
    || (Array.isArray(esc.pendingSafetyChecks) && esc.pendingSafetyChecks.length > 0)
  ));
  if (hasHigherRisk) return null;
  if (list.every(esc => esc.unverifiedTargetProcess === true)) return 'unverified';
  if (list.every(esc => esc.undeclaredDesktopApp === true && esc.unverifiedTargetProcess !== true)) return 'undeclared';
  return null;
}

function neverPolicyDesktopTaintDenialMessage(locale, kind = 'undeclared') {
  const isZh = /^zh\b/i.test(String(locale ?? ''));
  if (kind === 'unverified') {
    if (isZh) {
      return 'WCU_TAINT_ESCALATION_APPROVAL: 无法核实目标窗口的进程身份，本次桌面操作未执行。当前会话已关闭审批提示，不会弹出审批卡片；请先重新观察窗口列表或手动完成该步（请勿自动重试）。';
    }
    return 'WCU_TAINT_ESCALATION_APPROVAL: Target window process identity could not be verified, so this desktop action was not executed. Approval prompts are disabled in the current session, so no approval dialog was shown. Re-observe the windows or complete this step manually. Do not retry automatically.';
  }
  if (isZh) {
    return 'WCU_TAINT_ESCALATION_APPROVAL: 本次桌面操作需要确认，尚未执行。当前会话已关闭审批提示，不会弹出审批卡片；请在新消息中明确指定目标应用和操作，或在允许询问的模式下重试，也可以手动完成该步（请勿自动重试）。';
  }
  return 'WCU_TAINT_ESCALATION_APPROVAL: This desktop action requires confirmation and was not executed. Approval prompts are disabled in the current session, so no approval dialog was shown. Name the target app and action explicitly in a new message, switch to an approval-prompting mode before retrying, or complete this step manually. Do not retry automatically.';
}

function hasCallerSpoofedInternalKeys(args) {
  if (!args || typeof args !== 'object') return false;
  if (
    Object.hasOwn(args, '_wcuApproval')
    || Object.hasOwn(args, '_wcuBuildGrant')
    || Object.hasOwn(args, '_wcuSessionTools')
    || Object.hasOwn(args, '_wcuTraceScope')
    || Object.hasOwn(args, '_wcuTrayIcon')
    || Object.hasOwn(args, '_wcuVerifyTrayIcon')
    || Object.hasOwn(args, '_wcuExpectedTrayHwnd')
    || Object.hasOwn(args, '_wcuExpectedTrayPid')
  ) {
    return true;
  }
  if (args.targetWindow && typeof args.targetWindow === 'object' && Object.hasOwn(args.targetWindow, '_wcuTrayIcon')) {
    return true;
  }
  return false;
}

import { trialPlan } from './task-trial.mjs';
export function installHostPolicy(ctx, runtime) {
  const gated = new WeakMap();
  // Only the ordinary EXE location gate may be satisfied by a local folder choice.
  // Leave the original decision intact so every other gate still sees it.
  const isBuildLocationGate = (exec,args,prepared,currentEnv) => {
    const d = prepared.decision;
    return short(exec.name) === 'launch_app' && d.kind === 'ask' &&
      d.desktopDanger?.reason === 'local_script_or_executable_launch' &&
      d.desktopDanger.locationKind === 'untrusted_local_exe' && d.desktopDanger.extension === '.exe' &&
      !commandHostName(args.target,currentEnv) &&
      (!d.code || d.code === 'WCU_APPROVAL_REQUIRED') && !d.taintEscalation && !prepared.taintEscalation &&
      !d.trajectoryBlastRadius && !d.pendingSafetyChecks?.length && !prepared.pendingSafetyChecks?.length &&
      !prepared.reqs.taintApprovals?.length && !prepared.isWorkflowGate && readHostEffectiveApprovalPolicy(ctx, exec) === 'never' && sessionSkipsApproval(ctx,exec) &&
      !runtime.usesGuestLoopback?.() && !runtime.desktopRoutePending?.();
  };
  const sessionScoped = new WeakMap();
  const env = () => ({
    ...(runtime.usesGuestLoopback?.() ? {} : {
      WCU_HOST_PORTS: (runtime.hostPorts ?? []).join('|'),
      WCU_HOST_PORT_FILE: runtime.hostPortFile,
    }),
    WCU_USER_TABS_FILE: runtime.userTabsFile,
    ...(process.env.WCU_TEST_CASE_DIR ? { WCU_TEST_CASE_DIR: process.env.WCU_TEST_CASE_DIR } : {}),
    ...(process.env.DSH_HOME ? { DSH_HOME: process.env.DSH_HOME } : {}),
    ...(process.env.USERPROFILE ? { USERPROFILE: process.env.USERPROFILE } : {}),
    ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
    ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
    ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
    ...(process.env.LOCALAPPDATA ? { LOCALAPPDATA: process.env.LOCALAPPDATA } : {}),
    ...(process.env.WCU_BROWSER_DOWNLOADS ? { WCU_BROWSER_DOWNLOADS: process.env.WCU_BROWSER_DOWNLOADS } : {}),
    ...(process.env.WCU_DOWNLOADS_DIR ? { WCU_DOWNLOADS_DIR: process.env.WCU_DOWNLOADS_DIR } : {}),
    WCU_LOCALE: runtime.getLocale?.() ?? runtime.locale ?? systemLocale()
  });
  const resolveTargetWindow = (exec, args) => {
    const trusted = runtime.targetWindowFor?.(exec, args)
      ?? runtime.getTargetWindow?.(exec, args)
      ?? exec?.targetWindow;
    if (trusted !== undefined) return trusted;
    if (args?.targetWindow && typeof args.targetWindow === 'object') {
      const { _wcuTrayIcon: _dropTray, ...safeWin } = args.targetWindow;
      return safeWin;
    }
    return undefined;
  };
  const resolveTaintArgs = (exec, args) => {
    const taintContext = runtime.taintContextFor?.(exec, args) ?? exec?.taintContext ?? undefined;
    const taintLedger = runtime.taintLedger ?? runtime.getTaintLedger?.(exec, args) ?? taintContext?.taintLedger ?? taintContext?.ledger ?? undefined;
    const trajectoryContext = runtime.trajectoryContextFor?.(exec, args) ?? exec?.trajectoryContext ?? undefined;
    const trajectoryLedger = runtime.trajectoryLedger ?? runtime.getTrajectoryLedger?.(exec, args) ?? trajectoryContext?.trajectoryLedger ?? trajectoryContext?.ledger ?? undefined;
    const taintSessionId = taintContext?.sessionId
      ?? trajectoryContext?.sessionId
      ?? (typeof (exec.agent?.session?.id ?? exec.agent?.id) === 'string' ? (exec.agent?.session?.id ?? exec.agent?.id) : '');
    const taintTurnId = taintContext?.turnId
      ?? trajectoryContext?.turnId
      ?? (exec.agent?.phase?.kind === 'running' && Number.isInteger(exec.agent.phase.turn) && exec.agent.phase.turn >= 1 ? exec.agent.phase.turn : undefined);
    return { taintContext, taintLedger, trajectoryContext, trajectoryLedger, taintSessionId, taintTurnId };
  };
  const disposePreExecute = ctx.on('tools/pre-execute', async (exec, next) => {
    if (!isWincuTool(exec.name)) return next();
    if (runtime.buildTrust?.choosing) return verdict('deny','WCU_BUSY: finish selecting the build folder first.');
    const args = parseArguments(exec.arguments);
    if (hasCallerSpoofedInternalKeys(args)) {
      return verdict('deny', 'WCU_POLICY_DENIED: approval credentials cannot be supplied by a tool caller.');
    }
    const currentEnv = env();
    const sessionState = runtime.sessionToolsFor?.(exec.agent);
    const sessionDenial = checkSessionToolAccess(exec.name, args, sessionState, currentEnv);
    if (sessionDenial) return verdict('deny', sessionDenial);
    if (runtime.browserSignInPending?.() && isBrowserSignInGatedCall(exec.name, args, currentEnv)) {
      return verdict('deny', 'WCU_BROWSER_SIGNIN_APPLYING: updated browser sign-in isolation settings are still being applied; wait a moment and try again.');
    }
    if (runtime.desktopRoutePending?.()) return verdict('deny', 'WCU_DESKTOP_SWITCHING: wait for the chosen desktop to connect before running Computer Use again.');
    const targetWindow = resolveTargetWindow(exec, args);
    const { taintContext, taintLedger, trajectoryContext, trajectoryLedger, taintSessionId, taintTurnId } = resolveTaintArgs(exec, args);
    const scopeEnvelope = runtime.scopeEnvelopeFor?.(exec, args) ?? exec?.scopeEnvelope ?? undefined;
    const preAgentSessionId = typeof (exec.agent?.session?.id ?? exec.agent?.id) === 'string' ? (exec.agent?.session?.id ?? exec.agent?.id) : '';
    const preAgentTurn = exec.agent?.phase?.kind === 'running' && Number.isInteger(exec.agent.phase.turn) && exec.agent.phase.turn >= 1 ? exec.agent.phase.turn : undefined;
    const preExpOp = args?.experience?.operation;
    const preLearningGrant = short(exec.name) === 'batch' && (preExpOp === 'recent' || preExpOp === 'save')
      && preAgentSessionId && Number.isInteger(preAgentTurn) && preAgentTurn >= 1 && runtime.approvalSecret
      ? runtime.learningIntentFor?.(preAgentSessionId, preAgentTurn)
      : null;
    const preHasLearningIntent = Boolean(preLearningGrant && Number.isInteger(preLearningGrant.expiresAt) && preLearningGrant.expiresAt > Date.now());
    const preMemoryWriteApproval = Boolean(
      runtime.memoryWriteApprovalFor?.(exec, args)
      || exec?.memoryWriteApproval === true
      || exec?.approvalRetryCode === MEMORY_WRITE_APPROVAL_CODE
    );
    const preSnippetFormulaApproval = Boolean(
      runtime.snippetFormulaApprovalFor?.(exec, args)
      || exec?.snippetFormulaApproval === true
      || exec?.approvalRetryReason === 'spreadsheet_formula_injection'
    );
    const checkOptions = {
      strictDesktopHardGate: true,
      hostPolicy: true,
      ...(preHasLearningIntent ? { hasLearningIntent: true } : {}),
      ...(preMemoryWriteApproval ? { memoryWriteApproval: true } : {}),
      ...(preSnippetFormulaApproval ? { snippetFormulaApproval: true } : {}),
      ...(targetWindow ? { targetWindow } : {}),
      ...(taintLedger ? { taintLedger } : {}),
      ...(taintContext ? { taintContext } : {}),
      ...(trajectoryLedger ? { trajectoryLedger } : {}),
      ...(trajectoryContext ? { trajectoryContext } : {}),
      ...(scopeEnvelope !== undefined ? { scopeEnvelope } : {}),
      ...(taintSessionId ? { sessionId: taintSessionId } : {}),
      ...(taintTurnId !== undefined ? { turnId: taintTurnId } : {}),
    };
    let prepared;
    let attemptEnv = currentEnv;
    const startingDeadline = Date.now() + HOST_POLICY_STARTING_TIMEOUT_MS;
    for (;;) {
      try {
        prepared = prepareApprovalCheck(exec.name, args, attemptEnv, attemptEnv.WCU_LOCALE, undefined, checkOptions);
        break;
      } catch (error) {
        if (!isHostPolicyStartingError(error)) throw error;
        const remaining = startingDeadline - Date.now();
        if (remaining <= 0) throw error;
        await new Promise(resolve => setTimeout(resolve, Math.min(HOST_POLICY_STARTING_POLL_MS, remaining)));
        attemptEnv = env();
      }
    }
    const trial = short(exec.name)==='batch' && args.unattended===true;
    if (trial) {
      if(prepared.decision.kind!=='allow' || prepared.hardGate || prepared.pendingSafetyChecks?.length || prepared.reqs.taintApprovals?.length || !runtime.approvalSecret || readHostEffectiveApprovalPolicy(ctx,exec)!=='ask' || !taintSessionId || !Number.isSafeInteger(taintTurnId) || runtime.usesGuestLoopback?.() || runtime.desktopRoutePending?.()) return verdict('deny','WCU_TASK_REVIEW_REQUIRED: 任务含额外审批、会话不支持交互或桌面不可用。请分开处理，未执行。');
      const plan=trialPlan(args);
      prepared.decision=verdict('ask','WCU_TASK_APPROVAL_REQUIRED',plan.display,{hardGate:true});
      prepared.hardGate=true;
    }
    const decision = prepared.decision;
    const buildRequest = isBuildLocationGate(exec,args,prepared,attemptEnv);
    const customLaunch = buildRequest && Boolean(args.arguments || args.workingDirectory);
    if (decision.kind === 'ask') {
      gated.set(exec, {
        trialContext:trial ? {sid:taintSessionId,turn:taintTurnId,until:Date.now()+15*60*1000} : null,
        buildGrant: buildRequest && !customLaunch && runtime.approvalSecret && runtime.buildTrust?.match(args),
        args: stable(args),
        uploads: stable(prepared.reqs.uploadEntries),
        workflows: stable(prepared.reqs.workflowRunEntries),
        workflowActions: stable(prepared.reqs.workflowActionEntries),
        taintApprovals: stable(prepared.reqs.taintApprovals ?? []),
        memoryWriteApproved: Boolean(prepared.reqs.memoryWriteApproved),
        snippetFormulaApproved: Boolean(prepared.reqs.snippetFormulaApproved),
      });
    }
    if (decision.kind === 'deny') return decision;
    const scope = wincuSessionScope(sessionState);
    if (scope) sessionScoped.set(exec, scope);
    const downstream = await next();
    if (decision.kind !== 'ask' || downstream.kind !== 'allow') {
      if (downstream.kind === 'deny') gated.delete(exec);
      return downstream;
    }
    if (gated.get(exec)?.buildGrant) return downstream;
    if (buildRequest) {
      gated.delete(exec);
      const why = customLaunch ? 'options' : runtime.buildTrust?.missReason?.(args.target) ?? 'empty';
      const zh = currentEnv.WCU_LOCALE?.startsWith('zh');
      const detail = {
        options:['可信目录仅支持直接启动，不能指定 arguments 或 workingDirectory。','Trusted builds require a direct launch without arguments or workingDirectory.'],
        empty:['本次运行尚未授权构建目录。','No trusted build folder has been selected for this run.'],
        outside:['路径不在授权范围内。请检查目录、子目录范围、路径大小写和反斜杠。','Path outside the grant. Check subfolder scope, path case and backslashes.'],
        check:['目录身份或 EXE 安全检查未通过。','The folder identity or EXE safety check failed.'],
        unavailable:['当前桌面模式无法使用本机构建目录。','Local build folders are unavailable in this desktop mode.'],
      }[why];
      return verdict('deny', zh
        ? 'WCU_APPROVAL_REQUIRED: DSH 的 never 策略不弹窗，已自动拒绝。'+detail[0]+'请检查「电脑操控 → 高级 → 可信构建目录」，或改用交互审批。'
        : 'WCU_APPROVAL_REQUIRED: DSH automatically denied this request without a prompt because the approval policy is "never". '+detail[1]+' Check Computer Use > Advanced > Trusted build folders or use interactive review.');
    }
    // The grant is still minted in tools/execute, bound to these arguments.
    const canSkip = (
      !prepared.isWorkflowGate
      && !prepared.hardGate
      && decision.code !== TAINT_ESCALATION_CODE
      && decision.code !== CONFIDENTIAL_PUBLIC_SINK_CODE
      && decision.code !== SCOPE_ENVELOPE_VIOLATION_CODE
      && decision.code !== MEMORY_WRITE_APPROVAL_CODE
      && decision.memoryWriteApproval !== true
      && decision.snippetFormulaApproval !== true
      && !decision.taintEscalation?.escalated
      && !decision.trajectoryBlastRadius
      && !(Array.isArray(decision.pendingSafetyChecks) && decision.pendingSafetyChecks.length > 0)
      && sessionSkipsApproval(ctx, exec, { hardGate: prepared.hardGate, decision })
    );
    if (canSkip) return downstream;
    if (
      short(exec.name) === 'invoke'
      && prepared.hardGate === true
      && decision.desktopDanger?.reason === 'explorer_executable_launch'
      && readHostEffectiveApprovalPolicy(ctx, exec) === 'never'
    ) {
      gated.delete(exec);
      const neverMsg = neverPolicyExplorerInvokeDenialMessage(attemptEnv.WCU_LOCALE);
      return verdict('deny', neverMsg, neverMsg, {
        hardGate: true,
        desktopDanger: decision.desktopDanger,
      });
    }
    const pureDesktopTaintKind = (
      !isBrowserCall(args)
      && !isBrowserElementId(args?.fromElementId)
      && !isBrowserElementId(args?.toElementId)
      && prepared.hardGate === true
      && decision.code === TAINT_ESCALATION_CODE
      && !decision.desktopDanger?.hardGate
    )
      ? classifyPureDesktopTaintKind(
          Array.isArray(decision.allTaintEscalations) && decision.allTaintEscalations.length
            ? decision.allTaintEscalations
            : [decision.taintEscalation],
          decision.pendingSafetyChecks,
        )
      : null;
    if (pureDesktopTaintKind && readHostEffectiveApprovalPolicy(ctx, exec) === 'never') {
      gated.delete(exec);
      const neverMsg = neverPolicyDesktopTaintDenialMessage(attemptEnv.WCU_LOCALE, pureDesktopTaintKind);
      return verdict('deny', neverMsg, neverMsg, {
        code: TAINT_ESCALATION_CODE,
        hardGate: true,
        taintEscalation: decision.taintEscalation,
      });
    }
    return decision;
  }, {global: true});
  ctx.on('tools/execute', async (exec, next) => {
    if (!isWincuTool(exec?.name)) return next();
    if (runtime.buildTrust?.choosing) throw Error('WCU_BUSY: finish selecting the build folder first.');
    const isGated = gated.has(exec);
    const initialScope = sessionScoped.get(exec);
    if (initialScope) sessionScoped.delete(exec);
    const liveState = runtime.sessionToolsFor?.(exec.agent);
    const pendingSignIn = Boolean(runtime.browserSignInPending?.());
    const agentSessionId = typeof (exec.agent?.session?.id ?? exec.agent?.id) === 'string' ? (exec.agent?.session?.id ?? exec.agent?.id) : '';
    const agentTurn = exec.agent?.phase?.kind === 'running' && Number.isInteger(exec.agent.phase.turn) && exec.agent.phase.turn >= 1 ? exec.agent.phase.turn : undefined;
    const rawArgsForScope = parseArguments(exec.arguments);
    const expOpForScope = rawArgsForScope?.experience?.operation;
    const isLearningScopedOp = short(exec.name) === 'batch' && (expOpForScope === 'recent' || expOpForScope === 'save');
    const recentGrant = isLearningScopedOp && agentSessionId && Number.isInteger(agentTurn) && agentTurn >= 1 && runtime.approvalSecret
      ? runtime.learningIntentFor?.(agentSessionId, agentTurn)
      : null;
    const recentAllowed = Boolean(Number.isInteger(agentTurn) && agentTurn >= 1 && recentGrant && Number.isInteger(recentGrant.expiresAt) && recentGrant.expiresAt > Date.now());
    const traceScope = agentSessionId && runtime.approvalSecret
      ? {
          sessionId: agentSessionId,
          ...(agentTurn !== undefined ? { turn: agentTurn } : {}),
          ...(recentAllowed ? { recentAllowed: true, recentExp: recentGrant.expiresAt } : {}),
          sig: signTraceScope(agentSessionId, agentTurn, runtime.approvalSecret, {
            recentAllowed,
            ...(recentAllowed ? { recentExp: recentGrant.expiresAt } : {})
          })
        }
      : undefined;
    const { taintContext, taintLedger, trajectoryContext, trajectoryLedger, taintSessionId, taintTurnId } = resolveTaintArgs(exec, rawArgsForScope);
    const previous = exec.arguments;
    const args = parseArguments(previous);
    const currentEnv = env();
    if (pendingSignIn && isBrowserSignInGatedCall(exec.name, args, currentEnv)) {
      throw Error('WCU_BROWSER_SIGNIN_APPLYING: updated browser sign-in isolation settings are still being applied; wait a moment and try again.');
    }
    // An approval may have finished after the idle check. Do not dispatch
    // against a retiring bridge, or replay the action on a different desktop.
    if (runtime.desktopRoutePending?.()) throw Error('WCU_DESKTOP_SWITCHING: wait for the chosen desktop to connect before running Computer Use again.');
    const targetWindow = resolveTargetWindow(exec, args);
    if (!isGated) {
      // RT-01 / M7-A: Close pre-execute -> execute TOCTOU taint & unconditional secret-egress race.
      const liveTaint = evaluateTaintGate(exec.name, args, {
        taintLedger,
        taintContext,
        sessionId: taintSessionId,
        turnId: taintTurnId,
        targetWindow,
        env: currentEnv,
      });
      if (liveTaint.escalated) {
        throw Error(liveTaint.reason);
      }
      if (isMemoryWriteOperation(exec.name, args)) {
        const liveMemTaint = taintLedger && typeof taintLedger.getTaintState === 'function' && taintSessionId
          ? taintLedger.getTaintState(taintSessionId, taintTurnId !== undefined ? { turnId: taintTurnId } : {})
          : null;
        if (liveMemTaint?.tainted === true || taintContext?.tainted === true) {
          throw Error(`${MEMORY_WRITE_APPROVAL_CODE}: saving persistent memory in a tainted session requires explicit human approval.`);
        }
      }
      if (trajectoryLedger && typeof trajectoryLedger.getPendingSafetyChecks === 'function' && !isTrajectoryReadOnlyOperation(exec.name, args)) {
        const trajPrepared = prepareApprovalCheck(exec.name, args, currentEnv, currentEnv.WCU_LOCALE, undefined, {
          strictDesktopHardGate: true,
          ...(targetWindow ? { targetWindow } : {}),
          trajectoryLedger,
          ...(trajectoryContext ? { trajectoryContext } : {}),
          ...(taintSessionId ? { sessionId: taintSessionId } : {}),
          ...(taintTurnId !== undefined ? { turnId: taintTurnId } : {}),
        });
        if (trajPrepared.decision.kind === 'ask' && trajPrepared.decision.trajectoryBlastRadius === true) {
          throw Error(trajPrepared.decision.reason);
        }
      }
    }
    if (!isGated && !initialScope && !liveState && !traceScope) return next();
    let liveReqs;
    let buildGrant;
    if (isGated) {
      const approved = gated.get(exec);
      gated.delete(exec);
      if (stable(args) !== approved.args) throw Error('WCU_APPROVAL_REQUIRED: arguments changed after the approval request.');
      const execMemoryWriteApproval = Boolean(
        runtime.memoryWriteApprovalFor?.(exec, args)
        || exec?.memoryWriteApproval === true
        || exec?.approvalRetryCode === MEMORY_WRITE_APPROVAL_CODE
      );
      const execSnippetFormulaApproval = Boolean(
        runtime.snippetFormulaApprovalFor?.(exec, args)
        || exec?.snippetFormulaApproval === true
        || exec?.approvalRetryReason === 'spreadsheet_formula_injection'
      );
      const liveEnvelope = approved.buildGrant ? (runtime.scopeEnvelopeFor?.(exec,args) ?? exec?.scopeEnvelope) : undefined;
      const liveOptions = {
        strictDesktopHardGate: true,
        hostPolicy: true,
        ...(liveEnvelope !== undefined ? {scopeEnvelope:liveEnvelope} : {}),
        ...(recentAllowed ? { hasLearningIntent: true } : {}),
        ...(execMemoryWriteApproval ? { memoryWriteApproval: true } : {}),
        ...(execSnippetFormulaApproval ? { snippetFormulaApproval: true } : {}),
        ...(targetWindow ? { targetWindow } : {}),
        ...(taintLedger ? { taintLedger } : {}),
        ...(taintContext ? { taintContext } : {}),
        ...(trajectoryLedger ? { trajectoryLedger } : {}),
        ...(trajectoryContext ? { trajectoryContext } : {}),
        ...(taintSessionId ? { sessionId: taintSessionId } : {}),
        ...(taintTurnId !== undefined ? { turnId: taintTurnId } : {}),
      };
      if (approved.trialContext) {
        const c=approved.trialContext;
        const recheck=prepareApprovalCheck(exec.name,args,currentEnv,currentEnv.WCU_LOCALE,undefined,liveOptions);
        if(c.sid!==taintSessionId || c.turn!==taintTurnId || Date.now()>=c.until || !traceScope || readHostEffectiveApprovalPolicy(ctx,exec)!=='ask' || runtime.usesGuestLoopback?.() || runtime.desktopRoutePending?.() || recheck.decision.kind!=='allow' || recheck.hardGate || recheck.pendingSafetyChecks?.length) throw Error('WCU_TASK_EXPIRED: 任务范围、风险或有效期变化，未执行。');
      }
      if (approved.buildGrant) {
        const now = prepareApprovalCheck(exec.name,args,currentEnv,currentEnv.WCU_LOCALE,undefined,liveOptions);
        buildGrant = isBuildLocationGate(exec,args,now,currentEnv) && !args.arguments && !args.workingDirectory
          && runtime.approvalSecret && runtime.buildTrust?.match(args);
        if (!buildGrant || stable(buildGrant) !== stable(approved.buildGrant)) {
          throw Error('WCU_APPROVAL_REQUIRED: trusted build permission or target changed. Check Advanced > Trusted build folders.');
        }
        liveReqs = now.reqs;
      } else liveReqs = collectApprovalRequirements(exec.name,args,currentEnv,liveOptions);
      if (stable(liveReqs.uploadEntries) !== approved.uploads) throw Error('WCU_APPROVAL_REQUIRED: upload target changed after the approval request.');
      if (stable(liveReqs.workflowRunEntries) !== approved.workflows) throw Error('WCU_APPROVAL_REQUIRED: workflow definition changed after the approval request.');
      if (stable(liveReqs.workflowActionEntries) !== approved.workflowActions) throw Error('WCU_APPROVAL_REQUIRED: workflow action target changed after the approval request.');
      if (stable(liveReqs.taintApprovals ?? []) !== (approved.taintApprovals ?? '[]')) {
        throw Error(`${TAINT_ESCALATION_CODE}: taint approval scope changed after the approval request.`);
      }
      if (Boolean(liveReqs.memoryWriteApproved) !== Boolean(approved.memoryWriteApproved)) {
        throw Error(`${MEMORY_WRITE_APPROVAL_CODE}: memory write approval scope changed after the approval request.`);
      }
      if (Boolean(liveReqs.snippetFormulaApproved) !== Boolean(approved.snippetFormulaApproved)) {
        throw Error('WCU_APPROVAL_REQUIRED: snippet formula approval scope changed after the approval request.');
      }
    }
    if (liveState) {
      const liveDenial = checkSessionToolAccess(exec.name, args, liveState, currentEnv);
      if (liveDenial) throw Error(liveDenial);
    }
    const scopedTools = liveState ? wincuSessionScope(liveState) : initialScope;
    if (!isGated && !scopedTools && !traceScope) return next();
    const nextArgs = { ...args };
    if (isGated) nextArgs._wcuApproval = mintGrant(exec.name, args, runtime.approvalSecret, Date.now(), { env: currentEnv, reqs: liveReqs, buildGrant });
    if (scopedTools) nextArgs._wcuSessionTools = scopedTools;
    if (traceScope) nextArgs._wcuTraceScope = traceScope;
    exec.arguments = nextArgs;
    try { return await next(); } finally { exec.arguments = previous; }
  }, {global: true});
  return {disposePreExecute};
}
