// Iteration 5 (I5-W15) Extension Host Smart App Control Fallback & Protocol Registry Suite.
// Strictly headless, deterministic, zero host GUI windows, zero real host registry mutations.
// Verifies:
// 1. [I5-R5 P1-4] Win11 Smart App Control (`policy-blocked`) seamless Node host (`host.cmd`)
//    fallback on fresh install, stamp persistence (`fallbackMode: 'node-policy-blocked'`,
//    `fallbackToNodeHost: true`), and subsequent `ensure()` / restart stamp hit (0 compile/probe).
// 2. Extension update preserves fallback stamp when `browser-host.cs` is unchanged; host source
//    change re-probes and clears fallback fields if native `.exe` later succeeds.
// 3. Policy-blocked error from `compile()` also falls back cleanly unless `allowNodeFallback: false`.
// 4. Explicit `native: true, allowNodeFallback: false` fails cleanly with `policy-blocked`
//    without touching manifest/host.cmd/registry (even when a fallback stamp exists).
// 5. Existing working `.exe` install preserves registrations on default `allowNodeFallback === undefined`,
//    while explicit `allowNodeFallback: true` switches over to `host.cmd`.
// 6. All Wave4D-2 security guards remain enforced on the fallback path (ancestor junction before mkdir,
//    symlink rejection on `extension-copy.json` & manifest, atomic `.tmp` + rename with zero leftovers).
// 7. [I5-R5 P0-2 & P0-3] `mcp/browser-extension.mjs` protocol registry registers all 6 workflow/recording
//    methods cleanly and stays aligned with `LineSocket`, `extension/sw.js`, and `mcp/workflow-recorder.mjs`.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  REGISTRY_ROOTS,
  createExtensionHostSetup,
  extensionPaths,
  installExtensionHost,
} from '../mcp/browser-extension-install.mjs';
import {
  EXTENSION_V020_COMMANDS,
  EXTENSION_V020_EVENTS,
  EXTENSION_V020_PROTOCOL,
  LineSocket,
} from '../mcp/browser-extension.mjs';

const pluginRoot = fileURLToPath(new URL('..', import.meta.url));
const root = mkdtempSync(path.join(os.tmpdir(), 'wcu-iter5-w15-'));
const hostName = `com.dsh.computer_use.i5w15.${randomBytes(4).toString('hex')}`;

function createMockReg() {
  const store = new Map();
  const calls = [];
  const reg = async (...args) => {
    calls.push(args);
    const [op, key] = args;
    if (op === 'query') {
      if (!store.has(key)) return { status: 1, stdout: '' };
      return { status: 0, stdout: `\r\n${key}\r\n    (Default)    REG_SZ    ${store.get(key)}\r\n` };
    }
    if (op === 'add') {
      const dIdx = args.indexOf('/d');
      const val = dIdx >= 0 ? args[dIdx + 1] : '';
      store.set(key, val);
      return { status: 0, stdout: 'The operation completed successfully.\r\n' };
    }
    if (op === 'delete') {
      store.delete(key);
      return { status: 0, stdout: 'The operation completed successfully.\r\n' };
    }
    return { status: 1, stdout: '' };
  };
  return { reg, store, calls };
}

try {
  const hostSourceHash = createHash('sha256')
    .update(readFileSync(path.join(pluginRoot, 'extension-host', 'browser-host.cs')))
    .digest('hex')
    .slice(0, 12);

  // =========================================================================
  // 1. Fresh Win11 Smart App Control (`policy-blocked`) -> Seamless Node Host Fallback & Stamp Hit
  // =========================================================================
  {
    const localAppData = path.join(root, 'fresh-sac');
    const { reg, store } = createMockReg();
    let compileCalls = 0;
    let probeCalls = 0;

    const first = await installExtensionHost({
      pluginRoot,
      localAppData,
      hostName,
      executable: 'C:\\DSH\\DSH Desktop.exe',
      browsers: ['edge', 'chrome'],
      reg,
      compile: async (_src, out) => {
        compileCalls++;
        writeFileSync(out, 'unsigned-native-host-fixture');
      },
      probe: async () => {
        probeCalls++;
        return 'policy-blocked';
      },
    });

    assert.equal(compileCalls, 1, 'First fresh run compiles native host once');
    assert.equal(probeCalls, 1, 'First fresh run probes native host once');
    assert.equal(first.nativeHostIssue, undefined, 'Seamless fallback clears blocking nativeHostIssue');
    assert.equal(first.program, 'host.cmd', 'Fallback selects host.cmd');
    assert.equal(first.fallbackMode, 'node-policy-blocked');
    assert.equal(first.fallbackToNodeHost, true);
    assert.deepEqual(first.registrations, { edge: 'added', chrome: 'added' });
    assert.equal(store.get(`${REGISTRY_ROOTS.edge}\\${hostName}`), first.manifest);
    assert.equal(store.get(`${REGISTRY_ROOTS.chrome}\\${hostName}`), first.manifest);

    const manifestJson = JSON.parse(readFileSync(first.manifest, 'utf8'));
    assert.equal(manifestJson.path, 'host.cmd', 'Native messaging manifest points to host.cmd');
    const paths = extensionPaths(localAppData);
    assert.equal(existsSync(path.join(paths.host, 'host.mjs')), true);
    assert.equal(existsSync(path.join(paths.host, 'host.cmd')), true);
    assert.equal(statSync(paths.secretFile).size, 32);
    assert.equal(
      readdirSync(paths.host).some(f => /^browser-host-[0-9a-f]{12}\.exe$/.test(f)),
      false,
      'Blocked native host .exe should be cleaned up on fallback',
    );

    const stamp = JSON.parse(readFileSync(path.join(paths.host, 'extension-copy.json'), 'utf8'));
    assert.equal(stamp.fallbackMode, 'node-policy-blocked');
    assert.equal(stamp.fallbackToNodeHost, true);
    assert.equal(stamp.hostSourceHash, hostSourceHash);

    // Second startup (simulating fresh process / ensure()): hits fallback stamp with ZERO compile/probe!
    const coord = createExtensionHostSetup({
      browsersFor: () => ['edge', 'chrome'],
      install: (browsers) => installExtensionHost({
        pluginRoot,
        localAppData,
        hostName,
        executable: 'C:\\DSH\\DSH Desktop.exe',
        browsers,
        reg,
        compile: async () => {
          compileCalls++;
          throw new Error('compile must NOT run when fallback stamp hits');
        },
        probe: async () => {
          probeCalls++;
          throw new Error('probe must NOT run when fallback stamp hits');
        },
      }),
    });

    const ensured = await coord.ensure({});
    assert.equal(compileCalls, 1, 'Subsequent startup must NOT re-compile failing .exe');
    assert.equal(probeCalls, 1, 'Subsequent startup must NOT re-probe failing .exe');
    assert.equal(ensured.nativeHostIssue, undefined);
    assert.equal(ensured.program, 'host.cmd');
    assert.equal(ensured.fallbackMode, 'node-policy-blocked');
    assert.equal(ensured.fallbackToNodeHost, true);
    assert.deepEqual(ensured.registrations, { edge: 'kept', chrome: 'kept' });

    // Adding a newly installed browser while fallback stamp is active registers it with 0 compile/probe.
    const addedChromium = await installExtensionHost({
      pluginRoot,
      localAppData,
      hostName,
      executable: 'C:\\DSH\\DSH Desktop.exe',
      browsers: ['edge', 'chrome', 'chromium'],
      reg,
      compile: async () => { compileCalls++; },
      probe: async () => { probeCalls++; return 'policy-blocked'; },
    });
    assert.equal(compileCalls, 1);
    assert.equal(probeCalls, 1);
    assert.deepEqual(addedChromium.registrations, { edge: 'kept', chrome: 'kept', chromium: 'added' });
    assert.equal(addedChromium.fallbackMode, 'node-policy-blocked');
    assert.equal(addedChromium.fallbackToNodeHost, true);

    // Explicit `native: true, allowNodeFallback: false` MUST bypass fallback stamp and fail with `policy-blocked`!
    const strictBlocked = await installExtensionHost({
      pluginRoot,
      localAppData,
      hostName,
      executable: 'C:\\DSH\\DSH Desktop.exe',
      browsers: ['edge'],
      native: true,
      allowNodeFallback: false,
      reg: () => { throw new Error('strict allowNodeFallback:false must not touch registry'); },
      compile: async (_src, out) => {
        compileCalls++;
        writeFileSync(out, 'fixture');
      },
      probe: async () => {
        probeCalls++;
        return 'policy-blocked';
      },
    });
    assert.equal(compileCalls, 2);
    assert.equal(probeCalls, 2);
    assert.equal(strictBlocked.nativeHostIssue, 'policy-blocked');
    assert.equal(strictBlocked.program, null);
    assert.deepEqual(strictBlocked.registrations, {});
  }

  // =========================================================================
  // 2. Extension Update Preserves Stamp; Host Source Update Re-probes & Clears Stamp on Recovery
  // =========================================================================
  {
    const localAppData = path.join(root, 'update-and-recover');
    const pluginCopy = path.join(root, 'plugin-copy');
    cpSync(path.join(pluginRoot, 'extension'), path.join(pluginCopy, 'extension'), { recursive: true });
    cpSync(path.join(pluginRoot, 'extension-host'), path.join(pluginCopy, 'extension-host'), { recursive: true });
    const { reg } = createMockReg();

    let compileCalls = 0;
    let probeCalls = 0;
    let probeResult = 'policy-blocked';

    const r1 = await installExtensionHost({
      pluginRoot: pluginCopy,
      localAppData,
      hostName,
      executable: 'C:\\DSH\\DSH Desktop.exe',
      browsers: ['edge'],
      reg,
      compile: async (_src, out) => { compileCalls++; writeFileSync(out, 'host-v1'); },
      probe: async () => { probeCalls++; return probeResult; },
    });
    assert.equal(r1.program, 'host.cmd');
    assert.equal(r1.fallbackMode, 'node-policy-blocked');
    assert.equal(compileCalls, 1);
    assert.equal(probeCalls, 1);

    // Update extension files ONLY (browser-host.cs unchanged) -> fallback stamp MUST be preserved!
    const extManifestPath = path.join(pluginCopy, 'extension', 'manifest.json');
    const extManifest = JSON.parse(readFileSync(extManifestPath, 'utf8'));
    writeFileSync(extManifestPath, JSON.stringify({ ...extManifest, version: `${extManifest.version}.9` }));

    const r2 = await installExtensionHost({
      pluginRoot: pluginCopy,
      localAppData,
      hostName,
      executable: 'C:\\DSH\\DSH Desktop.exe',
      browsers: ['edge'],
      reg,
      compile: async (_src, out) => { compileCalls++; writeFileSync(out, 'unexpected'); },
      probe: async () => { probeCalls++; return probeResult; },
    });
    assert.equal(r2.extensionUpdated, true);
    assert.equal(r2.program, 'host.cmd');
    assert.equal(r2.fallbackMode, 'node-policy-blocked');
    assert.equal(r2.fallbackToNodeHost, true);
    assert.equal(compileCalls, 1, 'Extension-only update must keep fallback stamp without re-compiling');
    assert.equal(probeCalls, 1, 'Extension-only update must keep fallback stamp without re-probing');

    // Now update browser-host.cs AND simulate OS allowing the new binary -> recovers to native .exe & clears stamp!
    const csPath = path.join(pluginCopy, 'extension-host', 'browser-host.cs');
    writeFileSync(csPath, readFileSync(csPath, 'utf8') + '\n// signed-update-v2\n');
    probeResult = null;

    const r3 = await installExtensionHost({
      pluginRoot: pluginCopy,
      localAppData,
      hostName,
      executable: 'C:\\DSH\\DSH Desktop.exe',
      browsers: ['edge'],
      reg,
      compile: async (_src, out) => { compileCalls++; writeFileSync(out, 'host-v2-allowed'); },
      probe: async () => { probeCalls++; return probeResult; },
    });
    assert.equal(compileCalls, 2);
    assert.equal(probeCalls, 2);
    assert.match(r3.program, /^browser-host-[0-9a-f]{12}\.exe$/);
    assert.equal(r3.fallbackMode, undefined);
    assert.equal(r3.fallbackToNodeHost, undefined);
    const paths = extensionPaths(localAppData);
    const recoveredStamp = JSON.parse(readFileSync(path.join(paths.host, 'extension-copy.json'), 'utf8'));
    assert.equal(recoveredStamp.fallbackMode, undefined, 'Recovered native host clears fallbackMode from stamp');
    assert.equal(recoveredStamp.fallbackToNodeHost, undefined);
  }

  // =========================================================================
  // 3. Explicit `allowNodeFallback: false` & `compile()` policy-blocked Error Paths
  // =========================================================================
  {
    const strictLocal = path.join(root, 'strict-fresh-denied');
    const strict = await installExtensionHost({
      pluginRoot,
      localAppData: strictLocal,
      hostName,
      executable: 'C:\\DSH\\DSH Desktop.exe',
      browsers: ['chrome'],
      native: true,
      allowNodeFallback: false,
      compile: async (_src, out) => writeFileSync(out, 'fixture'),
      probe: async () => 'policy-blocked',
      reg: () => { throw new Error('allowNodeFallback:false must not call reg'); },
    });
    assert.equal(strict.nativeHostIssue, 'policy-blocked');
    assert.equal(strict.program, null);
    assert.deepEqual(strict.registrations, {});
    assert.equal(existsSync(strict.manifest), false, 'No manifest written when native-only install is policy-blocked');
    assert.equal(existsSync(path.join(path.dirname(strict.manifest), 'host.cmd')), false);

    // compile() throwing Win32 4551 policy-blocked error:
    const compilePolicyLocal = path.join(root, 'compile-policy-blocked');
    const { reg } = createMockReg();
    const compileFallback = await installExtensionHost({
      pluginRoot,
      localAppData: compilePolicyLocal,
      hostName,
      executable: 'C:\\DSH\\DSH Desktop.exe',
      browsers: ['edge'],
      reg,
      compile: async () => {
        const err = new Error('Smart App Control blocked execution (4551)');
        err.code = 'policy-blocked';
        throw err;
      },
      probe: async () => { throw new Error('probe should not run when compile failed'); },
    });
    assert.equal(compileFallback.program, 'host.cmd');
    assert.equal(compileFallback.fallbackMode, 'node-policy-blocked');
    assert.equal(compileFallback.fallbackToNodeHost, true);
    assert.deepEqual(compileFallback.registrations, { edge: 'added' });

    const compileStrictLocal = path.join(root, 'compile-policy-strict');
    const compileStrict = await installExtensionHost({
      pluginRoot,
      localAppData: compileStrictLocal,
      hostName,
      executable: 'C:\\DSH\\DSH Desktop.exe',
      browsers: ['edge'],
      native: true,
      allowNodeFallback: false,
      reg: () => { throw new Error('strict compile policy-blocked must not touch reg'); },
      compile: async () => {
        const err = new Error('Application Control policy blocked csc (4551)');
        err.errno = 4551;
        throw err;
      },
    });
    assert.equal(compileStrict.nativeHostIssue, 'policy-blocked');
    assert.equal(compileStrict.program, null);
    assert.equal(existsSync(compileStrict.manifest), false);
  }

  // =========================================================================
  // 4. Existing Working Native `.exe` Install: Default Preserves vs `allowNodeFallback: true` Switches
  // =========================================================================
  {
    const existingLocal = path.join(root, 'existing-native');
    const { reg } = createMockReg();
    const initial = await installExtensionHost({
      pluginRoot,
      localAppData: existingLocal,
      hostName,
      executable: 'C:\\DSH\\DSH Desktop.exe',
      browsers: ['chrome'],
      reg,
      compile: async (_src, out) => writeFileSync(out, 'working-exe'),
      probe: async () => null,
    });
    assert.match(initial.program, /^browser-host-[0-9a-f]{12}\.exe$/);
    const oldManifest = readFileSync(initial.manifest, 'utf8');

    // Default `allowNodeFallback: undefined` preserves pre-existing working native entry untouched
    const preserved = await installExtensionHost({
      pluginRoot,
      localAppData: existingLocal,
      hostName,
      executable: 'C:\\Different\\node.exe',
      browsers: ['chrome'],
      compile: async (_src, out) => writeFileSync(out, 'working-exe'),
      probe: async () => 'policy-blocked',
      reg: () => { throw new Error('must preserve existing working registration'); },
    });
    assert.equal(preserved.nativeHostIssue, 'policy-blocked');
    assert.equal(preserved.program, null);
    assert.equal(readFileSync(initial.manifest, 'utf8'), oldManifest);

    // Explicit `allowNodeFallback: true` transitions cleanly to `host.cmd` and records stamp
    const switched = await installExtensionHost({
      pluginRoot,
      localAppData: existingLocal,
      hostName,
      executable: 'C:\\DSH\\DSH Desktop.exe',
      browsers: ['chrome'],
      allowNodeFallback: true,
      reg,
      compile: async (_src, out) => writeFileSync(out, 'working-exe'),
      probe: async () => 'policy-blocked',
    });
    assert.equal(switched.nativeHostIssue, undefined);
    assert.equal(switched.program, 'host.cmd');
    assert.equal(switched.fallbackMode, 'node-policy-blocked');
    assert.equal(switched.fallbackToNodeHost, true);
    assert.equal(JSON.parse(readFileSync(initial.manifest, 'utf8')).path, 'host.cmd');
  }

  // =========================================================================
  // 5. Wave4D-2 Security Guards Verified on Fallback Path
  // =========================================================================
  {
    // 5a. Ancestor junction BEFORE mkdir fails closed without creating directories
    const juncTarget = path.join(root, 'junc-target');
    const juncLink = path.join(root, 'junc-ancestor');
    mkdirSync(juncTarget, { recursive: true });
    symlinkSync(juncTarget, juncLink, 'junction');
    await assert.rejects(
      installExtensionHost({
        pluginRoot,
        localAppData: path.join(juncLink, 'never-created'),
        hostName,
        browsers: [],
        compile: async (_s, out) => writeFileSync(out, 'fixture'),
        probe: async () => 'policy-blocked',
      }),
      err => err.code === 'ELOOP',
    );
    assert.equal(existsSync(path.join(juncTarget, 'never-created')), false);

    // 5b. Atomic rename for fallback `extension-copy.json` with zero `.tmp` leftovers
    const atomicLocal = path.join(root, 'atomic-fallback');
    const { reg } = createMockReg();
    const renames = [];
    const atomicRes = await installExtensionHost({
      pluginRoot,
      localAppData: atomicLocal,
      hostName,
      executable: 'C:\\DSH\\DSH Desktop.exe',
      browsers: ['edge'],
      reg,
      compile: async (_s, out) => writeFileSync(out, 'fixture'),
      probe: async () => 'policy-blocked',
      renameFn: async (src, dest) => {
        renames.push({ src, dest });
        return rename(src, dest);
      },
    });
    assert.equal(atomicRes.fallbackMode, 'node-policy-blocked');
    const stampDest = path.join(extensionPaths(atomicLocal).host, 'extension-copy.json');
    assert.ok(
      renames.some(r => path.resolve(r.dest).toLowerCase() === path.resolve(stampDest).toLowerCase()),
      'Fallback stamp write must use atomic temp-file rename',
    );
    assert.deepEqual(
      readdirSync(extensionPaths(atomicLocal).host).filter(f => f.endsWith('.tmp')),
      [],
      'Zero .tmp leftovers allowed in browser-host after fallback install',
    );

    // 5c. Symlink/junction at `extension-copy.json` rejected without touching victim
    const symLocal = path.join(root, 'sym-stamp');
    const symHost = extensionPaths(symLocal).host;
    const victimDir = path.join(root, 'victim-dir');
    mkdirSync(symHost, { recursive: true });
    mkdirSync(victimDir, { recursive: true });
    symlinkSync(victimDir, path.join(symHost, 'extension-copy.json'), 'junction');
    await assert.rejects(
      installExtensionHost({
        pluginRoot,
        localAppData: symLocal,
        hostName,
        browsers: [],
        compile: async (_s, out) => writeFileSync(out, 'fixture'),
        probe: async () => 'policy-blocked',
      }),
      err => err.code === 'ELOOP',
    );
  }

  // =========================================================================
  // 6. [I5-R5 P0-2 & P0-3] Extension Protocol Registry & LineSocket Alignment
  // =========================================================================
  {
    const requiredMethods = [
      'DSH.recordingDraftSaved',
      'DSH.recordingStarted',
      'DSH.recordingEvent',
      'DSH.recordingNavigated',
      'DSH.recordingStopped',
      'DSH.workflowsSync',
    ];
    assert.ok(Object.isFrozen(EXTENSION_V020_COMMANDS));
    assert.ok(Object.isFrozen(EXTENSION_V020_EVENTS));
    assert.ok(Object.isFrozen(EXTENSION_V020_PROTOCOL));
    assert.ok(Object.isFrozen(EXTENSION_V020_PROTOCOL.methods));

    assert.ok(EXTENSION_V020_COMMANDS.includes('DSH.recordingDraftSaved'));
    assert.ok(EXTENSION_V020_COMMANDS.includes('DSH.workflowsSync'));
    for (const ev of ['DSH.recordingDraftSaved', 'DSH.recordingStarted', 'DSH.recordingEvent', 'DSH.recordingNavigated', 'DSH.recordingStopped']) {
      assert.ok(EXTENSION_V020_EVENTS.includes(ev), `EXTENSION_V020_EVENTS must include ${ev}`);
    }
    for (const method of requiredMethods) {
      const meta = EXTENSION_V020_PROTOCOL.methods[method];
      assert.ok(meta && typeof meta === 'object', `EXTENSION_V020_PROTOCOL.methods must register ${method}`);
      assert.ok(['command', 'event'].includes(meta.kind), `Invalid kind for ${method}`);
      assert.ok(['host->extension', 'extension->host', 'bidirectional'].includes(meta.direction), `Invalid direction for ${method}`);
    }

    // Verify LineSocket cleanly sends host->extension commands and delivers extension->host events
    const sent = [];
    const received = [];
    let onDataCb = null;
    const fakeStream = {
      destroyed: false,
      on: (ev, cb) => { if (ev === 'data') onDataCb = cb; },
      write: chunk => sent.push(JSON.parse(chunk)),
      destroy: () => {},
    };
    const sock = new LineSocket(fakeStream, '', { hostSessionId: 'i5-w15-sess' });
    sock.onmessage = line => received.push(JSON.parse(line));

    sock.sendObject({ id: 101, method: 'DSH.workflowsSync', params: { workflows: [] } });
    sock.sendObject({ id: 102, method: 'DSH.recordingDraftSaved', params: { draftId: 'draft-1' } });
    assert.deepEqual(sent.map(m => [m.method, m.hostSessionId]), [
      ['DSH.workflowsSync', 'i5-w15-sess'],
      ['DSH.recordingDraftSaved', 'i5-w15-sess'],
    ]);

    for (const ev of ['DSH.recordingStarted', 'DSH.recordingEvent', 'DSH.recordingNavigated', 'DSH.recordingStopped', 'DSH.recordingDraftSaved']) {
      onDataCb(JSON.stringify({ method: ev, params: { recordingId: 'rec-1' } }) + '\n');
    }
    assert.deepEqual(
      received.map(m => m.method),
      ['DSH.recordingStarted', 'DSH.recordingEvent', 'DSH.recordingNavigated', 'DSH.recordingStopped', 'DSH.recordingDraftSaved'],
    );

    // Cross-check alignment with extension/sw.js and mcp/workflow-recorder.mjs
    const swSrc = readFileSync(path.join(pluginRoot, 'extension', 'sw.js'), 'utf8');
    const recSrc = readFileSync(path.join(pluginRoot, 'mcp', 'workflow-recorder.mjs'), 'utf8');
    for (const swEv of ['DSH.recordingStarted', 'DSH.recordingEvent', 'DSH.recordingNavigated', 'DSH.recordingStopped']) {
      assert.ok(swSrc.includes(`'${swEv}'`), `extension/sw.js must emit ${swEv}`);
    }
    for (const recEv of ['DSH.recordingEvent', 'DSH.recordingNavigated', 'DSH.recordingStopped']) {
      assert.ok(recSrc.includes(`'${recEv}'`), `mcp/workflow-recorder.mjs must handle ${recEv}`);
    }
  }

  // =========================================================================
  // 7. [R2 P1-1] Tampered/Missing hostSourceHash & Existing Compiled Exe Guard
  // =========================================================================
  {
    // 7a. Missing, empty, malformed, uppercase, non-string, or mismatched hostSourceHash
    //     MUST NEVER trigger cached fallbackStampHit; must compile + live-probe and clear tampered stamp.
    const badHashCases = [
      { label: 'missing', patch: {} },
      { label: 'empty', patch: { hostSourceHash: '' } },
      { label: 'short', patch: { hostSourceHash: 'abc123' } },
      { label: 'uppercase', patch: { hostSourceHash: hostSourceHash.toUpperCase() } },
      { label: 'non-hex', patch: { hostSourceHash: 'zzzzzzzzzzzz' } },
      { label: 'non-string', patch: { hostSourceHash: 123456789012 } },
      { label: 'mismatched', patch: { hostSourceHash: hostSourceHash === '000000000000' ? '111111111111' : '000000000000' } },
    ];
    for (const tc of badHashCases) {
      const localAppData = path.join(root, `tampered-hash-${tc.label}`);
      const paths = extensionPaths(localAppData);
      mkdirSync(paths.host, { recursive: true });
      const stampPath = path.join(paths.host, 'extension-copy.json');
      writeFileSync(stampPath, JSON.stringify({
        fallbackMode: 'node-policy-blocked',
        fallbackToNodeHost: true,
        ...tc.patch,
      }) + '\n');

      const { reg } = createMockReg();
      let compileCalls = 0;
      let probeCalls = 0;
      const res = await installExtensionHost({
        pluginRoot,
        localAppData,
        hostName,
        executable: 'C:\\DSH\\DSH Desktop.exe',
        browsers: ['edge'],
        reg,
        compile: async (_src, out) => { compileCalls++; writeFileSync(out, 'native-ok'); },
        probe: async () => { probeCalls++; return null; },
      });
      assert.equal(compileCalls, 1, `[${tc.label}] must compile instead of trusting tampered stamp`);
      assert.equal(probeCalls, 1, `[${tc.label}] must live-probe instead of trusting tampered stamp`);
      assert.match(res.program, /^browser-host-[0-9a-f]{12}\.exe$/, `[${tc.label}] must install compiled native host`);
      assert.equal(res.fallbackMode, undefined);
      assert.equal(res.fallbackToNodeHost, undefined);
      const cleanedStamp = JSON.parse(readFileSync(stampPath, 'utf8'));
      assert.equal(cleanedStamp.fallbackMode, undefined, `[${tc.label}] tampered fallbackMode must be cleared`);
      assert.equal(cleanedStamp.fallbackToNodeHost, undefined, `[${tc.label}] tampered fallbackToNodeHost must be cleared`);
      assert.equal(cleanedStamp.hostSourceHash, undefined, `[${tc.label}] tampered hostSourceHash must be cleared`);
    }

    // 7b. Cached fallbackStampHit (even with matching hostSourceHash!) MUST NEVER overwrite an
    //     existingWorkingManifest pointing to a compiled browser-host-*.exe without a live 'policy-blocked' probe.
    const compiledLocal = path.join(root, 'tampered-over-compiled-exe');
    const { reg } = createMockReg();
    const init = await installExtensionHost({
      pluginRoot,
      localAppData: compiledLocal,
      hostName,
      executable: 'C:\\DSH\\DSH Desktop.exe',
      browsers: ['chrome'],
      reg,
      compile: async (_src, out) => writeFileSync(out, 'working-native-exe'),
      probe: async () => null,
    });
    assert.match(init.program, /^browser-host-[0-9a-f]{12}\.exe$/);
    const paths = extensionPaths(compiledLocal);
    const stampPath = path.join(paths.host, 'extension-copy.json');
    const origStamp = JSON.parse(readFileSync(stampPath, 'utf8'));
    const plantMatchingFallbackStamp = () => {
      writeFileSync(stampPath, JSON.stringify({
        ...origStamp,
        fallbackMode: 'node-policy-blocked',
        fallbackToNodeHost: true,
        hostSourceHash,
      }) + '\n');
    };

    // Case 1: default allowNodeFallback: undefined + live probe returns null -> MUST keep compiled exe & clear stamp
    plantMatchingFallbackStamp();
    let probeHits = 0;
    const keepDefault = await installExtensionHost({
      pluginRoot,
      localAppData: compiledLocal,
      hostName,
      executable: 'C:\\DSH\\DSH Desktop.exe',
      browsers: ['chrome'],
      reg,
      compile: async (_src, out) => writeFileSync(out, 'working-native-exe'),
      probe: async () => { probeHits++; return null; },
    });
    assert.equal(probeHits, 1, 'Must run live probe when existing manifest points to compiled browser-host-*.exe');
    assert.equal(keepDefault.program, init.program);
    assert.equal(keepDefault.fallbackMode, undefined);
    assert.equal(JSON.parse(readFileSync(init.manifest, 'utf8')).path, init.program);
    assert.equal(JSON.parse(readFileSync(stampPath, 'utf8')).fallbackMode, undefined);

    // Case 2: explicit allowNodeFallback: true + planted matching stamp + live probe returns null -> MUST STILL NOT downgrade!
    plantMatchingFallbackStamp();
    probeHits = 0;
    const keepExplicitOk = await installExtensionHost({
      pluginRoot,
      localAppData: compiledLocal,
      hostName,
      executable: 'C:\\DSH\\DSH Desktop.exe',
      browsers: ['chrome'],
      allowNodeFallback: true,
      reg,
      compile: async (_src, out) => writeFileSync(out, 'working-native-exe'),
      probe: async () => { probeHits++; return null; },
    });
    assert.equal(probeHits, 1, 'Even with allowNodeFallback:true, cached stamp must not overwrite compiled exe without live policy-blocked probe');
    assert.equal(keepExplicitOk.program, init.program);
    assert.equal(keepExplicitOk.fallbackMode, undefined);
    assert.equal(JSON.parse(readFileSync(init.manifest, 'utf8')).path, init.program);

    // Case 3: default allowNodeFallback: undefined + planted matching stamp + live probe returns 'policy-blocked' -> preserves working native manifest!
    plantMatchingFallbackStamp();
    probeHits = 0;
    const blockedPreserved = await installExtensionHost({
      pluginRoot,
      localAppData: compiledLocal,
      hostName,
      executable: 'C:\\DSH\\DSH Desktop.exe',
      browsers: ['chrome'],
      compile: async (_src, out) => writeFileSync(out, 'working-native-exe'),
      probe: async () => { probeHits++; return 'policy-blocked'; },
      reg: () => { throw new Error('must not mutate registrations when preserving existing compiled exe'); },
    });
    assert.equal(probeHits, 1);
    assert.equal(blockedPreserved.nativeHostIssue, 'policy-blocked');
    assert.equal(blockedPreserved.program, null);
    assert.equal(JSON.parse(readFileSync(init.manifest, 'utf8')).path, init.program);

    // Case 4: explicit allowNodeFallback: true + live probe returns 'policy-blocked' -> cleanly switches to host.cmd
    plantMatchingFallbackStamp();
    probeHits = 0;
    const switchedLive = await installExtensionHost({
      pluginRoot,
      localAppData: compiledLocal,
      hostName,
      executable: 'C:\\DSH\\DSH Desktop.exe',
      browsers: ['chrome'],
      allowNodeFallback: true,
      reg,
      compile: async (_src, out) => writeFileSync(out, 'working-native-exe'),
      probe: async () => { probeHits++; return 'policy-blocked'; },
    });
    assert.equal(probeHits, 1, 'Switch from compiled exe to host.cmd must require a live policy-blocked probe');
    assert.equal(switchedLive.program, 'host.cmd');
    assert.equal(switchedLive.fallbackMode, 'node-policy-blocked');
    assert.equal(switchedLive.fallbackToNodeHost, true);
    assert.equal(JSON.parse(readFileSync(init.manifest, 'utf8')).path, 'host.cmd');
  }

  console.log(JSON.stringify({
    passed: true,
    suite: 'v7-iter5-w15-ext-install',
    smartAppControlSeamlessFallback: true,
    fallbackStampCacheZeroReprobe: true,
    extensionUpdatePreservesFallbackStamp: true,
    hostSourceRecoveryClearsFallbackStamp: true,
    strictAllowNodeFallbackFalseBlocked: true,
    existingNativePreservedUnlessExplicitFallback: true,
    tamperedHashAndCompiledExeGuardVerified: true,
    wave4d2SecurityGuardsPreserved: true,
    protocolRegistryAligned: true,
  }));
} finally {
  rmSync(root, { recursive: true, force: true });
}
