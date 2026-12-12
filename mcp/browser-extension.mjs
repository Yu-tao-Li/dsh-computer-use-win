// The DSH browser extension reaches the server through its native-messaging
// host, which connects to this named pipe. Both ends prove they know a secret
// only the current Windows user can read, each with an HMAC over both fresh
// nonces: the host so that no other program drives the browser through DSH,
// the server so that no program that took the pipe name first (another
// Windows user's, say) poses as DSH. After that each line on the pipe is one
// DevTools protocol message, the same as on a browser's own WebSocket.
import net from 'node:net';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import '../extension/page-operations.js';

// Only identifiers for code already shipped inside the extension cross native messaging.
const pageOperations = globalThis.dshPageOperations;
const namedOperations = {
  'Runtime.evaluate': ['DSH.expression', 'expression', new Map(Object.entries(pageOperations.expressions).map(([key, value]) => [value, key]))],
  'Runtime.callFunctionOn': ['DSH.elementFunction', 'functionDeclaration', new Map(Object.entries(pageOperations.functions).map(([key, value]) => [value, key]))],
};

const HELLO_TIMEOUT_MS = 5000;

// Earlier development extensions do not enforce per-tab consent or named page operations.
export function supportsExtensionPolicy(hello) {
  // The restricted 0.1.2 preview predates the protocol field. Two different
  // development builds used 0.1.1, so that version alone cannot identify it.
  const {version, tabPolicy} = hello ?? {};
  if (typeof version !== 'string' || !/^\d+(?:\.\d+){0,3}$/.test(version)) return false;
  return tabPolicy === 1 || (tabPolicy === undefined && version === '0.1.2');
}

// One JSON message per line: JSON text never holds a raw newline. Shaped like
// the WebSocket the Cdp class drives (onmessage, onclose, send, close).
export class LineSocket {
  constructor(stream, rest = '') {
    this.stream = stream; this.onmessage = null; this.onclose = null; this.buffer = '';
    stream.on('data', chunk => this.receive(chunk));
    stream.on('close', () => this.onclose?.());
    stream.on('error', () => { });
    if (rest) queueMicrotask(() => this.receive(rest));
  }
  receive(chunk) {
    this.buffer += chunk;
    for (let at = this.buffer.indexOf('\n'); at >= 0; at = this.buffer.indexOf('\n')) {
      const line = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + 1);
      if (line.trim()) this.onmessage?.(line);
    }
  }
  send(text) {
    if (this.stream.destroyed) return;
    const message = JSON.parse(text);
    const operation = Object.hasOwn(namedOperations, message.method) && namedOperations[message.method];
    if (operation) {
      const [method, field, catalogue] = operation;
      const key = catalogue.get(message.params?.[field]);
      if (!key) throw new Error('The extension does not provide this page operation');
      const { [field]: source, ...params } = message.params;
      message.method = method;
      message.params = { ...params, operation: key };
    }
    this.stream.write(JSON.stringify(message) + '\n');
  }
  close() { this.stream.destroy(); }
}

// role is 'host' or 'server': each side signs both nonces, its own last.
// extension-host/host.mjs computes the same value (it runs on its own).
export function handshakeMac(secret, role, theirNonce, ownNonce) {
  return createHmac('sha256', secret).update(['dsh-wincu-browser', role, theirNonce, ownNonce].join('\n')).digest('hex');
}
const sameMac = (given, expected) => {
  const a = Buffer.from(String(given ?? ''), 'hex'), b = Buffer.from(expected, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
};

// Calls onBrowser({ socket, hello }) for each host that answers the challenge.
// While another server still holds the pipe (the previous tool server is
// stopping, or a second DSH runs), it retries until that one lets go.
const safeErrorCode = code => typeof code === 'string' && /^[A-Z0-9_]{2,32}$/.test(code) ? code : undefined;

export function serveExtension({ pipe, secretFile, onBrowser, onError = () => { }, onStatus = () => { }, retryMs = 1000 }) {
  let closed = false, retry;
  const emitStatus = status => {
    try { onStatus({ ...status, at: new Date().toISOString() }); } catch { }
  };
  const server = net.createServer(stream => {
    const nonce = randomBytes(32).toString('hex');
    let buffer = '';
    stream.setEncoding('utf8');
    stream.on('error', () => { });
    const timer = setTimeout(() => {
      emitStatus({ state: 'handshake_error', reason: 'hello_timeout', errorCode: 'ETIMEDOUT' });
      stream.destroy();
    }, HELLO_TIMEOUT_MS);
    const onData = chunk => {
      buffer += chunk;
      const at = buffer.indexOf('\n');
      if (at < 0) {
        if (buffer.length > 65536) {
          stream.off('data', onData); clearTimeout(timer);
          emitStatus({ state: 'handshake_error', reason: 'hello_invalid', errorCode: 'EINVAL' });
          stream.destroy();
        }
        return;
      }
      stream.off('data', onData); clearTimeout(timer);
      let hello, secret;
      try { hello = JSON.parse(buffer.slice(0, at)); } catch {
        emitStatus({ state: 'handshake_error', reason: 'hello_invalid', errorCode: 'EINVAL' });
        stream.destroy();
        return;
      }
      try {
        secret = readFileSync(secretFile);
        if (!secret.length) {
          const empty = new Error('empty secret');
          empty.code = 'EINVAL';
          throw empty;
        }
      } catch (error) {
        emitStatus({ state: 'handshake_error', reason: 'secret_unreadable', errorCode: safeErrorCode(error?.code) ?? 'EIO' });
        stream.destroy();
        return;
      }
      const hostNonce = typeof hello?.nonce === 'string' && /^[0-9a-f]{64}$/.test(hello.nonce) ? hello.nonce : null;
      const hostOk = hello?.type === 'hello' && Boolean(hostNonce) && sameMac(hello.mac, handshakeMac(secret, 'host', nonce, hostNonce));
      if (!hostOk) {
        secret.fill(0);
        emitStatus({ state: 'handshake_error', reason: 'auth_denied' });
        stream.end(JSON.stringify({ type: 'denied' }) + '\n');
        return;
      }
      const serverMac = handshakeMac(secret, 'server', hostNonce, nonce);
      secret.fill(0);
      stream.write(JSON.stringify({ type: 'welcome', mac: serverMac }) + '\n');
      onBrowser({ socket: new LineSocket(stream, buffer.slice(at + 1)), hello });
    };
    stream.on('data', onData);
    stream.write(JSON.stringify({ type: 'challenge', nonce }) + '\n');
  });
  server.on('listening', () => {
    if (!closed) emitStatus({ state: 'listening' });
  });
  server.on('error', error => {
    if (closed) return;
    const errorCode = safeErrorCode(error?.code);
    if (error.code === 'EADDRINUSE') {
      emitStatus({ state: 'retrying', errorCode: 'EADDRINUSE' });
      retry = setTimeout(() => { if (!closed) server.listen(pipe); }, retryMs);
      retry.unref?.();
      return;
    }
    emitStatus({ state: 'error', ...(errorCode ? { errorCode } : { errorCode: 'EIO' }) });
    onError(error);
  });
  server.listen(pipe);
  const close = server.close.bind(server);
  server.close = (...args) => { closed = true; clearTimeout(retry); return close(...args); };
  return server;
}
