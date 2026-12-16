// Adversarial fake-registry & security boundary test suite for
// mcp/harness-kit-download.mjs (/dsh-computer-use-win/api/harness-kit).
// Verifies zero cold-start/GET side effects, strict write-side origin/host/proxy checks,
// redirect/integrity/oversize/truncation/junction/hardlink refusal, mirror failover,
// concurrent dedup, old-version cache preservation, non-local manual fallback, and unload abort.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HARNESS_KIT_MANIFEST } from '../mcp/harness-kit-manifest.mjs';
import {
  HARNESS_KIT_ROUTE,
  createHarnessKitHandler,
  inspectCachedHarnessKit,
  isTrustedHarnessKitRequest,
} from '../mcp/harness-kit-download.mjs';
import { buildHarnessKit } from '../scripts/build-harness-kit.mjs';
import { verifyPublishedHarnessKit } from '../scripts/verify-harness-kit-published.mjs';
import { makePrivateTemp } from './private-temp.mjs';
import { Readable } from 'node:stream';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'wcu-kit-dl-'));
makePrivateTemp(scratch);

const kitBuilt = await buildHarnessKit({ check: true, writeTarball: true });
const realKitBytes = readFileSync(kitBuilt.tarballPath);
assert.equal(realKitBytes.length, HARNESS_KIT_MANIFEST.bytes);

function makeIsolatedEnv(label) {
  const home = path.join(scratch, label);
  const local = path.join(home, 'AppData', 'Local');
  mkdirSync(local, { recursive: true });
  return { ...process.env, USERPROFILE: home, HOME: home, LOCALAPPDATA: local };
}

function makeFakeReq({ method = 'POST', url = HARNESS_KIT_ROUTE, headers = {}, remoteAddress = '127.0.0.1' } = {}) {
  return { method, url, headers, socket: { remoteAddress } };
}

// ============================================================================
// 1. Direct request-trust boundary checks (host, origin, proxy, remoteAddress, Sec-Fetch-Site)
// ============================================================================
{
  const goodGet = makeFakeReq({
    method: 'GET',
    headers: { host: '127.0.0.1:4123', 'x-wcu-request': '1', 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(isTrustedHarnessKitRequest(goodGet), true);

  const goodPost = makeFakeReq({
    method: 'POST',
    headers: { host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123', 'x-wcu-request': '1', 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(isTrustedHarnessKitRequest(goodPost), true);

  // Missing Origin on POST MUST be rejected even with X-WCU-Request: 1!
  assert.equal(isTrustedHarnessKitRequest(makeFakeReq({
    method: 'POST',
    headers: { host: '127.0.0.1:4123', 'x-wcu-request': '1', 'sec-fetch-site': 'same-origin' },
  })), false, 'POST without Origin must fail');

  // Missing Sec-Fetch-Site on POST MUST be rejected (Codex P1-2)!
  assert.equal(isTrustedHarnessKitRequest(makeFakeReq({
    method: 'POST',
    headers: { host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123', 'x-wcu-request': '1' },
  })), false, 'POST without Sec-Fetch-Site: same-origin must fail');

  // Missing / unknown socket remoteAddress MUST be rejected (Codex P1-2)!
  assert.equal(isTrustedHarnessKitRequest({
    method: 'GET',
    url: HARNESS_KIT_ROUTE,
    headers: { host: '127.0.0.1:4123', 'x-wcu-request': '1', 'sec-fetch-site': 'same-origin' },
    socket: {},
  }), false, 'Missing remoteAddress must fail');

  // Missing Host MUST be rejected!
  assert.equal(isTrustedHarnessKitRequest(makeFakeReq({
    method: 'GET',
    headers: { 'x-wcu-request': '1' },
  })), false, 'Missing Host must fail');

  // Cross-site & same-site Sec-Fetch-Site MUST be rejected!
  for (const badSfs of ['cross-site', 'same-site']) {
    assert.equal(isTrustedHarnessKitRequest(makeFakeReq({
      method: 'POST',
      headers: { host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123', 'x-wcu-request': '1', 'sec-fetch-site': badSfs },
    })), false, `Sec-Fetch-Site: ${badSfs} must fail`);
  }

  // Proxy forwarding headers & non-loopback remoteAddress MUST be rejected!
  assert.equal(isTrustedHarnessKitRequest(makeFakeReq({
    method: 'POST',
    headers: { host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123', 'x-wcu-request': '1', 'x-forwarded-for': '10.0.0.9' },
  })), false, 'X-Forwarded-For must fail');

  assert.equal(isTrustedHarnessKitRequest(makeFakeReq({
    method: 'POST',
    headers: { host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123', 'x-wcu-request': '1' },
    remoteAddress: '192.168.1.50',
  })), false, 'Non-loopback socket remoteAddress must fail');
}

// ============================================================================
// 2. Live HTTP fake-registry + route server covering all security & failure paths
// ============================================================================
let activeHandler = null;
let registryMode = 'ok';
let registryHits = [];
let slowGate = null;

const expectedTarballPath = `/${HARNESS_KIT_MANIFEST.packageName}/-/${HARNESS_KIT_MANIFEST.tarballName}`;

const server = createServer((req, res) => {
  if (req.url.startsWith(HARNESS_KIT_ROUTE)) {
    return void activeHandler(req, res);
  }
  registryHits.push(req.url);
  if (req.url.startsWith('/r1/')) {
    if (registryMode === 'failover') {
      res.writeHead(404);
      return res.end('not synced');
    }
    if (registryMode === 'redirect') {
      res.writeHead(302, { location: `http://127.0.0.1:${server.address().port}/r2${expectedTarballPath}` });
      return res.end();
    }
    if (registryMode === 'corrupt') {
      const bad = Buffer.from(realKitBytes);
      bad[bad.length - 1] ^= 0xFF;
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(bad.length) });
      return res.end(bad);
    }
    if (registryMode === 'oversize') {
      const big = Buffer.concat([realKitBytes, Buffer.from('extra-bytes-over-cap')]);
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return res.end(big);
    }
    if (registryMode === 'truncated') {
      const shortBuf = realKitBytes.subarray(0, Math.floor(realKitBytes.length / 2));
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return res.end(shortBuf);
    }
    if (registryMode === 'offline') {
      res.writeHead(503);
      return res.end('down');
    }
    if (registryMode === 'slow') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(realKitBytes.length) });
      res.write(realKitBytes.subarray(0, 1024));
      if (slowGate) {
        slowGate.started();
        slowGate.release.then(() => {
          if (!res.destroyed) res.end(realKitBytes.subarray(1024));
        });
      }
      return;
    }
    if (req.url === `/r1${expectedTarballPath}`) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(realKitBytes.length) });
      return res.end(realKitBytes);
    }
  }
  if (req.url === `/r2${expectedTarballPath}`) {
    if (registryMode === 'offline') {
      res.writeHead(503);
      return res.end('down');
    }
    if (registryMode === 'truncated') {
      const shortBuf = realKitBytes.subarray(0, Math.floor(realKitBytes.length / 2));
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return res.end(shortBuf);
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(realKitBytes.length) });
    return res.end(realKitBytes);
  }
  res.writeHead(404);
  res.end('not found');
});

server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;
const routeUrl = `${origin}${HARNESS_KIT_ROUTE}`;
const reg1 = `${origin}/r1`;
const reg2 = `${origin}/r2`;

const getHeaders = { 'x-wcu-request': '1', 'sec-fetch-site': 'same-origin' };
const postHeaders = { 'x-wcu-request': '1', origin, 'sec-fetch-site': 'same-origin' };

try {
  // 2a. Cold start GET: ZERO network, ZERO directories created; rejected POSTs: ZERO side effects!
  {
    const env = makeIsolatedEnv('cold-start');
    const storageRoot = path.join(env.LOCALAPPDATA, 'win-computer-use');
    registryHits = [];
    activeHandler = createHarnessKitHandler({ env, registries: [reg1, reg2], checkAcl: false, isLocalWindowsHost: () => true });

    const rGet = await fetch(routeUrl, { method: 'GET', headers: getHeaders });
    assert.equal(rGet.status, 200);
    assert.equal(rGet.headers.get('cache-control'), 'no-store');
    const bodyGet = await rGet.json();
    assert.equal(bodyGet.ok, true);
    assert.equal(bodyGet.status, 'not_downloaded');
    assert.equal(bodyGet.verified, false);
    assert.equal(bodyGet.localCapable, true);
    assert.equal(registryHits.length, 0, 'GET must never touch the network');
    assert.equal(existsSync(storageRoot), false, 'GET must never create storage directories');

    // Rejected requests: missing header, missing origin, wrong method, query params, extra JSON body, oversized body
    assert.equal((await fetch(routeUrl, { method: 'GET' })).status, 403);
    assert.equal((await fetch(routeUrl, { method: 'POST', headers: getHeaders })).status, 403);
    assert.equal((await fetch(routeUrl, { method: 'PUT', headers: postHeaders })).status, 405);
    assert.equal((await fetch(`${routeUrl}?url=https://evil.test`, { method: 'POST', headers: postHeaders })).status, 400);
    assert.equal((await fetch(routeUrl, { method: 'POST', headers: { ...postHeaders, 'content-type': 'application/json' }, body: '{"version":"0.1.0"}' })).status, 400);
    assert.equal((await fetch(routeUrl, { method: 'POST', headers: { ...postHeaders, 'content-type': 'application/json' }, body: `{"pad":"${'x'.repeat(400)}"}` })).status, 413);
    assert.equal(registryHits.length, 0, 'Rejected requests must never hit registry');
    assert.equal(existsSync(storageRoot), false, 'Rejected requests must leave zero disk side effects');
  }

  // 2b. Non-local / WSL host degrades cleanly to manual_only with ZERO disk & network writes
  {
    const env = makeIsolatedEnv('non-local');
    registryHits = [];
    activeHandler = createHarnessKitHandler({ env, registries: [reg1, reg2], checkAcl: false, isLocalWindowsHost: () => false });
    const g = await (await fetch(routeUrl, { method: 'GET', headers: getHeaders })).json();
    assert.equal(g.localCapable, false);
    assert.equal(g.status, 'manual_only');
    const p = await fetch(routeUrl, { method: 'POST', headers: postHeaders });
    assert.equal(p.status, 400);
    assert.equal((await p.json()).code, 'LOCAL_WINDOWS_ONLY');
    assert.equal(registryHits.length, 0);
    assert.equal(existsSync(path.join(env.LOCALAPPDATA, 'win-computer-use')), false);
  }

  // 2c. Mirror failover (r1 404 -> r2 succeeds), SHA-256 verified, env-based path, cache reuse!
  {
    const env = makeIsolatedEnv('failover-ok');
    registryHits = [];
    registryMode = 'failover';
    activeHandler = createHarnessKitHandler({ env, registries: [reg1, reg2], checkAcl: false, isLocalWindowsHost: () => true });

    const rPost = await fetch(routeUrl, { method: 'POST', headers: postHeaders });
    assert.equal(rPost.status, 200);
    const bodyPost = await rPost.json();
    assert.equal(bodyPost.ok, true);
    assert.equal(bodyPost.status, 'downloaded');
    assert.equal(bodyPost.cached, false);
    assert.equal(bodyPost.verified, true);
    assert.equal(bodyPost.source, reg2);
    assert.equal(bodyPost.sha256, HARNESS_KIT_MANIFEST.sha256);
    assert.equal(JSON.stringify(bodyPost).includes(env.USERPROFILE), false, 'Response must never leak raw user path');
    assert.match(bodyPost.cacheRelativePath, /^\$env:LOCALAPPDATA\\win-computer-use\\harness-kit\\/);
    assert.deepEqual(registryHits, [`/r1${expectedTarballPath}`, `/r2${expectedTarballPath}`]);

    const versionDir = path.join(env.LOCALAPPDATA, 'win-computer-use', 'harness-kit', HARNESS_KIT_MANIFEST.version);
    assert.deepEqual(readdirSync(versionDir), [HARNESS_KIT_MANIFEST.tarballName], 'Zero leftover .tmp files allowed');

    // Subsequent GET & POST reuse verified cache with ZERO extra network calls
    const rGet2 = await (await fetch(routeUrl, { method: 'GET', headers: getHeaders })).json();
    assert.equal(rGet2.status, 'downloaded');
    assert.equal(rGet2.verified, true);
    const rPost2 = await (await fetch(routeUrl, { method: 'POST', headers: postHeaders })).json();
    assert.equal(rPost2.cached, true);
    assert.equal(registryHits.length, 2, 'Cached tarball must not re-fetch');

    // Tamper cached file -> GET must report not_downloaded + cacheInvalid (never trust mere existence!)
    const cachedFile = path.join(versionDir, HARNESS_KIT_MANIFEST.tarballName);
    const tampered = Buffer.from(realKitBytes);
    tampered[0] ^= 0xFF;
    writeFileSync(cachedFile, tampered);
    const rGetTampered = await (await fetch(routeUrl, { method: 'GET', headers: getHeaders })).json();
    assert.equal(rGetTampered.status, 'not_downloaded');
    assert.equal(rGetTampered.verified, false);
    assert.equal(rGetTampered.cacheInvalid, true);
    assert.equal(rGetTampered.reason, 'INTEGRITY_MISMATCH');
  }

  // 2d. Redirect, Corrupt SHA-256, Oversize, Truncated, Offline: all fail closed, clean tmp, preserve old cache!
  for (const [mode, expectedCode] of [
    ['redirect', 'REDIRECT_REFUSED'],
    ['corrupt', 'INTEGRITY_MISMATCH'],
    ['oversize', 'KIT_TOO_LARGE'],
    ['truncated', 'STREAM_TRUNCATED'],
    ['offline', 'DOWNLOAD_FAILED'],
  ]) {
    const env = makeIsolatedEnv(`fail-${mode}`);
    const oldVersionDir = path.join(env.LOCALAPPDATA, 'win-computer-use', 'harness-kit', '0.6.11');
    mkdirSync(oldVersionDir, { recursive: true });
    const oldMarker = path.join(oldVersionDir, 'dsh-computer-use-win-harnesses-0.6.11.tgz');
    writeFileSync(oldMarker, 'old-version-preserved');

    registryHits = [];
    registryMode = mode;
    activeHandler = createHarnessKitHandler({ env, registries: [reg1, reg2], checkAcl: false, isLocalWindowsHost: () => true });

    // Stale 0.6.11 cache must NOT cause 0.7.0 GET to report downloaded!
    const preGet = await (await fetch(routeUrl, { method: 'GET', headers: getHeaders })).json();
    assert.equal(preGet.status, 'not_downloaded', `${mode}: old version must not satisfy pinned 0.7.0`);

    const resp = await fetch(routeUrl, { method: 'POST', headers: postHeaders });
    assert.notEqual(resp.status, 200, `${mode} must fail`);
    const data = await resp.json();
    assert.equal(data.ok, false);
    assert.equal(data.code, expectedCode, `${mode} expected ${expectedCode}, got ${data.code}`);

    const destDir = path.join(env.LOCALAPPDATA, 'win-computer-use', 'harness-kit', HARNESS_KIT_MANIFEST.version);
    if (existsSync(destDir)) {
      assert.deepEqual(readdirSync(destDir), [], `${mode}: zero partial/tmp files may remain`);
    }
    assert.equal(readFileSync(oldMarker, 'utf8'), 'old-version-preserved', `${mode}: older cached version must stay intact`);
  }

  // 2e. Junction/symlink refusal & hardlink refusal
  {
    const envJunc = makeIsolatedEnv('junction');
    const realTarget = path.join(scratch, 'real-junc-target');
    mkdirSync(realTarget, { recursive: true });
    const storageRoot = path.join(envJunc.LOCALAPPDATA, 'win-computer-use');
    mkdirSync(storageRoot, { recursive: true });
    symlinkSync(realTarget, path.join(storageRoot, 'harness-kit'), 'junction');

    registryHits = [];
    registryMode = 'ok';
    activeHandler = createHarnessKitHandler({ env: envJunc, registries: [reg1], checkAcl: false, isLocalWindowsHost: () => true });
    const jResp = await fetch(routeUrl, { method: 'POST', headers: postHeaders });
    assert.notEqual(jResp.status, 200);
    assert.equal((await jResp.json()).code, 'INVALID_WCU_DATA_DIR');
    assert.equal(registryHits.length, 0, 'Junction refusal must happen before network fetch');
    assert.deepEqual(readdirSync(realTarget), [], 'Must never write through junction');

    const envHl = makeIsolatedEnv('hardlink');
    const hlDir = path.join(envHl.LOCALAPPDATA, 'win-computer-use', 'harness-kit', HARNESS_KIT_MANIFEST.version);
    mkdirSync(hlDir, { recursive: true });
    const hlTarget = path.join(hlDir, HARNESS_KIT_MANIFEST.tarballName);
    const hlTwin = path.join(scratch, 'hl-twin.tgz');
    writeFileSync(hlTwin, realKitBytes);
    linkSync(hlTwin, hlTarget);
    const insp = await inspectCachedHarnessKit({ env: envHl });
    assert.equal(insp.valid, false);
    assert.equal(insp.reason, 'UNSAFE_CACHE_HARDLINK');
    activeHandler = createHarnessKitHandler({ env: envHl, registries: [reg1], checkAcl: false, isLocalWindowsHost: () => true });
    const hlResp = await fetch(routeUrl, { method: 'POST', headers: postHeaders });
    assert.notEqual(hlResp.status, 200);
    assert.equal((await hlResp.json()).code, 'UNSAFE_CACHE_HARDLINK');
  }

  // 2f. Concurrent in-process dedup (5 simultaneous POSTs -> strictly 1 upstream fetch!)
  {
    const env = makeIsolatedEnv('concurrent-dedup');
    registryHits = [];
    registryMode = 'slow';
    let releaseFn;
    let startedFn;
    const startedP = new Promise(r => { startedFn = r; });
    const releaseP = new Promise(r => { releaseFn = r; });
    slowGate = { started: startedFn, release: releaseP };
    activeHandler = createHarnessKitHandler({ env, registries: [reg1], checkAcl: false, isLocalWindowsHost: () => true });

    const reqs = Array.from({ length: 5 }, () => fetch(routeUrl, { method: 'POST', headers: postHeaders }));
    await startedP;
    releaseFn();
    const responses = await Promise.all(reqs);
    for (const r of responses) {
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.equal(j.ok, true);
      assert.equal(j.verified, true);
    }
    assert.equal(registryHits.length, 1, `Expected 1 deduplicated upstream request, got ${registryHits.length}`);
  }

  // 2g. Route unload (dispose()) aborts in-flight download, leaves zero .tmp, returns 503 ROUTE_UNLOADED
  {
    const env = makeIsolatedEnv('unload-abort');
    registryHits = [];
    registryMode = 'slow';
    let startedFn;
    let releaseFn;
    const startedP = new Promise(r => { startedFn = r; });
    const releaseP = new Promise(r => { releaseFn = r; });
    slowGate = { started: startedFn, release: releaseP };
    activeHandler = createHarnessKitHandler({ env, registries: [reg1], checkAcl: false, isLocalWindowsHost: () => true });

    const inflightReq = fetch(routeUrl, { method: 'POST', headers: postHeaders });
    await startedP;
    activeHandler.dispose();
    const res = await inflightReq;
    releaseFn();
    const data = await res.json();
    assert.equal(data.ok, false);
    assert.equal(data.code, 'DOWNLOAD_CANCELLED');

    const afterUnload = await fetch(routeUrl, { method: 'GET', headers: getHeaders });
    assert.equal(afterUnload.status, 503);
    assert.equal((await afterUnload.json()).code, 'ROUTE_UNLOADED');

    const versionDir = path.join(env.LOCALAPPDATA, 'win-computer-use', 'harness-kit', HARNESS_KIT_MANIFEST.version);
    if (existsSync(versionDir)) {
      assert.deepEqual(readdirSync(versionDir), [], 'Aborted download must clean up temp files');
    }
  }

  // 2h. Codex P2-1 regression: dispose() while POST is awaiting readJsonBody MUST return 503 with ZERO fetch & ZERO cache writes (3/3 runs!)
  for (let round = 0; round < 3; round++) {
    const env = makeIsolatedEnv(`dispose-during-body-${round}`);
    let fetchCount = 0;
    const h = createHarnessKitHandler({
      env,
      registries: [reg1],
      checkAcl: false,
      isLocalWindowsHost: () => true,
      fetchImpl: async (...args) => {
        fetchCount++;
        return fetch(...args);
      },
    });
    const req = new Readable({ read() {} });
    req.method = 'POST';
    req.url = HARNESS_KIT_ROUTE;
    req.headers = { host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123', 'x-wcu-request': '1', 'sec-fetch-site': 'same-origin' };
    req.socket = { remoteAddress: '127.0.0.1' };
    const respState = { status: 0, body: '' };
    const res = {
      destroyed: false,
      writableEnded: false,
      writeHead(code) { respState.status = code; },
      end(chunk = '') { respState.body += String(chunk); this.writableEnded = true; },
    };

    const done = h(req, res);
    await new Promise(r => setImmediate(r));
    h.dispose();
    req.push('{}');
    req.push(null);
    await done;

    assert.equal(respState.status, 503, `Round ${round}: dispose during readJsonBody must return 503`);
    assert.equal(JSON.parse(respState.body).code, 'ROUTE_UNLOADED');
    assert.equal(fetchCount, 0, `Round ${round}: dispose during readJsonBody must fire zero fetches`);
    assert.equal(existsSync(path.join(env.LOCALAPPDATA, 'win-computer-use')), false, `Round ${round}: dispose during readJsonBody must write zero files`);
  }

  // 2i. Codex P1-1 release pre-publish readback gate (verifyPublishedHarnessKit)
  {
    registryMode = 'ok';
    const matched = await verifyPublishedHarnessKit({ registry: reg1 });
    assert.equal(matched.ok, true);
    assert.equal(matched.status, 'matched');
    assert.equal(matched.sha256, HARNESS_KIT_MANIFEST.sha256);

    registryMode = 'failover'; // r1 returns 404
    const missingStrict = await verifyPublishedHarnessKit({ registry: reg1 });
    assert.equal(missingStrict.ok, false);
    assert.equal(missingStrict.status, 'not_published');
    const missingAllowed = await verifyPublishedHarnessKit({ registry: reg1, allowMissing: true });
    assert.equal(missingAllowed.ok, true);
    assert.equal(missingAllowed.status, 'not_published');

    registryMode = 'corrupt';
    const badDigest = await verifyPublishedHarnessKit({ registry: reg1, allowMissing: true });
    assert.equal(badDigest.ok, false);
    assert.equal(badDigest.status, 'mismatch');

    registryMode = 'redirect';
    const redir = await verifyPublishedHarnessKit({ registry: reg1 });
    assert.equal(redir.ok, false);
    assert.equal(redir.status, 'redirect_refused');
  }
} finally {
  server.close();
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log('PASS v7-tierA-harness-kit-download');
