// The DSH browser extension reaches the server through its native-messaging
// host, which connects to this named pipe. Both ends prove they know a secret
// only the current Windows user can read, each with an HMAC over both fresh
// nonces: the host so that no other program drives the browser through DSH,
// the server so that no program that took the pipe name first (another
// Windows user's, say) poses as DSH. After that each line on the pipe is one
// DevTools protocol message, the same as on a browser's own WebSocket.
// In v0.7.0 / Extension 0.2.0, the Node-side server also accepts authenticated
// Secondary sessions (role: 'secondary') with Per-Tab mutex & borrow isolation.
import { execFile } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import '../extension/page-operations.js';
import {
  BROKER_ERROR_CODES,
  BROKER_VERSION,
  brokerHandshakeMac,
  brokerFailure,
  createExtensionBroker,
  extractBorrowedTabIds,
  extractReturnedTabIds,
  readVerifiedSecretFile,
  sanitizeBrokerHostIdentity,
} from './extension-broker.mjs';

export { BROKER_ERROR_CODES, BROKER_VERSION, createExtensionBroker, sanitizeBrokerHostIdentity };

// Only identifiers for code already shipped inside the extension cross native messaging.
const pageOperations = globalThis.dshPageOperations;
const namedOperations = {
  'Runtime.evaluate': ['DSH.expression', 'expression', new Map(Object.entries(pageOperations.expressions).map(([key, value]) => [value, key]))],
  'Runtime.callFunctionOn': ['DSH.elementFunction', 'functionDeclaration', new Map(Object.entries(pageOperations.functions).map(([key, value]) => [value, key]))],
};

export const EXTENSION_V020_ELEMENT_FUNCTIONS = Object.freeze([
  'verifyFocusTarget',
  'extractArticle',
  'webMcpProbe',
]);

export const EXTENSION_L4_ELEMENT_FUNCTIONS = Object.freeze([
  'checkSelectionFence',
  'blurElement',
  'extractStructuredExcerpt',
  'probeBlockingOverlay',
  'probeAutofillMask',
]);

export const EXTENSION_L4_COMMANDS = Object.freeze([
  'DSH.extractStructuredExcerpt',
  'DSH.probeBlockingOverlay',
  'DSH.probeAutofillMask',
]);

export const EXTENSION_V020_COMMANDS = Object.freeze([
  'DSH.requestTabBorrow',
  'DSH.returnTaskTabs',
  'DSH.handoffState',
  'DSH.handoffAction',
  'DSH.diagnosticsSummary',
  'DSH.startAuthorizedDownload',
  'DSH.userSharedContext',
  'DSH.recordingDraftSaved',
  'DSH.workflowsSync',
]);

export const EXTENSION_V020_EVENTS = Object.freeze([
  'DSH.userStopped',
  'DSH.handoffAction',
  'DSH.downloadUpdated',
  'DSH.tabBorrowChanged',
  'DSH.userSharedContext',
  'DSH.recordingStarted',
  'DSH.recordingEvent',
  'DSH.recordingNavigated',
  'DSH.recordingStopped',
  'DSH.recordingDraftSaved',
]);

export const EXTENSION_V020_PROTOCOL = Object.freeze({
  commands: EXTENSION_V020_COMMANDS,
  events: EXTENSION_V020_EVENTS,
  elementFunctions: EXTENSION_V020_ELEMENT_FUNCTIONS,
  methods: Object.freeze({
    'DSH.requestTabBorrow': Object.freeze({ kind: 'command', direction: 'host->extension' }),
    'DSH.returnTaskTabs': Object.freeze({ kind: 'command', direction: 'host->extension' }),
    'DSH.handoffState': Object.freeze({ kind: 'command', direction: 'host->extension' }),
    'DSH.handoffAction': Object.freeze({ kind: 'command', direction: 'bidirectional' }),
    'DSH.diagnosticsSummary': Object.freeze({ kind: 'command', direction: 'host->extension' }),
    'DSH.startAuthorizedDownload': Object.freeze({ kind: 'command', direction: 'host->extension' }),
    'DSH.userSharedContext': Object.freeze({ kind: 'command', direction: 'bidirectional' }),
    'DSH.workflowsSync': Object.freeze({ kind: 'command', direction: 'host->extension' }),
    'DSH.recordingDraftSaved': Object.freeze({ kind: 'event', direction: 'bidirectional' }),
    'DSH.recordingStarted': Object.freeze({ kind: 'event', direction: 'extension->host' }),
    'DSH.recordingEvent': Object.freeze({ kind: 'event', direction: 'extension->host' }),
    'DSH.recordingNavigated': Object.freeze({ kind: 'event', direction: 'extension->host' }),
    'DSH.recordingStopped': Object.freeze({ kind: 'event', direction: 'extension->host' }),
    'DSH.userStopped': Object.freeze({ kind: 'event', direction: 'extension->host' }),
    'DSH.downloadUpdated': Object.freeze({ kind: 'event', direction: 'extension->host' }),
    'DSH.tabBorrowChanged': Object.freeze({ kind: 'event', direction: 'extension->host' }),
    'DSH.hostIdentity': Object.freeze({ kind: 'event', direction: 'host->extension' }),
  }),
});

const DEFAULT_PRIMARY_IDENTITY = Object.freeze({ id: 'dsh', name: 'DeepSeek Harness', shortName: 'DSH', custom: false });
const DEFAULT_SECONDARY_IDENTITY = Object.freeze({ id: 'wincu', name: 'Computer Use Win', shortName: 'CUWin', custom: false });
const MAX_SECONDARY_CLIENTS = 16;
const MAX_REPORTED_HOSTS = 8;
const BROKER_BROADCAST_EVENTS = new Set([
  'Target.targetCreated',
  'Target.targetDestroyed',
  'Target.targetInfoChanged',
  'DSH.userStopped',
]);
// Global single-slot extension UI state, recording, library, inbox & catalogs remain
// Primary-exclusive so Secondary clients cannot overwrite privacy curtains or shared state.
const PRIMARY_ONLY_EXTENSION_METHODS = new Set([
  'DSH.hostIdentity',
  'DSH.handoffState',
  'DSH.handoffAction',
  'DSH.workflowsSync',
  'DSH.workflowsCatalog',
  'DSH.workflowsUpdated',
  'DSH.recordingDraftSaved',
  'DSH.recordStart',
  'DSH.recordStop',
  'DSH.findInLibrary',
  'DSH.userSharedContext',
]);

function extractBrokerTabId(params) {
  if (!params || typeof params !== 'object') return null;
  if (Number.isInteger(params.tabId) && params.tabId > 0) return params.tabId;
  const raw = typeof params.targetId === 'string' ? params.targetId.trim() : '';
  if (!raw) return null;
  const m = /^(?:fx-tab-|ext-tab-|tab-)?(\d+)$/i.exec(raw);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : null;
}
function isShareableExtensionHello(hello) {
  const ext = hello && typeof hello === 'object' ? hello.extension : null;
  return Boolean(ext && supportsExtensionPolicy(ext) && ext.brokerMux === 1);
}
function sanitizeAnnouncedExtensionHello(hello) {
  const ext = hello?.extension && typeof hello.extension === 'object' ? { ...hello.extension } : {};
  // Strip global single-slot UI capabilities when proxying to Secondary harnesses.
  ext.handoffSync = 0;
  ext.workflowRecording = 0;
  ext.workflowReplay = 0;
  ext.librarySearch = 0;
  ext.contextInbox = 0;
  if (Array.isArray(ext.grantedOptionalPermissions)) {
    ext.grantedOptionalPermissions = ext.grantedOptionalPermissions.filter(p => p !== 'contextMenus');
  }
  return { extension: ext };
}
const BROKER_WRITE_METHODS = new Set([
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.insertText',
  'Page.navigate',
  'Page.reload',
  'Page.navigateToHistoryEntry',
  'Page.close',
  'Page.handleJavaScriptDialog',
  'Target.createTarget',
  'Target.closeTarget',
  'Target.activateTarget',
  'DOM.setFileInputFiles',
  'DSH.focusTab',
  'DSH.workflowClick',
  'DSH.workflowSetValue',
  'DSH.workflowKeypress',
  'DSH.workflowNavigate',
  'DSH.startAuthorizedDownload',
  'FX.click',
  'FX.doubleClick',
  'FX.drag',
  'FX.setValue',
  'FX.typeText',
  'FX.keypress',
  'FX.focus',
  'FX.move',
  'FX.scroll',
  'FX.navigate',
  'FX.reload',
  'FX.history',
  'FX.batch',
]);
function isBrokerWriteMethod(method, params) {
  if (BROKER_WRITE_METHODS.has(method)) return true;
  if (method === 'DSH.elementFunction' && /^(?:setValue|selectOption|pickOption|selectAll|selectComboboxOption|selectDatePickerCell|prepareEditableSelection)$/.test(String(params?.operation || ''))) {
    return true;
  }
  return false;
}

const HELLO_TIMEOUT_MS = 5000;
const DEFAULT_TAB_LOCK_TTL_MS = 30000;

// Earlier development extensions do not enforce per-tab consent or named page operations.
export function supportsExtensionPolicy(hello) {
  // The restricted 0.1.2 preview predates the protocol field. Two different
  // development builds used 0.1.1, so that version alone cannot identify it.
  const { version, tabPolicy } = hello ?? {};
  if (typeof version !== 'string' || !/^\d+(?:\.\d+){0,3}$/.test(version)) return false;
  return tabPolicy === 1 || (tabPolicy === undefined && version === '0.1.2');
}

// Computes negotiated extension capabilities by intersecting advertised protocol bits
// with any known granted optional permissions. Smoothly degrades for Extension 0.1.2.
export function negotiateExtensionCapabilities(hello, grantedOptionalPermissions = null) {
  const ext = hello && typeof hello === 'object' ? hello : {};
  const optionalSet = Array.isArray(grantedOptionalPermissions)
    ? new Set(grantedOptionalPermissions)
    : grantedOptionalPermissions instanceof Set
      ? grantedOptionalPermissions
      : null;
  const hasOptional = perm => (optionalSet ? optionalSet.has(perm) : true);
  const pageOpsLevel = Number.isInteger(ext.pageOpsLevel) && ext.pageOpsLevel >= 1 ? ext.pageOpsLevel : 1;
  return Object.freeze({
    version: typeof ext.version === 'string' ? ext.version : '',
    transport: ext.transport === 'webext' ? 'webext' : 'cdp',
    tabPolicy: supportsExtensionPolicy(ext),
    librarySearch: ext.librarySearch === 1,
    workflowRecording: ext.workflowRecording === 1,
    workflowReplay: ext.workflowReplay === 1,
    optionIntent: ext.optionIntent === 1,
    sessionPersistence: ext.sessionPersistence === 1,
    tieredAccess: ext.tieredAccess === 1,
    taskBorrow: ext.taskBorrow === 1,
    downloadTracking: ext.downloadTracking === 1 && hasOptional('downloads'),
    companionPanel: ext.companionPanel === 1,
    diagnosticsSummary: ext.diagnosticsSummary === 1,
    pageOpsLevel,
    trustedRedaction: ext.trustedRedaction === 1,
    webMcpProbe: ext.webMcpProbe === 1,
    contextInbox: ext.contextInbox === 1 && hasOptional('contextMenus'),
    handoffSync: ext.handoffSync === 1,
    brokerMux: ext.brokerMux === 1,
  });
}

const SAFE_DIAG_STAGES = new Set(['config', 'connect', 'secret', 'handshake', 'runtime', 'connected']);
const SAFE_DIAG_REASONS = new Set([
  'config_unreadable', 'waiting_for_dsh', 'access_denied', 'secret_unreadable',
  'extension_hello_timeout', 'challenge_invalid', 'auth_denied', 'server_auth_failed',
  'disconnected', 'io_error',
  'frame_too_large', 'queue_overflow', 'host_exception', 'invalid_extension_frame', 'stdin_error',
  'hello_timeout', 'hello_invalid', 'native_host_missing',
  BROKER_ERROR_CODES.EXTENSION_PIPE_HELD_BY_OTHER_SESSION,
  BROKER_ERROR_CODES.EXTENSION_BROKER_FAILOVER,
]);
const KNOWN_ERROR_CODES = new Set([
  'EACCES', 'EPERM', 'ENOENT', 'EISDIR', 'EBUSY', 'EPIPE',
  'ECONNRESET', 'ETIMEDOUT', 'EADDRINUSE', 'EINVAL', 'EIO', 'EOF',
  'EMSGSIZE', 'EOVERFLOW',
]);
const safeErrorCode = (code, fallback) => (typeof code === 'string' && KNOWN_ERROR_CODES.has(code) ? code : fallback);

export function sanitizeHostDiag(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  if (typeof raw.state === 'string' && ['connected', 'waiting', 'off', 'retrying'].includes(raw.state)) out.state = raw.state;
  if (typeof raw.stage === 'string' && SAFE_DIAG_STAGES.has(raw.stage)) out.stage = raw.stage;
  if (typeof raw.reason === 'string' && SAFE_DIAG_REASONS.has(raw.reason)) out.reason = raw.reason;
  const code = safeErrorCode(raw.errorCode);
  if (code) out.errorCode = code;
  if (Number.isInteger(raw.win32Error) && raw.win32Error > 0 && raw.win32Error <= 0xFFFF) out.win32Error = raw.win32Error;
  if (typeof raw.elevated === 'boolean') out.elevated = raw.elevated;
  if (typeof raw.host === 'string' && ['exe', 'node'].includes(raw.host)) out.host = raw.host;
  return Object.keys(out).length ? out : null;
}

// One JSON message per line: JSON text never holds a raw newline. Shaped like
// the WebSocket the Cdp class drives (onmessage, onclose, send, close).
// Also supports multiplexed broker RPC calls using a disjoint high-integer ID
// space so Primary can route Secondary commands without interfering with Cdp.
export class LineSocket {
  constructor(stream, rest = '', options = {}) {
    this.stream = stream; this.onmessage = null; this.onclose = null; this.buffer = '';
    this.hostSessionId = typeof options.hostSessionId === 'string' && options.hostSessionId.trim()
      ? options.hostSessionId.trim().slice(0, 128)
      : null;
    this._hostSessionSuffix = this.hostSessionId && this.hostSessionId !== 'default'
      ? `,"hostSessionId":${JSON.stringify(this.hostSessionId)}}\n`
      : null;
    this._onBeforeBorrow = typeof options.onBeforeBorrow === 'function' ? options.onBeforeBorrow : null;
    this._onListTargets = options.onListTargets;
    this.attachedTargets = new Map(); // primary CDP session -> target, scoped to this pipe
    this._onTabBorrowed = typeof options.onTabBorrowed === 'function' ? options.onTabBorrowed : null;
    this._onTabReturned = typeof options.onTabReturned === 'function' ? options.onTabReturned : null;
    this._onTabBorrowChanged = typeof options.onTabBorrowChanged === 'function' ? options.onTabBorrowChanged : null;
    this._onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;
    this._shouldInspectEvents = typeof options.shouldInspectEvents === 'function' ? options.shouldInspectEvents : null;
    this._brokerSeq = 0;
    this._brokerPending = new Map();
    this._trackedRequests = new Map();
    stream.on('data', chunk => this.receive(chunk));
    stream.on('close', () => {
      this._trackedRequests.clear();
      this.attachedTargets.clear();
      this._failBrokerPending();
      this.onclose?.();
    });
    stream.on('error', () => { });
    if (rest) queueMicrotask(() => this.receive(rest));
  }
  _failBrokerPending() {
    if (!this._brokerPending.size) return;
    const entries = [...this._brokerPending.entries()];
    this._brokerPending.clear();
    for (const [, waiter] of entries) {
      clearTimeout(waiter.timer);
      const err = new Error(`${BROKER_ERROR_CODES.EXTENSION_BROKER_FAILOVER}: Extension pipe closed while broker command was in flight.`);
      err.code = BROKER_ERROR_CODES.EXTENSION_BROKER_FAILOVER;
      err.retried = false;
      waiter.reject(err);
    }
  }
  _translateMessage(message) {
    const operation = Object.hasOwn(namedOperations, message.method) && namedOperations[message.method];
    if (operation) {
      const [method, field, catalogue] = operation;
      const key = catalogue.get(message.params?.[field]);
      if (!key) throw new Error('The extension does not provide this page operation');
      const { [field]: source, ...params } = message.params;
      return {
        message: { ...message, method, params: { ...params, operation: key } },
        translated: true,
      };
    }
    return { message, translated: false };
  }
  _trackOutbound(message) {
    const method = message?.method;
    if (method !== 'DSH.requestTabBorrow' && method !== 'DSH.returnTaskTabs' &&
        method !== 'Target.getTargets' && method !== 'Target.attachToTarget' && method !== 'Target.detachFromTarget') return;
    const effectiveSid = (typeof message.hostSessionId === 'string' && message.hostSessionId.trim())
      ? message.hostSessionId.trim().slice(0, 128)
      : (this.hostSessionId || 'default');
    if (method === 'DSH.requestTabBorrow' && this._onBeforeBorrow) {
      this._onBeforeBorrow(message.params, effectiveSid);
    }
    if (message.id !== undefined && (this._onTabBorrowed || this._onTabReturned || this._onListTargets)) {
      this._trackedRequests.set(message.id, {
        method,
        hostSessionId: effectiveSid,
        params: message.params,
      });
      if (this._trackedRequests.size > 256) {
        const oldest = this._trackedRequests.keys().next().value;
        if (oldest !== undefined) this._trackedRequests.delete(oldest);
      }
    }
  }
  receive(chunk) {
    this.buffer += chunk;
    for (let at = this.buffer.indexOf('\n'); at >= 0; at = this.buffer.indexOf('\n')) {
      const line = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + 1);
      if (!line.trim()) continue;
      const hasScopedEvent = Boolean(this._onEvent) && (
        line.includes('DSH.tabBorrowChanged')
        || line.includes('DSH.downloadUpdated')
        || line.includes('DSH.capabilitiesUpdated')
      );
      const inspectEvents = Boolean(this._onEvent && (!this._shouldInspectEvents || this._shouldInspectEvents() || hasScopedEvent));
      if (
        this._brokerPending.size > 0
        || this._trackedRequests.size > 0
        || (this.attachedTargets.size > 0 && line.includes('Target.detachedFromTarget'))
        || inspectEvents
        || (this._onTabBorrowChanged && line.includes('DSH.tabBorrowChanged'))
      ) {
        let parsed = null;
        try { parsed = JSON.parse(line); } catch { parsed = null; }
        if (parsed && typeof parsed === 'object' && parsed.id === undefined) {
          if (parsed.method === 'Target.detachedFromTarget') this.attachedTargets.delete(parsed.params?.sessionId);
          if (parsed.method === 'DSH.tabBorrowChanged' && this._onTabBorrowChanged) {
            try { this._onTabBorrowChanged(parsed.params); } catch { }
          }
          if (inspectEvents) {
            let consumed = false;
            try { consumed = this._onEvent(parsed) === true; } catch { }
            if (consumed) continue;
          }
        }
        if (parsed && typeof parsed === 'object' && parsed.id !== undefined) {
          if (this._brokerPending.has(parsed.id)) {
            const waiter = this._brokerPending.get(parsed.id);
            this._brokerPending.delete(parsed.id);
            clearTimeout(waiter.timer);
            if (parsed.error) {
              const msg = typeof parsed.error === 'string' ? parsed.error : (parsed.error.message || 'Extension command failed.');
              const err = new Error(msg);
              const codeMatch = /^([A-Z][A-Z0-9_]{2,}):/.exec(msg);
              if (codeMatch) err.code = codeMatch[1];
              else if (parsed.error.code !== undefined) err.code = String(parsed.error.code);
              waiter.reject(err);
            } else {
              waiter.resolve(parsed.result ?? {});
            }
            continue;
          }
          if (this._trackedRequests.has(parsed.id)) {
            const tracked = this._trackedRequests.get(parsed.id);
            this._trackedRequests.delete(parsed.id);
            if (!parsed.error) {
              if (tracked.method === 'Target.attachToTarget' && parsed.result?.sessionId && tracked.params?.targetId) {
                this.attachedTargets.set(parsed.result.sessionId, tracked.params.targetId);
              } else if (tracked.method === 'Target.detachFromTarget') {
                this.attachedTargets.delete(tracked.params?.sessionId);
              }
              if (tracked.method === 'Target.getTargets' && this._onListTargets) {
                parsed.result = this._onListTargets(parsed.result, tracked.hostSessionId);
                this.onmessage?.(JSON.stringify(parsed));
                continue;
              }
              if (tracked.method === 'DSH.requestTabBorrow' && this._onTabBorrowed) {
                const borrowedIds = extractBorrowedTabIds(parsed.result);
                if (borrowedIds.length) {
                  try { this._onTabBorrowed(borrowedIds, tracked.hostSessionId); } catch { }
                }
              } else if (tracked.method === 'DSH.returnTaskTabs' && this._onTabReturned) {
                const returnedIds = extractReturnedTabIds(parsed.result, tracked.params);
                if (returnedIds.length) {
                  try { this._onTabReturned(returnedIds, tracked.hostSessionId); } catch { }
                }
              }
            }
          }
        }
      }
      this.onmessage?.(line);
    }
  }
  sendObject(payload) {
    if (this.stream.destroyed) return;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('LineSocket expects a JSON object message.');
    }
    const { message: translatedMsg } = this._translateMessage(payload);
    const needsSession = Boolean(this.hostSessionId && this.hostSessionId !== 'default' && !Object.hasOwn(translatedMsg, 'hostSessionId'));
    const out = needsSession ? { ...translatedMsg, hostSessionId: this.hostSessionId } : translatedMsg;
    this._trackOutbound(out);
    this.stream.write(JSON.stringify(out) + '\n');
  }
  send(text) {
    if (this.stream.destroyed) return;
    if (text && typeof text === 'object') {
      this.sendObject(text);
      return;
    }
    const raw = String(text);
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('LineSocket expects a JSON object message.');
    }
    const { message, translated } = this._translateMessage(parsed);
    const needsSession = Boolean(this.hostSessionId && this.hostSessionId !== 'default' && !Object.hasOwn(message, 'hostSessionId'));
    if (needsSession) {
      message.hostSessionId = this.hostSessionId;
    }
    this._trackOutbound(message);
    if (!translated && !raw.includes('\n') && !raw.includes('\r')) {
      const trimmed = raw.trim();
      if (!needsSession) {
        this.stream.write(trimmed + '\n');
        return;
      }
      if (this._hostSessionSuffix && trimmed.length > 2 && trimmed[0] === '{' && trimmed[trimmed.length - 1] === '}' && Object.keys(parsed).length > 0) {
        this.stream.write(trimmed.slice(0, -1) + this._hostSessionSuffix);
        return;
      }
    }
    this.stream.write(JSON.stringify(message) + '\n');
  }
  sendBrokerCommand({ method, params = {}, sessionId, hostSessionId } = {}, timeoutMs = 15000) {
    if (this.stream.destroyed) {
      const err = new Error(`${BROKER_ERROR_CODES.EXTENSION_BROKER_FAILOVER}: Extension pipe is closed.`);
      err.code = BROKER_ERROR_CODES.EXTENSION_BROKER_FAILOVER;
      err.retried = false;
      return Promise.reject(err);
    }
    if (typeof method !== 'string' || !method) {
      return Promise.reject(new Error('INVALID_ARGUMENTS: method is required for broker command.'));
    }
    const cleanParams = params && typeof params === 'object' && !Array.isArray(params)
      ? (() => { const copy = { ...params }; delete copy.hostSessionId; return copy; })()
      : {};
    const id = 1_000_000_000 + (++this._brokerSeq);
    const { message: payload } = this._translateMessage({
      id,
      method,
      params: cleanParams,
      ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
      hostSessionId: (typeof hostSessionId === 'string' && hostSessionId.trim()) ? hostSessionId.trim().slice(0, 128) : (this.hostSessionId || 'default'),
    });
    const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(60000, Math.floor(timeoutMs)) : 15000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this._brokerPending.delete(id)) return;
        const err = new Error(`BROKER_COMMAND_TIMEOUT: Extension command ${method} timed out after ${waitMs}ms.`);
        err.code = 'BROKER_COMMAND_TIMEOUT';
        reject(err);
      }, waitMs);
      timer.unref?.();
      this._brokerPending.set(id, { resolve, reject, timer });
      try {
        this.stream.write(JSON.stringify(payload) + '\n');
      } catch (writeErr) {
        if (this._brokerPending.delete(id)) clearTimeout(timer);
        reject(writeErr);
      }
    });
  }
  sendNotification(method, params = {}) {
    if (this.stream.destroyed) return false;
    if (typeof method !== 'string' || !method) return false;
    try {
      this.stream.write(JSON.stringify({ method, params }) + '\n');
      return true;
    } catch {
      return false;
    }
  }
  close() {
    this._failBrokerPending();
    this.stream.destroy();
  }
}

// Virtual CDP socket used by Secondary harnesses to drive a Primary's connected
// browser extension over the authenticated broker pipe with identical Cdp semantics.
class SecondaryProxySocket {
  constructor({ browserId, broker }) {
    this.browserId = browserId;
    this.broker = broker;
    this.onmessage = null;
    this.onclose = null;
    this.closed = false;
    this.stream = { destroyed: false };
  }
  receiveEvent(event) {
    if (this.closed || !event || typeof event !== 'object') return;
    try {
      this.onmessage?.(JSON.stringify(event));
    } catch { }
  }
  sendObject(payload, timeoutMs) {
    if (this.closed) return;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('SecondaryProxySocket expects a JSON object message.');
    }
    const { id, method, params = {}, sessionId } = payload;
    if (typeof method !== 'string' || !method) return;
    const inferredTabId = extractBrokerTabId(params);
    const req = this.broker.sendCommand({
      browserId: this.browserId,
      method,
      params,
      ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
      ...(inferredTabId !== null ? { tabId: inferredTabId } : {}),
      ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs: Math.trunc(timeoutMs) } : {}),
      isWrite: isBrokerWriteMethod(method, params),
    });
    if (id === undefined) {
      void req.catch(() => {});
      return;
    }
    void req.then(
      result => {
        if (this.closed) return;
        this.onmessage?.(JSON.stringify({ id, result: result ?? {} }));
      },
      err => {
        if (this.closed) return;
        this.onmessage?.(JSON.stringify({
          id,
          error: {
            message: err?.message || String(err),
            ...(err?.code !== undefined ? { code: err.code } : {}),
          },
        }));
      },
    );
  }
  send(text) {
    if (this.closed) return;
    if (text && typeof text === 'object') {
      this.sendObject(text);
      return;
    }
    const parsed = JSON.parse(String(text));
    this.sendObject(parsed);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.stream.destroyed = true;
    try { this.onclose?.(); } catch { }
  }
}

// role is 'host' or 'server': each side signs both nonces, its own last.
// extension-host/host.mjs computes the same value (it runs on its own).
export function handshakeMac(secret, role, theirNonce, ownNonce) {
  return createHmac('sha256', secret).update(['dsh-wincu-browser', role, theirNonce, ownNonce].join('\n')).digest('hex');
}
const sameMac = (given, expected) => {
  if (typeof given !== 'string' || typeof expected !== 'string') return false;
  if (!/^[0-9a-f]+$/i.test(given) || !/^[0-9a-f]+$/i.test(expected)) return false;
  const a = Buffer.from(given, 'hex'), b = Buffer.from(expected, 'hex');
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
};

// Calls onBrowser({ socket, hello, hostDiag }) for each host that answers the challenge.
// While another server still holds the pipe (the previous tool server is
// stopping, or a second DSH runs), it retries until that one lets go — or when
// enableBrokerMux is true, attaches as an authenticated Secondary over the pipe.
const STATUS_DEDUPE_MS = 60000;
const PIPE_ACL_TIMEOUT_MS = 10000;
const LOCAL_NAMED_PIPE_RE = /^\\\\\.\\pipe\\([A-Za-z0-9._-]{1,128})$/;
const PIPE_ACL_HELPER_SCRIPT = fileURLToPath(new URL('../scripts/harden-named-pipe.ps1', import.meta.url));
const PIPE_ACL_OK_STATUSES = new Set(['updated', 'already_allowed', 'already_standard']);
const PIPE_ACL_SAFE_CODE_RE = /^[a-z_]+(?::\d{1,5})?$/;

function isLocalNamedPipePath(pipePath) {
  if (typeof pipePath !== 'string') return false;
  const match = LOCAL_NAMED_PIPE_RE.exec(pipePath);
  if (!match) return false;
  const name = match[1];
  return name !== '.' && name !== '..' && !name.includes('..');
}

// Ensures same-user non-elevated extension hosts can connect when the primary
// server runs elevated, without loosening WD/AN or blocking primary listening.
function ensureCurrentUserPipeAccess(pipePath, { expectedPid = process.pid, signal } = {}) {
  const done = (result) => ({ result: Promise.resolve(result), exited: Promise.resolve() });
  if (process.platform !== 'win32' || !isLocalNamedPipePath(pipePath)) {
    return done({ ok: true, status: 'not_applicable' });
  }
  if (!Number.isSafeInteger(expectedPid) || expectedPid <= 0) {
    return done({ ok: false, status: 'degraded', code: 'invalid_pid' });
  }
  if (signal?.aborted) {
    return done({ ok: false, status: 'aborted' });
  }
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const powershell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const ps51Modules = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
  const childEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^psmodulepath$/i.test(k)) childEnv[k] = v;
  }
  childEnv.PSModulePath = ps51Modules;
  let resolveExit;
  const exited = new Promise(r => { resolveExit = r; });
  const result = new Promise(resolve => {
    let settled = false;
    let aborted = false;
    let timedOut = false;
    let stdout = '';
    let childExited = false;
    let killGuardTimer = null;
    const markExited = () => {
      if (childExited) return;
      childExited = true;
      resolveExit();
    };
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(killGuardTimer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve(outcome);
    };
    let child;
    try {
      child = execFile(
        powershell,
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', PIPE_ACL_HELPER_SCRIPT, '-PipePath', pipePath, '-ExpectedPid', String(expectedPid)],
        {
          windowsHide: true,
          encoding: 'utf8',
          env: childEnv,
        },
        (_error, out) => {
          stdout = String(out ?? '');
        },
      );
    } catch {
      markExited();
      settled = true;
      resolve({ ok: false, status: 'degraded', code: 'helper_failed' });
      return;
    }
    const hasSpawnedPid = () => typeof child.pid === 'number' && child.pid > 0;
    let spawned = hasSpawnedPid();
    child.once('spawn', () => { spawned = true; });
    const onAbort = () => {
      aborted = true;
      try { child.kill(); } catch { }
      if (childExited) {
        finish({ ok: false, status: 'aborted' });
      } else if (!killGuardTimer) {
        // Bound the diagnostic promise without prematurely signaling process exit.
        killGuardTimer = setTimeout(() => finish({ ok: false, status: 'aborted' }), 2000);
        killGuardTimer.unref?.();
      }
    };
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { }
      if (childExited) {
        finish({ ok: false, status: 'degraded', code: 'helper_timeout' });
      } else if (!killGuardTimer) {
        killGuardTimer = setTimeout(() => finish({ ok: false, status: 'degraded', code: 'helper_timeout' }), 2000);
        killGuardTimer.unref?.();
      }
    }, PIPE_ACL_TIMEOUT_MS);
    timeoutTimer.unref?.();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    child.on('error', () => {
      // Only treat error as exited when spawn itself failed (never started).
      // A kill() error on a live child must keep waiting for real exit/close.
      if (!spawned && !hasSpawnedPid()) {
        markExited();
        finish(aborted ? { ok: false, status: 'aborted' } : { ok: false, status: 'degraded', code: 'helper_failed' });
      }
    });
    child.once('exit', markExited);
    child.once('close', () => {
      markExited();
      if (aborted) {
        finish({ ok: false, status: 'aborted' });
        return;
      }
      if (timedOut) {
        finish({ ok: false, status: 'degraded', code: 'helper_timeout' });
        return;
      }
      const lines = stdout.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      const lastLine = lines.length ? lines[lines.length - 1] : '';
      if (lastLine) {
        try {
          const parsed = JSON.parse(lastLine);
          if (parsed && typeof parsed === 'object') {
            const elevatedField = typeof parsed.elevated === 'boolean' ? { serverElevated: parsed.elevated } : {};
            if (parsed.ok === true && PIPE_ACL_OK_STATUSES.has(parsed.status)) {
              finish({ ok: true, status: parsed.status, ...elevatedField });
              return;
            }
            const code = typeof parsed.code === 'string' && PIPE_ACL_SAFE_CODE_RE.test(parsed.code)
              ? parsed.code
              : 'helper_failed';
            finish({ ok: false, status: 'degraded', code, ...elevatedField });
            return;
          }
        } catch { }
      }
      finish({ ok: false, status: 'degraded', code: 'helper_failed' });
    });
    child.unref?.();
  });
  return { result, exited };
}

export function serveExtension({
  pipe,
  secretFile,
  onBrowser,
  onError = () => { },
  onStatus = () => { },
  retryMs = 1000,
  helloTimeoutMs = HELLO_TIMEOUT_MS,
  hostSessionId = `primary-${randomBytes(6).toString('hex')}`,
  hostIdentity = null,
  enableBrokerMux = false,
  onSecondaryAttach = () => { },
  onPrimaryFailover = () => { },
  onBrokerCommand = null,
  tabLockTtlMs = DEFAULT_TAB_LOCK_TTL_MS,
}) {
  let closed = false, retry;
  let lastListenerKey = null, lastListenerAt = -STATUS_DEDUPE_MS;
  let lastHandshakeKey = null, lastHandshakeAt = -STATUS_DEDUPE_MS;
  let role = 'idle';
  let secondaryBroker = null;
  let listenGen = 0;
  let pipeAclAbort = null;
  let pipeAclState = null;
  let pipeAclPromise = Promise.resolve(null);
  let pipeAclExitPromise = Promise.resolve();
  let pipeAclSpawned = false;
  let closeDeferred = false;
  let closeDone = false;
  const pendingCloseCbs = [];

  const cancelPipeAcl = () => {
    listenGen++;
    if (pipeAclAbort) {
      const ac = pipeAclAbort;
      pipeAclAbort = null;
      try { ac.abort(); } catch { }
    }
  };

  const ownSessionId = String(hostSessionId || '').trim() || `primary-${randomBytes(6).toString('hex')}`;
  let ownIdentity = sanitizeBrokerHostIdentity(hostIdentity) ?? DEFAULT_PRIMARY_IDENTITY;
  const secondaryClients = new Map(); // sessionId -> stream
  const handshakeStreams = new Set(); // inbound streams not yet finished handshaking
  const secondaryIdentities = new Map(); // sessionId -> { id, name, shortName, custom }
  const secondarySessions = new Map(); // `${connId}\0${extSessionId}` -> { peerSessionId, connId, browserId, extSessionId }
  const proxiedBrowsers = new Map(); // browserId -> SecondaryProxySocket (Secondary role only)
  const connectedBrowsers = new Map(); // connId -> { connId, browserId, socket, hello, shareable }
  const tabLocks = new Map();         // tabId -> { hostSessionId, acquiredAt, expiresAt }
  const borrowedTabsBySession = new Map(); // sessionId -> Set<tabId>
  let browserConnSeq = 0;
  const sessionKey = (connId, extSessionId) => `${connId}\0${extSessionId}`;

  const buildHostIdentityPayload = () => {
    const primaryEntry = {
      id: ownIdentity.id,
      name: ownIdentity.name,
      shortName: ownIdentity.shortName,
      custom: Boolean(ownIdentity.custom),
      hostSessionId: ownSessionId,
      role: 'primary',
    };
    const activeSecondaryIds = new Set();
    for (const info of secondarySessions.values()) {
      if (info?.peerSessionId) activeSecondaryIds.add(info.peerSessionId);
    }
    const workingSecondaries = [];
    const idleSecondaries = [];
    for (const [sid, ident] of secondaryIdentities.entries()) {
      if (!secondaryClients.has(sid)) continue;
      const entry = {
        id: ident.id,
        name: ident.name,
        shortName: ident.shortName,
        custom: Boolean(ident.custom),
        hostSessionId: sid,
        role: 'secondary',
      };
      if (activeSecondaryIds.has(sid)) workingSecondaries.push(entry);
      else idleSecondaries.push(entry);
    }
    const allSecondaries = [...workingSecondaries, ...idleSecondaries];
    const totalHosts = 1 + allSecondaries.length;
    const hosts = [primaryEntry, ...allSecondaries.slice(0, Math.max(0, MAX_REPORTED_HOSTS - 1))];
    const overflowCount = Math.max(0, totalHosts - hosts.length);
    return { primary: primaryEntry, hosts, totalHosts, overflowCount };
  };

  const pushHostIdentityToBrowsers = (targetSocket = null) => {
    const payload = buildHostIdentityPayload();
    if (targetSocket) {
      targetSocket.sendNotification('DSH.hostIdentity', payload);
      return;
    }
    for (const entry of connectedBrowsers.values()) {
      if (entry.socket && !entry.socket.stream.destroyed) {
        entry.socket.sendNotification('DSH.hostIdentity', payload);
      }
    }
  };

  const broadcastToSecondaries = msg => {
    if (!secondaryClients.size) return;
    const line = JSON.stringify(msg) + '\n';
    for (const sock of secondaryClients.values()) {
      if (!sock.destroyed) {
        try { sock.write(line); } catch { }
      }
    }
  };

  const sendToSecondary = (peerSessionId, msg) => {
    const sock = secondaryClients.get(peerSessionId);
    if (!sock || sock.destroyed) return false;
    try {
      sock.write(JSON.stringify(msg) + '\n');
      return true;
    } catch {
      return false;
    }
  };

  const closeAllProxiedBrowsers = () => {
    if (!proxiedBrowsers.size) return;
    const list = [...proxiedBrowsers.values()];
    proxiedBrowsers.clear();
    for (const sock of list) {
      try { sock.close(); } catch { }
    }
  };

  const lockKeyOf = (tabId, connId = null) => (connId !== null && connId !== undefined ? `${connId}\0${tabId}` : tabId);
  const pruneExpiredLocks = () => {
    const now = Date.now();
    for (const [key, lock] of tabLocks.entries()) {
      if (lock.expiresAt <= now) tabLocks.delete(key);
    }
  };
  const anyConnHoldsBorrow = (sid, tabId, excludeConnId = null) => {
    const entryKey = `${String(sid || ownSessionId)}\0${tabId}`;
    for (const conn of connectedBrowsers.values()) {
      if (excludeConnId !== null && conn.connId === excludeConnId) continue;
      if (conn.socketBorrowed?.has(entryKey)) return true;
    }
    return false;
  };
  const otherSessionBorrowedTab = (sid, tabId, connId = null) => {
    if (connId !== null && connId !== undefined) {
      const conn = connectedBrowsers.get(connId);
      if (conn?.socketBorrowed) {
        const suffix = `\0${tabId}`;
        for (const entryKey of conn.socketBorrowed) {
          if (!entryKey.endsWith(suffix)) continue;
          const owner = entryKey.slice(0, -suffix.length);
          if (owner !== sid) return owner;
        }
      }
      // Also honor bare non-connection borrows registered directly via broker.registerBorrowedTab(sid, tabId).
      for (const [owner, set] of borrowedTabsBySession.entries()) {
        if (owner !== sid && set.has(tabId) && !anyConnHoldsBorrow(owner, tabId, connId)) {
          return owner;
        }
      }
      return null;
    }
    for (const [owner, set] of borrowedTabsBySession.entries()) {
      if (owner !== sid && set.has(tabId)) return owner;
    }
    return null;
  };
  const registerBorrowedTab = (sid, tabId, connId = null) => {
    if (!Number.isInteger(tabId) || tabId <= 0) throw new Error('Valid positive integer tabId is required.');
    const id = String(sid || ownSessionId);
    const conflict = otherSessionBorrowedTab(id, tabId, connId);
    if (conflict) return { ok: false, errorCode: BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION, owner: conflict };
    let set = borrowedTabsBySession.get(id);
    if (!set) { set = new Set(); borrowedTabsBySession.set(id, set); }
    set.add(tabId);
    return { ok: true, hostSessionId: id, tabId };
  };
  const unregisterBorrowedTab = (sid, tabId) => {
    const set = borrowedTabsBySession.get(String(sid || ownSessionId));
    return set ? set.delete(tabId) : false;
  };
  const canSessionUseBorrowedTab = (sid, tabId) => {
    const set = borrowedTabsBySession.get(String(sid || ''));
    return Boolean(set && set.has(tabId));
  };
  const acquireTabLock = (sid, tabId, ttlMs = tabLockTtlMs, connId = null) => {
    pruneExpiredLocks();
    const id = String(sid || ownSessionId);
    const borrowOwner = otherSessionBorrowedTab(id, tabId, connId);
    if (borrowOwner) {
      return { ok: false, errorCode: BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION, owner: borrowOwner, reason: 'borrowed_by_other_session' };
    }
    const key = lockKeyOf(tabId, connId);
    const existing = tabLocks.get(key) ?? (connId !== null && connId !== undefined ? tabLocks.get(tabId) : null);
    if (existing && existing.hostSessionId !== id) {
      return { ok: false, errorCode: BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION, owner: existing.hostSessionId, reason: 'locked_by_other_session' };
    }
    const now = Date.now();
    const lease = {
      hostSessionId: id,
      acquiredAt: existing ? existing.acquiredAt : now,
      expiresAt: now + Math.max(1000, Number.isFinite(ttlMs) ? ttlMs : tabLockTtlMs),
    };
    tabLocks.set(key, lease);
    return { ok: true, lease: { ...lease } };
  };
  const releaseTabLock = (sid, tabId, connId = null) => {
    const id = String(sid || ownSessionId);
    let released = false;
    const key = lockKeyOf(tabId, connId);
    const existing = tabLocks.get(key);
    if (existing && existing.hostSessionId === id) {
      tabLocks.delete(key);
      released = true;
    }
    if (connId !== null && connId !== undefined) {
      const bare = tabLocks.get(tabId);
      if (bare && bare.hostSessionId === id && !anyConnHoldsBorrow(id, tabId, connId)) {
        tabLocks.delete(tabId);
        released = true;
      }
    }
    return released;
  };
  const releaseAllForSession = sid => {
    for (const [key, lock] of tabLocks.entries()) {
      if (lock.hostSessionId === sid) tabLocks.delete(key);
    }
    borrowedTabsBySession.delete(sid);
  };

  const emitStatus = status => {
    const now = Date.now();
    if (status.state === 'handshake_error') {
      const key = `${status.reason ?? ''}|${status.errorCode ?? ''}`;
      if (key === lastHandshakeKey && (now - lastHandshakeAt) < STATUS_DEDUPE_MS) return;
      lastHandshakeKey = key;
      lastHandshakeAt = now;
    } else {
      const key = `${status.state ?? ''}|${status.errorCode ?? ''}|${status.reason ?? ''}`;
      if (key === lastListenerKey && (now - lastListenerAt) < STATUS_DEDUPE_MS) return;
      lastListenerKey = key;
      lastListenerAt = now;
    }
    try { onStatus({ ...status, at: new Date(now).toISOString() }); } catch { }
  };

  const assertNoBorrowConflict = (sid, params, connId = null) => {
    const candidateIds = [];
    if (Array.isArray(params?.tabs)) {
      for (const item of params.tabs) {
        const candidateId = Number.isInteger(item) ? item : item?.tabId;
        if (Number.isInteger(candidateId) && candidateId > 0) candidateIds.push(candidateId);
      }
    }
    if (Array.isArray(params?.tabIds)) {
      for (const candidateId of params.tabIds) {
        if (Number.isInteger(candidateId) && candidateId > 0) candidateIds.push(candidateId);
      }
    }
    if (Number.isInteger(params?.tabId) && params.tabId > 0) {
      candidateIds.push(params.tabId);
    }
    for (const candidateId of candidateIds) {
      const conflict = otherSessionBorrowedTab(sid, candidateId, connId);
      if (conflict) {
        const err = new Error(`${BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION}: Tab ${candidateId} is in use by another session`);
        err.code = BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION;
        throw err;
      }
    }
  };

  const resolveTargetBrowser = (cmd, { allowMissing = false, shareableOnly = false } = {}) => {
    const allLive = [...connectedBrowsers.values()].filter(entry => entry.socket && !entry.socket.stream.destroyed);
    if (!allLive.length) {
      if (allowMissing) return null;
      const err = new Error('EXTENSION_DISCONNECTED: No connected browser extension available to route broker command.');
      err.code = 'EXTENSION_DISCONNECTED';
      throw err;
    }
    const live = shareableOnly ? allLive.filter(entry => entry.shareable === true) : allLive;
    if (!live.length) {
      if (allowMissing) return null;
      const err = new Error('EXTENSION_UPGRADE_REQUIRED: Connected browser extension does not support multi-client brokerMux (v0.2.0+ required).');
      err.code = 'EXTENSION_UPGRADE_REQUIRED';
      throw err;
    }
    if (typeof cmd?.browserId === 'string' && cmd.browserId.trim()) {
      const want = cmd.browserId.trim();
      const exact = live.find(entry => entry.browserId === want) ?? null;
      if (exact) return exact;
      if (!want.startsWith('ext-conn-')) {
        const byProfile = live.filter(entry => entry.hello?.extension?.profile === want);
        if (byProfile.length === 1) return byProfile[0];
        if (byProfile.length > 1) {
          if (allowMissing) return null;
          const err = new Error(`BROWSER_AMBIGUOUS: Multiple live connections share profile "${want}"; specify connection browserId.`);
          err.code = 'BROWSER_AMBIGUOUS';
          throw err;
        }
      }
      if (allowMissing) return null;
      const err = new Error(`BROWSER_NOT_FOUND: Requested extension browser "${want}" is not connected.`);
      err.code = 'BROWSER_NOT_FOUND';
      throw err;
    }
    if (live.length === 1) return live[0];
    if (allowMissing) return null;
    const err = new Error('BROWSER_AMBIGUOUS: Multiple browser extensions are connected; specify browserId.');
    err.code = 'BROWSER_AMBIGUOUS';
    throw err;
  };

  const defaultRouteBrokerCommand = async (cmd, target) => {
    const resolvedTarget = target ?? resolveTargetBrowser(cmd);
    const result = await resolvedTarget.socket.sendBrokerCommand(
      {
        method: cmd.method,
        params: cmd.params ?? {},
        sessionId: cmd.sessionId,
        hostSessionId: cmd.hostSessionId,
      },
      cmd.timeoutMs,
    );
    return { result, target: resolvedTarget };
  };

  // Older extensions do not report leases. Add only positive broker evidence
  // for this connection, never an owner id or an inference from "attached".
  const markForeignLeases = (result, sid, connId) => {
    if (!Array.isArray(result?.targetInfos)) return result;
    pruneExpiredLocks();
    const foreign = new Set(sid !== ownSessionId ? connectedBrowsers.get(connId)?.socket.attachedTargets.values() : []);
    for (const entry of secondarySessions.values()) {
      if (entry.connId === connId && entry.peerSessionId !== sid && entry.targetId) foreign.add(entry.targetId);
    }
    return { ...result, targetInfos: result.targetInfos.map(info => {
      if (!info || info.leasedElsewhere) return info;
      const id = extractBrokerTabId(info);
      const lock = id && (tabLocks.get(lockKeyOf(id, connId)) ?? tabLocks.get(id));
      if (foreign.has(info.targetId) || (lock && lock.hostSessionId !== sid) ||
          (id && otherSessionBorrowedTab(sid, id, connId))) return { ...info, leasedElsewhere: true };
      return info;
    }) };
  };

  const executePrimaryBrokerCommand = async (sid, cmd, callerStream = null) => {
    const isSecondaryCaller = sid !== ownSessionId;
    if (isSecondaryCaller && PRIMARY_ONLY_EXTENSION_METHODS.has(cmd?.method)) {
      const err = new Error(`PRIMARY_ONLY_CAPABILITY: "${cmd.method}" is restricted to the Primary host session.`);
      err.code = 'PRIMARY_ONLY_CAPABILITY';
      throw err;
    }
    const cleanParams = cmd?.params && typeof cmd.params === 'object' && !Array.isArray(cmd.params)
      ? (() => { const copy = { ...cmd.params }; delete copy.hostSessionId; return copy; })()
      : cmd?.params;
    const boundCmd = { ...cmd, params: cleanParams, hostSessionId: sid };
    const target = resolveTargetBrowser(boundCmd, {
      allowMissing: typeof onBrokerCommand === 'function',
      shareableOnly: isSecondaryCaller,
    });
    const expectedConnId = target?.connId ?? null;
    if (isSecondaryCaller && typeof cmd?.sessionId === 'string' && cmd.sessionId) {
      const owner = expectedConnId !== null ? secondarySessions.get(sessionKey(expectedConnId, cmd.sessionId)) : null;
      if (!owner || owner.peerSessionId !== sid) {
        const err = new Error(`${BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION}: Session is not owned by this host session on the target browser.`);
        err.code = BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION;
        throw err;
      }
    }
    if (isSecondaryCaller && cmd?.method === 'Target.detachFromTarget') {
      const detachSid = typeof cleanParams?.sessionId === 'string' ? cleanParams.sessionId : '';
      const owner = (detachSid && expectedConnId !== null) ? secondarySessions.get(sessionKey(expectedConnId, detachSid)) : null;
      if (!owner || owner.peerSessionId !== sid) {
        const err = new Error(`${BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION}: Cannot detach a session not owned by this host session.`);
        err.code = BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION;
        throw err;
      }
    }
    const effectiveTabId = Number.isInteger(cmd?.tabId) ? cmd.tabId : extractBrokerTabId(cleanParams);
    if (Number.isInteger(effectiveTabId)) {
      const lock = acquireTabLock(sid, effectiveTabId, tabLockTtlMs, expectedConnId);
      if (!lock.ok) {
        const err = new Error(`${BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION}: Tab ${effectiveTabId} is in use by another session`);
        err.code = BROKER_ERROR_CODES.TAB_LEASED_BY_OTHER_SESSION;
        throw err;
      }
    }
    if (cmd?.method === 'DSH.requestTabBorrow') {
      assertNoBorrowConflict(sid, cleanParams, expectedConnId);
    }
    let result;
    if (typeof onBrokerCommand === 'function') {
      result = await onBrokerCommand(boundCmd);
    } else {
      const routed = await defaultRouteBrokerCommand(boundCmd, target);
      result = routed.result;
    }
    const callerAlive = !isSecondaryCaller || (
      callerStream
        ? (secondaryClients.get(sid) === callerStream && !callerStream.destroyed)
        : secondaryClients.has(sid)
    );
    const targetAlive = Boolean(
      target
      && expectedConnId !== null
      && connectedBrowsers.get(expectedConnId) === target
      && target.socket
      && !target.socket.stream.destroyed
    );
    if (!callerAlive) {
      // Secondary disconnected while command was in flight: clean up late attach / borrow
      // on the exact originating connection so no debugger bar or lease stays orphaned.
      if (cmd?.method === 'Target.attachToTarget' && typeof result?.sessionId === 'string' && result.sessionId && targetAlive) {
        const lateKey = sessionKey(expectedConnId, result.sessionId);
        if (!secondarySessions.has(lateKey)) {
          void target.socket.sendBrokerCommand({
            method: 'Target.detachFromTarget',
            params: { sessionId: result.sessionId },
            hostSessionId: sid,
          }, 3000).catch(() => {});
        }
      } else if (cmd?.method === 'DSH.requestTabBorrow') {
        const lateBorrowed = extractBorrowedTabIds(result);
        if (lateBorrowed.length && targetAlive) {
          void target.socket.sendBrokerCommand({
            method: 'DSH.returnTaskTabs',
            params: { tabIds: lateBorrowed },
            hostSessionId: sid,
          }, 3000).catch(() => {});
        }
      }
      const err = new Error(`${BROKER_ERROR_CODES.BROKER_CLOSED}: Secondary session disconnected before command completed.`);
      err.code = BROKER_ERROR_CODES.BROKER_CLOSED;
      throw err;
    }
    if (isSecondaryCaller && targetAlive) {
      if (cmd?.method === 'Target.attachToTarget' && typeof result?.sessionId === 'string' && result.sessionId) {
        const hadActive = [...secondarySessions.values()].some(info => info.peerSessionId === sid);
        secondarySessions.set(sessionKey(expectedConnId, result.sessionId), {
          peerSessionId: sid,
          connId: expectedConnId,
          browserId: target.browserId,
          extSessionId: result.sessionId,
          targetId: cleanParams?.targetId,
        });
        if (!hadActive && secondaryClients.size >= MAX_REPORTED_HOSTS) pushHostIdentityToBrowsers();
      } else if (cmd?.method === 'Target.detachFromTarget' && typeof cleanParams?.sessionId === 'string') {
        secondarySessions.delete(sessionKey(expectedConnId, cleanParams.sessionId));
      }
    }
    if (cmd?.method === 'DSH.requestTabBorrow') {
      for (const borrowedId of extractBorrowedTabIds(result)) {
        if (target?.onTabBorrowed) target.onTabBorrowed(borrowedId, sid);
        else registerBorrowedTab(sid, borrowedId, expectedConnId);
      }
    } else if (cmd?.method === 'DSH.returnTaskTabs') {
      for (const returnedId of extractReturnedTabIds(result, cleanParams)) {
        if (target?.onTabReturned) {
          target.onTabReturned(returnedId, sid);
        } else {
          unregisterBorrowedTab(sid, returnedId);
          releaseTabLock(sid, returnedId, expectedConnId);
        }
      }
    }
    return cmd.method === 'Target.getTargets' ? markForeignLeases(result, sid, expectedConnId) : result;
  };

  const attachSecondaryStream = (stream, peerSessionId, initialRemainder, peerIdentity = null) => {
    secondaryClients.set(peerSessionId, stream);
    secondaryIdentities.set(peerSessionId, peerIdentity ?? DEFAULT_SECONDARY_IDENTITY);
    pushHostIdentityToBrowsers();
    stream.once('close', () => {
      if (secondaryClients.get(peerSessionId) === stream) secondaryClients.delete(peerSessionId);
      secondaryIdentities.delete(peerSessionId);
      // Detach any extension debugger sessions still held by the departing Secondary on their exact connection.
      for (const [key, info] of [...secondarySessions.entries()]) {
        if (info.peerSessionId !== peerSessionId) continue;
        secondarySessions.delete(key);
        const browser = connectedBrowsers.get(info.connId);
        if (browser?.socket && !browser.socket.stream.destroyed) {
          void browser.socket.sendBrokerCommand({
            method: 'Target.detachFromTarget',
            params: { sessionId: info.extSessionId },
            hostSessionId: peerSessionId,
          }, 3000).catch(() => {});
        }
      }
      // Return any tabs borrowed by the departing Secondary on each originating browser connection.
      const prefix = `${peerSessionId}\0`;
      for (const browser of connectedBrowsers.values()) {
        if (!browser.socketBorrowed?.size) continue;
        const toReturn = [];
        for (const entryKey of [...browser.socketBorrowed]) {
          if (!entryKey.startsWith(prefix)) continue;
          const tid = Number(entryKey.slice(prefix.length));
          browser.socketBorrowed.delete(entryKey);
          if (Number.isInteger(tid) && tid > 0) toReturn.push(tid);
        }
        if (toReturn.length && browser.socket && !browser.socket.stream.destroyed) {
          void browser.socket.sendBrokerCommand({
            method: 'DSH.returnTaskTabs',
            params: { tabIds: toReturn },
            hostSessionId: peerSessionId,
          }, 3000).catch(() => {});
        }
      }
      releaseAllForSession(peerSessionId);
      pushHostIdentityToBrowsers();
    });
    let secBuf = initialRemainder || '';
    const handleLine = async line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'broker-host-identity') {
        const nextIdentity = sanitizeBrokerHostIdentity(msg.hostIdentity);
        if (nextIdentity) {
          secondaryIdentities.set(peerSessionId, nextIdentity);
          pushHostIdentityToBrowsers();
        }
        return;
      }
      if (msg.type === 'broker-release-tab' && Number.isInteger(msg.tabId)) {
        releaseTabLock(peerSessionId, msg.tabId);
        return;
      }
      if (msg.type !== 'broker-command') return;
      try {
        const result = await executePrimaryBrokerCommand(peerSessionId, {
          tabId: msg.tabId,
          ...(typeof msg.sessionId === 'string' && msg.sessionId ? { sessionId: msg.sessionId } : {}),
          ...(typeof msg.browserId === 'string' && msg.browserId ? { browserId: msg.browserId } : {}),
          ...(Number.isFinite(msg.timeoutMs) ? { timeoutMs: msg.timeoutMs } : {}),
          method: msg.method,
          params: msg.params,
          isWrite: Boolean(msg.isWrite),
        }, stream);
        if (!closed && !stream.destroyed) {
          stream.write(JSON.stringify({ type: 'broker-response', id: msg.id, ok: true, result }) + '\n');
        }
      } catch (err) {
        if (!closed && !stream.destroyed) {
          stream.write(JSON.stringify({
            type: 'broker-response',
            id: msg.id,
            ok: false,
            ...brokerFailure(err),
          }) + '\n');
        }
      }
    };
    const pump = chunk => {
      secBuf += chunk;
      for (let idx = secBuf.indexOf('\n'); idx >= 0; idx = secBuf.indexOf('\n')) {
        const line = secBuf.slice(0, idx);
        secBuf = secBuf.slice(idx + 1);
        if (line.trim()) void handleLine(line);
      }
    };
    stream.on('data', pump);
    if (secBuf) queueMicrotask(() => pump(''));
    // Announce already-connected shareable (brokerMux:1 + tabPolicy) extension browsers.
    for (const entry of connectedBrowsers.values()) {
      if (entry.shareable === true && entry.socket && !entry.socket.stream.destroyed) {
        sendToSecondary(peerSessionId, {
          type: 'broker-browser-connected',
          browserId: entry.browserId,
          hello: sanitizeAnnouncedExtensionHello(entry.hello),
        });
      }
    }
    try {
      onSecondaryAttach({
        hostSessionId: peerSessionId,
        socket: stream,
        hostIdentity: secondaryIdentities.get(peerSessionId),
      });
    } catch { }
  };

  const setHostIdentity = nextIdentity => {
    const safe = sanitizeBrokerHostIdentity(nextIdentity);
    if (!safe) return false;
    ownIdentity = safe;
    if (secondaryBroker && secondaryBroker.role === 'secondary') {
      return secondaryBroker.updateHostIdentity(safe);
    }
    pushHostIdentityToBrowsers();
    return true;
  };

  const brokerApi = Object.freeze({
    get role() { return secondaryBroker ? secondaryBroker.role : role; },
    get hostSessionId() { return ownSessionId; },
    registerBorrowedTab,
    unregisterBorrowedTab,
    canSessionUseBorrowedTab,
    acquireTabLock,
    releaseTabLock,
    getSecondaryCount: () => secondaryClients.size,
    getConnectedHosts: () => buildHostIdentityPayload().hosts,
    setHostIdentity,
    sendCommand: async cmd => {
      if (secondaryBroker && secondaryBroker.role === 'secondary') {
        return secondaryBroker.sendCommand(cmd);
      }
      return executePrimaryBrokerCommand(ownSessionId, cmd);
    },
  });

  const server = net.createServer(stream => {
    if (closed) {
      stream.destroy();
      return;
    }
    handshakeStreams.add(stream);
    const nonce = randomBytes(32).toString('hex');
    let buffer = '', settled = false;
    stream.setEncoding('utf8');
    const finishHandshake = () => {
      if (settled) return false;
      settled = true;
      handshakeStreams.delete(stream);
      clearTimeout(timer);
      stream.off('data', onData);
      stream.off('close', onEarlyEnd);
      stream.off('error', onEarlyEnd);
      return true;
    };
    const onEarlyEnd = () => { finishHandshake(); };
    stream.on('error', () => { });
    stream.once('close', onEarlyEnd);
    stream.once('error', onEarlyEnd);
    const timer = setTimeout(() => {
      if (!finishHandshake()) return;
      emitStatus({ state: 'handshake_error', reason: 'hello_timeout', errorCode: 'ETIMEDOUT' });
      stream.destroy();
    }, helloTimeoutMs);
    const onData = chunk => {
      if (closed) {
        finishHandshake();
        stream.destroy();
        return;
      }
      buffer += chunk;
      const at = buffer.indexOf('\n');
      if (at < 0) {
        if (buffer.length > 65536) {
          if (!finishHandshake()) return;
          emitStatus({ state: 'handshake_error', reason: 'hello_invalid', errorCode: 'EINVAL' });
          stream.destroy();
        }
        return;
      }
      if (at > 65536) {
        if (!finishHandshake()) return;
        emitStatus({ state: 'handshake_error', reason: 'hello_invalid', errorCode: 'EINVAL' });
        stream.destroy();
        return;
      }
      if (!finishHandshake()) return;
      let hello, secret;
      try {
        hello = JSON.parse(buffer.slice(0, at));
        if (!hello || typeof hello !== 'object' || Array.isArray(hello)) throw new Error('non-object hello');
      } catch {
        emitStatus({ state: 'handshake_error', reason: 'hello_invalid', errorCode: 'EINVAL' });
        stream.destroy();
        return;
      }
      try {
        secret = readVerifiedSecretFile(secretFile);
      } catch (error) {
        emitStatus({ state: 'handshake_error', reason: 'secret_unreadable', errorCode: safeErrorCode(error?.fsCode ?? error?.code, 'EIO') });
        stream.destroy();
        return;
      }
      const peerNonce = typeof hello.nonce === 'string' && /^[0-9a-f]{64}$/.test(hello.nonce) ? hello.nonce : null;

      // Secondary broker multiplex handshake (authenticated with same per-user secret)
      if (hello.type === 'hello' && hello.role === 'secondary') {
        const peerSessionId = typeof hello.hostSessionId === 'string' && hello.hostSessionId.trim()
          ? hello.hostSessionId.trim().slice(0, 128)
          : '';
        const secOk = Boolean(peerNonce) &&
          Boolean(peerSessionId) &&
          peerSessionId !== ownSessionId &&
          !secondaryClients.has(peerSessionId) &&
          secondaryClients.size < MAX_SECONDARY_CLIENTS &&
          sameMac(hello.mac, brokerHandshakeMac(secret, 'secondary', nonce, peerNonce));
        if (!secOk) {
          secret.fill(0);
          emitStatus({ state: 'handshake_error', reason: 'auth_denied' });
          stream.end(JSON.stringify({ type: 'denied', reason: 'auth_denied' }) + '\n');
          return;
        }
        const peerIdentity = sanitizeBrokerHostIdentity(hello.hostIdentity);
        const serverMac = brokerHandshakeMac(secret, 'server-secondary', peerNonce, nonce);
        secret.fill(0);
        lastHandshakeKey = null;
        stream.write(JSON.stringify({
          type: 'welcome',
          role: 'secondary',
          brokerVersion: BROKER_VERSION,
          browserProxy: true,
          hostSessionId: peerSessionId,
          mac: serverMac,
        }) + '\n');
        attachSecondaryStream(stream, peerSessionId, buffer.slice(at + 1), peerIdentity);
        return;
      }

      // Standard native-messaging host handshake (100% compatible with browser-host.cs & host.mjs)
      const hostOk = hello.type === 'hello' && Boolean(peerNonce) && sameMac(hello.mac, handshakeMac(secret, 'host', nonce, peerNonce));
      if (!hostOk) {
        secret.fill(0);
        emitStatus({ state: 'handshake_error', reason: 'auth_denied' });
        stream.end(JSON.stringify({ type: 'denied' }) + '\n');
        return;
      }
      const serverMac = handshakeMac(secret, 'server', peerNonce, nonce);
      secret.fill(0);
      lastHandshakeKey = null;
      stream.write(JSON.stringify({ type: 'welcome', mac: serverMac, hostSessionId: ownSessionId }) + '\n');
      const hostDiag = sanitizeHostDiag(hello.hostDiag ?? hello.extension?.hostDiag);
      const connId = ++browserConnSeq;
      // Connection-unique broker wire ID prevents overlapping reconnects on the same profile from colliding.
      const browserId = `ext-conn-${connId}`;
      const shareable = isShareableExtensionHello(hello);
      const socketBorrowed = new Set(); // `${sid}\0${tabId}` on THIS physical browser connection
      const onTabBorrowed = (tabIdOrList, sid = ownSessionId) => {
        const items = Array.isArray(tabIdOrList) ? tabIdOrList : [tabIdOrList];
        const results = [];
        for (const item of items) {
          const tid = Number.isInteger(item) ? item : item?.tabId;
          if (!Number.isInteger(tid) || tid <= 0) continue;
          const effectiveSid = String(sid || ownSessionId);
          const res = registerBorrowedTab(effectiveSid, tid, connId);
          // Always record a SW-confirmed borrow on this connection so disconnect returns it
          // even if another browser connection independently has the same numeric tabId.
          socketBorrowed.add(`${effectiveSid}\0${tid}`);
          results.push(res);
        }
        return Array.isArray(tabIdOrList) ? results : (results[0] ?? { ok: false });
      };
      const onTabReturned = (tabIdOrList, sid = ownSessionId) => {
        const items = Array.isArray(tabIdOrList) ? tabIdOrList : [tabIdOrList];
        let removed = 0;
        for (const item of items) {
          const tid = Number.isInteger(item) ? item : item?.tabId;
          if (!Number.isInteger(tid) || tid <= 0) continue;
          const effectiveSid = String(sid || ownSessionId);
          const deletedHere = socketBorrowed.delete(`${effectiveSid}\0${tid}`);
          releaseTabLock(effectiveSid, tid, connId);
          if (!anyConnHoldsBorrow(effectiveSid, tid, connId)) {
            if (unregisterBorrowedTab(effectiveSid, tid) || deletedHere) removed++;
          } else if (deletedHere) {
            removed++;
          }
        }
        return removed;
      };
      let socket = null;
      const onTabBorrowChanged = (params, rawSid) => {
        if (!params || typeof params !== 'object') return;
        const action = params.action;
        const rawIds = Array.isArray(params.tabIds)
          ? params.tabIds
          : (Number.isInteger(params.tabId) ? [params.tabId] : []);
        const tabIds = rawIds.filter(id => Number.isInteger(id) && id > 0);
        if (!tabIds.length) return;
        const effectiveSid = (!rawSid || (rawSid === 'default' && !secondaryClients.has('default')))
          ? ownSessionId
          : rawSid;
        if (action === 'borrowed' || action === 'approved') {
          // Never resurrect an offline Secondary owner when a pending approval completes late.
          if (effectiveSid !== ownSessionId && !secondaryClients.has(effectiveSid)) {
            if (socket && !socket.stream.destroyed) {
              void socket.sendBrokerCommand({
                method: 'DSH.returnTaskTabs',
                params: { tabIds },
                hostSessionId: effectiveSid,
              }, 3000).catch(() => {});
            }
            return;
          }
          onTabBorrowed(tabIds, effectiveSid);
        } else if (action === 'returned' || action === 'revoked') {
          if (rawSid) {
            onTabReturned(tabIds, effectiveSid);
          } else {
            for (const tid of tabIds) {
              const owner = otherSessionBorrowedTab('', tid, connId) || effectiveSid;
              onTabReturned(tid, owner);
            }
          }
        }
      };
      socket = new LineSocket(stream, buffer.slice(at + 1), {
        hostSessionId: ownSessionId,
        onListTargets: (result, sid) => markForeignLeases(result, sid || ownSessionId, connId),
        onBeforeBorrow: (params, sid) => assertNoBorrowConflict(sid || ownSessionId, params, connId),
        onTabBorrowed,
        onTabReturned,
        shouldInspectEvents: () => shareable && secondaryClients.size > 0,
        onEvent: parsed => {
          if (!parsed || typeof parsed !== 'object') return false;
          if (parsed.method === 'DSH.tabBorrowChanged' || parsed.method === 'DSH.downloadUpdated') {
            const outerRaw = parsed.params?.hostSessionId;
            const recRaw = parsed.params?.record?.hostSessionId;
            const outerSid = typeof outerRaw === 'string' && outerRaw.trim() ? outerRaw.trim().slice(0, 128) : '';
            const recSid = typeof recRaw === 'string' && recRaw.trim() ? recRaw.trim().slice(0, 128) : '';
            // Contradictory outer vs record owner attribution must never fall back to Primary.
            if (outerSid && recSid && outerSid !== recSid) return true;
            const ownerSid = outerSid || recSid;
            if (parsed.method === 'DSH.tabBorrowChanged') {
              // Check attribution before changing the lease, but still return late approvals.
              try { onTabBorrowChanged(parsed.params, ownerSid); } catch { return true; }
            }
            if (!ownerSid || ownerSid === ownSessionId || (ownerSid === 'default' && !secondaryClients.has('default'))) {
              return false;
            }
            if (shareable && secondaryClients.has(ownerSid)) {
              sendToSecondary(ownerSid, { type: 'broker-browser-event', browserId, event: parsed });
            }
            // Offline or unshareable foreign owner is consumed/dropped rather than leaking into Primary.
            return true;
          }
          if (parsed.method === 'DSH.capabilitiesUpdated' && parsed.params && typeof parsed.params === 'object') {
            const entry = connectedBrowsers.get(connId);
            if (entry?.hello?.extension && typeof entry.hello.extension === 'object') {
              if (Array.isArray(parsed.params.grantedOptionalPermissions)) {
                entry.hello.extension.grantedOptionalPermissions = parsed.params.grantedOptionalPermissions.filter(p => typeof p === 'string');
              }
              if (parsed.params.downloadTracking === 0 || parsed.params.downloadTracking === 1) {
                entry.hello.extension.downloadTracking = parsed.params.downloadTracking;
              }
              if (parsed.params.contextInbox === 0 || parsed.params.contextInbox === 1) {
                entry.hello.extension.contextInbox = parsed.params.contextInbox;
              }
            }
            if (entry?.shareable === true && secondaryClients.size > 0) {
              const safePerms = Array.isArray(parsed.params.grantedOptionalPermissions)
                ? parsed.params.grantedOptionalPermissions.filter(p => typeof p === 'string' && p !== 'contextMenus')
                : undefined;
              const safeParams = {
                ...(safePerms !== undefined ? { grantedOptionalPermissions: safePerms } : {}),
                ...(parsed.params.downloadTracking === 0 || parsed.params.downloadTracking === 1 ? { downloadTracking: parsed.params.downloadTracking } : {}),
                contextInbox: 0,
              };
              broadcastToSecondaries({
                type: 'broker-browser-event',
                browserId,
                event: { method: 'DSH.capabilitiesUpdated', params: safeParams },
              });
            }
            return false;
          }
          if (!shareable || !secondaryClients.size) return false;
          if (parsed.method === 'Target.detachedFromTarget' && typeof parsed.params?.sessionId === 'string') {
            const key = sessionKey(connId, parsed.params.sessionId);
            const owner = secondarySessions.get(key);
            if (owner) {
              secondarySessions.delete(key);
              sendToSecondary(owner.peerSessionId, { type: 'broker-browser-event', browserId, event: parsed });
              return true;
            }
            return false;
          }
          if (typeof parsed.sessionId === 'string' && parsed.sessionId) {
            const owner = secondarySessions.get(sessionKey(connId, parsed.sessionId));
            if (owner) {
              if (parsed.method === 'Target.attachedToTarget' && typeof parsed.params?.sessionId === 'string' && parsed.params.sessionId) {
                secondarySessions.set(sessionKey(connId, parsed.params.sessionId), {
                  peerSessionId: owner.peerSessionId,
                  connId,
                  browserId,
                  extSessionId: parsed.params.sessionId,
                });
              }
              sendToSecondary(owner.peerSessionId, { type: 'broker-browser-event', browserId, event: parsed });
              return true;
            }
            return false;
          }
          if (BROKER_BROADCAST_EVENTS.has(parsed.method)) {
            broadcastToSecondaries({ type: 'broker-browser-event', browserId, event: parsed });
          }
          return false;
        },
      });
      connectedBrowsers.set(connId, { connId, browserId, socket, hello, shareable, socketBorrowed, onTabBorrowed, onTabReturned });
      pushHostIdentityToBrowsers(socket);
      if (shareable) {
        broadcastToSecondaries({
          type: 'broker-browser-connected',
          browserId,
          hello: sanitizeAnnouncedExtensionHello(hello),
        });
      }
      stream.once('close', () => {
        connectedBrowsers.delete(connId);
        for (const [key, info] of [...secondarySessions.entries()]) {
          if (info.connId === connId) secondarySessions.delete(key);
        }
        if (shareable) {
          broadcastToSecondaries({ type: 'broker-browser-disconnected', browserId });
        }
        for (const entryKey of socketBorrowed) {
          const sep = entryKey.lastIndexOf('\0');
          if (sep > 0) {
            const sid = entryKey.slice(0, sep);
            const tid = Number(entryKey.slice(sep + 1));
            if (Number.isInteger(tid) && tid > 0) {
              releaseTabLock(sid, tid, connId);
              if (!anyConnHoldsBorrow(sid, tid, connId)) {
                unregisterBorrowedTab(sid, tid);
              }
            }
          }
        }
        socketBorrowed.clear();
      });
      onBrowser({
        socket,
        hello,
        ...(hostDiag ? { hostDiag } : {}),
        broker: brokerApi,
        onTabBorrowed,
        onTabReturned,
      });
    };
    stream.on('data', onData);
    stream.write(JSON.stringify({ type: 'challenge', nonce, brokerVersion: BROKER_VERSION, supportsSecondary: true }) + '\n');
  });

  const scheduleRetry = (delayMs = retryMs) => {
    if (closed) return;
    clearTimeout(retry);
    retry = setTimeout(() => { if (!closed) server.listen(pipe); }, delayMs);
    retry.unref?.();
  };

  const tryAttachSecondary = async () => {
    if (closed || secondaryBroker) return;
    const client = createExtensionBroker({
      pipePath: pipe,
      secretFile,
      hostSessionId: ownSessionId,
      hostIdentity: ownIdentity,
      helloTimeoutMs,
      secondaryOnly: true,
      onBrokerEvent: msg => {
        if (closed || secondaryBroker !== client || !msg || typeof msg !== 'object') return;
        const bid = typeof msg.browserId === 'string' ? msg.browserId : '';
        if (!bid) return;
        if (msg.type === 'broker-browser-connected') {
          const existing = proxiedBrowsers.get(bid);
          if (existing) {
            proxiedBrowsers.delete(bid);
            existing.close();
          }
          const proxySocket = new SecondaryProxySocket({ browserId: bid, broker: client });
          proxiedBrowsers.set(bid, proxySocket);
          onBrowser({
            socket: proxySocket,
            hello: msg.hello && typeof msg.hello === 'object' ? msg.hello : {},
            broker: brokerApi,
            isSecondaryProxy: true,
          });
        } else if (msg.type === 'broker-browser-disconnected') {
          const existing = proxiedBrowsers.get(bid);
          if (existing) {
            proxiedBrowsers.delete(bid);
            existing.close();
          }
        } else if (msg.type === 'broker-browser-event') {
          proxiedBrowsers.get(bid)?.receiveEvent(msg.event);
        }
      },
      onPrimaryFailover: info => {
        closeAllProxiedBrowsers();
        if (secondaryBroker === client) secondaryBroker = null;
        role = 'disconnected';
        try { onPrimaryFailover(info); } catch { }
        emitStatus({ state: 'retrying', errorCode: 'EADDRINUSE', reason: BROKER_ERROR_CODES.EXTENSION_BROKER_FAILOVER });
        // Re-elect Primary within <= 500ms without auto-replaying any in-flight writes.
        scheduleRetry(Math.min(retryMs, 500));
      },
      onStatus: st => {
        if (st?.role === 'secondary' && st?.state === 'connected') {
          cancelPipeAcl();
          role = 'secondary';
          emitStatus({
            state: 'connected',
            role: 'secondary',
            hostSessionId: ownSessionId,
            ...(st.browserProxy !== undefined ? { browserProxy: Boolean(st.browserProxy) } : {}),
            ...(st.browserProxy === false ? { reason: 'primary_upgrade_required' } : {}),
          });
        }
      },
    });
    secondaryBroker = client;
    try {
      const res = await client.start();
      if (closed) { await client.close(); return; }
      if (res?.role === 'primary') {
        // Defensive guard: never allow an internal secondary-attach client to
        // hold the pipe as a silent black-hole Primary without onBrowser wired.
        if (secondaryBroker === client) secondaryBroker = null;
        await client.close().catch(() => {});
        if (!closed) scheduleRetry(0);
        return;
      }
      role = res.role;
    } catch (err) {
      if (secondaryBroker === client) secondaryBroker = null;
      await client.close().catch(() => {});
      if (closed) return;
      if (err?.causeCode === 'ENOENT') {
        scheduleRetry(0);
        return;
      }
      const reason = err?.code === BROKER_ERROR_CODES.EXTENSION_PIPE_HELD_BY_OTHER_SESSION
        ? BROKER_ERROR_CODES.EXTENSION_PIPE_HELD_BY_OTHER_SESSION
        : undefined;
      const retryErrorCode = err?.causeCode === 'EACCES' || err?.causeCode === 'EPERM' ? 'EACCES' : 'EADDRINUSE';
      emitStatus({ state: 'retrying', errorCode: retryErrorCode, ...(reason ? { reason } : {}) });
      scheduleRetry(retryMs);
    }
  };

  server.on('listening', () => {
    if (closed) return;
    cancelPipeAcl();
    const gen = listenGen;
    role = 'primary';
    const ac = new AbortController();
    pipeAclAbort = ac;
    // Register generation abort/promise BEFORE notifying callers and defer actual
    // helper spawn to a microtask so synchronous server.close() inside onStatus
    // aborts cleanly with zero child-process spawns.
    let resolveGenExit;
    pipeAclExitPromise = new Promise(r => { resolveGenExit = r; });
    pipeAclPromise = Promise.resolve().then(() => {
      if (closed || gen !== listenGen || role !== 'primary' || ac.signal.aborted) {
        if (pipeAclAbort === ac) pipeAclAbort = null;
        resolveGenExit();
        return { ok: false, status: 'aborted' };
      }
      pipeAclSpawned = true;
      const run = ensureCurrentUserPipeAccess(pipe, {
        expectedPid: process.pid,
        signal: ac.signal,
      });
      void run.exited.finally(() => {
        if (pipeAclAbort === ac) pipeAclAbort = null;
        pipeAclSpawned = false;
        resolveGenExit();
      });
      return run.result;
    }).then(result => {
      if (closed || gen !== listenGen || role !== 'primary') return result;
      pipeAclState = result;
      try {
        onStatus({
          state: 'pipe_acl',
          role: 'primary',
          pipeAclStatus: result.status,
          ...(result.code ? { pipeAclCode: result.code } : {}),
          ...(typeof result.serverElevated === 'boolean' ? { serverElevated: result.serverElevated } : {}),
          at: new Date().toISOString(),
        });
      } catch { }
      return result;
    });
    emitStatus({ state: 'listening', role: 'primary' });
  });
  server.on('error', error => {
    if (closed) return;
    if (error.code === 'EADDRINUSE') {
      if (enableBrokerMux) {
        void tryAttachSecondary();
        return;
      }
      emitStatus({ state: 'retrying', errorCode: 'EADDRINUSE' });
      scheduleRetry(retryMs);
      return;
    }
    emitStatus({ state: 'error', errorCode: safeErrorCode(error?.code, 'EIO') });
    onError(error);
  });
  server.listen(pipe);
  const close = server.close.bind(server);
  server.close = (...args) => {
    const hadSpawnedAcl = pipeAclSpawned;
    const pendingExit = pipeAclExitPromise;
    closed = true;
    role = 'closed';
    cancelPipeAcl();
    clearTimeout(retry);
    closeAllProxiedBrowsers();
    if (secondaryBroker) {
      const sb = secondaryBroker;
      secondaryBroker = null;
      void sb.close().catch(() => {});
    }
    for (const sock of handshakeStreams) sock.destroy();
    handshakeStreams.clear();
    for (const sock of secondaryClients.values()) sock.destroy();
    secondaryClients.clear();
    secondaryIdentities.clear();
    secondarySessions.clear();
    connectedBrowsers.clear();
    tabLocks.clear();
    borrowedTabsBySession.clear();
    if ((hadSpawnedAcl || closeDeferred) && !closeDone) {
      // Wait for confirmed OS exit/close of the aborted in-flight helper BEFORE
      // releasing the named pipe so a same-PID successor cannot be touched.
      const cb = typeof args[0] === 'function' ? args[0] : null;
      if (cb) pendingCloseCbs.push(cb);
      if (!closeDeferred) {
        closeDeferred = true;
        void pendingExit.catch(() => {}).finally(() => {
          closeDone = true;
          const cbs = pendingCloseCbs.splice(0);
          try {
            close(() => {
              for (const fn of cbs) {
                try { fn(); } catch { }
              }
            });
          } catch {
            for (const fn of cbs) {
              try { fn(); } catch { }
            }
          }
        });
      }
      return server;
    }
    return close(...args);
  };
  server.broker = brokerApi;
  server.setHostIdentity = setHostIdentity;
  Object.defineProperty(server, 'pipeAclReady', { get: () => pipeAclPromise, enumerable: false });
  Object.defineProperty(server, 'pipeAclState', { get: () => pipeAclState, enumerable: false });
  return server;
}
