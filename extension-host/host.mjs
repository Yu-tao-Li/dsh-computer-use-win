// Prototype native-messaging host for the DSH browser extension (the shipped
// host is meant to be a small exe; see the round notes). The browser starts it
// and talks over stdio (a 4-byte length, then JSON); it connects to the DSH
// server's named pipe (one JSON message per line), answers the server's
// challenge with an HMAC keyed by the secret file, then passes messages both
// ways. While DSH is not running it retries and tells the extension.
// Configuration: host-config.json beside this file, { pipe, secretFile,
// extensionDir }. Each state message also carries the version of the
// extension copy in extensionDir, so an unpacked extension reloads itself
// after a plugin update brought a newer copy.
import net from 'node:net';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const config = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'host-config.json'), 'utf8'));
const RETRY_MS = 2000;
let extensionHello = null, pipe = null, ready = false, input = Buffer.alloc(0);
const toPipe = [];

function toExtension(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const head = Buffer.alloc(4); head.writeUInt32LE(body.length);
  process.stdout.write(Buffer.concat([head, body]));
}

const shippedVersion = () => { try { return JSON.parse(readFileSync(path.join(config.extensionDir, 'manifest.json'), 'utf8')).version; } catch { return undefined; } };
const toState = state => toExtension({ type: 'state', state, ...(config.extensionDir ? { extensionVersion: shippedVersion() } : {}) });

function fromExtension(message) {
  if (message?.type === 'extension-hello') { extensionHello = message; tryHello(); return; }
  if (message?.type) return;
  if (ready) pipe.write(JSON.stringify(message) + '\n'); else toPipe.push(message);
}

// Same as handshakeMac in mcp/browser-extension.mjs: each side signs both
// nonces, its own last. The server's proof is checked before anything from
// it reaches the extension, so a program that took the pipe name first
// cannot pose as DSH.
const mac = (role, theirNonce, ownNonce) => createHmac('sha256', readFileSync(config.secretFile))
  .update(['dsh-wincu-browser', role, theirNonce, ownNonce].join('\n')).digest('hex');
const sameMac = (given, expected) => {
  const a = Buffer.from(String(given ?? ''), 'hex'), b = Buffer.from(expected, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
};
let challenge = null, sent = null;
function tryHello() {
  if (!pipe || !challenge || !extensionHello) return;
  const nonce = randomBytes(32).toString('hex');
  sent = { serverNonce: String(challenge), nonce };
  pipe.write(JSON.stringify({ type: 'hello', nonce, mac: mac('host', sent.serverNonce, nonce), extension: extensionHello, hostPid: process.pid }) + '\n');
  challenge = null;
}

function connect() {
  let lines = '';
  const socket = net.connect(config.pipe);
  socket.setEncoding('utf8');
  socket.on('connect', () => { pipe = socket; });
  socket.on('data', chunk => {
    lines += chunk;
    for (let at = lines.indexOf('\n'); at >= 0; at = lines.indexOf('\n')) {
      const line = lines.slice(0, at); lines = lines.slice(at + 1);
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { socket.destroy(); return; }
      if (!ready && message.type === 'challenge') { challenge = message.nonce; tryHello(); }
      else if (!ready && message.type === 'welcome') {
        if (!sent || !sameMac(message.mac, mac('server', sent.nonce, sent.serverNonce))) { socket.destroy(); return; }
        ready = true; toState('connected');
        for (const queued of toPipe.splice(0)) socket.write(JSON.stringify(queued) + '\n');
      } else if (!ready && message.type === 'denied') socket.destroy();
      else if (ready) toExtension(message);
    }
  });
  socket.on('error', () => { });
  socket.on('close', () => {
    const wasReady = ready;
    pipe = null; ready = false; challenge = null; sent = null; toPipe.length = 0;
    if (wasReady) toExtension({ type: 'reset' });
    toState('waiting');
    setTimeout(connect, RETRY_MS);
  });
}

process.stdin.on('data', chunk => {
  input = Buffer.concat([input, chunk]);
  while (input.length >= 4) {
    const size = input.readUInt32LE(0);
    if (input.length < 4 + size) break;
    const body = input.subarray(4, 4 + size).toString('utf8'); input = input.subarray(4 + size);
    try { fromExtension(JSON.parse(body)); } catch { }
  }
});
process.stdin.on('end', () => process.exit(0));
connect();
