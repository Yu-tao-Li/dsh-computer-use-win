import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOL_NAMES } from './catalog.mjs';
import { extractVmConfigureCode, sanitizeVmConfigureCode, trustedRequest } from './diagnostics.mjs';
import { consumeGrant, mintGrant } from './policy.mjs';
import { validateRpcEnvelope } from './protocol.mjs';
import { vmBackend } from './vm-backends.mjs';

export const HYPERV_ROUTE = '/dsh-computer-use-win/api/hyperv';
export const VM_CONFIGURE_MAX_BODY_BYTES = 4096;
export { sanitizeVmConfigureCode };
const pngHeader = Buffer.from('89504e470d0a1a0a', 'hex');
const ownPng = /^[a-f0-9-]{36}\.png$/;
let nextSweep = 0;

const targetForBackend = (config, backendId) => (
  backendId === 'winrm' ? config?.remoteHost
    : backendId === 'virtualbox' ? config?.virtualboxVm
    : backendId === 'hyperv' ? config?.hypervVm
      : ''
);

async function readConfigurePrecondition(request, maxBytes = VM_CONFIGURE_MAX_BODY_BYTES) {
  let rawText = '';
  if (typeof request?.[Symbol.asyncIterator] === 'function' || typeof request?.on === 'function') {
    const chunks = [];
    let total = 0;
    try {
      for await (const chunk of request) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        total += buf.length;
        if (total > maxBytes) {
          return { ok: false, status: 413, error: 'WCU_REQUEST_TOO_LARGE' };
        }
        chunks.push(buf);
      }
    } catch {
      return { ok: false, status: 400, error: 'WCU_INVALID_REQUEST' };
    }
    rawText = Buffer.concat(chunks).toString('utf8');
  } else if (request?.body !== undefined) {
    return { ok: false, status: 400, error: 'WCU_INVALID_REQUEST' };
  }

  const trimmed = rawText.trim();
  if (!trimmed) return { ok: true, conditional: false };
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, status: 400, error: 'WCU_INVALID_REQUEST' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: 'WCU_INVALID_REQUEST' };
  }
  const keys = Object.keys(parsed);
  if (keys.length === 0) return { ok: true, conditional: false };
  if (keys.some(key => key !== 'expectedBackend' && key !== 'expectedTarget')) {
    return { ok: false, status: 400, error: 'WCU_INVALID_REQUEST' };
  }
  if (typeof parsed.expectedBackend !== 'string' || !parsed.expectedBackend.trim()) {
    return { ok: false, status: 400, error: 'WCU_INVALID_REQUEST' };
  }
  const expectedBackend = parsed.expectedBackend.trim();
  try { vmBackend(expectedBackend); }
  catch { return { ok: false, status: 400, error: 'WCU_VM_BACKEND_UNKNOWN' }; }
  if (expectedBackend === 'wsb') {
    if (parsed.expectedTarget !== undefined && (typeof parsed.expectedTarget !== 'string' || parsed.expectedTarget.trim() !== '')) {
      return { ok: false, status: 400, error: 'WCU_INVALID_REQUEST' };
    }
    return { ok: true, conditional: true, expectedBackend, expectedTarget: '' };
  }
  if (typeof parsed.expectedTarget !== 'string' || !parsed.expectedTarget.trim()) {
    return { ok: false, status: 400, error: 'WCU_INVALID_REQUEST' };
  }
  return { ok: true, conditional: true, expectedBackend, expectedTarget: parsed.expectedTarget.trim() };
}

export function createHypervSetupHandler({
  settings,
  reconnect,
  setup = (target, backendId = 'hyperv') => vmBackend(backendId).configure(target),
  probe = async (backendId = 'hyperv') => {
    const backend = vmBackend(backendId);
    const result = await backend.probe();
    return { capabilities: backend.capabilities, ...result, backend: result?.backend ?? backendId };
  },
  onConfigureOutcome,
}) {
  let active = false;
  return async (request, response) => {
    const send = (status, data) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(data));
    };
    if (request.method === 'GET') {
      if (!trustedRequest(request)) return send(403, { ok: false });
      const backendId = new URL(request.url || HYPERV_ROUTE, 'http://127.0.0.1').searchParams.get('backend') || 'hyperv';
      try { vmBackend(backendId); }
      catch { return send(400, { ok: false, errorCode: 'WCU_VM_BACKEND_UNKNOWN', error: 'WCU_VM_BACKEND_UNKNOWN' }); }
      try { return send(200, await probe(backendId)); }
      catch (error) {
        const code = extractVmConfigureCode(String(error?.message || error)) || 'WCU_VM_CONFIGURE_FAILED';
        return send(500, { ok: false, errorCode: code, error: code });
      }
    }
    if (request.method !== 'POST') return send(405, { ok: false });
    if (!trustedRequest(request)) return send(403, { ok: false });

    const parsed = await readConfigurePrecondition(request);
    if (!parsed.ok) {
      return send(parsed.status, { ok: false, stage: 'precheck', errorCode: parsed.error, error: parsed.error });
    }
    // Atomically check concurrency, read latest persisted settings, validate selection, and claim active.
    if (active) return send(409, { ok: false, stage: 'precheck', errorCode: 'WCU_VM_CONFIGURE_BUSY' });
    const readFreshSettings = () => {
      try {
        const cfg = settings();
        return cfg && typeof cfg === 'object' ? { ok: true, config: cfg } : { ok: false };
      } catch {
        return { ok: false };
      }
    };
    const initialRead = readFreshSettings();
    if (!initialRead.ok) {
      return send(500, { ok: false, stage: 'precheck', errorCode: 'WCU_SETTINGS_UNAVAILABLE', error: 'WCU_SETTINGS_UNAVAILABLE' });
    }
    const config = initialRead.config;
    const backendId = config.vmBackend ?? 'hyperv';
    try { vmBackend(backendId); }
    catch { return send(400, { ok: false, stage: 'precheck', errorCode: 'WCU_VM_BACKEND_UNKNOWN', error: 'WCU_VM_BACKEND_UNKNOWN' }); }
    const target = String(targetForBackend(config, backendId) ?? '').trim();
    const selectionMatches = (cfg) => {
      if (!cfg || typeof cfg !== 'object') return false;
      const cfgBackend = cfg.vmBackend ?? 'hyperv';
      const cfgTarget = String(targetForBackend(cfg, cfgBackend) ?? '').trim();
      if (cfgBackend !== backendId || cfgTarget !== target) return false;
      if (parsed.conditional) {
        if (cfg.computerUseEnabled === false || cfg.desktopTarget !== 'hyperv') return false;
      } else {
        if (cfg.computerUseEnabled === false) return false;
        if (cfg.desktopTarget !== undefined && cfg.desktopTarget !== 'hyperv') return false;
      }
      return true;
    };
    if (parsed.conditional) {
      if (config.computerUseEnabled === false || config.desktopTarget !== 'hyperv' ||
          backendId !== parsed.expectedBackend || target !== parsed.expectedTarget) {
        return send(409, { ok: false, stage: 'precheck', errorCode: 'WCU_VM_TARGET_CHANGED', error: 'WCU_VM_TARGET_CHANGED' });
      }
    } else {
      if (config.computerUseEnabled === false || (config.desktopTarget !== undefined && config.desktopTarget !== 'hyperv')) {
        return send(409, { ok: false, stage: 'precheck', errorCode: 'WCU_VM_TARGET_CHANGED', error: 'WCU_VM_TARGET_CHANGED' });
      }
      if (backendId !== 'wsb' && !target) {
        const code = backendId === 'winrm' ? 'WCU_REMOTE_HOST_REQUIRED' : backendId === 'virtualbox' ? 'WCU_VBOX_VM_REQUIRED' : 'WCU_HYPERV_VM_REQUIRED';
        return send(400, { ok: false, stage: 'precheck', errorCode: code, error: code });
      }
    }

    active = true;
    const supportsCredentials = backendId !== 'wsb';
    const record = (payload) => {
      try {
        onConfigureOutcome?.({
          at: new Date().toISOString(),
          backend: backendId,
          target,
          ...payload,
        });
      } catch {}
    };
    const verifyAfter = (stage, { savedCreds = false } = {}) => {
      const fresh = readFreshSettings();
      if (!fresh.ok) {
        return {
          status: 500,
          body: {
            ok: false,
            stage,
            errorCode: 'WCU_SETTINGS_UNAVAILABLE',
            error: 'WCU_SETTINGS_UNAVAILABLE',
            ...(savedCreds ? { credentialsSaved: true } : {}),
          },
          matched: false,
          readFailed: true,
        };
      }
      if (!selectionMatches(fresh.config)) {
        return {
          status: 409,
          body: {
            ok: false,
            stage,
            errorCode: 'WCU_VM_TARGET_CHANGED',
            error: 'WCU_VM_TARGET_CHANGED',
            ...(savedCreds ? { credentialsSaved: true } : {}),
          },
          matched: false,
          readFailed: false,
        };
      }
      return { matched: true, readFailed: false };
    };
    try {
      let setupOutcome;
      try {
        const result = await setup(target, backendId);
        if (result?.cancelled) {
          setupOutcome = {
            kind: 'cancelled',
            result,
            safeMissing: null,
            errorCode: null,
            savedCreds: supportsCredentials ? false : undefined,
          };
        } else {
          const safeMissing = sanitizeVmConfigureCode(result?.missing) ?? (result?.guestLocked ? 'WCU_HYPERV_DESKTOP_LOCKED' : null);
          setupOutcome = {
            kind: 'ok',
            result,
            safeMissing,
            errorCode: safeMissing,
            savedCreds: supportsCredentials ? (result?.ok === true) : undefined,
          };
        }
      } catch (error) {
        const errorCode = extractVmConfigureCode(String(error?.message || error)) || 'WCU_VM_CONFIGURE_FAILED';
        setupOutcome = {
          kind: 'error',
          result: null,
          safeMissing: null,
          errorCode,
          // A total-budget timeout cannot prove whether credentials were written before termination.
          savedCreds: supportsCredentials && errorCode !== 'WCU_VM_CONFIGURE_TIMEOUT' ? false : undefined,
        };
      }

      const credFlag = setupOutcome.savedCreds === true;
      const credField = setupOutcome.savedCreds === undefined ? {} : { credentialsSaved: setupOutcome.savedCreds };
      const postSetup = verifyAfter(setupOutcome.kind === 'ok' ? 'post-setup' : 'setup', { savedCreds: credFlag });
      if (postSetup.readFailed) return send(postSetup.status, postSetup.body);
      if (!postSetup.matched) {
        if (parsed.conditional) return send(postSetup.status, postSetup.body);
        if (setupOutcome.kind === 'error') {
          return send(500, { ok: false, stage: 'setup', errorCode: setupOutcome.errorCode, error: setupOutcome.errorCode });
        }
        return send(200, setupOutcome.result);
      }
      if (setupOutcome.kind === 'error') {
        record({ stage: 'setup', ok: false, cancelled: false, missing: null, errorCode: setupOutcome.errorCode, ...credField });
        return send(500, { ok: false, stage: 'setup', errorCode: setupOutcome.errorCode, error: setupOutcome.errorCode });
      }
      if (setupOutcome.kind === 'cancelled') {
        record({ stage: 'setup', ok: false, cancelled: true, missing: null, errorCode: null, ...credField });
        return send(200, setupOutcome.result);
      }

      if (setupOutcome.result?.ok && !setupOutcome.result?.missing && !setupOutcome.result?.guestLocked) {
        let reconnectErrorCode = null;
        try {
          await reconnect?.(target, backendId);
        } catch (error) {
          reconnectErrorCode = extractVmConfigureCode(String(error?.message || error)) || 'WCU_VM_RECONNECT_FAILED';
        }
        const postReconnect = verifyAfter(reconnectErrorCode ? 'reconnect' : 'post-reconnect', { savedCreds: credFlag });
        if (postReconnect.readFailed) return send(postReconnect.status, postReconnect.body);
        if (!postReconnect.matched) {
          if (parsed.conditional) return send(postReconnect.status, postReconnect.body);
          if (reconnectErrorCode) {
            return send(500, { ok: false, stage: 'reconnect', errorCode: reconnectErrorCode, ...(credFlag ? { credentialsSaved: true } : {}), error: reconnectErrorCode });
          }
          return send(200, setupOutcome.result);
        }
        if (reconnectErrorCode) {
          record({ stage: 'reconnect', ok: false, cancelled: false, missing: null, errorCode: reconnectErrorCode, ...credField });
          return send(500, { ok: false, stage: 'reconnect', errorCode: reconnectErrorCode, ...(credFlag ? { credentialsSaved: true } : {}), error: reconnectErrorCode });
        }
      }

      record({ stage: 'setup', ok: Boolean(setupOutcome.result?.ok), cancelled: false, missing: setupOutcome.safeMissing, errorCode: setupOutcome.safeMissing, ...credField });
      return send(200, setupOutcome.result);
    } finally { active = false; }
  };
}

function screenshotMetadata(value, results) {
  if (!value || typeof value !== 'object') return;
  if (value.mimeType === 'image/png' && (value.path || value.base64 || value.imageScale)) {
    results.push(value);
  }
  for (const child of Object.values(value)) screenshotMetadata(child, results);
}

async function deliverImages(message, outputDir) {
  const content = message.result?.content;
  if (!Array.isArray(content) || !content.some(part => part.type === 'image')) return message;
  const metadata = [], parsed = new Map();
  for (const part of content) {
    if (part.type !== 'text') continue;
    try {
      const data = JSON.parse(part.text);
      screenshotMetadata(data, metadata);
      parsed.set(part, data);
    } catch {}
  }
  await mkdir(outputDir, { recursive: true });
  const now = Date.now();
  if (now >= nextSweep) {
    nextSweep = now + 5 * 60 * 1000;
    const cutoff = now - 30 * 60 * 1000;
    for (const entry of await readdir(outputDir, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isFile() || !ownPng.test(entry.name)) continue;
      const file = path.join(outputDir, entry.name);
      try { if ((await stat(file)).mtimeMs < cutoff) await unlink(file); } catch {}
    }
  }
  const result = [];
  for (const part of content) {
    if (part.type !== 'image') { result.push(part); continue; }
    if (part.mimeType !== 'image/png' || typeof part.data !== 'string' || part.data.length > 24 * 1024 * 1024) {
      throw new Error('The isolated desktop returned an invalid screenshot.');
    }
    const bytes = Buffer.from(part.data, 'base64');
    if (!bytes.subarray(0, pngHeader.length).equals(pngHeader)) throw new Error('The isolated desktop returned an invalid PNG.');
    const file = path.join(outputDir, randomUUID() + '.png');
    await writeFile(file, bytes, { flag: 'wx' });
    const item = metadata.shift();
    if (item) {
      delete item.base64;
      Object.assign(item, { path: file, delivery: 'file', readHint: 'Open this local PNG with an image-viewing tool.' });
    } else result.push({ type: 'text', text: JSON.stringify({ screenshot: { path: file, delivery: 'file' } }) });
  }
  for (const [part, data] of parsed) part.text = JSON.stringify(data);
  message.result.content = result;
  return message;
}

export async function relay({
  input = process.stdin, output = process.stdout,
  start = (backend, target, env) => vmBackend(backend).start('Relay', target, env),
} = {}) {
  const backendId = process.env.WCU_VM_BACKEND || 'hyperv';
  const target = backendId === 'winrm' ? process.env.WCU_REMOTE_HOST : backendId === 'virtualbox' ? process.env.WCU_VBOX_VM : backendId === 'hyperv' ? process.env.WCU_HYPERV_VM : '';
  const { WCU_APPROVAL_SECRET: hostSecret, WCU_APPROVAL_LEDGER: hostLedger } = process.env;
  const guestSecret = hostSecret ? randomBytes(32).toString('base64url') : '';
  const send = value => { if (value) output.write(JSON.stringify(value) + '\n'); };
  const errorReply = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
  const usedGrants = new Map();
  const screenshots = path.join(os.tmpdir(), 'dsh-wcu-isolated-screenshots');
  const clientInput = createInterface({ input, crlfDelay: Infinity });
  let worker, catalog, initializeParams;
  const failResult = (id, detail) => send({ jsonrpc: '2.0', id, result: {
    isError: true, content: [{ type: 'text', text: detail }],
  } });
  function startWorker() {
    const child = start(backendId, target, { ...process.env, WCU_APPROVAL_SECRET: guestSecret });
    const current = { child, pending: new Set() };
    const initializeId = randomUUID();
    let lastError = '';
    child.stdin.on('error', error => { lastError ||= error.message; });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      lastError = (lastError + chunk).slice(-2000);
      process.stderr.write(chunk);
    });
    const closed = new Promise(resolve => {
      child.once('error', error => { lastError ||= error.message; });
      child.once('close', resolve);
    });
    const readOutput = async () => {
      for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
        if (!line.trim()) continue;
        let message;
        try {
          message = JSON.parse(line);
          if (message?.id === initializeId) continue;
          if (message && Object.hasOwn(message, 'id') && !current.pending.has(message.id)) continue;
          send(await deliverImages(message, screenshots));
        } catch (error) {
          if (message && Object.hasOwn(message, 'id')) failResult(message.id, String(error.message));
          else process.stderr.write('Isolated desktop relay received invalid worker output.\n');
        }
        if (message && Object.hasOwn(message, 'id')) current.pending.delete(message.id);
      }
    };
    current.done = Promise.all([closed, readOutput().catch(error => { lastError ||= error.message; })]).then(() => {
      if (worker === current) worker = undefined;
      const detail = lastError.trim().split(/\r?\n/)[0] || 'WCU_HYPERV_DISCONNECTED: the isolated desktop connection closed. Call the desktop tool again to reconnect.';
      for (const id of current.pending) errorReply(id, -32000, detail);
      current.pending.clear();
    });
    const hello = { jsonrpc: '2.0', id: initializeId, method: 'initialize', ...(initializeParams ? { params: initializeParams } : {}) };
    child.stdin.write(JSON.stringify(hello) + '\n');
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    return current;
  }
  try {
    for await (const line of clientInput) {
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); }
      catch { errorReply(null, -32700, 'Invalid JSON'); continue; }
      if (!validateRpcEnvelope(message)) {
        errorReply(null, -32600, 'Invalid MCP request'); continue;
      }
      const { method, id, params } = message;
      if (!Object.hasOwn(message, 'id')) {
        if (method === 'notifications/cancelled' && worker?.pending.has(params?.requestId)) {
          worker.child.stdin.write(JSON.stringify(message) + '\n');
        }
        continue;
      }
      if (method === 'server/discover') {
        errorReply(id, -32601, 'Method not found: server/discover'); continue;
      }
      if (method !== 'tools/call' || params?.name === 'windows_computer_use_tools') {
        try {
          catalog ??= import('./server.mjs?relay-catalog');
          const result = await (await catalog).handleRequest(message, send);
          if (method === 'initialize' && result?.result) initializeParams = params;
          send(result);
        } catch (error) { errorReply(id, -32603, String(error.message)); }
        continue;
      }
      if (worker?.pending.has(id)) {
        errorReply(id, -32600, 'Duplicate in-flight request id'); continue;
      }
      if (typeof params?.name !== 'string' || !params.name.startsWith('windows_computer_use_') ||
          !TOOL_NAMES.includes(params.name.slice('windows_computer_use_'.length))) {
        failResult(id, 'INVALID_ARGUMENTS: unknown tool name'); continue;
      }
      if (message?.method === 'tools/call' && message.params?.arguments?._wcuApproval !== undefined) {
        const { _wcuApproval: token, _wcuSessionTools: sessionTools, ...args } = message.params.arguments;
        try {
          if (!hostLedger || !consumeGrant(token, message.params.name, args, hostSecret, usedGrants, Date.now(), hostLedger)) {
            throw new Error('WCU_POLICY_DENIED: invalid, expired or already used approval for the isolated desktop.');
          }
        } catch (error) { failResult(message.id, error.message); continue; }
        message.params.arguments = {
          ...args,
          _wcuApproval: mintGrant(message.params.name, args, guestSecret),
          ...(sessionTools !== undefined ? { _wcuSessionTools: sessionTools } : {}),
        };
      }
      try {
        worker ??= startWorker();
        worker.pending.add(id);
        worker.child.stdin.write(JSON.stringify(message) + '\n');
      } catch (error) {
        worker?.pending.delete(id);
        failResult(id, String(error.message));
      }
    }
  } finally {
    // EOF belongs to the client. The guest can exit without closing this input.
    const current = worker;
    current?.child.stdin.end();
    await current?.done;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  relay().catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
}
