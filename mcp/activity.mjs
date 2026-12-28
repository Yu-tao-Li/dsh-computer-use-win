import {readFileSync,watch} from 'node:fs';
import path from 'node:path';
import {atomicJson} from './platform-env.mjs';
import {BACKGROUND_FIRST,DESKTOP_ONLY_TOOLS,ELEMENT_ID,NEW_TAB,isBrowserCall,isQuietCall} from './catalog.mjs';
import {describeArgs,makeRedactor} from './redact-core.mjs';
import {createProgressSummarizer} from './progress-summary.mjs';
import {formatText,overlayLocale,overlayStrings,systemLocale} from './overlay-strings.mjs';
import {shouldPreventSleep} from './settings.mjs';

export function isDesktopTool(name=''){
  return /^(?:mcp__wincu__)?windows_computer_use_(?!health$|tools$)[a-z_]+$/.test(name);
}

export const ACTIVITY_IDLE_MS=30000;
// After a turn ends the overlay keeps its last state this long, so the user
// can read the result without raising the DSH window.
export const PROGRESS_LINGER_MS=20000;
// Bounded history: the most recent steps, older steps keep only the tail of
// their text, the current step keeps more.
const MAX_STEPS=24,MAX_ACTIONS=6,OLD_STEP_TEXT=400,CURRENT_TEXT=1200,INTENT_TEXT=300;
const MAX_TIMELINES=16,MAX_TIMELINE_STEPS=80,MAX_PLANNED=64;

const BROWSER_V7_BACKENDS = new Set(['cdp', 'extension_020', 'extension_012', 'bidi']);
const DESKTOP_V7_BACKENDS = new Set(['uia', 'uia_background', 'win32', 'vision', 'hidden_desktop', 'desktop_vm']);
const VALID_LANES = new Set(['browser', 'desktop', 'bridge']);
const TRANSIENT_DIALOG_CLASSES = new Set(['#32770', 'shell_traywnd', 'shell_secondarytraywnd']);
const ARTIFACT_ID_RE = /^[A-Za-z0-9._-]{1,32}$/;
const DIALOG_KIND_RE = /^[A-Za-z0-9_:-]{1,32}$/;
const WINDOW_CLASS_RE = /^[\w#.-]{1,64}$/;
const ARTIFACT_REF_RE = /\$artifact:[A-Za-z0-9._-]+/;
const POSIX_USER_PATH_RE = /(?<![A-Za-z0-9])(?:\/(?:Users|home|mnt\/[a-z])\/[^\s"'<>]+|~\/[^\s"'<>]+)/gi;
const UNICODE_BIDI_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const MAX_VERIFIED_ARTIFACTS = 8;
// Resolving the Windows account can be expensive. Only the first anchor needs it.
let redactAnchor;
function anchorRedactor(text) {
  return (redactAnchor ??= makeRedactor())(text);
}
export const LANE_MODES = Object.freeze([
  'quiet_browser',
  'quiet_background',
  'foreground_desktop',
]);
const MAX_CONTINUATION_INDICES = 64;
const RESUME_HINT_MAX_CHARS = 160;
const RESUME_HINT_PLAINTEXT_RE = /(\b(?:text|value|typed|input|query|payload|body|content|selector|prompt|title|filename|filePath|path|password|secret|token|cookie|authorization)\s*[:=]\s*)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s,;]+)/gi;

export function deriveLaneMode({ desktop = false, browser = false, laneMode = '' } = {}) {
  if (desktop) return 'foreground_desktop';
  if (browser || laneMode === 'quiet_browser') return 'quiet_browser';
  return 'quiet_background';
}

function sanitizeIndexList(raw, maxLen = MAX_CONTINUATION_INDICES) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= maxLen) break;
  }
  return out;
}

function sanitizeResumeHint(raw, maxLen = RESUME_HINT_MAX_CHARS) {
  if (typeof raw !== 'string') return '';
  let text = raw
    .normalize('NFC')
    .replace(UNICODE_BIDI_RE, '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\?[^\s]*/g, '')
    .replace(/#[^\s]*/g, '')
    .replace(POSIX_USER_PATH_RE, '<path>')
    .replace(RESUME_HINT_PLAINTEXT_RE, '$1<redacted>');
  text = anchorRedactor(text)
    .replace(POSIX_USER_PATH_RE, '<path>')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!text) return '';
  if (text === '<redacted diagnostic entry>') {
    text = 'Verify current state read-only before resuming remaining steps; do not replay committed writes.';
  }
  return text.length > maxLen ? headText(text, maxLen - 1) + '…' : text;
}

export function sanitizeBatchContinuation(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const completedRaw = Array.isArray(raw.completedSteps) ? raw.completedSteps.length : raw.completedSteps;
  const completedSteps = typeof completedRaw === 'number' && Number.isSafeInteger(completedRaw) && completedRaw >= 0
    ? completedRaw
    : 0;
  const failedStepIndex = typeof raw.failedStepIndex === 'number' && Number.isSafeInteger(raw.failedStepIndex) && raw.failedStepIndex >= 0
    ? raw.failedStepIndex
    : null;
  const remainingCount = typeof raw.remainingCount === 'number' && Number.isSafeInteger(raw.remainingCount) && raw.remainingCount >= 0
    ? raw.remainingCount
    : 0;
  const committedWriteIndices = sanitizeIndexList(raw.committedWriteIndices);
  const doNotReplayIndices = Array.isArray(raw.doNotReplayIndices)
    ? sanitizeIndexList(raw.doNotReplayIndices)
    : [...committedWriteIndices];
  const resumeHint = sanitizeResumeHint(raw.resumeHint);
  return {
    completedSteps,
    failedStepIndex,
    remainingCount,
    committedWriteIndices,
    doNotReplayIndices,
    resumeHint,
  };
}

function isBrowserLaneCall(tool, args) {
  if (isBrowserCall(args)) return true;
  if (tool === 'batch' && args && typeof args === 'object') {
    if (args.recipe !== undefined) return true;
    if (Array.isArray(args.steps) && args.steps.length > 0) {
      let hasBrowserStep = false;
      let hasDesktopStep = false;
      for (const step of args.steps) {
        if (!step || typeof step !== 'object') continue;
        const sa = callArguments(step.arguments);
        const tid = step.target && typeof step.target === 'object' ? (step.target.elementId ?? step.target.id) : undefined;
        const stepBrowser = isBrowserCall(sa) || isBrowserCall({ elementId: tid, containerElementId: step.containerElementId });
        if (stepBrowser) {
          hasBrowserStep = true;
          continue;
        }
        const act = shortName(step.action || step.tool || '');
        if (!act || act === 'wait' || act === 'expect') continue;
        hasDesktopStep = true;
      }
      if (hasBrowserStep && !hasDesktopStep) return true;
    }
  }
  return false;
}

function clampUnit(n) {
  return Math.max(0, Math.min(1, n));
}

function extractViewportBounds(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const vp = raw.viewport || raw.screenshot?.bounds || raw.screenshotSize || null;
  if (!vp || typeof vp !== 'object') return null;
  const width = Number(vp.width ?? vp.w);
  const height = Number(vp.height ?? vp.h);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  const x = Number(vp.x ?? vp.left ?? 0);
  const y = Number(vp.y ?? vp.top ?? 0);
  return {
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
    width,
    height,
  };
}

function extractRelativeBox(raw, fallbackViewport = null) {
  if (!raw || typeof raw !== 'object') return null;
  const box = raw.relativeBox || raw.targetBox || raw.rect || raw.boundingBox || raw.bounds || raw.bbox || null;
  if (!box || typeof box !== 'object') return null;
  const x = Number(box.x ?? box.left);
  const y = Number(box.y ?? box.top);
  const width = Number(box.width ?? box.w ?? (Number.isFinite(Number(box.right)) && Number.isFinite(x) ? Number(box.right) - x : NaN));
  const height = Number(box.height ?? box.h ?? (Number.isFinite(Number(box.bottom)) && Number.isFinite(y) ? Number(box.bottom) - y : NaN));
  if (![x, y, width, height].every(Number.isFinite) || width < 0 || height < 0) return null;
  const vp = extractViewportBounds(raw) || fallbackViewport || null;
  const vpW = Number(vp?.width ?? box.viewportWidth ?? 0);
  const vpH = Number(vp?.height ?? box.viewportHeight ?? 0);
  const vpX = Number.isFinite(Number(vp?.x)) ? Number(vp.x) : 0;
  const vpY = Number.isFinite(Number(vp?.y)) ? Number(vp.y) : 0;
  if (
    box.normalized === true ||
    (!(vpW > 0 && vpH > 0) && x >= 0 && y >= 0 && width <= 1 && height <= 1 && x + width <= 1.05 && y + height <= 1.05)
  ) {
    const x1 = clampUnit(x);
    const y1 = clampUnit(y);
    const x2 = clampUnit(x + width);
    const y2 = clampUnit(y + height);
    return {
      x: x1,
      y: y1,
      width: Math.max(0, x2 - x1),
      height: Math.max(0, y2 - y1),
      normalized: true,
    };
  }
  if (vpW > 0 && vpH > 0) {
    const rx = x - vpX;
    const ry = y - vpY;
    const x1 = Math.max(0, Math.min(vpW, rx));
    const y1 = Math.max(0, Math.min(vpH, ry));
    const x2 = Math.max(0, Math.min(vpW, rx + width));
    const y2 = Math.max(0, Math.min(vpH, ry + height));
    return {
      x: x1 / vpW,
      y: y1 / vpH,
      width: Math.max(0, (x2 - x1) / vpW),
      height: Math.max(0, (y2 - y1) / vpH),
      normalized: true,
    };
  }
  return { x, y, width, height, normalized: false };
}

function safeMetadataBasename(raw, maxLen = 80) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  let text = raw
    .normalize('NFC')
    .replace(UNICODE_BIDI_RE, '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\?[^\s]*/g, '')
    .replace(/#[^\s]*/g, '')
    .trim();
  if (!text) return '';
  const parts = text.split(/[\\/]+/).filter(Boolean);
  const base = parts.at(-1) || '';
  if (!base || base === '.' || base === '..') return '';
  const cleaned = safeAnchorTitle(base, maxLen).replace(UNICODE_BIDI_RE, '').trim();
  if (!cleaned || cleaned === '<path>' || cleaned === '<url>' || cleaned === '<redacted diagnostic entry>') return '';
  return cleaned;
}

function safeProcessName(raw, maxLen = 48) {
  const base = safeMetadataBasename(raw, maxLen);
  if (!base) return '';
  return base.replace(/[^\w.+-]/g, '').slice(0, maxLen);
}

function safeArtifactId(raw) {
  let text = String(raw ?? '').trim();
  if (text.startsWith('$artifact:')) text = text.slice('$artifact:'.length).trim();
  return ARTIFACT_ID_RE.test(text) ? text : '';
}

function safeWindowClass(raw) {
  const text = String(raw ?? '').trim();
  return WINDOW_CLASS_RE.test(text) ? text : '';
}

function isTransientDialogClass(rawClass) {
  const cls = safeWindowClass(rawClass).toLowerCase();
  return Boolean(cls && TRANSIENT_DIALOG_CLASSES.has(cls));
}

function safeWindowHandle(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw <= 0) return '';
    return String(raw);
  }
  const text = String(raw).trim();
  if (!text || (text.startsWith('<') && text.endsWith('>'))) return '';
  const lower = text.toLowerCase();
  if (/^0x[0-9a-f]+$/.test(lower) || /^\d+$/.test(lower)) {
    try {
      if (BigInt(lower) <= 0n) return '';
    } catch {}
  }
  return text.slice(0, 32);
}

function normalizeHandleKey(raw) {
  const safe = safeWindowHandle(raw);
  if (!safe) return '';
  const lower = safe.toLowerCase();
  if (/^0x[0-9a-f]+$/.test(lower) || /^\d+$/.test(lower)) {
    try {
      const val = BigInt(lower);
      if (val <= 0n) return '';
      return val.toString(10);
    } catch {}
  }
  return lower.slice(0, 32);
}

function normalizeVerifiedArtifact(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = safeArtifactId(raw.artifactId ?? raw.id ?? raw.recordId ?? raw.ref);
  const basename = safeMetadataBasename(
    raw.basename ?? raw.fileName ?? raw.filename ?? raw.suggestedFilename ?? raw.name ?? raw.verifiedPath ?? raw.path,
    80,
  );
  if (!id && !basename) return null;
  return {
    id,
    basename,
    executableRisk: Boolean(raw.executableRisk),
  };
}

function isVerifiedDownloadEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  return entry.file === 'verified' || entry.uiProjection === 'file_verified';
}

function extractActiveOsDialogState(data, { tool = '' } = {}) {
  if (!data || typeof data !== 'object') {
    return { osDialog: null, activeOsDialogs: [], osDialogClosed: false };
  }

  const windowsByHandle = new Map();
  if (Array.isArray(data.windows)) {
    for (const win of data.windows) {
      if (!win || typeof win !== 'object') continue;
      const key = normalizeHandleKey(win.nativeWindowHandle ?? win.hwnd ?? win.handle);
      if (key) windowsByHandle.set(key, win);
    }
  }

  const enrichDialog = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    const key = normalizeHandleKey(raw.nativeWindowHandle ?? raw.handle ?? raw.hwnd);
    const win = key ? windowsByHandle.get(key) : null;
    if (!win) return normalizeOsDialog(raw);
    return normalizeOsDialog({
      ...raw,
      title: raw.title || raw.name || win.name || win.title || '',
      processName: raw.processName || win.processName || win.appName || '',
      className: raw.className || raw.windowClass || win.className || win.windowClass || '',
    });
  };

  const rawActiveList = Array.isArray(data.activeOsDialogs)
    ? data.activeOsDialogs
    : (Array.isArray(data.meta?.activeOsDialogs) ? data.meta.activeOsDialogs : null);

  const normalizedActive = [];
  let preferredActive = null;
  if (rawActiveList) {
    for (const item of rawActiveList) {
      const norm = enrichDialog(item);
      if (!norm) continue;
      if (item?.requiresHumanHandoff === true) norm.requiresHumanHandoff = true;
      normalizedActive.push(norm);
      if (!preferredActive && item?.requiresHumanHandoff === true) {
        preferredActive = norm;
      }
    }
    if (!preferredActive && normalizedActive.length > 0) {
      preferredActive = normalizedActive[0];
    }
  }

  const hasExplicitNullDialog =
    data.osDialog === null ||
    data.meta?.osDialog === null ||
    data.nativeDialog === null ||
    data.meta?.nativeDialog === null;
  const rawOsDialog = data.osDialog ?? data.meta?.osDialog ?? data.nativeDialog ?? data.meta?.nativeDialog;
  const explicitlyClosed =
    data.osDialogClosed === true ||
    data.meta?.osDialogClosed === true ||
    data.dialogClosed === true ||
    data.meta?.dialogClosed === true ||
    hasExplicitNullDialog ||
    rawOsDialog?.closed === true ||
    rawOsDialog?.active === false ||
    rawOsDialog?.pending === false ||
    String(rawOsDialog?.state ?? '').trim().toLowerCase() === 'closed' ||
    String(rawOsDialog?.kind ?? '').toLowerCase() === 'none';

  if (rawOsDialog && typeof rawOsDialog === 'object' && !explicitlyClosed) {
    const norm = enrichDialog(rawOsDialog);
    if (norm) {
      return {
        osDialog: norm,
        activeOsDialogs: normalizedActive.length > 0 ? normalizedActive : [norm],
        osDialogClosed: false,
      };
    }
  }

  if (preferredActive) {
    return {
      osDialog: preferredActive,
      activeOsDialogs: normalizedActive,
      osDialogClosed: false,
    };
  }

  if (explicitlyClosed || (rawActiveList && rawActiveList.length === 0)) {
    return { osDialog: null, activeOsDialogs: [], osDialogClosed: true };
  }

  if (tool === 'list_windows' && Array.isArray(data.windows)) {
    return { osDialog: null, activeOsDialogs: [], osDialogClosed: true };
  }

  return { osDialog: null, activeOsDialogs: [], osDialogClosed: false };
}

function extractDownloadsAndArtifacts(data, { tool = '' } = {}) {
  const rawEntries = [];
  let anonymousVerifiedDownloads = 0;

  for (const list of [data?.downloads, data?.meta?.downloads]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!isVerifiedDownloadEntry(item)) continue;
      const norm = normalizeVerifiedArtifact(item);
      if (norm) rawEntries.push(norm);
      else anonymousVerifiedDownloads += 1;
    }
  }

  for (const list of [data?.verifiedArtifacts, data?.meta?.verifiedArtifacts]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      if (item.file && item.file !== 'verified' && item.uiProjection !== 'file_verified') continue;
      const norm = normalizeVerifiedArtifact(item);
      if (norm) rawEntries.push(norm);
    }
  }

  // Capture desktop/cross-lane registeredArtifact and reverifiedArtifact entries with verified download semantics.
  const registeredList = [
    data?.registeredArtifact,
    data?.meta?.registeredArtifact,
    data?.reverifiedArtifact,
    data?.meta?.reverifiedArtifact,
    ...(Array.isArray(data?.registeredArtifacts) ? data.registeredArtifacts : []),
    ...(Array.isArray(data?.meta?.registeredArtifacts) ? data.meta.registeredArtifacts : []),
    ...(Array.isArray(data?.steps)
      ? data.steps.flatMap(sub => (sub && typeof sub === 'object' && sub.ok !== false
        ? [sub.registeredArtifact, sub.reverifiedArtifact]
        : []))
      : []),
  ];
  for (const item of registeredList) {
    if (!item || typeof item !== 'object') continue;
    const norm = normalizeVerifiedArtifact(item);
    if (norm) rawEntries.push(norm);
  }

  // Two-pass reconciliation matching turn-report.mjs (R3-07):
  // distinct non-empty IDs never collide by basename; missing-ID entries only
  // inherit an ID when that basename uniquely maps to a single non-empty ID.
  const idsByBasename = new Map();
  for (const entry of rawEntries) {
    if (entry.id && entry.basename) {
      const bnKey = entry.basename.toLowerCase();
      let set = idsByBasename.get(bnKey);
      if (!set) {
        set = new Set();
        idsByBasename.set(bnKey, set);
      }
      set.add(entry.id);
    }
  }

  const artifacts = [];
  const byId = new Map();
  const byNameless = new Map();
  for (const entry of rawEntries) {
    let effectiveId = entry.id;
    if (!effectiveId && entry.basename) {
      const candidates = idsByBasename.get(entry.basename.toLowerCase());
      if (candidates && candidates.size === 1) {
        [effectiveId] = candidates;
      }
    }
    if (effectiveId) {
      const existingIdx = byId.get(effectiveId);
      if (existingIdx !== undefined) {
        const prev = artifacts[existingIdx];
        artifacts[existingIdx] = {
          id: prev.id || effectiveId,
          basename: prev.basename || entry.basename,
          executableRisk: prev.executableRisk || entry.executableRisk,
        };
      } else {
        byId.set(effectiveId, artifacts.length);
        artifacts.push({
          id: effectiveId,
          basename: entry.basename,
          executableRisk: entry.executableRisk,
        });
      }
      continue;
    }
    const bnKey = `b:${entry.basename.toLowerCase()}`;
    const existingIdx = byNameless.get(bnKey);
    if (existingIdx !== undefined) {
      const prev = artifacts[existingIdx];
      artifacts[existingIdx] = {
        id: '',
        basename: prev.basename || entry.basename,
        executableRisk: prev.executableRisk || entry.executableRisk,
      };
    } else {
      byNameless.set(bnKey, artifacts.length);
      artifacts.push({
        id: '',
        basename: entry.basename,
        executableRisk: entry.executableRisk,
      });
    }
  }

  const explicitCount = Math.max(
    Number.isSafeInteger(data?.verifiedDownloads) && data.verifiedDownloads > 0 ? data.verifiedDownloads : 0,
    Number.isSafeInteger(data?.meta?.verifiedDownloads) && data.meta.verifiedDownloads > 0 ? data.meta.verifiedDownloads : 0,
  );
  const count = Math.max(explicitCount, artifacts.length + anonymousVerifiedDownloads);
  const downloadVerified = count > 0 ||
    data?.downloadVerified === true ||
    data?.download?.verified === true ||
    data?.meta?.downloadVerified === true;

  const dialogState = extractActiveOsDialogState(data, { tool });

  return {
    downloadVerified,
    verifiedDownloads: count,
    verifiedArtifacts: artifacts.slice(0, MAX_VERIFIED_ARTIFACTS),
    ...dialogState,
  };
}

function normalizeOsDialog(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const modeLower = String(raw.mode ?? '').trim().toLowerCase();
  const inferredModeKind = modeLower === 'save' ? 'file_save' : (modeLower === 'open' ? 'file_open' : '');
  const rawKind = String(raw.kind || raw.type || inferredModeKind || 'os_dialog').trim();
  if (
    raw.closed === true ||
    raw.active === false ||
    raw.pending === false ||
    String(raw.state ?? '').trim().toLowerCase() === 'closed' ||
    rawKind.toLowerCase() === 'none'
  ) return null;
  const kind = DIALOG_KIND_RE.test(rawKind) ? rawKind : 'os_dialog';
  const title = safeAnchorTitle(raw.title || raw.name || '', 64);
  const handle = safeWindowHandle(raw.nativeWindowHandle ?? raw.handle ?? raw.hwnd);
  const ownerHandle = safeWindowHandle(raw.ownerWindowHandle ?? raw.ownerHwnd ?? raw.parentWindowHandle ?? raw.dialogMeta?.ownerHwnd);
  const processName = safeProcessName(raw.processName || '');
  const className = typeof raw.className === 'string' && /^[\w#.-]{1,48}$/.test(raw.className.trim())
    ? raw.className.trim()
    : '';
  return {
    kind,
    pending: true,
    ...(title ? { title } : {}),
    ...(handle ? { handle } : {}),
    ...(ownerHandle ? { ownerWindowHandle: ownerHandle } : {}),
    ...(processName ? { processName } : {}),
    ...(className ? { className } : {}),
  };
}

function argsContainArtifactRef(args) {
  if (!args || typeof args !== 'object') return false;
  for (const key of ['value', 'text', 'arguments', 'path', 'paths', 'target']) {
    const val = args[key];
    if (typeof val === 'string' && ARTIFACT_REF_RE.test(val)) return true;
    if (Array.isArray(val) && val.some(item => typeof item === 'string' && ARTIFACT_REF_RE.test(item))) return true;
  }
  return false;
}

function inferToolLane({ data = null, args = null, tool = '', meta = {} } = {}) {
  const explicit = data?.lane ?? data?.meta?.lane;
  if (typeof explicit === 'string' && VALID_LANES.has(explicit)) return explicit;
  if (
    data?.channel === 'bridge' ||
    data?.meta?.channel === 'bridge' ||
    data?.crossLane === true ||
    data?.artifactBridge === true ||
    Boolean(meta.osDialog) ||
    argsContainArtifactRef(args)
  ) {
    return 'bridge';
  }
  const backend = typeof meta.v7 === 'object' ? meta.v7?.backend : '';
  const hasBrowserData = Boolean(
    data?.channel === 'browser' ||
    data?.meta?.channel === 'browser' ||
    data?.action === 'recipe' ||
    data?.tab ||
    data?.opened ||
    data?.meta?.tab ||
    data?.browserTab ||
    BROWSER_V7_BACKENDS.has(backend),
  );
  if (hasBrowserData || isBrowserCall(args) || (tool === 'batch' && args?.recipe !== undefined && args?.steps === undefined && args?.experience === undefined && args?.testCase === undefined)) return 'browser';
  const hasDesktopData = Boolean(
    data?.channel === 'desktop' ||
    data?.meta?.channel === 'desktop' ||
    data?.window ||
    data?.deliveredTo ||
    data?.activeWindow ||
    data?.windowObservation ||
    data?.observedNewWindows ||
    data?.tree ||
    DESKTOP_V7_BACKENDS.has(backend) ||
    meta.windowTitle ||
    meta.processName ||
    meta.nativeWindowHandle,
  );
  const hasDesktopArgs = Boolean(
    (tool && DESKTOP_ONLY_TOOLS.has(tool)) ||
    args?.nativeWindowHandle !== undefined ||
    args?.windowTitle !== undefined ||
    args?.processId !== undefined ||
    args?.x !== undefined,
  );
  if (hasDesktopData || hasDesktopArgs) return 'desktop';
  if (tool) return 'desktop';
  return undefined;
}

const GENERIC_ERROR_PREFIX_WORDS = new Set(['CDP', 'DOM', 'HTTP', 'HTTPS', 'JSON', 'RPC', 'URL', 'UI', 'UIA', 'API', 'MCP', 'IPC']);

export function parseLeadingJsonObject(rawText) {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trimStart();
  if (!trimmed.startsWith('{')) return null;
  try {
    const full = JSON.parse(trimmed);
    if (full && typeof full === 'object' && !Array.isArray(full)) return full;
  } catch {}
  const nlIdx = trimmed.indexOf('\n');
  if (nlIdx > 0) {
    const firstLine = trimmed.slice(0, nlIdx).trim();
    if (firstLine.endsWith('}')) {
      try {
        const parsedLine = JSON.parse(firstLine);
        if (parsedLine && typeof parsedLine === 'object' && !Array.isArray(parsedLine)) return parsedLine;
      } catch {}
    }
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          const slice = JSON.parse(trimmed.slice(0, i + 1));
          if (slice && typeof slice === 'object' && !Array.isArray(slice)) return slice;
        } catch {}
        return null;
      }
    }
  }
  return null;
}

function firstErrorLine(rawText) {
  const cleaned = String(rawText ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/^Error:\s*/i, '')
    .trim();
  if (!cleaned) return '';
  const withoutNotice = cleaned.split(/\n\s*\[Browser page text\b/i)[0] ?? cleaned;
  const line = (withoutNotice.split('\n').find(l => l.trim()) ?? '').trim();
  return line;
}

function extractErrorCodeFromText(rawText) {
  const line = firstErrorLine(rawText);
  if (!line) return '';
  const lead = /^([A-Z][A-Z0-9_]{2,60})\b/.exec(line)?.[1];
  if (lead && !GENERIC_ERROR_PREFIX_WORDS.has(lead)) return lead;
  const prefixed = /(?:^|:\s+)([A-Z][A-Z0-9_]{2,60})(?=\s*(?::|$))/.exec(line)?.[1];
  if (prefixed && !GENERIC_ERROR_PREFIX_WORDS.has(prefixed)) return prefixed;
  const withUnderscore = /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/.exec(line)?.[1];
  if (withUnderscore && withUnderscore.length <= 60) return withUnderscore;
  return '';
}

function sanitizeErrorSummary(rawText, maxLen = 220) {
  const line = firstErrorLine(rawText);
  if (!line) return '';
  const clean = anchorRedactor(
    line
      .replace(/[\x00-\x1f\x7f]+/g, ' ')
      .replace(POSIX_USER_PATH_RE, '<path>'),
  )
    .replace(POSIX_USER_PATH_RE, '<path>')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!clean) return '';
  return clean.length > maxLen ? headText(clean, maxLen - 1) + '…' : clean;
}

export function parseToolResultMetadata(result, args = null, tool = '') {
  if (!result || typeof result !== 'object') return {};
  const contentBlocks = resultContentBlocks(result);
  const textParts = contentBlocks.length > 0
    ? contentBlocks.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text)
    : (typeof result.text === 'string' ? [result.text] : []);
  const text = textParts[0] || '';
  const meta = {};
  if (result.isError) {
    const rawErr = String(result.error?.message || text || '');
    const code = extractErrorCodeFromText(rawErr);
    if (code) meta.errorCode = code;
    const summary = sanitizeErrorSummary(rawErr);
    if (summary) meta.error = summary;
  }
  let data = null;
  for (const partText of textParts) {
    data = parseLeadingJsonObject(partText);
    if (data) break;
  }
  if (!data) {
    const fallbackLane = inferToolLane({ args, tool, meta });
    if (fallbackLane) meta.lane = fallbackLane;
    return meta;
  }
  try {
    const v7 = data?.v7 ?? data?.meta?.v7;
    if (v7 && typeof v7 === 'object') meta.v7 = v7;
    else if (typeof v7 === 'string' && v7) meta.v7 = v7;
    if (typeof data?.verification === 'string') meta.verification = data.verification;
    else if (typeof data?.meta?.verification === 'string') meta.verification = data.meta.verification;
    const rawUrl = data?.tab?.url || data?.opened?.url || data?.meta?.tab?.url || data?.url;
    if (typeof rawUrl === 'string' && rawUrl) {
      try { meta.origin = new URL(rawUrl).origin; } catch {}
    }

    const tabTitle = data?.tab?.title || data?.meta?.tab?.title;
    const winTitle =
      data?.window?.name ||
      data?.window?.title ||
      data?.deliveredTo?.title ||
      data?.activeWindow?.name ||
      data?.activeWindow?.title ||
      data?.windowObservation?.title ||
      data?.observedNewWindows?.[0]?.name ||
      data?.observedNewWindows?.[0]?.title ||
      data?.meta?.window?.name ||
      data?.meta?.window?.title ||
      (!tabTitle && !data?.tab && !data?.meta?.tab ? data?.tree?.name : '');
    const processName = safeProcessName(
      data?.window?.processName ||
      data?.deliveredTo?.processName ||
      data?.activeWindow?.processName ||
      data?.windowObservation?.processName ||
      data?.observedNewWindows?.[0]?.processName ||
      data?.processName ||
      data?.meta?.window?.processName ||
      '',
    );
    const rawHandle =
      data?.window?.nativeWindowHandle ??
      data?.deliveredTo?.nativeWindowHandle ??
      data?.activeWindow?.nativeWindowHandle ??
      data?.windowObservation?.hwnd ??
      data?.windowObservation?.nativeWindowHandle ??
      data?.observedNewWindows?.[0]?.nativeWindowHandle ??
      data?.nativeWindowHandle;
    const handle = rawHandle !== undefined && rawHandle !== null && String(rawHandle).trim()
      ? String(rawHandle).trim().slice(0, 32)
      : '';
    const rawProcessId =
      data?.window?.processId ??
      data?.windowObservation?.processId ??
      data?.deliveredTo?.processId ??
      data?.activeWindow?.processId ??
      data?.observedNewWindows?.[0]?.processId ??
      data?.meta?.window?.processId;
    const processId = Number.isSafeInteger(Number(rawProcessId)) && Number(rawProcessId) > 0 ? Number(rawProcessId) : 0;
    const nativeWindowClass = safeWindowClass(
      data?.window?.className ||
      data?.window?.windowClass ||
      data?.deliveredTo?.className ||
      data?.deliveredTo?.windowClass ||
      data?.activeWindow?.className ||
      data?.activeWindow?.windowClass ||
      data?.windowObservation?.className ||
      data?.windowObservation?.windowClass ||
      data?.observedNewWindows?.[0]?.className ||
      data?.observedNewWindows?.[0]?.windowClass ||
      data?.meta?.window?.className ||
      data?.meta?.window?.windowClass ||
      '',
    );
    const windowClass = safeWindowClass(
      nativeWindowClass ||
      data?.traceMeta?.windowClass ||
      data?.traceMeta?.className ||
      data?.windowClass ||
      data?.className ||
      '',
    );
    const transientDialog = isTransientDialogClass(windowClass);

    const title = tabTitle || (transientDialog ? '' : (winTitle || data?.tree?.name));
    if (typeof title === 'string' && title) meta.pageTitle = title.slice(0, 120);
    if (typeof winTitle === 'string' && winTitle) meta.windowTitle = winTitle.slice(0, 120);
    if (processName) meta.processName = processName;
    if (processId) meta.processId = processId;
    if (handle) meta.nativeWindowHandle = handle;
    if (windowClass) meta.windowClass = windowClass;
    if (nativeWindowClass) meta.nativeWindowClass = nativeWindowClass;
    if (meta.windowTitle || meta.processName || meta.nativeWindowHandle || meta.windowClass) {
      meta.desktopWindow = {
        ...(meta.windowTitle ? { title: meta.windowTitle } : {}),
        ...(meta.processName ? { processName: meta.processName } : {}),
        ...(processId ? { processId } : {}),
        ...(meta.nativeWindowHandle ? { handle: meta.nativeWindowHandle } : {}),
        ...(meta.windowClass ? { windowClass: meta.windowClass } : {}),
        ...(nativeWindowClass ? { nativeWindowClass } : {}),
      };
    }

    const isLaunchAction = String(data?.action ?? '').trim().toLowerCase() === 'launch_app';
    const rawStructEl = data?.element && typeof data.element === 'object' && !Array.isArray(data.element) ? data.element : null;
    const structElId = rawStructEl
      ? String(rawStructEl.id ?? rawStructEl.elementId ?? '').trim()
      : '';
    const rawElPid = Number(rawStructEl?.processId ?? 0);
    const elPid = Number.isSafeInteger(rawElPid) && rawElPid > 0 ? rawElPid : 0;
    const elPidConflict = Boolean(elPid > 0 && processId > 0 && elPid !== processId);
    if (structElId) {
      meta.elementId = structElId.slice(0, 120);
      if (elPidConflict) {
        meta.elementPidConflict = true;
      } else {
        meta.elementStructured = true;
        if (elPid > 0) meta.elementProcessId = elPid;
        if (typeof rawStructEl.className === 'string' && rawStructEl.className.trim()) {
          meta.elementClassName = rawStructEl.className.trim().slice(0, 120);
        }
        if (typeof rawStructEl.automationId === 'string' && rawStructEl.automationId.trim()) {
          meta.elementAutomationId = rawStructEl.automationId.trim().slice(0, 120);
        }
        if (typeof rawStructEl.controlType === 'string' && rawStructEl.controlType.trim()) {
          meta.elementControlType = rawStructEl.controlType.trim().slice(0, 64);
        }
      }
    }
    const elName =
      data?.element?.name ||
      (!isLaunchAction && typeof data?.target === 'string' ? data.target : data?.target?.name) ||
      data?.control?.name;
    if (typeof elName === 'string' && elName) meta.elementName = elName.slice(0, 80);

    const viewport = extractViewportBounds(data) || extractViewportBounds(data?.meta);
    if (viewport) meta.viewport = viewport;
    const relBox =
      extractRelativeBox(data, viewport) ||
      extractRelativeBox(data?.element, viewport) ||
      extractRelativeBox(data?.target, viewport) ||
      extractRelativeBox(data?.control, viewport) ||
      extractRelativeBox(data?.meta, viewport) ||
      extractRelativeBox(data?.meta?.element, viewport);
    if (relBox) meta.targetBox = relBox;

    const pt = data?.clickPoint || data?.point || data?.meta?.clickPoint;
    if (pt && typeof pt === 'object' && Number.isFinite(Number(pt.x)) && Number.isFinite(Number(pt.y))) {
      meta.clickPoint = { x: Number(pt.x), y: Number(pt.y) };
    }

    const shot =
      data?.screenshot?.path ||
      data?.meta?.screenshot?.path ||
      data?.screenshotPath ||
      data?.meta?.screenshotPath ||
      data?.image?.path ||
      (typeof data?.image === 'string' ? data.image : '') ||
      data?.path ||
      data?.file;
    if (typeof shot === 'string' && /\.(?:png|jpe?g|webp)$/i.test(shot)) meta.screenshotPath = shot;

    if (typeof data?.changesSummary === 'string' && data.changesSummary) meta.changesSummary = data.changesSummary.slice(0, 200);
    if (data?.privacyCurtain === true || data?.meta?.privacyCurtain === true) meta.privacyCurtain = true;

    const rawPendingCommit = v7?.pendingCommit ?? data?.pendingCommit ?? data?.meta?.pendingCommit;
    if (rawPendingCommit && typeof rawPendingCommit === 'object' && !Array.isArray(rawPendingCommit)) {
      const pendingCount = Number.isSafeInteger(rawPendingCommit.count) && rawPendingCommit.count >= 0
        ? rawPendingCommit.count
        : (Number.isSafeInteger(rawPendingCommit.uncommittedCount) && rawPendingCommit.uncommittedCount >= 0
          ? rawPendingCommit.uncommittedCount
          : (rawPendingCommit.pending === true || rawPendingCommit.dirty === true ? 1 : 0));
      const dirtyTitle = safeAnchorTitle(
        rawPendingCommit.windowTitle || rawPendingCommit.title || rawPendingCommit.document || '',
        36,
      );
      meta.pendingCommit = {
        dirty: pendingCount > 0 || rawPendingCommit.dirty === true || rawPendingCommit.pending === true,
        count: pendingCount,
        ...(dirtyTitle ? { windowTitle: dirtyTitle } : {}),
      };
    } else if (rawPendingCommit === false || v7?.committed === true || data?.saved === true) {
      meta.pendingCommit = { dirty: false, count: 0 };
    }

    const shortTool = shortName(tool);
    const dl = extractDownloadsAndArtifacts(data, { tool: shortTool });
    if (dl.downloadVerified) meta.downloadVerified = true;
    if (dl.verifiedDownloads > 0) meta.verifiedDownloads = dl.verifiedDownloads;
    if (dl.verifiedArtifacts.length > 0) meta.verifiedArtifacts = dl.verifiedArtifacts;

    const isBrowserResult = Boolean(
      data?.channel === 'browser' ||
      data?.meta?.channel === 'browser' ||
      data?.tab ||
      data?.meta?.tab ||
      isBrowserCall(args),
    );

    // Record bounded handle inventory & truncation flag for list_windows so Working Anchor can clear closed handles.
    if (!result.isError && shortTool === 'list_windows' && Array.isArray(data.windows)) {
      const listTruncated = Boolean(
        data.truncated === true ||
        data.meta?.truncated === true ||
        data.windowListTruncated === true ||
        data.hasMore === true ||
        data.meta?.hasMore === true ||
        (typeof data.truncationReason === 'string' && data.truncationReason.trim()) ||
        (typeof data.hiddenDesktopError === 'string' && data.hiddenDesktopError.trim()) ||
        (Number.isSafeInteger(data.totalWindows) && data.totalWindows > data.windows.length),
      );
      const listedHandles = [];
      const seenHandles = new Set();
      for (const win of data.windows) {
        if (!win || typeof win !== 'object') continue;
        const hk = normalizeHandleKey(win.nativeWindowHandle ?? win.hwnd ?? win.handle);
        if (hk && !seenHandles.has(hk)) {
          seenHandles.add(hk);
          listedHandles.push(hk);
          if (listedHandles.length >= 256) break;
        }
      }
      meta.listedWindowHandles = listedHandles;
      meta.listedWindowCount = data.windows.length;
      if (listTruncated) meta.windowListTruncated = true;
    }

    // Record confirmed desktop window closure from close_window(closed:true) or windowClosed:true.
    const isCloseAction = shortTool === 'close_window' || String(data?.action ?? '').trim().toLowerCase() === 'close_window';
    const closedFlag = data?.closed === true || data?.meta?.closed === true;
    const windowClosedFlag = Boolean(
      data?.windowClosed === true ||
      data?.meta?.windowClosed === true ||
      data?.afterState?.windowClosed === true ||
      data?.transitionDiff?.windowClosed === true ||
      v7?.windowClosed === true,
    );
    if (
      !result.isError &&
      !isBrowserResult &&
      data?.closed !== false &&
      data?.windowClosed !== false &&
      data?.modalDialogDetected !== true &&
      (windowClosedFlag || (isCloseAction && closedFlag))
    ) {
      if (closedFlag) meta.closed = true;
      meta.windowClosed = true;
      if (!meta.nativeWindowHandle) {
        const argHandle = safeWindowHandle(args?.nativeWindowHandle ?? args?.hwnd);
        if (argHandle) meta.nativeWindowHandle = argHandle;
      }
      if (!meta.windowTitle && typeof args?.windowTitle === 'string' && args.windowTitle.trim()) {
        const closedTitle = safeAnchorTitle(args.windowTitle, 64);
        if (closedTitle) meta.closedWindowTitle = closedTitle;
      }
    }

    // Preserve owner handle, dialog closure kind/cancel hints, and artifact_saved evidence for dirty-window tracking.
    const rawDialogObj =
      (data?.osDialog && typeof data.osDialog === 'object' ? data.osDialog : null) ||
      (data?.meta?.osDialog && typeof data.meta.osDialog === 'object' ? data.meta.osDialog : null) ||
      (data?.nativeDialog && typeof data.nativeDialog === 'object' ? data.nativeDialog : null) ||
      (data?.meta?.nativeDialog && typeof data.meta.nativeDialog === 'object' ? data.meta.nativeDialog : null);
    const ownerHandle = safeWindowHandle(
      data?.ownerWindowHandle ??
      data?.ownerHwnd ??
      data?.parentWindowHandle ??
      rawDialogObj?.ownerWindowHandle ??
      rawDialogObj?.ownerHwnd ??
      rawDialogObj?.parentWindowHandle ??
      data?.window?.dialogMeta?.ownerHwnd ??
      data?.meta?.ownerWindowHandle,
    );
    if (ownerHandle) meta.ownerWindowHandle = ownerHandle;
    if (rawDialogObj && dl.osDialogClosed) {
      const modeLower = String(rawDialogObj.mode ?? '').trim().toLowerCase();
      const rawDlgKind = String(
        rawDialogObj.kind ||
        rawDialogObj.type ||
        (modeLower === 'save' ? 'file_save' : (modeLower === 'open' ? 'file_open' : '')),
      ).trim();
      if (DIALOG_KIND_RE.test(rawDlgKind) && rawDlgKind.toLowerCase() !== 'none') {
        meta.closedDialogKind = rawDlgKind;
      }
      const rawDlgTitle = safeAnchorTitle(rawDialogObj.title || rawDialogObj.name || '', 48);
      if (rawDlgTitle) meta.closedDialogTitle = rawDlgTitle;
      if (
        rawDialogObj.cancelled === true ||
        rawDialogObj.canceled === true ||
        String(rawDialogObj.disposition ?? '').trim().toLowerCase() === 'cancel'
      ) {
        meta.dialogCancelled = true;
      }
    }
    if (
      data?.cancelled === true ||
      data?.canceled === true ||
      String(data?.disposition ?? '').trim().toLowerCase() === 'cancel'
    ) {
      meta.dialogCancelled = true;
    }

    const okSubSteps = Array.isArray(data?.steps)
      ? data.steps.filter(s => s && typeof s === 'object' && s.ok !== false)
      : [];
    const batchCancelledDialog = shortTool === 'batch' && Array.isArray(args?.steps) &&
      args.steps.some(s => s && typeof s === 'object' && String(s.action ?? '').trim().toLowerCase() === 'bridge_wait_dialog' && s.arguments?.cancel === true);
    if (batchCancelledDialog) meta.dialogCancelled = true;
    const hasBatchSaveSubStep = okSubSteps.some(s =>
      Boolean(s.registeredArtifact || s.reverifiedArtifact) ||
      s.saved === true ||
      s.artifactSaved === true ||
      s.artifact_saved === true ||
      String(s.event || s.kind || s.outcome || '').trim().toLowerCase() === 'artifact_saved' ||
      (String(s.action ?? '').trim().toLowerCase() === 'bridge_wait_dialog' && /save/i.test(String(s.dialogKind || ''))),
    );
    const hasArtifactSavedSignal = Boolean(
      !result.isError &&
      !batchCancelledDialog && (
        data?.artifactSaved === true ||
        data?.artifact_saved === true ||
        data?.meta?.artifactSaved === true ||
        data?.meta?.artifact_saved === true ||
        v7?.artifactSaved === true ||
        String(data?.event || data?.kind || data?.outcome || v7?.event || v7?.outcome || '').trim().toLowerCase() === 'artifact_saved' ||
        Boolean(data?.registeredArtifact || data?.meta?.registeredArtifact || data?.reverifiedArtifact || data?.meta?.reverifiedArtifact) ||
        (Array.isArray(data?.registeredArtifacts) && data.registeredArtifacts.length > 0) ||
        hasBatchSaveSubStep
      ),
    );
    if (hasArtifactSavedSignal) {
      meta.artifactSaved = true;
    }

    const invisibleCount = Number(
      v7?.security?.sanitizedInvisibleCount ??
      data?.security?.sanitizedInvisibleCount ??
      data?.meta?.security?.sanitizedInvisibleCount ??
      data?.sanitizedInvisibleCount ??
      0,
    );
    if (Number.isFinite(invisibleCount) && invisibleCount > 0) {
      meta.sanitizedInvisibleCount = Math.trunc(invisibleCount);
    }

    if (dl.osDialogClosed) {
      meta.osDialogClosed = true;
    } else if (dl.osDialog) {
      meta.osDialog = dl.osDialog;
      if (dl.activeOsDialogs.length > 0) {
        meta.activeOsDialogs = dl.activeOsDialogs;
      }
      const metaHandleKey = normalizeHandleKey(meta.nativeWindowHandle);
      const dlgHandleKey = normalizeHandleKey(dl.osDialog.handle);
      const sameWindowOrUnknown = !metaHandleKey || !dlgHandleKey || metaHandleKey === dlgHandleKey;
      if (sameWindowOrUnknown && !meta.windowClass && isTransientDialogClass(dl.osDialog.className) && !tabTitle && meta.desktopWindow) {
        meta.windowClass = dl.osDialog.className;
        meta.desktopWindow.windowClass = dl.osDialog.className;
        delete meta.pageTitle;
      }
    }

    // Preserve #32770 filtering in extractActiveAppHint even on $artifact: bridge steps
    // where desktop metadata omits processName.
    if (transientDialog && !tabTitle && !meta.origin) {
      delete meta.pageTitle;
    }

    const rawContinuation = data?.batchContinuation ?? data?.meta?.batchContinuation ?? data?.v7?.batchContinuation;
    if (rawContinuation && typeof rawContinuation === 'object' && !Array.isArray(rawContinuation)) {
      const sanitizedContinuation = sanitizeBatchContinuation(rawContinuation);
      if (sanitizedContinuation) meta.batchContinuation = sanitizedContinuation;
    } else if (
      shortTool === 'batch' &&
      (result.isError || data?.ok === false) &&
      Array.isArray(data?.steps) &&
      Number.isSafeInteger(data?.planned) &&
      data.planned > 0
    ) {
      const doneCount = Number.isSafeInteger(data.completed) && data.completed >= 0
        ? data.completed
        : data.steps.filter(s => s && s.ok === true).length;
      const failedIdx = data.steps.findIndex(s => s && s.ok === false);
      const failedStepIndex = failedIdx >= 0 ? failedIdx : (doneCount < data.planned ? doneCount : null);
      const remainingCount = Math.max(0, data.planned - doneCount);
      const committedWriteIndices = [];
      for (let i = 0; i < data.steps.length; i++) {
        const st = data.steps[i];
        if (!st || st.ok !== true) continue;
        const act = shortName(st.action || st.tool || '');
        if (WORKING_ANCHOR_WRITE_TOOLS.has(act) || st.isSubmit === true || st.risky === true) {
          committedWriteIndices.push(i);
        }
      }
      const stopTag = typeof data.stopReason === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(data.stopReason)
        ? data.stopReason
        : 'error';
      const resumeHint = committedWriteIndices.length > 0
        ? `Batch stopped (${stopTag}); verify state read-only and skip committed writes before resuming.`
        : `Batch stopped (${stopTag}); verify state read-only before resuming remaining steps.`;
      const derivedContinuation = sanitizeBatchContinuation({
        completedSteps: doneCount,
        failedStepIndex,
        remainingCount,
        committedWriteIndices,
        doNotReplayIndices: committedWriteIndices,
        resumeHint,
      });
      if (derivedContinuation) meta.batchContinuation = derivedContinuation;
    }

    const lane = inferToolLane({ data, args, tool, meta });
    if (lane) meta.lane = lane;
  } catch {}
  return meta;
}

const callArguments=value=>{
  if(typeof value==='string')try{return JSON.parse(value);}catch{return {};}
  return value&&typeof value==='object'?value:{};
};
const shortName=name=>String(name??'').replace(/^(?:mcp__wincu__)?windows_computer_use_/,'');
const cleanText=text=>text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,'');
// Keep UTF-16 limits while moving a cut away from a surrogate pair boundary.
const high=code=>code>=0xD800&&code<=0xDBFF;
const low=code=>code>=0xDC00&&code<=0xDFFF;
const headText=(text,limit)=>{
  let end=Math.min(text.length,limit);
  if(end<text.length&&high(text.charCodeAt(end-1))&&low(text.charCodeAt(end)))end--;
  return text.slice(0,end);
};
const lastText=(text,limit)=>{
  let start=Math.max(0,text.length-limit);
  if(start>0&&low(text.charCodeAt(start))&&high(text.charCodeAt(start-1)))start++;
  return text.slice(start);
};
const tail=(text,limit)=>text.length>limit?'…'+lastText(text,limit-1):text;

// Plain-language names for what a call does, in the overlay's language. They
// come from the tool name and the shape of the call (page or window, which
// special element, how many batch steps) and never from values: no typed text,
// URLs, selectors or coordinates.
export function actionLabel(name,args={},locale='zh'){
  const tool=shortName(name),words=overlayStrings(locale);
  if(tool==='batch'){
    const steps=Array.isArray(args.steps)?args.steps:[];
    if(!steps.length){
      if(args.experience!==undefined)return words.experienceAction;
      if(args.recipe!==undefined)return words.recipeAction;
      if(args.testCase!==undefined)return words.workflowAction;
    }
    const kinds=[...new Set(steps.map(step=>{
      const stepArgs=callArguments(step?.arguments);
      const merged={...(args.browserTab!==undefined?{browserTab:args.browserTab}:{}),...stepArgs};
      if(merged.containerElementId===undefined&&typeof step?.containerElementId==='string'&&step.containerElementId.trim()){
        merged.containerElementId=step.containerElementId.trim();
      }
      if(merged.elementId===undefined&&step?.target&&typeof step.target==='object'&&!Array.isArray(step.target)){
        const tid=step.target.elementId??step.target.id;
        if(typeof tid==='string'&&tid.trim())merged.elementId=tid.trim();
      }
      return actionLabel(step?.action,merged,locale);
    }).filter(Boolean))];
    const n=steps.length,few=n%10>=2&&n%10<=4&&(n%100<12||n%100>14);
    const count=formatText(n===1?words.batchOne:few?words.batchFew:words.batch,n);
    if(!kinds.length)return count;
    const listed=kinds.slice(0,2).join(words.listSeparator);
    return formatText(words.batchKinds,count,kinds.length>2?formatText(words.batchMore,listed):listed);
  }
  if(tool==='set_value'){
    const id=String(args.elementId??'');
    if(/(?:^|:)new-tab$/.test(id))return words.newTab;
    if(/:address$/.test(id))return words.openAddress;
    if(/:connect$/.test(id))return words.connectBrowser;
    return words.fillIn;
  }
  const label=words.labels[tool];
  if(!label)return '';
  return label.length>1&&!isBrowserCall(args)?label[1]:label[0];
}

// DSH's stop button aborts a call with a plain object ({kind:'user'}), and its
// MCP client passes that object on as the error, so the agent would read
// "Error: [object Object]". Say what happened instead.
export function readableAbort(exec,result){
  if(!result?.isError||!exec.signal?.aborted||result.error?.message!=='[object Object]')return result;
  const message=exec.signal.reason?.kind==='user'
    ?'COMPUTER_USE_STOPPED_IN_DSH: Stopped with the DSH stop button. Do not retry in this turn; a new user turn or continue request can use the desktop again.'
    :'COMPUTER_USE_CANCELLED: DSH cancelled this call before completion.';
  return {...result,content:[{type:'text',text:'Error: '+message}],error:{...result.error,message}};
}

const BRIEF_MAX_CHARS=36;
function sanitizeBrief(raw){
  const text=cleanText(String(raw??'')).replace(/\s+/gu,' ').trim();
  if(!text)return '';
  return text.length>BRIEF_MAX_CHARS?headText(text,BRIEF_MAX_CHARS-1)+'…':text;
}
const newProgress=(startedAt=Date.now())=>({status:'waiting',step:0,tool:'',action:'',brief:'',reasoning:'',reply:'',steps:[],startedAt});
// One entry per model step: the actions it took and the text DSH showed for it.
function stepEntry(progress,step){
  let entry=progress.steps.at(-1);
  if(entry?.step===step)return entry;
  for(const old of progress.steps){old.reasoning=tail(old.reasoning,OLD_STEP_TEXT);old.reply=tail(old.reply,OLD_STEP_TEXT);}
  entry={step,actions:[],reasoning:'',reply:''};progress.steps.push(entry);
  if(progress.steps.length>MAX_STEPS)progress.steps.splice(0,progress.steps.length-MAX_STEPS);
  return entry;
}
function addAction(progress,label){
  const entry=stepEntry(progress,progress.step||1),action={label,state:'running'};
  entry.actions.push(action);if(entry.actions.length>MAX_ACTIONS)entry.actions.splice(0,entry.actions.length-MAX_ACTIONS);
  progress.action=label;return action;
}

// The host knows turn boundaries; the stdio worker only knows individual calls.
// Keep this lease outside the worker so tool-list reloads preserve the series.
// getLocale gives the DSH interface language; the overlay, its step names and
// its AI summary use it (#74). An idle publisher writes nothing, so the caller
// asks for a write with refresh() when the language changes or before a
// preview opens; otherwise the preview kept the language of the last series.
// The chat's task list shows DeepSeek's own plan, so with requirePlan the
// first computer-use call of a turn must carry one (the display-only plan
// argument). A call without it is answered at once and nothing runs; the
// model repeats it with a plan. The chat drops that refused call. requirePlan
// is read on every call, so the setting applies at once.
export const PLAN_REQUIRED="PLAN_REQUIRED: Nothing was done. The first Windows Computer Use call of each turn must include plan, the turn's 3–6 main tasks, short, in the user's language, and task, the 1-based plan task it serves. Repeat this call with plan and task.";
const hasPlan=args=>Array.isArray(args.plan)&&args.plan.some(item=>typeof item==='string'&&item.trim());
// Read-only environment probes such as list_windows may run concurrently with
// or ahead of the first planned action; allow them without a plan and defer
// PLAN_REQUIRED enforcement to the turn's first non-probe tool call.
const PLAN_PROBE_TOOLS=new Set(['list_windows']);
const PLAN_PROBE_EXPERIENCE_OPS=new Set(['list','read','get','recent']);
const PLAN_PROBE_RECIPE_OPS=new Set(['list','show','get','match','inspect']);
const PLAN_PROBE_TESTCASE_OPS=new Set(['list','show','get']);
function isPlanProbeCall(tool,args){
  if(PLAN_PROBE_TOOLS.has(tool))return true;
  if(tool!=='batch'||!args||typeof args!=='object')return false;
  const modes=['steps','testCase','experience','recipe'].filter(k=>args[k]!==undefined);
  if(modes.length===0||modes.includes('steps'))return false;
  // Exempt read-only list/show/get probes even if a model mistakenly combines multiple
  // read-only probe keys in one batch call, so it receives the direct INVALID_ARGUMENTS
  // guidance instead of burning an extra turn on PLAN_REQUIRED first.
  for(const mode of modes){
    if(mode==='experience'){
      if(!args.experience||typeof args.experience!=='object'||!PLAN_PROBE_EXPERIENCE_OPS.has(String(args.experience.operation??'').trim().toLowerCase()))return false;
    }else if(mode==='recipe'){
      if(!args.recipe||typeof args.recipe!=='object'||!PLAN_PROBE_RECIPE_OPS.has(String(args.recipe.op??'').trim().toLowerCase()))return false;
    }else if(mode==='testCase'){
      if(!args.testCase||typeof args.testCase!=='object'||!PLAN_PROBE_TESTCASE_OPS.has(String(args.testCase.operation??'').trim().toLowerCase()))return false;
    }else{
      return false;
    }
  }
  return true;
}
// Only proven single-tab operations can share a turn. The overlay classifier
// is deliberately more permissive (e.g. recipes can contain desktop steps).
const tabTools=new Set(['snapshot','accessibility_tree','find','element_info','click','double_click','invoke','focus','move','drag','set_value','scroll','keypress','type_text','wait_for','screenshot','close_window']);
const tabIdPattern=/^t[0-9a-z]+$/;
function hasEscapingNestedTarget(target){
  if(!target||typeof target!=='object'||Array.isArray(target))return false;
  return Boolean(target.browserTab!==undefined||target.elementId!==undefined||target.id!==undefined||target.nativeWindowHandle!==undefined||target.windowTitle!==undefined||target.processId!==undefined);
}
function browserClaim(tool,args,probe){
  if(!args||typeof args!=='object'||args.activate||args.desktop||args.nativeWindowHandle!=null||
    args.windowTitle!=null||args.processId!=null||args.scope==='desktop'||args.expectDialog!=null||args.saveTabAs!=null)return null;
  if(probe&&!args.browserTab&&!args.elementId&&!args.containerElementId&&!args.fromElementId&&!args.toElementId)return '';
  if(tool==='wait'&&args.activate!==true)return '';
  if(tool==='set_value'&&typeof args.elementId==='string'&&NEW_TAB.test(args.elementId)&&args.browserTab===undefined)return 'new';
  const key=args.browserTab
    ??ELEMENT_ID.exec(args.elementId)?.[1]
    ??ELEMENT_ID.exec(args.containerElementId)?.[1]
    ??ELEMENT_ID.exec(args.fromElementId)?.[1]
    ??ELEMENT_ID.exec(args.toElementId)?.[1];
  if(typeof key!=='string'||!tabIdPattern.test(key))return null;
  if(tool==='batch'){
    if(args.recipe||args.testCase||args.experience||args.parallel||!Array.isArray(args.steps)||!args.steps.length)return null;
    for(const step of args.steps){
      if(!step||typeof step!=='object'||step.saveTabAs||step.expectDialog||step.targetAlias||step.activate||step.desktop||
        step.nativeWindowHandle!=null||step.windowTitle!=null||step.processId!=null)return null;
      if(step.browserTab!==undefined&&step.browserTab!==key)return null;
      if(hasEscapingNestedTarget(step.target)||hasEscapingNestedTarget(step.find))return null;
      const sa=step.arguments??{};
      if(typeof sa!=='object'||Array.isArray(sa)||sa.saveTabAs||sa.steps||sa.targetAlias||sa.expectDialog)return null;
      if(hasEscapingNestedTarget(sa.target)||hasEscapingNestedTarget(sa.find))return null;
      if(step.action==='wait'){
        if(sa.activate||sa.browserTab||sa.elementId||step.elementId||step.browserTab)return null;
        continue;
      }
      if(step.action==='expect'){
        if(sa.browserTab||sa.elementId||step.elementId||step.browserTab)return null;
        continue;
      }
      if(step.action==='scroll_until'){
        if(sa.activate||sa.desktop||sa.nativeWindowHandle!=null||sa.windowTitle!=null||sa.processId!=null)return null;
        if(sa.browserTab!==undefined&&sa.browserTab!==key)return null;
        for(const id of [step.elementId,sa.elementId,step.containerElementId,sa.containerElementId]){
          if(id!=null&&(typeof id!=='string'||ELEMENT_ID.exec(id)?.[1]!==key))return null;
        }
        continue;
      }
      if(step.browserTab!==undefined)return null;
      for(const id of [step.elementId,step.containerElementId,step.fromElementId,step.toElementId]){
        if(id!=null&&(typeof id!=='string'||ELEMENT_ID.exec(id)?.[1]!==key))return null;
      }
      if(!tabTools.has(step.action)||browserClaim(step.action,{browserTab:key,...sa},false)!==key)return null;
    }
    return key;
  }
  if(!tabTools.has(tool)||DESKTOP_ONLY_TOOLS.has(tool))return null;
  if(hasEscapingNestedTarget(args.target))return null;
  const strictTabId=tool==='drag'||args.browserTab===undefined;
  for(const id of [args.elementId,args.containerElementId,args.fromElementId,args.toElementId]){
    if(id==null)continue;
    if(typeof id!=='string')return null;
    if(strictTabId){
      if(ELEMENT_ID.exec(id)?.[1]!==key)return null;
    }else if(!/^\d+$/.test(id)&&ELEMENT_ID.exec(id)?.[1]!==key){
      return null;
    }
  }
  return key;
}
function resultContentBlocks(result){
  if(Array.isArray(result?.content)&&result.content.length)return result.content;
  if(Array.isArray(result?.value?.content)&&result.value.content.length)return result.value.content;
  return [];
}
function collectTrustedOpenedTabIds(parsed){
  const ids=[];
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return ids;
  const push=id=>{if(typeof id==='string'&&tabIdPattern.test(id)&&!ids.includes(id))ids.push(id);};
  const visit=obj=>{
    if(!obj||typeof obj!=='object'||Array.isArray(obj))return;
    push(obj.opened?.id);
    if(Array.isArray(obj.openedTabs)){
      for(const item of obj.openedTabs)push(typeof item==='string'?item:item?.id);
    }
  };
  visit(parsed);
  if(Array.isArray(parsed.steps)){
    for(const step of parsed.steps){
      visit(step);
      visit(step?.result);
      visit(step?.after);
    }
  }
  return ids;
}
export const PLAN_NUDGE_TEXT='Note: include plan and task once on your next Windows Computer Use call.';
export const REDUNDANT_PLAN_ANCHOR_TAG='plan=recorded(keep original steps, omit plan, pass task only)';
const isHealthTool=name=>/^(?:mcp__wincu__)?windows_computer_use_health$/.test(String(name??''));
const isTodoWriteTool=name=>/(?:^|__)(?:todo_write|todowrite)$/i.test(String(name??''));
function normalizePlanItems(raw){
  if(!Array.isArray(raw))return [];
  const out=[];
  for(const item of raw){
    if(typeof item!=='string')continue;
    const compact=item.trim().replace(/\s+/gu,' ');
    if(compact)out.push(compact);
  }
  return out;
}
function extractTodoPlan(args){
  if(!args||typeof args!=='object')return [];
  const rawList=Array.isArray(args.todos)?args.todos:(Array.isArray(args.items)?args.items:null);
  if(!rawList)return [];
  const tasks=[];
  for(const item of rawList){
    let text='';
    if(typeof item==='string'){
      text=item.trim();
    }else if(item&&typeof item==='object'){
      const candidate=item.content??item.text??item.title??item.task??item.label??'';
      if(typeof candidate==='string')text=candidate.trim();
    }
    if(!text)continue;
    const compact=text.replace(/\s+/gu,' ');
    tasks.push(compact.length>80?headText(compact,79)+'…':compact);
    if(tasks.length>=6)break;
  }
  return tasks;
}
// Stopping DSH's control of the desktop (Esc or the user's stop key)
// stops the DeepSeek turn as well, as DSH's own stop button does: the turn's
// agent is cancelled and its queued messages stay. The server records each
// such stop in stateFile (stoppedAt), so a stop between two calls, while the
// model is still thinking, ends the turn too.
const STOPPED_BY_USER=/COMPUTER_USE_STOPPED_BY_USER/;
const stoppedByUser=result=>STOPPED_BY_USER.test(result?.error?.message??'')||resultContentBlocks(result).some(part=>typeof part?.text==='string'&&STOPPED_BY_USER.test(part.text));
export function installActivity(ctx,file,{idleMs=ACTIVITY_IDLE_MS,lingerMs=PROGRESS_LINGER_MS,getSettings=()=>({}),getLocale=systemLocale,summaryOptions={},requirePlan=false,stateFile,stateIntervalMs=150,onKeepAwakeChange}={}){
  let owner,lingering,closed=false,needsPublish=true,lastKeepAwake=false;
  // Browser turns retain separate progress and reservations while the one
  // shared MCP dispatcher and stop indicator switch at call boundaries only.
  const turns=new Map();
  const queued=new Set();
  const turnFor=(id,turn)=>{const item=turns.get(id);return item?.turn===turn?item:undefined;};
  const removeTurn=item=>{
    if(turns.get(item.id)!==item)return;
    turns.delete(item.id);
    if(owner===item){
      owner=turns.values().next().value;
      if(!owner)stopStateWatch();
    }
  };
  const turnTimelines=new Map();
  const sessionContinuity=new Map();
  const knownDialogHandles=new Map();
  const sessionStates=new Map();
  const resolveSessionKey=(sessionId)=>{
    if(typeof sessionId==='string'&&sessionId.trim())return sessionId.trim();
    if(sessionId===undefined&&owner?.id)return owner.id;
    return '';
  };
  const getOrCreateSessionState=(sessionId)=>{
    const key=resolveSessionKey(sessionId);
    if(!key)return null;
    let entry=sessionStates.get(key);
    if(!entry){
      entry={compactionEpoch:0,batchContinuation:null};
      sessionStates.set(key,entry);
      while(sessionStates.size>MAX_PLANNED)sessionStates.delete(sessionStates.keys().next().value);
    }
    return entry;
  };
  const bumpSessionCompactionEpoch=(sessionId,delta=1)=>{
    const key=resolveSessionKey(sessionId);
    if(!key)return 0;
    const entry=getOrCreateSessionState(key);
    const step=Number.isSafeInteger(delta)&&delta>0?delta:1;
    entry.compactionEpoch+=step;
    if(!closed&&resolveSessionKey(owner?.id)===key)publish();
    return entry.compactionEpoch;
  };
  const syncSessionCompactionEpoch=(sessionId,epoch)=>{
    const key=resolveSessionKey(sessionId);
    if(!key)return 0;
    const target=Number.isSafeInteger(epoch)&&epoch>=0?epoch:0;
    const entry=getOrCreateSessionState(key);
    if(target>entry.compactionEpoch){
      entry.compactionEpoch=target;
      if(!closed&&resolveSessionKey(owner?.id)===key)publish();
    }
    return entry.compactionEpoch;
  };
  const setSessionBatchContinuation=(sessionId,rawMeta,{publishIfActive=true}={})=>{
    const key=resolveSessionKey(sessionId);
    if(!key)return null;
    const sanitized=rawMeta===null||rawMeta===undefined?null:sanitizeBatchContinuation(rawMeta);
    const entry=getOrCreateSessionState(key);
    entry.batchContinuation=sanitized;
    if(publishIfActive&&!closed&&resolveSessionKey(owner?.id)===key)publish();
    return sanitized?structuredClone(sanitized):null;
  };
  const rememberSessionContinuity=(tl)=>{
    if(!tl||!tl.sessionId||!Array.isArray(tl.steps)||tl.steps.length===0)return;
    const summary=summarizeTimelineContinuity(tl);
    if(!summary)return;
    sessionContinuity.delete(tl.sessionId);
    sessionContinuity.set(tl.sessionId,summary);
    while(sessionContinuity.size>MAX_TIMELINES)sessionContinuity.delete(sessionContinuity.keys().next().value);
  };
  const rememberDialogHandle=(handle,windowClass)=>{
    const key=normalizeHandleKey(handle);
    const cls=safeWindowClass(windowClass);
    if(!key||!isTransientDialogClass(cls))return;
    knownDialogHandles.delete(key);
    knownDialogHandles.set(key,cls);
    while(knownDialogHandles.size>64)knownDialogHandles.delete(knownDialogHandles.keys().next().value);
  };
  const ensureTimeline=(sessionId,turn,startedAt=Date.now())=>{
    const key=`${sessionId}:${turn}`;
    let tl=turnTimelines.get(key);
    if(!tl){
      let priorContext=sessionContinuity.get(sessionId)??null;
      for(const existing of turnTimelines.values()){
        if(existing.sessionId===sessionId&&existing.turn!==turn&&existing.steps.length>0){
          const snap=summarizeTimelineContinuity(existing);
          if(snap)priorContext=snap;
        }
      }
      tl={sessionId,turn,startedAt,endedAt:null,status:'running',steps:[],totalSteps:0,droppedStepsCount:0,...(priorContext?{priorContext}:{})};
      turnTimelines.set(key,tl);
      while(turnTimelines.size>MAX_TIMELINES)turnTimelines.delete(turnTimelines.keys().next().value);
    }
    return tl;
  };
  const syncKeepAwake=next=>{
    const flag=Boolean(next);
    if(flag===lastKeepAwake)return;
    lastKeepAwake=flag;
    if(typeof onKeepAwakeChange==='function'){
      try{onKeepAwakeChange(flag);}catch{}
    }
  };
  const stopTurn=(target,agent)=>{
    const phase=agent?.phase;
    if(closed||!target||turns.get(target.id)!==target||target.stopped||target.ended||agent?.session?.id!==target.id||
      phase?.kind!=='running'||phase.turn!==target.turn)return;
    target.stopped=true;
    if(typeof agent.cancel!=='function')return;
    const warn=error=>{
      try{ctx.logger?.warn?.('dsh-computer-use-win: could not stop the turn: %s',error?.message??error);}catch{}
    };
    try{Promise.resolve(agent.cancel({kind:'user'},{keepInbox:true})).catch(warn);}catch(error){warn(error);}
  };
  const readStop=()=>{
    if(!stateFile)return null;
    try{
      const {stoppedAt,stopEventSeriesKey}=JSON.parse(readFileSync(stateFile,'utf8'));
      return Number.isFinite(stoppedAt)?{at:stoppedAt,key:stopEventSeriesKey}:null;
    }catch{return null;}
  };
  let seenStoppedAt=readStop()?.at??0;
  // A physical stop applies to every already-running browser turn. A normal
  // DSH turn/end only retires the matching conversation.
  const stopActiveTurns=at=>{
    for(const job of queued)if(job.startedAt<=at)job.cancelled=true;
    for(const item of [...turns.values()])if(item.startedAt<=at)stopTurn(item,item.agent);
  };
  const consumeStop=target=>{
    const stop=readStop();
    if(!stop||stop.at<=seenStoppedAt)return;
    seenStoppedAt=stop.at;
    const stopped=target?.key===stop.key?target:[...turns.values()].find(item=>item.key===stop.key);
    if(stopped&&stop.at>=stopped.startedAt)stopActiveTurns(stop.at);
  };
  let stateWatcher=null,statePollTimer=null;
  const stateDir=stateFile?path.dirname(stateFile):'';
  const stateBaseLower=stateFile?path.basename(stateFile).toLowerCase():'';
  const stopStateWatch=()=>{
    if(stateWatcher){
      try{stateWatcher.close();}catch{}
      stateWatcher=null;
    }
    if(statePollTimer){
      clearInterval(statePollTimer);
      statePollTimer=null;
    }
  };
  const startStateWatch=()=>{
    if(!stateFile||closed||!owner||stateWatcher||statePollTimer)return;
    let watching=false;
    try{
      const watcher=watch(stateDir,{persistent:false},(_eventType,filename)=>{
        if(closed||!owner)return;
        if(!filename||path.basename(String(filename)).toLowerCase()===stateBaseLower){
          consumeStop(owner);
        }
      });
      watcher.on('error',()=>{
        if(stateWatcher!==watcher)return;
        try{watcher.close();}catch{}
        stateWatcher=null;
        if(!closed&&owner&&!statePollTimer){
          const fallbackMs=Math.max(50,Number(stateIntervalMs)||150);
          statePollTimer=setInterval(()=>{
            if(closed||!owner){stopStateWatch();return;}
            consumeStop(owner);
          },fallbackMs);
          statePollTimer.unref();
        }
      });
      if(typeof watcher.unref==='function')watcher.unref();
      stateWatcher=watcher;
      watching=true;
    }catch{}
    const baseInterval=Math.max(20,Number(stateIntervalMs)||150);
    // Idle turns keep zero watchers/timers; while an owner is active, fs.watch
    // handles updates immediately and this low-frequency timer acts only as a safety net.
    const pollMs=watching?Math.max(baseInterval*8,1000):baseInterval;
    statePollTimer=setInterval(()=>{
      if(closed||!owner){stopStateWatch();return;}
      consumeStop(owner);
    },pollMs);
    statePollTimer.unref();
  };
  // The turn of each session whose plan has been given.
  const planned=new Map();
  const todoPlans=new Map();
  const turnPlanStates=new Map();
  const planKeyOf=(sessionId,turn)=>`${sessionId}:${turn}`;
  const isPlanRequired=()=>Boolean(typeof requirePlan==='function'?requirePlan():requirePlan);
  const getOrCreatePlanState=(sessionId,turn)=>{
    const key=planKeyOf(sessionId,turn);
    let state=turnPlanStates.get(key);
    if(!state){
      state={desktopPlan:false,planItems:[],activeTask:0,redundantPlanSeen:false,redundantPlanDelivered:false,needsPlanNudge:false,planNudgeSent:false};
      turnPlanStates.set(key,state);
      while(turnPlanStates.size>MAX_PLANNED)turnPlanStates.delete(turnPlanStates.keys().next().value);
    }
    return state;
  };
  const syncTimelinePlanFlag=(sessionId,turn,redundantPlanSeen)=>{
    const tl=turnTimelines.get(planKeyOf(sessionId,turn));
    if(!tl)return;
    if(redundantPlanSeen)tl.redundantPlanSeen=true;
    else delete tl.redundantPlanSeen;
  };
  const markPlanned=(sessionId,turn)=>{
    planned.set(sessionId,turn);
    while(planned.size>MAX_PLANNED)planned.delete(planned.keys().next().value);
    const state=turnPlanStates.get(planKeyOf(sessionId,turn));
    if(state)state.needsPlanNudge=false;
  };
  const recordPlanForTurn=(sessionId,turn,rawPlan,desktop=false)=>{
    const items=normalizePlanItems(rawPlan);
    if(desktop&&items.length>8)items.length=8;
    if(!items.length)return false;
    markPlanned(sessionId,turn);
    const state=getOrCreatePlanState(sessionId,turn);
    // Todo/health can seed the overlay until the first actual task card.
    // After that, only append tasks without renumbering any existing step.
    const prior=state.planItems;
    const append=desktop&&items.length>prior.length&&prior.every((item,i)=>item===items[i]);
    state.redundantPlanSeen=state.desktopPlan&&!append;
    state.redundantPlanDelivered=false;
    if(!state.redundantPlanSeen){
      if(!state.desktopPlan)state.activeTask=0;
      state.planItems=items;
      state.desktopPlan=desktop;
    }
    syncTimelinePlanFlag(sessionId,turn,state.redundantPlanSeen);
    return true;
  };
  const notePlanlessCallForTurn=(sessionId,turn)=>{
    const state=turnPlanStates.get(planKeyOf(sessionId,turn));
    if(!state)return;
    if(state.redundantPlanSeen&&state.redundantPlanDelivered){
      state.redundantPlanSeen=false;
      state.redundantPlanDelivered=false;
      syncTimelinePlanFlag(sessionId,turn,false);
    }
  };
  const resolveProgressBrief=(sessionId,turn,args,actionName='',actionArgs={})=>{
    const state=sessionId&&turn!==undefined?turnPlanStates.get(planKeyOf(sessionId,turn)):null;
    const planItems=Array.isArray(state?.planItems)&&state.planItems.length?state.planItems:[];
    if(planItems.length){
      const rawTask=args?.task;
      if(Number.isInteger(rawTask)&&rawTask>=1&&rawTask<=planItems.length){
        state.activeTask=rawTask;
      }else if(!(Number.isInteger(state.activeTask)&&state.activeTask>=1&&state.activeTask<=planItems.length)){
        state.activeTask=1;
      }
      const chosen=sanitizeBrief(planItems[state.activeTask-1]);
      if(chosen)return {kind:'plan',text:chosen};
    }
    if(actionName){
      const label=actionLabel(actionName,actionArgs,locale())||shortName(actionName);
      const chosen=sanitizeBrief(label);
      if(chosen)return {kind:'action',name:actionName,args:actionArgs,text:chosen};
    }
    return null;
  };
  const applyProgressBrief=(target,briefInfo)=>{
    if(!target||!briefInfo?.text)return;
    target.briefSource={...briefInfo,step:target.progress.step||0,at:Date.now()};
    target.progress.brief=briefInfo.text;
  };
  const clearStaleActionBrief=(target,{force=false}={})=>{
    if(!target?.progress)return;
    if(force||target.briefSource?.kind==='action'){
      target.briefSource=undefined;
      target.progress.brief='';
    }
  };
  const isBackgroundFirstOrQuiet=(tool,args={},settings={})=>{
    if(settings?.desktopTarget==='hyperv')return true;
    if(args&&typeof args==='object'&&args.desktop==='background')return true;
    if(args&&typeof args==='object'&&args.dispatch==='foreground'&&!isBrowserCall(args))return false;
    if(isQuietCall(tool,args))return true;
    if(!args||args.activate===true)return false;
    if(BACKGROUND_FIRST.has(tool)){
      if(args.elementId===undefined||args.elementId===null)return false;
      if(tool==='type_text'&&(((args.method??'auto')!=='auto'&&args.method!=='background')||args.focusMode==='main'))return false;
      if(tool==='set_value'&&args.commit&&args.commit!=='none')return false;
      return true;
    }
    return false;
  };
  const syncBriefLocale=(target,currentLocale)=>{
    if(!target?.briefSource||target.briefSource.kind!=='action')return;
    const label=actionLabel(target.briefSource.name,target.briefSource.args,currentLocale)||shortName(target.briefSource.name);
    const chosen=sanitizeBrief(label);
    if(chosen)target.progress.brief=chosen;
  };
  const flagPlanProbeNudge=(sessionId,turn)=>{
    if(!isPlanRequired()||planned.get(sessionId)===turn)return;
    const state=getOrCreatePlanState(sessionId,turn);
    if(!state.planNudgeSent)state.needsPlanNudge=true;
  };
  const resolvePlanStateEntry=(sessionId,turn)=>{
    if(!sessionId)return {state:null,turn:undefined};
    const effectiveTurn=turn!==undefined&&turn!==null&&turn!==''?turn:(owner?.id===sessionId?owner.turn:undefined);
    if(effectiveTurn===undefined)return {state:null,turn:undefined};
    return {state:turnPlanStates.get(planKeyOf(sessionId,effectiveTurn))??null,turn:effectiveTurn};
  };
  let timer,wakeAt;
  const locale=()=>overlayLocale(getLocale());
  // A turn's text that arrived before its first computer-use call (usually the
  // model deciding to use the browser). Kept in memory only, per running turn,
  // and shown only if that turn starts using the computer.
  const early=new Map();
  // The start of each step's reply, in memory only. While a reply streams the
  // file keeps its last characters so the overlay follows the end; when the
  // turn finishes, a final reply longer than that is shown from its start.
  const replyStarts=new WeakMap();
  const summaries=createProgressSummarizer(ctx,{...summaryOptions,getSettings,getLocale:locale,onChange:()=>{if(!closed)publish();}});
  const expireIdle=()=>{
    for(const item of turns.values()){
      if(!item.pending&&!item.otherPending&&Date.now()-item.lastActive>=idleMs)removeTurn(item);
    }
  };
  let lastPublishWarning=0;
  const schedule=()=>{
    const next=closed?Infinity:owner||needsPublish?Date.now()+1000:lingering?.until??Infinity;
    if(timer&&Number.isFinite(next)&&wakeAt<=next)return;
    clearTimeout(timer);timer=undefined;
    if(!Number.isFinite(next))return;
    wakeAt=next;
    timer=setTimeout(()=>{timer=undefined;publish();},Math.max(0,next-Date.now()));
    timer.unref();
  };
  const markDirty=()=>{needsPublish=true;schedule();};
  const publish=()=>{try{
    needsPublish=true;expireIdle();
    if(lingering&&(owner||Date.now()>=lingering.until))lingering=undefined;
    if(owner&&owner.pending===0&&!owner.otherPending&&owner.progress.status==='waiting'&&owner.briefSource?.kind==='action'&&Date.now()-(owner.briefSource.at??owner.lastActive)>=1000){
      clearStaleActionBrief(owner);
    }
    const shown=owner??lingering?.owner;
    const currentLocale=locale();
    syncBriefLocale(shown,currentLocale);
    const keepAwake=!closed&&Boolean(owner&&shouldPreventSleep(getSettings()));
    syncKeepAwake(keepAwake);
    summaries.update(shown);
    // Only the overlay reads this text. While it is off the text stays in
    // memory, so turning it on mid-turn still shows the whole turn.
    const laneMode=owner?deriveLaneMode({desktop:Boolean(owner.desktop),laneMode:owner.laneMode}):null;
    if(shown?.progress){
      shown.progress.laneMode=deriveLaneMode({desktop:Boolean(shown.desktop),laneMode:shown.laneMode});
    }
    const ownerSessionKey=owner?resolveSessionKey(owner.id):'';
    const ownerSessionState=ownerSessionKey?sessionStates.get(ownerSessionKey):null;
    const compactionEpoch=ownerSessionState?.compactionEpoch??0;
    const batchContinuation=ownerSessionState?.batchContinuation??null;
    atomicJson(file,{active:!!owner,sessionId:owner?.id??null,turn:owner?.turn??null,indicator:!!owner?.desktop,laneMode,compactionEpoch,
      ...(batchContinuation?{batchContinuation}:{}),
      expiresAt:owner?Date.now()+5000:0,locale:currentLocale,
      ...(keepAwake?{keepAwake:true}:{}),
      ...(shown&&getSettings().progressOverlayEnabled!==false?{progress:shown.progress}:{}),...(!owner&&lingering?{lingerUntil:lingering.until}:{})});
    needsPublish=false;
  }catch(error){
    needsPublish=true;
    // Display diagnostics must never turn an already completed action into a
    // failed tool result or prevent pending counters from being released.
    if (!closed && Date.now()-lastPublishWarning>10000) {lastPublishWarning=Date.now();try{ctx.logger.warn?.('Progress display unavailable: %s', error.message);}catch{}}
  }finally{schedule();}
  };
  publish();
  const startOwner=(session,turn)=>{
    const seed=early.get(session.id);early.delete(session.id);
    const progress=newProgress(seed?.turn===turn?seed.startedAt:Date.now());
    if(seed?.turn===turn&&seed.step){
      progress.step=seed.step;const entry=stepEntry(progress,seed.step);
      entry.reasoning=progress.reasoning=seed.reasoning;entry.reply=progress.reply=seed.reply;
      if(seed.reasoning){progress.intent=headText(seed.reasoning,INTENT_TEXT);progress.intentStep=seed.step;}
    }
    return progress;
  };
  ctx.on('tools/execute',async(exec,next)=>{
    const session=exec.agent?.session;
    const turn=exec.agent?.phase?.kind==='running'?exec.agent.phase.turn:undefined;
    if(!isDesktopTool(exec.name)){
      const nonDesktopArgs=callArguments(exec.arguments);
      if(session&&turn!==undefined&&isTodoWriteTool(exec.name)&&planned.get(session.id)!==turn){
        const todoPlan=extractTodoPlan(nonDesktopArgs);
        if(todoPlan.length>0){
          recordPlanForTurn(session.id,turn,todoPlan);
          todoPlans.set(session.id,{turn,plan:todoPlan});
          while(todoPlans.size>MAX_PLANNED)todoPlans.delete(todoPlans.keys().next().value);
        }
      }
      const healthProbe=isHealthTool(exec.name);
      if(session&&turn!==undefined&&healthProbe){
        notePlanlessCallForTurn(session.id,turn);
      }
      const noteHealthProbeResult=result=>{
        if(session&&turn!==undefined&&healthProbe&&!result?.isError){
          flagPlanProbeNudge(session.id,turn);
        }
        return result;
      };
      // Another DSH tool inside a computer-use turn gets a line in the step
      // history when it has a plain-language name; nothing else changes.
      const label=owner&&session?.id===owner.id&&turn===owner.turn?actionLabel(exec.name,nonDesktopArgs,locale()):'';
      if(!label)return noteHealthProbeResult(await next());
      const current=owner,progress=current.progress,action=addAction(progress,label);
      // An unrelated tool's task number must not advance the desktop card.
      const taskArgs=turnPlanStates.get(planKeyOf(session.id,turn))?.desktopPlan?null:nonDesktopArgs;
      applyProgressBrief(current,resolveProgressBrief(session.id,turn,taskArgs,exec.name,nonDesktopArgs));
      current.otherPending=(current.otherPending??0)+1;
      progress.status='acting';markDirty();if(getSettings().progressOverlayEnabled!==false)publish();
      try{const result=await next();action.state=result?.isError?'error':'done';return noteHealthProbeResult(result);}
      catch(error){action.state='error';throw error;}
      finally{current.otherPending=Math.max(0,(current.otherPending??1)-1);current.lastActive=Date.now();if(owner===current&&current.pending===0&&current.otherPending===0&&progress.action===label){progress.status='waiting';progress.action='';clearStaleActionBrief(current);}if(owner===current&&getSettings().progressOverlayEnabled!==false)publish();markDirty();}
    }
    if(exec.signal?.aborted)return readableAbort(exec,await next());
    if(session&&turn!==undefined){
      const args=callArguments(exec.arguments),tool=shortName(exec.name);
      const hasValidPlan=hasPlan(args);
      const isPlanProbe=isPlanProbeCall(tool,args);
      expireIdle();
      const claim=browserClaim(tool,args,isPlanProbe);
      const conflict=()=>{
        for(const item of turns.values()){
          if(item.id===session.id&&item.turn===turn)continue;
          if(item.id===session.id&&(item.ended||(!item.pending&&!item.otherPending)))continue;
          if(item.id===session.id||item.exclusive||claim===null||item.tabs.has(claim))return item;
        }
        return null;
      };
      let busy=conflict();
      const foreignTurn=()=>[...turns.values()].some(item=>item.id!==session.id);
      if(tool==='wait'&&args?.activate!==true&&foreignTurn()){
        const rawMs=Number(args?.milliseconds??args?.ms??500);
        const waitMs=Number.isFinite(rawMs)?Math.max(1,Math.min(30000,Math.trunc(rawMs))):500;
        const startedAt=performance.now();
        const deadline=startedAt+waitMs;
        for(;;){
          if(exec.signal?.aborted)return readableAbort(exec,{isError:true,content:[{type:'text',text:'Error: COMPUTER_USE_CANCELLED'}],error:{message:'COMPUTER_USE_CANCELLED'}});
          expireIdle();
          if(!foreignTurn()||performance.now()>=deadline)break;
          await new Promise(resolve=>setTimeout(resolve,Math.min(100,Math.max(1,deadline-performance.now()))));
        }
        expireIdle();
        const stillBusy=foreignTurn();
        const waitedMs=Math.max(0,Math.round(performance.now()-startedAt));
        const content=[{
          type:'text',
          text:JSON.stringify({
            ok:true,
            action:'wait',
            waitedMs,
            desktopBusy:stillBusy,
            hint:stillBusy
              ?'Another conversation is still using the desktop. Call wait again or ask the user whether to stop it; do not inspect processes, temp files, or plugin source code.'
              :'Desktop is now available; retry your Windows Computer Use call.',
          }),
        }];
        return {value:{content},content};
      }
      if(isPlanRequired()&&!hasValidPlan&&planned.get(session.id)!==turn&&!isPlanProbe){
        return {isError:true,content:[{type:'text',text:'Error: '+PLAN_REQUIRED}],error:{message:PLAN_REQUIRED}};
      }
      // Do not replace the active series while an RPC (especially a batch)
      // is in flight. Re-check ownership after each yield, including new-tab.
      if(!busy&&owner&&owner.id!==session.id&&owner.pending){
        const job={id:session.id,turn,startedAt:Date.now()},deadline=performance.now()+15000;
        queued.add(job);
        try{
          do{
            await new Promise(resolve=>setTimeout(resolve,25));
            if(!closed&&stateFile)consumeStop(owner);
            if(closed||job.cancelled||exec.signal?.aborted||exec.agent.phase?.kind!=='running'||exec.agent.phase.turn!==turn)
              throw Error('COMPUTER_USE_CANCELLED: queued call cancelled');
            expireIdle();
            busy=conflict();
          }while(!busy&&owner&&owner.id!==session.id&&owner.pending&&performance.now()<deadline);
        }finally{queued.delete(job);}
      }
      if(!busy&&owner&&((owner.id!==session.id&&owner.pending)||(!turns.has(session.id)&&turns.size>=MAX_TIMELINES)))busy=owner;
      if(busy){
        if(claim&&busy.tabs.has(claim))throw Error('COMPUTER_USE_BUSY: Another conversation is using this tab. Use a separate new-tab or wait until the current turn finishes.');
        const idleLeftSec=Math.max(1,Math.ceil(Math.max(0,idleMs-(Date.now()-busy.lastActive))/1000));
        const activeRunning=busy.pending>0||(busy.otherPending??0)>0;
        const suggestMs=activeRunning?4000:Math.min(5000,Math.max(2000,idleLeftSec*1000));
        const stateText=activeRunning
          ?'currently running an action'
          :`finishing its turn; auto-releases on completion or within ~${idleLeftSec}s`;
        throw Error(`COMPUTER_USE_BUSY: Another conversation is using the desktop (${stateText}). Call wait({ milliseconds: ${suggestMs} }) and retry once it finishes, or ask the user whether to stop it. Do not inspect processes, temp files, or plugin source code.`);
      }
      if(hasValidPlan)recordPlanForTurn(session.id,turn,args.plan,true);
      else notePlanlessCallForTurn(session.id,turn);
      if(stateFile)consumeStop(owner);
      if(!turnFor(session.id,turn)&&[...turns.values()].some(item=>item.stopped))throw Error('COMPUTER_USE_CANCELLED: stop in progress');
      const current=turnFor(session.id,turn)??{
        id:session.id,session,turn,key:JSON.stringify([session.id,turn]),agent:exec.agent,tabs:new Set(),
        startedAt:Date.now(),pending:0,lastActive:Date.now(),desktop:false,laneMode:'quiet_background',progress:startOwner(session,turn)};
      if(current.stopped||current.ended){
        return {
          isError:true,
          content:[{type:'text',text:'Error: COMPUTER_USE_CANCELLED: turn stopped'}],
          error:{message:'COMPUTER_USE_CANCELLED: turn stopped'},
        };
      }
      if(claim===null)current.exclusive=true;
      else if(claim&&claim!=='new')current.tabs.add(claim);
      turns.set(session.id,current);
      owner=current;
      lingering=undefined;
      startStateWatch();
      current.agent=exec.agent;
      // Browser-lane and background-first calls run without seizing the user's
      // screen: keep the series/turn, clear desktop takeover when switching back
      // to browser-lane work, and only flip indicator=true on true foreground calls.
      const currentSettings=getSettings();
      const browserLaneCall=isBrowserLaneCall(tool,args);
      const explicitBackgroundDesktop=args?.desktop==='background'||currentSettings?.desktopTarget==='hyperv';
      if(browserLaneCall){
        current.desktop=false;
        current.laneMode='quiet_browser';
      }else if(explicitBackgroundDesktop){
        current.desktop=false;
        current.laneMode='quiet_background';
      }else if(!isBackgroundFirstOrQuiet(tool,args,currentSettings)){
        current.desktop=true;
        current.laneMode='foreground_desktop';
      }else if(current.desktop){
        current.laneMode='foreground_desktop';
      }else{
        const neutralTool=tool==='wait'||tool==='list_windows';
        current.laneMode=(neutralTool&&current.laneMode==='quiet_browser')?'quiet_browser':'quiet_background';
      }
      current.progress.laneMode=current.laneMode;
      const label=actionLabel(tool,args,locale())||tool;
      const action=addAction(current.progress,label);
      applyProgressBrief(current,resolveProgressBrief(session.id,turn,args,tool,args));
      const callStartedAt=Date.now();
      const timeline=ensureTimeline(session.id,turn,current.startedAt);
      const activePlanState=turnPlanStates.get(planKeyOf(session.id,turn));
      if(activePlanState?.redundantPlanSeen)timeline.redundantPlanSeen=true;
      else delete timeline.redundantPlanSeen;
      timeline.totalSteps+=1;
      const prevNonWaitStep=tool==='wait'?[...timeline.steps].reverse().find(s=>s&&s.tool!=='wait'):null;
      const inferredLane=tool==='wait'&&!current.desktop&&prevNonWaitStep?.lane==='browser'
        ? 'browser'
        : (inferToolLane({args,tool})||'desktop');
      const timelineStep={
        index:timeline.totalSteps,
        tool,
        label,
        args:describeArgs(args),
        ...(isSaveShortcutArgs(tool,args)?{isSaveShortcut:true}:{}),
        ...(isSaveAsShortcutArgs(tool,args)?{isSaveAsShortcut:true}:{}),
        ...(isEscapeKeyArgs(tool,args)?{isEscapeKey:true}:{}),
        lane:inferredLane,
        startedAt:callStartedAt,
        durationMs:0,
        ok:null
      };
      if(timeline.steps.length<MAX_TIMELINE_STEPS)timeline.steps.push(timelineStep);
      else timeline.droppedStepsCount+=1;
      current.pending++;current.progress.status='acting';current.progress.tool=tool;publish();
      try{
        if(needsPublish&&turns.size>1)throw Error('COMPUTER_USE_BUSY: Cannot switch active browser conversation safely.');
        const result=readableAbort(exec,await next());
        if(result?.isError&&stoppedByUser(result)&&owner===current){
          stopActiveTurns(Date.now());
          const stop=readStop();
          if(stop?.key===current.key)seenStoppedAt=Math.max(seenStoppedAt,stop.at);
        }
        if(!result?.isError){
          const parsedBody=parseLeadingJsonObject(resultContentBlocks(result)[0]?.text??'');
          if(claim==='new'){
            const opened=parsedBody?.opened?.id;
            if(typeof opened==='string'&&tabIdPattern.test(opened))current.tabs.add(opened);
            else current.exclusive=true;
          }
          for(const spawnedId of collectTrustedOpenedTabIds(parsedBody)){
            const ownedElsewhere=[...turns.values()].some(other=>other!==current&&other.tabs.has(spawnedId));
            if(!ownedElsewhere)current.tabs.add(spawnedId);
          }
        }
        const meta=parseToolResultMetadata(result,args,tool);
        if(meta.osDialog?.handle&&meta.osDialog?.className)rememberDialogHandle(meta.osDialog.handle,meta.osDialog.className);
        if(Array.isArray(meta.activeOsDialogs)){
          for(const dlg of meta.activeOsDialogs){
            if(dlg?.handle&&dlg?.className)rememberDialogHandle(dlg.handle,dlg.className);
          }
        }
        if(meta.nativeWindowHandle&&meta.windowClass)rememberDialogHandle(meta.nativeWindowHandle,meta.windowClass);
        const targetHandleKey=normalizeHandleKey(meta.nativeWindowHandle??args?.nativeWindowHandle);
        if(!meta.windowClass&&targetHandleKey&&knownDialogHandles.has(targetHandleKey)){
          const knownClass=knownDialogHandles.get(targetHandleKey);
          meta.windowClass=knownClass;
          if(meta.desktopWindow)meta.desktopWindow.windowClass=knownClass;
          else meta.desktopWindow={handle:String(meta.nativeWindowHandle??args?.nativeWindowHandle),windowClass:knownClass};
          if(!meta.origin)delete meta.pageTitle;
        }
        timelineStep.durationMs=Math.max(0,Date.now()-callStartedAt);
        timelineStep.ok=!result?.isError;
        if(tool==='wait'&&inferredLane==='browser'&&meta.lane==='desktop')meta.lane='browser';
        if(!current.desktop&&meta.lane==='browser'&&current.laneMode!=='quiet_browser'){
          current.laneMode='quiet_browser';
          current.progress.laneMode='quiet_browser';
        }
        if(meta.batchContinuation){
          setSessionBatchContinuation(session.id,meta.batchContinuation,{publishIfActive:false});
        }else if(tool==='batch'&&!result?.isError&&!meta.errorCode&&sessionStates.has(session.id)){
          setSessionBatchContinuation(session.id,null,{publishIfActive:false});
        }
        Object.assign(timelineStep,meta);
        action.state=result?.isError?'error':'done';current.progress.lastAction={tool,status:result?.isError?'error':'returned',...(meta.v7!==undefined?{v7:meta.v7}:{})};
        if(!result?.isError&&!hasValidPlan&&isPlanProbe){
          flagPlanProbeNudge(session.id,turn);
        }
        return result;}
      catch(error){
        timelineStep.durationMs=Math.max(0,Date.now()-callStartedAt);
        timelineStep.ok=false;
        timelineStep.errorCode=extractErrorCodeFromText(error?.message)||'ERROR';
        const errSummary=sanitizeErrorSummary(error?.message);
        if(errSummary)timelineStep.error=errSummary;
        action.state='error';current.progress.lastAction={tool,status:'error'};throw error;}
      finally{current.pending--;current.lastActive=Date.now();if(current.ended&&!current.pending){removeTurn(current);publish();}else if(owner===current&&current.pending===0&&!current.otherPending){current.progress.status='waiting';current.progress.tool='';current.progress.action='';if(action.state==='error'||(current.briefSource?.kind==='action'&&current.briefSource.step!==(current.progress.step||0)))clearStaleActionBrief(current);}if(owner===current)publish();}
    }
    return readableAbort(exec,await next());
  },{global:true});
  ctx.on('session/event',(session,event)=>{
    const turn=event.data?.turn;
    if(session?.id&&(event.type==='context/compacted'||event.type==='session/compacted')){
      bumpSessionCompactionEpoch(session.id,1);
      return;
    }
    if(event.type==='turn/end'){
      for(const job of queued)if(job.id===session.id&&job.turn===turn)job.cancelled=true;
      early.delete(session.id);
      if(planned.get(session.id)===turn)planned.delete(session.id);
      if(todoPlans.get(session.id)?.turn===turn)todoPlans.delete(session.id);
      if(turn!==undefined){
        turnPlanStates.delete(planKeyOf(session.id,turn));
        const endedTl=turnTimelines.get(`${session.id}:${turn}`);
        if(endedTl)delete endedTl.redundantPlanSeen;
      }
      const ended=turnFor(session.id,turn);
      if(ended){
        const kind=event.data.reason?.kind,progress=ended.progress;
        progress.status=kind==='aborted'?'stopped':kind==='error'?'failed':'done';
        progress.endedAt=Date.now();progress.tool='';progress.action='';clearStaleActionBrief(ended,{force:true});
        const tl=turnTimelines.get(`${session.id}:${turn}`);
        if(tl){tl.status=progress.status;tl.endedAt=progress.endedAt;rememberSessionContinuity(tl);}
        const last=progress.steps.at(-1),start=last&&replyStarts.get(last);
        if(start&&start.length>CURRENT_TEXT){last.reply=headText(start.text,CURRENT_TEXT-1)+'…';if(progress.step===last.step)progress.reply=last.reply;}
        ended.ended=true;
        if(!ended.pending)removeTurn(ended);
        if(!owner&&lingerMs>0)lingering={owner:ended,until:Date.now()+lingerMs};
        publish();
      }
      return;
    }
    const step=Number.isSafeInteger(event.data?.step)?event.data.step:undefined;
    if(event.type==='step/start')stepStarted(session.id,turn,step);
    // Older hosts recorded streamed text as assistant/chunk session events.
    const chunk=event.type==='assistant/chunk'?event.data.chunk:undefined;
    if(chunk)acceptText(session.id,turn,step,chunk);
  },{global:true});
  // DSH streams the model's output as agent/assistant-stream frames: a start
  // frame names the turn and step of one model attempt, its chunk frames carry
  // the text, and an abandoned attempt is retried from the start.
  const attempts=new Map(),retried=new Set();
  ctx.on('agent/assistant-stream',({agent,frame}={})=>{
    const sessionId=agent?.session?.id;
    if(!sessionId||!frame)return;
    if(frame.type==='start'){
      if(!Number.isSafeInteger(frame.turn))return;
      const key=JSON.stringify([sessionId,frame.turn,frame.step]);
      attempts.set(frame.attemptId,{sessionId,turn:frame.turn,step:Number.isSafeInteger(frame.step)?frame.step:undefined,key});
      while(attempts.size>32)attempts.delete(attempts.keys().next().value);
      if(retried.delete(key))clearStepText(sessionId,frame.turn,frame.step);
      stepStarted(sessionId,frame.turn,frame.step);
      return;
    }
    const attempt=attempts.get(frame.attemptId);
    if(!attempt)return;
    if(frame.type==='end'){
      attempts.delete(frame.attemptId);
      if(frame.outcome?.kind==='abandoned'){retried.add(attempt.key);while(retried.size>32)retried.delete(retried.values().next().value);}
      return;
    }
    if(frame.type==='chunk')acceptText(sessionId,attempt.turn,attempt.step,frame.chunk);
  },{global:true});
  function stepStarted(sessionId,turn,step){
    const owner=turnFor(sessionId,turn);
    if(turn===undefined)return;
    if(owner){
      const progress=owner.progress;
      if(step===undefined||step===progress.step&&progress.steps.at(-1)?.step===step)return;
      progress.step=step;stepEntry(progress,step);
      const prevBrief=progress.brief;
      progress.reasoning='';progress.reply='';progress.status='waiting';clearStaleActionBrief(owner);
      if(prevBrief!==progress.brief&&getSettings().progressOverlayEnabled!==false)publish();
      else markDirty();
      return;
    }
    const seed=early.get(sessionId);
    if(seed?.turn===turn&&seed.step===step)return;
    early.set(sessionId,{turn,step:step??0,reasoning:'',reply:'',startedAt:seed?.turn===turn?seed.startedAt:Date.now()});
    while(early.size>8)early.delete(early.keys().next().value);
  }
  function clearStepText(sessionId,turn,step){
    const owner=turnFor(sessionId,turn);
    if(owner){
      const entry=owner.progress.steps.find(item=>item.step===step);
      if(entry){entry.reasoning='';entry.reply='';replyStarts.delete(entry);}
      if(owner.progress.step===step){owner.progress.reasoning='';owner.progress.reply='';}
      markDirty();
    } else {const seed=early.get(sessionId);if(seed?.turn===turn&&seed.step===step){seed.reasoning='';seed.reply='';}}
  }
  // Only text already emitted by the host is displayed; never synthesize
  // reasoning or copy tool arguments, user prompts or another session.
  function acceptText(sessionId,turn,step,chunk){
    const owner=turnFor(sessionId,turn);
    const field=chunk?.type==='reasoning-delta'?'reasoning':chunk?.type==='text-delta'?'reply':null;
    const text=field&&typeof chunk.text==='string'?cleanText(chunk.text):'';
    if(!text||turn===undefined)return;
    if(!owner){
      const seed=early.get(sessionId);
      if(seed?.turn===turn&&(step===undefined||seed.step===step))seed[field]=lastText(seed[field]+text,CURRENT_TEXT);
      return;
    }
    const progress=owner.progress;
    const prevStatus=progress.status;
    const prevBrief=progress.brief;
    owner.lastActive=Date.now();
    // The turn's first reasoning usually restates the task; the summary needs it.
    if(field==='reasoning'){
      const at=step??progress.step;
      if(progress.intentStep===undefined)progress.intentStep=at;
      if(progress.intentStep===at&&(progress.intent??'').length<INTENT_TEXT)progress.intent=headText((progress.intent??'')+text,INTENT_TEXT);
    }
    if(step!==undefined&&step!==progress.step){progress.step=step;progress.reasoning='';progress.reply='';clearStaleActionBrief(owner);}
    if(owner.pending===0&&!owner.otherPending)clearStaleActionBrief(owner);
    const entry=stepEntry(progress,progress.step||1);
    const prev = progress[field];
    const next = lastText(prev + text, CURRENT_TEXT);
    progress[field] = next;
    entry[field] = entry[field] === prev ? next : lastText(entry[field] + text, CURRENT_TEXT);
    if(field==='reply'){
      const start=replyStarts.get(entry)??{text:'',length:0};
      if(start.text.length<CURRENT_TEXT)start.text=headText(start.text+text,CURRENT_TEXT);
      start.length+=text.length;replyStarts.set(entry,start);
    }
    progress.status=field==='reasoning'?'thinking':'replying';
    if((prevBrief!==progress.brief||prevStatus!==progress.status)&&getSettings().progressOverlayEnabled!==false)publish();
    else markDirty();
  }
  const close=()=>{
    if(closed)return;
    closed=true;
    clearTimeout(timer);timer=undefined;
    stopStateWatch();
    summaries.close();
    turns.clear();owner=undefined;lingering=undefined;
    early.clear();planned.clear();todoPlans.clear();turnPlanStates.clear();attempts.clear();retried.clear();turnTimelines.clear();sessionContinuity.clear();knownDialogHandles.clear();sessionStates.clear();
    syncKeepAwake(false);
    publish();
  };
  ctx.effect(()=>close);
  return {
    refresh(){if(!closed)try{publish();}catch(error){ctx.logger.error(error);}},
    close,
    getTurnTimeline(sessionId,turn){
      if(sessionId!==undefined&&turn!==undefined&&turn!==null&&turn!==''){
        const tl=turnTimelines.get(`${sessionId}:${turn}`);
        return tl?structuredClone(tl):null;
      }
      const list=[...turnTimelines.values()];
      const filtered=sessionId?list.filter(item=>item.sessionId===sessionId):list;
      const latest=filtered.at(-1);
      return latest?structuredClone(latest):null;
    },
    listTurnTimelines(sessionId){
      const list=[...turnTimelines.values()];
      const filtered=sessionId?list.filter(item=>item.sessionId===sessionId):list;
      return filtered.map(item=>structuredClone(item));
    },
    getPlanState(sessionId,turn){
      const {state,turn:effectiveTurn}=resolvePlanStateEntry(sessionId,turn);
      const isPlanned=effectiveTurn!==undefined&&planned.get(sessionId)===effectiveTurn;
      if(!state)return {planned:isPlanned,redundantPlanSeen:false,needsPlanNudge:false};
      return {
        planned:isPlanned,
        redundantPlanSeen:Boolean(state.redundantPlanSeen),
        needsPlanNudge:Boolean(state.needsPlanNudge&&isPlanRequired()&&!isPlanned&&!state.planNudgeSent),
      };
    },
    consumePlanStepContext(sessionId,turn){
      const {state,turn:effectiveTurn}=resolvePlanStateEntry(sessionId,turn);
      if(!state)return {redundantPlanSeen:false,needsPlanNudge:false};
      const isPlanned=effectiveTurn!==undefined&&planned.get(sessionId)===effectiveTurn;
      let needsPlanNudge=false;
      if(state.needsPlanNudge){
        if(isPlanRequired()&&!isPlanned&&!state.planNudgeSent){
          needsPlanNudge=true;
          state.planNudgeSent=true;
        }
        state.needsPlanNudge=false;
      }
      const redundantPlanSeen=Boolean(state.redundantPlanSeen);
      if(redundantPlanSeen)state.redundantPlanDelivered=true;
      return {redundantPlanSeen,needsPlanNudge};
    },
    confirmPlanStepDelivered(sessionId,turn,{planNudge=false,redundantPlan=false}={}){
      const {state}=resolvePlanStateEntry(sessionId,turn);
      if(!state)return false;
      let updated=false;
      if(planNudge){
        if(!state.planNudgeSent||state.needsPlanNudge)updated=true;
        state.planNudgeSent=true;
        state.needsPlanNudge=false;
      }
      if(redundantPlan){
        if(!state.redundantPlanDelivered)updated=true;
        state.redundantPlanDelivered=true;
      }
      return updated;
    },
    getCompactionEpoch(sessionId){
      const key=resolveSessionKey(sessionId);
      return key?(sessionStates.get(key)?.compactionEpoch??0):0;
    },
    bumpCompactionEpoch(sessionId,delta=1){
      return bumpSessionCompactionEpoch(sessionId,delta);
    },
    syncCompactionEpoch(sessionId,epoch){
      return syncSessionCompactionEpoch(sessionId,epoch);
    },
    setBatchContinuation(sessionId,meta){
      return setSessionBatchContinuation(sessionId,meta);
    },
    getBatchContinuation(sessionId){
      const key=resolveSessionKey(sessionId);
      const bc=key?(sessionStates.get(key)?.batchContinuation??null):null;
      return bc?structuredClone(bc):null;
    },
    clearBatchContinuation(sessionId){
      return setSessionBatchContinuation(sessionId,null);
    },
    getSessionState(sessionId){
      const key=resolveSessionKey(sessionId);
      const entry=key?sessionStates.get(key):null;
      return {
        sessionId:key||null,
        compactionEpoch:entry?.compactionEpoch??0,
        batchContinuation:entry?.batchContinuation?structuredClone(entry.batchContinuation):null,
      };
    }
  };
}

const WORKING_ANCHOR_WRITE_TOOLS = new Set([
  'click',
  'double_click',
  'type_text',
  'set_value',
  'keypress',
  'invoke',
  'drag',
  'launch_app',
  'close_window',
  'move_window',
]);
const WORKING_ANCHOR_NAV_ELEMENT_RE = /(?:^|:)(?:address|new-tab|connect)$/;
const WORKING_ANCHOR_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{2,60}$/;
export const WORKING_ANCHOR_HANDOFF_STATES = new Set([
  'awaiting_human',
  'paused_by_user',
  'resuming_verify',
  'privacy_curtain',
]);
function safeAnchorOrigin(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `${parsed.protocol}//${parsed.host}`;
    }
  } catch {}
  return '';
}

function safeAnchorTitle(raw, maxLen = 48) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  let text = raw
    .normalize('NFC')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\?[^\s]*/g, '')
    .replace(/#[^\s]*/g, '')
    .replace(POSIX_USER_PATH_RE, '<path>')
    .replace(/\{\{/g, '{ {')
    .replace(/\}\}/g, '} }')
    .replace(/<{3,}/g, '[[')
    .replace(/>{3,}/g, ']]');
  text = anchorRedactor(text).replace(POSIX_USER_PATH_RE, '<path>').replace(/\s+/gu, ' ').trim();
  if (!text || text === '<redacted diagnostic entry>') return '';
  if (text.length <= maxLen) return text;
  return maxLen > 3 ? headText(text, maxLen - 3) + '...' : headText(text, maxLen);
}

function formatDesktopWinLabel(rawWin, maxLen = 36) {
  if (!rawWin || typeof rawWin !== 'object') return '';
  const proc = safeProcessName(rawWin.processName || rawWin.app || '');
  const title = safeAnchorTitle(rawWin.title || rawWin.name || '', maxLen);
  if (proc && title) {
    const procStem = proc.replace(/\.exe$/i, '').toLowerCase();
    const combined = procStem && title.toLowerCase().includes(procStem) ? title : `${proc}:${title}`;
    return safeAnchorTitle(combined, maxLen);
  }
  return title || proc;
}

function formatArtifactAnchor(artifact, maxNameLen = 36) {
  if (!artifact || typeof artifact !== 'object') return '';
  const id = safeArtifactId(artifact.id ?? artifact.artifactId ?? artifact.ref);
  const name = safeMetadataBasename(artifact.basename ?? artifact.fileName ?? artifact.name ?? artifact.verifiedPath, maxNameLen);
  if (!id && !name) return '';
  const riskTag = artifact.executableRisk === true ? '!exec' : '';
  if (id && name) return `${id}:${JSON.stringify(name)}${riskTag}`;
  if (id) return `${id}${riskTag}`;
  return `${JSON.stringify(name)}${riskTag}`;
}

function formatOsDialogAnchor(dialog, includeTitle = true, maxTitleLen = 24) {
  if (!dialog || typeof dialog !== 'object') return '';
  const rawKind = String(dialog.kind || dialog.type || 'os_dialog').trim();
  const kind = DIALOG_KIND_RE.test(rawKind) ? rawKind : 'os_dialog';
  if (!includeTitle) return kind;
  const title = safeAnchorTitle(dialog.title || dialog.name || '', maxTitleLen);
  return title ? `${kind}:${JSON.stringify(title)}` : kind;
}

function extractStepDesktopWindow(step) {
  if (!step || typeof step !== 'object') return null;
  const winObj = step.desktopWindow && typeof step.desktopWindow === 'object' ? step.desktopWindow : null;
  const windowClass = safeWindowClass(
    step.windowClass ||
    winObj?.windowClass ||
    step.window?.className ||
    step.window?.windowClass ||
    step.deliveredTo?.className ||
    step.deliveredTo?.windowClass ||
    '',
  );
  const rawTitle =
    winObj?.title ||
    step.windowTitle ||
    step.window?.name ||
    step.window?.title ||
    step.deliveredTo?.title ||
    step.activeWindow?.name ||
    step.activeWindow?.title ||
    (step.lane === 'desktop' ? (step.pageTitle || step.title) : '');
  const rawProc =
    winObj?.processName ||
    step.processName ||
    step.window?.processName ||
    step.deliveredTo?.processName ||
    step.activeWindow?.processName ||
    '';
  const handle = safeWindowHandle(
    winObj?.handle ??
    winObj?.nativeWindowHandle ??
    winObj?.hwnd ??
    step.nativeWindowHandle ??
    step.hwnd ??
    step.window?.nativeWindowHandle ??
    step.window?.hwnd ??
    step.deliveredTo?.nativeWindowHandle ??
    step.deliveredTo?.hwnd ??
    step.activeWindow?.nativeWindowHandle ??
    step.activeWindow?.hwnd ??
    step.windowObservation?.hwnd ??
    step.windowObservation?.nativeWindowHandle ??
    step.args?.nativeWindowHandle,
  );
  const title = safeAnchorTitle(rawTitle || '', 64);
  const processName = safeProcessName(rawProc || '');
  if (!title && !processName) return null;
  return {
    title,
    processName,
    ...(handle ? { handle } : {}),
    ...(windowClass ? { windowClass } : {}),
  };
}

function normalizeDesktopWinObject(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = safeAnchorTitle(raw.title || raw.name || '', 64);
  const processName = safeProcessName(raw.processName || raw.app || '');
  const handle = safeWindowHandle(raw.handle ?? raw.nativeWindowHandle ?? raw.hwnd);
  const windowClass = safeWindowClass(raw.windowClass || raw.className || '');
  if (!title && !processName) return null;
  return {
    title,
    processName,
    ...(handle ? { handle } : {}),
    ...(windowClass ? { windowClass } : {}),
  };
}

function normalizeComparableTitle(raw) {
  return String(raw ?? '').replace(/\*/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function isSameDesktopWindowIdentity(prevWin, nextWin) {
  if (!prevWin || !nextWin) return false;
  const prevHk = normalizeHandleKey(prevWin.handle);
  const nextHk = normalizeHandleKey(nextWin.handle);
  if (prevHk && nextHk) return prevHk === nextHk;
  if (prevWin.processName && nextWin.processName && prevWin.processName.toLowerCase() !== nextWin.processName.toLowerCase()) {
    return false;
  }
  const prevTitle = normalizeComparableTitle(prevWin.title);
  const nextTitle = normalizeComparableTitle(nextWin.title);
  if (prevTitle && nextTitle) return prevTitle === nextTitle;
  return Boolean(prevWin.processName && nextWin.processName && prevWin.processName.toLowerCase() === nextWin.processName.toLowerCase());
}

function isExplicitBrowserStep(step) {
  if (!step || typeof step !== 'object') return false;
  if (step.lane === 'browser' || step.channel === 'browser') return true;
  if (step.origin || step.url || step.tab || step.browserTab || isBrowserCall(step.args)) return true;
  return false;
}

function extractCompleteWindowListCheck(step, tool) {
  if (tool !== 'list_windows' || step.ok === false) return null;
  const isTruncated = Boolean(
    step.windowListTruncated === true ||
    step.truncated === true ||
    step.meta?.truncated === true ||
    step.result?.truncated === true ||
    step.hasMore === true ||
    step.meta?.hasMore === true ||
    (typeof step.truncationReason === 'string' && step.truncationReason.trim()) ||
    (typeof step.hiddenDesktopError === 'string' && step.hiddenDesktopError.trim()) ||
    (Number.isSafeInteger(step.totalWindows) && Array.isArray(step.windows) && step.totalWindows > step.windows.length),
  );
  if (isTruncated) return null;

  const liveHandles = new Set();
  if (Array.isArray(step.listedWindowHandles)) {
    for (const h of step.listedWindowHandles) {
      const hk = normalizeHandleKey(h);
      if (hk) liveHandles.add(hk);
    }
    const windowCount = Number.isSafeInteger(step.listedWindowCount)
      ? step.listedWindowCount
      : step.listedWindowHandles.length;
    return { liveHandles, windowCount };
  }

  const rawWindows = Array.isArray(step.windows)
    ? step.windows
    : (Array.isArray(step.result?.windows) ? step.result.windows : null);
  if (!rawWindows) return null;
  for (const win of rawWindows) {
    if (!win || typeof win !== 'object') continue;
    const hk = normalizeHandleKey(win.nativeWindowHandle ?? win.hwnd ?? win.handle);
    if (hk) liveHandles.add(hk);
  }
  return { liveHandles, windowCount: rawWindows.length };
}

function extractDesktopWindowCloseInfo(step, tool) {
  if (!step || typeof step !== 'object' || step.ok === false) return null;
  if (isExplicitBrowserStep(step)) return null;
  const isCloseTool = tool === 'close_window' || String(step.action ?? '').trim().toLowerCase() === 'close_window';
  const closedOk = isCloseTool && (step.closed === true || step.meta?.closed === true);
  const windowClosed = Boolean(
    step.windowClosed === true ||
    step.meta?.windowClosed === true ||
    step.afterState?.windowClosed === true ||
    step.transitionDiff?.windowClosed === true ||
    step.v7?.windowClosed === true,
  );
  if (!closedOk && !windowClosed) return null;

  const handle = normalizeHandleKey(
    step.nativeWindowHandle ??
    step.hwnd ??
    step.desktopWindow?.handle ??
    step.desktopWindow?.nativeWindowHandle ??
    step.desktopWindow?.hwnd ??
    step.window?.nativeWindowHandle ??
    step.window?.hwnd ??
    step.deliveredTo?.nativeWindowHandle ??
    step.deliveredTo?.hwnd ??
    step.args?.nativeWindowHandle ??
    step.args?.hwnd,
  );
  const argWindowTitle = typeof step.args?.windowTitle === 'string' && !/^<\d+ chars>$/.test(step.args.windowTitle)
    ? step.args.windowTitle
    : '';
  const title = safeAnchorTitle(
    step.closedWindowTitle ||
    step.windowTitle ||
    step.desktopWindow?.title ||
    step.window?.name ||
    step.window?.title ||
    step.deliveredTo?.title ||
    argWindowTitle,
    64,
  );
  const processName = safeProcessName(
    step.processName ||
    step.desktopWindow?.processName ||
    step.window?.processName ||
    step.deliveredTo?.processName ||
    '',
  );
  const windowClass = safeWindowClass(
    step.windowClass ||
    step.desktopWindow?.windowClass ||
    step.window?.className ||
    step.deliveredTo?.className ||
    '',
  );
  return { handle, title, processName, windowClass };
}

function matchesDesktopWindowClose(anchorWin, closeInfo) {
  if (!anchorWin || !closeInfo) return false;
  const anchorHk = normalizeHandleKey(anchorWin.handle);
  const closedHk = closeInfo.handle;
  if (anchorHk && closedHk) return anchorHk === closedHk;
  if (isTransientDialogClass(closeInfo.windowClass) && !isTransientDialogClass(anchorWin.windowClass)) {
    return false;
  }
  if (closeInfo.processName && anchorWin.processName && closeInfo.processName.toLowerCase() !== anchorWin.processName.toLowerCase()) {
    return false;
  }
  const anchorTitle = normalizeComparableTitle(anchorWin.title);
  const closedTitle = normalizeComparableTitle(closeInfo.title);
  if (anchorTitle && closedTitle && !anchorTitle.includes(closedTitle) && !closedTitle.includes(anchorTitle)) {
    return false;
  }
  return true;
}

function isWindowAbsentFromCompleteList(win, listCheck) {
  if (!win || !listCheck) return false;
  const hk = normalizeHandleKey(win.handle);
  if (hk) return !listCheck.liveHandles.has(hk);
  return listCheck.windowCount === 0;
}

function resolveActiveDesktopWindow(steps, inheritedDesktopWin = null) {
  const initWin = normalizeDesktopWinObject(inheritedDesktopWin);
  let activeWin = initWin && !isTransientDialogClass(initWin.windowClass) ? initWin : null;
  let fallbackWin = initWin && isTransientDialogClass(initWin.windowClass) ? initWin : null;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;
    const tool = shortName(step.tool || step.name || '');

    const listCheck = extractCompleteWindowListCheck(step, tool);
    if (listCheck) {
      if (isWindowAbsentFromCompleteList(activeWin, listCheck)) activeWin = null;
      if (isWindowAbsentFromCompleteList(fallbackWin, listCheck)) fallbackWin = null;
      continue;
    }

    const closeInfo = extractDesktopWindowCloseInfo(step, tool);
    if (closeInfo) {
      if (matchesDesktopWindowClose(activeWin, closeInfo)) activeWin = null;
      if (matchesDesktopWindowClose(fallbackWin, closeInfo)) fallbackWin = null;
      continue;
    }

    const win = extractStepDesktopWindow(step);
    if (!win) continue;
    if (!isTransientDialogClass(win.windowClass)) {
      if (!win.handle && activeWin?.handle && isSameDesktopWindowIdentity(activeWin, win)) {
        activeWin = { ...win, handle: activeWin.handle };
      } else {
        activeWin = win;
      }
      fallbackWin = null;
    } else {
      if (!win.handle && fallbackWin?.handle && isSameDesktopWindowIdentity(fallbackWin, win)) {
        fallbackWin = { ...win, handle: fallbackWin.handle };
      } else {
        fallbackWin = win;
      }
    }
  }

  return activeWin || fallbackWin || null;
}

function isBrowserContextStep(step) {
  if (!step || typeof step !== 'object') return false;
  if (step.lane === 'browser') return true;
  if (step.origin || step.url || isBrowserCall(step.args)) return true;
  if (step.lane === 'desktop' || step.desktopWindow || step.windowTitle || step.processName || step.windowClass) return false;
  return true;
}

function buildCompactAsciiNarrative(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return '';
  const tags = [];
  const pushTag = (tag) => {
    if (!tag || tags.at(-1) === tag) return;
    tags.push(tag);
  };
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;
    const dl = extractDownloadsAndArtifacts(step, { tool: shortName(step.tool || step.name || '') });
    if (dl.verifiedArtifacts.length > 0 || dl.downloadVerified) {
      pushTag(step.lane === 'desktop' || step.registeredArtifact ? 'save' : 'download');
    } else if (dl.osDialog) {
      pushTag('dialog');
    } else if (argsContainArtifactRef(step.args)) {
      pushTag('artifact');
    } else if (step.lane === 'browser' || step.origin) {
      pushTag('browser');
    } else if (step.lane === 'desktop' || step.desktopWindow || step.processName || step.windowTitle) {
      pushTag('desktop');
    } else if (step.lane === 'bridge') {
      pushTag('bridge');
    }
  }
  return tags.slice(-3).join('>');
}

function summarizeTimelineContinuity(timeline) {
  const steps = Array.isArray(timeline?.steps) ? timeline.steps : [];
  const inherited = timeline?.priorContext && typeof timeline.priorContext === 'object' ? timeline.priorContext : null;
  if (steps.length === 0 && !inherited) return null;

  let latestOrigin = '';
  let latestTitle = '';
  let latestArtifacts = [];
  let verifiedDownloads = 0;
  let pendingOsDialog = null;
  let sawDialogEvent = false;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;
    const tool = shortName(step.tool || step.name || '');
    const dl = extractDownloadsAndArtifacts(step, { tool });
    if (step.ok !== false) {
      if (dl.verifiedArtifacts.length > 0) {
        for (const art of dl.verifiedArtifacts) {
          latestArtifacts = latestArtifacts.filter(item => !(art.id && item.id === art.id));
          latestArtifacts.push(art);
        }
        if (latestArtifacts.length > 2) latestArtifacts = latestArtifacts.slice(-2);
      }
      if (Number.isSafeInteger(step.verifiedDownloads) && step.verifiedDownloads > 0) {
        verifiedDownloads += step.verifiedDownloads;
      } else if (dl.verifiedDownloads > 0) {
        verifiedDownloads += dl.verifiedDownloads;
      } else if (step.downloadVerified === true || step.verifiedDownload === true || step.download?.verified === true || step.v7?.downloadVerified === true) {
        verifiedDownloads += 1;
      }
    }
    if (dl.osDialogClosed) {
      sawDialogEvent = true;
      pendingOsDialog = null;
    } else if (dl.osDialog) {
      sawDialogEvent = true;
      pendingOsDialog = dl.osDialog;
    }
  }

  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;
    if (!latestOrigin) {
      latestOrigin = safeAnchorOrigin(step.origin) || safeAnchorOrigin(step.url);
    }
    if (!latestTitle && isBrowserContextStep(step)) {
      latestTitle = safeAnchorTitle(step.pageTitle || step.title, 48);
    }
    if (latestOrigin && latestTitle) break;
  }

  const topDl = extractDownloadsAndArtifacts(timeline);
  if (latestArtifacts.length === 0 && topDl.verifiedArtifacts.length > 0) {
    latestArtifacts = topDl.verifiedArtifacts.slice(-2);
  }
  if (!sawDialogEvent && topDl.osDialog) {
    pendingOsDialog = topDl.osDialog;
    sawDialogEvent = true;
  }

  const finalOrigin = latestOrigin || safeAnchorOrigin(inherited?.origin);
  const finalTitle = latestTitle || safeAnchorTitle(inherited?.pageTitle || '', 48);
  const finalDesktopWin = resolveActiveDesktopWindow(steps, inherited?.desktopWindow ?? null);
  const finalArtifacts = latestArtifacts.length > 0
    ? latestArtifacts
    : (Array.isArray(inherited?.verifiedArtifacts) ? inherited.verifiedArtifacts.slice(-2) : []);
  const finalDialog = sawDialogEvent ? pendingOsDialog : (inherited?.osDialog ?? null);
  const ownSteps = Math.max(Number.isSafeInteger(timeline?.totalSteps) ? timeline.totalSteps : 0, steps.length);
  const priorSteps = ownSteps > 0 ? ownSteps : (Number.isSafeInteger(inherited?.priorSteps) ? inherited.priorSteps : 0);
  const narrative = buildCompactAsciiNarrative(steps) || (typeof inherited?.narrative === 'string' ? inherited.narrative : '');

  if (priorSteps <= 0 && !finalOrigin && !finalDesktopWin && finalArtifacts.length === 0 && !finalDialog) {
    return null;
  }

  return {
    priorTurn: Number.isSafeInteger(timeline?.turn) ? timeline.turn : (inherited?.priorTurn ?? null),
    priorSteps,
    ...(finalOrigin ? { origin: finalOrigin } : {}),
    ...(finalTitle ? { pageTitle: finalTitle } : {}),
    ...(finalDesktopWin ? { desktopWindow: finalDesktopWin } : {}),
    ...(finalArtifacts.length > 0 ? { verifiedArtifacts: finalArtifacts } : {}),
    verifiedDownloads: Math.max(verifiedDownloads, finalArtifacts.length, Number.isSafeInteger(inherited?.verifiedDownloads) ? inherited.verifiedDownloads : 0),
    ...(finalDialog ? { osDialog: finalDialog } : {}),
    ...(narrative ? { narrative } : {}),
  };
}

function sanitizeAsciiOnly(text) {
  return String(text ?? '').replace(/[^\x20-\x7e]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function buildWorkingAnchor(timeline, { maxChars = 350, minSteps = 5, priorTimeline = null, redundantPlanSeen = undefined, activeHandoffState = '' } = {}) {
  const steps = Array.isArray(timeline?.steps) ? timeline.steps : null;
  const threshold = Number.isInteger(minSteps) && minSteps > 0 ? minSteps : 5;
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 350;
  const showRedundantPlan = redundantPlanSeen === true || (redundantPlanSeen !== false && timeline?.redundantPlanSeen === true);
  const liveHandoff = WORKING_ANCHOR_HANDOFF_STATES.has(activeHandoffState)
    ? activeHandoffState
    : (WORKING_ANCHOR_HANDOFF_STATES.has(timeline?.handoffState) ? timeline.handoffState : '');
  const prior = (timeline?.priorContext && typeof timeline.priorContext === 'object' ? timeline.priorContext : null)
    ?? (priorTimeline ? summarizeTimelineContinuity(priorTimeline) : null);
  const priorSteps = Number.isSafeInteger(prior?.priorSteps) && prior.priorSteps > 0 ? prior.priorSteps : 0;
  const hasPriorCarryover = Boolean(
    prior &&
    priorSteps > 0 &&
    ((Array.isArray(prior.verifiedArtifacts) && prior.verifiedArtifacts.length > 0) ||
      prior.origin ||
      prior.desktopWindow ||
      prior.osDialog),
  );
  if (!steps || steps.length < threshold) {
    const canResume = Boolean(
      steps &&
      priorSteps > 0 && (
        steps.length + priorSteps >= threshold ||
        (steps.length >= 1 && hasPriorCarryover)
      ),
    );
    if (!canResume) {
      if (!showRedundantPlan && !liveHandoff) return '';
      const shortParts = ['[Working Anchor]'];
      if (liveHandoff) shortParts.push(`handoff=${liveHandoff}`);
      if (showRedundantPlan) shortParts.push(REDUNDANT_PLAN_ANCHOR_TAG);
      const compact = shortParts.join(' ');
      if (compact.length <= limit) return compact;
      return limit > 3 ? headText(compact, limit - 3) + '...' : headText(compact, limit);
    }
  }

  let latestOrigin = '';
  let latestTitle = '';
  let latestArtifact = null;
  let pendingOsDialog = null;
  let sawDialogEvent = false;
  let confirmedWrites = 0;
  let verifiedDownloads = 0;
  let lastError = '';
  const handoffExplicitlyIdle = activeHandoffState === 'idle' || timeline?.handoffState === 'idle';
  let handoff = liveHandoff;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;
    const tool = shortName(step.tool || step.name || '');
    const navOnlySetValue = tool === 'set_value' && WORKING_ANCHOR_NAV_ELEMENT_RE.test(String(step.args?.elementId ?? ''));
    if (
      step.ok === true &&
      step.verification !== 'blocked' &&
      ((WORKING_ANCHOR_WRITE_TOOLS.has(tool) && !navOnlySetValue) || step.isSubmit === true || step.risky === true)
    ) {
      confirmedWrites += 1;
    }

    const stepDl = extractDownloadsAndArtifacts(step, { tool });
    if (step.ok !== false) {
      if (stepDl.verifiedArtifacts.length > 0) {
        latestArtifact = stepDl.verifiedArtifacts.at(-1);
      }
      if (Number.isSafeInteger(step.verifiedDownloads) && step.verifiedDownloads > 0) {
        verifiedDownloads += step.verifiedDownloads;
      } else if (stepDl.verifiedDownloads > 0) {
        verifiedDownloads += stepDl.verifiedDownloads;
      } else if (
        step.downloadVerified === true ||
        step.verifiedDownload === true ||
        step.download?.verified === true ||
        step.v7?.downloadVerified === true
      ) {
        verifiedDownloads += 1;
      }
    }

    if (stepDl.osDialogClosed) {
      sawDialogEvent = true;
      pendingOsDialog = null;
    } else if (stepDl.osDialog) {
      sawDialogEvent = true;
      pendingOsDialog = stepDl.osDialog;
    }
  }

  const timelineDl = extractDownloadsAndArtifacts(timeline);
  if (timelineDl.verifiedArtifacts.length > 0 && !latestArtifact) {
    latestArtifact = timelineDl.verifiedArtifacts.at(-1);
  }
  if (timelineDl.verifiedDownloads > verifiedDownloads) {
    verifiedDownloads = timelineDl.verifiedDownloads;
  }
  if (!sawDialogEvent && timelineDl.osDialog) {
    pendingOsDialog = timelineDl.osDialog;
    sawDialogEvent = true;
  }

  // Attach lastError only for recent, unrecovered failures (within 2 steps of
  // the latest step and before 2 consecutive trailing successes clear it).
  let validStepsSeen = 0;
  let trailingSuccessCount = 0;
  let trailingSuccessBroken = false;
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;
    const stepsFromEnd = validStepsSeen;
    validStepsSeen += 1;
    const codeCand = String(step.errorCode || step.blockedCode || step.v7?.errorCode || '').trim();
    const validErrorCode = WORKING_ANCHOR_ERROR_CODE_RE.test(codeCand) ? codeCand : '';
    const isStepFailure =
      step.ok === false ||
      step.verification === 'blocked' ||
      step.v7?.outcome === 'rejected' ||
      Boolean(validErrorCode);
    if (!trailingSuccessBroken) {
      if (isStepFailure) trailingSuccessBroken = true;
      else trailingSuccessCount += 1;
    }
    if (!latestOrigin) {
      latestOrigin = safeAnchorOrigin(step.origin) || safeAnchorOrigin(step.url);
    }
    if (!latestTitle && isBrowserContextStep(step)) {
      latestTitle = safeAnchorTitle(step.pageTitle || step.title, 48);
    }
    if (!lastError && validErrorCode && stepsFromEnd <= 2 && trailingSuccessCount < 2) {
      lastError = validErrorCode;
    }
    if (!handoff && !handoffExplicitlyIdle) {
      if (WORKING_ANCHOR_HANDOFF_STATES.has(step.handoffState)) handoff = step.handoffState;
      else if (step.privacyCurtain === true) handoff = 'privacy_curtain';
    }
    const lastErrorSettled = Boolean(lastError) || trailingSuccessCount >= 2 || stepsFromEnd >= 2;
    if (latestOrigin && latestTitle && lastErrorSettled && handoff) break;
  }
  const latestDesktopWin = resolveActiveDesktopWindow(steps, prior && priorSteps > 0 ? (prior.desktopWindow ?? null) : null);

  // Multi-turn resume continuity: carry forward prior origin, desktop window, artifact ref,
  // and compact ASCII narrative across short follow-up turns without altering single-turn output.
  let prevTag = '';
  if (prior && priorSteps > 0) {
    if (!latestOrigin && prior.origin) latestOrigin = safeAnchorOrigin(prior.origin);
    if (!latestArtifact && Array.isArray(prior.verifiedArtifacts) && prior.verifiedArtifacts.length > 0) {
      latestArtifact = normalizeVerifiedArtifact(prior.verifiedArtifacts.at(-1));
    }
    if (!sawDialogEvent && !pendingOsDialog && prior.osDialog) {
      pendingOsDialog = normalizeOsDialog(prior.osDialog);
    }
    const cleanNarrative = sanitizeAsciiOnly(prior.narrative || '').replace(/[^A-Za-z0-9>_-]/g, '').slice(0, 28);
    const turnPrefix = Number.isSafeInteger(prior.priorTurn) ? `t${prior.priorTurn}:` : '';
    prevTag = cleanNarrative ? `${turnPrefix}${cleanNarrative}` : `${turnPrefix}${priorSteps}s`;
  }

  const formatParts = ({ titleVal, winVal, fileVal, dialogVal, prevVal }) => {
    const parts = [
      '[Working Anchor]',
      `steps=${steps.length}`,
      `writes=${confirmedWrites}`,
      `downloads=${verifiedDownloads}`,
    ];
    if (latestOrigin) parts.push(`origin=${latestOrigin}`);
    if (titleVal) parts.push(`title=${JSON.stringify(titleVal)}`);
    if (winVal) parts.push(`win=${JSON.stringify(winVal)}`);
    if (fileVal) parts.push(`file=${fileVal}`);
    if (dialogVal) parts.push(`osDialog=${dialogVal}`);
    if (lastError) parts.push(`lastError=${lastError}`);
    if (handoff) parts.push(`handoff=${handoff}`);
    if (prevVal) parts.push(`prev=${prevVal}`);
    if (showRedundantPlan) parts.push(REDUNDANT_PLAN_ANCHOR_TAG);
    return parts.join(' ');
  };

  let state = {
    titleVal: latestTitle,
    winVal: formatDesktopWinLabel(latestDesktopWin, 36),
    fileVal: formatArtifactAnchor(latestArtifact, 36),
    dialogVal: formatOsDialogAnchor(pendingOsDialog, true, 24),
    prevVal: prevTag,
  };

  let out = formatParts(state);

  // Layered budget compression: drop verbose titles and continuity narrative before high-value anchors (file, osDialog, win).
  if (out.length > limit && pendingOsDialog) {
    state = { ...state, dialogVal: formatOsDialogAnchor(pendingOsDialog, false) };
    out = formatParts(state);
  }
  if (out.length > limit && state.titleVal) {
    const withoutTitle = formatParts({ ...state, titleVal: '' });
    const spare = limit - withoutTitle.length - 10;
    state = { ...state, titleVal: spare >= 8 ? safeAnchorTitle(latestTitle, spare) : '' };
    out = formatParts(state);
  }
  if (out.length > limit && state.prevVal) {
    state = { ...state, prevVal: '' };
    out = formatParts(state);
  }
  if (out.length > limit && state.winVal) {
    const withoutWin = formatParts({ ...state, winVal: '' });
    const spare = limit - withoutWin.length - 8;
    state = { ...state, winVal: spare >= 8 ? formatDesktopWinLabel(latestDesktopWin, spare) : '' };
    out = formatParts(state);
  }
  if (out.length > limit && state.fileVal) {
    const withoutFile = formatParts({ ...state, fileVal: '' });
    const idLen = safeArtifactId(latestArtifact?.id ?? latestArtifact?.artifactId ?? latestArtifact?.ref).length;
    const spare = limit - withoutFile.length - idLen - 10;
    if (spare >= 8) {
      state = { ...state, fileVal: formatArtifactAnchor(latestArtifact, spare) };
    } else if (idLen > 0) {
      state = { ...state, fileVal: `${safeArtifactId(latestArtifact?.id ?? latestArtifact?.artifactId ?? latestArtifact?.ref)}${latestArtifact?.executableRisk ? '!exec' : ''}` };
    } else {
      state = { ...state, fileVal: '' };
    }
    out = formatParts(state);
  }
  if (out.length > limit) {
    out = limit > 3 ? headText(out, limit - 3) + '...' : headText(out, limit);
  }
  return out;
}

const DIRTY_WINDOW_TITLE_RE = /(?:^\s*\*|\*\s*(?:[-|]|$)|\b(?:unsaved|modified)\b|\u672a\u4fdd\u5b58|\u25cf)/i;
const SAVE_DIALOG_KIND_RE = /(?:save|export|overwrite)/i;
const SAVE_DIALOG_TITLE_RE = /(?:\bsave(?:\s+as)?\b|\bexport\b|\u53e6\u5b58\u4e3a|\u4fdd\u5b58|\u5bfc\u51fa)/i;
const NON_SAVE_DIALOG_KIND_RE = /^(?:file_open|open|print_dialog|print|folder_select|browse_folder|external_protocol|auth|login|uac|confirm_delete)$/i;
const CANCEL_CONTROL_NAME_RE = /^(?:cancel|\u53d6\u6d88)$/i;
const DOC_EDITOR_PROCESS_RE = /^(?:notepad|notepad\+\+|winword|excel|powerpnt|wps|et|wpp|wordpad|code|sublime_text|soffice)(?:\.exe)?$/i;

function normalizeKeyChord(rawKeys) {
  const list = Array.isArray(rawKeys)
    ? rawKeys
    : (typeof rawKeys === 'string' ? rawKeys.split('+') : []);
  return list
    .map(k => String(k ?? '').trim().toLowerCase())
    .filter(Boolean)
    .map(k => (k === 'control' ? 'ctrl' : (k === 'option' || k === 'menu' ? 'alt' : (k === 'esc' ? 'escape' : k))));
}

function hasCtrlSKeys(rawKeys) {
  const norm = normalizeKeyChord(rawKeys);
  return norm.includes('ctrl') && !norm.includes('shift') && !norm.includes('alt') && norm.includes('s') && norm.length === 2;
}

function hasCtrlShiftSKeys(rawKeys) {
  const norm = normalizeKeyChord(rawKeys);
  return norm.includes('ctrl') && norm.includes('shift') && !norm.includes('alt') && norm.includes('s') && norm.length === 3;
}

function hasEscapeKey(rawKeys) {
  const norm = normalizeKeyChord(rawKeys);
  return norm.length === 1 && norm[0] === 'escape';
}

function isSaveShortcutArgs(tool, args) {
  const short = shortName(tool || '');
  if (short === 'keypress') return hasCtrlSKeys(args?.keys);
  if (short === 'batch' && Array.isArray(args?.steps)) {
    let savedAtEnd = false;
    for (const sub of args.steps) {
      if (!sub || typeof sub !== 'object') continue;
      const subTool = shortName(sub.action || sub.tool || '');
      const subArgs = callArguments(sub.arguments);
      if (subTool === 'keypress' && hasCtrlSKeys(subArgs?.keys)) {
        savedAtEnd = true;
      } else if (subTool === 'type_text' || (subTool === 'set_value' && !WORKING_ANCHOR_NAV_ELEMENT_RE.test(String(subArgs?.elementId ?? '')))) {
        savedAtEnd = false;
      }
    }
    return savedAtEnd;
  }
  return false;
}

function isSaveAsShortcutArgs(tool, args) {
  const short = shortName(tool || '');
  if (short === 'keypress') return hasCtrlShiftSKeys(args?.keys);
  if (short === 'batch' && Array.isArray(args?.steps)) {
    return args.steps.some(sub => {
      if (!sub || typeof sub !== 'object') return false;
      const subTool = shortName(sub.action || sub.tool || '');
      if (subTool !== 'keypress') return false;
      const subArgs = callArguments(sub.arguments);
      return hasCtrlShiftSKeys(subArgs?.keys);
    });
  }
  return false;
}

function isEscapeKeyArgs(tool, args) {
  const short = shortName(tool || '');
  if (short === 'keypress') return hasEscapeKey(args?.keys);
  if (short === 'batch' && Array.isArray(args?.steps)) {
    const lastSub = args.steps.at(-1);
    if (!lastSub || typeof lastSub !== 'object') return false;
    const subTool = shortName(lastSub.action || lastSub.tool || '');
    return subTool === 'keypress' && hasEscapeKey(callArguments(lastSub.arguments)?.keys);
  }
  return false;
}

function isSaveShortcutStep(step) {
  if (step?.isSaveShortcut === true) return true;
  const tool = shortName(step?.tool || step?.name || '');
  if (tool !== 'keypress') return false;
  return hasCtrlSKeys(step?.args?.keys);
}

function isSaveAsShortcutStep(step) {
  if (step?.isSaveAsShortcut === true) return true;
  const tool = shortName(step?.tool || step?.name || '');
  return isSaveAsShortcutArgs(tool, step?.args);
}

function isDialogCancelStep(step, tool) {
  if (!step || typeof step !== 'object') return false;
  if (
    step.dialogCancelled === true ||
    step.cancelled === true ||
    step.canceled === true ||
    String(step.disposition ?? '').trim().toLowerCase() === 'cancel' ||
    step.nativeDialog?.cancelled === true ||
    step.nativeDialog?.canceled === true ||
    String(step.nativeDialog?.disposition ?? '').trim().toLowerCase() === 'cancel' ||
    step.osDialog?.cancelled === true ||
    step.osDialog?.canceled === true ||
    String(step.osDialog?.disposition ?? '').trim().toLowerCase() === 'cancel' ||
    step.args?.cancel === true
  ) {
    return true;
  }
  if (step.isEscapeKey === true || (tool === 'keypress' && hasEscapeKey(step.args?.keys))) {
    return true;
  }
  if (CANCEL_CONTROL_NAME_RE.test(String(step.elementName || '').trim())) {
    return true;
  }
  if (tool === 'batch' && Array.isArray(step.args?.steps)) {
    if (step.args.steps.some(s => String(s?.action ?? '').trim().toLowerCase() === 'bridge_wait_dialog' && s?.arguments?.cancel === true)) {
      return true;
    }
  }
  return false;
}

function classifyStepDialogIntent(step, stepDl, tool, stepWinClass, winTitle) {
  if (isSaveAsShortcutStep(step) || step.saveAs === true) return 'save';

  const kindCandidates = [
    stepDl.osDialog?.kind,
    step.closedDialogKind,
    step.dialogKind,
    step.osDialog?.kind,
    step.osDialog?.type,
    step.nativeDialog?.kind,
    step.nativeDialog?.type,
    step.meta?.nativeDialog?.kind,
  ];
  const modeCandidates = [
    step.osDialog?.mode,
    step.nativeDialog?.mode,
    step.meta?.nativeDialog?.mode,
  ];
  const titleCandidates = [
    stepDl.osDialog?.title,
    step.closedDialogTitle,
    step.osDialog?.title,
    step.osDialog?.name,
    step.nativeDialog?.title,
    step.nativeDialog?.name,
    step.meta?.nativeDialog?.title,
  ];

  for (const m of modeCandidates) {
    const lower = String(m ?? '').trim().toLowerCase();
    if (lower === 'save') return 'save';
    if (lower === 'open') return 'non_save';
  }
  for (const k of kindCandidates) {
    const s = String(k ?? '').trim();
    if (!s || s.toLowerCase() === 'none') continue;
    if (SAVE_DIALOG_KIND_RE.test(s)) return 'save';
    if (NON_SAVE_DIALOG_KIND_RE.test(s)) return 'non_save';
  }
  for (const t of titleCandidates) {
    const s = String(t ?? '').trim();
    if (s && SAVE_DIALOG_TITLE_RE.test(s)) return 'save';
  }
  if (isTransientDialogClass(stepWinClass) && winTitle && SAVE_DIALOG_TITLE_RE.test(winTitle)) {
    return 'save';
  }
  if (tool === 'batch' && Array.isArray(step.args?.steps)) {
    for (const sub of step.args.steps) {
      if (String(sub?.action ?? '').trim().toLowerCase() !== 'bridge_wait_dialog') continue;
      const exp = String(sub?.arguments?.expectedKind ?? '').trim();
      if (SAVE_DIALOG_KIND_RE.test(exp)) return 'save';
      if (NON_SAVE_DIALOG_KIND_RE.test(exp)) return 'non_save';
    }
  }
  return '';
}

function hasStepArtifactSaved(step, stepDl, pendingSaveDialog) {
  if (!step || typeof step !== 'object') return false;
  if (
    step.artifactSaved === true ||
    step.artifact_saved === true ||
    step.meta?.artifactSaved === true ||
    step.meta?.artifact_saved === true ||
    step.v7?.artifactSaved === true ||
    step.saved === true ||
    step.meta?.saved === true ||
    step.v7?.committed === true
  ) {
    return true;
  }
  const eventKind = String(
    step.event || step.kind || step.type || step.action || step.outcome || step.v7?.event || step.v7?.outcome || '',
  ).trim().toLowerCase();
  if (eventKind === 'artifact_saved') return true;
  if (
    step.registeredArtifact ||
    step.meta?.registeredArtifact ||
    step.reverifiedArtifact ||
    step.meta?.reverifiedArtifact ||
    (Array.isArray(step.registeredArtifacts) && step.registeredArtifacts.length > 0)
  ) {
    return true;
  }
  if (
    Array.isArray(step.steps) &&
    step.steps.some(sub => sub && typeof sub === 'object' && sub.ok !== false && (
      Boolean(sub.registeredArtifact || sub.reverifiedArtifact) ||
      sub.saved === true ||
      sub.artifactSaved === true ||
      sub.artifact_saved === true ||
      String(sub.event || sub.kind || sub.outcome || '').trim().toLowerCase() === 'artifact_saved'
    ))
  ) {
    return true;
  }
  if (
    stepDl.verifiedArtifacts.length > 0 &&
    (step.lane === 'desktop' || step.lane === 'bridge' || pendingSaveDialog)
  ) {
    return true;
  }
  return false;
}

function hasExplicitDialogCloseSignal(step, stepDl, tool) {
  if (!step || typeof step !== 'object') return false;
  if (tool === 'list_windows') {
    return Boolean(
      step.dialogClosed === true ||
      step.meta?.dialogClosed === true ||
      step.nativeDialog === null ||
      step.nativeDialog?.closed === true ||
      step.nativeDialog?.active === false ||
      step.nativeDialog?.pending === false ||
      String(step.nativeDialog?.state ?? '').trim().toLowerCase() === 'closed',
    );
  }
  return stepDl.osDialogClosed === true;
}

function readDirtyLedgerState(dirtyLedger, sessionId) {
  if (!dirtyLedger || typeof dirtyLedger !== 'object') return { count: 0, entries: [] };
  const entries = [];
  const seenKeys = new Set();
  const pushEntry = (rawTitle, rawHandle = '', rawProc = '') => {
    const title = safeAnchorTitle(rawTitle || '', 32);
    if (!title) return;
    const handle = normalizeHandleKey(rawHandle);
    const processName = safeProcessName(rawProc || '').toLowerCase();
    const dedupKey = handle ? `h:${handle}` : `t:${title.toLowerCase()}`;
    if (seenKeys.has(dedupKey)) return;
    seenKeys.add(dedupKey);
    entries.push({ title, handle, processName });
  };
  let count = 0;
  try {
    const raw =
      (typeof dirtyLedger.getSummary === 'function' ? dirtyLedger.getSummary(sessionId) : null) ??
      (typeof dirtyLedger.getPending === 'function' ? dirtyLedger.getPending(sessionId) : null) ??
      (typeof dirtyLedger.getPendingCommit === 'function' ? dirtyLedger.getPendingCommit(sessionId) : null) ??
      (typeof dirtyLedger.listPending === 'function' ? dirtyLedger.listPending(sessionId) : null) ??
      (typeof dirtyLedger.snapshot === 'function' ? dirtyLedger.snapshot(sessionId) : null);
    if (Array.isArray(raw)) {
      count = raw.length;
      for (const item of raw) {
        pushEntry(
          item?.windowTitle || item?.title || item?.document || item?.target || '',
          item?.nativeWindowHandle ?? item?.hwnd ?? item?.handle ?? '',
          item?.processName || '',
        );
      }
    } else if (raw && typeof raw === 'object') {
      if (Number.isSafeInteger(raw.count) && raw.count > 0) count = raw.count;
      else if (Number.isSafeInteger(raw.uncommittedCount) && raw.uncommittedCount > 0) count = raw.uncommittedCount;
      else if (Number.isSafeInteger(raw.pendingCount) && raw.pendingCount > 0) count = raw.pendingCount;
      else if (Array.isArray(raw.pending)) count = raw.pending.length;
      else if (Array.isArray(raw.entries)) count = raw.entries.length;
      else if (raw.dirty === true || raw.hasPending === true) count = 1;
      const list = Array.isArray(raw.dirtyWindows)
        ? raw.dirtyWindows
        : (Array.isArray(raw.unsavedWindows)
          ? raw.unsavedWindows
          : (Array.isArray(raw.pending) ? raw.pending : (Array.isArray(raw.entries) ? raw.entries : [])));
      for (const item of list) {
        if (typeof item === 'string') {
          pushEntry(item);
        } else if (item && typeof item === 'object') {
          pushEntry(
            item.windowTitle || item.title || item.document || item.target || '',
            item.nativeWindowHandle ?? item.hwnd ?? item.handle ?? '',
            item.processName || '',
          );
        }
      }
      pushEntry(
        raw.windowTitle || raw.title || raw.document || '',
        raw.nativeWindowHandle ?? raw.hwnd ?? raw.handle ?? '',
        raw.processName || '',
      );
    } else if (typeof dirtyLedger.hasPending === 'function' && dirtyLedger.hasPending(sessionId)) {
      count = 1;
    }
  } catch { /* degrade cleanly when ledger interface differs */ }
  return { count, entries };
}

function titleMatchesProcessHint(title, processes) {
  const lower = normalizeComparableTitle(title);
  if (!lower || !processes || processes.size === 0) return false;
  for (const proc of processes) {
    const stem = proc.replace(/\.exe$/i, '').toLowerCase();
    if (stem && stem.length >= 3 && lower.includes(stem)) return true;
  }
  return false;
}

function clearCorrespondingDirtyWindows(dirtyWindows, hints) {
  if (!dirtyWindows || dirtyWindows.size === 0) return false;
  const handles = hints?.handles ?? new Set();
  const processes = hints?.processes ?? new Set();
  const titles = hints?.titles ?? new Set();

  // 1. Exact window handle match.
  if (handles.size > 0) {
    const matchedKeys = [];
    for (const [key, entry] of dirtyWindows.entries()) {
      if (entry.handle && handles.has(entry.handle)) matchedKeys.push(key);
    }
    if (matchedKeys.length > 0) {
      for (const key of matchedKeys) dirtyWindows.delete(key);
      return true;
    }
  }

  // 2. Process name match (e.g. Save As dialog owned by notepad.exe clears Notepad dirty entry).
  if (processes.size > 0) {
    const matchedKeys = [];
    for (const [key, entry] of dirtyWindows.entries()) {
      if (
        (entry.processName && processes.has(entry.processName)) ||
        (!entry.processName && titleMatchesProcessHint(entry.title, processes))
      ) {
        matchedKeys.push(key);
      }
    }
    if (matchedKeys.length > 0) {
      for (const key of matchedKeys) dirtyWindows.delete(key);
      return true;
    }
  }

  // 3. Comparable title / saved artifact basename match.
  if (titles.size > 0) {
    const matchedKeys = [];
    for (const [key, entry] of dirtyWindows.entries()) {
      const entryTitle = normalizeComparableTitle(entry.title);
      if (!entryTitle) continue;
      for (const t of titles) {
        if (t && (entryTitle.includes(t) || t.includes(entryTitle))) {
          matchedKeys.push(key);
          break;
        }
      }
    }
    if (matchedKeys.length > 0) {
      for (const key of matchedKeys) dirtyWindows.delete(key);
      return true;
    }
  }

  // 4. Fallback only when no discriminating handle/process contradicted existing entries.
  const hasSpecificOwnerHint = handles.size > 0 || processes.size > 0;
  let cleared = false;
  for (const [key, entry] of [...dirtyWindows.entries()]) {
    if (entry.fromLedger) continue;
    if (hasSpecificOwnerHint) {
      const handleConflict = handles.size > 0 && entry.handle && !handles.has(entry.handle);
      const procConflict = processes.size > 0 && entry.processName && !processes.has(entry.processName);
      if (handleConflict || procConflict) continue;
    }
    dirtyWindows.delete(key);
    cleared = true;
  }
  return cleared;
}

// Compact <=60-char pre-step anchor reminder when uncommitted edits or unsaved
// dirty document windows remain open, preventing premature task completion.
export function buildDirtyEditReminder(timeline, { dirtyLedger = null, sessionId = '', maxChars = 60 } = {}) {
  const limit = Number.isInteger(maxChars) && maxChars >= 16 ? Math.min(60, maxChars) : 60;
  const fromLedger = readDirtyLedgerState(dirtyLedger, sessionId || timeline?.sessionId || '');
  let uncommittedCount = fromLedger.count;
  const hasAnonymousLedgerCount = fromLedger.count > 0 && fromLedger.entries.length === 0;
  const dirtyWindows = new Map();
  for (const entry of fromLedger.entries) {
    const lKey = entry.handle ? `ledger:h:${entry.handle}` : `ledger:${entry.title.toLowerCase()}`;
    dirtyWindows.set(lKey, {
      title: entry.title,
      handle: entry.handle,
      processName: entry.processName,
      fromLedger: true,
    });
  }

  const syncUncommittedAfterClear = () => {
    if (dirtyWindows.size === 0 && !hasAnonymousLedgerCount) {
      uncommittedCount = 0;
    }
  };

  const steps = Array.isArray(timeline?.steps) ? timeline.steps : [];
  let pendingSaveDialog = false;
  let pendingNonSaveDialog = false;
  let pendingSaveTarget = null;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;
    const tool = shortName(step.tool || step.name || '');
    const stepSucceeded =
      step.ok !== false &&
      step.verification !== 'blocked' &&
      step.v7?.outcome !== 'rejected' &&
      !step.errorCode &&
      !step.error;
    const winTitle = safeAnchorTitle(
      step.windowTitle || step.desktopWindow?.title || step.window?.name || step.window?.title || step.deliveredTo?.title || '',
      36,
    );
    const proc = safeProcessName(
      step.processName || step.desktopWindow?.processName || step.window?.processName || step.deliveredTo?.processName || '',
    );
    const procLower = proc.toLowerCase();
    const handleKey = normalizeHandleKey(
      step.nativeWindowHandle ??
      step.hwnd ??
      step.desktopWindow?.handle ??
      step.desktopWindow?.nativeWindowHandle ??
      step.desktopWindow?.hwnd ??
      step.window?.nativeWindowHandle ??
      step.window?.hwnd ??
      step.deliveredTo?.nativeWindowHandle ??
      step.deliveredTo?.hwnd ??
      step.args?.nativeWindowHandle,
    );
    const ownerHandleKey = normalizeHandleKey(
      step.ownerWindowHandle ??
      step.ownerHwnd ??
      step.parentWindowHandle ??
      step.osDialog?.ownerWindowHandle ??
      step.osDialog?.ownerHwnd ??
      step.nativeDialog?.ownerWindowHandle ??
      step.nativeDialog?.ownerHwnd ??
      step.window?.dialogMeta?.ownerHwnd,
    );
    const winKey = handleKey
      ? `h:${handleKey}`
      : (procLower ? `p:${procLower}` : (winTitle ? `t:${normalizeComparableTitle(winTitle)}` : ''));
    const stepWinClass = safeWindowClass(step.windowClass || step.desktopWindow?.windowClass || step.window?.className || '');
    const stepDl = extractDownloadsAndArtifacts(step, { tool });
    const explicitDialogClose = hasExplicitDialogCloseSignal(step, stepDl, tool);
    const isDialogOwnHandle =
      isTransientDialogClass(stepWinClass) ||
      (Boolean(handleKey) && handleKey === normalizeHandleKey(
        step.osDialog?.handle ??
        step.osDialog?.nativeWindowHandle ??
        step.nativeDialog?.handle ??
        step.nativeDialog?.nativeWindowHandle,
      ));
    const isDialogStep =
      isTransientDialogClass(stepWinClass) ||
      Boolean(stepDl.osDialog) ||
      explicitDialogClose ||
      Boolean(step.nativeDialog && typeof step.nativeDialog === 'object');
    const isSaveAsStep = isSaveAsShortcutStep(step);
    const dialogIntent = classifyStepDialogIntent(step, stepDl, tool, stepWinClass, winTitle);
    const isCancel = isDialogCancelStep(step, tool);

    if (stepSucceeded && dialogIntent === 'save') {
      pendingSaveDialog = true;
      pendingNonSaveDialog = false;
      const targetHandle = ownerHandleKey || (!isDialogOwnHandle ? handleKey : '');
      const targetProc = procLower || safeProcessName(stepDl.osDialog?.processName || step.nativeDialog?.processName || '').toLowerCase();
      const targetTitle = !isDialogOwnHandle ? normalizeComparableTitle(winTitle) : '';
      if (targetHandle || targetProc || targetTitle) {
        pendingSaveTarget = {
          handle: targetHandle || pendingSaveTarget?.handle || '',
          processName: targetProc || pendingSaveTarget?.processName || '',
          title: targetTitle || pendingSaveTarget?.title || '',
        };
      }
    } else if (stepSucceeded && dialogIntent === 'non_save' && !pendingSaveDialog) {
      pendingNonSaveDialog = true;
    }

    if (step.pendingCommit && typeof step.pendingCommit === 'object') {
      if (step.pendingCommit.dirty === true) {
        uncommittedCount = Math.max(uncommittedCount, Number.isSafeInteger(step.pendingCommit.count) && step.pendingCommit.count > 0 ? step.pendingCommit.count : 1);
        const pcTitle = safeAnchorTitle(step.pendingCommit.windowTitle || winTitle || '', 36);
        if (pcTitle) {
          dirtyWindows.set(winKey || `pc:${pcTitle.toLowerCase()}`, {
            title: pcTitle,
            handle: handleKey,
            processName: procLower,
            dirtyByTitle: DIRTY_WINDOW_TITLE_RE.test(pcTitle),
            fromLedger: false,
          });
        }
      } else if (step.pendingCommit.dirty === false) {
        if (winKey) dirtyWindows.delete(winKey);
        else clearCorrespondingDirtyWindows(dirtyWindows, { handles: new Set(), processes: new Set(), titles: new Set() });
        syncUncommittedAfterClear();
      }
    }

    const closeInfo = (
      stepSucceeded &&
      step.closed !== false &&
      step.windowClosed !== false &&
      step.modalDialogDetected !== true
    )
      ? extractDesktopWindowCloseInfo(step, tool)
      : null;
    if (closeInfo) {
      const explicitCloseArgHandle = (tool === 'close_window' || String(step.action ?? '').trim().toLowerCase() === 'close_window')
        ? normalizeHandleKey(step.args?.nativeWindowHandle ?? step.args?.hwnd)
        : '';
      const closedHandle = explicitCloseArgHandle || closeInfo.handle;
      if (closedHandle) {
        for (const [key, entry] of [...dirtyWindows.entries()]) {
          if (key === `h:${closedHandle}` || key === `ledger:h:${closedHandle}` || entry.handle === closedHandle) {
            dirtyWindows.delete(key);
          }
        }
        syncUncommittedAfterClear();
      }
      continue;
    }

    if (stepSucceeded && isSaveShortcutStep(step)) {
      const saveHints = {
        handles: new Set(handleKey ? [handleKey] : []),
        processes: new Set(procLower ? [procLower] : []),
        titles: new Set(winTitle ? [normalizeComparableTitle(winTitle)] : []),
      };
      if (winKey && dirtyWindows.has(winKey)) {
        dirtyWindows.delete(winKey);
      } else {
        clearCorrespondingDirtyWindows(dirtyWindows, saveHints);
      }
      pendingSaveDialog = false;
      pendingNonSaveDialog = false;
      pendingSaveTarget = null;
      syncUncommittedAfterClear();
      continue;
    }

    const artifactSaved = stepSucceeded && !isCancel && hasStepArtifactSaved(step, stepDl, pendingSaveDialog);
    const listConfirmingSaveClose =
      stepSucceeded &&
      tool === 'list_windows' &&
      stepDl.osDialogClosed === true &&
      pendingSaveDialog &&
      !isCancel;
    const actionCleanDialogClose =
      stepSucceeded &&
      explicitDialogClose &&
      !isCancel &&
      (pendingSaveDialog || dialogIntent === 'save' || (!pendingNonSaveDialog && dialogIntent !== 'non_save'));

    if (stepDl.osDialogClosed === true && isCancel) {
      pendingSaveDialog = false;
      pendingNonSaveDialog = false;
      pendingSaveTarget = null;
      continue;
    }

    if (artifactSaved || actionCleanDialogClose || listConfirmingSaveClose) {
      const handles = new Set();
      if (ownerHandleKey) handles.add(ownerHandleKey);
      if (pendingSaveTarget?.handle) handles.add(pendingSaveTarget.handle);
      if (!isDialogOwnHandle && handleKey) handles.add(handleKey);

      const processes = new Set();
      if (procLower) processes.add(procLower);
      const dlgProc = safeProcessName(step.osDialog?.processName || step.nativeDialog?.processName || '').toLowerCase();
      if (dlgProc) processes.add(dlgProc);
      if (pendingSaveTarget?.processName) processes.add(pendingSaveTarget.processName);

      const titles = new Set();
      if (pendingSaveTarget?.title) titles.add(pendingSaveTarget.title);
      if (!isDialogOwnHandle && winTitle) {
        const normTitle = normalizeComparableTitle(winTitle);
        if (normTitle) titles.add(normTitle);
      }
      for (const art of stepDl.verifiedArtifacts) {
        const bn = normalizeComparableTitle(art?.basename || '');
        if (bn) titles.add(bn);
      }

      clearCorrespondingDirtyWindows(dirtyWindows, { handles, processes, titles });
      pendingSaveDialog = false;
      pendingNonSaveDialog = false;
      pendingSaveTarget = null;
      syncUncommittedAfterClear();
      continue;
    }

    if (stepDl.osDialogClosed === true && (pendingNonSaveDialog || dialogIntent === 'non_save')) {
      pendingNonSaveDialog = false;
      continue;
    }

    if (winTitle && winKey && !isTransientDialogClass(stepWinClass) && !stepDl.osDialog) {
      if (DIRTY_WINDOW_TITLE_RE.test(winTitle)) {
        dirtyWindows.set(winKey, {
          title: winTitle,
          handle: handleKey,
          processName: procLower,
          dirtyByTitle: true,
          fromLedger: false,
        });
      } else if (!isSaveAsStep && dirtyWindows.has(winKey) && dirtyWindows.get(winKey)?.dirtyByTitle === true && stepSucceeded) {
        dirtyWindows.delete(winKey);
        syncUncommittedAfterClear();
      }
    }

    if (
      !isDialogStep &&
      stepSucceeded &&
      (tool === 'type_text' || (tool === 'set_value' && !WORKING_ANCHOR_NAV_ELEMENT_RE.test(String(step.args?.elementId ?? '')))) &&
      proc &&
      DOC_EDITOR_PROCESS_RE.test(proc)
    ) {
      uncommittedCount = Math.max(uncommittedCount, 1);
      if (winTitle && winKey && !dirtyWindows.has(winKey)) {
        dirtyWindows.set(winKey, {
          title: winTitle,
          handle: handleKey,
          processName: procLower,
          dirtyByTitle: DIRTY_WINDOW_TITLE_RE.test(winTitle),
          fromLedger: false,
        });
      }
    }
  }

  const firstDirtyEntry = dirtyWindows.size > 0 ? [...dirtyWindows.values()].at(-1) : null;
  const firstDirtyTitle = firstDirtyEntry?.title || '';
  if (!firstDirtyTitle && uncommittedCount <= 0) return '';

  const clipFor = (prefix, suffix, raw) => {
    const budget = limit - prefix.length - suffix.length;
    if (budget <= 0) return '';
    const clean = String(raw ?? '').trim();
    if (!clean) return '';
    const trimmed = clean.length > budget ? (budget > 3 ? clean.slice(0, budget - 3) + '...' : clean.slice(0, budget)) : clean;
    return `${prefix}${trimmed}${suffix}`;
  };

  let reminder = '';
  if (firstDirtyTitle && uncommittedCount > 0) {
    reminder = clipFor('[UNSAVED: ', ` | ${uncommittedCount} pending]`, firstDirtyTitle);
    if (!reminder) reminder = clipFor('[UNSAVED: ', ']', firstDirtyTitle);
  } else if (firstDirtyTitle) {
    reminder = clipFor('[UNSAVED: ', ']', firstDirtyTitle);
  }
  if (!reminder && uncommittedCount > 0) {
    reminder = `[UNCOMMITTED: ${uncommittedCount} edit${uncommittedCount === 1 ? '' : 's'}]`;
  }
  if (reminder.length > limit) {
    reminder = reminder.slice(0, limit - 1) + ']';
  }
  return reminder;
}
